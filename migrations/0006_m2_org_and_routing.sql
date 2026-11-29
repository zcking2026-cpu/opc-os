-- OPC OS M2 (PK10 / G17): Organization metadata, Role Manifest Compiler (AGT-002),
-- Service Catalog, LCA Cross-Org Routing, Task Messages (11 frozen types),
-- Plan Revisions (redirect), and Two-Phase Handover (TRANSFER).
-- Strictly additive; every tenant table enables and FORCES Row-Level Security.
BEGIN;
SET LOCAL search_path = opc, pg_catalog;

-- 1. Organization governance metadata (extends opc.organization without mutating 0001 DDL)
CREATE TABLE org_metadata (
  company_id uuid NOT NULL REFERENCES company(id),
  org_id uuid NOT NULL,
  org_code text NOT NULL CHECK (btrim(org_code) <> ''),
  owner_principal_id uuid NOT NULL,
  mandate text NOT NULL CHECK (btrim(mandate) <> ''),
  policy_ref text NOT NULL DEFAULT 'policy:default:v1',
  budget_ref text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'RETIRED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, org_id),
  UNIQUE (company_id, org_code),
  FOREIGN KEY (company_id, org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES principal(company_id, id)
);

-- 2. Deterministic Role Manifest Compiler ledger (AGT-002 / M06 v1 preset roles)
CREATE TABLE role_manifest (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  role_ref text NOT NULL CHECK (btrim(role_ref) <> ''),
  version integer NOT NULL CHECK (version > 0),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  home_org_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  resolved_dependencies jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_operations jsonb NOT NULL DEFAULT '[]'::jsonb,
  model_profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  budget_cap_micro bigint NOT NULL CHECK (budget_cap_micro >= 0),
  grant_intersection jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('COMPILED', 'ACTIVE', 'DEPRECATED', 'RETIRED')),
  compiled_by uuid NOT NULL,
  compiled_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, role_ref, version),
  FOREIGN KEY (company_id, home_org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, compiled_by) REFERENCES principal(company_id, id)
);
CREATE FUNCTION protect_role_manifest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'immutable role_manifest history' USING ERRCODE = '23514';
  END IF;
  IF (OLD.company_id, OLD.id, OLD.role_ref, OLD.version, OLD.manifest_hash,
      OLD.home_org_id, OLD.principal_id, OLD.resolved_dependencies,
      OLD.allowed_operations, OLD.model_profile, OLD.budget_cap_micro, OLD.grant_intersection)
     IS DISTINCT FROM
     (NEW.company_id, NEW.id, NEW.role_ref, NEW.version, NEW.manifest_hash,
      NEW.home_org_id, NEW.principal_id, NEW.resolved_dependencies,
      NEW.allowed_operations, NEW.model_profile, NEW.budget_cap_micro, NEW.grant_intersection) THEN
    RAISE EXCEPTION 'immutable compiled manifest content' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_role_manifest BEFORE UPDATE OR DELETE ON role_manifest
FOR EACH ROW EXECUTE FUNCTION protect_role_manifest();

-- 3. Service Catalog (M03)
CREATE TABLE service_descriptor (
  company_id uuid NOT NULL REFERENCES company(id),
  service_id text NOT NULL CHECK (btrim(service_id) <> ''),
  version text NOT NULL CHECK (btrim(version) <> ''),
  owner_org_id uuid NOT NULL,
  owner_principal_id uuid NOT NULL,
  input_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  required_grants jsonb NOT NULL DEFAULT '[]'::jsonb,
  data_return_scope text NOT NULL DEFAULT 'requester_scope',
  cost_model jsonb NOT NULL DEFAULT '{}'::jsonb,
  sla_seconds integer NOT NULL DEFAULT 3600 CHECK (sla_seconds > 0),
  acceptance_ref text NOT NULL DEFAULT 'acceptance:service:v1',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DEPRECATED', 'DISABLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, service_id, version),
  FOREIGN KEY (company_id, owner_org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES principal(company_id, id)
);

