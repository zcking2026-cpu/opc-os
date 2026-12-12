import { randomUUID } from 'node:crypto';
import {
  TASK_STATUSES,
  assertRunTransition,
  assertStepTransition,
  assertTaskTransition,
  hasActiveGrant,
  type RunStatus,
  type StepStatus,
  type TaskStatus,
} from '@opc/domain';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  envelopeId,
  leaseId,
  orgId,
  principalId,
  runId,
  stepId,
  taskId,
  type ActionId,
  type ApprovalId,
  type CompanyId,
  type EnvelopeId,
  type LeaseId,
  type OrgId,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';
import {
  CommandBus,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type LockedCommandTx,
} from '../bus.js';
import {
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
} from '../repositories/guard.js';
import {
  revokeStepApprovalsInTx,
  type StepExternalAttemptRef,
} from './actions.js';
import {
  normalizeWaitSpec,
  registerWaitInsideTx,
  type WaitKind,
  type WaitRegistrationState,
} from './waits.js';

export const EXECUTION_TIERS = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const;
export type ExecutionTier = (typeof EXECUTION_TIERS)[number];

export const STEP_FALLBACK_POLICIES = ['BLOCK', 'REASSIGN_QUALIFIED'] as const;
export type StepFallbackPolicy = (typeof STEP_FALLBACK_POLICIES)[number];

export const STEP_VERIFICATION_VERDICTS = ['PASS', 'RETRY', 'FAIL'] as const;
export type StepVerificationVerdict = (typeof STEP_VERIFICATION_VERDICTS)[number];

const DEFAULT_LEASE_TTL_MS = 30_000;
const PG_INT4_MIN = -2_147_483_648;
const PG_INT4_MAX = 2_147_483_647;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_STRING_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_PLAN_VERSION_METADATA_KEY = '_opcStepPlanVersion';
const ANALYZE_SOURCES_MAX_SOURCES = 20;
const ANALYZE_SOURCES_MAX_ATTACHMENT_IDS = 20;
const ANALYZE_SOURCES_MAX_DIMENSIONS = 12;
const ANALYZE_SOURCES_MIN_EXCERPT_CHARS = 40;
const ANALYZE_SOURCES_MAX_EXCERPT_CHARS = 600;
const MATERIALS_MAX_ATTACHMENT_IDS = 32;
const MATERIALS_MIN_CHARS_PER_FILE = 200;
const MATERIALS_MAX_CHARS_PER_FILE = 65_536;
const TEXT_SINGLE_ARG_KEYS: ReadonlySet<string> = new Set(['text']);
const ANALYZE_SOURCES_ARG_KEYS: ReadonlySet<string> = new Set([
  'sources',
  'attachmentIds',
  'dimensions',
  'maxExcerptChars',
]);
const ANALYZE_SOURCE_ENTRY_KEYS: ReadonlySet<string> = new Set(['id', 'title', 'text']);
const MATERIALS_LIST_AND_READ_ARG_KEYS: ReadonlySet<string> = new Set([
  'attachmentIds',
  'maxCharsPerFile',
]);

export interface T0ToolValidationContext {
  readonly stepKey: string;
  readonly toolName: string;
  readonly fieldPrefix: string;
  readonly allowAttachmentBackedT0: boolean;
}

export type T0ToolArgValidator = (
  args: Readonly<Record<string, unknown>>,
  context: T0ToolValidationContext,
) => void;

export type T0ToolValidatorRegistry =
  | ReadonlyMap<string, T0ToolArgValidator>
  | Readonly<Record<string, T0ToolArgValidator>>;

function assertSha256Hex(rawHash: string, field: string): string {
  if (typeof rawHash !== 'string' || !SHA256_HEX_PATTERN.test(rawHash)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must be a 64-character lowercase SHA-256 hex digest`,
      { field, value: rawHash },
    );
  }
  return rawHash;
}

export interface CreateTaskStepInput {
  readonly stepId?: StepId;
  readonly stepKey: string;
  readonly title?: string;
  readonly executionTier?: ExecutionTier;
  readonly capabilityRef?: string | null;
  readonly input?: Record<string, unknown>;
  readonly maxRetries?: number;
  readonly assignedPrincipalId?: PrincipalId | null;
  readonly envelopeId?: EnvelopeId | null;
  readonly dependsOnStepKeys?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly requiredRoleRef?: string | null;
  readonly fallbackPolicy?: StepFallbackPolicy;
  readonly acceptanceCriteria?: readonly string[];
}

export interface CreateTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId?: TaskId;
  readonly orgId?: OrgId | null;
  readonly businessScope?: string | null;
  readonly title: string;
  readonly goal?: string;
  readonly acceptanceCriteria?: readonly unknown[];
  readonly envelopeId?: EnvelopeId | null;
  readonly priority?: number;
  readonly metadata?: Record<string, unknown>;
  readonly steps: readonly CreateTaskStepInput[];
  readonly requireValidT0Binding?: boolean | undefined;
  readonly allowAttachmentBackedT0?: boolean | undefined;
  readonly extraT0ToolValidators?: T0ToolValidatorRegistry | undefined;
}

export interface CreatedStepSummary {
  readonly stepId: StepId;
  readonly stepKey: string;
  readonly title: string;
  readonly executionTier: ExecutionTier;
  readonly capabilityRef: string | null;
  readonly input: Record<string, unknown>;
  readonly status: StepStatus;
  readonly epoch: number;
  readonly maxRetries: number;
  readonly retryCount: number;
  readonly assignedPrincipalId: PrincipalId | null;
  readonly envelopeId: EnvelopeId | null;
  readonly dependsOnStepKeys: readonly string[];
  readonly planVersion: number;
  readonly inActivePlan: boolean;
  readonly requiredCapabilities: readonly string[];
  readonly requiredRoleRef: string | null;
  readonly fallbackPolicy: StepFallbackPolicy;
  readonly acceptanceCriteria: readonly string[];
}

export interface CreateTaskResult {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId | null;
  readonly businessScope: string | null;
  readonly createdByPrincipalId: PrincipalId;
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly unknown[];
  readonly status: TaskStatus;
  readonly envelopeId: EnvelopeId | null;
  readonly priority: number;
  readonly planVersion: number;
  readonly version: number;
  readonly steps: readonly CreatedStepSummary[];
}

export interface TransitionTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId: TaskId;
  readonly targetStatus: TaskStatus;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
  readonly reason?: string;
}

export interface TransitionTaskResult {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly fromStatus: TaskStatus;
  readonly status: TaskStatus;
  readonly version: number;
  readonly completedAt: string | null;
}

export interface StepCheckpointView {
  readonly checkpointId: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly seqNo: string;
  readonly payload: Record<string, unknown>;
  readonly artifactId: string | null;
  readonly createdAt: string;
}

export type ClaimStepMode = 'execution' | 'pre_claim_setup';

export interface ClaimStepInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly stepId: StepId;
  readonly idempotencyKey: string;
  readonly leaseTtlMs?: number;
  readonly claimMode?: ClaimStepMode | undefined;
  readonly canaryRolloutId?: string | null;
  readonly canaryWorkerEpoch?: number | null;
  readonly executedReleaseHash?: string | null | undefined;
  readonly executedArtifactRef?: string | null | undefined;
  readonly canaryProposalId?: string | null | undefined;
  readonly expectedPlanVersion?: number | undefined;
  readonly expectedStepVersion?: number | undefined;
}

export interface ClaimStepResult {
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly anchorId: string;
  readonly anchorSequence: string;
  readonly fencingEpoch: number;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly attemptNo: number;
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly expiresAt: string;
  readonly executionTier: ExecutionTier;
  readonly capabilityRef: string | null;
  readonly stepInput: Record<string, unknown>;
  readonly latestCheckpoint: StepCheckpointView | null;
  readonly canaryRolloutId: string | null;
  readonly canaryWorkerEpoch: number | null;
  readonly executedReleaseHash: string | null;
  readonly executedArtifactRef: string | null;
  readonly canaryProposalId: string | null;
}

export interface StepOutcomeBaseInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly idempotencyKey: string;
}

export interface HeartbeatOutcomeInput extends StepOutcomeBaseInput {
  readonly kind: 'heartbeat';
  readonly leaseTtlMs?: number;
  readonly markExecutionStarted?: boolean | undefined;
}

export interface CheckpointOutcomeInput extends StepOutcomeBaseInput {
  readonly kind: 'checkpoint';
  readonly payload: Record<string, unknown>;
  readonly artifactId?: string | null;
}

export interface RegisterWaitOutcomeInput extends StepOutcomeBaseInput {
  readonly kind: 'register_wait';
  readonly anchorId: string;
  readonly anchorSequence: bigint | number | string;
  readonly waitKind: WaitKind;
  readonly matchEventType?: string;
  readonly matchCorrelationKey?: string | null;
  readonly deadlineMs?: number;
  readonly deadlineAtIso?: string;
  readonly checkpointPayload?: Record<string, unknown>;
  readonly checkpointArtifactId?: string | null;
}

export interface SubmitResultOutcomeInput extends StepOutcomeBaseInput {
  readonly kind: 'submit_result';
  readonly output?: Record<string, unknown>;
  readonly artifactId?: string | null;
}

export interface ClarificationOutcomeInput extends StepOutcomeBaseInput {
  readonly kind: 'request_clarification';
  readonly anchorId: string;
  readonly anchorSequence: bigint | number | string;
  readonly threadId?: string | null;
  readonly question: string;
  readonly rationale: string;
  readonly options?: readonly string[];
  readonly requiredMaterials?: readonly string[];
  readonly resumeHint?: string;
  readonly correlationKey?: string | undefined;
  readonly deadlineMs?: number;
  readonly checkpointPayload?: Record<string, unknown>;
  readonly checkpointArtifactId?: string | null;
}

export type SubmitStepOutcomeInput =
  | HeartbeatOutcomeInput
  | CheckpointOutcomeInput
  | RegisterWaitOutcomeInput
  | SubmitResultOutcomeInput
  | ClarificationOutcomeInput;

export interface HeartbeatOutcomeResult {
  readonly kind: 'heartbeat';
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly expiresAt: string;
  readonly lastHeartbeatAt: string;
}

export interface CheckpointOutcomeResult {
  readonly kind: 'checkpoint';
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly checkpointId: string;
  readonly seqNo: string;
  readonly artifactId: string | null;
  readonly createdAt: string;
}

export interface RegisterWaitOutcomeResult {
  readonly kind: 'register_wait';
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly waitId: string;
  readonly anchorId: string;
  readonly anchorSequence: string;
  readonly waitKind: WaitKind;
  readonly waitState: WaitRegistrationState;
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly matchedEventId: string | null;
  readonly wokenImmediately: boolean;
  readonly deadlineAt: string | null;
  readonly checkpointId: string | null;
}

export interface SubmitResultOutcomeResult {
  readonly kind: 'submit_result';
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly stepResultId: string;
  readonly verdict: 'PENDING';
  readonly stepStatus: StepStatus;
  readonly taskStatus: TaskStatus;
  readonly artifactId: string | null;
}

export interface ClarificationOutcomeResult {
  readonly kind: 'request_clarification';
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly planVersion: number;
  readonly clarificationId: string;
  readonly waitId: string;
  readonly waitState: WaitRegistrationState;
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly correlationKey: string;
  readonly checkpointId: string | null;
}

export type SubmitStepOutcomeResult =
  | HeartbeatOutcomeResult
  | CheckpointOutcomeResult
  | RegisterWaitOutcomeResult
  | SubmitResultOutcomeResult
  | ClarificationOutcomeResult;

export interface VerifyStepInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly stepId: StepId;
  readonly verdict: StepVerificationVerdict;
  readonly evidenceRef: string;
  readonly notes?: string;
  readonly expectedResultId?: string;
  readonly idempotencyKey: string;
}

export interface VerifyStepResult {
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly stepResultId: string;
  readonly verdict: StepVerificationVerdict;
  readonly stepStatus: StepStatus;
  readonly runStatus: RunStatus;
  readonly taskStatus: TaskStatus;
  readonly verifierPrincipalId: PrincipalId;
  readonly evidenceRef: string;
  readonly verifiedAt: string;
}

export interface TaskStepView {
  readonly stepId: StepId;
  readonly stepKey: string;
  readonly title: string;
  readonly executionTier: ExecutionTier;
  readonly capabilityRef: string | null;
  readonly input: Record<string, unknown>;
  readonly status: StepStatus;
  readonly epoch: number;
  readonly maxRetries: number;
  readonly retryCount: number;
  readonly assignedPrincipalId: PrincipalId | null;
  readonly envelopeId: EnvelopeId | null;
  readonly version: number;
  readonly dependsOnStepIds: readonly StepId[];
  readonly planVersion?: number;
  readonly inActivePlan?: boolean;
  readonly requiredCapabilities?: readonly string[];
  readonly requiredRoleRef?: string | null;
  readonly fallbackPolicy?: StepFallbackPolicy;
  readonly acceptanceCriteria?: readonly string[];
  readonly blockedReason?: string | null;
}

export interface TaskSummaryView {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId | null;
  readonly businessScope: string | null;
  readonly createdByPrincipalId: PrincipalId;
  readonly title: string;
  readonly goal: string;
  readonly acceptanceCriteria: readonly unknown[];
  readonly status: TaskStatus;
  readonly envelopeId: EnvelopeId | null;
  readonly priority: number;
  readonly planVersion: number;
  readonly paused?: boolean;
  readonly pausedReason?: string | null;
  readonly pausedAt?: string | null;
  readonly blockedReason?: string | null;
  readonly metadata: Record<string, unknown>;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface TaskDetailView extends TaskSummaryView {
  readonly steps: readonly TaskStepView[];
}

interface NormalizedStepDef {
  readonly stepId: StepId | null;
  readonly stepKey: string;
  readonly title: string;
  readonly executionTier: ExecutionTier;
  readonly capabilityRef: string | null;
  readonly input: Record<string, unknown>;
  readonly inputJson: string;
  readonly maxRetries: number;
  readonly assignedPrincipalId: PrincipalId | null;
  readonly envelopeId: EnvelopeId | null;
  readonly dependsOnStepKeys: readonly string[];
  readonly requiredCapabilities: readonly string[];
  readonly requiredRoleRef: string | null;
  readonly fallbackPolicy: StepFallbackPolicy;
  readonly acceptanceCriteria: readonly string[];
}

interface RawLeaseAuthRow {
  readonly id: string;
  readonly company_id: string;
  readonly task_id: string;
  readonly step_id: string;
  readonly run_id: string;
  readonly worker_principal_id: string;
  readonly epoch: string | number;
  readonly stop_epoch: string | number;
  readonly recovery_epoch: string | number;
  readonly active: boolean;
  readonly revoked: boolean;
  readonly expires_at: Date | string;
  readonly step_epoch: string | number;
}

interface RawCheckpointRow {
  readonly id: string;
  readonly task_id: string;
  readonly step_id: string;
  readonly run_id: string;
  readonly lease_id: string;
  readonly seq_no: string | number;
  readonly payload_json: Record<string, unknown>;
  readonly artifact_id: string | null;
  readonly created_at: Date | string;
}

interface RawTaskSummaryRow {
  readonly id: string;
  readonly company_id: string;
  readonly org_id: string | null;
  readonly business_scope: string | null;
  readonly created_by_principal_id: string;
  readonly title: string;
  readonly goal: string;
  readonly acceptance_criteria: unknown[];
  readonly status: TaskStatus;
  readonly envelope_id: string | null;
  readonly priority: number;
  readonly plan_version: number;
  readonly paused: boolean;
  readonly paused_reason: string | null;
  readonly paused_at: Date | string | null;
  readonly blocked_reason: string | null;
  readonly metadata_json: Record<string, unknown>;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly completed_at: Date | string | null;
}

const TASK_SUMMARY_COLUMNS = `
  id, company_id, org_id, business_scope, created_by_principal_id, title, goal,
  acceptance_criteria, status, envelope_id, priority, plan_version,
  paused, paused_reason, paused_at, blocked_reason,
  metadata_json, version, created_at, updated_at, completed_at
`;

const ACTIVE_CANARY_EXECUTION_STATUSES = new Set([
  'CANARY_ACTIVE',
  'EXPANDING',
  'PROMOTED',
]);

/**
 * Effect-boundary canary worker epoch fence executed inside a PostgreSQL commit transaction.
 * Locks `opc.canary_rollout_state` `FOR SHARE` and rejects stale or rolled-back/halted/quarantined
 * canary workers with `OpcError('FENCING_EPOCH_STALE')`.
 */
export async function assertCanaryWorkerEpochActiveInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  rolloutId: string,
  workerEpoch: number,
): Promise<void> {
  const validCompanyId = companyId(targetCompanyId);
  const validRolloutId = assertUuidString(rolloutId, 'canaryRolloutId');
  const validWorkerEpoch = assertPositiveSafeInt(workerEpoch, 'canaryWorkerEpoch');

  const regRes = await client.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.canary_rollout_state')::text AS exists`,
  );
  if (regRes.rows[0]?.exists === null || regRes.rows[0]?.exists === undefined) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      'Canary rollout state table is unavailable for canary worker fencing',
      { rolloutId: validRolloutId, workerEpoch: validWorkerEpoch },
    );
  }

  const res = await client.query<{
    readonly status: string;
    readonly fenced_worker_epoch: string | number;
  }>(
    `SELECT status, fenced_worker_epoch
     FROM opc.canary_rollout_state
     WHERE company_id = $1 AND id = $2
     FOR SHARE`,
    [validCompanyId, validRolloutId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary rollout ${validRolloutId} not found for company`,
      { rolloutId: validRolloutId, workerEpoch: validWorkerEpoch },
    );
  }

  const currentFencedEpoch = parseSafeIntColumn(
    row.fenced_worker_epoch,
    'canary_rollout_state.fenced_worker_epoch',
  );
  if (
    !ACTIVE_CANARY_EXECUTION_STATUSES.has(row.status) ||
    validWorkerEpoch < currentFencedEpoch
  ) {
    throw new OpcError(
      'FENCING_EPOCH_STALE',
      `Canary worker epoch ${validWorkerEpoch} is fenced by rollout ${validRolloutId} (status=${row.status}, fenced_worker_epoch=${currentFencedEpoch})`,
      {
        rolloutId: validRolloutId,
        workerEpoch: validWorkerEpoch,
        rolloutStatus: row.status,
        fencedWorkerEpoch: currentFencedEpoch,
      },
    );
  }
}

function mapTaskSummaryRow(row: RawTaskSummaryRow): TaskSummaryView {
  return {
    taskId: taskId(row.id),
    companyId: companyId(row.company_id),
    orgId: row.org_id !== null ? orgId(row.org_id) : null,
    businessScope: row.business_scope,
    createdByPrincipalId: principalId(row.created_by_principal_id),
    title: row.title,
    goal: row.goal,
    acceptanceCriteria: Array.isArray(row.acceptance_criteria) ? row.acceptance_criteria : [],
    status: row.status,
    envelopeId: row.envelope_id !== null ? envelopeId(row.envelope_id) : null,
    priority: row.priority,
    planVersion: row.plan_version,
    paused: row.paused === true,
    pausedReason: row.paused_reason ?? null,
    pausedAt:
      row.paused_at !== null && row.paused_at !== undefined
        ? parseTimestampColumn(row.paused_at, 'task.paused_at').iso
        : null,
    blockedReason: row.blocked_reason ?? null,
    metadata: row.metadata_json,
    version: parseSafeIntColumn(row.version, 'task.version'),
    createdAt: parseTimestampColumn(row.created_at, 'task.created_at').iso,
    updatedAt: parseTimestampColumn(row.updated_at, 'task.updated_at').iso,
    completedAt:
      row.completed_at !== null
        ? parseTimestampColumn(row.completed_at, 'task.completed_at').iso
        : null,
  };
}

function buildStepCheckpointedEvent(params: {
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly checkpoint: StepCheckpointView;
}): CommandOutboxEventInput {
  return {
    eventType: 'step.checkpointed',
    aggregateType: 'step',
    aggregateId: params.stepId,
    correlationKey: params.stepId,
    payload: {
      taskId: params.taskId,
      stepId: params.stepId,
      runId: params.runId,
      leaseId: params.leaseId,
      checkpointId: params.checkpoint.checkpointId,
      seqNo: params.checkpoint.seqNo,
      artifactId: params.checkpoint.artifactId,
    },
  };
}

function assertSignedInt32(value: number, field: string): number {
  if (!Number.isInteger(value) || value < PG_INT4_MIN || value > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 32-bit signed integer`, {
      field,
      value,
    });
  }
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeStringArrayField(raw: unknown, field: string): readonly string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  const result: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a non-empty string`, {
        field,
        index: i,
      });
    }
    result.push(item.trim());
  }
  return result;
}

function parseJsonStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter((v): v is string => typeof v === 'string');
}

function normalizeFallbackPolicy(raw: unknown, field: string): StepFallbackPolicy {
  if (raw === undefined) {
    return 'BLOCK';
  }
  if (raw !== 'BLOCK' && raw !== 'REASSIGN_QUALIFIED') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must be BLOCK or REASSIGN_QUALIFIED`,
      { field, value: raw },
    );
  }
  return raw;
}

function validateStepInputArguments(inputObj: Record<string, unknown>, field: string): void {
  if ('arguments' in inputObj && inputObj['arguments'] !== undefined) {
    if (!isPlainRecord(inputObj['arguments'])) {
      throw new OpcError('VALIDATION_ERROR', `${field}.arguments must be a plain object`, {
        field,
      });
    }
    canonicalizeJson(inputObj['arguments']);
  }
}

function resolveExtraT0ToolValidator(
  registry: T0ToolValidatorRegistry | undefined,
  toolName: string,
): T0ToolArgValidator | undefined {
  if (registry === undefined || registry === null) {
    return undefined;
  }
  if (registry instanceof Map) {
    const candidate: unknown = registry.get(toolName);
    return typeof candidate === 'function' ? (candidate as T0ToolArgValidator) : undefined;
  }
  if (isPlainRecord(registry) && Object.hasOwn(registry, toolName)) {
    const candidate: unknown = (registry as Readonly<Record<string, unknown>>)[toolName];
    return typeof candidate === 'function' ? (candidate as T0ToolArgValidator) : undefined;
  }
  return undefined;
}

function assertStrictObjectKeys(
  obj: Readonly<Record<string, unknown>>,
  allowedKeys: ReadonlySet<string>,
  context: {
    readonly stepKey: string;
    readonly toolName: string;
    readonly field: string;
    readonly objectLabel?: string;
  },
): void {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `T0 step "${context.stepKey}" (${context.toolName}) ${context.objectLabel ?? 'arguments'} contains unexpected field "${key}"`,
        {
          stepKey: context.stepKey,
          toolName: context.toolName,
          field: `${context.field}.${key}`,
          unexpectedKey: key,
        },
      );
    }
  }
}

