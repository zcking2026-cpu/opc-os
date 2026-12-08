import { randomUUID } from 'node:crypto';
import {
  assertEnvelopeConservation,
  delegateFromEnvelope,
  evaluateCommandAuthorization,
  moveHeldToRisk,
  releaseReservationFromEnvelope,
  reserveFromEnvelope,
  settleUsageOnEnvelope,
  type EnvelopeState,
} from '@opc/domain';
import {
  OpcError,
  companyId,
  envelopeId,
  leaseId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  runId,
  stepId,
  taskId,
  type CompanyId,
  type EnvelopeId,
  type LeaseId,
  type MicroUsd,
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
} from '../bus.js';
import {
  assertNonEmptyText,
  assertUuidString,
  parseBigIntColumn,
  parseNonNegativeBigIntInput,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
} from '../repositories/guard.js';

export type ReservationStatus = 'HELD' | 'AT_RISK' | 'SETTLED' | 'RELEASED';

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

export interface EnvelopeView {
  readonly envelopeId: EnvelopeId;
  readonly companyId: CompanyId;
  readonly accountId: string;
  readonly parentEnvelopeId: EnvelopeId | null;
  readonly ownerPrincipalId: PrincipalId | null;
  readonly orgId: OrgId | null;
  readonly label: string | null;
  readonly capMicroUsd: string;
  readonly freeMicroUsd: string;
  readonly delegatedMicroUsd: string;
  readonly heldMicroUsd: string;
  readonly riskMicroUsd: string;
  readonly actualMicroUsd: string;
  readonly netOverspendMicroUsd: string;
  readonly frozen: boolean;
  readonly closed: boolean;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface BudgetAccountView {
  readonly accountId: string;
  readonly companyId: CompanyId;
  readonly name: string;
  readonly currency: string;
  readonly totalCapMicroUsd: string;
  readonly allocatedMicroUsd: string;
  readonly totalNetOverspendMicroUsd: string;
  readonly availableMicroUsd: string;
  readonly frozen: boolean;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface OpenEnvelopeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly envelopeId?: EnvelopeId;
  readonly accountId: string;
  readonly parentEnvelopeId?: EnvelopeId | null;
  readonly ownerPrincipalId?: PrincipalId | null;
  readonly orgId?: OrgId | null;
  readonly label?: string | null;
  readonly capMicroUsd: MicroUsd;
}

export interface DelegateEnvelopeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly childEnvelopeId?: EnvelopeId;
  readonly parentEnvelopeId: EnvelopeId;
  readonly ownerPrincipalId?: PrincipalId | null;
  readonly orgId?: OrgId | null;
  readonly label?: string | null;
  readonly amountMicroUsd: MicroUsd;
}

export interface ReserveBudgetTxInput {
  readonly companyId: CompanyId;
  readonly envelopeId: EnvelopeId;
  readonly amountMicroUsd: MicroUsd;
  readonly reservationId?: string;
  readonly principalId?: PrincipalId | null;
  readonly taskId?: TaskId | null;
  readonly stepId?: StepId | null;
}

export interface ReserveBudgetInput extends ReserveBudgetTxInput {
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly leaseId?: LeaseId | undefined;
  readonly fencingEpoch?: number | bigint | undefined;
}

export interface ReserveBudgetResult {
  readonly reservationId: string;
  readonly companyId: CompanyId;
  readonly envelopeId: EnvelopeId;
  readonly principalId: PrincipalId | null;
  readonly taskId: TaskId | null;
  readonly stepId: StepId | null;
  readonly originalAmountMicroUsd: string;
  readonly heldMicroUsd: string;
  readonly riskMicroUsd: string;
  readonly settledAmountMicroUsd: string;
  readonly releasedAmountMicroUsd: string;
  readonly status: ReservationStatus;
  readonly version: number;
  readonly envelope: EnvelopeView;
}

export interface ReserveBudgetTxResult {
  readonly result: ReserveBudgetResult;
  readonly events: readonly CommandOutboxEventInput[];
}

export interface ReleaseReservationTxInput {
  readonly companyId: CompanyId;
  readonly reservationId: string;
  readonly amountMicroUsd?: MicroUsd;
}

export interface ReleaseReservationInput extends ReleaseReservationTxInput {
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
}

export interface ReservationMutationResult {
  readonly reservationId: string;
  readonly companyId: CompanyId;
  readonly envelopeId: EnvelopeId;
  readonly originalAmountMicroUsd: string;
  readonly heldMicroUsd: string;
  readonly riskMicroUsd: string;
  readonly settledAmountMicroUsd: string;
  readonly releasedAmountMicroUsd: string;
  readonly status: ReservationStatus;
  readonly version: number;
  readonly envelope: EnvelopeView;
}

export interface ReservationMutationTxResult {
  readonly result: ReservationMutationResult;
  readonly events: readonly CommandOutboxEventInput[];
}

export interface MoveReservationToRiskTxInput {
  readonly companyId: CompanyId;
  readonly reservationId: string;
  readonly amountMicroUsd?: MicroUsd;
}

export interface MoveReservationToRiskInput extends MoveReservationToRiskTxInput {
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
}

export interface ReconcileRiskReservationTxInput {
  readonly companyId: CompanyId;
  readonly reservationId: string;
  readonly amountMicroUsd?: MicroUsd;
}

export interface SettleUsageInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly usageEntryId?: string;
  readonly envelopeId: EnvelopeId;
  readonly reservationId?: string | null;
  readonly providerAccount: string;
  readonly billLine: string;
  readonly amountMicroUsd: MicroUsd;
  readonly reservedToConsumeMicroUsd?: MicroUsd;
  readonly correctionOf?: string | null;
  readonly inputTokens?: bigint | number | string | null;
  readonly outputTokens?: bigint | number | string | null;
  readonly modelName?: string | null;
  readonly taskId?: TaskId | null;
  readonly stepId?: StepId | null;
  readonly runId?: RunId | null | undefined;
  readonly principalId?: PrincipalId | null;
  readonly businessScope?: string | null;
  readonly executedReleaseHash?: string | null | undefined;
  readonly metadata?: Record<string, unknown>;
}

export interface SettleUsageResult {
  readonly usageEntryId: string;
  readonly companyId: CompanyId;
  readonly envelopeId: EnvelopeId;
  readonly reservationId: string | null;
  readonly reservationStatus: ReservationStatus | null;
  readonly providerAccount: string;
  readonly billLine: string;
  readonly amountMicroUsd: string;
  readonly correctionOf: string | null;
  readonly inputTokens: string | null;
  readonly outputTokens: string | null;
  readonly modelName: string | null;
  readonly businessScope: string | null;
  readonly executedReleaseHash: string | null;
  readonly envelope: EnvelopeView;
  readonly accountFrozen: boolean;
}

export interface GetBudgetAccountInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly accountId: string;
}

export interface GetEnvelopeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly envelopeId: EnvelopeId;
}

export interface ListEnvelopesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly accountId?: string;
}

