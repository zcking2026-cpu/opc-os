import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_MAX_LINEAGE_NODES,
  DEFAULT_RRF_K,
  EPISTEMIC_TYPES,
  LINEAGE_RELATIONS,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  assertMemoryStatusTransition,
  fuseHybridRrf,
  selectVisibleMemoryRevisions,
  validateLineageTraversal,
  type BiTemporalMemoryRevisionSnapshot,
  type EpistemicType,
  type EvaluationVerdict,
  type LineageEdgeSnapshot,
  type LineageRelation,
  type MemoryKind,
  type MemoryStatus,
} from '@opc/domain';
import {
  buildSafeTsQueryString,
  formatPgVectorLiteral,
  normalizeBilingualLexicalText,
  type EmbeddingProviderPort,
} from '@opc/gateway';
import {
  CommandBus,
  assertNonEmptyText,
  assertPositiveSafeInt,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  type CommandExecutionResult,
  type CommandOutboxEventInput,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
  type TrustedActorSnapshot,
} from '@opc/kernel';
import {
  OpcError,
  canonicalizeJson,
  capabilityId,
  companyId,
  lineageEdgeId,
  memoryConflictId,
  memoryId,
  memoryRevocationId,
  memoryVerificationId,
  orgId,
  principalId,
  type CapabilityId,
  type CompanyId,
  type LineageEdgeId,
  type MemoryConflictId,
  type MemoryId,
  type MemoryRevocationId,
  type MemoryVerificationId,
  type OrgId,
  type PrincipalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const UUID_STRING_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRICT_ISO_WITH_TZ_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PREFIXED_ASSET_REF_PATTERN = /^(memory|capability|capability_version):([0-9a-f-]+)$/i;
const MEMORY_PREFIX = 'memory:';
const CAPABILITY_PREFIX = 'capability:';
const CAPABILITY_VERSION_PREFIX = 'capability_version:';

const MEMORY_KIND_SET: ReadonlySet<string> = new Set(MEMORY_KINDS);
const EPISTEMIC_TYPE_SET: ReadonlySet<string> = new Set(EPISTEMIC_TYPES);
const MEMORY_STATUS_SET: ReadonlySet<string> = new Set(MEMORY_STATUSES);
const LINEAGE_RELATION_SET: ReadonlySet<string> = new Set(LINEAGE_RELATIONS);
const VERIFICATION_VERDICT_SET: ReadonlySet<string> = new Set(['PASS', 'FAIL', 'UNKNOWN']);
const LOSING_CONFLICT_STATUS_SET: ReadonlySet<string> = new Set(['ARCHIVED', 'INVALIDATED']);
const TERMINAL_CAPABILITY_STATUSES: ReadonlySet<string> = new Set([
  'REJECTED',
  'RETIRED',
  'QUARANTINED',
]);

const MEMORY_REVISION_SELECT_FIELDS = `
  mr.company_id,
  mr.id AS revision_id,
  mr.memory_id,
  mi.owner_principal_id,
  mi.org_id,
  mi.scope_ref,
  mi.fact_key,
  mi.purpose,
  mr.version,
  mr.previous_version,
  mr.kind,
  mr.epistemic_type,
  mr.status,
  mr.title,
  mr.content_text,
  mr.content_ref,
  mr.content_hash,
  mr.source_ref,
  mr.rights_ref,
  mr.proposer_principal_id,
  mr.evidence_refs_json,
  to_char(mr.valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS valid_from_iso,
  CASE
    WHEN mr.valid_until IS NULL THEN NULL
    ELSE to_char(mr.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  END AS valid_until_iso,
  to_char(mr.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at_iso,
  mr.verification_id,
  mr.verified_version,
  mr.embedding_index_version
`;

export interface MemoryRevisionView {
  readonly memoryId: MemoryId;
  readonly revisionId: string;
  readonly companyId: CompanyId;
  readonly ownerPrincipalId: PrincipalId;
  readonly orgId: OrgId | null;
  readonly scopeRef: string;
  readonly factKey: string | null;
  readonly purpose: string;
  readonly version: number;
  readonly previousVersion: number | null;
  readonly kind: MemoryKind;
  readonly epistemicType: EpistemicType;
  readonly status: MemoryStatus;
  readonly title: string;
  readonly contentText: string;
  readonly contentRef: string | null;
  readonly contentHash: string;
  readonly sourceRef: string;
  readonly rightsRef: string;
  readonly proposerPrincipalId: PrincipalId;
  readonly evidenceRefs: readonly string[];
  readonly validFromIso: string;
  readonly validUntilIso: string | null;
  readonly recordedAtIso: string;
  readonly verificationId: MemoryVerificationId | null;
  readonly verifiedVersion: number | null;
  readonly embeddingIndexVersion: string;
}

export interface MemoryHeadSummary {
  readonly currentVersion: number;
  readonly latestStatus: MemoryStatus;
  readonly revocationEpoch: number;
  readonly stale: boolean;
  readonly headCasVersion: number;
  readonly updatedAtIso: string;
}

export interface MemoryVerificationView {
  readonly verificationId: MemoryVerificationId;
  readonly companyId: CompanyId;
  readonly memoryId: MemoryId;
  readonly verifiedVersion: number;
  readonly proposerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
  readonly verdict: EvaluationVerdict;
  readonly evidenceRefs: readonly string[];
  readonly notes: string;
  readonly createdAtIso: string;
}

export interface MemoryConflictView {
  readonly conflictId: MemoryConflictId;
  readonly companyId: CompanyId;
  readonly scopeRef: string;
  readonly factKey: string;
  readonly memoryIdA: MemoryId;
  readonly memoryIdB: MemoryId;
  readonly status: 'OPEN' | 'RESOLVED';
  readonly winningMemoryId: MemoryId | null;
  readonly resolutionNote: string | null;
  readonly resolvedByPrincipalId: PrincipalId | null;
  readonly resolvedAtIso: string | null;
  readonly createdAtIso: string;
}

export interface LineageEdgeView {
  readonly edgeId: LineageEdgeId;
  readonly companyId: CompanyId;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relation: LineageRelation;
  readonly createdByPrincipalId: PrincipalId;
  readonly metadata: Record<string, unknown>;
  readonly createdAtIso: string;
}

export interface ProposeMemoryInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly memoryId?: MemoryId;
  readonly orgId?: OrgId | null;
  readonly scopeRef: string;
  readonly factKey?: string | null;
  readonly purpose: string;
  readonly rightsRef: string;
  readonly kind: MemoryKind;
  readonly epistemicType: EpistemicType;
  readonly title: string;
  readonly contentText: string;
  readonly contentRef?: string | null;
  readonly sourceRef: string;
  readonly evidenceRefs?: readonly string[];
  readonly validFromIso?: string;
  readonly validUntilIso?: string | null;
}

export interface ProposeMemoryResult {
  readonly memory: MemoryRevisionView;
  readonly head: MemoryHeadSummary;
  readonly createdNewIdentity: boolean;
}

export interface VerifyMemoryInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly memoryId: MemoryId;
  readonly version?: number;
  readonly verdict: EvaluationVerdict;
  readonly evidenceRefs?: readonly string[];
  readonly notes?: string;
}

export interface VerifyMemoryResult {
  readonly verification: MemoryVerificationView;
  readonly memory: MemoryRevisionView;
  readonly head: MemoryHeadSummary;
}

export interface PromoteMemoryInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly memoryId: MemoryId;
  readonly expectedVersion?: number;
}

export interface PromoteMemoryResult {
  readonly memory: MemoryRevisionView;
  readonly head: MemoryHeadSummary;
  readonly conflictsDetected: readonly MemoryConflictView[];
}

export interface ResolveMemoryConflictInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly conflictId: MemoryConflictId;
  readonly winningMemoryId?: MemoryId | null;
  readonly resolutionNote?: string;
  readonly supersedeLosing?: boolean;
  readonly losingStatus?: 'ARCHIVED' | 'INVALIDATED';
}

export interface ResolveMemoryConflictResult {
  readonly conflict: MemoryConflictView;
  readonly supersededMemory: MemoryRevisionView | null;
  readonly supersedesEdge: LineageEdgeView | null;
}

export interface AddLineageEdgeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relation: LineageRelation;
  readonly metadata?: Record<string, unknown>;
}

export interface RevokeMemoryOrSourceInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly memoryId?: MemoryId;
  readonly sourceRef?: string;
  readonly reason: string;
  readonly maxLineageNodes?: number;
  readonly onDisabled?: (disabledToolNames: readonly string[]) => void;
}

export interface RevokeMemoryOrSourceResult {
  readonly revocationId: MemoryRevocationId;
  readonly companyId: CompanyId;
  readonly targetRef: string;
  readonly memoryId: MemoryId | null;
  readonly sourceRef: string | null;
  readonly revocationEpoch: number;
  readonly impactComplete: boolean;
  readonly overflowQuarantined: boolean;
  readonly impactedCount: number;
  readonly impactedRefs: readonly string[];
  readonly invalidatedMemoryIds: readonly MemoryId[];
  readonly quarantinedCapabilityIds: readonly CapabilityId[];
  readonly quarantinedCapabilityVersionIds: readonly string[];
  readonly disabledToolNames: readonly string[];
  readonly stalePromotedMemoryCount: number;
  readonly createdAtIso: string;
}

export interface QueryBiTemporalMemoryInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly asKnownAtIso?: string;
  readonly effectiveAtIso?: string;
  readonly scopeRef?: string;
  readonly factKey?: string;
  readonly purpose?: string;
  readonly rightsRef?: string;
  readonly kind?: MemoryKind;
  readonly includeOpenConflicts?: boolean;
  readonly limit?: number;
}

export interface QueryBiTemporalMemoryResult {
  readonly asKnownAtIso: string;
  readonly effectiveAtIso: string;
  readonly memories: readonly MemoryRevisionView[];
  readonly openConflicts: readonly MemoryConflictView[];
}

export interface QueryHybridRagInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly queryText: string;
  readonly asKnownAtIso?: string;
  readonly effectiveAtIso?: string;
  readonly scopeRef?: string;
  readonly factKey?: string;
  readonly purpose?: string;
  readonly rightsRef?: string;
  readonly kind?: MemoryKind;
  readonly limit?: number;
  readonly candidateLimit?: number;
  readonly rrfK?: number | undefined;
}

export interface HybridRagHit {
  readonly rank: number;
  readonly denseRank: number | null;
  readonly lexicalRank: number | null;
  readonly denseDistance: number | null;
  readonly lexicalScore: number | null;
  readonly rrfScoreNum: string;
  readonly rrfScoreDen: string;
  readonly rrfScore: number;
  readonly memory: MemoryRevisionView;
}

export interface QueryHybridRagResult {
  readonly queryText: string;
  readonly indexVersion: string;
  readonly asKnownAtIso: string;
  readonly effectiveAtIso: string;
  readonly hits: readonly HybridRagHit[];
}

export interface ListMemoriesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly scopeRef?: string;
  readonly factKey?: string;
  readonly purpose?: string;
  readonly rightsRef?: string;
  readonly kind?: MemoryKind;
  readonly epistemicType?: EpistemicType;
  readonly status?: MemoryStatus;
  readonly stale?: boolean;
  readonly limit?: number;
}

export interface MemoryListEntryView {
  readonly memory: MemoryRevisionView;
  readonly head: MemoryHeadSummary;
}

export interface ListMemoryConflictsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: 'OPEN' | 'RESOLVED';
  readonly scopeRef?: string;
  readonly factKey?: string;
  readonly limit?: number;
}

interface RawMemoryIdentityRow {
  readonly company_id: string;
  readonly id: string;
  readonly owner_principal_id: string;
  readonly org_id: string | null;
  readonly scope_ref: string;
  readonly fact_key: string | null;
  readonly purpose: string;
  readonly rights_ref: string;
}

interface RawMemoryRevisionRow {
  readonly company_id: string;
  readonly revision_id: string;
  readonly memory_id: string;
  readonly owner_principal_id: string;
  readonly org_id: string | null;
  readonly scope_ref: string;
  readonly fact_key: string | null;
  readonly purpose: string;
  readonly version: string | number;
  readonly previous_version: string | number | null;
  readonly kind: MemoryKind;
  readonly epistemic_type: EpistemicType;
  readonly status: MemoryStatus;
  readonly title: string;
  readonly content_text: string;
  readonly content_ref: string | null;
  readonly content_hash: string;
  readonly source_ref: string;
  readonly rights_ref: string;
  readonly proposer_principal_id: string;
  readonly evidence_refs_json: unknown;
  readonly valid_from_iso: string;
  readonly valid_until_iso: string | null;
  readonly recorded_at_iso: string;
  readonly verification_id: string | null;
  readonly verified_version: string | number | null;
  readonly embedding_index_version: string;
}

interface RawMemoryHeadRow {
  readonly company_id: string;
  readonly memory_id: string;
  readonly current_version: string | number;
  readonly latest_status: MemoryStatus;
  readonly revocation_epoch: string | number;
  readonly stale: boolean;
  readonly head_cas_version: string | number;
  readonly updated_at: Date | string;
}

interface RawMemoryVerificationRow {
  readonly company_id: string;
  readonly id: string;
  readonly memory_id: string;
  readonly verified_version: string | number;
  readonly proposer_principal_id: string;
  readonly reviewer_principal_id: string;
  readonly verdict: EvaluationVerdict;
  readonly evidence_refs_json: unknown;
  readonly notes: string;
  readonly created_at: Date | string;
}

interface RawMemoryConflictRow {
  readonly company_id: string;
  readonly id: string;
  readonly scope_ref: string;
  readonly fact_key: string;
  readonly memory_id_a: string;
  readonly memory_id_b: string;
  readonly status: 'OPEN' | 'RESOLVED';
  readonly winning_memory_id: string | null;
  readonly resolution_note: string | null;
  readonly resolved_by_principal_id: string | null;
  readonly resolved_at: Date | string | null;
  readonly created_at: Date | string;
}

interface RawLineageEdgeRow {
  readonly company_id: string;
  readonly id: string;
  readonly source_ref: string;
  readonly target_ref: string;
  readonly relation: LineageRelation;
  readonly created_by_principal_id: string;
  readonly metadata_json: unknown;
  readonly created_at: Date | string;
}

interface RawCapabilityVersionQuarantineRow {
  readonly id: string;
  readonly capability_id: string;
  readonly version: string | number;
  readonly status: string;
  readonly spec_json: unknown;
  readonly last_evaluation_id: string | null;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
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

function normalizeOptionalNonEmptyText(
  value: string | null | undefined,
  field: string,
): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  return assertNonEmptyText(value, field);
}

function normalizeEvidenceRefs(values: readonly string[] | undefined): readonly string[] {
  if (values === undefined) {
    return [];
  }
  if (!Array.isArray(values)) {
    throw new OpcError('VALIDATION_ERROR', 'evidenceRefs must be an array of strings');
  }
  return values.map((entry, idx) => {
    if (typeof entry !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `evidenceRefs[${idx}] must be a non-empty string`);
    }
    return assertNonEmptyText(entry, `evidenceRefs[${idx}]`);
  });
}

