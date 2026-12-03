import { createHash, randomUUID } from 'node:crypto';
import {
  assertActionTransition,
  assertDispatchAttemptTransition,
  evaluateCommandAuthorization,
  hasActiveGrant,
  type ActionIntentStatus,
  type DispatchAttemptStatus,
  type StepStatus,
  type TaskStatus,
} from '@opc/domain';
import {
  OpcError,
  actionId,
  approvalId,
  canonicalizeJson,
  companyId,
  leaseId,
  microUsd,
  nonNegativeMicroUsd,
  principalId,
  runId,
  stepId,
  taskId,
  ticketId,
  type ActionId,
  type ApprovalId,
  type CompanyId,
  type LeaseId,
  type MicroUsd,
  type PrincipalId,
  type RunId,
  type StepId,
  type TaskId,
  type TicketId,
} from '@opc/shared';
import type { PoolClient } from 'pg';
import {
  CommandBus,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
} from '../bus.js';
import {
  assertNonEmptyText,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseNonNegativeBigIntInput,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
} from '../repositories/guard.js';
import {
  moveReservationToRiskInTx,
  reconcileRiskReservationInTx,
  releaseReservationInTx,
  type ReservationStatus,
} from './budget.js';
import { assertCanaryWorkerEpochActiveInTx } from './tasks.js';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const DUMMY_PRINCIPAL_ID = principalId('00000000-0000-0000-0000-000000000000');

export type ApprovalStatus = 'PENDING' | 'ACTIVE' | 'EXHAUSTED' | 'REVOKED' | 'EXPIRED';
export type AttemptOutcomeKind = 'EFFECT_CONFIRMED' | 'UNKNOWN' | 'NOT_SENT';
export type ReconcileAttemptResolution = 'EFFECT_CONFIRMED' | 'NO_EFFECT';
export type ReconcileIntentResolution = 'SUCCEEDED' | 'FAILED' | 'RETRY_READY' | 'MANUAL_REVIEW';

export interface PrepareActionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly actionIntentId?: ActionId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly params: Record<string, unknown>;
  readonly reservationId?: string | null;
  readonly estimatedCostMicroUsd?: MicroUsd;
  readonly requiresApproval?: boolean;
  readonly requestedUses?: number;
  readonly approvalExpiresAtIso?: string;
  readonly approvalExpiresInMs?: number;
}

export interface PrepareActionResult {
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly requesterPrincipalId: PrincipalId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: string;
  readonly status: ActionIntentStatus;
  readonly reservationId: string | null;
  readonly estimatedCostMicroUsd: string;
  readonly requiresApproval: boolean;
  readonly approvalId: ApprovalId | null;
  readonly approvalExpiresAt: string | null;
  readonly version: number;
  readonly createdAt: string;
}

export interface ListPendingApprovalsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly includeExpired?: boolean;
  readonly limit?: number;
}

export interface PendingApprovalView {
  readonly approvalId: ApprovalId;
  readonly companyId: CompanyId;
  readonly actionIntentId: ActionId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly targetRef: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: string;
  readonly requesterPrincipalId: PrincipalId;
  readonly remaining: number;
  readonly estimatedCostMicroUsd: string;
  readonly status: 'PENDING';
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface ApproveActionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly actionIntentId?: ActionId;
  readonly approvalId?: ApprovalId;
  readonly expectedParamsHash: string;
  readonly remaining?: number;
  readonly expiresAtIso?: string;
  readonly expiresInMs?: number;
  readonly reason?: string;
}

export interface ApproveActionResult {
  readonly approvalId: ApprovalId;
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly requesterPrincipalId: PrincipalId;
  readonly issuerId: PrincipalId;
  readonly capabilityRef: string;
  readonly paramsHash: string;
  readonly remaining: number;
  readonly status: ApprovalStatus;
  readonly intentStatus: ActionIntentStatus;
  readonly expiresAt: string;
  readonly reason: string | null;
  readonly version: number;
}

export interface CommitActionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly actionIntentId: ActionId;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
  readonly approvalId?: ApprovalId | null;
  readonly ticketId?: TicketId | null;
  readonly reservationId?: string | null;
  readonly providerAccount?: string | null;
  readonly providerKey?: string | null;
}

export interface CommitActionResult {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly approvalId: ApprovalId | null;
  readonly approvalRemaining: number | null;
  readonly approvalStatus: ApprovalStatus | null;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly ticketId: TicketId | null;
  readonly reservationId: string | null;
  readonly producerPrincipalId: PrincipalId;
  readonly attemptNo: number;
  readonly attemptStatus: DispatchAttemptStatus;
  readonly intentStatus: ActionIntentStatus;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly commitSequence: string;
  readonly providerAccount: string | null;
  readonly providerKey: string | null;
  readonly createdAt: string;
}

export interface MarkAttemptHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly leaseId: LeaseId;
  readonly fencingEpoch: number;
}

export interface MarkAttemptHandoffResult {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly leaseId: LeaseId;
  readonly attemptNo: number;
  readonly attemptStatus: DispatchAttemptStatus;
  readonly intentStatus: ActionIntentStatus;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly handoffAt: string;
}

export interface RecordAttemptOutcomeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly outcome: AttemptOutcomeKind;
  readonly leaseId?: LeaseId;
  readonly fencingEpoch?: number;
  readonly providerAccount?: string;
  readonly receiptKey?: string;
  readonly evidence?: Record<string, unknown>;
  readonly errorDetail?: string;
  readonly cancelIntentOnNotSent?: boolean;
}

export interface RecordAttemptOutcomeResult {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly attemptStatus: DispatchAttemptStatus;
  readonly intentStatus: ActionIntentStatus;
  readonly externalEffectId: string | null;
  readonly reservationId: string | null;
  readonly reservationStatus: ReservationStatus | null;
  readonly outcomeAt: string;
}

export interface RecordHandedOffAttemptUnknownInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly errorDetail?: string;
}

export interface ReconcileFactInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly dispatchAttemptId: string;
  readonly resolvedAttemptStatus: ReconcileAttemptResolution;
  readonly resolvedIntentStatus?: ReconcileIntentResolution;
  readonly evidenceRef: string;
  readonly notes?: string;
  readonly providerAccount?: string;
  readonly receiptKey?: string;
  readonly evidence?: Record<string, unknown>;
  readonly releaseReservationOnNoEffect?: boolean;
}

export interface ReconcileFactResult {
  readonly reconciliationId: string;
  readonly externalEffectId: string | null;
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly producerPrincipalId: PrincipalId;
  readonly reconcilerPrincipalId: PrincipalId;
  readonly attemptStatus: DispatchAttemptStatus;
  readonly intentStatus: ActionIntentStatus;
  readonly reservationId: string | null;
  readonly reservationStatus: ReservationStatus | null;
  readonly evidenceRef: string;
  readonly notes: string | null;
  readonly createdAt: string;
}

export interface RegisterArtifactInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly artifactId?: string;
  readonly taskId: TaskId;
  readonly stepId?: StepId | null;
  readonly runId?: RunId | null;
  readonly leaseId?: LeaseId | null;
  readonly fencingEpoch?: number;
  readonly logicalId: string;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly byteLength: bigint | number | string;
  readonly mediaType?: string;
}

export interface ArtifactVersionView {
  readonly artifactId: string;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId | null;
  readonly producerPrincipalId: PrincipalId | null;
  readonly logicalId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly storageRef: string;
  readonly byteLength: string;
  readonly mediaType: string;
  readonly verificationRef: string | null;
  readonly createdAt: string;
}

export interface GetActionIntentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly actionIntentId: ActionId;
}

export interface DispatchAttemptView {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly approvalId: ApprovalId | null;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly leaseId: LeaseId;
  readonly ticketId: TicketId | null;
  readonly producerPrincipalId: PrincipalId;
  readonly attemptNo: number;
  readonly status: DispatchAttemptStatus;
  readonly stopEpoch: number;
  readonly handoffAt: string | null;
  readonly outcomeAt: string | null;
  readonly providerReceiptRef: string | null;
  readonly errorDetail: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ActionIntentDetailView {
  readonly actionIntentId: ActionId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly requesterPrincipalId: PrincipalId;
  readonly capabilityRef: string;
  readonly businessKey: string;
  readonly targetRef: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: string;
  readonly status: ActionIntentStatus;
  readonly reservationId: string | null;
  readonly estimatedCostMicroUsd: string;
  readonly requiresApproval: boolean;
  readonly latestApprovalId?: ApprovalId | null;
  readonly latestApprovalStatus?: ApprovalStatus | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly attempts: readonly DispatchAttemptView[];
}

interface RawActionIntentRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly step_id: string;
  readonly run_id: string;
  readonly requester_principal_id: string;
  readonly capability_ref: string;
  readonly business_key: string;
  readonly params_json: Record<string, unknown>;
  readonly params_hash: string;
  readonly status: ActionIntentStatus;
  readonly reservation_id: string | null;
  readonly estimated_cost: string | number;
  readonly requires_approval: boolean;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawApprovalRow {
  readonly company_id: string;
  readonly id: string;
  readonly action_intent_id: string;
  readonly requester_principal_id: string;
  readonly issuer_id: string | null;
  readonly capability_ref: string;
  readonly params_hash: string;
  readonly remaining: number;
  readonly status: ApprovalStatus;
  readonly expires_at: Date | string;
  readonly revoked_at: Date | string | null;
  readonly reason: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
  readonly is_expired?: boolean;
}

interface RawDispatchAttemptRow {
  readonly company_id: string;
  readonly id: string;
  readonly action_intent_id: string;
  readonly approval_id: string | null;
  readonly task_id: string;
  readonly step_id: string;
  readonly run_id: string;
  readonly lease_id: string;
  readonly ticket_id: string | null;
  readonly producer_principal_id: string;
  readonly attempt_no: number;
  readonly status: DispatchAttemptStatus;
  readonly stop_epoch: string | number;
  readonly handoff_at: Date | string | null;
  readonly outcome_at: Date | string | null;
  readonly provider_receipt_ref: string | null;
  readonly error_detail: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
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

interface RawArtifactVersionRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly step_id: string | null;
  readonly producer_principal_id: string | null;
  readonly logical_id: string;
  readonly version: number;
  readonly content_hash: string;
  readonly storage_ref: string;
  readonly byte_length: string | number;
  readonly media_type: string;
  readonly verification_ref: string | null;
  readonly created_at: Date | string;
}

const ACTION_INTENT_COLUMNS = `
  company_id, id, task_id, step_id, run_id, requester_principal_id,
  capability_ref, business_key, params_json, params_hash, status,
  reservation_id, estimated_cost, requires_approval, version, created_at, updated_at
`;

const APPROVAL_COLUMNS = `
  company_id, id, action_intent_id, requester_principal_id, issuer_id,
  capability_ref, params_hash, remaining, status, expires_at, revoked_at,
  reason, version, created_at, updated_at
`;

const DISPATCH_ATTEMPT_COLUMNS = `
  company_id, id, action_intent_id, approval_id, task_id, step_id, run_id,
  lease_id, ticket_id, producer_principal_id, attempt_no, status, stop_epoch,
  handoff_at, outcome_at, provider_receipt_ref, error_detail, version, created_at, updated_at
`;

const ARTIFACT_VERSION_COLUMNS = `
  company_id, id, task_id, step_id, producer_principal_id, logical_id,
  version, content_hash, storage_ref, byte_length, media_type, verification_ref, created_at
`;

const IN_FLIGHT_ATTEMPT_STATUSES = new Set<DispatchAttemptStatus>([
  'AUTHORIZED',
  'HANDOFF_MARKED',
  'ACKNOWLEDGED',
  'UNKNOWN',
  'EFFECT_CONFIRMED',
]);

function extractTargetRef(params: Record<string, unknown>, businessKey: string): string {
  for (const key of ['targetRef', 'target', 'url', 'endpoint', 'recipient']) {
    const val = params[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return businessKey;
}

function parseIsoFutureTimestamp(rawIso: string, nowMs: number, field: string): string {
  const trimmed = assertNonEmptyText(rawIso, field);
  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid ISO-8601 timestamp`, {
      field,
      value: rawIso,
    });
  }
  if (parsedMs <= nowMs) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be in the future`, {
      field,
      value: rawIso,
    });
  }
  return new Date(parsedMs).toISOString();
}

function assertSafeStorageRef(rawRef: string): string {
  const trimmed = assertNonEmptyText(rawRef, 'storageRef');
  if (
    trimmed.includes('\0') ||
    trimmed.includes('\\') ||
    trimmed.includes(':') ||
    trimmed.startsWith('/') ||
    trimmed.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new OpcError('VALIDATION_ERROR', 'storageRef must be a safe relative reference', {
      storageRef: rawRef,
    });
  }
  return trimmed;
}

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

function mapPrepareActionResult(
  row: RawActionIntentRow,
  approval: { readonly id: ApprovalId; readonly expiresAt: string } | null,
): PrepareActionResult {
  return {
    actionIntentId: actionId(row.id),
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    stepId: stepId(row.step_id),
    runId: runId(row.run_id),
    requesterPrincipalId: principalId(row.requester_principal_id),
    capabilityRef: row.capability_ref,
    businessKey: row.business_key,
    params: row.params_json,
    paramsHash: row.params_hash,
    status: row.status,
    reservationId: row.reservation_id,
    estimatedCostMicroUsd: parseBigIntColumn(
      row.estimated_cost,
      'action_intent.estimated_cost',
    ).toString(),
    requiresApproval: row.requires_approval,
    approvalId: approval?.id ?? null,
    approvalExpiresAt: approval?.expiresAt ?? null,
    version: parseSafeIntColumn(row.version, 'action_intent.version'),
    createdAt: parseTimestampColumn(row.created_at, 'action_intent.created_at').iso,
  };
}

function mapDispatchAttemptView(row: RawDispatchAttemptRow): DispatchAttemptView {
  return {
    dispatchAttemptId: row.id,
    actionIntentId: actionId(row.action_intent_id),
    approvalId: row.approval_id !== null ? approvalId(row.approval_id) : null,
    taskId: taskId(row.task_id),
    stepId: stepId(row.step_id),
    runId: runId(row.run_id),
    leaseId: leaseId(row.lease_id),
    ticketId: row.ticket_id !== null ? ticketId(row.ticket_id) : null,
    producerPrincipalId: principalId(row.producer_principal_id),
    attemptNo: row.attempt_no,
    status: row.status,
    stopEpoch: parseSafeIntColumn(row.stop_epoch, 'dispatch_attempt.stop_epoch'),
    handoffAt:
      row.handoff_at !== null
        ? parseTimestampColumn(row.handoff_at, 'dispatch_attempt.handoff_at').iso
        : null,
    outcomeAt:
      row.outcome_at !== null
        ? parseTimestampColumn(row.outcome_at, 'dispatch_attempt.outcome_at').iso
        : null,
    providerReceiptRef: row.provider_receipt_ref,
    errorDetail: row.error_detail,
    version: parseSafeIntColumn(row.version, 'dispatch_attempt.version'),
    createdAt: parseTimestampColumn(row.created_at, 'dispatch_attempt.created_at').iso,
    updatedAt: parseTimestampColumn(row.updated_at, 'dispatch_attempt.updated_at').iso,
  };
}

function mapArtifactVersionRow(row: RawArtifactVersionRow): ArtifactVersionView {
  return {
    artifactId: row.id,
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    stepId: row.step_id !== null ? stepId(row.step_id) : null,
    producerPrincipalId:
      row.producer_principal_id !== null ? principalId(row.producer_principal_id) : null,
    logicalId: row.logical_id,
    version: row.version,
    contentHash: row.content_hash,
    storageRef: row.storage_ref,
    byteLength: parseBigIntColumn(row.byte_length, 'artifact_version.byte_length').toString(),
    mediaType: row.media_type,
    verificationRef: row.verification_ref,
    createdAt: parseTimestampColumn(row.created_at, 'artifact_version.created_at').iso,
  };
}

async function collectNestedCompanyIds(
  client: PoolClient,
  refs: readonly {
    readonly table:
      | 'opc.task'
      | 'opc.step'
      | 'opc.run'
      | 'opc.lease'
      | 'opc.reservation'
      | 'opc.action_intent'
      | 'opc.approval'
      | 'opc.dispatch_attempt'
      | 'opc.agent_request_ticket';
    readonly id: string | null | undefined;
  }[],
): Promise<readonly CompanyId[]> {
  const nested: CompanyId[] = [];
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
      nested.push(companyId(row.company_id));
    }
  }
  return nested;
}

