-- OPC OS Orchestration Clarification, Replan, Task Control & Diagnostics Schema (Migration 0010)
-- Depends on:
--   * migrations/0000_phase0_meta.sql .. migrations/0009_founder_threads_and_media.sql
-- Notes:
--   * Existing migrations 0000..0009 are untouched (SHA-256 checksums preserved).
--   * Every persisted table carries company_id uuid NOT NULL REFERENCES opc.company(id)
--     with composite tenant-scoped FKs.
--   * PostgreSQL RLS is NOT enabled here (reserved for M8).
--   * 100% idempotent DDL safe to apply over populated 0000..0009 databases or re-run.

-- ============================================================================
-- 1. Approval Revocation Columns & Check Constraint Update (F-002)
-- ============================================================================

ALTER TABLE opc.approval
  ADD COLUMN IF NOT EXISTS revoked_by_principal_id uuid NULL;

ALTER TABLE opc.approval
  ADD COLUMN IF NOT EXISTS revoked_reason text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'approval'
      AND c.conname = 'fk_approval_revoked_by_principal'
  ) THEN
    ALTER TABLE opc.approval
      ADD CONSTRAINT fk_approval_revoked_by_principal
      FOREIGN KEY (company_id, revoked_by_principal_id)
      REFERENCES opc.principal(company_id, id);
  END IF;
END
$$;

DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'approval'
      AND c.contype = 'c'
      AND c.conname <> 'chk_approval_issuer_or_revoked'
      AND pg_get_constraintdef(c.oid) LIKE '%PENDING%'
      AND pg_get_constraintdef(c.oid) LIKE '%issuer_id IS NOT NULL%'
  LOOP
    EXECUTE format('ALTER TABLE opc.approval DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'approval'
      AND c.conname = 'chk_approval_issuer_or_revoked'
  ) THEN
    ALTER TABLE opc.approval
      ADD CONSTRAINT chk_approval_issuer_or_revoked
      CHECK (status IN ('PENDING', 'REVOKED', 'EXPIRED') OR issuer_id IS NOT NULL);
  END IF;
END
$$;

-- ============================================================================
-- 2. Additive Task Control & Active Plan Step Columns (F-001, F-010)
-- ============================================================================

ALTER TABLE opc.task
  ADD COLUMN IF NOT EXISTS paused boolean NOT NULL DEFAULT false;

ALTER TABLE opc.task
  ADD COLUMN IF NOT EXISTS paused_reason text NULL;

ALTER TABLE opc.task
  ADD COLUMN IF NOT EXISTS paused_at timestamptz NULL;

ALTER TABLE opc.task
  ADD COLUMN IF NOT EXISTS blocked_reason text NULL;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS plan_version integer NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'step'
      AND c.conname = 'chk_step_plan_version'
  ) THEN
    ALTER TABLE opc.step
      ADD CONSTRAINT chk_step_plan_version
      CHECK (plan_version >= 1);
  END IF;
END
$$;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS in_active_plan boolean NOT NULL DEFAULT true;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS required_capabilities_json jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS required_role_ref text NULL;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS fallback_policy text NOT NULL DEFAULT 'BLOCK';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'step'
      AND c.conname = 'chk_step_fallback_policy'
  ) THEN
    ALTER TABLE opc.step
      ADD CONSTRAINT chk_step_fallback_policy
      CHECK (fallback_policy IN ('BLOCK', 'REASSIGN_QUALIFIED'));
  END IF;
END
$$;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS acceptance_criteria_json jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE opc.step
  ADD COLUMN IF NOT EXISTS blocked_reason text NULL;

CREATE INDEX IF NOT EXISTS idx_step_company_task_active_plan
  ON opc.step (company_id, task_id, in_active_plan, status);

-- ============================================================================
-- 3. Durable Clarification Requests (F-008)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.clarification_request (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  thread_id uuid NULL,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NOT NULL,
  plan_version integer NOT NULL DEFAULT 1 CHECK (plan_version >= 1),
  question text NOT NULL,
  rationale text NOT NULL,
  options_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  required_materials_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  resume_hint text NOT NULL,
  correlation_key text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ANSWERED', 'CANCELLED', 'EXPIRED')),
  answer_text text NULL,
  answer_attachment_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  answered_by_principal_id uuid NULL,
  answered_at timestamptz NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, idempotency_key),
  FOREIGN KEY (company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, answered_by_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_clarification_open_step
  ON opc.clarification_request (company_id, step_id)
  WHERE status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_clarification_task_status
  ON opc.clarification_request (company_id, task_id, status, created_at DESC);

-- ============================================================================
-- 4. Step Execution Diagnostics
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.step_execution_diagnostic (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  step_id uuid NOT NULL,
  run_id uuid NULL,
  plan_version integer NOT NULL DEFAULT 1 CHECK (plan_version >= 1),
  executor_principal_id uuid NULL,
  executor_role_ref text NULL,
  executor_manifest_version_id uuid NULL,
  selection_reason text NOT NULL,
  blocked_code text NULL,
  blocked_next_action text NULL,
  strategy_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  sources_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  acceptance_checks_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  limitations_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, executor_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_step_diag_task_step
  ON opc.step_execution_diagnostic (company_id, task_id, step_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_step_diag_step_run
  ON opc.step_execution_diagnostic (company_id, step_id, run_id);

-- ============================================================================
-- 5. Widen opc.conversation_message.mode Check Constraint
-- ============================================================================

DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'conversation_message'
      AND c.contype = 'c'
      AND c.conname <> 'chk_conversation_message_mode'
      AND pg_get_constraintdef(c.oid) LIKE '%mode%'
      AND pg_get_constraintdef(c.oid) LIKE '%clarify%'
  LOOP
    EXECUTE format('ALTER TABLE opc.conversation_message DROP CONSTRAINT %I', v_conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'opc'
      AND t.relname = 'conversation_message'
      AND c.conname = 'chk_conversation_message_mode'
  ) THEN
    ALTER TABLE opc.conversation_message
      ADD CONSTRAINT chk_conversation_message_mode
      CHECK (
        mode IS NULL OR mode IN (
          'clarify',
          'proposal',
          'status_answer',
          'qa',
          'plan_revision',
          'clarification_answered',
          'approval_guidance',
          'task_control'
        )
      );
  END IF;
END
$$;