function parseIsoTimestamp(
  raw: string,
  field: string,
): { readonly iso: string; readonly ms: number } {
  const trimmed = assertNonEmptyText(raw, field);
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid non-negative ISO timestamp`, {
      field,
      value: raw,
    });
  }
  const iso = STRICT_ISO_WITH_TZ_PATTERN.test(trimmed) ? trimmed : new Date(ms).toISOString();
  return { iso, ms };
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

function assertValidEnum<T extends string>(
  value: string,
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

function mapMemoryRevisionRow(row: RawMemoryRevisionRow): MemoryRevisionView {
  const validFrom = parseIsoTimestamp(row.valid_from_iso, 'memory_revision.valid_from');
  const validUntil =
    row.valid_until_iso !== null
      ? parseIsoTimestamp(row.valid_until_iso, 'memory_revision.valid_until')
      : null;
  const recordedAt = parseIsoTimestamp(row.recorded_at_iso, 'memory_revision.recorded_at');

  return {
    memoryId: memoryId(row.memory_id),
    revisionId: row.revision_id,
    companyId: companyId(row.company_id),
    ownerPrincipalId: principalId(row.owner_principal_id),
    orgId: row.org_id !== null ? orgId(row.org_id) : null,
    scopeRef: row.scope_ref,
    factKey: row.fact_key,
    purpose: row.purpose,
    version: parseSafeIntColumn(row.version, 'memory_revision.version'),
    previousVersion:
      row.previous_version !== null
        ? parseSafeIntColumn(row.previous_version, 'memory_revision.previous_version')
        : null,
    kind: row.kind,
    epistemicType: row.epistemic_type,
    status: row.status,
    title: row.title,
    contentText: row.content_text,
    contentRef: row.content_ref,
    contentHash: row.content_hash,
    sourceRef: row.source_ref,
    rightsRef: row.rights_ref,
    proposerPrincipalId: principalId(row.proposer_principal_id),
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json),
    validFromIso: validFrom.iso,
    validUntilIso: validUntil !== null ? validUntil.iso : null,
    recordedAtIso: recordedAt.iso,
    verificationId:
      row.verification_id !== null ? memoryVerificationId(row.verification_id) : null,
    verifiedVersion:
      row.verified_version !== null
        ? parseSafeIntColumn(row.verified_version, 'memory_revision.verified_version')
        : null,
    embeddingIndexVersion: row.embedding_index_version,
  };
}

function mapMemoryHeadRow(row: RawMemoryHeadRow): MemoryHeadSummary {
  return {
    currentVersion: parseSafeIntColumn(row.current_version, 'memory_head.current_version'),
    latestStatus: row.latest_status,
    revocationEpoch: parseSafeIntColumn(row.revocation_epoch, 'memory_head.revocation_epoch'),
    stale: row.stale,
    headCasVersion: parseSafeIntColumn(row.head_cas_version, 'memory_head.head_cas_version'),
    updatedAtIso: parseTimestampColumn(row.updated_at, 'memory_head.updated_at').iso,
  };
}

function mapMemoryVerificationRow(row: RawMemoryVerificationRow): MemoryVerificationView {
  return {
    verificationId: memoryVerificationId(row.id),
    companyId: companyId(row.company_id),
    memoryId: memoryId(row.memory_id),
    verifiedVersion: parseSafeIntColumn(
      row.verified_version,
      'memory_verification.verified_version',
    ),
    proposerPrincipalId: principalId(row.proposer_principal_id),
    reviewerPrincipalId: principalId(row.reviewer_principal_id),
    verdict: row.verdict,
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json),
    notes: row.notes,
    createdAtIso: parseTimestampColumn(row.created_at, 'memory_verification.created_at').iso,
  };
}

function mapMemoryConflictRow(row: RawMemoryConflictRow): MemoryConflictView {
  return {
    conflictId: memoryConflictId(row.id),
    companyId: companyId(row.company_id),
    scopeRef: row.scope_ref,
    factKey: row.fact_key,
    memoryIdA: memoryId(row.memory_id_a),
    memoryIdB: memoryId(row.memory_id_b),
    status: row.status,
    winningMemoryId:
      row.winning_memory_id !== null ? memoryId(row.winning_memory_id) : null,
    resolutionNote: row.resolution_note,
    resolvedByPrincipalId:
      row.resolved_by_principal_id !== null ? principalId(row.resolved_by_principal_id) : null,
    resolvedAtIso:
      row.resolved_at !== null
        ? parseTimestampColumn(row.resolved_at, 'memory_conflict.resolved_at').iso
        : null,
    createdAtIso: parseTimestampColumn(row.created_at, 'memory_conflict.created_at').iso,
  };
}

function mapLineageEdgeRow(row: RawLineageEdgeRow): LineageEdgeView {
  return {
    edgeId: lineageEdgeId(row.id),
    companyId: companyId(row.company_id),
    sourceRef: row.source_ref,
    targetRef: row.target_ref,
    relation: row.relation,
    createdByPrincipalId: principalId(row.created_by_principal_id),
    metadata: parseJsonRecord(row.metadata_json),
    createdAtIso: parseTimestampColumn(row.created_at, 'asset_lineage_edge.created_at').iso,
  };
}

/**
 * Canonical strict memory ACL predicate matching `memory_identity` ownership,
 * `memory.read_all`/`audit.read_all`, org shared scopes (`org:*` / `company:shared`),
 * and scoped `memory.read` grants.
 */
function buildMemoryAclSql(
  alias: string,
  companyParam = '$1',
  actorIdParam = '$2',
  actorOrgIdParam = '$3',
  nowParam = '$4',
): string {
  return `(
    ${alias}.owner_principal_id = ${actorIdParam}
    OR ${alias}.scope_ref = 'company:shared'
    OR EXISTS (
      SELECT 1
      FROM opc.grant_record gr
      WHERE gr.company_id = ${companyParam}
        AND gr.principal_id = ${actorIdParam}
        AND gr.revoked_at IS NULL
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowParam}::timestamptz)
        AND gr.permission IN ('memory.read_all', 'audit.read_all')
    )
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
        AND gr.permission = 'memory.read'
        AND (gr.scope_ref IS NULL OR gr.scope_ref = ${alias}.scope_ref)
        AND (gr.purpose IS NULL OR gr.purpose = ${alias}.purpose)
    )
  )`;
}

async function isPrivilegedMemoryWriterInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  actor: TrustedActorSnapshot,
  nowIso: string,
): Promise<boolean> {
  if (actor.kind === 'agent') {
    return false;
  }
  const grantRes = await client.query<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM opc.grant_record gr
     WHERE gr.company_id = $1
       AND gr.principal_id = $2
       AND gr.revoked_at IS NULL
       AND (gr.expires_at IS NULL OR gr.expires_at > $3::timestamptz)
       AND gr.permission IN ('capability.publish', 'memory.write_all')
     LIMIT 1`,
    [targetCompanyId, actor.principalId, nowIso],
  );
  return grantRes.rows.length > 0;
}

async function hasActiveRevocationInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  params: {
    readonly memoryId?: MemoryId | null;
    readonly sourceRef?: string | null;
  },
): Promise<boolean> {
  const targetMemoryId = params.memoryId ?? null;
  const targetSourceRef = params.sourceRef ?? null;
  const memoryRefTag = targetMemoryId !== null ? `${MEMORY_PREFIX}${targetMemoryId}` : null;

  const revocRes = await client.query<{ readonly id: string }>(
    `SELECT r.id
     FROM opc.memory_revocation r
     WHERE r.company_id = $1
       AND (
         (
           $2::uuid IS NOT NULL
           AND (
             r.memory_id = $2::uuid
             OR r.impacted_refs_json ? $3::text
             OR EXISTS (
               SELECT 1
               FROM opc.memory_revision mr
               WHERE mr.company_id = $1
                 AND mr.memory_id = $2::uuid
                 AND mr.source_ref = r.source_ref
             )
           )
         )
         OR ($4::text IS NOT NULL AND r.source_ref = $4::text)
       )
     LIMIT 1`,
    [targetCompanyId, targetMemoryId, memoryRefTag, targetSourceRef],
  );
  return revocRes.rows.length > 0;
}

function isoToEpochMicros(iso: string, field: string): bigint {
  const ms = parseIsoTimestamp(iso, field).ms;
  const fracMatch = /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(iso);
  if (fracMatch === null) {
    return BigInt(ms) * 1000n;
  }
  const padded = `${fracMatch[1]}000000`.slice(0, 6);
  const subMsMicros = Number.parseInt(padded.slice(3, 6), 10);
  return BigInt(ms) * 1000n + BigInt(subMsMicros);
}

async function resolveQueryBoundsInTx(
  client: PoolClient,
  asKnownAtIso: string | null,
  effectiveAtIso: string | null,
): Promise<{
  readonly asKnownAt: { readonly iso: string; readonly ms: number };
  readonly effectiveAt: { readonly iso: string; readonly ms: number };
}> {
  const boundsRes = await client.query<{
    readonly as_known_at_iso: string;
    readonly effective_at_iso: string;
  }>(
    `SELECT
       to_char(COALESCE($1::timestamptz, clock_timestamp()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_known_at_iso,
       to_char(COALESCE($2::timestamptz, clock_timestamp()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS effective_at_iso`,
    [asKnownAtIso, effectiveAtIso],
  );
  const row = boundsRes.rows[0]!;
  return {
    asKnownAt: parseIsoTimestamp(row.as_known_at_iso, 'asKnownAtIso'),
    effectiveAt: parseIsoTimestamp(row.effective_at_iso, 'effectiveAtIso'),
  };
}

type TenantRefTable =
  | 'opc.organization'
  | 'opc.memory_identity'
  | 'opc.memory_conflict'
  | 'opc.capability_identity'
  | 'opc.capability_version';

interface TenantRefCheck {
  readonly table: TenantRefTable;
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

function parsePrefixedAssetRefForTenantCheck(ref: string): TenantRefCheck | null {
  const match = PREFIXED_ASSET_REF_PATTERN.exec(ref);
  if (match === null) {
    return null;
  }
  const kind = match[1]?.toLowerCase();
  const idPart = match[2];
  if (idPart === undefined || !UUID_STRING_PATTERN.test(idPart)) {
    return null;
  }
  if (kind === 'memory') {
    return { table: 'opc.memory_identity', id: idPart };
  }
  if (kind === 'capability') {
    return { table: 'opc.capability_identity', id: idPart };
  }
  if (kind === 'capability_version') {
    return { table: 'opc.capability_version', id: idPart };
  }
  return null;
}

async function loadMemoryRevisionAtVersionInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetMemoryId: MemoryId,
  version: number,
): Promise<RawMemoryRevisionRow | null> {
  const res = await client.query<RawMemoryRevisionRow>(
    `SELECT ${MEMORY_REVISION_SELECT_FIELDS}
     FROM opc.memory_revision mr
     JOIN opc.memory_identity mi
       ON mi.company_id = mr.company_id
      AND mi.id = mr.memory_id
     WHERE mr.company_id = $1
       AND mr.memory_id = $2
       AND mr.version = $3`,
    [targetCompanyId, targetMemoryId, version],
  );
  return res.rows[0] ?? null;
}

async function cloneRevisionWithStatusInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly memoryId: MemoryId;
    readonly sourceVersion: number;
    readonly nextVersion: number;
    readonly status: MemoryStatus;
    readonly verificationId: string | null;
    readonly verifiedVersion: number | null;
  },
): Promise<RawMemoryRevisionRow> {
  const newRevisionId = randomUUID();
  const res = await client.query<RawMemoryRevisionRow>(
    `WITH inserted AS (
       INSERT INTO opc.memory_revision (
         company_id,
         id,
         memory_id,
         version,
         previous_version,
         kind,
         epistemic_type,
         status,
         title,
         content_text,
         content_ref,
         content_hash,
         source_ref,
         rights_ref,
         proposer_principal_id,
         evidence_refs_json,
         valid_from,
         valid_until,
         recorded_at,
         verification_id,
         verified_version,
         embedding,
         embedding_index_version,
         search_tsv
       )
       SELECT
         src.company_id,
         $4,
         src.memory_id,
         $5,
         src.version,
         src.kind,
         src.epistemic_type,
         $6,
         src.title,
         src.content_text,
         src.content_ref,
         src.content_hash,
         src.source_ref,
         src.rights_ref,
         src.proposer_principal_id,
         src.evidence_refs_json,
         src.valid_from,
         src.valid_until,
         clock_timestamp(),
         $7,
         $8,
         src.embedding,
         src.embedding_index_version,
         src.search_tsv
       FROM opc.memory_revision src
       WHERE src.company_id = $1
         AND src.memory_id = $2
         AND src.version = $3
       RETURNING *
     )
     SELECT
       mr.company_id,
       mr.id AS revision_id,
       mr.memory_id,
       mi.owner_principal_id,
       mi.org_id,
       mi.scope_ref,
       mi.fact_key,
       mi.purpose,
       mr.version,
       mr.previous_version,
       mr.kind,
       mr.epistemic_type,
       mr.status,
       mr.title,
       mr.content_text,
       mr.content_ref,
       mr.content_hash,
       mr.source_ref,
       mr.rights_ref,
       mr.proposer_principal_id,
       mr.evidence_refs_json,
       to_char(mr.valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS valid_from_iso,
       CASE
         WHEN mr.valid_until IS NULL THEN NULL
         ELSE to_char(mr.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
       END AS valid_until_iso,
       to_char(mr.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at_iso,
       mr.verification_id,
       mr.verified_version,
       mr.embedding_index_version
     FROM inserted mr
     JOIN opc.memory_identity mi
       ON mi.company_id = mr.company_id
      AND mi.id = mr.memory_id`,
    [
      params.companyId,
      params.memoryId,
      params.sourceVersion,
      newRevisionId,
      params.nextVersion,
      params.status,
      params.verificationId,
      params.verifiedVersion,
    ],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Source memory revision not found or access denied');
  }
  return row;
}

async function updateMemoryHeadCasInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly memoryId: MemoryId;
    readonly expectedCasVersion: number;
    readonly nextVersion: number;
    readonly latestStatus: MemoryStatus;
    readonly stale: boolean;
    readonly revocationEpoch: number;
  },
): Promise<RawMemoryHeadRow> {
  const res = await client.query<RawMemoryHeadRow>(
    `UPDATE opc.memory_head
     SET current_version = $4,
         latest_status = $5,
         stale = $6,
         revocation_epoch = $7,
         head_cas_version = head_cas_version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1
       AND memory_id = $2
       AND head_cas_version = $3
     RETURNING company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at`,
    [
      params.companyId,
      params.memoryId,
      params.expectedCasVersion,
      params.nextVersion,
      params.latestStatus,
      params.stale,
      params.revocationEpoch,
    ],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('CONFLICT_CAS', 'Memory head CAS update conflicted', {
      memoryId: params.memoryId,
    });
  }
  return row;
}

function toBiTemporalSnapshotForWindow(
  view: MemoryRevisionView,
  effectiveAt: { readonly iso: string; readonly ms: number },
): BiTemporalMemoryRevisionSnapshot {
  let validUntilMs =
    view.validUntilIso !== null
      ? parseIsoTimestamp(view.validUntilIso, 'validUntilIso').ms
      : null;

  if (validUntilMs !== null && view.validUntilIso !== null && validUntilMs === effectiveAt.ms) {
    const validUntilMicros = isoToEpochMicros(view.validUntilIso, 'validUntilIso');
    const effectiveAtMicros = isoToEpochMicros(effectiveAt.iso, 'effectiveAtIso');
    if (effectiveAtMicros < validUntilMicros) {
      validUntilMs = effectiveAt.ms + 1;
    }
  }

  return {
    memoryId: view.memoryId,
    version: view.version,
    status: view.status,
    epistemicType: view.epistemicType,
    validFromMs: parseIsoTimestamp(view.validFromIso, 'validFromIso').ms,
    validUntilMs,
    recordedAtMs: parseIsoTimestamp(view.recordedAtIso, 'recordedAtIso').ms,
    revoked: false,
    authorized: true,
  };
}

interface ValidatedProposeMemoryInTx {
  readonly effectiveValidFrom: { readonly iso: string; readonly ms: number };
  readonly resolvedOrgId: OrgId | null;
  readonly existingIdentity: RawMemoryIdentityRow | undefined;
  readonly nextVersion: number;
  readonly previousVersion: number | null;
  readonly existingRevocationEpoch: number;
  readonly existingCasVersion: number;
}

