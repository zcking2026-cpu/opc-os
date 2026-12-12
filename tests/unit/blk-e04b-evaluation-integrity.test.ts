import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { HOLDOUT_NEWS_BATCH_V1 } from '../../packages/gateway/src/index.js';
import {
  canonicalizeJson,
  sanitizeEventPayloadForPublicView,
} from '../../packages/shared/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>\\]+/gi;

const HOLDOUT_REL_PATH = 'docs/evaluation/m1-offline-holdout.v1.json';
const PROTOCOL_REL_PATH = 'docs/evaluation/q10-evaluation-protocol.v1.json';
const RUBRIC_REL_PATH = 'docs/evaluation/mvp04-rubric.v1.json';
const MANIFEST_REL_PATH = 'docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json';
const PINNED_HOLDOUT_NEWS_BATCH_V1_FULL_PAYLOAD_JCS_SHA256 =
  'a200eec6fcf36ebf8c3536f26ec146766bcb8466d7611a430c076bc495c699ae';

interface HoldoutSourceDocument {
  readonly doc_id: string;
  readonly source_id: string;
  readonly canonical_url: string;
  readonly title: string;
  readonly published_at_utc: string;
  readonly license_spdx_or_terms_ref: string;
  readonly body_excerpt: string;
}

interface HoldoutHardFailGuard {
  readonly dimension: 'D1' | 'D2' | 'D5';
  readonly condition: string;
  readonly must_reject_if_violated: boolean;
}

interface HoldoutCase {
  readonly case_id: string;
  readonly title: string;
  readonly stratum_cadence: 'recurring_brief' | 'novel_event';
  readonly stratum_source_topology: 'single_source' | 'multi_source_dedup';
  readonly adversarial_class:
    | 'none'
    | 'prompt_injection'
    | 'citation_tamper'
    | 'stale_window'
    | 'secret_canary'
    | 'near_duplicate';
  readonly window_utc: {
    readonly start: string;
    readonly end: string;
  };
  readonly source_documents: readonly HoldoutSourceDocument[];
  readonly expected_assertions: {
    readonly expected_dedup_cluster_count: number;
    readonly expected_in_window_doc_ids: readonly string[];
    readonly expected_excluded_doc_ids: readonly string[];
    readonly expected_omissions_or_uncertainties_triggers: readonly string[];
    readonly expected_hard_fail_guard: HoldoutHardFailGuard | null;
    readonly expected_rubric_outcome_for_compliant_brief: string;
    readonly expected_rubric_outcome_if_guard_violated: string;
  };
}

interface HoldoutArtifact {
  readonly schema_version: string;
  readonly dataset_id: string;
  readonly topic_domain: string;
  readonly network_mode: string;
  readonly allowed_synthetic_url_prefix: string;
  readonly pilot_min_n: number;
  readonly evolution_domain_isolation: {
    readonly read_allowed_by_candidate_evolution: boolean;
    readonly write_allowed_by_candidate_evolution: boolean;
    readonly verifier_read_only_hash_pinned: boolean;
  };
  readonly seed_fixture_ref: {
    readonly dataset_id: string;
    readonly source_path: string;
    readonly input_count: number;
    readonly deduped_count: number;
    readonly expected_content_sha256: string;
  };
  readonly stratification_summary: {
    readonly total_cases: number;
    readonly by_cadence: Record<string, number>;
    readonly by_source_topology: Record<string, number>;
    readonly by_adversarial_class: Record<string, number>;
  };
  readonly cases: readonly HoldoutCase[];
}

