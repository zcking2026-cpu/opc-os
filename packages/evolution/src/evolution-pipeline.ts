import { createHash, randomUUID } from 'node:crypto';
import {
  CAPABILITY_KINDS,
  CHANGE_DECISIONS,
  CHANGE_PROPOSAL_STATUSES,
  analyzePatchEvolutionImpact,
  assertChangeProposalTransition,
  type CapabilityKind,
  type ChangeDecision,
  type ChangeProposalStatus,
  type EvaluationVerdict,
} from '@opc/domain';
import {
  HOLDOUT_NEWS_BATCH_V1,
  assertSafeCodingEnv,
  createNewsDeduperCodingTaskInput,
  createPromotedSandboxedMcpTool,
  type HoldoutNewsItem,
  type LocalArtifactStore,
  type ManagedMcpGateway,
  type SandboxedBuildResult,
  type SandboxedCodingRuntimeAdapter,
  type SandboxedCodingTaskRequest,
  type SandboxRunnerPort,
} from '@opc/gateway';
import {
  CommandBus,
  assertNonEmptyText,
  assertPositiveSafeInt,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  capabilityId,
  changeDecisionId,
  changeProposalId,
  companyId,
  evaluationId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  type CapabilityId,
  type ChangeDecisionId,
  type ChangeProposalId,
  type CompanyId,
  type EvaluationId,
  type MicroUsd,
  type OrgId,
  type PrincipalId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import {
  lockCapabilityVersionForDecisionInTx,
  publishCapabilityInTx,
  quarantineOrRevokeCapabilityInTx,
  recordCapabilityEvaluationInTx,
  registerCapabilityVersionInTx,
  transitionCapabilityVersionInTx,
  type CapabilityEvaluationView,
  type CapabilityProfileMetricView,
  type CapabilityVersionView,
  type LockedCapabilityTarget,
  type PublishCapabilityResult,
  type QuarantineOrRevokeCapabilityResult,
  type RegisterCapabilityVersionResult,
} from './capability-registry.js';

const SAFE_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FORBIDDEN_SLUGS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const BUILTIN_MCP_TOOL_NAMES: ReadonlySet<string> = new Set([
  'text.dedupe_lines',
  'text.analyze_sources',
  'sandbox.run_script',
]);
const CAPABILITY_KIND_SET: ReadonlySet<string> = new Set(CAPABILITY_KINDS);
const CHANGE_PROPOSAL_STATUS_SET: ReadonlySet<string> = new Set(CHANGE_PROPOSAL_STATUSES);
const CHANGE_DECISION_SET: ReadonlySet<string> = new Set(CHANGE_DECISIONS);

export interface ChangeProposalView {
  readonly proposalId: ChangeProposalId;
  readonly companyId: CompanyId;
  readonly proposerPrincipalId: PrincipalId;
  readonly implementerPrincipalId: PrincipalId | null;
  readonly evaluatorPrincipalId: PrincipalId | null;
  readonly title: string;
  readonly targetCapabilitySlug: string;
  readonly status: ChangeProposalStatus;
  readonly baselineHash: string;
  readonly candidateHash: string | null;
  readonly touchedPaths: readonly string[];
  readonly diffDigest: string | null;
  readonly rdClientRequestKey: string | null;
  readonly rdArtifactRef: string | null;
  readonly rdCostMicroUsd: string;
  readonly evalCostMicroUsd: string;
  readonly trafficCapBps: number;
  readonly costCapMicroUsd: string;
  readonly targetCapabilityVersionId: string | null;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ChangeDecisionView {
  readonly decisionId: ChangeDecisionId;
  readonly companyId: CompanyId;
  readonly proposalId: ChangeProposalId;
  readonly decision: ChangeDecision;
  readonly deciderPrincipalId: PrincipalId;
  readonly baselineHashAtDecision: string;
  readonly evaluationId: EvaluationId | null;
  readonly reason: string;
  readonly createdAtIso: string;
}

export interface DetectRepetitionFrictionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly orgId?: OrgId;
  readonly scopeRef?: string;
  readonly purpose?: string;
  readonly minOccurrences?: number;
  readonly minAvgCostMicroUsd?: MicroUsd;
  readonly limit?: number;
}

export interface FrictionCandidate {
  readonly patternKey: string;
  readonly purpose: string;
  readonly scopeRef: string;
  readonly occurrences: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly totalCostMicroUsd: string;
  readonly avgCostMicroUsd: string;
  readonly avgDurationMs: number;
  readonly shouldAutomate: boolean;
  readonly recommendedKind: 'Tool' | 'Skill';
  readonly recommendedSlug: string;
  readonly sampleExperienceIds: readonly string[];
}

export interface DetectRepetitionFrictionResult {
  readonly shouldAutomate: boolean;
  readonly scannedCount: number;
  readonly minOccurrences: number;
  readonly minAvgCostMicroUsd: string;
  readonly candidates: readonly FrictionCandidate[];
}

export interface ListChangeProposalsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: ChangeProposalStatus;
  readonly limit?: number;
}

export interface GetChangeProposalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly proposalId: ChangeProposalId;
}

export interface GetChangeProposalResult {
  readonly proposal: ChangeProposalView;
  readonly decisions: readonly ChangeDecisionView[];
}

export interface ProposeChangeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly title: string;
  readonly targetCapabilitySlug: string;
  readonly baselineHash?: string;
  readonly touchedPaths: readonly string[];
  readonly diffText?: string;
  readonly lineageTargetRefs?: readonly string[];
  readonly agentSelfReportedDomains?: readonly string[];
  readonly trafficCapBps?: number;
  readonly costCapMicroUsd: MicroUsd;
}

export interface RunSandboxedRdTaskDeps {
  readonly codingRuntime: SandboxedCodingRuntimeAdapter;
  readonly artifactStore: LocalArtifactStore;
}

export interface RunSandboxedRdTaskInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: ChangeProposalId;
  readonly rdClientRequestKey: string;
  readonly capabilityKind?: CapabilityKind;
  readonly workspacePath?: string;
  readonly prompt?: string;
  readonly command?: readonly string[];
  readonly inputFiles?: Readonly<Record<string, string | Uint8Array>>;
  readonly outputFilePaths?: readonly string[];
  readonly entryScriptPath?: string;
  readonly toolName?: string;
  readonly agentSelfReportedDomains?: readonly string[];
  readonly rdCostMicroUsd?: MicroUsd;
  readonly worstCaseCostMicroUsd?: MicroUsd;
  readonly timeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

export interface RunSandboxedRdTaskResult {
  readonly status: 'completed' | 'failed' | 'unknown';
  readonly proposal: ChangeProposalView;
  readonly capability: RegisterCapabilityVersionResult | null;
  readonly buildResult: SandboxedBuildResult | null;
  readonly replayed: boolean;
  readonly reason: string;
}

export interface VerifyChangeCandidateDeps {
  readonly sandboxRunner: SandboxRunnerPort;
  readonly artifactStore: LocalArtifactStore;
}

export interface VerifyChangeCandidateInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: ChangeProposalId;
  readonly datasetId?: string;
  readonly holdoutItems?: readonly HoldoutNewsItem[];
  readonly expectedContentSha256?: string;
  readonly rubricHash?: string;
  readonly evalCostMicroUsd?: MicroUsd;
  readonly timeoutMs?: number;
}

export interface VerifyChangeCandidateResult {
  readonly proposal: ChangeProposalView;
  readonly verdict: EvaluationVerdict;
  readonly actualSha256: string | null;
  readonly expectedContentSha256: string;
  readonly evaluation: CapabilityEvaluationView;
  readonly profileMetric: CapabilityProfileMetricView | null;
  readonly capabilityVersion: CapabilityVersionView;
}

export interface DecideChangeProposalDeps {
  readonly pool?: Pool | undefined;
  readonly mcpGateway?: ManagedMcpGateway;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly artifactStore?: LocalArtifactStore;
}

export interface DecideChangeProposalInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: ChangeProposalId;
  readonly decision: ChangeDecision;
  readonly currentBaselineHash?: string;
  readonly evaluationId?: EvaluationId;
  readonly diffText?: string;
  readonly toolName?: string;
  readonly revokeAction?: 'QUARANTINE' | 'REVOKE';
  readonly reason: string;
}

export interface DecideChangeProposalResult {
  readonly proposal: ChangeProposalView;
  readonly decision: ChangeDecisionView;
  readonly capabilityPublishResult: PublishCapabilityResult | null;
  readonly capabilityRevokeResult: QuarantineOrRevokeCapabilityResult | null;
  readonly registeredToolName: string | null;
  readonly unregisteredToolName: string | null;
}

interface RawChangeProposalRow {
  readonly company_id: string;
  readonly id: string;
  readonly proposer_principal_id: string;
  readonly implementer_principal_id: string | null;
  readonly evaluator_principal_id: string | null;
  readonly title: string;
  readonly target_capability_slug: string;
  readonly status: ChangeProposalStatus;
  readonly baseline_hash: string;
  readonly candidate_hash: string | null;
  readonly touched_paths_json: unknown;
  readonly diff_digest: string | null;
  readonly rd_client_request_key: string | null;
  readonly rd_artifact_ref: string | null;
  readonly rd_cost_micro_usd: string | number;
  readonly eval_cost_micro_usd: string | number;
  readonly traffic_cap_bps: string | number;
  readonly cost_cap_micro_usd: string | number;
  readonly target_capability_version_id: string | null;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawChangeDecisionRow {
  readonly company_id: string;
  readonly id: string;
  readonly proposal_id: string;
  readonly decision: ChangeDecision;
  readonly decider_principal_id: string;
  readonly baseline_hash_at_decision: string;
  readonly evaluation_id: string | null;
  readonly reason: string;
  readonly created_at: Date | string;
}

interface RawExperienceRow {
  readonly id: string;
  readonly scope_ref: string;
  readonly purpose: string;
  readonly outcome_kind: 'SUCCESS' | 'FAILURE';
  readonly sanitized_payload_json: unknown;
  readonly cost_micro_usd: string | number;
  readonly duration_ms: string | number;
}

interface RawCapVersionInternalRow {
  readonly id: string;
  readonly capability_id: string;
  readonly kind: CapabilityKind;
  readonly status: string;
  readonly producer_principal_id: string;
  readonly content_hash: string;
  readonly artifact_ref: string | null;
  readonly spec_json: unknown;
  readonly last_evaluation_id: string | null;
  readonly slug: string;
  readonly description: string;
}

interface RawEvaluationInternalRow {
  readonly id: string;
  readonly capability_version_id: string;
  readonly reviewer_principal_id: string;
  readonly verdict: EvaluationVerdict;
}

const CHANGE_PROPOSAL_COLUMNS = `
  company_id, id, proposer_principal_id, implementer_principal_id, evaluator_principal_id,
  title, target_capability_slug, status, baseline_hash, candidate_hash, touched_paths_json,
  diff_digest, rd_client_request_key, rd_artifact_ref, rd_cost_micro_usd, eval_cost_micro_usd,
  traffic_cap_bps, cost_cap_micro_usd, target_capability_version_id, version, created_at, updated_at
`;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

/**
 * Deterministic canonical baseline hash for a capability slug whose `opc.capability_head`
 * does not yet have an active version (`active_version_id IS NULL`).
 */
export function computeEmptyCapabilityBaselineHash(targetCapabilitySlug: string): string {
  return sha256Hex(`capability_head:empty:${targetCapabilitySlug}`);
}

interface AuthoritativeCapabilityBaseline {
  readonly hasActiveVersion: boolean;
  readonly baselineHash: string;
  readonly activeVersionId: string | null;
}

async function resolveAuthoritativeCapabilityBaselineInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetCapabilitySlug: string,
  lockedHead?: LockedCapabilityTarget['head'] | null,
): Promise<AuthoritativeCapabilityBaseline> {
  if (lockedHead !== undefined && lockedHead !== null) {
    if (lockedHead.activeVersionId === null) {
      return {
        hasActiveVersion: false,
        baselineHash: computeEmptyCapabilityBaselineHash(targetCapabilitySlug),
        activeVersionId: null,
      };
    }
    const verRes = await client.query<{ readonly content_hash: string }>(
      `SELECT content_hash
       FROM opc.capability_version
       WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, lockedHead.activeVersionId],
    );
    const activeVer = verRes.rows[0];
    if (activeVer === undefined) {
      throw new OpcError(
        'CONFLICT_CAS',
        'Active capability_head version referenced in PostgreSQL could not be resolved',
        { targetCapabilitySlug, activeVersionId: lockedHead.activeVersionId },
      );
    }
    return {
      hasActiveVersion: true,
      baselineHash: activeVer.content_hash,
      activeVersionId: lockedHead.activeVersionId,
    };
  }

  const headRes = await client.query<{
    readonly active_version_id: string | null;
    readonly active_content_hash: string | null;
  }>(
    `SELECT ch.active_version_id, av.content_hash AS active_content_hash
     FROM opc.capability_identity ci
     JOIN opc.capability_head ch
       ON ch.company_id = ci.company_id
      AND ch.capability_id = ci.id
     LEFT JOIN opc.capability_version av
       ON av.company_id = ch.company_id
      AND av.id = ch.active_version_id
     WHERE ci.company_id = $1 AND ci.slug = $2
     FOR SHARE OF ch`,
    [targetCompanyId, targetCapabilitySlug],
  );
  const headRow = headRes.rows[0];
  if (
    headRow !== undefined &&
    headRow.active_version_id !== null &&
    headRow.active_content_hash !== null
  ) {
    return {
      hasActiveVersion: true,
      baselineHash: headRow.active_content_hash,
      activeVersionId: headRow.active_version_id,
    };
  }
  return {
    hasActiveVersion: false,
    baselineHash: computeEmptyCapabilityBaselineHash(targetCapabilitySlug),
    activeVersionId: null,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  return isPlainRecord(value) ? value : {};
}

function parseJsonStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function assertValidSlug(raw: string): string {
  const trimmed = assertNonEmptyText(raw, 'targetCapabilitySlug');
  if (!SAFE_SLUG_PATTERN.test(trimmed) || FORBIDDEN_SLUGS.has(trimmed.toLowerCase())) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'targetCapabilitySlug must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$',
      { targetCapabilitySlug: raw },
    );
  }
  return trimmed;
}

function assertOptionalValidToolName(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (typeof raw !== 'string' || raw.length === 0 || raw !== raw.trim()) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'toolName must be non-empty without leading or trailing whitespace',
      { toolName: raw },
    );
  }
  if (!SAFE_SLUG_PATTERN.test(raw) || FORBIDDEN_SLUGS.has(raw.toLowerCase())) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'toolName must match ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$',
      { toolName: raw },
    );
  }
  return raw;
}

function isPgUniqueViolationOnConstraint(error: unknown, constraintName: string): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const pgErr = error as { readonly code?: unknown; readonly constraint?: unknown };
  return (
    pgErr.code === '23505' &&
    (pgErr.constraint === undefined || pgErr.constraint === constraintName)
  );
}

function buildExecutionExperienceAclSql(
  alias: string,
  companyParam = '$1',
  actorIdParam = '$5',
  actorOrgIdParam = '$6',
  nowParam = '$7',
): string {
  return `(
    ${alias}.created_by_principal_id = ${actorIdParam}
    OR ${alias}.scope_ref = 'company:shared'
    OR (
      ${actorOrgIdParam}::uuid IS NOT NULL
      AND ${alias}.org_id IS NOT NULL
      AND ${alias}.org_id = ${actorOrgIdParam}::uuid
      AND ${alias}.scope_ref LIKE 'org:%'
    )
    OR EXISTS (
      SELECT 1
      FROM opc.grant_record gr
      WHERE gr.company_id = ${companyParam}
        AND gr.principal_id = ${actorIdParam}
        AND gr.revoked_at IS NULL
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowParam}::timestamptz)
        AND gr.permission IN ('memory.read_all', 'audit.read_all')
    )
    OR EXISTS (
      SELECT 1
      FROM opc.grant_record gr
      WHERE gr.company_id = ${companyParam}
        AND gr.principal_id = ${actorIdParam}
        AND gr.revoked_at IS NULL
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowParam}::timestamptz)
        AND gr.permission = 'memory.read'
        AND (gr.scope_ref IS NULL OR gr.scope_ref = ${alias}.scope_ref)
        AND (gr.purpose IS NULL OR gr.purpose = ${alias}.purpose)
    )
  )`;
}

function assertSha256Hex(raw: string, field: string): string {
  if (typeof raw !== 'string' || !SHA256_HEX_PATTERN.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character lowercase hex SHA-256`, {
      field,
    });
  }
  return raw;
}

function assertMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return nonNegativeMicroUsd(value);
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

function parseTrafficCapBps(value: number | undefined): number {
  const resolved = value ?? 1_000;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > 10_000) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'trafficCapBps must be an integer between 0 and 10000',
      { trafficCapBps: resolved },
    );
  }
  return resolved;
}

function deriveRecommendedSlug(patternKey: string): string {
  const cleaned = patternKey
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 100);
  return `auto.${cleaned.length > 0 ? cleaned : 'tool'}`;
}

