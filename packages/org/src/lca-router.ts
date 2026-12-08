import { createHash, randomUUID } from 'node:crypto';
import {
  assertGoalVersionTransition,
  assertPlanVersionTransition,
  assertTaskTransition,
  computeOrgLcaRoute,
  evaluateDataReleaseGate,
  type GoalVersionStatus,
  type PlanVersionStatus,
  type TaskStatus,
  type TrustedGrant,
  type VisitedOrgPurpose,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  companyId,
  goalVersionId,
  messageId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  orgRouteId,
  planVersionId,
  principalId,
  serviceContractId,
  taskId,
  type CompanyId,
  type GoalVersionId,
  type MessageId,
  type MicroUsd,
  type OrgId,
  type OrgRouteId,
  type PlanVersionId,
  type PrincipalId,
  type ServiceContractId,
  type TaskId,
} from '@opc/shared';
import type { PoolClient } from 'pg';
import {
  getOrgTreeInTx,
  listDirectCallPoliciesInTx,
  listServiceContractsInTx,
  toDirectCallPolicyRule,
  type OrgTreeNodeView,
  type OrgTreeSnapshotView,
  type ServiceContractView,
} from './org-tree.js';

const PG_INT4_MAX = 2_147_483_647;
const DEFAULT_MAX_HOPS = 16;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MESSAGE_TTL_MS = 3_600_000;

export const ORG_ROUTE_STATUSES = ['ROUTED', 'RECOMPUTED', 'BLOCKED', 'RELEASED'] as const;
export type OrgRouteStatus = (typeof ORG_ROUTE_STATUSES)[number];

export const GOAL_REVIEW_DECISIONS = ['REVIEWING', 'APPROVE', 'REJECT'] as const;
export type GoalReviewDecision = (typeof GOAL_REVIEW_DECISIONS)[number];

export const PLAN_VALIDATION_DECISIONS = ['VALIDATE', 'REJECT'] as const;
export type PlanValidationDecision = (typeof PLAN_VALIDATION_DECISIONS)[number];

export type { GoalVersionStatus, PlanVersionStatus, VisitedOrgPurpose };

export interface RouteOrgRequestInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orgRouteId?: OrgRouteId;
  readonly messageId?: MessageId;
  readonly taskId: TaskId;
  readonly sourceOrgId: OrgId;
  readonly returnToOrgId?: OrgId;
  readonly returnToPrincipalId?: PrincipalId;
  readonly serviceContractId?: ServiceContractId;
  readonly capabilityRef?: string;
  readonly serviceVersion?: number;
  readonly targetOrgId?: OrgId;
  readonly targetRecipientPrincipalId?: PrincipalId;
  readonly purpose: string;
  readonly dataReturnScope?: readonly string[];
  readonly maxHops?: number;
  readonly maxDepth?: number;
  readonly currentHopCount?: number;
  readonly currentDepth?: number;
  readonly previousHopCount?: number;
  readonly previousDepth?: number;
  readonly visitedOrgPurposes?: readonly VisitedOrgPurpose[];
  readonly requestDirectCall?: boolean;
  readonly estimatedCostMicroUsd?: MicroUsd;
  readonly messageTtlMs?: number;
  readonly payload?: Record<string, unknown>;
}

export interface RouteOrgRequestResult {
  readonly orgRouteId: OrgRouteId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly routeVersion: number;
  readonly status: 'ROUTED' | 'BLOCKED';
  readonly taskStatus: TaskStatus;
  readonly sourceOrgId: OrgId;
  readonly sourcePrincipalId: PrincipalId;
  readonly targetOrgId: OrgId | null;
  readonly serviceContractId: ServiceContractId | null;
  readonly capabilityRef: string | null;
  readonly lcaOrgId: OrgId | null;
  readonly returnToOrgId: OrgId;
  readonly returnToPrincipalId: PrincipalId;
  readonly targetRecipientPrincipalId: PrincipalId | null;
  readonly hops: readonly OrgId[];
  readonly hopCount: number;
  readonly totalHopCount: number;
  readonly depth: number;
  readonly maxHops: number;
  readonly maxDepth: number;
  readonly directCallUsed: boolean;
  readonly dataReturnScope: readonly string[];
  readonly purpose: string;
  readonly nextVisitedOrgPurposes: readonly VisitedOrgPurpose[];
  readonly messageId: MessageId | null;
  readonly mailboxReceiptId: string | null;
  readonly reason: string | null;
  readonly createdAtIso: string;
}

export interface RecomputeOrgRouteInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orgRouteId?: OrgRouteId;
  readonly taskId?: TaskId;
  readonly newRouteId?: OrgRouteId;
  readonly estimatedCostMicroUsd?: MicroUsd;
}

export interface RecomputeOrgRouteResult {
  readonly orgRouteId: OrgRouteId;
  readonly previousOrgRouteId: OrgRouteId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly routeVersion: number;
  readonly previousRouteVersion: number;
  readonly status: 'RECOMPUTED';
  readonly sourceOrgId: OrgId;
  readonly sourcePrincipalId: PrincipalId;
  readonly targetOrgId: OrgId;
  readonly serviceContractId: ServiceContractId | null;
  readonly lcaOrgId: OrgId;
  readonly returnToOrgId: OrgId;
  readonly returnToPrincipalId: PrincipalId;
  readonly hops: readonly OrgId[];
  readonly hopCount: number;
  readonly depth: number;
  readonly maxHops: number;
  readonly maxDepth: number;
  readonly directCallUsed: boolean;
  readonly dataReturnScope: readonly string[];
  readonly purpose: string;
  readonly createdAtIso: string;
}

export interface ReleaseCrossOrgResultInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orgRouteId: OrgRouteId;
  readonly returnToOrgId: OrgId;
  readonly purpose: string;
  readonly requestedScopes: readonly string[];
  readonly resultPayload: Record<string, unknown>;
  readonly requiredSourcePermissions?: readonly string[];
  readonly expectedGrantEpoch?: number;
  readonly sourceGrantEpoch?: number;
  readonly newRouteId?: OrgRouteId;
  readonly messageId?: MessageId;
  readonly messageTtlMs?: number;
}

export interface ReleaseCrossOrgResultOutput {
  readonly orgRouteId: OrgRouteId;
  readonly previousOrgRouteId: OrgRouteId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly routeVersion: number;
  readonly status: 'RELEASED';
  readonly taskStatus: TaskStatus;
  readonly returnToOrgId: OrgId;
  readonly returnToPrincipalId: PrincipalId;
  readonly releasedScopes: readonly string[];
  readonly purpose: string;
  readonly messageId: MessageId;
  readonly mailboxReceiptId: string;
  readonly createdAtIso: string;
}

export interface ListOrgRoutesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId?: TaskId;
  readonly status?: OrgRouteStatus;
  readonly latestOnly?: boolean;
}

export interface OrgRouteRecordView {
  readonly orgRouteId: OrgRouteId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly routeVersion: number;
  readonly sourceOrgId: OrgId;
  readonly sourcePrincipalId: PrincipalId;
  readonly targetOrgId: OrgId | null;
  readonly serviceContractId: ServiceContractId | null;
  readonly lcaOrgId: OrgId | null;
  readonly returnToOrgId: OrgId;
  readonly returnToPrincipalId: PrincipalId;
  readonly hops: readonly OrgId[];
  readonly dataReturnScope: readonly string[];
  readonly purpose: string;
  readonly hopCount: number;
  readonly maxHops: number;
  readonly depth: number;
  readonly maxDepth: number;
  readonly directCallUsed: boolean;
  readonly status: OrgRouteStatus;
  readonly orgTreeVersionSnapshot: readonly Record<string, unknown>[];
  readonly createdAtIso: string;
}

export interface ProposeGoalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly goalVersionId?: GoalVersionId;
  readonly taskId: TaskId;
  readonly title: string;
  readonly spec?: Record<string, unknown>;
}

export interface ReviewGoalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly goalVersionId: GoalVersionId;
  readonly decision: GoalReviewDecision;
  readonly expectedVersion: number;
  readonly notes?: string;
}

export interface ListGoalVersionsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId: TaskId;
}

export interface GoalVersionView {
  readonly goalVersionId: GoalVersionId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly versionNum: number;
  readonly title: string;
  readonly spec: Record<string, unknown>;
  readonly status: GoalVersionStatus;
  readonly proposerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId | null;
  readonly reviewNotes: string | null;
  readonly version: number;
  readonly supersededGoalVersionId?: GoalVersionId | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ProposePlanInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly planVersionId?: PlanVersionId;
  readonly taskId: TaskId;
  readonly goalVersionId?: GoalVersionId | null;
  readonly steps: readonly Record<string, unknown>[];
}

export interface ValidatePlanInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly planVersionId: PlanVersionId;
  readonly decision: PlanValidationDecision;
  readonly expectedVersion: number;
  readonly notes?: string;
}

export interface ActivatePlanRevisionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly planVersionId: PlanVersionId;
  readonly expectedTaskVersion: number;
  readonly expectedPlanVersion: number;
}

export interface ListPlanVersionsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly taskId: TaskId;
}

export interface PlanVersionView {
  readonly planVersionId: PlanVersionId;
  readonly companyId: CompanyId;
  readonly taskId: TaskId;
  readonly goalVersionId: GoalVersionId | null;
  readonly versionNum: number;
  readonly steps: readonly Record<string, unknown>[];
  readonly status: PlanVersionStatus;
  readonly proposerPrincipalId: PrincipalId;
  readonly validatorPrincipalId: PrincipalId | null;
  readonly validationNotes: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ActivatePlanRevisionResult extends PlanVersionView {
  readonly taskPlanVersion: number;
  readonly taskVersion: number;
  readonly supersededPlanVersionId: PlanVersionId | null;
}

interface RawOrgRouteRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly route_version: number;
  readonly source_org_id: string;
  readonly source_principal_id: string;
  readonly target_org_id: string | null;
  readonly service_contract_id: string | null;
  readonly lca_org_id: string | null;
  readonly return_to_org_id: string;
  readonly return_to_principal_id: string;
  readonly route_hops_json: unknown;
  readonly data_return_scope_json: unknown;
  readonly purpose: string;
  readonly hop_count: number;
  readonly max_hops: number;
  readonly depth: number;
  readonly max_depth: number;
  readonly direct_call_used: boolean;
  readonly status: OrgRouteStatus;
  readonly org_tree_version_snapshot: unknown;
  readonly created_at: Date | string;
}

interface RawGoalVersionRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly version_num: number;
  readonly title: string;
  readonly spec_json: unknown;
  readonly status: GoalVersionStatus;
  readonly proposer_principal_id: string;
  readonly reviewer_principal_id: string | null;
  readonly review_notes: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawPlanVersionRow {
  readonly company_id: string;
  readonly id: string;
  readonly task_id: string;
  readonly goal_version_id: string | null;
  readonly version_num: number;
  readonly steps_json: unknown;
  readonly status: PlanVersionStatus;
  readonly proposer_principal_id: string;
  readonly validator_principal_id: string | null;
  readonly validation_notes: string | null;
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

type TenantLookupTable =
  | 'opc.task'
  | 'opc.organization'
  | 'opc.principal'
  | 'opc.service_contract'
  | 'opc.org_route_record'
  | 'opc.goal_version'
  | 'opc.plan_version';

interface TenantLookupSpec {
  readonly table: TenantLookupTable;
  readonly id: string | null | undefined;
}

const ORG_ROUTE_COLUMNS = `
  company_id, id, task_id, route_version, source_org_id, source_principal_id,
  target_org_id, service_contract_id, lca_org_id, return_to_org_id, return_to_principal_id,
  route_hops_json, data_return_scope_json, purpose, hop_count, max_hops, depth, max_depth,
  direct_call_used, status, org_tree_version_snapshot, created_at
`;

const GOAL_VERSION_COLUMNS = `
  company_id, id, task_id, version_num, title, spec_json, status,
  proposer_principal_id, reviewer_principal_id, review_notes, version, created_at, updated_at
`;

const PLAN_VERSION_COLUMNS = `
  company_id, id, task_id, goal_version_id, version_num, steps_json, status,
  proposer_principal_id, validator_principal_id, validation_notes, version, created_at, updated_at
`;

const TERMINAL_OR_CANCELLING_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  'CANCELLING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
]);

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

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function normalizeScopeList(values: readonly string[], field: string): readonly string[] {
  if (!Array.isArray(values)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  return dedupeStrings(
    values.map((entry, idx) => assertNonEmptyText(entry, `${field}[${idx}]`)),
  );
}

function normalizeVisitedOrgPurposes(
  entries: readonly VisitedOrgPurpose[] | undefined,
): readonly VisitedOrgPurpose[] | undefined {
  if (entries === undefined) {
    return undefined;
  }
  if (!Array.isArray(entries)) {
    throw new OpcError('VALIDATION_ERROR', 'visitedOrgPurposes must be an array');
  }
  return entries.map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OpcError('VALIDATION_ERROR', `visitedOrgPurposes[${idx}] must be an object`);
    }
    const rawOrgId = entry['orgId'];
    const rawPurpose = entry['purpose'];
    if (typeof rawOrgId !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `visitedOrgPurposes[${idx}].orgId must be a UUID`);
    }
    if (typeof rawPurpose !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `visitedOrgPurposes[${idx}].purpose must be a non-empty string`,
      );
    }
    return {
      orgId: orgId(rawOrgId),
      purpose: assertNonEmptyText(rawPurpose, `visitedOrgPurposes[${idx}].purpose`),
    };
  });
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function parseJsonRecordArray(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is Record<string, unknown> => isPlainRecord(item));
}

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function buildOrgTreeVersionSnapshot(
  tree: OrgTreeSnapshotView,
): readonly Record<string, unknown>[] {
  return tree.nodes.map((node) => ({
    orgId: node.id,
    parentOrgId: node.parentOrgId,
    status: node.status,
    version: node.version,
    depth: node.depth,
  }));
}

