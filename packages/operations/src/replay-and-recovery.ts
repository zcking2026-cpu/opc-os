import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { LocalArtifactStore } from '@opc/gateway';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  createPgPool,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  runMigrations,
  wasDeniedAuditRecorded,
  withTransaction,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  backupSnapshotId,
  canonicalizeJson,
  companyId,
  computeCommandDigest,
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
import type { Pool, PoolClient, PoolConfig } from 'pg';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_PG_IDENTIFIER_REGEX = /^[a-z_][a-z0-9_]*$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const REPLAY_OR_SIMULATION_EVIDENCE_REGEX = /^\s*(replay|simulation):/i;
const PG_INT4_MAX = 2_147_483_647;
const ARTIFACT_GC_REF_SCAN_LIMIT = MAX_ARTIFACT_GC_REF_SCAN + 1;
const EXTERNAL_DR_PRODUCER_SENTINEL = principalId('00000000-0000-0000-0000-000000000000');

export const DEFAULT_DR_MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../migrations',
);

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

export interface ReplayTraceVerificationView {
  readonly matched: boolean;
  readonly code: 'MATCHED' | 'DIVERGED' | 'MISSING_FIXTURE' | 'NOT_APPLICABLE';
  readonly divergenceIndex: number | null;
  readonly reason: string | null;
  readonly verifiedCount: number;
}

export interface RunOfflineReplayDebugResult {
  readonly companyId: CompanyId;
  readonly mode: 'INSPECT' | 'OFFLINE_REPLAY';
  readonly valid: boolean;
  readonly diverged: boolean;
  readonly divergenceIndex: number | null;
  readonly divergenceReason: string | null;
  readonly traceVerification: ReplayTraceVerificationView;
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

export interface ExternalRecoveryAuthorityState {
  readonly recoveryEpoch: number;
  readonly activeOwnerTargetId: string | null;
  readonly activeOwnerEpoch: number | null;
  readonly handoverCompletedAtIso: string | null;
  readonly previousActiveOwnerEpoch: number | null;
  readonly pendingPriorOwnerFencingTargetId: string | null;
}

export interface ExternalAuthorityAdvanceTransition {
  readonly previousState: ExternalRecoveryAuthorityState;
  readonly nextState: ExternalRecoveryAuthorityState;
}

export interface FileExternalEpochAnchorOptions {
  readonly lockLeaseMs?: number | undefined;
  readonly lockAcquireTimeoutMs?: number | undefined;
}

const DEFAULT_DEPLOYMENT_ROOT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);

/**
 * Resolves the canonical shared external recovery-authority directory across
 * production server, production CLI, and direct DR commands, independent of
 * per-package `process.cwd()`.
 */
export function resolveDefaultDrAnchorDir(
  env: NodeJS.ProcessEnv = process.env,
  baseDir?: string,
): string {
  const configured = env['OPC_DR_ANCHOR_DIR']?.trim();
  if (configured !== undefined && configured.length > 0) {
    return resolve(configured);
  }
  return resolve(baseDir ?? DEFAULT_DEPLOYMENT_ROOT_DIR, '.opc-dr-anchors');
}

export interface ExternalRecoveryEpochAnchorPort {
  readAnchorEpoch(companyId: CompanyId): Promise<number>;
  advanceAnchorEpoch(companyId: CompanyId, minNextEpoch: number): Promise<number>;
  advanceAnchorEpochTransition?(
    companyId: CompanyId,
    minNextEpoch: number,
  ): Promise<ExternalAuthorityAdvanceTransition>;
  readAuthorityState(companyId: CompanyId): Promise<ExternalRecoveryAuthorityState>;
  commitHandoverOwner(
    companyId: CompanyId,
    expectedEpoch: number,
    targetId: string,
  ): Promise<ExternalRecoveryAuthorityState>;
  advanceActiveOwnerEpoch(
    companyId: CompanyId,
    expectedEpoch: number,
    targetId: string,
    nextEpoch: number,
  ): Promise<ExternalRecoveryAuthorityState>;
  withCompanyFence?<T>(companyId: CompanyId, fn: () => Promise<T>): Promise<T>;
}

export interface DisasterRecoveryRestoreTarget {
  readonly pool: Pool;
  readonly artifactStore: LocalArtifactStore;
  readonly targetId: string;
  readonly migrationsDir?: string | undefined;
  readonly cleanup?: (() => Promise<void>) | undefined;
}

export interface DisasterRecoveryRuntimeDeps {
  readonly epochAnchor?: ExternalRecoveryEpochAnchorPort | undefined;
  readonly restoreTarget?: DisasterRecoveryRestoreTarget | undefined;
  readonly createRestoreTarget?: (params: {
    readonly companyId: CompanyId;
    readonly drillId: RecoveryDrillId;
  }) => Promise<DisasterRecoveryRestoreTarget>;
  readonly migrationsDir?: string | undefined;
  /**
   * When true (default when an explicit persistent `restoreTarget` is supplied), marks the
   * source site `fenced_source_permanently = true` upon `REARM_CANDIDATE` so the old site can
   * never be rearmed. Ephemeral verification drills created via `createRestoreTarget` default
   * to `false` because the ephemeral target database is dropped immediately after verification.
   */
  readonly permanentFailover?: boolean | undefined;
  /**
   * Optional lifecycle observer invoked between atomic DR handover phases (primarily for
   * deterministic crash-boundary verification and operator telemetry).
   */
  readonly onPhaseComplete?:
    | ((phase: 'anchor_advanced' | 'target_restored' | 'source_finalized') => Promise<void> | void)
    | undefined;
}

export interface PostBackupRevocationArchiveEntry {
  readonly revocationId: string;
  readonly targetRef: string;
  readonly memoryId?: string | null | undefined;
  readonly sourceRef: string;
  readonly revokedByPrincipalId?: PrincipalId | undefined;
  readonly reason: string;
  readonly revocationEpoch?: number | undefined;
  readonly impactComplete?: boolean | undefined;
  readonly impactedRefs?: readonly string[] | undefined;
  readonly quarantinedCapabilityIds?: readonly string[] | undefined;
  readonly createdAtIso?: string | undefined;
}

export interface PostBackupReconciliationBundle {
  readonly schemaVersion: 1;
  readonly companyId: CompanyId;
  readonly backupSnapshotId: BackupSnapshotId;
  readonly capturedAtIso: string;
  readonly postBackupRevocations: readonly PostBackupRevocationArchiveEntry[];
  readonly reconciledFeedCuts: Readonly<Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>>>;
  readonly bundleSha256: string;
}

export function createPostBackupReconciliationBundle(input: {
  readonly companyId: CompanyId;
  readonly backupSnapshotId: BackupSnapshotId;
  readonly capturedAtIso: string;
  readonly postBackupRevocations: readonly PostBackupRevocationArchiveEntry[];
  readonly reconciledFeedCuts?:
    | Readonly<Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>>>
    | undefined;
}): { readonly bundle: PostBackupReconciliationBundle; readonly canonicalJson: string; readonly bundleSha256: string } {
  const validCid = companyId(input.companyId);
  const validSnapId = backupSnapshotId(input.backupSnapshotId);
  const parsedCaptured = parseStrictIsoTimestamp(input.capturedAtIso, 'capturedAtIso');
  if (parsedCaptured === null) {
    throw new OpcError('VALIDATION_ERROR', 'capturedAtIso must be a valid ISO-8601 timestamp');
  }
  const feedCuts = input.reconciledFeedCuts ?? {};
  const body = {
    schemaVersion: 1 as const,
    companyId: validCid,
    backupSnapshotId: validSnapId,
    capturedAtIso: parsedCaptured.iso,
    postBackupRevocations: input.postBackupRevocations,
    reconciledFeedCuts: feedCuts,
  };
  const bundleSha256 = sha256Canonical(body);
  const bundle: PostBackupReconciliationBundle = {
    ...body,
    bundleSha256,
  };
  return {
    bundle,
    canonicalJson: canonicalizeJson(bundle),
    bundleSha256,
  };
}

export interface RestoreFromBackupBundleInput {
  readonly backupArtifactStore: LocalArtifactStore;
  readonly manifestStorageRef: string;
  readonly expectedManifestSha256: string;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly drillId?: RecoveryDrillId | undefined;
  readonly externalAnchorEpoch: number;
  readonly reconciliationInventoryRef: string;
  readonly approvalRef?: string | undefined;
  readonly approved?: boolean | undefined;
  readonly fenceOldSite?: boolean | undefined;
  /**
   * Required when transferring ownership away from an already-active recovery target recorded in
   * `epochAnchor` (proves operator verified the prior active site is fenced before rearming the new target).
   */
  readonly priorActiveOwnerFencedConfirmationRef?: string | undefined;
  readonly rpoMs?: number | undefined;
  /**
   * Cryptographically verifiable post-backup reconciliation bundle proving revocations & feed cuts
   * are current through the recovery cut (required to earn `REARM_CANDIDATE` on source-less restore).
   */
  readonly reconciliationBundle?: PostBackupReconciliationBundle | undefined;
  readonly expectedReconciliationBundleSha256?: string | undefined;
  readonly reconciledFeedCuts?:
    | Readonly<Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>>>
    | undefined;
  readonly postBackupRevocations?: readonly PostBackupRevocationArchiveEntry[] | undefined;
  readonly epochAnchor: ExternalRecoveryEpochAnchorPort;
  readonly restoreTarget: DisasterRecoveryRestoreTarget;
  readonly migrationsDir?: string | undefined;
  readonly onPhaseComplete?:
    | ((phase: 'anchor_advanced' | 'target_restored') => Promise<void> | void)
    | undefined;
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
  readonly restoreVerified: boolean;
  readonly restoredTargetId: string | null;
  readonly restoredTargetDigest: string | null;
  readonly replayedPostBackupRevocationCount: number;
  readonly sourceFencedPermanently: boolean;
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
  readonly stop_epoch_at_drill: string | number;
  readonly restore_verified: boolean;
  readonly restored_target_digest: string | null;
  readonly rpo_ms: number;
  readonly rto_ms: number;
  readonly guards_json: unknown;
  readonly feed_reconciliation_json: unknown;
  readonly verdict: RecoveryVerdict;
  readonly reconciliation_inventory_ref: string;
  readonly executed_by_principal_id: string;
  readonly created_at: Date | string;
}

const MAX_INLINE_MEDIA_BLOB_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_INLINE_BLOB_BYTES = 16 * 1024 * 1024;

interface RawMediaAttachmentRow {
  readonly id: string;
  readonly thread_id: string | null;
  readonly task_id: string | null;
  readonly direction: string;
  readonly safe_filename: string;
  readonly media_kind: string;
  readonly mime_type: string;
  readonly byte_length: string | number;
  readonly content_hash: string;
  readonly storage_ref: string;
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

interface BackupManifestMediaEntry {
  readonly mediaAttachmentId: string;
  readonly threadId: string | null;
  readonly taskId: string | null;
  readonly direction: string;
  readonly safeFilename: string;
  readonly mediaKind: string;
  readonly mimeType: string;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly byteLength: string;
  readonly sidecar: boolean;
}

interface BackupManifestArtifactBlob {
  readonly storageRef: string;
  readonly contentHash: string;
  readonly byteLength: number;
  readonly contentBase64: string;
}

interface BackupManifestTableDumpEntry {
  readonly tableName: string;
  readonly columns: readonly string[];
  readonly rowCount: number;
  readonly sha256: string;
  readonly rowsJson: string;
}

interface BackupManifestRevocationEntry {
  readonly revocationId: string;
  readonly targetRef: string;
  readonly memoryId: string | null;
  readonly sourceRef: string | null;
  readonly revocationEpoch: number;
}

interface BackupManifestDocument {
  readonly schemaVersion: 1 | 2;
  readonly snapshotId: BackupSnapshotId;
  readonly companyId: CompanyId;
  readonly stopEpochAtBackup: number;
  readonly recoveryEpochAtBackup: number;
  readonly createdAtIso: string;
  readonly createdByPrincipalId: PrincipalId;
  readonly artifactVersions: readonly BackupManifestArtifactEntry[];
  readonly mediaAttachments?: readonly BackupManifestMediaEntry[];
  readonly artifactBlobs?: readonly BackupManifestArtifactBlob[];
  readonly tableDump?: readonly BackupManifestTableDumpEntry[];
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
    const finalEntry = wasDeniedAuditRecorded(error)
      ? null
      : (deniedAuditEntry ?? onCaught?.(error) ?? null);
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

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function normalizeFsPathForComparison(rawPath: string): string {
  const resolved = resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isErrnoException(err) && err.code === 'EPERM';
  }
}

/**
 * Out-of-band file-backed monotonic recovery_epoch anchor stored strictly outside PostgreSQL.
 * Persists a SHA-256-verified JSON envelope using atomic `write temp -> fsync -> rename`.
 */
export class FileExternalEpochAnchor implements ExternalRecoveryEpochAnchorPort {
  readonly anchorDir: string;
  readonly #lockLeaseMs: number;
  readonly #lockAcquireTimeoutMs: number;
  readonly #companyQueues = new Map<string, Promise<unknown>>();
  readonly #heldCompanyLocks = new AsyncLocalStorage<ReadonlySet<string>>();

