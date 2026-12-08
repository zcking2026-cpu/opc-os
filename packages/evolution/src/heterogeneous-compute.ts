import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import {
  COMPUTE_LEASE_STATES,
  COMPUTE_NODE_STATUSES,
  COMPUTE_PLACEMENTS,
  COMPUTE_POOL_STATUSES,
  MAX_COMPUTE_ALLOCATION_CONSUMERS,
  computeAmortizedComputeCostMicroUsd,
  evaluateComputePlacementAndFallback,
  hasActiveGrant,
  type AmortizedComputeCostResult,
  type ComputeCostConsumerWeight,
  type ComputeLeaseState,
  type ComputeNodeStatus,
  type ComputePlacement,
  type ComputePlacementDecision,
  type ComputePoolPlacementSnapshot,
  type ComputePoolStatus,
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
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  computeLeaseId,
  computeNodeId,
  computePoolId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  stepId,
  taskId,
  type CompanyId,
  type ComputeLeaseId,
  type ComputeNodeId,
  type ComputePoolId,
  type MicroUsd,
  type PrincipalId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const execFileAsync = promisify(execFile);

const MAX_OBSERVED_CLOCK_SKEW_MS = 5_000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DOCKER_TERMINATION_VERIFIER_SOURCE = 'docker_runtime_inspect';
const DEFAULT_DOCKER_INSPECT_TIMEOUT_MS = 10_000;
const DOCKER_ZERO_FINISHED_AT = '0001-01-01T00:00:00Z';
const SAFE_DOCKER_CONTAINER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const TERMINATED_DOCKER_CONTAINER_STATES: ReadonlySet<string> = new Set(['exited', 'dead']);
const FENCED_OR_OFFLINE_NODE_STATUSES: ReadonlySet<ComputeNodeStatus> = new Set([
  'FENCED',
  'OFFLINE',
]);
const COMPUTE_PLACEMENT_SET: ReadonlySet<string> = new Set(COMPUTE_PLACEMENTS);
const COMPUTE_POOL_STATUS_SET: ReadonlySet<string> = new Set(COMPUTE_POOL_STATUSES);
const COMPUTE_NODE_STATUS_SET: ReadonlySet<string> = new Set(COMPUTE_NODE_STATUSES);
const COMPUTE_LEASE_STATE_SET: ReadonlySet<string> = new Set(COMPUTE_LEASE_STATES);
const NON_DEGRADABLE_POOL_STATUS_SET: ReadonlySet<ComputePoolStatus> = new Set([
  'ISOLATED',
  'OFFLINE',
  'DRAINING',
]);
const POLICY_DENY_REASONS: ReadonlySet<string> = new Set([
  'primary_pool_residency_mismatch',
  'fallback_residency_or_export_forbidden',
  'fallback_context_not_rebuilt',
  'fallback_tokenizer_not_recalculated',
  'fallback_quality_floor_unverified',
]);

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface ComputePoolRecord {
  readonly poolId: ComputePoolId;
  readonly companyId: CompanyId;
  readonly poolKey: string;
  readonly placement: ComputePlacement;
  readonly region: string;
  readonly dataResidencyPolicy: string;
  readonly isolationLevel: string;
  readonly vramCapacityMb: number;
  readonly observedVramMb: number | null;
  readonly vramReservedMb: number;
  readonly slotCapacity: number;
  readonly observedSlots: number | null;
  readonly slotsReserved: number;
  readonly emergencyReserveSlots: number;
  readonly maxTempCelsius: number;
  readonly observedTempCelsius: number | null;
  readonly maxObservationAgeSec: number;
  readonly observedAtIso: string | null;
  readonly capacityEvidenceRef: string | null;
  readonly hwAmortizationMicroUsdPerHour: MicroUsd;
  readonly energyMicroUsdPerHour: MicroUsd;
  readonly status: ComputePoolStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RegisterComputePoolInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly poolKey: string;
  readonly placement: ComputePlacement;
  readonly region: string;
  readonly dataResidencyPolicy: string;
  readonly isolationLevel: string;
  readonly vramCapacityMb: number;
  readonly slotCapacity: number;
  readonly emergencyReserveSlots: number;
  readonly maxTempCelsius: number;
  readonly maxObservationAgeSec: number;
  readonly hwAmortizationMicroUsdPerHour: MicroUsd;
  readonly energyMicroUsdPerHour: MicroUsd;
  readonly status?: ComputePoolStatus | undefined;
  readonly expectedVersion?: number | undefined;
}

export interface UpdateComputePoolObservationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly poolId: ComputePoolId;
  readonly expectedVersion: number;
  readonly observedVramMb: number | null;
  readonly observedSlots: number | null;
  readonly observedTempCelsius: number | null;
  readonly capacityEvidenceRef: string;
  readonly observedAtIso?: string | undefined;
}

export interface ComputeNodeRecord {
  readonly nodeId: ComputeNodeId;
  readonly companyId: CompanyId;
  readonly poolId: ComputePoolId;
  readonly servicePrincipalId: PrincipalId;
  readonly deploymentVersion: string;
  readonly failureDomain: string;
  readonly bootNonce: string;
  readonly activeSessionRef: string;
  readonly status: ComputeNodeStatus;
  readonly lastHeartbeatAtIso: string;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RegisterComputeNodeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly poolId: ComputePoolId;
  readonly servicePrincipalId: PrincipalId;
  readonly deploymentVersion: string;
  readonly failureDomain: string;
  readonly bootNonce: string;
  readonly activeSessionRef: string;
}

export interface RecordComputeHeartbeatInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly nodeId: ComputeNodeId;
  readonly bootNonce: string;
  readonly activeSessionRef: string;
  readonly nextStatus?: ComputeNodeStatus | undefined;
}

export interface ComputeLeaseRecord {
  readonly leaseId: ComputeLeaseId;
  readonly companyId: CompanyId;
  readonly poolId: ComputePoolId;
  readonly nodeId: ComputeNodeId | null;
  readonly holderPrincipalId: PrincipalId;
  readonly taskId: TaskId | null;
  readonly stepId: StepId | null;
  readonly vramReservedMb: number;
  readonly slotsReserved: number;
  readonly state: ComputeLeaseState;
  readonly leaseEpoch: bigint;
  readonly fallbackUsed: boolean;
  readonly fallbackTargetRef: string | null;
  readonly releaseEvidenceRef: string | null;
  readonly releasedAtIso: string | null;
  readonly amortizedCostMicroUsd: MicroUsd;
  readonly acquiredAtIso: string;
  readonly updatedAtIso: string;
  readonly workloadRef: string | null;
  readonly boundBootNonce: string | null;
}

export interface AcquireComputeLeaseFallbackInput {
  readonly targetPoolId: ComputePoolId;
  readonly contextRebuilt: boolean;
  readonly tokenizerRecalculated: boolean;
  readonly qualityFloorVerified: boolean;
  readonly remoteResidencyAllowed?: boolean | undefined;
}

export interface AcquireComputeLeaseInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly poolId: ComputePoolId;
  readonly nodeId?: ComputeNodeId | null | undefined;
  readonly workloadRef?: string | null | undefined;
  readonly holderPrincipalId: PrincipalId;
  readonly taskId?: TaskId | null | undefined;
  readonly stepId?: StepId | null | undefined;
  readonly requiredVramMb: number;
  readonly requiredSlots: number;
  readonly isEmergency: boolean;
  readonly requiredResidency: string;
  readonly allowRemoteFallback: boolean;
  readonly remoteResidencyAllowed?: boolean | undefined;
  readonly fallback?: AcquireComputeLeaseFallbackInput | undefined;
}

export interface AcquireComputeLeaseResult {
  readonly lease: ComputeLeaseRecord;
  readonly admittedPool: ComputePoolRecord;
  readonly placementDecision: ComputePlacementDecision;
}

export interface MarkComputeLeaseUnknownInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly leaseId: ComputeLeaseId;
  readonly reason: string;
}

export interface ComputeLeaseCostConsumerInput {
  readonly consumerId: string;
  readonly weight: number | bigint;
}

export interface ReleaseComputeLeaseInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly leaseId: ComputeLeaseId;
  readonly releaseEvidenceRef: string;
  readonly durationMsOverride?: number | undefined;
  readonly consumers?: readonly ComputeLeaseCostConsumerInput[] | undefined;
}

export interface ReleaseComputeLeaseResult {
  readonly lease: ComputeLeaseRecord;
  readonly pool: ComputePoolRecord;
  readonly amortization: AmortizedComputeCostResult;
}

export interface ComputeWorkerTerminationCheckRequest {
  readonly companyId: CompanyId;
  readonly leaseId: ComputeLeaseId;
  readonly nodeId: ComputeNodeId | null;
  readonly bootNonce: string | null;
  readonly workloadRef: string | null;
  readonly leaseEpoch: number;
}

export type ComputeWorkerTerminationCheckInput = ComputeWorkerTerminationCheckRequest;

export interface ComputeWorkerTerminationCheckResult {
  readonly terminated: boolean;
  readonly verifierSource: string;
  readonly exitEvidenceHash: string;
  readonly reason?: string | undefined;
}

export interface ComputeWorkerTerminationVerifierPort {
  verifyWorkerTerminated(
    req: ComputeWorkerTerminationCheckRequest,
  ): Promise<ComputeWorkerTerminationCheckResult>;
}

export interface DockerComputeTerminationVerifierOptions {
  readonly dockerBinary?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface RecordComputeTerminationEvidenceInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly leaseId: ComputeLeaseId;
}

export interface ComputeTerminationEvidenceView {
  readonly evidenceId: string;
  readonly companyId: CompanyId;
  readonly leaseId: ComputeLeaseId;
  readonly nodeId: ComputeNodeId | null;
  readonly bootNonce: string | null;
  readonly leaseEpoch: number;
  readonly verifierSource: string;
  readonly exitEvidenceHash: string;
  readonly verifiedStopped: true;
  readonly verifiedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface ListComputeTerminationEvidenceInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly leaseId?: ComputeLeaseId | undefined;
  readonly nodeId?: ComputeNodeId | undefined;
  readonly limit?: number | undefined;
}

export interface ListComputePoolsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly placement?: ComputePlacement | undefined;
  readonly status?: ComputePoolStatus | undefined;
  readonly region?: string | undefined;
  readonly limit?: number | undefined;
}

export interface ListComputeNodesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly poolId?: ComputePoolId | undefined;
  readonly status?: ComputeNodeStatus | undefined;
  readonly limit?: number | undefined;
}

export interface ListComputeLeasesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly poolId?: ComputePoolId | undefined;
  readonly state?: ComputeLeaseState | undefined;
  readonly holderPrincipalId?: PrincipalId | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw PostgreSQL Row Shapes & Column Lists
// ============================================================================

interface RawComputePoolRow {
  readonly id: string;
  readonly company_id: string;
  readonly pool_key: string;
  readonly placement: ComputePlacement;
  readonly region: string;
  readonly data_residency_policy: string;
  readonly isolation_level: string;
  readonly vram_capacity_mb: string | number;
  readonly observed_vram_mb: string | number | null;
  readonly vram_reserved_mb: string | number;
  readonly slot_capacity: string | number;
  readonly observed_slots: string | number | null;
  readonly slots_reserved: string | number;
  readonly emergency_reserve_slots: string | number;
  readonly max_temp_celsius: string | number;
  readonly observed_temp_celsius: string | number | null;
  readonly max_observation_age_sec: string | number;
  readonly observed_at: Date | string | null;
  readonly capacity_evidence_ref: string | null;
  readonly hw_amortization_micro_usd_per_hour: string | number;
  readonly energy_micro_usd_per_hour: string | number;
  readonly status: ComputePoolStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawComputeNodeRow {
  readonly id: string;
  readonly company_id: string;
  readonly pool_id: string;
  readonly service_principal_id: string;
  readonly deployment_version: string;
  readonly failure_domain: string;
  readonly boot_nonce: string;
  readonly active_session_ref: string;
  readonly status: ComputeNodeStatus;
  readonly last_heartbeat_at: Date | string;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawComputeLeaseRow {
  readonly id: string;
  readonly company_id: string;
  readonly pool_id: string;
  readonly node_id: string | null;
  readonly holder_principal_id: string;
  readonly task_id: string | null;
  readonly step_id: string | null;
  readonly vram_reserved_mb: string | number;
  readonly slots_reserved: string | number;
  readonly state: ComputeLeaseState;
  readonly lease_epoch: string | number;
  readonly fallback_used: boolean;
  readonly fallback_target_ref: string | null;
  readonly release_evidence_ref: string | null;
  readonly released_at: Date | string | null;
  readonly amortized_cost_micro_usd: string | number;
  readonly acquired_at: Date | string;
  readonly updated_at: Date | string;
  readonly workload_ref: string | null;
  readonly bound_boot_nonce: string | null;
}

interface RawComputeTerminationEvidenceRow {
  readonly id: string;
  readonly company_id: string;
  readonly lease_id: string;
  readonly node_id: string | null;
  readonly boot_nonce: string | null;
  readonly lease_epoch: string | number;
  readonly verifier_source: string;
  readonly exit_evidence_hash: string;
  readonly verified_stopped: boolean;
  readonly verified_by_principal_id: string;
  readonly recorded_at: Date | string;
}

const COMPUTE_POOL_COLUMNS = `
  id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
  vram_capacity_mb, observed_vram_mb, vram_reserved_mb,
  slot_capacity, observed_slots, slots_reserved, emergency_reserve_slots,
  max_temp_celsius, observed_temp_celsius, max_observation_age_sec, observed_at,
  capacity_evidence_ref, hw_amortization_micro_usd_per_hour, energy_micro_usd_per_hour,
  status, version, created_at, updated_at
`;

const COMPUTE_NODE_COLUMNS = `
  id, company_id, pool_id, service_principal_id, deployment_version, failure_domain,
  boot_nonce, active_session_ref, status, last_heartbeat_at, version, created_at, updated_at
`;

const COMPUTE_LEASE_COLUMNS = `
  id, company_id, pool_id, node_id, holder_principal_id, task_id, step_id,
  vram_reserved_mb, slots_reserved, state, lease_epoch, fallback_used, fallback_target_ref,
  release_evidence_ref, released_at, amortized_cost_micro_usd, acquired_at, updated_at,
  workload_ref, bound_boot_nonce
`;

const COMPUTE_TERMINATION_EVIDENCE_COLUMNS = `
  id, company_id, lease_id, node_id, boot_nonce, lease_epoch,
  verifier_source, exit_evidence_hash, verified_stopped,
  verified_by_principal_id, recorded_at
`;

// ============================================================================
// Validation, Serialization & Revival Helpers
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

function normalizeOptionalNonEmptyText(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertNonEmptyText(value, field);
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

function reviveComputePoolRecord(record: ComputePoolRecord): ComputePoolRecord {
  return {
    ...record,
    hwAmortizationMicroUsdPerHour: nonNegativeMicroUsd(
      reviveBigIntField(record.hwAmortizationMicroUsdPerHour, 'hwAmortizationMicroUsdPerHour'),
    ),
    energyMicroUsdPerHour: nonNegativeMicroUsd(
      reviveBigIntField(record.energyMicroUsdPerHour, 'energyMicroUsdPerHour'),
    ),
  };
}

function reviveComputeLeaseRecord(record: ComputeLeaseRecord): ComputeLeaseRecord {
  return {
    ...record,
    leaseEpoch: reviveBigIntField(record.leaseEpoch, 'leaseEpoch'),
    amortizedCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.amortizedCostMicroUsd, 'amortizedCostMicroUsd'),
    ),
  };
}

function reviveAcquireComputeLeaseResult(
  result: AcquireComputeLeaseResult,
): AcquireComputeLeaseResult {
  return {
    ...result,
    lease: reviveComputeLeaseRecord(result.lease),
    admittedPool: reviveComputePoolRecord(result.admittedPool),
  };
}

function reviveReleaseComputeLeaseResult(
  result: ReleaseComputeLeaseResult,
): ReleaseComputeLeaseResult {
  return {
    lease: reviveComputeLeaseRecord(result.lease),
    pool: reviveComputePoolRecord(result.pool),
    amortization: {
      ...result.amortization,
      hardwareCostMicroUsd: nonNegativeMicroUsd(
        reviveBigIntField(
          result.amortization.hardwareCostMicroUsd,
          'amortization.hardwareCostMicroUsd',
        ),
      ),
      energyCostMicroUsd: nonNegativeMicroUsd(
        reviveBigIntField(
          result.amortization.energyCostMicroUsd,
          'amortization.energyCostMicroUsd',
        ),
      ),
      totalMicroUsd: nonNegativeMicroUsd(
        reviveBigIntField(result.amortization.totalMicroUsd, 'amortization.totalMicroUsd'),
      ),
      totalWeight: reviveBigIntField(result.amortization.totalWeight, 'amortization.totalWeight'),
      suspenseMicroUsd: nonNegativeMicroUsd(
        reviveBigIntField(result.amortization.suspenseMicroUsd, 'amortization.suspenseMicroUsd'),
      ),
      allocations: result.amortization.allocations.map((allocation, idx) => ({
        ...allocation,
        weight: reviveBigIntField(allocation.weight, `amortization.allocations[${idx}].weight`),
        allocatedMicroUsd: nonNegativeMicroUsd(
          reviveBigIntField(
            allocation.allocatedMicroUsd,
            `amortization.allocations[${idx}].allocatedMicroUsd`,
          ),
        ),
      })),
    },
  };
}

type TenantRefTable =
  | 'opc.compute_pool'
  | 'opc.compute_node_registration'
  | 'opc.compute_lease'
  | 'opc.principal'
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
    if (deniedAuditEntry !== null && !wasDeniedAuditRecorded(error)) {
      await bus.recordDeniedAudit(deniedAuditEntry);
    }
    throw error;
  }
}