function indexTreeNodes(tree: OrgTreeSnapshotView): ReadonlyMap<OrgId, OrgTreeNodeView> {
  const map = new Map<OrgId, OrgTreeNodeView>();
  for (const node of tree.nodes) {
    map.set(node.id, node);
  }
  return map;
}

function mapOrgRouteRow(row: RawOrgRouteRow): OrgRouteRecordView {
  return {
    orgRouteId: orgRouteId(row.id),
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    routeVersion: row.route_version,
    sourceOrgId: orgId(row.source_org_id),
    sourcePrincipalId: principalId(row.source_principal_id),
    targetOrgId: row.target_org_id !== null ? orgId(row.target_org_id) : null,
    serviceContractId:
      row.service_contract_id !== null ? serviceContractId(row.service_contract_id) : null,
    lcaOrgId: row.lca_org_id !== null ? orgId(row.lca_org_id) : null,
    returnToOrgId: orgId(row.return_to_org_id),
    returnToPrincipalId: principalId(row.return_to_principal_id),
    hops: parseJsonStringArray(row.route_hops_json).map((id) => orgId(id)),
    dataReturnScope: parseJsonStringArray(row.data_return_scope_json),
    purpose: row.purpose,
    hopCount: row.hop_count,
    maxHops: row.max_hops,
    depth: row.depth,
    maxDepth: row.max_depth,
    directCallUsed: row.direct_call_used,
    status: row.status,
    orgTreeVersionSnapshot: parseJsonRecordArray(row.org_tree_version_snapshot),
    createdAtIso: parseTimestampColumn(row.created_at, 'org_route_record.created_at').iso,
  };
}

function mapGoalVersionRow(row: RawGoalVersionRow): GoalVersionView {
  return {
    goalVersionId: goalVersionId(row.id),
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    versionNum: row.version_num,
    title: row.title,
    spec: parseJsonRecord(row.spec_json),
    status: row.status,
    proposerPrincipalId: principalId(row.proposer_principal_id),
    reviewerPrincipalId:
      row.reviewer_principal_id !== null ? principalId(row.reviewer_principal_id) : null,
    reviewNotes: row.review_notes,
    version: parseSafeIntColumn(row.version, 'goal_version.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'goal_version.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'goal_version.updated_at').iso,
  };
}

function mapPlanVersionRow(row: RawPlanVersionRow): PlanVersionView {
  return {
    planVersionId: planVersionId(row.id),
    companyId: companyId(row.company_id),
    taskId: taskId(row.task_id),
    goalVersionId: row.goal_version_id !== null ? goalVersionId(row.goal_version_id) : null,
    versionNum: row.version_num,
    steps: parseJsonRecordArray(row.steps_json),
    status: row.status,
    proposerPrincipalId: principalId(row.proposer_principal_id),
    validatorPrincipalId:
      row.validator_principal_id !== null ? principalId(row.validator_principal_id) : null,
    validationNotes: row.validation_notes,
    version: parseSafeIntColumn(row.version, 'plan_version.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'plan_version.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'plan_version.updated_at').iso,
  };
}

async function collectNestedCompanyAuthContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly TenantLookupSpec[],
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

async function lockAndLoadOrgTree(
  client: PoolClient,
  targetCompanyId: CompanyId,
): Promise<{
  readonly tree: OrgTreeSnapshotView;
  readonly nodeMap: ReadonlyMap<OrgId, OrgTreeNodeView>;
}> {
  await client.query(
    `SELECT id
     FROM opc.organization
     WHERE company_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [targetCompanyId],
  );
  const tree = await getOrgTreeInTx(client, targetCompanyId);
  return { tree, nodeMap: indexTreeNodes(tree) };
}

async function lockTaskForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetTaskId: TaskId,
): Promise<{
  readonly id: TaskId;
  readonly status: TaskStatus;
  readonly version: number;
  readonly planVersion: number;
}> {
  const res = await client.query<{
    readonly id: string;
    readonly status: TaskStatus;
    readonly version: string | number;
    readonly plan_version: number;
  }>(
    `SELECT id, status, version, plan_version
     FROM opc.task
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, targetTaskId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
  }
  return {
    id: taskId(row.id),
    status: row.status,
    version: parseSafeIntColumn(row.version, 'task.version'),
    planVersion: row.plan_version,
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

function isPrincipalActiveAndUnrevoked(row: RawPrincipalStatusRow): {
  readonly active: boolean;
  readonly revoked: boolean;
} {
  const agentRevoked =
    row.kind === 'agent' &&
    (row.agent_lifecycle === 'SUSPENDED' ||
      row.agent_lifecycle === 'QUARANTINED' ||
      row.agent_lifecycle === 'RETIRED');
  const active = row.active && (row.kind !== 'agent' || row.agent_lifecycle === 'ACTIVE');
  return {
    active,
    revoked: !row.active || agentRevoked,
  };
}

function assertActivePrincipalRow(row: RawPrincipalStatusRow, label: string): void {
  const state = isPrincipalActiveAndUnrevoked(row);
  if (!state.active || state.revoked) {
    throw new OpcError('INVALID_STATE_TRANSITION', `${label} is not active`, {
      principalId: row.id,
      active: row.active,
      agentLifecycle: row.agent_lifecycle,
    });
  }
}

function assertOrgExistsInMapAndActive(
  nodeMap: ReadonlyMap<OrgId, OrgTreeNodeView>,
  targetOrgId: OrgId,
  label: string,
): OrgTreeNodeView {
  const node = nodeMap.get(targetOrgId);
  if (node === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', `${label} not found or access denied`);
  }
  if (node.status !== 'ACTIVE') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `${label} organization ${targetOrgId} is ${node.status}, expected ACTIVE`,
      { orgId: targetOrgId, status: node.status },
    );
  }
  return node;
}

function buildEscalationHopsToRoot(
  nodeMap: ReadonlyMap<OrgId, OrgTreeNodeView>,
  startOrgId: OrgId,
): readonly OrgId[] {
  const hops: OrgId[] = [];
  let curr: OrgId | null = startOrgId;
  while (curr !== null) {
    hops.push(curr);
    const node = nodeMap.get(curr);
    if (node === undefined) {
      break;
    }
    curr = node.parentOrgId;
  }
  return hops;
}

async function insertMailboxMessageAndReceipt(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly messageId: MessageId;
    readonly senderId: PrincipalId;
    readonly recipientId: PrincipalId;
    readonly taskId: TaskId;
    readonly messageType: 'REQUEST' | 'RESULT';
    readonly idempotencyKey: string;
    readonly correlationId: string;
    readonly routeRef: OrgRouteId;
    readonly routeVersion: number;
    readonly scopeRef: string;
    readonly payloadJson: string;
    readonly requestHashInput: Record<string, unknown>;
    readonly ttlMs: number;
  },
): Promise<{ readonly messageId: MessageId; readonly mailboxReceiptId: string }> {
  const payloadHash = sha256Hex(params.payloadJson);
  const requestHash = sha256Hex(
    canonicalizeJson({
      ...params.requestHashInput,
      payloadHash,
    }),
  );

  await client.query(
    `INSERT INTO opc.agent_message (
       company_id, id, sender_id, recipient_id, task_id, message_type,
       idempotency_key, correlation_id, route_ref, route_version, scope_ref,
       payload_json, payload_hash, request_hash, expires_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12::jsonb, $13, $14,
       clock_timestamp() + ($15::bigint * interval '1 millisecond')
     )`,
    [
      params.companyId,
      params.messageId,
      params.senderId,
      params.recipientId,
      params.taskId,
      params.messageType,
      params.idempotencyKey,
      params.correlationId,
      params.routeRef,
      params.routeVersion,
      params.scopeRef,
      params.payloadJson,
      payloadHash,
      requestHash,
      params.ttlMs,
    ],
  );

  const mailboxReceiptId = randomUUID();
  await client.query(
    `INSERT INTO opc.mailbox_receipt (
       company_id, id, message_id, recipient_id, state
     ) VALUES ($1, $2, $3, $4, 'PENDING')`,
    [params.companyId, mailboxReceiptId, params.messageId, params.recipientId],
  );

  return { messageId: params.messageId, mailboxReceiptId };
}

async function insertOrgRouteRecord(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly id: OrgRouteId;
    readonly taskId: TaskId;
    readonly routeVersion: number;
    readonly sourceOrgId: OrgId;
    readonly sourcePrincipalId: PrincipalId;
    readonly targetOrgId: OrgId | null;
    readonly serviceContractId: ServiceContractId | null;
    readonly lcaOrgId: OrgId | null;
    readonly returnToOrgId: OrgId;
    readonly returnToPrincipalId: PrincipalId;
    readonly hops: readonly OrgId[];
    readonly dataReturnScope: readonly string[];
    readonly purpose: string;
    readonly hopCount: number;
    readonly maxHops: number;
    readonly depth: number;
    readonly maxDepth: number;
    readonly directCallUsed: boolean;
    readonly status: OrgRouteStatus;
    readonly orgTreeSnapshotJson: string;
  },
): Promise<string> {
  const insertedRes = await client.query<{ readonly created_at: Date | string }>(
    `INSERT INTO opc.org_route_record (
       company_id, id, task_id, route_version, source_org_id, source_principal_id,
       target_org_id, service_contract_id, lca_org_id, return_to_org_id, return_to_principal_id,
       route_hops_json, data_return_scope_json, purpose, hop_count, max_hops, depth, max_depth,
       direct_call_used, status, org_tree_version_snapshot
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18,
       $19, $20, $21::jsonb
     )
     RETURNING created_at`,
    [
      params.companyId,
      params.id,
      params.taskId,
      params.routeVersion,
      params.sourceOrgId,
      params.sourcePrincipalId,
      params.targetOrgId,
      params.serviceContractId,
      params.lcaOrgId,
      params.returnToOrgId,
      params.returnToPrincipalId,
      canonicalizeJson(params.hops),
      canonicalizeJson(params.dataReturnScope),
      params.purpose,
      params.hopCount,
      params.maxHops,
      params.depth,
      params.maxDepth,
      params.directCallUsed,
      params.status,
      params.orgTreeSnapshotJson,
    ],
  );
  return parseTimestampColumn(insertedRes.rows[0]!.created_at, 'org_route_record.created_at').iso;
}

/**
 * Locks a task's route chain in descending `route_version` order and enforces that the referenced
 * route ID (when provided) is strictly the latest route head and in an open (`ROUTED` | `RECOMPUTED`) state.
 */
async function lockActiveLatestOrgRouteForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetTaskId: TaskId,
  targetRouteId: OrgRouteId | null,
  actionLabel: 'recompute route' | 'release cross-org result',
): Promise<RawOrgRouteRow> {
  const routeRowsRes = await client.query<RawOrgRouteRow>(
    `SELECT ${ORG_ROUTE_COLUMNS}
     FROM opc.org_route_record
     WHERE company_id = $1 AND task_id = $2
     ORDER BY route_version DESC
     FOR UPDATE`,
    [targetCompanyId, targetTaskId],
  );
  const latestRow = routeRowsRes.rows[0];
  if (latestRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Org route record not found or access denied');
  }

  const referencedRow =
    targetRouteId !== null
      ? routeRowsRes.rows.find((row) => row.id === targetRouteId)
      : latestRow;
  if (referencedRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Org route record not found or access denied');
  }

  if (referencedRow.id !== latestRow.id) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot ${actionLabel} using superseded org route ${referencedRow.id}; latest route for task is ${latestRow.id} (v${latestRow.route_version}, ${latestRow.status})`,
      {
        orgRouteId: referencedRow.id,
        referencedRouteVersion: referencedRow.route_version,
        referencedStatus: referencedRow.status,
        latestOrgRouteId: latestRow.id,
        latestRouteVersion: latestRow.route_version,
        latestStatus: latestRow.status,
      },
    );
  }

  if (latestRow.status !== 'ROUTED' && latestRow.status !== 'RECOMPUTED') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot ${actionLabel} for route in terminal status ${latestRow.status}`,
      { orgRouteId: latestRow.id, status: latestRow.status },
    );
  }

  return latestRow;
}