async function resolveLeaseAuthOverrides(
  tx: LockedCommandTx,
  targetLeaseId: LeaseId,
  fencingEpoch: number | undefined,
  extraRefs: readonly {
    readonly table:
      | 'opc.task'
      | 'opc.step'
      | 'opc.run'
      | 'opc.reservation'
      | 'opc.action_intent'
      | 'opc.approval'
      | 'opc.dispatch_attempt'
      | 'opc.agent_request_ticket';
    readonly id: string | null | undefined;
  }[],
): Promise<PartialAuthContextOverrides> {
  const nestedCompanyIds = await collectNestedCompanyIds(tx.client, [
    { table: 'opc.lease', id: targetLeaseId },
    ...extraRefs,
  ]);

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
    [targetLeaseId],
  );
  const row = leaseRes.rows[0];
  if (row === undefined) {
    return {
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds,
      },
    };
  }

  const leaseCompanyId = companyId(row.company_id);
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
      nestedCompanyIds,
      currentFencingEpoch: effectiveCurrentEpoch,
    },
    lease: {
      active: row.active && stopEpochsMatch,
      revoked: row.revoked || !stopEpochsMatch,
      workerPrincipalId: principalId(row.worker_principal_id),
      companyId: leaseCompanyId,
      fencingEpoch: fencingEpoch ?? leaseEpoch,
      expiresAtMs: parseTimestampColumn(row.expires_at, 'lease.expires_at').ms,
    },
  };
}

async function lockAndVerifyLeaseInOrder(
  tx: LockedCommandTx,
  targetLeaseId: LeaseId,
  expectedFencingEpoch: number | undefined,
  options?: {
    readonly rejectTaskCancellation?: boolean;
  },
): Promise<{
  readonly taskId: TaskId;
  readonly stepId: StepId;
  readonly runId: RunId;
  readonly epoch: number;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly taskStatus: TaskStatus;
  readonly stepStatus: StepStatus;
  readonly inActivePlan: boolean;
}> {
  const leaseLookup = await tx.client.query<{
    readonly task_id: string;
    readonly step_id: string;
    readonly run_id: string;
  }>(
    `SELECT task_id, step_id, run_id
     FROM opc.lease
     WHERE company_id = $1 AND id = $2`,
    [tx.companyId, targetLeaseId],
  );
  const lookupRow = leaseLookup.rows[0];
  if (lookupRow === undefined) {
    throw new OpcError('FENCING_EPOCH_STALE', 'Lease not found for company');
  }

  const targetTaskId = taskId(lookupRow.task_id);
  const targetStepId = stepId(lookupRow.step_id);
  const targetRunId = runId(lookupRow.run_id);

  // Canonical lock order: task -> step -> run -> lease.
  const taskRow = (
    await tx.client.query<{ readonly id: string; readonly status: TaskStatus }>(
      `SELECT id, status FROM opc.task WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [tx.companyId, targetTaskId],
    )
  ).rows[0];
  const stepRow = (
    await tx.client.query<{
      readonly epoch: string | number;
      readonly status: StepStatus;
      readonly in_active_plan: boolean;
    }>(
      `SELECT epoch, status, in_active_plan FROM opc.step WHERE company_id = $1 AND id = $2 FOR UPDATE`,
      [tx.companyId, targetStepId],
    )
  ).rows[0];
  const runExists = await tx.client.query<{ readonly id: string }>(
    `SELECT id FROM opc.run WHERE company_id = $1 AND id = $2 FOR UPDATE`,
    [tx.companyId, targetRunId],
  );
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
      [tx.companyId, targetLeaseId],
    )
  ).rows[0];

  if (
    taskRow === undefined ||
    stepRow === undefined ||
    runExists.rows[0] === undefined ||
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
    leaseRow.worker_principal_id !== tx.actor.principalId ||
    leaseStopEpoch !== tx.guard.stopEpoch ||
    leaseRecoveryEpoch !== tx.guard.recoveryEpoch
  ) {
    throw new OpcError('FENCING_EPOCH_STALE', 'Lease or fencing epoch is stale');
  }

  if (
    options?.rejectTaskCancellation === true &&
    (taskRow.status === 'CANCELLING' || taskRow.status === 'CANCELLED')
  ) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'Cannot dispatch/commit external effect for a cancelling or cancelled task',
      {
        taskId: targetTaskId,
        taskStatus: taskRow.status,
      },
    );
  }

  if (
    leaseEpoch !== stepEpoch ||
    (expectedFencingEpoch !== undefined && leaseEpoch !== expectedFencingEpoch) ||
    !leaseRow.active ||
    leaseRow.revoked ||
    leaseRow.is_expired
  ) {
    throw new OpcError('FENCING_EPOCH_STALE', 'Lease or fencing epoch is stale');
  }

  return {
    taskId: targetTaskId,
    stepId: targetStepId,
    runId: targetRunId,
    epoch: leaseEpoch,
    stopEpoch: leaseStopEpoch,
    recoveryEpoch: leaseRecoveryEpoch,
    taskStatus: taskRow.status,
    stepStatus: stepRow.status,
    inActivePlan: stepRow.in_active_plan,
  };
}

function assertLeaseStepActiveForDispatch(
  leaseInfo: {
    readonly stepId: StepId;
    readonly taskStatus: TaskStatus;
    readonly stepStatus: StepStatus;
    readonly inActivePlan: boolean;
  },
  contextDetails: Record<string, unknown>,
  verb: string,
): void {
  if (leaseInfo.taskStatus === 'CANCELLING' || leaseInfo.taskStatus === 'CANCELLED') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'Cannot dispatch/commit external effect for a cancelling or cancelled task',
      {
        ...contextDetails,
        taskStatus: leaseInfo.taskStatus,
      },
    );
  }
  if (
    !leaseInfo.inActivePlan ||
    leaseInfo.stepStatus === 'CANCELLED' ||
    leaseInfo.stepStatus === 'CANCELLING'
  ) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot ${verb} for inactive or cancelled step (status=${leaseInfo.stepStatus}, inActivePlan=${String(leaseInfo.inActivePlan)})`,
      {
        ...contextDetails,
        stepId: leaseInfo.stepId,
        stepStatus: leaseInfo.stepStatus,
        inActivePlan: leaseInfo.inActivePlan,
      },
    );
  }
}

async function assertRunsCanaryWorkerEpochActiveInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  runIds: readonly (string | null | undefined)[],
): Promise<void> {
  const uniqueRunIds = [...new Set(runIds.filter((id): id is string => typeof id === 'string' && id.length > 0))];
  for (const targetRunId of uniqueRunIds) {
    const runCanaryRow = (
      await client.query<{
        readonly canary_rollout_id: string | null;
        readonly canary_worker_epoch: string | number | null;
      }>(
        `SELECT canary_rollout_id, canary_worker_epoch
         FROM opc.run
         WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, targetRunId],
      )
    ).rows[0];
    if (runCanaryRow !== undefined && runCanaryRow.canary_rollout_id !== null) {
      if (runCanaryRow.canary_worker_epoch === null) {
        throw new OpcError(
          'FENCING_EPOCH_STALE',
          'Canary run is missing canary_worker_epoch fencing metadata',
          { runId: targetRunId, rolloutId: runCanaryRow.canary_rollout_id },
        );
      }
      await assertCanaryWorkerEpochActiveInTx(
        client,
        targetCompanyId,
        runCanaryRow.canary_rollout_id,
        parseSafeIntColumn(runCanaryRow.canary_worker_epoch, 'run.canary_worker_epoch'),
      );
    }
  }
}

async function lockEnvelopeBeforeTaskIfNeeded(
  client: PoolClient,
  targetCompanyId: CompanyId,
  reservationId: string | null,
): Promise<string | null> {
  if (reservationId === null) {
    return null;
  }
  const lookup = await client.query<{ readonly envelope_id: string }>(
    'SELECT envelope_id FROM opc.reservation WHERE company_id = $1 AND id = $2',
    [targetCompanyId, reservationId],
  );
  const envId = lookup.rows[0]?.envelope_id ?? null;
  if (envId !== null) {
    await client.query(
      'SELECT id FROM opc.envelope WHERE company_id = $1 AND id = $2 FOR UPDATE',
      [targetCompanyId, envId],
    );
  }
  return envId;
}

async function insertExternalEffectInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly actionIntentId: ActionId;
    readonly dispatchAttemptId: string;
    readonly providerAccount: string;
    readonly receiptKey: string;
    readonly effectStatus: 'EFFECT_CONFIRMED' | 'NO_EFFECT';
    readonly evidenceJson: string;
    readonly recordedByPrincipalId: PrincipalId;
  },
): Promise<string> {
  const dupRes = await client.query<{ readonly id: string }>(
    `SELECT id
     FROM opc.external_effect
     WHERE company_id = $1 AND provider_account = $2 AND receipt_key = $3`,
    [params.companyId, params.providerAccount, params.receiptKey],
  );
  if (dupRes.rows.length > 0) {
    throw new OpcError(
      'CONFLICT_CAS',
      `External effect receipt (${params.providerAccount}, ${params.receiptKey}) already recorded`,
      {
        providerAccount: params.providerAccount,
        receiptKey: params.receiptKey,
      },
    );
  }

  const effectId = randomUUID();
  await client.query(
    `INSERT INTO opc.external_effect (
       company_id, id, action_intent_id, dispatch_attempt_id,
       provider_account, receipt_key, effect_status, evidence_json, recorded_by_principal_id
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
    [
      params.companyId,
      effectId,
      params.actionIntentId,
      params.dispatchAttemptId,
      params.providerAccount,
      params.receiptKey,
      params.effectStatus,
      params.evidenceJson,
      params.recordedByPrincipalId,
    ],
  );
  return effectId;
}

/**
 * Prepares an external action intent (`PROPOSED -> PREPARED`) with server-computed RFC 8785 `params_hash`.
 * Idempotent on `(company_id, capability_ref, business_key)` when `params_hash` matches;
 * throws `IDEMPOTENCY_CONFLICT` when the same key is reused with different parameters.
 * When `requiresApproval !== false`, inserts a `'PENDING'` `opc.approval` row queryable via `listPendingApprovals`.
 */
export async function prepareAction(
  bus: CommandBus,
  input: PrepareActionInput,
): Promise<CommandExecutionResult<PrepareActionResult>> {
  const requestedActionId = input.actionIntentId !== undefined ? actionId(input.actionIntentId) : null;
  const targetTaskId = taskId(input.taskId);
  const targetStepId = stepId(input.stepId);
  const targetRunId = runId(input.runId);
  const capabilityRef = assertNonEmptyText(input.capabilityRef, 'capabilityRef');
  const businessKey = assertNonEmptyText(input.businessKey, 'businessKey');
  const canonicalParamsJson = serializeJsonObject(input.params, 'params');
  const paramsHash = createHash('sha256').update(canonicalParamsJson, 'utf8').digest('hex');

  const reservationId =
    input.reservationId !== undefined && input.reservationId !== null
      ? assertUuidString(input.reservationId, 'reservationId')
      : null;
  const estimatedCost =
    input.estimatedCostMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.estimatedCostMicroUsd)
      : microUsd(0n);
  const requiresApproval = input.requiresApproval !== false;
  const requestedUses =
    input.requestedUses !== undefined
      ? assertPositiveSafeInt(input.requestedUses, 'requestedUses')
      : 1;
  const approvalExpiresInMs =
    input.approvalExpiresInMs !== undefined
      ? assertPositiveSafeInt(input.approvalExpiresInMs, 'approvalExpiresInMs')
      : undefined;
  const approvalExpiresAtIsoRaw =
    input.approvalExpiresAtIso !== undefined
      ? assertNonEmptyText(input.approvalExpiresAtIso, 'approvalExpiresAtIso')
      : undefined;

  if (approvalExpiresInMs !== undefined && approvalExpiresAtIsoRaw !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Specify at most one of approvalExpiresInMs or approvalExpiresAtIso',
    );
  }

  return await bus.execute<PrepareActionResult>({
    command: 'PrepareAction',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      actionIntentId: requestedActionId,
      taskId: targetTaskId,
      stepId: targetStepId,
      runId: targetRunId,
      capabilityRef,
      businessKey,
      paramsHash,
      reservationId,
      estimatedCostMicroUsd: estimatedCost.toString(),
      requiresApproval,
      requestedUses,
      approvalExpiresInMs: approvalExpiresInMs ?? null,
      approvalExpiresAtIso: approvalExpiresAtIsoRaw ?? null,
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIds(tx.client, [
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.step', id: targetStepId },
        { table: 'opc.run', id: targetRunId },
        { table: 'opc.reservation', id: reservationId },
        { table: 'opc.action_intent', id: requestedActionId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      // Canonical lock/check order: task -> step -> run -> action_intent -> reservation.
      const taskRow = (
        await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2 FOR SHARE',
          [tx.companyId, targetTaskId],
        )
      ).rows[0];
      if (taskRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }

      const stepRow = (
        await tx.client.query<{
          readonly id: string;
          readonly task_id: string;
          readonly status: StepStatus;
          readonly in_active_plan: boolean;
        }>(
          'SELECT id, task_id, status, in_active_plan FROM opc.step WHERE company_id = $1 AND id = $2 FOR SHARE',
          [tx.companyId, targetStepId],
        )
      ).rows[0];
      if (stepRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
      }
      if (stepRow.task_id !== targetTaskId) {
        throw new OpcError('VALIDATION_ERROR', 'Step does not belong to target task', {
          taskId: targetTaskId,
          stepId: targetStepId,
        });
      }
      if (
        !stepRow.in_active_plan ||
        stepRow.status === 'CANCELLED' ||
        stepRow.status === 'CANCELLING'
      ) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot prepare action for inactive or cancelled step (status=${stepRow.status}, inActivePlan=${String(stepRow.in_active_plan)})`,
          {
            taskId: targetTaskId,
            stepId: targetStepId,
            stepStatus: stepRow.status,
            inActivePlan: stepRow.in_active_plan,
          },
        );
      }

      const runRow = (
        await tx.client.query<{
          readonly id: string;
          readonly task_id: string;
          readonly step_id: string | null;
        }>(
          'SELECT id, task_id, step_id FROM opc.run WHERE company_id = $1 AND id = $2 FOR SHARE',
          [tx.companyId, targetRunId],
        )
      ).rows[0];
      if (runRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Run not found or access denied');
      }
      if (runRow.task_id !== targetTaskId || (runRow.step_id !== null && runRow.step_id !== targetStepId)) {
        throw new OpcError('VALIDATION_ERROR', 'Run does not belong to target task/step', {
          taskId: targetTaskId,
          stepId: targetStepId,
          runId: targetRunId,
        });
      }

      // Check idempotency on (company_id, capability_ref, business_key).
      const existingRes = await tx.client.query<RawActionIntentRow>(
        `SELECT ${ACTION_INTENT_COLUMNS}
         FROM opc.action_intent
         WHERE company_id = $1 AND capability_ref = $2 AND business_key = $3
         FOR UPDATE`,
        [tx.companyId, capabilityRef, businessKey],
      );
      const existing = existingRes.rows[0];
      if (existing !== undefined) {
        if (existing.params_hash !== paramsHash) {
          throw new OpcError(
            'IDEMPOTENCY_CONFLICT',
            `Action business key "${businessKey}" for capability "${capabilityRef}" already exists with different parameters`,
            {
              capabilityRef,
              businessKey,
              existingParamsHash: existing.params_hash,
              requestedParamsHash: paramsHash,
            },
          );
        }
        if (requestedActionId !== null && existing.id !== requestedActionId) {
          throw new OpcError(
            'IDEMPOTENCY_CONFLICT',
            `Action business key "${businessKey}" already maps to a different actionIntentId`,
            {
              capabilityRef,
              businessKey,
              existingActionIntentId: existing.id,
              requestedActionIntentId: requestedActionId,
            },
          );
        }

        const appRes = await tx.client.query<{
          readonly id: string;
          readonly expires_at: Date | string;
        }>(
          `SELECT id, expires_at
           FROM opc.approval
           WHERE company_id = $1 AND action_intent_id = $2
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
          [tx.companyId, existing.id],
        );
        const existingApp = appRes.rows[0];
        const result = mapPrepareActionResult(
          existing,
          existingApp !== undefined
            ? {
                id: approvalId(existingApp.id),
                expiresAt: parseTimestampColumn(existingApp.expires_at, 'approval.expires_at').iso,
              }
            : null,
        );

        return {
          result,
          targetType: 'action_intent',
          targetId: result.actionIntentId,
          auditSummary: `Idempotent reuse of action_intent ${result.actionIntentId} (${capabilityRef}:${businessKey})`,
        };
      }

      if (reservationId !== null) {
        const resRow = (
          await tx.client.query<{
            readonly id: string;
            readonly status: ReservationStatus;
            readonly task_id: string | null;
            readonly step_id: string | null;
          }>(
            `SELECT id, status, task_id, step_id
             FROM opc.reservation
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, reservationId],
          )
        ).rows[0];
        if (resRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Reservation not found or access denied');
        }
        if (
          (resRow.task_id !== null && resRow.task_id !== targetTaskId) ||
          (resRow.step_id !== null && resRow.step_id !== targetStepId)
        ) {
          throw new OpcError('VALIDATION_ERROR', 'Reservation does not match target task/step', {
            reservationId,
            taskId: targetTaskId,
            stepId: targetStepId,
          });
        }
        if (resRow.status !== 'HELD') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Cannot attach reservation in status ${resRow.status} to prepared action`,
            { reservationId, status: resRow.status },
          );
        }
      }

      const newActionId = requestedActionId ?? actionId(randomUUID());
      if (requestedActionId !== null) {
        const dupId = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.action_intent WHERE id = $1',
          [newActionId],
        );
        if (dupId.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Action intent ID already exists', {
            actionIntentId: newActionId,
          });
        }
      }

      assertActionTransition('PROPOSED', 'PREPARED');

      const insertedIntentRes = await tx.client.query<RawActionIntentRow>(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_json, params_hash, status,
           reservation_id, estimated_cost, requires_approval
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, 'PREPARED', $11, $12, $13)
         RETURNING ${ACTION_INTENT_COLUMNS}`,
        [
          tx.companyId,
          newActionId,
          targetTaskId,
          targetStepId,
          targetRunId,
          tx.actor.principalId,
          capabilityRef,
          businessKey,
          canonicalParamsJson,
          paramsHash,
          reservationId,
          estimatedCost.toString(),
          requiresApproval,
        ],
      );
      const intentRow = insertedIntentRes.rows[0]!;

      let approvalSummary: { readonly id: ApprovalId; readonly expiresAt: string } | null = null;
      if (requiresApproval) {
        const newApprovalId = approvalId(randomUUID());
        const ttlMs = approvalExpiresInMs ?? DEFAULT_APPROVAL_TTL_MS;
        const expiresAtIso =
          approvalExpiresAtIsoRaw !== undefined
            ? parseIsoFutureTimestamp(approvalExpiresAtIsoRaw, tx.nowMs, 'approvalExpiresAtIso')
            : null;

        const approvalRes = await tx.client.query<{ readonly expires_at: Date | string }>(
          expiresAtIso !== null
            ? `INSERT INTO opc.approval (
                 company_id, id, action_intent_id, requester_principal_id, issuer_id,
                 capability_ref, params_hash, remaining, status, expires_at
               ) VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, 'PENDING', $8::timestamptz)
               RETURNING expires_at`
            : `INSERT INTO opc.approval (
                 company_id, id, action_intent_id, requester_principal_id, issuer_id,
                 capability_ref, params_hash, remaining, status, expires_at
               ) VALUES (
                 $1, $2, $3, $4, NULL, $5, $6, $7, 'PENDING',
                 clock_timestamp() + ($8::bigint * interval '1 millisecond')
               )
               RETURNING expires_at`,
          [
            tx.companyId,
            newApprovalId,
            newActionId,
            tx.actor.principalId,
            capabilityRef,
            paramsHash,
            requestedUses,
            expiresAtIso ?? ttlMs,
          ],
        );
        approvalSummary = {
          id: newApprovalId,
          expiresAt: parseTimestampColumn(
            approvalRes.rows[0]!.expires_at,
            'approval.expires_at',
          ).iso,
        };
      }

      const result = mapPrepareActionResult(intentRow, approvalSummary);

      return {
        result,
        targetType: 'action_intent',
        targetId: newActionId,
        auditSummary: `Prepared action ${newActionId} (${capabilityRef}:${businessKey})`,
        events: [
          {
            eventType: 'action.prepared',
            aggregateType: 'action_intent',
            aggregateId: newActionId,
            correlationKey: newActionId,
            payload: {
              actionIntentId: newActionId,
              approvalId: approvalSummary?.id ?? null,
              taskId: targetTaskId,
              stepId: targetStepId,
              runId: targetRunId,
              requesterPrincipalId: tx.actor.principalId,
              capabilityRef,
              businessKey,
              paramsHash,
              requiresApproval,
              estimatedCostMicroUsd: estimatedCost.toString(),
            },
          },
        ],
      };
    },
  });
}

/**
 * Lists `'PENDING'` approvals for a company via `QueryAuthorizedView` for Founder Console v0.1 & operators.
 */
export async function listPendingApprovals(
  bus: CommandBus,
  input: ListPendingApprovalsInput,
): Promise<CommandExecutionResult<readonly PendingApprovalView[]>> {
  const filterTaskId = input.taskId !== undefined ? taskId(input.taskId) : undefined;
  const includeExpired = input.includeExpired === true;
  const limit = input.limit !== undefined ? assertPositiveSafeInt(input.limit, 'limit') : 100;

  return await bus.execute<readonly PendingApprovalView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListPendingApprovals',
      taskId: filterTaskId ?? null,
      includeExpired,
      limit,
    },
    resolveAuthContext: async (tx) => {
      if (filterTaskId !== undefined) {
        return {
          resource: {
            companyId: tx.companyId,
            nestedCompanyIds: await collectNestedCompanyIds(tx.client, [
              { table: 'opc.task', id: filterTaskId },
            ]),
          },
        };
      }
      return {};
    },
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      const filters: string[] = [];
      if (!includeExpired) {
        filters.push('AND a.expires_at > clock_timestamp()');
      }
      if (filterTaskId !== undefined) {
        params.push(filterTaskId);
        filters.push(`AND ai.task_id = $${params.length}`);
      }

      const res = await tx.client.query<{
        readonly approval_id: string;
        readonly company_id: string;
        readonly action_intent_id: string;
        readonly task_id: string;
        readonly step_id: string;
        readonly run_id: string;
        readonly capability_ref: string;
        readonly business_key: string;
        readonly params_json: Record<string, unknown>;
        readonly params_hash: string;
        readonly requester_principal_id: string;
        readonly remaining: number;
        readonly estimated_cost: string | number;
        readonly expires_at: Date | string;
        readonly created_at: Date | string;
      }>(
        `SELECT
           a.id AS approval_id,
           a.company_id,
           a.action_intent_id,
           ai.task_id,
           ai.step_id,
           ai.run_id,
           a.capability_ref,
           ai.business_key,
           ai.params_json,
           a.params_hash,
           a.requester_principal_id,
           a.remaining,
           ai.estimated_cost,
           a.expires_at,
           a.created_at
         FROM opc.approval a
         JOIN opc.action_intent ai
           ON ai.company_id = a.company_id
          AND ai.id = a.action_intent_id
         WHERE a.company_id = $1
           AND a.status = 'PENDING'
           ${filters.join(' ')}
         ORDER BY a.created_at ASC, a.id ASC
         LIMIT $2`,
        params,
      );

      const views: PendingApprovalView[] = res.rows.map((row) => ({
        approvalId: approvalId(row.approval_id),
        companyId: companyId(row.company_id),
        actionIntentId: actionId(row.action_intent_id),
        taskId: taskId(row.task_id),
        stepId: stepId(row.step_id),
        runId: runId(row.run_id),
        capabilityRef: row.capability_ref,
        businessKey: row.business_key,
        targetRef: extractTargetRef(row.params_json, row.business_key),
        params: row.params_json,
        paramsHash: row.params_hash,
        requesterPrincipalId: principalId(row.requester_principal_id),
        remaining: row.remaining,
        estimatedCostMicroUsd: parseBigIntColumn(
          row.estimated_cost,
          'action_intent.estimated_cost',
        ).toString(),
        status: 'PENDING',
        expiresAt: parseTimestampColumn(row.expires_at, 'approval.expires_at').iso,
        createdAt: parseTimestampColumn(row.created_at, 'approval.created_at').iso,
      }));

      return {
        result: views,
        targetType: 'approval',
        targetId: filterTaskId ?? tx.companyId,
        auditSummary: `Listed ${views.length} pending approval(s)`,
      };
    },
  });
}

/**
 * Reads an `action_intent` together with its `dispatch_attempt` history via `QueryAuthorizedView`.
 */
export async function getActionIntent(
  bus: CommandBus,
  input: GetActionIntentInput,
): Promise<CommandExecutionResult<ActionIntentDetailView>> {
  const validActionId = actionId(input.actionIntentId);

  return await bus.execute<ActionIntentDetailView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetActionIntent',
      actionIntentId: validActionId,
    },
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{ readonly company_id: string }>(
          'SELECT company_id FROM opc.action_intent WHERE id = $1',
          [validActionId],
        )
      ).rows[0];
      if (row === undefined) {
        const preAuth = evaluateCommandAuthorization({
          command: 'QueryAuthorizedView',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: { companyId: tx.companyId },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action intent not found or access denied');
      }
      return {
        resource: { companyId: companyId(row.company_id) },
      };
    },
    handler: async (tx) => {
      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, validActionId],
        )
      ).rows[0];
      if (intentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action intent not found or access denied');
      }

      const attemptsRes = await tx.client.query<RawDispatchAttemptRow>(
        `SELECT ${DISPATCH_ATTEMPT_COLUMNS}
         FROM opc.dispatch_attempt
         WHERE company_id = $1 AND action_intent_id = $2
         ORDER BY attempt_no ASC`,
        [tx.companyId, validActionId],
      );

      const latestApprovalRes = await tx.client.query<{
        readonly id: string;
        readonly status: ApprovalStatus;
      }>(
        `SELECT id, status
         FROM opc.approval
         WHERE company_id = $1 AND action_intent_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [tx.companyId, validActionId],
      );
      const latestApproval = latestApprovalRes.rows[0] ?? null;

      return {
        result: {
          actionIntentId: actionId(intentRow.id),
          companyId: companyId(intentRow.company_id),
          taskId: taskId(intentRow.task_id),
          stepId: stepId(intentRow.step_id),
          runId: runId(intentRow.run_id),
          requesterPrincipalId: principalId(intentRow.requester_principal_id),
          capabilityRef: intentRow.capability_ref,
          businessKey: intentRow.business_key,
          targetRef: extractTargetRef(intentRow.params_json, intentRow.business_key),
          params: intentRow.params_json,
          paramsHash: intentRow.params_hash,
          status: intentRow.status,
          reservationId: intentRow.reservation_id,
          estimatedCostMicroUsd: parseBigIntColumn(
            intentRow.estimated_cost,
            'action_intent.estimated_cost',
          ).toString(),
          requiresApproval: intentRow.requires_approval,
          latestApprovalId: latestApproval !== null ? approvalId(latestApproval.id) : null,
          latestApprovalStatus: latestApproval !== null ? latestApproval.status : null,
          version: parseSafeIntColumn(intentRow.version, 'action_intent.version'),
          createdAt: parseTimestampColumn(intentRow.created_at, 'action_intent.created_at').iso,
          updatedAt: parseTimestampColumn(intentRow.updated_at, 'action_intent.updated_at').iso,
          attempts: attemptsRes.rows.map(mapDispatchAttemptView),
        },
        targetType: 'action_intent',
        targetId: validActionId,
        auditSummary: `Read action intent ${validActionId}`,
      };
    },
  });
}

/**
 * Approves a prepared action intent (`ApproveAction`).
 * Enforces `not_requester` Separation of Duties (`SEPARATION_OF_DUTIES_VIOLATION`),
 * exact `expectedParamsHash` binding, activates `opc.approval` (`PENDING -> ACTIVE`),
 * and transitions `opc.action_intent` (`PREPARED -> AUTHORIZED`).
 */