interface RawBudgetAccountRow {
  readonly company_id: string;
  readonly id: string;
  readonly name: string;
  readonly currency: string;
  readonly total_cap: string | number;
  readonly allocated: string | number;
  readonly frozen: boolean;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawEnvelopeRow {
  readonly company_id: string;
  readonly id: string;
  readonly account_id: string;
  readonly parent_envelope_id: string | null;
  readonly owner_principal_id: string | null;
  readonly org_id: string | null;
  readonly label: string | null;
  readonly cap: string | number;
  readonly free: string | number;
  readonly delegated: string | number;
  readonly held: string | number;
  readonly risk: string | number;
  readonly actual: string | number;
  readonly net_overspend: string | number;
  readonly frozen: boolean;
  readonly closed: boolean;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawReservationRow {
  readonly company_id: string;
  readonly id: string;
  readonly envelope_id: string;
  readonly principal_id: string | null;
  readonly task_id: string | null;
  readonly step_id: string | null;
  readonly original_amount: string | number;
  readonly held: string | number;
  readonly risk: string | number;
  readonly settled_amount: string | number;
  readonly released_amount: string | number;
  readonly status: ReservationStatus;
  readonly version: string | number;
}

interface RawUsageEntryRow {
  readonly id: string;
  readonly company_id: string;
  readonly envelope_id: string;
  readonly reservation_id: string | null;
  readonly provider_account: string;
  readonly bill_line: string;
  readonly amount: string | number;
}

const ENVELOPE_COLUMNS = `
  company_id, id, account_id, parent_envelope_id, owner_principal_id, org_id, label,
  cap, free, delegated, held, risk, actual, net_overspend, frozen, closed,
  version, created_at, updated_at
`;

const RESERVATION_COLUMNS = `
  company_id, id, envelope_id, principal_id, task_id, step_id,
  original_amount, held, risk, settled_amount, released_amount, status, version
`;

function toEnvelopeState(row: RawEnvelopeRow): EnvelopeState {
  const state: EnvelopeState = {
    cap: microUsd(parseBigIntColumn(row.cap, 'envelope.cap')),
    free: microUsd(parseBigIntColumn(row.free, 'envelope.free')),
    delegated: microUsd(parseBigIntColumn(row.delegated, 'envelope.delegated')),
    held: microUsd(parseBigIntColumn(row.held, 'envelope.held')),
    risk: microUsd(parseBigIntColumn(row.risk, 'envelope.risk')),
    actual: microUsd(parseBigIntColumn(row.actual, 'envelope.actual')),
    netOverspend: microUsd(parseBigIntColumn(row.net_overspend, 'envelope.net_overspend')),
    frozen: row.frozen,
    closed: row.closed,
  };
  assertEnvelopeConservation(state);
  return state;
}

function mapEnvelopeRow(row: RawEnvelopeRow): EnvelopeView {
  return {
    envelopeId: envelopeId(row.id),
    companyId: companyId(row.company_id),
    accountId: row.account_id,
    parentEnvelopeId: row.parent_envelope_id !== null ? envelopeId(row.parent_envelope_id) : null,
    ownerPrincipalId: row.owner_principal_id !== null ? principalId(row.owner_principal_id) : null,
    orgId: row.org_id !== null ? orgId(row.org_id) : null,
    label: row.label,
    capMicroUsd: parseBigIntColumn(row.cap, 'envelope.cap').toString(),
    freeMicroUsd: parseBigIntColumn(row.free, 'envelope.free').toString(),
    delegatedMicroUsd: parseBigIntColumn(row.delegated, 'envelope.delegated').toString(),
    heldMicroUsd: parseBigIntColumn(row.held, 'envelope.held').toString(),
    riskMicroUsd: parseBigIntColumn(row.risk, 'envelope.risk').toString(),
    actualMicroUsd: parseBigIntColumn(row.actual, 'envelope.actual').toString(),
    netOverspendMicroUsd: parseBigIntColumn(row.net_overspend, 'envelope.net_overspend').toString(),
    frozen: row.frozen,
    closed: row.closed,
    version: parseSafeIntColumn(row.version, 'envelope.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'envelope.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'envelope.updated_at').iso,
  };
}

function mapReservationMutationResult(
  row: RawReservationRow,
  envelope: EnvelopeView,
): ReservationMutationResult {
  return {
    reservationId: row.id,
    companyId: companyId(row.company_id),
    envelopeId: envelopeId(row.envelope_id),
    originalAmountMicroUsd: parseBigIntColumn(
      row.original_amount,
      'reservation.original_amount',
    ).toString(),
    heldMicroUsd: parseBigIntColumn(row.held, 'reservation.held').toString(),
    riskMicroUsd: parseBigIntColumn(row.risk, 'reservation.risk').toString(),
    settledAmountMicroUsd: parseBigIntColumn(
      row.settled_amount,
      'reservation.settled_amount',
    ).toString(),
    releasedAmountMicroUsd: parseBigIntColumn(
      row.released_amount,
      'reservation.released_amount',
    ).toString(),
    status: row.status,
    version: parseSafeIntColumn(row.version, 'reservation.version'),
    envelope,
  };
}

async function collectNestedCompanyIdsForRefs(
  client: PoolClient,
  refs: readonly {
    readonly table:
      | 'opc.budget_account'
      | 'opc.envelope'
      | 'opc.reservation'
      | 'opc.usage_entry'
      | 'opc.principal'
      | 'opc.organization'
      | 'opc.task'
      | 'opc.step'
      | 'opc.run'
      | 'opc.lease';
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

async function ensureReferencedEntitiesExistInCompany(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly {
    readonly table: 'opc.principal' | 'opc.organization' | 'opc.task' | 'opc.step' | 'opc.run';
    readonly id: string | null;
    readonly label: string;
  }[],
): Promise<void> {
  for (const ref of refs) {
    if (ref.id === null) {
      continue;
    }
    const res = await client.query<{ readonly id: string }>(
      `SELECT id FROM ${ref.table} WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, ref.id],
    );
    if (res.rows[0] === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${ref.label} not found or access denied`);
    }
  }
}

async function lockBudgetAccountForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  accountId: string,
): Promise<RawBudgetAccountRow> {
  const res = await client.query<RawBudgetAccountRow>(
    `SELECT company_id, id, name, currency, total_cap, allocated, frozen, version, created_at, updated_at
     FROM opc.budget_account
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, accountId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget account not found or access denied');
  }
  return row;
}

async function lockEnvelopeForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetEnvelopeId: EnvelopeId,
): Promise<RawEnvelopeRow> {
  const res = await client.query<RawEnvelopeRow>(
    `SELECT ${ENVELOPE_COLUMNS}
     FROM opc.envelope
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, targetEnvelopeId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget envelope not found or access denied');
  }
  return row;
}

async function persistEnvelopeState(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetEnvelopeId: EnvelopeId,
  nextState: EnvelopeState,
): Promise<RawEnvelopeRow> {
  assertEnvelopeConservation(nextState);
  const res = await client.query<RawEnvelopeRow>(
    `UPDATE opc.envelope
     SET free = $3,
         delegated = $4,
         held = $5,
         risk = $6,
         actual = $7,
         net_overspend = $8,
         frozen = $9,
         closed = $10,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2
     RETURNING ${ENVELOPE_COLUMNS}`,
    [
      targetCompanyId,
      targetEnvelopeId,
      nextState.free.toString(),
      nextState.delegated.toString(),
      nextState.held.toString(),
      nextState.risk.toString(),
      nextState.actual.toString(),
      nextState.netOverspend.toString(),
      nextState.frozen,
      nextState.closed,
    ],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget envelope not found or access denied');
  }
  return row;
}

async function sumAccountNetOverspend(
  client: PoolClient,
  targetCompanyId: CompanyId,
  accountId: string,
): Promise<bigint> {
  const res = await client.query<{ readonly total_overspend: string | number }>(
    `SELECT COALESCE(SUM(net_overspend), 0) AS total_overspend
     FROM opc.envelope
     WHERE company_id = $1 AND account_id = $2`,
    [targetCompanyId, accountId],
  );
  return parseBigIntColumn(res.rows[0]?.total_overspend ?? 0, 'envelope.total_net_overspend');
}

export async function delegateEnvelopeInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly childEnvelopeId: EnvelopeId;
    readonly parentEnvelopeId: EnvelopeId;
    readonly ownerPrincipalId: PrincipalId | null;
    readonly orgId: OrgId | null;
    readonly label: string | null;
    readonly amountMicroUsd: MicroUsd;
    readonly expectedAccountId?: string;
  },
): Promise<{
  readonly child: EnvelopeView;
  readonly parent: EnvelopeView;
  readonly events: readonly CommandOutboxEventInput[];
}> {
  await ensureReferencedEntitiesExistInCompany(client, params.companyId, [
    { table: 'opc.principal', id: params.ownerPrincipalId, label: 'Owner principal' },
    { table: 'opc.organization', id: params.orgId, label: 'Organization' },
  ]);

  // Non-locking lookup of parent account_id to preserve canonical lock order: budget_account -> envelope.
  const parentLookup = await client.query<{ readonly account_id: string }>(
    'SELECT account_id FROM opc.envelope WHERE company_id = $1 AND id = $2',
    [params.companyId, params.parentEnvelopeId],
  );
  const parentRef = parentLookup.rows[0];
  if (parentRef === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget envelope not found or access denied');
  }
  if (params.expectedAccountId !== undefined && parentRef.account_id !== params.expectedAccountId) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Parent envelope does not belong to specified budget account',
      {
        expectedAccountId: params.expectedAccountId,
        actualAccountId: parentRef.account_id,
      },
    );
  }

  const accountRow = await lockBudgetAccountForUpdate(client, params.companyId, parentRef.account_id);
  if (accountRow.frozen) {
    throw new OpcError('BUDGET_EXCEEDED', 'Cannot delegate on a frozen budget account', {
      accountId: parentRef.account_id,
      parentEnvelopeId: params.parentEnvelopeId,
    });
  }

  const parentRow = await lockEnvelopeForUpdate(client, params.companyId, params.parentEnvelopeId);
  if (parentRow.account_id !== parentRef.account_id) {
    throw new OpcError('CONFLICT_CAS', 'Parent envelope account changed concurrently');
  }

  const dupCheck = await client.query<{ readonly id: string }>(
    'SELECT id FROM opc.envelope WHERE id = $1',
    [params.childEnvelopeId],
  );
  if (dupCheck.rows.length > 0) {
    throw new OpcError('CONFLICT_CAS', 'Envelope ID already exists', {
      envelopeId: params.childEnvelopeId,
    });
  }

  const parentState = toEnvelopeState(parentRow);
  const nextParentState = delegateFromEnvelope(parentState, params.amountMicroUsd);
  const updatedParentRow = await persistEnvelopeState(
    client,
    params.companyId,
    params.parentEnvelopeId,
    nextParentState,
  );

  const insertedRes = await client.query<RawEnvelopeRow>(
    `INSERT INTO opc.envelope (
       company_id, id, account_id, parent_envelope_id, owner_principal_id, org_id, label,
       cap, free, delegated, held, risk, actual, net_overspend, frozen, closed
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, 0, 0, 0, 0, 0, false, false)
     RETURNING ${ENVELOPE_COLUMNS}`,
    [
      params.companyId,
      params.childEnvelopeId,
      parentRow.account_id,
      params.parentEnvelopeId,
      params.ownerPrincipalId,
      params.orgId,
      params.label,
      params.amountMicroUsd.toString(),
    ],
  );
  const childView = mapEnvelopeRow(insertedRes.rows[0]!);
  const parentView = mapEnvelopeRow(updatedParentRow);

  return {
    child: childView,
    parent: parentView,
    events: [
      {
        eventType: 'budget.envelope_delegated',
        aggregateType: 'envelope',
        aggregateId: childView.envelopeId,
        correlationKey: childView.envelopeId,
        payload: {
          envelopeId: childView.envelopeId,
          parentEnvelopeId: params.parentEnvelopeId,
          accountId: parentRow.account_id,
          amountMicroUsd: params.amountMicroUsd.toString(),
          parentFreeMicroUsd: parentView.freeMicroUsd,
          parentDelegatedMicroUsd: parentView.delegatedMicroUsd,
        },
      },
    ],
  };
}

/**
 * Opens a root budget envelope under `opc.budget_account` (incrementing `allocated`)
 * or delegates a child envelope when `parentEnvelopeId` is provided without double-counting `budget_account`.
 */