function buildSafeQaRunId(proposalId: string): string {
  return `qa_${proposalId.replace(/-/g, '').slice(0, 16)}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

async function resolveChangeProposalVerifyAuthContext(
  tx: LockedCommandTx,
  targetProposalId: ChangeProposalId,
  setDeniedAudit?: (entry: DeniedAuditEntry) => void,
): Promise<PartialAuthContextOverrides> {
  const propRes = await tx.client.query<{
    readonly company_id: string;
    readonly proposer_principal_id: string;
    readonly implementer_principal_id: string | null;
  }>(
    `SELECT company_id, proposer_principal_id, implementer_principal_id
     FROM opc.change_proposal
     WHERE id = $1`,
    [targetProposalId],
  );
  const propRow = propRes.rows[0];
  if (propRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Change proposal not found or access denied');
  }
  if (propRow.company_id !== tx.companyId) {
    return {
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: [companyId(propRow.company_id)],
      },
    };
  }
  const producerId = principalId(
    propRow.implementer_principal_id ?? propRow.proposer_principal_id,
  );
  if (setDeniedAudit !== undefined && tx.actor.principalId === producerId) {
    setDeniedAudit({
      companyId: tx.companyId,
      principalId: tx.actor.principalId,
      operation: 'VerifyStep',
      targetType: 'change_proposal',
      targetId: targetProposalId,
      reason: 'Separation of duties violation: evaluator cannot be proposal implementer or proposer',
      metadata: {
        action: 'verify_change_candidate',
        proposerPrincipalId: propRow.proposer_principal_id,
        implementerPrincipalId: propRow.implementer_principal_id,
      },
    });
  }
  return {
    resource: {
      companyId: tx.companyId,
      producerPrincipalId: producerId,
    },
  };
}

function mapChangeProposalRow(row: RawChangeProposalRow): ChangeProposalView {
  return {
    proposalId: changeProposalId(row.id),
    companyId: companyId(row.company_id),
    proposerPrincipalId: principalId(row.proposer_principal_id),
    implementerPrincipalId:
      row.implementer_principal_id !== null ? principalId(row.implementer_principal_id) : null,
    evaluatorPrincipalId:
      row.evaluator_principal_id !== null ? principalId(row.evaluator_principal_id) : null,
    title: row.title,
    targetCapabilitySlug: row.target_capability_slug,
    status: row.status,
    baselineHash: row.baseline_hash,
    candidateHash: row.candidate_hash,
    touchedPaths: parseJsonStringArray(row.touched_paths_json),
    diffDigest: row.diff_digest,
    rdClientRequestKey: row.rd_client_request_key,
    rdArtifactRef: row.rd_artifact_ref,
    rdCostMicroUsd: parseBigIntColumn(
      row.rd_cost_micro_usd,
      'change_proposal.rd_cost_micro_usd',
    ).toString(),
    evalCostMicroUsd: parseBigIntColumn(
      row.eval_cost_micro_usd,
      'change_proposal.eval_cost_micro_usd',
    ).toString(),
    trafficCapBps: parseSafeIntColumn(row.traffic_cap_bps, 'change_proposal.traffic_cap_bps'),
    costCapMicroUsd: parseBigIntColumn(
      row.cost_cap_micro_usd,
      'change_proposal.cost_cap_micro_usd',
    ).toString(),
    targetCapabilityVersionId: row.target_capability_version_id,
    version: parseSafeIntColumn(row.version, 'change_proposal.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'change_proposal.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'change_proposal.updated_at').iso,
  };
}

function mapChangeDecisionRow(row: RawChangeDecisionRow): ChangeDecisionView {
  return {
    decisionId: changeDecisionId(row.id),
    companyId: companyId(row.company_id),
    proposalId: changeProposalId(row.proposal_id),
    decision: row.decision,
    deciderPrincipalId: principalId(row.decider_principal_id),
    baselineHashAtDecision: row.baseline_hash_at_decision,
    evaluationId: row.evaluation_id !== null ? evaluationId(row.evaluation_id) : null,
    reason: row.reason,
    createdAtIso: parseTimestampColumn(row.created_at, 'change_decision.created_at').iso,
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

type TenantRefTable =
  | 'opc.organization'
  | 'opc.change_proposal'
  | 'opc.evaluation_record'
  | 'opc.capability_identity'
  | 'opc.capability_version';

async function collectNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  refs: readonly { readonly table: TenantRefTable; readonly id: string | null | undefined }[],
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

async function loadChangeProposalInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  proposalId: ChangeProposalId,
  forUpdate: boolean,
): Promise<RawChangeProposalRow | null> {
  const lockSql = forUpdate ? 'FOR UPDATE' : '';
  const res = await client.query<RawChangeProposalRow>(
    `SELECT ${CHANGE_PROPOSAL_COLUMNS}
     FROM opc.change_proposal
     WHERE company_id = $1 AND id = $2
     ${lockSql}`,
    [targetCompanyId, proposalId],
  );
  return res.rows[0] ?? null;
}

async function loadCapabilityVersionWithIdentityInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  versionId: string,
): Promise<RawCapVersionInternalRow | null> {
  const res = await client.query<RawCapVersionInternalRow>(
    `SELECT cv.id, cv.capability_id, cv.kind, cv.status, cv.producer_principal_id,
            cv.content_hash, cv.artifact_ref, cv.spec_json, cv.last_evaluation_id,
            ci.slug, ci.description
     FROM opc.capability_version cv
     JOIN opc.capability_identity ci
       ON ci.company_id = cv.company_id
      AND ci.id = cv.capability_id
     WHERE cv.company_id = $1 AND cv.id = $2`,
    [targetCompanyId, versionId],
  );
  return res.rows[0] ?? null;
}

async function rejectProposalAfterFailure(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly idempotencyKey: string;
    readonly proposalId: ChangeProposalId;
    readonly summary: string;
    readonly eventType: string;
    readonly eventPayload?: Record<string, unknown>;
  },
): Promise<ChangeProposalView> {
  const res = await bus.execute<ChangeProposalView>({
    command: 'RouteOrgRequest',
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: params.idempotencyKey,
    payload: {
      action: 'reject_change_proposal_rd',
      proposalId: params.proposalId,
      summary: params.summary,
      eventType: params.eventType,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.change_proposal', id: params.proposalId },
      ]),
    handler: async (tx) => {
      const row = await loadChangeProposalInTx(tx.client, tx.companyId, params.proposalId, true);
      if (row === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Change proposal not found or access denied');
      }
      if (row.status !== 'REJECTED') {
        assertChangeProposalTransition(row.status, 'REJECTED');
      }
      const updatedRes = await tx.client.query<RawChangeProposalRow>(
        `UPDATE opc.change_proposal
         SET status = 'REJECTED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2
         RETURNING ${CHANGE_PROPOSAL_COLUMNS}`,
        [tx.companyId, params.proposalId],
      );
      const view = mapChangeProposalRow(updatedRes.rows[0]!);
      return {
        result: view,
        targetType: 'change_proposal',
        targetId: params.proposalId,
        auditSummary: params.summary,
        events: [
          {
            eventType: params.eventType,
            aggregateType: 'change_proposal',
            aggregateId: params.proposalId,
            correlationKey: params.proposalId,
            payload: {
              proposalId: params.proposalId,
              ...(params.eventPayload ?? {}),
            },
          },
        ],
      };
    },
  });
  return res.result;
}

/**
 * Scans `opc.execution_experience` for repeated execution patterns exceeding `minOccurrences`
 * and `minAvgCostMicroUsd` (`QueryAuthorizedView`), recommending deterministic automation.
 */
export async function detectRepetitionFriction(
  bus: CommandBus,
  input: DetectRepetitionFrictionInput,
): Promise<CommandExecutionResult<DetectRepetitionFrictionResult>> {
  const filterOrgId =
    input.orgId !== undefined ? orgId(input.orgId) : null;
  const filterScopeRef =
    input.scopeRef !== undefined ? assertNonEmptyText(input.scopeRef, 'scopeRef') : null;
  const filterPurpose =
    input.purpose !== undefined ? assertNonEmptyText(input.purpose, 'purpose') : null;
  const minOccurrences =
    input.minOccurrences !== undefined
      ? assertPositiveSafeInt(input.minOccurrences, 'minOccurrences')
      : 3;
  const minAvgCostMicroUsd =
    input.minAvgCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.minAvgCostMicroUsd, 'minAvgCostMicroUsd')
      : microUsd(0n);
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<DetectRepetitionFrictionResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'DetectRepetitionFriction',
      orgId: filterOrgId,
      scopeRef: filterScopeRef,
      purpose: filterPurpose,
      minOccurrences,
      minAvgCostMicroUsd: minAvgCostMicroUsd.toString(),
      limit,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.organization', id: filterOrgId },
      ]),
    handler: async (tx) => {
      const res = await tx.client.query<RawExperienceRow>(
        `SELECT ee.id, ee.scope_ref, ee.purpose, ee.outcome_kind,
                ee.sanitized_payload_json, ee.cost_micro_usd, ee.duration_ms
         FROM opc.execution_experience ee
         WHERE ee.company_id = $1
           AND ($2::uuid IS NULL OR ee.org_id = $2)
           AND ($3::text IS NULL OR ee.scope_ref = $3)
           AND ($4::text IS NULL OR ee.purpose = $4)
           AND ${buildExecutionExperienceAclSql('ee', '$1', '$5', '$6', '$7')}
         ORDER BY ee.created_at DESC, ee.id ASC`,
        [
          tx.companyId,
          filterOrgId,
          filterScopeRef,
          filterPurpose,
          tx.actor.principalId,
          tx.actor.orgId,
          tx.nowIso,
        ],
      );

      interface MutableGroup {
        readonly patternKey: string;
        readonly purpose: string;
        readonly scopeRef: string;
        occurrences: number;
        successCount: number;
        failureCount: number;
        totalCostMicroUsd: bigint;
        totalDurationMs: number;
        recommendedKind: 'Tool' | 'Skill';
        readonly sampleExperienceIds: string[];
      }

      const groups = new Map<string, MutableGroup>();
      for (const row of res.rows) {
        const payload = parseJsonRecord(row.sanitized_payload_json);
        const explicitKey =
          typeof payload['patternKey'] === 'string' && payload['patternKey'].trim().length > 0
            ? payload['patternKey'].trim()
            : null;
        const patternKey = explicitKey ?? `${row.purpose}:${row.scope_ref}`;
        const rowCost = parseBigIntColumn(row.cost_micro_usd, 'execution_experience.cost_micro_usd');
        const rowDuration = parseSafeIntColumn(row.duration_ms, 'execution_experience.duration_ms');
        const preferredKind = payload['recommendedKind'] === 'Skill' ? 'Skill' : 'Tool';

        let group = groups.get(patternKey);
        if (group === undefined) {
          group = {
            patternKey,
            purpose: row.purpose,
            scopeRef: row.scope_ref,
            occurrences: 0,
            successCount: 0,
            failureCount: 0,
            totalCostMicroUsd: 0n,
            totalDurationMs: 0,
            recommendedKind: preferredKind,
            sampleExperienceIds: [],
          };
          groups.set(patternKey, group);
        }

        group.occurrences += 1;
        if (row.outcome_kind === 'SUCCESS') {
          group.successCount += 1;
        } else {
          group.failureCount += 1;
        }
        group.totalCostMicroUsd += rowCost;
        group.totalDurationMs += rowDuration;
        if (group.sampleExperienceIds.length < 10) {
          group.sampleExperienceIds.push(row.id);
        }
      }

      const candidates: FrictionCandidate[] = [];
      for (const group of groups.values()) {
        if (group.occurrences < minOccurrences) {
          continue;
        }
        if (group.totalCostMicroUsd < minAvgCostMicroUsd * BigInt(group.occurrences)) {
          continue;
        }
        const avgCostMicroUsd = group.totalCostMicroUsd / BigInt(group.occurrences);
        candidates.push({
          patternKey: group.patternKey,
          purpose: group.purpose,
          scopeRef: group.scopeRef,
          occurrences: group.occurrences,
          successCount: group.successCount,
          failureCount: group.failureCount,
          totalCostMicroUsd: group.totalCostMicroUsd.toString(),
          avgCostMicroUsd: avgCostMicroUsd.toString(),
          avgDurationMs: Math.round(group.totalDurationMs / group.occurrences),
          shouldAutomate: true,
          recommendedKind: group.recommendedKind,
          recommendedSlug: deriveRecommendedSlug(group.patternKey),
          sampleExperienceIds: group.sampleExperienceIds,
        });
      }

      candidates.sort((a, b) => {
        const costA = BigInt(a.totalCostMicroUsd);
        const costB = BigInt(b.totalCostMicroUsd);
        if (costB > costA) {
          return 1;
        }
        if (costB < costA) {
          return -1;
        }
        if (b.occurrences !== a.occurrences) {
          return b.occurrences - a.occurrences;
        }
        return a.patternKey < b.patternKey ? -1 : a.patternKey > b.patternKey ? 1 : 0;
      });

      const limited = candidates.slice(0, limit);
      return {
        result: {
          shouldAutomate: limited.length > 0,
          scannedCount: res.rows.length,
          minOccurrences,
          minAvgCostMicroUsd: minAvgCostMicroUsd.toString(),
          candidates: limited,
        },
        targetType: 'execution_experience',
        targetId: tx.companyId,
        auditSummary: `Scanned ${res.rows.length} execution experiences; found ${limited.length} friction candidate(s)`,
      };
    },
  });
}

/**
 * Lists tenant evolution `change_proposal` rows (`QueryAuthorizedView`).
 */
export async function listChangeProposals(
  bus: CommandBus,
  input: ListChangeProposalsInput,
): Promise<CommandExecutionResult<readonly ChangeProposalView[]>> {
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<ChangeProposalStatus>(input.status, CHANGE_PROPOSAL_STATUS_SET, 'status')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly ChangeProposalView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListChangeProposals',
      status: statusFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawChangeProposalRow>(
        `SELECT ${CHANGE_PROPOSAL_COLUMNS}
         FROM opc.change_proposal
         WHERE company_id = $1
           AND ($2::text IS NULL OR status = $2)
         ORDER BY created_at DESC, id ASC
         LIMIT $3`,
        [tx.companyId, statusFilter, limit],
      );
      const views = res.rows.map(mapChangeProposalRow);
      return {
        result: views,
        targetType: 'change_proposal',
        targetId: tx.companyId,
        auditSummary: `Listed ${views.length} change proposal(s)`,
      };
    },
  });
}

/**
 * Retrieves a single `change_proposal` and its immutable `change_decision` history (`QueryAuthorizedView`).
 */
export async function getChangeProposal(
  bus: CommandBus,
  input: GetChangeProposalInput,
): Promise<CommandExecutionResult<GetChangeProposalResult>> {
  const targetProposalId = changeProposalId(input.proposalId);

  return await bus.execute<GetChangeProposalResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetChangeProposal',
      proposalId: targetProposalId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.change_proposal', id: targetProposalId },
      ]),
    handler: async (tx) => {
      const proposalRow = await loadChangeProposalInTx(
        tx.client,
        tx.companyId,
        targetProposalId,
        false,
      );
      if (proposalRow === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Change proposal not found or access denied');
      }

      const decisionsRes = await tx.client.query<RawChangeDecisionRow>(
        `SELECT company_id, id, proposal_id, decision, decider_principal_id,
                baseline_hash_at_decision, evaluation_id, reason, created_at
         FROM opc.change_decision
         WHERE company_id = $1 AND proposal_id = $2
         ORDER BY created_at ASC, id ASC`,
        [tx.companyId, targetProposalId],
      );

      return {
        result: {
          proposal: mapChangeProposalRow(proposalRow),
          decisions: decisionsRes.rows.map(mapChangeDecisionRow),
        },
        targetType: 'change_proposal',
        targetId: targetProposalId,
        auditSummary: `Inspected change proposal ${targetProposalId}`,
      };
    },
  });
}

/**
 * Proposes an evolution change (`RouteOrgRequest`), running the Trusted Change-Impact Firewall
 * on actual `touchedPaths`, `diffText`, and `lineageTargetRefs` fail-closed with durable `DENY` audit.
 */
export async function proposeChange(
  bus: CommandBus,
  input: ProposeChangeInput,
): Promise<CommandExecutionResult<ChangeProposalView>> {
  const title = assertNonEmptyText(input.title, 'title');
  const targetCapabilitySlug = assertValidSlug(input.targetCapabilitySlug);
  const requestedBaselineHash =
    input.baselineHash !== undefined
      ? assertSha256Hex(input.baselineHash, 'baselineHash')
      : undefined;
  const trafficCapBps = parseTrafficCapBps(input.trafficCapBps);
  const costCapMicroUsd = assertMicroUsdBigInt(input.costCapMicroUsd, 'costCapMicroUsd');

  if (!Array.isArray(input.touchedPaths)) {
    throw new OpcError('VALIDATION_ERROR', 'touchedPaths must be an array of strings');
  }
  if (input.diffText !== undefined && typeof input.diffText !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'diffText must be a string when provided');
  }
  if (input.lineageTargetRefs !== undefined && !Array.isArray(input.lineageTargetRefs)) {
    throw new OpcError('VALIDATION_ERROR', 'lineageTargetRefs must be an array of strings');
  }

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ChangeProposalView>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'propose_change',
          title,
          targetCapabilitySlug,
          baselineHash: requestedBaselineHash ?? null,
          touchedPaths: [...input.touchedPaths],
          diffText: input.diffText ?? null,
          lineageTargetRefs: input.lineageTargetRefs ? [...input.lineageTargetRefs] : null,
          agentSelfReportedDomains: input.agentSelfReportedDomains
            ? [...input.agentSelfReportedDomains]
            : null,
          trafficCapBps,
          costCapMicroUsd: costCapMicroUsd.toString(),
        },
        handler: async (tx) => {
          // Run Trusted Change-Impact Firewall FIRST so forbidden path/domain attacks ALWAYS yield 403 FORBIDDEN + DENY audit.
          const liveBaseline = await resolveAuthoritativeCapabilityBaselineInTx(
            tx.client,
            tx.companyId,
            targetCapabilitySlug,
          );
          const authoritativeBaselineHash = liveBaseline.baselineHash;

          const impact = analyzePatchEvolutionImpact({
            touchedPaths: input.touchedPaths,
            ...(input.diffText !== undefined ? { diffText: input.diffText } : {}),
            ...(input.lineageTargetRefs !== undefined
              ? { lineageTargetRefs: input.lineageTargetRefs }
              : {}),
            ...(input.agentSelfReportedDomains !== undefined
              ? { agentSelfReportedDomains: input.agentSelfReportedDomains }
              : {}),
            baselineHash: requestedBaselineHash ?? authoritativeBaselineHash,
            authorPrincipalId: tx.actor.principalId,
          });

          if (!impact.allowed) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'change_proposal',
              targetId: null,
              reason: impact.reason,
              metadata: {
                action: 'propose_change',
                targetCapabilitySlug,
                violatedPaths: impact.violatedPaths ? [...impact.violatedPaths] : [],
                violatedDomains: impact.violatedDomains ? [...impact.violatedDomains] : [],
                agentSelfReportedDomains: input.agentSelfReportedDomains
                  ? [...input.agentSelfReportedDomains]
                  : [],
              },
            });
            throw new OpcError(impact.code, impact.reason, {
              targetCapabilitySlug,
              violatedPaths: impact.violatedPaths,
              violatedDomains: impact.violatedDomains,
            });
          }

          // Enforce authoritative live capability_head baseline match from PostgreSQL (B2 F-005).
          if (
            requestedBaselineHash !== undefined &&
            requestedBaselineHash !== authoritativeBaselineHash
          ) {
            const driftReason = `Proposal baselineHash (${requestedBaselineHash}) does not match authoritative live capability head baseline (${authoritativeBaselineHash})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'change_proposal',
              targetId: null,
              reason: driftReason,
              metadata: {
                action: 'propose_change',
                targetCapabilitySlug,
                requestedBaselineHash,
                liveBaselineHash: authoritativeBaselineHash,
                activeVersionId: liveBaseline.activeVersionId,
              },
            });
            throw new OpcError('CONFLICT_CAS', driftReason, {
              targetCapabilitySlug,
              requestedBaselineHash,
              liveBaselineHash: authoritativeBaselineHash,
            });
          }

          const diffDigest =
            input.diffText !== undefined && input.diffText.trim().length > 0
              ? sha256Hex(input.diffText)
              : null;
          const newProposalId = changeProposalId(randomUUID());

          const insertedRes = await tx.client.query<RawChangeProposalRow>(
            `INSERT INTO opc.change_proposal (
               company_id, id, proposer_principal_id, title, target_capability_slug,
               status, baseline_hash, touched_paths_json, diff_digest,
               traffic_cap_bps, cost_cap_micro_usd
             ) VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6, $7::jsonb, $8, $9, $10)
             RETURNING ${CHANGE_PROPOSAL_COLUMNS}`,
            [
              tx.companyId,
              newProposalId,
              tx.actor.principalId,
              title,
              targetCapabilitySlug,
              authoritativeBaselineHash,
              JSON.stringify(impact.normalizedPaths),
              diffDigest,
              trafficCapBps,
              costCapMicroUsd.toString(),
            ],
          );

          const view = mapChangeProposalRow(insertedRes.rows[0]!);
          return {
            result: view,
            targetType: 'change_proposal',
            targetId: newProposalId,
            auditSummary: `Proposed evolution change ${newProposalId} targeting ${targetCapabilitySlug}`,
            events: [
              {
                eventType: 'evolution.proposal_created',
                aggregateType: 'change_proposal',
                aggregateId: newProposalId,
                correlationKey: newProposalId,
                payload: {
                  proposalId: newProposalId,
                  targetCapabilitySlug,
                  baselineHash: authoritativeBaselineHash,
                  touchedPaths: [...impact.normalizedPaths],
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
 * Executes sandboxed R&D coding in three safe phases:
 * - Phase A (`RouteOrgRequest`): durably persists `rd_client_request_key` and transitions `DRAFT -> REVIEW` BEFORE container launch.
 * - Phase B (outside DB lock): invokes `SandboxedCodingRuntimeAdapter.runSandboxedBuild` (`networkMode: 'none'`, zero host secrets).
 * - Phase C (`RouteOrgRequest`): handles `UNKNOWN` cleanly without retrying, enforces Trusted Diff Firewall on actual outputs/diff
 *   (persisting `REJECTED` + durable `DENY` audit on violation), stores artifacts, and registers a `DRAFT` `CapabilityVersion`.
 */
export async function runSandboxedRdTask(
  bus: CommandBus,
  deps: RunSandboxedRdTaskDeps,
  input: RunSandboxedRdTaskInput,
): Promise<CommandExecutionResult<RunSandboxedRdTaskResult>> {
  const targetProposalId = changeProposalId(input.proposalId);
  const rdClientRequestKey = assertNonEmptyText(input.rdClientRequestKey, 'rdClientRequestKey');
  const capabilityKind = assertValidEnum<CapabilityKind>(
    input.capabilityKind ?? 'Tool',
    CAPABILITY_KIND_SET,
    'capabilityKind',
  );
  if (capabilityKind === 'Knowledge' || capabilityKind === 'Strategy') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Sandboxed R&D cannot target non-executable capability kind '${capabilityKind}'`,
      { capabilityKind },
    );
  }
  const validatedToolName = assertOptionalValidToolName(input.toolName);
  if (input.entryScriptPath !== undefined) {
    if (
      typeof input.entryScriptPath !== 'string' ||
      input.entryScriptPath.length === 0 ||
      input.entryScriptPath !== input.entryScriptPath.trim()
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'entryScriptPath must be non-empty without leading or trailing whitespace',
      );
    }
    if (FORBIDDEN_SLUGS.has(input.entryScriptPath.toLowerCase())) {
      throw new OpcError('FORBIDDEN', `Disallowed entryScriptPath: ${input.entryScriptPath}`);
    }
  }
  const explicitRdCostMicroUsd =
    input.rdCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.rdCostMicroUsd, 'rdCostMicroUsd')
      : undefined;
  const worstCaseCostMicroUsd =
    input.worstCaseCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.worstCaseCostMicroUsd, 'worstCaseCostMicroUsd')
      : microUsd(0n);

  // Validate coding sandbox env fail-closed before touching proposal state
  assertSafeCodingEnv(input.env);

  interface PhaseAPayload {
    readonly dispatchAction: 'dispatch' | 'already_completed' | 'already_dispatched_unknown';
    readonly proposal: ChangeProposalView;
  }

  const phaseAResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<PhaseAPayload>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:phase_a`,
        payload: {
          action: 'rd_phase_a_prepare',
          proposalId: targetProposalId,
          rdClientRequestKey,
          capabilityKind,
          toolName: validatedToolName ?? null,
          rdCostMicroUsd: explicitRdCostMicroUsd?.toString() ?? null,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.change_proposal', id: targetProposalId },
          ]),
        handler: async (tx) => {
          const row = await loadChangeProposalInTx(tx.client, tx.companyId, targetProposalId, true);
          if (row === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }

          // Check proposal status BEFORE rd_client_request_key so REJECTED/QUARANTINED always fail
          if (row.status !== 'DRAFT' && row.status !== 'REVIEW') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot start R&D task for proposal in ${row.status} status`,
              { proposalId: targetProposalId, status: row.status },
            );
          }

          if (row.rd_client_request_key === rdClientRequestKey) {
            const view = mapChangeProposalRow(row);
            if (row.rd_artifact_ref !== null) {
              return {
                result: { dispatchAction: 'already_completed', proposal: view },
                targetType: 'change_proposal',
                targetId: targetProposalId,
                auditSummary: `R&D task ${rdClientRequestKey} already completed for proposal ${targetProposalId}`,
              };
            }
            return {
              result: { dispatchAction: 'already_dispatched_unknown', proposal: view },
              targetType: 'change_proposal',
              targetId: targetProposalId,
              auditSummary: `R&D task ${rdClientRequestKey} already dispatched without confirmed receipt (no retry)`,
            };
          }

          // Reject ANY different rdClientRequestKey when one already exists (even if UNKNOWN / rd_artifact_ref IS NULL)
          if (row.rd_client_request_key !== null) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Proposal already has an in-flight or UNKNOWN R&D client_request_key; explicit reconciliation required',
              {
                proposalId: targetProposalId,
                existingRdClientRequestKey: row.rd_client_request_key,
                requestedRdClientRequestKey: rdClientRequestKey,
              },
            );
          }

          // Check cross-proposal uniqueness cleanly before attempting UPDATE
          const dupKeyRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.change_proposal
             WHERE company_id = $1
               AND rd_client_request_key = $2
               AND id <> $3
             LIMIT 1`,
            [tx.companyId, rdClientRequestKey, targetProposalId],
          );
          if (dupKeyRes.rows.length > 0) {
            throw new OpcError(
              'CONFLICT_CAS',
              `rdClientRequestKey "${rdClientRequestKey}" is already claimed by another change proposal`,
              {
                proposalId: targetProposalId,
                conflictingProposalId: dupKeyRes.rows[0]!.id,
                rdClientRequestKey,
              },
            );
          }

          if (row.status === 'DRAFT') {
            assertChangeProposalTransition('DRAFT', 'REVIEW');
          }

          if (explicitRdCostMicroUsd !== undefined) {
            const costCap = parseBigIntColumn(
              row.cost_cap_micro_usd,
              'change_proposal.cost_cap_micro_usd',
            );
            if (explicitRdCostMicroUsd > costCap) {
              const reason = `R&D cost (${explicitRdCostMicroUsd.toString()}) exceeds proposal costCapMicroUsd (${costCap.toString()})`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'RouteOrgRequest',
                targetType: 'change_proposal',
                targetId: targetProposalId,
                reason,
              });
              throw new OpcError('BUDGET_EXCEEDED', reason, {
                proposalId: targetProposalId,
                rdCostMicroUsd: explicitRdCostMicroUsd.toString(),
                costCapMicroUsd: costCap.toString(),
              });
            }
          }

          let updatedRes;
          try {
            updatedRes = await tx.client.query<RawChangeProposalRow>(
              `UPDATE opc.change_proposal
               SET status = 'REVIEW',
                   implementer_principal_id = $3,
                   rd_client_request_key = $4,
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${CHANGE_PROPOSAL_COLUMNS}`,
              [tx.companyId, targetProposalId, tx.actor.principalId, rdClientRequestKey],
            );
          } catch (error: unknown) {
            if (isPgUniqueViolationOnConstraint(error, 'uq_change_proposal_rd_request_key')) {
              throw new OpcError(
                'CONFLICT_CAS',
                `rdClientRequestKey "${rdClientRequestKey}" is already claimed by another change proposal`,
                { proposalId: targetProposalId, rdClientRequestKey },
              );
            }
            throw error;
          }

          const view = mapChangeProposalRow(updatedRes.rows[0]!);
          return {
            result: { dispatchAction: 'dispatch', proposal: view },
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: `Prepared sandboxed R&D dispatch (${rdClientRequestKey}) for proposal ${targetProposalId}`,
          };
        },
      }),
    bus,
  );

  // Handle idempotent replay or pre-existing dispatch without re-launching Docker
  if (phaseAResult.replayed || phaseAResult.result.dispatchAction !== 'dispatch') {
    const livePropRes = await getChangeProposal(bus, {
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      proposalId: targetProposalId,
    });
    const liveProposal = livePropRes.result.proposal;
    if (liveProposal.rdArtifactRef !== null) {
      return {
        commandId: phaseAResult.commandId,
        operation: phaseAResult.operation,
        companyId: phaseAResult.companyId,
        actorPrincipalId: phaseAResult.actorPrincipalId,
        replayed: true,
        requestHash: phaseAResult.requestHash,
        result: {
          status: 'completed',
          proposal: liveProposal,
          capability: null,
          buildResult: null,
          replayed: true,
          reason: 'R&D task already completed (idempotent replay).',
        },
      };
    }
    return {
      commandId: phaseAResult.commandId,
      operation: phaseAResult.operation,
      companyId: phaseAResult.companyId,
      actorPrincipalId: phaseAResult.actorPrincipalId,
      replayed: true,
      requestHash: phaseAResult.requestHash,
      result: {
        status: liveProposal.status === 'REJECTED' ? 'failed' : 'unknown',
        proposal: liveProposal,
        capability: null,
        buildResult: null,
        replayed: true,
        reason:
          'R&D task previously dispatched without a confirmed completion receipt (UNKNOWN); no automatic retry.',
      },
    };
  }

  const preparedProposal = phaseAResult.result.proposal;

  // Phase B: isolated Docker sandbox execution (outside DB lock)
  const codingTaskReq: SandboxedCodingTaskRequest =
    input.command !== undefined || input.inputFiles !== undefined || input.outputFilePaths !== undefined
      ? {
          taskId: `rd-${targetProposalId.slice(0, 8)}`,
          workspacePath: input.workspacePath ?? '/workspace',
          prompt: input.prompt ?? preparedProposal.title,
          clientRequestKey: rdClientRequestKey,
          companyId: input.companyId,
          metadata: {
            client_request_key: rdClientRequestKey,
            proposal_id: targetProposalId,
          },
          ...(input.command !== undefined ? { command: input.command } : {}),
          ...(input.inputFiles !== undefined ? { inputFiles: input.inputFiles } : {}),
          ...(input.outputFilePaths !== undefined ? { outputFilePaths: input.outputFilePaths } : {}),
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.env !== undefined ? { env: input.env } : {}),
        }
      : createNewsDeduperCodingTaskInput({
          taskId: `rd-${targetProposalId.slice(0, 8)}`,
          workspacePath: input.workspacePath ?? '/workspace',
          prompt: input.prompt ?? preparedProposal.title,
          clientRequestKey: rdClientRequestKey,
          companyId: input.companyId,
          metadata: {
            client_request_key: rdClientRequestKey,
            proposal_id: targetProposalId,
          },
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.env !== undefined ? { env: input.env } : {}),
        });

  const buildResult = await deps.codingRuntime.runSandboxedBuild(codingTaskReq);

  // Phase C.1: Lost-receipt or timeout -> UNKNOWN without retrying
  if (buildResult.result.status === 'unknown' || buildResult.result.status === 'timed_out') {
    const unknownAuditRes = await bus.execute<ChangeProposalView>({
      command: 'RouteOrgRequest',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: `${input.idempotencyKey}:rd_unknown`,
      payload: {
        action: 'rd_phase_c_unknown',
        proposalId: targetProposalId,
        rdClientRequestKey,
        summary: buildResult.result.summary,
      },
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyContext(tx.client, tx.companyId, [
          { table: 'opc.change_proposal', id: targetProposalId },
        ]),
      handler: async (tx) => {
        const row = await loadChangeProposalInTx(tx.client, tx.companyId, targetProposalId, true);
        if (row === null) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Change proposal not found or access denied');
        }
        const view = mapChangeProposalRow(row);
        return {
          result: view,
          targetType: 'change_proposal',
          targetId: targetProposalId,
          auditSummary: `R&D task ${rdClientRequestKey} returned UNKNOWN: ${buildResult.result.summary}`,
          events: [
            {
              eventType: 'evolution.rd_unknown',
              aggregateType: 'change_proposal',
              aggregateId: targetProposalId,
              correlationKey: targetProposalId,
              payload: {
                proposalId: targetProposalId,
                rdClientRequestKey,
                summary: buildResult.result.summary,
              },
            },
          ],
        };
      },
    });

    return {
      commandId: unknownAuditRes.commandId,
      operation: unknownAuditRes.operation,
      companyId: unknownAuditRes.companyId,
      actorPrincipalId: unknownAuditRes.actorPrincipalId,
      replayed: false,
      requestHash: unknownAuditRes.requestHash,
      result: {
        status: 'unknown',
        proposal: unknownAuditRes.result,
        capability: null,
        buildResult,
        replayed: false,
        reason: buildResult.result.summary,
      },
    };
  }

  // Phase C.2: Explicit non-zero failure
  if (buildResult.result.status !== 'completed') {
    const rejectedProposal = await rejectProposalAfterFailure(bus, {
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: `${input.idempotencyKey}:rd_failed`,
      proposalId: targetProposalId,
      summary: `Sandboxed R&D task failed: ${buildResult.result.summary}`,
      eventType: 'evolution.rd_failed',
      eventPayload: { rdClientRequestKey, exitCode: buildResult.result.exitCode },
    });
    return {
      commandId: phaseAResult.commandId,
      operation: 'RouteOrgRequest',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      replayed: false,
      requestHash: phaseAResult.requestHash,
      result: {
        status: 'failed',
        proposal: rejectedProposal,
        capability: null,
        buildResult,
        replayed: false,
        reason: buildResult.result.summary,
      },
    };
  }

  // Phase C.3: Trusted Diff Firewall over ACTUAL container outputs + patch.diff (ignores self-reports)
  const rejectOutputFailClosed = async (params: {
    readonly suffix: string;
    readonly summary: string;
    readonly reason: string;
    readonly eventType: string;
    readonly errorCode: OpcError['code'];
    readonly metadata?: Record<string, unknown>;
    readonly extraDetails?: Record<string, unknown>;
  }): Promise<never> => {
    await rejectProposalAfterFailure(bus, {
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: `${input.idempotencyKey}:${params.suffix}`,
      proposalId: targetProposalId,
      summary: params.summary,
      eventType: params.eventType,
      ...(params.metadata !== undefined ? { eventPayload: params.metadata } : {}),
    });
    await bus.recordDeniedAudit({
      companyId: input.companyId,
      principalId: input.actorPrincipalId,
      operation: 'RouteOrgRequest',
      targetType: 'change_proposal',
      targetId: targetProposalId,
      reason: params.reason,
      metadata: {
        action: 'run_sandboxed_rd_task',
        rdClientRequestKey,
        ...(params.metadata ?? {}),
      },
    });
    throw new OpcError(params.errorCode, params.reason, {
      proposalId: targetProposalId,
      ...(params.extraDetails ?? {}),
    });
  };

  const hasReceiptTouched =
    buildResult.receipt !== null && Object.hasOwn(buildResult.receipt, 'touchedPaths');
  let receiptTouchedPaths: readonly string[] = [];
  if (hasReceiptTouched) {
    const rawTouched = buildResult.receipt!['touchedPaths'];
    if (
      !Array.isArray(rawTouched) ||
      rawTouched.some((x) => typeof x !== 'string' || x.trim().length === 0)
    ) {
      await rejectOutputFailClosed({
        suffix: 'touched_reject',
        summary: 'Evolution Firewall rejected malformed receipt.touchedPaths',
        reason: 'Sandbox receipt.touchedPaths must be an array of non-empty strings',
        eventType: 'evolution.invalid_rd_output',
        errorCode: 'FORBIDDEN',
      });
    }
    receiptTouchedPaths = rawTouched as string[];
  }

  const actualCodeOutputPaths = Object.keys(buildResult.outputFiles).filter(
    (p) => p !== 'receipt.json' && p !== 'patch.diff',
  );
  const combinedActualPaths = [...new Set([...actualCodeOutputPaths, ...receiptTouchedPaths])];

  const impact = analyzePatchEvolutionImpact({
    touchedPaths: combinedActualPaths,
    ...(buildResult.diffText !== null ? { diffText: buildResult.diffText } : {}),
    ...(input.agentSelfReportedDomains !== undefined
      ? { agentSelfReportedDomains: input.agentSelfReportedDomains }
      : {}),
    baselineHash: preparedProposal.baselineHash,
    authorPrincipalId: preparedProposal.proposerPrincipalId,
    implementerPrincipalId: input.actorPrincipalId,
  });

  if (!impact.allowed) {
    await rejectOutputFailClosed({
      suffix: 'fw_reject',
      summary: `Evolution Firewall rejected sandbox diff/outputs: ${impact.reason}`,
      reason: impact.reason,
      eventType: 'evolution.firewall_blocked',
      errorCode: impact.code,
      metadata: {
        violatedPaths: impact.violatedPaths ? [...impact.violatedPaths] : [],
        violatedDomains: impact.violatedDomains ? [...impact.violatedDomains] : [],
        agentSelfReportedDomains: input.agentSelfReportedDomains
          ? [...input.agentSelfReportedDomains]
          : [],
      },
      extraDetails: {
        violatedPaths: impact.violatedPaths,
        violatedDomains: impact.violatedDomains,
      },
    });
  }

  // Cost cap enforcement
  const rdCostMicroUsd = nonNegativeMicroUsd(
    explicitRdCostMicroUsd ?? buildResult.result.usage.costMicroUsd ?? 0n,
  );
  const costCap = BigInt(preparedProposal.costCapMicroUsd);
  if (rdCostMicroUsd > costCap) {
    const budgetReason = `R&D cost (${rdCostMicroUsd.toString()}) exceeds costCapMicroUsd (${costCap.toString()})`;
    await rejectOutputFailClosed({
      suffix: 'budget_reject',
      summary: budgetReason,
      reason: budgetReason,
      eventType: 'evolution.budget_exceeded',
      errorCode: 'BUDGET_EXCEEDED',
      extraDetails: {
        rdCostMicroUsd: rdCostMicroUsd.toString(),
        costCapMicroUsd: costCap.toString(),
      },
    });
  }

  // Prototype-safe entryScriptPath & verified non-empty script validation (fail-closed)
  const hasReceiptEntry =
    buildResult.receipt !== null && Object.hasOwn(buildResult.receipt, 'entryScriptPath');
  const rawReceiptEntry = hasReceiptEntry ? buildResult.receipt!['entryScriptPath'] : undefined;
  if (
    hasReceiptEntry &&
    (typeof rawReceiptEntry !== 'string' ||
      rawReceiptEntry.trim().length === 0 ||
      rawReceiptEntry !== rawReceiptEntry.trim() ||
      FORBIDDEN_SLUGS.has(rawReceiptEntry.toLowerCase()))
  ) {
    await rejectOutputFailClosed({
      suffix: 'entry_path_reject',
      summary: 'Sandbox receipt returned invalid or disallowed entryScriptPath',
      reason: `Sandbox receipt.entryScriptPath is invalid or disallowed: ${String(rawReceiptEntry)}`,
      eventType: 'evolution.invalid_rd_output',
      errorCode: 'FORBIDDEN',
      extraDetails: { entryScriptPath: rawReceiptEntry },
    });
  }

  const entryScriptPath =
    input.entryScriptPath ??
    (hasReceiptEntry ? (rawReceiptEntry as string) : undefined) ??
    actualCodeOutputPaths[0] ??
    'tools/news_deduper/dedupe_news.py';

  if (
    entryScriptPath.length === 0 ||
    entryScriptPath !== entryScriptPath.trim() ||
    FORBIDDEN_SLUGS.has(entryScriptPath.toLowerCase()) ||
    !Object.hasOwn(buildResult.outputFiles, entryScriptPath)
  ) {
    await rejectOutputFailClosed({
      suffix: 'missing_entry_reject',
      summary: `Sandbox build omitted or invalidated entry script "${entryScriptPath}"`,
      reason: `Sandboxed R&D build did not produce valid own output script at "${entryScriptPath}"`,
      eventType: 'evolution.invalid_rd_output',
      errorCode: 'FORBIDDEN',
      extraDetails: { entryScriptPath },
    });
  }

  const entryDesc = Object.getOwnPropertyDescriptor(buildResult.outputFiles, entryScriptPath);
  const scriptContent = entryDesc?.value;
  if (typeof scriptContent !== 'string' || scriptContent.length === 0) {
    await rejectOutputFailClosed({
      suffix: 'empty_entry_reject',
      summary: `Sandbox build produced empty entry script at "${entryScriptPath}"`,
      reason: `Sandboxed R&D build produced empty entry script at "${entryScriptPath}"`,
      eventType: 'evolution.invalid_rd_output',
      errorCode: 'FORBIDDEN',
      extraDetails: { entryScriptPath },
    });
  }

  const validScriptContent: string = scriptContent as string;

  const scriptReceipt = await deps.artifactStore.writeContent({
    companyId: input.companyId,
    logicalId: `evolution/${targetProposalId}/${entryScriptPath}`,
    bytes: validScriptContent,
  });

  const diffReceipt =
    buildResult.diffText !== null
      ? await deps.artifactStore.writeContent({
          companyId: input.companyId,
          logicalId: `evolution/${targetProposalId}/patch.diff`,
          bytes: buildResult.diffText,
        })
      : null;

  const diffDigest =
    buildResult.diffText !== null && buildResult.diffText.trim().length > 0
      ? sha256Hex(buildResult.diffText)
      : null;
  const candidateHash = sha256Canonical({
    scriptContentHash: scriptReceipt.contentHash,
    diffDigest,
    touchedPaths: [...impact.normalizedPaths],
  });

  const toolName = validatedToolName ?? preparedProposal.targetCapabilitySlug;

  interface PhaseCCommitOutput {
    readonly proposal: ChangeProposalView;
    readonly capability: RegisterCapabilityVersionResult;
  }

  const phaseCResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<PhaseCCommitOutput>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:phase_c`,
        payload: {
          action: 'rd_phase_c_complete',
          proposalId: targetProposalId,
          rdClientRequestKey,
          candidateHash,
          touchedPaths: [...impact.normalizedPaths],
          diffDigest,
          rdArtifactRef: scriptReceipt.storageRef,
          rdCostMicroUsd: rdCostMicroUsd.toString(),
          slug: preparedProposal.targetCapabilitySlug,
          capabilityKind,
          scriptContentHash: scriptReceipt.contentHash,
          toolName,
          entryScriptPath,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.change_proposal', id: targetProposalId },
          ]),
        handler: async (tx) => {
          // Non-locking status check before acquiring capability locks (canonical lock order:
          // capability_identity -> capability_head -> change_proposal)
          const prelimRow = await loadChangeProposalInTx(
            tx.client,
            tx.companyId,
            targetProposalId,
            false,
          );
          if (prelimRow === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }
          if (prelimRow.status !== 'REVIEW') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot commit R&D outputs for proposal in ${prelimRow.status} status`,
              { proposalId: targetProposalId, status: prelimRow.status },
            );
          }

          const registeredCapOut = await registerCapabilityVersionInTx(
            tx,
            {
              slug: preparedProposal.targetCapabilitySlug,
              kind: capabilityKind,
              description: preparedProposal.title,
              contentHash: scriptReceipt.contentHash,
              artifactRef: scriptReceipt.storageRef,
              worstCaseCostMicroUsd,
              spec: {
                executable: true,
                runner: 'python3',
                toolName,
                entryScriptPath,
                scriptStorageRef: scriptReceipt.storageRef,
                scriptContentHash: scriptReceipt.contentHash,
                ...(diffReceipt !== null
                  ? {
                      diffStorageRef: diffReceipt.storageRef,
                      diffContentHash: diffReceipt.contentHash,
                    }
                  : {}),
                proposalId: targetProposalId,
              },
            },
            setDeniedAudit,
          );

          const lockedProp = await loadChangeProposalInTx(
            tx.client,
            tx.companyId,
            targetProposalId,
            true,
          );
          if (lockedProp === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }
          if (lockedProp.status !== 'REVIEW') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot commit R&D outputs for proposal in ${lockedProp.status} status`,
              { proposalId: targetProposalId, status: lockedProp.status },
            );
          }

          const capVersionId = registeredCapOut.result.version.versionId;
          const updatedRes = await tx.client.query<RawChangeProposalRow>(
            `UPDATE opc.change_proposal
             SET candidate_hash = $3,
                 touched_paths_json = $4::jsonb,
                 diff_digest = $5,
                 rd_artifact_ref = $6,
                 rd_cost_micro_usd = $7,
                 target_capability_version_id = $8,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${CHANGE_PROPOSAL_COLUMNS}`,
            [
              tx.companyId,
              targetProposalId,
              candidateHash,
              JSON.stringify(impact.normalizedPaths),
              diffDigest,
              scriptReceipt.storageRef,
              rdCostMicroUsd.toString(),
              capVersionId,
            ],
          );

          const proposalView = mapChangeProposalRow(updatedRes.rows[0]!);
          return {
            result: {
              proposal: proposalView,
              capability: registeredCapOut.result,
            },
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: `Completed sandboxed R&D build for proposal ${targetProposalId} -> capability version ${capVersionId}`,
            events: [
              ...(registeredCapOut.events ?? []),
              {
                eventType: 'evolution.rd_completed',
                aggregateType: 'change_proposal',
                aggregateId: targetProposalId,
                correlationKey: targetProposalId,
                payload: {
                  proposalId: targetProposalId,
                  rdClientRequestKey,
                  candidateHash,
                  targetCapabilityVersionId: capVersionId,
                },
              },
            ],
          };
        },
      }),
    bus,
  );

  return {
    commandId: phaseCResult.commandId,
    operation: phaseCResult.operation,
    companyId: phaseCResult.companyId,
    actorPrincipalId: phaseCResult.actorPrincipalId,
    replayed: phaseCResult.replayed,
    requestHash: phaseCResult.requestHash,
    result: {
      status: 'completed',
      proposal: phaseCResult.result.proposal,
      capability: phaseCResult.result.capability,
      buildResult,
      replayed: phaseCResult.replayed,
      reason: buildResult.result.summary,
    },
  };
}

/**
 * Runs independent QA verification (`VerifyStep`, strict `not_producer` SoD against BOTH
 * proposer and implementer) in a brand-new clean `SandboxRunnerPort` (`networkMode: 'none'`)
 * on label-stripped holdout inputs (`canonicalId` & `duplicateKind` removed).
 */
export async function verifyChangeCandidate(
  bus: CommandBus,
  deps: VerifyChangeCandidateDeps,
  input: VerifyChangeCandidateInput,
): Promise<CommandExecutionResult<VerifyChangeCandidateResult>> {
  const targetProposalId = changeProposalId(input.proposalId);
  const evalCostMicroUsd =
    input.evalCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.evalCostMicroUsd, 'evalCostMicroUsd')
      : microUsd(0n);
  const timeoutMs =
    input.timeoutMs !== undefined ? assertPositiveSafeInt(input.timeoutMs, 'timeoutMs') : 15_000;

  const expectedContentSha256 = assertSha256Hex(
    input.expectedContentSha256 ?? HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
    'expectedContentSha256',
  );
  const rawItems = input.holdoutItems ?? HOLDOUT_NEWS_BATCH_V1.items;
  if (!Array.isArray(rawItems)) {
    throw new OpcError('VALIDATION_ERROR', 'holdoutItems must be an array');
  }
  const datasetId = assertNonEmptyText(
    input.datasetId ?? HOLDOUT_NEWS_BATCH_V1.datasetId,
    'datasetId',
  );

  // Strip ground-truth labels (`canonicalId`, `duplicateKind`) before executing candidate!
  const sanitizedItems = rawItems.map((item) => ({
    id: item.id,
    source: item.source,
    publishedAt: item.publishedAt,
    title: item.title,
    url: item.url,
    summary: item.summary,
    tags: [...item.tags],
  }));
  const sampleSize = sanitizedItems.length;
  const datasetHash = sha256Canonical({ datasetId, items: sanitizedItems });
  const holdoutItemsDigest = sha256Canonical(rawItems);
  const rubricHash =
    input.rubricHash !== undefined
      ? assertSha256Hex(input.rubricHash, 'rubricHash')
      : sha256Hex(`canonical-sha256:${expectedContentSha256}`);

  const canonicalVerifyParams = {
    proposalId: targetProposalId,
    datasetId,
    expectedContentSha256,
    rubricHash,
    holdoutItemsDigest,
    evalCostMicroUsd: evalCostMicroUsd.toString(),
    timeoutMs,
  };

  interface PreflightState {
    readonly proposal: ChangeProposalView;
    readonly capabilityVersionId: string;
    readonly scriptStorageRef: string;
    readonly scriptContentHash: string;
  }

  const preflightRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<PreflightState>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:preflight`,
        payload: {
          action: 'verify_candidate_preflight',
          ...canonicalVerifyParams,
        },
        resolveAuthContext: async (tx) =>
          await resolveChangeProposalVerifyAuthContext(tx, targetProposalId, setDeniedAudit),
        handler: async (tx) => {
          const row = await loadChangeProposalInTx(tx.client, tx.companyId, targetProposalId, true);
          if (row === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }

          if (
            tx.actor.principalId === row.proposer_principal_id ||
            (row.implementer_principal_id !== null &&
              tx.actor.principalId === row.implementer_principal_id)
          ) {
            const reason =
              'Separation of duties violation: evaluator must differ from both proposer and implementer';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'change_proposal',
              targetId: targetProposalId,
              reason,
              metadata: {
                action: 'verify_change_candidate',
                proposerPrincipalId: row.proposer_principal_id,
                implementerPrincipalId: row.implementer_principal_id,
              },
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
              proposalId: targetProposalId,
            });
          }

          if (row.status !== 'REVIEW') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot verify proposal in ${row.status} status (expected REVIEW)`,
              { proposalId: targetProposalId, status: row.status },
            );
          }

          if (row.target_capability_version_id === null) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              'Proposal has no target_capability_version_id from R&D task',
              { proposalId: targetProposalId },
            );
          }

          const capVer = await loadCapabilityVersionWithIdentityInTx(
            tx.client,
            tx.companyId,
            row.target_capability_version_id,
          );
          if (capVer === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Target capability version not found or access denied',
            );
          }
          if (tx.actor.principalId === capVer.producer_principal_id) {
            const reason =
              'Separation of duties violation: evaluator cannot be capability version producer';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'change_proposal',
              targetId: targetProposalId,
              reason,
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
              proposalId: targetProposalId,
            });
          }

          const rdCost = parseBigIntColumn(row.rd_cost_micro_usd, 'change_proposal.rd_cost_micro_usd');
          const existingEvalCost = parseBigIntColumn(
            row.eval_cost_micro_usd,
            'change_proposal.eval_cost_micro_usd',
          );
          const costCap = parseBigIntColumn(
            row.cost_cap_micro_usd,
            'change_proposal.cost_cap_micro_usd',
          );
          const projectedCost = rdCost + existingEvalCost + evalCostMicroUsd;
          if (projectedCost > costCap) {
            const reason = `Cumulative R&D + evaluation cost (${projectedCost.toString()}) exceeds costCapMicroUsd (${costCap.toString()})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'change_proposal',
              targetId: targetProposalId,
              reason,
              metadata: {
                action: 'verify_change_candidate',
                rdCostMicroUsd: rdCost.toString(),
                existingEvalCostMicroUsd: existingEvalCost.toString(),
                evalCostMicroUsd: evalCostMicroUsd.toString(),
                costCapMicroUsd: costCap.toString(),
              },
            });
            throw new OpcError('BUDGET_EXCEEDED', reason, { proposalId: targetProposalId });
          }

          const spec = parseJsonRecord(capVer.spec_json);
          const scriptStorageRef =
            typeof spec['scriptStorageRef'] === 'string'
              ? spec['scriptStorageRef']
              : capVer.artifact_ref;
          const scriptContentHash =
            typeof spec['scriptContentHash'] === 'string'
              ? spec['scriptContentHash']
              : capVer.content_hash;

          if (scriptStorageRef === null) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Candidate capability version has no scriptStorageRef/artifactRef',
              { capabilityVersionId: capVer.id },
            );
          }

          return {
            result: {
              proposal: mapChangeProposalRow(row),
              capabilityVersionId: capVer.id,
              scriptStorageRef,
              scriptContentHash,
            },
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: `Preflight QA verification authorized for proposal ${targetProposalId}`,
          };
        },
      }),
    bus,
  );

  // If preflight replayed, check whether atomic :verify already committed so we do not re-run Docker
  if (preflightRes.replayed) {
    const verifyKey = `${input.idempotencyKey}:verify`;
    const replayLookup = await bus.execute<VerifyChangeCandidateResult | null>({
      command: 'QueryAuthorizedView',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      payload: {
        view: 'LookupVerifyReplay',
        proposalId: targetProposalId,
        verifyKey,
      },
      handler: async (tx) => {
        const receiptRes = await tx.client.query<{ readonly result_json: unknown }>(
          `SELECT result_json
           FROM opc.command_receipt
           WHERE company_id = $1
             AND principal_id = $2
             AND operation = 'VerifyStep'
             AND status = 'SUCCEEDED'
             AND idempotency_key = $3
           LIMIT 1`,
          [tx.companyId, tx.actor.principalId, verifyKey],
        );
        const found = receiptRes.rows[0];
        if (found === undefined) {
          return {
            result: null,
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: 'Verify replay lookup: evaluation receipt not yet committed',
          };
        }
        return {
          result: found.result_json as VerifyChangeCandidateResult,
          targetType: 'change_proposal',
          targetId: targetProposalId,
          auditSummary: `Replayed QA verification result for proposal ${targetProposalId}`,
        };
      },
    });
    if (replayLookup.result !== null) {
      return {
        commandId: preflightRes.commandId,
        operation: 'VerifyStep',
        companyId: preflightRes.companyId,
        actorPrincipalId: preflightRes.actorPrincipalId,
        replayed: true,
        requestHash: preflightRes.requestHash,
        result: replayLookup.result,
      };
    }
  }

  // Read tamper-verified script from LocalArtifactStore
  const scriptBytes = await deps.artifactStore.readVerified(
    preflightRes.result.scriptStorageRef,
    preflightRes.result.scriptContentHash,
  );

  let verdict: EvaluationVerdict;
  let observedPasses = 0;
  let unknownCount = 0;
  let actualSha256: string | null = null;
  let durationMs = 0;
  let stdout = '';
  let stderr = '';

  const startedAt = Date.now();
  try {
    const sandboxResult = await deps.sandboxRunner.run({
      runId: buildSafeQaRunId(targetProposalId),
      networkMode: 'none',
      timeoutMs,
      inputFiles: {
        'script.py': scriptBytes,
        'input.json': JSON.stringify({ datasetId, items: sanitizedItems }),
      },
      outputFilePaths: ['output.json'],
      command: ['python3', '/input/script.py', '/input/input.json', '/output/output.json'],
    });
    durationMs = sandboxResult.durationMs;
    stdout = sandboxResult.stdout;
    stderr = sandboxResult.stderr;

    if (sandboxResult.timedOut || sandboxResult.exitCode === null) {
      verdict = 'UNKNOWN';
      unknownCount = sampleSize;
    } else if (sandboxResult.exitCode !== 0) {
      verdict = 'FAIL';
    } else {
      const rawOutput = sandboxResult.outputs['output.json'];
      if (rawOutput === undefined) {
        verdict = 'UNKNOWN';
        unknownCount = sampleSize;
      } else {
        try {
          const parsedOutput = JSON.parse(rawOutput) as unknown;
          actualSha256 = sha256Canonical(parsedOutput);
          if (actualSha256 === expectedContentSha256) {
            verdict = 'PASS';
            observedPasses = sampleSize;
          } else {
            verdict = 'FAIL';
          }
        } catch {
          verdict = 'FAIL';
        }
      }
    }
  } catch (error: unknown) {
    durationMs = Math.max(0, Date.now() - startedAt);
    if (error instanceof OpcError && error.code === 'UNKNOWN_EXTERNAL_EFFECT') {
      verdict = 'UNKNOWN';
      unknownCount = sampleSize;
    } else {
      throw error;
    }
  }

  const evidenceStored = await deps.artifactStore.writeContent({
    companyId: input.companyId,
    logicalId: `evolution/${targetProposalId}/qa-eval-report.json`,
    bytes: canonicalizeJson({
      proposalId: targetProposalId,
      capabilityVersionId: preflightRes.result.capabilityVersionId,
      datasetId,
      datasetHash,
      rubricHash,
      expectedContentSha256,
      actualSha256,
      verdict,
      sampleSize,
      observedPasses,
      unknownCount,
      durationMs,
    }),
  });

  // Single atomic VerifyStep transaction committing evaluation + metric + FAIL rejection (if FAIL) + change_proposal update
  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<VerifyChangeCandidateResult>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:verify`,
        payload: {
          action: 'verify_candidate_commit',
          ...canonicalVerifyParams,
          capabilityVersionId: preflightRes.result.capabilityVersionId,
          datasetHash,
          verdict,
          actualSha256,
        },
        resolveAuthContext: async (tx) =>
          await resolveChangeProposalVerifyAuthContext(tx, targetProposalId, setDeniedAudit),
        handler: async (tx) => {
          // 1. Record capability_evaluation + capability_profile_metric + last_evaluation_id
          //    (acquires canonical locks: capability_identity -> capability_head -> capability_version)
          const capEvalOut = await recordCapabilityEvaluationInTx(tx, {
            capabilityVersionId: preflightRes.result.capabilityVersionId,
            datasetRef: datasetId,
            datasetHash,
            rubricHash,
            verdict,
            evidenceRef: evidenceStored.storageRef,
            report: {
              proposalId: targetProposalId,
              expectedContentSha256,
              actualSha256,
              durationMs,
              stdout,
              stderr,
            },
            profileMetrics: {
              sampleSize,
              observedPasses,
              unknownCount,
              p95LatencyMs: durationMs,
              avgCostMicroUsd: evalCostMicroUsd,
            },
          });

          // 2. If verdict === 'FAIL', atomically transition capability_version to REJECTED in same tx
          let finalVersion = capEvalOut.result.version;
          const allEvents: CommandOutboxEventInput[] = [...(capEvalOut.events ?? [])];

          if (verdict === 'FAIL') {
            const capRejectOut = await transitionCapabilityVersionInTx(
              tx,
              {
                capabilityVersionId: preflightRes.result.capabilityVersionId,
                targetStatus: 'REJECTED',
                reason: `QA verification failed (expected=${expectedContentSha256}, actual=${actualSha256 ?? 'null'})`,
              },
              setDeniedAudit,
            );
            finalVersion = capRejectOut.result.version;
            if (capRejectOut.events !== undefined) {
              allEvents.push(...capRejectOut.events);
            }
          }

          // 3. Lock and update change_proposal AFTER capability_* locks
          const row = await loadChangeProposalInTx(tx.client, tx.companyId, targetProposalId, true);
          if (row === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }
          if (
            tx.actor.principalId === row.proposer_principal_id ||
            (row.implementer_principal_id !== null &&
              tx.actor.principalId === row.implementer_principal_id)
          ) {
            const reason =
              'Separation of duties violation: evaluator must differ from both proposer and implementer';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'change_proposal',
              targetId: targetProposalId,
              reason,
            });
            throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason);
          }

          if (row.status !== 'REVIEW') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot record QA result for proposal in ${row.status} status`,
              { proposalId: targetProposalId, status: row.status },
            );
          }

          const rdCost = parseBigIntColumn(row.rd_cost_micro_usd, 'change_proposal.rd_cost_micro_usd');
          const existingEvalCost = parseBigIntColumn(
            row.eval_cost_micro_usd,
            'change_proposal.eval_cost_micro_usd',
          );
          const costCap = parseBigIntColumn(
            row.cost_cap_micro_usd,
            'change_proposal.cost_cap_micro_usd',
          );
          const projectedCost = rdCost + existingEvalCost + evalCostMicroUsd;
          if (projectedCost > costCap) {
            const budgetReason = `Cumulative R&D + evaluation cost (${projectedCost.toString()}) exceeds costCapMicroUsd (${costCap.toString()})`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'change_proposal',
              targetId: targetProposalId,
              reason: budgetReason,
            });
            throw new OpcError('BUDGET_EXCEEDED', budgetReason, { proposalId: targetProposalId });
          }

          const nextStatus: ChangeProposalStatus =
            verdict === 'PASS' ? 'EXPERIMENT' : verdict === 'FAIL' ? 'REJECTED' : 'REVIEW';
          if (nextStatus !== row.status) {
            assertChangeProposalTransition(row.status, nextStatus);
          }

          const updatedRes = await tx.client.query<RawChangeProposalRow>(
            `UPDATE opc.change_proposal
             SET evaluator_principal_id = $3,
                 eval_cost_micro_usd = eval_cost_micro_usd + $4,
                 status = $5,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${CHANGE_PROPOSAL_COLUMNS}`,
            [
              tx.companyId,
              targetProposalId,
              tx.actor.principalId,
              evalCostMicroUsd.toString(),
              nextStatus,
            ],
          );

          const proposalView = mapChangeProposalRow(updatedRes.rows[0]!);
          allEvents.push({
            eventType: 'evolution.candidate_verified',
            aggregateType: 'change_proposal',
            aggregateId: targetProposalId,
            correlationKey: targetProposalId,
            payload: {
              proposalId: targetProposalId,
              evaluationId: capEvalOut.result.evaluation.evaluationId,
              verdict,
              actualSha256,
              expectedContentSha256,
              status: nextStatus,
            },
          });

          return {
            result: {
              proposal: proposalView,
              verdict,
              actualSha256,
              expectedContentSha256,
              evaluation: capEvalOut.result.evaluation,
              profileMetric: capEvalOut.result.profileMetric,
              capabilityVersion: finalVersion,
            },
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: `Verified change proposal ${targetProposalId} with verdict ${verdict} (status=${nextStatus})`,
            events: allEvents,
          };
        },
      }),
    bus,
  );
}