function assertValidUuidArrayField(
  raw: unknown,
  field: string,
  bounds?: { readonly minItems?: number; readonly maxItems?: number },
): void {
  if (!Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of UUID strings`, {
      field,
    });
  }
  if (bounds?.minItems !== undefined && raw.length < bounds.minItems) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must contain at least ${bounds.minItems} UUID item(s)`,
      { field, minItems: bounds.minItems, actualLength: raw.length },
    );
  }
  if (bounds?.maxItems !== undefined && raw.length > bounds.maxItems) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `${field} must contain at most ${bounds.maxItems} UUID item(s)`,
      { field, maxItems: bounds.maxItems, actualLength: raw.length },
    );
  }
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (typeof item !== 'string' || !Object.hasOwn(raw, i) || !UUID_STRING_PATTERN.test(item)) {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a valid UUID string`, {
        field,
        index: i,
      });
    }
  }
}

/**
 * Resolves effective deterministic T0 tool name and argument object matching `AgentHarness.resolveT0ToolRequest`
 * and validates them strictly against the built-in deterministic T0 schema registry.
 */
function resolveEffectiveT0Binding(
  stepKey: string,
  capabilityRef: string | null,
  inputObj: Record<string, unknown>,
  fieldPrefix: string,
): {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
} {
  if (!isPlainRecord(inputObj)) {
    throw new OpcError('VALIDATION_ERROR', `${fieldPrefix}.input must be a plain object`, {
      stepKey,
    });
  }
  validateStepInputArguments(inputObj, `${fieldPrefix}.input`);
  const capToolName = capabilityRef !== null ? capabilityRef.trim() : '';
  const rawToolName = inputObj['toolName'];
  let inputToolName = '';
  if (rawToolName !== undefined) {
    if (typeof rawToolName !== 'string' || rawToolName.trim().length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `${fieldPrefix}.input.toolName must be a non-empty string when provided`,
        { stepKey },
      );
    }
    inputToolName = rawToolName.trim();
  }
  if (capToolName.length > 0 && inputToolName.length > 0 && capToolName !== inputToolName) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `T0 step "${stepKey}" has conflicting capabilityRef ("${capToolName}") and input.toolName ("${inputToolName}")`,
      { stepKey, capabilityRef: capToolName, inputToolName },
    );
  }
  const toolName = capToolName.length > 0 ? capToolName : inputToolName;
  if (toolName.length === 0) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `T0 step "${stepKey}" requires capabilityRef or input.toolName`,
      { stepKey },
    );
  }

  if ('arguments' in inputObj && inputObj['arguments'] !== undefined) {
    return {
      toolName,
      args: inputObj['arguments'] as Record<string, unknown>,
    };
  }
  const { toolName: _ignoredToolName, ...restArgs } = inputObj;
  return {
    toolName,
    args: restArgs,
  };
}

export const CORE_T0_TOOL_VALIDATORS: ReadonlyMap<string, T0ToolArgValidator> = new Map<
  string,
  T0ToolArgValidator
>([
  [
    'text.dedupe_lines',
    (args, context) => {
      assertStrictObjectKeys(args, TEXT_SINGLE_ARG_KEYS, {
        stepKey: context.stepKey,
        toolName: context.toolName,
        field: `${context.fieldPrefix}.input`,
      });
      if (typeof args['text'] !== 'string') {
        throw new OpcError(
          'VALIDATION_ERROR',
          `T0 step "${context.stepKey}" (${context.toolName}) requires a string "text" argument`,
          {
            stepKey: context.stepKey,
            toolName: context.toolName,
            field: `${context.fieldPrefix}.input`,
          },
        );
      }
    },
  ],
  [
    'text.analyze_sources',
    (args, context) => {
      if (
        !context.allowAttachmentBackedT0 &&
        Object.hasOwn(args, 'attachmentIds') &&
        args['attachmentIds'] !== undefined
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Raw task creation does not bind attachments; provide inline sources for text.analyze_sources or upload materials in Founder Workspace',
          {
            stepKey: context.stepKey,
            toolName: context.toolName,
            field: `${context.fieldPrefix}.input.attachmentIds`,
          },
        );
      }
      assertStrictObjectKeys(args, ANALYZE_SOURCES_ARG_KEYS, {
        stepKey: context.stepKey,
        toolName: context.toolName,
        field: `${context.fieldPrefix}.input`,
      });

      const rawSources = args['sources'];
      const rawAttachmentIds = args['attachmentIds'];
      const rawDimensions = args['dimensions'];
      const rawMaxExcerptChars = args['maxExcerptChars'];

      if (rawSources !== undefined) {
        if (
          !Array.isArray(rawSources) ||
          rawSources.length < 1 ||
          rawSources.length > ANALYZE_SOURCES_MAX_SOURCES
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `T0 step "${context.stepKey}" (text.analyze_sources) "sources" must be an array of 1..${ANALYZE_SOURCES_MAX_SOURCES} source entries`,
            {
              stepKey: context.stepKey,
              toolName: context.toolName,
              field: `${context.fieldPrefix}.input.sources`,
            },
          );
        }
        for (let i = 0; i < rawSources.length; i += 1) {
          const entry = rawSources[i];
          if (!Object.hasOwn(rawSources, i) || !isPlainRecord(entry)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `T0 step "${context.stepKey}" (text.analyze_sources) sources[${i}] must be a plain object`,
              { stepKey: context.stepKey, toolName: context.toolName, index: i },
            );
          }
          assertStrictObjectKeys(entry, ANALYZE_SOURCE_ENTRY_KEYS, {
            stepKey: context.stepKey,
            toolName: context.toolName,
            field: `${context.fieldPrefix}.input.sources[${i}]`,
            objectLabel: `sources[${i}]`,
          });
          if (typeof entry['id'] !== 'string' || entry['id'].trim().length === 0) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `T0 step "${context.stepKey}" (text.analyze_sources) sources[${i}].id must be a non-empty string`,
              {
                stepKey: context.stepKey,
                toolName: context.toolName,
                index: i,
                field: `${context.fieldPrefix}.input.sources[${i}].id`,
              },
            );
          }
          if (typeof entry['title'] !== 'string' || entry['title'].trim().length === 0) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `T0 step "${context.stepKey}" (text.analyze_sources) sources[${i}].title must be a non-empty string`,
              {
                stepKey: context.stepKey,
                toolName: context.toolName,
                index: i,
                field: `${context.fieldPrefix}.input.sources[${i}].title`,
              },
            );
          }
          if (typeof entry['text'] !== 'string' || entry['text'].length === 0) {
            throw new OpcError(
              'VALIDATION_ERROR',
              `T0 step "${context.stepKey}" (text.analyze_sources) sources[${i}].text must be a non-empty string`,
              {
                stepKey: context.stepKey,
                toolName: context.toolName,
                index: i,
                field: `${context.fieldPrefix}.input.sources[${i}].text`,
              },
            );
          }
        }
      }

      if (rawAttachmentIds !== undefined) {
        assertValidUuidArrayField(rawAttachmentIds, `${context.fieldPrefix}.input.attachmentIds`, {
          minItems: 1,
          maxItems: ANALYZE_SOURCES_MAX_ATTACHMENT_IDS,
        });
      }

      const hasSources = Array.isArray(rawSources) && rawSources.length > 0;
      const hasAttachmentIds =
        Array.isArray(rawAttachmentIds) && rawAttachmentIds.length > 0;
      if (!hasSources && !hasAttachmentIds) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `T0 step "${context.stepKey}" (text.analyze_sources) requires a non-empty "sources" or "attachmentIds" array`,
          {
            stepKey: context.stepKey,
            toolName: context.toolName,
            field: `${context.fieldPrefix}.input`,
          },
        );
      }

      if (
        !Array.isArray(rawDimensions) ||
        rawDimensions.length < 1 ||
        rawDimensions.length > ANALYZE_SOURCES_MAX_DIMENSIONS
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `T0 step "${context.stepKey}" (text.analyze_sources) requires a "dimensions" array of 1..${ANALYZE_SOURCES_MAX_DIMENSIONS} non-empty strings`,
          {
            stepKey: context.stepKey,
            toolName: context.toolName,
            field: `${context.fieldPrefix}.input.dimensions`,
          },
        );
      }
      normalizeStringArrayField(rawDimensions, `${context.fieldPrefix}.input.dimensions`);

      if (rawMaxExcerptChars !== undefined) {
        if (
          typeof rawMaxExcerptChars !== 'number' ||
          !Number.isInteger(rawMaxExcerptChars) ||
          rawMaxExcerptChars < ANALYZE_SOURCES_MIN_EXCERPT_CHARS ||
          rawMaxExcerptChars > ANALYZE_SOURCES_MAX_EXCERPT_CHARS
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `T0 step "${context.stepKey}" (text.analyze_sources) maxExcerptChars must be an integer between ${ANALYZE_SOURCES_MIN_EXCERPT_CHARS} and ${ANALYZE_SOURCES_MAX_EXCERPT_CHARS}`,
            {
              stepKey: context.stepKey,
              toolName: context.toolName,
              field: `${context.fieldPrefix}.input.maxExcerptChars`,
            },
          );
        }
      }
    },
  ],
  [
    'materials.list_and_read',
    (args, context) => {
      if (
        !context.allowAttachmentBackedT0 &&
        Object.hasOwn(args, 'attachmentIds') &&
        args['attachmentIds'] !== undefined
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Raw task creation does not bind attachments; upload materials in Founder Workspace to pass attachmentIds to materials.list_and_read',
          {
            stepKey: context.stepKey,
            toolName: context.toolName,
            field: `${context.fieldPrefix}.input.attachmentIds`,
          },
        );
      }
      assertStrictObjectKeys(args, MATERIALS_LIST_AND_READ_ARG_KEYS, {
        stepKey: context.stepKey,
        toolName: context.toolName,
        field: `${context.fieldPrefix}.input`,
      });
      if (args['attachmentIds'] !== undefined) {
        assertValidUuidArrayField(
          args['attachmentIds'],
          `${context.fieldPrefix}.input.attachmentIds`,
          {
            maxItems: MATERIALS_MAX_ATTACHMENT_IDS,
          },
        );
      }
      if (args['maxCharsPerFile'] !== undefined) {
        const maxCharsPerFile = args['maxCharsPerFile'];
        if (
          typeof maxCharsPerFile !== 'number' ||
          !Number.isInteger(maxCharsPerFile) ||
          maxCharsPerFile < MATERIALS_MIN_CHARS_PER_FILE ||
          maxCharsPerFile > MATERIALS_MAX_CHARS_PER_FILE
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `T0 step "${context.stepKey}" (materials.list_and_read) maxCharsPerFile must be an integer between ${MATERIALS_MIN_CHARS_PER_FILE} and ${MATERIALS_MAX_CHARS_PER_FILE}`,
            {
              stepKey: context.stepKey,
              toolName: context.toolName,
              field: `${context.fieldPrefix}.input.maxCharsPerFile`,
            },
          );
        }
      }
    },
  ],
]);

function assertValidT0StepBinding(
  stepKey: string,
  capabilityRef: string | null,
  inputObj: Record<string, unknown>,
  fieldPrefix: string,
  extraT0ToolValidators?: T0ToolValidatorRegistry | undefined,
  allowAttachmentBackedT0 = true,
): void {
  const { toolName, args } = resolveEffectiveT0Binding(
    stepKey,
    capabilityRef,
    inputObj,
    fieldPrefix,
  );
  const validator =
    CORE_T0_TOOL_VALIDATORS.get(toolName) ??
    resolveExtraT0ToolValidator(extraT0ToolValidators, toolName);
  if (validator === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `T0 step "${stepKey}" references unregistered or non-deterministic tool "${toolName}"`,
      { stepKey, toolName, field: `${fieldPrefix}.capabilityRef` },
    );
  }
  validator(args, {
    stepKey,
    toolName,
    fieldPrefix,
    allowAttachmentBackedT0,
  });
}

function normalizeStepDefs(
  rawSteps: readonly CreateTaskStepInput[],
  options?: {
    readonly requireValidT0Binding?: boolean | undefined;
    readonly allowAttachmentBackedT0?: boolean | undefined;
    readonly extraT0ToolValidators?: T0ToolValidatorRegistry | undefined;
    readonly allowEmpty?: boolean;
    readonly fieldPrefix?: string;
  },
): readonly NormalizedStepDef[] {
  if (!Array.isArray(rawSteps)) {
    throw new OpcError('VALIDATION_ERROR', 'steps must be an array');
  }
  if (rawSteps.length === 0) {
    if (options?.allowEmpty === true) {
      return [];
    }
    throw new OpcError('VALIDATION_ERROR', 'Task must declare at least one step');
  }

  const fieldPrefix = options?.fieldPrefix ?? 'steps';
  const requireValidT0Binding = options?.requireValidT0Binding ?? true;
  const seenKeys = new Set<string>();
  const seenIds = new Set<StepId>();
  const normalized: NormalizedStepDef[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i]!;
    const stepKey = assertNonEmptyText(raw.stepKey, `${fieldPrefix}[${i}].stepKey`);
    if (seenKeys.has(stepKey)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate stepKey "${stepKey}"`, { stepKey });
    }
    seenKeys.add(stepKey);

    let explicitStepId: StepId | null = null;
    if (raw.stepId !== undefined) {
      explicitStepId = stepId(raw.stepId);
      if (seenIds.has(explicitStepId)) {
        throw new OpcError('VALIDATION_ERROR', `Duplicate stepId "${explicitStepId}"`, {
          stepId: explicitStepId,
        });
      }
      seenIds.add(explicitStepId);
    }

    const title = raw.title !== undefined ? raw.title.trim() : '';
    const capabilityRef =
      raw.capabilityRef !== undefined && raw.capabilityRef !== null
        ? assertNonEmptyText(raw.capabilityRef, `${fieldPrefix}[${i}].capabilityRef`)
        : null;

    const inputObj = raw.input ?? {};
    const tier = raw.executionTier ?? 'T1';
    if (!EXECUTION_TIERS.includes(tier)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid executionTier "${String(tier)}"`, {
        stepKey,
        executionTier: tier,
      });
    }

    const inputJson = serializeJsonObject(inputObj, `${fieldPrefix}[${i}].input`);
    validateStepInputArguments(inputObj, `${fieldPrefix}[${i}].input`);
    if (requireValidT0Binding && tier === 'T0') {
      assertValidT0StepBinding(
        stepKey,
        capabilityRef,
        inputObj,
        `${fieldPrefix}[${i}]`,
        options?.extraT0ToolValidators,
        options?.allowAttachmentBackedT0 ?? true,
      );
    }

    const maxRetries =
      raw.maxRetries !== undefined
        ? assertNonNegativePgInt32(raw.maxRetries, `${fieldPrefix}[${i}].maxRetries`)
        : 3;

    const assignedPrincipalId =
      raw.assignedPrincipalId !== undefined && raw.assignedPrincipalId !== null
        ? principalId(raw.assignedPrincipalId)
        : null;
    const stepEnvelopeId =
      raw.envelopeId !== undefined && raw.envelopeId !== null ? envelopeId(raw.envelopeId) : null;

    const requiredCapabilities = normalizeStringArrayField(
      raw.requiredCapabilities,
      `${fieldPrefix}[${i}].requiredCapabilities`,
    );
    const requiredRoleRef =
      raw.requiredRoleRef !== undefined && raw.requiredRoleRef !== null
        ? assertNonEmptyText(raw.requiredRoleRef, `${fieldPrefix}[${i}].requiredRoleRef`)
        : null;
    const fallbackPolicy = normalizeFallbackPolicy(
      raw.fallbackPolicy,
      `${fieldPrefix}[${i}].fallbackPolicy`,
    );
    const acceptanceCriteria = normalizeStringArrayField(
      raw.acceptanceCriteria,
      `${fieldPrefix}[${i}].acceptanceCriteria`,
    );

    const depKeys: string[] = [];
    const seenDepKeys = new Set<string>();
    for (let j = 0; j < (raw.dependsOnStepKeys?.length ?? 0); j++) {
      const depKey = assertNonEmptyText(
        raw.dependsOnStepKeys![j]!,
        `${fieldPrefix}[${i}].dependsOnStepKeys[${j}]`,
      );
      if (depKey === stepKey) {
        throw new OpcError('VALIDATION_ERROR', `Step "${stepKey}" cannot depend on itself`, {
          stepKey,
        });
      }
      if (!seenDepKeys.has(depKey)) {
        seenDepKeys.add(depKey);
        depKeys.push(depKey);
      }
    }

    normalized.push({
      stepId: explicitStepId,
      stepKey,
      title,
      executionTier: tier,
      capabilityRef,
      input: inputObj,
      inputJson,
      maxRetries,
      assignedPrincipalId,
      envelopeId: stepEnvelopeId,
      dependsOnStepKeys: depKeys,
      requiredCapabilities,
      requiredRoleRef,
      fallbackPolicy,
      acceptanceCriteria,
    });
  }

  return normalized;
}

function assertAcyclicStepGraph(depMap: ReadonlyMap<string, readonly string[]>): void {
  for (const [stepKey, deps] of depMap.entries()) {
    for (const depKey of deps) {
      if (!depMap.has(depKey)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Step "${stepKey}" references unknown or inactive dependency "${depKey}"`,
          { stepKey, unknownDependency: depKey },
        );
      }
    }
  }

  const visitState = new Map<string, 0 | 1 | 2>();
  for (const key of depMap.keys()) {
    visitState.set(key, 0);
  }

  const dfs = (key: string): void => {
    const state = visitState.get(key);
    if (state === 1) {
      throw new OpcError('VALIDATION_ERROR', 'Task step dependencies contain a cycle', {
        stepKey: key,
      });
    }
    if (state === 2) {
      return;
    }
    visitState.set(key, 1);
    for (const dep of depMap.get(key) ?? []) {
      dfs(dep);
    }
    visitState.set(key, 2);
  };

  for (const key of depMap.keys()) {
    if (visitState.get(key) === 0) {
      dfs(key);
    }
  }
}

function validateNormalizedSteps(
  rawSteps: readonly CreateTaskStepInput[],
  options?: {
    readonly requireValidT0Binding?: boolean | undefined;
    readonly allowAttachmentBackedT0?: boolean | undefined;
    readonly extraT0ToolValidators?: T0ToolValidatorRegistry | undefined;
  },
): readonly NormalizedStepDef[] {
  const normalized = normalizeStepDefs(rawSteps, options);
  const depMap = new Map<string, readonly string[]>();
  for (const s of normalized) {
    depMap.set(s.stepKey, s.dependsOnStepKeys);
  }
  assertAcyclicStepGraph(depMap);
  return normalized;
}

async function hasStepPlanVersionColumn(client: PoolClient): Promise<boolean> {
  const res = await client.query<{ readonly exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'opc'
         AND table_name = 'step'
         AND column_name = 'plan_version'
     ) AS exists`,
  );
  return res.rows[0]?.exists === true;
}

function stripInternalCheckpointMetadata(
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (!(STEP_PLAN_VERSION_METADATA_KEY in payload)) {
    return payload;
  }
  const { [STEP_PLAN_VERSION_METADATA_KEY]: _ignored, ...rest } = payload;
  return rest;
}

async function assertTenantOwnedReferences(
  client: PoolClient,
  targetCompanyId: CompanyId,
  table: 'opc.organization' | 'opc.envelope' | 'opc.principal',
  ids: readonly string[],
  label: string,
): Promise<void> {
  if (ids.length === 0) {
    return;
  }
  const uniqueIds = [...new Set(ids)];
  const res = await client.query<{ readonly id: string }>(
    `SELECT id FROM ${table} WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [targetCompanyId, uniqueIds],
  );
  if (res.rows.length !== uniqueIds.length) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${label} not found or access denied`);
  }
}

async function validateArtifactBelongsToTask(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetTaskId: TaskId,
  artifactId: string | null | undefined,
): Promise<string | null> {
  if (artifactId === undefined || artifactId === null) {
    return null;
  }
  const validArtifactId = assertUuidString(artifactId, 'artifactId');
  const res = await client.query<{ readonly company_id: string; readonly task_id: string }>(
    `SELECT company_id, task_id
     FROM opc.artifact_version
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, validArtifactId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Artifact not found or access denied');
  }
  if (row.task_id !== targetTaskId) {
    throw new OpcError('VALIDATION_ERROR', 'Artifact does not belong to target task', {
      artifactId: validArtifactId,
      taskId: targetTaskId,
    });
  }
  return validArtifactId;
}

async function insertStepCheckpoint(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly taskId: TaskId;
    readonly stepId: StepId;
    readonly runId: RunId;
    readonly leaseId: LeaseId;
    readonly payload: Record<string, unknown>;
    readonly stepPlanVersion?: number;
    readonly artifactId: string | null;
  },
): Promise<StepCheckpointView> {
  const sanitizedPayload = stripInternalCheckpointMetadata(params.payload);
  const persistedPayload =
    params.stepPlanVersion !== undefined
      ? { ...sanitizedPayload, [STEP_PLAN_VERSION_METADATA_KEY]: params.stepPlanVersion }
      : sanitizedPayload;
  const payloadJson = serializeJsonObject(persistedPayload, 'checkpoint.payload');
  const maxRes = await client.query<{ readonly max_seq: string | number }>(
    `SELECT COALESCE(MAX(seq_no), 0) AS max_seq
     FROM opc.checkpoint
     WHERE company_id = $1 AND step_id = $2 AND run_id = $3`,
    [params.companyId, params.stepId, params.runId],
  );
  const nextSeqNo = parseBigIntColumn(maxRes.rows[0]?.max_seq ?? 0, 'checkpoint.seq_no') + 1n;
  const checkpointId = randomUUID();

  const insertRes = await client.query<{ readonly created_at: Date | string }>(
    `INSERT INTO opc.checkpoint (
       company_id, id, task_id, run_id, step_id, lease_id, seq_no, payload_json, artifact_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
     RETURNING created_at`,
    [
      params.companyId,
      checkpointId,
      params.taskId,
      params.runId,
      params.stepId,
      params.leaseId,
      nextSeqNo.toString(),
      payloadJson,
      params.artifactId,
    ],
  );

  await client.query(
    `UPDATE opc.run
     SET version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2`,
    [params.companyId, params.runId],
  );

  const createdAt = parseTimestampColumn(
    insertRes.rows[0]!.created_at,
    'checkpoint.created_at',
  ).iso;

  return {
    checkpointId,
    taskId: params.taskId,
    stepId: params.stepId,
    runId: params.runId,
    leaseId: params.leaseId,
    seqNo: nextSeqNo.toString(),
    payload: sanitizedPayload,
    artifactId: params.artifactId,
    createdAt,
  };
}

async function fetchLatestStepCheckpoint(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetStepId: StepId,
): Promise<StepCheckpointView | null> {
  const stepHasPlanVersion = await hasStepPlanVersionColumn(client);
  const res = await client.query<RawCheckpointRow>(
    stepHasPlanVersion
      ? `SELECT
           c.id, c.task_id, c.step_id, c.run_id, c.lease_id, c.seq_no, c.payload_json, c.artifact_id, c.created_at
         FROM opc.checkpoint c
         JOIN opc.step s
           ON s.company_id = c.company_id
          AND s.id = c.step_id
         WHERE c.company_id = $1
           AND c.step_id = $2
           AND (
             CASE
               WHEN (c.payload_json->>'${STEP_PLAN_VERSION_METADATA_KEY}') ~ '^[0-9]+$'
                 THEN (c.payload_json->>'${STEP_PLAN_VERSION_METADATA_KEY}')::integer
               WHEN c.payload_json ? '${STEP_PLAN_VERSION_METADATA_KEY}'
                 THEN -1
               ELSE 1
             END
           ) = s.plan_version
         ORDER BY c.created_at DESC, c.seq_no DESC
         LIMIT 1`
      : `SELECT
           id, task_id, step_id, run_id, lease_id, seq_no, payload_json, artifact_id, created_at
         FROM opc.checkpoint
         WHERE company_id = $1 AND step_id = $2
         ORDER BY created_at DESC, seq_no DESC
         LIMIT 1`,
    [targetCompanyId, targetStepId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    checkpointId: row.id,
    taskId: taskId(row.task_id),
    stepId: stepId(row.step_id),
    runId: runId(row.run_id),
    leaseId: leaseId(row.lease_id),
    seqNo: parseBigIntColumn(row.seq_no, 'checkpoint.seq_no').toString(),
    payload: stripInternalCheckpointMetadata(row.payload_json),
    artifactId: row.artifact_id,
    createdAt: parseTimestampColumn(row.created_at, 'checkpoint.created_at').iso,
  };
}

/**
 * Creates a `DRAFT` task alongside its validated acyclic step DAG and `step_dependency` edges atomically.
 */
export async function createTask(
  bus: CommandBus,
  input: CreateTaskInput,
): Promise<CommandExecutionResult<CreateTaskResult>> {
  const requestedTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;
  const requestedOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : input.orgId;
  const businessScope =
    input.businessScope !== undefined && input.businessScope !== null
      ? assertNonEmptyText(input.businessScope, 'businessScope')
      : null;
  const title = assertNonEmptyText(input.title, 'title');
  const goal = typeof input.goal === 'string' ? input.goal : '';
  if (input.goal !== undefined && typeof input.goal !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'goal must be a string');
  }
  const acceptanceCriteria = input.acceptanceCriteria ?? [];
  if (!Array.isArray(acceptanceCriteria)) {
    throw new OpcError('VALIDATION_ERROR', 'acceptanceCriteria must be an array');
  }
  const acceptanceCriteriaJson = canonicalizeJson(acceptanceCriteria);

  const requestedEnvelopeId =
    input.envelopeId !== undefined && input.envelopeId !== null
      ? envelopeId(input.envelopeId)
      : null;
  const priority =
    input.priority !== undefined ? assertSignedInt32(input.priority, 'priority') : 0;
  const metadataObj = input.metadata ?? {};
  const metadataJson = serializeJsonObject(metadataObj, 'metadata');
  const requireValidT0Binding = input.requireValidT0Binding ?? true;
  const allowAttachmentBackedT0 = input.allowAttachmentBackedT0 ?? true;
  const steps = validateNormalizedSteps(input.steps, {
    requireValidT0Binding,
    allowAttachmentBackedT0,
    ...(input.extraT0ToolValidators !== undefined
      ? { extraT0ToolValidators: input.extraT0ToolValidators }
      : {}),
  });

  return await bus.execute<CreateTaskResult>({
    command: 'CreateTask',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      taskId: requestedTaskId,
      orgId: requestedOrgId ?? null,
      businessScope,
      title,
      goal,
      acceptanceCriteria,
      envelopeId: requestedEnvelopeId,
      priority,
      metadata: metadataObj,
      steps: steps.map((s) => ({
        stepId: s.stepId,
        stepKey: s.stepKey,
        title: s.title,
        executionTier: s.executionTier,
        capabilityRef: s.capabilityRef,
        input: s.input,
        maxRetries: s.maxRetries,
        assignedPrincipalId: s.assignedPrincipalId,
        envelopeId: s.envelopeId,
        dependsOnStepKeys: s.dependsOnStepKeys,
        requiredCapabilities: s.requiredCapabilities,
        requiredRoleRef: s.requiredRoleRef,
        fallbackPolicy: s.fallbackPolicy,
        acceptanceCriteria: s.acceptanceCriteria,
      })),
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
      },
    }),
    handler: async (tx) => {
      if (requestedOrgId !== undefined && requestedOrgId !== null) {
        await assertTenantOwnedReferences(
          tx.client,
          tx.companyId,
          'opc.organization',
          [requestedOrgId],
          'Organization',
        );
      }

      const envelopeIdsToCheck: string[] = [];
      if (requestedEnvelopeId !== null) {
        envelopeIdsToCheck.push(requestedEnvelopeId);
      }
      const principalIdsToCheck: string[] = [];
      for (const s of steps) {
        if (s.envelopeId !== null) {
          envelopeIdsToCheck.push(s.envelopeId);
        }
        if (s.assignedPrincipalId !== null) {
          principalIdsToCheck.push(s.assignedPrincipalId);
        }
      }

      await assertTenantOwnedReferences(
        tx.client,
        tx.companyId,
        'opc.envelope',
        envelopeIdsToCheck,
        'Envelope',
      );
      await assertTenantOwnedReferences(
        tx.client,
        tx.companyId,
        'opc.principal',
        principalIdsToCheck,
        'Principal',
      );

      if (requestedTaskId !== null) {
        const dupTask = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.task WHERE id = $1',
          [requestedTaskId],
        );
        if (dupTask.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Task ID already exists', { taskId: requestedTaskId });
        }
      }

      const explicitStepIds = steps
        .map((s) => s.stepId)
        .filter((id): id is StepId => id !== null);
      if (explicitStepIds.length > 0) {
        const dupSteps = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.step WHERE id = ANY($1::uuid[])',
          [explicitStepIds],
        );
        if (dupSteps.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Requested step ID already exists', {
            stepId: dupSteps.rows[0]?.id,
          });
        }
      }

      const resolvedOrgId: OrgId | null =
        requestedOrgId === undefined ? tx.actor.orgId : requestedOrgId;

      const allServerMintedIds = requestedTaskId === null && explicitStepIds.length === 0;
      const MAX_SERVER_ID_MINT_RETRIES = 3;
      const maxAttempts = allServerMintedIds ? MAX_SERVER_ID_MINT_RETRIES + 1 : 1;

      let finalTaskId: TaskId | null = null;
      let createdSteps: CreatedStepSummary[] = [];

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const candidateTaskId = requestedTaskId ?? taskId(randomUUID());
        const stepIdByKey = new Map<string, StepId>();
        const attemptSteps: CreatedStepSummary[] = [];

        if (allServerMintedIds) {
          await tx.client.query('SAVEPOINT opc_create_task_ids');
        }

        try {
          await tx.client.query(
            `INSERT INTO opc.task (
               company_id, id, org_id, business_scope, created_by_principal_id, title, goal,
               acceptance_criteria, status, envelope_id, priority, plan_version, metadata_json, version
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'DRAFT', $9, $10, 1, $11::jsonb, 1)`,
            [
              tx.companyId,
              candidateTaskId,
              resolvedOrgId,
              businessScope,
              tx.actor.principalId,
              title,
              goal,
              acceptanceCriteriaJson,
              requestedEnvelopeId,
              priority,
              metadataJson,
            ],
          );

          for (const s of steps) {
            const assignedStepId = s.stepId ?? stepId(randomUUID());
            stepIdByKey.set(s.stepKey, assignedStepId);

            await tx.client.query(
              `INSERT INTO opc.step (
                 company_id, id, task_id, step_key, title, execution_tier, capability_ref,
                 input_json, status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id,
                 plan_version, in_active_plan, required_capabilities_json, required_role_ref,
                 fallback_policy, acceptance_criteria_json, version
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'READY', 0, $9, 0, $10, $11, 1, true, $12::jsonb, $13, $14, $15::jsonb, 1)`,
              [
                tx.companyId,
                assignedStepId,
                candidateTaskId,
                s.stepKey,
                s.title,
                s.executionTier,
                s.capabilityRef,
                s.inputJson,
                s.maxRetries,
                s.assignedPrincipalId,
                s.envelopeId,
                JSON.stringify(s.requiredCapabilities),
                s.requiredRoleRef,
                s.fallbackPolicy,
                JSON.stringify(s.acceptanceCriteria),
              ],
            );

            attemptSteps.push({
              stepId: assignedStepId,
              stepKey: s.stepKey,
              title: s.title,
              executionTier: s.executionTier,
              capabilityRef: s.capabilityRef,
              input: s.input,
              status: 'READY',
              epoch: 0,
              maxRetries: s.maxRetries,
              retryCount: 0,
              assignedPrincipalId: s.assignedPrincipalId,
              envelopeId: s.envelopeId,
              dependsOnStepKeys: s.dependsOnStepKeys,
              planVersion: 1,
              inActivePlan: true,
              requiredCapabilities: s.requiredCapabilities,
              requiredRoleRef: s.requiredRoleRef,
              fallbackPolicy: s.fallbackPolicy,
              acceptanceCriteria: s.acceptanceCriteria,
            });
          }

          for (const s of steps) {
            const dependentId = stepIdByKey.get(s.stepKey)!;
            for (const depKey of s.dependsOnStepKeys) {
              const upstreamId = stepIdByKey.get(depKey)!;
              await tx.client.query(
                `INSERT INTO opc.step_dependency (
                   company_id, id, task_id, step_id, depends_on_step_id
                 ) VALUES ($1, $2, $3, $4, $5)`,
                [tx.companyId, randomUUID(), candidateTaskId, dependentId, upstreamId],
              );
            }
          }

          if (allServerMintedIds) {
            await tx.client.query('RELEASE SAVEPOINT opc_create_task_ids');
          }
          finalTaskId = candidateTaskId;
          createdSteps = attemptSteps;
          break;
        } catch (error: unknown) {
          const pgErr =
            typeof error === 'object' && error !== null
              ? (error as { readonly code?: unknown; readonly constraint?: unknown })
              : undefined;
          if (pgErr?.code === '23505') {
            if (allServerMintedIds) {
              await tx.client.query('ROLLBACK TO SAVEPOINT opc_create_task_ids');
              await tx.client.query('RELEASE SAVEPOINT opc_create_task_ids');
              if (attempt + 1 < maxAttempts) {
                continue;
              }
              throw new OpcError(
                'CONFLICT_CAS',
                'Failed to allocate unique task or step identifiers after retries',
              );
            }
            const constraint = typeof pgErr.constraint === 'string' ? pgErr.constraint : '';
            if (constraint.includes('step')) {
              throw new OpcError('CONFLICT_CAS', 'Requested step ID already exists');
            }
            if (requestedTaskId !== null && constraint.includes('task')) {
              throw new OpcError('CONFLICT_CAS', 'Task ID already exists', {
                taskId: requestedTaskId,
              });
            }
            throw new OpcError('CONFLICT_CAS', 'Requested task or step ID already exists');
          }
          throw error;
        }
      }

      if (finalTaskId === null) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Failed to allocate unique task or step identifiers after retries',
        );
      }
      const targetTaskId = finalTaskId;

      const result: CreateTaskResult = {
        taskId: targetTaskId,
        companyId: tx.companyId,
        orgId: resolvedOrgId,
        businessScope,
        createdByPrincipalId: tx.actor.principalId,
        title,
        goal,
        acceptanceCriteria,
        status: 'DRAFT',
        envelopeId: requestedEnvelopeId,
        priority,
        planVersion: 1,
        version: 1,
        steps: createdSteps,
      };

      return {
        result,
        targetType: 'task',
        targetId: targetTaskId,
        auditSummary: `Created DRAFT task "${title}" with ${createdSteps.length} step(s)`,
        events: [
          {
            eventType: 'task.created',
            aggregateType: 'task',
            aggregateId: targetTaskId,
            correlationKey: targetTaskId,
            payload: {
              taskId: targetTaskId,
              businessScope,
              title,
              status: 'DRAFT',
              stepCount: createdSteps.length,
            },
          },
        ],
      };
    },
  });
}

