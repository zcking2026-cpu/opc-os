-- ============================================================================
-- OPC OS Candidate Migration 0011: Non-Superuser Roles + 129-Table Forced RLS
-- ============================================================================
-- STATUS: STAGED CANDIDATE ONLY (Founder §6 Sign-Off Required Before Promotion)
--   * Stored strictly outside active `migrations/` (`docs/migrations/0011_rls_candidate/`).
--   * Depends on: `migrations/0000_phase0_meta.sql` .. `migrations/0010_orchestration_clarification_replan.sql`.
--   * Safe to run inside a single atomic transaction (compatible with `runMigrations()`).
--   * Idempotent: safe to re-apply without mutating or losing existing tenant rows.
--
-- SECURITY & ROLE ARCHITECTURE:
--   * `opc_app`     : NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION, NOINHERIT.
--                     Granted least-privilege DML (`SELECT, INSERT, UPDATE, DELETE` — NO `TRUNCATE`,
--                     NO `DDL`, NO `opc_schema_migrations` access) on all 129 `opc.*` tables,
--                     `USAGE, SELECT` on `opc.capability_eval_order_seq`, and EXCLUSIVE `EXECUTE` on
--                     `opc.resolve_bearer_token_rls(text)` for pre-tenant HTTP/CLI bearer authentication.
--   * `opc_runtime` : NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOBYPASSRLS, NOREPLICATION, NOINHERIT.
--                     Subject to the EXACT SAME `FORCE ROW LEVEL SECURITY` policies on all 129 `opc.*`
--                     tables; NO access to `opc.resolve_bearer_token_rls(text)`; granted EXCLUSIVE
--                     `EXECUTE` on narrow `opc.runtime_list_*_company_ids()` discovery helpers that
--                     return ONLY `company_id uuid` values (zero business payloads, PII, or secrets).
--                     After discovery, `opc_runtime` MUST open a per-company transaction with
--                     `SELECT set_config('app.company_id', cid::text, true)` to process rows under RLS.
--   * Credentials   : ZERO passwords are embedded in this migration SQL. Operators provision
--                     separate LOGIN service roles (e.g., `CREATE ROLE opc_app_svc LOGIN INHERIT
--                     NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS IN ROLE opc_app`) at deploy time.
--   * Function Owner: Because all 129 tables enforce `FORCE ROW LEVEL SECURITY`, the migration role
--                     that owns `opc.resolve_bearer_token_rls` and `opc.runtime_list_*` MUST hold
--                     `BYPASSRLS` (or `SUPERUSER` in local/ephemeral dev); `opc_app` and `opc_runtime`
--                     NEVER hold `SUPERUSER` or `BYPASSRLS`.
-- ============================================================================