  constructor(anchorDir: string, options?: FileExternalEpochAnchorOptions) {
    if (typeof anchorDir !== 'string' || anchorDir.trim().length === 0 || anchorDir.includes('\0')) {
      throw new OpcError('VALIDATION_ERROR', 'FileExternalEpochAnchor anchorDir must be non-empty');
    }
    const leaseMs = options?.lockLeaseMs ?? 30_000;
    const timeoutMs = options?.lockAcquireTimeoutMs ?? 15_000;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 50) {
      throw new OpcError('VALIDATION_ERROR', 'FileExternalEpochAnchor lockLeaseMs must be >= 50');
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'FileExternalEpochAnchor lockAcquireTimeoutMs must be >= 100',
      );
    }
    this.anchorDir = resolve(anchorDir);
    this.#lockLeaseMs = leaseMs;
    this.#lockAcquireTimeoutMs = timeoutMs;
  }

  #resolveAnchorFilePath(cid: CompanyId): string {
    const validCid = companyId(cid);
    if (!UUID_REGEX.test(validCid)) {
      throw new OpcError('VALIDATION_ERROR', 'companyId must be a valid UUID for epoch anchor');
    }
    return join(this.anchorDir, `${validCid.toLowerCase()}.json`);
  }

  async readAuthorityState(cid: CompanyId): Promise<ExternalRecoveryAuthorityState> {
    const validCid = companyId(cid);
    const filePath = this.#resolveAnchorFilePath(validCid);
    let raw: string;
    try {
      raw = await readFile(filePath, 'utf8');
    } catch (error: unknown) {
      if (isErrnoException(error) && error.code === 'ENOENT') {
        return {
          recoveryEpoch: 0,
          activeOwnerTargetId: null,
          activeOwnerEpoch: null,
          handoverCompletedAtIso: null,
          previousActiveOwnerEpoch: null,
          pendingPriorOwnerFencingTargetId: null,
        };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new OpcError('VALIDATION_ERROR', 'External recovery_epoch anchor file is corrupt JSON', {
        companyId: validCid,
      });
    }
    if (!isPlainRecord(parsed)) {
      throw new OpcError('VALIDATION_ERROR', 'External recovery_epoch anchor envelope is invalid', {
        companyId: validCid,
      });
    }
    const schemaVersion = parsed['schemaVersion'];
    const storedCompanyId = parsed['companyId'];
    const epoch = parsed['epoch'];
    const updatedAtIso = parsed['updatedAtIso'];
    const storedSha256 = parsed['sha256'];
    if (
      (schemaVersion !== 1 && schemaVersion !== 2 && schemaVersion !== 3) ||
      storedCompanyId !== validCid ||
      typeof epoch !== 'number' ||
      !Number.isSafeInteger(epoch) ||
      epoch < 0 ||
      typeof updatedAtIso !== 'string' ||
      typeof storedSha256 !== 'string'
    ) {
      throw new OpcError('VALIDATION_ERROR', 'External recovery_epoch anchor envelope is malformed', {
        companyId: validCid,
      });
    }

    if (schemaVersion === 1) {
      const expectedSha = sha256Canonical({
        schemaVersion: 1,
        companyId: validCid,
        epoch,
        updatedAtIso,
      });
      if (storedSha256 !== expectedSha) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'External recovery_epoch anchor checksum mismatch (tampering detected)',
          { companyId: validCid },
        );
      }
      return {
        recoveryEpoch: epoch,
        activeOwnerTargetId: null,
        activeOwnerEpoch: null,
        handoverCompletedAtIso: null,
        previousActiveOwnerEpoch: null,
        pendingPriorOwnerFencingTargetId: null,
      };
    }

    const activeOwnerTargetId = parsed['activeOwnerTargetId'];
    const activeOwnerEpoch = parsed['activeOwnerEpoch'];
    const handoverCompletedAtIso = parsed['handoverCompletedAtIso'];
    if (
      (activeOwnerTargetId !== null &&
        (typeof activeOwnerTargetId !== 'string' || activeOwnerTargetId.trim().length === 0)) ||
      (activeOwnerEpoch !== null &&
        (typeof activeOwnerEpoch !== 'number' ||
          !Number.isSafeInteger(activeOwnerEpoch) ||
          activeOwnerEpoch < 0)) ||
      (handoverCompletedAtIso !== null && typeof handoverCompletedAtIso !== 'string')
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External recovery_epoch authority ownership fields are malformed',
        { companyId: validCid },
      );
    }

    if (schemaVersion === 2) {
      const expectedSha = sha256Canonical({
        schemaVersion: 2,
        companyId: validCid,
        epoch,
        activeOwnerTargetId,
        activeOwnerEpoch,
        handoverCompletedAtIso,
        updatedAtIso,
      });
      if (storedSha256 !== expectedSha) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'External recovery_epoch anchor checksum mismatch (tampering detected)',
          { companyId: validCid },
        );
      }
      return {
        recoveryEpoch: epoch,
        activeOwnerTargetId,
        activeOwnerEpoch,
        handoverCompletedAtIso,
        previousActiveOwnerEpoch: null,
        pendingPriorOwnerFencingTargetId: null,
      };
    }

    const previousActiveOwnerEpoch = parsed['previousActiveOwnerEpoch'];
    const pendingPriorOwnerFencingTargetId = parsed['pendingPriorOwnerFencingTargetId'];
    if (
      (previousActiveOwnerEpoch !== null &&
        (typeof previousActiveOwnerEpoch !== 'number' ||
          !Number.isSafeInteger(previousActiveOwnerEpoch) ||
          previousActiveOwnerEpoch < 0)) ||
      (pendingPriorOwnerFencingTargetId !== null &&
        (typeof pendingPriorOwnerFencingTargetId !== 'string' ||
          pendingPriorOwnerFencingTargetId.trim().length === 0))
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External recovery_epoch authority fencing fields are malformed',
        { companyId: validCid },
      );
    }

    const expectedSha = sha256Canonical({
      schemaVersion: 3,
      companyId: validCid,
      epoch,
      activeOwnerTargetId,
      activeOwnerEpoch,
      handoverCompletedAtIso,
      previousActiveOwnerEpoch,
      pendingPriorOwnerFencingTargetId,
      updatedAtIso,
    });
    if (storedSha256 !== expectedSha) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'External recovery_epoch anchor checksum mismatch (tampering detected)',
        { companyId: validCid },
      );
    }
    return {
      recoveryEpoch: epoch,
      activeOwnerTargetId,
      activeOwnerEpoch,
      handoverCompletedAtIso,
      previousActiveOwnerEpoch,
      pendingPriorOwnerFencingTargetId,
    };
  }

  async readAnchorEpoch(cid: CompanyId): Promise<number> {
    const state = await this.readAuthorityState(cid);
    return state.recoveryEpoch;
  }

  async #writeAuthorityStateAtomic(
    validCid: CompanyId,
    nextState: ExternalRecoveryAuthorityState,
  ): Promise<ExternalRecoveryAuthorityState> {
    await mkdir(this.anchorDir, { recursive: true });
    const updatedAtIso = new Date().toISOString();
    const sha256 = sha256Canonical({
      schemaVersion: 3,
      companyId: validCid,
      epoch: nextState.recoveryEpoch,
      activeOwnerTargetId: nextState.activeOwnerTargetId,
      activeOwnerEpoch: nextState.activeOwnerEpoch,
      handoverCompletedAtIso: nextState.handoverCompletedAtIso,
      previousActiveOwnerEpoch: nextState.previousActiveOwnerEpoch,
      pendingPriorOwnerFencingTargetId: nextState.pendingPriorOwnerFencingTargetId,
      updatedAtIso,
    });
    const payload = canonicalizeJson({
      schemaVersion: 3,
      companyId: validCid,
      epoch: nextState.recoveryEpoch,
      activeOwnerTargetId: nextState.activeOwnerTargetId,
      activeOwnerEpoch: nextState.activeOwnerEpoch,
      handoverCompletedAtIso: nextState.handoverCompletedAtIso,
      previousActiveOwnerEpoch: nextState.previousActiveOwnerEpoch,
      pendingPriorOwnerFencingTargetId: nextState.pendingPriorOwnerFencingTargetId,
      updatedAtIso,
      sha256,
    });
    const targetPath = this.#resolveAnchorFilePath(validCid);
    const tempPath = join(this.anchorDir, `.${validCid.toLowerCase()}.${randomUUID()}.tmp`);
    const handle = await open(tempPath, 'wx');
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(tempPath, targetPath);
    } catch (err) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return nextState;
  }

  #resolveLockFilePath(validCid: CompanyId): string {
    return join(this.anchorDir, `.${validCid.toLowerCase()}.lock`);
  }

  #resolveReclaimCoordPath(validCid: CompanyId): string {
    return join(this.anchorDir, `.${validCid.toLowerCase()}.lock.coord`);
  }

  async #withReclaimCoordinatorLock<T>(validCid: CompanyId, fn: () => Promise<T>): Promise<T> {
    await mkdir(this.anchorDir, { recursive: true });
    const coordPath = this.#resolveReclaimCoordPath(validCid);
    const deadlineMs = Date.now() + Math.min(5_000, this.#lockAcquireTimeoutMs);
    const coordToken = randomUUID();
    const localHost = hostname();

    while (true) {
      try {
        const coordHandle = await open(coordPath, 'wx');
        try {
          await coordHandle.writeFile(
            JSON.stringify({ token: coordToken, pid: process.pid, host: localHost }),
            'utf8',
          );
          await coordHandle.sync();
        } finally {
          await coordHandle.close();
        }
        try {
          return await fn();
        } finally {
          try {
            const raw = await readFile(coordPath, 'utf8');
            const parsed = JSON.parse(raw) as { readonly token?: unknown };
            if (parsed.token === coordToken) {
              await rm(coordPath, { force: true }).catch(() => undefined);
            }
          } catch {
            // Already absent.
          }
        }
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'EEXIST') {
          throw error;
        }
        try {
          const info = await stat(coordPath);
          if (Date.now() - info.mtimeMs > 5_000) {
            const raw = await readFile(coordPath, 'utf8').catch(() => '');
            let ownerAlive = false;
            try {
              const parsed = JSON.parse(raw) as { readonly pid?: unknown; readonly host?: unknown };
              if (
                parsed.host === localHost &&
                typeof parsed.pid === 'number' &&
                isProcessAlive(parsed.pid)
              ) {
                ownerAlive = true;
              }
            } catch {
              ownerAlive = false;
            }
            if (!ownerAlive) {
              await rm(coordPath, { force: true }).catch(() => undefined);
              continue;
            }
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadlineMs) {
          throw new OpcError(
            'RESOURCE_BUSY',
            `Timed out acquiring lock coordinator for company ${validCid}`,
            { companyId: validCid, coordPath },
          );
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
      }
    }
  }

  async #acquireCrossProcessLock(validCid: CompanyId): Promise<() => Promise<void>> {
    await mkdir(this.anchorDir, { recursive: true });
    const lockPath = this.#resolveLockFilePath(validCid);
    const deadlineMs = Date.now() + this.#lockAcquireTimeoutMs;
    const myToken = randomUUID();
    const localHost = hostname();
    const renewIntervalMs = Math.max(15, Math.floor(this.#lockLeaseMs / 3));

    while (true) {
      try {
        const handle = await open(lockPath, 'wx');
        try {
          await handle.writeFile(
            JSON.stringify({
              token: myToken,
              pid: process.pid,
              host: localHost,
              leaseMs: this.#lockLeaseMs,
              acquiredAtIso: new Date().toISOString(),
            }),
            'utf8',
          );
          await handle.sync();
        } catch (writeErr) {
          await handle.close().catch(() => undefined);
          await rm(lockPath, { force: true }).catch(() => undefined);
          throw writeErr;
        }

        // Continuously renew lease mtime while the holder is live so long-running
        // transactions never lose exclusivity after lockLeaseMs (F-003).
        let released = false;
        let renewing = false;
        const renewTimer = setInterval(() => {
          if (released || renewing) {
            return;
          }
          renewing = true;
          const now = new Date();
          void handle
            .utimes(now, now)
            .catch(() => undefined)
            .finally(() => {
              renewing = false;
            });
        }, renewIntervalMs);
        renewTimer.unref();

        return async () => {
          if (released) {
            return;
          }
          released = true;
          clearInterval(renewTimer);
          await this.#withReclaimCoordinatorLock(validCid, async () => {
            let waitTries = 0;
            while (renewing && waitTries < 40) {
              waitTries += 1;
              await new Promise((r) => setTimeout(r, 5));
            }
            let ownedByMe = false;
            try {
              const raw = await readFile(lockPath, 'utf8');
              const parsed = JSON.parse(raw) as { readonly token?: unknown };
              ownedByMe = parsed.token === myToken;
            } catch {
              ownedByMe = false;
            }
            await handle.close().catch(() => undefined);
            if (ownedByMe) {
              await rm(lockPath, { force: true }).catch(() => undefined);
            }
          });
        };
      } catch (error) {
        if (!isErrnoException(error) || error.code !== 'EEXIST') {
          throw error;
        }
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > this.#lockLeaseMs) {
            const raw = await readFile(lockPath, 'utf8').catch(() => '');
            let parsed: {
              readonly token?: unknown;
              readonly pid?: unknown;
              readonly host?: unknown;
            } | null = null;
            try {
              parsed = JSON.parse(raw) as {
                readonly token?: unknown;
                readonly pid?: unknown;
                readonly host?: unknown;
              };
            } catch {
              parsed = null;
            }
            const observedToken =
              parsed !== null && typeof parsed.token === 'string' ? parsed.token : null;
            const holderSameHostAlive =
              parsed !== null &&
              parsed.host === localHost &&
              typeof parsed.pid === 'number' &&
              isProcessAlive(parsed.pid);

            // Never steal a lock owned by a live holder process (F-003).
            if (!holderSameHostAlive) {
              // Serialize stale reclamation through the coordinator lock and re-verify
              // the exact token + liveness before removal so replacement locks can never
              // be deleted or renamed (F-008).
              await this.#withReclaimCoordinatorLock(validCid, async () => {
                let latestInfo;
                try {
                  latestInfo = await stat(lockPath);
                } catch {
                  return;
                }
                if (Date.now() - latestInfo.mtimeMs <= this.#lockLeaseMs) {
                  return;
                }
                const latestRaw = await readFile(lockPath, 'utf8').catch(() => '');
                let latestParsed: {
                  readonly token?: unknown;
                  readonly pid?: unknown;
                  readonly host?: unknown;
                } | null = null;
                try {
                  latestParsed = JSON.parse(latestRaw) as {
                    readonly token?: unknown;
                    readonly pid?: unknown;
                    readonly host?: unknown;
                  };
                } catch {
                  latestParsed = null;
                }
                const latestToken =
                  latestParsed !== null && typeof latestParsed.token === 'string'
                    ? latestParsed.token
                    : null;
                if (latestToken !== observedToken) {
                  return;
                }
                if (
                  latestParsed !== null &&
                  latestParsed.host === localHost &&
                  typeof latestParsed.pid === 'number' &&
                  isProcessAlive(latestParsed.pid)
                ) {
                  return;
                }
                await rm(lockPath, { force: true }).catch(() => undefined);
              });
              continue;
            }
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadlineMs) {
          throw new OpcError(
            'RESOURCE_BUSY',
            `Timed out acquiring external recovery authority lock for company ${validCid}`,
            { companyId: validCid, lockPath },
          );
        }
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
      }
    }
  }

  async #runSerialized<T>(validCid: CompanyId, fn: () => Promise<T>): Promise<T> {
    const held = this.#heldCompanyLocks.getStore();
    if (held !== undefined && held.has(validCid)) {
      return await fn();
    }
    const prev = this.#companyQueues.get(validCid) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        const releaseLock = await this.#acquireCrossProcessLock(validCid);
        try {
          const nextHeld = new Set(held ?? []);
          nextHeld.add(validCid);
          return await this.#heldCompanyLocks.run(nextHeld, fn);
        } finally {
          await releaseLock();
        }
      });
    this.#companyQueues.set(validCid, run);
    try {
      return await run;
    } finally {
      if (this.#companyQueues.get(validCid) === run) {
        this.#companyQueues.delete(validCid);
      }
    }
  }

  async withCompanyFence<T>(cid: CompanyId, fn: () => Promise<T>): Promise<T> {
    const validCid = companyId(cid);
    return await this.#runSerialized(validCid, fn);
  }

  async advanceAnchorEpochTransition(
    cid: CompanyId,
    minNextEpoch: number,
  ): Promise<ExternalAuthorityAdvanceTransition> {
    const validCid = companyId(cid);
    const validMinNext = assertNonNegativeSafeInt(minNextEpoch, 'minNextEpoch');
    return await this.#runSerialized(validCid, async () => {
      const previousState = await this.readAuthorityState(validCid);
      const nextEpoch = Math.max(previousState.recoveryEpoch, validMinNext);
      const epochAdvanced = nextEpoch > previousState.recoveryEpoch;
      const pendingPriorOwner = epochAdvanced
        ? (previousState.activeOwnerTargetId ?? previousState.pendingPriorOwnerFencingTargetId)
        : previousState.pendingPriorOwnerFencingTargetId;
      const nextState = await this.#writeAuthorityStateAtomic(validCid, {
        recoveryEpoch: nextEpoch,
        // Advancing to a new epoch immediately revokes any prior target ownership until confirmed handover completes.
        activeOwnerTargetId: epochAdvanced ? null : previousState.activeOwnerTargetId,
        activeOwnerEpoch: epochAdvanced ? null : previousState.activeOwnerEpoch,
        handoverCompletedAtIso: epochAdvanced ? null : previousState.handoverCompletedAtIso,
        previousActiveOwnerEpoch: epochAdvanced ? null : previousState.previousActiveOwnerEpoch,
        pendingPriorOwnerFencingTargetId: pendingPriorOwner,
      });
      return { previousState, nextState };
    });
  }

  async advanceAnchorEpoch(cid: CompanyId, minNextEpoch: number): Promise<number> {
    const transition = await this.advanceAnchorEpochTransition(cid, minNextEpoch);
    return transition.nextState.recoveryEpoch;
  }

  async commitHandoverOwner(
    cid: CompanyId,
    expectedEpoch: number,
    targetId: string,
  ): Promise<ExternalRecoveryAuthorityState> {
    const validCid = companyId(cid);
    const validExpectedEpoch = assertNonNegativeSafeInt(expectedEpoch, 'expectedEpoch');
    const validTargetId = assertNonEmptyText(targetId, 'targetId');
    return await this.#runSerialized(validCid, async () => {
      const current = await this.readAuthorityState(validCid);
      if (current.recoveryEpoch !== validExpectedEpoch) {
        throw new OpcError(
          'CONFLICT_CAS',
          `External recovery authority epoch moved before handover commit (expected ${validExpectedEpoch}, actual ${current.recoveryEpoch})`,
          {
            companyId: validCid,
            expectedEpoch: validExpectedEpoch,
            actualEpoch: current.recoveryEpoch,
            targetId: validTargetId,
          },
        );
      }
      if (
        current.activeOwnerEpoch === validExpectedEpoch &&
        current.activeOwnerTargetId !== null &&
        current.activeOwnerTargetId !== validTargetId
      ) {
        throw new OpcError(
          'CONFLICT_CAS',
          `External recovery authority epoch ${validExpectedEpoch} is already owned by target ${current.activeOwnerTargetId}`,
          {
            companyId: validCid,
            expectedEpoch: validExpectedEpoch,
            existingOwnerTargetId: current.activeOwnerTargetId,
            requestedTargetId: validTargetId,
          },
        );
      }
      const completedAtIso = current.handoverCompletedAtIso ?? new Date().toISOString();
      return await this.#writeAuthorityStateAtomic(validCid, {
        recoveryEpoch: validExpectedEpoch,
        activeOwnerTargetId: validTargetId,
        activeOwnerEpoch: validExpectedEpoch,
        handoverCompletedAtIso: completedAtIso,
        previousActiveOwnerEpoch: null,
        pendingPriorOwnerFencingTargetId: null,
      });
    });
  }

  async advanceActiveOwnerEpoch(
    cid: CompanyId,
    expectedEpoch: number,
    targetId: string,
    nextEpoch: number,
  ): Promise<ExternalRecoveryAuthorityState> {
    const validCid = companyId(cid);
    const validExpectedEpoch = assertNonNegativeSafeInt(expectedEpoch, 'expectedEpoch');
    const validTargetId = assertNonEmptyText(targetId, 'targetId');
    const validNextEpoch = assertNonNegativeSafeInt(nextEpoch, 'nextEpoch');
    if (validNextEpoch <= validExpectedEpoch) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `nextEpoch (${validNextEpoch}) must exceed expectedEpoch (${validExpectedEpoch})`,
      );
    }
    return await this.#runSerialized(validCid, async () => {
      const current = await this.readAuthorityState(validCid);
      if (
        current.recoveryEpoch !== validExpectedEpoch ||
        current.activeOwnerTargetId !== validTargetId ||
        current.activeOwnerEpoch !== validExpectedEpoch
      ) {
        throw new OpcError(
          'FORBIDDEN',
          `External recovery authority ownership mismatch while advancing active owner epoch for target '${validTargetId}'`,
          {
            companyId: validCid,
            targetId: validTargetId,
            expectedEpoch: validExpectedEpoch,
            actualEpoch: current.recoveryEpoch,
            actualOwnerTargetId: current.activeOwnerTargetId,
            actualOwnerEpoch: current.activeOwnerEpoch,
          },
        );
      }
      return await this.#writeAuthorityStateAtomic(validCid, {
        recoveryEpoch: validNextEpoch,
        activeOwnerTargetId: validTargetId,
        activeOwnerEpoch: validNextEpoch,
        handoverCompletedAtIso: current.handoverCompletedAtIso ?? new Date().toISOString(),
        previousActiveOwnerEpoch: validExpectedEpoch,
        pendingPriorOwnerFencingTargetId: null,
      });
    });
  }
}

function buildTargetDatabaseUrl(sourcePool: Pool, targetDbName: string): string {
  const opts = (sourcePool as unknown as { readonly options?: PoolConfig }).options ?? {};
  if (typeof opts.connectionString === 'string' && opts.connectionString.trim().length > 0) {
    const parsed = new URL(opts.connectionString);
    parsed.pathname = `/${targetDbName}`;
    return parsed.toString();
  }
  const user = encodeURIComponent(opts.user ?? 'postgres');
  const password =
    typeof opts.password === 'string' && opts.password.length > 0
      ? `:${encodeURIComponent(opts.password)}`
      : '';
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 5432;
  return `postgresql://${user}${password}@${host}:${port}/${targetDbName}`;
}

/**
 * Provisions a brand-new independent empty PostgreSQL database and brand-new empty
 * `LocalArtifactStore` directory on the same PostgreSQL server for genuine end-to-end DR restore.
 */
