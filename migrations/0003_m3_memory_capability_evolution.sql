-- OPC OS Phase 3 (M3) Dual-Time Memory, ACL-First Hybrid RAG, Capability Registry,
-- Sandboxed Coding Agent R&D, Evolution Firewall & A/B/C Experiments PostgreSQL 16 Schema
-- Depends on:
--   * migrations/0000_phase0_meta.sql (pgcrypto, vector, opc schema, opc.protect_immutable_fact())
--   * migrations/0001_m1_kernel.sql (opc.company, opc.organization, opc.principal, opc.task, etc.)
--   * migrations/0002_m2_org_and_hr.sql (opc.agent_manifest_version)
-- Notes:
--   * Every persisted domain table carries company_id uuid NOT NULL with composite tenant-scoped FKs.
--   * Phase 3 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
--   * All monetary values and caps use integer bigint (MicroUsd: 1 USD = 1_000_000n).
--   * Idempotent DDL so re-running is safe.

-- ============================================================================
-- 1. Dual-Time Append-Only Memory, Verification, Revocation, Conflicts & Lineage
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.memory_identity (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  owner_principal_id uuid NOT NULL,
  org_id uuid,
  scope_ref text NOT NULL CHECK (length(btrim(scope_ref)) > 0),
  fact_key text CHECK (fact_key IS NULL OR length(btrim(fact_key)) > 0),
  purpose text NOT NULL CHECK (length(btrim(purpose)) > 0),
  rights_ref text NOT NULL CHECK (length(btrim(rights_ref)) > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, org_id) REFERENCES opc.organization(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_memory_identity_company_scope_fact
  ON opc.memory_identity (company_id, scope_ref, fact_key)
  WHERE fact_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memory_identity_company_owner
  ON opc.memory_identity (company_id, owner_principal_id);

CREATE INDEX IF NOT EXISTS idx_memory_identity_company_org
  ON opc.memory_identity (company_id, org_id)
  WHERE org_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS opc.memory_revision (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  memory_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  previous_version bigint,
  kind text NOT NULL CHECK (
    kind IN (
      'working',
      'short_term',
      'episodic',
      'semantic',
      'procedural',
      'relational',
      'prospective',
      'decision',
      'failure',
      'self'
    )
  ),
  epistemic_type text NOT NULL CHECK (
    epistemic_type IN (
      'Fact',
      'Observation',
      'Hypothesis',
      'Belief',
      'Prediction',
      'Decision',
      'Policy'
    )
  ),
  status text NOT NULL CHECK (
    status IN ('CANDIDATE', 'VERIFIED', 'PROMOTED', 'INVALIDATED', 'ARCHIVED', 'DELETED')
  ),
  title text NOT NULL,
  content_text text NOT NULL,
  content_ref text,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  source_ref text NOT NULL CHECK (length(btrim(source_ref)) > 0),
  rights_ref text NOT NULL CHECK (length(btrim(rights_ref)) > 0),
  proposer_principal_id uuid NOT NULL,
  evidence_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  verification_id uuid,
  verified_version bigint CHECK (
    verified_version IS NULL OR (verified_version >= 1 AND verified_version <= version)
  ),
  required_verification_verdict text GENERATED ALWAYS AS (
    CASE WHEN verification_id IS NOT NULL THEN 'PASS' END
  ) STORED,
  embedding vector(64) NOT NULL,
  embedding_index_version text NOT NULL CHECK (length(btrim(embedding_index_version)) > 0),
  search_tsv tsvector NOT NULL,
  UNIQUE (company_id, id),
  UNIQUE (company_id, memory_id, version),
  UNIQUE (company_id, memory_id, version, proposer_principal_id),
  UNIQUE (company_id, memory_id, version, status),
  CHECK (
    (version = 1 AND previous_version IS NULL)
    OR (version > 1 AND previous_version IS NOT NULL AND previous_version = version - 1)
  ),
  CHECK (valid_until IS NULL OR valid_until > valid_from),
  CHECK ((verification_id IS NULL) = (verified_version IS NULL)),
  CHECK (NOT (epistemic_type = 'Policy' AND status = 'PROMOTED')),
  CHECK (
    status NOT IN ('VERIFIED', 'PROMOTED')
    OR (verification_id IS NOT NULL AND verified_version IS NOT NULL)
  ),
  FOREIGN KEY (company_id, memory_id) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, memory_id, previous_version)
    REFERENCES opc.memory_revision(company_id, memory_id, version),
  FOREIGN KEY (company_id, proposer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_memory_revision_company_mem_bitemporal
  ON opc.memory_revision (company_id, memory_id, recorded_at DESC, version DESC);

CREATE INDEX IF NOT EXISTS idx_memory_revision_company_source
  ON opc.memory_revision (company_id, source_ref);

CREATE INDEX IF NOT EXISTS idx_memory_revision_company_index_ver
  ON opc.memory_revision (company_id, embedding_index_version);

CREATE INDEX IF NOT EXISTS idx_memory_revision_search_tsv
  ON opc.memory_revision USING gin (search_tsv);

-- Partial HNSW index scoped to PROMOTED revisions.
-- IMPORTANT (Task 3 / Task 6): ACL-first Hybrid RAG queries MUST evaluate tenant,
-- principal ACL/scope/purpose/rights_ref, non-revoked source, embedding_index_version,
-- and bi-temporal max(version) visibility inside a MATERIALIZED CTE BEFORE computing
-- pgvector `<=>` distance or tsvector ranking (never rely on unfiltered post-HNSW ef_search cutoffs).
CREATE INDEX IF NOT EXISTS idx_memory_revision_embedding_hnsw
  ON opc.memory_revision USING hnsw (embedding vector_cosine_ops)
  WHERE status = 'PROMOTED';

DROP TRIGGER IF EXISTS trg_memory_revision_immutable ON opc.memory_revision;
CREATE TRIGGER trg_memory_revision_immutable
  BEFORE UPDATE OR DELETE ON opc.memory_revision
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.memory_verification (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  memory_id uuid NOT NULL,
  verified_version bigint NOT NULL CHECK (verified_version >= 1),
  proposer_principal_id uuid NOT NULL,
  reviewer_principal_id uuid NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('PASS', 'FAIL', 'UNKNOWN')),
  evidence_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, memory_id, id, verified_version, verdict),
  CHECK (reviewer_principal_id <> proposer_principal_id),
  FOREIGN KEY (company_id, memory_id) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, memory_id, verified_version)
    REFERENCES opc.memory_revision(company_id, memory_id, version),
  FOREIGN KEY (company_id, memory_id, verified_version, proposer_principal_id)
    REFERENCES opc.memory_revision(company_id, memory_id, version, proposer_principal_id),
  FOREIGN KEY (company_id, proposer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_memory_verification_company_mem_ver
  ON opc.memory_verification (company_id, memory_id, verified_version);

DROP TRIGGER IF EXISTS trg_memory_verification_immutable ON opc.memory_verification;
CREATE TRIGGER trg_memory_verification_immutable
  BEFORE UPDATE OR DELETE ON opc.memory_verification
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'memory_revision'
      AND c.conname = 'fk_memory_revision_verification'
  ) THEN
    ALTER TABLE opc.memory_revision
      ADD CONSTRAINT fk_memory_revision_verification
      FOREIGN KEY (company_id, verification_id) REFERENCES opc.memory_verification(company_id, id);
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
      AND t.relname = 'memory_revision'
      AND c.conname = 'fk_memory_revision_verification_scope'
  ) THEN
    ALTER TABLE opc.memory_revision
      ADD CONSTRAINT fk_memory_revision_verification_scope
      FOREIGN KEY (company_id, memory_id, verification_id, verified_version, required_verification_verdict)
      REFERENCES opc.memory_verification(company_id, memory_id, id, verified_version, verdict);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS opc.memory_head (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  memory_id uuid NOT NULL,
  current_version bigint NOT NULL CHECK (current_version >= 1),
  latest_status text NOT NULL CHECK (
    latest_status IN ('CANDIDATE', 'VERIFIED', 'PROMOTED', 'INVALIDATED', 'ARCHIVED', 'DELETED')
  ),
  revocation_epoch bigint NOT NULL DEFAULT 0 CHECK (revocation_epoch >= 0),
  stale boolean NOT NULL DEFAULT false,
  head_cas_version bigint NOT NULL DEFAULT 1 CHECK (head_cas_version >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, memory_id),
  FOREIGN KEY (company_id, memory_id) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, memory_id, current_version)
    REFERENCES opc.memory_revision(company_id, memory_id, version),
  FOREIGN KEY (company_id, memory_id, current_version, latest_status)
    REFERENCES opc.memory_revision(company_id, memory_id, version, status)
);

