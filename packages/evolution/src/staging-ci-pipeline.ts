import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import ts from 'typescript';
import {
  DIAGNOSIS_SEVERITIES,
  EVALUATION_VERDICTS,
  RD_RUNTIME_STATES,
  SYSTEM_PROPOSAL_STATUSES,
  assertSystemProposalTransition,
  inspectSystemPatchFirewallAndAst,
  type AstViolation,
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
  wasDeniedAuditRecorded,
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
import {
  PROTECTED_SELF_RD_PATHS,
  analyzeCandidateTreeImportFirewall,
  type CandidateTreeImportFirewallResult,
} from './ast-import-analyzer.js';
import type { SystemChangeProposalRecord, SystemRollbackPlan } from './self-diagnosis.js';

const execFileAsync = promisify(execFile);

const DEFAULT_REPO_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_STAGING_SANDBOX_IMAGE = 'python:3.11-alpine';
const DEFAULT_TS_SANDBOX_IMAGE = 'node:22-alpine';
const DEFAULT_STAGING_TIMEOUT_MS = 30_000;
const DEFAULT_CI_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_LINEAGE_NODES = 4096;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMAGE_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/;
const GIT_PREFIX_REGEX = /^[abicow]\//;
const UNIFIED_HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;
const ASCII_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const PERCENT_ENCODING_REGEX = /%[0-9a-fA-F]{2}/;
const TS_SOURCE_EXT_REGEX = /\.(?:ts|tsx|mts|cts)$/i;
const RUNTIME_COPY_EXT_REGEX = /\.(?:js|mjs|cjs|json)$/i;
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
  candidate_artifact_ref, candidate_artifact_sha256,
  network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
  proposer_principal_id, implementer_principal_id, verifier_principal_id,
  sample_size, observed_passes, unknown_count, verdict,
  rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest, recorded_at
`;

const COMBINED_REGRESSION_ATTESTATION_COLUMNS = `
  id, company_id, mutex_group, covered_proposals_json, scope_baselines_json,
  merged_tree_sha256,
  sandbox_image_digest, network_mode, prod_creds_present, firewall_passed,
  sample_size, observed_passes, unknown_count, verdict, ci_receipt_digest,
  verifier_principal_id, attestation_digest, recorded_at
`;

export const DEFAULT_BUILTIN_PY_BASELINE_SOURCE = [
  'def normalize_whitespace(text: str) -> str:',
  '    return str(text or "").strip()',
  '',
].join('\n');

export const DEFAULT_BUILTIN_PY_REGRESSION_TESTS_PY = [
  'import importlib.util',
  'import os',
  '',
  'def _load_candidate():',
  '    path = os.environ["OPC_CANDIDATE_PATH"]',
  '    spec = importlib.util.spec_from_file_location("opc_candidate", path)',
  '    assert spec is not None and spec.loader is not None',
  '    mod = importlib.util.module_from_spec(spec)',
  '    spec.loader.exec_module(mod)',
  '    return mod',
  '',
  'def test_trims_leading_and_trailing():',
  '    mod = _load_candidate()',
  '    assert mod.normalize_whitespace("  hello  ") == "hello"',
  '',
  'def test_collapses_internal_spaces():',
  '    mod = _load_candidate()',
  '    assert mod.normalize_whitespace("  hello   world  ") == "hello world"',
  '',
  'def test_collapses_tabs_and_newlines():',
  '    mod = _load_candidate()',
  '    assert mod.normalize_whitespace("a\\t\\t b\\n\\nc") == "a b c"',
  '',
  'def test_handles_empty_and_none():',
  '    mod = _load_candidate()',
  '    assert mod.normalize_whitespace("") == ""',
  '    assert mod.normalize_whitespace(None) == ""',
  '',
  'def test_preserves_single_token():',
  '    mod = _load_candidate()',
  '    assert mod.normalize_whitespace("opc-os") == "opc-os"',
  '',
].join('\n');

export const DEFAULT_BUILTIN_TS_BASELINE_SOURCE = [
  'export function normalizeWhitespace(text: string): string {',
  '  return text.trim();',
  '}',
  '',
].join('\n');

export const DEFAULT_BUILTIN_TS_REGRESSION_TESTS_MJS = [
  'import assert from "node:assert/strict";',
  'import { createRequire } from "node:module";',
  '',
  'const require = createRequire(import.meta.url);',
  'function loadCandidate() {',
  '  return require(process.env.OPC_CANDIDATE_PATH);',
  '}',
  '',
  'export const REGRESSION_TESTS = [',
  '  [',
  '    "test_trims_leading_and_trailing",',
  '    () => {',
  '      const mod = loadCandidate();',
  '      assert.equal(mod.normalizeWhitespace("  hello  "), "hello");',
  '    },',
  '  ],',
  '  [',
  '    "test_collapses_internal_spaces",',
  '    () => {',
  '      const mod = loadCandidate();',
  '      assert.equal(mod.normalizeWhitespace("  hello   world  "), "hello world");',
  '    },',
  '  ],',
  '  [',
  '    "test_collapses_tabs_and_newlines",',
  '    () => {',
  '      const mod = loadCandidate();',
  '      assert.equal(mod.normalizeWhitespace("a\\t\\t b\\n\\nc"), "a b c");',
  '    },',
  '  ],',
  '  [',
  '    "test_handles_empty_string",',
  '    () => {',
  '      const mod = loadCandidate();',
  '      assert.equal(mod.normalizeWhitespace(""), "");',
  '      assert.equal(mod.normalizeWhitespace("   \\t\\n  "), "");',
  '    },',
  '  ],',
  '  [',
  '    "test_preserves_single_token",',
  '    () => {',
  '      const mod = loadCandidate();',
  '      assert.equal(mod.normalizeWhitespace("opc-os"), "opc-os");',
  '      assert.equal(mod.normalizeWhitespace("foo    bar    baz"), "foo bar baz");',
  '    },',
  '  ],',
  '];',
  '',
].join('\n');

export const DEFAULT_STAGING_PATCH_SCRIPT = [
  'import difflib',
  'import hashlib',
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
  '    fallback = "packages/runtime/src/context/candidate-patch.py" if cleaned.lower().endswith(".py") else "packages/runtime/src/context/candidate-patch.ts"',
  '    if ":" in cleaned or cleaned.startswith("/") or ".." in cleaned or not cleaned:',
  '        return fallback',
  '    return cleaned.lstrip("./") or fallback',
  '',
  'def to_positive_int(val, fallback: int) -> int:',
  '    try:',
  '        n = int(val)',
  '        return n if n > 0 else fallback',
  '    except (TypeError, ValueError):',
  '        return fallback',
  '',
  'def sanitize_comment(text: str) -> str:',
  '    return re.sub(r"\\s+", " ", text).replace("*/", "* /").strip()[:160]',
  '',
  'def build_ts_normalize_candidate(finding: dict, target_metrics: dict) -> str:',
  '    signal_key = sanitize_comment(str(finding.get("signalKey") or "default"))',
  '    signal_source = str(finding.get("signalSource") or "TECH_DEBT")',
  '    latency_p95 = to_positive_int(target_metrics.get("targetP95Ms") or target_metrics.get("p95TargetMs") or finding.get("latencyP95Ms"), 200)',
  '    header = f"/** Self-R&D fix for {signal_source} ({signal_key}), targetP95Ms={latency_p95} */\\n"',
  '    if signal_source == "COMPLEXITY_COST":',
  '        max_entries = min(1024, max(32, to_positive_int(target_metrics.get("cacheSize"), 256)))',
  '        return (',
  '            header',
  '            + f"const __opcNormCache = new Map<string, string>();\\n"',
  '            + f"const __opcNormCacheLimit = {max_entries};\\n"',
  '            + "export function normalizeWhitespace(text: string): string {\\n"',
  '            + "  const cached = __opcNormCache.get(text);\\n"',
  '            + "  if (cached !== undefined) { return cached; }\\n"',
  '            + "  const normalized = text.trim().replace(/\\\\s+/g, \\" \\");\\n"',
  '            + "  if (__opcNormCache.size >= __opcNormCacheLimit) { __opcNormCache.clear(); }\\n"',
  '            + "  __opcNormCache.set(text, normalized);\\n"',
  '            + "  return normalized;\\n"',
  '            + "}\\n"',
  '        )',
  '    if signal_source == "SLO_BURN":',
  '        return (',
  '            header',
  '            + "export function normalizeWhitespace(text: string): string {\\n"',
  '            + "  if (text.length === 0) { return \\"\\"; }\\n"',
  '            + "  return text.trim().replace(/\\\\s+/g, \\" \\");\\n"',
  '            + "}\\n"',
  '        )',
  '    return (',
  '        header',
  '        + "export function normalizeWhitespace(text: string): string {\\n"',
  '        + "  return text.trim().replace(/\\\\s+/g, \\" \\");\\n"',
  '        + "}\\n"',
  '    )',
  '',
  'def build_py_normalize_candidate(finding: dict, target_metrics: dict) -> str:',
  '    signal_key = sanitize_comment(str(finding.get("signalKey") or "default"))',
  '    signal_source = str(finding.get("signalSource") or "TECH_DEBT")',
  '    latency_p95 = to_positive_int(target_metrics.get("targetP95Ms") or target_metrics.get("p95TargetMs") or finding.get("latencyP95Ms"), 200)',
  '    if signal_source == "COMPLEXITY_COST":',
  '        max_entries = min(1024, max(32, to_positive_int(target_metrics.get("cacheSize"), 256)))',
  '        return (',
  '            f"# Self-R&D fix for {signal_source} ({signal_key}), targetP95Ms={latency_p95}\\n"',
  '            + "_OPC_NORM_CACHE: dict[str, str] = {}\\n"',
  '            + "def normalize_whitespace(text: str) -> str:\\n"',
  '            + "    key = str(text or \\"\\")\\n"',
  '            + "    if key in _OPC_NORM_CACHE:\\n"',
  '            + "        return _OPC_NORM_CACHE[key]\\n"',
  '            + "    normalized = \\" \\".join(key.split())\\n"',
  '            + f"    if len(_OPC_NORM_CACHE) >= {max_entries}:\\n"',
  '            + "        _OPC_NORM_CACHE.clear()\\n"',
  '            + "    _OPC_NORM_CACHE[key] = normalized\\n"',
  '            + "    return normalized\\n"',
  '        )',
  '    return (',
  '        f"# Self-R&D fix for {signal_source} ({signal_key}), targetP95Ms={latency_p95}\\n"',
  '        + "def normalize_whitespace(text: str) -> str:\\n"',
  '        + "    return \\" \\".join(str(text or \\"\\").split())\\n"',
  '    )',
  '',
  'def build_finding_informed_source(baseline_content: str, has_baseline: bool, is_python: bool, task: dict) -> str:',
  '    finding = task.get("finding") if isinstance(task.get("finding"), dict) else {}',
  '    target_metrics = task.get("targetMetrics") if isinstance(task.get("targetMetrics"), dict) else {}',
  '    signal_key = str(finding.get("signalKey") or "tech_debt:default")',
  '    signal_source = str(finding.get("signalSource") or "TECH_DEBT")',
  '    finding_summary = str(finding.get("summary") or "Scoped optimization")',
  '    latency_p95 = to_positive_int(target_metrics.get("targetP95Ms") or target_metrics.get("p95TargetMs") or finding.get("latencyP95Ms"), 200)',
  '    cost_target = str(target_metrics.get("targetCostMicroUsd") or target_metrics.get("maxCostMicroUsd") or finding.get("measuredCostMicroUsd") or "0")',
  '    occurrences = to_positive_int(finding.get("occurrenceCount"), 1)',
  '    fingerprint = hashlib.sha256(json.dumps({"signalKey": signal_key, "signalSource": signal_source, "targetMetrics": target_metrics}, sort_keys=True).encode("utf-8")).hexdigest()[:8]',
  '',
  '    if is_python:',
  '        if not has_baseline or "def normalize_whitespace" in baseline_content or not baseline_content.strip():',
  '            return build_py_normalize_candidate(finding, target_metrics)',
  '        base = baseline_content.rstrip("\\n")',
  '        strategy = "cost_bounded_cache" if signal_source == "COMPLEXITY_COST" else ("slo_fast_path" if signal_source == "SLO_BURN" else "execution_guard")',
  '        sym_profile = f"_OPC_REMEDIATION_{fingerprint}"',
  '        sym_fn = f"_opc_apply_remediation_{fingerprint}"',
  '        addon = [',
  '            f"# Self-R&D finding remediation ({signal_source}: {sanitize_comment(signal_key)})",',
  '            f"{sym_profile} = {{",',
  '            f"    \\"signalKey\\": {json.dumps(signal_key)},",',
  '            f"    \\"signalSource\\": {json.dumps(signal_source)},",',
  '            f"    \\"strategy\\": {json.dumps(strategy)},",',
  '            f"    \\"targetLatencyP95Ms\\": {latency_p95},",',
  '            f"    \\"targetCostMicroUsd\\": {json.dumps(cost_target)},",',
  '            f"    \\"occurrenceCount\\": {occurrences},",',
  '            "}",',
  '            f"def {sym_fn}(value: str) -> str:",',
  '            f"    \\"\\"\\"Applied {strategy}: {sanitize_comment(finding_summary)}\\"\\"\\"",',
  '            "    return \\" \\".join(str(value or \\"\\").split())",',
  '            "",',
  '        ]',
  '        return base + "\\n\\n" + "\\n".join(addon)',
  '',
  '    if not has_baseline or "export function normalizeWhitespace" in baseline_content or not baseline_content.strip():',
  '        return build_ts_normalize_candidate(finding, target_metrics)',
  '',
  '    base = baseline_content.rstrip("\\n")',
  '    strategy = "cost_bounded_memoization" if signal_source == "COMPLEXITY_COST" else ("slo_latency_fast_path" if signal_source == "SLO_BURN" else "reliability_idempotency_guard")',
  '    sym_profile = f"OPC_SELF_RD_PROFILE_{fingerprint}"',
  '    sym_fn = f"applySelfRdRemediation_{fingerprint}"',
  '    if signal_source == "COMPLEXITY_COST":',
  '        body_lines = [',
  '            f"const __opcCache_{fingerprint} = new Map<string, string>();",',
  '            f"export function {sym_fn}(input: string): string {{",',
  '            f"  const hit = __opcCache_{fingerprint}.get(input);",',
  '            "  if (hit !== undefined) { return hit; }",',
  '            "  const out = input.trim().replace(/\\\\s+/g, \\" \\");",',
  '            f"  if (__opcCache_{fingerprint}.size >= 256) {{ __opcCache_{fingerprint}.clear(); }}",',
  '            f"  __opcCache_{fingerprint}.set(input, out);",',
  '            "  return out;",',
  '            "}",',
  '        ]',
  '    elif signal_source == "SLO_BURN":',
  '        body_lines = [',
  '            f"export function {sym_fn}(input: string, observedMs = 0): {{ readonly value: string; readonly withinSloBudget: boolean }} {{",',
  '            f"  const value = input.length === 0 ? \\"\\" : input.trim().replace(/\\\\s+/g, \\" \\");",',
  '            f"  return {{ value, withinSloBudget: observedMs <= {latency_p95} }};",',
  '            "}",',
  '        ]',
  '    else:',
  '        body_lines = [',
  '            f"export function {sym_fn}(input: string, attempt = 1): {{ readonly value: string; readonly bounded: boolean }} {{",',
  '            f"  const maxAttempts = {min(10, max(1, occurrences))};",',
  '            "  const value = input.trim().replace(/\\\\s+/g, \\" \\");",',
  '            "  return { value, bounded: attempt >= 1 && attempt <= maxAttempts };",',
  '            "}",',
  '        ]',
  '',
  '    addon_ts = [',
  '        f"/** Self-R&D finding remediation ({signal_source}: {sanitize_comment(signal_key)}) */",',
  '        f"export const {sym_profile} = {{",',
  '        f"  signalKey: {json.dumps(signal_key)},",',
  '        f"  signalSource: {json.dumps(signal_source)},",',
  '        f"  strategy: {json.dumps(strategy)},",',
  '        f"  summary: {json.dumps(sanitize_comment(finding_summary))},",',
  '        f"  targetLatencyP95Ms: {latency_p95},",',
  '        f"  targetCostMicroUsd: {json.dumps(cost_target)},",',
  '        f"  occurrenceCount: {occurrences},",',
  '        f"  targetMetrics: {json.dumps(target_metrics, sort_keys=True)},",',
  '        "} as const;",',
  '        *body_lines,',
  '        "",',
  '    ]',
  '    return base + "\\n\\n" + "\\n".join(addon_ts)',
  '',
  'def main() -> int:',
  '    with open("/input/task.json", "r", encoding="utf-8") as f:',
  '        task = json.load(f)',
  '    client_request_key = str(task["clientRequestKey"])',
  '    target_rel_path = safe_target_rel_path(str(task.get("scopeRef") or ""))',
  '    is_python = target_rel_path.endswith(".py")',
  '',
  '    baseline_path = "/input/baseline_source.txt"',
  '    baseline_content = ""',
  '    has_baseline = os.path.exists(baseline_path)',
  '    if has_baseline:',
  '        with open(baseline_path, "r", encoding="utf-8", newline="") as f:',
  '            baseline_content = f.read()',
  '',
  '    source_content = build_finding_informed_source(baseline_content, has_baseline, is_python, task)',
  '',
  '    # Self-test inside isolated staging container',
  '    assert len(source_content.strip()) > 0',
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
  '    base_lines = baseline_content.splitlines(keepends=True) if has_baseline and baseline_content != "" else []',
  '    cand_lines = source_content.splitlines(keepends=True)',
  '    if not has_baseline or baseline_content == "":',
  '        diff_body = list(difflib.unified_diff([], cand_lines, fromfile="/dev/null", tofile=f"b/{target_rel_path}"))',
  '        diff_text = f"diff --git a/{target_rel_path} b/{target_rel_path}\\nnew file mode 100644\\n" + "".join(diff_body)',
  '    else:',
  '        diff_body = list(difflib.unified_diff(base_lines, cand_lines, fromfile=f"a/{target_rel_path}", tofile=f"b/{target_rel_path}"))',
  '        diff_text = f"diff --git a/{target_rel_path} b/{target_rel_path}\\n" + "".join(diff_body)',
  '',
  '    with open("/output/candidate_source.txt", "w", encoding="utf-8", newline="") as f:',
  '        f.write(source_content)',
  '    with open("/output/source.txt", "w", encoding="utf-8", newline="") as f:',
  '        f.write(source_content)',
  '    with open("/output/patch.diff", "w", encoding="utf-8", newline="") as f:',
  '        f.write(diff_text)',
  '',
  '    passed = egress_blocked and ro_input and (not prod_creds_present) and ("@@" in diff_text)',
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
  '        "summary": "Generated verified finding-informed candidate patch in isolated networkMode=none container.",',
  '        "touchedPaths": [target_rel_path],',
  '    }',
  '    with open("/output/receipt.json", "w", encoding="utf-8") as f:',
  '        json.dump(receipt, f)',
  '    return 0 if passed else 1',
  '',
  'if __name__ == "__main__":',
  '    raise SystemExit(main())',
].join('\n');

const DEFAULT_STAGING_PATCH_BUILDER_SCRIPT = DEFAULT_STAGING_PATCH_SCRIPT;

const DEFAULT_CI_VERIFIER_SCRIPT = [
  'import hashlib',
  'import json',
  'import os',
  'import re',
  'import shutil',
  'import socket',
  'import subprocess',
  'import sys',
  'import tempfile',
  '',
  'SECRET_PATTERNS = (',
  '    "DATABASE_URL", "DIRECT_URL", "POSTGRES_", "PGPASSWORD", "OPC_API_TOKEN",',
  '    "OPENAI_", "ANTHROPIC_", "GEMINI_", "AWS_", "SECRET", "TOKEN",',
  '    "PASSWORD", "API_KEY", "PRIVATE_KEY", "CREDENTIAL", "CANARY",',
  ')',
  'HUNK_RE = re.compile(r"^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@")',
  '',
  'def has_secret_env() -> bool:',
  '    return any(any(p in k.upper() for p in SECRET_PATTERNS) for k in os.environ.keys())',
  '',
  'def norm_rel(p: str) -> str:',
  '    cleaned = p.strip().strip("\\"").replace("\\\\", "/")',
  '    for pref in ("a/", "b/", "i/", "w/", "o/", "c/"):',
  '        if cleaned.startswith(pref):',
  '            cleaned = cleaned[len(pref):]',
  '            break',
  '    while cleaned.startswith("./"):',
  '        cleaned = cleaned[2:]',
  '    return cleaned',
  '',
  'def strip_header_path(raw_rest: str):',
  '    t = raw_rest.lstrip()',
  '    if "\\t" in t:',
  '        t = t.split("\\t", 1)[0]',
  '    t = t.rstrip()',
  '    if t == "/dev/null":',
  '        return None',
  '    return norm_rel(t)',
  '',
  'def parse_diff_sections(diff_text: str):',
  '    norm_text = diff_text.replace("\\r\\n", "\\n").replace("\\r", "\\n")',
  '    lines = norm_text.split("\\n")',
  '    if norm_text.endswith("\\n") and lines and lines[-1] == "":',
  '        lines.pop()',
  '    sections = []',
  '    cur = None',
  '    cur_ops = None',
  '    cur_hdr = None',
  '    old_rem = 0',
  '    new_rem = 0',
  '',
  '    def finish_hunk():',
  '        nonlocal cur_ops, cur_hdr',
  '        if cur_hdr is None or cur_ops is None:',
  '            return True',
  '        if old_rem != 0 or new_rem != 0 or cur is None:',
  '            return False',
  '        cur["hunks"].append((cur_hdr[0], cur_hdr[1], cur_hdr[2], cur_hdr[3], cur_ops))',
  '        cur_hdr = None',
  '        cur_ops = None',
  '        return True',
  '',
  '    for line in lines:',
  '        if cur_hdr is not None:',
  '            if line == "\\\\ No newline at end of file":',
  '                if not cur_ops:',
  '                    return None',
  '                cur_ops[-1][2] = True',
  '                continue',
  '            if old_rem > 0 or new_rem > 0:',
  '                if line.startswith("-"):',
  '                    if old_rem <= 0:',
  '                        return None',
  '                    cur_ops.append(["-", line[1:], False])',
  '                    old_rem -= 1',
  '                    continue',
  '                if line.startswith("+"):',
  '                    if new_rem <= 0:',
  '                        return None',
  '                    cur_ops.append(["+", line[1:], False])',
  '                    new_rem -= 1',
  '                    continue',
  '                if line.startswith(" "):',
  '                    if old_rem <= 0 or new_rem <= 0:',
  '                        return None',
  '                    cur_ops.append([" ", line[1:], False])',
  '                    old_rem -= 1',
  '                    new_rem -= 1',
  '                    continue',
  '                if line == "" and old_rem > 0 and new_rem > 0:',
  '                    cur_ops.append([" ", "", False])',
  '                    old_rem -= 1',
  '                    new_rem -= 1',
  '                    continue',
  '                return None',
  '            if not finish_hunk():',
  '                return None',
  '',
  '        if line.startswith("diff --git "):',
  '            parts = line[len("diff --git "):].strip().split()',
  '            gp_old = norm_rel(parts[0]) if len(parts) >= 1 else None',
  '            gp_new = norm_rel(parts[-1]) if len(parts) >= 2 else gp_old',
  '            cur = {"old_path": gp_old, "new_path": gp_new, "hunks": []}',
  '            sections.append(cur)',
  '            continue',
  '        if line.startswith("--- "):',
  '            p = strip_header_path(line[4:])',
  '            if cur is None or cur["hunks"]:',
  '                cur = {"old_path": p, "new_path": None, "hunks": []}',
  '                sections.append(cur)',
  '            else:',
  '                cur["old_path"] = p',
  '            continue',
  '        if line.startswith("+++ "):',
  '            p = strip_header_path(line[4:])',
  '            if cur is None:',
  '                cur = {"old_path": None, "new_path": p, "hunks": []}',
  '                sections.append(cur)',
  '            else:',
  '                cur["new_path"] = p',
  '            continue',
  '        if line.startswith("@@"):',
  '            m = HUNK_RE.match(line)',
  '            if not m or cur is None:',
  '                return None',
  '            old_s = int(m.group(1))',
  '            old_c = int(m.group(2)) if m.group(2) is not None else 1',
  '            new_s = int(m.group(3))',
  '            new_c = int(m.group(4)) if m.group(4) is not None else 1',
  '            cur_hdr = (old_s, old_c, new_s, new_c)',
  '            cur_ops = []',
  '            old_rem = old_c',
  '            new_rem = new_c',
  '            continue',
  '    if not finish_hunk():',
  '        return None',
  '    return sections',
  '',
  'def apply_unified_diff(baseline_text: str, diff_text: str, scope_ref: str):',
  '    sections = parse_diff_sections(diff_text)',
  '    if not sections:',
  '        return None',
  '    norm_scope = norm_rel(scope_ref)',
  '    target_sec = None',
  '    for sec in sections:',
  '        np = sec.get("new_path")',
  '        op = sec.get("old_path")',
  '        if np == norm_scope or op == norm_scope:',
  '            target_sec = sec',
  '            break',
  '    if target_sec is None and len(sections) == 1 and ":" in scope_ref:',
  '        target_sec = sections[0]',
  '    if target_sec is None or not target_sec["hunks"]:',
  '        return None',
  '    if target_sec.get("old_path") is None and baseline_text != "":',
  '        return None',
  '',
  '    norm_base = baseline_text.replace("\\r\\n", "\\n").replace("\\r", "\\n")',
  '    had_trailing_nl = norm_base.endswith("\\n") if norm_base else False',
  '    base_lines = norm_base.split("\\n") if norm_base else []',
  '    if had_trailing_nl and base_lines:',
  '        base_lines.pop()',
  '',
  '    out_lines = []',
  '    cursor = 0',
  '    last_touched_eof = False',
  '    last_no_nl = False',
  '',
  '    for old_s, old_c, _new_s, _new_c, ops in target_sec["hunks"]:',
  '        if old_c == 0:',
  '            start_idx = 0 if (len(base_lines) == 0 and old_s == 1) else old_s',
  '        else:',
  '            start_idx = old_s - 1',
  '        if start_idx < cursor or start_idx > len(base_lines):',
  '            return None',
  '        while cursor < start_idx:',
  '            out_lines.append(base_lines[cursor])',
  '            cursor += 1',
  '        for kind, text, no_nl in ops:',
  '            if kind == " ":',
  '                if cursor >= len(base_lines) or base_lines[cursor] != text:',
  '                    return None',
  '                out_lines.append(text)',
  '                cursor += 1',
  '                last_no_nl = no_nl',
  '            elif kind == "-":',
  '                if cursor >= len(base_lines) or base_lines[cursor] != text:',
  '                    return None',
  '                cursor += 1',
  '            else:',
  '                out_lines.append(text)',
  '                last_no_nl = no_nl',
  '        last_touched_eof = cursor == len(base_lines)',
  '',
  '    copied_tail = False',
  '    while cursor < len(base_lines):',
  '        out_lines.append(base_lines[cursor])',
  '        cursor += 1',
  '        copied_tail = True',
  '',
  '    if not out_lines:',
  '        return ""',
  '    trailing_nl = had_trailing_nl if copied_tail else ((not last_no_nl) if last_touched_eof else True)',
  '    return "\\n".join(out_lines) + ("\\n" if trailing_nl else "")',
  '',
  'DISCOVERY_CODE = """',
  'import importlib.util, json, sys',
  'suite_path = sys.argv[1]',
  'spec = importlib.util.spec_from_file_location("opc_reg_suite", suite_path)',
  'mod = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(mod)',
  'cases = []',
  'if hasattr(mod, "REGRESSION_TESTS") and isinstance(getattr(mod, "REGRESSION_TESTS"), (list, tuple)):',
  '    for idx, entry in enumerate(mod.REGRESSION_TESTS):',
  '        name = entry[0] if (isinstance(entry, tuple) and len(entry) == 2) else getattr(entry, "__name__", f"case_{idx}")',
  '        cases.append({"kind": "list", "idx": idx, "name": str(name)})',
  'else:',
  '    for attr_name, obj in vars(mod).items():',
  '        if attr_name.startswith("test_") and callable(obj):',
  '            cases.append({"kind": "func", "name": attr_name})',
  'print(json.dumps(cases))',
  '"""',
  '',
  'CASE_RUNNER_CODE = """',
  'import importlib.util, inspect, os, sys',
  'suite_path, work_dir, cand_path, kind, selector = sys.argv[1:6]',
  'sys.path.insert(0, os.path.dirname(cand_path))',
  'sys.path.insert(0, work_dir)',
  'spec = importlib.util.spec_from_file_location("opc_reg_suite", suite_path)',
  'suite = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(suite)',
  'if kind == "list":',
  '    entry = suite.REGRESSION_TESTS[int(selector)]',
  '    fn = entry[1] if (isinstance(entry, tuple) and len(entry) == 2) else entry',
  'else:',
  '    fn = getattr(suite, selector)',
  'sig = inspect.signature(fn)',
  'if len(sig.parameters) == 0:',
  '    fn()',
  'else:',
  '    if cand_path.endswith(".py"):',
  '        cspec = importlib.util.spec_from_file_location("opc_candidate", cand_path)',
  '        cmod = importlib.util.module_from_spec(cspec)',
  '        cspec.loader.exec_module(cmod)',
  '        fn(cmod)',
  '    else:',
  '        fn(cand_path)',
  '"""',
  '',
  'def safe_entry_name(raw_name: str, scope_ref: str) -> str:',
  '    cand = os.path.basename((raw_name or "").strip().replace("\\\\", "/"))',
  '    if not cand or cand in (".", "..") or "/" in cand or "\\\\" in cand:',
  '        cand = os.path.basename(scope_ref.strip().replace("\\\\", "/"))',
  '    if not cand or cand in (".", "..") or ":" in cand:',
  '        cand = "candidate.py" if scope_ref.endswith(".py") else "candidate.txt"',
  '    return cand',
  '',
  'def main() -> int:',
  '    with open("/input/ci_spec.json", "r", encoding="utf-8") as f:',
  '        spec = json.load(f)',
  '',
  '    egress_blocked = False',
  '    try:',
  '        socket.create_connection(("1.1.1.1", 53), timeout=1)',
  '    except OSError:',
  '        egress_blocked = True',
  '    prod_creds_present = has_secret_env()',
  '    is_combined = spec.get("mode") == "combined"',
  '',
  '    baseline_ok = True',
  '    diff_ok = True',
  '    patch_applied = True',
  '    digest_ok = True',
  '    patched_source = None',
  '',
  '    if is_combined:',
  '        tree_ok = os.path.isdir("/input/candidate_tree") and bool(spec.get("mergedTreeSha256"))',
  '        for rel_p, exp_sha in (spec.get("expectedTreeFiles") or []):',
  '            full_p = os.path.join("/input/candidate_tree", rel_p)',
  '            if not os.path.isfile(full_p):',
  '                tree_ok = False',
  '                break',
  '            with open(full_p, "rb") as tf:',
  '                if hashlib.sha256(tf.read()).hexdigest() != exp_sha:',
  '                    tree_ok = False',
  '                    break',
  '        baseline_ok = tree_ok',
  '        diff_ok = tree_ok',
  '        patch_applied = tree_ok',
  '        digest_ok = tree_ok',
  '    else:',
  '        with open("/input/patch.diff", "r", encoding="utf-8", newline="") as f:',
  '            diff_text = f.read()',
  '        with open("/input/baseline_source.txt", "r", encoding="utf-8", newline="") as f:',
  '            baseline_text = f.read()',
  '        baseline_sha = hashlib.sha256(baseline_text.encode("utf-8")).hexdigest()',
  '        baseline_ok = (baseline_sha == spec["baselineHash"])',
  '        diff_sha = hashlib.sha256(diff_text.encode("utf-8")).hexdigest()',
  '        diff_ok = (',
  '            diff_sha == spec["diffDigest"]',
  '            and "@@" in diff_text',
  '            and any((ln.startswith("+") and not ln.startswith("+++")) or (ln.startswith("-") and not ln.startswith("---")) for ln in diff_text.splitlines())',
  '        )',
  '        patched_source = apply_unified_diff(baseline_text, diff_text, str(spec["scopeRef"])) if (baseline_ok and diff_ok) else None',
  '        patch_applied = patched_source is not None',
  '        digest_ok = False',
  '        if patch_applied:',
  '            patched_sha = hashlib.sha256(patched_source.encode("utf-8")).hexdigest()',
  '            digest_ok = (patched_sha == spec["sourceDigest"])',
  '',
  '    min_required = max(1, int(spec.get("minRequiredSamples", 1)))',
  '    case_timeout_sec = max(0.25, float(spec.get("caseTimeoutMs", 3000)) / 1000.0)',
  '    sample_size = 0',
  '    observed_passes = 0',
  '    unknown_count = 0',
  '    case_logs = []',
  '',
  '    if egress_blocked and (not prod_creds_present) and baseline_ok and diff_ok and patch_applied and digest_ok:',
  '        with tempfile.TemporaryDirectory() as work_dir:',
  '            if os.path.isdir("/input/candidate_tree"):',
  '                shutil.copytree("/input/candidate_tree", work_dir, dirs_exist_ok=True)',
  '            suites = spec.get("suites")',
  '            if not isinstance(suites, list) or len(suites) == 0:',
  '                suites = [{',
  '                    "scopeRef": str(spec.get("scopeRef") or ""),',
  '                    "suitePath": "/input/regression_tests.py",',
  '                    "candidateRelPath": str(spec.get("entryRelPath") or ""),',
  '                }]',
  '            path_map = {}',
  '            for s_item in suites:',
  '                sr = str(s_item.get("scopeRef") or "")',
  '                cr = str(s_item.get("candidateRelPath") or "")',
  '                if sr and cr:',
  '                    path_map[sr] = os.path.join(work_dir, cr)',
  '            path_map_json = json.dumps(path_map)',
  '            for suite_item in suites:',
  '                suite_path = str(suite_item.get("suitePath") or "/input/regression_tests.py")',
  '                scope_ref = str(suite_item.get("scopeRef") or spec.get("scopeRef") or "")',
  '                cand_rel = str(suite_item.get("candidateRelPath") or "")',
  '                if cand_rel and os.path.isfile(os.path.join(work_dir, cand_rel)):',
  '                    cand_path = os.path.join(work_dir, cand_rel)',
  '                elif not is_combined:',
  '                    entry_name = safe_entry_name(str(spec.get("entryModuleName") or ""), scope_ref)',
  '                    cand_path = os.path.join(work_dir, entry_name)',
  '                    if not os.path.exists(cand_path):',
  '                        with open(cand_path, "w", encoding="utf-8", newline="") as cf:',
  '                            cf.write(patched_source or "")',
  '                else:',
  '                    case_logs.append(f"missing_candidate_file:{cand_rel}")',
  '                    sample_size += 1',
  '                    continue',
  '                child_env = dict(os.environ)',
  '                child_env["OPC_CANDIDATE_PATH"] = cand_path',
  '                child_env["OPC_CANDIDATE_TREE_DIR"] = work_dir',
  '                child_env["OPC_CANDIDATE_PATHS_JSON"] = path_map_json',
  '                child_env["OPC_CANDIDATE_MODULE"] = os.path.splitext(os.path.basename(cand_path))[0]',
  '                child_env["OPC_SCOPE_REF"] = scope_ref',
  '                if os.path.isfile("/input/baseline_source.txt"):',
  '                    child_env["OPC_BASELINE_PATH"] = "/input/baseline_source.txt"',
  '                child_env["PYTHONDONTWRITEBYTECODE"] = "1"',
  '                disc = subprocess.run([sys.executable, "-c", DISCOVERY_CODE, suite_path], env=child_env, capture_output=True, text=True, timeout=5.0)',
  '                if disc.returncode != 0:',
  '                    case_logs.append(f"suite_discovery_failed:{disc.stderr.strip()}")',
  '                else:',
  '                    cases = json.loads(disc.stdout)',
  '                    for case in cases:',
  '                        sample_size += 1',
  '                        selector = str(case["idx"]) if case["kind"] == "list" else str(case["name"])',
  '                        try:',
  '                            res = subprocess.run([sys.executable, "-c", CASE_RUNNER_CODE, suite_path, work_dir, cand_path, case["kind"], selector], env=child_env, capture_output=True, text=True, timeout=case_timeout_sec)',
  '                            if res.returncode == 0:',
  '                                observed_passes += 1',
  '                            else:',
  '                                err_msg = (res.stderr or res.stdout or "").strip().splitlines()',
  '                                tail = err_msg[-1] if err_msg else f"rc={res.returncode}"',
  '                                case_logs.append(f"FAIL:{case[\'name\']}:{tail}")',
  '                        except subprocess.TimeoutExpired:',
  '                            unknown_count += 1',
  '                            case_logs.append(f"TIMEOUT:{case[\'name\']}")',
  '',
  '    passed = (',
  '        egress_blocked',
  '        and (not prod_creds_present)',
  '        and baseline_ok',
  '        and diff_ok',
  '        and patch_applied',
  '        and digest_ok',
  '        and sample_size >= min_required',
  '        and sample_size > 0',
  '        and observed_passes == sample_size',
  '        and unknown_count == 0',
  '    )',
  '    if passed:',
  '        verdict = "PASS"',
  '    elif unknown_count > 0:',
  '        verdict = "UNKNOWN"',
  '    else:',
  '        verdict = "FAIL"',
  '',
  '    result = {',
  '        "verdict": verdict,',
  '        "sampleSize": sample_size,',
  '        "observedPasses": observed_passes,',
  '        "unknownCount": unknown_count,',
  '        "networkMode": "none" if egress_blocked else "egress_unexpected",',
  '        "prodCredsPresent": prod_creds_present,',
  '        "logs": f"verdict={verdict}, egress_blocked={egress_blocked}, baseline_ok={baseline_ok}, diff_ok={diff_ok}, patch_applied={patch_applied}, digest_ok={digest_ok}, sampleSize={sample_size}, observedPasses={observed_passes}, unknownCount={unknown_count}; " + " | ".join(case_logs),',
  '    }',
  '    with open("/output/ci_result.json", "w", encoding="utf-8") as f:',
  '        json.dump(result, f)',
  '    return 0 if verdict == "PASS" else 1',
  '',
  'if __name__ == "__main__":',
  '    raise SystemExit(main())',
].join('\n');

const DEFAULT_TS_CI_VERIFIER_SCRIPT = [
  'import { spawnSync } from "node:child_process";',
  'import crypto from "node:crypto";',
  'import fs from "node:fs";',
  'import { createRequire } from "node:module";',
  'import net from "node:net";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  '',
  'const SECRET_PATTERNS = [',
  '  "DATABASE_URL", "DIRECT_URL", "POSTGRES_", "PGPASSWORD", "OPC_API_TOKEN",',
  '  "OPENAI_", "ANTHROPIC_", "GEMINI_", "AWS_", "SECRET", "TOKEN",',
  '  "PASSWORD", "API_KEY", "PRIVATE_KEY", "CREDENTIAL", "CANARY",',
  '];',
  '',
  'function hasSecretEnv() {',
  '  return Object.keys(process.env).some((k) => {',
  '    const up = k.toUpperCase();',
  '    return SECRET_PATTERNS.some((p) => up.includes(p));',
  '  });',
  '}',
  '',
  'function sha256File(filePath) {',
  '  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");',
  '}',
  '',
  'async function probeEgressBlocked() {',
  '  return await new Promise((resolve) => {',
  '    let settled = false;',
  '    const done = (blocked) => {',
  '      if (!settled) {',
  '        settled = true;',
  '        try { sock.destroy(); } catch {}',
  '        resolve(blocked);',
  '      }',
  '    };',
  '    const sock = net.createConnection({ host: "1.1.1.1", port: 53 });',
  '    sock.setTimeout(1000);',
  '    sock.once("connect", () => done(false));',
  '    sock.once("error", () => done(true));',
  '    sock.once("timeout", () => done(true));',
  '  });',
  '}',
  '',
  'function usesNodeTest(suiteText) {',
  '  return /\\bfrom\\s+["\']node:test["\']|require\\(["\']node:test["\']\\)/.test(suiteText);',
  '}',
  '',
  'async function runDiscoverMode(suitePath) {',
  '  const suiteText = fs.readFileSync(suitePath, "utf8");',
  '  if (usesNodeTest(suiteText)) {',
  '    process.stdout.write(JSON.stringify({ mode: "node_test", cases: [] }));',
  '    return;',
  '  }',
  '  const mod = await import(pathToFileURL(suitePath).href);',
  '  const cases = [];',
  '  if (Array.isArray(mod.REGRESSION_TESTS)) {',
  '    for (let idx = 0; idx < mod.REGRESSION_TESTS.length; idx += 1) {',
  '      const entry = mod.REGRESSION_TESTS[idx];',
  '      const name = Array.isArray(entry) && entry.length === 2',
  '        ? String(entry[0])',
  '        : (typeof entry === "function" && entry.name ? entry.name : `case_${idx}`);',
  '      cases.push({ kind: "list", selector: String(idx), name });',
  '    }',
  '  } else {',
  '    const fnNames = Object.keys(mod)',
  '      .filter((k) => k.startsWith("test") && typeof mod[k] === "function")',
  '      .sort();',
  '    for (const name of fnNames) {',
  '      cases.push({ kind: "func", selector: name, name });',
  '    }',
  '    if (cases.length === 0 && typeof mod.default === "function") {',
  '      cases.push({ kind: "default", selector: "default", name: "default" });',
  '    }',
  '  }',
  '  process.stdout.write(JSON.stringify({ mode: "cases", cases }));',
  '}',
  '',
  'async function runCaseMode(args) {',
  '  const [suitePath, candPath, workDir, scopeRef, kind, selector] = args;',
  '  process.env.OPC_CANDIDATE_PATH = candPath;',
  '  process.env.OPC_CANDIDATE_TREE_DIR = workDir;',
  '  process.env.OPC_CANDIDATE_DIST_DIR = workDir;',
  '  process.env.OPC_SCOPE_REF = scopeRef;',
  '  if (fs.existsSync("/input/baseline_source.txt")) {',
  '    process.env.OPC_BASELINE_PATH = "/input/baseline_source.txt";',
  '  }',
  '  const mod = await import(pathToFileURL(suitePath).href);',
  '  let fn;',
  '  if (kind === "list") {',
  '    const entry = mod.REGRESSION_TESTS[Number(selector)];',
  '    fn = Array.isArray(entry) ? entry[1] : entry;',
  '  } else if (kind === "func") {',
  '    fn = mod[selector];',
  '  } else if (kind === "default") {',
  '    fn = mod.default;',
  '  }',
  '  if (typeof fn !== "function") {',
  '    throw new Error(`Missing test function for ${kind}:${selector}`);',
  '  }',
  '  if (fn.length === 0) {',
  '    await fn();',
  '  } else {',
  '    const req = createRequire(import.meta.url);',
  '    const candMod = req(candPath);',
  '    await fn(candMod, candPath);',
  '  }',
  '}',
  '',
  'function parseTapReport(stdout) {',
  '  let sampleSize = 0;',
  '  let observedPasses = 0;',
  '  let summaryTests = null;',
  '  let summaryPass = null;',
  '  let summaryFail = 0;',
  '  const logs = [];',
  '  for (const rawLine of String(stdout || "").split(/\\r?\\n/)) {',
  '    const sTests = /^#\\s*tests\\s+(\\d+)$/.exec(rawLine.trim());',
  '    if (sTests) { summaryTests = Number(sTests[1]); continue; }',
  '    const sPass = /^#\\s*pass\\s+(\\d+)$/.exec(rawLine.trim());',
  '    if (sPass) { summaryPass = Number(sPass[1]); continue; }',
  '    const sFail = /^#\\s*(?:fail|cancelled)\\s+(\\d+)$/.exec(rawLine.trim());',
  '    if (sFail) { summaryFail += Number(sFail[1]); continue; }',
  '    const okMatch = /^ok\\s+\\d+(?:\\s+-\\s+(.*))?$/.exec(rawLine);',
  '    if (okMatch) {',
  '      sampleSize += 1;',
  '      const desc = okMatch[1] || "";',
  '      if (!/#\\s*(SKIP|TODO)\\b/i.test(desc)) {',
  '        observedPasses += 1;',
  '      } else {',
  '        logs.push(`SKIP:${desc}`);',
  '      }',
  '      continue;',
  '    }',
  '    const failMatch = /^not ok\\s+\\d+(?:\\s+-\\s+(.*))?$/.exec(rawLine);',
  '    if (failMatch) {',
  '      sampleSize += 1;',
  '      logs.push(`FAIL:${failMatch[1] || "tap_case"}`);',
  '    }',
  '  }',
  '  if (summaryTests !== null && summaryTests > sampleSize) { sampleSize = summaryTests; }',
  '  if (summaryPass !== null) { observedPasses = Math.min(observedPasses, summaryPass); }',
  '  if (summaryFail > 0 && observedPasses >= sampleSize && sampleSize > 0) { observedPasses = Math.max(0, sampleSize - summaryFail); }',
  '  return { sampleSize, observedPasses, logs };',
  '}',
  '',
  'async function runMain() {',
  '  const spec = JSON.parse(fs.readFileSync("/input/ci_spec.json", "utf8"));',
  '  const egressBlocked = await probeEgressBlocked();',
  '  const prodCredsPresent = hasSecretEnv();',
  '  const isCombined = spec.mode === "combined";',
  '',
  '  let integrityOk = fs.existsSync("/input/candidate_dist") && fs.statSync("/input/candidate_dist").isDirectory();',
  '  if (integrityOk && isCombined) {',
  '    integrityOk = typeof spec.mergedTreeSha256 === "string" && spec.mergedTreeSha256.length === 64;',
  '  } else if (integrityOk) {',
  '    try {',
  '      const baseSha = sha256File("/input/baseline_source.txt");',
  '      const diffText = fs.readFileSync("/input/patch.diff", "utf8");',
  '      const diffSha = crypto.createHash("sha256").update(diffText, "utf8").digest("hex");',
  '      const hasHunkLines = diffText.split(/\\r?\\n/).some((ln) => (ln.startsWith("+") && !ln.startsWith("+++")) || (ln.startsWith("-") && !ln.startsWith("---")));',
  '      if (baseSha !== spec.baselineHash || diffSha !== spec.diffDigest || !diffText.includes("@@") || !hasHunkLines) {',
  '        integrityOk = false;',
  '      }',
  '    } catch {',
  '      integrityOk = false;',
  '    }',
  '  }',
  '',
  '  if (integrityOk && Array.isArray(spec.expectedDistFiles)) {',
  '    for (const [relDist, expectedSha] of spec.expectedDistFiles) {',
  '      const full = path.join("/input/candidate_dist", relDist);',
  '      if (!fs.existsSync(full) || !fs.statSync(full).isFile() || sha256File(full) !== expectedSha) {',
  '        integrityOk = false;',
  '        break;',
  '      }',
  '    }',
  '  }',
  '',
  '  const minRequired = Math.max(1, Number(spec.minRequiredSamples || 1));',
  '  const caseTimeoutMs = Math.max(250, Number(spec.caseTimeoutMs || 3000));',
  '  let sampleSize = 0;',
  '  let observedPasses = 0;',
  '  let unknownCount = 0;',
  '  const caseLogs = [];',
  '',
  '  if (egressBlocked && !prodCredsPresent && integrityOk) {',
  '    const workDir = fs.mkdtempSync("/tmp/opc_ts_");',
  '    try {',
  '      fs.cpSync("/input/candidate_dist", workDir, { recursive: true });',
  '      const suites = Array.isArray(spec.suites) && spec.suites.length > 0',
  '        ? spec.suites',
  '        : [{',
  '            scopeRef: String(spec.scopeRef || ""),',
  '            suitePath: "/input/regression_tests.mjs",',
  '            candidateDistRel: String(spec.entryDistRel || ""),',
  '          }];',
  '      const pathMap = {};',
  '      for (const s of suites) {',
  '        if (s.scopeRef && s.candidateDistRel) {',
  '          pathMap[s.scopeRef] = path.join(workDir, s.candidateDistRel);',
  '        }',
  '      }',
  '      const pathMapJson = JSON.stringify(pathMap);',
  '',
  '      for (const s of suites) {',
  '        const suitePath = String(s.suitePath || "/input/regression_tests.mjs");',
  '        const scopeRef = String(s.scopeRef || spec.scopeRef || "");',
  '        const candPath = path.join(workDir, String(s.candidateDistRel || ""));',
  '        if (!s.candidateDistRel || !fs.existsSync(candPath)) {',
  '          sampleSize += 1;',
  '          caseLogs.push(`FAIL:missing_dist:${s.candidateDistRel || scopeRef}`);',
  '          continue;',
  '        }',
  '        const childEnv = {',
  '          ...process.env,',
  '          OPC_CANDIDATE_PATH: candPath,',
  '          OPC_CANDIDATE_TREE_DIR: workDir,',
  '          OPC_CANDIDATE_DIST_DIR: workDir,',
  '          OPC_CANDIDATE_PATHS_JSON: pathMapJson,',
  '          OPC_SCOPE_REF: scopeRef,',
  '          ...(fs.existsSync("/input/baseline_source.txt") ? { OPC_BASELINE_PATH: "/input/baseline_source.txt" } : {}),',
  '        };',
  '        const disc = spawnSync(process.execPath, ["/input/verify_ts.mjs", "--discover-suite", suitePath], {',
  '          env: childEnv,',
  '          encoding: "utf8",',
  '          timeout: 5000,',
  '        });',
  '        if (disc.error || disc.status !== 0) {',
  '          sampleSize += 1;',
  '          if (disc.error && disc.error.code === "ETIMEDOUT") {',
  '            unknownCount += 1;',
  '            caseLogs.push(`TIMEOUT:discover:${scopeRef}`);',
  '          } else {',
  '            const msg = String(disc.stderr || disc.stdout || disc.error || "discover_failed").trim().split(/\\r?\\n/).pop();',
  '            caseLogs.push(`FAIL:discover:${scopeRef}:${msg}`);',
  '          }',
  '          continue;',
  '        }',
  '        const discovered = JSON.parse(disc.stdout);',
  '        if (discovered.mode === "node_test") {',
  '          const ntRes = spawnSync(process.execPath, ["--test", "--test-reporter=tap", suitePath], {',
  '            env: childEnv,',
  '            encoding: "utf8",',
  '            timeout: Math.max(caseTimeoutMs * 4, 10000),',
  '          });',
  '          if (ntRes.error && ntRes.error.code === "ETIMEDOUT") {',
  '            sampleSize += 1;',
  '            unknownCount += 1;',
  '            caseLogs.push(`TIMEOUT:node_test:${scopeRef}`);',
  '            continue;',
  '          }',
  '          const tap = parseTapReport(ntRes.stdout);',
  '          if (tap.sampleSize === 0) {',
  '            sampleSize += 1;',
  '            caseLogs.push(`FAIL:node_test_empty:${scopeRef}`);',
  '          } else {',
  '            sampleSize += tap.sampleSize;',
  '            observedPasses += tap.observedPasses;',
  '            if (ntRes.status !== 0 && tap.observedPasses === tap.sampleSize) {',
  '              observedPasses = Math.max(0, observedPasses - 1);',
  '              caseLogs.push(`FAIL:node_test_nonzero_exit:${scopeRef}`);',
  '            }',
  '            caseLogs.push(...tap.logs);',
  '          }',
  '          continue;',
  '        }',
  '',
  '        for (const c of discovered.cases) {',
  '          sampleSize += 1;',
  '          const runRes = spawnSync(',
  '            process.execPath,',
  '            ["/input/verify_ts.mjs", "--run-case", suitePath, candPath, workDir, scopeRef, c.kind, String(c.selector)],',
  '            { env: childEnv, encoding: "utf8", timeout: caseTimeoutMs },',
  '          );',
  '          if ((runRes.error && runRes.error.code === "ETIMEDOUT") || runRes.signal === "SIGTERM" || runRes.signal === "SIGKILL") {',
  '            unknownCount += 1;',
  '            caseLogs.push(`TIMEOUT:${c.name}`);',
  '          } else if (runRes.status === 0) {',
  '            observedPasses += 1;',
  '          } else {',
  '            const lines = String(runRes.stderr || runRes.stdout || "").trim().split(/\\r?\\n/);',
  '            const tail = lines[lines.length - 1] || `rc=${String(runRes.status)}`;',
  '            caseLogs.push(`FAIL:${c.name}:${tail}`);',
  '          }',
  '        }',
  '      }',
  '    } finally {',
  '      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}',
  '    }',
  '  }',
  '',
  '  const passed = (',
  '    egressBlocked &&',
  '    !prodCredsPresent &&',
  '    integrityOk &&',
  '    sampleSize >= minRequired &&',
  '    sampleSize > 0 &&',
  '    observedPasses === sampleSize &&',
  '    unknownCount === 0',
  '  );',
  '  const verdict = passed ? "PASS" : (unknownCount > 0 ? "UNKNOWN" : "FAIL");',
  '  const result = {',
  '    verdict,',
  '    sampleSize,',
  '    observedPasses,',
  '    unknownCount,',
  '    networkMode: egressBlocked ? "none" : "egress_unexpected",',
  '    prodCredsPresent,',
  '    logs: `verdict=${verdict}, egress_blocked=${egressBlocked}, integrityOk=${integrityOk}, sampleSize=${sampleSize}, observedPasses=${observedPasses}, unknownCount=${unknownCount}; ${caseLogs.join(" | ")}`,',
  '  };',
  '  fs.writeFileSync("/output/ci_result.json", JSON.stringify(result), "utf8");',
  '  process.exit(verdict === "PASS" ? 0 : 1);',
  '}',
  '',
  'const argv = process.argv.slice(2);',
  'if (argv[0] === "--discover-suite" && argv[1]) {',
  '  runDiscoverMode(argv[1]).catch((err) => {',
  '    process.stderr.write(String(err && err.stack ? err.stack : err) + "\\n");',
  '    process.exit(1);',
  '  });',
  '} else if (argv[0] === "--run-case" && argv.length >= 7) {',
  '  runCaseMode(argv.slice(1)).catch((err) => {',
  '    process.stderr.write(String(err && err.stack ? err.stack : err) + "\\n");',
  '    process.exit(1);',
  '  });',
  '} else {',
  '  runMain().catch((err) => {',
  '    process.stderr.write(String(err && err.stack ? err.stack : err) + "\\n");',
  '    process.exit(1);',
  '  });',
  '}',
].join('\n');

// ============================================================================
// Public Ports, Inputs & Record Contracts
// ============================================================================

export interface BaselineAndRegressionSuite {
  readonly baselineSource: string;
  readonly language?: 'ts' | 'py' | undefined;
  readonly regressionTestsMjs?: string | undefined;
  readonly regressionTestsPy?: string | undefined;
  readonly entryModuleName?: string | undefined;
  readonly baselineFiles?: Readonly<Record<string, string>> | undefined;
}

export type ResolveBaselineAndSuiteFn = (
  scopeRef: string,
  baselineHash: string,
) => Promise<BaselineAndRegressionSuite | null> | BaselineAndRegressionSuite | null;

export interface RepoCustomSuiteDefinition {
  readonly language: 'ts' | 'py';
  readonly suiteCode: string;
}

export interface CreateRepoBaselineAndSuiteResolverOptions {
  readonly repoRoot: string;
  readonly suitesDir?: string | undefined;
  readonly customSuites?: Readonly<Record<string, RepoCustomSuiteDefinition>> | undefined;
}

export interface RepoCombinedSuiteDefinition {
  readonly language: 'ts' | 'py';
  readonly suiteCode: string;
}

export interface RepoBaselineAndSuiteResolver extends ResolveBaselineAndSuiteFn {
  readonly resolveBaselineAndSuite: ResolveBaselineAndSuiteFn;
  readonly resolveBaselineSource: (
    scopeRef: string,
    baselineHash: string,
  ) => Promise<string | undefined>;
  readonly resolveCombinedSuite: (input: {
    readonly mutexGroup: string;
    readonly scopes: readonly { readonly scopeRef: string; readonly baselineHash: string }[];
  }) => Promise<RepoCombinedSuiteDefinition | null>;
}

export interface StagingDiagnosisFindingContext {
  readonly findingId: string;
  readonly signalKey: string;
  readonly signalSource: string;
  readonly severity: string;
  readonly summary: string;
  readonly measuredCostMicroUsd: string;
  readonly latencyP95Ms: number;
  readonly occurrenceCount: number;
  readonly evidenceRefs: readonly string[];
}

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
  readonly finding?: StagingDiagnosisFindingContext | undefined;
  readonly targetMetrics?: Readonly<Record<string, unknown>> | undefined;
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
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly resolveBaselineSource?:
    | ((scopeRef: string, baselineHash: string) => Promise<string | undefined> | string | undefined)
    | undefined;
}

export interface CreateDockerStagingPatchRunnerOptions {
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly defaultImage?: string | undefined;
  readonly sandboxImageDigest?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly resolveBaselineSource?:
    | ((scopeRef: string, baselineHash: string) => Promise<string | undefined> | string | undefined)
    | undefined;
}

export interface ExecuteStagingPatchBuildDeps {
  readonly stagingRunner?: StagingPatchSandboxPort | undefined;
  readonly codingRuntime?: SandboxedCodingRuntimeAdapter | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly repoRootDir?: string | undefined;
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
  readonly combinedRegressionAttestationId?: string | undefined;
  readonly rdCostMicroUsd?: MicroUsd | undefined;
  readonly repoRootDir?: string | undefined;
  readonly baselineFileOverrides?: Readonly<Record<string, string>> | undefined;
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
  readonly baselineFileOverrides?: Readonly<Record<string, string>> | undefined;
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

export interface CombinedTreeCiVerificationProposalInput {
  readonly proposalId: SystemChangeProposalId;
  readonly scopeRef: string;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly unifiedDiff: string;
  readonly diffDigest: string;
  readonly sourceDigest: string;
  readonly sandboxImageDigest: string;
}

export interface CombinedTreeCiVerificationRequest {
  readonly companyId: CompanyId;
  readonly mutexGroup: string;
  readonly mergedTreeSha256: string;
  readonly mergedTreeFiles: Readonly<Record<string, string>>;
  readonly baselineFiles: Readonly<Record<string, string>>;
  readonly proposals: readonly CombinedTreeCiVerificationProposalInput[];
  readonly networkMode: 'none';
  readonly env: Readonly<Record<string, string>>;
  readonly minRequiredSamples: number;
  readonly timeoutMs?: number | undefined;
}

export type CombinedTreeCiVerificationInput = CombinedTreeCiVerificationRequest;
export type CombinedTreeCiVerificationResult = StagingCiVerificationResult;

export interface StagingCiVerificationPort {
  verifyCandidateInSandbox(
    req: StagingCiVerificationRequest,
  ): Promise<StagingCiVerificationResult>;
  verifyCombinedTree?(
    req: CombinedTreeCiVerificationRequest,
  ): Promise<StagingCiVerificationResult>;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly resolveBaselineSource?:
    | ((scopeRef: string, baselineHash: string) => Promise<string | undefined> | string | undefined)
    | undefined;
  readonly resolveBaselineAndSuite?: ResolveBaselineAndSuiteFn | undefined;
}

export interface CreateDockerStagingCiVerifierOptions {
  readonly sandboxRunner: SandboxRunnerPort;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly defaultImage?: string | undefined;
  readonly tsSandboxImage?: string | undefined;
  readonly sandboxImageDigest?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly repoRootDir?: string | undefined;
  readonly resolveBaselineAndSuite?: ResolveBaselineAndSuiteFn | undefined;
  readonly resolveCombinedSuite?:
    | ((input: {
        readonly mutexGroup: string;
        readonly scopes: readonly { readonly scopeRef: string; readonly baselineHash: string }[];
      }) => Promise<RepoCombinedSuiteDefinition | null> | RepoCombinedSuiteDefinition | null)
    | undefined;
}

export type StagingCiVerifierOptions = CreateDockerStagingCiVerifierOptions;

export interface VerifyStagingBuildAttestationDeps {
  readonly ciVerifier?: StagingCiVerificationPort | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly repoRootDir?: string | undefined;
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
  readonly combinedRegressionAttestationId?: string | undefined;
  readonly minRequiredSamples?: number | undefined;
  readonly extraTouchedPaths?: readonly string[] | undefined;
  readonly lineageTargetRefs?: readonly string[] | undefined;
  readonly repoRootDir?: string | undefined;
  readonly baselineFileOverrides?: Readonly<Record<string, string>> | undefined;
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
  readonly candidateArtifactRef: string | null;
  readonly candidateArtifactSha256: string | null;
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

export interface CombinedRegressionCoveredProposal {
  readonly proposalId: SystemChangeProposalId;
  readonly candidateHash: string;
}

export interface CombinedRegressionAttestationView {
  readonly attestationId: string;
  readonly companyId: CompanyId;
  readonly mutexGroup: string;
  readonly coveredProposals: readonly CombinedRegressionCoveredProposal[];
  readonly scopeBaselines: Readonly<Record<string, string>>;
  readonly mergedTreeSha256: string | null;
  readonly sandboxImageDigest: string;
  readonly networkMode: 'none';
  readonly prodCredsPresent: false;
  readonly firewallPassed: true;
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: 0;
  readonly verdict: 'PASS';
  readonly ciReceiptDigest: string;
  readonly verifierPrincipalId: PrincipalId;
  readonly attestationDigest: string;
  readonly recordedAtIso: string;
}

export interface RunCombinedRegressionAttestationDeps {
  readonly ciVerifier?: StagingCiVerificationPort | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly repoRootDir?: string | undefined;
}

export interface RunCombinedRegressionAttestationInput {
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly idempotencyKey: string;
  readonly mutexGroup: string;
  readonly proposalIds: readonly SystemChangeProposalId[];
  readonly minRequiredSamples?: number | undefined;
  readonly proposalDiffs?: Readonly<Record<string, string>> | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly repoRootDir?: string | undefined;
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly baselineFileOverrides?: Readonly<Record<string, string>> | undefined;
}

export interface VerifyCombinedRegressionAttestationResult {
  readonly valid: boolean;
  readonly reason?: string | undefined;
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
  readonly candidate_artifact_ref: string | null;
  readonly candidate_artifact_sha256: string | null;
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

interface RawCombinedRegressionAttestationRow {
  readonly id: string;
  readonly company_id: string;
  readonly mutex_group: string;
  readonly covered_proposals_json: unknown;
  readonly scope_baselines_json: unknown;
  readonly merged_tree_sha256: string | null;
  readonly sandbox_image_digest: string;
  readonly network_mode: string;
  readonly prod_creds_present: boolean;
  readonly firewall_passed: boolean;
  readonly sample_size: string | number;
  readonly observed_passes: string | number;
  readonly unknown_count: string | number;
  readonly verdict: string;
  readonly ci_receipt_digest: string;
  readonly verifier_principal_id: string;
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

function assertUuidField(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a UUID string`, { field });
  }
  const trimmed = value.trim();
  if (!UUID_PATTERN.test(trimmed)) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a valid UUID`, { field });
  }
  return trimmed;
}

function rejectRemovedInputFields(rawInput: unknown, forbiddenFields: readonly string[]): void {
  if (typeof rawInput !== 'object' || rawInput === null) {
    return;
  }
  const obj = rawInput as Record<string, unknown>;
  for (const field of forbiddenFields) {
    if (Object.hasOwn(obj, field) && obj[field] !== undefined) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Caller-supplied '${field}' is no longer accepted; pass a verified combinedRegressionAttestationId instead`,
        { field },
      );
    }
  }
}

