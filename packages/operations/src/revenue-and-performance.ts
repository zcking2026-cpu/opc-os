import { createHash, randomUUID } from 'node:crypto';
import {
  COMMERCIAL_FACT_KINDS,
  RECONCILIATION_STATUSES,
  allocateSignedMinorUnits,
  assertActorCanRecordCommercialFactKind,
  computeFrozenCohortSummary,
  computeSlotUtilization,
  summarizeRevenueFiveStages,
  type AllocationWeight,
  type CohortCostEntry,
  type CohortOutcomeEntry,
  type CohortOutcomeStatus,
  type CommercialFactKind,
  type CommercialFactSnapshot,
  type CurrencyRevenueFiveStageSummary,
  type FrozenCohortInput,
  type FrozenCohortSummary,
  type NonCorrectionFactKind,
  type ReconciliationStatus,
  type SignedAllocationResult,
  type SlotUtilizationResult,
  type SlotUtilizationSegment,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  commercialFactId,
  commercialReconciliationId,
  companyId,
  orderRefId,
  principalId,
  taskId,
  type CommercialFactId,
  type CommercialReconciliationId,
  type CompanyId,
  type OrderRefId,
  type PrincipalId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const REPLAY_OR_SIMULATION_EVIDENCE_REGEX = /^\s*(replay|simulation):/i;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MIN_SIGNED_INT64 = -(1n << 63n);
const MAX_SIGNED_INT64 = (1n << 63n) - 1n;
const MAX_CORRECTION_CHAIN_DEPTH = 4096;
const EXTERNAL_FACT_PRODUCER_SENTINEL = principalId('00000000-0000-0000-0000-000000000000');

const COMMERCIAL_FACT_KIND_SET: ReadonlySet<string> = new Set(COMMERCIAL_FACT_KINDS);
const RECONCILIATION_STATUS_SET: ReadonlySet<string> = new Set(RECONCILIATION_STATUSES);

// ============================================================================
// Public Views & Command Inputs
// ============================================================================

export interface CommercialFactView {
  readonly factId: CommercialFactId;
  readonly companyId: CompanyId;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly payloadHash: string;
  readonly kind: CommercialFactKind;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly orderId: OrderRefId | null;
  readonly correctsId: CommercialFactId | null;
  readonly targetKind: NonCorrectionFactKind | null;
  readonly evidenceRef: string;
  readonly recordedByPrincipalId: PrincipalId;
  readonly occurredAtIso: string;
  readonly recordedAtIso: string;
}

export interface RecordCommercialFactResult {
  readonly duplicate: boolean;
  readonly fact: CommercialFactView;
}

export interface CommercialReconciliationView {
  readonly reconciliationId: CommercialReconciliationId;
  readonly companyId: CompanyId;
  readonly factId: CommercialFactId;
  readonly recordedByPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
  readonly version: number;
  readonly status: ReconciliationStatus;
  readonly evidenceRef: string;
  readonly recordedAtIso: string;
}

export interface CommercialFactListEntryView extends CommercialFactView {
  readonly latestReconciliation: CommercialReconciliationView | null;
  readonly reconciliationStatus: ReconciliationStatus | null;
}

export interface RevenueReconciliationCounts {
  readonly matched: number;
  readonly disputed: number;
  readonly unmatched: number;
  readonly unreconciled: number;
}

export interface RevenueFiveStateSummaryView {
  readonly currencies: readonly CurrencyRevenueFiveStageSummary[];
  readonly totalFactCount: number;
  readonly estimatedFactCount: number;
  readonly authoritativeFactCount: number;
  readonly correctionFactCount: number;
  readonly reconciliationCounts: RevenueReconciliationCounts;
}

export interface ProposeEstimatedRevenueInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly factId?: CommercialFactId | undefined;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent?: number | undefined;
  readonly orderId?: OrderRefId | null | undefined;
  readonly evidenceRef: string;
  readonly occurredAtIso?: string | undefined;
  readonly payloadHash?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
}

export interface RecordCommercialFactInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly factId?: CommercialFactId | undefined;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly kind: CommercialFactKind;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent?: number | undefined;
  readonly orderId?: OrderRefId | null | undefined;
  readonly correctsId?: CommercialFactId | null | undefined;
  readonly targetKind?: NonCorrectionFactKind | null | undefined;
  readonly evidenceRef: string;
  readonly occurredAtIso?: string | undefined;
  readonly payloadHash?: string | undefined;
  readonly payload?: Record<string, unknown> | undefined;
  readonly enforceOrderRefundBound?: boolean | undefined;
}

export interface ReconcileCommercialFactInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly reconciliationId?: CommercialReconciliationId | undefined;
  readonly factId: CommercialFactId;
  readonly status: ReconciliationStatus;
  readonly evidenceRef: string;
}

export interface GetRevenueFiveStateSummaryInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly currency?: string | undefined;
  readonly filterToCurrency?: boolean | undefined;
  readonly requireSingleCurrency?: boolean | undefined;
  readonly orderId?: OrderRefId | undefined;
  readonly fromOccurredAtIso?: string | undefined;
  readonly toOccurredAtIso?: string | undefined;
}

export interface ListCommercialFactsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly kind?: CommercialFactKind | undefined;
  readonly currency?: string | undefined;
  readonly orderId?: OrderRefId | undefined;
  readonly limit?: number | undefined;
}

export interface FrozenCohortTaskQueryInput {
  readonly expectedTaskIds: readonly TaskId[];
  readonly costIds?: readonly string[] | undefined;
  readonly unresolvedCostIds?: readonly string[] | undefined;
}

export interface SlotUtilizationWindowInput {
  readonly windowStartMs: number;
  readonly windowEndMs: number;
  readonly segments?: readonly SlotUtilizationSegment[] | undefined;
}

export interface GetPerformanceAttributionViewInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly currency?: string | undefined;
  readonly filterToCurrency?: boolean | undefined;
  readonly requireSingleCurrency?: boolean | undefined;
  readonly orderId?: OrderRefId | undefined;
  readonly fromOccurredAtIso?: string | undefined;
  readonly toOccurredAtIso?: string | undefined;
  readonly costToAllocateMinor?: bigint | undefined;
  readonly sharedCostMinor?: bigint | undefined;
  readonly allocationWeights?: readonly AllocationWeight[] | undefined;
  readonly frozenCohort?: FrozenCohortInput | undefined;
  readonly frozenTaskCohort?: FrozenCohortTaskQueryInput | undefined;
  readonly slotWindow?: SlotUtilizationWindowInput | undefined;
  readonly humanMinutes?: number | undefined;
}

export interface CurrencyPnlDisclosure {
  readonly currency: string;
  readonly currencyExponent: number;
  readonly estimatedProjectedMinor: bigint;
  readonly contractedMinor: bigint;
  readonly verifiedSettledRevenueMinor: bigint;
  readonly refundMinor: bigint;
  readonly receivedCashInMinor: bigint;
  readonly cashOutMinor: bigint;
  readonly availableCashMinor: bigint;
  readonly directCommercialCostMinor: bigint;
  readonly unsettledReceivableMinor: bigint;
  readonly unsettledPayableMinor: bigint;
  readonly netContributionMinor: bigint;
}

export interface UsageEntryCostDisclosure {
  readonly currency: 'USD';
  readonly currencyExponent: 6;
  readonly confirmedCostMicroUsd: bigint;
  readonly entryCount: number;
  readonly correctionEntryCount: number;
  readonly separatelyDisclosedNoDoubleCount: true;
}

export interface PerformanceHumanMinutesDisclosure {
  readonly loggedHumanMinutes: number;
  readonly experimentOutcomeHumanMinutes: number;
  readonly attentionEstimatedHumanMinutes: number;
  readonly callerSuppliedHumanMinutes: number;
  readonly totalHumanMinutes: number;
}

export interface PerformanceAttributionViewResult {
  readonly companyId: CompanyId;
  readonly readOnly: true;
  readonly canMutateAuthority: false;
  readonly revenueSummary: RevenueFiveStateSummaryView;
  readonly pnlByCurrency: readonly CurrencyPnlDisclosure[];
  readonly usageEntryCost: UsageEntryCostDisclosure;
  readonly sharedCostMinor: bigint;
  readonly costAllocation: SignedAllocationResult;
  readonly frozenCohort: FrozenCohortSummary;
  readonly slotUtilization: SlotUtilizationResult;
  readonly humanMinutes: PerformanceHumanMinutesDisclosure;
}

// ============================================================================
// Raw Database Rows & Mapping Helpers
// ============================================================================

interface RawCommercialFactRow {
  readonly company_id: string;
  readonly id: string;
  readonly provider: string;
  readonly provider_account: string;
  readonly event_key: string;
  readonly payload_hash: string;
  readonly kind: CommercialFactKind;
  readonly amount_minor: string | number | bigint;
  readonly currency: string;
  readonly currency_exponent: string | number;
  readonly order_id: string | null;
  readonly corrects_id: string | null;
  readonly target_kind: NonCorrectionFactKind | null;
  readonly evidence_ref: string;
  readonly recorded_by_principal_id: string;
  readonly occurred_at: Date | string;
  readonly recorded_at: Date | string;
}

interface RawCommercialReconciliationRow {
  readonly company_id: string;
  readonly id: string;
  readonly fact_id: string;
  readonly recorded_by_principal_id: string;
  readonly reviewer_principal_id: string;
  readonly version: string | number;
  readonly status: ReconciliationStatus;
  readonly evidence_ref: string;
  readonly recorded_at: Date | string;
}

const COMMERCIAL_FACT_COLUMNS = `
  company_id, id, provider, provider_account, event_key, payload_hash,
  kind, amount_minor, currency, currency_exponent, order_id, corrects_id,
  target_kind, evidence_ref, recorded_by_principal_id, occurred_at, recorded_at
`;

const COMMERCIAL_RECONCILIATION_COLUMNS = `
  company_id, id, fact_id, recorded_by_principal_id, reviewer_principal_id,
  version, status, evidence_ref, recorded_at
`;

function mapCommercialFactRow(row: RawCommercialFactRow): CommercialFactView {
  return {
    factId: commercialFactId(row.id),
    companyId: companyId(row.company_id),
    provider: row.provider,
    providerAccount: row.provider_account,
    eventKey: row.event_key,
    payloadHash: row.payload_hash,
    kind: row.kind,
    amountMinor: parseBigIntColumn(row.amount_minor, 'commercial_fact.amount_minor'),
    currency: row.currency,
    currencyExponent: parseSafeIntColumn(row.currency_exponent, 'commercial_fact.currency_exponent'),
    orderId: row.order_id !== null ? orderRefId(row.order_id) : null,
    correctsId: row.corrects_id !== null ? commercialFactId(row.corrects_id) : null,
    targetKind: row.target_kind,
    evidenceRef: row.evidence_ref,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    occurredAtIso: parseTimestampColumn(row.occurred_at, 'commercial_fact.occurred_at').iso,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'commercial_fact.recorded_at').iso,
  };
}

function mapCommercialReconciliationRow(
  row: RawCommercialReconciliationRow,
): CommercialReconciliationView {
  return {
    reconciliationId: commercialReconciliationId(row.id),
    companyId: companyId(row.company_id),
    factId: commercialFactId(row.fact_id),
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    reviewerPrincipalId: principalId(row.reviewer_principal_id),
    version: parseSafeIntColumn(row.version, 'commercial_reconciliation.version'),
    status: row.status,
    evidenceRef: row.evidence_ref,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'commercial_reconciliation.recorded_at')
      .iso,
  };
}

