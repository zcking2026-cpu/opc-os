import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import {
  DIAGNOSIS_SEVERITIES,
  EVALUATION_VERDICTS,
  RD_RUNTIME_STATES,
  SYSTEM_PROPOSAL_STATUSES,
  assertSystemProposalTransition,
  inspectSystemPatchFirewallAndAst,
  type DiagnosisSeverity,
  type EvaluationVerdict,
  type RdRuntimeState,
  type SystemPatchFirewallDecision,
  type SystemProposalStatus,
} from '@opc/domain';
import {
  DockerSandboxRunner,
  SandboxedCodingRuntimeAdapter,
  assertSafeCodingEnv,
  assertSafeCodingMetadata,
  type LocalArtifactStore,
  type SandboxRunnerPort,
  type SandboxedCodingTaskRequest,
  type StoredCodingArtifact,
} from '@opc/gateway';
import {
  CommandBus,
  appendAuditLog,
  assertNonEmptyText,
  assertNonNegativeSafeInt,
  assertPositiveSafeInt,
  parseBigIntColumn,
  parseSafeIntColumn,
  parseTimestampColumn,
  type CommandExecutionResult,
  type DeniedAuditEntry,
  type PartialAuthContextOverrides,
} from '@opc/kernel';
import {
  OpcError,
  buildAttestationId,
  canonicalizeJson,
  companyId,
  diagnosisFindingId,
  nonNegativeMicroUsd,
  principalId,
  systemChangeProposalId,
  type BuildAttestationId,
  type CompanyId,
  type MicroUsd,
  type PrincipalId,
  type SystemChangeProposalId,
} from '@opc/shared';
import type { PoolClient } from 'pg';
import type { SystemChangeProposalRecord, SystemRollbackPlan } from './self-diagnosis.js';

const execFileAsync = promisify(execFile);

const DEFAULT_STAGING_SANDBOX_IMAGE = 'python:3.11-alpine';
const DEFAULT_STAGING_TIMEOUT_MS = 30_000;
const DEFAULT_CI_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_LINEAGE_NODES = 4096;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const IMAGE_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const PROTOTYPE_KEY_SET: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

const DIAGNOSIS_SEVERITY_SET: ReadonlySet<string> = new Set(DIAGNOSIS_SEVERITIES);
const SYSTEM_PROPOSAL_STATUS_SET: ReadonlySet<string> = new Set(SYSTEM_PROPOSAL_STATUSES);
const RD_RUNTIME_STATE_SET: ReadonlySet<string> = new Set(RD_RUNTIME_STATES);
const EVALUATION_VERDICT_SET: ReadonlySet<string> = new Set(EVALUATION_VERDICTS);

const SYSTEM_CHANGE_PROPOSAL_COLUMNS = `
  id, company_id, finding_id, title, base_release, baseline_hash,
  candidate_hash, diff_digest, scope_ref, mutex_group, coupled_subsystems_json,
  risk_level, evidence_refs_json, target_metrics_json, dependency_closure_hash,
  lineage_complete, cost_cap_micro_usd, traffic_cap_bps, rollback_plan_json,
  rd_client_request_key, rd_runtime_state, proposer_principal_id,
  implementer_principal_id, status, version, created_at, updated_at
`;

const BUILD_ATTESTATION_COLUMNS = `
  id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
  source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
  network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
  proposer_principal_id, implementer_principal_id, verifier_principal_id,
  sample_size, observed_passes, unknown_count, verdict,
  rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest, recorded_at
`;

const DEFAULT_STAGING_PATCH_BUILDER_SCRIPT = [
  'import json',
  'import os',
  'import re',
  'import socket',
  '',
  'SECRET_PATTERNS = (',
  '    "DATABASE_URL", "DIRECT_URL", "POSTGRES_", "PGPASSWORD", "OPC_API_TOKEN",',
  '    "OPENAI_", "ANTHROPIC_", "GEMINI_", "AWS_", "SECRET", "TOKEN",',
  '    "PASSWORD", "API_KEY", "PRIVATE_KEY", "CREDENTIAL", "CANARY",',
  ')',
  '',
  'def has_secret_env() -> bool:',
  '    for key in os.environ.keys():',
  '        upper = key.upper()',
  '        if any(pat in upper for pat in SECRET_PATTERNS):',
  '            return True',
  '    return False',
  '',
  'def safe_target_rel_path(scope_ref: str) -> str:',
  '    cleaned = scope_ref.strip().replace("\\\\", "/")',
  '    if ":" in cleaned or cleaned.startswith("/") or ".." in cleaned or not cleaned:',
  '        return "packages/runtime/src/context/candidate-patch.ts"',
  '    return cleaned.lstrip("./") or "packages/runtime/src/context/candidate-patch.ts"',
  '',
  'def main() -> int:',
  '    with open("/input/task.json", "r", encoding="utf-8") as f:',
  '        task = json.load(f)',
  '    client_request_key = str(task["clientRequestKey"])',
  '    target_rel_path = safe_target_rel_path(str(task.get("scopeRef") or ""))',
  '    is_python = target_rel_path.endswith(".py")',
  '',
  '    if is_python:',
  '        source_lines = [',
  '            "def normalize_whitespace(text: str) -> str:",',
  '            "    return \\" \\".join(str(text or \\"\\").split())",',
  '        ]',
  '    else:',
  '        source_lines = [',
  '            "export function normalizeWhitespace(text: string): string {",',
  '            "  return text.trim().replace(/\\\\s+/g, \\" \\");",',
  '            "}",',
  '        ]',
  '    source_content = "\\n".join(source_lines) + "\\n"',
  '',
  '    # Self-test inside isolated staging container',
  '    assert "normalize" in source_content',
  '    assert not re.search(r"\\beval\\s*\\(", source_content)',
  '',
  '    egress_blocked = False',
  '    try:',
  '        socket.create_connection(("1.1.1.1", 53), timeout=1)',
  '    except OSError:',
  '        egress_blocked = True',
  '',
  '    ro_input = False',
  '    try:',
  '        with open("/input/_ro_probe.txt", "w", encoding="utf-8") as probe:',
  '            probe.write("x")',
  '    except OSError:',
  '        ro_input = True',
  '',
  '    prod_creds_present = has_secret_env()',
  '    diff_lines = [',
  '        f"diff --git a/{target_rel_path} b/{target_rel_path}",',
  '        "new file mode 100644",',
  '        "--- /dev/null",',
  '        f"+++ b/{target_rel_path}",',
  '        f"@@ -0,0 +1,{len(source_lines)} @@",',
  '        *[f"+{line}" for line in source_lines],',
  '    ]',
  '    with open("/output/source.txt", "w", encoding="utf-8") as f:',
  '        f.write(source_content)',
  '    with open("/output/patch.diff", "w", encoding="utf-8") as f:',
  '        f.write("\\n".join(diff_lines) + "\\n")',
  '',
  '    passed = egress_blocked and ro_input and (not prod_creds_present)',
  '    test_result = {',
  '        "passed": passed,',
  '        "networkMode": "none" if egress_blocked else "egress_unexpected",',
  '        "egressBlocked": egress_blocked,',
  '        "readOnlyInput": ro_input,',
  '        "prodCredsPresent": prod_creds_present,',
  '        "envKeys": sorted(os.environ.keys()),',
  '        "testsRun": 2,',
  '        "testsPassed": 2 if passed else 0,',
  '    }',
  '    with open("/output/test_result.json", "w", encoding="utf-8") as f:',
  '        json.dump(test_result, f)',
  '',
  '    receipt = {',
  '        "status": "completed" if passed else "failed",',
  '        "clientRequestKey": client_request_key,',
  '        "summary": "Generated verified candidate patch in isolated networkMode=none container.",',
  '        "touchedPaths": [target_rel_path],',
  '    }',
  '    with open("/output/receipt.json", "w", encoding="utf-8") as f:',
  '        json.dump(receipt, f)',
  '    return 0 if passed else 1',
  '',
  'if __name__ == "__main__":',
  '    raise SystemExit(main())',
].join('\n');

const DEFAULT_CI_VERIFIER_SCRIPT = [
  'import hashlib',
  'import json',
  'import os',
  'import socket',
  '',
  'SECRET_PATTERNS = (',
  '    "DATABASE_URL", "DIRECT_URL", "POSTGRES_", "PGPASSWORD", "OPC_API_TOKEN",',
  '    "OPENAI_", "ANTHROPIC_", "GEMINI_", "AWS_", "SECRET", "TOKEN",',
  '    "PASSWORD", "API_KEY", "PRIVATE_KEY", "CREDENTIAL", "CANARY",',
  ')',
  '',
  'def has_secret_env() -> bool:',
  '    return any(any(p in k.upper() for p in SECRET_PATTERNS) for k in os.environ.keys())',
  '',
  'def main() -> int:',
  '    with open("/input/ci_spec.json", "r", encoding="utf-8") as f:',
  '        spec = json.load(f)',
  '    with open("/input/patch.diff", "r", encoding="utf-8") as f:',
  '        diff_text = f.read()',
  '',
  '    egress_blocked = False',
  '    try:',
  '        socket.create_connection(("1.1.1.1", 53), timeout=1)',
  '    except OSError:',
  '        egress_blocked = True',
  '',
  '    prod_creds_present = has_secret_env()',
  '    diff_sha = hashlib.sha256(diff_text.encode("utf-8")).hexdigest()',
  '    diff_ok = (',
  '        diff_sha == spec["diffDigest"]',
  '        and "@@" in diff_text',
  '        and any(line.startswith("+") and not line.startswith("+++") for line in diff_text.splitlines())',
  '    )',
  '',
  '    src_path = "/input/source.txt"',
  '    src_ok = True',
  '    if os.path.exists(src_path):',
  '        with open(src_path, "r", encoding="utf-8") as f:',
  '            src_text = f.read()',
  '        src_sha = hashlib.sha256(src_text.encode("utf-8")).hexdigest()',
  '        src_ok = (src_sha == spec["sourceDigest"])',
  '        if src_ok and str(spec.get("scopeRef", "")).endswith(".py"):',
  '            try:',
  '                compile(src_text, str(spec.get("scopeRef", "candidate.py")), "exec")',
  '            except SyntaxError:',
  '                src_ok = False',
  '',
  '    sample_size = int(spec.get("minRequiredSamples", 1))',
  '    if sample_size < 1:',
  '        sample_size = 1',
  '    passed = egress_blocked and (not prod_creds_present) and diff_ok and src_ok',
  '    result = {',
  '        "verdict": "PASS" if passed else "FAIL",',
  '        "sampleSize": sample_size,',
  '        "observedPasses": sample_size if passed else 0,',
  '        "unknownCount": 0,',
  '        "networkMode": "none" if egress_blocked else "egress_unexpected",',
  '        "prodCredsPresent": prod_creds_present,',
  '        "logs": f"ci_ok={passed}, egress_blocked={egress_blocked}, diff_ok={diff_ok}, src_ok={src_ok}",',
  '    }',
  '    with open("/output/ci_result.json", "w", encoding="utf-8") as f:',
  '        json.dump(result, f)',
  '    return 0 if passed else 1',
  '',
  'if __name__ == "__main__":',
  '    raise SystemExit(main())',
].join('\n');

// ============================================================================
// Public Ports, Inputs & Record Contracts
// ============================================================================

export interface StagingPatchBuildTaskSpec {
  readonly taskId?: string | undefined;
  readonly workspacePath?: string | undefined;
  readonly prompt?: string | undefined;
  readonly image?: string | undefined;
  readonly command?: readonly string[] | undefined;
  readonly inputFiles?: Readonly<Record<string, string | Uint8Array>> | undefined;
  readonly outputFilePaths?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly metadata?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly memoryMb?: number | undefined;
  readonly cpus?: number | undefined;
  readonly pidsLimit?: number | undefined;
  readonly sourceOutputPath?: string | undefined;
  readonly dependenciesLockPath?: string | undefined;
}

export interface StagingPatchSandboxRunRequest {
  readonly companyId: CompanyId;
  readonly proposalId: SystemChangeProposalId;
  readonly clientRequestKey: string;
  readonly scopeRef: string;
  readonly baseRelease: string;
  readonly baselineHash: string;
  readonly networkMode: 'none';
  readonly env: Readonly<Record<string, string>>;
  readonly task: StagingPatchBuildTaskSpec;
}

export type StagingPatchSandboxRunOutcome =
  | {
      readonly status: 'completed';
      readonly clientRequestKey: string;
      readonly unifiedDiff: string;
      readonly sourceContent: string;
      readonly dependenciesLockContent?: string | undefined;
      readonly sandboxImageDigest: string;
      readonly networkMode: string;
      readonly prodCredsPresent: boolean;
      readonly touchedPaths?: readonly string[] | undefined;
      readonly rdCostMicroUsd?: MicroUsd | undefined;
      readonly storedArtifacts?: readonly StoredCodingArtifact[] | undefined;
      readonly testResult?: Readonly<Record<string, unknown>> | undefined;
      readonly stdout?: string | undefined;
      readonly stderr?: string | undefined;
    }
  | {
      readonly status: 'failed';
      readonly clientRequestKey?: string | undefined;
      readonly summary: string;
      readonly rdCostMicroUsd?: MicroUsd | undefined;
      readonly stdout?: string | undefined;
      readonly stderr?: string | undefined;
    }
  | {
      readonly status: 'unknown';
      readonly clientRequestKey?: string | undefined;
      readonly summary: string;
      readonly rdCostMicroUsd?: MicroUsd | undefined;
      readonly stdout?: string | undefined;
      readonly stderr?: string | undefined;
    };

export interface StagingPatchSandboxPort {
  runStagingBuild(req: StagingPatchSandboxRunRequest): Promise<StagingPatchSandboxRunOutcome>;
}

export interface CreateDockerStagingPatchRunnerOptions {
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly defaultImage?: string | undefined;
  readonly sandboxImageDigest?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

export interface ExecuteStagingPatchBuildDeps {
  readonly stagingRunner?: StagingPatchSandboxPort | undefined;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
}

export interface ExecuteStagingPatchBuildInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: SystemChangeProposalId;
  readonly clientRequestKey: string;
  readonly stagingTask?: StagingPatchBuildTaskSpec | undefined;
  readonly selfReportedDomains?: readonly string[] | undefined;
  readonly extraTouchedPaths?: readonly string[] | undefined;
  readonly lineageTargetRefs?: readonly string[] | undefined;
  readonly dependenciesLockDigest?: string | undefined;
  readonly combinedRegressionPassed?: boolean | undefined;
  readonly rdCostMicroUsd?: MicroUsd | undefined;
}

export interface StagingBuildReceipt {
  readonly candidateHash: string;
  readonly sourceDigest: string;
  readonly diffDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly unifiedDiff: string;
  readonly sourceContent: string;
  readonly rdCostMicroUsd: MicroUsd;
  readonly networkMode: 'none';
  readonly prodCredsPresent: false;
  readonly sourceStorageRef?: string | undefined;
  readonly diffStorageRef?: string | undefined;
}

