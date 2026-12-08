import { randomUUID } from 'node:crypto';
import {
  CONTINUITY_DRILL_KINDS,
  CONTINUITY_FAILURE_CAUSES,
  DEGRADATION_TIERS,
  DEGRADATION_TIER_RANK,
  FAILOVER_MODES,
  evaluateCommandAuthorization,
  evaluateFairAgingAdmission,
  evaluateProviderContinuitySwitch,
  type AgentLifecycle,
  type CheckpointCounters,
  type ContinuityDrillKind,
  type ContinuityFailureCause,
  type CoreCommandName,
  type DegradationTier,
  type FailoverMode,
  type FairAgingAdmissionResult,
  type FairAgingCandidate,
  type McpDisconnectContext,
  type NativeResumeContext,
  type ProviderContinuitySwitchDecision,
  type TrustedActorContext,
  type TrustedGrant,
} from '@opc/domain';
import type {
  ManagedMcpGateway,
  McpGatewayPort,
  ModelGatewayPort,
} from '@opc/gateway';
import {
  CommandBus,
  appendAuditLog,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  getQuotaOverviewInTx,
  lockCompanyGuard,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  wasDeniedAuditRecorded,
  withTransaction,
  type CommandExecutionResult,
  type CommandHandlerOutput,
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
  type TrustedActorSnapshot,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  computeCommandDigest,
  continuityDrillId,
  continuityPlanId,
  degradationEventId,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  runId,
  stepId,
  type CompanyId,
  type ContinuityDrillId,
  type ContinuityPlanId,
  type DegradationEventId,
  type MicroUsd,
  type OpcErrorCode,
  type PrincipalId,
  type RunId,
  type StepId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';

const PG_INT4_MAX = 2_147_483_647;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EXTERNAL_CONTINUITY_PRODUCER_SENTINEL = principalId(
  '00000000-0000-0000-0000-000000000000',
);

export const CONTINUITY_DRILL_VERDICTS = Object.freeze(['PASS', 'FAIL', 'UNKNOWN'] as const);
export type ContinuityDrillVerdict = (typeof CONTINUITY_DRILL_VERDICTS)[number];

const DEGRADATION_TIER_SET: ReadonlySet<string> = new Set(DEGRADATION_TIERS);
const CONTINUITY_DRILL_KIND_SET: ReadonlySet<string> = new Set(CONTINUITY_DRILL_KINDS);
const FAILOVER_MODE_SET: ReadonlySet<string> = new Set(FAILOVER_MODES);
const CONTINUITY_FAILURE_CAUSE_SET: ReadonlySet<string> = new Set(CONTINUITY_FAILURE_CAUSES);
const CONTINUITY_DRILL_VERDICT_SET: ReadonlySet<string> = new Set(CONTINUITY_DRILL_VERDICTS);

export type McpFailoverContext = McpDisconnectContext;

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface ContinuityFallbackTarget {
  readonly targetKey: string;
  readonly providerKey: string;
  readonly accountId?: string | null | undefined;
  readonly region?: string | undefined;
  readonly maxLatencyMs?: number | undefined;
  readonly failoverMode: FailoverMode;
}

export interface ContinuityPlanRecord {
  readonly planId: ContinuityPlanId;
  readonly companyId: CompanyId;
  readonly providerKey: string;
  readonly primaryAccountId: string;
  readonly fallbackTargets: readonly ContinuityFallbackTarget[];
  readonly degradationTier: DegradationTier;
  readonly max429BackoffMs: number;
  readonly emergencyReserveSlots: number;
  readonly agingThresholdSeconds: number;
  readonly lastTestedAtIso: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RegisterContinuityPlanInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly planId?: ContinuityPlanId | undefined;
  readonly providerKey: string;
  readonly primaryAccountId: string;
  readonly fallbackTargets: readonly ContinuityFallbackTarget[];
  readonly degradationTier?: DegradationTier | undefined;
  readonly max429BackoffMs: number;
  readonly emergencyReserveSlots: number;
  readonly agingThresholdSeconds: number;
  readonly expectedVersion?: number | undefined;
}

export interface DegradationStateLogRecord {
  readonly eventId: DegradationEventId;
  readonly companyId: CompanyId;
  readonly planId: ContinuityPlanId;
  readonly previousTier: DegradationTier;
  readonly nextTier: DegradationTier;
  readonly triggerReason: string;
  readonly actorPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface TransitionDegradationTierInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly eventId?: DegradationEventId | undefined;
  readonly planId: ContinuityPlanId;
  readonly expectedVersion: number;
  readonly nextTier: DegradationTier;
  readonly triggerReason: string;
  readonly failureCause?: ContinuityFailureCause | undefined;
}

export interface TransitionDegradationTierResult {
  readonly plan: ContinuityPlanRecord;
  readonly event: DegradationStateLogRecord;
  readonly forcedSafeStop: boolean;
}

export interface ContinuityDrillRuntimeDeps {
  readonly primaryModelGateway?: ModelGatewayPort | undefined;
  readonly modelGateway?: ModelGatewayPort | undefined;
  readonly fallbackModelGateway?: ModelGatewayPort | undefined;
  readonly mcpGateway?: ManagedMcpGateway | McpGatewayPort | undefined;
}

export interface WorkerDrainTelemetry {
  readonly workerPrincipalId: PrincipalId | null;
  readonly drainedLeaseCount: number;
  readonly activeInFlightLeaseCount: number;
  readonly drainedRunCount: number;
  readonly activeInFlightRunCount: number;
  readonly activeInFlightCount: number;
  readonly cleanDrain: boolean;
  readonly newClaimsBlocked: boolean;
  readonly fencedLeaseCount: number;
  readonly blockedWorkerPrincipalIds: readonly PrincipalId[];
}

export interface UnblockDrainedWorkerClaimsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly workerPrincipalId: PrincipalId;
  readonly reactivateSuspendedAgent?: boolean | undefined;
  readonly reason?: string | undefined;
}

export interface UnblockDrainedWorkerClaimsResult {
  readonly companyId: CompanyId;
  readonly workerPrincipalId: PrincipalId;
  readonly kind: 'human' | 'agent' | 'service';
  readonly active: boolean;
  readonly agentLifecycle: AgentLifecycle | null;
  readonly claimsBlocked: boolean;
  readonly version: number;
}

export interface ContinuityDrillRecord {
  readonly drillId: ContinuityDrillId;
  readonly companyId: CompanyId;
  readonly planId: ContinuityPlanId;
  readonly drillKind: ContinuityDrillKind;
  readonly failureCause: ContinuityFailureCause;
  readonly failoverMode: FailoverMode;
  readonly degradationTier: DegradationTier;
  readonly accountHopBlocked: boolean;
  readonly unknownActionsPreserved: boolean;
  readonly duplicateSendsPrevented: boolean;
  readonly quotaCapsPreserved: boolean;
  readonly reconciledBillingMicroUsd: MicroUsd;
  readonly verdict: ContinuityDrillVerdict;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly executedByPrincipalId: PrincipalId;
  readonly recordedAtIso: string;
}

export interface ExecuteProviderContinuityDrillInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly drillId?: ContinuityDrillId | undefined;
  readonly planId: ContinuityPlanId;
  readonly drillKind: ContinuityDrillKind;
  readonly failureCause: ContinuityFailureCause;
  readonly requestedFailoverMode: FailoverMode;
  readonly accountSwitchAttempted: boolean;
  readonly capabilityEscalationAttempted?: boolean | undefined;
  readonly retryUnknownAttempted?: boolean | undefined;
  readonly simulatedUnknownActionCount?: number | undefined;
  readonly sourceCounters: CheckpointCounters;
  readonly targetCounters: CheckpointCounters;
  readonly sourceLeaseRef: string;
  readonly targetLeaseRef: string;
  readonly sourceManifestRef: string;
  readonly targetManifestRef: string;
  readonly nativeResumeContext?: NativeResumeContext | undefined;
  readonly mcpContext?: McpFailoverContext | undefined;
  readonly backoffMs?: number | undefined;
  readonly fairAgingCandidates?: readonly FairAgingCandidate[] | undefined;
  readonly workerPrincipalId?: PrincipalId | undefined;
  readonly drainedWorkerPrincipalId?: PrincipalId | undefined;
  readonly drainWorker?: boolean | undefined;
  readonly applyDegradationTier?: boolean | undefined;
  readonly checkpointId?: string | undefined;
  readonly affectedStepId?: StepId | undefined;
  readonly affectedRunId?: RunId | undefined;
  readonly unknownAttemptId?: string | undefined;
  readonly previousMcpGeneration?: number | undefined;
  readonly currentMcpGeneration?: number | undefined;
}

export interface ExecuteProviderContinuityDrillResult {
  readonly drill: ContinuityDrillRecord;
  readonly plan: ContinuityPlanRecord;
  readonly switchDecision: ProviderContinuitySwitchDecision;
  readonly fairAging: FairAgingAdmissionResult | null;
  readonly workerDrain: WorkerDrainTelemetry | null;
  readonly blocked: boolean;
  readonly code: 'OK' | 'FORBIDDEN' | 'CONFLICT_CAS' | 'QUOTA_EXCEEDED';
}

export interface ListContinuityPlansInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly providerKey?: string | undefined;
  readonly degradationTier?: DegradationTier | undefined;
  readonly limit?: number | undefined;
}

export interface ListContinuityDrillsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly planId?: ContinuityPlanId | undefined;
  readonly drillKind?: ContinuityDrillKind | undefined;
  readonly verdict?: ContinuityDrillVerdict | undefined;
  readonly limit?: number | undefined;
}

export interface GetCurrentDegradationStateInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly planId?: ContinuityPlanId | undefined;
  readonly limit?: number | undefined;
}

export interface CurrentDegradationStateReport {
  readonly companyId: CompanyId;
  readonly companyStopped: boolean;
  readonly overallTier: DegradationTier;
  readonly planCount: number;
  readonly safeStopPlanCount: number;
  readonly plans: readonly ContinuityPlanRecord[];
  readonly recentEvents: readonly DegradationStateLogRecord[];
}

// ============================================================================
// Raw Database Rows & Mapping
// ============================================================================

interface RawContinuityPlanRow {
  readonly company_id: string;
  readonly id: string;
  readonly provider_key: string;
  readonly primary_account_id: string;
  readonly fallback_targets_json: unknown;
  readonly degradation_tier: DegradationTier;
  readonly max_429_backoff_ms: number;
  readonly emergency_reserve_slots: number;
  readonly aging_threshold_seconds: number;
  readonly last_tested_at: Date | string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawContinuityDrillRow {
  readonly company_id: string;
  readonly id: string;
  readonly plan_id: string;
  readonly drill_kind: ContinuityDrillKind;
  readonly failure_cause: ContinuityFailureCause;
  readonly failover_mode: FailoverMode;
  readonly degradation_tier: DegradationTier;
  readonly account_hop_blocked: boolean;
  readonly unknown_actions_preserved: boolean;
  readonly duplicate_sends_prevented: boolean;
  readonly quota_caps_preserved: boolean;
  readonly reconciled_billing_micro_usd: string | number | bigint;
  readonly verdict: ContinuityDrillVerdict;
  readonly evidence_json: unknown;
  readonly executed_by_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawDegradationStateLogRow {
  readonly company_id: string;
  readonly id: string;
  readonly plan_id: string;
  readonly previous_tier: DegradationTier;
  readonly next_tier: DegradationTier;
  readonly trigger_reason: string;
  readonly actor_principal_id: string;
  readonly recorded_at: Date | string;
}

interface RawProviderAccountLookupRow {
  readonly id: string;
  readonly provider_name: string;
  readonly account_fingerprint: string;
}

const CONTINUITY_PLAN_COLUMNS = `
  company_id, id, provider_key, primary_account_id, fallback_targets_json,
  degradation_tier, max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds,
  last_tested_at, version, created_at, updated_at
`;

const CONTINUITY_DRILL_COLUMNS = `
  company_id, id, plan_id, drill_kind, failure_cause, failover_mode, degradation_tier,
  account_hop_blocked, unknown_actions_preserved, duplicate_sends_prevented, quota_caps_preserved,
  reconciled_billing_micro_usd, verdict, evidence_json, executed_by_principal_id, recorded_at
`;

const DEGRADATION_LOG_COLUMNS = `
  company_id, id, plan_id, previous_tier, next_tier, trigger_reason,
  actor_principal_id, recorded_at
`;

// ============================================================================
// Validation, Serialization & Tenant Helpers
// ============================================================================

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

function reviveContinuityDrillRecord(record: ContinuityDrillRecord): ContinuityDrillRecord {
  return {
    ...record,
    reconciledBillingMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.reconciledBillingMicroUsd, 'reconciledBillingMicroUsd'),
    ),
  };
}

function reviveDrillExecutionResult(
  result: ExecuteProviderContinuityDrillResult,
): ExecuteProviderContinuityDrillResult {
  return {
    ...result,
    drill: reviveContinuityDrillRecord(result.drill),
  };
}

function normalizeFallbackTargets(rawTargets: unknown): readonly ContinuityFallbackTarget[] {
  if (!Array.isArray(rawTargets)) {
    throw new OpcError('VALIDATION_ERROR', 'fallbackTargets must be an array');
  }
  const normalized: ContinuityFallbackTarget[] = [];
  for (let i = 0; i < rawTargets.length; i += 1) {
    const obj = assertPlainRecord(rawTargets[i], `fallbackTargets[${i}]`);
    const targetKey = assertNonEmptyText(
      obj['targetKey'] as string,
      `fallbackTargets[${i}].targetKey`,
    );
    const providerKey = assertNonEmptyText(
      obj['providerKey'] as string,
      `fallbackTargets[${i}].providerKey`,
    );
    const failoverMode = assertValidEnum<FailoverMode>(
      obj['failoverMode'],
      FAILOVER_MODE_SET,
      `fallbackTargets[${i}].failoverMode`,
    );

    let accountIdNormalized: string | null | undefined;
    if (Object.hasOwn(obj, 'accountId') && obj['accountId'] !== undefined) {
      if (obj['accountId'] === null) {
        accountIdNormalized = null;
      } else {
        accountIdNormalized = assertUuidString(
          obj['accountId'] as string,
          `fallbackTargets[${i}].accountId`,
        ).toLowerCase();
      }
    }

    let region: string | undefined;
    if (Object.hasOwn(obj, 'region') && obj['region'] !== undefined) {
      region = assertNonEmptyText(obj['region'] as string, `fallbackTargets[${i}].region`);
    }

    let maxLatencyMs: number | undefined;
    if (Object.hasOwn(obj, 'maxLatencyMs') && obj['maxLatencyMs'] !== undefined) {
      maxLatencyMs = assertNonNegativePgInt32(
        obj['maxLatencyMs'] as number,
        `fallbackTargets[${i}].maxLatencyMs`,
      );
    }

    normalized.push({
      targetKey,
      providerKey,
      ...(accountIdNormalized !== undefined ? { accountId: accountIdNormalized } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(maxLatencyMs !== undefined ? { maxLatencyMs } : {}),
      failoverMode,
    });
  }
  return normalized;
}

function normalizeCheckpointCountersInput(
  raw: unknown,
  field: string,
): CheckpointCounters {
  const obj = assertPlainRecord(raw, field);
  return {
    stepSeq: assertNonNegativeSafeInt(obj['stepSeq'] as number, `${field}.stepSeq`),
    attemptSeq: assertNonNegativeSafeInt(obj['attemptSeq'] as number, `${field}.attemptSeq`),
    budgetLedgerSeq: assertNonNegativeSafeInt(
      obj['budgetLedgerSeq'] as number,
      `${field}.budgetLedgerSeq`,
    ),
  };
}

function normalizeNativeResumeContextInput(
  raw: NativeResumeContext | undefined,
): NativeResumeContext | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const obj = assertPlainRecord(raw, 'nativeResumeContext');
  const keys = [
    'sameRuntime',
    'sameDeployment',
    'sameAccount',
    'nativeFormatVerified',
    'oldWriterFenced',
    'liveAclAndRevocationEnforced',
  ] as const;
  const clean: Record<string, boolean> = {};
  for (const key of keys) {
    if (typeof obj[key] !== 'boolean') {
      throw new OpcError('VALIDATION_ERROR', `nativeResumeContext.${key} must be a boolean`);
    }
    clean[key] = obj[key];
  }
  return clean as unknown as NativeResumeContext;
}

function normalizeMcpContextInput(
  raw: McpFailoverContext | undefined,
): McpFailoverContext | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const obj = assertPlainRecord(raw, 'mcpContext');
  const sourceGeneration = assertNonNegativeSafeInt(
    obj['sourceGeneration'] as number,
    'mcpContext.sourceGeneration',
  );
  const targetGeneration = assertNonNegativeSafeInt(
    obj['targetGeneration'] as number,
    'mcpContext.targetGeneration',
  );
  const boolKeys = [
    'reauthenticated',
    'schemaRediscovered',
    'schemaDigestChanged',
    'schemaApprovedIfChanged',
    'replayedIrreversibleAction',
  ] as const;
  for (const key of boolKeys) {
    if (typeof obj[key] !== 'boolean') {
      throw new OpcError('VALIDATION_ERROR', `mcpContext.${key} must be a boolean`);
    }
  }
  return {
    sourceGeneration,
    targetGeneration,
    reauthenticated: obj['reauthenticated'] as boolean,
    schemaRediscovered: obj['schemaRediscovered'] as boolean,
    schemaDigestChanged: obj['schemaDigestChanged'] as boolean,
    schemaApprovedIfChanged: obj['schemaApprovedIfChanged'] as boolean,
    replayedIrreversibleAction: obj['replayedIrreversibleAction'] as boolean,
  };
}