/**
 * Applies a governance decision (`REJECT | CANARY | PROMOTE | REVOKE`) on a `change_proposal`
 * (`PublishCapability`, `human | service` ONLY).
 *
 * Enforces 3-domain SoD, `baselineHash` CAS drift guard (`FT-15`), Trusted Evolution Firewall
 * re-verification, cost-cap conservation, immutable `opc.change_decision` persistence,
 * `CapabilityRegistry` promotion/quarantine, and live `ManagedMcpGateway` registration/unregistration (`FT-16`).
 */
export async function decideChangeProposal(
  bus: CommandBus,
  deps: DecideChangeProposalDeps,
  input: DecideChangeProposalInput,
): Promise<CommandExecutionResult<DecideChangeProposalResult>> {
  const targetProposalId = changeProposalId(input.proposalId);
  const decision = assertValidEnum<ChangeDecision>(
    input.decision,
    CHANGE_DECISION_SET,
    'decision',
  );
  const reason = assertNonEmptyText(input.reason, 'reason');
  const currentBaselineHash =
    input.currentBaselineHash !== undefined
      ? assertSha256Hex(input.currentBaselineHash, 'currentBaselineHash')
      : undefined;
  const requestedEvalId =
    input.evaluationId !== undefined ? evaluationId(input.evaluationId) : undefined;
  const explicitToolName = assertOptionalValidToolName(input.toolName);
  const revokeAction = input.revokeAction ?? 'QUARANTINE';
  if (revokeAction !== 'QUARANTINE' && revokeAction !== 'REVOKE') {
    throw new OpcError('VALIDATION_ERROR', 'revokeAction must be QUARANTINE or REVOKE', {
      revokeAction,
    });
  }

  interface VerifiedStoredDiff {
    readonly diffStorageRef: string;
    readonly diffContentHash: string;
    readonly diffText: string;
    readonly diffSha256: string;
  }

  let verifiedStoredDiff: VerifiedStoredDiff | null = null;
  if ((decision === 'CANARY' || decision === 'PROMOTE') && deps.artifactStore !== undefined) {
    interface StoredDiffRefView {
      readonly diffStorageRef: string | null;
      readonly diffContentHash: string | null;
    }
    let storedRefLookup: StoredDiffRefView | null = null;
    try {
      const lookupRes = await bus.execute<StoredDiffRefView | null>({
        command: 'QueryAuthorizedView',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        payload: {
          view: 'ReadProposalDiffArtifactRef',
          proposalId: targetProposalId,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.change_proposal', id: targetProposalId },
          ]),
        handler: async (tx) => {
          const refRes = await tx.client.query<{ readonly spec_json: unknown }>(
            `SELECT cv.spec_json
             FROM opc.change_proposal cp
             LEFT JOIN opc.capability_version cv
               ON cv.company_id = cp.company_id
              AND cv.id = cp.target_capability_version_id
             WHERE cp.company_id = $1 AND cp.id = $2`,
            [tx.companyId, targetProposalId],
          );
          const found = refRes.rows[0];
          if (found === undefined) {
            return {
              result: null,
              targetType: 'change_proposal',
              targetId: targetProposalId,
              auditSummary: `Proposal diff artifact lookup: ${targetProposalId} not found`,
            };
          }
          const spec = parseJsonRecord(found.spec_json);
          return {
            result: {
              diffStorageRef:
                typeof spec['diffStorageRef'] === 'string' ? spec['diffStorageRef'] : null,
              diffContentHash:
                typeof spec['diffContentHash'] === 'string' ? spec['diffContentHash'] : null,
            },
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: `Read stored diff artifact reference for proposal ${targetProposalId}`,
          };
        },
      });
      storedRefLookup = lookupRes.result;
    } catch (error: unknown) {
      // Allow privileged publishers without view.query (or unauthorized agents) to proceed to
      // PublishCapability where capability.publish authorization + DENY audit runs fail-closed.
      if (!(error instanceof OpcError && error.code === 'FORBIDDEN')) {
        throw error;
      }
    }

    if (
      storedRefLookup !== null &&
      storedRefLookup.diffStorageRef !== null &&
      storedRefLookup.diffContentHash !== null
    ) {
      const diffBytes = await deps.artifactStore.readVerified(
        storedRefLookup.diffStorageRef,
        storedRefLookup.diffContentHash,
      );
      const diffText = Buffer.from(diffBytes).toString('utf8');
      verifiedStoredDiff = {
        diffStorageRef: storedRefLookup.diffStorageRef,
        diffContentHash: storedRefLookup.diffContentHash,
        diffText,
        diffSha256: sha256Hex(diffText),
      };
    }
  }

  type PostCommitMcpSync =
    | {
        readonly kind: 'register';
        readonly capabilityId: CapabilityId;
        readonly capabilityVersionId: string;
      }
    | {
        readonly kind: 'unregister';
        readonly capabilityId: CapabilityId | null;
        readonly toolNames: readonly string[];
      };

  let postCommitMcpSync: PostCommitMcpSync | null = null;

  interface AtomicDecisionCommitState {
    readonly proposal: ChangeProposalView;
    readonly decision: ChangeDecisionView;
    readonly capabilityPublishResult: PublishCapabilityResult | null;
    readonly capabilityRevokeResult: QuarantineOrRevokeCapabilityResult | null;
  }

  const commitRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<AtomicDecisionCommitState>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'decide_change_proposal',
          proposalId: targetProposalId,
          decision,
          currentBaselineHash: currentBaselineHash ?? null,
          evaluationId: requestedEvalId ?? null,
          diffText: input.diffText ?? null,
          toolName: explicitToolName ?? null,
          revokeAction,
          reason,
        },
        resolveAuthContext: async (tx) => {
          const checks: { readonly table: TenantRefTable; readonly id: string | null | undefined }[] =
            [
              { table: 'opc.change_proposal', id: targetProposalId },
              { table: 'opc.evaluation_record', id: requestedEvalId },
            ];
          const propVerRes = await tx.client.query<{
            readonly target_capability_version_id: string | null;
          }>('SELECT target_capability_version_id FROM opc.change_proposal WHERE id = $1', [
            targetProposalId,
          ]);
          const targetCapVerId = propVerRes.rows[0]?.target_capability_version_id ?? null;
          if (targetCapVerId !== null) {
            checks.push({ table: 'opc.capability_version', id: targetCapVerId });
            const capMetaRes = await tx.client.query<{
              readonly capability_id: string;
              readonly dependencies_json: unknown;
            }>('SELECT capability_id, dependencies_json FROM opc.capability_version WHERE id = $1', [
              targetCapVerId,
            ]);
            const capMeta = capMetaRes.rows[0];
            if (capMeta !== undefined) {
              checks.push({ table: 'opc.capability_identity', id: capMeta.capability_id });
              for (const depId of parseJsonStringArray(capMeta.dependencies_json)) {
                if (UUID_PATTERN.test(depId)) {
                  checks.push({ table: 'opc.capability_identity', id: depId });
                }
              }
            }
          }
          return await collectNestedCompanyContext(tx.client, tx.companyId, checks);
        },
        handler: async (tx) => {
          postCommitMcpSync = null;

          // 1. Non-locking prelim lookup to establish target_capability_version_id
          const prelimRes = await tx.client.query<{
            readonly target_capability_version_id: string | null;
          }>(
            `SELECT target_capability_version_id
             FROM opc.change_proposal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetProposalId],
          );
          const prelim = prelimRes.rows[0];
          if (prelim === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }

          // 2. Acquire locks in STRICT canonical order:
          //    capability_identity -> capability_head -> capability_version -> change_proposal
          const includeDependencies = decision === 'CANARY' || decision === 'PROMOTE';
          const capTarget: LockedCapabilityTarget | null =
            prelim.target_capability_version_id !== null
              ? await lockCapabilityVersionForDecisionInTx(
                  tx,
                  prelim.target_capability_version_id,
                  includeDependencies,
                )
              : null;

          const row = await loadChangeProposalInTx(tx.client, tx.companyId, targetProposalId, true);
          if (row === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Change proposal not found or access denied',
            );
          }

          const spec = capTarget !== null ? parseJsonRecord(capTarget.version.spec) : {};
          const specToolName =
            typeof spec['toolName'] === 'string'
              ? assertOptionalValidToolName(spec['toolName'])
              : undefined;
          const resolvedToolName =
            explicitToolName ??
            specToolName ??
            capTarget?.capability.slug ??
            row.target_capability_slug;

          let capabilityPublishResult: PublishCapabilityResult | null = null;
          let capabilityRevokeResult: QuarantineOrRevokeCapabilityResult | null = null;
          let targetProposalStatus: ChangeProposalStatus;
          let effectiveBaselineHash: string;
          let decisionEvaluationId: EvaluationId | null = null;
          const allEvents: CommandOutboxEventInput[] = [];

          if (decision === 'CANARY' || decision === 'PROMOTE') {
            if (row.target_capability_version_id === null || capTarget === null) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Cannot promote change proposal without target_capability_version_id',
                { proposalId: targetProposalId },
              );
            }

            // Refuse dynamic promotion onto built-in MCP tool names fail-closed
            if (
              (capTarget.version.kind === 'Tool' || explicitToolName !== undefined) &&
              BUILTIN_MCP_TOOL_NAMES.has(resolvedToolName)
            ) {
              const shadowReason = `Refused dynamic capability promotion onto built-in MCP tool '${resolvedToolName}'`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'change_proposal',
                targetId: targetProposalId,
                reason: shadowReason,
                metadata: { decision, toolName: resolvedToolName },
              });
              throw new OpcError('FORBIDDEN', shadowReason, {
                proposalId: targetProposalId,
                toolName: resolvedToolName,
              });
            }

            // Look up requested evaluation or latest evaluation on target capability version
            const lookupEvalId = requestedEvalId ?? capTarget.version.lastEvaluationId;
            let evalRow: RawEvaluationInternalRow | null = null;
            if (lookupEvalId !== null) {
              const evalRes = await tx.client.query<RawEvaluationInternalRow>(
                `SELECT id, capability_version_id, reviewer_principal_id, verdict
                 FROM opc.evaluation_record
                 WHERE company_id = $1 AND id = $2`,
                [tx.companyId, lookupEvalId],
              );
              evalRow = evalRes.rows[0] ?? null;
            }

            // 2a. 3-Domain SoD checks against proposer, implementer, evaluator, and evaluation reviewer
            const collidingRole =
              tx.actor.principalId === row.proposer_principal_id
                ? 'proposer'
                : tx.actor.principalId === row.implementer_principal_id
                  ? 'implementer'
                  : tx.actor.principalId === row.evaluator_principal_id
                    ? 'evaluator'
                    : evalRow !== null && tx.actor.principalId === evalRow.reviewer_principal_id
                      ? 'evaluation reviewer'
                      : null;

            if (collidingRole !== null) {
              const sodReason = `3-domain SoD violation: decision approver cannot be ${collidingRole}`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'change_proposal',
                targetId: targetProposalId,
                reason: sodReason,
                metadata: {
                  decision,
                  collidingRole,
                  proposerPrincipalId: row.proposer_principal_id,
                  implementerPrincipalId: row.implementer_principal_id,
                  evaluatorPrincipalId: row.evaluator_principal_id,
                },
              });
              throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', sodReason, {
                proposalId: targetProposalId,
                collidingRole,
              });
            }

            // 2b. Authoritative PostgreSQL capability_head baseline drift check (FT-15, B2 F-005).
            const liveBaseline = await resolveAuthoritativeCapabilityBaselineInTx(
              tx.client,
              tx.companyId,
              capTarget.capability.slug,
              capTarget.head,
            );
            const isSelfCanaryPromote = row.status === 'CANARY' && decision === 'PROMOTE';

            if (isSelfCanaryPromote) {
              if (capTarget.head.activeVersionId !== row.target_capability_version_id) {
                const driftReason = `Capability head drifted while proposal was in CANARY (activeVersionId=${capTarget.head.activeVersionId ?? 'null'} != target=${row.target_capability_version_id})`;
                setDeniedAudit({
                  companyId: tx.companyId,
                  principalId: tx.actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'change_proposal',
                  targetId: targetProposalId,
                  reason: driftReason,
                  metadata: {
                    decision,
                    expectedBaselineHash: row.baseline_hash,
                    liveBaselineHash: liveBaseline.baselineHash,
                    activeVersionId: capTarget.head.activeVersionId,
                    targetCapabilityVersionId: row.target_capability_version_id,
                  },
                });
                throw new OpcError('CONFLICT_CAS', driftReason, {
                  proposalId: targetProposalId,
                  expectedBaselineHash: row.baseline_hash,
                  liveBaselineHash: liveBaseline.baselineHash,
                });
              }
              if (currentBaselineHash !== undefined && currentBaselineHash !== liveBaseline.baselineHash) {
                const driftReason = `Supplied currentBaselineHash (${currentBaselineHash}) drifted from live capability_head content hash (${liveBaseline.baselineHash})`;
                setDeniedAudit({
                  companyId: tx.companyId,
                  principalId: tx.actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'change_proposal',
                  targetId: targetProposalId,
                  reason: driftReason,
                  metadata: {
                    decision,
                    expectedBaselineHash: liveBaseline.baselineHash,
                    proposalBaselineHash: row.baseline_hash,
                    currentBaselineHash,
                  },
                });
                throw new OpcError('CONFLICT_CAS', driftReason, {
                  proposalId: targetProposalId,
                  expectedBaselineHash: liveBaseline.baselineHash,
                  currentBaselineHash,
                });
              }
              effectiveBaselineHash = row.baseline_hash;
            } else {
              if (
                liveBaseline.baselineHash !== row.baseline_hash ||
                (currentBaselineHash !== undefined &&
                  currentBaselineHash !== liveBaseline.baselineHash)
              ) {
                const driftReason = `Authoritative capability head baseline (${liveBaseline.baselineHash}) drifted from proposal baselineHash (${row.baseline_hash})`;
                setDeniedAudit({
                  companyId: tx.companyId,
                  principalId: tx.actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'change_proposal',
                  targetId: targetProposalId,
                  reason: driftReason,
                  metadata: {
                    decision,
                    expectedBaselineHash: row.baseline_hash,
                    liveBaselineHash: liveBaseline.baselineHash,
                    currentBaselineHash: currentBaselineHash ?? null,
                    activeVersionId: liveBaseline.activeVersionId,
                  },
                });
                throw new OpcError('CONFLICT_CAS', driftReason, {
                  proposalId: targetProposalId,
                  expectedBaselineHash: row.baseline_hash,
                  liveBaselineHash: liveBaseline.baselineHash,
                  currentBaselineHash: currentBaselineHash ?? null,
                });
              }
              effectiveBaselineHash = liveBaseline.baselineHash;
            }

            // 2c. State transition check
            targetProposalStatus = decision === 'CANARY' ? 'CANARY' : 'ACTIVE';
            assertChangeProposalTransition(row.status, targetProposalStatus);

            // 2d. Cost cap check
            const rdCost = parseBigIntColumn(row.rd_cost_micro_usd, 'change_proposal.rd_cost_micro_usd');
            const evalCost = parseBigIntColumn(
              row.eval_cost_micro_usd,
              'change_proposal.eval_cost_micro_usd',
            );
            const costCap = parseBigIntColumn(
              row.cost_cap_micro_usd,
              'change_proposal.cost_cap_micro_usd',
            );
            if (rdCost + evalCost > costCap) {
              const budgetReason = `Total evolution cost (${(rdCost + evalCost).toString()}) exceeds costCapMicroUsd (${costCap.toString()})`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'change_proposal',
                targetId: targetProposalId,
                reason: budgetReason,
              });
              throw new OpcError('BUDGET_EXCEEDED', budgetReason, {
                proposalId: targetProposalId,
              });
            }

            // 2e. Evaluation freshness & PASS verdict check (prevent citing stale older PASS after newer FAIL/UNKNOWN)
            if (
              requestedEvalId !== undefined &&
              requestedEvalId !== capTarget.version.lastEvaluationId
            ) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Requested evaluationId does not match targetCapabilityVersionId latest evaluation',
                {
                  proposalId: targetProposalId,
                  requestedEvalId,
                  latestEvaluationId: capTarget.version.lastEvaluationId,
                },
              );
            }
            if (
              evalRow === null ||
              evalRow.capability_version_id !== row.target_capability_version_id ||
              evalRow.verdict !== 'PASS'
            ) {
              throw new OpcError(
                'INVALID_STATE_TRANSITION',
                'Change proposal requires a PASS evaluation matching targetCapabilityVersionId before promotion',
                {
                  proposalId: targetProposalId,
                  evaluationId: lookupEvalId,
                  verdict: evalRow?.verdict ?? null,
                },
              );
            }

            // 2f. Re-verify stored patch.diff SHA-256 and Trusted Evolution Firewall against locked proposal
            const touchedPaths = parseJsonStringArray(row.touched_paths_json);
            const diffStorageRef = spec['diffStorageRef'];
            const diffContentHash = spec['diffContentHash'];
            let resolvedStoredDiff = verifiedStoredDiff;
            if (
              resolvedStoredDiff === null &&
              deps.artifactStore !== undefined &&
              typeof diffStorageRef === 'string' &&
              typeof diffContentHash === 'string'
            ) {
              const diffBytes = await deps.artifactStore.readVerified(
                diffStorageRef,
                diffContentHash,
              );
              const diffText = Buffer.from(diffBytes).toString('utf8');
              resolvedStoredDiff = {
                diffStorageRef,
                diffContentHash,
                diffText,
                diffSha256: sha256Hex(diffText),
              };
            }

            if (resolvedStoredDiff !== null) {
              if (
                resolvedStoredDiff.diffStorageRef !== diffStorageRef ||
                resolvedStoredDiff.diffContentHash !== diffContentHash
              ) {
                throw new OpcError(
                  'CONFLICT_CAS',
                  'Stored patch.diff artifact reference drifted before commit',
                  { proposalId: targetProposalId },
                );
              }
              if (row.diff_digest !== null && resolvedStoredDiff.diffSha256 !== row.diff_digest) {
                const digestReason =
                  'Verified patch.diff SHA-256 does not match change_proposal diff_digest';
                setDeniedAudit({
                  companyId: tx.companyId,
                  principalId: tx.actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'change_proposal',
                  targetId: targetProposalId,
                  reason: digestReason,
                  metadata: {
                    proposalId: targetProposalId,
                    expectedDiffDigest: row.diff_digest,
                    actualDiffDigest: resolvedStoredDiff.diffSha256,
                  },
                });
                throw new OpcError('CONFLICT_CAS', digestReason, {
                  proposalId: targetProposalId,
                });
              }

              const diffImpact = analyzePatchEvolutionImpact({
                touchedPaths,
                diffText: resolvedStoredDiff.diffText,
                baselineHash: row.baseline_hash,
                expectedBaselineHash: effectiveBaselineHash,
                authorPrincipalId: principalId(row.proposer_principal_id),
                ...(row.implementer_principal_id !== null
                  ? { implementerPrincipalId: principalId(row.implementer_principal_id) }
                  : {}),
                ...(row.evaluator_principal_id !== null
                  ? { evaluatorPrincipalId: principalId(row.evaluator_principal_id) }
                  : {}),
                releaseApproverPrincipalId: tx.actor.principalId,
              });
              if (!diffImpact.allowed) {
                setDeniedAudit({
                  companyId: tx.companyId,
                  principalId: tx.actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'change_proposal',
                  targetId: targetProposalId,
                  reason: diffImpact.reason,
                  metadata: {
                    decision,
                    violatedPaths: diffImpact.violatedPaths ? [...diffImpact.violatedPaths] : [],
                    violatedDomains: diffImpact.violatedDomains
                      ? [...diffImpact.violatedDomains]
                      : [],
                  },
                });
                throw new OpcError(diffImpact.code, diffImpact.reason, {
                  proposalId: targetProposalId,
                });
              }
            }

            // 2g. Re-verify Trusted Evolution Firewall over proposal touchedPaths & caller diffText
            const impact = analyzePatchEvolutionImpact({
              touchedPaths,
              ...(input.diffText !== undefined ? { diffText: input.diffText } : {}),
              baselineHash: row.baseline_hash,
              expectedBaselineHash: effectiveBaselineHash,
              authorPrincipalId: principalId(row.proposer_principal_id),
              ...(row.implementer_principal_id !== null
                ? { implementerPrincipalId: principalId(row.implementer_principal_id) }
                : {}),
              ...(row.evaluator_principal_id !== null
                ? { evaluatorPrincipalId: principalId(row.evaluator_principal_id) }
                : {}),
              releaseApproverPrincipalId: tx.actor.principalId,
            });
            if (!impact.allowed) {
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'change_proposal',
                targetId: targetProposalId,
                reason: impact.reason,
                metadata: {
                  decision,
                  violatedPaths: impact.violatedPaths ? [...impact.violatedPaths] : [],
                  violatedDomains: impact.violatedDomains ? [...impact.violatedDomains] : [],
                },
              });
              throw new OpcError(impact.code, impact.reason, {
                proposalId: targetProposalId,
              });
            }

            // 2h. Publish capability in the same atomic transaction
            const pubOut = await publishCapabilityInTx(
              tx,
              {
                capabilityId: capTarget.capability.capabilityId,
                capabilityVersionId: row.target_capability_version_id,
                targetStatus: decision === 'CANARY' ? 'CANARY' : 'ACTIVE',
                reason,
              },
              setDeniedAudit,
            );
            capabilityPublishResult = pubOut.result;
            if (pubOut.events !== undefined) {
              allEvents.push(...pubOut.events);
            }

            decisionEvaluationId = evaluationId(evalRow.id);

            if (capTarget.version.kind === 'Tool') {
              postCommitMcpSync = {
                kind: 'register',
                capabilityId: capTarget.capability.capabilityId,
                capabilityVersionId: row.target_capability_version_id,
              };
            }
          } else {
            // REJECT or REVOKE
            targetProposalStatus = decision === 'REJECT' ? 'REJECTED' : 'QUARANTINED';
            assertChangeProposalTransition(row.status, targetProposalStatus);

            const wasCanary =
              row.status === 'CANARY' || capTarget?.version.status === 'CANARY';
            effectiveBaselineHash = currentBaselineHash ?? row.baseline_hash;
            decisionEvaluationId =
              requestedEvalId ??
              (capTarget !== null && capTarget.version.lastEvaluationId !== null
                ? capTarget.version.lastEvaluationId
                : null);

            const canaryUnregisterToolNames = [
              ...new Set(
                [
                  resolvedToolName,
                  specToolName,
                  capTarget?.capability.slug,
                  row.target_capability_slug,
                ].filter((name): name is string => typeof name === 'string' && name.length > 0),
              ),
            ];

            if (decision === 'REVOKE') {
              if (capTarget !== null && row.target_capability_version_id !== null) {
                const revOut = await quarantineOrRevokeCapabilityInTx(tx, {
                  capabilityId: capTarget.capability.capabilityId,
                  versionId: row.target_capability_version_id,
                  action: revokeAction,
                  reason,
                });
                capabilityRevokeResult = revOut.result;
                if (revOut.events !== undefined) {
                  allEvents.push(...revOut.events);
                }
                if (revOut.result.headDisabled) {
                  postCommitMcpSync = {
                    kind: 'unregister',
                    capabilityId: capTarget.capability.capabilityId,
                    toolNames: [...new Set([resolvedToolName, ...revOut.result.disabledToolNames])],
                  };
                }
              }
            } else if (
              decision === 'REJECT' &&
              capTarget !== null &&
              row.target_capability_version_id !== null &&
              (capTarget.version.status === 'DRAFT' ||
                capTarget.version.status === 'EVALUATING' ||
                capTarget.version.status === 'CANARY')
            ) {
              const rejectOut = await transitionCapabilityVersionInTx(
                tx,
                {
                  capabilityVersionId: row.target_capability_version_id,
                  targetStatus: 'REJECTED',
                  reason,
                },
                setDeniedAudit,
              );
              if (rejectOut.events !== undefined) {
                allEvents.push(...rejectOut.events);
              }
              if (wasCanary) {
                postCommitMcpSync = {
                  kind: 'unregister',
                  capabilityId: capTarget.capability.capabilityId,
                  toolNames: canaryUnregisterToolNames,
                };
              }
            } else if (decision === 'REJECT' && wasCanary) {
              postCommitMcpSync = {
                kind: 'unregister',
                capabilityId: capTarget?.capability.capabilityId ?? null,
                toolNames: canaryUnregisterToolNames,
              };
            }
          }

          // 3. Insert immutable opc.change_decision and update opc.change_proposal atomically
          const newDecisionId = changeDecisionId(randomUUID());
          let decisionRow: RawChangeDecisionRow;
          try {
            const decRes = await tx.client.query<RawChangeDecisionRow>(
              `INSERT INTO opc.change_decision (
                 company_id, id, proposal_id, decision, decider_principal_id,
                 baseline_hash_at_decision, evaluation_id, reason
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
               RETURNING company_id, id, proposal_id, decision, decider_principal_id,
                         baseline_hash_at_decision, evaluation_id, reason, created_at`,
              [
                tx.companyId,
                newDecisionId,
                targetProposalId,
                decision,
                tx.actor.principalId,
                effectiveBaselineHash,
                decisionEvaluationId,
                reason,
              ],
            );
            decisionRow = decRes.rows[0]!;
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('violates 3-domain SoD')) {
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'change_proposal',
                targetId: targetProposalId,
                reason: msg,
              });
              throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', msg, {
                proposalId: targetProposalId,
              });
            }
            throw err;
          }

          const updatedRes = await tx.client.query<RawChangeProposalRow>(
            `UPDATE opc.change_proposal
             SET status = $3,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${CHANGE_PROPOSAL_COLUMNS}`,
            [tx.companyId, targetProposalId, targetProposalStatus],
          );

          const proposalView = mapChangeProposalRow(updatedRes.rows[0]!);
          const decisionView = mapChangeDecisionRow(decisionRow);

          allEvents.push({
            eventType: 'evolution.proposal_decided',
            aggregateType: 'change_proposal',
            aggregateId: targetProposalId,
            correlationKey: targetProposalId,
            payload: {
              proposalId: targetProposalId,
              decisionId: newDecisionId,
              decision,
              status: targetProposalStatus,
              capabilityId: capTarget?.capability.capabilityId ?? null,
              capabilityVersionId: row.target_capability_version_id,
            },
          });

          return {
            result: {
              proposal: proposalView,
              decision: decisionView,
              capabilityPublishResult,
              capabilityRevokeResult,
            },
            targetType: 'change_proposal',
            targetId: targetProposalId,
            auditSummary: `Recorded ${decision} decision for change proposal ${targetProposalId} (status=${targetProposalStatus})`,
            events: allEvents,
          };
        },
      }),
    bus,
  );

  // Sync live ManagedMcpGateway ONLY after the single atomic transaction commits (and not on replay)
  let registeredToolName: string | null = null;
  let unregisteredToolName: string | null = null;
  const syncAction = postCommitMcpSync as PostCommitMcpSync | null;

  if (!commitRes.replayed && deps.mcpGateway !== undefined && syncAction !== null) {
    if (
      syncAction.kind === 'register' &&
      deps.sandboxRunner !== undefined &&
      deps.artifactStore !== undefined
    ) {
      const syncPool = resolvePoolFromBusOrDeps(bus, deps.pool);
      if (syncPool !== null) {
        const reconciled = await reconcileCapabilityHeadToGateway({
          pool: syncPool,
          companyId: commitRes.companyId,
          capabilityId: syncAction.capabilityId,
          expectedCapabilityVersionId: syncAction.capabilityVersionId,
          mcpGateway: deps.mcpGateway,
          artifactStore: deps.artifactStore,
          sandboxRunner: deps.sandboxRunner,
        });
        registeredToolName = reconciled.registeredToolName;
        unregisteredToolName = reconciled.unregisteredToolName;
      }
    } else if (syncAction.kind === 'unregister') {
      const removed = unbindCompanyCapabilityTools(
        deps.mcpGateway,
        commitRes.companyId,
        syncAction.capabilityId,
        syncAction.toolNames,
      );
      unregisteredToolName = removed[0] ?? null;
    }
  }

  return {
    commandId: commitRes.commandId,
    operation: commitRes.operation,
    companyId: commitRes.companyId,
    actorPrincipalId: commitRes.actorPrincipalId,
    replayed: commitRes.replayed,
    requestHash: commitRes.requestHash,
    result: {
      proposal: commitRes.result.proposal,
      decision: commitRes.result.decision,
      capabilityPublishResult: commitRes.result.capabilityPublishResult,
      capabilityRevokeResult: commitRes.result.capabilityRevokeResult,
      registeredToolName,
      unregisteredToolName,
    },
  };
}

export interface HydratePromotedToolsInput {
  readonly pool: Pool;
  readonly mcpGateway: ManagedMcpGateway;
  readonly artifactStore: LocalArtifactStore;
  readonly sandboxRunner: SandboxRunnerPort;
  readonly companyId?: CompanyId | undefined;
}

export interface HydratePromotedToolsResult {
  readonly hydratedCount: number;
  readonly hydratedTools: readonly {
    readonly companyId: CompanyId;
    readonly capabilityId: string;
    readonly capabilityVersionId: string;
    readonly toolName: string;
  }[];
  readonly skippedCount: number;
}

export interface ReconcileCapabilityHeadToGatewayInput {
  readonly pool: Pool;
  readonly companyId: CompanyId | string;
  readonly capabilityId: CapabilityId | string;
  readonly mcpGateway: ManagedMcpGateway;
  readonly artifactStore: LocalArtifactStore;
  readonly sandboxRunner: SandboxRunnerPort;
  readonly expectedCapabilityVersionId?: string | undefined;
}

export interface ReconcileCapabilityHeadToGatewayResult {
  readonly registeredToolName: string | null;
  readonly unregisteredToolName: string | null;
  readonly capabilityVersionId: string | null;
  readonly headCasVersion: number | null;
}

export interface ReconcileCompanyPromotedToolsInput {
  readonly pool: Pool;
  readonly companyId: CompanyId | string;
  readonly mcpGateway: ManagedMcpGateway;
  readonly artifactStore: LocalArtifactStore;
  readonly sandboxRunner: SandboxRunnerPort;
}

export interface ReconcileCompanyPromotedToolsResult {
  readonly activeTools: readonly {
    readonly companyId: CompanyId;
    readonly capabilityId: string;
    readonly capabilityVersionId: string;
    readonly toolName: string;
  }[];
  readonly unregisteredToolNames: readonly string[];
  readonly skippedCount: number;
}

export interface SyncPublishedToolCapabilityInput {
  readonly pool: Pool;
  readonly companyId: CompanyId;
  readonly capabilityId: CapabilityId | string;
  readonly capabilityVersionId: string;
  readonly mcpGateway: ManagedMcpGateway;
  readonly artifactStore: LocalArtifactStore;
  readonly sandboxRunner: SandboxRunnerPort;
}

export interface SyncPublishedToolCapabilityResult {
  readonly registeredToolName: string | null;
}

interface TrackedPromotedToolBinding {
  readonly capabilityVersionId: string;
  readonly headCasVersion: number;
  readonly toolName: string;
  readonly bindingToken: string;
}

const PROMOTED_TOOL_BINDINGS = new WeakMap<
  ManagedMcpGateway,
  Map<string, TrackedPromotedToolBinding>
>();

function getOrCreatePromotedToolBindings(
  mcpGateway: ManagedMcpGateway,
): Map<string, TrackedPromotedToolBinding> {
  let bindings = PROMOTED_TOOL_BINDINGS.get(mcpGateway);
  if (bindings === undefined) {
    bindings = new Map<string, TrackedPromotedToolBinding>();
    PROMOTED_TOOL_BINDINGS.set(mcpGateway, bindings);
  }
  return bindings;
}

function promotedBindingKey(validCompanyId: CompanyId, validCapabilityId: CapabilityId): string {
  return `${validCompanyId}::${validCapabilityId}`;
}

/**
 * Unbinds the tracked promoted tool registration for `(companyId, capabilityId)`.
 * Strictly conditioned on `bindingToken` via `unregisterCompanyToolIfTokenMatches` so stale or
 * colliding cleanups can never delete a different capability's or external MCP server's binding.
 * When `expectedBindingToken` is supplied, refuses to delete a newer registration whose token differs.
 * When `maxHeadCasVersion` is supplied, refuses to delete a binding from a newer CAS version.
 */
function unbindCapabilityRegistration(
  mcpGateway: ManagedMcpGateway,
  rawCompanyId: CompanyId | string,
  rawCapabilityId: CapabilityId | string,
  expectedBindingToken?: string,
  maxHeadCasVersion?: number,
): string | null {
  const validCompanyId = companyId(rawCompanyId);
  const validCapabilityId = capabilityId(rawCapabilityId);
  const bindings = PROMOTED_TOOL_BINDINGS.get(mcpGateway);
  if (bindings === undefined) {
    return null;
  }
  const key = promotedBindingKey(validCompanyId, validCapabilityId);
  const tracked = bindings.get(key);
  if (tracked === undefined) {
    return null;
  }
  if (expectedBindingToken !== undefined && tracked.bindingToken !== expectedBindingToken) {
    return null;
  }
  if (maxHeadCasVersion !== undefined && tracked.headCasVersion > maxHeadCasVersion) {
    return null;
  }
  bindings.delete(key);
  const removed = mcpGateway.unregisterCompanyToolIfTokenMatches(
    validCompanyId,
    tracked.toolName,
    tracked.bindingToken,
  );
  return removed ? tracked.toolName : null;
}

/**
 * Unbinds tracked promoted-tool registrations strictly conditioned on binding-token ownership.
 * - When `rawCapabilityId` is provided, unbinds ONLY that capability's tracked binding (never
 *   falling back to raw tool-name deletion that could evict another capability or external MCP tool).
 * - When `rawCapabilityId` is omitted (e.g. `revokeMemoryOrSource` disabling by tool names),
 *   iterates tracked promoted bindings for `companyId` and unbinds ONLY tracked entries whose
 *   `toolName` is in `fallbackToolNames` via `unregisterCompanyToolIfTokenMatches`.
 */
export function unbindCompanyCapabilityTools(
  mcpGateway: ManagedMcpGateway,
  rawCompanyId: CompanyId | string,
  rawCapabilityId?: CapabilityId | string | null,
  fallbackToolNames?: readonly string[],
): readonly string[] {
  const validCompanyId = companyId(rawCompanyId);

  if (rawCapabilityId !== undefined && rawCapabilityId !== null) {
    const validCapId = capabilityId(rawCapabilityId);
    const removedTracked = unbindCapabilityRegistration(mcpGateway, validCompanyId, validCapId);
    return removedTracked !== null ? [removedTracked] : [];
  }

  if (fallbackToolNames === undefined || fallbackToolNames.length === 0) {
    return [];
  }

  const bindings = PROMOTED_TOOL_BINDINGS.get(mcpGateway);
  if (bindings === undefined) {
    return [];
  }

  const targetNames = new Set<string>();
  for (const rawName of fallbackToolNames) {
    if (typeof rawName !== 'string') {
      continue;
    }
    const trimmed = rawName.trim();
    if (trimmed.length > 0) {
      targetNames.add(trimmed);
    }
  }
  if (targetNames.size === 0) {
    return [];
  }

  const unregistered: string[] = [];
  const seen = new Set<string>();
  const companyPrefix = `${validCompanyId}::`;
  for (const [key, binding] of [...bindings.entries()]) {
    if (!key.startsWith(companyPrefix) || !targetNames.has(binding.toolName)) {
      continue;
    }
    bindings.delete(key);
    if (
      mcpGateway.unregisterCompanyToolIfTokenMatches(
        validCompanyId,
        binding.toolName,
        binding.bindingToken,
      ) &&
      !seen.has(binding.toolName)
    ) {
      seen.add(binding.toolName);
      unregistered.push(binding.toolName);
    }
  }

  return unregistered;
}

function resolvePoolFromBusOrDeps(bus: CommandBus, explicitPool?: Pool): Pool | null {
  if (explicitPool !== undefined) {
    return explicitPool;
  }
  const candidate = (bus as unknown as { readonly pool?: unknown }).pool;
  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    'query' in candidate &&
    typeof (candidate as { readonly query?: unknown }).query === 'function'
  ) {
    return candidate as Pool;
  }
  return null;
}

interface RawCapabilityHeadToolRow {
  readonly company_id: string;
  readonly capability_id: string;
  readonly active_version_id: string | null;
  readonly enabled: boolean;
  readonly quarantined: boolean;
  readonly head_cas_version: string | number;
  readonly slug: string;
  readonly description: string;
  readonly version_kind: string | null;
  readonly version_status: string | null;
  readonly artifact_ref: string | null;
  readonly content_hash: string | null;
  readonly spec_json: unknown;
  readonly has_verified_provenance: boolean;
}

interface PromotedToolRegistrationCandidate {
  readonly toolName: string;
  readonly description: string;
  readonly scriptStorageRef: string;
  readonly scriptContentHash: string;
}

const CAPABILITY_HEAD_TOOL_SELECT_COLUMNS = `
  ch.company_id,
  ch.capability_id,
  ch.active_version_id,
  ch.enabled,
  ch.quarantined,
  ch.head_cas_version,
  ci.slug,
  ci.description,
  cv.kind AS version_kind,
  cv.status AS version_status,
  cv.artifact_ref,
  cv.content_hash,
  cv.spec_json,
  EXISTS (
    SELECT 1
    FROM opc.change_proposal cp
    WHERE cp.company_id = ch.company_id
      AND cp.target_capability_version_id = cv.id
      AND cp.rd_artifact_ref = cv.artifact_ref
      AND cp.status NOT IN ('REJECTED', 'QUARANTINED')
  ) AS has_verified_provenance
`;

function isCapabilityHeadToolRowEligible(row: RawCapabilityHeadToolRow): boolean {
  return (
    row.enabled === true &&
    row.quarantined === false &&
    row.active_version_id !== null &&
    row.version_kind === 'Tool' &&
    (row.version_status === 'ACTIVE' || row.version_status === 'CANARY')
  );
}

function resolvePromotedToolRegistrationCandidate(
  row: Pick<
    RawCapabilityHeadToolRow,
    'slug' | 'description' | 'artifact_ref' | 'content_hash' | 'spec_json'
  >,
): PromotedToolRegistrationCandidate | null {
  const spec = parseJsonRecord(row.spec_json);
  const rawToolName =
    typeof spec['toolName'] === 'string' && spec['toolName'].trim().length > 0
      ? spec['toolName']
      : row.slug;
  if (
    typeof rawToolName !== 'string' ||
    rawToolName.length === 0 ||
    rawToolName !== rawToolName.trim() ||
    !SAFE_SLUG_PATTERN.test(rawToolName) ||
    FORBIDDEN_SLUGS.has(rawToolName.toLowerCase()) ||
    BUILTIN_MCP_TOOL_NAMES.has(rawToolName)
  ) {
    return null;
  }

  // F-006: Authoritative capability_version.artifact_ref and capability_version.content_hash
  // are mandatory; spec_json may never override or diverge from them.
  if (
    typeof row.artifact_ref !== 'string' ||
    row.artifact_ref.trim().length === 0 ||
    row.artifact_ref !== row.artifact_ref.trim()
  ) {
    return null;
  }
  if (typeof row.content_hash !== 'string' || !SHA256_HEX_PATTERN.test(row.content_hash)) {
    return null;
  }

  const authoritativeArtifactRef = row.artifact_ref;
  const authoritativeContentHash = row.content_hash;

  const specScriptStorageRef = spec['scriptStorageRef'];
  if (specScriptStorageRef !== undefined && specScriptStorageRef !== null) {
    if (typeof specScriptStorageRef !== 'string') {
      return null;
    }
    if (
      specScriptStorageRef.trim().length > 0 &&
      specScriptStorageRef !== authoritativeArtifactRef
    ) {
      return null;
    }
  }

  const specScriptContentHash = spec['scriptContentHash'];
  if (specScriptContentHash !== undefined && specScriptContentHash !== null) {
    if (typeof specScriptContentHash !== 'string') {
      return null;
    }
    if (
      specScriptContentHash.trim().length > 0 &&
      specScriptContentHash !== authoritativeContentHash
    ) {
      return null;
    }
  }

  const description =
    typeof row.description === 'string' && row.description.trim().length > 0
      ? row.description
      : rawToolName;

  return {
    toolName: rawToolName,
    description,
    scriptStorageRef: authoritativeArtifactRef,
    scriptContentHash: authoritativeContentHash,
  };
}

async function hasCapabilityHeadTable(pool: Pool): Promise<boolean> {
  const tableRes = await pool.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.capability_head')::text AS exists`,
  );
  return tableRes.rows[0]?.exists !== null && tableRes.rows[0]?.exists !== undefined;
}

async function loadCapabilityHeadToolRow(
  pool: Pool,
  validCompanyId: CompanyId,
  validCapabilityId: CapabilityId,
): Promise<RawCapabilityHeadToolRow | null> {
  const queryRes = await pool.query<RawCapabilityHeadToolRow>(
    `SELECT ${CAPABILITY_HEAD_TOOL_SELECT_COLUMNS}
     FROM opc.capability_head ch
     JOIN opc.capability_identity ci
       ON ci.company_id = ch.company_id
      AND ci.id = ch.capability_id
     LEFT JOIN opc.capability_version cv
       ON cv.company_id = ch.company_id
      AND cv.id = ch.active_version_id
     WHERE ch.company_id = $1
       AND ch.capability_id = $2`,
    [validCompanyId, validCapabilityId],
  );
  return queryRes.rows[0] ?? null;
}

async function verifyPromotedToolHeadBeforeSandboxRun(
  pool: Pool,
  params: {
    readonly companyId: CompanyId;
    readonly capabilityId: CapabilityId;
    readonly activeVersionId: string;
    readonly headCasVersion: number;
    readonly artifactRef: string;
    readonly contentHash: string;
  },
): Promise<boolean> {
  const client = await pool.connect();
  let releaseWithError: Error | undefined;
  try {
    await client.query('BEGIN');
    // Strictly serialize with concurrent quarantine/revoke/publish transactions locking
    // opc.capability_head (`FOR UPDATE` or plain `UPDATE` `FOR NO KEY UPDATE`), while permitting
    // concurrent promoted-tool invocations (`FOR SHARE` is compatible with `FOR SHARE`).
    const lockRes = await client.query<{ readonly ok: number }>(
      `SELECT 1 AS ok
       FROM opc.capability_head
       WHERE company_id = $1
         AND capability_id = $2
       FOR SHARE`,
      [params.companyId, params.capabilityId],
    );
    if (lockRes.rows.length === 0) {
      await client.query('COMMIT');
      return false;
    }

    // Executes in a fresh READ COMMITTED statement snapshot strictly AFTER the FOR SHARE lock
    // is acquired, observing any committed quarantine, revocation, CAS bump, or proposal change.
    const liveHeadRes = await client.query<{ readonly ok: number }>(
      `SELECT 1 AS ok
       FROM opc.capability_head ch
       JOIN opc.capability_version cv
         ON cv.company_id = ch.company_id
        AND cv.id = ch.active_version_id
       WHERE ch.company_id = $1
         AND ch.capability_id = $2
         AND ch.active_version_id = $3
         AND ch.head_cas_version = $4
         AND ch.enabled = true
         AND ch.quarantined = false
         AND cv.kind = 'Tool'
         AND cv.status IN ('ACTIVE', 'CANARY')
         AND cv.artifact_ref = $5
         AND cv.content_hash = $6
         AND EXISTS (
           SELECT 1
           FROM opc.change_proposal cp
           WHERE cp.company_id = ch.company_id
             AND cp.target_capability_version_id = cv.id
             AND cp.rd_artifact_ref = cv.artifact_ref
             AND cp.status NOT IN ('REJECTED', 'QUARANTINED')
         )
       LIMIT 1`,
      [
        params.companyId,
        params.capabilityId,
        params.activeVersionId,
        params.headCasVersion,
        params.artifactRef,
        params.contentHash,
      ],
    );
    await client.query('COMMIT');
    return liveHeadRes.rows.length > 0;
  } catch (err: unknown) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr: unknown) {
      releaseWithError =
        rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(releaseWithError);
  }
}