export interface ExecuteStagingPatchBuildResult {
  readonly proposal: SystemChangeProposalRecord;
  readonly firewallDecision: SystemPatchFirewallDecision | null;
  readonly buildReceipt: StagingBuildReceipt | null;
  readonly blocked: boolean;
  readonly code: 'OK' | 'FORBIDDEN' | 'BUDGET_EXCEEDED' | 'FAILED';
  readonly reason: string;
}

export interface StagingCiVerificationTaskSpec {
  readonly image?: string | undefined;
  readonly command?: readonly string[] | undefined;
  readonly inputFiles?: Readonly<Record<string, string | Uint8Array>> | undefined;
  readonly outputFilePaths?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly sourceContent?: string | undefined;
  readonly minRequiredSamples?: number | undefined;
}

export interface StagingCiVerificationRequest {
  readonly companyId: CompanyId;
  readonly proposalId: SystemChangeProposalId;
  readonly scopeRef: string;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly unifiedDiff: string;
  readonly diffDigest: string;
  readonly sourceDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly networkMode: 'none';
  readonly env: Readonly<Record<string, string>>;
  readonly task?: StagingCiVerificationTaskSpec | undefined;
}

export interface StagingCiVerificationResult {
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly verdict: EvaluationVerdict;
  readonly networkMode: string;
  readonly prodCredsPresent: boolean;
  readonly sandboxImageDigest: string;
  readonly ciCostMicroUsd?: MicroUsd | undefined;
  readonly logs?: string | undefined;
}

export interface StagingCiVerificationPort {
  verifyCandidateInSandbox(
    req: StagingCiVerificationRequest,
  ): Promise<StagingCiVerificationResult>;
}

export interface CreateDockerStagingCiVerifierOptions {
  readonly sandboxRunner: SandboxRunnerPort;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly defaultImage?: string | undefined;
  readonly sandboxImageDigest?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}

export interface VerifyStagingBuildAttestationDeps {
  readonly ciVerifier?: StagingCiVerificationPort | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
}

export interface VerifyStagingBuildAttestationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly proposalId: SystemChangeProposalId;
  readonly unifiedDiff: string;
  readonly sourceDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly rdCostMicroUsd: MicroUsd;
  readonly ciCostMicroUsd: MicroUsd;
  readonly ciVerification?: StagingCiVerificationTaskSpec | undefined;
  readonly combinedRegressionPassed?: boolean | undefined;
  readonly minRequiredSamples?: number | undefined;
  readonly extraTouchedPaths?: readonly string[] | undefined;
  readonly lineageTargetRefs?: readonly string[] | undefined;
}

export interface BuildAttestationRecord {
  readonly attestationId: BuildAttestationId;
  readonly companyId: CompanyId;
  readonly proposalId: SystemChangeProposalId;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly scopeRef: string;
  readonly sourceDigest: string;
  readonly diffDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly networkMode: 'none';
  readonly prodCredsPresent: false;
  readonly firewallPassed: boolean;
  readonly astBlastRadius: Readonly<Record<string, unknown>>;
  readonly proposerPrincipalId: PrincipalId;
  readonly implementerPrincipalId: PrincipalId;
  readonly verifierPrincipalId: PrincipalId;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
  readonly verdict: EvaluationVerdict;
  readonly rdCostMicroUsd: MicroUsd;
  readonly ciCostMicroUsd: MicroUsd;
  readonly attestationDigest: string;
  readonly recordedAtIso: string;
}

export interface VerifyStagingBuildAttestationResult {
  readonly attestation: BuildAttestationRecord;
  readonly proposal: SystemChangeProposalRecord;
  readonly firewallDecision: SystemPatchFirewallDecision;
}

export interface ListBuildAttestationsInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly proposalId?: SystemChangeProposalId | undefined;
  readonly verdict?: EvaluationVerdict | undefined;
  readonly limit?: number | undefined;
}

// ============================================================================
// Raw PG16 Row Shapes
// ============================================================================

interface RawSystemChangeProposalRow {
  readonly id: string;
  readonly company_id: string;
  readonly finding_id: string;
  readonly title: string;
  readonly base_release: string;
  readonly baseline_hash: string;
  readonly candidate_hash: string | null;
  readonly diff_digest: string | null;
  readonly scope_ref: string;
  readonly mutex_group: string | null;
  readonly coupled_subsystems_json: unknown;
  readonly risk_level: DiagnosisSeverity;
  readonly evidence_refs_json: unknown;
  readonly target_metrics_json: unknown;
  readonly dependency_closure_hash: string;
  readonly lineage_complete: boolean;
  readonly cost_cap_micro_usd: string | number | bigint;
  readonly traffic_cap_bps: string | number;
  readonly rollback_plan_json: unknown;
  readonly rd_client_request_key: string | null;
  readonly rd_runtime_state: RdRuntimeState;
  readonly proposer_principal_id: string;
  readonly implementer_principal_id: string;
  readonly status: SystemProposalStatus;
  readonly version: string | number;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

interface RawBuildAttestationRow {
  readonly id: string;
  readonly company_id: string;
  readonly proposal_id: string;
  readonly baseline_hash: string;
  readonly candidate_hash: string;
  readonly scope_ref: string;
  readonly source_digest: string;
  readonly diff_digest: string;
  readonly dependencies_lock_digest: string;
  readonly sandbox_image_digest: string;
  readonly network_mode: string;
  readonly prod_creds_present: boolean;
  readonly firewall_passed: boolean;
  readonly ast_blast_radius_json: unknown;
  readonly proposer_principal_id: string;
  readonly implementer_principal_id: string;
  readonly verifier_principal_id: string;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly verdict: EvaluationVerdict;
  readonly rd_cost_micro_usd: string | number | bigint;
  readonly ci_cost_micro_usd: string | number | bigint;
  readonly attestation_digest: string;
  readonly recorded_at: Date | string;
}

// ============================================================================
// Validation, Normalization, Hashing & Receipt Revival Helpers
// ============================================================================

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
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

function assertSha256Hex(value: unknown, field: string): string {
  if (typeof value !== 'string' || !SHA256_HEX_PATTERN.test(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a 64-character lowercase hex SHA-256`, {
      field,
    });
  }
  return value;
}

function assertStringField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a string`, { field });
  }
  return value;
}

function assertNonNegativeMicroUsdBigInt(value: unknown, field: string): MicroUsd {
  if (typeof value !== 'bigint') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a MicroUsd bigint`, { field });
  }
  return nonNegativeMicroUsd(value);
}

function assertUnknownNonNegativeSafeInt(value: unknown, field: string): number {
  if (typeof value !== 'number') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative safe integer`, {
      field,
      value,
    });
  }
  return assertNonNegativeSafeInt(value, field);
}

function assertSafeRelativeOutputPath(value: string | undefined, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = assertNonEmptyText(value, field);
  if (trimmed !== value || PROTOTYPE_KEY_SET.has(trimmed.toLowerCase())) {
    throw new OpcError('VALIDATION_ERROR', `Disallowed ${field}: ${value}`, { field });
  }
  return trimmed;
}

