-- OPC OS v1.2 M0/M1 candidate, PostgreSQL; apply only in test database
BEGIN;
CREATE SCHEMA opc;
SET search_path TO opc,public;
CREATE TABLE company (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE company_guard (company_id uuid PRIMARY KEY REFERENCES company(id), stop_epoch bigint NOT NULL DEFAULT 0 CHECK(stop_epoch>=0), stopped boolean NOT NULL DEFAULT false, event_seq bigint NOT NULL DEFAULT 0 CHECK(event_seq>=0), recovery_epoch bigint NOT NULL DEFAULT 0 CHECK(recovery_epoch>=0));
CREATE TABLE organization (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, parent_id uuid, name text NOT NULL, version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,parent_id) REFERENCES organization(company_id,id), CHECK(parent_id IS NULL OR parent_id<>id));
CREATE UNIQUE INDEX organization_one_root ON organization(company_id) WHERE parent_id IS NULL;
CREATE TABLE principal (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, org_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('human','agent','service')), active boolean NOT NULL DEFAULT true, version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,org_id) REFERENCES organization(company_id,id));
CREATE TABLE task (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, root_id uuid NOT NULL, parent_id uuid, owner_id uuid NOT NULL, contract_ref text NOT NULL, goal_ref text NOT NULL, plan_ref text NOT NULL, status text NOT NULL CHECK(status IN ('ACTIVE','BLOCKED','CANCELLED','CANCELLING','COMPLETED','DRAFT','FAILED','READY','STALE','VERIFYING','WAITING_APPROVAL')), version bigint NOT NULL DEFAULT 0, deadline timestamptz NOT NULL, acceptance_ref text, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,root_id) REFERENCES task(company_id,id), FOREIGN KEY(company_id,parent_id) REFERENCES task(company_id,id), FOREIGN KEY(company_id,owner_id) REFERENCES principal(company_id,id), CHECK ((parent_id IS NULL AND root_id=id) OR (parent_id IS NOT NULL AND root_id<>id AND parent_id<>id)));
CREATE TABLE task_rework_round (
 company_id uuid NOT NULL, task_id uuid NOT NULL, round_no integer NOT NULL CHECK(round_no>0),
 submission_ref text NOT NULL, rejected_artifact_hash text NOT NULL CHECK(rejected_artifact_hash ~ '^[0-9a-f]{64}$'),
 rejection_ref text NOT NULL, scope_ref text NOT NULL, verifier_id uuid NOT NULL,
 PRIMARY KEY(company_id,task_id,round_no), UNIQUE(company_id,task_id,submission_ref),
 FOREIGN KEY(company_id,task_id) REFERENCES task(company_id,id),
 FOREIGN KEY(company_id,verifier_id) REFERENCES principal(company_id,id));