/**
 * Transitions a task's status with CAS `expectedVersion` and `@opc/domain` state machine validation.
 * `VERIFYING -> COMPLETED` requires EVERY step in the task to be `SUCCEEDED` with a `PASS` `opc.step_result` row.
 */
export async function transitionTask(
  bus: CommandBus,
  input: TransitionTaskInput,
): Promise<CommandExecutionResult<TransitionTaskResult>> {
  const validTaskId = taskId(input.taskId);
  if (!TASK_STATUSES.includes(input.targetStatus)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid targetStatus: ${String(input.targetStatus)}`);
  }
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason =
    input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : null;

  return await bus.execute<TransitionTaskResult>({
    command: 'TransitionTask',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      taskId: validTaskId,
      targetStatus: input.targetStatus,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
      },
    }),
    handler: async (tx) => {
      const taskRes = await tx.client.query<{
        readonly id: string;
        readonly status: TaskStatus;
        readonly version: string | number;
      }>(
        `SELECT id, status, version
         FROM opc.task
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validTaskId],
      );
      const currentTask = taskRes.rows[0];
      if (currentTask === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }

      const currentVersion = parseSafeIntColumn(currentTask.version, 'task.version');
      if (currentVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Task version mismatch', {
          expectedVersion,
          actualVersion: currentVersion,
        });
      }

      if (
        input.targetStatus === 'CANCELLED' &&
        (currentTask.status === 'ACTIVE' || currentTask.status === 'VERIFYING')
      ) {
        assertTaskTransition(currentTask.status, 'CANCELLING');
        assertTaskTransition('CANCELLING', 'CANCELLED');
      } else {
        assertTaskTransition(currentTask.status, input.targetStatus);
      }

      if (input.targetStatus === 'COMPLETED') {
        const stepsRes = await tx.client.query<{
          readonly id: string;
          readonly step_key: string;
          readonly status: StepStatus;
          readonly has_pass_verdict: boolean;
        }>(
          `SELECT
             s.id,
             s.step_key,
             s.status,
             EXISTS (
               SELECT 1
               FROM opc.step_result sr
               WHERE sr.company_id = s.company_id
                 AND sr.step_id = s.id
                 AND sr.verdict = 'PASS'
                 AND sr.verifier_principal_id IS NOT NULL
                 AND sr.verifier_principal_id <> sr.producer_principal_id
             ) AS has_pass_verdict
           FROM opc.step s
           WHERE s.company_id = $1 AND s.task_id = $2 AND s.in_active_plan = true
           ORDER BY s.created_at ASC, s.id ASC`,
          [tx.companyId, validTaskId],
        );

        const incompleteSteps = stepsRes.rows
          .filter((s) => s.status !== 'SUCCEEDED' || !s.has_pass_verdict)
          .map((s) => ({
            stepId: s.id,
            stepKey: s.step_key,
            status: s.status,
            hasPassVerdict: s.has_pass_verdict,
          }));

        if (stepsRes.rows.length === 0 || incompleteSteps.length > 0) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot complete task unless every step is SUCCEEDED with a verified PASS verdict',
            { taskId: validTaskId, incompleteSteps },
          );
        }
      }

      const isCancellationTransition =
        input.targetStatus === 'CANCELLING' || input.targetStatus === 'CANCELLED';
      const cancellation =
        input.targetStatus === 'CANCELLING' || input.targetStatus === 'CANCELLED'
          ? await fenceAndCancelTaskInTx(tx, {
              taskId: validTaskId,
              targetStatus: input.targetStatus,
              reason: reason ?? `Task transitioned to ${input.targetStatus}`,
            })
          : null;

      const updatedRes = await tx.client.query<{
        readonly version: string | number;
        readonly completed_at: Date | string | null;
      }>(
        `UPDATE opc.task
         SET status = $3,
             paused = CASE WHEN $5 THEN false ELSE paused END,
             paused_reason = CASE WHEN $5 THEN NULL ELSE paused_reason END,
             paused_at = CASE WHEN $5 THEN NULL ELSE paused_at END,
             version = version + 1,
             updated_at = clock_timestamp(),
             completed_at = CASE WHEN $3 = 'COMPLETED' THEN clock_timestamp() ELSE completed_at END
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING version, completed_at`,
        [tx.companyId, validTaskId, input.targetStatus, expectedVersion, isCancellationTransition],
      );
      const updated = updatedRes.rows[0];
      if (updated === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task CAS transition conflicted');
      }

      const nextVersion = parseSafeIntColumn(updated.version, 'task.version');
      const completedAt =
        updated.completed_at !== null
          ? parseTimestampColumn(updated.completed_at, 'task.completed_at').iso
          : null;

      return {
        result: {
          taskId: validTaskId,
          companyId: tx.companyId,
          fromStatus: currentTask.status,
          status: input.targetStatus,
          version: nextVersion,
          completedAt,
        },
        targetType: 'task',
        targetId: validTaskId,
        auditSummary: `Transitioned task ${currentTask.status} -> ${input.targetStatus}`,
        events: [
          ...(cancellation?.revocation.events ?? []),
          {
            eventType: 'task.transitioned',
            aggregateType: 'task',
            aggregateId: validTaskId,
            correlationKey: validTaskId,
            payload: {
              taskId: validTaskId,
              fromStatus: currentTask.status,
              toStatus: input.targetStatus,
              version: nextVersion,
              reason,
              completedAt,
            },
          },
        ],
      };
    },
  });
}

/**
 * Claims an executable step under `company_guard` lock:
 * - Validates task is `READY` (transitions `READY -> ACTIVE`) or `ACTIVE`;
 * - Validates all upstream `step_dependency` targets are `SUCCEEDED`;
 * - Rejects unexpired active leases matching current stop/recovery epochs with `RESOURCE_BUSY`,
 *   or recovers expired / stop-fenced leases (`run -> LOST`, `step -> RETRY_READY`);
 * - Increments `step.epoch`, creates a fresh `opc.run` (`CREATED -> ADMITTED -> RUNNING`),
 *   inserts an active `opc.lease` and `opc.wait_anchor` (`anchor_sequence = guard.eventSeq`),
 *   and transitions `Step -> LEASED -> RUNNING`.
 */
