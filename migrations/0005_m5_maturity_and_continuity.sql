-- OPC OS Phase 5 (M5) Continuous Operations, 30/90-Day Rolling SLO Retrospectives,
-- Asset & Tech-Debt Controlled Retirement, & Provider Continuity Drills PostgreSQL 16 Schema
-- Depends on:
--   * migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
--   * migrations/0001_m1_kernel.sql (opc.company, opc.principal, opc.provider_account)
--   * migrations/0002_m2_org_and_hr.sql
--   * migrations/0003_m3_memory_capability_evolution.sql
--   * migrations/0004_m4_business_ops_and_reliability.sql
-- Notes:
--   * Every persisted domain table carries company_id uuid NOT NULL with composite tenant-scoped FKs.
--   * Phase 5 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values use exact integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Rolling 30/90-Day SLO Observation Windows, Immutable Snapshots & Retrospectives
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.operation_window (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (btrim(name, E' \t\r\n') <> ''),
  business_scope text NOT NULL CHECK (btrim(business_scope, E' \t\r\n') <> ''),
  window_days integer NOT NULL CHECK (window_days >= 1),
  baseline_ref text NOT NULL CHECK (btrim(baseline_ref, E' \t\r\n') <> ''),
  metric_policy_version text NOT NULL CHECK (btrim(metric_policy_version, E' \t\r\n') <> ''),
  objectives_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(objectives_json) = 'object'),
  owner_principal_id uuid NOT NULL,
  evaluator_principal_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'ACTIVE', 'CLOSED', 'ABORTED')
  ),
  started_at timestamptz NULL,
  ends_at timestamptz NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, owner_principal_id),
  CHECK (evaluator_principal_id <> owner_principal_id),
  CHECK (ends_at IS NULL OR started_at IS NULL OR ends_at >= started_at),
  CHECK (status NOT IN ('ACTIVE', 'CLOSED') OR started_at IS NOT NULL),
  CHECK (status <> 'CLOSED' OR ends_at IS NOT NULL),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, evaluator_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_operation_window_company_status
  ON opc.operation_window (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_operation_window_company_owner
  ON opc.operation_window (company_id, owner_principal_id);

CREATE OR REPLACE FUNCTION opc.guard_operation_window_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'operation_window cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.owner_principal_id IS DISTINCT FROM OLD.owner_principal_id THEN
    RAISE EXCEPTION 'operation_window identity and owner_principal_id are immutable';
  END IF;

  IF OLD.status IN ('CLOSED', 'ABORTED') THEN
    RAISE EXCEPTION 'terminal operation_window status % cannot be modified', OLD.status;
  END IF;

  IF OLD.status <> 'DRAFT' AND (
    NEW.name IS DISTINCT FROM OLD.name
    OR NEW.business_scope IS DISTINCT FROM OLD.business_scope
    OR NEW.window_days IS DISTINCT FROM OLD.window_days
    OR NEW.baseline_ref IS DISTINCT FROM OLD.baseline_ref
    OR NEW.metric_policy_version IS DISTINCT FROM OLD.metric_policy_version
    OR NEW.objectives_json IS DISTINCT FROM OLD.objectives_json
    OR NEW.evaluator_principal_id IS DISTINCT FROM OLD.evaluator_principal_id
    OR NEW.started_at IS DISTINCT FROM OLD.started_at
  ) THEN
    RAISE EXCEPTION 'pre-registered operation_window parameters are locked once status leaves DRAFT';
  END IF;

  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('DRAFT', 'ACTIVE', 'ABORTED'))
    OR (OLD.status = 'ACTIVE' AND NEW.status IN ('ACTIVE', 'CLOSED', 'ABORTED'))
  ) THEN
    RAISE EXCEPTION 'forbidden operation_window status transition from % to %', OLD.status, NEW.status;
  END IF;

  IF NEW.version < OLD.version THEN
    RAISE EXCEPTION 'operation_window version cannot decrease (% < %)', NEW.version, OLD.version;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_operation_window_guard ON opc.operation_window;
CREATE TRIGGER trg_operation_window_guard
  BEFORE UPDATE OR DELETE ON opc.operation_window
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_operation_window_mutation();

