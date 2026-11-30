import { createHash, randomUUID } from 'node:crypto';
import {
  CONSUMER_SUBSCRIPTION_STATUSES,
  HANDOFF_STATUSES,
  MAILBOX_RECEIPT_STATUSES,
  TASK_PROTOCOL_MESSAGE_TYPES,
  assertConsumerSubscriptionTransition,
  assertHandoffTransition,
  assertMailboxReceiptTransition,
  assertRunTransition,
  assertStepTransition,
  hasActiveGrant,
  type ConsumerSubscriptionStatus,
  type HandoffStatus,
  type MailboxReceiptStatus,
  type RunStatus,
  type StepStatus,
  type TaskProtocolMessageType,
  type TaskStatus,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertPositiveSafeInt,
  assertUuidString,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  handoffId,
  leaseId,
  messageId,
  orgId,
  principalId,
  runId,
  stepId,
  subscriptionId,
  taskId,
  type CompanyId,
  type HandoffId,
  type LeaseId,
  type MessageId,
  type OrgId,
  type PrincipalId,
  type RunId,
  type StepId,
  type SubscriptionId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const DEFAULT_MESSAGE_TTL_MS = 3_600_000;
const DEFAULT_HANDOFF_TTL_MS = 3_600_000;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const EXPIRED_RESULT_REF = 'expired:deadline_passed';

export const MAILBOX_PROCESS_DECISIONS = ['PROCESSED', 'REJECTED'] as const;
export type MailboxProcessDecision = (typeof MAILBOX_PROCESS_DECISIONS)[number];

const TERMINAL_OR_CANCELLING_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'CANCELLING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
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

export type {
  ConsumerSubscriptionStatus,
  HandoffStatus,
  MailboxReceiptStatus,
  TaskProtocolMessageType,
};

export interface SendAgentMessageInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly messageId?: MessageId;
  readonly recipientId: PrincipalId;
  readonly taskId?: TaskId | null;
  readonly messageType: TaskProtocolMessageType;
  readonly correlationId?: string | null;
  readonly causationId?: MessageId | null;
  readonly routeRef?: string | null;
  readonly routeVersion?: number;
  readonly scopeRef?: string | null;
  readonly payloadRef?: string | null;
  readonly payload?: Record<string, unknown>;
  readonly ttlMs?: number;
  readonly expiresAtIso?: string;
}

export interface MailboxMessageView {
  readonly messageId: MessageId;
  readonly receiptId: string;
  readonly companyId: CompanyId;
  readonly senderId: PrincipalId;
  readonly recipientId: PrincipalId;
  readonly taskId: TaskId | null;
  readonly messageType: TaskProtocolMessageType;
  readonly idempotencyKey: string;
  readonly correlationId: string | null;
  readonly causationId: MessageId | null;
  readonly routeRef: string | null;
  readonly routeVersion: number;
  readonly scopeRef: string | null;
  readonly payloadRef: string | null;
  readonly payload: Record<string, unknown>;
  readonly payloadHash: string;
  readonly requestHash: string;
  readonly state: MailboxReceiptStatus;
  readonly resultRef: string | null;
  readonly downstreamCommandId: string | null;
  readonly version: number;
  readonly isExpired: boolean;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly acknowledgedAtIso: string | null;
  readonly completedAtIso: string | null;
  readonly updatedAtIso: string;
}

export interface ListMailboxMessagesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly recipientId?: PrincipalId;
  readonly taskId?: TaskId;
  readonly state?: MailboxReceiptStatus;
  readonly messageType?: TaskProtocolMessageType;
  /** Defaults to `false` (or `true` when `state === 'EXPIRED'`), excluding `EXPIRED` receipts and rows past DB `clock_timestamp()`. */
  readonly includeExpired?: boolean;
}

export interface AcknowledgeMailboxMessageInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly receiptId?: string;
  readonly messageId?: MessageId;
  readonly expectedVersion?: number;
}

export interface ProcessMailboxMessageInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly receiptId?: string;
  readonly messageId?: MessageId;
  readonly decision: MailboxProcessDecision;
  readonly resultRef: string;
  readonly downstreamCommandId?: string | null;
  readonly expectedVersion?: number;
}

export interface ExpireDueMailboxMessagesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId?: TaskId;
}

export interface ExpireDueMailboxMessagesResult {
  readonly companyId: CompanyId;
  readonly expiredCount: number;
  readonly expiredReceiptIds: readonly string[];
  readonly expiredMessageIds: readonly MessageId[];
  readonly expired: readonly MailboxMessageView[];
}

export interface PrepareHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly handoffId?: HandoffId;
  readonly taskId: TaskId;
  readonly newOwnerId: PrincipalId;
  readonly planRef?: string | null;
  readonly packageRef: string;
  readonly packagePayload?: Record<string, unknown>;
  readonly packageHash?: string;
  readonly ttlMs?: number;
  readonly expiresAtIso?: string;
  readonly forcedTakeover?: boolean;
  readonly takeoverReason?: string;
}

export interface AcceptHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly handoffId: HandoffId;
  readonly acceptanceRef: string;
  readonly expectedVersion?: number;
}

export interface CommitHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly handoffId: HandoffId;
  readonly expectedVersion?: number;
}

export interface RejectHandoffInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly handoffId: HandoffId;
  readonly reason?: string;
  readonly expectedVersion?: number;
}

export interface ExpireDueHandoffsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly taskId?: TaskId;
}

export interface ListHandoffsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly state?: HandoffStatus;
}

export interface HandoffRecordView {
  readonly handoffId: HandoffId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly oldOwnerId: PrincipalId;
  readonly newOwnerId: PrincipalId;
  readonly taskVersion: number;
  readonly planRef: string | null;
  readonly packageRef: string;
  readonly packageHash: string;
  readonly acceptanceRef: string | null;
  readonly state: HandoffStatus;
  readonly version: number;
  readonly isExpired: boolean;
  readonly createdAtIso: string;
  readonly expiresAtIso: string;
  readonly updatedAtIso: string;
}

export interface CommitHandoffResult extends HandoffRecordView {
  readonly newTaskVersion: number;
  readonly ownerPrincipalId: PrincipalId;
  readonly revokedLeaseIds: readonly LeaseId[];
  readonly fencedStepIds: readonly StepId[];
  readonly lostRunIds: readonly RunId[];
}

export interface ExpireDueHandoffsResult {
  readonly companyId: CompanyId;
  readonly expiredCount: number;
  readonly expiredHandoffIds: readonly HandoffId[];
  readonly expired: readonly HandoffRecordView[];
}

export interface SubscribeConsumerInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly subscriptionId?: SubscriptionId;
  readonly producerTaskId: TaskId;
  readonly consumerTaskId: TaskId;
  readonly consumerOrgId?: OrgId | null;
  readonly consumerPrincipalId?: PrincipalId;
}

export interface DetachConsumerInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly subscriptionId?: SubscriptionId;
  readonly producerTaskId?: TaskId;
  readonly consumerTaskId?: TaskId;
  readonly expectedVersion?: number;
}

export interface SatisfyConsumerInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly subscriptionId?: SubscriptionId;
  readonly producerTaskId?: TaskId;
  readonly consumerTaskId?: TaskId;
  readonly expectedVersion?: number;
}

export interface ListConsumerSubscriptionsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly producerTaskId?: TaskId;
  readonly consumerTaskId?: TaskId;
  readonly state?: ConsumerSubscriptionStatus;
}