function resolveRepoRootDir(explicitRepoRootDir?: string): string {
  if (explicitRepoRootDir !== undefined) {
    return assertNonEmptyText(explicitRepoRootDir, 'repoRootDir');
  }
  return DEFAULT_REPO_ROOT_DIR;
}

function resolveTrustedBuiltinBaseline(
  scopeRef: string,
  baselineHash: string,
): {
  readonly kind: 'py' | 'ts';
  readonly language: 'py' | 'ts';
  readonly baselineSource: string;
  readonly regressionTestsPy?: string | undefined;
  readonly regressionTestsMjs?: string | undefined;
  readonly entryModuleName: string;
} | null {
  const pyHash = sha256Hex(DEFAULT_BUILTIN_PY_BASELINE_SOURCE);
  const tsHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
  const normalizedScope = scopeRef.trim().toLowerCase();
  const prefersPython = normalizedScope.endsWith('.py');

  if (prefersPython && baselineHash === pyHash) {
    return {
      kind: 'py',
      language: 'py',
      baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
      regressionTestsPy: DEFAULT_BUILTIN_PY_REGRESSION_TESTS_PY,
      entryModuleName: 'candidate.py',
    };
  }
  if (!prefersPython && baselineHash === tsHash) {
    return {
      kind: 'ts',
      language: 'ts',
      baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
      regressionTestsMjs: DEFAULT_BUILTIN_TS_REGRESSION_TESTS_MJS,
      entryModuleName: 'candidate.ts',
    };
  }
  if (baselineHash === pyHash) {
    return {
      kind: 'py',
      language: 'py',
      baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
      regressionTestsPy: DEFAULT_BUILTIN_PY_REGRESSION_TESTS_PY,
      entryModuleName: 'candidate.py',
    };
  }
  if (baselineHash === tsHash) {
    return {
      kind: 'ts',
      language: 'ts',
      baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
      regressionTestsMjs: DEFAULT_BUILTIN_TS_REGRESSION_TESTS_MJS,
      entryModuleName: 'candidate.ts',
    };
  }
  return null;
}