async function validateProposeMemoryInTx(
  tx: LockedCommandTx,
  params: {
    readonly requestedMemoryId: MemoryId | null;
    readonly requestedOrgId: OrgId | null | undefined;
    readonly scopeRef: string;
    readonly factKey: string | null;
    readonly purpose: string;
    readonly rightsRef: string;
    readonly sourceRef: string;
    readonly validFrom: { readonly iso: string; readonly ms: number } | null;
    readonly validUntil: { readonly iso: string; readonly ms: number } | null;
    readonly lockRows: boolean;
  },
): Promise<ValidatedProposeMemoryInTx> {
  const {
    requestedMemoryId,
    requestedOrgId,
    scopeRef,
    factKey,
    purpose,
    rightsRef,
    sourceRef,
    validFrom,
    validUntil,
    lockRows,
  } = params;

  const effectiveValidFrom = validFrom ?? parseIsoTimestamp(tx.nowIso, 'validFromIso');
  if (validUntil !== null && validUntil.ms <= effectiveValidFrom.ms) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'validUntilIso must be strictly greater than validFromIso',
      { validFromIso: effectiveValidFrom.iso, validUntilIso: validUntil.iso },
    );
  }

  if (requestedOrgId !== undefined && requestedOrgId !== null) {
    const orgRes = await tx.client.query<{ readonly id: string }>(
      'SELECT id FROM opc.organization WHERE company_id = $1 AND id = $2',
      [tx.companyId, requestedOrgId],
    );
    if (orgRes.rows[0] === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
    }
  }

  const resolvedOrgId = requestedOrgId === undefined ? tx.actor.orgId : requestedOrgId;
  const forUpdateClause = lockRows ? '\n         FOR UPDATE' : '';

  let existingIdentity: RawMemoryIdentityRow | undefined;
  if (requestedMemoryId !== null) {
    const existingIdentityRes = await tx.client.query<RawMemoryIdentityRow>(
      `SELECT company_id, id, owner_principal_id, org_id, scope_ref, fact_key, purpose, rights_ref
       FROM opc.memory_identity
       WHERE company_id = $1 AND id = $2${forUpdateClause}`,
      [tx.companyId, requestedMemoryId],
    );
    existingIdentity = existingIdentityRes.rows[0];
  }

  let nextVersion = 1;
  let previousVersion: number | null = null;
  let existingRevocationEpoch = 0;
  let existingCasVersion = 1;

  if (existingIdentity === undefined) {
    if (requestedOrgId !== undefined && resolvedOrgId !== tx.actor.orgId) {
      const privileged = await isPrivilegedMemoryWriterInTx(
        tx.client,
        tx.companyId,
        tx.actor,
        tx.nowIso,
      );
      if (!privileged) {
        const denyReason =
          'Only privileged non-agent actors can tag memory under a different organization';
        tx.recordPostRollbackDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'RouteOrgRequest',
          targetType: 'memory',
          targetId: requestedMemoryId ?? tx.companyId,
          reason: denyReason,
          metadata: {
            action: 'propose_memory',
            requestedOrgId,
            actorOrgId: tx.actor.orgId,
          },
        });
        throw new OpcError('FORBIDDEN', denyReason, {
          requestedOrgId,
          actorOrgId: tx.actor.orgId,
        });
      }
    }
    if (await hasActiveRevocationInTx(tx.client, tx.companyId, { sourceRef })) {
      const denyReason = 'Cannot propose memory referencing a revoked source';
      tx.recordPostRollbackDeniedAudit?.({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: 'RouteOrgRequest',
        targetType: 'memory',
        targetId: requestedMemoryId ?? tx.companyId,
        reason: denyReason,
        metadata: { action: 'propose_memory', sourceRef },
      });
      throw new OpcError('FORBIDDEN', denyReason, { sourceRef });
    }
  } else {
    const targetMemoryId = requestedMemoryId!;
    const isOwner = existingIdentity.owner_principal_id === tx.actor.principalId;
    if (!isOwner) {
      const privileged = await isPrivilegedMemoryWriterInTx(
        tx.client,
        tx.companyId,
        tx.actor,
        tx.nowIso,
      );
      if (!privileged) {
        const denyReason =
          'Only the memory owner or a privileged non-agent writer can append a revision';
        tx.recordPostRollbackDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'RouteOrgRequest',
          targetType: 'memory',
          targetId: targetMemoryId,
          reason: denyReason,
          metadata: { action: 'propose_memory', memoryId: targetMemoryId },
        });
        throw new OpcError('FORBIDDEN', denyReason, { memoryId: targetMemoryId });
      }
    }
    if (
      requestedOrgId !== undefined &&
      (requestedOrgId ?? null) !== existingIdentity.org_id
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Cannot modify immutable orgId of existing memory',
        { memoryId: targetMemoryId },
      );
    }
    if (
      existingIdentity.scope_ref !== scopeRef ||
      existingIdentity.purpose !== purpose ||
      existingIdentity.fact_key !== factKey ||
      existingIdentity.rights_ref !== rightsRef
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Cannot modify immutable scopeRef, factKey, purpose, or rightsRef of existing memory',
        { memoryId: targetMemoryId },
      );
    }

    const headRes = await tx.client.query<RawMemoryHeadRow>(
      `SELECT company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at
       FROM opc.memory_head
       WHERE company_id = $1 AND memory_id = $2${forUpdateClause}`,
      [tx.companyId, targetMemoryId],
    );
    const headRow = headRes.rows[0];
    if (headRow === undefined) {
      throw new OpcError('CONFLICT_CAS', 'Existing memory is missing memory_head row', {
        memoryId: targetMemoryId,
      });
    }
    if (headRow.latest_status === 'DELETED' || headRow.latest_status === 'INVALIDATED') {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Cannot propose new revision on a ${headRow.latest_status} memory`,
        { memoryId: targetMemoryId, status: headRow.latest_status },
      );
    }
    existingRevocationEpoch = parseSafeIntColumn(
      headRow.revocation_epoch,
      'memory_head.revocation_epoch',
    );
    if (existingRevocationEpoch > 0) {
      const denyReason = 'Cannot append revision to a revoked memory';
      tx.recordPostRollbackDeniedAudit?.({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: 'RouteOrgRequest',
        targetType: 'memory',
        targetId: targetMemoryId,
        reason: denyReason,
        metadata: {
          action: 'propose_memory',
          memoryId: targetMemoryId,
          revocationEpoch: existingRevocationEpoch,
        },
      });
      throw new OpcError('FORBIDDEN', denyReason, {
        memoryId: targetMemoryId,
        revocationEpoch: existingRevocationEpoch,
      });
    }
    if (
      await hasActiveRevocationInTx(tx.client, tx.companyId, {
        memoryId: targetMemoryId,
        sourceRef,
      })
    ) {
      const denyReason = 'Cannot append revision to a revoked memory or using a revoked source';
      tx.recordPostRollbackDeniedAudit?.({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: 'RouteOrgRequest',
        targetType: 'memory',
        targetId: targetMemoryId,
        reason: denyReason,
        metadata: { action: 'propose_memory', memoryId: targetMemoryId, sourceRef },
      });
      throw new OpcError('FORBIDDEN', denyReason, { memoryId: targetMemoryId, sourceRef });
    }

    const currentVersion = parseSafeIntColumn(
      headRow.current_version,
      'memory_head.current_version',
    );
    previousVersion = currentVersion;
    nextVersion = currentVersion + 1;
    existingCasVersion = parseSafeIntColumn(
      headRow.head_cas_version,
      'memory_head.head_cas_version',
    );
  }

  return {
    effectiveValidFrom,
    resolvedOrgId,
    existingIdentity,
    nextVersion,
    previousVersion,
    existingRevocationEpoch,
    existingCasVersion,
  };
}

/**
 * Proposes a new memory identity (`version = 1`) or appends a new `CANDIDATE` revision
 * on an existing non-`DELETED` memory (`RouteOrgRequest`).
 */
export async function proposeMemory(
  bus: CommandBus,
  embeddingProvider: EmbeddingProviderPort,
  input: ProposeMemoryInput,
): Promise<CommandExecutionResult<ProposeMemoryResult>> {
  const requestedMemoryId = input.memoryId !== undefined ? memoryId(input.memoryId) : null;
  const requestedOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : input.orgId;
  const scopeRef = assertNonEmptyText(input.scopeRef, 'scopeRef');
  const factKey = normalizeOptionalNonEmptyText(input.factKey, 'factKey');
  const purpose = assertNonEmptyText(input.purpose, 'purpose');
  const rightsRef = assertNonEmptyText(input.rightsRef, 'rightsRef');
  const kind = assertValidEnum<MemoryKind>(input.kind, MEMORY_KIND_SET, 'kind');
  const epistemicType = assertValidEnum<EpistemicType>(
    input.epistemicType,
    EPISTEMIC_TYPE_SET,
    'epistemicType',
  );
  const title = assertNonEmptyText(input.title, 'title');
  const contentText = assertNonEmptyText(input.contentText, 'contentText');
  const contentRef = normalizeOptionalNonEmptyText(input.contentRef, 'contentRef');
  const sourceRef = assertNonEmptyText(input.sourceRef, 'sourceRef');
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);

  const validFrom =
    input.validFromIso !== undefined
      ? parseIsoTimestamp(input.validFromIso, 'validFromIso')
      : null;
  const validUntil =
    input.validUntilIso !== undefined && input.validUntilIso !== null
      ? parseIsoTimestamp(input.validUntilIso, 'validUntilIso')
      : null;

  if (validFrom !== null && validUntil !== null && validUntil.ms <= validFrom.ms) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'validUntilIso must be strictly greater than validFromIso',
      { validFromIso: validFrom.iso, validUntilIso: validUntil.iso },
    );
  }

  const descriptor = embeddingProvider.describe();
  const indexVersion = assertNonEmptyText(descriptor.indexVersion, 'embeddingProvider.indexVersion');
  const textToEmbed = `${title}\n${contentText}`;

  const contentHash =
    contentRef !== null
      ? sha256Hex(canonicalizeJson({ contentText, contentRef }))
      : sha256Hex(contentText);

  const payload = {
    action: 'propose_memory',
    memoryId: requestedMemoryId,
    orgId: requestedOrgId ?? null,
    scopeRef,
    factKey,
    purpose,
    rightsRef,
    kind,
    epistemicType,
    title,
    contentHash,
    contentRef,
    sourceRef,
    evidenceRefs,
    validFromIso: validFrom?.iso ?? null,
    validUntilIso: validUntil?.iso ?? null,
    indexVersion,
  };
  const resolveAuthContext = async (tx: LockedCommandTx): Promise<PartialAuthContextOverrides> =>
    await collectNestedCompanyContext(tx.client, tx.companyId, [
      { table: 'opc.organization', id: requestedOrgId ?? null },
      { table: 'opc.memory_identity', id: requestedMemoryId },
    ]);

  // F-001: Authorize, check stop/continuity/fencing/receipt, and verify ownership/cross-org BEFORE
  // invoking external embeddingProvider.embed(...) outside any open PostgreSQL transaction.
  const preflight = await bus.preflightAuthorizeAndCheckReceipt<ProposeMemoryResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload,
    resolveAuthContext,
    preflightCheck: async (tx) => {
      await validateProposeMemoryInTx(tx, {
        requestedMemoryId,
        requestedOrgId,
        scopeRef,
        factKey,
        purpose,
        rightsRef,
        sourceRef,
        validFrom,
        validUntil,
        lockRows: false,
      });
    },
  });
  if (preflight.replayed) {
    return preflight.result;
  }

  const embeddingVector = await embeddingProvider.embed(textToEmbed);
  const vectorLiteral = formatPgVectorLiteral(embeddingVector, 64);
  const lexicalText = normalizeBilingualLexicalText(textToEmbed);

  return await bus.execute<ProposeMemoryResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload,
    resolveAuthContext,
    handler: async (tx) => {
      const validated = await validateProposeMemoryInTx(tx, {
        requestedMemoryId,
        requestedOrgId,
        scopeRef,
        factKey,
        purpose,
        rightsRef,
        sourceRef,
        validFrom,
        validUntil,
        lockRows: true,
      });

      const {
        effectiveValidFrom,
        resolvedOrgId,
        existingIdentity,
        nextVersion,
        previousVersion,
        existingRevocationEpoch,
        existingCasVersion,
      } = validated;
      const targetMemoryId = requestedMemoryId ?? memoryId(randomUUID());

      let createdNewIdentity = false;
      if (existingIdentity === undefined) {
        createdNewIdentity = true;
        await tx.client.query(
          `INSERT INTO opc.memory_identity (
             company_id, id, owner_principal_id, org_id, scope_ref, fact_key, purpose, rights_ref
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            tx.companyId,
            targetMemoryId,
            tx.actor.principalId,
            resolvedOrgId,
            scopeRef,
            factKey,
            purpose,
            rightsRef,
          ],
        );
      }

      const revisionId = randomUUID();
      const insertedRevRes = await tx.client.query<RawMemoryRevisionRow>(
        `WITH inserted AS (
           INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_ref, content_hash, source_ref, rights_ref,
             proposer_principal_id, evidence_refs_json, valid_from, valid_until, recorded_at,
             embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, 'CANDIDATE',
             $8, $9, $10, $11, $12, $13,
             $14, $15::jsonb, $16::timestamptz, $17::timestamptz, clock_timestamp(),
             $18::vector, $19, to_tsvector('simple', $20)
           )
           RETURNING *
         )
         SELECT
           mr.company_id,
           mr.id AS revision_id,
           mr.memory_id,
           mi.owner_principal_id,
           mi.org_id,
           mi.scope_ref,
           mi.fact_key,
           mi.purpose,
           mr.version,
           mr.previous_version,
           mr.kind,
           mr.epistemic_type,
           mr.status,
           mr.title,
           mr.content_text,
           mr.content_ref,
           mr.content_hash,
           mr.source_ref,
           mr.rights_ref,
           mr.proposer_principal_id,
           mr.evidence_refs_json,
           to_char(mr.valid_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS valid_from_iso,
           CASE
             WHEN mr.valid_until IS NULL THEN NULL
             ELSE to_char(mr.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
           END AS valid_until_iso,
           to_char(mr.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at_iso,
           mr.verification_id,
           mr.verified_version,
           mr.embedding_index_version
         FROM inserted mr
         JOIN opc.memory_identity mi
           ON mi.company_id = mr.company_id
          AND mi.id = mr.memory_id`,
        [
          tx.companyId,
          revisionId,
          targetMemoryId,
          nextVersion,
          previousVersion,
          kind,
          epistemicType,
          title,
          contentText,
          contentRef,
          contentHash,
          sourceRef,
          rightsRef,
          tx.actor.principalId,
          JSON.stringify(evidenceRefs),
          effectiveValidFrom.iso,
          validUntil?.iso ?? null,
          vectorLiteral,
          indexVersion,
          lexicalText,
        ],
      );

      let headRow: RawMemoryHeadRow;
      if (createdNewIdentity) {
        const headInsertRes = await tx.client.query<RawMemoryHeadRow>(
          `INSERT INTO opc.memory_head (
             company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version
           ) VALUES ($1, $2, $3, 'CANDIDATE', 0, false, 1)
           RETURNING company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at`,
          [tx.companyId, targetMemoryId, nextVersion],
        );
        headRow = headInsertRes.rows[0]!;
      } else {
        headRow = await updateMemoryHeadCasInTx(tx.client, {
          companyId: tx.companyId,
          memoryId: targetMemoryId,
          expectedCasVersion: existingCasVersion,
          nextVersion,
          latestStatus: 'CANDIDATE',
          stale: false,
          revocationEpoch: existingRevocationEpoch,
        });
      }

      const memoryView = mapMemoryRevisionRow(insertedRevRes.rows[0]!);
      const headView = mapMemoryHeadRow(headRow);

      return {
        result: {
          memory: memoryView,
          head: headView,
          createdNewIdentity,
        },
        targetType: 'memory',
        targetId: targetMemoryId,
        auditSummary: `Proposed memory ${targetMemoryId} v${nextVersion} (${kind}/${epistemicType})`,
        events: [
          {
            eventType: 'memory.proposed',
            aggregateType: 'memory',
            aggregateId: targetMemoryId,
            correlationKey: targetMemoryId,
            payload: {
              memoryId: targetMemoryId,
              version: nextVersion,
              kind,
              epistemicType,
              scopeRef,
              factKey,
              sourceRef,
              createdNewIdentity,
            },
          },
        ],
      };
    },
  });
}

