import { randomUUID } from 'node:crypto';
import {
  COMMITMENT_STATUSES,
  FULFILLMENT_VERDICTS,
  PRODUCT_STATUSES,
  PROJECT_STATUSES,
  SUPPORT_CASE_STATUSES,
  assertCommitmentStatusTransition,
  assertProductStatusTransition,
  assertProjectStatusTransition,
  assertSupportCaseStatusTransition,
  type CommitmentStatus,
  type FulfillmentVerdict,
  type ProductStatus,
  type ProjectStatus,
  type SupportCaseStatus,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  assertUuidString,
  parseSafeIntColumn,
  parseTimestampColumn,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  commitmentId,
  companyId,
  customerRefId,
  fulfillmentAcceptanceId,
  fulfillmentId,
  orderRefId,
  principalId,
  productId,
  projectId,
  supportCaseId,
  type CommitmentId,
  type CompanyId,
  type CustomerRefId,
  type FulfillmentAcceptanceId,
  type FulfillmentId,
  type OrderRefId,
  type PrincipalId,
  type ProductId,
  type ProjectId,
  type SupportCaseId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const CURRENCY_CODE_REGEX = /^[A-Z]{3}$/;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_COMMITMENT_TRANSFER_CHAIN_DEPTH = 4096;

const PROJECT_STATUS_SET: ReadonlySet<string> = new Set(PROJECT_STATUSES);
const PRODUCT_STATUS_SET: ReadonlySet<string> = new Set(PRODUCT_STATUSES);
const COMMITMENT_STATUS_SET: ReadonlySet<string> = new Set(COMMITMENT_STATUSES);
const FULFILLMENT_VERDICT_SET: ReadonlySet<string> = new Set(FULFILLMENT_VERDICTS);
const SUPPORT_CASE_STATUS_SET: ReadonlySet<string> = new Set(SUPPORT_CASE_STATUSES);
const ACTIVE_COMMITMENT_STATUS_SET: ReadonlySet<CommitmentStatus> = new Set([
  'OPEN',
  'PARTIAL',
  'DISPUTED',
]);

// ============================================================================
// Public Views & Command Inputs
// ============================================================================

export interface ProjectView {
  readonly projectId: ProjectId;
  readonly companyId: CompanyId;
  readonly ownerPrincipalId: PrincipalId;
  readonly name: string;
  readonly goalRef: string;
  readonly acceptanceRef: string;
  readonly state: ProjectStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ProductView {
  readonly productId: ProductId;
  readonly companyId: CompanyId;
  readonly ownerPrincipalId: PrincipalId;
  readonly name: string;
  readonly maintenanceRef: string;
  readonly state: ProductStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ProductVersionView {
  readonly companyId: CompanyId;
  readonly productId: ProductId;
  readonly version: number;
  readonly artifactVersionId: string | null;
  readonly releaseDecisionRef: string;
  readonly verificationRef: string;
  readonly recordedAtIso: string;
}

export interface ProductListEntryView extends ProductView {
  readonly versions: readonly ProductVersionView[];
  readonly latestVersion: ProductVersionView | null;
}

export interface CustomerRefView {
  readonly customerId: CustomerRefId;
  readonly companyId: CompanyId;
  readonly provider: string;
  readonly providerAccount: string;
  readonly externalKey: string;
  readonly displayName: string;
  readonly rightsRef: string;
  readonly createdAtIso: string;
}

export interface RegisterCustomerRefResult extends CustomerRefView {
  readonly duplicate: boolean;
}

export interface OrderRefView {
  readonly orderId: OrderRefId;
  readonly companyId: CompanyId;
  readonly customerId: CustomerRefId;
  readonly provider: string;
  readonly providerAccount: string;
  readonly externalKey: string;
  readonly currency: string;
  readonly currencyExponent: number;
  readonly createdAtIso: string;
}

export interface ObserveOrderRefResult extends OrderRefView {
  readonly duplicate: boolean;
}

export interface CustomerCommitmentView {
  readonly commitmentId: CommitmentId;
  readonly companyId: CompanyId;
  readonly customerId: CustomerRefId;
  readonly orderId: OrderRefId;
  readonly productId: ProductId;
  readonly productVersion: number;
  readonly ownerPrincipalId: PrincipalId;
  readonly scopeRef: string;
  readonly requiredScopeParts: readonly string[];
  readonly acceptanceRef: string;
  readonly authorizationRef: string;
  readonly deadlineIso: string | null;
  readonly state: CommitmentStatus;
  readonly successorCommitmentId: CommitmentId | null;
  readonly transferEvidenceRef: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface FulfillmentView {
  readonly fulfillmentId: FulfillmentId;
  readonly companyId: CompanyId;
  readonly commitmentId: CommitmentId;
  readonly producerPrincipalId: PrincipalId;
  readonly artifactVersionId: string | null;
  readonly evidenceRef: string;
  readonly scopePartRef: string;
  readonly recordedAtIso: string;
}

export interface FulfillmentAcceptanceView {
  readonly acceptanceId: FulfillmentAcceptanceId;
  readonly companyId: CompanyId;
  readonly commitmentId: CommitmentId;
  readonly fulfillmentId: FulfillmentId;
  readonly producerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
  readonly verdict: FulfillmentVerdict;
  readonly evidenceRef: string;
  readonly recordedAtIso: string;
}

export interface CustomerCommitmentListEntryView extends CustomerCommitmentView {
  readonly fulfillments: readonly FulfillmentView[];
  readonly acceptances: readonly FulfillmentAcceptanceView[];
}

export interface SupportCaseView {
  readonly caseId: SupportCaseId;
  readonly companyId: CompanyId;
  readonly customerId: CustomerRefId;
  readonly commitmentId: CommitmentId;
  readonly ownerPrincipalId: PrincipalId;
  readonly summary: string;
  readonly state: SupportCaseStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CreateProjectInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly projectId?: ProjectId | undefined;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly name: string;
  readonly goalRef: string;
  readonly acceptanceRef: string;
}

export interface TransitionProjectInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly projectId: ProjectId;
  readonly targetState: ProjectStatus;
  readonly expectedVersion: number;
  readonly reason?: string | undefined;
}

export interface CreateProductInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly productId?: ProductId | undefined;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly name: string;
  readonly maintenanceRef: string;
}

export interface PublishProductVersionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly productId: ProductId;
  readonly artifactVersionId?: string | null | undefined;
  readonly releaseDecisionRef: string;
  readonly verificationRef: string;
}

export interface TransitionProductInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly productId: ProductId;
  readonly targetState: ProductStatus;
  readonly expectedVersion: number;
  readonly reason?: string | undefined;
}

export interface RegisterCustomerRefInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly customerId?: CustomerRefId | undefined;
  readonly provider: string;
  readonly providerAccount: string;
  readonly externalKey: string;
  readonly displayName: string;
  readonly rightsRef: string;
}

export interface ObserveOrderRefInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orderId?: OrderRefId | undefined;
  readonly customerId: CustomerRefId;
  readonly provider: string;
  readonly providerAccount: string;
  readonly externalKey: string;
  readonly currency: string;
  readonly currencyExponent?: number | undefined;
}

export interface AuthorizeCustomerCommitmentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly commitmentId?: CommitmentId | undefined;
  readonly customerId: CustomerRefId;
  readonly orderId: OrderRefId;
  readonly productId: ProductId;
  readonly productVersion: number;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly scopeRef: string;
  readonly requiredScopeParts?: readonly string[] | undefined;
  readonly acceptanceRef: string;
  readonly authorizationRef: string;
  readonly deadlineIso?: string | null | undefined;
}

export interface TransitionCustomerCommitmentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly commitmentId: CommitmentId;
  readonly targetState: CommitmentStatus;
  readonly expectedVersion: number;
  readonly successorCommitmentId?: CommitmentId | null | undefined;
  readonly transferEvidenceRef?: string | null | undefined;
  readonly reason?: string | undefined;
}

export interface RecordFulfillmentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly fulfillmentId?: FulfillmentId | undefined;
  readonly commitmentId: CommitmentId;
  readonly artifactVersionId?: string | null | undefined;
  readonly evidenceRef: string;
  readonly scopePartRef: string;
}

export interface AcceptFulfillmentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly acceptanceId?: FulfillmentAcceptanceId | undefined;
  readonly commitmentId?: CommitmentId | undefined;
  readonly fulfillmentId: FulfillmentId;
  readonly verdict: FulfillmentVerdict;
  readonly evidenceRef: string;
}

export interface OpenSupportCaseInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly caseId?: SupportCaseId | undefined;
  readonly customerId: CustomerRefId;
  readonly commitmentId: CommitmentId;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly summary: string;
}

export interface TransitionSupportCaseInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly caseId: SupportCaseId;
  readonly targetState: SupportCaseStatus;
  readonly expectedVersion: number;
  readonly reason?: string | undefined;
}

export interface ListProjectsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly state?: ProjectStatus | undefined;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly limit?: number | undefined;
}

export interface ListProductsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly state?: ProductStatus | undefined;
  readonly ownerPrincipalId?: PrincipalId | undefined;
  readonly limit?: number | undefined;
}

export interface ListCustomerCommitmentsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly customerId?: CustomerRefId | undefined;
  readonly productId?: ProductId | undefined;
  readonly orderId?: OrderRefId | undefined;
  readonly state?: CommitmentStatus | undefined;
  readonly limit?: number | undefined;
}

export interface ListSupportCasesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly customerId?: CustomerRefId | undefined;
  readonly commitmentId?: CommitmentId | undefined;
  readonly state?: SupportCaseStatus | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw Database Rows & Mapping Helpers
// ============================================================================

