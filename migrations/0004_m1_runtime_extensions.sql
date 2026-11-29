-- OPC OS M1 Operational Runtime Extensions (strictly additive on top of 0001-0003).
-- All tenant tables enable and FORCE Row-Level Security using app.company_id.
BEGIN;
SET LOCAL search_path = opc, pg_catalog;

-- Add micro-CNY alongside micro-USD / micro-EUR / token / request / gpu-second
INSERT INTO billing_unit (unit, currency, decimal_places)
VALUES ('micro-CNY', 'CNY', 6)
ON CONFLICT (unit) DO NOTHING;

-- 1. Authentication token table (server-side lookup; company_id derived from token, never payload).
-- Deliberately NOT tenant-RLS-gated on lookup because authentication resolves company_id BEFORE
-- app.company_id is set; exposed only through a SECURITY DEFINER helper function to opc_app_role.
CREATE TABLE auth_token (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  company_id uuid NOT NULL REFERENCES company(id),
  principal_id uuid NOT NULL,
  label text NOT NULL DEFAULT 'default',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id, id)
);
CREATE INDEX auth_token_principal_idx ON auth_token(company_id, principal_id);

CREATE FUNCTION resolve_auth_token(p_token_hash text)
RETURNS TABLE (
  company_id uuid,
  principal_id uuid,
  org_id uuid,
  kind text,
  active boolean
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = opc, pg_catalog
AS $$
  SELECT t.company_id, p.id, p.org_id, p.kind, p.active
  FROM opc.auth_token t
  JOIN opc.principal p ON (p.company_id, p.id) = (t.company_id, t.principal_id)
  WHERE t.token_hash = p_token_hash
    AND t.revoked_at IS NULL
    AND t.expires_at > clock_timestamp();
$$;
REVOKE ALL ON TABLE auth_token FROM PUBLIC;
REVOKE ALL ON FUNCTION resolve_auth_token(text) FROM PUBLIC;

-- 2. Fine-grained principal permissions (M1 RBAC + M27/M33 controls).
CREATE TABLE principal_permission (
  company_id uuid NOT NULL REFERENCES company(id),
  principal_id uuid NOT NULL,
  permission text NOT NULL CHECK (btrim(permission) <> ''),
  granted_by uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (company_id, principal_id, permission),
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, granted_by) REFERENCES principal(company_id, id)
);

-- 3. Immutable company constitution & M0 configuration metadata (M30 no-model bootstrap).
CREATE TABLE company_constitution (
  company_id uuid NOT NULL REFERENCES company(id),
  version integer NOT NULL CHECK (version > 0),
  founder_id uuid NOT NULL,
  parent_overage_policy text NOT NULL DEFAULT 'SINGLE_LAYER_ONLY'
    CHECK (parent_overage_policy IN ('SINGLE_LAYER_ONLY', 'PARENT_HARD_CAP', 'CHILD_INDEPENDENT')),
  default_currency_unit text NOT NULL DEFAULT 'micro-USD' REFERENCES billing_unit(unit),
  weekly_founder_minutes_cap integer CHECK (weekly_founder_minutes_cap IS NULL OR weekly_founder_minutes_cap > 0),
  policy_doc jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, version),
  FOREIGN KEY (company_id, founder_id) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_constitution BEFORE UPDATE OR DELETE ON company_constitution
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 4. Task contract, acceptance & submission registry (TASK_ADMISSION_AND_ACCEPTANCE.md + M33 independence).
CREATE TABLE task_contract_registry (
  company_id uuid NOT NULL REFERENCES company(id),
  contract_ref text NOT NULL CHECK (btrim(contract_ref) <> ''),
  goal_ref text NOT NULL CHECK (btrim(goal_ref) <> ''),
  plan_ref text NOT NULL CHECK (btrim(plan_ref) <> ''),
  verifier_id uuid NOT NULL,
  executor_model text NOT NULL DEFAULT 'deterministic-t0',
  executor_provider text NOT NULL DEFAULT 'local-t0',
  verifier_model text NOT NULL DEFAULT 'verifier-stub-v1',
  verifier_provider text NOT NULL DEFAULT 'local-verifier',
  acceptance_criteria jsonb NOT NULL DEFAULT '{}'::jsonb,
  prohibited_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  max_rework_rounds integer NOT NULL DEFAULT 3 CHECK (max_rework_rounds >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, contract_ref),
  FOREIGN KEY (company_id, verifier_id) REFERENCES principal(company_id, id)
);

CREATE TABLE task_submission (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  task_id uuid NOT NULL,
  round_no integer NOT NULL CHECK (round_no >= 0),
  submitter_id uuid NOT NULL,
  goal_ref text NOT NULL,
  plan_ref text NOT NULL,
  task_version bigint NOT NULL CHECK (task_version >= 0),
  artifact_id uuid NOT NULL,
  artifact_hash text NOT NULL CHECK (artifact_hash ~ '^[0-9a-f]{64}$'),
  evidence_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  unresolved_items jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'ARCHIVED')),
  decision_ref text,
  verifier_id uuid,
  submitted_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, submitter_id) REFERENCES principal(company_id, id),
  FOREIGN KEY (company_id, artifact_id) REFERENCES artifact_version(company_id, id),
  FOREIGN KEY (company_id, verifier_id) REFERENCES principal(company_id, id)
);

