-- OPC OS Phase 1 (M1) Deterministic Kernel PostgreSQL 16 Schema
-- Depends on: migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
-- Notes:
--   * Every persisted domain table carries company_id UUID NOT NULL (opc.company.id IS the company ID).
--   * Phase 1 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values and counters use integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Tenancy, Company Guard, Organizations, Principals & Auth
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.company (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS opc.company_guard (
  company_id uuid PRIMARY KEY REFERENCES opc.company(id),
  stop_epoch bigint NOT NULL DEFAULT 0 CHECK (stop_epoch >= 0),
  recovery_epoch bigint NOT NULL DEFAULT 0 CHECK (recovery_epoch >= 0),
  stopped boolean NOT NULL DEFAULT false,
  event_seq bigint NOT NULL DEFAULT 0 CHECK (event_seq >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS opc.organization (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  parent_org_id uuid,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'RETIRED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (parent_org_id IS NULL OR parent_org_id <> id),
  FOREIGN KEY (company_id, parent_org_id) REFERENCES opc.organization(company_id, id)
);

-- Enforce a single root organization (parent_org_id IS NULL) per company.
CREATE UNIQUE INDEX IF NOT EXISTS uq_organization_company_root
  ON opc.organization (company_id)
  WHERE parent_org_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_organization_company_parent
  ON opc.organization (company_id, parent_org_id);

CREATE TABLE IF NOT EXISTS opc.principal (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  org_id uuid,
  kind text NOT NULL CHECK (kind IN ('human', 'agent', 'service')),
  name text NOT NULL,
  agent_lifecycle text,
  active boolean NOT NULL DEFAULT true,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, org_id) REFERENCES opc.organization(company_id, id),
  CHECK (
    (kind = 'agent' AND agent_lifecycle IS NOT NULL AND agent_lifecycle IN ('CREATED', 'ACTIVE', 'SUSPENDED', 'QUARANTINED', 'RETIRED'))
    OR
    (kind <> 'agent' AND agent_lifecycle IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_principal_company_kind
  ON opc.principal (company_id, kind, active);

CREATE INDEX IF NOT EXISTS idx_principal_company_agent_headcount
  ON opc.principal (company_id, agent_lifecycle)
  WHERE kind = 'agent';

CREATE TABLE IF NOT EXISTS opc.grant_record (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL,
  issuer_id uuid,
  permission text NOT NULL,
  scope_ref text,
  purpose text,
  expires_at timestamptz,
  revoked_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, issuer_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_grant_record_active_lookup
  ON opc.grant_record (company_id, principal_id, permission)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS opc.api_token (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  label text,
  revoked_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_api_token_company_principal
  ON opc.api_token (company_id, principal_id);

-- ============================================================================
-- 2. Control Plane Receipts, Audit Log, Outbox, Inbox & Event Subscriptions
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.command_receipt (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL,
  operation text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'SUCCEEDED' CHECK (status IN ('SUCCEEDED', 'ACCEPTED', 'FAILED')),
  result_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, principal_id, operation, idempotency_key),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id)
);

DROP TRIGGER IF EXISTS trg_command_receipt_immutable ON opc.command_receipt;
CREATE TRIGGER trg_command_receipt_immutable
  BEFORE UPDATE OR DELETE ON opc.command_receipt
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.audit_log (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid,
  operation text NOT NULL,
  target_type text NOT NULL,
  target_id text,
  command_receipt_id uuid,
  decision text NOT NULL DEFAULT 'ALLOW' CHECK (decision IN ('ALLOW', 'DENY')),
  reason text,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, command_receipt_id) REFERENCES opc.command_receipt(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_audit_log_company_created
  ON opc.audit_log (company_id, created_at);

CREATE INDEX IF NOT EXISTS idx_audit_log_company_target
  ON opc.audit_log (company_id, target_type, target_id);

DROP TRIGGER IF EXISTS trg_audit_log_immutable ON opc.audit_log;
CREATE TRIGGER trg_audit_log_immutable
  BEFORE UPDATE OR DELETE ON opc.audit_log
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.outbox_event (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  stream_sequence bigint NOT NULL CHECK (stream_sequence > 0),
  event_type text NOT NULL,
  correlation_key text,
  aggregate_type text NOT NULL DEFAULT 'company',
  aggregate_id text,
  causation_command_id uuid,
  actor_principal_id uuid,
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, stream_sequence),
  FOREIGN KEY (company_id, actor_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_outbox_event_wait_scan
  ON opc.outbox_event (company_id, event_type, correlation_key, stream_sequence);

DROP TRIGGER IF EXISTS trg_outbox_event_immutable ON opc.outbox_event;
CREATE TRIGGER trg_outbox_event_immutable
  BEFORE UPDATE OR DELETE ON opc.outbox_event
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.inbox_receipt (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  source text NOT NULL,
  external_event_id text NOT NULL,
  event_type text NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, source, external_event_id)
);

DROP TRIGGER IF EXISTS trg_inbox_receipt_immutable ON opc.inbox_receipt;
CREATE TRIGGER trg_inbox_receipt_immutable
  BEFORE UPDATE OR DELETE ON opc.inbox_receipt
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.event_subscription (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL,
  purpose text NOT NULL,
  scope_ref text NOT NULL DEFAULT '*',
  generation bigint NOT NULL DEFAULT 1 CHECK (generation >= 1),
  base_outbox_seq bigint NOT NULL DEFAULT 0 CHECK (base_outbox_seq >= 0),
  acked_seq bigint NOT NULL DEFAULT 0 CHECK (acked_seq >= base_outbox_seq),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ROTATED', 'REVOKED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_event_subscription_active
  ON opc.event_subscription (company_id, principal_id, purpose, scope_ref)
  WHERE status = 'ACTIVE';

-- ============================================================================
-- 3. Budget Accounts & Hierarchical Envelopes
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.budget_account (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  name text NOT NULL,
  currency text NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  total_cap bigint NOT NULL CHECK (total_cap >= 0),
  allocated bigint NOT NULL DEFAULT 0 CHECK (allocated >= 0),
  frozen boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (allocated <= total_cap)
);

CREATE TABLE IF NOT EXISTS opc.envelope (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL,
  parent_envelope_id uuid,
  owner_principal_id uuid,
  org_id uuid,
  label text,
  cap bigint NOT NULL CHECK (cap >= 0),
  free bigint NOT NULL CHECK (free >= 0),
  delegated bigint NOT NULL DEFAULT 0 CHECK (delegated >= 0),
  held bigint NOT NULL DEFAULT 0 CHECK (held >= 0),
  risk bigint NOT NULL DEFAULT 0 CHECK (risk >= 0),
  actual bigint NOT NULL DEFAULT 0 CHECK (actual >= 0),
  net_overspend bigint NOT NULL DEFAULT 0 CHECK (net_overspend >= 0),
  frozen boolean NOT NULL DEFAULT false,
  closed boolean NOT NULL DEFAULT false,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (parent_envelope_id IS NULL OR parent_envelope_id <> id),
  CHECK (cap = free + delegated + held + risk + actual),
  FOREIGN KEY (company_id, account_id) REFERENCES opc.budget_account(company_id, id),
  FOREIGN KEY (company_id, parent_envelope_id) REFERENCES opc.envelope(company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, org_id) REFERENCES opc.organization(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_envelope_company_account
  ON opc.envelope (company_id, account_id, parent_envelope_id);

-- ============================================================================
-- 4. Execution Engine: Task, Step, Run, Lease, Waits, Checkpoints & Artifacts
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.task (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  org_id uuid,
  created_by_principal_id uuid NOT NULL,
  title text NOT NULL,
  goal text NOT NULL DEFAULT '',
  acceptance_criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN (
      'DRAFT',
      'READY',
      'ACTIVE',
      'WAITING_APPROVAL',
      'BLOCKED',
      'VERIFYING',
      'STALE',
      'CANCELLING',
      'COMPLETED',
      'FAILED',
      'CANCELLED'
    )
  ),
  envelope_id uuid,
  priority integer NOT NULL DEFAULT 0,
  plan_version integer NOT NULL DEFAULT 1 CHECK (plan_version >= 1),
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, envelope_id) REFERENCES opc.envelope(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_task_company_status
  ON opc.task (company_id, status, priority DESC, created_at ASC);

CREATE TABLE IF NOT EXISTS opc.step (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_key text NOT NULL,
  title text NOT NULL DEFAULT '',
  execution_tier text NOT NULL DEFAULT 'T0' CHECK (
    execution_tier IN ('T0', 'T1', 'T2', 'T3', 'T4', 'T5')
  ),
  capability_ref text,
  input_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'READY' CHECK (
    status IN (
      'READY',
      'LEASED',
      'RUNNING',
      'WAITING',
      'READY_TO_RESUME',
      'RETRY_READY',
      'VERIFYING',
      'CANCELLING',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED',
      'LOST'
    )
  ),
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  max_retries integer NOT NULL DEFAULT 3 CHECK (max_retries >= 0),
  retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  assigned_principal_id uuid,
  envelope_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, task_id, step_key),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, assigned_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, envelope_id) REFERENCES opc.envelope(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_step_company_task_status
  ON opc.step (company_id, task_id, status);

CREATE TABLE IF NOT EXISTS opc.step_dependency (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  depends_on_step_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, step_id, depends_on_step_id),
  CHECK (step_id <> depends_on_step_id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, depends_on_step_id) REFERENCES opc.step(company_id, id)
);

CREATE TABLE IF NOT EXISTS opc.run (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid,
  worker_principal_id uuid,
  status text NOT NULL DEFAULT 'CREATED' CHECK (
    status IN (
      'CREATED',
      'ADMITTED',
      'RUNNING',
      'WAITING',
      'CHECKPOINTED',
      'CANCELLING',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED',
      'LOST'
    )
  ),
  attempt_no integer NOT NULL DEFAULT 1 CHECK (attempt_no >= 1),
  started_at timestamptz,
  ended_at timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, worker_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_run_company_task_status
  ON opc.run (company_id, task_id, status);

CREATE TABLE IF NOT EXISTS opc.lease (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NOT NULL,
  worker_principal_id uuid NOT NULL,
  epoch bigint NOT NULL CHECK (epoch >= 1),
  stop_epoch bigint NOT NULL CHECK (stop_epoch >= 0),
  recovery_epoch bigint NOT NULL CHECK (recovery_epoch >= 0),
  active boolean NOT NULL DEFAULT true,
  revoked boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL,
  last_heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, step_id, epoch),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, worker_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_lease_active_step
  ON opc.lease (company_id, step_id)
  WHERE active;

CREATE UNIQUE INDEX IF NOT EXISTS uq_lease_active_run
  ON opc.lease (company_id, run_id)
  WHERE active;

CREATE INDEX IF NOT EXISTS idx_lease_company_active_expiry
  ON opc.lease (company_id, expires_at)
  WHERE active;

CREATE TABLE IF NOT EXISTS opc.wait_anchor (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  step_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  anchor_sequence bigint NOT NULL CHECK (anchor_sequence >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, lease_id) REFERENCES opc.lease(company_id, id)
);

CREATE TABLE IF NOT EXISTS opc.wait_registration (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  anchor_id uuid NOT NULL,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NOT NULL,
  wait_kind text NOT NULL CHECK (wait_kind IN ('EVENT', 'TIMER')),
  match_event_type text,
  match_correlation_key text,
  anchor_sequence bigint NOT NULL CHECK (anchor_sequence >= 0),
  deadline_at timestamptz,
  state text NOT NULL DEFAULT 'PENDING' CHECK (
    state IN ('PENDING', 'CONSUMED', 'EXPIRED', 'CANCELLED')
  ),
  matched_event_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  UNIQUE (company_id, id),
  CHECK (
    (wait_kind = 'EVENT' AND match_event_type IS NOT NULL)
    OR
    (wait_kind = 'TIMER' AND deadline_at IS NOT NULL)
  ),
  FOREIGN KEY (company_id, anchor_id) REFERENCES opc.wait_anchor(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, matched_event_id) REFERENCES opc.outbox_event(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_wait_registration_pending_event
  ON opc.wait_registration (company_id, wait_kind, match_event_type, match_correlation_key)
  WHERE state = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_wait_registration_pending_timer
  ON opc.wait_registration (company_id, deadline_at)
  WHERE state = 'PENDING';

CREATE TABLE IF NOT EXISTS opc.artifact_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid,
  producer_principal_id uuid,
  logical_id text NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  storage_ref text NOT NULL,
  byte_length bigint NOT NULL CHECK (byte_length >= 0),
  media_type text NOT NULL DEFAULT 'application/octet-stream',
  verification_ref text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, task_id, logical_id, version),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE OR REPLACE FUNCTION opc.protect_artifact_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'immutable artifact_version cannot be deleted';
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.task_id IS DISTINCT FROM OLD.task_id
    OR NEW.step_id IS DISTINCT FROM OLD.step_id
    OR NEW.producer_principal_id IS DISTINCT FROM OLD.producer_principal_id
    OR NEW.logical_id IS DISTINCT FROM OLD.logical_id
    OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
    OR NEW.storage_ref IS DISTINCT FROM OLD.storage_ref
    OR NEW.byte_length IS DISTINCT FROM OLD.byte_length
    OR NEW.media_type IS DISTINCT FROM OLD.media_type
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR OLD.verification_ref IS NOT NULL
    OR NEW.verification_ref IS NULL THEN
    RAISE EXCEPTION 'immutable artifact_version content cannot be mutated';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_artifact_version_immutable ON opc.artifact_version;
CREATE TRIGGER trg_artifact_version_immutable
  BEFORE UPDATE OR DELETE ON opc.artifact_version
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_artifact_version();

CREATE TABLE IF NOT EXISTS opc.checkpoint (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  step_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  seq_no bigint NOT NULL CHECK (seq_no >= 1),
  payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  artifact_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, step_id, run_id, seq_no),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, lease_id) REFERENCES opc.lease(company_id, id),
  FOREIGN KEY (company_id, artifact_id) REFERENCES opc.artifact_version(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_checkpoint_company_step_latest
  ON opc.checkpoint (company_id, step_id, created_at DESC, seq_no DESC);

CREATE TABLE IF NOT EXISTS opc.step_result (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NOT NULL,
  lease_id uuid,
  producer_principal_id uuid NOT NULL,
  verifier_principal_id uuid,
  verdict text NOT NULL DEFAULT 'PENDING' CHECK (verdict IN ('PENDING', 'PASS', 'RETRY', 'FAIL')),
  output_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  artifact_id uuid,
  evidence_ref text,
  verification_notes text,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  verified_at timestamptz,
  UNIQUE (company_id, id),
  UNIQUE (company_id, step_id, run_id),
  CHECK (verifier_principal_id IS NULL OR verifier_principal_id <> producer_principal_id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, lease_id) REFERENCES opc.lease(company_id, id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, verifier_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, artifact_id) REFERENCES opc.artifact_version(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_step_result_company_step_verdict
  ON opc.step_result (company_id, step_id, verdict);

-- ============================================================================
-- 5. Quotas, Provider Limits & Request Concurrency Queue
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.agent_quota_policy (
  company_id uuid PRIMARY KEY REFERENCES opc.company(id),
  max_agents integer NOT NULL CHECK (max_agents >= 0),
  max_requests integer NOT NULL CHECK (max_requests >= 0),
  max_queued integer NOT NULL CHECK (max_queued >= 0),
  max_wait_ms bigint NOT NULL CHECK (max_wait_ms >= 0),
  next_queue_seq bigint NOT NULL DEFAULT 1 CHECK (next_queue_seq >= 1),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS opc.provider_account (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  provider_name text NOT NULL,
  account_fingerprint text NOT NULL UNIQUE,
  credential_ref text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'DISABLED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_provider_account_company_status
  ON opc.provider_account (company_id, status);

CREATE TABLE IF NOT EXISTS opc.provider_limit_rule (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  provider_account_id uuid NOT NULL,
  deployment_ref text,
  dimension text NOT NULL CHECK (dimension IN ('CONCURRENCY', 'RPM', 'TPM')),
  limit_value bigint NOT NULL CHECK (limit_value >= 0),
  window_ms bigint NOT NULL DEFAULT 0 CHECK (window_ms >= 0),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'RETIRED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (
    (dimension = 'CONCURRENCY' AND window_ms >= 0)
    OR
    (dimension IN ('RPM', 'TPM') AND window_ms > 0)
  ),
  FOREIGN KEY (company_id, provider_account_id) REFERENCES opc.provider_account(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_provider_limit_rule_lookup
  ON opc.provider_limit_rule (company_id, provider_account_id, status);

CREATE TABLE IF NOT EXISTS opc.agent_request_ticket (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL,
  task_id uuid,
  step_id uuid,
  run_id uuid,
  lease_id uuid,
  provider_account_id uuid,
  request_kind text NOT NULL,
  request_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (
    state IN (
      'QUEUED',
      'RESERVED',
      'HANDOFF_MARKED',
      'UNKNOWN',
      'RELEASED',
      'CANCELLED',
      'EXPIRED'
    )
  ),
  priority integer NOT NULL DEFAULT 0,
  queue_seq bigint NOT NULL CHECK (queue_seq >= 1),
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  request_deadline timestamptz NOT NULL,
  admitted_at timestamptz,
  dispatch_expires_at timestamptz,
  handoff_at timestamptz,
  ended_at timestamptz,
  evidence_ref text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (company_id, id),
  UNIQUE (company_id, queue_seq),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, lease_id) REFERENCES opc.lease(company_id, id),
  FOREIGN KEY (company_id, provider_account_id) REFERENCES opc.provider_account(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_agent_request_ticket_queue
  ON opc.agent_request_ticket (company_id, state, priority DESC, queue_seq ASC);

CREATE INDEX IF NOT EXISTS idx_agent_request_ticket_provider_occupied
  ON opc.agent_request_ticket (company_id, provider_account_id, state)
  WHERE state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN');

CREATE TABLE IF NOT EXISTS opc.provider_ticket_binding (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  ticket_id uuid NOT NULL,
  provider_account_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  rule_version bigint NOT NULL CHECK (rule_version >= 1),
  reserved_units bigint NOT NULL CHECK (reserved_units >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, ticket_id, rule_id),
  FOREIGN KEY (company_id, ticket_id) REFERENCES opc.agent_request_ticket(company_id, id),
  FOREIGN KEY (company_id, provider_account_id) REFERENCES opc.provider_account(company_id, id),
  FOREIGN KEY (company_id, rule_id) REFERENCES opc.provider_limit_rule(company_id, id)
);

-- ============================================================================
-- 6. Reservations & Immutable Usage Ledger
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.reservation (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  envelope_id uuid NOT NULL,
  principal_id uuid,
  task_id uuid,
  step_id uuid,
  original_amount bigint NOT NULL CHECK (original_amount >= 0),
  held bigint NOT NULL CHECK (held >= 0),
  risk bigint NOT NULL DEFAULT 0 CHECK (risk >= 0),
  settled_amount bigint NOT NULL DEFAULT 0 CHECK (settled_amount >= 0),
  released_amount bigint NOT NULL DEFAULT 0 CHECK (released_amount >= 0),
  status text NOT NULL DEFAULT 'HELD' CHECK (status IN ('HELD', 'AT_RISK', 'SETTLED', 'RELEASED')),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (held + risk <= original_amount),
  FOREIGN KEY (company_id, envelope_id) REFERENCES opc.envelope(company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_reservation_company_envelope_status
  ON opc.reservation (company_id, envelope_id, status);

CREATE TABLE IF NOT EXISTS opc.usage_entry (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  envelope_id uuid NOT NULL,
  reservation_id uuid,
  provider_account text NOT NULL,
  bill_line text NOT NULL,
  amount bigint NOT NULL,
  correction_of uuid,
  input_tokens bigint CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens bigint CHECK (output_tokens IS NULL OR output_tokens >= 0),
  model_name text,
  task_id uuid,
  step_id uuid,
  principal_id uuid,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, provider_account, bill_line),
  CHECK (amount >= 0 OR correction_of IS NOT NULL),
  CHECK (correction_of IS NULL OR correction_of <> id),
  FOREIGN KEY (company_id, envelope_id) REFERENCES opc.envelope(company_id, id),
  FOREIGN KEY (company_id, reservation_id) REFERENCES opc.reservation(company_id, id),
  FOREIGN KEY (company_id, correction_of) REFERENCES opc.usage_entry(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id)
);

DROP TRIGGER IF EXISTS trg_usage_entry_immutable ON opc.usage_entry;
CREATE TRIGGER trg_usage_entry_immutable
  BEFORE UPDATE OR DELETE ON opc.usage_entry
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 7. External Action Linearization, Approvals, Dispatches & Reconciliations
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.action_intent (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NOT NULL,
  requester_principal_id uuid NOT NULL,
  capability_ref text NOT NULL,
  business_key text NOT NULL,
  params_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  params_hash text NOT NULL CHECK (params_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'PREPARED' CHECK (
    status IN (
      'PROPOSED',
      'PREPARED',
      'AUTHORIZED',
      'DISPATCH_INTENT',
      'DISPATCHED',
      'UNKNOWN',
      'RETRY_READY',
      'MANUAL_REVIEW',
      'SUCCEEDED',
      'FAILED',
      'CANCELLED'
    )
  ),
  reservation_id uuid,
  estimated_cost bigint NOT NULL DEFAULT 0 CHECK (estimated_cost >= 0),
  requires_approval boolean NOT NULL DEFAULT true,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, capability_ref, business_key),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, requester_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reservation_id) REFERENCES opc.reservation(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_action_intent_company_status
  ON opc.action_intent (company_id, status);

CREATE TABLE IF NOT EXISTS opc.approval (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  action_intent_id uuid NOT NULL,
  requester_principal_id uuid NOT NULL,
  issuer_id uuid,
  capability_ref text NOT NULL,
  params_hash text NOT NULL CHECK (params_hash ~ '^[0-9a-f]{64}$'),
  remaining integer NOT NULL DEFAULT 1 CHECK (remaining >= 0),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('PENDING', 'ACTIVE', 'EXHAUSTED', 'REVOKED', 'EXPIRED')
  ),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  reason text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (status = 'PENDING' OR issuer_id IS NOT NULL),
  CHECK (issuer_id <> requester_principal_id),
  FOREIGN KEY (company_id, action_intent_id) REFERENCES opc.action_intent(company_id, id),
  FOREIGN KEY (company_id, requester_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, issuer_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_approval_company_intent_status
  ON opc.approval (company_id, action_intent_id, status);

CREATE TABLE IF NOT EXISTS opc.dispatch_attempt (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  action_intent_id uuid NOT NULL,
  approval_id uuid,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NOT NULL,
  lease_id uuid NOT NULL,
  ticket_id uuid,
  producer_principal_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no >= 1),
  status text NOT NULL DEFAULT 'AUTHORIZED' CHECK (
    status IN (
      'AUTHORIZED',
      'HANDOFF_MARKED',
      'ACKNOWLEDGED',
      'UNKNOWN',
      'NOT_SENT',
      'EFFECT_CONFIRMED',
      'NO_EFFECT',
      'SUPERSEDED'
    )
  ),
  stop_epoch bigint NOT NULL CHECK (stop_epoch >= 0),
  handoff_at timestamptz,
  outcome_at timestamptz,
  provider_receipt_ref text,
  error_detail text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, action_intent_id, attempt_no),
  FOREIGN KEY (company_id, action_intent_id) REFERENCES opc.action_intent(company_id, id),
  FOREIGN KEY (company_id, approval_id) REFERENCES opc.approval(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, lease_id) REFERENCES opc.lease(company_id, id),
  FOREIGN KEY (company_id, ticket_id) REFERENCES opc.agent_request_ticket(company_id, id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id)
);

-- At most one active/ambiguous/confirmed dispatch attempt per action_intent.
CREATE UNIQUE INDEX IF NOT EXISTS uq_dispatch_attempt_in_flight
  ON opc.dispatch_attempt (company_id, action_intent_id)
  WHERE status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN', 'EFFECT_CONFIRMED');

CREATE INDEX IF NOT EXISTS idx_dispatch_attempt_company_status
  ON opc.dispatch_attempt (company_id, status);

CREATE TABLE IF NOT EXISTS opc.external_effect (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  action_intent_id uuid NOT NULL,
  dispatch_attempt_id uuid NOT NULL,
  provider_account text NOT NULL,
  receipt_key text NOT NULL,
  effect_status text NOT NULL CHECK (effect_status IN ('EFFECT_CONFIRMED', 'NO_EFFECT')),
  evidence_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  recorded_by_principal_id uuid NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, provider_account, receipt_key),
  FOREIGN KEY (company_id, action_intent_id) REFERENCES opc.action_intent(company_id, id),
  FOREIGN KEY (company_id, dispatch_attempt_id) REFERENCES opc.dispatch_attempt(company_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

DROP TRIGGER IF EXISTS trg_external_effect_immutable ON opc.external_effect;
CREATE TRIGGER trg_external_effect_immutable
  BEFORE UPDATE OR DELETE ON opc.external_effect
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.reconciliation (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  action_intent_id uuid NOT NULL,
  dispatch_attempt_id uuid NOT NULL,
  external_effect_id uuid,
  producer_principal_id uuid NOT NULL,
  reconciler_principal_id uuid NOT NULL,
  resolved_intent_status text NOT NULL CHECK (
    resolved_intent_status IN ('SUCCEEDED', 'FAILED', 'RETRY_READY', 'MANUAL_REVIEW')
  ),
  resolved_attempt_status text NOT NULL CHECK (
    resolved_attempt_status IN ('EFFECT_CONFIRMED', 'NO_EFFECT', 'NOT_SENT', 'SUPERSEDED')
  ),
  evidence_ref text NOT NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (reconciler_principal_id <> producer_principal_id),
  FOREIGN KEY (company_id, action_intent_id) REFERENCES opc.action_intent(company_id, id),
  FOREIGN KEY (company_id, dispatch_attempt_id) REFERENCES opc.dispatch_attempt(company_id, id),
  FOREIGN KEY (company_id, external_effect_id) REFERENCES opc.external_effect(company_id, id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reconciler_principal_id) REFERENCES opc.principal(company_id, id)
);

DROP TRIGGER IF EXISTS trg_reconciliation_immutable ON opc.reconciliation;
CREATE TRIGGER trg_reconciliation_immutable
  BEFORE UPDATE OR DELETE ON opc.reconciliation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();