async function reconcileLoadedCapabilityHeadRowToGateway(
  params: {
    readonly pool: Pool;
    readonly companyId: CompanyId;
    readonly capabilityId: CapabilityId;
    readonly mcpGateway: ManagedMcpGateway;
    readonly artifactStore: LocalArtifactStore;
    readonly sandboxRunner: SandboxRunnerPort;
    readonly expectedCapabilityVersionId?: string | undefined;
  },
  row: RawCapabilityHeadToolRow | null,
): Promise<ReconcileCapabilityHeadToGatewayResult> {
  const { pool, mcpGateway, artifactStore, sandboxRunner, expectedCapabilityVersionId } = params;
  const validCompanyId = params.companyId;
  const validCapabilityId = params.capabilityId;
  const key = promotedBindingKey(validCompanyId, validCapabilityId);

  // Step 2: Head missing or ineligible -> immediately unbind ONLY this capability's tracked binding
  // strictly conditioned on its bindingToken (never deleting unrelated tools by raw name).
  if (row === null) {
    const removedName = unbindCapabilityRegistration(mcpGateway, validCompanyId, validCapabilityId);
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: null,
      headCasVersion: null,
    };
  }

  const headCasVersion = parseSafeIntColumn(
    row.head_cas_version,
    'capability_head.head_cas_version',
  );

  if (!isCapabilityHeadToolRowEligible(row)) {
    const removedName = unbindCapabilityRegistration(
      mcpGateway,
      validCompanyId,
      validCapabilityId,
      undefined,
      headCasVersion,
    );
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: row.active_version_id,
      headCasVersion,
    };
  }

  const activeVersionId = row.active_version_id!;

  // If caller asked to reconcile a specific version that has already been superseded by a newer head,
  // evict any strictly older stale binding without disturbing a newer head registration.
  if (
    expectedCapabilityVersionId !== undefined &&
    activeVersionId !== expectedCapabilityVersionId
  ) {
    const removedName = unbindCapabilityRegistration(
      mcpGateway,
      validCompanyId,
      validCapabilityId,
      undefined,
      headCasVersion - 1,
    );
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: activeVersionId,
      headCasVersion,
    };
  }

  // Step 3: Strict F-006 artifact authority + trusted same-tenant R&D proposal provenance check.
  const candidate = resolvePromotedToolRegistrationCandidate(row);
  if (candidate === null || row.has_verified_provenance !== true) {
    const removedName = unbindCapabilityRegistration(
      mcpGateway,
      validCompanyId,
      validCapabilityId,
      undefined,
      headCasVersion,
    );
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: activeVersionId,
      headCasVersion,
    };
  }

  // Step 4: Fast-path ONLY if tracked binding matches exact (version, head_cas_version, toolName)
  // AND the live company-scoped gateway entry still holds this exact bindingToken (F-003).
  const existingTracked = PROMOTED_TOOL_BINDINGS.get(mcpGateway)?.get(key);
  if (
    existingTracked !== undefined &&
    existingTracked.capabilityVersionId === activeVersionId &&
    existingTracked.headCasVersion === headCasVersion &&
    existingTracked.toolName === candidate.toolName &&
    mcpGateway.getCompanyToolBindingToken(validCompanyId, candidate.toolName) ===
      existingTracked.bindingToken
  ) {
    return {
      registeredToolName: candidate.toolName,
      unregisteredToolName: null,
      capabilityVersionId: activeVersionId,
      headCasVersion,
    };
  }

  // Step 5: Verify artifact bytes on disk before mounting.
  try {
    await artifactStore.readVerified(candidate.scriptStorageRef, candidate.scriptContentHash);
  } catch {
    const removedName = unbindCapabilityRegistration(
      mcpGateway,
      validCompanyId,
      validCapabilityId,
      undefined,
      headCasVersion,
    );
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: activeVersionId,
      headCasVersion,
    };
  }

  // Step 6: Post-verification authoritative head CAS fence (F-004).
  // Re-query authoritative DB state immediately after readVerified resolves; refuse to mount if
  // the capability head was quarantined, disabled, superseded, or lost provenance in flight.
  const postVerifyRow = await loadCapabilityHeadToolRow(pool, validCompanyId, validCapabilityId);
  if (postVerifyRow === null) {
    const removedName = unbindCapabilityRegistration(mcpGateway, validCompanyId, validCapabilityId);
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: null,
      headCasVersion: null,
    };
  }

  const postVerifyCasVersion = parseSafeIntColumn(
    postVerifyRow.head_cas_version,
    'capability_head.head_cas_version',
  );
  const postVerifyEligible = isCapabilityHeadToolRowEligible(postVerifyRow);

  if (
    !postVerifyEligible ||
    postVerifyRow.active_version_id !== activeVersionId ||
    postVerifyCasVersion !== headCasVersion ||
    postVerifyRow.artifact_ref !== candidate.scriptStorageRef ||
    postVerifyRow.content_hash !== candidate.scriptContentHash ||
    postVerifyRow.has_verified_provenance !== true
  ) {
    const removedName =
      !postVerifyEligible || postVerifyRow.has_verified_provenance !== true
        ? unbindCapabilityRegistration(
            mcpGateway,
            validCompanyId,
            validCapabilityId,
            undefined,
            postVerifyCasVersion,
          )
        : unbindCapabilityRegistration(
            mcpGateway,
            validCompanyId,
            validCapabilityId,
            undefined,
            postVerifyCasVersion - 1,
          );
    return {
      registeredToolName: null,
      unregisteredToolName: removedName,
      capabilityVersionId: postVerifyRow.active_version_id,
      headCasVersion: postVerifyCasVersion,
    };
  }

  // Step 7: Construct promoted sandboxed MCP tool with a unique bindingToken and a post-readVerified
  // dispatch-boundary DB fence (F-004) strictly serialized against quarantine BEFORE sandboxRunner.run.
  const bindingToken = randomUUID();
  const wrappedTool = createPromotedSandboxedMcpTool({
    toolName: candidate.toolName,
    description: candidate.description,
    scriptStorageRef: candidate.scriptStorageRef,
    scriptContentHash: candidate.scriptContentHash,
    artifactStore,
    sandboxRunner,
    bindingToken,
    beforeSandboxRun: async ({ signal }) => {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
      const isLiveAndAuthorized = await verifyPromotedToolHeadBeforeSandboxRun(pool, {
        companyId: validCompanyId,
        capabilityId: validCapabilityId,
        activeVersionId,
        headCasVersion,
        artifactRef: candidate.scriptStorageRef,
        contentHash: candidate.scriptContentHash,
      });
      if (!isLiveAndAuthorized) {
        unbindCapabilityRegistration(mcpGateway, validCompanyId, validCapabilityId, bindingToken);
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          `Promoted MCP tool "${candidate.toolName}" is disabled, quarantined, superseded, or lacks verified provenance`,
          {
            companyId: validCompanyId,
            capabilityId: validCapabilityId,
            capabilityVersionId: activeVersionId,
            headCasVersion,
            toolName: candidate.toolName,
          },
        );
      }
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
      }
    },
  });

  // Step 8: Monotonic CAS check, alias collision guard, token-conditioned old alias eviction (F-003),
  // mount, and track.
  const bindings = getOrCreatePromotedToolBindings(mcpGateway);
  const currentTracked = bindings.get(key);
  let replacedOldToolName: string | null = null;

  if (currentTracked !== undefined) {
    if (currentTracked.headCasVersion > headCasVersion) {
      return {
        registeredToolName: null,
        unregisteredToolName: null,
        capabilityVersionId: currentTracked.capabilityVersionId,
        headCasVersion: currentTracked.headCasVersion,
      };
    }
    if (
      currentTracked.headCasVersion === headCasVersion &&
      currentTracked.capabilityVersionId === activeVersionId &&
      currentTracked.toolName === candidate.toolName &&
      mcpGateway.getCompanyToolBindingToken(validCompanyId, candidate.toolName) ===
        currentTracked.bindingToken
    ) {
      return {
        registeredToolName: currentTracked.toolName,
        unregisteredToolName: null,
        capabilityVersionId: currentTracked.capabilityVersionId,
        headCasVersion: currentTracked.headCasVersion,
      };
    }
  }

  // F-003 alias collision guard: refuse to silently overwrite a company-scoped tool owned by
  // another capability or an external MCP server. Allow replacing ONLY if this exact capability
  // already owns the current bindingToken for `candidate.toolName`.
  if (mcpGateway.hasScopedCompanyTool(validCompanyId, candidate.toolName)) {
    const existingToken = mcpGateway.getCompanyToolBindingToken(
      validCompanyId,
      candidate.toolName,
    );
    const ownedByThisCapability =
      currentTracked !== undefined &&
      currentTracked.toolName === candidate.toolName &&
      existingToken === currentTracked.bindingToken;
    if (!ownedByThisCapability) {
      const removedObsolete = unbindCapabilityRegistration(
        mcpGateway,
        validCompanyId,
        validCapabilityId,
        undefined,
        headCasVersion,
      );
      return {
        registeredToolName: null,
        unregisteredToolName: removedObsolete,
        capabilityVersionId: activeVersionId,
        headCasVersion,
      };
    }
  }

  if (currentTracked !== undefined && currentTracked.toolName !== candidate.toolName) {
    if (
      mcpGateway.unregisterCompanyToolIfTokenMatches(
        validCompanyId,
        currentTracked.toolName,
        currentTracked.bindingToken,
      )
    ) {
      replacedOldToolName = currentTracked.toolName;
    }
  }

  mcpGateway.replaceCompanyTool(validCompanyId, wrappedTool);
  bindings.set(key, {
    capabilityVersionId: activeVersionId,
    headCasVersion,
    toolName: candidate.toolName,
    bindingToken,
  });

  return {
    registeredToolName: candidate.toolName,
    unregisteredToolName: replacedOldToolName,
    capabilityVersionId: activeVersionId,
    headCasVersion,
  };
}