-- 5. Authoritative Data Sources for DataReleaseGate (G16 / DATA_RELEASE_PROTOCOL.md).
CREATE TABLE source_authority (
  company_id uuid NOT NULL REFERENCES company(id),
  source_id text NOT NULL CHECK (btrim(source_id) <> ''),
  source_version text NOT NULL CHECK (btrim(source_version) <> ''),
  source_hash text NOT NULL CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  rights_ref text NOT NULL CHECK (btrim(rights_ref) <> ''),
  rights_generation bigint NOT NULL DEFAULT 1 CHECK (rights_generation >= 0),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  allowed_purposes jsonb NOT NULL DEFAULT '["execution","verification","read"]'::jsonb,
  allowed_regions jsonb NOT NULL DEFAULT '["local","cn","us","eu"]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, source_id, source_version)
);

CREATE TABLE data_release_audit (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  principal_id uuid NOT NULL,
  recipient text NOT NULL,
  purpose text NOT NULL,
  region text NOT NULL,
  artifact_id uuid,
  decision text NOT NULL CHECK (decision IN ('ALLOW', 'DENY')),
  reason_code text NOT NULL,
  checked_generations jsonb NOT NULL DEFAULT '{}'::jsonb,
  bytes_released bigint NOT NULL DEFAULT 0 CHECK (bytes_released >= 0),
  evidence_ref text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_release_audit BEFORE UPDATE OR DELETE ON data_release_audit
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 6. Trusted staging object registry (supports SealStagedArtifact).
CREATE TABLE staged_object (
  company_id uuid NOT NULL REFERENCES company(id),
  storage_ref text NOT NULL CHECK (btrim(storage_ref) <> ''),
  task_id uuid NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  byte_size bigint NOT NULL CHECK (byte_size >= 0),
  rights_ref text NOT NULL CHECK (btrim(rights_ref) <> ''),
  classification text NOT NULL CHECK (btrim(classification) <> ''),
  parents jsonb NOT NULL DEFAULT '[]'::jsonb,
  direct_sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  ingestion_evidence_ref text NOT NULL CHECK (btrim(ingestion_evidence_ref) <> ''),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, storage_ref),
  FOREIGN KEY (company_id, task_id) REFERENCES task(company_id, id),
  FOREIGN KEY (company_id, created_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_staged_object BEFORE UPDATE OR DELETE ON staged_object
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 7. Capability Registry & Versioned Official Model Pricing Catalog.
CREATE TABLE capability_registry (
  company_id uuid NOT NULL REFERENCES company(id),
  capability_ref text NOT NULL CHECK (btrim(capability_ref) <> ''),
  version text NOT NULL CHECK (btrim(version) <> ''),
  kind text NOT NULL CHECK (kind IN ('model', 'mcp_tool', 't0_program', 'runtime', 'skill', 'workflow')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('CANDIDATE', 'EVALUATING', 'TRIAL', 'CANARY', 'ACTIVE', 'DEPRECATED', 'QUARANTINED', 'RETIRED')),
  input_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, capability_ref, version)
);

CREATE TABLE model_price_catalog (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  provider text NOT NULL CHECK (btrim(provider) <> ''),
  model_name text NOT NULL CHECK (btrim(model_name) <> ''),
  price_version integer NOT NULL CHECK (price_version > 0),
  unit text NOT NULL REFERENCES billing_unit(unit),
  -- Exact integer micro-units per 1,000,000 tokens (e.g. $2.50/1M -> 2_500_000 micro-USD per 1M tokens)
  input_per_million_micro bigint NOT NULL CHECK (input_per_million_micro >= 0),
  output_per_million_micro bigint NOT NULL CHECK (output_per_million_micro >= 0),
  cached_input_per_million_micro bigint NOT NULL DEFAULT 0 CHECK (cached_input_per_million_micro >= 0),
  reasoning_per_million_micro bigint NOT NULL DEFAULT 0 CHECK (reasoning_per_million_micro >= 0),
  effective_from timestamptz NOT NULL DEFAULT now(),
  approved_by uuid NOT NULL,
  source_ref text NOT NULL DEFAULT 'official-pricing',
  PRIMARY KEY (company_id, id),
  UNIQUE (company_id, provider, model_name, price_version),
  FOREIGN KEY (company_id, approved_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_price_catalog BEFORE UPDATE OR DELETE ON model_price_catalog
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 8. Static Execution Profile Registry (PK03 / PK08 / G14-G15).
CREATE TABLE execution_profile (
  company_id uuid NOT NULL REFERENCES company(id),
  profile_id text NOT NULL CHECK (btrim(profile_id) <> ''),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  tier text NOT NULL CHECK (tier IN ('T0', 'T1', 'T2', 'T3', 'T4', 'T5')),
  task_family text NOT NULL,
  agent_role text NOT NULL,
  model_ref text NOT NULL,
  provider text NOT NULL,
  capability_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  c_score double precision NOT NULL CHECK (c_score BETWEEN 0 AND 100),
  m_score double precision NOT NULL CHECK (m_score BETWEEN 0 AND 100),
  t_score double precision NOT NULL CHECK (t_score BETWEEN 0 AND 100),
  a_score double precision NOT NULL CHECK (a_score BETWEEN 0 AND 100),
  expected_cost_micro bigint NOT NULL CHECK (expected_cost_micro >= 0),
  unit text NOT NULL REFERENCES billing_unit(unit),
  trials integer NOT NULL DEFAULT 0 CHECK (trials >= 0),
  passes integer NOT NULL DEFAULT 0 CHECK (passes >= 0 AND passes <= trials),
  evidence_ref text,
  authorized_scope text NOT NULL DEFAULT 'default',
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (company_id, profile_id, version)
);

-- 9. Founder Attention Time Tracking (M27/M33 M1 subset) & Stop Inventory Records.
CREATE TABLE founder_attention_log (
  company_id uuid NOT NULL REFERENCES company(id),
  id uuid NOT NULL,
  founder_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('approval', 'review', 'escalation', 'intervention', 'audit')),
  target_ref text NOT NULL,
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL CHECK (ended_at >= started_at),
  duration_seconds integer GENERATED ALWAYS AS (EXTRACT(EPOCH FROM (ended_at - started_at))::integer) STORED,
  week_start date NOT NULL,
  notes text NOT NULL DEFAULT '',
  PRIMARY KEY (company_id, id),
  FOREIGN KEY (company_id, founder_id) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_attention_log BEFORE UPDATE OR DELETE ON founder_attention_log
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

CREATE TABLE stop_inventory (
  company_id uuid NOT NULL REFERENCES company(id),
  stop_epoch bigint NOT NULL CHECK (stop_epoch > 0),
  inventory_ref text NOT NULL CHECK (btrim(inventory_ref) <> ''),
  signed_by uuid NOT NULL,
  in_flight_actions jsonb NOT NULL DEFAULT '[]'::jsonb,
  unresolved_usage jsonb NOT NULL DEFAULT '[]'::jsonb,
  fenced_leases integer NOT NULL DEFAULT 0 CHECK (fenced_leases >= 0),
  signed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, stop_epoch),
  UNIQUE (company_id, inventory_ref),
  FOREIGN KEY (company_id, signed_by) REFERENCES principal(company_id, id)
);
CREATE TRIGGER immutable_stop_inventory BEFORE UPDATE OR DELETE ON stop_inventory
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 10. Opaque Result Store (supports GET /v1/results/{result_ref} & baseline page content).
CREATE TABLE result_record (
  company_id uuid NOT NULL REFERENCES company(id),
  result_ref text NOT NULL CHECK (btrim(result_ref) <> ''),
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  owner_principal_id uuid NOT NULL,
  required_permission text NOT NULL DEFAULT 'read.basic',
  scope_ref text NOT NULL DEFAULT 'company',
  current_version bigint NOT NULL DEFAULT 0,
  status text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, result_ref),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES principal(company_id, id)
);

CREATE TABLE baseline_page_content (
  company_id uuid NOT NULL REFERENCES company(id),
  page_ref text NOT NULL,
  content jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, page_ref)
);
CREATE TRIGGER immutable_baseline_page_content BEFORE UPDATE OR DELETE ON baseline_page_content
FOR EACH ROW EXECUTE FUNCTION reject_evidence_change();

