-- Least-privilege grants for M3 (PK12 + PK14) evolution, procurement, comparison & console tables.
BEGIN;

GRANT SELECT, INSERT ON opc.experience_threshold_config TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.experience_entry TO opc_app_role;
GRANT SELECT, INSERT ON opc.experience_usage TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.adjustment_proposal TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.mcp_procurement_record TO opc_app_role;
GRANT SELECT, INSERT ON opc.mcp_invocation_log TO opc_app_role;
GRANT SELECT, INSERT ON opc.mcp_rollback_disposition TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.comparison_study TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.comparison_weekly_record TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.founder_notification TO opc_app_role;

GRANT SELECT ON
  opc.experience_threshold_config,
  opc.experience_entry,
  opc.experience_usage,
  opc.adjustment_proposal,
  opc.mcp_procurement_record,
  opc.mcp_invocation_log,
  opc.mcp_rollback_disposition,
  opc.comparison_study,
  opc.comparison_weekly_record,
  opc.founder_notification
TO opc_readonly_role;

COMMIT;