/**
 * Independently verifies a `CANDIDATE` memory revision (`VerifyStep`), enforcing kernel `not_producer` SoD.
 * On `PASS`, appends a new `VERIFIED` revision linking the immutable verification record.
 */
export async function verifyMemory(
  bus: CommandBus,
  input: VerifyMemoryInput,
): Promise<CommandExecutionResult<VerifyMemoryResult>> {
  const targetMemoryId = memoryId(input.memoryId);
  const requestedVersion =
    input.version !== undefined ? assertPositiveSafeInt(input.version, 'version') : null;
  const verdict = assertValidEnum<EvaluationVerdict>(
    input.verdict,
    VERIFICATION_VERDICT_SET,
    'verdict',
  );
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
  const notes = input.notes !== undefined ? input.notes.trim() : '';

  return await bus.execute<VerifyMemoryResult>({
    command: 'VerifyStep',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'verify_memory',
      memoryId: targetMemoryId,
      version: requestedVersion,
      verdict,
      evidenceRefs,
      notes,
    },
    resolveAuthContext: async (tx) => {
      const identityRes = await tx.client.query<{ readonly company_id: string }>(
        'SELECT company_id FROM opc.memory_identity WHERE id = $1',
        [targetMemoryId],
      );
      const identityRow = identityRes.rows[0];
      if (identityRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory not found or access denied');
      }
      if (identityRow.company_id !== tx.companyId) {
        return {
          resource: {
            companyId: tx.companyId,
            nestedCompanyIds: [companyId(identityRow.company_id)],
          },
        };
      }

      let targetVersion = requestedVersion;
      if (targetVersion === null) {
        const headRes = await tx.client.query<{ readonly current_version: string | number }>(
          'SELECT current_version FROM opc.memory_head WHERE company_id = $1 AND memory_id = $2',
          [tx.companyId, targetMemoryId],
        );
        const headRow = headRes.rows[0];
        if (headRow === undefined) {
          throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory not found or access denied');
        }
        targetVersion = parseSafeIntColumn(
          headRow.current_version,
          'memory_head.current_version',
        );
      }

      const revRes = await tx.client.query<{ readonly proposer_principal_id: string }>(
        `SELECT proposer_principal_id
         FROM opc.memory_revision
         WHERE company_id = $1 AND memory_id = $2 AND version = $3`,
        [tx.companyId, targetMemoryId, targetVersion],
      );
      const revRow = revRes.rows[0];
      if (revRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory revision not found or access denied');
      }

      return {
        resource: {
          companyId: tx.companyId,
          producerPrincipalId: principalId(revRow.proposer_principal_id),
        },
      };
    },
    handler: async (tx) => {
      const identityRes = await tx.client.query<{ readonly id: string }>(
        'SELECT id FROM opc.memory_identity WHERE company_id = $1 AND id = $2 FOR UPDATE',
        [tx.companyId, targetMemoryId],
      );
      if (identityRes.rows[0] === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory not found or access denied');
      }

      const headRes = await tx.client.query<RawMemoryHeadRow>(
        `SELECT company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at
         FROM opc.memory_head
         WHERE company_id = $1 AND memory_id = $2
         FOR UPDATE`,
        [tx.companyId, targetMemoryId],
      );
      const headRow = headRes.rows[0];
      if (headRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory head not found or access denied');
      }

      const currentVersion = parseSafeIntColumn(
        headRow.current_version,
        'memory_head.current_version',
      );
      const verifiedVersion = requestedVersion ?? currentVersion;
      if (verifiedVersion !== currentVersion) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Cannot verify stale version ${verifiedVersion}; current version is ${currentVersion}`,
          { memoryId: targetMemoryId, verifiedVersion, currentVersion },
        );
      }

      const targetRev = await loadMemoryRevisionAtVersionInTx(
        tx.client,
        tx.companyId,
        targetMemoryId,
        verifiedVersion,
      );
      if (targetRev === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory revision not found or access denied');
      }

      assertMemoryStatusTransition(targetRev.status, 'VERIFIED');

      const verificationId = memoryVerificationId(randomUUID());
      const verifInsertRes = await tx.client.query<RawMemoryVerificationRow>(
        `INSERT INTO opc.memory_verification (
           company_id, id, memory_id, verified_version, proposer_principal_id,
           reviewer_principal_id, verdict, evidence_refs_json, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         RETURNING company_id, id, memory_id, verified_version, proposer_principal_id, reviewer_principal_id, verdict, evidence_refs_json, notes, created_at`,
        [
          tx.companyId,
          verificationId,
          targetMemoryId,
          verifiedVersion,
          targetRev.proposer_principal_id,
          tx.actor.principalId,
          verdict,
          JSON.stringify(evidenceRefs),
          notes,
        ],
      );

      let latestRevRow = targetRev;
      let latestHeadRow = headRow;

      if (verdict === 'PASS') {
        const nextVersion = currentVersion + 1;
        latestRevRow = await cloneRevisionWithStatusInTx(tx.client, {
          companyId: tx.companyId,
          memoryId: targetMemoryId,
          sourceVersion: verifiedVersion,
          nextVersion,
          status: 'VERIFIED',
          verificationId,
          verifiedVersion,
        });
        latestHeadRow = await updateMemoryHeadCasInTx(tx.client, {
          companyId: tx.companyId,
          memoryId: targetMemoryId,
          expectedCasVersion: parseSafeIntColumn(
            headRow.head_cas_version,
            'memory_head.head_cas_version',
          ),
          nextVersion,
          latestStatus: 'VERIFIED',
          stale: headRow.stale,
          revocationEpoch: parseSafeIntColumn(
            headRow.revocation_epoch,
            'memory_head.revocation_epoch',
          ),
        });
      }

      const verificationView = mapMemoryVerificationRow(verifInsertRes.rows[0]!);
      const memoryView = mapMemoryRevisionRow(latestRevRow);
      const headView = mapMemoryHeadRow(latestHeadRow);

      return {
        result: {
          verification: verificationView,
          memory: memoryView,
          head: headView,
        },
        targetType: 'memory',
        targetId: targetMemoryId,
        auditSummary: `Verified memory ${targetMemoryId} v${verifiedVersion} with verdict ${verdict}`,
        events: [
          {
            eventType: 'memory.verified',
            aggregateType: 'memory',
            aggregateId: targetMemoryId,
            correlationKey: targetMemoryId,
            payload: {
              memoryId: targetMemoryId,
              verificationId,
              verifiedVersion,
              verdict,
              reviewerPrincipalId: tx.actor.principalId,
              newVersion: memoryView.version,
              status: memoryView.status,
            },
          },
        ],
      };
    },
  });
}

/**
 * Promotes a `VERIFIED` memory revision to `PROMOTED` (`PublishCapability`, `human | service` only).
 * Rejects `Policy` epistemic type and revoked memories/sources (`FORBIDDEN`), and preserves competing
 * facts under the same `(scope_ref, fact_key)` as explicit `OPEN` `memory_conflict` rows.
 */
export async function promoteMemory(
  bus: CommandBus,
  input: PromoteMemoryInput,
): Promise<CommandExecutionResult<PromoteMemoryResult>> {
  const targetMemoryId = memoryId(input.memoryId);
  const expectedVersion =
    input.expectedVersion !== undefined
      ? assertPositiveSafeInt(input.expectedVersion, 'expectedVersion')
      : null;

  return await bus.execute<PromoteMemoryResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'promote_memory',
      memoryId: targetMemoryId,
      expectedVersion,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.memory_identity', id: targetMemoryId },
      ]),
    handler: async (tx) => {
      const identityRes = await tx.client.query<RawMemoryIdentityRow>(
        `SELECT company_id, id, owner_principal_id, org_id, scope_ref, fact_key, purpose, rights_ref
         FROM opc.memory_identity
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetMemoryId],
      );
      const identity = identityRes.rows[0];
      if (identity === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory not found or access denied');
      }

      const headRes = await tx.client.query<RawMemoryHeadRow>(
        `SELECT company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at
         FROM opc.memory_head
         WHERE company_id = $1 AND memory_id = $2
         FOR UPDATE`,
        [tx.companyId, targetMemoryId],
      );
      const headRow = headRes.rows[0];
      if (headRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory head not found or access denied');
      }

      const currentVersion = parseSafeIntColumn(
        headRow.current_version,
        'memory_head.current_version',
      );
      if (expectedVersion !== null && currentVersion !== expectedVersion) {
        throw new OpcError('CONFLICT_CAS', 'Memory version mismatch on promote', {
          memoryId: targetMemoryId,
          expectedVersion,
          currentVersion,
        });
      }

      const latestRev = await loadMemoryRevisionAtVersionInTx(
        tx.client,
        tx.companyId,
        targetMemoryId,
        currentVersion,
      );
      if (latestRev === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Latest memory revision not found');
      }

      if (latestRev.epistemic_type === 'Policy') {
        throw new OpcError(
          'FORBIDDEN',
          'Policy epistemic type cannot be promoted via memory commands',
          { memoryId: targetMemoryId, epistemicType: latestRev.epistemic_type },
        );
      }

      if (
        await hasActiveRevocationInTx(tx.client, tx.companyId, {
          memoryId: targetMemoryId,
          sourceRef: latestRev.source_ref,
        })
      ) {
        throw new OpcError(
          'FORBIDDEN',
          'Cannot promote a revoked memory or memory derived from a revoked source',
          { memoryId: targetMemoryId, sourceRef: latestRev.source_ref },
        );
      }

      assertMemoryStatusTransition(latestRev.status, 'PROMOTED');

      if (latestRev.verification_id === null || latestRev.verified_version === null) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Memory cannot be promoted without an independent PASS verification',
          { memoryId: targetMemoryId },
        );
      }

      const verifRes = await tx.client.query<{
        readonly verdict: EvaluationVerdict;
        readonly reviewer_principal_id: string;
      }>(
        `SELECT verdict, reviewer_principal_id
         FROM opc.memory_verification
         WHERE company_id = $1 AND id = $2 AND memory_id = $3`,
        [tx.companyId, latestRev.verification_id, targetMemoryId],
      );
      const verifRow = verifRes.rows[0];
      if (
        verifRow === undefined ||
        verifRow.verdict !== 'PASS' ||
        verifRow.reviewer_principal_id === latestRev.proposer_principal_id
      ) {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          'Memory promotion requires an independent PASS verification',
          { memoryId: targetMemoryId },
        );
      }

      const nextVersion = currentVersion + 1;
      const promotedRev = await cloneRevisionWithStatusInTx(tx.client, {
        companyId: tx.companyId,
        memoryId: targetMemoryId,
        sourceVersion: currentVersion,
        nextVersion,
        status: 'PROMOTED',
        verificationId: latestRev.verification_id,
        verifiedVersion: parseSafeIntColumn(
          latestRev.verified_version,
          'memory_revision.verified_version',
        ),
      });

      const updatedHead = await updateMemoryHeadCasInTx(tx.client, {
        companyId: tx.companyId,
        memoryId: targetMemoryId,
        expectedCasVersion: parseSafeIntColumn(
          headRow.head_cas_version,
          'memory_head.head_cas_version',
        ),
        nextVersion,
        latestStatus: 'PROMOTED',
        stale: false,
        revocationEpoch: parseSafeIntColumn(
          headRow.revocation_epoch,
          'memory_head.revocation_epoch',
        ),
      });

      const conflictsDetected: MemoryConflictView[] = [];
      const events: CommandOutboxEventInput[] = [
        {
          eventType: 'memory.promoted',
          aggregateType: 'memory',
          aggregateId: targetMemoryId,
          correlationKey: targetMemoryId,
          payload: {
            memoryId: targetMemoryId,
            version: nextVersion,
            scopeRef: identity.scope_ref,
            factKey: identity.fact_key,
            contentHash: promotedRev.content_hash,
          },
        },
      ];

      if (identity.fact_key !== null) {
        const peerRes = await tx.client.query<{
          readonly memory_id: string;
          readonly content_hash: string;
        }>(
          `SELECT mi.id AS memory_id, mr.content_hash
           FROM opc.memory_identity mi
           JOIN opc.memory_head mh
             ON mh.company_id = mi.company_id
            AND mh.memory_id = mi.id
           JOIN opc.memory_revision mr
             ON mr.company_id = mh.company_id
            AND mr.memory_id = mh.memory_id
            AND mr.version = mh.current_version
           WHERE mi.company_id = $1
             AND mi.scope_ref = $2
             AND mi.fact_key = $3
             AND mi.id <> $4
             AND mh.latest_status = 'PROMOTED'
           ORDER BY mi.id ASC`,
          [tx.companyId, identity.scope_ref, identity.fact_key, targetMemoryId],
        );

        for (const peer of peerRes.rows) {
          if (peer.content_hash === promotedRev.content_hash) {
            continue;
          }
          const [pairA, pairB] =
            targetMemoryId < peer.memory_id
              ? [targetMemoryId, peer.memory_id]
              : [peer.memory_id, targetMemoryId];

          const newConflictId = randomUUID();
          const insertConflictRes = await tx.client.query<RawMemoryConflictRow>(
            `INSERT INTO opc.memory_conflict (
               company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status
             ) VALUES ($1, $2, $3, $4, $5, $6, 'OPEN')
             ON CONFLICT (company_id, scope_ref, fact_key, LEAST(memory_id_a, memory_id_b), GREATEST(memory_id_a, memory_id_b))
             WHERE status = 'OPEN'
             DO NOTHING
             RETURNING company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status, winning_memory_id, resolution_note, resolved_by_principal_id, resolved_at, created_at`,
            [tx.companyId, newConflictId, identity.scope_ref, identity.fact_key, pairA, pairB],
          );
          const conflictRow = insertConflictRes.rows[0];
          if (conflictRow !== undefined) {
            const conflictView = mapMemoryConflictRow(conflictRow);
            conflictsDetected.push(conflictView);
            events.push({
              eventType: 'memory.conflict_detected',
              aggregateType: 'memory_conflict',
              aggregateId: conflictView.conflictId,
              correlationKey: targetMemoryId,
              payload: {
                conflictId: conflictView.conflictId,
                scopeRef: conflictView.scopeRef,
                factKey: conflictView.factKey,
                memoryIdA: conflictView.memoryIdA,
                memoryIdB: conflictView.memoryIdB,
              },
            });
          }
        }
      }

      return {
        result: {
          memory: mapMemoryRevisionRow(promotedRev),
          head: mapMemoryHeadRow(updatedHead),
          conflictsDetected,
        },
        targetType: 'memory',
        targetId: targetMemoryId,
        auditSummary: `Promoted memory ${targetMemoryId} to v${nextVersion}`,
        events,
      };
    },
  });
}

/**
 * Resolves an `OPEN` memory conflict (`PublishCapability`), optionally superseding
 * (`INVALIDATED` or `ARCHIVED`) the losing memory and recording a `SUPERSEDES` lineage edge.
 */
