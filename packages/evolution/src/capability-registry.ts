import { randomUUID } from 'node:crypto';
import {
  CAPABILITY_KINDS,
  CAPABILITY_VERSION_STATUSES,
  EVALUATION_VERDICTS,
  assertCapabilityVersionTransition,
  validateCapabilityComposition,
  validateLineageTraversal,
  validateProfileMetricConservation,
  type CapabilityCompositionEdge,
  type CapabilityCompositionNode,
  type CapabilityKind,
  type CapabilityVersionStatus,
  type EvaluationVerdict,
  type LineageEdgeSnapshot,
  type LineageRelation,
} from '@opc/domain';
import {
  CommandBus,
  assertNonEmptyText,
  assertNonNegativePgInt32,
  assertPositiveSafeInt,
  assertUuidString,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  serializeJsonObject,
  wasDeniedAuditRecorded,
  type CommandExecutionResult,
  type CommandHandlerOutput,
  type CommandOutboxEventInput,
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
  type TrustedActorSnapshot,
} from '@opc/kernel';
import {
  OpcError,
  capabilityId,
  capabilityReleaseId,
  companyId,
  evaluationId,
  lineageEdgeId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  type CapabilityId,
  type CapabilityReleaseId,
  type CompanyId,
  type EvaluationId,
  type LineageEdgeId,
  type MicroUsd,
  type OrgId,
  type PrincipalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const SAFE_SLUG_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_REF_PATTERN = /^(memory|source|capability|capability_version):(.*)$/i;
const MAX_CLOSURE_NODES = 4096;
const FORBIDDEN_SLUGS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const CAPABILITY_KIND_SET: ReadonlySet<string> = new Set(CAPABILITY_KINDS);
const CAPABILITY_VERSION_STATUS_SET: ReadonlySet<string> = new Set(CAPABILITY_VERSION_STATUSES);
const EVALUATION_VERDICT_SET: ReadonlySet<string> = new Set(EVALUATION_VERDICTS);
const NETWORK_MODE_SET: ReadonlySet<string> = new Set(['none', 'restricted']);
const TERMINAL_STATUS_SET: ReadonlySet<CapabilityVersionStatus> = new Set(['REJECTED', 'RETIRED']);
const DISPATCHABLE_STATUS_SET: ReadonlySet<CapabilityVersionStatus> = new Set(['ACTIVE', 'CANARY']);

export type CapabilityNetworkMode = 'none' | 'restricted';
export type CapabilityReleaseAction =
  | 'CANARY'
  | 'PROMOTE'
  | 'DEPRECATE'
  | 'QUARANTINE'
  | 'REVOKE'
  | 'RETIRE';

export interface CapabilityScopeCeiling {
  readonly allowedPermissions?: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly maxCostMicroUsd?: MicroUsd;
  readonly networkMode?: CapabilityNetworkMode;
}

export interface CapabilityScopeCeilingView {
  readonly allowedPermissions?: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly maxCostMicroUsd?: string;
  readonly networkMode?: CapabilityNetworkMode;
}

export interface CapabilityCompositionInput {
  readonly nodes: readonly CapabilityCompositionNode[];
  readonly edges: readonly CapabilityCompositionEdge[];
  readonly budgetCeilingMicroUsd: MicroUsd;
}

export interface CapabilityIdentityView {
  readonly capabilityId: CapabilityId;
  readonly companyId: CompanyId;
  readonly slug: string;
  readonly kind: CapabilityKind;
  readonly ownerOrgId: OrgId | null;
  readonly ownerPrincipalId: PrincipalId;
  readonly description: string;
  readonly createdAtIso: string;
}

export interface CapabilityVersionView {
  readonly versionId: string;
  readonly capabilityId: CapabilityId;
  readonly companyId: CompanyId;
  readonly version: number;
  readonly kind: CapabilityKind;
  readonly status: CapabilityVersionStatus;
  readonly producerPrincipalId: PrincipalId;
  readonly contentHash: string;
  readonly artifactRef: string | null;
  readonly spec: Record<string, unknown>;
  readonly scopeCeiling: CapabilityScopeCeilingView;
  readonly dependencies: readonly CapabilityId[];
  readonly worstCaseCostMicroUsd: string;
  readonly lastEvaluationId: EvaluationId | null;
  readonly lastQuarantinedEvalId: EvaluationId | null;
  readonly quarantinedAtIso: string | null;
  readonly quarantinedAtSeq: string | null;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface CapabilityHeadView {
  readonly capabilityId: CapabilityId;
  readonly companyId: CompanyId;
  readonly activeVersionId: string | null;
  readonly activeVersion: number | null;
  readonly enabled: boolean;
  readonly quarantined: boolean;
  readonly headCasVersion: number;
  readonly updatedAtIso: string;
}

export interface CapabilityEvaluationView {
  readonly evaluationId: EvaluationId;
  readonly companyId: CompanyId;
  readonly capabilityVersionId: string;
  readonly producerPrincipalId: PrincipalId;
  readonly reviewerPrincipalId: PrincipalId;
  readonly datasetRef: string;
  readonly datasetHash: string;
  readonly rubricHash: string;
  readonly verdict: EvaluationVerdict;
  readonly evidenceRef: string | null;
  readonly report: Record<string, unknown>;
  readonly evalSeq: string;
  readonly createdAtIso: string;
}

export interface CapabilityProfileMetricView {
  readonly metricId: string;
  readonly companyId: CompanyId;
  readonly capabilityVersionId: string;
  readonly evaluationId: EvaluationId;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly passRateBps: number;
  readonly unknownRateBps: number;
  readonly p95LatencyMs: number;
  readonly avgCostMicroUsd: string;
  readonly createdAtIso: string;
}

export interface CapabilityReleaseView {
  readonly releaseId: CapabilityReleaseId;
  readonly companyId: CompanyId;
  readonly capabilityId: CapabilityId;
  readonly capabilityVersionId: string;
  readonly version: number;
  readonly evaluationId: EvaluationId | null;
  readonly approverPrincipalId: PrincipalId;
  readonly action: CapabilityReleaseAction;
  readonly reason: string;
  readonly createdAtIso: string;
}

export interface CapabilityLineageEdgeView {
  readonly edgeId: LineageEdgeId;
  readonly companyId: CompanyId;
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relation: LineageRelation;
  readonly createdByPrincipalId: PrincipalId;
  readonly metadata: Record<string, unknown>;
  readonly createdAtIso: string;
}

export interface RegisterCapabilityVersionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly slug: string;
  readonly kind: CapabilityKind;
  readonly ownerOrgId?: OrgId | null;
  readonly description?: string;
  readonly contentHash: string;
  readonly artifactRef?: string | null;
  readonly spec?: Record<string, unknown>;
  readonly scopeCeiling?: CapabilityScopeCeiling;
  readonly upperScopeCeiling?: CapabilityScopeCeiling;
  readonly dependencies?: readonly CapabilityId[];
  readonly sourceMemoryRefs?: readonly string[];
  readonly worstCaseCostMicroUsd?: MicroUsd;
  readonly composition?: CapabilityCompositionInput;
}

export interface RegisterCapabilityVersionResult {
  readonly capability: CapabilityIdentityView;
  readonly version: CapabilityVersionView;
  readonly head: CapabilityHeadView;
  readonly lineageEdges: readonly CapabilityLineageEdgeView[];
  readonly createdNewIdentity: boolean;
}

export interface CapabilityProfileMetricInput {
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly p95LatencyMs?: number;
  readonly avgCostMicroUsd?: MicroUsd;
}

export interface RecordCapabilityEvaluationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly capabilityVersionId: string;
  readonly datasetRef: string;
  readonly datasetHash: string;
  readonly rubricHash: string;
  readonly verdict: EvaluationVerdict;
  readonly evidenceRef?: string | null;
  readonly report?: Record<string, unknown>;
  readonly profileMetrics?: CapabilityProfileMetricInput;
}

export interface RecordCapabilityEvaluationResult {
  readonly evaluation: CapabilityEvaluationView;
  readonly profileMetric: CapabilityProfileMetricView | null;
  readonly version: CapabilityVersionView;
}

export interface TransitionCapabilityVersionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly capabilityVersionId: string;
  readonly targetStatus: CapabilityVersionStatus;
  readonly reason?: string;
}

export interface TransitionCapabilityVersionResult {
  readonly capability: CapabilityIdentityView;
  readonly version: CapabilityVersionView;
  readonly head: CapabilityHeadView;
  readonly release: CapabilityReleaseView | null;
}

export interface PublishCapabilityInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly capabilityId?: CapabilityId;
  readonly capabilityVersionId: string;
  readonly targetStatus?: 'CANARY' | 'ACTIVE';
  readonly expectedHeadCasVersion?: number;
  readonly budgetCeilingMicroUsd?: MicroUsd;
  readonly reason?: string;
}

export interface PublishCapabilityResult {
  readonly capability: CapabilityIdentityView;
  readonly version: CapabilityVersionView;
  readonly head: CapabilityHeadView;
  readonly release: CapabilityReleaseView;
  readonly releases: readonly CapabilityReleaseView[];
}

export interface QuarantineOrRevokeCapabilityInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly capabilityId: CapabilityId;
  readonly versionId?: string;
  readonly action: 'QUARANTINE' | 'REVOKE';
  readonly reason: string;
  readonly onDisabled?: (slug: string, disabledToolNames: readonly string[]) => void;
}

export interface QuarantineOrRevokeCapabilityResult {
  readonly capability: CapabilityIdentityView;
  readonly version: CapabilityVersionView;
  readonly head: CapabilityHeadView;
  readonly release: CapabilityReleaseView;
  readonly headDisabled: boolean;
  readonly disabledToolNames: readonly string[];
}

export interface ResolvePinnedCapabilityInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly capabilityId?: CapabilityId;
  readonly slug?: string;
  readonly pinnedVersionId?: string;
  readonly requireDispatchable?: boolean;
}

export interface ResolvePinnedCapabilityResult {
  readonly capability: CapabilityIdentityView;
  readonly head: CapabilityHeadView;
  readonly pinnedVersion: CapabilityVersionView;
  readonly isActiveHead: boolean;
  readonly quarantined: boolean;
  readonly revoked: boolean;
  readonly dispatchAllowed: boolean;
  readonly latestProfileMetric: CapabilityProfileMetricView | null;
}

export interface ListCapabilitiesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly kind?: CapabilityKind;
  readonly enabledOnly?: boolean;
  readonly includeQuarantined?: boolean;
  readonly slugPrefix?: string;
  readonly limit?: number;
}

export interface CapabilityVersionSummaryView {
  readonly versionId: string;
  readonly version: number;
  readonly status: CapabilityVersionStatus;
  readonly producerPrincipalId: PrincipalId;
  readonly contentHash: string;
  readonly worstCaseCostMicroUsd: string;
  readonly lastEvaluationId: EvaluationId | null;
  readonly createdAtIso: string;
  readonly latestProfileMetric: CapabilityProfileMetricView | null;
}

export interface CapabilityListEntryView {
  readonly capability: CapabilityIdentityView;
  readonly head: CapabilityHeadView;
  readonly activeVersion: CapabilityVersionView | null;
  readonly latestVersion: CapabilityVersionView | null;
  readonly versions: readonly CapabilityVersionSummaryView[];
  readonly latestProfileMetric: CapabilityProfileMetricView | null;
}

interface RawCapabilityIdentityRow {
  readonly company_id: string;
  readonly id: string;
  readonly slug: string;
  readonly kind: CapabilityKind;
  readonly owner_org_id: string | null;
  readonly owner_principal_id: string;
  readonly description: string;
  readonly created_at: Date | string;
}