function toCommercialFactSnapshot(row: RawCommercialFactRow): CommercialFactSnapshot {
  return {
    id: row.id,
    kind: row.kind,
    amountMinor: parseBigIntColumn(row.amount_minor, 'commercial_fact.amount_minor'),
    currency: row.currency,
    currencyExponent: parseSafeIntColumn(row.currency_exponent, 'commercial_fact.currency_exponent'),
    correctsId: row.corrects_id,
    targetKind: row.target_kind,
  };
}

// ============================================================================
// Validation, Serialization & Tenant Helpers
// ============================================================================

function serializeForCommandReceipt(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeForCommandReceipt(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = serializeForCommandReceipt(v);
  }
  return out;
}

function reviveCommercialFactView(fact: CommercialFactView): CommercialFactView {
  const rawAmount: unknown = fact.amountMinor;
  if (typeof rawAmount === 'bigint') {
    return fact;
  }
  if (typeof rawAmount === 'string' && /^-?\d+$/.test(rawAmount)) {
    return {
      ...fact,
      amountMinor: BigInt(rawAmount),
    };
  }
  throw new OpcError('VALIDATION_ERROR', 'Corrupted commercial fact receipt amountMinor');
}

function reviveRecordCommercialFactExecutionResult(
  execResult: CommandExecutionResult<RecordCommercialFactResult>,
): CommandExecutionResult<RecordCommercialFactResult> {
  if (typeof execResult.result.fact.amountMinor === 'bigint') {
    return execResult;
  }
  return {
    ...execResult,
    result: {
      ...execResult.result,
      fact: reviveCommercialFactView(execResult.result.fact),
    },
  };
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

function assertSignedInt64BigInt(value: unknown, field: string): bigint {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an exact BigInt integer`, {
      field,
    });
  }
  if (value < MIN_SIGNED_INT64 || value > MAX_SIGNED_INT64) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds signed 64-bit integer bounds`, {
      field,
      value: value.toString(),
    });
  }
  return value;
}

function parseCurrencyCode(value: unknown): string {
  if (typeof value !== 'string' || !CURRENCY_CODE_REGEX.test(value)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'currency must be a 3-letter uppercase ISO currency code',
      { currency: value },
    );
  }
  return value;
}

function parseCurrencyExponent(value: number | undefined): number {
  if (value === undefined) {
    return 6;
  }
  const parsed = assertNonNegativeSafeInt(value, 'currencyExponent');
  if (parsed > 9) {
    throw new OpcError('VALIDATION_ERROR', 'currencyExponent must be between 0 and 9', {
      currencyExponent: parsed,
    });
  }
  return parsed;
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
): Record<string, unknown> | null {
  if (payload === undefined) {
    return null;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new OpcError('VALIDATION_ERROR', 'payload must be a plain JSON object');
  }
  // Validate strict RFC 8785 serializability upfront.
  canonicalizeJson(payload);
  return payload;
}

function computeCommercialFactPayloadHash(params: {
  readonly kind: CommercialFactKind;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly orderId: OrderRefId | null;
  readonly correctsId: CommercialFactId | null;
  readonly targetKind: NonCorrectionFactKind | null;
  readonly evidenceRef: string;
  readonly occurredAtIso: string | null;
  readonly payload: Record<string, unknown> | null;
}): string {
  const canonical = canonicalizeJson({
    kind: params.kind,
    provider: params.provider,
    providerAccount: params.providerAccount,
    eventKey: params.eventKey,
    amountMinor: params.amountMinor.toString(),
    currency: params.currency,
    currencyExponent: params.currencyExponent,
    orderId: params.orderId,
    correctsId: params.correctsId,
    targetKind: params.targetKind,
    evidenceRef: params.evidenceRef,
    ...(params.occurredAtIso !== null ? { occurredAtIso: params.occurredAtIso } : {}),
    ...(params.payload !== null ? { payload: params.payload } : {}),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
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

type RevenueTenantTable =
  | 'opc.order_ref'
  | 'opc.commercial_fact'
  | 'opc.commercial_reconciliation';

async function collectNestedCompanyIds(
  client: PoolClient,
  refs: readonly { readonly table: RevenueTenantTable; readonly id: string | null | undefined }[],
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
    const row = res.rows[0];
    if (row !== undefined) {
      nestedCompanyIds.push(companyId(row.company_id));
    }
  }
  return nestedCompanyIds;
}

async function collectNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly { readonly table: RevenueTenantTable; readonly id: string | null | undefined }[],
): Promise<PartialAuthContextOverrides> {
  const nestedCompanyIds = await collectNestedCompanyIds(client, refs);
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

async function assertIdUnusedInTx(
  client: PoolClient,
  table: 'opc.commercial_fact' | 'opc.commercial_reconciliation',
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

async function verifyOrderRefParityInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetOrderId: OrderRefId,
  currency: string,
  currencyExponent: number,
): Promise<void> {
  const orderRes = await client.query<{
    readonly id: string;
    readonly currency: string;
    readonly currency_exponent: string | number;
  }>(
    `SELECT id, currency, currency_exponent
     FROM opc.order_ref
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, targetOrderId],
  );
  const orderRow = orderRes.rows[0];
  if (orderRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Order not found or access denied');
  }
  const orderExp = parseSafeIntColumn(orderRow.currency_exponent, 'order_ref.currency_exponent');
  if (orderRow.currency !== currency || orderExp !== currencyExponent) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Commercial fact currency/exponent (${currency}/${currencyExponent}) does not match referenced order_ref (${orderRow.currency}/${orderExp})`,
      {
        orderId: targetOrderId,
        currency,
        currencyExponent,
        orderCurrency: orderRow.currency,
        orderCurrencyExponent: orderExp,
      },
    );
  }
}

async function checkCommercialFactDeduplicationInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly operation: 'RouteOrgRequest' | 'ReconcileFact';
  readonly requestedFactId: CommercialFactId | null;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly payloadHash: string;
  readonly kind: CommercialFactKind;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly orderId: OrderRefId | null;
  readonly correctsId: CommercialFactId | null;
  readonly targetKind: NonCorrectionFactKind | null;
  readonly evidenceRef: string;
  readonly occurredAtIso: string | null;
  readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
}): Promise<CommercialFactView | null> {
  const existingRes = await params.client.query<RawCommercialFactRow>(
    `SELECT ${COMMERCIAL_FACT_COLUMNS}
     FROM opc.commercial_fact
     WHERE company_id = $1
       AND provider = $2
       AND provider_account = $3
       AND event_key = $4
     FOR UPDATE`,
    [params.companyId, params.provider, params.providerAccount, params.eventKey],
  );
  const existing = existingRes.rows[0];
  if (existing === undefined) {
    return null;
  }

  const existingAmount = parseBigIntColumn(existing.amount_minor, 'commercial_fact.amount_minor');
  const existingExp = parseSafeIntColumn(
    existing.currency_exponent,
    'commercial_fact.currency_exponent',
  );
  const existingOccurredAtIso = parseTimestampColumn(
    existing.occurred_at,
    'commercial_fact.occurred_at',
  ).iso;
  const matchesId = params.requestedFactId === null || existing.id === params.requestedFactId;
  const matchesOccurredAt =
    params.occurredAtIso === null || existingOccurredAtIso === params.occurredAtIso;

  if (
    matchesId &&
    existing.payload_hash === params.payloadHash &&
    existing.kind === params.kind &&
    existingAmount === params.amountMinor &&
    existing.currency === params.currency &&
    existingExp === params.currencyExponent &&
    existing.order_id === params.orderId &&
    existing.corrects_id === params.correctsId &&
    existing.target_kind === params.targetKind &&
    existing.evidence_ref === params.evidenceRef &&
    matchesOccurredAt
  ) {
    return mapCommercialFactRow(existing);
  }

  const reason =
    'Commercial fact eventKey already recorded with conflicting payload or attributes';
  params.setDeniedAudit({
    companyId: params.companyId,
    principalId: params.actorPrincipalId,
    operation: params.operation,
    targetType: 'commercial_fact',
    targetId: existing.id,
    reason,
    metadata: {
      provider: params.provider,
      providerAccount: params.providerAccount,
      eventKey: params.eventKey,
      existingFactId: existing.id,
      expectedPayloadHash: existing.payload_hash,
      actualPayloadHash: params.payloadHash,
      expectedEvidenceRef: existing.evidence_ref,
      actualEvidenceRef: params.evidenceRef,
    },
  });
  throw new OpcError('IDEMPOTENCY_CONFLICT', reason, {
    provider: params.provider,
    providerAccount: params.providerAccount,
    eventKey: params.eventKey,
    existingFactId: existing.id,
  });
}

async function resolveAndLockCorrectionChainInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly correctsId: CommercialFactId;
  readonly provider: string;
  readonly providerAccount: string;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly explicitOrderId: OrderRefId | null | undefined;
  readonly explicitTargetKind: NonCorrectionFactKind | null | undefined;
}): Promise<{
  readonly rootFactId: CommercialFactId;
  readonly resolvedOrderId: OrderRefId | null;
  readonly resolvedTargetKind: NonCorrectionFactKind;
  readonly cumulativeAmountMinor: bigint;
}> {
  // Walk up to the root non-CORRECTION commercial_fact, guarding against cycles or missing rows.
  const visited = new Set<string>();
  let cursorId: string = params.correctsId;
  let rootFactId: string | null = null;

  for (let depth = 0; depth <= MAX_CORRECTION_CHAIN_DEPTH; depth += 1) {
    if (visited.has(cursorId)) {
      throw new OpcError('VALIDATION_ERROR', 'Cycle detected in commercial fact correction chain', {
        factId: cursorId,
      });
    }
    visited.add(cursorId);

    const rowRes = await params.client.query<{
      readonly id: string;
      readonly kind: CommercialFactKind;
      readonly corrects_id: string | null;
    }>(
      `SELECT id, kind, corrects_id
       FROM opc.commercial_fact
       WHERE company_id = $1 AND id = $2`,
      [params.companyId, cursorId],
    );
    const row = rowRes.rows[0];
    if (row === undefined) {
      if (cursorId === params.correctsId) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Target commercial fact to correct not found or access denied',
        );
      }
      throw new OpcError(
        'VALIDATION_ERROR',
        `Correction chain references missing ancestor fact ${cursorId}`,
        { ancestorFactId: cursorId },
      );
    }

    if (row.kind !== 'CORRECTION') {
      rootFactId = row.id;
      break;
    }
    if (row.corrects_id === null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `CORRECTION fact ${row.id} is missing corrects_id`,
        { factId: row.id },
      );
    }
    cursorId = row.corrects_id;
  }

  if (rootFactId === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Commercial fact correction chain exceeds maximum depth',
      { maxDepth: MAX_CORRECTION_CHAIN_DEPTH },
    );
  }

  // Discover the entire correction tree rooted at rootFactId and lock rows in ascending UUID order.
  const treeRes = await params.client.query<{ readonly id: string }>(
    `WITH RECURSIVE chain AS (
       SELECT id
       FROM opc.commercial_fact
       WHERE company_id = $1 AND id = $2
       UNION
       SELECT cf.id
       FROM opc.commercial_fact cf
       JOIN chain c ON cf.corrects_id = c.id
       WHERE cf.company_id = $1
     )
     SELECT id FROM chain ORDER BY id ASC`,
    [params.companyId, rootFactId],
  );
  const lockIds = treeRes.rows.map((r) => r.id);

  const lockedRes = await params.client.query<RawCommercialFactRow>(
    `SELECT ${COMMERCIAL_FACT_COLUMNS}
     FROM opc.commercial_fact
     WHERE company_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [params.companyId, lockIds],
  );

  const byId = new Map(lockedRes.rows.map((r) => [r.id, r]));
  const parentRow = byId.get(params.correctsId);
  if (parentRow === undefined) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'Target commercial fact to correct not found or access denied',
    );
  }

  const parentExp = parseSafeIntColumn(
    parentRow.currency_exponent,
    'commercial_fact.currency_exponent',
  );
  if (
    parentRow.provider !== params.provider ||
    parentRow.provider_account !== params.providerAccount
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Correction provider and providerAccount must match parent commercial fact',
      {
        correctsId: params.correctsId,
        provider: params.provider,
        providerAccount: params.providerAccount,
        parentProvider: parentRow.provider,
        parentProviderAccount: parentRow.provider_account,
      },
    );
  }
  if (parentRow.currency !== params.currency || parentExp !== params.currencyExponent) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Correction currency and currencyExponent must match parent commercial fact',
      {
        correctsId: params.correctsId,
        currency: params.currency,
        currencyExponent: params.currencyExponent,
        parentCurrency: parentRow.currency,
        parentCurrencyExponent: parentExp,
      },
    );
  }

  if (params.explicitOrderId !== undefined && params.explicitOrderId !== parentRow.order_id) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Correction orderId must match parent commercial fact orderId',
      {
        correctsId: params.correctsId,
        orderId: params.explicitOrderId,
        parentOrderId: parentRow.order_id,
      },
    );
  }
  const resolvedOrderId =
    parentRow.order_id !== null ? orderRefId(parentRow.order_id) : null;

  const parentStage = (parentRow.target_kind ?? parentRow.kind) as NonCorrectionFactKind;
  if (
    params.explicitTargetKind !== undefined &&
    params.explicitTargetKind !== null &&
    params.explicitTargetKind !== parentStage
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Correction targetKind (${params.explicitTargetKind}) does not match parent effective stage (${parentStage})`,
      {
        correctsId: params.correctsId,
        targetKind: params.explicitTargetKind,
        expectedTargetKind: parentStage,
      },
    );
  }

  let cumulativeAmountMinor = 0n;
  for (const row of lockedRes.rows) {
    cumulativeAmountMinor += parseBigIntColumn(row.amount_minor, 'commercial_fact.amount_minor');
  }

  return {
    rootFactId: commercialFactId(rootFactId),
    resolvedOrderId,
    resolvedTargetKind: parentStage,
    cumulativeAmountMinor,
  };
}