export interface ConsumerSubscriptionView {
  readonly subscriptionId: SubscriptionId;
  readonly companyId: CompanyId;
  readonly producerTaskId: TaskId;
  readonly consumerTaskId: TaskId;
  readonly consumerOrgId: OrgId | null;
  readonly consumerPrincipalId: PrincipalId;
  readonly state: ConsumerSubscriptionStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ConsumerMutationResult extends ConsumerSubscriptionView {
  readonly remainingActiveConsumers: number;
  readonly producerCanCancel: boolean;
}

interface RawMailboxJoinedRow {
  readonly company_id: string;
  readonly message_id: string;
  readonly receipt_id: string;
  readonly sender_id: string;
  readonly recipient_id: string;
  readonly task_id: string | null;
  readonly message_type: TaskProtocolMessageType;
  readonly idempotency_key: string;
  readonly correlation_id: string | null;
  readonly causation_id: string | null;
  readonly route_ref: string | null;
  readonly route_version: number;
  readonly scope_ref: string | null;
  readonly payload_ref: string | null;
  readonly payload_json: unknown;
  readonly payload_hash: string;
  readonly request_hash: string;
  readonly state: MailboxReceiptStatus;
  readonly result_ref: string | null;
  readonly downstream_command_id: string | null;
  readonly version: string | number;
  readonly is_expired: boolean;
  readonly created_at: Date | string;
  readonly expires_at: Date | string;
  readonly acknowledged_at: Date | string | null;
  readonly completed_at: Date | string | null;
  readonly updated_at: Date | string;
}

interface RawHandoffRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly old_owner_id: string;
  readonly new_owner_id: string;
  readonly task_version: string | number;
  readonly plan_ref: string | null;
  readonly package_ref: string;
  readonly package_hash: string;
  readonly acceptance_ref: string | null;
  readonly state: HandoffStatus;
  readonly version: string | number;
  readonly is_expired: boolean;
  readonly created_at: Date | string;
  readonly expires_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawConsumerSubscriptionRow {
  readonly company_id: string;
  readonly id: string;
  readonly producer_task_id: string;
  readonly consumer_task_id: string;
  readonly consumer_org_id: string | null;
  readonly consumer_principal_id: string;
  readonly state: ConsumerSubscriptionStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawPrincipalStatusRow {
  readonly id: string;
  readonly kind: 'human' | 'agent' | 'service';
  readonly active: boolean;
  readonly agent_lifecycle: string | null;
}

interface RawTaskOwnerRow {
  readonly id: string;
  readonly status: TaskStatus;
  readonly version: string | number;
  readonly owner_principal_id: string | null;
  readonly created_by_principal_id: string;
}

type TenantLookupTable =
  | 'opc.principal'
  | 'opc.task'
  | 'opc.organization'
  | 'opc.agent_message'
  | 'opc.mailbox_receipt'
  | 'opc.handoff_record'
  | 'opc.consumer_subscription';

interface TenantLookupSpec {
  readonly table: TenantLookupTable;
  readonly id: string | null | undefined;
}

const MAILBOX_JOINED_SELECT = `
  SELECT
    r.company_id,
    m.id AS message_id,
    r.id AS receipt_id,
    m.sender_id,
    r.recipient_id,
    m.task_id,
    m.message_type,
    m.idempotency_key,
    m.correlation_id,
    m.causation_id,
    m.route_ref,
    m.route_version,
    m.scope_ref,
    m.payload_ref,
    m.payload_json,
    m.payload_hash,
    m.request_hash,
    r.state,
    r.result_ref,
    r.downstream_command_id,
    r.version,
    (r.state = 'EXPIRED' OR m.expires_at <= clock_timestamp()) AS is_expired,
    m.created_at,
    m.expires_at,
    r.acknowledged_at,
    r.completed_at,
    r.updated_at
  FROM opc.mailbox_receipt r
  JOIN opc.agent_message m
    ON m.company_id = r.company_id
   AND m.id = r.message_id
`;

const HANDOFF_SELECT_COLUMNS = `
  company_id, id, task_id, old_owner_id, new_owner_id, task_version,
  plan_ref, package_ref, package_hash, acceptance_ref, state, version,
  (state = 'EXPIRED' OR expires_at <= clock_timestamp()) AS is_expired,
  created_at, expires_at, updated_at
`;

const CONSUMER_SUBSCRIPTION_COLUMNS = `
  company_id, id, producer_task_id, consumer_task_id,
  consumer_org_id, consumer_principal_id, state, version,
  created_at, updated_at
`;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizeOptionalText(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertNonEmptyText(value, field);
}

function assertSha256Hex(value: string, field: string): string {
  const trimmed = assertNonEmptyText(value, field).toLowerCase();
  if (!SHA256_HEX_REGEX.test(trimmed)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character lowercase hex SHA-256 digest`, {
      field,
    });
  }
  return trimmed;
}

function parseIsoTimestampField(value: string, field: string): string {
  const trimmed = assertNonEmptyText(value, field);
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid ISO-8601 timestamp`, {
      field,
      value,
    });
  }
  return new Date(ms).toISOString();
}

function resolveExpirySpec(
  ttlMs: number | undefined,
  expiresAtIso: string | undefined,
  defaultTtlMs: number,
): { readonly ttlMs: number | null; readonly expiresAtIso: string | null } {
  if (ttlMs !== undefined && expiresAtIso !== undefined) {
    throw new OpcError('VALIDATION_ERROR', 'Specify at most one of ttlMs or expiresAtIso');
  }
  if (expiresAtIso !== undefined) {
    return {
      ttlMs: null,
      expiresAtIso: parseIsoTimestampField(expiresAtIso, 'expiresAtIso'),
    };
  }
  const effectiveTtlMs =
    ttlMs !== undefined ? assertPositiveSafeInt(ttlMs, 'ttlMs') : defaultTtlMs;
  return {
    ttlMs: effectiveTtlMs,
    expiresAtIso: null,
  };
}

async function assertExpiresAtInDbFuture(
  client: PoolClient,
  expiresAtIso: string,
): Promise<void> {
  const res = await client.query<{ readonly is_future: boolean }>(
    'SELECT ($1::timestamptz > clock_timestamp()) AS is_future',
    [expiresAtIso],
  );
  if (res.rows[0]?.is_future !== true) {
    throw new OpcError('VALIDATION_ERROR', 'expiresAtIso must be strictly in the future');
  }
}

function mapMailboxJoinedRow(row: RawMailboxJoinedRow): MailboxMessageView {
  return {
    messageId: messageId(row.message_id),
    receiptId: row.receipt_id,
    companyId: companyId(row.company_id),
    senderId: principalId(row.sender_id),
    recipientId: principalId(row.recipient_id),
    taskId: row.task_id !== null ? taskId(row.task_id) : null,
    messageType: row.message_type,
    idempotencyKey: row.idempotency_key,
    correlationId: row.correlation_id,
    causationId: row.causation_id !== null ? messageId(row.causation_id) : null,
    routeRef: row.route_ref,
    routeVersion: row.route_version,
    scopeRef: row.scope_ref,
    payloadRef: row.payload_ref,
    payload: isPlainRecord(row.payload_json) ? row.payload_json : {},
    payloadHash: row.payload_hash,
    requestHash: row.request_hash,
    state: row.state,
    resultRef: row.result_ref,
    downstreamCommandId: row.downstream_command_id,
    version: parseSafeIntColumn(row.version, 'mailbox_receipt.version'),
    isExpired: row.is_expired,
    createdAtIso: parseTimestampColumn(row.created_at, 'agent_message.created_at').iso,
    expiresAtIso: parseTimestampColumn(row.expires_at, 'agent_message.expires_at').iso,
    acknowledgedAtIso:
      row.acknowledged_at !== null
        ? parseTimestampColumn(row.acknowledged_at, 'mailbox_receipt.acknowledged_at').iso
        : null,
    completedAtIso:
      row.completed_at !== null
        ? parseTimestampColumn(row.completed_at, 'mailbox_receipt.completed_at').iso
        : null,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'mailbox_receipt.updated_at').iso,
  };
}

function mapHandoffRow(row: RawHandoffRow): HandoffRecordView {
  return {
    handoffId: handoffId(row.id),
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    oldOwnerId: principalId(row.old_owner_id),
    newOwnerId: principalId(row.new_owner_id),
    taskVersion: parseSafeIntColumn(row.task_version, 'handoff_record.task_version'),
    planRef: row.plan_ref,
    packageRef: row.package_ref,
    packageHash: row.package_hash,
    acceptanceRef: row.acceptance_ref,
    state: row.state,
    version: parseSafeIntColumn(row.version, 'handoff_record.version'),
    isExpired: row.is_expired,
    createdAtIso: parseTimestampColumn(row.created_at, 'handoff_record.created_at').iso,
    expiresAtIso: parseTimestampColumn(row.expires_at, 'handoff_record.expires_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'handoff_record.updated_at').iso,
  };
}

function mapConsumerSubscriptionRow(row: RawConsumerSubscriptionRow): ConsumerSubscriptionView {
  return {
    subscriptionId: subscriptionId(row.id),
    companyId: companyId(row.company_id),
    producerTaskId: taskId(row.producer_task_id),
    consumerTaskId: taskId(row.consumer_task_id),
    consumerOrgId: row.consumer_org_id !== null ? orgId(row.consumer_org_id) : null,
    consumerPrincipalId: principalId(row.consumer_principal_id),
    state: row.state,
    version: parseSafeIntColumn(row.version, 'consumer_subscription.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'consumer_subscription.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'consumer_subscription.updated_at').iso,
  };
}

async function collectNestedCompanyAuthContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly TenantLookupSpec[],
  receiptOwnerPrincipalId?: PrincipalId,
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
  if (nestedCompanyIds.length === 0 && receiptOwnerPrincipalId === undefined) {
    return {};
  }
  return {
    resource: {
      companyId: targetCompanyId,
      ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
      ...(receiptOwnerPrincipalId !== undefined ? { receiptOwnerPrincipalId } : {}),
    },
  };
}

async function loadPrincipalStatusRow(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalId: PrincipalId,
  label: string,
): Promise<RawPrincipalStatusRow> {
  const res = await client.query<RawPrincipalStatusRow>(
    `SELECT id, kind, active, agent_lifecycle
     FROM opc.principal
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, targetPrincipalId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${label} not found or access denied`);
  }
  return row;
}

function assertActivePrincipalRow(row: RawPrincipalStatusRow, label: string): void {
  const isAgentActive = row.kind !== 'agent' || row.agent_lifecycle === 'ACTIVE';
  if (!row.active || !isAgentActive) {
    throw new OpcError('INVALID_STATE_TRANSITION', `${label} is not active`, {
      principalId: row.id,
      active: row.active,
      agentLifecycle: row.agent_lifecycle,
    });
  }
}

function hasFounderAuthority(tx: LockedCommandTx): boolean {
  return tx.actor.kind === 'human' && hasActiveGrant(tx.actor.grants, 'company.stop', tx.nowMs);
}