interface RawCapabilityVersionRow {
  readonly company_id: string;
  readonly id: string;
  readonly capability_id: string;
  readonly version: string | number;
  readonly kind: CapabilityKind;
  readonly status: CapabilityVersionStatus;
  readonly producer_principal_id: string;
  readonly content_hash: string;
  readonly artifact_ref: string | null;
  readonly spec_json: unknown;
  readonly scope_ceiling_json: unknown;
  readonly dependencies_json: unknown;
  readonly worst_case_cost_micro_usd: string | number;
  readonly last_evaluation_id: string | null;
  readonly last_quarantined_eval_id: string | null;
  readonly quarantined_at: Date | string | null;
  readonly quarantined_at_seq: string | number | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawCapabilityHeadRow {
  readonly company_id: string;
  readonly capability_id: string;
  readonly active_version_id: string | null;
  readonly active_version: string | number | null;
  readonly enabled: boolean;
  readonly quarantined: boolean;
  readonly head_cas_version: string | number;
  readonly updated_at: Date | string;
}

interface RawEvaluationRow {
  readonly company_id: string;
  readonly id: string;
  readonly capability_version_id: string;
  readonly producer_principal_id: string;
  readonly reviewer_principal_id: string;
  readonly dataset_ref: string;
  readonly dataset_hash: string;
  readonly rubric_hash: string;
  readonly verdict: EvaluationVerdict;
  readonly evidence_ref: string | null;
  readonly report_json: unknown;
  readonly eval_seq: string | number;
  readonly created_at: Date | string;
}

interface RawProfileMetricRow {
  readonly company_id: string;
  readonly id: string;
  readonly capability_version_id: string;
  readonly evaluation_id: string;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly p95_latency_ms: string | number;
  readonly avg_cost_micro_usd: string | number;
  readonly created_at: Date | string;
}

interface RawReleaseRow {
  readonly company_id: string;
  readonly id: string;
  readonly capability_id: string;
  readonly capability_version_id: string;
  readonly version: string | number;
  readonly evaluation_id: string | null;
  readonly approver_principal_id: string;
  readonly action: CapabilityReleaseAction;
  readonly reason: string;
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

interface NormalizedScopeCeiling {
  readonly allowedPermissions?: readonly string[];
  readonly allowedScopes?: readonly string[];
  readonly maxCostMicroUsd?: MicroUsd;
  readonly networkMode?: CapabilityNetworkMode;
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

function assertValidSlug(raw: string): string {
  const trimmed = assertNonEmptyText(raw, 'slug');
  if (!SAFE_SLUG_PATTERN.test(trimmed) || FORBIDDEN_SLUGS.has(trimmed.toLowerCase())) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'slug must be a safe identifier matching ^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$',
      { slug: raw },
    );
  }
  return trimmed;
}

function assertSha256Hex(raw: string, field: string): string {
  if (typeof raw !== 'string' || !SHA256_HEX_PATTERN.test(raw)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character lowercase hex SHA-256`, {
      field,
    });
  }
  return raw;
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

function assertMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return nonNegativeMicroUsd(value);
}

type NormalizedAssetRef =
  | {
      readonly kind: 'memory';
      readonly id: string;
      readonly normalizedRef: string;
      readonly rawRef: string;
    }
  | {
      readonly kind: 'capability';
      readonly id: CapabilityId;
      readonly normalizedRef: string;
      readonly rawRef: string;
    }
  | {
      readonly kind: 'capability_version';
      readonly id: string;
      readonly normalizedRef: string;
      readonly rawRef: string;
    }
  | {
      readonly kind: 'source';
      readonly sourceValue: string;
      readonly normalizedRef: string;
      readonly rawRef: string;
    }
  | {
      readonly kind: 'other';
      readonly normalizedRef: string;
      readonly rawRef: string;
    };

function normalizeAssetRef(rawRef: string, field = 'ref'): NormalizedAssetRef {
  const clean = assertNonEmptyText(rawRef, field);
  const match = PREFIXED_REF_PATTERN.exec(clean);
  if (match === null) {
    return { kind: 'other', normalizedRef: clean, rawRef: clean };
  }
  const scheme = match[1]!.toLowerCase();
  const rest = match[2] ?? '';
  if (scheme === 'memory') {
    const id = assertUuidString(rest.trim(), field).toLowerCase();
    return { kind: 'memory', id, normalizedRef: `memory:${id}`, rawRef: clean };
  }
  if (scheme === 'capability') {
    const id = capabilityId(assertUuidString(rest.trim(), field).toLowerCase());
    return { kind: 'capability', id, normalizedRef: `capability:${id}`, rawRef: clean };
  }
  if (scheme === 'capability_version') {
    const id = assertUuidString(rest.trim(), field).toLowerCase();
    return {
      kind: 'capability_version',
      id,
      normalizedRef: `capability_version:${id}`,
      rawRef: clean,
    };
  }
  const sourceValue = assertNonEmptyText(rest, field);
  return {
    kind: 'source',
    sourceValue,
    normalizedRef: `source:${sourceValue}`,
    rawRef: clean,
  };
}

function normalizeStringList(
  values: unknown,
  field: string,
): readonly string[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  if (!Array.isArray(values)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < values.length; i += 1) {
    const entry = values[i];
    if (typeof entry !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a non-empty string`, {
        field,
        index: i,
      });
    }
    const clean = assertNonEmptyText(entry, `${field}[${i}]`);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function normalizeScopeCeiling(
  ceiling: CapabilityScopeCeiling | undefined,
  field: string,
): NormalizedScopeCeiling | undefined {
  if (ceiling === undefined) {
    return undefined;
  }
  if (!isPlainRecord(ceiling)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a plain object`, { field });
  }
  const allowedPermissions = normalizeStringList(
    ceiling.allowedPermissions,
    `${field}.allowedPermissions`,
  );
  const allowedScopes = normalizeStringList(ceiling.allowedScopes, `${field}.allowedScopes`);
  let maxCostMicroUsd: MicroUsd | undefined;
  if (ceiling.maxCostMicroUsd !== undefined) {
    maxCostMicroUsd = assertMicroUsdBigInt(ceiling.maxCostMicroUsd, `${field}.maxCostMicroUsd`);
  }
  let networkMode: CapabilityNetworkMode | undefined;
  if (ceiling.networkMode !== undefined) {
    networkMode = assertValidEnum<CapabilityNetworkMode>(
      ceiling.networkMode,
      NETWORK_MODE_SET,
      `${field}.networkMode`,
    );
  }
  return {
    ...(allowedPermissions !== undefined ? { allowedPermissions } : {}),
    ...(allowedScopes !== undefined ? { allowedScopes } : {}),
    ...(maxCostMicroUsd !== undefined ? { maxCostMicroUsd } : {}),
    ...(networkMode !== undefined ? { networkMode } : {}),
  };
}

function serializeScopeCeiling(ceiling: NormalizedScopeCeiling | undefined): Record<string, unknown> {
  if (ceiling === undefined) {
    return {};
  }
  return {
    ...(ceiling.allowedPermissions !== undefined
      ? { allowedPermissions: [...ceiling.allowedPermissions] }
      : {}),
    ...(ceiling.allowedScopes !== undefined ? { allowedScopes: [...ceiling.allowedScopes] } : {}),
    ...(ceiling.maxCostMicroUsd !== undefined
      ? { maxCostMicroUsd: ceiling.maxCostMicroUsd.toString() }
      : {}),
    ...(ceiling.networkMode !== undefined ? { networkMode: ceiling.networkMode } : {}),
  };
}

function enforceScopeTightening(
  local: NormalizedScopeCeiling | undefined,
  upper: NormalizedScopeCeiling | undefined,
  costs?: {
    readonly worstCaseCostMicroUsd: MicroUsd;
    readonly compositionBudgetCeilingMicroUsd?: MicroUsd;
  },
):
  | { readonly ok: true; readonly effective: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string; readonly violations: readonly string[] } {
  const violations: string[] = [];
  let effectivePermissions = local?.allowedPermissions;
  let effectiveScopes = local?.allowedScopes;
  let effectiveMaxCost = local?.maxCostMicroUsd;
  let effectiveNetworkMode = local?.networkMode;

  if (upper !== undefined) {
    if (upper.allowedPermissions !== undefined) {
      const upperPermSet = new Set(upper.allowedPermissions);
      if (effectivePermissions === undefined) {
        effectivePermissions = upper.allowedPermissions;
      } else {
        for (const perm of effectivePermissions) {
          if (!upperPermSet.has(perm)) {
            violations.push(`permission '${perm}' exceeds upperScopeCeiling`);
          }
        }
      }
    }

    if (upper.allowedScopes !== undefined) {
      const upperScopeSet = new Set(upper.allowedScopes);
      if (effectiveScopes === undefined) {
        effectiveScopes = upper.allowedScopes;
      } else {
        for (const scope of effectiveScopes) {
          if (!upperScopeSet.has(scope)) {
            violations.push(`scope '${scope}' exceeds upperScopeCeiling`);
          }
        }
      }
    }

    if (upper.maxCostMicroUsd !== undefined) {
      if (effectiveMaxCost === undefined) {
        effectiveMaxCost = upper.maxCostMicroUsd;
      } else if (effectiveMaxCost > upper.maxCostMicroUsd) {
        violations.push(
          `maxCostMicroUsd (${effectiveMaxCost.toString()}) exceeds upperScopeCeiling (${upper.maxCostMicroUsd.toString()})`,
        );
      }
    }

    if (upper.networkMode === 'none') {
      if (effectiveNetworkMode === 'restricted') {
        violations.push(`networkMode 'restricted' violates upperScopeCeiling networkMode 'none'`);
      } else {
        effectiveNetworkMode = 'none';
      }
    } else if (upper.networkMode === 'restricted' && effectiveNetworkMode === undefined) {
      effectiveNetworkMode = 'restricted';
    }
  }

  if (effectiveMaxCost !== undefined && costs !== undefined) {
    if (costs.worstCaseCostMicroUsd > effectiveMaxCost) {
      violations.push(
        `worstCaseCostMicroUsd (${costs.worstCaseCostMicroUsd.toString()}) exceeds scopeCeiling.maxCostMicroUsd (${effectiveMaxCost.toString()})`,
      );
    }
    if (
      costs.compositionBudgetCeilingMicroUsd !== undefined &&
      costs.compositionBudgetCeilingMicroUsd > effectiveMaxCost
    ) {
      violations.push(
        `composition.budgetCeilingMicroUsd (${costs.compositionBudgetCeilingMicroUsd.toString()}) exceeds scopeCeiling.maxCostMicroUsd (${effectiveMaxCost.toString()})`,
      );
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      reason: `Scope ceiling widening denied: ${violations.join('; ')}`,
      violations,
    };
  }

  const tightened: NormalizedScopeCeiling = {
    ...(effectivePermissions !== undefined ? { allowedPermissions: effectivePermissions } : {}),
    ...(effectiveScopes !== undefined ? { allowedScopes: effectiveScopes } : {}),
    ...(effectiveMaxCost !== undefined ? { maxCostMicroUsd: effectiveMaxCost } : {}),
    ...(effectiveNetworkMode !== undefined ? { networkMode: effectiveNetworkMode } : {}),
  };

  return { ok: true, effective: serializeScopeCeiling(tightened) };
}

function parseJsonMicroUsd(raw: unknown, field: string): MicroUsd {
  if (typeof raw === 'bigint') {
    return nonNegativeMicroUsd(raw);
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || !Number.isSafeInteger(raw) || raw < 0) {
      throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative integer`, { field });
    }
    return nonNegativeMicroUsd(BigInt(raw));
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
    return nonNegativeMicroUsd(BigInt(raw.trim()));
  }
  throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative MicroUsd value`, {
    field,
  });
}

function parseCompositionPayload(raw: unknown): CapabilityCompositionInput {
  if (!isPlainRecord(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'spec.composition must be a plain object');
  }
  if (!Array.isArray(raw['nodes'])) {
    throw new OpcError('VALIDATION_ERROR', 'composition.nodes must be an array');
  }
  if (!Array.isArray(raw['edges'])) {
    throw new OpcError('VALIDATION_ERROR', 'composition.edges must be an array');
  }

  const nodes: CapabilityCompositionNode[] = raw['nodes'].map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OpcError('VALIDATION_ERROR', `composition.nodes[${idx}] must be an object`);
    }
    if (typeof entry['id'] !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `composition.nodes[${idx}].id must be a string`);
    }
    if (typeof entry['kind'] !== 'string' || !CAPABILITY_KIND_SET.has(entry['kind'])) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `composition.nodes[${idx}].kind must be a valid CapabilityKind`,
      );
    }
    if (typeof entry['inputType'] !== 'string' || typeof entry['outputType'] !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `composition.nodes[${idx}] inputType and outputType must be strings`,
      );
    }
    return {
      id: entry['id'],
      kind: entry['kind'] as CapabilityKind,
      inputType: entry['inputType'],
      outputType: entry['outputType'],
      worstCaseCostMicroUsd: parseJsonMicroUsd(
        entry['worstCaseCostMicroUsd'],
        `composition.nodes[${idx}].worstCaseCostMicroUsd`,
      ),
    };
  });

  const edges: CapabilityCompositionEdge[] = raw['edges'].map((entry, idx) => {
    if (!isPlainRecord(entry)) {
      throw new OpcError('VALIDATION_ERROR', `composition.edges[${idx}] must be an object`);
    }
    if (typeof entry['fromNodeId'] !== 'string' || typeof entry['toNodeId'] !== 'string') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `composition.edges[${idx}] fromNodeId and toNodeId must be strings`,
      );
    }
    return {
      fromNodeId: entry['fromNodeId'],
      toNodeId: entry['toNodeId'],
    };
  });

  const budgetCeilingMicroUsd = parseJsonMicroUsd(
    raw['budgetCeilingMicroUsd'],
    'composition.budgetCeilingMicroUsd',
  );

  return { nodes, edges, budgetCeilingMicroUsd };
}

function serializeComposition(comp: CapabilityCompositionInput): Record<string, unknown> {
  return {
    nodes: comp.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      inputType: node.inputType,
      outputType: node.outputType,
      worstCaseCostMicroUsd: nonNegativeMicroUsd(node.worstCaseCostMicroUsd).toString(),
    })),
    edges: comp.edges.map((edge) => ({
      fromNodeId: edge.fromNodeId,
      toNodeId: edge.toNodeId,
    })),
    budgetCeilingMicroUsd: nonNegativeMicroUsd(comp.budgetCeilingMicroUsd).toString(),
  };
}

function validateAndNormalizeSpec(
  kind: CapabilityKind,
  rawSpec: Record<string, unknown> | undefined,
  compositionInput: CapabilityCompositionInput | undefined,
): {
  readonly spec: Record<string, unknown>;
  readonly compositionBudgetCeilingMicroUsd: MicroUsd | undefined;
} {
  if (rawSpec !== undefined && !isPlainRecord(rawSpec)) {
    throw new OpcError('VALIDATION_ERROR', 'spec must be a plain object');
  }
  const baseSpec: Record<string, unknown> = rawSpec !== undefined ? { ...rawSpec } : {};

  if (baseSpec['executable'] !== undefined && typeof baseSpec['executable'] !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'spec.executable must be a boolean when provided');
  }

  if ((kind === 'Knowledge' || kind === 'Strategy') && baseSpec['executable'] === true) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Capability kind '${kind}' is non-executable and cannot set spec.executable = true`,
      { kind },
    );
  }

  if (compositionInput !== undefined && baseSpec['composition'] !== undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Provide composition either via input.composition or spec.composition, not both',
    );
  }

  let compositionBudgetCeilingMicroUsd: MicroUsd | undefined;
  const rawComp = compositionInput ?? baseSpec['composition'];
  if (rawComp !== undefined) {
    if (kind === 'Knowledge' || kind === 'Strategy') {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Capability kind '${kind}' cannot contain an executable composition DAG`,
        { kind },
      );
    }
    if (compositionInput !== undefined) {
      if (!isPlainRecord(compositionInput) || !Array.isArray(compositionInput.nodes)) {
        throw new OpcError('VALIDATION_ERROR', 'composition.nodes must be an array');
      }
      assertMicroUsdBigInt(
        compositionInput.budgetCeilingMicroUsd,
        'composition.budgetCeilingMicroUsd',
      );
      for (let i = 0; i < compositionInput.nodes.length; i += 1) {
        const node = compositionInput.nodes[i];
        if (!isPlainRecord(node)) {
          throw new OpcError('VALIDATION_ERROR', `composition.nodes[${i}] must be an object`);
        }
        assertMicroUsdBigInt(
          node['worstCaseCostMicroUsd'],
          `composition.nodes[${i}].worstCaseCostMicroUsd`,
        );
      }
    }
    const parsed = parseCompositionPayload(rawComp);
    validateCapabilityComposition(parsed.nodes, parsed.edges, parsed.budgetCeilingMicroUsd);
    compositionBudgetCeilingMicroUsd = parsed.budgetCeilingMicroUsd;
    baseSpec['composition'] = serializeComposition(parsed);
  }

  serializeJsonObject(baseSpec, 'spec');
  return { spec: baseSpec, compositionBudgetCeilingMicroUsd };
}

function parseScopeCeilingView(value: unknown): CapabilityScopeCeilingView {
  const rec = parseJsonRecord(value);
  const hasPerms = Array.isArray(rec['allowedPermissions']);
  const hasScopes = Array.isArray(rec['allowedScopes']);
  const hasMaxCost =
    typeof rec['maxCostMicroUsd'] === 'string' && /^\d+$/.test(rec['maxCostMicroUsd']);
  const netMode = rec['networkMode'];
  const hasNet = netMode === 'none' || netMode === 'restricted';

  return {
    ...(hasPerms ? { allowedPermissions: parseJsonStringArray(rec['allowedPermissions']) } : {}),
    ...(hasScopes ? { allowedScopes: parseJsonStringArray(rec['allowedScopes']) } : {}),
    ...(hasMaxCost ? { maxCostMicroUsd: rec['maxCostMicroUsd'] as string } : {}),
    ...(hasNet ? { networkMode: netMode } : {}),
  };
}

function mapCapabilityIdentityRow(row: RawCapabilityIdentityRow): CapabilityIdentityView {
  return {
    capabilityId: capabilityId(row.id),
    companyId: companyId(row.company_id),
    slug: row.slug,
    kind: row.kind,
    ownerOrgId: row.owner_org_id !== null ? orgId(row.owner_org_id) : null,
    ownerPrincipalId: principalId(row.owner_principal_id),
    description: row.description,
    createdAtIso: parseTimestampColumn(row.created_at, 'capability_identity.created_at').iso,
  };
}

function mapCapabilityVersionRow(row: RawCapabilityVersionRow): CapabilityVersionView {
  return {
    versionId: row.id,
    capabilityId: capabilityId(row.capability_id),
    companyId: companyId(row.company_id),
    version: parseSafeIntColumn(row.version, 'capability_version.version'),
    kind: row.kind,
    status: row.status,
    producerPrincipalId: principalId(row.producer_principal_id),
    contentHash: row.content_hash,
    artifactRef: row.artifact_ref,
    spec: parseJsonRecord(row.spec_json),
    scopeCeiling: parseScopeCeilingView(row.scope_ceiling_json),
    dependencies: parseJsonStringArray(row.dependencies_json).map((dep) => capabilityId(dep)),
    worstCaseCostMicroUsd: parseBigIntColumn(
      row.worst_case_cost_micro_usd,
      'capability_version.worst_case_cost_micro_usd',
    ).toString(),
    lastEvaluationId:
      row.last_evaluation_id !== null ? evaluationId(row.last_evaluation_id) : null,
    lastQuarantinedEvalId:
      row.last_quarantined_eval_id !== null ? evaluationId(row.last_quarantined_eval_id) : null,
    quarantinedAtIso:
      row.quarantined_at !== null
        ? parseTimestampColumn(row.quarantined_at, 'capability_version.quarantined_at').iso
        : null,
    quarantinedAtSeq:
      row.quarantined_at_seq !== null
        ? parseBigIntColumn(
            row.quarantined_at_seq,
            'capability_version.quarantined_at_seq',
          ).toString()
        : null,
    createdAtIso: parseTimestampColumn(row.created_at, 'capability_version.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'capability_version.updated_at').iso,
  };
}

function mapCapabilityHeadRow(row: RawCapabilityHeadRow): CapabilityHeadView {
  return {
    capabilityId: capabilityId(row.capability_id),
    companyId: companyId(row.company_id),
    activeVersionId: row.active_version_id,
    activeVersion:
      row.active_version !== null
        ? parseSafeIntColumn(row.active_version, 'capability_head.active_version')
        : null,
    enabled: row.enabled,
    quarantined: row.quarantined,
    headCasVersion: parseSafeIntColumn(row.head_cas_version, 'capability_head.head_cas_version'),
    updatedAtIso: parseTimestampColumn(row.updated_at, 'capability_head.updated_at').iso,
  };
}

function mapEvaluationRow(row: RawEvaluationRow): CapabilityEvaluationView {
  return {
    evaluationId: evaluationId(row.id),
    companyId: companyId(row.company_id),
    capabilityVersionId: row.capability_version_id,
    producerPrincipalId: principalId(row.producer_principal_id),
    reviewerPrincipalId: principalId(row.reviewer_principal_id),
    datasetRef: row.dataset_ref,
    datasetHash: row.dataset_hash,
    rubricHash: row.rubric_hash,
    verdict: row.verdict,
    evidenceRef: row.evidence_ref,
    report: parseJsonRecord(row.report_json),
    evalSeq: parseBigIntColumn(row.eval_seq, 'evaluation_record.eval_seq').toString(),
    createdAtIso: parseTimestampColumn(row.created_at, 'evaluation_record.created_at').iso,
  };
}

function mapProfileMetricRow(row: RawProfileMetricRow): CapabilityProfileMetricView {
  const sampleSize = parseSafeIntColumn(row.sample_size, 'capability_profile_metric.sample_size');
  const observedPasses = parseSafeIntColumn(
    row.observed_passes,
    'capability_profile_metric.observed_passes',
  );
  const unknownCount = parseSafeIntColumn(
    row.unknown_count,
    'capability_profile_metric.unknown_count',
  );
  const summary = validateProfileMetricConservation({
    sampleSize,
    observedPasses,
    unknownCount,
  });

  return {
    metricId: row.id,
    companyId: companyId(row.company_id),
    capabilityVersionId: row.capability_version_id,
    evaluationId: evaluationId(row.evaluation_id),
    sampleSize: summary.sampleSize,
    observedPasses: summary.observedPasses,
    failedCount: summary.failedCount,
    unknownCount: summary.unknownCount,
    passRateBps: Number(summary.passRateBps),
    unknownRateBps: Number(summary.unknownRateBps),
    p95LatencyMs: parseSafeIntColumn(
      row.p95_latency_ms,
      'capability_profile_metric.p95_latency_ms',
    ),
    avgCostMicroUsd: parseBigIntColumn(
      row.avg_cost_micro_usd,
      'capability_profile_metric.avg_cost_micro_usd',
    ).toString(),
    createdAtIso: parseTimestampColumn(row.created_at, 'capability_profile_metric.created_at').iso,
  };
}

function mapReleaseRow(row: RawReleaseRow): CapabilityReleaseView {
  return {
    releaseId: capabilityReleaseId(row.id),
    companyId: companyId(row.company_id),
    capabilityId: capabilityId(row.capability_id),
    capabilityVersionId: row.capability_version_id,
    version: parseSafeIntColumn(row.version, 'capability_release.version'),
    evaluationId: row.evaluation_id !== null ? evaluationId(row.evaluation_id) : null,
    approverPrincipalId: principalId(row.approver_principal_id),
    action: row.action,
    reason: row.reason,
    createdAtIso: parseTimestampColumn(row.created_at, 'capability_release.created_at').iso,
  };
}

function mapLineageEdgeRow(row: RawLineageEdgeRow): CapabilityLineageEdgeView {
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
  | 'opc.capability_identity'
  | 'opc.capability_version'
  | 'opc.memory_identity';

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

async function isPrivilegedCapabilityWriterInTx(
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
       AND gr.permission = 'capability.publish'
     LIMIT 1`,
    [targetCompanyId, actor.principalId, nowIso],
  );
  return grantRes.rows.length > 0;
}