async function resolveServiceContractForRoute(
  client: PoolClient,
  targetCompanyId: CompanyId,
  requestedContractId: ServiceContractId | null,
  requestedCapabilityRef: string | null,
  requestedVersion: number | null,
  explicitTargetOrgId: OrgId | null,
): Promise<{ readonly contract: ServiceContractView | null; readonly blockReason: string | null }> {
  if (requestedContractId !== null) {
    const allContracts = await listServiceContractsInTx(client, targetCompanyId);
    const found = allContracts.find((c) => c.serviceContractId === requestedContractId);
    if (found === undefined) {
      if (explicitTargetOrgId !== null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Service contract not found or access denied');
      }
      return {
        contract: null,
        blockReason: `No active service contract found for serviceContractId "${requestedContractId}" after escalating to root organization`,
      };
    }
    if (requestedCapabilityRef !== null && found.capabilityRef !== requestedCapabilityRef) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'capabilityRef does not match specified serviceContractId',
        {
          serviceContractId: requestedContractId,
          expectedCapabilityRef: found.capabilityRef,
          providedCapabilityRef: requestedCapabilityRef,
        },
      );
    }
    if (found.status !== 'ACTIVE') {
      if (explicitTargetOrgId !== null) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Service contract ${requestedContractId} is ${found.status}, expected ACTIVE`,
          { serviceContractId: requestedContractId, status: found.status },
        );
      }
      return {
        contract: null,
        blockReason: `Service contract "${requestedContractId}" is ${found.status} and cannot be routed after escalating to root organization`,
      };
    }
    return { contract: found, blockReason: null };
  }

  if (requestedCapabilityRef !== null) {
    const capabilityContracts = await listServiceContractsInTx(client, targetCompanyId, {
      capabilityRef: requestedCapabilityRef,
    });
    const activeMatches = capabilityContracts.filter((c) => c.status === 'ACTIVE');
    const matched =
      requestedVersion !== null
        ? activeMatches.find((c) => c.version === requestedVersion)
        : activeMatches[0];
    if (matched === undefined) {
      const versionLabel = requestedVersion !== null ? `@v${requestedVersion}` : '';
      if (explicitTargetOrgId !== null) {
        const versionFiltered =
          requestedVersion !== null
            ? capabilityContracts.filter((c) => c.version === requestedVersion)
            : capabilityContracts;
        const nonActive = versionFiltered.find((c) => c.status !== 'ACTIVE');
        if (nonActive !== undefined) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Service contract for capability "${requestedCapabilityRef}${versionLabel}" is ${nonActive.status}, expected ACTIVE`,
            {
              capabilityRef: requestedCapabilityRef,
              serviceVersion: requestedVersion,
              serviceContractId: nonActive.serviceContractId,
              status: nonActive.status,
            },
          );
        }
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          `No active service contract found for capability "${requestedCapabilityRef}${versionLabel}"`,
          {
            capabilityRef: requestedCapabilityRef,
            serviceVersion: requestedVersion,
            targetOrgId: explicitTargetOrgId,
          },
        );
      }
      return {
        contract: null,
        blockReason: `No active service contract found for capability "${requestedCapabilityRef}${versionLabel}" after escalating to root organization`,
      };
    }
    return { contract: matched, blockReason: null };
  }

  return { contract: null, blockReason: null };
}

/**
 * Routes a cross-department request via Lowest Common Ancestor (LCA) or explicit active direct-call policy (`RouteOrgRequest`).
 * Transitions the linked task to `BLOCKED` and emits `org.route.blocked` if no active service contract or explicit target resolves.
 */
