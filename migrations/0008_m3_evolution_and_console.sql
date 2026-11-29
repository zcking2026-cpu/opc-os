-- OPC OS M3 (PK12 + PK14 / G18-G20):
-- Experience memory & four-level adjustment governance (M12/M20),
-- External MCP procurement, sandbox evaluation, invocation log & FT-16 rollback disposition (M34),
-- G20 before/after comparison study & Founder Console notifications (M27).
-- Strictly additive; every tenant table enables and FORCES Row-Level Security.
BEGIN;
SET LOCAL search_path = opc, pg_catalog;

-- 1. Founder-locked Experience & Adjustment Threshold Configuration (Level 4 locked against agents)
CREATE TABLE experience_threshold_config (
  company_id uuid NOT NULL REFERENCES company(id),
  version integer NOT NULL CHECK (version > 0),
  min_samples integer NOT NULL CHECK (min_samples > 0),
  improve_threshold_bps integer NOT NULL CHECK (improve_threshold_bps > 0),
  degrade_threshold_bps integer NOT NULL CHECK (degrade_threshold_bps > 0),
  observation_window_days integer NOT NULL CHECK (observation_window_days > 0),
  level2_experiment_ratio_bps integer NOT NULL DEFAULT 2000 CHECK (level2_experiment_ratio_bps > 0 AND level2_experiment_ratio_bps <= 5000),
  baseline_freeze_auto boolean NOT NULL DEFAULT false,
  approved_by uuid NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, version),
  FOREIGN KEY (company_id, approved_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_threshold_config BEFORE UPDATE OR DELETE ON experience_threshold_config
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 2. Operational Experience Memory Entry (M12 exact 3-state non-deletable lifecycle)
CREATE TABLE experience_entry (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  claim text NOT NULL CHECK (btrim(claim) <> ''),
  scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  adjustment_level integer NOT NULL CHECK (adjustment_level IN (1, 2, 3)),
  evidence_refs jsonb NOT NULL DEFAULT '{}'::jsonb,
  sample_count integer NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  baseline_metric_bps integer NOT NULL DEFAULT 0,
  observed_metric_bps integer NOT NULL DEFAULT 0,
  delta_bps integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('OBSERVING', 'ESTABLISHED', 'REVOKED')),
  established_at timestamptz,
  established_reason text,
  revoked_at timestamptz,
  revoked_reason text,
  threshold_version integer NOT NULL,
  created_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, threshold_version) REFERENCES experience_threshold_config(company_id, version),
  FOREIGN KEY (company_id, created_by) REFERENCES principal(company_id, id),
  CHECK (status <> 'ESTABLISHED' OR (established_at IS NOT NULL AND established_reason IS NOT NULL)),
  CHECK (status <> 'REVOKED' OR (revoked_at IS NOT NULL AND revoked_reason IS NOT NULL))
);
CREATE FUNCTION protect_experience_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Level 4 forbidden: experience_entry records cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'REVOKED' AND NEW.status <> 'REVOKED' THEN
    RAISE EXCEPTION 'REVOKED experience_entry cannot be reactivated; record a new entry instead' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_experience_entry BEFORE UPDATE OR DELETE ON experience_entry
FOR EACH ROW EXECUTE FUNCTION protect_experience_entry();

-- 3. Delivery-to-Experience Usage Traceability Chain (G19.1 immutable ledger)
CREATE TABLE experience_usage (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  experience_id uuid NOT NULL,
  task_id uuid NOT NULL,
  artifact_id uuid,
  usage_mode text NOT NULL CHECK (usage_mode IN ('LEVEL1_AUTO', 'LEVEL2_EXPLORE', 'LEVEL3_APPROVED')),
  applied_params jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_by uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, experience_id) REFERENCES experience_entry(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, artifact_id) REFERENCES artifact_version(company_id, id),
  FOREIGN KEY (company_id, recorded_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_experience_usage BEFORE UPDATE OR DELETE ON experience_usage
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 4. Four-Level Adjustment Governance Ledger (M20 / G19.2 / G19.4)
CREATE TABLE adjustment_proposal (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  level integer NOT NULL CHECK (level IN (1, 2, 3, 4)),
  category text NOT NULL CHECK (btrim(category) <> ''),
  title text NOT NULL CHECK (btrim(title) <> ''),
  target_scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  experience_id uuid,
  is_exploration boolean NOT NULL DEFAULT false,
  traffic_ratio_bps integer NOT NULL DEFAULT 10000 CHECK (traffic_ratio_bps >= 0 AND traffic_ratio_bps <= 10000),
  hypothesis text NOT NULL DEFAULT '',
  data_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  baseline_comparison jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN (
    'AUTO_APPLIED', 'EXPERIMENTING', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'DENIED_LEVEL4', 'ROLLED_BACK'
  )),
  proposed_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  week_key text NOT NULL CHECK (btrim(week_key) <> ''),
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, experience_id) REFERENCES experience_entry(company_id, id),
  FOREIGN KEY (company_id, proposed_by) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, decided_by) REFERENCES principal(company_id, id)
);

