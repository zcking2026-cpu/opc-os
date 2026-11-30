import { createHash, randomUUID } from 'node:crypto';
import {
  ORG_STATUSES,
  assertOrgStatusTransition,
  validateOrgTreeSnapshot,
  type DirectCallPolicyRule,
  type OrgStatus,
  type OrgTreeNode,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  envelopeId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  serviceContractId,
  taskId,
  type CompanyId,
  type EnvelopeId,
  type MicroUsd,
  type OrgId,
  type PrincipalId,
  type ServiceContractId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const PG_INT4_MAX = 2_147_483_647;

export const SERVICE_CONTRACT_STATUSES = ['ACTIVE', 'DEPRECATED', 'RETIRED'] as const;
export type ServiceContractStatus = (typeof SERVICE_CONTRACT_STATUSES)[number];

export const M2_BLUEPRINT_DEPARTMENTS = [
  {
    key: 'media',
    name: 'Media',
    defaultMandate: 'Content creation, publication, and external communications',
  },
  {
    key: 'engineering',
    name: 'Engineering',
    defaultMandate: 'Software architecture, implementation, tooling, and technical operations',
  },
  {
    key: 'hr',
    name: 'HR',
    defaultMandate: 'Agent capability design, manifest compilation, and workforce governance',
  },
  {
    key: 'finance',
    name: 'Finance',
    defaultMandate: 'Budget envelopes, cost allocation, reservations, and usage settlement',
  },
  {
    key: 'audit',
    name: 'Audit',
    defaultMandate: 'Independent verification, compliance checks, and audit oversight',
  },
] as const;

const EXECUTIVE_DEFAULT_MANDATE =
  'Executive leadership, cross-org LCA arbitration, and company governance';

const ORGANIZATION_COLUMNS = `
  company_id, id, parent_org_id, name, status, version,
  owner_principal_id, mandate, policy_ref, budget_envelope_id,
  created_at, updated_at
`;

const SERVICE_CONTRACT_COLUMNS = `
  company_id, id, org_id, capability_ref, version,
  input_schema_json, output_schema_json, required_grants_json,
  data_return_scope_json, cost_model_json, acceptance_ref,
  maintenance_owner_id, status, created_at, updated_at
`;

const DIRECT_CALL_POLICY_COLUMNS = `
  company_id, id, source_org_id, target_org_id, capability_ref,
  policy_version, permit_scope, max_cost_micro_usd, active,
  approved_by_principal_id, created_at, updated_at
`;

const PROJECT_MEMBERSHIP_COLUMNS = `
  company_id, id, task_id, principal_id, role, active, created_at, updated_at
`;

export interface OrgTreeNodeView extends OrgTreeNode {
  readonly id: OrgId;
  readonly companyId: CompanyId;
  readonly parentOrgId: OrgId | null;
  readonly name: string;
  readonly status: OrgStatus;
  readonly version: number;
  readonly ownerPrincipalId: PrincipalId | null;
  readonly mandate: string;
  readonly policyRef: string | null;
  readonly budgetEnvelopeId: EnvelopeId | null;
  readonly depth: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface OrgTreeSnapshotView {
  readonly companyId: CompanyId;
  readonly rootOrgId: OrgId;
  readonly nodes: readonly OrgTreeNodeView[];
}

export interface CreateOrganizationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orgId?: OrgId;
  readonly parentOrgId: OrgId;
  readonly name: string;
  readonly mandate?: string;
  readonly policyRef?: string | null;
  readonly ownerPrincipalId?: PrincipalId | null;
  readonly budgetEnvelopeId?: EnvelopeId | null;
}

export interface ReparentOrganizationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly targetOrgId: OrgId;
  readonly newParentOrgId: OrgId;
  readonly expectedVersion: number;
}

export interface ReparentOrganizationResult extends OrgTreeNodeView {
  readonly previousParentOrgId: OrgId;
  readonly newParentOrgId: OrgId;
}

export interface TransitionOrganizationStatusInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orgId: OrgId;
  readonly targetStatus: OrgStatus;
  readonly expectedVersion: number;
  readonly reason?: string;
}

export interface TransitionOrganizationStatusResult extends OrgTreeNodeView {
  readonly fromStatus: OrgStatus;
}

export interface OrganizationRetirementBlockers {
  readonly childOrgs: number;
  readonly openTasks: number;
  readonly activeContracts: number;
  readonly nonRetiredAgents: number;
  readonly activeDirectCallPolicies: number;
}

export interface GetOrgTreeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
}

export interface RegisterServiceContractInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly serviceContractId?: ServiceContractId;
  readonly orgId: OrgId;
  readonly capabilityRef: string;
  readonly version: number;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
  readonly requiredGrants: readonly string[];
  readonly dataReturnScope: readonly string[];
  readonly costModel: Record<string, unknown>;
  readonly acceptanceRef?: string | null;
  readonly maintenanceOwnerId?: PrincipalId | null;
}

export interface ServiceContractView {
  readonly serviceContractId: ServiceContractId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId;
  readonly capabilityRef: string;
  readonly version: number;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
  readonly requiredGrants: readonly string[];
  readonly dataReturnScope: readonly string[];
  readonly costModel: Record<string, unknown>;
  readonly acceptanceRef: string | null;
  readonly maintenanceOwnerId: PrincipalId | null;
  readonly status: ServiceContractStatus;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ListServiceContractsFilters {
  readonly orgId?: OrgId;
  readonly capabilityRef?: string;
  readonly status?: ServiceContractStatus;
}

export interface ListServiceContractsInput extends ListServiceContractsFilters {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
}

export interface SetDirectCallPolicyInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly policyId?: string;
  readonly sourceOrgId: OrgId;
  readonly targetOrgId: OrgId;
  readonly capabilityRef: string;
  readonly policyVersion: number;
  readonly permitScope?: string;
  readonly maxCostMicroUsd: MicroUsd;
  readonly active?: boolean;
}

export interface DirectCallPolicyView {
  readonly policyId: string;
  readonly companyId: CompanyId;
  readonly sourceOrgId: OrgId;
  readonly targetOrgId: OrgId;
  readonly capabilityRef: string;
  readonly policyVersion: number;
  readonly permitScope: string;
  readonly maxCostMicroUsd: string;
  readonly active: boolean;
  readonly approvedByPrincipalId: PrincipalId;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

/**
 * Converts a JSON-safe `DirectCallPolicyView` into a `@opc/domain` `DirectCallPolicyRule` (`MicroUsd`).
 */
export function toDirectCallPolicyRule(policy: DirectCallPolicyView): DirectCallPolicyRule {
  return {
    sourceOrgId: policy.sourceOrgId,
    targetOrgId: policy.targetOrgId,
    capabilityRef: policy.capabilityRef,
    permitScope: policy.permitScope,
    active: policy.active,
    maxCostMicroUsd: microUsd(BigInt(policy.maxCostMicroUsd)),
  };
}

export interface AddProjectMembershipInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly membershipId?: string;
  readonly taskId: TaskId;
  readonly principalId: PrincipalId;
  readonly role: string;
}

export interface ProjectMembershipView {
  readonly membershipId: string;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly principalId: PrincipalId;
  readonly role: string;
  readonly active: boolean;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface OrgBlueprintDepartmentOverride {
  readonly mandate?: string;
  readonly policyRef?: string | null;
  readonly ownerPrincipalId?: PrincipalId | null;
  readonly budgetEnvelopeId?: EnvelopeId | null;
}

export interface InstallInitialOrgBlueprintInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly executive?: OrgBlueprintDepartmentOverride;
  readonly media?: OrgBlueprintDepartmentOverride;
  readonly engineering?: OrgBlueprintDepartmentOverride;
  readonly hr?: OrgBlueprintDepartmentOverride;
  readonly finance?: OrgBlueprintDepartmentOverride;
  readonly audit?: OrgBlueprintDepartmentOverride;
  /** Untrusted blueprint template secrets; counted and stripped completely without persistence. */
  readonly sourceSecrets?: Record<string, unknown>;
  /** Untrusted blueprint template grants; counted and stripped completely without inserting grant_record rows. */
  readonly sourceGrants?: readonly unknown[];
}