export async function resolveMemoryConflict(
  bus: CommandBus,
  input: ResolveMemoryConflictInput,
): Promise<CommandExecutionResult<ResolveMemoryConflictResult>> {
  const targetConflictId = memoryConflictId(input.conflictId);
  const winningMemoryId =
    input.winningMemoryId !== undefined && input.winningMemoryId !== null
      ? memoryId(input.winningMemoryId)
      : null;
  const resolutionNote = normalizeOptionalNonEmptyText(input.resolutionNote, 'resolutionNote');
  const supersedeLosing = input.supersedeLosing === true || input.losingStatus !== undefined;
  const losingStatus: 'ARCHIVED' | 'INVALIDATED' =
    input.losingStatus !== undefined
      ? assertValidEnum<'ARCHIVED' | 'INVALIDATED'>(
          input.losingStatus,
          LOSING_CONFLICT_STATUS_SET,
          'losingStatus',
        )
      : 'INVALIDATED';

  if (supersedeLosing && winningMemoryId === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'winningMemoryId is required when superseding the losing memory',
    );
  }

  return await bus.execute<ResolveMemoryConflictResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'resolve_memory_conflict',
      conflictId: targetConflictId,
      winningMemoryId,
      resolutionNote,
      supersedeLosing,
      losingStatus: supersedeLosing ? losingStatus : null,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.memory_conflict', id: targetConflictId },
        { table: 'opc.memory_identity', id: winningMemoryId },
      ]),
    handler: async (tx) => {
      const preConflictRes = await tx.client.query<{
        readonly memory_id_a: string;
        readonly memory_id_b: string;
      }>(
        `SELECT memory_id_a, memory_id_b
         FROM opc.memory_conflict
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, targetConflictId],
      );
      const preConflict = preConflictRes.rows[0];
      if (preConflict === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory conflict not found or access denied');
      }

      const pairMemIds = [
        memoryId(preConflict.memory_id_a),
        memoryId(preConflict.memory_id_b),
      ].sort();
      await tx.client.query(
        `SELECT id
         FROM opc.memory_identity
         WHERE company_id = $1 AND id = ANY($2::uuid[])
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, pairMemIds],
      );
      const lockedHeadsRes = await tx.client.query<RawMemoryHeadRow>(
        `SELECT company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at
         FROM opc.memory_head
         WHERE company_id = $1 AND memory_id = ANY($2::uuid[])
         ORDER BY memory_id ASC
         FOR UPDATE`,
        [tx.companyId, pairMemIds],
      );
      const lockedHeadById = new Map<string, RawMemoryHeadRow>(
        lockedHeadsRes.rows.map((row) => [row.memory_id, row]),
      );

      const conflictRes = await tx.client.query<RawMemoryConflictRow>(
        `SELECT company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status,
                winning_memory_id, resolution_note, resolved_by_principal_id, resolved_at, created_at
         FROM opc.memory_conflict
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetConflictId],
      );
      const conflictRow = conflictRes.rows[0];
      if (conflictRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory conflict not found or access denied');
      }
      if (conflictRow.status !== 'OPEN') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Memory conflict ${targetConflictId} is already ${conflictRow.status}`,
          { conflictId: targetConflictId, status: conflictRow.status },
        );
      }
      if (
        winningMemoryId !== null &&
        winningMemoryId !== conflictRow.memory_id_a &&
        winningMemoryId !== conflictRow.memory_id_b
      ) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'winningMemoryId must be one of the conflicting memories',
          {
            conflictId: targetConflictId,
            winningMemoryId,
            memoryIdA: conflictRow.memory_id_a,
            memoryIdB: conflictRow.memory_id_b,
          },
        );
      }

      if (winningMemoryId !== null) {
        const winningHead = lockedHeadById.get(winningMemoryId);
        if (winningHead === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Winning memory head not found', {
            memoryId: winningMemoryId,
          });
        }
        const winningRevocEpoch = parseSafeIntColumn(
          winningHead.revocation_epoch,
          'memory_head.revocation_epoch',
        );
        if (
          winningRevocEpoch > 0 ||
          (await hasActiveRevocationInTx(tx.client, tx.companyId, { memoryId: winningMemoryId }))
        ) {
          throw new OpcError('FORBIDDEN', 'Cannot resolve conflict in favor of a revoked memory', {
            conflictId: targetConflictId,
            winningMemoryId,
          });
        }
        if (winningHead.latest_status === 'DELETED' || winningHead.latest_status === 'INVALIDATED') {
          throw new OpcError(
            'INVALID_STATE_TRANSITION',
            `Winning memory ${winningMemoryId} cannot be ${winningHead.latest_status}`,
            { conflictId: targetConflictId, winningMemoryId, status: winningHead.latest_status },
          );
        }
      }

      let supersededMemory: MemoryRevisionView | null = null;
      let supersedesEdge: LineageEdgeView | null = null;

      if (supersedeLosing && winningMemoryId !== null) {
        const losingMemId = memoryId(
          conflictRow.memory_id_a === winningMemoryId
            ? conflictRow.memory_id_b
            : conflictRow.memory_id_a,
        );

        const losingHead = lockedHeadById.get(losingMemId);
        if (losingHead === undefined) {
          throw new OpcError('CONFLICT_CAS', 'Losing memory head not found', {
            memoryId: losingMemId,
          });
        }

        assertMemoryStatusTransition(losingHead.latest_status, losingStatus);
        const currentVer = parseSafeIntColumn(
          losingHead.current_version,
          'memory_head.current_version',
        );
        const nextVer = currentVer + 1;

        const insertedSuperseded = await cloneRevisionWithStatusInTx(tx.client, {
          companyId: tx.companyId,
          memoryId: losingMemId,
          sourceVersion: currentVer,
          nextVersion: nextVer,
          status: losingStatus,
          verificationId: null,
          verifiedVersion: null,
        });

        await updateMemoryHeadCasInTx(tx.client, {
          companyId: tx.companyId,
          memoryId: losingMemId,
          expectedCasVersion: parseSafeIntColumn(
            losingHead.head_cas_version,
            'memory_head.head_cas_version',
          ),
          nextVersion: nextVer,
          latestStatus: losingStatus,
          stale: losingStatus === 'INVALIDATED' ? true : losingHead.stale,
          revocationEpoch: parseSafeIntColumn(
            losingHead.revocation_epoch,
            'memory_head.revocation_epoch',
          ),
        });
        supersededMemory = mapMemoryRevisionRow(insertedSuperseded);

        const edgeSource = `${MEMORY_PREFIX}${winningMemoryId}`;
        const edgeTarget = `${MEMORY_PREFIX}${losingMemId}`;
        const insertedEdgeRes = await tx.client.query<RawLineageEdgeRow>(
          `INSERT INTO opc.asset_lineage_edge (
             company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json
           ) VALUES ($1, $2, $3, $4, 'SUPERSEDES', $5, $6::jsonb)
           ON CONFLICT (company_id, source_ref, target_ref, relation) DO NOTHING
           RETURNING company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json, created_at`,
          [
            tx.companyId,
            randomUUID(),
            edgeSource,
            edgeTarget,
            tx.actor.principalId,
            JSON.stringify({ conflictId: targetConflictId }),
          ],
        );
        if (insertedEdgeRes.rows[0] !== undefined) {
          supersedesEdge = mapLineageEdgeRow(insertedEdgeRes.rows[0]);
        } else {
          const existingEdgeRes = await tx.client.query<RawLineageEdgeRow>(
            `SELECT company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json, created_at
             FROM opc.asset_lineage_edge
             WHERE company_id = $1 AND source_ref = $2 AND target_ref = $3 AND relation = 'SUPERSEDES'`,
            [tx.companyId, edgeSource, edgeTarget],
          );
          if (existingEdgeRes.rows[0] !== undefined) {
            supersedesEdge = mapLineageEdgeRow(existingEdgeRes.rows[0]);
          }
        }
      }

      const updatedConflictRes = await tx.client.query<RawMemoryConflictRow>(
        `UPDATE opc.memory_conflict
         SET status = 'RESOLVED',
             winning_memory_id = $3,
             resolution_note = $4,
             resolved_by_principal_id = $5,
             resolved_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2 AND status = 'OPEN'
         RETURNING company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status,
                   winning_memory_id, resolution_note, resolved_by_principal_id, resolved_at, created_at`,
        [tx.companyId, targetConflictId, winningMemoryId, resolutionNote, tx.actor.principalId],
      );
      const updatedConflictRow = updatedConflictRes.rows[0];
      if (updatedConflictRow === undefined) {
        throw new OpcError('CONFLICT_CAS', 'Memory conflict resolution CAS update conflicted');
      }

      const conflictView = mapMemoryConflictRow(updatedConflictRow);

      return {
        result: {
          conflict: conflictView,
          supersededMemory,
          supersedesEdge,
        },
        targetType: 'memory_conflict',
        targetId: targetConflictId,
        auditSummary: `Resolved memory conflict ${targetConflictId}`,
        events: [
          {
            eventType: 'memory.conflict_resolved',
            aggregateType: 'memory_conflict',
            aggregateId: targetConflictId,
            correlationKey: targetConflictId,
            payload: {
              conflictId: targetConflictId,
              winningMemoryId,
              supersededMemoryId: supersededMemory?.memoryId ?? null,
              losingStatus: supersededMemory?.status ?? null,
            },
          },
        ],
      };
    },
  });
}

/**
 * Adds an immutable lineage edge (`opc.asset_lineage_edge`) after verifying acyclicity
 * across `USES` + `DERIVED_FROM` via `@opc/domain`'s `validateLineageTraversal` (`RouteOrgRequest`).
 */
export async function addLineageEdge(
  bus: CommandBus,
  input: AddLineageEdgeInput,
): Promise<CommandExecutionResult<LineageEdgeView>> {
  const sourceRef = assertNonEmptyText(input.sourceRef, 'sourceRef');
  const targetRef = assertNonEmptyText(input.targetRef, 'targetRef');
  if (sourceRef === targetRef) {
    throw new OpcError('VALIDATION_ERROR', 'Self-referential lineage edge is forbidden', {
      ref: sourceRef,
    });
  }
  const relation = assertValidEnum<LineageRelation>(
    input.relation,
    LINEAGE_RELATION_SET,
    'relation',
  );
  const metadataJson = serializeJsonObject(input.metadata ?? {}, 'metadata');

  const tenantChecks: TenantRefCheck[] = [];
  const sourceCheck = parsePrefixedAssetRefForTenantCheck(sourceRef);
  if (sourceCheck !== null) {
    tenantChecks.push(sourceCheck);
  }
  const targetCheck = parsePrefixedAssetRefForTenantCheck(targetRef);
  if (targetCheck !== null) {
    tenantChecks.push(targetCheck);
  }

  return await bus.execute<LineageEdgeView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'add_lineage_edge',
      sourceRef,
      targetRef,
      relation,
      metadata: input.metadata ?? {},
    },
    resolveAuthContext: async (tx) =>
      tenantChecks.length > 0
        ? await collectNestedCompanyContext(tx.client, tx.companyId, tenantChecks)
        : {},
    handler: async (tx) => {
      const existingRes = await tx.client.query<{
        readonly source_ref: string;
        readonly target_ref: string;
        readonly relation: LineageRelation;
      }>(
        `SELECT source_ref, target_ref, relation
         FROM opc.asset_lineage_edge
         WHERE company_id = $1`,
        [tx.companyId],
      );

      for (const existing of existingRes.rows) {
        if (
          existing.source_ref === sourceRef &&
          existing.target_ref === targetRef &&
          existing.relation === relation
        ) {
          throw new OpcError('CONFLICT_CAS', 'Lineage edge already exists', {
            sourceRef,
            targetRef,
            relation,
          });
        }
      }

      const candidateEdges: LineageEdgeSnapshot[] = [
        ...existingRes.rows.map((row) => ({
          sourceRef: row.source_ref,
          targetRef: row.target_ref,
          relation: row.relation,
        })),
        { sourceRef, targetRef, relation },
      ];
      validateLineageTraversal(candidateEdges, sourceRef);

      const newEdgeId = randomUUID();
      const insertedRes = await tx.client.query<RawLineageEdgeRow>(
        `INSERT INTO opc.asset_lineage_edge (
           company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json, created_at`,
        [
          tx.companyId,
          newEdgeId,
          sourceRef,
          targetRef,
          relation,
          tx.actor.principalId,
          metadataJson,
        ],
      );
      const edgeView = mapLineageEdgeRow(insertedRes.rows[0]!);

      return {
        result: edgeView,
        targetType: 'asset_lineage_edge',
        targetId: edgeView.edgeId,
        auditSummary: `Added lineage edge ${sourceRef} -[${relation}]-> ${targetRef}`,
        events: [
          {
            eventType: 'lineage.edge_added',
            aggregateType: 'asset_lineage_edge',
            aggregateId: edgeView.edgeId,
            correlationKey: edgeView.edgeId,
            payload: {
              edgeId: edgeView.edgeId,
              sourceRef,
              targetRef,
              relation,
            },
          },
        ],
      };
    },
  });
}

async function quarantineCapabilityVersionsAndHeadInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly capabilityId: CapabilityId;
    readonly specificVersionId?: string;
    readonly approverPrincipalId: PrincipalId;
    readonly reason: string;
  },
): Promise<{
  readonly quarantinedCapabilityId: boolean;
  readonly quarantinedVersionIds: readonly string[];
  readonly disabledToolNames: readonly string[];
}> {
  const capRes = await client.query<{ readonly id: string; readonly slug: string }>(
    'SELECT id, slug FROM opc.capability_identity WHERE company_id = $1 AND id = $2 FOR UPDATE',
    [params.companyId, params.capabilityId],
  );
  const capRow = capRes.rows[0];
  if (capRow === undefined) {
    return { quarantinedCapabilityId: false, quarantinedVersionIds: [], disabledToolNames: [] };
  }

  const headRes = await client.query<{
    readonly active_version_id: string | null;
    readonly enabled: boolean;
    readonly quarantined: boolean;
  }>(
    `SELECT active_version_id, enabled, quarantined
     FROM opc.capability_head
     WHERE company_id = $1 AND capability_id = $2
     FOR UPDATE`,
    [params.companyId, params.capabilityId],
  );
  const headRow = headRes.rows[0];

  const versionQuery =
    params.specificVersionId !== undefined
      ? `SELECT id, capability_id, version, status, spec_json, last_evaluation_id
         FROM opc.capability_version
         WHERE company_id = $1 AND capability_id = $2 AND id = $3
         ORDER BY version ASC
         FOR UPDATE`
      : `SELECT id, capability_id, version, status, spec_json, last_evaluation_id
         FROM opc.capability_version
         WHERE company_id = $1 AND capability_id = $2
         ORDER BY version ASC
         FOR UPDATE`;
  const versionParams =
    params.specificVersionId !== undefined
      ? [params.companyId, params.capabilityId, params.specificVersionId]
      : [params.companyId, params.capabilityId];

  const versionRes = await client.query<RawCapabilityVersionQuarantineRow>(
    versionQuery,
    versionParams,
  );

  const quarantinedVersionIds: string[] = [];
  for (const ver of versionRes.rows) {
    if (TERMINAL_CAPABILITY_STATUSES.has(ver.status)) {
      continue;
    }
    if (ver.status === 'DRAFT') {
      await client.query(
        `UPDATE opc.capability_version
         SET status = 'EVALUATING'
         WHERE company_id = $1 AND id = $2`,
        [params.companyId, ver.id],
      );
    }
    await client.query(
      `UPDATE opc.capability_version
       SET status = 'QUARANTINED'
       WHERE company_id = $1 AND id = $2`,
      [params.companyId, ver.id],
    );
    await client.query(
      `INSERT INTO opc.capability_release (
         company_id, id, capability_id, capability_version_id, version,
         evaluation_id, approver_principal_id, action, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'QUARANTINE', $8)`,
      [
        params.companyId,
        randomUUID(),
        params.capabilityId,
        ver.id,
        parseSafeIntColumn(ver.version, 'capability_version.version'),
        ver.last_evaluation_id,
        params.approverPrincipalId,
        params.reason,
      ],
    );
    quarantinedVersionIds.push(ver.id);
  }

  const shouldQuarantineHead =
    params.specificVersionId === undefined ||
    headRow === undefined ||
    headRow.active_version_id === null ||
    headRow.active_version_id === params.specificVersionId;

  const disabledToolNameSet = new Set<string>();
  if (shouldQuarantineHead) {
    for (const ver of versionRes.rows) {
      const parsedSpec = parseJsonRecord(ver.spec_json);
      const rawToolName = parsedSpec['toolName'];
      if (typeof rawToolName === 'string' && rawToolName.trim().length > 0) {
        disabledToolNameSet.add(rawToolName.trim());
      }
    }
    if (capRow.slug.trim().length > 0) {
      disabledToolNameSet.add(capRow.slug.trim());
    }

    await client.query(
      `INSERT INTO opc.capability_head (
         company_id, capability_id, active_version_id, active_version, enabled, quarantined
       ) VALUES ($1, $2, NULL, NULL, false, true)
       ON CONFLICT (company_id, capability_id) DO UPDATE
         SET enabled = false,
             quarantined = true,
             head_cas_version = opc.capability_head.head_cas_version + 1,
             updated_at = clock_timestamp()`,
      [params.companyId, params.capabilityId],
    );
  }

  return {
    quarantinedCapabilityId: shouldQuarantineHead || quarantinedVersionIds.length > 0,
    quarantinedVersionIds,
    disabledToolNames: [...disabledToolNameSet].sort(),
  };
}