export async function claimStep(
  bus: CommandBus,
  input: ClaimStepInput,
): Promise<CommandExecutionResult<ClaimStepResult>> {
  const validStepId = stepId(input.stepId);
  const leaseTtlMs =
    input.leaseTtlMs !== undefined
      ? assertPositiveSafeInt(input.leaseTtlMs, 'leaseTtlMs')
      : DEFAULT_LEASE_TTL_MS;
  const claimMode: ClaimStepMode = input.claimMode ?? 'execution';
  if (claimMode !== 'execution' && claimMode !== 'pre_claim_setup') {
    throw new OpcError('VALIDATION_ERROR', `Invalid claimMode: ${String(input.claimMode)}`);
  }

  const hasCanaryRolloutId =
    input.canaryRolloutId !== undefined && input.canaryRolloutId !== null;
  const hasCanaryWorkerEpoch =
    input.canaryWorkerEpoch !== undefined && input.canaryWorkerEpoch !== null;
  if (hasCanaryRolloutId !== hasCanaryWorkerEpoch) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'canaryRolloutId and canaryWorkerEpoch must either both be provided or both be omitted/null',
    );
  }
  const canaryRolloutId = hasCanaryRolloutId
    ? assertUuidString(input.canaryRolloutId!, 'canaryRolloutId')
    : null;
  const canaryWorkerEpoch = hasCanaryWorkerEpoch
    ? assertPositiveSafeInt(input.canaryWorkerEpoch!, 'canaryWorkerEpoch')
    : null;
  const executedReleaseHash =
    input.executedReleaseHash !== undefined && input.executedReleaseHash !== null
      ? assertSha256Hex(input.executedReleaseHash, 'executedReleaseHash')
      : null;
  const executedArtifactRef =
    input.executedArtifactRef !== undefined && input.executedArtifactRef !== null
      ? assertNonEmptyText(input.executedArtifactRef, 'executedArtifactRef')
      : null;
  const canaryProposalId =
    input.canaryProposalId !== undefined && input.canaryProposalId !== null
      ? assertUuidString(input.canaryProposalId, 'canaryProposalId')
      : null;
  const expectedPlanVersion =
    input.expectedPlanVersion !== undefined
      ? assertPositiveSafeInt(input.expectedPlanVersion, 'expectedPlanVersion')
      : undefined;
  const expectedStepVersion =
    input.expectedStepVersion !== undefined
      ? assertPositiveSafeInt(input.expectedStepVersion, 'expectedStepVersion')
      : undefined;

  const execResult = await bus.execute<ClaimStepResult>({
      command: 'ClaimStep',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        stepId: validStepId,
        leaseTtlMs,
        ...(claimMode === 'pre_claim_setup' ? { claimMode } : {}),
        ...(canaryRolloutId !== null ? { canaryRolloutId, canaryWorkerEpoch } : {}),
        ...(executedReleaseHash !== null ? { executedReleaseHash } : {}),
        ...(executedArtifactRef !== null ? { executedArtifactRef } : {}),
        ...(canaryProposalId !== null ? { canaryProposalId } : {}),
        ...(expectedPlanVersion !== undefined ? { expectedPlanVersion } : {}),
        ...(expectedStepVersion !== undefined ? { expectedStepVersion } : {}),
      },
      resolveAuthContext: async (tx) => {
        const stepRow = (
          await tx.client.query<{ readonly company_id: string }>(
            'SELECT company_id FROM opc.step WHERE id = $1',
            [validStepId],
          )
        ).rows[0];
        if (stepRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
        }
        const nestedCompanyIds: CompanyId[] = [];
        if (canaryRolloutId !== null) {
          const regRes = await tx.client.query<{ readonly exists: string | null }>(
            `SELECT to_regclass('opc.canary_rollout_state')::text AS exists`,
          );
          if (regRes.rows[0]?.exists !== null && regRes.rows[0]?.exists !== undefined) {
            const rolloutRow = (
              await tx.client.query<{ readonly company_id: string }>(
                'SELECT company_id FROM opc.canary_rollout_state WHERE id = $1',
                [canaryRolloutId],
              )
            ).rows[0];
            if (rolloutRow !== undefined) {
              nestedCompanyIds.push(companyId(rolloutRow.company_id));
            }
          }
        }
        if (canaryProposalId !== null) {
          const propRegRes = await tx.client.query<{ readonly exists: string | null }>(
            `SELECT to_regclass('opc.system_change_proposal')::text AS exists`,
          );
          if (propRegRes.rows[0]?.exists !== null && propRegRes.rows[0]?.exists !== undefined) {
            const proposalRow = (
              await tx.client.query<{ readonly company_id: string }>(
                'SELECT company_id FROM opc.system_change_proposal WHERE id = $1',
                [canaryProposalId],
              )
            ).rows[0];
            if (proposalRow !== undefined) {
              nestedCompanyIds.push(companyId(proposalRow.company_id));
            }
          }
        }
        return {
          resource: {
            companyId: companyId(stepRow.company_id),
            ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
          },
        };
      },
      handler: async (tx) => {
        const principalBlockRes = await tx.client.query<{ readonly claims_blocked: boolean }>(
          `SELECT claims_blocked
           FROM opc.principal
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, tx.actor.principalId],
        );
        if (principalBlockRes.rows[0]?.claims_blocked === true) {
          const reason = 'Principal is drained and blocked from claiming new steps';
          tx.recordPostRollbackDeniedAudit?.({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ClaimStep',
            targetType: 'step',
            targetId: validStepId,
            reason,
            metadata: {
              principalId: tx.actor.principalId,
              stepId: validStepId,
              claimsBlocked: true,
            },
          });
          throw new OpcError('FORBIDDEN', reason, {
            principalId: tx.actor.principalId,
          });
        }

        const lookupRes = await tx.client.query<{ readonly task_id: string }>(
        'SELECT task_id FROM opc.step WHERE company_id = $1 AND id = $2',
        [tx.companyId, validStepId],
      );
      const lookupRow = lookupRes.rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Lock task first, then step (canonical lock order).
      const taskRes = await tx.client.query<{
        readonly id: string;
        readonly status: TaskStatus;
        readonly version: string | number;
        readonly plan_version: number;
        readonly paused: boolean;
        readonly paused_reason: string | null;
      }>(
        `SELECT id, status, version, plan_version, paused, paused_reason
         FROM opc.task
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const taskRow = taskRes.rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }

      const stepRes = await tx.client.query<{
        readonly id: string;
        readonly step_key: string;
        readonly execution_tier: ExecutionTier;
        readonly capability_ref: string | null;
        readonly input_json: Record<string, unknown>;
        readonly status: StepStatus;
        readonly epoch: string | number;
        readonly max_retries: number;
        readonly retry_count: number;
        readonly version: string | number;
        readonly in_active_plan: boolean;
      }>(
        `SELECT
           id, step_key, execution_tier, capability_ref, input_json,
           status, epoch, max_retries, retry_count, version, in_active_plan
         FROM opc.step
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validStepId],
      );
      const stepRow = stepRes.rows[0];
      if (stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }
      if (expectedPlanVersion !== undefined && taskRow.plan_version !== expectedPlanVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Task plan version changed since executor selection',
          {
            taskId: targetTaskId,
            stepId: validStepId,
            expectedPlanVersion,
            actualPlanVersion: taskRow.plan_version,
          },
        );
      }
      const initialStepVersion = parseSafeIntColumn(stepRow.version, 'step.version');
      if (expectedStepVersion !== undefined && initialStepVersion !== expectedStepVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Step version changed since executor selection',
          {
            taskId: targetTaskId,
            stepId: validStepId,
            expectedStepVersion,
            actualStepVersion: initialStepVersion,
          },
        );
      }
      if (!stepRow.in_active_plan) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot claim step that is not in the active plan',
          { taskId: targetTaskId, stepId: validStepId },
        );
      }
      if (taskRow.paused === true) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Task is paused', {
          taskId: targetTaskId,
          stepId: validStepId,
          pausedReason: taskRow.paused_reason,
        });
      }

      const events: CommandOutboxEventInput[] = [];
      let currentTaskStatus = taskRow.status;
      if (currentTaskStatus === 'READY') {
        assertTaskTransition('READY', 'ACTIVE');
        await tx.client.query(
          `UPDATE opc.task
           SET status = 'ACTIVE',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, targetTaskId],
        );
        currentTaskStatus = 'ACTIVE';
        const nextTaskVersion = parseSafeIntColumn(taskRow.version, 'task.version') + 1;
        events.push({
          eventType: 'task.transitioned',
          aggregateType: 'task',
          aggregateId: targetTaskId,
          correlationKey: targetTaskId,
          payload: {
            taskId: targetTaskId,
            fromStatus: 'READY',
            toStatus: 'ACTIVE',
            version: nextTaskVersion,
            reason: 'step_claimed',
            completedAt: null,
          },
        });
      } else if (currentTaskStatus !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot claim step while task is in status ${currentTaskStatus}`,
          { taskId: targetTaskId, taskStatus: currentTaskStatus },
        );
      }

      const depRes = await tx.client.query<{
        readonly depends_on_step_id: string;
        readonly step_key: string;
        readonly status: StepStatus;
      }>(
        `SELECT d.depends_on_step_id, s.step_key, s.status
         FROM opc.step_dependency d
         JOIN opc.step s
           ON s.company_id = d.company_id
          AND s.id = d.depends_on_step_id
         WHERE d.company_id = $1 AND d.step_id = $2 AND s.in_active_plan = true`,
        [tx.companyId, validStepId],
      );
      const unmetDeps = depRes.rows.filter((d) => d.status !== 'SUCCEEDED');
      if (unmetDeps.length > 0) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Step dependencies have not all succeeded',
          {
            stepId: validStepId,
            unmetDependencies: unmetDeps.map((d) => ({
              stepId: d.depends_on_step_id,
              stepKey: d.step_key,
              status: d.status,
            })),
          },
        );
      }

      let effectiveStepStatus = stepRow.status;
      let nextRetryCount = stepRow.retry_count;

      const activeLeaseRes = await tx.client.query<{
        readonly id: string;
        readonly run_id: string;
        readonly worker_principal_id: string;
        readonly epoch: string | number;
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
        readonly revoked: boolean;
        readonly is_expired: boolean;
      }>(
        `SELECT
           id,
           run_id,
           worker_principal_id,
           epoch,
           stop_epoch,
           recovery_epoch,
           revoked,
           (expires_at <= clock_timestamp()) AS is_expired
         FROM opc.lease
         WHERE company_id = $1 AND step_id = $2 AND active = true
         FOR UPDATE`,
        [tx.companyId, validStepId],
      );
      const existingLease = activeLeaseRes.rows[0];
      if (existingLease !== undefined) {
        const leaseStopEpoch = parseSafeIntColumn(existingLease.stop_epoch, 'lease.stop_epoch');
        const leaseRecoveryEpoch = parseSafeIntColumn(
          existingLease.recovery_epoch,
          'lease.recovery_epoch',
        );
        const stopFenced =
          leaseStopEpoch !== tx.guard.stopEpoch || leaseRecoveryEpoch !== tx.guard.recoveryEpoch;

        if (!existingLease.is_expired && !stopFenced) {
          throw new OpcError('RESOURCE_BUSY', 'Step already holds an active lease', {
            stepId: validStepId,
            leaseId: existingLease.id,
          });
        }

        const expiredRunId = runId(existingLease.run_id);
        const expiredLeaseId = leaseId(existingLease.id);
        const expiredLeaseEpoch = parseSafeIntColumn(existingLease.epoch, 'lease.epoch');
        const currentStepEpoch = parseSafeIntColumn(stepRow.epoch, 'step.epoch');

        const oldRunRes = await tx.client.query<{ readonly status: RunStatus }>(
          `SELECT status FROM opc.run WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, expiredRunId],
        );
        const oldRun = oldRunRes.rows[0];

        // Audit 5-III F-003:
        // Distinguish setup-only pre_claim_setup lease expiry from execution expiry under claim recovery locks
        // BEFORE marking the run LOST or consuming a retry. Setup-only expiry must route through TIMER recovery.
        if (
          !stopFenced &&
          existingLease.is_expired &&
          !existingLease.revoked &&
          effectiveStepStatus === 'RUNNING' &&
          oldRun?.status === 'RUNNING' &&
          expiredLeaseEpoch === currentStepEpoch
        ) {
          const setupEvidence = await inspectSetupOnlyLeaseEvidenceInTx(
            tx.client,
            tx.companyId,
            validStepId,
            expiredRunId,
            expiredLeaseId,
          );
          if (
            setupEvidence.isPersistedPreClaimSetup &&
            setupEvidence.executionEvidenceKind === null
          ) {
            const anchorRes = await tx.client.query<{
              readonly id: string;
              readonly anchor_sequence: string | number;
            }>(
              `SELECT id, anchor_sequence
               FROM opc.wait_anchor
               WHERE company_id = $1
                 AND step_id = $2
                 AND run_id = $3
                 AND lease_id = $4
               ORDER BY created_at DESC, id DESC
               LIMIT 1`,
              [tx.companyId, validStepId, expiredRunId, expiredLeaseId],
            );
            const anchorRow = anchorRes.rows[0];
            throw new OpcError(
              'CONFLICT_CAS',
              'Expired setup-only lease must be parked via TIMER recovery before reclaim',
              {
                expiredSetupLeaseOnly: true,
                stepId: validStepId,
                runId: expiredRunId,
                leaseId: expiredLeaseId,
                workerPrincipalId: existingLease.worker_principal_id,
                fencingEpoch: expiredLeaseEpoch,
                ...(anchorRow !== undefined
                  ? {
                      anchorId: anchorRow.id,
                      anchorSequence: String(anchorRow.anchor_sequence),
                    }
                  : {}),
              },
            );
          }
        }

        // Stale lease (expired or invalidated by StopCompany/RearmCompany): deactivate, mark old run LOST, recover step.
        await tx.client.query(
          `UPDATE opc.lease
           SET active = false,
               released_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND active = true`,
          [tx.companyId, expiredLeaseId],
        );

        if (
          oldRun !== undefined &&
          oldRun.status !== 'SUCCEEDED' &&
          oldRun.status !== 'FAILED' &&
          oldRun.status !== 'CANCELLED' &&
          oldRun.status !== 'LOST'
        ) {
          assertRunTransition(oldRun.status, 'LOST');
          await tx.client.query(
            `UPDATE opc.run
             SET status = 'LOST',
                 ended_at = COALESCE(ended_at, clock_timestamp()),
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, expiredRunId],
          );
        }

        if (effectiveStepStatus === 'LEASED' || effectiveStepStatus === 'RUNNING') {
          if (!stopFenced && nextRetryCount >= stepRow.max_retries) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              'Step has exhausted maxRetries after lease expiration',
              { stepId: validStepId, retryCount: nextRetryCount, maxRetries: stepRow.max_retries },
            );
          }
          assertStepTransition(effectiveStepStatus, 'RETRY_READY');
          effectiveStepStatus = 'RETRY_READY';
          if (!stopFenced) {
            nextRetryCount += 1;
          }
        }
      }

      assertStepTransition(effectiveStepStatus, 'LEASED');
      assertStepTransition('LEASED', 'RUNNING');

      const currentEpoch = parseSafeIntColumn(stepRow.epoch, 'step.epoch');
      const newEpoch = currentEpoch + 1;
      const stepVersion = parseSafeIntColumn(stepRow.version, 'step.version');

      const stepUpdateRes = await tx.client.query<{ readonly id: string }>(
        `UPDATE opc.step
         SET status = 'RUNNING',
             epoch = $3,
             retry_count = $4,
             assigned_principal_id = $5,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $6
         RETURNING id`,
        [
          tx.companyId,
          validStepId,
          newEpoch,
          nextRetryCount,
          tx.actor.principalId,
          stepVersion,
        ],
      );
      if (stepUpdateRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Step CAS update conflicted during claim');
      }

      let targetRunId: RunId | null = null;
      let nextAttemptNo = 0;
      let effectiveCanaryRolloutId: string | null = canaryRolloutId;
      let effectiveCanaryWorkerEpoch: number | null = canaryWorkerEpoch;
      let effectiveExecutedReleaseHash: string | null = executedReleaseHash;
      let effectiveExecutedArtifactRef: string | null = executedArtifactRef;
      let effectiveCanaryProposalId: string | null = canaryProposalId;

      if (canaryRolloutId !== null && canaryWorkerEpoch !== null) {
        await assertCanaryWorkerEpochActiveInTx(
          tx.client,
          tx.companyId,
          canaryRolloutId,
          canaryWorkerEpoch,
        );
      }

      if (effectiveStepStatus === 'READY_TO_RESUME') {
        const checkpointedRunRes = await tx.client.query<{
          readonly id: string;
          readonly status: RunStatus;
          readonly attempt_no: number;
          readonly canary_rollout_id: string | null;
          readonly canary_worker_epoch: string | number | null;
          readonly executed_release_hash: string | null;
          readonly executed_artifact_ref: string | null;
          readonly canary_proposal_id: string | null;
        }>(
          `SELECT
             id, status, attempt_no, canary_rollout_id, canary_worker_epoch,
             executed_release_hash, executed_artifact_ref, canary_proposal_id
           FROM opc.run
           WHERE company_id = $1 AND step_id = $2 AND status = 'CHECKPOINTED'
           ORDER BY updated_at DESC, attempt_no DESC, id DESC
           LIMIT 1
           FOR UPDATE`,
          [tx.companyId, validStepId],
        );
        const checkpointedRun = checkpointedRunRes.rows[0];
        if (checkpointedRun !== undefined) {
          if (checkpointedRun.canary_rollout_id !== null) {
            if (checkpointedRun.canary_worker_epoch === null) {
              throw new OpcError(
                'FENCING_EPOCH_STALE',
                'Checkpointed canary run is missing canary_worker_epoch fencing metadata',
                { runId: checkpointedRun.id, rolloutId: checkpointedRun.canary_rollout_id },
              );
            }
            const checkpointedEpoch = parseSafeIntColumn(
              checkpointedRun.canary_worker_epoch,
              'run.canary_worker_epoch',
            );
            await assertCanaryWorkerEpochActiveInTx(
              tx.client,
              tx.companyId,
              checkpointedRun.canary_rollout_id,
              checkpointedEpoch,
            );
            if (effectiveCanaryRolloutId === null) {
              effectiveCanaryRolloutId = checkpointedRun.canary_rollout_id;
              effectiveCanaryWorkerEpoch = checkpointedEpoch;
            }
          }
          if (
            executedReleaseHash !== null &&
            checkpointedRun.executed_release_hash !== null &&
            executedReleaseHash !== checkpointedRun.executed_release_hash
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'ClaimStep executedReleaseHash conflicts with checkpointed run executed_release_hash',
              {
                runId: checkpointedRun.id,
                executedReleaseHash,
                existingExecutedReleaseHash: checkpointedRun.executed_release_hash,
              },
            );
          }
          if (
            executedArtifactRef !== null &&
            checkpointedRun.executed_artifact_ref !== null &&
            executedArtifactRef !== checkpointedRun.executed_artifact_ref
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'ClaimStep executedArtifactRef conflicts with checkpointed run executed_artifact_ref',
              {
                runId: checkpointedRun.id,
                executedArtifactRef,
                existingExecutedArtifactRef: checkpointedRun.executed_artifact_ref,
              },
            );
          }
          if (
            canaryProposalId !== null &&
            checkpointedRun.canary_proposal_id !== null &&
            canaryProposalId.toLowerCase() !== checkpointedRun.canary_proposal_id.toLowerCase()
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'ClaimStep canaryProposalId conflicts with checkpointed run canary_proposal_id',
              {
                runId: checkpointedRun.id,
                canaryProposalId,
                existingCanaryProposalId: checkpointedRun.canary_proposal_id,
              },
            );
          }
          effectiveExecutedReleaseHash =
            executedReleaseHash ?? checkpointedRun.executed_release_hash ?? null;
          effectiveExecutedArtifactRef =
            executedArtifactRef ?? checkpointedRun.executed_artifact_ref ?? null;
          effectiveCanaryProposalId =
            canaryProposalId ?? checkpointedRun.canary_proposal_id ?? null;

          assertRunTransition(checkpointedRun.status, 'RUNNING');
          targetRunId = runId(checkpointedRun.id);
          nextAttemptNo = checkpointedRun.attempt_no;
          await tx.client.query(
            `UPDATE opc.run
             SET status = 'RUNNING',
                 worker_principal_id = $3,
                 canary_rollout_id = $4,
                 canary_worker_epoch = $5,
                 executed_release_hash = $6,
                 executed_artifact_ref = $7,
                 canary_proposal_id = $8,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [
              tx.companyId,
              targetRunId,
              tx.actor.principalId,
              effectiveCanaryRolloutId,
              effectiveCanaryWorkerEpoch,
              effectiveExecutedReleaseHash,
              effectiveExecutedArtifactRef,
              effectiveCanaryProposalId,
            ],
          );
        }
      }

      if (targetRunId === null) {
        const maxAttemptRes = await tx.client.query<{ readonly max_attempt: number | string }>(
          `SELECT COALESCE(MAX(attempt_no), 0) AS max_attempt
           FROM opc.run
           WHERE company_id = $1 AND step_id = $2`,
          [tx.companyId, validStepId],
        );
        nextAttemptNo =
          parseSafeIntColumn(maxAttemptRes.rows[0]?.max_attempt ?? 0, 'run.attempt_no') + 1;

        assertRunTransition('CREATED', 'ADMITTED');
        assertRunTransition('ADMITTED', 'RUNNING');

        targetRunId = runId(randomUUID());
        await tx.client.query(
          `INSERT INTO opc.run (
             company_id, id, task_id, step_id, worker_principal_id,
             status, attempt_no, started_at, canary_rollout_id, canary_worker_epoch,
             executed_release_hash, executed_artifact_ref, canary_proposal_id, version
           ) VALUES ($1, $2, $3, $4, $5, 'RUNNING', $6, clock_timestamp(), $7, $8, $9, $10, $11, 1)`,
          [
            tx.companyId,
            targetRunId,
            targetTaskId,
            validStepId,
            tx.actor.principalId,
            nextAttemptNo,
            effectiveCanaryRolloutId,
            effectiveCanaryWorkerEpoch,
            effectiveExecutedReleaseHash,
            effectiveExecutedArtifactRef,
            effectiveCanaryProposalId,
          ],
        );
      }
      const newRunId = targetRunId;

      const newLeaseId = leaseId(randomUUID());
      const leaseInsertRes = await tx.client.query<{ readonly expires_at: Date | string }>(
        `INSERT INTO opc.lease (
           company_id, id, task_id, step_id, run_id, worker_principal_id,
           epoch, stop_epoch, recovery_epoch, active, revoked, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, true, false,
           clock_timestamp() + ($10::bigint * interval '1 millisecond')
         )
         RETURNING expires_at`,
        [
          tx.companyId,
          newLeaseId,
          targetTaskId,
          validStepId,
          newRunId,
          tx.actor.principalId,
          newEpoch,
          tx.guard.stopEpoch,
          tx.guard.recoveryEpoch,
          leaseTtlMs,
        ],
      );
      const expiresAt = parseTimestampColumn(
        leaseInsertRes.rows[0]!.expires_at,
        'lease.expires_at',
      ).iso;

      const anchorId = randomUUID();
      const anchorSequence = tx.guard.eventSeq.toString();
      await tx.client.query(
        `INSERT INTO opc.wait_anchor (
           company_id, id, task_id, run_id, step_id, lease_id, anchor_sequence
         ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tx.companyId,
          anchorId,
          targetTaskId,
          newRunId,
          validStepId,
          newLeaseId,
          anchorSequence,
        ],
      );

      const latestCheckpoint = await fetchLatestStepCheckpoint(
        tx.client,
        tx.companyId,
        validStepId,
      );

      events.push({
        eventType: 'step.claimed',
        aggregateType: 'step',
        aggregateId: validStepId,
        correlationKey: validStepId,
        payload: {
          taskId: targetTaskId,
          stepId: validStepId,
          runId: newRunId,
          leaseId: newLeaseId,
          anchorId,
          anchorSequence,
          fencingEpoch: newEpoch,
          stopEpoch: tx.guard.stopEpoch,
          recoveryEpoch: tx.guard.recoveryEpoch,
          attemptNo: nextAttemptNo,
          expiresAt,
          canaryRolloutId: effectiveCanaryRolloutId,
          canaryWorkerEpoch: effectiveCanaryWorkerEpoch,
          executedReleaseHash: effectiveExecutedReleaseHash,
          executedArtifactRef: effectiveExecutedArtifactRef,
          canaryProposalId: effectiveCanaryProposalId,
        },
      });

      return {
        result: {
          companyId: tx.companyId,
          taskId: targetTaskId,
          stepId: validStepId,
          runId: newRunId,
          leaseId: newLeaseId,
          anchorId,
          anchorSequence,
          fencingEpoch: newEpoch,
          stopEpoch: tx.guard.stopEpoch,
          recoveryEpoch: tx.guard.recoveryEpoch,
          attemptNo: nextAttemptNo,
          stepStatus: 'RUNNING',
          runStatus: 'RUNNING',
          expiresAt,
          executionTier: stepRow.execution_tier,
          capabilityRef: stepRow.capability_ref,
          stepInput: stepRow.input_json,
          latestCheckpoint,
          canaryRolloutId: effectiveCanaryRolloutId,
          canaryWorkerEpoch: effectiveCanaryWorkerEpoch,
          executedReleaseHash: effectiveExecutedReleaseHash,
          executedArtifactRef: effectiveExecutedArtifactRef,
          canaryProposalId: effectiveCanaryProposalId,
        },
        targetType: 'step',
        targetId: validStepId,
        auditSummary: `Claimed step ${stepRow.step_key} (epoch=${newEpoch}, attempt=${nextAttemptNo})`,
        auditMetadata: {
          leaseId: newLeaseId,
          runId: newRunId,
          fencingEpoch: newEpoch,
          claimMode,
        },
        events,
      };
      },
    });
    return {
      ...execResult,
      result: {
        ...execResult.result,
        executedReleaseHash: execResult.result.executedReleaseHash ?? null,
        executedArtifactRef: execResult.result.executedArtifactRef ?? null,
        canaryProposalId: execResult.result.canaryProposalId ?? null,
      },
    };
}

/**
 * Lease-fenced outcome mutation for an active step run (`heartbeat` | `checkpoint` | `register_wait` | `submit_result`).
 * Enforces active lease ownership, `fencingEpoch`, DB `expires_at > clock_timestamp()`, and matching `stop_epoch`/`recovery_epoch`.
 */
export async function submitStepOutcome(
  bus: CommandBus,
  input: SubmitStepOutcomeInput,
): Promise<CommandExecutionResult<SubmitStepOutcomeResult>> {
  const validStepId = stepId(input.stepId);
  const validRunId = runId(input.runId);
  const validLeaseId = leaseId(input.leaseId);
  const requestedTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;
  const fencingEpoch = assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch');

  let normalizedPayload: Record<string, unknown>;
  switch (input.kind) {
    case 'heartbeat': {
      const ttlMs =
        input.leaseTtlMs !== undefined
          ? assertPositiveSafeInt(input.leaseTtlMs, 'leaseTtlMs')
          : DEFAULT_LEASE_TTL_MS;
      if (
        input.markExecutionStarted !== undefined &&
        typeof input.markExecutionStarted !== 'boolean'
      ) {
        throw new OpcError('VALIDATION_ERROR', 'markExecutionStarted must be a boolean');
      }
      const markExecutionStarted = input.markExecutionStarted === true;
      normalizedPayload = {
        kind: 'heartbeat',
        taskId: requestedTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        fencingEpoch,
        leaseTtlMs: ttlMs,
        ...(markExecutionStarted ? { markExecutionStarted: true } : {}),
      };
      break;
    }
    case 'checkpoint': {
      serializeJsonObject(input.payload, 'payload');
      const artifactId =
        input.artifactId !== undefined && input.artifactId !== null
          ? assertUuidString(input.artifactId, 'artifactId')
          : null;
      normalizedPayload = {
        kind: 'checkpoint',
        taskId: requestedTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        fencingEpoch,
        payload: input.payload,
        artifactId,
      };
      break;
    }
    case 'register_wait': {
      const spec = normalizeWaitSpec(input);
      if (input.checkpointPayload !== undefined) {
        serializeJsonObject(input.checkpointPayload, 'checkpointPayload');
      }
      const checkpointArtifactId =
        input.checkpointArtifactId !== undefined && input.checkpointArtifactId !== null
          ? assertUuidString(input.checkpointArtifactId, 'checkpointArtifactId')
          : null;
      normalizedPayload = {
        kind: 'register_wait',
        taskId: requestedTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        fencingEpoch,
        anchorId: spec.anchorId,
        anchorSequence: spec.anchorSequence.toString(),
        waitKind: spec.waitKind,
        matchEventType: spec.matchEventType,
        matchCorrelationKey: spec.matchCorrelationKey,
        deadlineMs: spec.deadlineMs,
        deadlineAtIso: spec.deadlineAtIso,
        checkpointPayload: input.checkpointPayload ?? null,
        checkpointArtifactId,
      };
      break;
    }
    case 'submit_result': {
      const outputObj = input.output ?? {};
      serializeJsonObject(outputObj, 'output');
      const artifactId =
        input.artifactId !== undefined && input.artifactId !== null
          ? assertUuidString(input.artifactId, 'artifactId')
          : null;
      normalizedPayload = {
        kind: 'submit_result',
        taskId: requestedTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        fencingEpoch,
        output: outputObj,
        artifactId,
      };
      break;
    }
    case 'request_clarification': {
      const spec = normalizeWaitSpec({
        anchorId: input.anchorId,
        anchorSequence: input.anchorSequence,
        waitKind: 'EVENT',
        matchEventType: 'clarification.answered',
        matchCorrelationKey: null,
        ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
      });
      const question = assertNonEmptyText(input.question, 'question');
      const rationale = assertNonEmptyText(input.rationale, 'rationale');
      const threadId =
        input.threadId !== undefined && input.threadId !== null
          ? assertUuidString(input.threadId, 'threadId')
          : null;
      const options = normalizeStringArrayField(input.options, 'options');
      const requiredMaterials = normalizeStringArrayField(
        input.requiredMaterials,
        'requiredMaterials',
      );
      const resumeHint =
        input.resumeHint !== undefined ? input.resumeHint.trim() : '';
      if (input.checkpointPayload !== undefined) {
        serializeJsonObject(input.checkpointPayload, 'checkpointPayload');
      }
      const checkpointArtifactId =
        input.checkpointArtifactId !== undefined && input.checkpointArtifactId !== null
          ? assertUuidString(input.checkpointArtifactId, 'checkpointArtifactId')
          : null;
      normalizedPayload = {
        kind: 'request_clarification',
        taskId: requestedTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        fencingEpoch,
        anchorId: spec.anchorId,
        anchorSequence: spec.anchorSequence.toString(),
        threadId,
        question,
        rationale,
        options,
        requiredMaterials,
        resumeHint,
        correlationKey: null,
        deadlineMs: spec.deadlineMs,
        checkpointPayload: input.checkpointPayload ?? null,
        checkpointArtifactId,
      };
      break;
    }
    default: {
      throw new OpcError('VALIDATION_ERROR', `Unsupported step outcome kind`);
    }
  }

  return await bus.execute<SubmitStepOutcomeResult>({
    command: 'SubmitStepOutcome',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: normalizedPayload,
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds: CompanyId[] = [];
      if (
        input.kind === 'request_clarification' &&
        input.threadId !== undefined &&
        input.threadId !== null
      ) {
        const threadRow = (
          await tx.client.query<{ readonly company_id: string }>(
            'SELECT company_id FROM opc.conversation_thread WHERE id = $1',
            [assertUuidString(input.threadId, 'threadId')],
          )
        ).rows[0];
        if (threadRow !== undefined) {
          nestedCompanyIds.push(companyId(threadRow.company_id));
        }
      }

      const leaseRes = await tx.client.query<RawLeaseAuthRow>(
        `SELECT
           l.id,
           l.company_id,
           l.task_id,
           l.step_id,
           l.run_id,
           l.worker_principal_id,
           l.epoch,
           l.stop_epoch,
           l.recovery_epoch,
           l.active,
           l.revoked,
           l.expires_at,
           s.epoch AS step_epoch
         FROM opc.lease l
         JOIN opc.step s
           ON s.company_id = l.company_id
          AND s.id = l.step_id
         WHERE l.id = $1`,
        [validLeaseId],
      );
      const row = leaseRes.rows[0];
      if (row === undefined) {
        return {
          resource: {
            companyId: tx.companyId,
            ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
          },
        };
      }

      const leaseCompanyId = companyId(row.company_id);
      if (leaseCompanyId !== tx.companyId) {
        return {
          resource: {
            companyId: leaseCompanyId,
            ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
          },
        };
      }

      const leaseEpoch = parseSafeIntColumn(row.epoch, 'lease.epoch');
      const stepEpoch = parseSafeIntColumn(row.step_epoch, 'step.epoch');
      const leaseStopEpoch = parseSafeIntColumn(row.stop_epoch, 'lease.stop_epoch');
      const leaseRecoveryEpoch = parseSafeIntColumn(row.recovery_epoch, 'lease.recovery_epoch');
      const stopEpochsMatch =
        leaseStopEpoch === tx.guard.stopEpoch && leaseRecoveryEpoch === tx.guard.recoveryEpoch;
      const effectiveCurrentEpoch = leaseEpoch === stepEpoch ? leaseEpoch : -1;

      return {
        resource: {
          companyId: leaseCompanyId,
          currentFencingEpoch: effectiveCurrentEpoch,
          ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
        },
        lease: {
          active: row.active && stopEpochsMatch,
          revoked: row.revoked || !stopEpochsMatch,
          workerPrincipalId: principalId(row.worker_principal_id),
          companyId: leaseCompanyId,
          fencingEpoch,
          expiresAtMs: parseTimestampColumn(row.expires_at, 'lease.expires_at').ms,
        },
      };
    },
    handler: async (tx) => {
      const leaseLookupRes = await tx.client.query<{
        readonly task_id: string;
        readonly step_id: string;
        readonly run_id: string;
      }>(
        `SELECT task_id, step_id, run_id
         FROM opc.lease
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validLeaseId],
      );
      const leaseLookup = leaseLookupRes.rows[0];
      if (leaseLookup === undefined) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Lease not found for company');
      }
      if (
        leaseLookup.step_id !== validStepId ||
        leaseLookup.run_id !== validRunId ||
        (requestedTaskId !== null && leaseLookup.task_id !== requestedTaskId)
      ) {
        throw new OpcError('VALIDATION_ERROR', 'Lease does not match specified task/step/run', {
          leaseId: validLeaseId,
          stepId: validStepId,
          runId: validRunId,
        });
      }
      const targetTaskId = taskId(leaseLookup.task_id);

      // Canonical lock order: task -> step -> run -> lease.
      const taskRow = (
        await tx.client.query<{ readonly status: TaskStatus; readonly plan_version: number }>(
          `SELECT status, plan_version FROM opc.task WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows[0];
      const stepHasPlanVersion = await hasStepPlanVersionColumn(tx.client);
      const stepRow = (
        await tx.client.query<{
          readonly status: StepStatus;
          readonly epoch: string | number;
          readonly in_active_plan: boolean;
          readonly plan_version?: number;
        }>(
          stepHasPlanVersion
            ? `SELECT status, epoch, in_active_plan, plan_version FROM opc.step WHERE company_id = $1 AND id = $2 FOR UPDATE`
            : `SELECT status, epoch, in_active_plan FROM opc.step WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, validStepId],
        )
      ).rows[0];
      const runRow = (
        await tx.client.query<{
          readonly status: RunStatus;
          readonly canary_rollout_id: string | null;
          readonly canary_worker_epoch: string | number | null;
        }>(
          `SELECT status, canary_rollout_id, canary_worker_epoch
           FROM opc.run
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validRunId],
        )
      ).rows[0];
      const leaseRow = (
        await tx.client.query<{
          readonly worker_principal_id: string;
          readonly epoch: string | number;
          readonly stop_epoch: string | number;
          readonly recovery_epoch: string | number;
          readonly active: boolean;
          readonly revoked: boolean;
          readonly is_expired: boolean;
        }>(
          `SELECT
             worker_principal_id,
             epoch,
             stop_epoch,
             recovery_epoch,
             active,
             revoked,
             (expires_at <= clock_timestamp()) AS is_expired
           FROM opc.lease
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validLeaseId],
        )
      ).rows[0];

      if (
        taskRow === undefined ||
        stepRow === undefined ||
        runRow === undefined ||
        leaseRow === undefined
      ) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Lease or target execution entities missing');
      }

      const leaseEpoch = parseSafeIntColumn(leaseRow.epoch, 'lease.epoch');
      const stepEpoch = parseSafeIntColumn(stepRow.epoch, 'step.epoch');
      const leaseStopEpoch = parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch');
      const leaseRecoveryEpoch = parseSafeIntColumn(
        leaseRow.recovery_epoch,
        'lease.recovery_epoch',
      );

      if (
        !leaseRow.active ||
        leaseRow.revoked ||
        leaseRow.is_expired ||
        leaseRow.worker_principal_id !== tx.actor.principalId ||
        leaseEpoch !== fencingEpoch ||
        stepEpoch !== fencingEpoch ||
        leaseStopEpoch !== tx.guard.stopEpoch ||
        leaseRecoveryEpoch !== tx.guard.recoveryEpoch
      ) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Lease or fencing epoch is stale');
      }

      if (runRow.canary_rollout_id !== null) {
        if (runRow.canary_worker_epoch === null) {
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            'Canary run is missing canary_worker_epoch fencing metadata',
            { runId: validRunId, rolloutId: runRow.canary_rollout_id },
          );
        }
        await assertCanaryWorkerEpochActiveInTx(
          tx.client,
          tx.companyId,
          runRow.canary_rollout_id,
          parseSafeIntColumn(runRow.canary_worker_epoch, 'run.canary_worker_epoch'),
        );
      }

      if (stepRow.status !== 'RUNNING' || runRow.status !== 'RUNNING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Step (${stepRow.status}) and Run (${runRow.status}) must both be RUNNING`,
          { stepStatus: stepRow.status, runStatus: runRow.status },
        );
      }
      if (!stepRow.in_active_plan) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot submit outcome for step that is not in the active plan',
          { taskId: targetTaskId, stepId: validStepId },
        );
      }

      const currentStepPlanVersion = stepRow.plan_version ?? 1;

      switch (input.kind) {
        case 'heartbeat': {
          const ttlMs =
            input.leaseTtlMs !== undefined
              ? assertPositiveSafeInt(input.leaseTtlMs, 'leaseTtlMs')
              : DEFAULT_LEASE_TTL_MS;
          const markExecutionStarted = input.markExecutionStarted === true;

          const hbRes = await tx.client.query<{
            readonly expires_at: Date | string;
            readonly last_heartbeat_at: Date | string;
          }>(
            `UPDATE opc.lease
             SET expires_at = clock_timestamp() + ($3::bigint * interval '1 millisecond'),
                 last_heartbeat_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2 AND active = true AND revoked = false
             RETURNING expires_at, last_heartbeat_at`,
            [tx.companyId, validLeaseId, ttlMs],
          );
          const hb = hbRes.rows[0];
          if (hb === undefined) {
            throw new OpcError('FENCING_EPOCH_STALE', 'Failed to renew active lease');
          }

          return {
            result: {
              kind: 'heartbeat',
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              fencingEpoch,
              expiresAt: parseTimestampColumn(hb.expires_at, 'lease.expires_at').iso,
              lastHeartbeatAt: parseTimestampColumn(
                hb.last_heartbeat_at,
                'lease.last_heartbeat_at',
              ).iso,
            },
            targetType: 'lease',
            targetId: validLeaseId,
            auditSummary: markExecutionStarted
              ? `Heartbeat renewed lease and marked execution started for step ${validStepId} (epoch=${fencingEpoch})`
              : `Heartbeat renewed lease for step ${validStepId} (epoch=${fencingEpoch})`,
            ...(markExecutionStarted
              ? {
                  auditMetadata: {
                    leaseId: validLeaseId,
                    runId: validRunId,
                    stepId: validStepId,
                    fencingEpoch,
                    executionStarted: true,
                  },
                }
              : {}),
          };
        }

        case 'checkpoint': {
          const validArtifactId = await validateArtifactBelongsToTask(
            tx.client,
            tx.companyId,
            targetTaskId,
            input.artifactId,
          );
          const cp = await insertStepCheckpoint(tx.client, {
            companyId: tx.companyId,
            taskId: targetTaskId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
            payload: input.payload,
            stepPlanVersion: currentStepPlanVersion,
            artifactId: validArtifactId,
          });

          return {
            result: {
              kind: 'checkpoint',
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              checkpointId: cp.checkpointId,
              seqNo: cp.seqNo,
              artifactId: cp.artifactId,
              createdAt: cp.createdAt,
            },
            targetType: 'checkpoint',
            targetId: cp.checkpointId,
            auditSummary: `Saved checkpoint #${cp.seqNo} for step ${validStepId}`,
            events: [
              buildStepCheckpointedEvent({
                taskId: targetTaskId,
                stepId: validStepId,
                runId: validRunId,
                leaseId: validLeaseId,
                checkpoint: cp,
              }),
            ],
          };
        }

        case 'register_wait': {
          const spec = normalizeWaitSpec(input);
          let checkpointId: string | null = null;
          const waitEvents: CommandOutboxEventInput[] = [];

          if (input.checkpointPayload !== undefined) {
            const validCpArtifact = await validateArtifactBelongsToTask(
              tx.client,
              tx.companyId,
              targetTaskId,
              input.checkpointArtifactId,
            );
            const cp = await insertStepCheckpoint(tx.client, {
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              payload: input.checkpointPayload,
              stepPlanVersion: currentStepPlanVersion,
              artifactId: validCpArtifact,
            });
            checkpointId = cp.checkpointId;
            waitEvents.push(
              buildStepCheckpointedEvent({
                taskId: targetTaskId,
                stepId: validStepId,
                runId: validRunId,
                leaseId: validLeaseId,
                checkpoint: cp,
              }),
            );
          }

          const reg = await registerWaitInsideTx(tx.client, {
            companyId: tx.companyId,
            taskId: targetTaskId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
            anchorId: spec.anchorId,
            anchorSequence: spec.anchorSequence,
            waitKind: spec.waitKind,
            matchEventType: spec.matchEventType,
            matchCorrelationKey: spec.matchCorrelationKey,
            deadlineMs: spec.deadlineMs,
            deadlineAtIso: spec.deadlineAtIso,
            currentStepStatus: stepRow.status,
            currentRunStatus: runRow.status,
          });
          waitEvents.push(...reg.events);

          return {
            result: {
              kind: 'register_wait',
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              waitId: reg.waitId,
              anchorId: reg.anchorId,
              anchorSequence: reg.anchorSequence,
              waitKind: reg.waitKind,
              waitState: reg.waitState,
              stepStatus: reg.stepStatus,
              runStatus: reg.runStatus,
              matchedEventId: reg.matchedEventId,
              wokenImmediately: reg.wokenImmediately,
              deadlineAt: reg.deadlineAtIso,
              checkpointId,
            },
            targetType: 'wait_registration',
            targetId: reg.waitId,
            auditSummary: reg.wokenImmediately
              ? `Registered ${reg.waitKind} wait ${reg.waitId} and woke step immediately`
              : `Registered ${reg.waitKind} wait ${reg.waitId} (PENDING)`,
            events: waitEvents,
          };
        }

        case 'submit_result': {
          const validArtifactId = await validateArtifactBelongsToTask(
            tx.client,
            tx.companyId,
            targetTaskId,
            input.artifactId,
          );
          const outputObj = input.output ?? {};
          const outputJson = serializeJsonObject(outputObj, 'output');

          assertStepTransition(stepRow.status, 'VERIFYING');

          const existingResult = await tx.client.query<{ readonly id: string }>(
            `SELECT id FROM opc.step_result
             WHERE company_id = $1 AND step_id = $2 AND run_id = $3`,
            [tx.companyId, validStepId, validRunId],
          );
          if (existingResult.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'Step result already submitted for this run');
          }

          const stepResultId = randomUUID();
          await tx.client.query(
            `INSERT INTO opc.step_result (
               company_id, id, task_id, step_id, run_id, lease_id,
               producer_principal_id, verdict, output_json, artifact_id
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8::jsonb, $9)`,
            [
              tx.companyId,
              stepResultId,
              targetTaskId,
              validStepId,
              validRunId,
              validLeaseId,
              tx.actor.principalId,
              outputJson,
              validArtifactId,
            ],
          );

          await tx.client.query(
            `UPDATE opc.lease
             SET active = false,
                 released_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2 AND active = true`,
            [tx.companyId, validLeaseId],
          );

          await tx.client.query(
            `UPDATE opc.step
             SET status = 'VERIFYING',
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validStepId],
          );

          const submitEvents: CommandOutboxEventInput[] = [
            {
              eventType: 'step.result_submitted',
              aggregateType: 'step',
              aggregateId: validStepId,
              correlationKey: validStepId,
              payload: {
                taskId: targetTaskId,
                stepId: validStepId,
                runId: validRunId,
                leaseId: validLeaseId,
                stepResultId,
                producerPrincipalId: tx.actor.principalId,
                artifactId: validArtifactId,
              },
            },
          ];

          let nextTaskStatus: TaskStatus = taskRow.status;
          if (taskRow.status === 'ACTIVE') {
            const allStepStatuses = await tx.client.query<{ readonly status: StepStatus }>(
              `SELECT status FROM opc.step WHERE company_id = $1 AND task_id = $2 AND in_active_plan = true`,
              [tx.companyId, targetTaskId],
            );
            const allReadyForVerify =
              allStepStatuses.rows.length > 0 &&
              allStepStatuses.rows.every(
                (r) => r.status === 'VERIFYING' || r.status === 'SUCCEEDED',
              );
            if (allReadyForVerify) {
              assertTaskTransition('ACTIVE', 'VERIFYING');
              const taskUpdateRes = await tx.client.query<{ readonly version: string | number }>(
                `UPDATE opc.task
                 SET status = 'VERIFYING',
                     version = version + 1,
                     updated_at = clock_timestamp()
                 WHERE company_id = $1 AND id = $2
                 RETURNING version`,
                [tx.companyId, targetTaskId],
              );
              nextTaskStatus = 'VERIFYING';
              const newTaskVersion = parseSafeIntColumn(
                taskUpdateRes.rows[0]!.version,
                'task.version',
              );
              submitEvents.push({
                eventType: 'task.transitioned',
                aggregateType: 'task',
                aggregateId: targetTaskId,
                correlationKey: targetTaskId,
                payload: {
                  taskId: targetTaskId,
                  fromStatus: 'ACTIVE',
                  toStatus: 'VERIFYING',
                  version: newTaskVersion,
                  reason: 'all_steps_submitted_for_verification',
                  completedAt: null,
                },
              });
            }
          }

          return {
            result: {
              kind: 'submit_result',
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              stepResultId,
              verdict: 'PENDING',
              stepStatus: 'VERIFYING',
              taskStatus: nextTaskStatus,
              artifactId: validArtifactId,
            },
            targetType: 'step_result',
            targetId: stepResultId,
            auditSummary: `Submitted result ${stepResultId} for step ${validStepId} (VERIFYING)`,
            events: submitEvents,
          };
        }

        case 'request_clarification': {
          const spec = normalizeWaitSpec({
            anchorId: input.anchorId,
            anchorSequence: input.anchorSequence,
            waitKind: 'EVENT',
            matchEventType: 'clarification.answered',
            matchCorrelationKey: null,
            ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
          });
          const question = assertNonEmptyText(input.question, 'question');
          const rationale = assertNonEmptyText(input.rationale, 'rationale');
          const validThreadId =
            input.threadId !== undefined && input.threadId !== null
              ? assertUuidString(input.threadId, 'threadId')
              : null;
          const options = normalizeStringArrayField(input.options, 'options');
          const requiredMaterials = normalizeStringArrayField(
            input.requiredMaterials,
            'requiredMaterials',
          );
          const resumeHint =
            input.resumeHint !== undefined ? input.resumeHint.trim() : '';

          if (validThreadId !== null) {
            const threadCheck = await tx.client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.conversation_thread
               WHERE company_id = $1 AND id = $2 AND task_id = $3
               FOR SHARE`,
              [tx.companyId, validThreadId, targetTaskId],
            );
            if (threadCheck.rows[0] === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Clarification thread does not belong to this task',
                { threadId: validThreadId, taskId: targetTaskId },
              );
            }
          }

          const existingOpen = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.clarification_request
             WHERE company_id = $1 AND step_id = $2 AND status = 'OPEN'
             FOR UPDATE`,
            [tx.companyId, validStepId],
          );
          if (existingOpen.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'Step already has an OPEN clarification request', {
              stepId: validStepId,
              clarificationId: existingOpen.rows[0]!.id,
            });
          }

          let checkpointId: string | null = null;
          const clarificationEvents: CommandOutboxEventInput[] = [];
          if (input.checkpointPayload !== undefined) {
            const validCpArtifact = await validateArtifactBelongsToTask(
              tx.client,
              tx.companyId,
              targetTaskId,
              input.checkpointArtifactId,
            );
            const cp = await insertStepCheckpoint(tx.client, {
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              payload: input.checkpointPayload,
              stepPlanVersion: currentStepPlanVersion,
              artifactId: validCpArtifact,
            });
            checkpointId = cp.checkpointId;
            clarificationEvents.push(
              buildStepCheckpointedEvent({
                taskId: targetTaskId,
                stepId: validStepId,
                runId: validRunId,
                leaseId: validLeaseId,
                checkpoint: cp,
              }),
            );
          }

          const clarificationId = randomUUID();
          const derivedCorrelationKey = `clarification:${clarificationId}`;
          await tx.client.query(
            `INSERT INTO opc.clarification_request (
               company_id, id, thread_id, task_id, step_id, run_id, plan_version,
               question, rationale, options_json, required_materials_json, resume_hint,
               correlation_key, status, idempotency_key
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, 'OPEN', $14)`,
            [
              tx.companyId,
              clarificationId,
              validThreadId,
              targetTaskId,
              validStepId,
              validRunId,
              taskRow.plan_version,
              question,
              rationale,
              JSON.stringify(options),
              JSON.stringify(requiredMaterials),
              resumeHint,
              derivedCorrelationKey,
              tx.idempotencyKey!,
            ],
          );

          const reg = await registerWaitInsideTx(tx.client, {
            companyId: tx.companyId,
            taskId: targetTaskId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
            anchorId: spec.anchorId,
            anchorSequence: spec.anchorSequence,
            waitKind: 'EVENT',
            matchEventType: 'clarification.answered',
            matchCorrelationKey: derivedCorrelationKey,
            deadlineMs: spec.deadlineMs,
            deadlineAtIso: null,
            currentStepStatus: stepRow.status,
            currentRunStatus: runRow.status,
          });
          clarificationEvents.push(...reg.events);
          clarificationEvents.push({
            eventType: 'clarification.requested',
            aggregateType: 'clarification_request',
            aggregateId: clarificationId,
            correlationKey: derivedCorrelationKey,
            payload: {
              clarificationId,
              threadId: validThreadId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              planVersion: taskRow.plan_version,
              waitId: reg.waitId,
              correlationKey: derivedCorrelationKey,
              question,
              rationale,
              options,
              requiredMaterials,
              resumeHint,
            },
          });

          return {
            result: {
              kind: 'request_clarification',
              companyId: tx.companyId,
              taskId: targetTaskId,
              stepId: validStepId,
              runId: validRunId,
              leaseId: validLeaseId,
              planVersion: taskRow.plan_version,
              clarificationId,
              waitId: reg.waitId,
              waitState: reg.waitState,
              stepStatus: reg.stepStatus,
              runStatus: reg.runStatus,
              correlationKey: derivedCorrelationKey,
              checkpointId,
            },
            targetType: 'clarification_request',
            targetId: clarificationId,
            auditSummary: `Requested clarification ${clarificationId} for step ${validStepId}`,
            events: clarificationEvents,
          };
        }
      }
    },
  });
}

/**
 * Independently verifies a submitted step result (`PASS | RETRY | FAIL`).
 * Enforces Separation of Duties (`verifier !== producer_principal_id` -> `SEPARATION_OF_DUTIES_VIOLATION`),
 * updates `opc.step_result` + `opc.run` + `opc.step`, and binds `artifact_version.verification_ref` on `PASS`.
 */
export async function verifyStep(
  bus: CommandBus,
  input: VerifyStepInput,
): Promise<CommandExecutionResult<VerifyStepResult>> {
  const validStepId = stepId(input.stepId);
  if (!STEP_VERIFICATION_VERDICTS.includes(input.verdict)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid verdict: ${String(input.verdict)}`);
  }
  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  const notes = input.notes !== undefined ? assertNonEmptyText(input.notes, 'notes') : null;
  const expectedResultId =
    input.expectedResultId !== undefined
      ? assertUuidString(input.expectedResultId, 'expectedResultId')
      : undefined;

  return await bus.execute<VerifyStepResult>({
    command: 'VerifyStep',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      stepId: validStepId,
      verdict: input.verdict,
      evidenceRef,
      notes,
      ...(expectedResultId !== undefined ? { expectedResultId } : {}),
    },
    resolveAuthContext: async (tx) => {
      const latestResult = (
        await tx.client.query<{ readonly producer_principal_id: string }>(
          `SELECT producer_principal_id
           FROM opc.step_result
           WHERE company_id = $1 AND step_id = $2
           ORDER BY submitted_at DESC
           LIMIT 1`,
          [tx.companyId, validStepId],
        )
      ).rows[0];
      const primarySentinel = principalId('00000000-0000-0000-0000-000000000000');
      const altSentinel = principalId('00000000-0000-0000-0000-000000000001');
      const sentinelProducerId =
        tx.actor.principalId === primarySentinel ? altSentinel : primarySentinel;

      return {
        resource: {
          companyId: tx.companyId,
          producerPrincipalId:
            latestResult !== undefined
              ? principalId(latestResult.producer_principal_id)
              : sentinelProducerId,
        },
      };
    },
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.step WHERE company_id = $1 AND id = $2',
          [tx.companyId, validStepId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: task -> step -> step_result -> run.
      const taskRow = (
        await tx.client.query<{ readonly status: TaskStatus; readonly version: string | number }>(
          `SELECT status, version FROM opc.task WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows[0];
      const stepRow = (
        await tx.client.query<{
          readonly status: StepStatus;
          readonly retry_count: number;
          readonly max_retries: number;
          readonly version: string | number;
          readonly in_active_plan: boolean;
        }>(
          `SELECT status, retry_count, max_retries, version, in_active_plan
           FROM opc.step
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validStepId],
        )
      ).rows[0];

      if (taskRow === undefined || stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task or step not found or access denied');
      }
      if (!stepRow.in_active_plan) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot verify step that is not in the active plan',
          { taskId: targetTaskId, stepId: validStepId },
        );
      }

      const pendingResult = (
        await tx.client.query<{
          readonly id: string;
          readonly run_id: string;
          readonly producer_principal_id: string;
          readonly artifact_id: string | null;
        }>(
          `SELECT id, run_id, producer_principal_id, artifact_id
           FROM opc.step_result
           WHERE company_id = $1 AND step_id = $2 AND verdict = 'PENDING'
           ORDER BY submitted_at DESC
           LIMIT 1
           FOR UPDATE`,
          [tx.companyId, validStepId],
        )
      ).rows[0];
      if (pendingResult === undefined) {
        if (expectedResultId !== undefined) {
          throw new OpcError('CONFLICT_CAS', 'Displayed step result is no longer pending', {
            stepId: validStepId,
            expectedResultId,
          });
        }
        throw new OpcError('INVALID_STATE_TRANSITION', 'No pending step_result found for step', {
          stepId: validStepId,
          stepStatus: stepRow.status,
        });
      }
      if (expectedResultId !== undefined && pendingResult.id !== expectedResultId) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Displayed step result has been superseded by a newer submission',
          {
            stepId: validStepId,
            expectedResultId,
            currentPendingResultId: pendingResult.id,
          },
        );
      }

      if (pendingResult.producer_principal_id === tx.actor.principalId) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Producer cannot verify its own step result',
        );
      }

      let targetStepStatus: StepStatus;
      let targetRunStatus: RunStatus;
      let nextRetryCount = stepRow.retry_count;

      if (input.verdict === 'PASS') {
        targetStepStatus = 'SUCCEEDED';
        targetRunStatus = 'SUCCEEDED';
      } else if (input.verdict === 'RETRY') {
        if (stepRow.retry_count >= stepRow.max_retries) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Step has exhausted maxRetries for RETRY verdict',
            {
              stepId: validStepId,
              retryCount: stepRow.retry_count,
              maxRetries: stepRow.max_retries,
            },
          );
        }
        targetStepStatus = 'RETRY_READY';
        targetRunStatus = 'FAILED';
        nextRetryCount += 1;
      } else {
        targetStepStatus = 'FAILED';
        targetRunStatus = 'FAILED';
      }

      assertStepTransition(stepRow.status, targetStepStatus);

      const targetRunId = runId(pendingResult.run_id);
      const runRow = (
        await tx.client.query<{ readonly status: RunStatus }>(
          `SELECT status FROM opc.run WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, targetRunId],
        )
      ).rows[0];
      if (runRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Run not found for step result');
      }

      assertRunTransition(runRow.status, targetRunStatus);

      const srUpdateRes = await tx.client.query<{ readonly verified_at: Date | string }>(
        `UPDATE opc.step_result
         SET verdict = $3,
             verifier_principal_id = $4,
             evidence_ref = $5,
             verification_notes = $6,
             verified_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND verdict = 'PENDING'
         RETURNING verified_at`,
        [
          tx.companyId,
          pendingResult.id,
          input.verdict,
          tx.actor.principalId,
          evidenceRef,
          notes,
        ],
      );
      if (srUpdateRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Pending step_result update conflicted');
      }
      const verifiedAt = parseTimestampColumn(
        srUpdateRes.rows[0].verified_at,
        'step_result.verified_at',
      ).iso;

      if (input.verdict === 'PASS' && pendingResult.artifact_id !== null) {
        await tx.client.query(
          `UPDATE opc.artifact_version
           SET verification_ref = $3
           WHERE company_id = $1 AND id = $2 AND verification_ref IS NULL`,
          [tx.companyId, pendingResult.artifact_id, evidenceRef],
        );
      }

      await tx.client.query(
        `UPDATE opc.run
         SET status = $3,
             ended_at = COALESCE(ended_at, clock_timestamp()),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, targetRunId, targetRunStatus],
      );

      await tx.client.query(
        `UPDATE opc.step
         SET status = $3,
             retry_count = $4,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validStepId, targetStepStatus, nextRetryCount],
      );

      const verifyEvents: CommandOutboxEventInput[] = [
        {
          eventType: 'step.verified',
          aggregateType: 'step',
          aggregateId: validStepId,
          correlationKey: validStepId,
          payload: {
            taskId: targetTaskId,
            stepId: validStepId,
            runId: targetRunId,
            stepResultId: pendingResult.id,
            verdict: input.verdict,
            stepStatus: targetStepStatus,
            runStatus: targetRunStatus,
            verifierPrincipalId: tx.actor.principalId,
            evidenceRef,
            verifiedAt,
          },
        },
      ];

      let nextTaskStatus = taskRow.status;
      if (input.verdict === 'RETRY' && taskRow.status === 'VERIFYING') {
        assertTaskTransition('VERIFYING', 'ACTIVE');
        const tRes = await tx.client.query<{ readonly version: string | number }>(
          `UPDATE opc.task
           SET status = 'ACTIVE',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2
           RETURNING version`,
          [tx.companyId, targetTaskId],
        );
        nextTaskStatus = 'ACTIVE';
        const nextTaskVersion = parseSafeIntColumn(tRes.rows[0]!.version, 'task.version');
        verifyEvents.push({
          eventType: 'task.transitioned',
          aggregateType: 'task',
          aggregateId: targetTaskId,
          correlationKey: targetTaskId,
          payload: {
            taskId: targetTaskId,
            fromStatus: 'VERIFYING',
            toStatus: 'ACTIVE',
            version: nextTaskVersion,
            reason: 'step_retry_requested',
            completedAt: null,
          },
        });
      }

      return {
        result: {
          companyId: tx.companyId,
          taskId: targetTaskId,
          stepId: validStepId,
          runId: targetRunId,
          stepResultId: pendingResult.id,
          verdict: input.verdict,
          stepStatus: targetStepStatus,
          runStatus: targetRunStatus,
          taskStatus: nextTaskStatus,
          verifierPrincipalId: tx.actor.principalId,
          evidenceRef,
          verifiedAt,
        },
        targetType: 'step_result',
        targetId: pendingResult.id,
        auditSummary: `Verified step ${validStepId} with verdict ${input.verdict}`,
        events: verifyEvents,
      };
    },
  });
}

export interface GetTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId: TaskId;
}

/**
 * Reads a single task with its step DAG via `QueryAuthorizedView`.
 */
export async function getTask(
  bus: CommandBus,
  input: GetTaskInput,
): Promise<CommandExecutionResult<TaskDetailView>> {
  const validTaskId = taskId(input.taskId);

  return await bus.execute<TaskDetailView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: { view: 'GetTask', taskId: validTaskId },
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.task WHERE id = $1',
          [validTaskId],
        )
      ).rows[0];
      if (row === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      return {
        resource: { companyId: companyId(row.company_id) },
      };
    },
    handler: async (tx) => {
      const taskRow = (
        await tx.client.query<RawTaskSummaryRow>(
          `SELECT ${TASK_SUMMARY_COLUMNS}
           FROM opc.task
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, validTaskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }

      const stepRows = await tx.client.query<{
        readonly id: string;
        readonly step_key: string;
        readonly title: string;
        readonly execution_tier: ExecutionTier;
        readonly capability_ref: string | null;
        readonly input_json: Record<string, unknown>;
        readonly status: StepStatus;
        readonly epoch: string | number;
        readonly max_retries: number;
        readonly retry_count: number;
        readonly assigned_principal_id: string | null;
        readonly envelope_id: string | null;
        readonly version: string | number;
        readonly plan_version: number;
        readonly in_active_plan: boolean;
        readonly required_capabilities_json: unknown;
        readonly required_role_ref: string | null;
        readonly fallback_policy: StepFallbackPolicy;
        readonly acceptance_criteria_json: unknown;
        readonly blocked_reason: string | null;
      }>(
        `SELECT
           id, step_key, title, execution_tier, capability_ref, input_json,
           status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version,
           plan_version, in_active_plan, required_capabilities_json, required_role_ref,
           fallback_policy, acceptance_criteria_json, blocked_reason
         FROM opc.step
         WHERE company_id = $1 AND task_id = $2
         ORDER BY created_at ASC, id ASC`,
        [tx.companyId, validTaskId],
      );

      const depRows = await tx.client.query<{
        readonly step_id: string;
        readonly depends_on_step_id: string;
      }>(
        `SELECT step_id, depends_on_step_id
         FROM opc.step_dependency
         WHERE company_id = $1 AND task_id = $2`,
        [tx.companyId, validTaskId],
      );
      const depsByStep = new Map<string, StepId[]>();
      for (const d of depRows.rows) {
        const list = depsByStep.get(d.step_id) ?? [];
        list.push(stepId(d.depends_on_step_id));
        depsByStep.set(d.step_id, list);
      }

      const detail: TaskDetailView = {
        ...mapTaskSummaryRow(taskRow),
        steps: stepRows.rows.map((s) => ({
          stepId: stepId(s.id),
          stepKey: s.step_key,
          title: s.title,
          executionTier: s.execution_tier,
          capabilityRef: s.capability_ref,
          input: s.input_json,
          status: s.status,
          epoch: parseSafeIntColumn(s.epoch, 'step.epoch'),
          maxRetries: s.max_retries,
          retryCount: s.retry_count,
          assignedPrincipalId:
            s.assigned_principal_id !== null ? principalId(s.assigned_principal_id) : null,
          envelopeId: s.envelope_id !== null ? envelopeId(s.envelope_id) : null,
          version: parseSafeIntColumn(s.version, 'step.version'),
          dependsOnStepIds: depsByStep.get(s.id) ?? [],
          planVersion: s.plan_version,
          inActivePlan: s.in_active_plan === true,
          requiredCapabilities: parseJsonStringArray(s.required_capabilities_json),
          requiredRoleRef: s.required_role_ref ?? null,
          fallbackPolicy: s.fallback_policy ?? 'BLOCK',
          acceptanceCriteria: parseJsonStringArray(s.acceptance_criteria_json),
          blockedReason: s.blocked_reason ?? null,
        })),
      };

      return {
        result: detail,
        targetType: 'task',
        targetId: validTaskId,
        auditSummary: `Read task ${validTaskId}`,
      };
    },
  });
}

