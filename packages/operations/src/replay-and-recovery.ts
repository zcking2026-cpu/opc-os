import { createHash, randomUUID } from 'node:crypto';
import {
  DR_RECONCILIATION_FEEDS,
  MAX_ARTIFACT_GC_REF_SCAN,
  REPLAY_MODES,
  assertRunTransition,
  assertStepTransition,
  evaluateArtifactGcCandidate,
  evaluateBreakpointSafety,
  evaluateRecoveryReadiness,
  hasActiveGrant,
  verifyReplayTraceSequence,
  type BreakpointPoint,
  type DrFeedReconciliationStatus,
  type DrReconciliationFeed,
  type RecoveryGuards,
  type RecoveryVerdict,
  type ReplayCallOutcome,
  type ReplayMode,
  type ReplayTraceCall,
  type RunStatus,
  type StepStatus,
} from '@opc/domain';
import type { LocalArtifactStore } from '@opc/gateway';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  backupSnapshotId,
  canonicalizeJson,
  companyId,
  memoryId,
  principalId,
  recoveryDrillId,
  taskId,
  type BackupSnapshotId,
  type CompanyId,
  type MemoryId,
  type PrincipalId,
  type RecoveryDrillId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const REPLAY_OR_SIMULATION_EVIDENCE_REGEX = /^\s*(replay|simulation):/i;
const PG_INT4_MAX = 2_147_483_647;
const ARTIFACT_GC_REF_SCAN_LIMIT = MAX_ARTIFACT_GC_REF_SCAN + 1;
const EXTERNAL_DR_PRODUCER_SENTINEL = principalId('00000000-0000-0000-0000-000000000000');

const REPLAY_MODE_SET: ReadonlySet<string> = new Set(REPLAY_MODES);
const ALLOWED_OFFLINE_REPLAY_MODES: ReadonlySet<ReplayMode> = new Set([
  'INSPECT',
  'OFFLINE_REPLAY',
]);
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

// ============================================================================
// Public Types & Inputs
// ============================================================================

export interface ReplayBreakpointInput {
  readonly point: BreakpointPoint;
  readonly checkpointId?: string | undefined;
  readonly checkpointVerified?: boolean | undefined;
  readonly currentAuthorized?: boolean | undefined;
  readonly leaseLive?: boolean | undefined;
  readonly openGateway?: boolean | undefined;
  readonly unknownEffect?: boolean | undefined;
}

export interface RunOfflineReplayDebugInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly mode?: ReplayMode | undefined;
  readonly fromIso?: string | undefined;
  readonly eventCutoffIso?: string | undefined;
  readonly targetPrincipalId?: PrincipalId | undefined;
  readonly operations?: readonly string[] | undefined;
  readonly limit?: number | undefined;
  readonly breakpoint?: ReplayBreakpointInput | undefined;
  readonly expectedFixtureCalls?: readonly ReplayTraceCall[] | undefined;
  readonly observedCalls?: readonly ReplayTraceCall[] | undefined;
  readonly referencedMemoryIds?: readonly MemoryId[] | undefined;
  readonly referencedSourceRefs?: readonly string[] | undefined;
  readonly inspectReceiptMemoryRefs?: boolean | undefined;
}

export interface RunOfflineReplayDebugResult {
  readonly companyId: CompanyId;
  readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
  readonly valid: boolean;
  readonly diverged: boolean;
  readonly divergenceIndex: number | null;
  readonly divergenceReason: string | null;
  readonly allowed: boolean;
  readonly breakpointBlocked: boolean;
  readonly blockingReasons: readonly string[];
  readonly zeroProductionWritesVerified: true;
  readonly commercialPromotionAllowed: false;
  readonly envelopeConservationOk: boolean;
  readonly commercialFactDigestsOk: boolean;
  readonly checkedEnvelopeCount: number;
  readonly checkedCommercialFactCount: number;
  readonly checkedReceiptCount: number;
  readonly verifiedCount: number;
  readonly observedCalls: readonly ReplayTraceCall[];
  readonly fromIso: string | null;
  readonly eventCutoffIso: string | null;
  readonly revokedOrUnauthorizedRefs: readonly string[];
}

export interface DrFeedCut {
  readonly feed: DrReconciliationFeed;
  readonly rowCount: number;
  readonly sha256: string;
  readonly latestTimestampIso: string | null;
  readonly details: Record<string, unknown>;
}

export interface BackupSnapshotView {
  readonly snapshotId: BackupSnapshotId;
  readonly companyId: CompanyId;
  readonly stopEpochAtBackup: number;
  readonly recoveryEpochAtBackup: number;
  readonly manifestStorageRef: string;
  readonly manifestSha256: string;
  readonly artifactCount: number;
  readonly feedCuts: Readonly<Record<DrReconciliationFeed, DrFeedCut>>;
  readonly createdByPrincipalId: PrincipalId;
  readonly createdAtIso: string;
}

export interface CreateVerifiedBackupSnapshotInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly snapshotId?: BackupSnapshotId | undefined;
  readonly logicalIdPrefix?: string | undefined;
}

export interface ReconciledFeedCutInput {
  readonly reconciled: boolean;
  readonly sha256?: string | undefined;
  readonly unresolvedCount?: number | undefined;
  readonly note?: string | undefined;
}

export interface ExecuteDisasterRecoveryDrillInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly drillId?: RecoveryDrillId | undefined;
  readonly backupSnapshotId: BackupSnapshotId;
  readonly externalAnchorEpoch: number;
  readonly reconciliationInventoryRef: string;
  readonly approvalRef?: string | undefined;
  readonly approved?: boolean | undefined;
  readonly fenceOldSite?: boolean | undefined;
  readonly guards?: Partial<RecoveryGuards> | undefined;
  readonly reconciledFeedCuts?:
    | Readonly<Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>>>
    | undefined;
}

export interface DrFeedReconciliationDetail extends DrFeedReconciliationStatus {
  readonly backupSha256: string | null;
  readonly liveSha256: string;
  readonly backupRowCount: number;
  readonly liveRowCount: number;
}

export interface RecoveryDrillView {
  readonly drillId: RecoveryDrillId;
  readonly companyId: CompanyId;
  readonly backupSnapshotId: BackupSnapshotId;
  readonly priorRecoveryEpoch: number;
  readonly externalAnchorEpoch: number;
  readonly newRecoveryEpoch: number;
  readonly stopEpochAfterDrill: number;
  readonly rpoMs: number;
  readonly rtoMs: number;
  readonly guards: RecoveryGuards;
  readonly feedReconciliation: Readonly<Record<DrReconciliationFeed, DrFeedReconciliationDetail>>;
  readonly verdict: RecoveryVerdict;
  readonly blockingReasons: readonly string[];
  readonly revokedLeaseCount: number;
  readonly revokedAgentTokenCount: number;
  readonly verifiedArtifactCount: number;
  readonly objectVerificationErrors: readonly string[];
  readonly missingRevocationTombstoneIds: readonly string[];
  readonly unresolvedUnknownDispatchCount: number;
  readonly unresolvedUnknownTicketCount: number;
  readonly reconciliationInventoryRef: string;
  readonly approvalRef: string | null;
  readonly executedByPrincipalId: PrincipalId;
  readonly createdAtIso: string;
}

export interface EvaluateArtifactGcPlanInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly policyAllowed?: boolean | undefined;
  readonly deleteIdentityFenced?: boolean | undefined;
  readonly heldArtifactIds?: readonly string[] | undefined;
  readonly expectedGenerationByArtifactId?: Readonly<Record<string, number>> | undefined;
  readonly limit?: number | undefined;
}

export interface ArtifactGcPlanCandidate {
  readonly artifactVersionId: string;
  readonly taskId: TaskId;
  readonly logicalId: string;
  readonly version: number;
  readonly storageRef: string;
  readonly contentHash: string;
  readonly decision: 'DELETE_CANDIDATE' | 'BLOCKED';
  readonly refCount: number;
  readonly refCountScanned: number;
  readonly held: boolean;
  readonly backupDependency: boolean;
  readonly generationMatch: boolean;
  readonly policyAllowed: boolean;
  readonly deleteIdentityFenced: boolean;
  readonly blockingReasons: readonly string[];
  readonly referenceSources: readonly string[];
}

export interface EvaluateArtifactGcPlanResult {
  readonly companyId: CompanyId;
  readonly readOnly: true;
  readonly totalScannedArtifacts: number;
  readonly deleteCandidateCount: number;
  readonly blockedCount: number;
  readonly refCountScanned: number;
  readonly candidates: readonly ArtifactGcPlanCandidate[];
}

export interface ListBackupSnapshotsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly limit?: number | undefined;
}

export interface ListRecoveryDrillsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly backupSnapshotId?: BackupSnapshotId | undefined;
  readonly verdict?: RecoveryVerdict | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Internal Raw Rows & Manifest Shape
// ============================================================================

interface RawCommandReceiptRow {
  readonly id: string;
  readonly company_id: string;
  readonly principal_id: string;
  readonly operation: string;
  readonly idempotency_key: string;
  readonly request_hash: string;
  readonly status: 'SUCCEEDED' | 'ACCEPTED' | 'FAILED';
  readonly result_json: unknown;
  readonly error_code: string | null;
  readonly created_at: Date | string;
}

interface RawArtifactVersionRow {
  readonly id: string;
  readonly task_id: string;
  readonly logical_id: string;
  readonly version: string | number;
  readonly content_hash: string;
  readonly storage_ref: string;
  readonly byte_length: string | number | bigint;
  readonly verification_ref: string | null;
  readonly created_at: Date | string;
}

interface RawMemoryRevocationRow {
  readonly id: string;
  readonly target_ref: string;
  readonly memory_id: string | null;
  readonly source_ref: string | null;
  readonly revocation_epoch: string | number;
  readonly impact_complete: boolean;
  readonly impacted_count: number;
  readonly impacted_refs_json: unknown;
  readonly created_at: Date | string;
}

interface RawBackupSnapshotRow {
  readonly company_id: string;
  readonly id: string;
  readonly stop_epoch_at_backup: string | number;
  readonly recovery_epoch_at_backup: string | number;
  readonly manifest_storage_ref: string;
  readonly manifest_sha256: string;
  readonly artifact_count: number;
  readonly feed_cuts_json: unknown;
  readonly created_by_principal_id: string;
  readonly created_at: Date | string;
}

interface RawRecoveryDrillRow {
  readonly company_id: string;
  readonly id: string;
  readonly backup_snapshot_id: string;
  readonly prior_recovery_epoch: string | number;
  readonly external_anchor_epoch: string | number;
  readonly new_recovery_epoch: string | number;
  readonly rpo_ms: number;
  readonly rto_ms: number;
  readonly guards_json: unknown;
  readonly feed_reconciliation_json: unknown;
  readonly verdict: RecoveryVerdict;
  readonly reconciliation_inventory_ref: string;
  readonly executed_by_principal_id: string;
  readonly created_at: Date | string;
}

interface BackupManifestArtifactEntry {
  readonly artifactVersionId: string;
  readonly taskId: string;
  readonly logicalId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly byteLength: string;
}

interface BackupManifestRevocationEntry {
  readonly revocationId: string;
  readonly targetRef: string;
  readonly memoryId: string | null;
  readonly sourceRef: string | null;
  readonly revocationEpoch: number;
}

interface BackupManifestDocument {
  readonly schemaVersion: 1;
  readonly snapshotId: BackupSnapshotId;
  readonly companyId: CompanyId;
  readonly stopEpochAtBackup: number;
  readonly recoveryEpochAtBackup: number;
  readonly createdAtIso: string;
  readonly createdByPrincipalId: PrincipalId;
  readonly artifactVersions: readonly BackupManifestArtifactEntry[];
  readonly memoryRevocations: readonly BackupManifestRevocationEntry[];
  readonly feedCuts: Readonly<Record<DrReconciliationFeed, DrFeedCut>>;
  readonly backupReceiptMeta: {
    readonly idempotencyKey: string;
    readonly actorPrincipalId: PrincipalId;
  };
}

// ============================================================================
// Validation & Utility Helpers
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

type ReplayRecoveryTenantTable =
  | 'opc.principal'
  | 'opc.memory_identity'
  | 'opc.checkpoint'
  | 'opc.backup_snapshot'
  | 'opc.recovery_drill';

interface TenantRefCheck {
  readonly table: ReplayRecoveryTenantTable;
  readonly id: string | null | undefined;
  readonly requireExists?: boolean | undefined;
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
    const row = res.rows[0];
    if (row === undefined) {
      if (ref.requireExists === true) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Referenced resource not found or access denied');
      }
      continue;
    }
    nestedCompanyIds.push(companyId(row.company_id));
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

function buildMemoryAclSql(
  alias: string,
  companyParam = '$1',
  actorIdParam = '$2',
  actorOrgIdParam = '$3',
  nowParam = '$4',
): string {
  return `(
    ${alias}.owner_principal_id = ${actorIdParam}
    OR ${alias}.scope_ref = 'company:shared'
    OR EXISTS (
      SELECT 1
      FROM opc.grant_record gr
      WHERE gr.company_id = ${companyParam}
        AND gr.principal_id = ${actorIdParam}
        AND gr.revoked_at IS NULL
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowParam}::timestamptz)
        AND gr.permission IN ('memory.read_all', 'audit.read_all')
    )
    OR (
      ${actorOrgIdParam}::uuid IS NOT NULL
      AND ${alias}.org_id IS NOT NULL
      AND ${alias}.org_id = ${actorOrgIdParam}::uuid
      AND ${alias}.scope_ref LIKE 'org:%'
    )
    OR EXISTS (
      SELECT 1
      FROM opc.grant_record gr
      WHERE gr.company_id = ${companyParam}
        AND gr.principal_id = ${actorIdParam}
        AND gr.revoked_at IS NULL
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowParam}::timestamptz)
        AND gr.permission = 'memory.read'
        AND (gr.scope_ref IS NULL OR gr.scope_ref = ${alias}.scope_ref)
        AND (gr.purpose IS NULL OR gr.purpose = ${alias}.purpose)
    )
  )`;
}

function extractMemoryAndSourceRefsFromTraceCalls(
  calls: readonly ReplayTraceCall[] | undefined,
): { readonly memoryIds: readonly MemoryId[]; readonly sourceRefs: readonly string[] } {
  const memIds: MemoryId[] = [];
  const sourceRefs: string[] = [];
  if (calls === undefined) {
    return { memoryIds: memIds, sourceRefs };
  }
  for (const call of calls) {
    if (typeof call.target !== 'string') {
      continue;
    }
    if (call.target.startsWith('memory:')) {
      const rawId = call.target.slice('memory:'.length).trim();
      if (UUID_REGEX.test(rawId)) {
        memIds.push(memoryId(rawId));
      }
    } else if (call.target.startsWith('source:')) {
      const rawSrc = call.target.slice('source:'.length).trim();
      if (rawSrc.length > 0) {
        sourceRefs.push(rawSrc);
      }
    }
  }
  return { memoryIds: memIds, sourceRefs };
}

