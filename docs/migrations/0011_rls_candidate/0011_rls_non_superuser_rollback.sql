-- ============================================================================
-- OPC OS Candidate Migration 0011 Rollback: Non-Superuser Roles + Forced RLS
-- ============================================================================
-- PURPOSE:
--   * Cleanly reverses `0011_rls_non_superuser_candidate.sql` inside ONE single
--     server-side atomic `DO $$ ... END $$;` statement WITHOUT dropping, truncating,
--     or altering ANY user table or tenant row, and atomically removes the `0011`
--     ledger row from `public.opc_schema_migrations` so a subsequent `runMigrations`
--     retry cleanly re-applies `0011` instead of skipping it.
--   * Single-Statement Server-Side Atomicity (CrossVerify F-001):
--     - The entire rollback script (Sections 0..6) is consolidated into ONE single
--       top-level `DO $$ ... END $$;` statement with zero internal `BEGIN`/`COMMIT`.
--     - Even an accidental plain `psql -f 0011_rls_non_superuser_rollback.sql`
--       WITHOUT `-v ON_ERROR_STOP=1` or `--single-transaction` (`-1`) executes as a
--       single atomic server-side statement, rolling back cleanly with ZERO partial
--       mutations on any failure (e.g., Section 0 owner mismatch), AND remains 100%
--       compatible with Node/`pg` `withTransaction(...)`.
--     - Operators MUST still invoke `psql` with `-v ON_ERROR_STOP=1 --single-transaction`
--       so `psql` returns a nonzero OS exit status on failure:
--         psql "$OPC_ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--           -f docs/migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql
--   * Idempotent: safe to run repeatedly even if partially rolled back.
--   * Role Hygiene Note: Cluster-global roles `opc_app` and `opc_runtime` are intentionally
--     revoked (never `DROP ROLE` inside a DB-scoped rollback script) so active login sessions
--     or grants in other databases on the same PostgreSQL cluster do not cause rollback errors.
--     After draining connections across all databases, operators may optionally run:
--       DROP ROLE IF EXISTS opc_app, opc_runtime;
-- ============================================================================