-- 4. Cross-Organization REQUEST & LCA Route Ledger (G17-01..G17-04)
CREATE TABLE org_request (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  requesting_task_id uuid NOT NULL,
  request_key text NOT NULL CHECK (btrim(request_key) <> ''),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  source_org_id uuid NOT NULL,
  target_service_id text NOT NULL CHECK (btrim(target_service_id) <> ''),
  dependency_kind text NOT NULL CHECK (dependency_kind IN ('REQUIRED', 'OPTIONAL')),
  lca_org_id uuid,
  provider_org_id uuid,
  service_task_id uuid,
  return_to_principal_id uuid NOT NULL,
  org_version bigint NOT NULL DEFAULT 0,
  route_version integer NOT NULL DEFAULT 1 CHECK (route_version >= 1),
  route_path jsonb NOT NULL DEFAULT '[]'::jsonb,
  hop_count integer NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
  max_hops integer NOT NULL DEFAULT 8 CHECK (max_hops >= 1),
  status text NOT NULL CHECK (status IN ('ROUTED', 'DISPATCHED', 'MISSING_SERVICE', 'COMPLETED', 'REJECTED', 'STALE')),
  failure_reason text,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, requesting_task_id, request_key),
  FOREIGN KEY (company_id, requesting_task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, source_org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, lca_org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, provider_org_id) REFERENCES organization(company_id, id),
  FOREIGN KEY (company_id, service_task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, return_to_principal_id) REFERENCES principal(company_id, id)
);

-- 5. Canonical 11-Type Task Message Ledger (SR-01 frozen 11 message types)
CREATE TABLE task_message (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  message_type text NOT NULL CHECK (message_type IN (
    'DELEGATE', 'TRANSFER', 'REQUEST', 'ESCALATE', 'RESOURCE', 'RECRUIT',
    'APPROVAL', 'PROPOSAL', 'RESULT', 'EVENT', 'CANCEL'
  )),
  task_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  idem_key text NOT NULL CHECK (btrim(idem_key) <> ''),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, sender_id, message_type, idem_key),
  FOREIGN KEY (company_id, task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, sender_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, recipient_id) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_task_message BEFORE UPDATE OR DELETE ON task_message
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 6. Plan Revision / Redirect Ledger (G17-05 / ENG-009)
CREATE TABLE plan_revision (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  old_task_id uuid NOT NULL,
  new_task_id uuid NOT NULL,
  old_goal_ref text NOT NULL,
  new_goal_ref text NOT NULL,
  old_plan_ref text NOT NULL,
  new_plan_ref text NOT NULL,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  reusable_artifacts jsonb NOT NULL DEFAULT '[]'::jsonb,
  approved_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, old_task_id),
  FOREIGN KEY (company_id, old_task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, new_task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, approved_by) REFERENCES principal(company_id, id),
  CHECK (old_task_id <> new_task_id)
);
CREATE TRIGGER immutable_plan_revision BEFORE UPDATE OR DELETE ON plan_revision
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 7. Two-Phase Accountability Handover / TRANSFER Ledger (G17-07 / ENG-012)
CREATE TABLE task_transfer (
  company_id uuid NOT NULL REFERENCES company(id),
  transfer_id uuid NOT NULL,
  task_id uuid NOT NULL,
  from_owner_id uuid NOT NULL,
  to_owner_id uuid NOT NULL,
  expected_task_version bigint NOT NULL CHECK (expected_task_version >= 0),
  commitments jsonb NOT NULL DEFAULT '[]'::jsonb,
  unresolved_facts jsonb NOT NULL DEFAULT '[]'::jsonb,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  expires_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('PROPOSED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'SUPERSEDED')),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, transfer_id),
  FOREIGN KEY (company_id, task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, from_owner_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, to_owner_id) REFERENCES principal(company_id, id),
  CHECK (from_owner_id <> to_owner_id)
);

-- Enable & FORCE RLS on ALL M2 tenant tables!
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'org_metadata',
    'role_manifest',
    'service_descriptor',
    'org_request',
    'task_message',
    'plan_revision',
    'task_transfer'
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
