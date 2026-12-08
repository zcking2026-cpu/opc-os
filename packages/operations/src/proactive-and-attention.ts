import { createHash, randomUUID } from 'node:crypto';
import {
  ATTENTION_ITEM_STATUSES,
  ATTENTION_PRIORITIES,
  PROACTIVE_MISFIRE_POLICIES,
  computeDueUtcSlot,
  computeStopProjectionState,
  evaluateInitiativeSuppression,
  groupAttentionItemsForDisplay,
  hasActiveGrant,
  type AttentionDisplayGroup,
  type AttentionItemSnapshot,
  type AttentionItemStatus,
  type AttentionPriority,
  type CoreCommandName,
  type ProactiveMisfirePolicy,
  type ProactiveOutcome,
  type StopProjectionState,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type CommandHandlerOutput,
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  attentionItemId,
  canonicalizeJson,
  companyId,
  computeCommandDigest,
  envelopeId,
  missionId,
  orgId,
  principalId,
  taskId,
  type AttentionItemId,
  type CompanyId,
  type EnvelopeId,
  type MissionId,
  type OpcErrorCode,
  type OrgId,
  type PrincipalId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PG_INT4_MIN = -2_147_483_648;
const PG_INT4_MAX = 2_147_483_647;
const AUDIT_READ_ALL_PERMISSION = 'audit.read_all';
const EXTERNAL_SYSTEM_PRODUCER_SENTINEL = principalId('00000000-0000-0000-0000-000000000000');

const PROACTIVE_MISFIRE_SET: ReadonlySet<string> = new Set(PROACTIVE_MISFIRE_POLICIES);
const ATTENTION_PRIORITY_SET: ReadonlySet<string> = new Set(ATTENTION_PRIORITIES);
const ATTENTION_STATUS_SET: ReadonlySet<string> = new Set(ATTENTION_ITEM_STATUSES);
const SILENCEABLE_PRIORITIES = ['P1', 'P2', 'P3'] as const;
export type SilenceableAttentionPriority = (typeof SILENCEABLE_PRIORITIES)[number];
const SILENCEABLE_PRIORITY_SET: ReadonlySet<string> = new Set(SILENCEABLE_PRIORITIES);

const ATTENTION_PRIORITY_RANK: Readonly<Record<AttentionPriority, number>> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

const ATTENTION_STATUS_TRANSITIONS: Readonly<
  Record<AttentionItemStatus, ReadonlySet<AttentionItemStatus>>
> = {
  OPEN: new Set(['READ', 'ACKNOWLEDGED', 'DISMISSED']),
  READ: new Set(['ACKNOWLEDGED', 'DISMISSED']),
  ACKNOWLEDGED: new Set(['DISMISSED']),
  DISMISSED: new Set(),
};

// ============================================================================
// Public Views & Command Inputs
// ============================================================================

export type ProactiveScanOutcome = ProactiveOutcome | 'NO_DUE_SLOT';
export type AttentionItemMutableStatus = Exclude<AttentionItemStatus, 'OPEN'>;

export interface InitiativePolicyRevisionView {
  readonly companyId: CompanyId;
  readonly missionId: MissionId;
  readonly revision: number;
  readonly ownerPrincipalId: PrincipalId;
  readonly goalRef: string;
  readonly triggerRef: string;
  readonly budgetRef: string;
  readonly approvalRef: string;
  readonly contentHash: string;
  readonly validFromIso: string;
  readonly validUntilIso: string;
  readonly anchorAtIso: string;
  readonly intervalSeconds: number;
  readonly graceSeconds: number;
  readonly misfirePolicy: ProactiveMisfirePolicy;
  readonly maxPerWindow: number;
  readonly windowSeconds: number;
  readonly cooldownSeconds: number;
  readonly maxDepth: number;
  readonly recordedAtIso: string;
}

export interface InitiativeHeadView {
  readonly companyId: CompanyId;
  readonly missionId: MissionId;
  readonly revision: number;
  readonly enabled: boolean;
  readonly scanWatermarkIso: string;
  readonly version: number;
  readonly updatedAtIso: string;
}

export interface PublishInitiativePolicyResult {
  readonly policy: InitiativePolicyRevisionView;
  readonly head: InitiativeHeadView;
}

export interface InitiativeOccurrenceView {
  readonly companyId: CompanyId;
  readonly missionId: MissionId;
  readonly occurrenceKey: string;
  readonly revision: number;
  readonly payloadHash: string;
  readonly sourceKind: 'TIME' | 'EVENT';
  readonly slotAtIso: string | null;
  readonly eventId: string | null;
  readonly evidenceRef: string | null;
  readonly skippedCount: number;
  readonly outcome: ProactiveOutcome;
  readonly recordedAtIso: string;
}

export interface ScanProactiveUtcSlotResult {
  readonly duplicate: boolean;
  readonly historicalReceiptOnly: boolean;
  readonly outcome: ProactiveScanOutcome;
  readonly selectedSlotIso: string | null;
  readonly skippedCount: number;
  readonly suppressionReason: string | null;
  readonly occurrence: InitiativeOccurrenceView | null;
  readonly head: InitiativeHeadView;
}

export interface RecordProactiveEventOccurrenceResult {
  readonly duplicate: boolean;
  readonly historicalReceiptOnly: boolean;
  readonly outcome: ProactiveOutcome;
  readonly suppressionReason: string | null;
  readonly occurrence: InitiativeOccurrenceView;
}

export interface InitiativeTaskBindingView {
  readonly companyId: CompanyId;
  readonly missionId: MissionId;
  readonly occurrenceKey: string;
  readonly outcome: 'PROPOSAL_CANDIDATE_ONLY';
  readonly taskId: TaskId;
  readonly createdTask: boolean;
  readonly approvalRef: string;
  readonly createdAtIso: string;
}

export interface InitiativeMissionListEntryView {
  readonly head: InitiativeHeadView;
  readonly activePolicy: InitiativePolicyRevisionView | null;
  readonly revisions: readonly InitiativePolicyRevisionView[];
  readonly recentOccurrences: readonly InitiativeOccurrenceView[];
  readonly taskBindings: readonly InitiativeTaskBindingView[];
}

export interface AttentionItemView {
  readonly itemId: AttentionItemId;
  readonly companyId: CompanyId;
  readonly recipientPrincipalId: PrincipalId;
  readonly sourceOrgId: OrgId | null;
  readonly category: string;
  readonly priority: AttentionPriority;
  readonly status: AttentionItemStatus;
  readonly decisionRef: string | null;
  readonly paramsHash: string;
  readonly dedupKey: string;
  readonly title: string;
  readonly evidence: Record<string, unknown>;
  readonly options: readonly unknown[];
  readonly recommendation: string;
  readonly ignoredConsequence: string;
  readonly humanMinutesEstimate: number;
  readonly defaultAuthorizedBehavior: string;
  readonly deadlineIso: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface EnqueueAttentionItemResult {
  readonly duplicate: boolean;
  readonly item: AttentionItemView;
}

export interface AttentionPreferenceView {
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId;
  readonly silencedPriorities: readonly SilenceableAttentionPriority[];
  readonly digestBatchWindowSeconds: number;
  readonly version: number;
  readonly updatedAtIso: string | null;
}

export interface StopProjectionDetail {
  readonly state: StopProjectionState;
  readonly stopped: boolean;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly activeLeaseCount: number;
  readonly inFlightActionCount: number;
  readonly unknownActionCount: number;
}

export interface AttentionInboxView {
  readonly companyId: CompanyId;
  readonly recipientPrincipalId: PrincipalId;
  readonly preference: AttentionPreferenceView;
  readonly items: readonly AttentionItemView[];
  readonly displayGroups: readonly AttentionDisplayGroup[];
  readonly silencedCount: number;
  readonly totalMatchingCount: number;
  readonly stopProjectionState: StopProjectionState;
  readonly stopProjection: StopProjectionDetail;
}

export interface PublishInitiativePolicyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly missionId?: MissionId | undefined;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly goalRef: string;
  readonly triggerRef: string;
  readonly budgetRef: string;
  readonly approvalRef: string;
  readonly contentHash?: string | undefined;
  readonly validFromIso: string;
  readonly validUntilIso: string;
  readonly anchorAtIso: string;
  readonly intervalSeconds: number;
  readonly graceSeconds: number;
  readonly misfirePolicy: ProactiveMisfirePolicy;
  readonly maxPerWindow: number;
  readonly windowSeconds: number;
  readonly cooldownSeconds: number;
  readonly maxDepth: number;
  readonly activateRevision?: boolean | undefined;
}

export interface ToggleInitiativeHeadInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly missionId: MissionId;
  readonly expectedVersion: number;
  readonly enabled: boolean;
  readonly targetRevision?: number | undefined;
  readonly watermarkIso?: string | undefined;
}

export interface ScanProactiveUtcSlotInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly missionId: MissionId;
  readonly nowIso?: string | undefined;
  readonly sourceDepth?: number | undefined;
  readonly lineageAncestryMissionIds?: readonly MissionId[] | undefined;
  readonly missionInAncestry?: boolean | undefined;
  readonly currentAuthorized?: boolean | undefined;
  readonly goalCurrent?: boolean | undefined;
  readonly budgetAvailable?: boolean | undefined;
  readonly evidenceRef?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly payloadHash?: string | undefined;
}

export interface RecordProactiveEventOccurrenceInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly missionId: MissionId;
  readonly eventId: string;
  readonly nowIso?: string | undefined;
  readonly sourceDepth?: number | undefined;
  readonly lineageAncestryMissionIds?: readonly MissionId[] | undefined;
  readonly missionInAncestry?: boolean | undefined;
  readonly currentAuthorized?: boolean | undefined;
  readonly goalCurrent?: boolean | undefined;
  readonly budgetAvailable?: boolean | undefined;
  readonly evidenceRef?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly payloadHash?: string | undefined;
}

export interface BindInitiativeTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly missionId: MissionId;
  readonly occurrenceKey: string;
  readonly approvalRef: string;
  readonly taskId?: TaskId | undefined;
  readonly orgId?: OrgId | null | undefined;
  readonly envelopeId?: EnvelopeId | null | undefined;
  readonly title?: string | undefined;
  readonly goal?: string | undefined;
  readonly acceptanceCriteria?: readonly unknown[] | undefined;
  readonly priority?: number | undefined;
}

export interface ListInitiativeMissionsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly missionId?: MissionId | undefined;
  readonly enabled?: boolean | undefined;
  readonly limit?: number | undefined;
}

export type AttentionStepPrecondition =
  | {
      readonly mode: 'pre_claim';
      readonly stepId: string;
      readonly expectedStatus: string;
      readonly expectedVersion: number;
      readonly requireNoLiveLease: true;
    }
  | {
      readonly mode: 'post_claim_lease';
      readonly stepId: string;
      readonly leaseId: string;
      readonly expectedFencingEpoch: number;
      readonly disallowedStatuses?: readonly string[];
      readonly requiredStepStatus?: string | undefined;
      readonly requirePendingWait?: boolean | undefined;
      readonly waitId?: string | undefined;
    }
  | {
      readonly mode: 'verifying_result';
      readonly stepId: string;
      readonly stepResultId: string;
    };

export interface EnqueueAttentionItemInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly itemId?: AttentionItemId | undefined;
  readonly recipientPrincipalId: PrincipalId;
  readonly sourceOrgId?: OrgId | null | undefined;
  readonly category: string;
  readonly priority: AttentionPriority;
  readonly decisionRef?: string | null | undefined;
  readonly paramsHash?: string | undefined;
  readonly params?: Record<string, unknown> | undefined;
  readonly dedupKey: string;
  readonly title: string;
  readonly evidence?: Record<string, unknown> | undefined;
  readonly options?: readonly unknown[] | undefined;
  readonly recommendation?: string | undefined;
  readonly ignoredConsequence?: string | undefined;
  readonly humanMinutesEstimate?: number | undefined;
  readonly defaultAuthorizedBehavior?: string | undefined;
  readonly deadlineIso?: string | null | undefined;
  readonly stepPrecondition?: AttentionStepPrecondition | undefined;
}

export interface UpdateAttentionSilencePolicyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly principalId?: PrincipalId | undefined;
  readonly silencedPriorities: readonly string[];
  readonly digestBatchWindowSeconds?: number | undefined;
  readonly expectedVersion?: number | undefined;
}

export interface MarkAttentionItemStateInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly itemId: AttentionItemId;
  readonly targetState: AttentionItemMutableStatus;
  readonly expectedVersion: number;
}

export interface GetAttentionInboxInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly recipientPrincipalId?: PrincipalId | undefined;
  readonly status?: AttentionItemStatus | undefined;
  readonly category?: string | undefined;
  readonly includeSilenced?: boolean | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw Database Rows & Mapping Helpers
// ============================================================================

interface RawInitiativePolicyRevisionRow {
  readonly company_id: string;
  readonly mission_id: string;
  readonly revision: string | number;
  readonly owner_principal_id: string;
  readonly goal_ref: string;
  readonly trigger_ref: string;
  readonly budget_ref: string;
  readonly approval_ref: string;
  readonly content_hash: string;
  readonly valid_from: Date | string;
  readonly valid_until: Date | string;
  readonly anchor_at: Date | string;
  readonly interval_seconds: number;
  readonly grace_seconds: number;
  readonly misfire_policy: ProactiveMisfirePolicy;
  readonly max_per_window: number;
  readonly window_seconds: number;
  readonly cooldown_seconds: number;
  readonly max_depth: number;
  readonly recorded_at: Date | string;
}

interface RawInitiativeHeadRow {
  readonly company_id: string;
  readonly mission_id: string;
  readonly revision: string | number;
  readonly enabled: boolean;
  readonly scan_watermark: Date | string;
  readonly version: string | number;
  readonly updated_at: Date | string;
}

interface RawInitiativeOccurrenceRow {
  readonly company_id: string;
  readonly mission_id: string;
  readonly occurrence_key: string;
  readonly revision: string | number;
  readonly payload_hash: string;
  readonly source_kind: 'TIME' | 'EVENT';
  readonly slot_at: Date | string | null;
  readonly event_id: string | null;
  readonly evidence_ref: string | null;
  readonly skipped_count: number;
  readonly outcome: ProactiveOutcome;
  readonly recorded_at: Date | string;
}

interface RawInitiativeTaskBindingRow {
  readonly company_id: string;
  readonly mission_id: string;
  readonly occurrence_key: string;
  readonly outcome: 'PROPOSAL_CANDIDATE_ONLY';
  readonly task_id: string;
  readonly approval_ref: string;
  readonly created_at: Date | string;
}

interface RawAttentionItemRow {
  readonly company_id: string;
  readonly id: string;
  readonly recipient_principal_id: string;
  readonly source_org_id: string | null;
  readonly category: string;
  readonly priority: AttentionPriority;
  readonly status: AttentionItemStatus;
  readonly decision_ref: string | null;
  readonly params_hash: string;
  readonly dedup_key: string;
  readonly title: string;
  readonly evidence_json: unknown;
  readonly options_json: unknown;
  readonly recommendation: string;
  readonly ignored_consequence: string;
  readonly human_minutes_estimate: number;
  readonly default_authorized_behavior: string;
  readonly deadline: Date | string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawAttentionPreferenceRow {
  readonly company_id: string;
  readonly principal_id: string;
  readonly silenced_priorities_json: unknown;
  readonly digest_batch_window_seconds: number;
  readonly version: string | number;
  readonly updated_at: Date | string;
}

const POLICY_REVISION_COLUMNS = `
  company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
  content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
  max_per_window, window_seconds, cooldown_seconds, max_depth, recorded_at
`;

const INITIATIVE_HEAD_COLUMNS = `
  company_id, mission_id, revision, enabled, scan_watermark, version, updated_at
`;

const INITIATIVE_OCCURRENCE_COLUMNS = `
  company_id, mission_id, occurrence_key, revision, payload_hash, source_kind,
  slot_at, event_id, evidence_ref, skipped_count, outcome, recorded_at
`;

const INITIATIVE_TASK_BINDING_COLUMNS = `
  company_id, mission_id, occurrence_key, outcome, task_id, approval_ref, created_at
`;

const ATTENTION_ITEM_COLUMNS = `
  company_id, id, recipient_principal_id, source_org_id, category, priority, status,
  decision_ref, params_hash, dedup_key, title, evidence_json, options_json,
  recommendation, ignored_consequence, human_minutes_estimate, default_authorized_behavior,
  deadline, version, created_at, updated_at
`;

function mapPolicyRevisionRow(row: RawInitiativePolicyRevisionRow): InitiativePolicyRevisionView {
  return {
    companyId: companyId(row.company_id),
    missionId: missionId(row.mission_id),
    revision: parseSafeIntColumn(row.revision, 'initiative_policy_revision.revision'),
    ownerPrincipalId: principalId(row.owner_principal_id),
    goalRef: row.goal_ref,
    triggerRef: row.trigger_ref,
    budgetRef: row.budget_ref,
    approvalRef: row.approval_ref,
    contentHash: row.content_hash,
    validFromIso: parseTimestampColumn(row.valid_from, 'initiative_policy_revision.valid_from').iso,
    validUntilIso: parseTimestampColumn(row.valid_until, 'initiative_policy_revision.valid_until')
      .iso,
    anchorAtIso: parseTimestampColumn(row.anchor_at, 'initiative_policy_revision.anchor_at').iso,
    intervalSeconds: row.interval_seconds,
    graceSeconds: row.grace_seconds,
    misfirePolicy: row.misfire_policy,
    maxPerWindow: row.max_per_window,
    windowSeconds: row.window_seconds,
    cooldownSeconds: row.cooldown_seconds,
    maxDepth: row.max_depth,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'initiative_policy_revision.recorded_at')
      .iso,
  };
}

function mapInitiativeHeadRow(row: RawInitiativeHeadRow): InitiativeHeadView {
  return {
    companyId: companyId(row.company_id),
    missionId: missionId(row.mission_id),
    revision: parseSafeIntColumn(row.revision, 'initiative_head.revision'),
    enabled: row.enabled,
    scanWatermarkIso: parseTimestampColumn(row.scan_watermark, 'initiative_head.scan_watermark').iso,
    version: parseSafeIntColumn(row.version, 'initiative_head.version'),
    updatedAtIso: parseTimestampColumn(row.updated_at, 'initiative_head.updated_at').iso,
  };
}

function mapOccurrenceRow(row: RawInitiativeOccurrenceRow): InitiativeOccurrenceView {
  return {
    companyId: companyId(row.company_id),
    missionId: missionId(row.mission_id),
    occurrenceKey: row.occurrence_key,
    revision: parseSafeIntColumn(row.revision, 'initiative_occurrence.revision'),
    payloadHash: row.payload_hash,
    sourceKind: row.source_kind,
    slotAtIso:
      row.slot_at !== null ? parseTimestampColumn(row.slot_at, 'initiative_occurrence.slot_at').iso : null,
    eventId: row.event_id,
    evidenceRef: row.evidence_ref,
    skippedCount: row.skipped_count,
    outcome: row.outcome,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'initiative_occurrence.recorded_at').iso,
  };
}