/**
 * Synchronous Two-Phase Source/Memory Revocation (`PublishCapability`, `human | service` only):
 * - Inserts immutable `opc.memory_revocation` tombstone and increments company `revocation_epoch`
 * - Traverses reverse `asset_lineage_edge` (`maxNodes` default `4096`)
 * - Synchronously appends `INVALIDATED` revisions + updates `memory_head` for all direct + derived memories
 * - Synchronously quarantines derived `capability_head` & `capability_version` rows
 * - Fails closed on lineage traversal overflow (`!impactComplete`) by quarantining all enabled
 *   tenant capabilities, marking all promoted memories stale, and emitting `memory.revocation.overflow_quarantine`.
 */
export async function revokeMemoryOrSource(
  bus: CommandBus,
  input: RevokeMemoryOrSourceInput,
): Promise<CommandExecutionResult<RevokeMemoryOrSourceResult>> {
  const targetMemoryId = input.memoryId !== undefined ? memoryId(input.memoryId) : null;
  const targetSourceRef = normalizeOptionalNonEmptyText(input.sourceRef, 'sourceRef');
  if (targetMemoryId === null && targetSourceRef === null) {
    throw new OpcError('VALIDATION_ERROR', 'Either memoryId or sourceRef must be provided');
  }
  const reason = assertNonEmptyText(input.reason, 'reason');
  const maxLineageNodes =
    input.maxLineageNodes !== undefined
      ? assertPositiveSafeInt(input.maxLineageNodes, 'maxLineageNodes')
      : DEFAULT_MAX_LINEAGE_NODES;

  const targetRef =
    targetMemoryId !== null && targetSourceRef !== null
      ? `${MEMORY_PREFIX}${targetMemoryId}|source:${targetSourceRef}`
      : targetMemoryId !== null
        ? `${MEMORY_PREFIX}${targetMemoryId}`
        : `source:${targetSourceRef}`;

  const execResult = await bus.execute<RevokeMemoryOrSourceResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'revoke_memory_or_source',
      memoryId: targetMemoryId,
      sourceRef: targetSourceRef,
      reason,
      maxLineageNodes,
    },
    resolveAuthContext: async (tx) => {
      if (targetMemoryId === null) {
        return {};
      }
      const identityRes = await tx.client.query<{ readonly company_id: string }>(
        'SELECT company_id FROM opc.memory_identity WHERE id = $1',
        [targetMemoryId],
      );
      const identityRow = identityRes.rows[0];
      if (identityRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Memory not found or access denied');
      }
      if (identityRow.company_id !== tx.companyId) {
        return {
          resource: {
            companyId: tx.companyId,
            nestedCompanyIds: [companyId(identityRow.company_id)],
          },
        };
      }
      return {};
    },
    handler: async (tx) => {
      const directMemoryIds = new Set<MemoryId>();
      if (targetMemoryId !== null) {
        directMemoryIds.add(targetMemoryId);
      }
      if (targetSourceRef !== null) {
        const sourceMemRes = await tx.client.query<{ readonly memory_id: string }>(
          `SELECT DISTINCT memory_id
           FROM opc.memory_revision
           WHERE company_id = $1 AND source_ref = $2
           ORDER BY memory_id ASC`,
          [tx.companyId, targetSourceRef],
        );
        for (const row of sourceMemRes.rows) {
          directMemoryIds.add(memoryId(row.memory_id));
        }
      }

      const edgeRes = await tx.client.query<{
        readonly source_ref: string;
        readonly target_ref: string;
        readonly relation: LineageRelation;
      }>(
        `SELECT source_ref, target_ref, relation
         FROM opc.asset_lineage_edge
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const allEdges: LineageEdgeSnapshot[] = edgeRes.rows.map((row) => ({
        sourceRef: row.source_ref,
        targetRef: row.target_ref,
        relation: row.relation,
      }));

      const traversalRoots: string[] = [...directMemoryIds]
        .sort()
        .map((id) => `${MEMORY_PREFIX}${id}`);
      if (targetSourceRef !== null) {
        const prefixedSourceRoot = targetSourceRef.startsWith('source:')
          ? targetSourceRef
          : `source:${targetSourceRef}`;
        traversalRoots.push(prefixedSourceRoot);
        if (
          prefixedSourceRoot !== targetSourceRef &&
          allEdges.some((edge) => edge.targetRef === targetSourceRef)
        ) {
          traversalRoots.push(targetSourceRef);
        }
      }

      const impactedRefsSet = new Set<string>();
      let impactComplete = true;

      for (const rootRef of traversalRoots) {
        const closure = validateLineageTraversal(allEdges, rootRef, {
          maxNodes: maxLineageNodes,
        });
        if (!closure.complete || closure.overflowed) {
          impactComplete = false;
        }
        for (const impactedRef of closure.impactedRefs) {
          impactedRefsSet.add(impactedRef);
          if (impactedRefsSet.size > maxLineageNodes) {
            impactComplete = false;
          }
        }
      }

      const impactedRefs = [...impactedRefsSet].sort();

      const epochRes = await tx.client.query<{ readonly max_epoch: string | number }>(
        `SELECT COALESCE(MAX(revocation_epoch), 0) AS max_epoch
         FROM opc.memory_revocation
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const revocationEpoch =
        parseSafeIntColumn(epochRes.rows[0]?.max_epoch ?? 0, 'memory_revocation.max_epoch') + 1;

      const revocationId = memoryRevocationId(randomUUID());
      const tombRes = await tx.client.query<{ readonly created_at: Date | string }>(
        `INSERT INTO opc.memory_revocation (
           company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
           reason, revocation_epoch, impact_complete, impacted_count, impacted_refs_json
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
         RETURNING created_at`,
        [
          tx.companyId,
          revocationId,
          targetRef,
          targetMemoryId,
          targetSourceRef,
          tx.actor.principalId,
          reason,
          revocationEpoch,
          impactComplete,
          impactedRefs.length,
          JSON.stringify(impactedRefs),
        ],
      );
      const createdAtIso = parseTimestampColumn(
        tombRes.rows[0]!.created_at,
        'memory_revocation.created_at',
      ).iso;

      // Partition impacted refs into memory IDs and capability / capability_version IDs
      const memoryIdsToInvalidate = new Set<MemoryId>(directMemoryIds);
      const capabilityIdsToQuarantine = new Set<CapabilityId>();
      const capabilityVersionTargets = new Map<string, CapabilityId>();

      for (const ref of impactedRefs) {
        if (ref.startsWith(MEMORY_PREFIX)) {
          const rawId = ref.slice(MEMORY_PREFIX.length);
          if (UUID_STRING_PATTERN.test(rawId)) {
            memoryIdsToInvalidate.add(memoryId(rawId));
          }
        } else if (ref.startsWith(CAPABILITY_PREFIX)) {
          const rawId = ref.slice(CAPABILITY_PREFIX.length);
          if (UUID_STRING_PATTERN.test(rawId)) {
            capabilityIdsToQuarantine.add(capabilityId(rawId));
          }
        } else if (ref.startsWith(CAPABILITY_VERSION_PREFIX)) {
          const rawVerId = ref.slice(CAPABILITY_VERSION_PREFIX.length);
          if (UUID_STRING_PATTERN.test(rawVerId)) {
            const capVerLookup = await tx.client.query<{ readonly capability_id: string }>(
              'SELECT capability_id FROM opc.capability_version WHERE company_id = $1 AND id = $2',
              [tx.companyId, rawVerId],
            );
            const capVerRow = capVerLookup.rows[0];
            if (capVerRow !== undefined) {
              capabilityVersionTargets.set(rawVerId, capabilityId(capVerRow.capability_id));
            }
          }
        }
      }

      let overflowQuarantined = false;
      let stalePromotedMemoryCount = 0;

      const overflowPromotedMemIds = new Set<MemoryId>();
      if (!impactComplete) {
        overflowQuarantined = true;
        const promotedIdsRes = await tx.client.query<{ readonly memory_id: string }>(
          `SELECT memory_id
           FROM opc.memory_head
           WHERE company_id = $1 AND latest_status = 'PROMOTED'
           ORDER BY memory_id ASC`,
          [tx.companyId],
        );
        for (const row of promotedIdsRes.rows) {
          overflowPromotedMemIds.add(memoryId(row.memory_id));
        }
      }

      const allMemoryIdsToLock = [...new Set<MemoryId>([...memoryIdsToInvalidate, ...overflowPromotedMemIds])].sort();
      const invalidatedMemoryIds: MemoryId[] = [];

      if (allMemoryIdsToLock.length > 0) {
        await tx.client.query(
          `SELECT id
           FROM opc.memory_identity
           WHERE company_id = $1 AND id = ANY($2::uuid[])
           ORDER BY id ASC
           FOR UPDATE`,
          [tx.companyId, allMemoryIdsToLock],
        );

        const headsRes = await tx.client.query<RawMemoryHeadRow>(
          `SELECT company_id, memory_id, current_version, latest_status, revocation_epoch, stale, head_cas_version, updated_at
           FROM opc.memory_head
           WHERE company_id = $1 AND memory_id = ANY($2::uuid[])
           ORDER BY memory_id ASC
           FOR UPDATE`,
          [tx.companyId, allMemoryIdsToLock],
        );

        for (const headRow of headsRes.rows) {
          const memId = memoryId(headRow.memory_id);
          const currentVer = parseSafeIntColumn(
            headRow.current_version,
            'memory_head.current_version',
          );
          const casVer = parseSafeIntColumn(
            headRow.head_cas_version,
            'memory_head.head_cas_version',
          );
          const currentEpoch = parseSafeIntColumn(
            headRow.revocation_epoch,
            'memory_head.revocation_epoch',
          );
          const nextEpoch = Math.max(currentEpoch, revocationEpoch);

          if (memoryIdsToInvalidate.has(memId)) {
            if (headRow.latest_status !== 'INVALIDATED' && headRow.latest_status !== 'DELETED') {
              assertMemoryStatusTransition(headRow.latest_status, 'INVALIDATED');
              const nextVersion = currentVer + 1;
              await cloneRevisionWithStatusInTx(tx.client, {
                companyId: tx.companyId,
                memoryId: memId,
                sourceVersion: currentVer,
                nextVersion,
                status: 'INVALIDATED',
                verificationId: null,
                verifiedVersion: null,
              });
              await updateMemoryHeadCasInTx(tx.client, {
                companyId: tx.companyId,
                memoryId: memId,
                expectedCasVersion: casVer,
                nextVersion,
                latestStatus: 'INVALIDATED',
                stale: true,
                revocationEpoch: nextEpoch,
              });
              invalidatedMemoryIds.push(memId);
            } else {
              await updateMemoryHeadCasInTx(tx.client, {
                companyId: tx.companyId,
                memoryId: memId,
                expectedCasVersion: casVer,
                nextVersion: currentVer,
                latestStatus: headRow.latest_status,
                stale: true,
                revocationEpoch: nextEpoch,
              });
              if (headRow.latest_status === 'INVALIDATED') {
                invalidatedMemoryIds.push(memId);
              }
            }
          } else if (overflowPromotedMemIds.has(memId) && headRow.latest_status === 'PROMOTED') {
            await updateMemoryHeadCasInTx(tx.client, {
              companyId: tx.companyId,
              memoryId: memId,
              expectedCasVersion: casVer,
              nextVersion: currentVer,
              latestStatus: headRow.latest_status,
              stale: true,
              revocationEpoch: nextEpoch,
            });
            stalePromotedMemoryCount += 1;
          }
        }
      }

      if (!impactComplete) {
        const overflowCapRes = await tx.client.query<{ readonly capability_id: string }>(
          `SELECT ci.id AS capability_id
           FROM opc.capability_identity ci
           WHERE ci.company_id = $1
             AND (
               EXISTS (
                 SELECT 1
                 FROM opc.capability_version cv
                 WHERE cv.company_id = ci.company_id
                   AND cv.capability_id = ci.id
                   AND cv.status NOT IN ('REJECTED', 'RETIRED', 'QUARANTINED')
               )
               OR EXISTS (
                 SELECT 1
                 FROM opc.capability_head ch
                 WHERE ch.company_id = ci.company_id
                   AND ch.capability_id = ci.id
                   AND (ch.enabled = true OR ch.quarantined = false)
               )
             )
           ORDER BY ci.id ASC`,
          [tx.companyId],
        );
        for (const row of overflowCapRes.rows) {
          capabilityIdsToQuarantine.add(capabilityId(row.capability_id));
        }
      }

      const allTargetCapIds = [
        ...new Set<CapabilityId>([
          ...capabilityIdsToQuarantine,
          ...capabilityVersionTargets.values(),
        ]),
      ].sort();

      if (allTargetCapIds.length > 0) {
        await tx.client.query(
          `SELECT id
           FROM opc.capability_identity
           WHERE company_id = $1 AND id = ANY($2::uuid[])
           ORDER BY id ASC
           FOR UPDATE`,
          [tx.companyId, allTargetCapIds],
        );
        await tx.client.query(
          `SELECT capability_id
           FROM opc.capability_head
           WHERE company_id = $1 AND capability_id = ANY($2::uuid[])
           ORDER BY capability_id ASC
           FOR UPDATE`,
          [tx.companyId, allTargetCapIds],
        );
      }

      const quarantinedCapabilityIdsSet = new Set<CapabilityId>();
      const quarantinedCapabilityVersionIdsSet = new Set<string>();
      const disabledToolNamesSet = new Set<string>();

      for (const capId of [...capabilityIdsToQuarantine].sort()) {
        const capReason =
          overflowQuarantined
            ? `Fail-closed overflow / revocation quarantine (${targetRef}): ${reason}`
            : `Revocation cascade (${targetRef}): ${reason}`;
        const res = await quarantineCapabilityVersionsAndHeadInTx(tx.client, {
          companyId: tx.companyId,
          capabilityId: capId,
          approverPrincipalId: tx.actor.principalId,
          reason: capReason,
        });
        if (res.quarantinedCapabilityId) {
          quarantinedCapabilityIdsSet.add(capId);
        }
        for (const verId of res.quarantinedVersionIds) {
          quarantinedCapabilityVersionIdsSet.add(verId);
        }
        for (const toolName of res.disabledToolNames) {
          disabledToolNamesSet.add(toolName);
        }
      }

      for (const [verId, capId] of [...capabilityVersionTargets.entries()].sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
      )) {
        if (capabilityIdsToQuarantine.has(capId)) {
          continue;
        }
        const res = await quarantineCapabilityVersionsAndHeadInTx(tx.client, {
          companyId: tx.companyId,
          capabilityId: capId,
          specificVersionId: verId,
          approverPrincipalId: tx.actor.principalId,
          reason: `Revocation cascade (${targetRef}): ${reason}`,
        });
        if (res.quarantinedCapabilityId) {
          quarantinedCapabilityIdsSet.add(capId);
        }
        for (const qVerId of res.quarantinedVersionIds) {
          quarantinedCapabilityVersionIdsSet.add(qVerId);
        }
        for (const toolName of res.disabledToolNames) {
          disabledToolNamesSet.add(toolName);
        }
      }

      const quarantinedCapabilityIds = [...quarantinedCapabilityIdsSet].sort();
      const quarantinedCapabilityVersionIds = [...quarantinedCapabilityVersionIdsSet].sort();
      const disabledToolNames = [...disabledToolNamesSet].sort();

      const events: CommandOutboxEventInput[] = [];
      if (overflowQuarantined) {
        events.push({
          eventType: 'memory.revocation.overflow_quarantine',
          aggregateType: 'memory_revocation',
          aggregateId: revocationId,
          correlationKey: targetRef,
          payload: {
            revocationId,
            targetRef,
            revocationEpoch,
            maxLineageNodes,
            impactedCount: impactedRefs.length,
            quarantinedCapabilityIds,
            stalePromotedMemoryCount,
          },
        });
      }
      events.push({
        eventType: 'memory.revoked',
        aggregateType: 'memory_revocation',
        aggregateId: revocationId,
        correlationKey: targetRef,
        payload: {
          revocationId,
          targetRef,
          memoryId: targetMemoryId,
          sourceRef: targetSourceRef,
          revocationEpoch,
          impactComplete,
          overflowQuarantined,
          invalidatedMemoryIds,
          quarantinedCapabilityIds,
          quarantinedCapabilityVersionIds,
        },
      });

      const result: RevokeMemoryOrSourceResult = {
        revocationId,
        companyId: tx.companyId,
        targetRef,
        memoryId: targetMemoryId,
        sourceRef: targetSourceRef,
        revocationEpoch,
        impactComplete,
        overflowQuarantined,
        impactedCount: impactedRefs.length,
        impactedRefs,
        invalidatedMemoryIds,
        quarantinedCapabilityIds,
        quarantinedCapabilityVersionIds,
        disabledToolNames,
        stalePromotedMemoryCount,
        createdAtIso,
      };

      return {
        result,
        targetType: 'memory_revocation',
        targetId: revocationId,
        auditSummary: `Revoked ${targetRef} (epoch=${revocationEpoch}, impactComplete=${impactComplete})`,
        events,
      };
    },
  });

  if (
    !execResult.replayed &&
    execResult.result.disabledToolNames.length > 0 &&
    input.onDisabled !== undefined
  ) {
    input.onDisabled(execResult.result.disabledToolNames);
  }

  return execResult;
}