export async function routeOrgRequest(
  bus: CommandBus,
  input: RouteOrgRequestInput,
): Promise<CommandExecutionResult<RouteOrgRequestResult>> {
  const requestedRouteId = input.orgRouteId !== undefined ? orgRouteId(input.orgRouteId) : null;
  const requestedMessageId = input.messageId !== undefined ? messageId(input.messageId) : null;
  const targetTaskId = taskId(input.taskId);
  const sourceOrgId = orgId(input.sourceOrgId);
  const returnToOrgId =
    input.returnToOrgId !== undefined ? orgId(input.returnToOrgId) : sourceOrgId;
  const returnToPrincipalId =
    input.returnToPrincipalId !== undefined
      ? principalId(input.returnToPrincipalId)
      : principalId(input.actorPrincipalId);
  const requestedServiceContractId =
    input.serviceContractId !== undefined ? serviceContractId(input.serviceContractId) : null;
  const requestedCapabilityRef =
    input.capabilityRef !== undefined
      ? assertNonEmptyText(input.capabilityRef, 'capabilityRef')
      : null;
  const requestedServiceVersion =
    input.serviceVersion !== undefined
      ? assertPositivePgInt32(input.serviceVersion, 'serviceVersion')
      : null;
  if (requestedServiceVersion !== null && requestedCapabilityRef === null) {
    throw new OpcError('VALIDATION_ERROR', 'serviceVersion requires capabilityRef');
  }
  const explicitTargetOrgId =
    input.targetOrgId !== undefined ? orgId(input.targetOrgId) : null;
  const explicitRecipientId =
    input.targetRecipientPrincipalId !== undefined
      ? principalId(input.targetRecipientPrincipalId)
      : null;

  if (
    requestedServiceContractId === null &&
    requestedCapabilityRef === null &&
    explicitTargetOrgId === null
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Specify at least one of serviceContractId, capabilityRef, or targetOrgId',
    );
  }

  const purpose = assertNonEmptyText(input.purpose, 'purpose');
  const requestedDataReturnScope =
    input.dataReturnScope !== undefined
      ? normalizeScopeList(input.dataReturnScope, 'dataReturnScope')
      : undefined;
  const maxHops =
    input.maxHops !== undefined
      ? assertNonNegativePgInt32(input.maxHops, 'maxHops')
      : DEFAULT_MAX_HOPS;
  const maxDepth =
    input.maxDepth !== undefined
      ? assertNonNegativePgInt32(input.maxDepth, 'maxDepth')
      : DEFAULT_MAX_DEPTH;
  const currentHopCount =
    input.currentHopCount !== undefined
      ? assertNonNegativePgInt32(input.currentHopCount, 'currentHopCount')
      : 0;
  const currentDepth =
    input.currentDepth !== undefined
      ? assertNonNegativePgInt32(input.currentDepth, 'currentDepth')
      : 0;
  const previousHopCount =
    input.previousHopCount !== undefined
      ? assertNonNegativePgInt32(input.previousHopCount, 'previousHopCount')
      : undefined;
  const previousDepth =
    input.previousDepth !== undefined
      ? assertNonNegativePgInt32(input.previousDepth, 'previousDepth')
      : undefined;

  if (previousHopCount !== undefined && currentHopCount < previousHopCount) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'currentHopCount must be monotonically non-decreasing relative to previousHopCount',
      { currentHopCount, previousHopCount },
    );
  }
  if (previousDepth !== undefined && currentDepth < previousDepth) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'currentDepth must be monotonically non-decreasing relative to previousDepth',
      { currentDepth, previousDepth },
    );
  }

  const visitedOrgPurposes = normalizeVisitedOrgPurposes(input.visitedOrgPurposes);
  if (input.requestDirectCall !== undefined && typeof input.requestDirectCall !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'requestDirectCall must be a boolean');
  }
  const requestDirectCall = input.requestDirectCall === true;
  const estimatedCostMicroUsd =
    input.estimatedCostMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.estimatedCostMicroUsd)
      : undefined;
  const messageTtlMs =
    input.messageTtlMs !== undefined
      ? assertPositiveSafeInt(input.messageTtlMs, 'messageTtlMs')
      : DEFAULT_MESSAGE_TTL_MS;
  const payloadObj = input.payload ?? {};
  const payloadJsonCanonical = serializeJsonObject(payloadObj, 'payload');

  return await bus.execute<RouteOrgRequestResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'route_org_request',
      orgRouteId: requestedRouteId,
      messageId: requestedMessageId,
      taskId: targetTaskId,
      sourceOrgId,
      returnToOrgId,
      returnToPrincipalId,
      serviceContractId: requestedServiceContractId,
      capabilityRef: requestedCapabilityRef,
      serviceVersion: requestedServiceVersion,
      targetOrgId: explicitTargetOrgId,
      targetRecipientPrincipalId: explicitRecipientId,
      purpose,
      dataReturnScope: requestedDataReturnScope ?? null,
      maxHops,
      maxDepth,
      currentHopCount,
      currentDepth,
      previousHopCount: previousHopCount ?? null,
      previousDepth: previousDepth ?? null,
      visitedOrgPurposes: visitedOrgPurposes ?? null,
      requestDirectCall,
      estimatedCostMicroUsd:
        estimatedCostMicroUsd !== undefined ? estimatedCostMicroUsd.toString() : null,
      messageTtlMs,
      payloadHash: sha256Hex(payloadJsonCanonical),
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.organization', id: sourceOrgId },
        { table: 'opc.organization', id: returnToOrgId },
        { table: 'opc.organization', id: explicitTargetOrgId },
        { table: 'opc.principal', id: returnToPrincipalId },
        { table: 'opc.principal', id: explicitRecipientId },
        { table: 'opc.service_contract', id: requestedServiceContractId },
      ]),
    handler: async (tx) => {
      const routeId = requestedRouteId ?? orgRouteId(randomUUID());
      if (requestedRouteId !== null) {
        const dupRoute = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.org_route_record WHERE id = $1',
          [routeId],
        );
        if (dupRoute.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Org route ID already exists', {
            orgRouteId: routeId,
          });
        }
      }

      // Canonical lock order: company_guard (held) -> organization (ASC) -> task.
      const { tree, nodeMap } = await lockAndLoadOrgTree(tx.client, tx.companyId);
      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);

      assertOrgExistsInMapAndActive(nodeMap, sourceOrgId, 'Source');
      assertOrgExistsInMapAndActive(nodeMap, returnToOrgId, 'Return-to');
      if (explicitTargetOrgId !== null) {
        assertOrgExistsInMapAndActive(nodeMap, explicitTargetOrgId, 'Target');
      }

      const returnToPrincipalRow = await loadPrincipalStatusRow(
        tx.client,
        tx.companyId,
        returnToPrincipalId,
        'Return-to principal',
      );
      assertActivePrincipalRow(returnToPrincipalRow, 'Return-to principal');

      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot route request for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      // Enforce single active route chain per task (canonical order: task -> org_route_record).
      const existingRoutesRes = await tx.client.query<{
        readonly id: string;
        readonly route_version: number;
        readonly status: OrgRouteStatus;
      }>(
        `SELECT id, route_version, status
         FROM opc.org_route_record
         WHERE company_id = $1 AND task_id = $2
         ORDER BY route_version DESC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const latestExistingRoute = existingRoutesRes.rows[0];
      if (
        latestExistingRoute !== undefined &&
        (latestExistingRoute.status === 'ROUTED' || latestExistingRoute.status === 'RECOMPUTED')
      ) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Task already has an active org route in status ${latestExistingRoute.status}`,
          {
            taskId: targetTaskId,
            activeOrgRouteId: latestExistingRoute.id,
            routeVersion: latestExistingRoute.route_version,
            status: latestExistingRoute.status,
          },
        );
      }

      const { contract: matchedContract, blockReason } = await resolveServiceContractForRoute(
        tx.client,
        tx.companyId,
        requestedServiceContractId,
        requestedCapabilityRef,
        requestedServiceVersion,
        explicitTargetOrgId,
      );

      let resolvedTargetOrgId: OrgId | null = null;
      let effectiveCapabilityRef: string | null = requestedCapabilityRef;

      if (matchedContract !== null) {
        if (explicitTargetOrgId !== null && explicitTargetOrgId !== matchedContract.orgId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'Explicit targetOrgId does not match resolved service contract orgId',
            {
              explicitTargetOrgId,
              contractOrgId: matchedContract.orgId,
              serviceContractId: matchedContract.serviceContractId,
            },
          );
        }
        resolvedTargetOrgId = matchedContract.orgId;
        effectiveCapabilityRef = matchedContract.capabilityRef;
      } else {
        resolvedTargetOrgId = explicitTargetOrgId;
      }

      const nextRouteVersion = (latestExistingRoute?.route_version ?? 0) + 1;
      const orgTreeSnapshot = buildOrgTreeVersionSnapshot(tree);
      const orgTreeSnapshotJson = canonicalizeJson(orgTreeSnapshot);

      // Unresolvable target handling: escalate to root, fail cleanly into BLOCKED task & org_route_record.
      if (resolvedTargetOrgId === null) {
        assertTaskTransition(taskRow.status, 'BLOCKED');

        const escalationHops = buildEscalationHopsToRoot(nodeMap, sourceOrgId);
        const escalationHopCount = currentHopCount + (escalationHops.length - 1);
        const nextDepth = escalationHops.length > 1 ? currentDepth + 1 : currentDepth;
        if (escalationHopCount > maxHops) {
          throw new OpcError('VALIDATION_ERROR', 'Escalation hop count exceeds maxHops', {
            escalationHopCount,
            maxHops,
          });
        }
        if (nextDepth > maxDepth) {
          throw new OpcError('VALIDATION_ERROR', 'Escalation depth exceeds maxDepth', {
            nextDepth,
            maxDepth,
          });
        }

        const effectiveReason =
          blockReason ??
          `No active target organization or service contract resolved after escalating to root organization ${tree.rootOrgId}`;
        const blockedScope = requestedDataReturnScope ?? [];

        const taskUpdateRes = await tx.client.query<{ readonly version: string | number }>(
          `UPDATE opc.task
           SET status = 'BLOCKED',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND version = $3
           RETURNING version`,
          [tx.companyId, targetTaskId, taskRow.version],
        );
        if (taskUpdateRes.rows[0] === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Task CAS update conflicted while blocking route');
        }
        const nextTaskVersion = parseSafeIntColumn(
          taskUpdateRes.rows[0].version,
          'task.version',
        );

        const createdAtIso = await insertOrgRouteRecord(tx.client, {
          companyId: tx.companyId,
          id: routeId,
          taskId: targetTaskId,
          routeVersion: nextRouteVersion,
          sourceOrgId,
          sourcePrincipalId: tx.actor.principalId,
          targetOrgId: null,
          serviceContractId: null,
          lcaOrgId: null,
          returnToOrgId,
          returnToPrincipalId,
          hops: escalationHops,
          dataReturnScope: blockedScope,
          purpose,
          hopCount: escalationHopCount,
          maxHops,
          depth: nextDepth,
          maxDepth,
          directCallUsed: false,
          status: 'BLOCKED',
          orgTreeSnapshotJson,
        });

        const blockedResult: RouteOrgRequestResult = {
          orgRouteId: routeId,
          companyId: tx.companyId,
          taskId: targetTaskId,
          routeVersion: nextRouteVersion,
          status: 'BLOCKED',
          taskStatus: 'BLOCKED',
          sourceOrgId,
          sourcePrincipalId: tx.actor.principalId,
          targetOrgId: null,
          serviceContractId: null,
          capabilityRef: effectiveCapabilityRef,
          lcaOrgId: null,
          returnToOrgId,
          returnToPrincipalId,
          targetRecipientPrincipalId: null,
          hops: escalationHops,
          hopCount: escalationHops.length - 1,
          totalHopCount: escalationHopCount,
          depth: nextDepth,
          maxHops,
          maxDepth,
          directCallUsed: false,
          dataReturnScope: blockedScope,
          purpose,
          nextVisitedOrgPurposes: visitedOrgPurposes ?? [],
          messageId: null,
          mailboxReceiptId: null,
          reason: effectiveReason,
          createdAtIso,
        };

        return {
          result: blockedResult,
          targetType: 'org_route_record',
          targetId: routeId,
          auditSummary: `Blocked org route ${routeId} for task ${targetTaskId}: ${effectiveReason}`,
          auditMetadata: {
            taskId: targetTaskId,
            returnToOrgId,
            returnToPrincipalId,
            reason: effectiveReason,
          },
          events: [
            {
              eventType: 'org.route.blocked',
              aggregateType: 'org_route_record',
              aggregateId: routeId,
              correlationKey: targetTaskId,
              payload: {
                orgRouteId: routeId,
                taskId: targetTaskId,
                routeVersion: nextRouteVersion,
                status: 'BLOCKED',
                taskStatus: 'BLOCKED',
                sourceOrgId,
                returnToOrgId,
                returnToPrincipalId,
                capabilityRef: effectiveCapabilityRef,
                serviceVersion: requestedServiceVersion,
                escalationHops,
                reason: effectiveReason,
              },
            },
            {
              eventType: 'task.transitioned',
              aggregateType: 'task',
              aggregateId: targetTaskId,
              correlationKey: targetTaskId,
              payload: {
                taskId: targetTaskId,
                fromStatus: taskRow.status,
                toStatus: 'BLOCKED',
                version: nextTaskVersion,
                reason: effectiveReason,
                completedAt: null,
              },
            },
          ],
        };
      }

      // Resolvable target handling: validate dataReturnScope subset & recipient, compute LCA route, persist route + REQUEST message.
      let effectiveDataReturnScope: readonly string[];
      if (requestedDataReturnScope !== undefined) {
        if (matchedContract === null) {
          if (requestedDataReturnScope.length > 0) {
            throw new OpcError(
              'FORBIDDEN',
              'Contract-less routes cannot grant dataReturnScope without an active service contract',
              { requestedDataReturnScope, targetOrgId: resolvedTargetOrgId },
            );
          }
          effectiveDataReturnScope = [];
        } else {
          const allowedSet = new Set(matchedContract.dataReturnScope);
          const forbiddenScopes = requestedDataReturnScope.filter((s) => !allowedSet.has(s));
          if (forbiddenScopes.length > 0) {
            throw new OpcError(
              'FORBIDDEN',
              `Requested dataReturnScope exceeds service contract allowlist: ${forbiddenScopes.join(', ')}`,
              {
                forbiddenScopes,
                allowedContractScopes: matchedContract.dataReturnScope,
                serviceContractId: matchedContract.serviceContractId,
              },
            );
          }
          effectiveDataReturnScope = requestedDataReturnScope;
        }
      } else {
        effectiveDataReturnScope =
          matchedContract !== null ? [...matchedContract.dataReturnScope] : [];
      }

      const targetOrg = assertOrgExistsInMapAndActive(nodeMap, resolvedTargetOrgId, 'Target');
      const resolvedRecipientId =
        explicitRecipientId ??
        matchedContract?.maintenanceOwnerId ??
        targetOrg.ownerPrincipalId;
      if (resolvedRecipientId === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'No active recipient principal resolved from targetRecipientPrincipalId, contract maintenanceOwnerId, or target org ownerPrincipalId',
          { targetOrgId: resolvedTargetOrgId },
        );
      }

      const recipientRow = await loadPrincipalStatusRow(
        tx.client,
        tx.companyId,
        resolvedRecipientId,
        'Target recipient principal',
      );
      assertActivePrincipalRow(recipientRow, 'Target recipient principal');

      const directCallPolicies = (await listDirectCallPoliciesInTx(tx.client, tx.companyId, true)).map(
        toDirectCallPolicyRule,
      );

      const computed = computeOrgLcaRoute({
        nodes: tree.nodes,
        sourceOrgId,
        targetOrgId: resolvedTargetOrgId,
        purpose,
        ...(effectiveCapabilityRef !== null ? { capabilityRef: effectiveCapabilityRef } : {}),
        requestedDataReturnScope: effectiveDataReturnScope,
        maxHops,
        maxDepth,
        currentHopCount,
        currentDepth,
        ...(previousHopCount !== undefined ? { previousHopCount } : {}),
        ...(previousDepth !== undefined ? { previousDepth } : {}),
        ...(visitedOrgPurposes !== undefined ? { visitedOrgPurposes } : {}),
        requestDirectCall,
        directCallPolicies,
        ...(estimatedCostMicroUsd !== undefined ? { estimatedCostMicroUsd } : {}),
      });

      const msgId = requestedMessageId ?? messageId(randomUUID());
      if (requestedMessageId !== null) {
        const dupMsg = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.agent_message WHERE id = $1',
          [msgId],
        );
        if (dupMsg.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Message ID already exists', { messageId: msgId });
        }
      }

      const createdAtIso = await insertOrgRouteRecord(tx.client, {
        companyId: tx.companyId,
        id: routeId,
        taskId: targetTaskId,
        routeVersion: nextRouteVersion,
        sourceOrgId,
        sourcePrincipalId: tx.actor.principalId,
        targetOrgId: resolvedTargetOrgId,
        serviceContractId: matchedContract?.serviceContractId ?? null,
        lcaOrgId: computed.lcaOrgId,
        returnToOrgId,
        returnToPrincipalId,
        hops: computed.hops,
        dataReturnScope: effectiveDataReturnScope,
        purpose,
        hopCount: computed.totalHopCount,
        maxHops,
        depth: computed.nextDepth,
        maxDepth,
        directCallUsed: computed.directCallUsed,
        status: 'ROUTED',
        orgTreeSnapshotJson,
      });

      const scopeRef = canonicalizeJson(effectiveDataReturnScope);
      const requestMsgPayloadJson = canonicalizeJson({
        orgRouteId: routeId,
        routeVersion: nextRouteVersion,
        taskId: targetTaskId,
        sourceOrgId,
        targetOrgId: resolvedTargetOrgId,
        lcaOrgId: computed.lcaOrgId,
        returnToOrgId,
        returnToPrincipalId,
        serviceContractId: matchedContract?.serviceContractId ?? null,
        capabilityRef: effectiveCapabilityRef,
        purpose,
        dataReturnScope: effectiveDataReturnScope,
        hops: computed.hops,
        hopCount: computed.totalHopCount,
        depth: computed.nextDepth,
        directCallUsed: computed.directCallUsed,
        payload: payloadObj,
      });

      const { mailboxReceiptId } = await insertMailboxMessageAndReceipt(tx.client, {
        companyId: tx.companyId,
        messageId: msgId,
        senderId: tx.actor.principalId,
        recipientId: resolvedRecipientId,
        taskId: targetTaskId,
        messageType: 'REQUEST',
        idempotencyKey: `route:${routeId}`,
        correlationId: targetTaskId,
        routeRef: routeId,
        routeVersion: nextRouteVersion,
        scopeRef,
        payloadJson: requestMsgPayloadJson,
        requestHashInput: {
          action: 'route_org_request',
          routeId,
          routeVersion: nextRouteVersion,
          senderId: tx.actor.principalId,
          recipientId: resolvedRecipientId,
          taskId: targetTaskId,
        },
        ttlMs: messageTtlMs,
      });

      const routedResult: RouteOrgRequestResult = {
        orgRouteId: routeId,
        companyId: tx.companyId,
        taskId: targetTaskId,
        routeVersion: nextRouteVersion,
        status: 'ROUTED',
        taskStatus: taskRow.status,
        sourceOrgId,
        sourcePrincipalId: tx.actor.principalId,
        targetOrgId: resolvedTargetOrgId,
        serviceContractId: matchedContract?.serviceContractId ?? null,
        capabilityRef: effectiveCapabilityRef,
        lcaOrgId: computed.lcaOrgId,
        returnToOrgId,
        returnToPrincipalId,
        targetRecipientPrincipalId: resolvedRecipientId,
        hops: computed.hops,
        hopCount: computed.hopCount,
        totalHopCount: computed.totalHopCount,
        depth: computed.nextDepth,
        maxHops,
        maxDepth,
        directCallUsed: computed.directCallUsed,
        dataReturnScope: effectiveDataReturnScope,
        purpose,
        nextVisitedOrgPurposes: computed.nextVisitedOrgPurposes,
        messageId: msgId,
        mailboxReceiptId,
        reason: null,
        createdAtIso,
      };

      return {
        result: routedResult,
        targetType: 'org_route_record',
        targetId: routeId,
        auditSummary: `Routed org request ${sourceOrgId} -> ${resolvedTargetOrgId} (LCA=${computed.lcaOrgId}, v${nextRouteVersion})`,
        events: [
          {
            eventType: 'org.route.created',
            aggregateType: 'org_route_record',
            aggregateId: routeId,
            correlationKey: targetTaskId,
            payload: {
              orgRouteId: routeId,
              taskId: targetTaskId,
              routeVersion: nextRouteVersion,
              sourceOrgId,
              targetOrgId: resolvedTargetOrgId,
              lcaOrgId: computed.lcaOrgId,
              returnToOrgId,
              returnToPrincipalId,
              targetRecipientPrincipalId: resolvedRecipientId,
              serviceContractId: matchedContract?.serviceContractId ?? null,
              capabilityRef: effectiveCapabilityRef,
              hops: computed.hops,
              hopCount: computed.totalHopCount,
              depth: computed.nextDepth,
              directCallUsed: computed.directCallUsed,
              dataReturnScope: effectiveDataReturnScope,
              purpose,
              messageId: msgId,
              mailboxReceiptId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Re-computes an active cross-org route against the latest `opc.organization` tree after mid-flight reparenting (`FT-11`).
 * Never mutates prior `opc.org_route_record` rows; appends immutable `route_version = max + 1` with `status = 'RECOMPUTED'`.
 */
export async function recomputeOrgRoute(
  bus: CommandBus,
  input: RecomputeOrgRouteInput,
): Promise<CommandExecutionResult<RecomputeOrgRouteResult>> {
  const targetRouteId = input.orgRouteId !== undefined ? orgRouteId(input.orgRouteId) : null;
  const requestedTaskId = input.taskId !== undefined ? taskId(input.taskId) : null;
  if (targetRouteId === null && requestedTaskId === null) {
    throw new OpcError('VALIDATION_ERROR', 'Specify at least one of orgRouteId or taskId');
  }
  const explicitNewRouteId = input.newRouteId !== undefined ? orgRouteId(input.newRouteId) : null;
  const estimatedCostMicroUsd =
    input.estimatedCostMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.estimatedCostMicroUsd)
      : undefined;

  return await bus.execute<RecomputeOrgRouteResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'recompute_org_route',
      orgRouteId: targetRouteId,
      taskId: requestedTaskId,
      newRouteId: explicitNewRouteId,
      estimatedCostMicroUsd:
        estimatedCostMicroUsd !== undefined ? estimatedCostMicroUsd.toString() : null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.org_route_record', id: targetRouteId },
        { table: 'opc.task', id: requestedTaskId },
      ]),
    handler: async (tx) => {
      const nextRouteId = explicitNewRouteId ?? orgRouteId(randomUUID());
      if (explicitNewRouteId !== null) {
        const dup = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.org_route_record WHERE id = $1',
          [nextRouteId],
        );
        if (dup.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'New org route ID already exists', {
            orgRouteId: nextRouteId,
          });
        }
      }

      let resolvedTaskId = requestedTaskId;
      if (targetRouteId !== null) {
        const refRow = (
          await tx.client.query<{ readonly task_id: string }>(
            'SELECT task_id FROM opc.org_route_record WHERE company_id = $1 AND id = $2',
            [tx.companyId, targetRouteId],
          )
        ).rows[0];
        if (refRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Org route record not found or access denied');
        }
        const refTaskId = taskId(refRow.task_id);
        if (resolvedTaskId !== null && resolvedTaskId !== refTaskId) {
          throw new OpcError('VALIDATION_ERROR', 'orgRouteId does not belong to specified taskId', {
            orgRouteId: targetRouteId,
            taskId: resolvedTaskId,
          });
        }
        resolvedTaskId = refTaskId;
      }
      const targetTaskId = resolvedTaskId!;

      // Canonical lock order: company_guard -> organization (ASC) -> task -> org_route_record.
      const { tree, nodeMap } = await lockAndLoadOrgTree(tx.client, tx.companyId);
      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot recompute route for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      const latestRow = await lockActiveLatestOrgRouteForUpdate(
        tx.client,
        tx.companyId,
        targetTaskId,
        targetRouteId,
        'recompute route',
      );

      if (latestRow.target_org_id === null) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Cannot recompute route without a resolved target organization',
          { orgRouteId: latestRow.id },
        );
      }

      const prevSourceOrgId = orgId(latestRow.source_org_id);
      const prevSourcePrincipalId = principalId(latestRow.source_principal_id);
      const prevTargetOrgId = orgId(latestRow.target_org_id);
      const prevReturnToOrgId = orgId(latestRow.return_to_org_id);
      const prevReturnToPrincipalId = principalId(latestRow.return_to_principal_id);
      const prevServiceContractId =
        latestRow.service_contract_id !== null
          ? serviceContractId(latestRow.service_contract_id)
          : null;
      const prevDataReturnScope = parseJsonStringArray(latestRow.data_return_scope_json);

      assertOrgExistsInMapAndActive(nodeMap, prevSourceOrgId, 'Source');
      assertOrgExistsInMapAndActive(nodeMap, prevTargetOrgId, 'Target');
      assertOrgExistsInMapAndActive(nodeMap, prevReturnToOrgId, 'Return-to');

      let capabilityRef: string | undefined;
      if (prevServiceContractId !== null) {
        const contracts = await listServiceContractsInTx(tx.client, tx.companyId);
        const foundContract = contracts.find(
          (c) => c.serviceContractId === prevServiceContractId,
        );
        if (foundContract !== undefined) {
          capabilityRef = foundContract.capabilityRef;
        }
      }

      const directCallPolicies = latestRow.direct_call_used
        ? (await listDirectCallPoliciesInTx(tx.client, tx.companyId, true)).map(
            toDirectCallPolicyRule,
          )
        : [];

      const computed = computeOrgLcaRoute({
        nodes: tree.nodes,
        sourceOrgId: prevSourceOrgId,
        targetOrgId: prevTargetOrgId,
        purpose: latestRow.purpose,
        ...(capabilityRef !== undefined ? { capabilityRef } : {}),
        requestedDataReturnScope: prevDataReturnScope,
        maxHops: latestRow.max_hops,
        maxDepth: latestRow.max_depth,
        currentHopCount: latestRow.hop_count,
        currentDepth: latestRow.depth,
        previousHopCount: latestRow.hop_count,
        previousDepth: latestRow.depth,
        requestDirectCall: latestRow.direct_call_used,
        ...(latestRow.direct_call_used
          ? {
              directCallPolicies,
              ...(estimatedCostMicroUsd !== undefined ? { estimatedCostMicroUsd } : {}),
            }
          : {}),
      });

      const nextRouteVersion = latestRow.route_version + 1;
      const orgTreeSnapshotJson = canonicalizeJson(buildOrgTreeVersionSnapshot(tree));

      const createdAtIso = await insertOrgRouteRecord(tx.client, {
        companyId: tx.companyId,
        id: nextRouteId,
        taskId: targetTaskId,
        routeVersion: nextRouteVersion,
        sourceOrgId: prevSourceOrgId,
        sourcePrincipalId: prevSourcePrincipalId,
        targetOrgId: prevTargetOrgId,
        serviceContractId: prevServiceContractId,
        lcaOrgId: computed.lcaOrgId,
        returnToOrgId: prevReturnToOrgId,
        returnToPrincipalId: prevReturnToPrincipalId,
        hops: computed.hops,
        dataReturnScope: prevDataReturnScope,
        purpose: latestRow.purpose,
        hopCount: computed.totalHopCount,
        maxHops: latestRow.max_hops,
        depth: computed.nextDepth,
        maxDepth: latestRow.max_depth,
        directCallUsed: latestRow.direct_call_used,
        status: 'RECOMPUTED',
        orgTreeSnapshotJson,
      });

      const result: RecomputeOrgRouteResult = {
        orgRouteId: nextRouteId,
        previousOrgRouteId: orgRouteId(latestRow.id),
        companyId: tx.companyId,
        taskId: targetTaskId,
        routeVersion: nextRouteVersion,
        previousRouteVersion: latestRow.route_version,
        status: 'RECOMPUTED',
        sourceOrgId: prevSourceOrgId,
        sourcePrincipalId: prevSourcePrincipalId,
        targetOrgId: prevTargetOrgId,
        serviceContractId: prevServiceContractId,
        lcaOrgId: computed.lcaOrgId,
        returnToOrgId: prevReturnToOrgId,
        returnToPrincipalId: prevReturnToPrincipalId,
        hops: computed.hops,
        hopCount: computed.totalHopCount,
        depth: computed.nextDepth,
        maxHops: latestRow.max_hops,
        maxDepth: latestRow.max_depth,
        directCallUsed: computed.directCallUsed,
        dataReturnScope: prevDataReturnScope,
        purpose: latestRow.purpose,
        createdAtIso,
      };

      return {
        result,
        targetType: 'org_route_record',
        targetId: nextRouteId,
        auditSummary: `Recomputed org route ${latestRow.id} -> ${nextRouteId} (v${nextRouteVersion}, LCA=${computed.lcaOrgId})`,
        events: [
          {
            eventType: 'org.route.recomputed',
            aggregateType: 'org_route_record',
            aggregateId: nextRouteId,
            correlationKey: targetTaskId,
            payload: {
              orgRouteId: nextRouteId,
              previousOrgRouteId: latestRow.id,
              taskId: targetTaskId,
              routeVersion: nextRouteVersion,
              previousRouteVersion: latestRow.route_version,
              sourceOrgId: prevSourceOrgId,
              targetOrgId: prevTargetOrgId,
              lcaOrgId: computed.lcaOrgId,
              returnToOrgId: prevReturnToOrgId,
              returnToPrincipalId: prevReturnToPrincipalId,
              hops: computed.hops,
              hopCount: computed.totalHopCount,
              depth: computed.nextDepth,
              dataReturnScope: prevDataReturnScope,
              purpose: latestRow.purpose,
            },
          },
        ],
      };
    },
  });
}