function normalizeFairAgingCandidatesInput(
  raw: readonly FairAgingCandidate[] | undefined,
): readonly FairAgingCandidate[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'fairAgingCandidates must be an array');
  }
  const seenIds = new Set<string>();
  const out: FairAgingCandidate[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const obj = assertPlainRecord(raw[i], `fairAgingCandidates[${i}]`);
    const requestId = assertNonEmptyText(
      obj['requestId'] as string,
      `fairAgingCandidates[${i}].requestId`,
    );
    if (seenIds.has(requestId)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Duplicate requestId in fairAgingCandidates: ${requestId}`,
        { requestId },
      );
    }
    seenIds.add(requestId);
    const priority = obj['priority'];
    if (typeof priority !== 'number' || !Number.isSafeInteger(priority)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `fairAgingCandidates[${i}].priority must be a safe integer`,
      );
    }
    const waitSec = assertNonNegativeSafeInt(
      obj['waitSec'] as number,
      `fairAgingCandidates[${i}].waitSec`,
    );
    if (typeof obj['isEmergency'] !== 'boolean') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `fairAgingCandidates[${i}].isEmergency must be a boolean`,
      );
    }
    out.push({
      requestId,
      priority,
      waitSec,
      isEmergency: obj['isEmergency'],
    });
  }
  return out;
}

function parseFallbackTargetsColumn(raw: unknown): readonly ContinuityFallbackTarget[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.flatMap((entry) => {
    if (!isPlainRecord(entry)) {
      return [];
    }
    const targetKey = typeof entry['targetKey'] === 'string' ? entry['targetKey'] : '';
    const providerKey = typeof entry['providerKey'] === 'string' ? entry['providerKey'] : '';
    const rawMode = entry['failoverMode'];
    const failoverMode: FailoverMode =
      typeof rawMode === 'string' && FAILOVER_MODE_SET.has(rawMode)
        ? (rawMode as FailoverMode)
        : 'REBUILD';
    if (targetKey.length === 0 || providerKey.length === 0) {
      return [];
    }
    const accountIdVal =
      entry['accountId'] === null || typeof entry['accountId'] === 'string'
        ? (entry['accountId'] as string | null)
        : undefined;
    const regionVal = typeof entry['region'] === 'string' ? entry['region'] : undefined;
    const maxLatencyVal =
      typeof entry['maxLatencyMs'] === 'number' && Number.isSafeInteger(entry['maxLatencyMs'])
        ? entry['maxLatencyMs']
        : undefined;
    return [
      {
        targetKey,
        providerKey,
        ...(accountIdVal !== undefined ? { accountId: accountIdVal } : {}),
        ...(regionVal !== undefined ? { region: regionVal } : {}),
        ...(maxLatencyVal !== undefined ? { maxLatencyMs: maxLatencyVal } : {}),
        failoverMode,
      },
    ];
  });
}

function mapContinuityPlanRow(row: RawContinuityPlanRow): ContinuityPlanRecord {
  return {
    planId: continuityPlanId(row.id),
    companyId: companyId(row.company_id),
    providerKey: row.provider_key,
    primaryAccountId: row.primary_account_id,
    fallbackTargets: parseFallbackTargetsColumn(row.fallback_targets_json),
    degradationTier: row.degradation_tier,
    max429BackoffMs: row.max_429_backoff_ms,
    emergencyReserveSlots: row.emergency_reserve_slots,
    agingThresholdSeconds: row.aging_threshold_seconds,
    lastTestedAtIso:
      row.last_tested_at !== null
        ? parseTimestampColumn(row.last_tested_at, 'provider_continuity_plan.last_tested_at').iso
        : null,
    version: parseSafeIntColumn(row.version, 'provider_continuity_plan.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'provider_continuity_plan.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'provider_continuity_plan.updated_at').iso,
  };
}

function mapContinuityDrillRow(row: RawContinuityDrillRow): ContinuityDrillRecord {
  const evidence = isPlainRecord(row.evidence_json) ? row.evidence_json : {};
  return {
    drillId: continuityDrillId(row.id),
    companyId: companyId(row.company_id),
    planId: continuityPlanId(row.plan_id),
    drillKind: row.drill_kind,
    failureCause: row.failure_cause,
    failoverMode: row.failover_mode,
    degradationTier: row.degradation_tier,
    accountHopBlocked: row.account_hop_blocked,
    unknownActionsPreserved: row.unknown_actions_preserved,
    duplicateSendsPrevented: row.duplicate_sends_prevented,
    quotaCapsPreserved: row.quota_caps_preserved,
    reconciledBillingMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(
        row.reconciled_billing_micro_usd,
        'continuity_drill_record.reconciled_billing_micro_usd',
      ),
    ),
    verdict: row.verdict,
    evidence,
    executedByPrincipalId: principalId(row.executed_by_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'continuity_drill_record.recorded_at').iso,
  };
}

function mapDegradationLogRow(row: RawDegradationStateLogRow): DegradationStateLogRecord {
  return {
    eventId: degradationEventId(row.id),
    companyId: companyId(row.company_id),
    planId: continuityPlanId(row.plan_id),
    previousTier: row.previous_tier,
    nextTier: row.next_tier,
    triggerReason: row.trigger_reason,
    actorPrincipalId: principalId(row.actor_principal_id),
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'degradation_state_log.recorded_at').iso,
  };
}

function stricterTier(a: DegradationTier, b: DegradationTier): DegradationTier {
  return DEGRADATION_TIER_RANK[a] >= DEGRADATION_TIER_RANK[b] ? a : b;
}

// ============================================================================
// Cross-Tenant Context, Denied Audits & Stopped-Company Stop Fallback
// ============================================================================

type ContinuityTenantTable =
  | 'opc.provider_account'
  | 'opc.provider_continuity_plan'
  | 'opc.continuity_drill_record'
  | 'opc.degradation_state_log'
  | 'opc.principal'
  | 'opc.checkpoint'
  | 'opc.step'
  | 'opc.run'
  | 'opc.dispatch_attempt';

async function collectContinuityNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly {
    readonly table: ContinuityTenantTable;
    readonly id: string | null | undefined;
  }[],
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

async function checkSiblingCommandReceiptInTx<TResult>(params: {
  readonly tx: LockedCommandTx;
  readonly siblingOperations: readonly CoreCommandName[];
  readonly canonicalPayload: unknown;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
}): Promise<{ readonly replayedResult: TResult; readonly sourceOperation: string } | null> {
  if (params.tx.idempotencyKey === undefined) {
    return null;
  }

  const receiptRes = await params.tx.client.query<{
    readonly operation: string;
    readonly request_hash: string;
    readonly status: 'SUCCEEDED' | 'ACCEPTED' | 'FAILED';
    readonly result_json: unknown;
    readonly error_code: string | null;
  }>(
    `SELECT operation, request_hash, status, result_json, error_code
     FROM opc.command_receipt
     WHERE company_id = $1
       AND principal_id = $2
       AND idempotency_key = $3
       AND operation = ANY($4::text[])
       AND operation <> $5
     ORDER BY created_at ASC
     LIMIT 1`,
    [
      params.tx.companyId,
      params.tx.actor.principalId,
      params.tx.idempotencyKey,
      params.siblingOperations,
      params.tx.command,
    ],
  );
  const existing = receiptRes.rows[0];
  if (existing === undefined) {
    return null;
  }

  const expectedHashForExistingOp = computeCommandDigest({
    operation: existing.operation,
    companyId: params.tx.companyId,
    principalId: params.tx.actor.principalId,
    payload: params.canonicalPayload,
  });

  if (existing.request_hash !== expectedHashForExistingOp) {
    const reason = `Idempotency key "${params.tx.idempotencyKey}" already used for ${existing.operation} with a different payload`;
    params.setDeniedAudit({
      companyId: params.tx.companyId,
      principalId: params.tx.actor.principalId,
      operation: params.tx.command,
      targetType: params.targetType,
      targetId: params.targetId,
      reason,
      metadata: {
        idempotencyKey: params.tx.idempotencyKey,
        existingOperation: existing.operation,
        currentOperation: params.tx.command,
      },
    });
    throw new OpcError('IDEMPOTENCY_CONFLICT', reason, {
      operation: params.tx.command,
      existingOperation: existing.operation,
      idempotencyKey: params.tx.idempotencyKey,
    });
  }

  if (existing.status === 'FAILED') {
    throw new OpcError(
      (existing.error_code as OpcErrorCode | null) ?? 'VALIDATION_ERROR',
      `Command ${existing.operation} previously failed for idempotency key "${params.tx.idempotencyKey}"`,
    );
  }

  return {
    replayedResult: existing.result_json as TResult,
    sourceOperation: existing.operation,
  };
}

/**
 * Executes a `PublishCapability` command for `human | service`, automatically falling back
 * to `ReconcileFact` (`human | service` ONLY) if the company is stopped (`COMPANY_STOPPED`),
 * with cross-operation sibling idempotency replay and durable `DENY` audit capture.
 */
async function executePublishWithStopFallback<TResult>(params: {
  readonly bus: CommandBus;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly payload: Record<string, unknown>;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly resolveAuthContext: (tx: LockedCommandTx) => Promise<PartialAuthContextOverrides>;
  readonly handler: (tx: LockedCommandTx) => Promise<CommandHandlerOutput<TResult>>;
  readonly reviveResult?: (raw: TResult) => TResult;
}): Promise<CommandExecutionResult<TResult>> {
  let errCommand: CoreCommandName = 'PublishCapability';

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) => {
      let siblingReplayed = false;

      const wrappedHandler = async (
        tx: LockedCommandTx,
      ): Promise<CommandHandlerOutput<TResult>> => {
        const sibling = await checkSiblingCommandReceiptInTx<TResult>({
          tx,
          siblingOperations: ['PublishCapability', 'ReconcileFact'],
          canonicalPayload: params.payload,
          targetType: params.targetType,
          targetId: params.targetId,
          setDeniedAudit,
        });
        if (sibling !== null) {
          siblingReplayed = true;
          return {
            result: sibling.replayedResult,
            receiptResult: serializeForCommandReceipt(sibling.replayedResult) as TResult,
            targetType: params.targetType,
            targetId: params.targetId ?? tx.companyId,
            auditSummary: `Idempotently replayed ${sibling.sourceOperation} receipt under ${tx.command}`,
          };
        }
        return await params.handler(tx);
      };

      let innerResult: CommandExecutionResult<TResult>;
      try {
        innerResult = await params.bus.execute<TResult>({
          command: 'PublishCapability',
          companyId: params.companyId,
          actorPrincipalId: params.actorPrincipalId,
          idempotencyKey: params.idempotencyKey,
          deniedAuditTarget: {
            targetType: params.targetType,
            targetId: params.targetId,
            metadata: params.payload,
          },
          payload: params.payload,
          resolveAuthContext: params.resolveAuthContext,
          handler: wrappedHandler,
        });
      } catch (err) {
        if (!(err instanceof OpcError) || err.code !== 'COMPANY_STOPPED') {
          throw err;
        }
        errCommand = 'ReconcileFact';
        innerResult = await params.bus.execute<TResult>({
          command: 'ReconcileFact',
          companyId: params.companyId,
          actorPrincipalId: params.actorPrincipalId,
          idempotencyKey: params.idempotencyKey,
          deniedAuditTarget: {
            targetType: params.targetType,
            targetId: params.targetId,
            metadata: params.payload,
          },
          payload: params.payload,
          resolveAuthContext: async (tx) => {
            const base = await params.resolveAuthContext(tx);
            return {
              ...base,
              resource: {
                companyId: tx.companyId,
                ...base.resource,
                producerPrincipalId: EXTERNAL_CONTINUITY_PRODUCER_SENTINEL,
              },
            };
          },
          handler: wrappedHandler,
        });
      }

      return siblingReplayed && !innerResult.replayed
        ? { ...innerResult, replayed: true }
        : innerResult;
    },
    params.bus,
    (error) => {
      if (
        error instanceof OpcError &&
        (error.code === 'FORBIDDEN' || error.code === 'IDEMPOTENCY_CONFLICT')
      ) {
        return {
          companyId: params.companyId,
          principalId: params.actorPrincipalId,
          operation: errCommand,
          targetType: params.targetType,
          targetId: params.targetId,
          reason: error.message,
          metadata: params.payload,
        };
      }
      return null;
    },
  );

  if (execResult.replayed && params.reviveResult !== undefined) {
    return {
      ...execResult,
      result: params.reviveResult(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// Unified Atomic SAFE_STOP Guard, Preflight Claiming & Real External Probes (B3 F-002 / F-009)
// ============================================================================

const RUNTIME_PROBE_TIMEOUT_MS = 5_000;

interface SafeStopGuardOutcome {
  readonly stopEpoch: number;
  readonly fencedLeaseCount: number;
}

interface ProviderProbeOutcome {
  readonly primaryGatewayProvided: boolean;
  readonly primaryProbeAttempted: boolean;
  readonly primaryProbeFailed: boolean;
  readonly primaryProviderId: string | null;
  readonly primaryModelId: string | null;
  readonly primaryError: string | null;
  readonly fallbackGatewayProvided: boolean;
  readonly fallbackDistinctFromPrimary: boolean;
  readonly fallbackMatchesPlan: boolean;
  readonly matchedFallbackTargetKey: string | null;
  readonly fallbackProbeAttempted: boolean;
  readonly fallbackProbeSucceeded: boolean;
  readonly fallbackProviderId: string | null;
  readonly fallbackModelId: string | null;
  readonly fallbackStreamedChunkCount: number;
  readonly fallbackResponseLength: number;
  readonly fallbackError: string | null;
}

interface McpProbeOutcome {
  readonly mcpProbeAttempted: boolean;
  readonly mcpProbeSucceeded: boolean;
  readonly mcpListToolsErrored: boolean;
  readonly discoveredToolCount: number;
  readonly discoveredToolNames: readonly string[];
  readonly liveSessionGeneration: number | null;
  readonly error: string | null;
}

interface PreflightActiveLeaseSnapshot {
  readonly leaseId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly workerPrincipalId: PrincipalId;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
}

interface PreflightCheckpointSnapshot {
  readonly checkpointId: string;
  readonly taskId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly leaseId: string;
  readonly seqNo: bigint;
}

interface PreflightUnknownAttemptSnapshot {
  readonly attemptId: string;
  readonly actionIntentId: string;
  readonly stepId: string;
  readonly runId: string;
  readonly producerPrincipalId: PrincipalId;
  readonly attemptNo: number;
  readonly status: string;
  readonly version: number;
  readonly updatedAtIso: string;
}

interface ContinuityPreflightSnapshot {
  readonly planVersion: number;
  readonly fallbackTargets: readonly ContinuityFallbackTarget[];
  readonly degradationTier: DegradationTier;
  readonly activeLeases: readonly PreflightActiveLeaseSnapshot[];
  readonly targetCheckpoint: PreflightCheckpointSnapshot | null;
  readonly targetUnknownAttempt: PreflightUnknownAttemptSnapshot | null;
  readonly targetUnknownAttempts: readonly PreflightUnknownAttemptSnapshot[];
}

interface PersistedContinuityProbeOutcome {
  readonly providerProbe: ProviderProbeOutcome | null;
  readonly mcpProbe: McpProbeOutcome | null;
  readonly planVersion: number;
}

type ContinuityPreflightResult =
  | {
      readonly kind: 'REPLAY';
      readonly executionResult: CommandExecutionResult<ExecuteProviderContinuityDrillResult>;
    }
  | {
      readonly kind: 'CLAIMED';
      readonly effectiveCommand: 'PublishCapability' | 'ReconcileFact';
      readonly requestHash: string;
      readonly snapshot: ContinuityPreflightSnapshot;
      readonly cachedProbeOutcome: PersistedContinuityProbeOutcome | null;
    };

function resolveBusPool(bus: CommandBus): Pool {
  const candidate = bus as unknown as {
    readonly pool?: Pool;
    readonly getPool?: () => Pool;
  };
  const pool = typeof candidate.getPool === 'function' ? candidate.getPool() : candidate.pool;
  if (pool === undefined || typeof pool.connect !== 'function') {
    throw new OpcError('VALIDATION_ERROR', 'CommandBus does not expose a PostgreSQL Pool');
  }
  return pool;
}

async function loadTrustedActorInPreflight(
  client: PoolClient,
  targetCompanyId: CompanyId,
  actorPrincipalId: PrincipalId,
): Promise<TrustedActorSnapshot> {
  const principalRes = await client.query<{
    readonly id: string;
    readonly company_id: string;
    readonly org_id: string | null;
    readonly kind: TrustedActorContext['kind'];
    readonly name: string;
    readonly agent_lifecycle: AgentLifecycle | null;
    readonly active: boolean;
    readonly version: string | number;
  }>(
    `SELECT id, company_id, org_id, kind, name, agent_lifecycle, active, version
     FROM opc.principal
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, actorPrincipalId],
  );
  const row = principalRes.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Principal not found or access denied');
  }

  const grantsRes = await client.query<{
    readonly permission: string;
    readonly expires_at: Date | string | null;
  }>(
    `SELECT permission, expires_at
     FROM opc.grant_record
     WHERE company_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
    [targetCompanyId, actorPrincipalId],
  );

  const grants: TrustedGrant[] = grantsRes.rows.map((grantRow) => {
    if (grantRow.expires_at === null) {
      return { permission: grantRow.permission };
    }
    const parsed = parseTimestampColumn(grantRow.expires_at, 'grant_record.expires_at');
    return {
      permission: grantRow.permission,
      expiresAtMs: parsed.ms,
    };
  });

  return {
    principalId: principalId(row.id),
    companyId: companyId(row.company_id),
    orgId: row.org_id !== null ? orgId(row.org_id) : null,
    kind: row.kind,
    name: row.name,
    agentLifecycle: row.agent_lifecycle,
    active: row.active,
    version: parseSafeIntColumn(row.version, 'principal.version'),
    grants,
  };
}

function isAgentExecutionRevokedInPreflight(actor: TrustedActorSnapshot): boolean {
  return (
    actor.kind === 'agent' &&
    (actor.agentLifecycle === 'SUSPENDED' ||
      actor.agentLifecycle === 'QUARANTINED' ||
      actor.agentLifecycle === 'RETIRED')
  );
}

async function markContinuityProbeStarted(
  pool: Pool,
  targetCompanyId: CompanyId,
  idempotencyKey: string,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE opc.continuity_probe_claim
       SET probe_started = true,
           updated_at = clock_timestamp()
       WHERE company_id = $1
         AND idempotency_key = $2
         AND status = 'IN_FLIGHT'`,
      [targetCompanyId, idempotencyKey],
    );
  });
}

async function persistContinuityProbeOutcome(
  pool: Pool,
  targetCompanyId: CompanyId,
  idempotencyKey: string,
  outcome: PersistedContinuityProbeOutcome,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE opc.continuity_probe_claim
       SET status = 'PROBE_EXECUTED',
           probe_started = true,
           probe_outcome_json = $3::jsonb,
           updated_at = clock_timestamp()
       WHERE company_id = $1
         AND idempotency_key = $2
         AND status = 'IN_FLIGHT'`,
      [targetCompanyId, idempotencyKey, JSON.stringify(outcome)],
    );
  });
}

async function markContinuityProbeClaimFailed(
  pool: Pool,
  targetCompanyId: CompanyId,
  idempotencyKey: string,
): Promise<void> {
  try {
    await withTransaction(pool, async (client) => {
      // Only reopen a claim when proven that no external gateway/MCP probe ever started (B3 F-009).
      await client.query(
        `UPDATE opc.continuity_probe_claim
         SET status = 'FAILED',
             updated_at = clock_timestamp()
         WHERE company_id = $1
           AND idempotency_key = $2
           AND status = 'IN_FLIGHT'
           AND probe_started = false`,
        [targetCompanyId, idempotencyKey],
      );
    });
  } catch {
    // Best-effort release so an unexpected cleanup error never masks the primary failure.
  }
}

async function markContinuityProbeClaimCompletedOutsideTx(
  pool: Pool,
  targetCompanyId: CompanyId,
  idempotencyKey: string,
): Promise<void> {
  try {
    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE opc.continuity_probe_claim
         SET status = 'COMPLETED',
             updated_at = clock_timestamp()
         WHERE company_id = $1
           AND idempotency_key = $2
           AND status IN ('IN_FLIGHT', 'PROBE_EXECUTED')`,
        [targetCompanyId, idempotencyKey],
      );
    });
  } catch {
    // Non-fatal fallback when a receipt replay short-circuits the final commit handler.
  }
}