-- 5. External MCP Procurement & Sandbox Trial Ledger (G18 / M34)
CREATE TABLE mcp_procurement_record (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  requesting_task_id uuid,
  capability_need text NOT NULL CHECK (btrim(capability_need) <> ''),
  registry_query jsonb NOT NULL DEFAULT '{}'::jsonb,
  registry_version bigint NOT NULL DEFAULT 0,
  excluded_candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
  resolution_mode text NOT NULL CHECK (resolution_mode IN ('REGISTRY_HIT', 'EXTERNAL_MCP_CANDIDATE', 'GAP_ONLY')),
  candidate_mcp_ref text,
  candidate_version text,
  source_url text,
  source_hash text,
  trust_score integer CHECK (trust_score IS NULL OR (trust_score >= 0 AND trust_score <= 100)),
  sandbox_report jsonb NOT NULL DEFAULT '{}'::jsonb,
  quality_evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL CHECK (status IN ('REUSED', 'CANDIDATE', 'ACTIVE', 'REJECTED', 'QUARANTINED', 'GAP_ONLY')),
  approved_by uuid,
  approved_at timestamptz,
  credential_grant_id uuid,
  credential_issued_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, requesting_task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, approved_by) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, credential_grant_id) REFERENCES grant_record(company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES principal(company_id, id),
  -- G18.3: Founder approval MUST strictly precede any real credential grant!
  CHECK (
    credential_issued_at IS NULL
    OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND credential_issued_at >= approved_at)
  )
);