async function loadCapabilityIdentityByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetCapabilityId: CapabilityId,
  forUpdate = false,
): Promise<RawCapabilityIdentityRow | null> {
  const lockSql = forUpdate ? 'FOR UPDATE' : '';
  const res = await client.query<RawCapabilityIdentityRow>(
    `SELECT company_id, id, slug, kind, owner_org_id, owner_principal_id, description, created_at
     FROM opc.capability_identity
     WHERE company_id = $1 AND id = $2
     ${lockSql}`,
    [targetCompanyId, targetCapabilityId],
  );
  return res.rows[0] ?? null;
}

async function loadCapabilityHeadByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetCapabilityId: CapabilityId,
  forUpdate = false,
): Promise<RawCapabilityHeadRow | null> {
  const lockSql = forUpdate ? 'FOR UPDATE' : '';
  const res = await client.query<RawCapabilityHeadRow>(
    `SELECT company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at
     FROM opc.capability_head
     WHERE company_id = $1 AND capability_id = $2
     ${lockSql}`,
    [targetCompanyId, targetCapabilityId],
  );
  return res.rows[0] ?? null;
}

async function loadCapabilityVersionByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  versionId: string,
  forUpdate = false,
): Promise<RawCapabilityVersionRow | null> {
  const lockSql = forUpdate ? 'FOR UPDATE' : '';
  const res = await client.query<RawCapabilityVersionRow>(
    `SELECT company_id, id, capability_id, version, kind, status, producer_principal_id,
            content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
            worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
            quarantined_at, quarantined_at_seq, created_at, updated_at
     FROM opc.capability_version
     WHERE company_id = $1 AND id = $2
     ${lockSql}`,
    [targetCompanyId, versionId],
  );
  return res.rows[0] ?? null;
}

async function lockCapabilityAggregateSetInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  capabilityIds: readonly CapabilityId[],
): Promise<{
  readonly identities: Map<CapabilityId, RawCapabilityIdentityRow>;
  readonly heads: Map<CapabilityId, RawCapabilityHeadRow>;
}> {
  const sortedIds = [...new Set(capabilityIds)].sort();
  if (sortedIds.length === 0) {
    return { identities: new Map(), heads: new Map() };
  }

  const identityRes = await client.query<RawCapabilityIdentityRow>(
    `SELECT company_id, id, slug, kind, owner_org_id, owner_principal_id, description, created_at
     FROM opc.capability_identity
     WHERE company_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [targetCompanyId, sortedIds],
  );
  const headRes = await client.query<RawCapabilityHeadRow>(
    `SELECT company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at
     FROM opc.capability_head
     WHERE company_id = $1 AND capability_id = ANY($2::uuid[])
     ORDER BY capability_id ASC
     FOR UPDATE`,
    [targetCompanyId, sortedIds],
  );

  return {
    identities: new Map(identityRes.rows.map((r) => [capabilityId(r.id), r])),
    heads: new Map(headRes.rows.map((r) => [capabilityId(r.capability_id), r])),
  };
}

async function lockCapabilityTargetGraphInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  versionId: string,
  options: {
    readonly expectedCapId?: CapabilityId | null;
    readonly includeDependencies: boolean;
  },
): Promise<{
  readonly capId: CapabilityId;
  readonly identityRow: RawCapabilityIdentityRow;
  readonly headRow: RawCapabilityHeadRow;
  readonly versionRow: RawCapabilityVersionRow;
  readonly lockedHeads: ReadonlyMap<CapabilityId, RawCapabilityHeadRow>;
  readonly closure: TransitiveClosureResult;
}> {
  const prelimRes = await client.query<{
    readonly capability_id: string;
    readonly dependencies_json: unknown;
  }>(
    `SELECT capability_id, dependencies_json
     FROM opc.capability_version
     WHERE company_id = $1 AND id = $2`,
    [targetCompanyId, versionId],
  );
  const prelim = prelimRes.rows[0];
  if (prelim === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
  }

  const capId = capabilityId(prelim.capability_id);
  const expectedCapId = options.expectedCapId ?? null;
  if (expectedCapId !== null && expectedCapId !== capId) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'capabilityVersionId does not belong to specified capabilityId',
      { capabilityId: expectedCapId, actualCapabilityId: capId, capabilityVersionId: versionId },
    );
  }

  const directDepIds = options.includeDependencies
    ? parseJsonStringArray(prelim.dependencies_json).map((d) => capabilityId(d))
    : [];
  const closure: TransitiveClosureResult = options.includeDependencies
    ? await collectTransitiveDependencyClosureInTx(client, {
        companyId: targetCompanyId,
        rootCapabilityId: capId,
        rootVersionId: versionId,
        initialDependencies: directDepIds,
      })
    : {
        dependencyCapabilityIds: [],
        dependencyVersionIds: [],
        lineageRefs: [],
      };

  const locked = await lockCapabilityAggregateSetInTx(client, targetCompanyId, [
    capId,
    ...closure.dependencyCapabilityIds,
  ]);
  const identityRow = locked.identities.get(capId);
  const headRow = locked.heads.get(capId);
  if (identityRow === undefined || headRow === undefined) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'Capability identity or head not found or access denied',
    );
  }

  const versionRow = await loadCapabilityVersionByIdInTx(client, targetCompanyId, versionId, true);
  if (versionRow === null) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
  }

  return {
    capId,
    identityRow,
    headRow,
    versionRow,
    lockedHeads: locked.heads,
    closure,
  };
}

async function loadLatestProfileMetricForVersionInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  capabilityVersionId: string,
): Promise<CapabilityProfileMetricView | null> {
  const res = await client.query<RawProfileMetricRow>(
    `SELECT company_id, id, capability_version_id, evaluation_id, sample_size, observed_passes,
            unknown_count, p95_latency_ms, avg_cost_micro_usd, created_at
     FROM opc.capability_profile_metric
     WHERE company_id = $1 AND capability_version_id = $2
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [targetCompanyId, capabilityVersionId],
  );
  const row = res.rows[0];
  return row !== undefined ? mapProfileMetricRow(row) : null;
}

async function verifyEvaluationAndSodInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly operation: 'PublishCapability';
    readonly versionRow: RawCapabilityVersionRow;
    readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
  },
): Promise<RawEvaluationRow> {
  const { versionRow, setDeniedAudit } = params;
  if (versionRow.last_evaluation_id === null) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'Capability version cannot be promoted without an independent PASS evaluation',
      { capabilityVersionId: versionRow.id },
    );
  }

  const evalRes = await client.query<RawEvaluationRow>(
    `SELECT company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
            dataset_ref, dataset_hash, rubric_hash, verdict, evidence_ref, report_json, eval_seq, created_at
     FROM opc.evaluation_record
     WHERE company_id = $1 AND capability_version_id = $2 AND id = $3`,
    [params.companyId, versionRow.id, versionRow.last_evaluation_id],
  );
  const evalRow = evalRes.rows[0];
  if (evalRow === undefined) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'Capability version references missing evaluation_record',
      { capabilityVersionId: versionRow.id, evaluationId: versionRow.last_evaluation_id },
    );
  }

  if (evalRow.verdict !== 'PASS') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Capability version requires PASS evaluation verdict, got ${evalRow.verdict}`,
      {
        capabilityVersionId: versionRow.id,
        evaluationId: evalRow.id,
        verdict: evalRow.verdict,
      },
    );
  }

  const evalSeq = parseBigIntColumn(evalRow.eval_seq, 'evaluation_record.eval_seq');
  const quarantinedSeq =
    versionRow.quarantined_at_seq !== null
      ? parseBigIntColumn(versionRow.quarantined_at_seq, 'capability_version.quarantined_at_seq')
      : null;

  if (
    (versionRow.last_quarantined_eval_id !== null &&
      evalRow.id === versionRow.last_quarantined_eval_id) ||
    (quarantinedSeq !== null && evalSeq <= quarantinedSeq)
  ) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'Quarantined capability version cannot be promoted using a pre-quarantine evaluation',
      {
        capabilityVersionId: versionRow.id,
        evaluationId: evalRow.id,
        evalSeq: evalSeq.toString(),
        quarantinedAtSeq: quarantinedSeq?.toString() ?? null,
      },
    );
  }

  const producerId = principalId(versionRow.producer_principal_id);
  const reviewerId = principalId(evalRow.reviewer_principal_id);
  if (params.actorPrincipalId === producerId) {
    const reason = '3-domain SoD violation: approver cannot be the capability producer';
    setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: params.operation,
      targetType: 'capability_version',
      targetId: versionRow.id,
      reason,
      metadata: {
        capabilityId: versionRow.capability_id,
        producerPrincipalId: producerId,
        reviewerPrincipalId: reviewerId,
      },
    });
    throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
      capabilityVersionId: versionRow.id,
      producerPrincipalId: producerId,
    });
  }
  if (params.actorPrincipalId === reviewerId || reviewerId === producerId) {
    const reason = '3-domain SoD violation: approver must differ from both producer and evaluator';
    setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: params.operation,
      targetType: 'capability_version',
      targetId: versionRow.id,
      reason,
      metadata: {
        capabilityId: versionRow.capability_id,
        producerPrincipalId: producerId,
        reviewerPrincipalId: reviewerId,
      },
    });
    throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
      capabilityVersionId: versionRow.id,
      producerPrincipalId: producerId,
      reviewerPrincipalId: reviewerId,
    });
  }

  return evalRow;
}

interface TransitiveClosureResult {
  readonly dependencyCapabilityIds: readonly CapabilityId[];
  readonly dependencyVersionIds: readonly string[];
  readonly lineageRefs: readonly string[];
}

function normalizeStoredEdgeRef(rawRef: string): NormalizedAssetRef {
  const clean = rawRef.trim();
  const match = PREFIXED_REF_PATTERN.exec(clean);
  if (match === null) {
    return { kind: 'other', normalizedRef: clean, rawRef: clean };
  }
  const scheme = match[1]!.toLowerCase();
  const rest = (match[2] ?? '').trim();
  if (scheme === 'memory' && UUID_PATTERN.test(rest)) {
    const id = rest.toLowerCase();
    return { kind: 'memory', id, normalizedRef: `memory:${id}`, rawRef: clean };
  }
  if (scheme === 'capability' && UUID_PATTERN.test(rest)) {
    const id = capabilityId(rest.toLowerCase());
    return { kind: 'capability', id, normalizedRef: `capability:${id}`, rawRef: clean };
  }
  if (scheme === 'capability_version' && UUID_PATTERN.test(rest)) {
    const id = rest.toLowerCase();
    return {
      kind: 'capability_version',
      id,
      normalizedRef: `capability_version:${id}`,
      rawRef: clean,
    };
  }
  if (scheme === 'source' && rest.length > 0) {
    return { kind: 'source', sourceValue: rest, normalizedRef: `source:${rest}`, rawRef: clean };
  }
  return { kind: 'other', normalizedRef: clean, rawRef: clean };
}

async function collectTransitiveDependencyClosureInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly rootCapabilityId: CapabilityId;
    readonly rootVersionId: string;
    readonly initialDependencies: readonly CapabilityId[];
  },
): Promise<TransitiveClosureResult> {
  const edgeRes = await client.query<{
    readonly source_ref: string;
    readonly target_ref: string;
  }>(
    `SELECT source_ref, target_ref
     FROM opc.asset_lineage_edge
     WHERE company_id = $1
       AND relation IN ('USES', 'DERIVED_FROM', 'TRAINS_ON')`,
    [params.companyId],
  );

  const lineageAdj = new Map<string, string[]>();
  for (const row of edgeRes.rows) {
    const srcNorm = normalizeStoredEdgeRef(row.source_ref).normalizedRef;
    const dstNorm = normalizeStoredEdgeRef(row.target_ref).normalizedRef;
    const list = lineageAdj.get(srcNorm);
    if (list !== undefined) {
      list.push(dstNorm);
    } else {
      lineageAdj.set(srcNorm, [dstNorm]);
    }
  }

  const headRes = await client.query<{
    readonly capability_id: string;
    readonly active_version_id: string | null;
    readonly dependencies_json: unknown;
  }>(
    `SELECT ch.capability_id, ch.active_version_id, cv.dependencies_json
     FROM opc.capability_head ch
     LEFT JOIN opc.capability_version cv
       ON cv.company_id = ch.company_id
      AND cv.id = ch.active_version_id
     WHERE ch.company_id = $1`,
    [params.companyId],
  );
  const headDepsByCapId = new Map<CapabilityId, readonly CapabilityId[]>();
  for (const row of headRes.rows) {
    const cId = capabilityId(row.capability_id);
    const deps = parseJsonStringArray(row.dependencies_json).map((d) => capabilityId(d));
    headDepsByCapId.set(cId, deps);
  }

  const versionDepsRes = await client.query<{
    readonly id: string;
    readonly capability_id: string;
    readonly dependencies_json: unknown;
  }>(
    `SELECT id, capability_id, dependencies_json
     FROM opc.capability_version
     WHERE company_id = $1`,
    [params.companyId],
  );
  const versionInfoById = new Map<
    string,
    { readonly capabilityId: CapabilityId; readonly dependencies: readonly CapabilityId[] }
  >();
  for (const row of versionDepsRes.rows) {
    versionInfoById.set(row.id.toLowerCase(), {
      capabilityId: capabilityId(row.capability_id),
      dependencies: parseJsonStringArray(row.dependencies_json).map((d) => capabilityId(d)),
    });
  }

  const rootCapRef = `capability:${params.rootCapabilityId.toLowerCase()}`;
  const rootVerRef = `capability_version:${params.rootVersionId.toLowerCase()}`;

  const visited = new Set<string>();
  const queue: string[] = [];
  const dependencyCapabilityIds = new Set<CapabilityId>();
  const dependencyVersionIds = new Set<string>();
  const lineageRefs = new Set<string>();

  const enqueue = (rawRef: string): void => {
    const norm = normalizeStoredEdgeRef(rawRef).normalizedRef;
    if (visited.has(norm)) {
      return;
    }
    if (visited.size >= MAX_CLOSURE_NODES) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Transitive dependency and lineage closure exceeds ${MAX_CLOSURE_NODES} node limit`,
        { capabilityId: params.rootCapabilityId, maxNodes: MAX_CLOSURE_NODES },
      );
    }
    visited.add(norm);
    queue.push(norm);
  };

  enqueue(rootCapRef);
  enqueue(rootVerRef);
  for (const depId of params.initialDependencies) {
    if (depId === params.rootCapabilityId) {
      throw new OpcError('VALIDATION_ERROR', 'Capability cannot depend on itself', {
        capabilityId: params.rootCapabilityId,
      });
    }
    dependencyCapabilityIds.add(depId);
    const depRef = `capability:${depId}`;
    lineageRefs.add(depRef);
    enqueue(depRef);
  }

  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;

    const outgoing = lineageAdj.get(current);
    if (outgoing !== undefined) {
      for (const targetNorm of outgoing) {
        const parsed = normalizeStoredEdgeRef(targetNorm);
        lineageRefs.add(parsed.normalizedRef);
        if (parsed.kind === 'capability') {
          if (parsed.id === params.rootCapabilityId) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Cycle detected in capability dependency/lineage closure',
              { capabilityId: params.rootCapabilityId },
            );
          }
          dependencyCapabilityIds.add(parsed.id);
        } else if (parsed.kind === 'capability_version') {
          if (parsed.id === params.rootVersionId.toLowerCase()) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Cycle detected in capability_version lineage closure',
              { capabilityVersionId: params.rootVersionId },
            );
          }
          dependencyVersionIds.add(parsed.id);
        }
        enqueue(parsed.normalizedRef);
      }
    }

    const currentParsed = normalizeStoredEdgeRef(current);
    if (
      currentParsed.kind === 'capability' &&
      currentParsed.id !== params.rootCapabilityId
    ) {
      const nextDeps = headDepsByCapId.get(currentParsed.id);
      if (nextDeps !== undefined) {
        for (const nextDepId of nextDeps) {
          if (nextDepId === params.rootCapabilityId) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Cycle detected in transitive capability dependencies',
              { capabilityId: params.rootCapabilityId },
            );
          }
          dependencyCapabilityIds.add(nextDepId);
          const nextRef = `capability:${nextDepId}`;
          lineageRefs.add(nextRef);
          enqueue(nextRef);
        }
      }
    } else if (
      currentParsed.kind === 'capability_version' &&
      currentParsed.id !== params.rootVersionId.toLowerCase()
    ) {
      const verInfo = versionInfoById.get(currentParsed.id);
      if (verInfo !== undefined) {
        if (verInfo.capabilityId !== params.rootCapabilityId) {
          dependencyCapabilityIds.add(verInfo.capabilityId);
          const parentRef = `capability:${verInfo.capabilityId}`;
          lineageRefs.add(parentRef);
          enqueue(parentRef);
        }
        for (const nextDepId of verInfo.dependencies) {
          if (nextDepId === params.rootCapabilityId) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Cycle detected in transitive capability_version dependencies',
              { capabilityId: params.rootCapabilityId },
            );
          }
          dependencyCapabilityIds.add(nextDepId);
          const nextRef = `capability:${nextDepId}`;
          lineageRefs.add(nextRef);
          enqueue(nextRef);
        }
      }
    }
  }

  return {
    dependencyCapabilityIds: [...dependencyCapabilityIds].sort(),
    dependencyVersionIds: [...dependencyVersionIds].sort(),
    lineageRefs: [...lineageRefs].sort(),
  };
}

async function verifyDependenciesAndCompositionInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly versionRow: RawCapabilityVersionRow;
    readonly lockedHeads: ReadonlyMap<CapabilityId, RawCapabilityHeadRow>;
    readonly closure: TransitiveClosureResult;
    readonly budgetCeilingOverride?: MicroUsd;
  },
): Promise<void> {
  if (params.budgetCeilingOverride !== undefined) {
    const worstCaseCost = parseBigIntColumn(
      params.versionRow.worst_case_cost_micro_usd,
      'capability_version.worst_case_cost_micro_usd',
    );
    if (worstCaseCost > params.budgetCeilingOverride) {
      throw new OpcError(
        'BUDGET_EXCEEDED',
        `Capability worstCaseCostMicroUsd (${worstCaseCost.toString()}) exceeds budgetCeilingMicroUsd (${params.budgetCeilingOverride.toString()})`,
        {
          capabilityVersionId: params.versionRow.id,
          worstCaseCostMicroUsd: worstCaseCost.toString(),
          budgetCeilingMicroUsd: params.budgetCeilingOverride.toString(),
        },
      );
    }
  }

  for (const depId of params.closure.dependencyCapabilityIds) {
    let depHead = params.lockedHeads.get(depId);
    if (depHead === undefined) {
      const loaded = await loadCapabilityHeadByIdInTx(client, params.companyId, depId, false);
      if (loaded === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Referenced dependency capability ${depId} does not exist`,
          { dependencyCapabilityId: depId },
        );
      }
      depHead = loaded;
    }

    if (!depHead.enabled || depHead.quarantined || depHead.active_version_id === null) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Dependency capability ${depId} is not active or is quarantined`,
        {
          dependencyCapabilityId: depId,
          enabled: depHead.enabled,
          quarantined: depHead.quarantined,
        },
      );
    }

    const depVerRes = await client.query<{ readonly status: CapabilityVersionStatus }>(
      'SELECT status FROM opc.capability_version WHERE company_id = $1 AND id = $2',
      [params.companyId, depHead.active_version_id],
    );
    const depVer = depVerRes.rows[0];
    if (depVer === undefined || !DISPATCHABLE_STATUS_SET.has(depVer.status)) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Dependency capability ${depId} active version is not in ACTIVE/CANARY state`,
        {
          dependencyCapabilityId: depId,
          status: depVer?.status ?? null,
        },
      );
    }
  }

  for (const depVerId of params.closure.dependencyVersionIds) {
    const depVerRes = await client.query<{
      readonly capability_id: string;
      readonly status: CapabilityVersionStatus;
    }>(
      'SELECT capability_id, status FROM opc.capability_version WHERE company_id = $1 AND id = $2',
      [params.companyId, depVerId],
    );
    const depVer = depVerRes.rows[0];
    if (depVer === undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Referenced dependency capability_version ${depVerId} does not exist`,
        { capabilityVersionId: depVerId },
      );
    }
    if (!DISPATCHABLE_STATUS_SET.has(depVer.status)) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Dependency capability_version ${depVerId} is not in ACTIVE/CANARY state (${depVer.status})`,
        { capabilityVersionId: depVerId, status: depVer.status },
      );
    }
    const parentHead =
      params.lockedHeads.get(capabilityId(depVer.capability_id)) ??
      (await loadCapabilityHeadByIdInTx(
        client,
        params.companyId,
        capabilityId(depVer.capability_id),
        false,
      ));
    if (parentHead === null || !parentHead.enabled || parentHead.quarantined) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Dependency capability_version ${depVerId} parent capability head is disabled or quarantined`,
        { capabilityVersionId: depVerId, capabilityId: depVer.capability_id },
      );
    }
  }

  for (const lineageRef of params.closure.lineageRefs) {
    if (await isRefRevokedInTx(client, params.companyId, lineageRef)) {
      throw new OpcError(
        'FORBIDDEN',
        `Cannot promote capability with revoked or quarantined upstream lineage ref ${lineageRef}`,
        { capabilityId: params.versionRow.capability_id, sourceRef: lineageRef },
      );
    }
  }

  const spec = parseJsonRecord(params.versionRow.spec_json);
  if (spec['composition'] !== undefined) {
    const parsed = parseCompositionPayload(spec['composition']);
    validateCapabilityComposition(parsed.nodes, parsed.edges, parsed.budgetCeilingMicroUsd);
    if (params.budgetCeilingOverride !== undefined) {
      validateCapabilityComposition(parsed.nodes, parsed.edges, params.budgetCeilingOverride);
    }
  }
}