function extractMemoryAndSourceRefsFromReceiptResult(
  resultJson: unknown,
): { readonly memoryIds: readonly MemoryId[]; readonly sourceRefs: readonly string[] } {
  const memIds: MemoryId[] = [];
  const sourceRefs: string[] = [];
  if (!isPlainRecord(resultJson)) {
    return { memoryIds: memIds, sourceRefs };
  }
  const maybeMemory = resultJson['memory'];
  if (isPlainRecord(maybeMemory)) {
    const rawMemId = maybeMemory['memoryId'];
    if (typeof rawMemId === 'string' && UUID_REGEX.test(rawMemId)) {
      memIds.push(memoryId(rawMemId));
    }
    const rawSrcRef = maybeMemory['sourceRef'];
    if (typeof rawSrcRef === 'string' && rawSrcRef.trim().length > 0) {
      sourceRefs.push(rawSrcRef.trim());
    }
  }
  const maybeMemories = resultJson['memories'];
  if (Array.isArray(maybeMemories)) {
    for (const item of maybeMemories) {
      if (isPlainRecord(item)) {
        const rawMemId = item['memoryId'];
        if (typeof rawMemId === 'string' && UUID_REGEX.test(rawMemId)) {
          memIds.push(memoryId(rawMemId));
        }
        const rawSrcRef = item['sourceRef'];
        if (typeof rawSrcRef === 'string' && rawSrcRef.trim().length > 0) {
          sourceRefs.push(rawSrcRef.trim());
        }
      }
    }
  }
  return { memoryIds: memIds, sourceRefs };
}

function toIsoString(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return parseTimestampColumn(value, 'timestamp').iso;
}

function maxIso(values: readonly (string | null)[]): string | null {
  let maxMs = -1;
  let maxVal: string | null = null;
  for (const val of values) {
    if (val === null) {
      continue;
    }
    const ms = Date.parse(val);
    if (Number.isFinite(ms) && ms > maxMs) {
      maxMs = ms;
      maxVal = val;
    }
  }
  return maxVal;
}

// ============================================================================
// 1. Offline Deterministic Replay Debugger (DBG-01, DBG-02, DBG-T01..T12)
// ============================================================================

/**
 * Executes the strictly read-only offline Replay Debugger (`QueryAuthorizedView`).
 * - Executes ZERO DB mutations and ZERO external network/MCP/model calls.
 * - Rejects `'AUTHORIZED_PRODUCTION'` and `'ISOLATED_LIVE_EVAL'` with `FORBIDDEN` + `DENY` audit.
 * - Evaluates `@opc/domain`'s `evaluateBreakpointSafety` against live lease/gateway/dispatch state.
 * - Enforces live memory ACL & `opc.memory_revocation` tombstones even for historical cutoffs (`DBG-T04`).
 * - Verifies causal trace sequence via `verifyReplayTraceSequence` (`DBG-T01`, `DBG-T02`).
 * - Verifies `Envelope` conservation & `commercial_fact` digests (`DBG-T12`).
 */