interface RawProjectRow {
  readonly company_id: string;
  readonly id: string;
  readonly owner_principal_id: string;
  readonly name: string;
  readonly goal_ref: string;
  readonly acceptance_ref: string;
  readonly state: ProjectStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawProductRow {
  readonly company_id: string;
  readonly id: string;
  readonly owner_principal_id: string;
  readonly name: string;
  readonly maintenance_ref: string;
  readonly state: ProductStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawProductVersionRow {
  readonly company_id: string;
  readonly product_id: string;
  readonly version: string | number;
  readonly artifact_version_id: string | null;
  readonly release_decision_ref: string;
  readonly verification_ref: string;
  readonly recorded_at: Date | string;
}

interface RawCustomerRefRow {
  readonly company_id: string;
  readonly id: string;
  readonly provider: string;
  readonly provider_account: string;
  readonly external_key: string;
  readonly display_name: string;
  readonly rights_ref: string;
  readonly created_at: Date | string;
}

interface RawOrderRefRow {
  readonly company_id: string;
  readonly id: string;
  readonly customer_id: string;
  readonly provider: string;
  readonly provider_account: string;
  readonly external_key: string;
  readonly currency: string;
  readonly currency_exponent: string | number;
  readonly created_at: Date | string;
}

interface RawCustomerCommitmentRow {
  readonly company_id: string;
  readonly id: string;
  readonly customer_id: string;
  readonly order_id: string;
  readonly product_id: string;
  readonly product_version: string | number;
  readonly owner_principal_id: string;
  readonly scope_ref: string;
  readonly required_scope_parts_json: unknown;
  readonly acceptance_ref: string;
  readonly authorization_ref: string;
  readonly deadline: Date | string | null;
  readonly state: CommitmentStatus;
  readonly successor_commitment_id: string | null;
  readonly transfer_evidence_ref: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawFulfillmentRow {
  readonly company_id: string;
  readonly id: string;
  readonly commitment_id: string;
  readonly producer_principal_id: string;
  readonly artifact_version_id: string | null;
  readonly evidence_ref: string;
  readonly scope_part_ref: string;
  readonly recorded_at: Date | string;
}

interface RawFulfillmentAcceptanceRow {
  readonly company_id: string;
  readonly id: string;
  readonly commitment_id: string;
  readonly fulfillment_id: string;
  readonly producer_principal_id: string;
  readonly reviewer_principal_id: string;
  readonly verdict: FulfillmentVerdict;
  readonly evidence_ref: string;
  readonly recorded_at: Date | string;
}

interface RawSupportCaseRow {
  readonly company_id: string;
  readonly id: string;
  readonly customer_id: string;
  readonly commitment_id: string;
  readonly owner_principal_id: string;
  readonly summary: string;
  readonly state: SupportCaseStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function mapProjectRow(row: RawProjectRow): ProjectView {
  return {
    projectId: projectId(row.id),
    companyId: companyId(row.company_id),
    ownerPrincipalId: principalId(row.owner_principal_id),
    name: row.name,
    goalRef: row.goal_ref,
    acceptanceRef: row.acceptance_ref,
    state: row.state,
    version: parseSafeIntColumn(row.version, 'project.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'project.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'project.updated_at').iso,
  };
}

function mapProductRow(row: RawProductRow): ProductView {
  return {
    productId: productId(row.id),
    companyId: companyId(row.company_id),
    ownerPrincipalId: principalId(row.owner_principal_id),
    name: row.name,
    maintenanceRef: row.maintenance_ref,
    state: row.state,
    version: parseSafeIntColumn(row.version, 'product.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'product.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'product.updated_at').iso,
  };
}

function mapProductVersionRow(row: RawProductVersionRow): ProductVersionView {
  return {
    companyId: companyId(row.company_id),
    productId: productId(row.product_id),
    version: parseSafeIntColumn(row.version, 'product_version.version'),
    artifactVersionId: row.artifact_version_id,
    releaseDecisionRef: row.release_decision_ref,
    verificationRef: row.verification_ref,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'product_version.recorded_at').iso,
  };
}

function mapCustomerRefRow(row: RawCustomerRefRow): CustomerRefView {
  return {
    customerId: customerRefId(row.id),
    companyId: companyId(row.company_id),
    provider: row.provider,
    providerAccount: row.provider_account,
    externalKey: row.external_key,
    displayName: row.display_name,
    rightsRef: row.rights_ref,
    createdAtIso: parseTimestampColumn(row.created_at, 'customer_ref.created_at').iso,
  };
}

function mapOrderRefRow(row: RawOrderRefRow): OrderRefView {
  return {
    orderId: orderRefId(row.id),
    companyId: companyId(row.company_id),
    customerId: customerRefId(row.customer_id),
    provider: row.provider,
    providerAccount: row.provider_account,
    externalKey: row.external_key,
    currency: row.currency,
    currencyExponent: parseSafeIntColumn(row.currency_exponent, 'order_ref.currency_exponent'),
    createdAtIso: parseTimestampColumn(row.created_at, 'order_ref.created_at').iso,
  };
}

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function mapCustomerCommitmentRow(row: RawCustomerCommitmentRow): CustomerCommitmentView {
  return {
    commitmentId: commitmentId(row.id),
    companyId: companyId(row.company_id),
    customerId: customerRefId(row.customer_id),
    orderId: orderRefId(row.order_id),
    productId: productId(row.product_id),
    productVersion: parseSafeIntColumn(row.product_version, 'customer_commitment.product_version'),
    ownerPrincipalId: principalId(row.owner_principal_id),
    scopeRef: row.scope_ref,
    requiredScopeParts: parseJsonStringArray(row.required_scope_parts_json),
    acceptanceRef: row.acceptance_ref,
    authorizationRef: row.authorization_ref,
    deadlineIso:
      row.deadline !== null
        ? parseTimestampColumn(row.deadline, 'customer_commitment.deadline').iso
        : null,
    state: row.state,
    successorCommitmentId:
      row.successor_commitment_id !== null ? commitmentId(row.successor_commitment_id) : null,
    transferEvidenceRef: row.transfer_evidence_ref,
    version: parseSafeIntColumn(row.version, 'customer_commitment.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'customer_commitment.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'customer_commitment.updated_at').iso,
  };
}

function mapFulfillmentRow(row: RawFulfillmentRow): FulfillmentView {
  return {
    fulfillmentId: fulfillmentId(row.id),
    companyId: companyId(row.company_id),
    commitmentId: commitmentId(row.commitment_id),
    producerPrincipalId: principalId(row.producer_principal_id),
    artifactVersionId: row.artifact_version_id,
    evidenceRef: row.evidence_ref,
    scopePartRef: row.scope_part_ref,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'fulfillment.recorded_at').iso,
  };
}

function mapFulfillmentAcceptanceRow(row: RawFulfillmentAcceptanceRow): FulfillmentAcceptanceView {
  return {
    acceptanceId: fulfillmentAcceptanceId(row.id),
    companyId: companyId(row.company_id),
    commitmentId: commitmentId(row.commitment_id),
    fulfillmentId: fulfillmentId(row.fulfillment_id),
    producerPrincipalId: principalId(row.producer_principal_id),
    reviewerPrincipalId: principalId(row.reviewer_principal_id),
    verdict: row.verdict,
    evidenceRef: row.evidence_ref,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'fulfillment_acceptance.recorded_at').iso,
  };
}

function mapSupportCaseRow(row: RawSupportCaseRow): SupportCaseView {
  return {
    caseId: supportCaseId(row.id),
    companyId: companyId(row.company_id),
    customerId: customerRefId(row.customer_id),
    commitmentId: commitmentId(row.commitment_id),
    ownerPrincipalId: principalId(row.owner_principal_id),
    summary: row.summary,
    state: row.state,
    version: parseSafeIntColumn(row.version, 'support_case.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'support_case.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'support_case.updated_at').iso,
  };
}

// ============================================================================
// Validation, Audit & Tenant/Lock Helpers
// ============================================================================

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

function parseOptionalDeadlineIso(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'deadlineIso must be an ISO-8601 timestamp string');
  }
  const trimmed = value.trim();
  const match = STRICT_ISO_WITH_TZ_PATTERN.exec(trimmed);
  if (match === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'deadlineIso must be a valid ISO-8601 timestamp with timezone',
      { deadlineIso: value },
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
    throw new OpcError('VALIDATION_ERROR', 'deadlineIso is not a valid calendar timestamp', {
      deadlineIso: value,
    });
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new OpcError('VALIDATION_ERROR', 'deadlineIso is not a valid calendar timestamp', {
      deadlineIso: value,
    });
  }
  return new Date(ms).toISOString();
}

function parseCurrencyCode(value: string): string {
  if (typeof value !== 'string' || !CURRENCY_CODE_REGEX.test(value)) {
    throw new OpcError('VALIDATION_ERROR', 'currency must be a 3-letter uppercase ISO currency code', {
      currency: value,
    });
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

function parseRequiredScopeParts(
  scopeRef: string,
  rawParts: readonly string[] | undefined,
): readonly string[] {
  if (rawParts === undefined) {
    return [scopeRef];
  }
  if (!Array.isArray(rawParts)) {
    throw new OpcError('VALIDATION_ERROR', 'requiredScopeParts must be an array of strings');
  }
  if (rawParts.length === 0) {
    return [scopeRef];
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const entry = rawParts[i];
    if (typeof entry !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `requiredScopeParts[${i}] must be a non-empty string`,
        { index: i },
      );
    }
    const clean = assertNonEmptyText(entry, `requiredScopeParts[${i}]`);
    if (seen.has(clean)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Duplicate scope part "${clean}" in requiredScopeParts`,
        { scopePart: clean },
      );
    }
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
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

type CommercialTenantTable =
  | 'opc.principal'
  | 'opc.artifact_version'
  | 'opc.project'
  | 'opc.product'
  | 'opc.customer_ref'
  | 'opc.order_ref'
  | 'opc.customer_commitment'
  | 'opc.fulfillment'
  | 'opc.fulfillment_acceptance'
  | 'opc.support_case';

interface TenantRefCheck {
  readonly table: CommercialTenantTable;
  readonly id: string | null | undefined;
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
    if (row !== undefined) {
      nestedCompanyIds.push(companyId(row.company_id));
    }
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

async function verifyActivePrincipalInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalId: PrincipalId,
  label = 'Owner principal',
): Promise<void> {
  const res = await client.query<{ readonly id: string; readonly active: boolean }>(
    `SELECT id, active
     FROM opc.principal
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, targetPrincipalId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${label} not found or access denied`);
  }
  if (!row.active) {
    throw new OpcError('VALIDATION_ERROR', `${label} must be active`, {
      principalId: targetPrincipalId,
    });
  }
}

async function assertIdUnusedInTx(
  client: PoolClient,
  table:
    | 'opc.project'
    | 'opc.product'
    | 'opc.customer_ref'
    | 'opc.order_ref'
    | 'opc.customer_commitment'
    | 'opc.fulfillment'
    | 'opc.fulfillment_acceptance'
    | 'opc.support_case',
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

async function verifyArtifactVersionExistsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  artifactVersionId: string,
): Promise<void> {
  const res = await client.query<{ readonly id: string }>(
    `SELECT id
     FROM opc.artifact_version
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, artifactVersionId],
  );
  if (res.rows.length === 0) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'Artifact version not found or access denied',
      { artifactVersionId },
    );
  }
}

function assertExpectedVersionMatch(
  entity: string,
  id: string,
  expectedVersion: number,
  actualVersion: number,
): void {
  if (actualVersion !== expectedVersion) {
    throw new OpcError(
      'CONFLICT_CAS',
      `${entity} ${id} version conflict: expected ${expectedVersion}, actual ${actualVersion}`,
      { id, expectedVersion, actualVersion },
    );
  }
}

async function summarizeCommitmentFulfillmentsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetCommitmentId: CommitmentId,
): Promise<{
  readonly disputedCount: number;
  readonly acceptedFulfillmentCount: number;
  readonly acceptedScopeParts: ReadonlySet<string>;
}> {
  const fulRes = await client.query<RawFulfillmentRow>(
    `SELECT company_id, id, commitment_id, producer_principal_id, artifact_version_id,
            evidence_ref, scope_part_ref, recorded_at
     FROM opc.fulfillment
     WHERE company_id = $1 AND commitment_id = $2
     ORDER BY recorded_at ASC, id ASC`,
    [targetCompanyId, targetCommitmentId],
  );

  const accRes = await client.query<RawFulfillmentAcceptanceRow>(
    `SELECT company_id, id, commitment_id, fulfillment_id, producer_principal_id,
            reviewer_principal_id, verdict, evidence_ref, recorded_at
     FROM opc.fulfillment_acceptance
     WHERE company_id = $1 AND commitment_id = $2
     ORDER BY recorded_at ASC, id ASC`,
    [targetCompanyId, targetCommitmentId],
  );

  const latestVerdictByFulfillment = new Map<string, FulfillmentVerdict>();
  for (const acc of accRes.rows) {
    latestVerdictByFulfillment.set(acc.fulfillment_id, acc.verdict);
  }

  let disputedCount = 0;
  let acceptedFulfillmentCount = 0;
  const acceptedScopeParts = new Set<string>();

  for (const ful of fulRes.rows) {
    const latestVerdict = latestVerdictByFulfillment.get(ful.id);
    if (latestVerdict === 'DISPUTED') {
      disputedCount += 1;
    } else if (latestVerdict === 'ACCEPTED') {
      acceptedFulfillmentCount += 1;
      acceptedScopeParts.add(ful.scope_part_ref);
    }
  }

  return {
    disputedCount,
    acceptedFulfillmentCount,
    acceptedScopeParts,
  };
}

// ============================================================================
// Commercial Operations Commands
// ============================================================================

/**
 * Creates a commercial project (`RouteOrgRequest`, initial state `'PROPOSED'`).
 * Projects track internal delivery work and NEVER couple closure to product retirement.
 */
export async function createProject(
  bus: CommandBus,
  input: CreateProjectInput,
): Promise<CommandExecutionResult<ProjectView>> {
  const requestedProjectId = input.projectId !== undefined ? projectId(input.projectId) : null;
  const ownerPrincipal =
    input.ownerPrincipalId !== undefined
      ? principalId(input.ownerPrincipalId)
      : principalId(input.actorPrincipalId);
  const name = assertNonEmptyText(input.name, 'name');
  const goalRef = assertNonEmptyText(input.goalRef, 'goalRef');
  const acceptanceRef = assertNonEmptyText(input.acceptanceRef, 'acceptanceRef');

  return await bus.execute<ProjectView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'create_project',
      projectId: requestedProjectId,
      ownerPrincipalId: ownerPrincipal,
      name,
      goalRef,
      acceptanceRef,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: ownerPrincipal },
        { table: 'opc.project', id: requestedProjectId },
      ]),
    handler: async (tx) => {
      await verifyActivePrincipalInTx(tx.client, tx.companyId, ownerPrincipal);
      const assignedId = requestedProjectId ?? projectId(randomUUID());
      if (requestedProjectId !== null) {
        await assertIdUnusedInTx(tx.client, 'opc.project', assignedId, 'Project');
      }

      const res = await tx.client.query<RawProjectRow>(
        `INSERT INTO opc.project (
           company_id, id, owner_principal_id, name, goal_ref, acceptance_ref,
           state, version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'PROPOSED', 1, $7::timestamptz, $7::timestamptz)
         RETURNING company_id, id, owner_principal_id, name, goal_ref, acceptance_ref,
                   state, version, created_at, updated_at`,
        [tx.companyId, assignedId, ownerPrincipal, name, goalRef, acceptanceRef, tx.nowIso],
      );
      const view = mapProjectRow(res.rows[0]!);

      return {
        result: view,
        targetType: 'project',
        targetId: view.projectId,
        auditSummary: `Created project ${view.name} (${view.projectId})`,
        events: [
          {
            eventType: 'project.created',
            aggregateType: 'project',
            aggregateId: view.projectId,
            correlationKey: view.projectId,
            payload: {
              projectId: view.projectId,
              ownerPrincipalId: view.ownerPrincipalId,
              name: view.name,
              state: view.state,
            },
          },
        ],
      };
    },
  });
}

/**
 * Transitions a project's lifecycle status with CAS `expectedVersion` (`RouteOrgRequest`).
 * Closing or cancelling a project NEVER alters any `opc.product`.
 */
export async function transitionProject(
  bus: CommandBus,
  input: TransitionProjectInput,
): Promise<CommandExecutionResult<ProjectView>> {
  const targetProjectId = projectId(input.projectId);
  const targetState = assertValidEnum<ProjectStatus>(
    input.targetState,
    PROJECT_STATUS_SET,
    'targetState',
  );
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason =
    input.reason !== undefined
      ? assertNonEmptyText(input.reason, 'reason')
      : `Transition to ${targetState}`;

  return await bus.execute<ProjectView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'transition_project',
      projectId: targetProjectId,
      targetState,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.project', id: targetProjectId },
      ]),
    handler: async (tx) => {
      const lockRes = await tx.client.query<RawProjectRow>(
        `SELECT company_id, id, owner_principal_id, name, goal_ref, acceptance_ref,
                state, version, created_at, updated_at
         FROM opc.project
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetProjectId],
      );
      const currentRow = lockRes.rows[0];
      if (currentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Project not found or access denied');
      }

      const currentVersion = parseSafeIntColumn(currentRow.version, 'project.version');
      assertExpectedVersionMatch('Project', targetProjectId, expectedVersion, currentVersion);
      assertProjectStatusTransition(currentRow.state, targetState);

      const updateRes = await tx.client.query<RawProjectRow>(
        `UPDATE opc.project
         SET state = $3,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE company_id = $1 AND id = $2 AND version = $5
         RETURNING company_id, id, owner_principal_id, name, goal_ref, acceptance_ref,
                   state, version, created_at, updated_at`,
        [tx.companyId, targetProjectId, targetState, tx.nowIso, expectedVersion],
      );
      const updatedRow = updateRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Project CAS update failed');
      }
      const view = mapProjectRow(updatedRow);

      return {
        result: view,
        targetType: 'project',
        targetId: view.projectId,
        auditSummary: `Transitioned project ${view.projectId} ${currentRow.state} -> ${targetState}`,
        events: [
          {
            eventType: 'project.transitioned',
            aggregateType: 'project',
            aggregateId: view.projectId,
            correlationKey: view.projectId,
            payload: {
              projectId: view.projectId,
              fromState: currentRow.state,
              toState: view.state,
              version: view.version,
              reason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Creates a commercial product identity (`PublishCapability` — `human | service` only, initial state `'DEVELOPMENT'`).
 */
export async function createProduct(
  bus: CommandBus,
  input: CreateProductInput,
): Promise<CommandExecutionResult<ProductView>> {
  const requestedProductId = input.productId !== undefined ? productId(input.productId) : null;
  const ownerPrincipal =
    input.ownerPrincipalId !== undefined
      ? principalId(input.ownerPrincipalId)
      : principalId(input.actorPrincipalId);
  const name = assertNonEmptyText(input.name, 'name');
  const maintenanceRef = assertNonEmptyText(input.maintenanceRef, 'maintenanceRef');

  return await bus.execute<ProductView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'create_product',
      productId: requestedProductId,
      ownerPrincipalId: ownerPrincipal,
      name,
      maintenanceRef,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: ownerPrincipal },
        { table: 'opc.product', id: requestedProductId },
      ]),
    handler: async (tx) => {
      await verifyActivePrincipalInTx(tx.client, tx.companyId, ownerPrincipal);
      const assignedId = requestedProductId ?? productId(randomUUID());
      if (requestedProductId !== null) {
        await assertIdUnusedInTx(tx.client, 'opc.product', assignedId, 'Product');
      }

      const res = await tx.client.query<RawProductRow>(
        `INSERT INTO opc.product (
           company_id, id, owner_principal_id, name, maintenance_ref,
           state, version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, 'DEVELOPMENT', 1, $6::timestamptz, $6::timestamptz)
         RETURNING company_id, id, owner_principal_id, name, maintenance_ref,
                   state, version, created_at, updated_at`,
        [tx.companyId, assignedId, ownerPrincipal, name, maintenanceRef, tx.nowIso],
      );
      const view = mapProductRow(res.rows[0]!);

      return {
        result: view,
        targetType: 'product',
        targetId: view.productId,
        auditSummary: `Created product ${view.name} (${view.productId})`,
        events: [
          {
            eventType: 'product.created',
            aggregateType: 'product',
            aggregateId: view.productId,
            correlationKey: view.productId,
            payload: {
              productId: view.productId,
              ownerPrincipalId: view.ownerPrincipalId,
              name: view.name,
              state: view.state,
            },
          },
        ],
      };
    },
  });
}

/**
 * Publishes an immutable `opc.product_version` with monotonic version numbering (`PublishCapability` — `human | service` only).
 * Rejects publishing when the product is `RETIRING` or `RETIRED`.
 */
export async function publishProductVersion(
  bus: CommandBus,
  input: PublishProductVersionInput,
): Promise<CommandExecutionResult<ProductVersionView>> {
  const targetProductId = productId(input.productId);
  const artifactVersionId =
    input.artifactVersionId !== undefined && input.artifactVersionId !== null
      ? assertUuidString(input.artifactVersionId, 'artifactVersionId')
      : null;
  const releaseDecisionRef = assertNonEmptyText(input.releaseDecisionRef, 'releaseDecisionRef');
  const verificationRef = assertNonEmptyText(input.verificationRef, 'verificationRef');

  return await bus.execute<ProductVersionView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'publish_product_version',
      productId: targetProductId,
      artifactVersionId,
      releaseDecisionRef,
      verificationRef,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.product', id: targetProductId },
        { table: 'opc.artifact_version', id: artifactVersionId },
      ]),
    handler: async (tx) => {
      const prodRes = await tx.client.query<RawProductRow>(
        `SELECT company_id, id, owner_principal_id, name, maintenance_ref,
                state, version, created_at, updated_at
         FROM opc.product
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetProductId],
      );
      const productRow = prodRes.rows[0];
      if (productRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Product not found or access denied');
      }
      if (productRow.state === 'RETIRING' || productRow.state === 'RETIRED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot publish version while product is in ${productRow.state} state`,
          { productId: targetProductId, state: productRow.state },
        );
      }

      if (artifactVersionId !== null) {
        await verifyArtifactVersionExistsInTx(tx.client, tx.companyId, artifactVersionId);
      }

      const maxVerRes = await tx.client.query<{ readonly next_version: string | number }>(
        `SELECT COALESCE(MAX(version), 0) + 1 AS next_version
         FROM opc.product_version
         WHERE company_id = $1 AND product_id = $2`,
        [tx.companyId, targetProductId],
      );
      const nextVersion = parseSafeIntColumn(
        maxVerRes.rows[0]?.next_version ?? 1,
        'product_version.next_version',
      );

      const insertRes = await tx.client.query<RawProductVersionRow>(
        `INSERT INTO opc.product_version (
           company_id, product_id, version, artifact_version_id,
           release_decision_ref, verification_ref, recorded_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)
         RETURNING company_id, product_id, version, artifact_version_id,
                   release_decision_ref, verification_ref, recorded_at`,
        [
          tx.companyId,
          targetProductId,
          nextVersion,
          artifactVersionId,
          releaseDecisionRef,
          verificationRef,
          tx.nowIso,
        ],
      );
      const view = mapProductVersionRow(insertRes.rows[0]!);

      return {
        result: view,
        targetType: 'product_version',
        targetId: `${view.productId}:v${view.version}`,
        auditSummary: `Published product ${view.productId} v${view.version}`,
        events: [
          {
            eventType: 'product.version_published',
            aggregateType: 'product',
            aggregateId: view.productId,
            correlationKey: view.productId,
            payload: {
              productId: view.productId,
              version: view.version,
              artifactVersionId: view.artifactVersionId,
              releaseDecisionRef: view.releaseDecisionRef,
              verificationRef: view.verificationRef,
            },
          },
        ],
      };
    },
  });
}

