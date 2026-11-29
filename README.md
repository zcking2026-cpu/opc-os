# OPC OS — Self-Evolving One-Person Company OS (M0 + M1 + M2 + M3)

Built from the `OPC-OS-v1.3.2-draft` engineering baseline (`docs/spec-v1.3.2/`).

## Scope Delivered (M0 + M1 + M2 + M3)

- **M0 (`PK00`–`PK03`, Gates `G01`–`G04`)**:
  - Verbatim `CORE_SCHEMA.sql` + `BILLING_EXTENSION.sql` + `EVENT_RECOVERY.sql` + additive runtime schema + non-owner/no-BYPASSRLS DB roles (`opc_app_role`, `opc_readonly_role`) verified on PostgreSQL 16 (`migrations/0001`–`0009`, 79 `opc.*` tables with `FORCE ROW LEVEL SECURITY`).
  - All 8 spec SQL fixtures, `check_revision.py` (230 requirements / 18 DAG packages / 155 state transitions / OpenAPI 3.1 / 16 JSON Schemas), and 31 reference unit tests verified.
  - Adapter capability probe matrix (`G03`) and restricted subprocess sandbox isolation (`G04`).
- **M1 (`PK04`–`PK09`, Gates `G05`–`G16`)**:
  - **Auth, Grants & M30 No-Model Bootstrap**: Server-derived Bearer auth (`opc.resolve_auth_token`), restrictive-intersection Grant delegation & revocation, zero-LLM company bootstrap, and founder weekly attention time tracking (`M27`/`M33`).
  - **Task, Run, Step, Lease & Rework Engine**: 8-entity / 155-transition `STATE_MACHINE.yaml` enforcement, atomic `ClaimStep` + resource pool + budget reservation (`G05`), dual-Supervisor lost-run successor convergence, rework rounds & scope amendments (`G08`), and M33 independent verification.
  - **Hierarchical Budget, Official Model Pricing & Billing Ledger**: Single-layer default budget account + envelope conservation (`G06`, `G07`), versioned official `model_name + official API prices` catalog in exact integer micro-units (`micro-USD`, `micro-CNY`), live OpenAI-compatible pricing sync (`POST /v1/admin/pricing:sync`), `SettleUsage`, `AllocateUsage`, and `FinalizeReservation` (`G13`).
  - **ActionIntent, Controlled Egress Dispatcher, Reconciler & Company Stop**: Strict canonical JSON, `ApproveAction`, post-exhaustion `approval_revocation`, v1.3.2 `DirectionGrant` weekly publish tickets, `HANDOFF_MARKED` linearization point (`G09`, `G10`), company stop + signed inventory + `stop.release` (`G11`).
  - **Authorized Event Subscriptions, Artifacts, DataReleaseGate (`G16`), Profile Scoring (`G14`/`G15`), Model/MCP Gateways & 17-Endpoint OpenAPI 3.1 Control Plane**.
- **M2 (`PK10`, Gate `G17` + `S1`/`S2`)**:
  - Preset static 3-org hierarchy (`Executive`, `Media`, `CapabilityProcurement`), recursive acyclic org tree & LCA computation, deterministic Role Manifest Compiler (`AGT-002`), cross-org `REQUEST` routing (`G17-01`–`G17-04`), PlanRevision redirect (`G17-05`), Step reassign preserving `accountable_owner` (`G17-06`), concurrent CAS `TRANSFER` handover (`G17-07`), and cross-root shared service admission & sealing (`S1`/`S2`).
- **M3 (`PK12` + `PK14`, Gates `G18`–`G20` + `FT-16` + `M27` Founder Console)**:
  - **External MCP Procurement & Sandbox Trial (`G18`)**: Strict acquisition order (Capability Registry hit -> reuse with zero procurement/R&D -> miss -> CapabilityProcurement Agent sandbox trial with zero real credentials -> `CANDIDATE` blocked from business invocation -> Founder 3rd-level approval strictly preceding scoped credential grant -> live invocation with prompt-injection sanitization & Level-4 payment block; `GAP_ONLY` fallback without Phase-2 Codex dev).
  - **Operational Experience Feedback Loop & Four-Level Adjustments (`G19` / `M12` / `M20`)**: Non-deletable 3-state experience ledger (`OBSERVING` / `ESTABLISHED` / `REVOKED` enforced by PostgreSQL `BEFORE DELETE` trigger), delivery-to-experience reverse traceability (`experience_usage`), Level 1–4 governance (L1 auto on `ESTABLISHED` only, L2 bounded exploration ratio, L3 Founder approval required, L4 unconditionally denied including threshold locks), auto-revocation on degradation + Founder notifications, and baseline auto-adjustment freeze.
  - **Bad External MCP Rollback (`G19 / FT-16`)**: Quarantine faulty version, resolve verified previous version OR explicit original-workflow fallback, and record item-by-item in-flight `Run`/`Artifact`/`Action` dispositions without silent dependency mutation or blind resends.
  - **Before/After Comparability Gate (`G20`), Governed Media Loop & Founder Console (`M27`)**: Strict comparability pre-check (`min_weeks >= 2`, weekly deliverables `>= N`, rubric lock, delta cap `δ`) failing closed as `INSUFFICIENT_EVIDENCE`; over-cap simplification recommendations; live GPT series Media write (`T3`) + independent verify (`VERIFIER`) + `DirectionGrant` / sensitive-topic fallback; 5-section M27 Weekly Digest; and built-in zero-build Web UI at `GET /console`.

## Quickstart

```powershell
# 1. Start PostgreSQL 16
docker compose up -d --wait

# 2. Apply and verify all migrations (0001-0009)
.\.venv\Scripts\opc.exe migrate
.\.venv\Scripts\opc.exe verify-migrations

# 3. Bootstrap a company with zero LLM dependencies (M30)
.\.venv\Scripts\opc.exe bootstrap --name "My OPC" --budget 50000000 --unit micro-USD --weekly-cap 60

# 4. Run the Control Plane + Founder Console (open http://127.0.0.1:8090/console)
.\.venv\Scripts\opc.exe serve --host 127.0.0.1 --port 8090

# 5. Run the complete M0 + M1 + M2 + M3 verification suite (G01-G20 + S1/S2 + FT-16)
.\.venv\Scripts\python.exe -m pytest -v
```