async function isRefRevokedInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  rawRef: string,
): Promise<boolean> {
  const parsed = normalizeStoredEdgeRef(rawRef);

  if (parsed.kind === 'memory') {
    const headRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.memory_head mh
       WHERE mh.company_id = $1
         AND mh.memory_id = $2::uuid
         AND (
           mh.latest_status IN ('INVALIDATED', 'DELETED')
           OR mh.revocation_epoch > 0
           OR mh.stale = true
         )
       LIMIT 1`,
      [targetCompanyId, parsed.id],
    );
    if (headRes.rows.length > 0) {
      return true;
    }

    const revocRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.memory_revocation r
       WHERE r.company_id = $1
         AND (
           r.memory_id = $2::uuid
           OR r.impacted_refs_json ?| $3::text[]
           OR EXISTS (
             SELECT 1
             FROM opc.memory_revision mr
             WHERE mr.company_id = $1
               AND mr.memory_id = $2::uuid
               AND mr.source_ref = r.source_ref
           )
         )
       LIMIT 1`,
      [targetCompanyId, parsed.id, [parsed.normalizedRef, parsed.rawRef]],
    );
    return revocRes.rows.length > 0;
  }

  if (parsed.kind === 'capability') {
    const capRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.capability_head ch
       LEFT JOIN opc.capability_version av
         ON av.company_id = ch.company_id
        AND av.id = ch.active_version_id
       WHERE ch.company_id = $1
         AND ch.capability_id = $2::uuid
         AND (
           ch.quarantined = true
           OR av.status IN ('QUARANTINED', 'RETIRED', 'REJECTED')
           OR (
             ch.active_version_id IS NULL
             AND EXISTS (
               SELECT 1
               FROM opc.capability_version cv_bad
               WHERE cv_bad.company_id = ch.company_id
                 AND cv_bad.capability_id = ch.capability_id
                 AND cv_bad.status IN ('QUARANTINED', 'RETIRED', 'REJECTED')
             )
             AND NOT EXISTS (
               SELECT 1
               FROM opc.capability_version cv_ok
               WHERE cv_ok.company_id = ch.company_id
                 AND cv_ok.capability_id = ch.capability_id
                 AND cv_ok.status NOT IN ('QUARANTINED', 'RETIRED', 'REJECTED')
             )
           )
         )
       LIMIT 1`,
      [targetCompanyId, parsed.id],
    );
    return capRes.rows.length > 0;
  }

  if (parsed.kind === 'capability_version') {
    const verRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.capability_version cv
       LEFT JOIN opc.capability_head ch
         ON ch.company_id = cv.company_id
        AND ch.capability_id = cv.capability_id
       WHERE cv.company_id = $1
         AND cv.id = $2::uuid
         AND (
           cv.status IN ('QUARANTINED', 'RETIRED', 'REJECTED')
           OR ch.quarantined = true
         )
       LIMIT 1`,
      [targetCompanyId, parsed.id],
    );
    return verRes.rows.length > 0;
  }

  const candidateRefs =
    parsed.kind === 'source'
      ? [...new Set([parsed.rawRef, parsed.normalizedRef, parsed.sourceValue])]
      : [...new Set([parsed.rawRef, `source:${parsed.rawRef}`])];

  const res = await client.query<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM opc.memory_revocation r
     WHERE r.company_id = $1
       AND (
         r.source_ref = ANY($2::text[])
         OR r.target_ref = ANY($2::text[])
         OR r.impacted_refs_json ?| $2::text[]
       )
     LIMIT 1`,
    [targetCompanyId, candidateRefs],
  );
  return res.rows.length > 0;
}

async function insertCapabilityReleaseInTx(
  client: PoolClient,
  params: {
    readonly companyId: CompanyId;
    readonly capabilityId: CapabilityId;
    readonly capabilityVersionId: string;
    readonly version: number;
    readonly evaluationId: string | null;
    readonly approverPrincipalId: PrincipalId;
    readonly action: CapabilityReleaseAction;
    readonly reason: string;
  },
): Promise<RawReleaseRow> {
  const releaseId = randomUUID();
  const res = await client.query<RawReleaseRow>(
    `INSERT INTO opc.capability_release (
       company_id, id, capability_id, capability_version_id, version,
       evaluation_id, approver_principal_id, action, reason
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING company_id, id, capability_id, capability_version_id, version,
               evaluation_id, approver_principal_id, action, reason, created_at`,
    [
      params.companyId,
      releaseId,
      params.capabilityId,
      params.capabilityVersionId,
      params.version,
      params.evaluationId,
      params.approverPrincipalId,
      params.action,
      params.reason,
    ],
  );
  return res.rows[0]!;
}

async function updateCapabilityVersionStatusInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  versionId: string,
  nextStatus: CapabilityVersionStatus,
): Promise<RawCapabilityVersionRow> {
  const res = await client.query<RawCapabilityVersionRow>(
    `UPDATE opc.capability_version
     SET status = $3
     WHERE company_id = $1 AND id = $2
     RETURNING company_id, id, capability_id, version, kind, status, producer_principal_id,
               content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
               worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
               quarantined_at, quarantined_at_seq, created_at, updated_at`,
    [targetCompanyId, versionId, nextStatus],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
  }
  return row;
}

export interface LockedCapabilityTarget {
  readonly capability: CapabilityIdentityView;
  readonly head: CapabilityHeadView;
  readonly version: CapabilityVersionView;
}

/**
 * Locks a target `capability_version`, its owning `capability_identity` & `capability_head`
 * (plus transitive dependencies when `includeDependencies = true`) in canonical lock order
 * (`capability_identity` -> `capability_head` -> `capability_version`) for atomic composition
 * inside governance commands.
 */
export async function lockCapabilityVersionForDecisionInTx(
  tx: LockedCommandTx,
  capabilityVersionId: string,
  includeDependencies = true,
): Promise<LockedCapabilityTarget> {
  const versionId = assertUuidString(capabilityVersionId, 'capabilityVersionId');
  const graph = await lockCapabilityTargetGraphInTx(tx.client, tx.companyId, versionId, {
    includeDependencies,
  });
  return {
    capability: mapCapabilityIdentityRow(graph.identityRow),
    head: mapCapabilityHeadRow(graph.headRow),
    version: mapCapabilityVersionRow(graph.versionRow),
  };
}

export type RegisterCapabilityVersionTxInput = Omit<
  RegisterCapabilityVersionInput,
  'companyId' | 'actorPrincipalId' | 'idempotencyKey'
>;

export type RecordCapabilityEvaluationTxInput = Omit<
  RecordCapabilityEvaluationInput,
  'companyId' | 'actorPrincipalId' | 'idempotencyKey'
>;

export type TransitionCapabilityVersionTxInput = Omit<
  TransitionCapabilityVersionInput,
  'companyId' | 'actorPrincipalId' | 'idempotencyKey'
>;

export type PublishCapabilityTxInput = Omit<
  PublishCapabilityInput,
  'companyId' | 'actorPrincipalId' | 'idempotencyKey'
>;

export type QuarantineOrRevokeCapabilityTxInput = Omit<
  QuarantineOrRevokeCapabilityInput,
  'companyId' | 'actorPrincipalId' | 'idempotencyKey' | 'onDisabled'
>;

interface PreparedRegisterCapabilityInput {
  readonly slug: string;
  readonly kind: CapabilityKind;
  readonly requestedOrgId: OrgId | null | undefined;
  readonly description: string;
  readonly contentHash: string;
  readonly artifactRef: string | null;
  readonly worstCaseCostMicroUsd: MicroUsd;
  readonly normalizedSpec: Record<string, unknown>;
  readonly compositionBudgetCeilingMicroUsd: MicroUsd | undefined;
  readonly normalizedLocalCeiling: NormalizedScopeCeiling | undefined;
  readonly normalizedUpperCeiling: NormalizedScopeCeiling | undefined;
  readonly dependencies: readonly CapabilityId[];
  readonly sourceMemoryRefs: readonly string[];
  readonly sourceMemoryCheckIds: readonly string[];
  readonly sourceCapabilityCheckIds: readonly string[];
  readonly sourceCapabilityVersionCheckIds: readonly string[];
}

function prepareRegisterCapabilityInput(
  input: RegisterCapabilityVersionTxInput,
): PreparedRegisterCapabilityInput {
  const slug = assertValidSlug(input.slug);
  const kind = assertValidEnum<CapabilityKind>(input.kind, CAPABILITY_KIND_SET, 'kind');
  const requestedOrgId =
    input.ownerOrgId !== undefined && input.ownerOrgId !== null
      ? orgId(input.ownerOrgId)
      : input.ownerOrgId;
  const description = input.description !== undefined ? input.description.trim() : '';
  const contentHash = assertSha256Hex(input.contentHash, 'contentHash');
  const artifactRef = normalizeOptionalNonEmptyText(input.artifactRef, 'artifactRef');
  const worstCaseCostMicroUsd =
    input.worstCaseCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.worstCaseCostMicroUsd, 'worstCaseCostMicroUsd')
      : microUsd(0n);

  const { spec: normalizedSpec, compositionBudgetCeilingMicroUsd } = validateAndNormalizeSpec(
    kind,
    input.spec,
    input.composition,
  );
  const normalizedLocalCeiling = normalizeScopeCeiling(input.scopeCeiling, 'scopeCeiling');
  const normalizedUpperCeiling = normalizeScopeCeiling(
    input.upperScopeCeiling,
    'upperScopeCeiling',
  );

  const dependencies: CapabilityId[] = [];
  if (input.dependencies !== undefined) {
    if (!Array.isArray(input.dependencies)) {
      throw new OpcError('VALIDATION_ERROR', 'dependencies must be an array of CapabilityIds');
    }
    const seenDeps = new Set<CapabilityId>();
    for (const rawDep of input.dependencies) {
      const validDep = capabilityId(rawDep);
      if (!seenDeps.has(validDep)) {
        seenDeps.add(validDep);
        dependencies.push(validDep);
      }
    }
  }

  const sourceMemoryRefs: string[] = [];
  const sourceMemoryCheckIds: string[] = [];
  const sourceCapabilityCheckIds: string[] = [];
  const sourceCapabilityVersionCheckIds: string[] = [];
  if (input.sourceMemoryRefs !== undefined) {
    if (!Array.isArray(input.sourceMemoryRefs)) {
      throw new OpcError('VALIDATION_ERROR', 'sourceMemoryRefs must be an array of strings');
    }
    const seenRefs = new Set<string>();
    for (let i = 0; i < input.sourceMemoryRefs.length; i += 1) {
      const rawRef = input.sourceMemoryRefs[i];
      if (typeof rawRef !== 'string') {
        throw new OpcError(
          'VALIDATION_ERROR',
          `sourceMemoryRefs[${i}] must be a non-empty string`,
        );
      }
      const parsedRef = normalizeAssetRef(rawRef, `sourceMemoryRefs[${i}]`);
      if (parsedRef.kind === 'memory') {
        sourceMemoryCheckIds.push(parsedRef.id);
      } else if (parsedRef.kind === 'capability') {
        sourceCapabilityCheckIds.push(parsedRef.id);
      } else if (parsedRef.kind === 'capability_version') {
        sourceCapabilityVersionCheckIds.push(parsedRef.id);
      }
      if (!seenRefs.has(parsedRef.normalizedRef)) {
        seenRefs.add(parsedRef.normalizedRef);
        sourceMemoryRefs.push(parsedRef.normalizedRef);
      }
    }
  }

  return {
    slug,
    kind,
    requestedOrgId,
    description,
    contentHash,
    artifactRef,
    worstCaseCostMicroUsd,
    normalizedSpec,
    compositionBudgetCeilingMicroUsd,
    normalizedLocalCeiling,
    normalizedUpperCeiling,
    dependencies,
    sourceMemoryRefs,
    sourceMemoryCheckIds,
    sourceCapabilityCheckIds,
    sourceCapabilityVersionCheckIds,
  };
}

async function executeRegisterCapabilityVersionInTx(
  tx: LockedCommandTx,
  prepared: PreparedRegisterCapabilityInput,
  setDeniedAudit?: (entry: DeniedAuditEntry) => void,
): Promise<CommandHandlerOutput<RegisterCapabilityVersionResult>> {
  const {
    slug,
    kind,
    requestedOrgId,
    description,
    contentHash,
    artifactRef,
    worstCaseCostMicroUsd,
    normalizedSpec,
    compositionBudgetCeilingMicroUsd,
    normalizedLocalCeiling,
    normalizedUpperCeiling,
    dependencies,
    sourceMemoryRefs,
    sourceMemoryCheckIds,
    sourceCapabilityCheckIds,
    sourceCapabilityVersionCheckIds,
  } = prepared;

  // 1. Enforce Skill / ExecutionPackage local scope tightening & cost ceiling inside authorized tx
  const scopeResult = enforceScopeTightening(normalizedLocalCeiling, normalizedUpperCeiling, {
    worstCaseCostMicroUsd,
    ...(compositionBudgetCeilingMicroUsd !== undefined
      ? { compositionBudgetCeilingMicroUsd }
      : {}),
  });
  if (!scopeResult.ok) {
    setDeniedAudit?.({
      companyId: tx.companyId,
      principalId: tx.actor.principalId,
      operation: 'RouteOrgRequest',
      targetType: 'capability',
      targetId: slug,
      reason: scopeResult.reason,
      metadata: {
        action: 'register_capability_version',
        slug,
        kind,
        violations: scopeResult.violations,
      },
    });
    throw new OpcError('FORBIDDEN', scopeResult.reason, {
      slug,
      violations: scopeResult.violations,
    });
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

  const existingIdentityRes = await tx.client.query<RawCapabilityIdentityRow>(
    `SELECT company_id, id, slug, kind, owner_org_id, owner_principal_id, description, created_at
     FROM opc.capability_identity
     WHERE company_id = $1 AND slug = $2
     FOR UPDATE`,
    [tx.companyId, slug],
  );
  const existingIdentity = existingIdentityRes.rows[0];

  let identityRow: RawCapabilityIdentityRow;
  let headRow: RawCapabilityHeadRow;
  let createdNewIdentity = false;
  let nextVersion = 1;

  if (existingIdentity === undefined) {
    const resolvedOrgId = requestedOrgId === undefined ? tx.actor.orgId : requestedOrgId;
    if (requestedOrgId !== undefined && resolvedOrgId !== tx.actor.orgId) {
      const privileged = await isPrivilegedCapabilityWriterInTx(
        tx.client,
        tx.companyId,
        tx.actor,
        tx.nowIso,
      );
      if (!privileged) {
        throw new OpcError(
          'FORBIDDEN',
          'Only privileged non-agent actors can register a capability under a different organization',
          { requestedOrgId, actorOrgId: tx.actor.orgId },
        );
      }
    }

    const newCapId = capabilityId(randomUUID());
    const insertedIdentityRes = await tx.client.query<RawCapabilityIdentityRow>(
      `INSERT INTO opc.capability_identity (
         company_id, id, slug, kind, owner_org_id, owner_principal_id, description
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING company_id, id, slug, kind, owner_org_id, owner_principal_id, description, created_at`,
      [
        tx.companyId,
        newCapId,
        slug,
        kind,
        resolvedOrgId,
        tx.actor.principalId,
        description,
      ],
    );
    identityRow = insertedIdentityRes.rows[0]!;

    const insertedHeadRes = await tx.client.query<RawCapabilityHeadRow>(
      `INSERT INTO opc.capability_head (
         company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version
       ) VALUES ($1, $2, NULL, NULL, false, false, 1)
       RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
      [tx.companyId, newCapId],
    );
    headRow = insertedHeadRes.rows[0]!;
    createdNewIdentity = true;
  } else {
    const isOwner = existingIdentity.owner_principal_id === tx.actor.principalId;
    if (!isOwner) {
      const privileged = await isPrivilegedCapabilityWriterInTx(
        tx.client,
        tx.companyId,
        tx.actor,
        tx.nowIso,
      );
      if (!privileged) {
        const reason = `Only the capability owner or a privileged non-agent publisher can register a new version for slug '${slug}'`;
        setDeniedAudit?.({
          companyId: tx.companyId,
          principalId: tx.actor.principalId,
          operation: 'RouteOrgRequest',
          targetType: 'capability',
          targetId: existingIdentity.id,
          reason,
          metadata: {
            action: 'register_capability_version',
            slug,
            ownerPrincipalId: existingIdentity.owner_principal_id,
          },
        });
        throw new OpcError('FORBIDDEN', reason, {
          capabilityId: existingIdentity.id,
          slug,
        });
      }
    }

    if (existingIdentity.kind !== kind) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Cannot change immutable capability kind for slug '${slug}' (${existingIdentity.kind} !== ${kind})`,
        { slug, existingKind: existingIdentity.kind, requestedKind: kind },
      );
    }

    if (
      requestedOrgId !== undefined &&
      (requestedOrgId ?? null) !== existingIdentity.owner_org_id
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Cannot modify immutable ownerOrgId of existing capability identity',
        { capabilityId: existingIdentity.id, slug },
      );
    }

    const existingHead = await loadCapabilityHeadByIdInTx(
      tx.client,
      tx.companyId,
      capabilityId(existingIdentity.id),
      true,
    );
    if (existingHead === null) {
      const insertedHeadRes = await tx.client.query<RawCapabilityHeadRow>(
        `INSERT INTO opc.capability_head (
           company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version
         ) VALUES ($1, $2, NULL, NULL, false, false, 1)
         RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
        [tx.companyId, existingIdentity.id],
      );
      headRow = insertedHeadRes.rows[0]!;
    } else {
      headRow = existingHead;
    }

    const maxVerRes = await tx.client.query<{ readonly max_version: string | number }>(
      `SELECT COALESCE(MAX(version), 0) AS max_version
       FROM opc.capability_version
       WHERE company_id = $1 AND capability_id = $2`,
      [tx.companyId, existingIdentity.id],
    );
    const maxVersion = parseSafeIntColumn(
      maxVerRes.rows[0]?.max_version ?? 0,
      'capability_version.max_version',
    );
    nextVersion = maxVersion + 1;
    identityRow = existingIdentity;
  }

  const targetCapabilityId = capabilityId(identityRow.id);

  // 2. Validate dependencies exist in same company & not self-referential
  if (dependencies.length > 0) {
    for (const depId of dependencies) {
      if (depId === targetCapabilityId) {
        throw new OpcError('VALIDATION_ERROR', 'Capability cannot depend on itself', {
          capabilityId: targetCapabilityId,
        });
      }
    }
    const depRes = await tx.client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.capability_identity
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [tx.companyId, dependencies],
    );
    const foundDeps = new Set(depRes.rows.map((r) => r.id));
    for (const depId of dependencies) {
      if (!foundDeps.has(depId)) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          `Dependency capability ${depId} not found or access denied`,
          { dependencyCapabilityId: depId },
        );
      }
    }
  }

  // 3. Validate sourceMemoryRefs exist (for memory/capability refs) and are not revoked
  if (sourceMemoryCheckIds.length > 0) {
    const memRes = await tx.client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.memory_identity
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [tx.companyId, sourceMemoryCheckIds],
    );
    const foundMems = new Set(memRes.rows.map((r) => r.id));
    for (const memId of sourceMemoryCheckIds) {
      if (!foundMems.has(memId)) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          `Source memory ${memId} not found or access denied`,
          { memoryId: memId },
        );
      }
    }
  }
  if (sourceCapabilityCheckIds.length > 0) {
    const capCheckRes = await tx.client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.capability_identity
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [tx.companyId, sourceCapabilityCheckIds],
    );
    const foundCaps = new Set(capCheckRes.rows.map((r) => r.id));
    for (const cId of sourceCapabilityCheckIds) {
      if (!foundCaps.has(cId)) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          `Source capability ${cId} not found or access denied`,
          { capabilityId: cId },
        );
      }
    }
  }
  if (sourceCapabilityVersionCheckIds.length > 0) {
    const verCheckRes = await tx.client.query<{ readonly id: string }>(
      `SELECT id
       FROM opc.capability_version
       WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [tx.companyId, sourceCapabilityVersionCheckIds],
    );
    const foundVers = new Set(verCheckRes.rows.map((r) => r.id));
    for (const vId of sourceCapabilityVersionCheckIds) {
      if (!foundVers.has(vId)) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          `Source capability version ${vId} not found or access denied`,
          { capabilityVersionId: vId },
        );
      }
    }
  }
  for (const ref of sourceMemoryRefs) {
    if (await isRefRevokedInTx(tx.client, tx.companyId, ref)) {
      throw new OpcError(
        'FORBIDDEN',
        `Cannot register capability derived from revoked source ${ref}`,
        { sourceRef: ref },
      );
    }
  }

  // 4. Insert DRAFT capability_version
  const newVersionId = randomUUID();
  const insertedVersionRes = await tx.client.query<RawCapabilityVersionRow>(
    `INSERT INTO opc.capability_version (
       company_id, id, capability_id, version, kind, status, producer_principal_id,
       content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
       worst_case_cost_micro_usd
     ) VALUES ($1, $2, $3, $4, $5, 'DRAFT', $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12)
     RETURNING company_id, id, capability_id, version, kind, status, producer_principal_id,
               content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
               worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
               quarantined_at, quarantined_at_seq, created_at, updated_at`,
    [
      tx.companyId,
      newVersionId,
      targetCapabilityId,
      nextVersion,
      kind,
      tx.actor.principalId,
      contentHash,
      artifactRef,
      serializeJsonObject(normalizedSpec, 'spec'),
      serializeJsonObject(scopeResult.effective, 'scopeCeiling'),
      JSON.stringify(dependencies),
      worstCaseCostMicroUsd.toString(),
    ],
  );
  const versionRow = insertedVersionRes.rows[0]!;

  // 5. Validate acyclicity & persist USES and DERIVED_FROM lineage edges
  const sourceCapabilityRef = `capability:${targetCapabilityId}`;
  const desiredEdges: { readonly targetRef: string; readonly relation: LineageRelation }[] = [
    ...dependencies.map((depId) => ({
      targetRef: `capability:${depId}`,
      relation: 'USES' as const,
    })),
    ...sourceMemoryRefs.map((ref) => ({
      targetRef: ref,
      relation: 'DERIVED_FROM' as const,
    })),
  ];

  const createdLineageEdges: CapabilityLineageEdgeView[] = [];
  if (desiredEdges.length > 0) {
    const existingEdgesRes = await tx.client.query<{
      readonly source_ref: string;
      readonly target_ref: string;
      readonly relation: LineageRelation;
    }>(
      `SELECT source_ref, target_ref, relation
       FROM opc.asset_lineage_edge
       WHERE company_id = $1`,
      [tx.companyId],
    );

    const existingEdgeKeys = new Set(
      existingEdgesRes.rows.map((e) => `${e.source_ref}\0${e.target_ref}\0${e.relation}`),
    );
    const pendingEdges: { readonly targetRef: string; readonly relation: LineageRelation }[] = [];
    for (const desired of desiredEdges) {
      if (desired.targetRef === sourceCapabilityRef) {
        throw new OpcError('VALIDATION_ERROR', 'Self-referential lineage edge is forbidden');
      }
      const key = `${sourceCapabilityRef}\0${desired.targetRef}\0${desired.relation}`;
      if (!existingEdgeKeys.has(key)) {
        existingEdgeKeys.add(key);
        pendingEdges.push(desired);
      }
    }

    if (pendingEdges.length > 0) {
      const allCandidateEdges: LineageEdgeSnapshot[] = [
        ...existingEdgesRes.rows.map((e) => ({
          sourceRef: e.source_ref,
          targetRef: e.target_ref,
          relation: e.relation,
        })),
        ...pendingEdges.map((p) => ({
          sourceRef: sourceCapabilityRef,
          targetRef: p.targetRef,
          relation: p.relation,
        })),
      ];
      validateLineageTraversal(allCandidateEdges, sourceCapabilityRef);

      for (const edge of pendingEdges) {
        const insertedEdgeRes = await tx.client.query<RawLineageEdgeRow>(
          `INSERT INTO opc.asset_lineage_edge (
             company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json
           ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
           RETURNING company_id, id, source_ref, target_ref, relation, created_by_principal_id, metadata_json, created_at`,
          [
            tx.companyId,
            randomUUID(),
            sourceCapabilityRef,
            edge.targetRef,
            edge.relation,
            tx.actor.principalId,
            JSON.stringify({ capabilityVersionId: newVersionId, version: nextVersion }),
          ],
        );
        createdLineageEdges.push(mapLineageEdgeRow(insertedEdgeRes.rows[0]!));
      }
    }
  }

  const capabilityView = mapCapabilityIdentityRow(identityRow);
  const versionView = mapCapabilityVersionRow(versionRow);
  const headView = mapCapabilityHeadRow(headRow);

  return {
    result: {
      capability: capabilityView,
      version: versionView,
      head: headView,
      lineageEdges: createdLineageEdges,
      createdNewIdentity,
    },
    targetType: 'capability_version',
    targetId: versionView.versionId,
    auditSummary: `Registered capability ${slug} v${nextVersion} (${kind})`,
    events: [
      {
        eventType: 'capability.registered',
        aggregateType: 'capability',
        aggregateId: targetCapabilityId,
        correlationKey: targetCapabilityId,
        payload: {
          capabilityId: targetCapabilityId,
          versionId: versionView.versionId,
          slug,
          kind,
          version: nextVersion,
          createdNewIdentity,
        },
      },
    ],
  };
}

/**
 * In-transaction primitive for `registerCapabilityVersion` (intended for atomic composition
 * inside an existing `CommandBus` `company_guard`-locked transaction).
 */
export async function registerCapabilityVersionInTx(
  tx: LockedCommandTx,
  input: RegisterCapabilityVersionTxInput,
  setDeniedAudit?: (entry: DeniedAuditEntry) => void,
): Promise<CommandHandlerOutput<RegisterCapabilityVersionResult>> {
  const prepared = prepareRegisterCapabilityInput(input);
  return await executeRegisterCapabilityVersionInTx(tx, prepared, setDeniedAudit);
}

/**
 * Registers a new capability identity (if `slug` does not yet exist) and appends a new
 * `DRAFT` `opc.capability_version` (`RouteOrgRequest`).
 *
 * Enforces:
 * - Frozen 8 `CAPABILITY_KINDS`
 * - Non-executable `Knowledge` and `Strategy`
 * - Strict `Skill` / `ExecutionPackage` local scope tightening against `upperScopeCeiling`
 *   (recording durable `DENY` audit on widening)
 * - Owner / privileged publisher protection against peer-agent slug hijacking
 * - Acyclic `USES` (`dependencies`) and `DERIVED_FROM` (`sourceMemoryRefs`) lineage edges
 * - `validateCapabilityComposition` on workflow/tool DAGs
 */
export async function registerCapabilityVersion(
  bus: CommandBus,
  input: RegisterCapabilityVersionInput,
): Promise<CommandExecutionResult<RegisterCapabilityVersionResult>> {
  const prepared = prepareRegisterCapabilityInput(input);

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RegisterCapabilityVersionResult>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'register_capability_version',
          slug: prepared.slug,
          kind: prepared.kind,
          explicitOwnerOrgId: prepared.requestedOrgId !== undefined,
          ownerOrgId: prepared.requestedOrgId ?? null,
          description: prepared.description,
          contentHash: prepared.contentHash,
          artifactRef: prepared.artifactRef,
          spec: prepared.normalizedSpec,
          scopeCeiling: serializeScopeCeiling(prepared.normalizedLocalCeiling),
          upperScopeCeiling: serializeScopeCeiling(prepared.normalizedUpperCeiling),
          dependencies: prepared.dependencies,
          sourceMemoryRefs: prepared.sourceMemoryRefs,
          worstCaseCostMicroUsd: prepared.worstCaseCostMicroUsd.toString(),
        },
        resolveAuthContext: async (tx) => {
          const checks: TenantRefCheck[] = [
            { table: 'opc.organization', id: prepared.requestedOrgId ?? null },
            ...prepared.dependencies.map((depId): TenantRefCheck => ({
              table: 'opc.capability_identity',
              id: depId,
            })),
            ...prepared.sourceMemoryCheckIds.map((memId): TenantRefCheck => ({
              table: 'opc.memory_identity',
              id: memId,
            })),
            ...prepared.sourceCapabilityCheckIds.map((cId): TenantRefCheck => ({
              table: 'opc.capability_identity',
              id: cId,
            })),
            ...prepared.sourceCapabilityVersionCheckIds.map((vId): TenantRefCheck => ({
              table: 'opc.capability_version',
              id: vId,
            })),
          ];
          return await collectNestedCompanyContext(tx.client, tx.companyId, checks);
        },
        handler: async (tx) =>
          await executeRegisterCapabilityVersionInTx(tx, prepared, setDeniedAudit),
      }),
    bus,
  );
}

interface PreparedRecordEvaluationInput {
  readonly versionId: string;
  readonly datasetRef: string;
  readonly datasetHash: string;
  readonly rubricHash: string;
  readonly verdict: EvaluationVerdict;
  readonly evidenceRef: string | null;
  readonly reportObj: Record<string, unknown>;
  readonly serializedReport: string;
  readonly validatedMetric: {
    readonly sampleSize: number;
    readonly observedPasses: number;
    readonly unknownCount: number;
    readonly p95LatencyMs: number;
    readonly avgCostMicroUsd: MicroUsd;
  } | null;
}

function prepareRecordEvaluationInput(
  input: RecordCapabilityEvaluationTxInput,
): PreparedRecordEvaluationInput {
  const versionId = assertUuidString(input.capabilityVersionId, 'capabilityVersionId');
  const datasetRef = assertNonEmptyText(input.datasetRef, 'datasetRef');
  const datasetHash = assertSha256Hex(input.datasetHash, 'datasetHash');
  const rubricHash = assertSha256Hex(input.rubricHash, 'rubricHash');
  const verdict = assertValidEnum<EvaluationVerdict>(
    input.verdict,
    EVALUATION_VERDICT_SET,
    'verdict',
  );
  const evidenceRef = normalizeOptionalNonEmptyText(input.evidenceRef, 'evidenceRef');
  const reportObj = input.report ?? {};
  const serializedReport = serializeJsonObject(reportObj, 'report');

  let validatedMetric: PreparedRecordEvaluationInput['validatedMetric'] = null;
  if (input.profileMetrics !== undefined) {
    if (!isPlainRecord(input.profileMetrics)) {
      throw new OpcError('VALIDATION_ERROR', 'profileMetrics must be a plain object');
    }
    const summary = validateProfileMetricConservation({
      sampleSize: input.profileMetrics.sampleSize,
      observedPasses: input.profileMetrics.observedPasses,
      unknownCount: input.profileMetrics.unknownCount,
    });
    const p95LatencyMs =
      input.profileMetrics.p95LatencyMs !== undefined
        ? assertNonNegativePgInt32(input.profileMetrics.p95LatencyMs, 'profileMetrics.p95LatencyMs')
        : 0;
    const avgCostMicroUsd =
      input.profileMetrics.avgCostMicroUsd !== undefined
        ? assertMicroUsdBigInt(
            input.profileMetrics.avgCostMicroUsd,
            'profileMetrics.avgCostMicroUsd',
          )
        : microUsd(0n);

    validatedMetric = {
      sampleSize: summary.sampleSize,
      observedPasses: summary.observedPasses,
      unknownCount: summary.unknownCount,
      p95LatencyMs,
      avgCostMicroUsd,
    };
  }

  return {
    versionId,
    datasetRef,
    datasetHash,
    rubricHash,
    verdict,
    evidenceRef,
    reportObj,
    serializedReport,
    validatedMetric,
  };
}

async function executeRecordCapabilityEvaluationInTx(
  tx: LockedCommandTx,
  prepared: PreparedRecordEvaluationInput,
): Promise<CommandHandlerOutput<RecordCapabilityEvaluationResult>> {
  const {
    versionId,
    datasetRef,
    datasetHash,
    rubricHash,
    verdict,
    evidenceRef,
    serializedReport,
    validatedMetric,
  } = prepared;

  const lookupRes = await tx.client.query<{ readonly capability_id: string }>(
    'SELECT capability_id FROM opc.capability_version WHERE company_id = $1 AND id = $2',
    [tx.companyId, versionId],
  );
  const lookup = lookupRes.rows[0];
  if (lookup === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
  }
  const capId = capabilityId(lookup.capability_id);
  await lockCapabilityAggregateSetInTx(tx.client, tx.companyId, [capId]);

  let versionRow = await loadCapabilityVersionByIdInTx(tx.client, tx.companyId, versionId, true);
  if (versionRow === null) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
  }

  if (tx.actor.principalId === versionRow.producer_principal_id) {
    throw new OpcError(
      'SEPARATION_OF_DUTIES_VIOLATION',
      'Command VerifyStep violates not_producer separation of duties',
      { capabilityVersionId: versionId, producerPrincipalId: versionRow.producer_principal_id },
    );
  }

  if (versionRow.status === 'QUARANTINED') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      'QUARANTINED capability version must transition to EVALUATING via governance (transitionCapabilityVersion) before recording a new evaluation',
      { capabilityVersionId: versionId, status: versionRow.status },
    );
  }
  if (versionRow.status !== 'DRAFT' && versionRow.status !== 'EVALUATING') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot evaluate capability version in ${versionRow.status} status`,
      { capabilityVersionId: versionId, status: versionRow.status },
    );
  }

  if (versionRow.status === 'DRAFT') {
    versionRow = await updateCapabilityVersionStatusInTx(
      tx.client,
      tx.companyId,
      versionId,
      'EVALUATING',
    );
  }

  const newEvalId = evaluationId(randomUUID());
  const evalInsertRes = await tx.client.query<RawEvaluationRow>(
    `INSERT INTO opc.evaluation_record (
       company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
       dataset_ref, dataset_hash, rubric_hash, verdict, evidence_ref, report_json
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     RETURNING company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
               dataset_ref, dataset_hash, rubric_hash, verdict, evidence_ref, report_json, eval_seq, created_at`,
    [
      tx.companyId,
      newEvalId,
      versionId,
      versionRow.producer_principal_id,
      tx.actor.principalId,
      datasetRef,
      datasetHash,
      rubricHash,
      verdict,
      evidenceRef,
      serializedReport,
    ],
  );
  const evalRow = evalInsertRes.rows[0]!;

  let profileMetricView: CapabilityProfileMetricView | null = null;
  if (validatedMetric !== null) {
    const metricInsertRes = await tx.client.query<RawProfileMetricRow>(
      `INSERT INTO opc.capability_profile_metric (
         company_id, id, capability_version_id, evaluation_id,
         sample_size, observed_passes, unknown_count, p95_latency_ms, avg_cost_micro_usd
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING company_id, id, capability_version_id, evaluation_id, sample_size,
                 observed_passes, unknown_count, p95_latency_ms, avg_cost_micro_usd, created_at`,
      [
        tx.companyId,
        randomUUID(),
        versionId,
        newEvalId,
        validatedMetric.sampleSize,
        validatedMetric.observedPasses,
        validatedMetric.unknownCount,
        validatedMetric.p95LatencyMs,
        validatedMetric.avgCostMicroUsd.toString(),
      ],
    );
    profileMetricView = mapProfileMetricRow(metricInsertRes.rows[0]!);
  }

  const updatedVerRes = await tx.client.query<RawCapabilityVersionRow>(
    `UPDATE opc.capability_version
     SET last_evaluation_id = $3
     WHERE company_id = $1 AND id = $2
     RETURNING company_id, id, capability_id, version, kind, status, producer_principal_id,
               content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
               worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
               quarantined_at, quarantined_at_seq, created_at, updated_at`,
    [tx.companyId, versionId, newEvalId],
  );
  const updatedVersionView = mapCapabilityVersionRow(updatedVerRes.rows[0]!);
  const evalView = mapEvaluationRow(evalRow);

  return {
    result: {
      evaluation: evalView,
      profileMetric: profileMetricView,
      version: updatedVersionView,
    },
    targetType: 'capability_version',
    targetId: versionId,
    auditSummary: `Recorded ${verdict} evaluation ${newEvalId} for capability_version ${versionId}`,
    events: [
      {
        eventType: 'capability.evaluated',
        aggregateType: 'capability',
        aggregateId: capId,
        correlationKey: capId,
        payload: {
          capabilityId: capId,
          capabilityVersionId: versionId,
          evaluationId: newEvalId,
          verdict,
          reviewerPrincipalId: tx.actor.principalId,
          evalSeq: evalView.evalSeq,
        },
      },
    ],
  };
}