-- ============================================================================
-- 1. Create / Harden Non-Privileged Base Roles (`opc_app`, `opc_runtime`)
-- ============================================================================
DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['opc_app', 'opc_runtime'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format(
        'CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT',
        v_role
      );
    ELSIF EXISTS (
      SELECT 1
      FROM pg_catalog.pg_roles r
      WHERE r.rolname = v_role
        AND (
          r.rolsuper = true
          OR r.rolcreatedb = true
          OR r.rolcreaterole = true
          OR r.rolbypassrls = true
          OR r.rolreplication = true
          OR r.rolinherit = true
        )
    ) THEN
      -- Harden pre-existing role with unsafe flags (requires DBA or CREATEROLE + ADMIN OPTION)
      -- without clobbering operator LOGIN config or blocking NOSUPERUSER opc_migrator when already hardened.
      EXECUTE format(
        'ALTER ROLE %I NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT',
        v_role
      );
    END IF;
  END LOOP;
END
$$;

-- ============================================================================
-- 2. Tenant-Leading Index Hygiene (Ensure 128/128 Tenant Tables Have Leading company_id Index)
-- ============================================================================
-- Live PG16 catalog audit showed 127/128 tenant tables already have a leading `company_id` index;
-- `opc.phase0_fact_canary` (from 0000_phase0_meta.sql) is the sole exception.
CREATE INDEX IF NOT EXISTS idx_phase0_fact_canary_company_id
  ON opc.phase0_fact_canary (company_id);

-- ============================================================================
-- 3. Least-Privilege Schema, Table, Sequence & Migration Metadata Grants
-- ============================================================================
REVOKE ALL ON SCHEMA opc FROM PUBLIC;
REVOKE CREATE ON SCHEMA opc FROM opc_app, opc_runtime;
GRANT USAGE ON SCHEMA opc TO opc_app, opc_runtime;

REVOKE ALL ON ALL TABLES IN SCHEMA opc FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA opc FROM opc_app, opc_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA opc TO opc_app, opc_runtime;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA opc FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA opc FROM opc_app, opc_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA opc TO opc_app, opc_runtime;
GRANT USAGE, SELECT ON SEQUENCE opc.capability_eval_order_seq TO opc_app, opc_runtime;

-- Fail-closed owner guard before `ALTER DEFAULT PRIVILEGES` (CrossVerify F-002):
-- PostgreSQL keys `pg_default_acl` entries by `CURRENT_USER` (`defaclrole`), so applying `0011`
-- as a non-owner DBA (`postgres`/`opc_dba`) against an `opc_migrator`-owned `opc` schema would
-- write DBA-keyed default ACLs instead of hardening future `opc_migrator` objects.
DO $$
DECLARE
  v_opc_owner pg_catalog.text;
BEGIN
  SELECT pg_catalog.pg_get_userbyid(n.nspowner)
    INTO v_opc_owner
    FROM pg_catalog.pg_namespace n
    WHERE n.nspname = 'opc';

  IF v_opc_owner IS NULL THEN
    RAISE EXCEPTION
      'RLS candidate migration aborted: schema opc does not exist';
  END IF;

  IF current_user IS DISTINCT FROM v_opc_owner THEN
    RAISE EXCEPTION
      'RLS candidate migration aborted: current_user (%) must match schema opc owner (%) before ALTER DEFAULT PRIVILEGES',
      current_user,
      v_opc_owner;
  END IF;
END
$$;

-- Default privileges for any future objects created in `opc` by the migration owner role.
ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA opc GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO opc_app, opc_runtime;
ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA opc GRANT USAGE, SELECT ON SEQUENCES TO opc_app, opc_runtime;
-- Owner-wide (intentionally NOT `IN SCHEMA opc`) default function privilege hardening (CrossVerify F-006):
-- PostgreSQL grants `EXECUTE` on newly created functions to `PUBLIC` by built-in global default.
-- A schema-scoped `ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON FUNCTIONS FROM PUBLIC;`
-- does NOT suppress that built-in global `PUBLIC` `EXECUTE` grant; only owner-wide
-- `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;` prevents future functions
-- created by the migration owner role (e.g., `opc_migrator`) from becoming implicitly executable
-- by `opc_app` or `opc_runtime` via `PUBLIC`.
ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;

-- Protect schema migration history table from non-migrator tampering.
DO $$
BEGIN
  IF to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public.opc_schema_migrations FROM PUBLIC, opc_app, opc_runtime;
  END IF;
END
$$;

-- ============================================================================
-- 4. Fail-Closed Tenant Context Helper (`opc.current_company_id()`)
-- ============================================================================
-- MUST be `STABLE` (NEVER `IMMUTABLE`, which would allow cross-tenant plan caching!).
-- Returns NULL on unset, empty, or malformed `app.company_id` without raising `22P02`,
-- guaranteeing fail-closed evaluation (`company_id = NULL` -> UNKNOWN -> deny).
-- `SET search_path = pg_catalog, pg_temp` prevents PostgreSQL's implicit `pg_temp`-first
-- object resolution ahead of `pg_catalog` (GAP-RLS-01).
CREATE OR REPLACE FUNCTION opc.current_company_id()
RETURNS pg_catalog.uuid
LANGUAGE sql
STABLE
PARALLEL SAFE
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.current_setting('app.company_id', true)
         ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    THEN pg_catalog.current_setting('app.company_id', true)::pg_catalog.uuid
    ELSE NULL::pg_catalog.uuid
  END;
$$;

REVOKE ALL ON FUNCTION opc.current_company_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION opc.current_company_id() TO opc_app, opc_runtime;

-- ============================================================================
-- 5. Pre-Tenant Bearer Authentication Helper (`opc_app` ONLY)
-- ============================================================================
-- Accepts ONLY a 64-char lowercase hex SHA-256 token hash (never a raw secret).
-- Resolves active, non-revoked, non-expired token + active principal (and ACTIVE agent
-- lifecycle as defense-in-depth per GAP-RLS-07b) + ACTIVE company without weakening RLS
-- on `opc.api_token`. `scopes_json` projects active non-expired `opc.grant_record`
-- permissions for informational callers; authoritative command authorization still reloads
-- grants inside `CommandBus` under `company_guard FOR UPDATE`.
-- `SET search_path = pg_catalog, pg_temp` + explicit `opc.*`/`pg_catalog.*` qualification
-- prevents `pg_temp` domain/type shadowing privilege escalation (GAP-RLS-01).
CREATE OR REPLACE FUNCTION opc.resolve_bearer_token_rls(p_token_hash pg_catalog.text)
RETURNS TABLE (
  company_id pg_catalog.uuid,
  principal_id pg_catalog.uuid,
  kind pg_catalog.text,
  scopes_json pg_catalog.jsonb
)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    t.company_id,
    t.principal_id,
    p.kind,
    COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(g.permission ORDER BY g.permission)
        FROM opc.grant_record g
        WHERE g.company_id = t.company_id
          AND g.principal_id = t.principal_id
          AND g.revoked_at IS NULL
          AND (g.expires_at IS NULL OR g.expires_at > pg_catalog.clock_timestamp())
      ),
      '[]'::pg_catalog.jsonb
    ) AS scopes_json
  FROM opc.api_token t
  JOIN opc.principal p
    ON p.company_id = t.company_id
   AND p.id = t.principal_id
  JOIN opc.company c
    ON c.id = t.company_id
  WHERE p_token_hash IS NOT NULL
    AND p_token_hash ~ '^[0-9a-f]{64}$'
    AND t.token_hash = p_token_hash
    AND t.revoked_at IS NULL
    AND (t.expires_at IS NULL OR t.expires_at > pg_catalog.clock_timestamp())
    AND p.active = true
    AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')
    AND c.status = 'ACTIVE'
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) FROM PUBLIC;
REVOKE ALL ON FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) FROM opc_runtime;
GRANT EXECUTE ON FUNCTION opc.resolve_bearer_token_rls(pg_catalog.text) TO opc_app;