CREATE TABLE IF NOT EXISTS opc.slo_observation_snapshot (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  window_id uuid NOT NULL,
  cutoff_at timestamptz NOT NULL,
  sample_count integer NOT NULL CHECK (sample_count >= 0),
  p50_ms integer NOT NULL CHECK (p50_ms >= 0),
  p95_ms integer NOT NULL CHECK (p95_ms >= 0),
  p99_ms integer NOT NULL CHECK (p99_ms >= 0),
  error_budget_remaining_bps integer NOT NULL CHECK (
    error_budget_remaining_bps BETWEEN -10000 AND 10000
  ),
  burn_rate_bps integer NOT NULL CHECK (burn_rate_bps >= 0),
  unknown_count integer NOT NULL CHECK (unknown_count >= 0 AND unknown_count <= sample_count),
  measured_rpo_ms bigint NOT NULL CHECK (measured_rpo_ms >= 0),
  measured_rto_ms bigint NOT NULL CHECK (measured_rto_ms >= 0),
  cold_start_cost_micro_usd bigint NOT NULL CHECK (cold_start_cost_micro_usd >= 0),
  reuse_cost_micro_usd bigint NOT NULL CHECK (reuse_cost_micro_usd >= 0),
  human_minutes integer NOT NULL CHECK (human_minutes >= 0),
  cognitive_health_json jsonb NOT NULL CHECK (jsonb_typeof(cognitive_health_json) = 'object'),
  slo_passed boolean NOT NULL,
  eligible_for_promotion boolean NOT NULL,
  snapshot_digest text NOT NULL CHECK (snapshot_digest ~ '^[0-9a-f]{64}$'),
  recorded_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, window_id),
  CHECK (p50_ms <= p95_ms AND p95_ms <= p99_ms),
  CHECK (NOT slo_passed OR (sample_count > 0 AND error_budget_remaining_bps >= 0)),
  CHECK (NOT eligible_for_promotion OR slo_passed),
  FOREIGN KEY (company_id, window_id) REFERENCES opc.operation_window(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_slo_observation_snapshot_window_cutoff
  ON opc.slo_observation_snapshot (company_id, window_id, cutoff_at DESC);

CREATE INDEX IF NOT EXISTS idx_slo_observation_snapshot_recorded
  ON opc.slo_observation_snapshot (company_id, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_slo_observation_snapshot_immutable ON opc.slo_observation_snapshot;
CREATE TRIGGER trg_slo_observation_snapshot_immutable
  BEFORE UPDATE OR DELETE ON opc.slo_observation_snapshot
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.operational_retrospective (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  window_id uuid NOT NULL,
  snapshot_id uuid NOT NULL,
  owner_principal_id uuid NOT NULL,
  reviewer_principal_id uuid NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('ACCEPTED', 'REJECTED', 'DEFERRED')),
  findings_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(findings_json) = 'array'),
  proposal_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(proposal_refs_json) = 'array'),
  evidence_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(evidence_refs_json) = 'array'),
  notes text NOT NULL DEFAULT '',
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (reviewer_principal_id <> owner_principal_id),
  FOREIGN KEY (company_id, window_id) REFERENCES opc.operation_window(company_id, id),
  FOREIGN KEY (company_id, window_id, owner_principal_id)
    REFERENCES opc.operation_window(company_id, id, owner_principal_id),
  FOREIGN KEY (company_id, snapshot_id) REFERENCES opc.slo_observation_snapshot(company_id, id),
  FOREIGN KEY (company_id, snapshot_id, window_id)
    REFERENCES opc.slo_observation_snapshot(company_id, id, window_id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_operational_retrospective_window
  ON opc.operational_retrospective (company_id, window_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_operational_retrospective_snapshot
  ON opc.operational_retrospective (company_id, snapshot_id);

DROP TRIGGER IF EXISTS trg_operational_retrospective_immutable ON opc.operational_retrospective;
CREATE TRIGGER trg_operational_retrospective_immutable
  BEFORE UPDATE OR DELETE ON opc.operational_retrospective
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 2. Unified Asset Tech-Debt Register & Controlled Retirement Records (CXG-02)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.tech_debt_item (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  asset_ref text NOT NULL CHECK (btrim(asset_ref, E' \t\r\n') <> ''),
  asset_kind text NOT NULL CHECK (btrim(asset_kind, E' \t\r\n') <> ''),
  criticality text NOT NULL CHECK (criticality IN ('CRITICAL_GUARD', 'STANDARD', 'LOW')),
  owner_principal_id uuid NOT NULL,
  purpose text NOT NULL CHECK (btrim(purpose, E' \t\r\n') <> ''),
  maintenance_commitment text NOT NULL CHECK (btrim(maintenance_commitment, E' \t\r\n') <> ''),
  exit_criteria text NOT NULL CHECK (btrim(exit_criteria, E' \t\r\n') <> ''),
  upkeep_cost_micro_usd bigint NOT NULL CHECK (upkeep_cost_micro_usd >= 0),
  status text NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'TRIAGED', 'MITIGATING', 'RESOLVED', 'ACCEPTED_RISK', 'WONT_FIX')
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tech_debt_item_company_status
  ON opc.tech_debt_item (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tech_debt_item_company_asset
  ON opc.tech_debt_item (company_id, asset_ref, status);

CREATE INDEX IF NOT EXISTS idx_tech_debt_item_company_owner
  ON opc.tech_debt_item (company_id, owner_principal_id);

CREATE TABLE IF NOT EXISTS opc.asset_retirement_record (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  asset_ref text NOT NULL CHECK (btrim(asset_ref, E' \t\r\n') <> ''),
  asset_kind text NOT NULL CHECK (btrim(asset_kind, E' \t\r\n') <> ''),
  criticality text NOT NULL CHECK (criticality IN ('CRITICAL_GUARD', 'STANDARD', 'LOW')),
  lineage_complete boolean NOT NULL,
  impacted_count integer NOT NULL CHECK (impacted_count >= 0),
  impact_closure_hash text NOT NULL CHECK (impact_closure_hash ~ '^[0-9a-f]{64}$'),
  blockers_json jsonb NOT NULL CHECK (jsonb_typeof(blockers_json) = 'object'),
  replacement_ref text NULL CHECK (
    replacement_ref IS NULL OR btrim(replacement_ref, E' \t\r\n') <> ''
  ),
  decision text NOT NULL CHECK (
    decision IN ('BLOCKED', 'DRAINING', 'RETIRED', 'RESTORED_PRIOR')
  ),
  approver_principal_id uuid NOT NULL,
  reason text NOT NULL CHECK (btrim(reason, E' \t\r\n') <> ''),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (decision <> 'RETIRED' OR lineage_complete = true),
  CHECK (decision <> 'RESTORED_PRIOR' OR replacement_ref IS NOT NULL),
  FOREIGN KEY (company_id, approver_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_asset_retirement_record_asset_recorded
  ON opc.asset_retirement_record (company_id, asset_ref, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_asset_retirement_record_decision
  ON opc.asset_retirement_record (company_id, decision, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_asset_retirement_record_immutable ON opc.asset_retirement_record;
CREATE TRIGGER trg_asset_retirement_record_immutable
  BEFORE UPDATE OR DELETE ON opc.asset_retirement_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 3. Provider Continuity Plans, Immutable Drills & Degradation State Log
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.provider_continuity_plan (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  provider_key text NOT NULL CHECK (btrim(provider_key, E' \t\r\n') <> ''),
  primary_account_id uuid NOT NULL,
  fallback_targets_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    jsonb_typeof(fallback_targets_json) = 'array'
  ),
  degradation_tier text NOT NULL DEFAULT 'FULL' CHECK (
    degradation_tier IN ('FULL', 'CAPACITY_LIMITED', 'CORE_ONLY', 'READ_ONLY', 'SAFE_STOP')
  ),
  max_429_backoff_ms integer NOT NULL CHECK (max_429_backoff_ms >= 0),
  emergency_reserve_slots integer NOT NULL CHECK (emergency_reserve_slots >= 0),
  aging_threshold_seconds integer NOT NULL CHECK (aging_threshold_seconds >= 1),
  last_tested_at timestamptz NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, provider_key),
  FOREIGN KEY (company_id, primary_account_id) REFERENCES opc.provider_account(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_provider_continuity_plan_company_tier
  ON opc.provider_continuity_plan (company_id, degradation_tier, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_provider_continuity_plan_account
  ON opc.provider_continuity_plan (company_id, primary_account_id);

CREATE TABLE IF NOT EXISTS opc.continuity_drill_record (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL,
  drill_kind text NOT NULL CHECK (
    drill_kind IN (
      'PROVIDER_DISCONNECT',
      'RATE_LIMIT_429',
      'QUOTA_EXHAUSTION',
      'MCP_DISCONNECT',
      'WORKER_DRAIN'
    )
  ),
  failure_cause text NOT NULL CHECK (
    failure_cause IN (
      'CAPABILITY_INSUFFICIENT',
      'DATA_INSUFFICIENT',
      'PROVIDER_OUTAGE',
      'RATE_LIMIT_429',
      'TOOL_FAILURE',
      'POLICY_ERROR',
      'LEDGER_OR_AUTHZ_FAILURE'
    )
  ),
  failover_mode text NOT NULL CHECK (failover_mode IN ('REBUILD', 'NATIVE_RESUME')),
  degradation_tier text NOT NULL CHECK (
    degradation_tier IN ('FULL', 'CAPACITY_LIMITED', 'CORE_ONLY', 'READ_ONLY', 'SAFE_STOP')
  ),
  account_hop_blocked boolean NOT NULL,
  unknown_actions_preserved boolean NOT NULL,
  duplicate_sends_prevented boolean NOT NULL,
  quota_caps_preserved boolean NOT NULL,
  reconciled_billing_micro_usd bigint NOT NULL CHECK (reconciled_billing_micro_usd >= 0),
  verdict text NOT NULL CHECK (verdict IN ('PASS', 'FAIL', 'UNKNOWN')),
  evidence_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence_json) = 'object'),
  executed_by_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (
    verdict <> 'PASS'
    OR (unknown_actions_preserved AND duplicate_sends_prevented AND quota_caps_preserved)
  ),
  CHECK (failure_cause <> 'LEDGER_OR_AUTHZ_FAILURE' OR degradation_tier = 'SAFE_STOP'),
  FOREIGN KEY (company_id, plan_id) REFERENCES opc.provider_continuity_plan(company_id, id),
  FOREIGN KEY (company_id, executed_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_continuity_drill_record_plan_recorded
  ON opc.continuity_drill_record (company_id, plan_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_continuity_drill_record_kind_verdict
  ON opc.continuity_drill_record (company_id, drill_kind, verdict, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_continuity_drill_record_immutable ON opc.continuity_drill_record;
CREATE TRIGGER trg_continuity_drill_record_immutable
  BEFORE UPDATE OR DELETE ON opc.continuity_drill_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.degradation_state_log (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  plan_id uuid NOT NULL,
  previous_tier text NOT NULL CHECK (
    previous_tier IN ('FULL', 'CAPACITY_LIMITED', 'CORE_ONLY', 'READ_ONLY', 'SAFE_STOP')
  ),
  next_tier text NOT NULL CHECK (
    next_tier IN ('FULL', 'CAPACITY_LIMITED', 'CORE_ONLY', 'READ_ONLY', 'SAFE_STOP')
  ),
  trigger_reason text NOT NULL CHECK (btrim(trigger_reason, E' \t\r\n') <> ''),
  actor_principal_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (previous_tier <> next_tier OR next_tier = 'SAFE_STOP'),
  FOREIGN KEY (company_id, plan_id) REFERENCES opc.provider_continuity_plan(company_id, id),
  FOREIGN KEY (company_id, actor_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_degradation_state_log_plan_recorded
  ON opc.degradation_state_log (company_id, plan_id, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_degradation_state_log_immutable ON opc.degradation_state_log;
CREATE TRIGGER trg_degradation_state_log_immutable
  BEFORE UPDATE OR DELETE ON opc.degradation_state_log
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();