/**
 * Authoritative single-capability reconciler between PostgreSQL `opc.capability_head` and a
 * tenant-scoped `ManagedMcpGateway`. Enforces strict artifact authority and same-tenant DB
 * provenance (`F-006`), post-verification head CAS fencing (`F-004`), alias replacement cleanup
 * (`F-003`), and invocation-time live DB head guards (`F-005`).
 */
export async function reconcileCapabilityHeadToGateway(
  input: ReconcileCapabilityHeadToGatewayInput,
): Promise<ReconcileCapabilityHeadToGatewayResult> {
  const validCompanyId = companyId(input.companyId);
  const validCapabilityId = capabilityId(input.capabilityId);

  if (!(await hasCapabilityHeadTable(input.pool))) {
    return {
      registeredToolName: null,
      unregisteredToolName: null,
      capabilityVersionId: null,
      headCasVersion: null,
    };
  }

  const row = await loadCapabilityHeadToolRow(input.pool, validCompanyId, validCapabilityId);
  return await reconcileLoadedCapabilityHeadRowToGateway(
    {
      pool: input.pool,
      companyId: validCompanyId,
      capabilityId: validCapabilityId,
      mcpGateway: input.mcpGateway,
      artifactStore: input.artifactStore,
      sandboxRunner: input.sandboxRunner,
      ...(input.expectedCapabilityVersionId !== undefined
        ? { expectedCapabilityVersionId: input.expectedCapabilityVersionId }
        : {}),
    },
    row,
  );
}

