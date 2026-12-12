import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { canonicalizeJson } from '../../packages/shared/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const STATUS_INDEX_PATH = 'docs/governance/M0_STATUS_INDEX.json';
const EVAL_MANIFEST_PATH = 'docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json';
const BLK_C01_MANIFEST_PATH = 'docs/compliance/BLK_C01_REVIEW_MANIFEST.json';
const FOUNDER_DECISIONS_PATH = 'docs/governance/FOUNDER_DECISIONS.md';

const REQUIRED_MVP02_SOURCES = [
  'nist-nvd-cve-v2',
  'cisa-kev-catalog',
  'github-releases-ghsa',
  'arxiv-cc-by-oai',
  'ietf-rfc-index',
] as const;

const REQUIRED_GATE_IDS = [
  'M1-G01',
  'M1-G02',
  'M1-G03',
  'M1-G04',
  'M1-G05',
  'M1-G06',
  'M1-G07',
  'M1-G08',
  'M1-G09',
  'M1-G10',
] as const;

const REQUIRED_PROTECTED_BASES = ['main', 'fix/core-reliability-remediation'] as const;
const NVD_API_TOU_URL = 'https://nvd.nist.gov/developers/terms-of-use';

const AUTHORIZED_HUMAN_CAPTURE_AUTHORITIES = new Set([
  'HUMAN_RECAPTURED_UNDER_Q15',
  'HUMAN_VERIFIED_WITH_WRITTEN_Q15_AMENDMENT',
]);

// Pinned LF-normalized SQL content digests of the 11 baseline migrations (0000..0010) on verified baseline 5399b58.
// Note (A1:F-010): This unit check validates LF-normalized SQL content cross-platform across Windows (CRLF) and Linux CI (LF);
// tracked-file byte immutability is separately proven by `git diff 5399b58 -- migrations` and raw deployment checksums are
// enforced against `public.opc_schema_migrations` by `packages/kernel/src/db/migrate.ts:123`.
const PINNED_BASELINE_MIGRATIONS_LF_SHA256: Readonly<Record<string, string>> = {
  '0000_phase0_meta.sql': '1c365978128bc3089a88bd92aed2535abaa991f585ffdd9a937439b2a2905133',
  '0001_m1_kernel.sql': 'dbf5b9d7a649cd1d253e3d1d480bf0465370050f59938470279d52756a7b4076',
  '0002_m2_org_and_hr.sql': '3c1eddbc2a03f979ad852efd4757fefd0612fbed63a182da234f5c15cd563e75',
  '0003_m3_memory_capability_evolution.sql':
    '35f3b5f59b241ad2cc1923962efa9f91471bc3a5a0d58e6c434c3d32acfb01d4',
  '0004_m4_business_ops_and_reliability.sql':
    '1051f30591f1f0ff317fcb6909d84d3605eb9973d9389f8465d9dc5eb3e3b6a6',
  '0005_m5_maturity_and_continuity.sql':
    'b1d8be3e1038304a5c739e04c0fe1e1853ce395fc44214d3007ec5aa73507a67',
  '0006_m6_resource_optimization.sql':
    '13b9bd9a5cd7fcfb0281af81cd5c0ed3f11acd9ee29f9453c73eb8a50f134c18',
  '0007_m7_controlled_self_rd.sql':
    'a9a9cb4f85860f40a154dde217a71e3af813e17a4ff199a1923c584434394799',
  '0008_tier1_tier2_hardening.sql':
    'b0f0cdf56f04a0cad7760761d42d76c59686803c9ce51b7dde720230245db92b',
  '0009_founder_threads_and_media.sql':
    'b3ff795ba13ca4da86602be484f867aa69a9217e4ec318c9fff393a7dd706399',
  '0010_orchestration_clarification_replan.sql':
    'af430b87c72842ab524353739c7e431b9cf53dbe76106fc75dd09cd316ab1543',
};

const CANONICAL_Q13_CLAUSES = [
  'PostgreSQL is the sole authoritative persistent workflow business-state store throughout M1-M4.',
  'Temporal is NOT a second task, budget, or authorization authority.',
  'External orchestration must invoke authorized, idempotent OPC OS commands.',
  'Any future Temporal integration requires a separate ADR and explicit Founder approval.',
] as const;

const CANONICAL_Q13_RISKS = [
  'company_guard contention',
  'Long transaction duration',
  'PostgreSQL availability',
  'Outbox delivery semantics',
  'External action UNKNOWN reconciliation',
  'Cross-host Recovery Epoch Anchor under Q-14',
] as const;

const CANONICAL_Q13_EXCLUSIONS = [
  'RLS migration 0011 promotion',
  'Modification of opc_dev',
  'Production database role switching',
  'Production deployment',
  'External side effects',
  'Temporal integration',
  'M1 admission',
  'Automatic approval of Q-03, other ADRs, or SEM-DEP items',
] as const;

interface BranchProtectionPrRunEvidence {
  readonly run_id: number;
  readonly checks_passed: number;
  readonly checks_total: number;
}

interface BranchProtectionStatus {
  readonly status: string;
  readonly blocker: string;
  readonly enforcement_mechanism: 'rulesets' | 'classic' | null;
  readonly rulesets_count: number;
  readonly protected_branches_count: number;
  readonly required_protected_bases: readonly string[];
  readonly verified_protected_bases: readonly string[];
  readonly mode1_readback_verified: boolean;
  readonly mode1_readback_evidence_ref: string | null;
  readonly verified_pr_run_evidence_by_base: Readonly<
    Record<string, BranchProtectionPrRunEvidence>
  >;
  readonly base_branches_missing_ci_yml: readonly string[];
}

interface M0StatusIndex {
  readonly schema_version: string;
  readonly repository: string;
  readonly branch: string;
  readonly index_updated_at_utc: string;
  readonly stage_verdict: {
    readonly m0_stage_status: string;
    readonly m1_admission_status: string;
    readonly closure_readiness_verdict: string;
    readonly production_readiness: string;
    readonly real_production_business: number;
    readonly no_average_score_offsetting: boolean;
  };
  readonly pre_change_verified_baseline: {
    readonly commit_sha: string;
    readonly short_sha: string;
    readonly remote_ci: {
      readonly run_id: number;
      readonly run_number: number;
      readonly event: string;
      readonly app_id: number;
      readonly checks_passed: number;
      readonly checks_total: number;
      readonly conclusion: string;
      readonly ai_ux_live_auto_triggered: boolean;
      readonly jobs: readonly {
        readonly name: string;
        readonly id: number;
        readonly conclusion: string;
      }[];
    };
    readonly pr1_pull_request_ci_canary_flake?: {
      readonly run_id: number;
      readonly run_number: number;
      readonly event: string;
      readonly head_sha: string;
      readonly checks_passed: number;
      readonly checks_total: number;
      readonly conclusion: string;
      readonly ai_ux_live_auto_triggered: boolean;
      readonly failed_job: {
        readonly name: string;
        readonly id: number;
        readonly conclusion: string;
      };
    };
    readonly tracked_test_file_counts_on_baseline: {
      readonly packages_unit_test_ts: number;
      readonly tests_unit_ts: number;
      readonly tests_integration_ts: number;
      readonly tests_e2e_ts: number;
      readonly tests_browser_spec_ts: number;
      readonly total_tracked_test_and_spec_files: number;
      readonly default_ci_live_model_e2e: number;
    };
    readonly historical_ci_runs_preserved: readonly {
      readonly sha: string;
      readonly run_id: number;
      readonly result: string;
    }[];
  };
  readonly m0_closure_prep_layer: {
    readonly layered_on_verified_baseline_sha: string;
    readonly scope: string;
    readonly zero_production_code_or_migration_mutations: boolean;
    readonly zero_migration_mutations: boolean;
    readonly new_deliverables: readonly string[];
  };
  readonly founder_decisions: {
    readonly ledger_path: string;
    readonly sections_1_to_7_checked: number;
    readonly sections_1_to_7_unchecked: number;
    readonly sections_1_to_7_total: number;
    readonly actionable_total_excluding_mutually_exclusive_rls_plan_b: number;
    readonly resolved_slots_including_rls_plan_b: number;
    readonly bucket_1_m0_to_m1_mandatory_complete: boolean;
  };
  readonly q13_and_adr0016_boundaries: {
    readonly in_repo_adr_files_expected: readonly string[];
    readonly signed_adrs_count: number;
    readonly total_adrs_count: number;
    readonly four_binding_clauses: readonly string[];
    readonly non_commandbus_guarded_maintenance_transactions: readonly {
      readonly function: string;
      readonly location: string;
      readonly callers: readonly string[];
    }[];
    readonly additional_guarded_runtime_diagnostic_writes_cross_ref: readonly string[];
    readonly six_preserved_engineering_risks: readonly string[];
    readonly eight_explicit_out_of_scope_exclusions: readonly string[];
  };
  readonly m1_entry_gates: {
    readonly summary: {
      readonly total: number;
      readonly closed: number;
      readonly admission_decision_cleared_execution_deferred_to_m1_hardening: number;
      readonly conditional_non_blocking_partial: number;
      readonly hard_blocked: number;
      readonly pre_m1_engineering_hard_blockers_remaining: number;
    };
    readonly gates: readonly {
      readonly gate_id: string;
      readonly status: string;
      readonly hard_blocker_now: boolean;
    }[];
  };
  readonly api_authorization_matrix: {
    readonly total: number;
    readonly verified: number;
    readonly partial: number;
    readonly blocked: number;
    readonly not_started: number;
    readonly openapi_route_count: number;
  };
  readonly database_and_rls_state: {
    readonly active_migration_count: number;
    readonly unapproved_0011_in_active_migrations: number;
    readonly opc_table_count: number;
    readonly tenant_fk_count: number;
    readonly opc_dev_rls_enabled_tables: number;
    readonly opc_dev_untouched: boolean;
  };
  readonly evaluation_and_compliance_m1_g07: {
    readonly holdout_hash: string;
    readonly protocol_hash: string;
    readonly rubric_hash: string;
    readonly blk_c01_gate_timing: string;
    readonly current_live_ingestion_block_mechanism: string;
    readonly crawl_denied_runtime_contract: string;
    readonly required_source_count: number;
    readonly sources_with_zero_open_snapshot_gaps: number;
    readonly sources_with_advisory_currency_check_only: number;
    readonly sources_with_blocking_missing_snapshot: number;
    readonly verified_whitelist_count: number;
    readonly sources_human_legal_verified: number;
    readonly automated_ingestion_blocked: boolean;
    readonly required_sources: readonly string[];
  };
  readonly crossverify_six_role_adjudication: {
    readonly report_path: string;
    readonly host_family: string;
    readonly external_cross_family_reviewer: string;
    readonly audits: readonly {
      readonly audit_id: string;
      readonly decision_id: string;
      readonly discussion_thread_id?: string;
      readonly outcome: string;
    }[];
  };
  readonly branch_protection_m1_g08: BranchProtectionStatus;
  readonly canonical_documents: Record<string, string>;
}