ALTER TABLE task_rework_round ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_rework_round FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON task_rework_round USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
CREATE TABLE run (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, task_id uuid NOT NULL, principal_id uuid NOT NULL, manifest_ref text NOT NULL, rework_no integer, round_no integer GENERATED ALWAYS AS (coalesce(rework_no,0)) STORED, FOREIGN KEY(company_id,task_id,rework_no) REFERENCES task_rework_round(company_id,task_id,round_no), UNIQUE(company_id,id,task_id,round_no), attempt_no integer NOT NULL CHECK(attempt_no>0), status text NOT NULL CHECK(status IN ('ADMITTED','CANCELLED','CANCELLING','CHECKPOINTED','CREATED','FAILED','LOST','RUNNING','SUCCEEDED','WAITING')), version bigint NOT NULL DEFAULT 0, checkpoint_ref text, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,task_id) REFERENCES task(company_id,id), FOREIGN KEY(company_id,principal_id) REFERENCES principal(company_id,id), UNIQUE(company_id,task_id,attempt_no), UNIQUE(company_id,id,task_id));
CREATE TABLE step (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, task_id uuid NOT NULL, rework_no integer, round_no integer GENERATED ALWAYS AS (coalesce(rework_no,0)) STORED, FOREIGN KEY(company_id,task_id,rework_no) REFERENCES task_rework_round(company_id,task_id,round_no), UNIQUE(company_id,id,task_id,round_no), previous_step_id uuid, previous_round_no integer, UNIQUE(company_id,id,task_id,round_no,logical_key), FOREIGN KEY(company_id,previous_step_id,task_id,previous_round_no,logical_key) REFERENCES step(company_id,id,task_id,round_no,logical_key), CHECK ((rework_no IS NULL AND previous_step_id IS NULL AND previous_round_no IS NULL) OR (rework_no IS NOT NULL AND previous_step_id IS NOT NULL AND previous_round_no IS NOT NULL AND previous_round_no<rework_no)), logical_key text NOT NULL, status text NOT NULL CHECK(status IN ('CANCELLED','CANCELLING','FAILED','LEASED','LOST','READY','READY_TO_RESUME','RETRY_READY','RUNNING','SUCCEEDED','VERIFYING','WAITING')), epoch bigint NOT NULL DEFAULT 0 CHECK(epoch>=0), version bigint NOT NULL DEFAULT 0, profile_ref text, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,task_id) REFERENCES task(company_id,id), UNIQUE(company_id,task_id,round_no,logical_key), UNIQUE(company_id,id,task_id));
CREATE TABLE step_dependency (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, step_id uuid NOT NULL, depends_on uuid NOT NULL, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,step_id) REFERENCES step(company_id,id), FOREIGN KEY(company_id,depends_on) REFERENCES step(company_id,id), UNIQUE(company_id,step_id,depends_on), CHECK(step_id<>depends_on));
CREATE TABLE lease (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, task_id uuid NOT NULL, step_id uuid NOT NULL, run_id uuid NOT NULL, worker_id uuid NOT NULL, epoch bigint NOT NULL CHECK(epoch>0), expires_at timestamptz NOT NULL, active boolean NOT NULL DEFAULT true, PRIMARY KEY(company_id,id), round_no integer NOT NULL DEFAULT 0, FOREIGN KEY(company_id,step_id,task_id,round_no) REFERENCES step(company_id,id,task_id,round_no), FOREIGN KEY(company_id,run_id,task_id,round_no) REFERENCES run(company_id,id,task_id,round_no), FOREIGN KEY(company_id,worker_id) REFERENCES principal(company_id,id), UNIQUE(company_id,step_id,epoch));
CREATE UNIQUE INDEX lease_single_active ON lease(company_id,step_id) WHERE active;
CREATE TABLE budget_account (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, parent_id uuid, unit text NOT NULL, period_start timestamptz NOT NULL, period_end timestamptz NOT NULL, cap bigint NOT NULL CHECK(cap>=0), settled bigint NOT NULL DEFAULT 0 CHECK(settled>=0), committed bigint NOT NULL DEFAULT 0 CHECK(committed>=0), child_caps bigint NOT NULL DEFAULT 0 CHECK(child_caps>=0), frozen boolean NOT NULL DEFAULT false, version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,parent_id) REFERENCES budget_account(company_id,id), CHECK(period_end>period_start));
CREATE TABLE envelope (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, root_task_id uuid NOT NULL, task_id uuid NOT NULL, account_id uuid NOT NULL, parent_id uuid, cap bigint NOT NULL CHECK(cap>=0), free bigint NOT NULL CHECK(free>=0), delegated bigint NOT NULL DEFAULT 0 CHECK(delegated>=0), held bigint NOT NULL DEFAULT 0 CHECK(held>=0), risk bigint NOT NULL DEFAULT 0 CHECK(risk>=0), actual bigint NOT NULL DEFAULT 0 CHECK(actual>=0), overage bigint NOT NULL DEFAULT 0 CHECK(overage>=0), closed boolean NOT NULL DEFAULT false, frozen boolean NOT NULL DEFAULT false, version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,root_task_id) REFERENCES task(company_id,id), FOREIGN KEY(company_id,task_id) REFERENCES task(company_id,id), FOREIGN KEY(company_id,account_id) REFERENCES budget_account(company_id,id), FOREIGN KEY(company_id,parent_id) REFERENCES envelope(company_id,id), CHECK(overage<=actual), CHECK(cap=free+delegated+held+risk+(actual-overage)), CHECK(NOT closed OR (free=0 AND held=0 AND risk=0)), CHECK(parent_id IS NULL OR parent_id<>id));
CREATE TABLE reservation (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, envelope_id uuid NOT NULL, step_id uuid NOT NULL, reserve_key text NOT NULL, original_amount bigint NOT NULL CHECK(original_amount>=0), held bigint NOT NULL CHECK(held>=0), risk bigint NOT NULL DEFAULT 0 CHECK(risk>=0), status text NOT NULL CHECK(status IN ('PARTIAL','RELEASED','RESERVED','RISK_HELD','SETTLED')), version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,envelope_id) REFERENCES envelope(company_id,id), FOREIGN KEY(company_id,step_id) REFERENCES step(company_id,id), UNIQUE(company_id,reserve_key), CHECK(held+risk<=original_amount));
CREATE TABLE action_intent (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, step_id uuid NOT NULL, capability_ref text NOT NULL, business_key text NOT NULL, params_hash text NOT NULL CHECK(params_hash ~ '^[0-9a-f]{64}$'), target_ref text NOT NULL, state text NOT NULL CHECK(state IN ('AUTHORIZED','CANCELLED','DISPATCHED','DISPATCH_INTENT','FAILED','MANUAL_REVIEW','PREPARED','PROPOSED','SUCCEEDED','UNKNOWN','RETRY_READY')), version bigint NOT NULL DEFAULT 0, compensates_id uuid, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,step_id) REFERENCES step(company_id,id), FOREIGN KEY(company_id,compensates_id) REFERENCES action_intent(company_id,id), UNIQUE(company_id,capability_ref,business_key));
CREATE TABLE approval (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, action_id uuid NOT NULL, issuer_id uuid NOT NULL, params_hash text NOT NULL, scope_ref text NOT NULL, remaining integer NOT NULL CHECK(remaining>=0), expires_at timestamptz NOT NULL, status text NOT NULL CHECK(status IN ('ACTIVE','EXHAUSTED','EXPIRED','REJECTED','REQUESTED','REVOKED')), version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,action_id) REFERENCES action_intent(company_id,id), FOREIGN KEY(company_id,issuer_id) REFERENCES principal(company_id,id), UNIQUE(company_id,id,action_id));
CREATE TABLE dispatch_attempt (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, action_id uuid NOT NULL, attempt_no integer NOT NULL CHECK(attempt_no>0), approval_id uuid NOT NULL, lease_id uuid NOT NULL, reservation_id uuid NOT NULL, provider_account text NOT NULL, provider_key text NOT NULL, commit_sequence bigint NOT NULL, stop_epoch bigint NOT NULL, handoff_at timestamptz, state text NOT NULL CHECK(state IN ('AUTHORIZED','HANDOFF_MARKED','ACKNOWLEDGED','UNKNOWN','NOT_SENT','EFFECT_CONFIRMED','NO_EFFECT','SUPERSEDED')), CHECK ((handoff_at IS NULL) = (state IN ('AUTHORIZED','NOT_SENT'))), version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,action_id) REFERENCES action_intent(company_id,id), FOREIGN KEY(company_id,approval_id,action_id) REFERENCES approval(company_id,id,action_id), FOREIGN KEY(company_id,lease_id) REFERENCES lease(company_id,id), FOREIGN KEY(company_id,reservation_id) REFERENCES reservation(company_id,id), UNIQUE(company_id,action_id,attempt_no));
CREATE TABLE external_effect (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, action_id uuid NOT NULL, attempt_id uuid, provider_account text NOT NULL, receipt_key text NOT NULL, evidence_ref text NOT NULL, observed_at timestamptz NOT NULL, outcome text NOT NULL, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,action_id) REFERENCES action_intent(company_id,id), FOREIGN KEY(company_id,attempt_id) REFERENCES dispatch_attempt(company_id,id), UNIQUE(company_id,provider_account,receipt_key));
CREATE TABLE reconciliation (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, action_id uuid NOT NULL, principal_id uuid NOT NULL, evidence_ref text NOT NULL, observed_at timestamptz NOT NULL, outcome text NOT NULL, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,action_id) REFERENCES action_intent(company_id,id), FOREIGN KEY(company_id,principal_id) REFERENCES principal(company_id,id));
CREATE TABLE artifact_version (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, task_id uuid NOT NULL, logical_id uuid NOT NULL, version integer NOT NULL CHECK(version>0), content_hash text NOT NULL, storage_ref text NOT NULL, classification text NOT NULL, rights_ref text NOT NULL, verification_ref text, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,task_id) REFERENCES task(company_id,id), UNIQUE(company_id,logical_id,version));
CREATE TABLE command_receipt (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, principal_id uuid NOT NULL, operation text NOT NULL, idem_key text NOT NULL, request_hash text NOT NULL, response_ref text NOT NULL, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,principal_id) REFERENCES principal(company_id,id), UNIQUE(company_id,principal_id,operation,idem_key));
CREATE TABLE outbox (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, source_sequence bigint NOT NULL, event_type text NOT NULL, aggregate_id uuid NOT NULL, aggregate_version bigint NOT NULL, payload jsonb NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(), published_at timestamptz, PRIMARY KEY(company_id,id), UNIQUE(company_id,source_sequence));
CREATE TABLE inbox (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, consumer text NOT NULL, event_id uuid NOT NULL, processed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,id), UNIQUE(company_id,consumer,event_id));
ALTER TABLE company ENABLE ROW LEVEL SECURITY;
ALTER TABLE company FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON company USING (id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE company_guard ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_guard FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON company_guard USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE organization ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON organization USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE principal ENABLE ROW LEVEL SECURITY;
ALTER TABLE principal FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON principal USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE task ENABLE ROW LEVEL SECURITY;
ALTER TABLE task FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON task USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE run ENABLE ROW LEVEL SECURITY;
ALTER TABLE run FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON run USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE step ENABLE ROW LEVEL SECURITY;
ALTER TABLE step FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON step USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE step_dependency ENABLE ROW LEVEL SECURITY;
ALTER TABLE step_dependency FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON step_dependency USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE lease FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON lease USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE budget_account ENABLE ROW LEVEL SECURITY;
ALTER TABLE budget_account FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON budget_account USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE envelope ENABLE ROW LEVEL SECURITY;
ALTER TABLE envelope FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON envelope USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE reservation ENABLE ROW LEVEL SECURITY;
ALTER TABLE reservation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON reservation USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE action_intent ENABLE ROW LEVEL SECURITY;
ALTER TABLE action_intent FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON action_intent USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON approval USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE dispatch_attempt ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_attempt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON dispatch_attempt USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE external_effect ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_effect FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON external_effect USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE reconciliation ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON reconciliation USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE artifact_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_version FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON artifact_version USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE command_receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE command_receipt FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON command_receipt USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON outbox USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON inbox USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
-- Additional base structures; command service must enforce semantic guards.
CREATE TABLE grant_record (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, principal_id uuid NOT NULL, issuer_id uuid NOT NULL, parent_id uuid, scope_ref text NOT NULL, purpose text NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz, version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,principal_id) REFERENCES principal(company_id,id), FOREIGN KEY(company_id,issuer_id) REFERENCES principal(company_id,id), FOREIGN KEY(company_id,parent_id) REFERENCES grant_record(company_id,id), CHECK(parent_id IS NULL OR parent_id<>id));
CREATE TABLE resource_pool (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, kind text NOT NULL, unit text NOT NULL, capacity bigint NOT NULL CHECK(capacity>=0), reserved bigint NOT NULL DEFAULT 0 CHECK(reserved>=0), version bigint NOT NULL DEFAULT 0, PRIMARY KEY(company_id,id), CHECK(reserved<=capacity));
CREATE TABLE lease_resource (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, lease_id uuid NOT NULL, pool_id uuid NOT NULL, amount bigint NOT NULL CHECK(amount>0), released_at timestamptz, PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,lease_id) REFERENCES lease(company_id,id), FOREIGN KEY(company_id,pool_id) REFERENCES resource_pool(company_id,id), UNIQUE(company_id,lease_id,pool_id));
CREATE TABLE audit_record (company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL, principal_id uuid NOT NULL, command_ref text NOT NULL, outcome text NOT NULL, evidence_ref text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(company_id,id), FOREIGN KEY(company_id,principal_id) REFERENCES principal(company_id,id));
ALTER TABLE grant_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE grant_record FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON grant_record USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE resource_pool ENABLE ROW LEVEL SECURITY;
ALTER TABLE resource_pool FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON resource_pool USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE lease_resource ENABLE ROW LEVEL SECURITY;
ALTER TABLE lease_resource FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON lease_resource USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE audit_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_record FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON audit_record USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
-- Durable fact identity, including evidence awaiting attribution or application.
CREATE TABLE provider_fact_inbox (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  fact_kind text NOT NULL CHECK(fact_kind IN ('external_effect','usage')),
  provider_account text NOT NULL,
  fact_key text NOT NULL,
  semantic_hash text NOT NULL CHECK(semantic_hash ~ '^[0-9a-f]{64}$'),
  evidence_ref text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL CHECK(state IN ('PENDING_REVIEW','APPLIED')),
  applied_ref text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(company_id,id),
  UNIQUE(company_id,fact_kind,provider_account,fact_key),
  CHECK((state='APPLIED')=(applied_ref IS NOT NULL))
);
ALTER TABLE provider_fact_inbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_fact_inbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON provider_fact_inbox USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
-- Posted bill headers. Pending facts are held in provider_fact_inbox.
ALTER TABLE provider_fact_inbox ADD UNIQUE(company_id,id,fact_kind,provider_account,fact_key);
CREATE TABLE usage_entry (
  company_id uuid NOT NULL REFERENCES company(id), id uuid NOT NULL,
  fact_id uuid NOT NULL, fact_kind text NOT NULL DEFAULT 'usage' CHECK(fact_kind='usage'),
  provider_account text NOT NULL, bill_line text NOT NULL,
  unit text NOT NULL, amount bigint NOT NULL, correction_of uuid,
  evidence_ref text NOT NULL, posted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(company_id,id), UNIQUE(company_id,fact_id), UNIQUE(company_id,provider_account,bill_line),
  UNIQUE(company_id,id,provider_account,unit),
  FOREIGN KEY(company_id,fact_id,fact_kind,provider_account,bill_line)
    REFERENCES provider_fact_inbox(company_id,id,fact_kind,provider_account,fact_key),
  FOREIGN KEY(company_id,correction_of,provider_account,unit)
    REFERENCES usage_entry(company_id,id,provider_account,unit),
  CHECK ((amount<0)=(correction_of IS NOT NULL)), CHECK(correction_of IS DISTINCT FROM id)
);
CREATE TABLE usage_allocation (
  company_id uuid NOT NULL, id uuid NOT NULL, usage_id uuid NOT NULL,
  reservation_id uuid NOT NULL, funded_amount bigint NOT NULL, overage_amount bigint NOT NULL,
  original_allocation_id uuid, refunded_funded bigint NOT NULL DEFAULT 0,
  refunded_overage bigint NOT NULL DEFAULT 0,
  PRIMARY KEY(company_id,id), UNIQUE(company_id,usage_id,reservation_id),
  FOREIGN KEY(company_id,usage_id) REFERENCES usage_entry(company_id,id),
  FOREIGN KEY(company_id,reservation_id) REFERENCES reservation(company_id,id),
  FOREIGN KEY(company_id,original_allocation_id) REFERENCES usage_allocation(company_id,id),
  CHECK(refunded_funded BETWEEN 0 AND greatest(funded_amount,0)),
  CHECK(refunded_overage BETWEEN 0 AND greatest(overage_amount,0)),
  CHECK((original_allocation_id IS NULL AND funded_amount>=0 AND overage_amount>=0)
     OR (original_allocation_id IS NOT NULL AND funded_amount<=0 AND overage_amount<=0
         AND (funded_amount<0 OR overage_amount<0)))
);
ALTER TABLE usage_entry ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_entry FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON usage_entry USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE usage_allocation ENABLE ROW LEVEL SECURITY;
ALTER TABLE usage_allocation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON usage_allocation USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);

