import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_RRF_K,
  EVALUATION_VERDICTS,
  EXPERIMENT_STATUSES,
  assertExperimentStatusTransition,
  evaluateAbcExperimentEconomics,
  fuseHybridRrf,
  type AbcArmEconomicsInput,
  type AbcArmEconomicsSummary,
  type AbcEconomicsReport,
  type AbcVariantComparison,
  type EvaluationVerdict,
  type ExperimentArmRole,
  type ExperimentStatus,
} from '@opc/domain';
import {
  HOLDOUT_NEWS_BATCH_V1,
  buildSafeTsQueryString,
  formatPgVectorLiteral,
  normalizeBilingualLexicalText,
  type EmbeddingProviderPort,
  type LocalArtifactStore,
  type SandboxRunnerPort,
} from '@opc/gateway';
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
  type DeniedAuditEntry,
  type LockedCommandTx,
  type PartialAuthContextOverrides,
  type TrustedActorSnapshot,
} from '@opc/kernel';
import {
  MAX_CANONICAL_JSON_DEPTH,
  OpcError,
  canonicalizeJson,
  capabilityId,
  companyId,
  computeCommandDigest,
  executionExperienceId,
  experimentId,
  manifestId,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  principalId,
  taskId,
  variantId,
  type CapabilityId,
  type CompanyId,
  type ExecutionExperienceId,
  type ExperimentId,
  type ManifestId,
  type MicroUsd,
  type OrgId,
  type PrincipalId,
  type TaskId,
  type VariantId,
} from '@opc/shared';
import type { PoolClient } from 'pg';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const PG_INT4_MAX = 2_147_483_647;
const MAX_SANITIZE_NODES = 10_000;

const SECRET_KEY_PATTERN =
  /(secret|token|password|passwd|credential|dsn|bearer|cookie|auth|jwt|hmac|pem|passphrase|pgpass|connection[_-]?string|database[_-]?url|postgres[_-]?url|redis[_-]?url|mongo[_-]?uri)/i;
const SECRET_PREFIXED_KEY_PATTERN =
  /^key$|(?:api|private|access|secret|signing|encryption|master|session|ssh|auth|jwt|kms|tls|ssl)[_-]?key/i;
const SECRET_ENV_PREFIX_PATTERN =
  /(?:^|_)(?:ssh|aws|gcp|azure|openai|anthropic|gemini|oauth|session)_/i;
const SECRET_SUFFIX_PATTERN = /(?:^|[_-])(?:proxy|cert)$/i;
const SECRET_CAMEL_SUFFIX_PATTERN = /(?:Proxy|Cert)$/;
const SECRET_CAMEL_SSH_PATTERN = /^ssh(?:[A-Z]|$)/;
const SECRET_PG_ENV_PATTERN = /^PG[A-Z0-9_]*$/;

const PEM_PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_LINE_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const CREDENTIALED_URI_PATTERN =
  /(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|https?|amqp):\/\/[^\s:@]+:[^\s@]+@[^\s]+/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{3,}/gi;
const BASIC_TOKEN_PATTERN = /\bBasic\s+[A-Za-z0-9._~+/=-]{6,}/g;
const KNOWN_TOKEN_PREFIX_PATTERN =
  /\b(?:opc_tok_[a-zA-Z0-9_-]+|sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|AKIA[0-9A-Z]{16})\b/g;
const INLINE_SECRET_ASSIGNMENT_PATTERN =
  /\b(?:PGPASSWORD|PGPASS|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|DATABASE_URL|POSTGRES_URL|REDIS_URL|MONGO_URI|CONNECTION_STRING|API_KEY|SECRET_KEY|PRIVATE_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|BEARER_TOKEN|CLIENT_SECRET|PASSWORD|PASSWD|PASSPHRASE|JWT_SECRET|HMAC_SECRET|MASTER_KEY|ENCRYPTION_KEY|SIGNING_KEY|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|FTP_PROXY)\s*=\s*[^\s,;]+/gi;

const PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const OUTCOME_KIND_SET: ReadonlySet<string> = new Set(['SUCCESS', 'FAILURE']);
const EXPERIMENT_ARM_ROLE_SET: ReadonlySet<string> = new Set(['BASELINE', 'VARIANT']);
const EXPERIMENT_STATUS_SET: ReadonlySet<string> = new Set(EXPERIMENT_STATUSES);
const EVALUATION_VERDICT_SET: ReadonlySet<string> = new Set(EVALUATION_VERDICTS);

export type ExecutionOutcomeKind = 'SUCCESS' | 'FAILURE';

export interface ExecutionExperienceView {
  readonly experienceId: ExecutionExperienceId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId | null;
  readonly taskId: TaskId | null;
  readonly capabilityId: CapabilityId | null;
  readonly capabilityVersionId: string | null;
  readonly manifestId: ManifestId | null;
  readonly scopeRef: string;
  readonly purpose: string;
  readonly rightsRef: string;
  readonly outcomeKind: ExecutionOutcomeKind;
  readonly advisoryOnly: true;
  readonly isFailureWarning: boolean;
  readonly summaryText: string;
  readonly sanitizedPayload: Record<string, unknown>;
  readonly costMicroUsd: string;
  readonly durationMs: number;
  readonly embeddingIndexVersion: string;
  readonly createdByPrincipalId: PrincipalId;
  readonly createdAtIso: string;
}

export interface ExecutionExperienceHit {
  readonly experienceId: ExecutionExperienceId;
  readonly companyId: CompanyId;
  readonly orgId: OrgId | null;
  readonly taskId: TaskId | null;
  readonly capabilityId: CapabilityId | null;
  readonly capabilityVersionId: string | null;
  readonly manifestId: ManifestId | null;
  readonly scopeRef: string;
  readonly purpose: string;
  readonly rightsRef: string;
  readonly outcomeKind: ExecutionOutcomeKind;
  readonly advisoryOnly: true;
  readonly isFailureWarning: boolean;
  readonly summaryText: string;
  readonly sanitizedPayload: Record<string, unknown>;
  readonly costMicroUsd: MicroUsd;
  readonly durationMs: number;
  readonly embeddingIndexVersion: string;
  readonly createdByPrincipalId: PrincipalId;
  readonly createdAtIso: string;
  readonly rank: number;
  readonly denseRank: number | null;
  readonly lexicalRank: number | null;
  readonly denseDistance: number | null;
  readonly lexicalScore: number | null;
  readonly rrfScoreNum: string;
  readonly rrfScoreDen: string;
  readonly rrfScore: number;
}

export interface RecordExecutionExperienceInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly orgId?: OrgId | null;
  readonly taskId?: TaskId | null;
  readonly capabilityId?: CapabilityId | null;
  readonly capabilityVersionId?: string | null;
  readonly manifestId?: ManifestId | null;
  readonly scopeRef: string;
  readonly purpose: string;
  readonly rightsRef: string;
  readonly outcomeKind: ExecutionOutcomeKind;
  readonly summaryText: string;
  readonly sanitizedPayload?: Record<string, unknown>;
  readonly costMicroUsd: MicroUsd;
  readonly durationMs: number;
}

export interface RetrieveExecutionExperiencesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly queryText: string;
  readonly scopeRef?: string;
  readonly purpose?: string;
  readonly rightsRef?: string;
  readonly outcomeKind?: ExecutionOutcomeKind;
  readonly capabilityId?: CapabilityId;
  readonly limit?: number;
  readonly candidateLimit?: number;
  readonly rrfK?: number | undefined;
}

export interface RetrieveExecutionExperiencesResult {
  readonly queryText: string;
  readonly indexVersion: string;
  readonly hits: readonly ExecutionExperienceHit[];
}

export interface ExperimentView {
  readonly experimentId: ExperimentId;
  readonly companyId: CompanyId;
  readonly name: string;
  readonly status: ExperimentStatus;
  readonly protocolHash: string;
  readonly datasetRef: string;
  readonly holdoutHash: string;
  readonly rubricHash: string;
  readonly maxAllowedRegressionBps: number;
  readonly amortizationRuns: number;
  readonly createdByPrincipalId: PrincipalId;
  readonly version: number;
  readonly createdAtIso: string;
  readonly updatedAtIso: string;
}

export interface ExperimentListEntryView extends ExperimentView {
  readonly variantCount: number;
  readonly assignmentCount: number;
  readonly latestOutcomeCount: number;
}

export interface ExperimentVariantView {
  readonly variantId: VariantId;
  readonly companyId: CompanyId;
  readonly experimentId: ExperimentId;
  readonly armCode: string;
  readonly role: ExperimentArmRole;
  readonly namespaceKey: string;
  readonly capabilityId: CapabilityId | null;
  readonly capabilityVersionId: string | null;
  readonly rdCostMicroUsd: string;
  readonly maintenanceCostMicroUsd: string;
  readonly createdAtIso: string;
}

export interface ExperimentVariantDetailView extends ExperimentVariantView {
  readonly assignmentCount: number;
  readonly latestOutcomeCount: number;
  readonly missingOutcomeCount: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly unknownCount: number;
}

export interface ExperimentAssignmentView {
  readonly assignmentId: string;
  readonly companyId: CompanyId;
  readonly experimentId: ExperimentId;
  readonly variantId: VariantId;
  readonly armCode: string;
  readonly namespaceKey: string;
  readonly sampleKey: string;
  readonly createdAtIso: string;
}

export interface ExperimentOutputEvaluatorPort {
  evaluateOutput(req: {
    readonly companyId: CompanyId;
    readonly experimentId: ExperimentId;
    readonly variantId: VariantId;
    readonly assignmentId: string;
    readonly armCode: string;
    readonly sampleKey: string;
    readonly outputBytes: Uint8Array | string;
    readonly outputSha256: string;
    readonly timedOut: boolean;
    readonly exitCode: number;
  }): Promise<EvaluationVerdict> | EvaluationVerdict;
}

export interface ExperimentArmRunnerPort {
  executeArm(req: {
    readonly companyId: CompanyId;
    readonly experimentId: ExperimentId;
    readonly variantId: VariantId;
    readonly assignmentId: string;
    readonly armCode: string;
    readonly namespaceKey: string;
    readonly datasetRef: string;
    readonly holdoutHash: string;
    readonly rubricHash: string;
    readonly sampleKey: string;
    readonly sampleInput: Record<string, unknown>;
    readonly pinnedCapabilityVersionId: string | null;
    readonly capabilityArtifactRef: string | null;
    readonly capabilityContentHash: string | null;
    readonly capabilitySpec: Record<string, unknown> | null;
  }): Promise<{
    readonly outputBytes: Uint8Array | string;
    readonly evaluatedVerdict?: EvaluationVerdict;
    readonly exitCode?: number;
    readonly timedOut?: boolean;
    readonly directInferenceMicroUsd?: MicroUsd;
    readonly embeddingMicroUsd?: MicroUsd;
    readonly toolSandboxMicroUsd?: MicroUsd;
    readonly retryFailureMicroUsd?: MicroUsd;
    readonly verificationMicroUsd?: MicroUsd;
    readonly durationMs?: number;
  }>;
}

export interface ExecuteExperimentAssignmentDeps {
  readonly armRunner?: ExperimentArmRunnerPort;
  readonly sandboxRunner?: SandboxRunnerPort;
  readonly artifactStore?: LocalArtifactStore;
  readonly outputEvaluator?: ExperimentOutputEvaluatorPort;
  readonly expectedOutputSha256BySampleKey?: Readonly<Record<string, string>>;
  readonly sampleInputResolver?: (req: {
    readonly companyId: CompanyId;
    readonly experimentId: ExperimentId;
    readonly variantId: VariantId;
    readonly assignmentId: string;
    readonly datasetRef: string;
    readonly holdoutHash: string;
    readonly rubricHash: string;
    readonly sampleKey: string;
    readonly namespaceKey: string;
  }) => Promise<Record<string, unknown>> | Record<string, unknown>;
  readonly measureSandboxCostMicroUsd?: (metrics: {
    readonly durationMs: number;
    readonly scriptBytes: number;
    readonly outputBytes: number;
    readonly timedOut: boolean;
    readonly exitCode: number;
  }) => MicroUsd;
}

export interface ExecuteExperimentAssignmentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly experimentId: ExperimentId;
  readonly assignmentId: string;
  readonly timeoutMs?: number;
  readonly providerAccountId?: string | null | undefined;
  readonly providerVersionTag?: string | null | undefined;
  readonly profileKey?: string | null | undefined;
  readonly domain?: string | null | undefined;
  readonly targetReleaseHash?: string | null | undefined;
  readonly proposalId?: string | null | undefined;
  readonly scopeRef?: string | null | undefined;
  readonly workloadUnitKey?: string | null | undefined;
}

export type ExecuteExperimentArmInput = ExecuteExperimentAssignmentInput;

export interface ExperimentArmExecutionView {
  readonly executionId: string;
  readonly companyId: CompanyId;
  readonly experimentId: ExperimentId;
  readonly variantId: VariantId;
  readonly assignmentId: string;
  readonly armCode: string;
  readonly namespaceKey: string;
  readonly pinnedCapabilityVersionId: string | null;
  readonly sampleKey: string;
  readonly outputSha256: string;
  readonly evaluatedVerdict: EvaluationVerdict;
  readonly directInferenceMicroUsd: string;
  readonly embeddingMicroUsd: string;
  readonly toolSandboxMicroUsd: string;
  readonly retryFailureMicroUsd: string;
  readonly verificationMicroUsd: string;
  readonly durationMs: number;
  readonly executedByPrincipalId: PrincipalId;
  readonly executionDigest: string;
  readonly recordedAtIso: string;
  readonly providerAccountId: string | null;
  readonly providerVersionTag: string | null;
  readonly profileKey: string | null;
  readonly domain: string | null;
  readonly targetReleaseHash: string | null;
  readonly proposalId: string | null;
  readonly scopeRef: string | null;
  readonly workloadUnitKey: string | null;
}

export type ExperimentArmExecutionRecord = ExperimentArmExecutionView;

export interface ExperimentOutcomeView {
  readonly outcomeId: string;
  readonly companyId: CompanyId;
  readonly experimentId: ExperimentId;
  readonly variantId: VariantId;
  readonly assignmentId: string;
  readonly executionId: string | null;
  readonly revision: number;
  readonly verdict: EvaluationVerdict;
  readonly outputSha256: string | null;
  readonly directInferenceMicroUsd: string;
  readonly embeddingMicroUsd: string;
  readonly toolSandboxMicroUsd: string;
  readonly retryFailureMicroUsd: string;
  readonly verificationMicroUsd: string;
  readonly durationMs: number;
  readonly humanMinutes: number;
  readonly evidenceRef: string | null;
  readonly recordedByPrincipalId: PrincipalId;
  readonly createdAtIso: string;
}

export interface CreateExperimentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly name: string;
  readonly protocolHash: string;
  readonly datasetRef: string;
  readonly holdoutHash: string;
  readonly rubricHash: string;
  readonly maxAllowedRegressionBps?: number;
  readonly amortizationRuns?: number;
}

export interface RegisterExperimentVariantInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly experimentId: ExperimentId;
  readonly armCode: string;
  readonly role: ExperimentArmRole;
  readonly namespaceKey: string;
  readonly capabilityId?: CapabilityId | null;
  readonly capabilityVersionId?: string | null;
  readonly rdCostMicroUsd?: MicroUsd;
  readonly maintenanceCostMicroUsd?: MicroUsd;
}

export interface AssignExperimentSamplesInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly experimentId: ExperimentId;
  readonly sampleKeys: readonly string[];
}

export interface AssignExperimentSamplesResult {
  readonly experiment: ExperimentView;
  readonly assignments: readonly ExperimentAssignmentView[];
}

export interface RecordExperimentOutcomeInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly experimentId: ExperimentId;
  readonly variantId: VariantId;
  readonly assignmentId: string;
  readonly executionId: string;
  readonly namespaceKey: string;
  readonly verdict: EvaluationVerdict;
  readonly outputSha256?: string | null;
  readonly directInferenceMicroUsd?: MicroUsd;
  readonly embeddingMicroUsd?: MicroUsd;
  readonly toolSandboxMicroUsd?: MicroUsd;
  readonly retryFailureMicroUsd?: MicroUsd;
  readonly verificationMicroUsd?: MicroUsd;
  readonly durationMs?: number;
  readonly humanMinutes?: number;
  readonly evidenceRef?: string | null;
}

export interface CompleteExperimentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly experimentId: ExperimentId;
  readonly targetStatus?: 'COMPLETED' | 'ABORTED';
  readonly reason?: string;
}

export interface EvaluateExperimentReportInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly experimentId: ExperimentId;
}

export interface ExperimentArmAuditDetail {
  readonly armCode: string;
  readonly variantId: VariantId;
  readonly namespaceKey: string;
  readonly totalHumanMinutes: number;
  readonly recordedOutcomesCount: number;
  readonly missingOutcomesCount: number;
  readonly unverifiedLegacyCount: number;
}

export interface ExperimentReportResult {
  readonly experiment: ExperimentView;
  readonly aborted: boolean;
  readonly unverifiedLegacyCount: number;
  readonly variants: readonly ExperimentVariantView[];
  readonly assignmentCountPerArm: number;
  readonly totalAssignments: number;
  readonly baseline: AbcArmEconomicsSummary;
  readonly arms: readonly AbcArmEconomicsSummary[];
  readonly comparisons: readonly AbcVariantComparison[];
  readonly maxAllowedRegressionBps: number;
  readonly economics: AbcEconomicsReport;
  readonly armDetails: readonly ExperimentArmAuditDetail[];
}