async function preflightContinuityDrill(params: {
  readonly bus: CommandBus;
  readonly pool: Pool;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly planId: ContinuityPlanId;
  readonly requestedDrillId: ContinuityDrillId | null;
  readonly drillKind: ContinuityDrillKind;
  readonly effectiveWorkerPrincipalId: PrincipalId | null;
  readonly checkpointId: string | null;
  readonly affectedStepId: StepId | null;
  readonly affectedRunId: RunId | null;
  readonly unknownAttemptId: string | null;
  readonly busPayload: Record<string, unknown>;
  readonly publishRequestHash: string;
  readonly reconcileRequestHash: string;
}): Promise<ContinuityPreflightResult> {
  let errCommand: CoreCommandName = 'PublishCapability';

  try {
    return await withTransaction(params.pool, async (client): Promise<ContinuityPreflightResult> => {
      // 1. Lock company_guard & load caller principal + active grants.
      const guard = await lockCompanyGuard(client, params.companyId);
      const actor = await loadTrustedActorInPreflight(
        client,
        params.companyId,
        params.actorPrincipalId,
      );

      // 2. Determine effective stopped state (including SAFE_STOP / READ_ONLY degradation tiers).
      let effectiveCompanyStopped = guard.stopped;
      if (!effectiveCompanyStopped) {
        const tierRes = await client.query<{ readonly degradation_tier: string }>(
          `SELECT degradation_tier
           FROM opc.provider_continuity_plan
           WHERE company_id = $1
             AND degradation_tier IN ('SAFE_STOP', 'READ_ONLY')`,
          [params.companyId],
        );
        if (
          tierRes.rows.some(
            (r) => r.degradation_tier === 'SAFE_STOP' || r.degradation_tier === 'READ_ONLY',
          )
        ) {
          effectiveCompanyStopped = true;
        }
      }

      // 3. Enforce tenant isolation & exact CommandBus authorization rules BEFORE any gateway/MCP I/O.
      const authOverrides = actor.active
        ? await collectContinuityNestedCompanyContext(client, params.companyId, [
            { table: 'opc.provider_continuity_plan', id: params.planId },
            { table: 'opc.continuity_drill_record', id: params.requestedDrillId },
            { table: 'opc.principal', id: params.effectiveWorkerPrincipalId },
            { table: 'opc.checkpoint', id: params.checkpointId },
            { table: 'opc.step', id: params.affectedStepId },
            { table: 'opc.run', id: params.affectedRunId },
            { table: 'opc.dispatch_attempt', id: params.unknownAttemptId },
          ])
        : {};

      const executionRevoked = isAgentExecutionRevokedInPreflight(actor);
      const publishDecision = evaluateCommandAuthorization({
        command: 'PublishCapability',
        nowMs: guard.nowMs,
        companyStopped: effectiveCompanyStopped,
        actor,
        resource: {
          companyId: params.companyId,
          ...authOverrides.resource,
        },
        ...(executionRevoked ? { executionRevoked: true } : {}),
      });

      let effectiveCommand: 'PublishCapability' | 'ReconcileFact';
      if (publishDecision.allowed) {
        effectiveCommand = 'PublishCapability';
      } else if (publishDecision.code === 'COMPANY_STOPPED') {
        errCommand = 'ReconcileFact';
        const reconcileDecision = evaluateCommandAuthorization({
          command: 'ReconcileFact',
          nowMs: guard.nowMs,
          companyStopped: effectiveCompanyStopped,
          actor,
          resource: {
            companyId: params.companyId,
            ...authOverrides.resource,
            producerPrincipalId: EXTERNAL_CONTINUITY_PRODUCER_SENTINEL,
          },
          ...(executionRevoked ? { executionRevoked: true } : {}),
        });
        if (!reconcileDecision.allowed) {
          throw new OpcError(reconcileDecision.code, reconcileDecision.reason);
        }
        effectiveCommand = 'ReconcileFact';
      } else {
        throw new OpcError(publishDecision.code, publishDecision.reason);
      }

      // 3b. Enforce external recovery authority split-brain fencing for PublishCapability before any external I/O.
      if (effectiveCommand === 'PublishCapability') {
        const recoveryAuthority = params.bus.recoveryAuthority;
        if (recoveryAuthority === undefined) {
          if (guard.drHandoverTargetId !== null) {
            throw new OpcError(
              'FENCING_EPOCH_STALE',
              `External recovery authority is required for protected mutations on failover site '${guard.drHandoverTargetId}'`,
              {
                companyId: params.companyId,
                localTargetId: guard.drHandoverTargetId,
                localRecoveryEpoch: guard.recoveryEpoch,
              },
            );
          }
        } else {
          const authority = await recoveryAuthority.readAuthorityState(params.companyId);
          if (authority.recoveryEpoch > guard.recoveryEpoch) {
            throw new OpcError(
              'FENCING_EPOCH_STALE',
              `Site recovery_epoch (${guard.recoveryEpoch}) has been superseded by external recovery authority epoch (${authority.recoveryEpoch})`,
              {
                companyId: params.companyId,
                localRecoveryEpoch: guard.recoveryEpoch,
                authorityRecoveryEpoch: authority.recoveryEpoch,
                authorityOwnerTargetId: authority.activeOwnerTargetId,
              },
            );
          }
          if (
            authority.activeOwnerTargetId !== null &&
            authority.activeOwnerTargetId !== guard.drHandoverTargetId
          ) {
            throw new OpcError(
              'FENCING_EPOCH_STALE',
              `External recovery authority active ownership belongs to target '${authority.activeOwnerTargetId}', fencing this site`,
              {
                companyId: params.companyId,
                localTargetId: guard.drHandoverTargetId,
                authorityOwnerTargetId: authority.activeOwnerTargetId,
                authorityOwnerEpoch: authority.activeOwnerEpoch,
              },
            );
          }
          if (
            guard.drHandoverTargetId !== null &&
            (authority.activeOwnerTargetId !== guard.drHandoverTargetId ||
              authority.activeOwnerEpoch !== guard.recoveryEpoch ||
              authority.pendingPriorOwnerFencingTargetId === guard.drHandoverTargetId)
          ) {
            throw new OpcError(
              'FENCING_EPOCH_STALE',
              `Site target '${guard.drHandoverTargetId}' does not hold active external recovery authority ownership at recovery_epoch ${guard.recoveryEpoch}`,
              {
                companyId: params.companyId,
                localTargetId: guard.drHandoverTargetId,
                localRecoveryEpoch: guard.recoveryEpoch,
                authorityOwnerTargetId: authority.activeOwnerTargetId,
                authorityOwnerEpoch: authority.activeOwnerEpoch,
              },
            );
          }
        }
      }

      const effectiveRequestHash =
        effectiveCommand === 'PublishCapability'
          ? params.publishRequestHash
          : params.reconcileRequestHash;

      // 4. Verify target continuity plan exists in this tenant BEFORE claiming or probing.
      const planRes = await client.query<RawContinuityPlanRow>(
        `SELECT ${CONTINUITY_PLAN_COLUMNS}
         FROM opc.provider_continuity_plan
         WHERE company_id = $1 AND id = $2`,
        [params.companyId, params.planId],
      );
      const planRow = planRes.rows[0];
      if (planRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Continuity plan not found or access denied',
        );
      }
      const preflightPlan = mapContinuityPlanRow(planRow);

      // 5. Check opc.command_receipt across BOTH PublishCapability & ReconcileFact BEFORE any external I/O.
      const receiptRes = await client.query<{
        readonly id: string;
        readonly operation: string;
        readonly request_hash: string;
        readonly status: 'SUCCEEDED' | 'ACCEPTED' | 'FAILED';
        readonly result_json: unknown;
        readonly error_code: string | null;
      }>(
        `SELECT id, operation, request_hash, status, result_json, error_code
         FROM opc.command_receipt
         WHERE company_id = $1
           AND principal_id = $2
           AND idempotency_key = $3
           AND operation IN ('PublishCapability', 'ReconcileFact')
         ORDER BY created_at ASC
         LIMIT 1`,
        [params.companyId, params.actorPrincipalId, params.idempotencyKey],
      );
      const existingReceipt = receiptRes.rows[0];
      if (existingReceipt !== undefined) {
        const expectedHashForExistingOp =
          existingReceipt.operation === 'PublishCapability'
            ? params.publishRequestHash
            : params.reconcileRequestHash;
        if (existingReceipt.request_hash !== expectedHashForExistingOp) {
          throw new OpcError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${params.idempotencyKey}" already used for ${existingReceipt.operation} with a different payload`,
            {
              operation: effectiveCommand,
              existingOperation: existingReceipt.operation,
              idempotencyKey: params.idempotencyKey,
            },
          );
        }
        if (existingReceipt.status === 'FAILED') {
          throw new OpcError(
            (existingReceipt.error_code as OpcErrorCode | null) ?? 'VALIDATION_ERROR',
            `Command ${existingReceipt.operation} previously failed for idempotency key "${params.idempotencyKey}"`,
          );
        }
        return {
          kind: 'REPLAY',
          executionResult: {
            commandId: existingReceipt.id,
            operation: effectiveCommand,
            companyId: params.companyId,
            actorPrincipalId: params.actorPrincipalId,
            replayed: true,
            requestHash: effectiveRequestHash,
            result: reviveDrillExecutionResult(
              existingReceipt.result_json as ExecuteProviderContinuityDrillResult,
            ),
          },
        };
      }

      if (params.requestedDrillId !== null) {
        const dupDrillRes = await client.query<{ readonly id: string }>(
          'SELECT id FROM opc.continuity_drill_record WHERE id = $1',
          [params.requestedDrillId],
        );
        if (dupDrillRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'ContinuityDrillRecord ID already exists', {
            drillId: params.requestedDrillId,
          });
        }
      }

      // 6. Atomically claim this probe in opc.continuity_probe_claim to deduplicate concurrent in-flight I/O.
      const insertClaimRes = await client.query<{ readonly company_id: string }>(
        `INSERT INTO opc.continuity_probe_claim (
           company_id,
           idempotency_key,
           request_hash,
           plan_id,
           claimed_by_principal_id,
           status,
           claimed_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'IN_FLIGHT', clock_timestamp(), clock_timestamp())
         ON CONFLICT (company_id, idempotency_key) DO NOTHING
         RETURNING company_id`,
        [
          params.companyId,
          params.idempotencyKey,
          effectiveRequestHash,
          params.planId,
          params.actorPrincipalId,
        ],
      );

      let cachedProbeOutcome: PersistedContinuityProbeOutcome | null = null;
      if (insertClaimRes.rows.length === 0) {
        const existingClaimRes = await client.query<{
          readonly request_hash: string;
          readonly plan_id: string;
          readonly claimed_by_principal_id: string;
          readonly status: 'IN_FLIGHT' | 'PROBE_EXECUTED' | 'COMPLETED' | 'FAILED';
          readonly probe_started: boolean;
          readonly probe_outcome_json: unknown;
        }>(
          `SELECT request_hash, plan_id, claimed_by_principal_id, status, probe_started, probe_outcome_json
           FROM opc.continuity_probe_claim
           WHERE company_id = $1 AND idempotency_key = $2
           FOR UPDATE`,
          [params.companyId, params.idempotencyKey],
        );
        const existingClaim = existingClaimRes.rows[0];
        if (existingClaim === undefined) {
          throw new OpcError(
            'RESOURCE_BUSY',
            'Continuity drill probe claim conflicted; retry with the same idempotencyKey',
            { companyId: params.companyId, idempotencyKey: params.idempotencyKey },
          );
        }

        const claimMatchesRequest =
          existingClaim.claimed_by_principal_id === params.actorPrincipalId &&
          (existingClaim.request_hash === params.publishRequestHash ||
            existingClaim.request_hash === params.reconcileRequestHash);

        if (!claimMatchesRequest) {
          throw new OpcError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${params.idempotencyKey}" already claimed for continuity drill with a different payload`,
            {
              operation: effectiveCommand,
              idempotencyKey: params.idempotencyKey,
            },
          );
        }

        if (existingClaim.status === 'IN_FLIGHT') {
          throw new OpcError(
            'RESOURCE_BUSY',
            existingClaim.probe_started
              ? 'Continuity drill probe already started with uncertain outcome; refusing duplicate external I/O'
              : 'Continuity drill probe already in flight for this idempotencyKey',
            {
              companyId: params.companyId,
              idempotencyKey: params.idempotencyKey,
              probeStarted: existingClaim.probe_started,
            },
          );
        }

        if (existingClaim.status === 'PROBE_EXECUTED') {
          if (
            isPlainRecord(existingClaim.probe_outcome_json) &&
            typeof existingClaim.probe_outcome_json['planVersion'] === 'number'
          ) {
            cachedProbeOutcome = {
              providerProbe:
                (existingClaim.probe_outcome_json['providerProbe'] as ProviderProbeOutcome | null) ??
                null,
              mcpProbe:
                (existingClaim.probe_outcome_json['mcpProbe'] as McpProbeOutcome | null) ?? null,
              planVersion: existingClaim.probe_outcome_json['planVersion'],
            };
          } else {
            throw new OpcError(
              'RESOURCE_BUSY',
              'Continuity drill probe already executed without reusable outcome; refusing duplicate external I/O',
              { companyId: params.companyId, idempotencyKey: params.idempotencyKey },
            );
          }
        } else if (existingClaim.status === 'FAILED') {
          if (existingClaim.probe_started) {
            throw new OpcError(
              'RESOURCE_BUSY',
              'Continuity drill probe previously started external I/O; refusing duplicate external probe',
              { companyId: params.companyId, idempotencyKey: params.idempotencyKey },
            );
          }
          const takeoverRes = await client.query<{ readonly company_id: string }>(
            `UPDATE opc.continuity_probe_claim
             SET status = 'IN_FLIGHT',
                 request_hash = $3,
                 plan_id = $4,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
               AND idempotency_key = $2
               AND status = 'FAILED'
               AND probe_started = false
             RETURNING company_id`,
            [params.companyId, params.idempotencyKey, effectiveRequestHash, params.planId],
          );
          if (takeoverRes.rows.length === 0) {
            throw new OpcError(
              'RESOURCE_BUSY',
              'Continuity drill probe already in flight for this idempotencyKey',
              {
                companyId: params.companyId,
                idempotencyKey: params.idempotencyKey,
              },
            );
          }
        } else {
          // status === 'COMPLETED': re-read receipt in case commit raced ahead of step 5.
          const raceReceiptRes = await client.query<{
            readonly id: string;
            readonly operation: string;
            readonly request_hash: string;
            readonly status: 'SUCCEEDED' | 'ACCEPTED' | 'FAILED';
            readonly result_json: unknown;
            readonly error_code: string | null;
          }>(
            `SELECT id, operation, request_hash, status, result_json, error_code
             FROM opc.command_receipt
             WHERE company_id = $1
               AND principal_id = $2
               AND idempotency_key = $3
               AND operation IN ('PublishCapability', 'ReconcileFact')
             ORDER BY created_at ASC
             LIMIT 1`,
            [params.companyId, params.actorPrincipalId, params.idempotencyKey],
          );
          const raceReceipt = raceReceiptRes.rows[0];
          if (raceReceipt === undefined) {
            throw new OpcError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key "${params.idempotencyKey}" already completed without a matching receipt`,
              { operation: effectiveCommand, idempotencyKey: params.idempotencyKey },
            );
          }
          const expectedRaceHash =
            raceReceipt.operation === 'PublishCapability'
              ? params.publishRequestHash
              : params.reconcileRequestHash;
          if (raceReceipt.request_hash !== expectedRaceHash) {
            throw new OpcError(
              'IDEMPOTENCY_CONFLICT',
              `Idempotency key "${params.idempotencyKey}" already used for ${raceReceipt.operation} with a different payload`,
              { operation: effectiveCommand, idempotencyKey: params.idempotencyKey },
            );
          }
          if (raceReceipt.status === 'FAILED') {
            throw new OpcError(
              (raceReceipt.error_code as OpcErrorCode | null) ?? 'VALIDATION_ERROR',
              `Command ${raceReceipt.operation} previously failed for idempotency key "${params.idempotencyKey}"`,
            );
          }
          return {
            kind: 'REPLAY',
            executionResult: {
              commandId: raceReceipt.id,
              operation: effectiveCommand,
              companyId: params.companyId,
              actorPrincipalId: params.actorPrincipalId,
              replayed: true,
              requestHash: effectiveRequestHash,
              result: reviveDrillExecutionResult(
                raceReceipt.result_json as ExecuteProviderContinuityDrillResult,
              ),
            },
          };
        }
      }

      // 7. Capture preflight DB snapshot (plan version, fallback targets, active leases, target checkpoint/UNKNOWN).
      const activeLeasesRes = await client.query<{
        readonly id: string;
        readonly step_id: string;
        readonly run_id: string;
        readonly worker_principal_id: string;
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
      }>(
        `SELECT id, step_id, run_id, worker_principal_id, stop_epoch, recovery_epoch
         FROM opc.lease
         WHERE company_id = $1
           AND active = true
         ORDER BY id ASC`,
        [params.companyId],
      );
      const activeLeases: PreflightActiveLeaseSnapshot[] = activeLeasesRes.rows.map((row) => ({
        leaseId: row.id,
        stepId: row.step_id,
        runId: row.run_id,
        workerPrincipalId: principalId(row.worker_principal_id),
        stopEpoch: parseSafeIntColumn(row.stop_epoch, 'lease.stop_epoch'),
        recoveryEpoch: parseSafeIntColumn(row.recovery_epoch, 'lease.recovery_epoch'),
      }));

      let targetCheckpoint: PreflightCheckpointSnapshot | null = null;
      if (
        params.checkpointId !== null ||
        params.affectedStepId !== null ||
        params.affectedRunId !== null
      ) {
        const cpParams: unknown[] = [params.companyId];
        const cpClauses: string[] = [];
        if (params.checkpointId !== null) {
          cpParams.push(params.checkpointId);
          cpClauses.push(`id = $${cpParams.length}`);
        }
        if (params.affectedStepId !== null) {
          cpParams.push(params.affectedStepId);
          cpClauses.push(`step_id = $${cpParams.length}`);
        }
        if (params.affectedRunId !== null) {
          cpParams.push(params.affectedRunId);
          cpClauses.push(`run_id = $${cpParams.length}`);
        }
        const cpRes = await client.query<{
          readonly id: string;
          readonly task_id: string;
          readonly step_id: string;
          readonly run_id: string;
          readonly lease_id: string;
          readonly seq_no: string | number | bigint;
        }>(
          `SELECT id, task_id, step_id, run_id, lease_id, seq_no
           FROM opc.checkpoint
           WHERE company_id = $1
             AND ${cpClauses.join(' AND ')}
           ORDER BY created_at DESC, seq_no DESC
           LIMIT 1`,
          cpParams,
        );
        const cpRow = cpRes.rows[0];
        if (cpRow !== undefined) {
          targetCheckpoint = {
            checkpointId: cpRow.id,
            taskId: cpRow.task_id,
            stepId: cpRow.step_id,
            runId: cpRow.run_id,
            leaseId: cpRow.lease_id,
            seqNo: parseBigIntColumn(cpRow.seq_no, 'checkpoint.seq_no'),
          };
        }
      }

      const targetUnknownAttempts: PreflightUnknownAttemptSnapshot[] = [];
      if (
        params.unknownAttemptId !== null ||
        params.affectedStepId !== null ||
        params.drillKind === 'MCP_DISCONNECT'
      ) {
        const unkParams: unknown[] = [params.companyId];
        const unkClauses: string[] = [];
        if (params.unknownAttemptId !== null) {
          unkParams.push(params.unknownAttemptId);
          unkClauses.push(`id = $${unkParams.length}`);
          if (params.affectedStepId !== null) {
            unkParams.push(params.affectedStepId);
            unkClauses.push(`step_id = $${unkParams.length}`);
          }
          if (params.affectedRunId !== null) {
            unkParams.push(params.affectedRunId);
            unkClauses.push(`run_id = $${unkParams.length}`);
          }
        } else {
          unkClauses.push(`status = 'UNKNOWN'`);
          if (params.affectedStepId !== null) {
            unkParams.push(params.affectedStepId);
            unkClauses.push(`step_id = $${unkParams.length}`);
          }
          if (params.affectedRunId !== null) {
            unkParams.push(params.affectedRunId);
            unkClauses.push(`run_id = $${unkParams.length}`);
          }
        }
        const unkRes = await client.query<{
          readonly id: string;
          readonly action_intent_id: string;
          readonly step_id: string;
          readonly run_id: string;
          readonly producer_principal_id: string;
          readonly attempt_no: number;
          readonly status: string;
          readonly version: string | number;
          readonly updated_at: Date | string;
        }>(
          `SELECT id, action_intent_id, step_id, run_id, producer_principal_id,
                  attempt_no, status, version, updated_at
           FROM opc.dispatch_attempt
           WHERE company_id = $1
             AND ${unkClauses.join(' AND ')}
           ORDER BY id ASC`,
          unkParams,
        );
        for (const row of unkRes.rows) {
          targetUnknownAttempts.push({
            attemptId: row.id,
            actionIntentId: row.action_intent_id,
            stepId: row.step_id,
            runId: row.run_id,
            producerPrincipalId: principalId(row.producer_principal_id),
            attemptNo: row.attempt_no,
            status: row.status,
            version: parseSafeIntColumn(row.version, 'dispatch_attempt.version'),
            updatedAtIso: parseTimestampColumn(row.updated_at, 'dispatch_attempt.updated_at').iso,
          });
        }
      }

      return {
        kind: 'CLAIMED',
        effectiveCommand,
        requestHash: effectiveRequestHash,
        snapshot: {
          planVersion: preflightPlan.version,
          fallbackTargets: preflightPlan.fallbackTargets,
          degradationTier: preflightPlan.degradationTier,
          activeLeases,
          targetCheckpoint,
          targetUnknownAttempt: targetUnknownAttempts[0] ?? null,
          targetUnknownAttempts,
        },
        cachedProbeOutcome,
      };
    });
  } catch (error) {
    if (
      !wasDeniedAuditRecorded(error) &&
      error instanceof OpcError &&
      (error.code === 'FORBIDDEN' ||
        error.code === 'UNAUTHORIZED' ||
        error.code === 'IDEMPOTENCY_CONFLICT')
    ) {
      await params.bus.recordDeniedAudit({
        companyId: params.companyId,
        principalId: params.actorPrincipalId,
        operation: errCommand,
        targetType: 'continuity_drill_record',
        targetId: params.requestedDrillId ?? params.planId,
        reason: error.message,
        metadata: params.busPayload,
      });
    }
    throw error;
  }
}

/**
 * Atomically enforces `SAFE_STOP` on the locked `opc.company_guard` row (`stopped = true`,
 * bumping `stop_epoch` whenever transitioning from active or fencing active leases) and fences
 * every active `opc.lease` row for `targetCompanyId` (`active = false, revoked = true`).
 */
async function enforceSafeStopGuardInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  nowIso: string,
): Promise<SafeStopGuardOutcome> {
  const leaseRes = await client.query<{ readonly id: string }>(
    `UPDATE opc.lease
     SET active = false,
         revoked = true,
         released_at = COALESCE(released_at, $2::timestamptz)
     WHERE company_id = $1
       AND active = true
     RETURNING id`,
    [targetCompanyId, nowIso],
  );
  const fencedLeaseCount = leaseRes.rows.length;

  const guardRes = await client.query<{ readonly stop_epoch: string | number }>(
    `UPDATE opc.company_guard
     SET stopped = true,
         stop_epoch = CASE
           WHEN stopped = false OR $2::int > 0 THEN stop_epoch + 1
           ELSE stop_epoch
         END,
         updated_at = clock_timestamp()
     WHERE company_id = $1
     RETURNING stop_epoch`,
    [targetCompanyId, fencedLeaseCount],
  );
  const guardRow = guardRes.rows[0];
  if (guardRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company guard not found');
  }

  return {
    stopEpoch: parseSafeIntColumn(guardRow.stop_epoch, 'company_guard.stop_epoch'),
    fencedLeaseCount,
  };
}

function describeModelGatewaySafely(
  gateway: ModelGatewayPort | undefined,
): { readonly providerId: string | null; readonly modelId: string | null } {
  if (gateway === undefined) {
    return { providerId: null, modelId: null };
  }
  try {
    const caps = gateway.describe();
    return {
      providerId:
        typeof caps.providerId === 'string' && caps.providerId.trim().length > 0
          ? caps.providerId.trim()
          : null,
      modelId:
        typeof caps.modelId === 'string' && caps.modelId.trim().length > 0
          ? caps.modelId.trim()
          : null,
    };
  } catch {
    return { providerId: null, modelId: null };
  }
}

function matchesProviderIdentifier(candidate: string | null, expected: string): boolean {
  if (candidate === null) {
    return false;
  }
  const c = candidate.trim().toLowerCase();
  const e = expected.trim().toLowerCase();
  if (c.length === 0 || e.length === 0) {
    return false;
  }
  return c === e || c.startsWith(`${e}-`) || c.startsWith(`${e}:`) || c.startsWith(`${e}/`);
}

function findMatchingPlanFallbackTarget(
  fallbackTargets: readonly ContinuityFallbackTarget[],
  fallbackProviderId: string | null,
  fallbackModelId: string | null,
): ContinuityFallbackTarget | null {
  for (const target of fallbackTargets) {
    if (
      matchesProviderIdentifier(fallbackProviderId, target.providerKey) ||
      matchesProviderIdentifier(fallbackProviderId, target.targetKey) ||
      (fallbackModelId !== null &&
        (fallbackModelId.trim().toLowerCase() === target.targetKey.trim().toLowerCase() ||
          fallbackModelId.trim().toLowerCase() === target.providerKey.trim().toLowerCase()))
    ) {
      return target;
    }
  }
  return null;
}

async function runModelGatewayProbe(
  gateway: ModelGatewayPort,
  requestId: string,
  role: 'primary' | 'fallback',
  timeoutMs = RUNTIME_PROBE_TIMEOUT_MS,
): Promise<{
  readonly ok: boolean;
  readonly providerId: string | null;
  readonly modelId: string | null;
  readonly streamedChunkCount: number;
  readonly responseLength: number;
  readonly error: string | null;
}> {
  const { providerId, modelId } = describeModelGatewaySafely(gateway);

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new Error(`Model gateway ${role} continuity probe timed out after ${timeoutMs}ms`),
    );
  }, timeoutMs);
  timer.unref();

  try {
    let sawDone = false;
    let streamedChunkCount = 0;
    let responseLength = 0;
    const stream = gateway.invokeStream(
      {
        requestId,
        messages: [{ role: 'user', content: 'continuity-drill-health-probe' }],
        maxOutputTokens: 16,
        temperature: 0,
        metadata: { probe: 'continuity_drill', role },
      },
      controller.signal,
    );
    for await (const event of stream) {
      if (event.type === 'chunk' && event.delta.length > 0) {
        streamedChunkCount += 1;
        responseLength += event.delta.length;
      } else if (event.type === 'done') {
        sawDone = true;
        if (event.fullText.length > responseLength) {
          responseLength = event.fullText.length;
        }
      }
    }
    if (!sawDone) {
      return {
        ok: false,
        providerId,
        modelId,
        streamedChunkCount,
        responseLength,
        error: `Model gateway ${role} stream ended without terminal done event`,
      };
    }
    if (streamedChunkCount === 0 && responseLength === 0) {
      return {
        ok: false,
        providerId,
        modelId,
        streamedChunkCount,
        responseLength,
        error: `Model gateway ${role} stream returned empty response`,
      };
    }
    return {
      ok: true,
      providerId,
      modelId,
      streamedChunkCount,
      responseLength,
      error: null,
    };
  } catch (error) {
    return {
      ok: false,
      providerId,
      modelId,
      streamedChunkCount: 0,
      responseLength: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

interface McpGenerationAwareGateway extends McpGatewayPort {
  readonly getSessionGeneration?: () => number | Promise<number>;
  readonly getGeneration?: () => number | Promise<number>;
  readonly sessionGeneration?: number;
  readonly generation?: number;
}

async function readLiveMcpSessionGeneration(gateway: McpGatewayPort): Promise<number | null> {
  const candidate = gateway as McpGenerationAwareGateway;
  let raw: unknown;
  if (typeof candidate.getSessionGeneration === 'function') {
    raw = await candidate.getSessionGeneration();
  } else if (typeof candidate.getGeneration === 'function') {
    raw = await candidate.getGeneration();
  } else if (typeof candidate.sessionGeneration === 'number') {
    raw = candidate.sessionGeneration;
  } else if (typeof candidate.generation === 'number') {
    raw = candidate.generation;
  } else {
    return null;
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return raw;
  }
  return null;
}

async function runMcpGatewayProbe(
  gateway: McpGatewayPort,
  timeoutMs = RUNTIME_PROBE_TIMEOUT_MS,
): Promise<McpProbeOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const listToolsPromise = Promise.resolve().then(() => gateway.listTools());
    listToolsPromise.catch(() => {
      // Prevent unhandled rejection if timeout settles first.
    });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`MCP gateway reconnect probe timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
    });
    const tools = await Promise.race([listToolsPromise, timeoutPromise]);
    if (!Array.isArray(tools)) {
      return {
        mcpProbeAttempted: true,
        mcpProbeSucceeded: false,
        mcpListToolsErrored: true,
        discoveredToolCount: 0,
        discoveredToolNames: [],
        liveSessionGeneration: null,
        error: 'MCP gateway listTools() did not return an array',
      };
    }
    const discoveredToolNames = tools
      .map((tool) => (typeof tool?.name === 'string' ? tool.name.trim() : ''))
      .filter((name) => name.length > 0)
      .sort();
    const liveSessionGeneration = await readLiveMcpSessionGeneration(gateway);
    if (discoveredToolNames.length === 0) {
      return {
        mcpProbeAttempted: true,
        mcpProbeSucceeded: false,
        mcpListToolsErrored: false,
        discoveredToolCount: 0,
        discoveredToolNames: [],
        liveSessionGeneration,
        error: 'MCP gateway listTools() returned zero tool definitions',
      };
    }
    return {
      mcpProbeAttempted: true,
      mcpProbeSucceeded: true,
      mcpListToolsErrored: false,
      discoveredToolCount: discoveredToolNames.length,
      discoveredToolNames,
      liveSessionGeneration,
      error: null,
    };
  } catch (error) {
    return {
      mcpProbeAttempted: true,
      mcpProbeSucceeded: false,
      mcpListToolsErrored: true,
      discoveredToolCount: 0,
      discoveredToolNames: [],
      liveSessionGeneration: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

// ============================================================================
// 1. Register / Update Provider Continuity Plan (`PublishCapability`)
// ============================================================================

/**
 * Registers or CAS-updates a tenant-scoped `opc.provider_continuity_plan` (`PublishCapability`, `human | service` ONLY).
 * Verifies `primaryAccountId` and all `fallbackTargets[].accountId` belong to `companyId` in `opc.provider_account`.
 */
export async function registerContinuityPlan(
  bus: CommandBus,
  input: RegisterContinuityPlanInput,
): Promise<CommandExecutionResult<ContinuityPlanRecord>> {
  const requestedPlanId = input.planId !== undefined ? continuityPlanId(input.planId) : null;
  const providerKey = assertNonEmptyText(input.providerKey, 'providerKey');
  const primaryAccountId = assertUuidString(input.primaryAccountId, 'primaryAccountId').toLowerCase();
  const fallbackTargets = normalizeFallbackTargets(input.fallbackTargets);
  const requestedTier =
    input.degradationTier !== undefined
      ? assertValidEnum<DegradationTier>(
          input.degradationTier,
          DEGRADATION_TIER_SET,
          'degradationTier',
        )
      : undefined;
  const max429BackoffMs = assertNonNegativePgInt32(input.max429BackoffMs, 'max429BackoffMs');
  const emergencyReserveSlots = assertNonNegativePgInt32(
    input.emergencyReserveSlots,
    'emergencyReserveSlots',
  );
  const agingThresholdSeconds = assertPositivePgInt32(
    input.agingThresholdSeconds,
    'agingThresholdSeconds',
  );
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertNonNegativeSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  const referencedAccountIds = [
    ...new Set([
      primaryAccountId,
      ...fallbackTargets
        .map((t) => t.accountId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ]),
  ].sort();

  const busPayload: Record<string, unknown> = {
    action: 'register_continuity_plan',
    planId: requestedPlanId,
    providerKey,
    primaryAccountId,
    fallbackTargets: serializeForCommandReceipt(fallbackTargets),
    degradationTier: requestedTier ?? null,
    max429BackoffMs,
    emergencyReserveSlots,
    agingThresholdSeconds,
    expectedVersion: expectedVersion ?? null,
  };

  return await executeWithDeniedAudit(
    async () =>
      await bus.execute<ContinuityPlanRecord>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'provider_continuity_plan',
          targetId: requestedPlanId ?? providerKey,
          metadata: busPayload,
        },
        payload: busPayload,
        resolveAuthContext: async (tx) => {
          const refs: { readonly table: ContinuityTenantTable; readonly id: string | null }[] = [
            { table: 'opc.provider_continuity_plan', id: requestedPlanId },
            ...referencedAccountIds.map((id) => ({
              table: 'opc.provider_account' as const,
              id,
            })),
          ];
          return await collectContinuityNestedCompanyContext(tx.client, tx.companyId, refs);
        },
        handler: async (tx) => {
          // Verify all referenced provider accounts belong to this company.
          const acctRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.provider_account
             WHERE company_id = $1 AND id = ANY($2::uuid[])`,
            [tx.companyId, referencedAccountIds],
          );
          const foundAccounts = new Set(acctRes.rows.map((r) => r.id.toLowerCase()));
          for (const acctId of referencedAccountIds) {
            if (!foundAccounts.has(acctId)) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                `Provider account ${acctId} not found or access denied`,
                { accountId: acctId },
              );
            }
          }

          const existingRes = await tx.client.query<RawContinuityPlanRow>(
            `SELECT ${CONTINUITY_PLAN_COLUMNS}
             FROM opc.provider_continuity_plan
             WHERE company_id = $1 AND provider_key = $2
             FOR UPDATE`,
            [tx.companyId, providerKey],
          );
          const existing = existingRes.rows[0];

          const fallbackJson = canonicalizeJson(serializeForCommandReceipt(fallbackTargets));

          if (existing === undefined) {
            if (expectedVersion !== undefined && expectedVersion !== 0) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Continuity plan for "${providerKey}" does not exist (expectedVersion=${expectedVersion})`,
                { providerKey, expectedVersion },
              );
            }

            const assignedPlanId = requestedPlanId ?? continuityPlanId(randomUUID());
            if (requestedPlanId !== null) {
              const dupRes = await tx.client.query<{ readonly id: string }>(
                'SELECT id FROM opc.provider_continuity_plan WHERE id = $1',
                [assignedPlanId],
              );
              if (dupRes.rows.length > 0) {
                throw new OpcError('CONFLICT_CAS', 'ContinuityPlan ID already exists', {
                  planId: assignedPlanId,
                });
              }
            }

            const initialTier: DegradationTier = requestedTier ?? 'FULL';
            const insertRes = await tx.client.query<RawContinuityPlanRow>(
              `INSERT INTO opc.provider_continuity_plan (
                 company_id, id, provider_key, primary_account_id, fallback_targets_json,
                 degradation_tier, max_429_backoff_ms, emergency_reserve_slots,
                 aging_threshold_seconds, last_tested_at, version, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5::jsonb,
                 $6, $7, $8,
                 $9, NULL, 1, $10::timestamptz, $10::timestamptz
               )
               RETURNING ${CONTINUITY_PLAN_COLUMNS}`,
              [
                tx.companyId,
                assignedPlanId,
                providerKey,
                primaryAccountId,
                fallbackJson,
                initialTier,
                max429BackoffMs,
                emergencyReserveSlots,
                agingThresholdSeconds,
                tx.nowIso,
              ],
            );
            const record = mapContinuityPlanRow(insertRes.rows[0]!);
            const safeStopGuard =
              initialTier === 'SAFE_STOP'
                ? await enforceSafeStopGuardInTx(tx.client, tx.companyId, tx.nowIso)
                : null;

            return {
              result: record,
              targetType: 'provider_continuity_plan',
              targetId: record.planId,
              auditSummary: `Registered continuity plan ${record.planId} for provider "${record.providerKey}" (${record.degradationTier})`,
              events: [
                {
                  eventType: 'CONTINUITY_PLAN_REGISTERED',
                  aggregateType: 'provider_continuity_plan',
                  aggregateId: record.planId,
                  correlationKey: record.providerKey,
                  payload: {
                    planId: record.planId,
                    providerKey: record.providerKey,
                    primaryAccountId: record.primaryAccountId,
                    degradationTier: record.degradationTier,
                    max429BackoffMs: record.max429BackoffMs,
                    emergencyReserveSlots: record.emergencyReserveSlots,
                    agingThresholdSeconds: record.agingThresholdSeconds,
                    version: record.version,
                    ...(safeStopGuard !== null
                      ? {
                          safeStopEnforced: true,
                          stopEpoch: safeStopGuard.stopEpoch,
                          fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                        }
                      : {}),
                  },
                },
              ],
            };
          }

          // Existing plan CAS update
          if (requestedPlanId !== null && requestedPlanId !== existing.id) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Continuity plan for "${providerKey}" already exists with a different planId (${existing.id})`,
              { providerKey, existingPlanId: existing.id, requestedPlanId },
            );
          }

          const currentVersion = parseSafeIntColumn(
            existing.version,
            'provider_continuity_plan.version',
          );
          if (expectedVersion === undefined || expectedVersion !== currentVersion) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Continuity plan version mismatch for "${providerKey}" (expected ${String(expectedVersion)}, actual ${currentVersion})`,
              {
                planId: existing.id,
                providerKey,
                expectedVersion: expectedVersion ?? null,
                actualVersion: currentVersion,
              },
            );
          }

          const nextTier: DegradationTier = requestedTier ?? existing.degradation_tier;
          const updateRes = await tx.client.query<RawContinuityPlanRow>(
            `UPDATE opc.provider_continuity_plan
             SET primary_account_id = $3,
                 fallback_targets_json = $4::jsonb,
                 degradation_tier = $5,
                 max_429_backoff_ms = $6,
                 emergency_reserve_slots = $7,
                 aging_threshold_seconds = $8,
                 version = version + 1,
                 updated_at = $9::timestamptz
             WHERE company_id = $1 AND id = $2 AND version = $10
             RETURNING ${CONTINUITY_PLAN_COLUMNS}`,
            [
              tx.companyId,
              existing.id,
              primaryAccountId,
              fallbackJson,
              nextTier,
              max429BackoffMs,
              emergencyReserveSlots,
              agingThresholdSeconds,
              tx.nowIso,
              currentVersion,
            ],
          );
          const updatedRow = updateRes.rows[0];
          if (updatedRow === undefined) {
            throw new OpcError('CONFLICT_CAS', 'Continuity plan CAS update conflicted');
          }
          const record = mapContinuityPlanRow(updatedRow);
          const safeStopGuard =
            nextTier === 'SAFE_STOP'
              ? await enforceSafeStopGuardInTx(tx.client, tx.companyId, tx.nowIso)
              : null;

          const events: NonNullable<CommandHandlerOutput<ContinuityPlanRecord>['events']>[number][] =
            [
              {
                eventType: 'CONTINUITY_PLAN_REGISTERED',
                aggregateType: 'provider_continuity_plan',
                aggregateId: record.planId,
                correlationKey: record.providerKey,
                payload: {
                  planId: record.planId,
                  providerKey: record.providerKey,
                  primaryAccountId: record.primaryAccountId,
                  degradationTier: record.degradationTier,
                  max429BackoffMs: record.max429BackoffMs,
                  emergencyReserveSlots: record.emergencyReserveSlots,
                  agingThresholdSeconds: record.agingThresholdSeconds,
                  version: record.version,
                  ...(safeStopGuard !== null
                    ? {
                        safeStopEnforced: true,
                        stopEpoch: safeStopGuard.stopEpoch,
                        fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                      }
                    : {}),
                },
              },
            ];

          if (
            requestedTier !== undefined &&
            (nextTier !== existing.degradation_tier || nextTier === 'SAFE_STOP')
          ) {
            const logId = degradationEventId(randomUUID());
            const reason = 'Degradation tier updated via registerContinuityPlan';
            await tx.client.query(
              `INSERT INTO opc.degradation_state_log (
                 company_id, id, plan_id, previous_tier, next_tier, trigger_reason,
                 actor_principal_id, recorded_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
              [
                tx.companyId,
                logId,
                record.planId,
                existing.degradation_tier,
                nextTier,
                reason,
                tx.actor.principalId,
                tx.nowIso,
              ],
            );
            events.push({
              eventType: 'DEGRADATION_TIER_TRANSITIONED',
              aggregateType: 'provider_continuity_plan',
              aggregateId: record.planId,
              correlationKey: record.planId,
              payload: {
                eventId: logId,
                planId: record.planId,
                previousTier: existing.degradation_tier,
                nextTier,
                triggerReason: reason,
                version: record.version,
                ...(safeStopGuard !== null
                  ? {
                      safeStopEnforced: true,
                      stopEpoch: safeStopGuard.stopEpoch,
                      fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                    }
                  : {}),
              },
            });
          }

          return {
            result: record,
            targetType: 'provider_continuity_plan',
            targetId: record.planId,
            auditSummary: `Updated continuity plan ${record.planId} (${record.providerKey}, v${record.version})`,
            events,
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
          targetType: 'provider_continuity_plan',
          targetId: requestedPlanId ?? providerKey,
          reason: error.message,
          metadata: busPayload,
        };
      }
      return null;
    },
  );
}

// ============================================================================
// 2. 5-Tier Degradation Ladder (`PublishCapability` + `ReconcileFact` Fallback)
// ============================================================================

/**
 * Transitions an `opc.provider_continuity_plan` along the 5-tier degradation ladder with CAS
 * (`PublishCapability` when active; `ReconcileFact` fallback when stopped — `human | service` ONLY).
 * Enforces mandatory `SAFE_STOP` on `LEDGER_OR_AUTHZ_FAILURE`, atomically stops the company guard
 * and fences active leases on `SAFE_STOP`, and blocks spurious non-`SAFE_STOP` self-transitions
 * matching the PG16 `degradation_state_log` check constraint.
 */
export async function transitionDegradationTier(
  bus: CommandBus,
  input: TransitionDegradationTierInput,
): Promise<CommandExecutionResult<TransitionDegradationTierResult>> {
  const validPlanId = continuityPlanId(input.planId);
  const requestedEventId = input.eventId !== undefined ? degradationEventId(input.eventId) : null;
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const requestedNextTier = assertValidEnum<DegradationTier>(
    input.nextTier,
    DEGRADATION_TIER_SET,
    'nextTier',
  );
  const triggerReason = assertNonEmptyText(input.triggerReason, 'triggerReason');
  const failureCause =
    input.failureCause !== undefined
      ? assertValidEnum<ContinuityFailureCause>(
          input.failureCause,
          CONTINUITY_FAILURE_CAUSE_SET,
          'failureCause',
        )
      : undefined;

  const busPayload: Record<string, unknown> = {
    action: 'transition_degradation_tier',
    eventId: requestedEventId,
    planId: validPlanId,
    expectedVersion,
    nextTier: requestedNextTier,
    triggerReason,
    failureCause: failureCause ?? null,
  };

  return await executePublishWithStopFallback<TransitionDegradationTierResult>({
    bus,
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: busPayload,
    targetType: 'provider_continuity_plan',
    targetId: validPlanId,
    resolveAuthContext: async (tx) =>
      await collectContinuityNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.provider_continuity_plan', id: validPlanId },
        { table: 'opc.degradation_state_log', id: requestedEventId },
      ]),
    handler: async (tx) => {
      const planRes = await tx.client.query<RawContinuityPlanRow>(
        `SELECT ${CONTINUITY_PLAN_COLUMNS}
         FROM opc.provider_continuity_plan
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validPlanId],
      );
      const planRow = planRes.rows[0];
      if (planRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Continuity plan not found or access denied',
        );
      }

      const currentVersion = parseSafeIntColumn(
        planRow.version,
        'provider_continuity_plan.version',
      );
      if (currentVersion !== expectedVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Continuity plan version mismatch (expected ${expectedVersion}, actual ${currentVersion})`,
          {
            planId: validPlanId,
            expectedVersion,
            actualVersion: currentVersion,
          },
        );
      }

      const forcedSafeStop = failureCause === 'LEDGER_OR_AUTHZ_FAILURE';
      const effectiveNextTier: DegradationTier = forcedSafeStop ? 'SAFE_STOP' : requestedNextTier;
      const previousTier = planRow.degradation_tier;

      if (previousTier === effectiveNextTier && effectiveNextTier !== 'SAFE_STOP') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Continuity plan ${validPlanId} is already in tier ${previousTier}`,
          {
            planId: validPlanId,
            previousTier,
            nextTier: effectiveNextTier,
          },
        );
      }

      const assignedEventId = requestedEventId ?? degradationEventId(randomUUID());
      if (requestedEventId !== null) {
        const dupRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.degradation_state_log WHERE id = $1',
          [assignedEventId],
        );
        if (dupRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'DegradationStateLog ID already exists', {
            eventId: assignedEventId,
          });
        }
      }

      const updateRes = await tx.client.query<RawContinuityPlanRow>(
        `UPDATE opc.provider_continuity_plan
         SET degradation_tier = $3,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE company_id = $1 AND id = $2 AND version = $5
         RETURNING ${CONTINUITY_PLAN_COLUMNS}`,
        [tx.companyId, validPlanId, effectiveNextTier, tx.nowIso, currentVersion],
      );
      const updatedPlanRow = updateRes.rows[0];
      if (updatedPlanRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Continuity plan CAS update conflicted');
      }

      const safeStopGuard =
        effectiveNextTier === 'SAFE_STOP'
          ? await enforceSafeStopGuardInTx(tx.client, tx.companyId, tx.nowIso)
          : null;

      const logInsertRes = await tx.client.query<RawDegradationStateLogRow>(
        `INSERT INTO opc.degradation_state_log (
           company_id, id, plan_id, previous_tier, next_tier, trigger_reason,
           actor_principal_id, recorded_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
         RETURNING ${DEGRADATION_LOG_COLUMNS}`,
        [
          tx.companyId,
          assignedEventId,
          validPlanId,
          previousTier,
          effectiveNextTier,
          triggerReason,
          tx.actor.principalId,
          tx.nowIso,
        ],
      );

      const plan = mapContinuityPlanRow(updatedPlanRow);
      const event = mapDegradationLogRow(logInsertRes.rows[0]!);
      const result: TransitionDegradationTierResult = {
        plan,
        event,
        forcedSafeStop,
      };

      return {
        result,
        targetType: 'provider_continuity_plan',
        targetId: plan.planId,
        auditSummary: `Transitioned continuity plan ${plan.planId}: ${previousTier} -> ${effectiveNextTier}${forcedSafeStop ? ' (forced SAFE_STOP)' : ''}`,
        events: [
          {
            eventType: 'DEGRADATION_TIER_TRANSITIONED',
            aggregateType: 'provider_continuity_plan',
            aggregateId: plan.planId,
            correlationKey: plan.planId,
            payload: {
              eventId: event.eventId,
              planId: plan.planId,
              previousTier,
              nextTier: effectiveNextTier,
              requestedTier: requestedNextTier,
              forcedSafeStop,
              failureCause: failureCause ?? null,
              triggerReason,
              version: plan.version,
              ...(safeStopGuard !== null
                ? {
                    safeStopEnforced: true,
                    stopEpoch: safeStopGuard.stopEpoch,
                    fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                  }
                : {}),
            },
          },
        ],
      };
    },
  });
}