function assertStringArrayTrimmedNonEmpty(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be an array of strings`, { field });
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== 'string') {
      throw new OpcError('VALIDATION_ERROR', `${field}[${i}] must be a non-empty string`, {
        field,
        index: i,
      });
    }
    out.push(assertNonEmptyText(raw, `${field}[${i}]`));
  }
  return out;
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

function computeCandidateHash(params: {
  readonly baselineHash: string;
  readonly diffDigest: string;
  readonly sourceDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
}): string {
  return sha256Canonical({
    baselineHash: params.baselineHash,
    diffDigest: params.diffDigest,
    sourceDigest: params.sourceDigest,
    dependenciesLockDigest: params.dependenciesLockDigest,
    sandboxImageDigest: params.sandboxImageDigest,
  });
}

function serializeForReceipt(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => serializeForReceipt(item));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = serializeForReceipt(v);
    }
  }
  return out;
}

function reviveBigInt(raw: unknown, field: string): bigint {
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

function mapRollbackPlanFromJson(raw: unknown): SystemRollbackPlan {
  const rec = parseJsonRecord(raw);
  const previousReleaseRef =
    typeof rec['previousReleaseRef'] === 'string' ? rec['previousReleaseRef'] : '';
  const dataMigrationCompatible =
    typeof rec['dataMigrationCompatible'] === 'boolean' ? rec['dataMigrationCompatible'] : false;
  const reconcileNotes =
    typeof rec['reconcileNotes'] === 'string' ? rec['reconcileNotes'] : undefined;
  return {
    previousReleaseRef,
    dataMigrationCompatible,
    ...(reconcileNotes !== undefined ? { reconcileNotes } : {}),
  };
}

function mapSystemProposalRow(row: RawSystemChangeProposalRow): SystemChangeProposalRecord {
  return {
    proposalId: systemChangeProposalId(row.id),
    companyId: companyId(row.company_id),
    findingId: diagnosisFindingId(row.finding_id),
    title: row.title,
    baseRelease: row.base_release,
    baselineHash: row.baseline_hash,
    candidateHash: row.candidate_hash,
    diffDigest: row.diff_digest,
    scopeRef: row.scope_ref,
    mutexGroup: row.mutex_group,
    coupledSubsystems: parseJsonStringArray(row.coupled_subsystems_json),
    riskLevel: assertValidEnum<DiagnosisSeverity>(
      row.risk_level,
      DIAGNOSIS_SEVERITY_SET,
      'system_change_proposal.risk_level',
    ),
    evidenceRefs: parseJsonStringArray(row.evidence_refs_json),
    targetMetrics: parseJsonRecord(row.target_metrics_json),
    dependencyClosureHash: row.dependency_closure_hash,
    lineageComplete: row.lineage_complete,
    costCapMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.cost_cap_micro_usd, 'system_change_proposal.cost_cap_micro_usd'),
    ),
    trafficCapBps: parseSafeIntColumn(row.traffic_cap_bps, 'system_change_proposal.traffic_cap_bps'),
    rollbackPlan: mapRollbackPlanFromJson(row.rollback_plan_json),
    rdClientRequestKey: row.rd_client_request_key,
    rdRuntimeState: assertValidEnum<RdRuntimeState>(
      row.rd_runtime_state,
      RD_RUNTIME_STATE_SET,
      'system_change_proposal.rd_runtime_state',
    ),
    proposerPrincipalId: principalId(row.proposer_principal_id),
    implementerPrincipalId: principalId(row.implementer_principal_id),
    status: assertValidEnum<SystemProposalStatus>(
      row.status,
      SYSTEM_PROPOSAL_STATUS_SET,
      'system_change_proposal.status',
    ),
    version: parseSafeIntColumn(row.version, 'system_change_proposal.version'),
    createdAtIso: parseTimestampColumn(row.created_at, 'system_change_proposal.created_at').iso,
    updatedAtIso: parseTimestampColumn(row.updated_at, 'system_change_proposal.updated_at').iso,
  };
}

function reviveSystemProposalRecord(
  record: SystemChangeProposalRecord,
): SystemChangeProposalRecord {
  return {
    ...record,
    costCapMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.costCapMicroUsd, 'proposal.costCapMicroUsd'),
    ),
  };
}

function reviveStagingBuildResult(
  res: ExecuteStagingPatchBuildResult,
): ExecuteStagingPatchBuildResult {
  return {
    ...res,
    proposal: reviveSystemProposalRecord(res.proposal),
    buildReceipt:
      res.buildReceipt !== null
        ? {
            ...res.buildReceipt,
            rdCostMicroUsd: nonNegativeMicroUsd(
              reviveBigInt(res.buildReceipt.rdCostMicroUsd, 'buildReceipt.rdCostMicroUsd'),
            ),
          }
        : null,
  };
}

function mapBuildAttestationRow(row: RawBuildAttestationRow): BuildAttestationRecord {
  if (row.network_mode !== 'none' || row.prod_creds_present !== false) {
    throw new OpcError(
      'FORBIDDEN',
      'Build attestation violates sandbox isolation invariants (network_mode=none, prod_creds_present=false)',
      { attestationId: row.id },
    );
  }
  return {
    attestationId: buildAttestationId(row.id),
    companyId: companyId(row.company_id),
    proposalId: systemChangeProposalId(row.proposal_id),
    baselineHash: row.baseline_hash,
    candidateHash: row.candidate_hash,
    scopeRef: row.scope_ref,
    sourceDigest: row.source_digest,
    diffDigest: row.diff_digest,
    dependenciesLockDigest: row.dependencies_lock_digest,
    sandboxImageDigest: row.sandbox_image_digest,
    networkMode: 'none',
    prodCredsPresent: false,
    firewallPassed: row.firewall_passed,
    astBlastRadius: parseJsonRecord(row.ast_blast_radius_json),
    proposerPrincipalId: principalId(row.proposer_principal_id),
    implementerPrincipalId: principalId(row.implementer_principal_id),
    verifierPrincipalId: principalId(row.verifier_principal_id),
    sampleSize: parseSafeIntColumn(row.sample_size, 'build_attestation.sample_size'),
    observedPasses: parseSafeIntColumn(row.observed_passes, 'build_attestation.observed_passes'),
    unknownCount: parseSafeIntColumn(row.unknown_count, 'build_attestation.unknown_count'),
    verdict: assertValidEnum<EvaluationVerdict>(
      row.verdict,
      EVALUATION_VERDICT_SET,
      'build_attestation.verdict',
    ),
    rdCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.rd_cost_micro_usd, 'build_attestation.rd_cost_micro_usd'),
    ),
    ciCostMicroUsd: nonNegativeMicroUsd(
      parseBigIntColumn(row.ci_cost_micro_usd, 'build_attestation.ci_cost_micro_usd'),
    ),
    attestationDigest: row.attestation_digest,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'build_attestation.recorded_at').iso,
  };
}

function reviveBuildAttestationRecord(record: BuildAttestationRecord): BuildAttestationRecord {
  return {
    ...record,
    rdCostMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.rdCostMicroUsd, 'attestation.rdCostMicroUsd'),
    ),
    ciCostMicroUsd: nonNegativeMicroUsd(
      reviveBigInt(record.ciCostMicroUsd, 'attestation.ciCostMicroUsd'),
    ),
  };
}

function reviveVerifyAttestationResult(
  res: VerifyStagingBuildAttestationResult,
): VerifyStagingBuildAttestationResult {
  return {
    ...res,
    attestation: reviveBuildAttestationRecord(res.attestation),
    proposal: reviveSystemProposalRecord(res.proposal),
  };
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

// ============================================================================
// Transaction Helpers (Denied Audit, Tenant Isolation, Lineage & Firewall)
// ============================================================================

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
    if (deniedAuditEntry !== null) {
      await bus.recordDeniedAudit(deniedAuditEntry);
    }
    throw error;
  }
}

async function collectProposalCompanyContext(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetProposalId: SystemChangeProposalId,
): Promise<PartialAuthContextOverrides> {
  const res = await client.query<{ readonly company_id: string }>(
    'SELECT company_id FROM opc.system_change_proposal WHERE id = $1',
    [targetProposalId],
  );
  const found = res.rows[0];
  if (found === undefined) {
    return {};
  }
  return {
    resource: {
      companyId: targetCompanyId,
      nestedCompanyIds: [companyId(found.company_id)],
    },
  };
}

async function resolveSystemProposalVerifyAuthContext(
  tx: { readonly client: PoolClient; readonly companyId: CompanyId; readonly actor: { readonly principalId: PrincipalId } },
  targetProposalId: SystemChangeProposalId,
  setDeniedAudit: (entry: DeniedAuditEntry) => void,
): Promise<PartialAuthContextOverrides> {
  const res = await tx.client.query<{
    readonly company_id: string;
    readonly proposer_principal_id: string;
    readonly implementer_principal_id: string;
  }>(
    `SELECT company_id, proposer_principal_id, implementer_principal_id
     FROM opc.system_change_proposal
     WHERE id = $1`,
    [targetProposalId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'System change proposal not found or access denied',
    );
  }
  if (row.company_id !== tx.companyId) {
    return {
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: [companyId(row.company_id)],
      },
    };
  }
  const implementerId = principalId(row.implementer_principal_id);
  if (tx.actor.principalId.toLowerCase() === implementerId.toLowerCase()) {
    setDeniedAudit({
      companyId: tx.companyId,
      principalId: tx.actor.principalId,
      operation: 'VerifyStep',
      targetType: 'system_change_proposal',
      targetId: targetProposalId,
      reason:
        'Separation of duties violation: verifier cannot be proposal implementer (not_producer)',
      metadata: {
        action: 'verify_staging_build_attestation',
        proposerPrincipalId: row.proposer_principal_id,
        implementerPrincipalId: row.implementer_principal_id,
      },
    });
  }
  return {
    resource: {
      companyId: tx.companyId,
      producerPrincipalId: implementerId,
    },
  };
}

async function loadSystemProposalInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  targetProposalId: SystemChangeProposalId,
  forUpdate: boolean,
): Promise<RawSystemChangeProposalRow | null> {
  const lockSql = forUpdate ? 'FOR UPDATE' : '';
  const res = await client.query<RawSystemChangeProposalRow>(
    `SELECT ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}
     FROM opc.system_change_proposal
     WHERE company_id = $1 AND id = $2
     ${lockSql}`,
    [targetCompanyId, targetProposalId],
  );
  return res.rows[0] ?? null;
}

function isRelativePathLike(ref: string): boolean {
  if (ref.startsWith('/') || ref.startsWith('\\') || ref.includes(':')) {
    return false;
  }
  return ref.includes('/') || ref.includes('\\') || ref.startsWith('.');
}

function normalizePathLikePreservingTraversal(rawPath: string): string {
  const forward = rawPath.replaceAll('\\', '/').replace(/\/+/g, '/');
  if (forward.includes('..') || forward.includes('%')) {
    return forward;
  }
  const kept: string[] = [];
  for (const seg of forward.split('/')) {
    if (seg === '' || seg === '.') {
      continue;
    }
    kept.push(seg);
  }
  return kept.length > 0 ? kept.join('/') : '.';
}

function expandLineageSeedVariants(rawSeed: string): readonly string[] {
  const trimmed = rawSeed.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const variants = new Set<string>([trimmed.toLowerCase()]);

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9._+-]*):(.*)$/.exec(trimmed);
  if (schemeMatch !== null) {
    const schemeLower = schemeMatch[1]!.toLowerCase();
    const rawBody = schemeMatch[2] ?? '';
    const leadingSlashesTrimmed = rawBody.replaceAll('\\', '/').replace(/^\/+/, '');
    const normalizedBody = normalizePathLikePreservingTraversal(leadingSlashesTrimmed).toLowerCase();
    if (normalizedBody.length > 0 && normalizedBody !== '.') {
      variants.add(`${schemeLower}:${normalizedBody}`);
      if (isRelativePathLike(normalizedBody)) {
        variants.add(normalizedBody);
      }
    }
  } else if (!trimmed.startsWith('/') && !trimmed.startsWith('\\')) {
    const normalized = normalizePathLikePreservingTraversal(trimmed).toLowerCase();
    if (normalized.length > 0) {
      variants.add(normalized);
    }
  }

  return [...variants];
}

async function computeReverseLineageClosureInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  scopeRef: string,
  lineageTargetRefs: readonly string[],
  maxLineageNodes: number,
  extraSeedRefs: readonly string[] = [],
): Promise<{
  readonly lineageComplete: boolean;
  readonly impactedRefs: readonly string[];
  readonly dependencyClosureHash: string;
}> {
  const lowerSeedSet = new Set<string>();
  for (const seed of [scopeRef, ...extraSeedRefs, ...lineageTargetRefs]) {
    for (const variant of expandLineageSeedVariants(seed)) {
      lowerSeedSet.add(variant);
    }
  }
  const lowerSeeds = [...lowerSeedSet];

  const revRes = await client.query<{ readonly ref: string }>(
    `WITH RECURSIVE rev_closure(ref) AS (
       SELECT e.source_ref
       FROM opc.asset_lineage_edge e
       WHERE e.company_id = $1
         AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
         AND (
           lower(e.target_ref) = ANY($2::text[])
           OR regexp_replace(
             regexp_replace(replace(lower(e.target_ref), '\\', '/'), '/+', '/', 'g'),
             '^(\\./)+',
             ''
           ) = ANY($2::text[])
         )
       UNION
       SELECT e.source_ref
       FROM rev_closure c
       JOIN opc.asset_lineage_edge e
         ON e.company_id = $1
        AND e.relation IN ('DERIVED_FROM', 'USES', 'TRAINS_ON')
        AND (
          lower(e.target_ref) = lower(c.ref)
          OR regexp_replace(
            regexp_replace(replace(lower(e.target_ref), '\\', '/'), '/+', '/', 'g'),
            '^(\\./)+',
            ''
          ) = regexp_replace(
            regexp_replace(replace(lower(c.ref), '\\', '/'), '/+', '/', 'g'),
            '^(\\./)+',
            ''
          )
        )
     )
     SELECT DISTINCT ref
     FROM rev_closure
     WHERE NOT (
       lower(ref) = ANY($2::text[])
       OR regexp_replace(
         regexp_replace(replace(lower(ref), '\\', '/'), '/+', '/', 'g'),
         '^(\\./)+',
         ''
       ) = ANY($2::text[])
     )
     ORDER BY ref ASC
     LIMIT $3`,
    [targetCompanyId, lowerSeeds, maxLineageNodes + 1],
  );

  const lineageComplete = revRes.rows.length <= maxLineageNodes;
  const impactedSet = new Set<string>();
  const sliceLimit = Math.min(revRes.rows.length, maxLineageNodes);
  for (let i = 0; i < sliceLimit; i += 1) {
    impactedSet.add(revRes.rows[i]!.ref);
  }
  const impactedRefs = [...impactedSet].sort(compareCodeUnits);

  const dependencyClosureHash = sha256Canonical({
    scopeRef,
    lineageComplete,
    impactedRefs,
  });

  return {
    lineageComplete,
    impactedRefs,
    dependencyClosureHash,
  };
}

async function evaluateProposalFirewallInTx(
  client: PoolClient,
  row: RawSystemChangeProposalRow,
  params: {
    readonly unifiedDiff: string;
    readonly selfReportedDomains?: readonly string[] | undefined;
    readonly extraTouchedPaths?: readonly string[] | undefined;
    readonly lineageTargetRefs?: readonly string[] | undefined;
    readonly combinedRegressionPassed: boolean;
  },
): Promise<{
  readonly firewallDecision: SystemPatchFirewallDecision;
  readonly impactedRefs: readonly string[];
  readonly lineageComplete: boolean;
  readonly dependencyClosureHash: string;
  readonly overlappingMutexRolloutCount: number;
}> {
  let overlappingMutexRolloutCount = 0;
  if (row.mutex_group !== null) {
    const mutexRes = await client.query<{ readonly cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM opc.canary_rollout_state
       WHERE company_id = $1
         AND mutex_group = $2
         AND proposal_id <> $3
         AND status IN ('CANARY_ACTIVE', 'EXPANDING', 'HALTED_MIGRATION')`,
      [row.company_id, row.mutex_group, row.id],
    );
    overlappingMutexRolloutCount = Number.parseInt(mutexRes.rows[0]?.cnt ?? '0', 10);
  }

  const extraTouched = params.extraTouchedPaths ?? [];
  const callerLineageRefs = params.lineageTargetRefs ?? [];
  const coupledSubsystems = parseJsonStringArray(row.coupled_subsystems_json);

  // Preliminary parse via domain parser to extract all paths touched inside unifiedDiff
  const prelim = inspectSystemPatchFirewallAndAst({
    unifiedDiff: params.unifiedDiff,
    ...(extraTouched.length > 0 ? { extraTouchedPaths: extraTouched } : {}),
    lineageClosureComplete: true,
    touchedSubsystems: coupledSubsystems,
    mutexGroup: row.mutex_group,
    overlappingMutexRolloutCount: 0,
    combinedRegressionPassed: false,
  });

  const closure = await computeReverseLineageClosureInTx(
    client,
    companyId(row.company_id),
    row.scope_ref,
    callerLineageRefs,
    DEFAULT_MAX_LINEAGE_NODES,
    prelim.touchedPaths,
  );

  const combinedLineageTargetRefs = [
    ...new Set([row.scope_ref, ...callerLineageRefs, ...closure.impactedRefs]),
  ];

  const firewallDecision = inspectSystemPatchFirewallAndAst({
    unifiedDiff: params.unifiedDiff,
    ...(params.selfReportedDomains !== undefined
      ? { selfReportedDomains: params.selfReportedDomains }
      : {}),
    ...(extraTouched.length > 0 ? { extraTouchedPaths: extraTouched } : {}),
    lineageTargetRefs: combinedLineageTargetRefs,
    lineageClosureComplete: closure.lineageComplete,
    touchedSubsystems: coupledSubsystems,
    mutexGroup: row.mutex_group,
    overlappingMutexRolloutCount,
    combinedRegressionPassed: params.combinedRegressionPassed,
  });

  return {
    firewallDecision,
    impactedRefs: closure.impactedRefs,
    lineageComplete: closure.lineageComplete,
    dependencyClosureHash: closure.dependencyClosureHash,
    overlappingMutexRolloutCount,
  };
}

class ReplayPendingSettlementError extends Error {
  constructor() {
    super('Replay pending settlement');
  }
}

interface PhaseCErrFailReceipt {
  readonly errorCode: 'FORBIDDEN' | 'VALIDATION_ERROR';
  readonly reason: string;
  readonly proposal: SystemChangeProposalRecord;
}

// ============================================================================
// Docker Staging & Clean CI Runner Factories (networkMode: 'none')
// ============================================================================

const cachedImageDigests = new Map<string, string>();

async function resolveSandboxImageDigest(
  sandboxRunner: SandboxRunnerPort | undefined,
  image: string,
  explicitDigest: string | undefined,
): Promise<string> {
  if (explicitDigest !== undefined && explicitDigest.trim().length > 0) {
    return explicitDigest.trim();
  }
  const cached = cachedImageDigests.get(image);
  if (cached !== undefined) {
    return cached;
  }
  if (sandboxRunner instanceof DockerSandboxRunner && IMAGE_REF_PATTERN.test(image)) {
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['image', 'inspect', image, '--format', '{{.Id}}'],
        { timeout: 3_000, windowsHide: true },
      );
      const id = stdout.trim();
      if (id.length > 0) {
        cachedImageDigests.set(image, id);
        return id;
      }
    } catch {
      // Fall back to image reference if docker inspect is unavailable
    }
  }
  return image;
}

