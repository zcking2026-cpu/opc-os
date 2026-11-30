import { randomUUID } from 'node:crypto';
import type { CoreCommandName } from '@opc/domain';
import {
  OpcError,
  companyId,
  principalId,
  type CompanyId,
  type PrincipalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';
import { CommandBus, type CommandExecutionResult } from '../bus.js';
import {
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseNonNegativeBigIntInput,
  parseSafeIntColumn,
  parseTimestampColumn,
} from '../repositories/guard.js';

const DEFAULT_READ_EVENTS_LIMIT = 100;
const MAX_READ_EVENTS_LIMIT = 1000;

export interface GetCommandResultInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly targetPrincipalId?: PrincipalId;
  readonly operation: CoreCommandName | string;
  readonly idempotencyKey: string;
}

export interface CommandReceiptView {
  readonly receiptId: string;
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId;
  readonly operation: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly status: 'SUCCEEDED' | 'ACCEPTED' | 'FAILED';
  readonly result: unknown;
  readonly errorCode: string | null;
  readonly createdAtIso: string;
}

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

/**
 * Queries an immutable command receipt via `QueryAuthorizedView`.
 * Enforces `(company_id, principal_id, operation, idempotency_key)` + active `view.query` grant +
 * `audit.read_all` when reading another principal's receipt, returning opaque `NOT_FOUND_OR_FORBIDDEN` otherwise.
 */
export async function getCommandResult(
  bus: CommandBus,
  input: GetCommandResultInput,
): Promise<CommandExecutionResult<CommandReceiptView>> {
  const operation = assertNonEmptyText(input.operation, 'operation');
  const idempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  const requestedOwnerId =
    input.targetPrincipalId !== undefined
      ? principalId(input.targetPrincipalId)
      : principalId(input.actorPrincipalId);

  return await bus.execute<CommandReceiptView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetCommandResult',
      targetPrincipalId: requestedOwnerId,
      operation,
      idempotencyKey,
    },
    resolveAuthContext: async () => ({
      resource: {
        companyId: companyId(input.companyId),
        receiptOwnerPrincipalId: requestedOwnerId,
      },
    }),
    handler: async (tx) => {
      const res = await tx.client.query<RawCommandReceiptRow>(
        `SELECT
           id,
           company_id,
           principal_id,
           operation,
           idempotency_key,
           request_hash,
           status,
           result_json,
           error_code,
           created_at
         FROM opc.command_receipt
         WHERE company_id = $1
           AND principal_id = $2
           AND operation = $3
           AND idempotency_key = $4`,
        [tx.companyId, requestedOwnerId, operation, idempotencyKey],
      );

      const row = res.rows[0];
      if (row === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Command receipt not found or access denied',
        );
      }

      const result: CommandReceiptView = {
        receiptId: row.id,
        companyId: companyId(row.company_id),
        principalId: principalId(row.principal_id),
        operation: row.operation,
        idempotencyKey: row.idempotency_key,
        requestHash: row.request_hash,
        status: row.status,
        result: row.result_json,
        errorCode: row.error_code,
        createdAtIso: parseTimestampColumn(row.created_at, 'command_receipt.created_at').iso,
      };

      return {
        result,
        targetType: 'command_receipt',
        targetId: row.id,
        auditSummary: `Read command receipt ${operation}:${idempotencyKey}`,
      };
    },
  });
}

export interface ConfigureEventSubscriptionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly purpose: string;
  readonly scopeRef?: string;
  readonly startFromSeq?: bigint | number | string;
  readonly rotateGeneration?: boolean;
  readonly expectedVersion?: number;
  readonly idempotencyKey?: string;
}

export interface EventSubscriptionView {
  readonly subscriptionId: string;
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId;
  readonly purpose: string;
  readonly scopeRef: string;
  readonly generation: number;
  readonly baseOutboxSeq: string;
  readonly ackedSeq: string;
  readonly status: 'ACTIVE' | 'ROTATED' | 'REVOKED';
  readonly version: number;
  readonly latestVisibleSeq: string;
}

interface RawSubscriptionRow {
  readonly id: string;
  readonly company_id: string;
  readonly principal_id: string;
  readonly purpose: string;
  readonly scope_ref: string;
  readonly generation: string | number;
  readonly base_outbox_seq: string | number;
  readonly acked_seq: string | number;
  readonly status: 'ACTIVE' | 'ROTATED' | 'REVOKED';
  readonly version: string | number;
}

