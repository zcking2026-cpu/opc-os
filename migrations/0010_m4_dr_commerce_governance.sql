-- OPC OS M4 (PK15 + PK16 / G21-G22):
-- Disaster Recovery & Old-Site Fencing (recovery_epoch token binding, backup manifests, RTO/RPO),
-- Commercial Ledger (Customer Commitments, Real vs Simulated Revenue, Refunds),
-- Operational Governance (Decision Protocol, Initiative Protocol, Project Lifecycle).
-- Strictly additive; every tenant table enables and FORCES Row-Level Security.
BEGIN;
SET LOCAL search_path = opc, pg_catalog;

-- 1. Bind Bearer auth tokens to company_guard.recovery_epoch so DR recovery invalidates ALL old-site credentials atomically (SR-09 / G21)!
ALTER TABLE auth_token
  ADD COLUMN IF NOT EXISTS issued_recovery_epoch bigint NOT NULL DEFAULT 0 CHECK (issued_recovery_epoch >= 0);

CREATE OR REPLACE FUNCTION resolve_auth_token(p_token_hash text)
RETURNS TABLE(company_id uuid, principal_id uuid, org_id uuid, kind text, active boolean)
LANGUAGE sql
SECURITY DEFINER
SET search_path = opc, pg_catalog
AS $$
  SELECT t.company_id,
         t.principal_id,
         p.org_id,
         p.kind,
         (p.active
          AND t.revoked_at IS NULL
          AND (t.expires_at IS NULL OR t.expires_at > clock_timestamp())
          AND t.issued_recovery_epoch >= g.recovery_epoch) AS active
  FROM opc.auth_token t
  JOIN opc.principal p ON (p.company_id, p.id) = (t.company_id, t.principal_id)
  JOIN opc.company_guard g ON g.company_id = t.company_id
  WHERE t.token_hash = p_token_hash
  LIMIT 1;
$$;

-- 2. Disaster Recovery & Backup Drill Ledger (G21 / SR-09 / AC-M24)
CREATE TABLE recovery_drill_record (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  backup_ref text NOT NULL CHECK (btrim(backup_ref) <> ''),
  backup_taken_at timestamptz NOT NULL,
  ledger_watermark_seq bigint NOT NULL CHECK (ledger_watermark_seq >= 0),
  prior_recovery_epoch bigint NOT NULL CHECK (prior_recovery_epoch >= 0),
  new_recovery_epoch bigint NOT NULL CHECK (new_recovery_epoch >= prior_recovery_epoch),
  old_site_fenced boolean NOT NULL DEFAULT false,
  old_site_fence_evidence text,
  replay_egress_disabled boolean NOT NULL DEFAULT true CHECK (replay_egress_disabled = true),
  artifacts_checked integer NOT NULL DEFAULT 0 CHECK (artifacts_checked >= 0),
  artifacts_verified integer NOT NULL DEFAULT 0 CHECK (artifacts_verified >= 0),
  inflight_actions_reconciled integer NOT NULL DEFAULT 0 CHECK (inflight_actions_reconciled >= 0),
  inflight_bills_reconciled integer NOT NULL DEFAULT 0 CHECK (inflight_bills_reconciled >= 0),
  egress_open boolean NOT NULL DEFAULT false,
  state text NOT NULL CHECK (state IN ('INITIATED', 'READ_ONLY_BLOCKED', 'RECONCILED', 'COMPLETED')),
  rpo_seconds double precision NOT NULL DEFAULT 0 CHECK (rpo_seconds >= 0),
  rto_seconds double precision NOT NULL DEFAULT 0 CHECK (rto_seconds >= 0),
  report jsonb NOT NULL DEFAULT '{}'::jsonb,
  executed_by uuid NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, executed_by) REFERENCES principal(company_id, id),
  -- SR-09: Egress MUST remain closed unless old site is proven fenced AND recovery_epoch strictly advanced!
  CHECK (
    NOT egress_open
    OR (old_site_fenced AND old_site_fence_evidence IS NOT NULL AND new_recovery_epoch > prior_recovery_epoch AND state = 'COMPLETED')
  )
);