CREATE FUNCTION validate_usage_allocation() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE bill usage_entry%ROWTYPE;
BEGIN
  SELECT * INTO STRICT bill FROM usage_entry WHERE company_id=NEW.company_id AND id=NEW.usage_id FOR UPDATE;
  IF (bill.amount<0) <> (NEW.original_allocation_id IS NOT NULL)
     OR NEW.refunded_funded<>0 OR NEW.refunded_overage<>0
     OR (bill.amount<>0 AND NEW.funded_amount=0 AND NEW.overage_amount=0) THEN
    RAISE EXCEPTION 'invalid allocation kind' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM reservation r JOIN envelope e ON (e.company_id,e.id)=(r.company_id,r.envelope_id)
                 JOIN budget_account a ON (a.company_id,a.id)=(e.company_id,e.account_id)
                 WHERE r.company_id=NEW.company_id AND r.id=NEW.reservation_id AND a.unit=bill.unit) THEN
    RAISE EXCEPTION 'funding unit mismatch' USING ERRCODE='23514';
  END IF;
  IF NEW.original_allocation_id IS NOT NULL THEN
    UPDATE usage_allocation SET refunded_funded=refunded_funded-NEW.funded_amount,
                                refunded_overage=refunded_overage-NEW.overage_amount
      WHERE company_id=NEW.company_id AND id=NEW.original_allocation_id AND usage_id=bill.correction_of
        AND original_allocation_id IS NULL AND reservation_id=NEW.reservation_id
        AND funded_amount-refunded_funded >= -NEW.funded_amount::numeric
        AND overage_amount-refunded_overage >= -NEW.overage_amount::numeric;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid or exhausted original allocation' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
-- Skipped inserts must never consume refundable balances. Errors roll back the inserted row.
CREATE TRIGGER validate_usage_allocation AFTER INSERT ON usage_allocation
FOR EACH ROW EXECUTE FUNCTION validate_usage_allocation();

CREATE FUNCTION verify_bill_total() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE bill_id uuid; total numeric; lines bigint; billed bigint;
BEGIN
  IF TG_TABLE_NAME='usage_entry' THEN bill_id:=NEW.id; ELSE bill_id:=NEW.usage_id; END IF;
  SELECT amount INTO STRICT billed FROM usage_entry WHERE company_id=NEW.company_id AND id=bill_id;
  SELECT count(*),sum(funded_amount::numeric+overage_amount) INTO lines,total FROM usage_allocation
    WHERE company_id=NEW.company_id AND usage_id=bill_id;
  IF lines=0 OR total<>billed OR (billed=0 AND lines<>1) THEN
    RAISE EXCEPTION 'bill allocation total mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER verify_bill_header_total AFTER INSERT ON usage_entry
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_bill_total();
CREATE CONSTRAINT TRIGGER verify_allocation_total AFTER INSERT ON usage_allocation
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_bill_total();

-- The verified usage payload is canonical. Generated fields have no independent write path.
ALTER TABLE provider_fact_inbox
  ADD COLUMN verified_amount bigint GENERATED ALWAYS AS
    (CASE WHEN fact_kind='usage' THEN (payload->>'amount')::bigint END) STORED,
  ADD COLUMN verified_unit text GENERATED ALWAYS AS
    (CASE WHEN fact_kind='usage' THEN payload->>'unit' END) STORED,
  ADD COLUMN verified_original_key text GENERATED ALWAYS AS
    (CASE WHEN fact_kind='usage' THEN payload->>'correction_of_bill_line' END) STORED,
  ADD COLUMN applied_usage_id uuid GENERATED ALWAYS AS
    (CASE WHEN fact_kind='usage' THEN applied_ref::uuid END) STORED,
  ADD CHECK (fact_kind<>'usage' OR (
    jsonb_typeof(payload)='object' AND jsonb_typeof(payload->'amount')='number'
    AND verified_amount IS NOT NULL AND jsonb_typeof(payload->'unit')='string'
    AND verified_unit IS NOT NULL AND length(verified_unit)>0
    AND ((verified_amount>=0 AND NOT (payload ? 'correction_of_bill_line'))
      OR (verified_amount<0 AND jsonb_typeof(payload->'correction_of_bill_line')='string'
          AND verified_original_key IS NOT NULL AND length(verified_original_key)>0
          AND verified_original_key<>fact_key)))),
  ADD UNIQUE(company_id,id,applied_usage_id);

