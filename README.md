# OPC OS — Self-Evolving One-Person Company OS (M0 + M1 Deterministic Foundation)

Built from the `OPC-OS-v1.3.2-draft` engineering baseline (`docs/spec-v1.3.2/`).

## Scope Delivered (M0 + M1)

- **M0 (`PK00`–`PK03`, Gates `G01`–`G04`)**:
  - Verbatim `CORE_SCHEMA.sql` + `BILLING_EXTENSION.sql` + `EVENT_RECOVERY.sql` + additive M1 runtime schema + non-owner/no-BYPASSRLS DB roles (`opc_app_role`, `opc_readonly_role`) verified on PostgreSQL 16 (`migrations/0001`–`0005`).
  - All 8 spec SQL fixtures, `check_revision.py` (230 requirements / 18 DAG packages / 155 state transitions / OpenAPI 3.1 / 16 JSON Schemas), and 31 reference unit tests verified.
  - Adapter capability probe matrix (`G03`) and restricted subprocess sandbox isolation (`G04`).
- **M1 (`PK04`–`PK09`, Gates `G05`–`G16`)**:
  - **Auth, Grants & M30 No-Model Bootstrap**: Server-derived Bearer auth (`opc.resolve_auth_token`), restrictive-intersection Grant delegation & revocation, zero-LLM company bootstrap, and founder weekly attention time tracking (`M27`/`M33`).
  - **Task, Run, Step, Lease & Rework Engine**: 8-entity / 155-transition `STATE_MACHINE.yaml` enforcement, atomic `ClaimStep` + resource pool + budget reservation (`G05`), dual-Supervisor lost-run successor convergence, rework rounds & scope amendments (`G08`), and M33 independent verification.
  - **Hierarchical Budget, Official Model Pricing & Billing Ledger**: Single-layer default budget account + envelope conservation (`G06`, `G07`), versioned official `model_name + official API prices` catalog in exact integer micro-units (`micro-USD`, `micro-CNY`), `SettleUsage` (`line` / `sealed_bucket` / `account_credit`), `AllocateUsage` with largest-remainder split & concurrent refund protection, and `FinalizeReservation` (`G13`).
  - **ActionIntent, Controlled Egress Dispatcher, Reconciler & Company Stop**: `PrepareAction` (strict canonical JSON rejecting duplicate keys/NaN), `ApproveAction`, post-exhaustion `approval_revocation`, v1.3.2 `DirectionGrant` weekly publish tickets, `HANDOFF_MARKED` linearization point with zero duplicate sends (`G09`, `G10`), company stop + signed inventory + `stop.release` (`G11`).
  - **Authorized Event Subscriptions & Opaque Result Reading (`G12`)**: Consistent-cutpoint immutable baselines, concurrent `map_stream_event` projection, `409 rebase_required` on authorization generation change, and ACL-masked `GET /v1/results/{result_ref}`.
  - **Artifacts, DataReleaseGate (`G16`), Profile Scoring (`G14`/`G15`), Model/MCP Gateways & 17-Endpoint FastAPI Control Plane**: Live source-generation checks even with warm local cache, streaming chunk-by-chunk revocation fencing, 8-layer context assembler protecting fixed governance, Wilson 95% LB + `fit=(35C+25M+25T+15A)/100` cost-band profile selector, pluggable official LLM adapters (OpenAI/Anthropic/Gemini/Stub), schema-validated MCP Gateway (`opc_task_create`, `opc_artifact_register`), and all 17 OpenAPI 3.1 HTTP routes.

## Quickstart

```powershell
# 1. Start PostgreSQL 16
docker compose up -d --wait

# 2. Apply and verify all migrations (0001-0005)
.\.venv\Scripts\opc.exe migrate
.\.venv\Scripts\opc.exe verify-migrations

# 3. Bootstrap a company with zero LLM dependencies (M30)
.\.venv\Scripts\opc.exe bootstrap --name "My OPC" --budget 50000000 --unit micro-USD --weekly-cap 60

# 4. Run the FastAPI M1 Control Plane
.\.venv\Scripts\opc.exe serve --host 127.0.0.1 --port 8090

# 5. Run the complete M0 + M1 verification suite (G01-G16)
.\.venv\Scripts\python.exe -m pytest -v
```