-- ============================================================================
-- 6. Narrow Cross-Company Scheduling Discovery Helpers (`opc_runtime` ONLY)
-- ============================================================================
-- Every helper below returns ONLY `company_id uuid` values (zero business payloads,
-- zero PII, zero secrets). `opc_runtime` then opens a per-company transaction with
-- `SELECT set_config('app.company_id', cid::text, true)` so all data reads/writes
-- execute under full `FORCE ROW LEVEL SECURITY`.
-- All 10 helpers pin `SET search_path = pg_catalog, pg_temp` with explicit `opc.*`
-- and `pg_catalog.*` qualification to block `pg_temp` shadowing escalation (GAP-RLS-01).

-- 6.1 Active non-stopped companies
CREATE OR REPLACE FUNCTION opc.runtime_list_active_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.id AS company_id
  FROM opc.company c
  JOIN opc.company_guard cg
    ON cg.company_id = c.id
  WHERE c.status = 'ACTIVE'
    AND cg.stopped = false
  ORDER BY c.id ASC;
$$;

-- 6.2 Companies with pending durable waits (`wakeDueWaits`)
CREATE OR REPLACE FUNCTION opc.runtime_list_due_wait_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT wr.company_id
  FROM opc.wait_registration wr
  JOIN opc.company_guard cg
    ON cg.company_id = wr.company_id
  JOIN opc.company c
    ON c.id = wr.company_id
  WHERE c.status = 'ACTIVE'
    AND cg.stopped = false
    AND wr.state = 'PENDING'
  ORDER BY wr.company_id ASC;
