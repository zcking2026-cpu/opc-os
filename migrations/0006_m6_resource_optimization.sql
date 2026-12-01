-- OPC OS Phase 6 (M6) Feedback-Driven Routing Calibration, Joint Cognitive Strategy Optimization,
-- Heterogeneous Compute Scheduling, & Vertical Model Distillation Research PostgreSQL 16 Schema
-- Depends on:
--   * migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
--   * migrations/0001_m1_kernel.sql (opc.company, opc.principal, opc.task, opc.step)
--   * migrations/0003_m3_memory_capability_evolution.sql (opc.experiment, opc.evaluation_record, opc.capability_identity)
-- Notes:
--   * Every persisted domain table carries company_id uuid NOT NULL with composite tenant-scoped FKs.
--   * Phase 6 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values and lease epochs/versions use exact integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Routing Weight Policy & Immutable Calibration Snapshots (LIFE-06-01)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.routing_weight_policy (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  scope text NOT NULL CHECK (btrim(scope, E' \t\r\n') <> ''),
  mode text NOT NULL CHECK (mode IN ('MANUAL', 'HYBRID', 'AUTO')),
  frozen boolean NOT NULL DEFAULT false,
  bounds_json jsonb NOT NULL CHECK (jsonb_typeof(bounds_json) = 'object'),
  fixed_weights_json jsonb NOT NULL CHECK (jsonb_typeof(fixed_weights_json) = 'object'),
  active_weights_json jsonb NOT NULL CHECK (jsonb_typeof(active_weights_json) = 'object'),
  exploration_cap_micro_usd bigint NOT NULL CHECK (exploration_cap_micro_usd >= 0),
  exploration_spent_micro_usd bigint NOT NULL DEFAULT 0 CHECK (exploration_spent_micro_usd >= 0),
  cooldown_seconds integer NOT NULL CHECK (cooldown_seconds >= 0),
  min_sample_size integer NOT NULL CHECK (min_sample_size >= 1),
  hysteresis_min_gain_bps integer NOT NULL CHECK (
    hysteresis_min_gain_bps >= 0 AND hysteresis_min_gain_bps <= 10000
  ),
  quality_floor_bps integer NOT NULL CHECK (
    quality_floor_bps >= 0 AND quality_floor_bps <= 10000
  ),
  approval_ref text NOT NULL CHECK (btrim(approval_ref, E' \t\r\n') <> ''),
  policy_digest text NOT NULL CHECK (policy_digest ~ '^[0-9a-f]{64}$'),
  last_calibrated_at timestamptz NULL,
  approved_by_principal_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, scope),
  FOREIGN KEY (company_id, approved_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_routing_weight_policy_company_mode
  ON opc.routing_weight_policy (company_id, mode, frozen, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_routing_weight_policy_company_approver
  ON opc.routing_weight_policy (company_id, approved_by_principal_id);

CREATE TABLE IF NOT EXISTS opc.calibration_snapshot (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  policy_id uuid NOT NULL,
  profile_key text NOT NULL CHECK (btrim(profile_key, E' \t\r\n') <> ''),
  domain text NOT NULL CHECK (btrim(domain, E' \t\r\n') <> ''),
  provider_version_tag text NOT NULL CHECK (btrim(provider_version_tag, E' \t\r\n') <> ''),
  sample_size integer NOT NULL CHECK (sample_size >= 0),
  observed_passes integer NOT NULL CHECK (observed_passes >= 0),
  unknown_count integer NOT NULL CHECK (unknown_count >= 0),
  quality_lower_bound_bps integer NOT NULL CHECK (
    quality_lower_bound_bps >= 0 AND quality_lower_bound_bps <= 10000
  ),
  action text NOT NULL CHECK (action IN ('HOLD', 'ADJUST', 'FREEZE_ROLLBACK')),
  previous_weight_bps integer NOT NULL CHECK (previous_weight_bps BETWEEN 0 AND 10000),
  next_weight_bps integer NOT NULL CHECK (next_weight_bps BETWEEN 0 AND 10000),
  delta_bps integer NOT NULL CHECK (delta_bps = next_weight_bps - previous_weight_bps),
  reasons_json jsonb NOT NULL CHECK (jsonb_typeof(reasons_json) = 'array'),
  snapshot_digest text NOT NULL CHECK (snapshot_digest ~ '^[0-9a-f]{64}$'),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (action <> 'HOLD' OR next_weight_bps = previous_weight_bps),
  CHECK (unknown_count <= sample_size AND observed_passes <= sample_size - unknown_count),
  CHECK (
    (sample_size = 0 AND quality_lower_bound_bps = 0)
    OR (
      sample_size > 0
      AND (quality_lower_bound_bps::bigint * sample_size::bigint) <= (observed_passes::bigint * 10000::bigint)
    )
  ),
  FOREIGN KEY (company_id, policy_id) REFERENCES opc.routing_weight_policy(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_calibration_snapshot_company_policy_recorded
  ON opc.calibration_snapshot (company_id, policy_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_calibration_snapshot_company_domain_profile
  ON opc.calibration_snapshot (company_id, domain, profile_key, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_calibration_snapshot_immutable ON opc.calibration_snapshot;
CREATE TRIGGER trg_calibration_snapshot_immutable
  BEFORE UPDATE OR DELETE ON opc.calibration_snapshot
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 2. Joint Cognitive Strategy Profiles & Speculative Sandbox Runs (LIFE-06-02)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.cognitive_strategy_profile (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  name text NOT NULL CHECK (btrim(name, E' \t\r\n') <> ''),
  domain text NOT NULL CHECK (btrim(domain, E' \t\r\n') <> ''),
  tier text NOT NULL CHECK (tier IN ('T0', 'T1', 'T2', 'T3', 'T4', 'T5')),
  model_ref text NULL CHECK (model_ref IS NULL OR btrim(model_ref, E' \t\r\n') <> ''),
  deterministic_program_ref text NULL CHECK (
    deterministic_program_ref IS NULL OR btrim(deterministic_program_ref, E' \t\r\n') <> ''
  ),
  rag_config_json jsonb NOT NULL CHECK (jsonb_typeof(rag_config_json) = 'object'),
  capabilities_json jsonb NOT NULL CHECK (jsonb_typeof(capabilities_json) = 'object'),
  cost_profile_json jsonb NOT NULL CHECK (jsonb_typeof(cost_profile_json) = 'object'),
  verification_tier text NOT NULL CHECK (btrim(verification_tier, E' \t\r\n') <> ''),
  reasoning_effort text NOT NULL CHECK (btrim(reasoning_effort, E' \t\r\n') <> ''),
  data_residency text NOT NULL CHECK (btrim(data_residency, E' \t\r\n') <> ''),
  quality_lower_bound_bps integer NOT NULL CHECK (quality_lower_bound_bps BETWEEN 0 AND 10000),
  fit_score_bps integer NOT NULL CHECK (fit_score_bps BETWEEN 0 AND 10000),
  status text NOT NULL CHECK (status IN ('DRAFT', 'CANDIDATE', 'ACTIVE', 'FROZEN', 'RETIRED')),
  experiment_id uuid NULL,
  approved_by_principal_id uuid NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, domain, name),
  CHECK (tier <> 'T0' OR deterministic_program_ref IS NOT NULL),
  CHECK (status <> 'ACTIVE' OR experiment_id IS NOT NULL),
  CHECK (status <> 'ACTIVE' OR approved_by_principal_id IS NOT NULL),
  FOREIGN KEY (company_id, experiment_id) REFERENCES opc.experiment(company_id, id),
  FOREIGN KEY (company_id, approved_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_cognitive_strategy_profile_company_domain_status
  ON opc.cognitive_strategy_profile (company_id, domain, status, tier);

CREATE INDEX IF NOT EXISTS idx_cognitive_strategy_profile_company_experiment
  ON opc.cognitive_strategy_profile (company_id, experiment_id)
  WHERE experiment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION opc.guard_cognitive_strategy_profile_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_exp_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'cognitive_strategy_profile cannot be deleted';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
      OR NEW.id IS DISTINCT FROM OLD.id
      OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'cognitive_strategy_profile identity and created_at are immutable';
    END IF;

    IF NOT (
      (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'CANDIDATE', 'RETIRED'))
      OR (OLD.status = 'CANDIDATE' AND NEW.status IN ('CANDIDATE', 'ACTIVE', 'FROZEN', 'RETIRED'))
      OR (OLD.status = 'ACTIVE' AND NEW.status IN ('ACTIVE', 'FROZEN', 'RETIRED'))
      OR (OLD.status = 'FROZEN' AND NEW.status IN ('FROZEN', 'CANDIDATE', 'ACTIVE', 'RETIRED'))
      OR (OLD.status = 'RETIRED' AND NEW.status = 'RETIRED')
    ) THEN
      RAISE EXCEPTION 'forbidden cognitive_strategy_profile status transition from % to %',
        OLD.status, NEW.status;
    END IF;

    IF NEW.version < OLD.version THEN
      RAISE EXCEPTION 'cognitive_strategy_profile version cannot decrease (% < %)',
        NEW.version, OLD.version;
    END IF;

    IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
      NEW.updated_at := clock_timestamp();
    END IF;
  END IF;

  IF NEW.status = 'ACTIVE' AND NEW.experiment_id IS NOT NULL THEN
    SELECT e.status
      INTO v_exp_status
      FROM opc.experiment e
      WHERE e.company_id = NEW.company_id
        AND e.id = NEW.experiment_id;

    IF FOUND AND v_exp_status IS DISTINCT FROM 'COMPLETED' THEN
      RAISE EXCEPTION 'cognitive_strategy_profile cannot enter ACTIVE with experiment % status % (COMPLETED required)',
        NEW.experiment_id, v_exp_status;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_cognitive_strategy_profile_guard ON opc.cognitive_strategy_profile;
CREATE TRIGGER trg_cognitive_strategy_profile_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opc.cognitive_strategy_profile
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_cognitive_strategy_profile_mutation();

CREATE TABLE IF NOT EXISTS opc.speculative_execution_run (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  sandbox_isolated boolean NOT NULL CHECK (sandbox_isolated = true),
  external_side_effects_blocked boolean NOT NULL CHECK (external_side_effects_blocked = true),
  branch_count integer NOT NULL CHECK (branch_count >= 2),
  winner_branch_ref text NULL CHECK (
    winner_branch_ref IS NULL OR btrim(winner_branch_ref, E' \t\r\n') <> ''
  ),
  root_budget_cap_micro_usd bigint NOT NULL CHECK (root_budget_cap_micro_usd >= 0),
  total_branches_cost_micro_usd bigint NOT NULL CHECK (
    total_branches_cost_micro_usd >= 0
    AND total_branches_cost_micro_usd <= root_budget_cap_micro_usd
  ),
  branches_json jsonb NOT NULL CHECK (
    jsonb_typeof(branches_json) = 'array'
    AND jsonb_array_length(branches_json) = branch_count
  ),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_speculative_execution_run_company_task_step
  ON opc.speculative_execution_run (company_id, task_id, step_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_speculative_execution_run_company_recorded
  ON opc.speculative_execution_run (company_id, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_speculative_execution_run_immutable ON opc.speculative_execution_run;
CREATE TRIGGER trg_speculative_execution_run_immutable
  BEFORE UPDATE OR DELETE ON opc.speculative_execution_run
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 3. Heterogeneous Compute Pools, Node Registrations & Atomic Leases (LIFE-06-04)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.compute_pool (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  pool_key text NOT NULL CHECK (btrim(pool_key, E' \t\r\n') <> ''),
  placement text NOT NULL CHECK (placement IN ('LOCAL_GPU', 'LOCAL_CPU', 'REMOTE_GATEWAY', 'EDGE')),
  region text NOT NULL CHECK (btrim(region, E' \t\r\n') <> ''),
  data_residency_policy text NOT NULL CHECK (btrim(data_residency_policy, E' \t\r\n') <> ''),
  isolation_level text NOT NULL CHECK (btrim(isolation_level, E' \t\r\n') <> ''),
  vram_capacity_mb integer NOT NULL CHECK (vram_capacity_mb >= 0),
  observed_vram_mb integer NULL CHECK (observed_vram_mb IS NULL OR observed_vram_mb >= 0),
  vram_reserved_mb integer NOT NULL DEFAULT 0 CHECK (
    vram_reserved_mb >= 0 AND vram_reserved_mb <= vram_capacity_mb
  ),
  slot_capacity integer NOT NULL CHECK (slot_capacity >= 0),
  observed_slots integer NULL CHECK (observed_slots IS NULL OR observed_slots >= 0),
  slots_reserved integer NOT NULL DEFAULT 0 CHECK (
    slots_reserved >= 0 AND slots_reserved <= slot_capacity
  ),
  emergency_reserve_slots integer NOT NULL DEFAULT 0 CHECK (
    emergency_reserve_slots >= 0 AND emergency_reserve_slots <= slot_capacity
  ),
  max_temp_celsius integer NOT NULL CHECK (max_temp_celsius > 0 AND max_temp_celsius <= 150),
  observed_temp_celsius integer NULL CHECK (
    observed_temp_celsius IS NULL
    OR (observed_temp_celsius >= -50 AND observed_temp_celsius <= 200)
  ),
  max_observation_age_sec integer NOT NULL DEFAULT 60 CHECK (max_observation_age_sec >= 1),
  observed_at timestamptz NULL,
  capacity_evidence_ref text NULL CHECK (
    capacity_evidence_ref IS NULL OR btrim(capacity_evidence_ref, E' \t\r\n') <> ''
  ),
  hw_amortization_micro_usd_per_hour bigint NOT NULL DEFAULT 0 CHECK (
    hw_amortization_micro_usd_per_hour >= 0
  ),
  energy_micro_usd_per_hour bigint NOT NULL DEFAULT 0 CHECK (energy_micro_usd_per_hour >= 0),
  status text NOT NULL CHECK (status IN ('ONLINE', 'DRAINING', 'DEGRADED', 'ISOLATED', 'OFFLINE')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, pool_key),
  CHECK (
    (observed_vram_mb IS NULL AND observed_slots IS NULL AND observed_temp_celsius IS NULL)
    OR observed_at IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_compute_pool_company_status_placement
  ON opc.compute_pool (company_id, status, placement, region);

CREATE TABLE IF NOT EXISTS opc.compute_node_registration (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  pool_id uuid NOT NULL,
  service_principal_id uuid NOT NULL,
  deployment_version text NOT NULL CHECK (btrim(deployment_version, E' \t\r\n') <> ''),
  failure_domain text NOT NULL CHECK (btrim(failure_domain, E' \t\r\n') <> ''),
  boot_nonce text NOT NULL CHECK (btrim(boot_nonce, E' \t\r\n') <> ''),
  active_session_ref text NOT NULL CHECK (btrim(active_session_ref, E' \t\r\n') <> ''),
  status text NOT NULL CHECK (status IN ('ACTIVE', 'DRAINING', 'FENCED', 'OFFLINE')),
  last_heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, pool_id),
  UNIQUE (company_id, boot_nonce),
  FOREIGN KEY (company_id, pool_id) REFERENCES opc.compute_pool(company_id, id),
  FOREIGN KEY (company_id, service_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_compute_node_registration_company_pool_status
  ON opc.compute_node_registration (company_id, pool_id, status, last_heartbeat_at DESC);

CREATE INDEX IF NOT EXISTS idx_compute_node_registration_company_principal
  ON opc.compute_node_registration (company_id, service_principal_id);

CREATE OR REPLACE FUNCTION opc.guard_compute_node_registration_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'compute_node_registration cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.pool_id IS DISTINCT FROM OLD.pool_id
    OR NEW.service_principal_id IS DISTINCT FROM OLD.service_principal_id
    OR NEW.boot_nonce IS DISTINCT FROM OLD.boot_nonce
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'compute_node_registration identity, pool, principal, boot_nonce, and created_at are immutable';
  END IF;

  IF OLD.status = 'FENCED' AND NEW.status = 'ACTIVE' THEN
    RAISE EXCEPTION 'fenced compute_node_registration cannot resurrect to ACTIVE';
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'compute_node_registration version cannot decrease (% < %)',
      NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_compute_node_registration_guard ON opc.compute_node_registration;
CREATE TRIGGER trg_compute_node_registration_guard
  BEFORE UPDATE OR DELETE ON opc.compute_node_registration
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_compute_node_registration_mutation();

CREATE TABLE IF NOT EXISTS opc.compute_lease (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  pool_id uuid NOT NULL,
  node_id uuid NULL,
  holder_principal_id uuid NOT NULL,
  task_id uuid NULL,
  step_id uuid NULL,
  vram_reserved_mb integer NOT NULL CHECK (vram_reserved_mb >= 0),
  slots_reserved integer NOT NULL CHECK (slots_reserved >= 0),
  state text NOT NULL CHECK (state IN ('ACTIVE', 'RELEASED', 'UNKNOWN_DISCONNECTED', 'FENCED')),
  lease_epoch bigint NOT NULL CHECK (lease_epoch >= 1),
  fallback_used boolean NOT NULL DEFAULT false,
  fallback_target_ref text NULL CHECK (
    fallback_target_ref IS NULL OR btrim(fallback_target_ref, E' \t\r\n') <> ''
  ),
  release_evidence_ref text NULL CHECK (
    release_evidence_ref IS NULL OR btrim(release_evidence_ref, E' \t\r\n') <> ''
  ),
  released_at timestamptz NULL,
  amortized_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (amortized_cost_micro_usd >= 0),
  acquired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (vram_reserved_mb > 0 OR slots_reserved > 0),
  CHECK (NOT fallback_used OR fallback_target_ref IS NOT NULL),
  CHECK (state <> 'RELEASED' OR (released_at IS NOT NULL AND release_evidence_ref IS NOT NULL)),
  FOREIGN KEY (company_id, pool_id) REFERENCES opc.compute_pool(company_id, id),
  FOREIGN KEY (company_id, node_id, pool_id)
    REFERENCES opc.compute_node_registration(company_id, id, pool_id),
  FOREIGN KEY (company_id, holder_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_compute_lease_company_pool_state
  ON opc.compute_lease (company_id, pool_id, state, acquired_at DESC);

CREATE INDEX IF NOT EXISTS idx_compute_lease_company_holder_state
  ON opc.compute_lease (company_id, holder_principal_id, state);

CREATE INDEX IF NOT EXISTS idx_compute_lease_company_task_step
  ON opc.compute_lease (company_id, task_id, step_id)
  WHERE task_id IS NOT NULL;

CREATE OR REPLACE FUNCTION opc.guard_compute_lease_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'compute_lease cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.pool_id IS DISTINCT FROM OLD.pool_id
    OR NEW.node_id IS DISTINCT FROM OLD.node_id
    OR NEW.holder_principal_id IS DISTINCT FROM OLD.holder_principal_id
    OR NEW.task_id IS DISTINCT FROM OLD.task_id
    OR NEW.step_id IS DISTINCT FROM OLD.step_id
    OR NEW.vram_reserved_mb IS DISTINCT FROM OLD.vram_reserved_mb
    OR NEW.slots_reserved IS DISTINCT FROM OLD.slots_reserved
    OR NEW.fallback_used IS DISTINCT FROM OLD.fallback_used
    OR NEW.fallback_target_ref IS DISTINCT FROM OLD.fallback_target_ref
    OR NEW.acquired_at IS DISTINCT FROM OLD.acquired_at THEN
    RAISE EXCEPTION 'compute_lease identity, pool, node, holder, task/step, fallback, acquired_at, and reserved quantities are immutable';
  END IF;

  IF OLD.state IN ('RELEASED', 'FENCED') THEN
    RAISE EXCEPTION 'terminal compute_lease state % cannot be modified', OLD.state;
  END IF;

  IF NEW.lease_epoch < OLD.lease_epoch THEN
    RAISE EXCEPTION 'compute_lease lease_epoch cannot decrease (% < %)',
      NEW.lease_epoch, OLD.lease_epoch;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_compute_lease_guard ON opc.compute_lease;
CREATE TRIGGER trg_compute_lease_guard
  BEFORE UPDATE OR DELETE ON opc.compute_lease
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_compute_lease_mutation();

-- ============================================================================
-- 4. Vertical Model Distillation Research & Quarantine Guards (LIFE-06-03)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.training_dataset (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  name text NOT NULL CHECK (btrim(name, E' \t\r\n') <> ''),
  split text NOT NULL CHECK (split IN ('TRAIN', 'VALIDATION')),
  rights_ref text NOT NULL CHECK (btrim(rights_ref, E' \t\r\n') <> ''),
  provider_tos_allows_distillation boolean NOT NULL,
  pii_cleared boolean NOT NULL,
  residency_region text NOT NULL CHECK (btrim(residency_region, E' \t\r\n') <> ''),
  status text NOT NULL CHECK (status IN ('DRAFT', 'VERIFIED', 'TAINTED_REVOKED', 'EXPIRED')),
  source_refs_json jsonb NOT NULL CHECK (
    jsonb_typeof(source_refs_json) = 'array' AND jsonb_array_length(source_refs_json) >= 1
  ),
  dataset_digest text NOT NULL CHECK (dataset_digest ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  created_by_principal_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, name),
  CHECK (
    status <> 'VERIFIED'
    OR (provider_tos_allows_distillation = true AND pii_cleared = true)
  ),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_training_dataset_company_status_split
  ON opc.training_dataset (company_id, status, split, expires_at);

CREATE INDEX IF NOT EXISTS idx_training_dataset_company_creator
  ON opc.training_dataset (company_id, created_by_principal_id);

CREATE OR REPLACE FUNCTION opc.guard_training_dataset_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'training_dataset cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.created_by_principal_id IS DISTINCT FROM OLD.created_by_principal_id
    OR NEW.split IS DISTINCT FROM OLD.split
    OR NEW.source_refs_json IS DISTINCT FROM OLD.source_refs_json
    OR NEW.dataset_digest IS DISTINCT FROM OLD.dataset_digest
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'training_dataset identity, creator, split, source_refs, digest, and created_at are immutable';
  END IF;

  IF OLD.status <> 'DRAFT' AND (
    NEW.name IS DISTINCT FROM OLD.name
    OR NEW.rights_ref IS DISTINCT FROM OLD.rights_ref
    OR NEW.provider_tos_allows_distillation IS DISTINCT FROM OLD.provider_tos_allows_distillation
    OR NEW.pii_cleared IS DISTINCT FROM OLD.pii_cleared
    OR NEW.residency_region IS DISTINCT FROM OLD.residency_region
    OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
  ) THEN
    RAISE EXCEPTION 'training_dataset configuration is locked once status leaves DRAFT';
  END IF;

  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'VERIFIED', 'EXPIRED', 'TAINTED_REVOKED'))
    OR (OLD.status = 'VERIFIED' AND NEW.status IN ('VERIFIED', 'EXPIRED', 'TAINTED_REVOKED'))
    OR (OLD.status = 'EXPIRED' AND NEW.status IN ('EXPIRED', 'TAINTED_REVOKED'))
    OR (OLD.status = 'TAINTED_REVOKED' AND NEW.status = 'TAINTED_REVOKED')
  ) THEN
    RAISE EXCEPTION 'forbidden training_dataset status transition from % to %', OLD.status, NEW.status;
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'training_dataset version cannot decrease (% < %)', NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_training_dataset_guard ON opc.training_dataset;
CREATE TRIGGER trg_training_dataset_guard
  BEFORE UPDATE OR DELETE ON opc.training_dataset
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_training_dataset_mutation();

CREATE TABLE IF NOT EXISTS opc.distillation_job (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  dataset_id uuid NOT NULL,
  teacher_model_ref text NOT NULL CHECK (btrim(teacher_model_ref, E' \t\r\n') <> ''),
  student_base_ref text NOT NULL CHECK (btrim(student_base_ref, E' \t\r\n') <> ''),
  baseline_comparison_ref text NOT NULL CHECK (btrim(baseline_comparison_ref, E' \t\r\n') <> ''),
  research_budget_cap_micro_usd bigint NOT NULL CHECK (research_budget_cap_micro_usd > 0),
  actual_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (actual_cost_micro_usd >= 0),
  status text NOT NULL CHECK (
    status IN ('PENDING', 'RUNNING', 'COMPLETED', 'STOPPED_BUDGET', 'STOPPED_NO_GAIN', 'TAINTED_ABORTED')
  ),
  owner_principal_id uuid NOT NULL,
  evaluator_principal_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, dataset_id),
  UNIQUE (company_id, id, owner_principal_id),
  CHECK (evaluator_principal_id <> owner_principal_id),
  FOREIGN KEY (company_id, dataset_id) REFERENCES opc.training_dataset(company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, evaluator_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_distillation_job_company_status
  ON opc.distillation_job (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_distillation_job_company_dataset
  ON opc.distillation_job (company_id, dataset_id);

CREATE INDEX IF NOT EXISTS idx_distillation_job_company_owner
  ON opc.distillation_job (company_id, owner_principal_id);

CREATE OR REPLACE FUNCTION opc.guard_distillation_job_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'distillation_job cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.dataset_id IS DISTINCT FROM OLD.dataset_id
    OR NEW.teacher_model_ref IS DISTINCT FROM OLD.teacher_model_ref
    OR NEW.student_base_ref IS DISTINCT FROM OLD.student_base_ref
    OR NEW.baseline_comparison_ref IS DISTINCT FROM OLD.baseline_comparison_ref
    OR NEW.research_budget_cap_micro_usd IS DISTINCT FROM OLD.research_budget_cap_micro_usd
    OR NEW.owner_principal_id IS DISTINCT FROM OLD.owner_principal_id
    OR NEW.evaluator_principal_id IS DISTINCT FROM OLD.evaluator_principal_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'distillation_job immutable configuration and principals cannot be modified';
  END IF;

  IF NOT (
    (OLD.status = 'PENDING' AND NEW.status IN ('PENDING', 'RUNNING', 'COMPLETED', 'STOPPED_BUDGET', 'STOPPED_NO_GAIN', 'TAINTED_ABORTED'))
    OR (OLD.status = 'RUNNING' AND NEW.status IN ('RUNNING', 'COMPLETED', 'STOPPED_BUDGET', 'STOPPED_NO_GAIN', 'TAINTED_ABORTED'))
    OR (OLD.status = 'COMPLETED' AND NEW.status IN ('COMPLETED', 'TAINTED_ABORTED'))
    OR (OLD.status = 'STOPPED_BUDGET' AND NEW.status = 'STOPPED_BUDGET')
    OR (OLD.status = 'STOPPED_NO_GAIN' AND NEW.status = 'STOPPED_NO_GAIN')
    OR (OLD.status = 'TAINTED_ABORTED' AND NEW.status = 'TAINTED_ABORTED')
  ) THEN
    RAISE EXCEPTION 'forbidden distillation_job status transition from % to %', OLD.status, NEW.status;
  END IF;

  IF NEW.actual_cost_micro_usd < OLD.actual_cost_micro_usd THEN
    RAISE EXCEPTION 'distillation_job actual_cost_micro_usd cannot decrease (% < %)',
      NEW.actual_cost_micro_usd, OLD.actual_cost_micro_usd;
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'distillation_job version cannot decrease (% < %)', NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_distillation_job_guard ON opc.distillation_job;
CREATE TRIGGER trg_distillation_job_guard
  BEFORE UPDATE OR DELETE ON opc.distillation_job
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_distillation_job_mutation();

CREATE TABLE IF NOT EXISTS opc.distillation_checkpoint (
  id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES opc.company(id),
  job_id uuid NOT NULL,
  dataset_id uuid NOT NULL,
  owner_principal_id uuid NOT NULL,
  artifact_digest text NOT NULL CHECK (artifact_digest ~ '^[0-9a-f]{64}$'),
  holdout_eval_id uuid NULL,
  evaluator_principal_id uuid NULL,
  holdout_non_inferior boolean NOT NULL DEFAULT false,
  net_economic_gain_micro_usd bigint NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (
    status IN ('EVALUATING', 'APPROVED_CANDIDATE', 'REGISTERED_MODEL', 'QUARANTINED', 'RETIRED')
  ),
  registered_capability_id uuid NULL,
  approved_by_principal_id uuid NULL,
  quarantine_reason text NULL CHECK (
    quarantine_reason IS NULL OR btrim(quarantine_reason, E' \t\r\n') <> ''
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (evaluator_principal_id IS NULL OR evaluator_principal_id <> owner_principal_id),
  CHECK (
    approved_by_principal_id IS NULL
    OR (
      approved_by_principal_id <> owner_principal_id
      AND (evaluator_principal_id IS NULL OR approved_by_principal_id <> evaluator_principal_id)
    )
  ),
  CHECK (
    status NOT IN ('APPROVED_CANDIDATE', 'REGISTERED_MODEL')
    OR (
      holdout_eval_id IS NOT NULL
      AND evaluator_principal_id IS NOT NULL
      AND holdout_non_inferior = true
      AND net_economic_gain_micro_usd > 0
    )
  ),
  CHECK (
    status <> 'REGISTERED_MODEL'
    OR (registered_capability_id IS NOT NULL AND approved_by_principal_id IS NOT NULL)
  ),
  CHECK (status <> 'QUARANTINED' OR quarantine_reason IS NOT NULL),
  FOREIGN KEY (company_id, job_id) REFERENCES opc.distillation_job(company_id, id),
  FOREIGN KEY (company_id, job_id, dataset_id)
    REFERENCES opc.distillation_job(company_id, id, dataset_id),
  FOREIGN KEY (company_id, job_id, owner_principal_id)
    REFERENCES opc.distillation_job(company_id, id, owner_principal_id),
  FOREIGN KEY (company_id, dataset_id) REFERENCES opc.training_dataset(company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, holdout_eval_id) REFERENCES opc.evaluation_record(company_id, id),
  FOREIGN KEY (company_id, registered_capability_id) REFERENCES opc.capability_identity(company_id, id),
  FOREIGN KEY (company_id, evaluator_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, approved_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_distillation_checkpoint_company_job_status
  ON opc.distillation_checkpoint (company_id, job_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_distillation_checkpoint_company_dataset_status
  ON opc.distillation_checkpoint (company_id, dataset_id, status);

CREATE INDEX IF NOT EXISTS idx_distillation_checkpoint_company_capability
  ON opc.distillation_checkpoint (company_id, registered_capability_id)
  WHERE registered_capability_id IS NOT NULL;

CREATE OR REPLACE FUNCTION opc.guard_distillation_checkpoint_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_eval_verdict text;
  v_eval_reviewer_id uuid;
  v_cap_kind text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'distillation_checkpoint cannot be deleted';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
      OR NEW.id IS DISTINCT FROM OLD.id
      OR NEW.job_id IS DISTINCT FROM OLD.job_id
      OR NEW.dataset_id IS DISTINCT FROM OLD.dataset_id
      OR NEW.owner_principal_id IS DISTINCT FROM OLD.owner_principal_id
      OR NEW.artifact_digest IS DISTINCT FROM OLD.artifact_digest
      OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'distillation_checkpoint identity, job lineage, artifact_digest, and created_at are immutable';
    END IF;

    IF NOT (
      (OLD.status = 'EVALUATING' AND NEW.status IN ('EVALUATING', 'APPROVED_CANDIDATE', 'QUARANTINED', 'RETIRED'))
      OR (OLD.status = 'APPROVED_CANDIDATE' AND NEW.status IN ('APPROVED_CANDIDATE', 'REGISTERED_MODEL', 'QUARANTINED', 'RETIRED'))
      OR (OLD.status = 'REGISTERED_MODEL' AND NEW.status IN ('REGISTERED_MODEL', 'QUARANTINED', 'RETIRED'))
      OR (OLD.status = 'QUARANTINED' AND NEW.status IN ('QUARANTINED', 'RETIRED'))
      OR (OLD.status = 'RETIRED' AND NEW.status = 'RETIRED')
    ) THEN
      RAISE EXCEPTION 'forbidden distillation_checkpoint status transition from % to %',
        OLD.status, NEW.status;
    END IF;

    IF OLD.status IN ('APPROVED_CANDIDATE', 'REGISTERED_MODEL') AND (
      NEW.holdout_eval_id IS DISTINCT FROM OLD.holdout_eval_id
      OR NEW.evaluator_principal_id IS DISTINCT FROM OLD.evaluator_principal_id
      OR NEW.holdout_non_inferior IS DISTINCT FROM OLD.holdout_non_inferior
      OR NEW.net_economic_gain_micro_usd IS DISTINCT FROM OLD.net_economic_gain_micro_usd
    ) THEN
      RAISE EXCEPTION 'distillation_checkpoint holdout evaluation and economics are locked once APPROVED_CANDIDATE';
    END IF;

    IF OLD.status = 'REGISTERED_MODEL' AND (
      NEW.registered_capability_id IS DISTINCT FROM OLD.registered_capability_id
      OR NEW.approved_by_principal_id IS DISTINCT FROM OLD.approved_by_principal_id
    ) THEN
      RAISE EXCEPTION 'distillation_checkpoint registered capability and approver are locked once REGISTERED_MODEL';
    END IF;

    IF NEW.version < OLD.version THEN
      RAISE EXCEPTION 'distillation_checkpoint version cannot decrease (% < %)', NEW.version, OLD.version;
    END IF;

    IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
      NEW.updated_at := clock_timestamp();
    END IF;
  END IF;

  IF NEW.status IN ('APPROVED_CANDIDATE', 'REGISTERED_MODEL') AND NEW.holdout_eval_id IS NOT NULL THEN
    SELECT er.verdict, er.reviewer_principal_id
      INTO v_eval_verdict, v_eval_reviewer_id
      FROM opc.evaluation_record er
      WHERE er.company_id = NEW.company_id
        AND er.id = NEW.holdout_eval_id;

    IF FOUND THEN
      IF v_eval_verdict IS DISTINCT FROM 'PASS' THEN
        RAISE EXCEPTION 'distillation_checkpoint % cannot cite evaluation_record % with verdict %',
          NEW.status, NEW.holdout_eval_id, v_eval_verdict;
      END IF;

      IF v_eval_reviewer_id = NEW.owner_principal_id THEN
        RAISE EXCEPTION 'distillation_checkpoint % evaluation_record % reviewer cannot be owner',
          NEW.status, NEW.holdout_eval_id;
      END IF;

      IF NEW.approved_by_principal_id IS NOT NULL
        AND NEW.approved_by_principal_id IS DISTINCT FROM NEW.owner_principal_id
        AND (NEW.evaluator_principal_id IS NULL OR NEW.approved_by_principal_id IS DISTINCT FROM NEW.evaluator_principal_id)
        AND v_eval_reviewer_id = NEW.approved_by_principal_id THEN
        RAISE EXCEPTION 'distillation_checkpoint % evaluation_record % reviewer cannot be approver',
          NEW.status, NEW.holdout_eval_id;
      END IF;
    END IF;
  END IF;

  IF NEW.status = 'REGISTERED_MODEL' AND NEW.registered_capability_id IS NOT NULL THEN
    SELECT ci.kind
      INTO v_cap_kind
      FROM opc.capability_identity ci
      WHERE ci.company_id = NEW.company_id
        AND ci.id = NEW.registered_capability_id;

    IF FOUND AND v_cap_kind IS DISTINCT FROM 'Model' THEN
      RAISE EXCEPTION 'distillation_checkpoint registered_capability_id % must be kind Model, got %',
        NEW.registered_capability_id, v_cap_kind;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_distillation_checkpoint_guard ON opc.distillation_checkpoint;
CREATE TRIGGER trg_distillation_checkpoint_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opc.distillation_checkpoint
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_distillation_checkpoint_mutation();