export async function openEnvelope(
  bus: CommandBus,
  input: OpenEnvelopeInput,
): Promise<CommandExecutionResult<EnvelopeView>> {
  const targetEnvelopeId =
    input.envelopeId !== undefined ? envelopeId(input.envelopeId) : envelopeId(randomUUID());
  const accountId = assertUuidString(input.accountId, 'accountId');
  const parentEnvId =
    input.parentEnvelopeId !== undefined && input.parentEnvelopeId !== null
      ? envelopeId(input.parentEnvelopeId)
      : null;
  const ownerPrincipalId =
    input.ownerPrincipalId !== undefined && input.ownerPrincipalId !== null
      ? principalId(input.ownerPrincipalId)
      : null;
  const targetOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : null;
  const label =
    input.label !== undefined && input.label !== null
      ? assertNonEmptyText(input.label, 'label')
      : null;
  const cap = nonNegativeMicroUsd(input.capMicroUsd);

  return await bus.execute<EnvelopeView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'open_envelope',
      envelopeId: targetEnvelopeId,
      accountId,
      parentEnvelopeId: parentEnvId,
      ownerPrincipalId,
      orgId: targetOrgId,
      label,
      capMicroUsd: cap.toString(),
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIdsForRefs(tx.client, [
        { table: 'opc.budget_account', id: accountId },
        { table: 'opc.envelope', id: parentEnvId },
        { table: 'opc.principal', id: ownerPrincipalId },
        { table: 'opc.organization', id: targetOrgId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      if (parentEnvId !== null) {
        const delegated = await delegateEnvelopeInTx(tx.client, {
          companyId: tx.companyId,
          childEnvelopeId: targetEnvelopeId,
          parentEnvelopeId: parentEnvId,
          ownerPrincipalId,
          orgId: targetOrgId,
          label,
          amountMicroUsd: cap,
          expectedAccountId: accountId,
        });
        return {
          result: delegated.child,
          targetType: 'envelope',
          targetId: delegated.child.envelopeId,
          auditSummary: `Opened child envelope ${delegated.child.envelopeId} under ${parentEnvId}`,
          events: delegated.events,
        };
      }

      const accountRow = await lockBudgetAccountForUpdate(tx.client, tx.companyId, accountId);
      await ensureReferencedEntitiesExistInCompany(tx.client, tx.companyId, [
        { table: 'opc.principal', id: ownerPrincipalId, label: 'Owner principal' },
        { table: 'opc.organization', id: targetOrgId, label: 'Organization' },
      ]);

      const dupCheck = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.envelope WHERE id = $1',
        [targetEnvelopeId],
      );
      if (dupCheck.rows.length > 0) {
        throw new OpcError('CONFLICT_CAS', 'Envelope ID already exists', {
          envelopeId: targetEnvelopeId,
        });
      }

      if (accountRow.frozen) {
        throw new OpcError('BUDGET_EXCEEDED', 'Cannot open envelope on a frozen budget account', {
          accountId,
        });
      }

      const totalCap = parseBigIntColumn(accountRow.total_cap, 'budget_account.total_cap');
      const allocated = parseBigIntColumn(accountRow.allocated, 'budget_account.allocated');
      const totalOverspend = await sumAccountNetOverspend(tx.client, tx.companyId, accountId);
      const available = totalCap - allocated - totalOverspend;

      if (cap > available) {
        throw new OpcError('BUDGET_EXCEEDED', 'Insufficient free capacity on budget account', {
          accountId,
          requestedCap: cap.toString(),
          available: (available > 0n ? available : 0n).toString(),
        });
      }

      await tx.client.query(
        `UPDATE opc.budget_account
         SET allocated = allocated + $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, accountId, cap.toString()],
      );

      const insertedRes = await tx.client.query<RawEnvelopeRow>(
        `INSERT INTO opc.envelope (
           company_id, id, account_id, parent_envelope_id, owner_principal_id, org_id, label,
           cap, free, delegated, held, risk, actual, net_overspend, frozen, closed
         ) VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $7, 0, 0, 0, 0, 0, false, false)
         RETURNING ${ENVELOPE_COLUMNS}`,
        [
          tx.companyId,
          targetEnvelopeId,
          accountId,
          ownerPrincipalId,
          targetOrgId,
          label,
          cap.toString(),
        ],
      );
      const envView = mapEnvelopeRow(insertedRes.rows[0]!);

      return {
        result: envView,
        targetType: 'envelope',
        targetId: envView.envelopeId,
        auditSummary: `Opened root envelope ${envView.envelopeId} with cap ${cap.toString()}`,
        events: [
          {
            eventType: 'budget.envelope_opened',
            aggregateType: 'envelope',
            aggregateId: envView.envelopeId,
            correlationKey: envView.envelopeId,
            payload: {
              envelopeId: envView.envelopeId,
              accountId,
              capMicroUsd: cap.toString(),
              ownerPrincipalId,
              orgId: targetOrgId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Atomically delegates `amountMicroUsd` from a parent envelope's `free` into `delegated`
 * and creates a child `opc.envelope` sharing `account_id` without double-counting `budget_account`.
 */
export async function delegateEnvelope(
  bus: CommandBus,
  input: DelegateEnvelopeInput,
): Promise<CommandExecutionResult<EnvelopeView>> {
  const childId =
    input.childEnvelopeId !== undefined
      ? envelopeId(input.childEnvelopeId)
      : envelopeId(randomUUID());
  const parentEnvId = envelopeId(input.parentEnvelopeId);
  const ownerPrincipalId =
    input.ownerPrincipalId !== undefined && input.ownerPrincipalId !== null
      ? principalId(input.ownerPrincipalId)
      : null;
  const targetOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : null;
  const label =
    input.label !== undefined && input.label !== null
      ? assertNonEmptyText(input.label, 'label')
      : null;
  const amount = nonNegativeMicroUsd(input.amountMicroUsd);

  return await bus.execute<EnvelopeView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'delegate_envelope',
      childEnvelopeId: childId,
      parentEnvelopeId: parentEnvId,
      ownerPrincipalId,
      orgId: targetOrgId,
      label,
      amountMicroUsd: amount.toString(),
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIdsForRefs(tx.client, [
        { table: 'opc.envelope', id: parentEnvId },
        { table: 'opc.principal', id: ownerPrincipalId },
        { table: 'opc.organization', id: targetOrgId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      const delegated = await delegateEnvelopeInTx(tx.client, {
        companyId: tx.companyId,
        childEnvelopeId: childId,
        parentEnvelopeId: parentEnvId,
        ownerPrincipalId,
        orgId: targetOrgId,
        label,
        amountMicroUsd: amount,
      });
      return {
        result: delegated.child,
        targetType: 'envelope',
        targetId: delegated.child.envelopeId,
        auditSummary: `Delegated ${amount.toString()} from ${parentEnvId} to ${childId}`,
        events: delegated.events,
      };
    },
  });
}

/**
 * In-transaction helper that locks `budget_account -> envelope`, validates conservation and free funds,
 * reserves `amountMicroUsd` (`free -> held`), and inserts an `opc.reservation` (`HELD`).
 */
export async function reserveBudgetInTx(
  client: PoolClient,
  input: ReserveBudgetTxInput,
): Promise<ReserveBudgetTxResult> {
  const validCompanyId = companyId(input.companyId);
  const validEnvelopeId = envelopeId(input.envelopeId);
  const amount = nonNegativeMicroUsd(input.amountMicroUsd);
  const reservationId =
    input.reservationId !== undefined
      ? assertUuidString(input.reservationId, 'reservationId')
      : randomUUID();
  const resPrincipalId =
    input.principalId !== undefined && input.principalId !== null
      ? principalId(input.principalId)
      : null;
  const resTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  const resStepId =
    input.stepId !== undefined && input.stepId !== null ? stepId(input.stepId) : null;

  await ensureReferencedEntitiesExistInCompany(client, validCompanyId, [
    { table: 'opc.principal', id: resPrincipalId, label: 'Reservation principal' },
    { table: 'opc.task', id: resTaskId, label: 'Task' },
    { table: 'opc.step', id: resStepId, label: 'Step' },
  ]);

  const acctLookup = await client.query<{ readonly account_id: string }>(
    'SELECT account_id FROM opc.envelope WHERE company_id = $1 AND id = $2',
    [validCompanyId, validEnvelopeId],
  );
  const acctRef = acctLookup.rows[0];
  if (acctRef === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget envelope not found or access denied');
  }

  const accountRow = await lockBudgetAccountForUpdate(client, validCompanyId, acctRef.account_id);
  const envRow = await lockEnvelopeForUpdate(client, validCompanyId, validEnvelopeId);

  if (accountRow.frozen) {
    throw new OpcError('BUDGET_EXCEEDED', 'Cannot reserve on a frozen budget account', {
      accountId: acctRef.account_id,
      envelopeId: validEnvelopeId,
    });
  }

  const dupRes = await client.query<{ readonly id: string }>(
    'SELECT id FROM opc.reservation WHERE id = $1',
    [reservationId],
  );
  if (dupRes.rows.length > 0) {
    throw new OpcError('CONFLICT_CAS', 'Reservation ID already exists', { reservationId });
  }

  const envState = toEnvelopeState(envRow);
  const nextEnvState = reserveFromEnvelope(envState, amount);
  const updatedEnvRow = await persistEnvelopeState(
    client,
    validCompanyId,
    validEnvelopeId,
    nextEnvState,
  );
  const envView = mapEnvelopeRow(updatedEnvRow);

  const insertedRes = await client.query<RawReservationRow>(
    `INSERT INTO opc.reservation (
       company_id, id, envelope_id, principal_id, task_id, step_id,
       original_amount, held, risk, settled_amount, released_amount, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0, 0, 0, 'HELD')
     RETURNING ${RESERVATION_COLUMNS}`,
    [
      validCompanyId,
      reservationId,
      validEnvelopeId,
      resPrincipalId,
      resTaskId,
      resStepId,
      amount.toString(),
    ],
  );
  const resRow = insertedRes.rows[0]!;

  return {
    result: {
      reservationId: resRow.id,
      companyId: validCompanyId,
      envelopeId: validEnvelopeId,
      principalId: resRow.principal_id !== null ? principalId(resRow.principal_id) : null,
      taskId: resRow.task_id !== null ? taskId(resRow.task_id) : null,
      stepId: resRow.step_id !== null ? stepId(resRow.step_id) : null,
      originalAmountMicroUsd: parseBigIntColumn(
        resRow.original_amount,
        'reservation.original_amount',
      ).toString(),
      heldMicroUsd: parseBigIntColumn(resRow.held, 'reservation.held').toString(),
      riskMicroUsd: parseBigIntColumn(resRow.risk, 'reservation.risk').toString(),
      settledAmountMicroUsd: parseBigIntColumn(
        resRow.settled_amount,
        'reservation.settled_amount',
      ).toString(),
      releasedAmountMicroUsd: parseBigIntColumn(
        resRow.released_amount,
        'reservation.released_amount',
      ).toString(),
      status: resRow.status,
      version: parseSafeIntColumn(resRow.version, 'reservation.version'),
      envelope: envView,
    },
    events: [
      {
        eventType: 'budget.reserved',
        aggregateType: 'reservation',
        aggregateId: reservationId,
        correlationKey: validEnvelopeId,
        payload: {
          reservationId,
          envelopeId: validEnvelopeId,
          amountMicroUsd: amount.toString(),
          envelopeFreeMicroUsd: envView.freeMicroUsd,
          envelopeHeldMicroUsd: envView.heldMicroUsd,
        },
      },
    ],
  };
}

/**
 * Reserves `amountMicroUsd` from an envelope's `free` bucket via `CommandBus`.
 */
export async function reserveBudget(
  bus: CommandBus,
  input: ReserveBudgetInput,
): Promise<CommandExecutionResult<ReserveBudgetResult>> {
  const targetEnvelopeId = envelopeId(input.envelopeId);
  const amount = nonNegativeMicroUsd(input.amountMicroUsd);
  const reservationId =
    input.reservationId !== undefined
      ? assertUuidString(input.reservationId, 'reservationId')
      : undefined;
  const resPrincipalId =
    input.principalId !== undefined && input.principalId !== null
      ? principalId(input.principalId)
      : null;
  const resTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  const resStepId =
    input.stepId !== undefined && input.stepId !== null ? stepId(input.stepId) : null;

  const hasLeaseId = input.leaseId !== undefined;
  const hasFencingEpoch = input.fencingEpoch !== undefined;
  if (hasLeaseId !== hasFencingEpoch) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'leaseId and fencingEpoch must be provided together when lease-fencing a budget reservation',
    );
  }
  const targetLeaseId: LeaseId | null = hasLeaseId ? leaseId(input.leaseId!) : null;
  let validFencingEpoch: bigint | null = null;
  if (hasFencingEpoch) {
    const rawEpoch = input.fencingEpoch!;
    if (typeof rawEpoch === 'number') {
      if (!Number.isInteger(rawEpoch) || !Number.isSafeInteger(rawEpoch) || rawEpoch < 1) {
        throw new OpcError('VALIDATION_ERROR', 'fencingEpoch must be a positive integer', {
          field: 'fencingEpoch',
          value: rawEpoch,
        });
      }
      validFencingEpoch = BigInt(rawEpoch);
    } else if (typeof rawEpoch === 'bigint') {
      if (rawEpoch < 1n || rawEpoch > 9_223_372_036_854_775_807n) {
        throw new OpcError('VALIDATION_ERROR', 'fencingEpoch must be a positive 64-bit integer', {
          field: 'fencingEpoch',
          value: rawEpoch.toString(),
        });
      }
      validFencingEpoch = rawEpoch;
    } else {
      throw new OpcError('VALIDATION_ERROR', 'fencingEpoch must be a positive integer', {
        field: 'fencingEpoch',
      });
    }
  }

  return await bus.execute<ReserveBudgetResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'reserve_budget',
      reservationId: reservationId ?? null,
      envelopeId: targetEnvelopeId,
      amountMicroUsd: amount.toString(),
      principalId: resPrincipalId,
      taskId: resTaskId,
      stepId: resStepId,
      ...(targetLeaseId !== null && validFencingEpoch !== null
        ? {
            leaseId: targetLeaseId,
            fencingEpoch: validFencingEpoch.toString(),
          }
        : {}),
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIdsForRefs(tx.client, [
        { table: 'opc.envelope', id: targetEnvelopeId },
        { table: 'opc.principal', id: resPrincipalId },
        { table: 'opc.task', id: resTaskId },
        { table: 'opc.step', id: resStepId },
        { table: 'opc.lease', id: targetLeaseId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      const reconciledEvents: CommandOutboxEventInput[] = [];
      const reconciledReservationIds: string[] = [];

      if (targetLeaseId !== null && validFencingEpoch !== null) {
        if (resTaskId === null || resStepId === null || resPrincipalId === null) {
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            'Budget reservation requires an active, matching worker lease with current fencing epoch',
          );
        }
        // Canonical lock order: company_guard (held by CommandBus) -> step -> lease -> budget_account (ASC) -> envelope (ASC) -> reservation (ASC).
        const stepRow = (
          await tx.client.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.step
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, resStepId],
          )
        ).rows[0];
        const leaseRow = (
          await tx.client.query<{
            readonly company_id: string;
            readonly task_id: string;
            readonly step_id: string;
            readonly worker_principal_id: string;
            readonly epoch: string | number;
            readonly stop_epoch: string | number;
            readonly recovery_epoch: string | number;
            readonly active: boolean;
            readonly revoked: boolean;
            readonly is_live: boolean;
          }>(
            `SELECT
               company_id,
               task_id,
               step_id,
               worker_principal_id,
               epoch,
               stop_epoch,
               recovery_epoch,
               active,
               revoked,
               (expires_at > clock_timestamp()) AS is_live
             FROM opc.lease
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetLeaseId],
          )
        ).rows[0];

        if (stepRow === undefined || leaseRow === undefined) {
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            'Budget reservation requires an active, matching worker lease with current fencing epoch',
          );
        }
        const stepEpoch = parseBigIntColumn(stepRow.epoch, 'step.epoch');
        const leaseEpoch = parseBigIntColumn(leaseRow.epoch, 'lease.epoch');
        const leaseStopEpoch = parseSafeIntColumn(leaseRow.stop_epoch, 'lease.stop_epoch');
        const leaseRecoveryEpoch = parseSafeIntColumn(
          leaseRow.recovery_epoch,
          'lease.recovery_epoch',
        );
        if (
          leaseRow.company_id !== tx.companyId ||
          leaseRow.task_id !== resTaskId ||
          leaseRow.step_id !== resStepId ||
          leaseRow.worker_principal_id !== resPrincipalId ||
          !leaseRow.active ||
          leaseRow.revoked ||
          !leaseRow.is_live ||
          leaseEpoch !== validFencingEpoch ||
          stepEpoch !== validFencingEpoch ||
          leaseStopEpoch !== tx.guard.stopEpoch ||
          leaseRecoveryEpoch !== tx.guard.recoveryEpoch
        ) {
          throw new OpcError(
            'FENCING_EPOCH_STALE',
            'Budget reservation requires an active, matching worker lease with current fencing epoch',
          );
        }

        // Audit 5-III F-010: Transactionally reconcile any superseded lease's unspent,
        // risk-free background hold for this step BEFORE funding its replacement hold.
        const supersededCandidates = (
          await tx.client.query<{
            readonly reservation_id: string;
            readonly envelope_id: string;
            readonly account_id: string;
            readonly originating_lease_id: string;
          }>(
            `SELECT DISTINCT ON (r.id)
               r.id AS reservation_id,
               r.envelope_id,
               e.account_id,
               ol.id AS originating_lease_id
             FROM opc.reservation r
             JOIN opc.envelope e
               ON e.company_id = r.company_id
              AND e.id = r.envelope_id
             JOIN opc.audit_log al
               ON al.company_id = r.company_id
              AND al.operation = 'RouteOrgRequest'
              AND al.decision = 'ALLOW'
              AND al.target_type = 'reservation'
              AND al.target_id = r.id::text
              AND al.metadata_json->>'reservationSource' = 'background_lease'
              AND al.metadata_json->>'leaseId' IS NOT NULL
              AND al.metadata_json->>'leaseId' <> $3
             JOIN opc.lease ol
               ON ol.company_id = r.company_id
              AND ol.id::text = al.metadata_json->>'leaseId'
              AND ol.step_id = $2
              AND ol.epoch < $4::bigint
              AND (
                ol.active = false
                OR ol.revoked = true
                OR ol.expires_at <= clock_timestamp()
                OR ol.stop_epoch <> $5
                OR ol.recovery_epoch <> $6
              )
             WHERE r.company_id = $1
               AND r.step_id = $2
               AND r.status = 'HELD'
               AND r.held > 0
               AND r.risk = 0
               AND r.settled_amount = 0
               AND NOT EXISTS (
                 SELECT 1
                 FROM opc.action_intent ai
                 WHERE ai.company_id = r.company_id
                   AND ai.reservation_id = r.id
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM opc.usage_entry ue
                 WHERE ue.company_id = r.company_id
                   AND ue.reservation_id = r.id
               )
             ORDER BY r.id ASC`,
            [
              tx.companyId,
              resStepId,
              targetLeaseId,
              validFencingEpoch.toString(),
              tx.guard.stopEpoch,
              tx.guard.recoveryEpoch,
            ],
          )
        ).rows;

        if (supersededCandidates.length > 0) {
          const targetAcctRef = (
            await tx.client.query<{ readonly account_id: string }>(
              'SELECT account_id FROM opc.envelope WHERE company_id = $1 AND id = $2',
              [tx.companyId, targetEnvelopeId],
            )
          ).rows[0];
          if (targetAcctRef === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Budget envelope not found or access denied',
            );
          }

          // Acquire budget_account -> envelope -> reservation locks in deterministic ascending ID order
          // (including targetAccount/targetEnvelope so reserveBudgetInTx re-acquires already-held locks with zero inversion).
          const accountIdsToLock = Array.from(
            new Set<string>([
              targetAcctRef.account_id,
              ...supersededCandidates.map((c) => c.account_id),
            ]),
          ).sort();
          for (const acctId of accountIdsToLock) {
            await lockBudgetAccountForUpdate(tx.client, tx.companyId, acctId);
          }

          const envelopeIdsToLock = Array.from(
            new Set<EnvelopeId>([
              targetEnvelopeId,
              ...supersededCandidates.map((c) => envelopeId(c.envelope_id)),
            ]),
          ).sort();
          const lockedEnvelopes = new Map<EnvelopeId, RawEnvelopeRow>();
          for (const envId of envelopeIdsToLock) {
            lockedEnvelopes.set(envId, await lockEnvelopeForUpdate(tx.client, tx.companyId, envId));
          }

          for (const candidate of supersededCandidates) {
            const resRow = (
              await tx.client.query<RawReservationRow>(
                `SELECT ${RESERVATION_COLUMNS}
                 FROM opc.reservation
                 WHERE company_id = $1 AND id = $2
                 FOR UPDATE`,
                [tx.companyId, candidate.reservation_id],
              )
            ).rows[0];
            if (resRow === undefined || resRow.step_id !== resStepId || resRow.status !== 'HELD') {
              continue;
            }
            const currentHeld = parseBigIntColumn(resRow.held, 'reservation.held');
            const currentRisk = parseBigIntColumn(resRow.risk, 'reservation.risk');
            const currentSettled = parseBigIntColumn(
              resRow.settled_amount,
              'reservation.settled_amount',
            );
            const currentReleased = parseBigIntColumn(
              resRow.released_amount,
              'reservation.released_amount',
            );
            if (currentHeld <= 0n || currentRisk !== 0n || currentSettled !== 0n) {
              continue;
            }

            const refCheck = await tx.client.query<{ readonly has_ref: number }>(
              `SELECT 1 AS has_ref
               WHERE EXISTS (
                 SELECT 1
                 FROM opc.action_intent ai
                 WHERE ai.company_id = $1
                   AND ai.reservation_id = $2
               )
               OR EXISTS (
                 SELECT 1
                 FROM opc.usage_entry ue
                 WHERE ue.company_id = $1
                   AND ue.reservation_id = $2
               )`,
              [tx.companyId, resRow.id],
            );
            if (refCheck.rows.length > 0) {
              continue;
            }

            const candEnvelopeId = envelopeId(resRow.envelope_id);
            const lockedEnvRow = lockedEnvelopes.get(candEnvelopeId);
            if (lockedEnvRow === undefined) {
              continue;
            }

            const releaseAmount = microUsd(currentHeld);
            const nextEnvState = releaseReservationFromEnvelope(
              toEnvelopeState(lockedEnvRow),
              releaseAmount,
            );
            const updatedEnvRow = await persistEnvelopeState(
              tx.client,
              tx.companyId,
              candEnvelopeId,
              nextEnvState,
            );
            lockedEnvelopes.set(candEnvelopeId, updatedEnvRow);
            const envView = mapEnvelopeRow(updatedEnvRow);

            const nextReleased = currentReleased + currentHeld;
            await tx.client.query(
              `UPDATE opc.reservation
               SET held = '0',
                   released_amount = $3,
                   status = 'RELEASED',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, resRow.id, nextReleased.toString()],
            );

            reconciledReservationIds.push(resRow.id);
            reconciledEvents.push({
              eventType: 'budget.reservation_released',
              aggregateType: 'reservation',
              aggregateId: resRow.id,
              correlationKey: envView.envelopeId,
              payload: {
                reservationId: resRow.id,
                envelopeId: envView.envelopeId,
                releasedAmountMicroUsd: releaseAmount.toString(),
                status: 'RELEASED',
                envelopeFreeMicroUsd: envView.freeMicroUsd,
                reconciledSupersededLeaseId: candidate.originating_lease_id,
                replacementLeaseId: targetLeaseId,
                stepId: resStepId,
              },
            });
          }
        }
      }
      const txOut = await reserveBudgetInTx(tx.client, {
        companyId: tx.companyId,
        envelopeId: targetEnvelopeId,
        amountMicroUsd: amount,
        ...(reservationId !== undefined ? { reservationId } : {}),
        principalId: resPrincipalId,
        taskId: resTaskId,
        stepId: resStepId,
      });
      return {
        result: txOut.result,
        targetType: 'reservation',
        targetId: txOut.result.reservationId,
        auditSummary: `Reserved ${amount.toString()} on envelope ${targetEnvelopeId}`,
        ...(targetLeaseId !== null && validFencingEpoch !== null
          ? {
              auditMetadata: {
                action: 'reserve_budget',
                reservationSource: 'background_lease',
                leaseId: targetLeaseId,
                fencingEpoch: validFencingEpoch.toString(),
                taskId: resTaskId,
                stepId: resStepId,
                envelopeId: targetEnvelopeId,
                ...(reconciledReservationIds.length > 0
                  ? { reconciledSupersededReservationIds: reconciledReservationIds }
                  : {}),
              },
            }
          : {}),
        events: [...reconciledEvents, ...txOut.events],
      };
    },
  });
}

async function lockReservationAndEnvelopeForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  reservationId: string,
): Promise<{ readonly envRow: RawEnvelopeRow; readonly resRow: RawReservationRow }> {
  const lookup = await client.query<{ readonly envelope_id: string }>(
    'SELECT envelope_id FROM opc.reservation WHERE company_id = $1 AND id = $2',
    [targetCompanyId, reservationId],
  );
  const ref = lookup.rows[0];
  if (ref === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Reservation not found or access denied');
  }
  const envRow = await lockEnvelopeForUpdate(client, targetCompanyId, envelopeId(ref.envelope_id));
  const resQuery = await client.query<RawReservationRow>(
    `SELECT ${RESERVATION_COLUMNS}
     FROM opc.reservation
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, reservationId],
  );
  const resRow = resQuery.rows[0];
  if (resRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Reservation not found or access denied');
  }
  return { envRow, resRow };
}

