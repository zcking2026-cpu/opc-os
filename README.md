# OPC OS — Self-Evolving One-Person Company OS (M0 + M1 + M2 + M3 + M4)

Built from the `OPC-OS-v1.3.2-draft` engineering baseline (`docs/spec-v1.3.2/`), implementing and verifying all 22 core gates (`G01`–`G22`, plus `S1`/`S2` and `FT-16`).

## Scope Delivered (M0–M4)

- **M0 (`PK00`–`PK03`, Gates `G01`–`G04`)**:
  - Verbatim `CORE_SCHEMA.sql` + `BILLING_EXTENSION.sql` + `EVENT_RECOVERY.sql` + additive runtime schema + non-owner/no-BYPASSRLS DB roles (`opc_app_role`, `opc_readonly_role`) verified on PostgreSQL 16 (`migrations/0001`–`0011`, **87 `opc.*` tables**, 100% `FORCE ROW LEVEL SECURITY`).
  - All 8 spec SQL fixtures, `check_revision.py` (230 requirements / 18 DAG packages / 155 state transitions / OpenAPI 3.1 / 16 JSON Schemas), and 31 reference unit tests verified.
  - Adapter capability probe matrix (`G03`) and restricted subprocess sandbox isolation (`G04`).
- **M1 (`PK04`–`PK09`, Gates `G05`–`G16`)**:
  - Auth, Grants & M30 zero-LLM bootstrap; Task/Run/Step/Lease/Rework engine (`G05`, `G08`); hierarchical budget, official model pricing & billing ledger (`G06`, `G07`, `G13`); ActionIntent, DirectionGrant, `HANDOFF_MARKED` egress, Reconciler & Company Stop (`G09`–`G11`); authorized event subscriptions (`G12`), DataReleaseGate (`G16`), profile scoring (`G14`–`G15`), live GPT series Model Gateway, MCP Gateway, and all 17 OpenAPI 3.1 endpoints.
- **M2 (`PK10`, Gate `G17` + `S1`/`S2`)**:
  - Preset static 3-org hierarchy (`Executive`, `Media`, `CapabilityProcurement`), recursive acyclic org tree & LCA computation, deterministic Role Manifest Compiler (`AGT-002`), cross-org `REQUEST` routing (`G17-01`–`G17-04`), PlanRevision redirect (`G17-05`), Step reassign preserving `accountable_owner` (`G17-06`), concurrent CAS `TRANSFER` handover (`G17-07`), and cross-root shared service admission & sealing (`S1`/`S2`).
- **M3 (`PK12` + `PK14`, Gates `G18`–`G20` + `FT-16` + `M27` Founder Console)**:
  - External MCP capability acquisition order, credential-free sandbox trial, prompt-injection & payment blocking, approval-before-credential ordering (`G18`), and bad-version quarantine + item-by-item in-flight rollback disposition (`FT-16`).
  - Non-deletable 3-state experience ledger (`OBSERVING`/`ESTABLISHED`/`REVOKED`), delivery traceability, four-level adjustment governance (`G19`), comparability-gated before/after evaluator (`G20`), live GPT Media workflow (`T3` + independent `VERIFIER`), and built-in Founder Console Web UI (`GET /console`).
- **M4 (`PK15` + `PK16`, Gates `G21`–`G22` + `SR-09` + `M33` Governance)**:
  - **Disaster Recovery & Old-Site Fencing (`G21` / `SR-09` / `AC-M24`)**: Secret-free backup manifest capture, fail-closed `READ_ONLY_BLOCKED` when old site is unfenced, monotonic `recovery_epoch` bound directly into `opc.resolve_auth_token` (atomically invalidating all old-site credentials on recovery), artifact SHA-256 verification, zero-egress replay reconciliation of late action receipts & bills, fresh credential reissue, and real measured `rpo_seconds`/`rto_seconds` reports.
  - **Commercial Ledger (`G22` / `AC-M21` / `AC-M22`)**: Authorized `customer_commitment` ledger (blocking org retirement until handover), strict separation of `ESTIMATED`/`CONTRACTED`/`SETTLED`/`CASH_RECEIVED` and `is_simulated` forecasts (preventing simulation from becoming real revenue or inflating budget cap), and linked, idempotent, capped refunds.
  - **Operational Governance (`M33 §2–§4`)**: Decision Protocol with same-model consensus deduplication & immutable outcome backfill, bounded Initiative Protocol (dedup cooldown + derivation depth cap), and Project lifecycle blocking `CLOSING -> CLOSED` while open commitments remain.

## Quickstart

```powershell
# 1. Start PostgreSQL 16
docker compose up -d --wait

# 2. Apply and verify all migrations (0001-0011)
.\.venv\Scripts\opc.exe migrate
.\.venv\Scripts\opc.exe verify-migrations

# 3. Bootstrap a company with zero LLM dependencies (M30)
.\.venv\Scripts\opc.exe bootstrap --name "My OPC" --budget 50000000 --unit micro-USD --weekly-cap 60

# 4. Run the Control Plane + Founder Console (open http://127.0.0.1:8090/console)
.\.venv\Scripts\opc.exe serve --host 127.0.0.1 --port 8090

# 5. Run the complete M0–M4 verification suite (G01-G22 + S1/S2 + FT-16)
.\.venv\Scripts\python.exe -m pytest -v
```
