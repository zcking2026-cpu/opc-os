import { randomUUID } from 'node:crypto';
import {
  TASK_STATUSES,
  assertRunTransition,
  assertStepTransition,
  assertTaskTransition,
  evaluateCommandAuthorization,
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
  type DeniedAuditEntry,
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
  normalizeWaitSpec,
  registerWaitInsideTx,
  type WaitKind,
  type WaitRegistrationState,
} from './waits.js';

export const EXECUTION_TIERS = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const;
export type ExecutionTier = (typeof EXECUTION_TIERS)[number];

export const STEP_VERIFICATION_VERDICTS = ['PASS', 'RETRY', 'FAIL'] as const;
export type StepVerificationVerdict = (typeof STEP_VERIFICATION_VERDICTS)[number];

const DEFAULT_LEASE_TTL_MS = 30_000;
const PG_INT4_MIN = -2_147_483_648;
const PG_INT4_MAX = 2_147_483_647;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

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

export interface ClaimStepInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly stepId: StepId;
  readonly idempotencyKey: string;
  readonly leaseTtlMs?: number;
  readonly canaryRolloutId?: string | null;
  readonly canaryWorkerEpoch?: number | null;
  readonly executedReleaseHash?: string | null | undefined;
  readonly executedArtifactRef?: string | null | undefined;
  readonly canaryProposalId?: string | null | undefined;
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

export type SubmitStepOutcomeInput =
  | HeartbeatOutcomeInput
  | CheckpointOutcomeInput
  | RegisterWaitOutcomeInput
  | SubmitResultOutcomeInput;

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

export type SubmitStepOutcomeResult =
  | HeartbeatOutcomeResult
  | CheckpointOutcomeResult
  | RegisterWaitOutcomeResult
  | SubmitResultOutcomeResult;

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
  readonly metadata_json: Record<string, unknown>;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly completed_at: Date | string | null;
}

const TASK_SUMMARY_COLUMNS = `
  id, company_id, org_id, business_scope, created_by_principal_id, title, goal,
  acceptance_criteria, status, envelope_id, priority, plan_version,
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

function validateNormalizedSteps(rawSteps: readonly CreateTaskStepInput[]): readonly NormalizedStepDef[] {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'Task must declare at least one step');
  }

  const seenKeys = new Set<string>();
  const seenIds = new Set<StepId>();
  const normalized: NormalizedStepDef[] = [];

  for (let i = 0; i < rawSteps.length; i++) {
    const raw = rawSteps[i]!;
    const stepKey = assertNonEmptyText(raw.stepKey, `steps[${i}].stepKey`);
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
    const tier = raw.executionTier ?? 'T0';
    if (!EXECUTION_TIERS.includes(tier)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid executionTier "${String(tier)}"`, {
        stepKey,
        executionTier: tier,
      });
    }

    const capabilityRef =
      raw.capabilityRef !== undefined && raw.capabilityRef !== null
        ? assertNonEmptyText(raw.capabilityRef, `steps[${i}].capabilityRef`)
        : null;

    const inputObj = raw.input ?? {};
    const inputJson = serializeJsonObject(inputObj, `steps[${i}].input`);
    const maxRetries =
      raw.maxRetries !== undefined
        ? assertNonNegativePgInt32(raw.maxRetries, `steps[${i}].maxRetries`)
        : 3;

    const assignedPrincipalId =
      raw.assignedPrincipalId !== undefined && raw.assignedPrincipalId !== null
        ? principalId(raw.assignedPrincipalId)
        : null;
    const stepEnvelopeId =
      raw.envelopeId !== undefined && raw.envelopeId !== null ? envelopeId(raw.envelopeId) : null;

    const depKeys: string[] = [];
    const seenDepKeys = new Set<string>();
    for (let j = 0; j < (raw.dependsOnStepKeys?.length ?? 0); j++) {
      const depKey = assertNonEmptyText(
        raw.dependsOnStepKeys![j]!,
        `steps[${i}].dependsOnStepKeys[${j}]`,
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
    });
  }

  // Verify every dependency references a declared step and the dependency graph is acyclic.
  const depMap = new Map<string, readonly string[]>();
  for (const s of normalized) {
    for (const depKey of s.dependsOnStepKeys) {
      if (!seenKeys.has(depKey)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Step "${s.stepKey}" references unknown dependency "${depKey}"`,
          { stepKey: s.stepKey, unknownDependency: depKey },
        );
      }
    }
    depMap.set(s.stepKey, s.dependsOnStepKeys);
  }

  const visitState = new Map<string, 0 | 1 | 2>();
  for (const s of normalized) {
    visitState.set(s.stepKey, 0);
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

  for (const s of normalized) {
    if (visitState.get(s.stepKey) === 0) {
      dfs(s.stepKey);
    }
  }

  return normalized;
}

async function resolveReferencedCompanyIds(
  client: PoolClient,
  table: 'opc.organization' | 'opc.envelope' | 'opc.principal',
  ids: readonly string[],
  label: string,
): Promise<readonly CompanyId[]> {
  if (ids.length === 0) {
    return [];
  }
  const uniqueIds = [...new Set(ids)];
  const res = await client.query<{ readonly id: string; readonly company_id: string }>(
    `SELECT id, company_id FROM ${table} WHERE id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  if (res.rows.length !== uniqueIds.length) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${label} not found or access denied`);
  }
  return res.rows.map((row) => companyId(row.company_id));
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
     WHERE id = $1`,
    [validArtifactId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Referenced artifact_version does not exist', {
      artifactId: validArtifactId,
    });
  }
  if (row.company_id !== targetCompanyId) {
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
    readonly artifactId: string | null;
  },
): Promise<StepCheckpointView> {
  const payloadJson = serializeJsonObject(params.payload, 'checkpoint.payload');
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
    payload: params.payload,
    artifactId: params.artifactId,
    createdAt,
  };
}