/**
 * Transitions a product's lifecycle status with CAS `expectedVersion` (`PublishCapability` — `human | service` only).
 * Enforces:
 * - `DEVELOPMENT -> OPERATING` requires >= 1 published `opc.product_version`.
 * - `RETIRING -> RETIRED` requires ZERO open/partial/disputed commitments AND ZERO unclosed support cases
 *   (`state <> 'CLOSED'`), otherwise records durable `DENY` audit and throws `CONFLICT_CAS`.
 */
export async function transitionProduct(
  bus: CommandBus,
  input: TransitionProductInput,
): Promise<CommandExecutionResult<ProductView>> {
  const targetProductId = productId(input.productId);
  const targetState = assertValidEnum<ProductStatus>(
    input.targetState,
    PRODUCT_STATUS_SET,
    'targetState',
  );
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason =
    input.reason !== undefined
      ? assertNonEmptyText(input.reason, 'reason')
      : `Transition to ${targetState}`;

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ProductView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'transition_product',
          productId: targetProductId,
          targetState,
          expectedVersion,
          reason,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.product', id: targetProductId },
          ]),
        handler: async (tx) => {
          const prodRes = await tx.client.query<RawProductRow>(
            `SELECT company_id, id, owner_principal_id, name, maintenance_ref,
                    state, version, created_at, updated_at
             FROM opc.product
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetProductId],
          );
          const currentRow = prodRes.rows[0];
          if (currentRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Product not found or access denied');
          }

          const currentVersion = parseSafeIntColumn(currentRow.version, 'product.version');
          assertExpectedVersionMatch('Product', targetProductId, expectedVersion, currentVersion);
          assertProductStatusTransition(currentRow.state, targetState);

          if (currentRow.state === 'DEVELOPMENT' && targetState === 'OPERATING') {
            const verRes = await tx.client.query<{ readonly present: number }>(
              `SELECT 1 AS present
               FROM opc.product_version
               WHERE company_id = $1 AND product_id = $2
               LIMIT 1`,
              [tx.companyId, targetProductId],
            );
            if (verRes.rows.length === 0) {
              throw new OpcError(
                'VALIDATION_ERROR',
                'Product cannot transition to OPERATING without at least one published product version',
                { productId: targetProductId },
              );
            }
          }

          if (currentRow.state === 'RETIRING' && targetState === 'RETIRED') {
            const commRes = await tx.client.query<{
              readonly id: string;
              readonly state: CommitmentStatus;
            }>(
              `SELECT id, state
               FROM opc.customer_commitment
               WHERE company_id = $1 AND product_id = $2
               ORDER BY id ASC
               FOR UPDATE`,
              [tx.companyId, targetProductId],
            );
            const allProductCommitmentIds = commRes.rows.map((r) => r.id);
            const openCommitments = commRes.rows.filter((r) =>
              ACTIVE_COMMITMENT_STATUS_SET.has(r.state),
            ).length;

            let openSupportCases = 0;
            if (allProductCommitmentIds.length > 0) {
              const supportRes = await tx.client.query<{ readonly id: string }>(
                `SELECT id
                 FROM opc.support_case
                 WHERE company_id = $1
                   AND commitment_id = ANY($2::uuid[])
                   AND state <> 'CLOSED'
                 ORDER BY id ASC
                 FOR UPDATE`,
                [tx.companyId, allProductCommitmentIds],
              );
              openSupportCases = supportRes.rows.length;
            }

            if (openCommitments > 0 || openSupportCases > 0) {
              const denyReason =
                'Product cannot retire with open commitments or unclosed support cases';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'product',
                targetId: targetProductId,
                reason: denyReason,
                metadata: {
                  action: 'transition_product',
                  productId: targetProductId,
                  fromState: currentRow.state,
                  targetState,
                  openCommitments,
                  openSupportCases,
                },
              });
              throw new OpcError('CONFLICT_CAS', denyReason, {
                openCommitments,
                openSupportCases,
              });
            }
          }

          const updateRes = await tx.client.query<RawProductRow>(
            `UPDATE opc.product
             SET state = $3,
                 version = version + 1,
                 updated_at = $4::timestamptz
             WHERE company_id = $1 AND id = $2 AND version = $5
             RETURNING company_id, id, owner_principal_id, name, maintenance_ref,
                       state, version, created_at, updated_at`,
            [tx.companyId, targetProductId, targetState, tx.nowIso, expectedVersion],
          );
          const updatedRow = updateRes.rows[0];
          if (updatedRow === undefined) {
            throw new OpcError('CONFLICT_CAS', 'Product CAS update failed');
          }
          const view = mapProductRow(updatedRow);

          return {
            result: view,
            targetType: 'product',
            targetId: view.productId,
            auditSummary: `Transitioned product ${view.productId} ${currentRow.state} -> ${targetState}`,
            events: [
              {
                eventType: 'product.transitioned',
                aggregateType: 'product',
                aggregateId: view.productId,
                correlationKey: view.productId,
                payload: {
                  productId: view.productId,
                  fromState: currentRow.state,
                  toState: view.state,
                  version: view.version,
                  reason,
                },
              },
            ],
          };
        },
      }),
    bus,
  );
}

/**
 * Registers an external customer reference idempotently on `(provider, providerAccount, externalKey)`
 * (`PublishCapability` — `human | service` only).
 */
export async function registerCustomerRef(
  bus: CommandBus,
  input: RegisterCustomerRefInput,
): Promise<CommandExecutionResult<RegisterCustomerRefResult>> {
  const requestedCustomerId =
    input.customerId !== undefined ? customerRefId(input.customerId) : null;
  const provider = assertNonEmptyText(input.provider, 'provider');
  const providerAccount = assertNonEmptyText(input.providerAccount, 'providerAccount');
  const externalKey = assertNonEmptyText(input.externalKey, 'externalKey');
  const displayName = assertNonEmptyText(input.displayName, 'displayName');
  const rightsRef = assertNonEmptyText(input.rightsRef, 'rightsRef');

  return await bus.execute<RegisterCustomerRefResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_customer_ref',
      customerId: requestedCustomerId,
      provider,
      providerAccount,
      externalKey,
      displayName,
      rightsRef,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_ref', id: requestedCustomerId },
      ]),
    handler: async (tx) => {
      const existingRes = await tx.client.query<RawCustomerRefRow>(
        `SELECT company_id, id, provider, provider_account, external_key,
                display_name, rights_ref, created_at
         FROM opc.customer_ref
         WHERE company_id = $1
           AND provider = $2
           AND provider_account = $3
           AND external_key = $4
         FOR UPDATE`,
        [tx.companyId, provider, providerAccount, externalKey],
      );
      const existing = existingRes.rows[0];
      if (existing !== undefined) {
        const matchesId = requestedCustomerId === null || existing.id === requestedCustomerId;
        if (
          matchesId &&
          existing.display_name === displayName &&
          existing.rights_ref === rightsRef
        ) {
          const view = mapCustomerRefRow(existing);
          return {
            result: { ...view, duplicate: true },
            targetType: 'customer_ref',
            targetId: view.customerId,
            auditSummary: `Idempotently matched customer_ref ${view.customerId}`,
          };
        }
        throw new OpcError(
          'IDEMPOTENCY_CONFLICT',
          'Customer external key already registered with differing attributes',
          { provider, providerAccount, externalKey, existingCustomerId: existing.id },
        );
      }

      const assignedId = requestedCustomerId ?? customerRefId(randomUUID());
      if (requestedCustomerId !== null) {
        await assertIdUnusedInTx(tx.client, 'opc.customer_ref', assignedId, 'CustomerRef');
      }

      const insertRes = await tx.client.query<RawCustomerRefRow>(
        `INSERT INTO opc.customer_ref (
           company_id, id, provider, provider_account, external_key,
           display_name, rights_ref, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
         RETURNING company_id, id, provider, provider_account, external_key,
                   display_name, rights_ref, created_at`,
        [
          tx.companyId,
          assignedId,
          provider,
          providerAccount,
          externalKey,
          displayName,
          rightsRef,
          tx.nowIso,
        ],
      );
      const view = mapCustomerRefRow(insertRes.rows[0]!);

      return {
        result: { ...view, duplicate: false },
        targetType: 'customer_ref',
        targetId: view.customerId,
        auditSummary: `Registered customer_ref ${view.displayName} (${view.customerId})`,
        events: [
          {
            eventType: 'customer_ref.registered',
            aggregateType: 'customer_ref',
            aggregateId: view.customerId,
            correlationKey: view.customerId,
            payload: {
              customerId: view.customerId,
              provider: view.provider,
              providerAccount: view.providerAccount,
              externalKey: view.externalKey,
            },
          },
        ],
      };
    },
  });
}

/**
 * Observes an immutable external order reference idempotently on `(provider, providerAccount, externalKey)`
 * (`PublishCapability` — `human | service` only).
 */
export async function observeOrderRef(
  bus: CommandBus,
  input: ObserveOrderRefInput,
): Promise<CommandExecutionResult<ObserveOrderRefResult>> {
  const requestedOrderId = input.orderId !== undefined ? orderRefId(input.orderId) : null;
  const targetCustomerId = customerRefId(input.customerId);
  const provider = assertNonEmptyText(input.provider, 'provider');
  const providerAccount = assertNonEmptyText(input.providerAccount, 'providerAccount');
  const externalKey = assertNonEmptyText(input.externalKey, 'externalKey');
  const currency = parseCurrencyCode(input.currency);
  const currencyExponent = parseCurrencyExponent(input.currencyExponent);

  return await bus.execute<ObserveOrderRefResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'observe_order_ref',
      orderId: requestedOrderId,
      customerId: targetCustomerId,
      provider,
      providerAccount,
      externalKey,
      currency,
      currencyExponent,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_ref', id: targetCustomerId },
        { table: 'opc.order_ref', id: requestedOrderId },
      ]),
    handler: async (tx) => {
      const custRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.customer_ref
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetCustomerId],
      );
      if (custRes.rows.length === 0) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Customer not found or access denied');
      }

      const existingRes = await tx.client.query<RawOrderRefRow>(
        `SELECT company_id, id, customer_id, provider, provider_account,
                external_key, currency, currency_exponent, created_at
         FROM opc.order_ref
         WHERE company_id = $1
           AND provider = $2
           AND provider_account = $3
           AND external_key = $4`,
        [tx.companyId, provider, providerAccount, externalKey],
      );
      const existing = existingRes.rows[0];
      if (existing !== undefined) {
        const existingExp = parseSafeIntColumn(
          existing.currency_exponent,
          'order_ref.currency_exponent',
        );
        const matchesId = requestedOrderId === null || existing.id === requestedOrderId;
        if (
          matchesId &&
          existing.customer_id === targetCustomerId &&
          existing.currency === currency &&
          existingExp === currencyExponent
        ) {
          const view = mapOrderRefRow(existing);
          return {
            result: { ...view, duplicate: true },
            targetType: 'order_ref',
            targetId: view.orderId,
            auditSummary: `Idempotently matched order_ref ${view.orderId}`,
          };
        }
        throw new OpcError(
          'IDEMPOTENCY_CONFLICT',
          'Order external key already observed with differing customer, currency, or exponent',
          { provider, providerAccount, externalKey, existingOrderId: existing.id },
        );
      }

      const assignedId = requestedOrderId ?? orderRefId(randomUUID());
      if (requestedOrderId !== null) {
        await assertIdUnusedInTx(tx.client, 'opc.order_ref', assignedId, 'OrderRef');
      }

      const insertRes = await tx.client.query<RawOrderRefRow>(
        `INSERT INTO opc.order_ref (
           company_id, id, customer_id, provider, provider_account,
           external_key, currency, currency_exponent, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz)
         RETURNING company_id, id, customer_id, provider, provider_account,
                   external_key, currency, currency_exponent, created_at`,
        [
          tx.companyId,
          assignedId,
          targetCustomerId,
          provider,
          providerAccount,
          externalKey,
          currency,
          currencyExponent,
          tx.nowIso,
        ],
      );
      const view = mapOrderRefRow(insertRes.rows[0]!);

      return {
        result: { ...view, duplicate: false },
        targetType: 'order_ref',
        targetId: view.orderId,
        auditSummary: `Observed order_ref ${view.externalKey} (${view.orderId})`,
        events: [
          {
            eventType: 'order_ref.observed',
            aggregateType: 'order_ref',
            aggregateId: view.orderId,
            correlationKey: view.orderId,
            payload: {
              orderId: view.orderId,
              customerId: view.customerId,
              currency: view.currency,
              currencyExponent: view.currencyExponent,
              externalKey: view.externalKey,
            },
          },
        ],
      };
    },
  });
}

/**
 * Authorizes a customer commitment (`PublishCapability` — `human | service` ONLY; agents blocked `FORBIDDEN`).
 * Locks `opc.product` and enforces `product.state === 'OPERATING'`, persisting a durable `DENY` audit on violation.
 */
export async function authorizeCustomerCommitment(
  bus: CommandBus,
  input: AuthorizeCustomerCommitmentInput,
): Promise<CommandExecutionResult<CustomerCommitmentView>> {
  const requestedCommitmentId =
    input.commitmentId !== undefined ? commitmentId(input.commitmentId) : null;
  const targetCustomerId = customerRefId(input.customerId);
  const targetOrderId = orderRefId(input.orderId);
  const targetProductId = productId(input.productId);
  const targetProductVersion = assertPositiveSafeInt(input.productVersion, 'productVersion');
  const ownerPrincipal =
    input.ownerPrincipalId !== undefined
      ? principalId(input.ownerPrincipalId)
      : principalId(input.actorPrincipalId);
  const scopeRef = assertNonEmptyText(input.scopeRef, 'scopeRef');
  const requiredScopeParts = parseRequiredScopeParts(scopeRef, input.requiredScopeParts);
  const acceptanceRef = assertNonEmptyText(input.acceptanceRef, 'acceptanceRef');
  const authorizationRef = assertNonEmptyText(input.authorizationRef, 'authorizationRef');
  const deadlineIso = parseOptionalDeadlineIso(input.deadlineIso);

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<CustomerCommitmentView>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'authorize_customer_commitment',
          commitmentId: requestedCommitmentId,
          customerId: targetCustomerId,
          orderId: targetOrderId,
          productId: targetProductId,
          productVersion: targetProductVersion,
          ownerPrincipalId: ownerPrincipal,
          scopeRef,
          requiredScopeParts,
          acceptanceRef,
          authorizationRef,
          deadlineIso,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.product', id: targetProductId },
            { table: 'opc.customer_ref', id: targetCustomerId },
            { table: 'opc.order_ref', id: targetOrderId },
            { table: 'opc.principal', id: ownerPrincipal },
            { table: 'opc.customer_commitment', id: requestedCommitmentId },
          ]),
        handler: async (tx) => {
          const prodRes = await tx.client.query<RawProductRow>(
            `SELECT company_id, id, owner_principal_id, name, maintenance_ref,
                    state, version, created_at, updated_at
             FROM opc.product
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetProductId],
          );
          const productRow = prodRes.rows[0];
          if (productRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Product not found or access denied');
          }
          if (productRow.state !== 'OPERATING') {
            const denyReason = `Cannot authorize customer commitment while product is in ${productRow.state} state (must be OPERATING)`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'product',
              targetId: targetProductId,
              reason: denyReason,
              metadata: {
                action: 'authorize_customer_commitment',
                productId: targetProductId,
                productState: productRow.state,
                customerId: targetCustomerId,
                orderId: targetOrderId,
              },
            });
            throw new OpcError('INVALID_STATE_TRANSITION', denyReason, {
              productId: targetProductId,
              state: productRow.state,
            });
          }

          const pvRes = await tx.client.query<{ readonly version: string | number }>(
            `SELECT version
             FROM opc.product_version
             WHERE company_id = $1 AND product_id = $2 AND version = $3`,
            [tx.companyId, targetProductId, targetProductVersion],
          );
          if (pvRes.rows.length === 0) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Product version not found or access denied',
              { productId: targetProductId, productVersion: targetProductVersion },
            );
          }

          const custRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.customer_ref
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetCustomerId],
          );
          if (custRes.rows.length === 0) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Customer not found or access denied');
          }

          const orderRes = await tx.client.query<{
            readonly id: string;
            readonly customer_id: string;
          }>(
            `SELECT id, customer_id
             FROM opc.order_ref
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetOrderId],
          );
          const orderRow = orderRes.rows[0];
          if (orderRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Order not found or access denied');
          }
          if (orderRow.customer_id !== targetCustomerId) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Specified orderId does not belong to specified customerId',
              { orderId: targetOrderId, customerId: targetCustomerId },
            );
          }

          await verifyActivePrincipalInTx(tx.client, tx.companyId, ownerPrincipal);

          const assignedId = requestedCommitmentId ?? commitmentId(randomUUID());
          if (requestedCommitmentId !== null) {
            await assertIdUnusedInTx(
              tx.client,
              'opc.customer_commitment',
              assignedId,
              'CustomerCommitment',
            );
          }

          const insertRes = await tx.client.query<RawCustomerCommitmentRow>(
            `INSERT INTO opc.customer_commitment (
               company_id, id, customer_id, order_id, product_id, product_version,
               owner_principal_id, scope_ref, required_scope_parts_json, acceptance_ref,
               authorization_ref, deadline, state, successor_commitment_id, transfer_evidence_ref,
               version, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9::jsonb, $10,
               $11, $12::timestamptz, 'OPEN', NULL, NULL,
               1, $13::timestamptz, $13::timestamptz
             )
             RETURNING company_id, id, customer_id, order_id, product_id, product_version,
                       owner_principal_id, scope_ref, required_scope_parts_json, acceptance_ref,
                       authorization_ref, deadline, state, successor_commitment_id, transfer_evidence_ref,
                       version, created_at, updated_at`,
            [
              tx.companyId,
              assignedId,
              targetCustomerId,
              targetOrderId,
              targetProductId,
              targetProductVersion,
              ownerPrincipal,
              scopeRef,
              JSON.stringify(requiredScopeParts),
              acceptanceRef,
              authorizationRef,
              deadlineIso,
              tx.nowIso,
            ],
          );
          const view = mapCustomerCommitmentRow(insertRes.rows[0]!);

          return {
            result: view,
            targetType: 'customer_commitment',
            targetId: view.commitmentId,
            auditSummary: `Authorized customer commitment ${view.commitmentId} for product ${view.productId} v${view.productVersion}`,
            events: [
              {
                eventType: 'commitment.authorized',
                aggregateType: 'customer_commitment',
                aggregateId: view.commitmentId,
                correlationKey: view.commitmentId,
                payload: {
                  commitmentId: view.commitmentId,
                  customerId: view.customerId,
                  orderId: view.orderId,
                  productId: view.productId,
                  productVersion: view.productVersion,
                  authorizationRef: view.authorizationRef,
                  requiredScopeParts: view.requiredScopeParts,
                },
              },
            ],
          };
        },
      }),
    bus,
  );
}

/**
 * Transitions a customer commitment (`PublishCapability` — `human | service` only) with CAS `expectedVersion`.
 * Enforces:
 * - `PARTIAL`: >= 1 fulfillment whose latest acceptance verdict is `'ACCEPTED'`.
 * - `FULFILLED`: zero fulfillments with latest verdict `'DISPUTED'` (`CONFLICT_CAS`), >= 1 accepted fulfillment,
 *   and every declared entry in `requiredScopeParts` covered by an independently accepted fulfillment.
 * - `TRANSFERRED`: same-customer non-terminal (`OPEN | PARTIAL | DISPUTED`) acyclic successor + `transferEvidenceRef`.
 */
export async function transitionCustomerCommitment(
  bus: CommandBus,
  input: TransitionCustomerCommitmentInput,
): Promise<CommandExecutionResult<CustomerCommitmentView>> {
  const targetCommitmentId = commitmentId(input.commitmentId);
  const targetState = assertValidEnum<CommitmentStatus>(
    input.targetState,
    COMMITMENT_STATUS_SET,
    'targetState',
  );
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason =
    input.reason !== undefined
      ? assertNonEmptyText(input.reason, 'reason')
      : `Transition to ${targetState}`;

  let successorId: CommitmentId | null = null;
  let transferEvidenceRef: string | null = null;
  if (targetState === 'TRANSFERRED') {
    if (input.successorCommitmentId === undefined || input.successorCommitmentId === null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'successorCommitmentId is required when transitioning commitment to TRANSFERRED',
      );
    }
    successorId = commitmentId(input.successorCommitmentId);
    if (successorId === targetCommitmentId) {
      throw new OpcError('VALIDATION_ERROR', 'Commitment cannot transfer to itself', {
        commitmentId: targetCommitmentId,
      });
    }
    if (input.transferEvidenceRef === undefined || input.transferEvidenceRef === null) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'transferEvidenceRef is required when transitioning commitment to TRANSFERRED',
      );
    }
    transferEvidenceRef = assertNonEmptyText(input.transferEvidenceRef, 'transferEvidenceRef');
  } else if (
    (input.successorCommitmentId !== undefined && input.successorCommitmentId !== null) ||
    (input.transferEvidenceRef !== undefined && input.transferEvidenceRef !== null)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'successorCommitmentId and transferEvidenceRef are only allowed when transitioning to TRANSFERRED',
      { targetState },
    );
  }

  return await bus.execute<CustomerCommitmentView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'transition_customer_commitment',
      commitmentId: targetCommitmentId,
      targetState,
      expectedVersion,
      successorCommitmentId: successorId,
      transferEvidenceRef,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_commitment', id: targetCommitmentId },
        { table: 'opc.customer_commitment', id: successorId },
      ]),
    handler: async (tx) => {
      const lockIds =
        successorId !== null ? [targetCommitmentId, successorId].sort() : [targetCommitmentId];

      const lockRes = await tx.client.query<RawCustomerCommitmentRow>(
        `SELECT company_id, id, customer_id, order_id, product_id, product_version,
                owner_principal_id, scope_ref, required_scope_parts_json, acceptance_ref,
                authorization_ref, deadline, state, successor_commitment_id, transfer_evidence_ref,
                version, created_at, updated_at
         FROM opc.customer_commitment
         WHERE company_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, lockIds],
      );

      const rowsById = new Map(lockRes.rows.map((row) => [row.id, row]));
      const currentRow = rowsById.get(targetCommitmentId);
      if (currentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Commitment not found or access denied');
      }

      const currentVersion = parseSafeIntColumn(currentRow.version, 'customer_commitment.version');
      assertExpectedVersionMatch('Commitment', targetCommitmentId, expectedVersion, currentVersion);
      assertCommitmentStatusTransition(currentRow.state, targetState);

      if (targetState === 'PARTIAL') {
        const summary = await summarizeCommitmentFulfillmentsInTx(
          tx.client,
          tx.companyId,
          targetCommitmentId,
        );
        if (summary.acceptedFulfillmentCount < 1) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Commitment cannot transition to PARTIAL without at least one independently ACCEPTED fulfillment',
            { commitmentId: targetCommitmentId },
          );
        }
      } else if (targetState === 'FULFILLED') {
        const summary = await summarizeCommitmentFulfillmentsInTx(
          tx.client,
          tx.companyId,
          targetCommitmentId,
        );
        if (summary.disputedCount > 0) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Commitment cannot be FULFILLED while any fulfillment acceptance is DISPUTED',
            { commitmentId: targetCommitmentId, disputedCount: summary.disputedCount },
          );
        }
        const requiredParts = parseJsonStringArray(currentRow.required_scope_parts_json);
        const missingScopeParts = requiredParts.filter(
          (part) => !summary.acceptedScopeParts.has(part),
        );
        if (summary.acceptedFulfillmentCount < 1 || missingScopeParts.length > 0) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Commitment cannot be FULFILLED until all required scope parts are independently accepted without disputes',
            {
              missingScopeParts,
              disputedCount: summary.disputedCount,
            },
          );
        }
      } else if (targetState === 'TRANSFERRED' && successorId !== null) {
        const successorRow = rowsById.get(successorId);
        if (successorRow === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Successor commitment not found or access denied',
          );
        }
        if (successorRow.customer_id !== currentRow.customer_id) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Successor commitment must belong to the same customer',
            {
              commitmentId: targetCommitmentId,
              customerId: currentRow.customer_id,
              successorCommitmentId: successorId,
              successorCustomerId: successorRow.customer_id,
            },
          );
        }

        // Walk the successor chain starting from successorId to forbid any cycle (e.g. A -> B -> A).
        const visited = new Set<string>([targetCommitmentId]);
        let cursorId: string | null = successorRow.id;
        let cursorNextId: string | null = successorRow.successor_commitment_id;
        let depth = 0;
        while (cursorId !== null) {
          if (visited.has(cursorId)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Commitment transfer would create a cycle in the successor chain',
              {
                commitmentId: targetCommitmentId,
                successorCommitmentId: successorId,
                cycleAtId: cursorId,
              },
            );
          }
          visited.add(cursorId);
          depth += 1;
          if (depth > MAX_COMMITMENT_TRANSFER_CHAIN_DEPTH) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Commitment successor chain exceeds maximum traversal depth',
            );
          }
          if (cursorNextId === null) {
            break;
          }
          if (visited.has(cursorNextId)) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Commitment transfer would create a cycle in the successor chain',
              {
                commitmentId: targetCommitmentId,
                successorCommitmentId: successorId,
                cycleAtId: cursorNextId,
              },
            );
          }
          const nextRes = await tx.client.query<{
            readonly id: string;
            readonly successor_commitment_id: string | null;
          }>(
            `SELECT id, successor_commitment_id
             FROM opc.customer_commitment
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, cursorNextId],
          );
          const nextRow = nextRes.rows[0];
          if (nextRow === undefined) {
            break;
          }
          cursorId = nextRow.id;
          cursorNextId = nextRow.successor_commitment_id;
        }

        if (!ACTIVE_COMMITMENT_STATUS_SET.has(successorRow.state)) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Successor commitment ${successorId} must be active (OPEN, PARTIAL, or DISPUTED), got ${successorRow.state}`,
            { successorCommitmentId: successorId, successorState: successorRow.state },
          );
        }
      }

      const updateRes = await tx.client.query<RawCustomerCommitmentRow>(
        `UPDATE opc.customer_commitment
         SET state = $3,
             successor_commitment_id = $4,
             transfer_evidence_ref = $5,
             version = version + 1,
             updated_at = $6::timestamptz
         WHERE company_id = $1 AND id = $2 AND version = $7
         RETURNING company_id, id, customer_id, order_id, product_id, product_version,
                   owner_principal_id, scope_ref, required_scope_parts_json, acceptance_ref,
                   authorization_ref, deadline, state, successor_commitment_id, transfer_evidence_ref,
                   version, created_at, updated_at`,
        [
          tx.companyId,
          targetCommitmentId,
          targetState,
          successorId,
          transferEvidenceRef,
          tx.nowIso,
          expectedVersion,
        ],
      );
      const updatedRow = updateRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Commitment CAS update failed');
      }
      const view = mapCustomerCommitmentRow(updatedRow);

      return {
        result: view,
        targetType: 'customer_commitment',
        targetId: view.commitmentId,
        auditSummary: `Transitioned commitment ${view.commitmentId} ${currentRow.state} -> ${targetState}`,
        events: [
          {
            eventType: 'commitment.transitioned',
            aggregateType: 'customer_commitment',
            aggregateId: view.commitmentId,
            correlationKey: view.commitmentId,
            payload: {
              commitmentId: view.commitmentId,
              fromState: currentRow.state,
              toState: view.state,
              version: view.version,
              successorCommitmentId: view.successorCommitmentId,
              reason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Records an immutable fulfillment delivery against an active (`OPEN | PARTIAL | DISPUTED`) commitment (`RouteOrgRequest`).
 * Stamps `producerPrincipalId = tx.actor.principalId` for downstream independent `VerifyStep` SoD.
 */
export async function recordFulfillment(
  bus: CommandBus,
  input: RecordFulfillmentInput,
): Promise<CommandExecutionResult<FulfillmentView>> {
  const requestedFulfillmentId =
    input.fulfillmentId !== undefined ? fulfillmentId(input.fulfillmentId) : null;
  const targetCommitmentId = commitmentId(input.commitmentId);
  const artifactVersionId =
    input.artifactVersionId !== undefined && input.artifactVersionId !== null
      ? assertUuidString(input.artifactVersionId, 'artifactVersionId')
      : null;
  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');
  const scopePartRef = assertNonEmptyText(input.scopePartRef, 'scopePartRef');

  return await bus.execute<FulfillmentView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'record_fulfillment',
      fulfillmentId: requestedFulfillmentId,
      commitmentId: targetCommitmentId,
      artifactVersionId,
      evidenceRef,
      scopePartRef,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_commitment', id: targetCommitmentId },
        { table: 'opc.artifact_version', id: artifactVersionId },
        { table: 'opc.fulfillment', id: requestedFulfillmentId },
      ]),
    handler: async (tx) => {
      const commRes = await tx.client.query<{ readonly id: string; readonly state: CommitmentStatus }>(
        `SELECT id, state
         FROM opc.customer_commitment
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetCommitmentId],
      );
      const commRow = commRes.rows[0];
      if (commRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Commitment not found or access denied');
      }
      if (!ACTIVE_COMMITMENT_STATUS_SET.has(commRow.state)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot record fulfillment for commitment in ${commRow.state} state`,
          { commitmentId: targetCommitmentId, state: commRow.state },
        );
      }

      if (artifactVersionId !== null) {
        await verifyArtifactVersionExistsInTx(tx.client, tx.companyId, artifactVersionId);
      }

      const assignedId = requestedFulfillmentId ?? fulfillmentId(randomUUID());
      if (requestedFulfillmentId !== null) {
        await assertIdUnusedInTx(tx.client, 'opc.fulfillment', assignedId, 'Fulfillment');
      }

      const insertRes = await tx.client.query<RawFulfillmentRow>(
        `INSERT INTO opc.fulfillment (
           company_id, id, commitment_id, producer_principal_id,
           artifact_version_id, evidence_ref, scope_part_ref, recorded_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)
         RETURNING company_id, id, commitment_id, producer_principal_id,
                   artifact_version_id, evidence_ref, scope_part_ref, recorded_at`,
        [
          tx.companyId,
          assignedId,
          targetCommitmentId,
          tx.actor.principalId,
          artifactVersionId,
          evidenceRef,
          scopePartRef,
          tx.nowIso,
        ],
      );
      const view = mapFulfillmentRow(insertRes.rows[0]!);

      return {
        result: view,
        targetType: 'fulfillment',
        targetId: view.fulfillmentId,
        auditSummary: `Recorded fulfillment ${view.fulfillmentId} for commitment ${view.commitmentId} (${view.scopePartRef})`,
        events: [
          {
            eventType: 'fulfillment.recorded',
            aggregateType: 'customer_commitment',
            aggregateId: view.commitmentId,
            correlationKey: view.commitmentId,
            payload: {
              fulfillmentId: view.fulfillmentId,
              commitmentId: view.commitmentId,
              producerPrincipalId: view.producerPrincipalId,
              artifactVersionId: view.artifactVersionId,
              scopePartRef: view.scopePartRef,
            },
          },
        ],
      };
    },
  });
}