async function insertCommercialFactInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly factId: CommercialFactId;
  readonly provider: string;
  readonly providerAccount: string;
  readonly eventKey: string;
  readonly payloadHash: string;
  readonly kind: CommercialFactKind;
  readonly amountMinor: bigint;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly orderId: OrderRefId | null;
  readonly correctsId: CommercialFactId | null;
  readonly targetKind: NonCorrectionFactKind | null;
  readonly evidenceRef: string;
  readonly recordedByPrincipalId: PrincipalId;
  readonly occurredAtIso: string;
  readonly recordedAtIso: string;
}): Promise<CommercialFactView> {
  const insertRes = await params.client.query<RawCommercialFactRow>(
    `INSERT INTO opc.commercial_fact (
       company_id, id, provider, provider_account, event_key, payload_hash,
       kind, amount_minor, currency, currency_exponent, order_id, corrects_id,
       target_kind, evidence_ref, recorded_by_principal_id, occurred_at, recorded_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11, $12,
       $13, $14, $15, $16::timestamptz, $17::timestamptz
     )
     RETURNING ${COMMERCIAL_FACT_COLUMNS}`,
    [
      params.companyId,
      params.factId,
      params.provider,
      params.providerAccount,
      params.eventKey,
      params.payloadHash,
      params.kind,
      params.amountMinor.toString(),
      params.currency,
      params.currencyExponent,
      params.orderId,
      params.correctsId,
      params.targetKind,
      params.evidenceRef,
      params.recordedByPrincipalId,
      params.occurredAtIso,
      params.recordedAtIso,
    ],
  );
  return mapCommercialFactRow(insertRes.rows[0]!);
}

// ============================================================================
// Revenue Ledger Commands
// ============================================================================

/**
 * Proposes a non-authoritative `ESTIMATED` revenue projection (`RouteOrgRequest` — `human | agent | service`).
 * Strictly forces `kind = 'ESTIMATED'` so projections never touch Contracted, Settled, Received, or Available Cash.
 */
export async function proposeEstimatedRevenue(
  bus: CommandBus,
  input: ProposeEstimatedRevenueInput,
): Promise<CommandExecutionResult<RecordCommercialFactResult>> {
  const hasInjectedNonEstimatedKind =
    'kind' in input &&
    (input as { readonly kind?: unknown }).kind !== undefined &&
    (input as { readonly kind?: unknown }).kind !== 'ESTIMATED';
  const injectedKindValue = hasInjectedNonEstimatedKind
    ? (input as { readonly kind?: unknown }).kind
    : undefined;

  const requestedFactId =
    input.factId !== undefined ? commercialFactId(input.factId) : null;
  const provider = assertNonEmptyText(input.provider, 'provider');
  const providerAccount = assertNonEmptyText(input.providerAccount, 'providerAccount');
  const eventKey = assertNonEmptyText(input.eventKey, 'eventKey');
  const amountMinor = assertSignedInt64BigInt(input.amountMinor, 'amountMinor');
  if (amountMinor < 0n) {
    throw new OpcError('VALIDATION_ERROR', 'ESTIMATED amountMinor must be non-negative', {
      amountMinor: amountMinor.toString(),
    });
  }
  const currency = parseCurrencyCode(input.currency);
  const currencyExponent = parseCurrencyExponent(input.currencyExponent);
  const targetOrderId =
    input.orderId !== undefined && input.orderId !== null ? orderRefId(input.orderId) : null;
  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  const occurredAtParsed = parseStrictIsoTimestamp(input.occurredAtIso, 'occurredAtIso');
  const explicitPayloadHash = assertOptionalSha256Hex(input.payloadHash, 'payloadHash');
  const validatedPayload = validateOptionalPlainPayload(input.payload);
  const payloadDigest =
    validatedPayload !== null
      ? createHash('sha256').update(canonicalizeJson(validatedPayload), 'utf8').digest('hex')
      : null;
  const payloadHash =
    explicitPayloadHash ??
    computeCommercialFactPayloadHash({
      kind: 'ESTIMATED',
      provider,
      providerAccount,
      eventKey,
      amountMinor,
      currency,
      currencyExponent,
      orderId: targetOrderId,
      correctsId: null,
      targetKind: null,
      evidenceRef,
      occurredAtIso: occurredAtParsed?.iso ?? null,
      payload: validatedPayload,
    });

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RecordCommercialFactResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'commercial_fact',
          targetId: requestedFactId,
          metadata: {
            action: 'propose_estimated_revenue',
            provider,
          },
        },
        payload: {
          action: 'propose_estimated_revenue',
          factId: requestedFactId,
          provider,
          providerAccount,
          eventKey,
          payloadHash,
          payloadDigest,
          kind: hasInjectedNonEstimatedKind ? String(injectedKindValue) : 'ESTIMATED',
          amountMinor: amountMinor.toString(),
          currency,
          currencyExponent,
          orderId: targetOrderId,
          evidenceRef,
          occurredAtIso: occurredAtParsed?.iso ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.order_ref', id: targetOrderId },
            { table: 'opc.commercial_fact', id: requestedFactId },
          ]),
        handler: async (tx) => {
          if (hasInjectedNonEstimatedKind) {
            const denyReason = 'proposeEstimatedRevenue strictly permits kind = ESTIMATED only';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'commercial_fact',
              targetId: requestedFactId,
              reason: denyReason,
              metadata: {
                action: 'propose_estimated_revenue',
                injectedKind: String(injectedKindValue),
                provider,
                providerAccount,
                eventKey,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, { kind: injectedKindValue });
          }

          if (targetOrderId !== null) {
            await verifyOrderRefParityInTx(
              tx.client,
              tx.companyId,
              targetOrderId,
              currency,
              currencyExponent,
            );
          }

          const duplicateFact = await checkCommercialFactDeduplicationInTx({
            client: tx.client,
            companyId: tx.companyId,
            actorPrincipalId: tx.actor.principalId,
            operation: 'RouteOrgRequest',
            requestedFactId,
            provider,
            providerAccount,
            eventKey,
            payloadHash,
            kind: 'ESTIMATED',
            amountMinor,
            currency,
            currencyExponent,
            orderId: targetOrderId,
            correctsId: null,
            targetKind: null,
            evidenceRef,
            occurredAtIso: occurredAtParsed?.iso ?? null,
            setDeniedAudit,
          });
          if (duplicateFact !== null) {
            const dupResult: RecordCommercialFactResult = {
              duplicate: true,
              fact: duplicateFact,
            };
            return {
              result: dupResult,
              receiptResult: serializeForCommandReceipt(dupResult) as RecordCommercialFactResult,
              targetType: 'commercial_fact',
              targetId: duplicateFact.factId,
              auditSummary: `Idempotently matched ESTIMATED commercial fact ${duplicateFact.factId}`,
            };
          }

          const assignedId = requestedFactId ?? commercialFactId(randomUUID());
          if (requestedFactId !== null) {
            await assertIdUnusedInTx(tx.client, 'opc.commercial_fact', assignedId, 'CommercialFact');
          }

          const inserted = await insertCommercialFactInTx({
            client: tx.client,
            companyId: tx.companyId,
            factId: assignedId,
            provider,
            providerAccount,
            eventKey,
            payloadHash,
            kind: 'ESTIMATED',
            amountMinor,
            currency,
            currencyExponent,
            orderId: targetOrderId,
            correctsId: null,
            targetKind: null,
            evidenceRef,
            recordedByPrincipalId: tx.actor.principalId,
            occurredAtIso: occurredAtParsed?.iso ?? tx.nowIso,
            recordedAtIso: tx.nowIso,
          });

          const result: RecordCommercialFactResult = {
            duplicate: false,
            fact: inserted,
          };
          return {
            result,
            receiptResult: serializeForCommandReceipt(result) as RecordCommercialFactResult,
            targetType: 'commercial_fact',
            targetId: inserted.factId,
            auditSummary: `Proposed ESTIMATED revenue ${inserted.amountMinor.toString()} ${inserted.currency} (${inserted.factId})`,
            events: [
              {
                eventType: 'commercial_fact.estimated_proposed',
                aggregateType: 'commercial_fact',
                aggregateId: inserted.factId,
                correlationKey: inserted.orderId ?? inserted.factId,
                payload: {
                  factId: inserted.factId,
                  kind: inserted.kind,
                  provider: inserted.provider,
                  providerAccount: inserted.providerAccount,
                  eventKey: inserted.eventKey,
                  amountMinor: inserted.amountMinor.toString(),
                  currency: inserted.currency,
                  currencyExponent: inserted.currencyExponent,
                  orderId: inserted.orderId,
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
        (error.code === 'IDEMPOTENCY_CONFLICT' || error.code === 'FORBIDDEN')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'RouteOrgRequest',
          targetType: 'commercial_fact',
          targetId: requestedFactId,
          reason: error.message,
          metadata: {
            action: 'propose_estimated_revenue',
            provider,
            providerAccount,
            eventKey,
          },
        };
      }
      return null;
    },
  );

  return reviveRecordCommercialFactExecutionResult(execResult);
}