export interface InstalledOrgBlueprintMap {
  readonly executive: OrgTreeNodeView;
  readonly media: OrgTreeNodeView;
  readonly engineering: OrgTreeNodeView;
  readonly hr: OrgTreeNodeView;
  readonly finance: OrgTreeNodeView;
  readonly audit: OrgTreeNodeView;
}

export interface InstallInitialOrgBlueprintResult {
  readonly companyId: CompanyId;
  readonly rootOrgId: OrgId;
  readonly orgs: InstalledOrgBlueprintMap;
  readonly strippedSecretKeysCount: number;
  readonly strippedSourceGrantsCount: number;
}

interface RawOrganizationRow {
  readonly company_id: string;
  readonly id: string;
  readonly parent_org_id: string | null;
  readonly name: string;
  readonly status: OrgStatus;
  readonly version: string | number;
  readonly owner_principal_id: string | null;
  readonly mandate: string;
  readonly policy_ref: string | null;
  readonly budget_envelope_id: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawServiceContractRow {
  readonly company_id: string;
  readonly id: string;
  readonly org_id: string;
  readonly capability_ref: string;
  readonly version: string | number;
  readonly input_schema_json: unknown;
  readonly output_schema_json: unknown;
  readonly required_grants_json: unknown;
  readonly data_return_scope_json: unknown;
  readonly cost_model_json: unknown;
  readonly acceptance_ref: string | null;
  readonly maintenance_owner_id: string | null;
  readonly status: ServiceContractStatus;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawDirectCallPolicyRow {
  readonly company_id: string;
  readonly id: string;
  readonly source_org_id: string;
  readonly target_org_id: string;
  readonly capability_ref: string;
  readonly policy_version: string | number;
  readonly permit_scope: string;
  readonly max_cost_micro_usd: string | number;
  readonly active: boolean;
  readonly approved_by_principal_id: string;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawProjectMembershipRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly principal_id: string;
  readonly role: string;
  readonly active: boolean;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

type TenantRefTable = 'opc.organization' | 'opc.principal' | 'opc.envelope' | 'opc.task';

interface TenantRefSpec {
  readonly table: TenantRefTable;
  readonly id: string | null | undefined;
  readonly label: string;
}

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

function assertPositivePgInt32(value: number, field: string): number {
  assertPositiveSafeInt(value, field);
  if (value > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds 32-bit integer maximum`, {
      field,
      value,
    });
  }
  return value;
}

function normalizeOptionalMandate(value: string | undefined, fallback = ''): string {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'mandate must be a string');
  }
  return value.trim();
}

function normalizeOptionalNonEmptyText(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertNonEmptyText(value, field);
}

function normalizeStringArray(values: readonly string[], field: string): readonly string[] {
  if (!Array.isArray(values)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  return values.map((entry, idx) => assertNonEmptyText(entry, `${field}[${idx}]`));
}

function normalizePlainJsonRecord(
  value: Record<string, unknown>,
  field: string,
): { readonly object: Record<string, unknown>; readonly json: string } {
  const json = serializeJsonObject(value, field);
  return { object: value, json };
}

function parseJsonRecordColumn(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function parseJsonStringArrayColumn(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function toOrgTreeNode(row: RawOrganizationRow): OrgTreeNode {
  return {
    id: orgId(row.id),
    companyId: companyId(row.company_id),
    parentOrgId: row.parent_org_id !== null ? orgId(row.parent_org_id) : null,
    status: row.status,
  };
}

function mapOrganizationRowWithDepth(row: RawOrganizationRow, depth: number): OrgTreeNodeView {
  return {
    id: orgId(row.id),
    companyId: companyId(row.company_id),
    parentOrgId: row.parent_org_id !== null ? orgId(row.parent_org_id) : null,
    name: row.name,
    status: row.status,
    version: parseSafeIntColumn(row.version, 'organization.version'),
    ownerPrincipalId:
      row.owner_principal_id !== null ? principalId(row.owner_principal_id) : null,
    mandate: row.mandate,
    policyRef: row.policy_ref,
    budgetEnvelopeId:
      row.budget_envelope_id !== null ? envelopeId(row.budget_envelope_id) : null,
    depth,
    createdAtIso: parseTimestampColumn(row.created_at, 'organization.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'organization.updated_at').iso,
  };
}

function mapServiceContractRow(row: RawServiceContractRow): ServiceContractView {
  return {
    serviceContractId: serviceContractId(row.id),
    companyId: companyId(row.company_id),
    orgId: orgId(row.org_id),
    capabilityRef: row.capability_ref,
    version: parseSafeIntColumn(row.version, 'service_contract.version'),
    inputSchema: parseJsonRecordColumn(row.input_schema_json),
    outputSchema: parseJsonRecordColumn(row.output_schema_json),
    requiredGrants: parseJsonStringArrayColumn(row.required_grants_json),
    dataReturnScope: parseJsonStringArrayColumn(row.data_return_scope_json),
    costModel: parseJsonRecordColumn(row.cost_model_json),
    acceptanceRef: row.acceptance_ref,
    maintenanceOwnerId:
      row.maintenance_owner_id !== null ? principalId(row.maintenance_owner_id) : null,
    status: row.status,
    createdAtIso: parseTimestampColumn(row.created_at, 'service_contract.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'service_contract.updated_at').iso,
  };
}

function mapDirectCallPolicyRow(row: RawDirectCallPolicyRow): DirectCallPolicyView {
  return {
    policyId: row.id,
    companyId: companyId(row.company_id),
    sourceOrgId: orgId(row.source_org_id),
    targetOrgId: orgId(row.target_org_id),
    capabilityRef: row.capability_ref,
    policyVersion: parseSafeIntColumn(row.policy_version, 'direct_call_policy.policy_version'),
    permitScope: row.permit_scope,
    maxCostMicroUsd: parseBigIntColumn(
      row.max_cost_micro_usd,
      'direct_call_policy.max_cost_micro_usd',
    ).toString(),
    active: row.active,
    approvedByPrincipalId: principalId(row.approved_by_principal_id),
    createdAtIso: parseTimestampColumn(row.created_at, 'direct_call_policy.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'direct_call_policy.updated_at').iso,
  };
}

function mapProjectMembershipRow(row: RawProjectMembershipRow): ProjectMembershipView {
  return {
    membershipId: row.id,
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    principalId: principalId(row.principal_id),
    role: row.role,
    active: row.active,
    createdAtIso: parseTimestampColumn(row.created_at, 'project_membership.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'project_membership.updated_at').iso,
  };
}

/**
 * Resolves `company_id` values for referenced entity IDs without locking so cross-tenant
 * references trigger opaque `NOT_FOUND_OR_FORBIDDEN` in `@opc/domain` authorization.
 */
async function collectNestedCompanyAuthContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly TenantRefSpec[],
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

async function ensureReferencedEntitiesExistInCompany(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly TenantRefSpec[],
): Promise<void> {
  for (const ref of refs) {
    if (ref.id === undefined || ref.id === null) {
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

/**
 * Acquires canonical `ORDER BY id ASC FOR UPDATE` row locks across all `opc.organization`
 * rows of a company inside a `company_guard`-locked transaction.
 */
async function lockCompanyOrgsInCanonicalOrder(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<readonly RawOrganizationRow[]> {
  const res = await client.query<RawOrganizationRow>(
    `SELECT ${ORGANIZATION_COLUMNS}
     FROM opc.organization
     WHERE company_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [targetCompanyId],
  );
  return res.rows;
}

/**
 * Loads and validates the complete organization tree snapshot for a company inside an active
 * PostgreSQL transaction, ordered canonically (`parent_org_id NULLS FIRST, id ASC`).
 * Intended for reuse by downstream routing and audit modules (Tasks 4 & 7).
 */
export async function getOrgTreeInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<OrgTreeSnapshotView> {
  const validCompanyId = companyId(targetCompanyId);
  const res = await client.query<RawOrganizationRow>(
    `SELECT ${ORGANIZATION_COLUMNS}
     FROM opc.organization
     WHERE company_id = $1
     ORDER BY parent_org_id NULLS FIRST, id ASC`,
    [validCompanyId],
  );

  const snapshot = validateOrgTreeSnapshot(res.rows.map(toOrgTreeNode));
  const nodes = res.rows.map((row) => {
    const nodeId = orgId(row.id);
    const depth = snapshot.depthMap.get(nodeId);
    if (depth === undefined) {
      throw new OpcError('VALIDATION_ERROR', 'Organization node missing computed depth', {
        orgId: nodeId,
      });
    }
    return mapOrganizationRowWithDepth(row, depth);
  });

  return {
    companyId: validCompanyId,
    rootOrgId: snapshot.rootOrgId,
    nodes,
  };
}

/**
 * Lists service contracts for a company inside an active transaction with optional filters.
 */
export async function listServiceContractsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  filters: ListServiceContractsFilters = {},
): Promise<readonly ServiceContractView[]> {
  const validCompanyId = companyId(targetCompanyId);
  const filterOrgId = filters.orgId !== undefined ? orgId(filters.orgId) : undefined;
  const filterCapRef =
    filters.capabilityRef !== undefined
      ? assertNonEmptyText(filters.capabilityRef, 'capabilityRef')
      : undefined;
  if (
    filters.status !== undefined &&
    !SERVICE_CONTRACT_STATUSES.includes(filters.status)
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid service contract status: ${String(filters.status)}`,
    );
  }

  const params: unknown[] = [validCompanyId];
  const conditions: string[] = ['company_id = $1'];
  if (filterOrgId !== undefined) {
    params.push(filterOrgId);
    conditions.push(`org_id = $${params.length}`);
  }
  if (filterCapRef !== undefined) {
    params.push(filterCapRef);
    conditions.push(`capability_ref = $${params.length}`);
  }
  if (filters.status !== undefined) {
    params.push(filters.status);
    conditions.push(`status = $${params.length}`);
  }

  const res = await client.query<RawServiceContractRow>(
    `SELECT ${SERVICE_CONTRACT_COLUMNS}
     FROM opc.service_contract
     WHERE ${conditions.join(' AND ')}
     ORDER BY capability_ref ASC, version DESC, id ASC`,
    params,
  );
  return res.rows.map(mapServiceContractRow);
}

/**
 * Lists active direct call policies for a company inside an active transaction.
 */
export async function listDirectCallPoliciesInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  activeOnly = true,
): Promise<readonly DirectCallPolicyView[]> {
  const validCompanyId = companyId(targetCompanyId);
  const whereClause = activeOnly
    ? 'WHERE company_id = $1 AND active = true'
    : 'WHERE company_id = $1';
  const res = await client.query<RawDirectCallPolicyRow>(
    `SELECT ${DIRECT_CALL_POLICY_COLUMNS}
     FROM opc.direct_call_policy
     ${whereClause}
     ORDER BY source_org_id ASC, target_org_id ASC, capability_ref ASC, policy_version DESC`,
    [validCompanyId],
  );
  return res.rows.map(mapDirectCallPolicyRow);
}

/**
 * Queries the company's complete organization tree (`QueryAuthorizedView`).
 */
export async function getOrgTree(
  bus: CommandBus,
  input: GetOrgTreeInput,
): Promise<CommandExecutionResult<OrgTreeSnapshotView>> {
  return await bus.execute<OrgTreeSnapshotView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: { view: 'GetOrgTree' },
    handler: async (tx) => {
      const tree = await getOrgTreeInTx(tx.client, tx.companyId);
      return {
        result: tree,
        targetType: 'organization',
        targetId: tree.rootOrgId,
        auditSummary: `Read organization tree (${tree.nodes.length} nodes)`,
      };
    },
  });
}

/**
 * Creates a non-root `ACTIVE` organization under an existing `ACTIVE` parent organization (`RouteOrgRequest`).
 * Never allows creating a second root organization (`parentOrgId: null`).
 */
export async function createOrganization(
  bus: CommandBus,
  input: CreateOrganizationInput,
): Promise<CommandExecutionResult<OrgTreeNodeView>> {
  if (input.parentOrgId === null || input.parentOrgId === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'parentOrgId is required; cannot create a second root organization',
    );
  }
  const parentId = orgId(input.parentOrgId);
  const requestedOrgId = input.orgId !== undefined ? orgId(input.orgId) : null;
  if (requestedOrgId !== null && requestedOrgId === parentId) {
    throw new OpcError('VALIDATION_ERROR', 'Organization cannot be its own parent', {
      orgId: requestedOrgId,
    });
  }
  const name = assertNonEmptyText(input.name, 'name');
  const mandate = normalizeOptionalMandate(input.mandate);
  const policyRef = normalizeOptionalNonEmptyText(input.policyRef, 'policyRef');
  const ownerPrincipalId =
    input.ownerPrincipalId !== undefined && input.ownerPrincipalId !== null
      ? principalId(input.ownerPrincipalId)
      : null;
  const budgetEnvelopeId =
    input.budgetEnvelopeId !== undefined && input.budgetEnvelopeId !== null
      ? envelopeId(input.budgetEnvelopeId)
      : null;

  return await bus.execute<OrgTreeNodeView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'create_organization',
      orgId: requestedOrgId,
      parentOrgId: parentId,
      name,
      mandate,
      policyRef,
      ownerPrincipalId,
      budgetEnvelopeId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: parentId, label: 'Parent organization' },
        { table: 'opc.principal', id: ownerPrincipalId, label: 'Owner principal' },
        { table: 'opc.envelope', id: budgetEnvelopeId, label: 'Budget envelope' },
      ]),
    handler: async (tx) => {
      const targetOrgId = requestedOrgId ?? orgId(randomUUID());
      const lockedOrgs = await lockCompanyOrgsInCanonicalOrder(tx.client, tx.companyId);
      const parentRow = lockedOrgs.find((row) => row.id === parentId);
      if (parentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Parent organization not found or access denied');
      }
      if (parentRow.status !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot create child organization under ${parentRow.status} parent ${parentId}`,
          { parentOrgId: parentId, parentStatus: parentRow.status },
        );
      }

      if (requestedOrgId !== null) {
        const dupRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.organization WHERE id = $1',
          [targetOrgId],
        );
        if (dupRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Organization ID already exists', {
            orgId: targetOrgId,
          });
        }
      }

      await ensureReferencedEntitiesExistInCompany(tx.client, tx.companyId, [
        { table: 'opc.principal', id: ownerPrincipalId, label: 'Owner principal' },
        { table: 'opc.envelope', id: budgetEnvelopeId, label: 'Budget envelope' },
      ]);

      const simulatedNodes: OrgTreeNode[] = [
        ...lockedOrgs.map(toOrgTreeNode),
        {
          id: targetOrgId,
          companyId: tx.companyId,
          parentOrgId: parentId,
          status: 'ACTIVE',
        },
      ];
      const snapshot = validateOrgTreeSnapshot(simulatedNodes);
      const depth = snapshot.depthMap.get(targetOrgId)!;

      const insertedRes = await tx.client.query<RawOrganizationRow>(
        `INSERT INTO opc.organization (
           company_id, id, parent_org_id, name, status, version,
           owner_principal_id, mandate, policy_ref, budget_envelope_id
         ) VALUES ($1, $2, $3, $4, 'ACTIVE', 1, $5, $6, $7, $8)
         RETURNING ${ORGANIZATION_COLUMNS}`,
        [
          tx.companyId,
          targetOrgId,
          parentId,
          name,
          ownerPrincipalId,
          mandate,
          policyRef,
          budgetEnvelopeId,
        ],
      );
      const view = mapOrganizationRowWithDepth(insertedRes.rows[0]!, depth);

      return {
        result: view,
        targetType: 'organization',
        targetId: view.id,
        auditSummary: `Created organization "${name}" under ${parentId}`,
        events: [
          {
            eventType: 'org.created',
            aggregateType: 'organization',
            aggregateId: view.id,
            correlationKey: view.id,
            payload: {
              orgId: view.id,
              parentOrgId: view.parentOrgId,
              name: view.name,
              status: view.status,
              version: view.version,
              depth: view.depth,
              ownerPrincipalId: view.ownerPrincipalId,
              policyRef: view.policyRef,
              budgetEnvelopeId: view.budgetEnvelopeId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Concurrency-safe organization reparenting (`RouteOrgRequest`).
 * Locks `company_guard` -> all company `opc.organization` rows in ascending `id` order,
 * checks CAS `expectedVersion`, enforces `ACTIVE` status, and validates single-root acyclicity
 * via `validateOrgTreeSnapshot` before persisting.
 */
export async function reparentOrganization(
  bus: CommandBus,
  input: ReparentOrganizationInput,
): Promise<CommandExecutionResult<ReparentOrganizationResult>> {
  const targetOrgId = orgId(input.targetOrgId);
  if (input.newParentOrgId === null || input.newParentOrgId === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'newParentOrgId must be a valid OrgId; cannot reparent to null root',
    );
  }
  const newParentOrgId = orgId(input.newParentOrgId);
  if (targetOrgId === newParentOrgId) {
    throw new OpcError('VALIDATION_ERROR', 'Organization cannot be reparented to itself', {
      orgId: targetOrgId,
    });
  }
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');

  return await bus.execute<ReparentOrganizationResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'reparent_organization',
      targetOrgId,
      newParentOrgId,
      expectedVersion,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: targetOrgId, label: 'Target organization' },
        { table: 'opc.organization', id: newParentOrgId, label: 'New parent organization' },
      ]),
    handler: async (tx) => {
      const lockedOrgs = await lockCompanyOrgsInCanonicalOrder(tx.client, tx.companyId);
      const targetRow = lockedOrgs.find((row) => row.id === targetOrgId);
      const newParentRow = lockedOrgs.find((row) => row.id === newParentOrgId);

      if (targetRow === undefined || newParentRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
      }

      if (targetRow.parent_org_id === null) {
        throw new OpcError('VALIDATION_ERROR', 'Cannot reparent root organization', {
          orgId: targetOrgId,
        });
      }

      if (targetRow.status !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot reparent ${targetRow.status} organization ${targetOrgId}`,
          { orgId: targetOrgId, status: targetRow.status },
        );
      }

      if (newParentRow.status !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot reparent under ${newParentRow.status} parent organization ${newParentOrgId}`,
          { newParentOrgId, status: newParentRow.status },
        );
      }

      const actualVersion = parseSafeIntColumn(targetRow.version, 'organization.version');
      if (actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Organization version mismatch on reparent', {
          orgId: targetOrgId,
          expectedVersion,
          actualVersion,
        });
      }

      const previousParentOrgId = orgId(targetRow.parent_org_id);
      const simulatedNodes = lockedOrgs.map((row) => {
        const node = toOrgTreeNode(row);
        return node.id === targetOrgId ? { ...node, parentOrgId: newParentOrgId } : node;
      });
      const snapshot = validateOrgTreeSnapshot(simulatedNodes);
      const nextDepth = snapshot.depthMap.get(targetOrgId)!;

      const updatedRes = await tx.client.query<RawOrganizationRow>(
        `UPDATE opc.organization
         SET parent_org_id = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING ${ORGANIZATION_COLUMNS}`,
        [tx.companyId, targetOrgId, newParentOrgId, expectedVersion],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Organization reparent CAS update conflicted');
      }

      const view = mapOrganizationRowWithDepth(updatedRow, nextDepth);
      const result: ReparentOrganizationResult = {
        ...view,
        previousParentOrgId,
        newParentOrgId,
      };

      return {
        result,
        targetType: 'organization',
        targetId: view.id,
        auditSummary: `Reparented organization ${targetOrgId} from ${previousParentOrgId} to ${newParentOrgId}`,
        events: [
          {
            eventType: 'org.reparented',
            aggregateType: 'organization',
            aggregateId: view.id,
            correlationKey: view.id,
            payload: {
              orgId: view.id,
              previousParentOrgId,
              newParentOrgId,
              version: view.version,
              depth: view.depth,
            },
          },
        ],
      };
    },
  });
}

