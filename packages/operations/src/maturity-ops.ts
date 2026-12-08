import { createHash, randomUUID } from 'node:crypto';
import {
  COGNITIVE_HEALTH_DIMENSIONS,
  COGNITIVE_HEALTH_STATUSES,
  OPERATION_WINDOW_STATUSES,
  assertOperationWindowTransition,
  evaluateCommandAuthorization,
  evaluateSloWindowSnapshot,
  type CognitiveHealthDimension,
  type CognitiveHealthDimensionResult,
  type CognitiveHealthMetricInput,
  type CognitiveHealthStatus,
  type OperationWindowStatus,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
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
  nonNegativeMicroUsd,
  operationWindowId,
  principalId,
  retrospectiveId,
  sloSnapshotId,
  type CompanyId,
  type MicroUsd,
  type OperationWindowId,
  type PrincipalId,
  type RetrospectiveId,
  type SloSnapshotId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const MS_PER_DAY = 86_400_000;
const PG_INT4_MAX = 2_147_483_647;
const FULL_BPS = 10_000;
const FULL_BPS_BIGINT = 10_000n;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const EXTERNAL_WINDOW_PRODUCER_SENTINEL = principalId('00000000-0000-0000-0000-000000000000');

export const RETROSPECTIVE_VERDICTS = Object.freeze(['ACCEPTED', 'REJECTED', 'DEFERRED'] as const);
export type RetrospectiveVerdict = (typeof RETROSPECTIVE_VERDICTS)[number];

const OPERATION_WINDOW_STATUS_SET: ReadonlySet<string> = new Set(OPERATION_WINDOW_STATUSES);
const COGNITIVE_DIMENSION_SET: ReadonlySet<string> = new Set(COGNITIVE_HEALTH_DIMENSIONS);
const COGNITIVE_STATUS_SET: ReadonlySet<string> = new Set(COGNITIVE_HEALTH_STATUSES);
const RETROSPECTIVE_VERDICT_SET: ReadonlySet<string> = new Set(RETROSPECTIVE_VERDICTS);

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface CognitiveThresholdConfig {
  readonly healthyThresholdBps: number;
  readonly degradedThresholdBps: number;
}

export interface OperationWindowObjectives {
  readonly minRequiredSamples: number;
  readonly sloTargetSuccessBps: number;
  readonly maxUnknownRateBps: number;
  readonly maxP95Ms: number;
  readonly maxRpoMs: number;
  readonly maxRtoMs: number;
  readonly cognitiveThresholds?: Readonly<
    Partial<Record<CognitiveHealthDimension, CognitiveThresholdConfig>>
  > | undefined;
}

export interface OperationWindowRecord {
  readonly windowId: OperationWindowId;
  readonly companyId: CompanyId;
  readonly name: string;
  readonly businessScope: string;
  readonly windowDays: number;
  readonly baselineRef: string;
  readonly metricPolicyVersion: string;
  readonly objectives: OperationWindowObjectives;
  readonly ownerPrincipalId: PrincipalId;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly status: OperationWindowStatus;
  readonly startedAtIso: string | null;
  readonly endsAtIso: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CognitiveObservationInput {
  readonly sampleCount: number;
  readonly scoreBps: number;
}

export interface SloObservationSnapshotRecord {
  readonly snapshotId: SloSnapshotId;
  readonly companyId: CompanyId;
  readonly windowId: OperationWindowId;
  readonly windowDays: number;
  readonly elapsedDays: number;
  readonly cutoffAtIso: string;
  readonly sampleCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly errorRateBps: bigint;
  readonly unknownRateBps: bigint;
  readonly errorBudgetRemainingBps: bigint;
  readonly burnRateBps: bigint;
  readonly unknownCount: number;
  readonly measuredRpoMs: bigint;
  readonly measuredRtoMs: bigint;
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
  readonly snapshotDigest: string;
  readonly recordedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface OperationalRetrospectiveRecord {
  readonly retrospectiveId: RetrospectiveId;
  readonly companyId: CompanyId;
  readonly windowId: OperationWindowId;
  readonly snapshotId: SloSnapshotId;
  readonly ownerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
  readonly verdict: RetrospectiveVerdict;
  readonly findings: readonly string[];
  readonly proposalRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly notes: string;
  readonly readOnlyAttribution: true;
  readonly canMutateAuthority: false;
  readonly recordedAtIso: string;
}

export interface RegisterOperationWindowInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly windowId?: OperationWindowId | undefined;
  readonly name: string;
  readonly businessScope: string;
  readonly windowDays: number;
  readonly baselineRef: string;
  readonly metricPolicyVersion: string;
  readonly objectives: OperationWindowObjectives;
  readonly ownerPrincipalId: PrincipalId;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly startImmediately?: boolean | undefined;
}

export interface TransitionOperationWindowInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly windowId: OperationWindowId;
  readonly expectedVersion: number;
  readonly nextStatus: OperationWindowStatus;
  readonly reason?: string | undefined;
}

export interface CaptureSloObservationSnapshotInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly windowId: OperationWindowId;
  readonly snapshotId?: SloSnapshotId | undefined;
  readonly cutoffAt?: string | undefined;
  readonly allHardGatesPassed?: boolean | undefined;
  readonly extraHumanMinutes?: number | undefined;
  readonly cognitiveObservations?: Readonly<
    Partial<Record<CognitiveHealthDimension, CognitiveObservationInput>>
  > | undefined;
}

export interface RecordOperationalRetrospectiveInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly retrospectiveId?: RetrospectiveId | undefined;
  readonly windowId: OperationWindowId;
  readonly snapshotId: SloSnapshotId;
  readonly verdict: RetrospectiveVerdict;
  readonly findings: readonly string[];
  readonly proposalRefs: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly notes?: string | undefined;
}

export interface ListOperationWindowsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: OperationWindowStatus | undefined;
  readonly limit?: number | undefined;
}

export interface ListSloSnapshotsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly windowId?: OperationWindowId | undefined;
  readonly limit?: number | undefined;
}

export interface ListRetrospectivesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly windowId?: OperationWindowId | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw Database Rows & Mapping
// ============================================================================

interface RawOperationWindowRow {
  readonly company_id: string;
  readonly id: string;
  readonly name: string;
  readonly business_scope: string;
  readonly window_days: number;
  readonly baseline_ref: string;
  readonly metric_policy_version: string;
  readonly objectives_json: unknown;
  readonly owner_principal_id: string;
  readonly evaluator_principal_id: string;
  readonly status: OperationWindowStatus;
  readonly started_at: Date | string | null;
  readonly ends_at: Date | string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawSloSnapshotRow {
  readonly company_id: string;
  readonly id: string;
  readonly window_id: string;
  readonly cutoff_at: Date | string;
  readonly sample_count: number;
  readonly p50_ms: number;
  readonly p95_ms: number;
  readonly p99_ms: number;
  readonly error_budget_remaining_bps: number;
  readonly burn_rate_bps: number;
  readonly unknown_count: number;
  readonly measured_rpo_ms: string | number | bigint;
  readonly measured_rto_ms: string | number | bigint;
  readonly cold_start_cost_micro_usd: string | number | bigint;
  readonly reuse_cost_micro_usd: string | number | bigint;
  readonly human_minutes: number;
  readonly cognitive_health_json: unknown;
  readonly slo_passed: boolean;
  readonly eligible_for_promotion: boolean;
  readonly snapshot_digest: string;
  readonly recorded_by_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawSloSnapshotJoinedRow extends RawSloSnapshotRow {
  readonly window_days: number;
  readonly window_started_at: Date | string | null;
  readonly window_objectives_json: unknown;
  readonly event_blocking_reasons?: unknown;
}

interface RawRetrospectiveRow {
  readonly company_id: string;
  readonly id: string;
  readonly window_id: string;
  readonly snapshot_id: string;
  readonly owner_principal_id: string;
  readonly reviewer_principal_id: string;
  readonly verdict: RetrospectiveVerdict;
  readonly findings_json: unknown;
  readonly proposal_refs_json: unknown;
  readonly evidence_refs_json: unknown;
  readonly notes: string;
  readonly recorded_at: Date | string;
}

const OPERATION_WINDOW_COLUMNS = `
  company_id, id, name, business_scope, window_days, baseline_ref, metric_policy_version,
  objectives_json, owner_principal_id, evaluator_principal_id, status,
  started_at, ends_at, version, created_at, updated_at
`;

const SLO_SNAPSHOT_COLUMNS = `
  company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
  error_budget_remaining_bps, burn_rate_bps, unknown_count,
  measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
  human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
  snapshot_digest, recorded_by_principal_id, recorded_at
`;

const RETROSPECTIVE_COLUMNS = `
  company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
  verdict, findings_json, proposal_refs_json, evidence_refs_json, notes, recorded_at
`;

// ============================================================================
// Validation, Serialization & Tenant Helpers
// ============================================================================

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPlainRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-null plain object`, {
      field,
    });
  }
  return value;
}

function assertPositivePgInt32(value: number, field: string): number {
  const valid = assertPositiveSafeInt(value, field);
  if (valid > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds 32-bit integer maximum`, {
      field,
      value: valid,
    });
  }
  return valid;
}