/**
 * Records an authoritative commercial fact (`ORDER | REVENUE | CASH_IN | CASH_OUT | COST | REFUND | RECEIVABLE | PAYABLE | CORRECTION`)
 * via `ReconcileFact` (`human | service` ONLY; allowed even when company stopped / execution revoked).
 * Agents are blocked `FORBIDDEN` by `CommandBus` AND PostgreSQL `guard_commercial_fact_insert()`.
 * Rejects `replay:` / `simulation:` evidence references (`DBG-T12`) and enforces correction chain parity & bounds.
 */
export async function recordCommercialFact(
  bus: CommandBus,
  input: RecordCommercialFactInput,
): Promise<CommandExecutionResult<RecordCommercialFactResult>> {
  const kind = assertValidEnum<CommercialFactKind>(input.kind, COMMERCIAL_FACT_KIND_SET, 'kind');
  if (kind === 'ESTIMATED') {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Use proposeEstimatedRevenue to record ESTIMATED revenue projections',
      { kind },
    );
  }

  const requestedFactId =
    input.factId !== undefined ? commercialFactId(input.factId) : null;
  const provider = assertNonEmptyText(input.provider, 'provider');
  const providerAccount = assertNonEmptyText(input.providerAccount, 'providerAccount');
  const eventKey = assertNonEmptyText(input.eventKey, 'eventKey');
  const amountMinor = assertSignedInt64BigInt(input.amountMinor, 'amountMinor');
  if (kind !== 'CORRECTION' && amountMinor < 0n) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Non-correction commercial fact (${kind}) must have non-negative amountMinor`,
      { kind, amountMinor: amountMinor.toString() },
    );
  }
  const currency = parseCurrencyCode(input.currency);
  const currencyExponent = parseCurrencyExponent(input.currencyExponent);
  const explicitOrderId =
    input.orderId === undefined
      ? undefined
      : input.orderId === null
        ? null
        : orderRefId(input.orderId);
  const requestedCorrectsId =
    input.correctsId !== undefined && input.correctsId !== null
      ? commercialFactId(input.correctsId)
      : null;

  let explicitTargetKind: NonCorrectionFactKind | null | undefined;
  if (kind === 'CORRECTION') {
    if (requestedCorrectsId === null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'correctsId is required when recording a CORRECTION commercial fact',
      );
    }
    if (requestedFactId !== null && requestedFactId === requestedCorrectsId) {
      throw new OpcError('VALIDATION_ERROR', 'Commercial fact cannot correct itself', {
        factId: requestedFactId,
      });
    }
    if (input.targetKind === undefined || input.targetKind === null) {
      explicitTargetKind = input.targetKind;
    } else {
      const checked = assertValidEnum<CommercialFactKind>(
        input.targetKind,
        COMMERCIAL_FACT_KIND_SET,
        'targetKind',
      );
      if (checked === 'CORRECTION') {
        throw new OpcError('VALIDATION_ERROR', 'Correction targetKind cannot be CORRECTION');
      }
      explicitTargetKind = checked;
    }
  } else {
    if (requestedCorrectsId !== null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `correctsId is only allowed when kind is CORRECTION (got ${kind})`,
        { kind },
      );
    }
    if (input.targetKind !== undefined && input.targetKind !== null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `targetKind is only allowed when kind is CORRECTION (got ${kind})`,
        { kind },
      );
    }
    explicitTargetKind = null;
  }

  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  const occurredAtParsed = parseStrictIsoTimestamp(input.occurredAtIso, 'occurredAtIso');
  const explicitPayloadHash = assertOptionalSha256Hex(input.payloadHash, 'payloadHash');
  const validatedPayload = validateOptionalPlainPayload(input.payload);
  const payloadDigest =
    validatedPayload !== null
      ? createHash('sha256').update(canonicalizeJson(validatedPayload), 'utf8').digest('hex')
      : null;
  const enforceOrderRefundBound = input.enforceOrderRefundBound === true;

  const preflightOrderId = explicitOrderId ?? null;
  const payloadSummaryForBus = {
    action: 'record_commercial_fact',
    factId: requestedFactId,
    provider,
    providerAccount,
    eventKey,
    kind,
    amountMinor: amountMinor.toString(),
    currency,
    currencyExponent,
    orderId: preflightOrderId,
    correctsId: requestedCorrectsId,
    targetKind: explicitTargetKind ?? null,
    evidenceRef,
    occurredAtIso: occurredAtParsed?.iso ?? null,
    payloadHash: explicitPayloadHash,
    payloadDigest,
    enforceOrderRefundBound,
  };

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RecordCommercialFactResult>({
        command: 'ReconcileFact',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'commercial_fact',
          targetId: requestedFactId,
          metadata: {
            action: 'record_commercial_fact',
            kind,
          },
        },
        payload: payloadSummaryForBus,
        resolveAuthContext: async (tx) => {
          const nestedCompanyIds = await collectNestedCompanyIds(tx.client, [
            { table: 'opc.order_ref', id: preflightOrderId },
            { table: 'opc.commercial_fact', id: requestedFactId },
            { table: 'opc.commercial_fact', id: requestedCorrectsId },
          ]);
          return {
            resource: {
              companyId: tx.companyId,
              ...(nestedCompanyIds.length > 0 ? { nestedCompanyIds } : {}),
              // External commercial facts originate from external providers/ledgers, not the recording actor.
              producerPrincipalId: EXTERNAL_FACT_PRODUCER_SENTINEL,
            },
          };
        },
        handler: async (tx) => {
          // Belt-and-suspenders domain check alongside CommandBus & PostgreSQL trigger.
          assertActorCanRecordCommercialFactKind(tx.actor.kind, kind);

          if (REPLAY_OR_SIMULATION_EVIDENCE_REGEX.test(evidenceRef)) {
            const denyReason =
              'Simulation or replay evidence cannot back authoritative commercial facts';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'ReconcileFact',
              targetType: 'commercial_fact',
              targetId: requestedFactId,
              reason: denyReason,
              metadata: {
                action: 'record_commercial_fact',
                kind,
                provider,
                providerAccount,
                eventKey,
                evidenceRef,
              },
            });
            throw new OpcError('FORBIDDEN', denyReason, { evidenceRef, kind });
          }

          let resolvedOrderId: OrderRefId | null = explicitOrderId ?? null;
          let resolvedTargetKind: NonCorrectionFactKind | null = null;
          let currentCorrectionCumulative: bigint | null = null;
          let correctionRootFactId: CommercialFactId | null = null;

          if (kind === 'CORRECTION' && requestedCorrectsId !== null) {
            const chain = await resolveAndLockCorrectionChainInTx({
              client: tx.client,
              companyId: tx.companyId,
              correctsId: requestedCorrectsId,
              provider,
              providerAccount,
              currency,
              currencyExponent,
              explicitOrderId,
              explicitTargetKind,
            });
            resolvedOrderId = chain.resolvedOrderId;
            resolvedTargetKind = chain.resolvedTargetKind;
            currentCorrectionCumulative = chain.cumulativeAmountMinor;
            correctionRootFactId = chain.rootFactId;
          }

          if (resolvedOrderId !== null) {
            await verifyOrderRefParityInTx(
              tx.client,
              tx.companyId,
              resolvedOrderId,
              currency,
              currencyExponent,
            );
          }

          const payloadHash =
            explicitPayloadHash ??
            computeCommercialFactPayloadHash({
              kind,
              provider,
              providerAccount,
              eventKey,
              amountMinor,
              currency,
              currencyExponent,
              orderId: resolvedOrderId,
              correctsId: requestedCorrectsId,
              targetKind: resolvedTargetKind,
              evidenceRef,
              occurredAtIso: occurredAtParsed?.iso ?? null,
              payload: validatedPayload,
            });

          // Check (provider, providerAccount, eventKey) deduplication BEFORE cumulative bounds so
          // idempotent retries of valid negative corrections or refunds never fail falsely.
          const duplicateFact = await checkCommercialFactDeduplicationInTx({
            client: tx.client,
            companyId: tx.companyId,
            actorPrincipalId: tx.actor.principalId,
            operation: 'ReconcileFact',
            requestedFactId,
            provider,
            providerAccount,
            eventKey,
            payloadHash,
            kind,
            amountMinor,
            currency,
            currencyExponent,
            orderId: resolvedOrderId,
            correctsId: requestedCorrectsId,
            targetKind: resolvedTargetKind,
            evidenceRef,
            occurredAtIso: occurredAtParsed?.iso ?? null,
            setDeniedAudit,
          });
          if (duplicateFact !== null) {
            const dupResult: RecordCommercialFactResult = {
              duplicate: true,
              fact: duplicateFact,
            };
            return {
              result: dupResult,
              receiptResult: serializeForCommandReceipt(dupResult) as RecordCommercialFactResult,
              targetType: 'commercial_fact',
              targetId: duplicateFact.factId,
              auditSummary: `Idempotently matched ${duplicateFact.kind} commercial fact ${duplicateFact.factId}`,
            };
          }

          if (kind === 'CORRECTION' && currentCorrectionCumulative !== null) {
            const resultingCumulative = currentCorrectionCumulative + amountMinor;
            if (resultingCumulative < 0n) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Cumulative corrections cannot reduce base commercial fact below zero',
                {
                  rootFactId: correctionRootFactId,
                  correctsId: requestedCorrectsId,
                  currentCumulativeMinor: currentCorrectionCumulative.toString(),
                  correctionAmountMinor: amountMinor.toString(),
                  resultingCumulativeMinor: resultingCumulative.toString(),
                },
              );
            }
          }

          if (enforceOrderRefundBound && kind === 'REFUND' && resolvedOrderId !== null) {
            const orderFactsRes = await tx.client.query<RawCommercialFactRow>(
              `SELECT ${COMMERCIAL_FACT_COLUMNS}
               FROM opc.commercial_fact
               WHERE company_id = $1 AND order_id = $2
               ORDER BY id ASC
               FOR UPDATE`,
              [tx.companyId, resolvedOrderId],
            );
            const orderSummaries = summarizeRevenueFiveStages(
              orderFactsRes.rows.map(toCommercialFactSnapshot),
              { currency, requireSingleCurrency: true },
            );
            const orderSummary = orderSummaries[0];
            const settledMinor = orderSummary?.settledMinor ?? 0n;
            const receivedMinor = orderSummary?.receivedMinor ?? 0n;
            const existingRefundMinor = orderSummary?.refundMinor ?? 0n;
            const refundableCap = settledMinor > receivedMinor ? settledMinor : receivedMinor;
            if (existingRefundMinor + amountMinor > refundableCap) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Cumulative refunds cannot exceed settled or received order amount',
                {
                  orderId: resolvedOrderId,
                  currency,
                  existingRefundMinor: existingRefundMinor.toString(),
                  refundAmountMinor: amountMinor.toString(),
                  refundableCapMinor: refundableCap.toString(),
                },
              );
            }
          }

          const assignedId = requestedFactId ?? commercialFactId(randomUUID());
          if (requestedFactId !== null) {
            await assertIdUnusedInTx(tx.client, 'opc.commercial_fact', assignedId, 'CommercialFact');
          }

          const inserted = await insertCommercialFactInTx({
            client: tx.client,
            companyId: tx.companyId,
            factId: assignedId,
            provider,
            providerAccount,
            eventKey,
            payloadHash,
            kind,
            amountMinor,
            currency,
            currencyExponent,
            orderId: resolvedOrderId,
            correctsId: requestedCorrectsId,
            targetKind: resolvedTargetKind,
            evidenceRef,
            recordedByPrincipalId: tx.actor.principalId,
            occurredAtIso: occurredAtParsed?.iso ?? tx.nowIso,
            recordedAtIso: tx.nowIso,
          });

          const result: RecordCommercialFactResult = {
            duplicate: false,
            fact: inserted,
          };
          return {
            result,
            receiptResult: serializeForCommandReceipt(result) as RecordCommercialFactResult,
            targetType: 'commercial_fact',
            targetId: inserted.factId,
            auditSummary: `Recorded ${inserted.kind} commercial fact ${inserted.amountMinor.toString()} ${inserted.currency} (${inserted.factId})`,
            events: [
              {
                eventType: 'commercial_fact.recorded',
                aggregateType: 'commercial_fact',
                aggregateId: inserted.factId,
                correlationKey: inserted.orderId ?? inserted.factId,
                payload: {
                  factId: inserted.factId,
                  kind: inserted.kind,
                  targetKind: inserted.targetKind,
                  correctsId: inserted.correctsId,
                  provider: inserted.provider,
                  providerAccount: inserted.providerAccount,
                  eventKey: inserted.eventKey,
                  amountMinor: inserted.amountMinor.toString(),
                  currency: inserted.currency,
                  currencyExponent: inserted.currencyExponent,
                  orderId: inserted.orderId,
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
        (error.code === 'FORBIDDEN' || error.code === 'IDEMPOTENCY_CONFLICT')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'ReconcileFact',
          targetType: 'commercial_fact',
          targetId: requestedFactId,
          reason: error.message,
          metadata: {
            action: 'record_commercial_fact',
            kind,
            provider,
            providerAccount,
            eventKey,
          },
        };
      }
      return null;
    },
  );

  return reviveRecordCommercialFactExecutionResult(execResult);
}

/**
 * Records an immutable reconciliation verdict (`MATCHED | DISPUTED | UNMATCHED`) against a `commercial_fact`
 * via `ReconcileFact`, enforcing kernel `not_producer` SoD against `fact.recorded_by_principal_id`.
 */
export async function reconcileCommercialFact(
  bus: CommandBus,
  input: ReconcileCommercialFactInput,
): Promise<CommandExecutionResult<CommercialReconciliationView>> {
  const targetFactId = commercialFactId(input.factId);
  const requestedReconciliationId =
    input.reconciliationId !== undefined
      ? commercialReconciliationId(input.reconciliationId)
      : null;
  const status = assertValidEnum<ReconciliationStatus>(
    input.status,
    RECONCILIATION_STATUS_SET,
    'status',
  );
  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<CommercialReconciliationView>({
        command: 'ReconcileFact',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'commercial_fact',
          targetId: targetFactId,
          metadata: {
            action: 'reconcile_commercial_fact',
            factId: targetFactId,
          },
        },
        payload: {
          action: 'reconcile_commercial_fact',
          reconciliationId: requestedReconciliationId,
          factId: targetFactId,
          status,
          evidenceRef,
        },
        resolveAuthContext: async (tx) => {
          const factRes = await tx.client.query<{
            readonly company_id: string;
            readonly recorded_by_principal_id: string;
          }>(
            `SELECT company_id, recorded_by_principal_id
             FROM opc.commercial_fact
             WHERE id = $1`,
            [targetFactId],
          );
          const factRow = factRes.rows[0];
          const nestedIds = await collectNestedCompanyIds(tx.client, [
            { table: 'opc.commercial_reconciliation', id: requestedReconciliationId },
          ]);

          if (factRow === undefined) {
            return {
              resource: {
                companyId: tx.companyId,
                ...(nestedIds.length > 0 ? { nestedCompanyIds: nestedIds } : {}),
                producerPrincipalId: EXTERNAL_FACT_PRODUCER_SENTINEL,
              },
            };
          }

          if (factRow.company_id !== tx.companyId) {
            nestedIds.push(companyId(factRow.company_id));
          }

          return {
            resource: {
              companyId: tx.companyId,
              ...(nestedIds.length > 0 ? { nestedCompanyIds: nestedIds } : {}),
              ...(factRow.company_id === tx.companyId
                ? { producerPrincipalId: principalId(factRow.recorded_by_principal_id) }
                : { producerPrincipalId: EXTERNAL_FACT_PRODUCER_SENTINEL }),
            },
          };
        },
        handler: async (tx) => {
          const factRes = await tx.client.query<{
            readonly id: string;
            readonly recorded_by_principal_id: string;
          }>(
            `SELECT id, recorded_by_principal_id
             FROM opc.commercial_fact
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetFactId],
          );
          const factRow = factRes.rows[0];
          if (factRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Commercial fact not found or access denied',
            );
          }

          if (tx.actor.principalId === factRow.recorded_by_principal_id) {
            const reason = 'Command ReconcileFact violates not_producer separation of duties';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'ReconcileFact',
              targetType: 'commercial_fact',
              targetId: targetFactId,
              reason,
              metadata: {
                action: 'reconcile_commercial_fact',
                recordedByPrincipalId: factRow.recorded_by_principal_id,
              },
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
              factId: targetFactId,
              recordedByPrincipalId: factRow.recorded_by_principal_id,
            });
          }

          const assignedId =
            requestedReconciliationId ?? commercialReconciliationId(randomUUID());
          if (requestedReconciliationId !== null) {
            await assertIdUnusedInTx(
              tx.client,
              'opc.commercial_reconciliation',
              assignedId,
              'CommercialReconciliation',
            );
          }

          const nextVerRes = await tx.client.query<{ readonly next_version: string | number }>(
            `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
             FROM opc.commercial_reconciliation
             WHERE company_id = $1 AND fact_id = $2`,
            [tx.companyId, targetFactId],
          );
          const nextVersion = parseSafeIntColumn(
            nextVerRes.rows[0]?.next_version ?? 1,
            'commercial_reconciliation.next_version',
          );

          const insertRes = await tx.client.query<RawCommercialReconciliationRow>(
            `INSERT INTO opc.commercial_reconciliation (
               company_id, id, fact_id, recorded_by_principal_id, reviewer_principal_id,
               version, status, evidence_ref, recorded_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
             RETURNING ${COMMERCIAL_RECONCILIATION_COLUMNS}`,
            [
              tx.companyId,
              assignedId,
              targetFactId,
              factRow.recorded_by_principal_id,
              tx.actor.principalId,
              nextVersion,
              status,
              evidenceRef,
              tx.nowIso,
            ],
          );
          const view = mapCommercialReconciliationRow(insertRes.rows[0]!);

          return {
            result: view,
            targetType: 'commercial_reconciliation',
            targetId: view.reconciliationId,
            auditSummary: `Reconciled commercial fact ${view.factId} as ${view.status} (v${view.version})`,
            events: [
              {
                eventType: 'commercial_fact.reconciled',
                aggregateType: 'commercial_fact',
                aggregateId: view.factId,
                correlationKey: view.factId,
                payload: {
                  reconciliationId: view.reconciliationId,
                  factId: view.factId,
                  recordedByPrincipalId: view.recordedByPrincipalId,
                  reviewerPrincipalId: view.reviewerPrincipalId,
                  version: view.version,
                  status: view.status,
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
        (error.code === 'SEPARATION_OF_DUTIES_VIOLATION' || error.code === 'FORBIDDEN')
      ) {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'ReconcileFact',
          targetType: 'commercial_fact',
          targetId: targetFactId,
          reason: error.message,
          metadata: {
            action: 'reconcile_commercial_fact',
            factId: targetFactId,
            status,
          },
        };
      }
      return null;
    },
  );
}

