-- OPC OS Tier 1 & Tier 2 CrossVerify Hardening Additive Schema (Migration 0008)
-- Depends on:
--   * migrations/0000_phase0_meta.sql .. migrations/0007_m7_controlled_self_rd.sql
-- Notes:
--   * Existing migrations 0000..0007 are untouched (SHA-256 checksums preserved).
--   * Every persisted table carries company_id uuid NOT NULL REFERENCES opc.company(id)
--     with composite tenant-scoped FKs.
--   * Phase 0..7 do NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values and versions/epochs use exact integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * 100% idempotent DDL safe to apply over populated 0000..0007 databases or re-run.

-- ============================================================================
-- 0. Shared Non-Agent Principal Trigger Helper
-- ============================================================================

CREATE OR REPLACE FUNCTION opc.forbid_agent_principal_on_column()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_col text;
  v_principal_id uuid;
  v_kind text;
BEGIN
  v_col := TG_ARGV[0];
  EXECUTE format('SELECT ($1).%I', v_col) INTO v_principal_id USING NEW;
  IF v_principal_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT p.kind
    INTO v_kind
    FROM opc.principal p
    WHERE p.company_id = NEW.company_id
      AND p.id = v_principal_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'principal % does not exist in company %', v_principal_id, NEW.company_id;
  END IF;

  IF v_kind = 'agent' THEN
    RAISE EXCEPTION 'agent principal % is forbidden for column % on %', v_principal_id, v_col, TG_TABLE_NAME;
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================================
-- 1. DR Rearm Cycle State on opc.company_guard & opc.recovery_drill (B2 F-001/F-002)
-- ============================================================================

ALTER TABLE opc.company_guard
  ADD COLUMN IF NOT EXISTS requires_dr_rearm boolean NOT NULL DEFAULT false;

ALTER TABLE opc.company_guard
  ADD COLUMN IF NOT EXISTS dr_required_recovery_epoch bigint NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'company_guard'
      AND c.conname = 'chk_company_guard_dr_required_recovery_epoch'
  ) THEN
    ALTER TABLE opc.company_guard
      ADD CONSTRAINT chk_company_guard_dr_required_recovery_epoch
      CHECK (dr_required_recovery_epoch IS NULL OR dr_required_recovery_epoch >= 0);
  END IF;
END
$$;

ALTER TABLE opc.company_guard
  ADD COLUMN IF NOT EXISTS fenced_source_permanently boolean NOT NULL DEFAULT false;

ALTER TABLE opc.company_guard
  ADD COLUMN IF NOT EXISTS dr_handover_target_id text NULL;

ALTER TABLE opc.company_guard
  ADD COLUMN IF NOT EXISTS dr_handover_completed boolean NOT NULL DEFAULT false;

ALTER TABLE opc.recovery_drill
  ADD COLUMN IF NOT EXISTS stop_epoch_at_drill bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'recovery_drill'
      AND c.conname = 'chk_recovery_drill_stop_epoch_at_drill'
  ) THEN
    ALTER TABLE opc.recovery_drill
      ADD CONSTRAINT chk_recovery_drill_stop_epoch_at_drill
      CHECK (stop_epoch_at_drill >= 0);
  END IF;
END
$$;

ALTER TABLE opc.recovery_drill
  ADD COLUMN IF NOT EXISTS restore_verified boolean NOT NULL DEFAULT false;

