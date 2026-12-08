import { createHash, randomUUID } from 'node:crypto';
import {
  AGENT_LIFECYCLES,
  BLUEPRINT_STATUSES,
  MANIFEST_STATUSES,
  assertAgentLifecycleTransition,
  assertBlueprintTransition,
  assertHeadcountAdmission,
  assertManifestTransition,
  assertRunTransition,
  assertStepTransition,
  evaluateEvolutionFirewall,
  evaluateRetirementReadiness,
  type AgentLifecycle,
  type BlueprintStatus,
  type ManifestStatus,
  type QuotaPolicy,
  type RetirementBlockerCounts,
  type RetirementReadinessResult,
  type RunStatus,
  type StepStatus,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  delegateEnvelopeInTx,
  generateApiToken,
  parseBigIntColumn,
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
  blueprintId,
  canonicalizeJson,
  companyId,
  envelopeId,
  leaseId,
  manifestId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  runId,
  stepId,
  type BlueprintId,
  type CompanyId,
  type EnvelopeId,
  type LeaseId,
  type ManifestId,
  type MicroUsd,
  type OrgId,
  type PrincipalId,
  type RunId,
  type StepId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

export const BLUEPRINT_REVIEW_DECISIONS = ['REVIEWING', 'APPROVE', 'REJECT'] as const;
export type BlueprintReviewDecision = (typeof BLUEPRINT_REVIEW_DECISIONS)[number];

export const MANIFEST_EVALUATION_DECISIONS = ['EVALUATING', 'PASS_TO_TRIAL', 'REJECT'] as const;
export type ManifestEvaluationDecision = (typeof MANIFEST_EVALUATION_DECISIONS)[number];

/**
 * Governance and lifecycle permissions that compiled agents are NEVER permitted to hold.
 */
export const FORBIDDEN_AGENT_GRANTS: ReadonlySet<string> = new Set([
  'company.quota.set',
  'company.bootstrap',
  'company.stop',
  'company.rearm',
  'agent.lifecycle.manage',
  'audit.read_all',
  'action.approve',
  'action.reconcile',
  'usage.settle',
  'capability.publish',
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

const BLUEPRINT_COLUMNS = `
  company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
  spec_json, touched_domains_json, protected_domain_flags_json, state, state_version,
  author_principal_id, reviewer_principal_id, review_notes, created_at, updated_at
`;

const MANIFEST_COLUMNS = `
  company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
  compiled_spec_json, allowed_operations_json, pinned_dependencies_json, required_grants_json,
  trial_budget_cap_micro_usd, state, state_version, author_principal_id, compiler_principal_id,
  evaluator_principal_id, evaluation_rubric_ref, evaluation_summary_json,
  release_approver_principal_id, revoker_principal_id, created_at, updated_at
`;

export interface BlueprintDependencyInput {
  readonly id: string;
  readonly version: string;
  readonly dependsOn?: readonly string[];
}

export interface PinnedManifestDependency {
  readonly id: string;
  readonly version: string;
  readonly dependsOn: readonly string[];
}

export interface BlueprintSpecView {
  readonly gapRationale: string;
  readonly costComparison: Record<string, unknown> | string;
  readonly requestedGrants: readonly string[];
  readonly allowedOperations: readonly string[];
  readonly dependencies: readonly PinnedManifestDependency[];
  readonly evaluationRef: string | null;
  readonly retirementRuleRef: string | null;
  readonly trialBudgetCapMicroUsd: string | null;
}

export interface AgentBlueprintView {
  readonly blueprintId: BlueprintId;
  readonly companyId: CompanyId;
  readonly blueprintKey: string;
  readonly versionNum: number;
  readonly homeOrgId: OrgId;
  readonly roleRef: string;
  readonly missionRef: string;
  readonly spec: BlueprintSpecView;
  readonly touchedDomains: readonly string[];
  readonly touchesProtectedFlag: boolean;
  readonly state: BlueprintStatus;
  readonly stateVersion: number;
  readonly authorPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId | null;
  readonly reviewNotes: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface AgentManifestView {
  readonly manifestId: ManifestId;
  readonly blueprintId: BlueprintId;
  readonly companyId: CompanyId;
  readonly manifestKey: string;
  readonly versionNum: number;
  readonly contentHash: string;
  readonly compiledSpec: Record<string, unknown>;
  readonly allowedOperations: readonly string[];
  readonly pinnedDependencies: readonly PinnedManifestDependency[];
  readonly requiredGrants: readonly string[];
  readonly trialBudgetCapMicroUsd: string;
  readonly state: ManifestStatus;
  readonly stateVersion: number;
  readonly authorPrincipalId: PrincipalId;
  readonly compilerPrincipalId: PrincipalId;
  readonly evaluatorPrincipalId: PrincipalId | null;
  readonly evaluationRubricRef: string | null;
  readonly evaluationSummary: Record<string, unknown>;
  readonly releaseApproverPrincipalId: PrincipalId | null;
  readonly revokerPrincipalId: PrincipalId | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ProposeBlueprintInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly blueprintId?: BlueprintId;
  readonly blueprintKey: string;
  readonly homeOrgId: OrgId;
  readonly roleRef: string;
  readonly missionRef: string;
  readonly gapRationale: string;
  readonly costComparison: Record<string, unknown> | string;
  readonly requestedGrants: readonly string[];
  readonly allowedOperations: readonly string[];
  readonly dependencies?: readonly BlueprintDependencyInput[];
  readonly touchedDomains: readonly string[];
  readonly touchesProtectedFlag?: boolean;
  readonly evaluationRef?: string | null;
  readonly retirementRuleRef?: string | null;
  readonly trialBudgetCapMicroUsd?: MicroUsd;
}

export interface ReviewBlueprintInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly blueprintId: BlueprintId;
  readonly decision: BlueprintReviewDecision;
  readonly expectedStateVersion: number;
  readonly notes?: string;
}

export interface CompileManifestInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly blueprintId: BlueprintId;
  readonly manifestId?: ManifestId;
  readonly manifestKey?: string;
  readonly authorizedGrants?: readonly string[];
  readonly trialBudgetCapMicroUsd?: MicroUsd;
}

export interface EvaluateManifestInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly manifestId: ManifestId;
  readonly decision: ManifestEvaluationDecision;
  readonly expectedStateVersion: number;
  readonly rubricRef: string;
  readonly summary?: Record<string, unknown>;
}

export interface StartManifestTrialInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly manifestId: ManifestId;
  readonly agentPrincipalId?: PrincipalId;
  readonly agentName: string;
  readonly parentEnvelopeId?: EnvelopeId | null;
  readonly trialBudgetCapMicroUsd?: MicroUsd;
  readonly issueApiToken?: boolean;
  readonly tokenLabel?: string;
}

export interface StartManifestTrialResult {
  readonly bindingId: string;
  readonly companyId: CompanyId;
  readonly manifestId: ManifestId;
  readonly manifestState: ManifestStatus;
  readonly agentPrincipalId: PrincipalId;
  readonly agentName: string;
  readonly orgId: OrgId;
  readonly agentLifecycle: AgentLifecycle;
  readonly active: boolean;
  readonly trialEnvelopeId: EnvelopeId | null;
  readonly trialBudgetCapMicroUsd: string;
  /** Returned ONCE when `issueApiToken: true` (`replayed: false`); `null` otherwise or on replay. */
  readonly apiToken: string | null;
  readonly boundAtIso: string;
}

export interface ActivateManifestInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly manifestId: ManifestId;
  readonly expectedStateVersion: number;
  readonly agentPrincipalId?: PrincipalId;
}

export interface ActivateManifestResult {
  readonly manifest: AgentManifestView;
  readonly activatedAgentPrincipalIds: readonly PrincipalId[];
  readonly issuedGrantIds: readonly string[];
}

export interface TransitionManifestTerminalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly manifestId: ManifestId;
  readonly expectedStateVersion?: number;
  readonly reason?: string;
}

export interface RevokeManifestResult {
  readonly manifest: AgentManifestView;
  readonly revokedBindingIds: readonly string[];
  readonly revokedTokenCount: number;
  readonly quarantinedPrincipalIds: readonly PrincipalId[];
  readonly revokedLeaseIds: readonly LeaseId[];
  readonly fencedStepIds: readonly StepId[];
  readonly lostRunIds: readonly RunId[];
}

export interface ListBlueprintsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly blueprintKey?: string;
  readonly state?: BlueprintStatus;
  readonly homeOrgId?: OrgId;
}

export interface ListManifestsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly manifestKey?: string;
  readonly blueprintId?: BlueprintId;
  readonly state?: ManifestStatus;
}

export interface InspectRetirementReadinessInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly agentPrincipalId: PrincipalId;
  readonly unknownDependencies?: number;
}

export interface AgentRetirementReadinessView extends RetirementReadinessResult {
  readonly companyId: CompanyId;
  readonly agentPrincipalId: PrincipalId;
  readonly agentLifecycle: AgentLifecycle;
  readonly active: boolean;
}

export interface TransitionAgentLifecycleInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly agentPrincipalId: PrincipalId;
  readonly targetLifecycle: AgentLifecycle;
  readonly expectedVersion?: number;
  readonly reason?: string;
  readonly unknownDependencies?: number;
}

export interface TransitionAgentLifecycleResult {
  readonly agentPrincipalId: PrincipalId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId | null;
  readonly fromLifecycle: AgentLifecycle;
  readonly agentLifecycle: AgentLifecycle;
  readonly active: boolean;
  readonly version: number;
  readonly revokedTokenCount: number;
  readonly revokedBindingCount: number;
  readonly revokedLeaseIds: readonly LeaseId[];
  readonly fencedStepIds: readonly StepId[];
  readonly lostRunIds: readonly RunId[];
}

interface RawBlueprintRow {
  readonly company_id: string;
  readonly id: string;
  readonly blueprint_key: string;
  readonly version_num: number;
  readonly home_org_id: string;
  readonly role_ref: string;
  readonly mission_ref: string;
  readonly spec_json: unknown;
  readonly touched_domains_json: unknown;
  readonly protected_domain_flags_json: unknown;
  readonly state: BlueprintStatus;
  readonly state_version: string | number;
  readonly author_principal_id: string;
  readonly reviewer_principal_id: string | null;
  readonly review_notes: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawManifestRow {
  readonly company_id: string;
  readonly id: string;
  readonly blueprint_version_id: string;
  readonly manifest_key: string;
  readonly version_num: number;
  readonly content_hash: string;
  readonly compiled_spec_json: unknown;
  readonly allowed_operations_json: unknown;
  readonly pinned_dependencies_json: unknown;
  readonly required_grants_json: unknown;
  readonly trial_budget_cap_micro_usd: string | number;
  readonly state: ManifestStatus;
  readonly state_version: string | number;
  readonly author_principal_id: string;
  readonly compiler_principal_id: string;
  readonly evaluator_principal_id: string | null;
  readonly evaluation_rubric_ref: string | null;
  readonly evaluation_summary_json: unknown;
  readonly release_approver_principal_id: string | null;
  readonly revoker_principal_id: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawAgentPrincipalRow {
  readonly company_id: string;
  readonly id: string;
  readonly org_id: string | null;
  readonly kind: 'human' | 'agent' | 'service';
  readonly name: string;
  readonly agent_lifecycle: AgentLifecycle | null;
  readonly active: boolean;
  readonly version: string | number;
}

type TenantLookupTable =
  | 'opc.organization'
  | 'opc.principal'
  | 'opc.envelope'
  | 'opc.agent_blueprint_version'
  | 'opc.agent_manifest_version';

interface TenantLookupSpec {
  readonly table: TenantLookupTable;
  readonly id: string | null | undefined;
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

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function dedupeStrings(values: readonly string[]): readonly string[] {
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

function normalizeNonEmptyStringList(values: unknown, field: string): readonly string[] {
  if (!Array.isArray(values)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  return dedupeStrings(
    values.map((entry, idx) => {
      if (typeof entry !== 'string') {
        throw new OpcError('VALIDATION_ERROR', `${field}[${idx}] must be a non-empty string`, {
          field: `${field}[${idx}]`,
        });
      }
      return assertNonEmptyText(entry, `${field}[${idx}]`);
    }),
  );
}

function normalizeOptionalText(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertNonEmptyText(value, field);
}

function normalizeCostComparison(
  value: Record<string, unknown> | string,
): Record<string, unknown> | string {
  if (typeof value === 'string') {
    return assertNonEmptyText(value, 'costComparison');
  }
  serializeJsonObject(value, 'costComparison');
  return value;
}

function normalizeBlueprintDependencies(
  deps: readonly BlueprintDependencyInput[] | undefined,
): readonly PinnedManifestDependency[] {
  if (deps === undefined) {
    return [];
  }
  if (!Array.isArray(deps)) {
    throw new OpcError('VALIDATION_ERROR', 'dependencies must be an array');
  }
  return deps.map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OpcError('VALIDATION_ERROR', `dependencies[${idx}] must be an object`);
    }
    const rawId = entry['id'];
    const rawVersion = entry['version'];
    const rawDependsOn = entry['dependsOn'];
    if (typeof rawId !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `dependencies[${idx}].id must be a non-empty string`);
    }
    if (typeof rawVersion !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `dependencies[${idx}].version must be a non-empty string`,
      );
    }
    const id = assertNonEmptyText(rawId, `dependencies[${idx}].id`);
    const version = assertNonEmptyText(rawVersion, `dependencies[${idx}].version`);
    const dependsOn =
      rawDependsOn !== undefined
        ? normalizeNonEmptyStringList(rawDependsOn, `dependencies[${idx}].dependsOn`)
        : [];
    return { id, version, dependsOn };
  });
}

