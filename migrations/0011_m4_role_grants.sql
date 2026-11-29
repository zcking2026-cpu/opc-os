-- Least-privilege grants for M4 (PK15 + PK16) DR, commercial ledger & governance tables.
BEGIN;

GRANT SELECT, INSERT, UPDATE ON opc.recovery_drill_record TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.customer_commitment TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.commercial_revenue_entry TO opc_app_role;
GRANT SELECT, INSERT ON opc.commercial_refund_entry TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.decision_case TO opc_app_role;
GRANT SELECT, INSERT ON opc.decision_opinion TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.initiative_proposal TO opc_app_role;
GRANT SELECT, INSERT, UPDATE ON opc.project_record TO opc_app_role;

GRANT SELECT ON
  opc.recovery_drill_record,
  opc.customer_commitment,
  opc.commercial_revenue_entry,
  opc.commercial_refund_entry,
  opc.decision_case,
  opc.decision_opinion,
  opc.initiative_proposal,
  opc.project_record
TO opc_readonly_role;

COMMIT;