export async function approveAction(
  bus: CommandBus,
  input: ApproveActionInput,
): Promise<CommandExecutionResult<ApproveActionResult>> {
  const requestedActionId =
    input.actionIntentId !== undefined ? actionId(input.actionIntentId) : undefined;
  const requestedApprovalId =
    input.approvalId !== undefined ? approvalId(input.approvalId) : undefined;
  if (requestedActionId === undefined && requestedApprovalId === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Either actionIntentId or approvalId must be provided to approveAction',
    );
  }

  const expectedParamsHash = assertNonEmptyText(input.expectedParamsHash, 'expectedParamsHash');
  const remaining =
    input.remaining !== undefined ? assertPositiveSafeInt(input.remaining, 'remaining') : undefined;
  const expiresInMs =
    input.expiresInMs !== undefined
      ? assertPositiveSafeInt(input.expiresInMs, 'expiresInMs')
      : undefined;
  const expiresAtIsoRaw =
    input.expiresAtIso !== undefined
      ? assertNonEmptyText(input.expiresAtIso, 'expiresAtIso')
      : undefined;
  if (expiresInMs !== undefined && expiresAtIsoRaw !== undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Specify at most one of expiresInMs or expiresAtIso');
  }
  const reason = input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : null;

  return await bus.execute<ApproveActionResult>({
    command: 'ApproveAction',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      actionIntentId: requestedActionId ?? null,
      approvalId: requestedApprovalId ?? null,
      expectedParamsHash,
      remaining: remaining ?? null,
      expiresInMs: expiresInMs ?? null,
      expiresAtIso: expiresAtIsoRaw ?? null,
      reason,
    },
    resolveAuthContext: async (tx) => {
      const lookupRow =
        requestedApprovalId !== undefined
          ? (
              await tx.client.query<{
                readonly company_id: string;
                readonly action_intent_id: string;
                readonly requester_principal_id: string;
              }>(
                `SELECT company_id, action_intent_id, requester_principal_id
                 FROM opc.approval
                 WHERE id = $1`,
                [requestedApprovalId],
              )
            ).rows[0]
          : (
              await tx.client.query<{
                readonly company_id: string;
                readonly action_intent_id: string;
                readonly requester_principal_id: string;
              }>(
                `SELECT company_id, id AS action_intent_id, requester_principal_id
                 FROM opc.action_intent
                 WHERE id = $1`,
                [requestedActionId!],
              )
            ).rows[0];

      if (lookupRow === undefined) {
        const preAuth = evaluateCommandAuthorization({
          command: 'ApproveAction',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: {
            companyId: tx.companyId,
            requesterPrincipalId: DUMMY_PRINCIPAL_ID,
          },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action approval target not found or access denied');
      }

      const nestedCompanyIds =
        requestedActionId !== undefined && requestedApprovalId !== undefined
          ? await collectNestedCompanyIds(tx.client, [
              { table: 'opc.action_intent', id: requestedActionId },
              { table: 'opc.approval', id: requestedApprovalId },
            ])
          : undefined;

      return {
        resource: {
          companyId: companyId(lookupRow.company_id),
          requesterPrincipalId: principalId(lookupRow.requester_principal_id),
          ...(nestedCompanyIds !== undefined ? { nestedCompanyIds } : {}),
        },
      };
    },
    handler: async (tx) => {
      // Non-locking lookup to find action_intent_id/task_id/step_id, then lock in canonical order: task -> step -> approval -> action_intent.
      let targetActionId = requestedActionId;
      if (targetActionId === undefined) {
        const appRef = (
          await tx.client.query<{ readonly action_intent_id: string }>(
            'SELECT action_intent_id FROM opc.approval WHERE company_id = $1 AND id = $2',
            [tx.companyId, requestedApprovalId!],
          )
        ).rows[0];
        if (appRef === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Approval not found or access denied');
        }
        targetActionId = actionId(appRef.action_intent_id);
      }

      const preIntentScope = (
        await tx.client.query<{ readonly task_id: string; readonly step_id: string }>(
          'SELECT task_id, step_id FROM opc.action_intent WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetActionId],
        )
      ).rows[0];
      if (preIntentScope === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action intent not found or access denied');
      }

      await tx.client.query(
        'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2 FOR SHARE',
        [tx.companyId, preIntentScope.task_id],
      );
      const stepRow = (
        await tx.client.query<{ readonly status: StepStatus; readonly in_active_plan: boolean }>(
          'SELECT status, in_active_plan FROM opc.step WHERE company_id = $1 AND id = $2 FOR SHARE',
          [tx.companyId, preIntentScope.step_id],
        )
      ).rows[0];
      if (
        stepRow === undefined ||
        !stepRow.in_active_plan ||
        stepRow.status === 'CANCELLED' ||
        stepRow.status === 'CANCELLING'
      ) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot approve action for inactive or cancelled step (status=${stepRow?.status ?? 'MISSING'}, inActivePlan=${String(stepRow?.in_active_plan ?? false)})`,
          {
            actionIntentId: targetActionId,
            stepId: preIntentScope.step_id,
            stepStatus: stepRow?.status ?? null,
            inActivePlan: stepRow?.in_active_plan ?? false,
          },
        );
      }

      const approvalQuery =
        requestedApprovalId !== undefined
          ? await tx.client.query<RawApprovalRow & { readonly is_expired: boolean }>(
              `SELECT ${APPROVAL_COLUMNS}, (expires_at <= clock_timestamp()) AS is_expired
               FROM opc.approval
               WHERE company_id = $1 AND id = $2
               FOR UPDATE`,
              [tx.companyId, requestedApprovalId],
            )
          : await tx.client.query<RawApprovalRow & { readonly is_expired: boolean }>(
              `SELECT ${APPROVAL_COLUMNS}, (expires_at <= clock_timestamp()) AS is_expired
               FROM opc.approval
               WHERE company_id = $1 AND action_intent_id = $2 AND status = 'PENDING'
               ORDER BY created_at DESC, id DESC
               LIMIT 1
               FOR UPDATE`,
              [tx.companyId, targetActionId],
            );

      const approvalRow = approvalQuery.rows[0];
      if (requestedApprovalId !== undefined && approvalRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Approval not found or access denied');
      }
      if (approvalRow !== undefined && approvalRow.action_intent_id !== targetActionId) {
        throw new OpcError('VALIDATION_ERROR', 'Approval does not belong to specified actionIntentId', {
          approvalId: approvalRow.id,
          actionIntentId: targetActionId,
        });
      }

      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetActionId],
        )
      ).rows[0];
      if (intentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action intent not found or access denied');
      }

      if (intentRow.requester_principal_id === tx.actor.principalId) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Requester cannot approve its own action intent',
        );
      }

      if (expectedParamsHash !== intentRow.params_hash) {
        throw new OpcError('VALIDATION_ERROR', 'Approval params_hash mismatch', {
          expectedParamsHash,
          actualParamsHash: intentRow.params_hash,
        });
      }

      if (approvalRow !== undefined && approvalRow.status !== 'PENDING') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot approve approval in status ${approvalRow.status}`,
          { approvalId: approvalRow.id, status: approvalRow.status },
        );
      }

      const explicitExpiresAtIso =
        expiresAtIsoRaw !== undefined
          ? parseIsoFutureTimestamp(expiresAtIsoRaw, tx.nowMs, 'expiresAtIso')
          : null;

      if (
        approvalRow !== undefined &&
        approvalRow.is_expired &&
        explicitExpiresAtIso === null &&
        expiresInMs === undefined
      ) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Pending approval has expired', {
          approvalId: approvalRow.id,
        });
      }

      // Transition PREPARED -> AUTHORIZED; allow issuing fresh retry approval only when intent is RETRY_READY.
      let nextIntentStatus = intentRow.status;
      if (intentRow.status !== 'RETRY_READY') {
        assertActionTransition(intentRow.status, 'AUTHORIZED');
        nextIntentStatus = 'AUTHORIZED';
        await tx.client.query(
          `UPDATE opc.action_intent
           SET status = 'AUTHORIZED',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, targetActionId],
        );
      }

      const effectiveRemaining = remaining ?? approvalRow?.remaining ?? 1;
      let updatedApprovalRow: RawApprovalRow;

      if (approvalRow !== undefined) {
        const updateRes =
          explicitExpiresAtIso !== null
            ? await tx.client.query<RawApprovalRow>(
                `UPDATE opc.approval
                 SET status = 'ACTIVE',
                     issuer_id = $3,
                     remaining = $4,
                     expires_at = $5::timestamptz,
                     reason = COALESCE($6, reason),
                     version = version + 1,
                     updated_at = clock_timestamp()
                 WHERE company_id = $1 AND id = $2
                 RETURNING ${APPROVAL_COLUMNS}`,
                [
                  tx.companyId,
                  approvalRow.id,
                  tx.actor.principalId,
                  effectiveRemaining,
                  explicitExpiresAtIso,
                  reason,
                ],
              )
            : expiresInMs !== undefined
              ? await tx.client.query<RawApprovalRow>(
                  `UPDATE opc.approval
                   SET status = 'ACTIVE',
                       issuer_id = $3,
                       remaining = $4,
                       expires_at = clock_timestamp() + ($5::bigint * interval '1 millisecond'),
                       reason = COALESCE($6, reason),
                       version = version + 1,
                       updated_at = clock_timestamp()
                   WHERE company_id = $1 AND id = $2
                   RETURNING ${APPROVAL_COLUMNS}`,
                  [
                    tx.companyId,
                    approvalRow.id,
                    tx.actor.principalId,
                    effectiveRemaining,
                    expiresInMs,
                    reason,
                  ],
                )
              : await tx.client.query<RawApprovalRow>(
                  `UPDATE opc.approval
                   SET status = 'ACTIVE',
                       issuer_id = $3,
                       remaining = $4,
                       reason = COALESCE($5, reason),
                       version = version + 1,
                       updated_at = clock_timestamp()
                   WHERE company_id = $1 AND id = $2
                   RETURNING ${APPROVAL_COLUMNS}`,
                  [tx.companyId, approvalRow.id, tx.actor.principalId, effectiveRemaining, reason],
                );
        updatedApprovalRow = updateRes.rows[0]!;
      } else {
        const newAppId = approvalId(randomUUID());
        const ttlMs = expiresInMs ?? DEFAULT_APPROVAL_TTL_MS;
        const insertRes = await tx.client.query<RawApprovalRow>(
          explicitExpiresAtIso !== null
            ? `INSERT INTO opc.approval (
                 company_id, id, action_intent_id, requester_principal_id, issuer_id,
                 capability_ref, params_hash, remaining, status, expires_at, reason
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE', $9::timestamptz, $10)
               RETURNING ${APPROVAL_COLUMNS}`
            : `INSERT INTO opc.approval (
                 company_id, id, action_intent_id, requester_principal_id, issuer_id,
                 capability_ref, params_hash, remaining, status, expires_at, reason
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE',
                 clock_timestamp() + ($9::bigint * interval '1 millisecond'), $10
               )
               RETURNING ${APPROVAL_COLUMNS}`,
          [
            tx.companyId,
            newAppId,
            targetActionId,
            intentRow.requester_principal_id,
            tx.actor.principalId,
            intentRow.capability_ref,
            intentRow.params_hash,
            effectiveRemaining,
            explicitExpiresAtIso ?? ttlMs,
            reason,
          ],
        );
        updatedApprovalRow = insertRes.rows[0]!;
      }

      const finalApprovalId = approvalId(updatedApprovalRow.id);
      const expiresAt = parseTimestampColumn(
        updatedApprovalRow.expires_at,
        'approval.expires_at',
      ).iso;
      const requester = principalId(updatedApprovalRow.requester_principal_id);

      const result: ApproveActionResult = {
        approvalId: finalApprovalId,
        actionIntentId: targetActionId,
        companyId: tx.companyId,
        requesterPrincipalId: requester,
        issuerId: tx.actor.principalId,
        capabilityRef: updatedApprovalRow.capability_ref,
        paramsHash: updatedApprovalRow.params_hash,
        remaining: updatedApprovalRow.remaining,
        status: updatedApprovalRow.status,
        intentStatus: nextIntentStatus,
        expiresAt,
        reason: updatedApprovalRow.reason,
        version: parseSafeIntColumn(updatedApprovalRow.version, 'approval.version'),
      };

      return {
        result,
        targetType: 'approval',
        targetId: finalApprovalId,
        auditSummary: `Approved action ${targetActionId} (approval=${finalApprovalId}, remaining=${result.remaining})`,
        events: [
          {
            eventType: 'action.approved',
            aggregateType: 'action_intent',
            aggregateId: targetActionId,
            correlationKey: targetActionId,
            payload: {
              approvalId: finalApprovalId,
              actionIntentId: targetActionId,
              requesterPrincipalId: requester,
              issuerId: tx.actor.principalId,
              capabilityRef: result.capabilityRef,
              paramsHash: result.paramsHash,
              remaining: result.remaining,
              expiresAt,
            },
          },
        ],
      };
    },
  });
}

/**
 * Commits an authorized external action intent under `company_guard` and active lease fencing (`CommitAction`).
 * Decrements `approval.remaining` (`ACTIVE -> EXHAUSTED` at 0), inserts `opc.dispatch_attempt` (`AUTHORIZED`),
 * transitions `opc.action_intent` (`-> DISPATCH_INTENT`), and returns `receiptStatus: 'ACCEPTED'`.
 * Rejects blind retry when `action_intent` is `UNKNOWN` or terminal, and blocks when `StopCompany` is active.
 */
export async function commitAction(
  bus: CommandBus,
  input: CommitActionInput,
): Promise<CommandExecutionResult<CommitActionResult>> {
  const validActionId = actionId(input.actionIntentId);
  const validLeaseId = leaseId(input.leaseId);
  const fencingEpoch = assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch');
  const requestedApprovalId =
    input.approvalId !== undefined && input.approvalId !== null
      ? approvalId(input.approvalId)
      : null;
  const requestedTicketId =
    input.ticketId !== undefined && input.ticketId !== null ? ticketId(input.ticketId) : null;
  const requestedReservationId =
    input.reservationId !== undefined && input.reservationId !== null
      ? assertUuidString(input.reservationId, 'reservationId')
      : null;
  const providerAccount =
    input.providerAccount !== undefined && input.providerAccount !== null
      ? assertNonEmptyText(input.providerAccount, 'providerAccount')
      : null;
  const providerKey =
    input.providerKey !== undefined && input.providerKey !== null
      ? assertNonEmptyText(input.providerKey, 'providerKey')
      : null;

  return await bus.execute<CommitActionResult>({
    command: 'CommitAction',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'commit_action',
      actionIntentId: validActionId,
      leaseId: validLeaseId,
      fencingEpoch,
      approvalId: requestedApprovalId,
      ticketId: requestedTicketId,
      reservationId: requestedReservationId,
      providerAccount,
      providerKey,
    },
    resolveAuthContext: async (tx) =>
      await resolveLeaseAuthOverrides(tx, validLeaseId, fencingEpoch, [
        { table: 'opc.action_intent', id: validActionId },
        { table: 'opc.approval', id: requestedApprovalId },
        { table: 'opc.agent_request_ticket', id: requestedTicketId },
        { table: 'opc.reservation', id: requestedReservationId },
      ]),
    handler: async (tx) => {
      // Canonical lock order: task -> step -> run -> lease -> agent_request_ticket -> approval -> action_intent -> dispatch_attempt -> reservation.
      const leaseInfo = await lockAndVerifyLeaseInOrder(tx, validLeaseId, fencingEpoch, {
        rejectTaskCancellation: true,
      });
      assertLeaseStepActiveForDispatch(
        leaseInfo,
        { actionIntentId: validActionId },
        'commit action',
      );

      if (requestedTicketId !== null) {
        const tRow = (
          await tx.client.query<{
            readonly state: string;
            readonly lease_id: string | null;
            readonly step_id: string | null;
            readonly is_dispatch_expired: boolean;
            readonly is_deadline_expired: boolean;
          }>(
            `SELECT
               state, lease_id, step_id,
               (dispatch_expires_at IS NULL OR dispatch_expires_at <= clock_timestamp()) AS is_dispatch_expired,
               (request_deadline <= clock_timestamp()) AS is_deadline_expired
             FROM opc.agent_request_ticket
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, requestedTicketId],
          )
        ).rows[0];
        if (tRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Request ticket not found or access denied');
        }
        if (tRow.lease_id !== null && tRow.lease_id !== validLeaseId) {
          throw new OpcError('FENCING_EPOCH_STALE', 'Request ticket belongs to a different lease');
        }
        if (tRow.step_id !== null && tRow.step_id !== leaseInfo.stepId) {
          throw new OpcError('VALIDATION_ERROR', 'Request ticket belongs to a different step');
        }
        if (tRow.state !== 'RESERVED' || tRow.is_dispatch_expired || tRow.is_deadline_expired) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Request ticket is not an active RESERVED slot (state=${tRow.state})`,
            { ticketId: requestedTicketId, state: tRow.state },
          );
        }
      }

      // Non-locking read of requires_approval to determine approval lock need before locking action_intent.
      const preIntent = (
        await tx.client.query<{ readonly requires_approval: boolean }>(
          'SELECT requires_approval FROM opc.action_intent WHERE company_id = $1 AND id = $2',
          [tx.companyId, validActionId],
        )
      ).rows[0];
      if (preIntent === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action intent not found or access denied');
      }

      let approvalRow: (RawApprovalRow & { readonly is_expired: boolean }) | undefined;
      if (preIntent.requires_approval || requestedApprovalId !== null) {
        const appRes =
          requestedApprovalId !== null
            ? await tx.client.query<RawApprovalRow & { readonly is_expired: boolean }>(
                `SELECT ${APPROVAL_COLUMNS}, (expires_at <= clock_timestamp()) AS is_expired
                 FROM opc.approval
                 WHERE company_id = $1 AND id = $2
                 FOR UPDATE`,
                [tx.companyId, requestedApprovalId],
              )
            : await tx.client.query<RawApprovalRow & { readonly is_expired: boolean }>(
                `SELECT ${APPROVAL_COLUMNS}, (expires_at <= clock_timestamp()) AS is_expired
                 FROM opc.approval
                 WHERE company_id = $1 AND action_intent_id = $2
                 ORDER BY (status = 'ACTIVE') DESC, created_at DESC, id DESC
                 LIMIT 1
                 FOR UPDATE`,
                [tx.companyId, validActionId],
              );
        approvalRow = appRes.rows[0];
      }

      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validActionId],
        )
      ).rows[0];
      if (intentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Action intent not found or access denied');
      }

      if (intentRow.task_id !== leaseInfo.taskId || intentRow.step_id !== leaseInfo.stepId) {
        throw new OpcError('VALIDATION_ERROR', 'Lease does not match action intent task/step', {
          actionIntentId: validActionId,
          leaseId: validLeaseId,
        });
      }

      // Effect-boundary canary worker epoch fence (B4 F-007): reject fenced/rolled-back canary runs before committing external actions.
      await assertRunsCanaryWorkerEpochActiveInTx(tx.client, tx.companyId, [
        leaseInfo.runId,
        intentRow.run_id,
      ]);

      if (!intentRow.requires_approval && intentRow.status === 'PREPARED') {
        assertActionTransition('PREPARED', 'AUTHORIZED');
        assertActionTransition('AUTHORIZED', 'DISPATCH_INTENT');
      } else {
        assertActionTransition(intentRow.status, 'DISPATCH_INTENT');
      }

      if (intentRow.requires_approval || requestedApprovalId !== null) {
        if (approvalRow === undefined) {
          throw new OpcError('INVALID_STATE_TRANSITION', 'Action intent lacks an active approval', {
            actionIntentId: validActionId,
          });
        }
        if (approvalRow.action_intent_id !== validActionId) {
          throw new OpcError('VALIDATION_ERROR', 'Approval does not belong to action intent', {
            approvalId: approvalRow.id,
            actionIntentId: validActionId,
          });
        }
        if (approvalRow.status !== 'ACTIVE' || approvalRow.remaining <= 0 || approvalRow.is_expired) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Approval is not active, exhausted, or expired',
            {
              approvalId: approvalRow.id,
              status: approvalRow.status,
              remaining: approvalRow.remaining,
              expired: approvalRow.is_expired,
            },
          );
        }
        if (
          approvalRow.params_hash !== intentRow.params_hash ||
          approvalRow.capability_ref !== intentRow.capability_ref
        ) {
          throw new OpcError('VALIDATION_ERROR', 'Approval params_hash or capability_ref mismatch');
        }
        if (
          approvalRow.issuer_id === null ||
          approvalRow.issuer_id === approvalRow.requester_principal_id
        ) {
          throw new OpcError(
            'SEPARATION_OF_DUTIES_VIOLATION',
            'Approval violates separation of duties',
          );
        }
      }

      const existingAttemptsRes = await tx.client.query<{
        readonly attempt_no: number;
        readonly status: DispatchAttemptStatus;
      }>(
        `SELECT attempt_no, status
         FROM opc.dispatch_attempt
         WHERE company_id = $1 AND action_intent_id = $2
         ORDER BY attempt_no DESC
         FOR UPDATE`,
        [tx.companyId, validActionId],
      );
      const blockingAttempt = existingAttemptsRes.rows.find((r) =>
        IN_FLIGHT_ATTEMPT_STATUSES.has(r.status),
      );
      if (blockingAttempt !== undefined) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot commit new dispatch attempt while attempt #${blockingAttempt.attempt_no} is ${blockingAttempt.status}`,
          {
            actionIntentId: validActionId,
            blockingStatus: blockingAttempt.status,
          },
        );
      }
      const nextAttemptNo = (existingAttemptsRes.rows[0]?.attempt_no ?? 0) + 1;

      if (
        intentRow.reservation_id !== null &&
        requestedReservationId !== null &&
        intentRow.reservation_id !== requestedReservationId
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Commit reservationId conflicts with prepared reservationId',
          {
            preparedReservationId: intentRow.reservation_id,
            requestedReservationId,
          },
        );
      }
      const effectiveReservationId = requestedReservationId ?? intentRow.reservation_id;
      if (effectiveReservationId !== null) {
        const resRow = (
          await tx.client.query<{
            readonly status: ReservationStatus;
            readonly task_id: string | null;
            readonly step_id: string | null;
          }>(
            `SELECT status, task_id, step_id
             FROM opc.reservation
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, effectiveReservationId],
          )
        ).rows[0];
        if (resRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Reservation not found or access denied');
        }
        if (
          (resRow.task_id !== null && resRow.task_id !== intentRow.task_id) ||
          (resRow.step_id !== null && resRow.step_id !== intentRow.step_id)
        ) {
          throw new OpcError('VALIDATION_ERROR', 'Reservation does not belong to same task/step', {
            reservationId: effectiveReservationId,
          });
        }
        if (resRow.status !== 'HELD') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Reservation must be HELD to commit action (status=${resRow.status})`,
            { reservationId: effectiveReservationId, status: resRow.status },
          );
        }
      }

      let nextApprovalRemaining: number | null = null;
      let nextApprovalStatus: ApprovalStatus | null = null;
      let usedApprovalId: ApprovalId | null = null;
      if (approvalRow !== undefined) {
        usedApprovalId = approvalId(approvalRow.id);
        nextApprovalRemaining = approvalRow.remaining - 1;
        nextApprovalStatus = nextApprovalRemaining === 0 ? 'EXHAUSTED' : 'ACTIVE';
        await tx.client.query(
          `UPDATE opc.approval
           SET remaining = $3,
               status = $4,
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, usedApprovalId, nextApprovalRemaining, nextApprovalStatus],
        );
      }

      const attemptId = randomUUID();
      const attemptInsertRes = await tx.client.query<{ readonly created_at: Date | string }>(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, approval_id, task_id, step_id, run_id,
           lease_id, ticket_id, producer_principal_id, attempt_no, status, stop_epoch
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'AUTHORIZED', $12)
         RETURNING created_at`,
        [
          tx.companyId,
          attemptId,
          validActionId,
          usedApprovalId,
          intentRow.task_id,
          intentRow.step_id,
          leaseInfo.runId,
          validLeaseId,
          requestedTicketId,
          tx.actor.principalId,
          nextAttemptNo,
          tx.guard.stopEpoch,
        ],
      );

      await tx.client.query(
        `UPDATE opc.action_intent
         SET status = 'DISPATCH_INTENT',
             reservation_id = COALESCE(reservation_id, $3),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validActionId, effectiveReservationId],
      );

      const commitSequence = (tx.guard.eventSeq + 1n).toString();
      const createdAt = parseTimestampColumn(
        attemptInsertRes.rows[0]!.created_at,
        'dispatch_attempt.created_at',
      ).iso;

      const result: CommitActionResult = {
        dispatchAttemptId: attemptId,
        actionIntentId: validActionId,
        companyId: tx.companyId,
        approvalId: usedApprovalId,
        approvalRemaining: nextApprovalRemaining,
        approvalStatus: nextApprovalStatus,
        taskId: taskId(intentRow.task_id),
        stepId: stepId(intentRow.step_id),
        runId: leaseInfo.runId,
        leaseId: validLeaseId,
        ticketId: requestedTicketId,
        reservationId: effectiveReservationId,
        producerPrincipalId: tx.actor.principalId,
        attemptNo: nextAttemptNo,
        attemptStatus: 'AUTHORIZED',
        intentStatus: 'DISPATCH_INTENT',
        stopEpoch: tx.guard.stopEpoch,
        recoveryEpoch: tx.guard.recoveryEpoch,
        commitSequence,
        providerAccount,
        providerKey,
        createdAt,
      };

      return {
        result,
        receiptStatus: 'ACCEPTED',
        targetType: 'dispatch_attempt',
        targetId: attemptId,
        auditSummary: `Committed action ${validActionId} attempt #${nextAttemptNo} (ACCEPTED)`,
        events: [
          {
            eventType: 'action.committed',
            aggregateType: 'action_intent',
            aggregateId: validActionId,
            correlationKey: validActionId,
            payload: {
              dispatchAttemptId: attemptId,
              actionIntentId: validActionId,
              approvalId: usedApprovalId,
              attemptNo: nextAttemptNo,
              stopEpoch: tx.guard.stopEpoch,
              recoveryEpoch: tx.guard.recoveryEpoch,
              commitSequence,
              providerAccount,
              providerKey,
            },
          },
        ],
      };
    },
  });
}

