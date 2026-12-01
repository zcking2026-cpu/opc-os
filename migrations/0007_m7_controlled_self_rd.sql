-- OPC OS Phase 7 (M7) Controlled System Self-R&D, Isolated Staging/CI Attestation,
-- 3-Domain SoD Release Decisions, & Canary Auto-Rollback PostgreSQL 16 Schema
-- Depends on:
--   * migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
--   * migrations/0001_m1_kernel.sql (opc.company, opc.principal)
-- Notes:
--   * Every persisted domain table carries company_id uuid NOT NULL REFERENCES opc.company(id)
--     with composite tenant-scoped FKs for every cross-table reference.
--   * Phase 7 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values, versions, and worker epochs use exact integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * All basis-point metrics, counts, and latency values use exact integer.
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Self-Diagnosis Findings (LIFE-07-01, Immutable)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.self_diagnosis_finding (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  signal_key text NOT NULL CHECK (btrim(signal_key, E' \t\r\n') <> ''),
  signal_source text NOT NULL CHECK (
    signal_source IN ('SLO_BURN', 'EXECUTION_FRICTION', 'REPLAY_DIVERGENCE', 'COMPLEXITY_COST')
  ),
  severity text NOT NULL CHECK (severity IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  summary text NOT NULL CHECK (btrim(summary, E' \t\r\n') <> ''),
  evidence_refs_json jsonb NOT NULL CHECK (
    jsonb_typeof(evidence_refs_json) = 'array' AND jsonb_array_length(evidence_refs_json) >= 1
  ),
  reusable_capability_checked boolean NOT NULL,
  reusable_capability_slugs_json jsonb NOT NULL CHECK (
    jsonb_typeof(reusable_capability_slugs_json) = 'array'
  ),
  measured_cost_micro_usd bigint NOT NULL CHECK (measured_cost_micro_usd >= 0),
  latency_p95_ms integer NOT NULL CHECK (latency_p95_ms >= 0),
  occurrence_count integer NOT NULL CHECK (occurrence_count >= 1),
  finding_digest text NOT NULL CHECK (finding_digest ~ '^[0-9a-f]{64}$'),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_self_diagnosis_finding_company_severity_recorded
  ON opc.self_diagnosis_finding (company_id, severity, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_self_diagnosis_finding_company_source_key
  ON opc.self_diagnosis_finding (company_id, signal_source, signal_key, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_self_diagnosis_finding_company_recorder
  ON opc.self_diagnosis_finding (company_id, recorded_by_principal_id);

DROP TRIGGER IF EXISTS trg_self_diagnosis_finding_immutable ON opc.self_diagnosis_finding;
CREATE TRIGGER trg_self_diagnosis_finding_immutable
  BEFORE UPDATE OR DELETE ON opc.self_diagnosis_finding
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 2. System Change Proposals & Lifecycle Guards (LIFE-07-01, RCX-02)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.system_change_proposal (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  finding_id uuid NOT NULL,
  title text NOT NULL CHECK (btrim(title, E' \t\r\n') <> ''),
  base_release text NOT NULL CHECK (btrim(base_release, E' \t\r\n') <> ''),
  baseline_hash text NOT NULL CHECK (baseline_hash ~ '^[0-9a-f]{64}$'),
  candidate_hash text NULL CHECK (candidate_hash IS NULL OR candidate_hash ~ '^[0-9a-f]{64}$'),
  diff_digest text NULL CHECK (diff_digest IS NULL OR diff_digest ~ '^[0-9a-f]{64}$'),
  scope_ref text NOT NULL CHECK (btrim(scope_ref, E' \t\r\n') <> ''),
  mutex_group text NULL CHECK (mutex_group IS NULL OR btrim(mutex_group, E' \t\r\n') <> ''),
  coupled_subsystems_json jsonb NOT NULL CHECK (jsonb_typeof(coupled_subsystems_json) = 'array'),
  risk_level text NOT NULL CHECK (risk_level IN ('CRITICAL', 'HIGH', 'MEDIUM', 'LOW')),
  evidence_refs_json jsonb NOT NULL CHECK (
    jsonb_typeof(evidence_refs_json) = 'array' AND jsonb_array_length(evidence_refs_json) >= 1
  ),
  target_metrics_json jsonb NOT NULL CHECK (jsonb_typeof(target_metrics_json) = 'object'),
  dependency_closure_hash text NOT NULL CHECK (dependency_closure_hash ~ '^[0-9a-f]{64}$'),
  lineage_complete boolean NOT NULL,
  cost_cap_micro_usd bigint NOT NULL CHECK (cost_cap_micro_usd > 0),
  traffic_cap_bps integer NOT NULL CHECK (traffic_cap_bps BETWEEN 1 AND 10000),
  rollback_plan_json jsonb NOT NULL CHECK (jsonb_typeof(rollback_plan_json) = 'object'),
  rd_client_request_key text NULL CHECK (
    rd_client_request_key IS NULL OR btrim(rd_client_request_key, E' \t\r\n') <> ''
  ),
  rd_runtime_state text NOT NULL DEFAULT 'NOT_STARTED' CHECK (
    rd_runtime_state IN ('NOT_STARTED', 'DISPATCHED', 'COMPLETED', 'UNKNOWN', 'CANCEL_REQUESTED', 'FAILED')
  ),
  proposer_principal_id uuid NOT NULL,
  implementer_principal_id uuid NOT NULL,
  status text NOT NULL CHECK (
    status IN ('DRAFT', 'REVIEW', 'EXPERIMENT', 'CANARY', 'ACTIVE', 'REJECTED', 'QUARANTINED', 'ROLLED_BACK')
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, baseline_hash, scope_ref),
  UNIQUE (company_id, id, proposer_principal_id, implementer_principal_id),
  CHECK (
    status NOT IN ('EXPERIMENT', 'CANARY', 'ACTIVE')
    OR (lineage_complete = true AND candidate_hash IS NOT NULL AND diff_digest IS NOT NULL)
  ),
  CHECK (rd_runtime_state = 'NOT_STARTED' OR rd_client_request_key IS NOT NULL),
  FOREIGN KEY (company_id, finding_id) REFERENCES opc.self_diagnosis_finding(company_id, id),
  FOREIGN KEY (company_id, proposer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, implementer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_system_change_proposal_company_client_request_key
  ON opc.system_change_proposal (company_id, rd_client_request_key)
  WHERE rd_client_request_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_system_change_proposal_company_status
  ON opc.system_change_proposal (company_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_system_change_proposal_company_finding
  ON opc.system_change_proposal (company_id, finding_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_system_change_proposal_company_mutex_status
  ON opc.system_change_proposal (company_id, mutex_group, status)
  WHERE mutex_group IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_system_change_proposal_company_runtime_state
  ON opc.system_change_proposal (company_id, rd_runtime_state, updated_at DESC);

CREATE OR REPLACE FUNCTION opc.guard_system_change_proposal_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'system_change_proposal cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.finding_id IS DISTINCT FROM OLD.finding_id
    OR NEW.base_release IS DISTINCT FROM OLD.base_release
    OR NEW.baseline_hash IS DISTINCT FROM OLD.baseline_hash
    OR NEW.scope_ref IS DISTINCT FROM OLD.scope_ref
    OR NEW.mutex_group IS DISTINCT FROM OLD.mutex_group
    OR NEW.coupled_subsystems_json IS DISTINCT FROM OLD.coupled_subsystems_json
    OR NEW.evidence_refs_json IS DISTINCT FROM OLD.evidence_refs_json
    OR NEW.target_metrics_json IS DISTINCT FROM OLD.target_metrics_json
    OR NEW.rollback_plan_json IS DISTINCT FROM OLD.rollback_plan_json
    OR NEW.dependency_closure_hash IS DISTINCT FROM OLD.dependency_closure_hash
    OR NEW.lineage_complete IS DISTINCT FROM OLD.lineage_complete
    OR NEW.proposer_principal_id IS DISTINCT FROM OLD.proposer_principal_id
    OR NEW.implementer_principal_id IS DISTINCT FROM OLD.implementer_principal_id
    OR NEW.cost_cap_micro_usd IS DISTINCT FROM OLD.cost_cap_micro_usd
    OR NEW.traffic_cap_bps IS DISTINCT FROM OLD.traffic_cap_bps
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'system_change_proposal identity, finding, baseline, scope, governance specs, principals, caps, and created_at are immutable';
  END IF;

  IF OLD.status <> 'DRAFT' AND (
    NEW.title IS DISTINCT FROM OLD.title
    OR NEW.risk_level IS DISTINCT FROM OLD.risk_level
  ) THEN
    RAISE EXCEPTION 'system_change_proposal title and risk_level are locked once status leaves DRAFT';
  END IF;

  IF OLD.rd_client_request_key IS NOT NULL
    AND NEW.rd_client_request_key IS DISTINCT FROM OLD.rd_client_request_key THEN
    RAISE EXCEPTION 'system_change_proposal rd_client_request_key cannot be modified once persisted';
  END IF;

  IF OLD.candidate_hash IS NOT NULL
    AND NEW.candidate_hash IS DISTINCT FROM OLD.candidate_hash THEN
    RAISE EXCEPTION 'system_change_proposal candidate_hash is locked once set';
  END IF;

  IF OLD.diff_digest IS NOT NULL
    AND NEW.diff_digest IS DISTINCT FROM OLD.diff_digest THEN
    RAISE EXCEPTION 'system_change_proposal diff_digest is locked once set';
  END IF;

  IF OLD.status IN ('REJECTED', 'QUARANTINED', 'ROLLED_BACK') THEN
    RAISE EXCEPTION 'terminal system_change_proposal status % cannot be modified', OLD.status;
  END IF;

  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'REVIEW', 'REJECTED', 'QUARANTINED'))
    OR (OLD.status = 'REVIEW' AND NEW.status IN ('REVIEW', 'EXPERIMENT', 'REJECTED', 'QUARANTINED'))
    OR (OLD.status = 'EXPERIMENT' AND NEW.status IN ('EXPERIMENT', 'CANARY', 'REJECTED', 'QUARANTINED'))
    OR (OLD.status = 'CANARY' AND NEW.status IN ('CANARY', 'ACTIVE', 'QUARANTINED', 'ROLLED_BACK'))
    OR (OLD.status = 'ACTIVE' AND NEW.status IN ('ACTIVE', 'QUARANTINED', 'ROLLED_BACK'))
  ) THEN
    RAISE EXCEPTION 'forbidden system_change_proposal status transition from % to %',
      OLD.status, NEW.status;
  END IF;

  IF NOT (
    (
      OLD.rd_runtime_state = 'NOT_STARTED'
      AND NEW.rd_runtime_state IN ('NOT_STARTED', 'DISPATCHED', 'CANCEL_REQUESTED', 'FAILED', 'COMPLETED')
    )
    OR (
      OLD.rd_runtime_state = 'DISPATCHED'
      AND NEW.rd_runtime_state IN ('DISPATCHED', 'COMPLETED', 'UNKNOWN', 'CANCEL_REQUESTED', 'FAILED')
    )
    OR (
      OLD.rd_runtime_state = 'CANCEL_REQUESTED'
      AND NEW.rd_runtime_state IN ('CANCEL_REQUESTED', 'COMPLETED', 'UNKNOWN', 'FAILED')
    )
    OR (OLD.rd_runtime_state = 'UNKNOWN' AND NEW.rd_runtime_state IN ('UNKNOWN', 'FAILED'))
    OR (OLD.rd_runtime_state = 'COMPLETED' AND NEW.rd_runtime_state = 'COMPLETED')
    OR (OLD.rd_runtime_state = 'FAILED' AND NEW.rd_runtime_state = 'FAILED')
  ) THEN
    RAISE EXCEPTION 'forbidden system_change_proposal rd_runtime_state transition from % to %',
      OLD.rd_runtime_state, NEW.rd_runtime_state;
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'system_change_proposal version cannot decrease (% < %)',
      NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_system_change_proposal_guard ON opc.system_change_proposal;
CREATE TRIGGER trg_system_change_proposal_guard
  BEFORE UPDATE OR DELETE ON opc.system_change_proposal
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_system_change_proposal_mutation();

-- ============================================================================
-- 3. Isolated Staging/CI Build Attestations (LIFE-07-02, ENG-014, Immutable)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.build_attestation (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  proposal_id uuid NOT NULL,
  baseline_hash text NOT NULL CHECK (baseline_hash ~ '^[0-9a-f]{64}$'),
  candidate_hash text NOT NULL CHECK (candidate_hash ~ '^[0-9a-f]{64}$'),
  scope_ref text NOT NULL CHECK (btrim(scope_ref, E' \t\r\n') <> ''),
  source_digest text NOT NULL CHECK (source_digest ~ '^[0-9a-f]{64}$'),
  diff_digest text NOT NULL CHECK (diff_digest ~ '^[0-9a-f]{64}$'),
  dependencies_lock_digest text NOT NULL CHECK (dependencies_lock_digest ~ '^[0-9a-f]{64}$'),
  sandbox_image_digest text NOT NULL CHECK (btrim(sandbox_image_digest, E' \t\r\n') <> ''),
  network_mode text NOT NULL CHECK (network_mode = 'none'),
  prod_creds_present boolean NOT NULL CHECK (prod_creds_present = false),
  firewall_passed boolean NOT NULL,
  ast_blast_radius_json jsonb NOT NULL CHECK (jsonb_typeof(ast_blast_radius_json) = 'object'),
  proposer_principal_id uuid NOT NULL,
  implementer_principal_id uuid NOT NULL,
  verifier_principal_id uuid NOT NULL,
  sample_size integer NOT NULL CHECK (sample_size >= 0),
  observed_passes integer NOT NULL CHECK (observed_passes >= 0),
  unknown_count integer NOT NULL CHECK (unknown_count >= 0),
  verdict text NOT NULL CHECK (verdict IN ('PASS', 'FAIL', 'UNKNOWN')),
  rd_cost_micro_usd bigint NOT NULL CHECK (rd_cost_micro_usd >= 0),
  ci_cost_micro_usd bigint NOT NULL CHECK (ci_cost_micro_usd >= 0),
  attestation_digest text NOT NULL CHECK (attestation_digest ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, proposal_id, baseline_hash, candidate_hash, scope_ref, verifier_principal_id),
  CHECK (
    verifier_principal_id <> proposer_principal_id
    AND verifier_principal_id <> implementer_principal_id
  ),
  CHECK (unknown_count <= sample_size AND observed_passes <= sample_size - unknown_count),
  CHECK (
    verdict <> 'PASS'
    OR (firewall_passed = true AND sample_size > 0 AND observed_passes > 0)
  ),
  FOREIGN KEY (company_id, proposal_id, baseline_hash, scope_ref)
    REFERENCES opc.system_change_proposal(company_id, id, baseline_hash, scope_ref),
  FOREIGN KEY (company_id, proposal_id, proposer_principal_id, implementer_principal_id)
    REFERENCES opc.system_change_proposal(company_id, id, proposer_principal_id, implementer_principal_id),
  FOREIGN KEY (company_id, verifier_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_build_attestation_company_proposal_recorded
  ON opc.build_attestation (company_id, proposal_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_build_attestation_company_verdict
  ON opc.build_attestation (company_id, verdict, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_build_attestation_company_verifier
  ON opc.build_attestation (company_id, verifier_principal_id);

CREATE OR REPLACE FUNCTION opc.guard_build_attestation_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_verifier_kind text;
  v_cand_hash text;
  v_diff_digest text;
  v_prop_status text;
BEGIN
  SELECT p.kind
    INTO v_verifier_kind
    FROM opc.principal p
    WHERE p.company_id = NEW.company_id
      AND p.id = NEW.verifier_principal_id;

  IF FOUND AND v_verifier_kind = 'agent' THEN
    RAISE EXCEPTION 'build_attestation verifier_principal_id % cannot be kind agent',
      NEW.verifier_principal_id;
  END IF;

  SELECT scp.candidate_hash, scp.diff_digest, scp.status
    INTO v_cand_hash, v_diff_digest, v_prop_status
    FROM opc.system_change_proposal scp
    WHERE scp.company_id = NEW.company_id
      AND scp.id = NEW.proposal_id;

  IF FOUND THEN
    IF v_cand_hash IS NULL OR NEW.candidate_hash IS DISTINCT FROM v_cand_hash THEN
      RAISE EXCEPTION 'build_attestation candidate_hash % does not match system_change_proposal % candidate_hash %',
        NEW.candidate_hash, NEW.proposal_id, v_cand_hash;
    END IF;

    IF v_diff_digest IS NULL OR NEW.diff_digest IS DISTINCT FROM v_diff_digest THEN
      RAISE EXCEPTION 'build_attestation diff_digest % does not match system_change_proposal % diff_digest %',
        NEW.diff_digest, NEW.proposal_id, v_diff_digest;
    END IF;

    IF NEW.verdict = 'PASS' AND v_prop_status IN ('REJECTED', 'QUARANTINED', 'ROLLED_BACK') THEN
      RAISE EXCEPTION 'build_attestation cannot record PASS verdict for terminal system_change_proposal % in status %',
        NEW.proposal_id, v_prop_status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_build_attestation_insert_guard ON opc.build_attestation;
CREATE TRIGGER trg_build_attestation_insert_guard
  BEFORE INSERT ON opc.build_attestation
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_build_attestation_insert();

DROP TRIGGER IF EXISTS trg_build_attestation_immutable ON opc.build_attestation;
CREATE TRIGGER trg_build_attestation_immutable
  BEFORE UPDATE OR DELETE ON opc.build_attestation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 4. System Release Decisions (3-Domain SoD, Human Approver, R-05, Immutable)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.system_release_decision (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  proposal_id uuid NOT NULL,
  attestation_id uuid NOT NULL,
  baseline_hash text NOT NULL CHECK (baseline_hash ~ '^[0-9a-f]{64}$'),
  candidate_hash text NOT NULL CHECK (candidate_hash ~ '^[0-9a-f]{64}$'),
  scope_ref text NOT NULL CHECK (btrim(scope_ref, E' \t\r\n') <> ''),
  decision text NOT NULL CHECK (decision IN ('REJECT', 'CANARY', 'PROMOTE', 'REVOKE')),
  proposer_principal_id uuid NOT NULL,
  implementer_principal_id uuid NOT NULL,
  verifier_principal_id uuid NOT NULL,
  approver_principal_id uuid NOT NULL,
  rollout_policy_json jsonb NOT NULL CHECK (jsonb_typeof(rollout_policy_json) = 'object'),
  full_cost_comparison_json jsonb NOT NULL CHECK (
    jsonb_typeof(full_cost_comparison_json) = 'object'
  ),
  net_savings_micro_usd bigint NOT NULL,
  expires_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decision_digest text NOT NULL CHECK (decision_digest ~ '^[0-9a-f]{64}$'),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, proposal_id),
  CHECK (
    verifier_principal_id <> proposer_principal_id
    AND verifier_principal_id <> implementer_principal_id
    AND approver_principal_id <> proposer_principal_id
    AND approver_principal_id <> implementer_principal_id
    AND approver_principal_id <> verifier_principal_id
  ),
  CHECK (decision NOT IN ('CANARY', 'PROMOTE') OR net_savings_micro_usd > 0),
  CHECK (expires_at > recorded_at),
  FOREIGN KEY (company_id, proposal_id, baseline_hash, scope_ref)
    REFERENCES opc.system_change_proposal(company_id, id, baseline_hash, scope_ref),
  FOREIGN KEY (company_id, proposal_id, proposer_principal_id, implementer_principal_id)
    REFERENCES opc.system_change_proposal(company_id, id, proposer_principal_id, implementer_principal_id),
  FOREIGN KEY (
    company_id, attestation_id, proposal_id, baseline_hash, candidate_hash, scope_ref, verifier_principal_id
  ) REFERENCES opc.build_attestation(
    company_id, id, proposal_id, baseline_hash, candidate_hash, scope_ref, verifier_principal_id
  ),
  FOREIGN KEY (company_id, approver_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_system_release_decision_company_proposal_recorded
  ON opc.system_release_decision (company_id, proposal_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_system_release_decision_company_decision_expires
  ON opc.system_release_decision (company_id, decision, expires_at DESC);

CREATE INDEX IF NOT EXISTS idx_system_release_decision_company_approver
  ON opc.system_release_decision (company_id, approver_principal_id);

CREATE OR REPLACE FUNCTION opc.guard_system_release_decision_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_verdict text;
  v_firewall_passed boolean;
  v_approver_kind text;
  v_prop_status text;
BEGIN
  SELECT p.kind
    INTO v_approver_kind
    FROM opc.principal p
    WHERE p.company_id = NEW.company_id
      AND p.id = NEW.approver_principal_id;

  IF FOUND AND v_approver_kind IS DISTINCT FROM 'human' THEN
    RAISE EXCEPTION 'system_release_decision % requires human approver_principal_id %, got kind %',
      NEW.decision, NEW.approver_principal_id, v_approver_kind;
  END IF;

  IF NEW.decision IN ('CANARY', 'PROMOTE') THEN
    SELECT scp.status
      INTO v_prop_status
      FROM opc.system_change_proposal scp
      WHERE scp.company_id = NEW.company_id
        AND scp.id = NEW.proposal_id;

    IF FOUND AND v_prop_status IN ('REJECTED', 'QUARANTINED', 'ROLLED_BACK') THEN
      RAISE EXCEPTION 'system_release_decision % cannot target terminal proposal % in status %',
        NEW.decision, NEW.proposal_id, v_prop_status;
    END IF;

    SELECT ba.verdict, ba.firewall_passed
      INTO v_verdict, v_firewall_passed
      FROM opc.build_attestation ba
      WHERE ba.company_id = NEW.company_id
        AND ba.id = NEW.attestation_id;

    IF FOUND THEN
      IF v_verdict IS DISTINCT FROM 'PASS' OR v_firewall_passed IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'system_release_decision % requires build_attestation % with verdict PASS and firewall_passed = true (got verdict=%, firewall_passed=%)',
          NEW.decision, NEW.attestation_id, v_verdict, v_firewall_passed;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_system_release_decision_insert_guard ON opc.system_release_decision;
CREATE TRIGGER trg_system_release_decision_insert_guard
  BEFORE INSERT ON opc.system_release_decision
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_system_release_decision_insert();

DROP TRIGGER IF EXISTS trg_system_release_decision_immutable ON opc.system_release_decision;
CREATE TRIGGER trg_system_release_decision_immutable
  BEFORE UPDATE OR DELETE ON opc.system_release_decision
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 5. Canary Rollout State & Non-Resurrection Guards (LIFE-07-03, ADV-11)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.canary_rollout_state (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  proposal_id uuid NOT NULL,
  release_decision_id uuid NOT NULL,
  mutex_group text NULL CHECK (mutex_group IS NULL OR btrim(mutex_group, E' \t\r\n') <> ''),
  current_traffic_bps integer NOT NULL CHECK (current_traffic_bps BETWEEN 0 AND 10000),
  traffic_cap_bps integer NOT NULL CHECK (traffic_cap_bps BETWEEN 1 AND 10000),
  cumulative_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (cumulative_cost_micro_usd >= 0),
  cost_cap_micro_usd bigint NOT NULL CHECK (cost_cap_micro_usd > 0),
  status text NOT NULL CHECK (
    status IN (
      'CANARY_ACTIVE',
      'EXPANDING',
      'PROMOTED',
      'AUTO_ROLLED_BACK',
      'HALTED_MIGRATION',
      'QUARANTINED'
    )
  ),
  fenced_worker_epoch bigint NOT NULL DEFAULT 1 CHECK (fenced_worker_epoch >= 1),
  unresolved_external_effects_count integer NOT NULL DEFAULT 0 CHECK (
    unresolved_external_effects_count >= 0
  ),
  historical_facts_preserved boolean NOT NULL DEFAULT true CHECK (historical_facts_preserved = true),
  rollback_reason text NULL CHECK (
    rollback_reason IS NULL OR btrim(rollback_reason, E' \t\r\n') <> ''
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, proposal_id),
  CHECK (current_traffic_bps <= traffic_cap_bps),
  CHECK (status NOT IN ('AUTO_ROLLED_BACK', 'QUARANTINED') OR current_traffic_bps = 0),
  CHECK (
    status NOT IN ('AUTO_ROLLED_BACK', 'QUARANTINED', 'HALTED_MIGRATION')
    OR rollback_reason IS NOT NULL
  ),
  FOREIGN KEY (company_id, proposal_id) REFERENCES opc.system_change_proposal(company_id, id),
  FOREIGN KEY (company_id, release_decision_id, proposal_id)
    REFERENCES opc.system_release_decision(company_id, id, proposal_id)
);

CREATE INDEX IF NOT EXISTS idx_canary_rollout_state_company_status_updated
  ON opc.canary_rollout_state (company_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_canary_rollout_state_company_proposal
  ON opc.canary_rollout_state (company_id, proposal_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_canary_rollout_state_company_mutex_status
  ON opc.canary_rollout_state (company_id, mutex_group, status)
  WHERE mutex_group IS NOT NULL;

CREATE OR REPLACE FUNCTION opc.guard_canary_rollout_state_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_decision text;
  v_prop_traffic_cap integer;
  v_prop_cost_cap bigint;
  v_prop_mutex_group text;
  v_prop_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'canary_rollout_state cannot be deleted';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT srd.decision
      INTO v_decision
      FROM opc.system_release_decision srd
      WHERE srd.company_id = NEW.company_id
        AND srd.id = NEW.release_decision_id
        AND srd.proposal_id = NEW.proposal_id;

    IF FOUND THEN
      IF v_decision NOT IN ('CANARY', 'PROMOTE') THEN
        RAISE EXCEPTION 'canary_rollout_state requires system_release_decision % with decision CANARY or PROMOTE, got %',
          NEW.release_decision_id, v_decision;
      END IF;

      SELECT scp.traffic_cap_bps, scp.cost_cap_micro_usd, scp.mutex_group, scp.status
        INTO v_prop_traffic_cap, v_prop_cost_cap, v_prop_mutex_group, v_prop_status
        FROM opc.system_change_proposal scp
        WHERE scp.company_id = NEW.company_id
          AND scp.id = NEW.proposal_id;

      IF FOUND THEN
        IF v_prop_status IN ('REJECTED', 'QUARANTINED', 'ROLLED_BACK') THEN
          RAISE EXCEPTION 'canary_rollout_state cannot start against terminal proposal % in status %',
            NEW.proposal_id, v_prop_status;
        END IF;

        IF NEW.traffic_cap_bps > v_prop_traffic_cap THEN
          RAISE EXCEPTION 'canary_rollout_state traffic_cap_bps % exceeds proposal % cap %',
            NEW.traffic_cap_bps, NEW.proposal_id, v_prop_traffic_cap;
        END IF;

        IF NEW.cost_cap_micro_usd > v_prop_cost_cap THEN
          RAISE EXCEPTION 'canary_rollout_state cost_cap_micro_usd % exceeds proposal % cap %',
            NEW.cost_cap_micro_usd, NEW.proposal_id, v_prop_cost_cap;
        END IF;

        IF v_prop_mutex_group IS NOT NULL AND NEW.mutex_group IS DISTINCT FROM v_prop_mutex_group THEN
          RAISE EXCEPTION 'canary_rollout_state mutex_group % must match proposal % mutex_group %',
            NEW.mutex_group, NEW.proposal_id, v_prop_mutex_group;
        END IF;
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id
    OR NEW.release_decision_id IS DISTINCT FROM OLD.release_decision_id
    OR NEW.mutex_group IS DISTINCT FROM OLD.mutex_group
    OR NEW.traffic_cap_bps IS DISTINCT FROM OLD.traffic_cap_bps
    OR NEW.cost_cap_micro_usd IS DISTINCT FROM OLD.cost_cap_micro_usd
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'canary_rollout_state identity, proposal, release_decision, mutex_group, caps, and created_at are immutable';
  END IF;

  IF OLD.status IN ('AUTO_ROLLED_BACK', 'QUARANTINED') THEN
    RAISE EXCEPTION 'terminal canary_rollout_state status % cannot be modified', OLD.status;
  END IF;

  IF NOT (
    (
      OLD.status = 'CANARY_ACTIVE'
      AND NEW.status IN (
        'CANARY_ACTIVE',
        'EXPANDING',
        'PROMOTED',
        'AUTO_ROLLED_BACK',
        'HALTED_MIGRATION',
        'QUARANTINED'
      )
    )
    OR (
      OLD.status = 'EXPANDING'
      AND NEW.status IN (
        'EXPANDING',
        'CANARY_ACTIVE',
        'PROMOTED',
        'AUTO_ROLLED_BACK',
        'HALTED_MIGRATION',
        'QUARANTINED'
      )
    )
    OR (OLD.status = 'PROMOTED' AND NEW.status IN ('PROMOTED', 'AUTO_ROLLED_BACK', 'QUARANTINED'))
    OR (
      OLD.status = 'HALTED_MIGRATION'
      AND NEW.status IN ('HALTED_MIGRATION', 'AUTO_ROLLED_BACK', 'QUARANTINED')
    )
  ) THEN
    RAISE EXCEPTION 'forbidden canary_rollout_state status transition from % to %',
      OLD.status, NEW.status;
  END IF;

  IF (OLD.status = 'HALTED_MIGRATION' OR NEW.status = 'HALTED_MIGRATION')
    AND NEW.current_traffic_bps > OLD.current_traffic_bps THEN
    RAISE EXCEPTION 'canary_rollout_state cannot increase current_traffic_bps when entering or in HALTED_MIGRATION (% > %)',
      NEW.current_traffic_bps, OLD.current_traffic_bps;
  END IF;

  IF NEW.cumulative_cost_micro_usd < OLD.cumulative_cost_micro_usd THEN
    RAISE EXCEPTION 'canary_rollout_state cumulative_cost_micro_usd cannot decrease (% < %)',
      NEW.cumulative_cost_micro_usd, OLD.cumulative_cost_micro_usd;
  END IF;

  IF NEW.fenced_worker_epoch < OLD.fenced_worker_epoch THEN
    RAISE EXCEPTION 'canary_rollout_state fenced_worker_epoch cannot decrease (% < %)',
      NEW.fenced_worker_epoch, OLD.fenced_worker_epoch;
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'canary_rollout_state version cannot decrease (% < %)',
      NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_canary_rollout_state_guard ON opc.canary_rollout_state;
CREATE TRIGGER trg_canary_rollout_state_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opc.canary_rollout_state
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_canary_rollout_state_mutation();

-- ============================================================================
-- 6. Canary Telemetry Observations (LIFE-07-03, Immutable)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.canary_telemetry_observation (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  rollout_id uuid NOT NULL,
  observed_traffic_bps integer NOT NULL CHECK (observed_traffic_bps BETWEEN 0 AND 10000),
  sample_size integer NOT NULL CHECK (sample_size >= 0),
  observed_passes integer NOT NULL CHECK (observed_passes >= 0),
  unknown_count integer NOT NULL CHECK (unknown_count >= 0),
  error_budget_remaining_bps integer NOT NULL CHECK (
    error_budget_remaining_bps BETWEEN -10000 AND 10000
  ),
  slo_breached boolean NOT NULL,
  security_alert boolean NOT NULL,
  quality_regression boolean NOT NULL,
  incompatible_data_migration boolean NOT NULL DEFAULT false,
  incremental_cost_micro_usd bigint NOT NULL CHECK (incremental_cost_micro_usd >= 0),
  action_taken text NOT NULL CHECK (
    action_taken IN (
      'CONTINUE',
      'EXPAND',
      'AUTO_ROLLBACK_QUARANTINE',
      'HALT_INCOMPATIBLE_MIGRATION'
    )
  ),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (unknown_count <= sample_size AND observed_passes <= sample_size - unknown_count),
  CHECK (
    NOT (
      slo_breached
      OR security_alert
      OR quality_regression
      OR error_budget_remaining_bps < 0
      OR incompatible_data_migration
    )
    OR action_taken IN ('AUTO_ROLLBACK_QUARANTINE', 'HALT_INCOMPATIBLE_MIGRATION')
  ),
  FOREIGN KEY (company_id, rollout_id) REFERENCES opc.canary_rollout_state(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_canary_telemetry_observation_company_rollout_recorded
  ON opc.canary_telemetry_observation (company_id, rollout_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_canary_telemetry_observation_company_action
  ON opc.canary_telemetry_observation (company_id, action_taken, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_canary_telemetry_observation_company_recorder
  ON opc.canary_telemetry_observation (company_id, recorded_by_principal_id);

DROP TRIGGER IF EXISTS trg_canary_telemetry_observation_immutable ON opc.canary_telemetry_observation;
CREATE TRIGGER trg_canary_telemetry_observation_immutable
  BEFORE UPDATE OR DELETE ON opc.canary_telemetry_observation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 7. Rollback Execution Logs (LIFE-07-04, XI-15, Immutable)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.rollback_execution_log (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  proposal_id uuid NOT NULL,
  rollout_id uuid NOT NULL,
  previous_release_ref text NOT NULL CHECK (btrim(previous_release_ref, E' \t\r\n') <> ''),
  data_migration_compatible boolean NOT NULL,
  fenced_worker_count integer NOT NULL CHECK (fenced_worker_count >= 0),
  fenced_worker_epoch bigint NOT NULL CHECK (fenced_worker_epoch >= 1),
  reconcile_refs_json jsonb NOT NULL CHECK (jsonb_typeof(reconcile_refs_json) = 'array'),
  historical_facts_preserved boolean NOT NULL CHECK (historical_facts_preserved = true),
  irreversible_effects_reconciled boolean NOT NULL,
  executed_by_principal_id uuid NOT NULL,
  reason text NOT NULL CHECK (btrim(reason, E' \t\r\n') <> ''),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, rollout_id, proposal_id)
    REFERENCES opc.canary_rollout_state(company_id, id, proposal_id),
  FOREIGN KEY (company_id, executed_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_rollback_execution_log_company_proposal_recorded
  ON opc.rollback_execution_log (company_id, proposal_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_rollback_execution_log_company_rollout_recorded
  ON opc.rollback_execution_log (company_id, rollout_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_rollback_execution_log_company_executor
  ON opc.rollback_execution_log (company_id, executed_by_principal_id);

DROP TRIGGER IF EXISTS trg_rollback_execution_log_immutable ON opc.rollback_execution_log;
CREATE TRIGGER trg_rollback_execution_log_immutable
  BEFORE UPDATE OR DELETE ON opc.rollback_execution_log
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();