-- 6. Immutable Business MCP Invocation Log (G18.3 + G19/FT-16 reverse lookup)
CREATE TABLE mcp_invocation_log (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  task_id uuid NOT NULL,
  step_id uuid,
  run_id uuid,
  artifact_id uuid,
  capability_ref text NOT NULL CHECK (btrim(capability_ref) <> ''),
  version text NOT NULL CHECK (btrim(version) <> ''),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response_hash text NOT NULL CHECK (response_hash ~ '^[0-9a-f]{64}$'),
  receipt_ref text NOT NULL CHECK (btrim(receipt_ref) <> ''),
  sanitized_output jsonb NOT NULL DEFAULT '{}'::jsonb,
  injection_blocked boolean NOT NULL DEFAULT false,
  invoked_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES run(company_id, id),
  FOREIGN KEY (company_id, artifact_id) REFERENCES artifact_version(company_id, id),
  FOREIGN KEY (company_id, invoked_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_mcp_invocation_log BEFORE UPDATE OR DELETE ON mcp_invocation_log
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 7. G19/FT-16 Bad External MCP Rollback & In-Flight Disposition Ledger
CREATE TABLE mcp_rollback_disposition (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  capability_ref text NOT NULL CHECK (btrim(capability_ref) <> ''),
  bad_version text NOT NULL CHECK (btrim(bad_version) <> ''),
  quarantine_seq bigint NOT NULL CHECK (quarantine_seq > 0),
  affected_entity_type text NOT NULL CHECK (affected_entity_type IN ('RUN', 'STEP', 'ARTIFACT', 'ACTION', 'TASK')),
  affected_entity_id uuid NOT NULL,
  owner_principal_id uuid NOT NULL,
  disposition text NOT NULL CHECK (disposition IN (
    'MIGRATED', 'FALLBACK_ORIGINAL_FLOW', 'REDO_REQUIRED', 'REVERIFY_REQUIRED', 'MANUAL_RECONCILE', 'STOPPED_FOR_REPLACEMENT'
  )),
  replacement_ref text,
  evidence_ref text NOT NULL CHECK (btrim(evidence_ref) <> ''),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, recorded_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_mcp_rollback_disposition BEFORE UPDATE OR DELETE ON mcp_rollback_disposition
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 8. G20 Before/After Comparison Study & Weekly Records (Comparability Gate)
CREATE TABLE comparison_study (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  account_ref text NOT NULL CHECK (btrim(account_ref) <> ''),
  deliverable_category text NOT NULL CHECK (btrim(deliverable_category) <> ''),
  quality_rubric_version text NOT NULL CHECK (btrim(quality_rubric_version) <> ''),
  min_weekly_deliverables integer NOT NULL CHECK (min_weekly_deliverables > 0),
  max_relative_delta_bps integer NOT NULL CHECK (max_relative_delta_bps >= 0 AND max_relative_delta_bps < 10000),
  min_weeks_per_phase integer NOT NULL DEFAULT 2 CHECK (min_weeks_per_phase >= 2),
  cost_unit text NOT NULL DEFAULT 'micro-USD',
  weekly_founder_minutes_cap integer NOT NULL CHECK (weekly_founder_minutes_cap > 0),
  minutes_method_ref text NOT NULL CHECK (btrim(minutes_method_ref) <> ''),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'ARCHIVED')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES principal(company_id, id)
);

CREATE TABLE comparison_weekly_record (
  company_id uuid NOT NULL REFERENCES company(id),
  study_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('BASELINE', 'CLOSED_LOOP')),
  week_key text NOT NULL CHECK (btrim(week_key) <> ''),
  week_index integer NOT NULL CHECK (week_index >= 1),
  is_complete_week boolean NOT NULL DEFAULT true,
  quality_rubric_version text NOT NULL CHECK (btrim(quality_rubric_version) <> ''),
  attempts integer NOT NULL CHECK (attempts >= 0),
  qualified_deliverables integer NOT NULL CHECK (qualified_deliverables >= 0),
  failed_count integer NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  unknown_count integer NOT NULL DEFAULT 0 CHECK (unknown_count >= 0),
  allocated_cost_micro bigint NOT NULL DEFAULT 0 CHECK (allocated_cost_micro >= 0),
  unallocated_cost_micro bigint NOT NULL DEFAULT 0 CHECK (unallocated_cost_micro >= 0),
  founder_minutes integer NOT NULL CHECK (founder_minutes >= 0),
  business_metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence_ref text NOT NULL CHECK (btrim(evidence_ref) <> ''),
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, study_id, phase, week_key),
  FOREIGN KEY (company_id, study_id) REFERENCES comparison_study(company_id, id),
  FOREIGN KEY (company_id, recorded_by) REFERENCES principal(company_id, id),
  CHECK (qualified_deliverables + failed_count + unknown_count <= attempts)
);

-- 9. Founder Console Notifications (Revocations, Over-Cap Simplifications, P0 Alerts)
CREATE TABLE founder_notification (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  severity text NOT NULL CHECK (severity IN ('P0', 'P1', 'INFO')),
  category text NOT NULL CHECK (btrim(category) <> ''),
  title text NOT NULL CHECK (btrim(title) <> ''),
  body jsonb NOT NULL DEFAULT '{}'::jsonb,
  entity_ref text,
  acknowledged_at timestamptz,
  acknowledged_by uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, acknowledged_by) REFERENCES principal(company_id, id)
);

-- Enable & FORCE RLS on ALL M3 tenant tables!
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'experience_threshold_config',
    'experience_entry',
    'experience_usage',
    'adjustment_proposal',
    'mcp_procurement_record',
    'mcp_invocation_log',
    'mcp_rollback_disposition',
    'comparison_study',
    'comparison_weekly_record',
    'founder_notification'
  ] LOOP
    EXECUTE format('ALTER TABLE opc.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE opc.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_scope ON opc.%I USING (company_id = NULLIF(current_setting(''app.company_id'', true), '''')::uuid) WITH CHECK (company_id = NULLIF(current_setting(''app.company_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
END $$;

COMMIT;