function mapSubscriptionRow(
  row: RawSubscriptionRow,
  latestVisibleSeq: bigint,
): EventSubscriptionView {
  return {
    subscriptionId: row.id,
    companyId: companyId(row.company_id),
    principalId: principalId(row.principal_id),
    purpose: row.purpose,
    scopeRef: row.scope_ref,
    generation: parseSafeIntColumn(row.generation, 'event_subscription.generation'),
    baseOutboxSeq: parseBigIntColumn(row.base_outbox_seq, 'event_subscription.base_outbox_seq').toString(),
    ackedSeq: parseBigIntColumn(row.acked_seq, 'event_subscription.acked_seq').toString(),
    status: row.status,
    version: parseSafeIntColumn(row.version, 'event_subscription.version'),
    latestVisibleSeq: latestVisibleSeq.toString(),
  };
}

async function resolveOwnedActiveSubscriptionAuth(
  client: PoolClient,
  targetCompanyId: CompanyId,
  actorPrincipalId: PrincipalId,
  subscriptionId: string,
): Promise<{ readonly resource: { readonly companyId: CompanyId } }> {
  const validSubId = assertUuidString(subscriptionId, 'subscriptionId');
  const res = await client.query<{
    readonly company_id: string;
    readonly principal_id: string;
  }>(
    'SELECT company_id, principal_id FROM opc.event_subscription WHERE id = $1',
    [validSubId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Event subscription not found or access denied');
  }
  if (row.company_id !== targetCompanyId) {
    return {
      resource: {
        companyId: companyId(row.company_id),
      },
    };
  }
  if (row.principal_id !== actorPrincipalId) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Event subscription not found or access denied');
  }
  return {
    resource: {
      companyId: companyId(row.company_id),
    },
  };
}

/**
 * Configures or rotates a principal's durable outbox event subscription (`opc.event_subscription`)
 * under `QueryAuthorizedView`.
 */