/**
 * Fast per-company reconciler for live HTTP/worker MCP discovery reads.
 * Queries `opc.capability_head` for `companyId`, unbinds any tracked capabilities that are no
 * longer eligible, and reconciles every eligible `Tool` head using the fast-path `head_cas_version`
 * match when unchanged (zero redundant disk I/O).
 */
export async function reconcileCompanyPromotedToolsFromDb(
  input: ReconcileCompanyPromotedToolsInput,
): Promise<ReconcileCompanyPromotedToolsResult> {
  const validCompanyId = companyId(input.companyId);

  if (!(await hasCapabilityHeadTable(input.pool))) {
    return { activeTools: [], unregisteredToolNames: [], skippedCount: 0 };
  }

  const queryRes = await input.pool.query<RawCapabilityHeadToolRow>(
    `SELECT ${CAPABILITY_HEAD_TOOL_SELECT_COLUMNS}
     FROM opc.capability_head ch
     JOIN opc.capability_identity ci
       ON ci.company_id = ch.company_id
      AND ci.id = ch.capability_id
     JOIN opc.capability_version cv
       ON cv.company_id = ch.company_id
      AND cv.id = ch.active_version_id
     WHERE ch.company_id = $1
       AND ch.enabled = true
       AND ch.quarantined = false
       AND cv.kind = 'Tool'
       AND cv.status IN ('ACTIVE', 'CANARY')
     ORDER BY ch.capability_id ASC`,
    [validCompanyId],
  );

  const eligibleCapabilityIds = new Set<string>();
  for (const row of queryRes.rows) {
    eligibleCapabilityIds.add(capabilityId(row.capability_id));
  }

  const unregisteredToolNames: string[] = [];
  const seenUnregistered = new Set<string>();
  const recordUnregistered = (name: string | null): void => {
    if (name !== null && !seenUnregistered.has(name)) {
      seenUnregistered.add(name);
      unregisteredToolNames.push(name);
    }
  };

  // Reconcile any previously tracked capabilities for this company no longer present in the
  // eligible snapshot (re-checking DB per capability so concurrent fresh publishes are preserved).
  const existingBindings = PROMOTED_TOOL_BINDINGS.get(input.mcpGateway);
  if (existingBindings !== undefined) {
    const companyPrefix = `${validCompanyId}::`;
    const staleCapIds: CapabilityId[] = [];
    for (const key of existingBindings.keys()) {
      if (key.startsWith(companyPrefix)) {
        const trackedCapId = capabilityId(key.slice(companyPrefix.length));
        if (!eligibleCapabilityIds.has(trackedCapId)) {
          staleCapIds.push(trackedCapId);
        }
      }
    }
    for (const staleCapId of staleCapIds) {
      const reconciledStale = await reconcileCapabilityHeadToGateway({
        pool: input.pool,
        companyId: validCompanyId,
        capabilityId: staleCapId,
        mcpGateway: input.mcpGateway,
        artifactStore: input.artifactStore,
        sandboxRunner: input.sandboxRunner,
      });
      recordUnregistered(reconciledStale.unregisteredToolName);
    }
  }

  const activeTools: {
    readonly companyId: CompanyId;
    readonly capabilityId: string;
    readonly capabilityVersionId: string;
    readonly toolName: string;
  }[] = [];
  let skippedCount = 0;

  for (const row of queryRes.rows) {
    const rowCapId = capabilityId(row.capability_id);
    const reconciled = await reconcileLoadedCapabilityHeadRowToGateway(
      {
        pool: input.pool,
        companyId: validCompanyId,
        capabilityId: rowCapId,
        mcpGateway: input.mcpGateway,
        artifactStore: input.artifactStore,
        sandboxRunner: input.sandboxRunner,
      },
      row,
    );
    recordUnregistered(reconciled.unregisteredToolName);
    if (reconciled.registeredToolName !== null && reconciled.capabilityVersionId !== null) {
      activeTools.push({
        companyId: validCompanyId,
        capabilityId: row.capability_id,
        capabilityVersionId: reconciled.capabilityVersionId,
        toolName: reconciled.registeredToolName,
      });
    } else {
      skippedCount += 1;
    }
  }

  return {
    activeTools,
    unregisteredToolNames,
    skippedCount,
  };
}

