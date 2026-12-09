-- ============================================================================
-- OPC OS Candidate Migration 0011 Rollback: Non-Superuser Roles + Forced RLS
-- ============================================================================
-- PURPOSE:
--   * Cleanly reverses `0011_rls_non_superuser_candidate.sql` inside a single atomic
--     transaction WITHOUT dropping, truncating, or altering ANY user table or tenant row,
--     and atomically removes the `0011` ledger row from `public.opc_schema_migrations` so
--     a subsequent `runMigrations` retry cleanly re-applies `0011` instead of skipping it.
--   * Idempotent: safe to run repeatedly even if partially rolled back.
--   * Role Hygiene Note: Cluster-global roles `opc_app` and `opc_runtime` are intentionally
--     revoked (never `DROP ROLE` inside a DB-scoped rollback script) so active login sessions
--     or grants in other databases on the same PostgreSQL cluster do not cause rollback errors.
--     After draining connections across all databases, operators may optionally run:
--       DROP ROLE IF EXISTS opc_app, opc_runtime;
-- ============================================================================

-- ============================================================================
-- 1. Drop All Candidate RLS Policies & Disable + Unforce RLS Across ALL `opc.*` Tables
-- ============================================================================
DO $$
DECLARE
  v_rec record;
BEGIN
  FOR v_rec IN
    SELECT c.relname AS tbl_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind = 'r'
    ORDER BY c.relname ASC
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS opc_tenant_isolation ON opc.%I', v_rec.tbl_name);
    EXECUTE format('DROP POLICY IF EXISTS opc_tenant_isolation_company ON opc.%I', v_rec.tbl_name);
    EXECUTE format('ALTER TABLE opc.%I NO FORCE ROW LEVEL SECURITY', v_rec.tbl_name);
    EXECUTE format('ALTER TABLE opc.%I DISABLE ROW LEVEL SECURITY', v_rec.tbl_name);
  END LOOP;
END
$$;

-- ============================================================================
-- 2. Drop Candidate Helper Functions (Auth, Runtime Discovery, Tenant Context)
-- ============================================================================
DROP FUNCTION IF EXISTS opc.resolve_bearer_token_rls(text);
DROP FUNCTION IF EXISTS opc.runtime_list_active_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_due_wait_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_due_queue_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_ready_step_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_due_org_sweep_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_due_proactive_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_promoted_tool_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_orphaned_reservation_company_ids();
DROP FUNCTION IF EXISTS opc.runtime_list_webhook_company_ids(text);
DROP FUNCTION IF EXISTS opc.runtime_list_diagnostic_company_ids();
DROP FUNCTION IF EXISTS opc.current_company_id();

-- ============================================================================
-- 3. Drop Candidate Index Added on `opc.phase0_fact_canary`
-- ============================================================================
DROP INDEX IF EXISTS opc.idx_phase0_fact_canary_company_id;

-- ============================================================================
-- 4. Revoke Candidate Schema, Table, Sequence & Default Privileges
-- ============================================================================
DO $$
DECLARE
  v_role text;
BEGIN
  FOREACH v_role IN ARRAY ARRAY['opc_app', 'opc_runtime'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON TABLES FROM %I', v_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON SEQUENCES FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA opc FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA opc FROM %I', v_role);
      EXECUTE format('REVOKE ALL ON SCHEMA opc FROM %I', v_role);
    END IF;
  END LOOP;
END
$$;

-- Symmetric rollback of owner-wide default function ACL from `0011` Section 3 (CrossVerify F-006):
-- Restores PostgreSQL's built-in global default `EXECUTE` privilege to `PUBLIC` for functions
-- subsequently created by `CURRENT_USER` (matching the `CURRENT_USER`-scoped `ALTER DEFAULT
-- PRIVILEGES` symmetry above).
-- OWNER-MATCHING CAVEAT: PostgreSQL keys `pg_default_acl` entries by owner role (`defaclrole`),
-- so this rollback MUST be executed as the exact same role that applied `0011` (e.g., `opc_migrator`).
-- If an administrator executes rollback under a different DBA role, they MUST additionally run
-- `ALTER DEFAULT PRIVILEGES FOR ROLE <0011_applier_role> GRANT EXECUTE ON FUNCTIONS TO PUBLIC;`
-- (and `FOR ROLE <0011_applier_role> IN SCHEMA opc REVOKE ALL ON TABLES/SEQUENCES FROM opc_app, opc_runtime`)
-- so the original applier role's `pg_default_acl` entries are cleanly reverted.
ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;

-- ============================================================================
-- 5. Atomically Remove 0011 Migration Ledger Row(s) From `public.opc_schema_migrations`
-- ============================================================================
-- Unconditionally removes the `0011` ledger entry inside the SAME rollback transaction
-- so a subsequent deployment / `runMigrations` retry cleanly re-applies `0011` instead
-- of silently skipping it while RLS remains disabled.
DO $$
BEGIN
  IF to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
    DELETE FROM public.opc_schema_migrations
     WHERE filename IN ('0011_rls_non_superuser.sql', '0011_rls_non_superuser_candidate.sql');
  END IF;
END
$$;

-- ============================================================================
-- 6. Self-Verifying Post-Rollback Assertions (Zero RLS / Policies / Helpers / 0011 Ledger Rows)
-- ============================================================================
DO $$
DECLARE
  v_total_tables integer;
  v_rls_remaining integer;
  v_policies_remaining integer;
  v_helpers_remaining integer;
  v_ledger_remaining integer := 0;
BEGIN
  SELECT count(*)::integer
    INTO v_total_tables
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind = 'r';

  IF v_total_tables < 129 THEN
    RAISE EXCEPTION
      'RLS rollback verification failed: expected at least 129 opc.* tables preserved, found %',
      v_total_tables;
  END IF;

  SELECT count(*)::integer
    INTO v_rls_remaining
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'opc'
      AND c.relkind = 'r'
      AND (c.relrowsecurity = true OR c.relforcerowsecurity = true);

  IF v_rls_remaining <> 0 THEN
    RAISE EXCEPTION
      'RLS rollback verification failed: % opc.* table(s) still have RLS enabled or forced',
      v_rls_remaining;
  END IF;

  SELECT count(*)::integer
    INTO v_policies_remaining
    FROM pg_catalog.pg_policies p
    WHERE p.schemaname = 'opc';

  IF v_policies_remaining <> 0 THEN
    RAISE EXCEPTION
      'RLS rollback verification failed: % pg_policies entry/entries remain in schema opc',
      v_policies_remaining;
  END IF;

  SELECT count(*)::integer
    INTO v_helpers_remaining
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'opc'
      AND (
        p.proname IN ('current_company_id', 'resolve_bearer_token_rls')
        OR p.proname LIKE 'runtime_list_%'
      );

  IF v_helpers_remaining <> 0 THEN
    RAISE EXCEPTION
      'RLS rollback verification failed: % of 12 candidate RLS helper function(s) still exist in schema opc',
      v_helpers_remaining;
  END IF;

  IF to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
    SELECT count(*)::integer
      INTO v_ledger_remaining
      FROM public.opc_schema_migrations
      WHERE filename IN ('0011_rls_non_superuser.sql', '0011_rls_non_superuser_candidate.sql');

    IF v_ledger_remaining <> 0 THEN
      RAISE EXCEPTION
        'RLS rollback verification failed: % 0011 migration ledger row(s) remain in public.opc_schema_migrations',
        v_ledger_remaining;
    END IF;
  END IF;
END
$$;