$$;

-- 6.3 Companies with queued or expired-reservation gateway tickets (`promoteQueuedTickets`)
CREATE OR REPLACE FUNCTION opc.runtime_list_due_queue_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT t.company_id
  FROM opc.agent_request_ticket t
  JOIN opc.company_guard cg
    ON cg.company_id = t.company_id
  JOIN opc.company c
    ON c.id = t.company_id
  WHERE c.status = 'ACTIVE'
    AND cg.stopped = false
    AND NOT EXISTS (
      SELECT 1
      FROM opc.provider_continuity_plan pcp
      WHERE pcp.company_id = t.company_id
        AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
    )
    AND (
      t.state = 'QUEUED'
      OR (
        t.state = 'RESERVED'
        AND t.dispatch_expires_at IS NOT NULL
        AND t.dispatch_expires_at <= pg_catalog.clock_timestamp()
      )
    )
  ORDER BY t.company_id ASC;
$$;

-- 6.4 Companies with ready, resumable, retry-ready, or stale-leased steps (`tickSteps`)
CREATE OR REPLACE FUNCTION opc.runtime_list_ready_step_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT s.company_id
  FROM opc.step s
  JOIN opc.task t
    ON t.company_id = s.company_id
   AND t.id = s.task_id
  JOIN opc.company_guard cg
    ON cg.company_id = s.company_id
  JOIN opc.company c
    ON c.id = s.company_id
  WHERE c.status = 'ACTIVE'
    AND cg.stopped = false
    AND t.status IN ('READY', 'ACTIVE')
    AND t.paused = false
    AND s.in_active_plan = true
    AND NOT EXISTS (
      SELECT 1
      FROM opc.provider_continuity_plan pcp
      WHERE pcp.company_id = s.company_id
        AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
    )
    AND (
      s.status IN ('READY', 'READY_TO_RESUME', 'RETRY_READY')
      OR (
        s.status IN ('LEASED', 'RUNNING')
        AND NOT EXISTS (
          SELECT 1
          FROM opc.lease l_live
          WHERE l_live.company_id = s.company_id
            AND l_live.step_id = s.id
            AND l_live.active = true
            AND l_live.revoked = false
            AND l_live.expires_at > pg_catalog.clock_timestamp()
            AND l_live.stop_epoch = cg.stop_epoch
            AND l_live.recovery_epoch = cg.recovery_epoch
        )
      )
    )
  ORDER BY s.company_id ASC;
$$;

-- 6.5 Companies with expired mailbox receipts or expired handoffs (`@opc/org` TTL sweeps)
CREATE OR REPLACE FUNCTION opc.runtime_list_due_org_sweep_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT due_org.company_id
  FROM (
    SELECT DISTINCT r.company_id
    FROM opc.mailbox_receipt r
    JOIN opc.agent_message m
      ON m.company_id = r.company_id
     AND m.id = r.message_id
    JOIN opc.company_guard cg
      ON cg.company_id = r.company_id
    JOIN opc.company c
      ON c.id = r.company_id
    WHERE c.status = 'ACTIVE'
      AND cg.stopped = false
      AND r.state IN ('PENDING', 'ACKNOWLEDGED')
      AND m.expires_at <= pg_catalog.clock_timestamp()
    UNION
    SELECT DISTINCT h.company_id
    FROM opc.handoff_record h
    JOIN opc.company_guard cg
      ON cg.company_id = h.company_id
    JOIN opc.company c
      ON c.id = h.company_id
    WHERE c.status = 'ACTIVE'
      AND cg.stopped = false
      AND h.state IN ('PROPOSED', 'ACCEPTED')
      AND h.expires_at <= pg_catalog.clock_timestamp()
  ) AS due_org
  ORDER BY due_org.company_id ASC;