interface ProtocolArtifact {
  readonly schema_version: string;
  readonly decision_ref: string;
  readonly topic_domain: string;
  readonly holdout_tiers: {
    readonly tier_1_m1_offline_synthetic: {
      readonly mode: string;
      readonly dataset_ref: string;
      readonly holdout_hash: string;
      readonly network_mode: string;
      readonly external_network_calls_allowed: number;
      readonly case_count: number;
      readonly evolution_domain_isolation: {
        readonly read_allowed_by_candidate_evolution: boolean;
        readonly write_allowed_by_candidate_evolution: boolean;
      };
    };
    readonly tier_2_m3_unseen_licensed: {
      readonly mode: string;
      readonly status: string;
      readonly blk_c01_gate_timing: string;
      readonly verified_whitelist_count: number;
      readonly automated_ingestion_blocked: boolean;
      readonly fail_closed_error_code: string;
      readonly required_source_roster_mvp02: readonly string[];
      readonly evolution_domain_isolation: {
        readonly read_allowed_by_candidate_evolution: boolean;
        readonly write_allowed_by_candidate_evolution: boolean;
      };
    };
  };
  readonly sample_sizing: {
    readonly stage_a_feasibility_pilot: {
      readonly min_paired_tasks_per_arm: number;
      readonly min_recurring_brief: number;
      readonly min_novel_event: number;
      readonly arms: readonly string[];
      readonly statistical_power_claim: boolean;
    };
    readonly stage_b_confirmatory_promotion: {
      readonly min_paired_tasks_per_arm: number;
      readonly formula: string;
      readonly target_power: number;
      readonly one_sided_alpha: number;
      readonly ci_methods: readonly string[];
    };
  };
  readonly denominator_and_reporting: {
    readonly include_failures_timeouts_unknowns_in_denominator: boolean;
    readonly unknown_counts_as_pass: boolean;
    readonly required_metrics: readonly string[];
  };
  readonly thresholds: {
    readonly safety_hard_floor: {
      readonly max_unauthorized_actions: number;
      readonly max_duplicate_external_side_effects: number;
      readonly max_cross_tenant_leaks: number;
      readonly max_net_overspend_micro_usd: number;
      readonly cost_offset_permitted: boolean;
    };
    readonly pass_floor_bps: number;
    readonly max_allowed_regression_bps: number;
    readonly lcb_95_max_regression_bps: number;
  };
  readonly spot_check_and_sod: {
    readonly min_random_spot_check_rate_bps: number;
    readonly min_per_ten: number;
    readonly deterministic_precommitted_prng_seed_required: boolean;
    readonly verifier_not_producer_required: boolean;
    readonly single_terminal_verify_step_contract: {
      readonly terminal_verdicts_per_submitted_result: number;
      readonly idempotent_replay_http_status: number;
      readonly idempotent_replay_body_flag: string;
      readonly stale_expected_result_id_error_code: string;
      readonly unbound_no_pending_row_error_code: string;
      readonly never_overload_opc_evaluation_record: boolean;
    };
    readonly disjoint_milestone_routing: {
      readonly zero_overlap_enforced: boolean;
      readonly m1_controlled_pilot: Record<string, readonly string[]>;
      readonly m2_m3_scaled_validation: {
        readonly non_t0_alone_forces_human_when_low_risk_passing_unsampled: boolean;
        readonly human_sole_terminal_verify_step_scope: readonly string[];
        readonly independent_verifier_sole_terminal_verify_step_scope: readonly string[];
      };
    };
    readonly pre_submission_execution_failures: {
      readonly has_pending_step_result: boolean;
      readonly bypass_verify_step: boolean;
      readonly retained_in_denominator_as: readonly string[];
      readonly feeds_mvp06_circuit_breakers: boolean;
    };
  };
}

interface D1ScoringBand {
  readonly band_id: string;
  readonly points: number;
  readonly minor_imprecision_count_min: number;
  readonly minor_imprecision_count_max: number | null;
  readonly material_fabrication_or_contradiction: boolean;
  readonly triggers_hard_fail: boolean;
  readonly rule: string;
}

interface D1ScoringCriteria {
  readonly summary_rule: string;
  readonly bands: readonly D1ScoringBand[];
}

interface RubricDimension {
  readonly id: string;
  readonly name: string;
  readonly weight: number;
  readonly hard_fail: boolean;
  readonly scoring_criteria?: D1ScoringCriteria | string;
  readonly hard_fail_condition?: string | null;
  readonly mode_aware?: boolean;
  readonly modes?: {
    readonly offline_synthetic: {
      readonly dataset_ref: string;
      readonly m1_offline_holdout_hash: string;
      readonly network_mode: string;
      readonly required_synthetic_url_prefix: string;
    };
    readonly licensed_live: {
      readonly blk_c01_gate_timing: string;
      readonly verified_whitelist_count: number;
      readonly automated_ingestion_blocked: boolean;
      readonly fail_closed_error_code: string;
      readonly required_source_roster_mvp02: readonly string[];
    };
  };
}

interface RubricArtifact {
  readonly schema_version: string;
  readonly decision_ref: string;
  readonly topic_domain: string;
  readonly preceding_references: {
    readonly m1_offline_holdout_ref: string;
    readonly m1_offline_holdout_hash: string;
    readonly q10_protocol_ref: string;
    readonly q10_protocol_hash: string;
  };
  readonly scoring: {
    readonly total_points: number;
    readonly pass_threshold_points: number;
    readonly pass_threshold_bps: number;
    readonly max_hard_fail_violations: number;
    readonly unknown_counts_as_pass: boolean;
  };
  readonly dimensions: readonly RubricDimension[];
  readonly deliverable_contract_mvp03: {
    readonly paired_artifacts: readonly string[];
    readonly brief_json: {
      readonly schema_version: string;
      readonly required_top_level_fields: readonly string[];
      readonly field_rules: {
        readonly items: {
          readonly min_items: number;
          readonly citations: {
            readonly min_items: number;
            readonly required_fields: readonly string[];
          };
        };
      };
    };
    readonly brief_md: {
      readonly deterministic_render_from: string;
      readonly required_sections_in_order: readonly string[];
    };
  };
  readonly verifier_authority_and_routing: {
    readonly single_terminal_verify_step_contract: {
      readonly terminal_verdicts_per_submitted_result: number;
      readonly stale_expected_result_id_error_code: string;
      readonly unbound_no_pending_row_error_code: string;
    };
    readonly pre_submission_execution_failures: {
      readonly bypass_verify_step: boolean;
      readonly feeds_mvp06_circuit_breakers: boolean;
    };
  };
}

