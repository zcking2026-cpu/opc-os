import { randomUUID } from 'node:crypto';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  type CompanyId,
  type PrincipalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PG_INT4_MAX = 2_147_483_647;

/**
 * Locked `opc.company_guard` row paired with authoritative PostgreSQL `clock_timestamp()`.
 */
export interface CompanyGuardRow {
  readonly companyId: CompanyId;
  readonly stopEpoch: number;
  readonly recoveryEpoch: number;
  readonly stopped: boolean;
  readonly requiresDrRearm: boolean;
  readonly drRequiredRecoveryEpoch: number | null;
  readonly fencedSourcePermanently: boolean;
  readonly drHandoverTargetId: string | null;
  readonly drHandoverCompleted: boolean;
  readonly eventSeq: bigint;
  readonly updatedAtIso: string;
  readonly nowMs: number;
  readonly nowIso: string;
}

/**
 * Input for appending an immutable event to `opc.outbox_event`.
 */
export interface OutboxEventInput {
  readonly eventId?: string;
  readonly companyId: CompanyId;
  readonly eventType: string;
  readonly correlationKey?: string | null;
  readonly aggregateType?: string;
  readonly aggregateId?: string | null;
  readonly causationCommandId?: string | null;
  readonly actorPrincipalId?: PrincipalId | null;
  readonly payload?: Record<string, unknown>;
}

/**
 * Input for appending an immutable audit entry to `opc.audit_log`.
 */
export interface AuditLogInput {
  readonly auditId?: string;
  readonly companyId: CompanyId;
  readonly principalId?: PrincipalId | null;
  readonly operation: string;
  readonly targetType: string;
  readonly targetId?: string | null;
  readonly commandReceiptId?: string | null;
  readonly decision?: 'ALLOW' | 'DENY';
  readonly reason?: string | null;
  readonly metadata?: Record<string, unknown>;
}

interface RawGuardRow {
  readonly company_id: string;
  readonly stop_epoch: string | number;
  readonly recovery_epoch: string | number;
  readonly stopped: boolean;
  readonly requires_dr_rearm: boolean;
  readonly dr_required_recovery_epoch: string | number | null;
  readonly fenced_source_permanently: boolean;
  readonly dr_handover_target_id: string | null;
  readonly dr_handover_completed: boolean;
  readonly event_seq: string | number;
  readonly updated_at: Date | string;
  readonly db_now: Date | string;
}

export function assertUuidString(value: string, field: string): string {
  if (typeof value !== 'string' || !UUID_REGEX.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid UUID`, { field, value });
  }
  return value;
}

export function assertNonEmptyText(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

export function assertNonNegativeSafeInt(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative safe integer`, {
      field,
      value,
    });
  }
  return value;
}

export function assertPositiveSafeInt(value: number, field: string): number {
  if (!Number.isInteger(value) || value < 1 || !Number.isSafeInteger(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a positive safe integer`, {
      field,
      value,
    });
  }
  return value;
}

export function assertNonNegativePgInt32(value: number, field: string): number {
  assertNonNegativeSafeInt(value, field);
  if (value > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds 32-bit integer maximum`, {
      field,
      value,
    });
  }
  return value;
}

export function parseBigIntColumn(value: string | number | bigint, field: string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid bigint column ${field}`, { field, value });
    }
    return BigInt(value);
  }
  try {
    return BigInt(value);
  } catch {
    throw new OpcError('VALIDATION_ERROR', `Invalid bigint column ${field}`, { field, value });
  }
}

export function parseSafeIntColumn(value: string | number | bigint, field: string): number {
  const big = parseBigIntColumn(value, field);
  if (big < BigInt(Number.MIN_SAFE_INTEGER) || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new OpcError('VALIDATION_ERROR', `Column ${field} exceeds JS safe integer range`, {
      field,
      value: big.toString(),
    });
  }
  return Number(big);
}

export function parseNonNegativeBigIntInput(
  value: bigint | number | string,
  field: string,
): bigint {
  let parsed: bigint;
  if (typeof value === 'bigint') {
    parsed = value;
  } else if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
      throw new OpcError('VALIDATION_ERROR', `${field} must be a finite integer`, { field, value });
    }
    parsed = BigInt(value);
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    parsed = BigInt(value.trim());
  } else {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative integer`, {
      field,
      value,
    });
  }
  if (parsed < 0n) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be non-negative`, {
      field,
      value: parsed.toString(),
    });
  }
  return parsed;
}

export function parseTimestampColumn(
  value: Date | string,
  field: string,
): { readonly ms: number; readonly iso: string } {
  const date = value instanceof Date ? value : new Date(value);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid timestamp in column ${field}`, { field });
  }
  return { ms, iso: date.toISOString() };
}

/**
 * Serializes a JSON-compatible object using strict RFC 8785 validation so `BigInt` or non-finite values fail closed.
 */