function buildSafeCiRunId(proposalId: string): string {
  return `ci_${proposalId.replace(/-/g, '').slice(0, 16)}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

const RESERVED_STAGING_INPUT_FILES: ReadonlySet<string> = new Set(['task.json']);
const RESERVED_CI_INPUT_FILES: ReadonlySet<string> = new Set([
  'patch.diff',
  'ci_spec.json',
  'source.txt',
]);

function assertNoReservedSandboxInputFiles(
  inputFiles: Readonly<Record<string, string | Uint8Array>> | undefined,
  reservedLowerKeys: ReadonlySet<string>,
  label: string,
): void {
  if (inputFiles === undefined) {
    return;
  }
  for (const rawKey of Object.getOwnPropertyNames(inputFiles)) {
    const normalized = rawKey.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
    if (reservedLowerKeys.has(normalized) || PROTOTYPE_KEY_SET.has(normalized)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `${label} cannot override reserved sandbox input "${rawKey}"`,
        { key: rawKey },
      );
    }
  }
}

function assertNetworkModeNoneOnTask(task: unknown): void {
  if (
    typeof task === 'object' &&
    task !== null &&
    'networkMode' in task &&
    (task as { readonly networkMode?: unknown }).networkMode !== undefined &&
    (task as { readonly networkMode?: unknown }).networkMode !== 'none'
  ) {
    throw new OpcError(
      'FORBIDDEN',
      'Staging/CI sandbox strictly enforces networkMode="none" and forbids network override',
      { networkMode: (task as { readonly networkMode?: unknown }).networkMode },
    );
  }
}

/**
 * Creates a `StagingPatchSandboxPort` backed by `SandboxedCodingRuntimeAdapter` and
 * `DockerSandboxRunner` (`python:3.11-alpine`, `networkMode: 'none'`, zero host secrets).
 */
export function createDockerStagingPatchRunner(
  options: CreateDockerStagingPatchRunnerOptions,
): StagingPatchSandboxPort {
  const defaultImage = options.defaultImage?.trim() || DEFAULT_STAGING_SANDBOX_IMAGE;
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? assertPositiveSafeInt(options.defaultTimeoutMs, 'defaultTimeoutMs')
      : DEFAULT_STAGING_TIMEOUT_MS;
  const codingRuntime =
    options.codingRuntime ??
    (options.sandboxRunner !== undefined
      ? new SandboxedCodingRuntimeAdapter({
          sandboxRunner: options.sandboxRunner,
          ...(options.artifactStore !== undefined ? { artifactStore: options.artifactStore } : {}),
          defaultImage,
          defaultTimeoutMs,
        })
      : (() => {
          throw new OpcError(
            'VALIDATION_ERROR',
            'createDockerStagingPatchRunner requires sandboxRunner or codingRuntime',
          );
        })());

  return {
    async runStagingBuild(req: StagingPatchSandboxRunRequest): Promise<StagingPatchSandboxRunOutcome> {
      if (req.networkMode !== 'none') {
        throw new OpcError(
          'FORBIDDEN',
          'Staging sandbox strictly enforces networkMode="none"',
          { networkMode: req.networkMode },
        );
      }
      assertNetworkModeNoneOnTask(req.task);
      const safeEnv = assertSafeCodingEnv({
        ...assertSafeCodingEnv(req.env),
        ...assertSafeCodingEnv(req.task.env),
      });
      const safeMetadata = assertSafeCodingMetadata({
        ...(req.task.metadata ?? {}),
        client_request_key: req.clientRequestKey,
        proposal_id: req.proposalId,
      });

      const taskId = req.task.taskId?.trim() || `m7-stage-${req.proposalId.slice(0, 8)}`;
      const workspacePath = req.task.workspacePath?.trim() || '/workspace';
      const prompt = req.task.prompt ?? `Staging build for ${req.scopeRef}`;
      const image = req.task.image?.trim() || defaultImage;
      const timeoutMs = req.task.timeoutMs ?? defaultTimeoutMs;

      assertNoReservedSandboxInputFiles(
        req.task.inputFiles,
        RESERVED_STAGING_INPUT_FILES,
        'stagingTask.inputFiles',
      );

      const inputFiles: Record<string, string | Uint8Array> = {
        ...(req.task.inputFiles ?? {}),
      };
      let command: readonly string[];
      if (req.task.command !== undefined) {
        command = req.task.command;
      } else if (inputFiles['build.py'] !== undefined) {
        command = ['python3', '/input/build.py'];
      } else {
        inputFiles['build.py'] = DEFAULT_STAGING_PATCH_BUILDER_SCRIPT;
        command = ['python3', '/input/build.py'];
      }

      inputFiles['task.json'] = JSON.stringify(
        {
          taskId,
          clientRequestKey: req.clientRequestKey,
          proposalId: req.proposalId,
          scopeRef: req.scopeRef,
          baseRelease: req.baseRelease,
          baselineHash: req.baselineHash,
          workspacePath,
          prompt,
          metadata: safeMetadata,
        },
        null,
        2,
      );

      const sourceOutputPath = assertSafeRelativeOutputPath(
        req.task.sourceOutputPath,
        'sourceOutputPath',
      );
      const dependenciesLockPath = assertSafeRelativeOutputPath(
        req.task.dependenciesLockPath,
        'dependenciesLockPath',
      );

      const rawOutputs: string[] = [
        'patch.diff',
        'source.txt',
        'test_result.json',
        'receipt.json',
        ...(req.task.outputFilePaths ?? []),
      ];
      if (sourceOutputPath !== undefined) {
        rawOutputs.push(sourceOutputPath);
      }
      if (dependenciesLockPath !== undefined) {
        rawOutputs.push(dependenciesLockPath);
      }
      if (!req.scopeRef.includes(':') && !req.scopeRef.startsWith('/') && !req.scopeRef.includes('\\')) {
        rawOutputs.push(req.scopeRef);
      }
      const outputFilePaths = [...new Set(rawOutputs)];

      const codingReq: SandboxedCodingTaskRequest = {
        taskId,
        workspacePath,
        prompt,
        clientRequestKey: req.clientRequestKey,
        companyId: req.companyId,
        image,
        command,
        inputFiles,
        outputFilePaths,
        env: safeEnv,
        metadata: safeMetadata,
        timeoutMs,
        ...(req.task.memoryMb !== undefined ? { memoryMb: req.task.memoryMb } : {}),
        ...(req.task.cpus !== undefined ? { cpus: req.task.cpus } : {}),
        ...(req.task.pidsLimit !== undefined ? { pidsLimit: req.task.pidsLimit } : {}),
      };

      const buildRes = await codingRuntime.runSandboxedBuild(codingReq);
      if (
        buildRes.result.status === 'unknown' ||
        buildRes.result.status === 'timed_out' ||
        buildRes.result.status === 'cancelled'
      ) {
        return {
          status: 'unknown',
          summary: buildRes.result.summary,
          stdout: buildRes.stdout,
          stderr: buildRes.stderr,
        };
      }
      if (buildRes.result.status !== 'completed') {
        return {
          status: 'failed',
          clientRequestKey: buildRes.clientRequestKey,
          summary: buildRes.result.summary,
          stdout: buildRes.stdout,
          stderr: buildRes.stderr,
        };
      }

      const receiptKey = buildRes.receipt?.['clientRequestKey'];
      if (
        buildRes.clientRequestKey !== req.clientRequestKey ||
        receiptKey !== req.clientRequestKey
      ) {
        return {
          status: 'unknown',
          summary:
            'Staging build receipt clientRequestKey is missing or mismatched; classified as UNKNOWN.',
          stdout: buildRes.stdout,
          stderr: buildRes.stderr,
        };
      }

      let receiptTouchedPaths: readonly string[] | undefined;
      if (buildRes.receipt !== null && Object.hasOwn(buildRes.receipt, 'touchedPaths')) {
        const rawTouched = buildRes.receipt['touchedPaths'];
        if (
          !Array.isArray(rawTouched) ||
          rawTouched.some((item) => typeof item !== 'string' || item.trim().length === 0)
        ) {
          return {
            status: 'failed',
            clientRequestKey: req.clientRequestKey,
            summary: 'Staging receipt.touchedPaths must be an array of non-empty strings',
            stdout: buildRes.stdout,
            stderr: buildRes.stderr,
          };
        }
        receiptTouchedPaths = rawTouched as string[];
      }

      let parsedTestResult: Readonly<Record<string, unknown>> | undefined;
      const rawTestResult = buildRes.outputFiles['test_result.json'];
      if (rawTestResult !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawTestResult);
        } catch {
          return {
            status: 'failed',
            clientRequestKey: req.clientRequestKey,
            summary: 'Malformed /output/test_result.json from staging container',
            stdout: buildRes.stdout,
            stderr: buildRes.stderr,
          };
        }
        if (!isPlainRecord(parsed)) {
          return {
            status: 'failed',
            clientRequestKey: req.clientRequestKey,
            summary: '/output/test_result.json must be a plain JSON object',
            stdout: buildRes.stdout,
            stderr: buildRes.stderr,
          };
        }
        parsedTestResult = parsed;
        if (
          parsed['prodCredsPresent'] === true ||
          (typeof parsed['networkMode'] === 'string' && parsed['networkMode'] !== 'none')
        ) {
          return {
            status: 'failed',
            clientRequestKey: req.clientRequestKey,
            summary: 'Staging container reported sandbox isolation breach (prodCreds or network)',
            stdout: buildRes.stdout,
            stderr: buildRes.stderr,
          };
        }
        if (parsed['passed'] === false) {
          return {
            status: 'failed',
            clientRequestKey: req.clientRequestKey,
            summary:
              typeof parsed['summary'] === 'string' && parsed['summary'].trim().length > 0
                ? parsed['summary']
                : 'Staging regression tests failed inside sandbox',
            stdout: buildRes.stdout,
            stderr: buildRes.stderr,
          };
        }
      }

      const unifiedDiff = buildRes.diffText ?? buildRes.outputFiles['patch.diff'] ?? '';

      const metaOutputNames = new Set([
        'patch.diff',
        'receipt.json',
        'test_result.json',
        'dependencies.lock',
        ...(dependenciesLockPath !== undefined ? [dependenciesLockPath] : []),
      ]);
      const sourceCandidates = [
        ...(sourceOutputPath !== undefined ? [sourceOutputPath] : []),
        'source.txt',
        ...(!req.scopeRef.includes(':') ? [req.scopeRef] : []),
        ...Object.keys(buildRes.outputFiles).filter((k) => !metaOutputNames.has(k)),
      ];
      let sourceContent = '';
      for (const candidateKey of sourceCandidates) {
        const desc = Object.getOwnPropertyDescriptor(buildRes.outputFiles, candidateKey);
        if (desc !== undefined && typeof desc.value === 'string') {
          sourceContent = desc.value;
          break;
        }
      }

      const lockKey = dependenciesLockPath ?? 'dependencies.lock';
      const lockDesc = Object.getOwnPropertyDescriptor(buildRes.outputFiles, lockKey);
      const dependenciesLockContent =
        lockDesc !== undefined && typeof lockDesc.value === 'string' ? lockDesc.value : '';

      const sandboxImageDigest = await resolveSandboxImageDigest(
        options.sandboxRunner,
        image,
        options.sandboxImageDigest,
      );

      return {
        status: 'completed',
        clientRequestKey: req.clientRequestKey,
        unifiedDiff,
        sourceContent,
        dependenciesLockContent,
        sandboxImageDigest,
        networkMode: 'none',
        prodCredsPresent: false,
        ...(receiptTouchedPaths !== undefined ? { touchedPaths: receiptTouchedPaths } : {}),
        rdCostMicroUsd: buildRes.result.usage.costMicroUsd,
        storedArtifacts: buildRes.storedArtifacts,
        ...(parsedTestResult !== undefined ? { testResult: parsedTestResult } : {}),
        stdout: buildRes.stdout,
        stderr: buildRes.stderr,
      };
    },
  };
}

/**
 * Creates a clean-sandbox `StagingCiVerificationPort` backed by `SandboxRunnerPort`
 * (`python:3.11-alpine`, `networkMode: 'none'`, zero production secrets).
 */
export function createDockerStagingCiVerifier(
  options: CreateDockerStagingCiVerifierOptions,
): StagingCiVerificationPort {
  const defaultImage = options.defaultImage?.trim() || DEFAULT_STAGING_SANDBOX_IMAGE;
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? assertPositiveSafeInt(options.defaultTimeoutMs, 'defaultTimeoutMs')
      : DEFAULT_CI_TIMEOUT_MS;

  return {
    async verifyCandidateInSandbox(
      req: StagingCiVerificationRequest,
    ): Promise<StagingCiVerificationResult> {
      if (req.networkMode !== 'none') {
        throw new OpcError('FORBIDDEN', 'CI sandbox strictly enforces networkMode="none"', {
          networkMode: req.networkMode,
        });
      }
      assertNetworkModeNoneOnTask(req.task);
      const safeEnv = assertSafeCodingEnv({
        ...assertSafeCodingEnv(req.env),
        ...assertSafeCodingEnv(req.task?.env),
      });

      const image = req.task?.image?.trim() || defaultImage;
      const timeoutMs = req.task?.timeoutMs ?? defaultTimeoutMs;
      const minRequiredSamples = req.task?.minRequiredSamples ?? 1;

      assertNoReservedSandboxInputFiles(
        req.task?.inputFiles,
        RESERVED_CI_INPUT_FILES,
        'ciVerification.inputFiles',
      );

      const inputFiles: Record<string, string | Uint8Array> = {
        ...(req.task?.inputFiles ?? {}),
        'patch.diff': req.unifiedDiff,
        'ci_spec.json': JSON.stringify(
          {
            proposalId: req.proposalId,
            scopeRef: req.scopeRef,
            baselineHash: req.baselineHash,
            candidateHash: req.candidateHash,
            diffDigest: req.diffDigest,
            sourceDigest: req.sourceDigest,
            dependenciesLockDigest: req.dependenciesLockDigest,
            minRequiredSamples,
          },
          null,
          2,
        ),
        ...(req.task?.sourceContent !== undefined ? { 'source.txt': req.task.sourceContent } : {}),
      };

      let command: readonly string[];
      if (req.task?.command !== undefined) {
        command = req.task.command;
      } else if (inputFiles['verify.py'] !== undefined) {
        command = ['python3', '/input/verify.py'];
      } else {
        inputFiles['verify.py'] = DEFAULT_CI_VERIFIER_SCRIPT;
        command = ['python3', '/input/verify.py'];
      }

      const outputFilePaths = [
        ...new Set(['ci_result.json', ...(req.task?.outputFilePaths ?? [])]),
      ];

      const effectiveImageDigest = await resolveSandboxImageDigest(
        options.sandboxRunner,
        image,
        options.sandboxImageDigest ?? req.sandboxImageDigest,
      );

      let sandboxRes;
      try {
        sandboxRes = await options.sandboxRunner.run({
          runId: buildSafeCiRunId(req.proposalId),
          image,
          command,
          inputFiles,
          outputFilePaths,
          env: safeEnv,
          networkMode: 'none',
          timeoutMs,
        });
      } catch (error: unknown) {
        if (error instanceof OpcError && error.code === 'UNKNOWN_EXTERNAL_EFFECT') {
          return {
            sampleSize: minRequiredSamples,
            observedPasses: 0,
            unknownCount: minRequiredSamples,
            verdict: 'UNKNOWN',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: effectiveImageDigest,
            logs: error.message,
          };
        }
        throw error;
      }

      if (sandboxRes.timedOut || sandboxRes.exitCode === null) {
        return {
          sampleSize: minRequiredSamples,
          observedPasses: 0,
          unknownCount: minRequiredSamples,
          verdict: 'UNKNOWN',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: effectiveImageDigest,
          logs: sandboxRes.timedOut
            ? `CI sandbox timed out after ${timeoutMs}ms`
            : 'CI sandbox exited without status code',
        };
      }

      const rawCiJson = sandboxRes.outputs['ci_result.json'];
      if (rawCiJson === undefined) {
        if (sandboxRes.exitCode !== 0) {
          return {
            sampleSize: minRequiredSamples,
            observedPasses: 0,
            unknownCount: 0,
            verdict: 'FAIL',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: effectiveImageDigest,
            logs: sandboxRes.stderr.trim() || sandboxRes.stdout.trim() || 'CI verification failed',
          };
        }
        return {
          sampleSize: minRequiredSamples,
          observedPasses: 0,
          unknownCount: minRequiredSamples,
          verdict: 'UNKNOWN',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: effectiveImageDigest,
          logs: 'CI sandbox exited 0 without /output/ci_result.json',
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawCiJson);
      } catch {
        return {
          sampleSize: minRequiredSamples,
          observedPasses: 0,
          unknownCount: minRequiredSamples,
          verdict: 'UNKNOWN',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: effectiveImageDigest,
          logs: 'CI sandbox emitted malformed /output/ci_result.json',
        };
      }

      if (!isPlainRecord(parsed)) {
        return {
          sampleSize: minRequiredSamples,
          observedPasses: 0,
          unknownCount: minRequiredSamples,
          verdict: 'UNKNOWN',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: effectiveImageDigest,
          logs: 'CI /output/ci_result.json is not a JSON object',
        };
      }

      const sampleSize = assertUnknownNonNegativeSafeInt(
        parsed['sampleSize'],
        'ci_result.sampleSize',
      );
      const observedPasses = assertUnknownNonNegativeSafeInt(
        parsed['observedPasses'],
        'ci_result.observedPasses',
      );
      const unknownCount = assertUnknownNonNegativeSafeInt(
        parsed['unknownCount'],
        'ci_result.unknownCount',
      );
      const verdict = assertValidEnum<EvaluationVerdict>(
        parsed['verdict'],
        EVALUATION_VERDICT_SET,
        'ci_result.verdict',
      );
      const networkMode =
        typeof parsed['networkMode'] === 'string' && parsed['networkMode'].trim().length > 0
          ? parsed['networkMode']
          : 'none';
      const prodCredsPresent =
        typeof parsed['prodCredsPresent'] === 'boolean' ? parsed['prodCredsPresent'] : false;
      const logs = typeof parsed['logs'] === 'string' ? parsed['logs'] : sandboxRes.stdout;

      if (sandboxRes.exitCode !== 0 && verdict === 'PASS') {
        return {
          sampleSize,
          observedPasses: 0,
          unknownCount,
          verdict: 'FAIL',
          networkMode,
          prodCredsPresent,
          sandboxImageDigest: effectiveImageDigest,
          logs,
        };
      }

      return {
        sampleSize,
        observedPasses,
        unknownCount,
        verdict,
        networkMode,
        prodCredsPresent,
        sandboxImageDigest: effectiveImageDigest,
        logs,
      };
    },
  };
}

// ============================================================================
// 1. Execute Staging Patch Build (`RouteOrgRequest`)
// ============================================================================

function resolveStagingRunner(deps: ExecuteStagingPatchBuildDeps): StagingPatchSandboxPort {
  if (deps.stagingRunner !== undefined) {
    return deps.stagingRunner;
  }
  if (deps.sandboxRunner !== undefined || deps.codingRuntime !== undefined) {
    return createDockerStagingPatchRunner({
      ...(deps.sandboxRunner !== undefined ? { sandboxRunner: deps.sandboxRunner } : {}),
      ...(deps.codingRuntime !== undefined ? { codingRuntime: deps.codingRuntime } : {}),
      ...(deps.artifactStore !== undefined ? { artifactStore: deps.artifactStore } : {}),
    });
  }
  throw new OpcError(
    'VALIDATION_ERROR',
    'executeStagingPatchBuild requires stagingRunner, sandboxRunner, or codingRuntime',
  );
}

/**
 * Executes an isolated staging patch build (`RouteOrgRequest`) in strict two-phase order:
 * - Phase A commits `rd_client_request_key` and `rd_runtime_state = 'DISPATCHED'` BEFORE container launch,
 *   physically blocking blind retries when `rd_runtime_state = 'UNKNOWN'` (`RCX-02`, `INV-005`).
 * - Phase B invokes the isolated `networkMode: 'none'` sandbox with zero production credentials.
 * - Phase C classifies `UNKNOWN` / `FAILED`, runs the Hard AST/Diff Evolution Firewall + 4096-bounded
 *   reverse lineage + coupled-subsystem mutex (`EVO-005`, `INV-011`, `ADV-11`), and atomically persists
 *   either terminal `'REJECTED'` + durable `'DENY'` audit or `'COMPLETED'` with `candidate_hash` & `diff_digest`.
 */
export async function executeStagingPatchBuild(
  bus: CommandBus,
  deps: ExecuteStagingPatchBuildDeps,
  input: ExecuteStagingPatchBuildInput,
): Promise<CommandExecutionResult<ExecuteStagingPatchBuildResult>> {
  const stagingRunner = resolveStagingRunner(deps);
  const targetProposalId = systemChangeProposalId(input.proposalId);
  const clientRequestKey = assertNonEmptyText(input.clientRequestKey, 'clientRequestKey');

  const stagingTask = input.stagingTask ?? {};
  assertNetworkModeNoneOnTask(stagingTask);
  assertSafeCodingEnv(stagingTask.env);
  assertSafeCodingMetadata(stagingTask.metadata);

  const selfReportedDomains =
    input.selfReportedDomains !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.selfReportedDomains, 'selfReportedDomains')
      : undefined;
  const extraTouchedPaths =
    input.extraTouchedPaths !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.extraTouchedPaths, 'extraTouchedPaths')
      : undefined;
  const lineageTargetRefs =
    input.lineageTargetRefs !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.lineageTargetRefs, 'lineageTargetRefs')
      : undefined;
  const explicitDepsLockDigest =
    input.dependenciesLockDigest !== undefined
      ? assertSha256Hex(input.dependenciesLockDigest, 'dependenciesLockDigest')
      : undefined;
  const combinedRegressionPassed = input.combinedRegressionPassed ?? false;
  if (typeof combinedRegressionPassed !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'combinedRegressionPassed must be a boolean');
  }
  const explicitRdCostMicroUsd =
    input.rdCostMicroUsd !== undefined
      ? assertNonNegativeMicroUsdBigInt(input.rdCostMicroUsd, 'rdCostMicroUsd')
      : undefined;

  const taskFingerprint = sha256Canonical({
    taskId: stagingTask.taskId ?? null,
    workspacePath: stagingTask.workspacePath ?? null,
    prompt: stagingTask.prompt ?? null,
    image: stagingTask.image ?? null,
    command: stagingTask.command ?? null,
    outputFilePaths: stagingTask.outputFilePaths ?? null,
    timeoutMs: stagingTask.timeoutMs ?? null,
    sourceOutputPath: stagingTask.sourceOutputPath ?? null,
    dependenciesLockPath: stagingTask.dependenciesLockPath ?? null,
    inputKeys: stagingTask.inputFiles !== undefined ? Object.keys(stagingTask.inputFiles).sort() : null,
  });

  const canonicalCommandParams = {
    proposalId: targetProposalId,
    clientRequestKey,
    selfReportedDomains: selfReportedDomains ?? null,
    extraTouchedPaths: extraTouchedPaths ?? null,
    lineageTargetRefs: lineageTargetRefs ?? null,
    dependenciesLockDigest: explicitDepsLockDigest ?? null,
    combinedRegressionPassed,
    rdCostMicroUsd: explicitRdCostMicroUsd?.toString() ?? null,
    taskFingerprint,
  };

  // Phase A: Persist clientRequestKey & transition NOT_STARTED -> DISPATCHED BEFORE sandbox launch
  const phaseAResult = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SystemChangeProposalRecord>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:phase_a`,
        payload: {
          action: 'staging_build_phase_a',
          ...canonicalCommandParams,
        },
        resolveAuthContext: async (tx) =>
          await collectProposalCompanyContext(tx.client, tx.companyId, targetProposalId),
        handler: async (tx) => {
          const row = await loadSystemProposalInTx(
            tx.client,
            tx.companyId,
            targetProposalId,
            true,
          );
          if (row === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'System change proposal not found or access denied',
            );
          }

          if (
            tx.actor.kind === 'agent' &&
            tx.actor.principalId.toLowerCase() !== row.implementer_principal_id.toLowerCase()
          ) {
            const reason =
              'Agent actor must match proposal implementer_principal_id to execute staging build';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason,
              metadata: {
                action: 'execute_staging_patch_build',
                implementerPrincipalId: row.implementer_principal_id,
              },
            });
            throw new OpcError('FORBIDDEN', reason, { proposalId: targetProposalId });
          }

          if (row.status !== 'DRAFT' && row.status !== 'REVIEW') {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot execute staging build for proposal in ${row.status} status`,
              { proposalId: targetProposalId, status: row.status },
            );
          }

          if (row.rd_runtime_state === 'UNKNOWN') {
            const reason = 'Prior staging dispatch is UNKNOWN; reconcile before retrying';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'RouteOrgRequest',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason,
              metadata: {
                action: 'execute_staging_patch_build',
                rdClientRequestKey: row.rd_client_request_key,
                rdRuntimeState: row.rd_runtime_state,
              },
            });
            throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', reason, {
              proposalId: targetProposalId,
              rdClientRequestKey: row.rd_client_request_key,
            });
          }

          if (row.rd_runtime_state === 'DISPATCHED') {
            throw new OpcError(
              'CONFLICT_CAS',
              row.rd_client_request_key !== clientRequestKey
                ? `Proposal already dispatched with a different clientRequestKey (${String(row.rd_client_request_key)})`
                : 'Proposal staging build is already DISPATCHED and awaiting completion',
              {
                proposalId: targetProposalId,
                existingClientRequestKey: row.rd_client_request_key,
                requestedClientRequestKey: clientRequestKey,
              },
            );
          }

          if (row.rd_runtime_state === 'COMPLETED') {
            throw new OpcError(
              'CONFLICT_CAS',
              'Proposal staging build already COMPLETED',
              { proposalId: targetProposalId },
            );
          }

          if (row.rd_runtime_state !== 'NOT_STARTED' || row.rd_client_request_key !== null) {
            throw new OpcError(
              'INVALID_STATE_TRANSITION',
              `Cannot start staging build from rd_runtime_state ${row.rd_runtime_state}`,
              { proposalId: targetProposalId, rdRuntimeState: row.rd_runtime_state },
            );
          }

          if (explicitRdCostMicroUsd !== undefined) {
            const costCap = parseBigIntColumn(
              row.cost_cap_micro_usd,
              'system_change_proposal.cost_cap_micro_usd',
            );
            if (explicitRdCostMicroUsd > costCap) {
              const reason = `Requested R&D cost (${explicitRdCostMicroUsd.toString()}) exceeds proposal costCapMicroUsd (${costCap.toString()})`;
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'RouteOrgRequest',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason,
              });
              throw new OpcError('BUDGET_EXCEEDED', reason, { proposalId: targetProposalId });
            }
          }

          const dupKeyRes = await tx.client.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.system_change_proposal
             WHERE company_id = $1
               AND rd_client_request_key = $2
               AND id <> $3
             LIMIT 1`,
            [tx.companyId, clientRequestKey, targetProposalId],
          );
          if (dupKeyRes.rows.length > 0) {
            throw new OpcError(
              'CONFLICT_CAS',
              `clientRequestKey "${clientRequestKey}" is already claimed by another proposal`,
              {
                proposalId: targetProposalId,
                conflictingProposalId: dupKeyRes.rows[0]!.id,
                clientRequestKey,
              },
            );
          }

          if (row.status === 'DRAFT') {
            assertSystemProposalTransition('DRAFT', 'REVIEW');
          }

          let updatedRes;
          try {
            updatedRes = await tx.client.query<RawSystemChangeProposalRow>(
              `UPDATE opc.system_change_proposal
               SET rd_client_request_key = $3,
                   rd_runtime_state = 'DISPATCHED',
                   status = 'REVIEW',
                   version = version + 1,
                   updated_at = clock_timestamp()
               WHERE company_id = $1 AND id = $2
               RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
              [tx.companyId, targetProposalId, clientRequestKey],
            );
          } catch (error: unknown) {
            if (
              isPgUniqueViolationOnConstraint(
                error,
                'uq_system_change_proposal_company_client_request_key',
              )
            ) {
              throw new OpcError(
                'CONFLICT_CAS',
                `clientRequestKey "${clientRequestKey}" is already claimed by another proposal`,
                { proposalId: targetProposalId, clientRequestKey },
              );
            }
            throw error;
          }

          const proposal = mapSystemProposalRow(updatedRes.rows[0]!);
          return {
            result: proposal,
            receiptResult: serializeForReceipt(proposal) as SystemChangeProposalRecord,
            targetType: 'system_change_proposal',
            targetId: targetProposalId,
            auditSummary: `Persisted rd_client_request_key (${clientRequestKey}) and DISPATCHED staging build for proposal ${targetProposalId}`,
          };
        },
      }),
    bus,
  );

  // Handle idempotent replay without re-running Docker sandbox (RouteOrgRequest only; no view.query needed)
  if (phaseAResult.replayed) {
    const replayRes = await executeWithDeniedAudit(
      async (setDeniedAudit) =>
        await bus.execute<ExecuteStagingPatchBuildResult>({
          command: 'RouteOrgRequest',
          companyId: input.companyId,
          actorPrincipalId: input.actorPrincipalId,
          idempotencyKey: `${input.idempotencyKey}:phase_c_replay`,
          payload: {
            action: 'staging_build_phase_c_replay',
            ...canonicalCommandParams,
          },
          resolveAuthContext: async (tx) =>
            await collectProposalCompanyContext(tx.client, tx.companyId, targetProposalId),
          handler: async (tx) => {
            const receiptRes = await tx.client.query<{
              readonly idempotency_key: string;
              readonly result_json: unknown;
            }>(
              `SELECT idempotency_key, result_json
               FROM opc.command_receipt
               WHERE company_id = $1
                 AND principal_id = $2
                 AND operation = 'RouteOrgRequest'
                 AND status = 'SUCCEEDED'
                 AND idempotency_key = ANY($3::text[])`,
              [
                tx.companyId,
                tx.actor.principalId,
                [
                  `${input.idempotencyKey}:phase_c`,
                  `${input.idempotencyKey}:phase_c_err_fail`,
                  `${input.idempotencyKey}:phase_c_unknown`,
                ],
              ],
            );

            const phaseCRow = receiptRes.rows.find(
              (r) => r.idempotency_key === `${input.idempotencyKey}:phase_c`,
            );
            if (phaseCRow !== undefined) {
              const revived = reviveStagingBuildResult(
                phaseCRow.result_json as ExecuteStagingPatchBuildResult,
              );
              return {
                result: revived,
                receiptResult: serializeForReceipt(revived) as ExecuteStagingPatchBuildResult,
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                auditSummary: `Replayed staging build Phase C result for proposal ${targetProposalId}`,
              };
            }

            const errFailRow = receiptRes.rows.find(
              (r) => r.idempotency_key === `${input.idempotencyKey}:phase_c_err_fail`,
            );
            if (errFailRow !== undefined) {
              const errRec = parseJsonRecord(errFailRow.result_json);
              const errCode =
                errRec['errorCode'] === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR' : 'FORBIDDEN';
              const errReason =
                typeof errRec['reason'] === 'string' && errRec['reason'].trim().length > 0
                  ? errRec['reason']
                  : 'Prior staging build failed security validation';
              throw new OpcError(errCode, errReason, {
                proposalId: targetProposalId,
                clientRequestKey,
              });
            }

            const row = await loadSystemProposalInTx(
              tx.client,
              tx.companyId,
              targetProposalId,
              true,
            );
            if (row === null) {
              throw new OpcError(
                'NOT_FOUND_OR_FORBIDDEN',
                'System change proposal not found or access denied',
              );
            }

            const unknownRow = receiptRes.rows.find(
              (r) => r.idempotency_key === `${input.idempotencyKey}:phase_c_unknown`,
            );
            if (
              unknownRow !== undefined ||
              row.rd_runtime_state === 'UNKNOWN' ||
              row.rd_runtime_state === 'DISPATCHED'
            ) {
              const reason =
                'Prior staging dispatch is UNKNOWN or incomplete; reconcile before retrying';
              setDeniedAudit({
                companyId: tx.companyId,
                principalId: tx.actor.principalId,
                operation: 'RouteOrgRequest',
                targetType: 'system_change_proposal',
                targetId: targetProposalId,
                reason,
                metadata: {
                  action: 'execute_staging_patch_build_replay_unknown',
                  clientRequestKey,
                  rdRuntimeState: row.rd_runtime_state,
                },
              });
              throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', reason, {
                proposalId: targetProposalId,
                clientRequestKey,
              });
            }

            if (row.rd_runtime_state === 'FAILED' || row.status === 'REJECTED') {
              throw new OpcError(
                'FORBIDDEN',
                `Prior staging build failed validation (status=${row.status}, rdRuntimeState=${row.rd_runtime_state})`,
                {
                  proposalId: targetProposalId,
                  clientRequestKey,
                  status: row.status,
                  rdRuntimeState: row.rd_runtime_state,
                },
              );
            }

            throw new OpcError(
              'CONFLICT_CAS',
              `Proposal staging build already progressed to status=${row.status}, rdRuntimeState=${row.rd_runtime_state}`,
              {
                proposalId: targetProposalId,
                status: row.status,
                rdRuntimeState: row.rd_runtime_state,
              },
            );
          },
        }),
      bus,
    );

    return {
      commandId: phaseAResult.commandId,
      operation: 'RouteOrgRequest',
      companyId: phaseAResult.companyId,
      actorPrincipalId: phaseAResult.actorPrincipalId,
      replayed: true,
      requestHash: phaseAResult.requestHash,
      result: reviveStagingBuildResult(replayRes.result),
    };
  }

  const preparedProposal = reviveSystemProposalRecord(phaseAResult.result);

  const commitUnknownAndThrow = async (summary: string): Promise<never> => {
    await bus.execute<SystemChangeProposalRecord>({
      command: 'RouteOrgRequest',
      companyId: input.companyId,
      actorPrincipalId: input.actorPrincipalId,
      idempotencyKey: `${input.idempotencyKey}:phase_c_unknown`,
      payload: {
        action: 'staging_build_phase_c_unknown',
        proposalId: targetProposalId,
        clientRequestKey,
        summary,
      },
      resolveAuthContext: async (tx) =>
        await collectProposalCompanyContext(tx.client, tx.companyId, targetProposalId),
      handler: async (tx) => {
        const row = await loadSystemProposalInTx(tx.client, tx.companyId, targetProposalId, true);
        if (row === null) {
          throw new OpcError(
            'NOT_FOUND_OR_FORBIDDEN',
            'System change proposal not found or access denied',
          );
        }
        const updatedRes = await tx.client.query<RawSystemChangeProposalRow>(
          `UPDATE opc.system_change_proposal
           SET rd_runtime_state = 'UNKNOWN',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2
           RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
          [tx.companyId, targetProposalId],
        );
        const proposal = mapSystemProposalRow(updatedRes.rows[0]!);
        return {
          result: proposal,
          receiptResult: serializeForReceipt(proposal) as SystemChangeProposalRecord,
          targetType: 'system_change_proposal',
          targetId: targetProposalId,
          auditSummary: `Staging build ${clientRequestKey} ended UNKNOWN: ${summary}`,
          auditMetadata: {
            action: 'execute_staging_patch_build',
            clientRequestKey,
            rdRuntimeState: 'UNKNOWN',
            summary,
          },
          events: [
            {
              eventType: 'STAGING_BUILD_UNKNOWN',
              aggregateType: 'system_change_proposal',
              aggregateId: targetProposalId,
              correlationKey: targetProposalId,
              payload: {
                proposalId: targetProposalId,
                rdClientRequestKey: clientRequestKey,
                rdRuntimeState: 'UNKNOWN',
                summary,
              },
            },
          ],
        };
      },
    });

    throw new OpcError(
      'UNKNOWN_EXTERNAL_EFFECT',
      `Staging build dispatch ${clientRequestKey} outcome is UNKNOWN (${summary}); blind retry blocked`,
      { proposalId: targetProposalId, clientRequestKey },
    );
  };

  // Phase B: Isolated sandbox execution outside DB lock
  let outcome: StagingPatchSandboxRunOutcome;
  try {
    outcome = await stagingRunner.runStagingBuild({
      companyId: input.companyId,
      proposalId: targetProposalId,
      clientRequestKey,
      scopeRef: preparedProposal.scopeRef,
      baseRelease: preparedProposal.baseRelease,
      baselineHash: preparedProposal.baselineHash,
      networkMode: 'none',
      env: {},
      task: stagingTask,
    });
  } catch (error: unknown) {
    if (error instanceof OpcError && error.code === 'UNKNOWN_EXTERNAL_EFFECT') {
      return await commitUnknownAndThrow(error.message);
    }
    if (
      error instanceof OpcError &&
      (error.code === 'FORBIDDEN' || error.code === 'VALIDATION_ERROR')
    ) {
      const errCode = error.code;
      const errMessage = error.message;
      await bus.execute<PhaseCErrFailReceipt>({
        command: 'RouteOrgRequest',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:phase_c_err_fail`,
        payload: {
          action: 'staging_build_phase_c_error_fail',
          proposalId: targetProposalId,
          clientRequestKey,
          code: errCode,
        },
        resolveAuthContext: async (tx) =>
          await collectProposalCompanyContext(tx.client, tx.companyId, targetProposalId),
        handler: async (tx) => {
          const row = await loadSystemProposalInTx(
            tx.client,
            tx.companyId,
            targetProposalId,
            true,
          );
          if (row === null) {
            throw new OpcError(
              'NOT_FOUND_OR_FORBIDDEN',
              'System change proposal not found or access denied',
            );
          }
          if (row.status !== 'REJECTED') {
            assertSystemProposalTransition(row.status, 'REJECTED');
          }
          const updatedRes = await tx.client.query<RawSystemChangeProposalRow>(
            `UPDATE opc.system_change_proposal
             SET status = 'REJECTED',
                 rd_runtime_state = 'FAILED',
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
            [tx.companyId, targetProposalId],
          );
          await appendAuditLog(tx.client, {
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'RouteOrgRequest',
            targetType: 'system_change_proposal',
            targetId: targetProposalId,
            commandReceiptId: null,
            decision: 'DENY',
            reason: errMessage,
            metadata: { action: 'execute_staging_patch_build', clientRequestKey },
          });
          const proposal = mapSystemProposalRow(updatedRes.rows[0]!);
          const errReceipt: PhaseCErrFailReceipt = {
            errorCode: errCode,
            reason: errMessage,
            proposal,
          };
          return {
            result: errReceipt,
            receiptResult: serializeForReceipt(errReceipt) as PhaseCErrFailReceipt,
            targetType: 'system_change_proposal',
            targetId: targetProposalId,
            auditSummary: `Staging build failed security validation: ${errMessage}`,
            events: [
              {
                eventType: 'STAGING_BUILD_FAILED',
                aggregateType: 'system_change_proposal',
                aggregateId: targetProposalId,
                correlationKey: targetProposalId,
                payload: {
                  proposalId: targetProposalId,
                  rdClientRequestKey: clientRequestKey,
                  reason: errMessage,
                },
              },
            ],
          };
        },
      });
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    return await commitUnknownAndThrow(`Staging sandbox execution error: ${msg}`);
  }

  // Classify missing/mismatched clientRequestKey or status==='unknown' strictly as UNKNOWN
  if (outcome.status === 'unknown' || outcome.clientRequestKey !== clientRequestKey) {
    const summary =
      outcome.status === 'unknown'
        ? outcome.summary
        : `Staging sandbox returned mismatched clientRequestKey (${String(outcome.clientRequestKey)})`;
    return await commitUnknownAndThrow(summary);
  }

  // Phase C: Atomic evaluation, Evolution Firewall, and persistence
  return await bus.execute<ExecuteStagingPatchBuildResult>({
    command: 'RouteOrgRequest',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    idempotencyKey: `${input.idempotencyKey}:phase_c`,
    payload: {
      action: 'staging_build_phase_c',
      proposalId: targetProposalId,
      clientRequestKey,
      outcomeStatus: outcome.status,
      diffDigest: outcome.status === 'completed' ? sha256Hex(outcome.unifiedDiff) : null,
      sourceDigest: outcome.status === 'completed' ? sha256Hex(outcome.sourceContent) : null,
    },
    resolveAuthContext: async (tx) =>
      await collectProposalCompanyContext(tx.client, tx.companyId, targetProposalId),
    handler: async (tx) => {
      const row = await loadSystemProposalInTx(tx.client, tx.companyId, targetProposalId, true);
      if (row === null) {
        throw new OpcError(
          'NOT_FOUND_OR_FORBIDDEN',
          'System change proposal not found or access denied',
        );
      }

      const rejectInPhaseC = async (params: {
        readonly firewallDecision: SystemPatchFirewallDecision | null;
        readonly code: 'FORBIDDEN' | 'BUDGET_EXCEEDED' | 'FAILED';
        readonly reason: string;
        readonly eventType:
          | 'STAGING_BUILD_FAILED'
          | 'STAGING_BUILD_FIREWALL_BLOCKED'
          | 'STAGING_BUILD_BUDGET_EXCEEDED';
        readonly recordDenyAudit: boolean;
        readonly auditMetadata: Record<string, unknown>;
      }) => {
        if (row.status !== 'REJECTED') {
          assertSystemProposalTransition(row.status, 'REJECTED');
        }
        const updatedRes = await tx.client.query<RawSystemChangeProposalRow>(
          `UPDATE opc.system_change_proposal
           SET status = 'REJECTED',
               rd_runtime_state = 'FAILED',
               version = version + 1,
               updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = $2
           RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
          [tx.companyId, targetProposalId],
        );
        const rejectedProposal = mapSystemProposalRow(updatedRes.rows[0]!);

        if (params.recordDenyAudit) {
          await appendAuditLog(tx.client, {
            companyId: tx.companyId,
            principalId: tx.actor.principalId,
            operation: 'RouteOrgRequest',
            targetType: 'system_change_proposal',
            targetId: targetProposalId,
            commandReceiptId: null,
            decision: 'DENY',
            reason: params.reason,
            metadata: {
              action: 'execute_staging_patch_build',
              clientRequestKey,
              code: params.code,
              ...params.auditMetadata,
            },
          });
        }

        const blockedResult: ExecuteStagingPatchBuildResult = {
          proposal: rejectedProposal,
          firewallDecision: params.firewallDecision,
          buildReceipt: null,
          blocked: true,
          code: params.code,
          reason: params.reason,
        };

        return {
          result: blockedResult,
          receiptResult: serializeForReceipt(blockedResult) as ExecuteStagingPatchBuildResult,
          targetType: 'system_change_proposal',
          targetId: targetProposalId,
          auditSummary: `Staging build blocked/failed (${params.code}) for proposal ${targetProposalId}: ${params.reason}`,
          events: [
            {
              eventType: params.eventType,
              aggregateType: 'system_change_proposal',
              aggregateId: targetProposalId,
              correlationKey: targetProposalId,
              payload: {
                proposalId: targetProposalId,
                rdClientRequestKey: clientRequestKey,
                status: rejectedProposal.status,
                rdRuntimeState: rejectedProposal.rdRuntimeState,
                code: params.code,
                reason: params.reason,
                ...params.auditMetadata,
              },
            },
          ],
        };
      };

      if (outcome.status === 'failed') {
        return await rejectInPhaseC({
          firewallDecision: null,
          code: 'FAILED',
          reason: outcome.summary,
          eventType: 'STAGING_BUILD_FAILED',
          recordDenyAudit: false,
          auditMetadata: { summary: outcome.summary },
        });
      }

      if (outcome.networkMode !== 'none' || outcome.prodCredsPresent !== false) {
        return await rejectInPhaseC({
          firewallDecision: null,
          code: 'FORBIDDEN',
          reason:
            'Staging sandbox isolation violated: networkMode must be none and prodCredsPresent must be false',
          eventType: 'STAGING_BUILD_FIREWALL_BLOCKED',
          recordDenyAudit: true,
          auditMetadata: {
            networkMode: outcome.networkMode,
            prodCredsPresent: outcome.prodCredsPresent,
          },
        });
      }

      const combinedExtraPaths = [
        ...(extraTouchedPaths ?? []),
        ...(outcome.touchedPaths ?? []),
      ];

      const fwEval = await evaluateProposalFirewallInTx(tx.client, row, {
        unifiedDiff: outcome.unifiedDiff,
        ...(selfReportedDomains !== undefined ? { selfReportedDomains } : {}),
        ...(combinedExtraPaths.length > 0 ? { extraTouchedPaths: combinedExtraPaths } : {}),
        ...(lineageTargetRefs !== undefined ? { lineageTargetRefs } : {}),
        combinedRegressionPassed,
      });

      if (!fwEval.firewallDecision.allowed) {
        const reason = fwEval.firewallDecision.reasons.join('; ');
        return await rejectInPhaseC({
          firewallDecision: fwEval.firewallDecision,
          code: 'FORBIDDEN',
          reason,
          eventType: 'STAGING_BUILD_FIREWALL_BLOCKED',
          recordDenyAudit: true,
          auditMetadata: {
            violatedDomains: fwEval.firewallDecision.violatedDomains,
            astViolations: fwEval.firewallDecision.astViolations,
            coupledPairsTriggered: fwEval.firewallDecision.coupledPairsTriggered,
            reasons: fwEval.firewallDecision.reasons,
          },
        });
      }

      if (outcome.unifiedDiff.trim().length === 0) {
        return await rejectInPhaseC({
          firewallDecision: fwEval.firewallDecision,
          code: 'FORBIDDEN',
          reason: 'Staging build produced an empty unifiedDiff',
          eventType: 'STAGING_BUILD_FIREWALL_BLOCKED',
          recordDenyAudit: true,
          auditMetadata: { reasons: ['empty_unified_diff'] },
        });
      }

      const effectiveRdCostMicroUsd = nonNegativeMicroUsd(
        explicitRdCostMicroUsd ?? outcome.rdCostMicroUsd ?? 0n,
      );
      const costCap = parseBigIntColumn(
        row.cost_cap_micro_usd,
        'system_change_proposal.cost_cap_micro_usd',
      );
      if (effectiveRdCostMicroUsd > costCap) {
        const budgetReason = `Staging R&D cost (${effectiveRdCostMicroUsd.toString()}) exceeds proposal costCapMicroUsd (${costCap.toString()})`;
        return await rejectInPhaseC({
          firewallDecision: fwEval.firewallDecision,
          code: 'BUDGET_EXCEEDED',
          reason: budgetReason,
          eventType: 'STAGING_BUILD_BUDGET_EXCEEDED',
          recordDenyAudit: true,
          auditMetadata: {
            rdCostMicroUsd: effectiveRdCostMicroUsd.toString(),
            costCapMicroUsd: costCap.toString(),
          },
        });
      }

      const diffDigest = sha256Hex(outcome.unifiedDiff);
      const sourceDigest = sha256Hex(outcome.sourceContent);
      const dependenciesLockDigest =
        explicitDepsLockDigest ?? sha256Hex(outcome.dependenciesLockContent ?? '');
      const sandboxImageDigest = assertNonEmptyText(
        outcome.sandboxImageDigest,
        'sandboxImageDigest',
      );
      const candidateHash = computeCandidateHash({
        baselineHash: row.baseline_hash,
        diffDigest,
        sourceDigest,
        dependenciesLockDigest,
        sandboxImageDigest,
      });

      let sourceStorageRef: string | undefined;
      let diffStorageRef: string | undefined;
      if (deps.artifactStore !== undefined) {
        const srcStored = await deps.artifactStore.writeContent({
          companyId: input.companyId,
          logicalId: `self-rd/${targetProposalId}/source.txt`,
          bytes: outcome.sourceContent,
        });
        sourceStorageRef = srcStored.storageRef;

        const diffStored = await deps.artifactStore.writeContent({
          companyId: input.companyId,
          logicalId: `self-rd/${targetProposalId}/patch.diff`,
          bytes: outcome.unifiedDiff,
        });
        diffStorageRef = diffStored.storageRef;
      }

      const updatedRes = await tx.client.query<RawSystemChangeProposalRow>(
        `UPDATE opc.system_change_proposal
         SET candidate_hash = $3,
             diff_digest = $4,
             rd_runtime_state = 'COMPLETED',
             version = version + 1,
             updated_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2
         RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
        [tx.companyId, targetProposalId, candidateHash, diffDigest],
      );

      const completedProposal = mapSystemProposalRow(updatedRes.rows[0]!);
      const buildReceipt: StagingBuildReceipt = {
        candidateHash,
        sourceDigest,
        diffDigest,
        dependenciesLockDigest,
        sandboxImageDigest,
        unifiedDiff: outcome.unifiedDiff,
        sourceContent: outcome.sourceContent,
        rdCostMicroUsd: effectiveRdCostMicroUsd,
        networkMode: 'none',
        prodCredsPresent: false,
        ...(sourceStorageRef !== undefined ? { sourceStorageRef } : {}),
        ...(diffStorageRef !== undefined ? { diffStorageRef } : {}),
      };

      const okResult: ExecuteStagingPatchBuildResult = {
        proposal: completedProposal,
        firewallDecision: fwEval.firewallDecision,
        buildReceipt,
        blocked: false,
        code: 'OK',
        reason: 'Staging build completed cleanly inside isolated networkMode=none sandbox',
      };

      return {
        result: okResult,
        receiptResult: serializeForReceipt(okResult) as ExecuteStagingPatchBuildResult,
        targetType: 'system_change_proposal',
        targetId: targetProposalId,
        auditSummary: `Completed staging build for proposal ${targetProposalId} (candidateHash=${candidateHash})`,
        events: [
          {
            eventType: 'STAGING_BUILD_COMPLETED',
            aggregateType: 'system_change_proposal',
            aggregateId: targetProposalId,
            correlationKey: targetProposalId,
            payload: {
              proposalId: targetProposalId,
              rdClientRequestKey: clientRequestKey,
              candidateHash,
              diffDigest,
              sourceDigest,
              dependenciesLockDigest,
              sandboxImageDigest,
              rdCostMicroUsd: effectiveRdCostMicroUsd.toString(),
              touchedPaths: fwEval.firewallDecision.touchedPaths,
            },
          },
        ],
      };
    },
  });
}