// ============================================================================
// Read-Only Revenue Summaries & Performance Attribution
// ============================================================================

async function loadRevenueFiveStateSummaryInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  params: {
    readonly currency: string | undefined;
    readonly filterToCurrency: boolean;
    readonly requireSingleCurrency: boolean;
    readonly orderId: OrderRefId | null;
    readonly fromOccurredAtIso: string | null;
    readonly toOccurredAtIso: string | null;
  },
): Promise<RevenueFiveStateSummaryView> {
  if (params.orderId !== null) {
    const orderExists = await client.query<{ readonly id: string }>(
      'SELECT id FROM opc.order_ref WHERE company_id = $1 AND id = $2',
      [targetCompanyId, params.orderId],
    );
    if (orderExists.rows.length === 0) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Order not found or access denied');
    }
  }

  const sqlCurrencyFilter = params.filterToCurrency && params.currency !== undefined
    ? params.currency
    : null;

  const factRes = await client.query<RawCommercialFactRow>(
    `SELECT ${COMMERCIAL_FACT_COLUMNS}
     FROM opc.commercial_fact
     WHERE company_id = $1
       AND ($2::uuid IS NULL OR order_id = $2)
       AND ($3::timestamptz IS NULL OR occurred_at >= $3::timestamptz)
       AND ($4::timestamptz IS NULL OR occurred_at <= $4::timestamptz)
       AND ($5::text IS NULL OR currency = $5)
     ORDER BY occurred_at ASC, recorded_at ASC, id ASC`,
    [
      targetCompanyId,
      params.orderId,
      params.fromOccurredAtIso,
      params.toOccurredAtIso,
      sqlCurrencyFilter,
    ],
  );

  const snapshots: CommercialFactSnapshot[] = factRes.rows.map(toCommercialFactSnapshot);
  const inWindowFactIds = new Set(factRes.rows.map((r) => r.id));
  const missingParentIds: string[] = [];
  for (const row of factRes.rows) {
    if (
      row.kind === 'CORRECTION' &&
      row.corrects_id !== null &&
      !inWindowFactIds.has(row.corrects_id)
    ) {
      missingParentIds.push(row.corrects_id);
    }
  }

  const stubCountByBucketKey = new Map<string, number>();
  if (missingParentIds.length > 0) {
    const ancestorRes = await client.query<RawCommercialFactRow>(
      `WITH RECURSIVE anc AS (
         SELECT ${COMMERCIAL_FACT_COLUMNS}
         FROM opc.commercial_fact
         WHERE company_id = $1 AND id = ANY($2::uuid[])
         UNION
         SELECT cf.company_id, cf.id, cf.provider, cf.provider_account, cf.event_key, cf.payload_hash,
                cf.kind, cf.amount_minor, cf.currency, cf.currency_exponent, cf.order_id, cf.corrects_id,
                cf.target_kind, cf.evidence_ref, cf.recorded_by_principal_id, cf.occurred_at, cf.recorded_at
         FROM opc.commercial_fact cf
         JOIN anc a ON cf.id = a.corrects_id
         WHERE cf.company_id = $1
       )
       SELECT ${COMMERCIAL_FACT_COLUMNS} FROM anc`,
      [targetCompanyId, missingParentIds],
    );
    for (const ancRow of ancestorRes.rows) {
      if (inWindowFactIds.has(ancRow.id)) {
        continue;
      }
      inWindowFactIds.add(ancRow.id);
      const ancExp = parseSafeIntColumn(
        ancRow.currency_exponent,
        'commercial_fact.currency_exponent',
      );
      snapshots.push({
        id: ancRow.id,
        kind: ancRow.kind,
        amountMinor: 0n,
        currency: ancRow.currency,
        currencyExponent: ancExp,
        correctsId: ancRow.corrects_id,
        targetKind: ancRow.target_kind,
      });
      const bucketKey = `${ancRow.currency}\0${ancExp}`;
      stubCountByBucketKey.set(bucketKey, (stubCountByBucketKey.get(bucketKey) ?? 0) + 1);
    }
  }

  const rawCurrencies = summarizeRevenueFiveStages(snapshots, {
    ...(params.currency !== undefined ? { currency: params.currency } : {}),
    ...(params.filterToCurrency ? { filterToCurrency: true } : {}),
    ...(params.requireSingleCurrency ? { requireSingleCurrency: true } : {}),
  });
  const currencies: CurrencyRevenueFiveStageSummary[] = rawCurrencies.map((bucket) => {
    const bucketKey = `${bucket.currency}\0${bucket.currencyExponent}`;
    const stubCount = stubCountByBucketKey.get(bucketKey) ?? 0;
    return stubCount > 0
      ? { ...bucket, factCount: bucket.factCount - stubCount }
      : bucket;
  });

  let estimatedFactCount = 0;
  let authoritativeFactCount = 0;
  let correctionFactCount = 0;
  for (const row of factRes.rows) {
    if (row.kind === 'ESTIMATED') {
      estimatedFactCount += 1;
    } else if (row.kind === 'CORRECTION') {
      correctionFactCount += 1;
    } else {
      authoritativeFactCount += 1;
    }
  }

  let matched = 0;
  let disputed = 0;
  let unmatched = 0;
  let unreconciled = 0;

  if (factRes.rows.length > 0) {
    const factIds = factRes.rows.map((r) => r.id);
    const recRes = await client.query<{
      readonly fact_id: string;
      readonly status: ReconciliationStatus;
    }>(
      `SELECT DISTINCT ON (fact_id) fact_id, status
       FROM opc.commercial_reconciliation
       WHERE company_id = $1 AND fact_id = ANY($2::uuid[])
       ORDER BY fact_id ASC, version DESC`,
      [targetCompanyId, factIds],
    );
    const latestStatusByFact = new Map(recRes.rows.map((r) => [r.fact_id, r.status]));
    for (const factIdValue of factIds) {
      const latestStatus = latestStatusByFact.get(factIdValue);
      if (latestStatus === 'MATCHED') {
        matched += 1;
      } else if (latestStatus === 'DISPUTED') {
        disputed += 1;
      } else if (latestStatus === 'UNMATCHED') {
        unmatched += 1;
      } else {
        unreconciled += 1;
      }
    }
  }

  return {
    currencies,
    totalFactCount: factRes.rows.length,
    estimatedFactCount,
    authoritativeFactCount,
    correctionFactCount,
    reconciliationCounts: {
      matched,
      disputed,
      unmatched,
      unreconciled,
    },
  };
}