// ============================================================================
// 3. Provider/MCP/Quota/Worker Continuity Drills (`PublishCapability` + `ReconcileFact`)
// ============================================================================

async function reconcilePrimaryBillingMicroUsdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  plan: ContinuityPlanRecord,
): Promise<{
  readonly reconciledBillingMicroUsd: MicroUsd;
  readonly accountScopedBillingMicroUsd: bigint;
  readonly companyBillingMicroUsd: bigint;
  readonly billingScope: 'primary_account' | 'company_unscoped';
}> {
  const accountsRes = await client.query<RawProviderAccountLookupRow>(
    `SELECT id, provider_name, account_fingerprint
     FROM opc.provider_account
     WHERE company_id = $1`,
    [targetCompanyId],
  );
  const otherPlansRes = await client.query<{
    readonly id: string;
    readonly provider_key: string;
  }>(
    `SELECT id, provider_key
     FROM opc.provider_continuity_plan
     WHERE company_id = $1 AND id <> $2`,
    [targetCompanyId, plan.planId],
  );

  const primaryIdLower = plan.primaryAccountId.toLowerCase();
  const primaryAcct = accountsRes.rows.find((a) => a.id.toLowerCase() === primaryIdLower);
  const providerNameCounts = new Map<string, number>();
  for (const acct of accountsRes.rows) {
    providerNameCounts.set(
      acct.provider_name,
      (providerNameCounts.get(acct.provider_name) ?? 0) + 1,
    );
  }

  const primaryIdentifiers = new Set<string>([
    plan.primaryAccountId,
    primaryIdLower,
    plan.providerKey,
  ]);
  if (primaryAcct !== undefined) {
    primaryIdentifiers.add(primaryAcct.id);
    primaryIdentifiers.add(primaryAcct.id.toLowerCase());
    primaryIdentifiers.add(primaryAcct.account_fingerprint);
    if ((providerNameCounts.get(primaryAcct.provider_name) ?? 0) === 1) {
      primaryIdentifiers.add(primaryAcct.provider_name);
    }
  }

  const otherIdentifiers = new Set<string>();
  for (const acct of accountsRes.rows) {
    if (acct.id.toLowerCase() === primaryIdLower) {
      continue;
    }
    otherIdentifiers.add(acct.id);
    otherIdentifiers.add(acct.id.toLowerCase());
    otherIdentifiers.add(acct.account_fingerprint);
    if (acct.provider_name !== primaryAcct?.provider_name) {
      otherIdentifiers.add(acct.provider_name);
    }
  }
  if (primaryAcct !== undefined && (providerNameCounts.get(primaryAcct.provider_name) ?? 0) > 1) {
    otherIdentifiers.add(primaryAcct.provider_name);
  }
  for (const otherPlan of otherPlansRes.rows) {
    if (otherPlan.provider_key !== plan.providerKey) {
      otherIdentifiers.add(otherPlan.provider_key);
    }
  }

  const usageRes = await client.query<{
    readonly provider_account: string;
    readonly amount: string | number | bigint;
    readonly metadata_json: unknown;
  }>(
    `SELECT provider_account, amount, metadata_json
     FROM opc.usage_entry
     WHERE company_id = $1`,
    [targetCompanyId],
  );

  let primarySum = 0n;
  let primaryMatchedCount = 0;
  let otherMatchedCount = 0;
  let companySum = 0n;

  for (const row of usageRes.rows) {
    const amt = parseBigIntColumn(row.amount, 'usage_entry.amount');
    companySum += amt;

    const rawProviderAcct = row.provider_account;
    const lowerProviderAcct = rawProviderAcct.toLowerCase();
    const isUuidProviderAcct = UUID_REGEX.test(rawProviderAcct);
    const metaAccountId =
      isPlainRecord(row.metadata_json) && typeof row.metadata_json['providerAccountId'] === 'string'
        ? row.metadata_json['providerAccountId'].toLowerCase()
        : null;

    if (
      primaryIdentifiers.has(rawProviderAcct) ||
      (isUuidProviderAcct && lowerProviderAcct === primaryIdLower) ||
      metaAccountId === primaryIdLower
    ) {
      primarySum += amt;
      primaryMatchedCount += 1;
    } else if (
      otherIdentifiers.has(rawProviderAcct) ||
      (isUuidProviderAcct && lowerProviderAcct !== primaryIdLower) ||
      (metaAccountId !== null && metaAccountId !== primaryIdLower)
    ) {
      otherMatchedCount += 1;
    }
  }

  const billingScope: 'primary_account' | 'company_unscoped' =
    primaryMatchedCount > 0 || otherMatchedCount > 0 ? 'primary_account' : 'company_unscoped';
  const rawReconciled = billingScope === 'primary_account' ? primarySum : companySum;
  const clamped = rawReconciled < 0n ? 0n : rawReconciled;

  return {
    reconciledBillingMicroUsd: nonNegativeMicroUsd(clamped),
    accountScopedBillingMicroUsd: primarySum,
    companyBillingMicroUsd: companySum,
    billingScope,
  };
}