function assertNonNegativePgInt32(value: number, field: string): number {
  const valid = assertNonNegativeSafeInt(value, field);
  if (valid > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds 32-bit integer maximum`, {
      field,
      value: valid,
    });
  }
  return valid;
}

function assertBoundedInt(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a safe integer`, { field, value });
  }
  if (value < min || value > max) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be between ${min} and ${max}`, {
      field,
      value,
      min,
      max,
    });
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

function parseStrictIsoTimestamp(
  value: string | undefined,
  field: string,
): { readonly iso: string; readonly ms: number } | null {
  if (value === undefined) {
    return null;
  }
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

function normalizeStringArray(values: readonly string[], field: string): readonly string[] {
  if (!Array.isArray(values)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  return values.map((entry, idx) => assertNonEmptyText(entry, `${field}[${idx}]`));
}

function parseJsonStringArray(raw: unknown, field: string): readonly string[] {
  if (!Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', `Corrupted ${field}: expected JSON array`, { field });
  }
  return raw.map((item, idx) =>
    typeof item === 'string'
      ? item
      : (() => {
          throw new OpcError('VALIDATION_ERROR', `Corrupted ${field}[${idx}]: expected string`);
        })(),
  );
}

function normalizeWindowObjectives(raw: unknown): OperationWindowObjectives {
  const obj = assertPlainRecord(raw, 'objectives');
  const minRequiredSamples = assertPositivePgInt32(
    obj['minRequiredSamples'] as number,
    'objectives.minRequiredSamples',
  );
  const sloTargetSuccessBps = assertBoundedInt(
    obj['sloTargetSuccessBps'],
    'objectives.sloTargetSuccessBps',
    1,
    FULL_BPS,
  );
  const maxUnknownRateBps = assertBoundedInt(
    obj['maxUnknownRateBps'],
    'objectives.maxUnknownRateBps',
    0,
    FULL_BPS,
  );
  const maxP95Ms = assertNonNegativePgInt32(obj['maxP95Ms'] as number, 'objectives.maxP95Ms');
  const maxRpoMs = assertBoundedInt(
    obj['maxRpoMs'],
    'objectives.maxRpoMs',
    0,
    Number.MAX_SAFE_INTEGER - 1,
  );
  const maxRtoMs = assertBoundedInt(
    obj['maxRtoMs'],
    'objectives.maxRtoMs',
    0,
    Number.MAX_SAFE_INTEGER - 1,
  );

  let cognitiveThresholds:
    | Readonly<Partial<Record<CognitiveHealthDimension, CognitiveThresholdConfig>>>
    | undefined;
  if (Object.hasOwn(obj, 'cognitiveThresholds') && obj['cognitiveThresholds'] !== undefined) {
    const rawThresh = assertPlainRecord(
      obj['cognitiveThresholds'],
      'objectives.cognitiveThresholds',
    );
    const parsed: Partial<Record<CognitiveHealthDimension, CognitiveThresholdConfig>> = {};
    for (const [key, val] of Object.entries(rawThresh)) {
      if (!COGNITIVE_DIMENSION_SET.has(key)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Unknown cognitive health dimension in objectives.cognitiveThresholds: ${key}`,
          { dimension: key },
        );
      }
      if (val === undefined) {
        continue;
      }
      const entry = assertPlainRecord(val, `objectives.cognitiveThresholds.${key}`);
      const healthyThresholdBps = assertBoundedInt(
        entry['healthyThresholdBps'],
        `objectives.cognitiveThresholds.${key}.healthyThresholdBps`,
        0,
        FULL_BPS,
      );
      const degradedThresholdBps = assertBoundedInt(
        entry['degradedThresholdBps'],
        `objectives.cognitiveThresholds.${key}.degradedThresholdBps`,
        0,
        FULL_BPS,
      );
      if (healthyThresholdBps < degradedThresholdBps) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `objectives.cognitiveThresholds.${key}.healthyThresholdBps (${healthyThresholdBps}) must be >= degradedThresholdBps (${degradedThresholdBps})`,
          { dimension: key, healthyThresholdBps, degradedThresholdBps },
        );
      }
      parsed[key as CognitiveHealthDimension] = {
        healthyThresholdBps,
        degradedThresholdBps,
      };
    }
    cognitiveThresholds = parsed;
  }

  return {
    minRequiredSamples,
    sloTargetSuccessBps,
    maxUnknownRateBps,
    maxP95Ms,
    maxRpoMs,
    maxRtoMs,
    ...(cognitiveThresholds !== undefined ? { cognitiveThresholds } : {}),
  };
}

function normalizeCognitiveObservations(
  raw: unknown,
): Readonly<Partial<Record<CognitiveHealthDimension, CognitiveObservationInput>>> {
  if (raw === undefined) {
    return {};
  }
  const obj = assertPlainRecord(raw, 'cognitiveObservations');
  const out: Partial<Record<CognitiveHealthDimension, CognitiveObservationInput>> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (!COGNITIVE_DIMENSION_SET.has(key)) {
      throw new OpcError('VALIDATION_ERROR', `Unknown cognitive health dimension: ${key}`, {
        dimension: key,
      });
    }
    if (val === undefined) {
      continue;
    }
    const entry = assertPlainRecord(val, `cognitiveObservations.${key}`);
    const sampleCount = assertNonNegativeSafeInt(
      entry['sampleCount'] as number,
      `cognitiveObservations.${key}.sampleCount`,
    );
    const scoreBps = assertBoundedInt(
      entry['scoreBps'],
      `cognitiveObservations.${key}.scoreBps`,
      0,
      FULL_BPS,
    );
    out[key as CognitiveHealthDimension] = { sampleCount, scoreBps };
  }
  return out;
}

function ceilDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (numerator === 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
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

function reviveSloSnapshotRecord(
  record: SloObservationSnapshotRecord,
): SloObservationSnapshotRecord {
  const coldStart = nonNegativeMicroUsd(
    reviveBigIntField(record.coldStartCostMicroUsd, 'coldStartCostMicroUsd'),
  );
  const reuse = nonNegativeMicroUsd(
    reviveBigIntField(record.reuseCostMicroUsd, 'reuseCostMicroUsd'),
  );
  const total = nonNegativeMicroUsd(
    reviveBigIntField(record.totalCostMicroUsd, 'totalCostMicroUsd'),
  );
  return {
    ...record,
    errorRateBps: reviveBigIntField(record.errorRateBps, 'errorRateBps'),
    unknownRateBps: reviveBigIntField(record.unknownRateBps, 'unknownRateBps'),
    errorBudgetRemainingBps: reviveBigIntField(
      record.errorBudgetRemainingBps,
      'errorBudgetRemainingBps',
    ),
    burnRateBps: reviveBigIntField(record.burnRateBps, 'burnRateBps'),
    measuredRpoMs: reviveBigIntField(record.measuredRpoMs, 'measuredRpoMs'),
    measuredRtoMs: reviveBigIntField(record.measuredRtoMs, 'measuredRtoMs'),
    coldStartCostMicroUsd: coldStart,
    reuseCostMicroUsd: reuse,
    totalCostMicroUsd: total,
  };
}

function mapOperationWindowRow(row: RawOperationWindowRow): OperationWindowRecord {
  return {
    windowId: operationWindowId(row.id),
    companyId: companyId(row.company_id),
    name: row.name,
    businessScope: row.business_scope,
    windowDays: row.window_days,
    baselineRef: row.baseline_ref,
    metricPolicyVersion: row.metric_policy_version,
    objectives: normalizeWindowObjectives(row.objectives_json),
    ownerPrincipalId: principalId(row.owner_principal_id),
    evaluatorPrincipalId: principalId(row.evaluator_principal_id),
    status: row.status,
    startedAtIso:
      row.started_at !== null
        ? parseTimestampColumn(row.started_at, 'operation_window.started_at').iso
        : null,
    endsAtIso:
      row.ends_at !== null
        ? parseTimestampColumn(row.ends_at, 'operation_window.ends_at').iso
        : null,
    version: parseSafeIntColumn(row.version, 'operation_window.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'operation_window.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'operation_window.updated_at').iso,
  };
}

function parseStoredCognitiveHealth(
  rawJson: unknown,
): Readonly<Record<CognitiveHealthDimension, CognitiveHealthDimensionResult>> {
  const rec = isPlainRecord(rawJson) ? rawJson : {};
  const result = {} as Record<CognitiveHealthDimension, CognitiveHealthDimensionResult>;

  for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
    const rawDim = rec[dim];
    if (isPlainRecord(rawDim)) {
      const statusRaw = rawDim['status'];
      const status: CognitiveHealthStatus =
        typeof statusRaw === 'string' && COGNITIVE_STATUS_SET.has(statusRaw)
          ? (statusRaw as CognitiveHealthStatus)
          : 'UNKNOWN';
      const sampleCount =
        typeof rawDim['sampleCount'] === 'number' &&
        Number.isSafeInteger(rawDim['sampleCount']) &&
        rawDim['sampleCount'] >= 0
          ? rawDim['sampleCount']
          : 0;
      const scoreBps =
        sampleCount > 0 &&
        typeof rawDim['scoreBps'] === 'number' &&
        Number.isSafeInteger(rawDim['scoreBps']) &&
        rawDim['scoreBps'] >= 0 &&
        rawDim['scoreBps'] <= FULL_BPS
          ? rawDim['scoreBps']
          : null;
      const healthyThresholdBps =
        typeof rawDim['healthyThresholdBps'] === 'number' &&
        Number.isSafeInteger(rawDim['healthyThresholdBps'])
          ? rawDim['healthyThresholdBps']
          : 8500;
      const degradedThresholdBps =
        typeof rawDim['degradedThresholdBps'] === 'number' &&
        Number.isSafeInteger(rawDim['degradedThresholdBps'])
          ? rawDim['degradedThresholdBps']
          : 7000;
      result[dim] = {
        dimension: dim,
        status: sampleCount === 0 ? 'UNKNOWN' : status,
        sampleCount,
        scoreBps: sampleCount === 0 ? null : scoreBps,
        healthyThresholdBps,
        degradedThresholdBps,
      };
    } else if (typeof rawDim === 'string' && COGNITIVE_STATUS_SET.has(rawDim)) {
      result[dim] = {
        dimension: dim,
        status: rawDim as CognitiveHealthStatus,
        sampleCount: rawDim === 'UNKNOWN' ? 0 : 1,
        scoreBps: null,
        healthyThresholdBps: 8500,
        degradedThresholdBps: 7000,
      };
    } else {
      result[dim] = {
        dimension: dim,
        status: 'UNKNOWN',
        sampleCount: 0,
        scoreBps: null,
        healthyThresholdBps: 8500,
        degradedThresholdBps: 7000,
      };
    }
  }

  return result;
}