/**
 * In-transaction helper releasing `held` budget back to `free`.
 * Rejects if `risk > 0n` (risk holds must be reconciled first).
 */
export async function releaseReservationInTx(
  client: PoolClient,
  input: ReleaseReservationTxInput,
): Promise<ReservationMutationTxResult> {
  const validCompanyId = companyId(input.companyId);
  const validReservationId = assertUuidString(input.reservationId, 'reservationId');
  const requestedAmount =
    input.amountMicroUsd !== undefined ? nonNegativeMicroUsd(input.amountMicroUsd) : undefined;

  const { envRow, resRow } = await lockReservationAndEnvelopeForUpdate(
    client,
    validCompanyId,
    validReservationId,
  );

  const currentHeld = parseBigIntColumn(resRow.held, 'reservation.held');
  const currentRisk = parseBigIntColumn(resRow.risk, 'reservation.risk');
  const currentSettled = parseBigIntColumn(resRow.settled_amount, 'reservation.settled_amount');
  const currentReleased = parseBigIntColumn(resRow.released_amount, 'reservation.released_amount');

  if (currentRisk > 0n) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'Cannot release reservation while risk > 0; reconcile risk first',
      { reservationId: validReservationId, riskMicroUsd: currentRisk.toString() },
    );
  }
  if (resRow.status === 'RELEASED' || resRow.status === 'SETTLED') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot release reservation in terminal status ${resRow.status}`,
      { reservationId: validReservationId, status: resRow.status },
    );
  }

  const releaseAmount = requestedAmount ?? microUsd(currentHeld);
  if (releaseAmount > currentHeld) {
    throw new OpcError('VALIDATION_ERROR', 'Cannot release more than reservation held amount', {
      requested: releaseAmount.toString(),
      held: currentHeld.toString(),
    });
  }

  const envState = toEnvelopeState(envRow);
  const nextEnvState = releaseReservationFromEnvelope(envState, releaseAmount);
  const updatedEnvRow = await persistEnvelopeState(
    client,
    validCompanyId,
    envelopeId(envRow.id),
    nextEnvState,
  );
  const envView = mapEnvelopeRow(updatedEnvRow);

  const nextHeld = currentHeld - releaseAmount;
  const nextReleased = currentReleased + releaseAmount;
  const nextStatus: ReservationStatus =
    nextHeld === 0n ? (currentSettled > 0n ? 'SETTLED' : 'RELEASED') : 'HELD';

  const updatedRes = await client.query<RawReservationRow>(
    `UPDATE opc.reservation
     SET held = $3,
         released_amount = $4,
         status = $5,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2
     RETURNING ${RESERVATION_COLUMNS}`,
    [validCompanyId, validReservationId, nextHeld.toString(), nextReleased.toString(), nextStatus],
  );
  const result = mapReservationMutationResult(updatedRes.rows[0]!, envView);

  return {
    result,
    events: [
      {
        eventType: 'budget.reservation_released',
        aggregateType: 'reservation',
        aggregateId: validReservationId,
        correlationKey: envView.envelopeId,
        payload: {
          reservationId: validReservationId,
          envelopeId: envView.envelopeId,
          releasedAmountMicroUsd: releaseAmount.toString(),
          status: nextStatus,
          envelopeFreeMicroUsd: envView.freeMicroUsd,
        },
      },
    ],
  };
}

/**
 * Releases held reservation capacity back to `free` via `CommandBus`.
 */
export async function releaseReservation(
  bus: CommandBus,
  input: ReleaseReservationInput,
): Promise<CommandExecutionResult<ReservationMutationResult>> {
  const validReservationId = assertUuidString(input.reservationId, 'reservationId');
  const amount =
    input.amountMicroUsd !== undefined ? nonNegativeMicroUsd(input.amountMicroUsd) : undefined;

  return await bus.execute<ReservationMutationResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'release_reservation',
      reservationId: validReservationId,
      amountMicroUsd: amount !== undefined ? amount.toString() : null,
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: await collectNestedCompanyIdsForRefs(tx.client, [
          { table: 'opc.reservation', id: validReservationId },
        ]),
      },
    }),
    handler: async (tx) => {
      const txOut = await releaseReservationInTx(tx.client, {
        companyId: tx.companyId,
        reservationId: validReservationId,
        ...(amount !== undefined ? { amountMicroUsd: amount } : {}),
      });
      return {
        result: txOut.result,
        targetType: 'reservation',
        targetId: validReservationId,
        auditSummary: `Released reservation ${validReservationId} -> ${txOut.result.status}`,
        events: txOut.events,
      };
    },
  });
}

/**
 * In-transaction helper moving `held -> risk` when an external action becomes `UNKNOWN`.
 */
export async function moveReservationToRiskInTx(
  client: PoolClient,
  input: MoveReservationToRiskTxInput,
): Promise<ReservationMutationTxResult> {
  const validCompanyId = companyId(input.companyId);
  const validReservationId = assertUuidString(input.reservationId, 'reservationId');
  const requestedAmount =
    input.amountMicroUsd !== undefined ? nonNegativeMicroUsd(input.amountMicroUsd) : undefined;

  const { envRow, resRow } = await lockReservationAndEnvelopeForUpdate(
    client,
    validCompanyId,
    validReservationId,
  );

  if (resRow.status === 'RELEASED' || resRow.status === 'SETTLED') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot move reservation in status ${resRow.status} to risk`,
      { reservationId: validReservationId, status: resRow.status },
    );
  }

  const currentHeld = parseBigIntColumn(resRow.held, 'reservation.held');
  const currentRisk = parseBigIntColumn(resRow.risk, 'reservation.risk');
  const moveAmount = requestedAmount ?? microUsd(currentHeld);

  if (moveAmount > currentHeld) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Cannot move more than reservation held amount to risk',
      {
        requested: moveAmount.toString(),
        held: currentHeld.toString(),
      },
    );
  }

  const envState = toEnvelopeState(envRow);
  const nextEnvState = moveHeldToRisk(envState, moveAmount);
  const updatedEnvRow = await persistEnvelopeState(
    client,
    validCompanyId,
    envelopeId(envRow.id),
    nextEnvState,
  );
  const envView = mapEnvelopeRow(updatedEnvRow);

  const nextHeld = currentHeld - moveAmount;
  const nextRisk = currentRisk + moveAmount;
  const nextStatus: ReservationStatus = nextRisk > 0n ? 'AT_RISK' : 'HELD';

  const updatedRes = await client.query<RawReservationRow>(
    `UPDATE opc.reservation
     SET held = $3,
         risk = $4,
         status = $5,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2
     RETURNING ${RESERVATION_COLUMNS}`,
    [validCompanyId, validReservationId, nextHeld.toString(), nextRisk.toString(), nextStatus],
  );
  const result = mapReservationMutationResult(updatedRes.rows[0]!, envView);

  return {
    result,
    events: [
      {
        eventType: 'budget.reservation_risk_held',
        aggregateType: 'reservation',
        aggregateId: validReservationId,
        correlationKey: envView.envelopeId,
        payload: {
          reservationId: validReservationId,
          envelopeId: envView.envelopeId,
          movedToRiskMicroUsd: moveAmount.toString(),
          status: nextStatus,
          envelopeRiskMicroUsd: envView.riskMicroUsd,
        },
      },
    ],
  };
}