async function fetchLatestStepCheckpoint(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetStepId: StepId,
): Promise<StepCheckpointView | null> {
  const res = await client.query<RawCheckpointRow>(
    `SELECT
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
    payload: row.payload_json,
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
  const steps = validateNormalizedSteps(input.steps);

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
      })),
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds: CompanyId[] = [];
      if (requestedOrgId !== undefined && requestedOrgId !== null) {
        nestedCompanyIds.push(
          ...(await resolveReferencedCompanyIds(
            tx.client,
            'opc.organization',
            [requestedOrgId],
            'Organization',
          )),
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

      nestedCompanyIds.push(
        ...(await resolveReferencedCompanyIds(
          tx.client,
          'opc.envelope',
          envelopeIdsToCheck,
          'Envelope',
        )),
      );
      nestedCompanyIds.push(
        ...(await resolveReferencedCompanyIds(
          tx.client,
          'opc.principal',
          principalIdsToCheck,
          'Principal',
        )),
      );

      if (nestedCompanyIds.length === 0) {
        return {};
      }
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      const targetTaskId = requestedTaskId ?? taskId(randomUUID());
      if (requestedTaskId !== null) {
        const dupTask = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.task WHERE id = $1',
          [targetTaskId],
        );
        if (dupTask.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Task ID already exists', { taskId: targetTaskId });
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

      await tx.client.query(
        `INSERT INTO opc.task (
           company_id, id, org_id, business_scope, created_by_principal_id, title, goal,
           acceptance_criteria, status, envelope_id, priority, plan_version, metadata_json, version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'DRAFT', $9, $10, 1, $11::jsonb, 1)`,
        [
          tx.companyId,
          targetTaskId,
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

      const stepIdByKey = new Map<string, StepId>();
      const createdSteps: CreatedStepSummary[] = [];

      for (const s of steps) {
        const assignedStepId = s.stepId ?? stepId(randomUUID());
        stepIdByKey.set(s.stepKey, assignedStepId);

        await tx.client.query(
          `INSERT INTO opc.step (
             company_id, id, task_id, step_key, title, execution_tier, capability_ref,
             input_json, status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'READY', 0, $9, 0, $10, $11, 1)`,
          [
            tx.companyId,
            assignedStepId,
            targetTaskId,
            s.stepKey,
            s.title,
            s.executionTier,
            s.capabilityRef,
            s.inputJson,
            s.maxRetries,
            s.assignedPrincipalId,
            s.envelopeId,
          ],
        );

        createdSteps.push({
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
            [tx.companyId, randomUUID(), targetTaskId, dependentId, upstreamId],
          );
        }
      }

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
        resource: {
          companyId: companyId(row.company_id),
        },
      };
    },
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

      assertTaskTransition(currentTask.status, input.targetStatus);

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
           WHERE s.company_id = $1 AND s.task_id = $2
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

      const updatedRes = await tx.client.query<{
        readonly version: string | number;
        readonly completed_at: Date | string | null;
      }>(
        `UPDATE opc.task
         SET status = $3,
             version = version + 1,
             updated_at = clock_timestamp(),
             completed_at = CASE WHEN $3 = 'COMPLETED' THEN clock_timestamp() ELSE completed_at END
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING version, completed_at`,
        [tx.companyId, validTaskId, input.targetStatus, expectedVersion],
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

  let deniedAuditEntry: DeniedAuditEntry | null = null;
  try {
    const execResult = await bus.execute<ClaimStepResult>({
      command: 'ClaimStep',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        stepId: validStepId,
        leaseTtlMs,
        ...(canaryRolloutId !== null ? { canaryRolloutId, canaryWorkerEpoch } : {}),
        ...(executedReleaseHash !== null ? { executedReleaseHash } : {}),
        ...(executedArtifactRef !== null ? { executedArtifactRef } : {}),
        ...(canaryProposalId !== null ? { canaryProposalId } : {}),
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
          deniedAuditEntry = {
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
          };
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
      }>(
        `SELECT id, status, version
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
      }>(
        `SELECT
           id, step_key, execution_tier, capability_ref, input_json,
           status, epoch, max_retries, retry_count, version
         FROM opc.step
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, validStepId],
      );
      const stepRow = stepRes.rows[0];
      if (stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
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
         WHERE d.company_id = $1 AND d.step_id = $2`,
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
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
        readonly is_expired: boolean;
      }>(
        `SELECT
           id,
           run_id,
           stop_epoch,
           recovery_epoch,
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

        // Stale lease (expired or invalidated by StopCompany/RearmCompany): deactivate, mark old run LOST, recover step.
        await tx.client.query(
          `UPDATE opc.lease
           SET active = false,
               released_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND active = true`,
          [tx.companyId, existingLease.id],
        );

        const oldRunRes = await tx.client.query<{ readonly status: RunStatus }>(
          `SELECT status FROM opc.run WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, existingLease.run_id],
        );
        const oldRun = oldRunRes.rows[0];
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
            [tx.companyId, existingLease.run_id],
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
  } catch (error) {
    if (deniedAuditEntry !== null) {
      await bus.recordDeniedAudit(deniedAuditEntry);
    }
    throw error;
  }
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
      normalizedPayload = {
        kind: 'heartbeat',
        taskId: requestedTaskId,
        stepId: validStepId,
        runId: validRunId,
        leaseId: validLeaseId,
        fencingEpoch,
        leaseTtlMs: ttlMs,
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
          resource: { companyId: tx.companyId },
        };
      }

      const leaseCompanyId = companyId(row.company_id);
      if (leaseCompanyId !== tx.companyId) {
        return {
          resource: { companyId: leaseCompanyId },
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
        await tx.client.query<{ readonly status: TaskStatus }>(
          `SELECT status FROM opc.task WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows[0];
      const stepRow = (
        await tx.client.query<{ readonly status: StepStatus; readonly epoch: string | number }>(
          `SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2 FOR UPDATE`,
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

      switch (input.kind) {
        case 'heartbeat': {
          const ttlMs =
            input.leaseTtlMs !== undefined
              ? assertPositiveSafeInt(input.leaseTtlMs, 'leaseTtlMs')
              : DEFAULT_LEASE_TTL_MS;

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
            auditSummary: `Heartbeat renewed lease for step ${validStepId} (epoch=${fencingEpoch})`,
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
              `SELECT status FROM opc.step WHERE company_id = $1 AND task_id = $2`,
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
      const stepRow = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.step WHERE id = $1',
          [validStepId],
        )
      ).rows[0];
      if (stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }

      const stepCompanyId = companyId(stepRow.company_id);
      if (stepCompanyId !== tx.companyId) {
        return {
          resource: { companyId: stepCompanyId },
        };
      }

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
      if (latestResult === undefined) {
        // Verify base command permissions & stop state before reporting missing step_result.
        const preAuth = evaluateCommandAuthorization({
          command: 'VerifyStep',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: {
            companyId: stepCompanyId,
            producerPrincipalId: principalId('00000000-0000-0000-0000-000000000000'),
          },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('INVALID_STATE_TRANSITION', 'Step has no submitted result to verify', {
          stepId: validStepId,
        });
      }

      return {
        resource: {
          companyId: stepCompanyId,
          producerPrincipalId: principalId(latestResult.producer_principal_id),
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
        }>(
          `SELECT status, retry_count, max_retries, version
           FROM opc.step
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validStepId],
        )
      ).rows[0];

      if (taskRow === undefined || stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task or step not found or access denied');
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
      }>(
        `SELECT
           id, step_key, title, execution_tier, capability_ref, input_json,
           status, epoch, max_retries, retry_count, assigned_principal_id, envelope_id, version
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