function mapSloSnapshotJoinedRow(row: RawSloSnapshotJoinedRow): SloObservationSnapshotRecord {
  const objectives = normalizeWindowObjectives(row.window_objectives_json);
  const cutoffParsed = parseTimestampColumn(row.cutoff_at, 'slo_observation_snapshot.cutoff_at');
  const startedMs =
    row.window_started_at !== null
      ? parseTimestampColumn(row.window_started_at, 'operation_window.started_at').ms
      : cutoffParsed.ms;
  const elapsedDays = Math.max(0, Math.floor((cutoffParsed.ms - startedMs) / MS_PER_DAY));

  const sampleCount = row.sample_count;
  const unknownCount = row.unknown_count;
  const errorBudgetRemainingBps = BigInt(row.error_budget_remaining_bps);
  const burnRateBps = BigInt(row.burn_rate_bps);
  const allowedErrorBps = BigInt(FULL_BPS - objectives.sloTargetSuccessBps);
  const errorRateBps = sampleCount === 0 ? 0n : allowedErrorBps - errorBudgetRemainingBps;
  const unknownRateBps =
    sampleCount === 0
      ? FULL_BPS_BIGINT
      : ceilDivBigInt(BigInt(unknownCount) * FULL_BPS_BIGINT, BigInt(sampleCount));

  const measuredRpoMs = parseBigIntColumn(
    row.measured_rpo_ms,
    'slo_observation_snapshot.measured_rpo_ms',
  );
  const measuredRtoMs = parseBigIntColumn(
    row.measured_rto_ms,
    'slo_observation_snapshot.measured_rto_ms',
  );
  const coldStartCostMicroUsd = nonNegativeMicroUsd(
    parseBigIntColumn(
      row.cold_start_cost_micro_usd,
      'slo_observation_snapshot.cold_start_cost_micro_usd',
    ),
  );
  const reuseCostMicroUsd = nonNegativeMicroUsd(
    parseBigIntColumn(row.reuse_cost_micro_usd, 'slo_observation_snapshot.reuse_cost_micro_usd'),
  );
  const totalCostMicroUsd = nonNegativeMicroUsd(coldStartCostMicroUsd + reuseCostMicroUsd);

  const cognitiveHealth = parseStoredCognitiveHealth(row.cognitive_health_json);
  const unknownDimensions: CognitiveHealthDimension[] = [];
  const unhealthyDimensions: CognitiveHealthDimension[] = [];
  const degradedDimensions: CognitiveHealthDimension[] = [];
  for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
    const dimRes = cognitiveHealth[dim];
    if (dimRes.status === 'UNKNOWN') {
      unknownDimensions.push(dim);
    } else if (dimRes.status === 'UNHEALTHY') {
      unhealthyDimensions.push(dim);
    } else if (dimRes.status === 'DEGRADED') {
      degradedDimensions.push(dim);
    }
  }

  let blockingReasons: readonly string[];
  if (
    Array.isArray(row.event_blocking_reasons) &&
    row.event_blocking_reasons.every((item): item is string => typeof item === 'string')
  ) {
    blockingReasons = [...row.event_blocking_reasons];
  } else {
    const reconstructed: string[] = [];
    if (elapsedDays < row.window_days) {
      reconstructed.push('window_duration_not_elapsed');
    }
    const hasRequiredSamples = sampleCount >= objectives.minRequiredSamples;
    if (!hasRequiredSamples) {
      reconstructed.push('insufficient_samples');
    }
    const withinUnknownRate = unknownRateBps <= BigInt(objectives.maxUnknownRateBps);
    const withinErrorBudget = errorBudgetRemainingBps >= 0n;
    const withinP95 = row.p95_ms <= objectives.maxP95Ms;
    const withinRpo = measuredRpoMs <= BigInt(objectives.maxRpoMs);
    const withinRto = measuredRtoMs <= BigInt(objectives.maxRtoMs);

    if (
      sampleCount > 0 &&
      !row.slo_passed &&
      hasRequiredSamples &&
      withinUnknownRate &&
      withinErrorBudget &&
      withinP95 &&
      withinRpo &&
      withinRto
    ) {
      reconstructed.push('missing_latency_samples');
    }
    if (!withinUnknownRate) {
      reconstructed.push('unknown_rate_exceeded');
    }
    if (!withinErrorBudget) {
      reconstructed.push('error_budget_exhausted');
    }
    if (!withinP95) {
      reconstructed.push('p95_latency_exceeded');
    }
    if (!withinRpo) {
      reconstructed.push('rpo_exceeded');
    }
    if (!withinRto) {
      reconstructed.push('rto_exceeded');
    }
    for (const dim of unhealthyDimensions) {
      reconstructed.push(`cognitive_health_unhealthy:${dim}`);
    }
    for (const dim of unknownDimensions) {
      reconstructed.push(`cognitive_health_unknown:${dim}`);
    }
    if (!row.eligible_for_promotion && reconstructed.length === 0) {
      reconstructed.push('hard_gates_not_passed');
    }
    blockingReasons = reconstructed;
  }

  return {
    snapshotId: sloSnapshotId(row.id),
    companyId: companyId(row.company_id),
    windowId: operationWindowId(row.window_id),
    windowDays: row.window_days,
    elapsedDays,
    cutoffAtIso: cutoffParsed.iso,
    sampleCount,
    p50Ms: row.p50_ms,
    p95Ms: row.p95_ms,
    p99Ms: row.p99_ms,
    errorRateBps,
    unknownRateBps,
    errorBudgetRemainingBps,
    burnRateBps,
    unknownCount,
    measuredRpoMs,
    measuredRtoMs,
    coldStartCostMicroUsd,
    reuseCostMicroUsd,
    totalCostMicroUsd,
    humanMinutes: row.human_minutes,
    cognitiveHealth,
    unknownDimensions,
    unhealthyDimensions,
    degradedDimensions,
    sloPassed: row.slo_passed,
    eligibleForMaturityPromotion: row.eligible_for_promotion,
    blockingReasons,
    snapshotDigest: row.snapshot_digest,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'slo_observation_snapshot.recorded_at')
      .iso,
  };
}

function mapRetrospectiveRow(row: RawRetrospectiveRow): OperationalRetrospectiveRecord {
  return {
    retrospectiveId: retrospectiveId(row.id),
    companyId: companyId(row.company_id),
    windowId: operationWindowId(row.window_id),
    snapshotId: sloSnapshotId(row.snapshot_id),
    ownerPrincipalId: principalId(row.owner_principal_id),
    reviewerPrincipalId: principalId(row.reviewer_principal_id),
    verdict: row.verdict,
    findings: parseJsonStringArray(row.findings_json, 'findings_json'),
    proposalRefs: parseJsonStringArray(row.proposal_refs_json, 'proposal_refs_json'),
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json, 'evidence_refs_json'),
    notes: row.notes,
    readOnlyAttribution: true,
    canMutateAuthority: false,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'operational_retrospective.recorded_at')
      .iso,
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

type MaturityTenantTable =
  | 'opc.principal'
  | 'opc.operation_window'
  | 'opc.slo_observation_snapshot'
  | 'opc.operational_retrospective';