interface FenceAndBlockDrainedWorkersOutcome {
  readonly fencedLeaseCount: number;
  readonly blockedWorkerPrincipalIds: readonly PrincipalId[];
}

interface RawPrincipalDrainRow {
  readonly id: string;
  readonly kind: 'human' | 'agent' | 'service';
  readonly active: boolean;
  readonly agent_lifecycle: AgentLifecycle | null;
  readonly claims_blocked: boolean;
}

function isPrincipalClaimsBlockedRow(row: RawPrincipalDrainRow): boolean {
  return (
    row.claims_blocked === true ||
    !row.active ||
    (row.kind === 'agent' && row.agent_lifecycle !== 'ACTIVE')
  );
}

async function fenceAndBlockDrainedWorkersInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  workerPrincipalId: PrincipalId | null,
  affectedStepId: StepId | null,
): Promise<FenceAndBlockDrainedWorkersOutcome> {
  const targetWorkerIds = new Set<PrincipalId>();
  let fencedLeaseCount = 0;

  if (workerPrincipalId !== null) {
    const workerRes = await client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.principal
       WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, workerPrincipalId],
    );
    if (workerRes.rows.length === 0) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        'Worker principal not found or access denied',
        { workerPrincipalId },
      );
    }

    const leaseRes = await client.query<{ readonly id: string }>(
      `UPDATE opc.lease
       SET active = false,
           revoked = true,
           released_at = COALESCE(released_at, clock_timestamp())
       WHERE company_id = $1
         AND active = true
         AND worker_principal_id = $2
       RETURNING id`,
      [targetCompanyId, workerPrincipalId],
    );
    fencedLeaseCount = leaseRes.rows.length;
    targetWorkerIds.add(workerPrincipalId);
  } else {
    const leaseParams: unknown[] =
      affectedStepId !== null ? [targetCompanyId, affectedStepId] : [targetCompanyId];
    const stepFilterSql = affectedStepId !== null ? 'AND step_id = $2' : '';

    const leaseRes = await client.query<{
      readonly id: string;
      readonly worker_principal_id: string;
    }>(
      `UPDATE opc.lease
       SET active = false,
           revoked = true,
           released_at = COALESCE(released_at, clock_timestamp())
       WHERE company_id = $1
         AND active = true
         ${stepFilterSql}
       RETURNING id, worker_principal_id`,
      leaseParams,
    );
    fencedLeaseCount = leaseRes.rows.length;
    for (const row of leaseRes.rows) {
      targetWorkerIds.add(principalId(row.worker_principal_id));
    }

    if (affectedStepId !== null) {
      if (targetWorkerIds.size === 0) {
        const stepWorkersRes = await client.query<{ readonly worker_id: string }>(
          `SELECT DISTINCT p.id AS worker_id
           FROM opc.principal p
           WHERE p.company_id = $1
             AND p.kind <> 'human'
             AND (
               EXISTS (
                 SELECT 1 FROM opc.lease l
                 WHERE l.company_id = $1 AND l.step_id = $2 AND l.worker_principal_id = p.id
               )
               OR EXISTS (
                 SELECT 1 FROM opc.step s
                 WHERE s.company_id = $1 AND s.id = $2 AND s.assigned_principal_id = p.id
               )
             )`,
          [targetCompanyId, affectedStepId],
        );
        for (const row of stepWorkersRes.rows) {
          targetWorkerIds.add(principalId(row.worker_id));
        }
      }
    } else {
      const activeAgentsRes = await client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.principal
         WHERE company_id = $1
           AND kind = 'agent'
           AND active = true`,
        [targetCompanyId],
      );
      for (const row of activeAgentsRes.rows) {
        targetWorkerIds.add(principalId(row.id));
      }
    }
  }

  const workerIdsArray = [...targetWorkerIds].sort();
  if (workerIdsArray.length > 0) {
    // Note: opc.principal CHECK constraint permits agent_lifecycle IN
    // ('CREATED', 'ACTIVE', 'SUSPENDED', 'QUARANTINED', 'RETIRED'). Setting claims_blocked = true
    // alongside agent_lifecycle = 'SUSPENDED' for active agents blocks new claims atomically
    // without violating the schema constraint or mutating QUARANTINED/RETIRED agents.
    await client.query(
      `UPDATE opc.principal
       SET claims_blocked = true,
           agent_lifecycle = CASE
             WHEN kind = 'agent' AND agent_lifecycle = 'ACTIVE' THEN 'SUSPENDED'
             ELSE agent_lifecycle
           END,
           version = version + 1
       WHERE company_id = $1
         AND id = ANY($2::uuid[])`,
      [targetCompanyId, workerIdsArray],
    );
  }

  return {
    fencedLeaseCount,
    blockedWorkerPrincipalIds: workerIdsArray,
  };
}

async function inspectWorkerDrainInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  workerPrincipalId: PrincipalId | null,
  affectedStepId: StepId | null,
  companyStopped: boolean,
  nowIso: string,
  fencedLeaseCount = 0,
  drainedWorkerIds: readonly PrincipalId[] = [],
): Promise<WorkerDrainTelemetry> {
  let inspectedWorkers: RawPrincipalDrainRow[] = [];

  if (workerPrincipalId !== null) {
    const workerRes = await client.query<RawPrincipalDrainRow>(
      `SELECT id, kind, active, agent_lifecycle, claims_blocked
       FROM opc.principal
       WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, workerPrincipalId],
    );
    const workerRow = workerRes.rows[0];
    if (workerRow === undefined) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        'Worker principal not found or access denied',
        { workerPrincipalId },
      );
    }
    inspectedWorkers = [workerRow];
  } else if (affectedStepId !== null) {
    const stepWorkersRes = await client.query<RawPrincipalDrainRow>(
      `SELECT DISTINCT p.id, p.kind, p.active, p.agent_lifecycle, p.claims_blocked
       FROM opc.principal p
       WHERE p.company_id = $1
         AND (
           p.id = ANY($3::uuid[])
           OR EXISTS (
             SELECT 1 FROM opc.lease l
             WHERE l.company_id = $1 AND l.step_id = $2 AND l.worker_principal_id = p.id
           )
           OR EXISTS (
             SELECT 1 FROM opc.step s
             WHERE s.company_id = $1 AND s.id = $2 AND s.assigned_principal_id = p.id
           )
         )
       ORDER BY p.id ASC`,
      [targetCompanyId, affectedStepId, drainedWorkerIds],
    );
    inspectedWorkers = stepWorkersRes.rows;
  } else {
    const companyWorkersRes = await client.query<RawPrincipalDrainRow>(
      `SELECT DISTINCT p.id, p.kind, p.active, p.agent_lifecycle, p.claims_blocked
       FROM opc.principal p
       WHERE p.company_id = $1
         AND (
           p.id = ANY($2::uuid[])
           OR p.kind = 'agent'
           OR EXISTS (
             SELECT 1 FROM opc.lease l
             WHERE l.company_id = $1 AND l.worker_principal_id = p.id
           )
         )
       ORDER BY p.id ASC`,
      [targetCompanyId, drainedWorkerIds],
    );
    inspectedWorkers = companyWorkersRes.rows;
  }

  const blockedWorkerPrincipalIds = inspectedWorkers
    .filter((row) => isPrincipalClaimsBlockedRow(row))
    .map((row) => principalId(row.id))
    .sort();

  const newClaimsBlocked =
    companyStopped ||
    (inspectedWorkers.length > 0 &&
      inspectedWorkers.every((row) => isPrincipalClaimsBlockedRow(row)));

  const leaseParams: unknown[] = [targetCompanyId, nowIso];
  const leaseFilters: string[] = [];
  if (workerPrincipalId !== null) {
    leaseParams.push(workerPrincipalId);
    leaseFilters.push(`worker_principal_id = $${leaseParams.length}`);
  } else if (affectedStepId !== null) {
    leaseParams.push(affectedStepId);
    leaseFilters.push(`step_id = $${leaseParams.length}`);
  }
  const leaseExtraWhere = leaseFilters.length > 0 ? `AND ${leaseFilters.join(' AND ')}` : '';

  const leaseRes = await client.query<{
    readonly active_inflight: string;
    readonly drained: string;
  }>(
    `SELECT
       COUNT(*) FILTER (
         WHERE active = true AND revoked = false AND expires_at > $2::timestamptz
       )::text AS active_inflight,
       COUNT(*) FILTER (
         WHERE active = false OR revoked = true OR expires_at <= $2::timestamptz
       )::text AS drained
     FROM opc.lease
     WHERE company_id = $1 ${leaseExtraWhere}`,
    leaseParams,
  );

  const runParams: unknown[] = [targetCompanyId, nowIso];
  const runFilters: string[] = [];
  if (workerPrincipalId !== null) {
    runParams.push(workerPrincipalId);
    runFilters.push(`r.worker_principal_id = $${runParams.length}`);
  } else if (affectedStepId !== null) {
    runParams.push(affectedStepId);
    runFilters.push(`r.step_id = $${runParams.length}`);
  }
  const runExtraWhere = runFilters.length > 0 ? `AND ${runFilters.join(' AND ')}` : '';

  const runRes = await client.query<{
    readonly active_inflight: string;
    readonly drained: string;
  }>(
    `SELECT
       COUNT(*) FILTER (
         WHERE r.status IN ('CREATED', 'ADMITTED', 'RUNNING', 'CHECKPOINTED', 'CANCELLING')
           AND NOT EXISTS (
             SELECT 1
             FROM opc.step s
             WHERE s.company_id = r.company_id
               AND s.id = r.step_id
               AND s.status IN ('VERIFYING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST')
           )
           AND NOT EXISTS (
             SELECT 1
             FROM opc.lease l
             WHERE l.company_id = r.company_id
               AND l.run_id = r.id
               AND (l.active = false OR l.revoked = true OR l.expires_at <= $2::timestamptz)
           )
       )::text AS active_inflight,
       COUNT(*) FILTER (
         WHERE r.status IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST', 'WAITING')
           OR EXISTS (
             SELECT 1
             FROM opc.step s
             WHERE s.company_id = r.company_id
               AND s.id = r.step_id
               AND s.status IN ('VERIFYING', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST')
           )
           OR EXISTS (
             SELECT 1
             FROM opc.lease l
             WHERE l.company_id = r.company_id
               AND l.run_id = r.id
               AND (l.active = false OR l.revoked = true OR l.expires_at <= $2::timestamptz)
           )
       )::text AS drained
     FROM opc.run r
     WHERE r.company_id = $1 ${runExtraWhere}`,
    runParams,
  );

  const activeInFlightLeaseCount = Number.parseInt(leaseRes.rows[0]?.active_inflight ?? '0', 10);
  const drainedLeaseCount = Number.parseInt(leaseRes.rows[0]?.drained ?? '0', 10);
  const activeInFlightRunCount = Number.parseInt(runRes.rows[0]?.active_inflight ?? '0', 10);
  const drainedRunCount = Number.parseInt(runRes.rows[0]?.drained ?? '0', 10);
  const activeInFlightCount = activeInFlightLeaseCount + activeInFlightRunCount;

  return {
    workerPrincipalId,
    drainedLeaseCount,
    activeInFlightLeaseCount,
    drainedRunCount,
    activeInFlightRunCount,
    activeInFlightCount,
    cleanDrain: activeInFlightCount === 0,
    newClaimsBlocked,
    fencedLeaseCount,
    blockedWorkerPrincipalIds,
  };
}

interface McpDbAuthorizationOutcome {
  readonly authorized: boolean;
  readonly principalId: PrincipalId;
  readonly activePermissions: readonly string[];
  readonly reason: string | null;
}

async function verifyMcpDbAuthorizationInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalId: PrincipalId,
  nowIso: string,
): Promise<McpDbAuthorizationOutcome> {
  const principalRes = await client.query<RawPrincipalDrainRow>(
    `SELECT id, kind, active, agent_lifecycle, claims_blocked
     FROM opc.principal
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, targetPrincipalId],
  );
  const row = principalRes.rows[0];
  if (row === undefined) {
    return {
      authorized: false,
      principalId: targetPrincipalId,
      activePermissions: [],
      reason: 'mcp_principal_not_found',
    };
  }
  if (!row.active || row.claims_blocked) {
    return {
      authorized: false,
      principalId: targetPrincipalId,
      activePermissions: [],
      reason: 'mcp_principal_inactive_or_claims_blocked',
    };
  }
  if (row.kind === 'agent' && row.agent_lifecycle !== 'ACTIVE') {
    return {
      authorized: false,
      principalId: targetPrincipalId,
      activePermissions: [],
      reason: `mcp_agent_lifecycle_not_active:${String(row.agent_lifecycle)}`,
    };
  }

  const grantRes = await client.query<{ readonly permission: string }>(
    `SELECT DISTINCT permission
     FROM opc.grant_record
     WHERE company_id = $1
       AND principal_id = $2
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > $3::timestamptz)
     ORDER BY permission ASC`,
    [targetCompanyId, targetPrincipalId, nowIso],
  );
  const activePermissions = grantRes.rows.map((r) => r.permission);
  const permSet = new Set(activePermissions);

  const hasRequiredGrant =
    row.kind === 'agent'
      ? permSet.has('action.commit')
      : row.kind === 'service'
        ? permSet.has('action.commit') ||
          permSet.has('capability.publish') ||
          permSet.has('action.reconcile')
        : permSet.has('capability.publish') || permSet.has('action.reconcile');

  if (!hasRequiredGrant) {
    return {
      authorized: false,
      principalId: targetPrincipalId,
      activePermissions,
      reason: 'mcp_missing_active_unrevoked_grant',
    };
  }

  return {
    authorized: true,
    principalId: targetPrincipalId,
    activePermissions,
    reason: null,
  };
}

/**
 * Executes a live PG16 provider, 429 rate-limit, quota exhaustion, MCP disconnect, or worker drain
 * continuity drill (`PublishCapability` when active; `ReconcileFact` fallback when stopped — `human | service` ONLY).
 * Authorizes, deduplicates against `opc.command_receipt`, and atomically claims `opc.continuity_probe_claim`
 * BEFORE executing ANY external gateway/MCP I/O, verifies plan-bound failover / checkpoint fencing /
 * MCP new-generation schema rediscovery + DB grants + untouched UNKNOWN attempts / worker claim blocking,
 * and atomically enforces `opc.company_guard.stopped = true` + active lease fencing whenever escalating to `SAFE_STOP`.
 */
export async function executeProviderContinuityDrill(
  bus: CommandBus,
  input: ExecuteProviderContinuityDrillInput,
  runtimeDeps?: ContinuityDrillRuntimeDeps | undefined,
): Promise<CommandExecutionResult<ExecuteProviderContinuityDrillResult>> {
  const validCompanyId = companyId(input.companyId);
  const validActorPrincipalId = principalId(input.actorPrincipalId);
  const normalizedIdempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  const requestedDrillId = input.drillId !== undefined ? continuityDrillId(input.drillId) : null;
  const validPlanId = continuityPlanId(input.planId);
  const drillKind = assertValidEnum<ContinuityDrillKind>(
    input.drillKind,
    CONTINUITY_DRILL_KIND_SET,
    'drillKind',
  );
  const failureCause = assertValidEnum<ContinuityFailureCause>(
    input.failureCause,
    CONTINUITY_FAILURE_CAUSE_SET,
    'failureCause',
  );
  const requestedFailoverMode = assertValidEnum<FailoverMode>(
    input.requestedFailoverMode,
    FAILOVER_MODE_SET,
    'requestedFailoverMode',
  );

  if (typeof input.accountSwitchAttempted !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'accountSwitchAttempted must be a boolean');
  }
  const accountSwitchAttempted = input.accountSwitchAttempted;

  if (
    input.capabilityEscalationAttempted !== undefined &&
    typeof input.capabilityEscalationAttempted !== 'boolean'
  ) {
    throw new OpcError('VALIDATION_ERROR', 'capabilityEscalationAttempted must be a boolean');
  }
  const capabilityEscalationAttempted = input.capabilityEscalationAttempted ?? false;

  if (
    input.retryUnknownAttempted !== undefined &&
    typeof input.retryUnknownAttempted !== 'boolean'
  ) {
    throw new OpcError('VALIDATION_ERROR', 'retryUnknownAttempted must be a boolean');
  }
  const retryUnknownAttempted = input.retryUnknownAttempted ?? false;

  const simulatedUnknownActionCount =
    input.simulatedUnknownActionCount !== undefined
      ? assertNonNegativeSafeInt(input.simulatedUnknownActionCount, 'simulatedUnknownActionCount')
      : undefined;

  const sourceCounters = normalizeCheckpointCountersInput(input.sourceCounters, 'sourceCounters');
  const targetCounters = normalizeCheckpointCountersInput(input.targetCounters, 'targetCounters');
  const sourceLeaseRef = assertNonEmptyText(input.sourceLeaseRef, 'sourceLeaseRef');
  const sourceManifestRef = assertNonEmptyText(input.sourceManifestRef, 'sourceManifestRef');
  if (typeof input.targetLeaseRef !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'targetLeaseRef must be a string');
  }
  if (typeof input.targetManifestRef !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'targetManifestRef must be a string');
  }

  const nativeResumeContext = normalizeNativeResumeContextInput(input.nativeResumeContext);
  const mcpContext = normalizeMcpContextInput(input.mcpContext);
  const backoffMs =
    input.backoffMs !== undefined
      ? assertNonNegativeSafeInt(input.backoffMs, 'backoffMs')
      : undefined;
  const fairAgingCandidates = normalizeFairAgingCandidatesInput(input.fairAgingCandidates);
  const targetWorkerPrincipalId =
    input.workerPrincipalId !== undefined ? principalId(input.workerPrincipalId) : null;
  const drainedWorkerPrincipalId =
    input.drainedWorkerPrincipalId !== undefined
      ? principalId(input.drainedWorkerPrincipalId)
      : null;

  if (
    targetWorkerPrincipalId !== null &&
    drainedWorkerPrincipalId !== null &&
    targetWorkerPrincipalId !== drainedWorkerPrincipalId
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'drainedWorkerPrincipalId must match workerPrincipalId when both are provided',
      {
        workerPrincipalId: targetWorkerPrincipalId,
        drainedWorkerPrincipalId,
      },
    );
  }
  const effectiveWorkerPrincipalId = drainedWorkerPrincipalId ?? targetWorkerPrincipalId;

  const checkpointId =
    input.checkpointId !== undefined
      ? assertUuidString(input.checkpointId, 'checkpointId').toLowerCase()
      : null;
  const affectedStepId =
    input.affectedStepId !== undefined ? stepId(input.affectedStepId) : null;
  const affectedRunId = input.affectedRunId !== undefined ? runId(input.affectedRunId) : null;
  const unknownAttemptId =
    input.unknownAttemptId !== undefined
      ? assertUuidString(input.unknownAttemptId, 'unknownAttemptId').toLowerCase()
      : null;
  const previousMcpGeneration =
    input.previousMcpGeneration !== undefined
      ? assertNonNegativeSafeInt(input.previousMcpGeneration, 'previousMcpGeneration')
      : undefined;
  const currentMcpGeneration =
    input.currentMcpGeneration !== undefined
      ? assertNonNegativeSafeInt(input.currentMcpGeneration, 'currentMcpGeneration')
      : undefined;

  if (input.drainWorker !== undefined && typeof input.drainWorker !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'drainWorker must be a boolean');
  }
  const drainWorker = input.drainWorker === true;

  if (
    input.applyDegradationTier !== undefined &&
    typeof input.applyDegradationTier !== 'boolean'
  ) {
    throw new OpcError('VALIDATION_ERROR', 'applyDegradationTier must be a boolean');
  }
  const applyDegradationTier = input.applyDegradationTier !== false;

  const busPayload: Record<string, unknown> = {
    action: 'execute_provider_continuity_drill',
    drillId: requestedDrillId,
    planId: validPlanId,
    drillKind,
    failureCause,
    requestedFailoverMode,
    accountSwitchAttempted,
    capabilityEscalationAttempted,
    retryUnknownAttempted,
    simulatedUnknownActionCount: simulatedUnknownActionCount ?? null,
    sourceCounters,
    targetCounters,
    sourceLeaseRef,
    targetLeaseRef: input.targetLeaseRef,
    sourceManifestRef,
    targetManifestRef: input.targetManifestRef,
    nativeResumeContext: nativeResumeContext ?? null,
    mcpContext: mcpContext ?? null,
    backoffMs: backoffMs ?? null,
    fairAgingCandidates: fairAgingCandidates ?? null,
    workerPrincipalId: targetWorkerPrincipalId,
    drainWorker,
    applyDegradationTier,
    ...(checkpointId !== null ? { checkpointId } : {}),
    ...(affectedStepId !== null ? { affectedStepId } : {}),
    ...(affectedRunId !== null ? { affectedRunId } : {}),
    ...(unknownAttemptId !== null ? { unknownAttemptId } : {}),
    ...(drainedWorkerPrincipalId !== null ? { drainedWorkerPrincipalId } : {}),
    ...(previousMcpGeneration !== undefined ? { previousMcpGeneration } : {}),
    ...(currentMcpGeneration !== undefined ? { currentMcpGeneration } : {}),
  };

  const publishRequestHash = computeCommandDigest({
    operation: 'PublishCapability',
    companyId: validCompanyId,
    principalId: validActorPrincipalId,
    payload: busPayload,
  });
  const reconcileRequestHash = computeCommandDigest({
    operation: 'ReconcileFact',
    companyId: validCompanyId,
    principalId: validActorPrincipalId,
    payload: busPayload,
  });

  // B3 F-009: Authorize, deduplicate receipts, and atomically claim opc.continuity_probe_claim
  // in PostgreSQL BEFORE touching ANY external modelGateway / fallbackModelGateway / mcpGateway.
  const pool = resolveBusPool(bus);
  const preflight = await preflightContinuityDrill({
    bus,
    pool,
    companyId: validCompanyId,
    actorPrincipalId: validActorPrincipalId,
    idempotencyKey: normalizedIdempotencyKey,
    planId: validPlanId,
    requestedDrillId,
    drillKind,
    effectiveWorkerPrincipalId,
    checkpointId,
    affectedStepId,
    affectedRunId,
    unknownAttemptId,
    busPayload,
    publishRequestHash,
    reconcileRequestHash,
  });

  if (preflight.kind === 'REPLAY') {
    return preflight.executionResult;
  }

  const preflightSnapshot = preflight.snapshot;
  const expectedPlanVersionForCommit =
    preflight.cachedProbeOutcome !== null
      ? preflight.cachedProbeOutcome.planVersion
      : preflightSnapshot.planVersion;

  try {
    // Execute real external runtime probes OUTSIDE PostgreSQL locks ONLY AFTER preflight authorization & claim.
    // On retry after a post-probe commit failure, reuse persisted probe_outcome_json with ZERO external I/O (B3 F-009).
    let providerProbe: ProviderProbeOutcome | null =
      preflight.cachedProbeOutcome !== null ? preflight.cachedProbeOutcome.providerProbe : null;
    let mcpProbe: McpProbeOutcome | null =
      preflight.cachedProbeOutcome !== null ? preflight.cachedProbeOutcome.mcpProbe : null;

    if (preflight.cachedProbeOutcome === null && failureCause !== 'LEDGER_OR_AUTHZ_FAILURE') {
      if (drillKind === 'PROVIDER_DISCONNECT') {
        const probeBaseId = requestedDrillId ?? `probe-${normalizedIdempotencyKey}`;
        const primaryGateway = runtimeDeps?.primaryModelGateway ?? runtimeDeps?.modelGateway;
        const fallbackGateway = runtimeDeps?.fallbackModelGateway;

        const primaryDeclared = describeModelGatewaySafely(primaryGateway);
        const fallbackDeclared = describeModelGatewaySafely(fallbackGateway);

        const primaryGatewayProvided = primaryGateway !== undefined;
        const fallbackGatewayProvided = fallbackGateway !== undefined;

        const fallbackDistinctFromPrimary =
          fallbackGatewayProvided &&
          (!primaryGatewayProvided ||
            (fallbackGateway !== primaryGateway &&
              primaryDeclared.providerId !== null &&
              fallbackDeclared.providerId !== null &&
              primaryDeclared.providerId.trim().toLowerCase() !==
                fallbackDeclared.providerId.trim().toLowerCase()));

        const preflightMatchedTarget = fallbackGatewayProvided
          ? findMatchingPlanFallbackTarget(
              preflightSnapshot.fallbackTargets,
              fallbackDeclared.providerId,
              fallbackDeclared.modelId,
            )
          : null;
        const fallbackMatchesPlan = preflightMatchedTarget !== null;

        let primaryProbeAttempted = false;
        let primaryProbeFailed = false;
        let primaryProviderId: string | null = primaryDeclared.providerId;
        let primaryModelId: string | null = primaryDeclared.modelId;
        let primaryError: string | null = null;

        let fallbackProbeAttempted = false;
        let fallbackProbeSucceeded = false;
        let fallbackProviderId: string | null = fallbackDeclared.providerId;
        let fallbackModelId: string | null = fallbackDeclared.modelId;
        let fallbackStreamedChunkCount = 0;
        let fallbackResponseLength = 0;
        let fallbackError: string | null = null;

        if (primaryGateway !== undefined) {
          await markContinuityProbeStarted(pool, validCompanyId, normalizedIdempotencyKey);
          const res = await runModelGatewayProbe(
            primaryGateway,
            `${probeBaseId}:primary`,
            'primary',
          );
          primaryProbeAttempted = true;
          primaryProbeFailed = !res.ok;
          primaryProviderId = res.providerId ?? primaryDeclared.providerId;
          primaryModelId = res.modelId ?? primaryDeclared.modelId;
          primaryError = res.error;
        }

        const shouldProbeFallback =
          fallbackGateway !== undefined &&
          fallbackDistinctFromPrimary &&
          fallbackMatchesPlan &&
          (!primaryProbeAttempted || primaryProbeFailed);

        if (shouldProbeFallback) {
          if (!primaryProbeAttempted) {
            await markContinuityProbeStarted(pool, validCompanyId, normalizedIdempotencyKey);
          }
          const res = await runModelGatewayProbe(
            fallbackGateway,
            `${probeBaseId}:fallback`,
            'fallback',
          );
          fallbackProbeAttempted = true;
          fallbackProbeSucceeded = res.ok;
          fallbackProviderId = res.providerId ?? fallbackDeclared.providerId;
          fallbackModelId = res.modelId ?? fallbackDeclared.modelId;
          fallbackStreamedChunkCount = res.streamedChunkCount;
          fallbackResponseLength = res.responseLength;
          fallbackError = res.error;
        } else if (fallbackGateway !== undefined) {
          if (primaryProbeAttempted && !primaryProbeFailed) {
            fallbackError = 'Primary model gateway succeeded; failover was not triggered';
          } else if (!fallbackDistinctFromPrimary) {
            fallbackError = 'Fallback model gateway is not distinct from primary model gateway';
          } else if (!fallbackMatchesPlan) {
            fallbackError =
              'Fallback model gateway does not match any target in provider_continuity_plan.fallback_targets_json';
          }
        }

        providerProbe = {
          primaryGatewayProvided,
          primaryProbeAttempted,
          primaryProbeFailed,
          primaryProviderId,
          primaryModelId,
          primaryError,
          fallbackGatewayProvided,
          fallbackDistinctFromPrimary,
          fallbackMatchesPlan,
          matchedFallbackTargetKey: preflightMatchedTarget?.targetKey ?? null,
          fallbackProbeAttempted,
          fallbackProbeSucceeded,
          fallbackProviderId,
          fallbackModelId,
          fallbackStreamedChunkCount,
          fallbackResponseLength,
          fallbackError,
        };
        if (primaryProbeAttempted || fallbackProbeAttempted) {
          await persistContinuityProbeOutcome(pool, validCompanyId, normalizedIdempotencyKey, {
            providerProbe,
            mcpProbe: null,
            planVersion: preflightSnapshot.planVersion,
          });
        }
      } else if (drillKind === 'MCP_DISCONNECT') {
        if (runtimeDeps?.mcpGateway !== undefined) {
          await markContinuityProbeStarted(pool, validCompanyId, normalizedIdempotencyKey);
          mcpProbe = await runMcpGatewayProbe(runtimeDeps.mcpGateway);
          await persistContinuityProbeOutcome(pool, validCompanyId, normalizedIdempotencyKey, {
            providerProbe: null,
            mcpProbe,
            planVersion: preflightSnapshot.planVersion,
          });
        } else {
          mcpProbe = {
            mcpProbeAttempted: false,
            mcpProbeSucceeded: false,
            mcpListToolsErrored: false,
            discoveredToolCount: 0,
            discoveredToolNames: [],
            liveSessionGeneration: null,
            error: 'mcpGateway runtime dependency not provided',
          };
        }
      }
    }

    const execResult = await executePublishWithStopFallback<ExecuteProviderContinuityDrillResult>({
      bus,
      companyId: validCompanyId,
      actorPrincipalId: validActorPrincipalId,
      idempotencyKey: normalizedIdempotencyKey,
      payload: busPayload,
      targetType: 'continuity_drill_record',
      targetId: requestedDrillId ?? validPlanId,
      reviveResult: reviveDrillExecutionResult,
      resolveAuthContext: async (tx) =>
        await collectContinuityNestedCompanyContext(tx.client, tx.companyId, [
          { table: 'opc.provider_continuity_plan', id: validPlanId },
          { table: 'opc.continuity_drill_record', id: requestedDrillId },
          { table: 'opc.principal', id: effectiveWorkerPrincipalId },
          { table: 'opc.checkpoint', id: checkpointId },
          { table: 'opc.step', id: affectedStepId },
          { table: 'opc.run', id: affectedRunId },
          { table: 'opc.dispatch_attempt', id: unknownAttemptId },
        ]),
      handler: async (tx) => {
        const assignedDrillId = requestedDrillId ?? continuityDrillId(randomUUID());
        if (requestedDrillId !== null) {
          const dupRes = await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.continuity_drill_record WHERE id = $1',
            [assignedDrillId],
          );
          if (dupRes.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'ContinuityDrillRecord ID already exists', {
              drillId: assignedDrillId,
            });
          }
        }

        // 1. Lock provider_continuity_plan FOR UPDATE & revalidate existence, tenant, and preflight version.
        const planRes = await tx.client.query<RawContinuityPlanRow>(
          `SELECT ${CONTINUITY_PLAN_COLUMNS}
           FROM opc.provider_continuity_plan
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validPlanId],
        );
        const planRow = planRes.rows[0];
        if (planRow === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Continuity plan not found or access denied',
          );
        }
        const planBefore = mapContinuityPlanRow(planRow);
        if (planBefore.version !== expectedPlanVersionForCommit) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Continuity plan version changed while continuity drill probes were in flight (expected ${expectedPlanVersionForCommit}, actual ${planBefore.version})`,
            {
              planId: validPlanId,
              expectedVersion: expectedPlanVersionForCommit,
              actualVersion: planBefore.version,
            },
          );
        }

        // 2. Query LIVE unresolved UNKNOWN external effects
        const unknownDispatchRowsRes = await tx.client.query<{
          readonly id: string;
          readonly action_intent_id: string;
          readonly step_id: string;
          readonly run_id: string;
          readonly producer_principal_id: string;
          readonly attempt_no: number;
          readonly status: string;
          readonly version: string | number;
          readonly updated_at: Date | string;
        }>(
          `SELECT id, action_intent_id, step_id, run_id, producer_principal_id,
                  attempt_no, status, version, updated_at
           FROM opc.dispatch_attempt
           WHERE company_id = $1
             AND status = 'UNKNOWN'
           ORDER BY id ASC`,
          [tx.companyId],
        );
        const preservedUnknownDispatchAttemptIds = unknownDispatchRowsRes.rows.map((r) => r.id);
        const unknownDispatchCount = preservedUnknownDispatchAttemptIds.length;

        const unknownTicketRes = await tx.client.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.agent_request_ticket t
           WHERE t.company_id = $1
             AND t.state = 'UNKNOWN'
             AND NOT EXISTS (
               SELECT 1
               FROM opc.dispatch_attempt da
               WHERE da.company_id = t.company_id
                 AND da.ticket_id = t.id
                 AND da.status = 'UNKNOWN'
             )`,
          [tx.companyId],
        );
        const unlinkedUnknownTicketCount = Number.parseInt(unknownTicketRes.rows[0]!.cnt, 10);
        const liveUnknownCount = unknownDispatchCount + unlinkedUnknownTicketCount;
        const effectiveUnknownCount = Math.max(liveUnknownCount, simulatedUnknownActionCount ?? 0);

        // 2b. Pre-verify MCP DB authorization & untouched UNKNOWN dispatch_attempt before domain evaluation
        let mcpDbAuth: McpDbAuthorizationOutcome | null = null;
        let mcpCallerDbAuth: McpDbAuthorizationOutcome | null = null;
        let mcpUnknownAttemptVerified = false;
        let mcpUnknownAttemptIdsVerified: string[] = [];
        let mcpDuplicateRetryDetected = false;
        let mcpUnknownAttemptMutated = false;
        let mcpGenerationVerified = false;
        let mcpEffectivePrevGen: number | null = null;
        let mcpEffectiveCurrGen: number | null = null;
        let mcpGenerationMismatch = false;

        if (drillKind === 'MCP_DISCONNECT' && failureCause !== 'LEDGER_OR_AUTHZ_FAILURE') {
          const targetUnkParams: unknown[] = [tx.companyId];
          const targetUnkClauses: string[] = [];
          if (unknownAttemptId !== null) {
            targetUnkParams.push(unknownAttemptId);
            targetUnkClauses.push(`da.id = $${targetUnkParams.length}`);
            if (affectedStepId !== null) {
              targetUnkParams.push(affectedStepId);
              targetUnkClauses.push(`da.step_id = $${targetUnkParams.length}`);
            }
            if (affectedRunId !== null) {
              targetUnkParams.push(affectedRunId);
              targetUnkClauses.push(`da.run_id = $${targetUnkParams.length}`);
            }
          } else {
            targetUnkClauses.push(`da.status = 'UNKNOWN'`);
            if (affectedStepId !== null) {
              targetUnkParams.push(affectedStepId);
              targetUnkClauses.push(`da.step_id = $${targetUnkParams.length}`);
            }
            if (affectedRunId !== null) {
              targetUnkParams.push(affectedRunId);
              targetUnkClauses.push(`da.run_id = $${targetUnkParams.length}`);
            }
          }

          const targetUnkRes = await tx.client.query<{
            readonly id: string;
            readonly action_intent_id: string;
            readonly step_id: string;
            readonly run_id: string;
            readonly producer_principal_id: string;
            readonly attempt_no: number;
            readonly status: string;
            readonly version: string | number;
            readonly updated_at: Date | string;
            readonly intent_status: string;
            readonly duplicate_retry_count: string;
          }>(
            `SELECT
               da.id,
               da.action_intent_id,
               da.step_id,
               da.run_id,
               da.producer_principal_id,
               da.attempt_no,
               da.status,
               da.version,
               da.updated_at,
               ai.status AS intent_status,
               (
                 SELECT COUNT(*)::text
                 FROM opc.dispatch_attempt da2
                 WHERE da2.company_id = da.company_id
                   AND da2.action_intent_id = da.action_intent_id
                   AND da2.id <> da.id
                   AND da2.attempt_no > da.attempt_no
               ) AS duplicate_retry_count
             FROM opc.dispatch_attempt da
             JOIN opc.action_intent ai
               ON ai.company_id = da.company_id
              AND ai.id = da.action_intent_id
             WHERE da.company_id = $1
               AND ${targetUnkClauses.join(' AND ')}
             ORDER BY da.id ASC`,
            targetUnkParams,
          );

          const preflightById = new Map(
            preflightSnapshot.targetUnknownAttempts.map((a) => [a.attemptId, a]),
          );
          const matchingUnknownRows = targetUnkRes.rows.filter(
            (r) => r.status === 'UNKNOWN' && r.intent_status === 'UNKNOWN',
          );
          mcpUnknownAttemptIdsVerified = matchingUnknownRows.map((r) => r.id);

          for (const row of targetUnkRes.rows) {
            if (Number.parseInt(row.duplicate_retry_count, 10) > 0) {
              mcpDuplicateRetryDetected = true;
            }
            const pre = preflightById.get(row.id);
            if (pre !== undefined && pre.status === 'UNKNOWN') {
              const currVersion = parseSafeIntColumn(row.version, 'dispatch_attempt.version');
              const currUpdatedAt = parseTimestampColumn(
                row.updated_at,
                'dispatch_attempt.updated_at',
              ).iso;
              if (
                row.status !== 'UNKNOWN' ||
                currVersion !== pre.version ||
                currUpdatedAt !== pre.updatedAtIso
              ) {
                mcpUnknownAttemptMutated = true;
              }
            }
          }
          const preflightUnknownCount = preflightSnapshot.targetUnknownAttempts.filter(
            (a) => a.status === 'UNKNOWN',
          ).length;
          if (preflightUnknownCount > 0 && matchingUnknownRows.length < preflightUnknownCount) {
            mcpUnknownAttemptMutated = true;
          }

          mcpUnknownAttemptVerified =
            matchingUnknownRows.length > 0 &&
            !mcpDuplicateRetryDetected &&
            !mcpUnknownAttemptMutated;

          const firstUnknownProducer =
            matchingUnknownRows[0] !== undefined
              ? principalId(matchingUnknownRows[0].producer_principal_id)
              : null;
          const mcpAuthTargetPrincipal =
            effectiveWorkerPrincipalId ?? firstUnknownProducer ?? tx.actor.principalId;

          mcpDbAuth = await verifyMcpDbAuthorizationInTx(
            tx.client,
            tx.companyId,
            mcpAuthTargetPrincipal,
            tx.nowIso,
          );
          mcpCallerDbAuth =
            mcpAuthTargetPrincipal === tx.actor.principalId
              ? mcpDbAuth
              : await verifyMcpDbAuthorizationInTx(
                  tx.client,
                  tx.companyId,
                  tx.actor.principalId,
                  tx.nowIso,
                );

          const prevFromInput = previousMcpGeneration;
          const currFromInput = currentMcpGeneration;
          const prevFromContext = mcpContext?.sourceGeneration;
          const currFromContext = mcpContext?.targetGeneration;
          const liveGen = mcpProbe?.liveSessionGeneration ?? null;

          if (
            prevFromInput !== undefined &&
            prevFromContext !== undefined &&
            prevFromInput !== prevFromContext
          ) {
            mcpGenerationMismatch = true;
          }
          if (
            currFromInput !== undefined &&
            currFromContext !== undefined &&
            currFromInput !== currFromContext
          ) {
            mcpGenerationMismatch = true;
          }

          const resolvedPrev = prevFromInput ?? prevFromContext ?? null;
          const resolvedDeclaredCurr = currFromInput ?? currFromContext ?? null;
          const resolvedCurr =
            liveGen !== null ? liveGen : resolvedDeclaredCurr;

          if (
            liveGen !== null &&
            resolvedDeclaredCurr !== null &&
            liveGen !== resolvedDeclaredCurr
          ) {
            mcpGenerationMismatch = true;
          }

          mcpEffectivePrevGen = resolvedPrev;
          mcpEffectiveCurrGen = resolvedCurr;
          mcpGenerationVerified =
            !mcpGenerationMismatch &&
            resolvedPrev !== null &&
            resolvedCurr !== null &&
            resolvedCurr > resolvedPrev;
        }

        // 3. Query LIVE quota state & evaluate fair-aging admission when applicable
        const quotaOverview = await getQuotaOverviewInTx(tx);
        const liveOccupiedSlots = quotaOverview.occupiedSlots;
        const headcountOverLimit = quotaOverview.headcountOverLimit;
        let fairAging: FairAgingAdmissionResult | null = null;
        let slotReservePreserved = true;

        if (drillKind === 'QUOTA_EXHAUSTION' || fairAgingCandidates !== undefined) {
          let candidatesToEvaluate: readonly FairAgingCandidate[];
          if (fairAgingCandidates !== undefined) {
            candidatesToEvaluate = fairAgingCandidates;
          } else {
            const queuedRes = await tx.client.query<{
              readonly id: string;
              readonly priority: number;
              readonly queued_at: Date | string;
              readonly request_kind: string;
            }>(
              `SELECT id, priority, queued_at, request_kind
               FROM opc.agent_request_ticket
               WHERE company_id = $1
                 AND state = 'QUEUED'
                 AND expires_at > $2::timestamptz
               ORDER BY queue_seq ASC`,
              [tx.companyId, tx.nowIso],
            );
            candidatesToEvaluate = queuedRes.rows.map((row) => {
              const queuedMs = parseTimestampColumn(
                row.queued_at,
                'agent_request_ticket.queued_at',
              ).ms;
              const waitSec = Math.max(0, Math.floor((tx.nowMs - queuedMs) / 1000));
              return {
                requestId: row.id,
                priority: row.priority,
                waitSec,
                isEmergency: row.request_kind.toUpperCase().includes('EMERGENCY'),
              };
            });
          }

          if (headcountOverLimit) {
            fairAging = evaluateFairAgingAdmission({
              maxRequests: 0,
              occupiedSlots: liveOccupiedSlots,
              emergencyReserve: 0,
              agingThresholdSec: planBefore.agingThresholdSeconds,
              candidates: candidatesToEvaluate,
            });
            slotReservePreserved =
              fairAging.overLimitFreeze &&
              fairAging.admittedIds.length === 0 &&
              fairAging.projectedOccupiedSlots === liveOccupiedSlots;
          } else {
            const effectiveEmergencyReserve = Math.min(
              planBefore.emergencyReserveSlots,
              quotaOverview.maxRequests,
            );
            fairAging = evaluateFairAgingAdmission({
              maxRequests: quotaOverview.maxRequests,
              occupiedSlots: liveOccupiedSlots,
              emergencyReserve: effectiveEmergencyReserve,
              agingThresholdSec: planBefore.agingThresholdSeconds,
              candidates: candidatesToEvaluate,
            });

            const candidateById = new Map(candidatesToEvaluate.map((c) => [c.requestId, c]));
            let admittedEmergencyCount = 0;
            let admittedNonEmergencyCount = 0;
            for (const reqId of fairAging.admittedIds) {
              const cand = candidateById.get(reqId);
              if (cand?.isEmergency === true) {
                admittedEmergencyCount += 1;
              } else {
                admittedNonEmergencyCount += 1;
              }
            }

            const initialAvailableReserve = Math.min(
              effectiveEmergencyReserve,
              Math.max(0, quotaOverview.maxRequests - liveOccupiedSlots),
            );
            const minRequiredPreservedReserve = Math.max(
              0,
              initialAvailableReserve - admittedEmergencyCount,
            );
            const nonEmergencyRespectedReserve =
              admittedNonEmergencyCount === 0 ||
              liveOccupiedSlots + admittedNonEmergencyCount <=
                quotaOverview.maxRequests - effectiveEmergencyReserve;
            const freezeRespected =
              liveOccupiedSlots < quotaOverview.maxRequests ||
              (fairAging.overLimitFreeze && fairAging.admittedIds.length === 0);

            slotReservePreserved =
              fairAging.projectedOccupiedSlots <=
                Math.max(quotaOverview.maxRequests, liveOccupiedSlots) &&
              fairAging.projectedOccupiedSlots >= liveOccupiedSlots &&
              fairAging.preservedEmergencyReserve >= minRequiredPreservedReserve &&
              nonEmergencyRespectedReserve &&
              freezeRespected;
          }
        }

        const quotaCapsPreserved = !headcountOverLimit && slotReservePreserved;

        // 4. Query LIVE usage_entry billing reconciliation (exact BigInt)
        const billing = await reconcilePrimaryBillingMicroUsdInTx(
          tx.client,
          tx.companyId,
          planBefore,
        );

        // 5. Evaluate pure domain switch & backoff checks before any active lease fencing
        const effectiveMcpContextForDomain: McpFailoverContext | undefined =
          mcpContext ??
          (drillKind === 'MCP_DISCONNECT' &&
          mcpEffectivePrevGen !== null &&
          mcpEffectiveCurrGen !== null
            ? {
                sourceGeneration: mcpEffectivePrevGen,
                targetGeneration: mcpEffectiveCurrGen,
                reauthenticated:
                  (mcpDbAuth?.authorized ?? false) && (mcpCallerDbAuth?.authorized ?? false),
                schemaRediscovered:
                  (mcpProbe?.mcpProbeSucceeded ?? false) &&
                  (mcpProbe?.discoveredToolCount ?? 0) > 0,
                schemaDigestChanged: false,
                schemaApprovedIfChanged: true,
                replayedIrreversibleAction: mcpDuplicateRetryDetected || retryUnknownAttempted,
              }
            : undefined);

        const switchDecision = evaluateProviderContinuitySwitch({
          drillKind,
          failureCause,
          currentTier: planBefore.degradationTier,
          requestedFailoverMode,
          accountSwitchAttempted,
          capabilityEscalationAttempted,
          unresolvedUnknownActionCount: effectiveUnknownCount,
          retryUnknownAttempted,
          sourceCounters,
          targetCounters,
          sourceLeaseRef,
          targetLeaseRef: input.targetLeaseRef,
          sourceManifestRef,
          targetManifestRef: input.targetManifestRef,
          ...(nativeResumeContext !== undefined ? { nativeResumeContext } : {}),
          ...(effectiveMcpContextForDomain !== undefined
            ? { mcpContext: effectiveMcpContextForDomain }
            : {}),
        });

        const backoffExceeded =
          (drillKind === 'RATE_LIMIT_429' || failureCause === 'RATE_LIMIT_429') &&
          backoffMs !== undefined &&
          backoffMs > planBefore.max429BackoffMs;

        // 6. Inspect (and atomically fence leases + block new claims when drainWorker=true) LIVE worker state
        let workerDrain: WorkerDrainTelemetry | null = null;
        let workerDrainOk = true;
        const workerDrainReasons: string[] = [];
        if (drillKind === 'WORKER_DRAIN' || effectiveWorkerPrincipalId !== null) {
          let fencedLeaseCount = 0;
          let drainedWorkerIds: readonly PrincipalId[] = [];
          if (
            drillKind === 'WORKER_DRAIN' &&
            drainWorker &&
            switchDecision.allowed &&
            !backoffExceeded &&
            quotaCapsPreserved
          ) {
            const drainAction = await fenceAndBlockDrainedWorkersInTx(
              tx.client,
              tx.companyId,
              effectiveWorkerPrincipalId,
              affectedStepId,
            );
            fencedLeaseCount = drainAction.fencedLeaseCount;
            drainedWorkerIds = drainAction.blockedWorkerPrincipalIds;
          }
          workerDrain = await inspectWorkerDrainInTx(
            tx.client,
            tx.companyId,
            effectiveWorkerPrincipalId,
            affectedStepId,
            tx.guard.stopped,
            tx.nowIso,
            fencedLeaseCount,
            drainedWorkerIds,
          );
          if (drillKind === 'WORKER_DRAIN') {
            if (!workerDrain.cleanDrain) {
              workerDrainOk = false;
              workerDrainReasons.push('worker_drain_incomplete_active_inflight_work');
            }
            if (!workerDrain.newClaimsBlocked) {
              workerDrainOk = false;
              workerDrainReasons.push('worker_drain_new_claims_not_blocked');
            }
          }
        }

        // 7. Verify real external runtime probes & PG16 checkpoint/UNKNOWN/grant evidence (fail closed)
        let runtimeProbeOk = true;
        const runtimeProbeReasons: string[] = [];
        let runtimeProbeEvidence: Readonly<Record<string, unknown>> | null = null;

        if (failureCause !== 'LEDGER_OR_AUTHZ_FAILURE') {
          if (drillKind === 'PROVIDER_DISCONNECT' && providerProbe !== null) {
            const hasExplicitCheckpointSelector =
              checkpointId !== null || affectedStepId !== null || affectedRunId !== null;
            let verifiedCheckpointId: string | null = null;
            let verifiedCheckpointStepId: string | null = null;
            let verifiedCheckpointRunId: string | null = null;
            let verifiedCheckpointLeaseId: string | null = null;
            let checkpointLeaseFenced = false;
            let checkpointEvidenceVerified = false;

            if (hasExplicitCheckpointSelector) {
              const cpParams: unknown[] = [tx.companyId];
              const cpClauses: string[] = [];
              if (checkpointId !== null) {
                cpParams.push(checkpointId);
                cpClauses.push(`id = $${cpParams.length}`);
              }
              if (affectedStepId !== null) {
                cpParams.push(affectedStepId);
                cpClauses.push(`step_id = $${cpParams.length}`);
              }
              if (affectedRunId !== null) {
                cpParams.push(affectedRunId);
                cpClauses.push(`run_id = $${cpParams.length}`);
              }

              const cpRes = await tx.client.query<{
                readonly id: string;
                readonly step_id: string;
                readonly run_id: string;
                readonly lease_id: string;
              }>(
                `SELECT id, step_id, run_id, lease_id
                 FROM opc.checkpoint
                 WHERE company_id = $1
                   AND ${cpClauses.join(' AND ')}
                 ORDER BY created_at DESC, seq_no DESC
                 LIMIT 1`,
                cpParams,
              );
              const cpRow = cpRes.rows[0];
              if (cpRow !== undefined) {
                verifiedCheckpointId = cpRow.id;
                verifiedCheckpointStepId = cpRow.step_id;
                verifiedCheckpointRunId = cpRow.run_id;
                verifiedCheckpointLeaseId = cpRow.lease_id;

                const stepLeasesRes = await tx.client.query<{
                  readonly id: string;
                  readonly epoch: string | number;
                  readonly active: boolean;
                  readonly revoked: boolean;
                  readonly stop_epoch: string | number;
                  readonly recovery_epoch: string | number;
                  readonly expires_at: Date | string;
                }>(
                  `SELECT id, epoch, active, revoked, stop_epoch, recovery_epoch, expires_at
                   FROM opc.lease
                   WHERE company_id = $1
                     AND step_id = $2`,
                  [tx.companyId, cpRow.step_id],
                );

                const cpLeaseRow = stepLeasesRes.rows.find((l) => l.id === cpRow.lease_id);
                const cpLeaseEpoch =
                  cpLeaseRow !== undefined
                    ? parseSafeIntColumn(cpLeaseRow.epoch, 'lease.epoch')
                    : Number.MAX_SAFE_INTEGER;

                const unfencedPriorLeases = stepLeasesRes.rows.filter((l) => {
                  const lEpoch = parseSafeIntColumn(l.epoch, 'lease.epoch');
                  if (l.id !== cpRow.lease_id && lEpoch > cpLeaseEpoch) {
                    return false;
                  }
                  if (!l.active || l.revoked) {
                    return false;
                  }
                  const lStopEpoch = parseSafeIntColumn(l.stop_epoch, 'lease.stop_epoch');
                  const lRecoveryEpoch = parseSafeIntColumn(
                    l.recovery_epoch,
                    'lease.recovery_epoch',
                  );
                  if (
                    lStopEpoch < tx.guard.stopEpoch ||
                    lRecoveryEpoch < tx.guard.recoveryEpoch
                  ) {
                    return false;
                  }
                  const lExpiresMs = parseTimestampColumn(l.expires_at, 'lease.expires_at').ms;
                  if (lExpiresMs <= tx.nowMs) {
                    return false;
                  }
                  return true;
                });

                checkpointLeaseFenced = cpLeaseRow !== undefined && unfencedPriorLeases.length === 0;
                checkpointEvidenceVerified = checkpointLeaseFenced;
              }
            }

            const planMatchedFallback = providerProbe.fallbackGatewayProvided
              ? findMatchingPlanFallbackTarget(
                  planBefore.fallbackTargets,
                  providerProbe.fallbackProviderId,
                  providerProbe.fallbackModelId,
                )
              : null;
            const fallbackMatchesPlan = planMatchedFallback !== null;
            const liveFailoverVerified =
              providerProbe.fallbackGatewayProvided &&
              providerProbe.fallbackDistinctFromPrimary &&
              fallbackMatchesPlan &&
              (!providerProbe.primaryProbeAttempted || providerProbe.primaryProbeFailed) &&
              providerProbe.fallbackProbeAttempted &&
              providerProbe.fallbackProbeSucceeded;

            if (hasExplicitCheckpointSelector) {
              if (!checkpointEvidenceVerified) {
                runtimeProbeOk = false;
                if (verifiedCheckpointId === null) {
                  runtimeProbeReasons.push('provider_checkpoint_not_found');
                } else if (!checkpointLeaseFenced) {
                  runtimeProbeReasons.push('provider_checkpoint_prior_lease_not_fenced');
                }
              }
            } else if (!liveFailoverVerified) {
              runtimeProbeOk = false;
              if (!providerProbe.fallbackGatewayProvided) {
                runtimeProbeReasons.push(
                  'provider_disconnect_unverified_no_fallback_probe_or_checkpoint',
                );
              } else {
                if (providerProbe.primaryProbeAttempted && !providerProbe.primaryProbeFailed) {
                  runtimeProbeReasons.push('provider_primary_did_not_fail');
                }
                if (!providerProbe.fallbackDistinctFromPrimary) {
                  runtimeProbeReasons.push('provider_fallback_not_distinct_from_primary');
                }
                if (!fallbackMatchesPlan) {
                  runtimeProbeReasons.push('provider_fallback_not_in_plan');
                }
                if (providerProbe.fallbackProbeAttempted && !providerProbe.fallbackProbeSucceeded) {
                  runtimeProbeReasons.push('provider_fallback_probe_failed');
                }
                if (runtimeProbeReasons.length === 0) {
                  runtimeProbeReasons.push('provider_fallback_probe_failed');
                }
              }
            }

            runtimeProbeEvidence = {
              drillKind: 'PROVIDER_DISCONNECT',
              verified: runtimeProbeOk,
              liveFailoverVerified,
              primaryGatewayProvided: providerProbe.primaryGatewayProvided,
              primaryProbeAttempted: providerProbe.primaryProbeAttempted,
              primaryProbeFailed: providerProbe.primaryProbeFailed,
              primaryProviderId: providerProbe.primaryProviderId,
              primaryModelId: providerProbe.primaryModelId,
              primaryError: providerProbe.primaryError,
              fallbackGatewayProvided: providerProbe.fallbackGatewayProvided,
              fallbackDistinctFromPrimary: providerProbe.fallbackDistinctFromPrimary,
              fallbackMatchesPlan,
              matchedFallbackTargetKey: planMatchedFallback?.targetKey ?? null,
              fallbackProbeAttempted: providerProbe.fallbackProbeAttempted,
              fallbackProbeSucceeded: providerProbe.fallbackProbeSucceeded,
              fallbackProviderId: providerProbe.fallbackProviderId,
              fallbackModelId: providerProbe.fallbackModelId,
              fallbackStreamedChunkCount: providerProbe.fallbackStreamedChunkCount,
              fallbackResponseLength: providerProbe.fallbackResponseLength,
              fallbackError: providerProbe.fallbackError,
              checkpointEvidenceVerified,
              checkpointId: verifiedCheckpointId,
              checkpointStepId: verifiedCheckpointStepId,
              checkpointRunId: verifiedCheckpointRunId,
              checkpointLeaseId: verifiedCheckpointLeaseId,
              checkpointLeaseFenced,
            };
          } else if (drillKind === 'MCP_DISCONNECT' && mcpProbe !== null) {
            if (!mcpProbe.mcpProbeAttempted) {
              runtimeProbeOk = false;
              runtimeProbeReasons.push('mcp_reconnect_probe_missing');
            } else if (!mcpProbe.mcpProbeSucceeded) {
              runtimeProbeOk = false;
              if (mcpProbe.mcpListToolsErrored) {
                runtimeProbeReasons.push('mcp_reconnect_probe_failed');
              } else {
                runtimeProbeReasons.push('mcp_schema_rediscovery_empty_tools');
              }
            }

            if (!mcpGenerationVerified) {
              runtimeProbeOk = false;
              runtimeProbeReasons.push(
                mcpGenerationMismatch ? 'mcp_generation_mismatch' : 'mcp_generation_not_incremented',
              );
            }

            const dbAuthVerified =
              (mcpDbAuth?.authorized ?? false) && (mcpCallerDbAuth?.authorized ?? false);
            if (!dbAuthVerified) {
              runtimeProbeOk = false;
              runtimeProbeReasons.push('mcp_db_reauthorization_unverified');
            }

            if (!mcpUnknownAttemptVerified) {
              runtimeProbeOk = false;
              if (mcpDuplicateRetryDetected) {
                runtimeProbeReasons.push('mcp_duplicate_retry_detected');
              } else if (mcpUnknownAttemptMutated) {
                runtimeProbeReasons.push('mcp_unknown_dispatch_attempt_mutated');
              } else {
                runtimeProbeReasons.push('mcp_unknown_dispatch_attempt_not_found');
              }
            }

            runtimeProbeEvidence = {
              drillKind: 'MCP_DISCONNECT',
              verified: runtimeProbeOk,
              mcpProbeAttempted: mcpProbe.mcpProbeAttempted,
              mcpProbeSucceeded: mcpProbe.mcpProbeSucceeded,
              discoveredToolCount: mcpProbe.discoveredToolCount,
              discoveredToolNames: mcpProbe.discoveredToolNames,
              liveSessionGeneration: mcpProbe.liveSessionGeneration,
              previousMcpGeneration: mcpEffectivePrevGen,
              currentMcpGeneration: mcpEffectiveCurrGen,
              mcpGenerationVerified,
              dbAuthVerified,
              dbAuthorizedPrincipalId: mcpDbAuth?.principalId ?? null,
              dbActivePermissions: mcpDbAuth?.activePermissions ?? [],
              dbAuthReason: mcpDbAuth?.reason ?? mcpCallerDbAuth?.reason ?? null,
              mcpUnknownAttemptVerified,
              mcpDuplicateRetryDetected,
              mcpUnknownAttemptMutated,
              mcpError: mcpProbe.error,
              preservedUnknownDispatchAttemptIds:
                mcpUnknownAttemptIdsVerified.length > 0
                  ? mcpUnknownAttemptIdsVerified
                  : preservedUnknownDispatchAttemptIds,
            };
          }
        }

        const duplicateSendsPrevented =
          switchDecision.unknownActionsPreserved &&
          !(effectiveMcpContextForDomain?.replayedIrreversibleAction ?? false) &&
          !mcpDuplicateRetryDetected;

        const combinedReasons: string[] = [...switchDecision.reasons];
        if (backoffExceeded) {
          combinedReasons.push('rate_limit_429_backoff_exceeded');
        }
        if (headcountOverLimit) {
          combinedReasons.push('agent_headcount_exceeds_max_agents');
        }
        if (!slotReservePreserved) {
          combinedReasons.push('quota_cap_or_emergency_reserve_violated');
        }
        for (const drainReason of workerDrainReasons) {
          combinedReasons.push(drainReason);
        }
        for (const probeReason of runtimeProbeReasons) {
          if (!combinedReasons.includes(probeReason)) {
            combinedReasons.push(probeReason);
          }
        }

        const blocked =
          !switchDecision.allowed ||
          backoffExceeded ||
          !quotaCapsPreserved ||
          !workerDrainOk ||
          !runtimeProbeOk;
        const verdict: ContinuityDrillVerdict = blocked ? 'FAIL' : 'PASS';
        const code: ExecuteProviderContinuityDrillResult['code'] = !switchDecision.allowed
          ? switchDecision.code
          : backoffExceeded
            ? 'FORBIDDEN'
            : !quotaCapsPreserved
              ? 'QUOTA_EXCEEDED'
              : !workerDrainOk || !runtimeProbeOk
                ? 'CONFLICT_CAS'
                : 'OK';

        let effectiveTier: DegradationTier = switchDecision.recommendedTier;
        if (backoffExceeded) {
          effectiveTier = stricterTier(effectiveTier, 'CAPACITY_LIMITED');
        }
        const mandatorySafeStop = failureCause === 'LEDGER_OR_AUTHZ_FAILURE';
        if (mandatorySafeStop) {
          effectiveTier = 'SAFE_STOP';
        }

        const shouldEscalateTier =
          mandatorySafeStop ||
          (applyDegradationTier &&
            (DEGRADATION_TIER_RANK[effectiveTier] >
              DEGRADATION_TIER_RANK[planBefore.degradationTier] ||
              (blocked && effectiveTier === 'SAFE_STOP')));

        const nextPlanTier: DegradationTier = shouldEscalateTier
          ? stricterTier(planBefore.degradationTier, effectiveTier)
          : planBefore.degradationTier;

        // 8. Atomically enforce company_guard SAFE_STOP + fence all active leases when entering SAFE_STOP
        const safeStopGuard =
          nextPlanTier === 'SAFE_STOP'
            ? await enforceSafeStopGuardInTx(tx.client, tx.companyId, tx.nowIso)
            : null;

        const evidencePayload: Record<string, unknown> = {
          requestedFailoverMode,
          effectiveFailoverMode: switchDecision.effectiveFailoverMode,
          loadsOpaque: switchDecision.loadsOpaque,
          reasons: combinedReasons,
          backoffMs: backoffMs ?? null,
          max429BackoffMs: planBefore.max429BackoffMs,
          backoffExceeded,
          liveUnknownDispatchCount: unknownDispatchCount,
          liveUnlinkedUnknownTicketCount: unlinkedUnknownTicketCount,
          liveUnknownActionCount: liveUnknownCount,
          effectiveUnknownActionCount: effectiveUnknownCount,
          quotaSnapshot: {
            maxAgents: quotaOverview.maxAgents,
            maxRequests: quotaOverview.maxRequests,
            headcount: quotaOverview.headcount,
            headcountOverLimit: quotaOverview.headcountOverLimit,
            occupiedSlots: liveOccupiedSlots,
            queuedCount: quotaOverview.queuedCount,
            overLimit: quotaOverview.overLimit,
          },
          fairAging,
          workerDrain,
          runtimeProbe: runtimeProbeEvidence,
          safeStopGuard:
            safeStopGuard !== null
              ? {
                  enforced: true,
                  stopEpoch: safeStopGuard.stopEpoch,
                  fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                }
              : null,
          billing: {
            billingScope: billing.billingScope,
            accountScopedBillingMicroUsd: billing.accountScopedBillingMicroUsd.toString(),
            companyBillingMicroUsd: billing.companyBillingMicroUsd.toString(),
            reconciledBillingMicroUsd: billing.reconciledBillingMicroUsd.toString(),
          },
        };

        const drillInsertRes = await tx.client.query<RawContinuityDrillRow>(
          `INSERT INTO opc.continuity_drill_record (
             company_id, id, plan_id, drill_kind, failure_cause, failover_mode,
             degradation_tier, account_hop_blocked, unknown_actions_preserved,
             duplicate_sends_prevented, quota_caps_preserved,
             reconciled_billing_micro_usd, verdict, evidence_json,
             executed_by_principal_id, recorded_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9,
             $10, $11,
             $12, $13, $14::jsonb,
             $15, $16::timestamptz
           )
           RETURNING ${CONTINUITY_DRILL_COLUMNS}`,
          [
            tx.companyId,
            assignedDrillId,
            planBefore.planId,
            drillKind,
            failureCause,
            switchDecision.effectiveFailoverMode,
            effectiveTier,
            switchDecision.accountHopBlocked,
            switchDecision.unknownActionsPreserved,
            duplicateSendsPrevented,
            quotaCapsPreserved,
            billing.reconciledBillingMicroUsd.toString(),
            verdict,
            canonicalizeJson(serializeForCommandReceipt(evidencePayload)),
            tx.actor.principalId,
            tx.nowIso,
          ],
        );
        const drill = mapContinuityDrillRow(drillInsertRes.rows[0]!);

        const planUpdateRes = await tx.client.query<RawContinuityPlanRow>(
          `UPDATE opc.provider_continuity_plan
           SET degradation_tier = $3,
               last_tested_at = $4::timestamptz,
               version = version + 1,
               updated_at = $4::timestamptz
           WHERE company_id = $1 AND id = $2
           RETURNING ${CONTINUITY_PLAN_COLUMNS}`,
          [tx.companyId, planBefore.planId, nextPlanTier, tx.nowIso],
        );
        const planAfter = mapContinuityPlanRow(planUpdateRes.rows[0]!);

        // 9. Atomically mark continuity_probe_claim COMPLETED inside the final commit transaction.
        await tx.client.query(
          `UPDATE opc.continuity_probe_claim
           SET status = 'COMPLETED',
               updated_at = clock_timestamp()
           WHERE company_id = $1
             AND idempotency_key = $2`,
          [tx.companyId, normalizedIdempotencyKey],
        );

        const events: NonNullable<
          CommandHandlerOutput<ExecuteProviderContinuityDrillResult>['events']
        >[number][] = [];

        if (shouldEscalateTier) {
          const degEventId = degradationEventId(randomUUID());
          const triggerReason = `Continuity drill ${drillKind} (${failureCause}) verdict=${verdict}`;
          await tx.client.query(
            `INSERT INTO opc.degradation_state_log (
               company_id, id, plan_id, previous_tier, next_tier, trigger_reason,
               actor_principal_id, recorded_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
            [
              tx.companyId,
              degEventId,
              planBefore.planId,
              planBefore.degradationTier,
              nextPlanTier,
              triggerReason,
              tx.actor.principalId,
              tx.nowIso,
            ],
          );
          events.push({
            eventType: 'DEGRADATION_TIER_TRANSITIONED',
            aggregateType: 'provider_continuity_plan',
            aggregateId: planAfter.planId,
            correlationKey: planAfter.planId,
            payload: {
              eventId: degEventId,
              planId: planAfter.planId,
              previousTier: planBefore.degradationTier,
              nextTier: nextPlanTier,
              triggerReason,
              drillId: drill.drillId,
              version: planAfter.version,
              ...(safeStopGuard !== null
                ? {
                    safeStopEnforced: true,
                    stopEpoch: safeStopGuard.stopEpoch,
                    fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                  }
                : {}),
            },
          });
        }

        if (blocked) {
          await appendAuditLog(tx.client, {
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: tx.command,
            targetType: 'continuity_drill_record',
            targetId: drill.drillId,
            commandReceiptId: null,
            decision: 'DENY',
            reason: `Continuity drill blocked (${code}): ${combinedReasons.join('; ')}`,
            metadata: {
              planId: planAfter.planId,
              drillKind,
              failureCause,
              code,
              reasons: combinedReasons,
              degradationTier: effectiveTier,
              accountHopBlocked: drill.accountHopBlocked,
              unknownActionsPreserved: drill.unknownActionsPreserved,
              duplicateSendsPrevented: drill.duplicateSendsPrevented,
              quotaCapsPreserved: drill.quotaCapsPreserved,
            },
          });
        }

        events.unshift({
          eventType: blocked ? 'CONTINUITY_DRILL_BLOCKED' : 'CONTINUITY_DRILL_PASSED',
          aggregateType: 'continuity_drill_record',
          aggregateId: drill.drillId,
          correlationKey: planAfter.planId,
          payload: {
            drillId: drill.drillId,
            planId: planAfter.planId,
            drillKind: drill.drillKind,
            failureCause: drill.failureCause,
            failoverMode: drill.failoverMode,
            degradationTier: drill.degradationTier,
            verdict: drill.verdict,
            blocked,
            code,
            reasons: combinedReasons,
            accountHopBlocked: drill.accountHopBlocked,
            unknownActionsPreserved: drill.unknownActionsPreserved,
            duplicateSendsPrevented: drill.duplicateSendsPrevented,
            quotaCapsPreserved: drill.quotaCapsPreserved,
            reconciledBillingMicroUsd: drill.reconciledBillingMicroUsd.toString(),
            ...(safeStopGuard !== null
              ? {
                  safeStopEnforced: true,
                  stopEpoch: safeStopGuard.stopEpoch,
                  fencedLeaseCount: safeStopGuard.fencedLeaseCount,
                }
              : {}),
          },
        });

        const result: ExecuteProviderContinuityDrillResult = {
          drill,
          plan: planAfter,
          switchDecision,
          fairAging,
          workerDrain,
          blocked,
          code,
        };

        return {
          result,
          receiptResult: serializeForCommandReceipt(
            result,
          ) as ExecuteProviderContinuityDrillResult,
          targetType: 'continuity_drill_record',
          targetId: drill.drillId,
          auditSummary: `${blocked ? 'Blocked' : 'Passed'} ${drillKind} continuity drill ${drill.drillId} (${effectiveTier}, failover=${drill.failoverMode})`,
          events,
        };
      },
    });

    if (execResult.replayed) {
      await markContinuityProbeClaimCompletedOutsideTx(
        pool,
        validCompanyId,
        normalizedIdempotencyKey,
      );
    }

    return execResult;
  } catch (error) {
    await markContinuityProbeClaimFailed(pool, validCompanyId, normalizedIdempotencyKey);
    throw error;
  }
}

/**
 * Re-enables a worker principal whose claims were blocked during a `WORKER_DRAIN` continuity drill
 * (`PublishCapability`, `human | service` ONLY). Clears `opc.principal.claims_blocked` and optionally
 * reactivates a `SUSPENDED` active agent back to `ACTIVE` without resurrecting `QUARANTINED`/`RETIRED` agents.
 */
export async function unblockDrainedWorkerClaims(
  bus: CommandBus,
  input: UnblockDrainedWorkerClaimsInput,
): Promise<CommandExecutionResult<UnblockDrainedWorkerClaimsResult>> {
  const validCompanyId = companyId(input.companyId);
  const validActorPrincipalId = principalId(input.actorPrincipalId);
  const validWorkerPrincipalId = principalId(input.workerPrincipalId);
  const normalizedIdempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  if (
    input.reactivateSuspendedAgent !== undefined &&
    typeof input.reactivateSuspendedAgent !== 'boolean'
  ) {
    throw new OpcError('VALIDATION_ERROR', 'reactivateSuspendedAgent must be a boolean');
  }
  const reactivateSuspendedAgent = input.reactivateSuspendedAgent !== false;
  const reason =
    input.reason !== undefined
      ? assertNonEmptyText(input.reason, 'reason')
      : 'Maintenance complete; re-enabling drained worker claims';

  const busPayload: Record<string, unknown> = {
    action: 'unblock_drained_worker_claims',
    workerPrincipalId: validWorkerPrincipalId,
    reactivateSuspendedAgent,
    reason,
  };

  return await executeWithDeniedAudit(
    async () =>
      await bus.execute<UnblockDrainedWorkerClaimsResult>({
        command: 'PublishCapability',
        companyId: validCompanyId,
        actorPrincipalId: validActorPrincipalId,
        idempotencyKey: normalizedIdempotencyKey,
        deniedAuditTarget: {
          targetType: 'principal',
          targetId: validWorkerPrincipalId,
          metadata: busPayload,
        },
        payload: busPayload,
        resolveAuthContext: async (tx) =>
          await collectContinuityNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.principal', id: validWorkerPrincipalId },
          ]),
        handler: async (tx) => {
          const workerRes = await tx.client.query<
            RawPrincipalDrainRow & { readonly version: string | number }
          >(
            `SELECT id, kind, active, agent_lifecycle, claims_blocked, version
             FROM opc.principal
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validWorkerPrincipalId],
          );
          const workerRow = workerRes.rows[0];
          if (workerRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Worker principal not found or access denied',
              { workerPrincipalId: validWorkerPrincipalId },
            );
          }

          if (
            workerRow.kind === 'agent' &&
            (workerRow.agent_lifecycle === 'RETIRED' ||
              workerRow.agent_lifecycle === 'QUARANTINED')
          ) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot unblock claims for ${workerRow.agent_lifecycle} agent principal ${validWorkerPrincipalId}`,
              {
                workerPrincipalId: validWorkerPrincipalId,
                agentLifecycle: workerRow.agent_lifecycle,
              },
            );
          }
          if (!workerRow.active) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot unblock claims for inactive principal ${validWorkerPrincipalId}`,
              { workerPrincipalId: validWorkerPrincipalId },
            );
          }

          const updateRes = await tx.client.query<
            RawPrincipalDrainRow & { readonly version: string | number }
          >(
            `UPDATE opc.principal
             SET claims_blocked = false,
                 agent_lifecycle = CASE
                   WHEN $3::boolean AND kind = 'agent' AND agent_lifecycle = 'SUSPENDED' AND active = true THEN 'ACTIVE'
                   ELSE agent_lifecycle
                 END,
                 version = version + 1
             WHERE company_id = $1 AND id = $2
             RETURNING id, kind, active, agent_lifecycle, claims_blocked, version`,
            [tx.companyId, validWorkerPrincipalId, reactivateSuspendedAgent],
          );
          const updated = updateRes.rows[0]!;
          const result: UnblockDrainedWorkerClaimsResult = {
            companyId: tx.companyId,
            workerPrincipalId: principalId(updated.id),
            kind: updated.kind,
            active: updated.active,
            agentLifecycle: updated.agent_lifecycle,
            claimsBlocked: updated.claims_blocked,
            version: parseSafeIntColumn(updated.version, 'principal.version'),
          };

          return {
            result,
            targetType: 'principal',
            targetId: result.workerPrincipalId,
            auditSummary: `Unblocked drained worker claims for ${result.workerPrincipalId} (${reason})`,
            events: [
              {
                eventType: 'WORKER_CLAIMS_UNBLOCKED',
                aggregateType: 'principal',
                aggregateId: result.workerPrincipalId,
                correlationKey: result.workerPrincipalId,
                payload: {
                  workerPrincipalId: result.workerPrincipalId,
                  kind: result.kind,
                  active: result.active,
                  agentLifecycle: result.agentLifecycle,
                  claimsBlocked: result.claimsBlocked,
                  version: result.version,
                  reason,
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
        (error.code === 'FORBIDDEN' || error.code === 'IDEMPOTENCY_CONFLICT')
      ) {
        return {
          companyId: validCompanyId,
          principalId: validActorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'principal',
          targetId: validWorkerPrincipalId,
          reason: error.message,
          metadata: busPayload,
        };
      }
      return null;
    },
  );
}