async function collectRetirementBlockers(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetOrgId: OrgId,
  lockedOrgs: readonly RawOrganizationRow[],
): Promise<OrganizationRetirementBlockers> {
  const childOrgs = lockedOrgs.filter(
    (row) => row.parent_org_id === targetOrgId && row.status !== 'RETIRED',
  ).length;

  const openTasksRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(DISTINCT t.id) AS cnt
     FROM opc.task t
     WHERE t.company_id = $1
       AND t.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
       AND (
         t.org_id = $2
         OR EXISTS (
           SELECT 1
           FROM opc.principal p
           WHERE p.company_id = t.company_id
             AND p.id = COALESCE(t.owner_principal_id, t.created_by_principal_id)
             AND p.org_id = $2
         )
         OR EXISTS (
           SELECT 1
           FROM opc.step s
           JOIN opc.principal sp
             ON sp.company_id = s.company_id
            AND sp.id = s.assigned_principal_id
           WHERE s.company_id = t.company_id
             AND s.task_id = t.id
             AND s.status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST')
             AND sp.org_id = $2
         )
       )`,
    [targetCompanyId, targetOrgId],
  );
  const openTasks = parseSafeIntColumn(openTasksRes.rows[0]?.cnt ?? 0, 'retirement.openTasks');

  const activeContractsRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(*) AS cnt
     FROM opc.service_contract
     WHERE company_id = $1
       AND org_id = $2
       AND status <> 'RETIRED'`,
    [targetCompanyId, targetOrgId],
  );
  const activeContracts = parseSafeIntColumn(
    activeContractsRes.rows[0]?.cnt ?? 0,
    'retirement.activeContracts',
  );

  const nonRetiredAgentsRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(*) AS cnt
     FROM opc.principal
     WHERE company_id = $1
       AND org_id = $2
       AND kind = 'agent'
       AND agent_lifecycle <> 'RETIRED'`,
    [targetCompanyId, targetOrgId],
  );
  const nonRetiredAgents = parseSafeIntColumn(
    nonRetiredAgentsRes.rows[0]?.cnt ?? 0,
    'retirement.nonRetiredAgents',
  );

  const activeDcpRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(*) AS cnt
     FROM opc.direct_call_policy
     WHERE company_id = $1
       AND active = true
       AND (source_org_id = $2 OR target_org_id = $2)`,
    [targetCompanyId, targetOrgId],
  );
  const activeDirectCallPolicies = parseSafeIntColumn(
    activeDcpRes.rows[0]?.cnt ?? 0,
    'retirement.activeDirectCallPolicies',
  );

  return {
    childOrgs,
    openTasks,
    activeContracts,
    nonRetiredAgents,
    activeDirectCallPolicies,
  };
}