async function collectNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly { readonly table: MaturityTenantTable; readonly id: string | null | undefined }[],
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
    const row = res.rows[0];
    if (row !== undefined) {
      nestedCompanyIds.push(companyId(row.company_id));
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

function classifyExplicitUsageCostCategory(
  metadataJson: unknown,
  billLine: string,
): 'COLD_START' | 'REUSE' | null {
  if (isPlainRecord(metadataJson)) {
    const rawCat =
      metadataJson['cost_category'] ??
      metadataJson['costCategory'] ??
      metadataJson['usage_kind'] ??
      metadataJson['usageKind'] ??
      metadataJson['phase'] ??
      metadataJson['category'];
    if (typeof rawCat === 'string') {
      const normalized = rawCat.trim().toUpperCase();
      if (normalized === 'COLD_START' || normalized === 'COLD-START') {
        return 'COLD_START';
      }
      if (normalized === 'REUSE') {
        return 'REUSE';
      }
    }
    if (metadataJson['cold_start'] === true || metadataJson['coldStart'] === true) {
      return 'COLD_START';
    }
    if (
      metadataJson['reuse'] === true ||
      metadataJson['cold_start'] === false ||
      metadataJson['coldStart'] === false
    ) {
      return 'REUSE';
    }
  }

  const lowerBill = billLine.trim().toLowerCase();
  if (lowerBill.startsWith('cold_start:') || lowerBill.startsWith('cold-start:')) {
    return 'COLD_START';
  }
  if (lowerBill.startsWith('reuse:')) {
    return 'REUSE';
  }
  return null;
}

// ============================================================================
// 1. Operation Windows (`PublishCapability`, human | service ONLY)
// ============================================================================

/**
 * Registers a pre-registered 30/90-day rolling SLO observation window (`PublishCapability`, `human | service` ONLY).
 * Enforces `evaluatorPrincipalId !== ownerPrincipalId` SoD at both application and DB levels.
 */
export async function registerOperationWindow(
  bus: CommandBus,
  input: RegisterOperationWindowInput,
): Promise<CommandExecutionResult<OperationWindowRecord>> {
  const requestedWindowId =
    input.windowId !== undefined ? operationWindowId(input.windowId) : null;
  const name = assertNonEmptyText(input.name, 'name');
  const businessScope = assertNonEmptyText(input.businessScope, 'businessScope');
  const windowDays = assertPositivePgInt32(input.windowDays, 'windowDays');
  const baselineRef = assertNonEmptyText(input.baselineRef, 'baselineRef');
  const metricPolicyVersion = assertNonEmptyText(input.metricPolicyVersion, 'metricPolicyVersion');
  const objectives = normalizeWindowObjectives(input.objectives);
  const ownerPrincipal = principalId(input.ownerPrincipalId);
  const evaluatorPrincipal = principalId(input.evaluatorPrincipalId);

  if (input.startImmediately !== undefined && typeof input.startImmediately !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'startImmediately must be a boolean');
  }
  const startImmediately = input.startImmediately === true;

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<OperationWindowRecord>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'register_operation_window',
          windowId: requestedWindowId,
          name,
          businessScope,
          windowDays,
          baselineRef,
          metricPolicyVersion,
          objectives,
          ownerPrincipalId: ownerPrincipal,
          evaluatorPrincipalId: evaluatorPrincipal,
          startImmediately,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.operation_window', id: requestedWindowId },
            { table: 'opc.principal', id: ownerPrincipal },
            { table: 'opc.principal', id: evaluatorPrincipal },
          ]),
        handler: async (tx) => {
          const assignedWindowId = requestedWindowId ?? operationWindowId(randomUUID());

          if (evaluatorPrincipal === ownerPrincipal) {
            const reason =
              'Operation window evaluatorPrincipalId must differ from ownerPrincipalId (SoD)';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'operation_window',
              targetId: assignedWindowId,
              reason,
              metadata: {
                action: 'register_operation_window',
                ownerPrincipalId: ownerPrincipal,
                evaluatorPrincipalId: evaluatorPrincipal,
              },
            });
            throw new OpcError('VALIDATION_ERROR', reason, {
              ownerPrincipalId: ownerPrincipal,
              evaluatorPrincipalId: evaluatorPrincipal,
            });
          }

          if (requestedWindowId !== null) {
            const dupRes = await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.operation_window WHERE id = $1',
              [assignedWindowId],
            );
            if (dupRes.rows.length > 0) {
              throw new OpcError('CONFLICT_CAS', 'OperationWindow ID already exists', {
                windowId: assignedWindowId,
              });
            }
          }

          const principalRes = await tx.client.query<{
            readonly id: string;
            readonly kind: string;
            readonly active: boolean;
          }>(
            `SELECT id, kind, active
             FROM opc.principal
             WHERE company_id = $1 AND id = ANY($2::uuid[])`,
            [tx.companyId, [ownerPrincipal, evaluatorPrincipal]],
          );
          const principalById = new Map(principalRes.rows.map((r) => [r.id, r]));
          const ownerRow = principalById.get(ownerPrincipal);
          const evaluatorRow = principalById.get(evaluatorPrincipal);
          if (ownerRow === undefined || evaluatorRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Owner or evaluator principal not found for company',
            );
          }
          if (!ownerRow.active || !evaluatorRow.active) {
            const reason =
              'Inactive principal cannot be assigned as operation window owner or evaluator';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'operation_window',
              targetId: assignedWindowId,
              reason,
              metadata: {
                action: 'register_operation_window',
                ownerPrincipalId: ownerPrincipal,
                ownerActive: ownerRow.active,
                evaluatorPrincipalId: evaluatorPrincipal,
                evaluatorActive: evaluatorRow.active,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              ownerPrincipalId: ownerPrincipal,
              evaluatorPrincipalId: evaluatorPrincipal,
            });
          }
          if (evaluatorRow.kind === 'agent') {
            const reason = 'Agent principal cannot be designated as operation window evaluator';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'operation_window',
              targetId: assignedWindowId,
              reason,
              metadata: {
                action: 'register_operation_window',
                evaluatorPrincipalId: evaluatorPrincipal,
                evaluatorKind: evaluatorRow.kind,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              evaluatorPrincipalId: evaluatorPrincipal,
              evaluatorKind: evaluatorRow.kind,
            });
          }

          const status: OperationWindowStatus = startImmediately ? 'ACTIVE' : 'DRAFT';
          const startedAtIso = startImmediately ? tx.nowIso : null;
          const objectivesJson = canonicalizeJson(objectives);

          const insertRes = await tx.client.query<RawOperationWindowRow>(
            `INSERT INTO opc.operation_window (
               company_id, id, name, business_scope, window_days, baseline_ref,
               metric_policy_version, objectives_json, owner_principal_id,
               evaluator_principal_id, status, started_at, ends_at, version,
               created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8::jsonb, $9,
               $10, $11, $12::timestamptz, NULL, 1,
               $13::timestamptz, $13::timestamptz
             )
             RETURNING ${OPERATION_WINDOW_COLUMNS}`,
            [
              tx.companyId,
              assignedWindowId,
              name,
              businessScope,
              windowDays,
              baselineRef,
              metricPolicyVersion,
              objectivesJson,
              ownerPrincipal,
              evaluatorPrincipal,
              status,
              startedAtIso,
              tx.nowIso,
            ],
          );

          const record = mapOperationWindowRow(insertRes.rows[0]!);
          return {
            result: record,
            targetType: 'operation_window',
            targetId: record.windowId,
            auditSummary: `Registered ${record.windowDays}-day operation window ${record.windowId} (${record.status})`,
            events: [
              {
                eventType: 'OPERATION_WINDOW_REGISTERED',
                aggregateType: 'operation_window',
                aggregateId: record.windowId,
                correlationKey: record.windowId,
                payload: {
                  windowId: record.windowId,
                  name: record.name,
                  businessScope: record.businessScope,
                  windowDays: record.windowDays,
                  baselineRef: record.baselineRef,
                  metricPolicyVersion: record.metricPolicyVersion,
                  ownerPrincipalId: record.ownerPrincipalId,
                  evaluatorPrincipalId: record.evaluatorPrincipalId,
                  status: record.status,
                  startedAtIso: record.startedAtIso,
                },
              },
            ],
          };
        },
      }),
    bus,
  );
}

/**
 * Transitions an `opc.operation_window` (`DRAFT -> ACTIVE | ABORTED`, `ACTIVE -> CLOSED | ABORTED`)
 * with optimistic CAS `expectedVersion` (`PublishCapability`, `human | service` ONLY).
 */
export async function transitionOperationWindow(
  bus: CommandBus,
  input: TransitionOperationWindowInput,
): Promise<CommandExecutionResult<OperationWindowRecord>> {
  const validWindowId = operationWindowId(input.windowId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const nextStatus = assertValidEnum<OperationWindowStatus>(
    input.nextStatus,
    OPERATION_WINDOW_STATUS_SET,
    'nextStatus',
  );
  const reason = input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : null;

  return await bus.execute<OperationWindowRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'transition_operation_window',
      windowId: validWindowId,
      expectedVersion,
      nextStatus,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.operation_window', id: validWindowId },
      ]),
    handler: async (tx) => {
      const currentRes = await tx.client.query<RawOperationWindowRow>(
        `SELECT ${OPERATION_WINDOW_COLUMNS}
         FROM opc.operation_window
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validWindowId],
      );
      const currentRow = currentRes.rows[0];
      if (currentRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Operation window not found or access denied',
        );
      }

      const currentVersion = parseSafeIntColumn(currentRow.version, 'operation_window.version');
      if (currentVersion !== expectedVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Operation window version mismatch (expected ${expectedVersion}, actual ${currentVersion})`,
          {
            windowId: validWindowId,
            expectedVersion,
            actualVersion: currentVersion,
          },
        );
      }

      assertOperationWindowTransition(currentRow.status, nextStatus);

      const updateRes = await tx.client.query<RawOperationWindowRow>(
        `UPDATE opc.operation_window
         SET status = $3,
             started_at = CASE
               WHEN $3 = 'ACTIVE' AND started_at IS NULL THEN $4::timestamptz
               ELSE started_at
             END,
             ends_at = CASE
               WHEN $3 = 'CLOSED' THEN GREATEST(started_at, $4::timestamptz)
               WHEN $3 = 'ABORTED' AND started_at IS NOT NULL THEN GREATEST(started_at, $4::timestamptz)
               ELSE ends_at
             END,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $5
         RETURNING ${OPERATION_WINDOW_COLUMNS}`,
        [tx.companyId, validWindowId, nextStatus, tx.nowIso, currentVersion],
      );
      const updatedRow = updateRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Operation window CAS update conflicted');
      }

      const record = mapOperationWindowRow(updatedRow);
      return {
        result: record,
        targetType: 'operation_window',
        targetId: record.windowId,
        auditSummary: `Transitioned operation window ${record.windowId}: ${currentRow.status} -> ${record.status} (v${record.version})`,
        events: [
          {
            eventType: 'OPERATION_WINDOW_TRANSITIONED',
            aggregateType: 'operation_window',
            aggregateId: record.windowId,
            correlationKey: record.windowId,
            payload: {
              windowId: record.windowId,
              fromStatus: currentRow.status,
              toStatus: record.status,
              version: record.version,
              startedAtIso: record.startedAtIso,
              endsAtIso: record.endsAtIso,
              reason,
            },
          },
        ],
      };
    },
  });
}

// ============================================================================
// 2. Live SLO Observation Snapshots (`PublishCapability`, human | service ONLY)
// ============================================================================

/**
 * Captures an immutable `opc.slo_observation_snapshot` by querying live PG16 execution tables
 * (`opc.run`, `opc.dispatch_attempt`, `opc.agent_request_ticket`, `opc.usage_entry`,
 * `opc.experiment_outcome`, `opc.recovery_drill`, `opc.memory_revision`, `opc.memory_conflict`)
 * over `[started_at, cutoff_at]`.
 * Enforces zero-sample `'UNKNOWN'` cognitive health honesty and blocks time-elapsed promotion
 * whenever samples, latency, DR, error budget, or any cognitive health gate fails.
 */