function reviveRevenueFiveStateSummary(
  summary: RevenueFiveStateSummaryView,
): RevenueFiveStateSummaryView {
  return {
    ...summary,
    currencies: summary.currencies.map((bucket) => ({
      ...bucket,
      estimatedMinor: BigInt(bucket.estimatedMinor),
      contractedMinor: BigInt(bucket.contractedMinor),
      settledMinor: BigInt(bucket.settledMinor),
      receivedMinor: BigInt(bucket.receivedMinor),
      availableCashMinor: BigInt(bucket.availableCashMinor),
      cashOutMinor: BigInt(bucket.cashOutMinor),
      refundMinor: BigInt(bucket.refundMinor),
      costMinor: BigInt(bucket.costMinor),
      receivableMinor: BigInt(bucket.receivableMinor),
      payableMinor: BigInt(bucket.payableMinor),
      netContributionMinor: BigInt(bucket.netContributionMinor),
    })),
  };
}

/**
 * Returns the exact `BigInt` five-stage commercial revenue summary (`Estimated`, `Contracted`, `Settled`,
 * `Received`, `Available Cash`) grouped strictly by `(currency, currencyExponent)` (`QueryAuthorizedView`).
 */
export async function getRevenueFiveStateSummary(
  bus: CommandBus,
  input: GetRevenueFiveStateSummaryInput,
): Promise<CommandExecutionResult<RevenueFiveStateSummaryView>> {
  const currency = input.currency !== undefined ? parseCurrencyCode(input.currency) : undefined;
  const filterToCurrency = input.filterToCurrency === true;
  const requireSingleCurrency = input.requireSingleCurrency === true;
  const orderFilter = input.orderId !== undefined ? orderRefId(input.orderId) : null;
  const fromParsed = parseStrictIsoTimestamp(input.fromOccurredAtIso, 'fromOccurredAtIso');
  const toParsed = parseStrictIsoTimestamp(input.toOccurredAtIso, 'toOccurredAtIso');
  if (fromParsed !== null && toParsed !== null && fromParsed.ms > toParsed.ms) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'fromOccurredAtIso must not be after toOccurredAtIso',
      {
        fromOccurredAtIso: fromParsed.iso,
        toOccurredAtIso: toParsed.iso,
      },
    );
  }

  const execResult = await bus.execute<RevenueFiveStateSummaryView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetRevenueFiveStateSummary',
      currency: currency ?? null,
      filterToCurrency,
      requireSingleCurrency,
      orderId: orderFilter,
      fromOccurredAtIso: fromParsed?.iso ?? null,
      toOccurredAtIso: toParsed?.iso ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.order_ref', id: orderFilter },
      ]),
    handler: async (tx) => {
      const summary = await loadRevenueFiveStateSummaryInTx(tx.client, tx.companyId, {
        currency,
        filterToCurrency,
        requireSingleCurrency,
        orderId: orderFilter,
        fromOccurredAtIso: fromParsed?.iso ?? null,
        toOccurredAtIso: toParsed?.iso ?? null,
      });

      return {
        result: summary,
        receiptResult: serializeForCommandReceipt(summary) as RevenueFiveStateSummaryView,
        targetType: 'commercial_fact',
        targetId: orderFilter ?? tx.companyId,
        auditSummary: `Summarized ${summary.totalFactCount} commercial fact(s) across ${summary.currencies.length} currency bucket(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveRevenueFiveStateSummary(execResult.result),
    };
  }
  return execResult;
}

/**
 * Lists tenant commercial facts along with each fact's latest independent reconciliation verdict (`QueryAuthorizedView`).
 */
export async function listCommercialFacts(
  bus: CommandBus,
  input: ListCommercialFactsInput,
): Promise<CommandExecutionResult<readonly CommercialFactListEntryView[]>> {
  const kindFilter =
    input.kind !== undefined
      ? assertValidEnum<CommercialFactKind>(input.kind, COMMERCIAL_FACT_KIND_SET, 'kind')
      : null;
  const currencyFilter =
    input.currency !== undefined ? parseCurrencyCode(input.currency) : null;
  const orderFilter = input.orderId !== undefined ? orderRefId(input.orderId) : null;
  const limit = parseLimit(input.limit, 200, 1000);

  const execResult = await bus.execute<readonly CommercialFactListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCommercialFacts',
      kind: kindFilter,
      currency: currencyFilter,
      orderId: orderFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.order_ref', id: orderFilter },
      ]),
    handler: async (tx) => {
      if (orderFilter !== null) {
        const orderExists = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.order_ref WHERE company_id = $1 AND id = $2',
          [tx.companyId, orderFilter],
        );
        if (orderExists.rows.length === 0) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Order not found or access denied');
        }
      }

      const factRes = await tx.client.query<RawCommercialFactRow>(
        `SELECT ${COMMERCIAL_FACT_COLUMNS}
         FROM opc.commercial_fact
         WHERE company_id = $1
           AND ($2::text IS NULL OR kind = $2)
           AND ($3::text IS NULL OR currency = $3)
           AND ($4::uuid IS NULL OR order_id = $4)
         ORDER BY occurred_at DESC, recorded_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, kindFilter, currencyFilter, orderFilter, limit],
      );
      if (factRes.rows.length === 0) {
        return {
          result: [],
          targetType: 'commercial_fact',
          targetId: tx.companyId,
          auditSummary: 'Listed 0 commercial fact(s)',
        };
      }

      const factIds = factRes.rows.map((r) => r.id);
      const recRes = await tx.client.query<RawCommercialReconciliationRow>(
        `SELECT DISTINCT ON (fact_id) ${COMMERCIAL_RECONCILIATION_COLUMNS}
         FROM opc.commercial_reconciliation
         WHERE company_id = $1 AND fact_id = ANY($2::uuid[])
         ORDER BY fact_id ASC, version DESC`,
        [tx.companyId, factIds],
      );
      const latestRecByFact = new Map<string, CommercialReconciliationView>();
      for (const row of recRes.rows) {
        latestRecByFact.set(row.fact_id, mapCommercialReconciliationRow(row));
      }

      const entries: CommercialFactListEntryView[] = factRes.rows.map((row) => {
        const mapped = mapCommercialFactRow(row);
        const latestReconciliation = latestRecByFact.get(row.id) ?? null;
        return {
          ...mapped,
          latestReconciliation,
          reconciliationStatus: latestReconciliation?.status ?? null,
        };
      });

      return {
        result: entries,
        receiptResult: serializeForCommandReceipt(entries) as readonly CommercialFactListEntryView[],
        targetType: 'commercial_fact',
        targetId: tx.companyId,
        auditSummary: `Listed ${entries.length} commercial fact(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map((entry) => ({
        ...reviveCommercialFactView(entry),
        latestReconciliation: entry.latestReconciliation,
        reconciliationStatus: entry.reconciliationStatus,
      })),
    };
  }
  return execResult;
}

async function resolveFrozenTaskCohortInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  cohortQuery: FrozenCohortTaskQueryInput | null,
): Promise<FrozenCohortSummary> {
  let expectedTaskIds: readonly TaskId[];
  if (cohortQuery !== null) {
    expectedTaskIds = cohortQuery.expectedTaskIds;
  } else {
    const allTasksRes = await client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.task
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    );
    expectedTaskIds = allTasksRes.rows.map((r) => taskId(r.id));
  }

  const taskStatusById = new Map<string, string>();
  const unknownTaskIds = new Set<string>();
  const usageRows: Array<{ readonly id: string; readonly amount: string | number | bigint }> = [];
  const unresolvedReservationIds: string[] = [];

  if (expectedTaskIds.length > 0) {
    const taskRes = await client.query<{ readonly id: string; readonly status: string }>(
      `SELECT id, status
       FROM opc.task
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [targetCompanyId, expectedTaskIds],
    );
    for (const row of taskRes.rows) {
      taskStatusById.set(row.id, row.status);
    }

    // Detect UNKNOWN execution states attached to non-terminal tasks so UNKNOWN is never conflated with PENDING.
    const unknownActionRes = await client.query<{ readonly task_id: string }>(
      `SELECT DISTINCT task_id FROM (
         SELECT task_id
         FROM opc.action_intent
         WHERE company_id = $1 AND task_id = ANY($2::uuid[]) AND status = 'UNKNOWN'
         UNION
         SELECT task_id
         FROM opc.dispatch_attempt
         WHERE company_id = $1 AND task_id = ANY($2::uuid[]) AND status = 'UNKNOWN'
         UNION
         SELECT task_id
         FROM opc.agent_request_ticket
         WHERE company_id = $1 AND task_id = ANY($2::uuid[]) AND state = 'UNKNOWN'
         UNION
         SELECT task_id
         FROM opc.step
         WHERE company_id = $1 AND task_id = ANY($2::uuid[]) AND status = 'LOST'
       ) unk`,
      [targetCompanyId, expectedTaskIds],
    );
    for (const row of unknownActionRes.rows) {
      unknownTaskIds.add(row.task_id);
    }

    const usageRes = await client.query<{
      readonly id: string;
      readonly amount: string | number | bigint;
    }>(
      `WITH RECURSIVE task_usage AS (
         SELECT id, amount
         FROM opc.usage_entry
         WHERE company_id = $1 AND task_id = ANY($2::uuid[])
         UNION
         SELECT ue.id, ue.amount
         FROM opc.usage_entry ue
         JOIN task_usage tu ON ue.correction_of = tu.id
         WHERE ue.company_id = $1
       )
       SELECT id, amount FROM task_usage ORDER BY id ASC`,
      [targetCompanyId, expectedTaskIds],
    );
    usageRows.push(...usageRes.rows);

    const resvRes = await client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.reservation
       WHERE company_id = $1
         AND task_id = ANY($2::uuid[])
         AND status IN ('HELD', 'AT_RISK')
         AND (held > 0 OR risk > 0)
       ORDER BY id ASC`,
      [targetCompanyId, expectedTaskIds],
    );
    for (const row of resvRes.rows) {
      unresolvedReservationIds.push(`reservation:${row.id}`);
    }
  } else if (cohortQuery === null) {
    // Also include company-wide usage entries when inspecting whole company without task filters.
    const allUsageRes = await client.query<{
      readonly id: string;
      readonly amount: string | number | bigint;
    }>(
      `SELECT id, amount
       FROM opc.usage_entry
       WHERE company_id = $1
       ORDER BY id ASC`,
      [targetCompanyId],
    );
    usageRows.push(...allUsageRes.rows);
  }

  const outcomes: CohortOutcomeEntry[] = [];
  const seenExpectedForOutcomes = new Set<string>();
  for (const tid of expectedTaskIds) {
    if (seenExpectedForOutcomes.has(tid)) {
      continue;
    }
    seenExpectedForOutcomes.add(tid);

    const status = taskStatusById.get(tid);
    if (status === undefined) {
      // Missing from opc.task -> NOT_STARTED
      outcomes.push({ id: tid, status: 'NOT_STARTED' });
      continue;
    }

    let mappedStatus: CohortOutcomeStatus;
    if (status === 'COMPLETED') {
      mappedStatus = 'ACCEPTED';
    } else if (status === 'FAILED') {
      mappedStatus = 'FAILED';
    } else if (status === 'CANCELLED') {
      mappedStatus = 'CANCELLED';
    } else if (unknownTaskIds.has(tid)) {
      mappedStatus = 'UNKNOWN';
    } else {
      mappedStatus = 'PENDING';
    }
    outcomes.push({ id: tid, status: mappedStatus });
  }

  const explicitCostIds = cohortQuery?.costIds ?? [];
  const explicitUnresolvedIds = cohortQuery?.unresolvedCostIds ?? [];
  const unresolvedSet = new Set<string>(explicitUnresolvedIds);

  const usageAmountById = new Map<string, bigint>();
  for (const row of usageRows) {
    usageAmountById.set(row.id, parseBigIntColumn(row.amount, 'usage_entry.amount'));
  }

  // If caller provided custom costIds that might reference other company usage_entry rows, look them up.
  const uuidCostIds = explicitCostIds.filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  );
  if (uuidCostIds.length > 0) {
    const extraUsageRes = await client.query<{
      readonly id: string;
      readonly amount: string | number | bigint;
    }>(
      `SELECT id, amount
       FROM opc.usage_entry
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [targetCompanyId, uuidCostIds],
    );
    for (const row of extraUsageRes.rows) {
      usageAmountById.set(row.id, parseBigIntColumn(row.amount, 'usage_entry.amount'));
    }
  }

  const costIds: string[] = [...explicitCostIds];
  const presentCostIdSet = new Set<string>(explicitCostIds);

  for (const uid of usageAmountById.keys()) {
    if (!presentCostIdSet.has(uid)) {
      costIds.push(uid);
      presentCostIdSet.add(uid);
    }
  }
  for (const rid of unresolvedReservationIds) {
    if (!presentCostIdSet.has(rid)) {
      costIds.push(rid);
      presentCostIdSet.add(rid);
    }
  }
  for (const unresId of explicitUnresolvedIds) {
    if (!presentCostIdSet.has(unresId)) {
      costIds.push(unresId);
      presentCostIdSet.add(unresId);
    }
  }

  const costs: CohortCostEntry[] = [];
  const seenCostIdsForEntries = new Set<string>();
  for (const cid of costIds) {
    if (seenCostIdsForEntries.has(cid)) {
      continue;
    }
    seenCostIdsForEntries.add(cid);
    if (unresolvedSet.has(cid)) {
      costs.push({ id: cid, amountMinor: null });
    } else {
      const resolvedAmount = usageAmountById.get(cid);
      costs.push({
        id: cid,
        amountMinor: resolvedAmount !== undefined ? resolvedAmount : null,
      });
    }
  }

  return computeFrozenCohortSummary({
    expectedIds: expectedTaskIds,
    outcomes,
    costIds,
    costs,
  });
}