async function fetchVisibleConflictsForMemoriesInTx(
  client: PoolClient,
  companyIdVal: CompanyId,
  actorPrincipalIdVal: PrincipalId,
  actorOrgIdVal: OrgId | null,
  nowIsoVal: string,
  memoryIds: readonly MemoryId[],
): Promise<readonly MemoryConflictView[]> {
  if (memoryIds.length === 0) {
    return [];
  }
  const res = await client.query<RawMemoryConflictRow>(
    `SELECT
       mc.company_id, mc.id, mc.scope_ref, mc.fact_key, mc.memory_id_a, mc.memory_id_b,
       mc.status, mc.winning_memory_id, mc.resolution_note, mc.resolved_by_principal_id,
       mc.resolved_at, mc.created_at
     FROM opc.memory_conflict mc
     JOIN opc.memory_identity mia
       ON mia.company_id = mc.company_id
      AND mia.id = mc.memory_id_a
     JOIN opc.memory_identity mib
       ON mib.company_id = mc.company_id
      AND mib.id = mc.memory_id_b
     WHERE mc.company_id = $1
       AND mc.status = 'OPEN'
       AND (mc.memory_id_a = ANY($4::uuid[]) OR mc.memory_id_b = ANY($4::uuid[]))
       AND ${buildMemoryAclSql('mia', '$1', '$2', '$3', '$5')}
       AND ${buildMemoryAclSql('mib', '$1', '$2', '$3', '$5')}
     ORDER BY mc.created_at ASC, mc.id ASC`,
    [companyIdVal, actorPrincipalIdVal, actorOrgIdVal, memoryIds, nowIsoVal],
  );
  return res.rows.map(mapMemoryConflictRow);
}

/**
 * ACL-first bi-temporal memory query (`QueryAuthorizedView`).
 * Resolves `max(version)` with `recorded_at <= asKnownAtIso` FIRST inside a MATERIALIZED CTE,
 * and ONLY THEN enforces `PROMOTED`, non-`Policy`, valid window, and non-revoked filters.
 */
export async function queryBiTemporalMemory(
  bus: CommandBus,
  input: QueryBiTemporalMemoryInput,
): Promise<CommandExecutionResult<QueryBiTemporalMemoryResult>> {
  const asKnownAtInput =
    input.asKnownAtIso !== undefined
      ? parseIsoTimestamp(input.asKnownAtIso, 'asKnownAtIso')
      : null;
  const effectiveAtInput =
    input.effectiveAtIso !== undefined
      ? parseIsoTimestamp(input.effectiveAtIso, 'effectiveAtIso')
      : null;
  const scopeRef = normalizeOptionalNonEmptyText(input.scopeRef, 'scopeRef');
  const factKey = normalizeOptionalNonEmptyText(input.factKey, 'factKey');
  const purpose = normalizeOptionalNonEmptyText(input.purpose, 'purpose');
  const rightsRef = normalizeOptionalNonEmptyText(input.rightsRef, 'rightsRef');
  const kind =
    input.kind !== undefined
      ? assertValidEnum<MemoryKind>(input.kind, MEMORY_KIND_SET, 'kind')
      : null;
  const includeOpenConflicts = input.includeOpenConflicts ?? true;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<QueryBiTemporalMemoryResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'QueryBiTemporalMemory',
      asKnownAtIso: asKnownAtInput?.iso ?? null,
      effectiveAtIso: effectiveAtInput?.iso ?? null,
      scopeRef,
      factKey,
      purpose,
      rightsRef,
      kind,
      includeOpenConflicts,
      limit,
    },
    handler: async (tx) => {
      const { asKnownAt, effectiveAt } = await resolveQueryBoundsInTx(
        tx.client,
        asKnownAtInput?.iso ?? null,
        effectiveAtInput?.iso ?? null,
      );
      const isHistoricalQuery = asKnownAtInput !== null;

      const res = await tx.client.query<RawMemoryRevisionRow>(
        `WITH authorized_latest AS MATERIALIZED (
           SELECT DISTINCT ON (mr.memory_id)
             ${MEMORY_REVISION_SELECT_FIELDS},
             mr.valid_from,
             mr.valid_until
           FROM opc.memory_identity mi
           JOIN opc.memory_revision mr
             ON mr.company_id = mi.company_id
            AND mr.memory_id = mi.id
           WHERE mi.company_id = $1
             AND ${buildMemoryAclSql('mi', '$1', '$2', '$3', '$13')}
             AND ($4::text IS NULL OR mi.scope_ref = $4)
             AND ($5::text IS NULL OR mi.fact_key = $5)
             AND ($6::text IS NULL OR mi.purpose = $6)
             AND mr.recorded_at <= $7::timestamptz
           ORDER BY mr.memory_id ASC, mr.version DESC
         )
         SELECT latest.*
         FROM authorized_latest latest
         JOIN opc.memory_head mh
           ON mh.company_id = latest.company_id
          AND mh.memory_id = latest.memory_id
         WHERE latest.status = 'PROMOTED'
           AND latest.epistemic_type <> 'Policy'
           AND (
             mh.stale = false
             OR (
               $12::boolean = true
               AND NOT EXISTS (
                 SELECT 1
                 FROM opc.memory_revocation ov
                 WHERE ov.company_id = $1
                   AND ov.impact_complete = false
                   AND ov.created_at <= $7::timestamptz
               )
             )
           )
           AND latest.valid_from <= $8::timestamptz
           AND (latest.valid_until IS NULL OR $8::timestamptz < latest.valid_until)
           AND ($9::text IS NULL OR latest.rights_ref = $9)
           AND ($10::text IS NULL OR latest.kind = $10)
           AND NOT EXISTS (
             SELECT 1
             FROM opc.memory_revocation r
             WHERE r.company_id = $1
               AND (
                 r.memory_id = latest.memory_id
                 OR r.source_ref = latest.source_ref
                 OR r.impacted_refs_json ? ('memory:' || latest.memory_id::text)
               )
           )
         ORDER BY latest.memory_id ASC
         LIMIT $11`,
        [
          tx.companyId,
          tx.actor.principalId,
          tx.actor.orgId,
          scopeRef,
          factKey,
          purpose,
          asKnownAt.iso,
          effectiveAt.iso,
          rightsRef,
          kind,
          limit,
          isHistoricalQuery,
          tx.nowIso,
        ],
      );

      const mapped = res.rows.map(mapMemoryRevisionRow);
      const byMemoryId = new Map<MemoryId, MemoryRevisionView>(
        mapped.map((view) => [view.memoryId, view]),
      );
      const checkedSnapshots = selectVisibleMemoryRevisions(
        mapped.map((view) => toBiTemporalSnapshotForWindow(view, effectiveAt)),
        {
          asKnownAtMs: asKnownAt.ms,
          effectiveAtMs: effectiveAt.ms,
        },
      );
      const memories = checkedSnapshots.map((snap) => byMemoryId.get(snap.memoryId)!);

      const openConflicts = includeOpenConflicts
        ? await fetchVisibleConflictsForMemoriesInTx(
            tx.client,
            tx.companyId,
            tx.actor.principalId,
            tx.actor.orgId,
            tx.nowIso,
            memories.map((m) => m.memoryId),
          )
        : [];

      return {
        result: {
          asKnownAtIso: asKnownAt.iso,
          effectiveAtIso: effectiveAt.iso,
          memories,
          openConflicts,
        },
        targetType: 'memory',
        targetId: tx.companyId,
        auditSummary: `Queried bi-temporal memory (${memories.length} visible)`,
      };
    },
  });
}

/**
 * ACL-first bilingual (EN+ZH) Hybrid RAG (`QueryAuthorizedView`).
 * Applies tenant, principal ACL, scope/purpose/rights, bi-temporal max(version) anti-fallback,
 * and non-revoked filtering inside a MATERIALIZED CTE BEFORE `pgvector` `<=>` cosine distance
 * or PostgreSQL `ts_rank_cd`, then fuses candidates with `@opc/domain`'s exact `fuseHybridRrf`.
 */
async function assertExternalEmbeddingReadAllowedInTx(
  tx: LockedCommandTx,
  params: { readonly providerId: string; readonly view: string },
): Promise<void> {
  if (tx.guard.stopped) {
    tx.recordPostRollbackDeniedAudit?.({
      companyId: tx.companyId,
      principalId: tx.actor.principalId,
      operation: 'QueryAuthorizedView',
      targetType: 'company_guard',
      targetId: tx.companyId,
      reason: 'Outbound embedding blocked while company is stopped',
      metadata: {
        providerId: params.providerId,
        view: params.view,
      },
    });
    throw new OpcError(
      'COMPANY_STOPPED',
      'Outbound embedding requests are blocked while company is stopped',
    );
  }

  const regRes = await tx.client.query<{ readonly exists: string | null }>(
    `SELECT to_regclass('opc.provider_continuity_plan')::text AS exists`,
  );
  if (regRes.rows[0]?.exists !== null && regRes.rows[0]?.exists !== undefined) {
    const tierRes = await tx.client.query<{ readonly degradation_tier: string }>(
      `SELECT degradation_tier
       FROM opc.provider_continuity_plan
       WHERE company_id = $1
         AND degradation_tier IN ('SAFE_STOP', 'READ_ONLY')`,
      [tx.companyId],
    );
    const hasSafeStop = tierRes.rows.some((r) => r.degradation_tier === 'SAFE_STOP');
    const hasReadOnly = tierRes.rows.some((r) => r.degradation_tier === 'READ_ONLY');
    if (hasSafeStop || hasReadOnly) {
      const tier = hasSafeStop ? 'SAFE_STOP' : 'READ_ONLY';
      tx.recordPostRollbackDeniedAudit?.({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: 'QueryAuthorizedView',
        targetType: 'provider_continuity_plan',
        targetId: tx.companyId,
        reason: `Outbound embedding blocked under continuity ${tier}`,
        metadata: {
          providerId: params.providerId,
          view: params.view,
          degradationTier: tier,
        },
      });
      throw new OpcError(
        hasSafeStop ? 'COMPANY_STOPPED' : 'FORBIDDEN',
        'Outbound embedding requests are blocked under continuity SAFE_STOP/READ_ONLY',
      );
    }
  }

  if (tx.actor.kind === 'agent' && tx.actor.agentLifecycle !== 'ACTIVE') {
    tx.recordPostRollbackDeniedAudit?.({
      companyId: tx.companyId,
      principalId: tx.actor.principalId,
      operation: 'QueryAuthorizedView',
      targetType: 'principal',
      targetId: tx.actor.principalId,
      reason: 'Outbound embedding blocked for execution-revoked agent principal',
      metadata: {
        providerId: params.providerId,
        view: params.view,
        agentLifecycle: tx.actor.agentLifecycle,
      },
    });
    throw new OpcError(
      'FORBIDDEN',
      'Outbound embedding requests are blocked for execution-revoked agent principal',
    );
  }
}