ALTER TABLE usage_entry ADD UNIQUE(company_id,fact_id,id);
-- Both pointers must describe the same pair at commit, regardless of write order.
ALTER TABLE provider_fact_inbox ADD CONSTRAINT applied_usage_has_bill
  FOREIGN KEY(company_id,id,applied_usage_id) REFERENCES usage_entry(company_id,fact_id,id)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE usage_entry ADD CONSTRAINT bill_has_applied_fact
  FOREIGN KEY(company_id,fact_id,id) REFERENCES provider_fact_inbox(company_id,id,applied_usage_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION verify_bill_evidence() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE fact provider_fact_inbox%ROWTYPE; original_key text;
BEGIN
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'posted bills are immutable' USING ERRCODE='23514';
  END IF;
  SELECT * INTO STRICT fact FROM provider_fact_inbox
    WHERE company_id=NEW.company_id AND id=NEW.fact_id AND fact_kind='usage';
  IF NEW.correction_of IS NOT NULL THEN
    SELECT bill_line INTO STRICT original_key FROM usage_entry
      WHERE company_id=NEW.company_id AND id=NEW.correction_of AND amount>0
        AND provider_account=NEW.provider_account AND unit=NEW.unit;
  END IF;
  IF ROW(NEW.amount,NEW.unit,original_key) IS DISTINCT FROM
     ROW(fact.verified_amount,fact.verified_unit,fact.verified_original_key) THEN
    RAISE EXCEPTION 'bill differs from verified provider fact' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verify_bill_evidence BEFORE INSERT OR UPDATE OR DELETE ON usage_entry
FOR EACH ROW EXECUTE FUNCTION verify_bill_evidence();

CREATE FUNCTION protect_verified_usage() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.fact_kind='usage' THEN RAISE EXCEPTION 'verified usage is immutable' USING ERRCODE='23514'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.fact_kind='usage' OR NEW.fact_kind='usage' THEN
    IF ROW(OLD.company_id,OLD.id,OLD.fact_kind,OLD.provider_account,OLD.fact_key,OLD.semantic_hash,OLD.evidence_ref,OLD.payload,OLD.recorded_at)
       IS DISTINCT FROM ROW(NEW.company_id,NEW.id,NEW.fact_kind,NEW.provider_account,NEW.fact_key,NEW.semantic_hash,NEW.evidence_ref,NEW.payload,NEW.recorded_at)
       OR (OLD.state='APPLIED' AND ROW(OLD.state,OLD.applied_ref) IS DISTINCT FROM ROW(NEW.state,NEW.applied_ref)) THEN
      RAISE EXCEPTION 'verified usage cannot be rewritten' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_verified_usage BEFORE UPDATE OR DELETE ON provider_fact_inbox
FOR EACH ROW EXECUTE FUNCTION protect_verified_usage();

-- Revocation is independent of the approval use counter and its terminal state.
CREATE TABLE approval_revocation (
  company_id uuid NOT NULL, approval_id uuid NOT NULL, principal_id uuid NOT NULL,
  evidence_ref text NOT NULL CHECK (btrim(evidence_ref) <> ''),
  revoked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, approval_id),
  FOREIGN KEY (company_id, approval_id) REFERENCES approval(company_id,id),
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id,id)
);
CREATE FUNCTION reject_evidence_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable evidence in %', TG_TABLE_NAME USING ERRCODE='23514';
END $$;
CREATE TRIGGER immutable_rework_round BEFORE UPDATE OR DELETE ON task_rework_round FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER immutable_revocation BEFORE UPDATE OR DELETE ON approval_revocation
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- Command transactions take company_guard first. Serialize the revocation check
-- on the approval as well. A version write fences an older repeatable-read snapshot.
CREATE FUNCTION fence_revoked_approval() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'approval_revocation' THEN
    UPDATE approval SET version=version+1 WHERE company_id=NEW.company_id AND id=NEW.approval_id;
  ELSE
    PERFORM 1 FROM approval WHERE company_id=NEW.company_id AND id=NEW.approval_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM approval_revocation WHERE company_id=NEW.company_id AND approval_id=NEW.approval_id) THEN
      RAISE EXCEPTION 'dispatch approval revoked' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fence_revocation BEFORE INSERT ON approval_revocation
FOR EACH ROW EXECUTE FUNCTION fence_revoked_approval();
CREATE TRIGGER check_attempt_approval BEFORE INSERT ON dispatch_attempt
FOR EACH ROW EXECUTE FUNCTION fence_revoked_approval();
CREATE TRIGGER check_handoff_approval BEFORE UPDATE ON dispatch_attempt
FOR EACH ROW WHEN (OLD.handoff_at IS NULL AND NEW.handoff_at IS NOT NULL)
EXECUTE FUNCTION fence_revoked_approval();
CREATE TRIGGER preserve_attempt_consumption BEFORE UPDATE ON dispatch_attempt
FOR EACH ROW WHEN ((OLD.company_id, OLD.id, OLD.action_id, OLD.approval_id, OLD.attempt_no, OLD.commit_sequence)
  IS DISTINCT FROM (NEW.company_id, NEW.id, NEW.action_id, NEW.approval_id, NEW.attempt_no, NEW.commit_sequence))
EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER retain_attempt BEFORE DELETE ON dispatch_attempt
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- Trusted staging publishes the complete snapshot in one INSERT. sources is
-- the flattened root set; parents lists the immediate pinned inputs.
CREATE TABLE artifact_staging_manifest (
  company_id uuid NOT NULL, task_id uuid NOT NULL, logical_id uuid NOT NULL,
  version integer NOT NULL CHECK (version>0),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  storage_ref text NOT NULL, rights_ref text NOT NULL, classification text NOT NULL,
  sources jsonb NOT NULL CHECK (jsonb_typeof(sources)='array' AND jsonb_array_length(sources)>0),
  parents jsonb NOT NULL CHECK (jsonb_typeof(parents)='array'),
  staging_evidence_ref text NOT NULL CHECK (btrim(staging_evidence_ref)<>''),
  PRIMARY KEY (company_id,logical_id,version),
  UNIQUE (company_id,logical_id,version,content_hash),
  FOREIGN KEY (company_id,task_id) REFERENCES task(company_id,id)
);
-- Parent manifests exist before their children; their root pins survive derivation.
CREATE FUNCTION validate_staging_members() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE member jsonb; inherited jsonb;
BEGIN
  FOR member IN SELECT value FROM jsonb_array_elements(NEW.sources) LOOP
    IF NOT COALESCE(jsonb_typeof(member)='object'
      AND jsonb_typeof(member->'source_id')='string' AND btrim(member->>'source_id')<>''
      AND jsonb_typeof(member->'source_version')='string' AND btrim(member->>'source_version')<>''
      AND jsonb_typeof(member->'source_hash')='string' AND member->>'source_hash' ~ '^[0-9a-f]{64}$'
      AND jsonb_typeof(member->'rights_ref')='string' AND btrim(member->>'rights_ref')<>''
      AND jsonb_typeof(member->'rights_generation')='number' AND member->>'rights_generation' ~ '^(0|[1-9][0-9]*)$'
      AND member - ARRAY['source_id','source_version','source_hash','rights_ref','rights_generation']='{}'::jsonb, false) THEN
      RAISE EXCEPTION 'invalid source pin' USING ERRCODE='23514';
    END IF;
  END LOOP;
  FOR member IN SELECT value FROM jsonb_array_elements(NEW.parents) LOOP
    SELECT m.sources INTO inherited FROM artifact_staging_manifest m
      JOIN artifact_version a USING (company_id,logical_id,version,content_hash)
      WHERE m.company_id=NEW.company_id AND member=jsonb_build_object(
        'logical_id',a.logical_id,'version',a.version,'content_hash',a.content_hash);
    IF NOT FOUND OR NOT NEW.sources @> inherited THEN
      RAISE EXCEPTION 'missing parent or inherited source pin' USING ERRCODE='23514';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER validate_manifest BEFORE INSERT ON artifact_staging_manifest