async function lockTaskOwnerRow(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetTaskId: TaskId,
): Promise<RawTaskOwnerRow> {
  const res = await client.query<RawTaskOwnerRow>(
    `SELECT id, status, version, owner_principal_id, created_by_principal_id
     FROM opc.task
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, targetTaskId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
  }
  return row;
}

function normalizeMailboxLookupIds(
  rawReceiptId: string | undefined,
  rawMessageId: MessageId | undefined,
): { readonly receiptId: string | null; readonly messageId: MessageId | null } {
  const validReceiptId =
    rawReceiptId !== undefined ? assertUuidString(rawReceiptId, 'receiptId') : null;
  const validMessageId = rawMessageId !== undefined ? messageId(rawMessageId) : null;
  if (validReceiptId === null && validMessageId === null) {
    throw new OpcError('VALIDATION_ERROR', 'Specify at least one of receiptId or messageId');
  }
  return { receiptId: validReceiptId, messageId: validMessageId };
}

async function lockRecipientMailboxRow(
  tx: LockedCommandTx,
  targetReceiptId: string | null,
  targetMessageId: MessageId | null,
): Promise<RawMailboxJoinedRow> {
  const res =
    targetReceiptId !== null
      ? await tx.client.query<RawMailboxJoinedRow>(
          `${MAILBOX_JOINED_SELECT}
           WHERE r.company_id = $1 AND r.id = $2
           FOR UPDATE OF r`,
          [tx.companyId, targetReceiptId],
        )
      : await tx.client.query<RawMailboxJoinedRow>(
          `${MAILBOX_JOINED_SELECT}
           WHERE r.company_id = $1 AND r.message_id = $2
           FOR UPDATE OF r`,
          [tx.companyId, targetMessageId],
        );

  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Mailbox message not found or access denied');
  }
  if (targetMessageId !== null && row.message_id !== targetMessageId) {
    throw new OpcError('VALIDATION_ERROR', 'receiptId does not match specified messageId', {
      receiptId: targetReceiptId,
      messageId: targetMessageId,
    });
  }
  if (row.recipient_id !== tx.actor.principalId) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Mailbox message not found or access denied');
  }
  return row;
}

function assertCasVersionIfProvided(
  expectedVersion: number | undefined,
  actualVersion: number,
  entityLabel: string,
): void {
  if (expectedVersion !== undefined && actualVersion !== expectedVersion) {
    throw new OpcError('CONFLICT_CAS', `${entityLabel} version CAS mismatch`, {
      expectedVersion,
      actualVersion,
    });
  }
}

/**
 * Sends a persistent, RFC 8785 hashed protocol message (`RouteOrgRequest`) creating an immutable
 * `opc.agent_message`, a `PENDING` `opc.mailbox_receipt`, and a `mailbox.message.sent` outbox event.
 */
export async function sendAgentMessage(
  bus: CommandBus,
  input: SendAgentMessageInput,
): Promise<CommandExecutionResult<MailboxMessageView>> {
  const requestedMessageId =
    input.messageId !== undefined ? messageId(input.messageId) : null;
  const recipientPrincipalId = principalId(input.recipientId);
  const targetTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  if (!TASK_PROTOCOL_MESSAGE_TYPES.includes(input.messageType)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid messageType: ${String(input.messageType)}`);
  }
  const correlationId = normalizeOptionalText(input.correlationId, 'correlationId');
  const causationMessageId =
    input.causationId !== undefined && input.causationId !== null
      ? messageId(input.causationId)
      : null;
  if (requestedMessageId !== null && causationMessageId === requestedMessageId) {
    throw new OpcError('VALIDATION_ERROR', 'causationId cannot equal messageId');
  }
  const routeRef = normalizeOptionalText(input.routeRef, 'routeRef');
  const routeVersion =
    input.routeVersion !== undefined
      ? assertNonNegativePgInt32(input.routeVersion, 'routeVersion')
      : 0;
  const scopeRef = normalizeOptionalText(input.scopeRef, 'scopeRef');
  const payloadRef = normalizeOptionalText(input.payloadRef, 'payloadRef');
  const payloadObj = input.payload ?? {};
  const payloadJson = serializeJsonObject(payloadObj, 'payload');
  const payloadHash = sha256Hex(payloadJson);
  const expirySpec = resolveExpirySpec(
    input.ttlMs,
    input.expiresAtIso,
    DEFAULT_MESSAGE_TTL_MS,
  );
  const normalizedIdempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');

  const requestHash = sha256Hex(
    canonicalizeJson({
      action: 'send_agent_message',
      companyId: companyId(input.companyId),
      senderId: principalId(input.actorPrincipalId),
      recipientId: recipientPrincipalId,
      taskId: targetTaskId,
      messageType: input.messageType,
      idempotencyKey: normalizedIdempotencyKey,
      correlationId,
      causationId: causationMessageId,
      routeRef,
      routeVersion,
      scopeRef,
      payloadRef,
      payloadHash,
      ttlMs: expirySpec.ttlMs,
      expiresAtIso: expirySpec.expiresAtIso,
    }),
  );

  return await bus.execute<MailboxMessageView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: normalizedIdempotencyKey,
    payload: {
      action: 'send_agent_message',
      messageId: requestedMessageId,
      recipientId: recipientPrincipalId,
      taskId: targetTaskId,
      messageType: input.messageType,
      correlationId,
      causationId: causationMessageId,
      routeRef,
      routeVersion,
      scopeRef,
      payloadRef,
      payloadHash,
      ttlMs: expirySpec.ttlMs,
      expiresAtIso: expirySpec.expiresAtIso,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: recipientPrincipalId },
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.agent_message', id: causationMessageId },
      ]),
    handler: async (tx) => {
      // Guard against duplicate (company_id, sender_id, idempotency_key) even outside CommandBus receipts.
      const existingMsgRes = await tx.client.query<{
        readonly id: string;
        readonly request_hash: string;
      }>(
        `SELECT id, request_hash
         FROM opc.agent_message
         WHERE company_id = $1 AND sender_id = $2 AND idempotency_key = $3`,
        [tx.companyId, tx.actor.principalId, normalizedIdempotencyKey],
      );
      const existingMsg = existingMsgRes.rows[0];
      if (existingMsg !== undefined) {
        if (existingMsg.request_hash !== requestHash) {
          throw new OpcError(
            'IDEMPOTENCY_CONFLICT',
            `Idempotency key "${normalizedIdempotencyKey}" already used by sender with a different message payload`,
          );
        }
        const joinedExisting = (
          await tx.client.query<RawMailboxJoinedRow>(
            `${MAILBOX_JOINED_SELECT} WHERE r.company_id = $1 AND r.message_id = $2`,
            [tx.companyId, existingMsg.id],
          )
        ).rows[0]!;
        const existingView = mapMailboxJoinedRow(joinedExisting);
        return {
          result: existingView,
          targetType: 'agent_message',
          targetId: existingView.messageId,
          auditSummary: `Replayed existing agent message ${existingView.messageId}`,
        };
      }

      const assignedMessageId = requestedMessageId ?? messageId(randomUUID());
      if (requestedMessageId !== null) {
        const dupId = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.agent_message WHERE id = $1',
          [assignedMessageId],
        );
        if (dupId.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Message ID already exists', {
            messageId: assignedMessageId,
          });
        }
      }

      const recipientRow = await loadPrincipalStatusRow(
        tx.client,
        tx.companyId,
        recipientPrincipalId,
        'Recipient principal',
      );
      assertActivePrincipalRow(recipientRow, 'Recipient principal');

      if (targetTaskId !== null) {
        const taskExists = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetTaskId],
        );
        if (taskExists.rows[0] === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
        }
      }

      if (causationMessageId !== null) {
        const causationExists = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.agent_message WHERE company_id = $1 AND id = $2',
          [tx.companyId, causationMessageId],
        );
        if (causationExists.rows[0] === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Causation message not found or access denied');
        }
      }

      if (expirySpec.expiresAtIso !== null) {
        await assertExpiresAtInDbFuture(tx.client, expirySpec.expiresAtIso);
      }

      const expiresExpr =
        expirySpec.expiresAtIso !== null
          ? '$17::timestamptz'
          : `clock_timestamp() + ($17::bigint * interval '1 millisecond')`;
      const expiryParam: string | number =
        expirySpec.expiresAtIso !== null ? expirySpec.expiresAtIso : expirySpec.ttlMs!;

      await tx.client.query(
        `INSERT INTO opc.agent_message (
           company_id, id, sender_id, recipient_id, task_id, message_type,
           idempotency_key, correlation_id, causation_id, route_ref, route_version,
           scope_ref, payload_ref, payload_json, payload_hash, request_hash, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14::jsonb, $15, $16, ${expiresExpr}
         )`,
        [
          tx.companyId,
          assignedMessageId,
          tx.actor.principalId,
          recipientPrincipalId,
          targetTaskId,
          input.messageType,
          normalizedIdempotencyKey,
          correlationId,
          causationMessageId,
          routeRef,
          routeVersion,
          scopeRef,
          payloadRef,
          payloadJson,
          payloadHash,
          requestHash,
          expiryParam,
        ],
      );

      const assignedReceiptId = randomUUID();
      await tx.client.query(
        `INSERT INTO opc.mailbox_receipt (
           company_id, id, message_id, recipient_id, state
         ) VALUES ($1, $2, $3, $4, 'PENDING')`,
        [tx.companyId, assignedReceiptId, assignedMessageId, recipientPrincipalId],
      );

      const joinedRow = (
        await tx.client.query<RawMailboxJoinedRow>(
          `${MAILBOX_JOINED_SELECT} WHERE r.company_id = $1 AND r.id = $2`,
          [tx.companyId, assignedReceiptId],
        )
      ).rows[0]!;
      const view = mapMailboxJoinedRow(joinedRow);

      return {
        result: view,
        targetType: 'agent_message',
        targetId: view.messageId,
        auditSummary: `Sent ${view.messageType} message ${view.messageId} to ${view.recipientId}`,
        events: [
          {
            eventType: 'mailbox.message.sent',
            aggregateType: 'agent_message',
            aggregateId: view.messageId,
            correlationKey: view.taskId ?? view.correlationId ?? view.messageId,
            payload: {
              messageId: view.messageId,
              receiptId: view.receiptId,
              senderId: view.senderId,
              recipientId: view.recipientId,
              taskId: view.taskId,
              messageType: view.messageType,
              payloadHash: view.payloadHash,
              requestHash: view.requestHash,
              expiresAtIso: view.expiresAtIso,
            },
          },
        ],
      };
    },
  });
}

/**
 * Lists mailbox messages (`QueryAuthorizedView`) enforcing recipient-only visibility unless
 * `recipientId` is explicitly specified AND the caller holds an active `audit.read_all` grant.
 * By default (`includeExpired = false` unless `state === 'EXPIRED'`), excludes `EXPIRED` receipts and rows past `clock_timestamp()`.
 */