export interface ListExperimentsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly status?: ExperimentStatus;
  readonly limit?: number;
}

export interface GetExperimentInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly experimentId: ExperimentId;
}

export interface GetExperimentResult {
  readonly experiment: ExperimentView;
  readonly variants: readonly ExperimentVariantDetailView[];
  readonly totalAssignments: number;
  readonly totalLatestOutcomes: number;
}

interface RawExecutionExperienceRow {
  readonly company_id: string;
  readonly id: string;
  readonly org_id: string | null;
  readonly task_id: string | null;
  readonly capability_id: string | null;
  readonly capability_version_id: string | null;
  readonly manifest_id: string | null;
  readonly scope_ref: string;
  readonly purpose: string;
  readonly rights_ref: string;
  readonly outcome_kind: ExecutionOutcomeKind;
  readonly summary_text: string;
  readonly sanitized_payload_json: unknown;
  readonly cost_micro_usd: string | number;
  readonly duration_ms: string | number;
  readonly embedding_index_version: string;
  readonly created_by_principal_id: string;
  readonly created_at: Date | string;
}

interface RawExperimentRow {
  readonly company_id: string;
  readonly id: string;
  readonly name: string;
  readonly status: ExperimentStatus;
  readonly protocol_hash: string;
  readonly dataset_ref: string;
  readonly holdout_hash: string;
  readonly rubric_hash: string;
  readonly max_allowed_regression_bps: string | number;
  readonly amortization_runs: string | number;
  readonly created_by_principal_id: string;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawExperimentListRow extends RawExperimentRow {
  readonly variant_count: string | number;
  readonly assignment_count: string | number;
  readonly latest_outcome_count: string | number;
}

interface RawExperimentVariantRow {
  readonly company_id: string;
  readonly id: string;
  readonly experiment_id: string;
  readonly arm_code: string;
  readonly role: ExperimentArmRole;
  readonly namespace_key: string;
  readonly capability_id: string | null;
  readonly capability_version_id: string | null;
  readonly rd_cost_micro_usd: string | number;
  readonly maintenance_cost_micro_usd: string | number;
  readonly created_at: Date | string;
}

interface RawExperimentAssignmentRow {
  readonly company_id: string;
  readonly id: string;
  readonly experiment_id: string;
  readonly variant_id: string;
  readonly sample_key: string;
  readonly created_at: Date | string;
}

interface RawExperimentArmExecutionRow {
  readonly id: string;
  readonly company_id: string;
  readonly experiment_id: string;
  readonly variant_id: string;
  readonly assignment_id: string;
  readonly namespace_key: string;
  readonly pinned_capability_version_id: string | null;
  readonly output_sha256: string;
  readonly evaluated_verdict: EvaluationVerdict;
  readonly direct_inference_micro_usd: string | number;
  readonly embedding_micro_usd: string | number;
  readonly tool_sandbox_micro_usd: string | number;
  readonly retry_failure_micro_usd: string | number;
  readonly verification_micro_usd: string | number;
  readonly duration_ms: string | number;
  readonly executed_by_principal_id: string;
  readonly execution_digest: string;
  readonly recorded_at: Date | string;
  readonly provider_account_id: string | null;
  readonly provider_version_tag: string | null;
  readonly profile_key: string | null;
  readonly domain: string | null;
  readonly target_release_hash: string | null;
  readonly proposal_id: string | null;
  readonly scope_ref: string | null;
  readonly workload_unit_key: string | null;
}

interface RawExperimentOutcomeRow {
  readonly company_id: string;
  readonly id: string;
  readonly experiment_id: string;
  readonly variant_id: string;
  readonly assignment_id: string;
  readonly execution_id: string | null;
  readonly revision: string | number;
  readonly verdict: EvaluationVerdict;
  readonly output_sha256: string | null;
  readonly direct_inference_micro_usd: string | number;
  readonly embedding_micro_usd: string | number;
  readonly tool_sandbox_micro_usd: string | number;
  readonly retry_failure_micro_usd: string | number;
  readonly verification_micro_usd: string | number;
  readonly duration_ms: string | number;
  readonly human_minutes: string | number;
  readonly evidence_ref: string | null;
  readonly recorded_by_principal_id: string;
  readonly created_at: Date | string;
}

const EXPERIMENT_COLUMNS = `
  company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash,
  max_allowed_regression_bps, amortization_runs, created_by_principal_id, version,
  created_at, updated_at
`;

const EXPERIMENT_VARIANT_COLUMNS = `
  company_id, id, experiment_id, arm_code, role, namespace_key,
  capability_id, capability_version_id, rd_cost_micro_usd, maintenance_cost_micro_usd,
  created_at
`;

const EXPERIMENT_ARM_EXECUTION_COLUMNS = `
  id, company_id, experiment_id, variant_id, assignment_id, namespace_key,
  pinned_capability_version_id, output_sha256, evaluated_verdict, direct_inference_micro_usd,
  embedding_micro_usd, tool_sandbox_micro_usd, retry_failure_micro_usd,
  verification_micro_usd, duration_ms, executed_by_principal_id,
  execution_digest, recorded_at,
  provider_account_id, provider_version_tag, profile_key, domain,
  target_release_hash, proposal_id, scope_ref, workload_unit_key
`;

const EXPERIMENT_OUTCOME_COLUMNS = `
  company_id, id, experiment_id, variant_id, assignment_id, execution_id, revision, verdict,
  output_sha256, direct_inference_micro_usd, embedding_micro_usd, tool_sandbox_micro_usd,
  retry_failure_micro_usd, verification_micro_usd, duration_ms, human_minutes,
  evidence_ref, recorded_by_principal_id, created_at
`;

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

function assertMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return nonNegativeMicroUsd(value);
}

function parseLimit(
  value: number | undefined,
  defaultLimit: number,
  maxLimit: number,
  field = 'limit',
): number {
  if (value === undefined) {
    return defaultLimit;
  }
  const valid = assertPositiveSafeInt(value, field);
  if (valid > maxLimit) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds maximum (${maxLimit})`, {
      field,
      limit: valid,
      maxLimit,
    });
  }
  return valid;
}

function assertPgPositiveInt32(value: number, field: string): number {
  const valid = assertPositiveSafeInt(value, field);
  if (valid > PG_INT4_MAX) {
    throw new OpcError('VALIDATION_ERROR', `${field} exceeds 32-bit integer maximum`, {
      field,
      value,
    });
  }
  return valid;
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

function isSecretKey(key: string): boolean {
  return (
    SECRET_KEY_PATTERN.test(key) ||
    SECRET_PREFIXED_KEY_PATTERN.test(key) ||
    SECRET_ENV_PREFIX_PATTERN.test(key) ||
    SECRET_SUFFIX_PATTERN.test(key) ||
    SECRET_CAMEL_SUFFIX_PATTERN.test(key) ||
    SECRET_CAMEL_SSH_PATTERN.test(key) ||
    SECRET_PG_ENV_PATTERN.test(key)
  );
}

/**
 * Deterministically redacts embedded secret literals (Bearer/Basic tokens, credentialed URIs,
 * PEM private key blocks/headers, known token prefixes, and inline secret `KEY=value` assignments)
 * with `'[REDACTED]'` so raw credentials are never persisted in summary text or payload strings.
 */
export function redactSecretLiterals(text: string): string {
  return text
    .replace(PEM_PRIVATE_KEY_BLOCK_PATTERN, '[REDACTED]')
    .replace(PEM_PRIVATE_KEY_LINE_PATTERN, '[REDACTED]')
    .replace(CREDENTIALED_URI_PATTERN, '[REDACTED]')
    .replace(BEARER_TOKEN_PATTERN, '[REDACTED]')
    .replace(BASIC_TOKEN_PATTERN, '[REDACTED]')
    .replace(KNOWN_TOKEN_PREFIX_PATTERN, '[REDACTED]')
    .replace(INLINE_SECRET_ASSIGNMENT_PATTERN, '[REDACTED]');
}

interface SanitizeContext {
  readonly ancestors: WeakSet<object>;
  visitedNodes: number;
}

function sanitizePayloadValue(value: unknown, depth: number, ctx: SanitizeContext): unknown {
  if (depth > MAX_CANONICAL_JSON_DEPTH) {
    throw new OpcError('VALIDATION_ERROR', 'Maximum sanitizedPayload recursion depth exceeded', {
      maxDepth: MAX_CANONICAL_JSON_DEPTH,
    });
  }
  if (typeof value === 'string') {
    return redactSecretLiterals(value);
  }
  if (value === null || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new OpcError('VALIDATION_ERROR', 'sanitizedPayload cannot contain non-finite numbers');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Unsupported value type "${typeof value}" in sanitizedPayload`,
    );
  }

  if (ctx.ancestors.has(value)) {
    throw new OpcError('VALIDATION_ERROR', 'sanitizedPayload cannot contain cyclic references');
  }
  ctx.visitedNodes += 1;
  if (ctx.visitedNodes > MAX_SANITIZE_NODES) {
    throw new OpcError('VALIDATION_ERROR', 'sanitizedPayload exceeds maximum node count', {
      maxNodes: MAX_SANITIZE_NODES,
    });
  }

  ctx.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (!Object.hasOwn(value, i)) {
          throw new OpcError('VALIDATION_ERROR', 'sanitizedPayload cannot contain sparse arrays');
        }
        const item = value[i];
        if (item === undefined) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'sanitizedPayload arrays cannot contain undefined elements',
          );
        }
        out.push(sanitizePayloadValue(item, depth + 1, ctx));
      }
      return out;
    }
    if (!isPlainRecord(value)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Unsupported value type "${typeof value}" in sanitizedPayload`,
      );
    }
    return sanitizePayloadObject(value, depth, ctx);
  } finally {
    ctx.ancestors.delete(value);
  }
}

function sanitizePayloadObject(
  record: Record<string, unknown>,
  depth: number,
  ctx: SanitizeContext,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!Object.prototype.propertyIsEnumerable.call(record, key)) {
      continue;
    }
    if (PROTOTYPE_KEY_SET.has(key.toLowerCase()) || isSecretKey(key)) {
      continue;
    }
    const child = record[key];
    if (child === undefined) {
      continue;
    }
    Object.defineProperty(sanitized, key, {
      value: sanitizePayloadValue(child, depth + 1, ctx),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return sanitized;
}

/**
 * Recursively strips secret-like keys and prototype pollution keys (`__proto__`, `constructor`,
 * `prototype`), redacts embedded secret literals in string values, and guards against cyclic or
 * exponential DAG references so raw secrets are never persisted in `opc.execution_experience`.
 */
function sanitizeExecutionPayload(payload: Record<string, unknown> | undefined): {
  readonly value: Record<string, unknown>;
  readonly json: string;
} {
  if (payload === undefined) {
    return { value: {}, json: '{}' };
  }
  if (!isPlainRecord(payload)) {
    throw new OpcError('VALIDATION_ERROR', 'sanitizedPayload must be a plain object');
  }
  const ctx: SanitizeContext = {
    ancestors: new WeakSet<object>(),
    visitedNodes: 1,
  };
  ctx.ancestors.add(payload);
  let sanitized: Record<string, unknown>;
  try {
    sanitized = sanitizePayloadObject(payload, 0, ctx);
  } finally {
    ctx.ancestors.delete(payload);
  }
  const json = serializeJsonObject(sanitized, 'sanitizedPayload');
  return { value: sanitized, json };
}

/**
 * Converts `BigInt` fields recursively to strings for `CommandBus` `receiptResult` JSON persistence.
 */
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

type TenantRefTable =
  | 'opc.organization'
  | 'opc.task'
  | 'opc.capability_identity'
  | 'opc.capability_version'
  | 'opc.agent_manifest_version'
  | 'opc.experiment'
  | 'opc.experiment_variant'
  | 'opc.experiment_assignment'
  | 'opc.experiment_arm_execution'
  | 'opc.provider_account'
  | 'opc.system_change_proposal';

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

function buildExecutionExperienceAclSql(
  alias: string,
  companyParam = '$1',
  actorIdParam = '$2',
  actorOrgIdParam = '$3',
  nowIsoParam = '$13',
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
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowIsoParam}::timestamptz)
        AND gr.permission IN ('memory.read_all', 'audit.read_all')
    )
    OR EXISTS (
      SELECT 1
      FROM opc.grant_record gr
      WHERE gr.company_id = ${companyParam}
        AND gr.principal_id = ${actorIdParam}
        AND gr.revoked_at IS NULL
        AND (gr.expires_at IS NULL OR gr.expires_at > ${nowIsoParam}::timestamptz)
        AND gr.permission = 'memory.read'
        AND (gr.scope_ref IS NULL OR gr.scope_ref = ${alias}.scope_ref)
        AND (gr.purpose IS NULL OR gr.purpose = ${alias}.purpose)
    )
  )`;
}

function mapExecutionExperienceRow(row: RawExecutionExperienceRow): ExecutionExperienceView {
  return {
    experienceId: executionExperienceId(row.id),
    companyId: companyId(row.company_id),
    orgId: row.org_id !== null ? orgId(row.org_id) : null,
    taskId: row.task_id !== null ? taskId(row.task_id) : null,
    capabilityId: row.capability_id !== null ? capabilityId(row.capability_id) : null,
    capabilityVersionId: row.capability_version_id,
    manifestId: row.manifest_id !== null ? manifestId(row.manifest_id) : null,
    scopeRef: row.scope_ref,
    purpose: row.purpose,
    rightsRef: row.rights_ref,
    outcomeKind: row.outcome_kind,
    advisoryOnly: true,
    isFailureWarning: row.outcome_kind === 'FAILURE',
    summaryText: row.summary_text,
    sanitizedPayload: parseJsonRecord(row.sanitized_payload_json),
    costMicroUsd: parseBigIntColumn(row.cost_micro_usd, 'execution_experience.cost_micro_usd').toString(),
    durationMs: parseSafeIntColumn(row.duration_ms, 'execution_experience.duration_ms'),
    embeddingIndexVersion: row.embedding_index_version,
    createdByPrincipalId: principalId(row.created_by_principal_id),
    createdAtIso: parseTimestampColumn(row.created_at, 'execution_experience.created_at').iso,
  };
}

function mapExperimentRow(row: RawExperimentRow): ExperimentView {
  return {
    experimentId: experimentId(row.id),
    companyId: companyId(row.company_id),
    name: row.name,
    status: row.status,
    protocolHash: row.protocol_hash,
    datasetRef: row.dataset_ref,
    holdoutHash: row.holdout_hash,
    rubricHash: row.rubric_hash,
    maxAllowedRegressionBps: parseSafeIntColumn(
      row.max_allowed_regression_bps,
      'experiment.max_allowed_regression_bps',
    ),
    amortizationRuns: parseSafeIntColumn(row.amortization_runs, 'experiment.amortization_runs'),
    createdByPrincipalId: principalId(row.created_by_principal_id),
    version: parseSafeIntColumn(row.version, 'experiment.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'experiment.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'experiment.updated_at').iso,
  };
}

function mapExperimentVariantRow(row: RawExperimentVariantRow): ExperimentVariantView {
  return {
    variantId: variantId(row.id),
    companyId: companyId(row.company_id),
    experimentId: experimentId(row.experiment_id),
    armCode: row.arm_code,
    role: row.role,
    namespaceKey: row.namespace_key,
    capabilityId: row.capability_id !== null ? capabilityId(row.capability_id) : null,
    capabilityVersionId: row.capability_version_id,
    rdCostMicroUsd: parseBigIntColumn(
      row.rd_cost_micro_usd,
      'experiment_variant.rd_cost_micro_usd',
    ).toString(),
    maintenanceCostMicroUsd: parseBigIntColumn(
      row.maintenance_cost_micro_usd,
      'experiment_variant.maintenance_cost_micro_usd',
    ).toString(),
    createdAtIso: parseTimestampColumn(row.created_at, 'experiment_variant.created_at').iso,
  };
}

function mapExperimentArmExecutionRow(
  row: RawExperimentArmExecutionRow,
  meta: { readonly armCode: string; readonly sampleKey: string },
): ExperimentArmExecutionView {
  return {
    executionId: row.id,
    companyId: companyId(row.company_id),
    experimentId: experimentId(row.experiment_id),
    variantId: variantId(row.variant_id),
    assignmentId: row.assignment_id,
    armCode: meta.armCode,
    namespaceKey: row.namespace_key,
    pinnedCapabilityVersionId: row.pinned_capability_version_id,
    sampleKey: meta.sampleKey,
    outputSha256: row.output_sha256,
    evaluatedVerdict: row.evaluated_verdict,
    directInferenceMicroUsd: parseBigIntColumn(
      row.direct_inference_micro_usd,
      'experiment_arm_execution.direct_inference_micro_usd',
    ).toString(),
    embeddingMicroUsd: parseBigIntColumn(
      row.embedding_micro_usd,
      'experiment_arm_execution.embedding_micro_usd',
    ).toString(),
    toolSandboxMicroUsd: parseBigIntColumn(
      row.tool_sandbox_micro_usd,
      'experiment_arm_execution.tool_sandbox_micro_usd',
    ).toString(),
    retryFailureMicroUsd: parseBigIntColumn(
      row.retry_failure_micro_usd,
      'experiment_arm_execution.retry_failure_micro_usd',
    ).toString(),
    verificationMicroUsd: parseBigIntColumn(
      row.verification_micro_usd,
      'experiment_arm_execution.verification_micro_usd',
    ).toString(),
    durationMs: parseSafeIntColumn(row.duration_ms, 'experiment_arm_execution.duration_ms'),
    executedByPrincipalId: principalId(row.executed_by_principal_id),
    executionDigest: row.execution_digest,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'experiment_arm_execution.recorded_at').iso,
    providerAccountId: row.provider_account_id ?? null,
    providerVersionTag: row.provider_version_tag ?? null,
    profileKey: row.profile_key ?? null,
    domain: row.domain ?? null,
    targetReleaseHash: row.target_release_hash ?? null,
    proposalId: row.proposal_id ?? null,
    scopeRef: row.scope_ref ?? null,
    workloadUnitKey: row.workload_unit_key ?? null,
  };
}

