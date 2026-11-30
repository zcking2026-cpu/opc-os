-- OPC OS Phase 2 (M2) Recursive Organization, LCA Routing, Mailbox/Handoff & Dynamic HR PostgreSQL 16 Schema
-- Depends on:
--   * migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
--   * migrations/0001_m1_kernel.sql (M1 kernel tables)
-- Notes:
--   * Every persisted domain table carries company_id uuid NOT NULL with composite tenant-scoped FKs.
--   * Phase 2 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values and counters use integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Phase 1 Hardening: Principal Lifecycle/Kind Guard & Step Result Verifier
-- ============================================================================

CREATE OR REPLACE FUNCTION opc.protect_quota_principal()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    RAISE EXCEPTION 'principal kind is immutable';
  END IF;

  IF OLD.agent_lifecycle = 'RETIRED' AND NEW.agent_lifecycle IS DISTINCT FROM 'RETIRED' THEN
    RAISE EXCEPTION 'retired agent cannot leave RETIRED lifecycle';
  END IF;

  IF OLD.agent_lifecycle = 'RETIRED' AND NEW.active = true THEN
    RAISE EXCEPTION 'retired agent cannot be reactivated';
  END IF;

  IF NEW.agent_lifecycle = 'RETIRED' AND NEW.active = true THEN
    RAISE EXCEPTION 'retired agent cannot remain active';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_principal_protect_quota ON opc.principal;
CREATE TRIGGER trg_principal_protect_quota
  BEFORE UPDATE ON opc.principal
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_quota_principal();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'step_result'
      AND c.conname = 'chk_step_result_non_pending_verifier'
  ) THEN
    ALTER TABLE opc.step_result
      ADD CONSTRAINT chk_step_result_non_pending_verifier
      CHECK (verdict = 'PENDING' OR verifier_principal_id IS NOT NULL);
  END IF;
END
$$;

-- ============================================================================
-- 2. Additive Tenant Columns on opc.organization and opc.task
-- ============================================================================

ALTER TABLE opc.organization
  ADD COLUMN IF NOT EXISTS owner_principal_id uuid,
  ADD COLUMN IF NOT EXISTS mandate text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS policy_ref text,
  ADD COLUMN IF NOT EXISTS budget_envelope_id uuid,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT clock_timestamp();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'organization'
      AND c.conname = 'fk_organization_owner_principal'
  ) THEN
    ALTER TABLE opc.organization
      ADD CONSTRAINT fk_organization_owner_principal
      FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id);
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
      AND t.relname = 'organization'
      AND c.conname = 'fk_organization_budget_envelope'
  ) THEN
    ALTER TABLE opc.organization
      ADD CONSTRAINT fk_organization_budget_envelope
      FOREIGN KEY (company_id, budget_envelope_id) REFERENCES opc.envelope(company_id, id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_organization_company_status
  ON opc.organization (company_id, status);

CREATE INDEX IF NOT EXISTS idx_organization_company_owner
  ON opc.organization (company_id, owner_principal_id)
  WHERE owner_principal_id IS NOT NULL;

ALTER TABLE opc.task
  ADD COLUMN IF NOT EXISTS owner_principal_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'task'
      AND c.conname = 'fk_task_owner_principal'
  ) THEN
    ALTER TABLE opc.task
      ADD CONSTRAINT fk_task_owner_principal
      FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id);
  END IF;
END
$$;

UPDATE opc.task
SET owner_principal_id = created_by_principal_id
WHERE owner_principal_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_task_company_owner
  ON opc.task (company_id, owner_principal_id)
  WHERE owner_principal_id IS NOT NULL;