export async function configureEventSubscription(
  bus: CommandBus,
  input: ConfigureEventSubscriptionInput,
): Promise<CommandExecutionResult<EventSubscriptionView>> {
  const purpose = assertNonEmptyText(input.purpose, 'purpose');
  const scopeRef =
    input.scopeRef !== undefined ? assertNonEmptyText(input.scopeRef, 'scopeRef') : '*';
  const rotateGeneration = input.rotateGeneration === true;
  const startFromSeq =
    input.startFromSeq !== undefined
      ? parseNonNegativeBigIntInput(input.startFromSeq, 'startFromSeq')
      : undefined;
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertNonNegativeSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<EventSubscriptionView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
    payload: {
      view: 'ConfigureEventSubscription',
      purpose,
      scopeRef,
      startFromSeq: startFromSeq !== undefined ? startFromSeq.toString() : null,
      rotateGeneration,
      expectedVersion: expectedVersion ?? null,
    },
    handler: async (tx) => {
      if (startFromSeq !== undefined && startFromSeq > tx.guard.eventSeq) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'startFromSeq cannot exceed current company outbox event sequence',
          {
            startFromSeq: startFromSeq.toString(),
            latestVisibleSeq: tx.guard.eventSeq.toString(),
          },
        );
      }

      const activeRes = await tx.client.query<RawSubscriptionRow>(
        `SELECT
           id, company_id, principal_id, purpose, scope_ref,
           generation, base_outbox_seq, acked_seq, status, version
         FROM opc.event_subscription
         WHERE company_id = $1
           AND principal_id = $2
           AND purpose = $3
           AND scope_ref = $4
           AND status = 'ACTIVE'
         FOR UPDATE`,
        [tx.companyId, tx.actor.principalId, purpose, scopeRef],
      );
      const existing = activeRes.rows[0];

      if (existing !== undefined) {
        const currentVersion = parseSafeIntColumn(existing.version, 'event_subscription.version');
        if (expectedVersion !== undefined && currentVersion !== expectedVersion) {
          throw new OpcError('CONFLICT_CAS', 'Event subscription version mismatch', {
            expectedVersion,
            actualVersion: currentVersion,
          });
        }

        const currentBaseSeq = parseBigIntColumn(
          existing.base_outbox_seq,
          'event_subscription.base_outbox_seq',
        );
        const currentAckedSeq = parseBigIntColumn(
          existing.acked_seq,
          'event_subscription.acked_seq',
        );
        const currentGen = parseSafeIntColumn(
          existing.generation,
          'event_subscription.generation',
        );

        if (!rotateGeneration) {
          if (startFromSeq !== undefined && startFromSeq !== currentBaseSeq) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Cannot change baseOutboxSeq of an active subscription without rotateGeneration: true',
            );
          }
          const view = mapSubscriptionRow(existing, tx.guard.eventSeq);
          return {
            result: view,
            targetType: 'event_subscription',
            targetId: view.subscriptionId,
            auditSummary: `Reused active event subscription ${purpose}`,
          };
        }

        await tx.client.query(
          `UPDATE opc.event_subscription
           SET status = 'ROTATED',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, existing.id],
        );

        const nextGen = currentGen + 1;
        const nextBaseSeq = startFromSeq ?? currentAckedSeq;
        const newSubId = randomUUID();
        const insertedRes = await tx.client.query<RawSubscriptionRow>(
          `INSERT INTO opc.event_subscription (
             company_id, id, principal_id, purpose, scope_ref,
             generation, base_outbox_seq, acked_seq, status, version
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'ACTIVE', 1)
           RETURNING
             id, company_id, principal_id, purpose, scope_ref,
             generation, base_outbox_seq, acked_seq, status, version`,
          [
            tx.companyId,
            newSubId,
            tx.actor.principalId,
            purpose,
            scopeRef,
            nextGen,
            nextBaseSeq.toString(),
          ],
        );
        const inserted = insertedRes.rows[0];
        if (inserted === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Failed to insert rotated event subscription');
        }
        const view = mapSubscriptionRow(inserted, tx.guard.eventSeq);

        return {
          result: view,
          targetType: 'event_subscription',
          targetId: view.subscriptionId,
          auditSummary: `Rotated event subscription ${purpose} to generation ${nextGen}`,
        };
      }

      if (expectedVersion !== undefined && expectedVersion !== 0) {
        throw new OpcError('CONFLICT_CAS', 'No active event subscription exists for expectedVersion', {
          expectedVersion,
        });
      }

      const maxGenRes = await tx.client.query<{ readonly max_gen: string | number }>(
        `SELECT COALESCE(MAX(generation), 0) AS max_gen
         FROM opc.event_subscription
         WHERE company_id = $1
           AND principal_id = $2
           AND purpose = $3
           AND scope_ref = $4`,
        [tx.companyId, tx.actor.principalId, purpose, scopeRef],
      );
      const maxGen = parseSafeIntColumn(
        maxGenRes.rows[0]?.max_gen ?? 0,
        'event_subscription.max_gen',
      );
      const nextGen = maxGen + 1;
      const baseSeq = startFromSeq ?? 0n;
      const newSubId = randomUUID();

      const insertedRes = await tx.client.query<RawSubscriptionRow>(
        `INSERT INTO opc.event_subscription (
           company_id, id, principal_id, purpose, scope_ref,
           generation, base_outbox_seq, acked_seq, status, version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 'ACTIVE', 1)
         RETURNING
           id, company_id, principal_id, purpose, scope_ref,
           generation, base_outbox_seq, acked_seq, status, version`,
        [
          tx.companyId,
          newSubId,
          tx.actor.principalId,
          purpose,
          scopeRef,
          nextGen,
          baseSeq.toString(),
        ],
      );
      const inserted = insertedRes.rows[0];
      if (inserted === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Failed to insert event subscription');
      }
      const view = mapSubscriptionRow(inserted, tx.guard.eventSeq);

      return {
        result: view,
        targetType: 'event_subscription',
        targetId: view.subscriptionId,
        auditSummary: `Created event subscription ${purpose} generation ${nextGen}`,
      };
    },
  });
}

export interface ReadEventsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly subscriptionId: string;
  readonly generation: number;
  readonly afterSeq?: bigint | number | string;
  readonly limit?: number;
}

export interface OutboxEventRecord {
  readonly eventId: string;
  readonly companyId: CompanyId;
  readonly streamSequence: string;
  readonly eventType: string;
  readonly correlationKey: string | null;
  readonly aggregateType: string;
  readonly aggregateId: string | null;
  readonly causationCommandId: string | null;
  readonly actorPrincipalId: PrincipalId | null;
  readonly payload: Record<string, unknown>;
  readonly createdAtIso: string;
}

export interface ReadEventsResult {
  readonly subscription: EventSubscriptionView;
  readonly events: readonly OutboxEventRecord[];
  readonly latestVisibleSeq: string;
}

interface RawOutboxRow {
  readonly id: string;
  readonly company_id: string;
  readonly stream_sequence: string | number;
  readonly event_type: string;
  readonly correlation_key: string | null;
  readonly aggregate_type: string;
  readonly aggregate_id: string | null;
  readonly causation_command_id: string | null;
  readonly actor_principal_id: string | null;
  readonly payload_json: Record<string, unknown>;
  readonly created_at: Date | string;
}

/**
 * Reads authorized `opc.outbox_event` rows for an active subscription and matching `generation`.
 */
export async function readEvents(
  bus: CommandBus,
  input: ReadEventsInput,
): Promise<CommandExecutionResult<ReadEventsResult>> {
  const subId = assertUuidString(input.subscriptionId, 'subscriptionId');
  const expectedGeneration = assertPositiveSafeInt(input.generation, 'generation');
  const afterSeq =
    input.afterSeq !== undefined ? parseNonNegativeBigIntInput(input.afterSeq, 'afterSeq') : undefined;
  const limit =
    input.limit !== undefined
      ? assertPositiveSafeInt(input.limit, 'limit')
      : DEFAULT_READ_EVENTS_LIMIT;
  if (limit > MAX_READ_EVENTS_LIMIT) {
    throw new OpcError('VALIDATION_ERROR', `limit cannot exceed ${MAX_READ_EVENTS_LIMIT}`, {
      limit,
    });
  }

  return await bus.execute<ReadEventsResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ReadEvents',
      subscriptionId: subId,
      generation: expectedGeneration,
      afterSeq: afterSeq !== undefined ? afterSeq.toString() : null,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await resolveOwnedActiveSubscriptionAuth(tx.client, tx.companyId, tx.actor.principalId, subId),
    handler: async (tx) => {
      const subRes = await tx.client.query<RawSubscriptionRow>(
        `SELECT
           id, company_id, principal_id, purpose, scope_ref,
           generation, base_outbox_seq, acked_seq, status, version
         FROM opc.event_subscription
         WHERE company_id = $1 AND id = $2
         FOR SHARE`,
        [tx.companyId, subId],
      );
      const subRow = subRes.rows[0];
      if (subRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Event subscription not found or access denied');
      }
      if (subRow.status !== 'ACTIVE') {
        throw new OpcError('CONFLICT_CAS', `Event subscription is ${subRow.status}, not ACTIVE`, {
          status: subRow.status,
        });
      }
      const actualGen = parseSafeIntColumn(subRow.generation, 'event_subscription.generation');
      if (actualGen !== expectedGeneration) {
        throw new OpcError('CONFLICT_CAS', 'Event subscription generation mismatch', {
          expectedGeneration,
          actualGeneration: actualGen,
        });
      }

      const baseOutboxSeq = parseBigIntColumn(
        subRow.base_outbox_seq,
        'event_subscription.base_outbox_seq',
      );
      const ackedSeq = parseBigIntColumn(subRow.acked_seq, 'event_subscription.acked_seq');
      if (afterSeq !== undefined && afterSeq < baseOutboxSeq) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'afterSeq cannot precede subscription baseOutboxSeq',
          {
            afterSeq: afterSeq.toString(),
            baseOutboxSeq: baseOutboxSeq.toString(),
          },
        );
      }
      const effectiveAfter = afterSeq ?? ackedSeq;
      const latestVisibleSeq = tx.guard.eventSeq;

      const params: unknown[] = [
        tx.companyId,
        effectiveAfter.toString(),
        latestVisibleSeq.toString(),
        limit,
      ];
      const scopeClause =
        subRow.scope_ref === '*'
          ? ''
          : `AND (
               event_type = $5
               OR aggregate_type = $5
               OR aggregate_id = $5
               OR correlation_key = $5
               OR (aggregate_type || ':' || COALESCE(aggregate_id, '')) = $5
             )`;
      if (subRow.scope_ref !== '*') {
        params.push(subRow.scope_ref);
      }

      const eventsRes = await tx.client.query<RawOutboxRow>(
        `SELECT
           id,
           company_id,
           stream_sequence,
           event_type,
           correlation_key,
           aggregate_type,
           aggregate_id,
           causation_command_id,
           actor_principal_id,
           payload_json,
           created_at
         FROM opc.outbox_event
         WHERE company_id = $1
           AND stream_sequence > $2
           AND stream_sequence <= $3
           ${scopeClause}
         ORDER BY stream_sequence ASC
         LIMIT $4`,
        params,
      );

      const events: OutboxEventRecord[] = eventsRes.rows.map((row) => ({
        eventId: row.id,
        companyId: companyId(row.company_id),
        streamSequence: parseBigIntColumn(row.stream_sequence, 'outbox_event.stream_sequence').toString(),
        eventType: row.event_type,
        correlationKey: row.correlation_key,
        aggregateType: row.aggregate_type,
        aggregateId: row.aggregate_id,
        causationCommandId: row.causation_command_id,
        actorPrincipalId: row.actor_principal_id !== null ? principalId(row.actor_principal_id) : null,
        payload: row.payload_json,
        createdAtIso: parseTimestampColumn(row.created_at, 'outbox_event.created_at').iso,
      }));

      const subscription = mapSubscriptionRow(subRow, latestVisibleSeq);

      return {
        result: {
          subscription,
          events,
          latestVisibleSeq: latestVisibleSeq.toString(),
        },
        targetType: 'event_subscription',
        targetId: subId,
        auditSummary: `Read ${events.length} outbox events after seq ${effectiveAfter.toString()}`,
      };
    },
  });
}

export interface AckEventsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly subscriptionId: string;
  readonly generation: number;
  readonly ackedSeq: bigint | number | string;
  readonly expectedVersion?: number;
}

/**
 * Advances an active event subscription's `acked_seq` monotonically (`currentAckedSeq <= ackedSeq <= latestVisibleSeq`)
 * for matching `generation` and optional CAS `expectedVersion`.
 */
export async function ackEvents(
  bus: CommandBus,
  input: AckEventsInput,
): Promise<CommandExecutionResult<EventSubscriptionView>> {
  const subId = assertUuidString(input.subscriptionId, 'subscriptionId');
  const expectedGeneration = assertPositiveSafeInt(input.generation, 'generation');
  const requestedAckedSeq = parseNonNegativeBigIntInput(input.ackedSeq, 'ackedSeq');
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;

  return await bus.execute<EventSubscriptionView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'AckEvents',
      subscriptionId: subId,
      generation: expectedGeneration,
      ackedSeq: requestedAckedSeq.toString(),
      expectedVersion: expectedVersion ?? null,
    },
    resolveAuthContext: async (tx) =>
      await resolveOwnedActiveSubscriptionAuth(tx.client, tx.companyId, tx.actor.principalId, subId),
    handler: async (tx) => {
      const subRes = await tx.client.query<RawSubscriptionRow>(
        `SELECT
           id, company_id, principal_id, purpose, scope_ref,
           generation, base_outbox_seq, acked_seq, status, version
         FROM opc.event_subscription
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, subId],
      );
      const subRow = subRes.rows[0];
      if (subRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Event subscription not found or access denied');
      }
      if (subRow.status !== 'ACTIVE') {
        throw new OpcError('CONFLICT_CAS', `Event subscription is ${subRow.status}, not ACTIVE`, {
          status: subRow.status,
        });
      }

      const actualGen = parseSafeIntColumn(subRow.generation, 'event_subscription.generation');
      if (actualGen !== expectedGeneration) {
        throw new OpcError('CONFLICT_CAS', 'Event subscription generation mismatch', {
          expectedGeneration,
          actualGeneration: actualGen,
        });
      }

      const actualVersion = parseSafeIntColumn(subRow.version, 'event_subscription.version');
      if (expectedVersion !== undefined && actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Event subscription version mismatch', {
          expectedVersion,
          actualVersion,
        });
      }

      const currentAckedSeq = parseBigIntColumn(subRow.acked_seq, 'event_subscription.acked_seq');
      const latestVisibleSeq = tx.guard.eventSeq;

      if (requestedAckedSeq < currentAckedSeq) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'ackedSeq must be monotonically non-decreasing',
          {
            currentAckedSeq: currentAckedSeq.toString(),
            requestedAckedSeq: requestedAckedSeq.toString(),
          },
        );
      }

      if (requestedAckedSeq > latestVisibleSeq) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'ackedSeq cannot exceed latestVisibleSeq',
          {
            requestedAckedSeq: requestedAckedSeq.toString(),
            latestVisibleSeq: latestVisibleSeq.toString(),
          },
        );
      }

      if (requestedAckedSeq === currentAckedSeq) {
        const view = mapSubscriptionRow(subRow, latestVisibleSeq);
        return {
          result: view,
          targetType: 'event_subscription',
          targetId: subId,
          auditSummary: `Idempotent ack at seq ${requestedAckedSeq.toString()}`,
        };
      }

      const updatedRes = await tx.client.query<RawSubscriptionRow>(
        `UPDATE opc.event_subscription
         SET acked_seq = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING
           id, company_id, principal_id, purpose, scope_ref,
           generation, base_outbox_seq, acked_seq, status, version`,
        [tx.companyId, subId, requestedAckedSeq.toString(), actualVersion],
      );
      const updated = updatedRes.rows[0];
      if (updated === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Event subscription ack CAS update conflicted');
      }

      const view = mapSubscriptionRow(updated, latestVisibleSeq);
      return {
        result: view,
        targetType: 'event_subscription',
        targetId: subId,
        auditSummary: `Acked event subscription to seq ${requestedAckedSeq.toString()}`,
      };
    },
  });
}