function mapTaskBindingRow(
  row: RawInitiativeTaskBindingRow,
  createdTask: boolean,
): InitiativeTaskBindingView {
  return {
    companyId: companyId(row.company_id),
    missionId: missionId(row.mission_id),
    occurrenceKey: row.occurrence_key,
    outcome: row.outcome,
    taskId: taskId(row.task_id),
    createdTask,
    approvalRef: row.approval_ref,
    createdAtIso: parseTimestampColumn(row.created_at, 'initiative_task_binding.created_at').iso,
  };
}

function normalizePlainObjectColumn(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapAttentionItemRow(row: RawAttentionItemRow): AttentionItemView {
  return {
    itemId: attentionItemId(row.id),
    companyId: companyId(row.company_id),
    recipientPrincipalId: principalId(row.recipient_principal_id),
    sourceOrgId: row.source_org_id !== null ? orgId(row.source_org_id) : null,
    category: row.category,
    priority: row.priority,
    status: row.status,
    decisionRef: row.decision_ref,
    paramsHash: row.params_hash,
    dedupKey: row.dedup_key,
    title: row.title,
    evidence: normalizePlainObjectColumn(row.evidence_json),
    options: Array.isArray(row.options_json) ? (row.options_json as readonly unknown[]) : [],
    recommendation: row.recommendation,
    ignoredConsequence: row.ignored_consequence,
    humanMinutesEstimate: row.human_minutes_estimate,
    defaultAuthorizedBehavior: row.default_authorized_behavior,
    deadlineIso:
      row.deadline !== null ? parseTimestampColumn(row.deadline, 'attention_item.deadline').iso : null,
    version: parseSafeIntColumn(row.version, 'attention_item.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'attention_item.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'attention_item.updated_at').iso,
  };
}

function parseSilencedPrioritiesFromDb(value: unknown): readonly SilenceableAttentionPriority[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<SilenceableAttentionPriority>();
  for (const entry of value) {
    if (typeof entry === 'string' && SILENCEABLE_PRIORITY_SET.has(entry)) {
      seen.add(entry as SilenceableAttentionPriority);
    }
  }
  return [...seen].sort(
    (a, b) => ATTENTION_PRIORITY_RANK[a] - ATTENTION_PRIORITY_RANK[b],
  );
}

function mapAttentionPreferenceRow(row: RawAttentionPreferenceRow): AttentionPreferenceView {
  return {
    companyId: companyId(row.company_id),
    principalId: principalId(row.principal_id),
    silencedPriorities: parseSilencedPrioritiesFromDb(row.silenced_priorities_json),
    digestBatchWindowSeconds: row.digest_batch_window_seconds,
    version: parseSafeIntColumn(row.version, 'attention_preference.version'),
    updatedAtIso: parseTimestampColumn(row.updated_at, 'attention_preference.updated_at').iso,
  };
}

// ============================================================================
// Validation, Audit & Tenant Helpers
// ============================================================================

function floorDivBigInt(numerator: bigint, denominator: bigint): bigint {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder < 0n ? quotient - 1n : quotient;
}

function sha256CanonicalHex(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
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

function assertPgInt32(value: number, field: string, minValue: number): number {
  if (!Number.isInteger(value) || !Number.isSafeInteger(value) || value < minValue || value > PG_INT4_MAX) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must be a 32-bit integer >= ${minValue}`,
      { field, value },
    );
  }
  return value;
}

function assertSignedPgInt32(value: number, field: string): number {
  if (!Number.isInteger(value) || value < PG_INT4_MIN || value > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 32-bit signed integer`, {
      field,
      value,
    });
  }
  return value;
}

function parseStrictIsoTimestamp(
  value: string,
  field: string,
): { readonly iso: string; readonly ms: number; readonly sec: number } {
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
  return { iso: new Date(ms).toISOString(), ms, sec: Math.floor(ms / 1000) };
}

function parseOptionalStrictIsoTimestamp(
  value: string | null | undefined,
  field: string,
): { readonly iso: string; readonly ms: number; readonly sec: number } | null {
  if (value === undefined || value === null) {
    return null;
  }
  return parseStrictIsoTimestamp(value, field);
}

function assertOptionalSha256Hex(value: string | undefined, field: string): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== 'string' || !SHA256_HEX_REGEX.test(value)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must be a 64-character lowercase SHA-256 hex digest`,
      { field, value },
    );
  }
  return value;
}

function validateOptionalPlainPayload(
  payload: Record<string, unknown> | undefined,
  field = 'payload',
): Record<string, unknown> | null {
  if (payload === undefined) {
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain JSON object`, { field });
  }
  canonicalizeJson(payload);
  return payload;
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

function assertExpectedVersionMatch(
  entity: string,
  id: string,
  expectedVersion: number,
  actualVersion: number,
): void {
  if (actualVersion !== expectedVersion) {
    throw new OpcError(
      'CONFLICT_CAS',
      `${entity} ${id} version conflict: expected ${expectedVersion}, actual ${actualVersion}`,
      { id, expectedVersion, actualVersion },
    );
  }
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

type ProactiveAttentionTenantTable =
  | 'opc.principal'
  | 'opc.organization'
  | 'opc.envelope'
  | 'opc.budget_account'
  | 'opc.task'
  | 'opc.step'
  | 'opc.lease'
  | 'opc.step_result'
  | 'opc.wait_registration'
  | 'opc.outbox_event'
  | 'opc.attention_item';

interface TenantLookupRef {
  readonly table: ProactiveAttentionTenantTable;
  readonly id: string | null | undefined;
}

async function collectNestedCompanyIds(
  client: PoolClient,
  refs: readonly TenantLookupRef[],
  missionIds: readonly (string | null | undefined)[] = [],
): Promise<CompanyId[]> {
  const nestedCompanyIds: CompanyId[] = [];
  for (const ref of refs) {
    if (ref.id === undefined || ref.id === null) {
      continue;
    }
    const res = await client.query<{ readonly company_id: string }>(
      `SELECT company_id FROM ${ref.table} WHERE id = $1`,
      [ref.id],
    );
    for (const row of res.rows) {
      nestedCompanyIds.push(companyId(row.company_id));
    }
  }
  const validMissionIds = missionIds.filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
  if (validMissionIds.length > 0) {
    const headRes = await client.query<{ readonly company_id: string }>(
      `SELECT DISTINCT company_id FROM opc.initiative_head WHERE mission_id = ANY($1::uuid[])`,
      [validMissionIds],
    );
    for (const row of headRes.rows) {
      nestedCompanyIds.push(companyId(row.company_id));
    }
  }
  return nestedCompanyIds;
}

async function buildNestedAuthContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly TenantLookupRef[],
  missionIds: readonly (string | null | undefined)[] = [],
  extraResource: Partial<NonNullable<PartialAuthContextOverrides['resource']>> = {},
): Promise<PartialAuthContextOverrides> {
  const nestedCompanyIds = await collectNestedCompanyIds(client, refs, missionIds);
  if (nestedCompanyIds.length === 0 && Object.keys(extraResource).length === 0) {
    return {};
  }
  return {
    resource: {
      companyId: targetCompanyId,
      ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
      ...extraResource,
    },
  };
}

async function verifyActivePrincipalInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalId: PrincipalId,
  label = 'Principal',
): Promise<void> {
  const res = await client.query<{ readonly id: string; readonly active: boolean }>(
    `SELECT id, active
     FROM opc.principal
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, targetPrincipalId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${label} not found or access denied`);
  }
  if (!row.active) {
    throw new OpcError('VALIDATION_ERROR', `${label} must be active`, {
      principalId: targetPrincipalId,
    });
  }
}

async function assertIdUnusedInTx(
  client: PoolClient,
  table: 'opc.task' | 'opc.attention_item',
  id: string,
  label: string,
): Promise<void> {
  const res = await client.query<{ readonly id: string }>(
    `SELECT id FROM ${table} WHERE id = $1`,
    [id],
  );
  if (res.rows.length > 0) {
    throw new OpcError('CONFLICT_CAS', `${label} ID already exists`, { id });
  }
}

// ============================================================================
// Proactive Helpers (Budget, Rate History, Deduplication & Stop Fallback)
// ============================================================================

async function resolveLiveBudgetAvailabilityInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  budgetRef: string,
): Promise<boolean> {
  if (UUID_REGEX.test(budgetRef)) {
    const envRes = await client.query<{
      readonly free: string | number | bigint;
      readonly env_frozen: boolean;
      readonly env_closed: boolean;
      readonly acct_frozen: boolean;
    }>(
      `SELECT
         e.free,
         e.frozen AS env_frozen,
         e.closed AS env_closed,
         ba.frozen AS acct_frozen
       FROM opc.envelope e
       JOIN opc.budget_account ba
         ON ba.company_id = e.company_id
        AND ba.id = e.account_id
       WHERE e.company_id = $1 AND e.id = $2`,
      [targetCompanyId, budgetRef],
    );
    const envRow = envRes.rows[0];
    if (envRow !== undefined) {
      const freeMicro = parseBigIntColumn(envRow.free, 'envelope.free');
      return !envRow.env_frozen && !envRow.env_closed && !envRow.acct_frozen && freeMicro > 0n;
    }

    const acctRes = await client.query<{
      readonly total_cap: string | number | bigint;
      readonly allocated: string | number | bigint;
      readonly frozen: boolean;
    }>(
      `SELECT total_cap, allocated, frozen
       FROM opc.budget_account
       WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, budgetRef],
    );
    const acctRow = acctRes.rows[0];
    if (acctRow !== undefined) {
      const totalCap = parseBigIntColumn(acctRow.total_cap, 'budget_account.total_cap');
      const allocated = parseBigIntColumn(acctRow.allocated, 'budget_account.allocated');
      return !acctRow.frozen && totalCap - allocated > 0n;
    }

    // Fail closed when budgetRef is a UUID not matching any envelope or budget_account in this company.
    return false;
  }

  const anyUnfrozenRes = await client.query<{ readonly has_active: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM opc.budget_account
       WHERE company_id = $1 AND frozen = false
     ) AS has_active`,
    [targetCompanyId],
  );
  return anyUnfrozenRes.rows[0]?.has_active ?? false;
}

async function queryRateHistoryInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  missionIds: readonly MissionId[],
  nowIso: string,
  windowSeconds: number,
): Promise<{
  readonly recentAcceptedInWindow: number;
  readonly lastAcceptedAtSec: number | null;
}> {
  const res = await client.query<{
    readonly recent_count: string;
    readonly last_accepted_at: Date | string | null;
  }>(
    `SELECT
       COUNT(*) FILTER (
         WHERE recorded_at > ($3::timestamptz - ($4::bigint * interval '1 second'))
           AND recorded_at <= $3::timestamptz
       )::text AS recent_count,
       MAX(recorded_at) FILTER (WHERE recorded_at <= $3::timestamptz) AS last_accepted_at
     FROM opc.initiative_occurrence
     WHERE company_id = $1
       AND mission_id = ANY($2::uuid[])
       AND outcome = 'PROPOSAL_CANDIDATE_ONLY'`,
    [targetCompanyId, missionIds, nowIso, windowSeconds],
  );
  const row = res.rows[0]!;
  const recentAcceptedInWindow = Number.parseInt(row.recent_count, 10);
  const lastAcceptedAtSec =
    row.last_accepted_at !== null
      ? Math.floor(
          parseTimestampColumn(row.last_accepted_at, 'initiative_occurrence.recorded_at').ms / 1000,
        )
      : null;
  return { recentAcceptedInWindow, lastAcceptedAtSec };
}

async function checkExistingOccurrenceInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly operation: string;
  readonly missionId: MissionId;
  readonly occurrenceKey: string;
  readonly slotAtIso: string | null;
  readonly eventId: string | null;
  readonly evidenceRef: string;
  readonly payloadHash: string;
  readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
}): Promise<InitiativeOccurrenceView | null> {
  const res = await params.client.query<RawInitiativeOccurrenceRow>(
    `SELECT ${INITIATIVE_OCCURRENCE_COLUMNS}
     FROM opc.initiative_occurrence
     WHERE company_id = $1
       AND mission_id = $2
       AND (
         occurrence_key = $3
         OR ($4::timestamptz IS NOT NULL AND source_kind = 'TIME' AND slot_at = $4::timestamptz)
         OR ($5::uuid IS NOT NULL AND source_kind = 'EVENT' AND event_id = $5::uuid)
       )
     LIMIT 1`,
    [
      params.companyId,
      params.missionId,
      params.occurrenceKey,
      params.slotAtIso,
      params.eventId,
    ],
  );
  const existing = res.rows[0];
  if (existing === undefined) {
    return null;
  }

  if (
    existing.payload_hash === params.payloadHash &&
    existing.occurrence_key === params.occurrenceKey &&
    existing.evidence_ref === params.evidenceRef
  ) {
    return mapOccurrenceRow(existing);
  }

  const reason =
    'Proactive occurrence key/slot/event already recorded with conflicting payload or attributes';
  params.setDeniedAudit({
    companyId: params.companyId,
    principalId: params.actorPrincipalId,
    operation: params.operation,
    targetType: 'initiative_occurrence',
    targetId: `${params.missionId}:${params.occurrenceKey}`,
    reason,
    metadata: {
      missionId: params.missionId,
      occurrenceKey: params.occurrenceKey,
      existingOccurrenceKey: existing.occurrence_key,
      expectedPayloadHash: existing.payload_hash,
      actualPayloadHash: params.payloadHash,
      expectedEvidenceRef: existing.evidence_ref,
      actualEvidenceRef: params.evidenceRef,
    },
  });
  throw new OpcError('IDEMPOTENCY_CONFLICT', reason, {
    missionId: params.missionId,
    occurrenceKey: params.occurrenceKey,
    existingOccurrenceKey: existing.occurrence_key,
  });
}

async function insertOccurrenceInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly missionId: MissionId;
  readonly occurrenceKey: string;
  readonly revision: number;
  readonly payloadHash: string;
  readonly sourceKind: 'TIME' | 'EVENT';
  readonly slotAtIso: string | null;
  readonly eventId: string | null;
  readonly evidenceRef: string | null;
  readonly skippedCount: number;
  readonly outcome: ProactiveOutcome;
  readonly recordedAtIso: string;
}): Promise<InitiativeOccurrenceView> {
  const res = await params.client.query<RawInitiativeOccurrenceRow>(
    `INSERT INTO opc.initiative_occurrence (
       company_id, mission_id, occurrence_key, revision, payload_hash,
       source_kind, slot_at, event_id, evidence_ref, skipped_count, outcome, recorded_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10, $11, $12::timestamptz)
     RETURNING ${INITIATIVE_OCCURRENCE_COLUMNS}`,
    [
      params.companyId,
      params.missionId,
      params.occurrenceKey,
      params.revision,
      params.payloadHash,
      params.sourceKind,
      params.slotAtIso,
      params.eventId,
      params.evidenceRef,
      params.skippedCount,
      params.outcome,
      params.recordedAtIso,
    ],
  );
  return mapOccurrenceRow(res.rows[0]!);
}

function resolveDetailedSuppressionReason(params: {
  readonly decisionOutcome: ProactiveOutcome;
  readonly decisionReason: string;
  readonly companyStopped: boolean;
  readonly headEnabled: boolean;
  readonly policyWindowValid: boolean;
}): string | null {
  if (params.decisionOutcome === 'PROPOSAL_CANDIDATE_ONLY') {
    return null;
  }
  if (
    params.decisionOutcome === 'SUPPRESSED_POLICY' &&
    params.decisionReason === 'production_disabled'
  ) {
    if (params.companyStopped) {
      return 'company_stopped';
    }
    if (!params.headEnabled) {
      return 'mission_disabled';
    }
    if (!params.policyWindowValid) {
      return 'policy_window_inactive';
    }
  }
  return params.decisionReason;
}

async function advanceInitiativeWatermarkInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly missionId: MissionId;
  readonly scanWatermarkIso: string;
  readonly expectedVersion: number;
  readonly updatedAtIso: string;
}): Promise<InitiativeHeadView> {
  const headUpd = await params.client.query<RawInitiativeHeadRow>(
    `UPDATE opc.initiative_head
     SET scan_watermark = $3::timestamptz,
         version = $4,
         updated_at = $5::timestamptz
     WHERE company_id = $1 AND mission_id = $2 AND version = $6
     RETURNING ${INITIATIVE_HEAD_COLUMNS}`,
    [
      params.companyId,
      params.missionId,
      params.scanWatermarkIso,
      params.expectedVersion + 1,
      params.updatedAtIso,
      params.expectedVersion,
    ],
  );
  if (headUpd.rows.length === 0) {
    throw new OpcError('CONFLICT_CAS', 'Initiative head CAS update conflicted');
  }
  return mapInitiativeHeadRow(headUpd.rows[0]!);
}