ALTER TABLE opc.recovery_drill
  ADD COLUMN IF NOT EXISTS restored_target_digest text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'recovery_drill'
      AND c.conname = 'chk_recovery_drill_restored_target_digest'
  ) THEN
    ALTER TABLE opc.recovery_drill
      ADD CONSTRAINT chk_recovery_drill_restored_target_digest
      CHECK (restored_target_digest IS NULL OR restored_target_digest ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;

-- Upgrade backfill: any currently stopped company whose latest recovery_drill was
-- KEEP_STOPPED or reached/exceeded current recovery_epoch MUST require DR rearm.
UPDATE opc.company_guard cg
SET requires_dr_rearm = true,
    dr_required_recovery_epoch = cg.recovery_epoch
FROM (
  SELECT DISTINCT ON (company_id)
    company_id,
    verdict,
    new_recovery_epoch
  FROM opc.recovery_drill
  ORDER BY company_id, created_at DESC, id DESC
) latest_drill
WHERE cg.company_id = latest_drill.company_id
  AND cg.stopped = true
  AND cg.requires_dr_rearm = false
  AND (
    latest_drill.verdict = 'KEEP_STOPPED'
    OR latest_drill.new_recovery_epoch >= cg.recovery_epoch
  );

-- ============================================================================
-- 2. Uniform Business Scope Columns on opc.task & opc.usage_entry (B3 F-003)
-- ============================================================================

ALTER TABLE opc.task
  ADD COLUMN IF NOT EXISTS business_scope text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'task'
      AND c.conname = 'chk_task_business_scope_nonempty'
  ) THEN
    ALTER TABLE opc.task
      ADD CONSTRAINT chk_task_business_scope_nonempty
      CHECK (business_scope IS NULL OR btrim(business_scope, E' \t\r\n') <> '');
  END IF;
END
$$;

ALTER TABLE opc.usage_entry
  ADD COLUMN IF NOT EXISTS business_scope text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'usage_entry'
      AND c.conname = 'chk_usage_entry_business_scope_nonempty'
  ) THEN
    ALTER TABLE opc.usage_entry
      ADD CONSTRAINT chk_usage_entry_business_scope_nonempty
      CHECK (business_scope IS NULL OR btrim(business_scope, E' \t\r\n') <> '');
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_task_company_business_scope
  ON opc.task (company_id, business_scope, created_at)
  WHERE business_scope IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_usage_entry_company_business_scope
  ON opc.usage_entry (company_id, business_scope, created_at)
  WHERE business_scope IS NOT NULL;

-- ============================================================================
-- 3. Experiment Arm Execution Provenance (B2 F-006)
-- ============================================================================

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'experiment_variant'
      AND c.conname = 'uq_experiment_variant_company_exp_id_ns'
  ) THEN
    ALTER TABLE opc.experiment_variant
      ADD CONSTRAINT uq_experiment_variant_company_exp_id_ns
      UNIQUE (company_id, experiment_id, id, namespace_key);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS opc.experiment_arm_execution (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  experiment_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  namespace_key text NOT NULL CHECK (btrim(namespace_key, E' \t\r\n') <> ''),
  pinned_capability_version_id uuid NULL,
  output_sha256 text NOT NULL CHECK (output_sha256 ~ '^[0-9a-f]{64}$'),
  evaluated_verdict text NOT NULL DEFAULT 'PASS' CHECK (evaluated_verdict IN ('PASS', 'FAIL', 'UNKNOWN')),
  direct_inference_micro_usd bigint NOT NULL DEFAULT 0 CHECK (direct_inference_micro_usd >= 0),
  embedding_micro_usd bigint NOT NULL DEFAULT 0 CHECK (embedding_micro_usd >= 0),
  tool_sandbox_micro_usd bigint NOT NULL DEFAULT 0 CHECK (tool_sandbox_micro_usd >= 0),
  retry_failure_micro_usd bigint NOT NULL DEFAULT 0 CHECK (retry_failure_micro_usd >= 0),
  verification_micro_usd bigint NOT NULL DEFAULT 0 CHECK (verification_micro_usd >= 0),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  executed_by_principal_id uuid NOT NULL,
  execution_digest text NOT NULL CHECK (execution_digest ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, experiment_id, variant_id, assignment_id, id),
  FOREIGN KEY (company_id, experiment_id, variant_id, assignment_id)
    REFERENCES opc.experiment_assignment(company_id, experiment_id, variant_id, id),
  FOREIGN KEY (company_id, experiment_id, variant_id, namespace_key)
    REFERENCES opc.experiment_variant(company_id, experiment_id, id, namespace_key),
  FOREIGN KEY (company_id, pinned_capability_version_id)
    REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, executed_by_principal_id)
    REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_experiment_arm_execution_assignment
  ON opc.experiment_arm_execution (company_id, experiment_id, variant_id, assignment_id, recorded_at DESC);

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS evaluated_verdict text NOT NULL DEFAULT 'PASS';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'experiment_arm_execution'
      AND c.conname = 'chk_experiment_arm_execution_evaluated_verdict'
  ) THEN
    ALTER TABLE opc.experiment_arm_execution
      ADD CONSTRAINT chk_experiment_arm_execution_evaluated_verdict
      CHECK (evaluated_verdict IN ('PASS', 'FAIL', 'UNKNOWN'));
  END IF;