export async function createEphemeralPgRestoreTarget(params: {
  readonly sourcePool: Pool;
  readonly migrationsDir?: string | undefined;
  readonly artifactBaseDir?: string | undefined;
  readonly label?: string | undefined;
}): Promise<DisasterRecoveryRestoreTarget> {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
  const rawPrefix = params.label ? params.label.toLowerCase().replace(/[^a-z0-9_]/g, '_') : 'opc_dr';
  const safePrefix = rawPrefix.slice(0, 24) || 'opc_dr';
  const dbName = `${safePrefix}_restore_${suffix}`;
  if (!SAFE_PG_IDENTIFIER_REGEX.test(dbName)) {
    throw new OpcError('VALIDATION_ERROR', `Generated invalid target database identifier: ${dbName}`);
  }

  await params.sourcePool.query(`CREATE DATABASE "${dbName}"`);
  const targetUrl = buildTargetDatabaseUrl(params.sourcePool, dbName);
  const targetPool = createPgPool(targetUrl);
  const artifactRoot = join(params.artifactBaseDir ?? tmpdir(), `opc-dr-store-${dbName}`);
  await mkdir(artifactRoot, { recursive: true });
  const targetStore = new LocalArtifactStore(artifactRoot);

  const adminUrl = buildTargetDatabaseUrl(params.sourcePool, 'postgres');

  const cleanup = async (): Promise<void> => {
    await targetPool.end().catch(() => undefined);
    const adminPool = createPgPool(adminUrl);
    try {
      await adminPool
        .query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
        .catch(async () => {
          await adminPool
            .query(
              `SELECT pg_terminate_backend(pid)
               FROM pg_stat_activity
               WHERE datname = $1 AND pid <> pg_backend_pid()`,
              [dbName],
            )
            .catch(() => undefined);
          await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => undefined);
        });
    } finally {
      await adminPool.end().catch(() => undefined);
    }
    await rm(artifactRoot, { recursive: true, force: true }).catch(() => undefined);
  };

  return {
    pool: targetPool,
    artifactStore: targetStore,
    targetId: dbName,
    migrationsDir: params.migrationsDir ?? DEFAULT_DR_MIGRATIONS_DIR,
    cleanup,
  };
}

function assertSafePgIdentifier(name: string, label: string): string {
  if (!SAFE_PG_IDENTIFIER_REGEX.test(name)) {
    throw new OpcError('VALIDATION_ERROR', `Unsafe PostgreSQL identifier in ${label}: ${name}`);
  }
  return name;
}

/**
 * Discovers all `opc.*` base tables in deterministic FK-topological order and dumps all rows
 * belonging to `targetCompanyId` losslessly via `to_jsonb` (excluding `GENERATED ALWAYS` columns).
 */
