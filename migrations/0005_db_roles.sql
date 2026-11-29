-- OPC OS Production Non-Owner / No-BYPASSRLS Database Roles (G02 / TRANSACTIONS.md).
-- opc_app_role: runtime application service role (NO SUPERUSER, NO BYPASSRLS, NOT schema/table owner, NO DDL/TRUNCATE).
-- opc_readonly_role: read-only diagnostic / audit role (SELECT only, NO BYPASSRLS).
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opc_app_role') THEN
    CREATE ROLE opc_app_role LOGIN PASSWORD 'opc_app_dev_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opc_readonly_role') THEN
    CREATE ROLE opc_readonly_role LOGIN PASSWORD 'opc_ro_dev_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END $$;

REVOKE ALL ON SCHEMA opc FROM PUBLIC;
REVOKE CREATE ON SCHEMA opc FROM opc_app_role, opc_readonly_role;
GRANT USAGE ON SCHEMA opc TO opc_app_role, opc_readonly_role;

-- Read-only role gets SELECT on all tables and views in opc (excluding auth_token raw hashes)
GRANT SELECT ON ALL TABLES IN SCHEMA opc TO opc_readonly_role;
REVOKE ALL ON TABLE opc.auth_token FROM opc_readonly_role;

-- App role gets controlled DML; immutable ledger tables get least-privilege grants
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA opc TO opc_app_role;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA opc FROM opc_app_role;

-- Special least-privilege rules for billing tables (BILL_ALLOCATION_PROTOCOL.md):
-- usage_allocation allows INSERT/SELECT plus UPDATE strictly on the 2 refund accumulator columns used by the core refund trigger
REVOKE UPDATE ON TABLE opc.usage_allocation FROM opc_app_role;
GRANT UPDATE (refunded_funded, refunded_overage) ON TABLE opc.usage_allocation TO opc_app_role;

-- Immutable tables: INSERT + SELECT only
-- Note: usage_entry and period_adjustment retain UPDATE privilege strictly so core billing
-- triggers can execute SELECT ... FOR UPDATE; their BEFORE UPDATE triggers enforce immutability.
REVOKE UPDATE ON TABLE
  opc.approval_revocation,
  opc.artifact_staging_manifest,
  opc.task_rework_round,
  opc.task_rework_scope_change,
  opc.run_successor,
  opc.lost_lease_decision,
  opc.reservation_finalization,
  opc.subscription_baseline,
  opc.baseline_page,
  opc.stream_delivery,
  opc.subscription_cursor,
  opc.company_constitution,
  opc.data_release_audit,
  opc.staged_object,
  opc.model_price_catalog,
  opc.founder_attention_log,
  opc.stop_inventory,
  opc.baseline_page_content
FROM opc_app_role;

-- auth_token: app role can insert/revoke tokens for its own company via authenticated commands, and resolve tokens via SECURITY DEFINER function
GRANT SELECT, INSERT, UPDATE ON TABLE opc.auth_token TO opc_app_role;
GRANT EXECUTE ON FUNCTION opc.resolve_auth_token(text) TO opc_app_role;
GRANT EXECUTE ON FUNCTION opc.map_stream_event(uuid, uuid, bigint, uuid, jsonb) TO opc_app_role;
GRANT EXECUTE ON FUNCTION opc.execution_descendant(uuid, uuid, uuid) TO opc_app_role, opc_readonly_role;

COMMIT;
