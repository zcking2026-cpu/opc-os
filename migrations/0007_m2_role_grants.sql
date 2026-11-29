-- Least-privilege role grants for M2 tables (maintaining G02 non-owner/no-BYPASSRLS invariants).
BEGIN;

GRANT SELECT ON
  opc.org_metadata,
  opc.role_manifest,
  opc.service_descriptor,
  opc.org_request,
  opc.task_message,
  opc.plan_revision,
  opc.task_transfer
TO opc_readonly_role;

GRANT SELECT, INSERT, UPDATE ON
  opc.org_metadata,
  opc.role_manifest,
  opc.service_descriptor,
  opc.org_request,
  opc.task_transfer
TO opc_app_role;

-- Append-only M2 evidence tables: SELECT + INSERT only (no UPDATE/DELETE)
GRANT SELECT, INSERT ON
  opc.task_message,
  opc.plan_revision
TO opc_app_role;

COMMIT;