function mapExperimentOutcomeRow(row: RawExperimentOutcomeRow): ExperimentOutcomeView {
  return {
    outcomeId: row.id,
    companyId: companyId(row.company_id),
    experimentId: experimentId(row.experiment_id),
    variantId: variantId(row.variant_id),
    assignmentId: row.assignment_id,
    executionId: row.execution_id,
    revision: parseSafeIntColumn(row.revision, 'experiment_outcome.revision'),
    verdict: row.verdict,
    outputSha256: row.output_sha256,
    directInferenceMicroUsd: parseBigIntColumn(
      row.direct_inference_micro_usd,
      'experiment_outcome.direct_inference_micro_usd',
    ).toString(),
    embeddingMicroUsd: parseBigIntColumn(
      row.embedding_micro_usd,
      'experiment_outcome.embedding_micro_usd',
    ).toString(),
    toolSandboxMicroUsd: parseBigIntColumn(
      row.tool_sandbox_micro_usd,
      'experiment_outcome.tool_sandbox_micro_usd',
    ).toString(),
    retryFailureMicroUsd: parseBigIntColumn(
      row.retry_failure_micro_usd,
      'experiment_outcome.retry_failure_micro_usd',
    ).toString(),
    verificationMicroUsd: parseBigIntColumn(
      row.verification_micro_usd,
      'experiment_outcome.verification_micro_usd',
    ).toString(),
    durationMs: parseSafeIntColumn(row.duration_ms, 'experiment_outcome.duration_ms'),
    humanMinutes: parseSafeIntColumn(row.human_minutes, 'experiment_outcome.human_minutes'),
    evidenceRef: row.evidence_ref,
    recordedByPrincipalId: principalId(row.recorded_by_principal_id),
    createdAtIso: parseTimestampColumn(row.created_at, 'experiment_outcome.created_at').iso,
  };
}

/**
 * Conservative ceiling amortization in exact `BigInt` micro-USD so non-zero R&D or maintenance
 * cost never rounds down to `0n`.
 */
function amortizeMicroUsd(
  totalCost: MicroUsd,
  sampleCount: number,
  amortizationRuns: number,
): MicroUsd {
  if (totalCost === 0n) {
    return microUsd(0n);
  }
  const num = totalCost * BigInt(sampleCount) + BigInt(amortizationRuns) - 1n;
  return microUsd(num / BigInt(amortizationRuns));
}

async function verifyCapabilityReferenceInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  capId: CapabilityId | null,
  capVerId: string | null,
): Promise<void> {
  if (capId === null) {
    return;
  }
  const capRes = await client.query<{ readonly id: string }>(
    'SELECT id FROM opc.capability_identity WHERE company_id = $1 AND id = $2',
    [targetCompanyId, capId],
  );
  if (capRes.rows[0] === undefined) {
    throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability not found or access denied');
  }
  if (capVerId !== null) {
    const verRes = await client.query<{ readonly capability_id: string }>(
      'SELECT capability_id FROM opc.capability_version WHERE company_id = $1 AND id = $2',
      [targetCompanyId, capVerId],
    );
    const verRow = verRes.rows[0];
    if (verRow === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Capability version not found or access denied');
    }
    if (verRow.capability_id !== capId) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'capabilityVersionId does not belong to specified capabilityId',
        { capabilityId: capId, capabilityVersionId: capVerId },
      );
    }
  }
}

// ============================================================================
// 1. Execution RAG (Anti-Survivorship Recording + Live Capability Filtering)
// ============================================================================

async function validateRecordExecutionExperienceInTx(
  tx: LockedCommandTx,
  params: {
    readonly requestedOrgId: OrgId | null | undefined;
    readonly requestedTaskId: TaskId | null;
    readonly requestedCapId: CapabilityId | null;
    readonly requestedCapVerId: string | null;
    readonly requestedManifestId: ManifestId | null;
  },
): Promise<{ readonly resolvedOrgId: OrgId | null }> {
  const {
    requestedOrgId,
    requestedTaskId,
    requestedCapId,
    requestedCapVerId,
    requestedManifestId,
  } = params;

  const resolvedOrgId = requestedOrgId === undefined ? tx.actor.orgId : requestedOrgId;
  if (requestedOrgId !== undefined && resolvedOrgId !== tx.actor.orgId) {
    const privileged = await isPrivilegedMemoryWriterInTx(
      tx.client,
      tx.companyId,
      tx.actor,
      tx.nowIso,
    );
    if (!privileged) {
      const denyReason =
        'Only privileged non-agent actors can record execution experience under a different organization';
      tx.recordPostRollbackDeniedAudit?.({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: 'RouteOrgRequest',
        targetType: 'execution_experience',
        targetId: tx.companyId,
        reason: denyReason,
        metadata: {
          action: 'record_execution_experience',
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

  if (resolvedOrgId !== null) {
    const orgRes = await tx.client.query<{ readonly id: string }>(
      'SELECT id FROM opc.organization WHERE company_id = $1 AND id = $2',
      [tx.companyId, resolvedOrgId],
    );
    if (orgRes.rows[0] === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Organization not found or access denied');
    }
  }

  if (requestedTaskId !== null) {
    const taskRes = await tx.client.query<{ readonly id: string }>(
      'SELECT id FROM opc.task WHERE company_id = $1 AND id = $2',
      [tx.companyId, requestedTaskId],
    );
    if (taskRes.rows[0] === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Task not found or access denied');
    }
  }

  await verifyCapabilityReferenceInTx(
    tx.client,
    tx.companyId,
    requestedCapId,
    requestedCapVerId,
  );

  if (requestedManifestId !== null) {
    const manRes = await tx.client.query<{ readonly id: string }>(
      'SELECT id FROM opc.agent_manifest_version WHERE company_id = $1 AND id = $2',
      [tx.companyId, requestedManifestId],
    );
    if (manRes.rows[0] === undefined) {
      throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Manifest not found or access denied');
    }
  }

  return { resolvedOrgId };
}

/**
 * Records an immutable execution experience (`SUCCESS` or sanitized `FAILURE`) into
 * `opc.execution_experience` (`RouteOrgRequest`), recursively stripping secrets/prototype keys
 * and indexing bilingual embeddings + FTS tokens.
 */
export async function recordExecutionExperience(
  bus: CommandBus,
  embeddingProvider: EmbeddingProviderPort,
  input: RecordExecutionExperienceInput,
): Promise<CommandExecutionResult<ExecutionExperienceView>> {
  const requestedOrgId =
    input.orgId !== undefined && input.orgId !== null ? orgId(input.orgId) : input.orgId;
  const requestedTaskId =
    input.taskId !== undefined && input.taskId !== null ? taskId(input.taskId) : null;
  const requestedCapId =
    input.capabilityId !== undefined && input.capabilityId !== null
      ? capabilityId(input.capabilityId)
      : null;
  const requestedCapVerId =
    input.capabilityVersionId !== undefined && input.capabilityVersionId !== null
      ? assertUuidString(input.capabilityVersionId, 'capabilityVersionId')
      : null;
  if (requestedCapVerId !== null && requestedCapId === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'capabilityVersionId cannot be supplied without capabilityId',
    );
  }
  const requestedManifestId =
    input.manifestId !== undefined && input.manifestId !== null
      ? manifestId(input.manifestId)
      : null;

  const scopeRef = assertNonEmptyText(input.scopeRef, 'scopeRef');
  const purpose = assertNonEmptyText(input.purpose, 'purpose');
  const rightsRef = assertNonEmptyText(input.rightsRef, 'rightsRef');
  const outcomeKind = assertValidEnum<ExecutionOutcomeKind>(
    input.outcomeKind,
    OUTCOME_KIND_SET,
    'outcomeKind',
  );
  const rawSummaryText = assertNonEmptyText(input.summaryText, 'summaryText');
  const summaryText = redactSecretLiterals(rawSummaryText);
  const sanitized = sanitizeExecutionPayload(input.sanitizedPayload);
  const validCost = assertMicroUsdBigInt(input.costMicroUsd, 'costMicroUsd');
  const validDurationMs = assertNonNegativePgInt32(input.durationMs, 'durationMs');

  const descriptor = embeddingProvider.describe();
  const indexVersion = assertNonEmptyText(descriptor.indexVersion, 'embeddingProvider.indexVersion');

  const payload = {
    action: 'record_execution_experience',
    explicitOrgId: requestedOrgId !== undefined,
    orgId: requestedOrgId ?? null,
    taskId: requestedTaskId,
    capabilityId: requestedCapId,
    capabilityVersionId: requestedCapVerId,
    manifestId: requestedManifestId,
    scopeRef,
    purpose,
    rightsRef,
    outcomeKind,
    summaryText,
    sanitizedPayload: sanitized.value,
    costMicroUsd: validCost.toString(),
    durationMs: validDurationMs,
    indexVersion,
  };
  const resolveAuthContext = async (tx: LockedCommandTx): Promise<PartialAuthContextOverrides> =>
    await collectNestedCompanyContext(tx.client, tx.companyId, [
      { table: 'opc.organization', id: requestedOrgId ?? null },
      { table: 'opc.task', id: requestedTaskId },
      { table: 'opc.capability_identity', id: requestedCapId },
      { table: 'opc.capability_version', id: requestedCapVerId },
      { table: 'opc.agent_manifest_version', id: requestedManifestId },
    ]);

  // F-001: Authorize, check stop/continuity/fencing/receipt, and validate cross-org/task/capability
  // scope BEFORE invoking external embeddingProvider.embed(...) outside any DB transaction.
  const preflight = await bus.preflightAuthorizeAndCheckReceipt<ExecutionExperienceView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload,
    resolveAuthContext,
    preflightCheck: async (tx) => {
      await validateRecordExecutionExperienceInTx(tx, {
        requestedOrgId,
        requestedTaskId,
        requestedCapId,
        requestedCapVerId,
        requestedManifestId,
      });
    },
  });
  if (preflight.replayed) {
    return preflight.result;
  }

  const embeddingVector = await embeddingProvider.embed(summaryText);
  const vectorLiteral = formatPgVectorLiteral(embeddingVector, 64);
  const lexicalText = normalizeBilingualLexicalText(summaryText);

  return await bus.execute<ExecutionExperienceView>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload,
    resolveAuthContext,
    handler: async (tx) => {
      const { resolvedOrgId } = await validateRecordExecutionExperienceInTx(tx, {
        requestedOrgId,
        requestedTaskId,
        requestedCapId,
        requestedCapVerId,
        requestedManifestId,
      });

      const newId = executionExperienceId(randomUUID());
      const insertRes = await tx.client.query<RawExecutionExperienceRow>(
        `INSERT INTO opc.execution_experience (
           company_id, id, org_id, task_id, capability_id, capability_version_id, manifest_id,
           scope_ref, purpose, rights_ref, outcome_kind, summary_text, sanitized_payload_json,
           cost_micro_usd, duration_ms, embedding, embedding_index_version, search_tsv,
           created_by_principal_id
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13::jsonb,
           $14, $15, $16::vector, $17, to_tsvector('simple', $18),
           $19
         )
         RETURNING company_id, id, org_id, task_id, capability_id, capability_version_id, manifest_id,
                   scope_ref, purpose, rights_ref, outcome_kind, summary_text, sanitized_payload_json,
                   cost_micro_usd, duration_ms, embedding_index_version, created_by_principal_id, created_at`,
        [
          tx.companyId,
          newId,
          resolvedOrgId,
          requestedTaskId,
          requestedCapId,
          requestedCapVerId,
          requestedManifestId,
          scopeRef,
          purpose,
          rightsRef,
          outcomeKind,
          summaryText,
          sanitized.json,
          validCost.toString(),
          validDurationMs,
          vectorLiteral,
          indexVersion,
          lexicalText,
          tx.actor.principalId,
        ],
      );

      const view = mapExecutionExperienceRow(insertRes.rows[0]!);
      return {
        result: view,
        targetType: 'execution_experience',
        targetId: newId,
        auditSummary: `Recorded ${outcomeKind} execution experience ${newId} (cost=${validCost.toString()})`,
        auditMetadata: {
          outcomeKind,
          scopeRef,
          purpose,
          capabilityId: requestedCapId,
          capabilityVersionId: requestedCapVerId,
        },
        events: [
          {
            eventType: 'execution_experience.recorded',
            aggregateType: 'execution_experience',
            aggregateId: newId,
            correlationKey: newId,
            payload: {
              experienceId: newId,
              outcomeKind,
              capabilityId: requestedCapId,
              capabilityVersionId: requestedCapVerId,
              manifestId: requestedManifestId,
              scopeRef,
              purpose,
              rightsRef,
              costMicroUsd: validCost.toString(),
              durationMs: validDurationMs,
              indexVersion,
            },
          },
        ],
      };
    },
  });
}