CREATE INDEX IF NOT EXISTS idx_memory_head_company_status
  ON opc.memory_head (company_id, latest_status, stale);

CREATE TABLE IF NOT EXISTS opc.memory_revocation (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  target_ref text NOT NULL CHECK (length(btrim(target_ref)) > 0),
  memory_id uuid,
  source_ref text CHECK (source_ref IS NULL OR length(btrim(source_ref)) > 0),
  revoked_by_principal_id uuid NOT NULL,
  reason text NOT NULL DEFAULT '',
  revocation_epoch bigint NOT NULL CHECK (revocation_epoch >= 1),
  impact_complete boolean NOT NULL,
  impacted_count integer NOT NULL CHECK (impacted_count >= 0),
  impacted_refs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (memory_id IS NOT NULL OR source_ref IS NOT NULL),
  FOREIGN KEY (company_id, memory_id) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, revoked_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_memory_revocation_company_memory
  ON opc.memory_revocation (company_id, memory_id);

CREATE INDEX IF NOT EXISTS idx_memory_revocation_company_source
  ON opc.memory_revocation (company_id, source_ref);

DROP TRIGGER IF EXISTS trg_memory_revocation_immutable ON opc.memory_revocation;
CREATE TRIGGER trg_memory_revocation_immutable
  BEFORE UPDATE OR DELETE ON opc.memory_revocation
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.memory_conflict (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  scope_ref text NOT NULL CHECK (length(btrim(scope_ref)) > 0),
  fact_key text NOT NULL CHECK (length(btrim(fact_key)) > 0),
  memory_id_a uuid NOT NULL,
  memory_id_b uuid NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
  winning_memory_id uuid,
  resolution_note text,
  resolved_by_principal_id uuid,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (memory_id_a <> memory_id_b),
  CHECK (winning_memory_id IS NULL OR winning_memory_id IN (memory_id_a, memory_id_b)),
  CHECK (status = 'OPEN' OR (resolved_by_principal_id IS NOT NULL AND resolved_at IS NOT NULL)),
  FOREIGN KEY (company_id, memory_id_a) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, memory_id_b) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, winning_memory_id) REFERENCES opc.memory_identity(company_id, id),
  FOREIGN KEY (company_id, resolved_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_conflict_open_pair
  ON opc.memory_conflict (
    company_id,
    scope_ref,
    fact_key,
    LEAST(memory_id_a, memory_id_b),
    GREATEST(memory_id_a, memory_id_b)
  )
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_memory_conflict_company_status
  ON opc.memory_conflict (company_id, status, scope_ref, fact_key);

CREATE TABLE IF NOT EXISTS opc.asset_lineage_edge (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  source_ref text NOT NULL CHECK (length(btrim(source_ref)) > 0),
  target_ref text NOT NULL CHECK (length(btrim(target_ref)) > 0),
  relation text NOT NULL CHECK (
    relation IN ('DERIVED_FROM', 'USES', 'VERIFIES', 'SUPERSEDES', 'DELIVERS', 'TRAINS_ON')
  ),
  created_by_principal_id uuid NOT NULL,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, source_ref, target_ref, relation),
  CHECK (source_ref <> target_ref),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_asset_lineage_edge_source
  ON opc.asset_lineage_edge (company_id, source_ref, relation);

CREATE INDEX IF NOT EXISTS idx_asset_lineage_edge_target
  ON opc.asset_lineage_edge (company_id, target_ref, relation);

DROP TRIGGER IF EXISTS trg_asset_lineage_edge_immutable ON opc.asset_lineage_edge;
CREATE TRIGGER trg_asset_lineage_edge_immutable
  BEFORE UPDATE OR DELETE ON opc.asset_lineage_edge
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 2. Unified 8-Kind Capability Registry, Evaluations, Releases & Head
-- ============================================================================

CREATE SEQUENCE IF NOT EXISTS opc.capability_eval_order_seq START 1;

CREATE TABLE IF NOT EXISTS opc.capability_identity (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  slug text NOT NULL CHECK (length(btrim(slug)) > 0),
  kind text NOT NULL CHECK (
    kind IN ('Agent', 'Model', 'Tool', 'Skill', 'Workflow', 'Runtime', 'Knowledge', 'Strategy')
  ),
  owner_org_id uuid,
  owner_principal_id uuid NOT NULL,
  description text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, slug),
  UNIQUE (company_id, id, kind),
  FOREIGN KEY (company_id, owner_org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_capability_identity_company_kind
  ON opc.capability_identity (company_id, kind);

CREATE TABLE IF NOT EXISTS opc.capability_version (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  capability_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  kind text NOT NULL CHECK (
    kind IN ('Agent', 'Model', 'Tool', 'Skill', 'Workflow', 'Runtime', 'Knowledge', 'Strategy')
  ),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN (
      'DRAFT',
      'EVALUATING',
      'REJECTED',
      'CANARY',
      'ACTIVE',
      'DEPRECATED',
      'QUARANTINED',
      'RETIRED'
    )
  ),
  producer_principal_id uuid NOT NULL,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  artifact_ref text,
  spec_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  scope_ceiling_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  dependencies_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  worst_case_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (worst_case_cost_micro_usd >= 0),
  last_evaluation_id uuid,
  last_quarantined_eval_id uuid,
  quarantined_at timestamptz,
  quarantined_at_seq bigint,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, id, producer_principal_id),
  UNIQUE (company_id, capability_id, version),
  UNIQUE (company_id, capability_id, id),
  UNIQUE (company_id, capability_id, id, version),
  CHECK (kind <> 'Knowledge' OR COALESCE((spec_json->>'executable')::boolean, false) = false),
  FOREIGN KEY (company_id, capability_id) REFERENCES opc.capability_identity(company_id, id),
  FOREIGN KEY (company_id, capability_id, kind)
    REFERENCES opc.capability_identity(company_id, id, kind),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_capability_version_company_cap_status
  ON opc.capability_version (company_id, capability_id, status, version DESC);

CREATE OR REPLACE FUNCTION opc.guard_capability_version_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_eval_cap_version_id uuid;
  v_eval_verdict text;
  v_eval_reviewer_id uuid;
  v_eval_seq bigint;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'immutable capability_version cannot be deleted';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'capability_version must be inserted in DRAFT status, got %', NEW.status;
    END IF;
    IF NEW.last_evaluation_id IS NOT NULL
      OR NEW.last_quarantined_eval_id IS NOT NULL
      OR NEW.quarantined_at IS NOT NULL
      OR NEW.quarantined_at_seq IS NOT NULL THEN
      RAISE EXCEPTION 'capability_version cannot be inserted with evaluation or quarantine metadata';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.company_id IS DISTINCT FROM OLD.company_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.capability_id IS DISTINCT FROM OLD.capability_id
    OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.producer_principal_id IS DISTINCT FROM OLD.producer_principal_id
    OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
    OR NEW.artifact_ref IS DISTINCT FROM OLD.artifact_ref
    OR NEW.spec_json IS DISTINCT FROM OLD.spec_json
    OR NEW.scope_ceiling_json IS DISTINCT FROM OLD.scope_ceiling_json
    OR NEW.dependencies_json IS DISTINCT FROM OLD.dependencies_json
    OR NEW.worst_case_cost_micro_usd IS DISTINCT FROM OLD.worst_case_cost_micro_usd
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable capability_version attributes cannot be modified';
  END IF;

  IF NEW.status <> 'QUARANTINED' AND (
    NEW.last_quarantined_eval_id IS DISTINCT FROM OLD.last_quarantined_eval_id
    OR NEW.quarantined_at IS DISTINCT FROM OLD.quarantined_at
    OR NEW.quarantined_at_seq IS DISTINCT FROM OLD.quarantined_at_seq
  ) THEN
    RAISE EXCEPTION 'quarantine metadata cannot be cleared or modified outside QUARANTINED transition';
  END IF;

  IF NEW.last_evaluation_id IS DISTINCT FROM OLD.last_evaluation_id THEN
    IF OLD.status NOT IN ('DRAFT', 'EVALUATING', 'QUARANTINED') THEN
      RAISE EXCEPTION 'last_evaluation_id can only be updated while DRAFT, EVALUATING, or QUARANTINED';
    END IF;

    IF NEW.last_evaluation_id IS NOT NULL THEN
      SELECT er.capability_version_id
        INTO v_eval_cap_version_id
        FROM opc.evaluation_record er
        WHERE er.company_id = NEW.company_id
          AND er.id = NEW.last_evaluation_id;

      IF v_eval_cap_version_id IS DISTINCT FROM NEW.id THEN
        RAISE EXCEPTION 'evaluation_record % does not belong to capability_version %', NEW.last_evaluation_id, NEW.id;
      END IF;
    END IF;
  END IF;

  IF NEW.status = OLD.status THEN
    IF OLD.status = 'EVALUATING'
      AND NEW.last_evaluation_id IS NOT NULL THEN
      IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
        NEW.updated_at := clock_timestamp();
      END IF;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'capability_version same-status update is only permitted for setting last_evaluation_id during EVALUATING';
  END IF;

  IF NOT (
    (OLD.status = 'DRAFT' AND NEW.status IN ('EVALUATING', 'REJECTED'))
    OR (OLD.status = 'EVALUATING' AND NEW.status IN ('REJECTED', 'CANARY', 'QUARANTINED'))
    OR (OLD.status = 'CANARY' AND NEW.status IN ('ACTIVE', 'QUARANTINED', 'REJECTED'))
    OR (OLD.status = 'ACTIVE' AND NEW.status IN ('DEPRECATED', 'QUARANTINED'))
    OR (OLD.status = 'QUARANTINED' AND NEW.status IN ('EVALUATING', 'RETIRED'))
    OR (OLD.status = 'DEPRECATED' AND NEW.status IN ('RETIRED', 'QUARANTINED'))
  ) THEN
    RAISE EXCEPTION 'forbidden capability_version status transition from % to %', OLD.status, NEW.status;
  END IF;

  IF NEW.status = 'QUARANTINED' THEN
    NEW.quarantined_at := clock_timestamp();
    NEW.quarantined_at_seq := nextval('opc.capability_eval_order_seq');
    NEW.last_quarantined_eval_id := COALESCE(
      NEW.last_evaluation_id,
      OLD.last_evaluation_id,
      OLD.last_quarantined_eval_id
    );
  END IF;

  IF NEW.status IN ('CANARY', 'ACTIVE') THEN
    IF NEW.last_evaluation_id IS NULL THEN
      RAISE EXCEPTION 'capability_version cannot enter % without last_evaluation_id', NEW.status;
    END IF;

    SELECT er.verdict, er.reviewer_principal_id, er.eval_seq
      INTO v_eval_verdict, v_eval_reviewer_id, v_eval_seq
      FROM opc.evaluation_record er
      WHERE er.company_id = NEW.company_id
        AND er.capability_version_id = NEW.id
        AND er.id = NEW.last_evaluation_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'evaluation_record % does not belong to capability_version %', NEW.last_evaluation_id, NEW.id;
    END IF;

    IF v_eval_verdict IS DISTINCT FROM 'PASS' THEN
      RAISE EXCEPTION 'capability_version cannot enter % with evaluation verdict %', NEW.status, v_eval_verdict;
    END IF;

    IF v_eval_reviewer_id = NEW.producer_principal_id THEN
      RAISE EXCEPTION 'evaluation_record % violates producer SoD for capability_version %', NEW.last_evaluation_id, NEW.id;
    END IF;

    IF OLD.last_quarantined_eval_id IS NOT NULL
      AND NEW.last_evaluation_id = OLD.last_quarantined_eval_id THEN
      RAISE EXCEPTION 'quarantined capability_version cannot resurrect without a new post-quarantine evaluation';
    END IF;

    IF OLD.quarantined_at_seq IS NOT NULL AND v_eval_seq <= OLD.quarantined_at_seq THEN
      RAISE EXCEPTION 'quarantined capability_version cannot resurrect using pre-quarantine evaluation % (eval_seq % <= quarantined_at_seq %)',
        NEW.last_evaluation_id, v_eval_seq, OLD.quarantined_at_seq;
    END IF;
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_capability_version_guard ON opc.capability_version;
CREATE TRIGGER trg_capability_version_guard
  BEFORE INSERT OR UPDATE OR DELETE ON opc.capability_version
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_capability_version_mutation();

CREATE TABLE IF NOT EXISTS opc.evaluation_record (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  capability_version_id uuid NOT NULL,
  producer_principal_id uuid NOT NULL,
  reviewer_principal_id uuid NOT NULL,
  dataset_ref text NOT NULL CHECK (length(btrim(dataset_ref)) > 0),
  dataset_hash text NOT NULL CHECK (dataset_hash ~ '^[0-9a-f]{64}$'),
  rubric_hash text NOT NULL CHECK (rubric_hash ~ '^[0-9a-f]{64}$'),
  verdict text NOT NULL CHECK (verdict IN ('PASS', 'FAIL', 'UNKNOWN')),
  evidence_ref text,
  report_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  eval_seq bigint NOT NULL DEFAULT nextval('opc.capability_eval_order_seq'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, capability_version_id, id),
  CHECK (reviewer_principal_id <> producer_principal_id),
  FOREIGN KEY (company_id, capability_version_id) REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, capability_version_id, producer_principal_id)
    REFERENCES opc.capability_version(company_id, id, producer_principal_id),
  FOREIGN KEY (company_id, producer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, reviewer_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_evaluation_record_company_cap_ver
  ON opc.evaluation_record (company_id, capability_version_id, created_at DESC);

CREATE OR REPLACE FUNCTION opc.stamp_evaluation_record()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.eval_seq := nextval('opc.capability_eval_order_seq');
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_evaluation_record_stamp ON opc.evaluation_record;
CREATE TRIGGER trg_evaluation_record_stamp
  BEFORE INSERT ON opc.evaluation_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.stamp_evaluation_record();

DROP TRIGGER IF EXISTS trg_evaluation_record_immutable ON opc.evaluation_record;
CREATE TRIGGER trg_evaluation_record_immutable
  BEFORE UPDATE OR DELETE ON opc.evaluation_record
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'capability_version'
      AND c.conname = 'fk_capability_version_last_evaluation'
  ) THEN
    ALTER TABLE opc.capability_version
      ADD CONSTRAINT fk_capability_version_last_evaluation
      FOREIGN KEY (company_id, last_evaluation_id) REFERENCES opc.evaluation_record(company_id, id);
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
      AND t.relname = 'capability_version'
      AND c.conname = 'fk_capability_version_last_quarantined_eval'
  ) THEN
    ALTER TABLE opc.capability_version
      ADD CONSTRAINT fk_capability_version_last_quarantined_eval
      FOREIGN KEY (company_id, last_quarantined_eval_id) REFERENCES opc.evaluation_record(company_id, id);
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS opc.capability_profile_metric (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  capability_version_id uuid NOT NULL,
  evaluation_id uuid NOT NULL,
  sample_size integer NOT NULL CHECK (sample_size >= 0),
  observed_passes integer NOT NULL CHECK (observed_passes >= 0),
  unknown_count integer NOT NULL CHECK (unknown_count >= 0),
  p95_latency_ms integer NOT NULL DEFAULT 0 CHECK (p95_latency_ms >= 0),
  avg_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (avg_cost_micro_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (unknown_count <= sample_size),
  CHECK (observed_passes <= sample_size - unknown_count),
  FOREIGN KEY (company_id, capability_version_id) REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, evaluation_id) REFERENCES opc.evaluation_record(company_id, id),
  FOREIGN KEY (company_id, capability_version_id, evaluation_id)
    REFERENCES opc.evaluation_record(company_id, capability_version_id, id)
);