function validateAndOrderDependenciesDag(
  deps: readonly PinnedManifestDependency[],
): readonly PinnedManifestDependency[] {
  const byId = new Map<string, PinnedManifestDependency>();
  for (const dep of deps) {
    if (byId.has(dep.id)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate blueprint dependency id "${dep.id}"`, {
        dependencyId: dep.id,
      });
    }
    byId.set(dep.id, {
      id: dep.id,
      version: dep.version,
      dependsOn: [...dep.dependsOn].sort(compareCodeUnits),
    });
  }

  const dependentsByTarget = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const dep of byId.values()) {
    inDegree.set(dep.id, dep.dependsOn.length);
    for (const targetId of dep.dependsOn) {
      if (!byId.has(targetId)) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Blueprint dependency "${dep.id}" references missing dependency "${targetId}"`,
          { dependencyId: dep.id, missingDependencyId: targetId },
        );
      }
      if (targetId === dep.id) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Circular dependency detected involving "${dep.id}"`,
          { cycleNodes: [dep.id] },
        );
      }
      const list = dependentsByTarget.get(targetId) ?? [];
      list.push(dep.id);
      dependentsByTarget.set(targetId, list);
    }
  }

  // Kahn's topological sort with deterministic alphabetical tie-breaking.
  const ready: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(id);
    }
  }
  ready.sort(compareCodeUnits);

  const ordered: PinnedManifestDependency[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(byId.get(current)!);
    const neighbors = dependentsByTarget.get(current) ?? [];
    for (const nextId of neighbors) {
      const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) {
        ready.push(nextId);
        ready.sort(compareCodeUnits);
      }
    }
  }

  if (ordered.length < byId.size) {
    const cycleNodes = [...inDegree.entries()]
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id)
      .sort(compareCodeUnits);
    throw new OpcError(
      'VALIDATION_ERROR',
      `Circular dependency detected in blueprint dependencies: ${cycleNodes.join(', ')}`,
      { cycleNodes },
    );
  }

  return ordered;
}

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function parsePinnedDependenciesColumn(value: unknown): readonly PinnedManifestDependency[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: PinnedManifestDependency[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const id = item['id'];
    const version = item['version'];
    if (typeof id === 'string' && typeof version === 'string') {
      out.push({
        id,
        version,
        dependsOn: parseJsonStringArray(item['dependsOn']),
      });
    }
  }
  return out;
}

function parseBlueprintSpec(value: unknown): BlueprintSpecView {
  const rec = parseJsonRecord(value);
  const rawCost = rec['costComparison'];
  const costComparison: Record<string, unknown> | string =
    typeof rawCost === 'string' ? rawCost : isPlainRecord(rawCost) ? rawCost : {};
  return {
    gapRationale: typeof rec['gapRationale'] === 'string' ? rec['gapRationale'] : '',
    costComparison,
    requestedGrants: parseJsonStringArray(rec['requestedGrants']),
    allowedOperations: parseJsonStringArray(rec['allowedOperations']),
    dependencies: parsePinnedDependenciesColumn(rec['dependencies']),
    evaluationRef: typeof rec['evaluationRef'] === 'string' ? rec['evaluationRef'] : null,
    retirementRuleRef:
      typeof rec['retirementRuleRef'] === 'string' ? rec['retirementRuleRef'] : null,
    trialBudgetCapMicroUsd:
      typeof rec['trialBudgetCapMicroUsd'] === 'string' ? rec['trialBudgetCapMicroUsd'] : null,
  };
}

function parseTouchesProtectedFlag(value: unknown): boolean {
  const rec = parseJsonRecord(value);
  return rec['touchesProtectedFlag'] === true;
}

function mapBlueprintRow(row: RawBlueprintRow): AgentBlueprintView {
  return {
    blueprintId: blueprintId(row.id),
    companyId: companyId(row.company_id),
    blueprintKey: row.blueprint_key,
    versionNum: row.version_num,
    homeOrgId: orgId(row.home_org_id),
    roleRef: row.role_ref,
    missionRef: row.mission_ref,
    spec: parseBlueprintSpec(row.spec_json),
    touchedDomains: parseJsonStringArray(row.touched_domains_json),
    touchesProtectedFlag: parseTouchesProtectedFlag(row.protected_domain_flags_json),
    state: row.state,
    stateVersion: parseSafeIntColumn(row.state_version, 'agent_blueprint_version.state_version'),
    authorPrincipalId: principalId(row.author_principal_id),
    reviewerPrincipalId:
      row.reviewer_principal_id !== null ? principalId(row.reviewer_principal_id) : null,
    reviewNotes: row.review_notes,
    createdAtIso: parseTimestampColumn(row.created_at, 'agent_blueprint_version.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'agent_blueprint_version.updated_at').iso,
  };
}

function mapManifestRow(row: RawManifestRow): AgentManifestView {
  return {
    manifestId: manifestId(row.id),
    blueprintId: blueprintId(row.blueprint_version_id),
    companyId: companyId(row.company_id),
    manifestKey: row.manifest_key,
    versionNum: row.version_num,
    contentHash: row.content_hash,
    compiledSpec: parseJsonRecord(row.compiled_spec_json),
    allowedOperations: parseJsonStringArray(row.allowed_operations_json),
    pinnedDependencies: parsePinnedDependenciesColumn(row.pinned_dependencies_json),
    requiredGrants: parseJsonStringArray(row.required_grants_json),
    trialBudgetCapMicroUsd: parseBigIntColumn(
      row.trial_budget_cap_micro_usd,
      'agent_manifest_version.trial_budget_cap_micro_usd',
    ).toString(),
    state: row.state,
    stateVersion: parseSafeIntColumn(row.state_version, 'agent_manifest_version.state_version'),
    authorPrincipalId: principalId(row.author_principal_id),
    compilerPrincipalId: principalId(row.compiler_principal_id),
    evaluatorPrincipalId:
      row.evaluator_principal_id !== null ? principalId(row.evaluator_principal_id) : null,
    evaluationRubricRef: row.evaluation_rubric_ref,
    evaluationSummary: parseJsonRecord(row.evaluation_summary_json),
    releaseApproverPrincipalId:
      row.release_approver_principal_id !== null
        ? principalId(row.release_approver_principal_id)
        : null,
    revokerPrincipalId:
      row.revoker_principal_id !== null ? principalId(row.revoker_principal_id) : null,
    createdAtIso: parseTimestampColumn(row.created_at, 'agent_manifest_version.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'agent_manifest_version.updated_at').iso,
  };
}

async function executeWithDeniedAudit<TResult>(
  fn: (setDeniedAudit: (entry: DeniedAuditEntry) => void) => Promise<CommandExecutionResult<TResult>>,
  bus: CommandBus,
): Promise<CommandExecutionResult<TResult>> {
  let deniedAuditEntry: DeniedAuditEntry | null = null;
  try {
    return await fn((entry) => {
      deniedAuditEntry = entry;
    });
  } catch (error) {
    if (deniedAuditEntry !== null && !wasDeniedAuditRecorded(error)) {
      await bus.recordDeniedAudit(deniedAuditEntry);
    }
    throw error;
  }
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

async function loadActiveGrantablePermissionsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalId: PrincipalId,
): Promise<ReadonlySet<string>> {
  const res = await client.query<{ readonly permission: string }>(
    `SELECT permission
     FROM opc.grant_record
     WHERE company_id = $1
       AND principal_id = $2
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
    [targetCompanyId, targetPrincipalId],
  );
  const allowed = new Set<string>();
  for (const row of res.rows) {
    const trimmed = row.permission.trim();
    if (trimmed.length > 0 && !FORBIDDEN_AGENT_GRANTS.has(trimmed)) {
      allowed.add(trimmed);
    }
  }
  return allowed;
}

function evaluateRequestedGrantAuthority(
  requestedGrants: readonly string[],
  actorGrantableSet: ReadonlySet<string>,
  authorizedGrants: readonly string[] | undefined,
):
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: string;
      readonly forbiddenPermissions: readonly string[];
      readonly missingFromAuthority: readonly string[];
      readonly excludedByAuthorizedSet: readonly string[];
    } {
  const forbiddenPermissions = requestedGrants.filter((g) => FORBIDDEN_AGENT_GRANTS.has(g));
  const missingFromAuthority = requestedGrants.filter(
    (g) => !FORBIDDEN_AGENT_GRANTS.has(g) && !actorGrantableSet.has(g),
  );
  const authorizedSet = authorizedGrants !== undefined ? new Set(authorizedGrants) : null;
  const excludedByAuthorizedSet =
    authorizedSet !== null
      ? requestedGrants.filter(
          (g) =>
            !FORBIDDEN_AGENT_GRANTS.has(g) &&
            actorGrantableSet.has(g) &&
            !authorizedSet.has(g),
        )
      : [];

  if (
    forbiddenPermissions.length === 0 &&
    missingFromAuthority.length === 0 &&
    excludedByAuthorizedSet.length === 0
  ) {
    return { allowed: true };
  }

  const reasons: string[] = [];
  if (forbiddenPermissions.length > 0) {
    reasons.push(`forbidden governance grant(s): ${forbiddenPermissions.join(', ')}`);
  }
  if (missingFromAuthority.length > 0) {
    reasons.push(`lacking authority active grant(s): ${missingFromAuthority.join(', ')}`);
  }
  if (excludedByAuthorizedSet.length > 0) {
    reasons.push(`excluded by authorizedGrants intersection: ${excludedByAuthorizedSet.join(', ')}`);
  }

  return {
    allowed: false,
    reason: `Zero auto-grant policy denied permission grant(s): ${reasons.join('; ')}`,
    forbiddenPermissions,
    missingFromAuthority,
    excludedByAuthorizedSet,
  };
}

async function lockBlueprintForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetBlueprintId: BlueprintId,
): Promise<RawBlueprintRow> {
  const res = await client.query<RawBlueprintRow>(
    `SELECT ${BLUEPRINT_COLUMNS}
     FROM opc.agent_blueprint_version
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, targetBlueprintId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Agent blueprint not found or access denied');
  }
  return row;
}

async function lockBlueprintAndManifestForUpdate(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetManifestId: ManifestId,
): Promise<{ readonly blueprint: RawBlueprintRow; readonly manifest: RawManifestRow }> {
  const lookupRow = (
    await client.query<{ readonly blueprint_version_id: string }>(
      `SELECT blueprint_version_id
       FROM opc.agent_manifest_version
       WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, targetManifestId],
    )
  ).rows[0];
  if (lookupRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Agent manifest not found or access denied');
  }

  // Canonical lock order: agent_blueprint_version -> agent_manifest_version.
  const blueprint = await lockBlueprintForUpdate(
    client,
    targetCompanyId,
    blueprintId(lookupRow.blueprint_version_id),
  );
  const manifestRes = await client.query<RawManifestRow>(
    `SELECT ${MANIFEST_COLUMNS}
     FROM opc.agent_manifest_version
     WHERE company_id = $1 AND id = $2
     FOR UPDATE`,
    [targetCompanyId, targetManifestId],
  );
  const manifest = manifestRes.rows[0];
  if (manifest === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Agent manifest not found or access denied');
  }
  return { blueprint, manifest };
}

function assertCasStateVersionIfProvided(
  expectedStateVersion: number | undefined,
  actualStateVersion: number,
  entityLabel: string,
): void {
  if (expectedStateVersion !== undefined && actualStateVersion !== expectedStateVersion) {
    throw new OpcError('CONFLICT_CAS', `${entityLabel} stateVersion CAS mismatch`, {
      expectedStateVersion,
      actualStateVersion,
    });
  }
}

/**
 * Locks affected `task -> step -> run -> lease` rows in canonical ascending order,
 * revokes active leases held by `workerPrincipalIds`, bumps non-terminal step epochs
 * (moving `LEASED`/`RUNNING` steps to `RETRY_READY`), and marks affected non-terminal runs `LOST`.
 */
async function lockAndFenceActiveLeasesForPrincipalsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  workerPrincipalIds: readonly PrincipalId[],
): Promise<{
  readonly revokedLeaseIds: readonly LeaseId[];
  readonly fencedStepIds: readonly StepId[];
  readonly lostRunIds: readonly RunId[];
}> {
  if (workerPrincipalIds.length === 0) {
    return { revokedLeaseIds: [], fencedStepIds: [], lostRunIds: [] };
  }

  const activeLeaseRefs = (
    await client.query<{
      readonly id: string;
      readonly task_id: string;
      readonly step_id: string;
      readonly run_id: string;
    }>(
      `SELECT id, task_id, step_id, run_id
       FROM opc.lease
       WHERE company_id = $1
         AND worker_principal_id = ANY($2::uuid[])
         AND active = true
       ORDER BY id ASC`,
      [targetCompanyId, workerPrincipalIds],
    )
  ).rows;

  if (activeLeaseRefs.length === 0) {
    return { revokedLeaseIds: [], fencedStepIds: [], lostRunIds: [] };
  }

  const taskIds = [...new Set(activeLeaseRefs.map((r) => r.task_id))].sort();
  const stepIds = [...new Set(activeLeaseRefs.map((r) => r.step_id))].sort();
  const runIds = [...new Set(activeLeaseRefs.map((r) => r.run_id))].sort();

  // Canonical lock order: task -> step -> run -> lease.
  await client.query(
    `SELECT id FROM opc.task WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
    [targetCompanyId, taskIds],
  );
  const stepRows = (
    await client.query<{ readonly id: string; readonly status: StepStatus }>(
      `SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [targetCompanyId, stepIds],
    )
  ).rows;
  const runRows = (
    await client.query<{ readonly id: string; readonly status: RunStatus }>(
      `SELECT id, status FROM opc.run WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC FOR UPDATE`,
      [targetCompanyId, runIds],
    )
  ).rows;
  await client.query(
    `SELECT id FROM opc.lease WHERE company_id = $1 AND worker_principal_id = ANY($2::uuid[]) AND active = true ORDER BY id ASC FOR UPDATE`,
    [targetCompanyId, workerPrincipalIds],
  );

  return await fenceAlreadyLockedLeasesInTx(
    client,
    targetCompanyId,
    workerPrincipalIds,
    stepRows,
    runRows,
  );
}

async function fenceAlreadyLockedLeasesInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  workerPrincipalIds: readonly PrincipalId[],
  lockedStepRows: readonly { readonly id: string; readonly status: StepStatus }[],
  lockedRunRows: readonly { readonly id: string; readonly status: RunStatus }[],
): Promise<{
  readonly revokedLeaseIds: readonly LeaseId[];
  readonly fencedStepIds: readonly StepId[];
  readonly lostRunIds: readonly RunId[];
}> {
  if (workerPrincipalIds.length === 0) {
    return { revokedLeaseIds: [], fencedStepIds: [], lostRunIds: [] };
  }

  const revokedRes = await client.query<{
    readonly id: string;
    readonly step_id: string;
    readonly run_id: string;
  }>(
    `UPDATE opc.lease
     SET active = false,
         revoked = true,
         released_at = clock_timestamp()
     WHERE company_id = $1
       AND worker_principal_id = ANY($2::uuid[])
       AND active = true
     RETURNING id, step_id, run_id`,
    [targetCompanyId, workerPrincipalIds],
  );

  if (revokedRes.rows.length === 0) {
    return { revokedLeaseIds: [], fencedStepIds: [], lostRunIds: [] };
  }

  const revokedLeaseIds = revokedRes.rows.map((r) => leaseId(r.id));
  const revokedStepIdSet = new Set(revokedRes.rows.map((r) => r.step_id));
  const revokedRunIdSet = new Set(revokedRes.rows.map((r) => r.run_id));

  const fencedStepIds: StepId[] = [];
  for (const s of lockedStepRows) {
    if (!revokedStepIdSet.has(s.id) || TERMINAL_STEP_STATUSES.has(s.status)) {
      continue;
    }
    const validStepId = stepId(s.id);
    fencedStepIds.push(validStepId);
    if (s.status === 'LEASED' || s.status === 'RUNNING') {
      assertStepTransition(s.status, 'RETRY_READY');
      await client.query(
        `UPDATE opc.step
         SET status = 'RETRY_READY',
             epoch = epoch + 1,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, validStepId],
      );
    } else {
      await client.query(
        `UPDATE opc.step
         SET epoch = epoch + 1,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, validStepId],
      );
    }
  }

  const lostRunIds: RunId[] = [];
  for (const r of lockedRunRows) {
    if (!revokedRunIdSet.has(r.id) || TERMINAL_RUN_STATUSES.has(r.status)) {
      continue;
    }
    assertRunTransition(r.status, 'LOST');
    const validRunId = runId(r.id);
    lostRunIds.push(validRunId);
    await client.query(
      `UPDATE opc.run
       SET status = 'LOST',
           ended_at = COALESCE(ended_at, clock_timestamp()),
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, validRunId],
    );
  }

  return { revokedLeaseIds, fencedStepIds, lostRunIds };
}

async function revokeApiTokensForPrincipalsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalIds: readonly PrincipalId[],
): Promise<number> {
  if (targetPrincipalIds.length === 0) {
    return 0;
  }

  const tokenRes = await client.query<{ readonly id: string }>(
    `UPDATE opc.api_token
     SET revoked_at = clock_timestamp()
     WHERE company_id = $1
       AND principal_id = ANY($2::uuid[])
       AND revoked_at IS NULL
     RETURNING id`,
    [targetCompanyId, targetPrincipalIds],
  );

  return tokenRes.rows.length;
}

async function revokeTokensAndBindingsForPrincipalsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetPrincipalIds: readonly PrincipalId[],
): Promise<{ readonly revokedTokenCount: number; readonly revokedBindingIds: readonly string[] }> {
  if (targetPrincipalIds.length === 0) {
    return { revokedTokenCount: 0, revokedBindingIds: [] };
  }

  const revokedTokenCount = await revokeApiTokensForPrincipalsInTx(
    client,
    targetCompanyId,
    targetPrincipalIds,
  );

  const bindingRes = await client.query<{ readonly id: string }>(
    `UPDATE opc.agent_instance_binding
     SET revoked_at = clock_timestamp()
     WHERE company_id = $1
       AND principal_id = ANY($2::uuid[])
       AND revoked_at IS NULL
     RETURNING id`,
    [targetCompanyId, targetPrincipalIds],
  );

  return {
    revokedTokenCount,
    revokedBindingIds: bindingRes.rows.map((r) => r.id),
  };
}

/**
 * Evaluates all 7 v4.0 agent safe-retirement blocker categories against live PostgreSQL state
 * inside an active transaction:
 * 1. `activeConsumers`
 * 2. `unresolvedEffects`
 * 3. `openObligations`
 * 4. `unreleasedResources`
 * 5. `unsettledCosts`
 * 6. `untransferredResponsibilities`
 * 7. `unknownDependencies`
 */
export async function collectAgentRetirementBlockersInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetAgentPrincipalId: PrincipalId,
  unknownDependenciesCount = 0,
): Promise<RetirementReadinessResult> {
  const validCompanyId = companyId(targetCompanyId);
  const validAgentId = principalId(targetAgentPrincipalId);
  const callerUnknownDependencies = assertNonNegativeSafeInt(
    unknownDependenciesCount,
    'unknownDependencies',
  );

  const activeConsumersRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(*)::bigint AS cnt
     FROM opc.consumer_subscription cs
     JOIN opc.task t
       ON t.company_id = cs.company_id
      AND t.id = cs.producer_task_id
     WHERE cs.company_id = $1
       AND cs.state = 'ACTIVE'
       AND (
         COALESCE(t.owner_principal_id, t.created_by_principal_id) = $2
         OR cs.consumer_principal_id = $2
       )`,
    [validCompanyId, validAgentId],
  );

  const unresolvedEffectsRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(DISTINCT da.id)::bigint AS cnt
     FROM opc.dispatch_attempt da
     JOIN opc.action_intent ai
       ON ai.company_id = da.company_id
      AND ai.id = da.action_intent_id
     JOIN opc.lease l
       ON l.company_id = da.company_id
      AND l.id = da.lease_id
     WHERE da.company_id = $1
       AND da.status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')
       AND (
         da.producer_principal_id = $2
         OR ai.requester_principal_id = $2
         OR l.worker_principal_id = $2
       )`,
    [validCompanyId, validAgentId],
  );

  const openObligationsRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT
       (
         SELECT COUNT(DISTINCT t.id)::bigint
         FROM opc.task t
         WHERE t.company_id = $1
           AND t.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
           AND COALESCE(t.owner_principal_id, t.created_by_principal_id) = $2
       ) +
       (
         SELECT COUNT(DISTINCT s.id)::bigint
         FROM opc.step s
         WHERE s.company_id = $1
           AND s.status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST')
           AND s.assigned_principal_id = $2
       ) AS cnt`,
    [validCompanyId, validAgentId],
  );

  const unreleasedResourcesRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT
       (
         SELECT COUNT(DISTINCT l.id)::bigint
         FROM opc.lease l
         WHERE l.company_id = $1
           AND l.worker_principal_id = $2
           AND l.active = true
       ) +
       (
         SELECT COUNT(DISTINCT rt.id)::bigint
         FROM opc.agent_request_ticket rt
         WHERE rt.company_id = $1
           AND rt.principal_id = $2
           AND rt.state IN ('QUEUED', 'RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')
       ) AS cnt`,
    [validCompanyId, validAgentId],
  );

  const unsettledCostsRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT COUNT(DISTINCT r.id)::bigint AS cnt
     FROM opc.reservation r
     LEFT JOIN opc.envelope e
       ON e.company_id = r.company_id
      AND e.id = r.envelope_id
     LEFT JOIN opc.task t
       ON t.company_id = r.company_id
      AND t.id = r.task_id
     WHERE r.company_id = $1
       AND r.status IN ('HELD', 'AT_RISK')
       AND (
         r.principal_id = $2
         OR e.owner_principal_id = $2
         OR COALESCE(t.owner_principal_id, t.created_by_principal_id) = $2
         OR EXISTS (
           SELECT 1
           FROM opc.action_intent ai
           WHERE ai.company_id = r.company_id
             AND ai.reservation_id = r.id
             AND ai.requester_principal_id = $2
         )
       )`,
    [validCompanyId, validAgentId],
  );

  const untransferredResponsibilitiesRes = await client.query<{ readonly cnt: string | number }>(
    `SELECT
       (
         SELECT COUNT(DISTINCT h.id)::bigint
         FROM opc.handoff_record h
         WHERE h.company_id = $1
           AND h.state IN ('PROPOSED', 'ACCEPTED')
           AND (h.old_owner_id = $2 OR h.new_owner_id = $2)
       ) +
       (
         SELECT COUNT(DISTINCT o.id)::bigint
         FROM opc.organization o
         WHERE o.company_id = $1
           AND o.owner_principal_id = $2
           AND o.status <> 'RETIRED'
       ) +
       (
         SELECT COUNT(DISTINCT sc.id)::bigint
         FROM opc.service_contract sc
         WHERE sc.company_id = $1
           AND sc.maintenance_owner_id = $2
           AND sc.status <> 'RETIRED'
       ) AS cnt`,
    [validCompanyId, validAgentId],
  );

  let dbLineageUnknownDependencies = 0;
  const lineageTableRes = await client.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.asset_lineage_edge')::text AS exists`,
  );
  if (lineageTableRes.rows[0]?.exists !== null && lineageTableRes.rows[0]?.exists !== undefined) {
    const normalizedAgentId = validAgentId.toLowerCase();
    const lineageDepsRes = await client.query<{ readonly cnt: string | number }>(
      `SELECT COUNT(DISTINCT id)::bigint AS cnt
       FROM opc.asset_lineage_edge
       WHERE company_id = $1
         AND relation IN ('USES', 'DERIVED_FROM')
         AND lower(target_ref) IN ($2, $3)`,
      [validCompanyId, `principal:${normalizedAgentId}`, `agent:${normalizedAgentId}`],
    );
    dbLineageUnknownDependencies = parseSafeIntColumn(
      lineageDepsRes.rows[0]?.cnt ?? 0,
      'retirement.unknownDependencies.lineage',
    );
  }

  const unknownDependencies = assertNonNegativeSafeInt(
    callerUnknownDependencies + dbLineageUnknownDependencies,
    'unknownDependencies',
  );

  const counts: RetirementBlockerCounts = {
    activeConsumers: parseSafeIntColumn(
      activeConsumersRes.rows[0]?.cnt ?? 0,
      'retirement.activeConsumers',
    ),
    unresolvedEffects: parseSafeIntColumn(
      unresolvedEffectsRes.rows[0]?.cnt ?? 0,
      'retirement.unresolvedEffects',
    ),
    openObligations: parseSafeIntColumn(
      openObligationsRes.rows[0]?.cnt ?? 0,
      'retirement.openObligations',
    ),
    unreleasedResources: parseSafeIntColumn(
      unreleasedResourcesRes.rows[0]?.cnt ?? 0,
      'retirement.unreleasedResources',
    ),
    unsettledCosts: parseSafeIntColumn(
      unsettledCostsRes.rows[0]?.cnt ?? 0,
      'retirement.unsettledCosts',
    ),
    untransferredResponsibilities: parseSafeIntColumn(
      untransferredResponsibilitiesRes.rows[0]?.cnt ?? 0,
      'retirement.untransferredResponsibilities',
    ),
    unknownDependencies,
  };

  return evaluateRetirementReadiness(counts);
}

/**
 * Proposes a new `DRAFT` agent blueprint (`ManageAgentLifecycle`) after validating `homeOrgId`
 * and enforcing the Evolution Firewall (`FORBIDDEN` + persisted `audit_log` `DENY` on protected domains).
 */
export async function proposeBlueprint(
  bus: CommandBus,
  input: ProposeBlueprintInput,
): Promise<CommandExecutionResult<AgentBlueprintView>> {
  const requestedBlueprintId =
    input.blueprintId !== undefined ? blueprintId(input.blueprintId) : null;
  const blueprintKey = assertNonEmptyText(input.blueprintKey, 'blueprintKey');
  const homeOrgId = orgId(input.homeOrgId);
  const roleRef = assertNonEmptyText(input.roleRef, 'roleRef');
  const missionRef = assertNonEmptyText(input.missionRef, 'missionRef');
  const gapRationale = assertNonEmptyText(input.gapRationale, 'gapRationale');
  const costComparison = normalizeCostComparison(input.costComparison);
  const requestedGrants = normalizeNonEmptyStringList(input.requestedGrants, 'requestedGrants');
  const allowedOperations = normalizeNonEmptyStringList(
    input.allowedOperations,
    'allowedOperations',
  );
  const dependencies = normalizeBlueprintDependencies(input.dependencies);

  const touchedDomains = normalizeNonEmptyStringList(input.touchedDomains, 'touchedDomains');
  if (input.touchesProtectedFlag !== undefined && typeof input.touchesProtectedFlag !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'touchesProtectedFlag must be a boolean');
  }
  const touchesProtectedFlag = input.touchesProtectedFlag === true;
  const evaluationRef = normalizeOptionalText(input.evaluationRef, 'evaluationRef');
  const retirementRuleRef = normalizeOptionalText(input.retirementRuleRef, 'retirementRuleRef');
  const trialBudgetCap =
    input.trialBudgetCapMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.trialBudgetCapMicroUsd)
      : null;

  return await executeWithDeniedAudit(async (setDeniedAudit) => {
    return await bus.execute<AgentBlueprintView>({
      command: 'ManageAgentLifecycle',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        action: 'propose_blueprint',
        blueprintId: requestedBlueprintId,
        blueprintKey,
        homeOrgId,
        roleRef,
        missionRef,
        gapRationale,
        costComparison,
        requestedGrants,
        allowedOperations,
        dependencies,
        touchedDomains,
        touchesProtectedFlag,
        evaluationRef,
        retirementRuleRef,
        trialBudgetCapMicroUsd: trialBudgetCap !== null ? trialBudgetCap.toString() : null,
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
          { table: 'opc.organization', id: homeOrgId },
        ]),
      handler: async (tx) => {
        const assignedBlueprintId = requestedBlueprintId ?? blueprintId(randomUUID());
        if (requestedBlueprintId !== null) {
          const dupCheck = await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.agent_blueprint_version WHERE id = $1',
            [assignedBlueprintId],
          );
          if (dupCheck.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'Blueprint ID already exists', {
              blueprintId: assignedBlueprintId,
            });
          }
        }

        const orgRow = (
          await tx.client.query<{ readonly id: string; readonly status: string }>(
            `SELECT id, status
             FROM opc.organization
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, homeOrgId],
          )
        ).rows[0];
        if (orgRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
        }
        if (orgRow.status !== 'ACTIVE') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Home organization ${homeOrgId} is ${orgRow.status}, expected ACTIVE`,
            { orgId: homeOrgId, status: orgRow.status },
          );
        }

        const firewallDecision = evaluateEvolutionFirewall({
          touchedDomains,
          ...(input.touchesProtectedFlag !== undefined ? { touchesProtectedFlag } : {}),
          authorPrincipalId: tx.actor.principalId,
        });
        if (!firewallDecision.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_blueprint_version',
            targetId: assignedBlueprintId,
            reason: firewallDecision.reason,
            metadata: {
              action: 'propose_blueprint',
              blueprintKey,
              homeOrgId,
              touchedDomains,
              touchesProtectedFlag,
              ...(firewallDecision.violatedDomains !== undefined
                ? { violatedDomains: firewallDecision.violatedDomains }
                : {}),
            },
          });
          throw new OpcError(
            firewallDecision.code,
            firewallDecision.reason,
            firewallDecision.violatedDomains !== undefined
              ? { violatedDomains: firewallDecision.violatedDomains }
              : undefined,
          );
        }

        const maxVerRes = await tx.client.query<{ readonly max_ver: number | string }>(
          `SELECT COALESCE(MAX(version_num), 0) AS max_ver
           FROM opc.agent_blueprint_version
           WHERE company_id = $1 AND blueprint_key = $2`,
          [tx.companyId, blueprintKey],
        );
        const nextVersionNum =
          parseSafeIntColumn(maxVerRes.rows[0]?.max_ver ?? 0, 'blueprint.version_num') + 1;

        const specObject = {
          gapRationale,
          costComparison,
          requestedGrants,
          allowedOperations,
          dependencies,
          evaluationRef,
          retirementRuleRef,
          trialBudgetCapMicroUsd: trialBudgetCap !== null ? trialBudgetCap.toString() : null,
        };
        const protectedFlagsObject = {
          touchesProtectedFlag,
          violatedDomains: [],
        };

        const insertedRes = await tx.client.query<RawBlueprintRow>(
          `INSERT INTO opc.agent_blueprint_version (
             company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
             spec_json, touched_domains_json, protected_domain_flags_json,
             state, state_version, author_principal_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8::jsonb, $9::jsonb, $10::jsonb,
             'DRAFT', 1, $11
           )
           RETURNING ${BLUEPRINT_COLUMNS}`,
          [
            tx.companyId,
            assignedBlueprintId,
            blueprintKey,
            nextVersionNum,
            homeOrgId,
            roleRef,
            missionRef,
            canonicalizeJson(specObject),
            canonicalizeJson(touchedDomains),
            canonicalizeJson(protectedFlagsObject),
            tx.actor.principalId,
          ],
        );
        const view = mapBlueprintRow(insertedRes.rows[0]!);

        return {
          result: view,
          targetType: 'agent_blueprint_version',
          targetId: view.blueprintId,
          auditSummary: `Proposed blueprint ${view.blueprintKey}@v${view.versionNum} (DRAFT)`,
          events: [
            {
              eventType: 'hr.blueprint.proposed',
              aggregateType: 'agent_blueprint_version',
              aggregateId: view.blueprintId,
              correlationKey: view.blueprintId,
              payload: {
                blueprintId: view.blueprintId,
                blueprintKey: view.blueprintKey,
                versionNum: view.versionNum,
                homeOrgId: view.homeOrgId,
                authorPrincipalId: view.authorPrincipalId,
                touchedDomains: view.touchedDomains,
                state: view.state,
                stateVersion: view.stateVersion,
              },
            },
          ],
        };
      },
    });
  }, bus);
}