/**
 * In-transaction primitive for `recordCapabilityEvaluation`.
 */
export async function recordCapabilityEvaluationInTx(
  tx: LockedCommandTx,
  input: RecordCapabilityEvaluationTxInput,
): Promise<CommandHandlerOutput<RecordCapabilityEvaluationResult>> {
  const prepared = prepareRecordEvaluationInput(input);
  return await executeRecordCapabilityEvaluationInTx(tx, prepared);
}

/**
 * Records an independent evaluation (`VerifyStep`) for a `DRAFT` or `EVALUATING` capability version.
 * Kernel enforces `not_producer` SoD via `resolveAuthContext` returning `producerPrincipalId`.
 */
export async function recordCapabilityEvaluation(
  bus: CommandBus,
  input: RecordCapabilityEvaluationInput,
): Promise<CommandExecutionResult<RecordCapabilityEvaluationResult>> {
  const prepared = prepareRecordEvaluationInput(input);

  return await bus.execute<RecordCapabilityEvaluationResult>({
    command: 'VerifyStep',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'record_capability_evaluation',
      capabilityVersionId: prepared.versionId,
      datasetRef: prepared.datasetRef,
      datasetHash: prepared.datasetHash,
      rubricHash: prepared.rubricHash,
      verdict: prepared.verdict,
      evidenceRef: prepared.evidenceRef,
      report: prepared.reportObj,
      profileMetrics:
        prepared.validatedMetric !== null
          ? {
              sampleSize: prepared.validatedMetric.sampleSize,
              observedPasses: prepared.validatedMetric.observedPasses,
              unknownCount: prepared.validatedMetric.unknownCount,
              p95LatencyMs: prepared.validatedMetric.p95LatencyMs,
              avgCostMicroUsd: prepared.validatedMetric.avgCostMicroUsd.toString(),
            }
          : null,
    },
    resolveAuthContext: async (tx) => {
      const verRes = await tx.client.query<{
        readonly company_id: string;
        readonly producer_principal_id: string;
      }>(
        'SELECT company_id, producer_principal_id FROM opc.capability_version WHERE id = $1',
        [prepared.versionId],
      );
      const verRow = verRes.rows[0];
      if (verRow === undefined) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Capability version not found or access denied',
        );
      }
      if (verRow.company_id !== tx.companyId) {
        return {
          resource: {
            companyId: tx.companyId,
            nestedCompanyIds: [companyId(verRow.company_id)],
          },
        };
      }
      return {
        resource: {
          companyId: tx.companyId,
          producerPrincipalId: principalId(verRow.producer_principal_id),
        },
      };
    },
    handler: async (tx) => await executeRecordCapabilityEvaluationInTx(tx, prepared),
  });
}

function prepareTransitionCapabilityVersionInput(input: TransitionCapabilityVersionTxInput): {
  readonly versionId: string;
  readonly targetStatus: CapabilityVersionStatus;
  readonly reason: string;
} {
  const versionId = assertUuidString(input.capabilityVersionId, 'capabilityVersionId');
  const targetStatus = assertValidEnum<CapabilityVersionStatus>(
    input.targetStatus,
    CAPABILITY_VERSION_STATUS_SET,
    'targetStatus',
  );
  const reason = input.reason !== undefined ? input.reason.trim() : `Transition to ${targetStatus}`;
  return { versionId, targetStatus, reason };
}

/**
 * In-transaction primitive for `transitionCapabilityVersion`.
 */