export interface ListTasksInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: TaskStatus;
  readonly limit?: number;
}

/**
 * Lists tasks for a company via `QueryAuthorizedView`.
 */
export async function listTasks(
  bus: CommandBus,
  input: ListTasksInput,
): Promise<CommandExecutionResult<readonly TaskSummaryView[]>> {
  if (input.status !== undefined && !TASK_STATUSES.includes(input.status)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid status filter: ${String(input.status)}`);
  }
  const limit = input.limit !== undefined ? assertPositiveSafeInt(input.limit, 'limit') : 100;

  return await bus.execute<readonly TaskSummaryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListTasks',
      status: input.status ?? null,
      limit,
    },
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      const statusClause = input.status !== undefined ? 'AND status = $3' : '';
      if (input.status !== undefined) {
        params.push(input.status);
      }

      const res = await tx.client.query<RawTaskSummaryRow>(
        `SELECT ${TASK_SUMMARY_COLUMNS}
         FROM opc.task
         WHERE company_id = $1 ${statusClause}
         ORDER BY priority DESC, created_at ASC
         LIMIT $2`,
        params,
      );

      const tasks: TaskSummaryView[] = res.rows.map(mapTaskSummaryRow);

      return {
        result: tasks,
        targetType: 'task',
        targetId: tx.companyId,
        auditSummary: `Listed ${tasks.length} task(s)`,
      };
    },
  });
}

export interface GetLatestStepCheckpointInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly stepId: StepId;
}

/**
 * Fetches the latest saved checkpoint for a step via `QueryAuthorizedView`.
 */
export async function getLatestStepCheckpoint(
  bus: CommandBus,
  input: GetLatestStepCheckpointInput,
): Promise<CommandExecutionResult<StepCheckpointView | null>> {
  const validStepId = stepId(input.stepId);

  return await bus.execute<StepCheckpointView | null>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: { view: 'GetLatestStepCheckpoint', stepId: validStepId },
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.step WHERE id = $1',
          [validStepId],
        )
      ).rows[0];
      if (row === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }
      return {
        resource: { companyId: companyId(row.company_id) },
      };
    },
    handler: async (tx) => {
      const latest = await fetchLatestStepCheckpoint(tx.client, tx.companyId, validStepId);
      return {
        result: latest,
        targetType: 'step',
        targetId: validStepId,
        auditSummary: `Queried latest checkpoint for step ${validStepId}`,
      };
    },
  });
}

// ============================================================================
// Clarification Answer, Task Replan & Safe Task Controls (F-001..F-010)
// ============================================================================

export interface AnswerClarificationRequestInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly clarificationId: string;
  readonly answerText: string;
  readonly answerAttachmentIds?: readonly string[];
}

export interface AnswerClarificationRequestResult {
  readonly clarificationId: string;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly threadId: string | null;
  readonly correlationKey: string;
  readonly status: 'ANSWERED';
  readonly answerText: string;
  readonly answerAttachmentIds: readonly string[];
  readonly answeredByPrincipalId: PrincipalId;
  readonly answeredAt: string;
}

export interface ReplanUpdateStepInput {
  readonly stepKey: string;
  readonly title?: string;
  readonly executionTier?: ExecutionTier;
  readonly capabilityRef?: string | null;
  readonly input?: Record<string, unknown>;
  readonly maxRetries?: number;
  readonly assignedPrincipalId?: PrincipalId | null;
  readonly envelopeId?: EnvelopeId | null;
  readonly dependsOnStepKeys?: readonly string[];
  readonly requiredCapabilities?: readonly string[];
  readonly requiredRoleRef?: string | null;
  readonly fallbackPolicy?: StepFallbackPolicy;
  readonly acceptanceCriteria?: readonly string[];
}

export interface ReplanTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly expectedVersion: number;
  readonly expectedPlanVersion: number;
  readonly proposerPrincipalId?: PrincipalId | null;
  readonly title?: string;
  readonly goal?: string;
  readonly acceptanceCriteria?: readonly unknown[];
  readonly changeSummary: string;
  readonly reuseStepKeys?: readonly string[];
  readonly cancelStepKeys?: readonly string[];
  readonly supersedeStepKeys?: readonly string[];
  readonly updateSteps?: readonly ReplanUpdateStepInput[];
  readonly addSteps?: readonly CreateTaskStepInput[];
  readonly invalidateApprovalsForStepKeys?: readonly string[];
  readonly invalidateAllPendingApprovals?: boolean;
  readonly extraT0ToolValidators?: T0ToolValidatorRegistry | undefined;
  readonly replanRequestDigest?: string | undefined;
}

export interface ReplanTaskResult {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly status: TaskStatus;
  readonly version: number;
  readonly previousPlanVersion: number;
  readonly planVersion: number;
  readonly planVersionRecordId: string;
  readonly changeSummary: string;
  readonly reusedStepKeys: readonly string[];
  readonly cancelledStepKeys: readonly string[];
  readonly supersededStepKeys: readonly string[];
  readonly updatedStepKeys: readonly string[];
  readonly addedStepKeys: readonly string[];
  readonly invalidatedApprovalIds: readonly ApprovalId[];
  readonly cancelledActionIntentIds: readonly ActionId[];
  readonly unresolvedExternalAttempts: readonly StepExternalAttemptRef[];
  readonly steps: readonly TaskStepView[];
}

export interface PauseTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly expectedVersion: number;
  readonly reason: string;
}

export interface PauseTaskResult {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly status: TaskStatus;
  readonly paused: true;
  readonly pausedReason: string;
  readonly pausedAt: string;
  readonly version: number;
}

export interface ResumeTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly expectedVersion: number;
  readonly reason?: string;
}

export interface ResumeTaskResult {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly status: TaskStatus;
  readonly paused: false;
  readonly pausedReason: null;
  readonly pausedAt: null;
  readonly version: number;
}

export interface CancelTaskSafeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId: TaskId;
  readonly expectedVersion: number;
  readonly reason: string;
}

export interface CancelTaskSafeResult {
  readonly taskId: TaskId;
  readonly companyId: CompanyId;
  readonly fromStatus: TaskStatus;
  readonly status: 'CANCELLED';
  readonly version: number;
  readonly cancelledStepKeys: readonly string[];
  readonly alreadyCompletedStepKeys: readonly string[];
  readonly invalidatedApprovalIds: readonly ApprovalId[];
  readonly cancelledActionIntentIds: readonly ActionId[];
  readonly confirmedExternalActions: readonly StepExternalAttemptRef[];
  readonly unresolvedExternalActions: readonly StepExternalAttemptRef[];
}

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(['COMPLETED', 'FAILED', 'CANCELLED']);
const TERMINAL_STEP_STATUSES = new Set<StepStatus>(['SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST']);
const TERMINAL_RUN_STATUSES = new Set<RunStatus>(['SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST']);

async function cancelStepAndRunsInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly stepId: StepId;
    readonly currentStepStatus: StepStatus;
    readonly markInactive: boolean;
  },
): Promise<void> {
  if (
    params.currentStepStatus === 'LEASED' ||
    params.currentStepStatus === 'RUNNING' ||
    params.currentStepStatus === 'VERIFYING'
  ) {
    assertStepTransition(params.currentStepStatus, 'CANCELLING');
    assertStepTransition('CANCELLING', 'CANCELLED');
  } else {
    assertStepTransition(params.currentStepStatus, 'CANCELLED');
  }

  await client.query(
    `UPDATE opc.step
     SET status = 'CANCELLED',
         in_active_plan = CASE WHEN $3 THEN false ELSE in_active_plan END,
         epoch = epoch + 1,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2`,
    [params.companyId, params.stepId, params.markInactive],
  );

  await client.query(
    `UPDATE opc.lease
     SET active = false,
         revoked = true,
         released_at = clock_timestamp()
     WHERE company_id = $1 AND step_id = $2 AND active = true`,
    [params.companyId, params.stepId],
  );

  const runRows = (
    await client.query<{ readonly id: string; readonly status: RunStatus }>(
      `SELECT id, status
       FROM opc.run
       WHERE company_id = $1 AND step_id = $2
       ORDER BY id ASC
       FOR UPDATE`,
      [params.companyId, params.stepId],
    )
  ).rows;
  for (const r of runRows) {
    if (TERMINAL_RUN_STATUSES.has(r.status)) {
      continue;
    }
    if (r.status === 'RUNNING' || r.status === 'WAITING' || r.status === 'CHECKPOINTED') {
      assertRunTransition(r.status, 'CANCELLING');
      assertRunTransition('CANCELLING', 'CANCELLED');
    } else {
      assertRunTransition(r.status, 'CANCELLED');
    }
    await client.query(
      `UPDATE opc.run
       SET status = 'CANCELLED',
           ended_at = COALESCE(ended_at, clock_timestamp()),
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND id = $2`,
      [params.companyId, r.id],
    );
  }

  await client.query(
    `UPDATE opc.wait_registration
     SET state = 'CANCELLED',
         version = version + 1,
         resolved_at = clock_timestamp()
     WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
    [params.companyId, params.stepId],
  );

  if (await hasClarificationTableInTx(client)) {
    await client.query(
      `UPDATE opc.clarification_request
       SET status = 'CANCELLED'
       WHERE company_id = $1 AND step_id = $2 AND status = 'OPEN'`,
      [params.companyId, params.stepId],
    );
  }
}

async function hasClarificationTableInTx(client: PoolClient): Promise<boolean> {
  const res = await client.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.clarification_request')::text AS exists`,
  );
  return res.rows[0]?.exists !== null && res.rows[0]?.exists !== undefined;
}

/**
 * Shared cancellation fencing sweep for both `cancelTaskSafe` and `transitionTask`:
 * locks task steps in canonical order, cancels non-terminal steps/runs on `CANCELLED` (preserving `SUCCEEDED`),
 * revokes active leases, cancels pending waits and open clarifications, and revokes pending/active approvals.
 */
async function fenceAndCancelTaskInTx(
  tx: LockedCommandTx,
  params: {
    readonly taskId: TaskId;
    readonly targetStatus: 'CANCELLING' | 'CANCELLED';
    readonly reason: string;
  },
): Promise<{
  readonly cancelledStepKeys: readonly string[];
  readonly alreadyCompletedStepKeys: readonly string[];
  readonly revocation: Awaited<ReturnType<typeof revokeStepApprovalsInTx>>;
}> {
  const stepRows = (
    await tx.client.query<{
      readonly id: string;
      readonly step_key: string;
      readonly status: StepStatus;
    }>(
      `SELECT id, step_key, status
       FROM opc.step
       WHERE company_id = $1 AND task_id = $2
       ORDER BY created_at ASC, id ASC
       FOR UPDATE`,
      [tx.companyId, params.taskId],
    )
  ).rows;

  const cancelledStepKeys: string[] = [];
  const alreadyCompletedStepKeys: string[] = [];
  if (params.targetStatus === 'CANCELLED') {
    for (const s of stepRows) {
      if (s.status === 'SUCCEEDED') {
        alreadyCompletedStepKeys.push(s.step_key);
        continue;
      }
      if (TERMINAL_STEP_STATUSES.has(s.status)) {
        continue;
      }
      await cancelStepAndRunsInTx(tx.client, {
        companyId: tx.companyId,
        stepId: stepId(s.id),
        currentStepStatus: s.status,
        markInactive: false,
      });
      cancelledStepKeys.push(s.step_key);
    }
  }

  await tx.client.query(
    `UPDATE opc.lease
     SET active = false,
         revoked = true,
         released_at = clock_timestamp()
     WHERE company_id = $1 AND task_id = $2 AND active = true`,
    [tx.companyId, params.taskId],
  );

  await tx.client.query(
    `UPDATE opc.wait_registration
     SET state = 'CANCELLED',
         version = version + 1,
         resolved_at = clock_timestamp()
     WHERE company_id = $1 AND task_id = $2 AND state = 'PENDING'`,
    [tx.companyId, params.taskId],
  );

  if (await hasClarificationTableInTx(tx.client)) {
    await tx.client.query(
      `UPDATE opc.clarification_request
       SET status = 'CANCELLED'
       WHERE company_id = $1 AND task_id = $2 AND status = 'OPEN'`,
      [tx.companyId, params.taskId],
    );
  }

  const revocation = await revokeStepApprovalsInTx(tx, {
    stepIds: stepRows.map((s) => stepId(s.id)),
    revokerPrincipalId: tx.actor.principalId,
    reason: params.reason,
  });

  return {
    cancelledStepKeys,
    alreadyCompletedStepKeys,
    revocation,
  };
}

/**
 * Answers an `OPEN` clarification request (human-only, F-008) and emits `clarification.answered`
 * so `wakeDueWaits` resumes the parked step without touching `opc.approval`.
 */
