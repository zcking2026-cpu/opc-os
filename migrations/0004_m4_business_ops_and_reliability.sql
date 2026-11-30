-- OPC OS Phase 4 (M4) Limited Real Business Operations, Five-State Revenue Ledger,
-- Bounded Proactive Work, Founder Attention Router & recovery_epoch DR PostgreSQL 16 Schema
-- Depends on:
--   * migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
--   * migrations/0001_m1_kernel.sql (opc.company, opc.principal, opc.organization, opc.task, opc.artifact_version, opc.outbox_event)
--   * migrations/0002_m2_org_and_hr.sql
--   * migrations/0003_m3_memory_capability_evolution.sql
-- Notes:
--   * Every persisted domain table carries company_id uuid NOT NULL with composite tenant-scoped FKs.
--   * Phase 4 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values and minor units use exact integer bigint.
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Commercial Operations: Projects, Products, Customers, Orders, Commitments & Fulfillment
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.project (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  owner_principal_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  goal_ref text NOT NULL CHECK (length(btrim(goal_ref)) > 0),
  acceptance_ref text NOT NULL CHECK (length(btrim(acceptance_ref)) > 0),
  state text NOT NULL DEFAULT 'PROPOSED' CHECK (
    state IN ('PROPOSED', 'ACTIVE', 'BLOCKED', 'CLOSED', 'CANCELLED')
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_project_company_state
  ON opc.project (company_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_project_company_owner
  ON opc.project (company_id, owner_principal_id);

CREATE TABLE IF NOT EXISTS opc.product (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  owner_principal_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  maintenance_ref text NOT NULL CHECK (length(btrim(maintenance_ref)) > 0),
  state text NOT NULL DEFAULT 'DEVELOPMENT' CHECK (
    state IN ('DEVELOPMENT', 'OPERATING', 'SALES_PAUSED', 'RETIRING', 'RETIRED')
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_product_company_state
  ON opc.product (company_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_product_company_owner
  ON opc.product (company_id, owner_principal_id);

CREATE TABLE IF NOT EXISTS opc.product_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  product_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  artifact_version_id uuid,
  release_decision_ref text NOT NULL CHECK (length(btrim(release_decision_ref)) > 0),
  verification_ref text NOT NULL CHECK (length(btrim(verification_ref)) > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, product_id, version),
  FOREIGN KEY (company_id, product_id) REFERENCES opc.product(company_id, id),
  FOREIGN KEY (company_id, artifact_version_id) REFERENCES opc.artifact_version(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_product_version_artifact
  ON opc.product_version (company_id, artifact_version_id)
  WHERE artifact_version_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_product_version_immutable ON opc.product_version;
CREATE TRIGGER trg_product_version_immutable
  BEFORE UPDATE OR DELETE ON opc.product_version
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.customer_ref (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (length(btrim(provider)) > 0),
  provider_account text NOT NULL CHECK (length(btrim(provider_account)) > 0),
  external_key text NOT NULL CHECK (length(btrim(external_key)) > 0),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  rights_ref text NOT NULL CHECK (length(btrim(rights_ref)) > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, provider, provider_account, external_key)
);

CREATE INDEX IF NOT EXISTS idx_customer_ref_company_created
  ON opc.customer_ref (company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS opc.order_ref (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  provider text NOT NULL CHECK (length(btrim(provider)) > 0),
  provider_account text NOT NULL CHECK (length(btrim(provider_account)) > 0),
  external_key text NOT NULL CHECK (length(btrim(external_key)) > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  currency_exponent smallint NOT NULL DEFAULT 6 CHECK (currency_exponent BETWEEN 0 AND 9),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, provider, provider_account, external_key),
  UNIQUE (company_id, id, customer_id),
  UNIQUE (company_id, id, currency, currency_exponent),
  FOREIGN KEY (company_id, customer_id) REFERENCES opc.customer_ref(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_order_ref_company_customer
  ON opc.order_ref (company_id, customer_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_order_ref_immutable ON opc.order_ref;
CREATE TRIGGER trg_order_ref_immutable
  BEFORE UPDATE OR DELETE ON opc.order_ref
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.customer_commitment (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  order_id uuid NOT NULL,
  product_id uuid NOT NULL,
  product_version bigint NOT NULL CHECK (product_version >= 1),
  owner_principal_id uuid NOT NULL,
  scope_ref text NOT NULL CHECK (length(btrim(scope_ref)) > 0),
  required_scope_parts_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  acceptance_ref text NOT NULL CHECK (length(btrim(acceptance_ref)) > 0),
  authorization_ref text NOT NULL CHECK (length(btrim(authorization_ref)) > 0),
  deadline timestamptz,
  state text NOT NULL DEFAULT 'OPEN' CHECK (
    state IN ('OPEN', 'PARTIAL', 'FULFILLED', 'DISPUTED', 'CANCELLED', 'TRANSFERRED')
  ),
  successor_commitment_id uuid,
  transfer_evidence_ref text,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, customer_id),
  CHECK (jsonb_typeof(required_scope_parts_json) = 'array'),
  CHECK (successor_commitment_id IS NULL OR successor_commitment_id <> id),
  CHECK (
    (
      state = 'TRANSFERRED'
      AND successor_commitment_id IS NOT NULL
      AND btrim(COALESCE(transfer_evidence_ref, ''), E' \t\r\n') <> ''
    )
    OR
    (
      state <> 'TRANSFERRED'
      AND successor_commitment_id IS NULL
      AND transfer_evidence_ref IS NULL
    )
  ),
  FOREIGN KEY (company_id, customer_id) REFERENCES opc.customer_ref(company_id, id),
  FOREIGN KEY (company_id, order_id, customer_id) REFERENCES opc.order_ref(company_id, id, customer_id),
  FOREIGN KEY (company_id, product_id, product_version)
    REFERENCES opc.product_version(company_id, product_id, version),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, successor_commitment_id, customer_id)
    REFERENCES opc.customer_commitment(company_id, id, customer_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_commitment_company_product_state
  ON opc.customer_commitment (company_id, product_id, state);

CREATE INDEX IF NOT EXISTS idx_customer_commitment_company_customer_state
  ON opc.customer_commitment (company_id, customer_id, state);

CREATE TABLE IF NOT EXISTS opc.fulfillment (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  commitment_id uuid NOT NULL,
  producer_principal_id uuid NOT NULL,
  artifact_version_id uuid,
  evidence_ref text NOT NULL CHECK (length(btrim(evidence_ref)) > 0),
  scope_part_ref text NOT NULL CHECK (length(btrim(scope_part_ref)) > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, commitment_id),
  UNIQUE (company_id, id, commitment_id, producer_principal_id),
  FOREIGN KEY (company_id, commitment_id) REFERENCES opc.customer_commitment(company_id, id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, artifact_version_id) REFERENCES opc.artifact_version(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_fulfillment_company_commitment
  ON opc.fulfillment (company_id, commitment_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_fulfillment_artifact
  ON opc.fulfillment (company_id, artifact_version_id)
  WHERE artifact_version_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_fulfillment_immutable ON opc.fulfillment;
CREATE TRIGGER trg_fulfillment_immutable
  BEFORE UPDATE OR DELETE ON opc.fulfillment
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.fulfillment_acceptance (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  commitment_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  producer_principal_id uuid NOT NULL,
  reviewer_principal_id uuid NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('ACCEPTED', 'REJECTED', 'DISPUTED')),
  evidence_ref text NOT NULL CHECK (length(btrim(evidence_ref)) > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (reviewer_principal_id <> producer_principal_id),
  FOREIGN KEY (company_id, commitment_id) REFERENCES opc.customer_commitment(company_id, id),
  FOREIGN KEY (company_id, fulfillment_id, commitment_id, producer_principal_id)
    REFERENCES opc.fulfillment(company_id, id, commitment_id, producer_principal_id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_fulfillment_acceptance_commitment
  ON opc.fulfillment_acceptance (company_id, commitment_id, fulfillment_id, recorded_at DESC);

DROP TRIGGER IF EXISTS trg_fulfillment_acceptance_immutable ON opc.fulfillment_acceptance;
CREATE TRIGGER trg_fulfillment_acceptance_immutable
  BEFORE UPDATE OR DELETE ON opc.fulfillment_acceptance
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.support_case (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  customer_id uuid NOT NULL,
  commitment_id uuid NOT NULL,
  owner_principal_id uuid NOT NULL,
  summary text NOT NULL CHECK (length(btrim(summary)) > 0),
  state text NOT NULL DEFAULT 'OPEN' CHECK (
    state IN ('OPEN', 'INVESTIGATING', 'RESOLVED', 'CLOSED')
  ),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, customer_id) REFERENCES opc.customer_ref(company_id, id),
  FOREIGN KEY (company_id, commitment_id, customer_id)
    REFERENCES opc.customer_commitment(company_id, id, customer_id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_support_case_company_commitment_state
  ON opc.support_case (company_id, commitment_id, state);

CREATE INDEX IF NOT EXISTS idx_support_case_company_customer_state
  ON opc.support_case (company_id, customer_id, state);

-- ============================================================================
-- 2. Five-State Revenue Ledger (Anti-Agent Guard) & Independent Reconciliations
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.commercial_fact (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  provider text NOT NULL CHECK (length(btrim(provider)) > 0),
  provider_account text NOT NULL CHECK (length(btrim(provider_account)) > 0),
  event_key text NOT NULL CHECK (length(btrim(event_key)) > 0),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (
    kind IN (
      'ESTIMATED',
      'ORDER',
      'REVENUE',
      'CASH_IN',
      'CASH_OUT',
      'COST',
      'REFUND',
      'RECEIVABLE',
      'PAYABLE',
      'CORRECTION'
    )
  ),
  amount_minor bigint NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  currency_exponent smallint NOT NULL DEFAULT 6 CHECK (currency_exponent BETWEEN 0 AND 9),
  order_id uuid,
  corrects_id uuid,
  target_kind text,
  evidence_ref text NOT NULL CHECK (length(btrim(evidence_ref)) > 0),
  recorded_by_principal_id uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, provider, provider_account, event_key),
  UNIQUE (company_id, id, provider, provider_account, currency, currency_exponent),
  UNIQUE (company_id, id, recorded_by_principal_id),
  CHECK ((kind = 'CORRECTION') = (corrects_id IS NOT NULL)),
  CHECK ((kind = 'CORRECTION') = (target_kind IS NOT NULL)),
  CHECK (
    target_kind IS NULL
    OR target_kind IN (
      'ESTIMATED',
      'ORDER',
      'REVENUE',
      'CASH_IN',
      'CASH_OUT',
      'COST',
      'REFUND',
      'RECEIVABLE',
      'PAYABLE'
    )
  ),
  CHECK (kind = 'CORRECTION' OR amount_minor >= 0),
  CHECK (corrects_id IS NULL OR corrects_id <> id),
  FOREIGN KEY (company_id, order_id, currency, currency_exponent)
    REFERENCES opc.order_ref(company_id, id, currency, currency_exponent),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, corrects_id, provider, provider_account, currency, currency_exponent)
    REFERENCES opc.commercial_fact(company_id, id, provider, provider_account, currency, currency_exponent)
);

CREATE INDEX IF NOT EXISTS idx_commercial_fact_company_kind_occurred
  ON opc.commercial_fact (company_id, kind, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_commercial_fact_company_order
  ON opc.commercial_fact (company_id, order_id)
  WHERE order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_commercial_fact_company_corrects
  ON opc.commercial_fact (company_id, corrects_id)
  WHERE corrects_id IS NOT NULL;

CREATE OR REPLACE FUNCTION opc.guard_commercial_fact_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_principal_kind text;
  v_parent_stage text;
  v_parent_order_id uuid;
BEGIN
  SELECT p.kind
    INTO v_principal_kind
    FROM opc.principal p
    WHERE p.company_id = NEW.company_id
      AND p.id = NEW.recorded_by_principal_id;

  IF FOUND AND v_principal_kind = 'agent' AND NEW.kind <> 'ESTIMATED' THEN
    RAISE EXCEPTION 'agents cannot record authoritative commercial facts';
  END IF;

  IF NEW.kind <> 'ESTIMATED'
    AND lower(NEW.evidence_ref) ~ '^\s*(replay|simulation):' THEN
    RAISE EXCEPTION 'simulation or replay evidence cannot back commercial facts';
  END IF;

  IF NEW.kind = 'CORRECTION' AND NEW.corrects_id IS NOT NULL THEN
    SELECT COALESCE(cf.target_kind, cf.kind), cf.order_id
      INTO v_parent_stage, v_parent_order_id
      FROM opc.commercial_fact cf
      WHERE cf.company_id = NEW.company_id
        AND cf.id = NEW.corrects_id;

    IF FOUND THEN
      IF NEW.target_kind IS DISTINCT FROM v_parent_stage THEN
        RAISE EXCEPTION 'correction target_kind % does not match parent effective stage %',
          NEW.target_kind, v_parent_stage;
      END IF;
      IF NEW.order_id IS DISTINCT FROM v_parent_order_id THEN
        RAISE EXCEPTION 'correction order_id % does not match parent order_id %',
          NEW.order_id, v_parent_order_id;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_commercial_fact_guard_insert ON opc.commercial_fact;
CREATE TRIGGER trg_commercial_fact_guard_insert
  BEFORE INSERT ON opc.commercial_fact
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_commercial_fact_insert();

DROP TRIGGER IF EXISTS trg_commercial_fact_immutable ON opc.commercial_fact;
CREATE TRIGGER trg_commercial_fact_immutable
  BEFORE UPDATE OR DELETE ON opc.commercial_fact
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.commercial_reconciliation (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  fact_id uuid NOT NULL,
  recorded_by_principal_id uuid NOT NULL,
  reviewer_principal_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('MATCHED', 'DISPUTED', 'UNMATCHED')),
  evidence_ref text NOT NULL CHECK (length(btrim(evidence_ref)) > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, fact_id, version),
  CHECK (reviewer_principal_id <> recorded_by_principal_id),
  FOREIGN KEY (company_id, fact_id) REFERENCES opc.commercial_fact(company_id, id),
  FOREIGN KEY (company_id, fact_id, recorded_by_principal_id)
    REFERENCES opc.commercial_fact(company_id, id, recorded_by_principal_id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_commercial_reconciliation_fact
  ON opc.commercial_reconciliation (company_id, fact_id, version DESC);

DROP TRIGGER IF EXISTS trg_commercial_reconciliation_immutable ON opc.commercial_reconciliation;
CREATE TRIGGER trg_commercial_reconciliation_immutable
  BEFORE UPDATE OR DELETE ON opc.commercial_reconciliation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 3. Bounded Fixed-UTC Proactive Work (Policy, Head, Occurrences & Task Binding)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.initiative_policy_revision (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  mission_id uuid NOT NULL,
  revision bigint NOT NULL CHECK (revision >= 1),
  owner_principal_id uuid NOT NULL,
  goal_ref text NOT NULL CHECK (length(btrim(goal_ref)) > 0),
  trigger_ref text NOT NULL CHECK (length(btrim(trigger_ref)) > 0),
  budget_ref text NOT NULL CHECK (length(btrim(budget_ref)) > 0),
  approval_ref text NOT NULL CHECK (length(btrim(approval_ref)) > 0),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL,
  anchor_at timestamptz NOT NULL,
  interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
  grace_seconds integer NOT NULL CHECK (grace_seconds >= 0 AND grace_seconds < interval_seconds),
  misfire_policy text NOT NULL CHECK (misfire_policy IN ('LATEST', 'SKIP')),
  max_per_window integer NOT NULL CHECK (max_per_window >= 0),
  window_seconds integer NOT NULL CHECK (window_seconds > 0),
  cooldown_seconds integer NOT NULL CHECK (cooldown_seconds >= 0),
  max_depth integer NOT NULL CHECK (max_depth >= 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, mission_id, revision),
  CHECK (valid_until > valid_from),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)
);

DROP TRIGGER IF EXISTS trg_initiative_policy_revision_immutable ON opc.initiative_policy_revision;
CREATE TRIGGER trg_initiative_policy_revision_immutable
  BEFORE UPDATE OR DELETE ON opc.initiative_policy_revision
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.initiative_head (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  mission_id uuid NOT NULL,
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  enabled boolean NOT NULL DEFAULT false,
  scan_watermark timestamptz NOT NULL,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, mission_id),
  CHECK (enabled = false OR revision >= 1)
);

CREATE INDEX IF NOT EXISTS idx_initiative_head_company_enabled
  ON opc.initiative_head (company_id, enabled);

CREATE OR REPLACE FUNCTION opc.guard_initiative_head_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_rev_exists boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'initiative_head cannot be deleted';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 0 OR NEW.version <> 0 OR NEW.enabled <> false THEN
      RAISE EXCEPTION 'initiative_head must be inserted with revision=0, version=0, enabled=false';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.mission_id IS DISTINCT FROM OLD.mission_id THEN
    RAISE EXCEPTION 'initiative_head primary key identity cannot be modified';
  END IF;

  IF NEW.version IS DISTINCT FROM OLD.version + 1 THEN
    RAISE EXCEPTION 'initiative_head version must increment monotonically from % to %, got %',
      OLD.version, OLD.version + 1, NEW.version;
  END IF;

  IF NEW.revision NOT IN (OLD.revision, OLD.revision + 1) THEN
    RAISE EXCEPTION 'initiative_head revision must stay at % or advance to %, got %',
      OLD.revision, OLD.revision + 1, NEW.revision;
  END IF;

  IF NEW.scan_watermark < OLD.scan_watermark THEN
    RAISE EXCEPTION 'initiative_head scan_watermark clock rollback is forbidden (% < %)',
      NEW.scan_watermark, OLD.scan_watermark;
  END IF;

  IF NEW.enabled = true AND NEW.revision < 1 THEN
    RAISE EXCEPTION 'initiative_head cannot be enabled without policy revision >= 1';
  END IF;

  IF NEW.revision >= 1 THEN
    SELECT EXISTS (
      SELECT 1
      FROM opc.initiative_policy_revision r
      WHERE r.company_id = NEW.company_id
        AND r.mission_id = NEW.mission_id
        AND r.revision = NEW.revision
    )
      INTO v_rev_exists;

    IF NOT v_rev_exists THEN
      RAISE EXCEPTION 'initiative_policy_revision (%, %, %) does not exist',
        NEW.company_id, NEW.mission_id, NEW.revision;
    END IF;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_initiative_head_guard ON opc.initiative_head;
CREATE TRIGGER trg_initiative_head_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opc.initiative_head
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_initiative_head_mutation();

CREATE TABLE IF NOT EXISTS opc.initiative_occurrence (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  mission_id uuid NOT NULL,
  occurrence_key text NOT NULL CHECK (length(btrim(occurrence_key)) > 0),
  revision bigint NOT NULL CHECK (revision >= 1),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  source_kind text NOT NULL CHECK (source_kind IN ('TIME', 'EVENT')),
  slot_at timestamptz,
  event_id uuid,
  evidence_ref text CHECK (evidence_ref IS NULL OR length(btrim(evidence_ref)) > 0),
  skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0),
  outcome text NOT NULL CHECK (
    outcome IN (
      'PROPOSAL_CANDIDATE_ONLY',
      'SUPPRESSED_LINEAGE',
      'SUPPRESSED_POLICY',
      'SUPPRESSED_RATE',
      'SKIPPED'
    )
  ),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, mission_id, occurrence_key),
  UNIQUE (company_id, mission_id, occurrence_key, outcome),
  CHECK (
    (source_kind = 'TIME' AND slot_at IS NOT NULL AND event_id IS NULL)
    OR
    (source_kind = 'EVENT' AND event_id IS NOT NULL AND slot_at IS NULL)
  ),
  FOREIGN KEY (company_id, mission_id, revision)
    REFERENCES opc.initiative_policy_revision(company_id, mission_id, revision),
  FOREIGN KEY (company_id, event_id) REFERENCES opc.outbox_event(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_one_slot
  ON opc.initiative_occurrence (company_id, mission_id, slot_at)
  WHERE source_kind = 'TIME' AND slot_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_initiative_one_event
  ON opc.initiative_occurrence (company_id, mission_id, event_id)
  WHERE source_kind = 'EVENT' AND event_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_initiative_rate_history
  ON opc.initiative_occurrence (company_id, mission_id, recorded_at)
  WHERE outcome = 'PROPOSAL_CANDIDATE_ONLY';

DROP TRIGGER IF EXISTS trg_initiative_occurrence_immutable ON opc.initiative_occurrence;
CREATE TRIGGER trg_initiative_occurrence_immutable
  BEFORE UPDATE OR DELETE ON opc.initiative_occurrence
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.initiative_task_binding (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  mission_id uuid NOT NULL,
  occurrence_key text NOT NULL,
  outcome text NOT NULL DEFAULT 'PROPOSAL_CANDIDATE_ONLY' CHECK (
    outcome = 'PROPOSAL_CANDIDATE_ONLY'
  ),
  task_id uuid NOT NULL,
  approval_ref text NOT NULL CHECK (length(btrim(approval_ref)) > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, mission_id, occurrence_key),
  UNIQUE (company_id, task_id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, mission_id, occurrence_key, outcome)
    REFERENCES opc.initiative_occurrence(company_id, mission_id, occurrence_key, outcome)
);

DROP TRIGGER IF EXISTS trg_initiative_task_binding_immutable ON opc.initiative_task_binding;
CREATE TRIGGER trg_initiative_task_binding_immutable
  BEFORE UPDATE OR DELETE ON opc.initiative_task_binding
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 4. Founder Attention Router & Critical P0 Silence Immunity
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.attention_item (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  recipient_principal_id uuid NOT NULL,
  source_org_id uuid,
  category text NOT NULL CHECK (length(btrim(category)) > 0),
  priority text NOT NULL CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (
    status IN ('OPEN', 'READ', 'ACKNOWLEDGED', 'DISMISSED')
  ),
  decision_ref text,
  params_hash text NOT NULL CHECK (params_hash ~ '^[0-9a-f]{64}$'),
  dedup_key text NOT NULL CHECK (length(btrim(dedup_key)) > 0),
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  evidence_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  recommendation text NOT NULL DEFAULT '',
  ignored_consequence text NOT NULL DEFAULT '',
  human_minutes_estimate integer NOT NULL DEFAULT 0 CHECK (human_minutes_estimate >= 0),
  default_authorized_behavior text NOT NULL DEFAULT 'WAIT',
  deadline timestamptz,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, recipient_principal_id, dedup_key),
  CHECK (jsonb_typeof(evidence_json) = 'object'),
  CHECK (jsonb_typeof(options_json) = 'array'),
  FOREIGN KEY (company_id, recipient_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, source_org_id) REFERENCES opc.organization(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_attention_item_inbox
  ON opc.attention_item (company_id, recipient_principal_id, status, priority, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_attention_item_org
  ON opc.attention_item (company_id, source_org_id)
  WHERE source_org_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS opc.attention_preference (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  principal_id uuid NOT NULL,
  silenced_priorities_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  digest_batch_window_seconds integer NOT NULL DEFAULT 900 CHECK (digest_batch_window_seconds >= 0),
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, principal_id),
  CHECK (jsonb_typeof(silenced_priorities_json) = 'array'),
  CHECK (NOT (silenced_priorities_json ? 'P0')),
  CHECK (silenced_priorities_json <@ '["P1", "P2", "P3"]'::jsonb),
  FOREIGN KEY (company_id, principal_id) REFERENCES opc.principal(company_id, id)
);

-- ============================================================================
-- 5. Verified Backup Snapshots & Independent recovery_epoch DR Drills
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.backup_snapshot (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  stop_epoch_at_backup bigint NOT NULL CHECK (stop_epoch_at_backup >= 0),
  recovery_epoch_at_backup bigint NOT NULL CHECK (recovery_epoch_at_backup >= 0),
  manifest_storage_ref text NOT NULL CHECK (length(btrim(manifest_storage_ref)) > 0),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  artifact_count integer NOT NULL CHECK (artifact_count >= 0),
  feed_cuts_json jsonb NOT NULL,
  created_by_principal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (jsonb_typeof(feed_cuts_json) = 'object'),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_backup_snapshot_company_created
  ON opc.backup_snapshot (company_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_backup_snapshot_immutable ON opc.backup_snapshot;
CREATE TRIGGER trg_backup_snapshot_immutable
  BEFORE UPDATE OR DELETE ON opc.backup_snapshot
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.recovery_drill (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  backup_snapshot_id uuid NOT NULL,
  prior_recovery_epoch bigint NOT NULL CHECK (prior_recovery_epoch >= 0),
  external_anchor_epoch bigint NOT NULL CHECK (external_anchor_epoch >= 0),
  new_recovery_epoch bigint NOT NULL CHECK (
    new_recovery_epoch > prior_recovery_epoch
    AND new_recovery_epoch >= external_anchor_epoch
  ),
  rpo_ms integer NOT NULL CHECK (rpo_ms >= 0),
  rto_ms integer NOT NULL CHECK (rto_ms >= 0),
  guards_json jsonb NOT NULL,
  feed_reconciliation_json jsonb NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('REARM_CANDIDATE', 'KEEP_STOPPED')),
  reconciliation_inventory_ref text NOT NULL CHECK (length(btrim(reconciliation_inventory_ref)) > 0),
  executed_by_principal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (jsonb_typeof(guards_json) = 'object'),
  CHECK (jsonb_typeof(feed_reconciliation_json) = 'object'),
  FOREIGN KEY (company_id, backup_snapshot_id) REFERENCES opc.backup_snapshot(company_id, id),
  FOREIGN KEY (company_id, executed_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_recovery_drill_company_created
  ON opc.recovery_drill (company_id, created_at DESC);

CREATE OR REPLACE FUNCTION opc.guard_recovery_drill_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_backup_recovery_epoch bigint;
BEGIN
  SELECT bs.recovery_epoch_at_backup
    INTO v_backup_recovery_epoch
    FROM opc.backup_snapshot bs
    WHERE bs.company_id = NEW.company_id
      AND bs.id = NEW.backup_snapshot_id;

  IF FOUND AND NEW.new_recovery_epoch <= v_backup_recovery_epoch THEN
    RAISE EXCEPTION 'recovery_drill new_recovery_epoch (%) must exceed backup_snapshot recovery_epoch_at_backup (%)',
      NEW.new_recovery_epoch, v_backup_recovery_epoch;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_recovery_drill_guard_insert ON opc.recovery_drill;
CREATE TRIGGER trg_recovery_drill_guard_insert
  BEFORE INSERT ON opc.recovery_drill
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_recovery_drill_insert();

DROP TRIGGER IF EXISTS trg_recovery_drill_immutable ON opc.recovery_drill;
CREATE TRIGGER trg_recovery_drill_immutable
  BEFORE UPDATE OR DELETE ON opc.recovery_drill
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();