export async function queryHybridRag(
  bus: CommandBus,
  embeddingProvider: EmbeddingProviderPort,
  input: QueryHybridRagInput,
): Promise<CommandExecutionResult<QueryHybridRagResult>> {
  const queryText = assertNonEmptyText(input.queryText, 'queryText');
  const asKnownAtInput =
    input.asKnownAtIso !== undefined
      ? parseIsoTimestamp(input.asKnownAtIso, 'asKnownAtIso')
      : null;
  const effectiveAtInput =
    input.effectiveAtIso !== undefined
      ? parseIsoTimestamp(input.effectiveAtIso, 'effectiveAtIso')
      : null;
  const scopeRef = normalizeOptionalNonEmptyText(input.scopeRef, 'scopeRef');
  const factKey = normalizeOptionalNonEmptyText(input.factKey, 'factKey');
  const purpose = normalizeOptionalNonEmptyText(input.purpose, 'purpose');
  const rightsRef = normalizeOptionalNonEmptyText(input.rightsRef, 'rightsRef');
  const kind =
    input.kind !== undefined
      ? assertValidEnum<MemoryKind>(input.kind, MEMORY_KIND_SET, 'kind')
      : null;
  const limit = parseLimit(input.limit, 10, 100);
  const candidateLimit =
    input.candidateLimit !== undefined
      ? parseLimit(input.candidateLimit, Math.max(limit * 4, 40), 200)
      : Math.min(200, Math.max(limit * 4, 40));
  const rrfK =
    input.rrfK !== undefined ? assertPositiveSafeInt(input.rrfK, 'rrfK') : DEFAULT_RRF_K;

  const descriptor = embeddingProvider.describe();
  const indexVersion = assertNonEmptyText(descriptor.indexVersion, 'embeddingProvider.indexVersion');
  const isExternalEmbedding = descriptor.transport !== 'local';

  const payload = {
    view: 'QueryHybridRag',
    queryText,
    indexVersion,
    asKnownAtIso: asKnownAtInput?.iso ?? null,
    effectiveAtIso: effectiveAtInput?.iso ?? null,
    scopeRef,
    factKey,
    purpose,
    rightsRef,
    kind,
    limit,
    candidateLimit,
    rrfK,
  };

  // F-001: Authorize principal and enforce outbound stop/continuity/revocation guards for
  // non-local embedding providers BEFORE invoking embeddingProvider.embed(...) outside any DB tx.
  const preflight = await bus.preflightAuthorizeAndCheckReceipt<QueryHybridRagResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload,
    ...(isExternalEmbedding
      ? {
          preflightCheck: async (tx) => {
            await assertExternalEmbeddingReadAllowedInTx(tx, {
              providerId: descriptor.providerId,
              view: 'QueryHybridRag',
            });
          },
        }
      : {}),
  });
  if (preflight.replayed) {
    return preflight.result;
  }

  const queryVector = await embeddingProvider.embed(queryText);
  const queryVectorLiteral = formatPgVectorLiteral(queryVector, 64);
  const tsQueryString = buildSafeTsQueryString(queryText);

  return await bus.execute<QueryHybridRagResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload,
    handler: async (tx) => {
      const { asKnownAt, effectiveAt } = await resolveQueryBoundsInTx(
        tx.client,
        asKnownAtInput?.iso ?? null,
        effectiveAtInput?.iso ?? null,
      );

      interface RawHybridCandidateRow extends RawMemoryRevisionRow {
        readonly dense_rank_pos: string | number | null;
        readonly dense_distance: number | null;
        readonly lexical_rank_pos: string | number | null;
        readonly lexical_score: number | null;
      }

      const res = await tx.client.query<RawHybridCandidateRow>(
        `WITH authorized_latest AS MATERIALIZED (
           SELECT DISTINCT ON (mr.memory_id)
             ${MEMORY_REVISION_SELECT_FIELDS},
             mr.valid_from,
             mr.valid_until,
             mr.embedding,
             mr.search_tsv
           FROM opc.memory_identity mi
           JOIN opc.memory_revision mr
             ON mr.company_id = mi.company_id
            AND mr.memory_id = mi.id
           WHERE mi.company_id = $1
             AND ${buildMemoryAclSql('mi', '$1', '$2', '$3', '$15')}
             AND ($4::text IS NULL OR mi.scope_ref = $4)
             AND ($5::text IS NULL OR mi.fact_key = $5)
             AND ($6::text IS NULL OR mi.purpose = $6)
             AND mr.recorded_at <= $7::timestamptz
           ORDER BY mr.memory_id ASC, mr.version DESC
         ),
         visible_memories AS MATERIALIZED (
           SELECT latest.*
           FROM authorized_latest latest
           JOIN opc.memory_head mh
             ON mh.company_id = latest.company_id
            AND mh.memory_id = latest.memory_id
           WHERE latest.status = 'PROMOTED'
             AND latest.epistemic_type <> 'Policy'
             AND mh.stale = false
             AND latest.valid_from <= $8::timestamptz
             AND (latest.valid_until IS NULL OR $8::timestamptz < latest.valid_until)
             AND ($9::text IS NULL OR latest.rights_ref = $9)
             AND ($10::text IS NULL OR latest.kind = $10)
             AND NOT EXISTS (
               SELECT 1
               FROM opc.memory_revocation r
               WHERE r.company_id = $1
                 AND (
                   r.memory_id = latest.memory_id
                   OR r.source_ref = latest.source_ref
                   OR r.impacted_refs_json ? ('memory:' || latest.memory_id::text)
                 )
             )
         ),
         dense_candidates AS (
           SELECT
             vm.memory_id,
             ROW_NUMBER() OVER (ORDER BY (vm.embedding <=> $11::vector) ASC, vm.memory_id ASC) AS dense_rank_pos,
             (vm.embedding <=> $11::vector)::double precision AS dense_distance
           FROM visible_memories vm
           WHERE vm.embedding_index_version = $12
           ORDER BY (vm.embedding <=> $11::vector) ASC, vm.memory_id ASC
           LIMIT $13
         ),
         lexical_candidates AS (
           SELECT
             vm.memory_id,
             ROW_NUMBER() OVER (
               ORDER BY ts_rank_cd(vm.search_tsv, to_tsquery('simple', $14)) DESC, vm.memory_id ASC
             ) AS lexical_rank_pos,
             ts_rank_cd(vm.search_tsv, to_tsquery('simple', $14))::double precision AS lexical_score
           FROM visible_memories vm
           WHERE $14::text IS NOT NULL
             AND vm.search_tsv @@ to_tsquery('simple', $14)
           ORDER BY ts_rank_cd(vm.search_tsv, to_tsquery('simple', $14)) DESC, vm.memory_id ASC
           LIMIT $13
         )
         SELECT
           vm.company_id,
           vm.revision_id,
           vm.memory_id,
           vm.owner_principal_id,
           vm.org_id,
           vm.scope_ref,
           vm.fact_key,
           vm.purpose,
           vm.version,
           vm.previous_version,
           vm.kind,
           vm.epistemic_type,
           vm.status,
           vm.title,
           vm.content_text,
           vm.content_ref,
           vm.content_hash,
           vm.source_ref,
           vm.rights_ref,
           vm.proposer_principal_id,
           vm.evidence_refs_json,
           vm.valid_from_iso,
           vm.valid_until_iso,
           vm.recorded_at_iso,
           vm.verification_id,
           vm.verified_version,
           vm.embedding_index_version,
           dc.dense_rank_pos,
           dc.dense_distance,
           lc.lexical_rank_pos,
           lc.lexical_score
         FROM visible_memories vm
         LEFT JOIN dense_candidates dc ON dc.memory_id = vm.memory_id
         LEFT JOIN lexical_candidates lc ON lc.memory_id = vm.memory_id
         WHERE dc.memory_id IS NOT NULL OR lc.memory_id IS NOT NULL`,
        [
          tx.companyId,
          tx.actor.principalId,
          tx.actor.orgId,
          scopeRef,
          factKey,
          purpose,
          asKnownAt.iso,
          effectiveAt.iso,
          rightsRef,
          kind,
          queryVectorLiteral,
          indexVersion,
          candidateLimit,
          tsQueryString,
          tx.nowIso,
        ],
      );

      const candidateViews = new Map<MemoryId, MemoryRevisionView>();
      const denseEntries: { readonly ref: MemoryId; readonly pos: number; readonly dist: number }[] =
        [];
      const lexicalEntries: {
        readonly ref: MemoryId;
        readonly pos: number;
        readonly score: number;
      }[] = [];
      const denseDistanceById = new Map<string, number>();
      const lexicalScoreById = new Map<string, number>();

      for (const row of res.rows) {
        const view = mapMemoryRevisionRow(row);
        candidateViews.set(view.memoryId, view);

        if (row.dense_rank_pos !== null && row.dense_distance !== null) {
          const pos = parseSafeIntColumn(row.dense_rank_pos, 'dense_rank_pos');
          denseEntries.push({ ref: view.memoryId, pos, dist: row.dense_distance });
          denseDistanceById.set(view.memoryId, row.dense_distance);
        }
        if (row.lexical_rank_pos !== null && row.lexical_score !== null) {
          const pos = parseSafeIntColumn(row.lexical_rank_pos, 'lexical_rank_pos');
          lexicalEntries.push({ ref: view.memoryId, pos, score: row.lexical_score });
          lexicalScoreById.set(view.memoryId, row.lexical_score);
        }
      }

      // Cross-verify visibility with @opc/domain pure selector
      const visibleIds = new Set(
        selectVisibleMemoryRevisions(
          [...candidateViews.values()].map((view) => toBiTemporalSnapshotForWindow(view, effectiveAt)),
          { asKnownAtMs: asKnownAt.ms, effectiveAtMs: effectiveAt.ms },
        ).map((s) => s.memoryId),
      );

      denseEntries.sort((a, b) => a.pos - b.pos);
      lexicalEntries.sort((a, b) => a.pos - b.pos);

      const denseRefs = denseEntries.filter((e) => visibleIds.has(e.ref)).map((e) => e.ref);
      const lexicalRefs = lexicalEntries.filter((e) => visibleIds.has(e.ref)).map((e) => e.ref);

      const fused = fuseHybridRrf(denseRefs, lexicalRefs, { k: rrfK, limit });

      const hits: HybridRagHit[] = fused.map((entry) => ({
        rank: entry.rank,
        denseRank: entry.denseRank,
        lexicalRank: entry.lexicalRank,
        denseDistance: denseDistanceById.get(entry.ref) ?? null,
        lexicalScore: lexicalScoreById.get(entry.ref) ?? null,
        rrfScoreNum: entry.scoreNum.toString(),
        rrfScoreDen: entry.scoreDen.toString(),
        rrfScore: entry.score,
        memory: candidateViews.get(memoryId(entry.ref))!,
      }));

      return {
        result: {
          queryText,
          indexVersion,
          asKnownAtIso: asKnownAt.iso,
          effectiveAtIso: effectiveAt.iso,
          hits,
        },
        targetType: 'memory',
        targetId: tx.companyId,
        auditSummary: `Hybrid RAG retrieved ${hits.length} hits (${indexVersion})`,
      };
    },
  });
}

/**
 * Lists ACL-authorized memories with their current `memory_head` and latest revision (`QueryAuthorizedView`).
 */
export async function listMemories(
  bus: CommandBus,
  input: ListMemoriesInput,
): Promise<CommandExecutionResult<readonly MemoryListEntryView[]>> {
  const scopeRef = normalizeOptionalNonEmptyText(input.scopeRef, 'scopeRef');
  const factKey = normalizeOptionalNonEmptyText(input.factKey, 'factKey');
  const purpose = normalizeOptionalNonEmptyText(input.purpose, 'purpose');
  const rightsRef = normalizeOptionalNonEmptyText(input.rightsRef, 'rightsRef');
  const kind =
    input.kind !== undefined
      ? assertValidEnum<MemoryKind>(input.kind, MEMORY_KIND_SET, 'kind')
      : null;
  const epistemicType =
    input.epistemicType !== undefined
      ? assertValidEnum<EpistemicType>(input.epistemicType, EPISTEMIC_TYPE_SET, 'epistemicType')
      : null;
  const status =
    input.status !== undefined
      ? assertValidEnum<MemoryStatus>(input.status, MEMORY_STATUS_SET, 'status')
      : null;
  const stale = input.stale ?? null;
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly MemoryListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListMemories',
      scopeRef,
      factKey,
      purpose,
      rightsRef,
      kind,
      epistemicType,
      status,
      stale,
      limit,
    },
    handler: async (tx) => {
      interface RawListMemoryRow extends RawMemoryRevisionRow {
        readonly head_current_version: string | number;
        readonly head_latest_status: MemoryStatus;
        readonly head_revocation_epoch: string | number;
        readonly head_stale: boolean;
        readonly head_cas_version: string | number;
        readonly head_updated_at: Date | string;
      }

      const res = await tx.client.query<RawListMemoryRow>(
        `SELECT
           ${MEMORY_REVISION_SELECT_FIELDS},
           mh.current_version AS head_current_version,
           mh.latest_status AS head_latest_status,
           mh.revocation_epoch AS head_revocation_epoch,
           mh.stale AS head_stale,
           mh.head_cas_version AS head_cas_version,
           mh.updated_at AS head_updated_at
         FROM opc.memory_identity mi
         JOIN opc.memory_head mh
           ON mh.company_id = mi.company_id
          AND mh.memory_id = mi.id
         JOIN opc.memory_revision mr
           ON mr.company_id = mh.company_id
          AND mr.memory_id = mh.memory_id
          AND mr.version = mh.current_version
         WHERE mi.company_id = $1
           AND ${buildMemoryAclSql('mi', '$1', '$2', '$3', '$13')}
           AND ($4::text IS NULL OR mi.scope_ref = $4)
           AND ($5::text IS NULL OR mi.fact_key = $5)
           AND ($6::text IS NULL OR mi.purpose = $6)
           AND ($7::text IS NULL OR mr.rights_ref = $7)
           AND ($8::text IS NULL OR mr.kind = $8)
           AND ($9::text IS NULL OR mr.epistemic_type = $9)
           AND ($10::text IS NULL OR mh.latest_status = $10)
           AND ($11::boolean IS NULL OR mh.stale = $11)
         ORDER BY mh.updated_at DESC, mi.id ASC
         LIMIT $12`,
        [
          tx.companyId,
          tx.actor.principalId,
          tx.actor.orgId,
          scopeRef,
          factKey,
          purpose,
          rightsRef,
          kind,
          epistemicType,
          status,
          stale,
          limit,
          tx.nowIso,
        ],
      );

      const entries: MemoryListEntryView[] = res.rows.map((row) => ({
        memory: mapMemoryRevisionRow(row),
        head: mapMemoryHeadRow({
          company_id: row.company_id,
          memory_id: row.memory_id,
          current_version: row.head_current_version,
          latest_status: row.head_latest_status,
          revocation_epoch: row.head_revocation_epoch,
          stale: row.head_stale,
          head_cas_version: row.head_cas_version,
          updated_at: row.head_updated_at,
        }),
      }));

      return {
        result: entries,
        targetType: 'memory',
        targetId: tx.companyId,
        auditSummary: `Listed ${entries.length} authorized memories`,
      };
    },
  });
}

/**
 * Lists ACL-authorized memory conflicts (`QueryAuthorizedView`), requiring read ACL
 * on BOTH sides of each conflict pair so inaccessible memories are never leaked.
 */
export async function listMemoryConflicts(
  bus: CommandBus,
  input: ListMemoryConflictsInput,
): Promise<CommandExecutionResult<readonly MemoryConflictView[]>> {
  const status =
    input.status !== undefined
      ? assertValidEnum<'OPEN' | 'RESOLVED'>(
          input.status,
          new Set(['OPEN', 'RESOLVED']),
          'status',
        )
      : null;
  const scopeRef = normalizeOptionalNonEmptyText(input.scopeRef, 'scopeRef');
  const factKey = normalizeOptionalNonEmptyText(input.factKey, 'factKey');
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly MemoryConflictView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListMemoryConflicts',
      status,
      scopeRef,
      factKey,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawMemoryConflictRow>(
        `SELECT
           mc.company_id, mc.id, mc.scope_ref, mc.fact_key, mc.memory_id_a, mc.memory_id_b,
           mc.status, mc.winning_memory_id, mc.resolution_note, mc.resolved_by_principal_id,
           mc.resolved_at, mc.created_at
         FROM opc.memory_conflict mc
         JOIN opc.memory_identity mia
           ON mia.company_id = mc.company_id
          AND mia.id = mc.memory_id_a
         JOIN opc.memory_identity mib
           ON mib.company_id = mc.company_id
          AND mib.id = mc.memory_id_b
         WHERE mc.company_id = $1
           AND ($4::text IS NULL OR mc.status = $4)
           AND ($5::text IS NULL OR mc.scope_ref = $5)
           AND ($6::text IS NULL OR mc.fact_key = $6)
           AND ${buildMemoryAclSql('mia', '$1', '$2', '$3', '$8')}
           AND ${buildMemoryAclSql('mib', '$1', '$2', '$3', '$8')}
         ORDER BY mc.created_at DESC, mc.id ASC
         LIMIT $7`,
        [
          tx.companyId,
          tx.actor.principalId,
          tx.actor.orgId,
          status,
          scopeRef,
          factKey,
          limit,
          tx.nowIso,
        ],
      );

      const conflicts = res.rows.map(mapMemoryConflictRow);
      return {
        result: conflicts,
        targetType: 'memory_conflict',
        targetId: tx.companyId,
        auditSummary: `Listed ${conflicts.length} memory conflicts`,
      };
    },
  });
}