/**
 * Enforces `DataReleaseGate` (`FT-10` anti-confused-deputy) before releasing cross-org deliverables back to `returnToPrincipalId`.
 * Rejects unauthorized scopes/targets/grants with `FORBIDDEN` (leaving Task unchanged); on pass, appends `RELEASED` route record,
 * creates immutable `RESULT` `agent_message` + `PENDING` `mailbox_receipt`, and transitions linked Task ONLY to `VERIFYING`.
 */
export async function releaseCrossOrgResult(
  bus: CommandBus,
  input: ReleaseCrossOrgResultInput,
): Promise<CommandExecutionResult<ReleaseCrossOrgResultOutput>> {
  const targetRouteId = orgRouteId(input.orgRouteId);
  const actualReturnToOrgId = orgId(input.returnToOrgId);
  const actualPurpose = assertNonEmptyText(input.purpose, 'purpose');
  if (!Array.isArray(input.requestedScopes)) {
    throw new OpcError('VALIDATION_ERROR', 'requestedScopes must be an array of strings');
  }
  const requestedScopes = [...input.requestedScopes];
  serializeJsonObject(input.resultPayload, 'resultPayload');

  let requiredSourcePermissionsOverride: readonly string[] | undefined;
  if (input.requiredSourcePermissions !== undefined) {
    if (!Array.isArray(input.requiredSourcePermissions)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'requiredSourcePermissions must be an array of strings',
      );
    }
    requiredSourcePermissionsOverride = [...input.requiredSourcePermissions];
  }

  const expectedGrantEpoch =
    input.expectedGrantEpoch !== undefined
      ? assertNonNegativeSafeInt(input.expectedGrantEpoch, 'expectedGrantEpoch')
      : undefined;
  const sourceGrantEpoch =
    input.sourceGrantEpoch !== undefined
      ? assertNonNegativeSafeInt(input.sourceGrantEpoch, 'sourceGrantEpoch')
      : undefined;
  const explicitNewRouteId = input.newRouteId !== undefined ? orgRouteId(input.newRouteId) : null;
  const requestedMessageId = input.messageId !== undefined ? messageId(input.messageId) : null;
  const messageTtlMs =
    input.messageTtlMs !== undefined
      ? assertPositiveSafeInt(input.messageTtlMs, 'messageTtlMs')
      : DEFAULT_MESSAGE_TTL_MS;

  let deniedAuditEntry: DeniedAuditEntry | null = null;
  try {
    return await bus.execute<ReleaseCrossOrgResultOutput>({
      command: 'RouteOrgRequest',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        action: 'release_cross_org_result',
        orgRouteId: targetRouteId,
        returnToOrgId: actualReturnToOrgId,
        purpose: actualPurpose,
        requestedScopes,
        requiredSourcePermissions: requiredSourcePermissionsOverride ?? null,
        expectedGrantEpoch: expectedGrantEpoch ?? null,
        sourceGrantEpoch: sourceGrantEpoch ?? null,
        newRouteId: explicitNewRouteId,
        messageId: requestedMessageId,
        messageTtlMs,
        resultPayloadHash: sha256Hex(canonicalizeJson(input.resultPayload)),
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
          { table: 'opc.org_route_record', id: targetRouteId },
          { table: 'opc.organization', id: actualReturnToOrgId },
        ]),
      handler: async (tx) => {
        const releasedRouteId = explicitNewRouteId ?? orgRouteId(randomUUID());
        if (explicitNewRouteId !== null) {
          const dupRoute = await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.org_route_record WHERE id = $1',
            [releasedRouteId],
          );
          if (dupRoute.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'New org route ID already exists', {
              orgRouteId: releasedRouteId,
            });
          }
        }

        const msgId = requestedMessageId ?? messageId(randomUUID());
        if (requestedMessageId !== null) {
          const dupMsg = await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.agent_message WHERE id = $1',
            [msgId],
          );
          if (dupMsg.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'Message ID already exists', { messageId: msgId });
          }
        }

        const refLookup = (
          await tx.client.query<{ readonly task_id: string }>(
            'SELECT task_id FROM opc.org_route_record WHERE company_id = $1 AND id = $2',
            [tx.companyId, targetRouteId],
          )
        ).rows[0];
        if (refLookup === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Org route record not found or access denied');
        }
        const targetTaskId = taskId(refLookup.task_id);

        // Canonical lock order: company_guard -> organization (ASC) -> task -> org_route_record.
        const { tree, nodeMap } = await lockAndLoadOrgTree(tx.client, tx.companyId);
        const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
        const latestRow = await lockActiveLatestOrgRouteForUpdate(
          tx.client,
          tx.companyId,
          targetTaskId,
          targetRouteId,
          'release cross-org result',
        );

        if (latestRow.target_org_id === null || latestRow.lca_org_id === null) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot release result for route missing target_org_id or lca_org_id',
            { orgRouteId: latestRow.id },
          );
        }

        const sourceOrgId = orgId(latestRow.source_org_id);
        const sourcePrincipalId = principalId(latestRow.source_principal_id);
        const expectedReturnToOrgId = orgId(latestRow.return_to_org_id);
        const returnToPrincipalId = principalId(latestRow.return_to_principal_id);
        const targetOrgId = orgId(latestRow.target_org_id);
        const lcaOrgId = orgId(latestRow.lca_org_id);
        const serviceContractRef =
          latestRow.service_contract_id !== null
            ? serviceContractId(latestRow.service_contract_id)
            : null;
        const allowedReturnScopes = parseJsonStringArray(latestRow.data_return_scope_json);

        const sourceOrgNode = nodeMap.get(sourceOrgId);
        if (sourceOrgNode === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Source organization not found or access denied');
        }

        const targetOrgNode = nodeMap.get(targetOrgId);
        if (targetOrgNode === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Target organization not found or access denied');
        }

        const isActorBoundToTargetOrg = (() => {
          if (targetOrgNode.ownerPrincipalId === tx.actor.principalId) {
            return true;
          }
          if (tx.actor.orgId === null) {
            return false;
          }
          let cursor: OrgId | null = tx.actor.orgId;
          let hops = 0;
          const maxSteps = nodeMap.size + 1;
          while (cursor !== null && hops <= maxSteps) {
            if (cursor === targetOrgId) {
              return true;
            }
            const node = nodeMap.get(cursor);
            cursor = node?.parentOrgId ?? null;
            hops += 1;
          }
          return false;
        })();

        if (!isActorBoundToTargetOrg) {
          const bindReason =
            'Authenticated sender is not bound to routed target organization or its owner';
          deniedAuditEntry = {
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'RouteOrgRequest',
            targetType: 'org_route_record',
            targetId: latestRow.id,
            reason: bindReason,
            metadata: {
              action: 'release_cross_org_result',
              orgRouteId: latestRow.id,
              taskId: targetTaskId,
              targetOrgId,
              actorOrgId: tx.actor.orgId,
              targetOwnerPrincipalId: targetOrgNode.ownerPrincipalId,
            },
          };
          throw new OpcError('FORBIDDEN', bindReason, {
            orgRouteId: latestRow.id,
            taskId: targetTaskId,
            targetOrgId,
            actorPrincipalId: tx.actor.principalId,
          });
        }

        const sourcePrincipalRow = await loadPrincipalStatusRow(
          tx.client,
          tx.companyId,
          sourcePrincipalId,
          'Source principal',
        );
        const sourceState = isPrincipalActiveAndUnrevoked(sourcePrincipalRow);

        const grantsRes = await tx.client.query<{
          readonly permission: string;
          readonly expires_at: Date | string | null;
        }>(
          `SELECT permission, expires_at
           FROM opc.grant_record
           WHERE company_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
          [tx.companyId, sourcePrincipalId],
        );
        const sourceGrants: TrustedGrant[] = grantsRes.rows.map((g) => {
          if (g.expires_at === null) {
            return { permission: g.permission };
          }
          return {
            permission: g.permission,
            expiresAtMs: parseTimestampColumn(g.expires_at, 'grant_record.expires_at').ms,
          };
        });

        let contractRequiredGrants: readonly string[] = [];
        if (serviceContractRef !== null) {
          const contracts = await listServiceContractsInTx(tx.client, tx.companyId);
          const contract = contracts.find((c) => c.serviceContractId === serviceContractRef);
          if (contract !== undefined) {
            contractRequiredGrants = contract.requiredGrants;
          }
        }

        // Caller-supplied permissions are additive only so contract requiredGrants cannot be stripped.
        const requiredPermissions = dedupeStrings([
          'org.request.route',
          ...contractRequiredGrants,
          ...(requiredSourcePermissionsOverride ?? []),
        ]);

        const gateDecision = evaluateDataReleaseGate({
          nowMs: tx.nowMs,
          sourcePrincipalActive: sourceState.active,
          sourceRevoked: sourceState.revoked,
          sourceStatus: sourceOrgNode.status,
          expectedReturnToOrgId,
          actualReturnToOrgId,
          expectedPurpose: latestRow.purpose,
          actualPurpose,
          ...(expectedGrantEpoch !== undefined ? { expectedGrantEpoch } : {}),
          ...(sourceGrantEpoch !== undefined ? { sourceGrantEpoch } : {}),
          allowedReturnScopes,
          requestedScopes,
          sourceGrants,
          requiredPermissions,
        });

        if (!gateDecision.allowed) {
          deniedAuditEntry = {
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'RouteOrgRequest',
            targetType: 'org_route_record',
            targetId: latestRow.id,
            reason: gateDecision.reason,
            metadata: {
              action: 'release_cross_org_result',
              orgRouteId: latestRow.id,
              taskId: targetTaskId,
              returnToOrgId: actualReturnToOrgId,
              expectedReturnToOrgId,
              purpose: actualPurpose,
              expectedPurpose: latestRow.purpose,
              requestedScopes,
              allowedReturnScopes,
              ...(gateDecision.deniedScopes !== undefined
                ? { deniedScopes: gateDecision.deniedScopes }
                : {}),
            },
          };
          throw new OpcError(gateDecision.code, gateDecision.reason, {
            orgRouteId: latestRow.id,
            taskId: targetTaskId,
            ...(gateDecision.deniedScopes !== undefined
              ? { deniedScopes: gateDecision.deniedScopes }
              : {}),
          });
        }

        assertOrgExistsInMapAndActive(nodeMap, expectedReturnToOrgId, 'Return-to');
        assertOrgExistsInMapAndActive(nodeMap, targetOrgId, 'Target');
        const returnToPrincipalRow = await loadPrincipalStatusRow(
          tx.client,
          tx.companyId,
          returnToPrincipalId,
          'Return-to principal',
        );
        assertActivePrincipalRow(returnToPrincipalRow, 'Return-to principal');

        if (taskRow.status !== 'VERIFYING') {
          assertTaskTransition(taskRow.status, 'VERIFYING');
        }

        const nextRouteVersion = latestRow.route_version + 1;
        const orgTreeSnapshotJson = canonicalizeJson(buildOrgTreeVersionSnapshot(tree));

        const createdAtIso = await insertOrgRouteRecord(tx.client, {
          companyId: tx.companyId,
          id: releasedRouteId,
          taskId: targetTaskId,
          routeVersion: nextRouteVersion,
          sourceOrgId,
          sourcePrincipalId,
          targetOrgId,
          serviceContractId: serviceContractRef,
          lcaOrgId,
          returnToOrgId: expectedReturnToOrgId,
          returnToPrincipalId,
          hops: parseJsonStringArray(latestRow.route_hops_json).map((id) => orgId(id)),
          dataReturnScope: allowedReturnScopes,
          purpose: latestRow.purpose,
          hopCount: latestRow.hop_count,
          maxHops: latestRow.max_hops,
          depth: latestRow.depth,
          maxDepth: latestRow.max_depth,
          directCallUsed: latestRow.direct_call_used,
          status: 'RELEASED',
          orgTreeSnapshotJson,
        });

        const normalizedRequestedScopes = normalizeScopeList(requestedScopes, 'requestedScopes');
        const resultPayloadJson = canonicalizeJson({
          orgRouteId: releasedRouteId,
          sourceRouteId: latestRow.id,
          routeVersion: nextRouteVersion,
          taskId: targetTaskId,
          returnToOrgId: expectedReturnToOrgId,
          returnToPrincipalId,
          purpose: latestRow.purpose,
          requestedScopes: normalizedRequestedScopes,
          result: input.resultPayload,
        });

        const { mailboxReceiptId } = await insertMailboxMessageAndReceipt(tx.client, {
          companyId: tx.companyId,
          messageId: msgId,
          senderId: tx.actor.principalId,
          recipientId: returnToPrincipalId,
          taskId: targetTaskId,
          messageType: 'RESULT',
          idempotencyKey: `release:${releasedRouteId}`,
          correlationId: targetTaskId,
          routeRef: releasedRouteId,
          routeVersion: nextRouteVersion,
          scopeRef: canonicalizeJson(normalizedRequestedScopes),
          payloadJson: resultPayloadJson,
          requestHashInput: {
            action: 'release_cross_org_result',
            releasedRouteId,
            sourceRouteId: latestRow.id,
            routeVersion: nextRouteVersion,
            senderId: tx.actor.principalId,
            recipientId: returnToPrincipalId,
            taskId: targetTaskId,
          },
          ttlMs: messageTtlMs,
        });

        const events: CommandOutboxEventInput[] = [
          {
            eventType: 'org.route.result_released',
            aggregateType: 'org_route_record',
            aggregateId: releasedRouteId,
            correlationKey: targetTaskId,
            payload: {
              orgRouteId: releasedRouteId,
              previousOrgRouteId: latestRow.id,
              taskId: targetTaskId,
              routeVersion: nextRouteVersion,
              returnToOrgId: expectedReturnToOrgId,
              returnToPrincipalId,
              releasedScopes: normalizedRequestedScopes,
              purpose: latestRow.purpose,
              messageId: msgId,
              mailboxReceiptId,
              taskStatus: 'VERIFYING',
            },
          },
        ];

        if (taskRow.status !== 'VERIFYING') {
          const taskUpdateRes = await tx.client.query<{ readonly version: string | number }>(
            `UPDATE opc.task
             SET status = 'VERIFYING',
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2 AND version = $3
             RETURNING version`,
            [tx.companyId, targetTaskId, taskRow.version],
          );
          if (taskUpdateRes.rows[0] === undefined) {
            throw new OpcError('CONFLICT_CAS', 'Task CAS update conflicted during result release');
          }
          const nextTaskVersion = parseSafeIntColumn(
            taskUpdateRes.rows[0].version,
            'task.version',
          );
          events.push({
            eventType: 'task.transitioned',
            aggregateType: 'task',
            aggregateId: targetTaskId,
            correlationKey: targetTaskId,
            payload: {
              taskId: targetTaskId,
              fromStatus: taskRow.status,
              toStatus: 'VERIFYING',
              version: nextTaskVersion,
              reason: 'cross_org_result_released',
              completedAt: null,
            },
          });
        }

        const output: ReleaseCrossOrgResultOutput = {
          orgRouteId: releasedRouteId,
          previousOrgRouteId: orgRouteId(latestRow.id),
          companyId: tx.companyId,
          taskId: targetTaskId,
          routeVersion: nextRouteVersion,
          status: 'RELEASED',
          taskStatus: 'VERIFYING',
          returnToOrgId: expectedReturnToOrgId,
          returnToPrincipalId,
          releasedScopes: normalizedRequestedScopes,
          purpose: latestRow.purpose,
          messageId: msgId,
          mailboxReceiptId,
          createdAtIso,
        };

        return {
          result: output,
          targetType: 'org_route_record',
          targetId: releasedRouteId,
          auditSummary: `Released cross-org result for route ${latestRow.id} -> ${releasedRouteId} to ${returnToPrincipalId} (task=VERIFYING)`,
          events,
        };
      },
    });
  } catch (error) {
    if (deniedAuditEntry !== null && !wasDeniedAuditRecorded(error)) {
      await bus.recordDeniedAudit(deniedAuditEntry);
    }
    throw error;
  }
}

/**
 * Lists historical and latest `opc.org_route_record` entries scoped to caller's company (`QueryAuthorizedView`).
 */
export async function listOrgRoutes(
  bus: CommandBus,
  input: ListOrgRoutesInput,
): Promise<CommandExecutionResult<readonly OrgRouteRecordView[]>> {
  const filterTaskId = input.taskId !== undefined ? taskId(input.taskId) : undefined;
  if (input.status !== undefined && !ORG_ROUTE_STATUSES.includes(input.status)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid org route status: ${String(input.status)}`);
  }
  const latestOnly = input.latestOnly === true;

  return await bus.execute<readonly OrgRouteRecordView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListOrgRoutes',
      taskId: filterTaskId ?? null,
      status: input.status ?? null,
      latestOnly,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: filterTaskId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      const baseConditions: string[] = ['company_id = $1'];
      if (filterTaskId !== undefined) {
        params.push(filterTaskId);
        baseConditions.push(`task_id = $${params.length}`);
      }

      let sql: string;
      if (latestOnly) {
        const statusCondition =
          input.status !== undefined
            ? (() => {
                params.push(input.status);
                return `AND status = $${params.length}`;
              })()
            : '';
        sql = `
          WITH ranked AS (
            SELECT ${ORG_ROUTE_COLUMNS},
                   ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY route_version DESC) AS rn
            FROM opc.org_route_record
            WHERE ${baseConditions.join(' AND ')}
          )
          SELECT ${ORG_ROUTE_COLUMNS}
          FROM ranked
          WHERE rn = 1 ${statusCondition}
          ORDER BY created_at ASC, route_version ASC, id ASC
        `;
      } else {
        if (input.status !== undefined) {
          params.push(input.status);
          baseConditions.push(`status = $${params.length}`);
        }
        sql = `
          SELECT ${ORG_ROUTE_COLUMNS}
          FROM opc.org_route_record
          WHERE ${baseConditions.join(' AND ')}
          ORDER BY created_at ASC, route_version ASC, id ASC
        `;
      }

      const res = await tx.client.query<RawOrgRouteRow>(sql, params);
      const views = res.rows.map(mapOrgRouteRow);

      return {
        result: views,
        targetType: 'org_route_record',
        targetId: filterTaskId ?? tx.companyId,
        auditSummary: `Listed ${views.length} org route record(s)`,
      };
    },
  });
}