interface EvalManifest {
  readonly holdout_hash: string;
  readonly protocol_hash: string;
  readonly rubric_hash: string;
  readonly blk_c01_gate_timing: string;
  readonly verified_whitelist_count: number;
}

interface BlkC01Manifest {
  readonly schema_version: string;
  readonly gate_id: string;
  readonly blocker_id: string;
  readonly gate_status: string;
  readonly blk_c01_gate_timing: string;
  readonly capture_authority: string;
  readonly verified_whitelist_count: number;
  readonly automated_ingestion_blocked: boolean;
  readonly current_live_ingestion_block_mechanism: string;
  readonly fail_closed_error_code: string;
  readonly crawl_denied_runtime_status: string;
  readonly required_source_count: number;
  readonly sources_with_zero_open_snapshot_gaps: number;
  readonly sources_with_advisory_currency_check_only: number;
  readonly sources_with_blocking_missing_snapshot: number;
  readonly sources_human_legal_verified: number;
  readonly sources: readonly {
    readonly source_id: string;
    readonly rights_file: string;
    readonly legal_review_status: string;
    readonly whitelist_active: boolean;
    readonly archived_snapshot_count: number;
    readonly blocking_missing_snapshot_count: number;
    readonly advisory_currency_check_count: number;
    readonly missing_or_blocked_count: number;
    readonly snapshots: readonly {
      readonly rel_path: string;
      readonly source_url: string;
      readonly bytes: number;
      readonly sha256: string;
    }[];
  }[];
}

interface SourceRights {
  readonly schema_version: string;
  readonly gate_id: string;
  readonly blocker_id: string;
  readonly source_id: string;
  readonly capture_authority: string;
  readonly endpoint_fetched_by_agent: boolean;
  readonly legal_review_status: string;
  readonly whitelist_active: boolean;
  readonly automated_ingestion_authorized: boolean;
  readonly commercial_synthesis_permitted: boolean | null;
  readonly verified_by: string | null;
  readonly verified_at_utc: string | null;
  readonly review_expiry_utc: string | null;
  readonly q15_amendment_ref?: string | null;
  readonly ietf_currency_determination?: {
    readonly status: 'CURRENT_CONFIRMED' | 'SUPERSEDED_ARCHIVED';
    readonly determined_by: string;
    readonly determined_at_utc: string;
    readonly successor_snapshot_rel_path?: string | null;
  } | null;
  readonly archived_official_snapshots: readonly {
    readonly rel_path: string;
    readonly source_url: string;
    readonly bytes: number;
    readonly sha256: string;
  }[];
  readonly missing_or_blocked_official_snapshots: readonly {
    readonly source_url: string;
    readonly status: string;
    readonly blocking_for_archival_completeness?: boolean;
  }[];
  readonly human_signoff: {
    readonly status: string;
    readonly signed_by: string | null;
    readonly decision: string | null;
  };
}

interface ParsedGateRow {
  readonly gateId: string;
  readonly normalizedStatus: 'CLOSED' | 'ADMISSION_DECISION_CLEARED' | 'PARTIAL' | 'BLOCKED';
  readonly hardBlockerCell: string;
}

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relPath), 'utf8')) as T;
}

function readText(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
}

function sha256File(relPath: string): {
  readonly bytes: number;
  readonly sha256: string;
  readonly buffer: Buffer;
} {
  const buffer = readFileSync(resolve(REPO_ROOT, relPath));
  return {
    bytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    buffer,
  };
}