export async function listMailboxMessages(
  bus: CommandBus,
  input: ListMailboxMessagesInput,
): Promise<CommandExecutionResult<readonly MailboxMessageView[]>> {
  const requestedRecipientId =
    input.recipientId !== undefined ? principalId(input.recipientId) : undefined;
  const filterTaskId = input.taskId !== undefined ? taskId(input.taskId) : undefined;
  if (input.state !== undefined && !MAILBOX_RECEIPT_STATUSES.includes(input.state)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid mailbox state filter: ${String(input.state)}`);
  }
  if (
    input.messageType !== undefined &&
    !TASK_PROTOCOL_MESSAGE_TYPES.includes(input.messageType)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid messageType filter: ${String(input.messageType)}`,
    );
  }
  const includeExpired = input.includeExpired ?? (input.state === 'EXPIRED');

  return await bus.execute<readonly MailboxMessageView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListMailboxMessages',
      recipientId: requestedRecipientId ?? null,
      taskId: filterTaskId ?? null,
      state: input.state ?? null,
      messageType: input.messageType ?? null,
      includeExpired,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(
        tx.client,
        tx.companyId,
        [
          { table: 'opc.principal', id: requestedRecipientId },
          { table: 'opc.task', id: filterTaskId },
        ],
        requestedRecipientId ?? tx.actor.principalId,
      ),
    handler: async (tx) => {
      const effectiveRecipientId = requestedRecipientId ?? tx.actor.principalId;
      const params: unknown[] = [tx.companyId, effectiveRecipientId];
      const conditions: string[] = ['r.company_id = $1', 'r.recipient_id = $2'];

      if (filterTaskId !== undefined) {
        params.push(filterTaskId);
        conditions.push(`m.task_id = $${params.length}`);
      }
      if (input.state !== undefined) {
        params.push(input.state);
        conditions.push(`r.state = $${params.length}`);
      }
      if (input.messageType !== undefined) {
        params.push(input.messageType);
        conditions.push(`m.message_type = $${params.length}`);
      }
      if (!includeExpired) {
        conditions.push(`r.state <> 'EXPIRED'`);
        conditions.push(`m.expires_at > clock_timestamp()`);
      }

      const res = await tx.client.query<RawMailboxJoinedRow>(
        `${MAILBOX_JOINED_SELECT}
         WHERE ${conditions.join(' AND ')}
         ORDER BY r.created_at ASC, r.id ASC`,
        params,
      );
      const views = res.rows.map(mapMailboxJoinedRow);

      return {
        result: views,
        targetType: 'mailbox_receipt',
        targetId: effectiveRecipientId,
        auditSummary: `Listed ${views.length} mailbox message(s) for ${effectiveRecipientId}`,
      };
    },
  });
}

/**
 * Recipient-only CAS acknowledgement (`PENDING -> ACKNOWLEDGED`, `RouteOrgRequest`).
 * Strictly proves delivery/read ONLY and NEVER mutates `opc.task.status`.
 */
export async function acknowledgeMailboxMessage(
  bus: CommandBus,
  input: AcknowledgeMailboxMessageInput,
): Promise<CommandExecutionResult<MailboxMessageView>> {
  const { receiptId: targetReceiptId, messageId: targetMessageId } = normalizeMailboxLookupIds(
    input.receiptId,
    input.messageId,
  );
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<MailboxMessageView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'acknowledge_mailbox_message',
      receiptId: targetReceiptId,
      messageId: targetMessageId,
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.mailbox_receipt', id: targetReceiptId },
        { table: 'opc.agent_message', id: targetMessageId },
      ]),
    handler: async (tx) => {
      const row = await lockRecipientMailboxRow(tx, targetReceiptId, targetMessageId);
      const currentVersion = parseSafeIntColumn(row.version, 'mailbox_receipt.version');

      if (row.is_expired || row.state === 'EXPIRED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot acknowledge an expired mailbox message',
          { receiptId: row.receipt_id, messageId: row.message_id },
        );
      }

      assertCasVersionIfProvided(expectedVersion, currentVersion, 'Mailbox receipt');
      assertMailboxReceiptTransition(row.state, 'ACKNOWLEDGED');

      const updatedRes = await tx.client.query<{ readonly id: string }>(
        `UPDATE opc.mailbox_receipt
         SET state = 'ACKNOWLEDGED',
             acknowledged_at = clock_timestamp(),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $3
         RETURNING id`,
        [tx.companyId, row.receipt_id, currentVersion],
      );
      if (updatedRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Mailbox receipt acknowledgement CAS update conflicted');
      }

      const refreshed = (
        await tx.client.query<RawMailboxJoinedRow>(
          `${MAILBOX_JOINED_SELECT} WHERE r.company_id = $1 AND r.id = $2`,
          [tx.companyId, row.receipt_id],
        )
      ).rows[0]!;
      const view = mapMailboxJoinedRow(refreshed);

      return {
        result: view,
        targetType: 'mailbox_receipt',
        targetId: view.receiptId,
        auditSummary: `Acknowledged mailbox message ${view.messageId} (receipt ${view.receiptId})`,
        events: [
          {
            eventType: 'mailbox.message.acknowledged',
            aggregateType: 'mailbox_receipt',
            aggregateId: view.receiptId,
            correlationKey: view.taskId ?? view.correlationId ?? view.messageId,
            payload: {
              receiptId: view.receiptId,
              messageId: view.messageId,
              recipientId: view.recipientId,
              taskId: view.taskId,
              state: view.state,
              version: view.version,
              acknowledgedAtIso: view.acknowledgedAtIso,
            },
          },
        ],
      };
    },
  });
}

/**
 * Recipient-only CAS processing (`{PENDING, ACKNOWLEDGED} -> PROCESSED | REJECTED`, `RouteOrgRequest`)
 * binding a non-empty `resultRef` and optional `downstreamCommandId`. Rejects expired messages under DB clock
 * and NEVER auto-cancels tasks or external effects when processing `CANCEL` messages.
 */