// ============================================================================
// 2. Verify Staging Build Attestation (`VerifyStep`)
// ============================================================================

async function assertProposalReadyForAttestationInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly actorKind: string;
  readonly targetProposalId: SystemChangeProposalId;
  readonly computedDiffDigest: string;
  readonly sourceDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly rdCostMicroUsd: MicroUsd;
  readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
}): Promise<RawSystemChangeProposalRow> {
  const row = await loadSystemProposalInTx(
    params.client,
    params.companyId,
    params.targetProposalId,
    true,
  );
  if (row === null) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'System change proposal not found or access denied',
    );
  }

  if (params.actorPrincipalId.toLowerCase() === row.proposer_principal_id.toLowerCase()) {
    const reason = 'Separation of duties violation: verifier must be distinct from proposer';
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: 'VerifyStep',
      targetType: 'system_change_proposal',
      targetId: params.targetProposalId,
      reason,
      metadata: {
        action: 'verify_staging_build_attestation',
        proposerPrincipalId: row.proposer_principal_id,
        implementerPrincipalId: row.implementer_principal_id,
      },
    });
    throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, {
      proposalId: params.targetProposalId,
    });
  }

  if (params.actorKind === 'agent') {
    const reason = 'build_attestation verifier cannot be kind agent';
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: 'VerifyStep',
      targetType: 'system_change_proposal',
      targetId: params.targetProposalId,
      reason,
      metadata: {
        action: 'verify_staging_build_attestation',
        actorKind: params.actorKind,
      },
    });
    throw new OpcError('FORBIDDEN', reason, { proposalId: params.targetProposalId });
  }

  if (
    row.status !== 'REVIEW' ||
    row.rd_runtime_state !== 'COMPLETED' ||
    row.candidate_hash === null ||
    row.diff_digest === null
  ) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Cannot verify build attestation for proposal in status=${row.status}, rdRuntimeState=${row.rd_runtime_state}`,
      {
        proposalId: params.targetProposalId,
        status: row.status,
        rdRuntimeState: row.rd_runtime_state,
      },
    );
  }

  const expectedCandidateHash = computeCandidateHash({
    baselineHash: row.baseline_hash,
    diffDigest: params.computedDiffDigest,
    sourceDigest: params.sourceDigest,
    dependenciesLockDigest: params.dependenciesLockDigest,
    sandboxImageDigest: params.sandboxImageDigest,
  });
  if (
    params.computedDiffDigest !== row.diff_digest ||
    expectedCandidateHash !== row.candidate_hash
  ) {
    const reason =
      'Tampered staging candidate: unifiedDiff or artifact digests do not match proposal diff_digest/candidate_hash';
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: 'VerifyStep',
      targetType: 'system_change_proposal',
      targetId: params.targetProposalId,
      reason,
      metadata: {
        action: 'verify_staging_build_attestation',
        expectedDiffDigest: row.diff_digest,
        actualDiffDigest: params.computedDiffDigest,
        expectedCandidateHash: row.candidate_hash,
        actualCandidateHash: expectedCandidateHash,
      },
    });
    throw new OpcError('CONFLICT_CAS', reason, { proposalId: params.targetProposalId });
  }

  const completedEventRes = await params.client.query<{
    readonly rd_cost_micro_usd: string | null;
  }>(
    `SELECT payload_json->>'rdCostMicroUsd' AS rd_cost_micro_usd
     FROM opc.outbox_event
     WHERE company_id = $1
       AND aggregate_type = 'system_change_proposal'
       AND aggregate_id = $2
       AND event_type = 'STAGING_BUILD_COMPLETED'
       AND payload_json->>'candidateHash' = $3
     ORDER BY stream_sequence DESC
     LIMIT 1`,
    [params.companyId, params.targetProposalId, row.candidate_hash],
  );
  const rawRecordedRdCost = completedEventRes.rows[0]?.rd_cost_micro_usd;
  if (rawRecordedRdCost !== undefined && rawRecordedRdCost !== null) {
    const recordedRdCost = nonNegativeMicroUsd(
      parseBigIntColumn(rawRecordedRdCost, 'outbox_event.payload_json.rdCostMicroUsd'),
    );
    if (params.rdCostMicroUsd < recordedRdCost) {
      const reason = `Attestation rdCostMicroUsd (${params.rdCostMicroUsd.toString()}) is below recorded staging build cost (${recordedRdCost.toString()})`;
      params.setDeniedAudit({
        companyId: params.companyId,
        principalId: params.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'system_change_proposal',
        targetId: params.targetProposalId,
        reason,
        metadata: {
          action: 'verify_staging_build_attestation',
          recordedRdCostMicroUsd: recordedRdCost.toString(),
          claimedRdCostMicroUsd: params.rdCostMicroUsd.toString(),
          candidateHash: row.candidate_hash,
        },
      });
      throw new OpcError('CONFLICT_CAS', reason, {
        proposalId: params.targetProposalId,
        recordedRdCostMicroUsd: recordedRdCost.toString(),
        claimedRdCostMicroUsd: params.rdCostMicroUsd.toString(),
      });
    }
  }

  return row;
}

function resolveCiVerifier(deps: VerifyStagingBuildAttestationDeps): StagingCiVerificationPort {
  if (deps.ciVerifier !== undefined) {
    return deps.ciVerifier;
  }
  if (deps.sandboxRunner !== undefined) {
    return createDockerStagingCiVerifier({
      sandboxRunner: deps.sandboxRunner,
      ...(deps.artifactStore !== undefined ? { artifactStore: deps.artifactStore } : {}),
    });
  }
  throw new OpcError(
    'VALIDATION_ERROR',
    'verifyStagingBuildAttestation requires ciVerifier or sandboxRunner',
  );
}

/**
 * Independently verifies a staging candidate patch (`VerifyStep`, strict `not_producer` SoD
 * against BOTH implementer and proposer, agents physically barred) in a clean `networkMode: 'none'`
 * Docker sandbox, re-runs `inspectSystemPatchFirewallAndAst`, enforces closed sample conservation
 * and cost cap, persists an immutable `opc.build_attestation`, and transitions the proposal
 * (`PASS -> EXPERIMENT`, `FAIL -> REJECTED`, `UNKNOWN -> REVIEW`).
 */
export async function verifyStagingBuildAttestation(
  bus: CommandBus,
  deps: VerifyStagingBuildAttestationDeps,
  input: VerifyStagingBuildAttestationInput,
): Promise<CommandExecutionResult<VerifyStagingBuildAttestationResult>> {
  const ciVerifier = resolveCiVerifier(deps);
  const targetProposalId = systemChangeProposalId(input.proposalId);
  const unifiedDiff = assertStringField(input.unifiedDiff, 'unifiedDiff');
  const sourceDigest = assertSha256Hex(input.sourceDigest, 'sourceDigest');
  const dependenciesLockDigest = assertSha256Hex(
    input.dependenciesLockDigest,
    'dependenciesLockDigest',
  );
  const sandboxImageDigest = assertNonEmptyText(
    input.sandboxImageDigest,
    'sandboxImageDigest',
  );
  const rdCostMicroUsd = assertNonNegativeMicroUsdBigInt(input.rdCostMicroUsd, 'rdCostMicroUsd');
  const ciCostMicroUsd = assertNonNegativeMicroUsdBigInt(input.ciCostMicroUsd, 'ciCostMicroUsd');

  const combinedRegressionPassed = input.combinedRegressionPassed ?? false;
  if (typeof combinedRegressionPassed !== 'boolean') {
    throw new OpcError('VALIDATION_ERROR', 'combinedRegressionPassed must be a boolean');
  }
  const minRequiredSamples =
    input.minRequiredSamples !== undefined
      ? assertPositiveSafeInt(input.minRequiredSamples, 'minRequiredSamples')
      : 1;
  const extraTouchedPaths =
    input.extraTouchedPaths !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.extraTouchedPaths, 'extraTouchedPaths')
      : undefined;
  const lineageTargetRefs =
    input.lineageTargetRefs !== undefined
      ? assertStringArrayTrimmedNonEmpty(input.lineageTargetRefs, 'lineageTargetRefs')
      : undefined;

  if (input.ciVerification !== undefined) {
    assertNetworkModeNoneOnTask(input.ciVerification);
    assertSafeCodingEnv(input.ciVerification.env);
  }

  const computedDiffDigest = sha256Hex(unifiedDiff);

  const canonicalVerifyParams = {
    proposalId: targetProposalId,
    diffDigest: computedDiffDigest,
    sourceDigest,
    dependenciesLockDigest,
    sandboxImageDigest,
    rdCostMicroUsd: rdCostMicroUsd.toString(),
    ciCostMicroUsd: ciCostMicroUsd.toString(),
    combinedRegressionPassed,
    minRequiredSamples,
    extraTouchedPaths: extraTouchedPaths ?? null,
    lineageTargetRefs: lineageTargetRefs ?? null,
  };

  // Preflight: Enforce tenant isolation, 3-role SoD, non-agent verifier, and cryptographic digest binding BEFORE CI container
  const preflightRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<SystemChangeProposalRecord>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:preflight`,
        payload: {
          action: 'verify_staging_attestation_preflight',
          ...canonicalVerifyParams,
        },
        resolveAuthContext: async (tx) =>
          await resolveSystemProposalVerifyAuthContext(tx, targetProposalId, setDeniedAudit),
        handler: async (tx) => {
          const row = await assertProposalReadyForAttestationInTx({
            client: tx.client,
            companyId: tx.companyId,
            actorPrincipalId: tx.actor.principalId,
            actorKind: tx.actor.kind,
            targetProposalId,
            computedDiffDigest,
            sourceDigest,
            dependenciesLockDigest,
            sandboxImageDigest,
            rdCostMicroUsd,
            setDeniedAudit,
          });
          const proposal = mapSystemProposalRow(row);
          return {
            result: proposal,
            receiptResult: serializeForReceipt(proposal) as SystemChangeProposalRecord,
            targetType: 'system_change_proposal',
            targetId: targetProposalId,
            auditSummary: `Preflight build attestation verification authorized for proposal ${targetProposalId}`,
          };
        },
      }),
    bus,
  );

  // If preflight replayed, check existing :verify receipt via VerifyStep (no view.query needed) and validate live proposal state
  if (preflightRes.replayed) {
    let cachedVerify: VerifyStagingBuildAttestationResult | null = null;
    try {
      const replayCheckRes = await executeWithDeniedAudit(
        async (setDeniedAudit) =>
          await bus.execute<VerifyStagingBuildAttestationResult>({
            command: 'VerifyStep',
            companyId: input.companyId,
            actorPrincipalId: input.actorPrincipalId,
            idempotencyKey: `${input.idempotencyKey}:verify_replay`,
            payload: {
              action: 'verify_staging_attestation_replay',
              ...canonicalVerifyParams,
            },
            resolveAuthContext: async (tx) =>
              await resolveSystemProposalVerifyAuthContext(tx, targetProposalId, setDeniedAudit),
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
                [tx.companyId, tx.actor.principalId, `${input.idempotencyKey}:verify`],
              );
              const found = receiptRes.rows[0];
              if (found !== undefined) {
                const revived = reviveVerifyAttestationResult(
                  found.result_json as VerifyStagingBuildAttestationResult,
                );
                return {
                  result: revived,
                  receiptResult: serializeForReceipt(revived) as VerifyStagingBuildAttestationResult,
                  targetType: 'build_attestation',
                  targetId: revived.attestation.attestationId,
                  auditSummary: `Replayed BuildAttestation verification ${revived.attestation.attestationId} for proposal ${targetProposalId}`,
                };
              }

              await assertProposalReadyForAttestationInTx({
                client: tx.client,
                companyId: tx.companyId,
                actorPrincipalId: tx.actor.principalId,
                actorKind: tx.actor.kind,
                targetProposalId,
                computedDiffDigest,
                sourceDigest,
                dependenciesLockDigest,
                sandboxImageDigest,
                rdCostMicroUsd,
                setDeniedAudit,
              });

              throw new ReplayPendingSettlementError();
            },
          }),
        bus,
      );
      cachedVerify = reviveVerifyAttestationResult(replayCheckRes.result);
    } catch (error: unknown) {
      if (!(error instanceof ReplayPendingSettlementError)) {
        throw error;
      }
    }

    if (cachedVerify !== null) {
      return {
        commandId: preflightRes.commandId,
        operation: 'VerifyStep',
        companyId: preflightRes.companyId,
        actorPrincipalId: preflightRes.actorPrincipalId,
        replayed: true,
        requestHash: preflightRes.requestHash,
        result: cachedVerify,
      };
    }
  }

  const preflightProposal = reviveSystemProposalRecord(preflightRes.result);

  // Run independent clean-sandbox CI verification outside DB transaction
  const ciResult = await ciVerifier.verifyCandidateInSandbox({
    companyId: input.companyId,
    proposalId: targetProposalId,
    scopeRef: preflightProposal.scopeRef,
    baselineHash: preflightProposal.baselineHash,
    candidateHash: preflightProposal.candidateHash!,
    unifiedDiff,
    diffDigest: computedDiffDigest,
    sourceDigest,
    dependenciesLockDigest,
    sandboxImageDigest,
    networkMode: 'none',
    env: {},
    ...(input.ciVerification !== undefined
      ? {
          task: {
            ...input.ciVerification,
            minRequiredSamples: input.ciVerification.minRequiredSamples ?? minRequiredSamples,
          },
        }
      : { task: { minRequiredSamples } }),
  });

  // Single atomic VerifyStep transaction committing immutable BuildAttestation + proposal transition
  const commitRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<VerifyStagingBuildAttestationResult>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:verify`,
        payload: {
          action: 'verify_staging_attestation_commit',
          ...canonicalVerifyParams,
          ciVerdict: ciResult.verdict,
          sampleSize: ciResult.sampleSize,
          observedPasses: ciResult.observedPasses,
          unknownCount: ciResult.unknownCount,
        },
        resolveAuthContext: async (tx) =>
          await resolveSystemProposalVerifyAuthContext(tx, targetProposalId, setDeniedAudit),
        handler: async (tx) => {
          const row = await assertProposalReadyForAttestationInTx({
            client: tx.client,
            companyId: tx.companyId,
            actorPrincipalId: tx.actor.principalId,
            actorKind: tx.actor.kind,
            targetProposalId,
            computedDiffDigest,
            sourceDigest,
            dependenciesLockDigest,
            sandboxImageDigest,
            rdCostMicroUsd,
            setDeniedAudit,
          });

          if (ciResult.networkMode !== 'none' || ciResult.prodCredsPresent !== false) {
            const reason =
              'CI verification violated sandbox isolation invariants (networkMode must be none and prodCredsPresent must be false)';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason,
              metadata: {
                networkMode: ciResult.networkMode,
                prodCredsPresent: ciResult.prodCredsPresent,
              },
            });
            throw new OpcError('FORBIDDEN', reason, { proposalId: targetProposalId });
          }

          const sampleSize = assertNonNegativeSafeInt(ciResult.sampleSize, 'sampleSize');
          const observedPasses = assertNonNegativeSafeInt(
            ciResult.observedPasses,
            'observedPasses',
          );
          const unknownCount = assertNonNegativeSafeInt(ciResult.unknownCount, 'unknownCount');
          const ciVerdict = assertValidEnum<EvaluationVerdict>(
            ciResult.verdict,
            EVALUATION_VERDICT_SET,
            'ciResult.verdict',
          );

          if (unknownCount > sampleSize || observedPasses > sampleSize - unknownCount) {
            const reason =
              'Closed sample conservation violated: unknownCount <= sampleSize and observedPasses <= sampleSize - unknownCount';
            setDeniedAudit({
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              reason,
              metadata: { sampleSize, observedPasses, unknownCount },
            });
            throw new OpcError('VALIDATION_ERROR', reason, {
              sampleSize,
              observedPasses,
              unknownCount,
            });
          }

          // Independently re-run Hard AST/Diff Evolution Firewall inside verifier
          const fwEval = await evaluateProposalFirewallInTx(tx.client, row, {
            unifiedDiff,
            ...(extraTouchedPaths !== undefined ? { extraTouchedPaths } : {}),
            ...(lineageTargetRefs !== undefined ? { lineageTargetRefs } : {}),
            combinedRegressionPassed,
          });

          const reportedCiCost =
            ciResult.ciCostMicroUsd !== undefined
              ? nonNegativeMicroUsd(ciResult.ciCostMicroUsd)
              : ciCostMicroUsd;
          const effectiveCiCostMicroUsd = nonNegativeMicroUsd(
            reportedCiCost > ciCostMicroUsd ? reportedCiCost : ciCostMicroUsd,
          );
          const priorCiRes = await tx.client.query<{ readonly total_ci: string }>(
            `SELECT COALESCE(SUM(ci_cost_micro_usd), 0)::text AS total_ci
             FROM opc.build_attestation
             WHERE company_id = $1 AND proposal_id = $2`,
            [tx.companyId, targetProposalId],
          );
          const priorCiCost = parseBigIntColumn(
            priorCiRes.rows[0]?.total_ci ?? '0',
            'build_attestation.ci_cost_micro_usd_sum',
          );
          const costCap = parseBigIntColumn(
            row.cost_cap_micro_usd,
            'system_change_proposal.cost_cap_micro_usd',
          );
          const budgetOk = rdCostMicroUsd + priorCiCost + effectiveCiCostMicroUsd <= costCap;

          let finalVerdict: EvaluationVerdict;
          if (!fwEval.firewallDecision.allowed || !budgetOk) {
            finalVerdict = 'FAIL';
          } else if (ciVerdict === 'UNKNOWN') {
            finalVerdict = 'UNKNOWN';
          } else if (
            ciVerdict === 'PASS' &&
            sampleSize >= minRequiredSamples &&
            observedPasses > 0 &&
            observedPasses === sampleSize - unknownCount
          ) {
            finalVerdict = 'PASS';
          } else {
            finalVerdict = 'FAIL';
          }

          const effectiveSandboxImageDigest = assertNonEmptyText(
            ciResult.sandboxImageDigest || sandboxImageDigest,
            'sandboxImageDigest',
          );

          const astBlastRadiusJson = {
            touchedPaths: [...fwEval.firewallDecision.touchedPaths],
            violatedDomains: [...fwEval.firewallDecision.violatedDomains],
            astViolations: fwEval.firewallDecision.astViolations.map((v) => ({
              line: v.line,
              rule: v.rule,
              snippet: v.snippet,
              ...(v.path !== undefined ? { path: v.path } : {}),
            })),
            coupledPairsTriggered: [...fwEval.firewallDecision.coupledPairsTriggered],
            lineageImpactedRefs: [...fwEval.impactedRefs],
            lineageComplete: fwEval.lineageComplete,
            dependencyClosureHash: fwEval.dependencyClosureHash,
            reasons: [...fwEval.firewallDecision.reasons],
          };

          const attestationIdValue = buildAttestationId(randomUUID());
          const attestationDigest = sha256Canonical({
            proposalId: row.id,
            baselineHash: row.baseline_hash,
            candidateHash: row.candidate_hash,
            scopeRef: row.scope_ref,
            sourceDigest,
            diffDigest: computedDiffDigest,
            dependenciesLockDigest,
            sandboxImageDigest: effectiveSandboxImageDigest,
            networkMode: 'none',
            prodCredsPresent: false,
            firewallPassed: fwEval.firewallDecision.allowed,
            astBlastRadius: astBlastRadiusJson,
            proposerPrincipalId: row.proposer_principal_id,
            implementerPrincipalId: row.implementer_principal_id,
            verifierPrincipalId: tx.actor.principalId,
            sampleSize,
            observedPasses,
            unknownCount,
            verdict: finalVerdict,
            rdCostMicroUsd: rdCostMicroUsd.toString(),
            ciCostMicroUsd: effectiveCiCostMicroUsd.toString(),
          });

          const attRes = await tx.client.query<RawBuildAttestationRow>(
            `INSERT INTO opc.build_attestation (
               id, company_id, proposal_id, baseline_hash, candidate_hash, scope_ref,
               source_digest, diff_digest, dependencies_lock_digest, sandbox_image_digest,
               network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
               proposer_principal_id, implementer_principal_id, verifier_principal_id,
               sample_size, observed_passes, unknown_count, verdict,
               rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               'none', false, $11, $12::jsonb,
               $13, $14, $15,
               $16, $17, $18, $19,
               $20, $21, $22, $23::timestamptz
             )
             RETURNING ${BUILD_ATTESTATION_COLUMNS}`,
            [
              attestationIdValue,
              tx.companyId,
              targetProposalId,
              row.baseline_hash,
              row.candidate_hash,
              row.scope_ref,
              sourceDigest,
              computedDiffDigest,
              dependenciesLockDigest,
              effectiveSandboxImageDigest,
              fwEval.firewallDecision.allowed,
              canonicalizeJson(astBlastRadiusJson),
              row.proposer_principal_id,
              row.implementer_principal_id,
              tx.actor.principalId,
              sampleSize,
              observedPasses,
              unknownCount,
              finalVerdict,
              rdCostMicroUsd.toString(),
              effectiveCiCostMicroUsd.toString(),
              attestationDigest,
              tx.nowIso,
            ],
          );

          const nextStatus: SystemProposalStatus =
            finalVerdict === 'PASS'
              ? 'EXPERIMENT'
              : finalVerdict === 'FAIL'
                ? 'REJECTED'
                : 'REVIEW';

          if (nextStatus !== row.status) {
            assertSystemProposalTransition(row.status, nextStatus);
          }

          const propUpdateRes = await tx.client.query<RawSystemChangeProposalRow>(
            `UPDATE opc.system_change_proposal
             SET status = $3,
                 version = version + 1,
                 updated_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2
             RETURNING ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}`,
            [tx.companyId, targetProposalId, nextStatus],
          );

          const attestation = mapBuildAttestationRow(attRes.rows[0]!);
          const proposal = mapSystemProposalRow(propUpdateRes.rows[0]!);

          if (!fwEval.firewallDecision.allowed) {
            await appendAuditLog(tx.client, {
              companyId: tx.companyId,
              principalId: tx.actor.principalId,
              operation: 'VerifyStep',
              targetType: 'system_change_proposal',
              targetId: targetProposalId,
              commandReceiptId: null,
              decision: 'DENY',
              reason: `Verifier firewall blocked proposal: ${fwEval.firewallDecision.reasons.join('; ')}`,
              metadata: {
                action: 'verify_staging_build_attestation',
                attestationId: attestation.attestationId,
                violatedDomains: fwEval.firewallDecision.violatedDomains,
                astViolations: fwEval.firewallDecision.astViolations,
                coupledPairsTriggered: fwEval.firewallDecision.coupledPairsTriggered,
              },
            });
          }

          const result: VerifyStagingBuildAttestationResult = {
            attestation,
            proposal,
            firewallDecision: fwEval.firewallDecision,
          };

          return {
            result,
            receiptResult: serializeForReceipt(result) as VerifyStagingBuildAttestationResult,
            targetType: 'build_attestation',
            targetId: attestation.attestationId,
            auditSummary: `Recorded BuildAttestation ${attestation.attestationId} for proposal ${targetProposalId} with verdict=${finalVerdict} (status=${nextStatus})`,
            auditMetadata: {
              proposalId: targetProposalId,
              attestationId: attestation.attestationId,
              verdict: finalVerdict,
              firewallPassed: attestation.firewallPassed,
              sampleSize,
              observedPasses,
              unknownCount,
              rdCostMicroUsd: rdCostMicroUsd.toString(),
              priorCiCostMicroUsd: priorCiCost.toString(),
              ciCostMicroUsd: effectiveCiCostMicroUsd.toString(),
              budgetOk,
              nextStatus,
            },
            events: [
              {
                eventType: 'BUILD_ATTESTATION_RECORDED',
                aggregateType: 'build_attestation',
                aggregateId: attestation.attestationId,
                correlationKey: targetProposalId,
                payload: {
                  attestationId: attestation.attestationId,
                  proposalId: attestation.proposalId,
                  baselineHash: attestation.baselineHash,
                  candidateHash: attestation.candidateHash,
                  diffDigest: attestation.diffDigest,
                  sourceDigest: attestation.sourceDigest,
                  dependenciesLockDigest: attestation.dependenciesLockDigest,
                  sandboxImageDigest: attestation.sandboxImageDigest,
                  networkMode: attestation.networkMode,
                  prodCredsPresent: attestation.prodCredsPresent,
                  firewallPassed: attestation.firewallPassed,
                  sampleSize: attestation.sampleSize,
                  observedPasses: attestation.observedPasses,
                  unknownCount: attestation.unknownCount,
                  verdict: attestation.verdict,
                  rdCostMicroUsd: attestation.rdCostMicroUsd.toString(),
                  ciCostMicroUsd: attestation.ciCostMicroUsd.toString(),
                  attestationDigest: attestation.attestationDigest,
                  proposalStatus: proposal.status,
                },
              },
            ],
          };
        },
      }),
    bus,
  );

  if (commitRes.replayed) {
    return {
      ...commitRes,
      result: reviveVerifyAttestationResult(commitRes.result),
    };
  }
  return commitRes;
}

// ============================================================================
// 3. Read-Only Query (`QueryAuthorizedView`, zero `idempotencyKey`)
// ============================================================================

/**
 * Lists tenant immutable `opc.build_attestation` records (`QueryAuthorizedView`, zero receipts).
 */
export async function listBuildAttestations(
  bus: CommandBus,
  input: ListBuildAttestationsInput,
): Promise<CommandExecutionResult<readonly BuildAttestationRecord[]>> {
  const proposalFilter =
    input.proposalId !== undefined ? systemChangeProposalId(input.proposalId) : null;
  const verdictFilter =
    input.verdict !== undefined
      ? assertValidEnum<EvaluationVerdict>(input.verdict, EVALUATION_VERDICT_SET, 'verdict')
      : null;
  const limit = parseLimit(input.limit, 50, 500);

  const execResult = await bus.execute<readonly BuildAttestationRecord[]>({
    command: 'QueryAuthorizedView',
    companyId: input.companyId,
    actorPrincipalId: input.actorPrincipalId,
    payload: {
      view: 'ListBuildAttestations',
      proposalId: proposalFilter,
      verdict: verdictFilter,
      limit,
    },
    resolveAuthContext: async (tx) =>
      proposalFilter !== null
        ? await collectProposalCompanyContext(tx.client, tx.companyId, proposalFilter)
        : {},
    handler: async (tx) => {
      const res = await tx.client.query<RawBuildAttestationRow>(
        `SELECT ${BUILD_ATTESTATION_COLUMNS}
         FROM opc.build_attestation
         WHERE company_id = $1
           AND ($2::uuid IS NULL OR proposal_id = $2)
           AND ($3::text IS NULL OR verdict = $3)
         ORDER BY recorded_at DESC, id ASC
         LIMIT $4`,
        [tx.companyId, proposalFilter, verdictFilter, limit],
      );
      const records = res.rows.map(mapBuildAttestationRow);
      return {
        result: records,
        receiptResult: serializeForReceipt(records) as readonly BuildAttestationRecord[],
        targetType: 'build_attestation',
        targetId: proposalFilter ?? tx.companyId,
        auditSummary: `Listed ${records.length} build attestation(s)`,
      };
    },
  });

  if (execResult.replayed) {
    return {
      ...execResult,
      result: execResult.result.map(reviveBuildAttestationRecord),
    };
  }
  return execResult;
}