DO $$
BEGIN
  -- ==========================================================================
  -- 0. Pre-Flight Owner Guard (`GAP-RLS-02`)
  -- ==========================================================================
  -- PostgreSQL keys `pg_default_acl` entries by role (`defaclrole`), so running
  -- rollback as a role other than the `opc` schema owner (e.g. `postgres`/`opc_dba`
  -- when schema `opc` is owned by `opc_migrator`) would silently no-op
  -- `ALTER DEFAULT PRIVILEGES` in Section 4. Because the entire script is one
  -- atomic `DO` statement, failing closed here aborts the whole rollback with
  -- ZERO partial RLS or catalog mutations even under plain `psql -f`.
  DECLARE
    v_opc_owner pg_catalog.text;
  BEGIN
    SELECT pg_catalog.pg_get_userbyid(n.nspowner)
      INTO v_opc_owner
      FROM pg_catalog.pg_namespace n
      WHERE n.nspname = 'opc';

    IF v_opc_owner IS NULL THEN
      RAISE EXCEPTION
        'RLS rollback aborted: schema opc does not exist';
    END IF;

    IF current_user IS DISTINCT FROM v_opc_owner THEN
      RAISE EXCEPTION
        'RLS rollback aborted: current_user (%) must match schema opc owner (%) so ALTER DEFAULT PRIVILEGES cleanly reverts 0011 pg_default_acl entries',
        current_user,
        v_opc_owner;
    END IF;
  END;

  -- ==========================================================================
  -- 1. Drop All Candidate RLS Policies & Disable + Unforce RLS Across ALL `opc.*` Tables
  -- ==========================================================================
  DECLARE
    v_rec record;
  BEGIN
    FOR v_rec IN
      SELECT c.relname AS tbl_name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'opc'
        AND c.relkind IN ('r', 'p')
      ORDER BY c.relname ASC
    LOOP
      EXECUTE format('DROP POLICY IF EXISTS opc_tenant_isolation ON opc.%I', v_rec.tbl_name);
      EXECUTE format('DROP POLICY IF EXISTS opc_tenant_isolation_company ON opc.%I', v_rec.tbl_name);
      EXECUTE format('ALTER TABLE opc.%I NO FORCE ROW LEVEL SECURITY', v_rec.tbl_name);
      EXECUTE format('ALTER TABLE opc.%I DISABLE ROW LEVEL SECURITY', v_rec.tbl_name);
    END LOOP;
  END;

  -- ==========================================================================
  -- 2. Drop Candidate Helper Functions (Auth, Runtime Discovery, Tenant Context)
  -- ==========================================================================
  EXECUTE 'DROP FUNCTION IF EXISTS opc.resolve_bearer_token_rls(pg_catalog.text)';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_active_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_due_wait_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_due_queue_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_ready_step_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_due_org_sweep_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_due_proactive_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_promoted_tool_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_orphaned_reservation_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_webhook_company_ids(pg_catalog.text)';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.runtime_list_diagnostic_company_ids()';
  EXECUTE 'DROP FUNCTION IF EXISTS opc.current_company_id()';

  -- ==========================================================================
  -- 3. Drop Candidate Index Added on `opc.phase0_fact_canary`
  -- ==========================================================================
  EXECUTE 'DROP INDEX IF EXISTS opc.idx_phase0_fact_canary_company_id';

  -- ==========================================================================
  -- 4. Revoke Candidate Schema, Table, Sequence & Default Privileges
  -- ==========================================================================
  -- Explicit owner guard right before `ALTER DEFAULT PRIVILEGES` (`GAP-RLS-02`):
  -- guarantees `current_user` strictly matches `opc` schema owner (`defaclrole`) so
  -- default privilege revokes/grants below can never silently no-op on a wrong role.
  DECLARE
    v_opc_owner pg_catalog.text;
    v_role pg_catalog.text;
  BEGIN
    SELECT pg_catalog.pg_get_userbyid(n.nspowner)
      INTO v_opc_owner
      FROM pg_catalog.pg_namespace n
      WHERE n.nspname = 'opc';

    IF v_opc_owner IS NULL OR current_user IS DISTINCT FROM v_opc_owner THEN
      RAISE EXCEPTION
        'RLS rollback aborted before ALTER DEFAULT PRIVILEGES: current_user (%) must match schema opc owner (%)',
        current_user,
        COALESCE(v_opc_owner, '<missing>');
    END IF;

    FOREACH v_role IN ARRAY ARRAY['opc_app', 'opc_runtime'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = v_role) THEN
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON TABLES FROM %I', v_role);
        EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON SEQUENCES FROM %I', v_role);
        EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA opc FROM %I', v_role);
        EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA opc FROM %I', v_role);
        EXECUTE format('REVOKE ALL ON SCHEMA opc FROM %I', v_role);
      END IF;
    END LOOP;

    -- Symmetric rollback of owner-wide default function ACL from `0011` Section 3 (CrossVerify F-006):
    -- Restores PostgreSQL's built-in global default `EXECUTE` privilege to `PUBLIC` for functions
    -- subsequently created by `CURRENT_USER` (enforced equal to schema `opc` owner by the guards above).
    EXECUTE 'ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC';
  END;

  -- ==========================================================================
  -- 5. Atomically Remove 0011 Migration Ledger Row(s) From `public.opc_schema_migrations`
  -- ==========================================================================
  -- Unconditionally removes the `0011` ledger entry inside the SAME atomic rollback
  -- so a subsequent deployment / `runMigrations` retry cleanly re-applies `0011`
  -- instead of silently skipping it while RLS remains disabled.
  IF pg_catalog.to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
    EXECUTE 'DELETE FROM public.opc_schema_migrations WHERE filename IN (''0011_rls_non_superuser.sql'', ''0011_rls_non_superuser_candidate.sql'')';
  END IF;

  -- ==========================================================================
  -- 6. Self-Verifying Post-Rollback Assertions (Zero RLS / Policies / Helpers / 0011 Ledger / Stale Default ACLs)
  -- ==========================================================================
  -- BEGIN_SECTION_6_GATE
  DECLARE
    v_total_tables integer;
    v_rls_remaining integer;
    v_policies_remaining integer;
    v_helpers_remaining integer;
    v_ledger_remaining integer := 0;
    v_opc_nsp_oid oid;
    v_opc_owner_oid oid;
    v_lingering_role_default_acls integer;
    v_lingering_func_revokes integer;
  BEGIN
    SELECT count(*)::integer
      INTO v_total_tables
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'opc'
        AND c.relkind IN ('r', 'p');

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
        AND c.relkind IN ('r', 'p')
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

    IF pg_catalog.to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
      EXECUTE 'SELECT count(*)::integer FROM public.opc_schema_migrations WHERE filename IN (''0011_rls_non_superuser.sql'', ''0011_rls_non_superuser_candidate.sql'')'
        INTO v_ledger_remaining;

      IF v_ledger_remaining <> 0 THEN
        RAISE EXCEPTION
          'RLS rollback verification failed: % 0011 migration ledger row(s) remain in public.opc_schema_migrations',
          v_ledger_remaining;
      END IF;
    END IF;

    -- GAP-RLS-02 fail-closed `pg_default_acl` verification for schema `opc` owner:
    -- 1. Zero lingering `opc_app`/`opc_runtime` table or sequence default grants.
    -- 2. Zero lingering owner-wide function `PUBLIC` EXECUTE revokes.
    SELECT n.oid, n.nspowner
      INTO v_opc_nsp_oid, v_opc_owner_oid
      FROM pg_catalog.pg_namespace n
      WHERE n.nspname = 'opc';

    SELECT count(*)::integer
      INTO v_lingering_role_default_acls
      FROM pg_catalog.pg_default_acl d
      CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) AS acl
      JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
      WHERE d.defaclrole = v_opc_owner_oid
        AND d.defaclnamespace IN (0, v_opc_nsp_oid)
        AND d.defaclobjtype IN ('r', 'S')
        AND r.rolname IN ('opc_app', 'opc_runtime');

    IF v_lingering_role_default_acls <> 0 THEN
      RAISE EXCEPTION
        'RLS rollback verification failed: % lingering opc_app/opc_runtime table/sequence pg_default_acl grant(s) remain for schema opc owner',
        v_lingering_role_default_acls;
    END IF;

    SELECT count(*)::integer
      INTO v_lingering_func_revokes
      FROM pg_catalog.pg_default_acl d
      WHERE d.defaclrole = v_opc_owner_oid
        AND d.defaclnamespace = 0
        AND d.defaclobjtype = 'f'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.aclexplode(d.defaclacl) AS acl
          WHERE acl.grantee = 0
            AND acl.privilege_type = 'EXECUTE'
        );

    IF v_lingering_func_revokes <> 0 THEN
      RAISE EXCEPTION
        'RLS rollback verification failed: % owner-wide function PUBLIC EXECUTE revoke(s) remain in pg_default_acl for schema opc owner',
        v_lingering_func_revokes;
    END IF;
  END;
  -- END_SECTION_6_GATE
END
$$;