END
$$;

DROP TRIGGER IF EXISTS trg_experiment_arm_execution_immutable ON opc.experiment_arm_execution;
CREATE TRIGGER trg_experiment_arm_execution_immutable
  BEFORE UPDATE OR DELETE ON opc.experiment_arm_execution
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

ALTER TABLE opc.experiment_outcome
  ADD COLUMN IF NOT EXISTS execution_id uuid NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'experiment_outcome'
      AND c.conname = 'fk_experiment_outcome_arm_execution'
  ) THEN
    ALTER TABLE opc.experiment_outcome
      ADD CONSTRAINT fk_experiment_outcome_arm_execution
      FOREIGN KEY (company_id, experiment_id, variant_id, assignment_id, execution_id)
      REFERENCES opc.experiment_arm_execution(company_id, experiment_id, variant_id, assignment_id, id);
  END IF;
END
$$;

-- ============================================================================
-- 4. Authoritative Routing Feedback Observations & Provider Version Tag (B3 F-004)
-- ============================================================================

ALTER TABLE opc.provider_account
  ADD COLUMN IF NOT EXISTS provider_version_tag text NOT NULL DEFAULT 'v1';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'provider_account'
      AND c.conname = 'chk_provider_account_version_tag_nonempty'
  ) THEN
    ALTER TABLE opc.provider_account
      ADD CONSTRAINT chk_provider_account_version_tag_nonempty
      CHECK (btrim(provider_version_tag, E' \t\r\n') <> '');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS opc.routing_feedback_observation (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  policy_id uuid NOT NULL,
  profile_key text NOT NULL CHECK (btrim(profile_key, E' \t\r\n') <> ''),
  domain text NOT NULL CHECK (btrim(domain, E' \t\r\n') <> ''),
  provider_account_id uuid NOT NULL,
  provider_version_tag text NOT NULL CHECK (btrim(provider_version_tag, E' \t\r\n') <> ''),
  step_result_id uuid NULL,
  experiment_outcome_id uuid NULL,
  outcome text NOT NULL CHECK (outcome IN ('PASS', 'FAIL', 'UNKNOWN')),
  net_gain_bps integer NOT NULL,
  observed_cost_micro_usd bigint NOT NULL CHECK (observed_cost_micro_usd >= 0),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK ((step_result_id IS NOT NULL) <> (experiment_outcome_id IS NOT NULL)),
  FOREIGN KEY (company_id, policy_id) REFERENCES opc.routing_weight_policy(company_id, id),
  FOREIGN KEY (company_id, provider_account_id) REFERENCES opc.provider_account(company_id, id),
  FOREIGN KEY (company_id, step_result_id) REFERENCES opc.step_result(company_id, id),
  FOREIGN KEY (company_id, experiment_outcome_id) REFERENCES opc.experiment_outcome(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_routing_feedback_step_result
  ON opc.routing_feedback_observation (company_id, policy_id, step_result_id)
  WHERE step_result_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_routing_feedback_exp_outcome
  ON opc.routing_feedback_observation (company_id, policy_id, experiment_outcome_id)
  WHERE experiment_outcome_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_routing_feedback_policy_profile_domain_ver
  ON opc.routing_feedback_observation (
    company_id,
    policy_id,
    profile_key,
    domain,
    provider_account_id,
    provider_version_tag,
    recorded_at DESC
  );

DROP TRIGGER IF EXISTS trg_routing_feedback_observation_non_agent ON opc.routing_feedback_observation;
CREATE TRIGGER trg_routing_feedback_observation_non_agent
  BEFORE INSERT ON opc.routing_feedback_observation
  FOR EACH ROW
  EXECUTE FUNCTION opc.forbid_agent_principal_on_column('recorded_by_principal_id');

DROP TRIGGER IF EXISTS trg_routing_feedback_observation_immutable ON opc.routing_feedback_observation;
CREATE TRIGGER trg_routing_feedback_observation_immutable
  BEFORE UPDATE OR DELETE ON opc.routing_feedback_observation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 5. Speculative Branch Receipts & Verified Compute Termination Evidence (B3 F-005/F-006)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.speculative_branch_receipt (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  speculation_batch_key text NOT NULL CHECK (btrim(speculation_batch_key, E' \t\r\n') <> ''),
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  branch_ref text NOT NULL CHECK (btrim(branch_ref, E' \t\r\n') <> ''),
  envelope_id uuid NOT NULL,
  reservation_id uuid NULL,
  reserved_micro_usd bigint NOT NULL CHECK (reserved_micro_usd >= 0),
  actual_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (actual_cost_micro_usd >= 0),
  usage_entry_id uuid NULL,
  artifact_ref text NULL,
  output_sha256 text NULL CHECK (output_sha256 IS NULL OR output_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('RESERVED', 'EXECUTED', 'SETTLED', 'FAILED', 'RELEASED', 'UNKNOWN')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, speculation_batch_key, branch_ref),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, envelope_id) REFERENCES opc.envelope(company_id, id),
  FOREIGN KEY (company_id, reservation_id) REFERENCES opc.reservation(company_id, id),
  FOREIGN KEY (company_id, usage_entry_id) REFERENCES opc.usage_entry(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_speculative_branch_receipt_batch
  ON opc.speculative_branch_receipt (company_id, speculation_batch_key, status);

CREATE TABLE IF NOT EXISTS opc.compute_termination_evidence (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  lease_id uuid NOT NULL,
  node_id uuid NULL,
  boot_nonce text NULL CHECK (boot_nonce IS NULL OR btrim(boot_nonce, E' \t\r\n') <> ''),
  lease_epoch bigint NOT NULL CHECK (lease_epoch >= 1),
  verifier_source text NOT NULL CHECK (btrim(verifier_source, E' \t\r\n') <> ''),
  exit_evidence_hash text NOT NULL CHECK (exit_evidence_hash ~ '^[0-9a-f]{64}$'),
  verified_stopped boolean NOT NULL CHECK (verified_stopped = true),
  verified_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, lease_id) REFERENCES opc.compute_lease(company_id, id),
  FOREIGN KEY (company_id, verified_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_compute_termination_evidence_lease
  ON opc.compute_termination_evidence (company_id, lease_id, lease_epoch, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_compute_termination_evidence_non_agent ON opc.compute_termination_evidence;
CREATE TRIGGER trg_compute_termination_evidence_non_agent
  BEFORE INSERT ON opc.compute_termination_evidence
  FOR EACH ROW
  EXECUTE FUNCTION opc.forbid_agent_principal_on_column('verified_by_principal_id');

DROP TRIGGER IF EXISTS trg_compute_termination_evidence_immutable ON opc.compute_termination_evidence;
CREATE TRIGGER trg_compute_termination_evidence_immutable
  BEFORE UPDATE OR DELETE ON opc.compute_termination_evidence
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 6. Authoritative M7 Scope Baselines (B4 F-003)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.system_scope_baseline (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  scope_ref text NOT NULL CHECK (btrim(scope_ref, E' \t\r\n') <> ''),
  current_baseline_hash text NOT NULL CHECK (current_baseline_hash ~ '^[0-9a-f]{64}$'),
  active_proposal_id uuid NULL,
  active_release_ref text NOT NULL CHECK (btrim(active_release_ref, E' \t\r\n') <> ''),
  previous_baseline_hash text NULL CHECK (
    previous_baseline_hash IS NULL OR previous_baseline_hash ~ '^[0-9a-f]{64}$'
  ),
  previous_release_ref text NULL CHECK (
    previous_release_ref IS NULL OR btrim(previous_release_ref, E' \t\r\n') <> ''
  ),
  registered_by_principal_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, scope_ref),
  FOREIGN KEY (company_id, active_proposal_id) REFERENCES opc.system_change_proposal(company_id, id),
  FOREIGN KEY (company_id, registered_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE OR REPLACE FUNCTION opc.guard_system_scope_baseline_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'system_scope_baseline cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.scope_ref IS DISTINCT FROM OLD.scope_ref
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'system_scope_baseline primary key and created_at are immutable';
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'system_scope_baseline version cannot decrease (% < %)', NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_system_scope_baseline_non_agent ON opc.system_scope_baseline;
CREATE TRIGGER trg_system_scope_baseline_non_agent
  BEFORE INSERT ON opc.system_scope_baseline
  FOR EACH ROW
  EXECUTE FUNCTION opc.forbid_agent_principal_on_column('registered_by_principal_id');

DROP TRIGGER IF EXISTS trg_system_scope_baseline_guard ON opc.system_scope_baseline;
CREATE TRIGGER trg_system_scope_baseline_guard
  BEFORE UPDATE OR DELETE ON opc.system_scope_baseline
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_system_scope_baseline_mutation();

-- ============================================================================
-- 7. Candidate-Bound Combined Regression Attestation (B4 F-006)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.combined_regression_attestation (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  mutex_group text NOT NULL CHECK (btrim(mutex_group, E' \t\r\n') <> ''),
  covered_proposals_json jsonb NOT NULL CHECK (
    jsonb_typeof(covered_proposals_json) = 'array' AND jsonb_array_length(covered_proposals_json) >= 2
  ),
  scope_baselines_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    jsonb_typeof(scope_baselines_json) = 'object'
  ),
  sandbox_image_digest text NOT NULL CHECK (btrim(sandbox_image_digest, E' \t\r\n') <> ''),
  network_mode text NOT NULL CHECK (network_mode = 'none'),
  prod_creds_present boolean NOT NULL CHECK (prod_creds_present = false),
  firewall_passed boolean NOT NULL CHECK (firewall_passed = true),
  sample_size integer NOT NULL CHECK (sample_size > 0),
  observed_passes integer NOT NULL CHECK (observed_passes > 0 AND observed_passes <= sample_size),
  unknown_count integer NOT NULL CHECK (unknown_count = 0),
  verdict text NOT NULL CHECK (verdict = 'PASS'),
  ci_receipt_digest text NOT NULL CHECK (ci_receipt_digest ~ '^[0-9a-f]{64}$'),
  verifier_principal_id uuid NOT NULL,
  attestation_digest text NOT NULL CHECK (attestation_digest ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, verifier_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_combined_regression_attestation_mutex
  ON opc.combined_regression_attestation (company_id, mutex_group, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_combined_regression_attestation_non_agent ON opc.combined_regression_attestation;
CREATE TRIGGER trg_combined_regression_attestation_non_agent
  BEFORE INSERT ON opc.combined_regression_attestation
  FOR EACH ROW
  EXECUTE FUNCTION opc.forbid_agent_principal_on_column('verifier_principal_id');

DROP TRIGGER IF EXISTS trg_combined_regression_attestation_immutable ON opc.combined_regression_attestation;
CREATE TRIGGER trg_combined_regression_attestation_immutable
  BEFORE UPDATE OR DELETE ON opc.combined_regression_attestation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 8. Authoritative Full-Cost Measurements & Durable Canary Run Fencing (B4 F-007/F-008)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.cost_measurement_record (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  role text NOT NULL CHECK (role IN ('BASELINE', 'CANDIDATE')),
  scope_ref text NOT NULL CHECK (btrim(scope_ref, E' \t\r\n') <> ''),
  target_hash text NOT NULL CHECK (target_hash ~ '^[0-9a-f]{64}$'),
  proposal_id uuid NULL,
  workload_unit_key text NOT NULL CHECK (btrim(workload_unit_key, E' \t\r\n') <> ''),
  sample_size integer NOT NULL CHECK (sample_size >= 1),
  observation_window_seconds integer NOT NULL CHECK (observation_window_seconds >= 1),
  source_kind text NOT NULL CHECK (
    source_kind IN ('MEASURED_LEDGER', 'EXPERIMENT_OUTCOME', 'HUMAN_FROZEN_BASELINE')
  ),
  direct_execution_micro_usd bigint NOT NULL CHECK (direct_execution_micro_usd >= 0),
  maintenance_micro_usd bigint NOT NULL CHECK (maintenance_micro_usd >= 0),
  human_minutes integer NOT NULL CHECK (human_minutes >= 0),
  human_minutes_cost_micro_usd bigint NOT NULL CHECK (human_minutes_cost_micro_usd >= 0),
  full_cost_micro_usd bigint NOT NULL CHECK (
    full_cost_micro_usd = direct_execution_micro_usd + maintenance_micro_usd + human_minutes_cost_micro_usd
  ),
  evidence_refs_json jsonb NOT NULL CHECK (
    jsonb_typeof(evidence_refs_json) = 'array' AND jsonb_array_length(evidence_refs_json) >= 1
  ),
  measurement_digest text NOT NULL CHECK (measurement_digest ~ '^[0-9a-f]{64}$'),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (role <> 'CANDIDATE' OR proposal_id IS NOT NULL),
  CHECK (role <> 'CANDIDATE' OR source_kind <> 'HUMAN_FROZEN_BASELINE'),
  FOREIGN KEY (company_id, proposal_id) REFERENCES opc.system_change_proposal(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_cost_measurement_record_scope_role
  ON opc.cost_measurement_record (company_id, scope_ref, role, target_hash, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_cost_measurement_record_non_agent ON opc.cost_measurement_record;
CREATE TRIGGER trg_cost_measurement_record_non_agent
  BEFORE INSERT ON opc.cost_measurement_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.forbid_agent_principal_on_column('recorded_by_principal_id');

DROP TRIGGER IF EXISTS trg_cost_measurement_record_immutable ON opc.cost_measurement_record;
CREATE TRIGGER trg_cost_measurement_record_immutable
  BEFORE UPDATE OR DELETE ON opc.cost_measurement_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

ALTER TABLE opc.run
  ADD COLUMN IF NOT EXISTS canary_rollout_id uuid NULL;

ALTER TABLE opc.run
  ADD COLUMN IF NOT EXISTS canary_worker_epoch bigint NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'run'
      AND c.conname = 'chk_run_canary_worker_epoch'
  ) THEN
    ALTER TABLE opc.run
      ADD CONSTRAINT chk_run_canary_worker_epoch
      CHECK (
        (canary_rollout_id IS NULL AND canary_worker_epoch IS NULL)
        OR (canary_rollout_id IS NOT NULL AND canary_worker_epoch IS NOT NULL AND canary_worker_epoch >= 1)
      );
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'run'
      AND c.conname = 'fk_run_canary_rollout_state'
  ) THEN
    ALTER TABLE opc.run
      ADD CONSTRAINT fk_run_canary_rollout_state
      FOREIGN KEY (company_id, canary_rollout_id)
      REFERENCES opc.canary_rollout_state(company_id, id);
  END IF;
END
$$;

-- ============================================================================
-- 9. Round-3 Hardening Additions (B3 F-002/F-004/F-005/F-006/F-009 & B4 F-006/F-007/F-008/F-010)
-- ============================================================================

-- 9.1 Worker drain claim block flag on opc.principal (B3 F-002)
ALTER TABLE opc.principal
  ADD COLUMN IF NOT EXISTS claims_blocked boolean NOT NULL DEFAULT false;

-- 9.2 Atomic continuity probe idempotency claim table (B3 F-009)
CREATE TABLE IF NOT EXISTS opc.continuity_probe_claim (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  idempotency_key text NOT NULL CHECK (btrim(idempotency_key, E' \t\r\n') <> ''),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  plan_id uuid NOT NULL,
  claimed_by_principal_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'IN_FLIGHT' CHECK (status IN ('IN_FLIGHT', 'PROBE_EXECUTED', 'COMPLETED', 'FAILED')),
  probe_started boolean NOT NULL DEFAULT false,
  probe_outcome_json jsonb NULL,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, idempotency_key),
  FOREIGN KEY (company_id, plan_id) REFERENCES opc.provider_continuity_plan(company_id, id),
  FOREIGN KEY (company_id, claimed_by_principal_id) REFERENCES opc.principal(company_id, id)
);

ALTER TABLE opc.continuity_probe_claim
  ADD COLUMN IF NOT EXISTS probe_started boolean NOT NULL DEFAULT false;

ALTER TABLE opc.continuity_probe_claim
  ADD COLUMN IF NOT EXISTS probe_outcome_json jsonb NULL;

DO $$
DECLARE
  v_conname text;
BEGIN
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'opc'
    AND t.relname = 'continuity_probe_claim'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%status%'
    AND pg_get_constraintdef(c.oid) NOT LIKE '%PROBE_EXECUTED%'
  LIMIT 1;
  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE opc.continuity_probe_claim DROP CONSTRAINT %I', v_conname);
    ALTER TABLE opc.continuity_probe_claim
      ADD CONSTRAINT chk_continuity_probe_claim_status
      CHECK (status IN ('IN_FLIGHT', 'PROBE_EXECUTED', 'COMPLETED', 'FAILED'));
  END IF;
END
$$;

-- 9.3 Trusted execution attribution & frozen baseline cost for routing calibration (B3 F-004)
ALTER TABLE opc.routing_weight_policy
  ADD COLUMN IF NOT EXISTS baseline_cost_micro_usd bigint NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'routing_weight_policy'
      AND c.conname = 'chk_routing_weight_policy_baseline_cost'
  ) THEN
    ALTER TABLE opc.routing_weight_policy
      ADD CONSTRAINT chk_routing_weight_policy_baseline_cost
      CHECK (baseline_cost_micro_usd IS NULL OR baseline_cost_micro_usd > 0);
  END IF;
END
$$;

ALTER TABLE opc.routing_feedback_observation
  ADD COLUMN IF NOT EXISTS baseline_cost_micro_usd bigint NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS provider_account_id uuid NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS provider_version_tag text NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS profile_key text NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS domain text NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS target_release_hash text NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS proposal_id uuid NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS scope_ref text NULL;

ALTER TABLE opc.experiment_arm_execution
  ADD COLUMN IF NOT EXISTS workload_unit_key text NULL;

-- 9.4 Speculative branch receipt UNKNOWN status support (upgrade-safe for existing DBs, B3 F-005)
DO $$
DECLARE
  v_conname text;
BEGIN
  SELECT c.conname INTO v_conname
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'opc'
    AND t.relname = 'speculative_branch_receipt'
    AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%status%'
    AND pg_get_constraintdef(c.oid) NOT LIKE '%UNKNOWN%'
  LIMIT 1;
  IF v_conname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE opc.speculative_branch_receipt DROP CONSTRAINT %I', v_conname);
    ALTER TABLE opc.speculative_branch_receipt
      ADD CONSTRAINT chk_speculative_branch_receipt_status
      CHECK (status IN ('RESERVED', 'EXECUTED', 'SETTLED', 'FAILED', 'RELEASED', 'UNKNOWN'));
  END IF;
END
$$;

-- 9.5 Compute lease dispatch-time workload identity binding (B3 F-006)
ALTER TABLE opc.compute_lease
  ADD COLUMN IF NOT EXISTS workload_ref text NULL;

ALTER TABLE opc.compute_lease
  ADD COLUMN IF NOT EXISTS bound_boot_nonce text NULL;

-- 9.6 Attested executable artifact mapping & merged-tree combined regression digest (B4 F-006/F-007)
ALTER TABLE opc.build_attestation
  ADD COLUMN IF NOT EXISTS candidate_artifact_ref text NULL;

ALTER TABLE opc.build_attestation
  ADD COLUMN IF NOT EXISTS candidate_artifact_sha256 text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'build_attestation'
      AND c.conname = 'chk_build_attestation_candidate_artifact_sha256'
  ) THEN
    ALTER TABLE opc.build_attestation
      ADD CONSTRAINT chk_build_attestation_candidate_artifact_sha256
      CHECK (candidate_artifact_sha256 IS NULL OR candidate_artifact_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;

ALTER TABLE opc.combined_regression_attestation
  ADD COLUMN IF NOT EXISTS merged_tree_sha256 text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'combined_regression_attestation'
      AND c.conname = 'chk_combined_regression_merged_tree_sha256'
  ) THEN
    ALTER TABLE opc.combined_regression_attestation
      ADD CONSTRAINT chk_combined_regression_merged_tree_sha256
      CHECK (merged_tree_sha256 IS NULL OR merged_tree_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;

-- 9.7 Scope baseline artifact mapping, halt flag & immutable predecessor lineage history (B4 F-007/F-010)
ALTER TABLE opc.system_scope_baseline
  ADD COLUMN IF NOT EXISTS active_artifact_ref text NULL;

ALTER TABLE opc.system_scope_baseline
  ADD COLUMN IF NOT EXISTS active_artifact_sha256 text NULL;

ALTER TABLE opc.system_scope_baseline
  ADD COLUMN IF NOT EXISTS previous_proposal_id uuid NULL;

ALTER TABLE opc.system_scope_baseline
  ADD COLUMN IF NOT EXISTS scope_halted boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS opc.system_scope_baseline_history (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  scope_ref text NOT NULL CHECK (btrim(scope_ref, E' \t\r\n') <> ''),
  baseline_hash text NOT NULL CHECK (baseline_hash ~ '^[0-9a-f]{64}$'),
  release_ref text NOT NULL CHECK (btrim(release_ref, E' \t\r\n') <> ''),
  proposal_id uuid NULL,
  artifact_ref text NULL,
  artifact_sha256 text NULL CHECK (artifact_sha256 IS NULL OR artifact_sha256 ~ '^[0-9a-f]{64}$'),
  sequence_no bigint NOT NULL CHECK (sequence_no >= 1),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, scope_ref, sequence_no),
  FOREIGN KEY (company_id, proposal_id) REFERENCES opc.system_change_proposal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_system_scope_baseline_history_lookup
  ON opc.system_scope_baseline_history (company_id, scope_ref, sequence_no DESC);

DROP TRIGGER IF EXISTS trg_system_scope_baseline_history_immutable ON opc.system_scope_baseline_history;
CREATE TRIGGER trg_system_scope_baseline_history_immutable
  BEFORE UPDATE OR DELETE ON opc.system_scope_baseline_history
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- 9.8 Explicit executed-release identity on opc.run & opc.usage_entry (B4 F-007/F-008)
ALTER TABLE opc.run
  ADD COLUMN IF NOT EXISTS executed_release_hash text NULL;

ALTER TABLE opc.run
  ADD COLUMN IF NOT EXISTS executed_artifact_ref text NULL;

ALTER TABLE opc.run
  ADD COLUMN IF NOT EXISTS canary_proposal_id uuid NULL;

ALTER TABLE opc.usage_entry
  ADD COLUMN IF NOT EXISTS executed_release_hash text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'run'
      AND c.conname = 'chk_run_executed_release_hash'
  ) THEN
    ALTER TABLE opc.run
      ADD CONSTRAINT chk_run_executed_release_hash
      CHECK (executed_release_hash IS NULL OR executed_release_hash ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'usage_entry'
      AND c.conname = 'chk_usage_entry_executed_release_hash'
  ) THEN
    ALTER TABLE opc.usage_entry
      ADD CONSTRAINT chk_usage_entry_executed_release_hash
      CHECK (executed_release_hash IS NULL OR executed_release_hash ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;