-- 3. Customer Commitments Ledger (G22 / M22 / AC-M22)
CREATE TABLE customer_commitment (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  customer_ref text NOT NULL CHECK (btrim(customer_ref) <> ''),
  promised_scope text NOT NULL CHECK (btrim(promised_scope) <> ''),
  authority_ref text NOT NULL CHECK (btrim(authority_ref) <> ''),
  grant_id uuid,
  accountable_owner uuid NOT NULL,
  org_id uuid NOT NULL,
  project_id uuid,
  deadline timestamptz NOT NULL,
  acceptance_criteria jsonb NOT NULL DEFAULT '{}'::jsonb,
  refund_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  fulfillment_status text NOT NULL DEFAULT 'ACTIVE' CHECK (fulfillment_status IN ('DRAFT', 'ACTIVE', 'FULFILLED', 'BREACHED', 'CANCELLED')),
  fulfilled_at timestamptz,
  created_by uuid NOT NULL,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, grant_id) REFERENCES grant_record(company_id, id),
  FOREIGN KEY (company_id, accountable_owner) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES principal(company_id, id)
);

-- 4. Commercial Revenue Ledger (G22 / M21: Estimated vs Contracted vs Settled vs Cash Received; Simulated NEVER Real!)
CREATE TABLE commercial_revenue_entry (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  commitment_id uuid,
  customer_ref text NOT NULL CHECK (btrim(customer_ref) <> ''),
  provider_account text NOT NULL CHECK (btrim(provider_account) <> ''),
  unit text NOT NULL REFERENCES billing_unit(unit),
  amount_micro bigint NOT NULL CHECK (amount_micro > 0),
  stage text NOT NULL CHECK (stage IN ('ESTIMATED', 'CONTRACTED', 'SETTLED', 'CASH_RECEIVED')),
  is_simulated boolean NOT NULL DEFAULT false,
  payment_evidence_ref text,
  recorded_by uuid NOT NULL,
  received_at timestamptz,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, commitment_id) REFERENCES customer_commitment(company_id, id),
  FOREIGN KEY (company_id, recorded_by) REFERENCES principal(company_id, id),
  -- G22: Simulated forecasts can NEVER be recorded as SETTLED or CASH_RECEIVED!
  CHECK (NOT is_simulated OR stage IN ('ESTIMATED', 'CONTRACTED')),
  -- G22: CASH_RECEIVED requires verified payment evidence!
  CHECK (stage <> 'CASH_RECEIVED' OR (payment_evidence_ref IS NOT NULL AND btrim(payment_evidence_ref) <> '' AND received_at IS NOT NULL))
);
CREATE UNIQUE INDEX unique_real_revenue_evidence
  ON commercial_revenue_entry(company_id, provider_account, payment_evidence_ref)
  WHERE payment_evidence_ref IS NOT NULL;

CREATE FUNCTION protect_commercial_revenue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'commercial_revenue_entry cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF OLD.stage = 'CASH_RECEIVED' THEN
    RAISE EXCEPTION 'CASH_RECEIVED revenue is immutable; record a linked commercial_refund_entry instead' USING ERRCODE = '23514';
  END IF;
  IF OLD.is_simulated <> NEW.is_simulated THEN
    RAISE EXCEPTION 'cannot convert simulated revenue record into real revenue' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_commercial_revenue BEFORE UPDATE OR DELETE ON commercial_revenue_entry
FOR EACH ROW EXECUTE FUNCTION protect_commercial_revenue();