export async function answerClarificationRequest(
  bus: CommandBus,
  input: AnswerClarificationRequestInput,
): Promise<CommandExecutionResult<AnswerClarificationRequestResult>> {
  const validClarificationId = assertUuidString(input.clarificationId, 'clarificationId');
  const answerText = assertNonEmptyText(input.answerText, 'answerText');
  const rawAttachmentIds = input.answerAttachmentIds ?? [];
  if (!Array.isArray(rawAttachmentIds)) {
    throw new OpcError('VALIDATION_ERROR', 'answerAttachmentIds must be an array of UUIDs');
  }
  const answerAttachmentIds: string[] = [];
  const seenAttIds = new Set<string>();
  for (let i = 0; i < rawAttachmentIds.length; i += 1) {
    const validAttId = assertUuidString(rawAttachmentIds[i]!, `answerAttachmentIds[${i}]`);
    if (!seenAttIds.has(validAttId)) {
      seenAttIds.add(validAttId);
      answerAttachmentIds.push(validAttId);
    }
  }

  return await bus.execute<AnswerClarificationRequestResult>({
    command: 'TransitionTask',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    recordTenantDenyAudit: true,
    deniedAuditTarget: {
      targetType: 'clarification_request',
      targetId: validClarificationId,
    },
    payload: {
      action: 'answer_clarification_request',
      clarificationId: validClarificationId,
      answerText,
      answerAttachmentIds,
    },
    resolveAuthContext: async (tx) => {
      const clarRow = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.clarification_request WHERE id = $1',
          [validClarificationId],
        )
      ).rows[0];
      if (clarRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Clarification request not found or access denied',
        );
      }

      const nestedCompanyIds: CompanyId[] = [];
      if (answerAttachmentIds.length > 0) {
        const attRows = (
          await tx.client.query<{ readonly id: string; readonly company_id: string }>(
            'SELECT id, company_id FROM opc.media_attachment WHERE id = ANY($1::uuid[])',
            [answerAttachmentIds],
          )
        ).rows;
        if (attRows.length !== answerAttachmentIds.length) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Media attachment not found or access denied',
          );
        }
        for (const r of attRows) {
          nestedCompanyIds.push(companyId(r.company_id));
        }
      }

      return {
        resource: {
          companyId: companyId(clarRow.company_id),
          ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
        },
      };
    },
    handler: async (tx) => {
      if (tx.actor.kind !== 'human' || !tx.actor.active) {
        const denyReason = 'Only active human principals can answer clarification requests';
        tx.recordPostRollbackDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'TransitionTask',
          targetType: 'clarification_request',
          targetId: validClarificationId,
          reason: denyReason,
          metadata: {
            action: 'answer_clarification_request',
            code: 'FORBIDDEN',
            actorKind: tx.actor.kind,
            actorActive: tx.actor.active,
          },
        });
        throw new OpcError('FORBIDDEN', denyReason, {
          principalId: tx.actor.principalId,
          kind: tx.actor.kind,
          active: tx.actor.active,
        });
      }
      if (!hasActiveGrant(tx.actor.grants, 'task.transition', tx.nowMs)) {
        const denyReason =
          'Actor lacks active task.transition grant to answer clarification requests';
        tx.recordPostRollbackDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'TransitionTask',
          targetType: 'clarification_request',
          targetId: validClarificationId,
          reason: denyReason,
          metadata: {
            action: 'answer_clarification_request',
            code: 'FORBIDDEN',
            requiredPermission: 'task.transition',
          },
        });
        throw new OpcError('FORBIDDEN', denyReason, {
          principalId: tx.actor.principalId,
        });
      }

      const preLookup = (
        await tx.client.query<{ readonly task_id: string; readonly step_id: string }>(
          'SELECT task_id, step_id FROM opc.clarification_request WHERE company_id = $1 AND id = $2',
          [tx.companyId, validClarificationId],
        )
      ).rows[0];
      if (preLookup === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Clarification request not found or access denied',
        );
      }

      const targetTaskId = taskId(preLookup.task_id);
      const targetStepId = stepId(preLookup.step_id);

      // Canonical lock order: task -> step -> clarification_request -> conversation_thread -> media_attachment.
      const taskRow = (
        await tx.client.query<{
          readonly status: TaskStatus;
          readonly created_by_principal_id: string;
          readonly owner_principal_id: string | null;
          readonly org_id: string | null;
          readonly metadata_json: unknown;
        }>(
          `SELECT status, created_by_principal_id, owner_principal_id, org_id, metadata_json
           FROM opc.task
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows[0];
      const stepRow = (
        await tx.client.query<{ readonly status: StepStatus; readonly in_active_plan: boolean }>(
          'SELECT status, in_active_plan FROM opc.step WHERE company_id = $1 AND id = $2 FOR SHARE',
          [tx.companyId, targetStepId],
        )
      ).rows[0];
      const clarRow = (
        await tx.client.query<{
          readonly id: string;
          readonly thread_id: string | null;
          readonly task_id: string;
          readonly step_id: string;
          readonly run_id: string;
          readonly correlation_key: string;
          readonly status: 'OPEN' | 'ANSWERED' | 'CANCELLED' | 'EXPIRED';
        }>(
          `SELECT id, thread_id, task_id, step_id, run_id, correlation_key, status
           FROM opc.clarification_request
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validClarificationId],
        )
      ).rows[0];

      if (
        taskRow === undefined ||
        stepRow === undefined ||
        clarRow === undefined ||
        clarRow.task_id !== targetTaskId ||
        clarRow.step_id !== targetStepId
      ) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Clarification request or target task/step not found',
        );
      }
      if (TERMINAL_TASK_STATUSES.has(taskRow.status) || taskRow.status === 'CANCELLING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot answer clarification while task is in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }
      if (!stepRow.in_active_plan || stepRow.status === 'CANCELLED' || stepRow.status === 'CANCELLING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot answer clarification for inactive or cancelled step (status=${stepRow.status})`,
          { stepId: targetStepId, status: stepRow.status, inActivePlan: stepRow.in_active_plan },
        );
      }
      if (clarRow.status !== 'OPEN') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Clarification request is in status ${clarRow.status} and cannot be answered`,
          { clarificationId: validClarificationId, status: clarRow.status },
        );
      }

      // Enforce task-level accountable owner, active org owner, or explicit task delegation (B2 F-001).
      const isTaskCreatorOrOwner =
        taskRow.created_by_principal_id === tx.actor.principalId ||
        taskRow.owner_principal_id === tx.actor.principalId;

      let isOrgOwner = false;
      if (!isTaskCreatorOrOwner && taskRow.org_id !== null) {
        const orgRow = (
          await tx.client.query<{ readonly owner_principal_id: string | null }>(
            `SELECT owner_principal_id
             FROM opc.organization
             WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'
             LIMIT 1`,
            [tx.companyId, taskRow.org_id],
          )
        ).rows[0];
        isOrgOwner = orgRow?.owner_principal_id === tx.actor.principalId;
      }

      let hasExplicitTaskDelegation = false;
      if (!isTaskCreatorOrOwner && !isOrgOwner) {
        const metadataRecord =
          typeof taskRow.metadata_json === 'object' &&
          taskRow.metadata_json !== null &&
          !Array.isArray(taskRow.metadata_json)
            ? (taskRow.metadata_json as Record<string, unknown>)
            : null;
        const delegatedPrincipals = metadataRecord?.['delegatedAnswerPrincipalIds'];
        if (
          Array.isArray(delegatedPrincipals) &&
          delegatedPrincipals.some(
            (entry) =>
              typeof entry === 'string' &&
              entry.trim().toLowerCase() === tx.actor.principalId.toLowerCase(),
          )
        ) {
          hasExplicitTaskDelegation = true;
        } else {
          const taskGrantRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.grant_record
             WHERE company_id = $1
               AND principal_id = $2
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > clock_timestamp())
               AND permission IN ('task.transition', 'clarification.answer', 'task.clarification.answer')
               AND scope_ref IN ($3, $4)
             LIMIT 1`,
            [
              tx.companyId,
              tx.actor.principalId,
              `task:${clarRow.task_id}`,
              `clarification:${clarRow.id}`,
            ],
          );
          hasExplicitTaskDelegation = taskGrantRes.rows.length > 0;
        }
      }

      if (!isTaskCreatorOrOwner && !isOrgOwner && !hasExplicitTaskDelegation) {
        const denyReason = 'Actor is not authorized to answer clarifications for this task';
        tx.recordPostRollbackDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'TransitionTask',
          targetType: 'clarification_request',
          targetId: clarRow.id,
          reason: denyReason,
          metadata: {
            action: 'answer_clarification_request',
            taskId: clarRow.task_id,
            clarificationId: clarRow.id,
            code: 'NOT_FOUND_OR_FORBIDDEN',
          },
        });
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', denyReason, {
          taskId: clarRow.task_id,
          clarificationId: clarRow.id,
        });
      }

      interface ClarificationThreadAuthRow {
        readonly id: string;
        readonly kind: 'inbox' | 'task';
        readonly task_id: string | null;
        readonly created_by_principal_id: string;
      }

      const authorizedThreadsById = new Map<string, ClarificationThreadAuthRow>();
      if (clarRow.thread_id !== null) {
        const clarThreadRow = (
          await tx.client.query<ClarificationThreadAuthRow>(
            `SELECT id, kind, task_id, created_by_principal_id
             FROM opc.conversation_thread
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, clarRow.thread_id],
          )
        ).rows[0];
        if (clarThreadRow === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Clarification thread not found or access denied',
            { threadId: clarRow.thread_id, taskId: targetTaskId },
          );
        }
        if (
          clarThreadRow.kind === 'inbox' &&
          clarThreadRow.created_by_principal_id !== tx.actor.principalId
        ) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Clarification thread not found or access denied',
            { threadId: clarRow.thread_id, taskId: targetTaskId },
          );
        }
        if (clarThreadRow.kind === 'task' && clarThreadRow.task_id !== clarRow.task_id) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Clarification thread not found or access denied',
            { threadId: clarRow.thread_id, taskId: targetTaskId },
          );
        }
        if (clarThreadRow.kind !== 'inbox' && clarThreadRow.kind !== 'task') {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Clarification thread not found or access denied',
            { threadId: clarRow.thread_id, taskId: targetTaskId },
          );
        }
        authorizedThreadsById.set(clarThreadRow.id, clarThreadRow);
      }

      const unboundAttachmentIdsToBind: string[] = [];
      if (answerAttachmentIds.length > 0) {
        const sortedAttachmentIds = [...answerAttachmentIds].sort();
        const attRows = (
          await tx.client.query<{
            readonly id: string;
            readonly task_id: string | null;
            readonly thread_id: string | null;
            readonly uploaded_by_principal_id: string;
            readonly direction: string;
          }>(
            `SELECT id, task_id, thread_id, uploaded_by_principal_id, direction
             FROM opc.media_attachment
             WHERE company_id = $1 AND id = ANY($2::uuid[])
             ORDER BY id ASC
             FOR UPDATE`,
            [tx.companyId, sortedAttachmentIds],
          )
        ).rows;
        const attById = new Map(attRows.map((row) => [row.id, row]));

        const extraThreadIds = [
          ...new Set(
            attRows
              .map((r) => r.thread_id)
              .filter((tid): tid is string => tid !== null && !authorizedThreadsById.has(tid)),
          ),
        ].sort();
        if (extraThreadIds.length > 0) {
          const extraThreadRows = (
            await tx.client.query<ClarificationThreadAuthRow>(
              `SELECT id, kind, task_id, created_by_principal_id
               FROM opc.conversation_thread
               WHERE company_id = $1 AND id = ANY($2::uuid[])
               ORDER BY id ASC
               FOR SHARE`,
              [tx.companyId, extraThreadIds],
            )
          ).rows;
          for (const tr of extraThreadRows) {
            authorizedThreadsById.set(tr.id, tr);
          }
        }

        for (const attId of sortedAttachmentIds) {
          const att = attById.get(attId);
          if (att === undefined || att.direction !== 'input') {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Attachment not found or not authorized for this principal/task',
              { attachmentId: attId, taskId: targetTaskId },
            );
          }

          const attThread =
            att.thread_id !== null ? authorizedThreadsById.get(att.thread_id) : undefined;
          if (att.thread_id !== null && attThread === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Attachment thread not found or access denied',
              { attachmentId: attId, threadId: att.thread_id, taskId: targetTaskId },
            );
          }

          if (att.task_id !== null) {
            if (att.task_id !== clarRow.task_id) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Attachment not found or not authorized for this principal/task',
                { attachmentId: attId, taskId: targetTaskId },
              );
            }
            if (att.thread_id !== null && att.thread_id !== clarRow.thread_id) {
              if (
                attThread === undefined ||
                attThread.kind !== 'task' ||
                attThread.task_id !== clarRow.task_id
              ) {
                throw new OpcError(
                  'NOT_FOUND_OR_FORBIDDEN',
                  'Attachment thread not authorized for this clarification task',
                  { attachmentId: attId, threadId: att.thread_id, taskId: targetTaskId },
                );
              }
            }
          } else {
            if (att.uploaded_by_principal_id !== tx.actor.principalId) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Attachment not found or not authorized for this principal/task',
                { attachmentId: attId, taskId: targetTaskId },
              );
            }
            if (att.thread_id !== null && att.thread_id !== clarRow.thread_id) {
              const allowedInboxThread =
                attThread !== undefined &&
                attThread.kind === 'inbox' &&
                attThread.created_by_principal_id === tx.actor.principalId;
              const allowedTaskThread =
                attThread !== undefined &&
                attThread.kind === 'task' &&
                attThread.task_id === clarRow.task_id;
              if (!allowedInboxThread && !allowedTaskThread) {
                throw new OpcError(
                  'NOT_FOUND_OR_FORBIDDEN',
                  'Attachment thread not authorized for this principal/task',
                  { attachmentId: attId, threadId: att.thread_id, taskId: targetTaskId },
                );
              }
            }
            unboundAttachmentIdsToBind.push(att.id);
          }
        }
      }

      if (unboundAttachmentIdsToBind.length > 0) {
        await tx.client.query(
          `UPDATE opc.media_attachment
           SET task_id = $3
           WHERE company_id = $1 AND id = ANY($2::uuid[]) AND task_id IS NULL`,
          [tx.companyId, unboundAttachmentIdsToBind, clarRow.task_id],
        );
      }

      const updRes = await tx.client.query<{ readonly answered_at: Date | string }>(
        `UPDATE opc.clarification_request
         SET status = 'ANSWERED',
             answer_text = $3,
             answer_attachment_ids = $4::uuid[],
             answered_by_principal_id = $5,
             answered_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND status = 'OPEN'
         RETURNING answered_at`,
        [
          tx.companyId,
          validClarificationId,
          answerText,
          answerAttachmentIds,
          tx.actor.principalId,
        ],
      );
      if (updRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Clarification request is no longer OPEN');
      }
      const answeredAt = parseTimestampColumn(
        updRes.rows[0].answered_at,
        'clarification_request.answered_at',
      ).iso;

      const targetRunId = runId(clarRow.run_id);
      const validThreadId = clarRow.thread_id;

      return {
        result: {
          clarificationId: validClarificationId,
          taskId: targetTaskId,
          stepId: targetStepId,
          runId: targetRunId,
          threadId: validThreadId,
          correlationKey: clarRow.correlation_key,
          status: 'ANSWERED',
          answerText,
          answerAttachmentIds,
          answeredByPrincipalId: tx.actor.principalId,
          answeredAt,
        },
        targetType: 'clarification_request',
        targetId: validClarificationId,
        auditSummary: `Answered clarification ${validClarificationId} for step ${targetStepId}`,
        events: [
          {
            eventType: 'clarification.answered',
            aggregateType: 'clarification_request',
            aggregateId: validClarificationId,
            correlationKey: clarRow.correlation_key,
            payload: {
              clarificationId: validClarificationId,
              taskId: targetTaskId,
              stepId: targetStepId,
              runId: targetRunId,
              threadId: validThreadId,
              correlationKey: clarRow.correlation_key,
              answerText,
              answerAttachmentIds,
              answeredByPrincipalId: tx.actor.principalId,
              answeredAt,
            },
          },
        ],
      };
    },
  });
}

function normalizeUniqueStepKeyList(raw: unknown, field: string): readonly string[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of stepKeys`, { field });
  }
  const result: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const key = assertNonEmptyText(raw[i] as string, `${field}[${i}]`);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  return result;
}

/**
 * Atomically replans an in-flight task DAG (`RouteOrgRequest`, human-only, F-001..F-005),
 * preserving untouched completed steps, cancelling/superseding removed steps, revoking affected approvals,
 * validating acyclicity & T0 bindings, bumping `task.plan_version`, and recording `opc.plan_version`.
 */