export async function processMailboxMessage(
  bus: CommandBus,
  input: ProcessMailboxMessageInput,
): Promise<CommandExecutionResult<MailboxMessageView>> {
  const { receiptId: targetReceiptId, messageId: targetMessageId } = normalizeMailboxLookupIds(
    input.receiptId,
    input.messageId,
  );
  if (!MAILBOX_PROCESS_DECISIONS.includes(input.decision)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid mailbox decision: ${String(input.decision)}`);
  }
  const resultRef = assertNonEmptyText(input.resultRef, 'resultRef');
  const downstreamCommandId =
    input.downstreamCommandId !== undefined && input.downstreamCommandId !== null
      ? assertUuidString(input.downstreamCommandId, 'downstreamCommandId')
      : null;
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<MailboxMessageView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'process_mailbox_message',
      receiptId: targetReceiptId,
      messageId: targetMessageId,
      decision: input.decision,
      resultRef,
      downstreamCommandId,
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.mailbox_receipt', id: targetReceiptId },
        { table: 'opc.agent_message', id: targetMessageId },
      ]),
    handler: async (tx) => {
      const row = await lockRecipientMailboxRow(tx, targetReceiptId, targetMessageId);
      const currentVersion = parseSafeIntColumn(row.version, 'mailbox_receipt.version');

      if (row.is_expired || row.state === 'EXPIRED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot process an expired mailbox message',
          { receiptId: row.receipt_id, messageId: row.message_id },
        );
      }

      assertCasVersionIfProvided(expectedVersion, currentVersion, 'Mailbox receipt');
      assertMailboxReceiptTransition(row.state, input.decision);

      const updatedRes = await tx.client.query<{ readonly id: string }>(
        `UPDATE opc.mailbox_receipt
         SET state = $3,
             result_ref = $4,
             downstream_command_id = $5,
             completed_at = clock_timestamp(),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $6
         RETURNING id`,
        [
          tx.companyId,
          row.receipt_id,
          input.decision,
          resultRef,
          downstreamCommandId,
          currentVersion,
        ],
      );
      if (updatedRes.rows[0] === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Mailbox receipt processing CAS update conflicted');
      }

      const refreshed = (
        await tx.client.query<RawMailboxJoinedRow>(
          `${MAILBOX_JOINED_SELECT} WHERE r.company_id = $1 AND r.id = $2`,
          [tx.companyId, row.receipt_id],
        )
      ).rows[0]!;
      const view = mapMailboxJoinedRow(refreshed);
      const eventType =
        input.decision === 'PROCESSED' ? 'mailbox.message.processed' : 'mailbox.message.rejected';

      return {
        result: view,
        targetType: 'mailbox_receipt',
        targetId: view.receiptId,
        auditSummary: `${input.decision} mailbox message ${view.messageId} (${resultRef})`,
        events: [
          {
            eventType,
            aggregateType: 'mailbox_receipt',
            aggregateId: view.receiptId,
            correlationKey: view.taskId ?? view.correlationId ?? view.messageId,
            payload: {
              receiptId: view.receiptId,
              messageId: view.messageId,
              recipientId: view.recipientId,
              taskId: view.taskId,
              messageType: view.messageType,
              state: view.state,
              resultRef: view.resultRef,
              downstreamCommandId: view.downstreamCommandId,
              version: view.version,
              completedAtIso: view.completedAtIso,
            },
          },
        ],
      };
    },
  });
}

/**
 * Transitions all `PENDING`/`ACKNOWLEDGED` mailbox receipts past DB `clock_timestamp()` to `EXPIRED`
 * with `result_ref = 'expired:deadline_passed'` (`RouteOrgRequest`).
 */
export async function expireDueMailboxMessages(
  bus: CommandBus,
  input: ExpireDueMailboxMessagesInput,
): Promise<CommandExecutionResult<ExpireDueMailboxMessagesResult>> {
  const filterTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;

  return await bus.execute<ExpireDueMailboxMessagesResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'expire_due_mailbox_messages',
      taskId: filterTaskId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: filterTaskId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      let taskClause = '';
      if (filterTaskId !== null) {
        params.push(filterTaskId);
        taskClause = `AND m.task_id = $${params.length}`;
      }

      const dueRowsRes = await tx.client.query<RawMailboxJoinedRow>(
        `${MAILBOX_JOINED_SELECT}
         WHERE r.company_id = $1
           AND r.state IN ('PENDING', 'ACKNOWLEDGED')
           AND m.expires_at <= clock_timestamp()
           ${taskClause}
         ORDER BY r.id ASC
         FOR UPDATE OF r`,
        params,
      );

      const expired: MailboxMessageView[] = [];
      const events: CommandOutboxEventInput[] = [];

      for (const row of dueRowsRes.rows) {
        assertMailboxReceiptTransition(row.state, 'EXPIRED');
        const currentVersion = parseSafeIntColumn(row.version, 'mailbox_receipt.version');
        await tx.client.query(
          `UPDATE opc.mailbox_receipt
           SET state = 'EXPIRED',
               result_ref = $3,
               completed_at = clock_timestamp(),
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND version = $4`,
          [tx.companyId, row.receipt_id, EXPIRED_RESULT_REF, currentVersion],
        );

        const refreshed = (
          await tx.client.query<RawMailboxJoinedRow>(
            `${MAILBOX_JOINED_SELECT} WHERE r.company_id = $1 AND r.id = $2`,
            [tx.companyId, row.receipt_id],
          )
        ).rows[0]!;
        const view = mapMailboxJoinedRow(refreshed);
        expired.push(view);
        events.push({
          eventType: 'mailbox.message.expired',
          aggregateType: 'mailbox_receipt',
          aggregateId: view.receiptId,
          correlationKey: view.taskId ?? view.correlationId ?? view.messageId,
          payload: {
            receiptId: view.receiptId,
            messageId: view.messageId,
            recipientId: view.recipientId,
            taskId: view.taskId,
            resultRef: view.resultRef,
            version: view.version,
          },
        });
      }

      const result: ExpireDueMailboxMessagesResult = {
        companyId: tx.companyId,
        expiredCount: expired.length,
        expiredReceiptIds: expired.map((item) => item.receiptId),
        expiredMessageIds: expired.map((item) => item.messageId),
        expired,
      };

      return {
        result,
        targetType: 'mailbox_receipt',
        targetId: filterTaskId ?? tx.companyId,
        auditSummary: `Expired ${expired.length} due mailbox message(s)`,
        events,
      };
    },
  });
}

/**
 * Prepares a two-party task responsibility handoff (`PROPOSED`, `RouteOrgRequest`).
 * Resolves current accountable owner as `COALESCE(task.owner_principal_id, task.created_by_principal_id)`,
 * validates ownership (or founder `forcedTakeover` with explicit `takeoverReason`), rejects duplicate open handoffs,
 * and computes/validates the 64-hex `packageHash` without storing raw secrets.
 */
export async function prepareHandoff(
  bus: CommandBus,
  input: PrepareHandoffInput,
): Promise<CommandExecutionResult<HandoffRecordView>> {
  const requestedHandoffId =
    input.handoffId !== undefined ? handoffId(input.handoffId) : null;
  const targetTaskId = taskId(input.taskId);
  const newOwnerPrincipalId = principalId(input.newOwnerId);
  const planRef = normalizeOptionalText(input.planRef, 'planRef');
  const packageRef = assertNonEmptyText(input.packageRef, 'packageRef');

  const computedPackageHash =
    input.packagePayload !== undefined
      ? sha256Hex(serializeJsonObject(input.packagePayload, 'packagePayload'))
      : null;
  const explicitPackageHash =
    input.packageHash !== undefined ? assertSha256Hex(input.packageHash, 'packageHash') : null;
  if (
    computedPackageHash !== null &&
    explicitPackageHash !== null &&
    computedPackageHash !== explicitPackageHash
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Explicit packageHash does not match canonical packagePayload digest',
    );
  }
  const packageHash =
    explicitPackageHash ??
    computedPackageHash ??
    sha256Hex(canonicalizeJson({ taskId: targetTaskId, planRef, packageRef }));

  const expirySpec = resolveExpirySpec(
    input.ttlMs,
    input.expiresAtIso,
    DEFAULT_HANDOFF_TTL_MS,
  );
  if (input.forcedTakeover !== undefined && typeof input.forcedTakeover !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'forcedTakeover must be a boolean');
  }
  const forcedTakeover = input.forcedTakeover === true;
  const takeoverReason = forcedTakeover
    ? assertNonEmptyText(input.takeoverReason ?? '', 'takeoverReason')
    : null;

  return await bus.execute<HandoffRecordView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'prepare_handoff',
      handoffId: requestedHandoffId,
      taskId: targetTaskId,
      newOwnerId: newOwnerPrincipalId,
      planRef,
      packageRef,
      packageHash,
      ttlMs: expirySpec.ttlMs,
      expiresAtIso: expirySpec.expiresAtIso,
      forcedTakeover,
      takeoverReason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.principal', id: newOwnerPrincipalId },
      ]),
    handler: async (tx) => {
      const assignedHandoffId = requestedHandoffId ?? handoffId(randomUUID());
      if (requestedHandoffId !== null) {
        const dup = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.handoff_record WHERE id = $1',
          [assignedHandoffId],
        );
        if (dup.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Handoff ID already exists', {
            handoffId: assignedHandoffId,
          });
        }
      }

      // Canonical lock order: company_guard (held) -> task -> handoff_record.
      const taskRow = await lockTaskOwnerRow(tx.client, tx.companyId, targetTaskId);
      const oldOwnerId = principalId(
        taskRow.owner_principal_id ?? taskRow.created_by_principal_id,
      );

      if (tx.actor.principalId !== oldOwnerId) {
        if (!forcedTakeover || !hasFounderAuthority(tx)) {
          throw new OpcError(
            'FORBIDDEN',
            'Only the current accountable task owner or an authorized founder takeover may prepare a handoff',
            { taskId: targetTaskId, currentOwnerId: oldOwnerId, actorPrincipalId: tx.actor.principalId },
          );
        }
      }

      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot prepare handoff for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      if (newOwnerPrincipalId === oldOwnerId) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'newOwnerId must differ from current accountable owner',
          { taskId: targetTaskId, oldOwnerId, newOwnerId: newOwnerPrincipalId },
        );
      }

      const newOwnerRow = await loadPrincipalStatusRow(
        tx.client,
        tx.companyId,
        newOwnerPrincipalId,
        'New owner principal',
      );
      assertActivePrincipalRow(newOwnerRow, 'New owner principal');

      const openRes = await tx.client.query<{ readonly id: string; readonly state: HandoffStatus }>(
        `SELECT id, state
         FROM opc.handoff_record
         WHERE company_id = $1 AND task_id = $2 AND state IN ('PROPOSED', 'ACCEPTED')
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const existingOpen = openRes.rows[0];
      if (existingOpen !== undefined) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Task already has an open handoff (${existingOpen.id}) in state ${existingOpen.state}`,
          {
            taskId: targetTaskId,
            openHandoffId: existingOpen.id,
            state: existingOpen.state,
          },
        );
      }

      if (expirySpec.expiresAtIso !== null) {
        await assertExpiresAtInDbFuture(tx.client, expirySpec.expiresAtIso);
      }

      const expiresExpr =
        expirySpec.expiresAtIso !== null
          ? '$10::timestamptz'
          : `clock_timestamp() + ($10::bigint * interval '1 millisecond')`;
      const expiryParam: string | number =
        expirySpec.expiresAtIso !== null ? expirySpec.expiresAtIso : expirySpec.ttlMs!;
      const taskVersion = parseSafeIntColumn(taskRow.version, 'task.version');

      const insertedRes = await tx.client.query<RawHandoffRow>(
        `INSERT INTO opc.handoff_record (
           company_id, id, task_id, old_owner_id, new_owner_id,
           task_version, plan_ref, package_ref, package_hash, state, expires_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, 'PROPOSED', ${expiresExpr}
         )
         RETURNING ${HANDOFF_SELECT_COLUMNS}`,
        [
          tx.companyId,
          assignedHandoffId,
          targetTaskId,
          oldOwnerId,
          newOwnerPrincipalId,
          taskVersion,
          planRef,
          packageRef,
          packageHash,
          expiryParam,
        ],
      );
      const view = mapHandoffRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'handoff_record',
        targetId: view.handoffId,
        auditSummary: forcedTakeover
          ? `Prepared forced takeover handoff ${view.handoffId} for task ${targetTaskId} (${oldOwnerId} -> ${newOwnerPrincipalId})`
          : `Prepared handoff ${view.handoffId} for task ${targetTaskId} (${oldOwnerId} -> ${newOwnerPrincipalId})`,
        auditMetadata: forcedTakeover
          ? { forcedTakeover: true, takeoverReason }
          : { forcedTakeover: false },
        events: [
          {
            eventType: 'handoff.proposed',
            aggregateType: 'handoff_record',
            aggregateId: view.handoffId,
            correlationKey: targetTaskId,
            payload: {
              handoffId: view.handoffId,
              taskId: targetTaskId,
              oldOwnerId: view.oldOwnerId,
              newOwnerId: view.newOwnerId,
              taskVersion: view.taskVersion,
              planRef: view.planRef,
              packageRef: view.packageRef,
              packageHash: view.packageHash,
              expiresAtIso: view.expiresAtIso,
              forcedTakeover,
              ...(takeoverReason !== null ? { takeoverReason } : {}),
            },
          },
        ],
      };
    },
  });
}

/**
 * Recipient (`new_owner_id`) acceptance step of a two-party handoff (`PROPOSED -> ACCEPTED`, `RouteOrgRequest`).
 * Requires non-empty `acceptanceRef` and strict non-expiry under DB `clock_timestamp()`.
 */
export async function acceptHandoff(
  bus: CommandBus,
  input: AcceptHandoffInput,
): Promise<CommandExecutionResult<HandoffRecordView>> {
  const targetHandoffId = handoffId(input.handoffId);
  const acceptanceRef = assertNonEmptyText(input.acceptanceRef, 'acceptanceRef');
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<HandoffRecordView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'accept_handoff',
      handoffId: targetHandoffId,
      acceptanceRef,
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.handoff_record', id: targetHandoffId },
      ]),
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.handoff_record WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetHandoffId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Handoff record not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: company_guard (held) -> task -> handoff_record.
      const taskRow = await lockTaskOwnerRow(tx.client, tx.companyId, targetTaskId);
      const handoffRow = (
        await tx.client.query<RawHandoffRow>(
          `SELECT ${HANDOFF_SELECT_COLUMNS}
           FROM opc.handoff_record
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetHandoffId],
        )
      ).rows[0];
      if (handoffRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Handoff record not found or access denied');
      }

      if (handoffRow.new_owner_id !== tx.actor.principalId) {
        throw new OpcError('FORBIDDEN', 'Only the designated newOwnerId may accept this handoff', {
          handoffId: targetHandoffId,
          newOwnerId: handoffRow.new_owner_id,
          actorPrincipalId: tx.actor.principalId,
        });
      }

      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot accept handoff for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      assertHandoffTransition(handoffRow.state, 'ACCEPTED');
      if (handoffRow.is_expired) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Cannot accept an expired handoff', {
          handoffId: targetHandoffId,
        });
      }

      const currentVersion = parseSafeIntColumn(handoffRow.version, 'handoff_record.version');
      assertCasVersionIfProvided(expectedVersion, currentVersion, 'Handoff record');

      const updatedRes = await tx.client.query<RawHandoffRow>(
        `UPDATE opc.handoff_record
         SET state = 'ACCEPTED',
             acceptance_ref = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING ${HANDOFF_SELECT_COLUMNS}`,
        [tx.companyId, targetHandoffId, acceptanceRef, currentVersion],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Handoff accept CAS update conflicted');
      }
      const view = mapHandoffRow(updatedRow);

      return {
        result: view,
        targetType: 'handoff_record',
        targetId: view.handoffId,
        auditSummary: `Accepted handoff ${view.handoffId} for task ${targetTaskId}`,
        events: [
          {
            eventType: 'handoff.accepted',
            aggregateType: 'handoff_record',
            aggregateId: view.handoffId,
            correlationKey: targetTaskId,
            payload: {
              handoffId: view.handoffId,
              taskId: targetTaskId,
              oldOwnerId: view.oldOwnerId,
              newOwnerId: view.newOwnerId,
              acceptanceRef: view.acceptanceRef,
              version: view.version,
            },
          },
        ],
      };
    },
  });
}