/**
 * Reviews a proposed blueprint (`DRAFT -> REVIEWING -> APPROVED | REJECTED`, `ManageAgentLifecycle`),
 * enforcing Separation of Duties (`reviewer !== author`) and Evolution Firewall re-verification.
 */
export async function reviewBlueprint(
  bus: CommandBus,
  input: ReviewBlueprintInput,
): Promise<CommandExecutionResult<AgentBlueprintView>> {
  const targetBlueprintId = blueprintId(input.blueprintId);
  if (!BLUEPRINT_REVIEW_DECISIONS.includes(input.decision)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid review decision: ${String(input.decision)}`);
  }
  const expectedStateVersion = assertPositiveSafeInt(
    input.expectedStateVersion,
    'expectedStateVersion',
  );
  const notes = normalizeOptionalText(input.notes, 'notes');

  return await executeWithDeniedAudit(async (setDeniedAudit) => {
    return await bus.execute<AgentBlueprintView>({
      command: 'ManageAgentLifecycle',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        action: 'review_blueprint',
        blueprintId: targetBlueprintId,
        decision: input.decision,
        expectedStateVersion,
        notes,
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
          { table: 'opc.agent_blueprint_version', id: targetBlueprintId },
        ]),
      handler: async (tx) => {
        const bpRow = await lockBlueprintForUpdate(tx.client, tx.companyId, targetBlueprintId);
        const actualStateVersion = parseSafeIntColumn(
          bpRow.state_version,
          'agent_blueprint_version.state_version',
        );
        if (actualStateVersion !== expectedStateVersion) {
          throw new OpcError('CONFLICT_CAS', 'Blueprint stateVersion CAS mismatch', {
            expectedStateVersion,
            actualStateVersion,
          });
        }

        const touchedDomains = parseJsonStringArray(bpRow.touched_domains_json);
        const touchesProtectedFlag = parseTouchesProtectedFlag(bpRow.protected_domain_flags_json);
        const firewallDecision = evaluateEvolutionFirewall({
          touchedDomains,
          ...(touchesProtectedFlag ? { touchesProtectedFlag: true } : {}),
          authorPrincipalId: principalId(bpRow.author_principal_id),
          reviewerPrincipalId: tx.actor.principalId,
        });
        if (!firewallDecision.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_blueprint_version',
            targetId: targetBlueprintId,
            reason: firewallDecision.reason,
            metadata: {
              action: 'review_blueprint',
              decision: input.decision,
              authorPrincipalId: bpRow.author_principal_id,
              reviewerPrincipalId: tx.actor.principalId,
              ...(firewallDecision.violatedDomains !== undefined
                ? { violatedDomains: firewallDecision.violatedDomains }
                : {}),
            },
          });
          throw new OpcError(
            firewallDecision.code,
            firewallDecision.reason,
            firewallDecision.violatedDomains !== undefined
              ? { violatedDomains: firewallDecision.violatedDomains }
              : undefined,
          );
        }

        let targetState: BlueprintStatus;
        if (input.decision === 'REVIEWING') {
          assertBlueprintTransition(bpRow.state, 'REVIEWING');
          targetState = 'REVIEWING';
        } else {
          targetState = input.decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
          if (bpRow.state === 'DRAFT') {
            assertBlueprintTransition('DRAFT', 'REVIEWING');
            assertBlueprintTransition('REVIEWING', targetState);
          } else {
            assertBlueprintTransition(bpRow.state, targetState);
          }
        }

        const updatedRes = await tx.client.query<RawBlueprintRow>(
          `UPDATE opc.agent_blueprint_version
           SET state = $3,
               reviewer_principal_id = $4,
               review_notes = COALESCE($5, review_notes),
               state_version = state_version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND state_version = $6
           RETURNING ${BLUEPRINT_COLUMNS}`,
          [
            tx.companyId,
            targetBlueprintId,
            targetState,
            tx.actor.principalId,
            notes,
            actualStateVersion,
          ],
        );
        const updatedRow = updatedRes.rows[0];
        if (updatedRow === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Blueprint review CAS update conflicted');
        }
        const view = mapBlueprintRow(updatedRow);

        return {
          result: view,
          targetType: 'agent_blueprint_version',
          targetId: view.blueprintId,
          auditSummary: `Reviewed blueprint ${view.blueprintKey}@v${view.versionNum} (${bpRow.state} -> ${view.state})`,
          events: [
            {
              eventType: 'hr.blueprint.reviewed',
              aggregateType: 'agent_blueprint_version',
              aggregateId: view.blueprintId,
              correlationKey: view.blueprintId,
              payload: {
                blueprintId: view.blueprintId,
                blueprintKey: view.blueprintKey,
                versionNum: view.versionNum,
                fromState: bpRow.state,
                state: view.state,
                stateVersion: view.stateVersion,
                reviewerPrincipalId: view.reviewerPrincipalId,
                notes: view.reviewNotes,
              },
            },
          ],
        };
      },
    });
  }, bus);
}

/**
 * Deterministically compiles an `APPROVED` blueprint into an immutable `COMPILED` manifest (`ManageAgentLifecycle`):
 * - Re-verifies Evolution Firewall fail-closed
 * - Validates acyclic DAG dependency graph
 * - Enforces restrictive grant intersection against actor's active non-forbidden grants (ZERO auto-grant!)
 * - Computes deterministic RFC 8785 SHA-256 `contentHash`
 */
export async function compileManifest(
  bus: CommandBus,
  input: CompileManifestInput,
): Promise<CommandExecutionResult<AgentManifestView>> {
  const targetBlueprintId = blueprintId(input.blueprintId);
  const requestedManifestId = input.manifestId !== undefined ? manifestId(input.manifestId) : null;
  const requestedManifestKey =
    input.manifestKey !== undefined ? assertNonEmptyText(input.manifestKey, 'manifestKey') : null;
  const authorizedGrants =
    input.authorizedGrants !== undefined
      ? normalizeNonEmptyStringList(input.authorizedGrants, 'authorizedGrants')
      : undefined;
  const requestedTrialCap =
    input.trialBudgetCapMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.trialBudgetCapMicroUsd)
      : undefined;

  return await executeWithDeniedAudit(async (setDeniedAudit) => {
    return await bus.execute<AgentManifestView>({
      command: 'ManageAgentLifecycle',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        action: 'compile_manifest',
        blueprintId: targetBlueprintId,
        manifestId: requestedManifestId,
        manifestKey: requestedManifestKey,
        authorizedGrants: authorizedGrants ?? null,
        trialBudgetCapMicroUsd:
          requestedTrialCap !== undefined ? requestedTrialCap.toString() : null,
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
          { table: 'opc.agent_blueprint_version', id: targetBlueprintId },
        ]),
      handler: async (tx) => {
        const assignedManifestId = requestedManifestId ?? manifestId(randomUUID());
        if (requestedManifestId !== null) {
          const dupCheck = await tx.client.query<{ readonly id: string }>(
            'SELECT id FROM opc.agent_manifest_version WHERE id = $1',
            [assignedManifestId],
          );
          if (dupCheck.rows.length > 0) {
            throw new OpcError('CONFLICT_CAS', 'Manifest ID already exists', {
              manifestId: assignedManifestId,
            });
          }
        }

        const bpRow = await lockBlueprintForUpdate(tx.client, tx.companyId, targetBlueprintId);
        if (bpRow.state !== 'APPROVED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Cannot compile manifest from blueprint in state ${bpRow.state}, expected APPROVED`,
            { blueprintId: targetBlueprintId, state: bpRow.state },
          );
        }

        const touchedDomains = parseJsonStringArray(bpRow.touched_domains_json);
        const touchesProtectedFlag = parseTouchesProtectedFlag(bpRow.protected_domain_flags_json);
        const firewallDecision = evaluateEvolutionFirewall({
          touchedDomains,
          ...(touchesProtectedFlag ? { touchesProtectedFlag: true } : {}),
          authorPrincipalId: principalId(bpRow.author_principal_id),
          compilerPrincipalId: tx.actor.principalId,
        });
        if (!firewallDecision.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_manifest_version',
            targetId: assignedManifestId,
            reason: firewallDecision.reason,
            metadata: {
              action: 'compile_manifest',
              blueprintId: targetBlueprintId,
              ...(firewallDecision.violatedDomains !== undefined
                ? { violatedDomains: firewallDecision.violatedDomains }
                : {}),
            },
          });
          throw new OpcError(
            firewallDecision.code,
            firewallDecision.reason,
            firewallDecision.violatedDomains !== undefined
              ? { violatedDomains: firewallDecision.violatedDomains }
              : undefined,
          );
        }

        const bpSpec = parseBlueprintSpec(bpRow.spec_json);
        const pinnedDependencies = validateAndOrderDependenciesDag(bpSpec.dependencies);

        // Strict grant intersection at DB clock_timestamp(); zero auto-grant.
        const actorGrantableSet = await loadActiveGrantablePermissionsInTx(
          tx.client,
          tx.companyId,
          tx.actor.principalId,
        );
        const grantCheck = evaluateRequestedGrantAuthority(
          bpSpec.requestedGrants,
          actorGrantableSet,
          authorizedGrants,
        );
        if (!grantCheck.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_manifest_version',
            targetId: assignedManifestId,
            reason: grantCheck.reason,
            metadata: {
              action: 'compile_manifest',
              blueprintId: targetBlueprintId,
              requestedGrants: bpSpec.requestedGrants,
              authorizedGrants: authorizedGrants ?? null,
              forbiddenPermissions: grantCheck.forbiddenPermissions,
              missingFromAuthority: grantCheck.missingFromAuthority,
              excludedByAuthorizedSet: grantCheck.excludedByAuthorizedSet,
            },
          });
          throw new OpcError('FORBIDDEN', grantCheck.reason, {
            forbiddenPermissions: grantCheck.forbiddenPermissions,
            missingFromAuthority: grantCheck.missingFromAuthority,
            excludedByAuthorizedSet: grantCheck.excludedByAuthorizedSet,
          });
        }

        const manifestKey = requestedManifestKey ?? bpRow.blueprint_key;
        const bpTrialCap =
          bpSpec.trialBudgetCapMicroUsd !== null
            ? nonNegativeMicroUsd(BigInt(bpSpec.trialBudgetCapMicroUsd))
            : microUsd(0n);
        const effectiveTrialCap = requestedTrialCap ?? bpTrialCap;

        const allowedOperations = [...bpSpec.allowedOperations].sort(compareCodeUnits);
        const requiredGrants = [...bpSpec.requestedGrants].sort(compareCodeUnits);
        const compiledSpec: Record<string, unknown> = {
          blueprintId: bpRow.id,
          blueprintKey: bpRow.blueprint_key,
          blueprintVersionNum: bpRow.version_num,
          manifestKey,
          homeOrgId: bpRow.home_org_id,
          roleRef: bpRow.role_ref,
          missionRef: bpRow.mission_ref,
          gapRationale: bpSpec.gapRationale,
          costComparison: bpSpec.costComparison,
          allowedOperations,
          pinnedDependencies,
          requiredGrants,
          touchedDomains,
          evaluationRef: bpSpec.evaluationRef,
          retirementRuleRef: bpSpec.retirementRuleRef,
          trialBudgetCapMicroUsd: effectiveTrialCap.toString(),
        };
        const canonicalCompiledSpecJson = canonicalizeJson(compiledSpec);
        const contentHash = sha256Hex(canonicalCompiledSpecJson);

        const maxVerRes = await tx.client.query<{ readonly max_ver: number | string }>(
          `SELECT COALESCE(MAX(version_num), 0) AS max_ver
           FROM opc.agent_manifest_version
           WHERE company_id = $1 AND manifest_key = $2`,
          [tx.companyId, manifestKey],
        );
        const nextVersionNum =
          parseSafeIntColumn(maxVerRes.rows[0]?.max_ver ?? 0, 'manifest.version_num') + 1;

        const insertedRes = await tx.client.query<RawManifestRow>(
          `INSERT INTO opc.agent_manifest_version (
             company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
             compiled_spec_json, allowed_operations_json, pinned_dependencies_json,
             required_grants_json, trial_budget_cap_micro_usd, state, state_version,
             author_principal_id, compiler_principal_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7::jsonb, $8::jsonb, $9::jsonb,
             $10::jsonb, $11, 'COMPILED', 1,
             $12, $13
           )
           RETURNING ${MANIFEST_COLUMNS}`,
          [
            tx.companyId,
            assignedManifestId,
            targetBlueprintId,
            manifestKey,
            nextVersionNum,
            contentHash,
            canonicalCompiledSpecJson,
            canonicalizeJson(allowedOperations),
            canonicalizeJson(pinnedDependencies),
            canonicalizeJson(requiredGrants),
            effectiveTrialCap.toString(),
            bpRow.author_principal_id,
            tx.actor.principalId,
          ],
        );
        const view = mapManifestRow(insertedRes.rows[0]!);

        return {
          result: view,
          targetType: 'agent_manifest_version',
          targetId: view.manifestId,
          auditSummary: `Compiled manifest ${view.manifestKey}@v${view.versionNum} (hash=${view.contentHash.slice(0, 12)})`,
          events: [
            {
              eventType: 'hr.manifest.compiled',
              aggregateType: 'agent_manifest_version',
              aggregateId: view.manifestId,
              correlationKey: view.manifestId,
              payload: {
                manifestId: view.manifestId,
                blueprintId: view.blueprintId,
                manifestKey: view.manifestKey,
                versionNum: view.versionNum,
                contentHash: view.contentHash,
                requiredGrants: view.requiredGrants,
                trialBudgetCapMicroUsd: view.trialBudgetCapMicroUsd,
                compilerPrincipalId: view.compilerPrincipalId,
                state: view.state,
                stateVersion: view.stateVersion,
              },
            },
          ],
        };
      },
    });
  }, bus);
}