/**
 * Persists `HANDOFF_MARKED` BEFORE any outbound network call (`CommitAction`).
 * Enforces active lease, matching `stop_epoch` & `recovery_epoch` (so `StopCompany` blocks handoff too),
 * and rejects already-handed-off / unknown / confirmed attempts to prevent double-dispatch.
 */
export async function markAttemptHandoff(
  bus: CommandBus,
  input: MarkAttemptHandoffInput,
): Promise<CommandExecutionResult<MarkAttemptHandoffResult>> {
  const validAttemptId = assertUuidString(input.dispatchAttemptId, 'dispatchAttemptId');
  const validLeaseId = leaseId(input.leaseId);
  const fencingEpoch = assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch');

  return await bus.execute<MarkAttemptHandoffResult>({
    command: 'CommitAction',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'mark_attempt_handoff',
      dispatchAttemptId: validAttemptId,
      leaseId: validLeaseId,
      fencingEpoch,
    },
    resolveAuthContext: async (tx) =>
      await resolveLeaseAuthOverrides(tx, validLeaseId, fencingEpoch, [
        { table: 'opc.dispatch_attempt', id: validAttemptId },
      ]),
    handler: async (tx) => {
      // Non-locking lookup to check lease binding & lock in canonical order: task -> step -> run -> lease -> action_intent -> dispatch_attempt.
      const preLookup = (
        await tx.client.query<{ readonly action_intent_id: string; readonly lease_id: string }>(
          'SELECT action_intent_id, lease_id FROM opc.dispatch_attempt WHERE company_id = $1 AND id = $2',
          [tx.companyId, validAttemptId],
        )
      ).rows[0];
      if (preLookup === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt not found or access denied');
      }
      if (preLookup.lease_id !== validLeaseId) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Dispatch attempt belongs to a different lease');
      }

      const leaseInfo = await lockAndVerifyLeaseInOrder(tx, validLeaseId, fencingEpoch, {
        rejectTaskCancellation: true,
      });
      assertLeaseStepActiveForDispatch(
        leaseInfo,
        { dispatchAttemptId: validAttemptId },
        'mark dispatch handoff',
      );

      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, preLookup.action_intent_id],
        )
      ).rows[0];
      const attemptRow = (
        await tx.client.query<RawDispatchAttemptRow>(
          `SELECT ${DISPATCH_ATTEMPT_COLUMNS}
           FROM opc.dispatch_attempt
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];

      if (intentRow === undefined || attemptRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt or intent not found');
      }
      if (attemptRow.lease_id !== validLeaseId) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Dispatch attempt lease changed concurrently');
      }
      if (parseSafeIntColumn(attemptRow.stop_epoch, 'dispatch_attempt.stop_epoch') !== tx.guard.stopEpoch) {
        throw new OpcError(
          'FENCING_EPOCH_STALE',
          'Dispatch attempt stop_epoch does not match current company_guard stop_epoch',
        );
      }

      // Effect-boundary canary worker epoch fence (B4 F-007): block outbound handoff if canary worker epoch was fenced.
      await assertRunsCanaryWorkerEpochActiveInTx(tx.client, tx.companyId, [
        leaseInfo.runId,
        attemptRow.run_id,
        intentRow.run_id,
      ]);

      if (attemptRow.status !== 'AUTHORIZED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot mark handoff on dispatch attempt in status ${attemptRow.status}`,
          { dispatchAttemptId: validAttemptId, status: attemptRow.status },
        );
      }

      assertDispatchAttemptTransition(attemptRow.status, 'HANDOFF_MARKED');
      assertActionTransition(intentRow.status, 'DISPATCHED');

      const handoffRes = await tx.client.query<{ readonly handoff_at: Date | string }>(
        `UPDATE opc.dispatch_attempt
         SET status = 'HANDOFF_MARKED',
             handoff_at = clock_timestamp(),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND status = 'AUTHORIZED'
         RETURNING handoff_at`,
        [tx.companyId, validAttemptId],
      );
      const handoffAt = parseTimestampColumn(
        handoffRes.rows[0]!.handoff_at,
        'dispatch_attempt.handoff_at',
      ).iso;

      await tx.client.query(
        `UPDATE opc.action_intent
         SET status = 'DISPATCHED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, intentRow.id],
      );

      const result: MarkAttemptHandoffResult = {
        dispatchAttemptId: validAttemptId,
        actionIntentId: actionId(intentRow.id),
        companyId: tx.companyId,
        leaseId: validLeaseId,
        attemptNo: attemptRow.attempt_no,
        attemptStatus: 'HANDOFF_MARKED',
        intentStatus: 'DISPATCHED',
        stopEpoch: tx.guard.stopEpoch,
        recoveryEpoch: leaseInfo.recoveryEpoch,
        handoffAt,
      };

      return {
        result,
        targetType: 'dispatch_attempt',
        targetId: validAttemptId,
        auditSummary: `Marked attempt ${validAttemptId} HANDOFF_MARKED`,
        events: [
          {
            eventType: 'action.handoff_marked',
            aggregateType: 'action_intent',
            aggregateId: intentRow.id,
            correlationKey: intentRow.id,
            payload: {
              dispatchAttemptId: validAttemptId,
              actionIntentId: intentRow.id,
              attemptNo: attemptRow.attempt_no,
              leaseId: validLeaseId,
              stopEpoch: tx.guard.stopEpoch,
              recoveryEpoch: leaseInfo.recoveryEpoch,
              handoffAt,
            },
          },
        ],
      };
    },
  });
}

/**
 * Reads the locked `opc.reservation` row for an action intent and, when `moveHeldToRisk`
 * is true and held balance is positive, moves held funds into `AT_RISK` (`held -> risk`).
 */
async function syncAttemptReservationOnOutcomeInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly reservationId: string | null;
    readonly moveHeldToRisk: boolean;
  },
): Promise<{
  readonly reservationStatus: ReservationStatus | null;
  readonly events: readonly CommandOutboxEventInput[];
}> {
  if (params.reservationId === null) {
    return { reservationStatus: null, events: [] };
  }

  const resRow = (
    await client.query<{
      readonly status: ReservationStatus;
      readonly held: string | number;
    }>(
      `SELECT status, held
       FROM opc.reservation
       WHERE company_id = $1 AND id = $2
       FOR UPDATE`,
      [params.companyId, params.reservationId],
    )
  ).rows[0];
  if (resRow === undefined) {
    return { reservationStatus: null, events: [] };
  }

  if (
    params.moveHeldToRisk &&
    resRow.status === 'HELD' &&
    parseBigIntColumn(resRow.held, 'reservation.held') > 0n
  ) {
    const moved = await moveReservationToRiskInTx(client, {
      companyId: params.companyId,
      reservationId: params.reservationId,
    });
    return {
      reservationStatus: moved.result.status,
      events: moved.events,
    };
  }

  return { reservationStatus: resRow.status, events: [] };
}

/**
 * Records observed outcome of a `dispatch_attempt` (`EFFECT_CONFIRMED | UNKNOWN | NOT_SENT`) under `CommitAction`.
 * - `UNKNOWN`: moves `HANDOFF_MARKED -> UNKNOWN`, `action_intent -> UNKNOWN`, and moves attached `HELD` budget `held -> risk`.
 * - `EFFECT_CONFIRMED`: moves `HANDOFF_MARKED | ACKNOWLEDGED -> EFFECT_CONFIRMED`, `action_intent -> SUCCEEDED`, records immutable `external_effect` when `receiptKey` provided.
 * - `NOT_SENT`: permitted ONLY from pre-handoff `AUTHORIZED`, moves `attempt -> NOT_SENT`, `action_intent -> RETRY_READY` (or `CANCELLED`).
 */
export async function recordAttemptOutcome(
  bus: CommandBus,
  input: RecordAttemptOutcomeInput,
): Promise<CommandExecutionResult<RecordAttemptOutcomeResult>> {
  const validAttemptId = assertUuidString(input.dispatchAttemptId, 'dispatchAttemptId');
  if (
    input.outcome !== 'EFFECT_CONFIRMED' &&
    input.outcome !== 'UNKNOWN' &&
    input.outcome !== 'NOT_SENT'
  ) {
    throw new OpcError('VALIDATION_ERROR', `Invalid attempt outcome: ${String(input.outcome)}`);
  }

  const explicitLeaseId = input.leaseId !== undefined ? leaseId(input.leaseId) : undefined;
  const explicitFencingEpoch =
    input.fencingEpoch !== undefined
      ? assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch')
      : undefined;
  const providerAccount =
    input.providerAccount !== undefined
      ? assertNonEmptyText(input.providerAccount, 'providerAccount')
      : undefined;
  const receiptKey =
    input.receiptKey !== undefined ? assertNonEmptyText(input.receiptKey, 'receiptKey') : undefined;
  if (receiptKey !== undefined && providerAccount === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'providerAccount is required when receiptKey is provided',
    );
  }
  const evidenceJson =
    input.evidence !== undefined ? serializeJsonObject(input.evidence, 'evidence') : '{}';
  const errorDetail =
    input.errorDetail !== undefined ? assertNonEmptyText(input.errorDetail, 'errorDetail') : null;
  const cancelIntentOnNotSent = input.cancelIntentOnNotSent === true;

  return await bus.execute<RecordAttemptOutcomeResult>({
    command: 'CommitAction',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'record_attempt_outcome',
      dispatchAttemptId: validAttemptId,
      outcome: input.outcome,
      leaseId: explicitLeaseId ?? null,
      fencingEpoch: explicitFencingEpoch ?? null,
      providerAccount: providerAccount ?? null,
      receiptKey: receiptKey ?? null,
      evidenceJson,
      errorDetail,
      cancelIntentOnNotSent,
    },
    resolveAuthContext: async (tx) => {
      const attemptRow = (
        await tx.client.query<{ readonly company_id: string; readonly lease_id: string }>(
          'SELECT company_id, lease_id FROM opc.dispatch_attempt WHERE id = $1',
          [validAttemptId],
        )
      ).rows[0];
      if (attemptRow === undefined) {
        if (explicitLeaseId !== undefined) {
          return await resolveLeaseAuthOverrides(tx, explicitLeaseId, explicitFencingEpoch, []);
        }
        const executionRevoked =
          tx.actor.kind === 'agent' &&
          (tx.actor.agentLifecycle === 'CREATED' ||
            tx.actor.agentLifecycle === 'SUSPENDED' ||
            tx.actor.agentLifecycle === 'QUARANTINED' ||
            tx.actor.agentLifecycle === 'RETIRED');
        const preAuth = evaluateCommandAuthorization({
          command: 'CommitAction',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          ...(executionRevoked ? { executionRevoked: true } : {}),
          actor: tx.actor,
          resource: {
            companyId: tx.companyId,
            currentFencingEpoch: 1,
          },
          lease: {
            active: true,
            revoked: false,
            workerPrincipalId: tx.actor.principalId,
            companyId: tx.companyId,
            fencingEpoch: 1,
          },
        });
        if (!preAuth.allowed) {
          if (
            preAuth.code === 'FORBIDDEN' &&
            executionRevoked &&
            preAuth.reason ===
              'Command CommitAction is not permitted after execution capability revocation'
          ) {
            tx.recordPostRollbackDeniedAudit?.({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'CommitAction',
              targetType: 'principal',
              targetId: tx.actor.principalId,
              reason: preAuth.reason,
              metadata: {
                executionRevoked: true,
                agentLifecycle: tx.actor.agentLifecycle,
                dispatchAttemptId: validAttemptId,
              },
            });
          }
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt not found or access denied');
      }

      const targetLeaseId = explicitLeaseId ?? leaseId(attemptRow.lease_id);
      return await resolveLeaseAuthOverrides(tx, targetLeaseId, explicitFencingEpoch, [
        { table: 'opc.dispatch_attempt', id: validAttemptId },
      ]);
    },
    handler: async (tx) => {
      const preLookup = (
        await tx.client.query<{
          readonly action_intent_id: string;
          readonly lease_id: string;
          readonly reservation_id: string | null;
        }>(
          `SELECT da.action_intent_id, da.lease_id, ai.reservation_id
           FROM opc.dispatch_attempt da
           JOIN opc.action_intent ai
             ON ai.company_id = da.company_id
            AND ai.id = da.action_intent_id
           WHERE da.company_id = $1 AND da.id = $2`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];
      if (preLookup === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt not found or access denied');
      }

      const targetLeaseId = explicitLeaseId ?? leaseId(preLookup.lease_id);
      if (preLookup.lease_id !== targetLeaseId) {
        throw new OpcError('FENCING_EPOCH_STALE', 'Dispatch attempt belongs to a different lease');
      }

      // Canonical lock order: envelope (if risk move) -> task -> step -> run -> lease -> action_intent -> dispatch_attempt -> reservation.
      if (input.outcome === 'UNKNOWN') {
        await lockEnvelopeBeforeTaskIfNeeded(tx.client, tx.companyId, preLookup.reservation_id);
      }

      await lockAndVerifyLeaseInOrder(tx, targetLeaseId, explicitFencingEpoch);

      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, preLookup.action_intent_id],
        )
      ).rows[0];
      const attemptRow = (
        await tx.client.query<RawDispatchAttemptRow>(
          `SELECT ${DISPATCH_ATTEMPT_COLUMNS}
           FROM opc.dispatch_attempt
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];

      if (intentRow === undefined || attemptRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt or intent not found');
      }
      if (intentRow.reservation_id !== preLookup.reservation_id) {
        throw new OpcError('CONFLICT_CAS', 'Action intent reservation changed concurrently');
      }

      let nextAttemptStatus: DispatchAttemptStatus;
      let nextIntentStatus: ActionIntentStatus;

      if (input.outcome === 'NOT_SENT') {
        if (attemptRow.status !== 'AUTHORIZED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `NOT_SENT is only permitted from pre-handoff AUTHORIZED status (current=${attemptRow.status})`,
            { dispatchAttemptId: validAttemptId, status: attemptRow.status },
          );
        }
        nextAttemptStatus = 'NOT_SENT';
        nextIntentStatus = cancelIntentOnNotSent ? 'CANCELLED' : 'RETRY_READY';
      } else if (input.outcome === 'UNKNOWN') {
        nextAttemptStatus = 'UNKNOWN';
        nextIntentStatus = 'UNKNOWN';
      } else {
        nextAttemptStatus = 'EFFECT_CONFIRMED';
        nextIntentStatus = 'SUCCEEDED';
      }

      assertDispatchAttemptTransition(attemptRow.status, nextAttemptStatus);
      assertActionTransition(intentRow.status, nextIntentStatus);

      const events: CommandOutboxEventInput[] = [];
      let externalEffectId: string | null = null;
      if (input.outcome === 'EFFECT_CONFIRMED' && receiptKey !== undefined) {
        externalEffectId = await insertExternalEffectInTx(tx.client, {
          companyId: tx.companyId,
          actionIntentId: actionId(intentRow.id),
          dispatchAttemptId: validAttemptId,
          providerAccount: providerAccount!,
          receiptKey,
          effectStatus: 'EFFECT_CONFIRMED',
          evidenceJson,
          recordedByPrincipalId: tx.actor.principalId,
        });
      }

      const updatedAttemptRes = await tx.client.query<{ readonly outcome_at: Date | string }>(
        `UPDATE opc.dispatch_attempt
         SET status = $3,
             outcome_at = clock_timestamp(),
             provider_receipt_ref = COALESCE($4, provider_receipt_ref),
             error_detail = COALESCE($5, error_detail),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2
         RETURNING outcome_at`,
        [tx.companyId, validAttemptId, nextAttemptStatus, receiptKey ?? null, errorDetail],
      );
      const outcomeAt = parseTimestampColumn(
        updatedAttemptRes.rows[0]!.outcome_at,
        'dispatch_attempt.outcome_at',
      ).iso;

      await tx.client.query(
        `UPDATE opc.action_intent
         SET status = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, intentRow.id, nextIntentStatus],
      );

      const syncedReservation = await syncAttemptReservationOnOutcomeInTx(tx.client, {
        companyId: tx.companyId,
        reservationId: intentRow.reservation_id,
        moveHeldToRisk: input.outcome === 'UNKNOWN',
      });
      const reservationStatus = syncedReservation.reservationStatus;
      events.push(...syncedReservation.events);

      events.push({
        eventType: 'action.outcome_recorded',
        aggregateType: 'action_intent',
        aggregateId: intentRow.id,
        correlationKey: intentRow.id,
        payload: {
          dispatchAttemptId: validAttemptId,
          actionIntentId: intentRow.id,
          attemptStatus: nextAttemptStatus,
          intentStatus: nextIntentStatus,
          externalEffectId,
          reservationId: intentRow.reservation_id,
          reservationStatus,
          outcomeAt,
        },
      });

      const result: RecordAttemptOutcomeResult = {
        dispatchAttemptId: validAttemptId,
        actionIntentId: actionId(intentRow.id),
        companyId: tx.companyId,
        attemptStatus: nextAttemptStatus,
        intentStatus: nextIntentStatus,
        externalEffectId,
        reservationId: intentRow.reservation_id,
        reservationStatus,
        outcomeAt,
      };

      return {
        result,
        targetType: 'dispatch_attempt',
        targetId: validAttemptId,
        auditSummary: `Recorded attempt ${validAttemptId} outcome ${nextAttemptStatus}`,
        events,
      };
    },
  });
}

/**
 * Scoped ambiguity classification for an already `HANDOFF_MARKED` dispatch attempt whose worker lease
 * may have expired during an in-flight outbound call (B1 F-009).
 * Runs under `PrepareAction` (`requiresActiveLease: false`) with explicit `action.commit` grant +
 * producer/active-step-lease provenance verification; strictly transitions ONLY `HANDOFF_MARKED -> UNKNOWN`
 * (or returns idempotently if already `UNKNOWN`), moving held budget into `risk` for independent `ReconcileFact`.
 */
export async function recordHandedOffAttemptUnknown(
  bus: CommandBus,
  input: RecordHandedOffAttemptUnknownInput,
): Promise<CommandExecutionResult<RecordAttemptOutcomeResult>> {
  const validAttemptId = assertUuidString(input.dispatchAttemptId, 'dispatchAttemptId');
  const errorDetail =
    input.errorDetail !== undefined ? assertNonEmptyText(input.errorDetail, 'errorDetail') : null;

  return await bus.execute<RecordAttemptOutcomeResult>({
    command: 'PrepareAction',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'record_handed_off_attempt_unknown',
      dispatchAttemptId: validAttemptId,
      errorDetail,
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIds(tx.client, [
        { table: 'opc.dispatch_attempt', id: validAttemptId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      if (!hasActiveGrant(tx.actor.grants, 'action.commit', tx.nowMs)) {
        throw new OpcError(
          'FORBIDDEN',
          'Actor lacks active action.commit grant to classify handed-off attempt as UNKNOWN',
          { principalId: tx.actor.principalId },
        );
      }

      const preLookup = (
        await tx.client.query<{
          readonly action_intent_id: string;
          readonly task_id: string;
          readonly step_id: string;
          readonly run_id: string;
          readonly lease_id: string;
          readonly producer_principal_id: string;
          readonly reservation_id: string | null;
        }>(
          `SELECT
             da.action_intent_id,
             da.task_id,
             da.step_id,
             da.run_id,
             da.lease_id,
             da.producer_principal_id,
             ai.reservation_id
           FROM opc.dispatch_attempt da
           JOIN opc.action_intent ai
             ON ai.company_id = da.company_id
            AND ai.id = da.action_intent_id
           WHERE da.company_id = $1 AND da.id = $2`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];
      if (preLookup === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt not found or access denied');
      }

      if (preLookup.producer_principal_id !== tx.actor.principalId) {
        const activeStepLeaseRes = await tx.client.query<{ readonly id: string }>(
          `SELECT id
           FROM opc.lease
           WHERE company_id = $1
             AND step_id = $2
             AND worker_principal_id = $3
             AND active = true
           LIMIT 1`,
          [tx.companyId, preLookup.step_id, tx.actor.principalId],
        );
        if (activeStepLeaseRes.rows.length === 0) {
          throw new OpcError(
            'FORBIDDEN',
            'Actor is neither attempt producer nor active lease holder on this step',
            {
              dispatchAttemptId: validAttemptId,
              stepId: preLookup.step_id,
              principalId: tx.actor.principalId,
            },
          );
        }
      }

      // Canonical lock order: envelope (if reservation exists) -> task -> step -> run -> lease -> action_intent -> dispatch_attempt -> reservation.
      await lockEnvelopeBeforeTaskIfNeeded(tx.client, tx.companyId, preLookup.reservation_id);

      const taskRow = (
        await tx.client.query<{ readonly id: string }>(
          `SELECT id FROM opc.task WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, preLookup.task_id],
        )
      ).rows[0];
      const stepRow = (
        await tx.client.query<{ readonly id: string }>(
          `SELECT id FROM opc.step WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, preLookup.step_id],
        )
      ).rows[0];
      const runRow = (
        await tx.client.query<{ readonly id: string }>(
          `SELECT id FROM opc.run WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, preLookup.run_id],
        )
      ).rows[0];
      const leaseRow = (
        await tx.client.query<{ readonly id: string }>(
          `SELECT id FROM opc.lease WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, preLookup.lease_id],
        )
      ).rows[0];
      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, preLookup.action_intent_id],
        )
      ).rows[0];
      const attemptRow = (
        await tx.client.query<RawDispatchAttemptRow>(
          `SELECT ${DISPATCH_ATTEMPT_COLUMNS}
           FROM opc.dispatch_attempt
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];

      if (
        taskRow === undefined ||
        stepRow === undefined ||
        runRow === undefined ||
        leaseRow === undefined ||
        intentRow === undefined ||
        attemptRow === undefined
      ) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt or target entities not found');
      }
      if (intentRow.reservation_id !== preLookup.reservation_id) {
        throw new OpcError('CONFLICT_CAS', 'Action intent reservation changed concurrently');
      }

      if (attemptRow.status === 'UNKNOWN') {
        const syncedReservation = await syncAttemptReservationOnOutcomeInTx(tx.client, {
          companyId: tx.companyId,
          reservationId: intentRow.reservation_id,
          moveHeldToRisk: false,
        });
        const existingOutcomeAt =
          attemptRow.outcome_at !== null
            ? parseTimestampColumn(attemptRow.outcome_at, 'dispatch_attempt.outcome_at').iso
            : parseTimestampColumn(attemptRow.updated_at, 'dispatch_attempt.updated_at').iso;

        return {
          result: {
            dispatchAttemptId: validAttemptId,
            actionIntentId: actionId(intentRow.id),
            companyId: tx.companyId,
            attemptStatus: attemptRow.status,
            intentStatus: intentRow.status,
            externalEffectId: null,
            reservationId: intentRow.reservation_id,
            reservationStatus: syncedReservation.reservationStatus,
            outcomeAt: existingOutcomeAt,
          },
          targetType: 'dispatch_attempt',
          targetId: validAttemptId,
          auditSummary: `Idempotent UNKNOWN state for dispatch attempt ${validAttemptId}`,
          events: [],
        };
      }

      if (attemptRow.status !== 'HANDOFF_MARKED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `recordHandedOffAttemptUnknown requires HANDOFF_MARKED status (current=${attemptRow.status})`,
          { dispatchAttemptId: validAttemptId, status: attemptRow.status },
        );
      }

      assertDispatchAttemptTransition('HANDOFF_MARKED', 'UNKNOWN');
      assertActionTransition(intentRow.status, 'UNKNOWN');

      const updatedAttemptRes = await tx.client.query<{ readonly outcome_at: Date | string }>(
        `UPDATE opc.dispatch_attempt
         SET status = 'UNKNOWN',
             outcome_at = clock_timestamp(),
             error_detail = COALESCE($3, error_detail),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2
         RETURNING outcome_at`,
        [tx.companyId, validAttemptId, errorDetail],
      );
      const outcomeAt = parseTimestampColumn(
        updatedAttemptRes.rows[0]!.outcome_at,
        'dispatch_attempt.outcome_at',
      ).iso;

      await tx.client.query(
        `UPDATE opc.action_intent
         SET status = 'UNKNOWN',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, intentRow.id],
      );

      const syncedReservation = await syncAttemptReservationOnOutcomeInTx(tx.client, {
        companyId: tx.companyId,
        reservationId: intentRow.reservation_id,
        moveHeldToRisk: true,
      });
      const reservationStatus = syncedReservation.reservationStatus;
      const events: CommandOutboxEventInput[] = [
        ...syncedReservation.events,
        {
          eventType: 'action.outcome_unknown',
          aggregateType: 'action_intent',
          aggregateId: intentRow.id,
          correlationKey: intentRow.id,
          payload: {
            dispatchAttemptId: validAttemptId,
            actionIntentId: intentRow.id,
            attemptStatus: 'UNKNOWN',
            intentStatus: 'UNKNOWN',
            externalEffectId: null,
            reservationId: intentRow.reservation_id,
            reservationStatus,
            outcomeAt,
          },
        },
      ];

      return {
        result: {
          dispatchAttemptId: validAttemptId,
          actionIntentId: actionId(intentRow.id),
          companyId: tx.companyId,
          attemptStatus: 'UNKNOWN',
          intentStatus: 'UNKNOWN',
          externalEffectId: null,
          reservationId: intentRow.reservation_id,
          reservationStatus,
          outcomeAt,
        },
        targetType: 'dispatch_attempt',
        targetId: validAttemptId,
        auditSummary: `Classified handed-off attempt ${validAttemptId} as UNKNOWN after lease loss`,
        events,
      };
    },
  });
}

/**
 * Independent external fact reconciliation (`ReconcileFact`).
 * Enforces `not_producer` Separation of Duties (`SEPARATION_OF_DUTIES_VIOLATION`),
 * remains permitted AFTER `StopCompany` and worker lease expiry/revocation,
 * records immutable `opc.reconciliation` (and `opc.external_effect` when `receiptKey` provided),
 * resolves `UNKNOWN | HANDOFF_MARKED | ACKNOWLEDGED -> EFFECT_CONFIRMED | NO_EFFECT`,
 * releases `risk`/`held` reservation on `NO_EFFECT`, and NEVER triggers new dispatches or approvals.
 */
export async function reconcileFact(
  bus: CommandBus,
  input: ReconcileFactInput,
): Promise<CommandExecutionResult<ReconcileFactResult>> {
  const validAttemptId = assertUuidString(input.dispatchAttemptId, 'dispatchAttemptId');
  if (
    input.resolvedAttemptStatus !== 'EFFECT_CONFIRMED' &&
    input.resolvedAttemptStatus !== 'NO_EFFECT'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid resolvedAttemptStatus: ${String(input.resolvedAttemptStatus)}`,
    );
  }

  const resolvedIntentStatus: ReconcileIntentResolution =
    input.resolvedIntentStatus ??
    (input.resolvedAttemptStatus === 'EFFECT_CONFIRMED' ? 'SUCCEEDED' : 'FAILED');

  if (
    input.resolvedAttemptStatus === 'EFFECT_CONFIRMED' &&
    resolvedIntentStatus !== 'SUCCEEDED' &&
    resolvedIntentStatus !== 'MANUAL_REVIEW'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'EFFECT_CONFIRMED reconciliation cannot resolve intent to RETRY_READY or FAILED',
      {
        resolvedAttemptStatus: input.resolvedAttemptStatus,
        resolvedIntentStatus,
      },
    );
  }
  if (input.resolvedAttemptStatus === 'NO_EFFECT' && resolvedIntentStatus === 'SUCCEEDED') {
    throw new OpcError(
      'VALIDATION_ERROR',
      'NO_EFFECT reconciliation cannot resolve intent to SUCCEEDED',
      {
        resolvedAttemptStatus: input.resolvedAttemptStatus,
        resolvedIntentStatus,
      },
    );
  }

  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  const notes = input.notes !== undefined ? assertNonEmptyText(input.notes, 'notes') : null;
  const providerAccount =
    input.providerAccount !== undefined
      ? assertNonEmptyText(input.providerAccount, 'providerAccount')
      : undefined;
  const receiptKey =
    input.receiptKey !== undefined ? assertNonEmptyText(input.receiptKey, 'receiptKey') : undefined;
  if (receiptKey !== undefined && providerAccount === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'providerAccount is required when receiptKey is provided',
    );
  }
  const evidenceJson =
    input.evidence !== undefined ? serializeJsonObject(input.evidence, 'evidence') : '{}';
  const releaseReservationOnNoEffect = input.releaseReservationOnNoEffect !== false;

  return await bus.execute<ReconcileFactResult>({
    command: 'ReconcileFact',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'reconcile_fact',
      dispatchAttemptId: validAttemptId,
      resolvedAttemptStatus: input.resolvedAttemptStatus,
      resolvedIntentStatus,
      evidenceRef,
      notes,
      providerAccount: providerAccount ?? null,
      receiptKey: receiptKey ?? null,
      evidenceJson,
      releaseReservationOnNoEffect,
    },
    resolveAuthContext: async (tx) => {
      const row = (
        await tx.client.query<{
          readonly company_id: string;
          readonly producer_principal_id: string;
          readonly requester_principal_id: string;
        }>(
          `SELECT da.company_id, da.producer_principal_id, ai.requester_principal_id
           FROM opc.dispatch_attempt da
           JOIN opc.action_intent ai
             ON ai.company_id = da.company_id
            AND ai.id = da.action_intent_id
           WHERE da.id = $1`,
          [validAttemptId],
        )
      ).rows[0];

      if (row === undefined) {
        const preAuth = evaluateCommandAuthorization({
          command: 'ReconcileFact',
          nowMs: tx.guard.nowMs,
          companyStopped: tx.guard.stopped,
          actor: tx.actor,
          resource: {
            companyId: tx.companyId,
            producerPrincipalId: DUMMY_PRINCIPAL_ID,
          },
        });
        if (!preAuth.allowed) {
          throw new OpcError(preAuth.code, preAuth.reason);
        }
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt not found or access denied');
      }

      const effectiveProducerId =
        row.producer_principal_id === tx.actor.principalId ||
        row.requester_principal_id === tx.actor.principalId
          ? tx.actor.principalId
          : principalId(row.producer_principal_id);

      return {
        resource: {
          companyId: companyId(row.company_id),
          producerPrincipalId: effectiveProducerId,
        },
      };
    },
    handler: async (tx) => {
      const preLookup = (
        await tx.client.query<{
          readonly action_intent_id: string;
          readonly reservation_id: string | null;
        }>(
          `SELECT da.action_intent_id, ai.reservation_id
           FROM opc.dispatch_attempt da
           JOIN opc.action_intent ai
             ON ai.company_id = da.company_id
            AND ai.id = da.action_intent_id
           WHERE da.company_id = $1 AND da.id = $2`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];
      if (preLookup === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt not found or access denied');
      }

      // Canonical lock order: envelope (if releasing risk/held on NO_EFFECT) -> action_intent -> dispatch_attempt -> reservation.
      if (input.resolvedAttemptStatus === 'NO_EFFECT' && releaseReservationOnNoEffect) {
        await lockEnvelopeBeforeTaskIfNeeded(tx.client, tx.companyId, preLookup.reservation_id);
      }

      const intentRow = (
        await tx.client.query<RawActionIntentRow>(
          `SELECT ${ACTION_INTENT_COLUMNS}
           FROM opc.action_intent
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, preLookup.action_intent_id],
        )
      ).rows[0];
      const attemptRow = (
        await tx.client.query<RawDispatchAttemptRow>(
          `SELECT ${DISPATCH_ATTEMPT_COLUMNS}
           FROM opc.dispatch_attempt
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, validAttemptId],
        )
      ).rows[0];

      if (intentRow === undefined || attemptRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Dispatch attempt or intent not found');
      }
      if (intentRow.reservation_id !== preLookup.reservation_id) {
        throw new OpcError('CONFLICT_CAS', 'Action intent reservation changed concurrently');
      }

      if (
        attemptRow.producer_principal_id === tx.actor.principalId ||
        intentRow.requester_principal_id === tx.actor.principalId
      ) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Producer or requester cannot reconcile its own external action',
        );
      }

      if (
        attemptRow.status !== 'UNKNOWN' &&
        attemptRow.status !== 'HANDOFF_MARKED' &&
        attemptRow.status !== 'ACKNOWLEDGED'
      ) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot reconcile dispatch attempt in status ${attemptRow.status}`,
          { dispatchAttemptId: validAttemptId, status: attemptRow.status },
        );
      }

      assertDispatchAttemptTransition(attemptRow.status, input.resolvedAttemptStatus);
      assertActionTransition(intentRow.status, resolvedIntentStatus);

      let externalEffectId: string | null = null;
      if (receiptKey !== undefined) {
        externalEffectId = await insertExternalEffectInTx(tx.client, {
          companyId: tx.companyId,
          actionIntentId: actionId(intentRow.id),
          dispatchAttemptId: validAttemptId,
          providerAccount: providerAccount!,
          receiptKey,
          effectStatus: input.resolvedAttemptStatus,
          evidenceJson,
          recordedByPrincipalId: tx.actor.principalId,
        });
      }

      const reconciliationId = randomUUID();
      const recRes = await tx.client.query<{ readonly created_at: Date | string }>(
        `INSERT INTO opc.reconciliation (
           company_id, id, action_intent_id, dispatch_attempt_id, external_effect_id,
           producer_principal_id, reconciler_principal_id, resolved_intent_status,
           resolved_attempt_status, evidence_ref, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING created_at`,
        [
          tx.companyId,
          reconciliationId,
          intentRow.id,
          validAttemptId,
          externalEffectId,
          attemptRow.producer_principal_id,
          tx.actor.principalId,
          resolvedIntentStatus,
          input.resolvedAttemptStatus,
          evidenceRef,
          notes,
        ],
      );
      const createdAt = parseTimestampColumn(
        recRes.rows[0]!.created_at,
        'reconciliation.created_at',
      ).iso;

      await tx.client.query(
        `UPDATE opc.dispatch_attempt
         SET status = $3,
             outcome_at = COALESCE(outcome_at, clock_timestamp()),
             provider_receipt_ref = COALESCE($4, provider_receipt_ref),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validAttemptId, input.resolvedAttemptStatus, receiptKey ?? null],
      );

      await tx.client.query(
        `UPDATE opc.action_intent
         SET status = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, intentRow.id, resolvedIntentStatus],
      );

      const events: CommandOutboxEventInput[] = [];
      let reservationStatus: ReservationStatus | null = null;
      if (intentRow.reservation_id !== null) {
        const resRow = (
          await tx.client.query<{
            readonly status: ReservationStatus;
            readonly held: string | number;
            readonly risk: string | number;
          }>(
            `SELECT status, held, risk
             FROM opc.reservation
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, intentRow.reservation_id],
          )
        ).rows[0];
        if (resRow !== undefined) {
          reservationStatus = resRow.status;
          if (input.resolvedAttemptStatus === 'NO_EFFECT' && releaseReservationOnNoEffect) {
            const riskAmt = parseBigIntColumn(resRow.risk, 'reservation.risk');
            const heldAmt = parseBigIntColumn(resRow.held, 'reservation.held');
            if (riskAmt > 0n && resRow.status !== 'RELEASED' && resRow.status !== 'SETTLED') {
              const reconciledRisk = await reconcileRiskReservationInTx(tx.client, {
                companyId: tx.companyId,
                reservationId: intentRow.reservation_id,
              });
              reservationStatus = reconciledRisk.result.status;
              events.push(...reconciledRisk.events);
            }
            if (heldAmt > 0n && reservationStatus !== 'RELEASED' && reservationStatus !== 'SETTLED') {
              const releasedHeld = await releaseReservationInTx(tx.client, {
                companyId: tx.companyId,
                reservationId: intentRow.reservation_id,
              });
              reservationStatus = releasedHeld.result.status;
              events.push(...releasedHeld.events);
            }
          }
        }
      }

      events.push({
        eventType: 'action.reconciled',
        aggregateType: 'action_intent',
        aggregateId: intentRow.id,
        correlationKey: intentRow.id,
        payload: {
          reconciliationId,
          externalEffectId,
          dispatchAttemptId: validAttemptId,
          actionIntentId: intentRow.id,
          producerPrincipalId: attemptRow.producer_principal_id,
          reconcilerPrincipalId: tx.actor.principalId,
          resolvedAttemptStatus: input.resolvedAttemptStatus,
          resolvedIntentStatus,
          evidenceRef,
          reservationId: intentRow.reservation_id,
          reservationStatus,
        },
      });

      const result: ReconcileFactResult = {
        reconciliationId,
        externalEffectId,
        dispatchAttemptId: validAttemptId,
        actionIntentId: actionId(intentRow.id),
        companyId: tx.companyId,
        producerPrincipalId: principalId(attemptRow.producer_principal_id),
        reconcilerPrincipalId: tx.actor.principalId,
        attemptStatus: input.resolvedAttemptStatus,
        intentStatus: resolvedIntentStatus,
        reservationId: intentRow.reservation_id,
        reservationStatus,
        evidenceRef,
        notes,
        createdAt,
      };

      return {
        result,
        targetType: 'reconciliation',
        targetId: reconciliationId,
        auditSummary: `Reconciled attempt ${validAttemptId} -> ${input.resolvedAttemptStatus} / ${resolvedIntentStatus}`,
        events,
      };
    },
  });
}