-- 5. Commercial Refund Ledger (G22 / AC-M22: Linked to real CASH_RECEIVED revenue, unique receipt, immutable)
CREATE TABLE commercial_refund_entry (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  revenue_id uuid NOT NULL,
  provider_account text NOT NULL CHECK (btrim(provider_account) <> ''),
  refund_receipt_key text NOT NULL CHECK (btrim(refund_receipt_key) <> ''),
  unit text NOT NULL REFERENCES billing_unit(unit),
  amount_micro bigint NOT NULL CHECK (amount_micro > 0),
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  action_id uuid,
  approved_by uuid NOT NULL,
  evidence_ref text NOT NULL CHECK (btrim(evidence_ref) <> ''),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, provider_account, refund_receipt_key),
  FOREIGN KEY (company_id, revenue_id) REFERENCES commercial_revenue_entry(company_id, id),
  FOREIGN KEY (company_id, action_id) REFERENCES action_intent(company_id, id),
  FOREIGN KEY (company_id, approved_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_commercial_refund BEFORE UPDATE OR DELETE ON commercial_refund_entry
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 6. Decision Protocol (M33 §2: Independent Evidence, Same-Model Dedup, Outcome Calibration)
CREATE TABLE decision_case (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  title text NOT NULL CHECK (btrim(title) <> ''),
  goal_ref text NOT NULL CHECK (btrim(goal_ref) <> ''),
  owner_id uuid NOT NULL,
  options jsonb NOT NULL DEFAULT '[]'::jsonb,
  hard_constraints jsonb NOT NULL DEFAULT '[]'::jsonb,
  selected_option text,
  status text NOT NULL DEFAULT 'COLLECTING' CHECK (status IN (
    'DRAFT', 'COLLECTING', 'REVIEWING', 'APPROVAL_PENDING', 'APPROVED', 'REJECTED', 'DEFERRED', 'EXPIRED', 'SUPERSEDED'
  )),
  decided_by uuid,
  decided_at timestamptz,
  decision_rationale text,
  outcome_backfill jsonb,
  outcome_recorded_at timestamptz,
  deadline timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, owner_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, decided_by) REFERENCES principal(company_id, id)
);

CREATE TABLE decision_opinion (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  decision_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  model_name text NOT NULL CHECK (btrim(model_name) <> ''),
  provider text NOT NULL CHECK (btrim(provider) <> ''),
  option_key text NOT NULL CHECK (btrim(option_key) <> ''),
  confidence_bps integer NOT NULL CHECK (confidence_bps >= 0 AND confidence_bps <= 10000),
  domain_weight_bps integer NOT NULL DEFAULT 5000 CHECK (domain_weight_bps >= 0 AND domain_weight_bps <= 10000),
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  counterexamples jsonb NOT NULL DEFAULT '[]'::jsonb,
  assumptions jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, decision_id, principal_id),
  FOREIGN KEY (company_id, decision_id) REFERENCES decision_case(company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_decision_opinion BEFORE UPDATE OR DELETE ON decision_opinion
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 7. Initiative Protocol (M33 §3: Bounded Proactive Work with Dedup, Cooldown & Depth Cap)
CREATE TABLE initiative_proposal (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  mission_ref text NOT NULL CHECK (btrim(mission_ref) <> ''),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('schedule', 'market_signal', 'metric_drift', 'asset_expiry', 'repeat_failure')),
  dedup_key text NOT NULL CHECK (btrim(dedup_key) <> ''),
  derive_depth integer NOT NULL DEFAULT 0 CHECK (derive_depth >= 0),
  max_derive_depth integer NOT NULL DEFAULT 2 CHECK (max_derive_depth >= 0),
  estimated_cost_micro bigint NOT NULL DEFAULT 0 CHECK (estimated_cost_micro >= 0),
  estimated_value_note text NOT NULL DEFAULT '',
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  min_verification_plan text NOT NULL CHECK (btrim(min_verification_plan) <> ''),
  cooldown_until timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('PROPOSED', 'APPROVED', 'REJECTED', 'COOLDOWN_SUPPRESSED')),
  spawned_task_id uuid,
  proposed_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, spawned_task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, proposed_by) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, decided_by) REFERENCES principal(company_id, id),
  CHECK (derive_depth <= max_derive_depth)
);

-- 8. Project / Portfolio Lifecycle (M33 §4: Exit Gate against Open Commitments & Unresolved Actions)
CREATE TABLE project_record (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (btrim(name) <> ''),
  charter text NOT NULL CHECK (btrim(charter) <> ''),
  owner_id uuid NOT NULL,
  org_id uuid NOT NULL,
  budget_account_id uuid,
  status text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED', 'APPROVED', 'ACTIVE', 'PAUSED', 'CLOSING', 'CLOSED')),
  exit_criteria jsonb NOT NULL DEFAULT '{}'::jsonb,
  closed_at timestamptz,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, owner_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, budget_account_id) REFERENCES budget_account(company_id, id)
);

-- Enable & FORCE RLS on ALL M4 tenant tables!
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'recovery_drill_record',
    'customer_commitment',
    'commercial_revenue_entry',
    'commercial_refund_entry',
    'decision_case',
    'decision_opinion',
    'initiative_proposal',
    'project_record'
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