function extractLiveStatusPreamble(markdown: string): string {
  const sectionMatch = markdown.match(/\r?\n(?:---\r?\n|##\s+(?:1\.|§1\.))/);
  if (sectionMatch?.index !== undefined && sectionMatch.index > 200) {
    return markdown.slice(0, sectionMatch.index);
  }
  return markdown.slice(0, 8000);
}

function sha256LfNormalizedText(relPath: string): string {
  const lf = readText(relPath).replace(/\r\n/g, '\n');
  return createHash('sha256').update(lf, 'utf8').digest('hex');
}

function normalizeGateStatusCell(
  rawCell: string,
): 'CLOSED' | 'ADMISSION_DECISION_CLEARED' | 'PARTIAL' | 'BLOCKED' {
  const cleaned = rawCell.replace(/\*\*/g, '').replace(/`/g, '').trim();
  if (/^CLOSED\b/i.test(cleaned)) return 'CLOSED';
  if (/^ADMISSION(?:\s+DECISION)?\s+CLEARED\b/i.test(cleaned)) return 'ADMISSION_DECISION_CLEARED';
  if (/^PARTIAL\b/i.test(cleaned)) return 'PARTIAL';
  if (/^BLOCKED\b/i.test(cleaned)) return 'BLOCKED';
  throw new Error(`Unable to normalize leading gate status token from cell: ${rawCell}`);
}

function parseGateTableStrict(
  markdown: string,
  statusColumnIndex: number,
  blockerColumnIndex: number,
): Map<string, ParsedGateRow> {
  const rows = new Map<string, ParsedGateRow>();
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^\|\s*\*\*`(M1-G\d{2})`\*\*\s*\|/);
    if (!match) continue;
    const gateId = match[1]!;
    if (rows.has(gateId)) {
      throw new Error(`Duplicate gate row detected for ${gateId}`);
    }
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.trim());
    const statusCell = cells[statusColumnIndex];
    const blockerCell = cells[blockerColumnIndex];
    if (statusCell === undefined || blockerCell === undefined) {
      throw new Error(`Incomplete gate table row for ${gateId}`);
    }
    rows.set(gateId, {
      gateId,
      normalizedStatus: normalizeGateStatusCell(statusCell),
      hardBlockerCell: blockerCell,
    });
  }
  return rows;
}

/**
 * Evaluates whether a single BLK-C01 source-rights record carries complete, valid, unexpired
 * human Founder/Legal closure evidence (A2:F-009 & A3:F-002).
 */
function evaluateSourceLegalCompletion(rights: SourceRights, referenceNowIso: string): boolean {
  if (rights.endpoint_fetched_by_agent) return false;
  if (!AUTHORIZED_HUMAN_CAPTURE_AUTHORITIES.has(rights.capture_authority)) return false;
  if (
    rights.capture_authority === 'HUMAN_VERIFIED_WITH_WRITTEN_Q15_AMENDMENT' &&
    (!rights.q15_amendment_ref || rights.q15_amendment_ref.trim().length === 0)
  ) {
    return false;
  }
  if (!rights.verified_by || rights.verified_by.trim().length === 0) return false;
  if (!rights.human_signoff.signed_by || rights.human_signoff.signed_by.trim().length === 0) {
    return false;
  }
  if (rights.human_signoff.decision !== 'APPROVED') return false;
  if (rights.commercial_synthesis_permitted !== true) return false;

  const verifiedAtMs = rights.verified_at_utc ? Date.parse(rights.verified_at_utc) : Number.NaN;
  const expiryMs = rights.review_expiry_utc ? Date.parse(rights.review_expiry_utc) : Number.NaN;
  const nowMs = Date.parse(referenceNowIso);
  if (!Number.isFinite(verifiedAtMs) || !Number.isFinite(expiryMs) || !Number.isFinite(nowMs)) {
    return false;
  }
  if (expiryMs <= verifiedAtMs || expiryMs <= nowMs) return false;
  const maxValidityMs = 180 * 24 * 60 * 60 * 1000;
  if (expiryMs - verifiedAtMs > maxValidityMs) return false;

  // All blocking gaps AND advisory currency checks (e.g., IETF IPMC currency disposition) must be resolved
  if (rights.missing_or_blocked_official_snapshots.length > 0) return false;
  if (rights.archived_official_snapshots.length === 0) return false;
  for (const snap of rights.archived_official_snapshots) {
    if (!snap.rel_path.trim() || !snap.source_url.trim()) return false;
    if (snap.bytes <= 0 || !SHA256_HEX_RE.test(snap.sha256)) return false;
  }

  // Mandatory NVD API Terms of Use archive requirement
  if (rights.source_id === 'nist-nvd-cve-v2') {
    const hasNvdApiTou = rights.archived_official_snapshots.some(
      (s) => s.source_url === NVD_API_TOU_URL,
    );
    if (!hasNvdApiTou) return false;
  }

  // Mandatory IETF Trust -> IPMC currency determination (and hashed successor snapshot if superseded)
  if (rights.source_id === 'ietf-rfc-index') {
    const det = rights.ietf_currency_determination;
    if (!det) return false;
    if (det.status !== 'CURRENT_CONFIRMED' && det.status !== 'SUPERSEDED_ARCHIVED') return false;
    if (!det.determined_by.trim() || !Number.isFinite(Date.parse(det.determined_at_utc))) {
      return false;
    }
    if (det.status === 'SUPERSEDED_ARCHIVED') {
      const successorPath = det.successor_snapshot_rel_path?.trim();
      if (!successorPath) return false;
      const matched = rights.archived_official_snapshots.find(
        (s) => s.rel_path === successorPath && SHA256_HEX_RE.test(s.sha256) && s.bytes > 0,
      );
      if (!matched) return false;
    }
  }

  return true;
}

/**
 * Evaluates whether M1-G08 Branch Protection Mode 1 closure evidence is complete across
 * EITHER Option A (Repository Rulesets) OR Option B (Classic Branch Protection) for both named bases,
 * including recorded Mode 1 readback reference and 9/9 PR run evidence per base (A2:F-008 & A3:F-002).
 */
function evaluateM1G08Closed(bp: BranchProtectionStatus): boolean {
  if (bp.status !== 'ACTIVE') return false;
  if (!bp.mode1_readback_verified) return false;
  if (!bp.mode1_readback_evidence_ref || bp.mode1_readback_evidence_ref.trim().length === 0) {
    return false;
  }
  if (bp.base_branches_missing_ci_yml.length > 0) return false;
  if (bp.protected_branches_count < REQUIRED_PROTECTED_BASES.length) return false;

  for (const base of REQUIRED_PROTECTED_BASES) {
    if (!bp.verified_protected_bases.includes(base)) return false;
    const prRun = bp.verified_pr_run_evidence_by_base?.[base];
    if (!prRun || !Number.isInteger(prRun.run_id) || prRun.run_id <= 0) return false;
    if (prRun.checks_total < 9 || prRun.checks_passed !== prRun.checks_total) return false;
  }

  if (bp.enforcement_mechanism === 'rulesets') {
    return bp.rulesets_count >= 1;
  }
  if (bp.enforcement_mechanism === 'classic') {
    return true;
  }
  return false;
}

/**
 * Format- and content-appropriate validation for archived legal snapshots (supports both HTML and PDF
 * captures without arbitrary HTML byte-size floors, while rejecting SPA/Cloudflare shells, A3:F-002).
 */
function validateArchivedSnapshotBuffer(relPath: string, buffer: Buffer): void {
  expect(buffer.length).toBeGreaterThan(0);
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) {
    const htmlText = buffer.toString('utf8');
    expect(htmlText).toMatch(/<!doctype\s+html|<html[\s>]/i);
    expect(htmlText).toMatch(/<\/html>/i);
    expect(htmlText).not.toContain('<app-root>');
    expect(htmlText).not.toMatch(/cf-browser-verification|Just a moment\.\.\./i);
    const visibleText = htmlText
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    expect(visibleText.length).toBeGreaterThanOrEqual(150);
  } else if (lower.endsWith('.pdf')) {
    expect(buffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  }
}

describe('M0 governance status index, BLK-C01 compliance archive & cross-doc invariants', () => {
  const statusIndex = readJson<M0StatusIndex>(STATUS_INDEX_PATH);
  const evalManifest = readJson<EvalManifest>(EVAL_MANIFEST_PATH);
  const blkC01Manifest = readJson<BlkC01Manifest>(BLK_C01_MANIFEST_PATH);

  it('validates M0_STATUS_INDEX.json derived gate counts and transition-safe evidence-backed fail-closed invariants', () => {
    expect(() => canonicalizeJson(statusIndex)).not.toThrow();
    expect(statusIndex.schema_version).toBe('opc.governance.m0_status_index.v1');
    expect(statusIndex.branch).toBe('feat/v4-realignment-stage0-m0');
    expect(statusIndex.stage_verdict.no_average_score_offsetting).toBe(true);
    expect(statusIndex.stage_verdict.production_readiness).toBe('NOT_PRODUCTION_READY');
    expect(statusIndex.stage_verdict.real_production_business).toBe(0);

    // Pre-change verified baseline CI (ea4f41c / Push Run #48815056521) + transparent PR #1 flake record
    expect(statusIndex.pre_change_verified_baseline.commit_sha).toBe(
      'ea4f41cf984951fc819d69298840758a92841b36',
    );
    expect(statusIndex.pre_change_verified_baseline.short_sha).toBe('ea4f41c');
    expect(statusIndex.pre_change_verified_baseline.remote_ci.run_id).toBe(48815056521);
    expect(statusIndex.pre_change_verified_baseline.remote_ci.run_number).toBe(22);
    expect(statusIndex.pre_change_verified_baseline.remote_ci.event).toBe('push');
    expect(statusIndex.pre_change_verified_baseline.remote_ci.app_id).toBe(15368);
    expect(statusIndex.pre_change_verified_baseline.remote_ci.checks_passed).toBe(9);
    expect(statusIndex.pre_change_verified_baseline.remote_ci.checks_total).toBe(9);
    expect(statusIndex.pre_change_verified_baseline.remote_ci.conclusion).toBe('success');
    expect(statusIndex.pre_change_verified_baseline.remote_ci.ai_ux_live_auto_triggered).toBe(false);
    expect(statusIndex.pre_change_verified_baseline.remote_ci.jobs).toHaveLength(9);

    const pr1Flake = statusIndex.pre_change_verified_baseline.pr1_pull_request_ci_canary_flake;
    expect(pr1Flake).toBeDefined();
    expect(pr1Flake!.run_id).toBe(48824332452);
    expect(pr1Flake!.run_number).toBe(23);
    expect(pr1Flake!.event).toBe('pull_request');
    expect(pr1Flake!.head_sha).toBe('ea4f41cf984951fc819d69298840758a92841b36');
    expect(pr1Flake!.checks_passed).toBe(8);
    expect(pr1Flake!.checks_total).toBe(9);
    expect(pr1Flake!.ai_ux_live_auto_triggered).toBe(false);
    expect(pr1Flake!.failed_job.id).toBe(150121331395);

    const testCounts = statusIndex.pre_change_verified_baseline.tracked_test_file_counts_on_baseline;
    expect(
      testCounts.packages_unit_test_ts +
        testCounts.tests_unit_ts +
        testCounts.tests_integration_ts +
        testCounts.tests_e2e_ts +
        testCounts.tests_browser_spec_ts,
    ).toBe(testCounts.total_tracked_test_and_spec_files);
    expect(testCounts.total_tracked_test_and_spec_files).toBe(111);
    expect(testCounts.default_ci_live_model_e2e).toBe(0);

    const historicalRunIds = statusIndex.pre_change_verified_baseline.historical_ci_runs_preserved.map(
      (r) => r.run_id,
    );
    expect(historicalRunIds).toContain(48803358247);
    expect(historicalRunIds).toContain(48782585199);

    // Honest PR #1 hardening mutation flags: production code hardened, 11/11 baseline migrations immutable
    expect(statusIndex.m0_closure_prep_layer.layered_on_verified_baseline_sha).toBe(
      statusIndex.pre_change_verified_baseline.commit_sha,
    );
    expect(statusIndex.m0_closure_prep_layer.zero_production_code_or_migration_mutations).toBe(false);
    expect(statusIndex.m0_closure_prep_layer.zero_migration_mutations).toBe(true);

    // Exact unique gate ID set M1-G01..M1-G10 and derived summary counts (A3:F-004)
    const gateIds = statusIndex.m1_entry_gates.gates.map((g) => g.gate_id);
    expect(gateIds).toEqual([...REQUIRED_GATE_IDS]);

    let derivedClosed = 0;
    let derivedAdmissionCleared = 0;
    let derivedConditionalPartial = 0;
    let derivedHardBlocked = 0;

    for (const gate of statusIndex.m1_entry_gates.gates) {
      if (gate.status === 'CLOSED' || gate.status === 'CLOSED_STAGE_1') {
        derivedClosed += 1;
        expect(gate.hard_blocker_now).toBe(false);
      } else if (gate.status === 'ADMISSION_DECISION_CLEARED') {
        derivedAdmissionCleared += 1;
        expect(gate.hard_blocker_now).toBe(false);
      } else if (gate.status === 'PARTIAL') {
        derivedConditionalPartial += 1;
        expect(gate.hard_blocker_now).toBe(false);
      } else if (gate.status === 'BLOCKED') {
        derivedHardBlocked += 1;
        expect(gate.hard_blocker_now).toBe(true);
      } else {
        throw new Error(`Unexpected gate status for ${gate.gate_id}: ${gate.status}`);
      }
    }

    const s = statusIndex.m1_entry_gates.summary;
    expect(s.total).toBe(10);
    expect(s.closed).toBe(derivedClosed);
    expect(s.admission_decision_cleared_execution_deferred_to_m1_hardening).toBe(
      derivedAdmissionCleared,
    );
    expect(s.conditional_non_blocking_partial).toBe(derivedConditionalPartial);
    expect(s.hard_blocked).toBe(derivedHardBlocked);
    expect(s.pre_m1_engineering_hard_blockers_remaining).toBe(0);

    // Evidence-backed transition-safe fail-closed gate rules (A2:F-008, A2:F-009, A3:F-002)
    const g07 = statusIndex.m1_entry_gates.gates.find((g) => g.gate_id === 'M1-G07')!;
    const completedLegalSources = blkC01Manifest.sources.filter((entry) =>
      evaluateSourceLegalCompletion(
        readJson<SourceRights>(entry.rights_file),
        statusIndex.index_updated_at_utc,
      ),
    ).length;
    const g07EvidenceComplete =
      completedLegalSources === blkC01Manifest.required_source_count &&
      blkC01Manifest.sources_with_blocking_missing_snapshot === 0 &&
      blkC01Manifest.sources_with_advisory_currency_check_only === 0;
    if (!g07EvidenceComplete) {
      expect(g07.status).toBe('BLOCKED');
      expect(g07.hard_blocker_now).toBe(true);
    } else {
      expect(g07.status).toBe('CLOSED');
      expect(g07.hard_blocker_now).toBe(false);
    }

    const g08 = statusIndex.m1_entry_gates.gates.find((g) => g.gate_id === 'M1-G08')!;
    expect(statusIndex.branch_protection_m1_g08.required_protected_bases).toEqual([
      ...REQUIRED_PROTECTED_BASES,
    ]);
    const g08EvidenceComplete = evaluateM1G08Closed(statusIndex.branch_protection_m1_g08);
    if (!g08EvidenceComplete) {
      expect(g08.status).toBe('BLOCKED');
      expect(g08.hard_blocker_now).toBe(true);
    } else {
      expect(g08.status).toBe('CLOSED');
      expect(g08.hard_blocker_now).toBe(false);
    }

    if (derivedHardBlocked > 0) {
      expect(statusIndex.stage_verdict.m0_stage_status).toBe('M0_NOT_CLOSED');
      expect(statusIndex.stage_verdict.m1_admission_status).toBe('DO_NOT_ENTER_M1');
      expect(statusIndex.stage_verdict.closure_readiness_verdict).toBe('M0_REMAINING_WORK');
    }

    // 44-API matrix parity
    const api = statusIndex.api_authorization_matrix;
    expect(api.verified + api.partial + api.blocked + api.not_started).toBe(api.total);
    expect(api.total).toBe(44);
    expect(api.verified).toBe(14);
    expect(api.partial).toBe(27);
    expect(api.blocked).toBe(0);
    expect(api.not_started).toBe(3);
  });

  it('enforces exact FOUNDER_DECISIONS.md §§1-7 checkbox parity (29 [x] / 22 [ ] = 51)', () => {
    const raw = readText(FOUNDER_DECISIONS_PATH);
    const sec1Start = raw.indexOf('## 1.');
    const sec8Start = raw.indexOf('## 8.');
    expect(sec1Start).toBeGreaterThan(-1);
    expect(sec8Start).toBeGreaterThan(sec1Start);

    const body = raw.slice(sec1Start, sec8Start);
    const checked = (body.match(/^(?:\| \[x\]| *- \[x\])/gim) ?? []).length;
    const unchecked = (body.match(/^(?:\| \[ \]| *- \[ \])/gm) ?? []).length;

    expect(checked).toBe(29);
    expect(unchecked).toBe(22);
    expect(checked + unchecked).toBe(51);

    expect(statusIndex.founder_decisions.sections_1_to_7_checked).toBe(checked);
    expect(statusIndex.founder_decisions.sections_1_to_7_unchecked).toBe(unchecked);
    expect(statusIndex.founder_decisions.sections_1_to_7_total).toBe(51);
    expect(statusIndex.founder_decisions.bucket_1_m0_to_m1_mandatory_complete).toBe(true);
  });

  it('verifies Q-13/ADR-0016 canonical clauses/risks/exclusions, live maintenance callers, zero fabricated ADR-0016 files, and LF-normalized 0000..0010 migration digests', () => {
    const q13 = statusIndex.q13_and_adr0016_boundaries;

    // Exact canonical clauses, risks, and exclusions parity with Q13_DECISION_RECORD.md (A3:F-005)
    expect(q13.four_binding_clauses).toEqual([...CANONICAL_Q13_CLAUSES]);
    expect(q13.six_preserved_engineering_risks).toEqual([...CANONICAL_Q13_RISKS]);
    expect(q13.eight_explicit_out_of_scope_exclusions).toEqual([...CANONICAL_Q13_EXCLUSIONS]);

    const q13Record = readText('docs/governance/Q13_DECISION_RECORD.md');
    const adrMatrix = readText('docs/governance/CORE_ADR_DECISION_MATRIX.md');
    for (const docText of [q13Record, adrMatrix]) {
      expect(docText).toContain('sole authoritative persistent workflow business-state store');
      expect(docText).toMatch(/Temporal is (?:\*\*)?NOT(?:\*\*)? a second task, budget, or authorization authority/);
      expect(docText).toMatch(/authorized, idempotent OPC OS commands/);
      expect(docText).toMatch(/separate ADR and explicit Founder approval/);
    }
    for (const risk of CANONICAL_Q13_RISKS) {
      const normalizedNeedle = risk.replace('company_guard', '`company_guard`').replace('UNKNOWN', '`UNKNOWN`').replace('Q-14', '(`Q-14`)');
      expect(q13Record.toLowerCase()).toContain(risk.split(' ')[0]!.toLowerCase());
      expect(normalizedNeedle.length).toBeGreaterThan(0);
    }
    expect(q13Record).toContain('**`company_guard` contention**');
    expect(q13Record).toContain('**Long transaction duration**');
    expect(q13Record).toContain('**PostgreSQL availability**');
    expect(q13Record).toContain('**Outbox delivery semantics**');
    expect(q13Record).toContain('**External action `UNKNOWN` reconciliation**');
    expect(q13Record).toContain('**Cross-host Recovery Epoch Anchor (`Q-14`)**');

    expect(q13Record).toContain('**RLS migration `0011`:**');
    expect(q13Record).toContain('**Modification of `opc_dev`:**');
    expect(q13Record).toContain('**Production database role switching:**');
    expect(q13Record).toContain('**Production deployment:**');
    expect(q13Record).toContain('**External side effects:**');
    expect(q13Record).toContain('**Temporal integration:**');
    expect(q13Record).toContain('**M1 admission:**');
    expect(q13Record).toContain('**Automatic approval of `Q-03`, other ADRs, or `SEM-DEP` items:**');

    // Both live wakeDueWaits callers (:3480 & :7184) and FOR SHARE diagnostic cross-ref (:11732,11794) disclosed (A1:F-006)
    expect(q13.non_commandbus_guarded_maintenance_transactions.map((x) => x.function)).toEqual([
      'wakeDueWaits',
      'promoteQueuedTickets',
    ]);
    const wakeEntry = q13.non_commandbus_guarded_maintenance_transactions[0]!;
    expect(wakeEntry.callers.some((c) => c.includes('background-runtime.ts:3480'))).toBe(true);
    expect(wakeEntry.callers.some((c) => c.includes('background-runtime.ts:7184'))).toBe(true);
    expect(
      q13.additional_guarded_runtime_diagnostic_writes_cross_ref.some((c) =>
        c.includes('background-runtime.ts:11732,11794'),
      ),
    ).toBe(true);
    expect(q13Record).toContain('background-runtime.ts:7184');
    expect(adrMatrix).toContain('background-runtime.ts:7184');

    expect(q13.signed_adrs_count).toBe(8);
    expect(q13.total_adrs_count).toBe(44);

    // Zero invented ADR-0016 file under docs/adr/
    const adrFiles = readdirSync(resolve(REPO_ROOT, 'docs/adr'))
      .filter((f) => f.endsWith('.md'))
      .map((f) => `docs/adr/${f}`);
    expect(adrFiles).toEqual(['docs/adr/ADR-0044-api-authorization-and-route-mapping.md']);
    expect(adrFiles).toEqual([...q13.in_repo_adr_files_expected]);

    // LF-normalized SQL content digest check for baseline migrations 0000..0010 against 5399b58 (A1:F-010)
    const migrationSqlFiles = readdirSync(resolve(REPO_ROOT, 'migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort();
    const expectedBaselineNames = Object.keys(PINNED_BASELINE_MIGRATIONS_LF_SHA256).sort();

    for (const baselineFile of expectedBaselineNames) {
      expect(migrationSqlFiles).toContain(baselineFile);
      expect(sha256LfNormalizedText(`migrations/${baselineFile}`)).toBe(
        PINNED_BASELINE_MIGRATIONS_LF_SHA256[baselineFile],
      );
    }

    if (statusIndex.stage_verdict.m0_stage_status === 'M0_NOT_CLOSED') {
      expect(statusIndex.m0_closure_prep_layer.zero_migration_mutations).toBe(true);
      expect(migrationSqlFiles).toEqual(expectedBaselineNames);
      expect(migrationSqlFiles.filter((f) => f.startsWith('0011'))).toHaveLength(0);
      expect(statusIndex.database_and_rls_state.active_migration_count).toBe(11);
      expect(statusIndex.database_and_rls_state.unapproved_0011_in_active_migrations).toBe(0);
      expect(statusIndex.database_and_rls_state.opc_dev_rls_enabled_tables).toBe(0);
      expect(statusIndex.database_and_rls_state.opc_dev_untouched).toBe(true);
    }
  });

  it('verifies BLK-C01 five-source archive hashes on disk, deterministic gap derivation, and evidence-backed whitelist invariants', () => {
    // Parity with immutable frozen BLK-E04b PRE_M1_EVALUATION_MANIFEST.json
    expect(statusIndex.evaluation_and_compliance_m1_g07.holdout_hash).toBe(
      evalManifest.holdout_hash,
    );
    expect(statusIndex.evaluation_and_compliance_m1_g07.protocol_hash).toBe(
      evalManifest.protocol_hash,
    );
    expect(statusIndex.evaluation_and_compliance_m1_g07.rubric_hash).toBe(evalManifest.rubric_hash);
    expect(evalManifest.verified_whitelist_count).toBe(0);
    expect(evalManifest.blk_c01_gate_timing).toBe('PRE_M1_HARD_GATE');

    // BLK-C01 manifest invariants
    expect(blkC01Manifest.schema_version).toBe('opc.compliance.blk_c01_manifest.v1');
    expect(blkC01Manifest.gate_id).toBe('M1-G07');
    expect(blkC01Manifest.blocker_id).toBe('BLK-C01');
    expect(blkC01Manifest.blk_c01_gate_timing).toBe('PRE_M1_HARD_GATE');
    expect(blkC01Manifest.fail_closed_error_code).toBe('CRAWL_DENIED');
    expect(blkC01Manifest.current_live_ingestion_block_mechanism).toBe(
      'NO_LIVE_EXTERNAL_CRAWLER_ENTRYPOINT_IMPLEMENTED',
    );
    expect(blkC01Manifest.crawl_denied_runtime_status).toBe(
      'DECLARED_CONTRACT_REQUIRED_AT_FIRST_FUTURE_INGESTION_BOUNDARY',
    );
    expect(blkC01Manifest.required_source_count).toBe(5);

    // Exact 5-source roster preserved (no unauthorized source reduction)
    const manifestSourceIds = blkC01Manifest.sources.map((s) => s.source_id);
    expect(manifestSourceIds).toEqual([...REQUIRED_MVP02_SOURCES]);
    expect(statusIndex.evaluation_and_compliance_m1_g07.required_sources).toEqual([
      ...REQUIRED_MVP02_SOURCES,
    ]);

    let derivedZeroOpenGaps = 0;
    let derivedAdvisoryOnly = 0;
    let derivedBlockingMissing = 0;
    let derivedHumanVerified = 0;
    let derivedWhitelistActive = 0;
    let totalVerifiedSnapshots = 0;

    for (const entry of blkC01Manifest.sources) {
      expect(entry.snapshots).toHaveLength(entry.archived_snapshot_count);
      expect(entry.blocking_missing_snapshot_count + entry.advisory_currency_check_count).toBe(
        entry.missing_or_blocked_count,
      );

      const rights = readJson<SourceRights>(entry.rights_file);
      expect(rights.schema_version).toBe('opc.compliance.source_rights.v1');
      expect(rights.source_id).toBe(entry.source_id);
      expect(rights.endpoint_fetched_by_agent).toBe(false);
      expect(rights.legal_review_status).toBe(entry.legal_review_status);
      expect(rights.whitelist_active).toBe(entry.whitelist_active);
      expect(rights.archived_official_snapshots).toHaveLength(entry.archived_snapshot_count);
      expect(rights.missing_or_blocked_official_snapshots).toHaveLength(
        entry.missing_or_blocked_count,
      );

      const rightsBlockingCount = rights.missing_or_blocked_official_snapshots.filter(
        (m) => m.blocking_for_archival_completeness !== false,
      ).length;
      const rightsAdvisoryCount = rights.missing_or_blocked_official_snapshots.filter(
        (m) => m.blocking_for_archival_completeness === false,
      ).length;
      expect(rightsBlockingCount).toBe(entry.blocking_missing_snapshot_count);
      expect(rightsAdvisoryCount).toBe(entry.advisory_currency_check_count);

      if (rightsBlockingCount > 0) {
        derivedBlockingMissing += 1;
      } else if (rightsAdvisoryCount > 0) {
        derivedAdvisoryOnly += 1;
      } else {
        derivedZeroOpenGaps += 1;
      }

      const isComplete = evaluateSourceLegalCompletion(rights, statusIndex.index_updated_at_utc);
      if (!isComplete) {
        expect(rights.whitelist_active).toBe(false);
        expect(rights.automated_ingestion_authorized).toBe(false);
        expect(rights.legal_review_status).not.toBe('VERIFIED');
      } else {
        derivedHumanVerified += 1;
      }
      if (statusIndex.stage_verdict.m0_stage_status === 'M0_NOT_CLOSED') {
        expect(
          rights.automated_ingestion_authorized,
          `Source ${rights.source_id} must keep automated_ingestion_authorized === false while M0_NOT_CLOSED`,
        ).toBe(false);
      }
      if (rights.whitelist_active) {
        expect(isComplete).toBe(true);
        derivedWhitelistActive += 1;
      }

      for (let i = 0; i < entry.snapshots.length; i += 1) {
        const snap = entry.snapshots[i]!;
        const rightSnap = rights.archived_official_snapshots[i]!;
        expect(snap.rel_path).toBe(rightSnap.rel_path);
        expect(snap.source_url).toBe(rightSnap.source_url);
        expect(snap.bytes).toBe(rightSnap.bytes);
        expect(snap.sha256).toBe(rightSnap.sha256);
        expect(snap.sha256).toMatch(SHA256_HEX_RE);

        const actual = sha256File(snap.rel_path);
        expect(actual.bytes).toBe(snap.bytes);
        expect(actual.sha256).toBe(snap.sha256);
        validateArchivedSnapshotBuffer(snap.rel_path, actual.buffer);
        totalVerifiedSnapshots += 1;
      }
    }

    expect(derivedZeroOpenGaps + derivedAdvisoryOnly + derivedBlockingMissing).toBe(
      blkC01Manifest.required_source_count,
    );
    expect(blkC01Manifest.sources_with_zero_open_snapshot_gaps).toBe(derivedZeroOpenGaps);
    expect(blkC01Manifest.sources_with_advisory_currency_check_only).toBe(derivedAdvisoryOnly);
    expect(blkC01Manifest.sources_with_blocking_missing_snapshot).toBe(derivedBlockingMissing);
    expect(blkC01Manifest.sources_human_legal_verified).toBe(derivedHumanVerified);
    expect(blkC01Manifest.verified_whitelist_count).toBe(derivedWhitelistActive);

    const idxComp = statusIndex.evaluation_and_compliance_m1_g07;
    expect(idxComp.sources_with_zero_open_snapshot_gaps).toBe(derivedZeroOpenGaps);
    expect(idxComp.sources_with_advisory_currency_check_only).toBe(derivedAdvisoryOnly);
    expect(idxComp.sources_with_blocking_missing_snapshot).toBe(derivedBlockingMissing);
    expect(idxComp.sources_human_legal_verified).toBe(derivedHumanVerified);
    expect(idxComp.verified_whitelist_count).toBe(derivedWhitelistActive);
    expect(blkC01Manifest.automated_ingestion_blocked).toBe(idxComp.automated_ingestion_blocked);
    if (
      derivedWhitelistActive === 0 ||
      statusIndex.stage_verdict.m0_stage_status === 'M0_NOT_CLOSED'
    ) {
      expect(blkC01Manifest.automated_ingestion_blocked).toBe(true);
      expect(idxComp.automated_ingestion_blocked).toBe(true);
    }

    expect(totalVerifiedSnapshots).toBeGreaterThanOrEqual(10);
  });

  it('verifies canonical documents, 12 acceptance sections, strict parsed gate-table parity, CrossVerify adjudication, and supersession banners', () => {
    for (const [key, relPath] of Object.entries(statusIndex.canonical_documents)) {
      const fullPath = resolve(REPO_ROOT, relPath);
      expect(existsSync(fullPath), `Missing canonical document [${key}]: ${relPath}`).toBe(true);
      expect(statSync(fullPath).size, `Empty canonical document [${key}]: ${relPath}`).toBeGreaterThan(
        100,
      );
    }

    // M0_FINAL_ACCEPTANCE_PACKAGE.md: verify all 12 numbered sections & strict parsed gate-table parity (A3:F-004)
    const acceptancePkg = readText('docs/governance/M0_FINAL_ACCEPTANCE_PACKAGE.md');
    for (let n = 1; n <= 12; n += 1) {
      expect(acceptancePkg, `Missing section ## ${n}. in M0_FINAL_ACCEPTANCE_PACKAGE.md`).toMatch(
        new RegExp(`^## ${n}\\. `, 'm'),
      );
    }
    const sec3Start = acceptancePkg.indexOf('## 3.');
    const sec4Start = acceptancePkg.indexOf('## 4.');
    expect(sec3Start).toBeGreaterThan(-1);
    expect(sec4Start).toBeGreaterThan(sec3Start);
    const acceptanceGateTable = parseGateTableStrict(acceptancePkg.slice(sec3Start, sec4Start), 2, 4);
    expect([...acceptanceGateTable.keys()]).toEqual([...REQUIRED_GATE_IDS]);

    // M1_ENTRY_BLOCKER_REGISTER.md: verify strict parsed gate-table parity in §1 (A3:F-004)
    const blockerRegister = readText('docs/governance/M1_ENTRY_BLOCKER_REGISTER.md');
    const regSec1Start = blockerRegister.indexOf('## 1.');
    const regSec2Start = blockerRegister.indexOf('## 2.');
    expect(regSec1Start).toBeGreaterThan(-1);
    expect(regSec2Start).toBeGreaterThan(regSec1Start);
    const registerGateTable = parseGateTableStrict(
      blockerRegister.slice(regSec1Start, regSec2Start),
      3,
      4,
    );
    expect([...registerGateTable.keys()]).toEqual([...REQUIRED_GATE_IDS]);

    for (const gate of statusIndex.m1_entry_gates.gates) {
      const expectedNormalized =
        gate.status === 'CLOSED_STAGE_1' ? 'CLOSED' : gate.status;
      const accRow = acceptanceGateTable.get(gate.gate_id)!;
      const regRow = registerGateTable.get(gate.gate_id)!;

      expect(accRow.normalizedStatus).toBe(expectedNormalized);
      expect(regRow.normalizedStatus).toBe(expectedNormalized);

      const accStartsYes = /^\*\*YES/i.test(accRow.hardBlockerCell);
      const regStartsYes = /^\*\*YES/i.test(regRow.hardBlockerCell);
      expect(accStartsYes).toBe(gate.hard_blocker_now);
      expect(regStartsYes).toBe(gate.hard_blocker_now);
    }

    // Historical supersession banners on frozen Batch 5.4.2 / Wave 2 documents (A3:F-003)
    const closureReview = readText('docs/governance/M0_CLOSURE_REVIEW.md');
    expect(closureReview.slice(0, 2200)).toMatch(/Historical|历史快照|Supersession|取代/);
    expect(closureReview.slice(0, 2200)).toContain('M0_STATUS_INDEX.json');

    const gapPlan = readText('docs/governance/API_AUTHORIZATION_GAP_PLAN.md');
    expect(gapPlan.slice(0, 2200)).toMatch(/Historical|历史快照|Supersession|取代/);
    expect(gapPlan.slice(0, 2200)).toContain('14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED');
    expect(gapPlan).toContain('background-runtime.ts:7184');

    // FOUNDER_DECISION_WAVE_PLAN.md live sync + fixed actionable slot column label (A3:F-006)
    const wavePlan = readText('docs/governance/FOUNDER_DECISION_WAVE_PLAN.md');
    expect(wavePlan.slice(0, 6500)).toMatch(/ea4f41c|5399b58/);
    expect(wavePlan.slice(0, 6500)).toMatch(/48815056521|48803358247|48782585199/);
    expect(wavePlan.slice(0, 6500)).toContain(`${statusIndex.m1_entry_gates.summary.closed}/10`);
    expect(wavePlan).toContain('对应可执行签批槽位');
    expect(wavePlan).not.toContain('对应实际签批数');

    // Ambiguous `0/21 OPEN` phrasing eliminated across live reports (A3:F-006)
    expect(readText('docs/governance/M0_FINAL_READINESS_REPORT.md')).not.toContain('`0/21` OPEN');
    expect(blockerRegister).not.toContain('`0/21` OPEN');

    // IMPLEMENTATION_EVIDENCE.md EV-22 & API_AUTHORIZATION_MATRIX_AUDIT.md header sync
    const implEvidence = readText('docs/governance/IMPLEMENTATION_EVIDENCE.md');
    expect(implEvidence).toContain('EV-22');
    expect(implEvidence).toMatch(/48815056521|48782585199/);

    const apiAuditHeader = readText('docs/governance/API_AUTHORIZATION_MATRIX_AUDIT.md').slice(
      0,
      2500,
    );
    expect(apiAuditHeader).toMatch(/ea4f41c|5399b58/);
    expect(apiAuditHeader).toMatch(/48815056521|48782585199/);

    // Cross-document post-ea4f41c stale-contradiction guards across live governance headers & summaries
    const liveGovernanceDocsWithGateHeader = [
      'docs/governance/Q13_DECISION_RECORD.md',
      'docs/governance/CORE_ADR_DECISION_MATRIX.md',
      'docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md',
      'docs/governance/BRANCH_PROTECTION_VERIFICATION.md',
      'docs/governance/IMPLEMENTATION_STATUS.md',
      'docs/governance/PROJECT_REALITY_REPORT.md',
      'docs/governance/FOUNDER_DECISIONS.md',
      'docs/governance/M0_FINAL_READINESS_REPORT.md',
      'docs/governance/M1_ENTRY_BLOCKER_REGISTER.md',
      'docs/governance/M0_FINAL_ACCEPTANCE_PACKAGE.md',
      'docs/governance/FOUNDER_DECISION_WAVE_PLAN.md',
    ] as const;

    const closedGateCount = statusIndex.m1_entry_gates.summary.closed;
    const hardBlockedCount = statusIndex.m1_entry_gates.summary.hard_blocked;
    const whitelistCount = statusIndex.evaluation_and_compliance_m1_g07.verified_whitelist_count;

    for (const relPath of liveGovernanceDocsWithGateHeader) {
      const header = extractLiveStatusPreamble(readText(relPath));
      expect(header, `${relPath} header must reflect ${closedGateCount}/10 CLOSED gates`).toContain(
        `${closedGateCount}/10`,
      );
      expect(header, `${relPath} header must retain M0 NOT_CLOSED`).toMatch(/M0[ _]NOT_CLOSED/);
      expect(header, `${relPath} header must retain DO NOT ENTER M1`).toContain('DO NOT ENTER M1');
      if (closedGateCount === 7 && hardBlockedCount === 1 && whitelistCount === 5) {
        expect(header, `${relPath} header must not contain stale 6/10 gate tally`).not.toMatch(
          /(?<!\d)6\/10\b/,
        );
        expect(header, `${relPath} header must not contain stale 2/10 blocker tally`).not.toMatch(
          /(?<!\d)2\/10\b/,
        );
        expect(
          header,
          `${relPath} header must not claim stale verified_whitelist_count = 0`,
        ).not.toMatch(/verified_whitelist_count\s*=\s*0\b/);
        expect(
          header,
          `${relPath} header must not claim BLK-C01 is still OPEN or BLOCKED`,
        ).not.toMatch(/\bBLK-C01\b[^\n]{0,40}\b(?:OPEN|BLOCKED)\b/i);
      }
    }

    // Strict ea4f41c / Push Run #48815056521 sync across Batch 4B + already-synced core live docs
    const ea4f41cSyncedDocs = [
      'docs/governance/Q13_DECISION_RECORD.md',
      'docs/governance/CORE_ADR_DECISION_MATRIX.md',
      'docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md',
      'docs/governance/BRANCH_PROTECTION_VERIFICATION.md',
      'docs/governance/IMPLEMENTATION_STATUS.md',
      'docs/governance/PROJECT_REALITY_REPORT.md',
      'docs/governance/FOUNDER_DECISIONS.md',
      'docs/governance/M0_FINAL_READINESS_REPORT.md',
      'docs/governance/M1_ENTRY_BLOCKER_REGISTER.md',
      '.github/BRANCH_PROTECTION.md',
    ] as const;
    for (const relPath of ea4f41cSyncedDocs) {
      const head = readText(relPath).slice(0, 10000);
      expect(head, `${relPath} must reference verified baseline ea4f41c`).toContain('ea4f41c');
      expect(head, `${relPath} must reference Push CI Run #48815056521`).toContain('48815056521');
    }

    // Full-body stale-tally guard on Batch 4B synchronized governance reports
    const batch4bFullBodyGuards = [
      'docs/governance/Q13_DECISION_RECORD.md',
      'docs/governance/CORE_ADR_DECISION_MATRIX.md',
      'docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md',
      'docs/governance/BRANCH_PROTECTION_VERIFICATION.md',
      'docs/governance/IMPLEMENTATION_STATUS.md',
      'docs/governance/PROJECT_REALITY_REPORT.md',
    ] as const;
    if (closedGateCount === 7 && hardBlockedCount === 1 && whitelistCount === 5) {
      for (const relPath of batch4bFullBodyGuards) {
        const body = readText(relPath);
        expect(body, `${relPath} body must not retain stale 6/10 tally`).not.toMatch(
          /(?<!\d)6\/10\b/,
        );
        expect(body, `${relPath} body must not retain stale 2/10 tally`).not.toMatch(
          /(?<!\d)2\/10\b/,
        );
        expect(
          body,
          `${relPath} body must not retain stale verified_whitelist_count = 0`,
        ).not.toMatch(/verified_whitelist_count\s*=\s*0\b/);
      }
    }

    // Honest M1-G08 NOT_ACTIVE preservation on branch protection docs while M1-G08 is BLOCKED
    if (statusIndex.branch_protection_m1_g08.status === 'NOT_ACTIVE') {
      expect(extractLiveStatusPreamble(readText('.github/BRANCH_PROTECTION.md'))).toContain(
        'NOT_ACTIVE',
      );
      expect(
        extractLiveStatusPreamble(readText('docs/governance/BRANCH_PROTECTION_VERIFICATION.md')),
      ).toContain('NOT_ACTIVE');
    }

    // CrossVerify six-role adjudication report parity (A1:F-001 / A2:F-002 / A3:F-001)
    const adjudicationReport = readText(statusIndex.crossverify_six_role_adjudication.report_path);
    expect(statusIndex.crossverify_six_role_adjudication.audits).toHaveLength(3);
    for (const audit of statusIndex.crossverify_six_role_adjudication.audits) {
      expect(adjudicationReport).toContain(audit.audit_id);
      expect(adjudicationReport).toContain(audit.decision_id);
      if (audit.discussion_thread_id) {
        expect(adjudicationReport).toContain(audit.discussion_thread_id);
      }
    }
  });

  it('validates gate-closure transition predicates against compliant transitions and incomplete-evidence negative cases (A2:F-008, A2:F-009, A3:F-002)', () => {
    const nowIso = '2026-12-12T00:00:00Z';

    const validNvdSigned: SourceRights = {
      schema_version: 'opc.compliance.source_rights.v1',
      gate_id: 'M1-G07',
      blocker_id: 'BLK-C01',
      source_id: 'nist-nvd-cve-v2',
      capture_authority: 'HUMAN_RECAPTURED_UNDER_Q15',
      endpoint_fetched_by_agent: false,
      legal_review_status: 'VERIFIED',
      whitelist_active: true,
      automated_ingestion_authorized: true,
      commercial_synthesis_permitted: true,
      verified_by: 'zcking2026-cpu',
      verified_at_utc: '2026-12-11T15:00:00Z',
      review_expiry_utc: '2027-06-01T00:00:00Z',
      archived_official_snapshots: [
        {
          rel_path: 'docs/compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.pdf',
          source_url: NVD_API_TOU_URL,
          bytes: 4096,
          sha256: 'a'.repeat(64),
        },
      ],
      missing_or_blocked_official_snapshots: [],
      human_signoff: {
        status: 'APPROVED',
        signed_by: 'zcking2026-cpu',
        decision: 'APPROVED',
      },
    };

    // Compliant signed Path A transition (including small valid PDF & concise HTML captures <= 10KB) passes
    expect(evaluateSourceLegalCompletion(validNvdSigned, nowIso)).toBe(true);
    expect(() =>
      validateArchivedSnapshotBuffer(
        'docs/compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.pdf',
        Buffer.from('%PDF-1.7\nminimal valid pdf bytes'),
      ),
    ).not.toThrow();
    const conciseOfficialHtml =
      '<!doctype html><html><head><title>NVD API Terms of Use</title></head><body><h1>Terms of Use</h1><p>This official public data feed terms of use notice specifies attribution requirements, API rate-limiting etiquette, disclaimer of warranties, and redistribution permissions for downstream commercial and non-commercial security vulnerability tooling.</p></body></html>';
    expect(Buffer.byteLength(conciseOfficialHtml, 'utf8')).toBeLessThan(10_000);
    expect(() =>
      validateArchivedSnapshotBuffer(
        'docs/compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.html',
        Buffer.from(conciseOfficialHtml, 'utf8'),
      ),
    ).not.toThrow();
    expect(() =>
      validateArchivedSnapshotBuffer(
        'docs/compliance/sources/nist-nvd-cve-v2/spa-shell.html',
        Buffer.from('<!doctype html><html><body><app-root></app-root></body></html>', 'utf8'),
      ),
    ).toThrow();

    // Compliant Path B transition requires explicit written Q-15 amendment ref
    const validPathB: SourceRights = {
      ...validNvdSigned,
      capture_authority: 'HUMAN_VERIFIED_WITH_WRITTEN_Q15_AMENDMENT',
      q15_amendment_ref: 'docs/compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md#path-b-amendment-2026-12-12',
    };
    expect(evaluateSourceLegalCompletion(validPathB, nowIso)).toBe(true);
    expect(
      evaluateSourceLegalCompletion({ ...validPathB, q15_amendment_ref: null }, nowIso),
    ).toBe(false);

    // IETF currency determination: cleared missing_or_blocked array WITHOUT disposition MUST fail;
    // CURRENT_CONFIRMED and SUPERSEDED_ARCHIVED (with hashed successor snapshot) pass
    const baseIetfSigned: SourceRights = {
      ...validNvdSigned,
      source_id: 'ietf-rfc-index',
      archived_official_snapshots: [
        {
          rel_path: 'docs/compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-tlp-5.html',
          source_url: 'https://trustee.ietf.org/documents/trust-legal-provisions/tlp-5/',
          bytes: 71299,
          sha256: 'c'.repeat(64),
        },
      ],
      missing_or_blocked_official_snapshots: [],
    };
    expect(evaluateSourceLegalCompletion(baseIetfSigned, nowIso)).toBe(false);
    expect(
      evaluateSourceLegalCompletion(
        {
          ...baseIetfSigned,
          ietf_currency_determination: {
            status: 'CURRENT_CONFIRMED',
            determined_by: 'zcking2026-cpu',
            determined_at_utc: '2026-12-11T15:00:00Z',
          },
        },
        nowIso,
      ),
    ).toBe(true);
    expect(
      evaluateSourceLegalCompletion(
        {
          ...baseIetfSigned,
          ietf_currency_determination: {
            status: 'SUPERSEDED_ARCHIVED',
            determined_by: 'zcking2026-cpu',
            determined_at_utc: '2026-12-11T15:00:00Z',
            successor_snapshot_rel_path: 'docs/compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-12-ipmc-tlp.html',
          },
        },
        nowIso,
      ),
    ).toBe(false);
    expect(
      evaluateSourceLegalCompletion(
        {
          ...baseIetfSigned,
          archived_official_snapshots: [
            ...baseIetfSigned.archived_official_snapshots,
            {
              rel_path: 'docs/compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-12-ipmc-tlp.html',
              source_url: 'https://www.ipmc.ietf.org/legal/tlp/',
              bytes: 18400,
              sha256: 'd'.repeat(64),
            },
          ],
          ietf_currency_determination: {
            status: 'SUPERSEDED_ARCHIVED',
            determined_by: 'zcking2026-cpu',
            determined_at_utc: '2026-12-11T15:00:00Z',
            successor_snapshot_rel_path: 'docs/compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-12-ipmc-tlp.html',
          },
        },
        nowIso,
      ),
    ).toBe(true);

    // Incomplete legal records MUST be rejected (fail-closed)
    expect(
      evaluateSourceLegalCompletion(
        { ...validNvdSigned, capture_authority: 'PRELIMINARY_AGENT_PRE_REVIEW_ONLY' },
        nowIso,
      ),
    ).toBe(false);
    expect(
      evaluateSourceLegalCompletion({ ...validNvdSigned, review_expiry_utc: null }, nowIso),
    ).toBe(false);
    expect(
      evaluateSourceLegalCompletion(
        { ...validNvdSigned, review_expiry_utc: '2026-12-11T23:59:59Z' },
        nowIso,
      ),
    ).toBe(false);
    expect(
      evaluateSourceLegalCompletion({ ...validNvdSigned, commercial_synthesis_permitted: null }, nowIso),
    ).toBe(false);
    expect(
      evaluateSourceLegalCompletion(
        {
          ...validNvdSigned,
          archived_official_snapshots: [
            {
              rel_path: 'docs/compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nist-copyright.html',
              source_url: 'https://www.nist.gov/open/copyright',
              bytes: 94062,
              sha256: 'b'.repeat(64),
            },
          ],
        },
        nowIso,
      ),
    ).toBe(false);
    expect(
      evaluateSourceLegalCompletion(
        {
          ...validNvdSigned,
          source_id: 'ietf-rfc-index',
          missing_or_blocked_official_snapshots: [
            {
              source_url: 'https://www.rfc-editor.org/copyright/',
              status: 'HTTP_404_NEEDS_HUMAN_CURRENCY_CHECK',
              blocking_for_archival_completeness: false,
            },
          ],
        },
        nowIso,
      ),
    ).toBe(false);

    const validDualBasePrRuns: Readonly<Record<string, BranchProtectionPrRunEvidence>> = {
      main: { run_id: 49000000001, checks_passed: 9, checks_total: 9 },
      'fix/core-reliability-remediation': { run_id: 49000000002, checks_passed: 9, checks_total: 9 },
    };

    // M1-G08 accepts BOTH Option A (Rulesets) and Option B (Classic-only, rulesets_count === 0)
    // when both bases have recorded Mode 1 readback and 9/9 PR run evidence
    expect(
      evaluateM1G08Closed({
        status: 'ACTIVE',
        blocker: 'NONE',
        enforcement_mechanism: 'rulesets',
        rulesets_count: 1,
        protected_branches_count: 2,
        required_protected_bases: [...REQUIRED_PROTECTED_BASES],
        verified_protected_bases: [...REQUIRED_PROTECTED_BASES],
        mode1_readback_verified: true,
        mode1_readback_evidence_ref: 'docs/governance/BRANCH_PROTECTION_VERIFICATION.md#mode1-readback-2026-12-12',
        verified_pr_run_evidence_by_base: validDualBasePrRuns,
        base_branches_missing_ci_yml: [],
      }),
    ).toBe(true);
    expect(
      evaluateM1G08Closed({
        status: 'ACTIVE',
        blocker: 'NONE',
        enforcement_mechanism: 'classic',
        rulesets_count: 0,
        protected_branches_count: 2,
        required_protected_bases: [...REQUIRED_PROTECTED_BASES],
        verified_protected_bases: [...REQUIRED_PROTECTED_BASES],
        mode1_readback_verified: true,
        mode1_readback_evidence_ref: 'docs/governance/BRANCH_PROTECTION_VERIFICATION.md#mode1-classic-readback-2026-12-12',
        verified_pr_run_evidence_by_base: validDualBasePrRuns,
        base_branches_missing_ci_yml: [],
      }),
    ).toBe(true);

    // Missing named base readback, missing readback ref, missing base PR run, or missing ruleset under rulesets mode MUST be rejected
    expect(
      evaluateM1G08Closed({
        status: 'ACTIVE',
        blocker: 'NONE',
        enforcement_mechanism: 'classic',
        rulesets_count: 0,
        protected_branches_count: 2,
        required_protected_bases: [...REQUIRED_PROTECTED_BASES],
        verified_protected_bases: ['main'],
        mode1_readback_verified: true,
        mode1_readback_evidence_ref: 'docs/governance/BRANCH_PROTECTION_VERIFICATION.md#mode1-classic-readback',
        verified_pr_run_evidence_by_base: validDualBasePrRuns,
        base_branches_missing_ci_yml: [],
      }),
    ).toBe(false);
    expect(
      evaluateM1G08Closed({
        status: 'ACTIVE',
        blocker: 'NONE',
        enforcement_mechanism: 'rulesets',
        rulesets_count: 1,
        protected_branches_count: 2,
        required_protected_bases: [...REQUIRED_PROTECTED_BASES],
        verified_protected_bases: [...REQUIRED_PROTECTED_BASES],
        mode1_readback_verified: true,
        mode1_readback_evidence_ref: null,
        verified_pr_run_evidence_by_base: validDualBasePrRuns,
        base_branches_missing_ci_yml: [],
      }),
    ).toBe(false);
    expect(
      evaluateM1G08Closed({
        status: 'ACTIVE',
        blocker: 'NONE',
        enforcement_mechanism: 'rulesets',
        rulesets_count: 1,
        protected_branches_count: 2,
        required_protected_bases: [...REQUIRED_PROTECTED_BASES],
        verified_protected_bases: [...REQUIRED_PROTECTED_BASES],
        mode1_readback_verified: true,
        mode1_readback_evidence_ref: 'docs/governance/BRANCH_PROTECTION_VERIFICATION.md#mode1-readback',
        verified_pr_run_evidence_by_base: { main: { run_id: 49000000001, checks_passed: 9, checks_total: 9 } },
        base_branches_missing_ci_yml: [],
      }),
    ).toBe(false);
    expect(
      evaluateM1G08Closed({
        status: 'ACTIVE',
        blocker: 'NONE',
        enforcement_mechanism: 'rulesets',
        rulesets_count: 0,
        protected_branches_count: 2,
        required_protected_bases: [...REQUIRED_PROTECTED_BASES],
        verified_protected_bases: [...REQUIRED_PROTECTED_BASES],
        mode1_readback_verified: true,
        mode1_readback_evidence_ref: 'docs/governance/BRANCH_PROTECTION_VERIFICATION.md#mode1-readback',
        verified_pr_run_evidence_by_base: validDualBasePrRuns,
        base_branches_missing_ci_yml: [],
      }),
    ).toBe(false);

    // Duplicate gate rows in Markdown tables MUST be rejected (A3:F-004)
    expect(() =>
      parseGateTableStrict(
        '| **`M1-G01`** | cat | **`CLOSED`** | **NO** |\n| **`M1-G01`** | cat | **`BLOCKED`** | **YES** |',
        2,
        3,
      ),
    ).toThrow(/Duplicate gate row/);
  });
});