function isSafeRepoRelativeFilePath(candidate: string): boolean {
  const norm = candidate.replaceAll('\\', '/').trim();
  if (
    norm.length === 0 ||
    norm.includes('\0') ||
    norm.includes(':') ||
    norm.startsWith('/') ||
    norm.split('/').some((seg) => seg === '..' || PROTOTYPE_KEY_SET.has(seg.toLowerCase()))
  ) {
    return false;
  }
  return true;
}

function normalizeCandidateRelPathStrict(
  rawPath: string,
): { readonly ok: true; readonly normalized: string } | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, reason: 'Blank relative path is forbidden' };
  }
  if (ASCII_CONTROL_CHAR_REGEX.test(rawPath)) {
    return { ok: false, reason: 'Control character in path is forbidden' };
  }
  if (rawPath !== rawPath.trim()) {
    return { ok: false, reason: `Leading/trailing whitespace in path is forbidden: ${rawPath}` };
  }
  if (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX.test(rawPath) ||
    rawPath.includes(':')
  ) {
    return { ok: false, reason: `Absolute or drive path is forbidden: ${rawPath}` };
  }
  if (PERCENT_ENCODING_REGEX.test(rawPath) || rawPath.includes('%')) {
    return { ok: false, reason: `Percent-encoded path is forbidden: ${rawPath}` };
  }
  const forward = rawPath.replaceAll('\\', '/').replace(/\/+/g, '/');
  const cleanSegments: string[] = [];
  for (const segment of forward.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      return { ok: false, reason: `Path traversal segment '..' is forbidden: ${rawPath}` };
    }
    if (segment.endsWith('.') || /^\s|\s$/.test(segment)) {
      return { ok: false, reason: `Malformed path segment '${segment}' in '${rawPath}'` };
    }
    if (PROTOTYPE_KEY_SET.has(segment.toLowerCase())) {
      return { ok: false, reason: `Prototype key segment '${segment}' is forbidden` };
    }
    cleanSegments.push(segment);
  }
  if (cleanSegments.length === 0) {
    return { ok: false, reason: `Empty normalized path for '${rawPath}'` };
  }
  return { ok: true, normalized: cleanSegments.join('/') };
}

function isProtectedRepoPath(normRelPath: string): boolean {
  const lower = normRelPath.toLowerCase();
  const segments = lower.split('/');
  if (segments.includes('node_modules') || segments.includes('.git')) {
    return true;
  }
  if (segments.some((s) => s === '.env' || s.startsWith('.env.'))) {
    return true;
  }
  for (const protectedEntry of PROTECTED_SELF_RD_PATHS) {
    const normProt = protectedEntry.toLowerCase().replaceAll('\\', '/');
    if (normProt.endsWith('/')) {
      if (lower === normProt.slice(0, -1) || lower.startsWith(normProt)) {
        return true;
      }
    } else if (lower === normProt || lower.startsWith(`${normProt}/`)) {
      return true;
    }
  }
  return false;
}

function isPathInsideResolvedRoot(realRoot: string, candidateAbs: string): boolean {
  const rel =
    process.platform === 'win32'
      ? relative(realRoot.toLowerCase(), candidateAbs.toLowerCase())
      : relative(realRoot, candidateAbs);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function assertNoEscapingSymlinkAlongPath(
  realRoot: string,
  relPosixPath: string,
): Promise<string> {
  const segments = relPosixPath.split('/').filter((s) => s.length > 0 && s !== '.');
  let cursor = realRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    let st;
    try {
      st = await lstat(cursor);
    } catch (error: unknown) {
      if (error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      let resolvedLink: string;
      try {
        resolvedLink = await realpath(cursor);
      } catch {
        throw new OpcError('FORBIDDEN', `Dangling or unreadable symlink in path '${relPosixPath}'`, {
          path: relPosixPath,
        });
      }
      if (!isPathInsideResolvedRoot(realRoot, resolvedLink)) {
        throw new OpcError(
          'FORBIDDEN',
          `Symlink in path '${relPosixPath}' escapes containment root`,
          { path: relPosixPath },
        );
      }
    }
  }
  return resolve(realRoot, ...segments);
}

async function isGitHeadSymlink(realRepoRoot: string, relPosixPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-tree', '-z', 'HEAD', '--', relPosixPath],
      { cwd: realRepoRoot, timeout: 3_000, windowsHide: true },
    );
    return stdout.split('\0').some((entry) => entry.startsWith('120000 '));
  } catch {
    return false;
  }
}

async function readGitHeadText(realRepoRoot: string, relPosixPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['show', `HEAD:${relPosixPath}`],
      { cwd: realRepoRoot, maxBuffer: 4 * 1024 * 1024, timeout: 3_000, windowsHide: true },
    );
    return stdout;
  } catch {
    return null;
  }
}

async function readContainedDiskFileText(
  realRoot: string,
  relPosixPath: string,
): Promise<string | null> {
  const targetAbs = await assertNoEscapingSymlinkAlongPath(realRoot, relPosixPath);
  let st;
  try {
    st = await lstat(targetAbs);
  } catch {
    return null;
  }
  if (!st.isFile()) {
    return null;
  }
  const realTarget = await realpath(targetAbs);
  if (!isPathInsideResolvedRoot(realRoot, realTarget)) {
    throw new OpcError(
      'FORBIDDEN',
      `Resolved file '${relPosixPath}' escapes containment root`,
      { path: relPosixPath },
    );
  }
  return await readFile(realTarget, 'utf8');
}

async function readSafeNonProtectedRepoFileText(
  repoRootDir: string,
  relPosixPath: string,
): Promise<string | null> {
  const normRes = normalizeCandidateRelPathStrict(relPosixPath);
  if (!normRes.ok || isProtectedRepoPath(normRes.normalized)) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = await realpath(resolve(repoRootDir));
  } catch {
    return null;
  }
  if (await isGitHeadSymlink(realRoot, normRes.normalized)) {
    return null;
  }
  const fromGit = await readGitHeadText(realRoot, normRes.normalized);
  if (fromGit !== null) {
    return fromGit;
  }
  try {
    return await readContainedDiskFileText(realRoot, normRes.normalized);
  } catch {
    return null;
  }
}

function collectLocalRelativeImportSpecifiers(sourceCode: string, relPath: string): string[] {
  const specs = new Set<string>();
  const lower = relPath.toLowerCase();
  if (/\.(?:py)$/.test(lower)) {
    for (const line of sourceCode.split(/\r?\n/)) {
      const m = /^\s*from\s+(\.+[a-zA-Z0-9_.]*)\s+import\b/.exec(line);
      if (m !== null && m[1] !== undefined) {
        specs.add(m[1]);
      }
    }
    return [...specs];
  }

  const sf = ts.createSourceFile(relPath, sourceCode, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
        const val = node.moduleSpecifier.text;
        if (val.startsWith('./') || val.startsWith('../')) {
          specs.add(val);
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
        node.arguments.length >= 1
      ) {
        const arg0 = node.arguments[0]!;
        if (ts.isStringLiteral(arg0) && (arg0.text.startsWith('./') || arg0.text.startsWith('../'))) {
          specs.add(arg0.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...specs];
}

function resolveCandidateDependencyPaths(fromRelPath: string, specifier: string): readonly string[] {
  const fromDir = posix.dirname(fromRelPath);
  if (fromRelPath.toLowerCase().endsWith('.py') && specifier.startsWith('.')) {
    const dotMatch = /^(\.+)(.*)$/.exec(specifier);
    if (dotMatch === null) {
      return [];
    }
    const level = dotMatch[1]!.length;
    const modTail = dotMatch[2]!.replaceAll('.', '/');
    let baseDir = fromDir;
    for (let i = 1; i < level; i += 1) {
      baseDir = posix.dirname(baseDir);
    }
    const prefix = modTail.length > 0 ? posix.join(baseDir, modTail) : baseDir;
    return [`${prefix}.py`, posix.join(prefix, '__init__.py')];
  }

  const rawTarget = posix.normalize(posix.join(fromDir, specifier));
  const strippedExt = rawTarget.replace(/\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i, '');
  const candidates = new Set<string>([
    `${strippedExt}.ts`,
    `${strippedExt}.tsx`,
    `${strippedExt}.mts`,
    `${strippedExt}.cts`,
    `${strippedExt}.js`,
    `${strippedExt}.mjs`,
    `${strippedExt}.cjs`,
    rawTarget,
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    `${rawTarget}.js`,
    `${rawTarget}.json`,
    posix.join(rawTarget, 'index.ts'),
    posix.join(rawTarget, 'index.tsx'),
    posix.join(rawTarget, 'index.js'),
  ]);
  return [...candidates];
}

async function resolveRepoLocalDependencies(params: {
  readonly realRepoRoot: string;
  readonly entryRelPath: string;
  readonly entrySource: string;
  readonly maxFiles?: number | undefined;
}): Promise<Readonly<Record<string, string>>> {
  const maxFiles = params.maxFiles ?? 128;
  const collected: Record<string, string> = {};
  const visited = new Set<string>([params.entryRelPath]);
  const queue: { readonly relPath: string; readonly content: string }[] = [
    { relPath: params.entryRelPath, content: params.entrySource },
  ];

  while (queue.length > 0 && Object.keys(collected).length < maxFiles) {
    const cur = queue.shift()!;
    const specs = collectLocalRelativeImportSpecifiers(cur.content, cur.relPath);
    for (const spec of specs) {
      const candidateRelPaths = resolveCandidateDependencyPaths(cur.relPath, spec);
      for (const rawCand of candidateRelPaths) {
        const normRes = normalizeCandidateRelPathStrict(rawCand);
        if (!normRes.ok || isProtectedRepoPath(normRes.normalized) || visited.has(normRes.normalized)) {
          continue;
        }
        if (await isGitHeadSymlink(params.realRepoRoot, normRes.normalized)) {
          continue;
        }
        let depText = await readGitHeadText(params.realRepoRoot, normRes.normalized);
        if (depText === null) {
          try {
            depText = await readContainedDiskFileText(params.realRepoRoot, normRes.normalized);
          } catch {
            depText = null;
          }
        }
        if (depText !== null) {
          visited.add(normRes.normalized);
          collected[normRes.normalized] = depText;
          queue.push({ relPath: normRes.normalized, content: depText });
          break;
        }
      }
    }
  }

  return collected;
}

function buildSanitizedSuiteCandidateFilenames(
  normScope: string,
  language: 'ts' | 'py',
): readonly string[] {
  const ext = language === 'py' ? '.py' : '.mjs';
  const testExt = language === 'py' ? '.test.py' : '.test.mjs';
  const stem = normScope.replace(/\.(?:ts|tsx|mts|cts|js|mjs|cjs|py)$/i, '');
  const doubleUnderStem = stem.replaceAll('/', '__');
  const singleUnderStem = stem.replaceAll('/', '_');
  const doubleUnderFull = normScope.replaceAll('/', '__');
  const singleUnderFull = normScope.replaceAll('/', '_');
  const dashStem = stem.replaceAll('/', '-');

  return [
    `${doubleUnderStem}${testExt}`,
    `${singleUnderStem}${testExt}`,
    `${doubleUnderFull}${testExt}`,
    `${singleUnderFull}${testExt}`,
    `${stem}${testExt}`,
    `${normScope}${testExt}`,
    `${dashStem}${testExt}`,
    `${doubleUnderStem}${ext}`,
    `${singleUnderStem}${ext}`,
  ];
}

/**
 * Production baseline & verifier-owned regression suite resolver (`B4 F-011`):
 * - Strictly contains `scopeRef` inside `repoRoot` and blocks `PROTECTED_SELF_RD_PATHS`,
 *   path traversal (`..`), absolute paths, and escaping symlinks.
 * - Reads authoritative baseline from `git show HEAD:<scopeRef>` (falling back to contained
 *   uncommitted repo files only when `sha256 === baselineHash`, or built-in fixtures when
 *   not present in repo and `baselineHash` matches built-in fixture hash).
 * - Resolves local relative dependency files inside `repoRoot` (excluding protected paths/`node_modules`).
 * - Resolves verifier-owned suites strictly outside candidate code (`customSuites`, then `suitesDir`,
 *   then built-in fixture suites ONLY for built-in fixture baselines), failing closed (`null`) if none exists.
 */
export function createRepoBaselineAndSuiteResolver(
  options: CreateRepoBaselineAndSuiteResolverOptions,
): RepoBaselineAndSuiteResolver {
  const rawRepoRoot = assertNonEmptyText(options.repoRoot, 'repoRoot');
  const rawSuitesDir = options.suitesDir?.trim();

  const resolveBaselineSource = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<string | undefined> => {
    const resolved = await resolveBaselineOnly(scopeRef, baselineHash);
    return resolved?.source;
  };

  const resolveBaselineOnly = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<
    | {
        readonly realRepoRoot: string;
        readonly normScope: string;
        readonly source: string;
        readonly sourceKind: 'git_head' | 'disk_uncommitted' | 'builtin_fixture';
        readonly language: 'ts' | 'py';
        readonly baselineFiles: Readonly<Record<string, string>>;
      }
    | null
  > => {
    const trimmedScope = scopeRef.trim();
    const normRes = normalizeCandidateRelPathStrict(trimmedScope);
    if (!normRes.ok) {
      throw new OpcError('FORBIDDEN', `Invalid baseline scopeRef '${scopeRef}': ${normRes.reason}`, {
        scopeRef,
      });
    }
    const normScope = normRes.normalized;
    if (isProtectedRepoPath(normScope)) {
      throw new OpcError('FORBIDDEN', `Scope '${normScope}' is protected under PROTECTED_SELF_RD_PATHS`, {
        scopeRef: normScope,
      });
    }

    const realRepoRoot = await realpath(resolve(rawRepoRoot));
    if (await isGitHeadSymlink(realRepoRoot, normScope)) {
      throw new OpcError('FORBIDDEN', `Git HEAD symlink scopeRef '${normScope}' is forbidden`, {
        scopeRef: normScope,
      });
    }
    // Verify working tree path prefixes contain no escaping symlink even if we read from git HEAD
    await assertNoEscapingSymlinkAlongPath(realRepoRoot, normScope);

    const language: 'ts' | 'py' = normScope.toLowerCase().endsWith('.py') ? 'py' : 'ts';

    const gitSource = await readGitHeadText(realRepoRoot, normScope);
    if (gitSource !== null) {
      const baselineFiles = await resolveRepoLocalDependencies({
        realRepoRoot,
        entryRelPath: normScope,
        entrySource: gitSource,
      });
      return {
        realRepoRoot,
        normScope,
        source: gitSource,
        sourceKind: 'git_head',
        language,
        baselineFiles,
      };
    }

    const diskSource = await readContainedDiskFileText(realRepoRoot, normScope);
    if (diskSource !== null) {
      if (sha256Hex(diskSource) === baselineHash) {
        const baselineFiles = await resolveRepoLocalDependencies({
          realRepoRoot,
          entryRelPath: normScope,
          entrySource: diskSource,
        });
        return {
          realRepoRoot,
          normScope,
          source: diskSource,
          sourceKind: 'disk_uncommitted',
          language,
          baselineFiles,
        };
      }
      // Return actual uncommitted file so caller's baselineHash CAS check fails closed with CONFLICT_CAS
      return {
        realRepoRoot,
        normScope,
        source: diskSource,
        sourceKind: 'disk_uncommitted',
        language,
        baselineFiles: {},
      };
    }

    const builtin = resolveTrustedBuiltinBaseline(normScope, baselineHash);
    if (builtin !== null) {
      return {
        realRepoRoot,
        normScope,
        source: builtin.baselineSource,
        sourceKind: 'builtin_fixture',
        language: builtin.language,
        baselineFiles: {},
      };
    }

    return null;
  };

  const resolveSuiteFromExternalSources = async (
    realRepoRoot: string,
    normScope: string,
    language: 'ts' | 'py',
  ): Promise<RepoCustomSuiteDefinition | null> => {
    const custom = options.customSuites?.[normScope] ?? options.customSuites?.[rawRepoRoot];
    if (options.customSuites !== undefined) {
      const matched =
        Object.getOwnPropertyDescriptor(options.customSuites, normScope)?.value as
          | RepoCustomSuiteDefinition
          | undefined;
      if (matched !== undefined && matched.suiteCode.trim().length > 0) {
        return matched;
      }
    }
    void custom;

    if (rawSuitesDir !== undefined && rawSuitesDir.length > 0) {
      let realSuitesRoot: string;
      try {
        realSuitesRoot = await realpath(resolve(rawSuitesDir));
      } catch {
        return null;
      }
      const candidates = buildSanitizedSuiteCandidateFilenames(normScope, language);
      const scopeAbs = resolve(realRepoRoot, ...normScope.split('/'));
      for (const relCandidate of candidates) {
        const candNorm = normalizeCandidateRelPathStrict(relCandidate);
        if (!candNorm.ok) {
          continue;
        }
        const candAbs = await assertNoEscapingSymlinkAlongPath(realSuitesRoot, candNorm.normalized);
        if (candAbs.toLowerCase() === scopeAbs.toLowerCase()) {
          continue;
        }
        const content = await readContainedDiskFileText(realSuitesRoot, candNorm.normalized);
        if (content !== null && content.trim().length > 0) {
          return {
            language,
            suiteCode: content,
          };
        }
      }
    }

    return null;
  };

  const resolveBaselineAndSuite: ResolveBaselineAndSuiteFn = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<BaselineAndRegressionSuite | null> => {
    const resolvedBase = await resolveBaselineOnly(scopeRef, baselineHash);
    if (resolvedBase === null) {
      return null;
    }

    // Check customSuites first, then suitesDir strictly outside candidate tree
    const customHit =
      options.customSuites !== undefined
        ? ((Object.getOwnPropertyDescriptor(options.customSuites, scopeRef)?.value ??
            Object.getOwnPropertyDescriptor(options.customSuites, resolvedBase.normScope)?.value) as
            | RepoCustomSuiteDefinition
            | undefined)
        : undefined;
    if (customHit !== undefined && customHit.suiteCode.trim().length > 0) {
      return {
        baselineSource: resolvedBase.source,
        language: customHit.language,
        ...(customHit.language === 'ts'
          ? { regressionTestsMjs: customHit.suiteCode }
          : { regressionTestsPy: customHit.suiteCode }),
        entryModuleName: posix.basename(resolvedBase.normScope),
        ...(Object.keys(resolvedBase.baselineFiles).length > 0
          ? { baselineFiles: resolvedBase.baselineFiles }
          : {}),
      };
    }

    const externalSuite = await resolveSuiteFromExternalSources(
      resolvedBase.realRepoRoot,
      resolvedBase.normScope,
      resolvedBase.language,
    );
    if (externalSuite !== null) {
      return {
        baselineSource: resolvedBase.source,
        language: externalSuite.language,
        ...(externalSuite.language === 'ts'
          ? { regressionTestsMjs: externalSuite.suiteCode }
          : { regressionTestsPy: externalSuite.suiteCode }),
        entryModuleName: posix.basename(resolvedBase.normScope),
        ...(Object.keys(resolvedBase.baselineFiles).length > 0
          ? { baselineFiles: resolvedBase.baselineFiles }
          : {}),
      };
    }

    if (resolvedBase.sourceKind === 'builtin_fixture') {
      const builtin = resolveTrustedBuiltinBaseline(resolvedBase.normScope, baselineHash);
      if (builtin !== null) {
        return {
          baselineSource: resolvedBase.source,
          language: builtin.language,
          ...(builtin.language === 'ts'
            ? { regressionTestsMjs: builtin.regressionTestsMjs }
            : { regressionTestsPy: builtin.regressionTestsPy }),
          entryModuleName: posix.basename(resolvedBase.normScope),
        };
      }
    }

    // Fail closed for non-fixture targets without a verifier-owned suite
    return null;
  };

  const resolveCombinedSuite = async (input: {
    readonly mutexGroup: string;
    readonly scopes: readonly { readonly scopeRef: string; readonly baselineHash: string }[];
  }): Promise<RepoCombinedSuiteDefinition | null> => {
    const customKey = `combined:${input.mutexGroup}`;
    const customHit =
      options.customSuites !== undefined
        ? (Object.getOwnPropertyDescriptor(options.customSuites, customKey)?.value as
            | RepoCustomSuiteDefinition
            | undefined)
        : undefined;
    if (customHit !== undefined && customHit.suiteCode.trim().length > 0) {
      return customHit;
    }

    if (rawSuitesDir !== undefined && rawSuitesDir.length > 0) {
      let realSuitesRoot: string;
      try {
        realSuitesRoot = await realpath(resolve(rawSuitesDir));
      } catch {
        return null;
      }
      const sanitizedMutex = input.mutexGroup.replace(/[^a-zA-Z0-9._-]+/g, '_');
      const allPy = input.scopes.length > 0 && input.scopes.every((s) => s.scopeRef.toLowerCase().endsWith('.py'));
      const lang: 'ts' | 'py' = allPy ? 'py' : 'ts';
      const ext = lang === 'py' ? '.py' : '.mjs';
      const candidates = [
        `combined__${sanitizedMutex}.test${ext}`,
        `combined_${sanitizedMutex}.test${ext}`,
        `${sanitizedMutex}.combined.test${ext}`,
      ];
      for (const relCand of candidates) {
        const candNorm = normalizeCandidateRelPathStrict(relCand);
        if (!candNorm.ok) {
          continue;
        }
        const content = await readContainedDiskFileText(realSuitesRoot, candNorm.normalized);
        if (content !== null && content.trim().length > 0) {
          return { language: lang, suiteCode: content };
        }
      }
    }

    return null;
  };

  return Object.assign(
    ((scopeRef: string, baselineHash: string) =>
      resolveBaselineAndSuite(scopeRef, baselineHash)) as ResolveBaselineAndSuiteFn,
    {
      resolveBaselineAndSuite,
      resolveBaselineSource,
      resolveCombinedSuite,
    },
  );
}

// ============================================================================
// Unified Diff Hunk Parser, Candidate Tree Reconstruction & TS Transpilation
// ============================================================================

interface ParsedHunkOp {
  readonly kind: ' ' | '-' | '+';
  readonly text: string;
  noNewlineAtEof: boolean;
}

interface ParsedHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly ops: readonly ParsedHunkOp[];
}

interface ParsedDiffSection {
  oldPath: string | null | undefined;
  newPath: string | null | undefined;
  isNewFile: boolean;
  isDeletedFile: boolean;
  readonly hunks: ParsedHunk[];
}

function decodeGitQuotedTokenLocal(raw: string): string | null {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) {
    return null;
  }
  const bytes: number[] = [];
  for (let i = 1; i < raw.length - 1; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      bytes.push(...Buffer.from(ch, 'utf8'));
      continue;
    }
    if (i + 1 >= raw.length - 1) {
      return null;
    }
    const esc = raw[i + 1]!;
    switch (esc) {
      case '\\':
        bytes.push(0x5c);
        i += 1;
        break;
      case '"':
        bytes.push(0x22);
        i += 1;
        break;
      case 't':
        bytes.push(0x09);
        i += 1;
        break;
      case 'n':
      case 'r':
        return null;
      default: {
        if (/^[0-7]$/.test(esc)) {
          const oct = raw.slice(i + 1, i + 4);
          if (!/^[0-7]{3}$/.test(oct)) {
            return null;
          }
          const code = Number.parseInt(oct, 8);
          if (code === 0 || code > 255) {
            return null;
          }
          bytes.push(code);
          i += 3;
          break;
        }
        return null;
      }
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripGitDiffPrefixLocal(pathToken: string): string | null {
  if (pathToken === '/dev/null') {
    return null;
  }
  return pathToken.replace(GIT_PREFIX_REGEX, '');
}

function parseDiffGitPairLocal(
  rawRest: string,
):
  | { readonly ok: true; readonly oldPath: string | null; readonly newPath: string | null }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = rawRest.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Empty diff --git header' };
  }
  let firstToken: string;
  let restAfterFirst: string;
  if (trimmed.startsWith('"')) {
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === '\\') {
        i += 1;
        continue;
      }
      if (trimmed[i] === '"') {
        endIdx = i;
        break;
      }
    }
    if (endIdx < 0) {
      return { ok: false, reason: 'Malformed quoted path in diff --git header' };
    }
    const decoded = decodeGitQuotedTokenLocal(trimmed.slice(0, endIdx + 1));
    if (decoded === null) {
      return { ok: false, reason: 'Invalid escape in diff --git header' };
    }
    firstToken = decoded;
    restAfterFirst = trimmed.slice(endIdx + 1).trimStart();
  } else {
    const spaceIdx = trimmed.search(/\s/);
    if (spaceIdx < 0) {
      return { ok: false, reason: 'Malformed diff --git header' };
    }
    firstToken = trimmed.slice(0, spaceIdx);
    restAfterFirst = trimmed.slice(spaceIdx).trimStart();
  }

  let secondToken: string;
  if (restAfterFirst.startsWith('"')) {
    const decoded = decodeGitQuotedTokenLocal(restAfterFirst);
    if (decoded === null) {
      return { ok: false, reason: 'Malformed second quoted path in diff --git header' };
    }
    secondToken = decoded;
  } else if (restAfterFirst.length > 0 && !/\s/.test(restAfterFirst)) {
    secondToken = restAfterFirst;
  } else {
    return { ok: false, reason: 'Ambiguous paths in diff --git header' };
  }

  return {
    ok: true,
    oldPath: stripGitDiffPrefixLocal(firstToken),
    newPath: stripGitDiffPrefixLocal(secondToken),
  };
}