export function serializeJsonObject(
  value: Record<string, unknown>,
  field: string,
): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain object`, { field });
  }
  return canonicalizeJson(value);
}

/**
 * Acquires a row-level `FOR UPDATE` lock on `opc.company_guard` and reads authoritative PostgreSQL `clock_timestamp()`
 * strictly after the row lock is acquired (via a materialized CTE).
 * Throws opaque `NOT_FOUND_OR_FORBIDDEN` if the company guard does not exist.
 */
export async function lockCompanyGuard(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<CompanyGuardRow> {
  const validCompanyId = companyId(targetCompanyId);
  const res = await client.query<RawGuardRow>(
    `WITH locked AS MATERIALIZED (
       SELECT
         company_id,
         stop_epoch,
         recovery_epoch,
         stopped,
         requires_dr_rearm,
         dr_required_recovery_epoch,
         fenced_source_permanently,
         dr_handover_target_id,
         dr_handover_completed,
         event_seq,
         updated_at
       FROM opc.company_guard
       WHERE company_id = $1
       FOR UPDATE
     )
     SELECT locked.*, clock_timestamp() AS db_now
     FROM locked`,
    [validCompanyId],
  );

  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company not found or access denied');
  }

  const updatedAt = parseTimestampColumn(row.updated_at, 'company_guard.updated_at');
  const dbNow = parseTimestampColumn(row.db_now, 'db_now');

  return {
    companyId: companyId(row.company_id),
    stopEpoch: parseSafeIntColumn(row.stop_epoch, 'company_guard.stop_epoch'),
    recoveryEpoch: parseSafeIntColumn(row.recovery_epoch, 'company_guard.recovery_epoch'),
    stopped: row.stopped,
    requiresDrRearm: row.requires_dr_rearm === true,
    drRequiredRecoveryEpoch:
      row.dr_required_recovery_epoch !== null && row.dr_required_recovery_epoch !== undefined
        ? parseSafeIntColumn(
            row.dr_required_recovery_epoch,
            'company_guard.dr_required_recovery_epoch',
          )
        : null,
    fencedSourcePermanently: row.fenced_source_permanently === true,
    drHandoverTargetId:
      typeof row.dr_handover_target_id === 'string' && row.dr_handover_target_id.trim().length > 0
        ? row.dr_handover_target_id.trim()
        : null,
    drHandoverCompleted: row.dr_handover_completed === true,
    eventSeq: parseBigIntColumn(row.event_seq, 'company_guard.event_seq'),
    updatedAtIso: updatedAt.iso,
    nowMs: dbNow.ms,
    nowIso: dbNow.iso,
  };
}

/**
 * Atomically increments `opc.company_guard.event_seq` and inserts an immutable row into `opc.outbox_event`.
 * Caller must hold the transaction (and preferably the `company_guard` lock).
 */
export async function appendOutboxEvent(
  client: PoolClient,
  input: OutboxEventInput,
): Promise<{ readonly eventId: string; readonly streamSequence: bigint }> {
  const validCompanyId = companyId(input.companyId);
  const eventType = assertNonEmptyText(input.eventType, 'eventType');
  const eventId = input.eventId !== undefined ? assertUuidString(input.eventId, 'eventId') : randomUUID();
  const aggregateType =
    input.aggregateType !== undefined ? assertNonEmptyText(input.aggregateType, 'aggregateType') : 'company';
  const causationCommandId =
    input.causationCommandId !== undefined && input.causationCommandId !== null
      ? assertUuidString(input.causationCommandId, 'causationCommandId')
      : null;
  const actorPrincipalId =
    input.actorPrincipalId !== undefined && input.actorPrincipalId !== null
      ? assertUuidString(input.actorPrincipalId, 'actorPrincipalId')
      : null;
  const payloadJson = serializeJsonObject(input.payload ?? {}, 'outbox.payload');

  const seqRes = await client.query<{ readonly event_seq: string }>(
    `UPDATE opc.company_guard
     SET event_seq = event_seq + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1
     RETURNING event_seq`,
    [validCompanyId],
  );

  const seqRow = seqRes.rows[0];
  if (seqRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Company guard not found or access denied');
  }

  const streamSequence = parseBigIntColumn(seqRow.event_seq, 'company_guard.event_seq');

  await client.query(
    `INSERT INTO opc.outbox_event (
       company_id,
       id,
       stream_sequence,
       event_type,
       correlation_key,
       aggregate_type,
       aggregate_id,
       causation_command_id,
       actor_principal_id,
       payload_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      validCompanyId,
      eventId,
      streamSequence.toString(),
      eventType,
      input.correlationKey ?? null,
      aggregateType,
      input.aggregateId ?? null,
      causationCommandId,
      actorPrincipalId,
      payloadJson,
    ],
  );

  return { eventId, streamSequence };
}

/**
 * Inserts an immutable audit record into `opc.audit_log`.
 */
export async function appendAuditLog(
  client: PoolClient,
  input: AuditLogInput,
): Promise<string> {
  const validCompanyId = companyId(input.companyId);
  const auditId = input.auditId !== undefined ? assertUuidString(input.auditId, 'auditId') : randomUUID();
  const operation = assertNonEmptyText(input.operation, 'operation');
  const targetType = assertNonEmptyText(input.targetType, 'targetType');
  const principalIdValue =
    input.principalId !== undefined && input.principalId !== null
      ? assertUuidString(input.principalId, 'principalId')
      : null;
  const commandReceiptId =
    input.commandReceiptId !== undefined && input.commandReceiptId !== null
      ? assertUuidString(input.commandReceiptId, 'commandReceiptId')
      : null;
  const decision = input.decision ?? 'ALLOW';
  const metadataJson = serializeJsonObject(input.metadata ?? {}, 'audit.metadata');

  await client.query(
    `INSERT INTO opc.audit_log (
       company_id,
       id,
       principal_id,
       operation,
       target_type,
       target_id,
       command_receipt_id,
       decision,
       reason,
       metadata_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
    [
      validCompanyId,
      auditId,
      principalIdValue,
      operation,
      targetType,
      input.targetId ?? null,
      commandReceiptId,
      decision,
      input.reason ?? null,
      metadataJson,
    ],
  );

  return auditId;
}