/**
 * Hydrates all enabled, unquarantined `Tool` capabilities (`ACTIVE` or `CANARY`) from PostgreSQL
 * into tenant-scoped `ManagedMcpGateway` registries on startup or recovery.
 * Fails closed per tool: corrupted, unproven, or missing artifacts are skipped rather than crashing startup.
 */
export async function hydratePromotedToolsFromDb(
  input: HydratePromotedToolsInput,
): Promise<HydratePromotedToolsResult> {
  const scopedCompanyId = input.companyId !== undefined ? companyId(input.companyId) : undefined;

  if (scopedCompanyId !== undefined) {
    const reconciled = await reconcileCompanyPromotedToolsFromDb({
      pool: input.pool,
      companyId: scopedCompanyId,
      mcpGateway: input.mcpGateway,
      artifactStore: input.artifactStore,
      sandboxRunner: input.sandboxRunner,
    });
    return {
      hydratedCount: reconciled.activeTools.length,
      hydratedTools: reconciled.activeTools,
      skippedCount: reconciled.skippedCount,
    };
  }

  if (!(await hasCapabilityHeadTable(input.pool))) {
    return { hydratedCount: 0, hydratedTools: [], skippedCount: 0 };
  }

  const queryRes = await input.pool.query<RawCapabilityHeadToolRow>(
    `SELECT ${CAPABILITY_HEAD_TOOL_SELECT_COLUMNS}
     FROM opc.capability_head ch
     JOIN opc.capability_identity ci
       ON ci.company_id = ch.company_id
      AND ci.id = ch.capability_id
     JOIN opc.capability_version cv
       ON cv.company_id = ch.company_id
      AND cv.id = ch.active_version_id
     WHERE ch.enabled = true
       AND ch.quarantined = false
       AND cv.kind = 'Tool'
       AND cv.status IN ('ACTIVE', 'CANARY')
     ORDER BY ch.company_id ASC, ch.capability_id ASC`,
  );

  const eligibleKeys = new Set<string>();
  for (const row of queryRes.rows) {
    eligibleKeys.add(promotedBindingKey(companyId(row.company_id), capabilityId(row.capability_id)));
  }

  const existingBindings = PROMOTED_TOOL_BINDINGS.get(input.mcpGateway);
  if (existingBindings !== undefined) {
    const stalePairs: { readonly compId: CompanyId; readonly capId: CapabilityId }[] = [];
    for (const key of existingBindings.keys()) {
      if (!eligibleKeys.has(key)) {
        const sepIdx = key.indexOf('::');
        if (sepIdx > 0) {
          stalePairs.push({
            compId: companyId(key.slice(0, sepIdx)),
            capId: capabilityId(key.slice(sepIdx + 2)),
          });
        }
      }
    }
    for (const pair of stalePairs) {
      await reconcileCapabilityHeadToGateway({
        pool: input.pool,
        companyId: pair.compId,
        capabilityId: pair.capId,
        mcpGateway: input.mcpGateway,
        artifactStore: input.artifactStore,
        sandboxRunner: input.sandboxRunner,
      });
    }
  }

  const hydratedTools: {
    readonly companyId: CompanyId;
    readonly capabilityId: string;
    readonly capabilityVersionId: string;
    readonly toolName: string;
  }[] = [];
  let skippedCount = 0;

  for (const row of queryRes.rows) {
    const rowCompanyId = companyId(row.company_id);
    const rowCapabilityId = capabilityId(row.capability_id);
    const reconciled = await reconcileLoadedCapabilityHeadRowToGateway(
      {
        pool: input.pool,
        companyId: rowCompanyId,
        capabilityId: rowCapabilityId,
        mcpGateway: input.mcpGateway,
        artifactStore: input.artifactStore,
        sandboxRunner: input.sandboxRunner,
      },
      row,
    );
    if (reconciled.registeredToolName !== null && reconciled.capabilityVersionId !== null) {
      hydratedTools.push({
        companyId: rowCompanyId,
        capabilityId: row.capability_id,
        capabilityVersionId: reconciled.capabilityVersionId,
        toolName: reconciled.registeredToolName,
      });
    } else {
      skippedCount += 1;
    }
  }

  return {
    hydratedCount: hydratedTools.length,
    hydratedTools,
    skippedCount,
  };
}