/**
 * Moves reservation `held -> risk` (`AT_RISK`) via `CommandBus`.
 */
export async function moveReservationToRisk(
  bus: CommandBus,
  input: MoveReservationToRiskInput,
): Promise<CommandExecutionResult<ReservationMutationResult>> {
  const validReservationId = assertUuidString(input.reservationId, 'reservationId');
  const amount =
    input.amountMicroUsd !== undefined ? nonNegativeMicroUsd(input.amountMicroUsd) : undefined;

  return await bus.execute<ReservationMutationResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'move_reservation_to_risk',
      reservationId: validReservationId,
      amountMicroUsd: amount !== undefined ? amount.toString() : null,
    },
    resolveAuthContext: async (tx) => ({
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: await collectNestedCompanyIdsForRefs(tx.client, [
          { table: 'opc.reservation', id: validReservationId },
        ]),
      },
    }),
    handler: async (tx) => {
      const txOut = await moveReservationToRiskInTx(tx.client, {
        companyId: tx.companyId,
        reservationId: validReservationId,
        ...(amount !== undefined ? { amountMicroUsd: amount } : {}),
      });
      return {
        result: txOut.result,
        targetType: 'reservation',
        targetId: validReservationId,
        auditSummary: `Moved reservation ${validReservationId} held -> risk`,
        events: txOut.events,
      };
    },
  });
}

/**
 * In-transaction helper used during fact reconciliation (`NO_EFFECT`) to return `risk` back to `free`.
 */