/**
 * Evaluates a compiled manifest (`COMPILED -> EVALUATING -> TRIAL | REJECTED`, `ManageAgentLifecycle`),
 * enforcing Separation of Duties (`evaluator !== author && evaluator !== compiler`).
 */
export async function evaluateManifest(
  bus: CommandBus,
  input: EvaluateManifestInput,
): Promise<CommandExecutionResult<AgentManifestView>> {
  const targetManifestId = manifestId(input.manifestId);
  if (!MANIFEST_EVALUATION_DECISIONS.includes(input.decision)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid evaluation decision: ${String(input.decision)}`);
  }
  const expectedStateVersion = assertPositiveSafeInt(
    input.expectedStateVersion,
    'expectedStateVersion',
  );
  const rubricRef = assertNonEmptyText(input.rubricRef, 'rubricRef');
  const summaryObj = input.summary ?? {};
  const summaryJson = serializeJsonObject(summaryObj, 'summary');

  return await executeWithDeniedAudit(async (setDeniedAudit) => {
    return await bus.execute<AgentManifestView>({
      command: 'ManageAgentLifecycle',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        action: 'evaluate_manifest',
        manifestId: targetManifestId,
        decision: input.decision,
        expectedStateVersion,
        rubricRef,
        summary: summaryObj,
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
          { table: 'opc.agent_manifest_version', id: targetManifestId },
        ]),
      handler: async (tx) => {
        const { blueprint: bpRow, manifest: mRow } = await lockBlueprintAndManifestForUpdate(
          tx.client,
          tx.companyId,
          targetManifestId,
        );
        const actualStateVersion = parseSafeIntColumn(
          mRow.state_version,
          'agent_manifest_version.state_version',
        );
        if (actualStateVersion !== expectedStateVersion) {
          throw new OpcError('CONFLICT_CAS', 'Manifest stateVersion CAS mismatch', {
            expectedStateVersion,
            actualStateVersion,
          });
        }

        const touchedDomains = parseJsonStringArray(bpRow.touched_domains_json);
        const touchesProtectedFlag = parseTouchesProtectedFlag(bpRow.protected_domain_flags_json);
        const firewallDecision = evaluateEvolutionFirewall({
          touchedDomains,
          ...(touchesProtectedFlag ? { touchesProtectedFlag: true } : {}),
          authorPrincipalId: principalId(mRow.author_principal_id),
          compilerPrincipalId: principalId(mRow.compiler_principal_id),
          evaluatorPrincipalId: tx.actor.principalId,
        });
        if (!firewallDecision.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_manifest_version',
            targetId: targetManifestId,
            reason: firewallDecision.reason,
            metadata: {
              action: 'evaluate_manifest',
              decision: input.decision,
              authorPrincipalId: mRow.author_principal_id,
              compilerPrincipalId: mRow.compiler_principal_id,
              evaluatorPrincipalId: tx.actor.principalId,
              ...(firewallDecision.violatedDomains !== undefined
                ? { violatedDomains: firewallDecision.violatedDomains }
                : {}),
            },
          });
          throw new OpcError(
            firewallDecision.code,
            firewallDecision.reason,
            firewallDecision.violatedDomains !== undefined
              ? { violatedDomains: firewallDecision.violatedDomains }
              : undefined,
          );
        }

        let targetState: ManifestStatus;
        if (input.decision === 'EVALUATING') {
          assertManifestTransition(mRow.state, 'EVALUATING');
          targetState = 'EVALUATING';
        } else {
          targetState = input.decision === 'PASS_TO_TRIAL' ? 'TRIAL' : 'REJECTED';
          if (mRow.state === 'COMPILED') {
            assertManifestTransition('COMPILED', 'EVALUATING');
            assertManifestTransition('EVALUATING', targetState);
          } else {
            assertManifestTransition(mRow.state, targetState);
          }
        }

        const updatedRes = await tx.client.query<RawManifestRow>(
          `UPDATE opc.agent_manifest_version
           SET state = $3,
               evaluator_principal_id = $4,
               evaluation_rubric_ref = $5,
               evaluation_summary_json = $6::jsonb,
               state_version = state_version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND state_version = $7
           RETURNING ${MANIFEST_COLUMNS}`,
          [
            tx.companyId,
            targetManifestId,
            targetState,
            tx.actor.principalId,
            rubricRef,
            summaryJson,
            actualStateVersion,
          ],
        );
        const updatedRow = updatedRes.rows[0];
        if (updatedRow === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Manifest evaluation CAS update conflicted');
        }

        if (targetState === 'REJECTED' && mRow.state === 'TRIAL') {
          const activeBindings = (
            await tx.client.query<{ readonly id: string; readonly principal_id: string }>(
              `SELECT id, principal_id
               FROM opc.agent_instance_binding
               WHERE company_id = $1 AND manifest_version_id = $2 AND revoked_at IS NULL
               ORDER BY id ASC
               FOR UPDATE`,
              [tx.companyId, targetManifestId],
            )
          ).rows;
          const boundIds = [...new Set(activeBindings.map((r) => principalId(r.principal_id)))].sort();
          await revokeTokensAndBindingsForPrincipalsInTx(tx.client, tx.companyId, boundIds);
        }

        const view = mapManifestRow(updatedRow);

        return {
          result: view,
          targetType: 'agent_manifest_version',
          targetId: view.manifestId,
          auditSummary: `Evaluated manifest ${view.manifestKey}@v${view.versionNum} (${mRow.state} -> ${view.state})`,
          events: [
            {
              eventType: 'hr.manifest.evaluated',
              aggregateType: 'agent_manifest_version',
              aggregateId: view.manifestId,
              correlationKey: view.manifestId,
              payload: {
                manifestId: view.manifestId,
                fromState: mRow.state,
                state: view.state,
                stateVersion: view.stateVersion,
                evaluatorPrincipalId: view.evaluatorPrincipalId,
                rubricRef: view.evaluationRubricRef,
              },
            },
          ],
        };
      },
    });
  }, bus);
}

/**
 * Admits a bounded trial instance for a `TRIAL` manifest (`ManageAgentLifecycle`):
 * - Enforces atomic `max_agents` headcount quota (`QTA-G01`, counting `CREATED | ACTIVE | SUSPENDED | QUARANTINED`)
 * - Creates agent `opc.principal` (`agent_lifecycle = 'CREATED'`, `active = false`) occupying a headcount seat
 * - Optionally delegates a bounded child `opc.envelope` inside the same transaction
 * - Binds the instance in `opc.agent_instance_binding` without auto-promoting the manifest to `ACTIVE`
 */
export async function startManifestTrial(
  bus: CommandBus,
  input: StartManifestTrialInput,
): Promise<CommandExecutionResult<StartManifestTrialResult>> {
  const targetManifestId = manifestId(input.manifestId);
  const requestedAgentId =
    input.agentPrincipalId !== undefined ? principalId(input.agentPrincipalId) : null;
  const agentName = assertNonEmptyText(input.agentName, 'agentName');
  const parentEnvId =
    input.parentEnvelopeId !== undefined && input.parentEnvelopeId !== null
      ? envelopeId(input.parentEnvelopeId)
      : null;
  const requestedCap =
    input.trialBudgetCapMicroUsd !== undefined
      ? nonNegativeMicroUsd(input.trialBudgetCapMicroUsd)
      : undefined;
  const issueApiToken = input.issueApiToken === true;
  const tokenLabel =
    input.tokenLabel !== undefined ? assertNonEmptyText(input.tokenLabel, 'tokenLabel') : 'trial-agent';

  return await bus.execute<StartManifestTrialResult>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'start_manifest_trial',
      manifestId: targetManifestId,
      agentPrincipalId: requestedAgentId,
      agentName,
      parentEnvelopeId: parentEnvId,
      trialBudgetCapMicroUsd: requestedCap !== undefined ? requestedCap.toString() : null,
      issueApiToken,
      tokenLabel: issueApiToken ? tokenLabel : null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.agent_manifest_version', id: targetManifestId },
        { table: 'opc.envelope', id: parentEnvId },
      ]),
    handler: async (tx) => {
      // Non-locking lookups to determine canonical lock targets before locking.
      const manifestRef = (
        await tx.client.query<{
          readonly blueprint_version_id: string;
          readonly home_org_id: string;
        }>(
          `SELECT m.blueprint_version_id, b.home_org_id
           FROM opc.agent_manifest_version m
           JOIN opc.agent_blueprint_version b
             ON b.company_id = m.company_id
            AND b.id = m.blueprint_version_id
           WHERE m.company_id = $1 AND m.id = $2`,
          [tx.companyId, targetManifestId],
        )
      ).rows[0];
      if (manifestRef === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Agent manifest not found or access denied');
      }

      let parentAccountId: string | null = null;
      if (parentEnvId !== null) {
        const envRef = (
          await tx.client.query<{ readonly account_id: string }>(
            'SELECT account_id FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tx.companyId, parentEnvId],
          )
        ).rows[0];
        if (envRef === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Parent envelope not found or access denied');
        }
        parentAccountId = envRef.account_id;
      }

      // Canonical lock order: company_guard (held) -> organization -> agent_quota_policy
      // -> budget_account -> envelope -> agent_blueprint_version -> agent_manifest_version.
      const orgRow = (
        await tx.client.query<{ readonly id: string; readonly status: string }>(
          `SELECT id, status FROM opc.organization WHERE company_id = $1 AND id = $2 FOR UPDATE`,
          [tx.companyId, manifestRef.home_org_id],
        )
      ).rows[0];
      if (orgRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Home organization not found or access denied');
      }
      if (orgRow.status !== 'ACTIVE') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Home organization ${orgRow.id} is ${orgRow.status}, expected ACTIVE`,
          { orgId: orgRow.id, status: orgRow.status },
        );
      }

      const policyRes = await tx.client.query<{
        readonly max_agents: number;
        readonly max_requests: number;
        readonly max_queued: number;
        readonly max_wait_ms: string | number;
      }>(
        `SELECT max_agents, max_requests, max_queued, max_wait_ms
         FROM opc.agent_quota_policy
         WHERE company_id = $1
         FOR UPDATE`,
        [tx.companyId],
      );
      const policyRow = policyRes.rows[0];
      if (policyRow === undefined) {
        throw new OpcError('VALIDATION_ERROR', 'Agent quota policy is not configured for company');
      }
      const quotaPolicy: QuotaPolicy = {
        maxAgents: policyRow.max_agents,
        maxRequests: policyRow.max_requests,
        maxQueued: policyRow.max_queued,
        maxWaitMs: parseSafeIntColumn(policyRow.max_wait_ms, 'agent_quota_policy.max_wait_ms'),
      };

      const headcountRes = await tx.client.query<{ readonly cnt: string | number }>(
        `SELECT COUNT(*)::bigint AS cnt
         FROM opc.principal
         WHERE company_id = $1
           AND kind = 'agent'
           AND agent_lifecycle <> 'RETIRED'`,
        [tx.companyId],
      );
      const occupiedHeadcount = parseSafeIntColumn(
        headcountRes.rows[0]?.cnt ?? 0,
        'principal.headcount',
      );
      assertHeadcountAdmission(quotaPolicy, occupiedHeadcount);

      if (parentAccountId !== null && parentEnvId !== null) {
        await tx.client.query(
          'SELECT id FROM opc.budget_account WHERE company_id = $1 AND id = $2 FOR UPDATE',
          [tx.companyId, parentAccountId],
        );
        await tx.client.query(
          'SELECT id FROM opc.envelope WHERE company_id = $1 AND id = $2 FOR UPDATE',
          [tx.companyId, parentEnvId],
        );
      }

      const { blueprint: bpRow, manifest: mRow } = await lockBlueprintAndManifestForUpdate(
        tx.client,
        tx.companyId,
        targetManifestId,
      );
      if (mRow.state !== 'TRIAL') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot start trial for manifest in state ${mRow.state}, expected TRIAL`,
          { manifestId: targetManifestId, state: mRow.state },
        );
      }

      const manifestCap = microUsd(
        parseBigIntColumn(
          mRow.trial_budget_cap_micro_usd,
          'agent_manifest_version.trial_budget_cap_micro_usd',
        ),
      );
      if (requestedCap !== undefined && requestedCap > manifestCap) {
        throw new OpcError(
          'BUDGET_EXCEEDED',
          'Requested trialBudgetCapMicroUsd exceeds compiled manifest trial cap',
          {
            requestedTrialBudgetCapMicroUsd: requestedCap.toString(),
            manifestTrialBudgetCapMicroUsd: manifestCap.toString(),
          },
        );
      }
      const effectiveTrialCap = requestedCap ?? manifestCap;

      const assignedAgentId = requestedAgentId ?? principalId(randomUUID());
      if (requestedAgentId !== null) {
        const dupPrincipal = await tx.client.query<{ readonly id: string }>(
          'SELECT id FROM opc.principal WHERE id = $1',
          [assignedAgentId],
        );
        if (dupPrincipal.rows.length > 0) {
          throw new OpcError('CONFLICT_CAS', 'Principal ID already exists', {
            principalId: assignedAgentId,
          });
        }
      }

      const assignedOrgId = orgId(bpRow.home_org_id);
      await tx.client.query(
        `INSERT INTO opc.principal (
           company_id, id, org_id, kind, name, agent_lifecycle, active
         ) VALUES ($1, $2, $3, 'agent', $4, 'CREATED', false)`,
        [tx.companyId, assignedAgentId, assignedOrgId, agentName],
      );

      const events: CommandOutboxEventInput[] = [];
      let trialEnvelopeId: EnvelopeId | null = null;
      if (parentEnvId !== null && effectiveTrialCap > 0n) {
        const delegated = await delegateEnvelopeInTx(tx.client, {
          companyId: tx.companyId,
          childEnvelopeId: envelopeId(randomUUID()),
          parentEnvelopeId: parentEnvId,
          ownerPrincipalId: assignedAgentId,
          orgId: assignedOrgId,
          label: `trial:${mRow.manifest_key}:v${mRow.version_num}:${agentName}`,
          amountMicroUsd: effectiveTrialCap,
        });
        trialEnvelopeId = delegated.child.envelopeId;
        events.push(...delegated.events);
      }

      const bindingId = randomUUID();
      const bindingRes = await tx.client.query<{ readonly bound_at: Date | string }>(
        `INSERT INTO opc.agent_instance_binding (
           company_id, id, principal_id, manifest_version_id, trial_envelope_id
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING bound_at`,
        [tx.companyId, bindingId, assignedAgentId, targetManifestId, trialEnvelopeId],
      );
      const boundAtIso = parseTimestampColumn(
        bindingRes.rows[0]!.bound_at,
        'agent_instance_binding.bound_at',
      ).iso;

      let rawToken: string | null = null;
      if (issueApiToken) {
        const pair = generateApiToken();
        rawToken = pair.rawToken;
        await tx.client.query(
          `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
           VALUES ($1, $2, $3, $4, $5)`,
          [tx.companyId, randomUUID(), assignedAgentId, pair.tokenHash, tokenLabel],
        );
      }

      events.push({
        eventType: 'hr.manifest.trial_started',
        aggregateType: 'agent_manifest_version',
        aggregateId: targetManifestId,
        correlationKey: targetManifestId,
        payload: {
          bindingId,
          manifestId: targetManifestId,
          agentPrincipalId: assignedAgentId,
          agentName,
          orgId: assignedOrgId,
          agentLifecycle: 'CREATED',
          trialEnvelopeId,
          trialBudgetCapMicroUsd: effectiveTrialCap.toString(),
        },
      });

      const baseResult: StartManifestTrialResult = {
        bindingId,
        companyId: tx.companyId,
        manifestId: targetManifestId,
        manifestState: mRow.state,
        agentPrincipalId: assignedAgentId,
        agentName,
        orgId: assignedOrgId,
        agentLifecycle: 'CREATED',
        active: false,
        trialEnvelopeId,
        trialBudgetCapMicroUsd: effectiveTrialCap.toString(),
        apiToken: null,
        boundAtIso,
      };

      return {
        result: { ...baseResult, apiToken: rawToken },
        receiptResult: baseResult,
        targetType: 'agent_instance_binding',
        targetId: bindingId,
        auditSummary: `Started trial instance ${agentName} (${assignedAgentId}) for manifest ${mRow.manifest_key}@v${mRow.version_num}`,
        events,
      };
    },
  });
}

/**
 * Promotes a `TRIAL` manifest to `ACTIVE` (`ManageAgentLifecycle`) under 3-domain Separation of Duties
 * (`releaseApprover` distinct from author, compiler, AND evaluator), activates bound `CREATED` trial agents,
 * and issues `required_grants_json` only within `releaseApprover`'s non-forbidden active grant ceiling.
 */
export async function activateManifest(
  bus: CommandBus,
  input: ActivateManifestInput,
): Promise<CommandExecutionResult<ActivateManifestResult>> {
  const targetManifestId = manifestId(input.manifestId);
  const expectedStateVersion = assertPositiveSafeInt(
    input.expectedStateVersion,
    'expectedStateVersion',
  );
  const requestedAgentId =
    input.agentPrincipalId !== undefined ? principalId(input.agentPrincipalId) : undefined;

  return await executeWithDeniedAudit(async (setDeniedAudit) => {
    return await bus.execute<ActivateManifestResult>({
      command: 'ManageAgentLifecycle',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: input.idempotencyKey,
      payload: {
        action: 'activate_manifest',
        manifestId: targetManifestId,
        expectedStateVersion,
        agentPrincipalId: requestedAgentId ?? null,
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
          { table: 'opc.agent_manifest_version', id: targetManifestId },
          { table: 'opc.principal', id: requestedAgentId },
        ]),
      handler: async (tx) => {
        // Canonical lock order: company_guard (held) -> agent_blueprint_version -> agent_manifest_version
        // -> principal -> agent_instance_binding.
        const { blueprint: bpRow, manifest: mRow } = await lockBlueprintAndManifestForUpdate(
          tx.client,
          tx.companyId,
          targetManifestId,
        );
        const actualStateVersion = parseSafeIntColumn(
          mRow.state_version,
          'agent_manifest_version.state_version',
        );
        if (actualStateVersion !== expectedStateVersion) {
          throw new OpcError('CONFLICT_CAS', 'Manifest stateVersion CAS mismatch', {
            expectedStateVersion,
            actualStateVersion,
          });
        }
        assertManifestTransition(mRow.state, 'ACTIVE');

        const touchedDomains = parseJsonStringArray(bpRow.touched_domains_json);
        const touchesProtectedFlag = parseTouchesProtectedFlag(bpRow.protected_domain_flags_json);
        const firewallDecision = evaluateEvolutionFirewall({
          touchedDomains,
          ...(touchesProtectedFlag ? { touchesProtectedFlag: true } : {}),
          authorPrincipalId: principalId(mRow.author_principal_id),
          compilerPrincipalId: principalId(mRow.compiler_principal_id),
          ...(mRow.evaluator_principal_id !== null
            ? { evaluatorPrincipalId: principalId(mRow.evaluator_principal_id) }
            : {}),
          releaseApproverPrincipalId: tx.actor.principalId,
        });
        if (!firewallDecision.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_manifest_version',
            targetId: targetManifestId,
            reason: firewallDecision.reason,
            metadata: {
              action: 'activate_manifest',
              authorPrincipalId: mRow.author_principal_id,
              compilerPrincipalId: mRow.compiler_principal_id,
              evaluatorPrincipalId: mRow.evaluator_principal_id,
              releaseApproverPrincipalId: tx.actor.principalId,
              ...(firewallDecision.violatedDomains !== undefined
                ? { violatedDomains: firewallDecision.violatedDomains }
                : {}),
            },
          });
          throw new OpcError(
            firewallDecision.code,
            firewallDecision.reason,
            firewallDecision.violatedDomains !== undefined
              ? { violatedDomains: firewallDecision.violatedDomains }
              : undefined,
          );
        }

        const requiredGrants = parseJsonStringArray(mRow.required_grants_json);
        const actorGrantableSet = await loadActiveGrantablePermissionsInTx(
          tx.client,
          tx.companyId,
          tx.actor.principalId,
        );
        const grantCheck = evaluateRequestedGrantAuthority(
          requiredGrants,
          actorGrantableSet,
          undefined,
        );
        if (!grantCheck.allowed) {
          setDeniedAudit({
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'ManageAgentLifecycle',
            targetType: 'agent_manifest_version',
            targetId: targetManifestId,
            reason: grantCheck.reason,
            metadata: {
              action: 'activate_manifest',
              requiredGrants,
              forbiddenPermissions: grantCheck.forbiddenPermissions,
              missingFromAuthority: grantCheck.missingFromAuthority,
            },
          });
          throw new OpcError('FORBIDDEN', grantCheck.reason, {
            forbiddenPermissions: grantCheck.forbiddenPermissions,
            missingFromAuthority: grantCheck.missingFromAuthority,
          });
        }

        const boundPrincipalLookup = (
          await tx.client.query<{ readonly principal_id: string }>(
            `SELECT DISTINCT principal_id
             FROM opc.agent_instance_binding
             WHERE company_id = $1
               AND manifest_version_id = $2
               AND revoked_at IS NULL
             ORDER BY principal_id ASC`,
            [tx.companyId, targetManifestId],
          )
        ).rows;

        const boundPrincipalIds = (
          requestedAgentId !== undefined
            ? [requestedAgentId]
            : boundPrincipalLookup.map((b) => principalId(b.principal_id))
        ).sort();

        const principalRows =
          boundPrincipalIds.length > 0
            ? (
                await tx.client.query<RawAgentPrincipalRow>(
                  `SELECT company_id, id, org_id, kind, name, agent_lifecycle, active, version
                   FROM opc.principal
                   WHERE company_id = $1 AND id = ANY($2::uuid[])
                   ORDER BY id ASC
                   FOR UPDATE`,
                  [tx.companyId, boundPrincipalIds],
                )
              ).rows
            : [];

        const bindingRows = (
          await tx.client.query<{ readonly id: string; readonly principal_id: string }>(
            `SELECT id, principal_id
             FROM opc.agent_instance_binding
             WHERE company_id = $1
               AND manifest_version_id = $2
               AND revoked_at IS NULL
             ORDER BY id ASC
             FOR UPDATE`,
            [tx.companyId, targetManifestId],
          )
        ).rows;

        if (requestedAgentId !== undefined) {
          const matchedBinding = bindingRows.find((b) => b.principal_id === requestedAgentId);
          if (matchedBinding === undefined) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Specified agentPrincipalId does not hold an active binding to this manifest',
              { manifestId: targetManifestId, agentPrincipalId: requestedAgentId },
            );
          }
        } else {
          const lockedSet = new Set(principalRows.map((p) => p.id));
          if (bindingRows.some((b) => !lockedSet.has(b.principal_id))) {
            throw new OpcError('CONFLICT_CAS', 'Bound principals changed concurrently during manifest activation');
          }
        }

        const manifestUpdateRes = await tx.client.query<RawManifestRow>(
          `UPDATE opc.agent_manifest_version
           SET state = 'ACTIVE',
               release_approver_principal_id = $3,
               state_version = state_version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2 AND state_version = $4
           RETURNING ${MANIFEST_COLUMNS}`,
          [tx.companyId, targetManifestId, tx.actor.principalId, actualStateVersion],
        );
        const updatedManifestRow = manifestUpdateRes.rows[0];
        if (updatedManifestRow === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Manifest activation CAS update conflicted');
        }
        const manifestView = mapManifestRow(updatedManifestRow);

        const activatedAgentPrincipalIds: PrincipalId[] = [];
        const issuedGrantIds: string[] = [];

        for (const pRow of principalRows) {
          if (pRow.kind !== 'agent' || pRow.agent_lifecycle === null) {
            throw new OpcError('VALIDATION_ERROR', 'Bound principal must be an agent');
          }
          if (requestedAgentId === undefined && pRow.agent_lifecycle === 'ACTIVE') {
            continue;
          }
          assertAgentLifecycleTransition(pRow.agent_lifecycle, 'ACTIVE');
          const pId = principalId(pRow.id);
          const pVersion = parseSafeIntColumn(pRow.version, 'principal.version');
          const pUpdate = await tx.client.query<{ readonly id: string }>(
            `UPDATE opc.principal
             SET agent_lifecycle = 'ACTIVE',
                 active = true,
                 version = version + 1
             WHERE company_id = $1 AND id = $2 AND version = $3
             RETURNING id`,
            [tx.companyId, pId, pVersion],
          );
          if (pUpdate.rows[0] === undefined) {
            throw new OpcError('CONFLICT_CAS', 'Agent principal activation CAS update conflicted');
          }
          activatedAgentPrincipalIds.push(pId);

          const existingGrantsRes = await tx.client.query<{ readonly permission: string }>(
            `SELECT permission
             FROM opc.grant_record
             WHERE company_id = $1
               AND principal_id = $2
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > clock_timestamp())`,
            [tx.companyId, pId],
          );
          const alreadyHeld = new Set(existingGrantsRes.rows.map((r) => r.permission));
          for (const permission of requiredGrants) {
            if (alreadyHeld.has(permission)) {
              continue;
            }
            const grantId = randomUUID();
            await tx.client.query(
              `INSERT INTO opc.grant_record (
                 company_id, id, principal_id, issuer_id, permission, scope_ref, purpose
               ) VALUES ($1, $2, $3, $4, $5, $6, 'hr.manifest.activated')`,
              [tx.companyId, grantId, pId, tx.actor.principalId, permission, targetManifestId],
            );
            issuedGrantIds.push(grantId);
          }
        }

        const result: ActivateManifestResult = {
          manifest: manifestView,
          activatedAgentPrincipalIds,
          issuedGrantIds,
        };

        return {
          result,
          targetType: 'agent_manifest_version',
          targetId: manifestView.manifestId,
          auditSummary: `Activated manifest ${manifestView.manifestKey}@v${manifestView.versionNum} (${activatedAgentPrincipalIds.length} agent(s) activated)`,
          events: [
            {
              eventType: 'hr.manifest.activated',
              aggregateType: 'agent_manifest_version',
              aggregateId: manifestView.manifestId,
              correlationKey: manifestView.manifestId,
              payload: {
                manifestId: manifestView.manifestId,
                state: manifestView.state,
                stateVersion: manifestView.stateVersion,
                releaseApproverPrincipalId: manifestView.releaseApproverPrincipalId,
                activatedAgentPrincipalIds,
                issuedGrantIds,
              },
            },
          ],
        };
      },
    });
  }, bus);
}

/**
 * Deprecates an `ACTIVE` manifest (`ACTIVE -> DEPRECATED`, `ManageAgentLifecycle`).
 */
export async function deprecateManifest(
  bus: CommandBus,
  input: TransitionManifestTerminalInput,
): Promise<CommandExecutionResult<AgentManifestView>> {
  const targetManifestId = manifestId(input.manifestId);
  const expectedStateVersion =
    input.expectedStateVersion !== undefined
      ? assertPositiveSafeInt(input.expectedStateVersion, 'expectedStateVersion')
      : undefined;
  const reason = normalizeOptionalText(input.reason, 'reason');

  return await bus.execute<AgentManifestView>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'deprecate_manifest',
      manifestId: targetManifestId,
      expectedStateVersion: expectedStateVersion ?? null,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.agent_manifest_version', id: targetManifestId },
      ]),
    handler: async (tx) => {
      const { manifest: mRow } = await lockBlueprintAndManifestForUpdate(
        tx.client,
        tx.companyId,
        targetManifestId,
      );
      const actualStateVersion = parseSafeIntColumn(
        mRow.state_version,
        'agent_manifest_version.state_version',
      );
      assertCasStateVersionIfProvided(expectedStateVersion, actualStateVersion, 'Manifest');
      assertManifestTransition(mRow.state, 'DEPRECATED');

      const updatedRes = await tx.client.query<RawManifestRow>(
        `UPDATE opc.agent_manifest_version
         SET state = 'DEPRECATED',
             state_version = state_version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND state_version = $3
         RETURNING ${MANIFEST_COLUMNS}`,
        [tx.companyId, targetManifestId, actualStateVersion],
      );
      const view = mapManifestRow(updatedRes.rows[0]!);

      return {
        result: view,
        targetType: 'agent_manifest_version',
        targetId: view.manifestId,
        auditSummary: `Deprecated manifest ${view.manifestKey}@v${view.versionNum}`,
        ...(reason !== null ? { auditMetadata: { reason } } : {}),
        events: [
          {
            eventType: 'hr.manifest.deprecated',
            aggregateType: 'agent_manifest_version',
            aggregateId: view.manifestId,
            correlationKey: view.manifestId,
            payload: {
              manifestId: view.manifestId,
              fromState: mRow.state,
              state: view.state,
              stateVersion: view.stateVersion,
              reason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Retires a `DEPRECATED` manifest (`DEPRECATED -> RETIRED`, `ManageAgentLifecycle`).
 * Fails `CONFLICT_CAS` if any non-revoked `opc.agent_instance_binding` still references this manifest.
 */
export async function retireManifest(
  bus: CommandBus,
  input: TransitionManifestTerminalInput,
): Promise<CommandExecutionResult<AgentManifestView>> {
  const targetManifestId = manifestId(input.manifestId);
  const expectedStateVersion =
    input.expectedStateVersion !== undefined
      ? assertPositiveSafeInt(input.expectedStateVersion, 'expectedStateVersion')
      : undefined;
  const reason = normalizeOptionalText(input.reason, 'reason');

  return await bus.execute<AgentManifestView>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'retire_manifest',
      manifestId: targetManifestId,
      expectedStateVersion: expectedStateVersion ?? null,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.agent_manifest_version', id: targetManifestId },
      ]),
    handler: async (tx) => {
      const { manifest: mRow } = await lockBlueprintAndManifestForUpdate(
        tx.client,
        tx.companyId,
        targetManifestId,
      );
      const actualStateVersion = parseSafeIntColumn(
        mRow.state_version,
        'agent_manifest_version.state_version',
      );
      assertCasStateVersionIfProvided(expectedStateVersion, actualStateVersion, 'Manifest');
      assertManifestTransition(mRow.state, 'RETIRED');

      const activeBindingsRes = await tx.client.query<{
        readonly id: string;
        readonly principal_id: string;
      }>(
        `SELECT id, principal_id
         FROM opc.agent_instance_binding
         WHERE company_id = $1
           AND manifest_version_id = $2
           AND revoked_at IS NULL
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetManifestId],
      );
      if (activeBindingsRes.rows.length > 0) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Cannot retire manifest while non-revoked agent instance bindings exist',
          {
            manifestId: targetManifestId,
            activeBindingCount: activeBindingsRes.rows.length,
            boundPrincipalIds: activeBindingsRes.rows.map((r) => r.principal_id),
          },
        );
      }

      const updatedRes = await tx.client.query<RawManifestRow>(
        `UPDATE opc.agent_manifest_version
         SET state = 'RETIRED',
             state_version = state_version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND state_version = $3
         RETURNING ${MANIFEST_COLUMNS}`,
        [tx.companyId, targetManifestId, actualStateVersion],
      );
      const view = mapManifestRow(updatedRes.rows[0]!);

      return {
        result: view,
        targetType: 'agent_manifest_version',
        targetId: view.manifestId,
        auditSummary: `Retired manifest ${view.manifestKey}@v${view.versionNum}`,
        ...(reason !== null ? { auditMetadata: { reason } } : {}),
        events: [
          {
            eventType: 'hr.manifest.retired',
            aggregateType: 'agent_manifest_version',
            aggregateId: view.manifestId,
            correlationKey: view.manifestId,
            payload: {
              manifestId: view.manifestId,
              fromState: mRow.state,
              state: view.state,
              stateVersion: view.stateVersion,
              reason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Emergency manifest revocation (`{COMPILED, EVALUATING, TRIAL, ACTIVE, DEPRECATED} -> REVOKED`, `ManageAgentLifecycle`):
 * atomically revokes bindings and API tokens, fences all active leases + bumps step epochs + marks affected runs `LOST`,
 * and quarantines active/suspended bound agents (`active = false`).
 */
export async function revokeManifest(
  bus: CommandBus,
  input: TransitionManifestTerminalInput,
): Promise<CommandExecutionResult<RevokeManifestResult>> {
  const targetManifestId = manifestId(input.manifestId);
  const expectedStateVersion =
    input.expectedStateVersion !== undefined
      ? assertPositiveSafeInt(input.expectedStateVersion, 'expectedStateVersion')
      : undefined;
  const reason = normalizeOptionalText(input.reason, 'reason');

  return await bus.execute<RevokeManifestResult>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'revoke_manifest',
      manifestId: targetManifestId,
      expectedStateVersion: expectedStateVersion ?? null,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.agent_manifest_version', id: targetManifestId },
      ]),
    handler: async (tx) => {
      // Non-locking lookup of bound principals first so task -> step -> run -> lease locks precede blueprint -> manifest -> binding.
      const boundPrincipalLookup = await tx.client.query<{ readonly principal_id: string }>(
        `SELECT principal_id
         FROM opc.agent_instance_binding
         WHERE company_id = $1
           AND manifest_version_id = $2
           AND revoked_at IS NULL
         ORDER BY principal_id ASC`,
        [tx.companyId, targetManifestId],
      );
      const lookupPrincipalIds = [
        ...new Set(boundPrincipalLookup.rows.map((r) => principalId(r.principal_id))),
      ].sort();

      const fenced = await lockAndFenceActiveLeasesForPrincipalsInTx(
        tx.client,
        tx.companyId,
        lookupPrincipalIds,
      );

      const { manifest: mRow } = await lockBlueprintAndManifestForUpdate(
        tx.client,
        tx.companyId,
        targetManifestId,
      );
      const actualStateVersion = parseSafeIntColumn(
        mRow.state_version,
        'agent_manifest_version.state_version',
      );
      assertCasStateVersionIfProvided(expectedStateVersion, actualStateVersion, 'Manifest');
      assertManifestTransition(mRow.state, 'REVOKED');

      const boundPrincipalRows =
        lookupPrincipalIds.length > 0
          ? (
              await tx.client.query<RawAgentPrincipalRow>(
                `SELECT company_id, id, org_id, kind, name, agent_lifecycle, active, version
                 FROM opc.principal
                 WHERE company_id = $1 AND id = ANY($2::uuid[])
                 ORDER BY id ASC
                 FOR UPDATE`,
                [tx.companyId, lookupPrincipalIds],
              )
            ).rows
          : [];

      const activeBindings = (
        await tx.client.query<{ readonly id: string; readonly principal_id: string }>(
          `SELECT id, principal_id
           FROM opc.agent_instance_binding
           WHERE company_id = $1
             AND manifest_version_id = $2
             AND revoked_at IS NULL
           ORDER BY id ASC
           FOR UPDATE`,
          [tx.companyId, targetManifestId],
        )
      ).rows;
      const boundPrincipalIds = [
        ...new Set(activeBindings.map((r) => principalId(r.principal_id))),
      ].sort();
      const lockedPrincipalIdSet = new Set(lookupPrincipalIds);
      if (boundPrincipalIds.some((id) => !lockedPrincipalIdSet.has(id))) {
        throw new OpcError('CONFLICT_CAS', 'Bound principals changed concurrently during manifest revocation');
      }

      const manifestUpdateRes = await tx.client.query<RawManifestRow>(
        `UPDATE opc.agent_manifest_version
         SET state = 'REVOKED',
             revoker_principal_id = $3,
             state_version = state_version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND state_version = $4
         RETURNING ${MANIFEST_COLUMNS}`,
        [tx.companyId, targetManifestId, tx.actor.principalId, actualStateVersion],
      );
      const manifestView = mapManifestRow(manifestUpdateRes.rows[0]!);

      const { revokedTokenCount, revokedBindingIds } =
        await revokeTokensAndBindingsForPrincipalsInTx(tx.client, tx.companyId, boundPrincipalIds);

      const quarantinedPrincipalIds: PrincipalId[] = [];
      for (const pRow of boundPrincipalRows) {
        if (
          pRow.kind === 'agent' &&
          (pRow.agent_lifecycle === 'ACTIVE' || pRow.agent_lifecycle === 'SUSPENDED')
        ) {
          assertAgentLifecycleTransition(pRow.agent_lifecycle, 'QUARANTINED');
          const pId = principalId(pRow.id);
          await tx.client.query(
            `UPDATE opc.principal
             SET agent_lifecycle = 'QUARANTINED',
                 active = false,
                 version = version + 1
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, pId],
          );
          quarantinedPrincipalIds.push(pId);
        }
      }

      const result: RevokeManifestResult = {
        manifest: manifestView,
        revokedBindingIds,
        revokedTokenCount,
        quarantinedPrincipalIds,
        revokedLeaseIds: fenced.revokedLeaseIds,
        fencedStepIds: fenced.fencedStepIds,
        lostRunIds: fenced.lostRunIds,
      };

      return {
        result,
        targetType: 'agent_manifest_version',
        targetId: manifestView.manifestId,
        auditSummary: `Revoked manifest ${manifestView.manifestKey}@v${manifestView.versionNum} (fenced ${fenced.revokedLeaseIds.length} lease(s), quarantined ${quarantinedPrincipalIds.length} agent(s))`,
        ...(reason !== null ? { auditMetadata: { reason } } : {}),
        events: [
          {
            eventType: 'hr.manifest.revoked',
            aggregateType: 'agent_manifest_version',
            aggregateId: manifestView.manifestId,
            correlationKey: manifestView.manifestId,
            payload: {
              manifestId: manifestView.manifestId,
              fromState: mRow.state,
              state: manifestView.state,
              stateVersion: manifestView.stateVersion,
              revokerPrincipalId: manifestView.revokerPrincipalId,
              revokedBindingIds,
              revokedTokenCount,
              quarantinedPrincipalIds,
              revokedLeaseIds: fenced.revokedLeaseIds,
              fencedStepIds: fenced.fencedStepIds,
              lostRunIds: fenced.lostRunIds,
              reason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Lists agent blueprints scoped to the caller's company (`QueryAuthorizedView`).
 */
export async function listBlueprints(
  bus: CommandBus,
  input: ListBlueprintsInput,
): Promise<CommandExecutionResult<readonly AgentBlueprintView[]>> {
  const filterKey =
    input.blueprintKey !== undefined
      ? assertNonEmptyText(input.blueprintKey, 'blueprintKey')
      : undefined;
  const filterHomeOrgId = input.homeOrgId !== undefined ? orgId(input.homeOrgId) : undefined;
  if (input.state !== undefined && !BLUEPRINT_STATUSES.includes(input.state)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid blueprint state: ${String(input.state)}`);
  }

  return await bus.execute<readonly AgentBlueprintView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListBlueprints',
      blueprintKey: filterKey ?? null,
      state: input.state ?? null,
      homeOrgId: filterHomeOrgId ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: filterHomeOrgId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      const conditions: string[] = ['company_id = $1'];
      if (filterKey !== undefined) {
        params.push(filterKey);
        conditions.push(`blueprint_key = $${params.length}`);
      }
      if (input.state !== undefined) {
        params.push(input.state);
        conditions.push(`state = $${params.length}`);
      }
      if (filterHomeOrgId !== undefined) {
        params.push(filterHomeOrgId);
        conditions.push(`home_org_id = $${params.length}`);
      }

      const res = await tx.client.query<RawBlueprintRow>(
        `SELECT ${BLUEPRINT_COLUMNS}
         FROM opc.agent_blueprint_version
         WHERE ${conditions.join(' AND ')}
         ORDER BY blueprint_key ASC, version_num DESC, id ASC`,
        params,
      );
      const views = res.rows.map(mapBlueprintRow);

      return {
        result: views,
        targetType: 'agent_blueprint_version',
        targetId: tx.companyId,
        auditSummary: `Listed ${views.length} agent blueprint(s)`,
      };
    },
  });
}

/**
 * Lists compiled agent manifests scoped to the caller's company (`QueryAuthorizedView`).
 */
export async function listManifests(
  bus: CommandBus,
  input: ListManifestsInput,
): Promise<CommandExecutionResult<readonly AgentManifestView[]>> {
  const filterKey =
    input.manifestKey !== undefined
      ? assertNonEmptyText(input.manifestKey, 'manifestKey')
      : undefined;
  const filterBlueprintId =
    input.blueprintId !== undefined ? blueprintId(input.blueprintId) : undefined;
  if (input.state !== undefined && !MANIFEST_STATUSES.includes(input.state)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid manifest state: ${String(input.state)}`);
  }

  return await bus.execute<readonly AgentManifestView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListManifests',
      manifestKey: filterKey ?? null,
      blueprintId: filterBlueprintId ?? null,
      state: input.state ?? null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.agent_blueprint_version', id: filterBlueprintId },
      ]),
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId];
      const conditions: string[] = ['company_id = $1'];
      if (filterKey !== undefined) {
        params.push(filterKey);
        conditions.push(`manifest_key = $${params.length}`);
      }
      if (filterBlueprintId !== undefined) {
        params.push(filterBlueprintId);
        conditions.push(`blueprint_version_id = $${params.length}`);
      }
      if (input.state !== undefined) {
        params.push(input.state);
        conditions.push(`state = $${params.length}`);
      }

      const res = await tx.client.query<RawManifestRow>(
        `SELECT ${MANIFEST_COLUMNS}
         FROM opc.agent_manifest_version
         WHERE ${conditions.join(' AND ')}
         ORDER BY manifest_key ASC, version_num DESC, id ASC`,
        params,
      );
      const views = res.rows.map(mapManifestRow);

      return {
        result: views,
        targetType: 'agent_manifest_version',
        targetId: filterBlueprintId ?? tx.companyId,
        auditSummary: `Listed ${views.length} agent manifest(s)`,
      };
    },
  });
}

/**
 * Inspects an agent principal's 7-category retirement readiness (`QueryAuthorizedView`).
 */
export async function inspectRetirementReadiness(
  bus: CommandBus,
  input: InspectRetirementReadinessInput,
): Promise<CommandExecutionResult<AgentRetirementReadinessView>> {
  const targetAgentId = principalId(input.agentPrincipalId);
  const unknownDependencies =
    input.unknownDependencies !== undefined
      ? assertNonNegativeSafeInt(input.unknownDependencies, 'unknownDependencies')
      : 0;

  return await bus.execute<AgentRetirementReadinessView>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'InspectRetirementReadiness',
      agentPrincipalId: targetAgentId,
      unknownDependencies,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: targetAgentId },
      ]),
    handler: async (tx) => {
      const principalRes = await tx.client.query<RawAgentPrincipalRow>(
        `SELECT company_id, id, org_id, kind, name, agent_lifecycle, active, version
         FROM opc.principal
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, targetAgentId],
      );
      const pRow = principalRes.rows[0];
      if (pRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Agent principal not found or access denied');
      }
      if (pRow.kind !== 'agent' || pRow.agent_lifecycle === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Retirement readiness inspection applies only to agent principals',
          { principalId: targetAgentId, kind: pRow.kind },
        );
      }

      const readiness = await collectAgentRetirementBlockersInTx(
        tx.client,
        tx.companyId,
        targetAgentId,
        unknownDependencies,
      );

      return {
        result: {
          companyId: tx.companyId,
          agentPrincipalId: targetAgentId,
          agentLifecycle: pRow.agent_lifecycle,
          active: pRow.active,
          ...readiness,
        },
        targetType: 'principal',
        targetId: targetAgentId,
        auditSummary: `Inspected retirement readiness for agent ${targetAgentId} (ready=${readiness.ready}, totalBlockers=${readiness.totalBlockers})`,
      };
    },
  });
}