// ============================================================================
// 4. Read-Only Continuity & Degradation Queries (`QueryAuthorizedView`)
// ============================================================================

/**
 * Lists tenant-scoped `opc.provider_continuity_plan` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listContinuityPlans(
  bus: CommandBus,
  input: ListContinuityPlansInput,
): Promise<CommandExecutionResult<readonly ContinuityPlanRecord[]>> {
  const providerKeyFilter =
    input.providerKey !== undefined ? assertNonEmptyText(input.providerKey, 'providerKey') : null;
  const tierFilter =
    input.degradationTier !== undefined
      ? assertValidEnum<DegradationTier>(
          input.degradationTier,
          DEGRADATION_TIER_SET,
          'degradationTier',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly ContinuityPlanRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListContinuityPlans',
      providerKey: providerKeyFilter,
      degradationTier: tierFilter,
      limit,
    },
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      const clauses: string[] = [];
      if (providerKeyFilter !== null) {
        params.push(providerKeyFilter);
        clauses.push(`provider_key = $${params.length}`);
      }
      if (tierFilter !== null) {
        params.push(tierFilter);
        clauses.push(`degradation_tier = $${params.length}`);
      }
      const extraWhere = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';

      const res = await tx.client.query<RawContinuityPlanRow>(
        `SELECT ${CONTINUITY_PLAN_COLUMNS}
         FROM opc.provider_continuity_plan
         WHERE company_id = $1 ${extraWhere}
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapContinuityPlanRow);

      return {
        result: records,
        targetType: 'provider_continuity_plan',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} provider continuity plan(s)`,
      };
    },
  });
}

/**
 * Lists immutable `opc.continuity_drill_record` entries (`QueryAuthorizedView`, zero receipts).
 */