function parseHeaderPathTokenLocal(rawRest: string): string | null | undefined {
  const trimmed = rawRest.trimStart();
  if (trimmed.length === 0) {
    return undefined;
  }
  const tabIdx = trimmed.indexOf('\t');
  const candidate = (tabIdx >= 0 ? trimmed.slice(0, tabIdx) : trimmed).trimEnd();
  if (candidate.startsWith('"')) {
    const decoded = decodeGitQuotedTokenLocal(candidate);
    if (decoded === null) {
      return undefined;
    }
    return stripGitDiffPrefixLocal(decoded);
  }
  if (candidate === '/dev/null') {
    return null;
  }
  return stripGitDiffPrefixLocal(candidate);
}

function parseStrictUnifiedDiffSections(
  unifiedDiff: string,
):
  | { readonly ok: true; readonly sections: readonly ParsedDiffSection[] }
  | { readonly ok: false; readonly reason: string } {
  if (unifiedDiff.includes('\0')) {
    return { ok: false, reason: 'diff_contains_null_byte' };
  }
  if (unifiedDiff.trim().length === 0) {
    return { ok: true, sections: [] };
  }

  const normalizedNewlines = unifiedDiff.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = normalizedNewlines.split('\n');
  if (normalizedNewlines.endsWith('\n') && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const sections: ParsedDiffSection[] = [];
  let currentSection: ParsedDiffSection | null = null;
  let currentHunkOps: ParsedHunkOp[] | null = null;
  let currentHunkHeader: {
    readonly oldStart: number;
    readonly oldCount: number;
    readonly newStart: number;
    readonly newCount: number;
  } | null = null;
  let oldRemaining = 0;
  let newRemaining = 0;

  const finalizeHunk = (): string | null => {
    if (currentHunkHeader === null || currentHunkOps === null) {
      return null;
    }
    if (oldRemaining !== 0 || newRemaining !== 0) {
      return 'unbalanced_unified_diff_hunk';
    }
    if (currentSection === null) {
      return 'hunk_without_file_header';
    }
    currentSection.hunks.push({
      ...currentHunkHeader,
      ops: currentHunkOps,
    });
    currentHunkHeader = null;
    currentHunkOps = null;
    return null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (currentHunkHeader !== null && currentHunkOps !== null) {
      if (line === '\\ No newline at end of file') {
        const lastOp = currentHunkOps[currentHunkOps.length - 1];
        if (lastOp === undefined) {
          return { ok: false, reason: 'malformed_unified_diff_no_newline_marker' };
        }
        lastOp.noNewlineAtEof = true;
        continue;
      }
      if (oldRemaining > 0 || newRemaining > 0) {
        if (line.startsWith('-')) {
          if (oldRemaining <= 0) {
            return { ok: false, reason: 'malformed_unified_diff_extra_delete_line' };
          }
          currentHunkOps.push({ kind: '-', text: line.slice(1), noNewlineAtEof: false });
          oldRemaining -= 1;
          continue;
        }
        if (line.startsWith('+')) {
          if (newRemaining <= 0) {
            return { ok: false, reason: 'malformed_unified_diff_extra_add_line' };
          }
          currentHunkOps.push({ kind: '+', text: line.slice(1), noNewlineAtEof: false });
          newRemaining -= 1;
          continue;
        }
        if (line.startsWith(' ')) {
          if (oldRemaining <= 0 || newRemaining <= 0) {
            return { ok: false, reason: 'malformed_unified_diff_extra_context_line' };
          }
          currentHunkOps.push({ kind: ' ', text: line.slice(1), noNewlineAtEof: false });
          oldRemaining -= 1;
          newRemaining -= 1;
          continue;
        }
        if (line === '' && oldRemaining > 0 && newRemaining > 0) {
          currentHunkOps.push({ kind: ' ', text: '', noNewlineAtEof: false });
          oldRemaining -= 1;
          newRemaining -= 1;
          continue;
        }
        return { ok: false, reason: `malformed_unified_diff_hunk_line:${i + 1}` };
      }
      const err = finalizeHunk();
      if (err !== null) {
        return { ok: false, reason: err };
      }
    }

    if (line.startsWith('diff --git ')) {
      const pair = parseDiffGitPairLocal(line.slice('diff --git '.length));
      if (!pair.ok) {
        return { ok: false, reason: pair.reason };
      }
      currentSection = {
        oldPath: pair.oldPath,
        newPath: pair.newPath,
        isNewFile: false,
        isDeletedFile: false,
        hunks: [],
      };
      sections.push(currentSection);
      continue;
    }
    if (line === 'GIT binary patch' || /^Binary files .+ differ$/.test(line)) {
      return { ok: false, reason: 'binary_patch_forbidden' };
    }
    if (line.startsWith('new file mode ')) {
      if (currentSection !== null) {
        currentSection.isNewFile = true;
      }
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      if (currentSection !== null) {
        currentSection.isDeletedFile = true;
      }
      continue;
    }
    if (line.startsWith('--- ')) {
      const parsed = parseHeaderPathTokenLocal(line.slice(4));
      if (parsed === undefined) {
        return { ok: false, reason: 'malformed_old_path_header' };
      }
      if (currentSection === null || currentSection.hunks.length > 0) {
        currentSection = {
          oldPath: parsed,
          newPath: undefined,
          isNewFile: parsed === null,
          isDeletedFile: false,
          hunks: [],
        };
        sections.push(currentSection);
      } else {
        currentSection.oldPath = parsed;
        if (parsed === null) {
          currentSection.isNewFile = true;
        }
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const parsed = parseHeaderPathTokenLocal(line.slice(4));
      if (parsed === undefined) {
        return { ok: false, reason: 'malformed_new_path_header' };
      }
      if (currentSection === null) {
        currentSection = {
          oldPath: undefined,
          newPath: parsed,
          isNewFile: false,
          isDeletedFile: parsed === null,
          hunks: [],
        };
        sections.push(currentSection);
      } else {
        currentSection.newPath = parsed;
        if (parsed === null) {
          currentSection.isDeletedFile = true;
        }
      }
      continue;
    }
    if (line.startsWith('@@')) {
      const match = UNIFIED_HUNK_HEADER_REGEX.exec(line);
      if (match === null || currentSection === null) {
        return { ok: false, reason: `malformed_hunk_header:${i + 1}` };
      }
      const oldStart = Number.parseInt(match[1]!, 10);
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3]!, 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      currentHunkHeader = { oldStart, oldCount, newStart, newCount };
      currentHunkOps = [];
      oldRemaining = oldCount;
      newRemaining = newCount;
      continue;
    }
    if (
      line.startsWith('old mode ') ||
      line.startsWith('new mode ') ||
      line.startsWith('index ') ||
      line.startsWith('similarity index ') ||
      line.startsWith('dissimilarity index ') ||
      line === ''
    ) {
      continue;
    }
    return { ok: false, reason: `unexpected_line_outside_hunk:${i + 1}` };
  }

  const finalErr = finalizeHunk();
  if (finalErr !== null) {
    return { ok: false, reason: finalErr };
  }
  return { ok: true, sections };
}

function splitBaselineTextLines(text: string): {
  readonly lines: readonly string[];
  readonly hadTrailingNewline: boolean;
} {
  const normalized = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (normalized.length === 0) {
    return { lines: [], hadTrailingNewline: false };
  }
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = normalized.split('\n');
  if (hadTrailingNewline) {
    lines.pop();
  }
  return { lines, hadTrailingNewline };
}

interface SectionChangeEdit {
  readonly proposalId: string;
  readonly oldStartIdx: number;
  readonly oldEndIdx: number;
  readonly newLines: readonly string[];
  readonly touchesEof: boolean;
  readonly noNewlineAtEof: boolean;
}

function validateAndExtractSectionChangeEdits(
  baselineText: string,
  section: ParsedDiffSection,
  proposalIdLabel: string,
):
  | {
      readonly ok: true;
      readonly content: string;
      readonly edits: readonly SectionChangeEdit[];
    }
  | { readonly ok: false; readonly reason: string } {
  if (section.hunks.length === 0) {
    return { ok: false, reason: 'section_has_no_hunks' };
  }
  if (section.oldPath === null && baselineText.length > 0) {
    return { ok: false, reason: 'new_file_conflicts_with_existing_baseline' };
  }
  const { lines: baseLines, hadTrailingNewline } = splitBaselineTextLines(baselineText);
  const outLines: string[] = [];
  const edits: SectionChangeEdit[] = [];
  let cursor = 0;
  let lastTouchedAtEof = false;
  let lastAddedHadNoNewline = false;

  for (const hunk of section.hunks) {
    const startIdx =
      hunk.oldCount === 0
        ? baseLines.length === 0 && hunk.oldStart === 1
          ? 0
          : hunk.oldStart
        : hunk.oldStart - 1;
    if (startIdx < cursor || startIdx > baseLines.length) {
      return { ok: false, reason: 'hunk_out_of_bounds' };
    }
    while (cursor < startIdx) {
      outLines.push(baseLines[cursor]!);
      cursor += 1;
    }

    let pendingEditStart: number | null = null;
    let pendingNewLines: string[] = [];
    let pendingNoNewline = false;

    const flushPendingEdit = (endIdx: number): void => {
      if (pendingEditStart !== null) {
        edits.push({
          proposalId: proposalIdLabel,
          oldStartIdx: pendingEditStart,
          oldEndIdx: endIdx,
          newLines: pendingNewLines,
          touchesEof: endIdx === baseLines.length,
          noNewlineAtEof: pendingNoNewline,
        });
        pendingEditStart = null;
        pendingNewLines = [];
        pendingNoNewline = false;
      }
    };

    for (const op of hunk.ops) {
      if (op.kind === ' ') {
        flushPendingEdit(cursor);
        if (cursor >= baseLines.length || baseLines[cursor] !== op.text) {
          return { ok: false, reason: `hunk_context_mismatch_at_line_${cursor + 1}` };
        }
        outLines.push(op.text);
        cursor += 1;
        lastAddedHadNoNewline = op.noNewlineAtEof;
      } else if (op.kind === '-') {
        if (pendingEditStart === null) {
          pendingEditStart = cursor;
        }
        if (cursor >= baseLines.length || baseLines[cursor] !== op.text) {
          return { ok: false, reason: `hunk_delete_mismatch_at_line_${cursor + 1}` };
        }
        cursor += 1;
      } else {
        if (pendingEditStart === null) {
          pendingEditStart = cursor;
        }
        pendingNewLines.push(op.text);
        pendingNoNewline = op.noNewlineAtEof;
        outLines.push(op.text);
        lastAddedHadNoNewline = op.noNewlineAtEof;
      }
    }
    flushPendingEdit(cursor);
    lastTouchedAtEof = cursor === baseLines.length;
  }

  let copiedTail = false;
  while (cursor < baseLines.length) {
    outLines.push(baseLines[cursor]!);
    cursor += 1;
    copiedTail = true;
  }
  if (outLines.length === 0) {
    return { ok: true, content: '', edits };
  }
  const trailingNewline = copiedTail
    ? hadTrailingNewline
    : lastTouchedAtEof
      ? !lastAddedHadNoNewline
      : true;
  return {
    ok: true,
    content: `${outLines.join('\n')}${trailingNewline ? '\n' : ''}`,
    edits,
  };
}

function mergeNonOverlappingBaselineEdits(
  baselineText: string,
  allEdits: readonly SectionChangeEdit[],
): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: string } {
  const sorted = [...allEdits].sort((a, b) =>
    a.oldStartIdx !== b.oldStartIdx ? a.oldStartIdx - b.oldStartIdx : a.oldEndIdx - b.oldEndIdx,
  );
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    const overlaps =
      curr.oldStartIdx < prev.oldEndIdx ||
      (curr.oldStartIdx === prev.oldEndIdx &&
        (prev.oldStartIdx === prev.oldEndIdx || curr.oldStartIdx === curr.oldEndIdx));
    if (overlaps) {
      return {
        ok: false,
        reason: `Conflicting overlapping hunks at baseline line ${curr.oldStartIdx + 1} between proposals ${prev.proposalId} and ${curr.proposalId}`,
      };
    }
  }

  const { lines: baseLines, hadTrailingNewline } = splitBaselineTextLines(baselineText);
  const outLines: string[] = [];
  let cursor = 0;
  let lastTouchedAtEof = false;
  let lastAddedHadNoNewline = false;

  for (const edit of sorted) {
    while (cursor < edit.oldStartIdx) {
      outLines.push(baseLines[cursor]!);
      cursor += 1;
    }
    cursor = edit.oldEndIdx;
    for (const ln of edit.newLines) {
      outLines.push(ln);
    }
    lastTouchedAtEof = edit.touchesEof;
    lastAddedHadNoNewline = edit.noNewlineAtEof;
  }

  let copiedTail = false;
  while (cursor < baseLines.length) {
    outLines.push(baseLines[cursor]!);
    cursor += 1;
    copiedTail = true;
  }
  if (outLines.length === 0) {
    return { ok: true, content: '' };
  }
  const trailingNewline = copiedTail
    ? hadTrailingNewline
    : lastTouchedAtEof
      ? !lastAddedHadNoNewline
      : true;
  return {
    ok: true,
    content: `${outLines.join('\n')}${trailingNewline ? '\n' : ''}`,
  };
}

function computeTreeManifestSha256(treeFiles: ReadonlyMap<string, string> | Readonly<Record<string, string>>): string {
  const entries =
    treeFiles instanceof Map
      ? [...treeFiles.entries()]
      : Object.entries(treeFiles);
  const manifest = entries
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([relPath, content]) => [relPath, sha256Hex(content)] as const);
  return sha256Canonical(manifest);
}

interface CandidateTreeProposalInput {
  readonly proposalId: string;
  readonly scopeRef: string;
  readonly baselineHash: string;
  readonly unifiedDiff: string;
  readonly sourceDigest?: string | undefined;
}