/**
 * Transitions an agent principal's lifecycle (`ManageAgentLifecycle`):
 * - `ACTIVE <-> SUSPENDED`: sets `active = (targetLifecycle === 'ACTIVE')`, fences active leases on suspend while keeping headcount seat
 * - `{ACTIVE, SUSPENDED} -> QUARANTINED`: emergency containment revoking tokens, bindings, and fencing active leases
 * - `QUARANTINED -> SUSPENDED`: clears quarantine while remaining inactive
 * - `{CREATED, SUSPENDED} -> RETIRED`: runs all 7 safe-retirement checks (`CONFLICT_CAS` with `blockingCategories` if non-ready), sets `active = false`, revokes tokens & bindings, frees headcount seat, and preserves full audit/usage/artifact history
 */
export async function transitionAgentLifecycle(
  bus: CommandBus,
  input: TransitionAgentLifecycleInput,
): Promise<CommandExecutionResult<TransitionAgentLifecycleResult>> {
  const targetAgentId = principalId(input.agentPrincipalId);
  if (!AGENT_LIFECYCLES.includes(input.targetLifecycle)) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Invalid target agentLifecycle: ${String(input.targetLifecycle)}`,
    );
  }
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : undefined;
  const reason = normalizeOptionalText(input.reason, 'reason');
  const unknownDependencies =
    input.unknownDependencies !== undefined
      ? assertNonNegativeSafeInt(input.unknownDependencies, 'unknownDependencies')
      : 0;

  return await bus.execute<TransitionAgentLifecycleResult>({
    command: 'ManageAgentLifecycle',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'transition_agent_lifecycle',
      agentPrincipalId: targetAgentId,
      targetLifecycle: input.targetLifecycle,
      expectedVersion: expectedVersion ?? null,
      reason,
      unknownDependencies,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyAuthContext(tx.client, tx.companyId, [
        { table: 'opc.principal', id: targetAgentId },
      ]),
    handler: async (tx) => {
      // Canonical lock order: company_guard (held) -> organization -> agent_quota_policy -> envelope
      // -> task -> step -> run -> lease -> agent_request_ticket -> dispatch_attempt -> reservation
      // -> handoff_record -> consumer_subscription -> agent_manifest_version -> principal -> agent_instance_binding.
      await tx.client.query(
        `SELECT id FROM opc.organization
         WHERE company_id = $1 AND owner_principal_id = $2
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT company_id FROM opc.agent_quota_policy WHERE company_id = $1 FOR UPDATE`,
        [tx.companyId],
      );
      await tx.client.query(
        `SELECT id FROM opc.envelope
         WHERE company_id = $1 AND owner_principal_id = $2
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT id FROM opc.task
         WHERE company_id = $1
           AND (
             COALESCE(owner_principal_id, created_by_principal_id) = $2
             OR id IN (SELECT task_id FROM opc.step WHERE company_id = $1 AND assigned_principal_id = $2)
             OR id IN (SELECT task_id FROM opc.lease WHERE company_id = $1 AND worker_principal_id = $2 AND active = true)
           )
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      const lockedSteps = (
        await tx.client.query<{ readonly id: string; readonly status: StepStatus }>(
          `SELECT id, status FROM opc.step
           WHERE company_id = $1
             AND (
               assigned_principal_id = $2
               OR id IN (SELECT step_id FROM opc.lease WHERE company_id = $1 AND worker_principal_id = $2 AND active = true)
             )
           ORDER BY id ASC FOR UPDATE`,
          [tx.companyId, targetAgentId],
        )
      ).rows;
      const lockedRuns = (
        await tx.client.query<{ readonly id: string; readonly status: RunStatus }>(
          `SELECT id, status FROM opc.run
           WHERE company_id = $1
             AND (
               worker_principal_id = $2
               OR id IN (SELECT run_id FROM opc.lease WHERE company_id = $1 AND worker_principal_id = $2 AND active = true)
             )
           ORDER BY id ASC FOR UPDATE`,
          [tx.companyId, targetAgentId],
        )
      ).rows;
      await tx.client.query(
        `SELECT id FROM opc.lease
         WHERE company_id = $1 AND worker_principal_id = $2 AND active = true
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT id FROM opc.agent_request_ticket
         WHERE company_id = $1 AND principal_id = $2 AND state IN ('QUEUED', 'RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT id FROM opc.dispatch_attempt
         WHERE company_id = $1 AND producer_principal_id = $2 AND status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT id FROM opc.reservation
         WHERE company_id = $1 AND principal_id = $2 AND status IN ('HELD', 'AT_RISK')
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT id FROM opc.handoff_record
         WHERE company_id = $1 AND state IN ('PROPOSED', 'ACCEPTED') AND (old_owner_id = $2 OR new_owner_id = $2)
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      await tx.client.query(
        `SELECT id FROM opc.consumer_subscription
         WHERE company_id = $1 AND state = 'ACTIVE' AND consumer_principal_id = $2
         ORDER BY id ASC FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );

      await tx.client.query(
        `SELECT m.id
         FROM opc.agent_manifest_version m
         WHERE m.company_id = $1
           AND m.id IN (
             SELECT b.manifest_version_id
             FROM opc.agent_instance_binding b
             WHERE b.company_id = $1 AND b.principal_id = $2
           )
         ORDER BY m.id ASC
         FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );

      const principalRes = await tx.client.query<RawAgentPrincipalRow>(
        `SELECT company_id, id, org_id, kind, name, agent_lifecycle, active, version
         FROM opc.principal
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetAgentId],
      );
      const pRow = principalRes.rows[0];
      if (pRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Agent principal not found or access denied');
      }
      if (pRow.kind !== 'agent' || pRow.agent_lifecycle === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Lifecycle transitions apply only to agent principals',
          { principalId: targetAgentId, kind: pRow.kind },
        );
      }

      const allBindingRows = (
        await tx.client.query<{
          readonly id: string;
          readonly manifest_version_id: string;
          readonly revoked_at: Date | string | null;
          readonly manifest_state: ManifestStatus;
        }>(
          `SELECT b.id, b.manifest_version_id, b.revoked_at, m.state AS manifest_state
           FROM opc.agent_instance_binding b
           JOIN opc.agent_manifest_version m
             ON m.company_id = b.company_id
            AND m.id = b.manifest_version_id
           WHERE b.company_id = $1 AND b.principal_id = $2
           ORDER BY b.bound_at DESC, b.id DESC
           FOR UPDATE OF b`,
          [tx.companyId, targetAgentId],
        )
      ).rows;

      const actualVersion = parseSafeIntColumn(pRow.version, 'principal.version');
      if (expectedVersion !== undefined && actualVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Agent principal version CAS mismatch', {
          expectedVersion,
          actualVersion,
        });
      }

      const fromLifecycle = pRow.agent_lifecycle;
      assertAgentLifecycleTransition(fromLifecycle, input.targetLifecycle);

      if (input.targetLifecycle === 'ACTIVE' && allBindingRows.length > 0) {
        if (fromLifecycle === 'CREATED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot activate manifest-bound CREATED agent directly via transitionAgentLifecycle; use activateManifest with 3-domain SoD',
            {
              agentPrincipalId: targetAgentId,
              latestManifestId: allBindingRows[0]?.manifest_version_id ?? null,
              latestManifestState: allBindingRows[0]?.manifest_state ?? null,
            },
          );
        }
        const hasValidActiveBinding = allBindingRows.some(
          (b) => b.revoked_at === null && b.manifest_state === 'ACTIVE',
        );
        if (!hasValidActiveBinding) {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            'Cannot activate agent without a non-revoked binding to an ACTIVE manifest',
            {
              agentPrincipalId: targetAgentId,
              latestManifestId: allBindingRows[0]?.manifest_version_id ?? null,
              latestManifestState: allBindingRows[0]?.manifest_state ?? null,
              latestBindingRevoked: allBindingRows[0]?.revoked_at !== null,
            },
          );
        }
      }

      if (input.targetLifecycle === 'RETIRED') {
        const readiness = await collectAgentRetirementBlockersInTx(
          tx.client,
          tx.companyId,
          targetAgentId,
          unknownDependencies,
        );
        if (!readiness.ready) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Agent retirement blocked by active obligations',
            {
              blocked: true,
              agentPrincipalId: targetAgentId,
              blockingCategories: readiness.blockingCategories,
              totalBlockers: readiness.totalBlockers,
              counts: readiness.counts,
            },
          );
        }
      }

      const nextActive = input.targetLifecycle === 'ACTIVE';
      const updatedPrincipalRes = await tx.client.query<RawAgentPrincipalRow>(
        `UPDATE opc.principal
         SET agent_lifecycle = $3,
             active = $4,
             version = version + 1
         WHERE company_id = $1 AND id = $2 AND version = $5
         RETURNING company_id, id, org_id, kind, name, agent_lifecycle, active, version`,
        [tx.companyId, targetAgentId, input.targetLifecycle, nextActive, actualVersion],
      );
      const updatedPrincipal = updatedPrincipalRes.rows[0];
      if (updatedPrincipal === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Agent lifecycle CAS update conflicted');
      }
      const nextVersion = parseSafeIntColumn(updatedPrincipal.version, 'principal.version');

      let fenced: {
        readonly revokedLeaseIds: readonly LeaseId[];
        readonly fencedStepIds: readonly StepId[];
        readonly lostRunIds: readonly RunId[];
      } = { revokedLeaseIds: [], fencedStepIds: [], lostRunIds: [] };

      if (
        (input.targetLifecycle === 'SUSPENDED' && fromLifecycle === 'ACTIVE') ||
        input.targetLifecycle === 'QUARANTINED'
      ) {
        fenced = await fenceAlreadyLockedLeasesInTx(
          tx.client,
          tx.companyId,
          [targetAgentId],
          lockedSteps,
          lockedRuns,
        );
      }

      let revokedTokenCount = 0;
      let revokedBindingCount = 0;
      if (input.targetLifecycle === 'QUARANTINED') {
        revokedTokenCount = await revokeApiTokensForPrincipalsInTx(
          tx.client,
          tx.companyId,
          [targetAgentId],
        );
      } else if (input.targetLifecycle === 'RETIRED') {
        const revoked = await revokeTokensAndBindingsForPrincipalsInTx(
          tx.client,
          tx.companyId,
          [targetAgentId],
        );
        revokedTokenCount = revoked.revokedTokenCount;
        revokedBindingCount = revoked.revokedBindingIds.length;
      }

      const eventTypeByTarget: Record<AgentLifecycle, string> = {
        CREATED: 'hr.agent.created',
        ACTIVE: 'hr.agent.activated',
        SUSPENDED: 'hr.agent.suspended',
        QUARANTINED: 'hr.agent.quarantined',
        RETIRED: 'hr.agent.retired',
      };

      const result: TransitionAgentLifecycleResult = {
        agentPrincipalId: targetAgentId,
        companyId: tx.companyId,
        orgId: updatedPrincipal.org_id !== null ? orgId(updatedPrincipal.org_id) : null,
        fromLifecycle,
        agentLifecycle: input.targetLifecycle,
        active: updatedPrincipal.active,
        version: nextVersion,
        revokedTokenCount,
        revokedBindingCount,
        revokedLeaseIds: fenced.revokedLeaseIds,
        fencedStepIds: fenced.fencedStepIds,
        lostRunIds: fenced.lostRunIds,
      };

      return {
        result,
        targetType: 'principal',
        targetId: targetAgentId,
        auditSummary: `Transitioned agent ${targetAgentId} lifecycle (${fromLifecycle} -> ${input.targetLifecycle})`,
        ...(reason !== null ? { auditMetadata: { reason } } : {}),
        events: [
          {
            eventType: eventTypeByTarget[input.targetLifecycle],
            aggregateType: 'principal',
            aggregateId: targetAgentId,
            correlationKey: targetAgentId,
            payload: {
              agentPrincipalId: targetAgentId,
              fromLifecycle,
              agentLifecycle: input.targetLifecycle,
              active: updatedPrincipal.active,
              version: nextVersion,
              revokedTokenCount,
              revokedBindingCount,
              revokedLeaseIds: fenced.revokedLeaseIds,
              fencedStepIds: fenced.fencedStepIds,
              lostRunIds: fenced.lostRunIds,
              reason,
            },
          },
        ],
      };
    },
  });
}