/**
 * Transitions an organization's lifecycle (`ACTIVE <-> SUSPENDED`, `SUSPENDED -> RETIRED`)
 * with CAS `expectedVersion`, root protection, and active-obligation blocker checks (`RouteOrgRequest`).
 */
export async function transitionOrganizationStatus(
  bus: CommandBus,
  input: TransitionOrganizationStatusInput,
): Promise<CommandExecutionResult<TransitionOrganizationStatusResult>> {
  const targetOrgId = orgId(input.orgId);
  if (!ORG_STATUSES.includes(input.targetStatus)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid targetStatus: ${String(input.targetStatus)}`);
  }
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const reason = normalizeOptionalNonEmptyText(input.reason, 'reason');

  return await bus.execute<TransitionOrganizationStatusResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'transition_organization_status',
      orgId: targetOrgId,
      targetStatus: input.targetStatus,
      expectedVersion,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: targetOrgId, label: 'Organization' },
      ]),
    handler: async (tx) => {
      const lockedOrgs = await lockCompanyOrgsInCanonicalOrder(tx.client, tx.companyId);
      const targetRow = lockedOrgs.find((row) => row.id === targetOrgId);
      if (targetRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
      }

      const actualVersion = parseSafeIntColumn(targetRow.version, 'organization.version');
      if (actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Organization version mismatch', {
          orgId: targetOrgId,
          expectedVersion,
          actualVersion,
        });
      }

      if (targetRow.parent_org_id === null && input.targetStatus !== 'ACTIVE') {
        throw new OpcError('VALIDATION_ERROR', 'Cannot suspend or retire root organization', {
          orgId: targetOrgId,
          targetStatus: input.targetStatus,
        });
      }

      const fromStatus = targetRow.status;
      assertOrgStatusTransition(fromStatus, input.targetStatus);

      if (input.targetStatus === 'ACTIVE' && targetRow.parent_org_id !== null) {
        const parentRow = lockedOrgs.find((row) => row.id === targetRow.parent_org_id);
        if (parentRow === undefined || parentRow.status !== 'ACTIVE') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot activate organization while parent organization is not ACTIVE',
            {
              orgId: targetOrgId,
              parentOrgId: targetRow.parent_org_id,
              parentStatus: parentRow?.status ?? null,
            },
          );
        }
      }

      if (input.targetStatus === 'RETIRED') {
        const blockers = await collectRetirementBlockers(
          tx.client,
          tx.companyId,
          targetOrgId,
          lockedOrgs,
        );
        const totalBlockers =
          blockers.childOrgs +
          blockers.openTasks +
          blockers.activeContracts +
          blockers.nonRetiredAgents +
          blockers.activeDirectCallPolicies;
        if (totalBlockers > 0) {
          throw new OpcError('CONFLICT_CAS', 'Cannot retire organization with active obligations', {
            orgId: targetOrgId,
            blockers,
          });
        }
      }

      const snapshot = validateOrgTreeSnapshot(lockedOrgs.map(toOrgTreeNode));
      const depth = snapshot.depthMap.get(targetOrgId)!;

      const updatedRes = await tx.client.query<RawOrganizationRow>(
        `UPDATE opc.organization
         SET status = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING ${ORGANIZATION_COLUMNS}`,
        [tx.companyId, targetOrgId, input.targetStatus, expectedVersion],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Organization status CAS update conflicted');
      }

      const view = mapOrganizationRowWithDepth(updatedRow, depth);
      const result: TransitionOrganizationStatusResult = {
        ...view,
        fromStatus,
      };

      return {
        result,
        targetType: 'organization',
        targetId: view.id,
        auditSummary: `Transitioned organization ${targetOrgId} from ${fromStatus} to ${input.targetStatus}`,
        ...(reason !== null ? { auditMetadata: { reason } } : {}),
        events: [
          {
            eventType: 'org.status_changed',
            aggregateType: 'organization',
            aggregateId: view.id,
            correlationKey: view.id,
            payload: {
              orgId: view.id,
              fromStatus,
              status: view.status,
              version: view.version,
              ...(reason !== null ? { reason } : {}),
            },
          },
        ],
      };
    },
  });
}

/**
 * Registers a versioned service contract in `opc.service_contract` (`PublishCapability`).
 */
export async function registerServiceContract(
  bus: CommandBus,
  input: RegisterServiceContractInput,
): Promise<CommandExecutionResult<ServiceContractView>> {
  const requestedContractId =
    input.serviceContractId !== undefined
      ? serviceContractId(input.serviceContractId)
      : null;
  const targetOrgId = orgId(input.orgId);
  const capabilityRef = assertNonEmptyText(input.capabilityRef, 'capabilityRef');
  const version = assertPositivePgInt32(input.version, 'version');
  const inputSchema = normalizePlainJsonRecord(input.inputSchema, 'inputSchema');
  const outputSchema = normalizePlainJsonRecord(input.outputSchema, 'outputSchema');
  const costModel = normalizePlainJsonRecord(input.costModel, 'costModel');
  const requiredGrants = normalizeStringArray(input.requiredGrants, 'requiredGrants');
  const dataReturnScope = normalizeStringArray(input.dataReturnScope, 'dataReturnScope');
  const acceptanceRef = normalizeOptionalNonEmptyText(input.acceptanceRef, 'acceptanceRef');
  const maintenanceOwnerId =
    input.maintenanceOwnerId !== undefined && input.maintenanceOwnerId !== null
      ? principalId(input.maintenanceOwnerId)
      : null;

  return await bus.execute<ServiceContractView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_service_contract',
      serviceContractId: requestedContractId,
      orgId: targetOrgId,
      capabilityRef,
      version,
      inputSchema: inputSchema.object,
      outputSchema: outputSchema.object,
      requiredGrants,
      dataReturnScope,
      costModel: costModel.object,
      acceptanceRef,
      maintenanceOwnerId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: targetOrgId, label: 'Organization' },
        { table: 'opc.principal', id: maintenanceOwnerId, label: 'Maintenance owner principal' },
      ]),
    handler: async (tx) => {
      const contractId = requestedContractId ?? serviceContractId(randomUUID());
      const lockedOrgs = await lockCompanyOrgsInCanonicalOrder(tx.client, tx.companyId);
      const targetOrg = lockedOrgs.find((row) => row.id === targetOrgId);
      if (targetOrg === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
      }
      if (targetOrg.status !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot register service contract on ${targetOrg.status} organization ${targetOrgId}`,
          { orgId: targetOrgId, status: targetOrg.status },
        );
      }

      await ensureReferencedEntitiesExistInCompany(tx.client, tx.companyId, [
        { table: 'opc.principal', id: maintenanceOwnerId, label: 'Maintenance owner principal' },
      ]);

      const dupCapRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id FROM opc.service_contract
         WHERE company_id = $1 AND capability_ref = $2 AND version = $3`,
        [tx.companyId, capabilityRef, version],
      );
      if (dupCapRes.rows.length > 0) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Service contract ${capabilityRef}@v${version} already exists`,
          { capabilityRef, version },
        );
      }

      if (requestedContractId !== null) {
        const dupIdRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.service_contract WHERE id = $1',
          [contractId],
        );
        if (dupIdRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Service contract ID already exists', {
            serviceContractId: contractId,
          });
        }
      }

      const insertedRes = await tx.client.query<RawServiceContractRow>(
        `INSERT INTO opc.service_contract (
           company_id, id, org_id, capability_ref, version,
           input_schema_json, output_schema_json, required_grants_json,
           data_return_scope_json, cost_model_json, acceptance_ref,
           maintenance_owner_id, status
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6::jsonb, $7::jsonb, $8::jsonb,
           $9::jsonb, $10::jsonb, $11,
           $12, 'ACTIVE'
         )
         RETURNING ${SERVICE_CONTRACT_COLUMNS}`,
        [
          tx.companyId,
          contractId,
          targetOrgId,
          capabilityRef,
          version,
          inputSchema.json,
          outputSchema.json,
          canonicalizeJson(requiredGrants),
          canonicalizeJson(dataReturnScope),
          costModel.json,
          acceptanceRef,
          maintenanceOwnerId,
        ],
      );
      const view = mapServiceContractRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'service_contract',
        targetId: view.serviceContractId,
        auditSummary: `Registered service contract ${capabilityRef}@v${version} for org ${targetOrgId}`,
        events: [
          {
            eventType: 'org.service_contract.registered',
            aggregateType: 'service_contract',
            aggregateId: view.serviceContractId,
            correlationKey: view.orgId,
            payload: {
              serviceContractId: view.serviceContractId,
              orgId: view.orgId,
              capabilityRef: view.capabilityRef,
              version: view.version,
              status: view.status,
              requiredGrants: view.requiredGrants,
              dataReturnScope: view.dataReturnScope,
            },
          },
        ],
      };
    },
  });
}