// ============================================================================
// Row Mappers & Domain Snapshot Helpers
// ============================================================================

function mapComputePoolRow(row: RawComputePoolRow): ComputePoolRecord {
  return {
    poolId: computePoolId(row.id),
    companyId: companyId(row.company_id),
    poolKey: row.pool_key,
    placement: row.placement,
    region: row.region,
    dataResidencyPolicy: row.data_residency_policy,
    isolationLevel: row.isolation_level,
    vramCapacityMb: parseSafeIntColumn(row.vram_capacity_mb, 'compute_pool.vram_capacity_mb'),
    observedVramMb:
      row.observed_vram_mb !== null
        ? parseSafeIntColumn(row.observed_vram_mb, 'compute_pool.observed_vram_mb')
        : null,
    vramReservedMb: parseSafeIntColumn(row.vram_reserved_mb, 'compute_pool.vram_reserved_mb'),
    slotCapacity: parseSafeIntColumn(row.slot_capacity, 'compute_pool.slot_capacity'),
    observedSlots:
      row.observed_slots !== null
        ? parseSafeIntColumn(row.observed_slots, 'compute_pool.observed_slots')
        : null,
    slotsReserved: parseSafeIntColumn(row.slots_reserved, 'compute_pool.slots_reserved'),
    emergencyReserveSlots: parseSafeIntColumn(
      row.emergency_reserve_slots,
      'compute_pool.emergency_reserve_slots',
    ),
    maxTempCelsius: parseSafeIntColumn(row.max_temp_celsius, 'compute_pool.max_temp_celsius'),
    observedTempCelsius:
      row.observed_temp_celsius !== null
        ? parseSafeIntColumn(row.observed_temp_celsius, 'compute_pool.observed_temp_celsius')
        : null,
    maxObservationAgeSec: parseSafeIntColumn(
      row.max_observation_age_sec,
      'compute_pool.max_observation_age_sec',
    ),
    observedAtIso:
      row.observed_at !== null
        ? parseTimestampColumn(row.observed_at, 'compute_pool.observed_at').iso
        : null,
    capacityEvidenceRef: row.capacity_evidence_ref,
    hwAmortizationMicroUsdPerHour: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.hw_amortization_micro_usd_per_hour,
        'compute_pool.hw_amortization_micro_usd_per_hour',
      ),
    ),
    energyMicroUsdPerHour: nonNegativeMicroUsd(
      parseBigIntColumn(row.energy_micro_usd_per_hour, 'compute_pool.energy_micro_usd_per_hour'),
    ),
    status: row.status,
    version: parseSafeIntColumn(row.version, 'compute_pool.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'compute_pool.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'compute_pool.updated_at').iso,
  };
}

function mapComputeNodeRow(row: RawComputeNodeRow): ComputeNodeRecord {
  return {
    nodeId: computeNodeId(row.id),
    companyId: companyId(row.company_id),
    poolId: computePoolId(row.pool_id),
    servicePrincipalId: principalId(row.service_principal_id),
    deploymentVersion: row.deployment_version,
    failureDomain: row.failure_domain,
    bootNonce: row.boot_nonce,
    activeSessionRef: row.active_session_ref,
    status: row.status,
    lastHeartbeatAtIso: parseTimestampColumn(
      row.last_heartbeat_at,
      'compute_node_registration.last_heartbeat_at',
    ).iso,
    version: parseSafeIntColumn(row.version, 'compute_node_registration.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'compute_node_registration.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'compute_node_registration.updated_at').iso,
  };
}

function mapComputeLeaseRow(row: RawComputeLeaseRow): ComputeLeaseRecord {
  return {
    leaseId: computeLeaseId(row.id),
    companyId: companyId(row.company_id),
    poolId: computePoolId(row.pool_id),
    nodeId: row.node_id !== null ? computeNodeId(row.node_id) : null,
    holderPrincipalId: principalId(row.holder_principal_id),
    taskId: row.task_id !== null ? taskId(row.task_id) : null,
    stepId: row.step_id !== null ? stepId(row.step_id) : null,
    vramReservedMb: parseSafeIntColumn(row.vram_reserved_mb, 'compute_lease.vram_reserved_mb'),
    slotsReserved: parseSafeIntColumn(row.slots_reserved, 'compute_lease.slots_reserved'),
    state: row.state,
    leaseEpoch: parseBigIntColumn(row.lease_epoch, 'compute_lease.lease_epoch'),
    fallbackUsed: row.fallback_used,
    fallbackTargetRef: row.fallback_target_ref,
    releaseEvidenceRef: row.release_evidence_ref,
    releasedAtIso:
      row.released_at !== null
        ? parseTimestampColumn(row.released_at, 'compute_lease.released_at').iso
        : null,
    amortizedCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.amortized_cost_micro_usd, 'compute_lease.amortized_cost_micro_usd'),
    ),
    acquiredAtIso: parseTimestampColumn(row.acquired_at, 'compute_lease.acquired_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'compute_lease.updated_at').iso,
    workloadRef: row.workload_ref,
    boundBootNonce: row.bound_boot_nonce,
  };
}

function mapComputeTerminationEvidenceRow(
  row: RawComputeTerminationEvidenceRow,
): ComputeTerminationEvidenceView {
  if (row.verified_stopped !== true) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Corrupted compute_termination_evidence row: verified_stopped must be true',
      { evidenceId: row.id },
    );
  }
  return {
    evidenceId: row.id,
    companyId: companyId(row.company_id),
    leaseId: computeLeaseId(row.lease_id),
    nodeId: row.node_id !== null ? computeNodeId(row.node_id) : null,
    bootNonce: row.boot_nonce,
    leaseEpoch: parseSafeIntColumn(row.lease_epoch, 'compute_termination_evidence.lease_epoch'),
    verifierSource: row.verifier_source,
    exitEvidenceHash: row.exit_evidence_hash,
    verifiedStopped: true,
    verifiedByPrincipalId: principalId(row.verified_by_principal_id),
    recordedAtIso: parseTimestampColumn(
      row.recorded_at,
      'compute_termination_evidence.recorded_at',
    ).iso,
  };
}

function buildPlacementSnapshot(
  row: RawComputePoolRow,
  nowMs: number,
): ComputePoolPlacementSnapshot {
  const observationAgeSec =
    row.observed_at === null
      ? null
      : Math.max(
          0,
          Math.floor(
            (nowMs - parseTimestampColumn(row.observed_at, 'compute_pool.observed_at').ms) / 1000,
          ),
        );

  return {
    status: row.status,
    placement: row.placement,
    vramCapacityMb: parseSafeIntColumn(row.vram_capacity_mb, 'compute_pool.vram_capacity_mb'),
    vramReservedMb: parseSafeIntColumn(row.vram_reserved_mb, 'compute_pool.vram_reserved_mb'),
    slotsCapacity: parseSafeIntColumn(row.slot_capacity, 'compute_pool.slot_capacity'),
    slotsReserved: parseSafeIntColumn(row.slots_reserved, 'compute_pool.slots_reserved'),
    emergencyReserveSlots: parseSafeIntColumn(
      row.emergency_reserve_slots,
      'compute_pool.emergency_reserve_slots',
    ),
    observedVramMb:
      row.observed_vram_mb !== null
        ? parseSafeIntColumn(row.observed_vram_mb, 'compute_pool.observed_vram_mb')
        : null,
    observedSlots:
      row.observed_slots !== null
        ? parseSafeIntColumn(row.observed_slots, 'compute_pool.observed_slots')
        : null,
    observationAgeSec,
    maxObservationAgeSec: parseSafeIntColumn(
      row.max_observation_age_sec,
      'compute_pool.max_observation_age_sec',
    ),
    observedTempCelsius:
      row.observed_temp_celsius !== null
        ? parseSafeIntColumn(row.observed_temp_celsius, 'compute_pool.observed_temp_celsius')
        : null,
    maxTempCelsius: parseSafeIntColumn(row.max_temp_celsius, 'compute_pool.max_temp_celsius'),
    dataResidencyPolicy: row.data_residency_policy,
  };
}

function evaluatePoolPlacementWithZeroSlotSupport(params: {
  readonly pool: ComputePoolPlacementSnapshot;
  readonly requiredVramMb: number;
  readonly requiredSlots: number;
  readonly isEmergency: boolean;
  readonly requiredResidency: string;
  readonly allowRemoteFallback: boolean;
  readonly remoteResidencyAllowed?: boolean | undefined;
  readonly fallback?:
    | {
        readonly targetResidencyPolicy: string;
        readonly remoteResidencyAllowed?: boolean | undefined;
        readonly contextRebuilt: boolean;
        readonly tokenizerRecalculated: boolean;
        readonly qualityFloorVerified: boolean;
      }
    | undefined;
}): ComputePlacementDecision {
  if (params.requiredSlots >= 1) {
    return evaluateComputePlacementAndFallback({
      pool: params.pool,
      request: {
        requiredVramMb: params.requiredVramMb,
        requiredSlots: params.requiredSlots,
        isEmergency: params.isEmergency,
        requiredResidency: params.requiredResidency,
        allowRemoteFallback: params.allowRemoteFallback,
        ...(params.remoteResidencyAllowed !== undefined
          ? { remoteResidencyAllowed: params.remoteResidencyAllowed }
          : {}),
      },
      ...(params.fallback !== undefined ? { fallback: params.fallback } : {}),
    });
  }

  // Domain evaluator requires requiredSlots >= 1, whereas VRAM-only leases may specify
  // requiredSlots === 0 when requiredVramMb > 0. Preserve null/dropped-slot anomaly detection.
  const minSlotNeeded = params.pool.slotsReserved + 1 + params.pool.emergencyReserveSlots;
  const preserveDroppedObservedSlots =
    params.pool.observedSlots !== null && params.pool.observedSlots < params.pool.slotsReserved;
  const adjustedPool: ComputePoolPlacementSnapshot = {
    ...params.pool,
    slotsCapacity: Math.max(params.pool.slotsCapacity, minSlotNeeded),
    observedSlots:
      params.pool.observedSlots === null || preserveDroppedObservedSlots
        ? params.pool.observedSlots
        : Math.max(params.pool.observedSlots, minSlotNeeded),
  };

  const decision = evaluateComputePlacementAndFallback({
    pool: adjustedPool,
    request: {
      requiredVramMb: params.requiredVramMb,
      requiredSlots: 1,
      isEmergency: params.isEmergency,
      requiredResidency: params.requiredResidency,
      allowRemoteFallback: params.allowRemoteFallback,
      ...(params.remoteResidencyAllowed !== undefined
        ? { remoteResidencyAllowed: params.remoteResidencyAllowed }
        : {}),
    },
    ...(params.fallback !== undefined ? { fallback: params.fallback } : {}),
  });

  if (decision.decision === 'ADMIT_PRIMARY') {
    return {
      ...decision,
      projectedSlotsReserved: params.pool.slotsReserved,
    };
  }
  return decision;
}

// ============================================================================
// 1. Compute Pool & Trusted Host Telemetry (PublishCapability: human | service)
// ============================================================================

/**
 * Registers or CAS-updates a heterogeneous compute pool (`PublishCapability`, `human | service` ONLY).
 * Never lowers `vramCapacityMb` or `slotCapacity` below currently reserved holds, and preserves
 * existing physical reservations and host telemetry on CAS updates.
 */