$$;

-- 6.6 Companies with due proactive UTC missions (`scanProactiveUtcSlot`)
CREATE OR REPLACE FUNCTION opc.runtime_list_due_proactive_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT h.company_id
  FROM opc.initiative_head h
  JOIN opc.initiative_policy_revision p
    ON p.company_id = h.company_id
   AND p.mission_id = h.mission_id
   AND p.revision = h.revision
  JOIN opc.company_guard cg
    ON cg.company_id = h.company_id
  JOIN opc.company c
    ON c.id = h.company_id
  WHERE c.status = 'ACTIVE'
    AND cg.stopped = false
    AND h.enabled = true
    AND h.revision >= 1
    AND p.valid_from <= pg_catalog.clock_timestamp()
    AND p.valid_until > pg_catalog.clock_timestamp()
    AND h.scan_watermark <= pg_catalog.clock_timestamp()
    AND NOT EXISTS (
      SELECT 1
      FROM opc.provider_continuity_plan pcp
      WHERE pcp.company_id = h.company_id
        AND pcp.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')
    )
  ORDER BY h.company_id ASC;
$$;

-- 6.7 Companies with active/canary promoted Tool capabilities (`hydratePromotedToolsFromDb`)
CREATE OR REPLACE FUNCTION opc.runtime_list_promoted_tool_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT ch.company_id
  FROM opc.capability_head ch
  JOIN opc.capability_version cv
    ON cv.company_id = ch.company_id
   AND cv.id = ch.active_version_id
  JOIN opc.company c
    ON c.id = ch.company_id
  WHERE c.status = 'ACTIVE'
    AND ch.enabled = true
    AND ch.quarantined = false
    AND cv.kind = 'Tool'
    AND cv.status IN ('ACTIVE', 'CANARY')
  ORDER BY ch.company_id ASC;
$$;

-- 6.8 Companies with orphaned background HELD budget reservations (allowed even when stopped)
CREATE OR REPLACE FUNCTION opc.runtime_list_orphaned_reservation_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT r.company_id
  FROM opc.reservation r
  JOIN opc.company_guard cg
    ON cg.company_id = r.company_id
  JOIN opc.company c
    ON c.id = r.company_id
  WHERE c.status = 'ACTIVE'
    AND r.status = 'HELD'
    AND r.step_id IS NOT NULL
    AND r.risk = 0
    AND r.held > 0
    AND NOT EXISTS (
      SELECT 1
      FROM opc.lease l
      WHERE l.company_id = r.company_id
        AND l.step_id = r.step_id
        AND l.active = true
        AND l.revoked = false
        AND l.expires_at > pg_catalog.clock_timestamp()
        AND l.stop_epoch = cg.stop_epoch
        AND l.recovery_epoch = cg.recovery_epoch
    )
  ORDER BY r.company_id ASC;
$$;

-- 6.9 Companies with active outbox webhook subscriptions (allowed even when stopped for stop alerts)
CREATE OR REPLACE FUNCTION opc.runtime_list_webhook_company_ids(
  p_purpose pg_catalog.text DEFAULT 'system.webhook_outbox'
)
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT es.company_id
  FROM opc.event_subscription es
  JOIN opc.company c
    ON c.id = es.company_id
  WHERE c.status = 'ACTIVE'
    AND es.status = 'ACTIVE'
    AND es.purpose = p_purpose
  ORDER BY es.company_id ASC;