/**
 * Commits an `ACCEPTED` handoff (`ACCEPTED -> TRANSFERRED`, `RouteOrgRequest`) atomically:
 * locks `company_guard -> task -> step -> run -> lease -> handoff_record`, enforces `task.version === handoff.task_version`,
 * revokes all active leases on `task_id`, marks revoked runs `LOST`, increments `opc.step.epoch` on all non-terminal steps
 * (moving `LEASED`/`RUNNING` steps to `RETRY_READY` without changing `retry_count`), updates `task.owner_principal_id`,
 * and preserves `envelope_id` and `plan_version`.
 */
export async function commitHandoff(
  bus: CommandBus,
  input: CommitHandoffInput,
): Promise<CommandExecutionResult<CommitHandoffResult>> {
  const targetHandoffId = handoffId(input.handoffId);
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<CommitHandoffResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'commit_handoff',
      handoffId: targetHandoffId,
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.handoff_record', id: targetHandoffId },
      ]),
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.handoff_record WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetHandoffId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Handoff record not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: company_guard (held) -> task -> step (ASC) -> run (ASC) -> lease (ASC) -> handoff_record.
      const taskRow = await lockTaskOwnerRow(tx.client, tx.companyId, targetTaskId);
      const stepRows = (
        await tx.client.query<{ readonly id: string; readonly status: StepStatus }>(
          `SELECT id, status
           FROM opc.step
           WHERE company_id = $1 AND task_id = $2
           ORDER BY id ASC
           FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows;
      const runRows = (
        await tx.client.query<{ readonly id: string; readonly step_id: string | null; readonly status: RunStatus }>(
          `SELECT id, step_id, status
           FROM opc.run
           WHERE company_id = $1 AND task_id = $2
           ORDER BY id ASC
           FOR UPDATE`,
          [tx.companyId, targetTaskId],
        )
      ).rows;
      await tx.client.query(
        `SELECT id
         FROM opc.lease
         WHERE company_id = $1 AND task_id = $2
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const handoffRow = (
        await tx.client.query<RawHandoffRow>(
          `SELECT ${HANDOFF_SELECT_COLUMNS}
           FROM opc.handoff_record
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetHandoffId],
        )
      ).rows[0];
      if (handoffRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Handoff record not found or access denied');
      }

      const isAuthorized =
        tx.actor.principalId === handoffRow.old_owner_id ||
        tx.actor.principalId === handoffRow.new_owner_id ||
        hasFounderAuthority(tx);
      if (!isAuthorized) {
        throw new OpcError(
          'FORBIDDEN',
          'Only oldOwnerId, newOwnerId, or founder may commit a handoff',
          { handoffId: targetHandoffId, actorPrincipalId: tx.actor.principalId },
        );
      }

      assertHandoffTransition(handoffRow.state, 'TRANSFERRED');
      if (handoffRow.is_expired) {
        throw new OpcError('INVALID_STATE_TRANSITION', 'Cannot commit an expired handoff', {
          handoffId: targetHandoffId,
        });
      }

      const currentHandoffVersion = parseSafeIntColumn(handoffRow.version, 'handoff_record.version');
      assertCasVersionIfProvided(expectedVersion, currentHandoffVersion, 'Handoff record');

      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot commit handoff for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      const actualTaskVersion = parseSafeIntColumn(taskRow.version, 'task.version');
      const snapshotTaskVersion = parseSafeIntColumn(
        handoffRow.task_version,
        'handoff_record.task_version',
      );
      if (actualTaskVersion !== snapshotTaskVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Task version mutated since handoff preparation; prepare a fresh handoff',
          {
            taskId: targetTaskId,
            expectedTaskVersion: snapshotTaskVersion,
            actualTaskVersion,
          },
        );
      }

      const designatedNewOwnerId = principalId(handoffRow.new_owner_id);
      const newOwnerRow = await loadPrincipalStatusRow(
        tx.client,
        tx.companyId,
        designatedNewOwnerId,
        'New owner principal',
      );
      assertActivePrincipalRow(newOwnerRow, 'New owner principal');

      // 1. Atomically revoke all active leases on (company_id, task_id).
      const revokedLeasesRes = await tx.client.query<{
        readonly id: string;
        readonly run_id: string;
      }>(
        `UPDATE opc.lease
         SET active = false,
             revoked = true,
             released_at = clock_timestamp()
         WHERE company_id = $1 AND task_id = $2 AND active = true
         RETURNING id, run_id`,
        [tx.companyId, targetTaskId],
      );
      const revokedLeaseIds = revokedLeasesRes.rows.map((r) => leaseId(r.id));
      const revokedLeaseRunIds = new Set(revokedLeasesRes.rows.map((r) => r.run_id));

      // 2. Fence all non-terminal steps by incrementing epoch (+ transitioning LEASED/RUNNING -> RETRY_READY).
      const fencedStepIds: StepId[] = [];
      const resetStepIdSet = new Set<string>();
      for (const s of stepRows) {
        if (TERMINAL_STEP_STATUSES.has(s.status)) {
          continue;
        }
        const validStepId = stepId(s.id);
        fencedStepIds.push(validStepId);
        if (s.status === 'LEASED' || s.status === 'RUNNING') {
          assertStepTransition(s.status, 'RETRY_READY');
          resetStepIdSet.add(s.id);
          await tx.client.query(
            `UPDATE opc.step
             SET status = 'RETRY_READY',
                 epoch = epoch + 1,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validStepId],
          );
        } else {
          await tx.client.query(
            `UPDATE opc.step
             SET epoch = epoch + 1,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, validStepId],
          );
        }
      }

      // 3. Mark active runs tied to revoked leases or reset steps as LOST.
      const lostRunIds: RunId[] = [];
      for (const r of runRows) {
        if (TERMINAL_RUN_STATUSES.has(r.status)) {
          continue;
        }
        const shouldLose =
          revokedLeaseRunIds.has(r.id) ||
          (r.step_id !== null &&
            resetStepIdSet.has(r.step_id) &&
            (r.status === 'ADMITTED' || r.status === 'RUNNING'));
        if (!shouldLose) {
          continue;
        }
        assertRunTransition(r.status, 'LOST');
        const validRunId = runId(r.id);
        lostRunIds.push(validRunId);
        await tx.client.query(
          `UPDATE opc.run
           SET status = 'LOST',
               ended_at = COALESCE(ended_at, clock_timestamp()),
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, validRunId],
        );
      }

      // 4. Transfer accountable ownership on opc.task without touching envelope_id, plan_version, or counters.
      const taskUpdateRes = await tx.client.query<{ readonly version: string | number }>(
        `UPDATE opc.task
         SET owner_principal_id = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING version`,
        [tx.companyId, targetTaskId, designatedNewOwnerId, actualTaskVersion],
      );
      const updatedTaskRow = taskUpdateRes.rows[0];
      if (updatedTaskRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task CAS update conflicted during handoff commit');
      }
      const newTaskVersion = parseSafeIntColumn(updatedTaskRow.version, 'task.version');

      // 5. Finalize handoff record as TRANSFERRED.
      const handoffUpdateRes = await tx.client.query<RawHandoffRow>(
        `UPDATE opc.handoff_record
         SET state = 'TRANSFERRED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $3
         RETURNING ${HANDOFF_SELECT_COLUMNS}`,
        [tx.companyId, targetHandoffId, currentHandoffVersion],
      );
      const updatedHandoffRow = handoffUpdateRes.rows[0];
      if (updatedHandoffRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Handoff commit CAS update conflicted');
      }
      const handoffView = mapHandoffRow(updatedHandoffRow);

      const result: CommitHandoffResult = {
        ...handoffView,
        newTaskVersion,
        ownerPrincipalId: designatedNewOwnerId,
        revokedLeaseIds,
        fencedStepIds,
        lostRunIds,
      };

      return {
        result,
        targetType: 'handoff_record',
        targetId: result.handoffId,
        auditSummary: `Committed handoff ${result.handoffId} for task ${targetTaskId} (${result.oldOwnerId} -> ${result.newOwnerId}, fenced ${revokedLeaseIds.length} lease(s))`,
        events: [
          {
            eventType: 'handoff.committed',
            aggregateType: 'handoff_record',
            aggregateId: result.handoffId,
            correlationKey: targetTaskId,
            payload: {
              handoffId: result.handoffId,
              taskId: targetTaskId,
              oldOwnerId: result.oldOwnerId,
              newOwnerId: result.newOwnerId,
              newTaskVersion,
              revokedLeaseIds,
              fencedStepIds,
              lostRunIds,
              version: result.version,
            },
          },
        ],
      };
    },
  });
}

/**
 * Rejects a `PROPOSED` or `ACCEPTED` handoff (`RouteOrgRequest`), leaving `task.owner_principal_id`
 * strictly intact on `old_owner_id` (zero ownerless window).
 */