export async function reconcileRiskReservationInTx(
  client: PoolClient,
  input: ReconcileRiskReservationTxInput,
): Promise<ReservationMutationTxResult> {
  const validCompanyId = companyId(input.companyId);
  const validReservationId = assertUuidString(input.reservationId, 'reservationId');
  const requestedAmount =
    input.amountMicroUsd !== undefined ? nonNegativeMicroUsd(input.amountMicroUsd) : undefined;

  const { envRow, resRow } = await lockReservationAndEnvelopeForUpdate(
    client,
    validCompanyId,
    validReservationId,
  );

  const currentHeld = parseBigIntColumn(resRow.held, 'reservation.held');
  const currentRisk = parseBigIntColumn(resRow.risk, 'reservation.risk');
  const currentSettled = parseBigIntColumn(resRow.settled_amount, 'reservation.settled_amount');
  const currentReleased = parseBigIntColumn(resRow.released_amount, 'reservation.released_amount');

  if (resRow.status === 'RELEASED' || resRow.status === 'SETTLED') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot reconcile risk on reservation in status ${resRow.status}`,
      { reservationId: validReservationId, status: resRow.status },
    );
  }

  const releaseAmount = requestedAmount ?? microUsd(currentRisk);
  if (releaseAmount > currentRisk) {
    throw new OpcError('VALIDATION_ERROR', 'Cannot reconcile more than reservation risk amount', {
      requested: releaseAmount.toString(),
      risk: currentRisk.toString(),
    });
  }

  const envState = toEnvelopeState(envRow);
  const adjustedEnv: EnvelopeState = {
    ...envState,
    risk: microUsd(envState.risk - releaseAmount),
    held: microUsd(envState.held + releaseAmount),
  };
  const nextEnvState = releaseReservationFromEnvelope(adjustedEnv, releaseAmount);
  const updatedEnvRow = await persistEnvelopeState(
    client,
    validCompanyId,
    envelopeId(envRow.id),
    nextEnvState,
  );
  const envView = mapEnvelopeRow(updatedEnvRow);

  const nextRisk = currentRisk - releaseAmount;
  const nextReleased = currentReleased + releaseAmount;
  const nextStatus: ReservationStatus =
    nextRisk > 0n
      ? 'AT_RISK'
      : currentHeld > 0n
        ? 'HELD'
        : currentSettled > 0n
          ? 'SETTLED'
          : 'RELEASED';

  const updatedRes = await client.query<RawReservationRow>(
    `UPDATE opc.reservation
     SET risk = $3,
         released_amount = $4,
         status = $5,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2
     RETURNING ${RESERVATION_COLUMNS}`,
    [validCompanyId, validReservationId, nextRisk.toString(), nextReleased.toString(), nextStatus],
  );
  const result = mapReservationMutationResult(updatedRes.rows[0]!, envView);

  return {
    result,
    events: [
      {
        eventType: 'budget.risk_reconciled',
        aggregateType: 'reservation',
        aggregateId: validReservationId,
        correlationKey: envView.envelopeId,
        payload: {
          reservationId: validReservationId,
          envelopeId: envView.envelopeId,
          releasedRiskMicroUsd: releaseAmount.toString(),
          status: nextStatus,
        },
      },
    ],
  };
}

function parseSignedBigIntInput(value: bigint | number | string, field: string): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || !Number.isSafeInteger(value)) {
      throw new OpcError('VALIDATION_ERROR', `${field} must be a finite integer`, { field, value });
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  throw new OpcError('VALIDATION_ERROR', `${field} must be an integer`, { field, value });
}

/**
 * Settles usage or appends an immutable `correctionOf` adjustment (`usage.settle` permission).
 * Works even when `companyStopped === true` or worker execution has been revoked.
 * Records truthful overspend (`net_overspend`, `frozen = true`) without truncating actual charges.
 */
export async function settleUsage(
  bus: CommandBus,
  input: SettleUsageInput,
): Promise<CommandExecutionResult<SettleUsageResult>> {
  const requestedUsageEntryId =
    input.usageEntryId !== undefined
      ? assertUuidString(input.usageEntryId, 'usageEntryId')
      : null;
  const targetEnvelopeId = envelopeId(input.envelopeId);
  const targetReservationId =
    input.reservationId !== undefined && input.reservationId !== null
      ? assertUuidString(input.reservationId, 'reservationId')
      : null;
  const providerAccount = assertNonEmptyText(input.providerAccount, 'providerAccount');
  const billLine = assertNonEmptyText(input.billLine, 'billLine');
  const correctionOf =
    input.correctionOf !== undefined && input.correctionOf !== null
      ? assertUuidString(input.correctionOf, 'correctionOf')
      : null;
  const rawAmount = parseSignedBigIntInput(input.amountMicroUsd, 'amountMicroUsd');

  if (correctionOf === null && rawAmount < 0n) {
    throw new OpcError('VALIDATION_ERROR', 'Normal settlement amount must be non-negative', {
      amountMicroUsd: rawAmount.toString(),
    });
  }
  if (correctionOf !== null && rawAmount === 0n) {
    throw new OpcError('VALIDATION_ERROR', 'Correction amount must be non-zero', {
      correctionOf,
    });
  }
  if (correctionOf !== null && input.reservedToConsumeMicroUsd !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'reservedToConsumeMicroUsd cannot be specified on correctionOf adjustments',
    );
  }

  const explicitReservedToConsume =
    input.reservedToConsumeMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.reservedToConsumeMicroUsd)
      : undefined;
  const inputTokens =
    input.inputTokens !== undefined && input.inputTokens !== null
      ? parseNonNegativeBigIntInput(input.inputTokens, 'inputTokens')
      : null;
  const outputTokens =
    input.outputTokens !== undefined && input.outputTokens !== null
      ? parseNonNegativeBigIntInput(input.outputTokens, 'outputTokens')
      : null;
  const modelName =
    input.modelName !== undefined && input.modelName !== null
      ? assertNonEmptyText(input.modelName, 'modelName')
      : null;
  const targetTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  const targetStepId =
    input.stepId !== undefined && input.stepId !== null ? stepId(input.stepId) : null;
  const targetRunId =
    input.runId !== undefined && input.runId !== null ? runId(input.runId) : null;
  const targetPrincipalId =
    input.principalId !== undefined && input.principalId !== null
      ? principalId(input.principalId)
      : null;
  const requestedBusinessScope =
    input.businessScope !== undefined && input.businessScope !== null
      ? assertNonEmptyText(input.businessScope, 'businessScope')
      : null;
  const normalizedExecutedReleaseHash =
    input.executedReleaseHash !== undefined && input.executedReleaseHash !== null
      ? assertSha256Hex(input.executedReleaseHash, 'executedReleaseHash')
      : null;
  const metadataObj = input.metadata ?? {};
  const metadataJson = serializeJsonObject(metadataObj, 'metadata');

  const execResult = await bus.execute<SettleUsageResult>({
    command: 'SettleUsage',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      usageEntryId: requestedUsageEntryId,
      envelopeId: targetEnvelopeId,
      reservationId: targetReservationId,
      providerAccount,
      billLine,
      amountMicroUsd: rawAmount.toString(),
      reservedToConsumeMicroUsd:
        explicitReservedToConsume !== undefined ? explicitReservedToConsume.toString() : null,
      correctionOf,
      inputTokens: inputTokens !== null ? inputTokens.toString() : null,
      outputTokens: outputTokens !== null ? outputTokens.toString() : null,
      modelName,
      taskId: targetTaskId,
      stepId: targetStepId,
      ...(targetRunId !== null ? { runId: targetRunId } : {}),
      principalId: targetPrincipalId,
      businessScope: requestedBusinessScope,
      ...(normalizedExecutedReleaseHash !== null
        ? { executedReleaseHash: normalizedExecutedReleaseHash }
        : {}),
      metadata: metadataObj,
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIdsForRefs(tx.client, [
        { table: 'opc.envelope', id: targetEnvelopeId },
        { table: 'opc.reservation', id: targetReservationId },
        { table: 'opc.usage_entry', id: correctionOf },
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.step', id: targetStepId },
        { table: 'opc.run', id: targetRunId },
        { table: 'opc.principal', id: targetPrincipalId },
      ]);
      return {
        resource: {
          companyId: tx.companyId,
          nestedCompanyIds,
        },
      };
    },
    handler: async (tx) => {
      const usageEntryId = requestedUsageEntryId ?? randomUUID();

      await ensureReferencedEntitiesExistInCompany(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId, label: 'Task' },
        { table: 'opc.step', id: targetStepId, label: 'Step' },
        { table: 'opc.run', id: targetRunId, label: 'Run' },
        { table: 'opc.principal', id: targetPrincipalId, label: 'Principal' },
      ]);

      let effectiveBusinessScope: string | null = requestedBusinessScope;
      if (targetTaskId !== null) {
        const taskScopeRes = await tx.client.query<{
          readonly business_scope: string | null;
          readonly org_name: string | null;
        }>(
          `SELECT t.business_scope, o.name AS org_name
           FROM opc.task t
           LEFT JOIN opc.organization o
             ON o.company_id = t.company_id
            AND o.id = t.org_id
           WHERE t.company_id = $1 AND t.id = $2`,
          [tx.companyId, targetTaskId],
        );
        const taskScopeRow = taskScopeRes.rows[0];
        if (taskScopeRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
        }
        if (
          requestedBusinessScope !== null &&
          taskScopeRow.business_scope !== null &&
          requestedBusinessScope !== taskScopeRow.business_scope
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'SettleUsage businessScope conflicts with task.business_scope',
            {
              taskId: targetTaskId,
              requestedBusinessScope,
              taskBusinessScope: taskScopeRow.business_scope,
            },
          );
        }
        const normalizedOrgName =
          taskScopeRow.org_name !== null && taskScopeRow.org_name.trim().length > 0
            ? taskScopeRow.org_name.trim()
            : null;
        effectiveBusinessScope =
          requestedBusinessScope ?? taskScopeRow.business_scope ?? normalizedOrgName ?? null;
      }

      // Resolve linked opc.run executed_release_hash and detect caller conflicts (B4 F-008).
      let runExecutedReleaseHash: string | null = null;
      if (targetRunId !== null) {
        const runRes = await tx.client.query<{
          readonly id: string;
          readonly task_id: string;
          readonly step_id: string | null;
          readonly executed_release_hash: string | null;
        }>(
          `SELECT id, task_id, step_id, executed_release_hash
           FROM opc.run
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, targetRunId],
        );
        const runRow = runRes.rows[0];
        if (runRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Run not found or access denied');
        }
        if (targetTaskId !== null && runRow.task_id !== targetTaskId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'SettleUsage runId does not belong to specified taskId',
            {
              runId: targetRunId,
              taskId: targetTaskId,
              runTaskId: runRow.task_id,
            },
          );
        }
        if (targetStepId !== null && runRow.step_id !== targetStepId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'SettleUsage runId does not belong to specified stepId',
            {
              runId: targetRunId,
              stepId: targetStepId,
              runStepId: runRow.step_id,
            },
          );
        }
        runExecutedReleaseHash = runRow.executed_release_hash;
      } else if (targetStepId !== null) {
        const latestRunRes = await tx.client.query<{
          readonly id: string;
          readonly executed_release_hash: string | null;
        }>(
          `SELECT id, executed_release_hash
           FROM opc.run
           WHERE company_id = $1 AND step_id = $2
           ORDER BY attempt_no DESC, updated_at DESC, id DESC
           LIMIT 1`,
          [tx.companyId, targetStepId],
        );
        runExecutedReleaseHash = latestRunRes.rows[0]?.executed_release_hash ?? null;
      }

      if (
        normalizedExecutedReleaseHash !== null &&
        runExecutedReleaseHash !== null &&
        normalizedExecutedReleaseHash !== runExecutedReleaseHash
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'SettleUsage executedReleaseHash conflicts with linked run executed_release_hash',
          {
            runId: targetRunId,
            stepId: targetStepId,
            executedReleaseHash: normalizedExecutedReleaseHash,
            runExecutedReleaseHash,
          },
        );
      }

      const resolvedExecutedReleaseHash: string | null =
        normalizedExecutedReleaseHash ?? runExecutedReleaseHash ?? null;

      // Authoritative execution-time providerVersionTag stamping (B3 F-004).
      let matchedProviderAcct: {
        readonly id: string;
        readonly provider_version_tag: string;
      } | null = null;

      const directProviderRes = await tx.client.query<{
        readonly id: string;
        readonly provider_version_tag: string;
      }>(
        `SELECT id, provider_version_tag
         FROM opc.provider_account
         WHERE company_id = $1
           AND (id::text = lower($2) OR account_fingerprint = $2)
         ORDER BY CASE WHEN id::text = lower($2) THEN 0 ELSE 1 END
         LIMIT 1`,
        [tx.companyId, providerAccount],
      );
      matchedProviderAcct = directProviderRes.rows[0] ?? null;

      const hasCallerProviderAccountId =
        Object.hasOwn(metadataObj, 'providerAccountId') &&
        metadataObj['providerAccountId'] !== undefined &&
        metadataObj['providerAccountId'] !== null;
      const callerProviderAccountIdRaw = hasCallerProviderAccountId
        ? metadataObj['providerAccountId']
        : undefined;

      if (matchedProviderAcct === null) {
        const byNameRes = await tx.client.query<{
          readonly id: string;
          readonly provider_version_tag: string;
        }>(
          `SELECT id, provider_version_tag
           FROM opc.provider_account
           WHERE company_id = $1 AND provider_name = $2
           LIMIT 2`,
          [tx.companyId, providerAccount],
        );
        if (byNameRes.rows.length === 1) {
          matchedProviderAcct = byNameRes.rows[0]!;
        }
      }

      if (
        matchedProviderAcct === null &&
        typeof callerProviderAccountIdRaw === 'string' &&
        callerProviderAccountIdRaw.trim().length > 0
      ) {
        const metaProviderRes = await tx.client.query<{
          readonly id: string;
          readonly provider_version_tag: string;
        }>(
          `SELECT id, provider_version_tag
           FROM opc.provider_account
           WHERE company_id = $1 AND id::text = lower($2)
           LIMIT 1`,
          [tx.companyId, callerProviderAccountIdRaw.trim()],
        );
        matchedProviderAcct = metaProviderRes.rows[0] ?? null;
      }

      let effectiveMetadataJson = metadataJson;
      if (matchedProviderAcct !== null) {
        if (hasCallerProviderAccountId) {
          if (
            typeof callerProviderAccountIdRaw !== 'string' ||
            callerProviderAccountIdRaw.trim().toLowerCase() !==
              matchedProviderAcct.id.toLowerCase()
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'SettleUsage metadata.providerAccountId conflicts with resolved provider_account',
              {
                providerAccount,
                callerProviderAccountId: callerProviderAccountIdRaw,
                resolvedProviderAccountId: matchedProviderAcct.id,
              },
            );
          }
        }
        const authoritativeProviderVersionTag = assertNonEmptyText(
          matchedProviderAcct.provider_version_tag,
          'provider_account.provider_version_tag',
        );
        if (
          Object.hasOwn(metadataObj, 'providerVersionTag') &&
          metadataObj['providerVersionTag'] !== undefined &&
          metadataObj['providerVersionTag'] !== null
        ) {
          const callerVersionTag = metadataObj['providerVersionTag'];
          if (
            typeof callerVersionTag !== 'string' ||
            callerVersionTag.trim() !== authoritativeProviderVersionTag
          ) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'SettleUsage metadata.providerVersionTag conflicts with authoritative provider_account.provider_version_tag',
              {
                providerAccountId: matchedProviderAcct.id,
                callerProviderVersionTag: callerVersionTag,
                authoritativeProviderVersionTag,
              },
            );
          }
        }
        effectiveMetadataJson = serializeJsonObject(
          {
            ...metadataObj,
            providerAccountId: matchedProviderAcct.id,
            providerVersionTag: authoritativeProviderVersionTag,
          },
          'metadata',
        );
      }

      const envLookup = await tx.client.query<{ readonly account_id: string }>(
        'SELECT account_id FROM opc.envelope WHERE company_id = $1 AND id = $2',
        [tx.companyId, targetEnvelopeId],
      );
      const envAccountRef = envLookup.rows[0];
      if (envAccountRef === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget envelope not found or access denied');
      }

      // Canonical lock order: budget_account -> envelope -> reservation -> usage_entry.
      const accountRow = await lockBudgetAccountForUpdate(
        tx.client,
        tx.companyId,
        envAccountRef.account_id,
      );
      const envRow = await lockEnvelopeForUpdate(tx.client, tx.companyId, targetEnvelopeId);

      let resRow: RawReservationRow | null = null;
      if (targetReservationId !== null) {
        const resQuery = await tx.client.query<RawReservationRow>(
          `SELECT ${RESERVATION_COLUMNS}
           FROM opc.reservation
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetReservationId],
        );
        const foundRes = resQuery.rows[0];
        if (foundRes === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Reservation not found or access denied');
        }
        if (foundRes.envelope_id !== targetEnvelopeId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Reservation does not belong to specified envelope',
            {
              reservationId: targetReservationId,
              envelopeId: targetEnvelopeId,
            },
          );
        }
        resRow = foundRes;
      }

      const dupBill = await tx.client.query<{ readonly id: string }>(
        `SELECT id FROM opc.usage_entry
         WHERE company_id = $1 AND provider_account = $2 AND bill_line = $3`,
        [tx.companyId, providerAccount, billLine],
      );
      if (dupBill.rows.length > 0) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Duplicate usage bill_line "${billLine}" for provider account "${providerAccount}"`,
          { providerAccount, billLine },
        );
      }

      const dupEntryId = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.usage_entry WHERE id = $1',
        [usageEntryId],
      );
      if (dupEntryId.rows.length > 0) {
        throw new OpcError('CONFLICT_CAS', 'Usage entry ID already exists', { usageEntryId });
      }

      const envState = toEnvelopeState(envRow);
      let nextEnvState: EnvelopeState;
      let nextReservationStatus: ReservationStatus | null = resRow?.status ?? null;

      if (correctionOf !== null) {
        const origRes = await tx.client.query<RawUsageEntryRow>(
          `SELECT id, company_id, envelope_id, reservation_id, provider_account, bill_line, amount
           FROM opc.usage_entry
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, correctionOf],
        );
        const origRow = origRes.rows[0];
        if (origRow === undefined) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Referenced usage_entry for correctionOf does not exist',
            { correctionOf },
          );
        }
        if (origRow.envelope_id !== targetEnvelopeId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'correctionOf usage_entry does not belong to specified envelope',
            { correctionOf, envelopeId: targetEnvelopeId },
          );
        }
        if (origRow.provider_account !== providerAccount) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'correctionOf usage_entry does not match providerAccount',
            { correctionOf, providerAccount },
          );
        }
        if ((origRow.reservation_id ?? null) !== targetReservationId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'correctionOf usage_entry does not match reservationId',
            { correctionOf, reservationId: targetReservationId },
          );
        }

        if (rawAmount < 0n) {
          const credit = -rawAmount;
          const netOrigRes = await tx.client.query<{ readonly net_amount: string | number }>(
            `SELECT COALESCE(SUM(amount), 0) AS net_amount
             FROM opc.usage_entry
             WHERE company_id = $1 AND (id = $2 OR correction_of = $2)`,
            [tx.companyId, correctionOf],
          );
          const netOrigAmount = parseBigIntColumn(
            netOrigRes.rows[0]?.net_amount ?? 0,
            'usage_entry.net_amount',
          );
          if (credit > netOrigAmount) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Negative correction exceeds remaining billed amount for usage entry',
              {
                correctionOf,
                credit: credit.toString(),
                remainingBilled: netOrigAmount.toString(),
              },
            );
          }

          const totalEnvelopeBilled = envState.actual + envState.netOverspend;
          if (credit > totalEnvelopeBilled) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Negative correction exceeds envelope billed total',
              {
                credit: credit.toString(),
                totalEnvelopeBilled: totalEnvelopeBilled.toString(),
              },
            );
          }

          if (resRow !== null) {
            const currentSettled = parseBigIntColumn(
              resRow.settled_amount,
              'reservation.settled_amount',
            );
            if (credit > currentSettled) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Negative correction exceeds reservation settled amount',
                {
                  credit: credit.toString(),
                  settledAmount: currentSettled.toString(),
                },
              );
            }
            const nextSettled = currentSettled - credit;
            await tx.client.query(
              `UPDATE opc.reservation
               SET settled_amount = $3,
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, resRow.id, nextSettled.toString()],
            );
          }

          const reduceOverspend =
            credit <= envState.netOverspend ? credit : envState.netOverspend;
          const reduceActual = credit - reduceOverspend;
          nextEnvState = {
            ...envState,
            netOverspend: microUsd(envState.netOverspend - reduceOverspend),
            actual: microUsd(envState.actual - reduceActual),
            free: microUsd(envState.free + reduceActual),
          };
          assertEnvelopeConservation(nextEnvState);
        } else {
          const absorbedFromFree = rawAmount <= envState.free ? rawAmount : envState.free;
          const excess = rawAmount - absorbedFromFree;
          nextEnvState = {
            ...envState,
            free: microUsd(envState.free - absorbedFromFree),
            actual: microUsd(envState.actual + absorbedFromFree),
            netOverspend: microUsd(envState.netOverspend + excess),
            frozen: envState.frozen || excess > 0n,
          };
          assertEnvelopeConservation(nextEnvState);

          if (resRow !== null) {
            const currentSettled = parseBigIntColumn(
              resRow.settled_amount,
              'reservation.settled_amount',
            );
            const nextSettled = currentSettled + rawAmount;
            await tx.client.query(
              `UPDATE opc.reservation
               SET settled_amount = $3,
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, resRow.id, nextSettled.toString()],
            );
          }
        }
      } else {
        const actualAmount = nonNegativeMicroUsd(rawAmount);
        if (resRow !== null) {
          if (resRow.status !== 'HELD' && resRow.status !== 'AT_RISK') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot settle normal usage against reservation in status ${resRow.status}`,
              { reservationId: resRow.id, status: resRow.status },
            );
          }
          const resHeld = parseBigIntColumn(resRow.held, 'reservation.held');
          const resRisk = parseBigIntColumn(resRow.risk, 'reservation.risk');
          const resSettled = parseBigIntColumn(
            resRow.settled_amount,
            'reservation.settled_amount',
          );
          const resReleased = parseBigIntColumn(
            resRow.released_amount,
            'reservation.released_amount',
          );
          const totalAvailableOnRes = resHeld + resRisk;
          const reservedToConsume = explicitReservedToConsume ?? microUsd(totalAvailableOnRes);

          if (reservedToConsume > totalAvailableOnRes) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Cannot consume more reserved budget than reservation holds',
              {
                reservedToConsume: reservedToConsume.toString(),
                available: totalAvailableOnRes.toString(),
              },
            );
          }

          const fromHeld = reservedToConsume <= resHeld ? reservedToConsume : resHeld;
          const fromRisk = reservedToConsume - fromHeld;

          // Move any consumed risk slice into held before applying @opc/domain settleUsageOnEnvelope.
          const envPrepared: EnvelopeState =
            fromRisk > 0n
              ? {
                  ...envState,
                  risk: microUsd(envState.risk - fromRisk),
                  held: microUsd(envState.held + fromRisk),
                }
              : envState;

          nextEnvState = settleUsageOnEnvelope(envPrepared, {
            reservedToConsume,
            actualAmount,
          });

          const nextResHeld = resHeld - fromHeld;
          const nextResRisk = resRisk - fromRisk;
          const unusedReserved =
            actualAmount < reservedToConsume ? reservedToConsume - actualAmount : 0n;
          const nextResSettled = resSettled + actualAmount;
          const nextResReleased = resReleased + unusedReserved;
          nextReservationStatus =
            nextResHeld === 0n && nextResRisk === 0n
              ? 'SETTLED'
              : nextResRisk > 0n
                ? 'AT_RISK'
                : 'HELD';

          await tx.client.query(
            `UPDATE opc.reservation
             SET held = $3,
                 risk = $4,
                 settled_amount = $5,
                 released_amount = $6,
                 status = $7,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [
              tx.companyId,
              resRow.id,
              nextResHeld.toString(),
              nextResRisk.toString(),
              nextResSettled.toString(),
              nextResReleased.toString(),
              nextReservationStatus,
            ],
          );
        } else {
          if (explicitReservedToConsume !== undefined && explicitReservedToConsume > 0n) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'reservedToConsumeMicroUsd requires a reservationId',
            );
          }
          nextEnvState = settleUsageOnEnvelope(envState, {
            reservedToConsume: microUsd(0n),
            actualAmount,
          });
        }
      }

      const updatedEnvRow = await persistEnvelopeState(
        tx.client,
        tx.companyId,
        targetEnvelopeId,
        nextEnvState,
      );
      const envView = mapEnvelopeRow(updatedEnvRow);

      // Append immutable fact row into opc.usage_entry (never UPDATE or DELETE).
      await tx.client.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, reservation_id, provider_account, bill_line,
           amount, correction_of, input_tokens, output_tokens, model_name,
           task_id, step_id, principal_id, business_scope, executed_release_hash, metadata_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb)`,
        [
          tx.companyId,
          usageEntryId,
          targetEnvelopeId,
          targetReservationId,
          providerAccount,
          billLine,
          rawAmount.toString(),
          correctionOf,
          inputTokens !== null ? inputTokens.toString() : null,
          outputTokens !== null ? outputTokens.toString() : null,
          modelName,
          targetTaskId,
          targetStepId,
          targetPrincipalId,
          effectiveBusinessScope,
          resolvedExecutedReleaseHash,
          effectiveMetadataJson,
        ],
      );

      // Freeze budget_account if cumulative allocated + net_overspend exceeds account total_cap.
      const totalCap = parseBigIntColumn(accountRow.total_cap, 'budget_account.total_cap');
      const allocated = parseBigIntColumn(accountRow.allocated, 'budget_account.allocated');
      const totalOverspend = await sumAccountNetOverspend(
        tx.client,
        tx.companyId,
        envAccountRef.account_id,
      );
      let accountFrozen = accountRow.frozen;
      if (!accountFrozen && allocated + totalOverspend > totalCap) {
        accountFrozen = true;
        await tx.client.query(
          `UPDATE opc.budget_account
           SET frozen = true,
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2`,
          [tx.companyId, envAccountRef.account_id],
        );
      }

      const outboxEvents: CommandOutboxEventInput[] = [
        {
          eventType: 'usage.settled',
          aggregateType: 'usage_entry',
          aggregateId: usageEntryId,
          correlationKey: targetEnvelopeId,
          payload: {
            usageEntryId,
            envelopeId: targetEnvelopeId,
            reservationId: targetReservationId,
            reservationStatus: nextReservationStatus,
            providerAccount,
            billLine,
            amountMicroUsd: rawAmount.toString(),
            correctionOf,
            businessScope: effectiveBusinessScope,
            executedReleaseHash: resolvedExecutedReleaseHash,
            ...(matchedProviderAcct !== null
              ? {
                  providerAccountId: matchedProviderAcct.id,
                  providerVersionTag: matchedProviderAcct.provider_version_tag,
                }
              : {}),
            envelopeActualMicroUsd: envView.actualMicroUsd,
            envelopeFreeMicroUsd: envView.freeMicroUsd,
            envelopeNetOverspendMicroUsd: envView.netOverspendMicroUsd,
            envelopeFrozen: envView.frozen,
            accountFrozen,
          },
        },
      ];

      if (!envState.frozen && envView.frozen) {
        outboxEvents.push({
          eventType: 'budget.envelope_frozen',
          aggregateType: 'envelope',
          aggregateId: targetEnvelopeId,
          correlationKey: targetEnvelopeId,
          payload: {
            envelopeId: targetEnvelopeId,
            accountId: envView.accountId,
            netOverspendMicroUsd: envView.netOverspendMicroUsd,
          },
        });
      }

      const result: SettleUsageResult = {
        usageEntryId,
        companyId: tx.companyId,
        envelopeId: targetEnvelopeId,
        reservationId: targetReservationId,
        reservationStatus: nextReservationStatus,
        providerAccount,
        billLine,
        amountMicroUsd: rawAmount.toString(),
        correctionOf,
        inputTokens: inputTokens !== null ? inputTokens.toString() : null,
        outputTokens: outputTokens !== null ? outputTokens.toString() : null,
        modelName,
        businessScope: effectiveBusinessScope,
        executedReleaseHash: resolvedExecutedReleaseHash,
        envelope: envView,
        accountFrozen,
      };

      return {
        result,
        targetType: 'usage_entry',
        targetId: usageEntryId,
        auditSummary:
          correctionOf !== null
            ? `Recorded usage correction ${usageEntryId} (${rawAmount.toString()}) against ${correctionOf}`
            : `Settled usage ${usageEntryId} (${rawAmount.toString()}) on envelope ${targetEnvelopeId}`,
        events: outboxEvents,
      };
    },
  });

  return {
    ...execResult,
    result: {
      ...execResult.result,
      executedReleaseHash: execResult.result.executedReleaseHash ?? null,
    },
  };
}