$$;

-- 6.10 Companies with blocked-step diagnostic candidates (`#diagnoseBlockedReadySteps`)
-- Unlike `runtime_list_ready_step_company_ids()`, intentionally INCLUDES paused tasks (`t.paused = true`)
-- and continuity-degraded companies (`SAFE_STOP` / `READ_ONLY` / `CORE_ONLY`) so blocked-step diagnostics
-- (`apps/server/src/background-runtime.ts:11070-11338`) can evaluate `TASK_PAUSED` and `CONTINUITY_DEGRADED`
-- inside per-company RLS transactions.
CREATE OR REPLACE FUNCTION opc.runtime_list_diagnostic_company_ids()
RETURNS TABLE (company_id pg_catalog.uuid)
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT DISTINCT s.company_id
  FROM opc.step s
  JOIN opc.task t
    ON t.company_id = s.company_id
   AND t.id = s.task_id
  JOIN opc.company_guard cg
    ON cg.company_id = s.company_id
  JOIN opc.company c
    ON c.id = s.company_id
  WHERE c.status = 'ACTIVE'
    AND cg.stopped = false
    AND t.status IN ('READY', 'ACTIVE')
    AND s.in_active_plan = true
    AND s.status IN ('READY', 'READY_TO_RESUME', 'RETRY_READY')
    AND NOT EXISTS (
      SELECT 1
      FROM opc.lease l
      WHERE l.company_id = s.company_id
        AND l.step_id = s.id
        AND l.active = true
        AND l.revoked = false
        AND l.expires_at > pg_catalog.clock_timestamp()
        AND l.stop_epoch = cg.stop_epoch
        AND l.recovery_epoch = cg.recovery_epoch
    )
    AND NOT EXISTS (
      SELECT 1
      FROM opc.step_dependency sd
      JOIN opc.step dep
        ON dep.company_id = sd.company_id
       AND dep.id = sd.depends_on_step_id
      WHERE sd.company_id = s.company_id
        AND sd.step_id = s.id
        AND dep.in_active_plan = true
        AND dep.status <> 'SUCCEEDED'
    )
  ORDER BY s.company_id ASC;
$$;

REVOKE ALL ON FUNCTION opc.runtime_list_active_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_due_wait_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_due_queue_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_ready_step_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_due_org_sweep_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_due_proactive_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_promoted_tool_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_orphaned_reservation_company_ids() FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_webhook_company_ids(pg_catalog.text) FROM PUBLIC, opc_app;
REVOKE ALL ON FUNCTION opc.runtime_list_diagnostic_company_ids() FROM PUBLIC, opc_app;

GRANT EXECUTE ON FUNCTION opc.runtime_list_active_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_due_wait_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_due_queue_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_ready_step_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_due_org_sweep_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_due_proactive_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_promoted_tool_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_orphaned_reservation_company_ids() TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_webhook_company_ids(pg_catalog.text) TO opc_runtime;
GRANT EXECUTE ON FUNCTION opc.runtime_list_diagnostic_company_ids() TO opc_runtime;

-- ============================================================================
-- 7. Enable + Force Row Level Security Across ALL 129 `opc.*` Tables
-- ============================================================================

-- 7.1 Tenant root table: `opc.company` (PK `id` IS the tenant identifier)
ALTER TABLE opc.company ENABLE ROW LEVEL SECURITY;
ALTER TABLE opc.company FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS opc_tenant_isolation_company ON opc.company;
CREATE POLICY opc_tenant_isolation_company
  ON opc.company
  AS PERMISSIVE
  FOR ALL
  TO opc_app, opc_runtime
  USING (id = opc.current_company_id())
  WITH CHECK (id = opc.current_company_id());