async function reconstructMergedCandidateTree(params: {
  readonly proposals: readonly CandidateTreeProposalInput[];
  readonly baselineFiles: ReadonlyMap<string, string>;
  readonly repoRootDir?: string | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly treeFiles: Map<string, string>;
      readonly baselineUsed: Map<string, string>;
      readonly mergedTreeSha256: string;
      readonly mergedAstDiff: string;
      readonly primaryPathsByProposalId: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly reason: string; readonly conflict: boolean }
> {
  const baselineUsed = new Map<string, string>(params.baselineFiles);
  const treeFiles = new Map<string, string>(params.baselineFiles);
  const editsByTargetPath = new Map<
    string,
    {
      readonly baselineText: string;
      readonly sections: { readonly proposalId: string; readonly section: ParsedDiffSection; readonly edits: readonly SectionChangeEdit[] }[];
      hasCreation: boolean;
      hasDeletion: boolean;
    }
  >();
  const primaryPathsByProposalId = new Map<string, string>();
  const mergedDiffBlocks: string[] = [];

  for (const prop of params.proposals) {
    const parsed = parseStrictUnifiedDiffSections(prop.unifiedDiff);
    if (!parsed.ok || parsed.sections.length === 0) {
      return {
        ok: false,
        reason: parsed.ok
          ? `Proposal ${prop.proposalId} unifiedDiff contains no patch sections`
          : `Proposal ${prop.proposalId} unifiedDiff failed parsing: ${parsed.reason}`,
        conflict: true,
      };
    }

    let matchedPrimaryPath: string | null = null;
    for (const sec of parsed.sections) {
      const rawTarget = sec.newPath !== null && sec.newPath !== undefined ? sec.newPath : sec.oldPath;
      if (rawTarget === null || rawTarget === undefined) {
        return { ok: false, reason: `Proposal ${prop.proposalId} patch lacks file path`, conflict: true };
      }
      const normTargetRes = normalizeCandidateRelPathStrict(rawTarget);
      if (!normTargetRes.ok) {
        return {
          ok: false,
          reason: `Proposal ${prop.proposalId} touched unsafe path '${rawTarget}': ${normTargetRes.reason}`,
          conflict: false,
        };
      }
      const targetPath = normTargetRes.normalized;

      let normScopeTarget = prop.scopeRef;
      const normScopeRes = normalizeCandidateRelPathStrict(prop.scopeRef);
      if (normScopeRes.ok) {
        normScopeTarget = normScopeRes.normalized;
      }
      if (
        targetPath === normScopeTarget ||
        (parsed.sections.length === 1 && prop.scopeRef.includes(':') && matchedPrimaryPath === null)
      ) {
        matchedPrimaryPath = targetPath;
      }

      if (sec.oldPath === null) {
        if (baselineUsed.has(targetPath) || editsByTargetPath.has(targetPath)) {
          return {
            ok: false,
            reason: `Conflicting creation/modification of '${targetPath}' in proposal ${prop.proposalId}`,
            conflict: true,
          };
        }
        const extracted = validateAndExtractSectionChangeEdits('', sec, prop.proposalId);
        if (!extracted.ok) {
          return {
            ok: false,
            reason: `Failed to apply new-file hunk for '${targetPath}' in proposal ${prop.proposalId}: ${extracted.reason}`,
            conflict: true,
          };
        }
        editsByTargetPath.set(targetPath, {
          baselineText: '',
          sections: [{ proposalId: prop.proposalId, section: sec, edits: extracted.edits }],
          hasCreation: true,
          hasDeletion: false,
        });
        treeFiles.set(targetPath, extracted.content);
        if (matchedPrimaryPath === targetPath && prop.sourceDigest !== undefined) {
          if (sha256Hex(extracted.content) !== prop.sourceDigest) {
            return {
              ok: false,
              reason: `Reconstructed primary file '${targetPath}' SHA-256 does not match sourceDigest`,
              conflict: true,
            };
          }
        }
        continue;
      }

      const normOldRes = normalizeCandidateRelPathStrict(sec.oldPath ?? targetPath);
      if (!normOldRes.ok) {
        return {
          ok: false,
          reason: `Proposal ${prop.proposalId} has invalid oldPath: ${normOldRes.reason}`,
          conflict: false,
        };
      }
      const lookupPath = normOldRes.normalized;

      let baseText = baselineUsed.get(lookupPath);
      if (baseText === undefined && prop.scopeRef.includes(':')) {
        baseText = baselineUsed.get(prop.scopeRef);
      }
      if (baseText === undefined && params.repoRootDir !== undefined) {
        const diskOrGit = await readSafeNonProtectedRepoFileText(params.repoRootDir, lookupPath);
        if (diskOrGit !== null) {
          baseText = diskOrGit;
          baselineUsed.set(lookupPath, baseText);
        }
      }
      if (baseText === undefined) {
        return {
          ok: false,
          reason: `Missing authoritative baseline for '${lookupPath}' in proposal ${prop.proposalId}`,
          conflict: true,
        };
      }
      if (matchedPrimaryPath === targetPath && sha256Hex(baseText) !== prop.baselineHash) {
        return {
          ok: false,
          reason: `Authoritative baseline SHA-256 mismatch for '${targetPath}' in proposal ${prop.proposalId}`,
          conflict: true,
        };
      }

      const extracted = validateAndExtractSectionChangeEdits(baseText, sec, prop.proposalId);
      if (!extracted.ok) {
        return {
          ok: false,
          reason: `Patch hunk failed cleanly for '${targetPath}' in proposal ${prop.proposalId}: ${extracted.reason}`,
          conflict: true,
        };
      }
      if (matchedPrimaryPath === targetPath && prop.sourceDigest !== undefined) {
        if (sha256Hex(extracted.content) !== prop.sourceDigest) {
          return {
            ok: false,
            reason: `Reconstructed primary file '${targetPath}' SHA-256 does not match sourceDigest`,
            conflict: true,
          };
        }
      }

      const existingGroup = editsByTargetPath.get(targetPath);
      if (existingGroup !== undefined) {
        if (existingGroup.hasCreation || existingGroup.hasDeletion || sec.isDeletedFile || sec.newPath === null) {
          return {
            ok: false,
            reason: `Conflicting create/delete/modify on '${targetPath}' with proposal ${prop.proposalId}`,
            conflict: true,
          };
        }
        if (existingGroup.baselineText !== baseText) {
          return {
            ok: false,
            reason: `Proposals targeting '${targetPath}' disagree on baseline content`,
            conflict: true,
          };
        }
        existingGroup.sections.push({ proposalId: prop.proposalId, section: sec, edits: extracted.edits });
        const allEdits = existingGroup.sections.flatMap((s) => s.edits);
        const merged = mergeNonOverlappingBaselineEdits(baseText, allEdits);
        if (!merged.ok) {
          return { ok: false, reason: merged.reason, conflict: true };
        }
        treeFiles.set(targetPath, merged.content);
      } else {
        editsByTargetPath.set(targetPath, {
          baselineText: baseText,
          sections: [{ proposalId: prop.proposalId, section: sec, edits: extracted.edits }],
          hasCreation: false,
          hasDeletion: sec.isDeletedFile || sec.newPath === null,
        });
        if (sec.isDeletedFile || sec.newPath === null) {
          treeFiles.delete(targetPath);
        } else {
          treeFiles.set(targetPath, extracted.content);
        }
      }
    }

    if (matchedPrimaryPath !== null) {
      primaryPathsByProposalId.set(prop.proposalId, matchedPrimaryPath);
    }
  }

  for (const [relPath, group] of [...editsByTargetPath.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
    if (group.hasDeletion) {
      mergedDiffBlocks.push(
        [
          `diff --git a/${relPath} b/${relPath}`,
          'deleted file mode 100644',
          `--- a/${relPath}`,
          '+++ /dev/null',
          ...splitBaselineTextLines(group.baselineText).lines.map((l) => `-${l}`),
        ].join('\n'),
      );
      continue;
    }
    const finalContent = treeFiles.get(relPath) ?? '';
    const { lines: baseLines } = splitBaselineTextLines(group.baselineText);
    const { lines: candLines } = splitBaselineTextLines(finalContent);
    if (group.hasCreation) {
      mergedDiffBlocks.push(
        [
          `diff --git a/${relPath} b/${relPath}`,
          'new file mode 100644',
          '--- /dev/null',
          `+++ b/${relPath}`,
          `@@ -0,0 +1,${candLines.length} @@`,
          ...candLines.map((l) => `+${l}`),
        ].join('\n'),
      );
    } else if (group.sections.length === 1) {
      const propMatch = params.proposals.find((p) => p.proposalId === group.sections[0]!.proposalId);
      if (propMatch !== undefined && parseStrictUnifiedDiffSections(propMatch.unifiedDiff).ok) {
        // Keep exact original single-section hunks when unambiguous; fallback to full hunk if multi-section needed
        mergedDiffBlocks.push(
          [
            `diff --git a/${relPath} b/${relPath}`,
            `--- a/${relPath}`,
            `+++ b/${relPath}`,
            `@@ -${baseLines.length > 0 ? 1 : 0},${baseLines.length} +${candLines.length > 0 ? 1 : 0},${candLines.length} @@`,
            ...baseLines.map((l) => `-${l}`),
            ...candLines.map((l) => `+${l}`),
          ].join('\n'),
        );
      }
    } else {
      mergedDiffBlocks.push(
        [
          `diff --git a/${relPath} b/${relPath}`,
          `--- a/${relPath}`,
          `+++ b/${relPath}`,
          `@@ -${baseLines.length > 0 ? 1 : 0},${baseLines.length} +${candLines.length > 0 ? 1 : 0},${candLines.length} @@`,
          ...baseLines.map((l) => `-${l}`),
          ...candLines.map((l) => `+${l}`),
        ].join('\n'),
      );
    }
  }

  return {
    ok: true,
    treeFiles,
    baselineUsed,
    mergedTreeSha256: computeTreeManifestSha256(treeFiles),
    mergedAstDiff: mergedDiffBlocks.length > 0 ? `${mergedDiffBlocks.join('\n')}\n` : '',
    primaryPathsByProposalId,
  };
}

function rewriteRelativeTsExtensionsTransformer(): ts.TransformerFactory<ts.SourceFile> {
  return (context: ts.TransformationContext) => {
    return (sourceFile: ts.SourceFile): ts.SourceFile => {
      const visit = (node: ts.Node): ts.Node => {
        if (
          ts.isImportDeclaration(node) &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          (node.moduleSpecifier.text.startsWith('./') || node.moduleSpecifier.text.startsWith('../')) &&
          TS_SOURCE_EXT_REGEX.test(node.moduleSpecifier.text) &&
          !node.moduleSpecifier.text.toLowerCase().endsWith('.d.ts')
        ) {
          const rewritten = node.moduleSpecifier.text.replace(TS_SOURCE_EXT_REGEX, '.js');
          return ts.factory.updateImportDeclaration(
            node,
            node.modifiers,
            node.importClause,
            ts.factory.createStringLiteral(rewritten),
            node.attributes,
          );
        }
        if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          (node.moduleSpecifier.text.startsWith('./') || node.moduleSpecifier.text.startsWith('../')) &&
          TS_SOURCE_EXT_REGEX.test(node.moduleSpecifier.text) &&
          !node.moduleSpecifier.text.toLowerCase().endsWith('.d.ts')
        ) {
          const rewritten = node.moduleSpecifier.text.replace(TS_SOURCE_EXT_REGEX, '.js');
          return ts.factory.updateExportDeclaration(
            node,
            node.modifiers,
            node.isTypeOnly,
            node.exportClause,
            ts.factory.createStringLiteral(rewritten),
            node.attributes,
          );
        }
        return ts.visitEachChild(node, visit, context);
      };
      return ts.visitNode(sourceFile, visit) as ts.SourceFile;
    };
  };
}

function mapSourcePathToDistRelPath(relPath: string): string {
  if (TS_SOURCE_EXT_REGEX.test(relPath) && !relPath.toLowerCase().endsWith('.d.ts')) {
    return relPath.replace(TS_SOURCE_EXT_REGEX, '.js');
  }
  return relPath;
}

function transpileCandidateTreeToCommonJs(
  treeFiles: ReadonlyMap<string, string>,
):
  | {
      readonly ok: true;
      readonly distFiles: ReadonlyMap<string, string>;
      readonly expectedDistFiles: readonly (readonly [string, string])[];
    }
  | { readonly ok: false; readonly errors: readonly string[] } {
  const distFiles = new Map<string, string>();
  const errors: string[] = [];
  const transformer = rewriteRelativeTsExtensionsTransformer();

  for (const [relPath, content] of [...treeFiles.entries()].sort(([a], [b]) => compareCodeUnits(a, b))) {
    const lower = relPath.toLowerCase();
    if (lower.endsWith('.d.ts')) {
      continue;
    }
    if (TS_SOURCE_EXT_REGEX.test(lower)) {
      const transpiled = ts.transpileModule(content, {
        fileName: relPath,
        reportDiagnostics: true,
        transformers: { before: [transformer] },
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
          sourceMap: false,
        },
      });
      const diags = (transpiled.diagnostics ?? []).filter(
        (d) => d.category === ts.DiagnosticCategory.Error,
      );
      if (diags.length > 0) {
        for (const d of diags) {
          errors.push(`${relPath}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
        }
        continue;
      }
      distFiles.set(mapSourcePathToDistRelPath(relPath), transpiled.outputText);
    } else if (RUNTIME_COPY_EXT_REGEX.test(lower)) {
      distFiles.set(relPath, content);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  distFiles.set('package.json', JSON.stringify({ type: 'commonjs' }));

  const expectedDistFiles = [...distFiles.entries()]
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([p, text]) => [p, sha256Hex(text)] as const);

  return { ok: true, distFiles, expectedDistFiles };
}

async function fileExistsInRepoRoot(repoRootDir: string, relPosixPath: string): Promise<boolean> {
  if (!isSafeRepoRelativeFilePath(relPosixPath)) {
    return false;
  }
  try {
    const abs = resolve(repoRootDir, ...relPosixPath.split('/').filter((s) => s.length > 0 && s !== '.'));
    await lstat(abs);
    return true;
  } catch {
    return false;
  }
}

async function resolveEffectiveBaselineOverrides(params: {
  readonly repoRootDir: string;
  readonly scopes: readonly { readonly scopeRef: string; readonly baselineHash: string }[];
  readonly callerOverrides?: Readonly<Record<string, string>> | undefined;
  readonly portBaselineResolver?:
    | ((scopeRef: string, baselineHash: string) => Promise<string | undefined> | string | undefined)
    | undefined;
}): Promise<Readonly<Record<string, string>> | undefined> {
  const merged: Record<string, string> = { ...(params.callerOverrides ?? {}) };
  let added = params.callerOverrides !== undefined && Object.keys(params.callerOverrides).length > 0;

  for (const item of params.scopes) {
    const normScope = item.scopeRef.replaceAll('\\', '/').replace(/^\.\//, '');
    if (!isSafeRepoRelativeFilePath(normScope) || Object.hasOwn(merged, normScope)) {
      continue;
    }
    if (await fileExistsInRepoRoot(params.repoRootDir, normScope)) {
      continue;
    }
    let resolvedSource: string | undefined;
    if (params.portBaselineResolver !== undefined) {
      const fromPort = await params.portBaselineResolver(item.scopeRef, item.baselineHash);
      if (typeof fromPort === 'string' && sha256Hex(fromPort) === item.baselineHash) {
        resolvedSource = fromPort;
      }
    }
    if (resolvedSource === undefined) {
      const builtin = resolveTrustedBuiltinBaseline(item.scopeRef, item.baselineHash);
      if (builtin !== null) {
        resolvedSource = builtin.baselineSource;
      }
    }
    if (resolvedSource !== undefined) {
      merged[normScope] = resolvedSource;
      added = true;
    }
  }

  return added ? merged : undefined;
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
    candidateArtifactRef: row.candidate_artifact_ref,
    candidateArtifactSha256: row.candidate_artifact_sha256,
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

function parseCoveredProposalsJson(raw: unknown):
  | {
      readonly ok: true;
      readonly items: readonly CombinedRegressionCoveredProposal[];
      readonly byProposalId: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly reason: string } {
  if (!Array.isArray(raw) || raw.length < 2) {
    return {
      ok: false,
      reason: 'Combined regression attestation covered_proposals_json must contain at least 2 proposals',
    };
  }
  const items: CombinedRegressionCoveredProposal[] = [];
  const byProposalId = new Map<string, string>();
  for (const item of raw) {
    if (!isPlainRecord(item)) {
      return { ok: false, reason: 'Combined regression attestation contains non-object entry' };
    }
    const rawPropId = item['proposalId'];
    const rawCandHash = item['candidateHash'];
    if (
      typeof rawPropId !== 'string' ||
      !UUID_PATTERN.test(rawPropId) ||
      typeof rawCandHash !== 'string' ||
      !SHA256_HEX_PATTERN.test(rawCandHash.toLowerCase())
    ) {
      return {
        ok: false,
        reason: 'Combined regression attestation contains invalid proposalId or candidateHash',
      };
    }
    const normId = systemChangeProposalId(rawPropId);
    const keyLower = normId.toLowerCase();
    const hashLower = rawCandHash.toLowerCase();
    const prev = byProposalId.get(keyLower);
    if (prev !== undefined) {
      return {
        ok: false,
        reason: `Combined regression attestation contains duplicate proposalId '${normId}'`,
      };
    }
    byProposalId.set(keyLower, hashLower);
    items.push({ proposalId: normId, candidateHash: hashLower });
  }
  return { ok: true, items, byProposalId };
}

function parseScopeBaselinesJson(raw: unknown): Readonly<Record<string, string>> {
  const rec = parseJsonRecord(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec).sort(([a], [b]) => compareCodeUnits(a, b))) {
    if (typeof v === 'string' && SHA256_HEX_PATTERN.test(v)) {
      out[k] = v;
    }
  }
  return out;
}

function mapCombinedRegressionAttestationRow(
  row: RawCombinedRegressionAttestationRow,
): CombinedRegressionAttestationView {
  if (row.network_mode !== 'none' || row.prod_creds_present !== false || !row.firewall_passed) {
    throw new OpcError(
      'FORBIDDEN',
      'Combined regression attestation violates sandbox isolation or firewall invariants',
      { attestationId: row.id },
    );
  }
  const parsedCovered = parseCoveredProposalsJson(row.covered_proposals_json);
  if (!parsedCovered.ok) {
    throw new OpcError('VALIDATION_ERROR', parsedCovered.reason, { attestationId: row.id });
  }
  const sampleSize = parseSafeIntColumn(row.sample_size, 'combined_regression_attestation.sample_size');
  const observedPasses = parseSafeIntColumn(
    row.observed_passes,
    'combined_regression_attestation.observed_passes',
  );
  const unknownCount = parseSafeIntColumn(
    row.unknown_count,
    'combined_regression_attestation.unknown_count',
  );
  if (
    row.verdict !== 'PASS' ||
    sampleSize <= 0 ||
    observedPasses !== sampleSize ||
    unknownCount !== 0
  ) {
    throw new OpcError(
      'FORBIDDEN',
      'Combined regression attestation row failed strict PASS conservation check',
      { attestationId: row.id },
    );
  }
  return {
    attestationId: row.id,
    companyId: companyId(row.company_id),
    mutexGroup: row.mutex_group,
    coveredProposals: parsedCovered.items,
    scopeBaselines: parseScopeBaselinesJson(row.scope_baselines_json),
    mergedTreeSha256: row.merged_tree_sha256,
    sandboxImageDigest: row.sandbox_image_digest,
    networkMode: 'none',
    prodCredsPresent: false,
    firewallPassed: true,
    sampleSize,
    observedPasses,
    unknownCount: 0,
    verdict: 'PASS',
    ciReceiptDigest: row.ci_receipt_digest,
    verifierPrincipalId: principalId(row.verifier_principal_id),
    attestationDigest: row.attestation_digest,
    recordedAtIso: parseTimestampColumn(row.recorded_at, 'combined_regression_attestation.recorded_at').iso,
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
    if (deniedAuditEntry !== null && !wasDeniedAuditRecorded(error)) {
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

/**
 * Verifies inside a PostgreSQL transaction that a persisted `opc.combined_regression_attestation`
 * record exists for `(companyId, mutexGroup, attestationId)`, passed sandbox isolation & firewall checks
 * with `verdict = 'PASS'` and zero unknowns (`observedPasses === sampleSize > 0`), was verified by a
 * non-agent principal, and cryptographically covers every `(proposalId, candidateHash)` in `requiredProposals`.
 */
export async function verifyCombinedRegressionAttestationInTx(
  client: PoolClient,
  targetCompanyId: CompanyId,
  mutexGroup: string,
  attestationId: string | undefined,
  requiredProposals: readonly {
    readonly proposalId: SystemChangeProposalId | string;
    readonly candidateHash: string | null | undefined;
  }[],
): Promise<VerifyCombinedRegressionAttestationResult> {
  if (typeof mutexGroup !== 'string' || mutexGroup.trim().length === 0) {
    return { valid: false, reason: 'mutexGroup must be non-empty for combined regression verification' };
  }
  if (attestationId === undefined || attestationId.trim().length === 0) {
    return {
      valid: false,
      reason: `Overlapping active canary rollout in mutexGroup "${mutexGroup}" requires a valid combinedRegressionAttestationId`,
    };
  }
  const trimmedAttId = attestationId.trim();
  if (!UUID_PATTERN.test(trimmedAttId)) {
    return { valid: false, reason: 'combinedRegressionAttestationId must be a valid UUID' };
  }

  const requiredMap = new Map<string, string>();
  for (const req of requiredProposals) {
    const rawPropId = typeof req.proposalId === 'string' ? req.proposalId.trim() : '';
    if (!UUID_PATTERN.test(rawPropId)) {
      return { valid: false, reason: `Invalid proposalId in requiredProposals: ${String(req.proposalId)}` };
    }
    const reqHash = typeof req.candidateHash === 'string' ? req.candidateHash.toLowerCase() : '';
    if (!SHA256_HEX_PATTERN.test(reqHash)) {
      return {
        valid: false,
        reason: `Proposal ${rawPropId} lacks a valid candidateHash for combined regression verification`,
      };
    }
    const keyLower = rawPropId.toLowerCase();
    const existingHash = requiredMap.get(keyLower);
    if (existingHash !== undefined && existingHash !== reqHash) {
      return {
        valid: false,
        reason: `Conflicting candidateHash entries required for proposal ${rawPropId}`,
      };
    }
    requiredMap.set(keyLower, reqHash);
  }
  if (requiredMap.size < 2) {
    return {
      valid: false,
      reason: 'Combined regression attestation verification requires at least 2 distinct proposals',
    };
  }

  const res = await client.query<
    RawCombinedRegressionAttestationRow & { readonly verifier_kind: string }
  >(
    `SELECT cra.id, cra.company_id, cra.mutex_group, cra.covered_proposals_json, cra.scope_baselines_json,
            cra.merged_tree_sha256,
            cra.sandbox_image_digest, cra.network_mode, cra.prod_creds_present, cra.firewall_passed,
            cra.sample_size, cra.observed_passes, cra.unknown_count, cra.verdict, cra.ci_receipt_digest,
            cra.verifier_principal_id, cra.attestation_digest, cra.recorded_at,
            p.kind AS verifier_kind
     FROM opc.combined_regression_attestation cra
     JOIN opc.principal p
       ON p.company_id = cra.company_id
      AND p.id = cra.verifier_principal_id
     WHERE cra.company_id = $1
       AND cra.id = $2`,
    [targetCompanyId, trimmedAttId],
  );
  const row = res.rows[0];
  if (row === undefined) {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} not found in company`,
    };
  }
  if (row.verifier_kind === 'agent') {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} verifier cannot be kind agent`,
    };
  }
  if (row.mutex_group !== mutexGroup) {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} mutex_group "${row.mutex_group}" does not match "${mutexGroup}"`,
    };
  }
  if (row.network_mode !== 'none' || row.prod_creds_present !== false || !row.firewall_passed) {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} violated sandbox isolation or firewall invariants`,
    };
  }
  const sampleSize = parseSafeIntColumn(row.sample_size, 'combined_regression_attestation.sample_size');
  const observedPasses = parseSafeIntColumn(
    row.observed_passes,
    'combined_regression_attestation.observed_passes',
  );
  const unknownCount = parseSafeIntColumn(
    row.unknown_count,
    'combined_regression_attestation.unknown_count',
  );
  if (
    row.verdict !== 'PASS' ||
    unknownCount !== 0 ||
    sampleSize <= 0 ||
    observedPasses !== sampleSize
  ) {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} failed strict PASS conservation (verdict=${row.verdict}, sampleSize=${sampleSize}, observedPasses=${observedPasses}, unknownCount=${unknownCount})`,
    };
  }
  if (!SHA256_HEX_PATTERN.test(row.ci_receipt_digest) || !SHA256_HEX_PATTERN.test(row.attestation_digest)) {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} has invalid cryptographic digest(s)`,
    };
  }

  const parsedCovered = parseCoveredProposalsJson(row.covered_proposals_json);
  if (!parsedCovered.ok) {
    return { valid: false, reason: parsedCovered.reason };
  }

  const missingOrStale: string[] = [];
  for (const [reqProposalId, reqCandidateHash] of requiredMap.entries()) {
    const coveredHash = parsedCovered.byProposalId.get(reqProposalId);
    if (coveredHash === undefined || coveredHash !== reqCandidateHash) {
      missingOrStale.push(reqProposalId);
    }
  }
  if (missingOrStale.length > 0) {
    return {
      valid: false,
      reason: `Combined regression attestation ${trimmedAttId} is stale or partial and does not cover required proposals (${missingOrStale.join(', ')})`,
    };
  }

  return { valid: true };
}

function mergeUniqueStrings(
  ...arrays: (readonly string[] | undefined)[]
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const arr of arrays) {
    if (arr === undefined) {
      continue;
    }
    for (const item of arr) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function mergeAstViolations(
  a: readonly AstViolation[],
  b: readonly AstViolation[],
): readonly AstViolation[] {
  const merged: AstViolation[] = [];
  const seen = new Set<string>();
  for (const item of [...a, ...b]) {
    const key = `${item.path ?? ''}\0${item.line}\0${item.rule}\0${item.snippet}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

