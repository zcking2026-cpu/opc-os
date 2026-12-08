import { createHash, randomUUID } from 'node:crypto';
import {
  ASSET_CRITICALITY_LEVELS,
  ASSET_RETIREMENT_DECISIONS,
  PRODUCT_STATUSES,
  TECH_DEBT_STATUSES,
  assertProductStatusTransition,
  assertTechDebtTransition,
  evaluateAssetRetirementDecision,
  evaluateAssetRollbackSafety,
  type AssetCriticalityLevel,
  type AssetRetirementBlockers,
  type AssetRetirementDecision,
  type ProductStatus,
  type TechDebtStatus,
} from '@opc/domain';
import {
  CommandBus,
  appendAuditLog,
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
  assetRetirementId,
  canonicalizeJson,
  companyId,
  nonNegativeMicroUsd,
  principalId,
  techDebtId,
  type AssetRetirementId,
  type CompanyId,
  type MicroUsd,
  type PrincipalId,
  type TechDebtId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const MAX_REVERSE_LINEAGE_IMPACTED_NODES = 4096;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_UUID_PATTERN = /^([a-z][a-z0-9_]*):(.*)$/i;

const KNOWN_TYPED_UUID_SCHEMES: ReadonlySet<string> = new Set([
  'capability',
  'capability_version',
  'memory',
  'product',
  'agent',
  'principal',
  'manifest',
  'agent_manifest_version',
  'task',
  'org',
  'step',
  'run',
  'commitment',
  'order',
  'customer',
  'envelope',
  'project',
]);

const TECH_DEBT_STATUS_SET: ReadonlySet<string> = new Set(TECH_DEBT_STATUSES);
const ASSET_CRITICALITY_SET: ReadonlySet<string> = new Set(ASSET_CRITICALITY_LEVELS);
const ASSET_RETIREMENT_DECISION_SET: ReadonlySet<string> = new Set(ASSET_RETIREMENT_DECISIONS);
const ACTIVE_TECH_DEBT_STATUSES: ReadonlySet<TechDebtStatus> = new Set([
  'OPEN',
  'TRIAGED',
  'MITIGATING',
  'ACCEPTED_RISK',
]);

const CRITICALITY_RANK: Readonly<Record<AssetCriticalityLevel, number>> = Object.freeze({
  LOW: 0,
  STANDARD: 1,
  CRITICAL_GUARD: 2,
});

// ============================================================================
// Public Interfaces & Command Inputs
// ============================================================================

export interface TechDebtItemRecord {
  readonly techDebtId: TechDebtId;
  readonly companyId: CompanyId;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly ownerPrincipalId: PrincipalId;
  readonly purpose: string;
  readonly maintenanceCommitment: string;
  readonly exitCriteria: string;
  readonly upkeepCostMicroUsd: MicroUsd;
  readonly status: TechDebtStatus;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface RegisterTechDebtItemInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly techDebtId?: TechDebtId | undefined;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly ownerPrincipalId: PrincipalId;
  readonly purpose: string;
  readonly maintenanceCommitment: string;
  readonly exitCriteria: string;
  readonly upkeepCostMicroUsd: MicroUsd;
}

export interface TransitionTechDebtItemInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly techDebtId: TechDebtId;
  readonly expectedVersion: number;
  readonly nextStatus: TechDebtStatus;
  readonly upkeepCostMicroUsd?: MicroUsd | undefined;
  readonly reason?: string | undefined;
}

export interface ListTechDebtItemsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: TechDebtStatus | undefined;
  readonly criticality?: AssetCriticalityLevel | undefined;
  readonly assetRef?: string | undefined;
  readonly limit?: number | undefined;
}

export interface AssetInventoryHealthCapabilities {
  readonly totalIdentities: number;
  readonly activeHeadCount: number;
  readonly quarantinedHeadCount: number;
  readonly activeVersionCount: number;
  readonly canaryVersionCount: number;
  readonly deprecatedVersionCount: number;
  readonly quarantinedVersionCount: number;
  readonly retiredVersionCount: number;
}

export interface AssetInventoryHealthProducts {
  readonly totalCount: number;
  readonly activeCount: number;
  readonly retiredCount: number;
  readonly byState: Readonly<Record<ProductStatus, number>>;
}

export interface AssetInventoryHealthMemories {
  readonly totalIdentities: number;
  readonly activeCount: number;
  readonly promotedCount: number;
  readonly revokedCount: number;
  readonly staleCount: number;
  readonly archivedCount: number;
}

export interface AssetInventoryHealthAgents {
  readonly totalCount: number;
  readonly activeCount: number;
  readonly suspendedCount: number;
  readonly quarantinedCount: number;
  readonly retiredCount: number;
}

export interface AssetInventoryHealthTechDebt {
  readonly totalCount: number;
  readonly openCount: number;
  readonly triagedCount: number;
  readonly mitigatingCount: number;
  readonly resolvedCount: number;
  readonly acceptedRiskCount: number;
  readonly wontFixCount: number;
  readonly activeCount: number;
  readonly criticalGuardActiveCount: number;
  readonly totalActiveUpkeepCostMicroUsd: MicroUsd;
}

export interface AssetInventoryHealthObligations {
  readonly openCommitmentsCount: number;
  readonly openSupportCasesCount: number;
  readonly totalOpenObligations: number;
}

export interface AssetInventoryHealthRetirements {
  readonly totalCount: number;
  readonly byDecision: Readonly<Record<AssetRetirementDecision, number>>;
}

export interface AssetInventoryHealthReport {
  readonly companyId: CompanyId;
  readonly generatedAtIso: string;
  readonly capabilities: AssetInventoryHealthCapabilities;
  readonly products: AssetInventoryHealthProducts;
  readonly memories: AssetInventoryHealthMemories;
  readonly agents: AssetInventoryHealthAgents;
  readonly techDebt: AssetInventoryHealthTechDebt;
  readonly obligations: AssetInventoryHealthObligations;
  readonly retirements: AssetInventoryHealthRetirements;
}

export interface BuildAssetInventoryHealthInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
}

export type { AssetRetirementBlockers };

export interface EvaluateAssetRetirementReadinessInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly explicitCriticalOverrideApproval?: boolean | undefined;
  readonly criticalOverrideReason?: string | null | undefined;
  readonly unknownDependenciesCount?: number | undefined;
}

export interface AssetRetirementReadinessReport {
  readonly assetRef: string;
  readonly assetKind: string;
  readonly requestedCriticality: AssetCriticalityLevel;
  readonly effectiveCriticality: AssetCriticalityLevel;
  readonly lineageClosureComplete: boolean;
  readonly impactedRefs: readonly string[];
  readonly impactedCount: number;
  readonly impactClosureHash: string;
  readonly blockers: AssetRetirementBlockers;
  readonly decision: 'RETIRE_READY' | 'BLOCKED';
  readonly blockingReasons: readonly string[];
  readonly totalBlockers: number;
}

export interface ExecuteControlledAssetRetirementInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly retirementId?: AssetRetirementId | undefined;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly replacementRef?: string | null | undefined;
  readonly reason: string;
  readonly explicitCriticalOverrideApproval?: boolean | undefined;
  readonly criticalOverrideReason?: string | null | undefined;
  readonly unknownDependenciesCount?: number | undefined;
}

export interface AssetRetirementRecord {
  readonly retirementId: AssetRetirementId;
  readonly companyId: CompanyId;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly lineageComplete: boolean;
  readonly impactedCount: number;
  readonly impactClosureHash: string;
  readonly blockers: AssetRetirementBlockers;
  readonly replacementRef: string | null;
  readonly decision: AssetRetirementDecision;
  readonly approverPrincipalId: PrincipalId;
  readonly reason: string;
  readonly recordedAtIso: string;
}

export type RetiredLiveTargetKind = 'capability' | 'capability_version' | 'product' | 'memory' | null;

export interface ControlledAssetRetirementResult extends AssetRetirementRecord {
  readonly requestedCriticality: AssetCriticalityLevel;
  readonly effectiveCriticality: AssetCriticalityLevel;
  readonly impactedRefs: readonly string[];
  readonly blockingReasons: readonly string[];
  readonly totalBlockers: number;
  readonly retiredTargetKind: RetiredLiveTargetKind;
}

export interface RestorePriorAssetVersionInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly retirementId?: AssetRetirementId | undefined;
  readonly assetRef: string;
  readonly assetKind: string;
  readonly priorRef: string;
  readonly approvedReplacementReleaseRef: string | null;
  readonly reason: string;
  readonly criticality?: AssetCriticalityLevel | undefined;
}

export interface RestorePriorAssetVersionResult extends AssetRetirementRecord {
  readonly priorRef: string;
  readonly approvedReplacementReleaseRef: string;
}

export interface ListAssetRetirementsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly assetRef?: string | undefined;
  readonly decision?: AssetRetirementDecision | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw Database Rows
// ============================================================================

interface RawTechDebtRow {
  readonly company_id: string;
  readonly id: string;
  readonly asset_ref: string;
  readonly asset_kind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly owner_principal_id: string;
  readonly purpose: string;
  readonly maintenance_commitment: string;
  readonly exit_criteria: string;
  readonly upkeep_cost_micro_usd: string | number | bigint;
  readonly status: TechDebtStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawAssetRetirementRow {
  readonly company_id: string;
  readonly id: string;
  readonly asset_ref: string;
  readonly asset_kind: string;
  readonly criticality: AssetCriticalityLevel;
  readonly lineage_complete: boolean;
  readonly impacted_count: number;
  readonly impact_closure_hash: string;
  readonly blockers_json: unknown;
  readonly replacement_ref: string | null;
  readonly decision: AssetRetirementDecision;
  readonly approver_principal_id: string;
  readonly reason: string;
  readonly recorded_at: Date | string;
}

const TECH_DEBT_COLUMNS = `
  company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
  purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd,
  status, version, created_at, updated_at
`;

const ASSET_RETIREMENT_COLUMNS = `
  company_id, id, asset_ref, asset_kind, criticality, lineage_complete,
  impacted_count, impact_closure_hash, blockers_json, replacement_ref,
  decision, approver_principal_id, reason, recorded_at
`;

// ============================================================================
// Validation, Normalization & Serialization Helpers
// ============================================================================

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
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

function assertBigIntMicroUsd(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an exact BigInt micro-USD integer`, {
      field,
    });
  }
  return nonNegativeMicroUsd(value);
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

function reviveBigIntField(raw: unknown, field: string): bigint {
  if (typeof raw === 'bigint') {
    return raw;
  }
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) {
    return BigInt(raw);
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
    return BigInt(raw);
  }
  throw new OpcError('VALIDATION_ERROR', `Corrupted BigInt receipt field: ${field}`, { field });
}

function reviveTechDebtItemRecord(record: TechDebtItemRecord): TechDebtItemRecord {
  return {
    ...record,
    upkeepCostMicroUsd: nonNegativeMicroUsd(
      reviveBigIntField(record.upkeepCostMicroUsd, 'upkeepCostMicroUsd'),
    ),
  };
}

function reviveInventoryHealthReport(
  report: AssetInventoryHealthReport,
): AssetInventoryHealthReport {
  return {
    ...report,
    techDebt: {
      ...report.techDebt,
      totalActiveUpkeepCostMicroUsd: nonNegativeMicroUsd(
        reviveBigIntField(
          report.techDebt.totalActiveUpkeepCostMicroUsd,
          'techDebt.totalActiveUpkeepCostMicroUsd',
        ),
      ),
    },
  };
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

interface ParsedAssetRef {
  readonly rawRef: string;
  readonly normalizedRef: string;
  readonly scheme: string | null;
  readonly uuid: string | null;
  readonly sourceValue: string | null;
}

function parseAssetRef(rawValue: string, field = 'assetRef'): ParsedAssetRef {
  const clean = assertNonEmptyText(rawValue, field);
  if (UUID_PATTERN.test(clean)) {
    const lowerUuid = clean.toLowerCase();
    return {
      rawRef: clean,
      normalizedRef: lowerUuid,
      scheme: null,
      uuid: lowerUuid,
      sourceValue: null,
    };
  }
  const match = PREFIXED_UUID_PATTERN.exec(clean);
  if (match !== null) {
    const scheme = match[1]!.toLowerCase();
    const rest = (match[2] ?? '').trim();
    if (KNOWN_TYPED_UUID_SCHEMES.has(scheme) && UUID_PATTERN.test(rest)) {
      const lowerUuid = rest.toLowerCase();
      return {
        rawRef: clean,
        normalizedRef: `${scheme}:${lowerUuid}`,
        scheme,
        uuid: lowerUuid,
        sourceValue: null,
      };
    }
    if (scheme === 'source' && rest.length > 0) {
      return {
        rawRef: clean,
        normalizedRef: `source:${rest}`,
        scheme,
        uuid: null,
        sourceValue: rest,
      };
    }
  }
  return {
    rawRef: clean,
    normalizedRef: clean,
    scheme: null,
    uuid: null,
    sourceValue: null,
  };
}

function normalizeEdgeRefString(rawRef: string): string {
  const trimmed = rawRef.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  return parseAssetRef(trimmed, 'lineageRef').normalizedRef;
}

function collectUuidsFromRefs(refs: Iterable<string>): string[] {
  const uuids = new Set<string>();
  for (const raw of refs) {
    const parsed = parseAssetRef(raw, 'ref');
    if (parsed.uuid !== null) {
      uuids.add(parsed.uuid);
    } else if (UUID_PATTERN.test(raw.trim())) {
      uuids.add(raw.trim().toLowerCase());
    }
  }
  return [...uuids].sort(compareCodeUnits);
}

function maxCriticality(
  a: AssetCriticalityLevel,
  b: AssetCriticalityLevel,
): AssetCriticalityLevel {
  return CRITICALITY_RANK[a] >= CRITICALITY_RANK[b] ? a : b;
}

function normalizeOptionalOverrideReason(
  rawReason: string | null | undefined,
): string | null {
  if (rawReason === undefined || rawReason === null) {
    return null;
  }
  if (typeof rawReason !== 'string') {
    throw new OpcError('VALIDATION_ERROR', 'criticalOverrideReason must be a string or null');
  }
  const trimmed = rawReason.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function mapTechDebtRow(row: RawTechDebtRow): TechDebtItemRecord {
  return {
    techDebtId: techDebtId(row.id),
    companyId: companyId(row.company_id),
    assetRef: row.asset_ref,
    assetKind: row.asset_kind,
    criticality: row.criticality,
    ownerPrincipalId: principalId(row.owner_principal_id),
    purpose: row.purpose,
    maintenanceCommitment: row.maintenance_commitment,
    exitCriteria: row.exit_criteria,
    upkeepCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.upkeep_cost_micro_usd, 'tech_debt_item.upkeep_cost_micro_usd'),
    ),
    status: row.status,
    version: parseSafeIntColumn(row.version, 'tech_debt_item.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'tech_debt_item.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'tech_debt_item.updated_at').iso,
  };
}

function parseBlockersJson(raw: unknown): AssetRetirementBlockers {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new OpcError('VALIDATION_ERROR', 'Corrupted asset_retirement_record.blockers_json');
  }
  const obj = raw as Record<string, unknown>;
  const readCount = (key: keyof AssetRetirementBlockers): number => {
    const val = obj[key];
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Corrupted blockers_json.${key}: expected non-negative integer`,
      );
    }
    return val;
  };
  return {
    activeConsumers: readCount('activeConsumers'),
    unresolvedEffects: readCount('unresolvedEffects'),
    openObligations: readCount('openObligations'),
    unreleasedResources: readCount('unreleasedResources'),
    unsettledCosts: readCount('unsettledCosts'),
    untransferredResponsibilities: readCount('untransferredResponsibilities'),
    unknownDependencies: readCount('unknownDependencies'),
  };
}