export async function captureSloObservationSnapshot(
  bus: CommandBus,
  input: CaptureSloObservationSnapshotInput,
): Promise<CommandExecutionResult<SloObservationSnapshotRecord>> {
  const validWindowId = operationWindowId(input.windowId);
  const requestedSnapshotId =
    input.snapshotId !== undefined ? sloSnapshotId(input.snapshotId) : null;
  const parsedCutoff = parseStrictIsoTimestamp(input.cutoffAt, 'cutoffAt');
  if (input.allHardGatesPassed !== undefined && typeof input.allHardGatesPassed !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'allHardGatesPassed must be a boolean');
  }
  const callerHardGatesPassed = input.allHardGatesPassed ?? true;
  const extraHumanMinutes =
    input.extraHumanMinutes !== undefined
      ? assertNonNegativePgInt32(input.extraHumanMinutes, 'extraHumanMinutes')
      : 0;
  const cognitiveObservations = normalizeCognitiveObservations(input.cognitiveObservations);

  const execResult = await bus.execute<SloObservationSnapshotRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'capture_slo_observation_snapshot',
      windowId: validWindowId,
      snapshotId: requestedSnapshotId,
      cutoffAt: parsedCutoff?.iso ?? null,
      allHardGatesPassed: callerHardGatesPassed,
      extraHumanMinutes,
      cognitiveObservations,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.operation_window', id: validWindowId },
        { table: 'opc.slo_observation_snapshot', id: requestedSnapshotId },
      ]),
    handler: async (tx) => {
      const assignedSnapshotId = requestedSnapshotId ?? sloSnapshotId(randomUUID());
      if (requestedSnapshotId !== null) {
        const dupRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.slo_observation_snapshot WHERE id = $1',
          [assignedSnapshotId],
        );
        if (dupRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'SloObservationSnapshot ID already exists', {
            snapshotId: assignedSnapshotId,
          });
        }
      }

      const winRes = await tx.client.query<RawOperationWindowRow>(
        `SELECT ${OPERATION_WINDOW_COLUMNS}
         FROM opc.operation_window
         WHERE company_id = $1 AND id = $2
         FOR SHARE`,
        [tx.companyId, validWindowId],
      );
      const winRow = winRes.rows[0];
      if (winRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Operation window not found or access denied',
        );
      }

      if ((winRow.status !== 'ACTIVE' && winRow.status !== 'CLOSED') || winRow.started_at === null) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot capture SLO observation snapshot on operation window in ${winRow.status} status`,
          { windowId: validWindowId, status: winRow.status },
        );
      }

      const objectives = normalizeWindowObjectives(winRow.objectives_json);
      const startedParsed = parseTimestampColumn(winRow.started_at, 'operation_window.started_at');
      const endsParsed =
        winRow.ends_at !== null
          ? parseTimestampColumn(winRow.ends_at, 'operation_window.ends_at')
          : null;

      const defaultNowMs = Math.max(tx.nowMs, startedParsed.ms);
      const requestedCutoffMs = parsedCutoff?.ms ?? defaultNowMs;
      const requestedCutoffIso = parsedCutoff?.iso ?? new Date(defaultNowMs).toISOString();
      if (requestedCutoffMs < startedParsed.ms) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `cutoffAt (${requestedCutoffIso}) cannot precede window started_at (${startedParsed.iso})`,
          {
            windowId: validWindowId,
            startedAtIso: startedParsed.iso,
            cutoffAtIso: requestedCutoffIso,
          },
        );
      }

      // Clamp to window ends_at when observing a CLOSED window after close.
      const effectiveCutoffMs =
        endsParsed !== null && requestedCutoffMs > endsParsed.ms ? endsParsed.ms : requestedCutoffMs;
      const effectiveCutoffIso =
        endsParsed !== null && requestedCutoffMs > endsParsed.ms
          ? endsParsed.iso
          : requestedCutoffIso;

      const windowBusinessScope = winRow.business_scope.trim();
      const isScopedWindow = windowBusinessScope !== '*';

      // 1. Live PG16 step runs in [started_at, effectiveCutoffIso]
      const runParams: unknown[] = isScopedWindow
        ? [tx.companyId, startedParsed.iso, effectiveCutoffIso, windowBusinessScope]
        : [tx.companyId, startedParsed.iso, effectiveCutoffIso];
      const runsRes = await tx.client.query<{
        readonly status: string;
        readonly start_ts: Date | string;
        readonly end_ts: Date | string | null;
      }>(
        `SELECT
           r.status,
           COALESCE(r.started_at, r.created_at) AS start_ts,
           COALESCE(r.ended_at, CASE WHEN r.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST') THEN r.updated_at ELSE NULL END) AS end_ts
         FROM opc.run r
         ${
           isScopedWindow
             ? `LEFT JOIN opc.task t
                  ON t.company_id = r.company_id
                 AND t.id = r.task_id
                LEFT JOIN opc.organization o
                  ON o.company_id = t.company_id
                 AND o.id = t.org_id`
             : ''
         }
         WHERE r.company_id = $1
           AND COALESCE(r.started_at, r.created_at) >= $2::timestamptz
           AND COALESCE(r.started_at, r.created_at) <= $3::timestamptz
           ${isScopedWindow ? 'AND COALESCE(t.business_scope, o.name) = $4' : ''}`,
        runParams,
      );

      let totalAttempts = 0;
      let failedAttempts = 0;
      let unknownCount = 0;
      const latenciesMs: number[] = [];

      for (const runRow of runsRes.rows) {
        totalAttempts += 1;
        const startMs = parseTimestampColumn(runRow.start_ts, 'run.start_ts').ms;
        const endMs =
          runRow.end_ts !== null ? parseTimestampColumn(runRow.end_ts, 'run.end_ts').ms : null;
        const completedBeforeCutoff = endMs !== null && endMs <= effectiveCutoffMs;

        if ((runRow.status === 'FAILED' || runRow.status === 'LOST') && (endMs === null || completedBeforeCutoff)) {
          failedAttempts += 1;
        }
        if (
          (runRow.status === 'SUCCEEDED' ||
            runRow.status === 'FAILED' ||
            runRow.status === 'CANCELLED' ||
            runRow.status === 'LOST') &&
          completedBeforeCutoff
        ) {
          const latency = Math.max(0, Math.round(endMs - startMs));
          latenciesMs.push(assertNonNegativePgInt32(latency, 'stepLatencyMs'));
        }
      }

      // 2. Live PG16 dispatch_attempt (including UNKNOWN external effects) in [started_at, effectiveCutoffIso]
      const dispatchParams: unknown[] = isScopedWindow
        ? [tx.companyId, startedParsed.iso, effectiveCutoffIso, windowBusinessScope]
        : [tx.companyId, startedParsed.iso, effectiveCutoffIso];
      const dispatchRes = await tx.client.query<{ readonly status: string }>(
        `SELECT da.status
         FROM opc.dispatch_attempt da
         ${
           isScopedWindow
             ? `LEFT JOIN opc.task t
                  ON t.company_id = da.company_id
                 AND t.id = da.task_id
                LEFT JOIN opc.organization o
                  ON o.company_id = t.company_id
                 AND o.id = t.org_id`
             : ''
         }
         WHERE da.company_id = $1
           AND COALESCE(da.handoff_at, da.created_at) >= $2::timestamptz
           AND COALESCE(da.handoff_at, da.created_at) <= $3::timestamptz
           ${isScopedWindow ? 'AND COALESCE(t.business_scope, o.name) = $4' : ''}`,
        dispatchParams,
      );
      for (const da of dispatchRes.rows) {
        totalAttempts += 1;
        if (da.status === 'UNKNOWN') {
          unknownCount += 1;
        }
      }

      // Include any orphan UNKNOWN request tickets not already represented by a dispatch_attempt row.
      const unlinkedTicketParams: unknown[] = isScopedWindow
        ? [tx.companyId, startedParsed.iso, effectiveCutoffIso, windowBusinessScope]
        : [tx.companyId, startedParsed.iso, effectiveCutoffIso];
      const unlinkedTicketRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.agent_request_ticket art
         ${
           isScopedWindow
             ? `LEFT JOIN opc.run r
                  ON r.company_id = art.company_id
                 AND r.id = art.run_id
                LEFT JOIN opc.step s
                  ON s.company_id = art.company_id
                 AND s.id = art.step_id
                LEFT JOIN opc.task t
                  ON t.company_id = art.company_id
                 AND t.id = COALESCE(art.task_id, r.task_id, s.task_id)
                LEFT JOIN opc.organization o
                  ON o.company_id = t.company_id
                 AND o.id = t.org_id`
             : ''
         }
         WHERE art.company_id = $1
           AND art.state = 'UNKNOWN'
           AND COALESCE(art.handoff_at, art.admitted_at, art.queued_at) >= $2::timestamptz
           AND COALESCE(art.handoff_at, art.admitted_at, art.queued_at) <= $3::timestamptz
           ${isScopedWindow ? 'AND COALESCE(t.business_scope, o.name) = $4' : ''}
           AND NOT EXISTS (
             SELECT 1
             FROM opc.dispatch_attempt da
             WHERE da.company_id = art.company_id
               AND da.ticket_id = art.id
           )`,
        unlinkedTicketParams,
      );
      const unlinkedUnknownTickets = Number.parseInt(unlinkedTicketRes.rows[0]!.cnt, 10);
      totalAttempts += unlinkedUnknownTickets;
      unknownCount += unlinkedUnknownTickets;

      assertNonNegativePgInt32(totalAttempts, 'sampleCount');

      // 3. Live PG16 usage_entry exact BigInt cold-start vs reuse separation
      const usageParams: unknown[] = isScopedWindow
        ? [tx.companyId, startedParsed.iso, effectiveCutoffIso, windowBusinessScope]
        : [tx.companyId, startedParsed.iso, effectiveCutoffIso];
      const usageRes = await tx.client.query<{
        readonly id: string;
        readonly amount: string | number | bigint;
        readonly correction_of: string | null;
        readonly task_id: string | null;
        readonly step_id: string | null;
        readonly bill_line: string;
        readonly metadata_json: unknown;
      }>(
        `SELECT u.id, u.amount, u.correction_of, u.task_id, u.step_id, u.bill_line, u.metadata_json
         FROM opc.usage_entry u
         ${
           isScopedWindow
             ? `LEFT JOIN opc.task t
                  ON t.company_id = u.company_id
                 AND t.id = u.task_id
                LEFT JOIN opc.organization o
                  ON o.company_id = t.company_id
                 AND o.id = t.org_id
                LEFT JOIN opc.usage_entry pu
                  ON pu.company_id = u.company_id
                 AND pu.id = u.correction_of
                LEFT JOIN opc.task pt
                  ON pt.company_id = pu.company_id
                 AND pt.id = pu.task_id
                LEFT JOIN opc.organization po
                  ON po.company_id = pt.company_id
                 AND po.id = pt.org_id`
             : ''
         }
         WHERE u.company_id = $1
           AND u.created_at >= $2::timestamptz
           AND u.created_at <= $3::timestamptz
           ${
             isScopedWindow
               ? `AND (
                    CASE
                      WHEN u.task_id IS NOT NULL THEN COALESCE(t.business_scope, o.name)
                      WHEN u.business_scope IS NOT NULL THEN u.business_scope
                      WHEN u.correction_of IS NOT NULL THEN (
                        CASE
                          WHEN pu.task_id IS NOT NULL THEN COALESCE(pt.business_scope, po.name)
                          ELSE pu.business_scope
                        END
                      )
                      ELSE NULL
                    END
                  ) = $4`
               : ''
           }
         ORDER BY u.created_at ASC, u.id ASC`,
        usageParams,
      );

      const priorTaskParams: unknown[] = isScopedWindow
        ? [tx.companyId, startedParsed.iso, windowBusinessScope]
        : [tx.companyId, startedParsed.iso];
      const priorTaskIdsRes = await tx.client.query<{ readonly task_id: string }>(
        `SELECT DISTINCT u.task_id
         FROM opc.usage_entry u
         ${
           isScopedWindow
             ? `LEFT JOIN opc.task t
                  ON t.company_id = u.company_id
                 AND t.id = u.task_id
                LEFT JOIN opc.organization o
                  ON o.company_id = t.company_id
                 AND o.id = t.org_id`
             : ''
         }
         WHERE u.company_id = $1
           AND u.task_id IS NOT NULL
           AND u.created_at < $2::timestamptz
           ${isScopedWindow ? 'AND COALESCE(t.business_scope, o.name) = $3' : ''}`,
        priorTaskParams,
      );
      const tasksWithPriorUsage = new Set(priorTaskIdsRes.rows.map((r) => r.task_id));

      const missingParentIds = usageRes.rows
        .map((r) => r.correction_of)
        .filter((id): id is string => id !== null && !usageRes.rows.some((u) => u.id === id));
      const parentCategoryMap = new Map<string, 'COLD_START' | 'REUSE'>();
      if (missingParentIds.length > 0) {
        const parentRes = await tx.client.query<{
          readonly id: string;
          readonly bill_line: string;
          readonly metadata_json: unknown;
        }>(
          `SELECT id, bill_line, metadata_json
           FROM opc.usage_entry
           WHERE company_id = $1 AND id = ANY($2::uuid[])`,
          [tx.companyId, missingParentIds],
        );
        for (const p of parentRes.rows) {
          parentCategoryMap.set(
            p.id,
            classifyExplicitUsageCostCategory(p.metadata_json, p.bill_line) ?? 'REUSE',
          );
        }
      }

      const categoryByUsageId = new Map<string, 'COLD_START' | 'REUSE'>();
      const firstColdStartStepByTask = new Map<string, string | null>();
      let coldStartRaw = 0n;
      let reuseRaw = 0n;

      for (const u of usageRes.rows) {
        const amt = parseBigIntColumn(u.amount, 'usage_entry.amount');
        let category = classifyExplicitUsageCostCategory(u.metadata_json, u.bill_line);
        if (category === null && u.correction_of !== null) {
          category =
            categoryByUsageId.get(u.correction_of) ??
            parentCategoryMap.get(u.correction_of) ??
            'REUSE';
        }
        if (category === null && u.task_id !== null) {
          if (tasksWithPriorUsage.has(u.task_id)) {
            category = 'REUSE';
          } else if (!firstColdStartStepByTask.has(u.task_id)) {
            firstColdStartStepByTask.set(u.task_id, u.step_id);
            category = 'COLD_START';
          } else if (
            u.step_id !== null &&
            firstColdStartStepByTask.get(u.task_id) === u.step_id
          ) {
            category = 'COLD_START';
          } else {
            category = 'REUSE';
          }
        }
        const finalCategory = category ?? 'REUSE';
        categoryByUsageId.set(u.id, finalCategory);
        if (finalCategory === 'COLD_START') {
          coldStartRaw += amt;
        } else {
          reuseRaw += amt;
        }
      }

      let coldStartBig = coldStartRaw;
      let reuseBig = reuseRaw;
      const totalUsage = coldStartBig + reuseBig;
      if (totalUsage <= 0n) {
        coldStartBig = 0n;
        reuseBig = 0n;
      } else if (coldStartBig < 0n) {
        coldStartBig = 0n;
        reuseBig = totalUsage;
      } else if (reuseBig < 0n) {
        reuseBig = 0n;
        coldStartBig = totalUsage;
      }

      // 4. Live PG16 experiment_outcome human_minutes in [started_at, effectiveCutoffIso]
      const expMinutesRes = await tx.client.query<{ readonly total_minutes: string | number | bigint }>(
        `SELECT COALESCE(SUM(latest.human_minutes), 0)::bigint AS total_minutes
         FROM (
           SELECT DISTINCT ON (assignment_id) human_minutes
           FROM opc.experiment_outcome
           WHERE company_id = $1
             AND created_at >= $2::timestamptz
             AND created_at <= $3::timestamptz
           ORDER BY assignment_id ASC, revision DESC
         ) AS latest`,
        [tx.companyId, startedParsed.iso, effectiveCutoffIso],
      );
      const experimentHumanMinutes = assertNonNegativePgInt32(
        parseSafeIntColumn(expMinutesRes.rows[0]?.total_minutes ?? 0, 'experiment_outcome.human_minutes'),
        'experimentHumanMinutes',
      );
      const humanMinutes = assertNonNegativePgInt32(
        experimentHumanMinutes + extraHumanMinutes,
        'humanMinutes',
      );

      // 5. Latest opc.recovery_drill within [started_at, effectiveCutoffIso]
      const drRes = await tx.client.query<{
        readonly rpo_ms: number;
        readonly rto_ms: number;
        readonly verdict: 'REARM_CANDIDATE' | 'KEEP_STOPPED';
      }>(
        `SELECT rpo_ms, rto_ms, verdict
         FROM opc.recovery_drill
         WHERE company_id = $1
           AND created_at >= $2::timestamptz
           AND created_at <= $3::timestamptz
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [tx.companyId, startedParsed.iso, effectiveCutoffIso],
      );
      const latestDr = drRes.rows[0];
      const measuredRpoMs =
        latestDr !== undefined ? latestDr.rpo_ms : objectives.maxRpoMs + 1;
      const measuredRtoMs =
        latestDr !== undefined ? latestDr.rto_ms : objectives.maxRtoMs + 1;
      const drHardGatePassed = latestDr !== undefined && latestDr.verdict === 'REARM_CANDIDATE';
      const allHardGatesPassed = callerHardGatesPassed && drHardGatePassed;

      // 6. Live PG16 memory_revision + memory_conflict -> memory_conflict_rate cognitive metric
      const memRevRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.memory_revision
         WHERE company_id = $1
           AND recorded_at >= $2::timestamptz
           AND recorded_at <= $3::timestamptz`,
        [tx.companyId, startedParsed.iso, effectiveCutoffIso],
      );
      const memRevCount = Number.parseInt(memRevRes.rows[0]!.cnt, 10);

      const memConflictRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.memory_conflict
         WHERE company_id = $1
           AND created_at <= $2::timestamptz
           AND (status = 'OPEN' OR (resolved_at IS NOT NULL AND resolved_at > $2::timestamptz))`,
        [tx.companyId, effectiveCutoffIso],
      );
      const openConflictCount = Number.parseInt(memConflictRes.rows[0]!.cnt, 10);

      const cognitiveMetrics: Partial<Record<CognitiveHealthDimension, CognitiveHealthMetricInput>> =
        {};
      for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
        const thresh = objectives.cognitiveThresholds?.[dim];
        const obs = cognitiveObservations[dim];

        if (dim === 'memory_conflict_rate') {
          if (memRevCount > 0) {
            const conflictRatioBps = ceilDivBigInt(
              BigInt(openConflictCount) * FULL_BPS_BIGINT,
              BigInt(memRevCount),
            );
            const clampedRatioBps =
              conflictRatioBps > FULL_BPS_BIGINT ? FULL_BPS_BIGINT : conflictRatioBps;
            const dbScoreBps = Number(FULL_BPS_BIGINT - clampedRatioBps);
            cognitiveMetrics[dim] = {
              sampleCount: memRevCount,
              scoreBps: dbScoreBps,
              ...(thresh !== undefined ? thresh : {}),
            };
          } else if (openConflictCount > 0) {
            cognitiveMetrics[dim] = {
              sampleCount: openConflictCount,
              scoreBps: 0,
              ...(thresh !== undefined ? thresh : {}),
            };
          } else if (obs !== undefined) {
            cognitiveMetrics[dim] = {
              sampleCount: obs.sampleCount,
              scoreBps: obs.scoreBps,
              ...(thresh !== undefined ? thresh : {}),
            };
          } else if (thresh !== undefined) {
            cognitiveMetrics[dim] = {
              sampleCount: 0,
              scoreBps: 0,
              ...thresh,
            };
          }
        } else if (obs !== undefined) {
          cognitiveMetrics[dim] = {
            sampleCount: obs.sampleCount,
            scoreBps: obs.scoreBps,
            ...(thresh !== undefined ? thresh : {}),
          };
        } else if (thresh !== undefined) {
          cognitiveMetrics[dim] = {
            sampleCount: 0,
            scoreBps: 0,
            ...thresh,
          };
        }
      }

      const elapsedDays = Math.max(0, Math.floor((effectiveCutoffMs - startedParsed.ms) / MS_PER_DAY));
      const evaluation = evaluateSloWindowSnapshot({
        windowDays: winRow.window_days,
        elapsedDays,
        minRequiredSamples: objectives.minRequiredSamples,
        latenciesMs,
        totalAttempts,
        failedAttempts,
        unknownCount,
        sloTargetSuccessBps: objectives.sloTargetSuccessBps,
        maxUnknownRateBps: objectives.maxUnknownRateBps,
        maxP95Ms: objectives.maxP95Ms,
        measuredRpoMs,
        maxRpoMs: objectives.maxRpoMs,
        measuredRtoMs,
        maxRtoMs: objectives.maxRtoMs,
        coldStartCostMicroUsd: coldStartBig,
        reuseCostMicroUsd: reuseBig,
        humanMinutes,
        allHardGatesPassed,
        cognitiveMetrics,
      });

      const snapshotDigest = sha256Canonical({
        companyId: tx.companyId,
        snapshotId: assignedSnapshotId,
        windowId: validWindowId,
        cutoffAtIso: effectiveCutoffIso,
        sampleCount: evaluation.sampleCount,
        p50Ms: evaluation.p50Ms,
        p95Ms: evaluation.p95Ms,
        p99Ms: evaluation.p99Ms,
        errorBudgetRemainingBps: evaluation.errorBudgetRemainingBps.toString(),
        burnRateBps: evaluation.burnRateBps.toString(),
        unknownCount,
        measuredRpoMs: String(measuredRpoMs),
        measuredRtoMs: String(measuredRtoMs),
        coldStartCostMicroUsd: evaluation.coldStartCostMicroUsd.toString(),
        reuseCostMicroUsd: evaluation.reuseCostMicroUsd.toString(),
        humanMinutes: evaluation.humanMinutes,
        cognitiveHealth: evaluation.cognitiveHealth,
        sloPassed: evaluation.sloPassed,
        eligibleForMaturityPromotion: evaluation.eligibleForMaturityPromotion,
        recordedByPrincipalId: tx.actor.principalId,
      });

      const insertRes = await tx.client.query<RawSloSnapshotRow>(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count, p50_ms, p95_ms, p99_ms,
           error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id, recorded_at
         ) VALUES (
           $1, $2, $3, $4::timestamptz, $5, $6, $7, $8,
           $9, $10, $11,
           $12, $13, $14, $15,
           $16, $17::jsonb, $18, $19,
           $20, $21, $22::timestamptz
         )
         RETURNING ${SLO_SNAPSHOT_COLUMNS}`,
        [
          tx.companyId,
          assignedSnapshotId,
          validWindowId,
          effectiveCutoffIso,
          evaluation.sampleCount,
          evaluation.p50Ms,
          evaluation.p95Ms,
          evaluation.p99Ms,
          Number(evaluation.errorBudgetRemainingBps),
          Number(evaluation.burnRateBps),
          unknownCount,
          String(measuredRpoMs),
          String(measuredRtoMs),
          evaluation.coldStartCostMicroUsd.toString(),
          evaluation.reuseCostMicroUsd.toString(),
          evaluation.humanMinutes,
          canonicalizeJson(evaluation.cognitiveHealth),
          evaluation.sloPassed,
          evaluation.eligibleForMaturityPromotion,
          snapshotDigest,
          tx.actor.principalId,
          tx.nowIso,
        ],
      );
      const row = insertRes.rows[0]!;
      const snapshot: SloObservationSnapshotRecord = {
        snapshotId: assignedSnapshotId,
        companyId: tx.companyId,
        windowId: validWindowId,
        windowDays: evaluation.windowDays,
        elapsedDays: evaluation.elapsedDays,
        cutoffAtIso: parseTimestampColumn(row.cutoff_at, 'slo_observation_snapshot.cutoff_at').iso,
        sampleCount: evaluation.sampleCount,
        p50Ms: evaluation.p50Ms,
        p95Ms: evaluation.p95Ms,
        p99Ms: evaluation.p99Ms,
        errorRateBps: evaluation.errorRateBps,
        unknownRateBps: evaluation.unknownRateBps,
        errorBudgetRemainingBps: evaluation.errorBudgetRemainingBps,
        burnRateBps: evaluation.burnRateBps,
        unknownCount,
        measuredRpoMs: BigInt(measuredRpoMs),
        measuredRtoMs: BigInt(measuredRtoMs),
        coldStartCostMicroUsd: evaluation.coldStartCostMicroUsd,
        reuseCostMicroUsd: evaluation.reuseCostMicroUsd,
        totalCostMicroUsd: evaluation.totalCostMicroUsd,
        humanMinutes: evaluation.humanMinutes,
        cognitiveHealth: evaluation.cognitiveHealth,
        unknownDimensions: evaluation.unknownDimensions,
        unhealthyDimensions: evaluation.unhealthyDimensions,
        degradedDimensions: evaluation.degradedDimensions,
        sloPassed: evaluation.sloPassed,
        eligibleForMaturityPromotion: evaluation.eligibleForMaturityPromotion,
        blockingReasons: evaluation.blockingReasons,
        snapshotDigest,
        recordedByPrincipalId: tx.actor.principalId,
        recordedAtIso: parseTimestampColumn(
          row.recorded_at,
          'slo_observation_snapshot.recorded_at',
        ).iso,
      };

      return {
        result: snapshot,
        receiptResult: serializeForCommandReceipt(snapshot) as SloObservationSnapshotRecord,
        targetType: 'slo_observation_snapshot',
        targetId: snapshot.snapshotId,
        auditSummary: `Captured SLO snapshot ${snapshot.snapshotId} for window ${snapshot.windowId} (samples=${snapshot.sampleCount}, sloPassed=${String(snapshot.sloPassed)}, promoEligible=${String(snapshot.eligibleForMaturityPromotion)})`,
        events: [
          {
            eventType: 'SLO_SNAPSHOT_CAPTURED',
            aggregateType: 'operation_window',
            aggregateId: snapshot.windowId,
            correlationKey: snapshot.windowId,
            payload: {
              snapshotId: snapshot.snapshotId,
              windowId: snapshot.windowId,
              elapsedDays: snapshot.elapsedDays,
              sampleCount: snapshot.sampleCount,
              unknownCount: snapshot.unknownCount,
              sloPassed: snapshot.sloPassed,
              eligibleForMaturityPromotion: snapshot.eligibleForMaturityPromotion,
              blockingReasons: snapshot.blockingReasons,
              coldStartCostMicroUsd: snapshot.coldStartCostMicroUsd.toString(),
              reuseCostMicroUsd: snapshot.reuseCostMicroUsd.toString(),
              snapshotDigest: snapshot.snapshotDigest,
            },
          },
        ],
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveSloSnapshotRecord(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 3. Read-Only Operational Retrospectives (`VerifyStep` not_producer SoD)
// ============================================================================

/**
 * Records an immutable, strictly read-only operational retrospective (`VerifyStep`).
 * - Enforces kernel `not_producer` SoD (`actorPrincipalId !== window.owner_principal_id`) + durable `DENY` audit.
 * - Verifies `(windowId, snapshotId)` parity.
 * - Strictly read-only attribution: executes ZERO mutations to grants, quotas, budget accounts, envelopes, or capability heads.
 */
export async function recordOperationalRetrospective(
  bus: CommandBus,
  input: RecordOperationalRetrospectiveInput,
): Promise<CommandExecutionResult<OperationalRetrospectiveRecord>> {
  const requestedRetroId =
    input.retrospectiveId !== undefined ? retrospectiveId(input.retrospectiveId) : null;
  const validWindowId = operationWindowId(input.windowId);
  const validSnapshotId = sloSnapshotId(input.snapshotId);
  const verdict = assertValidEnum<RetrospectiveVerdict>(
    input.verdict,
    RETROSPECTIVE_VERDICT_SET,
    'verdict',
  );
  const findings = normalizeStringArray(input.findings, 'findings');
  const proposalRefs = normalizeStringArray(input.proposalRefs, 'proposalRefs');
  const evidenceRefs = normalizeStringArray(input.evidenceRefs, 'evidenceRefs');
  if (input.notes !== undefined && typeof input.notes !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'notes must be a string');
  }
  const notes = (input.notes ?? '').trim();

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<OperationalRetrospectiveRecord>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'operation_window',
          targetId: validWindowId,
          metadata: {
            action: 'record_operational_retrospective',
            windowId: validWindowId,
          },
        },
        payload: {
          action: 'record_operational_retrospective',
          retrospectiveId: requestedRetroId,
          windowId: validWindowId,
          snapshotId: validSnapshotId,
          verdict,
          findings,
          proposalRefs,
          evidenceRefs,
          notes,
        },
        resolveAuthContext: async (tx) => {
          const winRes = await tx.client.query<{
            readonly company_id: string;
            readonly owner_principal_id: string;
          }>(
            `SELECT company_id, owner_principal_id
             FROM opc.operation_window
             WHERE id = $1`,
            [validWindowId],
          );
          const winRow = winRes.rows[0];
          const nestedOverrides = await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.slo_observation_snapshot', id: validSnapshotId },
            { table: 'opc.operational_retrospective', id: requestedRetroId },
          ]);
          const nestedIds: CompanyId[] = [...(nestedOverrides.resource?.nestedCompanyIds ?? [])];

          if (winRow === undefined) {
            const preAuth = evaluateCommandAuthorization({
              command: 'VerifyStep',
              nowMs: tx.guard.nowMs,
              companyStopped: tx.guard.stopped,
              actor: tx.actor,
              resource: {
                companyId: tx.companyId,
                ...(nestedIds.length > 0 ? { nestedCompanyIds: nestedIds } : {}),
                producerPrincipalId: EXTERNAL_WINDOW_PRODUCER_SENTINEL,
              },
            });
            if (!preAuth.allowed) {
              throw new OpcError(preAuth.code, preAuth.reason);
            }
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Operation window not found or access denied',
            );
          }

          if (winRow.company_id !== tx.companyId) {
            nestedIds.push(companyId(winRow.company_id));
          }

          return {
            resource: {
              companyId: tx.companyId,
              ...(nestedIds.length > 0 ? { nestedCompanyIds: nestedIds } : {}),
              ...(winRow.company_id === tx.companyId
                ? { producerPrincipalId: principalId(winRow.owner_principal_id) }
                : { producerPrincipalId: EXTERNAL_WINDOW_PRODUCER_SENTINEL }),
            },
          };
        },
        handler: async (tx) => {
          const winRes = await tx.client.query<{
            readonly id: string;
            readonly owner_principal_id: string;
            readonly evaluator_principal_id: string;
          }>(
            `SELECT id, owner_principal_id, evaluator_principal_id
             FROM opc.operation_window
             WHERE company_id = $1 AND id = $2
             FOR SHARE`,
            [tx.companyId, validWindowId],
          );
          const winRow = winRes.rows[0];
          if (winRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Operation window not found or access denied',
            );
          }

          if (tx.actor.principalId === winRow.owner_principal_id) {
            const reason = 'Command VerifyStep violates not_producer separation of duties';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'operation_window',
              targetId: validWindowId,
              reason,
              metadata: {
                action: 'record_operational_retrospective',
                windowId: validWindowId,
                ownerPrincipalId: winRow.owner_principal_id,
              },
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
              windowId: validWindowId,
              ownerPrincipalId: winRow.owner_principal_id,
            });
          }

          if (tx.actor.kind === 'agent') {
            const reason = 'Agent principals cannot record operational retrospectives';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'operation_window',
              targetId: validWindowId,
              reason,
              metadata: {
                action: 'record_operational_retrospective',
                windowId: validWindowId,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              windowId: validWindowId,
              actorPrincipalId: tx.actor.principalId,
              actorKind: tx.actor.kind,
            });
          }

          if (tx.actor.principalId !== winRow.evaluator_principal_id) {
            const reason =
              'Only the designated operation window evaluator may record a retrospective';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'operation_window',
              targetId: validWindowId,
              reason,
              metadata: {
                action: 'record_operational_retrospective',
                windowId: validWindowId,
                expectedEvaluatorPrincipalId: winRow.evaluator_principal_id,
                actualPrincipalId: tx.actor.principalId,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              windowId: validWindowId,
              expectedEvaluatorPrincipalId: winRow.evaluator_principal_id,
              actualPrincipalId: tx.actor.principalId,
            });
          }

          const snapRes = await tx.client.query<{
            readonly id: string;
            readonly window_id: string;
          }>(
            `SELECT id, window_id
             FROM opc.slo_observation_snapshot
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validSnapshotId],
          );
          const snapRow = snapRes.rows[0];
          if (snapRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'SLO observation snapshot not found or access denied',
            );
          }
          if (snapRow.window_id !== validWindowId) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `SLO snapshot ${validSnapshotId} does not belong to operation window ${validWindowId}`,
              {
                windowId: validWindowId,
                snapshotId: validSnapshotId,
                snapshotWindowId: snapRow.window_id,
              },
            );
          }

          const assignedRetroId = requestedRetroId ?? retrospectiveId(randomUUID());
          if (requestedRetroId !== null) {
            const dupRes = await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.operational_retrospective WHERE id = $1',
              [assignedRetroId],
            );
            if (dupRes.rows.length > 0) {
              throw new OpcError('CONFLICT_CAS', 'OperationalRetrospective ID already exists', {
                retrospectiveId: assignedRetroId,
              });
            }
          }

          const insertRes = await tx.client.query<RawRetrospectiveRow>(
            `INSERT INTO opc.operational_retrospective (
               company_id, id, window_id, snapshot_id, owner_principal_id, reviewer_principal_id,
               verdict, findings_json, proposal_refs_json, evidence_refs_json, notes, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12::timestamptz
             )
             RETURNING ${RETROSPECTIVE_COLUMNS}`,
            [
              tx.companyId,
              assignedRetroId,
              validWindowId,
              validSnapshotId,
              winRow.owner_principal_id,
              tx.actor.principalId,
              verdict,
              canonicalizeJson(findings),
              canonicalizeJson(proposalRefs),
              canonicalizeJson(evidenceRefs),
              notes,
              tx.nowIso,
            ],
          );

          const record = mapRetrospectiveRow(insertRes.rows[0]!);
          return {
            result: record,
            targetType: 'operational_retrospective',
            targetId: record.retrospectiveId,
            auditSummary: `Recorded ${record.verdict} operational retrospective ${record.retrospectiveId} for window ${record.windowId}`,
            events: [
              {
                eventType: 'OPERATIONAL_RETROSPECTIVE_RECORDED',
                aggregateType: 'operation_window',
                aggregateId: record.windowId,
                correlationKey: record.windowId,
                payload: {
                  retrospectiveId: record.retrospectiveId,
                  windowId: record.windowId,
                  snapshotId: record.snapshotId,
                  ownerPrincipalId: record.ownerPrincipalId,
                  reviewerPrincipalId: record.reviewerPrincipalId,
                  verdict: record.verdict,
                  findingsCount: record.findings.length,
                  proposalRefsCount: record.proposalRefs.length,
                  evidenceRefsCount: record.evidenceRefs.length,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (
        error instanceof OpcError &&
        (error.code === 'SEPARATION_OF_DUTIES_VIOLATION' || error.code === 'FORBIDDEN')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'VerifyStep',
          targetType: 'operation_window',
          targetId: validWindowId,
          reason: error.message,
          metadata: {
            action: 'record_operational_retrospective',
            windowId: validWindowId,
            snapshotId: validSnapshotId,
            verdict,
          },
        };
      }
      return null;
    },
  );
}

// ============================================================================
// 4. Read-Only Queries (`QueryAuthorizedView`)
// ============================================================================

/**
 * Lists `opc.operation_window` records for a company via `QueryAuthorizedView`.
 */
export async function listOperationWindows(
  bus: CommandBus,
  input: ListOperationWindowsInput,
): Promise<CommandExecutionResult<readonly OperationWindowRecord[]>> {
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<OperationWindowStatus>(input.status, OPERATION_WINDOW_STATUS_SET, 'status')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly OperationWindowRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListOperationWindows',
      status: statusFilter,
      limit,
    },
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      let statusClause = '';
      if (statusFilter !== null) {
        params.push(statusFilter);
        statusClause = `AND status = $${params.length}`;
      }

      const res = await tx.client.query<RawOperationWindowRow>(
        `SELECT ${OPERATION_WINDOW_COLUMNS}
         FROM opc.operation_window
         WHERE company_id = $1 ${statusClause}
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapOperationWindowRow);

      return {
        result: records,
        targetType: 'operation_window',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} operation window(s)`,
      };
    },
  });
}

/**
 * Lists immutable `opc.slo_observation_snapshot` records for a company via `QueryAuthorizedView`.
 */
export async function listSloSnapshots(
  bus: CommandBus,
  input: ListSloSnapshotsInput,
): Promise<CommandExecutionResult<readonly SloObservationSnapshotRecord[]>> {
  const windowFilter = input.windowId !== undefined ? operationWindowId(input.windowId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly SloObservationSnapshotRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListSloSnapshots',
      windowId: windowFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.operation_window', id: windowFilter },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      let windowClause = '';
      if (windowFilter !== null) {
        params.push(windowFilter);
        windowClause = `AND s.window_id = $${params.length}`;
      }

      const res = await tx.client.query<RawSloSnapshotJoinedRow>(
        `SELECT
           s.company_id, s.id, s.window_id, s.cutoff_at, s.sample_count,
           s.p50_ms, s.p95_ms, s.p99_ms, s.error_budget_remaining_bps, s.burn_rate_bps,
           s.unknown_count, s.measured_rpo_ms, s.measured_rto_ms,
           s.cold_start_cost_micro_usd, s.reuse_cost_micro_usd, s.human_minutes,
           s.cognitive_health_json, s.slo_passed, s.eligible_for_promotion,
           s.snapshot_digest, s.recorded_by_principal_id, s.recorded_at,
           w.window_days, w.started_at AS window_started_at, w.objectives_json AS window_objectives_json,
           ev.event_blocking_reasons
         FROM opc.slo_observation_snapshot s
         JOIN opc.operation_window w
           ON w.company_id = s.company_id
          AND w.id = s.window_id
         LEFT JOIN LATERAL (
           SELECT oe.payload_json->'blockingReasons' AS event_blocking_reasons
           FROM opc.outbox_event oe
           WHERE oe.company_id = s.company_id
             AND oe.event_type = 'SLO_SNAPSHOT_CAPTURED'
             AND oe.aggregate_id = s.window_id::text
             AND oe.payload_json->>'snapshotId' = s.id::text
           ORDER BY oe.stream_sequence DESC
           LIMIT 1
         ) ev ON true
         WHERE s.company_id = $1 ${windowClause}
         ORDER BY s.cutoff_at DESC, s.recorded_at DESC, s.id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapSloSnapshotJoinedRow);

      return {
        result: records,
        receiptResult: serializeForCommandReceipt(
          records,
        ) as readonly SloObservationSnapshotRecord[],
        targetType: 'slo_observation_snapshot',
        targetId: windowFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} SLO observation snapshot(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveSloSnapshotRecord),
    };
  }
  return execResult;
}

/**
 * Lists immutable `opc.operational_retrospective` records for a company via `QueryAuthorizedView`.
 */
export async function listRetrospectives(
  bus: CommandBus,
  input: ListRetrospectivesInput,
): Promise<CommandExecutionResult<readonly OperationalRetrospectiveRecord[]>> {
  const windowFilter = input.windowId !== undefined ? operationWindowId(input.windowId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly OperationalRetrospectiveRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListRetrospectives',
      windowId: windowFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.operation_window', id: windowFilter },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      let windowClause = '';
      if (windowFilter !== null) {
        params.push(windowFilter);
        windowClause = `AND window_id = $${params.length}`;
      }

      const res = await tx.client.query<RawRetrospectiveRow>(
        `SELECT ${RETROSPECTIVE_COLUMNS}
         FROM opc.operational_retrospective
         WHERE company_id = $1 ${windowClause}
         ORDER BY recorded_at DESC, id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapRetrospectiveRow);

      return {
        result: records,
        targetType: 'operational_retrospective',
        targetId: windowFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} operational retrospective(s)`,
      };
    },
  });
}