export async function replanTask(
  bus: CommandBus,
  input: ReplanTaskInput,
): Promise<CommandExecutionResult<ReplanTaskResult>> {
  const validTaskId = taskId(input.taskId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const expectedPlanVersion = assertPositiveSafeInt(
    input.expectedPlanVersion,
    'expectedPlanVersion',
  );
  const proposerPrincipalId =
    input.proposerPrincipalId !== undefined && input.proposerPrincipalId !== null
      ? principalId(input.proposerPrincipalId)
      : null;
  const newTitle = input.title !== undefined ? assertNonEmptyText(input.title, 'title') : undefined;
  if (input.goal !== undefined && typeof input.goal !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'goal must be a string');
  }
  const newGoal = input.goal;
  if (input.acceptanceCriteria !== undefined && !Array.isArray(input.acceptanceCriteria)) {
    throw new OpcError('VALIDATION_ERROR', 'acceptanceCriteria must be an array');
  }
  const newAcceptanceCriteriaJson =
    input.acceptanceCriteria !== undefined ? canonicalizeJson(input.acceptanceCriteria) : undefined;
  const changeSummary = assertNonEmptyText(input.changeSummary, 'changeSummary');
  if (input.replanRequestDigest !== undefined && typeof input.replanRequestDigest !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'replanRequestDigest must be a string', {
      field: 'replanRequestDigest',
    });
  }

  const reuseStepKeys = normalizeUniqueStepKeyList(input.reuseStepKeys, 'reuseStepKeys');
  const cancelStepKeys = normalizeUniqueStepKeyList(input.cancelStepKeys, 'cancelStepKeys');
  const supersedeStepKeys = normalizeUniqueStepKeyList(
    input.supersedeStepKeys,
    'supersedeStepKeys',
  );
  const invalidateApprovalsForStepKeys = normalizeUniqueStepKeyList(
    input.invalidateApprovalsForStepKeys,
    'invalidateApprovalsForStepKeys',
  );
  const invalidateAllPendingApprovals = input.invalidateAllPendingApprovals === true;

  const rawUpdateSteps = input.updateSteps ?? [];
  if (!Array.isArray(rawUpdateSteps)) {
    throw new OpcError('VALIDATION_ERROR', 'updateSteps must be an array');
  }
  const seenUpdateKeys = new Set<string>();
  interface NormalizedUpdateStep {
    readonly stepKey: string;
    readonly title?: string;
    readonly executionTier?: ExecutionTier;
    readonly capabilityRef?: string | null;
    readonly input?: Record<string, unknown>;
    readonly maxRetries?: number;
    readonly assignedPrincipalId?: PrincipalId | null;
    readonly envelopeId?: EnvelopeId | null;
    readonly dependsOnStepKeys?: readonly string[];
    readonly requiredCapabilities?: readonly string[];
    readonly requiredRoleRef?: string | null;
    readonly fallbackPolicy?: StepFallbackPolicy;
    readonly acceptanceCriteria?: readonly string[];
  }
  const updateSteps: NormalizedUpdateStep[] = [];
  for (let i = 0; i < rawUpdateSteps.length; i += 1) {
    const raw = rawUpdateSteps[i]!;
    const stepKey = assertNonEmptyText(raw.stepKey, `updateSteps[${i}].stepKey`);
    if (seenUpdateKeys.has(stepKey)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate updateSteps stepKey "${stepKey}"`, {
        stepKey,
      });
    }
    seenUpdateKeys.add(stepKey);

    if (raw.executionTier !== undefined && !EXECUTION_TIERS.includes(raw.executionTier)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Invalid executionTier "${String(raw.executionTier)}"`,
        { stepKey, executionTier: raw.executionTier },
      );
    }
    if (raw.input !== undefined) {
      serializeJsonObject(raw.input, `updateSteps[${i}].input`);
      validateStepInputArguments(raw.input, `updateSteps[${i}].input`);
    }
    let normalizedDeps: readonly string[] | undefined;
    if (raw.dependsOnStepKeys !== undefined) {
      normalizedDeps = normalizeUniqueStepKeyList(
        raw.dependsOnStepKeys,
        `updateSteps[${i}].dependsOnStepKeys`,
      );
      if (normalizedDeps.includes(stepKey)) {
        throw new OpcError('VALIDATION_ERROR', `Step "${stepKey}" cannot depend on itself`, {
          stepKey,
        });
      }
    }

    updateSteps.push({
      stepKey,
      ...(raw.title !== undefined ? { title: raw.title.trim() } : {}),
      ...(raw.executionTier !== undefined ? { executionTier: raw.executionTier } : {}),
      ...(raw.capabilityRef !== undefined
        ? {
            capabilityRef:
              raw.capabilityRef !== null
                ? assertNonEmptyText(raw.capabilityRef, `updateSteps[${i}].capabilityRef`)
                : null,
          }
        : {}),
      ...(raw.input !== undefined ? { input: raw.input } : {}),
      ...(raw.maxRetries !== undefined
        ? { maxRetries: assertNonNegativePgInt32(raw.maxRetries, `updateSteps[${i}].maxRetries`) }
        : {}),
      ...(raw.assignedPrincipalId !== undefined
        ? {
            assignedPrincipalId:
              raw.assignedPrincipalId !== null ? principalId(raw.assignedPrincipalId) : null,
          }
        : {}),
      ...(raw.envelopeId !== undefined
        ? { envelopeId: raw.envelopeId !== null ? envelopeId(raw.envelopeId) : null }
        : {}),
      ...(normalizedDeps !== undefined ? { dependsOnStepKeys: normalizedDeps } : {}),
      ...(raw.requiredCapabilities !== undefined
        ? {
            requiredCapabilities: normalizeStringArrayField(
              raw.requiredCapabilities,
              `updateSteps[${i}].requiredCapabilities`,
            ),
          }
        : {}),
      ...(raw.requiredRoleRef !== undefined
        ? {
            requiredRoleRef:
              raw.requiredRoleRef !== null
                ? assertNonEmptyText(raw.requiredRoleRef, `updateSteps[${i}].requiredRoleRef`)
                : null,
          }
        : {}),
      ...(raw.fallbackPolicy !== undefined
        ? {
            fallbackPolicy: normalizeFallbackPolicy(
              raw.fallbackPolicy,
              `updateSteps[${i}].fallbackPolicy`,
            ),
          }
        : {}),
      ...(raw.acceptanceCriteria !== undefined
        ? {
            acceptanceCriteria: normalizeStringArrayField(
              raw.acceptanceCriteria,
              `updateSteps[${i}].acceptanceCriteria`,
            ),
          }
        : {}),
    });
  }

  const addSteps = normalizeStepDefs(input.addSteps ?? [], {
    requireValidT0Binding: true,
    ...(input.extraT0ToolValidators !== undefined
      ? { extraT0ToolValidators: input.extraT0ToolValidators }
      : {}),
    allowEmpty: true,
    fieldPrefix: 'addSteps',
  });

  // Check mutual exclusivity among stepKey groups upfront.
  const roleByKey = new Map<string, string>();
  const registerRole = (key: string, role: string): void => {
    const prev = roleByKey.get(key);
    if (prev !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Step "${key}" cannot appear in both ${prev} and ${role}`,
        { stepKey: key, roles: [prev, role] },
      );
    }
    roleByKey.set(key, role);
  };
  for (const k of reuseStepKeys) registerRole(k, 'reuseStepKeys');
  for (const k of cancelStepKeys) registerRole(k, 'cancelStepKeys');
  for (const k of supersedeStepKeys) registerRole(k, 'supersedeStepKeys');
  for (const u of updateSteps) registerRole(u.stepKey, 'updateSteps');

  return await bus.execute<ReplanTaskResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'replan_task',
      taskId: validTaskId,
      expectedVersion,
      expectedPlanVersion,
      proposerPrincipalId,
      title: newTitle ?? null,
      goal: newGoal ?? null,
      acceptanceCriteria: input.acceptanceCriteria ?? null,
      changeSummary,
      reuseStepKeys,
      cancelStepKeys,
      supersedeStepKeys,
      updateSteps,
      addSteps: addSteps.map((s) => ({
        stepId: s.stepId,
        stepKey: s.stepKey,
        title: s.title,
        executionTier: s.executionTier,
        capabilityRef: s.capabilityRef,
        input: s.input,
        maxRetries: s.maxRetries,
        assignedPrincipalId: s.assignedPrincipalId,
        envelopeId: s.envelopeId,
        dependsOnStepKeys: s.dependsOnStepKeys,
        requiredCapabilities: s.requiredCapabilities,
        requiredRoleRef: s.requiredRoleRef,
        fallbackPolicy: s.fallbackPolicy,
        acceptanceCriteria: s.acceptanceCriteria,
      })),
      invalidateApprovalsForStepKeys,
      invalidateAllPendingApprovals,
      ...(input.replanRequestDigest !== undefined
        ? { replanRequestDigest: input.replanRequestDigest }
        : {}),
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
      },
    }),
    handler: async (tx) => {
      if (tx.actor.kind !== 'human') {
        throw new OpcError('FORBIDDEN', 'Only human principals can replan tasks', {
          principalId: tx.actor.principalId,
          kind: tx.actor.kind,
        });
      }

      if (proposerPrincipalId === null || proposerPrincipalId === tx.actor.principalId) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Task replanning requires an active proposerPrincipalId distinct from actorPrincipalId',
          {
            actorPrincipalId: tx.actor.principalId,
            proposerPrincipalId,
          },
        );
      }

      const taskRow = (
        await tx.client.query<{
          readonly id: string;
          readonly title: string;
          readonly goal: string;
          readonly acceptance_criteria: unknown[];
          readonly status: TaskStatus;
          readonly plan_version: number;
          readonly version: string | number;
        }>(
          `SELECT id, title, goal, acceptance_criteria, status, plan_version, version
           FROM opc.task
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }

      const envelopeIdsToCheck: string[] = [];
      const principalIdsToCheck: string[] = [proposerPrincipalId];
      for (const u of updateSteps) {
        if (u.envelopeId !== undefined && u.envelopeId !== null) {
          envelopeIdsToCheck.push(u.envelopeId);
        }
        if (u.assignedPrincipalId !== undefined && u.assignedPrincipalId !== null) {
          principalIdsToCheck.push(u.assignedPrincipalId);
        }
      }
      for (const s of addSteps) {
        if (s.envelopeId !== null) {
          envelopeIdsToCheck.push(s.envelopeId);
        }
        if (s.assignedPrincipalId !== null) {
          principalIdsToCheck.push(s.assignedPrincipalId);
        }
      }

      await assertTenantOwnedReferences(
        tx.client,
        tx.companyId,
        'opc.envelope',
        envelopeIdsToCheck,
        'Envelope',
      );
      await assertTenantOwnedReferences(
        tx.client,
        tx.companyId,
        'opc.principal',
        principalIdsToCheck,
        'Principal',
      );

      const currentVersion = parseSafeIntColumn(taskRow.version, 'task.version');
      if (currentVersion !== expectedVersion || taskRow.plan_version !== expectedPlanVersion) {
        throw new OpcError('CONFLICT_CAS', 'Task version or plan_version mismatch', {
          expectedVersion,
          actualVersion: currentVersion,
          expectedPlanVersion,
          actualPlanVersion: taskRow.plan_version,
        });
      }

      if (TERMINAL_TASK_STATUSES.has(taskRow.status) || taskRow.status === 'CANCELLING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot replan task in status ${taskRow.status}`,
          { taskId: validTaskId, status: taskRow.status },
        );
      }

      interface LockedStepRow {
        readonly id: string;
        readonly step_key: string;
        readonly title: string;
        readonly execution_tier: ExecutionTier;
        readonly capability_ref: string | null;
        readonly input_json: Record<string, unknown>;
        readonly status: StepStatus;
        readonly epoch: string | number;
        readonly max_retries: number;
        readonly retry_count: number;
        readonly assigned_principal_id: string | null;
        readonly envelope_id: string | null;
        readonly version: string | number;
        readonly plan_version: number;
        readonly in_active_plan: boolean;
        readonly required_capabilities_json: unknown;
        readonly required_role_ref: string | null;
        readonly fallback_policy: StepFallbackPolicy;
        readonly acceptance_criteria_json: unknown;
        readonly blocked_reason: string | null;
      }

      const existingStepRows = (
        await tx.client.query<LockedStepRow>(
          `SELECT
             id, step_key, title, execution_tier, capability_ref, input_json,
             status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version,
             plan_version, in_active_plan, required_capabilities_json, required_role_ref,
             fallback_policy, acceptance_criteria_json, blocked_reason
           FROM opc.step
           WHERE company_id = $1 AND task_id = $2
           ORDER BY created_at ASC, id ASC
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows;

      const existingDepRows = (
        await tx.client.query<{ readonly step_id: string; readonly depends_on_step_id: string }>(
          `SELECT step_id, depends_on_step_id
           FROM opc.step_dependency
           WHERE company_id = $1 AND task_id = $2
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows;

      const existingPlanRows = (
        await tx.client.query<{
          readonly id: string;
          readonly version_num: number;
          readonly status: string;
        }>(
          `SELECT id, version_num, status
           FROM opc.plan_version
           WHERE company_id = $1 AND task_id = $2
           ORDER BY version_num ASC
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows;

      const proposerRow = (
        await tx.client.query<{
          readonly id: string;
          readonly kind: string;
          readonly active: boolean;
          readonly agent_lifecycle: string | null;
        }>(
          `SELECT id, kind, active, agent_lifecycle
           FROM opc.principal
           WHERE company_id = $1 AND id = $2
           FOR SHARE`,
          [tx.companyId, proposerPrincipalId],
        )
      ).rows[0];
      if (proposerRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Replan proposerPrincipalId not found for company',
          { proposerPrincipalId },
        );
      }
      if (
        proposerRow.active !== true ||
        (proposerRow.kind === 'agent' && proposerRow.agent_lifecycle !== 'ACTIVE')
      ) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Replan proposerPrincipalId is inactive',
          {
            proposerPrincipalId,
            active: proposerRow.active,
            agentLifecycle: proposerRow.agent_lifecycle,
          },
        );
      }

      const stepByKey = new Map<string, LockedStepRow>();
      const stepById = new Map<string, LockedStepRow>();
      for (const s of existingStepRows) {
        stepByKey.set(s.step_key, s);
        stepById.set(s.id, s);
      }

      const requireActiveExistingStep = (key: string, field: string): LockedStepRow => {
        const s = stepByKey.get(key);
        if (s === undefined) {
          throw new OpcError('VALIDATION_ERROR', `${field} references unknown stepKey "${key}"`, {
            stepKey: key,
          });
        }
        if (!s.in_active_plan) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `${field} step "${key}" is already inactive/superseded`,
            { stepKey: key, status: s.status },
          );
        }
        return s;
      };

      for (const k of reuseStepKeys) {
        requireActiveExistingStep(k, 'reuseStepKeys');
      }

      const stepsToCancel: LockedStepRow[] = [];
      for (const k of cancelStepKeys) {
        const s = requireActiveExistingStep(k, 'cancelStepKeys');
        if (s.status === 'SUCCEEDED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Cannot cancel already SUCCEEDED step "${k}"; use supersedeStepKeys to replace it`,
            { stepKey: k, status: s.status },
          );
        }
        if (TERMINAL_STEP_STATUSES.has(s.status)) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Cannot cancel terminal step "${k}" in status ${s.status}; use supersedeStepKeys instead`,
            { stepKey: k, status: s.status },
          );
        }
        stepsToCancel.push(s);
      }

      const stepsToSupersede: LockedStepRow[] = [];
      for (const k of supersedeStepKeys) {
        const s = requireActiveExistingStep(k, 'supersedeStepKeys');
        if (!TERMINAL_STEP_STATUSES.has(s.status)) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Only terminal steps (SUCCEEDED/FAILED/LOST) can be superseded; use cancelStepKeys for step "${k}" (status=${s.status})`,
            { stepKey: k, status: s.status },
          );
        }
        stepsToSupersede.push(s);
      }

      const stepsToUpdate: Array<{
        readonly existing: LockedStepRow;
        readonly update: NormalizedUpdateStep;
        readonly effectiveTier: ExecutionTier;
        readonly effectiveCapabilityRef: string | null;
        readonly effectiveInput: Record<string, unknown>;
      }> = [];
      for (const u of updateSteps) {
        const s = requireActiveExistingStep(u.stepKey, 'updateSteps');
        if (s.status !== 'READY' && s.status !== 'RETRY_READY') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Updated step "${u.stepKey}" must be READY or RETRY_READY (current=${s.status})`,
            { stepKey: u.stepKey, status: s.status },
          );
        }
        const effectiveTier = u.executionTier ?? s.execution_tier;
        const effectiveCapabilityRef =
          u.capabilityRef !== undefined ? u.capabilityRef : s.capability_ref;
        const effectiveInput = u.input !== undefined ? u.input : s.input_json;
        if (effectiveTier === 'T0') {
          assertValidT0StepBinding(
            u.stepKey,
            effectiveCapabilityRef,
            effectiveInput,
            `updateSteps[${u.stepKey}]`,
            input.extraT0ToolValidators,
          );
        }
        stepsToUpdate.push({
          existing: s,
          update: u,
          effectiveTier,
          effectiveCapabilityRef,
          effectiveInput,
        });
      }

      for (const s of addSteps) {
        if (stepByKey.has(s.stepKey)) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Added stepKey "${s.stepKey}" already exists on task`,
            { stepKey: s.stepKey },
          );
        }
      }
      const explicitAddStepIds = addSteps
        .map((s) => s.stepId)
        .filter((id): id is StepId => id !== null);
      if (explicitAddStepIds.length > 0) {
        const dupAddIds = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.step WHERE id = ANY($1::uuid[])',
          [explicitAddStepIds],
        );
        if (dupAddIds.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Requested added step ID already exists', {
            stepId: dupAddIds.rows[0]!.id,
          });
        }
      }

      const approvalTargetStepIds: StepId[] = [];
      for (const k of invalidateApprovalsForStepKeys) {
        const s = stepByKey.get(k);
        if (s === undefined) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `invalidateApprovalsForStepKeys references unknown stepKey "${k}"`,
            { stepKey: k },
          );
        }
        approvalTargetStepIds.push(stepId(s.id));
      }

      // Compute and validate final active step DAG before mutating anything.
      const existingDepKeysByStepKey = new Map<string, string[]>();
      for (const d of existingDepRows) {
        const child = stepById.get(d.step_id);
        const parent = stepById.get(d.depends_on_step_id);
        if (child !== undefined && parent !== undefined) {
          const list = existingDepKeysByStepKey.get(child.step_key) ?? [];
          list.push(parent.step_key);
          existingDepKeysByStepKey.set(child.step_key, list);
        }
      }

      const cancelledOrSupersededKeys = new Set<string>([...cancelStepKeys, ...supersedeStepKeys]);
      const updateMap = new Map(stepsToUpdate.map((entry) => [entry.update.stepKey, entry]));
      const finalActiveDepMap = new Map<string, readonly string[]>();

      for (const s of existingStepRows) {
        if (!s.in_active_plan || cancelledOrSupersededKeys.has(s.step_key)) {
          continue;
        }
        const upd = updateMap.get(s.step_key);
        const deps =
          upd?.update.dependsOnStepKeys !== undefined
            ? upd.update.dependsOnStepKeys
            : (existingDepKeysByStepKey.get(s.step_key) ?? []);
        finalActiveDepMap.set(s.step_key, deps);
      }
      for (const s of addSteps) {
        finalActiveDepMap.set(s.stepKey, s.dependsOnStepKeys);
      }

      if (finalActiveDepMap.size === 0) {
        throw new OpcError('VALIDATION_ERROR', 'Replanned task must retain at least one active step');
      }
      assertAcyclicStepGraph(finalActiveDepMap);

      const maxPlanVersionNum = existingPlanRows.reduce(
        (max, r) => Math.max(max, r.version_num),
        0,
      );
      const newPlanVersion = Math.max(taskRow.plan_version + 1, maxPlanVersionNum + 1);
      const events: CommandOutboxEventInput[] = [];

      // 1. Cancel removed non-terminal steps & deactivate leases/runs/waits/clarifications.
      for (const s of stepsToCancel) {
        await cancelStepAndRunsInTx(tx.client, {
          companyId: tx.companyId,
          stepId: stepId(s.id),
          currentStepStatus: s.status,
          markInactive: true,
        });
      }

      // 2. Supersede terminal steps (keep historical status immutable, remove from active plan).
      for (const s of stepsToSupersede) {
        await tx.client.query(
          `UPDATE opc.step
           SET in_active_plan = false,
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, s.id],
        );
        await tx.client.query(
          `UPDATE opc.wait_registration
           SET state = 'CANCELLED',
               version = version + 1,
               resolved_at = clock_timestamp()
           WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
          [tx.companyId, s.id],
        );
        await tx.client.query(
          `UPDATE opc.clarification_request
           SET status = 'CANCELLED'
           WHERE company_id = $1 AND step_id = $2 AND status = 'OPEN'`,
          [tx.companyId, s.id],
        );
      }

      // 3. Update editable steps (READY / RETRY_READY).
      const stepIdByKey = new Map<string, StepId>();
      for (const s of existingStepRows) {
        stepIdByKey.set(s.step_key, stepId(s.id));
      }

      for (const entry of stepsToUpdate) {
        const s = entry.existing;
        const u = entry.update;
        const nextTitle = u.title !== undefined ? u.title : s.title;
        const nextInputJson = serializeJsonObject(
          entry.effectiveInput,
          `updateSteps[${u.stepKey}].input`,
        );
        const nextMaxRetries = u.maxRetries !== undefined ? u.maxRetries : s.max_retries;
        const nextAssignedPrincipalId =
          u.assignedPrincipalId !== undefined ? u.assignedPrincipalId : s.assigned_principal_id;
        const nextEnvelopeId = u.envelopeId !== undefined ? u.envelopeId : s.envelope_id;
        const nextRequiredCaps =
          u.requiredCapabilities !== undefined
            ? u.requiredCapabilities
            : parseJsonStringArray(s.required_capabilities_json);
        const nextRequiredRoleRef =
          u.requiredRoleRef !== undefined ? u.requiredRoleRef : s.required_role_ref;
        const nextFallbackPolicy = u.fallbackPolicy !== undefined ? u.fallbackPolicy : s.fallback_policy;
        const nextAcceptanceCriteria =
          u.acceptanceCriteria !== undefined
            ? u.acceptanceCriteria
            : parseJsonStringArray(s.acceptance_criteria_json);

        await tx.client.query(
          `UPDATE opc.step
           SET title = $3,
               execution_tier = $4,
               capability_ref = $5,
               input_json = $6::jsonb,
               max_retries = $7,
               assigned_principal_id = $8,
               envelope_id = $9,
               required_capabilities_json = $10::jsonb,
               required_role_ref = $11,
               fallback_policy = $12,
               acceptance_criteria_json = $13::jsonb,
               plan_version = $14,
               blocked_reason = NULL,
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [
            tx.companyId,
            s.id,
            nextTitle,
            entry.effectiveTier,
            entry.effectiveCapabilityRef,
            nextInputJson,
            nextMaxRetries,
            nextAssignedPrincipalId,
            nextEnvelopeId,
            JSON.stringify(nextRequiredCaps),
            nextRequiredRoleRef,
            nextFallbackPolicy,
            JSON.stringify(nextAcceptanceCriteria),
            newPlanVersion,
          ],
        );
      }

      // 4. Insert newly added steps.
      for (const s of addSteps) {
        const assignedStepId = s.stepId ?? stepId(randomUUID());
        stepIdByKey.set(s.stepKey, assignedStepId);
        await tx.client.query(
          `INSERT INTO opc.step (
             company_id, id, task_id, step_key, title, execution_tier, capability_ref,
             input_json, status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id,
             plan_version, in_active_plan, required_capabilities_json, required_role_ref,
             fallback_policy, acceptance_criteria_json, version
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'READY', 0, $9, 0, $10, $11, $12, true, $13::jsonb, $14, $15, $16::jsonb, 1)`,
          [
            tx.companyId,
            assignedStepId,
            validTaskId,
            s.stepKey,
            s.title,
            s.executionTier,
            s.capabilityRef,
            s.inputJson,
            s.maxRetries,
            s.assignedPrincipalId,
            s.envelopeId,
            newPlanVersion,
            JSON.stringify(s.requiredCapabilities),
            s.requiredRoleRef,
            s.fallbackPolicy,
            JSON.stringify(s.acceptanceCriteria),
          ],
        );
      }

      // Replace dependency edges for updated steps, and insert dependency edges for added steps.
      for (const entry of stepsToUpdate) {
        if (entry.update.dependsOnStepKeys !== undefined) {
          await tx.client.query(
            `DELETE FROM opc.step_dependency
             WHERE company_id = $1 AND task_id = $2 AND step_id = $3`,
            [tx.companyId, validTaskId, entry.existing.id],
          );
          for (const depKey of entry.update.dependsOnStepKeys) {
            const upstreamId = stepIdByKey.get(depKey)!;
            await tx.client.query(
              `INSERT INTO opc.step_dependency (
                 company_id, id, task_id, step_id, depends_on_step_id
               ) VALUES ($1, $2, $3, $4, $5)`,
              [tx.companyId, randomUUID(), validTaskId, entry.existing.id, upstreamId],
            );
          }
        }
      }

      for (const s of addSteps) {
        const dependentId = stepIdByKey.get(s.stepKey)!;
        for (const depKey of s.dependsOnStepKeys) {
          const upstreamId = stepIdByKey.get(depKey)!;
          await tx.client.query(
            `INSERT INTO opc.step_dependency (
               company_id, id, task_id, step_id, depends_on_step_id
             ) VALUES ($1, $2, $3, $4, $5)`,
            [tx.companyId, randomUUID(), validTaskId, dependentId, upstreamId],
          );
        }
      }

      // 5. Revoke pending/active approvals & cancel unsent attempts on affected steps.
      const revocationStepIds = invalidateAllPendingApprovals
        ? existingStepRows.map((s) => stepId(s.id))
        : [
            ...stepsToCancel.map((s) => stepId(s.id)),
            ...stepsToSupersede.map((s) => stepId(s.id)),
            ...stepsToUpdate.map((e) => stepId(e.existing.id)),
            ...approvalTargetStepIds,
          ];
      const revocation = await revokeStepApprovalsInTx(tx, {
        stepIds: revocationStepIds,
        revokerPrincipalId: tx.actor.principalId,
        reason: `Task replanned to plan_version ${newPlanVersion}: ${changeSummary}`,
      });
      events.push(...revocation.events);

      // 5b. Wake retained active steps whose PENDING approval was revoked by this replan (Batch 1 F-006).
      // Approvals that were already ACTIVE already emitted action.approved and wake via wakeDueWaits.
      const revokedPendingIntentIds = [
        ...new Set(
          revocation.events
            .filter(
              (ev) =>
                ev.eventType === 'action.approval_revoked' &&
                ev.payload?.['previousStatus'] === 'PENDING' &&
                typeof ev.payload['actionIntentId'] === 'string',
            )
            .map((ev) => ev.payload!['actionIntentId'] as string),
        ),
      ];
      const retainedStepIds = existingStepRows
        .filter((s) => s.in_active_plan && !cancelledOrSupersededKeys.has(s.step_key))
        .map((s) => stepId(s.id));

      if (revokedPendingIntentIds.length > 0 && retainedStepIds.length > 0) {
        const pendingApprovalWaits = (
          await tx.client.query<{
            readonly id: string;
            readonly step_id: string;
            readonly run_id: string;
          }>(
            `SELECT id, step_id, run_id
             FROM opc.wait_registration
             WHERE company_id = $1
               AND step_id = ANY($2::uuid[])
               AND state = 'PENDING'
               AND wait_kind = 'EVENT'
               AND match_event_type = 'action.approved'
               AND match_correlation_key = ANY($3::text[])
             ORDER BY created_at ASC, id ASC
             FOR UPDATE`,
            [tx.companyId, retainedStepIds, revokedPendingIntentIds],
          )
        ).rows;

        for (const wait of pendingApprovalWaits) {
          const waitStepId = stepId(wait.step_id);
          const waitRunId = runId(wait.run_id);

          const currentStepRow = (
            await tx.client.query<{ readonly status: StepStatus; readonly in_active_plan: boolean }>(
              `SELECT status, in_active_plan
               FROM opc.step
               WHERE company_id = $1 AND id = $2
               FOR UPDATE`,
              [tx.companyId, waitStepId],
            )
          ).rows[0];
          const currentRunRow = (
            await tx.client.query<{ readonly status: RunStatus }>(
              `SELECT status
               FROM opc.run
               WHERE company_id = $1 AND id = $2
               FOR UPDATE`,
              [tx.companyId, waitRunId],
            )
          ).rows[0];

          const casRes = await tx.client.query<{ readonly id: string }>(
            `UPDATE opc.wait_registration
             SET state = 'CONSUMED',
                 version = version + 1,
                 resolved_at = clock_timestamp()
             WHERE company_id = $1
               AND id = $2
               AND state = 'PENDING'
             RETURNING id`,
            [tx.companyId, wait.id],
          );
          if (casRes.rows[0] === undefined) {
            continue;
          }

          if (
            currentStepRow !== undefined &&
            currentStepRow.in_active_plan &&
            currentStepRow.status === 'WAITING'
          ) {
            assertStepTransition('WAITING', 'READY_TO_RESUME');
            await tx.client.query(
              `UPDATE opc.step
               SET status = 'READY_TO_RESUME',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, waitStepId],
            );
          }

          if (currentRunRow !== undefined && currentRunRow.status === 'WAITING') {
            assertRunTransition('WAITING', 'CHECKPOINTED');
            await tx.client.query(
              `UPDATE opc.run
               SET status = 'CHECKPOINTED',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, waitRunId],
            );
          }

          events.push({
            eventType: 'step.woken',
            aggregateType: 'step',
            aggregateId: waitStepId,
            correlationKey: waitStepId,
            payload: {
              waitId: wait.id,
              taskId: validTaskId,
              stepId: waitStepId,
              runId: waitRunId,
              waitKind: 'EVENT',
              matchedEventId: null,
              wokenImmediately: false,
              reason: 'approval_revoked_by_replan',
            },
          });
        }
      }

      // 6. Re-read task steps & dependencies, compute task status transition, update task + plan_version.
      const finalStepRows = (
        await tx.client.query<LockedStepRow>(
          `SELECT
             id, step_key, title, execution_tier, capability_ref, input_json,
             status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version,
             plan_version, in_active_plan, required_capabilities_json, required_role_ref,
             fallback_policy, acceptance_criteria_json, blocked_reason
           FROM opc.step
           WHERE company_id = $1 AND task_id = $2
           ORDER BY created_at ASC, id ASC`,
          [tx.companyId, validTaskId],
        )
      ).rows;

      const finalDepRows = (
        await tx.client.query<{ readonly step_id: string; readonly depends_on_step_id: string }>(
          `SELECT step_id, depends_on_step_id
           FROM opc.step_dependency
           WHERE company_id = $1 AND task_id = $2`,
          [tx.companyId, validTaskId],
        )
      ).rows;
      const depsByStep = new Map<string, StepId[]>();
      for (const d of finalDepRows) {
        const list = depsByStep.get(d.step_id) ?? [];
        list.push(stepId(d.depends_on_step_id));
        depsByStep.set(d.step_id, list);
      }

      const activeSteps = finalStepRows.filter((s) => s.in_active_plan);
      const hasActiveRunnableSteps = activeSteps.some(
        (s) => s.status !== 'SUCCEEDED' && s.status !== 'VERIFYING',
      );
      const allActiveReadyForVerify =
        activeSteps.length > 0 &&
        activeSteps.every((s) => s.status === 'SUCCEEDED' || s.status === 'VERIFYING');

      let nextTaskStatus: TaskStatus = taskRow.status;
      if (
        (taskRow.status === 'VERIFYING' ||
          taskRow.status === 'BLOCKED' ||
          taskRow.status === 'STALE') &&
        hasActiveRunnableSteps
      ) {
        assertTaskTransition(taskRow.status, 'ACTIVE');
        nextTaskStatus = 'ACTIVE';
      } else if (
        taskRow.status === 'WAITING_APPROVAL' &&
        (hasActiveRunnableSteps || allActiveReadyForVerify)
      ) {
        const remainingPendingAppRes = await tx.client.query<{ readonly id: string }>(
          `SELECT a.id
           FROM opc.approval a
           JOIN opc.action_intent ai
             ON ai.company_id = a.company_id
            AND ai.id = a.action_intent_id
           JOIN opc.step s
             ON s.company_id = ai.company_id
            AND s.id = ai.step_id
           WHERE a.company_id = $1
             AND ai.task_id = $2
             AND s.in_active_plan = true
             AND a.status = 'PENDING'
           LIMIT 1`,
          [tx.companyId, validTaskId],
        );
        if (remainingPendingAppRes.rows.length === 0) {
          assertTaskTransition('WAITING_APPROVAL', 'ACTIVE');
          if (allActiveReadyForVerify) {
            assertTaskTransition('ACTIVE', 'VERIFYING');
            nextTaskStatus = 'VERIFYING';
          } else {
            nextTaskStatus = 'ACTIVE';
          }
        }
      } else if (
        (taskRow.status === 'BLOCKED' || taskRow.status === 'STALE') &&
        allActiveReadyForVerify
      ) {
        assertTaskTransition(taskRow.status, 'ACTIVE');
        assertTaskTransition('ACTIVE', 'VERIFYING');
        nextTaskStatus = 'VERIFYING';
      } else if (taskRow.status === 'ACTIVE' && allActiveReadyForVerify) {
        assertTaskTransition('ACTIVE', 'VERIFYING');
        nextTaskStatus = 'VERIFYING';
      }

      const taskUpdateRes = await tx.client.query<{ readonly version: string | number }>(
        `UPDATE opc.task
         SET plan_version = $3,
             status = $4,
             title = COALESCE($5, title),
             goal = COALESCE($6, goal),
             acceptance_criteria = COALESCE($7::jsonb, acceptance_criteria),
             blocked_reason = NULL,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $8 AND plan_version = $9
         RETURNING version`,
        [
          tx.companyId,
          validTaskId,
          newPlanVersion,
          nextTaskStatus,
          newTitle ?? null,
          newGoal ?? null,
          newAcceptanceCriteriaJson ?? null,
          expectedVersion,
          expectedPlanVersion,
        ],
      );
      if (taskUpdateRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task CAS update conflicted during replan');
      }
      const nextVersion = parseSafeIntColumn(taskUpdateRes.rows[0].version, 'task.version');

      if (nextTaskStatus !== taskRow.status) {
        events.push({
          eventType: 'task.transitioned',
          aggregateType: 'task',
          aggregateId: validTaskId,
          correlationKey: validTaskId,
          payload: {
            taskId: validTaskId,
            fromStatus: taskRow.status,
            toStatus: nextTaskStatus,
            version: nextVersion,
            reason: 'task_replanned',
            completedAt: null,
          },
        });
      }

      const planVersionRecordId = randomUUID();
      const activePlanStepsSnapshot = activeSteps.map((s) => ({
        stepId: s.id,
        stepKey: s.step_key,
        executionTier: s.execution_tier,
        capabilityRef: s.capability_ref,
        planVersion: s.plan_version,
        status: s.status,
      }));

      await tx.client.query(
        `UPDATE opc.plan_version
         SET status = 'SUPERSEDED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND task_id = $2 AND status = 'ACTIVE'`,
        [tx.companyId, validTaskId],
      );
      await tx.client.query(
        `INSERT INTO opc.plan_version (
           company_id, id, task_id, version_num, steps_json, status,
           proposer_principal_id, validator_principal_id, validation_notes
         ) VALUES ($1, $2, $3, $4, $5::jsonb, 'ACTIVE', $6, $7, $8)`,
        [
          tx.companyId,
          planVersionRecordId,
          validTaskId,
          newPlanVersion,
          JSON.stringify(activePlanStepsSnapshot),
          proposerPrincipalId,
          tx.actor.principalId,
          changeSummary,
        ],
      );

      const updatedKeySet = new Set(stepsToUpdate.map((e) => e.update.stepKey));
      const addedKeySet = new Set(addSteps.map((s) => s.stepKey));
      const reusedStepKeys = activeSteps
        .filter((s) => !updatedKeySet.has(s.step_key) && !addedKeySet.has(s.step_key))
        .map((s) => s.step_key);
      const cancelledStepKeys = stepsToCancel.map((s) => s.step_key);
      const supersededStepKeys = stepsToSupersede.map((s) => s.step_key);
      const updatedStepKeys = stepsToUpdate.map((e) => e.update.stepKey);
      const addedStepKeys = addSteps.map((s) => s.stepKey);

      events.push({
        eventType: 'task.replanned',
        aggregateType: 'task',
        aggregateId: validTaskId,
        correlationKey: validTaskId,
        payload: {
          taskId: validTaskId,
          previousPlanVersion: taskRow.plan_version,
          planVersion: newPlanVersion,
          planVersionRecordId,
          version: nextVersion,
          status: nextTaskStatus,
          changeSummary,
          reusedStepKeys,
          cancelledStepKeys,
          supersededStepKeys,
          updatedStepKeys,
          addedStepKeys,
          invalidatedApprovalIds: revocation.invalidatedApprovalIds,
          cancelledActionIntentIds: revocation.cancelledActionIntentIds,
          unresolvedExternalAttempts: revocation.unresolvedExternalAttempts,
        },
      });

      const stepViews: TaskStepView[] = finalStepRows.map((s) => ({
        stepId: stepId(s.id),
        stepKey: s.step_key,
        title: s.title,
        executionTier: s.execution_tier,
        capabilityRef: s.capability_ref,
        input: s.input_json,
        status: s.status,
        epoch: parseSafeIntColumn(s.epoch, 'step.epoch'),
        maxRetries: s.max_retries,
        retryCount: s.retry_count,
        assignedPrincipalId:
          s.assigned_principal_id !== null ? principalId(s.assigned_principal_id) : null,
        envelopeId: s.envelope_id !== null ? envelopeId(s.envelope_id) : null,
        version: parseSafeIntColumn(s.version, 'step.version'),
        dependsOnStepIds: depsByStep.get(s.id) ?? [],
        planVersion: s.plan_version,
        inActivePlan: s.in_active_plan === true,
        requiredCapabilities: parseJsonStringArray(s.required_capabilities_json),
        requiredRoleRef: s.required_role_ref ?? null,
        fallbackPolicy: s.fallback_policy ?? 'BLOCK',
        acceptanceCriteria: parseJsonStringArray(s.acceptance_criteria_json),
        blockedReason: s.blocked_reason ?? null,
      }));

      return {
        result: {
          taskId: validTaskId,
          companyId: tx.companyId,
          status: nextTaskStatus,
          version: nextVersion,
          previousPlanVersion: taskRow.plan_version,
          planVersion: newPlanVersion,
          planVersionRecordId,
          changeSummary,
          reusedStepKeys,
          cancelledStepKeys,
          supersededStepKeys,
          updatedStepKeys,
          addedStepKeys,
          invalidatedApprovalIds: revocation.invalidatedApprovalIds,
          cancelledActionIntentIds: revocation.cancelledActionIntentIds,
          unresolvedExternalAttempts: revocation.unresolvedExternalAttempts,
          steps: stepViews,
        },
        targetType: 'task',
        targetId: validTaskId,
        auditSummary: `Replanned task ${validTaskId} (plan_version ${taskRow.plan_version} -> ${newPlanVersion})`,
        events,
      };
    },
  });
}

/**
 * Pauses a non-terminal task (`TransitionTask`, human-only, F-010) so `claimStep` refuses new step claims.
 */
export async function pauseTask(
  bus: CommandBus,
  input: PauseTaskInput,
): Promise<CommandExecutionResult<PauseTaskResult>> {
  const validTaskId = taskId(input.taskId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason = assertNonEmptyText(input.reason, 'reason');

  return await bus.execute<PauseTaskResult>({
    command: 'TransitionTask',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'pause_task',
      taskId: validTaskId,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) => ({
      resource: { companyId: tx.companyId },
    }),
    handler: async (tx) => {
      if (tx.actor.kind !== 'human') {
        throw new OpcError('FORBIDDEN', 'Only human principals can pause tasks', {
          principalId: tx.actor.principalId,
          kind: tx.actor.kind,
        });
      }

      const taskRow = (
        await tx.client.query<{
          readonly status: TaskStatus;
          readonly paused: boolean;
          readonly version: string | number;
        }>(
          `SELECT status, paused, version
           FROM opc.task
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      const currentVersion = parseSafeIntColumn(taskRow.version, 'task.version');
      if (currentVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Task version mismatch', {
          expectedVersion,
          actualVersion: currentVersion,
        });
      }
      if (TERMINAL_TASK_STATUSES.has(taskRow.status) || taskRow.status === 'CANCELLING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot pause task in status ${taskRow.status}`,
          { taskId: validTaskId, status: taskRow.status },
        );
      }
      if (taskRow.paused) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Task is already paused', {
          taskId: validTaskId,
        });
      }

      const updRes = await tx.client.query<{
        readonly version: string | number;
        readonly paused_at: Date | string;
      }>(
        `UPDATE opc.task
         SET paused = true,
             paused_reason = $3,
             paused_at = clock_timestamp(),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING version, paused_at`,
        [tx.companyId, validTaskId, reason, expectedVersion],
      );
      if (updRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task pause CAS conflicted');
      }
      const nextVersion = parseSafeIntColumn(updRes.rows[0].version, 'task.version');
      const pausedAt = parseTimestampColumn(updRes.rows[0].paused_at, 'task.paused_at').iso;

      return {
        result: {
          taskId: validTaskId,
          companyId: tx.companyId,
          status: taskRow.status,
          paused: true,
          pausedReason: reason,
          pausedAt,
          version: nextVersion,
        },
        targetType: 'task',
        targetId: validTaskId,
        auditSummary: `Paused task ${validTaskId}: ${reason}`,
        events: [
          {
            eventType: 'task.paused',
            aggregateType: 'task',
            aggregateId: validTaskId,
            correlationKey: validTaskId,
            payload: {
              taskId: validTaskId,
              status: taskRow.status,
              paused: true,
              pausedReason: reason,
              pausedAt,
              version: nextVersion,
            },
          },
        ],
      };
    },
  });
}