function mapAssetRetirementRow(row: RawAssetRetirementRow): AssetRetirementRecord {
  return {
    retirementId: assetRetirementId(row.id),
    companyId: companyId(row.company_id),
    assetRef: row.asset_ref,
    assetKind: row.asset_kind,
    criticality: row.criticality,
    lineageComplete: row.lineage_complete,
    impactedCount: row.impacted_count,
    impactClosureHash: row.impact_closure_hash,
    blockers: parseBlockersJson(row.blockers_json),
    replacementRef: row.replacement_ref,
    decision: row.decision,
    approverPrincipalId: principalId(row.approver_principal_id),
    reason: row.reason,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'asset_retirement_record.recorded_at')
      .iso,
  };
}

// ============================================================================
// Cross-Tenant Resource Context Resolution
// ============================================================================

type AssetTenantTable =
  | 'opc.principal'
  | 'opc.tech_debt_item'
  | 'opc.asset_retirement_record'
  | 'opc.capability_identity'
  | 'opc.capability_version'
  | 'opc.product'
  | 'opc.memory_identity'
  | 'opc.task';

async function collectAssetNestedCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  params: {
    readonly tableIds?: readonly { readonly table: AssetTenantTable; readonly id: string | null | undefined }[];
    readonly refStrings?: readonly (string | null | undefined)[];
  },
): Promise<PartialAuthContextOverrides> {
  const nestedCompanyIds: CompanyId[] = [];
  const candidateUuids = new Set<string>();

  if (params.tableIds !== undefined) {
    for (const ref of params.tableIds) {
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
  }

  if (params.refStrings !== undefined) {
    for (const raw of params.refStrings) {
      if (raw === undefined || raw === null || raw.trim().length === 0) {
        continue;
      }
      const parsed = parseAssetRef(raw, 'ref');
      if (parsed.uuid !== null) {
        candidateUuids.add(parsed.uuid);
      }
    }
  }

  if (candidateUuids.size > 0) {
    const uuidList = [...candidateUuids];
    const crossRes = await client.query<{ readonly company_id: string }>(
      `SELECT company_id FROM opc.capability_identity WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT company_id FROM opc.capability_version WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT company_id FROM opc.product WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT company_id FROM opc.memory_identity WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT company_id FROM opc.principal WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT company_id FROM opc.agent_manifest_version WHERE id = ANY($1::uuid[])
       UNION ALL
       SELECT company_id FROM opc.task WHERE id = ANY($1::uuid[])`,
      [uuidList],
    );
    for (const row of crossRes.rows) {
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

// ============================================================================
// Self Alias Expansion, 4096-Bounded Reverse Lineage & 7-Blocker Helpers
// ============================================================================

interface ResolvedAssetAnchors {
  readonly parsedRef: ParsedAssetRef;
  readonly normalizedKind: string;
  readonly selfRefs: readonly string[];
  readonly selfUuids: readonly string[];
  readonly selfCapabilityIds: readonly string[];
  readonly excludedCapabilityIdsForBlockers: readonly string[];
  readonly targetCapabilityVersionIds: readonly string[];
  readonly selfProductIds: readonly string[];
  readonly selfMemoryIds: readonly string[];
  readonly selfTaskIds: readonly string[];
}

async function resolveAssetAnchorsInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  rawAssetRef: string,
  assetKind: string,
): Promise<ResolvedAssetAnchors> {
  const parsedRef = parseAssetRef(rawAssetRef, 'assetRef');
  const normalizedKind = assertNonEmptyText(assetKind, 'assetKind').toLowerCase();

  const selfRefSet = new Set<string>([parsedRef.rawRef, parsedRef.normalizedRef]);
  const capSlugCandidates = new Set<string>([parsedRef.rawRef, parsedRef.normalizedRef]);
  if (/^capability:/i.test(parsedRef.rawRef)) {
    const stripped = parsedRef.rawRef.replace(/^capability:/i, '').trim();
    if (stripped.length > 0) {
      capSlugCandidates.add(stripped);
      selfRefSet.add(stripped);
      selfRefSet.add(`capability:${stripped}`);
    }
  }

  if (parsedRef.uuid !== null) {
    selfRefSet.add(parsedRef.uuid);
    if (parsedRef.scheme !== null) {
      selfRefSet.add(`${parsedRef.scheme}:${parsedRef.uuid}`);
    }
    if (
      normalizedKind === 'capability' ||
      normalizedKind === 'product' ||
      normalizedKind === 'memory' ||
      normalizedKind === 'agent' ||
      normalizedKind === 'principal' ||
      normalizedKind === 'manifest' ||
      normalizedKind === 'agent_manifest_version' ||
      normalizedKind === 'task' ||
      normalizedKind === 'capability_version'
    ) {
      selfRefSet.add(`${normalizedKind}:${parsedRef.uuid}`);
    }
    if (
      normalizedKind === 'agent' ||
      parsedRef.scheme === 'agent' ||
      normalizedKind === 'principal' ||
      parsedRef.scheme === 'principal'
    ) {
      selfRefSet.add(`agent:${parsedRef.uuid}`);
      selfRefSet.add(`principal:${parsedRef.uuid}`);
    }
    if (
      normalizedKind === 'manifest' ||
      parsedRef.scheme === 'manifest' ||
      normalizedKind === 'agent_manifest_version' ||
      parsedRef.scheme === 'agent_manifest_version'
    ) {
      selfRefSet.add(`manifest:${parsedRef.uuid}`);
      selfRefSet.add(`agent_manifest_version:${parsedRef.uuid}`);
    }
  } else if (parsedRef.scheme === null) {
    selfRefSet.add(`${normalizedKind}:${parsedRef.normalizedRef}`);
  }

  const selfCapIds = new Set<string>();
  const excludedCapIdsForBlockers = new Set<string>();
  const targetCapVerIds = new Set<string>();
  const selfProductIds = new Set<string>();
  const selfMemoryIds = new Set<string>();
  const selfTaskIds = new Set<string>();
  const selfPrincipalIds = new Set<string>();

  // Resolve capability identity by UUID or slug when applicable
  const capRes = await client.query<{ readonly id: string; readonly slug: string }>(
    `SELECT id, slug
     FROM opc.capability_identity
     WHERE company_id = $1
       AND (
         ($2::uuid IS NOT NULL AND id = $2::uuid)
         OR slug = ANY($3::text[])
       )`,
    [
      targetCompanyId,
      parsedRef.scheme === null || parsedRef.scheme === 'capability' ? parsedRef.uuid : null,
      [...capSlugCandidates],
    ],
  );
  for (const cap of capRes.rows) {
    const capUuid = cap.id.toLowerCase();
    selfCapIds.add(capUuid);
    excludedCapIdsForBlockers.add(capUuid);
    selfRefSet.add(capUuid);
    selfRefSet.add(`capability:${capUuid}`);
    selfRefSet.add(cap.slug);
    selfRefSet.add(`capability:${cap.slug}`);

    const verRes = await client.query<{ readonly id: string }>(
      `SELECT id FROM opc.capability_version WHERE company_id = $1 AND capability_id = $2`,
      [targetCompanyId, capUuid],
    );
    for (const ver of verRes.rows) {
      const verUuid = ver.id.toLowerCase();
      selfRefSet.add(`capability_version:${verUuid}`);
      if (parsedRef.scheme === 'capability' || normalizedKind === 'capability') {
        selfRefSet.add(verUuid);
      }
    }
  }

  // When retiring a specific capability_version:<verId> (or bare verId), if it is the live active
  // head version, include parent capability:<capId> and slug in lineage/blocker checks and exclude
  // capId from downstream self-matching without marking the entire capability for retirement.
  if (
    parsedRef.uuid !== null &&
    (parsedRef.scheme === 'capability_version' ||
      (parsedRef.scheme === null && (normalizedKind === 'capability_version' || capRes.rows.length === 0)))
  ) {
    const verInfoRes = await client.query<{
      readonly version_id: string;
      readonly capability_id: string;
      readonly slug: string;
      readonly active_version_id: string | null;
      readonly enabled: boolean;
    }>(
      `SELECT
         cv.id AS version_id,
         cv.capability_id,
         ci.slug,
         ch.active_version_id,
         COALESCE(ch.enabled, false) AS enabled
       FROM opc.capability_version cv
       JOIN opc.capability_identity ci
         ON ci.company_id = cv.company_id
        AND ci.id = cv.capability_id
       LEFT JOIN opc.capability_head ch
         ON ch.company_id = cv.company_id
        AND ch.capability_id = cv.capability_id
       WHERE cv.company_id = $1
         AND cv.id = $2::uuid`,
      [targetCompanyId, parsedRef.uuid],
    );
    const verInfo = verInfoRes.rows[0];
    if (verInfo !== undefined) {
      const verUuid = verInfo.version_id.toLowerCase();
      const parentCapId = verInfo.capability_id.toLowerCase();
      targetCapVerIds.add(verUuid);
      selfRefSet.add(verUuid);
      selfRefSet.add(`capability_version:${verUuid}`);

      if (verInfo.enabled && verInfo.active_version_id?.toLowerCase() === verUuid) {
        excludedCapIdsForBlockers.add(parentCapId);
        selfRefSet.add(parentCapId);
        selfRefSet.add(`capability:${parentCapId}`);
        selfRefSet.add(verInfo.slug);
        selfRefSet.add(`capability:${verInfo.slug}`);
      }
    }
  }

  if (parsedRef.uuid !== null) {
    if (parsedRef.scheme === 'product' || (parsedRef.scheme === null && normalizedKind === 'product')) {
      const prodRes = await client.query<{ readonly id: string }>(
        'SELECT id FROM opc.product WHERE company_id = $1 AND id = $2',
        [targetCompanyId, parsedRef.uuid],
      );
      if (prodRes.rows.length > 0) {
        selfProductIds.add(parsedRef.uuid);
      }
    }

    if (parsedRef.scheme === 'memory' || (parsedRef.scheme === null && normalizedKind === 'memory')) {
      const memRes = await client.query<{ readonly id: string }>(
        'SELECT id FROM opc.memory_identity WHERE company_id = $1 AND id = $2',
        [targetCompanyId, parsedRef.uuid],
      );
      if (memRes.rows.length > 0) {
        selfMemoryIds.add(parsedRef.uuid);
      }
    }

    if (parsedRef.scheme === 'task' || (parsedRef.scheme === null && normalizedKind === 'task')) {
      const taskRes = await client.query<{ readonly id: string }>(
        'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
        [targetCompanyId, parsedRef.uuid],
      );
      if (taskRes.rows.length > 0) {
        selfTaskIds.add(parsedRef.uuid);
      }
    }

    if (
      parsedRef.scheme === 'agent' ||
      parsedRef.scheme === 'principal' ||
      (parsedRef.scheme === null && (normalizedKind === 'agent' || normalizedKind === 'principal'))
    ) {
      const pRes = await client.query<{ readonly id: string }>(
        'SELECT id FROM opc.principal WHERE company_id = $1 AND id = $2',
        [targetCompanyId, parsedRef.uuid],
      );
      if (pRes.rows.length > 0) {
        selfPrincipalIds.add(parsedRef.uuid);
      }
    }
  }

  const selfUuidSet = new Set<string>(collectUuidsFromRefs(selfRefSet));
  for (const id of selfCapIds) selfUuidSet.add(id);
  for (const id of excludedCapIdsForBlockers) selfUuidSet.add(id);
  for (const id of targetCapVerIds) selfUuidSet.add(id);
  for (const id of selfProductIds) selfUuidSet.add(id);
  for (const id of selfMemoryIds) selfUuidSet.add(id);
  for (const id of selfTaskIds) selfUuidSet.add(id);
  for (const id of selfPrincipalIds) selfUuidSet.add(id);

  return {
    parsedRef,
    normalizedKind,
    selfRefs: [...selfRefSet].sort(compareCodeUnits),
    selfUuids: [...selfUuidSet].sort(compareCodeUnits),
    selfCapabilityIds: [...selfCapIds].sort(compareCodeUnits),
    excludedCapabilityIdsForBlockers: [...excludedCapIdsForBlockers].sort(compareCodeUnits),
    targetCapabilityVersionIds: [...targetCapVerIds].sort(compareCodeUnits),
    selfProductIds: [...selfProductIds].sort(compareCodeUnits),
    selfMemoryIds: [...selfMemoryIds].sort(compareCodeUnits),
    selfTaskIds: [...selfTaskIds].sort(compareCodeUnits),
  };
}

interface ReverseLineageClosure {
  readonly lineageClosureComplete: boolean;
  readonly impactedRefs: readonly string[];
  readonly impactedCount: number;
  readonly impactClosureHash: string;
}

async function computeReverseLineageClosureInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  anchors: ResolvedAssetAnchors,
): Promise<ReverseLineageClosure> {
  const rootSearchSet = new Set<string>();
  const lowerRootSearchSet = new Set<string>();
  for (const ref of anchors.selfRefs) {
    rootSearchSet.add(ref);
    rootSearchSet.add(ref.toLowerCase());
    lowerRootSearchSet.add(ref.toLowerCase());
  }

  const rootSearchList = [...rootSearchSet];
  const lowerRootList = [...lowerRootSearchSet];

  const revRes = await client.query<{ readonly ref: string }>(
    `WITH RECURSIVE rev(ref) AS (
       SELECT e.source_ref
       FROM opc.asset_lineage_edge e
       WHERE e.company_id = $1
         AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
         AND e.target_ref = ANY($2::text[])
       UNION
       SELECT e.source_ref
       FROM rev r
       JOIN opc.asset_lineage_edge e
         ON e.company_id = $1
        AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
        AND lower(e.target_ref) = lower(r.ref)
     )
     SELECT DISTINCT ref
     FROM rev
     WHERE NOT (lower(ref) = ANY($3::text[]))
     ORDER BY ref ASC
     LIMIT 4097`,
    [targetCompanyId, rootSearchList, lowerRootList],
  );

  const distinctNormalized = new Set<string>();
  let overflowed = revRes.rows.length > MAX_REVERSE_LINEAGE_IMPACTED_NODES;

  for (const row of revRes.rows) {
    const normalized = normalizeEdgeRefString(row.ref);
    if (lowerRootSearchSet.has(normalized.toLowerCase())) {
      continue;
    }
    distinctNormalized.add(normalized);
  }

  const sortedAll = [...distinctNormalized].sort(compareCodeUnits);
  if (sortedAll.length > MAX_REVERSE_LINEAGE_IMPACTED_NODES) {
    overflowed = true;
  }

  const lineageClosureComplete = !overflowed;
  const impactedRefs = overflowed
    ? sortedAll.slice(0, MAX_REVERSE_LINEAGE_IMPACTED_NODES)
    : sortedAll;

  const impactClosureHash = sha256Canonical({
    assetRef: anchors.parsedRef.normalizedRef,
    lineageClosureComplete,
    impactedRefs,
  });

  return {
    lineageClosureComplete,
    impactedRefs,
    impactedCount: impactedRefs.length,
    impactClosureHash,
  };
}

async function computeEffectiveCriticalityInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  requestedCriticality: AssetCriticalityLevel,
  selfRefs: readonly string[],
): Promise<AssetCriticalityLevel> {
  const res = await client.query<{ readonly criticality: AssetCriticalityLevel }>(
    `SELECT criticality
     FROM opc.tech_debt_item
     WHERE company_id = $1
       AND asset_ref = ANY($2::text[])
       AND status IN ('OPEN', 'TRIAGED', 'MITIGATING', 'ACCEPTED_RISK')`,
    [targetCompanyId, selfRefs],
  );
  let effective = requestedCriticality;
  for (const row of res.rows) {
    effective = maxCriticality(effective, row.criticality);
  }
  return effective;
}

async function computeAssetBlockersInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  anchors: ResolvedAssetAnchors,
  impactedRefs: readonly string[],
  unknownDependenciesCount: number,
): Promise<AssetRetirementBlockers> {
  const selfLowerSet = new Set(anchors.selfRefs.map((r) => r.toLowerCase()));
  const downstreamRefsSet = new Set<string>();
  for (const ref of impactedRefs) {
    if (!selfLowerSet.has(ref.toLowerCase())) {
      downstreamRefsSet.add(ref);
    }
  }
  const downstreamRefs = [...downstreamRefsSet];
  const downstreamUuids = collectUuidsFromRefs(downstreamRefs);

  const allRefsSet = new Set<string>([...anchors.selfRefs, ...downstreamRefs]);
  const allUuidsSet = new Set<string>([...anchors.selfUuids, ...downstreamUuids]);
  const allRefs = [...allRefsSet];
  const allUuids = [...allUuidsSet];
  const allRefsAndBareUuids = [...new Set<string>([...allRefs, ...allUuids])];

  // 1. activeConsumers
  const subRes =
    allUuids.length > 0
      ? await client.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.consumer_subscription cs
           WHERE cs.company_id = $1
             AND cs.state = 'ACTIVE'
             AND (
               cs.producer_task_id = ANY($2::uuid[])
               OR cs.consumer_principal_id = ANY($2::uuid[])
               OR EXISTS (
                 SELECT 1
                 FROM opc.task pt
                 WHERE pt.company_id = cs.company_id
                   AND pt.id = cs.producer_task_id
                   AND pt.owner_principal_id = ANY($2::uuid[])
               )
             )`,
          [targetCompanyId, allUuids],
        )
      : { rows: [{ cnt: '0' }] };

  const directCallRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.direct_call_policy
     WHERE company_id = $1
       AND active = true
       AND (
         capability_ref = ANY($2::text[])
         OR target_org_id = ANY($3::uuid[])
       )`,
    [targetCompanyId, allRefs, allUuids],
  );

  const downstreamCapsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT ci.id)::text AS cnt
     FROM opc.capability_identity ci
     LEFT JOIN opc.capability_head ch
       ON ch.company_id = ci.company_id
      AND ch.capability_id = ci.id
     WHERE ci.company_id = $1
       AND NOT (ci.id = ANY($2::uuid[]))
       AND (
         COALESCE(ch.enabled, false) = true
         OR EXISTS (
           SELECT 1
           FROM opc.capability_version cv
           WHERE cv.company_id = ci.company_id
             AND cv.capability_id = ci.id
             AND cv.status IN ('CANARY', 'ACTIVE')
         )
       )
       AND (
         ci.id = ANY($3::uuid[])
         OR ('capability:' || ci.id::text) = ANY($4::text[])
         OR ci.slug = ANY($4::text[])
         OR ('capability:' || ci.slug) = ANY($4::text[])
         OR EXISTS (
           SELECT 1
           FROM opc.capability_version cv_dep
           WHERE cv_dep.company_id = ci.company_id
             AND cv_dep.capability_id = ci.id
             AND cv_dep.status IN ('CANARY', 'ACTIVE', 'DEPRECATED')
             AND cv_dep.dependencies_json ?| $5::text[]
         )
       )`,
    [
      targetCompanyId,
      anchors.excludedCapabilityIdsForBlockers,
      downstreamUuids,
      downstreamRefs,
      allRefsAndBareUuids,
    ],
  );

  const downstreamProdsRes =
    downstreamRefs.length > 0 || downstreamUuids.length > 0
      ? await client.query<{ readonly cnt: string }>(
          `SELECT COUNT(DISTINCT p.id)::text AS cnt
           FROM opc.product p
           WHERE p.company_id = $1
             AND p.state <> 'RETIRED'
             AND NOT (p.id = ANY($2::uuid[]))
             AND (
               p.id = ANY($3::uuid[])
               OR ('product:' || p.id::text) = ANY($4::text[])
               OR p.maintenance_ref = ANY($4::text[])
             )`,
          [targetCompanyId, anchors.selfProductIds, downstreamUuids, downstreamRefs],
        )
      : { rows: [{ cnt: '0' }] };

  const downstreamMemsRes =
    downstreamUuids.length > 0
      ? await client.query<{ readonly cnt: string }>(
          `SELECT COUNT(DISTINCT mh.memory_id)::text AS cnt
           FROM opc.memory_head mh
           WHERE mh.company_id = $1
             AND mh.revocation_epoch = 0
             AND mh.stale = false
             AND mh.latest_status IN ('CANDIDATE', 'VERIFIED', 'PROMOTED')
             AND NOT (mh.memory_id = ANY($2::uuid[]))
             AND mh.memory_id = ANY($3::uuid[])`,
          [targetCompanyId, anchors.selfMemoryIds, downstreamUuids],
        )
      : { rows: [{ cnt: '0' }] };

  const activeTasksRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT t.id)::text AS cnt
     FROM opc.task t
     WHERE t.company_id = $1
       AND t.status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
       AND NOT (t.id = ANY($2::uuid[]))
       AND (
         t.id = ANY($3::uuid[])
         OR t.owner_principal_id = ANY($5::uuid[])
         OR EXISTS (
           SELECT 1
           FROM opc.step s
           WHERE s.company_id = t.company_id
             AND s.task_id = t.id
             AND s.status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST')
             AND (
               s.capability_ref = ANY($4::text[])
               OR s.assigned_principal_id = ANY($5::uuid[])
             )
         )
       )`,
    [targetCompanyId, anchors.selfTaskIds, downstreamUuids, allRefs, allUuids],
  );

  const activeManifestsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.agent_manifest_version amv
     WHERE amv.company_id = $1
       AND (
         amv.state IN ('TRIAL', 'ACTIVE')
         OR (
           amv.state = 'DEPRECATED'
           AND EXISTS (
             SELECT 1
             FROM opc.agent_instance_binding aib
             WHERE aib.company_id = amv.company_id
               AND aib.manifest_version_id = amv.id
               AND aib.revoked_at IS NULL
           )
         )
       )
       AND EXISTS (
         SELECT 1
         FROM jsonb_array_elements(
           CASE
             WHEN jsonb_typeof(amv.pinned_dependencies_json) = 'array'
               THEN amv.pinned_dependencies_json
             ELSE '[]'::jsonb
           END
         ) AS dep
         WHERE (
           jsonb_typeof(dep) = 'string'
           AND (dep #>> '{}') = ANY($2::text[])
         )
         OR (
           jsonb_typeof(dep) = 'object'
           AND (
             (dep->>'id') = ANY($2::text[])
             OR (
               jsonb_typeof(dep->'dependsOn') = 'array'
               AND (dep->'dependsOn') ?| $2::text[]
             )
           )
         )
       )`,
    [targetCompanyId, allRefsAndBareUuids],
  );

  const activeConsumers =
    parseSafeIntColumn(subRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.sub') +
    parseSafeIntColumn(directCallRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.direct') +
    parseSafeIntColumn(downstreamCapsRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.caps') +
    parseSafeIntColumn(downstreamProdsRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.prods') +
    parseSafeIntColumn(downstreamMemsRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.mems') +
    parseSafeIntColumn(activeTasksRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.tasks') +
    parseSafeIntColumn(activeManifestsRes.rows[0]?.cnt ?? '0', 'blockers.activeConsumers.manifests');

  // 2. unresolvedEffects
  const effectsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT ai.id)::text AS cnt
     FROM opc.action_intent ai
     WHERE ai.company_id = $1
       AND (
         ai.status IN (
           'PROPOSED', 'PREPARED', 'AUTHORIZED', 'DISPATCH_INTENT',
           'DISPATCHED', 'UNKNOWN', 'RETRY_READY', 'MANUAL_REVIEW'
         )
         OR EXISTS (
           SELECT 1
           FROM opc.dispatch_attempt da
           WHERE da.company_id = ai.company_id
             AND da.action_intent_id = ai.id
             AND da.status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')
         )
       )
       AND (
         ai.capability_ref = ANY($2::text[])
         OR ai.task_id = ANY($3::uuid[])
         OR ai.step_id = ANY($3::uuid[])
         OR ai.run_id = ANY($3::uuid[])
         OR ai.requester_principal_id = ANY($3::uuid[])
         OR EXISTS (
           SELECT 1
           FROM opc.dispatch_attempt da2
           WHERE da2.company_id = ai.company_id
             AND da2.action_intent_id = ai.id
             AND da2.status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')
             AND da2.producer_principal_id = ANY($3::uuid[])
         )
       )`,
    [targetCompanyId, allRefs, allUuids],
  );
  const unresolvedEffects = parseSafeIntColumn(
    effectsRes.rows[0]?.cnt ?? '0',
    'blockers.unresolvedEffects',
  );

  // 3. openObligations
  const commitmentsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT cc.id)::text AS cnt
     FROM opc.customer_commitment cc
     LEFT JOIN opc.product p
       ON p.company_id = cc.company_id
      AND p.id = cc.product_id
     WHERE cc.company_id = $1
       AND cc.state IN ('OPEN', 'PARTIAL', 'DISPUTED')
       AND (
         cc.id = ANY($2::uuid[])
         OR cc.product_id = ANY($2::uuid[])
         OR cc.owner_principal_id = ANY($2::uuid[])
         OR cc.scope_ref = ANY($3::text[])
         OR p.maintenance_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const supportCasesRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT sc.id)::text AS cnt
     FROM opc.support_case sc
     LEFT JOIN opc.customer_commitment cc
       ON cc.company_id = sc.company_id
      AND cc.id = sc.commitment_id
     LEFT JOIN opc.product p
       ON p.company_id = cc.company_id
      AND p.id = cc.product_id
     WHERE sc.company_id = $1
       AND sc.state <> 'CLOSED'
       AND (
         sc.id = ANY($2::uuid[])
         OR sc.owner_principal_id = ANY($2::uuid[])
         OR sc.commitment_id = ANY($2::uuid[])
         OR cc.product_id = ANY($2::uuid[])
         OR cc.scope_ref = ANY($3::text[])
         OR p.maintenance_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const openObligations =
    parseSafeIntColumn(commitmentsRes.rows[0]?.cnt ?? '0', 'blockers.openObligations.commitments') +
    parseSafeIntColumn(supportCasesRes.rows[0]?.cnt ?? '0', 'blockers.openObligations.cases');

  // 4. unreleasedResources
  const leasesRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT l.id)::text AS cnt
     FROM opc.lease l
     LEFT JOIN opc.step s
       ON s.company_id = l.company_id
      AND s.id = l.step_id
     WHERE l.company_id = $1
       AND l.active = true
       AND l.revoked = false
       AND (
         l.id = ANY($2::uuid[])
         OR l.worker_principal_id = ANY($2::uuid[])
         OR l.task_id = ANY($2::uuid[])
         OR l.step_id = ANY($2::uuid[])
         OR l.run_id = ANY($2::uuid[])
         OR s.capability_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const ticketsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT art.id)::text AS cnt
     FROM opc.agent_request_ticket art
     LEFT JOIN opc.step s
       ON s.company_id = art.company_id
      AND s.id = art.step_id
     WHERE art.company_id = $1
       AND art.state IN ('QUEUED', 'RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')
       AND (
         art.id = ANY($2::uuid[])
         OR art.principal_id = ANY($2::uuid[])
         OR art.task_id = ANY($2::uuid[])
         OR art.step_id = ANY($2::uuid[])
         OR art.run_id = ANY($2::uuid[])
         OR art.lease_id = ANY($2::uuid[])
         OR art.provider_account_id = ANY($2::uuid[])
         OR art.request_key = ANY($3::text[])
         OR s.capability_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const waitsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT wr.id)::text AS cnt
     FROM opc.wait_registration wr
     LEFT JOIN opc.step s
       ON s.company_id = wr.company_id
      AND s.id = wr.step_id
     WHERE wr.company_id = $1
       AND wr.state = 'PENDING'
       AND (
         wr.id = ANY($2::uuid[])
         OR wr.task_id = ANY($2::uuid[])
         OR wr.step_id = ANY($2::uuid[])
         OR wr.run_id = ANY($2::uuid[])
         OR wr.match_correlation_key = ANY($3::text[])
         OR s.capability_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const unreleasedResources =
    parseSafeIntColumn(leasesRes.rows[0]?.cnt ?? '0', 'blockers.unreleasedResources.leases') +
    parseSafeIntColumn(ticketsRes.rows[0]?.cnt ?? '0', 'blockers.unreleasedResources.tickets') +
    parseSafeIntColumn(waitsRes.rows[0]?.cnt ?? '0', 'blockers.unreleasedResources.waits');

  // 5. unsettledCosts
  const resvRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT r.id)::text AS cnt
     FROM opc.reservation r
     LEFT JOIN opc.step s
       ON s.company_id = r.company_id
      AND s.id = r.step_id
     LEFT JOIN opc.envelope e
       ON e.company_id = r.company_id
      AND e.id = r.envelope_id
     WHERE r.company_id = $1
       AND r.status IN ('HELD', 'AT_RISK')
       AND (
         r.id = ANY($2::uuid[])
         OR r.envelope_id = ANY($2::uuid[])
         OR r.principal_id = ANY($2::uuid[])
         OR r.task_id = ANY($2::uuid[])
         OR r.step_id = ANY($2::uuid[])
         OR e.owner_principal_id = ANY($2::uuid[])
         OR e.label = ANY($3::text[])
         OR s.capability_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const commercialFactsRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(DISTINCT cf.id)::text AS cnt
     FROM opc.commercial_fact cf
     WHERE cf.company_id = $1
       AND cf.kind IN ('ESTIMATED', 'COST', 'PAYABLE', 'RECEIVABLE')
       AND (
         SELECT cr.status
         FROM opc.commercial_reconciliation cr
         WHERE cr.company_id = cf.company_id
           AND cr.fact_id = cf.id
         ORDER BY cr.version DESC
         LIMIT 1
       ) IS DISTINCT FROM 'MATCHED'
       AND (
         cf.id = ANY($2::uuid[])
         OR cf.recorded_by_principal_id = ANY($2::uuid[])
         OR cf.order_id = ANY($2::uuid[])
         OR cf.evidence_ref = ANY($3::text[])
         OR cf.event_key = ANY($3::text[])
         OR EXISTS (
           SELECT 1
           FROM opc.customer_commitment cc
           WHERE cc.company_id = cf.company_id
             AND cc.order_id = cf.order_id
             AND (
               cc.product_id = ANY($2::uuid[])
               OR cc.scope_ref = ANY($3::text[])
             )
         )
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const unsettledCosts =
    parseSafeIntColumn(resvRes.rows[0]?.cnt ?? '0', 'blockers.unsettledCosts.reservations') +
    parseSafeIntColumn(commercialFactsRes.rows[0]?.cnt ?? '0', 'blockers.unsettledCosts.facts');

  // 6. untransferredResponsibilities
  const handoffRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.handoff_record
     WHERE company_id = $1
       AND state IN ('PROPOSED', 'ACCEPTED')
       AND (
         old_owner_id = ANY($2::uuid[])
         OR new_owner_id = ANY($2::uuid[])
         OR task_id = ANY($2::uuid[])
         OR plan_ref = ANY($3::text[])
         OR package_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const orgOwnerRes =
    allUuids.length > 0
      ? await client.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.organization
           WHERE company_id = $1
             AND status <> 'RETIRED'
             AND owner_principal_id = ANY($2::uuid[])`,
          [targetCompanyId, allUuids],
        )
      : { rows: [{ cnt: '0' }] };
  const svcContractRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.service_contract
     WHERE company_id = $1
       AND status <> 'RETIRED'
       AND (
         maintenance_owner_id = ANY($2::uuid[])
         OR capability_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const projectRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.project
     WHERE company_id = $1
       AND state IN ('PROPOSED', 'ACTIVE', 'BLOCKED')
       AND (
         owner_principal_id = ANY($2::uuid[])
         OR goal_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const windowRes =
    allUuids.length > 0
      ? await client.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.operation_window
           WHERE company_id = $1
             AND status IN ('DRAFT', 'ACTIVE')
             AND (
               owner_principal_id = ANY($2::uuid[])
               OR evaluator_principal_id = ANY($2::uuid[])
             )`,
          [targetCompanyId, allUuids],
        )
      : { rows: [{ cnt: '0' }] };
  const initiativeRes = await client.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.initiative_head ih
     JOIN opc.initiative_policy_revision ipr
       ON ipr.company_id = ih.company_id
      AND ipr.mission_id = ih.mission_id
      AND ipr.revision = ih.revision
     WHERE ih.company_id = $1
       AND ih.enabled = true
       AND (
         ipr.owner_principal_id = ANY($2::uuid[])
         OR ih.mission_id = ANY($2::uuid[])
         OR ipr.goal_ref = ANY($3::text[])
       )`,
    [targetCompanyId, allUuids, allRefs],
  );
  const debtOwnerRes =
    allUuids.length > 0
      ? await client.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.tech_debt_item
           WHERE company_id = $1
             AND status IN ('OPEN', 'TRIAGED', 'MITIGATING')
             AND owner_principal_id = ANY($2::uuid[])`,
          [targetCompanyId, allUuids],
        )
      : { rows: [{ cnt: '0' }] };
  const untransferredResponsibilities =
    parseSafeIntColumn(handoffRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.handoff') +
    parseSafeIntColumn(orgOwnerRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.org') +
    parseSafeIntColumn(svcContractRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.service') +
    parseSafeIntColumn(projectRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.project') +
    parseSafeIntColumn(windowRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.window') +
    parseSafeIntColumn(initiativeRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.initiative') +
    parseSafeIntColumn(debtOwnerRes.rows[0]?.cnt ?? '0', 'blockers.untransferred.debtOwner');

  // 7. unknownDependencies (caller-supplied + dangling dependency UUIDs on non-retired versions of target capability/version)
  let danglingCapDepCount = 0;
  if (anchors.targetCapabilityVersionIds.length > 0 || anchors.selfCapabilityIds.length > 0) {
    const verDepsRes =
      anchors.targetCapabilityVersionIds.length > 0 && anchors.selfCapabilityIds.length === 0
        ? await client.query<{ readonly dependencies_json: unknown }>(
            `SELECT dependencies_json
             FROM opc.capability_version
             WHERE company_id = $1
               AND id = ANY($2::uuid[])
               AND status NOT IN ('REJECTED', 'RETIRED')`,
            [targetCompanyId, anchors.targetCapabilityVersionIds],
          )
        : await client.query<{ readonly dependencies_json: unknown }>(
            `SELECT dependencies_json
             FROM opc.capability_version
             WHERE company_id = $1
               AND capability_id = ANY($2::uuid[])
               AND status NOT IN ('REJECTED', 'RETIRED')`,
            [targetCompanyId, anchors.selfCapabilityIds],
          );
    const depUuidSet = new Set<string>();
    for (const row of verDepsRes.rows) {
      if (Array.isArray(row.dependencies_json)) {
        for (const item of row.dependencies_json) {
          if (typeof item !== 'string' || !UUID_PATTERN.test(item.trim())) {
            danglingCapDepCount += 1;
          } else {
            depUuidSet.add(item.trim().toLowerCase());
          }
        }
      }
    }
    if (depUuidSet.size > 0) {
      const depList = [...depUuidSet];
      const foundDepsRes = await client.query<{ readonly id: string }>(
        `SELECT id FROM opc.capability_identity WHERE company_id = $1 AND id = ANY($2::uuid[])`,
        [targetCompanyId, depList],
      );
      const foundSet = new Set(foundDepsRes.rows.map((r) => r.id.toLowerCase()));
      for (const depId of depList) {
        if (!foundSet.has(depId)) {
          danglingCapDepCount += 1;
        }
      }
    }
  }

  return {
    activeConsumers,
    unresolvedEffects,
    openObligations,
    unreleasedResources,
    unsettledCosts,
    untransferredResponsibilities,
    unknownDependencies: unknownDependenciesCount + danglingCapDepCount,
  };
}

async function computeReadinessInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  params: {
    readonly assetRef: string;
    readonly assetKind: string;
    readonly requestedCriticality: AssetCriticalityLevel;
    readonly explicitCriticalOverrideApproval: boolean;
    readonly criticalOverrideReason: string | null;
    readonly unknownDependenciesCount: number;
  },
): Promise<{
  readonly anchors: ResolvedAssetAnchors;
  readonly readiness: AssetRetirementReadinessReport;
}> {
  const anchors = await resolveAssetAnchorsInTx(
    client,
    targetCompanyId,
    params.assetRef,
    params.assetKind,
  );
  const closure = await computeReverseLineageClosureInTx(client, targetCompanyId, anchors);
  const effectiveCriticality = await computeEffectiveCriticalityInTx(
    client,
    targetCompanyId,
    params.requestedCriticality,
    anchors.selfRefs,
  );
  const blockers = await computeAssetBlockersInTx(
    client,
    targetCompanyId,
    anchors,
    closure.impactedRefs,
    params.unknownDependenciesCount,
  );

  const evalResult = evaluateAssetRetirementDecision({
    assetRef: anchors.parsedRef.normalizedRef,
    criticality: effectiveCriticality,
    explicitCriticalOverrideApproval: params.explicitCriticalOverrideApproval,
    criticalOverrideReason: params.criticalOverrideReason,
    lineageClosureComplete: closure.lineageClosureComplete,
    impactedCount: closure.impactedCount,
    blockers,
  });

  return {
    anchors,
    readiness: {
      assetRef: anchors.parsedRef.normalizedRef,
      assetKind: anchors.normalizedKind,
      requestedCriticality: params.requestedCriticality,
      effectiveCriticality,
      lineageClosureComplete: closure.lineageClosureComplete,
      impactedRefs: closure.impactedRefs,
      impactedCount: closure.impactedCount,
      impactClosureHash: closure.impactClosureHash,
      blockers,
      decision: evalResult.decision,
      blockingReasons: evalResult.blockingReasons,
      totalBlockers: evalResult.totalBlockers,
    },
  };
}

// ============================================================================
// Tombstone & Revocation / Quarantine Verification
// ============================================================================

async function checkAssetRefTombstoneStatusInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  rawRef: string,
): Promise<{
  readonly normalizedRef: string;
  readonly revoked: boolean;
  readonly quarantined: boolean;
}> {
  const parsed = parseAssetRef(rawRef, 'ref');
  const candidateRefs = new Set<string>([parsed.rawRef, parsed.normalizedRef]);
  const slugCandidates = new Set<string>([parsed.rawRef, parsed.normalizedRef]);
  if (/^capability:/i.test(parsed.rawRef)) {
    const stripped = parsed.rawRef.replace(/^capability:/i, '').trim();
    if (stripped.length > 0) {
      slugCandidates.add(stripped);
      candidateRefs.add(stripped);
      candidateRefs.add(`capability:${stripped}`);
    }
  } else if (parsed.scheme === null && parsed.uuid === null) {
    candidateRefs.add(`capability:${parsed.normalizedRef}`);
  }

  if (parsed.scheme === 'source' && parsed.sourceValue !== null) {
    candidateRefs.add(parsed.sourceValue);
  } else if (parsed.scheme === null && parsed.uuid === null) {
    candidateRefs.add(`source:${parsed.normalizedRef}`);
  }
  if (parsed.uuid !== null) {
    candidateRefs.add(parsed.uuid);
    candidateRefs.add(`capability:${parsed.uuid}`);
    candidateRefs.add(`capability_version:${parsed.uuid}`);
    candidateRefs.add(`memory:${parsed.uuid}`);
    candidateRefs.add(`product:${parsed.uuid}`);
    candidateRefs.add(`agent:${parsed.uuid}`);
    candidateRefs.add(`principal:${parsed.uuid}`);
    candidateRefs.add(`manifest:${parsed.uuid}`);
    candidateRefs.add(`agent_manifest_version:${parsed.uuid}`);
  }

  let revoked = false;
  let quarantined = false;

  // 1. Resolve capability identity by UUID (if scheme null/capability) OR slug (stripping optional capability:)
  const capIdRes = await client.query<{ readonly id: string; readonly slug: string }>(
    `SELECT id, slug
     FROM opc.capability_identity
     WHERE company_id = $1
       AND (
         ($2::uuid IS NOT NULL AND id = $2::uuid)
         OR slug = ANY($3::text[])
       )`,
    [
      targetCompanyId,
      parsed.scheme === null || parsed.scheme === 'capability' ? parsed.uuid : null,
      [...slugCandidates],
    ],
  );
  for (const capRow of capIdRes.rows) {
    const capUuid = capRow.id.toLowerCase();
    candidateRefs.add(capUuid);
    candidateRefs.add(`capability:${capUuid}`);
    candidateRefs.add(capRow.slug);
    candidateRefs.add(`capability:${capRow.slug}`);

    const capHeadRes = await client.query<{
      readonly quarantined: boolean;
      readonly active_status: string | null;
      readonly has_non_terminal: boolean;
      readonly has_retired_or_rejected: boolean;
    }>(
      `SELECT
         ch.quarantined,
         av.status AS active_status,
         EXISTS (
           SELECT 1 FROM opc.capability_version cv_ok
           WHERE cv_ok.company_id = ch.company_id
             AND cv_ok.capability_id = ch.capability_id
             AND cv_ok.status NOT IN ('QUARANTINED', 'RETIRED', 'REJECTED')
         ) AS has_non_terminal,
         EXISTS (
           SELECT 1 FROM opc.capability_version cv_bad
           WHERE cv_bad.company_id = ch.company_id
             AND cv_bad.capability_id = ch.capability_id
             AND cv_bad.status IN ('RETIRED', 'REJECTED')
         ) AS has_retired_or_rejected
       FROM opc.capability_head ch
       LEFT JOIN opc.capability_version av
         ON av.company_id = ch.company_id
        AND av.id = ch.active_version_id
       WHERE ch.company_id = $1 AND ch.capability_id = $2::uuid`,
      [targetCompanyId, capUuid],
    );
    const cap = capHeadRes.rows[0];
    if (cap !== undefined) {
      if (cap.quarantined || cap.active_status === 'QUARANTINED') {
        quarantined = true;
      }
      if (
        cap.active_status === 'RETIRED' ||
        cap.active_status === 'REJECTED' ||
        (!cap.has_non_terminal && cap.has_retired_or_rejected)
      ) {
        revoked = true;
      }
    } else {
      const anyVerStatusRes = await client.query<{
        readonly has_non_terminal: boolean;
        readonly has_quarantined: boolean;
        readonly has_retired_or_rejected: boolean;
      }>(
        `SELECT
           BOOL_OR(status NOT IN ('QUARANTINED', 'RETIRED', 'REJECTED')) AS has_non_terminal,
           BOOL_OR(status = 'QUARANTINED') AS has_quarantined,
           BOOL_OR(status IN ('RETIRED', 'REJECTED')) AS has_retired_or_rejected
         FROM opc.capability_version
         WHERE company_id = $1 AND capability_id = $2::uuid`,
        [targetCompanyId, capUuid],
      );
      const summary = anyVerStatusRes.rows[0];
      if (summary !== undefined && !summary.has_non_terminal) {
        if (summary.has_quarantined) quarantined = true;
        if (summary.has_retired_or_rejected) revoked = true;
      }
    }
  }

  // 2. Check opc.capability_version (when scheme is capability_version or bare UUID)
  if (parsed.uuid !== null && (parsed.scheme === 'capability_version' || parsed.scheme === null)) {
    const verRes = await client.query<{
      readonly id: string;
      readonly capability_id: string;
      readonly status: string;
      readonly head_quarantined: boolean | null;
    }>(
      `SELECT cv.id, cv.capability_id, cv.status, ch.quarantined AS head_quarantined
       FROM opc.capability_version cv
       LEFT JOIN opc.capability_head ch
         ON ch.company_id = cv.company_id
        AND ch.capability_id = cv.capability_id
       WHERE cv.company_id = $1 AND cv.id = $2::uuid`,
      [targetCompanyId, parsed.uuid],
    );
    const ver = verRes.rows[0];
    if (ver !== undefined) {
      if (ver.status === 'QUARANTINED' || ver.head_quarantined === true) {
        quarantined = true;
      }
      if (ver.status === 'RETIRED' || ver.status === 'REJECTED') {
        revoked = true;
      }
    }

    const relRevokeRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.capability_release
       WHERE company_id = $1
         AND capability_version_id = $2::uuid
         AND action = 'REVOKE'
       LIMIT 1`,
      [targetCompanyId, parsed.uuid],
    );
    if (relRevokeRes.rows.length > 0) {
      revoked = true;
    }
  }

  // 3. Check opc.memory_head & opc.memory_revocation
  const refList = [...candidateRefs];
  if (parsed.uuid !== null && (parsed.scheme === 'memory' || parsed.scheme === null)) {
    const headRes = await client.query<{
      readonly latest_status: string;
      readonly revocation_epoch: string | number;
      readonly stale: boolean;
    }>(
      `SELECT latest_status, revocation_epoch, stale
       FROM opc.memory_head
       WHERE company_id = $1 AND memory_id = $2::uuid`,
      [targetCompanyId, parsed.uuid],
    );
    const head = headRes.rows[0];
    if (
      head !== undefined &&
      (head.latest_status === 'INVALIDATED' ||
        head.latest_status === 'DELETED' ||
        head.latest_status === 'ARCHIVED' ||
        parseBigIntColumn(head.revocation_epoch, 'memory_head.revocation_epoch') > 0n ||
        head.stale)
    ) {
      revoked = true;
    }

    const revMemRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.memory_revocation r
       WHERE r.company_id = $1
         AND (
           r.memory_id = $2::uuid
           OR r.target_ref = ANY($3::text[])
           OR r.source_ref = ANY($3::text[])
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
      [targetCompanyId, parsed.uuid, refList],
    );
    if (revMemRes.rows.length > 0) {
      revoked = true;
    }
  } else {
    const revRes = await client.query<{ readonly present: number }>(
      `SELECT 1 AS present
       FROM opc.memory_revocation r
       WHERE r.company_id = $1
         AND (
           r.target_ref = ANY($2::text[])
           OR r.source_ref = ANY($2::text[])
           OR r.impacted_refs_json ?| $2::text[]
         )
       LIMIT 1`,
      [targetCompanyId, refList],
    );
    if (revRes.rows.length > 0) {
      revoked = true;
    }
  }

  // 4. Check opc.product, opc.principal (agent), and opc.agent_manifest_version
  if (parsed.uuid !== null) {
    if (parsed.scheme === 'product' || parsed.scheme === null) {
      const prodRes = await client.query<{ readonly state: string }>(
        'SELECT state FROM opc.product WHERE company_id = $1 AND id = $2::uuid',
        [targetCompanyId, parsed.uuid],
      );
      if (prodRes.rows[0]?.state === 'RETIRED') {
        revoked = true;
      }
    }

    if (parsed.scheme === 'agent' || parsed.scheme === 'principal' || parsed.scheme === null) {
      const prinRes = await client.query<{
        readonly kind: string;
        readonly agent_lifecycle: string | null;
      }>(
        'SELECT kind, agent_lifecycle FROM opc.principal WHERE company_id = $1 AND id = $2::uuid',
        [targetCompanyId, parsed.uuid],
      );
      const prin = prinRes.rows[0];
      if (prin !== undefined && prin.kind === 'agent') {
        if (prin.agent_lifecycle === 'QUARANTINED') {
          quarantined = true;
        }
        if (prin.agent_lifecycle === 'RETIRED') {
          revoked = true;
        }
      }
    }

    if (
      parsed.scheme === 'manifest' ||
      parsed.scheme === 'agent_manifest_version' ||
      parsed.scheme === null
    ) {
      const manRes = await client.query<{ readonly state: string }>(
        'SELECT state FROM opc.agent_manifest_version WHERE company_id = $1 AND id = $2::uuid',
        [targetCompanyId, parsed.uuid],
      );
      const mvState = manRes.rows[0]?.state;
      if (mvState === 'REVOKED' || mvState === 'REJECTED' || mvState === 'RETIRED') {
        revoked = true;
      }
    }
  }

  // 5. Check immutable opc.asset_retirement_record RETIRED tombstone across all candidate variants
  const expandedRefList = [...candidateRefs];
  const retTombRes = await client.query<{ readonly present: number }>(
    `SELECT 1 AS present
     FROM opc.asset_retirement_record
     WHERE company_id = $1
       AND asset_ref = ANY($2::text[])
       AND decision = 'RETIRED'
     LIMIT 1`,
    [targetCompanyId, expandedRefList],
  );
  if (retTombRes.rows.length > 0) {
    revoked = true;
  }

  return {
    normalizedRef: parsed.normalizedRef,
    revoked,
    quarantined,
  };
}

// ============================================================================
// Live Target Atomic Retirement Inside Transaction
// ============================================================================

async function retireCapabilityByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  capId: string,
  approverPrincipalId: PrincipalId,
  reason: string,
): Promise<boolean> {
  const headRes = await client.query<{
    readonly capability_id: string;
    readonly active_version_id: string | null;
    readonly enabled: boolean;
  }>(
    `SELECT capability_id, active_version_id, enabled
     FROM opc.capability_head
     WHERE company_id = $1 AND capability_id = $2::uuid
     FOR UPDATE`,
    [targetCompanyId, capId],
  );

  const versRes = await client.query<{
    readonly id: string;
    readonly version: string | number;
    readonly status: string;
    readonly last_evaluation_id: string | null;
  }>(
    `SELECT id, version, status, last_evaluation_id
     FROM opc.capability_version
     WHERE company_id = $1 AND capability_id = $2::uuid
     ORDER BY version ASC
     FOR UPDATE`,
    [targetCompanyId, capId],
  );

  if (headRes.rows.length === 0 && versRes.rows.length === 0) {
    return false;
  }

  for (const ver of versRes.rows) {
    const versionNum = parseSafeIntColumn(ver.version, 'capability_version.version');
    if (ver.status === 'REJECTED' || ver.status === 'RETIRED') {
      continue;
    }
    if (ver.status === 'DRAFT') {
      await client.query(
        `UPDATE opc.capability_version SET status = 'EVALUATING' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
      await client.query(
        `UPDATE opc.capability_version SET status = 'REJECTED' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
      continue;
    }
    if (ver.status === 'EVALUATING' || ver.status === 'CANARY') {
      await client.query(
        `UPDATE opc.capability_version SET status = 'REJECTED' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
      continue;
    }
    if (ver.status === 'ACTIVE') {
      await client.query(
        `UPDATE opc.capability_version SET status = 'DEPRECATED' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
      await client.query(
        `UPDATE opc.capability_version SET status = 'RETIRED' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
    } else if (ver.status === 'DEPRECATED' || ver.status === 'QUARANTINED') {
      await client.query(
        `UPDATE opc.capability_version SET status = 'RETIRED' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
    }

    await client.query(
      `INSERT INTO opc.capability_release (
         company_id, id, capability_id, capability_version_id, version,
         evaluation_id, approver_principal_id, action, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'RETIRE', $8)`,
      [
        targetCompanyId,
        randomUUID(),
        capId,
        ver.id,
        versionNum,
        ver.last_evaluation_id,
        approverPrincipalId,
        reason,
      ],
    );
  }

  const head = headRes.rows[0];
  if (head !== undefined && head.enabled) {
    await client.query(
      `UPDATE opc.capability_head
       SET enabled = false,
           head_cas_version = head_cas_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND capability_id = $2::uuid`,
      [targetCompanyId, capId],
    );
  }

  return true;
}

async function retireCapabilityVersionByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  verId: string,
  approverPrincipalId: PrincipalId,
  reason: string,
): Promise<boolean> {
  const verRes = await client.query<{
    readonly id: string;
    readonly capability_id: string;
    readonly version: string | number;
    readonly status: string;
    readonly last_evaluation_id: string | null;
  }>(
    `SELECT id, capability_id, version, status, last_evaluation_id
     FROM opc.capability_version
     WHERE company_id = $1 AND id = $2::uuid
     FOR UPDATE`,
    [targetCompanyId, verId],
  );
  const ver = verRes.rows[0];
  if (ver === undefined) {
    return false;
  }

  const headRes = await client.query<{
    readonly active_version_id: string | null;
    readonly enabled: boolean;
  }>(
    `SELECT active_version_id, enabled
     FROM opc.capability_head
     WHERE company_id = $1 AND capability_id = $2::uuid
     FOR UPDATE`,
    [targetCompanyId, ver.capability_id],
  );

  const versionNum = parseSafeIntColumn(ver.version, 'capability_version.version');
  if (ver.status === 'DRAFT') {
    await client.query(
      `UPDATE opc.capability_version SET status = 'EVALUATING' WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, ver.id],
    );
    await client.query(
      `UPDATE opc.capability_version SET status = 'REJECTED' WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, ver.id],
    );
  } else if (ver.status === 'EVALUATING' || ver.status === 'CANARY') {
    await client.query(
      `UPDATE opc.capability_version SET status = 'REJECTED' WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, ver.id],
    );
  } else if (ver.status === 'ACTIVE' || ver.status === 'DEPRECATED' || ver.status === 'QUARANTINED') {
    if (ver.status === 'ACTIVE') {
      await client.query(
        `UPDATE opc.capability_version SET status = 'DEPRECATED' WHERE company_id = $1 AND id = $2`,
        [targetCompanyId, ver.id],
      );
    }
    await client.query(
      `UPDATE opc.capability_version SET status = 'RETIRED' WHERE company_id = $1 AND id = $2`,
      [targetCompanyId, ver.id],
    );
    await client.query(
      `INSERT INTO opc.capability_release (
         company_id, id, capability_id, capability_version_id, version,
         evaluation_id, approver_principal_id, action, reason
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'RETIRE', $8)`,
      [
        targetCompanyId,
        randomUUID(),
        ver.capability_id,
        ver.id,
        versionNum,
        ver.last_evaluation_id,
        approverPrincipalId,
        reason,
      ],
    );
  }

  const head = headRes.rows[0];
  if (head !== undefined && head.enabled && head.active_version_id === ver.id) {
    await client.query(
      `UPDATE opc.capability_head
       SET enabled = false,
           head_cas_version = head_cas_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND capability_id = $2::uuid`,
      [targetCompanyId, ver.capability_id],
    );
  }

  return true;
}

async function retireProductByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  prodId: string,
): Promise<boolean> {
  const res = await client.query<{ readonly id: string; readonly state: ProductStatus }>(
    `SELECT id, state
     FROM opc.product
     WHERE company_id = $1 AND id = $2::uuid
     FOR UPDATE`,
    [targetCompanyId, prodId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return false;
  }
  if (row.state === 'RETIRED') {
    return true;
  }
  if (row.state !== 'RETIRING') {
    assertProductStatusTransition(row.state, 'RETIRING');
    await client.query(
      `UPDATE opc.product
       SET state = 'RETIRING',
           version = version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND id = $2::uuid`,
      [targetCompanyId, prodId],
    );
  }
  assertProductStatusTransition('RETIRING', 'RETIRED');
  await client.query(
    `UPDATE opc.product
     SET state = 'RETIRED',
         version = version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND id = $2::uuid`,
    [targetCompanyId, prodId],
  );
  return true;
}

async function retireMemoryByIdInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  memId: string,
  nowIso: string,
): Promise<boolean> {
  const headRes = await client.query<{
    readonly current_version: string | number;
    readonly latest_status: string;
  }>(
    `SELECT current_version, latest_status
     FROM opc.memory_head
     WHERE company_id = $1 AND memory_id = $2::uuid
     FOR UPDATE`,
    [targetCompanyId, memId],
  );
  const head = headRes.rows[0];
  if (head === undefined) {
    return false;
  }
  if (
    head.latest_status === 'ARCHIVED' ||
    head.latest_status === 'INVALIDATED' ||
    head.latest_status === 'DELETED'
  ) {
    return true;
  }

  const currentVersion = parseSafeIntColumn(head.current_version, 'memory_head.current_version');
  const nextVersion = currentVersion + 1;

  await client.query(
    `INSERT INTO opc.memory_revision (
       company_id, id, memory_id, version, previous_version, kind, epistemic_type,
       status, title, content_text, content_ref, content_hash, source_ref, rights_ref,
       proposer_principal_id, evidence_refs_json, valid_from, valid_until, recorded_at,
       verification_id, verified_version, embedding, embedding_index_version, search_tsv
     )
     SELECT
       company_id, $3, memory_id, $4, version, kind, epistemic_type,
       'ARCHIVED', title, content_text, content_ref, content_hash, source_ref, rights_ref,
       proposer_principal_id, evidence_refs_json, valid_from, valid_until, $5::timestamptz,
       NULL, NULL, embedding, embedding_index_version, search_tsv
     FROM opc.memory_revision
     WHERE company_id = $1 AND memory_id = $2::uuid AND version = $6`,
    [targetCompanyId, memId, randomUUID(), nextVersion, nowIso, currentVersion],
  );

  await client.query(
    `UPDATE opc.memory_head
     SET current_version = $3,
         latest_status = 'ARCHIVED',
         head_cas_version = head_cas_version + 1,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND memory_id = $2::uuid`,
    [targetCompanyId, memId, nextVersion],
  );

  return true;
}

async function retireLiveTargetAssetInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  anchors: ResolvedAssetAnchors,
  approverPrincipalId: PrincipalId,
  reason: string,
  nowIso: string,
): Promise<RetiredLiveTargetKind> {
  if (
    (anchors.parsedRef.scheme === 'capability_version' ||
      anchors.targetCapabilityVersionIds.length > 0) &&
    anchors.selfCapabilityIds.length === 0
  ) {
    const targetVerId = anchors.targetCapabilityVersionIds[0] ?? anchors.parsedRef.uuid;
    if (targetVerId !== null) {
      const retired = await retireCapabilityVersionByIdInTx(
        client,
        targetCompanyId,
        targetVerId,
        approverPrincipalId,
        reason,
      );
      if (retired) {
        return 'capability_version';
      }
    }
  }

  if (anchors.selfCapabilityIds.length > 0) {
    for (const capId of anchors.selfCapabilityIds) {
      await retireCapabilityByIdInTx(
        client,
        targetCompanyId,
        capId,
        approverPrincipalId,
        reason,
      );
    }
    return 'capability';
  }

  if (anchors.selfProductIds.length > 0) {
    for (const prodId of anchors.selfProductIds) {
      await retireProductByIdInTx(client, targetCompanyId, prodId);
    }
    return 'product';
  }

  if (anchors.selfMemoryIds.length > 0) {
    for (const memId of anchors.selfMemoryIds) {
      await retireMemoryByIdInTx(client, targetCompanyId, memId, nowIso);
    }
    return 'memory';
  }

  return null;
}

// ============================================================================
// 1. Tech Debt Register
// ============================================================================

/**
 * Registers a technical debt item tracking purpose, maintenance commitment, exit criteria,
 * criticality, and ongoing upkeep cost (`RouteOrgRequest` — operational tracking allowed for human | agent | service).
 */
export async function registerTechDebtItem(
  bus: CommandBus,
  input: RegisterTechDebtItemInput,
): Promise<CommandExecutionResult<TechDebtItemRecord>> {
  const requestedTechDebtId =
    input.techDebtId !== undefined ? techDebtId(input.techDebtId) : null;
  const assetRef = parseAssetRef(input.assetRef, 'assetRef').normalizedRef;
  const assetKind = assertNonEmptyText(input.assetKind, 'assetKind').toLowerCase();
  const criticality = assertValidEnum<AssetCriticalityLevel>(
    input.criticality,
    ASSET_CRITICALITY_SET,
    'criticality',
  );
  const ownerPrincipal = principalId(input.ownerPrincipalId);
  const purpose = assertNonEmptyText(input.purpose, 'purpose');
  const maintenanceCommitment = assertNonEmptyText(
    input.maintenanceCommitment,
    'maintenanceCommitment',
  );
  const exitCriteria = assertNonEmptyText(input.exitCriteria, 'exitCriteria');
  const upkeepCostMicroUsd = assertBigIntMicroUsd(
    input.upkeepCostMicroUsd,
    'upkeepCostMicroUsd',
  );

  const execResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<TechDebtItemRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'register_tech_debt_item',
          techDebtId: requestedTechDebtId,
          assetRef,
          assetKind,
          criticality,
          ownerPrincipalId: ownerPrincipal,
          purpose,
          maintenanceCommitment,
          exitCriteria,
          upkeepCostMicroUsd: upkeepCostMicroUsd.toString(),
        },
        resolveAuthContext: async (tx) =>
          await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
            tableIds: [
              { table: 'opc.tech_debt_item', id: requestedTechDebtId },
              { table: 'opc.principal', id: ownerPrincipal },
            ],
            refStrings: [assetRef],
          }),
        handler: async (tx) => {
          const assignedTechDebtId = requestedTechDebtId ?? techDebtId(randomUUID());

          if (requestedTechDebtId !== null) {
            const dupRes = await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.tech_debt_item WHERE id = $1',
              [assignedTechDebtId],
            );
            if (dupRes.rows.length > 0) {
              throw new OpcError('CONFLICT_CAS', 'TechDebtItem ID already exists', {
                techDebtId: assignedTechDebtId,
              });
            }
          }

          const ownerRes = await tx.client.query<{
            readonly id: string;
            readonly active: boolean;
          }>(
            `SELECT id, active
             FROM opc.principal
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, ownerPrincipal],
          );
          const ownerRow = ownerRes.rows[0];
          if (ownerRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Tech debt owner principal not found for company',
            );
          }
          if (!ownerRow.active) {
            const reason = 'Inactive principal cannot be assigned as tech debt item owner';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'tech_debt_item',
              targetId: assignedTechDebtId,
              reason,
              metadata: {
                action: 'register_tech_debt_item',
                ownerPrincipalId: ownerPrincipal,
                assetRef,
              },
            });
            throw new OpcError('FORBIDDEN', reason, { ownerPrincipalId: ownerPrincipal });
          }

          const insertRes = await tx.client.query<RawTechDebtRow>(
            `INSERT INTO opc.tech_debt_item (
               company_id, id, asset_ref, asset_kind, criticality, owner_principal_id,
               purpose, maintenance_commitment, exit_criteria, upkeep_cost_micro_usd,
               status, version, created_at, updated_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               'OPEN', 1, $11::timestamptz, $11::timestamptz
             )
             RETURNING ${TECH_DEBT_COLUMNS}`,
            [
              tx.companyId,
              assignedTechDebtId,
              assetRef,
              assetKind,
              criticality,
              ownerPrincipal,
              purpose,
              maintenanceCommitment,
              exitCriteria,
              upkeepCostMicroUsd.toString(),
              tx.nowIso,
            ],
          );
          const record = mapTechDebtRow(insertRes.rows[0]!);

          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as TechDebtItemRecord,
            targetType: 'tech_debt_item',
            targetId: record.techDebtId,
            auditSummary: `Registered tech debt item ${record.techDebtId} for ${record.assetRef} (${record.criticality})`,
            events: [
              {
                eventType: 'TECH_DEBT_REGISTERED',
                aggregateType: 'tech_debt_item',
                aggregateId: record.techDebtId,
                correlationKey: record.assetRef,
                payload: {
                  techDebtId: record.techDebtId,
                  assetRef: record.assetRef,
                  assetKind: record.assetKind,
                  criticality: record.criticality,
                  ownerPrincipalId: record.ownerPrincipalId,
                  upkeepCostMicroUsd: record.upkeepCostMicroUsd.toString(),
                  status: record.status,
                  version: record.version,
                },
              },
            ],
          };
        },
      }),
    bus,
  );

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveTechDebtItemRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Transitions a `tech_debt_item` status with optimistic CAS (`expectedVersion`) and state-machine enforcement.
 * Uses `PublishCapability` (`human | service` ONLY) when moving to `'ACCEPTED_RISK'` or `'WONT_FIX'` so
 * agents cannot self-waive technical debt, while allowing `RouteOrgRequest` for operational progress (`OPEN|TRIAGED|MITIGATING|RESOLVED`).
 */
export async function transitionTechDebtItem(
  bus: CommandBus,
  input: TransitionTechDebtItemInput,
): Promise<CommandExecutionResult<TechDebtItemRecord>> {
  const validTechDebtId = techDebtId(input.techDebtId);
  const expectedVersion = assertPositiveSafeInt(input.expectedVersion, 'expectedVersion');
  const nextStatus = assertValidEnum<TechDebtStatus>(
    input.nextStatus,
    TECH_DEBT_STATUS_SET,
    'nextStatus',
  );
  const nextUpkeepCost =
    input.upkeepCostMicroUsd !== undefined
      ? assertBigIntMicroUsd(input.upkeepCostMicroUsd, 'upkeepCostMicroUsd')
      : undefined;
  const reason = input.reason !== undefined ? assertNonEmptyText(input.reason, 'reason') : null;

  const isRiskWaiver = nextStatus === 'ACCEPTED_RISK' || nextStatus === 'WONT_FIX';
  const command = isRiskWaiver ? 'PublishCapability' : 'RouteOrgRequest';

  const execResult = await executeWithDeniedAudit(
    async () =>
      await bus.execute<TechDebtItemRecord>({
        command,
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'tech_debt_item',
          targetId: validTechDebtId,
          metadata: {
            action: 'transition_tech_debt_item',
            techDebtId: validTechDebtId,
            nextStatus,
          },
        },
        payload: {
          action: 'transition_tech_debt_item',
          techDebtId: validTechDebtId,
          expectedVersion,
          nextStatus,
          upkeepCostMicroUsd: nextUpkeepCost?.toString() ?? null,
          reason,
        },
        resolveAuthContext: async (tx) =>
          await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
            tableIds: [{ table: 'opc.tech_debt_item', id: validTechDebtId }],
          }),
        handler: async (tx) => {
          const currentRes = await tx.client.query<RawTechDebtRow>(
            `SELECT ${TECH_DEBT_COLUMNS}
             FROM opc.tech_debt_item
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, validTechDebtId],
          );
          const currentRow = currentRes.rows[0];
          if (currentRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Tech debt item not found or access denied',
            );
          }

          const currentVersion = parseSafeIntColumn(currentRow.version, 'tech_debt_item.version');
          if (currentVersion !== expectedVersion) {
            throw new OpcError(
              'CONFLICT_CAS',
              `Tech debt item version mismatch (expected ${expectedVersion}, actual ${currentVersion})`,
              {
                techDebtId: validTechDebtId,
                expectedVersion,
                actualVersion: currentVersion,
              },
            );
          }

          assertTechDebtTransition(currentRow.status, nextStatus);

          const effectiveUpkeep =
            nextUpkeepCost ??
            nonNegativeMicroUsd(
              parseBigIntColumn(
                currentRow.upkeep_cost_micro_usd,
                'tech_debt_item.upkeep_cost_micro_usd',
              ),
            );

          const updateRes = await tx.client.query<RawTechDebtRow>(
            `UPDATE opc.tech_debt_item
             SET status = $3,
                 upkeep_cost_micro_usd = $4,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2 AND version = $5
             RETURNING ${TECH_DEBT_COLUMNS}`,
            [tx.companyId, validTechDebtId, nextStatus, effectiveUpkeep.toString(), currentVersion],
          );
          const updatedRow = updateRes.rows[0];
          if (updatedRow === undefined) {
            throw new OpcError('CONFLICT_CAS', 'Tech debt item CAS update conflicted');
          }

          const record = mapTechDebtRow(updatedRow);
          return {
            result: record,
            receiptResult: serializeForCommandReceipt(record) as TechDebtItemRecord,
            targetType: 'tech_debt_item',
            targetId: record.techDebtId,
            auditSummary: `Transitioned tech debt item ${record.techDebtId}: ${currentRow.status} -> ${record.status}`,
            events: [
              {
                eventType: 'TECH_DEBT_TRANSITIONED',
                aggregateType: 'tech_debt_item',
                aggregateId: record.techDebtId,
                correlationKey: record.assetRef,
                payload: {
                  techDebtId: record.techDebtId,
                  assetRef: record.assetRef,
                  previousStatus: currentRow.status,
                  nextStatus: record.status,
                  upkeepCostMicroUsd: record.upkeepCostMicroUsd.toString(),
                  version: record.version,
                  reason,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: command,
          targetType: 'tech_debt_item',
          targetId: validTechDebtId,
          reason: error.message,
          metadata: {
            action: 'transition_tech_debt_item',
            techDebtId: validTechDebtId,
            nextStatus,
          },
        };
      }
      return null;
    },
  );

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveTechDebtItemRecord(execResult.result),
    };
  }
  return execResult;
}