FOR EACH ROW EXECUTE FUNCTION validate_staging_members();
CREATE INDEX artifact_manifest_sources ON artifact_staging_manifest USING gin (sources jsonb_path_ops);
CREATE INDEX artifact_manifest_parents ON artifact_staging_manifest USING gin (parents jsonb_path_ops);
CREATE TRIGGER immutable_manifest BEFORE UPDATE OR DELETE ON artifact_staging_manifest
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
ALTER TABLE artifact_version ADD FOREIGN KEY (company_id,logical_id,version,content_hash)
  REFERENCES artifact_staging_manifest(company_id,logical_id,version,content_hash);
CREATE FUNCTION bind_artifact_manifest() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM artifact_staging_manifest m
      WHERE (m.company_id,m.logical_id,m.version,m.content_hash,m.task_id,m.storage_ref,m.rights_ref,m.classification)
          = (NEW.company_id,NEW.logical_id,NEW.version,NEW.content_hash,NEW.task_id,NEW.storage_ref,NEW.rights_ref,NEW.classification)) THEN
    RAISE EXCEPTION 'artifact does not match sealed staging evidence' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_artifact BEFORE INSERT ON artifact_version
FOR EACH ROW EXECUTE FUNCTION bind_artifact_manifest();
CREATE TRIGGER preserve_artifact_binding BEFORE UPDATE ON artifact_version
FOR EACH ROW WHEN ((OLD.company_id,OLD.id,OLD.task_id,OLD.logical_id,OLD.version,OLD.content_hash,OLD.storage_ref,OLD.rights_ref,OLD.classification)
 IS DISTINCT FROM (NEW.company_id,NEW.id,NEW.task_id,NEW.logical_id,NEW.version,NEW.content_hash,NEW.storage_ref,NEW.rights_ref,NEW.classification))
EXECUTE FUNCTION reject_evidence_change();
ALTER TABLE approval_revocation ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_revocation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON approval_revocation USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE artifact_staging_manifest ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifact_staging_manifest FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON artifact_staging_manifest USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);

-- R2: the first scope is sealed in task_rework_round; amendments retain that row.
CREATE TABLE task_rework_scope_change (
 company_id uuid NOT NULL, task_id uuid NOT NULL, round_no integer NOT NULL,
 base_version integer NOT NULL CHECK(base_version>=0), scope_version integer NOT NULL CHECK(scope_version=base_version+1),
 parent_version integer GENERATED ALWAYS AS (nullif(base_version,0)) STORED,
 request_key text NOT NULL, request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'),
 scope_ref text NOT NULL, decision_ref text NOT NULL, reason text NOT NULL, approver_id uuid NOT NULL,
 PRIMARY KEY(company_id,task_id,round_no,scope_version), UNIQUE(company_id,task_id,round_no,request_key),
 rework_pin integer GENERATED ALWAYS AS (nullif(round_no,0)) STORED, CHECK(round_no>=0),
 FOREIGN KEY(company_id,task_id) REFERENCES task(company_id,id),
 FOREIGN KEY(company_id,task_id,rework_pin) REFERENCES task_rework_round(company_id,task_id,round_no),
 FOREIGN KEY(company_id,task_id,round_no,parent_version) REFERENCES task_rework_scope_change(company_id,task_id,round_no,scope_version),
 FOREIGN KEY(company_id,approver_id) REFERENCES principal(company_id,id));
CREATE TRIGGER immutable_scope_change BEFORE UPDATE OR DELETE ON task_rework_scope_change FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- S2: one joinable work identity; a root remains traceable after it is sealed.
ALTER TABLE task ADD UNIQUE(company_id,id,root_id);
CREATE TABLE shared_service_work (
 company_id uuid NOT NULL, service_task_id uuid NOT NULL, root_pin uuid GENERATED ALWAYS AS (service_task_id) STORED,
 work_hash text NOT NULL CHECK(work_hash ~ '^[0-9a-f]{64}$'), work_manifest jsonb NOT NULL CHECK(jsonb_typeof(work_manifest)='object'),
 admission_state text NOT NULL CHECK(admission_state IN ('JOINABLE','SEALED')),
 PRIMARY KEY(company_id,service_task_id), FOREIGN KEY(company_id,service_task_id,root_pin) REFERENCES task(company_id,id,root_id));
CREATE UNIQUE INDEX one_joinable_service_work ON shared_service_work(company_id,work_hash) WHERE admission_state='JOINABLE';
CREATE FUNCTION guard_service_generation() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'retain shared work history' USING ERRCODE='23514'; END IF;
 IF (OLD.company_id,OLD.service_task_id,OLD.work_hash,OLD.work_manifest) IS DISTINCT FROM (NEW.company_id,NEW.service_task_id,NEW.work_hash,NEW.work_manifest)
    OR (OLD.admission_state='SEALED' AND NEW.admission_state<>'SEALED') THEN RAISE EXCEPTION 'immutable shared work generation' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_service_generation BEFORE UPDATE OR DELETE ON shared_service_work FOR EACH ROW EXECUTE FUNCTION guard_service_generation();
CREATE TABLE shared_service_subscription (
 company_id uuid NOT NULL, requesting_task_id uuid NOT NULL, request_key text NOT NULL,
 request_hash text NOT NULL CHECK(request_hash ~ '^[0-9a-f]{64}$'), service_task_id uuid NOT NULL,
 binding_ref text NOT NULL, subscription_state text NOT NULL CHECK(subscription_state IN ('ACTIVE','CANCELLED')),
 version bigint NOT NULL DEFAULT 0 CHECK(version>=0), PRIMARY KEY(company_id,requesting_task_id,request_key),
 FOREIGN KEY(company_id,service_task_id) REFERENCES shared_service_work(company_id,service_task_id),
 FOREIGN KEY(company_id,requesting_task_id) REFERENCES task(company_id,id), CHECK(requesting_task_id<>service_task_id));
CREATE FUNCTION guard_service_subscription() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   PERFORM 1 FROM shared_service_work WHERE company_id=NEW.company_id AND service_task_id=NEW.service_task_id AND admission_state='JOINABLE' FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'service not joinable' USING ERRCODE='23514'; END IF;
 ELSIF TG_OP='DELETE' THEN RAISE EXCEPTION 'retain subscription receipt' USING ERRCODE='23514';
 ELSIF (OLD.company_id,OLD.requesting_task_id,OLD.request_key,OLD.request_hash,OLD.service_task_id,OLD.binding_ref) IS DISTINCT FROM (NEW.company_id,NEW.requesting_task_id,NEW.request_key,NEW.request_hash,NEW.service_task_id,NEW.binding_ref) OR (OLD.subscription_state='CANCELLED' AND NEW.subscription_state='ACTIVE') THEN RAISE EXCEPTION 'immutable subscription identity' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_service_subscription BEFORE INSERT OR UPDATE OR DELETE ON shared_service_subscription FOR EACH ROW EXECUTE FUNCTION guard_service_subscription();
ALTER TABLE task_rework_scope_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_rework_scope_change FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON task_rework_scope_change USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE shared_service_work ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_service_work FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON shared_service_work USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE shared_service_subscription ENABLE ROW LEVEL SECURITY;
ALTER TABLE shared_service_subscription FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON shared_service_subscription USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);

-- One successor per failed execution; per-lease recovery decisions can share it.
ALTER TABLE lease ADD UNIQUE(company_id,id,task_id,round_no,run_id,step_id,epoch);
CREATE TABLE run_successor (
 company_id uuid NOT NULL, task_id uuid NOT NULL, round_no integer NOT NULL,
 lost_run_id uuid NOT NULL, successor_id uuid NOT NULL, evidence_ref text NOT NULL CHECK(btrim(evidence_ref)<>''),
 PRIMARY KEY(company_id,lost_run_id), UNIQUE(company_id,successor_id), CHECK(lost_run_id<>successor_id),
 UNIQUE(company_id,task_id,round_no,lost_run_id,successor_id),
 FOREIGN KEY(company_id,lost_run_id,task_id,round_no) REFERENCES run(company_id,id,task_id,round_no),
 FOREIGN KEY(company_id,successor_id,task_id,round_no) REFERENCES run(company_id,id,task_id,round_no));