/**
 * Records an independent acceptance verdict (`ACCEPTED | REJECTED | DISPUTED`) for a fulfillment (`VerifyStep`).
 * Passes `fulfillment.producer_principal_id` into `resolveAuthContext` so `CommandBus` enforces kernel `not_producer` SoD.
 */
export async function acceptFulfillment(
  bus: CommandBus,
  input: AcceptFulfillmentInput,
): Promise<CommandExecutionResult<FulfillmentAcceptanceView>> {
  const requestedAcceptanceId =
    input.acceptanceId !== undefined ? fulfillmentAcceptanceId(input.acceptanceId) : null;
  const requestedCommitmentId =
    input.commitmentId !== undefined ? commitmentId(input.commitmentId) : null;
  const targetFulfillmentId = fulfillmentId(input.fulfillmentId);
  const verdict = assertValidEnum<FulfillmentVerdict>(
    input.verdict,
    FULFILLMENT_VERDICT_SET,
    'verdict',
  );
  const evidenceRef = assertNonEmptyText(input.evidenceRef, 'evidenceRef');

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<FulfillmentAcceptanceView>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'fulfillment',
          targetId: targetFulfillmentId,
          metadata: {
            action: 'accept_fulfillment',
            fulfillmentId: targetFulfillmentId,
            verdict,
          },
        },
        payload: {
          action: 'accept_fulfillment',
          acceptanceId: requestedAcceptanceId,
          commitmentId: requestedCommitmentId,
          fulfillmentId: targetFulfillmentId,
          verdict,
          evidenceRef,
        },
        resolveAuthContext: async (tx) => {
          const fulRes = await tx.client.query<{
            readonly company_id: string;
            readonly commitment_id: string;
            readonly producer_principal_id: string;
          }>(
            `SELECT company_id, commitment_id, producer_principal_id
             FROM opc.fulfillment
             WHERE id = $1`,
            [targetFulfillmentId],
          );
          const fulRow = fulRes.rows[0];
          if (fulRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Fulfillment not found or access denied');
          }

          const nestedOverrides = await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.customer_commitment', id: requestedCommitmentId },
            { table: 'opc.fulfillment_acceptance', id: requestedAcceptanceId },
          ]);
          const nestedIds: CompanyId[] = [...(nestedOverrides.resource?.nestedCompanyIds ?? [])];
          if (fulRow.company_id !== tx.companyId) {
            nestedIds.push(companyId(fulRow.company_id));
          }

          return {
            resource: {
              companyId: tx.companyId,
              ...(nestedIds.length > 0 ? { nestedCompanyIds: nestedIds } : {}),
              ...(fulRow.company_id === tx.companyId
                ? { producerPrincipalId: principalId(fulRow.producer_principal_id) }
                : {}),
            },
          };
        },
        handler: async (tx) => {
          const fulLookupRes = await tx.client.query<{
            readonly id: string;
            readonly commitment_id: string;
          }>(
            `SELECT id, commitment_id
             FROM opc.fulfillment
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetFulfillmentId],
          );
          const fulLookup = fulLookupRes.rows[0];
          if (
            fulLookup === undefined ||
            (requestedCommitmentId !== null && fulLookup.commitment_id !== requestedCommitmentId)
          ) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Fulfillment not found or access denied');
          }

          const targetCommitmentId = commitmentId(fulLookup.commitment_id);
          const commRes = await tx.client.query<{
            readonly id: string;
            readonly state: CommitmentStatus;
          }>(
            `SELECT id, state
             FROM opc.customer_commitment
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetCommitmentId],
          );
          const commRow = commRes.rows[0];
          if (commRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Commitment not found or access denied');
          }

          const fulRes = await tx.client.query<RawFulfillmentRow>(
            `SELECT company_id, id, commitment_id, producer_principal_id,
                    artifact_version_id, evidence_ref, scope_part_ref, recorded_at
             FROM opc.fulfillment
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetFulfillmentId],
          );
          const fulRow = fulRes.rows[0];
          if (fulRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Fulfillment not found or access denied');
          }

          if (tx.actor.principalId === fulRow.producer_principal_id) {
            const reason = 'Command VerifyStep violates not_producer separation of duties';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'fulfillment',
              targetId: targetFulfillmentId,
              reason,
              metadata: {
                action: 'accept_fulfillment',
                commitmentId: targetCommitmentId,
                producerPrincipalId: fulRow.producer_principal_id,
              },
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
              fulfillmentId: targetFulfillmentId,
              producerPrincipalId: fulRow.producer_principal_id,
            });
          }

          if (!ACTIVE_COMMITMENT_STATUS_SET.has(commRow.state)) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot record fulfillment acceptance for commitment in ${commRow.state} state`,
              { commitmentId: targetCommitmentId, state: commRow.state },
            );
          }

          const assignedId = requestedAcceptanceId ?? fulfillmentAcceptanceId(randomUUID());
          if (requestedAcceptanceId !== null) {
            await assertIdUnusedInTx(
              tx.client,
              'opc.fulfillment_acceptance',
              assignedId,
              'FulfillmentAcceptance',
            );
          }

          // Guarantee strictly monotonic recorded_at per fulfillment directly in PostgreSQL
          // without JS Date millisecond truncation across rapid verdicts within 1ms.
          const insertRes = await tx.client.query<RawFulfillmentAcceptanceRow>(
            `INSERT INTO opc.fulfillment_acceptance (
               company_id, id, commitment_id, fulfillment_id, producer_principal_id,
               reviewer_principal_id, verdict, evidence_ref, recorded_at
             )
             SELECT
               $1, $2, $3, $4, $5,
               $6, $7, $8,
               GREATEST(
                 $9::timestamptz,
                 COALESCE(MAX(recorded_at) + interval '1 microsecond', $9::timestamptz)
               )
             FROM opc.fulfillment_acceptance
             WHERE company_id = $1 AND fulfillment_id = $4
             RETURNING company_id, id, commitment_id, fulfillment_id, producer_principal_id,
                       reviewer_principal_id, verdict, evidence_ref, recorded_at`,
            [
              tx.companyId,
              assignedId,
              targetCommitmentId,
              targetFulfillmentId,
              fulRow.producer_principal_id,
              tx.actor.principalId,
              verdict,
              evidenceRef,
              tx.nowIso,
            ],
          );
          const view = mapFulfillmentAcceptanceRow(insertRes.rows[0]!);

          return {
            result: view,
            targetType: 'fulfillment_acceptance',
            targetId: view.acceptanceId,
            auditSummary: `Recorded ${view.verdict} acceptance ${view.acceptanceId} on fulfillment ${view.fulfillmentId}`,
            events: [
              {
                eventType: 'fulfillment.acceptance_recorded',
                aggregateType: 'customer_commitment',
                aggregateId: view.commitmentId,
                correlationKey: view.commitmentId,
                payload: {
                  acceptanceId: view.acceptanceId,
                  fulfillmentId: view.fulfillmentId,
                  commitmentId: view.commitmentId,
                  producerPrincipalId: view.producerPrincipalId,
                  reviewerPrincipalId: view.reviewerPrincipalId,
                  verdict: view.verdict,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'SEPARATION_OF_DUTIES_VIOLATION') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'VerifyStep',
          targetType: 'fulfillment',
          targetId: targetFulfillmentId,
          reason: error.message,
          metadata: {
            action: 'accept_fulfillment',
            fulfillmentId: targetFulfillmentId,
            verdict,
          },
        };
      }
      return null;
    },
  );
}