export async function rejectHandoff(
  bus: CommandBus,
  input: RejectHandoffInput,
): Promise<CommandExecutionResult<HandoffRecordView>> {
  const targetHandoffId = handoffId(input.handoffId);
  const reason = normalizeOptionalText(input.reason, 'reason');
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<HandoffRecordView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'reject_handoff',
      handoffId: targetHandoffId,
      reason,
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.handoff_record', id: targetHandoffId },
      ]),
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.handoff_record WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetHandoffId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Handoff record not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: company_guard (held) -> task -> handoff_record.
      await lockTaskOwnerRow(tx.client, tx.companyId, targetTaskId);
      const handoffRow = (
        await tx.client.query<RawHandoffRow>(
          `SELECT ${HANDOFF_SELECT_COLUMNS}
           FROM opc.handoff_record
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetHandoffId],
        )
      ).rows[0];
      if (handoffRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Handoff record not found or access denied');
      }

      if (
        tx.actor.principalId !== handoffRow.old_owner_id &&
        tx.actor.principalId !== handoffRow.new_owner_id
      ) {
        throw new OpcError(
          'FORBIDDEN',
          'Only oldOwnerId or newOwnerId may reject a handoff',
          { handoffId: targetHandoffId, actorPrincipalId: tx.actor.principalId },
        );
      }

      const currentVersion = parseSafeIntColumn(handoffRow.version, 'handoff_record.version');
      assertCasVersionIfProvided(expectedVersion, currentVersion, 'Handoff record');
      assertHandoffTransition(handoffRow.state, 'REJECTED');

      const updatedRes = await tx.client.query<RawHandoffRow>(
        `UPDATE opc.handoff_record
         SET state = 'REJECTED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $3
         RETURNING ${HANDOFF_SELECT_COLUMNS}`,
        [tx.companyId, targetHandoffId, currentVersion],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Handoff reject CAS update conflicted');
      }
      const view = mapHandoffRow(updatedRow);

      return {
        result: view,
        targetType: 'handoff_record',
        targetId: view.handoffId,
        auditSummary:
          reason !== null
            ? `Rejected handoff ${view.handoffId}: ${reason}`
            : `Rejected handoff ${view.handoffId}`,
        ...(reason !== null ? { auditMetadata: { reason } } : {}),
        events: [
          {
            eventType: 'handoff.rejected',
            aggregateType: 'handoff_record',
            aggregateId: view.handoffId,
            correlationKey: targetTaskId,
            payload: {
              handoffId: view.handoffId,
              taskId: targetTaskId,
              oldOwnerId: view.oldOwnerId,
              newOwnerId: view.newOwnerId,
              rejectedByPrincipalId: tx.actor.principalId,
              reason,
              version: view.version,
            },
          },
        ],
      };
    },
  });
}

/**
 * Transitions all `PROPOSED`/`ACCEPTED` handoffs past DB `clock_timestamp()` to `EXPIRED` (`RouteOrgRequest`),
 * leaving `task.owner_principal_id` untouched on `old_owner_id`.
 */
export async function expireDueHandoffs(
  bus: CommandBus,
  input: ExpireDueHandoffsInput,
): Promise<CommandExecutionResult<ExpireDueHandoffsResult>> {
  const filterTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;

  return await bus.execute<ExpireDueHandoffsResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'expire_due_handoffs',
      taskId: filterTaskId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: filterTaskId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      let taskClause = '';
      if (filterTaskId !== null) {
        params.push(filterTaskId);
        taskClause = `AND task_id = $${params.length}`;
      }

      const dueRowsRes = await tx.client.query<RawHandoffRow>(
        `SELECT ${HANDOFF_SELECT_COLUMNS}
         FROM opc.handoff_record
         WHERE company_id = $1
           AND state IN ('PROPOSED', 'ACCEPTED')
           AND expires_at <= clock_timestamp()
           ${taskClause}
         ORDER BY id ASC
         FOR UPDATE`,
        params,
      );

      const expired: HandoffRecordView[] = [];
      const events: CommandOutboxEventInput[] = [];

      for (const row of dueRowsRes.rows) {
        assertHandoffTransition(row.state, 'EXPIRED');
        const currentVersion = parseSafeIntColumn(row.version, 'handoff_record.version');
        const updatedRes = await tx.client.query<RawHandoffRow>(
          `UPDATE opc.handoff_record
           SET state = 'EXPIRED',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND version = $3
           RETURNING ${HANDOFF_SELECT_COLUMNS}`,
          [tx.companyId, row.id, currentVersion],
        );
        const view = mapHandoffRow(updatedRes.rows[0]!);
        expired.push(view);
        events.push({
          eventType: 'handoff.expired',
          aggregateType: 'handoff_record',
          aggregateId: view.handoffId,
          correlationKey: view.taskId,
          payload: {
            handoffId: view.handoffId,
            taskId: view.taskId,
            oldOwnerId: view.oldOwnerId,
            newOwnerId: view.newOwnerId,
            version: view.version,
          },
        });
      }

      const result: ExpireDueHandoffsResult = {
        companyId: tx.companyId,
        expiredCount: expired.length,
        expiredHandoffIds: expired.map((item) => item.handoffId),
        expired,
      };

      return {
        result,
        targetType: 'handoff_record',
        targetId: filterTaskId ?? tx.companyId,
        auditSummary: `Expired ${expired.length} due handoff(s)`,
        events,
      };
    },
  });
}

/**
 * Lists handoff records scoped to the caller's company (`QueryAuthorizedView`).
 */
export async function listHandoffs(
  bus: CommandBus,
  input: ListHandoffsInput,
): Promise<CommandExecutionResult<readonly HandoffRecordView[]>> {
  const filterTaskId = input.taskId !== undefined ? taskId(input.taskId) : undefined;
  if (input.state !== undefined && !HANDOFF_STATUSES.includes(input.state)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid handoff state filter: ${String(input.state)}`);
  }

  return await bus.execute<readonly HandoffRecordView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListHandoffs',
      taskId: filterTaskId ?? null,
      state: input.state ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: filterTaskId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      const conditions: string[] = ['company_id = $1'];
      if (filterTaskId !== undefined) {
        params.push(filterTaskId);
        conditions.push(`task_id = $${params.length}`);
      }
      if (input.state !== undefined) {
        params.push(input.state);
        conditions.push(`state = $${params.length}`);
      }

      const res = await tx.client.query<RawHandoffRow>(
        `SELECT ${HANDOFF_SELECT_COLUMNS}
         FROM opc.handoff_record
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at ASC, id ASC`,
        params,
      );
      const views = res.rows.map(mapHandoffRow);

      return {
        result: views,
        targetType: 'handoff_record',
        targetId: filterTaskId ?? tx.companyId,
        auditSummary: `Listed ${views.length} handoff record(s)`,
      };
    },
  });
}

/**
 * Registers an `ACTIVE` shared-producer consumer subscription (`FT-12`, `RouteOrgRequest`).
 * Locks both tasks in canonical ascending UUID order to guarantee deadlock-free concurrency.
 */