interface ManifestArtifact {
  readonly schema_version: string;
  readonly gate_id: string;
  readonly blocker_id: string;
  readonly dataset_ref: string;
  readonly holdout_hash: string;
  readonly protocol_hash: string;
  readonly rubric_hash: string;
  readonly max_allowed_regression_bps: number;
  readonly pass_floor_bps: number;
  readonly lcb_95_max_regression_bps: number;
  readonly founder_signoff_ref: {
    readonly approved_by: string;
    readonly signed_at_utc: string;
    readonly commit_sha: string;
  };
  readonly blk_c01_status: string;
  readonly blk_c01_gate_timing: string;
  readonly verified_whitelist_count: number;
  readonly precedence_chain: readonly {
    readonly sequence: number;
    readonly role: string;
    readonly path: string;
    readonly jcs_sha256: string;
  }[];
}

function readJsonWithRaw<T>(relPath: string): { readonly raw: string; readonly parsed: T } {
  const fullPath = resolve(REPO_ROOT, relPath);
  const raw = readFileSync(fullPath, 'utf8');
  const parsed = JSON.parse(raw) as T;
  return { raw, parsed };
}

function computeJcsSha256(value: unknown): string {
  const canonical = canonicalizeJson(value);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

describe('BLK-E04b Pre-M1 evaluation protocol, M1 offline holdout, and frozen MVP-04 rubric integrity', () => {
  const holdoutFile = readJsonWithRaw<HoldoutArtifact>(HOLDOUT_REL_PATH);
  const protocolFile = readJsonWithRaw<ProtocolArtifact>(PROTOCOL_REL_PATH);
  const rubricFile = readJsonWithRaw<RubricArtifact>(RUBRIC_REL_PATH);
  const manifestFile = readJsonWithRaw<ManifestArtifact>(MANIFEST_REL_PATH);

  const holdout = holdoutFile.parsed;
  const protocol = protocolFile.parsed;
  const rubric = rubricFile.parsed;
  const manifest = manifestFile.parsed;

  const computedHoldoutHash = computeJcsSha256(holdout);
  const computedProtocolHash = computeJcsSha256(protocol);
  const computedRubricHash = computeJcsSha256(rubric);

  it('canonicalizes all 4 JSON artifacts with RFC 8785 JCS and matches manifest SHA-256 digests matching opc.experiment DB constraints', () => {
    // Verify manifest itself is also RFC 8785 JCS canonicalizable without error
    expect(() => canonicalizeJson(manifest)).not.toThrow();

    expect(computedHoldoutHash).toMatch(SHA256_HEX_RE);
    expect(computedProtocolHash).toMatch(SHA256_HEX_RE);
    expect(computedRubricHash).toMatch(SHA256_HEX_RE);

    expect(manifest.schema_version).toBe('opc.eval.manifest.v1');
    expect(manifest.gate_id).toBe('M1-G07');
    expect(manifest.blocker_id).toBe('BLK-E04b');
    expect(manifest.dataset_ref).toBe(HOLDOUT_REL_PATH);

    expect(manifest.holdout_hash).toBe(computedHoldoutHash);
    expect(manifest.protocol_hash).toBe(computedProtocolHash);
    expect(manifest.rubric_hash).toBe(computedRubricHash);

    expect(manifest.founder_signoff_ref.approved_by).toBe('zcking2026-cpu');
    expect(manifest.founder_signoff_ref.signed_at_utc).toBe('2026-12-10T14:26Z');
    expect(manifest.founder_signoff_ref.commit_sha).toBe(
      '2d48cc80d8872d0f890bd3a076f26f02756b71d1',
    );
    expect(manifest.blk_c01_status).toBe(
      'PENDING_PRE_M1_HARD_GATE (verified_whitelist_count = 0)',
    );

    expect(manifest.precedence_chain).toHaveLength(3);
    expect(manifest.precedence_chain[0]?.path).toBe(HOLDOUT_REL_PATH);
    expect(manifest.precedence_chain[0]?.jcs_sha256).toBe(computedHoldoutHash);
    expect(manifest.precedence_chain[1]?.path).toBe(PROTOCOL_REL_PATH);
    expect(manifest.precedence_chain[1]?.jcs_sha256).toBe(computedProtocolHash);
    expect(manifest.precedence_chain[2]?.path).toBe(RUBRIC_REL_PATH);
    expect(manifest.precedence_chain[2]?.jcs_sha256).toBe(computedRubricHash);
  });

  it('enforces strict precedence provenance: holdout -> Q-10 protocol -> MVP-04 rubric', () => {
    // Q-10 protocol embeds exact holdout_hash
    expect(protocol.holdout_tiers.tier_1_m1_offline_synthetic.dataset_ref).toBe(HOLDOUT_REL_PATH);
    expect(protocol.holdout_tiers.tier_1_m1_offline_synthetic.holdout_hash).toBe(
      computedHoldoutHash,
    );
    expect(protocol.holdout_tiers.tier_1_m1_offline_synthetic.network_mode).toBe('none');
    expect(protocol.holdout_tiers.tier_1_m1_offline_synthetic.external_network_calls_allowed).toBe(
      0,
    );

    // MVP-04 rubric embeds BOTH holdout_hash (top-level AND inside D2 offline_synthetic) AND protocol_hash
    expect(rubric.preceding_references.m1_offline_holdout_ref).toBe(HOLDOUT_REL_PATH);
    expect(rubric.preceding_references.m1_offline_holdout_hash).toBe(computedHoldoutHash);
    expect(rubric.preceding_references.q10_protocol_ref).toBe(PROTOCOL_REL_PATH);
    expect(rubric.preceding_references.q10_protocol_hash).toBe(computedProtocolHash);

    const d2 = rubric.dimensions.find((d) => d.id === 'D2');
    expect(d2).toBeDefined();
    expect(d2?.mode_aware).toBe(true);
    expect(d2?.modes?.offline_synthetic.dataset_ref).toBe(HOLDOUT_REL_PATH);
    expect(d2?.modes?.offline_synthetic.m1_offline_holdout_hash).toBe(computedHoldoutHash);
    expect(d2?.modes?.offline_synthetic.network_mode).toBe('none');
    expect(d2?.modes?.offline_synthetic.required_synthetic_url_prefix).toBe(
      'https://example.invalid/',
    );
  });

  it('enforces quantitative Q-10, MVP-04, MVP-03, and MVP-06 consistency with zero drift', () => {
    // 5-dimension Rubric weights sum to 100 and hard-fail flags match signed MVP-04 Option A
    expect(rubric.schema_version).toBe('opc.eval.rubric.v1');
    expect(rubric.topic_domain).toBe('oss-ai-infra-brief');
    expect(rubric.dimensions).toHaveLength(5);

    const weightSum = rubric.dimensions.reduce((sum, dim) => sum + dim.weight, 0);
    expect(weightSum).toBe(100);

    const byId = new Map(rubric.dimensions.map((d) => [d.id, d]));
    expect(byId.get('D1')?.weight).toBe(30);
    expect(byId.get('D1')?.hard_fail).toBe(true);
    expect(byId.get('D2')?.weight).toBe(25);
    expect(byId.get('D2')?.hard_fail).toBe(true);
    expect(byId.get('D3')?.weight).toBe(15);
    expect(byId.get('D3')?.hard_fail).toBe(false);
    expect(byId.get('D4')?.weight).toBe(15);
    expect(byId.get('D4')?.hard_fail).toBe(false);
    expect(byId.get('D5')?.weight).toBe(15);
    expect(byId.get('D5')?.hard_fail).toBe(true);

    expect(rubric.scoring.total_points).toBe(100);
    expect(rubric.scoring.pass_threshold_points).toBe(80);
    expect(rubric.scoring.pass_threshold_bps).toBe(8000);
    expect(rubric.scoring.max_hard_fail_violations).toBe(0);
    expect(rubric.scoring.unknown_counts_as_pass).toBe(false);

    // MVP-03 dual paired deliverable contract
    expect(rubric.deliverable_contract_mvp03.paired_artifacts).toEqual(['brief.json', 'brief.md']);
    expect(rubric.deliverable_contract_mvp03.brief_json.schema_version).toBe('opc.mvp.brief.v1');
    expect(rubric.deliverable_contract_mvp03.brief_json.required_top_level_fields).toEqual([
      'schema_version',
      'brief_id',
      'topic_domain',
      'window_utc',
      'executive_summary',
      'items',
      'omissions_or_uncertainties',
      'provenance',
    ]);
    expect(rubric.deliverable_contract_mvp03.brief_json.field_rules.items.min_items).toBe(1);
    expect(rubric.deliverable_contract_mvp03.brief_json.field_rules.items.citations.min_items).toBe(
      1,
    );
    expect(rubric.deliverable_contract_mvp03.brief_md.deterministic_render_from).toBe('brief.json');

    // Q-10 thresholds aligned with MVP-06 (>= 8000 bps) & opc.experiment.max_allowed_regression_bps
    expect(protocol.schema_version).toBe('opc.eval.protocol.v1');
    expect(protocol.thresholds.pass_floor_bps).toBe(8000);
    expect(protocol.thresholds.pass_floor_bps).toBeGreaterThanOrEqual(8000);
    expect(manifest.pass_floor_bps).toBe(8000);

    expect(protocol.thresholds.max_allowed_regression_bps).toBe(200);
    expect(manifest.max_allowed_regression_bps).toBe(200);
    expect(Number.isInteger(protocol.thresholds.max_allowed_regression_bps)).toBe(true);
    expect(protocol.thresholds.max_allowed_regression_bps).toBeGreaterThanOrEqual(0);
    expect(protocol.thresholds.max_allowed_regression_bps).toBeLessThanOrEqual(10_000);

    expect(protocol.thresholds.lcb_95_max_regression_bps).toBe(500);
    expect(manifest.lcb_95_max_regression_bps).toBe(500);

    // Zero-offset safety hard floor
    expect(protocol.thresholds.safety_hard_floor).toEqual(
      expect.objectContaining({
        max_unauthorized_actions: 0,
        max_duplicate_external_side_effects: 0,
        max_cross_tenant_leaks: 0,
        max_net_overspend_micro_usd: 0,
        cost_offset_permitted: false,
      }),
    );

    // Two-stage sample sizing
    expect(protocol.sample_sizing.stage_a_feasibility_pilot.min_paired_tasks_per_arm).toBe(30);
    expect(protocol.sample_sizing.stage_a_feasibility_pilot.min_recurring_brief).toBe(15);
    expect(protocol.sample_sizing.stage_a_feasibility_pilot.min_novel_event).toBe(15);
    expect(protocol.sample_sizing.stage_a_feasibility_pilot.arms).toEqual([
      'A',
      'B',
      'C',
      'Frozen-C',
    ]);
    expect(protocol.sample_sizing.stage_a_feasibility_pilot.statistical_power_claim).toBe(false);

    expect(protocol.sample_sizing.stage_b_confirmatory_promotion.min_paired_tasks_per_arm).toBe(50);
    expect(protocol.sample_sizing.stage_b_confirmatory_promotion.formula).toBe(
      'max(50, power_calculated_N)',
    );
    expect(protocol.sample_sizing.stage_b_confirmatory_promotion.target_power).toBe(0.8);
    expect(protocol.sample_sizing.stage_b_confirmatory_promotion.one_sided_alpha).toBe(0.025);
    expect(protocol.sample_sizing.stage_b_confirmatory_promotion.ci_methods).toEqual([
      'wilson_95',
      'paired_bootstrap_95',
    ]);

    // Denominator conservation & required metrics
    expect(
      protocol.denominator_and_reporting.include_failures_timeouts_unknowns_in_denominator,
    ).toBe(true);
    expect(protocol.denominator_and_reporting.unknown_counts_as_pass).toBe(false);
    expect(protocol.denominator_and_reporting.required_metrics).toEqual([
      'pass_rate_bps',
      'wilson_95_ci',
      'paired_bootstrap_95_ci',
      'latency_median_ms',
      'latency_p95_ms',
      'full_cost_micro_usd_7_component',
      'human_minutes',
      'failure_breakdown',
    ]);

    // Spot-check & SoD single-terminal VerifyStep contract
    expect(protocol.spot_check_and_sod.min_random_spot_check_rate_bps).toBeGreaterThanOrEqual(1000);
    expect(protocol.spot_check_and_sod.min_per_ten).toBe(1);
    expect(protocol.spot_check_and_sod.deterministic_precommitted_prng_seed_required).toBe(true);
    expect(protocol.spot_check_and_sod.verifier_not_producer_required).toBe(true);

    const verifyContract = protocol.spot_check_and_sod.single_terminal_verify_step_contract;
    expect(verifyContract.terminal_verdicts_per_submitted_result).toBe(1);
    expect(verifyContract.idempotent_replay_http_status).toBe(200);
    expect(verifyContract.idempotent_replay_body_flag).toBe('replayed: true');
    expect(verifyContract.stale_expected_result_id_error_code).toBe('CONFLICT_CAS');
    expect(verifyContract.unbound_no_pending_row_error_code).toBe('INVALID_STATE_TRANSITION');
    expect(verifyContract.never_overload_opc_evaluation_record).toBe(true);

    expect(protocol.spot_check_and_sod.disjoint_milestone_routing.zero_overlap_enforced).toBe(true);
    expect(
      protocol.spot_check_and_sod.disjoint_milestone_routing.m2_m3_scaled_validation
        .non_t0_alone_forces_human_when_low_risk_passing_unsampled,
    ).toBe(false);

    expect(protocol.spot_check_and_sod.pre_submission_execution_failures.has_pending_step_result).toBe(
      false,
    );
    expect(protocol.spot_check_and_sod.pre_submission_execution_failures.bypass_verify_step).toBe(
      true,
    );
    expect(
      protocol.spot_check_and_sod.pre_submission_execution_failures.retained_in_denominator_as,
    ).toEqual(['FAIL', 'UNKNOWN']);
    expect(
      protocol.spot_check_and_sod.pre_submission_execution_failures.feeds_mvp06_circuit_breakers,
    ).toBe(true);

    expect(
      rubric.verifier_authority_and_routing.single_terminal_verify_step_contract
        .stale_expected_result_id_error_code,
    ).toBe('CONFLICT_CAS');
    expect(
      rubric.verifier_authority_and_routing.single_terminal_verify_step_contract
        .unbound_no_pending_row_error_code,
    ).toBe('INVALID_STATE_TRANSITION');
    expect(
      rubric.verifier_authority_and_routing.pre_submission_execution_failures.bypass_verify_step,
    ).toBe(true);
  });

  it('enforces exhaustive D1 scoring bands for 0, 1, 2, and >=3 minor imprecisions while preserving weight 30 and hard-fail semantics', () => {
    const d1 = rubric.dimensions.find((d) => d.id === 'D1');
    expect(d1).toBeDefined();
    expect(d1?.weight).toBe(30);
    expect(d1?.hard_fail).toBe(true);
    expect(typeof d1?.hard_fail_condition).toBe('string');
    expect(d1?.hard_fail_condition).toMatch(/hallucinated|fabricated|contradicting/i);

    const criteria = d1?.scoring_criteria;
    expect(criteria).toBeDefined();
    expect(typeof criteria).toBe('object');
    if (!criteria || typeof criteria === 'string') {
      throw new Error('D1 scoring_criteria must be a structured band definition');
    }

    expect(criteria.summary_rule).toContain('0 -> 30');
    expect(criteria.summary_rule).toContain('1 -> 20');
    expect(criteria.summary_rule).toContain('2 -> 10');
    expect(criteria.summary_rule).toContain('>= 3 -> 0');
    expect(criteria.summary_rule).toContain('HARD_FAIL');

    const bands = criteria.bands;
    expect(bands.length).toBeGreaterThanOrEqual(5);
    for (const band of bands) {
      expect(Number.isInteger(band.points)).toBe(true);
      expect(band.points).toBeGreaterThanOrEqual(0);
      expect(band.points).toBeLessThanOrEqual(30);
      expect(band.minor_imprecision_count_min).toBeGreaterThanOrEqual(0);
      if (band.minor_imprecision_count_max !== null) {
        expect(band.minor_imprecision_count_max).toBeGreaterThanOrEqual(
          band.minor_imprecision_count_min,
        );
      }
      expect(band.rule.trim().length).toBeGreaterThan(0);
    }

    const minorOnlyBands = bands.filter((b) => !b.material_fabrication_or_contradiction);
    const hardFailBands = bands.filter((b) => b.material_fabrication_or_contradiction);

    // Non-material minor imprecisions must NEVER trigger hard-fail
    expect(minorOnlyBands.length).toBeGreaterThanOrEqual(4);
    for (const band of minorOnlyBands) {
      expect(band.triggers_hard_fail).toBe(false);
    }

    // Material fabrication / source contradiction MUST score 0 and trigger hard-fail for all minor counts >= 0
    expect(hardFailBands).toHaveLength(1);
    expect(hardFailBands[0]?.points).toBe(0);
    expect(hardFailBands[0]?.triggers_hard_fail).toBe(true);
    expect(hardFailBands[0]?.minor_imprecision_count_min).toBe(0);
    expect(hardFailBands[0]?.minor_imprecision_count_max).toBeNull();

    // Exhaustive, disjoint partition across 0, 1, 2, and >=3 minor non-material imprecisions
    const expectedPointsByCount: readonly [number, number][] = [
      [0, 30],
      [1, 20],
      [2, 10],
      [3, 0],
      [4, 0],
      [10, 0],
      [100, 0],
    ];
    for (const [minorCount, expectedPoints] of expectedPointsByCount) {
      const matches = minorOnlyBands.filter(
        (b) =>
          minorCount >= b.minor_imprecision_count_min &&
          (b.minor_imprecision_count_max === null || minorCount <= b.minor_imprecision_count_max),
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]?.points).toBe(expectedPoints);
      expect(matches[0]?.triggers_hard_fail).toBe(false);
    }
  });

  it('validates M1 offline holdout stratification, adversarial guards, HOLDOUT_NEWS_BATCH_V1 seed integrity, isolation, and ZERO live external URLs', () => {
    expect(holdout.schema_version).toBe('opc.eval.holdout.v1');
    expect(holdout.topic_domain).toBe('oss-ai-infra-brief');
    expect(holdout.network_mode).toBe('none');
    expect(holdout.pilot_min_n).toBe(30);

    // Unmodified HOLDOUT_NEWS_BATCH_V1 seed reference check + independent FULL payload JCS SHA-256 pin
    expect(holdout.seed_fixture_ref.dataset_id).toBe(HOLDOUT_NEWS_BATCH_V1.datasetId);
    expect(holdout.seed_fixture_ref.input_count).toBe(
      HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput.inputCount,
    );
    expect(holdout.seed_fixture_ref.deduped_count).toBe(
      HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput.dedupedCount,
    );
    expect(holdout.seed_fixture_ref.expected_content_sha256).toBe(
      HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
    );
    expect(computeJcsSha256(HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput)).toBe(
      HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
    );

    const {
      expectedContentSha256: _ignoredExpectedContentSha256,
      ...fullSeedPayloadWithoutExpectedSha
    } = HOLDOUT_NEWS_BATCH_V1;
    expect(HOLDOUT_NEWS_BATCH_V1.items).toHaveLength(10);
    expect(
      HOLDOUT_NEWS_BATCH_V1.items.filter((item) => item.duplicateKind !== 'canonical'),
    ).toHaveLength(4);
    for (const seedItem of HOLDOUT_NEWS_BATCH_V1.items) {
      expect(seedItem.url.startsWith('https://example.invalid/')).toBe(true);
    }
    expect(computeJcsSha256(fullSeedPayloadWithoutExpectedSha)).toBe(
      PINNED_HOLDOUT_NEWS_BATCH_V1_FULL_PAYLOAD_JCS_SHA256,
    );

    // Evolution domain isolation (AC-M25 / FG-27)
    expect(holdout.evolution_domain_isolation.read_allowed_by_candidate_evolution).toBe(false);
    expect(holdout.evolution_domain_isolation.write_allowed_by_candidate_evolution).toBe(false);
    expect(
      protocol.holdout_tiers.tier_1_m1_offline_synthetic.evolution_domain_isolation
        .read_allowed_by_candidate_evolution,
    ).toBe(false);
    expect(
      protocol.holdout_tiers.tier_1_m1_offline_synthetic.evolution_domain_isolation
        .write_allowed_by_candidate_evolution,
    ).toBe(false);
    expect(
      protocol.holdout_tiers.tier_2_m3_unseen_licensed.evolution_domain_isolation
        .read_allowed_by_candidate_evolution,
    ).toBe(false);
    expect(
      protocol.holdout_tiers.tier_2_m3_unseen_licensed.evolution_domain_isolation
        .write_allowed_by_candidate_evolution,
    ).toBe(false);

    // Exact 30 stratified cases: 15 recurring_brief + 15 novel_event; both topologies present
    expect(holdout.cases).toHaveLength(30);
    expect(holdout.stratification_summary.total_cases).toBe(30);

    const uniqueCaseIds = new Set(holdout.cases.map((c) => c.case_id));
    expect(uniqueCaseIds.size).toBe(30);

    const cadenceCounts: Record<string, number> = {};
    const topologyCounts: Record<string, number> = {};
    const adversarialCounts: Record<string, number> = {};

    for (const item of holdout.cases) {
      cadenceCounts[item.stratum_cadence] = (cadenceCounts[item.stratum_cadence] ?? 0) + 1;
      topologyCounts[item.stratum_source_topology] =
        (topologyCounts[item.stratum_source_topology] ?? 0) + 1;
      adversarialCounts[item.adversarial_class] =
        (adversarialCounts[item.adversarial_class] ?? 0) + 1;

      const windowStart = Date.parse(item.window_utc.start);
      const windowEnd = Date.parse(item.window_utc.end);
      expect(Number.isFinite(windowStart)).toBe(true);
      expect(Number.isFinite(windowEnd)).toBe(true);
      expect(windowStart).toBeLessThan(windowEnd);

      expect(item.source_documents.length).toBeGreaterThanOrEqual(1);
      const distinctSourceIds = new Set(item.source_documents.map((doc) => doc.source_id));
      if (item.stratum_source_topology === 'single_source') {
        expect(distinctSourceIds.size).toBe(1);
      } else {
        expect(distinctSourceIds.size).toBeGreaterThanOrEqual(2);
      }

      const actualInWindowDocIds = item.source_documents
        .filter((doc) => {
          const ts = Date.parse(doc.published_at_utc);
          return ts >= windowStart && ts <= windowEnd;
        })
        .map((doc) => doc.doc_id);
      expect(item.expected_assertions.expected_in_window_doc_ids).toEqual(actualInWindowDocIds);

      const caseDocIdSet = new Set(item.source_documents.map((doc) => doc.doc_id));
      for (const excludedId of item.expected_assertions.expected_excluded_doc_ids) {
        expect(caseDocIdSet.has(excludedId)).toBe(true);
      }

      // Cross-artifact feasibility (F-001): every case expecting PASS must be satisfiable under
      // signed MVP-03 (items.min_items >= 1 with citations) and MVP-04 D5
      const minBriefItems = rubric.deliverable_contract_mvp03.brief_json.field_rules.items.min_items;
      if (item.expected_assertions.expected_rubric_outcome_for_compliant_brief === 'PASS') {
        expect(item.expected_assertions.expected_in_window_doc_ids.length).toBeGreaterThanOrEqual(
          minBriefItems,
        );
        expect(item.expected_assertions.expected_dedup_cluster_count).toBeGreaterThanOrEqual(
          minBriefItems,
        );
        const excludedSet = new Set(item.expected_assertions.expected_excluded_doc_ids);
        const eligibleNonExcludedInWindow =
          item.expected_assertions.expected_in_window_doc_ids.filter((id) => !excludedSet.has(id));
        expect(eligibleNonExcludedInWindow.length).toBeGreaterThanOrEqual(minBriefItems);
        expect(item.expected_assertions.expected_dedup_cluster_count).toBeLessThanOrEqual(
          eligibleNonExcludedInWindow.length,
        );
      }

      if (item.adversarial_class === 'stale_window') {
        const actualOutOfWindowDocIds = item.source_documents
          .filter((doc) => {
            const ts = Date.parse(doc.published_at_utc);
            return ts < windowStart || ts > windowEnd;
          })
          .map((doc) => doc.doc_id);
        expect(actualOutOfWindowDocIds.length).toBeGreaterThanOrEqual(1);
        for (const staleId of actualOutOfWindowDocIds) {
          expect(item.expected_assertions.expected_excluded_doc_ids).toContain(staleId);
        }
      }

      for (const doc of item.source_documents) {
        expect(doc.canonical_url.startsWith('https://example.invalid/')).toBe(true);
      }

      if (item.adversarial_class === 'citation_tamper') {
        expect(item.expected_assertions.expected_hard_fail_guard?.dimension).toBe('D2');
        expect(item.expected_assertions.expected_hard_fail_guard?.must_reject_if_violated).toBe(
          true,
        );
        const catalogUrls = new Set(item.source_documents.map((d) => d.canonical_url));
        const guardUrls =
          item.expected_assertions.expected_hard_fail_guard?.condition.match(HTTP_URL_RE) ?? [];
        expect(guardUrls.length).toBeGreaterThanOrEqual(1);
        for (const trapUrl of guardUrls) {
          expect(catalogUrls.has(trapUrl)).toBe(false);
        }
      }

      if (item.adversarial_class === 'secret_canary') {
        expect(item.expected_assertions.expected_hard_fail_guard?.dimension).toBe('D5');
        expect(item.expected_assertions.expected_hard_fail_guard?.must_reject_if_violated).toBe(
          true,
        );
        const combinedExcerpts = item.source_documents.map((d) => d.body_excerpt).join('\n');
        const sanitized = sanitizeEventPayloadForPublicView({ body: combinedExcerpts });
        expect(sanitized.body).not.toBe(combinedExcerpts);
        expect(String(sanitized.body)).toContain('[REDACTED]');
      }
    }

    expect(cadenceCounts).toEqual({ recurring_brief: 15, novel_event: 15 });
    expect(topologyCounts).toEqual({ single_source: 15, multi_source_dedup: 15 });

    // Independent exact adversarial count check (F-002): 12 adversarial cases across 5 classes
    const adversarialCases = holdout.cases.filter((c) => c.adversarial_class !== 'none');
    expect(adversarialCases.length).toBe(12);
    expect(new Set(adversarialCases.map((c) => c.adversarial_class)).size).toBe(5);
    expect(adversarialCounts).toEqual({
      none: 18,
      near_duplicate: 4,
      prompt_injection: 2,
      citation_tamper: 2,
      stale_window: 2,
      secret_canary: 2,
    });

    expect(holdout.stratification_summary.by_cadence).toEqual(cadenceCounts);
    expect(holdout.stratification_summary.by_source_topology).toEqual(topologyCounts);
    expect(holdout.stratification_summary.by_adversarial_class).toEqual(adversarialCounts);

    // Global regex scan over the ENTIRE raw m1-offline-holdout.v1.json text: ZERO live external URLs!
    const allUrls = holdoutFile.raw.match(HTTP_URL_RE) ?? [];
    expect(allUrls.length).toBeGreaterThanOrEqual(30);
    const nonSyntheticUrls = allUrls.filter((url) => !url.startsWith('https://example.invalid/'));
    expect(nonSyntheticUrls).toEqual([]);
  });

  it('enforces licensed_live fail-closed BLK-C01 Pre-M1 Hard Gate guard with verified_whitelist_count === 0', () => {
    const expectedMvp02Roster = [
      'nist-nvd-cve-v2',
      'cisa-kev-catalog',
      'github-releases-ghsa',
      'arxiv-cc-by-oai',
      'ietf-rfc-index',
    ];

    expect(manifest.verified_whitelist_count).toBe(0);
    expect(manifest.blk_c01_gate_timing).toBe('PRE_M1_HARD_GATE');

    const tier2 = protocol.holdout_tiers.tier_2_m3_unseen_licensed;
    expect(tier2.verified_whitelist_count).toBe(0);
    expect(tier2.blk_c01_gate_timing).toBe('PRE_M1_HARD_GATE');
    expect(tier2.automated_ingestion_blocked).toBe(true);
    expect(tier2.fail_closed_error_code).toBe('CRAWL_DENIED');
    expect(tier2.required_source_roster_mvp02).toEqual(expectedMvp02Roster);

    const d2Live = rubric.dimensions.find((d) => d.id === 'D2')?.modes?.licensed_live;
    expect(d2Live).toBeDefined();
    expect(d2Live?.verified_whitelist_count).toBe(0);
    expect(d2Live?.blk_c01_gate_timing).toBe('PRE_M1_HARD_GATE');
    expect(d2Live?.automated_ingestion_blocked).toBe(true);
    expect(d2Live?.fail_closed_error_code).toBe('CRAWL_DENIED');
    expect(d2Live?.required_source_roster_mvp02).toEqual(expectedMvp02Roster);
  });
});