/**
 * Lists company `opc.service_contract` records with optional filtering (`QueryAuthorizedView`).
 */
export async function listServiceContracts(
  bus: CommandBus,
  input: ListServiceContractsInput,
): Promise<CommandExecutionResult<readonly ServiceContractView[]>> {
  const filterOrgId = input.orgId !== undefined ? orgId(input.orgId) : undefined;
  const filterCapRef =
    input.capabilityRef !== undefined
      ? assertNonEmptyText(input.capabilityRef, 'capabilityRef')
      : undefined;
  if (input.status !== undefined && !SERVICE_CONTRACT_STATUSES.includes(input.status)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid service contract status: ${String(input.status)}`,
    );
  }

  return await bus.execute<readonly ServiceContractView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListServiceContracts',
      orgId: filterOrgId ?? null,
      capabilityRef: filterCapRef ?? null,
      status: input.status ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: filterOrgId, label: 'Organization' },
      ]),
    handler: async (tx) => {
      const contracts = await listServiceContractsInTx(tx.client, tx.companyId, {
        ...(filterOrgId !== undefined ? { orgId: filterOrgId } : {}),
        ...(filterCapRef !== undefined ? { capabilityRef: filterCapRef } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      });
      return {
        result: contracts,
        targetType: 'service_contract',
        targetId: filterOrgId ?? tx.companyId,
        auditSummary: `Listed ${contracts.length} service contract(s)`,
      };
    },
  });
}

/**
 * Configures or updates an explicit cross-org direct call policy (`RouteOrgRequest`).
 * Activating a policy version atomically deactivates any prior active row for the same
 * `(company_id, source_org_id, target_org_id, capability_ref)` inside `company_guard` tx.
 */
export async function setDirectCallPolicy(
  bus: CommandBus,
  input: SetDirectCallPolicyInput,
): Promise<CommandExecutionResult<DirectCallPolicyView>> {
  const requestedPolicyId =
    input.policyId !== undefined ? assertUuidString(input.policyId, 'policyId') : null;
  const sourceOrgId = orgId(input.sourceOrgId);
  const targetOrgId = orgId(input.targetOrgId);
  if (sourceOrgId === targetOrgId) {
    throw new OpcError('VALIDATION_ERROR', 'sourceOrgId and targetOrgId must be distinct', {
      sourceOrgId,
      targetOrgId,
    });
  }
  const capabilityRef = assertNonEmptyText(input.capabilityRef, 'capabilityRef');
  const policyVersion = assertPositivePgInt32(input.policyVersion, 'policyVersion');
  const permitScope = assertNonEmptyText(input.permitScope ?? '*', 'permitScope');
  const maxCost = nonNegativeMicroUsd(input.maxCostMicroUsd);
  const active = input.active !== undefined ? input.active : true;
  if (typeof active !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'active must be a boolean');
  }

  return await bus.execute<DirectCallPolicyView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'set_direct_call_policy',
      policyId: requestedPolicyId,
      sourceOrgId,
      targetOrgId,
      capabilityRef,
      policyVersion,
      permitScope,
      maxCostMicroUsd: maxCost.toString(),
      active,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: sourceOrgId, label: 'Source organization' },
        { table: 'opc.organization', id: targetOrgId, label: 'Target organization' },
      ]),
    handler: async (tx) => {
      const policyId = requestedPolicyId ?? randomUUID();
      const lockedOrgs = await lockCompanyOrgsInCanonicalOrder(tx.client, tx.companyId);
      const sourceOrg = lockedOrgs.find((row) => row.id === sourceOrgId);
      const targetOrg = lockedOrgs.find((row) => row.id === targetOrgId);
      if (sourceOrg === undefined || targetOrg === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
      }

      if (active) {
        if (sourceOrg.status !== 'ACTIVE' || targetOrg.status !== 'ACTIVE') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Both sourceOrgId and targetOrgId must be ACTIVE to activate a direct call policy',
            {
              sourceOrgId,
              sourceStatus: sourceOrg.status,
              targetOrgId,
              targetStatus: targetOrg.status,
            },
          );
        }
      } else if (sourceOrg.status === 'RETIRED' || targetOrg.status === 'RETIRED') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot modify direct call policy for a RETIRED organization',
          {
            sourceOrgId,
            sourceStatus: sourceOrg.status,
            targetOrgId,
            targetStatus: targetOrg.status,
          },
        );
      }

      // Lock existing policy rows for this route tuple in canonical ascending id order.
      await tx.client.query(
        `SELECT id
         FROM opc.direct_call_policy
         WHERE company_id = $1
           AND source_org_id = $2
           AND target_org_id = $3
           AND capability_ref = $4
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, sourceOrgId, targetOrgId, capabilityRef],
      );

      if (requestedPolicyId !== null) {
        const collisionRes = await tx.client.query<{
          readonly company_id: string;
          readonly source_org_id: string;
          readonly target_org_id: string;
          readonly capability_ref: string;
          readonly policy_version: number;
        }>(
          `SELECT company_id, source_org_id, target_org_id, capability_ref, policy_version
           FROM opc.direct_call_policy
           WHERE id = $1`,
          [policyId],
        );
        const existingById = collisionRes.rows[0];
        if (
          existingById !== undefined &&
          (existingById.company_id !== tx.companyId ||
            existingById.source_org_id !== sourceOrgId ||
            existingById.target_org_id !== targetOrgId ||
            existingById.capability_ref !== capabilityRef ||
            existingById.policy_version !== policyVersion)
        ) {
          throw new OpcError('CONFLICT_CAS', 'Direct call policy ID already exists', { policyId });
        }
      }

      if (active) {
        await tx.client.query(
          `UPDATE opc.direct_call_policy
           SET active = false,
               updated_at = clock_timestamp()
           WHERE company_id = $1
             AND source_org_id = $2
             AND target_org_id = $3
             AND capability_ref = $4
             AND active = true`,
          [tx.companyId, sourceOrgId, targetOrgId, capabilityRef],
        );
      }

      const upsertedRes = await tx.client.query<RawDirectCallPolicyRow>(
        `INSERT INTO opc.direct_call_policy (
           company_id, id, source_org_id, target_org_id, capability_ref,
           policy_version, permit_scope, max_cost_micro_usd, active, approved_by_principal_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (company_id, source_org_id, target_org_id, capability_ref, policy_version)
         DO UPDATE SET
           permit_scope = EXCLUDED.permit_scope,
           max_cost_micro_usd = EXCLUDED.max_cost_micro_usd,
           active = EXCLUDED.active,
           approved_by_principal_id = EXCLUDED.approved_by_principal_id,
           updated_at = clock_timestamp()
         RETURNING ${DIRECT_CALL_POLICY_COLUMNS}`,
        [
          tx.companyId,
          policyId,
          sourceOrgId,
          targetOrgId,
          capabilityRef,
          policyVersion,
          permitScope,
          maxCost.toString(),
          active,
          tx.actor.principalId,
        ],
      );

      const view = mapDirectCallPolicyRow(upsertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'direct_call_policy',
        targetId: view.policyId,
        auditSummary: `Set direct call policy ${sourceOrgId} -> ${targetOrgId} (${capabilityRef}@v${policyVersion}, active=${active})`,
        events: [
          {
            eventType: 'org.direct_call_policy.updated',
            aggregateType: 'direct_call_policy',
            aggregateId: view.policyId,
            correlationKey: `${sourceOrgId}:${targetOrgId}`,
            payload: {
              policyId: view.policyId,
              sourceOrgId: view.sourceOrgId,
              targetOrgId: view.targetOrgId,
              capabilityRef: view.capabilityRef,
              policyVersion: view.policyVersion,
              permitScope: view.permitScope,
              maxCostMicroUsd: view.maxCostMicroUsd,
              active: view.active,
              approvedByPrincipalId: view.approvedByPrincipalId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Adds a matrix project membership row in `opc.project_membership` (`RouteOrgRequest`).
 * Strictly NEVER inserts any row into `opc.grant_record` — authorization stays governed solely by
 * explicit capability grants.
 */
export async function addProjectMembership(
  bus: CommandBus,
  input: AddProjectMembershipInput,
): Promise<CommandExecutionResult<ProjectMembershipView>> {
  const requestedMembershipId =
    input.membershipId !== undefined
      ? assertUuidString(input.membershipId, 'membershipId')
      : null;
  const targetTaskId = taskId(input.taskId);
  const memberPrincipalId = principalId(input.principalId);
  const role = assertNonEmptyText(input.role, 'role');

  return await bus.execute<ProjectMembershipView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'add_project_membership',
      membershipId: requestedMembershipId,
      taskId: targetTaskId,
      principalId: memberPrincipalId,
      role,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId, label: 'Task' },
        { table: 'opc.principal', id: memberPrincipalId, label: 'Principal' },
      ]),
    handler: async (tx) => {
      const membershipId = requestedMembershipId ?? randomUUID();
      await ensureReferencedEntitiesExistInCompany(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId, label: 'Task' },
        { table: 'opc.principal', id: memberPrincipalId, label: 'Principal' },
      ]);

      const dupActiveRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id FROM opc.project_membership
         WHERE company_id = $1
           AND task_id = $2
           AND principal_id = $3
           AND role = $4
           AND active = true`,
        [tx.companyId, targetTaskId, memberPrincipalId, role],
      );
      if (dupActiveRes.rows.length > 0) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Active project membership already exists for task, principal, and role',
          { taskId: targetTaskId, principalId: memberPrincipalId, role },
        );
      }

      if (requestedMembershipId !== null) {
        const dupIdRes = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.project_membership WHERE id = $1',
          [membershipId],
        );
        if (dupIdRes.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Project membership ID already exists', {
            membershipId,
          });
        }
      }

      const insertedRes = await tx.client.query<RawProjectMembershipRow>(
        `INSERT INTO opc.project_membership (
           company_id, id, task_id, principal_id, role, active
         ) VALUES ($1, $2, $3, $4, $5, true)
         RETURNING ${PROJECT_MEMBERSHIP_COLUMNS}`,
        [tx.companyId, membershipId, targetTaskId, memberPrincipalId, role],
      );
      const view = mapProjectMembershipRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'project_membership',
        targetId: view.membershipId,
        auditSummary: `Added project membership role "${role}" for ${memberPrincipalId} on task ${targetTaskId}`,
        events: [
          {
            eventType: 'org.project_membership.added',
            aggregateType: 'project_membership',
            aggregateId: view.membershipId,
            correlationKey: view.taskId,
            payload: {
              membershipId: view.membershipId,
              taskId: view.taskId,
              principalId: view.principalId,
              role: view.role,
              active: view.active,
            },
          },
        ],
      };
    },
  });
}

interface NormalizedDepartmentOverride {
  readonly mandate?: string;
  readonly policyRef?: string | null;
  readonly ownerPrincipalId?: PrincipalId | null;
  readonly budgetEnvelopeId?: EnvelopeId | null;
}

function assertPlainObject(value: unknown, label: string): void {
  if (!isPlainRecord(value)) {
    throw new OpcError('VALIDATION_ERROR', `${label} must be a plain object`);
  }
}

function normalizeBlueprintOverride(
  override: OrgBlueprintDepartmentOverride | undefined,
  label: string,
): NormalizedDepartmentOverride {
  if (override === undefined) {
    return {};
  }
  assertPlainObject(override, `${label} blueprint override`);
  const result: {
    mandate?: string;
    policyRef?: string | null;
    ownerPrincipalId?: PrincipalId | null;
    budgetEnvelopeId?: EnvelopeId | null;
  } = {};

  if (override.mandate !== undefined) {
    result.mandate = normalizeOptionalMandate(override.mandate);
  }
  if (override.policyRef !== undefined) {
    result.policyRef = normalizeOptionalNonEmptyText(override.policyRef, `${label}.policyRef`);
  }
  if (override.ownerPrincipalId !== undefined) {
    result.ownerPrincipalId =
      override.ownerPrincipalId !== null ? principalId(override.ownerPrincipalId) : null;
  }
  if (override.budgetEnvelopeId !== undefined) {
    result.budgetEnvelopeId =
      override.budgetEnvelopeId !== null ? envelopeId(override.budgetEnvelopeId) : null;
  }
  return result;
}

async function maybeUpdateOrgBlueprintDetails(
  client: PoolClient,
  targetCompanyId: CompanyId,
  existing: RawOrganizationRow,
  targetName: string,
  nextMandate: string,
  nextPolicyRef: string | null,
  nextOwnerId: string | null,
  nextEnvelopeId: string | null,
): Promise<RawOrganizationRow> {
  const needsUpdate =
    existing.name !== targetName ||
    existing.mandate !== nextMandate ||
    existing.policy_ref !== nextPolicyRef ||
    existing.owner_principal_id !== nextOwnerId ||
    existing.budget_envelope_id !== nextEnvelopeId;

  if (!needsUpdate) {
    return existing;
  }

  const updatedRes = await client.query<RawOrganizationRow>(
    `UPDATE opc.organization
     SET name = $3,
         mandate = $4,
         policy_ref = $5,
         owner_principal_id = $6,
         budget_envelope_id = $7,
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2
     RETURNING ${ORGANIZATION_COLUMNS}`,
    [
      targetCompanyId,
      existing.id,
      targetName,
      nextMandate,
      nextPolicyRef,
      nextOwnerId,
      nextEnvelopeId,
    ],
  );
  return updatedRes.rows[0]!;
}

/**
 * Atomically installs the canonical M2 6-department organization hierarchy (`Executive` root +
 * `Media`, `Engineering`, `HR`, `Finance`, `Audit` children) via `RouteOrgRequest`.
 * Strips 100% of any untrusted `sourceSecrets` / `sourceGrants` without persisting secret values
 * or auto-issuing `opc.grant_record` rows.
 */
export async function installInitialOrgBlueprint(
  bus: CommandBus,
  input: InstallInitialOrgBlueprintInput,
): Promise<CommandExecutionResult<InstallInitialOrgBlueprintResult>> {
  let strippedSecretKeysCount = 0;
  let sourceSecretsDigest: string | null = null;
  if (input.sourceSecrets !== undefined) {
    if (!isPlainRecord(input.sourceSecrets)) {
      throw new OpcError('VALIDATION_ERROR', 'sourceSecrets must be a plain object when provided');
    }
    strippedSecretKeysCount = Object.keys(input.sourceSecrets).length;
    sourceSecretsDigest = sha256Hex(canonicalizeJson(input.sourceSecrets));
  }

  let strippedSourceGrantsCount = 0;
  let sourceGrantsDigest: string | null = null;
  if (input.sourceGrants !== undefined) {
    if (!Array.isArray(input.sourceGrants)) {
      throw new OpcError('VALIDATION_ERROR', 'sourceGrants must be an array when provided');
    }
    strippedSourceGrantsCount = input.sourceGrants.length;
    sourceGrantsDigest = sha256Hex(canonicalizeJson(input.sourceGrants));
  }

  const overrides = {
    executive: normalizeBlueprintOverride(input.executive, 'executive'),
    media: normalizeBlueprintOverride(input.media, 'media'),
    engineering: normalizeBlueprintOverride(input.engineering, 'engineering'),
    hr: normalizeBlueprintOverride(input.hr, 'hr'),
    finance: normalizeBlueprintOverride(input.finance, 'finance'),
    audit: normalizeBlueprintOverride(input.audit, 'audit'),
  };

  const refSpecs: TenantRefSpec[] = [];
  for (const [deptKey, override] of Object.entries(overrides)) {
    if (override.ownerPrincipalId !== undefined && override.ownerPrincipalId !== null) {
      refSpecs.push({
        table: 'opc.principal',
        id: override.ownerPrincipalId,
        label: `${deptKey}.ownerPrincipalId`,
      });
    }
    if (override.budgetEnvelopeId !== undefined && override.budgetEnvelopeId !== null) {
      refSpecs.push({
        table: 'opc.envelope',
        id: override.budgetEnvelopeId,
        label: `${deptKey}.budgetEnvelopeId`,
      });
    }
  }

  return await bus.execute<InstallInitialOrgBlueprintResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'install_initial_org_blueprint',
      overrides,
      strippedSecretKeysCount,
      strippedSourceGrantsCount,
      sourceSecretsDigest,
      sourceGrantsDigest,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, refSpecs),
    handler: async (tx) => {
      const lockedOrgs = await lockCompanyOrgsInCanonicalOrder(tx.client, tx.companyId);
      await ensureReferencedEntitiesExistInCompany(tx.client, tx.companyId, refSpecs);

      const rootRow = lockedOrgs.find((row) => row.parent_org_id === null);
      if (rootRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Root organization not found for company');
      }
      if (rootRow.status !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Root organization must be ACTIVE to install blueprint (found ${rootRow.status})`,
          { rootOrgId: rootRow.id, status: rootRow.status },
        );
      }

      const execOverride = overrides.executive;
      const executiveRow = await maybeUpdateOrgBlueprintDetails(
        tx.client,
        tx.companyId,
        rootRow,
        'Executive',
        execOverride.mandate !== undefined
          ? execOverride.mandate
          : rootRow.mandate.length > 0
            ? rootRow.mandate
            : EXECUTIVE_DEFAULT_MANDATE,
        execOverride.policyRef !== undefined ? execOverride.policyRef : rootRow.policy_ref,
        execOverride.ownerPrincipalId !== undefined
          ? execOverride.ownerPrincipalId
          : rootRow.owner_principal_id,
        execOverride.budgetEnvelopeId !== undefined
          ? execOverride.budgetEnvelopeId
          : rootRow.budget_envelope_id,
      );

      const departmentRowsByKey = new Map<
        (typeof M2_BLUEPRINT_DEPARTMENTS)[number]['key'],
        RawOrganizationRow
      >();

      let createdCount = 0;
      const allRowsAfterInstall: RawOrganizationRow[] = [
        executiveRow,
        ...lockedOrgs.filter((r) => r.id !== executiveRow.id),
      ];

      for (const dept of M2_BLUEPRINT_DEPARTMENTS) {
        const override = overrides[dept.key];
        const existingChild = lockedOrgs.find(
          (row) => row.parent_org_id === executiveRow.id && row.name === dept.name,
        );

        if (existingChild !== undefined) {
          if (existingChild.status !== 'ACTIVE') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Existing blueprint department "${dept.name}" is ${existingChild.status}, expected ACTIVE`,
              { orgId: existingChild.id, status: existingChild.status },
            );
          }

          const resolvedDept = await maybeUpdateOrgBlueprintDetails(
            tx.client,
            tx.companyId,
            existingChild,
            dept.name,
            override.mandate !== undefined ? override.mandate : existingChild.mandate,
            override.policyRef !== undefined ? override.policyRef : existingChild.policy_ref,
            override.ownerPrincipalId !== undefined
              ? override.ownerPrincipalId
              : existingChild.owner_principal_id,
            override.budgetEnvelopeId !== undefined
              ? override.budgetEnvelopeId
              : existingChild.budget_envelope_id,
          );
          if (resolvedDept !== existingChild) {
            const idx = allRowsAfterInstall.findIndex((r) => r.id === existingChild.id);
            if (idx >= 0) {
              allRowsAfterInstall[idx] = resolvedDept;
            }
          }
          departmentRowsByKey.set(dept.key, resolvedDept);
        } else {
          const deptOrgId = orgId(randomUUID());
          const insertedDeptRes = await tx.client.query<RawOrganizationRow>(
            `INSERT INTO opc.organization (
               company_id, id, parent_org_id, name, status, version,
               owner_principal_id, mandate, policy_ref, budget_envelope_id
             ) VALUES ($1, $2, $3, $4, 'ACTIVE', 1, $5, $6, $7, $8)
             RETURNING ${ORGANIZATION_COLUMNS}`,
            [
              tx.companyId,
              deptOrgId,
              executiveRow.id,
              dept.name,
              override.ownerPrincipalId ?? null,
              override.mandate ?? dept.defaultMandate,
              override.policyRef ?? null,
              override.budgetEnvelopeId ?? null,
            ],
          );
          const insertedDept = insertedDeptRes.rows[0]!;
          createdCount += 1;
          allRowsAfterInstall.push(insertedDept);
          departmentRowsByKey.set(dept.key, insertedDept);
        }
      }

      const snapshot = validateOrgTreeSnapshot(allRowsAfterInstall.map(toOrgTreeNode));
      const executiveView = mapOrganizationRowWithDepth(
        executiveRow,
        snapshot.depthMap.get(orgId(executiveRow.id))!,
      );
      const mapDept = (key: (typeof M2_BLUEPRINT_DEPARTMENTS)[number]['key']): OrgTreeNodeView => {
        const row = departmentRowsByKey.get(key)!;
        return mapOrganizationRowWithDepth(row, snapshot.depthMap.get(orgId(row.id))!);
      };

      const orgs: InstalledOrgBlueprintMap = {
        executive: executiveView,
        media: mapDept('media'),
        engineering: mapDept('engineering'),
        hr: mapDept('hr'),
        finance: mapDept('finance'),
        audit: mapDept('audit'),
      };

      const result: InstallInitialOrgBlueprintResult = {
        companyId: tx.companyId,
        rootOrgId: executiveView.id,
        orgs,
        strippedSecretKeysCount,
        strippedSourceGrantsCount,
      };

      const outboxEvents: CommandOutboxEventInput[] = [
        {
          eventType: 'org.blueprint.installed',
          aggregateType: 'organization',
          aggregateId: executiveView.id,
          correlationKey: executiveView.id,
          payload: {
            rootOrgId: executiveView.id,
            orgIds: {
              executive: orgs.executive.id,
              media: orgs.media.id,
              engineering: orgs.engineering.id,
              hr: orgs.hr.id,
              finance: orgs.finance.id,
              audit: orgs.audit.id,
            },
            createdCount,
            strippedSecretKeysCount,
            strippedSourceGrantsCount,
          },
        },
      ];

      return {
        result,
        targetType: 'organization',
        targetId: executiveView.id,
        auditSummary: `Installed 6-department M2 org blueprint (created=${createdCount}, strippedSecrets=${strippedSecretKeysCount}, strippedGrants=${strippedSourceGrantsCount})`,
        auditMetadata: {
          createdCount,
          strippedSecretKeysCount,
          strippedSourceGrantsCount,
        },
        events: outboxEvents,
      };
    },
  });
}

export type { DirectCallPolicyRule, OrgStatus, OrgTreeNode };