async function resolveSlotUtilizationInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  nowMs: number,
  slotWindow: SlotUtilizationWindowInput | undefined,
): Promise<SlotUtilizationResult> {
  if (slotWindow !== undefined && slotWindow.segments !== undefined) {
    return computeSlotUtilization(
      slotWindow.segments,
      slotWindow.windowStartMs,
      slotWindow.windowEndMs,
    );
  }

  const quotaRes = await client.query<{ readonly max_requests: number }>(
    `SELECT max_requests
     FROM opc.agent_quota_policy
     WHERE company_id = $1`,
    [targetCompanyId],
  );
  const capacity = quotaRes.rows[0]?.max_requests ?? 0;

  if (slotWindow === undefined) {
    // Instantaneous live slot utilization snapshot at nowMs: preserves UNKNOWN and >100% overCapacity.
    const countsRes = await client.query<{
      readonly state: 'RESERVED' | 'HANDOFF_MARKED' | 'UNKNOWN';
      readonly cnt: string;
    }>(
      `SELECT state, COUNT(*)::text AS cnt
       FROM opc.agent_request_ticket
       WHERE company_id = $1
         AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')
       GROUP BY state`,
      [targetCompanyId],
    );
    let occupied = 0;
    let unknown = 0;
    for (const row of countsRes.rows) {
      const count = Number.parseInt(row.cnt, 10);
      if (row.state === 'UNKNOWN') {
        unknown += count;
      } else {
        occupied += count;
      }
    }
    const snapStart = Math.max(0, nowMs);
    const snapEnd = snapStart + 1;
    return computeSlotUtilization(
      [
        {
          startMs: snapStart,
          endMs: snapEnd,
          capacity,
          occupied,
          unknown,
        },
      ],
      snapStart,
      snapEnd,
    );
  }

  const windowStartMs = assertNonNegativeSafeInt(slotWindow.windowStartMs, 'slotWindow.windowStartMs');
  const windowEndMs = assertNonNegativeSafeInt(slotWindow.windowEndMs, 'slotWindow.windowEndMs');
  if (windowEndMs <= windowStartMs) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'slotWindow.windowEndMs must be strictly greater than slotWindow.windowStartMs',
      { windowStartMs, windowEndMs },
    );
  }

  const ticketRes = await client.query<{
    readonly state: string;
    readonly admitted_at: Date | string;
    readonly handoff_at: Date | string | null;
    readonly ended_at: Date | string | null;
  }>(
    `SELECT state, admitted_at, handoff_at, ended_at
     FROM opc.agent_request_ticket
     WHERE company_id = $1
       AND admitted_at IS NOT NULL`,
    [targetCompanyId],
  );

  interface TicketInterval {
    readonly startMs: number;
    readonly endMs: number;
    readonly unknownStartMs: number | null;
    readonly isUnknownState: boolean;
  }

  const intervals: TicketInterval[] = [];
  const boundarySet = new Set<number>([windowStartMs, windowEndMs]);

  for (const row of ticketRes.rows) {
    const startMs = parseTimestampColumn(row.admitted_at, 'agent_request_ticket.admitted_at').ms;
    const endMs =
      row.ended_at !== null
        ? parseTimestampColumn(row.ended_at, 'agent_request_ticket.ended_at').ms
        : Number.POSITIVE_INFINITY;
    if (endMs <= windowStartMs || startMs >= windowEndMs) {
      continue;
    }
    const unknownStartMs =
      row.state === 'UNKNOWN'
        ? row.handoff_at !== null
          ? parseTimestampColumn(row.handoff_at, 'agent_request_ticket.handoff_at').ms
          : startMs
        : null;

    if (startMs > windowStartMs && startMs < windowEndMs) {
      boundarySet.add(startMs);
    }
    if (endMs > windowStartMs && endMs < windowEndMs) {
      boundarySet.add(endMs);
    }
    if (unknownStartMs !== null && unknownStartMs > windowStartMs && unknownStartMs < windowEndMs) {
      boundarySet.add(unknownStartMs);
    }

    intervals.push({
      startMs,
      endMs,
      unknownStartMs,
      isUnknownState: row.state === 'UNKNOWN',
    });
  }

  const boundaries = [...boundarySet].sort((a, b) => a - b);
  const segments: SlotUtilizationSegment[] = [];

  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const segStart = boundaries[i]!;
    const segEnd = boundaries[i + 1]!;
    let occupied = 0;
    let unknown = 0;

    for (const iv of intervals) {
      if (iv.startMs <= segStart && segEnd <= iv.endMs) {
        if (iv.isUnknownState && iv.unknownStartMs !== null && iv.unknownStartMs <= segStart) {
          unknown += 1;
        } else {
          occupied += 1;
        }
      }
    }

    segments.push({
      startMs: segStart,
      endMs: segEnd,
      capacity,
      occupied,
      unknown,
    });
  }

  return computeSlotUtilization(segments, windowStartMs, windowEndMs);
}

function revivePerformanceAttributionView(
  view: PerformanceAttributionViewResult,
): PerformanceAttributionViewResult {
  return {
    ...view,
    revenueSummary: reviveRevenueFiveStateSummary(view.revenueSummary),
    pnlByCurrency: view.pnlByCurrency.map((p) => ({
      ...p,
      estimatedProjectedMinor: BigInt(p.estimatedProjectedMinor),
      contractedMinor: BigInt(p.contractedMinor),
      verifiedSettledRevenueMinor: BigInt(p.verifiedSettledRevenueMinor),
      refundMinor: BigInt(p.refundMinor),
      receivedCashInMinor: BigInt(p.receivedCashInMinor),
      cashOutMinor: BigInt(p.cashOutMinor),
      availableCashMinor: BigInt(p.availableCashMinor),
      directCommercialCostMinor: BigInt(p.directCommercialCostMinor),
      unsettledReceivableMinor: BigInt(p.unsettledReceivableMinor),
      unsettledPayableMinor: BigInt(p.unsettledPayableMinor),
      netContributionMinor: BigInt(p.netContributionMinor),
    })),
    usageEntryCost: {
      ...view.usageEntryCost,
      confirmedCostMicroUsd: BigInt(view.usageEntryCost.confirmedCostMicroUsd),
    },
    sharedCostMinor: BigInt(view.sharedCostMinor),
    costAllocation: {
      amountMinor: BigInt(view.costAllocation.amountMinor),
      totalWeight: BigInt(view.costAllocation.totalWeight),
      allocations: view.costAllocation.allocations.map((line) => ({
        consumerId: line.consumerId,
        weight: BigInt(line.weight),
        allocatedMinor: BigInt(line.allocatedMinor),
      })),
      suspenseMinor: BigInt(view.costAllocation.suspenseMinor),
    },
    frozenCohort: {
      ...view.frozenCohort,
      acceptanceRateBps: BigInt(view.frozenCohort.acceptanceRateBps),
      netCostMinor: BigInt(view.frozenCohort.netCostMinor),
      costPerAcceptedMinor:
        view.frozenCohort.costPerAcceptedMinor !== null
          ? BigInt(view.frozenCohort.costPerAcceptedMinor)
          : null,
    },
    slotUtilization: {
      ...view.slotUtilization,
      windowDurationMs: BigInt(view.slotUtilization.windowDurationMs),
      occupiedSlotMs: BigInt(view.slotUtilization.occupiedSlotMs),
      unknownSlotMs: BigInt(view.slotUtilization.unknownSlotMs),
      capacitySlotMs: BigInt(view.slotUtilization.capacitySlotMs),
      utilizationBps:
        view.slotUtilization.utilizationBps !== null
          ? BigInt(view.slotUtilization.utilizationBps)
          : null,
    },
  };
}