CREATE TABLE lost_lease_decision (
 company_id uuid NOT NULL, task_id uuid NOT NULL, round_no integer NOT NULL, step_id uuid NOT NULL,
 lost_run_id uuid NOT NULL, successor_id uuid NOT NULL, lease_id uuid NOT NULL, epoch bigint NOT NULL,
 recovery_mode text NOT NULL CHECK(recovery_mode IN ('resume','retry')), evidence_ref text NOT NULL CHECK(btrim(evidence_ref)<>''),
 checkpoint_ref text, PRIMARY KEY(company_id,lease_id), CHECK(recovery_mode<>'resume' OR nullif(btrim(checkpoint_ref),'') IS NOT NULL),
 FOREIGN KEY(company_id,successor_id,task_id,round_no) REFERENCES run(company_id,id,task_id,round_no),
 FOREIGN KEY(company_id,lease_id,task_id,round_no,lost_run_id,step_id,epoch) REFERENCES lease(company_id,id,task_id,round_no,run_id,step_id,epoch));
CREATE TRIGGER immutable_successor BEFORE UPDATE OR DELETE ON run_successor FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER immutable_lost_decision BEFORE UPDATE OR DELETE ON lost_lease_decision FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE FUNCTION check_run_successor() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM run oldrun JOIN run newrun ON newrun.company_id=oldrun.company_id
   JOIN task t ON (t.company_id,t.id)=(oldrun.company_id,oldrun.task_id)
   WHERE oldrun.company_id=NEW.company_id AND oldrun.id=NEW.lost_run_id AND oldrun.status IN ('LOST','FAILED','SUCCEEDED','CANCELLED')
   AND newrun.id=NEW.successor_id AND newrun.attempt_no=oldrun.attempt_no+1 AND newrun.status='ADMITTED' AND t.status='ACTIVE')
   OR EXISTS(SELECT 1 FROM lease WHERE company_id=NEW.company_id AND run_id=NEW.lost_run_id AND active) THEN
   RAISE EXCEPTION 'ineligible run replacement' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_successor BEFORE INSERT ON run_successor FOR EACH ROW EXECUTE FUNCTION check_run_successor();
-- lost_run_id in a successor edge names the retired predecessor (legacy column name).
CREATE FUNCTION execution_descendant(co uuid, ancestor uuid, target uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=opc,pg_catalog AS $$
 WITH RECURSIVE chain(id) AS (
   SELECT ancestor UNION ALL
   SELECT r.successor_id FROM run_successor r JOIN chain ON r.lost_run_id=chain.id WHERE r.company_id=co
 ) SELECT EXISTS (SELECT FROM chain WHERE id=target)
$$;
ALTER TABLE lease ADD COLUMN lost boolean NOT NULL DEFAULT false;
CREATE FUNCTION mark_lost_lease() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 UPDATE lease SET active=false,lost=true WHERE company_id=NEW.company_id AND step_id=NEW.id AND epoch=NEW.epoch;
 IF NOT FOUND THEN RAISE EXCEPTION 'lost Step requires its last lease' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER record_loss AFTER UPDATE OF status ON step FOR EACH ROW
 WHEN (NEW.status='LOST' AND OLD.status<>'LOST') EXECUTE FUNCTION mark_lost_lease();
ALTER TABLE lease ADD CHECK(NOT (active AND lost));
CREATE TRIGGER permanent_loss BEFORE UPDATE ON lease FOR EACH ROW WHEN (OLD.lost AND NOT NEW.lost) EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER retain_lease_history BEFORE DELETE ON lease FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();
CREATE FUNCTION check_lost_decision() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM step s JOIN lease l ON (l.company_id,l.step_id,l.epoch)=(s.company_id,s.id,s.epoch)
   JOIN run r ON (r.company_id,r.id)=(s.company_id,NEW.successor_id)
   JOIN task t ON (t.company_id,t.id)=(s.company_id,s.task_id)
   JOIN company_guard g ON g.company_id=t.company_id
   WHERE s.company_id=NEW.company_id AND s.id=NEW.step_id AND s.status='LOST' AND l.lost AND l.id=NEW.lease_id
   AND NOT g.stopped AND t.status='ACTIVE' AND r.status IN ('ADMITTED','RUNNING','WAITING','CHECKPOINTED')
   AND execution_descendant(s.company_id,l.run_id,r.id)) THEN
   RAISE EXCEPTION 'not the current fenced lease or eligible successor' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER validate_lost_decision BEFORE INSERT ON lost_lease_decision FOR EACH ROW EXECUTE FUNCTION check_lost_decision();
CREATE FUNCTION fence_recovery_claim() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE latest lease%ROWTYPE; current_step step%ROWTYPE;
BEGIN
 IF NOT NEW.active OR NEW.expires_at<=clock_timestamp() THEN
   RAISE EXCEPTION 'new lease must be live' USING ERRCODE='23514'; END IF;
 PERFORM 1 FROM company_guard g JOIN task t ON t.company_id=g.company_id
   JOIN run r ON (r.company_id,r.task_id)=(t.company_id,t.id)
   WHERE g.company_id=NEW.company_id AND NOT g.stopped AND t.id=NEW.task_id AND t.status='ACTIVE'
   AND r.id=NEW.run_id AND r.status IN ('ADMITTED','RUNNING') FOR UPDATE OF g,t,r;
 IF NOT FOUND THEN RAISE EXCEPTION 'task or run not claimable' USING ERRCODE='23514'; END IF;
 SELECT * INTO current_step FROM step WHERE company_id=NEW.company_id AND id=NEW.step_id FOR UPDATE;
 IF NOT FOUND OR current_step.status NOT IN ('READY','RETRY_READY','READY_TO_RESUME') OR NEW.epoch<>current_step.epoch+1 THEN
   RAISE EXCEPTION 'step status or claim epoch' USING ERRCODE='23514'; END IF;
 SELECT * INTO latest FROM lease WHERE company_id=NEW.company_id AND step_id=NEW.step_id ORDER BY epoch DESC LIMIT 1;
 IF NOT FOUND AND current_step.epoch<>0 THEN RAISE EXCEPTION 'missing lease history' USING ERRCODE='23514'; END IF;
 IF FOUND AND (latest.epoch<>current_step.epoch OR (latest.lost AND NOT EXISTS (
   SELECT FROM lost_lease_decision d WHERE d.company_id=NEW.company_id AND d.lease_id=latest.id
   AND execution_descendant(d.company_id,d.successor_id,NEW.run_id)
   AND current_step.status=CASE d.recovery_mode WHEN 'resume' THEN 'READY_TO_RESUME' ELSE 'RETRY_READY' END))) THEN
   RAISE EXCEPTION 'missing or mismatched lost-lease decision' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION check_lease_renewal() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NOT NEW.active THEN
   IF OLD.active AND OLD.expires_at<=clock_timestamp() THEN NEW.lost:=true; END IF;
 ELSIF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
   IF OLD.expires_at<=clock_timestamp() OR NEW.expires_at<=OLD.expires_at OR NOT EXISTS (
     SELECT FROM company_guard g JOIN task t ON t.company_id=g.company_id
     JOIN run r ON (r.company_id,r.task_id)=(t.company_id,t.id)
     JOIN step s ON (s.company_id,s.task_id)=(t.company_id,t.id)
     WHERE g.company_id=NEW.company_id AND NOT g.stopped AND t.id=NEW.task_id AND t.status='ACTIVE'
     AND r.id=NEW.run_id AND r.status IN ('ADMITTED','RUNNING','WAITING','CHECKPOINTED')
     AND s.id=NEW.step_id AND s.epoch=OLD.epoch AND s.status IN ('LEASED','RUNNING','WAITING','VERIFYING')
     FOR UPDATE OF g,t,r,s) THEN
     RAISE EXCEPTION 'lease renewal fenced' USING ERRCODE='23514'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lease_renewal BEFORE UPDATE ON lease FOR EACH ROW EXECUTE FUNCTION check_lease_renewal();
CREATE FUNCTION require_resume_lease() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM lease WHERE company_id=NEW.company_id AND run_id=NEW.id
   AND task_id=NEW.task_id AND round_no=NEW.round_no AND active AND expires_at>clock_timestamp()
   AND id=NEW.resume_lease_id) THEN
   RAISE EXCEPTION 'resume transition lacks its new active lease' USING ERRCODE='23514';
 END IF;
 RETURN NULL;