/**
 * Resumes a paused task (`TransitionTask`, human-only, F-010).
 */
export async function resumeTask(
  bus: CommandBus,
  input: ResumeTaskInput,
): Promise<CommandExecutionResult<ResumeTaskResult>> {
  const validTaskId = taskId(input.taskId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason =
    input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : null;

  return await bus.execute<ResumeTaskResult>({
    command: 'TransitionTask',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'resume_task',
      taskId: validTaskId,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) => ({
      resource: { companyId: tx.companyId },
    }),
    handler: async (tx) => {
      if (tx.actor.kind !== 'human') {
        throw new OpcError('FORBIDDEN', 'Only human principals can resume tasks', {
          principalId: tx.actor.principalId,
          kind: tx.actor.kind,
        });
      }

      const taskRow = (
        await tx.client.query<{
          readonly status: TaskStatus;
          readonly paused: boolean;
          readonly version: string | number;
        }>(
          `SELECT status, paused, version
           FROM opc.task
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      const currentVersion = parseSafeIntColumn(taskRow.version, 'task.version');
      if (currentVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Task version mismatch', {
          expectedVersion,
          actualVersion: currentVersion,
        });
      }
      if (TERMINAL_TASK_STATUSES.has(taskRow.status) || taskRow.status === 'CANCELLING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot resume task in status ${taskRow.status}`,
          { taskId: validTaskId, status: taskRow.status },
        );
      }
      if (!taskRow.paused) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Task is not paused', {
          taskId: validTaskId,
        });
      }

      const updRes = await tx.client.query<{ readonly version: string | number }>(
        `UPDATE opc.task
         SET paused = false,
             paused_reason = NULL,
             paused_at = NULL,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $3
         RETURNING version`,
        [tx.companyId, validTaskId, expectedVersion],
      );
      if (updRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task resume CAS conflicted');
      }
      const nextVersion = parseSafeIntColumn(updRes.rows[0].version, 'task.version');

      return {
        result: {
          taskId: validTaskId,
          companyId: tx.companyId,
          status: taskRow.status,
          paused: false,
          pausedReason: null,
          pausedAt: null,
          version: nextVersion,
        },
        targetType: 'task',
        targetId: validTaskId,
        auditSummary: `Resumed task ${validTaskId}`,
        events: [
          {
            eventType: 'task.resumed',
            aggregateType: 'task',
            aggregateId: validTaskId,
            correlationKey: validTaskId,
            payload: {
              taskId: validTaskId,
              status: taskRow.status,
              paused: false,
              reason,
              version: nextVersion,
            },
          },
        ],
      };
    },
  });
}

/**
 * Safely cancels a non-terminal task (`TransitionTask`, human-only, F-004, F-010):
 * cancels all non-terminal steps/leases/runs/waits/clarifications, revokes pending/active approvals,
 * marks provably unsent `AUTHORIZED` dispatch attempts `NOT_SENT`, and preserves `SUCCEEDED` steps
 * plus `HANDOFF_MARKED`/`UNKNOWN`/`EFFECT_CONFIRMED` external dispatch attempts intact.
 */
export async function cancelTaskSafe(
  bus: CommandBus,
  input: CancelTaskSafeInput,
): Promise<CommandExecutionResult<CancelTaskSafeResult>> {
  const validTaskId = taskId(input.taskId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason = assertNonEmptyText(input.reason, 'reason');

  return await bus.execute<CancelTaskSafeResult>({
    command: 'TransitionTask',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'cancel_task_safe',
      taskId: validTaskId,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) => ({
      resource: { companyId: tx.companyId },
    }),
    handler: async (tx) => {
      if (tx.actor.kind !== 'human') {
        const denyReason = 'Only human principals can cancel tasks';
        tx.recordPostRollbackDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'TransitionTask',
          targetType: 'principal',
          targetId: tx.actor.principalId,
          reason: denyReason,
          metadata: {
            action: 'cancel_task_safe',
            code: 'FORBIDDEN',
            actorKind: tx.actor.kind,
          },
        });
        throw new OpcError('FORBIDDEN', denyReason, {
          principalId: tx.actor.principalId,
          kind: tx.actor.kind,
        });
      }

      const taskRow = (
        await tx.client.query<{
          readonly status: TaskStatus;
          readonly version: string | number;
        }>(
          `SELECT status, version
           FROM opc.task
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validTaskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      const currentVersion = parseSafeIntColumn(taskRow.version, 'task.version');
      if (currentVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Task version mismatch', {
          expectedVersion,
          actualVersion: currentVersion,
        });
      }
      if (TERMINAL_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot cancel task already in terminal status ${taskRow.status}`,
          { taskId: validTaskId, status: taskRow.status },
        );
      }

      if (taskRow.status === 'ACTIVE' || taskRow.status === 'VERIFYING') {
        assertTaskTransition(taskRow.status, 'CANCELLING');
        assertTaskTransition('CANCELLING', 'CANCELLED');
      } else {
        assertTaskTransition(taskRow.status, 'CANCELLED');
      }

      const { cancelledStepKeys, alreadyCompletedStepKeys, revocation } =
        await fenceAndCancelTaskInTx(tx, {
          taskId: validTaskId,
          targetStatus: 'CANCELLED',
          reason: `Task cancelled safely: ${reason}`,
        });

      const taskUpdateRes = await tx.client.query<{ readonly version: string | number }>(
        `UPDATE opc.task
         SET status = 'CANCELLED',
             paused = false,
             paused_reason = NULL,
             paused_at = NULL,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $3
         RETURNING version`,
        [tx.companyId, validTaskId, expectedVersion],
      );
      if (taskUpdateRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task cancel CAS conflicted');
      }
      const nextVersion = parseSafeIntColumn(taskUpdateRes.rows[0].version, 'task.version');

      const events: CommandOutboxEventInput[] = [
        ...revocation.events,
        {
          eventType: 'task.transitioned',
          aggregateType: 'task',
          aggregateId: validTaskId,
          correlationKey: validTaskId,
          payload: {
            taskId: validTaskId,
            fromStatus: taskRow.status,
            toStatus: 'CANCELLED',
            version: nextVersion,
            reason,
            completedAt: null,
          },
        },
        {
          eventType: 'task.cancelled_safe',
          aggregateType: 'task',
          aggregateId: validTaskId,
          correlationKey: validTaskId,
          payload: {
            taskId: validTaskId,
            fromStatus: taskRow.status,
            status: 'CANCELLED',
            version: nextVersion,
            reason,
            cancelledStepKeys,
            alreadyCompletedStepKeys,
            invalidatedApprovalIds: revocation.invalidatedApprovalIds,
            cancelledActionIntentIds: revocation.cancelledActionIntentIds,
            confirmedExternalActions: revocation.confirmedExternalAttempts,
            unresolvedExternalActions: revocation.unresolvedExternalAttempts,
          },
        },
      ];

      return {
        result: {
          taskId: validTaskId,
          companyId: tx.companyId,
          fromStatus: taskRow.status,
          status: 'CANCELLED',
          version: nextVersion,
          cancelledStepKeys,
          alreadyCompletedStepKeys,
          invalidatedApprovalIds: revocation.invalidatedApprovalIds,
          cancelledActionIntentIds: revocation.cancelledActionIntentIds,
          confirmedExternalActions: revocation.confirmedExternalAttempts,
          unresolvedExternalActions: revocation.unresolvedExternalAttempts,
        },
        targetType: 'task',
        targetId: validTaskId,
        auditSummary: `Safely cancelled task ${validTaskId} (${cancelledStepKeys.length} cancelled, ${alreadyCompletedStepKeys.length} preserved)`,
        events,
      };
    },
  });
}

export interface ParkExpiredSetupClaimInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId?: TaskId | undefined;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly workerPrincipalId: PrincipalId;
  readonly fencingEpoch: number;
  readonly anchorId: string;
  readonly anchorSequence: bigint | number | string;
  readonly deadlineMs?: number | undefined;
  readonly deadlineAtIso?: string | undefined;
}

export type ParkExpiredSetupClaimResult =
  | {
      readonly parked: true;
      readonly companyId: CompanyId;
      readonly taskId: TaskId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
      readonly waitId: string;
      readonly waitKind: 'TIMER';
      readonly waitState: WaitRegistrationState;
      readonly stepStatus: StepStatus;
      readonly runStatus: RunStatus;
      readonly deadlineAt: string | null;
    }
  | {
      readonly parked: false;
      readonly reason: 'superseded_or_not_running' | 'step_result_already_submitted';
      readonly companyId: CompanyId;
      readonly stepId: StepId;
      readonly runId: RunId;
      readonly leaseId: LeaseId;
    };

/**
 * Authoritative RLS-safe per-lease setup-only inspection shared by `claimStep` and `parkExpiredSetupClaim`.
 * Checks `step_result` and persisted `ClaimStep ALLOW claimMode='pre_claim_setup'` audit proof; when the lease
 * is a persisted `pre_claim_setup` lease without a `step_result`, verifies zero persisted per-lease execution
 * evidence exists across `execution_started_audit`, `checkpoint`, `action_intent`, `dispatch_attempt`,
 * `agent_request_ticket`, `artifact_version`, and `usage_entry`.
 */
async function inspectSetupOnlyLeaseEvidenceInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetStepId: StepId,
  targetRunId: RunId,
  targetLeaseId: LeaseId,
): Promise<{
  readonly isPersistedPreClaimSetup: boolean;
  readonly executionEvidenceKind: string | null;
}> {
  const submittedResultRes = await client.query<{ readonly id: string }>(
    `SELECT sr.id
     FROM opc.step_result sr
     JOIN opc.lease l
       ON l.company_id = sr.company_id
      AND l.id = $4
     WHERE sr.company_id = $1
       AND sr.step_id = $2
       AND sr.run_id = $3
       AND (
         sr.lease_id = l.id
         OR (sr.lease_id IS NULL AND sr.submitted_at >= l.created_at)
       )
     LIMIT 1`,
    [targetCompanyId, targetStepId, targetRunId, targetLeaseId],
  );

  // Positive setup-claim proof (Audit 5-III F-008):
  // Require persisted ClaimStep ALLOW audit evidence proving this lease was opened in pre_claim_setup mode.
  const setupClaimAuditRes = await client.query<{ readonly id: string }>(
    `SELECT id
     FROM opc.audit_log
     WHERE company_id = $1
       AND operation = 'ClaimStep'
       AND decision = 'ALLOW'
       AND target_type = 'step'
       AND target_id = $2
       AND metadata_json->>'leaseId' = $3
       AND metadata_json->>'claimMode' = 'pre_claim_setup'
     LIMIT 1`,
    [targetCompanyId, targetStepId, targetLeaseId],
  );
  const isPersistedPreClaimSetup = setupClaimAuditRes.rows.length > 0;

  if (submittedResultRes.rows.length > 0) {
    return {
      isPersistedPreClaimSetup,
      executionEvidenceKind: 'step_result',
    };
  }

  if (!isPersistedPreClaimSetup) {
    return {
      isPersistedPreClaimSetup: false,
      executionEvidenceKind: null,
    };
  }

  // Negative execution-evidence proof (Audit 5-III F-008 & F-003):
  // Under recovery locks, verify zero persisted execution evidence exists for THIS lease
  // (strictly scoped by lease_id or >= l.created_at so earlier leases on a reused checkpointed run never strand recovery).
  const executionEvidenceChecks: ReadonlyArray<{
    readonly evidenceKind: string;
    readonly sql: string;
    readonly params: readonly unknown[];
  }> = [
    {
      evidenceKind: 'execution_started_audit',
      sql: `SELECT id
            FROM opc.audit_log
            WHERE company_id = $1
              AND operation = 'SubmitStepOutcome'
              AND decision = 'ALLOW'
              AND target_id IN ($2, $3)
              AND metadata_json->>'leaseId' = $3
              AND metadata_json->>'executionStarted' = 'true'
            LIMIT 1`,
      params: [targetCompanyId, targetStepId, targetLeaseId],
    },
    {
      evidenceKind: 'checkpoint',
      sql: `SELECT id
            FROM opc.checkpoint
            WHERE company_id = $1
              AND lease_id = $2
            LIMIT 1`,
      params: [targetCompanyId, targetLeaseId],
    },
    {
      evidenceKind: 'action_intent',
      sql: `SELECT ai.id
            FROM opc.action_intent ai
            JOIN opc.lease l
              ON l.company_id = ai.company_id
             AND l.id = $3
            WHERE ai.company_id = $1
              AND ai.run_id = $2
              AND (
                ai.created_at >= l.created_at
                OR EXISTS (
                  SELECT 1
                  FROM opc.audit_log al
                  WHERE al.company_id = $1
                    AND al.operation = 'PrepareAction'
                    AND al.decision = 'ALLOW'
                    AND al.target_type = 'action_intent'
                    AND al.target_id = ai.id::text
                    AND al.created_at >= l.created_at
                )
              )
            LIMIT 1`,
      params: [targetCompanyId, targetRunId, targetLeaseId],
    },
    {
      evidenceKind: 'dispatch_attempt',
      sql: `SELECT id
            FROM opc.dispatch_attempt
            WHERE company_id = $1
              AND lease_id = $2
            LIMIT 1`,
      params: [targetCompanyId, targetLeaseId],
    },
    {
      evidenceKind: 'agent_request_ticket',
      sql: `SELECT t.id
            FROM opc.agent_request_ticket t
            JOIN opc.lease l
              ON l.company_id = t.company_id
             AND l.id = $2
            WHERE t.company_id = $1
              AND (
                t.lease_id = l.id
                OR (
                  t.lease_id IS NULL
                  AND t.step_id = $3
                  AND t.run_id = $4
                  AND t.queued_at >= l.created_at
                )
              )
            LIMIT 1`,
      params: [targetCompanyId, targetLeaseId, targetStepId, targetRunId],
    },
    {
      evidenceKind: 'artifact_version',
      sql: `SELECT av.id
            FROM opc.artifact_version av
            JOIN opc.lease l
              ON l.company_id = av.company_id
             AND l.id = $3
            WHERE av.company_id = $1
              AND (
                (av.step_id = $2 AND av.created_at >= l.created_at)
                OR (
                  av.step_id IS NULL
                  AND av.task_id = l.task_id
                  AND av.producer_principal_id = l.worker_principal_id
                  AND av.created_at >= l.created_at
                  AND EXISTS (
                    SELECT 1
                    FROM opc.audit_log al
                    WHERE al.company_id = $1
                      AND al.operation = 'SubmitStepOutcome'
                      AND al.decision = 'ALLOW'
                      AND al.target_type = 'artifact_version'
                      AND al.target_id = av.id::text
                  )
                )
              )
            LIMIT 1`,
      params: [targetCompanyId, targetStepId, targetLeaseId],
    },
    {
      evidenceKind: 'usage_entry',
      sql: `SELECT ue.id
            FROM opc.usage_entry ue
            JOIN opc.lease l
              ON l.company_id = ue.company_id
             AND l.id = $4
            WHERE ue.company_id = $1
              AND (
                ue.metadata_json->>'leaseId' = l.id::text
                OR (
                  NULLIF(ue.metadata_json->>'leaseId', '') IS NULL
                  AND ue.created_at >= l.created_at
                  AND (
                    ue.step_id = $2
                    OR ue.metadata_json->>'runId' = $3
                  )
                )
              )
            LIMIT 1`,
      params: [targetCompanyId, targetStepId, targetRunId, targetLeaseId],
    },
  ];

  for (const check of executionEvidenceChecks) {
    const evidenceRes = await client.query<{ readonly id: string }>(check.sql, [
      ...check.params,
    ]);
    if (evidenceRes.rows.length > 0) {
      return {
        isPersistedPreClaimSetup: true,
        executionEvidenceKind: check.evidenceKind,
      };
    }
  }

  return {
    isPersistedPreClaimSetup: true,
    executionEvidenceKind: null,
  };
}

/**
 * Narrow, governance-authorized, epoch-fenced recovery command for a pre-claimed setup claim
 * whose worker lease expired BEFORE execution started (e.g. during post-claim budget/setup):
 * atomically parks the unreplaced expired claim into `WAITING` via a `TIMER` wait registration
 * so housekeeping `wakeDueWaits` resumes it cleanly (including `max_retries = 0` steps), while
 * returning a safe no-op if a newer epoch or step transition already superseded the claim.
 */
export async function parkExpiredSetupClaim(
  bus: CommandBus,
  input: ParkExpiredSetupClaimInput,
): Promise<CommandExecutionResult<ParkExpiredSetupClaimResult>> {
  const validStepId = stepId(input.stepId);
  const validRunId = runId(input.runId);
  const validLeaseId = leaseId(input.leaseId);
  const expectedWorkerPrincipalId = principalId(input.workerPrincipalId);
  const expectedFencingEpoch = assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch');
  const requestedTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;
  const spec = normalizeWaitSpec({
    anchorId: input.anchorId,
    anchorSequence: input.anchorSequence,
    waitKind: 'TIMER',
    ...(input.deadlineMs !== undefined ? { deadlineMs: input.deadlineMs } : {}),
    ...(input.deadlineAtIso !== undefined ? { deadlineAtIso: input.deadlineAtIso } : {}),
  });

  return await bus.execute<ParkExpiredSetupClaimResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'park_expired_setup_claim',
      taskId: requestedTaskId,
      stepId: validStepId,
      runId: validRunId,
      leaseId: validLeaseId,
      workerPrincipalId: expectedWorkerPrincipalId,
      fencingEpoch: expectedFencingEpoch,
      anchorId: spec.anchorId,
      anchorSequence: spec.anchorSequence.toString(),
      deadlineMs: spec.deadlineMs,
      deadlineAtIso: spec.deadlineAtIso,
    },
    resolveAuthContext: async (tx) => {
      if (tx.actor.kind !== 'service' && tx.actor.kind !== 'human') {
        throw new OpcError(
          'FORBIDDEN',
          'Expired setup claim recovery requires a service or human governance actor',
        );
      }
      const nestedCompanyIds: CompanyId[] = [];
      const refQueries: ReadonlyArray<{ readonly table: string; readonly id: string | null }> = [
        { table: 'opc.task', id: requestedTaskId },
        { table: 'opc.step', id: validStepId },
        { table: 'opc.run', id: validRunId },
        { table: 'opc.lease', id: validLeaseId },
        { table: 'opc.principal', id: expectedWorkerPrincipalId },
      ];
      for (const ref of refQueries) {
        if (ref.id === null) {
          continue;
        }
        const refRow = (
          await tx.client.query<{ readonly company_id: string }>(
            `SELECT company_id FROM ${ref.table} WHERE id = $1`,
            [ref.id],
          )
        ).rows[0];
        if (refRow !== undefined) {
          nestedCompanyIds.push(companyId(refRow.company_id));
        }
      }
      return {
        resource: {
          companyId: tx.companyId,
          ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
        },
      };
    },
    handler: async (tx) => {
      const stepLookup = (
        await tx.client.query<{ readonly task_id: string }>(
          `SELECT task_id
           FROM opc.step
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, validStepId],
        )
      ).rows[0];
      if (stepLookup === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }
      const targetTaskId = taskId(stepLookup.task_id);
      if (requestedTaskId !== null && requestedTaskId !== targetTaskId) {
        throw new OpcError('VALIDATION_ERROR', 'Specified taskId does not match step task', {
          taskId: requestedTaskId,
          stepId: validStepId,
        });
      }

      // Canonical lock order: company_guard (held by CommandBus) -> task -> step -> run -> lease.
      const taskRow = (
        await tx.client.query<{ readonly id: string }>(
          `SELECT id
           FROM opc.task
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows[0];
      const stepRow = (
        await tx.client.query<{
          readonly company_id: string;
          readonly id: string;
          readonly status: StepStatus;
          readonly epoch: string | number;
          readonly in_active_plan: boolean;
        }>(
          `SELECT company_id, id, status, epoch, in_active_plan
           FROM opc.step
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validStepId],
        )
      ).rows[0];

      if (taskRow === undefined || stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }

      const currentStepEpoch = parseSafeIntColumn(stepRow.epoch, 'step.epoch');
      if (
        stepRow.status !== 'RUNNING' ||
        !stepRow.in_active_plan ||
        currentStepEpoch !== expectedFencingEpoch
      ) {
        return {
          result: {
            parked: false,
            reason: 'superseded_or_not_running',
            companyId: tx.companyId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
          },
          targetType: 'step',
          targetId: validStepId,
          auditSummary: `Skipped expired setup park for step ${validStepId}: superseded or not RUNNING (status=${stepRow.status}, epoch=${currentStepEpoch})`,
        };
      }

      const runRow = (
        await tx.client.query<{
          readonly id: string;
          readonly task_id: string;
          readonly step_id: string | null;
          readonly status: RunStatus;
          readonly attempt_no: number;
        }>(
          `SELECT id, task_id, step_id, status, attempt_no
           FROM opc.run
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validRunId],
        )
      ).rows[0];
      if (
        runRow === undefined ||
        runRow.task_id !== targetTaskId ||
        runRow.step_id !== validStepId ||
        runRow.status !== 'RUNNING'
      ) {
        return {
          result: {
            parked: false,
            reason: 'superseded_or_not_running',
            companyId: tx.companyId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
          },
          targetType: 'step',
          targetId: validStepId,
          auditSummary: `Skipped expired setup park for step ${validStepId}: run ${validRunId} superseded or not RUNNING`,
        };
      }

      const leaseRow = (
        await tx.client.query<{
          readonly id: string;
          readonly task_id: string;
          readonly step_id: string;
          readonly run_id: string;
          readonly worker_principal_id: string;
          readonly epoch: string | number;
          readonly stop_epoch: string | number;
          readonly recovery_epoch: string | number;
          readonly active: boolean;
          readonly revoked: boolean;
          readonly created_at: Date | string;
          readonly is_expired: boolean;
        }>(
          `SELECT
             id,
             task_id,
             step_id,
             run_id,
             worker_principal_id,
             epoch,
             stop_epoch,
             recovery_epoch,
             active,
             revoked,
             created_at,
             (expires_at <= clock_timestamp()) AS is_expired
           FROM opc.lease
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validLeaseId],
        )
      ).rows[0];

      if (leaseRow === undefined) {
        throw new OpcError(
          'FENCING_EPOCH_STALE',
          'Expired setup lease not found for company',
        );
      }

      const leaseEpoch = parseSafeIntColumn(leaseRow.epoch, 'lease.epoch');
      const leaseStopEpoch = parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch');
      const leaseRecoveryEpoch = parseSafeIntColumn(
        leaseRow.recovery_epoch,
        'lease.recovery_epoch',
      );

      if (
        leaseRow.task_id !== targetTaskId ||
        leaseRow.step_id !== validStepId ||
        leaseRow.run_id !== validRunId ||
        leaseRow.worker_principal_id !== expectedWorkerPrincipalId ||
        leaseEpoch !== expectedFencingEpoch ||
        leaseStopEpoch !== tx.guard.stopEpoch ||
        leaseRecoveryEpoch !== tx.guard.recoveryEpoch
      ) {
        throw new OpcError(
          'FENCING_EPOCH_STALE',
          'Expired setup lease does not match target step, worker, fencing epoch, or company guard epoch',
        );
      }

      if (!leaseRow.active) {
        return {
          result: {
            parked: false,
            reason: 'superseded_or_not_running',
            companyId: tx.companyId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
          },
          targetType: 'step',
          targetId: validStepId,
          auditSummary: `Skipped expired setup park for step ${validStepId}: lease ${validLeaseId} already inactive`,
        };
      }

      if (leaseRow.revoked || !leaseRow.is_expired) {
        throw new OpcError(
          'FENCING_EPOCH_STALE',
          'Expired setup claim recovery requires an unrevoked, expired active lease',
        );
      }

      // Verify zero newer leases, zero newer runs, and zero submitted step_result for this run.
      const newerLeaseRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.lease
         WHERE company_id = $1
           AND step_id = $2
           AND epoch > $3
         LIMIT 1`,
        [tx.companyId, validStepId, expectedFencingEpoch],
      );
      if (newerLeaseRes.rows.length > 0) {
        return {
          result: {
            parked: false,
            reason: 'superseded_or_not_running',
            companyId: tx.companyId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
          },
          targetType: 'step',
          targetId: validStepId,
          auditSummary: `Skipped expired setup park for step ${validStepId}: newer lease exists`,
        };
      }

      const newerRunRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.run
         WHERE company_id = $1
           AND step_id = $2
           AND (attempt_no > $3 OR (attempt_no = $3 AND id <> $4))
         LIMIT 1`,
        [tx.companyId, validStepId, runRow.attempt_no, validRunId],
      );
      if (newerRunRes.rows.length > 0) {
        return {
          result: {
            parked: false,
            reason: 'superseded_or_not_running',
            companyId: tx.companyId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
          },
          targetType: 'step',
          targetId: validStepId,
          auditSummary: `Skipped expired setup park for step ${validStepId}: newer run exists`,
        };
      }

      const setupEvidence = await inspectSetupOnlyLeaseEvidenceInTx(
        tx.client,
        tx.companyId,
        validStepId,
        validRunId,
        validLeaseId,
      );
      if (setupEvidence.executionEvidenceKind === 'step_result') {
        return {
          result: {
            parked: false,
            reason: 'step_result_already_submitted',
            companyId: tx.companyId,
            stepId: validStepId,
            runId: validRunId,
            leaseId: validLeaseId,
          },
          targetType: 'step',
          targetId: validStepId,
          auditSummary: `Skipped expired setup park for step ${validStepId}: step_result already exists for run ${validRunId}`,
        };
      }
      if (!setupEvidence.isPersistedPreClaimSetup) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Lease is not a persisted pre-claim setup lease and cannot bypass execution retry policy',
          { stepId: validStepId, leaseId: validLeaseId, runId: validRunId },
        );
      }
      if (setupEvidence.executionEvidenceKind !== null) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Lease already has persisted execution evidence; expired setup parking is forbidden',
          {
            stepId: validStepId,
            leaseId: validLeaseId,
            runId: validRunId,
            evidenceKind: setupEvidence.executionEvidenceKind,
          },
        );
      }

      const reg = await registerWaitInsideTx(tx.client, {
        companyId: tx.companyId,
        taskId: targetTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        anchorId: spec.anchorId,
        anchorSequence: spec.anchorSequence,
        waitKind: 'TIMER',
        matchEventType: null,
        matchCorrelationKey: null,
        deadlineMs: spec.deadlineMs,
        deadlineAtIso: spec.deadlineAtIso,
        currentStepStatus: stepRow.status,
        currentRunStatus: runRow.status,
      });

      return {
        result: {
          parked: true,
          companyId: tx.companyId,
          taskId: targetTaskId,
          stepId: validStepId,
          runId: validRunId,
          leaseId: validLeaseId,
          waitId: reg.waitId,
          waitKind: 'TIMER',
          waitState: reg.waitState,
          stepStatus: reg.stepStatus,
          runStatus: reg.runStatus,
          deadlineAt: reg.deadlineAtIso,
        },
        targetType: 'wait_registration',
        targetId: reg.waitId,
        auditSummary: `Parked expired setup claim for step ${validStepId} (epoch=${expectedFencingEpoch}) via TIMER wait ${reg.waitId}`,
        events: reg.events,
      };
    },
  });
}