export async function transitionCapabilityVersionInTx(
  tx: LockedCommandTx,
  input: TransitionCapabilityVersionTxInput,
  setDeniedAudit?: (entry: DeniedAuditEntry) => void,
): Promise<CommandHandlerOutput<TransitionCapabilityVersionResult>> {
  const { versionId, targetStatus, reason } = prepareTransitionCapabilityVersionInput(input);
  const noopSetDenied: (entry: DeniedAuditEntry) => void = setDeniedAudit ?? (() => undefined);

  const lockedGraph = await lockCapabilityTargetGraphInTx(tx.client, tx.companyId, versionId, {
    includeDependencies: targetStatus === 'CANARY' || targetStatus === 'ACTIVE',
  });
  const { capId, identityRow, lockedHeads, closure } = lockedGraph;
  let headRow = lockedGraph.headRow;
  let versionRow = lockedGraph.versionRow;

  assertCapabilityVersionTransition(versionRow.status, targetStatus);

  let releaseAction: CapabilityReleaseAction | null = null;
  let releaseEvalId: string | null = versionRow.last_evaluation_id;

  if (targetStatus === 'CANARY' || targetStatus === 'ACTIVE') {
    const evalRow = await verifyEvaluationAndSodInTx(tx.client, {
      companyId: tx.companyId,
      actorPrincipalId: tx.actor.principalId,
      operation: 'PublishCapability',
      versionRow,
      setDeniedAudit: noopSetDenied,
    });
    await verifyDependenciesAndCompositionInTx(tx.client, {
      companyId: tx.companyId,
      versionRow,
      lockedHeads,
      closure,
    });
    releaseEvalId = evalRow.id;
    releaseAction = targetStatus === 'CANARY' ? 'CANARY' : 'PROMOTE';
  } else if (targetStatus === 'QUARANTINED') {
    releaseAction = 'QUARANTINE';
  } else if (targetStatus === 'DEPRECATED') {
    releaseAction = 'DEPRECATE';
  } else if (targetStatus === 'RETIRED') {
    releaseAction = 'RETIRE';
  }

  versionRow = await updateCapabilityVersionStatusInTx(
    tx.client,
    tx.companyId,
    versionId,
    targetStatus,
  );

  const versionNum = parseSafeIntColumn(versionRow.version, 'capability_version.version');
  const headCasVersion = parseSafeIntColumn(
    headRow.head_cas_version,
    'capability_head.head_cas_version',
  );
  const isHeadTarget = headRow.active_version_id === versionId;

  if (targetStatus === 'CANARY' || targetStatus === 'ACTIVE') {
    const headRes = await tx.client.query<RawCapabilityHeadRow>(
      `UPDATE opc.capability_head
       SET active_version_id = $3,
           active_version = $4,
           enabled = true,
           quarantined = false,
           head_cas_version = head_cas_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND capability_id = $2 AND head_cas_version = $5
       RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
      [tx.companyId, capId, versionId, versionNum, headCasVersion],
    );
    const updatedHead = headRes.rows[0];
    if (updatedHead === undefined) {
      throw new OpcError('CONFLICT_CAS', 'Capability head CAS update conflicted', {
        capabilityId: capId,
      });
    }
    headRow = updatedHead;
  } else if (
    targetStatus === 'QUARANTINED' &&
    (isHeadTarget || headRow.active_version_id === null)
  ) {
    const headRes = await tx.client.query<RawCapabilityHeadRow>(
      `UPDATE opc.capability_head
       SET enabled = false,
           quarantined = true,
           head_cas_version = head_cas_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND capability_id = $2
       RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
      [tx.companyId, capId],
    );
    headRow = headRes.rows[0]!;
  } else if ((targetStatus === 'RETIRED' || targetStatus === 'REJECTED') && isHeadTarget) {
    const headRes = await tx.client.query<RawCapabilityHeadRow>(
      `UPDATE opc.capability_head
       SET enabled = false,
           head_cas_version = head_cas_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND capability_id = $2
       RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
      [tx.companyId, capId],
    );
    headRow = headRes.rows[0]!;
  }

  let releaseView: CapabilityReleaseView | null = null;
  if (releaseAction !== null) {
    const releaseRow = await insertCapabilityReleaseInTx(tx.client, {
      companyId: tx.companyId,
      capabilityId: capId,
      capabilityVersionId: versionId,
      version: parseSafeIntColumn(versionRow.version, 'capability_version.version'),
      evaluationId: releaseEvalId,
      approverPrincipalId: tx.actor.principalId,
      action: releaseAction,
      reason,
    });
    releaseView = mapReleaseRow(releaseRow);
  }

  const eventType =
    targetStatus === 'QUARANTINED'
      ? 'capability.quarantined'
      : targetStatus === 'RETIRED'
        ? 'capability.retired'
        : 'capability.transitioned';

  return {
    result: {
      capability: mapCapabilityIdentityRow(identityRow),
      version: mapCapabilityVersionRow(versionRow),
      head: mapCapabilityHeadRow(headRow),
      release: releaseView,
    },
    targetType: 'capability_version',
    targetId: versionId,
    auditSummary: `Transitioned capability_version ${versionId} to ${targetStatus}`,
    events: [
      {
        eventType,
        aggregateType: 'capability',
        aggregateId: capId,
        correlationKey: capId,
        payload: {
          capabilityId: capId,
          capabilityVersionId: versionId,
          targetStatus,
          releaseId: releaseView?.releaseId ?? null,
        },
      },
    ],
  };
}

/**
 * Transitions a `capability_version` status under governance (`PublishCapability`, `human | service` only).
 * Enforces `assertCapabilityVersionTransition`, post-quarantine fresh `PASS` evaluation & 3-domain SoD
 * for `CANARY`/`ACTIVE`, and updates `capability_head` when quarantining/retiring/rejecting the active head.
 */
export async function transitionCapabilityVersion(
  bus: CommandBus,
  input: TransitionCapabilityVersionInput,
): Promise<CommandExecutionResult<TransitionCapabilityVersionResult>> {
  const prepared = prepareTransitionCapabilityVersionInput(input);

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<TransitionCapabilityVersionResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'transition_capability_version',
          capabilityVersionId: prepared.versionId,
          targetStatus: prepared.targetStatus,
          reason: prepared.reason,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.capability_version', id: prepared.versionId },
          ]),
        handler: async (tx) =>
          await transitionCapabilityVersionInTx(tx, input, setDeniedAudit),
      }),
    bus,
  );
}

function preparePublishCapabilityInput(input: PublishCapabilityTxInput): {
  readonly versionId: string;
  readonly expectedCapId: CapabilityId | null;
  readonly targetStatus: 'CANARY' | 'ACTIVE';
  readonly expectedHeadCasVersion: number | null;
  readonly budgetCeilingOverride: MicroUsd | undefined;
  readonly reason: string;
} {
  const versionId = assertUuidString(input.capabilityVersionId, 'capabilityVersionId');
  const expectedCapId =
    input.capabilityId !== undefined ? capabilityId(input.capabilityId) : null;
  const targetStatus: 'CANARY' | 'ACTIVE' = input.targetStatus ?? 'ACTIVE';
  if (targetStatus !== 'CANARY' && targetStatus !== 'ACTIVE') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `publishCapability targetStatus must be 'CANARY' or 'ACTIVE'`,
      { targetStatus },
    );
  }
  const expectedHeadCasVersion =
    input.expectedHeadCasVersion !== undefined
      ? assertPositiveSafeInt(input.expectedHeadCasVersion, 'expectedHeadCasVersion')
      : null;
  const budgetCeilingOverride =
    input.budgetCeilingMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.budgetCeilingMicroUsd, 'budgetCeilingMicroUsd')
      : undefined;
  const reason = input.reason !== undefined ? input.reason.trim() : `Publish as ${targetStatus}`;
  return {
    versionId,
    expectedCapId,
    targetStatus,
    expectedHeadCasVersion,
    budgetCeilingOverride,
    reason,
  };
}

/**
 * In-transaction primitive for `publishCapability`.
 */
export async function publishCapabilityInTx(
  tx: LockedCommandTx,
  input: PublishCapabilityTxInput,
  setDeniedAudit?: (entry: DeniedAuditEntry) => void,
): Promise<CommandHandlerOutput<PublishCapabilityResult>> {
  const {
    versionId,
    expectedCapId,
    targetStatus,
    expectedHeadCasVersion,
    budgetCeilingOverride,
    reason,
  } = preparePublishCapabilityInput(input);
  const noopSetDenied: (entry: DeniedAuditEntry) => void = setDeniedAudit ?? (() => undefined);

  const lockedGraph = await lockCapabilityTargetGraphInTx(tx.client, tx.companyId, versionId, {
    expectedCapId,
    includeDependencies: true,
  });
  const { capId, identityRow, headRow, lockedHeads, closure } = lockedGraph;
  let versionRow = lockedGraph.versionRow;

  const headCasVersion = parseSafeIntColumn(
    headRow.head_cas_version,
    'capability_head.head_cas_version',
  );
  if (expectedHeadCasVersion !== null && headCasVersion !== expectedHeadCasVersion) {
    throw new OpcError(
      'CONFLICT_CAS',
      `Capability head CAS mismatch: expected ${expectedHeadCasVersion}, got ${headCasVersion}`,
      { capabilityId: capId, expectedHeadCasVersion, actualHeadCasVersion: headCasVersion },
    );
  }

  if (targetStatus === 'CANARY') {
    assertCapabilityVersionTransition(versionRow.status, 'CANARY');
  } else {
    if (versionRow.status !== 'EVALUATING' && versionRow.status !== 'CANARY') {
      assertCapabilityVersionTransition(versionRow.status, 'ACTIVE');
    }
  }

  const evalRow = await verifyEvaluationAndSodInTx(tx.client, {
    companyId: tx.companyId,
    actorPrincipalId: tx.actor.principalId,
    operation: 'PublishCapability',
    versionRow,
    setDeniedAudit: noopSetDenied,
  });

  await verifyDependenciesAndCompositionInTx(tx.client, {
    companyId: tx.companyId,
    versionRow,
    lockedHeads,
    closure,
    ...(budgetCeilingOverride !== undefined ? { budgetCeilingOverride } : {}),
  });

  const versionNum = parseSafeIntColumn(versionRow.version, 'capability_version.version');
  const createdReleases: CapabilityReleaseView[] = [];

  if (targetStatus === 'CANARY') {
    versionRow = await updateCapabilityVersionStatusInTx(
      tx.client,
      tx.companyId,
      versionId,
      'CANARY',
    );
    const relRow = await insertCapabilityReleaseInTx(tx.client, {
      companyId: tx.companyId,
      capabilityId: capId,
      capabilityVersionId: versionId,
      version: versionNum,
      evaluationId: evalRow.id,
      approverPrincipalId: tx.actor.principalId,
      action: 'CANARY',
      reason,
    });
    createdReleases.push(mapReleaseRow(relRow));
  } else {
    if (versionRow.status === 'EVALUATING') {
      versionRow = await updateCapabilityVersionStatusInTx(
        tx.client,
        tx.companyId,
        versionId,
        'CANARY',
      );
      const canaryRelRow = await insertCapabilityReleaseInTx(tx.client, {
        companyId: tx.companyId,
        capabilityId: capId,
        capabilityVersionId: versionId,
        version: versionNum,
        evaluationId: evalRow.id,
        approverPrincipalId: tx.actor.principalId,
        action: 'CANARY',
        reason: `${reason} (canary gate)`,
      });
      createdReleases.push(mapReleaseRow(canaryRelRow));
    }
    versionRow = await updateCapabilityVersionStatusInTx(
      tx.client,
      tx.companyId,
      versionId,
      'ACTIVE',
    );
    const promoteRelRow = await insertCapabilityReleaseInTx(tx.client, {
      companyId: tx.companyId,
      capabilityId: capId,
      capabilityVersionId: versionId,
      version: versionNum,
      evaluationId: evalRow.id,
      approverPrincipalId: tx.actor.principalId,
      action: 'PROMOTE',
      reason,
    });
    createdReleases.push(mapReleaseRow(promoteRelRow));
  }

  const updatedHeadRes = await tx.client.query<RawCapabilityHeadRow>(
    `UPDATE opc.capability_head
     SET active_version_id = $3,
         active_version = $4,
         enabled = true,
         quarantined = false,
         head_cas_version = head_cas_version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND capability_id = $2 AND head_cas_version = $5
     RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
    [tx.companyId, capId, versionId, versionNum, headCasVersion],
  );
  const updatedHeadRow = updatedHeadRes.rows[0];
  if (updatedHeadRow === undefined) {
    throw new OpcError('CONFLICT_CAS', 'Capability head CAS update conflicted', {
      capabilityId: capId,
    });
  }

  const finalRelease = createdReleases[createdReleases.length - 1]!;
  const capabilityView = mapCapabilityIdentityRow(identityRow);
  const versionView = mapCapabilityVersionRow(versionRow);
  const headView = mapCapabilityHeadRow(updatedHeadRow);

  return {
    result: {
      capability: capabilityView,
      version: versionView,
      head: headView,
      release: finalRelease,
      releases: createdReleases,
    },
    targetType: 'capability',
    targetId: capId,
    auditSummary: `Published capability ${identityRow.slug} v${versionNum} as ${targetStatus}`,
    events: [
      {
        eventType: 'capability.published',
        aggregateType: 'capability',
        aggregateId: capId,
        correlationKey: capId,
        payload: {
          capabilityId: capId,
          capabilityVersionId: versionId,
          slug: identityRow.slug,
          version: versionNum,
          targetStatus,
          releaseId: finalRelease.releaseId,
        },
      },
    ],
  };
}

/**
 * Publishes an independently verified capability version to `CANARY` or `ACTIVE` (`PublishCapability`,
 * `human | service` only), enforcing 3-domain SoD, post-quarantine eval freshness, active dependency
 * closure, composition validation, and CAS head promotion.
 */
export async function publishCapability(
  bus: CommandBus,
  input: PublishCapabilityInput,
): Promise<CommandExecutionResult<PublishCapabilityResult>> {
  const prepared = preparePublishCapabilityInput(input);

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<PublishCapabilityResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'publish_capability',
          capabilityId: prepared.expectedCapId,
          capabilityVersionId: prepared.versionId,
          targetStatus: prepared.targetStatus,
          expectedHeadCasVersion: prepared.expectedHeadCasVersion,
          budgetCeilingMicroUsd: prepared.budgetCeilingOverride?.toString() ?? null,
          reason: prepared.reason,
        },
        resolveAuthContext: async (tx) => {
          const checks: TenantRefCheck[] = [
            { table: 'opc.capability_version', id: prepared.versionId },
          ];
          if (prepared.expectedCapId !== null) {
            checks.push({ table: 'opc.capability_identity', id: prepared.expectedCapId });
          }
          const verRes = await tx.client.query<{ readonly dependencies_json: unknown }>(
            'SELECT dependencies_json FROM opc.capability_version WHERE id = $1',
            [prepared.versionId],
          );
          const depIds = parseJsonStringArray(verRes.rows[0]?.dependencies_json);
          for (const depId of depIds) {
            if (UUID_PATTERN.test(depId)) {
              checks.push({ table: 'opc.capability_identity', id: depId });
            }
          }
          return await collectNestedCompanyContext(tx.client, tx.companyId, checks);
        },
        handler: async (tx) => await publishCapabilityInTx(tx, input, setDeniedAudit),
      }),
    bus,
  );
}

function prepareQuarantineOrRevokeInput(input: QuarantineOrRevokeCapabilityTxInput): {
  readonly capId: CapabilityId;
  readonly requestedVersionId: string | null;
  readonly action: 'QUARANTINE' | 'REVOKE';
  readonly reason: string;
} {
  const capId = capabilityId(input.capabilityId);
  const requestedVersionId =
    input.versionId !== undefined ? assertUuidString(input.versionId, 'versionId') : null;
  if (input.action !== 'QUARANTINE' && input.action !== 'REVOKE') {
    throw new OpcError('VALIDATION_ERROR', `action must be 'QUARANTINE' or 'REVOKE'`, {
      action: input.action,
    });
  }
  const action = input.action;
  const reason = assertNonEmptyText(input.reason, 'reason');
  return { capId, requestedVersionId, action, reason };
}

/**
 * In-transaction primitive for `quarantineOrRevokeCapability`.
 */