export async function registerComputePool(
  bus: CommandBus,
  input: RegisterComputePoolInput,
): Promise<CommandExecutionResult<ComputePoolRecord>> {
  const poolKey = assertNonEmptyText(input.poolKey, 'poolKey');
  const placement = assertValidEnum<ComputePlacement>(
    input.placement,
    COMPUTE_PLACEMENT_SET,
    'placement',
  );
  const region = assertNonEmptyText(input.region, 'region');
  const dataResidencyPolicy = assertNonEmptyText(input.dataResidencyPolicy, 'dataResidencyPolicy');
  const isolationLevel = assertNonEmptyText(input.isolationLevel, 'isolationLevel');
  const vramCapacityMb = assertNonNegativePgInt32(input.vramCapacityMb, 'vramCapacityMb');
  const slotCapacity = assertNonNegativePgInt32(input.slotCapacity, 'slotCapacity');
  const emergencyReserveSlots = assertNonNegativePgInt32(
    input.emergencyReserveSlots,
    'emergencyReserveSlots',
  );
  if (emergencyReserveSlots > slotCapacity) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `emergencyReserveSlots (${emergencyReserveSlots}) cannot exceed slotCapacity (${slotCapacity})`,
      { emergencyReserveSlots, slotCapacity },
    );
  }
  const maxTempCelsius = assertBoundedInt(input.maxTempCelsius, 'maxTempCelsius', 1, 150);
  const maxObservationAgeSec = assertPgPositiveInt32(
    input.maxObservationAgeSec,
    'maxObservationAgeSec',
  );
  const hwAmortizationMicroUsdPerHour = assertMicroUsdBigInt(
    input.hwAmortizationMicroUsdPerHour,
    'hwAmortizationMicroUsdPerHour',
  );
  const energyMicroUsdPerHour = assertMicroUsdBigInt(
    input.energyMicroUsdPerHour,
    'energyMicroUsdPerHour',
  );
  const requestedStatus =
    input.status !== undefined
      ? assertValidEnum<ComputePoolStatus>(input.status, COMPUTE_POOL_STATUS_SET, 'status')
      : undefined;
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  const execResult = await bus.execute<ComputePoolRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_compute_pool',
      poolKey,
      placement,
      region,
      dataResidencyPolicy,
      isolationLevel,
      vramCapacityMb,
      slotCapacity,
      emergencyReserveSlots,
      maxTempCelsius,
      maxObservationAgeSec,
      hwAmortizationMicroUsdPerHour: hwAmortizationMicroUsdPerHour.toString(),
      energyMicroUsdPerHour: energyMicroUsdPerHour.toString(),
      status: requestedStatus ?? null,
      expectedVersion: expectedVersion ?? null,
    },
    handler: async (tx) => {
      const existingRes = await tx.client.query<RawComputePoolRow>(
        `SELECT ${COMPUTE_POOL_COLUMNS}
         FROM opc.compute_pool
         WHERE company_id = $1 AND pool_key = $2
         FOR UPDATE`,
        [tx.companyId, poolKey],
      );
      const existingRow = existingRes.rows[0];

      let savedRow: RawComputePoolRow;
      if (existingRow === undefined) {
        if (expectedVersion !== undefined) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Cannot update compute pool '${poolKey}' with expectedVersion=${expectedVersion}: pool does not exist`,
            { poolKey, expectedVersion },
          );
        }
        const initialStatus: ComputePoolStatus = requestedStatus ?? 'ONLINE';
        const newPoolId = computePoolId(randomUUID());
        const insertRes = await tx.client.query<RawComputePoolRow>(
          `INSERT INTO opc.compute_pool (
             id, company_id, pool_key, placement, region, data_residency_policy, isolation_level,
             vram_capacity_mb, observed_vram_mb, vram_reserved_mb,
             slot_capacity, observed_slots, slots_reserved, emergency_reserve_slots,
             max_temp_celsius, observed_temp_celsius, max_observation_age_sec, observed_at,
             capacity_evidence_ref, hw_amortization_micro_usd_per_hour, energy_micro_usd_per_hour,
             status, version, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, NULL, 0,
             $9, NULL, 0, $10,
             $11, NULL, $12, NULL,
             NULL, $13, $14,
             $15, 1, $16::timestamptz, $16::timestamptz
           )
           RETURNING ${COMPUTE_POOL_COLUMNS}`,
          [
            newPoolId,
            tx.companyId,
            poolKey,
            placement,
            region,
            dataResidencyPolicy,
            isolationLevel,
            vramCapacityMb,
            slotCapacity,
            emergencyReserveSlots,
            maxTempCelsius,
            maxObservationAgeSec,
            hwAmortizationMicroUsdPerHour.toString(),
            energyMicroUsdPerHour.toString(),
            initialStatus,
            tx.nowIso,
          ],
        );
        savedRow = insertRes.rows[0]!;
      } else {
        const existingVersion = parseSafeIntColumn(existingRow.version, 'compute_pool.version');
        if (expectedVersion === undefined || expectedVersion !== existingVersion) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Compute pool '${poolKey}' version conflict: expected ${String(expectedVersion)}, found ${existingVersion}`,
            { poolKey, expectedVersion: expectedVersion ?? null, actualVersion: existingVersion },
          );
        }

        const existingVramReserved = parseSafeIntColumn(
          existingRow.vram_reserved_mb,
          'compute_pool.vram_reserved_mb',
        );
        const existingSlotsReserved = parseSafeIntColumn(
          existingRow.slots_reserved,
          'compute_pool.slots_reserved',
        );
        if (vramCapacityMb < existingVramReserved) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Cannot lower vramCapacityMb (${vramCapacityMb}) below currently reserved VRAM (${existingVramReserved}); drain and collect release proofs first`,
            { poolId: existingRow.id, vramCapacityMb, vramReservedMb: existingVramReserved },
          );
        }
        if (slotCapacity < existingSlotsReserved) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Cannot lower slotCapacity (${slotCapacity}) below currently reserved slots (${existingSlotsReserved}); drain and collect release proofs first`,
            { poolId: existingRow.id, slotCapacity, slotsReserved: existingSlotsReserved },
          );
        }

        const nextStatus: ComputePoolStatus = requestedStatus ?? existingRow.status;
        const updateRes = await tx.client.query<RawComputePoolRow>(
          `UPDATE opc.compute_pool
           SET placement = $3,
               region = $4,
               data_residency_policy = $5,
               isolation_level = $6,
               vram_capacity_mb = $7,
               slot_capacity = $8,
               emergency_reserve_slots = $9,
               max_temp_celsius = $10,
               max_observation_age_sec = $11,
               hw_amortization_micro_usd_per_hour = $12,
               energy_micro_usd_per_hour = $13,
               status = $14,
               version = version + 1,
               updated_at = $15::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${COMPUTE_POOL_COLUMNS}`,
          [
            tx.companyId,
            existingRow.id,
            placement,
            region,
            dataResidencyPolicy,
            isolationLevel,
            vramCapacityMb,
            slotCapacity,
            emergencyReserveSlots,
            maxTempCelsius,
            maxObservationAgeSec,
            hwAmortizationMicroUsdPerHour.toString(),
            energyMicroUsdPerHour.toString(),
            nextStatus,
            tx.nowIso,
          ],
        );
        savedRow = updateRes.rows[0]!;
      }

      const record = mapComputePoolRow(savedRow);
      return {
        result: record,
        receiptResult: serializeForCommandReceipt(record) as ComputePoolRecord,
        targetType: 'compute_pool',
        targetId: record.poolId,
        auditSummary: `Registered compute pool '${record.poolKey}' (${record.placement}, ${record.status}, v${record.version})`,
        auditMetadata: {
          poolKey: record.poolKey,
          placement: record.placement,
          region: record.region,
          dataResidencyPolicy: record.dataResidencyPolicy,
          status: record.status,
          version: record.version,
        },
        events: [
          {
            eventType: 'COMPUTE_POOL_REGISTERED',
            aggregateType: 'compute_pool',
            aggregateId: record.poolId,
            correlationKey: record.poolKey,
            payload: {
              poolId: record.poolId,
              poolKey: record.poolKey,
              placement: record.placement,
              region: record.region,
              dataResidencyPolicy: record.dataResidencyPolicy,
              isolationLevel: record.isolationLevel,
              vramCapacityMb: record.vramCapacityMb,
              slotCapacity: record.slotCapacity,
              emergencyReserveSlots: record.emergencyReserveSlots,
              hwAmortizationMicroUsdPerHour: record.hwAmortizationMicroUsdPerHour.toString(),
              energyMicroUsdPerHour: record.energyMicroUsdPerHour.toString(),
              status: record.status,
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
      result: reviveComputePoolRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Updates trusted host telemetry for a compute pool (`PublishCapability`, `human | service` ONLY).
 * Rejects future clock skew (`> 5000ms`) and timestamp rollback, and on capacity drop below
 * reserved or thermal breach marks the pool `DEGRADED` WITHOUT truncating `vram_reserved_mb` / `slots_reserved`.
 */
export async function updateComputePoolObservation(
  bus: CommandBus,
  input: UpdateComputePoolObservationInput,
): Promise<CommandExecutionResult<ComputePoolRecord>> {
  const validPoolId = computePoolId(input.poolId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const observedVramMb =
    input.observedVramMb === null
      ? null
      : assertNonNegativePgInt32(input.observedVramMb, 'observedVramMb');
  const observedSlots =
    input.observedSlots === null
      ? null
      : assertNonNegativePgInt32(input.observedSlots, 'observedSlots');
  const observedTempCelsius =
    input.observedTempCelsius === null
      ? null
      : assertBoundedInt(input.observedTempCelsius, 'observedTempCelsius', -50, 200);
  const capacityEvidenceRef = assertNonEmptyText(input.capacityEvidenceRef, 'capacityEvidenceRef');

  let parsedObservedAtIso: string | null = null;
  let parsedObservedAtMs: number | null = null;
  if (input.observedAtIso !== undefined) {
    const cleanIso = assertNonEmptyText(input.observedAtIso, 'observedAtIso');
    const date = new Date(cleanIso);
    const ms = date.getTime();
    if (!Number.isFinite(ms)) {
      throw new OpcError('VALIDATION_ERROR', 'observedAtIso must be a valid ISO-8601 timestamp', {
        observedAtIso: input.observedAtIso,
      });
    }
    parsedObservedAtMs = ms;
    parsedObservedAtIso = date.toISOString();
  }

  const execResult = await bus.execute<ComputePoolRecord>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'update_compute_pool_observation',
      poolId: validPoolId,
      expectedVersion,
      observedVramMb,
      observedSlots,
      observedTempCelsius,
      capacityEvidenceRef,
      observedAtIso: parsedObservedAtIso,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.compute_pool', id: validPoolId },
      ]),
    handler: async (tx) => {
      const existingRes = await tx.client.query<RawComputePoolRow>(
        `SELECT ${COMPUTE_POOL_COLUMNS}
         FROM opc.compute_pool
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validPoolId],
      );
      const existingRow = existingRes.rows[0];
      if (existingRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Compute pool not found or access denied');
      }

      const existingVersion = parseSafeIntColumn(existingRow.version, 'compute_pool.version');
      if (existingVersion !== expectedVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Compute pool ${validPoolId} version conflict: expected ${expectedVersion}, found ${existingVersion}`,
          { poolId: validPoolId, expectedVersion, actualVersion: existingVersion },
        );
      }

      const resolvedObservedAtMs = parsedObservedAtMs ?? tx.nowMs;
      const resolvedObservedAtIso = parsedObservedAtIso ?? tx.nowIso;

      if (resolvedObservedAtMs > tx.nowMs + MAX_OBSERVED_CLOCK_SKEW_MS) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `observedAtIso exceeds maximum allowed future clock skew (${MAX_OBSERVED_CLOCK_SKEW_MS}ms)`,
          { observedAtIso: resolvedObservedAtIso, nowIso: tx.nowIso },
        );
      }
      if (existingRow.observed_at !== null) {
        const existingObservedMs = parseTimestampColumn(
          existingRow.observed_at,
          'compute_pool.observed_at',
        ).ms;
        if (resolvedObservedAtMs < existingObservedMs) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Compute pool observation timestamp cannot roll back before existing observed_at',
            {
              poolId: validPoolId,
              observedAtIso: resolvedObservedAtIso,
              existingObservedAtIso: new Date(existingObservedMs).toISOString(),
            },
          );
        }
      }

      const vramReservedMb = parseSafeIntColumn(
        existingRow.vram_reserved_mb,
        'compute_pool.vram_reserved_mb',
      );
      const slotsReserved = parseSafeIntColumn(
        existingRow.slots_reserved,
        'compute_pool.slots_reserved',
      );
      const maxTempCelsius = parseSafeIntColumn(
        existingRow.max_temp_celsius,
        'compute_pool.max_temp_celsius',
      );

      const anomalyDetected =
        (observedVramMb !== null && observedVramMb < vramReservedMb) ||
        (observedSlots !== null && observedSlots < slotsReserved) ||
        (observedTempCelsius !== null && observedTempCelsius > maxTempCelsius);

      const nextStatus: ComputePoolStatus =
        anomalyDetected && !NON_DEGRADABLE_POOL_STATUS_SET.has(existingRow.status)
          ? 'DEGRADED'
          : existingRow.status;

      // Never truncate vram_reserved_mb or slots_reserved during telemetry updates.
      const updateRes = await tx.client.query<RawComputePoolRow>(
        `UPDATE opc.compute_pool
         SET observed_vram_mb = $3,
             observed_slots = $4,
             observed_temp_celsius = $5,
             observed_at = $6::timestamptz,
             capacity_evidence_ref = $7,
             status = $8,
             version = version + 1,
             updated_at = $9::timestamptz
         WHERE company_id = $1 AND id = $2
         RETURNING ${COMPUTE_POOL_COLUMNS}`,
        [
          tx.companyId,
          validPoolId,
          observedVramMb,
          observedSlots,
          observedTempCelsius,
          resolvedObservedAtIso,
          capacityEvidenceRef,
          nextStatus,
          tx.nowIso,
        ],
      );

      const record = mapComputePoolRow(updateRes.rows[0]!);
      return {
        result: record,
        receiptResult: serializeForCommandReceipt(record) as ComputePoolRecord,
        targetType: 'compute_pool',
        targetId: record.poolId,
        auditSummary: `Updated compute pool '${record.poolKey}' telemetry (${record.status}, v${record.version})`,
        auditMetadata: {
          poolKey: record.poolKey,
          status: record.status,
          anomalyDetected,
          observedVramMb: record.observedVramMb,
          observedSlots: record.observedSlots,
          observedTempCelsius: record.observedTempCelsius,
          vramReservedMb: record.vramReservedMb,
          slotsReserved: record.slotsReserved,
          capacityEvidenceRef: record.capacityEvidenceRef,
          version: record.version,
        },
        events: [
          {
            eventType: 'COMPUTE_POOL_OBSERVATION_UPDATED',
            aggregateType: 'compute_pool',
            aggregateId: record.poolId,
            correlationKey: record.poolKey,
            payload: {
              poolId: record.poolId,
              poolKey: record.poolKey,
              status: record.status,
              anomalyDetected,
              observedVramMb: record.observedVramMb,
              observedSlots: record.observedSlots,
              observedTempCelsius: record.observedTempCelsius,
              vramReservedMb: record.vramReservedMb,
              slotsReserved: record.slotsReserved,
              observedAtIso: record.observedAtIso,
              capacityEvidenceRef: record.capacityEvidenceRef,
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
      result: reviveComputePoolRecord(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 2. Trusted Worker Node Registration & Fencing (RouteOrgRequest)
// ============================================================================

/**
 * Registers a worker compute node bound to an active `service` principal and unique `bootNonce`
 * (`RouteOrgRequest`). Rejects agent actors or non-service/inactive `servicePrincipalId` with a
 * durable `DENY` audit.
 */
export async function registerComputeNode(
  bus: CommandBus,
  input: RegisterComputeNodeInput,
): Promise<CommandExecutionResult<ComputeNodeRecord>> {
  const validPoolId = computePoolId(input.poolId);
  const validServicePrincipalId = principalId(input.servicePrincipalId);
  const deploymentVersion = assertNonEmptyText(input.deploymentVersion, 'deploymentVersion');
  const failureDomain = assertNonEmptyText(input.failureDomain, 'failureDomain');
  const bootNonce = assertNonEmptyText(input.bootNonce, 'bootNonce');
  const activeSessionRef = assertNonEmptyText(input.activeSessionRef, 'activeSessionRef');

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ComputeNodeRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'register_compute_node',
          poolId: validPoolId,
          servicePrincipalId: validServicePrincipalId,
          deploymentVersion,
          failureDomain,
          bootNonce,
          activeSessionRef,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_pool', id: validPoolId },
            { table: 'opc.principal', id: validServicePrincipalId },
          ]),
        handler: async (tx) => {
          const denyNodeReg = (reason: string, metadata: Record<string, unknown>): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_node_registration',
              targetId: validServicePrincipalId,
              reason,
              metadata: {
                poolId: validPoolId,
                servicePrincipalId: validServicePrincipalId,
                bootNonce,
                ...metadata,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              poolId: validPoolId,
              servicePrincipalId: validServicePrincipalId,
              ...metadata,
            });
          };

          if (tx.actor.kind === 'agent') {
            denyNodeReg('Agent principals cannot register compute worker nodes', {
              actorKind: tx.actor.kind,
            });
          }

          const poolRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id FROM opc.compute_pool WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validPoolId],
          );
          if (poolRes.rows[0] === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Compute pool not found or access denied');
          }

          const svcRes = await tx.client.query<{
            readonly id: string;
            readonly kind: string;
            readonly active: boolean;
          }>(
            `SELECT id, kind, active
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validServicePrincipalId],
          );
          const svcRow = svcRes.rows[0];
          if (svcRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Service principal not found or access denied',
            );
          }
          if (svcRow.kind !== 'service' || !svcRow.active) {
            denyNodeReg(
              `Compute node servicePrincipalId must be an active 'service' principal (found kind=${svcRow.kind}, active=${String(svcRow.active)})`,
              { principalKind: svcRow.kind, principalActive: svcRow.active },
            );
          }

          const dupNonceRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.compute_node_registration
             WHERE company_id = $1 AND boot_nonce = $2`,
            [tx.companyId, bootNonce],
          );
          if (dupNonceRes.rows[0] !== undefined) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute node bootNonce '${bootNonce}' is already registered for company`,
              { bootNonce, existingNodeId: dupNonceRes.rows[0].id },
            );
          }

          const newNodeId = computeNodeId(randomUUID());
          let insertRes;
          try {
            insertRes = await tx.client.query<RawComputeNodeRow>(
              `INSERT INTO opc.compute_node_registration (
                 id, company_id, pool_id, service_principal_id, deployment_version,
                 failure_domain, boot_nonce, active_session_ref, status, last_heartbeat_at,
                 version, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5,
                 $6, $7, $8, 'ACTIVE', $9::timestamptz,
                 1, $9::timestamptz, $9::timestamptz
               )
               RETURNING ${COMPUTE_NODE_COLUMNS}`,
              [
                newNodeId,
                tx.companyId,
                validPoolId,
                validServicePrincipalId,
                deploymentVersion,
                failureDomain,
                bootNonce,
                activeSessionRef,
                tx.nowIso,
              ],
            );
          } catch (error: unknown) {
            if (isPgUniqueViolation(error)) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute node bootNonce '${bootNonce}' is already registered`,
                { bootNonce },
              );
            }
            throw error;
          }

          const record = mapComputeNodeRow(insertRes.rows[0]!);
          return {
            result: record,
            targetType: 'compute_node_registration',
            targetId: record.nodeId,
            auditSummary: `Registered compute node ${record.nodeId} on pool ${record.poolId} (service=${record.servicePrincipalId})`,
            auditMetadata: {
              poolId: record.poolId,
              servicePrincipalId: record.servicePrincipalId,
              deploymentVersion: record.deploymentVersion,
              failureDomain: record.failureDomain,
              bootNonce: record.bootNonce,
              status: record.status,
            },
            events: [
              {
                eventType: 'COMPUTE_NODE_REGISTERED',
                aggregateType: 'compute_node_registration',
                aggregateId: record.nodeId,
                correlationKey: record.poolId,
                payload: {
                  nodeId: record.nodeId,
                  poolId: record.poolId,
                  servicePrincipalId: record.servicePrincipalId,
                  deploymentVersion: record.deploymentVersion,
                  failureDomain: record.failureDomain,
                  bootNonce: record.bootNonce,
                  activeSessionRef: record.activeSessionRef,
                  status: record.status,
                  version: record.version,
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
 * Records a worker node heartbeat (`RouteOrgRequest`). Rejects `FENCED` nodes, mismatched
 * `bootNonce`, or unauthorized actors with `FORBIDDEN` + durable `DENY` audit. Transitioning a
 * node to `FENCED` also marks all `ACTIVE` leases on that node as `UNKNOWN_DISCONNECTED` while
 * preserving pool VRAM/slot holds untouched.
 */
export async function recordComputeHeartbeat(
  bus: CommandBus,
  input: RecordComputeHeartbeatInput,
): Promise<CommandExecutionResult<ComputeNodeRecord>> {
  const validNodeId = computeNodeId(input.nodeId);
  const bootNonce = assertNonEmptyText(input.bootNonce, 'bootNonce');
  const activeSessionRef = assertNonEmptyText(input.activeSessionRef, 'activeSessionRef');
  const nextStatus =
    input.nextStatus !== undefined
      ? assertValidEnum<ComputeNodeStatus>(input.nextStatus, COMPUTE_NODE_STATUS_SET, 'nextStatus')
      : undefined;

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ComputeNodeRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'record_compute_heartbeat',
          nodeId: validNodeId,
          bootNonce,
          activeSessionRef,
          nextStatus: nextStatus ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_node_registration', id: validNodeId },
          ]),
        handler: async (tx) => {
          const existingRes = await tx.client.query<RawComputeNodeRow>(
            `SELECT ${COMPUTE_NODE_COLUMNS}
             FROM opc.compute_node_registration
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validNodeId],
          );
          const nodeRow = existingRes.rows[0];
          if (nodeRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Compute node not found or access denied');
          }

          const denyHeartbeat = (reason: string, metadata: Record<string, unknown>): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_node_registration',
              targetId: validNodeId,
              reason,
              metadata: {
                poolId: nodeRow.pool_id,
                servicePrincipalId: nodeRow.service_principal_id,
                currentStatus: nodeRow.status,
                ...metadata,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              nodeId: validNodeId,
              ...metadata,
            });
          };

          if (tx.actor.principalId !== nodeRow.service_principal_id && tx.actor.kind !== 'human') {
            denyHeartbeat(
              'Heartbeat actor must be the registered servicePrincipalId or a human operator',
              { actorKind: tx.actor.kind },
            );
          }

          if (nodeRow.status === 'FENCED') {
            denyHeartbeat('Fenced compute node cannot accept heartbeats or resurrect to ACTIVE', {
              attemptedNextStatus: nextStatus ?? null,
            });
          }

          if (nodeRow.boot_nonce !== bootNonce) {
            denyHeartbeat('Compute node boot_nonce mismatch', {
              suppliedBootNonce: bootNonce,
            });
          }

          const resolvedStatus: ComputeNodeStatus = nextStatus ?? nodeRow.status;
          const updateRes = await tx.client.query<RawComputeNodeRow>(
            `UPDATE opc.compute_node_registration
             SET active_session_ref = $3,
                 status = $4,
                 last_heartbeat_at = $5::timestamptz,
                 version = version + 1,
                 updated_at = $5::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${COMPUTE_NODE_COLUMNS}`,
            [tx.companyId, validNodeId, activeSessionRef, resolvedStatus, tx.nowIso],
          );
          const record = mapComputeNodeRow(updateRes.rows[0]!);

          const transitionedLeaseEvents: {
            readonly leaseId: string;
            readonly poolId: string;
            readonly leaseEpoch: string;
            readonly vramReservedMb: number;
            readonly slotsReserved: number;
          }[] = [];

          if (resolvedStatus === 'FENCED') {
            const fenceLeasesRes = await tx.client.query<{
              readonly id: string;
              readonly pool_id: string;
              readonly lease_epoch: string | number;
              readonly vram_reserved_mb: string | number;
              readonly slots_reserved: string | number;
            }>(
              `UPDATE opc.compute_lease
               SET state = 'UNKNOWN_DISCONNECTED',
                   lease_epoch = lease_epoch + 1,
                   updated_at = $3::timestamptz
               WHERE company_id = $1
                 AND node_id = $2
                 AND state = 'ACTIVE'
               RETURNING id, pool_id, lease_epoch, vram_reserved_mb, slots_reserved`,
              [tx.companyId, validNodeId, tx.nowIso],
            );

            const sortedRows = [...fenceLeasesRes.rows].sort((a, b) =>
              a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
            );
            for (const row of sortedRows) {
              transitionedLeaseEvents.push({
                leaseId: row.id,
                poolId: row.pool_id,
                leaseEpoch: parseBigIntColumn(row.lease_epoch, 'compute_lease.lease_epoch').toString(),
                vramReservedMb: parseSafeIntColumn(
                  row.vram_reserved_mb,
                  'compute_lease.vram_reserved_mb',
                ),
                slotsReserved: parseSafeIntColumn(
                  row.slots_reserved,
                  'compute_lease.slots_reserved',
                ),
              });
            }
          }

          return {
            result: record,
            targetType: 'compute_node_registration',
            targetId: record.nodeId,
            auditSummary: `Recorded heartbeat for compute node ${record.nodeId} (${record.status}, v${record.version})`,
            auditMetadata: {
              poolId: record.poolId,
              previousStatus: nodeRow.status,
              status: record.status,
              activeSessionRef: record.activeSessionRef,
              transitionedLeaseCount: transitionedLeaseEvents.length,
              version: record.version,
            },
            events: [
              {
                eventType: 'COMPUTE_NODE_HEARTBEAT_RECORDED',
                aggregateType: 'compute_node_registration',
                aggregateId: record.nodeId,
                correlationKey: record.poolId,
                payload: {
                  nodeId: record.nodeId,
                  poolId: record.poolId,
                  previousStatus: nodeRow.status,
                  status: record.status,
                  activeSessionRef: record.activeSessionRef,
                  lastHeartbeatAtIso: record.lastHeartbeatAtIso,
                  transitionedLeaseIds: transitionedLeaseEvents.map((l) => l.leaseId),
                  version: record.version,
                },
              },
              ...transitionedLeaseEvents.map((leaseEvt) => ({
                eventType: 'COMPUTE_LEASE_MARKED_UNKNOWN',
                aggregateType: 'compute_lease',
                aggregateId: leaseEvt.leaseId,
                correlationKey: leaseEvt.poolId,
                payload: {
                  leaseId: leaseEvt.leaseId,
                  poolId: leaseEvt.poolId,
                  nodeId: record.nodeId,
                  previousState: 'ACTIVE',
                  state: 'UNKNOWN_DISCONNECTED',
                  leaseEpoch: leaseEvt.leaseEpoch,
                  vramReservedMb: leaseEvt.vramReservedMb,
                  slotsReserved: leaseEvt.slotsReserved,
                  reason: 'compute_node_fenced',
                },
              })),
            ],
          };
        },
      }),
    bus,
  );
}

// ============================================================================
// 3. Atomic Compute Lease Admission, Disconnect Retention & Amortization
// ============================================================================

/**
 * Atomically admits and reserves GPU VRAM + compute slots under `company_guard` lock
 * (`RouteOrgRequest`, `LIFE-06-04`, `ENGX-03`, `GSE-02`). Locks pools in deterministic UUID order,
 * enforces observation freshness, thermal limits, `emergencyReserveSlots`, and residency-safe
 * local-to-remote fallback.
 */
export async function acquireComputeLease(
  bus: CommandBus,
  input: AcquireComputeLeaseInput,
): Promise<CommandExecutionResult<AcquireComputeLeaseResult>> {
  const validPoolId = computePoolId(input.poolId);
  const validNodeId =
    input.nodeId !== undefined && input.nodeId !== null ? computeNodeId(input.nodeId) : null;
  const explicitNullNodeId = input.nodeId === null;
  const explicitWorkloadRef: string | null | undefined =
    input.workloadRef === undefined
      ? undefined
      : input.workloadRef === null
        ? null
        : assertNonEmptyText(input.workloadRef, 'workloadRef');
  const validHolderPrincipalId = principalId(input.holderPrincipalId);
  const validTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  const validStepId =
    input.stepId !== undefined && input.stepId !== null ? stepId(input.stepId) : null;

  const requiredVramMb = assertNonNegativePgInt32(input.requiredVramMb, 'requiredVramMb');
  const requiredSlots = assertNonNegativePgInt32(input.requiredSlots, 'requiredSlots');
  if (requiredVramMb === 0 && requiredSlots === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'At least one of requiredVramMb or requiredSlots must be greater than 0',
      { requiredVramMb, requiredSlots },
    );
  }
  const isEmergency = assertBooleanField(input.isEmergency, 'isEmergency');
  const requiredResidency = assertNonEmptyText(input.requiredResidency, 'requiredResidency');
  const allowRemoteFallback = assertBooleanField(input.allowRemoteFallback, 'allowRemoteFallback');
  const remoteResidencyAllowed =
    input.remoteResidencyAllowed !== undefined
      ? assertBooleanField(input.remoteResidencyAllowed, 'remoteResidencyAllowed')
      : undefined;

  let normalizedFallback:
    | {
        readonly targetPoolId: ComputePoolId;
        readonly contextRebuilt: boolean;
        readonly tokenizerRecalculated: boolean;
        readonly qualityFloorVerified: boolean;
        readonly remoteResidencyAllowed?: boolean | undefined;
      }
    | undefined;
  if (input.fallback !== undefined) {
    if (!isPlainRecord(input.fallback)) {
      throw new OpcError('VALIDATION_ERROR', 'fallback must be a plain object');
    }
    if (typeof input.fallback.targetPoolId !== 'string') {
      throw new OpcError('VALIDATION_ERROR', 'fallback.targetPoolId must be a valid UUID');
    }
    const targetPoolId = computePoolId(input.fallback.targetPoolId);
    if (targetPoolId.toLowerCase() === validPoolId.toLowerCase()) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'fallback.targetPoolId must differ from primary poolId',
        { poolId: validPoolId, targetPoolId },
      );
    }
    const fbRemoteResidencyAllowed =
      input.fallback.remoteResidencyAllowed !== undefined
        ? assertBooleanField(
            input.fallback.remoteResidencyAllowed,
            'fallback.remoteResidencyAllowed',
          )
        : undefined;
    normalizedFallback = {
      targetPoolId,
      contextRebuilt: assertBooleanField(input.fallback.contextRebuilt, 'fallback.contextRebuilt'),
      tokenizerRecalculated: assertBooleanField(
        input.fallback.tokenizerRecalculated,
        'fallback.tokenizerRecalculated',
      ),
      qualityFloorVerified: assertBooleanField(
        input.fallback.qualityFloorVerified,
        'fallback.qualityFloorVerified',
      ),
      ...(fbRemoteResidencyAllowed !== undefined
        ? { remoteResidencyAllowed: fbRemoteResidencyAllowed }
        : {}),
    };
  }

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<AcquireComputeLeaseResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'acquire_compute_lease',
          poolId: validPoolId,
          nodeId: validNodeId,
          ...(explicitWorkloadRef !== undefined ? { workloadRef: explicitWorkloadRef } : {}),
          holderPrincipalId: validHolderPrincipalId,
          taskId: validTaskId,
          stepId: validStepId,
          requiredVramMb,
          requiredSlots,
          isEmergency,
          requiredResidency,
          allowRemoteFallback,
          remoteResidencyAllowed: remoteResidencyAllowed ?? null,
          fallback: normalizedFallback
            ? {
                targetPoolId: normalizedFallback.targetPoolId,
                contextRebuilt: normalizedFallback.contextRebuilt,
                tokenizerRecalculated: normalizedFallback.tokenizerRecalculated,
                qualityFloorVerified: normalizedFallback.qualityFloorVerified,
                remoteResidencyAllowed: normalizedFallback.remoteResidencyAllowed ?? null,
              }
            : null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_pool', id: validPoolId },
            { table: 'opc.compute_pool', id: normalizedFallback?.targetPoolId ?? null },
            { table: 'opc.compute_node_registration', id: validNodeId },
            { table: 'opc.principal', id: validHolderPrincipalId },
            { table: 'opc.task', id: validTaskId },
            { table: 'opc.step', id: validStepId },
          ]),
        handler: async (tx) => {
          const denyAdmission = (
            code: 'FORBIDDEN' | 'QUOTA_EXCEEDED',
            reason: string,
            targetId: string,
            metadata: Record<string, unknown>,
          ): never => {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_lease',
              targetId,
              reason,
              metadata,
            });
            throw new OpcError(code, reason, metadata);
          };

          // Lock all referenced pools in deterministic ascending UUID order to avoid deadlocks.
          const poolIdsToLock = [
            validPoolId,
            ...(normalizedFallback !== undefined ? [normalizedFallback.targetPoolId] : []),
          ].sort((a, b) => {
            const al = a.toLowerCase();
            const bl = b.toLowerCase();
            return al < bl ? -1 : al > bl ? 1 : 0;
          });

          const lockedPools = new Map<string, RawComputePoolRow>();
          for (const lockPoolId of poolIdsToLock) {
            const pRes = await tx.client.query<RawComputePoolRow>(
              `SELECT ${COMPUTE_POOL_COLUMNS}
               FROM opc.compute_pool
               WHERE company_id = $1 AND id = $2
               FOR UPDATE`,
              [tx.companyId, lockPoolId],
            );
            const pRow = pRes.rows[0];
            if (pRow !== undefined) {
              lockedPools.set(lockPoolId.toLowerCase(), pRow);
            }
          }

          const primaryPoolRow = lockedPools.get(validPoolId.toLowerCase());
          if (primaryPoolRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Compute pool not found or access denied');
          }

          let targetPoolRow: RawComputePoolRow | undefined;
          if (normalizedFallback !== undefined) {
            targetPoolRow = lockedPools.get(normalizedFallback.targetPoolId.toLowerCase());
            if (targetPoolRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Fallback compute pool not found or access denied',
              );
            }
          }

          if (
            tx.actor.kind === 'agent' &&
            tx.actor.principalId.toLowerCase() !== validHolderPrincipalId.toLowerCase()
          ) {
            denyAdmission(
              'FORBIDDEN',
              'Agent principals can only acquire compute leases for themselves as holderPrincipalId',
              validPoolId,
              {
                actorPrincipalId: tx.actor.principalId,
                holderPrincipalId: validHolderPrincipalId,
              },
            );
          }

          const holderRes = await tx.client.query<{
            readonly id: string;
            readonly kind: string;
            readonly active: boolean;
            readonly agent_lifecycle: string | null;
          }>(
            `SELECT id, kind, active, agent_lifecycle
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validHolderPrincipalId],
          );
          const holderRow = holderRes.rows[0];
          if (holderRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Holder principal not found or access denied',
            );
          }
          if (
            !holderRow.active ||
            (holderRow.kind === 'agent' && holderRow.agent_lifecycle !== 'ACTIVE')
          ) {
            denyAdmission(
              'FORBIDDEN',
              'Compute lease holder principal is inactive or agent lifecycle is not ACTIVE',
              validPoolId,
              {
                holderPrincipalId: validHolderPrincipalId,
                holderKind: holderRow.kind,
                holderActive: holderRow.active,
                agentLifecycle: holderRow.agent_lifecycle,
              },
            );
          }

          let primaryResolvedNodeId: ComputeNodeId | null = null;
          let primaryNodeBootNonce: string | null = null;
          if (validNodeId !== null) {
            const nodeRes = await tx.client.query<{
              readonly id: string;
              readonly pool_id: string;
              readonly status: ComputeNodeStatus;
              readonly boot_nonce: string;
            }>(
              `SELECT id, pool_id, status, boot_nonce
               FROM opc.compute_node_registration
               WHERE company_id = $1 AND id = $2
               FOR SHARE`,
              [tx.companyId, validNodeId],
            );
            const nodeRow = nodeRes.rows[0];
            if (nodeRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Compute node not found or access denied',
              );
            }
            if (nodeRow.pool_id.toLowerCase() !== validPoolId.toLowerCase()) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Compute node ${validNodeId} does not belong to pool ${validPoolId}`,
                { nodeId: validNodeId, poolId: validPoolId, actualPoolId: nodeRow.pool_id },
              );
            }
            if (nodeRow.status !== 'ACTIVE') {
              denyAdmission(
                'FORBIDDEN',
                `Compute node ${validNodeId} has status ${nodeRow.status} (ACTIVE required)`,
                validNodeId,
                { poolId: validPoolId, nodeId: validNodeId, nodeStatus: nodeRow.status },
              );
            }
            primaryResolvedNodeId = computeNodeId(nodeRow.id);
            primaryNodeBootNonce = nodeRow.boot_nonce;
          }

          if (validTaskId !== null) {
            const taskRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id FROM opc.task WHERE company_id = $1 AND id = $2`,
              [tx.companyId, validTaskId],
            );
            if (taskRes.rows[0] === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
            }
          }

          if (validStepId !== null) {
            const stepRes = await tx.client.query<{ readonly id: string; readonly task_id: string }>(
              `SELECT id, task_id FROM opc.step WHERE company_id = $1 AND id = $2`,
              [tx.companyId, validStepId],
            );
            const stepRow = stepRes.rows[0];
            if (stepRow === undefined) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
            }
            if (
              validTaskId !== null &&
              stepRow.task_id.toLowerCase() !== validTaskId.toLowerCase()
            ) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Step ${validStepId} does not belong to task ${validTaskId}`,
                { taskId: validTaskId, stepId: validStepId },
              );
            }
          }

          const primarySnapshot = buildPlacementSnapshot(primaryPoolRow, tx.nowMs);
          const fallbackEvalContext =
            normalizedFallback !== undefined && targetPoolRow !== undefined
              ? {
                  targetResidencyPolicy: targetPoolRow.data_residency_policy,
                  contextRebuilt: normalizedFallback.contextRebuilt,
                  tokenizerRecalculated: normalizedFallback.tokenizerRecalculated,
                  qualityFloorVerified: normalizedFallback.qualityFloorVerified,
                  ...(normalizedFallback.remoteResidencyAllowed !== undefined
                    ? { remoteResidencyAllowed: normalizedFallback.remoteResidencyAllowed }
                    : {}),
                }
              : undefined;

          const decision = evaluatePoolPlacementWithZeroSlotSupport({
            pool: primarySnapshot,
            requiredVramMb,
            requiredSlots,
            isEmergency,
            requiredResidency,
            allowRemoteFallback,
            ...(remoteResidencyAllowed !== undefined ? { remoteResidencyAllowed } : {}),
            ...(fallbackEvalContext !== undefined ? { fallback: fallbackEvalContext } : {}),
          });

          if (decision.decision === 'DENY_FREEZE') {
            const code: 'FORBIDDEN' | 'QUOTA_EXCEEDED' = decision.reasons.some((r) =>
              POLICY_DENY_REASONS.has(r),
            )
              ? 'FORBIDDEN'
              : 'QUOTA_EXCEEDED';
            denyAdmission(code, decision.reasons.join('; '), validPoolId, {
              poolId: validPoolId,
              poolStatus: primaryPoolRow.status,
              freezePool: decision.freezePool,
              reasons: decision.reasons,
              primaryDenialReasons: decision.primaryRejectionReasons,
              preservedVramReservedMb: decision.preservedVramReservedMb,
              preservedSlotsReserved: decision.preservedSlotsReserved,
            });
          }

          let admittedPoolRow: RawComputePoolRow;
          let leasedNodeId: ComputeNodeId | null = primaryResolvedNodeId;
          let boundBootNonce: string | null = primaryNodeBootNonce;
          let fallbackUsed = false;
          let fallbackTargetRef: string | null = null;

          const selectHealthyPoolNode = async (
            targetPoolId: string,
          ): Promise<{ readonly nodeId: ComputeNodeId; readonly bootNonce: string } | null> => {
            const selectedNodeRes = await tx.client.query<{
              readonly id: string;
              readonly boot_nonce: string;
            }>(
              `SELECT id, boot_nonce
               FROM opc.compute_node_registration
               WHERE company_id = $1 AND pool_id = $2 AND status = 'ACTIVE'
               ORDER BY last_heartbeat_at DESC, id ASC
               LIMIT 1
               FOR SHARE`,
              [tx.companyId, targetPoolId],
            );
            const selectedNode = selectedNodeRes.rows[0];
            if (selectedNode === undefined) {
              return null;
            }
            return {
              nodeId: computeNodeId(selectedNode.id),
              bootNonce: selectedNode.boot_nonce,
            };
          };

          if (decision.decision === 'FALLBACK_REMOTE') {
            if (targetPoolRow === undefined || normalizedFallback === undefined) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Fallback decision reached without target pool context',
              );
            }
            if (targetPoolRow.placement !== 'REMOTE_GATEWAY') {
              denyAdmission(
                'FORBIDDEN',
                'Remote fallback target pool must have placement REMOTE_GATEWAY',
                targetPoolRow.id,
                {
                  poolId: validPoolId,
                  targetPoolId: targetPoolRow.id,
                  targetPlacement: targetPoolRow.placement,
                },
              );
            }
            const targetSnapshot = buildPlacementSnapshot(targetPoolRow, tx.nowMs);
            const targetDecision = evaluatePoolPlacementWithZeroSlotSupport({
              pool: targetSnapshot,
              requiredVramMb,
              requiredSlots,
              isEmergency,
              requiredResidency,
              allowRemoteFallback: false,
            });
            if (targetDecision.decision !== 'ADMIT_PRIMARY') {
              const combinedReasons = [
                ...decision.primaryRejectionReasons,
                ...targetDecision.reasons.map((r) => `fallback_target_${r}`),
              ];
              const code: 'FORBIDDEN' | 'QUOTA_EXCEEDED' = targetDecision.reasons.some((r) =>
                POLICY_DENY_REASONS.has(r),
              )
                ? 'FORBIDDEN'
                : 'QUOTA_EXCEEDED';
              denyAdmission(code, combinedReasons.join('; '), targetPoolRow.id, {
                poolId: validPoolId,
                targetPoolId: targetPoolRow.id,
                freezePool: decision.freezePool || targetDecision.freezePool,
                reasons: combinedReasons,
                primaryDenialReasons: decision.primaryRejectionReasons,
                targetDenialReasons: targetDecision.reasons,
              });
            }

            // If primary pool was ONLINE and triggered freeze anomaly during successful fallback,
            // freeze primary pool to DEGRADED without touching its existing physical holds.
            if (decision.freezePool && primaryPoolRow.status === 'ONLINE') {
              await tx.client.query(
                `UPDATE opc.compute_pool
                 SET status = 'DEGRADED',
                     version = version + 1,
                     updated_at = $3::timestamptz
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, validPoolId, tx.nowIso],
              );
            }

            const targetUpdRes = await tx.client.query<RawComputePoolRow>(
              `UPDATE opc.compute_pool
               SET vram_reserved_mb = vram_reserved_mb + $3,
                   slots_reserved = slots_reserved + $4,
                   version = version + 1,
                   updated_at = $5::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${COMPUTE_POOL_COLUMNS}`,
              [tx.companyId, targetPoolRow.id, requiredVramMb, requiredSlots, tx.nowIso],
            );
            admittedPoolRow = targetUpdRes.rows[0]!;
            leasedNodeId = null;
            boundBootNonce = null;
            if (!explicitNullNodeId) {
              const selectedFallbackNode = await selectHealthyPoolNode(admittedPoolRow.id);
              if (selectedFallbackNode !== null) {
                leasedNodeId = selectedFallbackNode.nodeId;
                boundBootNonce = selectedFallbackNode.bootNonce;
              }
            }
            fallbackUsed = true;
            fallbackTargetRef = `compute_pool:${targetPoolRow.id}`;
          } else {
            const primaryUpdRes = await tx.client.query<RawComputePoolRow>(
              `UPDATE opc.compute_pool
               SET vram_reserved_mb = vram_reserved_mb + $3,
                   slots_reserved = slots_reserved + $4,
                   version = version + 1,
                   updated_at = $5::timestamptz
               WHERE company_id = $1 AND id = $2
               RETURNING ${COMPUTE_POOL_COLUMNS}`,
              [tx.companyId, validPoolId, requiredVramMb, requiredSlots, tx.nowIso],
            );
            admittedPoolRow = primaryUpdRes.rows[0]!;
            if (leasedNodeId === null && !explicitNullNodeId) {
              const selectedPrimaryNode = await selectHealthyPoolNode(admittedPoolRow.id);
              if (selectedPrimaryNode !== null) {
                leasedNodeId = selectedPrimaryNode.nodeId;
                boundBootNonce = selectedPrimaryNode.bootNonce;
              }
            }
          }

          const newLeaseId = computeLeaseId(randomUUID());
          const resolvedWorkloadRef: string | null =
            explicitWorkloadRef === undefined ? `workload:${newLeaseId}` : explicitWorkloadRef;
          const initialEpoch = 1n;
          const leaseInsertRes = await tx.client.query<RawComputeLeaseRow>(
            `INSERT INTO opc.compute_lease (
               id, company_id, pool_id, node_id, holder_principal_id, task_id, step_id,
               vram_reserved_mb, slots_reserved, state, lease_epoch, fallback_used, fallback_target_ref,
               release_evidence_ref, released_at, amortized_cost_micro_usd, acquired_at, updated_at,
               workload_ref, bound_boot_nonce
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8, $9, 'ACTIVE', $10, $11, $12,
               NULL, NULL, 0, $13::timestamptz, $13::timestamptz,
               $14, $15
             )
             RETURNING ${COMPUTE_LEASE_COLUMNS}`,
            [
              newLeaseId,
              tx.companyId,
              admittedPoolRow.id,
              leasedNodeId,
              validHolderPrincipalId,
              validTaskId,
              validStepId,
              requiredVramMb,
              requiredSlots,
              initialEpoch.toString(),
              fallbackUsed,
              fallbackTargetRef,
              tx.nowIso,
              resolvedWorkloadRef,
              boundBootNonce,
            ],
          );

          const lease = mapComputeLeaseRow(leaseInsertRes.rows[0]!);
          const admittedPool = mapComputePoolRow(admittedPoolRow);
          const result: AcquireComputeLeaseResult = {
            lease,
            admittedPool,
            placementDecision: decision,
          };

          return {
            result,
            receiptResult: serializeForCommandReceipt(result) as AcquireComputeLeaseResult,
            targetType: 'compute_lease',
            targetId: lease.leaseId,
            auditSummary: `Acquired compute lease ${lease.leaseId} on pool ${admittedPool.poolId} (${decision.decision}, vram=${lease.vramReservedMb}MB, slots=${lease.slotsReserved})`,
            auditMetadata: {
              poolId: admittedPool.poolId,
              requestedPoolId: validPoolId,
              nodeId: lease.nodeId,
              workloadRef: lease.workloadRef,
              boundBootNonce: lease.boundBootNonce,
              holderPrincipalId: lease.holderPrincipalId,
              vramReservedMb: lease.vramReservedMb,
              slotsReserved: lease.slotsReserved,
              decision: decision.decision,
              fallbackUsed: lease.fallbackUsed,
              fallbackTargetRef: lease.fallbackTargetRef,
              leaseEpoch: lease.leaseEpoch.toString(),
            },
            events: [
              {
                eventType: 'COMPUTE_LEASE_ACQUIRED',
                aggregateType: 'compute_lease',
                aggregateId: lease.leaseId,
                correlationKey: admittedPool.poolId,
                payload: {
                  leaseId: lease.leaseId,
                  poolId: admittedPool.poolId,
                  requestedPoolId: validPoolId,
                  nodeId: lease.nodeId,
                  workloadRef: lease.workloadRef,
                  boundBootNonce: lease.boundBootNonce,
                  holderPrincipalId: lease.holderPrincipalId,
                  taskId: lease.taskId,
                  stepId: lease.stepId,
                  vramReservedMb: lease.vramReservedMb,
                  slotsReserved: lease.slotsReserved,
                  leaseEpoch: lease.leaseEpoch.toString(),
                  decision: decision.decision,
                  fallbackUsed: lease.fallbackUsed,
                  fallbackTargetRef: lease.fallbackTargetRef,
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
      result: reviveAcquireComputeLeaseResult(execResult.result),
    };
  }
  return execResult;
}

/**
 * Transitions an `ACTIVE` compute lease to `UNKNOWN_DISCONNECTED` (`RouteOrgRequest`, `LIFE-06-04`).
 * Conservatively retains `vram_reserved_mb` and `slots_reserved` on the compute pool until
 * verified release proof arrives, preventing blind release or double dispatch.
 */
export async function markComputeLeaseUnknown(
  bus: CommandBus,
  input: MarkComputeLeaseUnknownInput,
): Promise<CommandExecutionResult<ComputeLeaseRecord>> {
  const validLeaseId = computeLeaseId(input.leaseId);
  const reason = assertNonEmptyText(input.reason, 'reason');

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ComputeLeaseRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'mark_compute_lease_unknown',
          leaseId: validLeaseId,
          reason,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_lease', id: validLeaseId },
          ]),
        handler: async (tx) => {
          const existingRes = await tx.client.query<RawComputeLeaseRow>(
            `SELECT ${COMPUTE_LEASE_COLUMNS}
             FROM opc.compute_lease
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validLeaseId],
          );
          const leaseRow = existingRes.rows[0];
          if (leaseRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Compute lease not found or access denied',
            );
          }

          if (tx.actor.kind === 'agent' && tx.actor.principalId !== leaseRow.holder_principal_id) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_lease',
              targetId: validLeaseId,
              reason:
                'Unrelated agent cannot mark another principal compute lease UNKNOWN_DISCONNECTED',
              metadata: {
                leaseId: validLeaseId,
                holderPrincipalId: leaseRow.holder_principal_id,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Unrelated agent cannot mark another principal compute lease UNKNOWN_DISCONNECTED',
              { leaseId: validLeaseId },
            );
          }

          if (leaseRow.state !== 'ACTIVE') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot mark compute lease ${validLeaseId} UNKNOWN_DISCONNECTED from state ${leaseRow.state}`,
              { leaseId: validLeaseId, currentState: leaseRow.state },
            );
          }

          // Intentionally do NOT decrement opc.compute_pool.vram_reserved_mb or slots_reserved.
          const updateRes = await tx.client.query<RawComputeLeaseRow>(
            `UPDATE opc.compute_lease
             SET state = 'UNKNOWN_DISCONNECTED',
                 lease_epoch = lease_epoch + 1,
                 updated_at = $3::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${COMPUTE_LEASE_COLUMNS}`,
            [tx.companyId, validLeaseId, tx.nowIso],
          );
          const record = mapComputeLeaseRow(updateRes.rows[0]!);

          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as ComputeLeaseRecord,
            targetType: 'compute_lease',
            targetId: record.leaseId,
            auditSummary: `Marked compute lease ${record.leaseId} UNKNOWN_DISCONNECTED (${reason})`,
            auditMetadata: {
              poolId: record.poolId,
              previousState: leaseRow.state,
              state: record.state,
              leaseEpoch: record.leaseEpoch.toString(),
              vramReservedMb: record.vramReservedMb,
              slotsReserved: record.slotsReserved,
              reason,
            },
            events: [
              {
                eventType: 'COMPUTE_LEASE_MARKED_UNKNOWN',
                aggregateType: 'compute_lease',
                aggregateId: record.leaseId,
                correlationKey: record.poolId,
                payload: {
                  leaseId: record.leaseId,
                  poolId: record.poolId,
                  previousState: leaseRow.state,
                  state: record.state,
                  leaseEpoch: record.leaseEpoch.toString(),
                  vramReservedMb: record.vramReservedMb,
                  slotsReserved: record.slotsReserved,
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
      result: reviveComputeLeaseRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Production Docker/runtime worker termination verifier (`B3 F-006`).
 * Requires dispatch-bound `(nodeId, bootNonce, workloadRef)` identity on the lease, enumerates
 * containers matching `label=opc.compute_lease_id=<leaseId>` via `docker ps -a`, fails closed on
 * empty listings, and runs `docker inspect` on every returned container to prove all 4 identity
 * labels match and every container is in a terminal `exited`/`dead` state with a valid `FinishedAt`.
 */
export function createDockerComputeTerminationVerifier(
  options?: DockerComputeTerminationVerifierOptions,
): ComputeWorkerTerminationVerifierPort {
  const dockerBinary =
    options?.dockerBinary !== undefined
      ? assertNonEmptyText(options.dockerBinary, 'dockerBinary')
      : 'docker';
  const timeoutMs =
    options?.timeoutMs !== undefined
      ? assertPositiveSafeInt(options.timeoutMs, 'timeoutMs')
      : DEFAULT_DOCKER_INSPECT_TIMEOUT_MS;

  return {
    async verifyWorkerTerminated(
      req: ComputeWorkerTerminationCheckRequest,
    ): Promise<ComputeWorkerTerminationCheckResult> {
      const validLeaseId = computeLeaseId(req.leaseId);
      const validLeaseEpoch = assertPositiveSafeInt(req.leaseEpoch, 'leaseEpoch');
      const validNodeId =
        typeof req.nodeId === 'string' && req.nodeId.trim().length > 0
          ? computeNodeId(req.nodeId.trim())
          : null;
      const validBootNonce =
        typeof req.bootNonce === 'string' && req.bootNonce.trim().length > 0
          ? req.bootNonce.trim()
          : null;
      const validWorkloadRef =
        typeof req.workloadRef === 'string' && req.workloadRef.trim().length > 0
          ? req.workloadRef.trim()
          : null;

      const missingIdentityFields: string[] = [];
      if (validNodeId === null) {
        missingIdentityFields.push('nodeId');
      }
      if (validBootNonce === null) {
        missingIdentityFields.push('bootNonce');
      }
      if (validWorkloadRef === null) {
        missingIdentityFields.push('workloadRef');
      }
      if (missingIdentityFields.length > 0) {
        return {
          terminated: false,
          verifierSource: DOCKER_TERMINATION_VERIFIER_SOURCE,
          exitEvidenceHash: sha256Canonical({
            leaseId: validLeaseId,
            nodeId: validNodeId,
            bootNonce: validBootNonce,
            workloadRef: validWorkloadRef,
            leaseEpoch: validLeaseEpoch,
            missingIdentityFields,
          }),
          reason: `Compute lease is missing bound dispatch identity (${missingIdentityFields.join(', ')}); cannot prove workload termination`,
        };
      }

      const failClosed = (
        reason: string,
        details: Record<string, unknown>,
      ): ComputeWorkerTerminationCheckResult => ({
        terminated: false,
        verifierSource: DOCKER_TERMINATION_VERIFIER_SOURCE,
        exitEvidenceHash: sha256Canonical({
          leaseId: validLeaseId,
          nodeId: validNodeId,
          bootNonce: validBootNonce,
          workloadRef: validWorkloadRef,
          leaseEpoch: validLeaseEpoch,
          ...details,
        }),
        reason,
      });

      try {
        const { stdout: psStdout } = await execFileAsync(
          dockerBinary,
          [
            'ps',
            '-a',
            '--filter',
            `label=opc.compute_lease_id=${validLeaseId}`,
            '--format',
            '{{.ID}}',
          ],
          {
            encoding: 'utf8',
            timeout: timeoutMs,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
          },
        );

        const containerIds = Array.from(
          new Set(
            psStdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0),
          ),
        ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

        if (containerIds.length === 0) {
          return failClosed(
            'No observed container on owning Docker runtime for bound compute lease; empty listing is not proof of workload termination',
            { containerIds: [] },
          );
        }

        const statuses: string[] = [];
        const exitCodes: (number | null)[] = [];
        const finishedAts: string[] = [];

        for (const containerId of containerIds) {
          if (!SAFE_DOCKER_CONTAINER_ID_PATTERN.test(containerId)) {
            return failClosed(`Invalid container ID returned by Docker runtime: ${containerId}`, {
              containerIds,
              containerId,
            });
          }

          const { stdout: inspectStdout } = await execFileAsync(
            dockerBinary,
            ['inspect', containerId],
            {
              encoding: 'utf8',
              timeout: timeoutMs,
              windowsHide: true,
              maxBuffer: 4 * 1024 * 1024,
            },
          );

          let parsedInspect: unknown;
          try {
            parsedInspect = JSON.parse(inspectStdout);
          } catch {
            return failClosed(`Malformed JSON from docker inspect for container ${containerId}`, {
              containerIds,
              containerId,
            });
          }

          if (!Array.isArray(parsedInspect) || parsedInspect.length !== 1) {
            return failClosed(
              `Unexpected docker inspect result count for container ${containerId}`,
              {
                containerIds,
                containerId,
                inspectCount: Array.isArray(parsedInspect) ? parsedInspect.length : null,
              },
            );
          }

          const inspected: unknown = parsedInspect[0];
          if (!isPlainRecord(inspected)) {
            return failClosed(`Malformed docker inspect record for container ${containerId}`, {
              containerIds,
              containerId,
            });
          }

          const config = inspected['Config'];
          const labels = isPlainRecord(config) ? config['Labels'] : undefined;
          if (!isPlainRecord(labels)) {
            return failClosed(`Container ${containerId} is missing Config.Labels metadata`, {
              containerIds,
              containerId,
            });
          }

          const mismatchedLabels: string[] = [];
          if (labels['opc.compute_lease_id'] !== validLeaseId) {
            mismatchedLabels.push('opc.compute_lease_id');
          }
          if (labels['opc.compute_node_id'] !== validNodeId) {
            mismatchedLabels.push('opc.compute_node_id');
          }
          if (labels['opc.boot_nonce'] !== validBootNonce) {
            mismatchedLabels.push('opc.boot_nonce');
          }
          if (labels['opc.workload_ref'] !== validWorkloadRef) {
            mismatchedLabels.push('opc.workload_ref');
          }
          if (mismatchedLabels.length > 0) {
            return failClosed(
              `Container ${containerId} has mismatched compute lease identity labels: ${mismatchedLabels.join(', ')}`,
              {
                containerIds,
                containerId,
                mismatchedLabels,
              },
            );
          }

          const state = inspected['State'];
          if (!isPlainRecord(state)) {
            return failClosed(`Container ${containerId} is missing State metadata`, {
              containerIds,
              containerId,
            });
          }

          const rawRunning = state['Running'];
          const rawRestarting = state['Restarting'];
          const rawPaused = state['Paused'];
          const normalizedStatus =
            typeof state['Status'] === 'string' ? state['Status'].trim().toLowerCase() : '';
          const rawFinishedAt =
            typeof state['FinishedAt'] === 'string' ? state['FinishedAt'].trim() : '';
          const parsedFinishedMs =
            rawFinishedAt.length > 0 ? Date.parse(rawFinishedAt) : Number.NaN;
          const exitCode =
            typeof state['ExitCode'] === 'number' && Number.isSafeInteger(state['ExitCode'])
              ? state['ExitCode']
              : null;

          if (rawRunning !== false || rawRestarting === true || rawPaused === true) {
            return failClosed(
              `Compute lease container ${containerId} is still running or active (status=${normalizedStatus || 'unknown'})`,
              {
                containerIds,
                containerId,
                running: rawRunning,
                status: normalizedStatus,
                finishedAt: rawFinishedAt,
              },
            );
          }

          if (!TERMINATED_DOCKER_CONTAINER_STATES.has(normalizedStatus)) {
            return failClosed(
              `Compute lease container ${containerId} is in non-terminated state: ${normalizedStatus || 'unknown'}`,
              {
                containerIds,
                containerId,
                status: normalizedStatus,
                finishedAt: rawFinishedAt,
              },
            );
          }

          if (
            rawFinishedAt.length === 0 ||
            rawFinishedAt === DOCKER_ZERO_FINISHED_AT ||
            !Number.isFinite(parsedFinishedMs) ||
            parsedFinishedMs <= 0
          ) {
            return failClosed(
              `Compute lease container ${containerId} does not have a valid terminal FinishedAt timestamp`,
              {
                containerIds,
                containerId,
                status: normalizedStatus,
                finishedAt: rawFinishedAt,
              },
            );
          }

          statuses.push(normalizedStatus);
          exitCodes.push(exitCode);
          finishedAts.push(rawFinishedAt);
        }

        const exitEvidenceHash = sha256Canonical({
          containerIds,
          leaseId: validLeaseId,
          nodeId: validNodeId,
          bootNonce: validBootNonce,
          workloadRef: validWorkloadRef,
          statuses,
          exitCodes,
          finishedAts,
        });

        return {
          terminated: true,
          verifierSource: DOCKER_TERMINATION_VERIFIER_SOURCE,
          exitEvidenceHash,
        };
      } catch (error: unknown) {
        const errMessage =
          error instanceof Error && error.message.trim().length > 0
            ? error.message.trim()
            : String(error);
        const reason = `Docker runtime inspection failed: ${errMessage}`;
        return failClosed(reason, { error: errMessage });
      }
    },
  };
}

/**
 * Verifies out-of-band worker process/container termination and persists an immutable
 * `opc.compute_termination_evidence` record (`PublishCapability`, `human | service` ONLY, `B3 F-006`).
 *
 * Phase 1 (`QueryAuthorizedView`, outside write lock) resolves lease/node/boot_nonce/lease_epoch
 * and rejects `agent` principals with a durable post-rollback `DENY` audit.
 * Phase 2 invokes `verifier.verifyWorkerTerminated(...)` outside any DB lock and fails closed
 * with `CONFLICT_CAS` unless `terminated === true` with valid source and SHA-256 digest.
 * Phase 3 (`PublishCapability`) re-verifies actor kind, locks lease `FOR UPDATE` (and node
 * `FOR SHARE`), confirms `UNKNOWN_DISCONNECTED` + unchanged `lease_epoch` + `FENCED`/`OFFLINE`
 * node with unchanged `boot_nonce`, and inserts immutable evidence into PG16.
 */
export async function recordComputeTerminationEvidence(
  bus: CommandBus,
  verifier: ComputeWorkerTerminationVerifierPort,
  input: RecordComputeTerminationEvidenceInput,
): Promise<CommandExecutionResult<ComputeTerminationEvidenceView>> {
  const validCompanyId = companyId(input.companyId);
  const validActorPrincipalId = principalId(input.actorPrincipalId);
  const validLeaseId = computeLeaseId(input.leaseId);
  const normalizedIdempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  if (
    verifier === null ||
    typeof verifier !== 'object' ||
    typeof verifier.verifyWorkerTerminated !== 'function'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'verifier implementing ComputeWorkerTerminationVerifierPort is required',
    );
  }

  interface TerminationPreflightSnapshot {
    readonly existingReceiptFound: boolean;
    readonly leaseId: ComputeLeaseId;
    readonly nodeId: ComputeNodeId | null;
    readonly bootNonce: string | null;
    readonly workloadRef: string | null;
    readonly leaseEpoch: number;
  }

  // Phase 1: Preflight read via QueryAuthorizedView (outside write lock)
  const preflight = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<TerminationPreflightSnapshot>({
        command: 'QueryAuthorizedView',
        companyId: validCompanyId,
        actorPrincipalId: validActorPrincipalId,
        payload: {
          view: 'ComputeTerminationEvidencePreflight',
          leaseId: validLeaseId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_lease', id: validLeaseId },
          ]),
        handler: async (tx) => {
          if (tx.actor.kind === 'agent') {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'compute_termination_evidence',
              targetId: validLeaseId,
              reason: 'Agent principals cannot record compute termination evidence',
              metadata: {
                leaseId: validLeaseId,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Agent principals cannot record compute termination evidence',
              { leaseId: validLeaseId, actorKind: tx.actor.kind },
            );
          }

          if (!hasActiveGrant(tx.actor.grants, 'capability.publish', tx.nowMs)) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'compute_termination_evidence',
              targetId: validLeaseId,
              reason: 'Missing active grant for permission capability.publish',
              metadata: {
                leaseId: validLeaseId,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Missing active grant for permission capability.publish',
              { leaseId: validLeaseId },
            );
          }

          // Allow clean idempotent replay even if the lease has since been released.
          const existingReceiptRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.command_receipt
             WHERE company_id = $1
               AND principal_id = $2
               AND operation = 'PublishCapability'
               AND idempotency_key = $3`,
            [tx.companyId, tx.actor.principalId, normalizedIdempotencyKey],
          );
          if (existingReceiptRes.rows[0] !== undefined) {
            return {
              result: {
                existingReceiptFound: true,
                leaseId: validLeaseId,
                nodeId: null,
                bootNonce: null,
                workloadRef: null,
                leaseEpoch: 0,
              },
              targetType: 'compute_lease',
              targetId: validLeaseId,
              auditSummary: `Preflight detected existing PublishCapability receipt for compute lease ${validLeaseId}`,
            };
          }

          if (tx.guard.stopped) {
            throw new OpcError(
              'COMPANY_STOPPED',
              'Command PublishCapability is blocked while company is stopped',
            );
          }

          const leaseRes = await tx.client.query<RawComputeLeaseRow>(
            `SELECT ${COMPUTE_LEASE_COLUMNS}
             FROM opc.compute_lease
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validLeaseId],
          );
          const leaseRow = leaseRes.rows[0];
          if (leaseRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Compute lease not found or access denied',
            );
          }

          if (leaseRow.state !== 'UNKNOWN_DISCONNECTED') {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute lease ${validLeaseId} must be in UNKNOWN_DISCONNECTED state to record termination evidence (found ${leaseRow.state})`,
              { leaseId: validLeaseId, currentState: leaseRow.state },
            );
          }

          const canonicalLeaseId = computeLeaseId(leaseRow.id);
          const checkedLeaseEpoch = parseSafeIntColumn(
            leaseRow.lease_epoch,
            'compute_lease.lease_epoch',
          );
          const checkedWorkloadRef: string | null = leaseRow.workload_ref;
          let checkedNodeId: ComputeNodeId | null = null;
          let checkedBootNonce: string | null = null;

          if (leaseRow.node_id !== null) {
            const nodeRes = await tx.client.query<RawComputeNodeRow>(
              `SELECT ${COMPUTE_NODE_COLUMNS}
               FROM opc.compute_node_registration
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, leaseRow.node_id],
            );
            const nodeRow = nodeRes.rows[0];
            if (nodeRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Compute node registration not found or access denied',
              );
            }
            if (!FENCED_OR_OFFLINE_NODE_STATUSES.has(nodeRow.status)) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute node ${nodeRow.id} must be FENCED or OFFLINE before recording termination evidence (found ${nodeRow.status})`,
                {
                  leaseId: canonicalLeaseId,
                  nodeId: nodeRow.id,
                  nodeStatus: nodeRow.status,
                },
              );
            }
            if (
              leaseRow.bound_boot_nonce !== null &&
              leaseRow.bound_boot_nonce !== nodeRow.boot_nonce
            ) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute lease ${canonicalLeaseId} bound_boot_nonce does not match compute node ${nodeRow.id} boot_nonce`,
                {
                  leaseId: canonicalLeaseId,
                  nodeId: nodeRow.id,
                  boundBootNonce: leaseRow.bound_boot_nonce,
                  nodeBootNonce: nodeRow.boot_nonce,
                },
              );
            }
            checkedNodeId = computeNodeId(nodeRow.id);
            checkedBootNonce = leaseRow.bound_boot_nonce ?? nodeRow.boot_nonce;
          } else if (leaseRow.bound_boot_nonce !== null) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute lease ${canonicalLeaseId} has bound_boot_nonce without a bound node_id`,
              {
                leaseId: canonicalLeaseId,
                boundBootNonce: leaseRow.bound_boot_nonce,
              },
            );
          }

          return {
            result: {
              existingReceiptFound: false,
              leaseId: canonicalLeaseId,
              nodeId: checkedNodeId,
              bootNonce: checkedBootNonce,
              workloadRef: checkedWorkloadRef,
              leaseEpoch: checkedLeaseEpoch,
            },
            targetType: 'compute_lease',
            targetId: canonicalLeaseId,
            auditSummary: `Preflight read compute lease ${canonicalLeaseId} for termination verification`,
          };
        },
      }),
    bus,
  );

  // Phase 2: Invoke worker termination verifier OUTSIDE DB lock
  let verifiedCheck: {
    readonly verifierSource: string;
    readonly exitEvidenceHash: string;
  } | null = null;

  if (!preflight.result.existingReceiptFound) {
    const {
      leaseId: checkedLeaseId,
      nodeId: checkedNodeId,
      bootNonce: checkedBootNonce,
      workloadRef: checkedWorkloadRef,
      leaseEpoch: checkedLeaseEpoch,
    } = preflight.result;

    let check: ComputeWorkerTerminationCheckResult;
    try {
      check = await verifier.verifyWorkerTerminated({
        companyId: validCompanyId,
        leaseId: checkedLeaseId,
        nodeId: checkedNodeId,
        bootNonce: checkedBootNonce,
        workloadRef: checkedWorkloadRef,
        leaseEpoch: checkedLeaseEpoch,
      });
    } catch (error: unknown) {
      if (error instanceof OpcError) {
        throw error;
      }
      const errMsg =
        error instanceof Error && error.message.trim().length > 0
          ? error.message.trim()
          : 'worker_not_confirmed_terminated';
      throw new OpcError('CONFLICT_CAS', errMsg, {
        leaseId: checkedLeaseId,
        nodeId: checkedNodeId,
        bootNonce: checkedBootNonce,
        workloadRef: checkedWorkloadRef,
        leaseEpoch: checkedLeaseEpoch,
      });
    }

    if (check === null || typeof check !== 'object' || check.terminated !== true) {
      const failureReason =
        check !== null &&
        typeof check === 'object' &&
        typeof check.reason === 'string' &&
        check.reason.trim().length > 0
          ? check.reason.trim()
          : 'worker_not_confirmed_terminated';
      throw new OpcError('CONFLICT_CAS', failureReason, {
        leaseId: checkedLeaseId,
        nodeId: checkedNodeId,
        bootNonce: checkedBootNonce,
        workloadRef: checkedWorkloadRef,
        leaseEpoch: checkedLeaseEpoch,
        verifierSource:
          check !== null && typeof check === 'object' && typeof check.verifierSource === 'string'
            ? check.verifierSource
            : null,
        exitEvidenceHash:
          check !== null && typeof check === 'object' && typeof check.exitEvidenceHash === 'string'
            ? check.exitEvidenceHash
            : null,
      });
    }

    const verifierSource = assertNonEmptyText(
      typeof check.verifierSource === 'string' ? check.verifierSource : '',
      'verifierSource',
    );
    const exitEvidenceHash =
      typeof check.exitEvidenceHash === 'string' ? check.exitEvidenceHash.trim() : '';
    if (!SHA256_HEX_PATTERN.test(exitEvidenceHash)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'verifier exitEvidenceHash must be a 64-character lowercase SHA-256 hex digest',
        { leaseId: validLeaseId, verifierSource },
      );
    }

    verifiedCheck = {
      verifierSource,
      exitEvidenceHash,
    };
  }

  // Phase 3: Atomic commit inside PublishCapability transaction
  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ComputeTerminationEvidenceView>({
        command: 'PublishCapability',
        companyId: validCompanyId,
        actorPrincipalId: validActorPrincipalId,
        idempotencyKey: normalizedIdempotencyKey,
        payload: {
          action: 'record_compute_termination_evidence',
          leaseId: validLeaseId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_lease', id: validLeaseId },
          ]),
        handler: async (tx) => {
          if (tx.actor.kind === 'agent') {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'compute_termination_evidence',
              targetId: validLeaseId,
              reason: 'Agent principals cannot record compute termination evidence',
              metadata: {
                leaseId: validLeaseId,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Agent principals cannot record compute termination evidence',
              { leaseId: validLeaseId, actorKind: tx.actor.kind },
            );
          }

          if (verifiedCheck === null) {
            throw new OpcError('CONFLICT_CAS', 'worker_not_confirmed_terminated', {
              leaseId: validLeaseId,
            });
          }

          const {
            leaseId: checkedLeaseId,
            nodeId: checkedNodeId,
            bootNonce: checkedBootNonce,
            workloadRef: checkedWorkloadRef,
            leaseEpoch: checkedLeaseEpoch,
          } = preflight.result;

          const leaseRes = await tx.client.query<RawComputeLeaseRow>(
            `SELECT ${COMPUTE_LEASE_COLUMNS}
             FROM opc.compute_lease
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validLeaseId],
          );
          const leaseRow = leaseRes.rows[0];
          if (leaseRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Compute lease not found or access denied',
            );
          }

          if (leaseRow.state !== 'UNKNOWN_DISCONNECTED') {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute lease ${checkedLeaseId} must be UNKNOWN_DISCONNECTED to record termination evidence (found ${leaseRow.state})`,
              { leaseId: checkedLeaseId, currentState: leaseRow.state },
            );
          }

          const currentLeaseEpoch = parseSafeIntColumn(
            leaseRow.lease_epoch,
            'compute_lease.lease_epoch',
          );
          if (currentLeaseEpoch !== checkedLeaseEpoch) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute lease ${checkedLeaseId} lease_epoch drifted during termination verification (expected ${checkedLeaseEpoch}, found ${currentLeaseEpoch})`,
              {
                leaseId: checkedLeaseId,
                checkedLeaseEpoch,
                currentLeaseEpoch,
              },
            );
          }

          if (leaseRow.node_id !== checkedNodeId) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute lease ${checkedLeaseId} node_id drifted during termination verification`,
              {
                leaseId: checkedLeaseId,
                checkedNodeId,
                currentNodeId: leaseRow.node_id,
              },
            );
          }

          if (leaseRow.workload_ref !== checkedWorkloadRef) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Compute lease ${checkedLeaseId} workload_ref drifted during termination verification`,
              {
                leaseId: checkedLeaseId,
                checkedWorkloadRef,
                currentWorkloadRef: leaseRow.workload_ref,
              },
            );
          }

          if (leaseRow.node_id !== null) {
            const nodeRes = await tx.client.query<RawComputeNodeRow>(
              `SELECT ${COMPUTE_NODE_COLUMNS}
               FROM opc.compute_node_registration
               WHERE company_id = $1 AND id = $2
               FOR SHARE`,
              [tx.companyId, leaseRow.node_id],
            );
            const nodeRow = nodeRes.rows[0];
            if (nodeRow === undefined) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute node ${leaseRow.node_id} not found during termination evidence commit`,
                { leaseId: checkedLeaseId, nodeId: leaseRow.node_id },
              );
            }
            if (!FENCED_OR_OFFLINE_NODE_STATUSES.has(nodeRow.status)) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute node ${nodeRow.id} must be FENCED or OFFLINE before recording termination evidence (found ${nodeRow.status})`,
                {
                  leaseId: checkedLeaseId,
                  nodeId: nodeRow.id,
                  nodeStatus: nodeRow.status,
                },
              );
            }
            if (
              leaseRow.bound_boot_nonce !== null &&
              leaseRow.bound_boot_nonce !== nodeRow.boot_nonce
            ) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute lease ${checkedLeaseId} bound_boot_nonce does not match compute node ${nodeRow.id} boot_nonce`,
                {
                  leaseId: checkedLeaseId,
                  nodeId: nodeRow.id,
                  boundBootNonce: leaseRow.bound_boot_nonce,
                  currentBootNonce: nodeRow.boot_nonce,
                },
              );
            }
            const effectiveBootNonce = leaseRow.bound_boot_nonce ?? nodeRow.boot_nonce;
            if (effectiveBootNonce !== checkedBootNonce || nodeRow.boot_nonce !== checkedBootNonce) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute node ${nodeRow.id} boot_nonce drifted during termination verification`,
                {
                  leaseId: checkedLeaseId,
                  nodeId: nodeRow.id,
                  checkedBootNonce,
                  currentBootNonce: nodeRow.boot_nonce,
                  boundBootNonce: leaseRow.bound_boot_nonce,
                },
              );
            }
          } else {
            if (leaseRow.bound_boot_nonce !== null) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute lease ${checkedLeaseId} has bound_boot_nonce without a bound node_id`,
                {
                  leaseId: checkedLeaseId,
                  boundBootNonce: leaseRow.bound_boot_nonce,
                },
              );
            }
            if (checkedBootNonce !== null) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Compute lease ${checkedLeaseId} boot_nonce drifted during termination verification`,
                {
                  leaseId: checkedLeaseId,
                  checkedBootNonce,
                },
              );
            }
          }

          const evidenceId = randomUUID();
          const insertRes = await tx.client.query<RawComputeTerminationEvidenceRow>(
            `INSERT INTO opc.compute_termination_evidence (
               id, company_id, lease_id, node_id, boot_nonce, lease_epoch,
               verifier_source, exit_evidence_hash, verified_stopped,
               verified_by_principal_id, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, true,
               $9, $10::timestamptz
             )
             RETURNING ${COMPUTE_TERMINATION_EVIDENCE_COLUMNS}`,
            [
              evidenceId,
              tx.companyId,
              checkedLeaseId,
              checkedNodeId,
              checkedBootNonce,
              currentLeaseEpoch.toString(),
              verifiedCheck.verifierSource,
              verifiedCheck.exitEvidenceHash,
              tx.actor.principalId,
              tx.nowIso,
            ],
          );

          const view = mapComputeTerminationEvidenceRow(insertRes.rows[0]!);
          return {
            result: view,
            targetType: 'compute_termination_evidence',
            targetId: view.evidenceId,
            auditSummary: `Recorded verified compute termination evidence ${view.evidenceId} for lease ${view.leaseId} (source=${view.verifierSource})`,
            auditMetadata: {
              evidenceId: view.evidenceId,
              leaseId: view.leaseId,
              nodeId: view.nodeId,
              bootNonce: view.bootNonce,
              workloadRef: checkedWorkloadRef,
              leaseEpoch: view.leaseEpoch,
              verifierSource: view.verifierSource,
              exitEvidenceHash: view.exitEvidenceHash,
              verifiedStopped: view.verifiedStopped,
            },
            events: [
              {
                eventType: 'COMPUTE_TERMINATION_EVIDENCE_RECORDED',
                aggregateType: 'compute_lease',
                aggregateId: view.leaseId,
                correlationKey: leaseRow.pool_id,
                payload: {
                  evidenceId: view.evidenceId,
                  leaseId: view.leaseId,
                  poolId: leaseRow.pool_id,
                  nodeId: view.nodeId,
                  bootNonce: view.bootNonce,
                  workloadRef: checkedWorkloadRef,
                  leaseEpoch: view.leaseEpoch,
                  verifierSource: view.verifierSource,
                  exitEvidenceHash: view.exitEvidenceHash,
                  verifiedStopped: view.verifiedStopped,
                  verifiedByPrincipalId: view.verifiedByPrincipalId,
                  recordedAtIso: view.recordedAtIso,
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
 * Releases an `ACTIVE` or `UNKNOWN_DISCONNECTED` compute lease (`RouteOrgRequest`) upon verified
 * `releaseEvidenceRef`, atomically freeing pool VRAM/slots and computing exact `BigInt` hardware
 * amortization + energy cost + deterministic largest-remainder consumer allocations.
 *
 * For `UNKNOWN_DISCONNECTED` leases (`B3 F-006`):
 * - `agent` principals (even the lease holder) are strictly forbidden (`FORBIDDEN` + `DENY` audit).
 * - `releaseEvidenceRef` must reference an existing verified `opc.compute_termination_evidence` UUID
 *   matching `(company_id, lease_id, lease_epoch, verified_stopped = true)` and node state
 *   (`FENCED`/`OFFLINE` when bound to a node), or release fails closed with `CONFLICT_CAS` + `DENY`
 *   audit leaving `opc.compute_pool` VRAM/slots untouched.
 */
export async function releaseComputeLease(
  bus: CommandBus,
  input: ReleaseComputeLeaseInput,
): Promise<CommandExecutionResult<ReleaseComputeLeaseResult>> {
  const validLeaseId = computeLeaseId(input.leaseId);
  const releaseEvidenceRef = assertNonEmptyText(input.releaseEvidenceRef, 'releaseEvidenceRef');
  const durationMsOverride =
    input.durationMsOverride !== undefined
      ? assertNonNegativeSafeInt(input.durationMsOverride, 'durationMsOverride')
      : undefined;

  let normalizedConsumers: readonly ComputeCostConsumerWeight[] | undefined;
  if (input.consumers !== undefined) {
    if (!Array.isArray(input.consumers)) {
      throw new OpcError('VALIDATION_ERROR', 'consumers must be an array');
    }
    if (input.consumers.length > MAX_COMPUTE_ALLOCATION_CONSUMERS) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `consumers length (${input.consumers.length}) exceeds maximum (${MAX_COMPUTE_ALLOCATION_CONSUMERS})`,
        { length: input.consumers.length, max: MAX_COMPUTE_ALLOCATION_CONSUMERS },
      );
    }
    const seenConsumers = new Set<string>();
    const list: ComputeCostConsumerWeight[] = [];
    for (let i = 0; i < input.consumers.length; i += 1) {
      const entry = input.consumers[i];
      if (!isPlainRecord(entry)) {
        throw new OpcError('VALIDATION_ERROR', `consumers[${i}] must be a plain object`);
      }
      if (typeof entry['consumerId'] !== 'string') {
        throw new OpcError('VALIDATION_ERROR', `consumers[${i}].consumerId must be a string`);
      }
      const consumerId = assertNonEmptyText(entry['consumerId'], `consumers[${i}].consumerId`);
      if (seenConsumers.has(consumerId)) {
        throw new OpcError('VALIDATION_ERROR', `Duplicate consumerId in consumers: ${consumerId}`, {
          consumerId,
        });
      }
      seenConsumers.add(consumerId);
      const rawWeight = entry['weight'];
      let weight: bigint;
      if (typeof rawWeight === 'bigint') {
        if (rawWeight < 0n) {
          throw new OpcError('VALIDATION_ERROR', `consumers[${i}].weight must be non-negative`);
        }
        weight = rawWeight;
      } else if (typeof rawWeight === 'number') {
        weight = BigInt(assertNonNegativeSafeInt(rawWeight, `consumers[${i}].weight`));
      } else {
        throw new OpcError(
          'VALIDATION_ERROR',
          `consumers[${i}].weight must be a non-negative integer or bigint`,
        );
      }
      list.push({ consumerId, weight });
    }
    normalizedConsumers = list;
  }

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ReleaseComputeLeaseResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'release_compute_lease',
          leaseId: validLeaseId,
          releaseEvidenceRef,
          durationMsOverride: durationMsOverride ?? null,
          consumers:
            normalizedConsumers !== undefined
              ? normalizedConsumers.map((c) => ({
                  consumerId: c.consumerId,
                  weight: c.weight.toString(),
                }))
              : null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.compute_lease', id: validLeaseId },
          ]),
        handler: async (tx) => {
          const leaseRes = await tx.client.query<RawComputeLeaseRow>(
            `SELECT ${COMPUTE_LEASE_COLUMNS}
             FROM opc.compute_lease
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validLeaseId],
          );
          const leaseRow = leaseRes.rows[0];
          if (leaseRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Compute lease not found or access denied',
            );
          }

          if (leaseRow.state === 'UNKNOWN_DISCONNECTED' && tx.actor.kind === 'agent') {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_lease',
              targetId: validLeaseId,
              reason:
                'Agent principals cannot release UNKNOWN_DISCONNECTED compute leases; human or service operator with verified termination evidence is required',
              metadata: {
                leaseId: validLeaseId,
                state: leaseRow.state,
                holderPrincipalId: leaseRow.holder_principal_id,
                actorKind: tx.actor.kind,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Agent principals cannot release UNKNOWN_DISCONNECTED compute leases; human or service operator with verified termination evidence is required',
              { leaseId: validLeaseId, state: leaseRow.state },
            );
          }

          if (tx.actor.kind === 'agent' && tx.actor.principalId !== leaseRow.holder_principal_id) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_lease',
              targetId: validLeaseId,
              reason: 'Unrelated agent cannot release another principal compute lease',
              metadata: {
                leaseId: validLeaseId,
                holderPrincipalId: leaseRow.holder_principal_id,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Unrelated agent cannot release another principal compute lease',
              { leaseId: validLeaseId },
            );
          }

          if (durationMsOverride !== undefined && tx.actor.kind === 'agent') {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'compute_lease',
              targetId: validLeaseId,
              reason: 'Agent principals cannot supply durationMsOverride on compute lease release',
              metadata: {
                leaseId: validLeaseId,
                durationMsOverride,
              },
            });
            throw new OpcError(
              'FORBIDDEN',
              'Agent principals cannot supply durationMsOverride on compute lease release',
              { leaseId: validLeaseId },
            );
          }

          if (leaseRow.state !== 'ACTIVE' && leaseRow.state !== 'UNKNOWN_DISCONNECTED') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot release compute lease ${validLeaseId} from terminal state ${leaseRow.state}`,
              { leaseId: validLeaseId, currentState: leaseRow.state },
            );
          }

          let verifiedTerminationEvidence: RawComputeTerminationEvidenceRow | null = null;
          if (leaseRow.state === 'UNKNOWN_DISCONNECTED') {
            const leaseState = leaseRow.state;
            const currentLeaseEpoch = parseBigIntColumn(
              leaseRow.lease_epoch,
              'compute_lease.lease_epoch',
            );

            function denyUnverifiedDisconnectedRelease(
              detailReason: string,
              extraMetadata: Record<string, unknown> = {},
            ): never {
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'RouteOrgRequest',
                targetType: 'compute_lease',
                targetId: validLeaseId,
                reason: detailReason,
                metadata: {
                  leaseId: validLeaseId,
                  state: leaseState,
                  leaseEpoch: currentLeaseEpoch.toString(),
                  releaseEvidenceRef,
                  ...extraMetadata,
                },
              });
              throw new OpcError(
                'CONFLICT_CAS',
                'UNKNOWN_DISCONNECTED compute lease requires verified opc.compute_termination_evidence matching current lease_epoch before releasing capacity',
                {
                  leaseId: validLeaseId,
                  leaseEpoch: currentLeaseEpoch.toString(),
                  releaseEvidenceRef,
                  reason: detailReason,
                  ...extraMetadata,
                },
              );
            }

            if (!UUID_PATTERN.test(releaseEvidenceRef)) {
              denyUnverifiedDisconnectedRelease(
                'releaseEvidenceRef must be a valid opc.compute_termination_evidence UUID for UNKNOWN_DISCONNECTED lease release',
              );
            }

            const evidenceRes = await tx.client.query<RawComputeTerminationEvidenceRow>(
              `SELECT ${COMPUTE_TERMINATION_EVIDENCE_COLUMNS}
               FROM opc.compute_termination_evidence
               WHERE company_id = $1
                 AND id = $2
                 AND lease_id = $3
                 AND lease_epoch = $4
                 AND verified_stopped = true`,
              [tx.companyId, releaseEvidenceRef, validLeaseId, currentLeaseEpoch.toString()],
            );
            const evidenceRow = evidenceRes.rows[0];
            if (evidenceRow === undefined) {
              denyUnverifiedDisconnectedRelease(
                'No verified opc.compute_termination_evidence row matches leaseId and current lease_epoch',
              );
            }

            if (leaseRow.node_id !== null) {
              if (evidenceRow.node_id !== leaseRow.node_id) {
                denyUnverifiedDisconnectedRelease(
                  'Termination evidence node_id does not match compute lease node_id',
                  {
                    expectedNodeId: leaseRow.node_id,
                    evidenceNodeId: evidenceRow.node_id,
                  },
                );
              }

              const nodeRes = await tx.client.query<RawComputeNodeRow>(
                `SELECT ${COMPUTE_NODE_COLUMNS}
                 FROM opc.compute_node_registration
                 WHERE company_id = $1 AND id = $2
                 FOR SHARE`,
                [tx.companyId, leaseRow.node_id],
              );
              const nodeRow = nodeRes.rows[0];
              if (nodeRow === undefined) {
                denyUnverifiedDisconnectedRelease(
                  'Compute node registration for UNKNOWN_DISCONNECTED lease not found',
                  { nodeId: leaseRow.node_id },
                );
              }
              if (!FENCED_OR_OFFLINE_NODE_STATUSES.has(nodeRow.status)) {
                denyUnverifiedDisconnectedRelease(
                  `Compute node ${nodeRow.id} must remain FENCED or OFFLINE before releasing UNKNOWN_DISCONNECTED lease (found ${nodeRow.status})`,
                  {
                    nodeId: nodeRow.id,
                    nodeStatus: nodeRow.status,
                  },
                );
              }
              if (evidenceRow.boot_nonce !== nodeRow.boot_nonce) {
                denyUnverifiedDisconnectedRelease(
                  'Termination evidence boot_nonce does not match compute node boot_nonce',
                  {
                    nodeId: nodeRow.id,
                    expectedBootNonce: nodeRow.boot_nonce,
                    evidenceBootNonce: evidenceRow.boot_nonce,
                  },
                );
              }
              if (
                leaseRow.bound_boot_nonce !== null &&
                (evidenceRow.boot_nonce !== leaseRow.bound_boot_nonce ||
                  nodeRow.boot_nonce !== leaseRow.bound_boot_nonce)
              ) {
                denyUnverifiedDisconnectedRelease(
                  'Termination evidence boot_nonce does not match compute lease bound_boot_nonce',
                  {
                    nodeId: nodeRow.id,
                    expectedBoundBootNonce: leaseRow.bound_boot_nonce,
                    nodeBootNonce: nodeRow.boot_nonce,
                    evidenceBootNonce: evidenceRow.boot_nonce,
                  },
                );
              }
            } else {
              if (evidenceRow.node_id !== null) {
                denyUnverifiedDisconnectedRelease(
                  'Termination evidence node_id must be null for node-unbound compute lease',
                  { evidenceNodeId: evidenceRow.node_id },
                );
              }
              if (evidenceRow.boot_nonce !== leaseRow.bound_boot_nonce) {
                denyUnverifiedDisconnectedRelease(
                  'Termination evidence boot_nonce does not match compute lease bound_boot_nonce',
                  {
                    expectedBoundBootNonce: leaseRow.bound_boot_nonce,
                    evidenceBootNonce: evidenceRow.boot_nonce,
                  },
                );
              }
            }

            verifiedTerminationEvidence = evidenceRow;
          }

          const poolRes = await tx.client.query<RawComputePoolRow>(
            `SELECT ${COMPUTE_POOL_COLUMNS}
             FROM opc.compute_pool
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, leaseRow.pool_id],
          );
          const poolRow = poolRes.rows[0];
          if (poolRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Compute pool not found or access denied');
          }

          const acquiredAtMs = parseTimestampColumn(
            leaseRow.acquired_at,
            'compute_lease.acquired_at',
          ).ms;
          const durationMs =
            durationMsOverride !== undefined
              ? durationMsOverride
              : Math.max(0, tx.nowMs - acquiredAtMs);

          const hwRate = nonNegativeMicroUsd(
            parseBigIntColumn(
              poolRow.hw_amortization_micro_usd_per_hour,
              'compute_pool.hw_amortization_micro_usd_per_hour',
            ),
          );
          const energyRate = nonNegativeMicroUsd(
            parseBigIntColumn(
              poolRow.energy_micro_usd_per_hour,
              'compute_pool.energy_micro_usd_per_hour',
            ),
          );

          const amortization = computeAmortizedComputeCostMicroUsd({
            durationMs,
            hardwareHourlyRateMicroUsd: hwRate,
            energyHourlyRateMicroUsd: energyRate,
            consumers:
              normalizedConsumers ?? [{ consumerId: leaseRow.holder_principal_id, weight: 1n }],
          });

          const leaseVram = parseSafeIntColumn(
            leaseRow.vram_reserved_mb,
            'compute_lease.vram_reserved_mb',
          );
          const leaseSlots = parseSafeIntColumn(
            leaseRow.slots_reserved,
            'compute_lease.slots_reserved',
          );

          const updatedPoolRes = await tx.client.query<RawComputePoolRow>(
            `UPDATE opc.compute_pool
             SET vram_reserved_mb = GREATEST(0, vram_reserved_mb - $3),
                 slots_reserved = GREATEST(0, slots_reserved - $4),
                 version = version + 1,
                 updated_at = $5::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${COMPUTE_POOL_COLUMNS}`,
            [tx.companyId, leaseRow.pool_id, leaseVram, leaseSlots, tx.nowIso],
          );

          const updatedLeaseRes = await tx.client.query<RawComputeLeaseRow>(
            `UPDATE opc.compute_lease
             SET state = 'RELEASED',
                 release_evidence_ref = $3,
                 released_at = $4::timestamptz,
                 amortized_cost_micro_usd = $5,
                 lease_epoch = lease_epoch + 1,
                 updated_at = $4::timestamptz
             WHERE company_id = $1 AND id = $2
             RETURNING ${COMPUTE_LEASE_COLUMNS}`,
            [
              tx.companyId,
              validLeaseId,
              releaseEvidenceRef,
              tx.nowIso,
              amortization.totalMicroUsd.toString(),
            ],
          );

          const lease = mapComputeLeaseRow(updatedLeaseRes.rows[0]!);
          const pool = mapComputePoolRow(updatedPoolRes.rows[0]!);
          const result: ReleaseComputeLeaseResult = {
            lease,
            pool,
            amortization,
          };

          const serializedAllocations = amortization.allocations.map((a) => ({
            consumerId: a.consumerId,
            weight: a.weight.toString(),
            allocatedMicroUsd: a.allocatedMicroUsd.toString(),
          }));

          return {
            result,
            receiptResult: serializeForCommandReceipt(result) as ReleaseComputeLeaseResult,
            targetType: 'compute_lease',
            targetId: lease.leaseId,
            auditSummary: `Released compute lease ${lease.leaseId} (cost=${amortization.totalMicroUsd.toString()}, evidence=${releaseEvidenceRef})`,
            auditMetadata: {
              poolId: pool.poolId,
              previousState: leaseRow.state,
              releaseEvidenceRef,
              ...(verifiedTerminationEvidence !== null
                ? {
                    terminationEvidenceId: verifiedTerminationEvidence.id,
                    terminationVerifierSource: verifiedTerminationEvidence.verifier_source,
                    terminationExitEvidenceHash: verifiedTerminationEvidence.exit_evidence_hash,
                  }
                : {}),
              durationMs: amortization.durationMs,
              hardwareCostMicroUsd: amortization.hardwareCostMicroUsd.toString(),
              energyCostMicroUsd: amortization.energyCostMicroUsd.toString(),
              totalMicroUsd: amortization.totalMicroUsd.toString(),
              suspenseMicroUsd: amortization.suspenseMicroUsd.toString(),
              leaseEpoch: lease.leaseEpoch.toString(),
            },
            events: [
              {
                eventType: 'COMPUTE_LEASE_RELEASED',
                aggregateType: 'compute_lease',
                aggregateId: lease.leaseId,
                correlationKey: pool.poolId,
                payload: {
                  leaseId: lease.leaseId,
                  poolId: pool.poolId,
                  holderPrincipalId: lease.holderPrincipalId,
                  previousState: leaseRow.state,
                  releaseEvidenceRef,
                  ...(verifiedTerminationEvidence !== null
                    ? {
                        terminationEvidenceId: verifiedTerminationEvidence.id,
                        terminationVerifierSource: verifiedTerminationEvidence.verifier_source,
                        terminationExitEvidenceHash: verifiedTerminationEvidence.exit_evidence_hash,
                      }
                    : {}),
                  durationMs: amortization.durationMs,
                  hardwareCostMicroUsd: amortization.hardwareCostMicroUsd.toString(),
                  energyCostMicroUsd: amortization.energyCostMicroUsd.toString(),
                  totalMicroUsd: amortization.totalMicroUsd.toString(),
                  totalWeight: amortization.totalWeight.toString(),
                  allocations: serializedAllocations,
                  suspenseMicroUsd: amortization.suspenseMicroUsd.toString(),
                  leaseEpoch: lease.leaseEpoch.toString(),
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
      result: reviveReleaseComputeLeaseResult(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 4. Read-Only Queries (QueryAuthorizedView, zero idempotencyKey)
// ============================================================================

/**
 * Lists tenant heterogeneous compute pools (`QueryAuthorizedView`).
 */
export async function listComputePools(
  bus: CommandBus,
  input: ListComputePoolsInput,
): Promise<CommandExecutionResult<readonly ComputePoolRecord[]>> {
  const placementFilter =
    input.placement !== undefined
      ? assertValidEnum<ComputePlacement>(input.placement, COMPUTE_PLACEMENT_SET, 'placement')
      : null;
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<ComputePoolStatus>(input.status, COMPUTE_POOL_STATUS_SET, 'status')
      : null;
  const regionFilter = normalizeOptionalNonEmptyText(input.region, 'region');
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly ComputePoolRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListComputePools',
      placement: placementFilter,
      status: statusFilter,
      region: regionFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawComputePoolRow>(
        `SELECT ${COMPUTE_POOL_COLUMNS}
         FROM opc.compute_pool
         WHERE company_id = $1
           AND ($2::text IS NULL OR placement = $2)
           AND ($3::text IS NULL OR status = $3)
           AND ($4::text IS NULL OR region = $4)
         ORDER BY created_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, placementFilter, statusFilter, regionFilter, limit],
      );
      const records = res.rows.map(mapComputePoolRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly ComputePoolRecord[],
        targetType: 'compute_pool',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} compute pool(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveComputePoolRecord),
    };
  }
  return execResult;
}