CREATE INDEX IF NOT EXISTS idx_capability_profile_metric_company_cap_ver
  ON opc.capability_profile_metric (company_id, capability_version_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_capability_profile_metric_immutable ON opc.capability_profile_metric;
CREATE TRIGGER trg_capability_profile_metric_immutable
  BEFORE UPDATE OR DELETE ON opc.capability_profile_metric
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.capability_release (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  capability_id uuid NOT NULL,
  capability_version_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  evaluation_id uuid,
  approver_principal_id uuid NOT NULL,
  action text NOT NULL CHECK (
    action IN ('CANARY', 'PROMOTE', 'DEPRECATE', 'QUARANTINE', 'REVOKE', 'RETIRE')
  ),
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, capability_id) REFERENCES opc.capability_identity(company_id, id),
  FOREIGN KEY (company_id, capability_version_id) REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, capability_id, capability_version_id, version)
    REFERENCES opc.capability_version(company_id, capability_id, id, version),
  FOREIGN KEY (company_id, evaluation_id) REFERENCES opc.evaluation_record(company_id, id),
  FOREIGN KEY (company_id, capability_version_id, evaluation_id)
    REFERENCES opc.evaluation_record(company_id, capability_version_id, id),
  FOREIGN KEY (company_id, approver_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_capability_release_company_cap
  ON opc.capability_release (company_id, capability_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_capability_release_immutable ON opc.capability_release;
CREATE TRIGGER trg_capability_release_immutable
  BEFORE UPDATE OR DELETE ON opc.capability_release
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.capability_head (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  capability_id uuid NOT NULL,
  active_version_id uuid,
  active_version bigint CHECK (active_version IS NULL OR active_version >= 1),
  enabled boolean NOT NULL DEFAULT false,
  quarantined boolean NOT NULL DEFAULT false,
  head_cas_version bigint NOT NULL DEFAULT 1 CHECK (head_cas_version >= 1),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (company_id, capability_id),
  CHECK (NOT (enabled = true AND quarantined = true)),
  CHECK (enabled = false OR active_version_id IS NOT NULL),
  CHECK ((active_version_id IS NULL) = (active_version IS NULL)),
  FOREIGN KEY (company_id, capability_id) REFERENCES opc.capability_identity(company_id, id),
  FOREIGN KEY (company_id, active_version_id) REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, capability_id, active_version_id, active_version)
    REFERENCES opc.capability_version(company_id, capability_id, id, version)
);

CREATE INDEX IF NOT EXISTS idx_capability_head_company_enabled
  ON opc.capability_head (company_id, enabled, quarantined);

-- ============================================================================
-- 3. Execution Experience Store (Execution RAG with Live Revocation Filtering)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.execution_experience (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  org_id uuid,
  task_id uuid,
  capability_id uuid,
  capability_version_id uuid,
  manifest_id uuid,
  scope_ref text NOT NULL CHECK (length(btrim(scope_ref)) > 0),
  purpose text NOT NULL CHECK (length(btrim(purpose)) > 0),
  rights_ref text NOT NULL CHECK (length(btrim(rights_ref)) > 0),
  outcome_kind text NOT NULL CHECK (outcome_kind IN ('SUCCESS', 'FAILURE')),
  summary_text text NOT NULL,
  sanitized_payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (cost_micro_usd >= 0),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  embedding vector(64) NOT NULL,
  embedding_index_version text NOT NULL CHECK (length(btrim(embedding_index_version)) > 0),
  search_tsv tsvector NOT NULL,
  created_by_principal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (capability_version_id IS NULL OR capability_id IS NOT NULL),
  FOREIGN KEY (company_id, org_id) REFERENCES opc.organization(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, capability_id) REFERENCES opc.capability_identity(company_id, id),
  FOREIGN KEY (company_id, capability_version_id) REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, capability_id, capability_version_id)
    REFERENCES opc.capability_version(company_id, capability_id, id),
  FOREIGN KEY (company_id, manifest_id) REFERENCES opc.agent_manifest_version(company_id, id),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_execution_experience_company_cap
  ON opc.execution_experience (company_id, capability_id);

CREATE INDEX IF NOT EXISTS idx_execution_experience_company_outcome
  ON opc.execution_experience (company_id, outcome_kind);

CREATE INDEX IF NOT EXISTS idx_execution_experience_company_index_ver
  ON opc.execution_experience (company_id, embedding_index_version);

CREATE INDEX IF NOT EXISTS idx_execution_experience_search_tsv
  ON opc.execution_experience USING gin (search_tsv);

-- IMPORTANT (Task 6): Execution RAG queries MUST pre-filter tenant, ACL, live
-- capability_head.enabled = true / quarantined = false, and embedding_index_version
-- inside a MATERIALIZED CTE before vector `<=>` or tsvector ranking.
CREATE INDEX IF NOT EXISTS idx_execution_experience_embedding_hnsw
  ON opc.execution_experience USING hnsw (embedding vector_cosine_ops);

DROP TRIGGER IF EXISTS trg_execution_experience_immutable ON opc.execution_experience;
CREATE TRIGGER trg_execution_experience_immutable
  BEFORE UPDATE OR DELETE ON opc.execution_experience
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 4. Autonomous Evolution Change Proposals & Immutable Decisions
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.change_proposal (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  proposer_principal_id uuid NOT NULL,
  implementer_principal_id uuid,
  evaluator_principal_id uuid,
  title text NOT NULL CHECK (length(btrim(title)) > 0),
  target_capability_slug text NOT NULL CHECK (length(btrim(target_capability_slug)) > 0),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'REVIEW', 'EXPERIMENT', 'CANARY', 'ACTIVE', 'REJECTED', 'QUARANTINED')
  ),
  baseline_hash text NOT NULL CHECK (baseline_hash ~ '^[0-9a-f]{64}$'),
  candidate_hash text CHECK (candidate_hash IS NULL OR candidate_hash ~ '^[0-9a-f]{64}$'),
  touched_paths_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  diff_digest text CHECK (diff_digest IS NULL OR diff_digest ~ '^[0-9a-f]{64}$'),
  rd_client_request_key text CHECK (
    rd_client_request_key IS NULL OR length(btrim(rd_client_request_key)) > 0
  ),
  rd_artifact_ref text,
  rd_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (rd_cost_micro_usd >= 0),
  eval_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (eval_cost_micro_usd >= 0),
  traffic_cap_bps integer NOT NULL DEFAULT 1000 CHECK (traffic_cap_bps BETWEEN 0 AND 10000),
  cost_cap_micro_usd bigint NOT NULL CHECK (cost_cap_micro_usd >= 0),
  target_capability_version_id uuid,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK (
    evaluator_principal_id IS NULL
    OR (
      evaluator_principal_id <> proposer_principal_id
      AND (implementer_principal_id IS NULL OR evaluator_principal_id <> implementer_principal_id)
    )
  ),
  FOREIGN KEY (company_id, proposer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, implementer_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, evaluator_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, target_capability_version_id)
    REFERENCES opc.capability_version(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_change_proposal_rd_request_key
  ON opc.change_proposal (company_id, rd_client_request_key)
  WHERE rd_client_request_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_change_proposal_company_status
  ON opc.change_proposal (company_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS opc.change_decision (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  proposal_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('REJECT', 'CANARY', 'PROMOTE', 'REVOKE')),
  decider_principal_id uuid NOT NULL,
  baseline_hash_at_decision text NOT NULL CHECK (baseline_hash_at_decision ~ '^[0-9a-f]{64}$'),
  evaluation_id uuid,
  reason text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, proposal_id) REFERENCES opc.change_proposal(company_id, id),
  FOREIGN KEY (company_id, decider_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, evaluation_id) REFERENCES opc.evaluation_record(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_change_decision_company_proposal
  ON opc.change_decision (company_id, proposal_id, created_at DESC);

CREATE OR REPLACE FUNCTION opc.guard_change_decision_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_proposer_id uuid;
  v_implementer_id uuid;
  v_evaluator_id uuid;
  v_target_cap_ver_id uuid;
  v_eval_cap_ver_id uuid;
  v_eval_verdict text;
  v_eval_reviewer_id uuid;
BEGIN
  IF NEW.decision IN ('CANARY', 'PROMOTE') THEN
    SELECT cp.proposer_principal_id,
           cp.implementer_principal_id,
           cp.evaluator_principal_id,
           cp.target_capability_version_id
      INTO v_proposer_id, v_implementer_id, v_evaluator_id, v_target_cap_ver_id
      FROM opc.change_proposal cp
      WHERE cp.company_id = NEW.company_id
        AND cp.id = NEW.proposal_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'change_proposal % not found for company %', NEW.proposal_id, NEW.company_id;
    END IF;

    IF NEW.decider_principal_id = v_proposer_id THEN
      RAISE EXCEPTION 'change_decision % violates 3-domain SoD: decider cannot be proposer', NEW.decision;
    END IF;

    IF v_implementer_id IS NOT NULL AND NEW.decider_principal_id = v_implementer_id THEN
      RAISE EXCEPTION 'change_decision % violates 3-domain SoD: decider cannot be implementer', NEW.decision;
    END IF;

    IF v_evaluator_id IS NOT NULL AND NEW.decider_principal_id = v_evaluator_id THEN
      RAISE EXCEPTION 'change_decision % violates 3-domain SoD: decider cannot be evaluator', NEW.decision;
    END IF;

    IF NEW.evaluation_id IS NOT NULL THEN
      SELECT er.capability_version_id, er.verdict, er.reviewer_principal_id
        INTO v_eval_cap_ver_id, v_eval_verdict, v_eval_reviewer_id
        FROM opc.evaluation_record er
        WHERE er.company_id = NEW.company_id
          AND er.id = NEW.evaluation_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'evaluation_record % not found for company %', NEW.evaluation_id, NEW.company_id;
      END IF;

      IF v_target_cap_ver_id IS NOT NULL AND v_eval_cap_ver_id IS DISTINCT FROM v_target_cap_ver_id THEN
        RAISE EXCEPTION 'change_decision evaluation_id % does not match proposal target_capability_version_id %',
          NEW.evaluation_id, v_target_cap_ver_id;
      END IF;

      IF v_eval_verdict IS DISTINCT FROM 'PASS' THEN
        RAISE EXCEPTION 'change_decision % cannot cite evaluation % with verdict %',
          NEW.decision, NEW.evaluation_id, v_eval_verdict;
      END IF;

      IF v_eval_reviewer_id = NEW.decider_principal_id THEN
        RAISE EXCEPTION 'change_decision % violates 3-domain SoD: decider cannot be evaluation reviewer', NEW.decision;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_change_decision_sod ON opc.change_decision;
CREATE TRIGGER trg_change_decision_sod
  BEFORE INSERT ON opc.change_decision
  FOR EACH ROW
  EXECUTE FUNCTION opc.guard_change_decision_insert();

DROP TRIGGER IF EXISTS trg_change_decision_immutable ON opc.change_decision;
CREATE TRIGGER trg_change_decision_immutable
  BEFORE UPDATE OR DELETE ON opc.change_decision
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

-- ============================================================================
-- 5. Namespace-Isolated A/B/C/Frozen-C Full-Cost Controlled Experiments
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.experiment (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  status text NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'FROZEN', 'RUNNING', 'COMPLETED', 'ABORTED')
  ),
  protocol_hash text NOT NULL CHECK (protocol_hash ~ '^[0-9a-f]{64}$'),
  dataset_ref text NOT NULL CHECK (length(btrim(dataset_ref)) > 0),
  holdout_hash text NOT NULL CHECK (holdout_hash ~ '^[0-9a-f]{64}$'),
  rubric_hash text NOT NULL CHECK (rubric_hash ~ '^[0-9a-f]{64}$'),
  max_allowed_regression_bps integer NOT NULL DEFAULT 0 CHECK (
    max_allowed_regression_bps BETWEEN 0 AND 10000
  ),
  amortization_runs integer NOT NULL DEFAULT 10 CHECK (amortization_runs >= 1),
  created_by_principal_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_experiment_company_status
  ON opc.experiment (company_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS opc.experiment_variant (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL,
  arm_code text NOT NULL CHECK (length(btrim(arm_code)) > 0),
  role text NOT NULL CHECK (role IN ('BASELINE', 'VARIANT')),
  namespace_key text NOT NULL CHECK (length(btrim(namespace_key)) > 0),
  capability_id uuid,
  capability_version_id uuid,
  rd_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (rd_cost_micro_usd >= 0),
  maintenance_cost_micro_usd bigint NOT NULL DEFAULT 0 CHECK (maintenance_cost_micro_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, experiment_id, id),
  UNIQUE (company_id, experiment_id, arm_code),
  UNIQUE (company_id, experiment_id, namespace_key),
  CHECK (capability_version_id IS NULL OR capability_id IS NOT NULL),
  FOREIGN KEY (company_id, experiment_id) REFERENCES opc.experiment(company_id, id),
  FOREIGN KEY (company_id, capability_id) REFERENCES opc.capability_identity(company_id, id),
  FOREIGN KEY (company_id, capability_version_id) REFERENCES opc.capability_version(company_id, id),
  FOREIGN KEY (company_id, capability_id, capability_version_id)
    REFERENCES opc.capability_version(company_id, capability_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_experiment_single_baseline
  ON opc.experiment_variant (company_id, experiment_id)
  WHERE role = 'BASELINE';

CREATE TABLE IF NOT EXISTS opc.experiment_assignment (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  sample_key text NOT NULL CHECK (length(btrim(sample_key)) > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, experiment_id, variant_id, id),
  UNIQUE (company_id, experiment_id, variant_id, sample_key),
  FOREIGN KEY (company_id, experiment_id) REFERENCES opc.experiment(company_id, id),
  FOREIGN KEY (company_id, variant_id) REFERENCES opc.experiment_variant(company_id, id),
  FOREIGN KEY (company_id, experiment_id, variant_id)
    REFERENCES opc.experiment_variant(company_id, experiment_id, id)
);

CREATE INDEX IF NOT EXISTS idx_experiment_assignment_company_exp_var
  ON opc.experiment_assignment (company_id, experiment_id, variant_id);

DROP TRIGGER IF EXISTS trg_experiment_assignment_immutable ON opc.experiment_assignment;
CREATE TRIGGER trg_experiment_assignment_immutable
  BEFORE UPDATE OR DELETE ON opc.experiment_assignment
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();

CREATE TABLE IF NOT EXISTS opc.experiment_outcome (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  experiment_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  verdict text NOT NULL CHECK (verdict IN ('PASS', 'FAIL', 'UNKNOWN')),
  output_sha256 text CHECK (output_sha256 IS NULL OR output_sha256 ~ '^[0-9a-f]{64}$'),
  direct_inference_micro_usd bigint NOT NULL DEFAULT 0 CHECK (direct_inference_micro_usd >= 0),
  embedding_micro_usd bigint NOT NULL DEFAULT 0 CHECK (embedding_micro_usd >= 0),
  tool_sandbox_micro_usd bigint NOT NULL DEFAULT 0 CHECK (tool_sandbox_micro_usd >= 0),
  retry_failure_micro_usd bigint NOT NULL DEFAULT 0 CHECK (retry_failure_micro_usd >= 0),
  verification_micro_usd bigint NOT NULL DEFAULT 0 CHECK (verification_micro_usd >= 0),
  duration_ms integer NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  human_minutes integer NOT NULL DEFAULT 0 CHECK (human_minutes >= 0),
  evidence_ref text,
  recorded_by_principal_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, assignment_id, revision),
  FOREIGN KEY (company_id, experiment_id) REFERENCES opc.experiment(company_id, id),
  FOREIGN KEY (company_id, variant_id) REFERENCES opc.experiment_variant(company_id, id),
  FOREIGN KEY (company_id, assignment_id) REFERENCES opc.experiment_assignment(company_id, id),
  FOREIGN KEY (company_id, experiment_id, variant_id, assignment_id)
    REFERENCES opc.experiment_assignment(company_id, experiment_id, variant_id, id),
  FOREIGN KEY (company_id, recorded_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_experiment_outcome_company_exp_var
  ON opc.experiment_outcome (company_id, experiment_id, variant_id, assignment_id, revision DESC);

DROP TRIGGER IF EXISTS trg_experiment_outcome_immutable ON opc.experiment_outcome;
CREATE TRIGGER trg_experiment_outcome_immutable
  BEFORE UPDATE OR DELETE ON opc.experiment_outcome
  FOR EACH ROW
  EXECUTE FUNCTION opc.protect_immutable_fact();