export async function quarantineOrRevokeCapabilityInTx(
  tx: LockedCommandTx,
  input: QuarantineOrRevokeCapabilityTxInput,
): Promise<CommandHandlerOutput<QuarantineOrRevokeCapabilityResult>> {
  const { capId, requestedVersionId, action, reason } = prepareQuarantineOrRevokeInput(input);

  const locked = await lockCapabilityAggregateSetInTx(tx.client, tx.companyId, [capId]);
  const identityRow = locked.identities.get(capId);
  const headRow = locked.heads.get(capId);
  if (identityRow === undefined || headRow === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability not found or access denied');
  }

  const targetVersionRows: RawCapabilityVersionRow[] = [];
  if (requestedVersionId !== null) {
    const res = await tx.client.query<RawCapabilityVersionRow>(
      `SELECT company_id, id, capability_id, version, kind, status, producer_principal_id,
              content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
              worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
              quarantined_at, quarantined_at_seq, created_at, updated_at
       FROM opc.capability_version
       WHERE company_id = $1 AND capability_id = $2 AND id = $3
       FOR UPDATE`,
      [tx.companyId, capId, requestedVersionId],
    );
    const found = res.rows[0];
    if (found === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
    }
    if (TERMINAL_STATUS_SET.has(found.status)) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Cannot ${action} capability version in terminal ${found.status} status`,
        { capabilityVersionId: found.id, status: found.status },
      );
    }
    targetVersionRows.push(found);
  } else {
    const allVerRes = await tx.client.query<RawCapabilityVersionRow>(
      `SELECT company_id, id, capability_id, version, kind, status, producer_principal_id,
              content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
              worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
              quarantined_at, quarantined_at_seq, created_at, updated_at
       FROM opc.capability_version
       WHERE company_id = $1 AND capability_id = $2
       ORDER BY version DESC
       FOR UPDATE`,
      [tx.companyId, capId],
    );
    if (allVerRes.rows.length === 0) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
    }
    const nonTerminal = allVerRes.rows.filter((v) => !TERMINAL_STATUS_SET.has(v.status));
    if (nonTerminal.length === 0) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Cannot ${action} capability: all versions are already in terminal status`,
        { capabilityId: capId },
      );
    }
    targetVersionRows.push(...nonTerminal);
  }

  const updatedVersions: RawCapabilityVersionRow[] = [];
  const createdReleases: RawReleaseRow[] = [];
  for (let ver of targetVersionRows) {
    if (ver.status === 'DRAFT') {
      ver = await updateCapabilityVersionStatusInTx(tx.client, tx.companyId, ver.id, 'EVALUATING');
    }
    if (ver.status !== 'QUARANTINED') {
      ver = await updateCapabilityVersionStatusInTx(tx.client, tx.companyId, ver.id, 'QUARANTINED');
    }
    if (action === 'REVOKE') {
      ver = await updateCapabilityVersionStatusInTx(tx.client, tx.companyId, ver.id, 'RETIRED');
    }
    updatedVersions.push(ver);

    const relRow = await insertCapabilityReleaseInTx(tx.client, {
      companyId: tx.companyId,
      capabilityId: capId,
      capabilityVersionId: ver.id,
      version: parseSafeIntColumn(ver.version, 'capability_version.version'),
      evaluationId: ver.last_evaluation_id,
      approverPrincipalId: tx.actor.principalId,
      action,
      reason,
    });
    createdReleases.push(relRow);
  }

  const primaryIdx =
    headRow.active_version_id !== null
      ? Math.max(
          0,
          updatedVersions.findIndex((v) => v.id === headRow.active_version_id),
        )
      : 0;
  const targetVersionRow = updatedVersions[primaryIdx]!;
  const releaseRow = createdReleases[primaryIdx]!;

  const shouldDisableHead =
    requestedVersionId === null ||
    headRow.active_version_id === null ||
    headRow.active_version_id === targetVersionRow.id;

  let updatedHeadRow = headRow;
  if (shouldDisableHead) {
    const updatedHeadRes = await tx.client.query<RawCapabilityHeadRow>(
      `UPDATE opc.capability_head
       SET enabled = false,
           quarantined = true,
           head_cas_version = head_cas_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND capability_id = $2
       RETURNING company_id, capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version, updated_at`,
      [tx.companyId, capId],
    );
    updatedHeadRow = updatedHeadRes.rows[0]!;
  }

  const eventType = action === 'REVOKE' ? 'capability.revoked' : 'capability.quarantined';
  const capabilityView = mapCapabilityIdentityRow(identityRow);
  const versionView = mapCapabilityVersionRow(targetVersionRow);
  const headView = mapCapabilityHeadRow(updatedHeadRow);
  const releaseView = mapReleaseRow(releaseRow);

  const disabledToolNameSet = new Set<string>();
  for (const ver of updatedVersions) {
    const parsedSpec = parseJsonRecord(ver.spec_json);
    const rawToolName = parsedSpec['toolName'];
    if (typeof rawToolName === 'string' && rawToolName.trim().length > 0) {
      disabledToolNameSet.add(rawToolName.trim());
    }
  }
  disabledToolNameSet.add(identityRow.slug);
  const disabledToolNames = [...disabledToolNameSet];

  return {
    result: {
      capability: capabilityView,
      version: versionView,
      head: headView,
      release: releaseView,
      headDisabled: shouldDisableHead,
      disabledToolNames,
    },
    targetType: 'capability',
    targetId: capId,
    auditSummary: `${action} capability ${identityRow.slug} (${updatedVersions.length} version(s)): ${reason}`,
    events: [
      {
        eventType,
        aggregateType: 'capability',
        aggregateId: capId,
        correlationKey: capId,
        payload: {
          capabilityId: capId,
          capabilityVersionId: targetVersionRow.id,
          affectedVersionIds: updatedVersions.map((v) => v.id),
          slug: identityRow.slug,
          action,
          reason,
          headDisabled: shouldDisableHead,
          releaseId: releaseView.releaseId,
        },
      },
    ],
  };
}

/**
 * Instantly quarantines (`QUARANTINE`) or permanently revokes (`REVOKE`) a capability or version
 * (`PublishCapability`, `human | service` only).
 * Disables `capability_head` immediately, records immutable `capability_release`, emits outbox event,
 * and invokes `onDisabled(slug, disabledToolNames)` after the transaction commits.
 */
export async function quarantineOrRevokeCapability(
  bus: CommandBus,
  input: QuarantineOrRevokeCapabilityInput,
): Promise<CommandExecutionResult<QuarantineOrRevokeCapabilityResult>> {
  const prepared = prepareQuarantineOrRevokeInput(input);

  const execResult = await bus.execute<QuarantineOrRevokeCapabilityResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'quarantine_or_revoke_capability',
      capabilityId: prepared.capId,
      versionId: prepared.requestedVersionId,
      releaseAction: prepared.action,
      reason: prepared.reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.capability_identity', id: prepared.capId },
        { table: 'opc.capability_version', id: prepared.requestedVersionId },
      ]),
    handler: async (tx) => await quarantineOrRevokeCapabilityInTx(tx, input),
  });

  if (!execResult.replayed && execResult.result.headDisabled && input.onDisabled !== undefined) {
    input.onDisabled(execResult.result.capability.slug, execResult.result.disabledToolNames);
  }

  return execResult;
}

/**
 * Resolves either an explicitly pinned `capabilityVersionId` (preserving in-flight run stability)
 * or the currently active, enabled, non-quarantined `capability_head` (`QueryAuthorizedView`).
 * Fails closed (`NOT_FOUND_OR_FORBIDDEN`) when unpinned lookup hits a disabled/quarantined head.
 */
export async function resolvePinnedCapability(
  bus: CommandBus,
  input: ResolvePinnedCapabilityInput,
): Promise<CommandExecutionResult<ResolvePinnedCapabilityResult>> {
  const requestedCapId =
    input.capabilityId !== undefined ? capabilityId(input.capabilityId) : null;
  const requestedSlug = normalizeOptionalNonEmptyText(input.slug, 'slug');
  if (requestedCapId === null && requestedSlug === null) {
    throw new OpcError('VALIDATION_ERROR', 'Either capabilityId or slug must be provided');
  }
  const validSlug = requestedSlug !== null ? assertValidSlug(requestedSlug) : null;
  const pinnedVersionId =
    input.pinnedVersionId !== undefined
      ? assertUuidString(input.pinnedVersionId, 'pinnedVersionId')
      : null;
  const requireDispatchable = input.requireDispatchable ?? false;

  return await bus.execute<ResolvePinnedCapabilityResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ResolvePinnedCapability',
      capabilityId: requestedCapId,
      slug: validSlug,
      pinnedVersionId,
      requireDispatchable,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.capability_identity', id: requestedCapId },
        { table: 'opc.capability_version', id: pinnedVersionId },
      ]),
    handler: async (tx) => {
      let identityRow: RawCapabilityIdentityRow | null = null;
      if (requestedCapId !== null) {
        identityRow = await loadCapabilityIdentityByIdInTx(
          tx.client,
          tx.companyId,
          requestedCapId,
          false,
        );
        if (identityRow !== null && validSlug !== null && identityRow.slug !== validSlug) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Capability slug does not match specified capabilityId',
          );
        }
      } else if (validSlug !== null) {
        const bySlugRes = await tx.client.query<RawCapabilityIdentityRow>(
          `SELECT company_id, id, slug, kind, owner_org_id, owner_principal_id, description, created_at
           FROM opc.capability_identity
           WHERE company_id = $1 AND slug = $2`,
          [tx.companyId, validSlug],
        );
        identityRow = bySlugRes.rows[0] ?? null;
      }

      if (identityRow === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability not found or access denied');
      }

      const capId = capabilityId(identityRow.id);
      const headRow = await loadCapabilityHeadByIdInTx(tx.client, tx.companyId, capId, false);
      if (headRow === null) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability head not found or access denied');
      }

      if (pinnedVersionId !== null) {
        const versionRow = await loadCapabilityVersionByIdInTx(
          tx.client,
          tx.companyId,
          pinnedVersionId,
          false,
        );
        if (versionRow === null || versionRow.capability_id !== capId) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'Pinned capability version not found or access denied',
          );
        }

        const isActiveHead =
          headRow.active_version_id === versionRow.id && headRow.enabled && !headRow.quarantined;
        const quarantined = headRow.quarantined || versionRow.status === 'QUARANTINED';
        const revoked = versionRow.status === 'RETIRED' || versionRow.status === 'REJECTED';
        const dispatchAllowed = !headRow.quarantined && DISPATCHABLE_STATUS_SET.has(versionRow.status);

        if (requireDispatchable && !dispatchAllowed) {
          throw new OpcError(
            'FORBIDDEN',
            'Pinned capability version is quarantined, revoked, or not dispatchable',
            {
              capabilityId: capId,
              pinnedVersionId,
              status: versionRow.status,
              quarantined,
              revoked,
            },
          );
        }

        const latestProfileMetric = await loadLatestProfileMetricForVersionInTx(
          tx.client,
          tx.companyId,
          versionRow.id,
        );

        return {
          result: {
            capability: mapCapabilityIdentityRow(identityRow),
            head: mapCapabilityHeadRow(headRow),
            pinnedVersion: mapCapabilityVersionRow(versionRow),
            isActiveHead,
            quarantined,
            revoked,
            dispatchAllowed,
            latestProfileMetric,
          },
          targetType: 'capability_version',
          targetId: versionRow.id,
          auditSummary: `Resolved pinned capability ${identityRow.slug} v${versionRow.version}`,
        };
      }

      if (!headRow.enabled || headRow.quarantined || headRow.active_version_id === null) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Capability is disabled, quarantined, or has no active version',
          { capabilityId: capId },
        );
      }

      const activeVersionRow = await loadCapabilityVersionByIdInTx(
        tx.client,
        tx.companyId,
        headRow.active_version_id,
        false,
      );
      if (activeVersionRow === null || !DISPATCHABLE_STATUS_SET.has(activeVersionRow.status)) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'Active capability version is not dispatchable',
          { capabilityId: capId },
        );
      }

      const latestProfileMetric = await loadLatestProfileMetricForVersionInTx(
        tx.client,
        tx.companyId,
        activeVersionRow.id,
      );

      return {
        result: {
          capability: mapCapabilityIdentityRow(identityRow),
          head: mapCapabilityHeadRow(headRow),
          pinnedVersion: mapCapabilityVersionRow(activeVersionRow),
          isActiveHead: true,
          quarantined: false,
          revoked: false,
          dispatchAllowed: true,
          latestProfileMetric,
        },
        targetType: 'capability',
        targetId: capId,
        auditSummary: `Resolved active capability ${identityRow.slug} v${activeVersionRow.version}`,
      };
    },
  });
}

/**
 * Lists tenant capabilities with identity, head state, version summaries, and latest profile metrics
 * (`QueryAuthorizedView`).
 */
export async function listCapabilities(
  bus: CommandBus,
  input: ListCapabilitiesInput,
): Promise<CommandExecutionResult<readonly CapabilityListEntryView[]>> {
  const kind =
    input.kind !== undefined
      ? assertValidEnum<CapabilityKind>(input.kind, CAPABILITY_KIND_SET, 'kind')
      : null;
  const enabledOnly = input.enabledOnly ?? false;
  const includeQuarantined = input.includeQuarantined ?? true;
  const slugPrefix = normalizeOptionalNonEmptyText(input.slugPrefix, 'slugPrefix');
  const limit = parseLimit(input.limit, 200, 1000);

  return await bus.execute<readonly CapabilityListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListCapabilities',
      kind,
      enabledOnly,
      includeQuarantined,
      slugPrefix,
      limit,
    },
    handler: async (tx) => {
      interface RawCapWithHeadRow extends RawCapabilityIdentityRow {
        readonly head_active_version_id: string | null;
        readonly head_active_version: string | number | null;
        readonly head_enabled: boolean;
        readonly head_quarantined: boolean;
        readonly head_cas_version: string | number;
        readonly head_updated_at: Date | string;
      }

      const capRes = await tx.client.query<RawCapWithHeadRow>(
        `SELECT
           ci.company_id, ci.id, ci.slug, ci.kind, ci.owner_org_id, ci.owner_principal_id,
           ci.description, ci.created_at,
           ch.active_version_id AS head_active_version_id,
           ch.active_version AS head_active_version,
           ch.enabled AS head_enabled,
           ch.quarantined AS head_quarantined,
           ch.head_cas_version AS head_cas_version,
           ch.updated_at AS head_updated_at
         FROM opc.capability_identity ci
         JOIN opc.capability_head ch
           ON ch.company_id = ci.company_id
          AND ch.capability_id = ci.id
         WHERE ci.company_id = $1
           AND ($2::text IS NULL OR ci.kind = $2)
           AND (
             $3::boolean = false
             OR (
               ch.enabled = true
               AND ch.quarantined = false
               AND EXISTS (
                 SELECT 1
                 FROM opc.capability_version av
                 WHERE av.company_id = ch.company_id
                   AND av.id = ch.active_version_id
                   AND av.status IN ('ACTIVE', 'CANARY')
               )
             )
           )
           AND ($4::boolean = true OR ch.quarantined = false)
           AND ($5::text IS NULL OR starts_with(ci.slug, $5))
         ORDER BY ci.created_at DESC, ci.id ASC
         LIMIT $6`,
        [tx.companyId, kind, enabledOnly, includeQuarantined, slugPrefix, limit],
      );

      if (capRes.rows.length === 0) {
        return {
          result: [],
          targetType: 'capability',
          targetId: tx.companyId,
          auditSummary: 'Listed 0 capabilities',
        };
      }

      const capIds = capRes.rows.map((r) => r.id);
      const verRes = await tx.client.query<RawCapabilityVersionRow>(
        `SELECT company_id, id, capability_id, version, kind, status, producer_principal_id,
                content_hash, artifact_ref, spec_json, scope_ceiling_json, dependencies_json,
                worst_case_cost_micro_usd, last_evaluation_id, last_quarantined_eval_id,
                quarantined_at, quarantined_at_seq, created_at, updated_at
         FROM opc.capability_version
         WHERE company_id = $1 AND capability_id = ANY($2::uuid[])
         ORDER BY capability_id ASC, version DESC`,
        [tx.companyId, capIds],
      );

      const versionIds = verRes.rows.map((v) => v.id);
      const metricByVersionId = new Map<string, CapabilityProfileMetricView>();
      if (versionIds.length > 0) {
        const metricRes = await tx.client.query<RawProfileMetricRow>(
          `SELECT DISTINCT ON (capability_version_id)
             company_id, id, capability_version_id, evaluation_id, sample_size,
             observed_passes, unknown_count, p95_latency_ms, avg_cost_micro_usd, created_at
           FROM opc.capability_profile_metric
           WHERE company_id = $1 AND capability_version_id = ANY($2::uuid[])
           ORDER BY capability_version_id ASC, created_at DESC, id DESC`,
          [tx.companyId, versionIds],
        );
        for (const mRow of metricRes.rows) {
          metricByVersionId.set(mRow.capability_version_id, mapProfileMetricRow(mRow));
        }
      }

      const versionsByCapId = new Map<string, RawCapabilityVersionRow[]>();
      for (const vRow of verRes.rows) {
        const list = versionsByCapId.get(vRow.capability_id);
        if (list !== undefined) {
          list.push(vRow);
        } else {
          versionsByCapId.set(vRow.capability_id, [vRow]);
        }
      }

      const entries: CapabilityListEntryView[] = capRes.rows.map((row) => {
        const capabilityView = mapCapabilityIdentityRow(row);
        const headView = mapCapabilityHeadRow({
          company_id: row.company_id,
          capability_id: row.id,
          active_version_id: row.head_active_version_id,
          active_version: row.head_active_version,
          enabled: row.head_enabled,
          quarantined: row.head_quarantined,
          head_cas_version: row.head_cas_version,
          updated_at: row.head_updated_at,
        });
        const rawVersions = versionsByCapId.get(row.id) ?? [];
        const versionViews = rawVersions.map(mapCapabilityVersionRow);
        const activeVersion =
          headView.activeVersionId !== null
            ? (versionViews.find((v) => v.versionId === headView.activeVersionId) ?? null)
            : null;
        const latestVersion = versionViews[0] ?? null;

        const summaries: CapabilityVersionSummaryView[] = versionViews.map((v) => ({
          versionId: v.versionId,
          version: v.version,
          status: v.status,
          producerPrincipalId: v.producerPrincipalId,
          contentHash: v.contentHash,
          worstCaseCostMicroUsd: v.worstCaseCostMicroUsd,
          lastEvaluationId: v.lastEvaluationId,
          createdAtIso: v.createdAtIso,
          latestProfileMetric: metricByVersionId.get(v.versionId) ?? null,
        }));

        const primaryMetric =
          (activeVersion !== null ? metricByVersionId.get(activeVersion.versionId) : undefined) ??
          (latestVersion !== null ? metricByVersionId.get(latestVersion.versionId) : undefined) ??
          null;

        return {
          capability: capabilityView,
          head: headView,
          activeVersion,
          latestVersion,
          versions: summaries,
          latestProfileMetric: primaryMetric,
        };
      });

      return {
        result: entries,
        targetType: 'capability',
        targetId: tx.companyId,
        auditSummary: `Listed ${entries.length} capabilities`,
      };
    },
  });
}