async function evaluateProposalFirewallInTx(
  client: PoolClient,
  row: RawSystemChangeProposalRow,
  params: {
    readonly unifiedDiff: string;
    readonly selfReportedDomains?: readonly string[] | undefined;
    readonly extraTouchedPaths?: readonly string[] | undefined;
    readonly lineageTargetRefs?: readonly string[] | undefined;
    readonly targetCandidateHash: string | null;
    readonly combinedRegressionAttestationId?: string | undefined;
    readonly precomputedAstResult: CandidateTreeImportFirewallResult;
  },
): Promise<{
  readonly firewallDecision: SystemPatchFirewallDecision;
  readonly astResult: CandidateTreeImportFirewallResult;
  readonly impactedRefs: readonly string[];
  readonly lineageComplete: boolean;
  readonly dependencyClosureHash: string;
  readonly overlappingMutexRolloutCount: number;
  readonly combinedRegressionVerified: boolean;
  readonly combinedRegressionReason?: string | undefined;
}> {
  let overlappingMutexRolloutCount = 0;
  let combinedRegressionPassed = false;
  let combinedRegressionReason: string | undefined;

  if (row.mutex_group !== null) {
    const mutexRes = await client.query<{
      readonly proposal_id: string;
      readonly candidate_hash: string | null;
    }>(
      `SELECT c.proposal_id, p.candidate_hash
       FROM opc.canary_rollout_state c
       JOIN opc.system_change_proposal p
         ON p.company_id = c.company_id
        AND p.id = c.proposal_id
       WHERE c.company_id = $1
         AND c.mutex_group = $2
         AND c.proposal_id <> $3
         AND c.status IN ('CANARY_ACTIVE', 'EXPANDING', 'HALTED_MIGRATION')
       ORDER BY c.proposal_id ASC`,
      [row.company_id, row.mutex_group, row.id],
    );
    overlappingMutexRolloutCount = mutexRes.rows.length;
    if (overlappingMutexRolloutCount > 0) {
      const verifyAtt = await verifyCombinedRegressionAttestationInTx(
        client,
        companyId(row.company_id),
        row.mutex_group,
        params.combinedRegressionAttestationId,
        [
          { proposalId: row.id, candidateHash: params.targetCandidateHash },
          ...mutexRes.rows.map((r) => ({
            proposalId: r.proposal_id,
            candidateHash: r.candidate_hash,
          })),
        ],
      );
      combinedRegressionPassed = verifyAtt.valid;
      combinedRegressionReason = verifyAtt.reason;
    }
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

  const combinedSeedPaths = mergeUniqueStrings(
    prelim.touchedPaths,
    params.precomputedAstResult.touchedPaths,
  );

  const closure = await computeReverseLineageClosureInTx(
    client,
    companyId(row.company_id),
    row.scope_ref,
    callerLineageRefs,
    DEFAULT_MAX_LINEAGE_NODES,
    combinedSeedPaths,
  );

  const combinedLineageTargetRefs = [
    ...new Set([row.scope_ref, ...callerLineageRefs, ...closure.impactedRefs]),
  ];

  const domainDecision = inspectSystemPatchFirewallAndAst({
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
    combinedRegressionPassed,
  });

  const mergedViolatedDomains = [
    ...new Set([
      ...domainDecision.violatedDomains,
      ...params.precomputedAstResult.violatedDomains,
    ]),
  ].sort(compareCodeUnits);

  const mergedAstViolations = mergeAstViolations(
    domainDecision.astViolations,
    params.precomputedAstResult.astViolations,
  );

  const mergedReasons = mergeUniqueStrings(
    domainDecision.reasons,
    params.precomputedAstResult.reasons,
    overlappingMutexRolloutCount > 0 && !combinedRegressionPassed && combinedRegressionReason !== undefined
      ? [combinedRegressionReason]
      : undefined,
  );

  const allowed =
    domainDecision.allowed &&
    params.precomputedAstResult.firewallPassed &&
    (overlappingMutexRolloutCount === 0 || combinedRegressionPassed);

  const firewallDecision: SystemPatchFirewallDecision = {
    allowed,
    code: allowed ? 'OK' : 'FORBIDDEN',
    touchedPaths: mergeUniqueStrings(
      domainDecision.touchedPaths,
      params.precomputedAstResult.touchedPaths,
    ),
    violatedDomains: mergedViolatedDomains,
    astViolations: mergedAstViolations,
    coupledPairsTriggered: domainDecision.coupledPairsTriggered,
    reasons: mergedReasons,
  };

  return {
    firewallDecision,
    astResult: params.precomputedAstResult,
    impactedRefs: closure.impactedRefs,
    lineageComplete: closure.lineageComplete,
    dependencyClosureHash: closure.dependencyClosureHash,
    overlappingMutexRolloutCount,
    combinedRegressionVerified: combinedRegressionPassed,
    ...(combinedRegressionReason !== undefined ? { combinedRegressionReason } : {}),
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
export const RESERVED_CI_INPUT_FILES: ReadonlySet<string> = new Set([
  'verify.py',
  'regression_tests.py',
  'verify_ts.mjs',
  'regression_tests.mjs',
  'candidate_dist',
  'candidate_tree',
  'regression_suites',
  'baseline_source.txt',
  'patch.diff',
  'ci_spec.json',
  'source.txt',
  'candidate_source.txt',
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
    const normalized = rawKey
      .replaceAll('\\', '/')
      .replace(/^(?:\.\/|\/)+/, '')
      .toLowerCase();
    const segments = normalized.split('/');
    const hasReservedSegment = segments.some(
      (seg) => seg === '..' || reservedLowerKeys.has(seg) || PROTOTYPE_KEY_SET.has(seg),
    );
    if (
      hasReservedSegment ||
      reservedLowerKeys.has(normalized) ||
      PROTOTYPE_KEY_SET.has(normalized)
    ) {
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

  const resolveStagingBaseline = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<string | undefined> => {
    if (options.resolveBaselineSource !== undefined) {
      const custom = await options.resolveBaselineSource(scopeRef, baselineHash);
      if (custom !== undefined && sha256Hex(custom) === baselineHash) {
        return custom;
      }
      return undefined;
    }
    return resolveTrustedBuiltinBaseline(scopeRef, baselineHash)?.baselineSource;
  };

  return {
    ...(options.sandboxRunner !== undefined ? { sandboxRunner: options.sandboxRunner } : {}),
    resolveBaselineSource: resolveStagingBaseline,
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
      if (inputFiles['baseline_source.txt'] === undefined) {
        const baselineText = await resolveStagingBaseline(req.scopeRef, req.baselineHash);
        if (baselineText !== undefined) {
          inputFiles['baseline_source.txt'] = baselineText;
        }
      }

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
          finding: req.finding ?? null,
          targetMetrics: req.targetMetrics ?? {},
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
        'candidate_source.txt',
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
        'candidate_source.txt',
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

interface ResolvedVerifierBaseline {
  readonly baselineSource: string;
  readonly language: 'ts' | 'py';
  readonly suiteCode: string;
  readonly entryModuleName?: string | undefined;
  readonly baselineFiles: Readonly<Record<string, string>>;
}

function buildSafeCombinedCiRunId(mutexGroup: string): string {
  const slug = mutexGroup.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'mutex';
  return `ci_comb_${slug}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/**
 * Creates a clean-sandbox `StagingCiVerificationPort` backed by `SandboxRunnerPort`
 * (`node:22-alpine` for TypeScript/JS, `python:3.11-alpine` for Python, `networkMode: 'none'`, zero production secrets).
 */
export function createDockerStagingCiVerifier(
  options: CreateDockerStagingCiVerifierOptions,
): StagingCiVerificationPort {
  const defaultImage = options.defaultImage?.trim() || DEFAULT_STAGING_SANDBOX_IMAGE;
  const tsSandboxImage = options.tsSandboxImage?.trim() || DEFAULT_TS_SANDBOX_IMAGE;
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? assertPositiveSafeInt(options.defaultTimeoutMs, 'defaultTimeoutMs')
      : DEFAULT_CI_TIMEOUT_MS;

  const resolveBaselineSource = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<string | undefined> => {
    if (options.resolveBaselineAndSuite !== undefined) {
      const resolved = await options.resolveBaselineAndSuite(scopeRef, baselineHash);
      if (
        resolved !== null &&
        typeof resolved.baselineSource === 'string' &&
        sha256Hex(resolved.baselineSource) === baselineHash
      ) {
        return resolved.baselineSource;
      }
      return undefined;
    }
    return resolveTrustedBuiltinBaseline(scopeRef, baselineHash)?.baselineSource;
  };

  const resolveBaselineAndSuiteUnified = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<ResolvedVerifierBaseline> => {
    if (options.resolveBaselineAndSuite !== undefined) {
      const custom = await options.resolveBaselineAndSuite(scopeRef, baselineHash);
      if (custom === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `No authoritative baseline or verifier-owned regression suite registered for scope '${scopeRef}'`,
          { scopeRef, baselineHash },
        );
      }
      if (typeof custom !== 'object' || typeof custom.baselineSource !== 'string') {
        throw new OpcError(
          'VALIDATION_ERROR',
          'resolveBaselineAndSuite must return baselineSource and a verifier-owned regression suite',
          { scopeRef },
        );
      }
      if (sha256Hex(custom.baselineSource) !== baselineHash) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Verifier baselineSource SHA-256 does not match proposal baselineHash',
          {
            scopeRef,
            expectedBaselineHash: baselineHash,
            actualBaselineHash: sha256Hex(custom.baselineSource),
          },
        );
      }
      const language: 'ts' | 'py' =
        custom.language !== undefined
          ? custom.language
          : typeof custom.regressionTestsMjs === 'string' && custom.regressionTestsMjs.trim().length > 0
            ? 'ts'
            : typeof custom.regressionTestsPy === 'string' && custom.regressionTestsPy.trim().length > 0
              ? 'py'
              : scopeRef.trim().toLowerCase().endsWith('.py')
                ? 'py'
                : 'ts';
      const suiteCode = language === 'ts' ? custom.regressionTestsMjs : custom.regressionTestsPy;
      if (typeof suiteCode !== 'string' || suiteCode.trim().length === 0) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `resolveBaselineAndSuite must return non-empty ${language === 'ts' ? 'regressionTestsMjs' : 'regressionTestsPy'} for scope '${scopeRef}'`,
          { scopeRef, language },
        );
      }
      return {
        baselineSource: custom.baselineSource,
        language,
        suiteCode,
        ...(custom.entryModuleName !== undefined ? { entryModuleName: custom.entryModuleName } : {}),
        baselineFiles: custom.baselineFiles ?? {},
      };
    }

    const builtin = resolveTrustedBuiltinBaseline(scopeRef, baselineHash);
    if (builtin === null) {
      throw new OpcError(
        'CONFLICT_CAS',
        'CI verifier cannot verify candidate: baselineHash does not match trusted built-in baseline and resolveBaselineAndSuite is omitted',
        { scopeRef, baselineHash },
      );
    }
    return {
      baselineSource: builtin.baselineSource,
      language: builtin.language,
      suiteCode:
        builtin.language === 'ts' ? builtin.regressionTestsMjs! : builtin.regressionTestsPy!,
      entryModuleName: builtin.entryModuleName,
      baselineFiles: {},
    };
  };

  const executeCiSandboxContainer = async (params: {
    readonly runId: string;
    readonly image: string;
    readonly command: readonly string[];
    readonly inputFiles: Readonly<Record<string, string | Uint8Array>>;
    readonly outputFilePaths: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly timeoutMs: number;
    readonly minRequiredSamples: number;
    readonly imageDigestHint?: string | undefined;
  }): Promise<StagingCiVerificationResult> => {
    const effectiveImageDigest = await resolveSandboxImageDigest(
      options.sandboxRunner,
      params.image,
      options.sandboxImageDigest ?? params.imageDigestHint,
    );

    let sandboxRes;
    try {
      sandboxRes = await options.sandboxRunner.run({
        runId: params.runId,
        image: params.image,
        command: params.command,
        inputFiles: params.inputFiles,
        outputFilePaths: params.outputFilePaths,
        env: params.env,
        networkMode: 'none',
        timeoutMs: params.timeoutMs,
      });
    } catch (error: unknown) {
      if (error instanceof OpcError && error.code === 'UNKNOWN_EXTERNAL_EFFECT') {
        return {
          sampleSize: params.minRequiredSamples,
          observedPasses: 0,
          unknownCount: params.minRequiredSamples,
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
        sampleSize: params.minRequiredSamples,
        observedPasses: 0,
        unknownCount: params.minRequiredSamples,
        verdict: 'UNKNOWN',
        networkMode: 'none',
        prodCredsPresent: false,
        sandboxImageDigest: effectiveImageDigest,
        logs: sandboxRes.timedOut
          ? `CI sandbox timed out after ${params.timeoutMs}ms`
          : 'CI sandbox exited without status code',
      };
    }

    const rawCiJson = sandboxRes.outputs['ci_result.json'];
    if (rawCiJson === undefined) {
      if (sandboxRes.exitCode !== 0) {
        return {
          sampleSize: params.minRequiredSamples,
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
        sampleSize: params.minRequiredSamples,
        observedPasses: 0,
        unknownCount: params.minRequiredSamples,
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
        sampleSize: params.minRequiredSamples,
        observedPasses: 0,
        unknownCount: params.minRequiredSamples,
        verdict: 'UNKNOWN',
        networkMode: 'none',
        prodCredsPresent: false,
        sandboxImageDigest: effectiveImageDigest,
        logs: 'CI sandbox emitted malformed /output/ci_result.json',
      };
    }

    if (!isPlainRecord(parsed)) {
      return {
        sampleSize: params.minRequiredSamples,
        observedPasses: 0,
        unknownCount: params.minRequiredSamples,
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
    const parsedVerdict = assertValidEnum<EvaluationVerdict>(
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

    if (sandboxRes.exitCode !== 0 && parsedVerdict === 'PASS') {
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

    const strictPass =
      parsedVerdict === 'PASS' &&
      networkMode === 'none' &&
      prodCredsPresent === false &&
      sampleSize >= params.minRequiredSamples &&
      sampleSize > 0 &&
      unknownCount === 0 &&
      observedPasses === sampleSize;

    const finalVerdict: EvaluationVerdict = strictPass
      ? 'PASS'
      : unknownCount > 0 || parsedVerdict === 'UNKNOWN'
        ? 'UNKNOWN'
        : 'FAIL';

    return {
      sampleSize,
      observedPasses,
      unknownCount,
      verdict: finalVerdict,
      networkMode,
      prodCredsPresent,
      sandboxImageDigest: effectiveImageDigest,
      logs,
    };
  };

  return {
    sandboxRunner: options.sandboxRunner,
    ...(options.artifactStore !== undefined ? { artifactStore: options.artifactStore } : {}),
    resolveBaselineSource,
    ...(options.resolveBaselineAndSuite !== undefined
      ? { resolveBaselineAndSuite: options.resolveBaselineAndSuite }
      : {}),

    async verifyCandidateInSandbox(
      req: StagingCiVerificationRequest,
    ): Promise<StagingCiVerificationResult> {
      if (req.networkMode !== 'none') {
        throw new OpcError('FORBIDDEN', 'CI sandbox strictly enforces networkMode="none"', {
          networkMode: req.networkMode,
        });
      }
      assertNetworkModeNoneOnTask(req.task);
      if (req.task?.command !== undefined) {
        throw new OpcError(
          'FORBIDDEN',
          'Caller command override is forbidden in clean CI verification',
        );
      }
      assertNoReservedSandboxInputFiles(
        req.task?.inputFiles,
        RESERVED_CI_INPUT_FILES,
        'ciVerification.inputFiles',
      );

      const safeEnv = assertSafeCodingEnv({
        ...assertSafeCodingEnv(req.env),
        ...assertSafeCodingEnv(req.task?.env),
      });

      const resolvedSuite = await resolveBaselineAndSuiteUnified(req.scopeRef, req.baselineHash);
      const image =
        req.task?.image?.trim() ||
        (resolvedSuite.language === 'ts' ? tsSandboxImage : defaultImage);
      const timeoutMs = req.task?.timeoutMs ?? defaultTimeoutMs;
      const minRequiredSamples =
        req.task?.minRequiredSamples !== undefined
          ? assertPositiveSafeInt(req.task.minRequiredSamples, 'minRequiredSamples')
          : 1;

      const normScopeRes = normalizeCandidateRelPathStrict(req.scopeRef);
      const seedScopeKey = normScopeRes.ok ? normScopeRes.normalized : req.scopeRef;

      const baselineMap = new Map<string, string>();
      if (req.baselineFileOverrides !== undefined) {
        for (const rawKey of Object.getOwnPropertyNames(req.baselineFileOverrides)) {
          const val = req.baselineFileOverrides[rawKey];
          if (typeof val !== 'string') {
            continue;
          }
          const normKey = normalizeCandidateRelPathStrict(rawKey);
          if (normKey.ok && !isProtectedRepoPath(normKey.normalized) && normKey.normalized !== seedScopeKey) {
            baselineMap.set(normKey.normalized, val);
          }
        }
      }
      for (const [depRel, depContent] of Object.entries(resolvedSuite.baselineFiles)) {
        const normDep = normalizeCandidateRelPathStrict(depRel);
        if (normDep.ok && !isProtectedRepoPath(normDep.normalized) && normDep.normalized !== seedScopeKey) {
          baselineMap.set(normDep.normalized, depContent);
        }
      }
      baselineMap.set(seedScopeKey, resolvedSuite.baselineSource);
      if (seedScopeKey !== req.scopeRef) {
        baselineMap.set(req.scopeRef, resolvedSuite.baselineSource);
      }

      const treeRes = await reconstructMergedCandidateTree({
        proposals: [
          {
            proposalId: req.proposalId,
            scopeRef: req.scopeRef,
            baselineHash: req.baselineHash,
            unifiedDiff: req.unifiedDiff,
            sourceDigest: req.sourceDigest,
          },
        ],
        baselineFiles: baselineMap,
        ...(options.repoRootDir !== undefined ? { repoRootDir: options.repoRootDir } : {}),
      });

      const effectiveImageDigest = await resolveSandboxImageDigest(
        options.sandboxRunner,
        image,
        options.sandboxImageDigest ?? req.sandboxImageDigest,
      );

      if (!treeRes.ok) {
        return {
          sampleSize: minRequiredSamples,
          observedPasses: 0,
          unknownCount: 0,
          verdict: 'FAIL',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: effectiveImageDigest,
          logs: treeRes.reason,
        };
      }

      const primaryCandRelPath =
        treeRes.primaryPathsByProposalId.get(req.proposalId) ??
        (treeRes.treeFiles.has(seedScopeKey) ? seedScopeKey : undefined);
      if (primaryCandRelPath === undefined || !treeRes.treeFiles.has(primaryCandRelPath)) {
        return {
          sampleSize: minRequiredSamples,
          observedPasses: 0,
          unknownCount: 0,
          verdict: 'FAIL',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: effectiveImageDigest,
          logs: `Reconstructed candidate tree is missing primary target '${seedScopeKey}'`,
        };
      }

      const inputFiles: Record<string, string | Uint8Array> = {
        ...(req.task?.inputFiles ?? {}),
        'baseline_source.txt': resolvedSuite.baselineSource,
        'patch.diff': req.unifiedDiff,
      };
      let command: readonly string[];

      if (resolvedSuite.language === 'ts') {
        const transpiled = transpileCandidateTreeToCommonJs(treeRes.treeFiles);
        if (!transpiled.ok) {
          return {
            sampleSize: minRequiredSamples,
            observedPasses: 0,
            unknownCount: 0,
            verdict: 'FAIL',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: effectiveImageDigest,
            logs: `TypeScript compilation errors: ${transpiled.errors.join('; ')}`,
          };
        }
        const entryDistRel = mapSourcePathToDistRelPath(primaryCandRelPath);
        if (!transpiled.distFiles.has(entryDistRel)) {
          return {
            sampleSize: minRequiredSamples,
            observedPasses: 0,
            unknownCount: 0,
            verdict: 'FAIL',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: effectiveImageDigest,
            logs: `Transpiled candidate bundle is missing entry module '${entryDistRel}'`,
          };
        }
        for (const [distRel, distText] of transpiled.distFiles) {
          inputFiles[`candidate_dist/${distRel}`] = distText;
        }
        inputFiles['verify_ts.mjs'] = DEFAULT_TS_CI_VERIFIER_SCRIPT;
        inputFiles['regression_tests.mjs'] = resolvedSuite.suiteCode;
        inputFiles['ci_spec.json'] = JSON.stringify(
          {
            proposalId: req.proposalId,
            scopeRef: req.scopeRef,
            baselineHash: req.baselineHash,
            candidateHash: req.candidateHash,
            diffDigest: req.diffDigest,
            sourceDigest: req.sourceDigest,
            dependenciesLockDigest: req.dependenciesLockDigest,
            minRequiredSamples,
            entryDistRel,
            expectedDistFiles: transpiled.expectedDistFiles,
          },
          null,
          2,
        );
        command = ['node', '/input/verify_ts.mjs'];
      } else {
        for (const [treeRel, treeText] of treeRes.treeFiles) {
          if (normScopeRes.ok || treeRel !== req.scopeRef) {
            inputFiles[`candidate_tree/${treeRel}`] = treeText;
          }
        }
        inputFiles['verify.py'] = DEFAULT_CI_VERIFIER_SCRIPT;
        inputFiles['regression_tests.py'] = resolvedSuite.suiteCode;
        inputFiles['ci_spec.json'] = JSON.stringify(
          {
            proposalId: req.proposalId,
            scopeRef: req.scopeRef,
            baselineHash: req.baselineHash,
            candidateHash: req.candidateHash,
            diffDigest: req.diffDigest,
            sourceDigest: req.sourceDigest,
            dependenciesLockDigest: req.dependenciesLockDigest,
            minRequiredSamples,
            entryRelPath: primaryCandRelPath,
            ...(resolvedSuite.entryModuleName !== undefined
              ? { entryModuleName: resolvedSuite.entryModuleName }
              : {}),
          },
          null,
          2,
        );
        command = ['python3', '/input/verify.py'];
      }

      const outputFilePaths = [
        ...new Set(['ci_result.json', ...(req.task?.outputFilePaths ?? [])]),
      ];

      return await executeCiSandboxContainer({
        runId: buildSafeCiRunId(req.proposalId),
        image,
        command,
        inputFiles,
        outputFilePaths,
        env: safeEnv,
        timeoutMs,
        minRequiredSamples,
        imageDigestHint: req.sandboxImageDigest,
      });
    },

    async verifyCombinedTree(
      req: CombinedTreeCiVerificationRequest,
    ): Promise<StagingCiVerificationResult> {
      if (req.networkMode !== 'none') {
        throw new OpcError('FORBIDDEN', 'Combined CI sandbox strictly enforces networkMode="none"', {
          networkMode: req.networkMode,
        });
      }
      if (!Array.isArray(req.proposals) || req.proposals.length < 2) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'verifyCombinedTree requires at least 2 proposals',
        );
      }
      const safeEnv = assertSafeCodingEnv(req.env);
      const minRequiredSamples = assertPositiveSafeInt(
        req.minRequiredSamples,
        'minRequiredSamples',
      );
      const timeoutMs =
        req.timeoutMs !== undefined
          ? assertPositiveSafeInt(req.timeoutMs, 'timeoutMs')
          : defaultTimeoutMs;

      const actualTreeSha = computeTreeManifestSha256(req.mergedTreeFiles);
      if (actualTreeSha !== req.mergedTreeSha256) {
        throw new OpcError(
          'CONFLICT_CAS',
          'Combined regression mergedTreeFiles digest mismatch against mergedTreeSha256',
          {
            expectedMergedTreeSha256: req.mergedTreeSha256,
            actualMergedTreeSha256: actualTreeSha,
          },
        );
      }

      const effectiveTree = new Map<string, string>();
      for (const [relPath, text] of Object.entries(req.baselineFiles)) {
        const norm = normalizeCandidateRelPathStrict(relPath);
        if (norm.ok && !isProtectedRepoPath(norm.normalized)) {
          effectiveTree.set(norm.normalized, text);
        }
      }

      interface CombinedSuiteTarget {
        readonly scopeRef: string;
        readonly language: 'ts' | 'py';
        readonly suiteCode: string;
        readonly candidateRelPath: string;
      }

      const targets: CombinedSuiteTarget[] = [];
      for (const prop of req.proposals) {
        const resolvedSuite = await resolveBaselineAndSuiteUnified(prop.scopeRef, prop.baselineHash);
        for (const [depRel, depText] of Object.entries(resolvedSuite.baselineFiles)) {
          const normDep = normalizeCandidateRelPathStrict(depRel);
          if (normDep.ok && !isProtectedRepoPath(normDep.normalized) && !effectiveTree.has(normDep.normalized)) {
            effectiveTree.set(normDep.normalized, depText);
          }
        }
        const parsedSections = parseStrictUnifiedDiffSections(prop.unifiedDiff);
        let entryRelPath: string | undefined;
        const normScopeRes = normalizeCandidateRelPathStrict(prop.scopeRef);
        if (normScopeRes.ok && Object.hasOwn(req.mergedTreeFiles, normScopeRes.normalized)) {
          entryRelPath = normScopeRes.normalized;
        } else if (parsedSections.ok && parsedSections.sections.length > 0) {
          for (const sec of parsedSections.sections) {
            const rawCand = sec.newPath ?? sec.oldPath;
            if (typeof rawCand === 'string') {
              const normCand = normalizeCandidateRelPathStrict(rawCand);
              if (normCand.ok && Object.hasOwn(req.mergedTreeFiles, normCand.normalized)) {
                entryRelPath = normCand.normalized;
                break;
              }
            }
          }
        }
        if (entryRelPath === undefined) {
          return {
            sampleSize: minRequiredSamples,
            observedPasses: 0,
            unknownCount: 0,
            verdict: 'FAIL',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: options.sandboxImageDigest ?? req.proposals[0]!.sandboxImageDigest,
            logs: `Merged candidate tree lacks target file for scope '${prop.scopeRef}'`,
          };
        }
        targets.push({
          scopeRef: prop.scopeRef,
          language: resolvedSuite.language,
          suiteCode: resolvedSuite.suiteCode,
          candidateRelPath: entryRelPath,
        });
      }

      // Overlay patched files on top of baseline dependencies so merged edits always dominate
      for (const [relPath, text] of Object.entries(req.mergedTreeFiles)) {
        effectiveTree.set(relPath, text);
      }

      if (options.resolveCombinedSuite !== undefined) {
        const extraCombined = await options.resolveCombinedSuite({
          mutexGroup: req.mutexGroup,
          scopes: req.proposals.map((p) => ({
            scopeRef: p.scopeRef,
            baselineHash: p.baselineHash,
          })),
        });
        if (extraCombined !== null && extraCombined.suiteCode.trim().length > 0) {
          const matchingTarget =
            targets.find((t) => t.language === extraCombined.language) ?? targets[0]!;
          targets.push({
            scopeRef: `combined:${req.mutexGroup}`,
            language: extraCombined.language,
            suiteCode: extraCombined.suiteCode,
            candidateRelPath: matchingTarget.candidateRelPath,
          });
        }
      }

      const tsTargets = targets.filter((t) => t.language === 'ts');
      const pyTargets = targets.filter((t) => t.language === 'py');
      const runs: StagingCiVerificationResult[] = [];

      if (tsTargets.length > 0) {
        const transpiled = transpileCandidateTreeToCommonJs(effectiveTree);
        const tsDigestHint = options.sandboxImageDigest ?? req.proposals[0]!.sandboxImageDigest;
        if (!transpiled.ok) {
          return {
            sampleSize: Math.max(minRequiredSamples, tsTargets.length),
            observedPasses: 0,
            unknownCount: 0,
            verdict: 'FAIL',
            networkMode: 'none',
            prodCredsPresent: false,
            sandboxImageDigest: await resolveSandboxImageDigest(
              options.sandboxRunner,
              tsSandboxImage,
              tsDigestHint,
            ),
            logs: `Combined merged-tree TypeScript compilation errors: ${transpiled.errors.join('; ')}`,
          };
        }

        const tsInputFiles: Record<string, string | Uint8Array> = {
          'verify_ts.mjs': DEFAULT_TS_CI_VERIFIER_SCRIPT,
        };
        for (const [distRel, distText] of transpiled.distFiles) {
          tsInputFiles[`candidate_dist/${distRel}`] = distText;
        }
        const tsSuitesSpec = tsTargets.map((t, idx) => {
          const suiteRel = `regression_suites/suite_${idx}.mjs`;
          tsInputFiles[suiteRel] = t.suiteCode;
          return {
            scopeRef: t.scopeRef,
            suitePath: `/input/${suiteRel}`,
            candidateDistRel: mapSourcePathToDistRelPath(t.candidateRelPath),
          };
        });
        tsInputFiles['ci_spec.json'] = JSON.stringify(
          {
            mode: 'combined',
            mutexGroup: req.mutexGroup,
            mergedTreeSha256: req.mergedTreeSha256,
            minRequiredSamples: pyTargets.length === 0 ? minRequiredSamples : 1,
            expectedDistFiles: transpiled.expectedDistFiles,
            suites: tsSuitesSpec,
          },
          null,
          2,
        );

        runs.push(
          await executeCiSandboxContainer({
            runId: buildSafeCombinedCiRunId(req.mutexGroup),
            image: tsSandboxImage,
            command: ['node', '/input/verify_ts.mjs'],
            inputFiles: tsInputFiles,
            outputFilePaths: ['ci_result.json'],
            env: safeEnv,
            timeoutMs,
            minRequiredSamples: pyTargets.length === 0 ? minRequiredSamples : 1,
            imageDigestHint: tsDigestHint,
          }),
        );
      }

      if (pyTargets.length > 0) {
        const pyInputFiles: Record<string, string | Uint8Array> = {
          'verify.py': DEFAULT_CI_VERIFIER_SCRIPT,
        };
        const expectedTreeFiles: [string, string][] = [];
        for (const [treeRel, treeText] of [...effectiveTree.entries()].sort(([a], [b]) =>
          compareCodeUnits(a, b),
        )) {
          pyInputFiles[`candidate_tree/${treeRel}`] = treeText;
          expectedTreeFiles.push([treeRel, sha256Hex(treeText)]);
        }
        const pySuitesSpec = pyTargets.map((t, idx) => {
          const suiteRel = `regression_suites/suite_${idx}.py`;
          pyInputFiles[suiteRel] = t.suiteCode;
          return {
            scopeRef: t.scopeRef,
            suitePath: `/input/${suiteRel}`,
            candidateRelPath: t.candidateRelPath,
          };
        });
        pyInputFiles['ci_spec.json'] = JSON.stringify(
          {
            mode: 'combined',
            mutexGroup: req.mutexGroup,
            mergedTreeSha256: req.mergedTreeSha256,
            minRequiredSamples: tsTargets.length === 0 ? minRequiredSamples : 1,
            expectedTreeFiles,
            suites: pySuitesSpec,
          },
          null,
          2,
        );

        runs.push(
          await executeCiSandboxContainer({
            runId: buildSafeCombinedCiRunId(req.mutexGroup),
            image: defaultImage,
            command: ['python3', '/input/verify.py'],
            inputFiles: pyInputFiles,
            outputFilePaths: ['ci_result.json'],
            env: safeEnv,
            timeoutMs,
            minRequiredSamples: tsTargets.length === 0 ? minRequiredSamples : 1,
            imageDigestHint: req.proposals[0]!.sandboxImageDigest,
          }),
        );
      }

      if (runs.length === 1) {
        return runs[0]!;
      }

      let sampleSize = 0;
      let observedPasses = 0;
      let unknownCount = 0;
      let allPass = true;
      let networkMode = 'none';
      let prodCredsPresent = false;
      const digests: string[] = [];
      const logs: string[] = [];
      for (const r of runs) {
        sampleSize += r.sampleSize;
        observedPasses += r.observedPasses;
        unknownCount += r.unknownCount;
        if (r.verdict !== 'PASS') {
          allPass = false;
        }
        if (r.networkMode !== 'none') {
          networkMode = r.networkMode;
        }
        if (r.prodCredsPresent) {
          prodCredsPresent = true;
        }
        digests.push(r.sandboxImageDigest);
        if (r.logs !== undefined && r.logs.trim().length > 0) {
          logs.push(r.logs);
        }
      }
      const uniqueDigests = [...new Set(digests)].sort(compareCodeUnits);
      const digest =
        uniqueDigests.length === 1 ? uniqueDigests[0]! : `multi:${sha256Canonical(uniqueDigests)}`;
      const strictPass =
        allPass &&
        networkMode === 'none' &&
        !prodCredsPresent &&
        sampleSize >= minRequiredSamples &&
        sampleSize > 0 &&
        unknownCount === 0 &&
        observedPasses === sampleSize;
      return {
        sampleSize,
        observedPasses,
        unknownCount,
        verdict: strictPass ? 'PASS' : unknownCount > 0 ? 'UNKNOWN' : 'FAIL',
        networkMode,
        prodCredsPresent,
        sandboxImageDigest: digest,
        logs: logs.join(' || '),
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
  rejectRemovedInputFields(input, ['combinedRegressionPassed']);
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
  const combinedRegressionAttestationId =
    input.combinedRegressionAttestationId !== undefined
      ? assertUuidField(input.combinedRegressionAttestationId, 'combinedRegressionAttestationId')
      : undefined;
  const explicitRdCostMicroUsd =
    input.rdCostMicroUsd !== undefined
      ? assertNonNegativeMicroUsdBigInt(input.rdCostMicroUsd, 'rdCostMicroUsd')
      : undefined;
  const repoRootDir = resolveRepoRootDir(input.repoRootDir ?? deps.repoRootDir);
  const astSandboxRunner = deps.sandboxRunner ?? stagingRunner.sandboxRunner;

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
    combinedRegressionAttestationId: combinedRegressionAttestationId ?? null,
    rdCostMicroUsd: explicitRdCostMicroUsd?.toString() ?? null,
    taskFingerprint,
  };

  let loadedFinding: StagingDiagnosisFindingContext | undefined;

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

          const findingRes = await tx.client.query<{
            readonly id: string;
            readonly signal_key: string;
            readonly signal_source: string;
            readonly severity: string;
            readonly summary: string;
            readonly measured_cost_micro_usd: string | number | bigint;
            readonly latency_p95_ms: string | number;
            readonly occurrence_count: string | number;
            readonly evidence_refs_json: unknown;
          }>(
            `SELECT id, signal_key, signal_source, severity, summary,
                    measured_cost_micro_usd, latency_p95_ms, occurrence_count, evidence_refs_json
             FROM opc.self_diagnosis_finding
             WHERE company_id = $1 AND id = $2
             LIMIT 1`,
            [tx.companyId, row.finding_id],
          );
          const fRow = findingRes.rows[0];
          if (fRow !== undefined) {
            loadedFinding = {
              findingId: fRow.id,
              signalKey: fRow.signal_key,
              signalSource: fRow.signal_source,
              severity: fRow.severity,
              summary: fRow.summary,
              measuredCostMicroUsd: String(fRow.measured_cost_micro_usd),
              latencyP95Ms: parseSafeIntColumn(fRow.latency_p95_ms, 'self_diagnosis_finding.latency_p95_ms'),
              occurrenceCount: parseSafeIntColumn(fRow.occurrence_count, 'self_diagnosis_finding.occurrence_count'),
              evidenceRefs: parseJsonStringArray(fRow.evidence_refs_json),
            };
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
      ...(loadedFinding !== undefined ? { finding: loadedFinding } : {}),
      targetMetrics: preparedProposal.targetMetrics,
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

  // Run multi-file candidate-tree AST & transitive import graph firewall outside DB lock
  let precomputedAstResult: CandidateTreeImportFirewallResult | null = null;
  if (
    outcome.status === 'completed' &&
    outcome.networkMode === 'none' &&
    outcome.prodCredsPresent === false
  ) {
    const combinedAstExtraPaths = [
      ...(extraTouchedPaths ?? []),
      ...(outcome.touchedPaths ?? []),
    ];
    const effectiveBaselineOverrides = await resolveEffectiveBaselineOverrides({
      repoRootDir,
      scopes: [{ scopeRef: preparedProposal.scopeRef, baselineHash: preparedProposal.baselineHash }],
      callerOverrides: input.baselineFileOverrides,
      portBaselineResolver: stagingRunner.resolveBaselineSource,
    });
    precomputedAstResult = await analyzeCandidateTreeImportFirewall({
      repoRootDir,
      unifiedDiff: outcome.unifiedDiff,
      touchedPaths: combinedAstExtraPaths,
      ...(effectiveBaselineOverrides !== undefined
        ? { baselineFileOverrides: effectiveBaselineOverrides }
        : {}),
      ...(astSandboxRunner !== undefined ? { sandboxRunner: astSandboxRunner } : {}),
    });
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

      const diffDigest = sha256Hex(outcome.unifiedDiff);
      const sourceDigest = sha256Hex(outcome.sourceContent);
      const dependenciesLockDigest =
        explicitDepsLockDigest ?? sha256Hex(outcome.dependenciesLockContent ?? '');
      const trimmedImageDigest = outcome.sandboxImageDigest.trim();
      const targetCandidateHash =
        trimmedImageDigest.length > 0
          ? computeCandidateHash({
              baselineHash: row.baseline_hash,
              diffDigest,
              sourceDigest,
              dependenciesLockDigest,
              sandboxImageDigest: trimmedImageDigest,
            })
          : null;

      const astResultForFirewall: CandidateTreeImportFirewallResult =
        precomputedAstResult ?? {
          firewallPassed: false,
          allowed: false,
          code: 'FORBIDDEN',
          touchedPaths: [],
          visitedNodes: [],
          violatedDomains: [],
          astViolations: [],
          unresolvedImports: [],
          protectedDependencies: [],
          reasons: ['ast_firewall_analysis_missing'],
          graphOverflowed: false,
          nodeCount: 0,
        };

      const fwEval = await evaluateProposalFirewallInTx(tx.client, row, {
        unifiedDiff: outcome.unifiedDiff,
        ...(selfReportedDomains !== undefined ? { selfReportedDomains } : {}),
        ...(combinedExtraPaths.length > 0 ? { extraTouchedPaths: combinedExtraPaths } : {}),
        ...(lineageTargetRefs !== undefined ? { lineageTargetRefs } : {}),
        targetCandidateHash,
        ...(combinedRegressionAttestationId !== undefined ? { combinedRegressionAttestationId } : {}),
        precomputedAstResult: astResultForFirewall,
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
            unresolvedImports: fwEval.astResult.unresolvedImports,
            protectedDependencies: fwEval.astResult.protectedDependencies,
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
  rejectRemovedInputFields(input, ['combinedRegressionPassed']);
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

  const combinedRegressionAttestationId =
    input.combinedRegressionAttestationId !== undefined
      ? assertUuidField(input.combinedRegressionAttestationId, 'combinedRegressionAttestationId')
      : undefined;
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
  const repoRootDir = resolveRepoRootDir(input.repoRootDir ?? deps.repoRootDir);
  const astSandboxRunner = deps.sandboxRunner ?? ciVerifier.sandboxRunner;

  if (input.ciVerification !== undefined) {
    assertNetworkModeNoneOnTask(input.ciVerification);
    if (input.ciVerification.command !== undefined) {
      throw new OpcError(
        'FORBIDDEN',
        'Caller command override is forbidden in clean CI verification',
      );
    }
    assertSafeCodingEnv(input.ciVerification.env);
    assertNoReservedSandboxInputFiles(
      input.ciVerification.inputFiles,
      RESERVED_CI_INPUT_FILES,
      'ciVerification.inputFiles',
    );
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
    combinedRegressionAttestationId: combinedRegressionAttestationId ?? null,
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
    ...(input.baselineFileOverrides !== undefined
      ? { baselineFileOverrides: input.baselineFileOverrides }
      : {}),
    ...(input.ciVerification !== undefined
      ? {
          task: {
            ...input.ciVerification,
            minRequiredSamples: input.ciVerification.minRequiredSamples ?? minRequiredSamples,
          },
        }
      : { task: { minRequiredSamples } }),
  });

  // Independently run multi-file candidate-tree AST & transitive import graph firewall outside DB lock
  const effectiveBaselineOverrides = await resolveEffectiveBaselineOverrides({
    repoRootDir,
    scopes: [{ scopeRef: preflightProposal.scopeRef, baselineHash: preflightProposal.baselineHash }],
    callerOverrides: input.baselineFileOverrides,
    portBaselineResolver: ciVerifier.resolveBaselineSource,
  });
  const precomputedAstResult = await analyzeCandidateTreeImportFirewall({
    repoRootDir,
    unifiedDiff,
    touchedPaths: [...(extraTouchedPaths ?? [])],
    ...(effectiveBaselineOverrides !== undefined
      ? { baselineFileOverrides: effectiveBaselineOverrides }
      : {}),
    ...(astSandboxRunner !== undefined ? { sandboxRunner: astSandboxRunner } : {}),
  });

  const effectiveArtifactStore = deps.artifactStore ?? ciVerifier.artifactStore;
  let reconstructedBundleBytes: string | null = null;
  if (effectiveArtifactStore !== undefined && ciResult.verdict === 'PASS') {
    const bundleBaseline = new Map<string, string>();
    if (effectiveBaselineOverrides !== undefined) {
      for (const rawKey of Object.getOwnPropertyNames(effectiveBaselineOverrides)) {
        const val = effectiveBaselineOverrides[rawKey];
        if (typeof val !== 'string') {
          continue;
        }
        const norm = normalizeCandidateRelPathStrict(rawKey);
        if (norm.ok && !isProtectedRepoPath(norm.normalized)) {
          bundleBaseline.set(norm.normalized, val);
        } else if (rawKey === preflightProposal.scopeRef) {
          bundleBaseline.set(rawKey, val);
        }
      }
    }
    if (ciVerifier.resolveBaselineAndSuite !== undefined) {
      const suiteInfo = await ciVerifier.resolveBaselineAndSuite(
        preflightProposal.scopeRef,
        preflightProposal.baselineHash,
      );
      if (
        suiteInfo !== null &&
        sha256Hex(suiteInfo.baselineSource) === preflightProposal.baselineHash
      ) {
        if (suiteInfo.baselineFiles !== undefined) {
          for (const [depRel, depText] of Object.entries(suiteInfo.baselineFiles)) {
            const normDep = normalizeCandidateRelPathStrict(depRel);
            if (normDep.ok && !isProtectedRepoPath(normDep.normalized)) {
              bundleBaseline.set(normDep.normalized, depText);
            }
          }
        }
        const normScopeRes = normalizeCandidateRelPathStrict(preflightProposal.scopeRef);
        const normScope = normScopeRes.ok ? normScopeRes.normalized : preflightProposal.scopeRef;
        bundleBaseline.set(normScope, suiteInfo.baselineSource);
        if (normScope !== preflightProposal.scopeRef) {
          bundleBaseline.set(preflightProposal.scopeRef, suiteInfo.baselineSource);
        }
      }
    }

    const bundleTreeRes = await reconstructMergedCandidateTree({
      proposals: [
        {
          proposalId: targetProposalId,
          scopeRef: preflightProposal.scopeRef,
          baselineHash: preflightProposal.baselineHash,
          unifiedDiff,
          sourceDigest,
        },
      ],
      baselineFiles: bundleBaseline,
      repoRootDir,
    });
    if (bundleTreeRes.ok) {
      const filesObj: Record<string, string> = {};
      const normScopeRes = normalizeCandidateRelPathStrict(preflightProposal.scopeRef);
      for (const [k, v] of [...bundleTreeRes.treeFiles.entries()].sort(([a], [b]) =>
        compareCodeUnits(a, b),
      )) {
        if (normScopeRes.ok || k !== preflightProposal.scopeRef) {
          filesObj[k] = v;
        }
      }
      const primaryPath =
        bundleTreeRes.primaryPathsByProposalId.get(targetProposalId) ?? preflightProposal.scopeRef;
      reconstructedBundleBytes = canonicalizeJson({
        schemaVersion: 1,
        proposalId: targetProposalId,
        scopeRef: preflightProposal.scopeRef,
        baselineHash: preflightProposal.baselineHash,
        candidateHash: preflightProposal.candidateHash!,
        sourceDigest,
        diffDigest: computedDiffDigest,
        dependenciesLockDigest,
        primaryPath,
        files: filesObj,
      });
    } else if (ciVerifier.resolveBaselineAndSuite === undefined) {
      try {
        const storedSrc = await effectiveArtifactStore.readVerified(
          `blobs/${sourceDigest.slice(0, 2)}/${sourceDigest}`,
          sourceDigest,
        );
        reconstructedBundleBytes = canonicalizeJson({
          schemaVersion: 1,
          proposalId: targetProposalId,
          scopeRef: preflightProposal.scopeRef,
          baselineHash: preflightProposal.baselineHash,
          candidateHash: preflightProposal.candidateHash!,
          sourceDigest,
          diffDigest: computedDiffDigest,
          dependenciesLockDigest,
          primaryPath: preflightProposal.scopeRef,
          files: {
            [preflightProposal.scopeRef]: Buffer.from(storedSrc).toString('utf8'),
          },
        });
      } catch {
        reconstructedBundleBytes = null;
      }
    }
  }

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
            targetCandidateHash: row.candidate_hash,
            ...(combinedRegressionAttestationId !== undefined
              ? { combinedRegressionAttestationId }
              : {}),
            precomputedAstResult,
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
            astAnalysis: {
              nodeCount: fwEval.astResult.nodeCount,
              graphOverflowed: fwEval.astResult.graphOverflowed,
              visitedNodes: [...fwEval.astResult.visitedNodes],
              unresolvedImports: fwEval.astResult.unresolvedImports.map((u) => ({
                fromPath: u.fromPath,
                specifier: u.specifier,
                reason: u.reason,
              })),
              protectedDependencies: fwEval.astResult.protectedDependencies.map((d) => ({
                fromPath: d.fromPath,
                resolvedPath: d.resolvedPath,
                domains: [...d.domains],
              })),
            },
            reasons: [...fwEval.firewallDecision.reasons],
          };

          let candidateArtifactRef: string | null = null;
          let candidateArtifactSha256: string | null = null;
          if (
            finalVerdict === 'PASS' &&
            effectiveArtifactStore !== undefined &&
            reconstructedBundleBytes !== null
          ) {
            const storedBundle = await effectiveArtifactStore.writeContent({
              companyId: tx.companyId,
              logicalId: `self-rd/${targetProposalId}/candidate-bundle.json`,
              bytes: reconstructedBundleBytes,
            });
            candidateArtifactRef = storedBundle.storageRef;
            candidateArtifactSha256 = storedBundle.contentHash;
          }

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
            candidateArtifactRef,
            candidateArtifactSha256,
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
               candidate_artifact_ref, candidate_artifact_sha256,
               network_mode, prod_creds_present, firewall_passed, ast_blast_radius_json,
               proposer_principal_id, implementer_principal_id, verifier_principal_id,
               sample_size, observed_passes, unknown_count, verdict,
               rd_cost_micro_usd, ci_cost_micro_usd, attestation_digest, recorded_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12,
               'none', false, $13, $14::jsonb,
               $15, $16, $17,
               $18, $19, $20, $21,
               $22, $23, $24, $25::timestamptz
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
              candidateArtifactRef,
              candidateArtifactSha256,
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
                  candidateArtifactRef: attestation.candidateArtifactRef,
                  candidateArtifactSha256: attestation.candidateArtifactSha256,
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

// ============================================================================
// 4. Candidate-Bound Combined Regression Attestation (`VerifyStep`)
// ============================================================================

const COMBINED_REGRESSION_ALLOWED_PROPOSAL_STATUSES: ReadonlySet<SystemProposalStatus> = new Set([
  'REVIEW',
  'EXPERIMENT',
  'CANARY',
  'ACTIVE',
]);

interface CombinedProposalBuildMaterial {
  readonly proposalId: SystemChangeProposalId;
  readonly scopeRef: string;
  readonly baselineHash: string;
  readonly candidateHash: string;
  readonly diffDigest: string;
  readonly sourceDigest: string;
  readonly dependenciesLockDigest: string;
  readonly sandboxImageDigest: string;
  readonly unifiedDiff: string;
  readonly proposerPrincipalId: string;
  readonly implementerPrincipalId: string;
}

function isStagingCiVerificationPort(
  value: StagingCiVerificationPort | RunCombinedRegressionAttestationDeps,
): value is StagingCiVerificationPort {
  return (
    typeof value === 'object' &&
    value !== null &&
    'verifyCandidateInSandbox' in value &&
    typeof (value as { readonly verifyCandidateInSandbox?: unknown }).verifyCandidateInSandbox ===
      'function'
  );
}

function resolveCombinedCiVerifierAndDeps(
  ciVerifierOrDeps: StagingCiVerificationPort | RunCombinedRegressionAttestationDeps,
  input: RunCombinedRegressionAttestationInput,
): {
  readonly ciVerifier: StagingCiVerificationPort;
  readonly artifactStore: LocalArtifactStore | undefined;
  readonly repoRootDir: string;
  readonly sandboxRunner: SandboxRunnerPort | undefined;
} {
  if (isStagingCiVerificationPort(ciVerifierOrDeps)) {
    return {
      ciVerifier: ciVerifierOrDeps,
      artifactStore: input.artifactStore,
      repoRootDir: resolveRepoRootDir(input.repoRootDir),
      sandboxRunner: input.sandboxRunner ?? ciVerifierOrDeps.sandboxRunner,
    };
  }
  const artifactStore = input.artifactStore ?? ciVerifierOrDeps.artifactStore;
  const repoRootDir = resolveRepoRootDir(input.repoRootDir ?? ciVerifierOrDeps.repoRootDir);
  const ciVerifier =
    ciVerifierOrDeps.ciVerifier ??
    (ciVerifierOrDeps.sandboxRunner !== undefined
      ? createDockerStagingCiVerifier({
          sandboxRunner: ciVerifierOrDeps.sandboxRunner,
          ...(artifactStore !== undefined ? { artifactStore } : {}),
        })
      : input.sandboxRunner !== undefined
        ? createDockerStagingCiVerifier({
            sandboxRunner: input.sandboxRunner,
            ...(artifactStore !== undefined ? { artifactStore } : {}),
          })
        : (() => {
            throw new OpcError(
              'VALIDATION_ERROR',
              'runCombinedRegressionAttestation requires ciVerifier or sandboxRunner',
            );
          })());
  return {
    ciVerifier,
    artifactStore,
    repoRootDir,
    sandboxRunner: input.sandboxRunner ?? ciVerifierOrDeps.sandboxRunner ?? ciVerifier.sandboxRunner,
  };
}

async function resolveCombinedProposalsVerifyAuthContext(
  tx: {
    readonly client: PoolClient;
    readonly companyId: CompanyId;
    readonly actor: { readonly principalId: PrincipalId };
  },
  sortedProposalIds: readonly SystemChangeProposalId[],
  setDeniedAudit: (entry: DeniedAuditEntry) => void,
): Promise<PartialAuthContextOverrides> {
  const res = await tx.client.query<{
    readonly id: string;
    readonly company_id: string;
    readonly proposer_principal_id: string;
    readonly implementer_principal_id: string;
  }>(
    `SELECT id, company_id, proposer_principal_id, implementer_principal_id
     FROM opc.system_change_proposal
     WHERE id = ANY($1::uuid[])
     ORDER BY id ASC`,
    [sortedProposalIds],
  );
  if (res.rows.length !== sortedProposalIds.length) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'One or more system change proposals not found or access denied',
    );
  }
  const foreignCompanies = [
    ...new Set(res.rows.map((r) => r.company_id).filter((cid) => cid !== tx.companyId)),
  ];
  if (foreignCompanies.length > 0) {
    return {
      resource: {
        companyId: tx.companyId,
        nestedCompanyIds: foreignCompanies.map((cid) => companyId(cid)),
      },
    };
  }
  const actorLower = tx.actor.principalId.toLowerCase();
  for (const r of res.rows) {
    if (
      actorLower === r.implementer_principal_id.toLowerCase() ||
      actorLower === r.proposer_principal_id.toLowerCase()
    ) {
      setDeniedAudit({
        companyId: tx.companyId,
        principalId: tx.actor.principalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: r.id,
        reason:
          'Separation of duties violation: combined regression verifier cannot be proposer or implementer of any covered proposal',
        metadata: {
          action: 'run_combined_regression_attestation',
          proposalId: r.id,
          proposerPrincipalId: r.proposer_principal_id,
          implementerPrincipalId: r.implementer_principal_id,
        },
      });
      return {
        resource: {
          companyId: tx.companyId,
          producerPrincipalId: tx.actor.principalId,
        },
      };
    }
  }
  return {
    resource: {
      companyId: tx.companyId,
      producerPrincipalId: principalId(res.rows[0]!.implementer_principal_id),
    },
  };
}

async function loadAndVerifyCombinedProposalsInTx(params: {
  readonly client: PoolClient;
  readonly companyId: CompanyId;
  readonly actorPrincipalId: PrincipalId;
  readonly actorKind: string;
  readonly mutexGroup: string;
  readonly sortedProposalIds: readonly SystemChangeProposalId[];
  readonly proposalDiffs?: Readonly<Record<string, string>> | undefined;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly expectedBindings?: Readonly<Record<string, { readonly candidateHash: string; readonly diffDigest: string }>> | undefined;
  readonly setDeniedAudit: (entry: DeniedAuditEntry) => void;
}): Promise<readonly CombinedProposalBuildMaterial[]> {
  if (params.actorKind === 'agent') {
    const reason = 'combined_regression_attestation verifier cannot be kind agent';
    params.setDeniedAudit({
      companyId: params.companyId,
      principalId: params.actorPrincipalId,
      operation: 'VerifyStep',
      targetType: 'combined_regression_attestation',
      targetId: params.mutexGroup,
      reason,
      metadata: {
        action: 'run_combined_regression_attestation',
        actorKind: params.actorKind,
        proposalIds: params.sortedProposalIds,
      },
    });
    throw new OpcError('FORBIDDEN', reason, { mutexGroup: params.mutexGroup });
  }

  const propRes = await params.client.query<RawSystemChangeProposalRow>(
    `SELECT ${SYSTEM_CHANGE_PROPOSAL_COLUMNS}
     FROM opc.system_change_proposal
     WHERE company_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [params.companyId, params.sortedProposalIds],
  );
  if (propRes.rows.length !== params.sortedProposalIds.length) {
    throw new OpcError(
      'NOT_FOUND_OR_FORBIDDEN',
      'One or more system change proposals not found or access denied',
    );
  }

  const actorLower = params.actorPrincipalId.toLowerCase();
  const scopeBaselines = new Map<string, string>();
  const materials: CombinedProposalBuildMaterial[] = [];

  for (const row of propRes.rows) {
    if (
      actorLower === row.proposer_principal_id.toLowerCase() ||
      actorLower === row.implementer_principal_id.toLowerCase()
    ) {
      const reason =
        'Separation of duties violation: combined regression verifier must be distinct from all proposers and implementers';
      params.setDeniedAudit({
        companyId: params.companyId,
        principalId: params.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: row.id,
        reason,
        metadata: {
          action: 'run_combined_regression_attestation',
          proposalId: row.id,
          proposerPrincipalId: row.proposer_principal_id,
          implementerPrincipalId: row.implementer_principal_id,
        },
      });
      throw new OpcError('SEPARATION_OF_DUTIES_VIOLATION', reason, { proposalId: row.id });
    }

    if (row.mutex_group !== params.mutexGroup) {
      throw new OpcError(
        'CONFLICT_CAS',
        `Proposal ${row.id} belongs to mutex_group "${String(row.mutex_group)}", expected "${params.mutexGroup}"`,
        { proposalId: row.id, expectedMutexGroup: params.mutexGroup, actualMutexGroup: row.mutex_group },
      );
    }

    if (
      !COMBINED_REGRESSION_ALLOWED_PROPOSAL_STATUSES.has(row.status) ||
      row.rd_runtime_state !== 'COMPLETED' ||
      row.candidate_hash === null ||
      row.diff_digest === null
    ) {
      throw new OpcError(
        'INVALID_STATE_TRANSITION',
        `Proposal ${row.id} is not in a verified built state for combined regression (status=${row.status}, rdRuntimeState=${row.rd_runtime_state})`,
        { proposalId: row.id, status: row.status, rdRuntimeState: row.rd_runtime_state },
      );
    }

    const expectedBinding = params.expectedBindings?.[row.id];
    if (
      expectedBinding !== undefined &&
      (row.candidate_hash !== expectedBinding.candidateHash ||
        row.diff_digest !== expectedBinding.diffDigest)
    ) {
      throw new OpcError(
        'CONFLICT_CAS',
        `Proposal ${row.id} candidate_hash/diff_digest changed concurrently during combined regression verification`,
        { proposalId: row.id },
      );
    }

    const existingScopeBaseline = scopeBaselines.get(row.scope_ref);
    if (existingScopeBaseline !== undefined && existingScopeBaseline !== row.baseline_hash) {
      throw new OpcError(
        'CONFLICT_CAS',
        `Covered proposals for scopeRef "${row.scope_ref}" reference conflicting baseline_hash values`,
        { scopeRef: row.scope_ref },
      );
    }
    scopeBaselines.set(row.scope_ref, row.baseline_hash);

    const receiptRes = await params.client.query<{ readonly build_receipt: unknown }>(
      `SELECT result_json->'buildReceipt' AS build_receipt
       FROM opc.command_receipt
       WHERE company_id = $1
         AND operation = 'RouteOrgRequest'
         AND status = 'SUCCEEDED'
         AND result_json->'proposal'->>'proposalId' = $2
         AND result_json->'buildReceipt'->>'candidateHash' = $3
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [params.companyId, row.id, row.candidate_hash],
    );
    const buildReceiptRec = parseJsonRecord(receiptRes.rows[0]?.build_receipt);

    const attRes = await params.client.query<{
      readonly source_digest: string;
      readonly dependencies_lock_digest: string;
      readonly sandbox_image_digest: string;
    }>(
      `SELECT source_digest, dependencies_lock_digest, sandbox_image_digest
       FROM opc.build_attestation
       WHERE company_id = $1
         AND proposal_id = $2
         AND candidate_hash = $3
       ORDER BY recorded_at DESC, id DESC
       LIMIT 1`,
      [params.companyId, row.id, row.candidate_hash],
    );
    const attRow = attRes.rows[0];

    const outboxRes = await params.client.query<{
      readonly source_digest: string | null;
      readonly dependencies_lock_digest: string | null;
      readonly sandbox_image_digest: string | null;
    }>(
      `SELECT payload_json->>'sourceDigest' AS source_digest,
              payload_json->>'dependenciesLockDigest' AS dependencies_lock_digest,
              payload_json->>'sandboxImageDigest' AS sandbox_image_digest
       FROM opc.outbox_event
       WHERE company_id = $1
         AND aggregate_type = 'system_change_proposal'
         AND aggregate_id = $2
         AND event_type = 'STAGING_BUILD_COMPLETED'
         AND payload_json->>'candidateHash' = $3
       ORDER BY stream_sequence DESC
       LIMIT 1`,
      [params.companyId, row.id, row.candidate_hash],
    );
    const outboxRow = outboxRes.rows[0];

    const sourceDigest =
      (typeof buildReceiptRec['sourceDigest'] === 'string'
        ? buildReceiptRec['sourceDigest']
        : undefined) ??
      attRow?.source_digest ??
      outboxRow?.source_digest ??
      undefined;
    const dependenciesLockDigest =
      (typeof buildReceiptRec['dependenciesLockDigest'] === 'string'
        ? buildReceiptRec['dependenciesLockDigest']
        : undefined) ??
      attRow?.dependencies_lock_digest ??
      outboxRow?.dependencies_lock_digest ??
      undefined;
    const sandboxImageDigest =
      (typeof buildReceiptRec['sandboxImageDigest'] === 'string'
        ? buildReceiptRec['sandboxImageDigest']
        : undefined) ??
      attRow?.sandbox_image_digest ??
      outboxRow?.sandbox_image_digest ??
      undefined;

    let unifiedDiff =
      params.proposalDiffs?.[row.id] ??
      (typeof buildReceiptRec['unifiedDiff'] === 'string'
        ? buildReceiptRec['unifiedDiff']
        : undefined);

    if (unifiedDiff === undefined && params.artifactStore !== undefined) {
      const storageRef =
        typeof buildReceiptRec['diffStorageRef'] === 'string'
          ? buildReceiptRec['diffStorageRef']
          : `blobs/${row.diff_digest.slice(0, 2)}/${row.diff_digest}`;
      try {
        const bytes = await params.artifactStore.readVerified(storageRef, row.diff_digest);
        unifiedDiff = Buffer.from(bytes).toString('utf8');
      } catch {
        unifiedDiff = undefined;
      }
    }

    if (
      unifiedDiff === undefined ||
      unifiedDiff.trim().length === 0 ||
      sourceDigest === undefined ||
      !SHA256_HEX_PATTERN.test(sourceDigest) ||
      dependenciesLockDigest === undefined ||
      !SHA256_HEX_PATTERN.test(dependenciesLockDigest) ||
      sandboxImageDigest === undefined ||
      sandboxImageDigest.trim().length === 0
    ) {
      const reason = `Proposal ${row.id} lacks complete verified build artifacts (unifiedDiff/digests) required for combined regression CI`;
      params.setDeniedAudit({
        companyId: params.companyId,
        principalId: params.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: row.id,
        reason,
        metadata: { action: 'run_combined_regression_attestation', proposalId: row.id },
      });
      throw new OpcError('CONFLICT_CAS', reason, { proposalId: row.id });
    }

    const actualDiffDigest = sha256Hex(unifiedDiff);
    const expectedCandidateHash = computeCandidateHash({
      baselineHash: row.baseline_hash,
      diffDigest: actualDiffDigest,
      sourceDigest,
      dependenciesLockDigest,
      sandboxImageDigest,
    });
    if (actualDiffDigest !== row.diff_digest || expectedCandidateHash !== row.candidate_hash) {
      const reason = `Proposal ${row.id} unifiedDiff or digests failed cryptographic verification against stored candidate_hash/diff_digest`;
      params.setDeniedAudit({
        companyId: params.companyId,
        principalId: params.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: row.id,
        reason,
        metadata: {
          action: 'run_combined_regression_attestation',
          proposalId: row.id,
          expectedDiffDigest: row.diff_digest,
          actualDiffDigest,
          expectedCandidateHash: row.candidate_hash,
          actualCandidateHash: expectedCandidateHash,
        },
      });
      throw new OpcError('CONFLICT_CAS', reason, { proposalId: row.id });
    }

    materials.push({
      proposalId: systemChangeProposalId(row.id),
      scopeRef: row.scope_ref,
      baselineHash: row.baseline_hash,
      candidateHash: row.candidate_hash,
      diffDigest: row.diff_digest,
      sourceDigest,
      dependenciesLockDigest,
      sandboxImageDigest,
      unifiedDiff,
      proposerPrincipalId: row.proposer_principal_id,
      implementerPrincipalId: row.implementer_principal_id,
    });
  }

  return materials;
}

/**
 * Executes an independent clean-sandbox combined regression verification (`VerifyStep`, strict
 * `not_producer` SoD, agents physically forbidden) across >= 2 proposals in the same `mutexGroup`,
 * runs the multi-file candidate-tree AST & transitive import firewall + independent Docker CI verifier
 * with zero unknown outcomes, and persists an immutable `opc.combined_regression_attestation` row.
 */
export async function runCombinedRegressionAttestation(
  bus: CommandBus,
  ciVerifierOrDeps: StagingCiVerificationPort | RunCombinedRegressionAttestationDeps,
  input: RunCombinedRegressionAttestationInput,
): Promise<CommandExecutionResult<CombinedRegressionAttestationView>> {
  const { ciVerifier, artifactStore, repoRootDir, sandboxRunner } =
    resolveCombinedCiVerifierAndDeps(ciVerifierOrDeps, input);
  const mutexGroup = assertNonEmptyText(input.mutexGroup, 'mutexGroup');
  if (!Array.isArray(input.proposalIds)) {
    throw new OpcError('VALIDATION_ERROR', 'proposalIds must be an array');
  }
  const uniquePropIds: SystemChangeProposalId[] = [];
  const seenPropIds = new Set<string>();
  for (const rawId of input.proposalIds) {
    const validId = systemChangeProposalId(rawId);
    const keyLower = validId.toLowerCase();
    if (seenPropIds.has(keyLower)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate proposalId in proposalIds: ${validId}`, {
        proposalId: validId,
      });
    }
    seenPropIds.add(keyLower);
    uniquePropIds.push(validId);
  }
  if (uniquePropIds.length < 2) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'runCombinedRegressionAttestation requires at least 2 unique proposalIds',
      { count: uniquePropIds.length },
    );
  }
  const sortedProposalIds = [...uniquePropIds].sort(compareCodeUnits);

  const minRequiredSamples =
    input.minRequiredSamples !== undefined
      ? assertPositiveSafeInt(input.minRequiredSamples, 'minRequiredSamples')
      : 1;

  if (input.proposalDiffs !== undefined) {
    if (!isPlainRecord(input.proposalDiffs)) {
      throw new OpcError('VALIDATION_ERROR', 'proposalDiffs must be a plain object');
    }
    for (const [k, v] of Object.entries(input.proposalDiffs)) {
      if (typeof v !== 'string') {
        throw new OpcError('VALIDATION_ERROR', `proposalDiffs['${k}'] must be a string`);
      }
    }
  }

  const canonicalCombinedParams = {
    mutexGroup,
    proposalIds: sortedProposalIds,
    minRequiredSamples,
  };

  // Phase 1 (Preflight): Authorize non-agent verifier + 3-role SoD + recover/verify build materials
  const preflightRes = await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<readonly CombinedProposalBuildMaterial[]>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:preflight`,
        payload: {
          action: 'run_combined_regression_preflight',
          ...canonicalCombinedParams,
        },
        resolveAuthContext: async (tx) =>
          await resolveCombinedProposalsVerifyAuthContext(tx, sortedProposalIds, setDeniedAudit),
        handler: async (tx) => {
          const materials = await loadAndVerifyCombinedProposalsInTx({
            client: tx.client,
            companyId: tx.companyId,
            actorPrincipalId: tx.actor.principalId,
            actorKind: tx.actor.kind,
            mutexGroup,
            sortedProposalIds,
            proposalDiffs: input.proposalDiffs,
            artifactStore,
            setDeniedAudit,
          });
          return {
            result: materials,
            receiptResult: serializeForReceipt(materials) as readonly CombinedProposalBuildMaterial[],
            targetType: 'combined_regression_attestation',
            targetId: mutexGroup,
            auditSummary: `Preflight combined regression verification authorized for mutexGroup=${mutexGroup} (${sortedProposalIds.length} proposals)`,
          };
        },
      }),
    bus,
  );

  // Handle idempotent replay without re-running external AST/CI sandboxes
  if (preflightRes.replayed) {
    let cachedCommit: CombinedRegressionAttestationView | null = null;
    try {
      const replayCheckRes = await executeWithDeniedAudit(
        async (setDeniedAudit) =>
          await bus.execute<CombinedRegressionAttestationView>({
            command: 'VerifyStep',
            companyId: input.companyId,
            actorPrincipalId: input.actorPrincipalId,
            idempotencyKey: `${input.idempotencyKey}:verify_replay`,
            payload: {
              action: 'run_combined_regression_replay',
              ...canonicalCombinedParams,
            },
            resolveAuthContext: async (tx) =>
              await resolveCombinedProposalsVerifyAuthContext(tx, sortedProposalIds, setDeniedAudit),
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
                const view = found.result_json as CombinedRegressionAttestationView;
                return {
                  result: view,
                  receiptResult: serializeForReceipt(view) as CombinedRegressionAttestationView,
                  targetType: 'combined_regression_attestation',
                  targetId: view.attestationId,
                  auditSummary: `Replayed combined regression attestation ${view.attestationId} for mutexGroup=${mutexGroup}`,
                };
              }

              await loadAndVerifyCombinedProposalsInTx({
                client: tx.client,
                companyId: tx.companyId,
                actorPrincipalId: tx.actor.principalId,
                actorKind: tx.actor.kind,
                mutexGroup,
                sortedProposalIds,
                proposalDiffs: input.proposalDiffs,
                artifactStore,
                setDeniedAudit,
              });

              throw new ReplayPendingSettlementError();
            },
          }),
        bus,
      );
      cachedCommit = replayCheckRes.result;
    } catch (error: unknown) {
      if (!(error instanceof ReplayPendingSettlementError)) {
        throw error;
      }
    }

    if (cachedCommit !== null) {
      return {
        commandId: preflightRes.commandId,
        operation: 'VerifyStep',
        companyId: preflightRes.companyId,
        actorPrincipalId: preflightRes.actorPrincipalId,
        replayed: true,
        requestHash: preflightRes.requestHash,
        result: cachedCommit,
      };
    }
  }

  const materials = preflightRes.result;

  // Phase 2 (Outside DB Lock): Resolve authoritative baselines, reconstruct ONE single merged candidate tree,
  // enforce merged-tree AST/import firewall, and run consolidated combined regression CI
  const effectiveBaselineOverrides = await resolveEffectiveBaselineOverrides({
    repoRootDir,
    scopes: materials.map((m) => ({ scopeRef: m.scopeRef, baselineHash: m.baselineHash })),
    callerOverrides: input.baselineFileOverrides,
    portBaselineResolver: ciVerifier.resolveBaselineSource,
  });

  const baselineFilesMap = new Map<string, string>();
  if (effectiveBaselineOverrides !== undefined) {
    for (const rawKey of Object.getOwnPropertyNames(effectiveBaselineOverrides)) {
      const val = effectiveBaselineOverrides[rawKey];
      if (typeof val !== 'string') {
        continue;
      }
      const normKey = normalizeCandidateRelPathStrict(rawKey);
      if (normKey.ok && !isProtectedRepoPath(normKey.normalized)) {
        baselineFilesMap.set(normKey.normalized, val);
      } else {
        baselineFilesMap.set(rawKey, val);
      }
    }
  }

  if (ciVerifier.resolveBaselineAndSuite !== undefined) {
    for (const m of materials) {
      const suiteInfo = await ciVerifier.resolveBaselineAndSuite(m.scopeRef, m.baselineHash);
      if (suiteInfo === null) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `No authoritative baseline or verifier-owned regression suite registered for scope '${m.scopeRef}'`,
          { scopeRef: m.scopeRef, proposalId: m.proposalId, mutexGroup },
        );
      }
      if (sha256Hex(suiteInfo.baselineSource) !== m.baselineHash) {
        throw new OpcError(
          'CONFLICT_CAS',
          `Verifier baselineSource SHA-256 mismatch for proposal ${m.proposalId} (scope=${m.scopeRef})`,
          {
            proposalId: m.proposalId,
            scopeRef: m.scopeRef,
            expectedBaselineHash: m.baselineHash,
            actualBaselineHash: sha256Hex(suiteInfo.baselineSource),
          },
        );
      }
      if (suiteInfo.baselineFiles !== undefined) {
        for (const [depRel, depText] of Object.entries(suiteInfo.baselineFiles)) {
          const normDep = normalizeCandidateRelPathStrict(depRel);
          if (normDep.ok && !isProtectedRepoPath(normDep.normalized)) {
            const existingDep = baselineFilesMap.get(normDep.normalized);
            if (existingDep !== undefined && existingDep !== depText) {
              throw new OpcError(
                'CONFLICT_CAS',
                `Proposals in mutexGroup '${mutexGroup}' disagree on baseline dependency '${normDep.normalized}'`,
                { mutexGroup, path: normDep.normalized, proposalId: m.proposalId },
              );
            }
            baselineFilesMap.set(normDep.normalized, depText);
          }
        }
      }
      const normScopeRes = normalizeCandidateRelPathStrict(m.scopeRef);
      const normScope = normScopeRes.ok ? normScopeRes.normalized : m.scopeRef;
      baselineFilesMap.set(normScope, suiteInfo.baselineSource);
      if (normScope !== m.scopeRef) {
        baselineFilesMap.set(m.scopeRef, suiteInfo.baselineSource);
      }
    }
  }

  const mergedTreeRes = await reconstructMergedCandidateTree({
    proposals: materials.map((m) => ({
      proposalId: m.proposalId,
      scopeRef: m.scopeRef,
      baselineHash: m.baselineHash,
      unifiedDiff: m.unifiedDiff,
      sourceDigest: m.sourceDigest,
    })),
    baselineFiles: baselineFilesMap,
    repoRootDir,
  });
  if (!mergedTreeRes.ok) {
    await bus.recordDeniedAudit({
      companyId: input.companyId,
      principalId: input.actorPrincipalId,
      operation: 'VerifyStep',
      targetType: 'combined_regression_attestation',
      targetId: mutexGroup,
      reason: mergedTreeRes.reason,
      metadata: {
        action: 'run_combined_regression_attestation',
        proposalIds: sortedProposalIds,
        conflict: mergedTreeRes.conflict,
      },
    });
    throw new OpcError(
      mergedTreeRes.conflict ? 'CONFLICT_CAS' : 'FORBIDDEN',
      mergedTreeRes.reason,
      {
        mutexGroup,
        proposalIds: sortedProposalIds,
      },
    );
  }

  const mergedTreeFilesObj: Record<string, string> = {};
  for (const [k, v] of [...mergedTreeRes.treeFiles.entries()].sort(([a], [b]) =>
    compareCodeUnits(a, b),
  )) {
    if (normalizeCandidateRelPathStrict(k).ok) {
      mergedTreeFilesObj[k] = v;
    }
  }
  const mergedTreeSha256 = computeTreeManifestSha256(mergedTreeFilesObj);

  const baselineUsedObj: Record<string, string> = {};
  for (const [k, v] of [...mergedTreeRes.baselineUsed.entries()].sort(([a], [b]) =>
    compareCodeUnits(a, b),
  )) {
    baselineUsedObj[k] = v;
  }

  const astDiff =
    mergedTreeRes.mergedAstDiff.trim().length > 0
      ? mergedTreeRes.mergedAstDiff
      : `${materials.map((m) => m.unifiedDiff.trimEnd()).join('\n')}\n`;

  const combinedAst = await analyzeCandidateTreeImportFirewall({
    repoRootDir,
    unifiedDiff: astDiff,
    touchedPaths: Object.keys(mergedTreeFilesObj),
    ...(Object.keys(baselineUsedObj).length > 0 ? { baselineFileOverrides: baselineUsedObj } : {}),
    ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
  });

  if (!combinedAst.firewallPassed) {
    const reason = `Combined regression candidate tree failed AST/import firewall: ${combinedAst.reasons.join('; ')}`;
    await bus.recordDeniedAudit({
      companyId: input.companyId,
      principalId: input.actorPrincipalId,
      operation: 'VerifyStep',
      targetType: 'combined_regression_attestation',
      targetId: mutexGroup,
      reason,
      metadata: {
        action: 'run_combined_regression_attestation',
        proposalIds: sortedProposalIds,
        mergedTreeSha256,
        violatedDomains: combinedAst.violatedDomains,
        astViolations: combinedAst.astViolations,
        unresolvedImports: combinedAst.unresolvedImports,
        protectedDependencies: combinedAst.protectedDependencies,
      },
    });
    throw new OpcError('FORBIDDEN', reason, {
      mutexGroup,
      proposalIds: sortedProposalIds,
      reasons: combinedAst.reasons,
    });
  }

  // Also check each proposal individually via AST firewall + coupled domain rules
  const touchedSubsystemsCombined: string[] = [];
  for (const m of materials) {
    const singleAst = await analyzeCandidateTreeImportFirewall({
      repoRootDir,
      unifiedDiff: m.unifiedDiff,
      touchedPaths: [],
      ...(Object.keys(baselineUsedObj).length > 0 ? { baselineFileOverrides: baselineUsedObj } : {}),
      ...(sandboxRunner !== undefined ? { sandboxRunner } : {}),
    });
    const singleDomain = inspectSystemPatchFirewallAndAst({
      unifiedDiff: m.unifiedDiff,
      lineageTargetRefs: [m.scopeRef],
      lineageClosureComplete: true,
      mutexGroup,
      overlappingMutexRolloutCount: 0,
      combinedRegressionPassed: false,
    });
    if (!singleAst.firewallPassed || !singleDomain.allowed) {
      const reasons = mergeUniqueStrings(singleAst.reasons, singleDomain.reasons);
      const reason = `Proposal ${m.proposalId} failed combined regression firewall: ${reasons.join('; ')}`;
      await bus.recordDeniedAudit({
        companyId: input.companyId,
        principalId: input.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: m.proposalId,
        reason,
        metadata: {
          action: 'run_combined_regression_attestation',
          proposalId: m.proposalId,
          violatedDomains: mergeUniqueStrings(singleAst.violatedDomains, singleDomain.violatedDomains),
          astViolations: mergeAstViolations(singleAst.astViolations, singleDomain.astViolations),
        },
      });
      throw new OpcError('FORBIDDEN', reason, { proposalId: m.proposalId, mutexGroup, reasons });
    }
    touchedSubsystemsCombined.push(m.scopeRef);
  }

  // Run consolidated clean-sandbox CI verification ONCE on the single reconstructed merged tree
  let totalSampleSize = 0;
  let totalObservedPasses = 0;
  const imageDigests: string[] = [];
  const ciReceiptsSummary: Record<string, unknown>[] = [];

  if (ciVerifier.verifyCombinedTree !== undefined) {
    const combinedCiRes = await ciVerifier.verifyCombinedTree({
      companyId: input.companyId,
      mutexGroup,
      mergedTreeSha256,
      mergedTreeFiles: mergedTreeFilesObj,
      baselineFiles: baselineUsedObj,
      proposals: materials.map((m) => ({
        proposalId: m.proposalId,
        scopeRef: m.scopeRef,
        baselineHash: m.baselineHash,
        candidateHash: m.candidateHash,
        unifiedDiff: m.unifiedDiff,
        diffDigest: m.diffDigest,
        sourceDigest: m.sourceDigest,
        sandboxImageDigest: m.sandboxImageDigest,
      })),
      networkMode: 'none',
      env: {},
      minRequiredSamples,
    });

    if (combinedCiRes.networkMode !== 'none' || combinedCiRes.prodCredsPresent !== false) {
      const reason = `Combined regression CI violated sandbox isolation invariants for mutexGroup '${mutexGroup}'`;
      await bus.recordDeniedAudit({
        companyId: input.companyId,
        principalId: input.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: mutexGroup,
        reason,
        metadata: {
          action: 'run_combined_regression_attestation',
          mergedTreeSha256,
          networkMode: combinedCiRes.networkMode,
          prodCredsPresent: combinedCiRes.prodCredsPresent,
        },
      });
      throw new OpcError('FORBIDDEN', reason, { mutexGroup, proposalIds: sortedProposalIds });
    }

    const sSize = assertNonNegativeSafeInt(combinedCiRes.sampleSize, 'combinedCiResult.sampleSize');
    const oPasses = assertNonNegativeSafeInt(
      combinedCiRes.observedPasses,
      'combinedCiResult.observedPasses',
    );
    const uCount = assertNonNegativeSafeInt(
      combinedCiRes.unknownCount,
      'combinedCiResult.unknownCount',
    );
    if (uCount > sSize || oPasses > sSize - uCount) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Closed sample conservation violated during combined regression CI for mutexGroup '${mutexGroup}'`,
        { mutexGroup, sampleSize: sSize, observedPasses: oPasses, unknownCount: uCount },
      );
    }

    if (
      combinedCiRes.verdict !== 'PASS' ||
      uCount !== 0 ||
      sSize < minRequiredSamples ||
      sSize <= 0 ||
      oPasses !== sSize
    ) {
      const reason = `Combined regression CI failed on merged tree (${mergedTreeSha256}): verdict=${combinedCiRes.verdict}, sampleSize=${sSize}, observedPasses=${oPasses}, unknownCount=${uCount}${combinedCiRes.logs ? ` (${combinedCiRes.logs})` : ''}`;
      await bus.recordDeniedAudit({
        companyId: input.companyId,
        principalId: input.actorPrincipalId,
        operation: 'VerifyStep',
        targetType: 'combined_regression_attestation',
        targetId: mutexGroup,
        reason,
        metadata: {
          action: 'run_combined_regression_attestation',
          mergedTreeSha256,
          proposalIds: sortedProposalIds,
          verdict: combinedCiRes.verdict,
          sampleSize: sSize,
          observedPasses: oPasses,
          unknownCount: uCount,
        },
      });
      throw new OpcError('FORBIDDEN', reason, {
        mutexGroup,
        proposalIds: sortedProposalIds,
        mergedTreeSha256,
        verdict: combinedCiRes.verdict,
        sampleSize: sSize,
        observedPasses: oPasses,
        unknownCount: uCount,
      });
    }

    totalSampleSize = sSize;
    totalObservedPasses = oPasses;
    imageDigests.push(
      assertNonEmptyText(
        combinedCiRes.sandboxImageDigest || materials[0]!.sandboxImageDigest,
        'sandboxImageDigest',
      ),
    );
    ciReceiptsSummary.push({
      mode: 'combined_merged_tree',
      mergedTreeSha256,
      sampleSize: sSize,
      observedPasses: oPasses,
      unknownCount: uCount,
      verdict: combinedCiRes.verdict,
      sandboxImageDigest: imageDigests[0],
      coveredProposals: materials.map((m) => ({
        proposalId: m.proposalId,
        candidateHash: m.candidateHash,
        scopeRef: m.scopeRef,
        baselineHash: m.baselineHash,
      })),
    });
  } else {
    for (const m of materials) {
      const ciRes = await ciVerifier.verifyCandidateInSandbox({
        companyId: input.companyId,
        proposalId: m.proposalId,
        scopeRef: m.scopeRef,
        baselineHash: m.baselineHash,
        candidateHash: m.candidateHash,
        unifiedDiff: m.unifiedDiff,
        diffDigest: m.diffDigest,
        sourceDigest: m.sourceDigest,
        dependenciesLockDigest: m.dependenciesLockDigest,
        sandboxImageDigest: m.sandboxImageDigest,
        networkMode: 'none',
        env: {},
        task: {
          minRequiredSamples,
        },
      });

      if (ciRes.networkMode !== 'none' || ciRes.prodCredsPresent !== false) {
        const reason = `Combined regression CI violated sandbox isolation invariants for proposal ${m.proposalId}`;
        await bus.recordDeniedAudit({
          companyId: input.companyId,
          principalId: input.actorPrincipalId,
          operation: 'VerifyStep',
          targetType: 'combined_regression_attestation',
          targetId: m.proposalId,
          reason,
          metadata: {
            action: 'run_combined_regression_attestation',
            networkMode: ciRes.networkMode,
            prodCredsPresent: ciRes.prodCredsPresent,
          },
        });
        throw new OpcError('FORBIDDEN', reason, { proposalId: m.proposalId, mutexGroup });
      }

      const sSize = assertNonNegativeSafeInt(ciRes.sampleSize, 'ciResult.sampleSize');
      const oPasses = assertNonNegativeSafeInt(ciRes.observedPasses, 'ciResult.observedPasses');
      const uCount = assertNonNegativeSafeInt(ciRes.unknownCount, 'ciResult.unknownCount');
      if (uCount > sSize || oPasses > sSize - uCount) {
        throw new OpcError(
          'VALIDATION_ERROR',
          `Closed sample conservation violated during combined regression CI for proposal ${m.proposalId}`,
          { proposalId: m.proposalId, sampleSize: sSize, observedPasses: oPasses, unknownCount: uCount },
        );
      }

      if (
        ciRes.verdict !== 'PASS' ||
        uCount !== 0 ||
        sSize < minRequiredSamples ||
        sSize <= 0 ||
        oPasses !== sSize
      ) {
        throw new OpcError(
          'FORBIDDEN',
          `Combined regression CI failed for proposal ${m.proposalId}: verdict=${ciRes.verdict}, sampleSize=${sSize}, observedPasses=${oPasses}, unknownCount=${uCount}${ciRes.logs ? ` (${ciRes.logs})` : ''}`,
          {
            proposalId: m.proposalId,
            mutexGroup,
            verdict: ciRes.verdict,
            sampleSize: sSize,
            observedPasses: oPasses,
            unknownCount: uCount,
          },
        );
      }

      totalSampleSize += sSize;
      totalObservedPasses += oPasses;
      imageDigests.push(
        assertNonEmptyText(ciRes.sandboxImageDigest || m.sandboxImageDigest, 'sandboxImageDigest'),
      );
      ciReceiptsSummary.push({
        proposalId: m.proposalId,
        candidateHash: m.candidateHash,
        scopeRef: m.scopeRef,
        baselineHash: m.baselineHash,
        sampleSize: sSize,
        observedPasses: oPasses,
        unknownCount: uCount,
        verdict: ciRes.verdict,
        sandboxImageDigest: imageDigests[imageDigests.length - 1],
      });
    }
  }

  const uniqueImageDigests = [...new Set(imageDigests)].sort(compareCodeUnits);
  const effectiveSandboxImageDigest =
    uniqueImageDigests.length === 1
      ? uniqueImageDigests[0]!
      : `multi:${sha256Canonical(uniqueImageDigests)}`;

  const coveredPairsForReceipt = materials
    .map((m) => ({ proposalId: m.proposalId, candidateHash: m.candidateHash }))
    .sort((a, b) => compareCodeUnits(a.proposalId, b.proposalId));

  const ciReceiptDigest = sha256Canonical({
    mutexGroup,
    mergedTreeSha256,
    coveredProposals: coveredPairsForReceipt,
    firewallPassed: true,
    astVisitedNodes: combinedAst.visitedNodes,
    touchedPaths: combinedAst.touchedPaths,
    ciReceiptsSummary,
  });

  const expectedBindings: Record<string, { readonly candidateHash: string; readonly diffDigest: string }> = {};
  for (const m of materials) {
    expectedBindings[m.proposalId] = {
      candidateHash: m.candidateHash,
      diffDigest: m.diffDigest,
    };
  }

  // Phase 3 (Single atomic VerifyStep commit): Re-lock & persist immutable opc.combined_regression_attestation
  return await executeWithDeniedAudit(
    async (setDeniedAudit) =>
      await bus.execute<CombinedRegressionAttestationView>({
        command: 'VerifyStep',
        companyId: input.companyId,
        actorPrincipalId: input.actorPrincipalId,
        idempotencyKey: `${input.idempotencyKey}:verify`,
        payload: {
          action: 'run_combined_regression_commit',
          ...canonicalCombinedParams,
          mergedTreeSha256,
          ciReceiptDigest,
          sampleSize: totalSampleSize,
          observedPasses: totalObservedPasses,
        },
        resolveAuthContext: async (tx) =>
          await resolveCombinedProposalsVerifyAuthContext(tx, sortedProposalIds, setDeniedAudit),
        handler: async (tx) => {
          const lockedMaterials = await loadAndVerifyCombinedProposalsInTx({
            client: tx.client,
            companyId: tx.companyId,
            actorPrincipalId: tx.actor.principalId,
            actorKind: tx.actor.kind,
            mutexGroup,
            sortedProposalIds,
            proposalDiffs: input.proposalDiffs,
            artifactStore,
            expectedBindings,
            setDeniedAudit,
          });

          const coveredProposals: CombinedRegressionCoveredProposal[] = lockedMaterials
            .map((m) => ({
              proposalId: m.proposalId,
              candidateHash: m.candidateHash,
            }))
            .sort((a, b) => compareCodeUnits(a.proposalId, b.proposalId));

          const scopeBaselines: Record<string, string> = {};
          for (const m of [...lockedMaterials].sort((a, b) => compareCodeUnits(a.scopeRef, b.scopeRef))) {
            scopeBaselines[m.scopeRef] = m.baselineHash;
          }

          const attestationIdValue = randomUUID();
          const attestationDigest = sha256Canonical({
            companyId: tx.companyId,
            mutexGroup,
            coveredProposals,
            scopeBaselines,
            mergedTreeSha256,
            sandboxImageDigest: effectiveSandboxImageDigest,
            networkMode: 'none',
            prodCredsPresent: false,
            firewallPassed: true,
            sampleSize: totalSampleSize,
            observedPasses: totalObservedPasses,
            unknownCount: 0,
            verdict: 'PASS',
            ciReceiptDigest,
            verifierPrincipalId: tx.actor.principalId,
          });

          const attRes = await tx.client.query<RawCombinedRegressionAttestationRow>(
            `INSERT INTO opc.combined_regression_attestation (
               id, company_id, mutex_group, covered_proposals_json, scope_baselines_json,
               merged_tree_sha256, sandbox_image_digest, network_mode, prod_creds_present, firewall_passed,
               sample_size, observed_passes, unknown_count, verdict, ci_receipt_digest,
               verifier_principal_id, attestation_digest, recorded_at
             ) VALUES (
               $1, $2, $3, $4::jsonb, $5::jsonb,
               $6, $7, 'none', false, true,
               $8, $9, 0, 'PASS', $10,
               $11, $12, $13::timestamptz
             )
             RETURNING ${COMBINED_REGRESSION_ATTESTATION_COLUMNS}`,
            [
              attestationIdValue,
              tx.companyId,
              mutexGroup,
              canonicalizeJson(coveredProposals),
              canonicalizeJson(scopeBaselines),
              mergedTreeSha256,
              effectiveSandboxImageDigest,
              totalSampleSize,
              totalObservedPasses,
              ciReceiptDigest,
              tx.actor.principalId,
              attestationDigest,
              tx.nowIso,
            ],
          );

          const attestationView = mapCombinedRegressionAttestationRow(attRes.rows[0]!);

          return {
            result: attestationView,
            receiptResult: serializeForReceipt(attestationView) as CombinedRegressionAttestationView,
            targetType: 'combined_regression_attestation',
            targetId: attestationView.attestationId,
            auditSummary: `Recorded combined regression attestation ${attestationView.attestationId} for mutexGroup=${mutexGroup} covering ${coveredProposals.length} proposals`,
            auditMetadata: {
              attestationId: attestationView.attestationId,
              mutexGroup,
              proposalIds: coveredProposals.map((p) => p.proposalId),
              mergedTreeSha256: attestationView.mergedTreeSha256,
              sampleSize: attestationView.sampleSize,
              observedPasses: attestationView.observedPasses,
              unknownCount: attestationView.unknownCount,
              ciReceiptDigest,
            },
            events: [
              {
                eventType: 'COMBINED_REGRESSION_ATTESTATION_RECORDED',
                aggregateType: 'combined_regression_attestation',
                aggregateId: attestationView.attestationId,
                correlationKey: mutexGroup,
                payload: {
                  attestationId: attestationView.attestationId,
                  mutexGroup: attestationView.mutexGroup,
                  coveredProposals: attestationView.coveredProposals,
                  scopeBaselines: attestationView.scopeBaselines,
                  mergedTreeSha256: attestationView.mergedTreeSha256,
                  sandboxImageDigest: attestationView.sandboxImageDigest,
                  networkMode: attestationView.networkMode,
                  prodCredsPresent: attestationView.prodCredsPresent,
                  firewallPassed: attestationView.firewallPassed,
                  sampleSize: attestationView.sampleSize,
                  observedPasses: attestationView.observedPasses,
                  unknownCount: attestationView.unknownCount,
                  verdict: attestationView.verdict,
                  ciReceiptDigest: attestationView.ciReceiptDigest,
                  verifierPrincipalId: attestationView.verifierPrincipalId,
                  attestationDigest: attestationView.attestationDigest,
                  recordedAtIso: attestationView.recordedAtIso,
                },
              },
            ],
          };
        },
      }),
    bus,
  );
}