async function resolveSingleResourceCompanyAuth(
  tx: {
    readonly client: PoolClient;
    readonly companyId: CompanyId;
    readonly guard: { readonly nowMs: number; readonly stopped: boolean };
    readonly actor: Parameters<typeof evaluateCommandAuthorization>[0]['actor'];
  },
  table: 'opc.budget_account' | 'opc.envelope',
  id: string,
  notFoundMessage: string,
): Promise<{ readonly resource: { readonly companyId: CompanyId } }> {
  const nestedCompanyIds = await collectNestedCompanyIdsForRefs(tx.client, [{ table, id }]);
  if (nestedCompanyIds.length === 0) {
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
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', notFoundMessage);
  }
  return {
    resource: {
      companyId: nestedCompanyIds[0]!,
    },
  };
}

/**
 * Authorized read query returning a budget account summary (`QueryAuthorizedView`).
 */
export async function getBudgetAccount(
  bus: CommandBus,
  input: GetBudgetAccountInput,
): Promise<CommandExecutionResult<BudgetAccountView>> {
  const validAccountId = assertUuidString(input.accountId, 'accountId');
  return await bus.execute<BudgetAccountView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetBudgetAccount',
      accountId: validAccountId,
    },
    resolveAuthContext: async (tx) =>
      await resolveSingleResourceCompanyAuth(
        tx,
        'opc.budget_account',
        validAccountId,
        'Budget account not found or access denied',
      ),
    handler: async (tx) => {
      const res = await tx.client.query<RawBudgetAccountRow>(
        `SELECT company_id, id, name, currency, total_cap, allocated, frozen, version, created_at, updated_at
         FROM opc.budget_account
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validAccountId],
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget account not found or access denied');
      }
      const totalCap = parseBigIntColumn(row.total_cap, 'budget_account.total_cap');
      const allocated = parseBigIntColumn(row.allocated, 'budget_account.allocated');
      const totalOverspend = await sumAccountNetOverspend(tx.client, tx.companyId, validAccountId);
      const available = totalCap - allocated - totalOverspend;

      const view: BudgetAccountView = {
        accountId: row.id,
        companyId: companyId(row.company_id),
        name: row.name,
        currency: row.currency,
        totalCapMicroUsd: totalCap.toString(),
        allocatedMicroUsd: allocated.toString(),
        totalNetOverspendMicroUsd: totalOverspend.toString(),
        availableMicroUsd: (available > 0n ? available : 0n).toString(),
        frozen: row.frozen,
        version: parseSafeIntColumn(row.version, 'budget_account.version'),
        createdAtIso: parseTimestampColumn(row.created_at, 'budget_account.created_at').iso,
        updatedAtIso: parseTimestampColumn(row.updated_at, 'budget_account.updated_at').iso,
      };
      return {
        result: view,
        targetType: 'budget_account',
        targetId: validAccountId,
        auditSummary: `Read budget account ${validAccountId}`,
      };
    },
  });
}

/**
 * Authorized read query returning an envelope's current conservation snapshot (`QueryAuthorizedView`).
 */
export async function getEnvelope(
  bus: CommandBus,
  input: GetEnvelopeInput,
): Promise<CommandExecutionResult<EnvelopeView>> {
  const validEnvelopeId = envelopeId(input.envelopeId);
  return await bus.execute<EnvelopeView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetEnvelope',
      envelopeId: validEnvelopeId,
    },
    resolveAuthContext: async (tx) =>
      await resolveSingleResourceCompanyAuth(
        tx,
        'opc.envelope',
        validEnvelopeId,
        'Budget envelope not found or access denied',
      ),
    handler: async (tx) => {
      const res = await tx.client.query<RawEnvelopeRow>(
        `SELECT ${ENVELOPE_COLUMNS}
         FROM opc.envelope
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, validEnvelopeId],
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Budget envelope not found or access denied');
      }
      return {
        result: mapEnvelopeRow(row),
        targetType: 'envelope',
        targetId: validEnvelopeId,
        auditSummary: `Read envelope ${validEnvelopeId}`,
      };
    },
  });
}