/**
 * Proposes a new `DRAFT` `opc.goal_version` revision on a task (`RouteOrgRequest`).
 */
export async function proposeGoal(
  bus: CommandBus,
  input: ProposeGoalInput,
): Promise<CommandExecutionResult<GoalVersionView>> {
  const requestedGoalId =
    input.goalVersionId !== undefined ? goalVersionId(input.goalVersionId) : null;
  const targetTaskId = taskId(input.taskId);
  const title = assertNonEmptyText(input.title, 'title');
  const specObj = input.spec ?? {};
  const specJson = serializeJsonObject(specObj, 'spec');

  return await bus.execute<GoalVersionView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'propose_goal',
      goalVersionId: requestedGoalId,
      taskId: targetTaskId,
      title,
      spec: specObj,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId },
      ]),
    handler: async (tx) => {
      const assignedGoalId = requestedGoalId ?? goalVersionId(randomUUID());
      if (requestedGoalId !== null) {
        const dup = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.goal_version WHERE id = $1',
          [assignedGoalId],
        );
        if (dup.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Goal version ID already exists', {
            goalVersionId: assignedGoalId,
          });
        }
      }

      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot propose goal for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      const existingRes = await tx.client.query<{ readonly version_num: number }>(
        `SELECT version_num
         FROM opc.goal_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const nextVersionNum =
        (existingRes.rows[existingRes.rows.length - 1]?.version_num ?? 0) + 1;

      const insertedRes = await tx.client.query<RawGoalVersionRow>(
        `INSERT INTO opc.goal_version (
           company_id, id, task_id, version_num, title, spec_json, status, proposer_principal_id
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'DRAFT', $7)
         RETURNING ${GOAL_VERSION_COLUMNS}`,
        [
          tx.companyId,
          assignedGoalId,
          targetTaskId,
          nextVersionNum,
          title,
          specJson,
          tx.actor.principalId,
        ],
      );
      const view = mapGoalVersionRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'goal_version',
        targetId: view.goalVersionId,
        auditSummary: `Proposed goal v${view.versionNum} ("${title}") for task ${targetTaskId}`,
        events: [
          {
            eventType: 'org.goal.proposed',
            aggregateType: 'goal_version',
            aggregateId: view.goalVersionId,
            correlationKey: targetTaskId,
            payload: {
              goalVersionId: view.goalVersionId,
              taskId: targetTaskId,
              versionNum: view.versionNum,
              title: view.title,
              status: view.status,
              proposerPrincipalId: view.proposerPrincipalId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Reviews a goal version (`DRAFT -> REVIEWING -> APPROVED | REJECTED`), enforcing Separation of Duties (`reviewer !== proposer`)
 * and CAS `expectedVersion`. Approving atomically supersedes any previously `APPROVED` goal on the task (`RouteOrgRequest`).
 */
export async function reviewGoal(
  bus: CommandBus,
  input: ReviewGoalInput,
): Promise<CommandExecutionResult<GoalVersionView>> {
  const targetGoalId = goalVersionId(input.goalVersionId);
  if (!GOAL_REVIEW_DECISIONS.includes(input.decision)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid goal review decision: ${String(input.decision)}`);
  }
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const notes =
    input.notes !== undefined ? assertNonEmptyText(input.notes, 'notes') : null;

  return await bus.execute<GoalVersionView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'review_goal',
      goalVersionId: targetGoalId,
      decision: input.decision,
      expectedVersion,
      notes,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.goal_version', id: targetGoalId },
      ]),
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.goal_version WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetGoalId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Goal version not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: company_guard -> task -> goal_version.
      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot review goal for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      const goalsRes = await tx.client.query<RawGoalVersionRow>(
        `SELECT ${GOAL_VERSION_COLUMNS}
         FROM opc.goal_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const targetRow = goalsRes.rows.find((row) => row.id === targetGoalId);
      if (targetRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Goal version not found or access denied');
      }

      if (targetRow.proposer_principal_id === tx.actor.principalId) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Goal proposer cannot review their own goal version',
          {
            goalVersionId: targetGoalId,
            proposerPrincipalId: targetRow.proposer_principal_id,
            actorPrincipalId: tx.actor.principalId,
          },
        );
      }

      const actualVersion = parseSafeIntColumn(targetRow.version, 'goal_version.version');
      if (actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Goal version CAS mismatch', {
          goalVersionId: targetGoalId,
          expectedVersion,
          actualVersion,
        });
      }

      const targetStatus: GoalVersionStatus =
        input.decision === 'REVIEWING'
          ? 'REVIEWING'
          : input.decision === 'APPROVE'
            ? 'APPROVED'
            : 'REJECTED';

      if (targetStatus === 'REVIEWING') {
        assertGoalVersionTransition(targetRow.status, 'REVIEWING');
      } else if (targetRow.status === 'DRAFT') {
        assertGoalVersionTransition('DRAFT', 'REVIEWING');
        assertGoalVersionTransition('REVIEWING', targetStatus);
      } else {
        assertGoalVersionTransition(targetRow.status, targetStatus);
      }

      let supersededGoalVersionId: GoalVersionId | null = null;
      if (targetStatus === 'APPROVED') {
        const prevApproved = goalsRes.rows.find(
          (row) => row.id !== targetGoalId && row.status === 'APPROVED',
        );
        if (prevApproved !== undefined) {
          assertGoalVersionTransition('APPROVED', 'SUPERSEDED');
          await tx.client.query(
            `UPDATE opc.goal_version
             SET status = 'SUPERSEDED',
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2 AND status = 'APPROVED'`,
            [tx.companyId, prevApproved.id],
          );
          supersededGoalVersionId = goalVersionId(prevApproved.id);
        }
      }

      const updatedRes = await tx.client.query<RawGoalVersionRow>(
        `UPDATE opc.goal_version
         SET status = $3,
             reviewer_principal_id = $4,
             review_notes = COALESCE($5, review_notes),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $6
         RETURNING ${GOAL_VERSION_COLUMNS}`,
        [
          tx.companyId,
          targetGoalId,
          targetStatus,
          tx.actor.principalId,
          notes,
          expectedVersion,
        ],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Goal version review CAS update conflicted');
      }

      const view: GoalVersionView = {
        ...mapGoalVersionRow(updatedRow),
        supersededGoalVersionId,
      };

      return {
        result: view,
        targetType: 'goal_version',
        targetId: view.goalVersionId,
        auditSummary: `Reviewed goal ${view.goalVersionId} (${targetRow.status} -> ${view.status})`,
        events: [
          {
            eventType: 'org.goal.reviewed',
            aggregateType: 'goal_version',
            aggregateId: view.goalVersionId,
            correlationKey: targetTaskId,
            payload: {
              goalVersionId: view.goalVersionId,
              taskId: targetTaskId,
              versionNum: view.versionNum,
              fromStatus: targetRow.status,
              status: view.status,
              reviewerPrincipalId: view.reviewerPrincipalId,
              supersededGoalVersionId,
              version: view.version,
            },
          },
        ],
      };
    },
  });
}

/**
 * Lists all `opc.goal_version` revisions for a task (`QueryAuthorizedView`).
 */
export async function listGoalVersions(
  bus: CommandBus,
  input: ListGoalVersionsInput,
): Promise<CommandExecutionResult<readonly GoalVersionView[]>> {
  const targetTaskId = taskId(input.taskId);

  return await bus.execute<readonly GoalVersionView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: { view: 'ListGoalVersions', taskId: targetTaskId },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId },
      ]),
    handler: async (tx) => {
      const taskExists = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
        [tx.companyId, targetTaskId],
      );
      if (taskExists.rows[0] === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      const res = await tx.client.query<RawGoalVersionRow>(
        `SELECT ${GOAL_VERSION_COLUMNS}
         FROM opc.goal_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC`,
        [tx.companyId, targetTaskId],
      );
      return {
        result: res.rows.map(mapGoalVersionRow),
        targetType: 'goal_version',
        targetId: targetTaskId,
        auditSummary: `Listed ${res.rows.length} goal version(s) for task ${targetTaskId}`,
      };
    },
  });
}

/**
 * Proposes a new `DRAFT` `opc.plan_version` revision on a task (`RouteOrgRequest`).
 */
export async function proposePlan(
  bus: CommandBus,
  input: ProposePlanInput,
): Promise<CommandExecutionResult<PlanVersionView>> {
  const requestedPlanId =
    input.planVersionId !== undefined ? planVersionId(input.planVersionId) : null;
  const targetTaskId = taskId(input.taskId);
  const targetGoalVersionId =
    input.goalVersionId !== undefined && input.goalVersionId !== null
      ? goalVersionId(input.goalVersionId)
      : null;

  if (!Array.isArray(input.steps)) {
    throw new OpcError('VALIDATION_ERROR', 'steps must be an array of objects');
  }
  for (let i = 0; i < input.steps.length; i++) {
    if (!isPlainRecord(input.steps[i])) {
      throw new OpcError('VALIDATION_ERROR', `steps[${i}] must be a plain object`);
    }
  }
  const stepsJson = canonicalizeJson(input.steps);

  return await bus.execute<PlanVersionView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'propose_plan',
      planVersionId: requestedPlanId,
      taskId: targetTaskId,
      goalVersionId: targetGoalVersionId,
      steps: input.steps,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId },
        { table: 'opc.goal_version', id: targetGoalVersionId },
      ]),
    handler: async (tx) => {
      const assignedPlanId = requestedPlanId ?? planVersionId(randomUUID());
      if (requestedPlanId !== null) {
        const dup = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.plan_version WHERE id = $1',
          [assignedPlanId],
        );
        if (dup.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Plan version ID already exists', {
            planVersionId: assignedPlanId,
          });
        }
      }

      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot propose plan for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      if (targetGoalVersionId !== null) {
        const goalRow = (
          await tx.client.query<{ readonly task_id: string; readonly status: GoalVersionStatus }>(
            `SELECT task_id, status
             FROM opc.goal_version
             WHERE company_id = $1 AND id = $2
             FOR SHARE`,
            [tx.companyId, targetGoalVersionId],
          )
        ).rows[0];
        if (goalRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Goal version not found or access denied');
        }
        if (goalRow.task_id !== targetTaskId) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'goalVersionId does not belong to target task',
            { goalVersionId: targetGoalVersionId, taskId: targetTaskId },
          );
        }
        if (goalRow.status === 'REJECTED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot propose plan against a REJECTED goal version',
            { goalVersionId: targetGoalVersionId },
          );
        }
      }

      const existingRes = await tx.client.query<{ readonly version_num: number }>(
        `SELECT version_num
         FROM opc.plan_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const nextVersionNum =
        (existingRes.rows[existingRes.rows.length - 1]?.version_num ?? 0) + 1;

      const insertedRes = await tx.client.query<RawPlanVersionRow>(
        `INSERT INTO opc.plan_version (
           company_id, id, task_id, goal_version_id, version_num, steps_json,
           status, proposer_principal_id
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'DRAFT', $7)
         RETURNING ${PLAN_VERSION_COLUMNS}`,
        [
          tx.companyId,
          assignedPlanId,
          targetTaskId,
          targetGoalVersionId,
          nextVersionNum,
          stepsJson,
          tx.actor.principalId,
        ],
      );
      const view = mapPlanVersionRow(insertedRes.rows[0]!);

      return {
        result: view,
        targetType: 'plan_version',
        targetId: view.planVersionId,
        auditSummary: `Proposed plan v${view.versionNum} for task ${targetTaskId}`,
        events: [
          {
            eventType: 'org.plan.proposed',
            aggregateType: 'plan_version',
            aggregateId: view.planVersionId,
            correlationKey: targetTaskId,
            payload: {
              planVersionId: view.planVersionId,
              taskId: targetTaskId,
              goalVersionId: view.goalVersionId,
              versionNum: view.versionNum,
              status: view.status,
              proposerPrincipalId: view.proposerPrincipalId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Validates or rejects a plan version (`DRAFT -> VALIDATED | REJECTED`), enforcing Separation of Duties (`validator !== proposer`)
 * and CAS `expectedVersion` (`RouteOrgRequest`).
 */
export async function validatePlan(
  bus: CommandBus,
  input: ValidatePlanInput,
): Promise<CommandExecutionResult<PlanVersionView>> {
  const targetPlanId = planVersionId(input.planVersionId);
  if (!PLAN_VALIDATION_DECISIONS.includes(input.decision)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid plan validation decision: ${String(input.decision)}`,
    );
  }
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const notes =
    input.notes !== undefined ? assertNonEmptyText(input.notes, 'notes') : null;

  return await bus.execute<PlanVersionView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'validate_plan',
      planVersionId: targetPlanId,
      decision: input.decision,
      expectedVersion,
      notes,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.plan_version', id: targetPlanId },
      ]),
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.plan_version WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetPlanId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Plan version not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: company_guard -> task -> plan_version.
      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot validate plan for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      const planRow = (
        await tx.client.query<RawPlanVersionRow>(
          `SELECT ${PLAN_VERSION_COLUMNS}
           FROM opc.plan_version
           WHERE company_id = $1 AND id = $2
           FOR UPDATE`,
          [tx.companyId, targetPlanId],
        )
      ).rows[0];
      if (planRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Plan version not found or access denied');
      }

      if (planRow.proposer_principal_id === tx.actor.principalId) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Plan proposer cannot validate their own plan version',
          {
            planVersionId: targetPlanId,
            proposerPrincipalId: planRow.proposer_principal_id,
            actorPrincipalId: tx.actor.principalId,
          },
        );
      }

      const actualVersion = parseSafeIntColumn(planRow.version, 'plan_version.version');
      if (actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Plan version CAS mismatch', {
          planVersionId: targetPlanId,
          expectedVersion,
          actualVersion,
        });
      }

      const targetStatus: PlanVersionStatus =
        input.decision === 'VALIDATE' ? 'VALIDATED' : 'REJECTED';
      assertPlanVersionTransition(planRow.status, targetStatus);

      const updatedRes = await tx.client.query<RawPlanVersionRow>(
        `UPDATE opc.plan_version
         SET status = $3,
             validator_principal_id = $4,
             validation_notes = COALESCE($5, validation_notes),
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $6
         RETURNING ${PLAN_VERSION_COLUMNS}`,
        [
          tx.companyId,
          targetPlanId,
          targetStatus,
          tx.actor.principalId,
          notes,
          expectedVersion,
        ],
      );
      const updatedRow = updatedRes.rows[0];
      if (updatedRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Plan version validation CAS update conflicted');
      }
      const view = mapPlanVersionRow(updatedRow);

      return {
        result: view,
        targetType: 'plan_version',
        targetId: view.planVersionId,
        auditSummary: `Validated plan ${view.planVersionId} (${planRow.status} -> ${view.status})`,
        events: [
          {
            eventType: 'org.plan.validated',
            aggregateType: 'plan_version',
            aggregateId: view.planVersionId,
            correlationKey: targetTaskId,
            payload: {
              planVersionId: view.planVersionId,
              taskId: targetTaskId,
              versionNum: view.versionNum,
              fromStatus: planRow.status,
              status: view.status,
              validatorPrincipalId: view.validatorPrincipalId,
              version: view.version,
            },
          },
        ],
      };
    },
  });
}

/**
 * Atomically activates a `VALIDATED` plan revision (`RouteOrgRequest`) with CAS on both task and plan versions,
 * enforcing `PROD-04` in-flight guards (`active lease`, `PENDING wait_registration`, `UNKNOWN/in-flight dispatch_attempt`),
 * superseding any prior `ACTIVE` plan, and strictly NEVER resetting or altering `opc.envelope` budgets.
 */
export async function activatePlanRevision(
  bus: CommandBus,
  input: ActivatePlanRevisionInput,
): Promise<CommandExecutionResult<ActivatePlanRevisionResult>> {
  const targetPlanId = planVersionId(input.planVersionId);
  const expectedTaskVersion = assertPositiveSafeInt(
    input.expectedTaskVersion,
    'expectedTaskVersion',
  );
  const expectedPlanVersion = assertPositiveSafeInt(
    input.expectedPlanVersion,
    'expectedPlanVersion',
  );

  return await bus.execute<ActivatePlanRevisionResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'activate_plan_revision',
      planVersionId: targetPlanId,
      expectedTaskVersion,
      expectedPlanVersion,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.plan_version', id: targetPlanId },
      ]),
    handler: async (tx) => {
      const lookupRow = (
        await tx.client.query<{ readonly task_id: string }>(
          'SELECT task_id FROM opc.plan_version WHERE company_id = $1 AND id = $2',
          [tx.companyId, targetPlanId],
        )
      ).rows[0];
      if (lookupRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Plan version not found or access denied');
      }
      const targetTaskId = taskId(lookupRow.task_id);

      // Canonical lock order: company_guard -> task -> goal_version -> plan_version -> step/lease/wait_registration -> dispatch_attempt.
      const taskRow = await lockTaskForUpdate(tx.client, tx.companyId, targetTaskId);
      if (TERMINAL_OR_CANCELLING_TASK_STATUSES.has(taskRow.status)) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot activate plan revision for task in status ${taskRow.status}`,
          { taskId: targetTaskId, status: taskRow.status },
        );
      }

      const goalsRes = await tx.client.query<RawGoalVersionRow>(
        `SELECT ${GOAL_VERSION_COLUMNS}
         FROM opc.goal_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );

      const plansRes = await tx.client.query<RawPlanVersionRow>(
        `SELECT ${PLAN_VERSION_COLUMNS}
         FROM opc.plan_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const targetPlanRow = plansRes.rows.find((row) => row.id === targetPlanId);
      if (targetPlanRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Plan version not found or access denied');
      }

      if (taskRow.version !== expectedTaskVersion) {
        throw new OpcError('CONFLICT_CAS', 'Task version CAS mismatch during plan activation', {
          taskId: targetTaskId,
          expectedTaskVersion,
          actualTaskVersion: taskRow.version,
        });
      }

      const actualPlanVersion = parseSafeIntColumn(targetPlanRow.version, 'plan_version.version');
      if (actualPlanVersion !== expectedPlanVersion) {
        throw new OpcError('CONFLICT_CAS', 'Plan version CAS mismatch during plan activation', {
          planVersionId: targetPlanId,
          expectedPlanVersion,
          actualPlanVersion,
        });
      }

      assertPlanVersionTransition(targetPlanRow.status, 'ACTIVE');
      if (targetPlanRow.goal_version_id !== null) {
        const linkedGoalRow = goalsRes.rows.find(
          (row) => row.id === targetPlanRow.goal_version_id,
        );
        if (linkedGoalRow === undefined) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Linked goal version not found or access denied',
          );
        }
        if (linkedGoalRow.status !== 'APPROVED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Cannot activate plan revision linked to goal version in status ${linkedGoalRow.status}; expected APPROVED`,
            {
              planVersionId: targetPlanId,
              goalVersionId: linkedGoalRow.id,
              goalStatus: linkedGoalRow.status,
            },
          );
        }
      }

      if (
        targetPlanRow.validator_principal_id === null ||
        targetPlanRow.validator_principal_id === targetPlanRow.proposer_principal_id
      ) {
        throw new OpcError(
          'SEPARATION_OF_DUTIES_VIOLATION',
          'Plan version must be validated by a distinct principal before activation',
          { planVersionId: targetPlanId },
        );
      }

      // Lock step rows before checking active lease / wait_registration / dispatch_attempt (canonical order).
      await tx.client.query(
        `SELECT id FROM opc.step WHERE company_id = $1 AND task_id = $2 ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );

      const activeLeasesRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.lease
         WHERE company_id = $1 AND task_id = $2 AND active = true
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const pendingWaitsRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.wait_registration
         WHERE company_id = $1 AND task_id = $2 AND state = 'PENDING'
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );
      const unresolvedAttemptsRes = await tx.client.query<{ readonly id: string }>(
        `SELECT id
         FROM opc.dispatch_attempt
         WHERE company_id = $1
           AND task_id = $2
           AND status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetTaskId],
      );

      if (
        activeLeasesRes.rows.length > 0 ||
        pendingWaitsRes.rows.length > 0 ||
        unresolvedAttemptsRes.rows.length > 0
      ) {
        throw new OpcError(
          'RESOURCE_BUSY',
          'Cannot activate plan revision while task has active leases, pending waits, or unresolved dispatch attempts',
          {
            taskId: targetTaskId,
            planVersionId: targetPlanId,
            activeLeaseCount: activeLeasesRes.rows.length,
            pendingWaitCount: pendingWaitsRes.rows.length,
            unresolvedAttemptCount: unresolvedAttemptsRes.rows.length,
            activeLeaseIds: activeLeasesRes.rows.map((r) => r.id),
            pendingWaitIds: pendingWaitsRes.rows.map((r) => r.id),
            unresolvedAttemptIds: unresolvedAttemptsRes.rows.map((r) => r.id),
          },
        );
      }

      let supersededPlanVersionId: PlanVersionId | null = null;
      const priorActivePlan = plansRes.rows.find(
        (row) => row.id !== targetPlanId && row.status === 'ACTIVE',
      );
      if (priorActivePlan !== undefined) {
        assertPlanVersionTransition('ACTIVE', 'SUPERSEDED');
        await tx.client.query(
          `UPDATE opc.plan_version
           SET status = 'SUPERSEDED',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE'`,
          [tx.companyId, priorActivePlan.id],
        );
        supersededPlanVersionId = planVersionId(priorActivePlan.id);
      }

      const activatedPlanRes = await tx.client.query<RawPlanVersionRow>(
        `UPDATE opc.plan_version
         SET status = 'ACTIVE',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $3
         RETURNING ${PLAN_VERSION_COLUMNS}`,
        [tx.companyId, targetPlanId, expectedPlanVersion],
      );
      const activatedPlanRow = activatedPlanRes.rows[0];
      if (activatedPlanRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Plan activation CAS update conflicted');
      }

      const updatedTaskRes = await tx.client.query<{
        readonly plan_version: number;
        readonly version: string | number;
      }>(
        `UPDATE opc.task
         SET plan_version = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND version = $4
         RETURNING plan_version, version`,
        [tx.companyId, targetTaskId, activatedPlanRow.version_num, expectedTaskVersion],
      );
      const updatedTaskRow = updatedTaskRes.rows[0];
      if (updatedTaskRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Task CAS update conflicted during plan activation');
      }

      const planView = mapPlanVersionRow(activatedPlanRow);
      const nextTaskVersion = parseSafeIntColumn(updatedTaskRow.version, 'task.version');
      const result: ActivatePlanRevisionResult = {
        ...planView,
        taskPlanVersion: updatedTaskRow.plan_version,
        taskVersion: nextTaskVersion,
        supersededPlanVersionId,
      };

      return {
        result,
        targetType: 'plan_version',
        targetId: result.planVersionId,
        auditSummary: `Activated plan v${result.versionNum} (${result.planVersionId}) on task ${targetTaskId}`,
        events: [
          {
            eventType: 'org.plan.activated',
            aggregateType: 'plan_version',
            aggregateId: result.planVersionId,
            correlationKey: targetTaskId,
            payload: {
              planVersionId: result.planVersionId,
              taskId: targetTaskId,
              versionNum: result.versionNum,
              taskPlanVersion: result.taskPlanVersion,
              taskVersion: result.taskVersion,
              supersededPlanVersionId,
              validatorPrincipalId: result.validatorPrincipalId,
            },
          },
        ],
      };
    },
  });
}

/**
 * Lists all `opc.plan_version` revisions for a task (`QueryAuthorizedView`).
 */
export async function listPlanVersions(
  bus: CommandBus,
  input: ListPlanVersionsInput,
): Promise<CommandExecutionResult<readonly PlanVersionView[]>> {
  const targetTaskId = taskId(input.taskId);

  return await bus.execute<readonly PlanVersionView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: { view: 'ListPlanVersions', taskId: targetTaskId },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.task', id: targetTaskId },
      ]),
    handler: async (tx) => {
      const taskExists = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
        [tx.companyId, targetTaskId],
      );
      if (taskExists.rows[0] === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
      }
      const res = await tx.client.query<RawPlanVersionRow>(
        `SELECT ${PLAN_VERSION_COLUMNS}
         FROM opc.plan_version
         WHERE company_id = $1 AND task_id = $2
         ORDER BY version_num ASC`,
        [tx.companyId, targetTaskId],
      );
      return {
        result: res.rows.map(mapPlanVersionRow),
        targetType: 'plan_version',
        targetId: targetTaskId,
        auditSummary: `Listed ${res.rows.length} plan version(s) for task ${targetTaskId}`,
      };
    },
  });
}