/**
 * Lists tenant worker node registrations (`QueryAuthorizedView`).
 */
export async function listComputeNodes(
  bus: CommandBus,
  input: ListComputeNodesInput,
): Promise<CommandExecutionResult<readonly ComputeNodeRecord[]>> {
  const poolFilter = input.poolId !== undefined ? computePoolId(input.poolId) : null;
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<ComputeNodeStatus>(input.status, COMPUTE_NODE_STATUS_SET, 'status')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly ComputeNodeRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListComputeNodes',
      poolId: poolFilter,
      status: statusFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.compute_pool', id: poolFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawComputeNodeRow>(
        `SELECT ${COMPUTE_NODE_COLUMNS}
         FROM opc.compute_node_registration
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR pool_id = $2)
           AND ($3::text IS NULL OR status = $3)
         ORDER BY last_heartbeat_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, poolFilter, statusFilter, limit],
      );
      const records = res.rows.map(mapComputeNodeRow);
      return {
        result: records,
        targetType: 'compute_node_registration',
        targetId: poolFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} compute node registration(s)`,
      };
    },
  });
}

/**
 * Lists tenant compute leases (`QueryAuthorizedView`).
 */
export async function listComputeLeases(
  bus: CommandBus,
  input: ListComputeLeasesInput,
): Promise<CommandExecutionResult<readonly ComputeLeaseRecord[]>> {
  const poolFilter = input.poolId !== undefined ? computePoolId(input.poolId) : null;
  const stateFilter =
    input.state !== undefined
      ? assertValidEnum<ComputeLeaseState>(input.state, COMPUTE_LEASE_STATE_SET, 'state')
      : null;
  const holderFilter =
    input.holderPrincipalId !== undefined ? principalId(input.holderPrincipalId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly ComputeLeaseRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListComputeLeases',
      poolId: poolFilter,
      state: stateFilter,
      holderPrincipalId: holderFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.compute_pool', id: poolFilter },
        { table: 'opc.principal', id: holderFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawComputeLeaseRow>(
        `SELECT ${COMPUTE_LEASE_COLUMNS}
         FROM opc.compute_lease
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR pool_id = $2)
           AND ($3::text IS NULL OR state = $3)
           AND ($4::uuid IS NULL OR holder_principal_id = $4)
         ORDER BY acquired_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, poolFilter, stateFilter, holderFilter, limit],
      );
      const records = res.rows.map(mapComputeLeaseRow);
      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly ComputeLeaseRecord[],
        targetType: 'compute_lease',
        targetId: poolFilter ?? holderFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} compute lease(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveComputeLeaseRecord),
    };
  }
  return execResult;
}

/**
 * Lists immutable verified compute termination evidence rows (`QueryAuthorizedView`, zero
 * `opc.command_receipt` writes).
 */
export async function listComputeTerminationEvidence(
  bus: CommandBus,
  input: ListComputeTerminationEvidenceInput,
): Promise<CommandExecutionResult<readonly ComputeTerminationEvidenceView[]>> {
  const leaseFilter = input.leaseId !== undefined ? computeLeaseId(input.leaseId) : null;
  const nodeFilter = input.nodeId !== undefined ? computeNodeId(input.nodeId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly ComputeTerminationEvidenceView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListComputeTerminationEvidence',
      leaseId: leaseFilter,
      nodeId: nodeFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.compute_lease', id: leaseFilter },
        { table: 'opc.compute_node_registration', id: nodeFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawComputeTerminationEvidenceRow>(
        `SELECT ${COMPUTE_TERMINATION_EVIDENCE_COLUMNS}
         FROM opc.compute_termination_evidence
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR lease_id = $2)
           AND ($3::uuid IS NULL OR node_id = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, leaseFilter, nodeFilter, limit],
      );
      const records = res.rows.map(mapComputeTerminationEvidenceRow);
      return {
        result: records,
        targetType: 'compute_termination_evidence',
        targetId: leaseFilter ?? nodeFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} compute termination evidence record(s)`,
      };
    },
  });
}