export async function listContinuityDrills(
  bus: CommandBus,
  input: ListContinuityDrillsInput,
): Promise<CommandExecutionResult<readonly ContinuityDrillRecord[]>> {
  const planFilter = input.planId !== undefined ? continuityPlanId(input.planId) : null;
  const drillKindFilter =
    input.drillKind !== undefined
      ? assertValidEnum<ContinuityDrillKind>(
          input.drillKind,
          CONTINUITY_DRILL_KIND_SET,
          'drillKind',
        )
      : null;
  const verdictFilter =
    input.verdict !== undefined
      ? assertValidEnum<ContinuityDrillVerdict>(
          input.verdict,
          CONTINUITY_DRILL_VERDICT_SET,
          'verdict',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly ContinuityDrillRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListContinuityDrills',
      planId: planFilter,
      drillKind: drillKindFilter,
      verdict: verdictFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectContinuityNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.provider_continuity_plan', id: planFilter },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      const clauses: string[] = [];
      if (planFilter !== null) {
        params.push(planFilter);
        clauses.push(`plan_id = $${params.length}`);
      }
      if (drillKindFilter !== null) {
        params.push(drillKindFilter);
        clauses.push(`drill_kind = $${params.length}`);
      }
      if (verdictFilter !== null) {
        params.push(verdictFilter);
        clauses.push(`verdict = $${params.length}`);
      }
      const extraWhere = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';

      const res = await tx.client.query<RawContinuityDrillRow>(
        `SELECT ${CONTINUITY_DRILL_COLUMNS}
         FROM opc.continuity_drill_record
         WHERE company_id = $1 ${extraWhere}
         ORDER BY recorded_at DESC, id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapContinuityDrillRow);

      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly ContinuityDrillRecord[],
        targetType: 'continuity_drill_record',
        targetId: planFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} continuity drill record(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveContinuityDrillRecord),
    };
  }
  return execResult;
}

/**
 * Returns the company-wide worst degradation tier across all plans, all plan records,
 * and recent immutable `opc.degradation_state_log` entries (`QueryAuthorizedView`, zero receipts).
 */
export async function getCurrentDegradationState(
  bus: CommandBus,
  input: GetCurrentDegradationStateInput,
): Promise<CommandExecutionResult<CurrentDegradationStateReport>> {
  const planFilter = input.planId !== undefined ? continuityPlanId(input.planId) : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<CurrentDegradationStateReport>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetCurrentDegradationState',
      planId: planFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectContinuityNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.provider_continuity_plan', id: planFilter },
      ]),
    handler: async (tx) => {
      const plansRes = await tx.client.query<RawContinuityPlanRow>(
        `SELECT ${CONTINUITY_PLAN_COLUMNS}
         FROM opc.provider_continuity_plan
         WHERE company_id = $1
         ORDER BY created_at DESC, id DESC`,
        [tx.companyId],
      );
      const plans = plansRes.rows.map(mapContinuityPlanRow);

      let overallTier: DegradationTier = 'FULL';
      let safeStopPlanCount = 0;
      for (const plan of plans) {
        overallTier = stricterTier(overallTier, plan.degradationTier);
        if (plan.degradationTier === 'SAFE_STOP') {
          safeStopPlanCount += 1;
        }
      }

      const logParams: unknown[] = [tx.companyId, limit];
      let logPlanClause = '';
      if (planFilter !== null) {
        logParams.push(planFilter);
        logPlanClause = `AND plan_id = $${logParams.length}`;
      }
      const logsRes = await tx.client.query<RawDegradationStateLogRow>(
        `SELECT ${DEGRADATION_LOG_COLUMNS}
         FROM opc.degradation_state_log
         WHERE company_id = $1 ${logPlanClause}
         ORDER BY recorded_at DESC, id DESC
         LIMIT $2`,
        logParams,
      );
      const recentEvents = logsRes.rows.map(mapDegradationLogRow);

      const report: CurrentDegradationStateReport = {
        companyId: tx.companyId,
        companyStopped: tx.guard.stopped,
        overallTier,
        planCount: plans.length,
        safeStopPlanCount,
        plans,
        recentEvents,
      };

      return {
        result: report,
        targetType: 'provider_continuity_plan',
        targetId: planFilter ?? tx.companyId,
        auditSummary: `Read degradation state: overallTier=${overallTier}, plans=${plans.length}, safeStopPlans=${safeStopPlanCount}`,
      };
    },
  });
}