/**
 * 100% read-only Performance Attribution view (`QueryAuthorizedView` — ZERO DB writes,
 * ZERO mutations to permissions/quotas/budgets/`event_seq`).
 * Computes exact `BigInt` signed cost allocation (`allocateSignedMinorUnits` with explicit `suspenseMinor`),
 * frozen cohort summaries (`computeFrozenCohortSummary`), un-clamped slot utilization (`computeSlotUtilization`),
 * and separated P&L + `usage_entry` + `humanMinutes` disclosures.
 */
export async function getPerformanceAttributionView(
  bus: CommandBus,
  input: GetPerformanceAttributionViewInput,
): Promise<CommandExecutionResult<PerformanceAttributionViewResult>> {
  const currency = input.currency !== undefined ? parseCurrencyCode(input.currency) : undefined;
  const filterToCurrency = input.filterToCurrency === true;
  const requireSingleCurrency = input.requireSingleCurrency === true;
  const orderFilter = input.orderId !== undefined ? orderRefId(input.orderId) : null;
  const fromParsed = parseStrictIsoTimestamp(input.fromOccurredAtIso, 'fromOccurredAtIso');
  const toParsed = parseStrictIsoTimestamp(input.toOccurredAtIso, 'toOccurredAtIso');
  if (fromParsed !== null && toParsed !== null && fromParsed.ms > toParsed.ms) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'fromOccurredAtIso must not be after toOccurredAtIso',
      {
        fromOccurredAtIso: fromParsed.iso,
        toOccurredAtIso: toParsed.iso,
      },
    );
  }

  const explicitCostToAllocate =
    input.costToAllocateMinor !== undefined
      ? assertSignedInt64BigInt(input.costToAllocateMinor, 'costToAllocateMinor')
      : undefined;
  const explicitSharedCost =
    input.sharedCostMinor !== undefined
      ? assertSignedInt64BigInt(input.sharedCostMinor, 'sharedCostMinor')
      : 0n;
  const allocationWeights = input.allocationWeights ?? [];
  // Validate allocation weights shape/bounds upfront.
  allocateSignedMinorUnits(0n, allocationWeights);

  const callerHumanMinutes =
    input.humanMinutes !== undefined
      ? assertNonNegativeSafeInt(input.humanMinutes, 'humanMinutes')
      : 0;

  let frozenTaskIds: readonly TaskId[] = [];
  if (input.frozenTaskCohort !== undefined) {
    if (input.frozenCohort !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Provide either frozenCohort or frozenTaskCohort, not both',
      );
    }
    if (!Array.isArray(input.frozenTaskCohort.expectedTaskIds)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'frozenTaskCohort.expectedTaskIds must be an array of TaskId UUIDs',
      );
    }
    if (
      input.frozenTaskCohort.costIds !== undefined &&
      !Array.isArray(input.frozenTaskCohort.costIds)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'frozenTaskCohort.costIds must be an array of strings',
      );
    }
    if (
      input.frozenTaskCohort.unresolvedCostIds !== undefined &&
      !Array.isArray(input.frozenTaskCohort.unresolvedCostIds)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'frozenTaskCohort.unresolvedCostIds must be an array of strings',
      );
    }
    frozenTaskIds = input.frozenTaskCohort.expectedTaskIds.map((id) => taskId(id));
  }

  const execResult = await bus.execute<PerformanceAttributionViewResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetPerformanceAttributionView',
      currency: currency ?? null,
      filterToCurrency,
      requireSingleCurrency,
      orderId: orderFilter,
      fromOccurredAtIso: fromParsed?.iso ?? null,
      toOccurredAtIso: toParsed?.iso ?? null,
      costToAllocateMinor: explicitCostToAllocate?.toString() ?? null,
      sharedCostMinor: explicitSharedCost.toString(),
      allocationWeightsCount: allocationWeights.length,
      frozenTaskIdsCount: frozenTaskIds.length,
      hasExplicitFrozenCohort: input.frozenCohort !== undefined,
      hasExplicitSlotWindow: input.slotWindow !== undefined,
      humanMinutes: callerHumanMinutes,
    },
    resolveAuthContext: async (tx) => {
      const nestedCompanyIds = await collectNestedCompanyIds(tx.client, [
        { table: 'opc.order_ref', id: orderFilter },
      ]);
      if (frozenTaskIds.length > 0) {
        const taskCoRes = await tx.client.query<{ readonly company_id: string }>(
          `SELECT DISTINCT company_id
           FROM opc.task
           WHERE id = ANY($1::uuid[])`,
          [frozenTaskIds],
        );
        for (const row of taskCoRes.rows) {
          nestedCompanyIds.push(companyId(row.company_id));
        }
      }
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
      const revenueSummary = await loadRevenueFiveStateSummaryInTx(tx.client, tx.companyId, {
        currency,
        filterToCurrency,
        requireSingleCurrency,
        orderId: orderFilter,
        fromOccurredAtIso: fromParsed?.iso ?? null,
        toOccurredAtIso: toParsed?.iso ?? null,
      });

      const pnlByCurrency: CurrencyPnlDisclosure[] = revenueSummary.currencies.map((bucket) => ({
        currency: bucket.currency,
        currencyExponent: bucket.currencyExponent,
        estimatedProjectedMinor: bucket.estimatedMinor,
        contractedMinor: bucket.contractedMinor,
        verifiedSettledRevenueMinor: bucket.settledMinor,
        refundMinor: bucket.refundMinor,
        receivedCashInMinor: bucket.receivedMinor,
        cashOutMinor: bucket.cashOutMinor,
        availableCashMinor: bucket.availableCashMinor,
        directCommercialCostMinor: bucket.costMinor,
        unsettledReceivableMinor: bucket.receivableMinor,
        unsettledPayableMinor: bucket.payableMinor,
        netContributionMinor: bucket.netContributionMinor,
      }));

      // Read-only usage_entry confirmed micro-USD disclosure (strictly separate from commercial_fact COST!).
      const usageRes = await tx.client.query<{
        readonly total_amount: string | number | bigint;
        readonly entry_count: string;
        readonly correction_count: string;
      }>(
        `SELECT
           COALESCE(SUM(amount), 0)::bigint AS total_amount,
           COUNT(*)::text AS entry_count,
           COUNT(*) FILTER (WHERE correction_of IS NOT NULL)::text AS correction_count
         FROM opc.usage_entry
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const usageRow = usageRes.rows[0]!;
      const usageEntryCost: UsageEntryCostDisclosure = {
        currency: 'USD',
        currencyExponent: 6,
        confirmedCostMicroUsd: parseBigIntColumn(usageRow.total_amount, 'usage_entry.sum_amount'),
        entryCount: Number.parseInt(usageRow.entry_count, 10),
        correctionEntryCount: Number.parseInt(usageRow.correction_count, 10),
        separatelyDisclosedNoDoubleCount: true,
      };

      const defaultCommercialCost =
        revenueSummary.currencies.length === 1 ? revenueSummary.currencies[0]!.costMinor : 0n;
      const amountToAllocate =
        explicitCostToAllocate !== undefined
          ? explicitCostToAllocate
          : input.sharedCostMinor !== undefined
            ? explicitSharedCost
            : defaultCommercialCost;
      const costAllocation = allocateSignedMinorUnits(amountToAllocate, allocationWeights);

      const frozenCohort =
        input.frozenCohort !== undefined
          ? computeFrozenCohortSummary(input.frozenCohort)
          : await resolveFrozenTaskCohortInTx(
              tx.client,
              tx.companyId,
              input.frozenTaskCohort !== undefined
                ? {
                    expectedTaskIds: frozenTaskIds,
                    costIds: input.frozenTaskCohort.costIds,
                    unresolvedCostIds: input.frozenTaskCohort.unresolvedCostIds,
                  }
                : null,
            );

      const slotUtilization = await resolveSlotUtilizationInTx(
        tx.client,
        tx.companyId,
        tx.nowMs,
        input.slotWindow,
      );

      // Read-only human minutes disclosure from latest experiment_outcome revision per assignment + attention_item estimates.
      const expMinutesRes = await tx.client.query<{ readonly total_minutes: string | number | bigint }>(
        `SELECT COALESCE(SUM(latest.human_minutes), 0)::bigint AS total_minutes
         FROM (
           SELECT DISTINCT ON (assignment_id) human_minutes
           FROM opc.experiment_outcome
           WHERE company_id = $1
           ORDER BY assignment_id ASC, revision DESC
         ) AS latest`,
        [tx.companyId],
      );
      const attnMinutesRes = await tx.client.query<{
        readonly total_est_minutes: string | number | bigint;
      }>(
        `SELECT COALESCE(SUM(human_minutes_estimate), 0)::bigint AS total_est_minutes
         FROM opc.attention_item
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const experimentOutcomeHumanMinutes = parseSafeIntColumn(
        expMinutesRes.rows[0]?.total_minutes ?? 0,
        'experiment_outcome.human_minutes',
      );
      const attentionEstimatedHumanMinutes = parseSafeIntColumn(
        attnMinutesRes.rows[0]?.total_est_minutes ?? 0,
        'attention_item.human_minutes_estimate',
      );
      const loggedHumanMinutes = experimentOutcomeHumanMinutes + callerHumanMinutes;

      const view: PerformanceAttributionViewResult = {
        companyId: tx.companyId,
        readOnly: true,
        canMutateAuthority: false,
        revenueSummary,
        pnlByCurrency,
        usageEntryCost,
        sharedCostMinor: explicitSharedCost,
        costAllocation,
        frozenCohort,
        slotUtilization,
        humanMinutes: {
          loggedHumanMinutes,
          experimentOutcomeHumanMinutes,
          attentionEstimatedHumanMinutes,
          callerSuppliedHumanMinutes: callerHumanMinutes,
          totalHumanMinutes: loggedHumanMinutes,
        },
      };

      return {
        result: view,
        receiptResult: serializeForCommandReceipt(view) as PerformanceAttributionViewResult,
        targetType: 'performance_attribution',
        targetId: orderFilter ?? tx.companyId,
        auditSummary: `Computed read-only performance attribution (${pnlByCurrency.length} currency P&L buckets, cohort=${frozenCohort.totalExpected}, provisional=${String(frozenCohort.provisional)})`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: revivePerformanceAttributionView(execResult.result),
    };
  }
  return execResult;
}