/**
 * Opens a support case linked to a verified `(commitmentId, customerId)` pair (`RouteOrgRequest`).
 */
export async function openSupportCase(
  bus: CommandBus,
  input: OpenSupportCaseInput,
): Promise<CommandExecutionResult<SupportCaseView>> {
  const requestedCaseId = input.caseId !== undefined ? supportCaseId(input.caseId) : null;
  const targetCustomerId = customerRefId(input.customerId);
  const targetCommitmentId = commitmentId(input.commitmentId);
  const ownerPrincipal =
    input.ownerPrincipalId !== undefined
      ? principalId(input.ownerPrincipalId)
      : principalId(input.actorPrincipalId);
  const summary = assertNonEmptyText(input.summary, 'summary');

  return await bus.execute<SupportCaseView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'open_support_case',
      caseId: requestedCaseId,
      customerId: targetCustomerId,
      commitmentId: targetCommitmentId,
      ownerPrincipalId: ownerPrincipal,
      summary,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_ref', id: targetCustomerId },
        { table: 'opc.customer_commitment', id: targetCommitmentId },
        { table: 'opc.principal', id: ownerPrincipal },
        { table: 'opc.support_case', id: requestedCaseId },
      ]),
    handler: async (tx) => {
      const custRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.customer_ref
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetCustomerId],
      );
      if (custRes.rows.length === 0) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Customer not found or access denied');
      }

      const commRes = await tx.client.query<{
        readonly id: string;
        readonly customer_id: string;
      }>(
        `SELECT id, customer_id
         FROM opc.customer_commitment
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetCommitmentId],
      );
      const commRow = commRes.rows[0];
      if (commRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Commitment not found or access denied');
      }
      if (commRow.customer_id !== targetCustomerId) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Specified commitmentId does not belong to specified customerId',
          { commitmentId: targetCommitmentId, customerId: targetCustomerId },
        );
      }

      await verifyActivePrincipalInTx(tx.client, tx.companyId, ownerPrincipal);

      const assignedId = requestedCaseId ?? supportCaseId(randomUUID());
      if (requestedCaseId !== null) {
        await assertIdUnusedInTx(tx.client, 'opc.support_case', assignedId, 'SupportCase');
      }

      const insertRes = await tx.client.query<RawSupportCaseRow>(
        `INSERT INTO opc.support_case (
           company_id, id, customer_id, commitment_id, owner_principal_id,
           summary, state, version, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN', 1, $7::timestamptz, $7::timestamptz)
         RETURNING company_id, id, customer_id, commitment_id, owner_principal_id,
                   summary, state, version, created_at, updated_at`,
        [
          tx.companyId,
          assignedId,
          targetCustomerId,
          targetCommitmentId,
          ownerPrincipal,
          summary,
          tx.nowIso,
        ],
      );
      const view = mapSupportCaseRow(insertRes.rows[0]!);

      return {
        result: view,
        targetType: 'support_case',
        targetId: view.caseId,
        auditSummary: `Opened support case ${view.caseId} for commitment ${view.commitmentId}`,
        events: [
          {
            eventType: 'support_case.opened',
            aggregateType: 'support_case',
            aggregateId: view.caseId,
            correlationKey: view.caseId,
            payload: {
              caseId: view.caseId,
              customerId: view.customerId,
              commitmentId: view.commitmentId,
              state: view.state,
            },
          },
        ],
      };
    },
  });
}

/**
 * Transitions a support case's lifecycle state (`OPEN | INVESTIGATING | RESOLVED | CLOSED`) with CAS `expectedVersion` (`RouteOrgRequest`).
 */
export async function transitionSupportCase(
  bus: CommandBus,
  input: TransitionSupportCaseInput,
): Promise<CommandExecutionResult<SupportCaseView>> {
  const targetCaseId = supportCaseId(input.caseId);
  const targetState = assertValidEnum<SupportCaseStatus>(
    input.targetState,
    SUPPORT_CASE_STATUS_SET,
    'targetState',
  );
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason =
    input.reason !== undefined
      ? assertNonEmptyText(input.reason, 'reason')
      : `Transition to ${targetState}`;

  return await bus.execute<SupportCaseView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'transition_support_case',
      caseId: targetCaseId,
      targetState,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.support_case', id: targetCaseId },
      ]),
    handler: async (tx) => {
      const lockRes = await tx.client.query<RawSupportCaseRow>(
        `SELECT company_id, id, customer_id, commitment_id, owner_principal_id,
                summary, state, version, created_at, updated_at
         FROM opc.support_case
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetCaseId],
      );
      const currentRow = lockRes.rows[0];
      if (currentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Support case not found or access denied');
      }

      const currentVersion = parseSafeIntColumn(currentRow.version, 'support_case.version');
      assertExpectedVersionMatch('SupportCase', targetCaseId, expectedVersion, currentVersion);
      assertSupportCaseStatusTransition(currentRow.state, targetState);

      const updateRes = await tx.client.query<RawSupportCaseRow>(
        `UPDATE opc.support_case
         SET state = $3,
             version = version + 1,
             updated_at = $4::timestamptz
         WHERE company_id = $1 AND id = $2 AND version = $5
         RETURNING company_id, id, customer_id, commitment_id, owner_principal_id,
                   summary, state, version, created_at, updated_at`,
        [tx.companyId, targetCaseId, targetState, tx.nowIso, expectedVersion],
      );
      const updatedRow = updateRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Support case CAS update failed');
      }
      const view = mapSupportCaseRow(updatedRow);

      return {
        result: view,
        targetType: 'support_case',
        targetId: view.caseId,
        auditSummary: `Transitioned support case ${view.caseId} ${currentRow.state} -> ${targetState}`,
        events: [
          {
            eventType: 'support_case.transitioned',
            aggregateType: 'support_case',
            aggregateId: view.caseId,
            correlationKey: view.caseId,
            payload: {
              caseId: view.caseId,
              commitmentId: view.commitmentId,
              fromState: currentRow.state,
              toState: view.state,
              version: view.version,
              reason,
            },
          },
        ],
      };
    },
  });
}