export async function subscribeConsumer(
  bus: CommandBus,
  input: SubscribeConsumerInput,
): Promise<CommandExecutionResult<ConsumerSubscriptionView>> {
  const requestedSubId =
    input.subscriptionId !== undefined ? subscriptionId(input.subscriptionId) : null;
  const producerTaskId = taskId(input.producerTaskId);
  const consumerTaskId = taskId(input.consumerTaskId);
  if (producerTaskId === consumerTaskId) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'producerTaskId and consumerTaskId must be distinct tasks',
      { producerTaskId },
    );
  }
  const consumerOrgId =
    input.consumerOrgId !== undefined && input.consumerOrgId !== null
      ? orgId(input.consumerOrgId)
      : null;
  const consumerPrincipalId = principalId(input.consumerPrincipalId ?? input.actorPrincipalId);

  return await bus.execute<ConsumerSubscriptionView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'subscribe_consumer',
      subscriptionId: requestedSubId,
      producerTaskId,
      consumerTaskId,
      consumerOrgId,
      consumerPrincipalId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: producerTaskId },
        { table: 'opc.task', id: consumerTaskId },
        { table: 'opc.organization', id: consumerOrgId },
        { table: 'opc.principal', id: consumerPrincipalId },
      ]),
    handler: async (tx) => {
      const assignedSubId = requestedSubId ?? subscriptionId(randomUUID());
      if (requestedSubId !== null) {
        const dup = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.consumer_subscription WHERE id = $1',
          [assignedSubId],
        );
        if (dup.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Consumer subscription ID already exists', {
            subscriptionId: assignedSubId,
          });
        }
      }

      // Canonical lock order: company_guard (held) -> tasks sorted by id ASC -> consumer_subscription.
      const sortedTaskIds = [producerTaskId, consumerTaskId].sort();
      const tasksRes = await tx.client.query<{ readonly id: string; readonly status: TaskStatus }>(
        `SELECT id, status
         FROM opc.task
         WHERE company_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, sortedTaskIds],
      );
      const producerRow = tasksRes.rows.find((row) => row.id === producerTaskId);
      const consumerRow = tasksRes.rows.find((row) => row.id === consumerTaskId);
      if (producerRow === undefined || consumerRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Producer or consumer task not found or access denied');
      }

      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(producerRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot subscribe to producer task in status ${producerRow.status}`,
          { producerTaskId, status: producerRow.status },
        );
      }
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(consumerRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Consumer task in status ${consumerRow.status} cannot subscribe to a producer`,
          { consumerTaskId, status: consumerRow.status },
        );
      }

      if (consumerOrgId !== null) {
        const orgRow = (
          await tx.client.query<{ readonly status: string }>(
            'SELECT status FROM opc.organization WHERE company_id = $1 AND id = $2',
            [tx.companyId, consumerOrgId],
          )
        ).rows[0];
        if (orgRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Consumer organization not found or access denied');
        }
        if (orgRow.status !== 'ACTIVE') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Consumer organization ${consumerOrgId} is ${orgRow.status}, expected ACTIVE`,
          );
        }
      }

      const consumerPrincipalRow = await loadPrincipalStatusRow(
        tx.client,
        tx.companyId,
        consumerPrincipalId,
        'Consumer principal',
      );
      assertActivePrincipalRow(consumerPrincipalRow, 'Consumer principal');

      const dupActiveRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.consumer_subscription
         WHERE company_id = $1
           AND producer_task_id = $2
           AND consumer_task_id = $3
           AND state = 'ACTIVE'
         FOR UPDATE`,
        [tx.companyId, producerTaskId, consumerTaskId],
      );
      if (dupActiveRes.rows.length > 0) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Consumer task already holds an ACTIVE subscription to this producer task',
          { producerTaskId, consumerTaskId, existingSubscriptionId: dupActiveRes.rows[0]?.id },
        );
      }

      const insertedRes = await tx.client.query<RawConsumerSubscriptionRow>(
        `INSERT INTO opc.consumer_subscription (
           company_id, id, producer_task_id, consumer_task_id, consumer_org_id, consumer_principal_id, state
         ) VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')
         RETURNING ${CONSUMER_SUBSCRIPTION_COLUMNS}`,
        [
          tx.companyId,
          assignedSubId,
          producerTaskId,
          consumerTaskId,
          consumerOrgId,
          consumerPrincipalId,
        ],
      );
      const view = mapConsumerSubscriptionRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'consumer_subscription',
        targetId: view.subscriptionId,
        auditSummary: `Subscribed consumer task ${consumerTaskId} to producer task ${producerTaskId}`,
        events: [
          {
            eventType: 'org.consumer.subscribed',
            aggregateType: 'consumer_subscription',
            aggregateId: view.subscriptionId,
            correlationKey: producerTaskId,
            payload: {
              subscriptionId: view.subscriptionId,
              producerTaskId: view.producerTaskId,
              consumerTaskId: view.consumerTaskId,
              consumerOrgId: view.consumerOrgId,
              consumerPrincipalId: view.consumerPrincipalId,
              state: view.state,
            },
          },
        ],
      };
    },
  });
}

async function resolveConsumerSubscriptionTarget(
  input: {
    readonly subscriptionId?: SubscriptionId | undefined;
    readonly producerTaskId?: TaskId | undefined;
    readonly consumerTaskId?: TaskId | undefined;
    readonly expectedVersion?: number | undefined;
  },
): Promise<{
  readonly targetSubId: SubscriptionId | null;
  readonly targetProducerTaskId: TaskId | null;
  readonly targetConsumerTaskId: TaskId | null;
  readonly expectedVersion: number | undefined;
}> {
  const targetSubId =
    input.subscriptionId !== undefined ? subscriptionId(input.subscriptionId) : null;
  const targetProducerTaskId =
    input.producerTaskId !== undefined ? taskId(input.producerTaskId) : null;
  const targetConsumerTaskId =
    input.consumerTaskId !== undefined ? taskId(input.consumerTaskId) : null;

  if (
    targetSubId === null &&
    (targetProducerTaskId === null || targetConsumerTaskId === null)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Specify subscriptionId or both producerTaskId and consumerTaskId',
    );
  }
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return { targetSubId, targetProducerTaskId, targetConsumerTaskId, expectedVersion };
}

async function transitionConsumerSubscription(
  bus: CommandBus,
  input: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly idempotencyKey: string;
    readonly subscriptionId?: SubscriptionId | undefined;
    readonly producerTaskId?: TaskId | undefined;
    readonly consumerTaskId?: TaskId | undefined;
    readonly expectedVersion?: number | undefined;
  },
  targetState: 'DETACHED' | 'SATISFIED',
): Promise<CommandExecutionResult<ConsumerMutationResult>> {
  const { targetSubId, targetProducerTaskId, targetConsumerTaskId, expectedVersion } =
    await resolveConsumerSubscriptionTarget(input);

  const action = targetState === 'DETACHED' ? 'detach_consumer' : 'satisfy_consumer';
  const eventType =
    targetState === 'DETACHED' ? 'org.consumer.detached' : 'org.consumer.satisfied';

  return await bus.execute<ConsumerMutationResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action,
      subscriptionId: targetSubId,
      producerTaskId: targetProducerTaskId,
      consumerTaskId: targetConsumerTaskId,
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.consumer_subscription', id: targetSubId },
        { table: 'opc.task', id: targetProducerTaskId },
        { table: 'opc.task', id: targetConsumerTaskId },
      ]),
    handler: async (tx) => {
      let resolvedProducerTaskId = targetProducerTaskId;
      if (targetSubId !== null) {
        const lookupRow = (
          await tx.client.query<{
            readonly producer_task_id: string;
            readonly consumer_task_id: string;
          }>(
            `SELECT producer_task_id, consumer_task_id
             FROM opc.consumer_subscription
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetSubId],
          )
        ).rows[0];
        if (lookupRow === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Consumer subscription not found or access denied',
          );
        }
        if (
          (targetProducerTaskId !== null && lookupRow.producer_task_id !== targetProducerTaskId) ||
          (targetConsumerTaskId !== null && lookupRow.consumer_task_id !== targetConsumerTaskId)
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'subscriptionId does not match specified producerTaskId/consumerTaskId',
          );
        }
        resolvedProducerTaskId = taskId(lookupRow.producer_task_id);
      }

      // Canonical lock order: company_guard (held) -> task (producerTaskId) -> consumer_subscription (ASC).
      await lockTaskOwnerRow(tx.client, tx.companyId, resolvedProducerTaskId!);

      const lockedSubs = (
        await tx.client.query<RawConsumerSubscriptionRow>(
          `SELECT ${CONSUMER_SUBSCRIPTION_COLUMNS}
           FROM opc.consumer_subscription
           WHERE company_id = $1 AND producer_task_id = $2
           ORDER BY id ASC
           FOR UPDATE`,
          [tx.companyId, resolvedProducerTaskId],
        )
      ).rows;

      const targetRow =
        targetSubId !== null
          ? lockedSubs.find((row) => row.id === targetSubId)
          : lockedSubs.find(
              (row) => row.consumer_task_id === targetConsumerTaskId && row.state === 'ACTIVE',
            ) ?? lockedSubs.find((row) => row.consumer_task_id === targetConsumerTaskId);

      if (targetRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Consumer subscription not found or access denied',
        );
      }

      const currentVersion = parseSafeIntColumn(
        targetRow.version,
        'consumer_subscription.version',
      );
      assertCasVersionIfProvided(expectedVersion, currentVersion, 'Consumer subscription');
      assertConsumerSubscriptionTransition(targetRow.state, targetState);

      const updatedRes = await tx.client.query<RawConsumerSubscriptionRow>(
        `UPDATE opc.consumer_subscription
         SET state = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING ${CONSUMER_SUBSCRIPTION_COLUMNS}`,
        [tx.companyId, targetRow.id, targetState, currentVersion],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Consumer subscription CAS update conflicted');
      }

      let remainingActiveConsumers = 0;
      for (const row of lockedSubs) {
        if (row.id !== targetRow.id && row.state === 'ACTIVE') {
          remainingActiveConsumers += 1;
        }
      }
      const producerCanCancel = remainingActiveConsumers === 0;
      const view = mapConsumerSubscriptionRow(updatedRow);
      const result: ConsumerMutationResult = {
        ...view,
        remainingActiveConsumers,
        producerCanCancel,
      };

      return {
        result,
        targetType: 'consumer_subscription',
        targetId: result.subscriptionId,
        auditSummary: `${targetState} consumer subscription ${result.subscriptionId} (remainingActive=${remainingActiveConsumers})`,
        events: [
          {
            eventType,
            aggregateType: 'consumer_subscription',
            aggregateId: result.subscriptionId,
            correlationKey: result.producerTaskId,
            payload: {
              subscriptionId: result.subscriptionId,
              producerTaskId: result.producerTaskId,
              consumerTaskId: result.consumerTaskId,
              state: result.state,
              version: result.version,
              remainingActiveConsumers,
              producerCanCancel,
            },
          },
        ],
      };
    },
  });
}

/**
 * Detaches a single consumer subscription (`ACTIVE -> DETACHED`, `RouteOrgRequest`) for shared producer tasks (`FT-12`).
 * Strictly NEVER cancels `producer_task_id` while `remainingActiveConsumers > 0` and reports `producerCanCancel` explicitly.
 */
export async function detachConsumer(
  bus: CommandBus,
  input: DetachConsumerInput,
): Promise<CommandExecutionResult<ConsumerMutationResult>> {
  return await transitionConsumerSubscription(bus, input, 'DETACHED');
}

/**
 * Marks a consumer subscription as `SATISFIED` (`ACTIVE -> SATISFIED`, `RouteOrgRequest`).
 */
export async function satisfyConsumer(
  bus: CommandBus,
  input: SatisfyConsumerInput,
): Promise<CommandExecutionResult<ConsumerMutationResult>> {
  return await transitionConsumerSubscription(bus, input, 'SATISFIED');
}

/**
 * Lists consumer subscriptions scoped to the caller's company (`QueryAuthorizedView`).
 */
export async function listConsumerSubscriptions(
  bus: CommandBus,
  input: ListConsumerSubscriptionsInput,
): Promise<CommandExecutionResult<readonly ConsumerSubscriptionView[]>> {
  const filterProducerTaskId =
    input.producerTaskId !== undefined ? taskId(input.producerTaskId) : undefined;
  const filterConsumerTaskId =
    input.consumerTaskId !== undefined ? taskId(input.consumerTaskId) : undefined;
  if (
    input.state !== undefined &&
    !CONSUMER_SUBSCRIPTION_STATUSES.includes(input.state)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid consumer subscription state filter: ${String(input.state)}`,
    );
  }

  return await bus.execute<readonly ConsumerSubscriptionView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListConsumerSubscriptions',
      producerTaskId: filterProducerTaskId ?? null,
      consumerTaskId: filterConsumerTaskId ?? null,
      state: input.state ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: filterProducerTaskId },
        { table: 'opc.task', id: filterConsumerTaskId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      const conditions: string[] = ['company_id = $1'];
      if (filterProducerTaskId !== undefined) {
        params.push(filterProducerTaskId);
        conditions.push(`producer_task_id = $${params.length}`);
      }
      if (filterConsumerTaskId !== undefined) {
        params.push(filterConsumerTaskId);
        conditions.push(`consumer_task_id = $${params.length}`);
      }
      if (input.state !== undefined) {
        params.push(input.state);
        conditions.push(`state = $${params.length}`);
      }

      const res = await tx.client.query<RawConsumerSubscriptionRow>(
        `SELECT ${CONSUMER_SUBSCRIPTION_COLUMNS}
         FROM opc.consumer_subscription
         WHERE ${conditions.join(' AND ')}
         ORDER BY created_at ASC, id ASC`,
        params,
      );
      const views = res.rows.map(mapConsumerSubscriptionRow);

      return {
        result: views,
        targetType: 'consumer_subscription',
        targetId: filterProducerTaskId ?? filterConsumerTaskId ?? tx.companyId,
        auditSummary: `Listed ${views.length} consumer subscription(s)`,
      };
    },
  });
}