-- ============================================================================
-- 3. Organization Matrix Membership & Service Directory
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.project_membership (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  role text NOT NULL CHECK (length(btrim(role)) > 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_membership_active
  ON opc.project_membership (company_id, task_id, principal_id, role)
  WHERE active;

CREATE INDEX IF NOT EXISTS idx_project_membership_company_principal
  ON opc.project_membership (company_id, principal_id)
  WHERE active;

CREATE TABLE IF NOT EXISTS opc.service_contract (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  capability_ref text NOT NULL CHECK (length(btrim(capability_ref)) > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  input_schema_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_schema_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  required_grants_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  data_return_scope_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  cost_model_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  acceptance_ref text,
  maintenance_owner_id uuid,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DEPRECATED', 'RETIRED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, capability_ref, version),
  FOREIGN KEY (company_id, org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, maintenance_owner_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_service_contract_company_org_status
  ON opc.service_contract (company_id, org_id, status);

CREATE INDEX IF NOT EXISTS idx_service_contract_company_cap_active
  ON opc.service_contract (company_id, capability_ref, version DESC)
  WHERE status = 'ACTIVE';

CREATE TABLE IF NOT EXISTS opc.direct_call_policy (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  source_org_id uuid NOT NULL,
  target_org_id uuid NOT NULL,
  capability_ref text NOT NULL CHECK (length(btrim(capability_ref)) > 0),
  policy_version integer NOT NULL DEFAULT 1 CHECK (policy_version >= 1),
  permit_scope text NOT NULL DEFAULT '*' CHECK (length(btrim(permit_scope)) > 0),
  max_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (max_cost_micro_usd >= 0),
  active boolean NOT NULL DEFAULT true,
  approved_by_principal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, source_org_id, target_org_id, capability_ref, policy_version),
  CHECK (source_org_id <> target_org_id),
  FOREIGN KEY (company_id, source_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, target_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, approved_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_direct_call_policy_active
  ON opc.direct_call_policy (company_id, source_org_id, target_org_id, capability_ref)
  WHERE active;

-- ============================================================================
-- 4. Goal/Plan Revisioning & Immutable Cross-Org LCA Routing
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.goal_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  version_num integer NOT NULL CHECK (version_num >= 1),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'REVIEWING', 'APPROVED', 'REJECTED', 'SUPERSEDED')
  ),
  proposer_principal_id uuid NOT NULL,
  reviewer_principal_id uuid,
  review_notes text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, task_id, version_num),
  CHECK (reviewer_principal_id IS NULL OR reviewer_principal_id <> proposer_principal_id),
  CHECK (status NOT IN ('APPROVED', 'REJECTED') OR reviewer_principal_id IS NOT NULL),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, proposer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_goal_version_company_task_status
  ON opc.goal_version (company_id, task_id, status, version_num DESC);

CREATE TABLE IF NOT EXISTS opc.plan_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  goal_version_id uuid,
  version_num integer NOT NULL CHECK (version_num >= 1),
  steps_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'VALIDATED', 'ACTIVE', 'REJECTED', 'SUPERSEDED')
  ),
  proposer_principal_id uuid NOT NULL,
  validator_principal_id uuid,
  validation_notes text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, task_id, version_num),
  CHECK (validator_principal_id IS NULL OR validator_principal_id <> proposer_principal_id),
  CHECK (status NOT IN ('VALIDATED', 'ACTIVE', 'REJECTED') OR validator_principal_id IS NOT NULL),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, goal_version_id) REFERENCES opc.goal_version(company_id, id),
  FOREIGN KEY (company_id, proposer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, validator_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_plan_version_one_active
  ON opc.plan_version (company_id, task_id)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_plan_version_company_task_status
  ON opc.plan_version (company_id, task_id, status, version_num DESC);

CREATE TABLE IF NOT EXISTS opc.org_route_record (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  route_version integer NOT NULL DEFAULT 1 CHECK (route_version >= 1),
  source_org_id uuid NOT NULL,
  source_principal_id uuid NOT NULL,
  target_org_id uuid,
  service_contract_id uuid,
  lca_org_id uuid,
  return_to_org_id uuid NOT NULL,
  return_to_principal_id uuid NOT NULL,
  route_hops_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  data_return_scope_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  purpose text NOT NULL CHECK (length(btrim(purpose)) > 0),
  hop_count integer NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
  max_hops integer NOT NULL DEFAULT 16 CHECK (max_hops >= 0),
  depth integer NOT NULL DEFAULT 0 CHECK (depth >= 0),
  max_depth integer NOT NULL DEFAULT 16 CHECK (max_depth >= 0),
  direct_call_used boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'ROUTED' CHECK (
    status IN ('ROUTED', 'RECOMPUTED', 'BLOCKED', 'RELEASED')
  ),
  org_tree_version_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, task_id, route_version),
  CHECK (hop_count <= max_hops AND depth <= max_depth),
  CHECK (status = 'BLOCKED' OR (target_org_id IS NOT NULL AND lca_org_id IS NOT NULL)),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, source_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, source_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, target_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, service_contract_id) REFERENCES opc.service_contract(company_id, id),
  FOREIGN KEY (company_id, lca_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, return_to_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, return_to_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_org_route_record_company_task_ver
  ON opc.org_route_record (company_id, task_id, route_version DESC);

CREATE INDEX IF NOT EXISTS idx_org_route_record_company_status
  ON opc.org_route_record (company_id, status, created_at DESC);

DROP TRIGGER IF EXISTS trg_org_route_record_immutable ON opc.org_route_record;
CREATE TRIGGER trg_org_route_record_immutable
  BEFORE UPDATE OR DELETE ON opc.org_route_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 5. Persistent Mailbox, Two-Party Handoff & Shared Consumer Subscriptions
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.agent_message (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  sender_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  task_id uuid,
  message_type text NOT NULL CHECK (
    message_type IN (
      'DELEGATE',
      'TRANSFER',
      'REQUEST',
      'ESCALATE',
      'RESOURCE',
      'RECRUIT',
      'APPROVAL',
      'PROPOSAL',
      'RESULT',
      'EVENT',
      'CANCEL'
    )
  ),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) > 0),
  correlation_id text,
  causation_id uuid,
  route_ref text,
  route_version integer NOT NULL DEFAULT 0 CHECK (route_version >= 0),
  scope_ref text,
  payload_ref text,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  UNIQUE (company_id, id),
  UNIQUE (company_id, sender_id, idempotency_key),
  UNIQUE (company_id, id, recipient_id),
  CHECK (expires_at > created_at),
  CHECK (causation_id IS NULL OR causation_id <> id),
  FOREIGN KEY (company_id, sender_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, recipient_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, causation_id) REFERENCES opc.agent_message(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_agent_message_company_recipient_created
  ON opc.agent_message (company_id, recipient_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_message_company_task
  ON opc.agent_message (company_id, task_id, created_at DESC)
  WHERE task_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_agent_message_immutable ON opc.agent_message;
CREATE TRIGGER trg_agent_message_immutable
  BEFORE UPDATE OR DELETE ON opc.agent_message
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.mailbox_receipt (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  message_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (
    state IN ('PENDING', 'ACKNOWLEDGED', 'PROCESSED', 'REJECTED', 'EXPIRED')
  ),
  result_ref text,
  downstream_command_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acknowledged_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, message_id, recipient_id),
  CHECK (
    state NOT IN ('PROCESSED', 'REJECTED', 'EXPIRED')
    OR (result_ref IS NOT NULL AND length(btrim(result_ref)) > 0)
  ),
  FOREIGN KEY (company_id, message_id, recipient_id)
    REFERENCES opc.agent_message(company_id, id, recipient_id),
  FOREIGN KEY (company_id, recipient_id)
    REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_mailbox_receipt_company_recipient_state
  ON opc.mailbox_receipt (company_id, recipient_id, state, created_at ASC);

CREATE TABLE IF NOT EXISTS opc.handoff_record (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  old_owner_id uuid NOT NULL,
  new_owner_id uuid NOT NULL,
  task_version bigint NOT NULL CHECK (task_version >= 1),
  plan_ref text,
  package_ref text NOT NULL CHECK (length(btrim(package_ref)) > 0),
  package_hash text NOT NULL CHECK (package_hash ~ '^[0-9a-f]{64}$'),
  acceptance_ref text,
  state text NOT NULL DEFAULT 'PROPOSED' CHECK (
    state IN ('PROPOSED', 'ACCEPTED', 'TRANSFERRED', 'REJECTED', 'EXPIRED')
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (old_owner_id <> new_owner_id),
  CHECK (expires_at > created_at),
  CHECK (
    state NOT IN ('ACCEPTED', 'TRANSFERRED')
    OR (acceptance_ref IS NOT NULL AND length(btrim(acceptance_ref)) > 0)
  ),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, old_owner_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, new_owner_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_handoff_one_open
  ON opc.handoff_record (company_id, task_id)
  WHERE state IN ('PROPOSED', 'ACCEPTED');

CREATE INDEX IF NOT EXISTS idx_handoff_record_company_state_expiry
  ON opc.handoff_record (company_id, state, expires_at);

CREATE INDEX IF NOT EXISTS idx_handoff_record_company_owners
  ON opc.handoff_record (company_id, old_owner_id, new_owner_id)
  WHERE state IN ('PROPOSED', 'ACCEPTED');

CREATE TABLE IF NOT EXISTS opc.consumer_subscription (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  producer_task_id uuid NOT NULL,
  consumer_task_id uuid NOT NULL,
  consumer_org_id uuid,
  consumer_principal_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE', 'DETACHED', 'SATISFIED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (producer_task_id <> consumer_task_id),
  FOREIGN KEY (company_id, producer_task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, consumer_task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, consumer_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, consumer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_consumer_subscription_active
  ON opc.consumer_subscription (company_id, producer_task_id, consumer_task_id)
  WHERE state = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_consumer_subscription_producer_active
  ON opc.consumer_subscription (company_id, producer_task_id)
  WHERE state = 'ACTIVE';

-- ============================================================================
-- 6. Dynamic HR: Blueprints, Compiled Manifests & Instance Bindings
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.agent_blueprint_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  blueprint_key text NOT NULL CHECK (length(btrim(blueprint_key)) > 0),
  version_num integer NOT NULL DEFAULT 1 CHECK (version_num >= 1),
  home_org_id uuid NOT NULL,
  role_ref text NOT NULL CHECK (length(btrim(role_ref)) > 0),
  mission_ref text NOT NULL CHECK (length(btrim(mission_ref)) > 0),
  spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  touched_domains_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  protected_domain_flags_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL DEFAULT 'DRAFT' CHECK (
    state IN ('DRAFT', 'REVIEWING', 'APPROVED', 'REJECTED', 'DEPRECATED')
  ),
  state_version bigint NOT NULL DEFAULT 1 CHECK (state_version >= 1),
  author_principal_id uuid NOT NULL,
  reviewer_principal_id uuid,
  review_notes text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, blueprint_key, version_num),
  CHECK (reviewer_principal_id IS NULL OR reviewer_principal_id <> author_principal_id),
  CHECK (state NOT IN ('APPROVED', 'REJECTED') OR reviewer_principal_id IS NOT NULL),
  FOREIGN KEY (company_id, home_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, author_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_agent_blueprint_version_company_key
  ON opc.agent_blueprint_version (company_id, blueprint_key, version_num DESC);

CREATE INDEX IF NOT EXISTS idx_agent_blueprint_version_company_state
  ON opc.agent_blueprint_version (company_id, state);

CREATE TABLE IF NOT EXISTS opc.agent_manifest_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  blueprint_version_id uuid NOT NULL,
  manifest_key text NOT NULL CHECK (length(btrim(manifest_key)) > 0),
  version_num integer NOT NULL DEFAULT 1 CHECK (version_num >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  compiled_spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  allowed_operations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  pinned_dependencies_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  required_grants_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  trial_budget_cap_micro_usd bigint NOT NULL DEFAULT 0 CHECK (trial_budget_cap_micro_usd >= 0),
  state text NOT NULL DEFAULT 'COMPILED' CHECK (
    state IN (
      'COMPILED',
      'EVALUATING',
      'TRIAL',
      'ACTIVE',
      'DEPRECATED',
      'RETIRED',
      'REJECTED',
      'REVOKED'
    )
  ),
  state_version bigint NOT NULL DEFAULT 1 CHECK (state_version >= 1),
  author_principal_id uuid NOT NULL,
  compiler_principal_id uuid NOT NULL,
  evaluator_principal_id uuid,
  evaluation_rubric_ref text,
  evaluation_summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  release_approver_principal_id uuid,
  revoker_principal_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, manifest_key, version_num),
  CHECK (
    evaluator_principal_id IS NULL
    OR (
      evaluator_principal_id <> compiler_principal_id
      AND evaluator_principal_id <> author_principal_id
    )
  ),
  CHECK (
    release_approver_principal_id IS NULL
    OR (
      release_approver_principal_id <> compiler_principal_id
      AND release_approver_principal_id <> author_principal_id
      AND (
        evaluator_principal_id IS NULL
        OR release_approver_principal_id <> evaluator_principal_id
      )
    )
  ),
  CHECK (
    state NOT IN ('TRIAL', 'ACTIVE', 'DEPRECATED', 'RETIRED')
    OR evaluator_principal_id IS NOT NULL
  ),
  CHECK (
    state NOT IN ('ACTIVE', 'DEPRECATED', 'RETIRED')
    OR release_approver_principal_id IS NOT NULL
  ),
  FOREIGN KEY (company_id, blueprint_version_id)
    REFERENCES opc.agent_blueprint_version(company_id, id),
  FOREIGN KEY (company_id, author_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, compiler_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, evaluator_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, release_approver_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, revoker_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_agent_manifest_version_company_key
  ON opc.agent_manifest_version (company_id, manifest_key, version_num DESC);

CREATE INDEX IF NOT EXISTS idx_agent_manifest_version_company_blueprint
  ON opc.agent_manifest_version (company_id, blueprint_version_id);

CREATE INDEX IF NOT EXISTS idx_agent_manifest_version_company_state
  ON opc.agent_manifest_version (company_id, state);

CREATE TABLE IF NOT EXISTS opc.agent_instance_binding (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL,
  manifest_version_id uuid NOT NULL,
  trial_envelope_id uuid,
  bound_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, manifest_version_id)
    REFERENCES opc.agent_manifest_version(company_id, id),
  FOREIGN KEY (company_id, trial_envelope_id) REFERENCES opc.envelope(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_instance_binding_active
  ON opc.agent_instance_binding (company_id, principal_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_agent_instance_binding_manifest_active
  ON opc.agent_instance_binding (company_id, manifest_version_id)
  WHERE revoked_at IS NULL;
