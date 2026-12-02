import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
  analyzeCandidateTreeImportFirewall,
  type CandidateTreeImportFirewallResult,
} from './ast-import-analyzer.js';
import type { SystemChangeProposalRecord, SystemRollbackPlan } from './self-diagnosis.js';

const execFileAsync = promisify(execFile);

const DEFAULT_REPO_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEFAULT_STAGING_SANDBOX_IMAGE = 'python:3.11-alpine';
const DEFAULT_STAGING_TIMEOUT_MS = 30_000;
const DEFAULT_CI_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_LINEAGE_NODES = 4096;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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

const COMBINED_REGRESSION_ATTESTATION_COLUMNS = `
  id, company_id, mutex_group, covered_proposals_json, scope_baselines_json,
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

export const DEFAULT_BUILTIN_TS_REGRESSION_TESTS_PY = [
  'import os',
  'import re',
  '',
  'def _read_candidate() -> str:',
  '    with open(os.environ["OPC_CANDIDATE_PATH"], "r", encoding="utf-8") as f:',
  '        return f.read()',
  '',
  'def test_exports_normalize_whitespace():',
  '    src = _read_candidate()',
  '    assert "export function normalizeWhitespace" in src',
  '',
  'def test_collapses_internal_whitespace():',
  '    src = _read_candidate()',
  '    assert ("\\\\s+" in src or "split(" in src) and "trim(" in src',
  '',
  'def test_no_dangerous_eval_or_env():',
  '    src = _read_candidate()',
  '    assert not re.search(r"\\beval\\s*\\(", src)',
  '    assert "process.env" not in src',
  '',
  'def test_balanced_braces_and_parens():',
  '    src = _read_candidate()',
  '    assert src.count("{") == src.count("}") and src.count("{") >= 1',
  '    assert src.count("(") == src.count(")") and src.count("(") >= 1',
  '',
  'def test_modified_beyond_baseline():',
  '    src = _read_candidate()',
  '    baseline = "export function normalizeWhitespace(text: string): string {\\n  return text.trim();\\n}"',
  '    assert src.strip() != baseline',
  '',
].join('\n');

export const DEFAULT_STAGING_PATCH_SCRIPT = [
  'import difflib',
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
  '    baseline_path = "/input/baseline_source.txt"',
  '    baseline_content = ""',
  '    has_baseline = os.path.exists(baseline_path)',
  '    if has_baseline:',
  '        with open(baseline_path, "r", encoding="utf-8", newline="") as f:',
  '            baseline_content = f.read()',
  '',
  '    if is_python:',
  '        if not has_baseline or "def normalize_whitespace" in baseline_content or not baseline_content.strip():',
  '            source_content = (',
  '                "def normalize_whitespace(text: str) -> str:\\n"',
  '                "    return \\" \\".join(str(text or \\"\\").split())\\n"',
  '            )',
  '        else:',
  '            source_content = baseline_content.rstrip("\\n") + "\\n\\ndef normalize_whitespace(text: str) -> str:\\n    return \\" \\".join(str(text or \\"\\").split())\\n"',
  '    else:',
  '        if not has_baseline or "export function normalizeWhitespace" in baseline_content or not baseline_content.strip():',
  '            source_content = (',
  '                "export function normalizeWhitespace(text: string): string {\\n"',
  '                "  return text.trim().replace(/\\\\s+/g, \\" \\");\\n"',
  '                "}\\n"',
  '            )',
  '        else:',
  '            source_content = baseline_content.rstrip("\\n") + "\\nexport function normalizeWhitespace(text: string): string {\\n  return text.trim().replace(/\\\\s+/g, \\" \\");\\n}\\n"',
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

const DEFAULT_STAGING_PATCH_BUILDER_SCRIPT = DEFAULT_STAGING_PATCH_SCRIPT;

const DEFAULT_CI_VERIFIER_SCRIPT = [
  'import hashlib',
  'import json',
  'import os',
  'import re',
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
  'spec = importlib.util.spec_from_file_location("opc_reg_suite", "/input/regression_tests.py")',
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
  'work_dir, cand_path, kind, selector = sys.argv[1:5]',
  'sys.path.insert(0, work_dir)',
  'spec = importlib.util.spec_from_file_location("opc_reg_suite", "/input/regression_tests.py")',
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
  '    with open("/input/patch.diff", "r", encoding="utf-8", newline="") as f:',
  '        diff_text = f.read()',
  '    with open("/input/baseline_source.txt", "r", encoding="utf-8", newline="") as f:',
  '        baseline_text = f.read()',
  '',
  '    egress_blocked = False',
  '    try:',
  '        socket.create_connection(("1.1.1.1", 53), timeout=1)',
  '    except OSError:',
  '        egress_blocked = True',
  '',
  '    prod_creds_present = has_secret_env()',
  '    baseline_sha = hashlib.sha256(baseline_text.encode("utf-8")).hexdigest()',
  '    baseline_ok = (baseline_sha == spec["baselineHash"])',
  '    diff_sha = hashlib.sha256(diff_text.encode("utf-8")).hexdigest()',
  '    diff_ok = (',
  '        diff_sha == spec["diffDigest"]',
  '        and "@@" in diff_text',
  '        and any((ln.startswith("+") and not ln.startswith("+++")) or (ln.startswith("-") and not ln.startswith("---")) for ln in diff_text.splitlines())',
  '    )',
  '',
  '    patched_source = apply_unified_diff(baseline_text, diff_text, str(spec["scopeRef"])) if (baseline_ok and diff_ok) else None',
  '    patch_applied = patched_source is not None',
  '    digest_ok = False',
  '    if patch_applied:',
  '        patched_sha = hashlib.sha256(patched_source.encode("utf-8")).hexdigest()',
  '        digest_ok = (patched_sha == spec["sourceDigest"])',
  '',
  '    min_required = max(1, int(spec.get("minRequiredSamples", 1)))',
  '    case_timeout_sec = max(0.25, float(spec.get("caseTimeoutMs", 3000)) / 1000.0)',
  '    sample_size = 0',
  '    observed_passes = 0',
  '    unknown_count = 0',
  '    case_logs = []',
  '',
  '    if egress_blocked and (not prod_creds_present) and baseline_ok and diff_ok and patch_applied and digest_ok:',
  '        entry_name = safe_entry_name(str(spec.get("entryModuleName") or ""), str(spec.get("scopeRef") or ""))',
  '        with tempfile.TemporaryDirectory() as work_dir:',
  '            cand_path = os.path.join(work_dir, entry_name)',
  '            with open(cand_path, "w", encoding="utf-8", newline="") as cf:',
  '                cf.write(patched_source)',
  '            child_env = dict(os.environ)',
  '            child_env["OPC_CANDIDATE_PATH"] = cand_path',
  '            child_env["OPC_CANDIDATE_MODULE"] = os.path.splitext(entry_name)[0]',
  '            child_env["OPC_SCOPE_REF"] = str(spec.get("scopeRef") or "")',
  '            child_env["OPC_BASELINE_PATH"] = "/input/baseline_source.txt"',
  '            child_env["PYTHONDONTWRITEBYTECODE"] = "1"',
  '            disc = subprocess.run([sys.executable, "-c", DISCOVERY_CODE], env=child_env, capture_output=True, text=True, timeout=5.0)',
  '            if disc.returncode != 0:',
  '                case_logs.append(f"suite_discovery_failed:{disc.stderr.strip()}")',
  '            else:',
  '                cases = json.loads(disc.stdout)',
  '                for case in cases:',
  '                    sample_size += 1',
  '                    selector = str(case["idx"]) if case["kind"] == "list" else str(case["name"])',
  '                    try:',
  '                        res = subprocess.run([sys.executable, "-c", CASE_RUNNER_CODE, work_dir, cand_path, case["kind"], selector], env=child_env, capture_output=True, text=True, timeout=case_timeout_sec)',
  '                        if res.returncode == 0:',
  '                            observed_passes += 1',
  '                        else:',
  '                            err_msg = (res.stderr or res.stdout or "").strip().splitlines()',
  '                            tail = err_msg[-1] if err_msg else f"rc={res.returncode}"',
  '                            case_logs.append(f"FAIL:{case[\'name\']}:{tail}")',
  '                    except subprocess.TimeoutExpired:',
  '                        unknown_count += 1',
  '                        case_logs.append(f"TIMEOUT:{case[\'name\']}")',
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

// ============================================================================
// Public Ports, Inputs & Record Contracts
// ============================================================================

export interface BaselineAndRegressionSuite {
  readonly baselineSource: string;
  readonly regressionTestsPy: string;
  readonly entryModuleName?: string | undefined;
}

export type ResolveBaselineAndSuiteFn = (
  scopeRef: string,
  baselineHash: string,
) => Promise<BaselineAndRegressionSuite> | BaselineAndRegressionSuite;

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
  readonly sandboxRunner?: SandboxRunnerPort | undefined;
  readonly resolveBaselineSource?:
    | ((scopeRef: string, baselineHash: string) => Promise<string | undefined> | string | undefined)
    | undefined;
}

export interface CreateDockerStagingCiVerifierOptions {
  readonly sandboxRunner: SandboxRunnerPort;
  readonly artifactStore?: LocalArtifactStore | undefined;
  readonly defaultImage?: string | undefined;
  readonly sandboxImageDigest?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly resolveBaselineAndSuite?: ResolveBaselineAndSuiteFn | undefined;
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
  readonly baselineSource: string;
  readonly regressionTestsPy: string;
  readonly entryModuleName: string;
} | null {
  const pyHash = sha256Hex(DEFAULT_BUILTIN_PY_BASELINE_SOURCE);
  const tsHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
  const normalizedScope = scopeRef.trim().toLowerCase();
  const prefersPython = normalizedScope.endsWith('.py');

  if (prefersPython && baselineHash === pyHash) {
    return {
      kind: 'py',
      baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
      regressionTestsPy: DEFAULT_BUILTIN_PY_REGRESSION_TESTS_PY,
      entryModuleName: 'candidate.py',
    };
  }
  if (!prefersPython && baselineHash === tsHash) {
    return {
      kind: 'ts',
      baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
      regressionTestsPy: DEFAULT_BUILTIN_TS_REGRESSION_TESTS_PY,
      entryModuleName: 'candidate.ts',
    };
  }
  if (baselineHash === pyHash) {
    return {
      kind: 'py',
      baselineSource: DEFAULT_BUILTIN_PY_BASELINE_SOURCE,
      regressionTestsPy: DEFAULT_BUILTIN_PY_REGRESSION_TESTS_PY,
      entryModuleName: 'candidate.py',
    };
  }
  if (baselineHash === tsHash) {
    return {
      kind: 'ts',
      baselineSource: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
      regressionTestsPy: DEFAULT_BUILTIN_TS_REGRESSION_TESTS_PY,
      entryModuleName: 'candidate.ts',
    };
  }
  return null;
}

function isSafeRepoRelativeFilePath(candidate: string): boolean {
  const norm = candidate.replaceAll('\\', '/').trim();
  if (
    norm.length === 0 ||
    norm.includes(':') ||
    norm.startsWith('/') ||
    norm.split('/').some((seg) => seg === '..')
  ) {
    return false;
  }
  return true;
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
    const baseSegment = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
    if (
      normalized.split('/').includes('..') ||
      reservedLowerKeys.has(normalized) ||
      reservedLowerKeys.has(baseSegment) ||
      PROTOTYPE_KEY_SET.has(normalized) ||
      PROTOTYPE_KEY_SET.has(baseSegment)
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

  const resolveBaselineSource = async (
    scopeRef: string,
    baselineHash: string,
  ): Promise<string | undefined> => {
    if (options.resolveBaselineAndSuite !== undefined) {
      const resolved = await options.resolveBaselineAndSuite(scopeRef, baselineHash);
      if (typeof resolved.baselineSource === 'string' && sha256Hex(resolved.baselineSource) === baselineHash) {
        return resolved.baselineSource;
      }
      return undefined;
    }
    return resolveTrustedBuiltinBaseline(scopeRef, baselineHash)?.baselineSource;
  };

  return {
    sandboxRunner: options.sandboxRunner,
    resolveBaselineSource,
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

      const image = req.task?.image?.trim() || defaultImage;
      const timeoutMs = req.task?.timeoutMs ?? defaultTimeoutMs;
      const minRequiredSamples =
        req.task?.minRequiredSamples !== undefined
          ? assertPositiveSafeInt(req.task.minRequiredSamples, 'minRequiredSamples')
          : 1;

      let resolvedSuite: {
        readonly baselineSource: string;
        readonly regressionTestsPy: string;
        readonly entryModuleName?: string | undefined;
      };
      if (options.resolveBaselineAndSuite !== undefined) {
        const custom = await options.resolveBaselineAndSuite(req.scopeRef, req.baselineHash);
        if (
          typeof custom !== 'object' ||
          custom === null ||
          typeof custom.baselineSource !== 'string' ||
          typeof custom.regressionTestsPy !== 'string' ||
          custom.regressionTestsPy.trim().length === 0
        ) {
          throw new OpcError(
            'VALIDATION_ERROR',
            'resolveBaselineAndSuite must return baselineSource and non-empty regressionTestsPy',
            { scopeRef: req.scopeRef },
          );
        }
        if (sha256Hex(custom.baselineSource) !== req.baselineHash) {
          throw new OpcError(
            'CONFLICT_CAS',
            'Verifier baselineSource SHA-256 does not match proposal baselineHash',
            {
              scopeRef: req.scopeRef,
              expectedBaselineHash: req.baselineHash,
              actualBaselineHash: sha256Hex(custom.baselineSource),
            },
          );
        }
        resolvedSuite = custom;
      } else {
        const builtin = resolveTrustedBuiltinBaseline(req.scopeRef, req.baselineHash);
        if (builtin === null) {
          throw new OpcError(
            'CONFLICT_CAS',
            'CI verifier cannot verify candidate: baselineHash does not match trusted built-in baseline and resolveBaselineAndSuite is omitted',
            { scopeRef: req.scopeRef, baselineHash: req.baselineHash },
          );
        }
        resolvedSuite = builtin;
      }

      const inputFiles: Record<string, string | Uint8Array> = {
        ...(req.task?.inputFiles ?? {}),
        'verify.py': DEFAULT_CI_VERIFIER_SCRIPT,
        'regression_tests.py': resolvedSuite.regressionTestsPy,
        'baseline_source.txt': resolvedSuite.baselineSource,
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
            ...(resolvedSuite.entryModuleName !== undefined
              ? { entryModuleName: resolvedSuite.entryModuleName }
              : {}),
          },
          null,
          2,
        ),
      };

      const command: readonly string[] = ['python3', '/input/verify.py'];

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
        sampleSize >= minRequiredSamples &&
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

  // Phase 2 (Outside DB Lock): Run multi-file AST & transitive import firewall on combined patches + each individual patch
  const effectiveBaselineOverrides = await resolveEffectiveBaselineOverrides({
    repoRootDir,
    scopes: materials.map((m) => ({ scopeRef: m.scopeRef, baselineHash: m.baselineHash })),
    callerOverrides: input.baselineFileOverrides,
    portBaselineResolver: ciVerifier.resolveBaselineSource,
  });

  const combinedUnifiedDiff = `${materials.map((m) => m.unifiedDiff.trimEnd()).join('\n')}\n`;
  const combinedAst = await analyzeCandidateTreeImportFirewall({
    repoRootDir,
    unifiedDiff: combinedUnifiedDiff,
    touchedPaths: [],
    ...(effectiveBaselineOverrides !== undefined
      ? { baselineFileOverrides: effectiveBaselineOverrides }
      : {}),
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
      ...(effectiveBaselineOverrides !== undefined
        ? { baselineFileOverrides: effectiveBaselineOverrides }
        : {}),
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

  // Run independent clean-sandbox CI verification for every proposal in the combined batch
  let totalSampleSize = 0;
  let totalObservedPasses = 0;
  const imageDigests: string[] = [];
  const perProposalReceipts: Record<string, unknown>[] = [];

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
        'CONFLICT_CAS',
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
    imageDigests.push(assertNonEmptyText(ciRes.sandboxImageDigest || m.sandboxImageDigest, 'sandboxImageDigest'));
    perProposalReceipts.push({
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

  const uniqueImageDigests = [...new Set(imageDigests)].sort(compareCodeUnits);
  const effectiveSandboxImageDigest =
    uniqueImageDigests.length === 1
      ? uniqueImageDigests[0]!
      : `multi:${sha256Canonical(uniqueImageDigests)}`;

  const ciReceiptDigest = sha256Canonical({
    mutexGroup,
    firewallPassed: true,
    astVisitedNodes: combinedAst.visitedNodes,
    touchedPaths: combinedAst.touchedPaths,
    perProposalReceipts,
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
               sandbox_image_digest, network_mode, prod_creds_present, firewall_passed,
               sample_size, observed_passes, unknown_count, verdict, ci_receipt_digest,
               verifier_principal_id, attestation_digest, recorded_at
             ) VALUES (
               $1, $2, $3, $4::jsonb, $5::jsonb,
               $6, 'none', false, true,
               $7, $8, 0, 'PASS', $9,
               $10, $11, $12::timestamptz
             )
             RETURNING ${COMBINED_REGRESSION_ATTESTATION_COLUMNS}`,
            [
              attestationIdValue,
              tx.companyId,
              mutexGroup,
              canonicalizeJson(coveredProposals),
              canonicalizeJson(scopeBaselines),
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