/**
 * Lists tenant-scoped technical debt items (`QueryAuthorizedView`, writes zero command receipts).
 */
export async function listTechDebtItems(
  bus: CommandBus,
  input: ListTechDebtItemsInput,
): Promise<CommandExecutionResult<readonly TechDebtItemRecord[]>> {
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<TechDebtStatus>(input.status, TECH_DEBT_STATUS_SET, 'status')
      : null;
  const criticalityFilter =
    input.criticality !== undefined
      ? assertValidEnum<AssetCriticalityLevel>(
          input.criticality,
          ASSET_CRITICALITY_SET,
          'criticality',
        )
      : null;
  const assetRefFilter =
    input.assetRef !== undefined ? parseAssetRef(input.assetRef, 'assetRef').normalizedRef : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly TechDebtItemRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListTechDebtItems',
      status: statusFilter,
      criticality: criticalityFilter,
      assetRef: assetRefFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      assetRefFilter !== null
        ? await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
            refStrings: [assetRefFilter],
          })
        : {},
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      const clauses: string[] = [];
      if (statusFilter !== null) {
        params.push(statusFilter);
        clauses.push(`status = $${params.length}`);
      }
      if (criticalityFilter !== null) {
        params.push(criticalityFilter);
        clauses.push(`criticality = $${params.length}`);
      }
      if (assetRefFilter !== null) {
        params.push(assetRefFilter);
        clauses.push(`asset_ref = $${params.length}`);
      }
      const extraWhere = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';

      const res = await tx.client.query<RawTechDebtRow>(
        `SELECT ${TECH_DEBT_COLUMNS}
         FROM opc.tech_debt_item
         WHERE company_id = $1 ${extraWhere}
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapTechDebtRow);

      return {
        result: records,
        receiptResult: serializeForCommandReceipt(records) as readonly TechDebtItemRecord[],
        targetType: 'tech_debt_item',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} tech debt item(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveTechDebtItemRecord),
    };
  }
  return execResult;
}

// ============================================================================
// 2. Unified Asset Inventory Health (`QueryAuthorizedView`)
// ============================================================================

/**
 * Aggregates live tenant-scoped Asset Inventory Health across capabilities, products, memories,
 * agents, technical debt upkeep costs (exact `BigInt` micro-USD), open obligations, and retirements (`QueryAuthorizedView`).
 */
export async function buildAssetInventoryHealth(
  bus: CommandBus,
  input: BuildAssetInventoryHealthInput,
): Promise<CommandExecutionResult<AssetInventoryHealthReport>> {
  const execResult = await bus.execute<AssetInventoryHealthReport>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'AssetInventoryHealth',
    },
    handler: async (tx) => {
      const capIdRes = await tx.client.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.capability_identity WHERE company_id = $1',
        [tx.companyId],
      );
      const capHeadRes = await tx.client.query<{
        readonly active_heads: string;
        readonly quarantined_heads: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE enabled = true AND quarantined = false)::text AS active_heads,
           COUNT(*) FILTER (WHERE quarantined = true)::text AS quarantined_heads
         FROM opc.capability_head
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const capVerRes = await tx.client.query<{ readonly status: string; readonly cnt: string }>(
        `SELECT status, COUNT(*)::text AS cnt
         FROM opc.capability_version
         WHERE company_id = $1
         GROUP BY status`,
        [tx.companyId],
      );
      const prodRes = await tx.client.query<{ readonly state: ProductStatus; readonly cnt: string }>(
        `SELECT state, COUNT(*)::text AS cnt
         FROM opc.product
         WHERE company_id = $1
         GROUP BY state`,
        [tx.companyId],
      );
      const memIdRes = await tx.client.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.memory_identity WHERE company_id = $1',
        [tx.companyId],
      );
      const memHeadRes = await tx.client.query<{
        readonly active_count: string;
        readonly promoted_count: string;
        readonly revoked_count: string;
        readonly stale_count: string;
        readonly archived_count: string;
      }>(
        `SELECT
           COUNT(*) FILTER (
             WHERE revocation_epoch = 0
               AND stale = false
               AND latest_status IN ('CANDIDATE', 'VERIFIED', 'PROMOTED')
           )::text AS active_count,
           COUNT(*) FILTER (
             WHERE revocation_epoch = 0
               AND stale = false
               AND latest_status = 'PROMOTED'
           )::text AS promoted_count,
           COUNT(*) FILTER (
             WHERE revocation_epoch > 0
               OR latest_status IN ('INVALIDATED', 'DELETED')
           )::text AS revoked_count,
           COUNT(*) FILTER (WHERE stale = true)::text AS stale_count,
           COUNT(*) FILTER (WHERE latest_status = 'ARCHIVED')::text AS archived_count
         FROM opc.memory_head
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const agentRes = await tx.client.query<{
        readonly total_count: string;
        readonly active_count: string;
        readonly suspended_count: string;
        readonly quarantined_count: string;
        readonly retired_count: string;
      }>(
        `SELECT
           COUNT(*)::text AS total_count,
           COUNT(*) FILTER (
             WHERE active = true
               AND agent_lifecycle IN ('CREATED', 'ACTIVE')
           )::text AS active_count,
           COUNT(*) FILTER (WHERE agent_lifecycle = 'SUSPENDED')::text AS suspended_count,
           COUNT(*) FILTER (WHERE agent_lifecycle = 'QUARANTINED')::text AS quarantined_count,
           COUNT(*) FILTER (WHERE agent_lifecycle = 'RETIRED')::text AS retired_count
         FROM opc.principal
         WHERE company_id = $1 AND kind = 'agent'`,
        [tx.companyId],
      );
      const debtRes = await tx.client.query<{
        readonly status: TechDebtStatus;
        readonly criticality: AssetCriticalityLevel;
        readonly upkeep_cost_micro_usd: string | number | bigint;
      }>(
        `SELECT status, criticality, upkeep_cost_micro_usd
         FROM opc.tech_debt_item
         WHERE company_id = $1`,
        [tx.companyId],
      );
      const commitmentRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.customer_commitment
         WHERE company_id = $1 AND state IN ('OPEN', 'PARTIAL', 'DISPUTED')`,
        [tx.companyId],
      );
      const supportCaseRes = await tx.client.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.support_case
         WHERE company_id = $1 AND state <> 'CLOSED'`,
        [tx.companyId],
      );
      const retireRes = await tx.client.query<{
        readonly decision: AssetRetirementDecision;
        readonly cnt: string;
      }>(
        `SELECT decision, COUNT(*)::text AS cnt
         FROM opc.asset_retirement_record
         WHERE company_id = $1
         GROUP BY decision`,
        [tx.companyId],
      );

      const capVerMap = new Map<string, number>();
      for (const row of capVerRes.rows) {
        capVerMap.set(row.status, parseSafeIntColumn(row.cnt, `capability_version.${row.status}`));
      }

      const prodByState: Record<ProductStatus, number> = {
        DEVELOPMENT: 0,
        OPERATING: 0,
        SALES_PAUSED: 0,
        RETIRING: 0,
        RETIRED: 0,
      };
      let totalProducts = 0;
      for (const row of prodRes.rows) {
        const count = parseSafeIntColumn(row.cnt, `product.${row.state}`);
        if (PRODUCT_STATUSES.includes(row.state)) {
          prodByState[row.state] = count;
        }
        totalProducts += count;
      }

      let openCount = 0;
      let triagedCount = 0;
      let mitigatingCount = 0;
      let resolvedCount = 0;
      let acceptedRiskCount = 0;
      let wontFixCount = 0;
      let activeDebtCount = 0;
      let criticalGuardActiveCount = 0;
      let totalActiveUpkeep = 0n;

      for (const row of debtRes.rows) {
        const cost = nonNegativeMicroUsd(
          parseBigIntColumn(row.upkeep_cost_micro_usd, 'tech_debt_item.upkeep_cost_micro_usd'),
        );
        switch (row.status) {
          case 'OPEN':
            openCount += 1;
            break;
          case 'TRIAGED':
            triagedCount += 1;
            break;
          case 'MITIGATING':
            mitigatingCount += 1;
            break;
          case 'RESOLVED':
            resolvedCount += 1;
            break;
          case 'ACCEPTED_RISK':
            acceptedRiskCount += 1;
            break;
          case 'WONT_FIX':
            wontFixCount += 1;
            break;
        }
        if (ACTIVE_TECH_DEBT_STATUSES.has(row.status)) {
          activeDebtCount += 1;
          totalActiveUpkeep += cost;
          if (row.criticality === 'CRITICAL_GUARD') {
            criticalGuardActiveCount += 1;
          }
        }
      }

      const openCommitmentsCount = parseSafeIntColumn(
        commitmentRes.rows[0]?.cnt ?? '0',
        'obligations.commitments',
      );
      const openSupportCasesCount = parseSafeIntColumn(
        supportCaseRes.rows[0]?.cnt ?? '0',
        'obligations.supportCases',
      );

      const retByDecision: Record<AssetRetirementDecision, number> = {
        BLOCKED: 0,
        DRAINING: 0,
        RETIRED: 0,
        RESTORED_PRIOR: 0,
      };
      let totalRetirements = 0;
      for (const row of retireRes.rows) {
        const count = parseSafeIntColumn(row.cnt, `retirements.${row.decision}`);
        retByDecision[row.decision] = count;
        totalRetirements += count;
      }

      const memRow = memHeadRes.rows[0];
      const agRow = agentRes.rows[0];

      const report: AssetInventoryHealthReport = {
        companyId: tx.companyId,
        generatedAtIso: tx.nowIso,
        capabilities: {
          totalIdentities: parseSafeIntColumn(
            capIdRes.rows[0]?.cnt ?? '0',
            'capabilities.totalIdentities',
          ),
          activeHeadCount: parseSafeIntColumn(
            capHeadRes.rows[0]?.active_heads ?? '0',
            'capabilities.activeHeadCount',
          ),
          quarantinedHeadCount: parseSafeIntColumn(
            capHeadRes.rows[0]?.quarantined_heads ?? '0',
            'capabilities.quarantinedHeadCount',
          ),
          activeVersionCount: capVerMap.get('ACTIVE') ?? 0,
          canaryVersionCount: capVerMap.get('CANARY') ?? 0,
          deprecatedVersionCount: capVerMap.get('DEPRECATED') ?? 0,
          quarantinedVersionCount: capVerMap.get('QUARANTINED') ?? 0,
          retiredVersionCount: capVerMap.get('RETIRED') ?? 0,
        },
        products: {
          totalCount: totalProducts,
          activeCount: totalProducts - prodByState.RETIRED,
          retiredCount: prodByState.RETIRED,
          byState: prodByState,
        },
        memories: {
          totalIdentities: parseSafeIntColumn(
            memIdRes.rows[0]?.cnt ?? '0',
            'memories.totalIdentities',
          ),
          activeCount: parseSafeIntColumn(memRow?.active_count ?? '0', 'memories.activeCount'),
          promotedCount: parseSafeIntColumn(memRow?.promoted_count ?? '0', 'memories.promotedCount'),
          revokedCount: parseSafeIntColumn(memRow?.revoked_count ?? '0', 'memories.revokedCount'),
          staleCount: parseSafeIntColumn(memRow?.stale_count ?? '0', 'memories.staleCount'),
          archivedCount: parseSafeIntColumn(memRow?.archived_count ?? '0', 'memories.archivedCount'),
        },
        agents: {
          totalCount: parseSafeIntColumn(agRow?.total_count ?? '0', 'agents.totalCount'),
          activeCount: parseSafeIntColumn(agRow?.active_count ?? '0', 'agents.activeCount'),
          suspendedCount: parseSafeIntColumn(agRow?.suspended_count ?? '0', 'agents.suspendedCount'),
          quarantinedCount: parseSafeIntColumn(
            agRow?.quarantined_count ?? '0',
            'agents.quarantinedCount',
          ),
          retiredCount: parseSafeIntColumn(agRow?.retired_count ?? '0', 'agents.retiredCount'),
        },
        techDebt: {
          totalCount: debtRes.rows.length,
          openCount,
          triagedCount,
          mitigatingCount,
          resolvedCount,
          acceptedRiskCount,
          wontFixCount,
          activeCount: activeDebtCount,
          criticalGuardActiveCount,
          totalActiveUpkeepCostMicroUsd: nonNegativeMicroUsd(totalActiveUpkeep),
        },
        obligations: {
          openCommitmentsCount,
          openSupportCasesCount,
          totalOpenObligations: openCommitmentsCount + openSupportCasesCount,
        },
        retirements: {
          totalCount: totalRetirements,
          byDecision: retByDecision,
        },
      };

      return {
        result: report,
        receiptResult: serializeForCommandReceipt(report) as AssetInventoryHealthReport,
        targetType: 'asset_inventory',
        targetId: tx.companyId,
        auditSummary: `Built asset inventory health report (${report.capabilities.totalIdentities} capabilities, ${report.products.totalCount} products, ${report.techDebt.activeCount} active tech-debt items)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: reviveInventoryHealthReport(execResult.result),
    };
  }
  return execResult;
}

// ============================================================================
// 3. Conservative Reverse Lineage Closure & 7-Blocker Retirement Readiness
// ============================================================================

/**
 * Evaluates retirement readiness (`CXG-02`) without mutating state (`QueryAuthorizedView`):
 * computes 4096-bounded reverse lineage closure over `opc.asset_lineage_edge`, escalates
 * `effectiveCriticality` from active `opc.tech_debt_item` entries, and counts all 7 live blockers.
 */
export async function evaluateAssetRetirementReadiness(
  bus: CommandBus,
  input: EvaluateAssetRetirementReadinessInput,
): Promise<CommandExecutionResult<AssetRetirementReadinessReport>> {
  const parsedRef = parseAssetRef(input.assetRef, 'assetRef');
  const assetKind = assertNonEmptyText(input.assetKind, 'assetKind').toLowerCase();
  const requestedCriticality = assertValidEnum<AssetCriticalityLevel>(
    input.criticality,
    ASSET_CRITICALITY_SET,
    'criticality',
  );
  if (
    input.explicitCriticalOverrideApproval !== undefined &&
    typeof input.explicitCriticalOverrideApproval !== 'boolean'
  ) {
    throw new OpcError('VALIDATION_ERROR', 'explicitCriticalOverrideApproval must be a boolean');
  }
  const explicitOverride = input.explicitCriticalOverrideApproval === true;
  const criticalOverrideReason = normalizeOptionalOverrideReason(input.criticalOverrideReason);
  const unknownDepsCount =
    input.unknownDependenciesCount !== undefined
      ? assertNonNegativeSafeInt(input.unknownDependenciesCount, 'unknownDependenciesCount')
      : 0;

  return await bus.execute<AssetRetirementReadinessReport>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'EvaluateAssetRetirementReadiness',
      assetRef: parsedRef.normalizedRef,
      assetKind,
      criticality: requestedCriticality,
      explicitCriticalOverrideApproval: explicitOverride,
      criticalOverrideReason,
      unknownDependenciesCount: unknownDepsCount,
    },
    resolveAuthContext: async (tx) =>
      await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
        refStrings: [parsedRef.normalizedRef],
      }),
    handler: async (tx) => {
      const { readiness } = await computeReadinessInTx(tx.client, tx.companyId, {
        assetRef: parsedRef.normalizedRef,
        assetKind,
        requestedCriticality,
        explicitCriticalOverrideApproval: explicitOverride,
        criticalOverrideReason,
        unknownDependenciesCount: unknownDepsCount,
      });

      return {
        result: readiness,
        targetType: 'asset_retirement_readiness',
        targetId: readiness.assetRef,
        auditSummary: `Evaluated retirement readiness for ${readiness.assetRef}: ${readiness.decision} (${readiness.totalBlockers} blocker(s))`,
      };
    },
  });
}

// ============================================================================
// 4. Controlled Asset Retirement & Safe Rollback
// ============================================================================

/**
 * Executes controlled asset retirement (`PublishCapability`, `human | service` ONLY):
 * re-computes reverse lineage closure + all 7 blockers inside the `company_guard` lock,
 * blocks on incomplete/overflowed lineage, missing `CRITICAL_GUARD` override, or any non-zero blocker
 * (committing an immutable `'BLOCKED'` row + `ASSET_RETIREMENT_BLOCKED` + `'DENY'` audit),
 * or atomically retires the live target asset and records `'RETIRED'` + `ASSET_RETIRED`.
 */
export async function executeControlledAssetRetirement(
  bus: CommandBus,
  input: ExecuteControlledAssetRetirementInput,
): Promise<CommandExecutionResult<ControlledAssetRetirementResult>> {
  const requestedRetirementId =
    input.retirementId !== undefined ? assetRetirementId(input.retirementId) : null;
  const parsedRef = parseAssetRef(input.assetRef, 'assetRef');
  const assetKind = assertNonEmptyText(input.assetKind, 'assetKind').toLowerCase();
  const requestedCriticality = assertValidEnum<AssetCriticalityLevel>(
    input.criticality,
    ASSET_CRITICALITY_SET,
    'criticality',
  );
  const replacementRef =
    input.replacementRef !== undefined && input.replacementRef !== null
      ? parseAssetRef(input.replacementRef, 'replacementRef').normalizedRef
      : null;
  const reason = assertNonEmptyText(input.reason, 'reason');

  if (
    input.explicitCriticalOverrideApproval !== undefined &&
    typeof input.explicitCriticalOverrideApproval !== 'boolean'
  ) {
    throw new OpcError('VALIDATION_ERROR', 'explicitCriticalOverrideApproval must be a boolean');
  }
  const explicitOverride = input.explicitCriticalOverrideApproval === true;
  const criticalOverrideReason = normalizeOptionalOverrideReason(input.criticalOverrideReason);
  const unknownDepsCount =
    input.unknownDependenciesCount !== undefined
      ? assertNonNegativeSafeInt(input.unknownDependenciesCount, 'unknownDependenciesCount')
      : 0;

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ControlledAssetRetirementResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'asset_retirement_record',
          targetId: requestedRetirementId ?? parsedRef.normalizedRef,
          metadata: {
            action: 'execute_controlled_asset_retirement',
            assetRef: parsedRef.normalizedRef,
            assetKind,
          },
        },
        payload: {
          action: 'execute_controlled_asset_retirement',
          retirementId: requestedRetirementId,
          assetRef: parsedRef.normalizedRef,
          assetKind,
          criticality: requestedCriticality,
          replacementRef,
          reason,
          explicitCriticalOverrideApproval: explicitOverride,
          criticalOverrideReason,
          unknownDependenciesCount: unknownDepsCount,
        },
        resolveAuthContext: async (tx) =>
          await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
            tableIds: [{ table: 'opc.asset_retirement_record', id: requestedRetirementId }],
            refStrings: [parsedRef.normalizedRef, replacementRef],
          }),
        handler: async (tx) => {
          const assignedId = requestedRetirementId ?? assetRetirementId(randomUUID());

          if (requestedRetirementId !== null) {
            const dupRes = await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.asset_retirement_record WHERE id = $1',
              [assignedId],
            );
            if (dupRes.rows.length > 0) {
              throw new OpcError('CONFLICT_CAS', 'AssetRetirementRecord ID already exists', {
                retirementId: assignedId,
              });
            }
          }

          if (replacementRef !== null) {
            const replTombstone = await checkAssetRefTombstoneStatusInTx(
              tx.client,
              tx.companyId,
              replacementRef,
            );
            if (replTombstone.revoked || replTombstone.quarantined) {
              const denyReason = `Replacement reference ${replacementRef} is revoked or quarantined`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'PublishCapability',
                targetType: 'asset_retirement_record',
                targetId: assignedId,
                reason: denyReason,
                metadata: {
                  action: 'execute_controlled_asset_retirement',
                  assetRef: parsedRef.normalizedRef,
                  replacementRef,
                },
              });
              throw new OpcError('FORBIDDEN', denyReason, {
                replacementRef,
              });
            }
          }

          const { anchors, readiness } = await computeReadinessInTx(tx.client, tx.companyId, {
            assetRef: parsedRef.normalizedRef,
            assetKind,
            requestedCriticality,
            explicitCriticalOverrideApproval: explicitOverride,
            criticalOverrideReason,
            unknownDependenciesCount: unknownDepsCount,
          });

          if (readiness.decision === 'BLOCKED') {
            const insertBlocked = await tx.client.query<RawAssetRetirementRow>(
              `INSERT INTO opc.asset_retirement_record (
                 company_id, id, asset_ref, asset_kind, criticality, lineage_complete,
                 impacted_count, impact_closure_hash, blockers_json, replacement_ref,
                 decision, approver_principal_id, reason, recorded_at
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9::jsonb, $10,
                 'BLOCKED', $11, $12, $13::timestamptz
               )
               RETURNING ${ASSET_RETIREMENT_COLUMNS}`,
              [
                tx.companyId,
                assignedId,
                readiness.assetRef,
                readiness.assetKind,
                readiness.effectiveCriticality,
                readiness.lineageClosureComplete,
                readiness.impactedCount,
                readiness.impactClosureHash,
                canonicalizeJson(readiness.blockers),
                replacementRef,
                tx.actor.principalId,
                reason,
                tx.nowIso,
              ],
            );
            const baseRecord = mapAssetRetirementRow(insertBlocked.rows[0]!);

            // Persist durable DENY audit row in the same committed transaction so the immutable BLOCKED record is audited cleanly.
            await appendAuditLog(tx.client, {
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'asset_retirement_record',
              targetId: baseRecord.retirementId,
              commandReceiptId: null,
              decision: 'DENY',
              reason: `Asset retirement blocked: ${readiness.blockingReasons.join('; ')}`,
              metadata: {
                action: 'execute_controlled_asset_retirement',
                assetRef: baseRecord.assetRef,
                assetKind: baseRecord.assetKind,
                effectiveCriticality: readiness.effectiveCriticality,
                blockingReasons: readiness.blockingReasons,
                blockers: readiness.blockers,
              },
            });

            const blockedResult: ControlledAssetRetirementResult = {
              ...baseRecord,
              requestedCriticality,
              effectiveCriticality: readiness.effectiveCriticality,
              impactedRefs: readiness.impactedRefs,
              blockingReasons: readiness.blockingReasons,
              totalBlockers: readiness.totalBlockers,
              retiredTargetKind: null,
            };

            return {
              result: blockedResult,
              targetType: 'asset_retirement_record',
              targetId: baseRecord.retirementId,
              auditSummary: `Blocked controlled retirement for ${baseRecord.assetRef}: ${readiness.blockingReasons.join(', ')}`,
              events: [
                {
                  eventType: 'ASSET_RETIREMENT_BLOCKED',
                  aggregateType: 'asset_retirement_record',
                  aggregateId: baseRecord.retirementId,
                  correlationKey: baseRecord.assetRef,
                  payload: {
                    retirementId: baseRecord.retirementId,
                    assetRef: baseRecord.assetRef,
                    assetKind: baseRecord.assetKind,
                    criticality: baseRecord.criticality,
                    lineageComplete: baseRecord.lineageComplete,
                    impactedCount: baseRecord.impactedCount,
                    impactClosureHash: baseRecord.impactClosureHash,
                    blockers: baseRecord.blockers,
                    blockingReasons: readiness.blockingReasons,
                    reason: baseRecord.reason,
                  },
                },
              ],
            };
          }

          // Retire live target atomically inside transaction
          const retiredTargetKind = await retireLiveTargetAssetInTx(
            tx.client,
            tx.companyId,
            anchors,
            tx.actor.principalId,
            reason,
            tx.nowIso,
          );

          const insertRetired = await tx.client.query<RawAssetRetirementRow>(
            `INSERT INTO opc.asset_retirement_record (
               company_id, id, asset_ref, asset_kind, criticality, lineage_complete,
               impacted_count, impact_closure_hash, blockers_json, replacement_ref,
               decision, approver_principal_id, reason, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9::jsonb, $10,
               'RETIRED', $11, $12, $13::timestamptz
             )
             RETURNING ${ASSET_RETIREMENT_COLUMNS}`,
            [
              tx.companyId,
              assignedId,
              readiness.assetRef,
              readiness.assetKind,
              readiness.effectiveCriticality,
              true,
              readiness.impactedCount,
              readiness.impactClosureHash,
              canonicalizeJson(readiness.blockers),
              replacementRef,
              tx.actor.principalId,
              reason,
              tx.nowIso,
            ],
          );
          const baseRecord = mapAssetRetirementRow(insertRetired.rows[0]!);

          const retiredResult: ControlledAssetRetirementResult = {
            ...baseRecord,
            requestedCriticality,
            effectiveCriticality: readiness.effectiveCriticality,
            impactedRefs: readiness.impactedRefs,
            blockingReasons: [],
            totalBlockers: 0,
            retiredTargetKind,
          };

          return {
            result: retiredResult,
            targetType: 'asset_retirement_record',
            targetId: baseRecord.retirementId,
            auditSummary: `Retired asset ${baseRecord.assetRef} (${baseRecord.criticality})`,
            events: [
              {
                eventType: 'ASSET_RETIRED',
                aggregateType: 'asset_retirement_record',
                aggregateId: baseRecord.retirementId,
                correlationKey: baseRecord.assetRef,
                payload: {
                  retirementId: baseRecord.retirementId,
                  assetRef: baseRecord.assetRef,
                  assetKind: baseRecord.assetKind,
                  criticality: baseRecord.criticality,
                  lineageComplete: baseRecord.lineageComplete,
                  impactedCount: baseRecord.impactedCount,
                  impactClosureHash: baseRecord.impactClosureHash,
                  replacementRef: baseRecord.replacementRef,
                  retiredTargetKind,
                  reason: baseRecord.reason,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'asset_retirement_record',
          targetId: requestedRetirementId ?? parsedRef.normalizedRef,
          reason: error.message,
          metadata: {
            action: 'execute_controlled_asset_retirement',
            assetRef: parsedRef.normalizedRef,
            assetKind,
          },
        };
      }
      return null;
    },
  );
}

/**
 * Restores a prior asset version (`PublishCapability`, `human | service` ONLY) without ever
 * resurrecting revoked or quarantined tombstones (`opc.memory_revocation`, `opc.memory_head`,
 * `opc.capability_version`, `opc.capability_head`, or `opc.asset_retirement_record`).
 */
export async function restorePriorAssetVersion(
  bus: CommandBus,
  input: RestorePriorAssetVersionInput,
): Promise<CommandExecutionResult<RestorePriorAssetVersionResult>> {
  const requestedRetirementId =
    input.retirementId !== undefined ? assetRetirementId(input.retirementId) : null;
  const parsedAssetRef = parseAssetRef(input.assetRef, 'assetRef');
  const assetKind = assertNonEmptyText(input.assetKind, 'assetKind').toLowerCase();
  const parsedPriorRef = parseAssetRef(input.priorRef, 'priorRef');
  if (
    input.approvedReplacementReleaseRef !== null &&
    typeof input.approvedReplacementReleaseRef !== 'string'
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'approvedReplacementReleaseRef must be a string or null',
    );
  }
  const rawReplacement = input.approvedReplacementReleaseRef;
  const normalizedReplacement =
    rawReplacement !== null && rawReplacement.trim().length > 0
      ? parseAssetRef(rawReplacement, 'approvedReplacementReleaseRef').normalizedRef
      : rawReplacement;
  const reason = assertNonEmptyText(input.reason, 'reason');
  const requestedCriticality =
    input.criticality !== undefined
      ? assertValidEnum<AssetCriticalityLevel>(
          input.criticality,
          ASSET_CRITICALITY_SET,
          'criticality',
        )
      : 'STANDARD';

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<RestorePriorAssetVersionResult>({
        command: 'PublishCapability',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        deniedAuditTarget: {
          targetType: 'asset_retirement_record',
          targetId: requestedRetirementId ?? parsedAssetRef.normalizedRef,
          metadata: {
            action: 'restore_prior_asset_version',
            assetRef: parsedAssetRef.normalizedRef,
            priorRef: parsedPriorRef.normalizedRef,
            approvedReplacementReleaseRef: normalizedReplacement,
          },
        },
        payload: {
          action: 'restore_prior_asset_version',
          retirementId: requestedRetirementId,
          assetRef: parsedAssetRef.normalizedRef,
          assetKind,
          priorRef: parsedPriorRef.normalizedRef,
          approvedReplacementReleaseRef: normalizedReplacement,
          criticality: requestedCriticality,
          reason,
        },
        resolveAuthContext: async (tx) =>
          await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
            tableIds: [{ table: 'opc.asset_retirement_record', id: requestedRetirementId }],
            refStrings: [parsedAssetRef.normalizedRef, parsedPriorRef.normalizedRef, normalizedReplacement],
          }),
        handler: async (tx) => {
          const assignedId = requestedRetirementId ?? assetRetirementId(randomUUID());

          if (requestedRetirementId !== null) {
            const dupRes = await tx.client.query<{ readonly id: string }>(
              'SELECT id FROM opc.asset_retirement_record WHERE id = $1',
              [assignedId],
            );
            if (dupRes.rows.length > 0) {
              throw new OpcError('CONFLICT_CAS', 'AssetRetirementRecord ID already exists', {
                retirementId: assignedId,
              });
            }
          }

          const priorTombstone = await checkAssetRefTombstoneStatusInTx(
            tx.client,
            tx.companyId,
            parsedPriorRef.normalizedRef,
          );

          const safety = evaluateAssetRollbackSafety({
            targetRef: parsedPriorRef.normalizedRef,
            targetRevoked: priorTombstone.revoked,
            targetQuarantined: priorTombstone.quarantined,
            approvedReplacementReleaseRef: normalizedReplacement,
          });

          if (!safety.allowed) {
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'asset_retirement_record',
              targetId: assignedId,
              reason: safety.reason,
              metadata: {
                action: 'restore_prior_asset_version',
                assetRef: parsedAssetRef.normalizedRef,
                priorRef: parsedPriorRef.normalizedRef,
                targetRevoked: priorTombstone.revoked,
                targetQuarantined: priorTombstone.quarantined,
                approvedReplacementReleaseRef: normalizedReplacement,
              },
            });
            throw new OpcError('FORBIDDEN', `Rollback denied: ${safety.reason}`, {
              assetRef: parsedAssetRef.normalizedRef,
              priorRef: parsedPriorRef.normalizedRef,
              reason: safety.reason,
            });
          }

          const approvedReplacement = normalizedReplacement!;
          const replacementTombstone = await checkAssetRefTombstoneStatusInTx(
            tx.client,
            tx.companyId,
            approvedReplacement,
          );
          if (replacementTombstone.revoked || replacementTombstone.quarantined) {
            const denyReason = 'cannot_use_revoked_or_quarantined_replacement_release';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'PublishCapability',
              targetType: 'asset_retirement_record',
              targetId: assignedId,
              reason: denyReason,
              metadata: {
                action: 'restore_prior_asset_version',
                assetRef: parsedAssetRef.normalizedRef,
                priorRef: parsedPriorRef.normalizedRef,
                approvedReplacementReleaseRef: approvedReplacement,
                replacementRevoked: replacementTombstone.revoked,
                replacementQuarantined: replacementTombstone.quarantined,
              },
            });
            throw new OpcError('FORBIDDEN', `Rollback denied: ${denyReason}`, {
              assetRef: parsedAssetRef.normalizedRef,
              approvedReplacementReleaseRef: approvedReplacement,
              reason: denyReason,
            });
          }

          const anchors = await resolveAssetAnchorsInTx(
            tx.client,
            tx.companyId,
            parsedAssetRef.normalizedRef,
            assetKind,
          );
          const closure = await computeReverseLineageClosureInTx(tx.client, tx.companyId, anchors);
          const effectiveCriticality = await computeEffectiveCriticalityInTx(
            tx.client,
            tx.companyId,
            requestedCriticality,
            anchors.selfRefs,
          );

          const zeroBlockers: AssetRetirementBlockers = {
            activeConsumers: 0,
            unresolvedEffects: 0,
            openObligations: 0,
            unreleasedResources: 0,
            unsettledCosts: 0,
            untransferredResponsibilities: 0,
            unknownDependencies: 0,
          };

          const insertRes = await tx.client.query<RawAssetRetirementRow>(
            `INSERT INTO opc.asset_retirement_record (
               company_id, id, asset_ref, asset_kind, criticality, lineage_complete,
               impacted_count, impact_closure_hash, blockers_json, replacement_ref,
               decision, approver_principal_id, reason, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9::jsonb, $10,
               'RESTORED_PRIOR', $11, $12, $13::timestamptz
             )
             RETURNING ${ASSET_RETIREMENT_COLUMNS}`,
            [
              tx.companyId,
              assignedId,
              parsedAssetRef.normalizedRef,
              assetKind,
              effectiveCriticality,
              closure.lineageClosureComplete,
              closure.impactedCount,
              closure.impactClosureHash,
              canonicalizeJson(zeroBlockers),
              approvedReplacement,
              tx.actor.principalId,
              reason,
              tx.nowIso,
            ],
          );

          const baseRecord = mapAssetRetirementRow(insertRes.rows[0]!);
          const result: RestorePriorAssetVersionResult = {
            ...baseRecord,
            priorRef: parsedPriorRef.normalizedRef,
            approvedReplacementReleaseRef: approvedReplacement,
          };

          return {
            result,
            targetType: 'asset_retirement_record',
            targetId: baseRecord.retirementId,
            auditSummary: `Restored prior release for ${baseRecord.assetRef} via approved replacement ${approvedReplacement}`,
            events: [
              {
                eventType: 'ASSET_RESTORED_PRIOR',
                aggregateType: 'asset_retirement_record',
                aggregateId: baseRecord.retirementId,
                correlationKey: baseRecord.assetRef,
                payload: {
                  retirementId: baseRecord.retirementId,
                  assetRef: baseRecord.assetRef,
                  assetKind: baseRecord.assetKind,
                  priorRef: result.priorRef,
                  approvedReplacementReleaseRef: approvedReplacement,
                  criticality: baseRecord.criticality,
                  impactClosureHash: baseRecord.impactClosureHash,
                  reason: baseRecord.reason,
                },
              },
            ],
          };
        },
      }),
    bus,
    (error) => {
      if (error instanceof OpcError && error.code === 'FORBIDDEN') {
        return {
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'PublishCapability',
          targetType: 'asset_retirement_record',
          targetId: requestedRetirementId ?? parsedAssetRef.normalizedRef,
          reason: error.message,
          metadata: {
            action: 'restore_prior_asset_version',
            assetRef: parsedAssetRef.normalizedRef,
            priorRef: parsedPriorRef.normalizedRef,
            approvedReplacementReleaseRef: normalizedReplacement,
          },
        };
      }
      return null;
    },
  );
}

/**
 * Alias of `restorePriorAssetVersion` matching plan summary terminology.
 */
export const restorePriorVersionOnFailure = restorePriorAssetVersion;

/**
 * Lists immutable `opc.asset_retirement_record` entries for a company (`QueryAuthorizedView`).
 */
export async function listAssetRetirements(
  bus: CommandBus,
  input: ListAssetRetirementsInput,
): Promise<CommandExecutionResult<readonly AssetRetirementRecord[]>> {
  const assetRefFilter =
    input.assetRef !== undefined ? parseAssetRef(input.assetRef, 'assetRef').normalizedRef : null;
  const decisionFilter =
    input.decision !== undefined
      ? assertValidEnum<AssetRetirementDecision>(
          input.decision,
          ASSET_RETIREMENT_DECISION_SET,
          'decision',
        )
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly AssetRetirementRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListAssetRetirements',
      assetRef: assetRefFilter,
      decision: decisionFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      assetRefFilter !== null
        ? await collectAssetNestedCompanyContext(tx.client, tx.companyId, {
            refStrings: [assetRefFilter],
          })
        : {},
    handler: async (tx) => {
      const params: unknown[] = [tx.companyId, limit];
      const clauses: string[] = [];
      if (assetRefFilter !== null) {
        params.push(assetRefFilter);
        clauses.push(`asset_ref = $${params.length}`);
      }
      if (decisionFilter !== null) {
        params.push(decisionFilter);
        clauses.push(`decision = $${params.length}`);
      }
      const extraWhere = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';

      const res = await tx.client.query<RawAssetRetirementRow>(
        `SELECT ${ASSET_RETIREMENT_COLUMNS}
         FROM opc.asset_retirement_record
         WHERE company_id = $1 ${extraWhere}
         ORDER BY recorded_at DESC, id DESC
         LIMIT $2`,
        params,
      );
      const records = res.rows.map(mapAssetRetirementRow);

      return {
        result: records,
        targetType: 'asset_retirement_record',
        targetId: tx.companyId,
        auditSummary: `Listed ${records.length} asset retirement record(s)`,
      };
    },
  });
}