export async function runOfflineReplayDebug(
  bus: CommandBus,
  input: RunOfflineReplayDebugInput,
): Promise<CommandExecutionResult<RunOfflineReplayDebugResult>> {
  const rawMode = input.mode ?? 'OFFLINE_REPLAY';
  if (typeof rawMode !== 'string' || !REPLAY_MODE_SET.has(rawMode)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid replay mode: ${String(rawMode)}`, {
      mode: rawMode,
    });
  }
  const requestedMode = rawMode as ReplayMode;

  const fromParsed = parseStrictIsoTimestamp(input.fromIso, 'fromIso');
  const cutoffParsed = parseStrictIsoTimestamp(input.eventCutoffIso, 'eventCutoffIso');
  if (fromParsed !== null && cutoffParsed !== null && fromParsed.ms > cutoffParsed.ms) {
    throw new OpcError('VALIDATION_ERROR', 'fromIso must not be after eventCutoffIso', {
      fromIso: fromParsed.iso,
      eventCutoffIso: cutoffParsed.iso,
    });
  }

  const targetPrincipalFilter =
    input.targetPrincipalId !== undefined ? principalId(input.targetPrincipalId) : null;
  const operationsFilter =
    input.operations !== undefined
      ? input.operations.map((op, idx) => assertNonEmptyText(op, `operations[${idx}]`))
      : null;
  if (operationsFilter !== null && operationsFilter.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'operations filter must not be an empty array');
  }
  const limit = parseLimit(input.limit, 1000, 5000);
  const inspectReceiptMemoryRefs = input.inspectReceiptMemoryRefs === true;

  let breakpointConfig: {
    readonly point: BreakpointPoint;
    readonly checkpointId: string | null;
    readonly checkpointVerified: boolean | undefined;
    readonly currentAuthorized: boolean | undefined;
    readonly leaseLive: boolean;
    readonly openGateway: boolean;
    readonly unknownEffect: boolean;
  } | null = null;
  if (input.breakpoint !== undefined) {
    const checkpointId =
      input.breakpoint.checkpointId !== undefined
        ? assertUuidString(input.breakpoint.checkpointId, 'breakpoint.checkpointId')
        : null;
    breakpointConfig = {
      point: input.breakpoint.point,
      checkpointId,
      checkpointVerified: input.breakpoint.checkpointVerified,
      currentAuthorized: input.breakpoint.currentAuthorized,
      leaseLive: input.breakpoint.leaseLive === true,
      openGateway: input.breakpoint.openGateway === true,
      unknownEffect: input.breakpoint.unknownEffect === true,
    };
  }

  const explicitMemoryIds = (input.referencedMemoryIds ?? []).map((id) => memoryId(id));
  const explicitSourceRefs = (input.referencedSourceRefs ?? []).map((ref, idx) =>
    assertNonEmptyText(ref, `referencedSourceRefs[${idx}]`),
  );

  const expectedTraceRefs = extractMemoryAndSourceRefsFromTraceCalls(input.expectedFixtureCalls);
  const observedTraceRefs = extractMemoryAndSourceRefsFromTraceCalls(input.observedCalls);
  const preflightMemoryIds = [
    ...new Set<MemoryId>([
      ...explicitMemoryIds,
      ...expectedTraceRefs.memoryIds,
      ...observedTraceRefs.memoryIds,
    ]),
  ].sort();
  const preflightSourceRefs = [
    ...new Set<string>([
      ...explicitSourceRefs,
      ...expectedTraceRefs.sourceRefs,
      ...observedTraceRefs.sourceRefs,
    ]),
  ].sort();

  const payload = {
    view: 'RunOfflineReplayDebug',
    mode: requestedMode,
    fromIso: fromParsed?.iso ?? null,
    eventCutoffIso: cutoffParsed?.iso ?? null,
    targetPrincipalId: targetPrincipalFilter,
    operations: operationsFilter,
    limit,
    hasBreakpoint: breakpointConfig !== null,
    expectedFixtureCount: input.expectedFixtureCalls?.length ?? null,
    observedCallsCount: input.observedCalls?.length ?? null,
    referencedMemoryIds: preflightMemoryIds,
    referencedSourceRefs: preflightSourceRefs,
    inspectReceiptMemoryRefs,
  };

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RunOfflineReplayDebugResult>({
        command: 'QueryAuthorizedView',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        // Note: intentionally omit idempotencyKey on QueryAuthorizedView so ZERO receipt/outbox writes occur!
        payload,
        resolveAuthContext: async (tx) => {
          const refs: TenantRefCheck[] = preflightMemoryIds.map((id) => ({
            table: 'opc.memory_identity' as const,
            id,
            requireExists: true,
          }));
          if (targetPrincipalFilter !== null) {
            refs.push({
              table: 'opc.principal',
              id: targetPrincipalFilter,
              requireExists: false,
            });
          }
          if (breakpointConfig?.checkpointId !== null && breakpointConfig?.checkpointId !== undefined) {
            refs.push({
              table: 'opc.checkpoint',
              id: breakpointConfig.checkpointId,
              requireExists: false,
            });
          }
          return await collectNestedCompanyContext(tx.client, tx.companyId, refs);
        },
        handler: async (tx) => {
          if (!ALLOWED_OFFLINE_REPLAY_MODES.has(requestedMode)) {
            const denyReason = `Replay debugger strictly forbids mode ${requestedMode}; only INSPECT and OFFLINE_REPLAY are permitted`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'QueryAuthorizedView',
              targetType: 'replay_debug',
              targetId: tx.companyId,
              reason: denyReason,
              metadata: { mode: requestedMode },
            });
            throw new OpcError('FORBIDDEN', denyReason, { mode: requestedMode });
          }

          const safeMode = requestedMode as 'INSPECT' | 'OFFLINE_REPLAY';
          const canReadAll = hasActiveGrant(tx.actor.grants, 'audit.read_all', tx.nowMs);
          if (
            !canReadAll &&
            targetPrincipalFilter !== null &&
            targetPrincipalFilter !== tx.actor.principalId
          ) {
            const denyReason = `Principal ${tx.actor.principalId} lacks active audit.read_all grant to replay receipts for ${targetPrincipalFilter}`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'QueryAuthorizedView',
              targetType: 'replay_debug',
              targetId: tx.companyId,
              reason: denyReason,
              metadata: {
                mode: safeMode,
                targetPrincipalId: targetPrincipalFilter,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, {
              targetPrincipalId: targetPrincipalFilter,
            });
          }

          // Unprivileged actors without active audit.read_all may inspect only their own receipts.
          const effectivePrincipalFilter = canReadAll
            ? targetPrincipalFilter
            : tx.actor.principalId;

          // Load recorded command receipts deterministically within [fromIso, eventCutoffIso].
          const receiptRes = await tx.client.query<RawCommandReceiptRow>(
            `SELECT id, company_id, principal_id, operation, idempotency_key,
                    request_hash, status, result_json, error_code, created_at
             FROM opc.command_receipt
             WHERE company_id = $1
               AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
               AND ($3::timestamptz IS NULL OR created_at <= $3::timestamptz)
               AND ($4::uuid IS NULL OR principal_id = $4::uuid)
               AND ($5::text[] IS NULL OR operation = ANY($5::text[]))
             ORDER BY created_at ASC, id ASC
             LIMIT $6`,
            [
              tx.companyId,
              fromParsed?.iso ?? null,
              cutoffParsed?.iso ?? null,
              effectivePrincipalFilter,
              operationsFilter,
              limit,
            ],
          );

          const dbObservedCalls: ReplayTraceCall[] = receiptRes.rows.map((row, idx) => ({
            tick: idx + 1,
            key: row.idempotency_key,
            operation: row.operation,
            target: row.company_id,
            requestHash: row.request_hash,
            outcome:
              row.status === 'SUCCEEDED' || row.status === 'ACCEPTED' ? 'OBSERVED' : 'REJECTED',
            resultHash: sha256Canonical(row.result_json),
          }));

          // Collect all referenced memory IDs & source refs for live ACL + revocation verification (DBG-T04).
          const allMemIdSet = new Set<MemoryId>(preflightMemoryIds);
          const allSrcRefSet = new Set<string>(preflightSourceRefs);
          if (inspectReceiptMemoryRefs) {
            for (const row of receiptRes.rows) {
              const extracted = extractMemoryAndSourceRefsFromReceiptResult(row.result_json);
              for (const mid of extracted.memoryIds) {
                allMemIdSet.add(mid);
              }
              for (const sref of extracted.sourceRefs) {
                allSrcRefSet.add(sref);
              }
            }
          }

          const revokedOrUnauthorizedRefs: string[] = [];

          // Verify every referenced memoryId against LIVE tenant, ACL (tx.nowIso), memory_head & memory_revocation!
          for (const memId of [...allMemIdSet].sort()) {
            const memRes = await tx.client.query<{
              readonly company_id: string;
              readonly acl_allowed: boolean;
              readonly latest_status: string | null;
              readonly revocation_epoch: string | number | null;
              readonly stale: boolean | null;
              readonly tombstone_present: boolean;
            }>(
              `WITH RECURSIVE lineage_ancestors(ref, visited, depth) AS (
                 SELECT ('memory:' || $5::uuid::text)::text, ARRAY[('memory:' || $5::uuid::text)::text], 0
                 UNION ALL
                 SELECT e.target_ref, la.visited || e.target_ref, la.depth + 1
                 FROM lineage_ancestors la
                 JOIN opc.asset_lineage_edge e
                   ON e.company_id = $1::uuid
                  AND e.source_ref = la.ref
                  AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
                 WHERE la.depth < 64
                   AND NOT (e.target_ref = ANY(la.visited))
               )
               SELECT
                 mi.company_id,
                 ${buildMemoryAclSql('mi', '$1::uuid', '$2::uuid', '$3', '$4')} AS acl_allowed,
                 mh.latest_status,
                 mh.revocation_epoch,
                 mh.stale,
                 (
                   EXISTS (
                     SELECT 1
                     FROM opc.memory_revocation r
                     WHERE r.company_id = $1::uuid
                       AND (
                         r.memory_id = mi.id
                         OR r.impacted_refs_json ? ('memory:' || mi.id::text)
                         OR EXISTS (
                           SELECT 1
                           FROM opc.memory_revision mr
                           WHERE mr.company_id = mi.company_id
                             AND mr.memory_id = mi.id
                             AND mr.source_ref = r.source_ref
                         )
                       )
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM lineage_ancestors la
                     WHERE EXISTS (
                       SELECT 1
                       FROM opc.memory_revocation r
                       WHERE r.company_id = $1::uuid
                         AND (
                           r.target_ref = la.ref
                           OR (r.memory_id IS NOT NULL AND ('memory:' || r.memory_id::text) = la.ref)
                           OR (r.source_ref IS NOT NULL AND (r.source_ref = la.ref OR ('source:' || r.source_ref) = la.ref))
                           OR r.impacted_refs_json ? la.ref
                         )
                     )
                     OR EXISTS (
                       SELECT 1
                       FROM opc.memory_head mh2
                       WHERE mh2.company_id = $1::uuid
                         AND ('memory:' || mh2.memory_id::text) = la.ref
                         AND (
                           mh2.revocation_epoch > 0
                           OR mh2.stale = true
                           OR mh2.latest_status IN ('INVALIDATED', 'DELETED')
                         )
                     )
                   )
                 ) AS tombstone_present
               FROM opc.memory_identity mi
               LEFT JOIN opc.memory_head mh
                 ON mh.company_id = mi.company_id
                AND mh.memory_id = mi.id
               WHERE mi.id = $5::uuid`,
              [tx.companyId, tx.actor.principalId, tx.actor.orgId, tx.nowIso, memId],
            );

            const memRow = memRes.rows[0];
            if (memRow === undefined || memRow.company_id !== tx.companyId) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Referenced memory not found or access denied',
              );
            }

            const revEpoch =
              memRow.revocation_epoch !== null
                ? parseSafeIntColumn(memRow.revocation_epoch, 'memory_head.revocation_epoch')
                : 0;
            const isRevoked =
              memRow.tombstone_present ||
              revEpoch > 0 ||
              memRow.stale === true ||
              memRow.latest_status === 'INVALIDATED' ||
              memRow.latest_status === 'DELETED';

            if (!memRow.acl_allowed || isRevoked) {
              revokedOrUnauthorizedRefs.push(`memory:${memId}`);
            }
          }

          // Verify every referenced sourceRef against LIVE memory_revocation tombstones, memory_head & ACL!
          for (const rawSrcRef of [...allSrcRefSet].sort()) {
            const bareSource = rawSrcRef.startsWith('source:')
              ? rawSrcRef.slice('source:'.length)
              : rawSrcRef;
            const prefixedSource = `source:${bareSource}`;

            const srcCheckRes = await tx.client.query<{
              readonly tombstone_present: boolean;
              readonly linked_count: string;
              readonly unauthorized_or_revoked_linked: string;
            }>(
              `WITH RECURSIVE src_ancestors(ref, visited, depth) AS (
                 SELECT unnest(ARRAY[$2::text, $3::text]), ARRAY[$2::text, $3::text], 0
                 UNION ALL
                 SELECT e.target_ref, sa.visited || e.target_ref, sa.depth + 1
                 FROM src_ancestors sa
                 JOIN opc.asset_lineage_edge e
                   ON e.company_id = $1
                  AND e.source_ref = sa.ref
                  AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
                 WHERE sa.depth < 64
                   AND NOT (e.target_ref = ANY(sa.visited))
               )
               SELECT
                 (
                   EXISTS (
                     SELECT 1
                     FROM opc.memory_revocation r
                     WHERE r.company_id = $1
                       AND (
                         r.source_ref IN ($2, $3)
                         OR r.target_ref IN ($2, $3)
                         OR r.impacted_refs_json ? $2
                         OR r.impacted_refs_json ? $3
                       )
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM src_ancestors sa
                     WHERE EXISTS (
                       SELECT 1
                       FROM opc.memory_revocation r
                       WHERE r.company_id = $1
                         AND (
                           r.target_ref = sa.ref
                           OR (r.memory_id IS NOT NULL AND ('memory:' || r.memory_id::text) = sa.ref)
                           OR (r.source_ref IS NOT NULL AND (r.source_ref = sa.ref OR ('source:' || r.source_ref) = sa.ref))
                           OR r.impacted_refs_json ? sa.ref
                         )
                     )
                     OR EXISTS (
                       SELECT 1
                       FROM opc.memory_head mh2
                       WHERE mh2.company_id = $1
                         AND ('memory:' || mh2.memory_id::text) = sa.ref
                         AND (
                           mh2.revocation_epoch > 0
                           OR mh2.stale = true
                           OR mh2.latest_status IN ('INVALIDATED', 'DELETED')
                         )
                     )
                   )
                 ) AS tombstone_present,
                 (
                   SELECT COUNT(DISTINCT mr.memory_id)::text
                   FROM opc.memory_revision mr
                   WHERE mr.company_id = $1 AND mr.source_ref IN ($2, $3)
                 ) AS linked_count,
                 (
                   SELECT COUNT(DISTINCT mi.id)::text
                   FROM opc.memory_revision mr
                   JOIN opc.memory_identity mi
                     ON mi.company_id = mr.company_id
                    AND mi.id = mr.memory_id
                   LEFT JOIN opc.memory_head mh
                     ON mh.company_id = mi.company_id
                    AND mh.memory_id = mi.id
                   WHERE mr.company_id = $1
                     AND mr.source_ref IN ($2, $3)
                     AND (
                       NOT (${buildMemoryAclSql('mi', '$1', '$4', '$5', '$6')})
                       OR mh.revocation_epoch > 0
                       OR mh.stale = true
                       OR mh.latest_status IN ('INVALIDATED', 'DELETED')
                     )
                 ) AS unauthorized_or_revoked_linked`,
              [
                tx.companyId,
                bareSource,
                prefixedSource,
                tx.actor.principalId,
                tx.actor.orgId,
                tx.nowIso,
              ],
            );

            const srcRow = srcCheckRes.rows[0]!;
            const linkedRevokedOrUnauth = Number.parseInt(
              srcRow.unauthorized_or_revoked_linked,
              10,
            );
            if (srcRow.tombstone_present || linkedRevokedOrUnauth > 0) {
              revokedOrUnauthorizedRefs.push(prefixedSource);
            }
          }

          if (revokedOrUnauthorizedRefs.length > 0) {
            const denyReason = `Replay blocked: revoked or unauthorized memory/source reference(s): ${revokedOrUnauthorizedRefs.join(', ')}`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'QueryAuthorizedView',
              targetType: 'replay_debug',
              targetId: tx.companyId,
              reason: denyReason,
              metadata: {
                mode: safeMode,
                eventCutoffIso: cutoffParsed?.iso ?? null,
                revokedOrUnauthorizedRefs,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, { revokedOrUnauthorizedRefs });
          }

          // Evaluate breakpoint safety against LIVE leases, open gateway tickets & unresolved dispatches (DBG-T03).
          let allowed = true;
          let breakpointBlocked = false;
          let blockingReasons: readonly string[] = [];

          if (breakpointConfig !== null) {
            const liveLeaseRes = await tx.client.query<{ readonly cnt: string }>(
              `SELECT COUNT(*)::text AS cnt
               FROM opc.lease
               WHERE company_id = $1
                 AND active = true
                 AND revoked = false
                 AND expires_at > $2::timestamptz`,
              [tx.companyId, tx.nowIso],
            );
            const liveLeaseCount = Number.parseInt(liveLeaseRes.rows[0]!.cnt, 10);

            const ticketCountsRes = await tx.client.query<{
              readonly open_gateway_cnt: string;
              readonly unknown_cnt: string;
            }>(
              `SELECT
                 COUNT(*) FILTER (WHERE state IN ('RESERVED', 'HANDOFF_MARKED'))::text AS open_gateway_cnt,
                 COUNT(*) FILTER (WHERE state = 'UNKNOWN')::text AS unknown_cnt
               FROM opc.agent_request_ticket
               WHERE company_id = $1
                 AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')`,
              [tx.companyId],
            );
            const openTicketCount = Number.parseInt(
              ticketCountsRes.rows[0]!.open_gateway_cnt,
              10,
            );
            const unknownTicketCount = Number.parseInt(ticketCountsRes.rows[0]!.unknown_cnt, 10);

            const dispatchCountsRes = await tx.client.query<{
              readonly handoff_cnt: string;
              readonly unknown_cnt: string;
            }>(
              `SELECT
                 COUNT(*) FILTER (WHERE status IN ('HANDOFF_MARKED', 'ACKNOWLEDGED'))::text AS handoff_cnt,
                 COUNT(*) FILTER (WHERE status = 'UNKNOWN')::text AS unknown_cnt
               FROM opc.dispatch_attempt
               WHERE company_id = $1
                 AND status IN ('HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')`,
              [tx.companyId],
            );
            const handoffDispatchCount = Number.parseInt(
              dispatchCountsRes.rows[0]!.handoff_cnt,
              10,
            );
            const unknownDispatchCount = Number.parseInt(
              dispatchCountsRes.rows[0]!.unknown_cnt,
              10,
            );

            let checkpointExistsOk = true;
            if (breakpointConfig.checkpointId !== null) {
              const cpRes = await tx.client.query<{ readonly id: string }>(
                `SELECT id
                 FROM opc.checkpoint
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, breakpointConfig.checkpointId],
              );
              checkpointExistsOk = cpRes.rows.length > 0;
            }

            const bpDecision = evaluateBreakpointSafety({
              point: breakpointConfig.point,
              currentAuthorized: breakpointConfig.currentAuthorized ?? true,
              leaseLive: breakpointConfig.leaseLive || liveLeaseCount > 0,
              openGateway:
                breakpointConfig.openGateway || openTicketCount > 0 || handoffDispatchCount > 0,
              unknownEffect:
                breakpointConfig.unknownEffect ||
                unknownTicketCount > 0 ||
                unknownDispatchCount > 0,
              checkpointVerified:
                checkpointExistsOk && (breakpointConfig.checkpointVerified ?? true),
            });

            if (!bpDecision.allowed) {
              allowed = false;
              breakpointBlocked = true;
              blockingReasons = bpDecision.reasons;
            }
          }

          // Strict trace sequence verification (DBG-T01, DBG-T02).
          const observedCalls = input.observedCalls ?? dbObservedCalls;
          const expectedCalls = input.expectedFixtureCalls ?? observedCalls;
          const traceVerification = verifyReplayTraceSequence(expectedCalls, observedCalls);

          // Read-only ledger invariant verification: BigInt envelope conservation & commercial_fact digests.
          const envRes = await tx.client.query<{
            readonly id: string;
            readonly cap: string | number | bigint;
            readonly free: string | number | bigint;
            readonly delegated: string | number | bigint;
            readonly held: string | number | bigint;
            readonly risk: string | number | bigint;
            readonly actual: string | number | bigint;
          }>(
            `SELECT id, cap, free, delegated, held, risk, actual
             FROM opc.envelope
             WHERE company_id = $1
             ORDER BY id ASC`,
            [tx.companyId],
          );
          let envelopeConservationOk = true;
          for (const env of envRes.rows) {
            const cap = parseBigIntColumn(env.cap, 'envelope.cap');
            const free = parseBigIntColumn(env.free, 'envelope.free');
            const delegated = parseBigIntColumn(env.delegated, 'envelope.delegated');
            const held = parseBigIntColumn(env.held, 'envelope.held');
            const risk = parseBigIntColumn(env.risk, 'envelope.risk');
            const actual = parseBigIntColumn(env.actual, 'envelope.actual');
            if (
              cap < 0n ||
              free < 0n ||
              delegated < 0n ||
              held < 0n ||
              risk < 0n ||
              actual < 0n ||
              cap !== free + delegated + held + risk + actual
            ) {
              envelopeConservationOk = false;
              break;
            }
          }

          const factRes = await tx.client.query<{
            readonly id: string;
            readonly payload_hash: string;
            readonly kind: string;
            readonly evidence_ref: string;
          }>(
            `SELECT id, payload_hash, kind, evidence_ref
             FROM opc.commercial_fact
             WHERE company_id = $1
             ORDER BY id ASC`,
            [tx.companyId],
          );
          let commercialFactDigestsOk = true;
          for (const fact of factRes.rows) {
            if (
              !SHA256_HEX_REGEX.test(fact.payload_hash) ||
              (fact.kind !== 'ESTIMATED' && REPLAY_OR_SIMULATION_EVIDENCE_REGEX.test(fact.evidence_ref))
            ) {
              commercialFactDigestsOk = false;
              break;
            }
          }

          const valid =
            allowed &&
            !traceVerification.diverged &&
            envelopeConservationOk &&
            commercialFactDigestsOk;

          const result: RunOfflineReplayDebugResult = {
            companyId: tx.companyId,
            mode: safeMode,
            valid,
            diverged: traceVerification.diverged,
            divergenceIndex: traceVerification.valid ? null : traceVerification.divergenceIndex,
            divergenceReason: traceVerification.valid ? null : traceVerification.reason,
            allowed,
            breakpointBlocked,
            blockingReasons,
            zeroProductionWritesVerified: true,
            commercialPromotionAllowed: false,
            envelopeConservationOk,
            commercialFactDigestsOk,
            checkedEnvelopeCount: envRes.rows.length,
            checkedCommercialFactCount: factRes.rows.length,
            checkedReceiptCount: receiptRes.rows.length,
            verifiedCount: traceVerification.valid ? traceVerification.verifiedCount : 0,
            observedCalls,
            fromIso: fromParsed?.iso ?? null,
            eventCutoffIso: cutoffParsed?.iso ?? null,
            revokedOrUnauthorizedRefs,
          };

          return {
            result,
            targetType: 'replay_debug',
            targetId: tx.companyId,
            auditSummary: `Executed offline replay (${safeMode}): valid=${String(valid)}, diverged=${String(traceVerification.diverged)}, receipts=${receiptRes.rows.length}`,
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'QueryAuthorizedView',
          targetType: 'replay_debug',
          targetId: input.companyId,
          reason: error.message,
          metadata: {
            mode: requestedMode,
            referencedMemoryIds: preflightMemoryIds,
            referencedSourceRefs: preflightSourceRefs,
          },
        };
      }
      return null;
    },
  );
}

// ============================================================================
// 2. 6-Feed DR Cuts, Verified Backup Snapshot & recovery_epoch DR Drill
// ============================================================================

async function computeDrFeedCutsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  options?: {
    readonly backupSnapshotId?: BackupSnapshotId | undefined;
    readonly backupCreatedAtIso?: string | undefined;
    readonly baselineReceiptIds?: ReadonlySet<string> | undefined;
  },
): Promise<{
  readonly liveCuts: Readonly<Record<DrReconciliationFeed, DrFeedCut>>;
  readonly receiptIds: readonly string[];
  readonly baselineComparableApprovalIdempotencySha256: string;
  readonly unresolvedUnknownDispatchCount: number;
  readonly unresolvedUnknownTicketCount: number;
  readonly activeUnfencedLeaseCount: number;
  readonly activeAgentTokenCount: number;
  readonly unisolatedInFlightDispatchCount: number;
}> {
  // 1. revocations_deletions: memory_revocation + memory_head
  const revRows = (
    await client.query<RawMemoryRevocationRow>(
      `SELECT id, target_ref, memory_id, source_ref, revocation_epoch,
              impact_complete, impacted_count, impacted_refs_json, created_at
       FROM opc.memory_revocation
       WHERE company_id = $1
       ORDER BY revocation_epoch ASC, id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const headRows = (
    await client.query<{
      readonly memory_id: string;
      readonly current_version: string | number;
      readonly latest_status: string;
      readonly revocation_epoch: string | number;
      readonly stale: boolean;
      readonly updated_at: Date | string;
    }>(
      `SELECT memory_id, current_version, latest_status, revocation_epoch, stale, updated_at
       FROM opc.memory_head
       WHERE company_id = $1
       ORDER BY memory_id ASC`,
      [targetCompanyId],
    )
  ).rows;

  const revocationsPayload = {
    revocations: revRows.map((r) => ({
      id: r.id,
      targetRef: r.target_ref,
      memoryId: r.memory_id,
      sourceRef: r.source_ref,
      revocationEpoch: parseSafeIntColumn(r.revocation_epoch, 'memory_revocation.revocation_epoch'),
      impactComplete: r.impact_complete,
      impactedCount: r.impacted_count,
    })),
    heads: headRows.map((h) => ({
      memoryId: h.memory_id,
      currentVersion: parseSafeIntColumn(h.current_version, 'memory_head.current_version'),
      latestStatus: h.latest_status,
      revocationEpoch: parseSafeIntColumn(h.revocation_epoch, 'memory_head.revocation_epoch'),
      stale: h.stale,
    })),
  };
  const revocationsCut: DrFeedCut = {
    feed: 'revocations_deletions',
    rowCount: revRows.length + headRows.length,
    sha256: sha256Canonical(revocationsPayload),
    latestTimestampIso: maxIso([
      ...revRows.map((r) => toIsoString(r.created_at)),
      ...headRows.map((h) => toIsoString(h.updated_at)),
    ]),
    details: {
      revocationCount: revRows.length,
      memoryHeadCount: headRows.length,
    },
  };

  // 2. approval_idempotency: approval + command_receipt
  const approvalRows = (
    await client.query<{
      readonly id: string;
      readonly action_intent_id: string;
      readonly params_hash: string;
      readonly remaining: number;
      readonly status: string;
      readonly version: string | number;
      readonly updated_at: Date | string;
    }>(
      `SELECT id, action_intent_id, params_hash, remaining, status, version, updated_at
       FROM opc.approval
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const receiptRows = (
    await client.query<RawCommandReceiptRow>(
      `SELECT id, company_id, principal_id, operation, idempotency_key,
              request_hash, status, result_json, error_code, created_at
       FROM opc.command_receipt
       WHERE company_id = $1
       ORDER BY created_at ASC, id ASC`,
      [targetCompanyId],
    )
  ).rows;

  const mapApprovalCutEntry = (a: (typeof approvalRows)[number]) => ({
    id: a.id,
    actionIntentId: a.action_intent_id,
    paramsHash: a.params_hash,
    remaining: a.remaining,
    status: a.status,
    version: parseSafeIntColumn(a.version, 'approval.version'),
  });
  const mapReceiptCutEntry = (r: RawCommandReceiptRow) => ({
    id: r.id,
    principalId: r.principal_id,
    operation: r.operation,
    idempotencyKey: r.idempotency_key,
    requestHash: r.request_hash,
    status: r.status,
  });

  const isDrDrillReceipt = (r: RawCommandReceiptRow): boolean =>
    r.operation === 'ReconcileFact' &&
    isPlainRecord(r.result_json) &&
    typeof r.result_json['drillId'] === 'string';

  const backupCreatedMs =
    options?.backupCreatedAtIso !== undefined ? Date.parse(options.backupCreatedAtIso) : null;
  const baselineReceiptIds = options?.baselineReceiptIds;
  const filteredReceiptsForBaseline = receiptRows.filter((r) => {
    if (baselineReceiptIds !== undefined) {
      if (baselineReceiptIds.has(r.id)) {
        return true;
      }
      if (
        r.operation === 'PublishCapability' &&
        options?.backupSnapshotId !== undefined &&
        isPlainRecord(r.result_json) &&
        r.result_json['snapshotId'] === options.backupSnapshotId
      ) {
        return false;
      }
      if (
        r.operation === 'StopCompany' ||
        r.operation === 'QueryAuthorizedView' ||
        isDrDrillReceipt(r)
      ) {
        return false;
      }
      return true;
    }

    if (options?.backupSnapshotId !== undefined && r.operation === 'PublishCapability') {
      if (
        isPlainRecord(r.result_json) &&
        r.result_json['snapshotId'] === options.backupSnapshotId
      ) {
        return false;
      }
    }
    if (
      backupCreatedMs !== null &&
      (r.operation === 'StopCompany' ||
        r.operation === 'QueryAuthorizedView' ||
        isDrDrillReceipt(r))
    ) {
      const createdMs = Date.parse(toIsoString(r.created_at) ?? '');
      if (Number.isFinite(createdMs) && createdMs >= backupCreatedMs) {
        return false;
      }
    }
    return true;
  });

  // When evaluating a DR drill against a backup snapshot, exclude post-backup DR drill receipts
  // themselves so re-running a drill after fixing drift keeps the same live approval_idempotency digest.
  const liveReceiptsForCut =
    options?.backupSnapshotId !== undefined
      ? receiptRows.filter((r) => {
          if (baselineReceiptIds !== undefined) {
            return baselineReceiptIds.has(r.id) || !isDrDrillReceipt(r);
          }
          if (backupCreatedMs !== null && isDrDrillReceipt(r)) {
            const createdMs = Date.parse(toIsoString(r.created_at) ?? '');
            if (Number.isFinite(createdMs) && createdMs >= backupCreatedMs) {
              return false;
            }
          }
          return true;
        })
      : receiptRows;

  const approvalCut: DrFeedCut = {
    feed: 'approval_idempotency',
    rowCount: approvalRows.length + liveReceiptsForCut.length,
    sha256: sha256Canonical({
      approvals: approvalRows.map(mapApprovalCutEntry),
      receipts: liveReceiptsForCut.map(mapReceiptCutEntry),
    }),
    latestTimestampIso: maxIso([
      ...approvalRows.map((a) => toIsoString(a.updated_at)),
      ...liveReceiptsForCut.map((r) => toIsoString(r.created_at)),
    ]),
    details: {
      approvalCount: approvalRows.length,
      receiptCount: liveReceiptsForCut.length,
    },
  };
  const baselineComparableApprovalIdempotencySha256 = sha256Canonical({
    approvals: approvalRows.map(mapApprovalCutEntry),
    receipts: filteredReceiptsForBaseline.map(mapReceiptCutEntry),
  });

  // 3. actions: action_intent + dispatch_attempt
  const intentRows = (
    await client.query<{
      readonly id: string;
      readonly capability_ref: string;
      readonly business_key: string;
      readonly params_hash: string;
      readonly status: string;
      readonly version: string | number;
      readonly updated_at: Date | string;
    }>(
      `SELECT id, capability_ref, business_key, params_hash, status, version, updated_at
       FROM opc.action_intent
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const attemptRows = (
    await client.query<{
      readonly id: string;
      readonly action_intent_id: string;
      readonly attempt_no: number;
      readonly status: string;
      readonly stop_epoch: string | number;
      readonly provider_receipt_ref: string | null;
      readonly version: string | number;
      readonly lease_id: string;
      readonly updated_at: Date | string;
    }>(
      `SELECT id, action_intent_id, attempt_no, status, stop_epoch, provider_receipt_ref,
              version, lease_id, updated_at
       FROM opc.dispatch_attempt
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;

  let unresolvedUnknownDispatchCount = 0;
  for (const att of attemptRows) {
    if (att.status === 'HANDOFF_MARKED' || att.status === 'UNKNOWN') {
      unresolvedUnknownDispatchCount += 1;
    }
  }

  const actionsCut: DrFeedCut = {
    feed: 'actions',
    rowCount: intentRows.length + attemptRows.length,
    sha256: sha256Canonical({
      intents: intentRows.map((i) => ({
        id: i.id,
        capabilityRef: i.capability_ref,
        businessKey: i.business_key,
        paramsHash: i.params_hash,
        status: i.status,
        version: parseSafeIntColumn(i.version, 'action_intent.version'),
      })),
      attempts: attemptRows.map((a) => ({
        id: a.id,
        actionIntentId: a.action_intent_id,
        attemptNo: a.attempt_no,
        status: a.status,
        stopEpoch: parseSafeIntColumn(a.stop_epoch, 'dispatch_attempt.stop_epoch'),
        providerReceiptRef: a.provider_receipt_ref,
        version: parseSafeIntColumn(a.version, 'dispatch_attempt.version'),
      })),
    }),
    latestTimestampIso: maxIso([
      ...intentRows.map((i) => toIsoString(i.updated_at)),
      ...attemptRows.map((a) => toIsoString(a.updated_at)),
    ]),
    details: {
      intentCount: intentRows.length,
      attemptCount: attemptRows.length,
      unresolvedUnknownDispatchCount,
    },
  };

  // 4. usage: usage_entry + commercial_fact
  const usageRows = (
    await client.query<{
      readonly id: string;
      readonly envelope_id: string;
      readonly provider_account: string;
      readonly bill_line: string;
      readonly amount: string | number | bigint;
      readonly correction_of: string | null;
      readonly created_at: Date | string;
    }>(
      `SELECT id, envelope_id, provider_account, bill_line, amount, correction_of, created_at
       FROM opc.usage_entry
       WHERE company_id = $1
       ORDER BY created_at ASC, id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const factRows = (
    await client.query<{
      readonly id: string;
      readonly provider: string;
      readonly provider_account: string;
      readonly event_key: string;
      readonly payload_hash: string;
      readonly kind: string;
      readonly amount_minor: string | number | bigint;
      readonly currency: string;
      readonly currency_exponent: string | number;
      readonly recorded_at: Date | string;
    }>(
      `SELECT id, provider, provider_account, event_key, payload_hash, kind,
              amount_minor, currency, currency_exponent, recorded_at
       FROM opc.commercial_fact
       WHERE company_id = $1
       ORDER BY recorded_at ASC, id ASC`,
      [targetCompanyId],
    )
  ).rows;

  const usageCut: DrFeedCut = {
    feed: 'usage',
    rowCount: usageRows.length + factRows.length,
    sha256: sha256Canonical({
      usageEntries: usageRows.map((u) => ({
        id: u.id,
        envelopeId: u.envelope_id,
        providerAccount: u.provider_account,
        billLine: u.bill_line,
        amount: parseBigIntColumn(u.amount, 'usage_entry.amount').toString(),
        correctionOf: u.correction_of,
      })),
      commercialFacts: factRows.map((f) => ({
        id: f.id,
        provider: f.provider,
        providerAccount: f.provider_account,
        eventKey: f.event_key,
        payloadHash: f.payload_hash,
        kind: f.kind,
        amountMinor: parseBigIntColumn(f.amount_minor, 'commercial_fact.amount_minor').toString(),
        currency: f.currency,
        currencyExponent: parseSafeIntColumn(
          f.currency_exponent,
          'commercial_fact.currency_exponent',
        ),
      })),
    }),
    latestTimestampIso: maxIso([
      ...usageRows.map((u) => toIsoString(u.created_at)),
      ...factRows.map((f) => toIsoString(f.recorded_at)),
    ]),
    details: {
      usageEntryCount: usageRows.length,
      commercialFactCount: factRows.length,
    },
  };

  // 5. request_resources: agent_request_ticket + agent_quota_policy
  const ticketRows = (
    await client.query<{
      readonly id: string;
      readonly request_kind: string;
      readonly request_key: string;
      readonly state: string;
      readonly queue_seq: string | number | bigint;
      readonly version: string | number;
      readonly queued_at: Date | string;
    }>(
      `SELECT id, request_kind, request_key, state, queue_seq, version, queued_at
       FROM opc.agent_request_ticket
       WHERE company_id = $1
       ORDER BY queue_seq ASC, id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const quotaRes = await client.query<{
    readonly max_agents: number;
    readonly max_requests: number;
    readonly max_queued: number;
    readonly max_wait_ms: string | number | bigint;
    readonly version: string | number;
    readonly updated_at: Date | string;
  }>(
    `SELECT max_agents, max_requests, max_queued, max_wait_ms, version, updated_at
     FROM opc.agent_quota_policy
     WHERE company_id = $1`,
    [targetCompanyId],
  );
  const quotaRow = quotaRes.rows[0];
  let unresolvedUnknownTicketCount = 0;
  for (const t of ticketRows) {
    if (t.state === 'UNKNOWN') {
      unresolvedUnknownTicketCount += 1;
    }
  }

  const requestResourcesCut: DrFeedCut = {
    feed: 'request_resources',
    rowCount: ticketRows.length + (quotaRow !== undefined ? 1 : 0),
    sha256: sha256Canonical({
      tickets: ticketRows.map((t) => ({
        id: t.id,
        requestKind: t.request_kind,
        requestKey: t.request_key,
        state: t.state,
        queueSeq: parseBigIntColumn(t.queue_seq, 'agent_request_ticket.queue_seq').toString(),
        version: parseSafeIntColumn(t.version, 'agent_request_ticket.version'),
      })),
      quotaPolicy:
        quotaRow !== undefined
          ? {
              maxAgents: quotaRow.max_agents,
              maxRequests: quotaRow.max_requests,
              maxQueued: quotaRow.max_queued,
              maxWaitMs: parseBigIntColumn(
                quotaRow.max_wait_ms,
                'agent_quota_policy.max_wait_ms',
              ).toString(),
              version: parseSafeIntColumn(quotaRow.version, 'agent_quota_policy.version'),
            }
          : null,
    }),
    latestTimestampIso: maxIso([
      ...ticketRows.map((t) => toIsoString(t.queued_at)),
      quotaRow !== undefined ? toIsoString(quotaRow.updated_at) : null,
    ]),
    details: {
      ticketCount: ticketRows.length,
      unresolvedUnknownTicketCount,
    },
  };

  // 6. responsibilities: task + customer_commitment + handoff_record
  const taskRows = (
    await client.query<{
      readonly id: string;
      readonly status: string;
      readonly owner_principal_id: string | null;
      readonly version: string | number;
      readonly updated_at: Date | string;
    }>(
      `SELECT id, status, owner_principal_id, version, updated_at
       FROM opc.task
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const commitmentRows = (
    await client.query<{
      readonly id: string;
      readonly state: string;
      readonly owner_principal_id: string;
      readonly successor_commitment_id: string | null;
      readonly version: string | number;
      readonly updated_at: Date | string;
    }>(
      `SELECT id, state, owner_principal_id, successor_commitment_id, version, updated_at
       FROM opc.customer_commitment
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;
  const handoffRows = (
    await client.query<{
      readonly id: string;
      readonly task_id: string;
      readonly old_owner_id: string;
      readonly new_owner_id: string;
      readonly state: string;
      readonly version: string | number;
      readonly updated_at: Date | string;
    }>(
      `SELECT id, task_id, old_owner_id, new_owner_id, state, version, updated_at
       FROM opc.handoff_record
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;

  const responsibilitiesCut: DrFeedCut = {
    feed: 'responsibilities',
    rowCount: taskRows.length + commitmentRows.length + handoffRows.length,
    sha256: sha256Canonical({
      tasks: taskRows.map((t) => ({
        id: t.id,
        status: t.status,
        ownerPrincipalId: t.owner_principal_id,
        version: parseSafeIntColumn(t.version, 'task.version'),
      })),
      commitments: commitmentRows.map((c) => ({
        id: c.id,
        state: c.state,
        ownerPrincipalId: c.owner_principal_id,
        successorCommitmentId: c.successor_commitment_id,
        version: parseSafeIntColumn(c.version, 'customer_commitment.version'),
      })),
      handoffs: handoffRows.map((h) => ({
        id: h.id,
        taskId: h.task_id,
        oldOwnerId: h.old_owner_id,
        newOwnerId: h.new_owner_id,
        state: h.state,
        version: parseSafeIntColumn(h.version, 'handoff_record.version'),
      })),
    }),
    latestTimestampIso: maxIso([
      ...taskRows.map((t) => toIsoString(t.updated_at)),
      ...commitmentRows.map((c) => toIsoString(c.updated_at)),
      ...handoffRows.map((h) => toIsoString(h.updated_at)),
    ]),
    details: {
      taskCount: taskRows.length,
      commitmentCount: commitmentRows.length,
      handoffCount: handoffRows.length,
    },
  };

  // Fencing & isolation live checks
  const unfencedLeaseRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.lease
     WHERE company_id = $1 AND (active = true OR revoked = false)`,
    [targetCompanyId],
  );
  const activeUnfencedLeaseCount = Number.parseInt(unfencedLeaseRes.rows[0]!.cnt, 10);

  const agentTokRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.api_token t
     JOIN opc.principal p
       ON p.company_id = t.company_id
      AND p.id = t.principal_id
     WHERE t.company_id = $1
       AND p.kind = 'agent'
       AND t.revoked_at IS NULL`,
    [targetCompanyId],
  );
  const activeAgentTokenCount = Number.parseInt(agentTokRes.rows[0]!.cnt, 10);

  const unisolatedAttemptRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.dispatch_attempt da
     JOIN opc.lease l
       ON l.company_id = da.company_id
      AND l.id = da.lease_id
     WHERE da.company_id = $1
       AND da.status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED')
       AND l.active = true
       AND l.revoked = false`,
    [targetCompanyId],
  );
  const unisolatedInFlightDispatchCount = Number.parseInt(unisolatedAttemptRes.rows[0]!.cnt, 10);

  return {
    liveCuts: {
      revocations_deletions: revocationsCut,
      approval_idempotency: approvalCut,
      actions: actionsCut,
      usage: usageCut,
      request_resources: requestResourcesCut,
      responsibilities: responsibilitiesCut,
    },
    receiptIds: receiptRows.map((r) => r.id),
    baselineComparableApprovalIdempotencySha256,
    unresolvedUnknownDispatchCount,
    unresolvedUnknownTicketCount,
    activeUnfencedLeaseCount,
    activeAgentTokenCount,
    unisolatedInFlightDispatchCount,
  };
}

function extractFeedCutsFromSnapshotJson(
  rawJson: unknown,
): Record<DrReconciliationFeed, DrFeedCut> {
  const rec = isPlainRecord(rawJson) ? rawJson : {};
  const result = {} as Record<DrReconciliationFeed, DrFeedCut>;
  for (const feed of DR_RECONCILIATION_FEEDS) {
    const rawEntry = rec[feed];
    if (isPlainRecord(rawEntry)) {
      result[feed] = {
        feed,
        rowCount:
          typeof rawEntry['rowCount'] === 'number' && Number.isSafeInteger(rawEntry['rowCount'])
            ? rawEntry['rowCount']
            : 0,
        sha256: typeof rawEntry['sha256'] === 'string' ? rawEntry['sha256'] : '',
        latestTimestampIso:
          typeof rawEntry['latestTimestampIso'] === 'string'
            ? rawEntry['latestTimestampIso']
            : null,
        details: isPlainRecord(rawEntry['details']) ? rawEntry['details'] : {},
      };
    } else {
      result[feed] = {
        feed,
        rowCount: 0,
        sha256: '',
        latestTimestampIso: null,
        details: {},
      };
    }
  }
  return result;
}

function mapBackupSnapshotRow(row: RawBackupSnapshotRow): BackupSnapshotView {
  return {
    snapshotId: backupSnapshotId(row.id),
    companyId: companyId(row.company_id),
    stopEpochAtBackup: parseSafeIntColumn(
      row.stop_epoch_at_backup,
      'backup_snapshot.stop_epoch_at_backup',
    ),
    recoveryEpochAtBackup: parseSafeIntColumn(
      row.recovery_epoch_at_backup,
      'backup_snapshot.recovery_epoch_at_backup',
    ),
    manifestStorageRef: row.manifest_storage_ref,
    manifestSha256: row.manifest_sha256,
    artifactCount: row.artifact_count,
    feedCuts: extractFeedCutsFromSnapshotJson(row.feed_cuts_json),
    createdByPrincipalId: principalId(row.created_by_principal_id),
    createdAtIso: parseTimestampColumn(row.created_at, 'backup_snapshot.created_at').iso,
  };
}

/**
 * Captures a verified backup snapshot (`PublishCapability`, `human | service` only):
 * - Verifies EVERY tenant `opc.artifact_version` blob on disk via `LocalArtifactStore.readVerified`
 *   (failing closed `VALIDATION_ERROR` if ANY blob is missing or tampered).
 * - Computes canonical SHA-256 cuts across all 6 mandatory DR feeds.
 * - Writes an RFC 8785 JCS manifest into `LocalArtifactStore`, inserts immutable `opc.backup_snapshot`,
 *   and emits `dr.backup_snapshot.created` outbox event.
 */
export async function createVerifiedBackupSnapshot(
  bus: CommandBus,
  artifactStore: LocalArtifactStore,
  input: CreateVerifiedBackupSnapshotInput,
): Promise<CommandExecutionResult<BackupSnapshotView>> {
  const requestedSnapshotId =
    input.snapshotId !== undefined ? backupSnapshotId(input.snapshotId) : null;
  const logicalIdPrefix =
    input.logicalIdPrefix !== undefined
      ? assertNonEmptyText(input.logicalIdPrefix, 'logicalIdPrefix')
      : 'backup-manifest';

  return await bus.execute<BackupSnapshotView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'create_verified_backup_snapshot',
      snapshotId: requestedSnapshotId,
      logicalIdPrefix,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.backup_snapshot', id: requestedSnapshotId },
      ]),
    handler: async (tx) => {
      const assignedSnapshotId = requestedSnapshotId ?? backupSnapshotId(randomUUID());
      if (requestedSnapshotId !== null) {
        const dupRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.backup_snapshot WHERE id = $1',
          [assignedSnapshotId],
        );
        if (dupRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'BackupSnapshot ID already exists', {
            snapshotId: assignedSnapshotId,
          });
        }
      }

      const artifactRes = await tx.client.query<RawArtifactVersionRow>(
        `SELECT id, task_id, logical_id, version, content_hash, storage_ref,
                byte_length, verification_ref, created_at
         FROM opc.artifact_version
         WHERE company_id = $1
         ORDER BY created_at ASC, id ASC`,
        [tx.companyId],
      );

      // Fail closed if ANY registered artifact blob is missing or tampered on disk!
      const artifactEntries: BackupManifestArtifactEntry[] = [];
      for (const art of artifactRes.rows) {
        await artifactStore.readVerified(art.storage_ref, art.content_hash);
        artifactEntries.push({
          artifactVersionId: art.id,
          taskId: art.task_id,
          logicalId: art.logical_id,
          version: parseSafeIntColumn(art.version, 'artifact_version.version'),
          contentHash: art.content_hash,
          storageRef: art.storage_ref,
          byteLength: parseBigIntColumn(art.byte_length, 'artifact_version.byte_length').toString(),
        });
      }

      const revRes = await tx.client.query<RawMemoryRevocationRow>(
        `SELECT id, target_ref, memory_id, source_ref, revocation_epoch,
                impact_complete, impacted_count, impacted_refs_json, created_at
         FROM opc.memory_revocation
         WHERE company_id = $1
         ORDER BY revocation_epoch ASC, id ASC`,
        [tx.companyId],
      );
      const revEntries: BackupManifestRevocationEntry[] = revRes.rows.map((r) => ({
        revocationId: r.id,
        targetRef: r.target_ref,
        memoryId: r.memory_id,
        sourceRef: r.source_ref,
        revocationEpoch: parseSafeIntColumn(
          r.revocation_epoch,
          'memory_revocation.revocation_epoch',
        ),
      }));

      const { liveCuts, receiptIds: baselineReceiptIds } = await computeDrFeedCutsInTx(
        tx.client,
        tx.companyId,
      );

      const manifestDoc: BackupManifestDocument = {
        schemaVersion: 1,
        snapshotId: assignedSnapshotId,
        companyId: tx.companyId,
        stopEpochAtBackup: tx.guard.stopEpoch,
        recoveryEpochAtBackup: tx.guard.recoveryEpoch,
        createdAtIso: tx.nowIso,
        createdByPrincipalId: tx.actor.principalId,
        artifactVersions: artifactEntries,
        memoryRevocations: revEntries,
        feedCuts: liveCuts,
        backupReceiptMeta: {
          idempotencyKey: tx.idempotencyKey ?? input.idempotencyKey,
          actorPrincipalId: tx.actor.principalId,
        },
      };

      const storedManifest = await artifactStore.writeContent({
        companyId: tx.companyId,
        logicalId: `${logicalIdPrefix}/${assignedSnapshotId}.json`,
        bytes: canonicalizeJson(manifestDoc),
      });

      const persistedFeedCuts = {
        ...liveCuts,
        artifactDependencies: {
          artifactVersionIds: artifactEntries.map((e) => e.artifactVersionId),
          storageRefs: artifactEntries.map((e) => e.storageRef),
        },
        baselineReceiptIds,
      };

      const insertRes = await tx.client.query<RawBackupSnapshotRow>(
        `INSERT INTO opc.backup_snapshot (
           company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
           manifest_storage_ref, manifest_sha256, artifact_count,
           feed_cuts_json, created_by_principal_id, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::timestamptz)
         RETURNING company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
                   manifest_storage_ref, manifest_sha256, artifact_count,
                   feed_cuts_json, created_by_principal_id, created_at`,
        [
          tx.companyId,
          assignedSnapshotId,
          tx.guard.stopEpoch,
          tx.guard.recoveryEpoch,
          storedManifest.storageRef,
          storedManifest.contentHash,
          artifactEntries.length,
          canonicalizeJson(persistedFeedCuts),
          tx.actor.principalId,
          tx.nowIso,
        ],
      );

      const view = mapBackupSnapshotRow(insertRes.rows[0]!);

      return {
        result: view,
        targetType: 'backup_snapshot',
        targetId: view.snapshotId,
        auditSummary: `Created verified backup snapshot ${view.snapshotId} (${view.artifactCount} artifacts, stopEpoch=${view.stopEpochAtBackup}, recoveryEpoch=${view.recoveryEpochAtBackup})`,
        events: [
          {
            eventType: 'dr.backup_snapshot.created',
            aggregateType: 'backup_snapshot',
            aggregateId: view.snapshotId,
            correlationKey: view.snapshotId,
            payload: {
              snapshotId: view.snapshotId,
              stopEpochAtBackup: view.stopEpochAtBackup,
              recoveryEpochAtBackup: view.recoveryEpochAtBackup,
              manifestStorageRef: view.manifestStorageRef,
              manifestSha256: view.manifestSha256,
              artifactCount: view.artifactCount,
            },
          },
        ],
      };
    },
  });
}

/**
 * Atomically fences all active or unrevoked leases for a company during a DR drill:
 * locks affected task -> step -> run -> lease rows in canonical ascending UUID order,
 * deactivates & revokes the leases, resets LEASED/RUNNING steps to RETRY_READY (bumping epoch),
 * and marks interrupted non-terminal runs LOST so fresh post-rearm workers can resume cleanly.
 */
async function fenceCompanyLeasesForDrInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  nowIso: string,
): Promise<number> {
  const leaseRefs = (
    await client.query<{
      readonly id: string;
      readonly task_id: string;
      readonly step_id: string;
      readonly run_id: string;
      readonly active: boolean;
    }>(
      `SELECT id, task_id, step_id, run_id, active
       FROM opc.lease
       WHERE company_id = $1
         AND (active = true OR revoked = false)
       ORDER BY id ASC`,
      [targetCompanyId],
    )
  ).rows;
  if (leaseRefs.length === 0) {
    return 0;
  }

  const taskIds = [...new Set(leaseRefs.map((r) => r.task_id))].sort();
  const stepIds = [...new Set(leaseRefs.map((r) => r.step_id))].sort();
  const runIds = [...new Set(leaseRefs.map((r) => r.run_id))].sort();
  const leaseIds = leaseRefs.map((r) => r.id).sort();

  // Canonical lock order: task -> step -> run -> lease.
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

  const leaseRevRes = await client.query<{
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
       AND (active = true OR revoked = false)
     RETURNING id, step_id, run_id`,
    [targetCompanyId, leaseIds, nowIso],
  );
  if (leaseRevRes.rows.length === 0) {
    return 0;
  }

  const revokedLeaseIdSet = new Set(leaseRevRes.rows.map((r) => r.id));
  const revokedStepIdSet = new Set(leaseRevRes.rows.map((r) => r.step_id));
  const activeLeaseStepIdSet = new Set(
    leaseRefs.filter((r) => r.active && revokedLeaseIdSet.has(r.id)).map((r) => r.step_id),
  );
  const activeLeaseRunIdSet = new Set(
    leaseRefs.filter((r) => r.active && revokedLeaseIdSet.has(r.id)).map((r) => r.run_id),
  );

  const resetStepIdSet = new Set<string>();
  for (const s of stepRows) {
    if (!revokedStepIdSet.has(s.id) || TERMINAL_STEP_STATUSES.has(s.status)) {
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
    } else if (activeLeaseStepIdSet.has(s.id)) {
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
    const shouldLose =
      activeLeaseRunIdSet.has(r.id) ||
      (r.step_id !== null && resetStepIdSet.has(r.step_id));
    if (!shouldLose) {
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

  return leaseRevRes.rows.length;
}

/**
 * Executes an independent `recovery_epoch` Disaster Recovery Backup-Restore Drill (`ReconcileFact`,
 * `human | service` ONLY, safely executable while company is stopped):
 * 1. Verifies `externalAnchorEpoch >= max(guard.recoveryEpoch, backup.recoveryEpochAtBackup)` (`CONFLICT_CAS` + `DENY` audit on stale anchor).
 * 2. Fences old site: sets `stopped = true`, bumps `stop_epoch`, monotonically advances `recovery_epoch`,
 *    revokes ALL active/unrevoked `opc.lease` rows (resetting interrupted `LEASED`/`RUNNING` steps to `RETRY_READY` and runs to `LOST`)
 *    AND ALL active `agent` `opc.api_token` rows.
 * 3. Re-verifies backup manifest + every tenant `opc.artifact_version` blob on disk (`objectsVerified`).
 * 4. Confirms all backup `opc.memory_revocation` tombstones remain active & non-resurrected (`currentPolicyVerified`, `DBG-T11`).
 * 5. Reconciles all 6 mandatory DR feeds while keeping unresolved `HANDOFF_MARKED`/`UNKNOWN` actions isolated (`unknownIsolated`).
 * 6. Evaluates all 7 guards via `evaluateRecoveryReadiness` (`'REARM_CANDIDATE'` vs `'KEEP_STOPPED'`),
 *    records measured `rpoMs`/`rtoMs`, inserts immutable `opc.recovery_drill`, and emits `dr.recovery_drill.recorded`.
 */
export async function executeDisasterRecoveryDrill(
  bus: CommandBus,
  artifactStore: LocalArtifactStore,
  input: ExecuteDisasterRecoveryDrillInput,
): Promise<CommandExecutionResult<RecoveryDrillView>> {
  const startedAtMs = Date.now();
  const requestedDrillId = input.drillId !== undefined ? recoveryDrillId(input.drillId) : null;
  const targetBackupId = backupSnapshotId(input.backupSnapshotId);
  const externalAnchorEpoch = assertNonNegativeSafeInt(
    input.externalAnchorEpoch,
    'externalAnchorEpoch',
  );
  const reconciliationInventoryRef = assertNonEmptyText(
    input.reconciliationInventoryRef,
    'reconciliationInventoryRef',
  );
  const approvalRef =
    input.approvalRef !== undefined ? assertNonEmptyText(input.approvalRef, 'approvalRef') : null;
  if (input.approved !== undefined && typeof input.approved !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'approved must be a boolean');
  }
  if (input.guards?.approved !== undefined && typeof input.guards.approved !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'guards.approved must be a boolean');
  }
  const approvedFlag = (input.approved ?? true) && (input.guards?.approved ?? true);
  const fenceOldSite = input.fenceOldSite !== false;

  const normalizedFeedOverrides: Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>> = {};
  if (input.reconciledFeedCuts !== undefined) {
    for (const feed of DR_RECONCILIATION_FEEDS) {
      const entry = input.reconciledFeedCuts[feed];
      if (entry !== undefined) {
        if (typeof entry.reconciled !== 'boolean') {
          throw new OpcError('VALIDATION_ERROR', `reconciledFeedCuts.${feed}.reconciled must be a boolean`);
        }
        if (entry.sha256 !== undefined && !SHA256_HEX_REGEX.test(entry.sha256)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `reconciledFeedCuts.${feed}.sha256 must be a 64-char hex digest`,
          );
        }
        normalizedFeedOverrides[feed] = {
          reconciled: entry.reconciled,
          ...(entry.sha256 !== undefined ? { sha256: entry.sha256 } : {}),
          ...(entry.unresolvedCount !== undefined
            ? {
                unresolvedCount: assertNonNegativeSafeInt(
                  entry.unresolvedCount,
                  `reconciledFeedCuts.${feed}.unresolvedCount`,
                ),
              }
            : {}),
          ...(entry.note !== undefined
            ? { note: assertNonEmptyText(entry.note, `reconciledFeedCuts.${feed}.note`) }
            : {}),
        };
      }
    }
  }

  let normalizedGuards: Record<string, boolean> | null = null;
  if (input.guards !== undefined) {
    const guardKeys = [
      'oldSiteFenced',
      'externalAnchorCurrent',
      'objectsVerified',
      'currentPolicyVerified',
      'occupancyReconciled',
      'unknownIsolated',
      'approved',
    ] as const;
    const cleanGuards: Record<string, boolean> = {};
    for (const k of guardKeys) {
      const val = input.guards[k];
      if (val !== undefined) {
        if (typeof val !== 'boolean') {
          throw new OpcError('VALIDATION_ERROR', `guards.${k} must be a boolean`);
        }
        cleanGuards[k] = val;
      }
    }
    normalizedGuards = cleanGuards;
  }

  const busPayload = {
    action: 'execute_disaster_recovery_drill',
    drillId: requestedDrillId,
    backupSnapshotId: targetBackupId,
    externalAnchorEpoch,
    reconciliationInventoryRef,
    approvalRef,
    approved: approvedFlag,
    fenceOldSite,
    guards: normalizedGuards,
    reconciledFeedCuts: normalizedFeedOverrides,
  };

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RecoveryDrillView>({
        command: 'ReconcileFact',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: busPayload,
        resolveAuthContext: async (tx) => {
          const nested = await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.backup_snapshot', id: targetBackupId, requireExists: true },
            { table: 'opc.recovery_drill', id: requestedDrillId },
          ]);
          return {
            resource: {
              companyId: tx.companyId,
              ...(nested.resource?.nestedCompanyIds !== undefined
                ? { nestedCompanyIds: nested.resource.nestedCompanyIds }
                : {}),
              // DR drills reconcile infrastructure & external anchor state rather than an internal step producer.
              producerPrincipalId: EXTERNAL_DR_PRODUCER_SENTINEL,
            },
          };
        },
        handler: async (tx) => {
          const assignedDrillId = requestedDrillId ?? recoveryDrillId(randomUUID());
          if (requestedDrillId !== null) {
            const dupRes = await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.recovery_drill WHERE id = $1',
              [assignedDrillId],
            );
            if (dupRes.rows.length > 0) {
              throw new OpcError('CONFLICT_CAS', 'RecoveryDrill ID already exists', {
                drillId: assignedDrillId,
              });
            }
          }

          const backupRes = await tx.client.query<RawBackupSnapshotRow>(
            `SELECT company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
                    manifest_storage_ref, manifest_sha256, artifact_count,
                    feed_cuts_json, created_by_principal_id, created_at
             FROM opc.backup_snapshot
             WHERE company_id = $1 AND id = $2
             FOR SHARE`,
            [tx.companyId, targetBackupId],
          );
          const backupRow = backupRes.rows[0];
          if (backupRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Backup snapshot not found or access denied',
            );
          }

          const priorRecoveryEpoch = tx.guard.recoveryEpoch;
          const backupRecoveryEpoch = parseSafeIntColumn(
            backupRow.recovery_epoch_at_backup,
            'backup_snapshot.recovery_epoch_at_backup',
          );
          const backupCreated = parseTimestampColumn(
            backupRow.created_at,
            'backup_snapshot.created_at',
          );
          const minRequiredAnchorEpoch = Math.max(priorRecoveryEpoch, backupRecoveryEpoch);

          if (externalAnchorEpoch < minRequiredAnchorEpoch) {
            const denyReason = `Stale externalAnchorEpoch (${externalAnchorEpoch}) cannot roll back below max(priorRecoveryEpoch=${priorRecoveryEpoch}, backupRecoveryEpoch=${backupRecoveryEpoch})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'ReconcileFact',
              targetType: 'recovery_drill',
              targetId: assignedDrillId,
              reason: denyReason,
              metadata: {
                backupSnapshotId: targetBackupId,
                priorRecoveryEpoch,
                backupRecoveryEpoch,
                externalAnchorEpoch,
              },
            });
            throw new OpcError('CONFLICT_CAS', denyReason, {
              priorRecoveryEpoch,
              backupRecoveryEpoch,
              externalAnchorEpoch,
            });
          }

          const targetNewRecoveryEpoch =
            Math.max(priorRecoveryEpoch, backupRecoveryEpoch, externalAnchorEpoch) + 1;

          // 1. Old-site fencing: stop company, advance stop_epoch + recovery_epoch, revoke leases & agent tokens.
          const fencedGuardRes = await tx.client.query<{
            readonly stop_epoch: string | number;
            readonly recovery_epoch: string | number;
          }>(
            `UPDATE opc.company_guard
             SET stopped = true,
                 stop_epoch = stop_epoch + 1,
                 recovery_epoch = GREATEST(recovery_epoch, $2, $3) + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
             RETURNING stop_epoch, recovery_epoch`,
            [tx.companyId, backupRecoveryEpoch, externalAnchorEpoch],
          );
          const fencedGuard = fencedGuardRes.rows[0]!;
          const stopEpochAfterDrill = parseSafeIntColumn(
            fencedGuard.stop_epoch,
            'company_guard.stop_epoch',
          );
          const newRecoveryEpoch = parseSafeIntColumn(
            fencedGuard.recovery_epoch,
            'company_guard.recovery_epoch',
          );
          if (newRecoveryEpoch !== targetNewRecoveryEpoch) {
            throw new OpcError('CONFLICT_CAS', 'Recovery epoch computation diverged');
          }

          let revokedLeaseCount = 0;
          let revokedAgentTokenCount = 0;
          if (fenceOldSite) {
            revokedLeaseCount = await fenceCompanyLeasesForDrInTx(
              tx.client,
              tx.companyId,
              tx.nowIso,
            );

            const tokRevRes = await tx.client.query<{ readonly id: string }>(
              `UPDATE opc.api_token t
               SET revoked_at = $2::timestamptz
               FROM opc.principal p
               WHERE t.company_id = $1
                 AND t.company_id = p.company_id
                 AND t.principal_id = p.id
                 AND p.kind = 'agent'
                 AND t.revoked_at IS NULL
               RETURNING t.id`,
              [tx.companyId, tx.nowIso],
            );
            revokedAgentTokenCount = tokRevRes.rows.length;
          }

          const backupFeedCuts = extractFeedCutsFromSnapshotJson(backupRow.feed_cuts_json);
          const expectedBackupArtifactCount = parseSafeIntColumn(
            backupRow.artifact_count,
            'backup_snapshot.artifact_count',
          );

          // 2. Backup manifest & object integrity verification + manifest-to-DB parity.
          const objectVerificationErrors: string[] = [];
          let parsedManifest: BackupManifestDocument | null = null;
          try {
            const manifestBytes = await artifactStore.readVerified(
              backupRow.manifest_storage_ref,
              backupRow.manifest_sha256,
            );
            const rawParsed = JSON.parse(Buffer.from(manifestBytes).toString('utf8')) as unknown;
            if (
              isPlainRecord(rawParsed) &&
              rawParsed['snapshotId'] === targetBackupId &&
              rawParsed['companyId'] === tx.companyId
            ) {
              parsedManifest = rawParsed as unknown as BackupManifestDocument;
              if (rawParsed['recoveryEpochAtBackup'] !== backupRecoveryEpoch) {
                objectVerificationErrors.push(
                  `manifest_recovery_epoch_mismatch(${String(rawParsed['recoveryEpochAtBackup'])}!=${backupRecoveryEpoch})`,
                );
              }
              if (
                !isPlainRecord(rawParsed['feedCuts']) ||
                sha256Canonical(rawParsed['feedCuts']) !== sha256Canonical(backupFeedCuts)
              ) {
                objectVerificationErrors.push('manifest_feed_cuts_mismatch');
              }
              if (
                !Array.isArray(rawParsed['artifactVersions']) ||
                rawParsed['artifactVersions'].length !== expectedBackupArtifactCount
              ) {
                objectVerificationErrors.push(
                  `manifest_artifact_count_mismatch(${Array.isArray(rawParsed['artifactVersions']) ? rawParsed['artifactVersions'].length : 'invalid'}!=${expectedBackupArtifactCount})`,
                );
              }
            } else {
              objectVerificationErrors.push('manifest_identity_mismatch');
            }
          } catch (error) {
            objectVerificationErrors.push(
              error instanceof Error ? `manifest:${error.message}` : 'manifest:verification_failed',
            );
          }

          const liveArtifactsRes = await tx.client.query<RawArtifactVersionRow>(
            `SELECT id, task_id, logical_id, version, content_hash, storage_ref,
                    byte_length, verification_ref, created_at
             FROM opc.artifact_version
             WHERE company_id = $1
             ORDER BY created_at ASC, id ASC`,
            [tx.companyId],
          );
          let verifiedArtifactCount = 0;
          const seenVerifiedIds = new Set<string>();
          const liveArtifactById = new Map<string, RawArtifactVersionRow>();
          for (const art of liveArtifactsRes.rows) {
            seenVerifiedIds.add(art.id);
            liveArtifactById.set(art.id, art);
            try {
              await artifactStore.readVerified(art.storage_ref, art.content_hash);
              verifiedArtifactCount += 1;
            } catch (error) {
              objectVerificationErrors.push(
                error instanceof Error
                  ? `artifact(${art.id}):${error.message}`
                  : `artifact(${art.id}):verification_failed`,
              );
            }
          }
          if (parsedManifest !== null && Array.isArray(parsedManifest.artifactVersions)) {
            for (const mArt of parsedManifest.artifactVersions) {
              const dbArt = liveArtifactById.get(mArt.artifactVersionId);
              if (dbArt === undefined) {
                objectVerificationErrors.push(
                  `manifest_artifact_missing_in_db(${mArt.artifactVersionId})`,
                );
                try {
                  await artifactStore.readVerified(mArt.storageRef, mArt.contentHash);
                } catch (error) {
                  objectVerificationErrors.push(
                    error instanceof Error
                      ? `manifest_artifact(${mArt.artifactVersionId}):${error.message}`
                      : `manifest_artifact(${mArt.artifactVersionId}):verification_failed`,
                  );
                }
              } else if (
                dbArt.content_hash !== mArt.contentHash ||
                dbArt.storage_ref !== mArt.storageRef
              ) {
                objectVerificationErrors.push(
                  `manifest_artifact_metadata_mismatch(${mArt.artifactVersionId})`,
                );
              }
            }
          }
          const objectsVerified =
            objectVerificationErrors.length === 0 && (input.guards?.objectsVerified ?? true);

          // 3. Policy & memory_revocation tombstone verification (DBG-T11: revoked memories cannot resurrect!).
          const liveRevRes = await tx.client.query<RawMemoryRevocationRow>(
            `SELECT id, target_ref, memory_id, source_ref, revocation_epoch,
                    impact_complete, impacted_count, impacted_refs_json, created_at
             FROM opc.memory_revocation
             WHERE company_id = $1`,
            [tx.companyId],
          );
          const liveRevIds = new Set(liveRevRes.rows.map((r) => r.id));
          const missingRevocationTombstoneIds: string[] = [];
          if (parsedManifest !== null && Array.isArray(parsedManifest.memoryRevocations)) {
            for (const mRev of parsedManifest.memoryRevocations) {
              if (!liveRevIds.has(mRev.revocationId)) {
                missingRevocationTombstoneIds.push(mRev.revocationId);
              }
            }
          }

          const resurrectedMemRes = await tx.client.query<{ readonly memory_id: string }>(
            `SELECT mh.memory_id
             FROM opc.memory_head mh
             WHERE mh.company_id = $1
               AND mh.latest_status = 'PROMOTED'
               AND (
                 mh.revocation_epoch > 0
                 OR EXISTS (
                   SELECT 1
                   FROM opc.memory_revocation r
                   WHERE r.company_id = mh.company_id
                     AND (
                       r.memory_id = mh.memory_id
                       OR r.impacted_refs_json ? ('memory:' || mh.memory_id::text)
                       OR EXISTS (
                         SELECT 1
                         FROM opc.memory_revision mr
                         WHERE mr.company_id = mh.company_id
                           AND mr.memory_id = mh.memory_id
                           AND mr.source_ref = r.source_ref
                       )
                     )
                 )
               )`,
            [tx.companyId],
          );

          const currentPolicyVerified =
            parsedManifest !== null &&
            missingRevocationTombstoneIds.length === 0 &&
            resurrectedMemRes.rows.length === 0 &&
            (input.guards?.currentPolicyVerified ?? true);

          // 4. Recompute live 6-feed cuts & reconcile against backup cuts + acknowledged post-backup cuts.
          let baselineReceiptIds: Set<string> | undefined;
          if (
            isPlainRecord(backupRow.feed_cuts_json) &&
            Array.isArray(backupRow.feed_cuts_json['baselineReceiptIds'])
          ) {
            baselineReceiptIds = new Set(
              backupRow.feed_cuts_json['baselineReceiptIds'].filter(
                (v): v is string => typeof v === 'string',
              ),
            );
          }
          const liveCutResult = await computeDrFeedCutsInTx(tx.client, tx.companyId, {
            backupSnapshotId: targetBackupId,
            backupCreatedAtIso: backupCreated.iso,
            ...(baselineReceiptIds !== undefined ? { baselineReceiptIds } : {}),
          });

          const feedReconciliation = {} as Record<DrReconciliationFeed, DrFeedReconciliationDetail>;
          const domainFeeds = {} as Record<DrReconciliationFeed, DrFeedReconciliationStatus>;
          let allFeedsReconciled = true;

          for (const feed of DR_RECONCILIATION_FEEDS) {
            const backupCut = backupFeedCuts[feed];
            const liveCut = liveCutResult.liveCuts[feed];
            const override = normalizedFeedOverrides[feed];

            const unresolvedCount =
              override?.unresolvedCount ??
              (feed === 'actions'
                ? liveCutResult.unresolvedUnknownDispatchCount
                : feed === 'request_resources'
                  ? liveCutResult.unresolvedUnknownTicketCount
                  : 0);

            const backupShaValid = SHA256_HEX_REGEX.test(backupCut.sha256);
            const comparableLiveSha =
              feed === 'approval_idempotency'
                ? liveCutResult.baselineComparableApprovalIdempotencySha256
                : liveCut.sha256;
            const feedMatchesBackup = backupShaValid && comparableLiveSha === backupCut.sha256;

            let reconciled: boolean;
            let note: string | undefined = override?.note;

            if (!backupShaValid) {
              reconciled = false;
              note =
                note ?? `backup snapshot feed cut sha256 for ${feed} is missing or malformed`;
            } else if (override !== undefined) {
              if (!override.reconciled) {
                reconciled = false;
              } else if (!feedMatchesBackup) {
                if (override.sha256 === undefined) {
                  reconciled = false;
                  note =
                    note ??
                    `feed ${feed} drifted from backup; acknowledged live cut sha256 is required`;
                } else if (override.sha256 !== liveCut.sha256) {
                  reconciled = false;
                  note =
                    note ??
                    `acknowledged sha256 (${override.sha256}) does not match live feed cut (${liveCut.sha256})`;
                } else {
                  reconciled = true;
                }
              } else if (override.sha256 !== undefined && override.sha256 !== liveCut.sha256) {
                reconciled = false;
                note =
                  note ??
                  `acknowledged sha256 (${override.sha256}) does not match live feed cut (${liveCut.sha256})`;
              } else {
                reconciled = true;
              }
            } else {
              reconciled = feedMatchesBackup;
            }

            if (!reconciled) {
              allFeedsReconciled = false;
            }

            feedReconciliation[feed] = {
              reconciled,
              unresolvedCount,
              ...(note !== undefined ? { note } : {}),
              backupSha256: backupCut.sha256 || null,
              liveSha256: liveCut.sha256,
              backupRowCount: backupCut.rowCount,
              liveRowCount: liveCut.rowCount,
            };
            domainFeeds[feed] = {
              reconciled,
              unresolvedCount,
              ...(note !== undefined ? { note } : {}),
            };
          }

          // 5. Evaluate all 7 guards + 6 feeds via @opc/domain evaluateRecoveryReadiness.
          const oldSiteFenced =
            fenceOldSite &&
            liveCutResult.activeUnfencedLeaseCount === 0 &&
            liveCutResult.activeAgentTokenCount === 0 &&
            (input.guards?.oldSiteFenced ?? true);
          const externalAnchorCurrent =
            externalAnchorEpoch >= minRequiredAnchorEpoch &&
            (input.guards?.externalAnchorCurrent ?? true);
          const occupancyReconciled =
            allFeedsReconciled && (input.guards?.occupancyReconciled ?? true);
          const unknownIsolated =
            liveCutResult.unisolatedInFlightDispatchCount === 0 &&
            (input.guards?.unknownIsolated ?? true);

          const guards: RecoveryGuards = {
            oldSiteFenced,
            externalAnchorCurrent,
            objectsVerified,
            currentPolicyVerified,
            occupancyReconciled,
            unknownIsolated,
            approved: approvedFlag,
          };

          const readiness = evaluateRecoveryReadiness({
            backupRecoveryEpoch,
            priorRecoveryEpoch,
            externalAnchorEpoch,
            newRecoveryEpoch,
            guards,
            feeds: domainFeeds,
          });

          // 6. Measure RPO and RTO (non-negative int32).
          const latestTxRes = await tx.client.query<{ readonly latest_tx_at: Date | string }>(
            `SELECT GREATEST(
               COALESCE((SELECT MAX(created_at) FROM opc.command_receipt WHERE company_id = $1), $2::timestamptz),
               COALESCE((SELECT MAX(created_at) FROM opc.outbox_event WHERE company_id = $1), $2::timestamptz),
               COALESCE((SELECT MAX(created_at) FROM opc.usage_entry WHERE company_id = $1), $2::timestamptz),
               COALESCE((SELECT MAX(recorded_at) FROM opc.commercial_fact WHERE company_id = $1), $2::timestamptz),
               COALESCE((SELECT MAX(updated_at) FROM opc.action_intent WHERE company_id = $1), $2::timestamptz),
               COALESCE((SELECT MAX(created_at) FROM opc.memory_revocation WHERE company_id = $1), $2::timestamptz)
             ) AS latest_tx_at`,
            [tx.companyId, backupCreated.iso],
          );
          const latestTxMs = parseTimestampColumn(
            latestTxRes.rows[0]!.latest_tx_at,
            'latest_tx_at',
          ).ms;
          const rpoMs = Math.max(0, Math.min(PG_INT4_MAX, Math.round(latestTxMs - backupCreated.ms)));
          const rtoMs = Math.max(0, Math.min(PG_INT4_MAX, Math.round(Date.now() - startedAtMs)));

          const insertRes = await tx.client.query<RawRecoveryDrillRow>(
            `INSERT INTO opc.recovery_drill (
               company_id, id, backup_snapshot_id, prior_recovery_epoch,
               external_anchor_epoch, new_recovery_epoch, rpo_ms, rto_ms,
               guards_json, feed_reconciliation_json, verdict,
               reconciliation_inventory_ref, executed_by_principal_id, created_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8,
               $9::jsonb, $10::jsonb, $11, $12, $13, $14::timestamptz
             )
             RETURNING company_id, id, backup_snapshot_id, prior_recovery_epoch,
                       external_anchor_epoch, new_recovery_epoch, rpo_ms, rto_ms,
                       guards_json, feed_reconciliation_json, verdict,
                       reconciliation_inventory_ref, executed_by_principal_id, created_at`,
            [
              tx.companyId,
              assignedDrillId,
              targetBackupId,
              priorRecoveryEpoch,
              externalAnchorEpoch,
              newRecoveryEpoch,
              rpoMs,
              rtoMs,
              canonicalizeJson(guards),
              canonicalizeJson(feedReconciliation),
              readiness.verdict,
              reconciliationInventoryRef,
              tx.actor.principalId,
              tx.nowIso,
            ],
          );
          const drillRow = insertRes.rows[0]!;

          const view: RecoveryDrillView = {
            drillId: recoveryDrillId(drillRow.id),
            companyId: companyId(drillRow.company_id),
            backupSnapshotId: backupSnapshotId(drillRow.backup_snapshot_id),
            priorRecoveryEpoch: parseSafeIntColumn(
              drillRow.prior_recovery_epoch,
              'recovery_drill.prior_recovery_epoch',
            ),
            externalAnchorEpoch: parseSafeIntColumn(
              drillRow.external_anchor_epoch,
              'recovery_drill.external_anchor_epoch',
            ),
            newRecoveryEpoch: parseSafeIntColumn(
              drillRow.new_recovery_epoch,
              'recovery_drill.new_recovery_epoch',
            ),
            stopEpochAfterDrill,
            rpoMs: drillRow.rpo_ms,
            rtoMs: drillRow.rto_ms,
            guards,
            feedReconciliation,
            verdict: drillRow.verdict,
            blockingReasons: readiness.blockingReasons,
            revokedLeaseCount,
            revokedAgentTokenCount,
            verifiedArtifactCount,
            objectVerificationErrors,
            missingRevocationTombstoneIds,
            unresolvedUnknownDispatchCount: liveCutResult.unresolvedUnknownDispatchCount,
            unresolvedUnknownTicketCount: liveCutResult.unresolvedUnknownTicketCount,
            reconciliationInventoryRef: drillRow.reconciliation_inventory_ref,
            approvalRef,
            executedByPrincipalId: principalId(drillRow.executed_by_principal_id),
            createdAtIso: parseTimestampColumn(drillRow.created_at, 'recovery_drill.created_at').iso,
          };

          return {
            result: view,
            targetType: 'recovery_drill',
            targetId: view.drillId,
            auditSummary: `Executed DR drill ${view.drillId}: verdict=${view.verdict}, recoveryEpoch=${view.priorRecoveryEpoch}->${view.newRecoveryEpoch}, rpoMs=${view.rpoMs}, rtoMs=${view.rtoMs}`,
            auditMetadata: {
              backupSnapshotId: targetBackupId,
              reconciliationInventoryRef,
              ...(approvalRef !== null ? { approvalRef } : {}),
              verdict: view.verdict,
              revokedLeaseCount,
              revokedAgentTokenCount,
            },
            events: [
              {
                eventType: 'dr.recovery_drill.recorded',
                aggregateType: 'recovery_drill',
                aggregateId: view.drillId,
                correlationKey: targetBackupId,
                payload: {
                  drillId: view.drillId,
                  backupSnapshotId: targetBackupId,
                  priorRecoveryEpoch: view.priorRecoveryEpoch,
                  externalAnchorEpoch: view.externalAnchorEpoch,
                  newRecoveryEpoch: view.newRecoveryEpoch,
                  stopEpochAfterDrill: view.stopEpochAfterDrill,
                  rpoMs: view.rpoMs,
                  rtoMs: view.rtoMs,
                  verdict: view.verdict,
                  blockingReasons: view.blockingReasons,
                  revokedLeaseCount,
                  revokedAgentTokenCount,
                  verifiedArtifactCount,
                  objectVerificationErrors,
                  missingRevocationTombstoneIds,
                  approvalRef,
                  reconciliationInventoryRef,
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
        (error.code === 'FORBIDDEN' || error.code === 'CONFLICT_CAS')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'ReconcileFact',
          targetType: 'recovery_drill',
          targetId: requestedDrillId ?? targetBackupId,
          reason: error.message,
          metadata: {
            backupSnapshotId: targetBackupId,
            externalAnchorEpoch,
            reconciliationInventoryRef,
          },
        };
      }
      return null;
    },
  );
}

// ============================================================================
// 3. Two-Phase Artifact GC Plan & Read-Only DR Queries (`QueryAuthorizedView`)
// ============================================================================

/**
 * Computes a read-only two-phase Artifact Garbage Collection plan (`QueryAuthorizedView`, `STR-01`):
 * - Scans tenant `opc.artifact_version` rows and checks live references across `step_result`,
 *   `checkpoint`, `product_version`, `fulfillment`, `capability_version`, `change_proposal`,
 *   AND `backup_snapshot` dependencies.
 * - Evaluates `@opc/domain`'s `evaluateArtifactGcCandidate` per artifact version.
 * - Strictly read-only: NEVER deletes referenced, held, or backup-dependent blobs!
 */
export async function evaluateArtifactGcPlan(
  bus: CommandBus,
  input: EvaluateArtifactGcPlanInput,
): Promise<CommandExecutionResult<EvaluateArtifactGcPlanResult>> {
  const policyAllowed = input.policyAllowed ?? true;
  if (typeof policyAllowed !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'policyAllowed must be a boolean');
  }
  const deleteIdentityFenced = input.deleteIdentityFenced ?? true;
  if (typeof deleteIdentityFenced !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'deleteIdentityFenced must be a boolean');
  }
  const heldIds = (input.heldArtifactIds ?? []).map((id, idx) =>
    assertUuidString(id, `heldArtifactIds[${idx}]`),
  );
  const heldIdSet = new Set<string>(heldIds);
  const limit = parseLimit(input.limit, 1000, 4096);
  const expectedGenerations = input.expectedGenerationByArtifactId ?? {};

  return await bus.execute<EvaluateArtifactGcPlanResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'EvaluateArtifactGcPlan',
      policyAllowed,
      deleteIdentityFenced,
      heldCount: heldIds.length,
      limit,
    },
    handler: async (tx) => {
      const artifactRes = await tx.client.query<RawArtifactVersionRow>(
        `SELECT id, task_id, logical_id, version, content_hash, storage_ref,
                byte_length, verification_ref, created_at
         FROM opc.artifact_version
         WHERE company_id = $1
         ORDER BY created_at ASC, id ASC
         LIMIT $2`,
        [tx.companyId, limit],
      );

      // Scan live reference tables for the tenant (bounded to ARTIFACT_GC_REF_SCAN_LIMIT = 4097).
      const stepResultRefs = (
        await tx.client.query<{ readonly artifact_id: string }>(
          `SELECT artifact_id
           FROM opc.step_result
           WHERE company_id = $1 AND artifact_id IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const checkpointRefs = (
        await tx.client.query<{ readonly artifact_id: string }>(
          `SELECT artifact_id
           FROM opc.checkpoint
           WHERE company_id = $1 AND artifact_id IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const productVerRefs = (
        await tx.client.query<{ readonly artifact_version_id: string }>(
          `SELECT artifact_version_id
           FROM opc.product_version
           WHERE company_id = $1 AND artifact_version_id IS NOT NULL
           ORDER BY product_id ASC, version ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const fulfillmentRefs = (
        await tx.client.query<{ readonly artifact_version_id: string }>(
          `SELECT artifact_version_id
           FROM opc.fulfillment
           WHERE company_id = $1 AND artifact_version_id IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const capVerRefs = (
        await tx.client.query<{ readonly artifact_ref: string }>(
          `SELECT artifact_ref
           FROM opc.capability_version
           WHERE company_id = $1 AND artifact_ref IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const proposalRefs = (
        await tx.client.query<{ readonly rd_artifact_ref: string }>(
          `SELECT rd_artifact_ref
           FROM opc.change_proposal
           WHERE company_id = $1 AND rd_artifact_ref IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const memoryRevRefs = (
        await tx.client.query<{ readonly content_ref: string }>(
          `SELECT content_ref
           FROM opc.memory_revision
           WHERE company_id = $1 AND content_ref IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const evalRecordRefs = (
        await tx.client.query<{ readonly evidence_ref: string }>(
          `SELECT evidence_ref
           FROM opc.evaluation_record
           WHERE company_id = $1 AND evidence_ref IS NOT NULL
           ORDER BY id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;
      const backupRows = (
        await tx.client.query<{
          readonly id: string;
          readonly artifact_count: number;
          readonly manifest_storage_ref: string;
          readonly manifest_sha256: string;
          readonly feed_cuts_json: unknown;
        }>(
          `SELECT id, artifact_count, manifest_storage_ref, manifest_sha256, feed_cuts_json
           FROM opc.backup_snapshot
           WHERE company_id = $1
           ORDER BY created_at DESC, id ASC
           LIMIT $2`,
          [tx.companyId, ARTIFACT_GC_REF_SCAN_LIMIT],
        )
      ).rows;

      const totalRefRowsScanned =
        stepResultRefs.length +
        checkpointRefs.length +
        productVerRefs.length +
        fulfillmentRefs.length +
        capVerRefs.length +
        proposalRefs.length +
        memoryRevRefs.length +
        evalRecordRefs.length +
        backupRows.length;

      const stepResultCountById = new Map<string, number>();
      for (const r of stepResultRefs) {
        stepResultCountById.set(r.artifact_id, (stepResultCountById.get(r.artifact_id) ?? 0) + 1);
      }
      const checkpointCountById = new Map<string, number>();
      for (const r of checkpointRefs) {
        checkpointCountById.set(r.artifact_id, (checkpointCountById.get(r.artifact_id) ?? 0) + 1);
      }
      const productVerCountById = new Map<string, number>();
      for (const r of productVerRefs) {
        productVerCountById.set(
          r.artifact_version_id,
          (productVerCountById.get(r.artifact_version_id) ?? 0) + 1,
        );
      }
      const fulfillmentCountById = new Map<string, number>();
      for (const r of fulfillmentRefs) {
        fulfillmentCountById.set(
          r.artifact_version_id,
          (fulfillmentCountById.get(r.artifact_version_id) ?? 0) + 1,
        );
      }
      const capVerCountByToken = new Map<string, number>();
      for (const r of capVerRefs) {
        capVerCountByToken.set(r.artifact_ref, (capVerCountByToken.get(r.artifact_ref) ?? 0) + 1);
      }
      const proposalCountByToken = new Map<string, number>();
      for (const r of proposalRefs) {
        proposalCountByToken.set(
          r.rd_artifact_ref,
          (proposalCountByToken.get(r.rd_artifact_ref) ?? 0) + 1,
        );
      }
      const memRevCountByToken = new Map<string, number>();
      for (const r of memoryRevRefs) {
        memRevCountByToken.set(r.content_ref, (memRevCountByToken.get(r.content_ref) ?? 0) + 1);
      }
      const evalRecordCountByToken = new Map<string, number>();
      for (const r of evalRecordRefs) {
        evalRecordCountByToken.set(
          r.evidence_ref,
          (evalRecordCountByToken.get(r.evidence_ref) ?? 0) + 1,
        );
      }

      const backupArtifactIds = new Set<string>();
      const backupStorageRefs = new Set<string>();
      for (const b of backupRows) {
        backupStorageRefs.add(b.manifest_storage_ref);
        let hasDepsInJson = false;
        if (isPlainRecord(b.feed_cuts_json)) {
          const deps = b.feed_cuts_json['artifactDependencies'];
          if (
            isPlainRecord(deps) &&
            Array.isArray(deps['artifactVersionIds']) &&
            Array.isArray(deps['storageRefs'])
          ) {
            hasDepsInJson = true;
            for (const id of deps['artifactVersionIds']) {
              if (typeof id === 'string') {
                backupArtifactIds.add(id);
              }
            }
            for (const sr of deps['storageRefs']) {
              if (typeof sr === 'string') {
                backupStorageRefs.add(sr);
              }
            }
          }
        }
        const backupArtifactCount = parseSafeIntColumn(
          b.artifact_count,
          'backup_snapshot.artifact_count',
        );
        if (input.artifactStore !== undefined) {
          try {
            const manifestBytes = await input.artifactStore.readVerified(
              b.manifest_storage_ref,
              b.manifest_sha256,
            );
            const parsed = JSON.parse(Buffer.from(manifestBytes).toString('utf8')) as unknown;
            if (isPlainRecord(parsed) && Array.isArray(parsed['artifactVersions'])) {
              for (const item of parsed['artifactVersions']) {
                if (isPlainRecord(item)) {
                  if (typeof item['artifactVersionId'] === 'string') {
                    backupArtifactIds.add(item['artifactVersionId']);
                  }
                  if (typeof item['storageRef'] === 'string') {
                    backupStorageRefs.add(item['storageRef']);
                  }
                }
              }
            }
          } catch {
            // Fail closed: if backup manifest is unreadable during GC planning, block deletion across artifacts!
            for (const art of artifactRes.rows) {
              backupArtifactIds.add(art.id);
            }
          }
        } else if (backupArtifactCount > 0 && !hasDepsInJson) {
          // Fail closed when backup has artifacts without artifactDependencies JSON metadata and no artifactStore.
          for (const art of artifactRes.rows) {
            backupArtifactIds.add(art.id);
          }
        }
      }

      const heldStorageRefs = new Set<string>();
      if (heldIds.length > 0) {
        const heldStorageRes = await tx.client.query<{ readonly storage_ref: string }>(
          `SELECT DISTINCT storage_ref
           FROM opc.artifact_version
           WHERE company_id = $1 AND id = ANY($2::uuid[])`,
          [tx.companyId, heldIds],
        );
        for (const row of heldStorageRes.rows) {
          heldStorageRefs.add(row.storage_ref);
        }
      }

      // Pass 1: compute direct references, holds, and backup dependencies per row and aggregate per content-addressed storage_ref.
      const totalRefCountByStorageRef = new Map<string, number>();
      const backupDepStorageRefs = new Set<string>(backupStorageRefs);
      const directEntries: {
        readonly art: RawArtifactVersionRow;
        readonly version: number;
        readonly directRefCount: number;
        readonly directRefSources: readonly string[];
        readonly directHeld: boolean;
        readonly directBackupDep: boolean;
      }[] = [];

      for (const art of artifactRes.rows) {
        const version = parseSafeIntColumn(art.version, 'artifact_version.version');
        const referenceSources: string[] = [];
        let refCount = 0;

        const srCount = stepResultCountById.get(art.id) ?? 0;
        if (srCount > 0) {
          refCount += srCount;
          referenceSources.push('step_result');
        }
        const cpCount = checkpointCountById.get(art.id) ?? 0;
        if (cpCount > 0) {
          refCount += cpCount;
          referenceSources.push('checkpoint');
        }
        const pvCount = productVerCountById.get(art.id) ?? 0;
        if (pvCount > 0) {
          refCount += pvCount;
          referenceSources.push('product_version');
        }
        const fulCount = fulfillmentCountById.get(art.id) ?? 0;
        if (fulCount > 0) {
          refCount += fulCount;
          referenceSources.push('fulfillment');
        }

        const tokens = [
          art.id,
          art.storage_ref,
          `artifact:${art.id}`,
          `artifact_version:${art.id}`,
        ];
        let capRefCount = 0;
        let propRefCount = 0;
        let memRevRefCount = 0;
        let evalRefCount = 0;
        for (const tok of tokens) {
          capRefCount += capVerCountByToken.get(tok) ?? 0;
          propRefCount += proposalCountByToken.get(tok) ?? 0;
          memRevRefCount += memRevCountByToken.get(tok) ?? 0;
          evalRefCount += evalRecordCountByToken.get(tok) ?? 0;
        }
        if (capRefCount > 0) {
          refCount += capRefCount;
          referenceSources.push('capability_version');
        }
        if (propRefCount > 0) {
          refCount += propRefCount;
          referenceSources.push('change_proposal');
        }
        if (memRevRefCount > 0) {
          refCount += memRevRefCount;
          referenceSources.push('memory_revision');
        }
        if (evalRefCount > 0) {
          refCount += evalRefCount;
          referenceSources.push('evaluation_record');
        }

        const directBackupDep =
          backupArtifactIds.has(art.id) || backupStorageRefs.has(art.storage_ref);
        if (directBackupDep) {
          referenceSources.push('backup_snapshot');
          backupDepStorageRefs.add(art.storage_ref);
        }

        const directHeld = heldIdSet.has(art.id);
        if (directHeld) {
          heldStorageRefs.add(art.storage_ref);
        }

        totalRefCountByStorageRef.set(
          art.storage_ref,
          (totalRefCountByStorageRef.get(art.storage_ref) ?? 0) + refCount,
        );

        directEntries.push({
          art,
          version,
          directRefCount: refCount,
          directRefSources: referenceSources,
          directHeld,
          directBackupDep,
        });
      }

      // Pass 2: propagate shared content-addressed storage_ref protection across sibling artifact_version rows.
      const candidates: ArtifactGcPlanCandidate[] = [];
      let deleteCandidateCount = 0;
      let blockedCount = 0;

      for (const item of directEntries) {
        const { art, version, directRefCount, directRefSources, directHeld, directBackupDep } =
          item;
        const siblingRefCount = Math.max(
          0,
          (totalRefCountByStorageRef.get(art.storage_ref) ?? 0) - directRefCount,
        );
        const effectiveRefCount = directRefCount + siblingRefCount;
        const held = directHeld || heldStorageRefs.has(art.storage_ref);
        const backupDependency = directBackupDep || backupDepStorageRefs.has(art.storage_ref);

        const sharedProtected =
          siblingRefCount > 0 ||
          (!directHeld && heldStorageRefs.has(art.storage_ref)) ||
          (!directBackupDep && backupDepStorageRefs.has(art.storage_ref));
        const referenceSources = [...directRefSources];
        if (backupDependency && !referenceSources.includes('backup_snapshot')) {
          referenceSources.push('backup_snapshot');
        }
        if (sharedProtected) {
          referenceSources.push('shared_storage_ref');
        }

        const expectedGen = Object.hasOwn(expectedGenerations, art.id)
          ? expectedGenerations[art.id]
          : undefined;
        const generationMatch = expectedGen === undefined || expectedGen === version;

        const gcDecision = evaluateArtifactGcCandidate({
          artifactId: art.id,
          generationMatch,
          policyAllowed,
          refCount: effectiveRefCount,
          refCountScanned: totalRefRowsScanned,
          held,
          backupDependency,
          deleteIdentityFenced,
        });

        if (gcDecision.decision === 'DELETE_CANDIDATE') {
          deleteCandidateCount += 1;
        } else {
          blockedCount += 1;
        }

        candidates.push({
          artifactVersionId: art.id,
          taskId: taskId(art.task_id),
          logicalId: art.logical_id,
          version,
          storageRef: art.storage_ref,
          contentHash: art.content_hash,
          decision: gcDecision.decision,
          refCount: effectiveRefCount,
          refCountScanned: totalRefRowsScanned,
          held,
          backupDependency,
          generationMatch,
          policyAllowed,
          deleteIdentityFenced,
          blockingReasons: gcDecision.blockingReasons,
          referenceSources,
        });
      }

      const result: EvaluateArtifactGcPlanResult = {
        companyId: tx.companyId,
        readOnly: true,
        totalScannedArtifacts: candidates.length,
        deleteCandidateCount,
        blockedCount,
        refCountScanned: totalRefRowsScanned,
        candidates,
      };

      return {
        result,
        targetType: 'artifact_gc_plan',
        targetId: tx.companyId,
        auditSummary: `Evaluated artifact GC plan: ${candidates.length} artifacts (${deleteCandidateCount} delete candidates, ${blockedCount} blocked)`,
      };
    },
  });
}

/**
 * Lists verified tenant backup snapshots (`QueryAuthorizedView`, works even when stopped).
 */
export async function listBackupSnapshots(
  bus: CommandBus,
  input: ListBackupSnapshotsInput,
): Promise<CommandExecutionResult<readonly BackupSnapshotView[]>> {
  const limit = parseLimit(input.limit, 100, 1000);

  return await bus.execute<readonly BackupSnapshotView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListBackupSnapshots',
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawBackupSnapshotRow>(
        `SELECT company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
                manifest_storage_ref, manifest_sha256, artifact_count,
                feed_cuts_json, created_by_principal_id, created_at
         FROM opc.backup_snapshot
         WHERE company_id = $1
         ORDER BY created_at DESC, id ASC
         LIMIT $2`,
        [tx.companyId, limit],
      );
      const snapshots = res.rows.map(mapBackupSnapshotRow);
      return {
        result: snapshots,
        targetType: 'backup_snapshot',
        targetId: tx.companyId,
        auditSummary: `Listed ${snapshots.length} backup snapshot(s)`,
      };
    },
  });
}

function parseGuardsFromJson(raw: unknown): RecoveryGuards {
  const rec = isPlainRecord(raw) ? raw : {};
  return {
    oldSiteFenced: rec['oldSiteFenced'] === true,
    externalAnchorCurrent: rec['externalAnchorCurrent'] === true,
    objectsVerified: rec['objectsVerified'] === true,
    currentPolicyVerified: rec['currentPolicyVerified'] === true,
    occupancyReconciled: rec['occupancyReconciled'] === true,
    unknownIsolated: rec['unknownIsolated'] === true,
    approved: rec['approved'] === true,
  };
}

function parseFeedReconciliationFromJson(
  raw: unknown,
): Record<DrReconciliationFeed, DrFeedReconciliationDetail> {
  const rec = isPlainRecord(raw) ? raw : {};
  const result = {} as Record<DrReconciliationFeed, DrFeedReconciliationDetail>;
  for (const feed of DR_RECONCILIATION_FEEDS) {
    const entry = isPlainRecord(rec[feed]) ? (rec[feed] as Record<string, unknown>) : {};
    result[feed] = {
      reconciled: entry['reconciled'] === true,
      unresolvedCount:
        typeof entry['unresolvedCount'] === 'number' && Number.isSafeInteger(entry['unresolvedCount'])
          ? entry['unresolvedCount']
          : 0,
      ...(typeof entry['note'] === 'string' ? { note: entry['note'] } : {}),
      backupSha256: typeof entry['backupSha256'] === 'string' ? entry['backupSha256'] : null,
      liveSha256: typeof entry['liveSha256'] === 'string' ? entry['liveSha256'] : '',
      backupRowCount:
        typeof entry['backupRowCount'] === 'number' && Number.isSafeInteger(entry['backupRowCount'])
          ? entry['backupRowCount']
          : 0,
      liveRowCount:
        typeof entry['liveRowCount'] === 'number' && Number.isSafeInteger(entry['liveRowCount'])
          ? entry['liveRowCount']
          : 0,
    };
  }
  return result;
}

/**
 * Lists immutable tenant DR recovery drill records (`QueryAuthorizedView`, works even when stopped).
 */
export async function listRecoveryDrills(
  bus: CommandBus,
  input: ListRecoveryDrillsInput,
): Promise<CommandExecutionResult<readonly RecoveryDrillView[]>> {
  const backupFilter =
    input.backupSnapshotId !== undefined ? backupSnapshotId(input.backupSnapshotId) : null;
  if (
    input.verdict !== undefined &&
    input.verdict !== 'REARM_CANDIDATE' &&
    input.verdict !== 'KEEP_STOPPED'
  ) {
    throw new OpcError('VALIDATION_ERROR', `Invalid verdict filter: ${String(input.verdict)}`);
  }
  const verdictFilter = input.verdict ?? null;
  const limit = parseLimit(input.limit, 100, 1000);

  return await bus.execute<readonly RecoveryDrillView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListRecoveryDrills',
      backupSnapshotId: backupFilter,
      verdict: verdictFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.backup_snapshot', id: backupFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawRecoveryDrillRow>(
        `SELECT company_id, id, backup_snapshot_id, prior_recovery_epoch,
                external_anchor_epoch, new_recovery_epoch, rpo_ms, rto_ms,
                guards_json, feed_reconciliation_json, verdict,
                reconciliation_inventory_ref, executed_by_principal_id, created_at
         FROM opc.recovery_drill
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR backup_snapshot_id = $2)
           AND ($3::text IS NULL OR verdict = $3)
         ORDER BY created_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, backupFilter, verdictFilter, limit],
      );

      const drillIds = res.rows.map((r) => r.id);
      const outboxMetaByDrillId = new Map<string, Record<string, unknown>>();
      if (drillIds.length > 0) {
        const outboxRes = await tx.client.query<{
          readonly aggregate_id: string | null;
          readonly payload_json: unknown;
        }>(
          `SELECT aggregate_id, payload_json
           FROM opc.outbox_event
           WHERE company_id = $1
             AND event_type = 'dr.recovery_drill.recorded'
             AND aggregate_type = 'recovery_drill'
             AND aggregate_id = ANY($2::text[])
           ORDER BY stream_sequence DESC`,
          [tx.companyId, drillIds],
        );
        for (const ev of outboxRes.rows) {
          if (
            ev.aggregate_id !== null &&
            !outboxMetaByDrillId.has(ev.aggregate_id) &&
            isPlainRecord(ev.payload_json)
          ) {
            outboxMetaByDrillId.set(ev.aggregate_id, ev.payload_json);
          }
        }
      }

      const drills: RecoveryDrillView[] = res.rows.map((row) => {
        const guards = parseGuardsFromJson(row.guards_json);
        const feedReconciliation = parseFeedReconciliationFromJson(row.feed_reconciliation_json);
        const priorRecoveryEpoch = parseSafeIntColumn(
          row.prior_recovery_epoch,
          'recovery_drill.prior_recovery_epoch',
        );
        const externalAnchorEpoch = parseSafeIntColumn(
          row.external_anchor_epoch,
          'recovery_drill.external_anchor_epoch',
        );
        const newRecoveryEpoch = parseSafeIntColumn(
          row.new_recovery_epoch,
          'recovery_drill.new_recovery_epoch',
        );
        const derivedBlockingReasons: string[] = [];
        for (const [k, v] of Object.entries(guards)) {
          if (!v) {
            derivedBlockingReasons.push(`guard_failed:${k}`);
          }
        }
        for (const feed of DR_RECONCILIATION_FEEDS) {
          if (!feedReconciliation[feed].reconciled) {
            derivedBlockingReasons.push(`unreconciled_feed:${feed}`);
          }
        }

        const outboxMeta = outboxMetaByDrillId.get(row.id);
        const readSafeMetaInt = (key: string, fallback: number): number => {
          const val = outboxMeta?.[key];
          return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : fallback;
        };
        const readStringArray = (key: string): string[] => {
          const val = outboxMeta?.[key];
          if (!Array.isArray(val)) {
            return [];
          }
          return val.filter((item): item is string => typeof item === 'string');
        };

        const blockingReasons =
          outboxMeta !== undefined && Array.isArray(outboxMeta['blockingReasons'])
            ? readStringArray('blockingReasons')
            : derivedBlockingReasons;

        return {
          drillId: recoveryDrillId(row.id),
          companyId: companyId(row.company_id),
          backupSnapshotId: backupSnapshotId(row.backup_snapshot_id),
          priorRecoveryEpoch,
          externalAnchorEpoch,
          newRecoveryEpoch,
          stopEpochAfterDrill: readSafeMetaInt('stopEpochAfterDrill', tx.guard.stopEpoch),
          rpoMs: row.rpo_ms,
          rtoMs: row.rto_ms,
          guards,
          feedReconciliation,
          verdict: row.verdict,
          blockingReasons,
          revokedLeaseCount: readSafeMetaInt('revokedLeaseCount', 0),
          revokedAgentTokenCount: readSafeMetaInt('revokedAgentTokenCount', 0),
          verifiedArtifactCount: readSafeMetaInt('verifiedArtifactCount', 0),
          objectVerificationErrors: readStringArray('objectVerificationErrors'),
          missingRevocationTombstoneIds: readStringArray('missingRevocationTombstoneIds'),
          unresolvedUnknownDispatchCount: feedReconciliation.actions.unresolvedCount ?? 0,
          unresolvedUnknownTicketCount: feedReconciliation.request_resources.unresolvedCount ?? 0,
          reconciliationInventoryRef: row.reconciliation_inventory_ref,
          approvalRef:
            typeof outboxMeta?.['approvalRef'] === 'string' ? outboxMeta['approvalRef'] : null,
          executedByPrincipalId: principalId(row.executed_by_principal_id),
          createdAtIso: parseTimestampColumn(row.created_at, 'recovery_drill.created_at').iso,
        };
      });

      return {
        result: drills,
        targetType: 'recovery_drill',
        targetId: tx.companyId,
        auditSummary: `Listed ${drills.length} recovery drill(s)`,
      };
    },
  });
}