async function evaluateAndRecordOccurrenceInTx(params: {
  readonly tx: LockedCommandTx;
  readonly missionId: MissionId;
  readonly headRow: RawInitiativeHeadRow;
  readonly headRevision: number;
  readonly polRow: RawInitiativePolicyRevisionRow;
  readonly occurrenceKey: string;
  readonly payloadHash: string;
  readonly sourceKind: 'TIME' | 'EVENT';
  readonly slotAtIso: string | null;
  readonly eventId: string | null;
  readonly evidenceRef: string;
  readonly skippedCount: number;
  readonly effectiveNowMs: number;
  readonly effectiveNowIso: string;
  readonly effectiveNowSec: number;
  readonly sourceDepth: number;
  readonly ancestryIds: readonly MissionId[];
  readonly explicitMissionInAncestry: boolean;
  readonly currentAuthorized: boolean;
  readonly goalCurrent: boolean;
  readonly explicitBudgetAvailable: boolean;
}): Promise<{
  readonly outcome: Exclude<ProactiveOutcome, 'SKIPPED'>;
  readonly suppressionReason: string | null;
  readonly occurrence: InitiativeOccurrenceView;
}> {
  const rateHistory = await queryRateHistoryInTx(
    params.tx.client,
    params.tx.companyId,
    [params.missionId, ...params.ancestryIds],
    params.effectiveNowIso,
    params.polRow.window_seconds,
  );

  const validFromMs = parseTimestampColumn(
    params.polRow.valid_from,
    'initiative_policy_revision.valid_from',
  ).ms;
  const validUntilMs = parseTimestampColumn(
    params.polRow.valid_until,
    'initiative_policy_revision.valid_until',
  ).ms;
  const policyWindowValid =
    params.effectiveNowMs >= validFromMs && params.effectiveNowMs < validUntilMs;
  const liveBudgetOk = await resolveLiveBudgetAvailabilityInTx(
    params.tx.client,
    params.tx.companyId,
    params.polRow.budget_ref,
  );
  const productionEnabled =
    !params.tx.guard.stopped && params.headRow.enabled && policyWindowValid;
  const missionInAncestry =
    params.explicitMissionInAncestry || params.ancestryIds.includes(params.missionId);

  const decision = evaluateInitiativeSuppression({
    sourceDepth: params.sourceDepth,
    maxDepth: params.polRow.max_depth,
    missionInAncestry,
    currentAuthorized: params.currentAuthorized,
    goalCurrent: params.goalCurrent,
    budgetAvailable: params.explicitBudgetAvailable && liveBudgetOk,
    productionEnabled,
    recentAcceptedInWindow: rateHistory.recentAcceptedInWindow,
    maxPerWindow: params.polRow.max_per_window,
    lastAcceptedAtSec: rateHistory.lastAcceptedAtSec,
    nowSec: params.effectiveNowSec,
    cooldownSec: params.polRow.cooldown_seconds,
  });

  const suppressionReason = resolveDetailedSuppressionReason({
    decisionOutcome: decision.outcome,
    decisionReason: decision.reason,
    companyStopped: params.tx.guard.stopped,
    headEnabled: params.headRow.enabled,
    policyWindowValid,
  });

  const occurrence = await insertOccurrenceInTx({
    client: params.tx.client,
    companyId: params.tx.companyId,
    missionId: params.missionId,
    occurrenceKey: params.occurrenceKey,
    revision: params.headRevision,
    payloadHash: params.payloadHash,
    sourceKind: params.sourceKind,
    slotAtIso: params.slotAtIso,
    eventId: params.eventId,
    evidenceRef: params.evidenceRef,
    skippedCount: params.skippedCount,
    outcome: decision.outcome,
    recordedAtIso: params.effectiveNowIso,
  });

  return { outcome: decision.outcome, suppressionReason, occurrence };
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

async function executeProactiveWithStopFallback<TResult>(params: {
  readonly bus: CommandBus;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly payload: Record<string, unknown>;
  readonly resolveAuthContext: (tx: LockedCommandTx) => Promise<PartialAuthContextOverrides>;
  readonly handler: (
    tx: LockedCommandTx,
    setDeniedAudit: (entry: DeniedAuditEntry) => void,
  ) => Promise<{
    readonly result: TResult;
    readonly targetType: string;
    readonly targetId: string;
    readonly auditSummary: string;
    readonly events?: NonNullable<
      Awaited<ReturnType<Parameters<CommandBus['execute']>[0]['handler']>>['events']
    >;
  }>;
  readonly targetType: string;
  readonly targetId: string | null;
}): Promise<CommandExecutionResult<TResult>> {
  let errCommand: CoreCommandName = 'RouteOrgRequest';

  return await executeWithDeniedAudit(
    async (setDeniedAudit) => {
      let siblingReplayed = false;

      const wrappedHandler = async (
        tx: LockedCommandTx,
      ): Promise<CommandHandlerOutput<TResult>> => {
        const sibling = await checkSiblingCommandReceiptInTx<TResult>({
          tx,
          siblingOperations: ['RouteOrgRequest', 'ReconcileFact'],
          canonicalPayload: params.payload,
          targetType: params.targetType,
          targetId: params.targetId,
          setDeniedAudit,
        });
        if (sibling !== null) {
          siblingReplayed = true;
          return {
            result: sibling.replayedResult,
            targetType: params.targetType,
            targetId: params.targetId ?? tx.companyId,
            auditSummary: `Idempotently replayed ${sibling.sourceOperation} receipt under ${tx.command}`,
          };
        }

        return await params.handler(tx, setDeniedAudit);
      };

      let execResult: CommandExecutionResult<TResult>;
      try {
        execResult = await params.bus.execute<TResult>({
          command: 'RouteOrgRequest',
          companyId: params.companyId,
          actorPrincipalId: params.actorPrincipalId,
          idempotencyKey: params.idempotencyKey,
          payload: params.payload,
          deniedAuditTarget: {
            targetType: params.targetType,
            targetId: params.targetId,
            metadata: params.payload,
          },
          resolveAuthContext: params.resolveAuthContext,
          handler: wrappedHandler,
        });
      } catch (err) {
        if (!(err instanceof OpcError) || err.code !== 'COMPANY_STOPPED') {
          throw err;
        }
        try {
          errCommand = 'ReconcileFact';
          execResult = await params.bus.execute<TResult>({
            command: 'ReconcileFact',
            companyId: params.companyId,
            actorPrincipalId: params.actorPrincipalId,
            idempotencyKey: params.idempotencyKey,
            payload: params.payload,
            deniedAuditTarget: {
              targetType: params.targetType,
              targetId: params.targetId,
              metadata: params.payload,
            },
            resolveAuthContext: async (tx) => {
              const base = await params.resolveAuthContext(tx);
              return {
                ...base,
                resource: {
                  companyId: tx.companyId,
                  ...base.resource,
                  producerPrincipalId: EXTERNAL_SYSTEM_PRODUCER_SENTINEL,
                },
              };
            },
            handler: wrappedHandler,
          });
        } catch (reconcileErr) {
          if (
            reconcileErr instanceof OpcError &&
            reconcileErr.code === 'FORBIDDEN' &&
            reconcileErr.message.includes('Actor kind agent is not eligible')
          ) {
            errCommand = 'RouteOrgRequest';
            throw err;
          }
          throw reconcileErr;
        }
      }

      return siblingReplayed && !execResult.replayed
        ? { ...execResult, replayed: true }
        : execResult;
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
}

// ============================================================================
// Bounded Fixed-UTC Proactive Work Commands
// ============================================================================

/**
 * Publishes an immutable `opc.initiative_policy_revision` (`PublishCapability` — `human | service` only).
 * Initializes `opc.initiative_head` at `(revision = 0, version = 0, enabled = false)` on first revision
 * before advancing monotonically to `(revision = 1, version = 1, enabled = false)`.
 */
export async function publishInitiativePolicy(
  bus: CommandBus,
  input: PublishInitiativePolicyInput,
): Promise<CommandExecutionResult<PublishInitiativePolicyResult>> {
  const requestedMissionId =
    input.missionId !== undefined ? missionId(input.missionId) : null;
  const ownerPrincipal =
    input.ownerPrincipalId !== undefined
      ? principalId(input.ownerPrincipalId)
      : principalId(input.actorPrincipalId);
  const goalRef = assertNonEmptyText(input.goalRef, 'goalRef');
  const triggerRef = assertNonEmptyText(input.triggerRef, 'triggerRef');
  const budgetRef = assertNonEmptyText(input.budgetRef, 'budgetRef');
  const approvalRef = assertNonEmptyText(input.approvalRef, 'approvalRef');
  const validFrom = parseStrictIsoTimestamp(input.validFromIso, 'validFromIso');
  const validUntil = parseStrictIsoTimestamp(input.validUntilIso, 'validUntilIso');
  if (validUntil.ms <= validFrom.ms) {
    throw new OpcError('VALIDATION_ERROR', 'validUntilIso must be strictly after validFromIso', {
      validFromIso: validFrom.iso,
      validUntilIso: validUntil.iso,
    });
  }
  const anchorAt = parseStrictIsoTimestamp(input.anchorAtIso, 'anchorAtIso');
  const intervalSeconds = assertPgInt32(input.intervalSeconds, 'intervalSeconds', 1);
  const graceSeconds = assertPgInt32(input.graceSeconds, 'graceSeconds', 0);
  if (graceSeconds >= intervalSeconds) {
    throw new OpcError('VALIDATION_ERROR', 'graceSeconds must be strictly less than intervalSeconds', {
      graceSeconds,
      intervalSeconds,
    });
  }
  const misfirePolicy = assertValidEnum<ProactiveMisfirePolicy>(
    input.misfirePolicy,
    PROACTIVE_MISFIRE_SET,
    'misfirePolicy',
  );
  const maxPerWindow = assertPgInt32(input.maxPerWindow, 'maxPerWindow', 0);
  const windowSeconds = assertPgInt32(input.windowSeconds, 'windowSeconds', 1);
  const cooldownSeconds = assertPgInt32(input.cooldownSeconds, 'cooldownSeconds', 0);
  const maxDepth = assertPgInt32(input.maxDepth, 'maxDepth', 0);
  const activateRevision = input.activateRevision === true;

  const contentHash =
    assertOptionalSha256Hex(input.contentHash, 'contentHash') ??
    sha256CanonicalHex({
      ownerPrincipalId: ownerPrincipal,
      goalRef,
      triggerRef,
      budgetRef,
      approvalRef,
      validFromIso: validFrom.iso,
      validUntilIso: validUntil.iso,
      anchorAtIso: anchorAt.iso,
      intervalSeconds,
      graceSeconds,
      misfirePolicy,
      maxPerWindow,
      windowSeconds,
      cooldownSeconds,
      maxDepth,
    });

  const payload = {
    action: 'publish_initiative_policy',
    missionId: requestedMissionId,
    ownerPrincipalId: ownerPrincipal,
    goalRef,
    triggerRef,
    budgetRef,
    approvalRef,
    contentHash,
    validFromIso: validFrom.iso,
    validUntilIso: validUntil.iso,
    anchorAtIso: anchorAt.iso,
    intervalSeconds,
    graceSeconds,
    misfirePolicy,
    maxPerWindow,
    windowSeconds,
    cooldownSeconds,
    maxDepth,
    activateRevision,
  };

  return await executeWithDeniedAudit(
    async () =>
      await bus.execute<PublishInitiativePolicyResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload,
        deniedAuditTarget: {
          targetType: 'initiative_policy_revision',
          targetId: requestedMissionId,
          metadata: payload,
        },
        resolveAuthContext: async (tx) => {
          const refs: TenantLookupRef[] = [{ table: 'opc.principal', id: ownerPrincipal }];
          if (UUID_REGEX.test(budgetRef)) {
            refs.push(
              { table: 'opc.envelope', id: budgetRef },
              { table: 'opc.budget_account', id: budgetRef },
            );
          }
          return await buildNestedAuthContext(tx.client, tx.companyId, refs, [requestedMissionId]);
        },
        handler: async (tx) => {
          await verifyActivePrincipalInTx(tx.client, tx.companyId, ownerPrincipal, 'Owner principal');
          const targetMissionId = requestedMissionId ?? missionId(randomUUID());

          const headRes = await tx.client.query<RawInitiativeHeadRow>(
            `SELECT ${INITIATIVE_HEAD_COLUMNS}
             FROM opc.initiative_head
             WHERE company_id = $1 AND mission_id = $2
             FOR UPDATE`,
            [tx.companyId, targetMissionId],
          );
          const existingHead = headRes.rows[0];

          if (existingHead === undefined) {
            await tx.client.query(
              `INSERT INTO opc.initiative_head (
                 company_id, mission_id, revision, enabled, scan_watermark, version, updated_at
               ) VALUES ($1, $2, 0, false, $3::timestamptz, 0, $3::timestamptz)`,
              [tx.companyId, targetMissionId, tx.nowIso],
            );

            const policyInsertRes = await tx.client.query<RawInitiativePolicyRevisionRow>(
              `INSERT INTO opc.initiative_policy_revision (
                 company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
                 content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
                 max_per_window, window_seconds, cooldown_seconds, max_depth, recorded_at
               ) VALUES (
                 $1, $2, 1, $3, $4, $5, $6, $7,
                 $8, $9::timestamptz, $10::timestamptz, $11::timestamptz, $12, $13, $14,
                 $15, $16, $17, $18, $19::timestamptz
               )
               RETURNING ${POLICY_REVISION_COLUMNS}`,
              [
                tx.companyId,
                targetMissionId,
                ownerPrincipal,
                goalRef,
                triggerRef,
                budgetRef,
                approvalRef,
                contentHash,
                validFrom.iso,
                validUntil.iso,
                anchorAt.iso,
                intervalSeconds,
                graceSeconds,
                misfirePolicy,
                maxPerWindow,
                windowSeconds,
                cooldownSeconds,
                maxDepth,
                tx.nowIso,
              ],
            );

            const headUpdateRes = await tx.client.query<RawInitiativeHeadRow>(
              `UPDATE opc.initiative_head
               SET revision = 1,
                   version = 1,
                   enabled = false,
                   updated_at = $3::timestamptz
               WHERE company_id = $1 AND mission_id = $2 AND version = 0
               RETURNING ${INITIATIVE_HEAD_COLUMNS}`,
              [tx.companyId, targetMissionId, tx.nowIso],
            );
            const headView = mapInitiativeHeadRow(headUpdateRes.rows[0]!);
            const policyView = mapPolicyRevisionRow(policyInsertRes.rows[0]!);

            return {
              result: { policy: policyView, head: headView },
              targetType: 'initiative_policy_revision',
              targetId: `${targetMissionId}:rev1`,
              auditSummary: `Published initiative mission ${targetMissionId} revision 1`,
              events: [
                {
                  eventType: 'proactive.policy_published',
                  aggregateType: 'initiative_head',
                  aggregateId: targetMissionId,
                  correlationKey: targetMissionId,
                  payload: {
                    missionId: targetMissionId,
                    revision: policyView.revision,
                    contentHash: policyView.contentHash,
                    headRevision: headView.revision,
                    enabled: headView.enabled,
                  },
                },
              ],
            };
          }

          const headRev = parseSafeIntColumn(existingHead.revision, 'initiative_head.revision');
          const headVer = parseSafeIntColumn(existingHead.version, 'initiative_head.version');
          const maxRevRes = await tx.client.query<{ readonly max_rev: string | number }>(
            `SELECT COALESCE(MAX(revision), 0) AS max_rev
             FROM opc.initiative_policy_revision
             WHERE company_id = $1 AND mission_id = $2`,
            [tx.companyId, targetMissionId],
          );
          const prevMax = parseSafeIntColumn(
            maxRevRes.rows[0]?.max_rev ?? 0,
            'initiative_policy_revision.max_rev',
          );
          const nextRevision = prevMax + 1;

          if (activateRevision && headRev + 1 !== nextRevision) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot activate revision ${nextRevision} while head is at revision ${headRev}; advance intermediate revisions first`,
              { missionId: targetMissionId, headRevision: headRev, nextRevision },
            );
          }

          const policyInsertRes = await tx.client.query<RawInitiativePolicyRevisionRow>(
            `INSERT INTO opc.initiative_policy_revision (
               company_id, mission_id, revision, owner_principal_id, goal_ref, trigger_ref, budget_ref, approval_ref,
               content_hash, valid_from, valid_until, anchor_at, interval_seconds, grace_seconds, misfire_policy,
               max_per_window, window_seconds, cooldown_seconds, max_depth, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10::timestamptz, $11::timestamptz, $12::timestamptz, $13, $14, $15,
               $16, $17, $18, $19, $20::timestamptz
             )
             RETURNING ${POLICY_REVISION_COLUMNS}`,
            [
              tx.companyId,
              targetMissionId,
              nextRevision,
              ownerPrincipal,
              goalRef,
              triggerRef,
              budgetRef,
              approvalRef,
              contentHash,
              validFrom.iso,
              validUntil.iso,
              anchorAt.iso,
              intervalSeconds,
              graceSeconds,
              misfirePolicy,
              maxPerWindow,
              windowSeconds,
              cooldownSeconds,
              maxDepth,
              tx.nowIso,
            ],
          );

          let finalHead = mapInitiativeHeadRow(existingHead);
          if (activateRevision) {
            const headUpdateRes = await tx.client.query<RawInitiativeHeadRow>(
              `UPDATE opc.initiative_head
               SET revision = $3,
                   version = $4,
                   updated_at = $5::timestamptz
               WHERE company_id = $1 AND mission_id = $2 AND version = $6
               RETURNING ${INITIATIVE_HEAD_COLUMNS}`,
              [tx.companyId, targetMissionId, nextRevision, headVer + 1, tx.nowIso, headVer],
            );
            if (headUpdateRes.rows.length === 0) {
              throw new OpcError('CONFLICT_CAS', 'Initiative head CAS update conflicted');
            }
            finalHead = mapInitiativeHeadRow(headUpdateRes.rows[0]!);
          }

          const policyView = mapPolicyRevisionRow(policyInsertRes.rows[0]!);
          return {
            result: { policy: policyView, head: finalHead },
            targetType: 'initiative_policy_revision',
            targetId: `${targetMissionId}:rev${nextRevision}`,
            auditSummary: `Published initiative mission ${targetMissionId} revision ${nextRevision} (activated=${String(activateRevision)})`,
            events: [
              {
                eventType: 'proactive.policy_published',
                aggregateType: 'initiative_head',
                aggregateId: targetMissionId,
                correlationKey: targetMissionId,
                payload: {
                  missionId: targetMissionId,
                  revision: policyView.revision,
                  contentHash: policyView.contentHash,
                  headRevision: finalHead.revision,
                  enabled: finalHead.enabled,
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
          targetType: 'initiative_policy_revision',
          targetId: requestedMissionId,
          reason: error.message,
          metadata: payload,
        };
      }
      return null;
    },
  );
}

/**
 * Toggles an initiative head (`enabled` / monotonic `targetRevision`) with CAS `expectedVersion` (`PublishCapability`).
 * On activation (`enabled: true`), advances `scan_watermark = GREATEST(scan_watermark, COALESCE($watermarkIso, tx.nowIso))`
 * so enabling NEVER retroactively bursts old pre-activation slots.
 */
export async function toggleInitiativeHead(
  bus: CommandBus,
  input: ToggleInitiativeHeadInput,
): Promise<CommandExecutionResult<InitiativeHeadView>> {
  const targetMissionId = missionId(input.missionId);
  const expectedVersion = assertNonNegativeSafeInt(input.expectedVersion, 'expectedVersion');
  if (typeof input.enabled !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'enabled must be a boolean');
  }
  const targetRevision =
    input.targetRevision !== undefined
      ? assertPositiveSafeInt(input.targetRevision, 'targetRevision')
      : null;
  const watermarkParsed = parseOptionalStrictIsoTimestamp(input.watermarkIso, 'watermarkIso');

  const payload = {
    action: 'toggle_initiative_head',
    missionId: targetMissionId,
    expectedVersion,
    enabled: input.enabled,
    targetRevision,
    watermarkIso: watermarkParsed?.iso ?? null,
  };

  return await executeWithDeniedAudit(
    async () =>
      await bus.execute<InitiativeHeadView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload,
        deniedAuditTarget: {
          targetType: 'initiative_head',
          targetId: targetMissionId,
          metadata: payload,
        },
        resolveAuthContext: async (tx) =>
          await buildNestedAuthContext(tx.client, tx.companyId, [], [targetMissionId]),
        handler: async (tx) => {
          const headRes = await tx.client.query<RawInitiativeHeadRow>(
            `SELECT ${INITIATIVE_HEAD_COLUMNS}
             FROM opc.initiative_head
             WHERE company_id = $1 AND mission_id = $2
             FOR UPDATE`,
            [tx.companyId, targetMissionId],
          );
          const currentHead = headRes.rows[0];
          if (currentHead === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative mission not found or access denied');
          }

          const currentVersion = parseSafeIntColumn(currentHead.version, 'initiative_head.version');
          assertExpectedVersionMatch('InitiativeHead', targetMissionId, expectedVersion, currentVersion);

          const currentRevision = parseSafeIntColumn(currentHead.revision, 'initiative_head.revision');
          const nextRevision = targetRevision ?? currentRevision;
          if (nextRevision !== currentRevision && nextRevision !== currentRevision + 1) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Initiative head revision must remain ${currentRevision} or advance to ${currentRevision + 1} (got ${nextRevision})`,
              { missionId: targetMissionId, currentRevision, targetRevision: nextRevision },
            );
          }
          if (input.enabled && nextRevision < 1) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              'Cannot enable initiative head without a published policy revision >= 1',
            );
          }

          if (nextRevision >= 1) {
            const polCheck = await tx.client.query<{ readonly revision: string | number }>(
              `SELECT revision
               FROM opc.initiative_policy_revision
               WHERE company_id = $1 AND mission_id = $2 AND revision = $3`,
              [tx.companyId, targetMissionId, nextRevision],
            );
            if (polCheck.rows.length === 0) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                `Initiative policy revision ${nextRevision} does not exist`,
              );
            }
          }

          const currentWatermark = parseTimestampColumn(
            currentHead.scan_watermark,
            'initiative_head.scan_watermark',
          );
          let nextWatermarkIso = currentWatermark.iso;
          if (input.enabled) {
            const candidateMs = watermarkParsed?.ms ?? tx.nowMs;
            nextWatermarkIso =
              candidateMs > currentWatermark.ms
                ? new Date(candidateMs).toISOString()
                : currentWatermark.iso;
          } else if (watermarkParsed !== null && watermarkParsed.ms > currentWatermark.ms) {
            nextWatermarkIso = watermarkParsed.iso;
          }

          const updateRes = await tx.client.query<RawInitiativeHeadRow>(
            `UPDATE opc.initiative_head
             SET revision = $3,
                 enabled = $4,
                 scan_watermark = $5::timestamptz,
                 version = $6,
                 updated_at = $7::timestamptz
             WHERE company_id = $1 AND mission_id = $2 AND version = $8
             RETURNING ${INITIATIVE_HEAD_COLUMNS}`,
            [
              tx.companyId,
              targetMissionId,
              nextRevision,
              input.enabled,
              nextWatermarkIso,
              currentVersion + 1,
              tx.nowIso,
              expectedVersion,
            ],
          );
          if (updateRes.rows.length === 0) {
            throw new OpcError('CONFLICT_CAS', 'Initiative head CAS update conflicted');
          }
          const view = mapInitiativeHeadRow(updateRes.rows[0]!);

          return {
            result: view,
            targetType: 'initiative_head',
            targetId: targetMissionId,
            auditSummary: `Toggled initiative ${targetMissionId} enabled=${String(view.enabled)} rev=${view.revision} watermark=${view.scanWatermarkIso}`,
            events: [
              {
                eventType: 'proactive.head_toggled',
                aggregateType: 'initiative_head',
                aggregateId: targetMissionId,
                correlationKey: targetMissionId,
                payload: {
                  missionId: targetMissionId,
                  revision: view.revision,
                  enabled: view.enabled,
                  scanWatermarkIso: view.scanWatermarkIso,
                  version: view.version,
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
          targetType: 'initiative_head',
          targetId: targetMissionId,
          reason: error.message,
          metadata: payload,
        };
      }
      return null;
    },
  );
}