/**
 * Registers an immutable `opc.artifact_version` row bound to `(company_id, task_id)` with monotonic `version`.
 * Executes via `SubmitStepOutcome` when `leaseId`+`fencingEpoch` are supplied (worker path),
 * or `PublishCapability` when omitted (authorized human/service operator path).
 */
export async function registerArtifact(
  bus: CommandBus,
  input: RegisterArtifactInput,
): Promise<CommandExecutionResult<ArtifactVersionView>> {
  const requestedArtifactId =
    input.artifactId !== undefined ? assertUuidString(input.artifactId, 'artifactId') : null;
  const targetTaskId = taskId(input.taskId);
  const targetStepId =
    input.stepId !== undefined && input.stepId !== null ? stepId(input.stepId) : null;
  const targetRunId =
    input.runId !== undefined && input.runId !== null ? runId(input.runId) : null;
  const targetLeaseId =
    input.leaseId !== undefined && input.leaseId !== null ? leaseId(input.leaseId) : null;
  const fencingEpoch =
    input.fencingEpoch !== undefined
      ? assertPositiveSafeInt(input.fencingEpoch, 'fencingEpoch')
      : undefined;

  if ((targetLeaseId !== null) !== (fencingEpoch !== undefined)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'leaseId and fencingEpoch must either both be provided or both be omitted',
    );
  }

  const logicalId = assertNonEmptyText(input.logicalId, 'logicalId');
  const contentHash = assertSha256Hex(input.contentHash, 'contentHash');
  const storageRef = assertSafeStorageRef(input.storageRef);
  const byteLength = parseNonNegativeBigIntInput(input.byteLength, 'byteLength');
  const mediaType =
    input.mediaType !== undefined
      ? assertNonEmptyText(input.mediaType, 'mediaType')
      : 'application/octet-stream';

  const command = targetLeaseId !== null ? 'SubmitStepOutcome' : 'PublishCapability';

  return await bus.execute<ArtifactVersionView>({
    command,
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_artifact',
      artifactId: requestedArtifactId,
      taskId: targetTaskId,
      stepId: targetStepId,
      runId: targetRunId,
      leaseId: targetLeaseId,
      fencingEpoch: fencingEpoch ?? null,
      logicalId,
      contentHash,
      storageRef,
      byteLength: byteLength.toString(),
      mediaType,
    },
    resolveAuthContext: async (tx) => {
      if (targetLeaseId !== null) {
        return await resolveLeaseAuthOverrides(tx, targetLeaseId, fencingEpoch, [
          { table: 'opc.task', id: targetTaskId },
          { table: 'opc.step', id: targetStepId },
          { table: 'opc.run', id: targetRunId },
        ]);
      }
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds: await collectNestedCompanyIds(tx.client, [
            { table: 'opc.task', id: targetTaskId },
            { table: 'opc.step', id: targetStepId },
            { table: 'opc.run', id: targetRunId },
          ]),
        },
      };
    },
    handler: async (tx) => {
      if (targetLeaseId !== null) {
        const leaseInfo = await lockAndVerifyLeaseInOrder(tx, targetLeaseId, fencingEpoch);
        if (leaseInfo.taskId !== targetTaskId) {
          throw new OpcError('VALIDATION_ERROR', 'Lease does not belong to target task', {
            taskId: targetTaskId,
            leaseTaskId: leaseInfo.taskId,
          });
        }
        if (targetStepId !== null && leaseInfo.stepId !== targetStepId) {
          throw new OpcError('VALIDATION_ERROR', 'Lease does not belong to target step', {
            stepId: targetStepId,
            leaseStepId: leaseInfo.stepId,
          });
        }
        if (targetRunId !== null && leaseInfo.runId !== targetRunId) {
          throw new OpcError('VALIDATION_ERROR', 'Lease does not belong to target run', {
            runId: targetRunId,
            leaseRunId: leaseInfo.runId,
          });
        }
      } else {
        const taskRow = (
          await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2 FOR UPDATE',
            [tx.companyId, targetTaskId],
          )
        ).rows[0];
        if (taskRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
        }
        if (targetStepId !== null) {
          const stepRow = (
            await tx.client.query<{ readonly task_id: string }>(
              'SELECT task_id FROM opc.step WHERE company_id = $1 AND id = $2 FOR SHARE',
              [tx.companyId, targetStepId],
            )
          ).rows[0];
          if (stepRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Step not found or access denied');
          }
          if (stepRow.task_id !== targetTaskId) {
            throw new OpcError('VALIDATION_ERROR', 'Step does not belong to target task');
          }
        }
      }

      const finalArtifactId = requestedArtifactId ?? randomUUID();
      if (requestedArtifactId !== null) {
        const dupRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.artifact_version WHERE id = $1',
          [finalArtifactId],
        );
        if (dupRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Artifact ID already exists', {
            artifactId: finalArtifactId,
          });
        }
      }

      const maxVerRes = await tx.client.query<{ readonly max_ver: string | number }>(
        `SELECT COALESCE(MAX(version), 0) AS max_ver
         FROM opc.artifact_version
         WHERE company_id = $1 AND task_id = $2 AND logical_id = $3`,
        [tx.companyId, targetTaskId, logicalId],
      );
      const nextVersion =
        parseSafeIntColumn(maxVerRes.rows[0]?.max_ver ?? 0, 'artifact_version.version') + 1;

      const insertedRes = await tx.client.query<RawArtifactVersionRow>(
        `INSERT INTO opc.artifact_version (
           company_id, id, task_id, step_id, producer_principal_id,
           logical_id, version, content_hash, storage_ref, byte_length, media_type
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING ${ARTIFACT_VERSION_COLUMNS}`,
        [
          tx.companyId,
          finalArtifactId,
          targetTaskId,
          targetStepId,
          tx.actor.principalId,
          logicalId,
          nextVersion,
          contentHash,
          storageRef,
          byteLength.toString(),
          mediaType,
        ],
      );
      const view = mapArtifactVersionRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'artifact_version',
        targetId: view.artifactId,
        auditSummary: `Registered artifact ${logicalId} v${nextVersion} (${contentHash.slice(0, 12)})`,
        events: [
          {
            eventType: 'artifact.registered',
            aggregateType: 'artifact_version',
            aggregateId: view.artifactId,
            correlationKey: targetTaskId,
            payload: {
              artifactId: view.artifactId,
              taskId: view.taskId,
              stepId: view.stepId,
              producerPrincipalId: view.producerPrincipalId,
              logicalId: view.logicalId,
              version: view.version,
              contentHash: view.contentHash,
              storageRef: view.storageRef,
              byteLength: view.byteLength,
              mediaType: view.mediaType,
            },
          },
        ],
      };
    },
  });
}