async function captureTenantTableDumpInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<readonly BackupManifestTableDumpEntry[]> {
  const tablesRes = await client.query<{ readonly table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'opc' AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC`,
  );
  const allTables = tablesRes.rows.map((r) => assertSafePgIdentifier(r.table_name, 'table_name'));
  const tableSet = new Set(allTables);

  const colsRes = await client.query<{
    readonly table_name: string;
    readonly column_name: string;
    readonly is_generated: string;
  }>(
    `SELECT table_name, column_name, is_generated
     FROM information_schema.columns
     WHERE table_schema = 'opc'
     ORDER BY table_name ASC, ordinal_position ASC`,
  );
  const nonGeneratedColsByTable = new Map<string, string[]>();
  const hasCompanyIdCol = new Set<string>();
  for (const row of colsRes.rows) {
    if (!tableSet.has(row.table_name)) {
      continue;
    }
    const col = assertSafePgIdentifier(row.column_name, 'column_name');
    if (col === 'company_id') {
      hasCompanyIdCol.add(row.table_name);
    }
    if (row.is_generated === 'NEVER') {
      let list = nonGeneratedColsByTable.get(row.table_name);
      if (list === undefined) {
        list = [];
        nonGeneratedColsByTable.set(row.table_name, list);
      }
      list.push(col);
    }
  }

  // Build FK dependency graph across schema `opc` for deterministic topological ordering.
  const fkRes = await client.query<{
    readonly child_table: string;
    readonly parent_table: string;
  }>(
    `SELECT DISTINCT child_rel.relname AS child_table, parent_rel.relname AS parent_table
     FROM pg_constraint con
     JOIN pg_class child_rel ON child_rel.oid = con.conrelid
     JOIN pg_namespace child_ns ON child_ns.oid = child_rel.relnamespace
     JOIN pg_class parent_rel ON parent_rel.oid = con.confrelid
     JOIN pg_namespace parent_ns ON parent_ns.oid = parent_rel.relnamespace
     WHERE con.contype = 'f'
       AND child_ns.nspname = 'opc'
       AND parent_ns.nspname = 'opc'`,
  );

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();
  for (const t of allTables) {
    inDegree.set(t, 0);
    dependents.set(t, new Set());
  }
  for (const fk of fkRes.rows) {
    if (
      fk.child_table === fk.parent_table ||
      !tableSet.has(fk.child_table) ||
      !tableSet.has(fk.parent_table)
    ) {
      continue;
    }
    const deps = dependents.get(fk.parent_table)!;
    if (!deps.has(fk.child_table)) {
      deps.add(fk.child_table);
      inDegree.set(fk.child_table, (inDegree.get(fk.child_table) ?? 0) + 1);
    }
  }

  const orderedTables: string[] = [];
  const remaining = new Set(allTables);
  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((t) => (inDegree.get(t) ?? 0) === 0)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const nextBatch =
      ready.length > 0
        ? [ready[0]!]
        : [[...remaining].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0]!];
    for (const current of nextBatch) {
      remaining.delete(current);
      orderedTables.push(current);
      for (const dep of dependents.get(current) ?? []) {
        if (remaining.has(dep)) {
          inDegree.set(dep, Math.max(0, (inDegree.get(dep) ?? 1) - 1));
        }
      }
    }
  }

  const entries: BackupManifestTableDumpEntry[] = [];
  for (const tableName of orderedTables) {
    const cols = nonGeneratedColsByTable.get(tableName) ?? [];
    if (cols.length === 0) {
      continue;
    }
    let whereSql: string;
    if (tableName === 'company') {
      whereSql = 'WHERE id = $1';
    } else if (hasCompanyIdCol.has(tableName)) {
      whereSql = 'WHERE company_id = $1';
    } else {
      continue;
    }
    const dumpRes = await client.query<{
      readonly rows_json: string;
      readonly row_count: string;
    }>(
      `SELECT COALESCE(jsonb_agg(to_jsonb(sub))::text, '[]') AS rows_json,
              COUNT(*)::text AS row_count
       FROM (
         SELECT * FROM opc."${tableName}" ${whereSql} ORDER BY 1
       ) sub`,
      [targetCompanyId],
    );
    const rowCount = Number.parseInt(dumpRes.rows[0]?.row_count ?? '0', 10);
    if (rowCount === 0) {
      continue;
    }
    const rowsJson = dumpRes.rows[0]!.rows_json;
    entries.push({
      tableName,
      columns: cols,
      rowCount,
      sha256: sha256Hex(rowsJson),
      rowsJson,
    });
  }
  return entries;
}

interface PostBackupRevocationReplayBundle {
  readonly revocationsJson: string;
  readonly revocationIds: readonly string[];
  readonly revisionsJson: string;
  readonly revisionColumns: readonly string[];
  readonly invalidatedHeads: readonly {
    readonly memoryId: string;
    readonly currentVersion: number;
    readonly latestStatus: string;
    readonly revocationEpoch: number;
    readonly stale: boolean;
  }[];
  readonly quarantinedCapabilityIds: readonly string[];
}

async function capturePostBackupRevocationsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  snapshotRevocationIds: readonly string[],
): Promise<PostBackupRevocationReplayBundle> {
  const revRes = await client.query<{
    readonly rows_json: string;
    readonly ids: readonly string[] | null;
  }>(
    `SELECT COALESCE(jsonb_agg(to_jsonb(sub))::text, '[]') AS rows_json,
            ARRAY_AGG(sub.id) AS ids
     FROM (
       SELECT *
       FROM opc.memory_revocation
       WHERE company_id = $1
         AND NOT (id = ANY($2::uuid[]))
       ORDER BY revocation_epoch ASC, id ASC
     ) sub`,
    [targetCompanyId, snapshotRevocationIds],
  );
  const revocationIds = (revRes.rows[0]?.ids ?? []).filter((id): id is string => typeof id === 'string');
  const revocationsJson = revRes.rows[0]?.rows_json ?? '[]';

  if (revocationIds.length === 0) {
    return {
      revocationsJson: '[]',
      revocationIds: [],
      revisionsJson: '[]',
      revisionColumns: [],
      invalidatedHeads: [],
      quarantinedCapabilityIds: [],
    };
  }

  const headRes = await client.query<{
    readonly memory_id: string;
    readonly current_version: string | number;
    readonly latest_status: string;
    readonly revocation_epoch: string | number;
    readonly stale: boolean;
  }>(
    `SELECT memory_id, current_version, latest_status, revocation_epoch, stale
     FROM opc.memory_head
     WHERE company_id = $1
       AND (revocation_epoch > 0 OR stale = true OR latest_status IN ('INVALIDATED', 'DELETED'))
     ORDER BY memory_id ASC`,
    [targetCompanyId],
  );
  const invalidatedHeads = headRes.rows.map((h) => ({
    memoryId: h.memory_id,
    currentVersion: parseSafeIntColumn(h.current_version, 'memory_head.current_version'),
    latestStatus: h.latest_status,
    revocationEpoch: parseSafeIntColumn(h.revocation_epoch, 'memory_head.revocation_epoch'),
    stale: h.stale,
  }));

  const affectedMemoryIds = invalidatedHeads.map((h) => h.memoryId);
  let revisionsJson = '[]';
  let revisionColumns: string[] = [];
  if (affectedMemoryIds.length > 0) {
    const revColRes = await client.query<{ readonly column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'opc'
         AND table_name = 'memory_revision'
         AND is_generated = 'NEVER'
       ORDER BY ordinal_position ASC`,
    );
    revisionColumns = revColRes.rows.map((r) => assertSafePgIdentifier(r.column_name, 'memory_revision.col'));
    const memRevRes = await client.query<{ readonly rows_json: string }>(
      `SELECT COALESCE(jsonb_agg(to_jsonb(sub))::text, '[]') AS rows_json
       FROM (
         SELECT *
         FROM opc.memory_revision
         WHERE company_id = $1
           AND memory_id = ANY($2::uuid[])
         ORDER BY memory_id ASC, version ASC
       ) sub`,
      [targetCompanyId, affectedMemoryIds],
    );
    revisionsJson = memRevRes.rows[0]?.rows_json ?? '[]';
  }

  const capHeadRes = await client.query<{ readonly capability_id: string }>(
    `SELECT capability_id
     FROM opc.capability_head
     WHERE company_id = $1 AND quarantined = true
     ORDER BY capability_id ASC`,
    [targetCompanyId],
  );

  return {
    revocationsJson,
    revocationIds,
    revisionsJson,
    revisionColumns,
    invalidatedHeads,
    quarantinedCapabilityIds: capHeadRes.rows.map((r) => r.capability_id),
  };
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
  if (input.observedCalls !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'observedCalls cannot be supplied by caller; authoritative trace is loaded from PostgreSQL',
    );
  }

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
  const preflightMemoryIds = [
    ...new Set<MemoryId>([
      ...explicitMemoryIds,
      ...expectedTraceRefs.memoryIds,
    ]),
  ].sort();
  const preflightSourceRefs = [
    ...new Set<string>([
      ...explicitSourceRefs,
      ...expectedTraceRefs.sourceRefs,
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
    observedCallsCount: null,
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
        deniedAuditTarget: {
          targetType: 'replay_debug',
          targetId: input.companyId,
          metadata: {
            mode: requestedMode,
            referencedMemoryIds: preflightMemoryIds,
            referencedSourceRefs: preflightSourceRefs,
          },
        },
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

          // Strict trace sequence verification (DBG-T01, DBG-T02):
          // NEVER self-compare observedCalls against itself, and NEVER accept caller-spoofed observedCalls.
          const observedCalls = dbObservedCalls;
          let traceDiverged = false;
          let traceDivergenceIndex: number | null = null;
          let traceDivergenceReason: string | null = null;
          let traceVerifiedCount = 0;
          let traceVerificationCode: ReplayTraceVerificationView['code'] = 'NOT_APPLICABLE';

          if (input.expectedFixtureCalls !== undefined) {
            const traceVerification = verifyReplayTraceSequence(
              input.expectedFixtureCalls,
              observedCalls,
            );
            traceDiverged = traceVerification.diverged;
            traceDivergenceIndex = traceVerification.valid
              ? null
              : traceVerification.divergenceIndex;
            traceDivergenceReason = traceVerification.valid ? null : traceVerification.reason;
            traceVerifiedCount = traceVerification.valid ? traceVerification.verifiedCount : 0;
            traceVerificationCode = traceVerification.valid ? 'MATCHED' : 'DIVERGED';
          } else if (safeMode === 'OFFLINE_REPLAY') {
            traceDiverged = true;
            traceDivergenceIndex = 0;
            traceDivergenceReason =
              'MISSING_FIXTURE: expectedFixtureCalls is required for deterministic offline replay';
            traceVerificationCode = 'MISSING_FIXTURE';
            allowed = false;
            blockingReasons = [...blockingReasons, 'MISSING_FIXTURE'];
          }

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
            !traceDiverged &&
            envelopeConservationOk &&
            commercialFactDigestsOk;

          const result: RunOfflineReplayDebugResult = {
            companyId: tx.companyId,
            mode: safeMode,
            valid,
            diverged: traceDiverged,
            divergenceIndex: traceDivergenceIndex,
            divergenceReason: traceDivergenceReason,
            traceVerification: {
              matched: !traceDiverged && traceVerificationCode !== 'MISSING_FIXTURE',
              code: traceVerificationCode,
              divergenceIndex: traceDivergenceIndex,
              reason: traceDivergenceReason,
              verifiedCount: traceVerifiedCount,
            },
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
            verifiedCount: traceVerifiedCount,
            observedCalls,
            fromIso: fromParsed?.iso ?? null,
            eventCutoffIso: cutoffParsed?.iso ?? null,
            revokedOrUnauthorizedRefs,
          };

          return {
            result,
            targetType: 'replay_debug',
            targetId: tx.companyId,
            auditSummary: `Executed offline replay (${safeMode}): valid=${String(valid)}, diverged=${String(traceDiverged)}, receipts=${receiptRes.rows.length}`,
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

async function tableExistsInClient(client: PoolClient, qualifiedName: string): Promise<boolean> {
  const res = await client.query<{ readonly reg: string | null }>(
    'SELECT to_regclass($1) AS reg',
    [qualifiedName],
  );
  const reg = res.rows[0]?.reg;
  return reg !== null && reg !== undefined;
}

async function restoreManifestMediaBlobs(params: {
  readonly companyId: CompanyId;
  readonly mediaAttachments: readonly BackupManifestMediaEntry[] | undefined;
  readonly restoredInlineRefs: ReadonlyMap<string, string>;
  readonly sourceArtifactStore: LocalArtifactStore;
  readonly targetArtifactStore: LocalArtifactStore;
  readonly errors: string[];
}): Promise<void> {
  const {
    companyId: targetCompanyId,
    mediaAttachments,
    restoredInlineRefs,
    sourceArtifactStore,
    targetArtifactStore,
    errors,
  } = params;
  if (!Array.isArray(mediaAttachments) || mediaAttachments.length === 0) {
    return;
  }

  const restoredSidecarRefs = new Set<string>();
  for (const media of mediaAttachments) {
    const inlineHash = restoredInlineRefs.get(media.storageRef);
    if (inlineHash !== undefined) {
      if (inlineHash !== media.contentHash) {
        errors.push(`restore_media_hash_mismatch(${media.mediaAttachmentId})`);
        continue;
      }
      try {
        await targetArtifactStore.resolveVerifiedPath(media.storageRef, media.contentHash);
      } catch (error) {
        errors.push(
          error instanceof Error
            ? `restore_media(${media.mediaAttachmentId}):${error.message}`
            : `restore_media(${media.mediaAttachmentId}):verification_failed`,
        );
      }
      continue;
    }

    if (media.sidecar === true) {
      if (restoredSidecarRefs.has(media.storageRef)) {
        continue;
      }
      try {
        const verifiedSrc = await sourceArtifactStore.resolveVerifiedPath(
          media.storageRef,
          media.contentHash,
        );
        const stored = await targetArtifactStore.writeStream({
          companyId: targetCompanyId,
          logicalId: `restored-media/${media.contentHash}`,
          stream: createReadStream(verifiedSrc.path),
          maxBytes: Math.max(1, verifiedSrc.byteLength),
        });
        if (stored.contentHash !== media.contentHash || stored.storageRef !== media.storageRef) {
          errors.push(
            `restore_media_sidecar_ref_mismatch(${media.mediaAttachmentId}:${stored.storageRef}!=${media.storageRef})`,
          );
          continue;
        }
        await targetArtifactStore.resolveVerifiedPath(media.storageRef, media.contentHash);
        restoredSidecarRefs.add(media.storageRef);
      } catch (error) {
        errors.push(
          error instanceof Error
            ? `restore_media_sidecar(${media.mediaAttachmentId}):${error.message}`
            : `restore_media_sidecar(${media.mediaAttachmentId}):verification_failed`,
        );
      }
      continue;
    }

    errors.push(`restore_media_blob_missing(${media.mediaAttachmentId})`);
  }
}

async function verifyRestoredMediaAttachmentsInTx(
  targetClient: PoolClient,
  targetCompanyId: CompanyId,
  targetArtifactStore: LocalArtifactStore,
  errors: string[],
): Promise<void> {
  if (!(await tableExistsInClient(targetClient, 'opc.media_attachment'))) {
    return;
  }
  const targetMediaRes = await targetClient.query<{
    readonly id: string;
    readonly storage_ref: string;
    readonly content_hash: string;
    readonly byte_length: string | number;
  }>(
    `SELECT id, storage_ref, content_hash, byte_length
     FROM opc.media_attachment
     WHERE company_id = $1
     ORDER BY created_at ASC, id ASC`,
    [targetCompanyId],
  );
  for (const media of targetMediaRes.rows) {
    try {
      const verified = await targetArtifactStore.resolveVerifiedPath(
        media.storage_ref,
        media.content_hash,
      );
      const declaredBytes = parseBigIntColumn(media.byte_length, 'media_attachment.byte_length');
      if (BigInt(verified.byteLength) !== declaredBytes) {
        errors.push(
          `restored_media(${media.id}):byte_length_mismatch(${verified.byteLength}!=${declaredBytes.toString()})`,
        );
      }
    } catch (error) {
      errors.push(
        error instanceof Error
          ? `restored_media(${media.id}):${error.message}`
          : `restored_media(${media.id}):verification_failed`,
      );
    }
  }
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
    isolationLevel: 'REPEATABLE READ',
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

      const hasMediaTable = await tableExistsInClient(tx.client, 'opc.media_attachment');
      const mediaRows: readonly RawMediaAttachmentRow[] = hasMediaTable
        ? (
            await tx.client.query<RawMediaAttachmentRow>(
              `SELECT id, thread_id, task_id, direction, safe_filename, media_kind, mime_type,
                      byte_length, content_hash, storage_ref, created_at
               FROM opc.media_attachment
               WHERE company_id = $1
               ORDER BY created_at ASC, id ASC`,
              [tx.companyId],
            )
          ).rows
        : [];
      const mediaStorageRefs = new Set<string>(mediaRows.map((m) => m.storage_ref));

      // Fail closed if ANY registered artifact or media blob is missing or tampered on disk!
      const artifactEntries: BackupManifestArtifactEntry[] = [];
      const artifactBlobs: BackupManifestArtifactBlob[] = [];
      const seenBlobStorageRefs = new Set<string>();
      const inlineBlobStorageRefs = new Set<string>();
      let totalInlineBlobBytes = 0;

      for (const art of artifactRes.rows) {
        artifactEntries.push({
          artifactVersionId: art.id,
          taskId: art.task_id,
          logicalId: art.logical_id,
          version: parseSafeIntColumn(art.version, 'artifact_version.version'),
          contentHash: art.content_hash,
          storageRef: art.storage_ref,
          byteLength: parseBigIntColumn(art.byte_length, 'artifact_version.byte_length').toString(),
        });

        if (mediaStorageRefs.has(art.storage_ref)) {
          // Verify streaming without loading large shared media blobs into RAM; inline decision
          // happens under the shared media inline budget below.
          await artifactStore.resolveVerifiedPath(art.storage_ref, art.content_hash);
          continue;
        }

        const verifiedBytes = await artifactStore.readVerified(art.storage_ref, art.content_hash);
        if (!seenBlobStorageRefs.has(art.storage_ref)) {
          seenBlobStorageRefs.add(art.storage_ref);
          inlineBlobStorageRefs.add(art.storage_ref);
          totalInlineBlobBytes += verifiedBytes.byteLength;
          artifactBlobs.push({
            storageRef: art.storage_ref,
            contentHash: art.content_hash,
            byteLength: verifiedBytes.byteLength,
            contentBase64: Buffer.from(verifiedBytes).toString('base64'),
          });
        }
      }

      const mediaEntries: BackupManifestMediaEntry[] = [];
      for (const media of mediaRows) {
        const verified = await artifactStore.resolveVerifiedPath(
          media.storage_ref,
          media.content_hash,
        );
        const declaredBytes = parseBigIntColumn(media.byte_length, 'media_attachment.byte_length');
        if (BigInt(verified.byteLength) !== declaredBytes) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Media attachment ${media.id} byte length mismatch on disk (${verified.byteLength} != ${declaredBytes.toString()})`,
            {
              mediaAttachmentId: media.id,
              storageRef: media.storage_ref,
              expectedByteLength: declaredBytes.toString(),
              actualByteLength: verified.byteLength,
            },
          );
        }

        let isSidecar = false;
        if (inlineBlobStorageRefs.has(media.storage_ref)) {
          isSidecar = false;
        } else if (seenBlobStorageRefs.has(media.storage_ref)) {
          isSidecar = true;
        } else {
          seenBlobStorageRefs.add(media.storage_ref);
          if (
            verified.byteLength <= MAX_INLINE_MEDIA_BLOB_BYTES &&
            totalInlineBlobBytes + verified.byteLength <= MAX_TOTAL_INLINE_BLOB_BYTES
          ) {
            const rawBytes = await readFile(verified.path);
            artifactBlobs.push({
              storageRef: media.storage_ref,
              contentHash: media.content_hash,
              byteLength: rawBytes.byteLength,
              contentBase64: rawBytes.toString('base64'),
            });
            inlineBlobStorageRefs.add(media.storage_ref);
            totalInlineBlobBytes += rawBytes.byteLength;
            isSidecar = false;
          } else {
            isSidecar = true;
          }
        }

        mediaEntries.push({
          mediaAttachmentId: media.id,
          threadId: media.thread_id,
          taskId: media.task_id,
          direction: media.direction,
          safeFilename: media.safe_filename,
          mediaKind: media.media_kind,
          mimeType: media.mime_type,
          contentHash: media.content_hash,
          storageRef: media.storage_ref,
          byteLength: declaredBytes.toString(),
          sidecar: isSidecar,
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

      // Capture dependency-closed topological tenant table dump under company_guard FOR UPDATE.
      const tableDump = await captureTenantTableDumpInTx(tx.client, tx.companyId);

      const manifestDoc: BackupManifestDocument = {
        schemaVersion: 2,
        snapshotId: assignedSnapshotId,
        companyId: tx.companyId,
        stopEpochAtBackup: tx.guard.stopEpoch,
        recoveryEpochAtBackup: tx.guard.recoveryEpoch,
        createdAtIso: tx.nowIso,
        createdByPrincipalId: tx.actor.principalId,
        artifactVersions: artifactEntries,
        ...(mediaEntries.length > 0 ? { mediaAttachments: mediaEntries } : {}),
        artifactBlobs,
        tableDump,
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

      const allDependencyStorageRefs = [
        ...new Set([
          ...artifactEntries.map((e) => e.storageRef),
          ...mediaEntries.map((m) => m.storageRef),
        ]),
      ];

      const persistedFeedCuts = {
        ...liveCuts,
        artifactDependencies: {
          artifactVersionIds: artifactEntries.map((e) => e.artifactVersionId),
          storageRefs: allDependencyStorageRefs,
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

async function invalidateRevokedMemoryHeadsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  nowIso: string,
): Promise<number> {
  const toInvalidate = await client.query<{
    readonly memory_id: string;
    readonly current_version: string | number;
  }>(
    `SELECT mh.memory_id, mh.current_version
     FROM opc.memory_head mh
     WHERE mh.company_id = $1
       AND mh.latest_status = 'PROMOTED'
       AND EXISTS (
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
     ORDER BY mh.memory_id ASC
     FOR UPDATE`,
    [targetCompanyId],
  );
  for (const row of toInvalidate.rows) {
    const curVer = parseSafeIntColumn(row.current_version, 'memory_head.current_version');
    const nextVer = curVer + 1;
    await client.query(
      `INSERT INTO opc.memory_revision (
         company_id, id, memory_id, version, previous_version, kind, epistemic_type,
         status, title, content_text, content_ref, content_hash, source_ref, rights_ref,
         proposer_principal_id, evidence_refs_json, valid_from, valid_until, recorded_at,
         verification_id, verified_version, embedding, embedding_index_version, search_tsv
       )
       SELECT
         company_id, $4::uuid, memory_id, $5::bigint, version, kind, epistemic_type,
         'INVALIDATED', title, content_text, content_ref, content_hash, source_ref, rights_ref,
         proposer_principal_id, evidence_refs_json, valid_from, valid_until, $6::timestamptz,
         NULL, NULL, embedding, embedding_index_version, search_tsv
       FROM opc.memory_revision
       WHERE company_id = $1 AND memory_id = $2 AND version = $3`,
      [targetCompanyId, row.memory_id, curVer, randomUUID(), nextVer, nowIso],
    );
    await client.query(
      `UPDATE opc.memory_head
       SET current_version = $3::bigint,
           latest_status = 'INVALIDATED',
           stale = true,
           revocation_epoch = GREATEST(revocation_epoch, 1),
           head_cas_version = head_cas_version + 1,
           updated_at = $4::timestamptz
       WHERE company_id = $1 AND memory_id = $2`,
      [targetCompanyId, row.memory_id, nextVer, nowIso],
    );
  }
  return toInvalidate.rows.length;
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
 * Executes an independent 4-step crash-safe `recovery_epoch` Disaster Recovery Backup-Restore Drill
 * (`ReconcileFact`, `human | service` ONLY, safely executable while company is stopped):
 * 1. **Fence Source Site**: validates `externalAnchorEpoch >= max(guard.recoveryEpoch, backup.recoveryEpochAtBackup, persistedAnchorEpoch)`,
 *    stops source site (`stopped = true`, `stop_epoch + 1`, `requires_dr_rearm = true`), fences ALL active/unrevoked `opc.lease` rows
 *    and active `agent` `opc.api_token` rows, and captures post-backup `opc.memory_revocation` tombstones.
 * 2. **Write-Ahead External Anchor Advance**: durably advances `drDeps.epochAnchor` (`write temp -> fsync -> rename`)
 *    BEFORE touching the target database so crash-retry is monotonic and split-brain-safe.
 * 3. **Independent Target Database & Artifact Store Restore**: verifies target PG16 DB & `LocalArtifactStore` are genuinely
 *    independent and empty, runs migrations `0000`–`0008`, restores all topological tenant rows & SHA-256-verified artifact blobs,
 *    replays post-backup `opc.memory_revocation` tombstones under live triggers/FKs (`DBG-T11`), recomputes all 6 feeds directly on
 *    the restored target DB, updates target `company_guard`, and records immutable `opc.recovery_drill` on the restored target DB.
 * 4. **Source Finalization**: persists matching immutable `opc.recovery_drill` (`stop_epoch_at_drill`, `restore_verified`,
 *    `restored_target_digest`), marks source `fenced_source_permanently = true` on persistent failover `REARM_CANDIDATE`,
 *    and fails closed (`restoreVerified = false`, `objectsVerified = false`, `verdict = 'KEEP_STOPPED'`) if `epochAnchor`
 *    or an independent `restoreTarget`/`createRestoreTarget` is missing or invalid.
 */
export async function executeDisasterRecoveryDrill(
  bus: CommandBus,
  artifactStore: LocalArtifactStore,
  input: ExecuteDisasterRecoveryDrillInput,
  drDeps?: DisasterRecoveryRuntimeDeps,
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
          throw new OpcError(
            'VALIDATION_ERROR',
            `reconciledFeedCuts.${feed}.reconciled must be a boolean`,
          );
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
  const finalRequestHash = computeCommandDigest({
    operation: 'ReconcileFact',
    companyId: companyId(input.companyId),
    principalId: principalId(input.actorPrincipalId),
    payload: busPayload,
  });

  // Read out-of-band external recovery_epoch anchor BEFORE opening Phase 1 DB transaction.
  const persistedAnchorEpoch =
    drDeps?.epochAnchor !== undefined
      ? await drDeps.epochAnchor.readAnchorEpoch(input.companyId)
      : null;

  interface Phase1FenceState {
    readonly drillId: RecoveryDrillId;
    readonly alreadyCompletedView?: RecoveryDrillView;
    readonly backupRow?: RawBackupSnapshotRow;
    readonly backupCreatedIso?: string;
    readonly priorRecoveryEpoch?: number;
    readonly backupRecoveryEpoch?: number;
    readonly minRequiredAnchorEpoch?: number;
    readonly targetNewRecoveryEpoch?: number;
    readonly stopEpochAfterDrill?: number;
    readonly revokedLeaseCount?: number;
    readonly revokedAgentTokenCount?: number;
    readonly sourceDbIdentity?: {
      readonly db: string;
      readonly addr: string | null;
      readonly port: number | null;
    };
    readonly parsedManifest?: BackupManifestDocument | null;
    readonly sourceObjectErrors?: readonly string[];
    readonly sourceVerifiedArtifactCount?: number;
    readonly sourceMissingRevocationTombstoneIds?: readonly string[];
    readonly sourceResurrectedMemoryCount?: number;
    readonly postBackupRevocations?: PostBackupRevocationReplayBundle;
    readonly backupFeedCuts?: Readonly<Record<DrReconciliationFeed, DrFeedCut>>;
    readonly liveCutResult?: Awaited<ReturnType<typeof computeDrFeedCutsInTx>>;
    readonly rpoMs?: number;
    readonly nowIso?: string;
  }

  const onDrillDeniedError = (error: unknown): DeniedAuditEntry | null => {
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
  };

  // ==========================================================================
  // STEP 1: Fence Source Site & Snapshot Post-Backup Revocations (Source TX)
  // ==========================================================================
  const phase1Res = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<Phase1FenceState>({
        command: 'ReconcileFact',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:phase1_fence`,
        payload: {
          ...busPayload,
          phase: 'phase1_fence',
        },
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
              producerPrincipalId: EXTERNAL_DR_PRODUCER_SENTINEL,
            },
          };
        },
        handler: async (tx) => {
          // Short-circuit if the final Step 4 receipt already succeeded under input.idempotencyKey.
          const existingFinalRes = await tx.client.query<{
            readonly request_hash: string;
            readonly status: string;
            readonly result_json: unknown;
          }>(
            `SELECT request_hash, status, result_json
             FROM opc.command_receipt
             WHERE company_id = $1
               AND operation = 'ReconcileFact'
               AND idempotency_key = $2`,
            [tx.companyId, input.idempotencyKey],
          );
          const existingFinal = existingFinalRes.rows[0];
          if (existingFinal !== undefined) {
            if (existingFinal.request_hash !== finalRequestHash) {
              throw new OpcError(
                'IDEMPOTENCY_CONFLICT',
                'Idempotency key already used with different DR drill payload',
              );
            }
            if (existingFinal.status === 'SUCCEEDED' && isPlainRecord(existingFinal.result_json)) {
              const cachedView = existingFinal.result_json as unknown as RecoveryDrillView;
              return {
                result: {
                  drillId: cachedView.drillId,
                  alreadyCompletedView: cachedView,
                },
                receiptResult: {
                  drillId: cachedView.drillId,
                  alreadyCompletedView: cachedView,
                },
                targetType: 'recovery_drill',
                targetId: cachedView.drillId,
                auditSummary: `Idempotent replay of completed DR drill ${cachedView.drillId}`,
              };
            }
          }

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
          const minRequiredAnchorEpoch = Math.max(
            priorRecoveryEpoch,
            backupRecoveryEpoch,
            persistedAnchorEpoch ?? 0,
          );

          if (externalAnchorEpoch < minRequiredAnchorEpoch) {
            const denyReason = `Stale externalAnchorEpoch (${externalAnchorEpoch}) cannot roll back below max(priorRecoveryEpoch=${priorRecoveryEpoch}, backupRecoveryEpoch=${backupRecoveryEpoch}, persistedAnchorEpoch=${persistedAnchorEpoch ?? 0})`;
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
                persistedAnchorEpoch,
                externalAnchorEpoch,
              },
            });
            throw new OpcError('CONFLICT_CAS', denyReason, {
              priorRecoveryEpoch,
              backupRecoveryEpoch,
              persistedAnchorEpoch,
              externalAnchorEpoch,
            });
          }

          const targetNewRecoveryEpoch =
            Math.max(
              priorRecoveryEpoch,
              backupRecoveryEpoch,
              externalAnchorEpoch,
              persistedAnchorEpoch ?? 0,
            ) + 1;

          // Fence source site: stop company, bump stop_epoch, mark requires_dr_rearm = true.
          // Note: source recovery_epoch is committed in Step 4 AFTER Step 2 external anchor advance.
          const fencedGuardRes = await tx.client.query<{ readonly stop_epoch: string | number }>(
            `UPDATE opc.company_guard
             SET stopped = true,
                 stop_epoch = stop_epoch + 1,
                 requires_dr_rearm = true,
                 dr_required_recovery_epoch = $2,
                 updated_at = clock_timestamp()
             WHERE company_id = $1
             RETURNING stop_epoch`,
            [tx.companyId, targetNewRecoveryEpoch],
          );
          const stopEpochAfterDrill = parseSafeIntColumn(
            fencedGuardRes.rows[0]!.stop_epoch,
            'company_guard.stop_epoch',
          );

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

          const dbIdRes = await tx.client.query<{
            readonly db: string;
            readonly addr: string | null;
            readonly port: number | null;
          }>(
            `SELECT current_database() AS db,
                    inet_server_addr()::text AS addr,
                    inet_server_port() AS port`,
          );
          const sourceDbIdentity = dbIdRes.rows[0]!;

          const backupFeedCuts = extractFeedCutsFromSnapshotJson(backupRow.feed_cuts_json);
          const expectedBackupArtifactCount = parseSafeIntColumn(
            backupRow.artifact_count,
            'backup_snapshot.artifact_count',
          );

          // Verify source backup manifest & source object store parity.
          const sourceObjectErrors: string[] = [];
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
                sourceObjectErrors.push(
                  `manifest_recovery_epoch_mismatch(${String(rawParsed['recoveryEpochAtBackup'])}!=${backupRecoveryEpoch})`,
                );
              }
              if (
                !isPlainRecord(rawParsed['feedCuts']) ||
                sha256Canonical(rawParsed['feedCuts']) !== sha256Canonical(backupFeedCuts)
              ) {
                sourceObjectErrors.push('manifest_feed_cuts_mismatch');
              }
              if (
                !Array.isArray(rawParsed['artifactVersions']) ||
                rawParsed['artifactVersions'].length !== expectedBackupArtifactCount
              ) {
                sourceObjectErrors.push(
                  `manifest_artifact_count_mismatch(${Array.isArray(rawParsed['artifactVersions']) ? rawParsed['artifactVersions'].length : 'invalid'}!=${expectedBackupArtifactCount})`,
                );
              }
            } else {
              sourceObjectErrors.push('manifest_identity_mismatch');
            }
          } catch (error) {
            sourceObjectErrors.push(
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
          let sourceVerifiedArtifactCount = 0;
          const liveArtifactById = new Map<string, RawArtifactVersionRow>();
          for (const art of liveArtifactsRes.rows) {
            liveArtifactById.set(art.id, art);
            try {
              await artifactStore.resolveVerifiedPath(art.storage_ref, art.content_hash);
              sourceVerifiedArtifactCount += 1;
            } catch (error) {
              sourceObjectErrors.push(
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
                sourceObjectErrors.push(
                  `manifest_artifact_missing_in_db(${mArt.artifactVersionId})`,
                );
                try {
                  await artifactStore.resolveVerifiedPath(mArt.storageRef, mArt.contentHash);
                } catch (error) {
                  sourceObjectErrors.push(
                    error instanceof Error
                      ? `manifest_artifact(${mArt.artifactVersionId}):${error.message}`
                      : `manifest_artifact(${mArt.artifactVersionId}):verification_failed`,
                  );
                }
              } else if (
                dbArt.content_hash !== mArt.contentHash ||
                dbArt.storage_ref !== mArt.storageRef
              ) {
                sourceObjectErrors.push(
                  `manifest_artifact_metadata_mismatch(${mArt.artifactVersionId})`,
                );
              }
            }
          }

          const liveMediaById = new Map<string, RawMediaAttachmentRow>();
          if (await tableExistsInClient(tx.client, 'opc.media_attachment')) {
            const liveMediaRes = await tx.client.query<RawMediaAttachmentRow>(
              `SELECT id, thread_id, task_id, direction, safe_filename, media_kind, mime_type,
                      byte_length, content_hash, storage_ref, created_at
               FROM opc.media_attachment
               WHERE company_id = $1
               ORDER BY created_at ASC, id ASC`,
              [tx.companyId],
            );
            for (const media of liveMediaRes.rows) {
              liveMediaById.set(media.id, media);
              try {
                await artifactStore.resolveVerifiedPath(media.storage_ref, media.content_hash);
              } catch (error) {
                sourceObjectErrors.push(
                  error instanceof Error
                    ? `media(${media.id}):${error.message}`
                    : `media(${media.id}):verification_failed`,
                );
              }
            }
          }
          if (parsedManifest !== null && Array.isArray(parsedManifest.mediaAttachments)) {
            for (const mMedia of parsedManifest.mediaAttachments) {
              const dbMedia = liveMediaById.get(mMedia.mediaAttachmentId);
              if (dbMedia === undefined) {
                sourceObjectErrors.push(
                  `manifest_media_missing_in_db(${mMedia.mediaAttachmentId})`,
                );
                try {
                  await artifactStore.resolveVerifiedPath(mMedia.storageRef, mMedia.contentHash);
                } catch (error) {
                  sourceObjectErrors.push(
                    error instanceof Error
                      ? `manifest_media(${mMedia.mediaAttachmentId}):${error.message}`
                      : `manifest_media(${mMedia.mediaAttachmentId}):verification_failed`,
                  );
                }
              } else if (
                dbMedia.content_hash !== mMedia.contentHash ||
                dbMedia.storage_ref !== mMedia.storageRef
              ) {
                sourceObjectErrors.push(
                  `manifest_media_metadata_mismatch(${mMedia.mediaAttachmentId})`,
                );
              }
            }
          }

          // Check source revocations & capture post-backup memory revocations for target replay.
          const liveRevRes = await tx.client.query<RawMemoryRevocationRow>(
            `SELECT id, target_ref, memory_id, source_ref, revocation_epoch,
                    impact_complete, impacted_count, impacted_refs_json, created_at
             FROM opc.memory_revocation
             WHERE company_id = $1`,
            [tx.companyId],
          );
          const liveRevIds = new Set(liveRevRes.rows.map((r) => r.id));
          const sourceMissingRevocationTombstoneIds: string[] = [];
          const snapshotRevocationIds: string[] = [];
          if (parsedManifest !== null && Array.isArray(parsedManifest.memoryRevocations)) {
            for (const mRev of parsedManifest.memoryRevocations) {
              snapshotRevocationIds.push(mRev.revocationId);
              if (!liveRevIds.has(mRev.revocationId)) {
                sourceMissingRevocationTombstoneIds.push(mRev.revocationId);
              }
            }
          }

          const postBackupRevocations = await capturePostBackupRevocationsInTx(
            tx.client,
            tx.companyId,
            snapshotRevocationIds,
          );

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

          return {
            result: {
              drillId: assignedDrillId,
              backupRow,
              backupCreatedIso: backupCreated.iso,
              priorRecoveryEpoch,
              backupRecoveryEpoch,
              minRequiredAnchorEpoch,
              targetNewRecoveryEpoch,
              stopEpochAfterDrill,
              revokedLeaseCount,
              revokedAgentTokenCount,
              sourceDbIdentity,
              parsedManifest,
              sourceObjectErrors,
              sourceVerifiedArtifactCount,
              sourceMissingRevocationTombstoneIds,
              sourceResurrectedMemoryCount: resurrectedMemRes.rows.length,
              postBackupRevocations,
              backupFeedCuts,
              liveCutResult,
              rpoMs,
              nowIso: tx.nowIso,
            },
            // Keep persisted receipt compact and tagged with `drillId` so computeDrFeedCutsInTx treats it as a DR drill receipt.
            receiptResult: {
              drillId: assignedDrillId,
              stopEpochAfterDrill,
              targetNewRecoveryEpoch,
            },
            targetType: 'recovery_drill',
            targetId: assignedDrillId,
            auditSummary: `Fenced source site for DR drill ${assignedDrillId} (stopEpoch=${stopEpochAfterDrill}, targetRecoveryEpoch=${targetNewRecoveryEpoch}, revokedLeases=${revokedLeaseCount}, revokedAgentTokens=${revokedAgentTokenCount})`,
          };
        },
      }),
    bus,
    onDrillDeniedError,
  );

  // Handle idempotent replay of a previously completed drill (zero duplicate side effects).
  if (phase1Res.result.alreadyCompletedView !== undefined) {
    return {
      commandId: phase1Res.commandId,
      operation: 'ReconcileFact',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      replayed: true,
      requestHash: finalRequestHash,
      result: phase1Res.result.alreadyCompletedView,
    };
  }
  if (phase1Res.replayed || phase1Res.result.backupRow === undefined) {
    return await executeWithDeniedAudit(
      async () =>
        await bus.execute<RecoveryDrillView>({
          command: 'ReconcileFact',
          companyId: input.companyId,
          actorPrincipalId: input.actorPrincipalId,
          idempotencyKey: input.idempotencyKey,
          payload: busPayload,
          resolveAuthContext: async (tx) => ({
            resource: {
              companyId: tx.companyId,
              producerPrincipalId: EXTERNAL_DR_PRODUCER_SENTINEL,
            },
          }),
          handler: async () => {
            throw new OpcError(
              'CONFLICT_CAS',
              'DR drill Phase 1 fenced source site earlier without completing finalization; retry with a new idempotencyKey and externalAnchorEpoch >= current external anchor',
              { drillId: phase1Res.result.drillId },
            );
          },
        }),
      bus,
      onDrillDeniedError,
    );
  }

  const p1 = phase1Res.result;
  const assignedDrillId = p1.drillId;
  const backupRow: RawBackupSnapshotRow = p1.backupRow!;
  const priorRecoveryEpoch = p1.priorRecoveryEpoch!;
  const backupRecoveryEpoch = p1.backupRecoveryEpoch!;
  const minRequiredAnchorEpoch = p1.minRequiredAnchorEpoch!;
  const stopEpochAfterDrill = p1.stopEpochAfterDrill!;
  const revokedLeaseCount = p1.revokedLeaseCount!;
  const revokedAgentTokenCount = p1.revokedAgentTokenCount!;
  const parsedManifest = p1.parsedManifest ?? null;
  const postBackupRevocations = p1.postBackupRevocations!;
  const backupFeedCuts = p1.backupFeedCuts!;
  const liveCutResult = p1.liveCutResult!;
  const rpoMs = p1.rpoMs!;
  const phase1NowIso = p1.nowIso!;

  const objectVerificationErrors: string[] = [...(p1.sourceObjectErrors ?? [])];
  const missingRevocationTombstoneIds: string[] = [
    ...(p1.sourceMissingRevocationTombstoneIds ?? []),
  ];
  const extraBlockingReasons: string[] = [];

  // ==========================================================================
  // STEP 2: Write-Ahead External Recovery Epoch Anchor Advance
  // ==========================================================================
  let finalRecoveryEpoch = p1.targetNewRecoveryEpoch!;
  let externalAnchorVerified = false;
  if (drDeps?.epochAnchor !== undefined) {
    const advancedEpoch = await drDeps.epochAnchor.advanceAnchorEpoch(
      input.companyId,
      p1.targetNewRecoveryEpoch!,
    );
    finalRecoveryEpoch = Math.max(p1.targetNewRecoveryEpoch!, advancedEpoch);
    externalAnchorVerified = true;
    if (drDeps.onPhaseComplete !== undefined) {
      await drDeps.onPhaseComplete('anchor_advanced');
    }
  } else {
    extraBlockingReasons.push('external_epoch_anchor_unconfigured');
  }

  // ==========================================================================
  // STEP 3: Independent Target DB & Artifact Store Restore + Verification
  // ==========================================================================
  let activeRestoreTarget: DisasterRecoveryRestoreTarget | null = null;
  let ownsRestoreTarget = false;
  const permanentFailover =
    drDeps?.permanentFailover ?? (drDeps?.restoreTarget !== undefined ? true : false);

  let restoreVerified = false;
  let restoredTargetId: string | null = null;
  let restoredTargetDigest: string | null = null;
  let restoredVerifiedArtifactCount = 0;
  let replayedPostBackupRevocationCount = 0;
  let restoredCutResult: Awaited<ReturnType<typeof computeDrFeedCutsInTx>> | null = null;
  let restoredResurrectedMemoryCount = 0;

  // Prepare feed reconciliation & guards; updated after independent target restore.
  const evaluateFinalReadiness = (params: {
    readonly restoreOk: boolean;
    readonly restoredCuts: Awaited<ReturnType<typeof computeDrFeedCutsInTx>> | null;
    readonly replayedRevCount: number;
    readonly targetResurrectedCount: number;
    readonly anchorVerified: boolean;
  }): {
    readonly guards: RecoveryGuards;
    readonly feedReconciliation: Record<DrReconciliationFeed, DrFeedReconciliationDetail>;
    readonly verdict: RecoveryVerdict;
    readonly blockingReasons: readonly string[];
  } => {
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
      const postBackupRevocationsReconciledOnTarget =
        feed === 'revocations_deletions' &&
        params.replayedRevCount > 0 &&
        params.restoreOk &&
        params.targetResurrectedCount === 0 &&
        params.restoredCuts !== null &&
        params.restoredCuts.liveCuts.revocations_deletions.sha256 === liveCut.sha256;

      let reconciled: boolean;
      let note: string | undefined = override?.note;

      if (!backupShaValid) {
        reconciled = false;
        note = note ?? `backup snapshot feed cut sha256 for ${feed} is missing or malformed`;
      } else if (override !== undefined) {
        if (!override.reconciled) {
          reconciled = false;
        } else if (!feedMatchesBackup && !postBackupRevocationsReconciledOnTarget) {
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
        reconciled = feedMatchesBackup || postBackupRevocationsReconciledOnTarget;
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

    const oldSiteFenced =
      fenceOldSite &&
      liveCutResult.activeUnfencedLeaseCount === 0 &&
      liveCutResult.activeAgentTokenCount === 0 &&
      (input.guards?.oldSiteFenced ?? true);
    const externalAnchorCurrent =
      params.anchorVerified &&
      externalAnchorEpoch >= minRequiredAnchorEpoch &&
      (input.guards?.externalAnchorCurrent ?? true);
    const objectsVerified =
      params.restoreOk &&
      objectVerificationErrors.length === 0 &&
      (input.guards?.objectsVerified ?? true);
    const currentPolicyVerified =
      parsedManifest !== null &&
      missingRevocationTombstoneIds.length === 0 &&
      (p1.sourceResurrectedMemoryCount ?? 0) === 0 &&
      params.targetResurrectedCount === 0 &&
      (input.guards?.currentPolicyVerified ?? true);
    const occupancyReconciled =
      allFeedsReconciled && (input.guards?.occupancyReconciled ?? true);
    const unknownIsolated =
      liveCutResult.unisolatedInFlightDispatchCount === 0 &&
      (params.restoredCuts === null || params.restoredCuts.unisolatedInFlightDispatchCount === 0) &&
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
      newRecoveryEpoch: finalRecoveryEpoch,
      guards,
      feeds: domainFeeds,
    });

    const combinedBlocking = [...new Set([...readiness.blockingReasons, ...extraBlockingReasons])];
    const finalVerdict: RecoveryVerdict =
      readiness.verdict === 'REARM_CANDIDATE' && params.restoreOk && extraBlockingReasons.length === 0
        ? 'REARM_CANDIDATE'
        : 'KEEP_STOPPED';

    return {
      guards,
      feedReconciliation,
      verdict: finalVerdict,
      blockingReasons: combinedBlocking,
    };
  };

  let finalEvaluation: ReturnType<typeof evaluateFinalReadiness>;

  try {
    if (drDeps?.restoreTarget !== undefined) {
      activeRestoreTarget = drDeps.restoreTarget;
      ownsRestoreTarget = false;
    } else if (drDeps?.createRestoreTarget !== undefined) {
      activeRestoreTarget = await drDeps.createRestoreTarget({
        companyId: input.companyId,
        drillId: assignedDrillId,
      });
      ownsRestoreTarget = true;
    } else {
      objectVerificationErrors.push('independent_restore_target_unconfigured');
      extraBlockingReasons.push('independent_restore_target_unconfigured');
    }

    if (activeRestoreTarget !== null) {
      restoredTargetId = activeRestoreTarget.targetId;
      let targetCanRestore = true;

      // 3a. Verify target DB & artifact store are genuinely independent from source.
      const targetDbIdRes = await activeRestoreTarget.pool.query<{
        readonly db: string;
        readonly addr: string | null;
        readonly port: number | null;
      }>(
        `SELECT current_database() AS db,
                inet_server_addr()::text AS addr,
                inet_server_port() AS port`,
      );
      const targetDbId = targetDbIdRes.rows[0]!;
      if (
        targetDbId.db === p1.sourceDbIdentity!.db &&
        targetDbId.addr === p1.sourceDbIdentity!.addr &&
        targetDbId.port === p1.sourceDbIdentity!.port
      ) {
        objectVerificationErrors.push('restore_target_db_not_independent');
        extraBlockingReasons.push('restore_target_db_not_independent');
        targetCanRestore = false;
      }
      if (
        normalizeFsPathForComparison(activeRestoreTarget.artifactStore.rootDir) ===
        normalizeFsPathForComparison(artifactStore.rootDir)
      ) {
        objectVerificationErrors.push('restore_target_artifact_store_not_independent');
        extraBlockingReasons.push('restore_target_artifact_store_not_independent');
        targetCanRestore = false;
      }

      // 3b. Verify manifest includes schemaVersion=2 topological tableDump + artifactBlobs.
      const tableDump = parsedManifest?.tableDump;
      const artifactBlobs = parsedManifest?.artifactBlobs;
      if (
        parsedManifest === null ||
        parsedManifest.schemaVersion !== 2 ||
        !Array.isArray(tableDump) ||
        tableDump.length === 0 ||
        !Array.isArray(artifactBlobs)
      ) {
        objectVerificationErrors.push('manifest_table_dump_missing_or_invalid');
        targetCanRestore = false;
      }

      if (targetCanRestore && parsedManifest !== null && tableDump !== undefined && artifactBlobs !== undefined) {
        // 3c. Apply migrations 0000–0008 on the independent target DB and ensure tenant does not exist yet.
        const migrationsDir =
          activeRestoreTarget.migrationsDir ?? drDeps?.migrationsDir ?? DEFAULT_DR_MIGRATIONS_DIR;
        await runMigrations(activeRestoreTarget.pool, migrationsDir);

        const existingCompanyRes = await activeRestoreTarget.pool.query<{ readonly id: string }>(
          'SELECT id FROM opc.company WHERE id = $1',
          [input.companyId],
        );
        if (existingCompanyRes.rows.length > 0) {
          objectVerificationErrors.push('restore_target_not_empty');
          extraBlockingReasons.push('restore_target_not_empty');
          targetCanRestore = false;
        }

        if (targetCanRestore) {
          // 3d. Restore every artifact blob, media sidecar blob & manifest into the independent empty target artifactStore.
          const restoredInlineRefs = new Map<string, string>();
          for (const blob of artifactBlobs) {
            const rawBytes = Buffer.from(blob.contentBase64, 'base64');
            const actualHash = createHash('sha256').update(rawBytes).digest('hex');
            if (actualHash !== blob.contentHash) {
              objectVerificationErrors.push(`restore_blob_hash_mismatch(${blob.storageRef})`);
              continue;
            }
            const stored = await activeRestoreTarget.artifactStore.writeContent({
              companyId: input.companyId,
              logicalId: `restored/${blob.contentHash}`,
              bytes: rawBytes,
            });
            if (stored.storageRef !== blob.storageRef) {
              objectVerificationErrors.push(
                `restore_blob_storage_ref_mismatch(${stored.storageRef}!=${blob.storageRef})`,
              );
              continue;
            }
            await activeRestoreTarget.artifactStore.readVerified(blob.storageRef, blob.contentHash);
            restoredInlineRefs.set(blob.storageRef, blob.contentHash);
          }

          await restoreManifestMediaBlobs({
            companyId: input.companyId,
            mediaAttachments: parsedManifest.mediaAttachments,
            restoredInlineRefs,
            sourceArtifactStore: artifactStore,
            targetArtifactStore: activeRestoreTarget.artifactStore,
            errors: objectVerificationErrors,
          });

          await activeRestoreTarget.artifactStore.writeContent({
            companyId: input.companyId,
            logicalId: `backup-manifest/${targetBackupId}.json`,
            bytes: canonicalizeJson(parsedManifest),
          });
          await activeRestoreTarget.artifactStore.readVerified(
            backupRow.manifest_storage_ref,
            backupRow.manifest_sha256,
          );

          // 3e. Restore full topological tenant dump + replay post-backup revocations in ONE atomic target TX.
          const restoredTableCounts: Record<string, number> = {};
          await withTransaction(activeRestoreTarget.pool, async (targetClient) => {
            const targetColsRes = await targetClient.query<{
              readonly table_name: string;
              readonly column_name: string;
            }>(
              `SELECT table_name, column_name
               FROM information_schema.columns
               WHERE table_schema = 'opc' AND is_generated = 'NEVER'`,
            );
            const validColsByTable = new Map<string, Set<string>>();
            for (const c of targetColsRes.rows) {
              let set = validColsByTable.get(c.table_name);
              if (set === undefined) {
                set = new Set();
                validColsByTable.set(c.table_name, set);
              }
              set.add(c.column_name);
            }

            await targetClient.query(`SET LOCAL session_replication_role = 'replica'`);
            for (const entry of tableDump) {
              const safeTable = assertSafePgIdentifier(entry.tableName, 'tableDump.tableName');
              if (sha256Hex(entry.rowsJson) !== entry.sha256) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  `Backup table dump SHA-256 mismatch for opc.${safeTable}`,
                );
              }
              const validColSet = validColsByTable.get(safeTable);
              if (validColSet === undefined) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  `Target schema missing restored table opc.${safeTable}`,
                );
              }
              const cols = entry.columns
                .map((c) => assertSafePgIdentifier(c, `tableDump.${safeTable}.col`))
                .filter((c) => validColSet.has(c));
              if (cols.length === 0) {
                continue;
              }
              const quotedCols = cols.map((c) => `"${c}"`).join(', ');
              const insRes = await targetClient.query(
                `INSERT INTO opc."${safeTable}" (${quotedCols})
                 SELECT ${quotedCols}
                 FROM jsonb_populate_recordset(NULL::opc."${safeTable}", $1::jsonb)`,
                [entry.rowsJson],
              );
              const insertedCount = insRes.rowCount ?? 0;
              if (insertedCount !== entry.rowCount) {
                throw new OpcError(
                  'VALIDATION_ERROR',
                  `Restored row count mismatch on opc.${safeTable} (${insertedCount} != ${entry.rowCount})`,
                );
              }
              restoredTableCounts[safeTable] = insertedCount;
            }
            await targetClient.query(`SET LOCAL session_replication_role = 'origin'`);

            // Ensure backup_snapshot row itself exists on target DB so recovery_drill FK holds.
            await targetClient.query(
              `INSERT INTO opc.backup_snapshot (
                 company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
                 manifest_storage_ref, manifest_sha256, artifact_count,
                 feed_cuts_json, created_by_principal_id, created_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::timestamptz)
               ON CONFLICT (id) DO NOTHING`,
              [
                backupRow.company_id,
                backupRow.id,
                backupRow.stop_epoch_at_backup,
                backupRow.recovery_epoch_at_backup,
                backupRow.manifest_storage_ref,
                backupRow.manifest_sha256,
                backupRow.artifact_count,
                canonicalizeJson(backupRow.feed_cuts_json),
                backupRow.created_by_principal_id,
                toIsoString(backupRow.created_at) ?? phase1NowIso,
              ],
            );

            // Replay post-backup memory_revocation tombstones + affected memory_revision / memory_head under live triggers/FKs!
            if (postBackupRevocations.revocationIds.length > 0) {
              const revInsertRes = await targetClient.query<{ readonly id: string }>(
                `INSERT INTO opc.memory_revocation (
                   company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
                   reason, revocation_epoch, impact_complete, impacted_count, impacted_refs_json, created_at
                 )
                 SELECT
                   src.company_id,
                   src.id,
                   src.target_ref,
                   CASE
                     WHEN src.memory_id IS NOT NULL
                      AND EXISTS (
                        SELECT 1 FROM opc.memory_identity mi
                        WHERE mi.company_id = src.company_id AND mi.id = src.memory_id
                      )
                     THEN src.memory_id
                     ELSE NULL
                   END,
                   src.source_ref,
                   CASE
                     WHEN EXISTS (
                       SELECT 1 FROM opc.principal p
                       WHERE p.company_id = src.company_id AND p.id = src.revoked_by_principal_id
                     )
                     THEN src.revoked_by_principal_id
                     ELSE $2::uuid
                   END,
                   src.reason,
                   src.revocation_epoch,
                   src.impact_complete,
                   src.impacted_count,
                   src.impacted_refs_json,
                   src.created_at
                 FROM jsonb_populate_recordset(NULL::opc.memory_revocation, $1::jsonb) src
                 ON CONFLICT (id) DO NOTHING
                 RETURNING id`,
                [postBackupRevocations.revocationsJson, input.actorPrincipalId],
              );
              replayedPostBackupRevocationCount = revInsertRes.rows.length;

              if (postBackupRevocations.revisionColumns.length > 0) {
                const validRevCols = postBackupRevocations.revisionColumns.map((c) =>
                  assertSafePgIdentifier(c, 'memory_revision.col'),
                );
                const quotedRevCols = validRevCols.map((c) => `"${c}"`).join(', ');
                const selectRevCols = validRevCols.map((c) => `src."${c}"`).join(', ');
                await targetClient.query(
                  `INSERT INTO opc.memory_revision (${quotedRevCols})
                   SELECT ${selectRevCols}
                   FROM jsonb_populate_recordset(NULL::opc.memory_revision, $1::jsonb) src
                   WHERE EXISTS (
                     SELECT 1 FROM opc.memory_identity mi
                     WHERE mi.company_id = src.company_id AND mi.id = src.memory_id
                   )
                   ON CONFLICT (id) DO NOTHING`,
                  [postBackupRevocations.revisionsJson],
                );
              }

              for (const h of postBackupRevocations.invalidatedHeads) {
                await targetClient.query(
                  `UPDATE opc.memory_head
                   SET current_version = GREATEST(current_version, $3),
                       latest_status = $4,
                       revocation_epoch = GREATEST(revocation_epoch, $5),
                       stale = (stale OR $6),
                       head_cas_version = head_cas_version + 1,
                       updated_at = $7::timestamptz
                   WHERE company_id = $1 AND memory_id = $2`,
                  [
                    input.companyId,
                    h.memoryId,
                    h.currentVersion,
                    h.latestStatus,
                    h.revocationEpoch,
                    h.stale,
                    phase1NowIso,
                  ],
                );
              }

              // Belt-and-suspenders: append INVALIDATED revision & invalidate any restored PROMOTED head referenced by ANY replayed revocation.
              await invalidateRevokedMemoryHeadsInTx(targetClient, input.companyId, phase1NowIso);

              if (postBackupRevocations.quarantinedCapabilityIds.length > 0) {
                await targetClient.query(
                  `UPDATE opc.capability_head
                   SET quarantined = true,
                       enabled = false,
                       head_cas_version = head_cas_version + 1,
                       updated_at = $3::timestamptz
                   WHERE company_id = $1
                     AND capability_id = ANY($2::uuid[])`,
                  [input.companyId, postBackupRevocations.quarantinedCapabilityIds, phase1NowIso],
                );
              }
            }

            // Fence any leases & agent tokens captured in the backup snapshot on the restored target DB.
            if (fenceOldSite) {
              await fenceCompanyLeasesForDrInTx(targetClient, input.companyId, phase1NowIso);
              await targetClient.query(
                `UPDATE opc.api_token t
                 SET revoked_at = $2::timestamptz
                 FROM opc.principal p
                 WHERE t.company_id = $1
                   AND t.company_id = p.company_id
                   AND t.principal_id = p.id
                   AND p.kind = 'agent'
                   AND t.revoked_at IS NULL`,
                [input.companyId, phase1NowIso],
              );
            }

            // Set restored target company_guard to stopped + requires_dr_rearm + finalRecoveryEpoch.
            // Persistent failover targets stay INELIGIBLE (dr_handover_completed = false) until
            // Step 4 source finalization AND Step 5 external authority ownership handover commit!
            await targetClient.query(
              `UPDATE opc.company_guard
               SET stopped = true,
                   stop_epoch = $2,
                   recovery_epoch = $3,
                   requires_dr_rearm = true,
                   dr_required_recovery_epoch = $3,
                   fenced_source_permanently = false,
                   dr_handover_target_id = $4,
                   dr_handover_completed = false,
                   updated_at = clock_timestamp()
               WHERE company_id = $1`,
              [
                input.companyId,
                stopEpochAfterDrill,
                finalRecoveryEpoch,
                permanentFailover ? activeRestoreTarget!.targetId : null,
              ],
            );

            // Verify every restored artifact row against independent target artifactStore.
            const targetArtsRes = await targetClient.query<RawArtifactVersionRow>(
              `SELECT id, task_id, logical_id, version, content_hash, storage_ref,
                      byte_length, verification_ref, created_at
               FROM opc.artifact_version
               WHERE company_id = $1
               ORDER BY created_at ASC, id ASC`,
              [input.companyId],
            );
            for (const art of targetArtsRes.rows) {
              try {
                await activeRestoreTarget!.artifactStore.resolveVerifiedPath(
                  art.storage_ref,
                  art.content_hash,
                );
                restoredVerifiedArtifactCount += 1;
              } catch (error) {
                objectVerificationErrors.push(
                  error instanceof Error
                    ? `restored_artifact(${art.id}):${error.message}`
                    : `restored_artifact(${art.id}):verification_failed`,
                );
              }
            }

            await verifyRestoredMediaAttachmentsInTx(
              targetClient,
              input.companyId,
              activeRestoreTarget!.artifactStore,
              objectVerificationErrors,
            );

            // Verify all backup + post-backup tombstones exist and ZERO memories resurrected on restored target DB.
            const targetRevRes = await targetClient.query<{ readonly id: string }>(
              'SELECT id FROM opc.memory_revocation WHERE company_id = $1',
              [input.companyId],
            );
            const targetRevIds = new Set(targetRevRes.rows.map((r) => r.id));
            for (const mRev of parsedManifest.memoryRevocations) {
              if (!targetRevIds.has(mRev.revocationId)) {
                missingRevocationTombstoneIds.push(`target:${mRev.revocationId}`);
              }
            }
            for (const postRevId of postBackupRevocations.revocationIds) {
              if (!targetRevIds.has(postRevId)) {
                missingRevocationTombstoneIds.push(`target_post_backup:${postRevId}`);
              }
            }

            const targetResurrectedRes = await targetClient.query<{ readonly memory_id: string }>(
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
              [input.companyId],
            );
            restoredResurrectedMemoryCount = targetResurrectedRes.rows.length;

            // Recompute all 6 mandatory DR feeds directly on the restored target database!
            restoredCutResult = await computeDrFeedCutsInTx(targetClient, input.companyId);

            // Verify lossless restore of the 5 non-revocation feeds against backupFeedCuts.
            for (const feed of DR_RECONCILIATION_FEEDS) {
              if (feed === 'revocations_deletions') {
                if (
                  replayedPostBackupRevocationCount === 0 &&
                  restoredCutResult.liveCuts.revocations_deletions.sha256 !==
                    backupFeedCuts.revocations_deletions.sha256
                ) {
                  objectVerificationErrors.push('restored_feed_mismatch:revocations_deletions');
                }
                continue;
              }
              if (restoredCutResult.liveCuts[feed].sha256 !== backupFeedCuts[feed].sha256) {
                objectVerificationErrors.push(`restored_feed_mismatch:${feed}`);
              }
            }

            restoreVerified =
              objectVerificationErrors.length === 0 &&
              missingRevocationTombstoneIds.length === 0 &&
              restoredResurrectedMemoryCount === 0;

            restoredTargetDigest = sha256Canonical({
              targetId: activeRestoreTarget!.targetId,
              companyId: input.companyId,
              backupSnapshotId: targetBackupId,
              newRecoveryEpoch: finalRecoveryEpoch,
              restoredTableCounts,
              replayedPostBackupRevocationCount,
              restoredFeedCuts: restoredCutResult.liveCuts,
            });

            const targetEval = evaluateFinalReadiness({
              restoreOk: restoreVerified,
              restoredCuts: restoredCutResult,
              replayedRevCount: replayedPostBackupRevocationCount,
              targetResurrectedCount: restoredResurrectedMemoryCount,
              anchorVerified: externalAnchorVerified,
            });
            const rtoMsOnTarget = Math.max(
              0,
              Math.min(PG_INT4_MAX, Math.round(Date.now() - startedAtMs)),
            );

            // Persist immutable opc.recovery_drill directly on the restored target DB!
            await targetClient.query(
              `INSERT INTO opc.recovery_drill (
                 company_id, id, backup_snapshot_id, prior_recovery_epoch,
                 external_anchor_epoch, new_recovery_epoch, stop_epoch_at_drill,
                 restore_verified, restored_target_digest, rpo_ms, rto_ms,
                 guards_json, feed_reconciliation_json, verdict,
                 reconciliation_inventory_ref, executed_by_principal_id, created_at
               ) VALUES (
                 $1, $2, $3, $4,
                 $5, $6, $7,
                 $8, $9, $10, $11,
                 $12::jsonb, $13::jsonb, $14,
                 $15, $16, $17::timestamptz
               )`,
              [
                input.companyId,
                assignedDrillId,
                targetBackupId,
                priorRecoveryEpoch,
                externalAnchorEpoch,
                finalRecoveryEpoch,
                stopEpochAfterDrill,
                restoreVerified,
                restoredTargetDigest,
                rpoMs,
                rtoMsOnTarget,
                canonicalizeJson(targetEval.guards),
                canonicalizeJson(targetEval.feedReconciliation),
                targetEval.verdict,
                reconciliationInventoryRef,
                input.actorPrincipalId,
                phase1NowIso,
              ],
            );
          });
          if (drDeps?.onPhaseComplete !== undefined) {
            await drDeps.onPhaseComplete('target_restored');
          }
        }
      }
    }

    finalEvaluation = evaluateFinalReadiness({
      restoreOk: restoreVerified,
      restoredCuts: restoredCutResult,
      replayedRevCount: replayedPostBackupRevocationCount,
      targetResurrectedCount: restoredResurrectedMemoryCount,
      anchorVerified: externalAnchorVerified,
    });

    // ========================================================================
    // STEP 4: Finalize Source DB Recovery Drill & Permanent Source Fencing
    // ========================================================================
    const sourceFencedPermanently =
      permanentFailover && finalEvaluation.verdict === 'REARM_CANDIDATE' && restoreVerified;
    const verifiedArtifactCount =
      restoreVerified && restoredVerifiedArtifactCount > 0
        ? restoredVerifiedArtifactCount
        : (p1.sourceVerifiedArtifactCount ?? 0);

    const sourceFinalResult = await executeWithDeniedAudit(
      async () =>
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
                producerPrincipalId: EXTERNAL_DR_PRODUCER_SENTINEL,
              },
            };
          },
          handler: async (tx) => {
            // Advance source company_guard.recovery_epoch & DR rearm requirements atomically
            // with strict stop_epoch CAS against Phase 1 so concurrent source mutation fails closed.
            const guardUpd = await tx.client.query<{ readonly company_id: string }>(
              `UPDATE opc.company_guard
               SET stopped = true,
                   recovery_epoch = GREATEST(recovery_epoch, $2),
                   requires_dr_rearm = true,
                   dr_required_recovery_epoch = GREATEST(recovery_epoch, $2),
                   fenced_source_permanently = (fenced_source_permanently OR $3),
                   updated_at = clock_timestamp()
               WHERE company_id = $1
                 AND stop_epoch = $4
               RETURNING company_id`,
              [tx.companyId, finalRecoveryEpoch, sourceFencedPermanently, stopEpochAfterDrill],
            );
            if (guardUpd.rows.length === 0) {
              throw new OpcError(
                'CONFLICT_CAS',
                'Source company_guard stop_epoch changed during DR failover finalization',
                {
                  companyId: tx.companyId,
                  expectedStopEpoch: stopEpochAfterDrill,
                  actualStopEpoch: tx.guard.stopEpoch,
                },
              );
            }

            const rtoMs = Math.max(0, Math.min(PG_INT4_MAX, Math.round(Date.now() - startedAtMs)));

            const insertRes = await tx.client.query<RawRecoveryDrillRow>(
              `INSERT INTO opc.recovery_drill (
                 company_id, id, backup_snapshot_id, prior_recovery_epoch,
                 external_anchor_epoch, new_recovery_epoch, stop_epoch_at_drill,
                 restore_verified, restored_target_digest, rpo_ms, rto_ms,
                 guards_json, feed_reconciliation_json, verdict,
                 reconciliation_inventory_ref, executed_by_principal_id, created_at
               ) VALUES (
                 $1, $2, $3, $4,
                 $5, $6, $7,
                 $8, $9, $10, $11,
                 $12::jsonb, $13::jsonb, $14,
                 $15, $16, $17::timestamptz
               )
               RETURNING company_id, id, backup_snapshot_id, prior_recovery_epoch,
                         external_anchor_epoch, new_recovery_epoch, stop_epoch_at_drill,
                         restore_verified, restored_target_digest, rpo_ms, rto_ms,
                         guards_json, feed_reconciliation_json, verdict,
                         reconciliation_inventory_ref, executed_by_principal_id, created_at`,
              [
                tx.companyId,
                assignedDrillId,
                targetBackupId,
                priorRecoveryEpoch,
                externalAnchorEpoch,
                finalRecoveryEpoch,
                stopEpochAfterDrill,
                restoreVerified,
                restoredTargetDigest,
                rpoMs,
                rtoMs,
                canonicalizeJson(finalEvaluation.guards),
                canonicalizeJson(finalEvaluation.feedReconciliation),
                finalEvaluation.verdict,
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
              stopEpochAfterDrill: parseSafeIntColumn(
                drillRow.stop_epoch_at_drill,
                'recovery_drill.stop_epoch_at_drill',
              ),
              rpoMs: drillRow.rpo_ms,
              rtoMs: drillRow.rto_ms,
              guards: finalEvaluation.guards,
              feedReconciliation: finalEvaluation.feedReconciliation,
              verdict: drillRow.verdict,
              blockingReasons: finalEvaluation.blockingReasons,
              revokedLeaseCount,
              revokedAgentTokenCount,
              verifiedArtifactCount,
              objectVerificationErrors,
              missingRevocationTombstoneIds,
              unresolvedUnknownDispatchCount: liveCutResult.unresolvedUnknownDispatchCount,
              unresolvedUnknownTicketCount: liveCutResult.unresolvedUnknownTicketCount,
              reconciliationInventoryRef: drillRow.reconciliation_inventory_ref,
              approvalRef,
              restoreVerified: drillRow.restore_verified,
              restoredTargetId,
              restoredTargetDigest: drillRow.restored_target_digest,
              replayedPostBackupRevocationCount,
              sourceFencedPermanently,
              executedByPrincipalId: principalId(drillRow.executed_by_principal_id),
              createdAtIso: parseTimestampColumn(
                drillRow.created_at,
                'recovery_drill.created_at',
              ).iso,
            };

            return {
              result: view,
              targetType: 'recovery_drill',
              targetId: view.drillId,
              auditSummary: `Executed DR drill ${view.drillId}: verdict=${view.verdict}, restoreVerified=${String(view.restoreVerified)}, recoveryEpoch=${view.priorRecoveryEpoch}->${view.newRecoveryEpoch}, rpoMs=${view.rpoMs}, rtoMs=${view.rtoMs}`,
              auditMetadata: {
                backupSnapshotId: targetBackupId,
                reconciliationInventoryRef,
                ...(approvalRef !== null ? { approvalRef } : {}),
                verdict: view.verdict,
                restoreVerified: view.restoreVerified,
                restoredTargetId,
                restoredTargetDigest: view.restoredTargetDigest,
                replayedPostBackupRevocationCount,
                sourceFencedPermanently,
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
                    restoreVerified: view.restoreVerified,
                    restoredTargetId,
                    restoredTargetDigest: view.restoredTargetDigest,
                    replayedPostBackupRevocationCount,
                    sourceFencedPermanently,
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
      onDrillDeniedError,
    );

    if (drDeps?.onPhaseComplete !== undefined) {
      await drDeps.onPhaseComplete('source_finalized');
    }

    // ========================================================================
    // STEP 5: Commit Single-Target Ownership in External Recovery Authority &
    //         Unlock Target Eligibility (B2 F-008)
    // ========================================================================
    if (
      permanentFailover &&
      sourceFinalResult.result.verdict === 'REARM_CANDIDATE' &&
      restoreVerified &&
      activeRestoreTarget !== null &&
      drDeps?.epochAnchor !== undefined
    ) {
      await drDeps.epochAnchor.commitHandoverOwner(
        input.companyId,
        finalRecoveryEpoch,
        activeRestoreTarget.targetId,
      );
      await activeRestoreTarget.pool.query(
        `UPDATE opc.company_guard
         SET dr_handover_completed = true,
             updated_at = clock_timestamp()
         WHERE company_id = $1
           AND recovery_epoch = $2
           AND dr_handover_target_id = $3`,
        [input.companyId, finalRecoveryEpoch, activeRestoreTarget.targetId],
      );
    }

    return sourceFinalResult;
  } finally {
    if (ownsRestoreTarget && activeRestoreTarget?.cleanup !== undefined) {
      await activeRestoreTarget.cleanup().catch(() => undefined);
    }
  }
}

/**
 * Standalone source-less disaster recovery entry point (B2 F-002 & B2 F-008):
 * Restores a tenant purely from an independently verifiable `schemaVersion: 2` backup manifest
 * bundle in `backupArtifactStore` + external recovery authority (`epochAnchor`) into an
 * independent empty persistent `restoreTarget`, WITHOUT requiring any source PostgreSQL
 * database or source backup catalog.
 *
 * Guarantees:
 * - Verifies manifest SHA-256 against `expectedManifestSha256`, per-table dump SHA-256 digests,
 *   and every embedded artifact blob SHA-256 before writing anything.
 * - Advances the external recovery epoch write-ahead before touching `restoreTarget`.
 * - Restores blobs + topological tables atomically, replays optional archived post-backup
 *   memory revocations under live triggers, fences all restored leases & agent API tokens,
 *   verifies every artifact + zero resurrected memories + all 6 reconciliation feeds directly
 *   on `restoreTarget.pool`, and keeps `restoreTarget` ineligible (`dr_handover_completed = false`)
 *   until single-target ownership is atomically bound in `epochAnchor`.
 */
export async function restoreFromBackupBundle(
  input: RestoreFromBackupBundleInput,
): Promise<RecoveryDrillView> {
  const startedAtMs = Date.now();
  const validCompanyId = companyId(input.companyId);
  const validActorId = principalId(input.actorPrincipalId);
  const assignedDrillId =
    input.drillId !== undefined ? recoveryDrillId(input.drillId) : recoveryDrillId(randomUUID());
  const manifestStorageRef = assertNonEmptyText(input.manifestStorageRef, 'manifestStorageRef');
  const expectedManifestSha256 = assertNonEmptyText(
    input.expectedManifestSha256,
    'expectedManifestSha256',
  ).toLowerCase();
  if (!SHA256_HEX_REGEX.test(expectedManifestSha256)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'expectedManifestSha256 must be a lowercase 64-char SHA-256 hex string',
    );
  }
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
  const approvedFlag = input.approved ?? approvalRef !== null;
  const fenceOldSite = input.fenceOldSite ?? true;
  const priorActiveOwnerFencedConfirmationRef =
    input.priorActiveOwnerFencedConfirmationRef !== undefined
      ? assertNonEmptyText(
          input.priorActiveOwnerFencedConfirmationRef,
          'priorActiveOwnerFencedConfirmationRef',
        )
      : null;
  const rpoMs =
    input.rpoMs !== undefined ? Math.min(PG_INT4_MAX, assertNonNegativeSafeInt(input.rpoMs, 'rpoMs')) : 0;

  // 1. Read & cryptographically verify the backup bundle manifest strictly from backupArtifactStore.
  const rawManifestBytes = await input.backupArtifactStore.readVerified(
    manifestStorageRef,
    expectedManifestSha256,
  );
  let parsedManifest: BackupManifestDocument | null = null;
  try {
    const rawParsed = JSON.parse(Buffer.from(rawManifestBytes).toString('utf8')) as unknown;
    if (isPlainRecord(rawParsed) && rawParsed['schemaVersion'] === 2) {
      parsedManifest = rawParsed as unknown as BackupManifestDocument;
    }
  } catch {
    parsedManifest = null;
  }
  if (parsedManifest === null || parsedManifest.schemaVersion !== 2) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Backup bundle manifest is malformed or not schemaVersion 2',
      { manifestStorageRef },
    );
  }
  if (parsedManifest.companyId !== validCompanyId) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'Backup bundle manifest does not belong to target companyId',
      { companyId: validCompanyId },
    );
  }

  // 1b. Verify post-backup reconciliation bundle (B2 F-002):
  // Without a cryptographically verified reconciliation bundle bound to this company, backup snapshot,
  // and a timestamp >= manifest.createdAtIso, standalone recovery MUST remain KEEP_STOPPED!
  let hasVerifiedReconciliationBundle = false;
  let effectivePostBackupRevocations: readonly PostBackupRevocationArchiveEntry[] =
    input.postBackupRevocations ?? [];
  let effectiveFeedOverridesSource:
    | Readonly<Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>>>
    | undefined = input.reconciledFeedCuts;

  if (input.reconciliationBundle !== undefined) {
    const bundle = input.reconciliationBundle;
    const expectedBundleSha = assertNonEmptyText(
      input.expectedReconciliationBundleSha256 ?? '',
      'expectedReconciliationBundleSha256',
    ).toLowerCase();
    if (!SHA256_HEX_REGEX.test(expectedBundleSha)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'expectedReconciliationBundleSha256 must be a lowercase 64-char SHA-256 hex string',
      );
    }
    if (bundle.schemaVersion !== 1) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Post-backup reconciliation bundle must have schemaVersion 1',
      );
    }
    if (bundle.companyId !== validCompanyId) {
      throw new OpcError(
        'NOT_FOUND_OR_FORBIDDEN',
        'Post-backup reconciliation bundle does not belong to target companyId',
      );
    }
    if (bundle.backupSnapshotId !== parsedManifest.snapshotId) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Post-backup reconciliation bundle backupSnapshotId does not match backup manifest snapshotId',
        {
          bundleSnapshotId: bundle.backupSnapshotId,
          manifestSnapshotId: parsedManifest.snapshotId,
        },
      );
    }
    const capturedParsed = parseStrictIsoTimestamp(bundle.capturedAtIso, 'reconciliationBundle.capturedAtIso');
    const manifestCreatedParsed = parseStrictIsoTimestamp(
      parsedManifest.createdAtIso,
      'manifest.createdAtIso',
    );
    if (capturedParsed === null || manifestCreatedParsed === null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'reconciliationBundle.capturedAtIso and manifest.createdAtIso must be valid ISO-8601 timestamps',
      );
    }
    if (capturedParsed.ms < manifestCreatedParsed.ms) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Post-backup reconciliation bundle capturedAtIso precedes backup manifest createdAtIso',
        {
          bundleCapturedAtIso: capturedParsed.iso,
          manifestCreatedAtIso: manifestCreatedParsed.iso,
        },
      );
    }
    if (!Array.isArray(bundle.postBackupRevocations)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'reconciliationBundle.postBackupRevocations must be an array',
      );
    }
    const computedBundleSha = sha256Canonical({
      schemaVersion: 1,
      companyId: bundle.companyId,
      backupSnapshotId: bundle.backupSnapshotId,
      capturedAtIso: bundle.capturedAtIso,
      postBackupRevocations: bundle.postBackupRevocations,
      reconciledFeedCuts: bundle.reconciledFeedCuts,
    });
    if (bundle.bundleSha256 !== computedBundleSha || computedBundleSha !== expectedBundleSha) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Post-backup reconciliation bundle SHA-256 verification failed',
        {
          expectedBundleSha,
          computedBundleSha,
        },
      );
    }
    hasVerifiedReconciliationBundle = true;
    effectivePostBackupRevocations = bundle.postBackupRevocations;
    effectiveFeedOverridesSource = bundle.reconciledFeedCuts;
  }

  const normalizedFeedOverrides: Partial<Record<DrReconciliationFeed, ReconciledFeedCutInput>> = {};
  if (effectiveFeedOverridesSource !== undefined) {
    for (const feed of DR_RECONCILIATION_FEEDS) {
      const entry = effectiveFeedOverridesSource[feed];
      if (entry !== undefined) {
        if (typeof entry.reconciled !== 'boolean') {
          throw new OpcError(
            'VALIDATION_ERROR',
            `reconciledFeedCuts.${feed}.reconciled must be a boolean`,
          );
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
  const rawTableDump = parsedManifest.tableDump;
  const rawArtifactBlobs = parsedManifest.artifactBlobs;
  if (
    rawTableDump === undefined ||
    !Array.isArray(rawTableDump) ||
    rawTableDump.length === 0 ||
    rawArtifactBlobs === undefined ||
    !Array.isArray(rawArtifactBlobs)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Backup bundle manifest is missing topological tableDump or artifactBlobs',
      { manifestStorageRef },
    );
  }
  const tableDump: readonly BackupManifestTableDumpEntry[] = rawTableDump;
  const artifactBlobs: readonly BackupManifestArtifactBlob[] = rawArtifactBlobs;
  if (
    normalizeFsPathForComparison(input.restoreTarget.artifactStore.rootDir) ===
    normalizeFsPathForComparison(input.backupArtifactStore.rootDir)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Restore target artifactStore must be independent from backupArtifactStore',
    );
  }

  // 2. Atomically validate external anchor monotonicity and advance write-ahead inside ONE
  //    fenced transition so no concurrent restore can install an active owner between read and
  //    write-ahead advance without being captured as the displaced owner requiring confirmation (F-011).
  const backupRecoveryEpoch = parsedManifest.recoveryEpochAtBackup;
  const executeFencedAdvance = async (): Promise<{
    readonly authorityBefore: ExternalRecoveryAuthorityState;
    readonly authorityAfterAdvance: ExternalRecoveryAuthorityState;
    readonly priorRecoveryEpoch: number;
    readonly minRequiredAnchorEpoch: number;
    readonly finalRecoveryEpoch: number;
  }> => {
    const initialBefore = await input.epochAnchor.readAuthorityState(validCompanyId);
    const initialPriorEpoch = Math.max(backupRecoveryEpoch, initialBefore.recoveryEpoch);
    if (externalAnchorEpoch < initialPriorEpoch) {
      throw new OpcError(
        'CONFLICT_CAS',
        `externalAnchorEpoch (${externalAnchorEpoch}) must be >= ${initialPriorEpoch} (max of backup and persisted external anchor)`,
        {
          externalAnchorEpoch,
          backupRecoveryEpoch,
          persistedAnchorEpoch: initialBefore.recoveryEpoch,
        },
      );
    }

    const targetMinEpoch = Math.max(initialPriorEpoch, externalAnchorEpoch) + 1;
    if (input.epochAnchor.advanceAnchorEpochTransition !== undefined) {
      const transition = await input.epochAnchor.advanceAnchorEpochTransition(
        validCompanyId,
        targetMinEpoch,
      );
      const actualPriorEpoch = Math.max(backupRecoveryEpoch, transition.previousState.recoveryEpoch);
      if (externalAnchorEpoch < actualPriorEpoch) {
        throw new OpcError(
          'CONFLICT_CAS',
          `externalAnchorEpoch (${externalAnchorEpoch}) fell behind authoritative epoch ${actualPriorEpoch} during fenced advance`,
          {
            externalAnchorEpoch,
            backupRecoveryEpoch,
            persistedAnchorEpoch: transition.previousState.recoveryEpoch,
          },
        );
      }
      return {
        authorityBefore: transition.previousState,
        authorityAfterAdvance: transition.nextState,
        priorRecoveryEpoch: actualPriorEpoch,
        minRequiredAnchorEpoch: actualPriorEpoch,
        finalRecoveryEpoch: transition.nextState.recoveryEpoch,
      };
    }

    const advancedEpoch = Math.max(
      targetMinEpoch,
      await input.epochAnchor.advanceAnchorEpoch(validCompanyId, targetMinEpoch),
    );
    const afterAdvance = await input.epochAnchor.readAuthorityState(validCompanyId);
    return {
      authorityBefore: initialBefore,
      authorityAfterAdvance: afterAdvance,
      priorRecoveryEpoch: initialPriorEpoch,
      minRequiredAnchorEpoch: initialPriorEpoch,
      finalRecoveryEpoch: advancedEpoch,
    };
  };

  const fencedAdvance =
    input.epochAnchor.withCompanyFence !== undefined
      ? await input.epochAnchor.withCompanyFence(validCompanyId, executeFencedAdvance)
      : await executeFencedAdvance();
  const {
    authorityBefore,
    authorityAfterAdvance,
    priorRecoveryEpoch,
    minRequiredAnchorEpoch,
    finalRecoveryEpoch,
  } = fencedAdvance;
  if (input.onPhaseComplete !== undefined) {
    await input.onPhaseComplete('anchor_advanced');
  }

  // 3. Apply migrations on independent persistent target & verify target does not contain tenant yet.
  const migrationsDir =
    input.restoreTarget.migrationsDir ?? input.migrationsDir ?? DEFAULT_DR_MIGRATIONS_DIR;
  await runMigrations(input.restoreTarget.pool, migrationsDir);

  const existingCompanyRes = await input.restoreTarget.pool.query<{ readonly id: string }>(
    'SELECT id FROM opc.company WHERE id = $1',
    [validCompanyId],
  );
  if (existingCompanyRes.rows.length > 0) {
    throw new OpcError(
      'CONFLICT_CAS',
      'Restore target database already contains tenant rows; provide a clean empty target',
      { companyId: validCompanyId, targetId: input.restoreTarget.targetId },
    );
  }

  // 4. Restore verified artifact blobs, media sidecars & manifest into the independent target artifact store.
  const offlineRestoredInlineRefs = new Map<string, string>();
  for (const blob of artifactBlobs) {
    const decoded = Buffer.from(blob.contentBase64, 'base64');
    const decodedSha = createHash('sha256').update(decoded).digest('hex');
    if (decodedSha !== blob.contentHash) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Backup artifact blob checksum mismatch for ${blob.storageRef}`,
      );
    }
    await input.restoreTarget.artifactStore.writeContent({
      companyId: validCompanyId,
      logicalId: `dr-restored/${blob.contentHash}`,
      bytes: decoded,
    });
    offlineRestoredInlineRefs.set(blob.storageRef, blob.contentHash);
  }
  const offlineMediaRestoreErrors: string[] = [];
  await restoreManifestMediaBlobs({
    companyId: validCompanyId,
    mediaAttachments: parsedManifest.mediaAttachments,
    restoredInlineRefs: offlineRestoredInlineRefs,
    sourceArtifactStore: input.backupArtifactStore,
    targetArtifactStore: input.restoreTarget.artifactStore,
    errors: offlineMediaRestoreErrors,
  });
  if (offlineMediaRestoreErrors.length > 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Failed to restore media blobs from backup bundle: ${offlineMediaRestoreErrors.join('; ')}`,
      { errors: offlineMediaRestoreErrors },
    );
  }
  await input.restoreTarget.artifactStore.writeContent({
    companyId: validCompanyId,
    logicalId: `dr-backups/${parsedManifest.snapshotId}.json`,
    bytes: rawManifestBytes,
  });

  const nowIso = new Date().toISOString();
  const objectVerificationErrors: string[] = [];
  const missingRevocationTombstoneIds: string[] = [];
  const restoredTableCounts: Record<string, number> = {};
  let restoredVerifiedArtifactCount = 0;
  let replayedPostBackupRevocationCount = 0;
  let revokedLeaseCount = 0;
  let revokedAgentTokenCount = 0;
  let stopEpochAfterDrill = parsedManifest.stopEpochAtBackup + 1;

  const targetBackupId = backupSnapshotId(parsedManifest.snapshotId);
  const backupFeedCuts = parsedManifest.feedCuts;
  const archivedRevocations = effectivePostBackupRevocations;

  let finalView!: RecoveryDrillView;
  await withTransaction(input.restoreTarget.pool, async (targetClient) => {
    const targetColsRes = await targetClient.query<{
      readonly table_name: string;
      readonly column_name: string;
    }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'opc' AND is_generated = 'NEVER'`,
    );
    const validColsByTable = new Map<string, Set<string>>();
    for (const c of targetColsRes.rows) {
      let set = validColsByTable.get(c.table_name);
      if (set === undefined) {
        set = new Set();
        validColsByTable.set(c.table_name, set);
      }
      set.add(c.column_name);
    }

    await targetClient.query(`SET LOCAL session_replication_role = 'replica'`);
    for (const entry of tableDump) {
      const safeTable = assertSafePgIdentifier(entry.tableName, 'tableDump.tableName');
      if (sha256Hex(entry.rowsJson) !== entry.sha256) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Backup table dump SHA-256 mismatch for opc.${safeTable}`,
        );
      }
      const validColSet = validColsByTable.get(safeTable);
      if (validColSet === undefined) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Target schema missing restored table opc.${safeTable}`,
        );
      }
      const cols = entry.columns
        .map((c) => assertSafePgIdentifier(c, `tableDump.${safeTable}.col`))
        .filter((c) => validColSet.has(c));
      if (cols.length === 0) {
        continue;
      }
      const quotedCols = cols.map((c) => `"${c}"`).join(', ');
      const insRes = await targetClient.query(
        `INSERT INTO opc."${safeTable}" (${quotedCols})
         SELECT ${quotedCols}
         FROM jsonb_populate_recordset(NULL::opc."${safeTable}", $1::jsonb)`,
        [entry.rowsJson],
      );
      const insertedCount = insRes.rowCount ?? 0;
      if (insertedCount !== entry.rowCount) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Restored row count mismatch on opc.${safeTable} (${insertedCount} != ${entry.rowCount})`,
        );
      }
      restoredTableCounts[safeTable] = insertedCount;
    }
    await targetClient.query(`SET LOCAL session_replication_role = 'origin'`);

    // Enforce RBAC & anti-agent guard directly against the restored tenant authority tables
    // (no source DB/CommandBus is available during source-less disaster recovery).
    const actorRes = await targetClient.query<{
      readonly kind: string;
      readonly active: boolean;
    }>(
      `SELECT kind, active
       FROM opc.principal
       WHERE company_id = $1 AND id = $2`,
      [validCompanyId, validActorId],
    );
    const actorRow = actorRes.rows[0];
    if (actorRow === undefined || !actorRow.active || actorRow.kind === 'agent') {
      throw new OpcError(
        'FORBIDDEN',
        'Source-less DR restore requires an active human or service principal in the restored tenant',
        { actorPrincipalId: validActorId },
      );
    }
    const grantRes = await targetClient.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.grant_record
       WHERE company_id = $1
         AND principal_id = $2
         AND permission IN ('company.stop', 'company.rearm')
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > $3::timestamptz)
       LIMIT 1`,
      [validCompanyId, validActorId, nowIso],
    );
    if (grantRes.rows.length === 0) {
      throw new OpcError(
        'FORBIDDEN',
        'Actor lacks active company.stop or company.rearm grant for source-less DR restore',
        { actorPrincipalId: validActorId },
      );
    }

    // Ensure backup_snapshot row exists on target DB (constructed solely from verified manifest!).
    const manifestCreatedBy = parsedManifest.createdByPrincipalId ?? validActorId;
    await targetClient.query(
      `INSERT INTO opc.backup_snapshot (
         company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
         manifest_storage_ref, manifest_sha256, artifact_count,
         feed_cuts_json, created_by_principal_id, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::timestamptz)
       ON CONFLICT (id) DO NOTHING`,
      [
        validCompanyId,
        targetBackupId,
        parsedManifest.stopEpochAtBackup,
        parsedManifest.recoveryEpochAtBackup,
        manifestStorageRef,
        expectedManifestSha256,
        parsedManifest.artifactVersions.length,
        canonicalizeJson(backupFeedCuts),
        manifestCreatedBy,
        parsedManifest.createdAtIso,
      ],
    );

    // Replay externally archived post-backup revocations under live triggers/FKs.
    const quarantinedCapIds: string[] = [];
    for (const rev of archivedRevocations) {
      const revId = assertUuidString(rev.revocationId, 'postBackupRevocations.revocationId');
      const revActorId = rev.revokedByPrincipalId
        ? principalId(rev.revokedByPrincipalId)
        : validActorId;
      const revMemoryId =
        rev.memoryId !== undefined && rev.memoryId !== null
          ? assertUuidString(rev.memoryId, 'postBackupRevocations.memoryId')
          : null;
      const impactedRefs = rev.impactedRefs ?? [];
      const revIns = await targetClient.query<{ readonly id: string }>(
        `INSERT INTO opc.memory_revocation (
           company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
           reason, revocation_epoch, impact_complete, impacted_count, impacted_refs_json, created_at
         )
         SELECT
           $1, $2, $3,
           CASE
             WHEN $4::uuid IS NOT NULL AND EXISTS (
               SELECT 1 FROM opc.memory_identity mi WHERE mi.company_id = $1 AND mi.id = $4::uuid
             ) THEN $4::uuid
             ELSE NULL
           END,
           $5,
           CASE
             WHEN EXISTS (SELECT 1 FROM opc.principal p WHERE p.company_id = $1 AND p.id = $6::uuid)
             THEN $6::uuid
             ELSE $7::uuid
           END,
           $8, $9, $10, $11, $12::jsonb, $13::timestamptz
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          validCompanyId,
          revId,
          assertNonEmptyText(rev.targetRef, 'postBackupRevocations.targetRef'),
          revMemoryId,
          assertNonEmptyText(rev.sourceRef, 'postBackupRevocations.sourceRef'),
          revActorId,
          validActorId,
          assertNonEmptyText(rev.reason, 'postBackupRevocations.reason'),
          rev.revocationEpoch ?? 1,
          rev.impactComplete ?? true,
          impactedRefs.length,
          canonicalizeJson(impactedRefs),
          rev.createdAtIso ?? nowIso,
        ],
      );
      replayedPostBackupRevocationCount += revIns.rows.length;
      if (rev.quarantinedCapabilityIds !== undefined) {
        for (const cid of rev.quarantinedCapabilityIds) {
          quarantinedCapIds.push(assertUuidString(cid, 'quarantinedCapabilityIds'));
        }
      }
    }

    if (archivedRevocations.length > 0) {
      await invalidateRevokedMemoryHeadsInTx(targetClient, validCompanyId, nowIso);
      if (quarantinedCapIds.length > 0) {
        await targetClient.query(
          `UPDATE opc.capability_head
           SET quarantined = true,
               enabled = false,
               head_cas_version = head_cas_version + 1,
               updated_at = $3::timestamptz
           WHERE company_id = $1
             AND capability_id = ANY($2::uuid[])`,
          [validCompanyId, quarantinedCapIds, nowIso],
        );
      }
    }

    // Fence restored leases & agent API tokens on target.
    if (fenceOldSite) {
      revokedLeaseCount = await fenceCompanyLeasesForDrInTx(targetClient, validCompanyId, nowIso);
      const tokRes = await targetClient.query<{ readonly id: string }>(
        `UPDATE opc.api_token t
         SET revoked_at = $2::timestamptz
         FROM opc.principal p
         WHERE t.company_id = $1
           AND t.company_id = p.company_id
           AND t.principal_id = p.id
           AND p.kind = 'agent'
           AND t.revoked_at IS NULL
         RETURNING t.id`,
        [validCompanyId, nowIso],
      );
      revokedAgentTokenCount = tokRes.rows.length;
    }

    // Read restored guard stop_epoch and advance it while keeping target ineligible until handover completes.
    const guardRes = await targetClient.query<{ readonly stop_epoch: string | number }>(
      'SELECT stop_epoch FROM opc.company_guard WHERE company_id = $1 FOR UPDATE',
      [validCompanyId],
    );
    const restoredStopEpoch = parseSafeIntColumn(
      guardRes.rows[0]?.stop_epoch ?? parsedManifest.stopEpochAtBackup,
      'company_guard.stop_epoch',
    );
    stopEpochAfterDrill = Math.max(restoredStopEpoch, parsedManifest.stopEpochAtBackup) + 1;

    await targetClient.query(
      `UPDATE opc.company_guard
       SET stopped = true,
           stop_epoch = $2,
           recovery_epoch = $3,
           requires_dr_rearm = true,
           dr_required_recovery_epoch = $3,
           fenced_source_permanently = false,
           dr_handover_target_id = $4,
           dr_handover_completed = false,
           updated_at = clock_timestamp()
       WHERE company_id = $1`,
      [validCompanyId, stopEpochAfterDrill, finalRecoveryEpoch, input.restoreTarget.targetId],
    );

    // Verify every restored artifact blob against independent target artifactStore.
    const targetArtsRes = await targetClient.query<RawArtifactVersionRow>(
      `SELECT id, task_id, logical_id, version, content_hash, storage_ref,
              byte_length, verification_ref, created_at
       FROM opc.artifact_version
       WHERE company_id = $1
       ORDER BY created_at ASC, id ASC`,
      [validCompanyId],
    );
    for (const art of targetArtsRes.rows) {
      try {
        await input.restoreTarget.artifactStore.resolveVerifiedPath(
          art.storage_ref,
          art.content_hash,
        );
        restoredVerifiedArtifactCount += 1;
      } catch (error) {
        objectVerificationErrors.push(
          error instanceof Error
            ? `restored_artifact(${art.id}):${error.message}`
            : `restored_artifact(${art.id}):verification_failed`,
        );
      }
    }

    await verifyRestoredMediaAttachmentsInTx(
      targetClient,
      validCompanyId,
      input.restoreTarget.artifactStore,
      objectVerificationErrors,
    );

    // Verify all backup + archived post-backup revocation tombstones and ZERO resurrected memories.
    const targetRevRes = await targetClient.query<{ readonly id: string }>(
      'SELECT id FROM opc.memory_revocation WHERE company_id = $1',
      [validCompanyId],
    );
    const targetRevIds = new Set(targetRevRes.rows.map((r) => r.id));
    for (const mRev of parsedManifest.memoryRevocations) {
      if (!targetRevIds.has(mRev.revocationId)) {
        missingRevocationTombstoneIds.push(`target:${mRev.revocationId}`);
      }
    }
    for (const postRev of archivedRevocations) {
      if (!targetRevIds.has(postRev.revocationId)) {
        missingRevocationTombstoneIds.push(`target_post_backup:${postRev.revocationId}`);
      }
    }

    const targetResurrectedRes = await targetClient.query<{ readonly memory_id: string }>(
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
      [validCompanyId],
    );
    const restoredResurrectedMemoryCount = targetResurrectedRes.rows.length;

    // Recompute all 6 DR feeds directly on target DB and verify lossless match against backup cuts.
    const restoredCutResult = await computeDrFeedCutsInTx(targetClient, validCompanyId);
    const feedReconciliation = {} as Record<DrReconciliationFeed, DrFeedReconciliationDetail>;
    const domainFeeds = {} as Record<DrReconciliationFeed, DrFeedReconciliationStatus>;
    let allFeedsReconciled = true;

    for (const feed of DR_RECONCILIATION_FEEDS) {
      const backupCut = backupFeedCuts[feed];
      const liveCut = restoredCutResult.liveCuts[feed];
      const override = normalizedFeedOverrides[feed];
      const unresolvedCount =
        override?.unresolvedCount ??
        (feed === 'actions'
          ? restoredCutResult.unresolvedUnknownDispatchCount
          : feed === 'request_resources'
            ? restoredCutResult.unresolvedUnknownTicketCount
            : 0);

      const backupShaValid = SHA256_HEX_REGEX.test(backupCut.sha256);
      const feedMatchesBackup = backupShaValid && liveCut.sha256 === backupCut.sha256;
      const postBackupRevsReconciled =
        feed === 'revocations_deletions' &&
        replayedPostBackupRevocationCount > 0 &&
        restoredResurrectedMemoryCount === 0 &&
        missingRevocationTombstoneIds.length === 0;

      let reconciled: boolean;
      let note = override?.note;
      if (!backupShaValid) {
        reconciled = false;
        note = note ?? `backup manifest feed cut sha256 for ${feed} is invalid`;
      } else if (override !== undefined) {
        reconciled = override.reconciled && override.sha256 === liveCut.sha256;
        if (override.reconciled && override.sha256 !== liveCut.sha256) {
          note = `reconciledFeedCuts.${feed}.sha256 does not match restored target cut`;
        }
      } else if (feedMatchesBackup || postBackupRevsReconciled) {
        reconciled = true;
      } else {
        reconciled = false;
        objectVerificationErrors.push(`restored_feed_mismatch:${feed}`);
        note = `restored feed ${feed} sha256 diverged from backup cut`;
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

    if (!hasVerifiedReconciliationBundle) {
      objectVerificationErrors.push('missing_verified_post_backup_reconciliation_bundle');
    }
    const priorOwnerRequiringConfirmation =
      authorityBefore.activeOwnerTargetId ??
      authorityBefore.pendingPriorOwnerFencingTargetId ??
      authorityAfterAdvance.pendingPriorOwnerFencingTargetId ??
      null;
    const priorActiveOwnerConfirmedFenced =
      priorOwnerRequiringConfirmation === null ||
      priorActiveOwnerFencedConfirmationRef !== null;
    if (!priorActiveOwnerConfirmedFenced) {
      objectVerificationErrors.push(
        `prior_active_owner_not_confirmed_fenced:${priorOwnerRequiringConfirmation}`,
      );
    }

    const restoreVerified =
      objectVerificationErrors.length === 0 &&
      missingRevocationTombstoneIds.length === 0 &&
      restoredResurrectedMemoryCount === 0;

    const guards: RecoveryGuards = {
      oldSiteFenced:
        fenceOldSite &&
        priorActiveOwnerConfirmedFenced &&
        restoredCutResult.activeUnfencedLeaseCount === 0 &&
        restoredCutResult.activeAgentTokenCount === 0,
      externalAnchorCurrent: externalAnchorEpoch >= minRequiredAnchorEpoch,
      objectsVerified: restoreVerified,
      currentPolicyVerified:
        hasVerifiedReconciliationBundle &&
        missingRevocationTombstoneIds.length === 0 &&
        restoredResurrectedMemoryCount === 0,
      occupancyReconciled: hasVerifiedReconciliationBundle && allFeedsReconciled,
      unknownIsolated: restoredCutResult.unisolatedInFlightDispatchCount === 0,
      approved: approvedFlag,
    };

    const readiness = evaluateRecoveryReadiness({
      backupRecoveryEpoch,
      priorRecoveryEpoch,
      externalAnchorEpoch,
      newRecoveryEpoch: finalRecoveryEpoch,
      guards,
      feeds: domainFeeds,
    });

    const restoredTargetDigest = sha256Canonical({
      targetId: input.restoreTarget.targetId,
      companyId: validCompanyId,
      backupSnapshotId: targetBackupId,
      newRecoveryEpoch: finalRecoveryEpoch,
      restoredTableCounts,
      replayedPostBackupRevocationCount,
      restoredFeedCuts: restoredCutResult.liveCuts,
    });
    const rtoMs = Math.max(0, Math.min(PG_INT4_MAX, Math.round(Date.now() - startedAtMs)));

    await targetClient.query(
      `INSERT INTO opc.recovery_drill (
         company_id, id, backup_snapshot_id, prior_recovery_epoch,
         external_anchor_epoch, new_recovery_epoch, stop_epoch_at_drill,
         restore_verified, restored_target_digest, rpo_ms, rto_ms,
         guards_json, feed_reconciliation_json, verdict,
         reconciliation_inventory_ref, executed_by_principal_id, created_at
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7,
         $8, $9, $10, $11,
         $12::jsonb, $13::jsonb, $14,
         $15, $16, $17::timestamptz
       )`,
      [
        validCompanyId,
        assignedDrillId,
        targetBackupId,
        priorRecoveryEpoch,
        externalAnchorEpoch,
        finalRecoveryEpoch,
        stopEpochAfterDrill,
        restoreVerified,
        restoredTargetDigest,
        rpoMs,
        rtoMs,
        canonicalizeJson(guards),
        canonicalizeJson(feedReconciliation),
        readiness.verdict,
        reconciliationInventoryRef,
        validActorId,
        nowIso,
      ],
    );

    finalView = {
      drillId: assignedDrillId,
      companyId: validCompanyId,
      backupSnapshotId: targetBackupId,
      priorRecoveryEpoch,
      externalAnchorEpoch,
      newRecoveryEpoch: finalRecoveryEpoch,
      stopEpochAfterDrill,
      rpoMs,
      rtoMs,
      guards,
      feedReconciliation,
      verdict: readiness.verdict,
      blockingReasons: readiness.blockingReasons,
      revokedLeaseCount,
      revokedAgentTokenCount,
      verifiedArtifactCount: restoredVerifiedArtifactCount,
      objectVerificationErrors,
      missingRevocationTombstoneIds,
      unresolvedUnknownDispatchCount: restoredCutResult.unresolvedUnknownDispatchCount,
      unresolvedUnknownTicketCount: restoredCutResult.unresolvedUnknownTicketCount,
      reconciliationInventoryRef,
      approvalRef,
      restoreVerified,
      restoredTargetId: input.restoreTarget.targetId,
      restoredTargetDigest,
      replayedPostBackupRevocationCount,
      sourceFencedPermanently: true,
      executedByPrincipalId: validActorId,
      createdAtIso: nowIso,
    };
  });

  if (input.onPhaseComplete !== undefined) {
    await input.onPhaseComplete('target_restored');
  }

  // Commit single-target handover ownership in external authority ONLY AFTER target tx commits cleanly!
  if (finalView.verdict === 'REARM_CANDIDATE' && finalView.restoreVerified) {
    await input.epochAnchor.commitHandoverOwner(
      validCompanyId,
      finalRecoveryEpoch,
      input.restoreTarget.targetId,
    );
    await input.restoreTarget.pool.query(
      `UPDATE opc.company_guard
       SET dr_handover_completed = true,
           updated_at = clock_timestamp()
       WHERE company_id = $1
         AND recovery_epoch = $2
         AND dr_handover_target_id = $3`,
      [validCompanyId, finalRecoveryEpoch, input.restoreTarget.targetId],
    );
  }

  return finalView;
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
            if (isPlainRecord(parsed) && Array.isArray(parsed['mediaAttachments'])) {
              for (const item of parsed['mediaAttachments']) {
                if (isPlainRecord(item) && typeof item['storageRef'] === 'string') {
                  backupStorageRefs.add(item['storageRef']);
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
                external_anchor_epoch, new_recovery_epoch, stop_epoch_at_drill,
                restore_verified, restored_target_digest, rpo_ms, rto_ms,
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
          stopEpochAfterDrill: parseSafeIntColumn(
            row.stop_epoch_at_drill,
            'recovery_drill.stop_epoch_at_drill',
          ),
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
          restoreVerified: row.restore_verified,
          restoredTargetId:
            typeof outboxMeta?.['restoredTargetId'] === 'string'
              ? outboxMeta['restoredTargetId']
              : null,
          restoredTargetDigest: row.restored_target_digest,
          replayedPostBackupRevocationCount: readSafeMetaInt(
            'replayedPostBackupRevocationCount',
            0,
          ),
          sourceFencedPermanently: outboxMeta?.['sourceFencedPermanently'] === true,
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