/**
 * Post-commit companion helper to `publishCapability` / `transitionCapabilityVersion`
 * (must be called outside any DB transaction). Reconciles the committed `opc.capability_head`
 * into the tenant-scoped `ManagedMcpGateway` with full provenance, CAS fencing, alias cleanup,
 * and invocation-time live DB head guards.
 */
export async function syncPublishedToolCapabilityToGateway(
  input: SyncPublishedToolCapabilityInput,
): Promise<SyncPublishedToolCapabilityResult> {
  const validCompanyId = companyId(input.companyId);
  const validCapabilityId = capabilityId(input.capabilityId);
  const validVersionId = assertNonEmptyText(input.capabilityVersionId, 'capabilityVersionId');
  if (!UUID_PATTERN.test(validVersionId)) {
    throw new OpcError('VALIDATION_ERROR', 'capabilityVersionId must be a valid UUID', {
      capabilityVersionId: input.capabilityVersionId,
    });
  }

  const reconciled = await reconcileCapabilityHeadToGateway({
    pool: input.pool,
    companyId: validCompanyId,
    capabilityId: validCapabilityId,
    expectedCapabilityVersionId: validVersionId,
    mcpGateway: input.mcpGateway,
    artifactStore: input.artifactStore,
    sandboxRunner: input.sandboxRunner,
  });
  return { registeredToolName: reconciled.registeredToolName };
}