// ============================================================================
// Authorized Read-Only Query Views
// ============================================================================

/**
 * Lists tenant projects (`QueryAuthorizedView`, works even when company is stopped).
 */
export async function listProjects(
  bus: CommandBus,
  input: ListProjectsInput,
): Promise<CommandExecutionResult<readonly ProjectView[]>> {
  const state =
    input.state !== undefined
      ? assertValidEnum<ProjectStatus>(input.state, PROJECT_STATUS_SET, 'state')
      : null;
  const ownerFilter =
    input.ownerPrincipalId !== undefined ? principalId(input.ownerPrincipalId) : null;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly ProjectView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListProjects',
      state,
      ownerPrincipalId: ownerFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: ownerFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawProjectRow>(
        `SELECT company_id, id, owner_principal_id, name, goal_ref, acceptance_ref,
                state, version, created_at, updated_at
         FROM opc.project
         WHERE company_id = $1
           AND ($2::text IS NULL OR state = $2)
           AND ($3::uuid IS NULL OR owner_principal_id = $3)
         ORDER BY created_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, state, ownerFilter, limit],
      );
      const views = res.rows.map(mapProjectRow);

      return {
        result: views,
        targetType: 'project',
        targetId: tx.companyId,
        auditSummary: `Listed ${views.length} project(s)`,
      };
    },
  });
}

/**
 * Lists tenant products with immutable `product_version` history (`QueryAuthorizedView`, works even when stopped).
 */
export async function listProducts(
  bus: CommandBus,
  input: ListProductsInput,
): Promise<CommandExecutionResult<readonly ProductListEntryView[]>> {
  const state =
    input.state !== undefined
      ? assertValidEnum<ProductStatus>(input.state, PRODUCT_STATUS_SET, 'state')
      : null;
  const ownerFilter =
    input.ownerPrincipalId !== undefined ? principalId(input.ownerPrincipalId) : null;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly ProductListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListProducts',
      state,
      ownerPrincipalId: ownerFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: ownerFilter },
      ]),
    handler: async (tx) => {
      const prodRes = await tx.client.query<RawProductRow>(
        `SELECT company_id, id, owner_principal_id, name, maintenance_ref,
                state, version, created_at, updated_at
         FROM opc.product
         WHERE company_id = $1
           AND ($2::text IS NULL OR state = $2)
           AND ($3::uuid IS NULL OR owner_principal_id = $3)
         ORDER BY created_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, state, ownerFilter, limit],
      );
      if (prodRes.rows.length === 0) {
        return {
          result: [],
          targetType: 'product',
          targetId: tx.companyId,
          auditSummary: 'Listed 0 product(s)',
        };
      }

      const productIds = prodRes.rows.map((r) => r.id);
      const verRes = await tx.client.query<RawProductVersionRow>(
        `SELECT company_id, product_id, version, artifact_version_id,
                release_decision_ref, verification_ref, recorded_at
         FROM opc.product_version
         WHERE company_id = $1 AND product_id = ANY($2::uuid[])
         ORDER BY product_id ASC, version DESC`,
        [tx.companyId, productIds],
      );
      const versionsByProduct = new Map<string, ProductVersionView[]>();
      for (const row of verRes.rows) {
        const mapped = mapProductVersionRow(row);
        const list = versionsByProduct.get(row.product_id);
        if (list !== undefined) {
          list.push(mapped);
        } else {
          versionsByProduct.set(row.product_id, [mapped]);
        }
      }

      const entries: ProductListEntryView[] = prodRes.rows.map((row) => {
        const base = mapProductRow(row);
        const versions = versionsByProduct.get(row.id) ?? [];
        return {
          ...base,
          versions,
          latestVersion: versions[0] ?? null,
        };
      });

      return {
        result: entries,
        targetType: 'product',
        targetId: tx.companyId,
        auditSummary: `Listed ${entries.length} product(s)`,
      };
    },
  });
}