END $$;
ALTER TABLE run ADD COLUMN resume_lease_id uuid;
CREATE FUNCTION check_resume_nonce() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NEW.resume_lease_id IS NULL OR EXISTS(SELECT 1 FROM lease WHERE company_id=NEW.company_id AND id=NEW.resume_lease_id) THEN
   RAISE EXCEPTION 'resume needs a fresh lease id' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER resume_needs_fresh_id BEFORE UPDATE ON run FOR EACH ROW
 WHEN (OLD.status IN ('WAITING','CHECKPOINTED') AND NEW.status='RUNNING') EXECUTE FUNCTION check_resume_nonce();
CREATE CONSTRAINT TRIGGER resume_needs_matching_lease AFTER UPDATE ON run DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
 WHEN (OLD.status IN ('WAITING','CHECKPOINTED') AND NEW.status='RUNNING') EXECUTE FUNCTION require_resume_lease();
CREATE TRIGGER recovery_claim_guard BEFORE INSERT ON lease FOR EACH ROW EXECUTE FUNCTION fence_recovery_claim();
CREATE TRIGGER retain_lease_fence BEFORE UPDATE ON lease FOR EACH ROW WHEN
 ((NOT OLD.active AND NEW.active) OR (OLD.company_id,OLD.id,OLD.task_id,OLD.round_no,OLD.run_id,OLD.step_id,OLD.worker_id,OLD.epoch) IS DISTINCT FROM
 (NEW.company_id,NEW.id,NEW.task_id,NEW.round_no,NEW.run_id,NEW.step_id,NEW.worker_id,NEW.epoch)) EXECUTE FUNCTION reject_evidence_change();
ALTER TABLE run_successor ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_successor FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON run_successor USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);
ALTER TABLE lost_lease_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE lost_lease_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON lost_lease_decision USING (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid) WITH CHECK (company_id=NULLIF(current_setting('app.company_id',true),'')::uuid);

-- Run transition pairs from STATE_MACHINE.yaml, checked by check_task_paths.py.
CREATE FUNCTION validate_run_edge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (OLD.status,NEW.status) NOT IN (
   ('CREATED','ADMITTED'),
   ('ADMITTED','RUNNING'),
   ('RUNNING','WAITING'),
   ('RUNNING','CHECKPOINTED'),
   ('WAITING','CHECKPOINTED'),
   ('WAITING','RUNNING'),
   ('CHECKPOINTED','RUNNING'),
   ('RUNNING','SUCCEEDED'),
   ('CANCELLING','CANCELLED'),
   ('CREATED','CANCELLING'),
   ('CREATED','FAILED'),
   ('ADMITTED','CANCELLING'),
   ('ADMITTED','FAILED'),
   ('ADMITTED','LOST'),
   ('RUNNING','CANCELLING'),
   ('RUNNING','FAILED'),
   ('RUNNING','LOST'),
   ('WAITING','CANCELLING'),
   ('WAITING','FAILED'),
   ('WAITING','LOST'),
   ('CHECKPOINTED','CANCELLING'),
   ('CHECKPOINTED','FAILED'),
   ('CHECKPOINTED','LOST'),
   ('CREATED','LOST')) THEN
   RAISE EXCEPTION 'invalid Run transition % -> %', OLD.status,NEW.status USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER legal_run_edge BEFORE UPDATE OF status ON run FOR EACH ROW
 WHEN (OLD.status<>NEW.status) EXECUTE FUNCTION validate_run_edge();
-- DispatchAttempt transition pairs from STATE_MACHINE.yaml, checked by check_task_paths.py.
CREATE FUNCTION validate_dispatch_attempt_edge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (OLD.state,NEW.state) NOT IN (
   ('AUTHORIZED','HANDOFF_MARKED'),
   ('AUTHORIZED','NOT_SENT'),
   ('HANDOFF_MARKED','ACKNOWLEDGED'),
   ('HANDOFF_MARKED','UNKNOWN'),
   ('HANDOFF_MARKED','EFFECT_CONFIRMED'),
   ('HANDOFF_MARKED','NO_EFFECT'),
   ('ACKNOWLEDGED','UNKNOWN'),
   ('ACKNOWLEDGED','EFFECT_CONFIRMED'),
   ('ACKNOWLEDGED','NO_EFFECT'),
   ('UNKNOWN','EFFECT_CONFIRMED'),
   ('UNKNOWN','NO_EFFECT'),
   ('UNKNOWN','SUPERSEDED')) THEN
   RAISE EXCEPTION 'invalid DispatchAttempt transition % -> %', OLD.state,NEW.state USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER legal_dispatch_attempt_edge BEFORE UPDATE OF state ON dispatch_attempt FOR EACH ROW
 WHEN (OLD.state<>NEW.state) EXECUTE FUNCTION validate_dispatch_attempt_edge();
CREATE UNIQUE INDEX one_live_run_per_task ON run(company_id,task_id)
 WHERE status NOT IN ('LOST','SUCCEEDED','FAILED','CANCELLED');
CREATE TRIGGER immutable_run_identity BEFORE UPDATE ON run FOR EACH ROW WHEN
 ((OLD.company_id,OLD.id,OLD.task_id,OLD.principal_id,OLD.attempt_no,OLD.rework_no,OLD.manifest_ref) IS DISTINCT FROM
  (NEW.company_id,NEW.id,NEW.task_id,NEW.principal_id,NEW.attempt_no,NEW.rework_no,NEW.manifest_ref)) EXECUTE FUNCTION reject_evidence_change();
CREATE TRIGGER immutable_dispatch_identity BEFORE UPDATE ON dispatch_attempt FOR EACH ROW WHEN
 ((OLD.lease_id,OLD.reservation_id,OLD.provider_account,OLD.provider_key,OLD.stop_epoch) IS DISTINCT FROM
  (NEW.lease_id,NEW.reservation_id,NEW.provider_account,NEW.provider_key,NEW.stop_epoch) OR
  (OLD.handoff_at IS NOT NULL AND OLD.handoff_at IS DISTINCT FROM NEW.handoff_at)) EXECUTE FUNCTION reject_evidence_change();
CREATE FUNCTION execution_dispatch_guard() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF TG_OP='INSERT' AND NEW.state<>'AUTHORIZED' THEN RAISE EXCEPTION 'attempt starts authorized' USING ERRCODE='23514'; END IF;
 PERFORM 1 FROM company_guard g JOIN lease l ON l.company_id=g.company_id
 JOIN task t ON (t.company_id,t.id)=(l.company_id,l.task_id)
 JOIN run r ON (r.company_id,r.id)=(l.company_id,l.run_id)
 JOIN step s ON (s.company_id,s.id,s.epoch)=(l.company_id,l.step_id,l.epoch)
 JOIN action_intent a ON (a.company_id,a.step_id)=(s.company_id,s.id)
 JOIN reservation v ON (v.company_id,v.step_id)=(s.company_id,s.id)
 WHERE g.company_id=NEW.company_id AND NOT g.stopped AND g.stop_epoch=NEW.stop_epoch AND t.status='ACTIVE'
 AND r.status='RUNNING' AND s.status='RUNNING' AND a.id=NEW.action_id AND v.id=NEW.reservation_id
 AND l.id=NEW.lease_id AND l.active AND l.expires_at>clock_timestamp() FOR UPDATE OF g,t,r,s,l;
 IF NOT FOUND THEN RAISE EXCEPTION 'dispatch fenced' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER authorize_execution BEFORE INSERT ON dispatch_attempt FOR EACH ROW EXECUTE FUNCTION execution_dispatch_guard();
CREATE TRIGGER handoff_execution BEFORE UPDATE OF state ON dispatch_attempt FOR EACH ROW
 WHEN (NEW.state='HANDOFF_MARKED' AND OLD.state<>NEW.state) EXECUTE FUNCTION execution_dispatch_guard();