export interface StepExternalAttemptRef {
  readonly dispatchAttemptId: string;
  readonly actionIntentId: ActionId;
  readonly stepId: StepId;
  readonly status: DispatchAttemptStatus;
}

export interface RevokeStepApprovalsTxInput {
  readonly stepIds: readonly StepId[];
  readonly revokerPrincipalId: PrincipalId;
  readonly reason: string;
}

export interface RevokeStepApprovalsTxResult {
  readonly invalidatedApprovalIds: readonly ApprovalId[];
  readonly cancelledActionIntentIds: readonly ActionId[];
  readonly notSentAttemptIds: readonly string[];
  readonly unresolvedExternalAttempts: readonly StepExternalAttemptRef[];
  readonly confirmedExternalAttempts: readonly StepExternalAttemptRef[];
  readonly events: readonly CommandOutboxEventInput[];
}

const UNRESOLVED_ATTEMPT_STATUSES = new Set<DispatchAttemptStatus>([
  'HANDOFF_MARKED',
  'ACKNOWLEDGED',
  'UNKNOWN',
]);

/**
 * Revokes all `PENDING`/`ACTIVE` approvals, cancels unsent `action_intent`s,
 * and marks pre-handoff `AUTHORIZED` `dispatch_attempt` rows `NOT_SENT` for a set of steps
 * inside an active `company_guard` + `task` + `step`-locked transaction (F-002, F-003, F-004).
 * Never mutates `HANDOFF_MARKED`, `ACKNOWLEDGED`, `UNKNOWN`, or `EFFECT_CONFIRMED` attempts.
 */