-- 11. Subscription scope generation tracker (supports G12 409 rebase_required on grant/scope changes).
CREATE TABLE principal_scope_generation (
  company_id uuid NOT NULL REFERENCES company(id),
  principal_id uuid NOT NULL,
  scope_ref text NOT NULL,
  generation bigint NOT NULL DEFAULT 1 CHECK (generation >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, principal_id, scope_ref),
  FOREIGN KEY (company_id, principal_id) REFERENCES principal(company_id, id)
);

-- Enable & FORCE RLS on ALL new tenant tables!
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'principal_permission',
    'company_constitution',
    'task_contract_registry',
    'task_submission',
    'source_authority',
    'data_release_audit',
    'staged_object',
    'capability_registry',
    'model_price_catalog',
    'execution_profile',
    'founder_attention_log',
    'stop_inventory',
    'result_record',
    'baseline_page_content',
    'principal_scope_generation'
  ] LOOP
    EXECUTE format('ALTER TABLE opc.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE opc.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_scope ON opc.%I USING (company_id = NULLIF(current_setting(''app.company_id'', true), '''')::uuid) WITH CHECK (company_id = NULLIF(current_setting(''app.company_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
END $$;

-- Track applied migrations in public schema (managed by admin migrator role only)
CREATE TABLE IF NOT EXISTS public.opc_schema_migrations (
  version text PRIMARY KEY,
  checksum text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