CREATE FUNCTION closed_attempts_for_retry() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM dispatch_attempt WHERE company_id=NEW.company_id AND action_id=NEW.id)
 OR EXISTS (SELECT FROM dispatch_attempt WHERE company_id=NEW.company_id AND action_id=NEW.id AND state NOT IN ('NOT_SENT','NO_EFFECT')) THEN
   RAISE EXCEPTION 'prior attempts not proven closed without effect' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER retry_closed_intent BEFORE UPDATE OF state ON action_intent FOR EACH ROW
 WHEN (OLD.state='DISPATCH_INTENT' AND NEW.state='RETRY_READY') EXECUTE FUNCTION closed_attempts_for_retry();

-- A wait on a single branch cannot park its runnable siblings.
CREATE FUNCTION check_run_quiescent() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF EXISTS (SELECT FROM step s WHERE (s.company_id,s.task_id,s.round_no)=(NEW.company_id,NEW.task_id,OLD.round_no)
   AND (s.status IN ('LEASED','RUNNING') OR (s.status IN ('READY','READY_TO_RESUME','RETRY_READY') AND NOT EXISTS (
     SELECT FROM step_dependency d JOIN step parent ON (parent.company_id,parent.id)=(d.company_id,d.depends_on)
     WHERE (d.company_id,d.step_id)=(s.company_id,s.id) AND parent.status<>'SUCCEEDED')))) THEN
   RAISE EXCEPTION 'runnable sibling prevents Run wait' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER no_runnable_sibling BEFORE UPDATE OF status ON run FOR EACH ROW
 WHEN (OLD.status<>NEW.status AND NEW.status IN ('WAITING','CHECKPOINTED')) EXECUTE FUNCTION check_run_quiescent();

ALTER TABLE company_guard ADD COLUMN release_inventory_ref text;
CREATE FUNCTION fence_stop_generation() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
BEGIN
 IF NEW.stop_epoch<>OLD.stop_epoch + (NEW.stopped<>OLD.stopped)::integer THEN
   RAISE EXCEPTION 'invalid stop generation' USING ERRCODE='23514'; END IF;
 IF OLD.stopped AND NOT NEW.stopped AND (nullif(btrim(NEW.release_inventory_ref),'') IS NULL
   OR NEW.release_inventory_ref IS NOT DISTINCT FROM OLD.release_inventory_ref
   OR EXISTS(SELECT FROM lease WHERE company_id=NEW.company_id AND active)
   OR EXISTS(SELECT FROM run WHERE company_id=NEW.company_id AND status NOT IN ('LOST','SUCCEEDED','FAILED','CANCELLED'))
   OR EXISTS(SELECT FROM dispatch_attempt WHERE company_id=NEW.company_id AND state IN ('AUTHORIZED','HANDOFF_MARKED'))) THEN
   RAISE EXCEPTION 'stop inventory incomplete' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stop_generation BEFORE UPDATE ON company_guard FOR EACH ROW EXECUTE FUNCTION fence_stop_generation();

-- Publish-direction grant is a specialized server-side policy, never a bearer token.
CREATE TABLE direction_grant (
 company_id uuid NOT NULL, id uuid NOT NULL, target_ref text NOT NULL, capability_ref text NOT NULL,
 policy_ref text NOT NULL, weekly_limit integer NOT NULL CHECK(weekly_limit>0), expires_at timestamptz NOT NULL,
 revoked boolean NOT NULL DEFAULT false, PRIMARY KEY(company_id,id),
 FOREIGN KEY(company_id) REFERENCES company(id));
CREATE FUNCTION lock_direction_policy() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR OLD.revoked OR NOT NEW.revoked OR (to_jsonb(NEW)-'revoked')<>(to_jsonb(OLD)-'revoked') THEN
 RAISE EXCEPTION 'replace policy with a new approved version' USING ERRCODE='23514'; END IF; RETURN NEW; END $$;
CREATE TRIGGER direction_policy_version BEFORE UPDATE OR DELETE ON direction_grant FOR EACH ROW EXECUTE FUNCTION lock_direction_policy();
ALTER TABLE approval ADD COLUMN direction_id uuid, ADD COLUMN issued_week date,
 ADD FOREIGN KEY(company_id,direction_id) REFERENCES direction_grant,
 ADD CHECK((direction_id IS NULL)=(issued_week IS NULL));
CREATE UNIQUE INDEX one_direction_ticket_per_action ON approval(company_id,action_id) WHERE direction_id IS NOT NULL;
CREATE FUNCTION check_direction_ticket() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE g direction_grant%ROWTYPE; a action_intent%ROWTYPE; week_start date; cutoff timestamptz;
BEGIN
 IF TG_OP='DELETE' THEN IF OLD.direction_id IS NOT NULL THEN RAISE EXCEPTION 'retain ticket' USING ERRCODE='23514'; END IF; RETURN OLD; END IF;
 IF TG_OP='UPDATE' AND (OLD.direction_id IS NOT NULL OR NEW.direction_id IS NOT NULL) THEN
 IF (to_jsonb(NEW)-'remaining'-'status'-'version') IS DISTINCT FROM (to_jsonb(OLD)-'remaining'-'status'-'version') OR NEW.remaining>OLD.remaining THEN RAISE EXCEPTION 'immutable ticket' USING ERRCODE='23514'; END IF; RETURN NEW; END IF;
 IF NEW.direction_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO STRICT g FROM direction_grant WHERE (company_id,id)=(NEW.company_id,NEW.direction_id) FOR UPDATE;
 SELECT * INTO STRICT a FROM action_intent WHERE (company_id,id)=(NEW.company_id,NEW.action_id);
 week_start:=date_trunc('week',clock_timestamp() AT TIME ZONE 'UTC')::date;
 cutoff:=(week_start+7)::timestamp AT TIME ZONE 'UTC';
 IF g.revoked OR NEW.status<>'ACTIVE' OR NEW.remaining<>1 OR NEW.scope_ref<>g.policy_ref OR NEW.params_hash<>a.params_hash OR
 (a.target_ref,a.capability_ref) IS DISTINCT FROM (g.target_ref,g.capability_ref) OR NEW.issued_week<>week_start OR
 NEW.expires_at<=clock_timestamp() OR NEW.expires_at>least(cutoff,g.expires_at) OR
 (SELECT count(*) FROM approval WHERE company_id=g.company_id AND direction_id=g.id AND issued_week=week_start)>=g.weekly_limit THEN
 RAISE EXCEPTION 'direction ticket not eligible' USING ERRCODE='23514'; END IF; RETURN NEW;
END $$;
CREATE TRIGGER direction_ticket_guard BEFORE INSERT OR UPDATE OR DELETE ON approval FOR EACH ROW EXECUTE FUNCTION check_direction_ticket();
CREATE FUNCTION check_direction_dispatch() RETURNS trigger LANGUAGE plpgsql SET search_path=opc,pg_catalog AS $$
DECLARE t approval%ROWTYPE; g direction_grant%ROWTYPE; BEGIN
 SELECT * INTO STRICT t FROM approval WHERE (company_id,id)=(NEW.company_id,NEW.approval_id);
 IF t.direction_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO STRICT g FROM direction_grant WHERE (company_id,id)=(NEW.company_id,t.direction_id) FOR UPDATE;
 IF (TG_OP='INSERT' AND EXISTS(SELECT FROM dispatch_attempt WHERE company_id=NEW.company_id AND approval_id=t.id)) OR g.revoked OR least(t.expires_at,g.expires_at)<=clock_timestamp() OR NOT EXISTS(SELECT FROM action_intent WHERE (company_id,id)=(NEW.company_id,NEW.action_id) AND params_hash=t.params_hash AND target_ref=g.target_ref AND capability_ref=g.capability_ref) THEN RAISE EXCEPTION 'direction authority invalid' USING ERRCODE='23514'; END IF;
 RETURN NEW; END $$;

CREATE TRIGGER direction_attempt BEFORE INSERT ON dispatch_attempt FOR EACH ROW EXECUTE FUNCTION check_direction_dispatch();
CREATE TRIGGER direction_handoff BEFORE UPDATE OF handoff_at ON dispatch_attempt FOR EACH ROW WHEN(OLD.handoff_at IS NULL AND NEW.handoff_at IS NOT NULL) EXECUTE FUNCTION check_direction_dispatch();
ALTER TABLE direction_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE direction_grant FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON direction_grant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid);

COMMIT;
-- Grants, provider-specific semantics, service validators and migration integration remain M0 implementation tasks.