export async function revokeStepApprovalsInTx(
  tx: LockedCommandTx,
  input: RevokeStepApprovalsTxInput,
): Promise<RevokeStepApprovalsTxResult> {
  const uniqueStepIds = [...new Set(input.stepIds.map((s) => stepId(s)))];
  if (uniqueStepIds.length === 0) {
    return {
      invalidatedApprovalIds: [],
      cancelledActionIntentIds: [],
      notSentAttemptIds: [],
      unresolvedExternalAttempts: [],
      confirmedExternalAttempts: [],
      events: [],
    };
  }

  const revokerPrincipalId = principalId(input.revokerPrincipalId);
  const reason = assertNonEmptyText(input.reason, 'reason');

  // Lock order after task -> step: approval -> action_intent -> dispatch_attempt.
  const approvalRows = (
    await tx.client.query<{
      readonly id: string;
      readonly action_intent_id: string;
      readonly status: ApprovalStatus;
    }>(
      `SELECT a.id, a.action_intent_id, a.status
       FROM opc.approval a
       JOIN opc.action_intent ai
         ON ai.company_id = a.company_id
        AND ai.id = a.action_intent_id
       WHERE a.company_id = $1
         AND ai.step_id = ANY($2::uuid[])
         AND a.status IN ('PENDING', 'ACTIVE')
       ORDER BY a.id ASC
       FOR UPDATE OF a`,
      [tx.companyId, uniqueStepIds],
    )
  ).rows;

  const intentRows = (
    await tx.client.query<{
      readonly id: string;
      readonly step_id: string;
      readonly status: ActionIntentStatus;
    }>(
      `SELECT id, step_id, status
       FROM opc.action_intent
       WHERE company_id = $1 AND step_id = ANY($2::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [tx.companyId, uniqueStepIds],
    )
  ).rows;

  const intentIds = intentRows.map((r) => r.id);
  const attemptRows =
    intentIds.length > 0
      ? (
          await tx.client.query<{
            readonly id: string;
            readonly action_intent_id: string;
            readonly step_id: string;
            readonly status: DispatchAttemptStatus;
          }>(
            `SELECT id, action_intent_id, step_id, status
             FROM opc.dispatch_attempt
             WHERE company_id = $1 AND action_intent_id = ANY($2::uuid[])
             ORDER BY id ASC
             FOR UPDATE`,
            [tx.companyId, intentIds],
          )
        ).rows
      : [];

  const events: CommandOutboxEventInput[] = [];
  const invalidatedApprovalIds: ApprovalId[] = [];
  if (approvalRows.length > 0) {
    const approvalIds = approvalRows.map((r) => r.id);
    await tx.client.query(
      `UPDATE opc.approval
       SET status = 'REVOKED',
           revoked_by_principal_id = $3,
           revoked_reason = $4,
           revoked_at = clock_timestamp(),
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1
         AND id = ANY($2::uuid[])
         AND status IN ('PENDING', 'ACTIVE')`,
      [tx.companyId, approvalIds, revokerPrincipalId, reason],
    );
    for (const row of approvalRows) {
      const appId = approvalId(row.id);
      invalidatedApprovalIds.push(appId);
      events.push({
        eventType: 'action.approval_revoked',
        aggregateType: 'action_intent',
        aggregateId: row.action_intent_id,
        correlationKey: row.action_intent_id,
        payload: {
          approvalId: appId,
          actionIntentId: row.action_intent_id,
          previousStatus: row.status,
          revokedByPrincipalId: revokerPrincipalId,
          revokedReason: reason,
        },
      });
    }
  }

  const notSentAttemptIds: string[] = [];
  const unresolvedExternalAttempts: StepExternalAttemptRef[] = [];
  const confirmedExternalAttempts: StepExternalAttemptRef[] = [];
  const blockedIntentIds = new Set<string>();

  for (const att of attemptRows) {
    if (att.status === 'AUTHORIZED') {
      assertDispatchAttemptTransition(att.status, 'NOT_SENT');
      await tx.client.query(
        `UPDATE opc.dispatch_attempt
         SET status = 'NOT_SENT',
             outcome_at = COALESCE(outcome_at, clock_timestamp()),
             error_detail = COALESCE(error_detail, $3),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND status = 'AUTHORIZED'`,
        [tx.companyId, att.id, reason],
      );
      notSentAttemptIds.push(att.id);
      events.push({
        eventType: 'action.outcome_recorded',
        aggregateType: 'action_intent',
        aggregateId: att.action_intent_id,
        correlationKey: att.action_intent_id,
        payload: {
          dispatchAttemptId: att.id,
          actionIntentId: att.action_intent_id,
          attemptStatus: 'NOT_SENT',
          reason,
        },
      });
    } else if (UNRESOLVED_ATTEMPT_STATUSES.has(att.status)) {
      blockedIntentIds.add(att.action_intent_id);
      unresolvedExternalAttempts.push({
        dispatchAttemptId: att.id,
        actionIntentId: actionId(att.action_intent_id),
        stepId: stepId(att.step_id),
        status: att.status,
      });
    } else if (att.status === 'EFFECT_CONFIRMED') {
      blockedIntentIds.add(att.action_intent_id);
      confirmedExternalAttempts.push({
        dispatchAttemptId: att.id,
        actionIntentId: actionId(att.action_intent_id),
        stepId: stepId(att.step_id),
        status: att.status,
      });
    }
  }

  const cancelledActionIntentIds: ActionId[] = [];
  for (const intent of intentRows) {
    if (blockedIntentIds.has(intent.id)) {
      continue;
    }
    if (
      intent.status === 'PREPARED' ||
      intent.status === 'AUTHORIZED' ||
      intent.status === 'DISPATCH_INTENT' ||
      intent.status === 'RETRY_READY' ||
      intent.status === 'PROPOSED'
    ) {
      assertActionTransition(intent.status, 'CANCELLED');
      await tx.client.query(
        `UPDATE opc.action_intent
         SET status = 'CANCELLED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, intent.id],
      );
      const validAid = actionId(intent.id);
      cancelledActionIntentIds.push(validAid);
      events.push({
        eventType: 'action.cancelled',
        aggregateType: 'action_intent',
        aggregateId: validAid,
        correlationKey: validAid,
        payload: {
          actionIntentId: validAid,
          stepId: intent.step_id,
          previousStatus: intent.status,
          reason,
        },
      });
    }
  }

  return {
    invalidatedApprovalIds,
    cancelledActionIntentIds,
    notSentAttemptIds,
    unresolvedExternalAttempts,
    confirmedExternalAttempts,
    events,
  };
}