-- 7.2 All 128 tenant-scoped tables (ordinary + partitioned per GAP-RLS-07a) having `company_id uuid NOT NULL`
DO $$
DECLARE
  v_rec record;
  v_has_valid_company_id boolean;
BEGIN
  FOR v_rec IN
    SELECT c.oid AS rel_oid, c.relname AS tbl_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind IN ('r', 'p')
      AND c.relname <> 'company'
    ORDER BY c.relname ASC
  LOOP
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = v_rec.rel_oid
        AND a.attname = 'company_id'
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attnotnull = true
        AND a.atttypid = 'pg_catalog.uuid'::regtype
    )
    INTO v_has_valid_company_id;

    IF NOT v_has_valid_company_id THEN
      RAISE EXCEPTION
        'RLS candidate migration aborted: table opc.% lacks non-nullable uuid column company_id',
        v_rec.tbl_name;
    END IF;

    EXECUTE format('ALTER TABLE opc.%I ENABLE ROW LEVEL SECURITY', v_rec.tbl_name);
    EXECUTE format('ALTER TABLE opc.%I FORCE ROW LEVEL SECURITY', v_rec.tbl_name);
    EXECUTE format('DROP POLICY IF EXISTS opc_tenant_isolation ON opc.%I', v_rec.tbl_name);
    EXECUTE format(
      'CREATE POLICY opc_tenant_isolation ON opc.%I AS PERMISSIVE FOR ALL TO opc_app, opc_runtime USING (company_id = opc.current_company_id()) WITH CHECK (company_id = opc.current_company_id())',
      v_rec.tbl_name
    );
  END LOOP;
END
$$;

-- ============================================================================
-- 8. Self-Verifying Post-Migration Catalog Assertions (Fail-Closed Atomic Gate)
-- ============================================================================
DO $$
DECLARE
  v_total_tables integer;
  v_missing_rls integer;
  v_missing_policy integer;
  v_non_tenant_fks integer;
  v_base_roles integer;
  v_unsafe_roles integer;
  v_runtime_helpers integer;
  v_candidate_helpers integer;
  v_unsafe_search_path integer;
  v_non_owner_definers integer;
  v_opc_owner_name pg_catalog.text;
  v_owner_has_bypassrls boolean;