/**
 * ACL-first Hybrid Execution RAG (`QueryAuthorizedView`).
 * Evaluates strict tenant + read ACL AND mandatory live `capability_head` / `capability_version`
 * active status inside a `MATERIALIZED` CTE BEFORE vector `<=>` or `ts_rank_cd` ranking,
 * fusing via `@opc/domain`'s exact rational `fuseHybridRrf`.
 * Quarantining or revoking either the capability head or pinned version immediately hides all
 * referencing execution experiences (`AC-M14`).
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

export async function retrieveExecutionExperiences(
  bus: CommandBus,
  embeddingProvider: EmbeddingProviderPort,
  input: RetrieveExecutionExperiencesInput,
): Promise<CommandExecutionResult<RetrieveExecutionExperiencesResult>> {
  const queryText = assertNonEmptyText(input.queryText, 'queryText');
  const scopeRef = normalizeOptionalNonEmptyText(input.scopeRef, 'scopeRef');
  const purpose = normalizeOptionalNonEmptyText(input.purpose, 'purpose');
  const rightsRef = normalizeOptionalNonEmptyText(input.rightsRef, 'rightsRef');
  const outcomeKind =
    input.outcomeKind !== undefined
      ? assertValidEnum<ExecutionOutcomeKind>(input.outcomeKind, OUTCOME_KIND_SET, 'outcomeKind')
      : null;
  const filterCapId = input.capabilityId !== undefined ? capabilityId(input.capabilityId) : null;
  const limit = parseLimit(input.limit, 10, 100);
  const candidateLimit =
    input.candidateLimit !== undefined
      ? parseLimit(input.candidateLimit, Math.max(limit * 4, 40), 200, 'candidateLimit')
      : Math.min(200, Math.max(limit * 4, 40));
  const rrfK =
    input.rrfK !== undefined ? assertPositiveSafeInt(input.rrfK, 'rrfK') : DEFAULT_RRF_K;

  const descriptor = embeddingProvider.describe();
  const indexVersion = assertNonEmptyText(descriptor.indexVersion, 'embeddingProvider.indexVersion');
  const isExternalEmbedding = descriptor.transport !== 'local';

  const payload = {
    view: 'RetrieveExecutionExperiences',
    queryText,
    indexVersion,
    scopeRef,
    purpose,
    rightsRef,
    outcomeKind,
    capabilityId: filterCapId,
    limit,
    candidateLimit,
    rrfK,
  };
  const resolveAuthContext = async (tx: LockedCommandTx): Promise<PartialAuthContextOverrides> =>
    await collectNestedCompanyContext(tx.client, tx.companyId, [
      { table: 'opc.capability_identity', id: filterCapId },
    ]);

  // F-001: Authorize principal, nested capability tenant scope, and outbound stop/continuity/
  // revocation guards for non-local embedders BEFORE invoking embeddingProvider.embed(...).
  const preflight = await bus.preflightAuthorizeAndCheckReceipt<RetrieveExecutionExperiencesResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload,
    resolveAuthContext,
    ...(isExternalEmbedding
      ? {
          preflightCheck: async (tx) => {
            await assertExternalEmbeddingReadAllowedInTx(tx, {
              providerId: descriptor.providerId,
              view: 'RetrieveExecutionExperiences',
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

  return await bus.execute<RetrieveExecutionExperiencesResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload,
    resolveAuthContext,
    handler: async (tx) => {
      interface RawExperienceCandidateRow extends RawExecutionExperienceRow {
        readonly dense_rank_pos: string | number | null;
        readonly dense_distance: number | null;
        readonly lexical_rank_pos: string | number | null;
        readonly lexical_score: number | null;
      }

      const res = await tx.client.query<RawExperienceCandidateRow>(
        `WITH visible_experiences AS MATERIALIZED (
           SELECT
             ee.company_id,
             ee.id,
             ee.org_id,
             ee.task_id,
             ee.capability_id,
             ee.capability_version_id,
             ee.manifest_id,
             ee.scope_ref,
             ee.purpose,
             ee.rights_ref,
             ee.outcome_kind,
             ee.summary_text,
             ee.sanitized_payload_json,
             ee.cost_micro_usd,
             ee.duration_ms,
             ee.embedding,
             ee.embedding_index_version,
             ee.search_tsv,
             ee.created_by_principal_id,
             ee.created_at
           FROM opc.execution_experience ee
           LEFT JOIN opc.capability_head ch
             ON ch.company_id = ee.company_id
            AND ch.capability_id = ee.capability_id
           LEFT JOIN opc.capability_version av
             ON av.company_id = ch.company_id
            AND av.id = ch.active_version_id
           LEFT JOIN opc.capability_version pv
             ON pv.company_id = ee.company_id
            AND pv.capability_id = ee.capability_id
            AND pv.id = ee.capability_version_id
           WHERE ee.company_id = $1
             AND ${buildExecutionExperienceAclSql('ee', '$1', '$2', '$3', '$13')}
             AND ($4::text IS NULL OR ee.scope_ref = $4)
             AND ($5::text IS NULL OR ee.purpose = $5)
             AND ($6::text IS NULL OR ee.rights_ref = $6)
             AND ($7::text IS NULL OR ee.outcome_kind = $7)
             AND ($8::uuid IS NULL OR ee.capability_id = $8)
             AND (
               ee.capability_id IS NULL
               OR (
                 ch.capability_id IS NOT NULL
                 AND ch.enabled = true
                 AND ch.quarantined = false
                 AND av.id IS NOT NULL
                 AND av.status IN ('ACTIVE', 'CANARY')
                 AND (
                   ee.capability_version_id IS NULL
                   OR (pv.id IS NOT NULL AND pv.status IN ('ACTIVE', 'CANARY'))
                 )
               )
             )
         ),
         dense_candidates AS (
           SELECT
             ve.id,
             ROW_NUMBER() OVER (ORDER BY (ve.embedding <=> $9::vector) ASC, ve.id ASC) AS dense_rank_pos,
             (ve.embedding <=> $9::vector)::double precision AS dense_distance
           FROM visible_experiences ve
           WHERE ve.embedding_index_version = $10
           ORDER BY (ve.embedding <=> $9::vector) ASC, ve.id ASC
           LIMIT $11
         ),
         lexical_candidates AS (
           SELECT
             ve.id,
             ROW_NUMBER() OVER (
               ORDER BY ts_rank_cd(ve.search_tsv, to_tsquery('simple', $12)) DESC, ve.id ASC
             ) AS lexical_rank_pos,
             ts_rank_cd(ve.search_tsv, to_tsquery('simple', $12))::double precision AS lexical_score
           FROM visible_experiences ve
           WHERE $12::text IS NOT NULL
             AND ve.search_tsv @@ to_tsquery('simple', $12)
           ORDER BY ts_rank_cd(ve.search_tsv, to_tsquery('simple', $12)) DESC, ve.id ASC
           LIMIT $11
         )
         SELECT
           ve.company_id,
           ve.id,
           ve.org_id,
           ve.task_id,
           ve.capability_id,
           ve.capability_version_id,
           ve.manifest_id,
           ve.scope_ref,
           ve.purpose,
           ve.rights_ref,
           ve.outcome_kind,
           ve.summary_text,
           ve.sanitized_payload_json,
           ve.cost_micro_usd,
           ve.duration_ms,
           ve.embedding_index_version,
           ve.created_by_principal_id,
           ve.created_at,
           dc.dense_rank_pos,
           dc.dense_distance,
           lc.lexical_rank_pos,
           lc.lexical_score
         FROM visible_experiences ve
         LEFT JOIN dense_candidates dc ON dc.id = ve.id
         LEFT JOIN lexical_candidates lc ON lc.id = ve.id
         WHERE dc.id IS NOT NULL OR lc.id IS NOT NULL`,
        [
          tx.companyId,
          tx.actor.principalId,
          tx.actor.orgId,
          scopeRef,
          purpose,
          rightsRef,
          outcomeKind,
          filterCapId,
          queryVectorLiteral,
          indexVersion,
          candidateLimit,
          tsQueryString,
          tx.nowIso,
        ],
      );

      const candidateById = new Map<string, RawExecutionExperienceRow>();
      const denseEntries: { readonly ref: string; readonly pos: number }[] = [];
      const lexicalEntries: { readonly ref: string; readonly pos: number }[] = [];
      const denseDistanceById = new Map<string, number>();
      const lexicalScoreById = new Map<string, number>();

      for (const row of res.rows) {
        candidateById.set(row.id, row);
        if (row.dense_rank_pos !== null && row.dense_distance !== null) {
          const pos = parseSafeIntColumn(row.dense_rank_pos, 'dense_rank_pos');
          denseEntries.push({ ref: row.id, pos });
          denseDistanceById.set(row.id, row.dense_distance);
        }
        if (row.lexical_rank_pos !== null && row.lexical_score !== null) {
          const pos = parseSafeIntColumn(row.lexical_rank_pos, 'lexical_rank_pos');
          lexicalEntries.push({ ref: row.id, pos });
          lexicalScoreById.set(row.id, row.lexical_score);
        }
      }

      denseEntries.sort((a, b) => a.pos - b.pos);
      lexicalEntries.sort((a, b) => a.pos - b.pos);

      const fused = fuseHybridRrf(
        denseEntries.map((e) => e.ref),
        lexicalEntries.map((e) => e.ref),
        { k: rrfK, limit },
      );

      const hits: ExecutionExperienceHit[] = fused.map((entry) => {
        const row = candidateById.get(entry.ref)!;
        const base = mapExecutionExperienceRow(row);
        const costMicroUsd = nonNegativeMicroUsd(
          parseBigIntColumn(row.cost_micro_usd, 'execution_experience.cost_micro_usd'),
        );
        return {
          experienceId: base.experienceId,
          companyId: base.companyId,
          orgId: base.orgId,
          taskId: base.taskId,
          capabilityId: base.capabilityId,
          capabilityVersionId: base.capabilityVersionId,
          manifestId: base.manifestId,
          scopeRef: base.scopeRef,
          purpose: base.purpose,
          rightsRef: base.rightsRef,
          outcomeKind: base.outcomeKind,
          advisoryOnly: true,
          isFailureWarning: base.isFailureWarning,
          summaryText: base.summaryText,
          sanitizedPayload: base.sanitizedPayload,
          costMicroUsd,
          durationMs: base.durationMs,
          embeddingIndexVersion: base.embeddingIndexVersion,
          createdByPrincipalId: base.createdByPrincipalId,
          createdAtIso: base.createdAtIso,
          rank: entry.rank,
          denseRank: entry.denseRank,
          lexicalRank: entry.lexicalRank,
          denseDistance: denseDistanceById.get(entry.ref) ?? null,
          lexicalScore: lexicalScoreById.get(entry.ref) ?? null,
          rrfScoreNum: entry.scoreNum.toString(),
          rrfScoreDen: entry.scoreDen.toString(),
          rrfScore: entry.score,
        };
      });

      const result: RetrieveExecutionExperiencesResult = {
        queryText,
        indexVersion,
        hits,
      };

      return {
        result,
        receiptResult: serializeForCommandReceipt(result) as RetrieveExecutionExperiencesResult,
        targetType: 'execution_experience',
        targetId: tx.companyId,
        auditSummary: `Execution RAG retrieved ${hits.length} advisory prior(s) (${indexVersion})`,
      };
    },
  });
}

// ============================================================================
// 2. Controlled Namespace-Isolated A/B/C/Frozen-C Full-Cost Experiment Engine
// ============================================================================

/**
 * Creates a controlled experiment protocol in `DRAFT` status (`PublishCapability`, `human | service` only).
 */