/**
 * Authorized read query listing all envelopes in a company (optionally filtered by `accountId`).
 */
export async function listEnvelopes(
  bus: CommandBus,
  input: ListEnvelopesInput,
): Promise<CommandExecutionResult<readonly EnvelopeView[]>> {
  const accountId =
    input.accountId !== undefined ? assertUuidString(input.accountId, 'accountId') : undefined;

  return await bus.execute<readonly EnvelopeView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListEnvelopes',
      accountId: accountId ?? null,
    },
    resolveAuthContext: async (tx) => {
      if (accountId !== undefined) {
        const nestedCompanyIds = await collectNestedCompanyIdsForRefs(tx.client, [
          { table: 'opc.budget_account', id: accountId },
        ]);
        return {
          resource: {
            companyId: tx.companyId,
            nestedCompanyIds,
          },
        };
      }
      return {};
    },
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      let whereClause = 'WHERE company_id = $1';
      if (accountId !== undefined) {
        params.push(accountId);
        whereClause += ` AND account_id = $${params.length}`;
      }
      const res = await tx.client.query<RawEnvelopeRow>(
        `SELECT ${ENVELOPE_COLUMNS}
         FROM opc.envelope
         ${whereClause}
         ORDER BY created_at ASC, id ASC`,
        params,
      );
      return {
        result: res.rows.map(mapEnvelopeRow),
        targetType: 'envelope',
        targetId: accountId ?? tx.companyId,
        auditSummary: `Listed ${res.rows.length} envelopes`,
      };
    },
  });
}