BEGIN
  SELECT count(*)::integer
    INTO v_total_tables
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind IN ('r', 'p');

  IF v_total_tables < 129 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: expected at least 129 opc.* base tables, found %',
      v_total_tables;
  END IF;

  SELECT count(*)::integer
    INTO v_missing_rls
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind IN ('r', 'p')
      AND (c.relrowsecurity IS DISTINCT FROM true OR c.relforcerowsecurity IS DISTINCT FROM true);

  IF v_missing_rls <> 0 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: % opc.* table(s) lack ENABLE + FORCE ROW LEVEL SECURITY',
      v_missing_rls;
  END IF;

  SELECT count(*)::integer
    INTO v_missing_policy
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind IN ('r', 'p')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policies p
        WHERE p.schemaname = 'opc'
          AND p.tablename = c.relname
      );

  IF v_missing_policy <> 0 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: % opc.* table(s) have no pg_policies entry',
      v_missing_policy;
  END IF;

  SELECT count(*)::integer
    INTO v_non_tenant_fks
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = rel.relnamespace
    WHERE n.nspname = 'opc'
      AND con.contype = 'f'
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(con.conkey) AS ck(attnum)
        JOIN pg_catalog.pg_attribute a
          ON a.attrelid = con.conrelid
         AND a.attnum = ck.attnum
        WHERE a.attname = 'company_id'
      );

  IF v_non_tenant_fks <> 0 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: % foreign key(s) in opc omit company_id',
      v_non_tenant_fks;
  END IF;

  SELECT count(*)::integer
    INTO v_base_roles
    FROM pg_catalog.pg_roles r
    WHERE r.rolname IN ('opc_app', 'opc_runtime');

  IF v_base_roles <> 2 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: expected exactly 2 base roles (opc_app, opc_runtime), found %',
      v_base_roles;
  END IF;

  SELECT count(*)::integer
    INTO v_unsafe_roles
    FROM pg_catalog.pg_roles r
    WHERE r.rolname IN ('opc_app', 'opc_runtime')
      AND (
        r.rolsuper = true
        OR r.rolbypassrls = true
        OR r.rolcreatedb = true
        OR r.rolcreaterole = true
        OR r.rolreplication = true
        OR r.rolinherit = true
      );

  IF v_unsafe_roles <> 0 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: % base role(s) carry forbidden elevated privileges or INHERIT',
      v_unsafe_roles;
  END IF;

  SELECT count(*)::integer
    INTO v_runtime_helpers
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opc'
      AND p.proname LIKE 'runtime_list_%';

  IF v_runtime_helpers <> 10 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: expected 10 opc.runtime_list_* discovery helpers, found %',
      v_runtime_helpers;
  END IF;

  SELECT count(*)::integer
    INTO v_candidate_helpers
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opc'
      AND (
        p.proname IN ('current_company_id', 'resolve_bearer_token_rls')
        OR p.proname LIKE 'runtime_list_%'
      );

  IF v_candidate_helpers <> 12 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: expected 12 candidate RLS helper functions in schema opc, found %',
      v_candidate_helpers;
  END IF;

  -- GAP-RLS-01 fail-closed gate: every candidate helper MUST explicitly pin `search_path=pg_catalog, pg_temp`
  -- in `pg_proc.proconfig` so `pg_temp` can never be searched ahead of `pg_catalog`.
  SELECT count(*)::integer
    INTO v_unsafe_search_path
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opc'
      AND (
        p.proname IN ('current_company_id', 'resolve_bearer_token_rls')
        OR p.proname LIKE 'runtime_list_%'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(COALESCE(p.proconfig, ARRAY[]::pg_catalog.text[])) AS cfg(entry)
        WHERE cfg.entry = 'search_path=pg_catalog, pg_temp'
      );

  IF v_unsafe_search_path <> 0 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: % of 12 candidate RLS helper function(s) lack search_path=pg_catalog, pg_temp in proconfig',
      v_unsafe_search_path;
  END IF;

  -- CrossVerify F-002 fail-closed gate:
  -- 1. All 11 SECURITY DEFINER helpers MUST be owned by schema `opc` owner (`p.proowner = n.nspowner`).
  -- 2. That owner role MUST carry `rolbypassrls = true OR rolsuper = true` so `FORCE ROW LEVEL SECURITY`
  --    does not block pre-tenant bearer auth or scheduler discovery.
  SELECT count(*)::integer
    INTO v_non_owner_definers
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opc'
      AND (
        p.proname = 'resolve_bearer_token_rls'
        OR p.proname LIKE 'runtime_list_%'
      )
      AND (p.proowner IS DISTINCT FROM n.nspowner OR p.prosecdef IS DISTINCT FROM true);

  IF v_non_owner_definers <> 0 THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: % of 11 SECURITY DEFINER helper function(s) are not SECURITY DEFINER owned by schema opc owner',
      v_non_owner_definers;
  END IF;

  SELECT pg_catalog.pg_get_userbyid(r.oid), (r.rolbypassrls = true OR r.rolsuper = true)
    INTO v_opc_owner_name, v_owner_has_bypassrls
    FROM pg_catalog.pg_namespace n
    JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner
    WHERE n.nspname = 'opc';

  IF v_owner_has_bypassrls IS DISTINCT FROM true THEN
    RAISE EXCEPTION
      'RLS candidate verification failed: definer owner (%) lacks BYPASSRLS or SUPERUSER required under FORCE ROW LEVEL SECURITY',
      COALESCE(v_opc_owner_name, '<missing>');
  END IF;
END
$$;