export async function createExperiment(
  bus: CommandBus,
  input: CreateExperimentInput,
): Promise<CommandExecutionResult<ExperimentView>> {
  const name = assertNonEmptyText(input.name, 'name');
  const protocolHash = assertSha256Hex(input.protocolHash, 'protocolHash');
  const datasetRef = assertNonEmptyText(input.datasetRef, 'datasetRef');
  const holdoutHash = assertSha256Hex(input.holdoutHash, 'holdoutHash');
  const rubricHash = assertSha256Hex(input.rubricHash, 'rubricHash');
  const maxAllowedRegressionBps = input.maxAllowedRegressionBps ?? 0;
  if (
    typeof maxAllowedRegressionBps !== 'number' ||
    !Number.isInteger(maxAllowedRegressionBps) ||
    maxAllowedRegressionBps < 0 ||
    maxAllowedRegressionBps > 10_000
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'maxAllowedRegressionBps must be an integer between 0 and 10000',
      { maxAllowedRegressionBps },
    );
  }
  const amortizationRuns = assertPgPositiveInt32(
    input.amortizationRuns ?? 10,
    'amortizationRuns',
  );

  return await bus.execute<ExperimentView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'create_experiment',
      name,
      protocolHash,
      datasetRef,
      holdoutHash,
      rubricHash,
      maxAllowedRegressionBps,
      amortizationRuns,
    },
    handler: async (tx) => {
      const newExpId = experimentId(randomUUID());
      const res = await tx.client.query<RawExperimentRow>(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash,
           max_allowed_regression_bps, amortization_runs, created_by_principal_id, version
         ) VALUES ($1, $2, $3, 'DRAFT', $4, $5, $6, $7, $8, $9, $10, 1)
         RETURNING ${EXPERIMENT_COLUMNS}`,
        [
          tx.companyId,
          newExpId,
          name,
          protocolHash,
          datasetRef,
          holdoutHash,
          rubricHash,
          maxAllowedRegressionBps,
          amortizationRuns,
          tx.actor.principalId,
        ],
      );

      const view = mapExperimentRow(res.rows[0]!);
      return {
        result: view,
        targetType: 'experiment',
        targetId: newExpId,
        auditSummary: `Created experiment '${name}' (${newExpId}) in DRAFT status`,
        events: [
          {
            eventType: 'experiment.created',
            aggregateType: 'experiment',
            aggregateId: newExpId,
            correlationKey: newExpId,
            payload: {
              experimentId: newExpId,
              name,
              protocolHash,
              datasetRef,
              holdoutHash,
              rubricHash,
              maxAllowedRegressionBps,
              amortizationRuns,
            },
          },
        ],
      };
    },
  });
}

/**
 * Registers an isolated variant arm (`BASELINE` or `VARIANT`) on a `DRAFT` experiment
 * (`PublishCapability`, `human | service` only), enforcing unique `BASELINE`, `armCode`,
 * and `namespaceKey`.
 */
export async function registerExperimentVariant(
  bus: CommandBus,
  input: RegisterExperimentVariantInput,
): Promise<CommandExecutionResult<ExperimentVariantView>> {
  const targetExpId = experimentId(input.experimentId);
  const armCode = assertNonEmptyText(input.armCode, 'armCode');
  const role = assertValidEnum<ExperimentArmRole>(
    input.role,
    EXPERIMENT_ARM_ROLE_SET,
    'role',
  );
  const namespaceKey = assertNonEmptyText(input.namespaceKey, 'namespaceKey');
  const requestedCapId =
    input.capabilityId !== undefined && input.capabilityId !== null
      ? capabilityId(input.capabilityId)
      : null;
  const requestedCapVerId =
    input.capabilityVersionId !== undefined && input.capabilityVersionId !== null
      ? assertUuidString(input.capabilityVersionId, 'capabilityVersionId')
      : null;
  if (requestedCapVerId !== null && requestedCapId === null) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'capabilityVersionId cannot be supplied without capabilityId',
    );
  }
  const rdCostMicroUsd =
    input.rdCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.rdCostMicroUsd, 'rdCostMicroUsd')
      : microUsd(0n);
  const maintenanceCostMicroUsd =
    input.maintenanceCostMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.maintenanceCostMicroUsd, 'maintenanceCostMicroUsd')
      : microUsd(0n);

  return await bus.execute<ExperimentVariantView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'register_experiment_variant',
      experimentId: targetExpId,
      armCode,
      role,
      namespaceKey,
      capabilityId: requestedCapId,
      capabilityVersionId: requestedCapVerId,
      rdCostMicroUsd: rdCostMicroUsd.toString(),
      maintenanceCostMicroUsd: maintenanceCostMicroUsd.toString(),
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.experiment', id: targetExpId },
        { table: 'opc.capability_identity', id: requestedCapId },
        { table: 'opc.capability_version', id: requestedCapVerId },
      ]),
    handler: async (tx) => {
      const expRes = await tx.client.query<RawExperimentRow>(
        `SELECT ${EXPERIMENT_COLUMNS}
         FROM opc.experiment
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetExpId],
      );
      const expRow = expRes.rows[0];
      if (expRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
      }
      if (expRow.status !== 'DRAFT') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot register variants on experiment in ${expRow.status} status`,
          { experimentId: targetExpId, status: expRow.status },
        );
      }

      await verifyCapabilityReferenceInTx(
        tx.client,
        tx.companyId,
        requestedCapId,
        requestedCapVerId,
      );

      const existingRes = await tx.client.query<RawExperimentVariantRow>(
        `SELECT ${EXPERIMENT_VARIANT_COLUMNS}
         FROM opc.experiment_variant
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetExpId],
      );
      for (const existing of existingRes.rows) {
        if (role === 'BASELINE' && existing.role === 'BASELINE') {
          throw new OpcError(
            'CONFLICT_CAS',
            `Experiment ${targetExpId} already has a BASELINE arm (${existing.arm_code})`,
            { experimentId: targetExpId, existingArmCode: existing.arm_code },
          );
        }
        if (existing.arm_code === armCode) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Duplicate armCode '${armCode}' in experiment ${targetExpId}`,
            { experimentId: targetExpId, armCode },
          );
        }
        if (existing.namespace_key === namespaceKey) {
          throw new OpcError(
            'CONFLICT_CAS',
            `Duplicate namespaceKey '${namespaceKey}' in experiment ${targetExpId}`,
            { experimentId: targetExpId, namespaceKey },
          );
        }
      }

      const newVariantId = variantId(randomUUID());
      let insertedRes;
      try {
        insertedRes = await tx.client.query<RawExperimentVariantRow>(
          `INSERT INTO opc.experiment_variant (
             company_id, id, experiment_id, arm_code, role, namespace_key,
             capability_id, capability_version_id, rd_cost_micro_usd, maintenance_cost_micro_usd
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING ${EXPERIMENT_VARIANT_COLUMNS}`,
          [
            tx.companyId,
            newVariantId,
            targetExpId,
            armCode,
            role,
            namespaceKey,
            requestedCapId,
            requestedCapVerId,
            rdCostMicroUsd.toString(),
            maintenanceCostMicroUsd.toString(),
          ],
        );
      } catch (error: unknown) {
        if (
          isPgUniqueViolationOnConstraint(error, 'uq_experiment_single_baseline') ||
          (typeof error === 'object' &&
            error !== null &&
            (error as { readonly code?: unknown }).code === '23505')
        ) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Experiment variant conflicts with existing BASELINE, armCode, or namespaceKey',
            { experimentId: targetExpId, armCode, namespaceKey },
          );
        }
        throw error;
      }

      const view = mapExperimentVariantRow(insertedRes.rows[0]!);
      return {
        result: view,
        targetType: 'experiment_variant',
        targetId: newVariantId,
        auditSummary: `Registered ${role} arm '${armCode}' (namespace=${namespaceKey}) on experiment ${targetExpId}`,
        events: [
          {
            eventType: 'experiment.variant_registered',
            aggregateType: 'experiment',
            aggregateId: targetExpId,
            correlationKey: targetExpId,
            payload: {
              experimentId: targetExpId,
              variantId: newVariantId,
              armCode,
              role,
              namespaceKey,
              capabilityId: requestedCapId,
              capabilityVersionId: requestedCapVerId,
              rdCostMicroUsd: rdCostMicroUsd.toString(),
              maintenanceCostMicroUsd: maintenanceCostMicroUsd.toString(),
            },
          },
        ],
      };
    },
  });
}

/**
 * Freezes the immutable `opc.experiment_assignment` sample matrix across all registered variants
 * and transitions the experiment `DRAFT -> FROZEN -> RUNNING` (`PublishCapability`, `human | service` only).
 */
export async function assignExperimentSamples(
  bus: CommandBus,
  input: AssignExperimentSamplesInput,
): Promise<CommandExecutionResult<AssignExperimentSamplesResult>> {
  const targetExpId = experimentId(input.experimentId);
  if (!Array.isArray(input.sampleKeys) || input.sampleKeys.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'sampleKeys must be a non-empty array');
  }
  const cleanSampleKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (let i = 0; i < input.sampleKeys.length; i += 1) {
    const rawKey = input.sampleKeys[i];
    if (typeof rawKey !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `sampleKeys[${i}] must be a non-empty string`);
    }
    const trimmed = assertNonEmptyText(rawKey, `sampleKeys[${i}]`);
    if (seenKeys.has(trimmed)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate sampleKey '${trimmed}'`, {
        sampleKey: trimmed,
      });
    }
    seenKeys.add(trimmed);
    cleanSampleKeys.push(trimmed);
  }

  return await bus.execute<AssignExperimentSamplesResult>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'assign_experiment_samples',
      experimentId: targetExpId,
      sampleKeys: cleanSampleKeys,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.experiment', id: targetExpId },
      ]),
    handler: async (tx) => {
      const expRes = await tx.client.query<RawExperimentRow>(
        `SELECT ${EXPERIMENT_COLUMNS}
         FROM opc.experiment
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetExpId],
      );
      const expRow = expRes.rows[0];
      if (expRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
      }
      if (expRow.status !== 'DRAFT') {
        throw new OpcError(
          'INVALID_STATE_TRANSITION',
          `Cannot assign samples to experiment in ${expRow.status} status`,
          { experimentId: targetExpId, status: expRow.status },
        );
      }

      const variantsRes = await tx.client.query<RawExperimentVariantRow>(
        `SELECT ${EXPERIMENT_VARIANT_COLUMNS}
         FROM opc.experiment_variant
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY id ASC
         FOR UPDATE`,
        [tx.companyId, targetExpId],
      );
      if (variantsRes.rows.length === 0 || !variantsRes.rows.some((v) => v.role === 'BASELINE')) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Experiment must have a BASELINE variant before assigning samples',
          { experimentId: targetExpId },
        );
      }

      assertExperimentStatusTransition(expRow.status, 'FROZEN');
      assertExperimentStatusTransition('FROZEN', 'RUNNING');

      const assignments: ExperimentAssignmentView[] = [];
      for (const variantRow of variantsRes.rows) {
        for (const sampleKey of cleanSampleKeys) {
          const assignmentId = randomUUID();
          const insertRes = await tx.client.query<RawExperimentAssignmentRow>(
            `INSERT INTO opc.experiment_assignment (
               company_id, id, experiment_id, variant_id, sample_key
             ) VALUES ($1, $2, $3, $4, $5)
             RETURNING company_id, id, experiment_id, variant_id, sample_key, created_at`,
            [tx.companyId, assignmentId, targetExpId, variantRow.id, sampleKey],
          );
          const aRow = insertRes.rows[0]!;
          assignments.push({
            assignmentId: aRow.id,
            companyId: companyId(aRow.company_id),
            experimentId: experimentId(aRow.experiment_id),
            variantId: variantId(aRow.variant_id),
            armCode: variantRow.arm_code,
            namespaceKey: variantRow.namespace_key,
            sampleKey: aRow.sample_key,
            createdAtIso: parseTimestampColumn(aRow.created_at, 'experiment_assignment.created_at')
              .iso,
          });
        }
      }

      const updatedExpRes = await tx.client.query<RawExperimentRow>(
        `UPDATE opc.experiment
         SET status = 'RUNNING',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2
         RETURNING ${EXPERIMENT_COLUMNS}`,
        [tx.companyId, targetExpId],
      );

      const expView = mapExperimentRow(updatedExpRes.rows[0]!);
      return {
        result: {
          experiment: expView,
          assignments,
        },
        targetType: 'experiment',
        targetId: targetExpId,
        auditSummary: `Froze ${assignments.length} assignments (${cleanSampleKeys.length} samples x ${variantsRes.rows.length} arms) and started experiment ${targetExpId}`,
        events: [
          {
            eventType: 'experiment.started',
            aggregateType: 'experiment',
            aggregateId: targetExpId,
            correlationKey: targetExpId,
            payload: {
              experimentId: targetExpId,
              variantCount: variantsRes.rows.length,
              sampleCount: cleanSampleKeys.length,
              assignmentCount: assignments.length,
              status: 'RUNNING',
            },
          },
        ],
      };
    },
  });
}

function sha256BytesHex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const DISALLOWED_EXPERIMENT_CAP_STATUSES: ReadonlySet<string> = new Set([
  'QUARANTINED',
  'REJECTED',
  'RETIRED',
]);

/**
 * Executes a single frozen `experiment_assignment` inside its variant's isolated `namespace_key`
 * and pinned `capability_version_id`, persisting an immutable `opc.experiment_arm_execution`
 * provenance receipt bound by composite FKs (`RouteOrgRequest`).
 */
export async function executeExperimentAssignment(
  bus: CommandBus,
  deps: ExecuteExperimentAssignmentDeps | undefined,
  input: ExecuteExperimentAssignmentInput,
): Promise<CommandExecutionResult<ExperimentArmExecutionView>> {
  const targetExpId = experimentId(input.experimentId);
  const targetAssignId = assertUuidString(input.assignmentId, 'assignmentId');
  const normalizedIdempotencyKey = assertNonEmptyText(input.idempotencyKey, 'idempotencyKey');
  const timeoutMs =
    input.timeoutMs !== undefined ? assertPositiveSafeInt(input.timeoutMs, 'timeoutMs') : 30_000;
  if (Object.hasOwn(input as unknown as Record<string, unknown>, 'samplePayload')) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Caller-supplied samplePayload is forbidden; experiment inputs must bind to the frozen assignment sample',
    );
  }
  const targetProviderAccountId =
    input.providerAccountId !== undefined && input.providerAccountId !== null
      ? assertUuidString(input.providerAccountId, 'providerAccountId')
      : null;
  const suppliedProviderVersionTag = normalizeOptionalNonEmptyText(
    input.providerVersionTag,
    'providerVersionTag',
  );
  const profileKey = normalizeOptionalNonEmptyText(input.profileKey, 'profileKey');
  const domain = normalizeOptionalNonEmptyText(input.domain, 'domain');
  const targetReleaseHash =
    input.targetReleaseHash !== undefined && input.targetReleaseHash !== null
      ? assertSha256Hex(input.targetReleaseHash, 'targetReleaseHash')
      : null;
  const targetProposalId =
    input.proposalId !== undefined && input.proposalId !== null
      ? assertUuidString(input.proposalId, 'proposalId')
      : null;
  const scopeRef = normalizeOptionalNonEmptyText(input.scopeRef, 'scopeRef');
  const workloadUnitKey = normalizeOptionalNonEmptyText(
    input.workloadUnitKey,
    'workloadUnitKey',
  );

  interface LoadedAssignmentTarget {
    readonly experimentStatus: ExperimentStatus;
    readonly datasetRef: string;
    readonly holdoutHash: string;
    readonly rubricHash: string;
    readonly variantId: VariantId;
    readonly armCode: string;
    readonly namespaceKey: string;
    readonly sampleKey: string;
    readonly pinnedCapabilityVersionId: string | null;
    readonly capabilityStatus: string | null;
    readonly capabilityArtifactRef: string | null;
    readonly capabilityContentHash: string | null;
    readonly capabilitySpec: Record<string, unknown> | null;
  }

  interface ExecutionPreflightReservation {
    readonly reservationId: string;
    readonly stopEpoch: number;
    readonly recoveryEpoch: number;
    readonly authoritativeProviderVersionTag: string | null;
    readonly loaded: LoadedAssignmentTarget;
  }

  interface MeasuredExecutionOutput {
    readonly expectedVariantId: VariantId;
    readonly expectedNamespaceKey: string;
    readonly expectedPinnedCapVerId: string | null;
    readonly outputSha256: string;
    readonly evaluatedVerdict: EvaluationVerdict;
    readonly directInferenceMicroUsd: MicroUsd;
    readonly embeddingMicroUsd: MicroUsd;
    readonly toolSandboxMicroUsd: MicroUsd;
    readonly retryFailureMicroUsd: MicroUsd;
    readonly verificationMicroUsd: MicroUsd;
    readonly durationMs: number;
  }

  const optionalProvenancePayload: Record<string, string> = {
    ...(targetProviderAccountId !== null ? { providerAccountId: targetProviderAccountId } : {}),
    ...(suppliedProviderVersionTag !== null
      ? { providerVersionTag: suppliedProviderVersionTag }
      : {}),
    ...(profileKey !== null ? { profileKey } : {}),
    ...(domain !== null ? { domain } : {}),
    ...(targetReleaseHash !== null ? { targetReleaseHash } : {}),
    ...(targetProposalId !== null ? { proposalId: targetProposalId } : {}),
    ...(scopeRef !== null ? { scopeRef } : {}),
    ...(workloadUnitKey !== null ? { workloadUnitKey } : {}),
  };

  const finalPayload: Record<string, unknown> = {
    action: 'execute_experiment_assignment',
    experimentId: targetExpId,
    assignmentId: targetAssignId,
    timeoutMs,
    ...optionalProvenancePayload,
  };
  const expectedFinalRequestHash = computeCommandDigest({
    operation: 'RouteOrgRequest',
    companyId: input.companyId,
    principalId: input.actorPrincipalId,
    payload: finalPayload,
  });
  const reserveIdempotencyKey = `exp_exec_reserve:${normalizedIdempotencyKey}`;

  // Phase 1 (B2 F-010): Authorize mutation (`RouteOrgRequest`), enforce company stop guard /
  // continuity tier / external recovery authority, validate runtime & frozen assignment state,
  // and reserve the idempotency slot atomically BEFORE dispatching any arm runner or sandbox!
  const preflightRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ExecutionPreflightReservation>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: reserveIdempotencyKey,
        payload: {
          action: 'reserve_experiment_assignment_execution',
          experimentId: targetExpId,
          assignmentId: targetAssignId,
          timeoutMs,
          ...optionalProvenancePayload,
          finalIdempotencyKey: normalizedIdempotencyKey,
          expectedFinalRequestHash,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.experiment', id: targetExpId },
            { table: 'opc.experiment_assignment', id: targetAssignId },
            { table: 'opc.provider_account', id: targetProviderAccountId },
            { table: 'opc.system_change_proposal', id: targetProposalId },
          ]),
        handler: async (tx) => {
          // Guard against collision with an unrelated prior RouteOrgRequest using input.idempotencyKey.
          const existingFinalRes = await tx.client.query<{
            readonly id: string;
            readonly request_hash: string;
          }>(
            `SELECT id, request_hash
             FROM opc.command_receipt
             WHERE company_id = $1 AND operation = 'RouteOrgRequest' AND idempotency_key = $2`,
            [tx.companyId, normalizedIdempotencyKey],
          );
          const existingFinal = existingFinalRes.rows[0];
          if (existingFinal !== undefined && existingFinal.request_hash !== expectedFinalRequestHash) {
            throw new OpcError(
              'IDEMPOTENCY_CONFLICT',
              'Idempotency key was already used with a different command payload',
              { idempotencyKey: normalizedIdempotencyKey },
            );
          }

          let authoritativeProviderVersionTag: string | null = suppliedProviderVersionTag;
          if (targetProviderAccountId !== null) {
            const acctRes = await tx.client.query<{ readonly provider_version_tag: string }>(
              `SELECT provider_version_tag
               FROM opc.provider_account
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, targetProviderAccountId],
            );
            const acctRow = acctRes.rows[0];
            if (acctRow === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Provider account not found or access denied',
              );
            }
            const dbTag = assertNonEmptyText(
              acctRow.provider_version_tag,
              'provider_account.provider_version_tag',
            );
            if (suppliedProviderVersionTag !== null && suppliedProviderVersionTag !== dbTag) {
              throw new OpcError(
                'VALIDATION_ERROR',
                `Caller providerVersionTag '${suppliedProviderVersionTag}' disagrees with authoritative provider_account.provider_version_tag '${dbTag}'`,
                {
                  providerAccountId: targetProviderAccountId,
                  suppliedProviderVersionTag,
                  authoritativeProviderVersionTag: dbTag,
                },
              );
            }
            authoritativeProviderVersionTag = dbTag;
          }

          if (targetProposalId !== null) {
            const propRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.system_change_proposal
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, targetProposalId],
            );
            if (propRes.rows[0] === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'System change proposal not found or access denied',
              );
            }
          }

          const hasExternalRuntime =
            deps?.armRunner !== undefined ||
            (deps?.sandboxRunner !== undefined && deps?.artifactStore !== undefined);
          if (!hasExternalRuntime) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Isolated experiment arm execution requires a configured armRunner or sandboxRunner + artifactStore',
              { experimentId: targetExpId, assignmentId: targetAssignId },
            );
          }

          const res = await tx.client.query<{
            readonly experiment_status: ExperimentStatus;
            readonly dataset_ref: string;
            readonly holdout_hash: string;
            readonly rubric_hash: string;
            readonly variant_id: string;
            readonly arm_code: string;
            readonly namespace_key: string;
            readonly sample_key: string;
            readonly capability_version_id: string | null;
            readonly cap_status: string | null;
            readonly cap_artifact_ref: string | null;
            readonly cap_content_hash: string | null;
            readonly cap_spec_json: unknown;
          }>(
            `SELECT
               e.status AS experiment_status,
               e.dataset_ref,
               e.holdout_hash,
               e.rubric_hash,
               ev.id AS variant_id,
               ev.arm_code,
               ev.namespace_key,
               ea.sample_key,
               ev.capability_version_id,
               cv.status AS cap_status,
               cv.artifact_ref AS cap_artifact_ref,
               cv.content_hash AS cap_content_hash,
               cv.spec_json AS cap_spec_json
             FROM opc.experiment_assignment ea
             JOIN opc.experiment e
               ON e.company_id = ea.company_id
              AND e.id = ea.experiment_id
             JOIN opc.experiment_variant ev
               ON ev.company_id = ea.company_id
              AND ev.experiment_id = ea.experiment_id
              AND ev.id = ea.variant_id
             LEFT JOIN opc.capability_version cv
               ON cv.company_id = ev.company_id
              AND cv.id = ev.capability_version_id
             WHERE ea.company_id = $1
               AND ea.experiment_id = $2
               AND ea.id = $3`,
            [tx.companyId, targetExpId, targetAssignId],
          );
          const row = res.rows[0];
          if (row === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Experiment assignment not found or access denied',
            );
          }
          if (row.experiment_status !== 'RUNNING') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot execute assignment when experiment is in ${row.experiment_status} status`,
              { experimentId: targetExpId, status: row.experiment_status },
            );
          }
          if (row.cap_status !== null && DISALLOWED_EXPERIMENT_CAP_STATUSES.has(row.cap_status)) {
            const reason = `Cannot execute experiment arm against ${row.cap_status} capability version`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'experiment_assignment',
              targetId: targetAssignId,
              reason,
              metadata: {
                experimentId: targetExpId,
                pinnedCapabilityVersionId: row.capability_version_id,
                capabilityStatus: row.cap_status,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              experimentId: targetExpId,
              pinnedCapabilityVersionId: row.capability_version_id,
              capabilityStatus: row.cap_status,
            });
          }

          const capSpec = row.cap_spec_json !== null ? parseJsonRecord(row.cap_spec_json) : null;
          const canRunViaSandboxScript =
            deps?.sandboxRunner !== undefined &&
            deps?.artifactStore !== undefined &&
            capSpec !== null &&
            typeof capSpec['scriptStorageRef'] === 'string' &&
            typeof capSpec['scriptContentHash'] === 'string';
          if (deps?.armRunner === undefined && !canRunViaSandboxScript) {
            throw new OpcError(
              'VALIDATION_ERROR',
              'Experiment arm cannot be executed: no armRunner configured and pinned capability version lacks a runnable sandbox script',
              {
                experimentId: targetExpId,
                assignmentId: targetAssignId,
                variantId: row.variant_id,
                pinnedCapabilityVersionId: row.capability_version_id,
              },
            );
          }

          const reservationId = randomUUID();
          return {
            result: {
              reservationId,
              stopEpoch: tx.guard.stopEpoch,
              recoveryEpoch: tx.guard.recoveryEpoch,
              authoritativeProviderVersionTag,
              loaded: {
                experimentStatus: row.experiment_status,
                datasetRef: row.dataset_ref,
                holdoutHash: row.holdout_hash,
                rubricHash: row.rubric_hash,
                variantId: variantId(row.variant_id),
                armCode: row.arm_code,
                namespaceKey: row.namespace_key,
                sampleKey: row.sample_key,
                pinnedCapabilityVersionId: row.capability_version_id,
                capabilityStatus: row.cap_status,
                capabilityArtifactRef: row.cap_artifact_ref,
                capabilityContentHash: row.cap_content_hash,
                capabilitySpec: capSpec,
              },
            },
            targetType: 'experiment_assignment',
            targetId: targetAssignId,
            auditSummary: `Authorized & reserved experiment assignment ${targetAssignId} execution (reservationId=${reservationId})`,
          };
        },
      }),
    bus,
  );

  // If the preflight reservation already existed for this idempotencyKey, replay the finalized
  // receipt if completed or fail closed WITHOUT re-dispatching the runner/sandbox!
  if (preflightRes.replayed) {
    return await bus.execute<ExperimentArmExecutionView>({
      command: 'RouteOrgRequest',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: normalizedIdempotencyKey,
      payload: finalPayload,
      resolveAuthContext: async (tx) =>
        await collectNestedCompanyContext(tx.client, tx.companyId, [
          { table: 'opc.experiment', id: targetExpId },
          { table: 'opc.experiment_assignment', id: targetAssignId },
          { table: 'opc.provider_account', id: targetProviderAccountId },
          { table: 'opc.system_change_proposal', id: targetProposalId },
        ]),
      handler: async () => {
        throw new OpcError(
          'CONFLICT_CAS',
          'Experiment assignment execution for this idempotencyKey was already dispatched without a finalized receipt',
          {
            experimentId: targetExpId,
            assignmentId: targetAssignId,
            idempotencyKey: normalizedIdempotencyKey,
          },
        );
      },
    });
  }

  const reserved = preflightRes.result;
  const loaded = reserved.loaded;

  // Bind execution input strictly to the frozen experiment + assignment sample (B2 F-006).
  const frozenSampleInput: Record<string, unknown> =
    deps?.sampleInputResolver !== undefined
      ? await deps.sampleInputResolver({
          companyId: input.companyId,
          experimentId: targetExpId,
          variantId: loaded.variantId,
          assignmentId: targetAssignId,
          datasetRef: loaded.datasetRef,
          holdoutHash: loaded.holdoutHash,
          rubricHash: loaded.rubricHash,
          sampleKey: loaded.sampleKey,
          namespaceKey: loaded.namespaceKey,
        })
      : loaded.datasetRef === HOLDOUT_NEWS_BATCH_V1.datasetId
        ? {
            datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
            sampleKey: loaded.sampleKey,
            namespaceKey: loaded.namespaceKey,
            items: HOLDOUT_NEWS_BATCH_V1.items.map(
              ({ id, source, publishedAt, title, url, summary, tags }) => ({
                id,
                source,
                publishedAt,
                title,
                url,
                summary,
                tags: [...tags],
              }),
            ),
          }
        : {
            datasetRef: loaded.datasetRef,
            holdoutHash: loaded.holdoutHash,
            sampleKey: loaded.sampleKey,
            namespaceKey: loaded.namespaceKey,
          };

  const builtinHoldoutExpectedSha = sha256BytesHex(
    canonicalizeJson(HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput),
  );
  const resolveTrustedExpectedSha256 = (): string | null => {
    const fromMap = deps?.expectedOutputSha256BySampleKey?.[loaded.sampleKey];
    if (typeof fromMap === 'string' && SHA256_HEX_PATTERN.test(fromMap)) {
      return fromMap;
    }
    if (
      loaded.datasetRef === HOLDOUT_NEWS_BATCH_V1.datasetId &&
      loaded.holdoutHash === builtinHoldoutExpectedSha
    ) {
      return builtinHoldoutExpectedSha;
    }
    return null;
  };

  let measuredOutput: MeasuredExecutionOutput;
  const startedMs = Date.now();
  if (deps?.armRunner !== undefined) {
    const armOut = await deps.armRunner.executeArm({
      companyId: input.companyId,
      experimentId: targetExpId,
      variantId: loaded.variantId,
      assignmentId: targetAssignId,
      armCode: loaded.armCode,
      namespaceKey: loaded.namespaceKey,
      datasetRef: loaded.datasetRef,
      holdoutHash: loaded.holdoutHash,
      rubricHash: loaded.rubricHash,
      sampleKey: loaded.sampleKey,
      sampleInput: frozenSampleInput,
      pinnedCapabilityVersionId: loaded.pinnedCapabilityVersionId,
      capabilityArtifactRef: loaded.capabilityArtifactRef,
      capabilityContentHash: loaded.capabilityContentHash,
      capabilitySpec: loaded.capabilitySpec,
    });
    const elapsedMs = Math.max(1, Date.now() - startedMs);
    const outSha256 = sha256BytesHex(armOut.outputBytes);
    const timedOut = armOut.timedOut === true;
    const exitCode = armOut.exitCode ?? (timedOut ? 124 : 0);

    // B2 F-006: Never assign PASS without a trusted outputEvaluator OR a verified expected digest
    // for the frozen sample. Unverified exit-0 runs fail closed to UNKNOWN.
    let evaluatedVerdict: EvaluationVerdict;
    if (deps.outputEvaluator !== undefined) {
      evaluatedVerdict = assertValidEnum<EvaluationVerdict>(
        await deps.outputEvaluator.evaluateOutput({
          companyId: input.companyId,
          experimentId: targetExpId,
          variantId: loaded.variantId,
          assignmentId: targetAssignId,
          armCode: loaded.armCode,
          sampleKey: loaded.sampleKey,
          outputBytes: armOut.outputBytes,
          outputSha256: outSha256,
          timedOut,
          exitCode,
        }),
        EVALUATION_VERDICT_SET,
        'evaluatedVerdict',
      );
    } else if (timedOut) {
      evaluatedVerdict = 'UNKNOWN';
    } else if (exitCode !== 0) {
      evaluatedVerdict = 'FAIL';
    } else {
      const expectedSha = resolveTrustedExpectedSha256();
      if (expectedSha !== null) {
        evaluatedVerdict = outSha256 === expectedSha ? 'PASS' : 'FAIL';
      } else if (armOut.evaluatedVerdict === 'FAIL') {
        evaluatedVerdict = 'FAIL';
      } else {
        evaluatedVerdict = 'UNKNOWN';
      }
    }

    measuredOutput = {
      expectedVariantId: loaded.variantId,
      expectedNamespaceKey: loaded.namespaceKey,
      expectedPinnedCapVerId: loaded.pinnedCapabilityVersionId,
      outputSha256: outSha256,
      evaluatedVerdict,
      directInferenceMicroUsd:
        armOut.directInferenceMicroUsd !== undefined
          ? assertMicroUsdBigInt(armOut.directInferenceMicroUsd, 'armRunner.directInferenceMicroUsd')
          : microUsd(0n),
      embeddingMicroUsd:
        armOut.embeddingMicroUsd !== undefined
          ? assertMicroUsdBigInt(armOut.embeddingMicroUsd, 'armRunner.embeddingMicroUsd')
          : microUsd(0n),
      toolSandboxMicroUsd:
        armOut.toolSandboxMicroUsd !== undefined
          ? assertMicroUsdBigInt(armOut.toolSandboxMicroUsd, 'armRunner.toolSandboxMicroUsd')
          : microUsd(0n),
      retryFailureMicroUsd:
        armOut.retryFailureMicroUsd !== undefined
          ? assertMicroUsdBigInt(armOut.retryFailureMicroUsd, 'armRunner.retryFailureMicroUsd')
          : microUsd(0n),
      verificationMicroUsd:
        armOut.verificationMicroUsd !== undefined
          ? assertMicroUsdBigInt(armOut.verificationMicroUsd, 'armRunner.verificationMicroUsd')
          : microUsd(0n),
      durationMs: assertNonNegativePgInt32(armOut.durationMs ?? elapsedMs, 'durationMs'),
    };
  } else if (
    deps?.sandboxRunner !== undefined &&
    deps?.artifactStore !== undefined &&
    loaded.capabilitySpec !== null &&
    typeof loaded.capabilitySpec['scriptStorageRef'] === 'string' &&
    typeof loaded.capabilitySpec['scriptContentHash'] === 'string'
  ) {
    const scriptBytes = await deps.artifactStore.readVerified(
      loaded.capabilitySpec['scriptStorageRef'],
      loaded.capabilitySpec['scriptContentHash'],
    );
    const sandboxRes = await deps.sandboxRunner.run({
      runId: `exp_${targetAssignId.replace(/-/g, '').slice(0, 16)}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      command: ['python3', '/input/script.py', '/input/input.json', '/output/output.json'],
      networkMode: 'none',
      timeoutMs,
      env: {
        OPC_EXPERIMENT_NAMESPACE: loaded.namespaceKey,
        OPC_SAMPLE_KEY: loaded.sampleKey,
      },
      inputFiles: {
        'script.py': scriptBytes,
        'input.json': JSON.stringify(frozenSampleInput),
      },
      outputFilePaths: ['output.json'],
    });
    const elapsedMs = Math.max(1, Date.now() - startedMs);
    const rawOutput = sandboxRes.outputs['output.json'] ?? sandboxRes.stdout;
    let canonicalOutputBytes = rawOutput;
    try {
      canonicalOutputBytes = canonicalizeJson(JSON.parse(rawOutput) as unknown);
    } catch {
      // Non-JSON stdout/file output is hashed verbatim.
    }
    const sandboxExitCode = sandboxRes.exitCode ?? (sandboxRes.timedOut ? 124 : -1);
    const effectiveOutputBytes = sandboxRes.timedOut
      ? `timeout:${targetAssignId}:${sandboxRes.stderr}`
      : sandboxExitCode !== 0
        ? `exit_${String(sandboxExitCode)}:${sandboxRes.stderr || canonicalOutputBytes}`
        : canonicalOutputBytes;
    const outSha256 = sha256BytesHex(effectiveOutputBytes);

    let evaluatedVerdict: EvaluationVerdict;
    if (deps.outputEvaluator !== undefined) {
      evaluatedVerdict = assertValidEnum<EvaluationVerdict>(
        await deps.outputEvaluator.evaluateOutput({
          companyId: input.companyId,
          experimentId: targetExpId,
          variantId: loaded.variantId,
          assignmentId: targetAssignId,
          armCode: loaded.armCode,
          sampleKey: loaded.sampleKey,
          outputBytes: effectiveOutputBytes,
          outputSha256: outSha256,
          timedOut: sandboxRes.timedOut,
          exitCode: sandboxExitCode,
        }),
        EVALUATION_VERDICT_SET,
        'evaluatedVerdict',
      );
    } else if (sandboxRes.timedOut) {
      evaluatedVerdict = 'UNKNOWN';
    } else if (sandboxExitCode !== 0) {
      evaluatedVerdict = 'FAIL';
    } else {
      const expectedSha = resolveTrustedExpectedSha256();
      if (expectedSha !== null) {
        evaluatedVerdict = outSha256 === expectedSha ? 'PASS' : 'FAIL';
      } else {
        // Fail closed: without an outputEvaluator or a verified expected digest for the frozen sample,
        // an exit-0 process output cannot be certified as PASS.
        evaluatedVerdict = 'UNKNOWN';
      }
    }

    const measuredSandboxCost =
      deps.measureSandboxCostMicroUsd !== undefined
        ? assertMicroUsdBigInt(
            deps.measureSandboxCostMicroUsd({
              durationMs: elapsedMs,
              scriptBytes: scriptBytes.byteLength,
              outputBytes: Buffer.byteLength(effectiveOutputBytes, 'utf8'),
              timedOut: sandboxRes.timedOut,
              exitCode: sandboxExitCode,
            }),
            'measureSandboxCostMicroUsd',
          )
        : microUsd(BigInt(Math.max(100, elapsedMs)));

    measuredOutput = {
      expectedVariantId: loaded.variantId,
      expectedNamespaceKey: loaded.namespaceKey,
      expectedPinnedCapVerId: loaded.pinnedCapabilityVersionId,
      outputSha256: outSha256,
      evaluatedVerdict,
      directInferenceMicroUsd: microUsd(0n),
      embeddingMicroUsd: microUsd(0n),
      toolSandboxMicroUsd: measuredSandboxCost,
      retryFailureMicroUsd:
        evaluatedVerdict === 'PASS' ? microUsd(0n) : measuredSandboxCost,
      verificationMicroUsd: microUsd(0n),
      durationMs: assertNonNegativePgInt32(elapsedMs, 'durationMs'),
    };
  } else {
    throw new OpcError(
      'VALIDATION_ERROR',
      'Experiment arm cannot be executed: no armRunner configured and pinned capability version lacks a runnable sandbox script',
      {
        experimentId: targetExpId,
        assignmentId: targetAssignId,
        variantId: loaded.variantId,
        pinnedCapabilityVersionId: loaded.pinnedCapabilityVersionId,
      },
    );
  }

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ExperimentArmExecutionView>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: normalizedIdempotencyKey,
        payload: finalPayload,
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.experiment', id: targetExpId },
            { table: 'opc.experiment_assignment', id: targetAssignId },
            { table: 'opc.provider_account', id: targetProviderAccountId },
            { table: 'opc.system_change_proposal', id: targetProposalId },
          ]),
        handler: async (tx) => {
          // Bind receipt commit to the authorized preflight reservation & guard epochs (B2 F-010).
          if (
            tx.guard.stopEpoch !== reserved.stopEpoch ||
            tx.guard.recoveryEpoch !== reserved.recoveryEpoch
          ) {
            throw new OpcError(
              'FENCING_EPOCH_STALE',
              'Company stop_epoch or recovery_epoch changed during experiment arm execution',
              {
                reservedStopEpoch: reserved.stopEpoch,
                actualStopEpoch: tx.guard.stopEpoch,
                reservedRecoveryEpoch: reserved.recoveryEpoch,
                actualRecoveryEpoch: tx.guard.recoveryEpoch,
              },
            );
          }
          const reserveReceiptRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.command_receipt
             WHERE company_id = $1
               AND operation = 'RouteOrgRequest'
               AND idempotency_key = $2
               AND id = $3`,
            [tx.companyId, reserveIdempotencyKey, preflightRes.commandId],
          );
          if (reserveReceiptRes.rows[0] === undefined) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Experiment execution preflight reservation receipt is missing',
              { reservationId: reserved.reservationId },
            );
          }

          // Canonical lock order: experiment -> experiment_variant -> experiment_assignment
          const expRes = await tx.client.query<RawExperimentRow>(
            `SELECT ${EXPERIMENT_COLUMNS}
             FROM opc.experiment
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetExpId],
          );
          const expRow = expRes.rows[0];
          if (expRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
          }
          if (expRow.status !== 'RUNNING') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot execute assignment when experiment is in ${expRow.status} status`,
              { experimentId: targetExpId, status: expRow.status },
            );
          }

          const assignLookup = await tx.client.query<{ readonly variant_id: string }>(
            `SELECT variant_id
             FROM opc.experiment_assignment
             WHERE company_id = $1 AND experiment_id = $2 AND id = $3`,
            [tx.companyId, targetExpId, targetAssignId],
          );
          const assignMeta = assignLookup.rows[0];
          if (assignMeta === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Experiment assignment not found or access denied',
            );
          }

          const varRes = await tx.client.query<RawExperimentVariantRow>(
            `SELECT ${EXPERIMENT_VARIANT_COLUMNS}
             FROM opc.experiment_variant
             WHERE company_id = $1 AND experiment_id = $2 AND id = $3
             FOR UPDATE`,
            [tx.companyId, targetExpId, assignMeta.variant_id],
          );
          const varRow = varRes.rows[0];
          if (varRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Experiment variant not found or access denied',
            );
          }

          const assignRes = await tx.client.query<RawExperimentAssignmentRow>(
            `SELECT company_id, id, experiment_id, variant_id, sample_key, created_at
             FROM opc.experiment_assignment
             WHERE company_id = $1 AND experiment_id = $2 AND variant_id = $3 AND id = $4
             FOR UPDATE`,
            [tx.companyId, targetExpId, varRow.id, targetAssignId],
          );
          const assignRow = assignRes.rows[0];
          if (assignRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Experiment assignment not found or access denied',
            );
          }

          if (varRow.capability_version_id !== null) {
            const capVerRes = await tx.client.query<{
              readonly status: string;
              readonly content_hash: string;
            }>(
              `SELECT status, content_hash
               FROM opc.capability_version
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, varRow.capability_version_id],
            );
            const capVer = capVerRes.rows[0];
            if (capVer === undefined || DISALLOWED_EXPERIMENT_CAP_STATUSES.has(capVer.status)) {
              const reason = 'Pinned capability version for experiment arm is unavailable or quarantined';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'RouteOrgRequest',
                targetType: 'experiment_assignment',
                targetId: targetAssignId,
                reason,
                metadata: {
                  experimentId: targetExpId,
                  variantId: varRow.id,
                  pinnedCapabilityVersionId: varRow.capability_version_id,
                  status: capVer?.status ?? null,
                },
              });
              throw new OpcError('FORBIDDEN', reason, {
                experimentId: targetExpId,
                pinnedCapabilityVersionId: varRow.capability_version_id,
              });
            }
          }

          if (
            measuredOutput.expectedVariantId !== varRow.id ||
            measuredOutput.expectedNamespaceKey !== varRow.namespace_key ||
            measuredOutput.expectedPinnedCapVerId !== varRow.capability_version_id
          ) {
            throw new OpcError(
              'CONFLICT_CAS',
              'Experiment variant configuration drifted during arm execution',
              { experimentId: targetExpId, assignmentId: targetAssignId },
            );
          }

          const resolvedProviderVersionTag = reserved.authoritativeProviderVersionTag;
          if (targetProviderAccountId !== null) {
            const acctCheckRes = await tx.client.query<{ readonly provider_version_tag: string }>(
              `SELECT provider_version_tag
               FROM opc.provider_account
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, targetProviderAccountId],
            );
            const acctCheck = acctCheckRes.rows[0];
            if (acctCheck === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'Provider account not found or access denied',
              );
            }
            if (acctCheck.provider_version_tag !== resolvedProviderVersionTag) {
              throw new OpcError(
                'CONFLICT_CAS',
                'Provider account version tag drifted during experiment arm execution',
                {
                  providerAccountId: targetProviderAccountId,
                  reservedVersionTag: resolvedProviderVersionTag,
                  actualVersionTag: acctCheck.provider_version_tag,
                },
              );
            }
          }

          if (targetProposalId !== null) {
            const propCheckRes = await tx.client.query<{ readonly id: string }>(
              `SELECT id
               FROM opc.system_change_proposal
               WHERE company_id = $1 AND id = $2`,
              [tx.companyId, targetProposalId],
            );
            if (propCheckRes.rows[0] === undefined) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'System change proposal not found or access denied',
              );
            }
          }

          const resolvedOutputSha256 = measuredOutput.outputSha256;
          const resolvedVerdict = measuredOutput.evaluatedVerdict;
          const resolvedDirect = measuredOutput.directInferenceMicroUsd;
          const resolvedEmbedding = measuredOutput.embeddingMicroUsd;
          const resolvedToolSandbox = measuredOutput.toolSandboxMicroUsd;
          const resolvedRetryFailure = measuredOutput.retryFailureMicroUsd;
          const resolvedVerification = measuredOutput.verificationMicroUsd;
          const resolvedDurationMs = measuredOutput.durationMs;

          const provenanceDigestFields: Record<string, string> = {
            ...(targetProviderAccountId !== null
              ? { providerAccountId: targetProviderAccountId }
              : {}),
            ...(resolvedProviderVersionTag !== null
              ? { providerVersionTag: resolvedProviderVersionTag }
              : {}),
            ...(profileKey !== null ? { profileKey } : {}),
            ...(domain !== null ? { domain } : {}),
            ...(targetReleaseHash !== null ? { targetReleaseHash } : {}),
            ...(targetProposalId !== null ? { proposalId: targetProposalId } : {}),
            ...(scopeRef !== null ? { scopeRef } : {}),
            ...(workloadUnitKey !== null ? { workloadUnitKey } : {}),
          };

          const executionDigest = sha256BytesHex(
            canonicalizeJson({
              companyId: tx.companyId,
              reservationId: reserved.reservationId,
              experimentId: targetExpId,
              variantId: varRow.id,
              assignmentId: targetAssignId,
              namespaceKey: varRow.namespace_key,
              pinnedCapabilityVersionId: varRow.capability_version_id,
              outputSha256: resolvedOutputSha256,
              evaluatedVerdict: resolvedVerdict,
              directInferenceMicroUsd: resolvedDirect.toString(),
              embeddingMicroUsd: resolvedEmbedding.toString(),
              toolSandboxMicroUsd: resolvedToolSandbox.toString(),
              retryFailureMicroUsd: resolvedRetryFailure.toString(),
              verificationMicroUsd: resolvedVerification.toString(),
              durationMs: resolvedDurationMs,
              ...provenanceDigestFields,
            }),
          );

          const newExecutionId = randomUUID();
          const insertRes = await tx.client.query<RawExperimentArmExecutionRow>(
            `INSERT INTO opc.experiment_arm_execution (
               id, company_id, experiment_id, variant_id, assignment_id, namespace_key,
               pinned_capability_version_id, output_sha256, evaluated_verdict, direct_inference_micro_usd,
               embedding_micro_usd, tool_sandbox_micro_usd, retry_failure_micro_usd,
               verification_micro_usd, duration_ms, executed_by_principal_id, execution_digest,
               provider_account_id, provider_version_tag, profile_key, domain,
               target_release_hash, proposal_id, scope_ref, workload_unit_key
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13,
               $14, $15, $16, $17,
               $18, $19, $20, $21,
               $22, $23, $24, $25
             )
             RETURNING ${EXPERIMENT_ARM_EXECUTION_COLUMNS}`,
            [
              newExecutionId,
              tx.companyId,
              targetExpId,
              varRow.id,
              targetAssignId,
              varRow.namespace_key,
              varRow.capability_version_id,
              resolvedOutputSha256,
              resolvedVerdict,
              resolvedDirect.toString(),
              resolvedEmbedding.toString(),
              resolvedToolSandbox.toString(),
              resolvedRetryFailure.toString(),
              resolvedVerification.toString(),
              resolvedDurationMs,
              tx.actor.principalId,
              executionDigest,
              targetProviderAccountId,
              resolvedProviderVersionTag,
              profileKey,
              domain,
              targetReleaseHash,
              targetProposalId,
              scopeRef,
              workloadUnitKey,
            ],
          );

          const view = mapExperimentArmExecutionRow(insertRes.rows[0]!, {
            armCode: varRow.arm_code,
            sampleKey: assignRow.sample_key,
          });
          return {
            result: view,
            targetType: 'experiment_arm_execution',
            targetId: newExecutionId,
            auditSummary: `Executed arm '${varRow.arm_code}' assignment ${targetAssignId} in namespace '${varRow.namespace_key}' (executionId=${newExecutionId})`,
            events: [
              {
                eventType: 'experiment.arm_executed',
                aggregateType: 'experiment',
                aggregateId: targetExpId,
                correlationKey: targetExpId,
                payload: {
                  experimentId: targetExpId,
                  variantId: varRow.id,
                  assignmentId: targetAssignId,
                  executionId: newExecutionId,
                  armCode: varRow.arm_code,
                  namespaceKey: varRow.namespace_key,
                  pinnedCapabilityVersionId: varRow.capability_version_id,
                  outputSha256: resolvedOutputSha256,
                  ...provenanceDigestFields,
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
 * Records an immutable revisioned outcome for a frozen `experiment_assignment` (`RouteOrgRequest`).
 * Enforces canonical lock order (`experiment -> experiment_variant -> experiment_assignment`),
 * hard namespace isolation, AND mandatory `opc.experiment_arm_execution` provenance verification
 * (B2 F-006: rejects missing, cross-arm, cross-assignment, or cost/hash-tampered submissions
 * with `FORBIDDEN` + durable post-rollback `DENY` audit).
 */
export async function recordExperimentOutcome(
  bus: CommandBus,
  input: RecordExperimentOutcomeInput,
): Promise<CommandExecutionResult<ExperimentOutcomeView>> {
  const targetExpId = experimentId(input.experimentId);
  const targetVarId = variantId(input.variantId);
  const targetAssignId = assertUuidString(input.assignmentId, 'assignmentId');
  const targetExecutionId = assertUuidString(input.executionId, 'executionId');
  const namespaceKey = assertNonEmptyText(input.namespaceKey, 'namespaceKey');
  const verdict = assertValidEnum<EvaluationVerdict>(
    input.verdict,
    EVALUATION_VERDICT_SET,
    'verdict',
  );
  const suppliedOutputSha256 =
    input.outputSha256 !== undefined
      ? input.outputSha256 !== null
        ? assertSha256Hex(input.outputSha256, 'outputSha256')
        : null
      : undefined;
  const suppliedDirectInference =
    input.directInferenceMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.directInferenceMicroUsd, 'directInferenceMicroUsd')
      : undefined;
  const suppliedEmbedding =
    input.embeddingMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.embeddingMicroUsd, 'embeddingMicroUsd')
      : undefined;
  const suppliedToolSandbox =
    input.toolSandboxMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.toolSandboxMicroUsd, 'toolSandboxMicroUsd')
      : undefined;
  const suppliedRetryFailure =
    input.retryFailureMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.retryFailureMicroUsd, 'retryFailureMicroUsd')
      : undefined;
  const suppliedVerification =
    input.verificationMicroUsd !== undefined
      ? assertMicroUsdBigInt(input.verificationMicroUsd, 'verificationMicroUsd')
      : undefined;
  const suppliedDurationMs =
    input.durationMs !== undefined
      ? assertNonNegativePgInt32(input.durationMs, 'durationMs')
      : undefined;
  const humanMinutes = assertNonNegativePgInt32(input.humanMinutes ?? 0, 'humanMinutes');
  const evidenceRef = normalizeOptionalNonEmptyText(input.evidenceRef, 'evidenceRef');

  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<ExperimentOutcomeView>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: input.idempotencyKey,
        payload: {
          action: 'record_experiment_outcome',
          experimentId: targetExpId,
          variantId: targetVarId,
          assignmentId: targetAssignId,
          executionId: targetExecutionId,
          namespaceKey,
          verdict,
          outputSha256: suppliedOutputSha256 ?? null,
          directInferenceMicroUsd: suppliedDirectInference?.toString() ?? null,
          embeddingMicroUsd: suppliedEmbedding?.toString() ?? null,
          toolSandboxMicroUsd: suppliedToolSandbox?.toString() ?? null,
          retryFailureMicroUsd: suppliedRetryFailure?.toString() ?? null,
          verificationMicroUsd: suppliedVerification?.toString() ?? null,
          durationMs: suppliedDurationMs ?? null,
          humanMinutes,
          evidenceRef,
        },
        resolveAuthContext: async (tx) =>
          await collectNestedCompanyContext(tx.client, tx.companyId, [
            { table: 'opc.experiment', id: targetExpId },
            { table: 'opc.experiment_variant', id: targetVarId },
            { table: 'opc.experiment_assignment', id: targetAssignId },
            { table: 'opc.experiment_arm_execution', id: targetExecutionId },
          ]),
        handler: async (tx) => {
          // Canonical lock order: experiment -> experiment_variant -> experiment_assignment
          const expRes = await tx.client.query<RawExperimentRow>(
            `SELECT ${EXPERIMENT_COLUMNS}
             FROM opc.experiment
             WHERE company_id = $1 AND id = $2
             FOR UPDATE`,
            [tx.companyId, targetExpId],
          );
          const expRow = expRes.rows[0];
          if (expRow === undefined) {
            throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
          }
          if (expRow.status !== 'RUNNING') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot record outcome when experiment is in ${expRow.status} status`,
              { experimentId: targetExpId, status: expRow.status },
            );
          }

          const varRes = await tx.client.query<RawExperimentVariantRow>(
            `SELECT ${EXPERIMENT_VARIANT_COLUMNS}
             FROM opc.experiment_variant
             WHERE company_id = $1 AND id = $2 AND experiment_id = $3
             FOR UPDATE`,
            [tx.companyId, targetVarId, targetExpId],
          );
          const varRow = varRes.rows[0];
          if (varRow === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Experiment variant not found or access denied',
            );
          }

          if (namespaceKey !== varRow.namespace_key) {
            const reason = 'Experiment namespace isolation violation';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'experiment_variant',
              targetId: targetVarId,
              reason,
              metadata: {
                experimentId: targetExpId,
                variantId: targetVarId,
                assignmentId: targetAssignId,
                executionId: targetExecutionId,
                expectedNamespaceKey: varRow.namespace_key,
                suppliedNamespaceKey: namespaceKey,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              experimentId: targetExpId,
              variantId: targetVarId,
              expectedNamespaceKey: varRow.namespace_key,
              suppliedNamespaceKey: namespaceKey,
            });
          }

          const assignRes = await tx.client.query<RawExperimentAssignmentRow>(
            `SELECT company_id, id, experiment_id, variant_id, sample_key, created_at
             FROM opc.experiment_assignment
             WHERE company_id = $1
               AND id = $2
               AND experiment_id = $3
               AND variant_id = $4
             FOR UPDATE`,
            [tx.companyId, targetAssignId, targetExpId, targetVarId],
          );
          if (assignRes.rows[0] === undefined) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'Experiment assignment not found for (experimentId, variantId)',
            );
          }

          // Verify authoritative immutable opc.experiment_arm_execution provenance (B2 F-006).
          const execRes = await tx.client.query<RawExperimentArmExecutionRow>(
            `SELECT ${EXPERIMENT_ARM_EXECUTION_COLUMNS}
             FROM opc.experiment_arm_execution
             WHERE company_id = $1 AND id = $2`,
            [tx.companyId, targetExecutionId],
          );
          const execRow = execRes.rows[0];
          if (execRow === undefined) {
            const reason = 'Experiment outcome requires a verified experiment_arm_execution record';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'experiment_outcome',
              targetId: targetAssignId,
              reason,
              metadata: {
                experimentId: targetExpId,
                variantId: targetVarId,
                assignmentId: targetAssignId,
                executionId: targetExecutionId,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              experimentId: targetExpId,
              variantId: targetVarId,
              assignmentId: targetAssignId,
              executionId: targetExecutionId,
            });
          }

          if (
            execRow.experiment_id !== targetExpId ||
            execRow.variant_id !== targetVarId ||
            execRow.assignment_id !== targetAssignId ||
            execRow.namespace_key !== varRow.namespace_key ||
            execRow.pinned_capability_version_id !== varRow.capability_version_id
          ) {
            const reason =
              'Experiment execution provenance mismatch: executionId does not belong to (experimentId, variantId, assignmentId, namespaceKey, pinnedCapabilityVersionId)';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'experiment_outcome',
              targetId: targetAssignId,
              reason,
              metadata: {
                experimentId: targetExpId,
                variantId: targetVarId,
                assignmentId: targetAssignId,
                executionId: targetExecutionId,
                execExperimentId: execRow.experiment_id,
                execVariantId: execRow.variant_id,
                execAssignmentId: execRow.assignment_id,
                execNamespaceKey: execRow.namespace_key,
                execPinnedCapabilityVersionId: execRow.pinned_capability_version_id,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              experimentId: targetExpId,
              variantId: targetVarId,
              assignmentId: targetAssignId,
              executionId: targetExecutionId,
            });
          }

          const authDirectInference = nonNegativeMicroUsd(
            parseBigIntColumn(
              execRow.direct_inference_micro_usd,
              'experiment_arm_execution.direct_inference_micro_usd',
            ),
          );
          const authEmbedding = nonNegativeMicroUsd(
            parseBigIntColumn(
              execRow.embedding_micro_usd,
              'experiment_arm_execution.embedding_micro_usd',
            ),
          );
          const authToolSandbox = nonNegativeMicroUsd(
            parseBigIntColumn(
              execRow.tool_sandbox_micro_usd,
              'experiment_arm_execution.tool_sandbox_micro_usd',
            ),
          );
          const authRetryFailure = nonNegativeMicroUsd(
            parseBigIntColumn(
              execRow.retry_failure_micro_usd,
              'experiment_arm_execution.retry_failure_micro_usd',
            ),
          );
          const authVerification = nonNegativeMicroUsd(
            parseBigIntColumn(
              execRow.verification_micro_usd,
              'experiment_arm_execution.verification_micro_usd',
            ),
          );
          const authDurationMs = parseSafeIntColumn(
            execRow.duration_ms,
            'experiment_arm_execution.duration_ms',
          );
          const authOutputSha256 = execRow.output_sha256;
          const authVerdict = execRow.evaluated_verdict;

          const tamperedFields: string[] = [];
          if (verdict !== authVerdict) {
            tamperedFields.push('verdict');
          }
          if (suppliedOutputSha256 !== undefined && suppliedOutputSha256 !== authOutputSha256) {
            tamperedFields.push('outputSha256');
          }
          if (
            suppliedDirectInference !== undefined &&
            suppliedDirectInference !== authDirectInference
          ) {
            tamperedFields.push('directInferenceMicroUsd');
          }
          if (suppliedEmbedding !== undefined && suppliedEmbedding !== authEmbedding) {
            tamperedFields.push('embeddingMicroUsd');
          }
          if (suppliedToolSandbox !== undefined && suppliedToolSandbox !== authToolSandbox) {
            tamperedFields.push('toolSandboxMicroUsd');
          }
          if (suppliedRetryFailure !== undefined && suppliedRetryFailure !== authRetryFailure) {
            tamperedFields.push('retryFailureMicroUsd');
          }
          if (suppliedVerification !== undefined && suppliedVerification !== authVerification) {
            tamperedFields.push('verificationMicroUsd');
          }
          if (suppliedDurationMs !== undefined && suppliedDurationMs !== authDurationMs) {
            tamperedFields.push('durationMs');
          }

          if (tamperedFields.length > 0) {
            const reason = `Experiment outcome values disagree with authoritative arm execution receipt: ${tamperedFields.join(', ')}`;
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'experiment_outcome',
              targetId: targetAssignId,
              reason,
              metadata: {
                experimentId: targetExpId,
                variantId: targetVarId,
                assignmentId: targetAssignId,
                executionId: targetExecutionId,
                tamperedFields,
              },
            });
            throw new OpcError('FORBIDDEN', reason, {
              experimentId: targetExpId,
              variantId: targetVarId,
              assignmentId: targetAssignId,
              executionId: targetExecutionId,
              tamperedFields,
            });
          }

          const revRes = await tx.client.query<{ readonly max_rev: string | number }>(
            `SELECT COALESCE(MAX(revision), 0) AS max_rev
             FROM opc.experiment_outcome
             WHERE company_id = $1 AND assignment_id = $2`,
            [tx.companyId, targetAssignId],
          );
          const nextRevision =
            parseSafeIntColumn(revRes.rows[0]?.max_rev ?? 0, 'experiment_outcome.max_rev') + 1;

          const newOutcomeId = randomUUID();
          const insertedRes = await tx.client.query<RawExperimentOutcomeRow>(
            `INSERT INTO opc.experiment_outcome (
               company_id, id, experiment_id, variant_id, assignment_id, execution_id, revision, verdict,
               output_sha256, direct_inference_micro_usd, embedding_micro_usd, tool_sandbox_micro_usd,
               retry_failure_micro_usd, verification_micro_usd, duration_ms, human_minutes,
               evidence_ref, recorded_by_principal_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7, $8,
               $9, $10, $11, $12,
               $13, $14, $15, $16,
               $17, $18
             )
             RETURNING ${EXPERIMENT_OUTCOME_COLUMNS}`,
            [
              tx.companyId,
              newOutcomeId,
              targetExpId,
              targetVarId,
              targetAssignId,
              targetExecutionId,
              nextRevision,
              verdict,
              authOutputSha256,
              authDirectInference.toString(),
              authEmbedding.toString(),
              authToolSandbox.toString(),
              authRetryFailure.toString(),
              authVerification.toString(),
              authDurationMs,
              humanMinutes,
              evidenceRef,
              tx.actor.principalId,
            ],
          );

          const view = mapExperimentOutcomeRow(insertedRes.rows[0]!);
          return {
            result: view,
            targetType: 'experiment_outcome',
            targetId: newOutcomeId,
            auditSummary: `Recorded ${verdict} outcome rev ${nextRevision} for arm '${varRow.arm_code}' assignment ${targetAssignId} (executionId=${targetExecutionId})`,
            events: [
              {
                eventType: 'experiment.outcome_recorded',
                aggregateType: 'experiment',
                aggregateId: targetExpId,
                correlationKey: targetExpId,
                payload: {
                  experimentId: targetExpId,
                  variantId: targetVarId,
                  assignmentId: targetAssignId,
                  executionId: targetExecutionId,
                  outcomeId: newOutcomeId,
                  armCode: varRow.arm_code,
                  namespaceKey,
                  revision: nextRevision,
                  verdict,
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
 * Transitions an experiment to `COMPLETED` or `ABORTED` (`PublishCapability`, `human | service` only).
 */
export async function completeExperiment(
  bus: CommandBus,
  input: CompleteExperimentInput,
): Promise<CommandExecutionResult<ExperimentView>> {
  const targetExpId = experimentId(input.experimentId);
  const targetStatus = input.targetStatus ?? 'COMPLETED';
  if (targetStatus !== 'COMPLETED' && targetStatus !== 'ABORTED') {
    throw new OpcError(
      'VALIDATION_ERROR',
      `completeExperiment targetStatus must be 'COMPLETED' or 'ABORTED'`,
      { targetStatus },
    );
  }
  const reason = input.reason !== undefined ? input.reason.trim() : '';

  return await bus.execute<ExperimentView>({
    command: 'PublishCapability',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: input.idempotencyKey,
    payload: {
      action: 'complete_experiment',
      experimentId: targetExpId,
      targetStatus,
      reason,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.experiment', id: targetExpId },
      ]),
    handler: async (tx) => {
      const expRes = await tx.client.query<RawExperimentRow>(
        `SELECT ${EXPERIMENT_COLUMNS}
         FROM opc.experiment
         WHERE company_id = $1 AND id = $2
         FOR UPDATE`,
        [tx.companyId, targetExpId],
      );
      const expRow = expRes.rows[0];
      if (expRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
      }

      assertExperimentStatusTransition(expRow.status, targetStatus);

      const updatedRes = await tx.client.query<RawExperimentRow>(
        `UPDATE opc.experiment
         SET status = $3,
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2
         RETURNING ${EXPERIMENT_COLUMNS}`,
        [tx.companyId, targetExpId, targetStatus],
      );

      const view = mapExperimentRow(updatedRes.rows[0]!);
      const eventType =
        targetStatus === 'COMPLETED' ? 'experiment.completed' : 'experiment.aborted';

      return {
        result: view,
        targetType: 'experiment',
        targetId: targetExpId,
        auditSummary: `Transitioned experiment ${targetExpId} to ${targetStatus}`,
        events: [
          {
            eventType,
            aggregateType: 'experiment',
            aggregateId: targetExpId,
            correlationKey: targetExpId,
            payload: {
              experimentId: targetExpId,
              previousStatus: expRow.status,
              status: targetStatus,
              reason,
            },
          },
        ],
      };
    },
  });
}

/**
 * Evaluates full-cost A/B/C/Frozen-C experiment economics using exact `BigInt` micro-USD
 * accounting (`QueryAuthorizedView`). Missing/unrecorded frozen assignments are NEVER dropped
 * and always count as `UNKNOWN` in the pass-rate denominator.
 */
export async function evaluateExperimentReport(
  bus: CommandBus,
  input: EvaluateExperimentReportInput,
): Promise<CommandExecutionResult<ExperimentReportResult>> {
  const targetExpId = experimentId(input.experimentId);

  return await bus.execute<ExperimentReportResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'EvaluateExperimentReport',
      experimentId: targetExpId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.experiment', id: targetExpId },
      ]),
    handler: async (tx) => {
      const expRes = await tx.client.query<RawExperimentRow>(
        `SELECT ${EXPERIMENT_COLUMNS}
         FROM opc.experiment
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, targetExpId],
      );
      const expRow = expRes.rows[0];
      if (expRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
      }
      const expView = mapExperimentRow(expRow);
      if (expView.status === 'DRAFT') {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Cannot evaluate experiment report while experiment is in DRAFT status',
          { experimentId: targetExpId, status: expView.status },
        );
      }

      const variantsRes = await tx.client.query<RawExperimentVariantRow>(
        `SELECT ${EXPERIMENT_VARIANT_COLUMNS}
         FROM opc.experiment_variant
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY id ASC`,
        [tx.companyId, targetExpId],
      );
      const variantViews = variantsRes.rows.map(mapExperimentVariantRow);
      if (!variantViews.some((v) => v.role === 'BASELINE')) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Experiment does not have a BASELINE variant',
          { experimentId: targetExpId },
        );
      }

      const assignRes = await tx.client.query<RawExperimentAssignmentRow>(
        `SELECT company_id, id, experiment_id, variant_id, sample_key, created_at
         FROM opc.experiment_assignment
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY variant_id ASC, id ASC`,
        [tx.companyId, targetExpId],
      );
      if (assignRes.rows.length === 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'Experiment has no frozen sample assignments yet',
          { experimentId: targetExpId },
        );
      }

      const assignmentsByVariant = new Map<string, RawExperimentAssignmentRow[]>();
      for (const aRow of assignRes.rows) {
        const list = assignmentsByVariant.get(aRow.variant_id);
        if (list !== undefined) {
          list.push(aRow);
        } else {
          assignmentsByVariant.set(aRow.variant_id, [aRow]);
        }
      }

      const latestOutcomesRes = await tx.client.query<RawExperimentOutcomeRow>(
        `SELECT DISTINCT ON (assignment_id)
           ${EXPERIMENT_OUTCOME_COLUMNS}
         FROM opc.experiment_outcome
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY assignment_id ASC, revision DESC`,
        [tx.companyId, targetExpId],
      );
      const outcomeByAssignmentId = new Map<string, RawExperimentOutcomeRow>();
      for (const oRow of latestOutcomesRes.rows) {
        outcomeByAssignmentId.set(oRow.assignment_id, oRow);
      }

      const armInputs: AbcArmEconomicsInput[] = [];
      const armDetails: ExperimentArmAuditDetail[] = [];
      const unverifiedLegacyByArmCode = new Map<string, number>();
      let baselineUnverifiedLegacyCount = 0;
      let totalUnverifiedLegacyCount = 0;

      for (const varRow of variantsRes.rows) {
        const varAssignments = assignmentsByVariant.get(varRow.id) ?? [];
        const sampleCount = varAssignments.length;
        if (sampleCount === 0) {
          throw new OpcError(
            'VALIDATION_ERROR',
            `Variant arm '${varRow.arm_code}' has zero frozen assignments`,
            { experimentId: targetExpId, variantId: varRow.id },
          );
        }

        let verifiedPassCount = 0;
        let failedCount = 0;
        let unknownCount = 0;
        let recordedOutcomesCount = 0;
        let missingOutcomesCount = 0;
        let unverifiedLegacyCount = 0;

        let directInference = 0n;
        let embedding = 0n;
        let toolSandbox = 0n;
        let retryFailure = 0n;
        let verification = 0n;
        let totalDurationMs = 0;
        let totalHumanMinutes = 0;

        for (const aRow of varAssignments) {
          const outcome = outcomeByAssignmentId.get(aRow.id);
          if (outcome === undefined) {
            unknownCount += 1;
            missingOutcomesCount += 1;
            continue;
          }

          recordedOutcomesCount += 1;
          if (outcome.execution_id === null) {
            unverifiedLegacyCount += 1;
          }
          if (outcome.verdict === 'PASS') {
            verifiedPassCount += 1;
          } else if (outcome.verdict === 'FAIL') {
            failedCount += 1;
          } else {
            unknownCount += 1;
          }

          directInference += parseBigIntColumn(
            outcome.direct_inference_micro_usd,
            'experiment_outcome.direct_inference_micro_usd',
          );
          embedding += parseBigIntColumn(
            outcome.embedding_micro_usd,
            'experiment_outcome.embedding_micro_usd',
          );
          toolSandbox += parseBigIntColumn(
            outcome.tool_sandbox_micro_usd,
            'experiment_outcome.tool_sandbox_micro_usd',
          );
          retryFailure += parseBigIntColumn(
            outcome.retry_failure_micro_usd,
            'experiment_outcome.retry_failure_micro_usd',
          );
          verification += parseBigIntColumn(
            outcome.verification_micro_usd,
            'experiment_outcome.verification_micro_usd',
          );
          totalDurationMs += parseSafeIntColumn(
            outcome.duration_ms,
            'experiment_outcome.duration_ms',
          );
          totalHumanMinutes += parseSafeIntColumn(
            outcome.human_minutes,
            'experiment_outcome.human_minutes',
          );
        }

        unverifiedLegacyByArmCode.set(varRow.arm_code, unverifiedLegacyCount);
        totalUnverifiedLegacyCount += unverifiedLegacyCount;
        if (varRow.role === 'BASELINE') {
          baselineUnverifiedLegacyCount += unverifiedLegacyCount;
        }

        const totalRdCost = nonNegativeMicroUsd(
          parseBigIntColumn(varRow.rd_cost_micro_usd, 'experiment_variant.rd_cost_micro_usd'),
        );
        const totalMaintenanceCost = nonNegativeMicroUsd(
          parseBigIntColumn(
            varRow.maintenance_cost_micro_usd,
            'experiment_variant.maintenance_cost_micro_usd',
          ),
        );

        const amortizedRdMicroUsd = amortizeMicroUsd(
          totalRdCost,
          sampleCount,
          expView.amortizationRuns,
        );
        const amortizedMaintenanceMicroUsd = amortizeMicroUsd(
          totalMaintenanceCost,
          sampleCount,
          expView.amortizationRuns,
        );

        const avgLatencyMs = totalDurationMs / sampleCount;

        armInputs.push({
          armCode: varRow.arm_code,
          role: varRow.role,
          sampleCount,
          verifiedPassCount,
          failedCount,
          unknownCount,
          directInferenceMicroUsd: nonNegativeMicroUsd(directInference),
          embeddingMicroUsd: nonNegativeMicroUsd(embedding),
          toolSandboxMicroUsd: nonNegativeMicroUsd(toolSandbox),
          retryFailureMicroUsd: nonNegativeMicroUsd(retryFailure),
          verificationMicroUsd: nonNegativeMicroUsd(verification),
          amortizedRdMicroUsd,
          amortizedMaintenanceMicroUsd,
          avgLatencyMs,
          humanMinutes: totalHumanMinutes,
        });

        armDetails.push({
          armCode: varRow.arm_code,
          variantId: variantId(varRow.id),
          namespaceKey: varRow.namespace_key,
          totalHumanMinutes,
          recordedOutcomesCount,
          missingOutcomesCount,
          unverifiedLegacyCount,
        });
      }

      const rawEconomics = evaluateAbcExperimentEconomics({
        arms: armInputs,
        maxAllowedRegressionBps: expView.maxAllowedRegressionBps,
      });

      const aborted = expView.status === 'ABORTED';
      const comparisons: AbcVariantComparison[] = rawEconomics.comparisons.map((cmp) => {
        const variantLegacyCount = unverifiedLegacyByArmCode.get(cmp.armCode) ?? 0;
        const blockedByProvenance =
          aborted || baselineUnverifiedLegacyCount > 0 || variantLegacyCount > 0;
        return blockedByProvenance ? { ...cmp, promoteEligible: false } : cmp;
      });
      const economics: AbcEconomicsReport = { ...rawEconomics, comparisons };

      const assignmentCountPerArm = assignRes.rows.length / variantsRes.rows.length;
      const result: ExperimentReportResult = {
        experiment: expView,
        aborted,
        unverifiedLegacyCount: totalUnverifiedLegacyCount,
        variants: variantViews,
        assignmentCountPerArm,
        totalAssignments: assignRes.rows.length,
        baseline: economics.baseline,
        arms: economics.arms,
        comparisons,
        maxAllowedRegressionBps: economics.maxAllowedRegressionBps,
        economics,
        armDetails,
      };

      return {
        result,
        receiptResult: serializeForCommandReceipt(result) as ExperimentReportResult,
        targetType: 'experiment',
        targetId: targetExpId,
        auditSummary: `Evaluated full-cost A/B/C report for experiment ${targetExpId} (${variantsRes.rows.length} arms, ${assignRes.rows.length} assignments)`,
      };
    },
  });
}

/**
 * Lists tenant experiments with variant, assignment, and latest outcome counts (`QueryAuthorizedView`).
 */
export async function listExperiments(
  bus: CommandBus,
  input: ListExperimentsInput,
): Promise<CommandExecutionResult<readonly ExperimentListEntryView[]>> {
  const statusFilter =
    input.status !== undefined
      ? assertValidEnum<ExperimentStatus>(input.status, EXPERIMENT_STATUS_SET, 'status')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  return await bus.execute<readonly ExperimentListEntryView[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListExperiments',
      status: statusFilter,
      limit,
    },
    handler: async (tx) => {
      const res = await tx.client.query<RawExperimentListRow>(
        `SELECT
           e.company_id, e.id, e.name, e.status, e.protocol_hash, e.dataset_ref, e.holdout_hash,
           e.rubric_hash, e.max_allowed_regression_bps, e.amortization_runs,
           e.created_by_principal_id, e.version, e.created_at, e.updated_at,
           (SELECT COUNT(*) FROM opc.experiment_variant ev
            WHERE ev.company_id = e.company_id AND ev.experiment_id = e.id) AS variant_count,
           (SELECT COUNT(*) FROM opc.experiment_assignment ea
            WHERE ea.company_id = e.company_id AND ea.experiment_id = e.id) AS assignment_count,
           (SELECT COUNT(DISTINCT eo.assignment_id) FROM opc.experiment_outcome eo
            WHERE eo.company_id = e.company_id AND eo.experiment_id = e.id) AS latest_outcome_count
         FROM opc.experiment e
         WHERE e.company_id = $1
           AND ($2::text IS NULL OR e.status = $2)
         ORDER BY e.created_at DESC, e.id ASC
         LIMIT $3`,
        [tx.companyId, statusFilter, limit],
      );

      const entries: ExperimentListEntryView[] = res.rows.map((row) => ({
        ...mapExperimentRow(row),
        variantCount: parseSafeIntColumn(row.variant_count, 'experiment.variant_count'),
        assignmentCount: parseSafeIntColumn(row.assignment_count, 'experiment.assignment_count'),
        latestOutcomeCount: parseSafeIntColumn(
          row.latest_outcome_count,
          'experiment.latest_outcome_count',
        ),
      }));

      return {
        result: entries,
        targetType: 'experiment',
        targetId: tx.companyId,
        auditSummary: `Listed ${entries.length} experiment(s)`,
      };
    },
  });
}

/**
 * Retrieves detailed view of an experiment with variants, assignment counts, and latest outcome counts
 * (`QueryAuthorizedView`).
 */
export async function getExperiment(
  bus: CommandBus,
  input: GetExperimentInput,
): Promise<CommandExecutionResult<GetExperimentResult>> {
  const targetExpId = experimentId(input.experimentId);

  return await bus.execute<GetExperimentResult>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'GetExperiment',
      experimentId: targetExpId,
    },
    resolveAuthContext: async (tx) =>
      await collectNestedCompanyContext(tx.client, tx.companyId, [
        { table: 'opc.experiment', id: targetExpId },
      ]),
    handler: async (tx) => {
      const expRes = await tx.client.query<RawExperimentRow>(
        `SELECT ${EXPERIMENT_COLUMNS}
         FROM opc.experiment
         WHERE company_id = $1 AND id = $2`,
        [tx.companyId, targetExpId],
      );
      const expRow = expRes.rows[0];
      if (expRow === undefined) {
        throw new OpcError('NOT_FOUND_OR_FORBIDDEN', 'Experiment not found or access denied');
      }

      const variantsRes = await tx.client.query<RawExperimentVariantRow>(
        `SELECT ${EXPERIMENT_VARIANT_COLUMNS}
         FROM opc.experiment_variant
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY id ASC`,
        [tx.companyId, targetExpId],
      );

      const assignCountRes = await tx.client.query<{
        readonly variant_id: string;
        readonly cnt: string | number;
      }>(
        `SELECT variant_id, COUNT(*) AS cnt
         FROM opc.experiment_assignment
         WHERE company_id = $1 AND experiment_id = $2
         GROUP BY variant_id`,
        [tx.companyId, targetExpId],
      );
      const assignCountMap = new Map<string, number>();
      let totalAssignments = 0;
      for (const row of assignCountRes.rows) {
        const cnt = parseSafeIntColumn(row.cnt, 'experiment_assignment.count');
        assignCountMap.set(row.variant_id, cnt);
        totalAssignments += cnt;
      }

      const latestOutcomeRes = await tx.client.query<{
        readonly variant_id: string;
        readonly verdict: EvaluationVerdict;
      }>(
        `SELECT DISTINCT ON (assignment_id)
           variant_id, verdict
         FROM opc.experiment_outcome
         WHERE company_id = $1 AND experiment_id = $2
         ORDER BY assignment_id ASC, revision DESC`,
        [tx.companyId, targetExpId],
      );

      const statsByVariant = new Map<
        string,
        { total: number; pass: number; fail: number; unknown: number }
      >();
      let totalLatestOutcomes = 0;
      for (const row of latestOutcomeRes.rows) {
        totalLatestOutcomes += 1;
        let s = statsByVariant.get(row.variant_id);
        if (s === undefined) {
          s = { total: 0, pass: 0, fail: 0, unknown: 0 };
          statsByVariant.set(row.variant_id, s);
        }
        s.total += 1;
        if (row.verdict === 'PASS') {
          s.pass += 1;
        } else if (row.verdict === 'FAIL') {
          s.fail += 1;
        } else {
          s.unknown += 1;
        }
      }

      const variants: ExperimentVariantDetailView[] = variantsRes.rows.map((row) => {
        const stats = statsByVariant.get(row.id) ?? {
          total: 0,
          pass: 0,
          fail: 0,
          unknown: 0,
        };
        const assignmentCount = assignCountMap.get(row.id) ?? 0;
        return {
          ...mapExperimentVariantRow(row),
          assignmentCount,
          latestOutcomeCount: stats.total,
          missingOutcomeCount: assignmentCount - stats.total,
          passCount: stats.pass,
          failCount: stats.fail,
          unknownCount: stats.unknown,
        };
      });

      return {
        result: {
          experiment: mapExperimentRow(expRow),
          variants,
          totalAssignments,
          totalLatestOutcomes,
        },
        targetType: 'experiment',
        targetId: targetExpId,
        auditSummary: `Inspected experiment ${targetExpId}`,
      };
    },
  });
}