/**
 * Lists tenant customer commitments along with their immutable fulfillments and independent acceptances
 * (`QueryAuthorizedView`, works even when stopped).
 */
export async function listCustomerCommitments(
  bus: CommandBus,
  input: ListCustomerCommitmentsInput,
): Promise<CommandExecutionResult<readonly CustomerCommitmentListEntryView[]>> {
  const customerFilter =
    input.customerId !== undefined ? customerRefId(input.customerId) : null;
  const productFilter = input.productId !== undefined ? productId(input.productId) : null;
  const orderFilter = input.orderId !== undefined ? orderRefId(input.orderId) : null;
  const state =
    input.state !== undefined
      ? assertValidEnum<CommitmentStatus>(input.state, COMMITMENT_STATUS_SET, 'state')
      : null;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly CustomerCommitmentListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCustomerCommitments',
      customerId: customerFilter,
      productId: productFilter,
      orderId: orderFilter,
      state,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_ref', id: customerFilter },
        { table: 'opc.product', id: productFilter },
        { table: 'opc.order_ref', id: orderFilter },
      ]),
    handler: async (tx) => {
      const commRes = await tx.client.query<RawCustomerCommitmentRow>(
        `SELECT company_id, id, customer_id, order_id, product_id, product_version,
                owner_principal_id, scope_ref, required_scope_parts_json, acceptance_ref,
                authorization_ref, deadline, state, successor_commitment_id, transfer_evidence_ref,
                version, created_at, updated_at
         FROM opc.customer_commitment
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR customer_id = $2)
           AND ($3::uuid IS NULL OR product_id = $3)
           AND ($4::uuid IS NULL OR order_id = $4)
           AND ($5::text IS NULL OR state = $5)
         ORDER BY created_at DESC, id ASC
         LIMIT $6`,
        [tx.companyId, customerFilter, productFilter, orderFilter, state, limit],
      );
      if (commRes.rows.length === 0) {
        return {
          result: [],
          targetType: 'customer_commitment',
          targetId: tx.companyId,
          auditSummary: 'Listed 0 commitment(s)',
        };
      }

      const commitmentIds = commRes.rows.map((r) => r.id);
      const fulRes = await tx.client.query<RawFulfillmentRow>(
        `SELECT company_id, id, commitment_id, producer_principal_id,
                artifact_version_id, evidence_ref, scope_part_ref, recorded_at
         FROM opc.fulfillment
         WHERE company_id = $1 AND commitment_id = ANY($2::uuid[])
         ORDER BY recorded_at ASC, id ASC`,
        [tx.companyId, commitmentIds],
      );
      const accRes = await tx.client.query<RawFulfillmentAcceptanceRow>(
        `SELECT company_id, id, commitment_id, fulfillment_id, producer_principal_id,
                reviewer_principal_id, verdict, evidence_ref, recorded_at
         FROM opc.fulfillment_acceptance
         WHERE company_id = $1 AND commitment_id = ANY($2::uuid[])
         ORDER BY recorded_at ASC, id ASC`,
        [tx.companyId, commitmentIds],
      );

      const fulfillmentsByComm = new Map<string, FulfillmentView[]>();
      for (const row of fulRes.rows) {
        const mapped = mapFulfillmentRow(row);
        const list = fulfillmentsByComm.get(row.commitment_id);
        if (list !== undefined) {
          list.push(mapped);
        } else {
          fulfillmentsByComm.set(row.commitment_id, [mapped]);
        }
      }

      const acceptancesByComm = new Map<string, FulfillmentAcceptanceView[]>();
      for (const row of accRes.rows) {
        const mapped = mapFulfillmentAcceptanceRow(row);
        const list = acceptancesByComm.get(row.commitment_id);
        if (list !== undefined) {
          list.push(mapped);
        } else {
          acceptancesByComm.set(row.commitment_id, [mapped]);
        }
      }

      const entries: CustomerCommitmentListEntryView[] = commRes.rows.map((row) => ({
        ...mapCustomerCommitmentRow(row),
        fulfillments: fulfillmentsByComm.get(row.id) ?? [],
        acceptances: acceptancesByComm.get(row.id) ?? [],
      }));

      return {
        result: entries,
        targetType: 'customer_commitment',
        targetId: tx.companyId,
        auditSummary: `Listed ${entries.length} commitment(s)`,
      };
    },
  });
}

/**
 * Lists tenant support cases (`QueryAuthorizedView`, works even when stopped).
 */
export async function listSupportCases(
  bus: CommandBus,
  input: ListSupportCasesInput,
): Promise<CommandExecutionResult<readonly SupportCaseView[]>> {
  const customerFilter =
    input.customerId !== undefined ? customerRefId(input.customerId) : null;
  const commitmentFilter =
    input.commitmentId !== undefined ? commitmentId(input.commitmentId) : null;
  const state =
    input.state !== undefined
      ? assertValidEnum<SupportCaseStatus>(input.state, SUPPORT_CASE_STATUS_SET, 'state')
      : null;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly SupportCaseView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListSupportCases',
      customerId: customerFilter,
      commitmentId: commitmentFilter,
      state,
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.customer_ref', id: customerFilter },
        { table: 'opc.customer_commitment', id: commitmentFilter },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawSupportCaseRow>(
        `SELECT company_id, id, customer_id, commitment_id, owner_principal_id,
                summary, state, version, created_at, updated_at
         FROM opc.support_case
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR customer_id = $2)
           AND ($3::uuid IS NULL OR commitment_id = $3)
           AND ($4::text IS NULL OR state = $4)
         ORDER BY created_at DESC, id ASC
         LIMIT $5`,
        [tx.companyId, customerFilter, commitmentFilter, state, limit],
      );
      const views = res.rows.map(mapSupportCaseRow);

      return {
        result: views,
        targetType: 'support_case',
        targetId: tx.companyId,
        auditSummary: `Listed ${views.length} support case(s)`,
      };
    },
  });
}