/**
 * Scans at most ONE fixed-UTC slot for a proactive mission (`RouteOrgRequest` when running;
 * `ReconcileFact` fallback for `human | service` when company is stopped to record `SUPPRESSED_POLICY`
 * without ever creating a candidate or task).
 */
export async function scanProactiveUtcSlot(
  bus: CommandBus,
  input: ScanProactiveUtcSlotInput,
): Promise<CommandExecutionResult<ScanProactiveUtcSlotResult>> {
  const targetMissionId = missionId(input.missionId);
  const nowParsed = parseOptionalStrictIsoTimestamp(input.nowIso, 'nowIso');
  const sourceDepth =
    input.sourceDepth !== undefined
      ? assertNonNegativeSafeInt(input.sourceDepth, 'sourceDepth')
      : 0;
  const ancestryIds = (input.lineageAncestryMissionIds ?? []).map((id) => missionId(id));
  const explicitMissionInAncestry = input.missionInAncestry === true;
  const currentAuthorized = input.currentAuthorized !== false;
  const goalCurrent = input.goalCurrent !== false;
  const explicitBudgetAvailable = input.budgetAvailable !== false;
  const evidenceRef =
    input.evidenceRef !== undefined
      ? assertNonEmptyText(input.evidenceRef, 'evidenceRef')
      : 'proactive:utc-scan';
  const validatedPayload = validateOptionalPlainPayload(input.payload);
  const explicitPayloadHash = assertOptionalSha256Hex(input.payloadHash, 'payloadHash');

  const busPayload = {
    action: 'scan_proactive_utc_slot',
    missionId: targetMissionId,
    nowIso: nowParsed?.iso ?? null,
    sourceDepth,
    ancestryIds,
    explicitMissionInAncestry,
    currentAuthorized,
    goalCurrent,
    explicitBudgetAvailable,
    evidenceRef,
    payloadHash: explicitPayloadHash,
    payloadDigest: validatedPayload !== null ? sha256CanonicalHex(validatedPayload) : null,
  };

  return await executeProactiveWithStopFallback<ScanProactiveUtcSlotResult>({
    bus,
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: busPayload,
    targetType: 'initiative_occurrence',
    targetId: targetMissionId,
    resolveAuthContext: async (tx) =>
      await buildNestedAuthContext(tx.client, tx.companyId, [], [targetMissionId, ...ancestryIds]),
    handler: async (tx, setDeniedAudit) => {
      const headRes = await tx.client.query<RawInitiativeHeadRow>(
        `SELECT ${INITIATIVE_HEAD_COLUMNS}
         FROM opc.initiative_head
         WHERE company_id = $1 AND mission_id = $2
         FOR UPDATE`,
        [tx.companyId, targetMissionId],
      );
      const headRow = headRes.rows[0];
      if (headRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative mission not found or access denied');
      }
      const headRevision = parseSafeIntColumn(headRow.revision, 'initiative_head.revision');
      const headVersion = parseSafeIntColumn(headRow.version, 'initiative_head.version');
      if (headRevision < 1) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Initiative mission has no active policy revision',
          { missionId: targetMissionId },
        );
      }

      const polRes = await tx.client.query<RawInitiativePolicyRevisionRow>(
        `SELECT ${POLICY_REVISION_COLUMNS}
         FROM opc.initiative_policy_revision
         WHERE company_id = $1 AND mission_id = $2 AND revision = $3`,
        [tx.companyId, targetMissionId, headRevision],
      );
      const polRow = polRes.rows[0];
      if (polRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative policy revision not found');
      }

      const watermarkParsed = parseTimestampColumn(
        headRow.scan_watermark,
        'initiative_head.scan_watermark',
      );
      const scanNowMs = nowParsed?.ms ?? tx.nowMs;
      const scanNowIso = nowParsed?.iso ?? tx.nowIso;
      const scanNowSec = nowParsed?.sec ?? Math.floor(tx.nowMs / 1000);
      const watermarkSec = Math.floor(watermarkParsed.ms / 1000);

      if (scanNowMs < watermarkParsed.ms) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Clock rollback detected: scan timestamp precedes scan_watermark',
          { scanNowIso, scanWatermarkIso: watermarkParsed.iso },
        );
      }

      const anchorParsed = parseTimestampColumn(
        polRow.anchor_at,
        'initiative_policy_revision.anchor_at',
      );
      const anchorSec = Math.floor(anchorParsed.ms / 1000);
      const due = computeDueUtcSlot({
        anchorSec,
        intervalSec: polRow.interval_seconds,
        graceSec: polRow.grace_seconds,
        watermarkSec,
        nowSec: scanNowSec,
        misfire: polRow.misfire_policy,
      });

      // Re-scan at exact same watermark timestamp: return historical slot receipt ONLY if
      // that slot occurrence was recorded at this exact scan timestamp.
      if (
        due.selectedSlotSec === null &&
        due.skippedCount === 0 &&
        scanNowMs === watermarkParsed.ms
      ) {
        const anchorBig = BigInt(anchorSec);
        const intervalBig = BigInt(polRow.interval_seconds);
        const lastSlotAtOrBeforeSec = Number(
          anchorBig + floorDivBigInt(BigInt(scanNowSec) - anchorBig, intervalBig) * intervalBig,
        );
        if (lastSlotAtOrBeforeSec >= anchorSec) {
          const candidateSlotIso = new Date(lastSlotAtOrBeforeSec * 1000).toISOString();
          const candidateKey = `utc:${candidateSlotIso}`;
          const recordedAtCheckRes = await tx.client.query<{
            readonly recorded_at: Date | string;
          }>(
            `SELECT recorded_at
             FROM opc.initiative_occurrence
             WHERE company_id = $1 AND mission_id = $2 AND occurrence_key = $3
             LIMIT 1`,
            [tx.companyId, targetMissionId, candidateKey],
          );
          const recordedAtRow = recordedAtCheckRes.rows[0];
          const matchesExactScanWatermark =
            recordedAtRow !== undefined &&
            parseTimestampColumn(recordedAtRow.recorded_at, 'initiative_occurrence.recorded_at')
              .iso === scanNowIso;

          if (matchesExactScanWatermark) {
            const candidatePayloadHash =
              explicitPayloadHash ??
              sha256CanonicalHex({
                missionId: targetMissionId,
                sourceKind: 'TIME',
                slotAtIso: candidateSlotIso,
                evidenceRef,
                ...(validatedPayload !== null ? { payload: validatedPayload } : {}),
              });
            const existingDup = await checkExistingOccurrenceInTx({
              client: tx.client,
              companyId: tx.companyId,
              actorPrincipalId: tx.actor.principalId,
              operation: tx.command,
              missionId: targetMissionId,
              occurrenceKey: candidateKey,
              slotAtIso: candidateSlotIso,
              eventId: null,
              evidenceRef,
              payloadHash: candidatePayloadHash,
              setDeniedAudit,
            });
            if (existingDup !== null) {
              const dupResult: ScanProactiveUtcSlotResult = {
                duplicate: true,
                historicalReceiptOnly: true,
                outcome: existingDup.outcome,
                selectedSlotIso: existingDup.outcome === 'SKIPPED' ? null : existingDup.slotAtIso,
                skippedCount: existingDup.skippedCount,
                suppressionReason:
                  existingDup.outcome === 'SKIPPED' ? 'misfire_skip_grace_elapsed' : null,
                occurrence: existingDup,
                head: mapInitiativeHeadRow(headRow),
              };
              return {
                result: dupResult,
                targetType: 'initiative_occurrence',
                targetId: `${targetMissionId}:${existingDup.occurrenceKey}`,
                auditSummary: `Idempotently returned historical proactive UTC slot ${existingDup.occurrenceKey}`,
              };
            }
          }
        }
      }

      if (due.selectedSlotSec === null && due.skippedCount === 0) {
        const updatedHead = await advanceInitiativeWatermarkInTx({
          client: tx.client,
          companyId: tx.companyId,
          missionId: targetMissionId,
          scanWatermarkIso: scanNowIso,
          expectedVersion: headVersion,
          updatedAtIso: tx.nowIso,
        });
        const noDueResult: ScanProactiveUtcSlotResult = {
          duplicate: false,
          historicalReceiptOnly: false,
          outcome: 'NO_DUE_SLOT',
          selectedSlotIso: null,
          skippedCount: 0,
          suppressionReason: null,
          occurrence: null,
          head: updatedHead,
        };
        return {
          result: noDueResult,
          targetType: 'initiative_head',
          targetId: targetMissionId,
          auditSummary: `Scanned proactive mission ${targetMissionId} at ${scanNowIso}: NO_DUE_SLOT`,
        };
      }

      if (due.selectedSlotSec === null && due.skippedCount > 0) {
        const anchorBig = BigInt(anchorSec);
        const intervalBig = BigInt(polRow.interval_seconds);
        const lastSkippedSlotSec = Number(
          anchorBig + floorDivBigInt(BigInt(scanNowSec) - anchorBig, intervalBig) * intervalBig,
        );
        const lastSkippedSlotIso = new Date(lastSkippedSlotSec * 1000).toISOString();
        const skipKey = `utc:${lastSkippedSlotIso}`;
        const skipPayloadHash =
          explicitPayloadHash ??
          sha256CanonicalHex({
            missionId: targetMissionId,
            sourceKind: 'TIME',
            slotAtIso: lastSkippedSlotIso,
            evidenceRef,
            ...(validatedPayload !== null ? { payload: validatedPayload } : {}),
          });

        const existingSkipDup = await checkExistingOccurrenceInTx({
          client: tx.client,
          companyId: tx.companyId,
          actorPrincipalId: tx.actor.principalId,
          operation: tx.command,
          missionId: targetMissionId,
          occurrenceKey: skipKey,
          slotAtIso: lastSkippedSlotIso,
          eventId: null,
          evidenceRef,
          payloadHash: skipPayloadHash,
          setDeniedAudit,
        });
        if (existingSkipDup !== null) {
          const dupResult: ScanProactiveUtcSlotResult = {
            duplicate: true,
            historicalReceiptOnly: true,
            outcome: existingSkipDup.outcome,
            selectedSlotIso: null,
            skippedCount: existingSkipDup.skippedCount,
            suppressionReason: 'misfire_skip_grace_elapsed',
            occurrence: existingSkipDup,
            head: mapInitiativeHeadRow(headRow),
          };
          return {
            result: dupResult,
            targetType: 'initiative_occurrence',
            targetId: `${targetMissionId}:${existingSkipDup.occurrenceKey}`,
            auditSummary: `Idempotently returned historical SKIPPED slot ${skipKey}`,
          };
        }

        const insertedSkip = await insertOccurrenceInTx({
          client: tx.client,
          companyId: tx.companyId,
          missionId: targetMissionId,
          occurrenceKey: skipKey,
          revision: headRevision,
          payloadHash: skipPayloadHash,
          sourceKind: 'TIME',
          slotAtIso: lastSkippedSlotIso,
          eventId: null,
          evidenceRef,
          skippedCount: due.skippedCount,
          outcome: 'SKIPPED',
          recordedAtIso: scanNowIso,
        });

        const updatedHead = await advanceInitiativeWatermarkInTx({
          client: tx.client,
          companyId: tx.companyId,
          missionId: targetMissionId,
          scanWatermarkIso: scanNowIso,
          expectedVersion: headVersion,
          updatedAtIso: tx.nowIso,
        });

        const skipResult: ScanProactiveUtcSlotResult = {
          duplicate: false,
          historicalReceiptOnly: false,
          outcome: 'SKIPPED',
          selectedSlotIso: null,
          skippedCount: due.skippedCount,
          suppressionReason: 'misfire_skip_grace_elapsed',
          occurrence: insertedSkip,
          head: updatedHead,
        };

        return {
          result: skipResult,
          targetType: 'initiative_occurrence',
          targetId: `${targetMissionId}:${skipKey}`,
          auditSummary: `Scanned proactive mission ${targetMissionId} (${skipKey}): SKIPPED (skippedCount=${due.skippedCount})`,
          events: [
            {
              eventType: 'proactive.slot_scanned',
              aggregateType: 'initiative_head',
              aggregateId: targetMissionId,
              correlationKey: targetMissionId,
              payload: {
                missionId: targetMissionId,
                occurrenceKey: skipKey,
                revision: headRevision,
                outcome: 'SKIPPED',
                selectedSlotIso: null,
                skippedCount: due.skippedCount,
                suppressionReason: 'misfire_skip_grace_elapsed',
              },
            },
          ],
        };
      }

      const selectedSlotIso = new Date(due.selectedSlotSec! * 1000).toISOString();
      const occurrenceKey = `utc:${selectedSlotIso}`;
      const payloadHash =
        explicitPayloadHash ??
        sha256CanonicalHex({
          missionId: targetMissionId,
          sourceKind: 'TIME',
          slotAtIso: selectedSlotIso,
          evidenceRef,
          ...(validatedPayload !== null ? { payload: validatedPayload } : {}),
        });

      const existingSlotDup = await checkExistingOccurrenceInTx({
        client: tx.client,
        companyId: tx.companyId,
        actorPrincipalId: tx.actor.principalId,
        operation: tx.command,
        missionId: targetMissionId,
        occurrenceKey,
        slotAtIso: selectedSlotIso,
        eventId: null,
        evidenceRef,
        payloadHash,
        setDeniedAudit,
      });
      if (existingSlotDup !== null) {
        const dupResult: ScanProactiveUtcSlotResult = {
          duplicate: true,
          historicalReceiptOnly: true,
          outcome: existingSlotDup.outcome,
          selectedSlotIso:
            existingSlotDup.outcome === 'SKIPPED' ? null : existingSlotDup.slotAtIso,
          skippedCount: existingSlotDup.skippedCount,
          suppressionReason:
            existingSlotDup.outcome === 'SKIPPED' ? 'misfire_skip_grace_elapsed' : null,
          occurrence: existingSlotDup,
          head: mapInitiativeHeadRow(headRow),
        };
        return {
          result: dupResult,
          targetType: 'initiative_occurrence',
          targetId: `${targetMissionId}:${existingSlotDup.occurrenceKey}`,
          auditSummary: `Idempotently returned historical proactive slot ${occurrenceKey}`,
        };
      }

      const evaluated = await evaluateAndRecordOccurrenceInTx({
        tx,
        missionId: targetMissionId,
        headRow,
        headRevision,
        polRow,
        occurrenceKey,
        payloadHash,
        sourceKind: 'TIME',
        slotAtIso: selectedSlotIso,
        eventId: null,
        evidenceRef,
        skippedCount: due.skippedCount,
        effectiveNowMs: scanNowMs,
        effectiveNowIso: scanNowIso,
        effectiveNowSec: scanNowSec,
        sourceDepth,
        ancestryIds,
        explicitMissionInAncestry,
        currentAuthorized,
        goalCurrent,
        explicitBudgetAvailable,
      });

      const updatedHead = await advanceInitiativeWatermarkInTx({
        client: tx.client,
        companyId: tx.companyId,
        missionId: targetMissionId,
        scanWatermarkIso: scanNowIso,
        expectedVersion: headVersion,
        updatedAtIso: tx.nowIso,
      });

      const scanResult: ScanProactiveUtcSlotResult = {
        duplicate: false,
        historicalReceiptOnly: false,
        outcome: evaluated.outcome,
        selectedSlotIso,
        skippedCount: due.skippedCount,
        suppressionReason: evaluated.suppressionReason,
        occurrence: evaluated.occurrence,
        head: updatedHead,
      };

      return {
        result: scanResult,
        targetType: 'initiative_occurrence',
        targetId: `${targetMissionId}:${occurrenceKey}`,
        auditSummary: `Scanned proactive mission ${targetMissionId} (${occurrenceKey}): ${evaluated.outcome} (skippedCount=${due.skippedCount})`,
        events: [
          {
            eventType: 'proactive.slot_scanned',
            aggregateType: 'initiative_head',
            aggregateId: targetMissionId,
            correlationKey: targetMissionId,
            payload: {
              missionId: targetMissionId,
              occurrenceKey,
              revision: headRevision,
              outcome: evaluated.outcome,
              selectedSlotIso,
              skippedCount: due.skippedCount,
              suppressionReason: evaluated.suppressionReason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Records an event-driven proactive occurrence bound to a verified `opc.outbox_event(company_id, id)`
 * (`RouteOrgRequest` when running; `ReconcileFact` fallback for `human | service` when stopped).
 * Applies identical deduplication and `evaluateInitiativeSuppression` precedence across all revisions.
 */
export async function recordProactiveEventOccurrence(
  bus: CommandBus,
  input: RecordProactiveEventOccurrenceInput,
): Promise<CommandExecutionResult<RecordProactiveEventOccurrenceResult>> {
  const targetMissionId = missionId(input.missionId);
  const validEventId = assertUuidString(input.eventId, 'eventId');
  const nowParsed = parseOptionalStrictIsoTimestamp(input.nowIso, 'nowIso');
  const sourceDepth =
    input.sourceDepth !== undefined
      ? assertNonNegativeSafeInt(input.sourceDepth, 'sourceDepth')
      : 0;
  const ancestryIds = (input.lineageAncestryMissionIds ?? []).map((id) => missionId(id));
  const explicitMissionInAncestry = input.missionInAncestry === true;
  const currentAuthorized = input.currentAuthorized !== false;
  const goalCurrent = input.goalCurrent !== false;
  const explicitBudgetAvailable = input.budgetAvailable !== false;
  const evidenceRef =
    input.evidenceRef !== undefined
      ? assertNonEmptyText(input.evidenceRef, 'evidenceRef')
      : `event:${validEventId}`;
  const validatedPayload = validateOptionalPlainPayload(input.payload);
  const explicitPayloadHash = assertOptionalSha256Hex(input.payloadHash, 'payloadHash');

  const occurrenceKey = `event:${validEventId}`;
  const payloadHash =
    explicitPayloadHash ??
    sha256CanonicalHex({
      missionId: targetMissionId,
      sourceKind: 'EVENT',
      eventId: validEventId,
      evidenceRef,
      ...(validatedPayload !== null ? { payload: validatedPayload } : {}),
    });

  const busPayload = {
    action: 'record_proactive_event_occurrence',
    missionId: targetMissionId,
    eventId: validEventId,
    nowIso: nowParsed?.iso ?? null,
    sourceDepth,
    ancestryIds,
    explicitMissionInAncestry,
    currentAuthorized,
    goalCurrent,
    explicitBudgetAvailable,
    evidenceRef,
    payloadHash,
    payloadDigest: validatedPayload !== null ? sha256CanonicalHex(validatedPayload) : null,
  };

  return await executeProactiveWithStopFallback<RecordProactiveEventOccurrenceResult>({
    bus,
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: busPayload,
    targetType: 'initiative_occurrence',
    targetId: `${targetMissionId}:${occurrenceKey}`,
    resolveAuthContext: async (tx) =>
      await buildNestedAuthContext(
        tx.client,
        tx.companyId,
        [{ table: 'opc.outbox_event', id: validEventId }],
        [targetMissionId, ...ancestryIds],
      ),
    handler: async (tx, setDeniedAudit) => {
      const headRes = await tx.client.query<RawInitiativeHeadRow>(
        `SELECT ${INITIATIVE_HEAD_COLUMNS}
         FROM opc.initiative_head
         WHERE company_id = $1 AND mission_id = $2
         FOR UPDATE`,
        [tx.companyId, targetMissionId],
      );
      const headRow = headRes.rows[0];
      if (headRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative mission not found or access denied');
      }
      const headRevision = parseSafeIntColumn(headRow.revision, 'initiative_head.revision');
      if (headRevision < 1) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Initiative mission has no active policy revision',
          { missionId: targetMissionId },
        );
      }

      const evtRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.outbox_event
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validEventId],
      );
      if (evtRes.rows.length === 0) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Outbox event not found or access denied');
      }

      const polRes = await tx.client.query<RawInitiativePolicyRevisionRow>(
        `SELECT ${POLICY_REVISION_COLUMNS}
         FROM opc.initiative_policy_revision
         WHERE company_id = $1 AND mission_id = $2 AND revision = $3`,
        [tx.companyId, targetMissionId, headRevision],
      );
      const polRow = polRes.rows[0];
      if (polRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative policy revision not found');
      }

      const existingDup = await checkExistingOccurrenceInTx({
        client: tx.client,
        companyId: tx.companyId,
        actorPrincipalId: tx.actor.principalId,
        operation: tx.command,
        missionId: targetMissionId,
        occurrenceKey,
        slotAtIso: null,
        eventId: validEventId,
        evidenceRef,
        payloadHash,
        setDeniedAudit,
      });
      if (existingDup !== null) {
        const dupResult: RecordProactiveEventOccurrenceResult = {
          duplicate: true,
          historicalReceiptOnly: true,
          outcome: existingDup.outcome,
          suppressionReason: null,
          occurrence: existingDup,
        };
        return {
          result: dupResult,
          targetType: 'initiative_occurrence',
          targetId: `${targetMissionId}:${existingDup.occurrenceKey}`,
          auditSummary: `Idempotently returned historical proactive event occurrence ${occurrenceKey}`,
        };
      }

      const effectiveNowMs = nowParsed?.ms ?? tx.nowMs;
      const effectiveNowIso = nowParsed?.iso ?? tx.nowIso;
      const effectiveNowSec = nowParsed?.sec ?? Math.floor(tx.nowMs / 1000);

      const evaluated = await evaluateAndRecordOccurrenceInTx({
        tx,
        missionId: targetMissionId,
        headRow,
        headRevision,
        polRow,
        occurrenceKey,
        payloadHash,
        sourceKind: 'EVENT',
        slotAtIso: null,
        eventId: validEventId,
        evidenceRef,
        skippedCount: 0,
        effectiveNowMs,
        effectiveNowIso,
        effectiveNowSec,
        sourceDepth,
        ancestryIds,
        explicitMissionInAncestry,
        currentAuthorized,
        goalCurrent,
        explicitBudgetAvailable,
      });

      const result: RecordProactiveEventOccurrenceResult = {
        duplicate: false,
        historicalReceiptOnly: false,
        outcome: evaluated.outcome,
        suppressionReason: evaluated.suppressionReason,
        occurrence: evaluated.occurrence,
      };

      return {
        result,
        targetType: 'initiative_occurrence',
        targetId: `${targetMissionId}:${occurrenceKey}`,
        auditSummary: `Recorded proactive event occurrence ${occurrenceKey}: ${evaluated.outcome}`,
        events: [
          {
            eventType: 'proactive.event_recorded',
            aggregateType: 'initiative_head',
            aggregateId: targetMissionId,
            correlationKey: targetMissionId,
            payload: {
              missionId: targetMissionId,
              occurrenceKey,
              eventId: validEventId,
              revision: headRevision,
              outcome: evaluated.outcome,
              suppressionReason: evaluated.suppressionReason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Explicitly binds an authorized `opc.task` (creating a new `DRAFT` task or binding an existing unbound task)
 * to a `PROPOSAL_CANDIDATE_ONLY` proactive occurrence (`PublishCapability` — `human | service` only).
 * Rejects `SUPPRESSED_*` and `SKIPPED` occurrences with `INVALID_STATE_TRANSITION` + durable `DENY` audit.
 */
export async function bindInitiativeTask(
  bus: CommandBus,
  input: BindInitiativeTaskInput,
): Promise<CommandExecutionResult<InitiativeTaskBindingView>> {
  const targetMissionId = missionId(input.missionId);
  const occurrenceKey = assertNonEmptyText(input.occurrenceKey, 'occurrenceKey');
  const approvalRef = assertNonEmptyText(input.approvalRef, 'approvalRef');
  const requestedTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;
  const requestedOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : input.orgId;
  const requestedEnvelopeId =
    input.envelopeId !== undefined && input.envelopeId !== null
      ? envelopeId(input.envelopeId)
      : null;
  const explicitTitle =
    input.title !== undefined ? assertNonEmptyText(input.title, 'title') : undefined;
  const shouldCreateTask = requestedTaskId === null || explicitTitle !== undefined;
  const explicitGoal =
    input.goal !== undefined ? assertNonEmptyText(input.goal, 'goal') : undefined;
  const acceptanceCriteria = input.acceptanceCriteria ?? [];
  if (!Array.isArray(acceptanceCriteria)) {
    throw new OpcError('VALIDATION_ERROR', 'acceptanceCriteria must be an array');
  }
  const acceptanceCriteriaJson = canonicalizeJson(acceptanceCriteria);
  const priority =
    input.priority !== undefined ? assertSignedPgInt32(input.priority, 'priority') : 0;

  const payload = {
    action: 'bind_initiative_task',
    missionId: targetMissionId,
    occurrenceKey,
    approvalRef,
    taskId: requestedTaskId,
    orgId: requestedOrgId ?? null,
    envelopeId: requestedEnvelopeId,
    title: explicitTitle ?? null,
    goal: explicitGoal ?? null,
    acceptanceCriteria,
    priority,
    shouldCreateTask,
  };

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<InitiativeTaskBindingView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload,
        deniedAuditTarget: {
          targetType: 'initiative_task_binding',
          targetId: `${targetMissionId}:${occurrenceKey}`,
          metadata: payload,
        },
        resolveAuthContext: async (tx) =>
          await buildNestedAuthContext(
            tx.client,
            tx.companyId,
            [
              { table: 'opc.task', id: requestedTaskId },
              { table: 'opc.organization', id: requestedOrgId },
              { table: 'opc.envelope', id: requestedEnvelopeId },
            ],
            [targetMissionId],
          ),
        handler: async (tx) => {
          let boundTaskId: TaskId;
          let createdTask = false;

          if (!shouldCreateTask && requestedTaskId !== null) {
            // Canonical PG lock order: opc.task -> opc.initiative_head
            const taskRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.task
               WHERE company_id = $1 AND id = $2
               FOR UPDATE`,
              [tx.companyId, requestedTaskId],
            );
            if (taskRes.rows.length === 0) {
              throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
            }
            boundTaskId = requestedTaskId;
          } else {
            boundTaskId = requestedTaskId ?? taskId(randomUUID());
          }

          const headRes = await tx.client.query<RawInitiativeHeadRow>(
            `SELECT ${INITIATIVE_HEAD_COLUMNS}
             FROM opc.initiative_head
             WHERE company_id = $1 AND mission_id = $2
             FOR UPDATE`,
            [tx.companyId, targetMissionId],
          );
          if (headRes.rows.length === 0) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative mission not found or access denied');
          }

          const occRes = await tx.client.query<RawInitiativeOccurrenceRow>(
            `SELECT ${INITIATIVE_OCCURRENCE_COLUMNS}
             FROM opc.initiative_occurrence
             WHERE company_id = $1 AND mission_id = $2 AND occurrence_key = $3`,
            [tx.companyId, targetMissionId, occurrenceKey],
          );
          const occRow = occRes.rows[0];
          if (occRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Initiative occurrence not found or access denied');
          }

          if (occRow.outcome !== 'PROPOSAL_CANDIDATE_ONLY') {
            const reason = `Cannot bind task to proactive occurrence in ${occRow.outcome} state`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'initiative_task_binding',
              targetId: `${targetMissionId}:${occurrenceKey}`,
              reason,
              metadata: {
                missionId: targetMissionId,
                occurrenceKey,
                outcome: occRow.outcome,
              },
            });
            throw new OpcError('INVALID_STATE_TRANSITION', reason, {
              missionId: targetMissionId,
              occurrenceKey,
              outcome: occRow.outcome,
            });
          }

          const existingOccBind = await tx.client.query<{ readonly task_id: string }>(
            `SELECT task_id
             FROM opc.initiative_task_binding
             WHERE company_id = $1 AND mission_id = $2 AND occurrence_key = $3`,
            [tx.companyId, targetMissionId, occurrenceKey],
          );
          if (existingOccBind.rows.length > 0) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Initiative occurrence already has a bound task',
              {
                missionId: targetMissionId,
                occurrenceKey,
                existingTaskId: existingOccBind.rows[0]!.task_id,
              },
            );
          }

          const polRes = await tx.client.query<{
            readonly owner_principal_id: string;
            readonly goal_ref: string;
          }>(
            `SELECT owner_principal_id, goal_ref
             FROM opc.initiative_policy_revision
             WHERE company_id = $1 AND mission_id = $2 AND revision = $3`,
            [tx.companyId, targetMissionId, occRow.revision],
          );
          const polRow = polRes.rows[0];

          if (!shouldCreateTask && requestedTaskId !== null) {
            // Already locked FOR UPDATE before opc.initiative_head above.
          } else {
            if (requestedTaskId !== null) {
              await assertIdUnusedInTx(tx.client, 'opc.task', boundTaskId, 'Task');
            }
            if (requestedOrgId !== undefined && requestedOrgId !== null) {
              const orgRes = await tx.client.query<{ readonly id: string }>(
                'SELECT id FROM opc.organization WHERE company_id = $1 AND id = $2',
                [tx.companyId, requestedOrgId],
              );
              if (orgRes.rows.length === 0) {
                throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
              }
            }
            if (requestedEnvelopeId !== null) {
              const envRes = await tx.client.query<{ readonly id: string }>(
                'SELECT id FROM opc.envelope WHERE company_id = $1 AND id = $2',
                [tx.companyId, requestedEnvelopeId],
              );
              if (envRes.rows.length === 0) {
                throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Envelope not found or access denied');
              }
            }

            const resolvedOrgId = requestedOrgId === undefined ? tx.actor.orgId : requestedOrgId;
            const resolvedOwner =
              polRow !== undefined ? principalId(polRow.owner_principal_id) : tx.actor.principalId;
            const resolvedTitle =
              explicitTitle ?? `Proactive mission ${targetMissionId} (${occurrenceKey})`;
            const resolvedGoal = explicitGoal ?? polRow?.goal_ref ?? '';
            const taskMetaJson = serializeJsonObject(
              {
                proactiveMissionId: targetMissionId,
                occurrenceKey,
                approvalRef,
              },
              'task.metadata',
            );

            await tx.client.query(
              `INSERT INTO opc.task (
                 company_id, id, org_id, created_by_principal_id, owner_principal_id,
                 title, goal, acceptance_criteria, status, envelope_id, priority,
                 plan_version, metadata_json, version
               ) VALUES (
                 $1, $2, $3, $4, $5,
                 $6, $7, $8::jsonb, 'DRAFT', $9, $10,
                 1, $11::jsonb, 1
               )`,
              [
                tx.companyId,
                boundTaskId,
                resolvedOrgId,
                tx.actor.principalId,
                resolvedOwner,
                resolvedTitle,
                resolvedGoal,
                acceptanceCriteriaJson,
                requestedEnvelopeId,
                priority,
                taskMetaJson,
              ],
            );
            createdTask = true;
          }

          const existingTaskBind = await tx.client.query<{
            readonly mission_id: string;
            readonly occurrence_key: string;
          }>(
            `SELECT mission_id, occurrence_key
             FROM opc.initiative_task_binding
             WHERE company_id = $1 AND task_id = $2`,
            [tx.companyId, boundTaskId],
          );
          if (existingTaskBind.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'Task is already bound to a proactive occurrence', {
              taskId: boundTaskId,
              boundMissionId: existingTaskBind.rows[0]!.mission_id,
              boundOccurrenceKey: existingTaskBind.rows[0]!.occurrence_key,
            });
          }

          const bindInsertRes = await tx.client.query<RawInitiativeTaskBindingRow>(
            `INSERT INTO opc.initiative_task_binding (
               company_id, mission_id, occurrence_key, outcome, task_id, approval_ref, created_at
             ) VALUES ($1, $2, $3, 'PROPOSAL_CANDIDATE_ONLY', $4, $5, $6::timestamptz)
             RETURNING ${INITIATIVE_TASK_BINDING_COLUMNS}`,
            [tx.companyId, targetMissionId, occurrenceKey, boundTaskId, approvalRef, tx.nowIso],
          );
          const view = mapTaskBindingRow(bindInsertRes.rows[0]!, createdTask);

          return {
            result: view,
            targetType: 'initiative_task_binding',
            targetId: `${targetMissionId}:${occurrenceKey}`,
            auditSummary: `Bound task ${view.taskId} to proactive occurrence ${occurrenceKey} (approval=${approvalRef})`,
            events: [
              {
                eventType: 'proactive.task_bound',
                aggregateType: 'initiative_head',
                aggregateId: targetMissionId,
                correlationKey: targetMissionId,
                payload: {
                  missionId: targetMissionId,
                  occurrenceKey,
                  taskId: view.taskId,
                  createdTask,
                  approvalRef,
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
        (error.code === 'FORBIDDEN' || error.code === 'INVALID_STATE_TRANSITION')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'initiative_task_binding',
          targetId: `${targetMissionId}:${occurrenceKey}`,
          reason: error.message,
          metadata: payload,
        };
      }
      return null;
    },
  );
}

/**
 * Lists tenant proactive initiative missions with policy revisions, occurrences, and task bindings
 * (`QueryAuthorizedView`, allowed even when company is stopped).
 */
export async function listInitiativeMissions(
  bus: CommandBus,
  input: ListInitiativeMissionsInput,
): Promise<CommandExecutionResult<readonly InitiativeMissionListEntryView[]>> {
  const missionFilter = input.missionId !== undefined ? missionId(input.missionId) : null;
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'enabled filter must be a boolean');
  }
  const enabledFilter = input.enabled ?? null;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly InitiativeMissionListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListInitiativeMissions',
      missionId: missionFilter,
      enabled: enabledFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await buildNestedAuthContext(tx.client, tx.companyId, [], [missionFilter]),
    handler: async (tx) => {
      const headsRes = await tx.client.query<RawInitiativeHeadRow>(
        `SELECT ${INITIATIVE_HEAD_COLUMNS}
         FROM opc.initiative_head
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR mission_id = $2)
           AND ($3::boolean IS NULL OR enabled = $3)
         ORDER BY updated_at DESC, mission_id ASC
         LIMIT $4`,
        [tx.companyId, missionFilter, enabledFilter, limit],
      );
      if (headsRes.rows.length === 0) {
        return {
          result: [],
          targetType: 'initiative_head',
          targetId: missionFilter ?? tx.companyId,
          auditSummary: 'Listed 0 proactive initiative mission(s)',
        };
      }

      const missionIds = headsRes.rows.map((r) => r.mission_id);
      const revRes = await tx.client.query<RawInitiativePolicyRevisionRow>(
        `SELECT ${POLICY_REVISION_COLUMNS}
         FROM opc.initiative_policy_revision
         WHERE company_id = $1 AND mission_id = ANY($2::uuid[])
         ORDER BY mission_id ASC, revision DESC`,
        [tx.companyId, missionIds],
      );
      const occRes = await tx.client.query<RawInitiativeOccurrenceRow>(
        `SELECT ${INITIATIVE_OCCURRENCE_COLUMNS}
         FROM opc.initiative_occurrence
         WHERE company_id = $1 AND mission_id = ANY($2::uuid[])
         ORDER BY recorded_at DESC, occurrence_key ASC`,
        [tx.companyId, missionIds],
      );
      const bindRes = await tx.client.query<RawInitiativeTaskBindingRow>(
        `SELECT ${INITIATIVE_TASK_BINDING_COLUMNS}
         FROM opc.initiative_task_binding
         WHERE company_id = $1 AND mission_id = ANY($2::uuid[])
         ORDER BY created_at DESC, occurrence_key ASC`,
        [tx.companyId, missionIds],
      );

      const revsByMission = new Map<string, InitiativePolicyRevisionView[]>();
      for (const row of revRes.rows) {
        const mapped = mapPolicyRevisionRow(row);
        const list = revsByMission.get(row.mission_id);
        if (list !== undefined) {
          list.push(mapped);
        } else {
          revsByMission.set(row.mission_id, [mapped]);
        }
      }

      const occsByMission = new Map<string, InitiativeOccurrenceView[]>();
      for (const row of occRes.rows) {
        const mapped = mapOccurrenceRow(row);
        const list = occsByMission.get(row.mission_id);
        if (list !== undefined) {
          list.push(mapped);
        } else {
          occsByMission.set(row.mission_id, [mapped]);
        }
      }

      const bindsByMission = new Map<string, InitiativeTaskBindingView[]>();
      for (const row of bindRes.rows) {
        const mapped = mapTaskBindingRow(row, false);
        const list = bindsByMission.get(row.mission_id);
        if (list !== undefined) {
          list.push(mapped);
        } else {
          bindsByMission.set(row.mission_id, [mapped]);
        }
      }

      const entries: InitiativeMissionListEntryView[] = headsRes.rows.map((row) => {
        const head = mapInitiativeHeadRow(row);
        const revisions = revsByMission.get(row.mission_id) ?? [];
        const activePolicy = revisions.find((r) => r.revision === head.revision) ?? null;
        return {
          head,
          activePolicy,
          revisions,
          recentOccurrences: occsByMission.get(row.mission_id) ?? [],
          taskBindings: bindsByMission.get(row.mission_id) ?? [],
        };
      });

      return {
        result: entries,
        targetType: 'initiative_head',
        targetId: missionFilter ?? tx.companyId,
        auditSummary: `Listed ${entries.length} proactive initiative mission(s)`,
      };
    },
  });
}

// ============================================================================
// Founder Attention Router Commands (`INIT-02`, `DOP-03`)
// ============================================================================

/**
 * Enqueues an attention item into a recipient's Founder Attention inbox.
 * - `P0` critical alerts MUST execute via `PublishCapability` (or `ReconcileFact` when company is stopped),
 *   blocking untrusted `agent` principals `FORBIDDEN` + durable `DENY` audit.
 * - `P1..P3` execute via `RouteOrgRequest` (`human | agent | service`).
 * - Deduplicates strictly on `(company_id, recipient_principal_id, dedup_key)` while throwing
 *   `IDEMPOTENCY_CONFLICT` + `DENY` audit if `params_hash`, `decision_ref`, `priority`, or `deadline` differ.
 */
export async function enqueueAttentionItem(
  bus: CommandBus,
  input: EnqueueAttentionItemInput,
): Promise<CommandExecutionResult<EnqueueAttentionItemResult>> {
  const requestedItemId =
    input.itemId !== undefined ? attentionItemId(input.itemId) : null;
  const recipientPrincipal = principalId(input.recipientPrincipalId);
  const sourceOrgId =
    input.sourceOrgId !== undefined && input.sourceOrgId !== null
      ? orgId(input.sourceOrgId)
      : null;
  const category = assertNonEmptyText(input.category, 'category');
  const priority = assertValidEnum<AttentionPriority>(
    input.priority,
    ATTENTION_PRIORITY_SET,
    'priority',
  );
  const decisionRef =
    input.decisionRef !== undefined && input.decisionRef !== null
      ? assertNonEmptyText(input.decisionRef, 'decisionRef')
      : null;
  const dedupKey = assertNonEmptyText(input.dedupKey, 'dedupKey');
  const title = assertNonEmptyText(input.title, 'title');

  const validatedParams = validateOptionalPlainPayload(input.params, 'params');
  const explicitParamsHash = assertOptionalSha256Hex(input.paramsHash, 'paramsHash');
  const paramsHash =
    explicitParamsHash ??
    sha256CanonicalHex(
      validatedParams ?? {
        category,
        priority,
        decisionRef,
        dedupKey,
        title,
      },
    );

  const evidenceObj = validateOptionalPlainPayload(input.evidence, 'evidence') ?? {};
  const evidenceJson = canonicalizeJson(evidenceObj);
  const optionsArr = input.options ?? [];
  if (!Array.isArray(optionsArr)) {
    throw new OpcError('VALIDATION_ERROR', 'options must be an array');
  }
  const optionsJson = canonicalizeJson(optionsArr);

  const recommendation =
    input.recommendation !== undefined ? String(input.recommendation) : '';
  const ignoredConsequence =
    input.ignoredConsequence !== undefined ? String(input.ignoredConsequence) : '';
  const humanMinutesEstimate =
    input.humanMinutesEstimate !== undefined
      ? assertPgInt32(input.humanMinutesEstimate, 'humanMinutesEstimate', 0)
      : 0;
  const defaultAuthorizedBehavior =
    input.defaultAuthorizedBehavior !== undefined
      ? assertNonEmptyText(input.defaultAuthorizedBehavior, 'defaultAuthorizedBehavior')
      : 'WAIT';
  const deadlineParsed = parseOptionalStrictIsoTimestamp(input.deadlineIso, 'deadlineIso');
  const deadlineIso = deadlineParsed?.iso ?? null;

  let normalizedStepPrecondition: AttentionStepPrecondition | null = null;
  if (input.stepPrecondition !== undefined) {
    const rawPre = input.stepPrecondition;
    if (typeof rawPre !== 'object' || rawPre === null) {
      throw new OpcError('VALIDATION_ERROR', 'stepPrecondition must be an object');
    }
    const validPreStepId = assertUuidString(rawPre.stepId, 'stepPrecondition.stepId');
    if (rawPre.mode === 'pre_claim') {
      const expectedStatus = assertNonEmptyText(
        rawPre.expectedStatus,
        'stepPrecondition.expectedStatus',
      );
      const expectedVersion = assertPositiveSafeInt(
        rawPre.expectedVersion,
        'stepPrecondition.expectedVersion',
      );
      if (rawPre.requireNoLiveLease !== true) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'stepPrecondition.requireNoLiveLease must be true for pre_claim mode',
        );
      }
      normalizedStepPrecondition = {
        mode: 'pre_claim',
        stepId: validPreStepId,
        expectedStatus,
        expectedVersion,
        requireNoLiveLease: true,
      };
    } else if (rawPre.mode === 'post_claim_lease') {
      const validPreLeaseId = assertUuidString(rawPre.leaseId, 'stepPrecondition.leaseId');
      const expectedFencingEpoch = assertPositiveSafeInt(
        rawPre.expectedFencingEpoch,
        'stepPrecondition.expectedFencingEpoch',
      );
      let normalizedDisallowedStatuses: readonly string[] | undefined;
      if (rawPre.disallowedStatuses !== undefined) {
        if (!Array.isArray(rawPre.disallowedStatuses)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'stepPrecondition.disallowedStatuses must be an array of strings',
          );
        }
        normalizedDisallowedStatuses = rawPre.disallowedStatuses.map((status, idx) =>
          assertNonEmptyText(status, `stepPrecondition.disallowedStatuses[${idx}]`),
        );
      }
      const normalizedRequiredStepStatus =
        rawPre.requiredStepStatus !== undefined
          ? assertNonEmptyText(rawPre.requiredStepStatus, 'stepPrecondition.requiredStepStatus')
          : undefined;
      if (
        rawPre.requirePendingWait !== undefined &&
        typeof rawPre.requirePendingWait !== 'boolean'
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'stepPrecondition.requirePendingWait must be a boolean',
        );
      }
      const normalizedWaitId =
        rawPre.waitId !== undefined
          ? assertUuidString(rawPre.waitId, 'stepPrecondition.waitId')
          : undefined;
      normalizedStepPrecondition = {
        mode: 'post_claim_lease',
        stepId: validPreStepId,
        leaseId: validPreLeaseId,
        expectedFencingEpoch,
        ...(normalizedDisallowedStatuses !== undefined
          ? { disallowedStatuses: normalizedDisallowedStatuses }
          : {}),
        ...(normalizedRequiredStepStatus !== undefined
          ? { requiredStepStatus: normalizedRequiredStepStatus }
          : {}),
        ...(rawPre.requirePendingWait !== undefined
          ? { requirePendingWait: rawPre.requirePendingWait }
          : {}),
        ...(normalizedWaitId !== undefined ? { waitId: normalizedWaitId } : {}),
      };
    } else if (rawPre.mode === 'verifying_result') {
      const validPreStepResultId = assertUuidString(
        rawPre.stepResultId,
        'stepPrecondition.stepResultId',
      );
      normalizedStepPrecondition = {
        mode: 'verifying_result',
        stepId: validPreStepId,
        stepResultId: validPreStepResultId,
      };
    } else {
      throw new OpcError('VALIDATION_ERROR', 'Unsupported stepPrecondition.mode');
    }
  }

  const busPayload = {
    action: 'enqueue_attention_item',
    itemId: requestedItemId,
    recipientPrincipalId: recipientPrincipal,
    sourceOrgId,
    category,
    priority,
    decisionRef,
    paramsHash,
    dedupKey,
    title,
    evidenceDigest: sha256CanonicalHex(evidenceObj),
    optionsDigest: sha256CanonicalHex(optionsArr),
    recommendation,
    ignoredConsequence,
    humanMinutesEstimate,
    defaultAuthorizedBehavior,
    deadlineIso,
    ...(normalizedStepPrecondition !== null
      ? { stepPrecondition: normalizedStepPrecondition }
      : {}),
  };

  const resolveAuthContext = async (tx: LockedCommandTx): Promise<PartialAuthContextOverrides> =>
    await buildNestedAuthContext(tx.client, tx.companyId, [
      { table: 'opc.attention_item', id: requestedItemId },
      { table: 'opc.principal', id: recipientPrincipal },
      { table: 'opc.organization', id: sourceOrgId },
      ...(normalizedStepPrecondition !== null
        ? [
            { table: 'opc.step' as const, id: normalizedStepPrecondition.stepId },
            ...(normalizedStepPrecondition.mode === 'post_claim_lease'
              ? [
                  { table: 'opc.lease' as const, id: normalizedStepPrecondition.leaseId },
                  ...(normalizedStepPrecondition.waitId !== undefined
                    ? [
                        {
                          table: 'opc.wait_registration' as const,
                          id: normalizedStepPrecondition.waitId,
                        },
                      ]
                    : []),
                ]
              : normalizedStepPrecondition.mode === 'verifying_result'
                ? [
                    {
                      table: 'opc.step_result' as const,
                      id: normalizedStepPrecondition.stepResultId,
                    },
                  ]
                : []),
          ]
        : []),
    ]);

  let deniedAudit: DeniedAuditEntry | null = null;
  const setDeniedAudit = (entry: DeniedAuditEntry): void => {
    deniedAudit = entry;
  };
  let errCommand: CoreCommandName = priority === 'P0' ? 'PublishCapability' : 'RouteOrgRequest';
  let siblingReplayed = false;

  const handler = async (
    tx: LockedCommandTx,
  ): Promise<CommandHandlerOutput<EnqueueAttentionItemResult>> => {
    const sibling = await checkSiblingCommandReceiptInTx<EnqueueAttentionItemResult>({
      tx,
      siblingOperations: ['PublishCapability', 'ReconcileFact', 'RouteOrgRequest'],
      canonicalPayload: busPayload,
      targetType: 'attention_item',
      targetId: requestedItemId,
      setDeniedAudit,
    });
    if (sibling !== null) {
      siblingReplayed = true;
      return {
        result: sibling.replayedResult,
        targetType: 'attention_item',
        targetId: requestedItemId ?? sibling.replayedResult.item.itemId,
        auditSummary: `Idempotently replayed ${sibling.sourceOperation} receipt under ${tx.command}`,
      };
    }

    await verifyActivePrincipalInTx(
      tx.client,
      tx.companyId,
      recipientPrincipal,
      'Recipient principal',
    );
    if (sourceOrgId !== null) {
      const orgRes = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.organization WHERE company_id = $1 AND id = $2',
        [tx.companyId, sourceOrgId],
      );
      if (orgRes.rows.length === 0) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Source organization not found or access denied');
      }
    }

    if (normalizedStepPrecondition !== null) {
      const stepRow = (
        await tx.client.query<{
          readonly status: string;
          readonly version: string | number;
          readonly epoch: string | number;
        }>(
          `SELECT status, version, epoch
           FROM opc.step
           WHERE company_id = $1 AND id = $2
           FOR SHARE`,
          [tx.companyId, normalizedStepPrecondition.stepId],
        )
      ).rows[0];

      if (normalizedStepPrecondition.mode === 'pre_claim') {
        const liveLeaseRes = await tx.client.query<{ readonly exists_flag: number }>(
          `SELECT 1 AS exists_flag
           FROM opc.lease
           WHERE company_id = $1
             AND step_id = $2
             AND active = true
             AND revoked = false
             AND expires_at > clock_timestamp()
             AND stop_epoch = $3
             AND recovery_epoch = $4
           LIMIT 1`,
          [
            tx.companyId,
            normalizedStepPrecondition.stepId,
            tx.guard.stopEpoch,
            tx.guard.recoveryEpoch,
          ],
        );

        if (
          stepRow === undefined ||
          tx.guard.stopped ||
          stepRow.status !== normalizedStepPrecondition.expectedStatus ||
          parseSafeIntColumn(stepRow.version, 'step.version') !==
            normalizedStepPrecondition.expectedVersion ||
          liveLeaseRes.rows.length > 0
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Step state changed before enqueueing attention item',
            {
              staleStepPrecondition: true,
              stepId: normalizedStepPrecondition.stepId,
              mode: 'pre_claim',
            },
          );
        }
      } else if (normalizedStepPrecondition.mode === 'verifying_result') {
        const pendingResultRes = await tx.client.query<{ readonly exists_flag: number }>(
          `SELECT 1 AS exists_flag
           FROM opc.step_result
           WHERE company_id = $1
             AND step_id = $2
             AND id = $3
             AND verdict = 'PENDING'
           LIMIT 1
           FOR SHARE`,
          [
            tx.companyId,
            normalizedStepPrecondition.stepId,
            normalizedStepPrecondition.stepResultId,
          ],
        );

        if (
          stepRow === undefined ||
          stepRow.status !== 'VERIFYING' ||
          pendingResultRes.rows.length === 0
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Step verification state changed before enqueueing attention item',
            {
              staleStepPrecondition: true,
              stepId: normalizedStepPrecondition.stepId,
              stepResultId: normalizedStepPrecondition.stepResultId,
              mode: 'verifying_result',
            },
          );
        }
      } else {
        const disallowed = new Set(
          normalizedStepPrecondition.disallowedStatuses ?? ['VERIFYING', 'SUCCEEDED', 'CANCELLED'],
        );
        const leaseRow = (
          await tx.client.query<{
            readonly step_id: string;
            readonly epoch: string | number;
            readonly stop_epoch: string | number;
            readonly recovery_epoch: string | number;
            readonly active: boolean;
            readonly revoked: boolean;
            readonly lease_unexpired: boolean;
          }>(
            `SELECT
               step_id,
               epoch,
               stop_epoch,
               recovery_epoch,
               active,
               revoked,
               (expires_at > clock_timestamp()) AS lease_unexpired
             FROM opc.lease
             WHERE company_id = $1 AND id = $2
             FOR SHARE`,
            [tx.companyId, normalizedStepPrecondition.leaseId],
          )
        ).rows[0];
        const newerLeaseRes = await tx.client.query<{ readonly exists_flag: number }>(
          `SELECT 1 AS exists_flag
           FROM opc.lease
           WHERE company_id = $1
             AND step_id = $2
             AND epoch > $3
           LIMIT 1`,
          [
            tx.companyId,
            normalizedStepPrecondition.stepId,
            normalizedStepPrecondition.expectedFencingEpoch,
          ],
        );

        const mustVerifyPendingWait =
          normalizedStepPrecondition.requirePendingWait === true ||
          normalizedStepPrecondition.waitId !== undefined;
        let pendingWaitRow:
          | {
              readonly id: string;
              readonly wait_kind: string;
              readonly anchor_sequence: string | number;
              readonly match_event_type: string | null;
              readonly match_correlation_key: string | null;
              readonly deadline_at: Date | string | null;
              readonly is_expired: boolean;
            }
          | undefined;
        if (mustVerifyPendingWait) {
          const pendingWaitRes = await tx.client.query<{
            readonly id: string;
            readonly wait_kind: string;
            readonly anchor_sequence: string | number;
            readonly match_event_type: string | null;
            readonly match_correlation_key: string | null;
            readonly deadline_at: Date | string | null;
            readonly is_expired: boolean;
          }>(
            `SELECT
               id,
               wait_kind,
               anchor_sequence,
               match_event_type,
               match_correlation_key,
               deadline_at,
               (deadline_at IS NOT NULL AND deadline_at <= clock_timestamp()) AS is_expired
             FROM opc.wait_registration
             WHERE company_id = $1
               AND step_id = $2
               AND state = 'PENDING'
               AND ($3::uuid IS NULL OR id = $3)
             ORDER BY created_at DESC, id DESC
             LIMIT 1
             FOR SHARE`,
            [
              tx.companyId,
              normalizedStepPrecondition.stepId,
              normalizedStepPrecondition.waitId ?? null,
            ],
          );
          pendingWaitRow = pendingWaitRes.rows[0];
        }
        const hasPendingWait = !mustVerifyPendingWait || pendingWaitRow !== undefined;

        if (
          stepRow === undefined ||
          disallowed.has(stepRow.status) ||
          (normalizedStepPrecondition.requiredStepStatus !== undefined &&
            stepRow.status !== normalizedStepPrecondition.requiredStepStatus) ||
          (mustVerifyPendingWait && (stepRow.status !== 'WAITING' || !hasPendingWait)) ||
          parseSafeIntColumn(stepRow.epoch, 'step.epoch') !==
            normalizedStepPrecondition.expectedFencingEpoch ||
          leaseRow === undefined ||
          leaseRow.step_id !== normalizedStepPrecondition.stepId ||
          leaseRow.revoked ||
          parseSafeIntColumn(leaseRow.epoch, 'lease.epoch') !==
            normalizedStepPrecondition.expectedFencingEpoch ||
          parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch') !== tx.guard.stopEpoch ||
          parseSafeIntColumn(leaseRow.recovery_epoch, 'lease.recovery_epoch') !==
            tx.guard.recoveryEpoch ||
          newerLeaseRes.rows.length > 0
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Step lease superseded before enqueueing attention item',
            {
              staleStepPrecondition: true,
              stepId: normalizedStepPrecondition.stepId,
              leaseId: normalizedStepPrecondition.leaseId,
              ...(normalizedStepPrecondition.waitId !== undefined
                ? { waitId: normalizedStepPrecondition.waitId }
                : {}),
              mode: 'post_claim_lease',
            },
          );
        }

        // Audit 5-III Session 3 F-003:
        // While a step is RUNNING/LEASED (or when no committed WAITING precondition was requested),
        // an expired or inactive lease has already lost ownership even before any peer reclaims it
        // (step.epoch unchanged, lease.revoked = false). Reject late Attention writes under the tx
        // locks while preserving committed WAITING wait notifications (and separate verifying_result
        // notifications) that legitimately outlive lease release.
        const requiresActiveUnexpiredLease =
          stepRow.status === 'RUNNING' ||
          stepRow.status === 'LEASED' ||
          (!mustVerifyPendingWait && normalizedStepPrecondition.requiredStepStatus !== 'WAITING');
        if (requiresActiveUnexpiredLease && (!leaseRow.active || !leaseRow.lease_unexpired)) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Step lease expired or inactive before enqueueing attention item',
            {
              staleStepPrecondition: true,
              stepId: normalizedStepPrecondition.stepId,
              leaseId: normalizedStepPrecondition.leaseId,
              ...(normalizedStepPrecondition.waitId !== undefined
                ? { waitId: normalizedStepPrecondition.waitId }
                : {}),
              mode: 'post_claim_lease',
              reason: 'lease_expired_or_inactive',
            },
          );
        }

        // Audit 5-III F-004:
        // Close the pre-housekeeping decision-committed window: even if the wait row is still PENDING
        // because wakeDueWaits has not run yet, reject enqueueing Founder Attention if a matching
        // resolution event has already committed, the wait deadline has already expired, or the
        // underlying clarification/approval decision is no longer open.
        if (mustVerifyPendingWait && pendingWaitRow !== undefined) {
          if (
            pendingWaitRow.wait_kind === 'EVENT' &&
            pendingWaitRow.match_event_type !== null
          ) {
            const matchedOutboxRes = await tx.client.query<{ readonly id: string }>(
              `SELECT o.id
               FROM opc.wait_registration w
               JOIN opc.outbox_event o
                 ON o.company_id = w.company_id
                AND o.event_type = w.match_event_type
                AND o.stream_sequence > w.anchor_sequence
                AND (w.match_correlation_key IS NULL OR o.correlation_key = w.match_correlation_key)
                AND (w.deadline_at IS NULL OR o.created_at <= w.deadline_at)
               WHERE w.company_id = $1
                 AND w.id = $2
                 AND w.wait_kind = 'EVENT'
                 AND w.state = 'PENDING'
               LIMIT 1`,
              [tx.companyId, pendingWaitRow.id],
            );
            if (matchedOutboxRes.rows.length > 0) {
              throw new OpcError(
                'CONFLICT_CAS',
                'Wait decision event already committed before enqueueing attention item',
                {
                  staleStepPrecondition: true,
                  stepId: normalizedStepPrecondition.stepId,
                  leaseId: normalizedStepPrecondition.leaseId,
                  waitId: pendingWaitRow.id,
                  mode: 'post_claim_lease',
                  reason: 'wait_event_already_committed',
                },
              );
            }
          }

          if (pendingWaitRow.is_expired) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Wait registration already expired before enqueueing attention item',
              {
                staleStepPrecondition: true,
                stepId: normalizedStepPrecondition.stepId,
                leaseId: normalizedStepPrecondition.leaseId,
                waitId: pendingWaitRow.id,
                mode: 'post_claim_lease',
                reason: 'wait_already_expired',
              },
            );
          }

          if (
            pendingWaitRow.wait_kind === 'EVENT' &&
            pendingWaitRow.match_event_type === 'clarification.answered'
          ) {
            const corrKey = pendingWaitRow.match_correlation_key;
            let clarificationUuid: string | null = null;
            if (corrKey !== null) {
              if (corrKey.startsWith('clarification:')) {
                const suffix = corrKey.slice('clarification:'.length);
                if (UUID_REGEX.test(suffix)) {
                  clarificationUuid = suffix;
                }
              } else if (UUID_REGEX.test(corrKey)) {
                clarificationUuid = corrKey;
              }
            }
            if (
              clarificationUuid === null &&
              decisionRef !== null &&
              decisionRef.startsWith('clarification:')
            ) {
              const suffix = decisionRef.slice('clarification:'.length);
              if (UUID_REGEX.test(suffix)) {
                clarificationUuid = suffix;
              }
            }

            if (clarificationUuid !== null || corrKey !== null) {
              const clarRegRes = await tx.client.query<{ readonly reg: string | null }>(
                `SELECT to_regclass('opc.clarification_request')::text AS reg`,
              );
              if (clarRegRes.rows[0]?.reg !== null && clarRegRes.rows[0]?.reg !== undefined) {
                const clarRow = (
                  await tx.client.query<{ readonly id: string; readonly status: string }>(
                    `SELECT id, status
                     FROM opc.clarification_request
                     WHERE company_id = $1
                       AND step_id = $2
                       AND (
                         ($3::uuid IS NOT NULL AND id = $3::uuid)
                         OR ($4::text IS NOT NULL AND correlation_key = $4::text)
                       )
                     ORDER BY created_at DESC, id DESC
                     LIMIT 1
                     FOR SHARE`,
                    [
                      tx.companyId,
                      normalizedStepPrecondition.stepId,
                      clarificationUuid,
                      corrKey,
                    ],
                  )
                ).rows[0];
                if (clarRow !== undefined && clarRow.status !== 'OPEN') {
                  throw new OpcError(
                    'CONFLICT_CAS',
                    'Clarification request is no longer open before enqueueing attention item',
                    {
                      staleStepPrecondition: true,
                      stepId: normalizedStepPrecondition.stepId,
                      leaseId: normalizedStepPrecondition.leaseId,
                      waitId: pendingWaitRow.id,
                      clarificationId: clarRow.id,
                      clarificationStatus: clarRow.status,
                      mode: 'post_claim_lease',
                      reason: 'wait_decision_already_resolved',
                    },
                  );
                }
              }
            }
          } else if (
            pendingWaitRow.wait_kind === 'EVENT' &&
            (pendingWaitRow.match_event_type === 'action.approved' ||
              pendingWaitRow.match_event_type === 'approval.decided')
          ) {
            const corrKey = pendingWaitRow.match_correlation_key;
            let targetActionIntentId: string | null = null;
            if (corrKey !== null && UUID_REGEX.test(corrKey)) {
              targetActionIntentId = corrKey;
            } else if (decisionRef !== null && decisionRef.startsWith('action_intent:')) {
              const suffix = decisionRef.slice('action_intent:'.length);
              if (UUID_REGEX.test(suffix)) {
                targetActionIntentId = suffix;
              }
            }

            if (targetActionIntentId !== null) {
              const revokedOutboxRes = await tx.client.query<{ readonly id: string }>(
                `SELECT o.id
                 FROM opc.wait_registration w
                 JOIN opc.outbox_event o
                   ON o.company_id = w.company_id
                  AND o.event_type IN ('action.approval_revoked', 'action.cancelled')
                  AND o.correlation_key = $3
                  AND o.stream_sequence > w.anchor_sequence
                 WHERE w.company_id = $1
                   AND w.id = $2
                   AND w.wait_kind = 'EVENT'
                   AND w.state = 'PENDING'
                 LIMIT 1`,
                [tx.companyId, pendingWaitRow.id, targetActionIntentId],
              );
              if (revokedOutboxRes.rows.length > 0) {
                throw new OpcError(
                  'CONFLICT_CAS',
                  'Wait decision event already committed before enqueueing attention item',
                  {
                    staleStepPrecondition: true,
                    stepId: normalizedStepPrecondition.stepId,
                    leaseId: normalizedStepPrecondition.leaseId,
                    waitId: pendingWaitRow.id,
                    actionIntentId: targetActionIntentId,
                    mode: 'post_claim_lease',
                    reason: 'wait_event_already_committed',
                  },
                );
              }

              const intentRow = (
                await tx.client.query<{ readonly status: string }>(
                  `SELECT status
                   FROM opc.action_intent
                   WHERE company_id = $1 AND id = $2
                   FOR SHARE`,
                  [tx.companyId, targetActionIntentId],
                )
              ).rows[0];
              if (intentRow !== undefined && intentRow.status !== 'PREPARED') {
                throw new OpcError(
                  'CONFLICT_CAS',
                  'Action intent approval decision is no longer pending before enqueueing attention item',
                  {
                    staleStepPrecondition: true,
                    stepId: normalizedStepPrecondition.stepId,
                    leaseId: normalizedStepPrecondition.leaseId,
                    waitId: pendingWaitRow.id,
                    actionIntentId: targetActionIntentId,
                    actionIntentStatus: intentRow.status,
                    mode: 'post_claim_lease',
                    reason: 'wait_decision_already_resolved',
                  },
                );
              }

              const latestApproval = (
                await tx.client.query<{
                  readonly id: string;
                  readonly status: string;
                  readonly is_expired: boolean;
                }>(
                  `SELECT
                     id,
                     status,
                     (expires_at <= clock_timestamp()) AS is_expired
                   FROM opc.approval
                   WHERE company_id = $1 AND action_intent_id = $2
                   ORDER BY created_at DESC, id DESC
                   LIMIT 1
                   FOR SHARE`,
                  [tx.companyId, targetActionIntentId],
                )
              ).rows[0];
              if (
                latestApproval !== undefined &&
                (latestApproval.status !== 'PENDING' || latestApproval.is_expired)
              ) {
                throw new OpcError(
                  'CONFLICT_CAS',
                  'Approval decision is no longer open before enqueueing attention item',
                  {
                    staleStepPrecondition: true,
                    stepId: normalizedStepPrecondition.stepId,
                    leaseId: normalizedStepPrecondition.leaseId,
                    waitId: pendingWaitRow.id,
                    actionIntentId: targetActionIntentId,
                    approvalId: latestApproval.id,
                    approvalStatus: latestApproval.status,
                    mode: 'post_claim_lease',
                    reason: 'wait_decision_already_resolved',
                  },
                );
              }
            }
          }
        }
      }
    }

    const existingRes = await tx.client.query<RawAttentionItemRow>(
      `SELECT ${ATTENTION_ITEM_COLUMNS}
       FROM opc.attention_item
       WHERE company_id = $1
         AND recipient_principal_id = $2
         AND dedup_key = $3
       FOR UPDATE`,
      [tx.companyId, recipientPrincipal, dedupKey],
    );
    const existing = existingRes.rows[0];
    if (existing !== undefined) {
      const existingDeadlineIso =
        existing.deadline !== null
          ? parseTimestampColumn(existing.deadline, 'attention_item.deadline').iso
          : null;
      const matchesId = requestedItemId === null || existing.id === requestedItemId;

      if (
        matchesId &&
        existing.params_hash === paramsHash &&
        existing.decision_ref === decisionRef &&
        existing.priority === priority &&
        existingDeadlineIso === deadlineIso &&
        existing.category === category &&
        existing.title === title
      ) {
        const mapped = mapAttentionItemRow(existing);
        return {
          result: { duplicate: true, item: mapped },
          targetType: 'attention_item',
          targetId: mapped.itemId,
          auditSummary: `Idempotently matched attention item ${mapped.itemId} (${dedupKey})`,
        };
      }

      const conflictReason =
        'Attention item dedupKey already exists with differing approval/parameters/deadline/priority';
      setDeniedAudit({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: tx.command,
        targetType: 'attention_item',
        targetId: existing.id,
        reason: conflictReason,
        metadata: {
          dedupKey,
          recipientPrincipalId: recipientPrincipal,
          expectedParamsHash: existing.params_hash,
          actualParamsHash: paramsHash,
          expectedDecisionRef: existing.decision_ref,
          actualDecisionRef: decisionRef,
          expectedPriority: existing.priority,
          actualPriority: priority,
          expectedDeadlineIso: existingDeadlineIso,
          actualDeadlineIso: deadlineIso,
        },
      });
      throw new OpcError('IDEMPOTENCY_CONFLICT', conflictReason, {
        dedupKey,
        existingItemId: existing.id,
      });
    }

    const assignedId = requestedItemId ?? attentionItemId(randomUUID());
    if (requestedItemId !== null) {
      await assertIdUnusedInTx(tx.client, 'opc.attention_item', assignedId, 'AttentionItem');
    }

    const insertRes = await tx.client.query<RawAttentionItemRow>(
      `INSERT INTO opc.attention_item (
         company_id, id, recipient_principal_id, source_org_id, category, priority, status,
         decision_ref, params_hash, dedup_key, title, evidence_json, options_json,
         recommendation, ignored_consequence, human_minutes_estimate, default_authorized_behavior,
         deadline, version, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, 'OPEN',
         $7, $8, $9, $10, $11::jsonb, $12::jsonb,
         $13, $14, $15, $16,
         $17::timestamptz, 1, $18::timestamptz, $18::timestamptz
       )
       RETURNING ${ATTENTION_ITEM_COLUMNS}`,
      [
        tx.companyId,
        assignedId,
        recipientPrincipal,
        sourceOrgId,
        category,
        priority,
        decisionRef,
        paramsHash,
        dedupKey,
        title,
        evidenceJson,
        optionsJson,
        recommendation,
        ignoredConsequence,
        humanMinutesEstimate,
        defaultAuthorizedBehavior,
        deadlineIso,
        tx.nowIso,
      ],
    );
    const view = mapAttentionItemRow(insertRes.rows[0]!);

    return {
      result: { duplicate: false, item: view },
      targetType: 'attention_item',
      targetId: view.itemId,
      auditSummary: `Enqueued ${view.priority} attention item ${view.itemId} for ${view.recipientPrincipalId}`,
      events: [
        {
          eventType: 'attention.item_enqueued',
          aggregateType: 'attention_item',
          aggregateId: view.itemId,
          correlationKey: view.recipientPrincipalId,
          payload: {
            itemId: view.itemId,
            recipientPrincipalId: view.recipientPrincipalId,
            category: view.category,
            priority: view.priority,
            decisionRef: view.decisionRef,
            paramsHash: view.paramsHash,
            dedupKey: view.dedupKey,
            deadlineIso: view.deadlineIso,
          },
        },
      ],
    };
  };

  return await executeWithDeniedAudit(
    async (outerSetDenied) => {
      try {
        let execResult: CommandExecutionResult<EnqueueAttentionItemResult>;
        if (priority === 'P0') {
          try {
            execResult = await bus.execute<EnqueueAttentionItemResult>({
              command: 'PublishCapability',
              companyId: input.companyId,
              actorPrincipalId: input.actorPrincipalId,
              idempotencyKey: input.idempotencyKey,
              payload: busPayload,
              deniedAuditTarget: {
                targetType: 'attention_item',
                targetId: requestedItemId,
                metadata: busPayload,
              },
              resolveAuthContext,
              handler,
            });
          } catch (err) {
            if (!(err instanceof OpcError) || err.code !== 'COMPANY_STOPPED') {
              throw err;
            }
            errCommand = 'ReconcileFact';
            execResult = await bus.execute<EnqueueAttentionItemResult>({
              command: 'ReconcileFact',
              companyId: input.companyId,
              actorPrincipalId: input.actorPrincipalId,
              idempotencyKey: input.idempotencyKey,
              payload: busPayload,
              deniedAuditTarget: {
                targetType: 'attention_item',
                targetId: requestedItemId,
                metadata: busPayload,
              },
              resolveAuthContext: async (tx) => {
                const base = await resolveAuthContext(tx);
                return {
                  ...base,
                  resource: {
                    companyId: tx.companyId,
                    ...base.resource,
                    producerPrincipalId: EXTERNAL_SYSTEM_PRODUCER_SENTINEL,
                  },
                };
              },
              handler,
            });
          }
        } else {
          execResult = await bus.execute<EnqueueAttentionItemResult>({
            command: 'RouteOrgRequest',
            companyId: input.companyId,
            actorPrincipalId: input.actorPrincipalId,
            idempotencyKey: input.idempotencyKey,
            payload: busPayload,
            deniedAuditTarget: {
              targetType: 'attention_item',
              targetId: requestedItemId,
              metadata: busPayload,
            },
            resolveAuthContext,
            handler,
          });
        }

        return siblingReplayed && !execResult.replayed
          ? { ...execResult, replayed: true }
          : execResult;
      } catch (err) {
        if (deniedAudit !== null) {
          outerSetDenied(deniedAudit);
        }
        throw err;
      }
    },
    bus,
    (error) => {
      if (
        error instanceof OpcError &&
        (error.code === 'FORBIDDEN' || error.code === 'IDEMPOTENCY_CONFLICT')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: errCommand,
          targetType: 'attention_item',
          targetId: requestedItemId,
          reason: error.message,
          metadata: busPayload,
        };
      }
      return null;
    },
  );
}

/**
 * Updates a principal's attention silence preference (`PublishCapability` — `human | service` only).
 * Strictly forbids silencing `'P0'` (case-insensitive) with `FORBIDDEN` + durable `DENY` audit
 * (backed by PostgreSQL `CHECK (NOT (silenced_priorities_json ? 'P0'))`).
 */
export async function updateAttentionSilencePolicy(
  bus: CommandBus,
  input: UpdateAttentionSilencePolicyInput,
): Promise<CommandExecutionResult<AttentionPreferenceView>> {
  const targetPrincipal =
    input.principalId !== undefined
      ? principalId(input.principalId)
      : principalId(input.actorPrincipalId);

  if (!Array.isArray(input.silencedPriorities)) {
    throw new OpcError('VALIDATION_ERROR', 'silencedPriorities must be an array of priority strings');
  }

  let attemptsSilenceP0 = false;
  const normalizedSet = new Set<SilenceableAttentionPriority>();
  for (let i = 0; i < input.silencedPriorities.length; i += 1) {
    const raw = input.silencedPriorities[i];
    if (typeof raw !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `silencedPriorities[${i}] must be a string`, {
        index: i,
      });
    }
    const trimmed = raw.trim();
    if (trimmed.toUpperCase() === 'P0') {
      attemptsSilenceP0 = true;
      continue;
    }
    if (!SILENCEABLE_PRIORITY_SET.has(trimmed)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid silenceable priority "${raw}"; allowed values are P1, P2, P3`,
        { index: i, value: raw },
      );
    }
    normalizedSet.add(trimmed as SilenceableAttentionPriority);
  }

  const normalizedPriorities = [...normalizedSet].sort(
    (a, b) => ATTENTION_PRIORITY_RANK[a] - ATTENTION_PRIORITY_RANK[b],
  );
  const digestBatchWindowSeconds =
    input.digestBatchWindowSeconds !== undefined
      ? assertPgInt32(input.digestBatchWindowSeconds, 'digestBatchWindowSeconds', 0)
      : undefined;
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertNonNegativeSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  const payload = {
    action: 'update_attention_silence_policy',
    principalId: targetPrincipal,
    silencedPriorities: attemptsSilenceP0 ? ['P0', ...normalizedPriorities] : normalizedPriorities,
    digestBatchWindowSeconds: digestBatchWindowSeconds ?? null,
    expectedVersion: expectedVersion ?? null,
  };

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<AttentionPreferenceView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload,
        deniedAuditTarget: {
          targetType: 'attention_preference',
          targetId: targetPrincipal,
          metadata: payload,
        },
        resolveAuthContext: async (tx) =>
          await buildNestedAuthContext(tx.client, tx.companyId, [
            { table: 'opc.principal', id: targetPrincipal },
          ]),
        handler: async (tx) => {
          await verifyActivePrincipalInTx(tx.client, tx.companyId, targetPrincipal, 'Principal');

          const canModifyTargetPreference =
            targetPrincipal === tx.actor.principalId ||
            hasActiveGrant(tx.actor.grants, AUDIT_READ_ALL_PERMISSION, tx.nowMs);
          if (!canModifyTargetPreference) {
            const denyReason =
              'Principal cannot update another principal attention silence policy without audit.read_all grant';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'attention_preference',
              targetId: targetPrincipal,
              reason: denyReason,
              metadata: {
                targetPrincipalId: targetPrincipal,
                actorPrincipalId: tx.actor.principalId,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              targetPrincipalId: targetPrincipal,
            });
          }

          if (attemptsSilenceP0) {
            const denyReason = 'Critical P0 alerts cannot be silenced';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'attention_preference',
              targetId: targetPrincipal,
              reason: denyReason,
              metadata: {
                targetPrincipalId: targetPrincipal,
                attemptedPriorities: input.silencedPriorities,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              targetPrincipalId: targetPrincipal,
            });
          }

          const existingRes = await tx.client.query<RawAttentionPreferenceRow>(
            `SELECT company_id, principal_id, silenced_priorities_json,
                    digest_batch_window_seconds, version, updated_at
             FROM opc.attention_preference
             WHERE company_id = $1 AND principal_id = $2
             FOR UPDATE`,
            [tx.companyId, targetPrincipal],
          );
          const existing = existingRes.rows[0];
          const silencedJson = canonicalizeJson(normalizedPriorities);

          if (existing === undefined) {
            if (expectedVersion !== undefined && expectedVersion !== 0) {
              throw new OpcError(
                'CONFLICT_CAS',
                `AttentionPreference ${targetPrincipal} does not exist (expected version ${expectedVersion})`,
                { principalId: targetPrincipal, expectedVersion, actualVersion: 0 },
              );
            }
            const windowSec = digestBatchWindowSeconds ?? 900;
            const insertRes = await tx.client.query<RawAttentionPreferenceRow>(
              `INSERT INTO opc.attention_preference (
                 company_id, principal_id, silenced_priorities_json,
                 digest_batch_window_seconds, version, updated_at
               ) VALUES ($1, $2, $3::jsonb, $4, 1, $5::timestamptz)
               RETURNING company_id, principal_id, silenced_priorities_json,
                         digest_batch_window_seconds, version, updated_at`,
              [tx.companyId, targetPrincipal, silencedJson, windowSec, tx.nowIso],
            );
            const view = mapAttentionPreferenceRow(insertRes.rows[0]!);
            return {
              result: view,
              targetType: 'attention_preference',
              targetId: targetPrincipal,
              auditSummary: `Created attention silence policy for ${targetPrincipal} (${normalizedPriorities.join(',') || 'none'})`,
              events: [
                {
                  eventType: 'attention.preference_updated',
                  aggregateType: 'attention_preference',
                  aggregateId: targetPrincipal,
                  correlationKey: targetPrincipal,
                  payload: {
                    principalId: targetPrincipal,
                    silencedPriorities: view.silencedPriorities,
                    digestBatchWindowSeconds: view.digestBatchWindowSeconds,
                    version: view.version,
                  },
                },
              ],
            };
          }

          const currentVersion = parseSafeIntColumn(
            existing.version,
            'attention_preference.version',
          );
          if (expectedVersion !== undefined) {
            assertExpectedVersionMatch(
              'AttentionPreference',
              targetPrincipal,
              expectedVersion,
              currentVersion,
            );
          }

          const nextWindowSec =
            digestBatchWindowSeconds ?? existing.digest_batch_window_seconds;
          const updateRes = await tx.client.query<RawAttentionPreferenceRow>(
            `UPDATE opc.attention_preference
             SET silenced_priorities_json = $3::jsonb,
                 digest_batch_window_seconds = $4,
                 version = $5,
                 updated_at = $6::timestamptz
             WHERE company_id = $1 AND principal_id = $2 AND version = $7
             RETURNING company_id, principal_id, silenced_priorities_json,
                       digest_batch_window_seconds, version, updated_at`,
            [
              tx.companyId,
              targetPrincipal,
              silencedJson,
              nextWindowSec,
              currentVersion + 1,
              tx.nowIso,
              currentVersion,
            ],
          );
          if (updateRes.rows.length === 0) {
            throw new OpcError('CONFLICT_CAS', 'AttentionPreference CAS update conflicted');
          }
          const view = mapAttentionPreferenceRow(updateRes.rows[0]!);

          return {
            result: view,
            targetType: 'attention_preference',
            targetId: targetPrincipal,
            auditSummary: `Updated attention silence policy for ${targetPrincipal} to v${view.version} (${normalizedPriorities.join(',') || 'none'})`,
            events: [
              {
                eventType: 'attention.preference_updated',
                aggregateType: 'attention_preference',
                aggregateId: targetPrincipal,
                correlationKey: targetPrincipal,
                payload: {
                  principalId: targetPrincipal,
                  silencedPriorities: view.silencedPriorities,
                  digestBatchWindowSeconds: view.digestBatchWindowSeconds,
                  version: view.version,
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
          targetType: 'attention_preference',
          targetId: targetPrincipal,
          reason: error.message,
          metadata: payload,
        };
      }
      return null;
    },
  );
}

/**
 * Transitions an attention item's inbox state (`READ | ACKNOWLEDGED | DISMISSED`) with CAS `expectedVersion`
 * (`PublishCapability` — recipient or privileged `human | service` with `audit.read_all`).
 * Strictly NEVER modifies `opc.approval` or `opc.customer_commitment` (`sent != read != acknowledged != approved`).
 */
export async function markAttentionItemState(
  bus: CommandBus,
  input: MarkAttentionItemStateInput,
): Promise<CommandExecutionResult<AttentionItemView>> {
  const targetItemId = attentionItemId(input.itemId);
  const targetState = assertValidEnum<AttentionItemStatus>(
    input.targetState,
    ATTENTION_STATUS_SET,
    'targetState',
  );
  if (targetState === 'OPEN') {
    throw new OpcError('VALIDATION_ERROR', 'targetState must be READ, ACKNOWLEDGED, or DISMISSED', {
      targetState,
    });
  }
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');

  const payload = {
    action: 'mark_attention_item_state',
    itemId: targetItemId,
    targetState,
    expectedVersion,
  };

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<AttentionItemView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload,
        deniedAuditTarget: {
          targetType: 'attention_item',
          targetId: targetItemId,
          metadata: payload,
        },
        resolveAuthContext: async (tx) =>
          await buildNestedAuthContext(tx.client, tx.companyId, [
            { table: 'opc.attention_item', id: targetItemId },
          ]),
        handler: async (tx) => {
          const itemRes = await tx.client.query<RawAttentionItemRow>(
            `SELECT ${ATTENTION_ITEM_COLUMNS}
             FROM opc.attention_item
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetItemId],
          );
          const itemRow = itemRes.rows[0];
          if (itemRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Attention item not found or access denied');
          }

          const isOwner = itemRow.recipient_principal_id === tx.actor.principalId;
          const isPrivileged = hasActiveGrant(
            tx.actor.grants,
            AUDIT_READ_ALL_PERMISSION,
            tx.nowMs,
          );
          if (!isOwner && !isPrivileged) {
            const reason = 'Actor does not own this attention item and lacks audit.read_all';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'attention_item',
              targetId: targetItemId,
              reason,
              metadata: {
                itemId: targetItemId,
                recipientPrincipalId: itemRow.recipient_principal_id,
                targetState,
              },
            });
            throw new OpcError('FORBIDDEN', reason, { itemId: targetItemId });
          }

          const currentVersion = parseSafeIntColumn(itemRow.version, 'attention_item.version');
          assertExpectedVersionMatch('AttentionItem', targetItemId, expectedVersion, currentVersion);

          const allowedTargets = ATTENTION_STATUS_TRANSITIONS[itemRow.status];
          if (!allowedTargets.has(targetState)) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `AttentionItem transition ${itemRow.status} -> ${targetState} is forbidden`,
              { itemId: targetItemId, fromStatus: itemRow.status, toStatus: targetState },
            );
          }

          const updateRes = await tx.client.query<RawAttentionItemRow>(
            `UPDATE opc.attention_item
             SET status = $3,
                 version = $4,
                 updated_at = $5::timestamptz
             WHERE company_id = $1 AND id = $2 AND version = $6
             RETURNING ${ATTENTION_ITEM_COLUMNS}`,
            [
              tx.companyId,
              targetItemId,
              targetState,
              currentVersion + 1,
              tx.nowIso,
              expectedVersion,
            ],
          );
          if (updateRes.rows.length === 0) {
            throw new OpcError('CONFLICT_CAS', 'AttentionItem CAS update conflicted');
          }
          const view = mapAttentionItemRow(updateRes.rows[0]!);

          return {
            result: view,
            targetType: 'attention_item',
            targetId: view.itemId,
            auditSummary: `Marked attention item ${view.itemId} ${itemRow.status} -> ${view.status}`,
            events: [
              {
                eventType: 'attention.item_state_updated',
                aggregateType: 'attention_item',
                aggregateId: view.itemId,
                correlationKey: view.recipientPrincipalId,
                payload: {
                  itemId: view.itemId,
                  recipientPrincipalId: view.recipientPrincipalId,
                  fromStatus: itemRow.status,
                  toStatus: view.status,
                  version: view.version,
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
          targetType: 'attention_item',
          targetId: targetItemId,
          reason: error.message,
          metadata: payload,
        };
      }
      return null;
    },
  );
}

/**
 * Reads a principal's Founder Attention inbox (`QueryAuthorizedView`, allowed even when stopped).
 * Enforces strict recipient / `audit.read_all` ACL, applies silence filtering strictly to non-`P0` items
 * (`P0` ALWAYS surfaced), groups items strictly for display without collapsing distinct approvals,
 * and computes live `stopProjectionState` from `company_guard`, active leases, and in-flight/`UNKNOWN` dispatches.
 */
export async function getAttentionInbox(
  bus: CommandBus,
  input: GetAttentionInboxInput,
): Promise<CommandExecutionResult<AttentionInboxView>> {
  const targetRecipient =
    input.recipientPrincipalId !== undefined
      ? principalId(input.recipientPrincipalId)
      : principalId(input.actorPrincipalId);
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<AttentionItemStatus>(input.status, ATTENTION_STATUS_SET, 'status')
      : null;
  const categoryFilter =
    input.category !== undefined ? assertNonEmptyText(input.category, 'category') : null;
  if (input.includeSilenced !== undefined && typeof input.includeSilenced !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'includeSilenced must be a boolean');
  }
  const includeSilenced = input.includeSilenced === true;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<AttentionInboxView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetAttentionInbox',
      recipientPrincipalId: targetRecipient,
      status: statusFilter,
      category: categoryFilter,
      includeSilenced,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await buildNestedAuthContext(
        tx.client,
        tx.companyId,
        [{ table: 'opc.principal', id: targetRecipient }],
        [],
        { receiptOwnerPrincipalId: targetRecipient },
      ),
    handler: async (tx) => {
      const recipRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.principal
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, targetRecipient],
      );
      if (recipRes.rows.length === 0) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Recipient principal not found or access denied');
      }

      const prefRes = await tx.client.query<RawAttentionPreferenceRow>(
        `SELECT company_id, principal_id, silenced_priorities_json,
                digest_batch_window_seconds, version, updated_at
         FROM opc.attention_preference
         WHERE company_id = $1 AND principal_id = $2`,
        [tx.companyId, targetRecipient],
      );
      const preference: AttentionPreferenceView =
        prefRes.rows[0] !== undefined
          ? mapAttentionPreferenceRow(prefRes.rows[0])
          : {
              companyId: tx.companyId,
              principalId: targetRecipient,
              silencedPriorities: [],
              digestBatchWindowSeconds: 900,
              version: 0,
              updatedAtIso: null,
            };

      const rawSilenced: readonly AttentionPriority[] = preference.silencedPriorities;
      const effectiveSilencedArray: string[] = rawSilenced.filter((p) => p !== 'P0');

      const countsRes = await tx.client.query<{
        readonly total_matching_count: string;
        readonly silenced_count: string;
      }>(
        `SELECT
           COUNT(*)::text AS total_matching_count,
           COUNT(*) FILTER (
             WHERE priority <> 'P0'
               AND priority = ANY($5::text[])
           )::text AS silenced_count
         FROM opc.attention_item
         WHERE company_id = $1
           AND recipient_principal_id = $2
           AND ($3::text IS NULL OR status = $3)
           AND ($4::text IS NULL OR category = $4)`,
        [tx.companyId, targetRecipient, statusFilter, categoryFilter, effectiveSilencedArray],
      );
      const totalMatchingCount = Number.parseInt(countsRes.rows[0]!.total_matching_count, 10);
      const silencedCount = includeSilenced
        ? 0
        : Number.parseInt(countsRes.rows[0]!.silenced_count, 10);

      const itemRes = await tx.client.query<RawAttentionItemRow>(
        `SELECT ${ATTENTION_ITEM_COLUMNS}
         FROM opc.attention_item
         WHERE company_id = $1
           AND recipient_principal_id = $2
           AND ($3::text IS NULL OR status = $3)
           AND ($4::text IS NULL OR category = $4)
           AND (
             $5::boolean = true
             OR priority = 'P0'
             OR NOT COALESCE(priority = ANY($6::text[]), false)
           )
         ORDER BY
           CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END ASC,
           created_at ASC,
           id ASC
         LIMIT $7`,
        [
          tx.companyId,
          targetRecipient,
          statusFilter,
          categoryFilter,
          includeSilenced,
          effectiveSilencedArray,
          limit,
        ],
      );

      const visibleItems = itemRes.rows.map(mapAttentionItemRow);

      const snapshots: AttentionItemSnapshot[] = visibleItems.map((item) => ({
        id: item.itemId,
        companyId: item.companyId,
        recipientPrincipalId: item.recipientPrincipalId,
        category: item.category,
        priority: item.priority,
        status: item.status,
        title: item.title,
        decisionRef: item.decisionRef,
        paramsHash: item.paramsHash,
        deadlineIso: item.deadlineIso,
        createdAtIso: item.createdAtIso,
      }));
      const displayGroups = groupAttentionItemsForDisplay(snapshots);

      const leaseCountRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.lease
         WHERE company_id = $1
           AND active = true
           AND revoked = false
           AND expires_at > $2::timestamptz`,
        [tx.companyId, tx.nowIso],
      );
      const activeLeaseCount = Number.parseInt(leaseCountRes.rows[0]!.cnt, 10);

      const dispatchCountsRes = await tx.client.query<{
        readonly in_flight_count: string;
        readonly unknown_count: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'HANDOFF_MARKED')::text AS in_flight_count,
           COUNT(*) FILTER (WHERE status = 'UNKNOWN')::text AS unknown_count
         FROM opc.dispatch_attempt
         WHERE company_id = $1
           AND status IN ('HANDOFF_MARKED', 'UNKNOWN')`,
        [tx.companyId],
      );
      const inFlightActionCount = Number.parseInt(
        dispatchCountsRes.rows[0]!.in_flight_count,
        10,
      );
      const unknownActionCount = Number.parseInt(
        dispatchCountsRes.rows[0]!.unknown_count,
        10,
      );

      const stopProjectionState = computeStopProjectionState({
        stopped: tx.guard.stopped,
        activeLeaseCount,
        inFlightActionCount,
        unknownActionCount,
      });

      const view: AttentionInboxView = {
        companyId: tx.companyId,
        recipientPrincipalId: targetRecipient,
        preference,
        items: visibleItems,
        displayGroups,
        silencedCount,
        totalMatchingCount,
        stopProjectionState,
        stopProjection: {
          state: stopProjectionState,
          stopped: tx.guard.stopped,
          stopEpoch: tx.guard.stopEpoch,
          recoveryEpoch: tx.guard.recoveryEpoch,
          activeLeaseCount,
          inFlightActionCount,
          unknownActionCount,
        },
      };

      return {
        result: view,
        targetType: 'attention_item',
        targetId: targetRecipient,
        auditSummary: `Read attention inbox for ${targetRecipient} (${visibleItems.length} visible, ${silencedCount} silenced, stop=${stopProjectionState})`,
      };
    },
  });
}
