-- OPC OS Phase A Founder Threads & Media Attachments Schema (Migration 0009)
-- Depends on:
--   * migrations/0000_phase0_meta.sql .. migrations/0008_tier1_tier2_hardening.sql
-- Notes:
--   * Existing migrations 0000..0008 are untouched (SHA-256 checksums preserved).
--   * Every persisted table carries company_id uuid NOT NULL REFERENCES opc.company(id)
--     with composite tenant-scoped FKs.
--   * PostgreSQL RLS is NOT enabled here (reserved for M8).
--   * 100% idempotent DDL safe to apply over populated 0000..0008 databases or re-run.

-- ============================================================================
-- 1. Founder Conversation Threads
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.conversation_thread (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  created_by_principal_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('inbox', 'task')),
  task_id uuid NULL,
  title text NOT NULL,
  archived boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  CHECK ((kind = 'inbox' AND task_id IS NULL) OR (kind = 'task' AND task_id IS NOT NULL)),
  FOREIGN KEY (company_id, created_by_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_thread_company_task
  ON opc.conversation_thread (company_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_conversation_thread_principal_inbox
  ON opc.conversation_thread (company_id, created_by_principal_id, kind, archived, updated_at DESC);

-- ============================================================================
-- 2. Founder Conversation Messages
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.conversation_message (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL,
  seq_no bigint NOT NULL CHECK (seq_no >= 1),
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  author_principal_id uuid NULL,
  content text NOT NULL,
  mode text NULL CHECK (mode IS NULL OR mode IN ('clarify', 'proposal', 'status_answer')),
  request_id uuid NULL,
  request_digest text NULL CHECK (request_digest IS NULL OR request_digest ~ '^[0-9a-f]{64}$'),
  turn_state text NOT NULL DEFAULT 'COMPLETED' CHECK (turn_state IN ('CLAIMED', 'HANDED_OFF', 'COMPLETED', 'INTERRUPTED')),
  meta_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, thread_id, seq_no),
  FOREIGN KEY (company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id),
  FOREIGN KEY (company_id, author_principal_id) REFERENCES opc.principal(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_message_request_role
  ON opc.conversation_message (company_id, thread_id, request_id, role)
  WHERE request_id IS NOT NULL;

-- ============================================================================
-- 3. Durable Proposal Dispatch State Machine
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.proposal_dispatch (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  thread_id uuid NOT NULL,
  source_message_id uuid NOT NULL,
  proposal_id text NOT NULL,
  actor_principal_id uuid NOT NULL,
  phase text NOT NULL CHECK (phase IN ('PREPARED', 'CREATED', 'BOUND', 'DISPATCHED', 'FAILED')),
  create_idempotency_key text NOT NULL,
  ready_idempotency_key text NOT NULL,
  normalized_payload_json jsonb NOT NULL,
  public_proposal_json jsonb NOT NULL,
  frozen_attachment_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  task_id uuid NULL,
  task_thread_id uuid NULL,
  last_public_error text NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  UNIQUE (company_id, thread_id, proposal_id),
  FOREIGN KEY (company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id),
  FOREIGN KEY (company_id, source_message_id) REFERENCES opc.conversation_message(company_id, id),
  FOREIGN KEY (company_id, actor_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, task_thread_id) REFERENCES opc.conversation_thread(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_proposal_dispatch_company_task
  ON opc.proposal_dispatch (company_id, task_id)
  WHERE task_id IS NOT NULL;

-- ============================================================================
-- 4. Media Attachments
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.media_attachment (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  uploaded_by_principal_id uuid NOT NULL,
  thread_id uuid NULL,
  message_id uuid NULL,
  task_id uuid NULL,
  step_id uuid NULL,
  run_id uuid NULL,
  artifact_id uuid NULL,
  tool_call_id text NULL,
  direction text NOT NULL CHECK (direction IN ('input', 'output')),
  original_filename text NOT NULL,
  safe_filename text NOT NULL CHECK (safe_filename ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$'),
  media_kind text NOT NULL CHECK (media_kind IN ('image', 'video', 'audio', 'document', 'other')),
  mime_type text NOT NULL,
  byte_length bigint NOT NULL CHECK (byte_length >= 0),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  storage_ref text NOT NULL,
  meta_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id),
  FOREIGN KEY (company_id, uploaded_by_principal_id) REFERENCES opc.principal(company_id, id),
  FOREIGN KEY (company_id, thread_id) REFERENCES opc.conversation_thread(company_id, id),
  FOREIGN KEY (company_id, message_id) REFERENCES opc.conversation_message(company_id, id),
  FOREIGN KEY (company_id, task_id) REFERENCES opc.task(company_id, id),
  FOREIGN KEY (company_id, step_id) REFERENCES opc.step(company_id, id),
  FOREIGN KEY (company_id, run_id) REFERENCES opc.run(company_id, id),
  FOREIGN KEY (company_id, artifact_id) REFERENCES opc.artifact_version(company_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_media_attachment_output_idemp
  ON opc.media_attachment (company_id, step_id, run_id, tool_call_id, safe_filename)
  WHERE direction = 'output' AND run_id IS NOT NULL AND tool_call_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_media_attachment_thread
  ON opc.media_attachment (company_id, thread_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_media_attachment_task_direction
  ON opc.media_attachment (company_id, task_id, direction, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_media_attachment_step_run_direction
  ON opc.media_attachment (company_id, step_id, run_id, direction, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_media_attachment_message
  ON opc.media_attachment (company_id, message_id);

-- ============================================================================
-- 5. Media Storage Reservations (Per-Company Storage Quota Concurrency Guard)
-- ============================================================================

CREATE TABLE IF NOT EXISTS opc.media_storage_reservation (
  company_id uuid NOT NULL REFERENCES opc.company(id),
  id uuid PRIMARY KEY,
  reserved_bytes bigint NOT NULL CHECK (reserved_bytes > 0),
  status text NOT NULL CHECK (status IN ('ACTIVE', 'COMMITTED', 'RELEASED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, id)
);

CREATE INDEX IF NOT EXISTS idx_media_storage_res_active
  ON opc.media_storage_reservation (company_id, status, expires_at)
  WHERE status = 'ACTIVE';
