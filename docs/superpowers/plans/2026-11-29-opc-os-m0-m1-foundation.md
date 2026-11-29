# OPC OS M0 + M1 Deterministic Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans with strict TDD (`test-driven-development`) and verification (`verification-before-completion`). Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and verify the complete M0 (PK00–PK03, Gates G01–G04) and M1 (PK04–PK09, Gates G05–G16) deterministic foundation of Self-Evolving OPC OS on PostgreSQL 16 + Python/FastAPI, aligned verbatim with `docs/spec-v1.3.2`.

**Architecture:** Modular monolith with PostgreSQL (`opc` schema, 46 baseline tables + additive M1 runtime tables, `FORCE ROW LEVEL SECURITY`, non-owner/no-BYPASSRLS product roles) as the single authoritative state store (ADR-0016). All core state writes serialize through `opc.company_guard` (`SELECT ... FOR UPDATE`) with canonical lock ordering, two-layer idempotency (`command_receipt` + `provider_fact_inbox`), atomic outbox/audit emission, controlled external egress (`HANDOFF_MARKED` linearization point), versioned official-API model pricing in integer micro-units, and `DataReleaseGate` live authoritative source-generation enforcement.

**Tech Stack:** Python 3.11+, FastAPI, Pydantic v2, psycopg3 + psycopg_pool, PostgreSQL 16 (`pgvector/pgvector:pg16` via Docker), PyYAML, jsonschema, openapi-spec-validator, pytest, httpx.

**Spec:** `docs/spec-v1.3.2/MASTER_DESIGN.md` and all contracts under `docs/spec-v1.3.2/engineering/` and `docs/spec-v1.3.2/specifications/`.

## Global Constraints

- Single authoritative state store: PostgreSQL (`opc` schema, ADR-0016). No secondary workflow state authority.
- Company isolation: `FORCE ROW LEVEL SECURITY` on every tenant table; production app DB role MUST NOT be table/schema owner and MUST NOT have `BYPASSRLS` or `SUPERUSER`; `app.company_id` is derived strictly from server-verified Bearer token (never trusted from request payload).
- Canonical JSON hashing (`canonical.py`): deterministic UTF-8 key-sorted JSON; MUST reject `NaN`, `Infinity`, `-Infinity`, and duplicate keys.
- Lock order inside `company_guard` (`TRANSACTIONS.md`): `company_guard` -> `budget_account` -> `envelope` (ancestor to leaf) -> `task` -> `step`/`run`/`lease` -> `approval` -> `action_intent`/`dispatch_attempt` -> `reservation` -> `provider_fact_inbox`/`usage_entry` (ordered by UUID byte order within each type).
- Monetary & resource accounting (`BUDGET_ACCOUNTING_SPEC.md`, Founder pricing directive): integer micro-units (`micro-USD`, `micro-CNY`) and separate units (`token`, `request`, `gpu-second`); never mix units; official model API usage extracted by Model Gateway from raw provider response × versioned official price catalog; single-layer company budget account enabled by default (hierarchical sub-account spending gated off until Founder sets parent overage policy).
- State transitions: strictly governed by `docs/spec-v1.3.2/specifications/STATE_MACHINE.yaml` (8 entities, 155 transitions) plus DB trigger guards.
- Error envelope (`ERROR_CODES.md`, `schemas/Error.json`): `code`, `retryable`, `detail_ref`, `correlation_id`, optional `current_version`, `external_state`, `usage_pending`. All 17 error codes supported.
- No-model bootstrap (`M30`): company initialization, founder identity, budget account, stop channel, and diagnostics MUST work with zero LLM dependencies.
- External side effects (`DISPATCH_ATTEMPT_PROTOCOL.md`): `HANDOFF_MARKED` committed inside `company_guard` BEFORE any network/external call; external execution occurs outside DB transaction; post-handoff crash NEVER re-sends the same attempt.
- Verification independence (`M33`): acceptance verifier MUST have distinct `principal_id` from executor AND distinct model or provider, and MUST NOT receive executor's intermediate reasoning.

## Review Focus

1. **Connection pool tenant context bleed:** A pooled PostgreSQL connection reused across requests could leak a prior transaction's `app.company_id` if `SET LOCAL` isn't scoped strictly inside a transaction and reset on return. Tested in `tests/m0/test_g02_tenant_isolation.py` by alternating Company A / Company B requests on a 1-connection pool.
2. **Duplicate JSON keys & NaN smuggling in `PrepareAction`:** Standard `json.loads` silently keeps the last duplicate key and accepts `NaN`/`Infinity`, breaking parameter hash binding. Tested in `tests/m0/test_spec_baseline_integrity.py` and `tests/m1/test_g09_g10_g11_actions_stop.py`.
3. **Post-exhaustion approval revocation race:** An `approval` with `remaining=1` becomes `EXHAUSTED` upon `CommitAction`; revoking it BEFORE `HANDOFF_MARKED` must still block dispatch via `approval_revocation` without mutating `EXHAUSTED` status. Tested in `tests/m1/test_g09_g10_g11_actions_stop.py`.
4. **Concurrent multi-connection races (ClaimStep, Last-Dollar Reserve, Refund Race, Dual-Supervisor Lost-Run, Stream Replay):** Single-threaded unit tests miss PostgreSQL row-lock / trigger interactions. All 5 race classes tested with real concurrent threads and independent PostgreSQL connections in `tests/m1/test_g05_concurrent_claim.py`, `tests/m1/test_g06_g07_budget_conservation.py`, `tests/m1/test_g13_billing_allocation.py`, and `tests/m1/test_g12_event_recovery.py`.
5. **Stale cache + queued invalidation on `DataReleaseGate` (G16):** When a source's `rights_generation` increments from `g` to `g+1` while async invalidation events are still queued and a local cache still holds `g`, both single-shot and mid-stream reads MUST query authoritative source state and emit 0 affected bytes after revocation. Tested in `tests/m1/test_g16_artifact_release_gate.py`.

---

### Task 1: M0 Spec Baseline, Migrations & PG16 Verification (`PK00`–`PK02`, `G01`–`G04`)
**Files:**
- Create: `migrations/0001_core_schema.sql`, `migrations/0002_billing_extension.sql`, `migrations/0003_event_recovery.sql`, `migrations/0004_m1_runtime_extensions.sql`, `migrations/0005_db_roles.sql`
- Create: `src/opc_os/config.py`, `src/opc_os/errors.py`, `src/opc_os/canonical.py`, `src/opc_os/state_machine.py`
- Create: `src/opc_os/db/pool.py`, `src/opc_os/db/migrator.py`, `src/opc_os/db/guard.py`
- Create: `src/opc_os/gateways/sandbox.py`, `docs/m0/M0_FREEZE_RECORD.md`, `docs/m0/ADAPTER_PROBE_MATRIX.md`, `docs/m0/SANDBOX_THREAT_EVIDENCE.md`
- Test: `tests/conftest.py`, `tests/m0/test_spec_baseline_integrity.py`, `tests/m0/test_g01_migrations.py`, `tests/m0/test_g02_tenant_isolation.py`, `tests/m0/test_g03_adapter_probes.py`, `tests/m0/test_g04_sandbox_isolation.py`

**Interfaces:**
- Produces: `Settings`, `OpcError`, `canonical_json_bytes(obj) -> bytes`, `canonical_sha256(obj) -> str`, `parse_strict_json(raw: bytes | str) -> Any`, `StateMachineRegistry.validate(entity, src, dst)`, `DbPoolManager`, `apply_migrations(admin_dsn, migrations_dir)`, `CompanyGuard` context manager (`lock_company`, `next_event_seq`, `emit_outbox`, `record_audit`, `check_or_record_receipt`).

- [ ] **Step 1:** Copy verbatim spec SQL (`0001`–`0003`), author additive `0004_m1_runtime_extensions.sql` & `0005_db_roles.sql`.
- [ ] **Step 2:** Write M0 tests (`G01` migrations + all 8 spec SQL fixtures on live PG16, `G02` non-owner RLS & 1-conn pool bleed, `G03` adapter probes, `G04` sandbox boundary, spec `check_revision.py` + 31 reference tests + canonical JSON vectors).
- [ ] **Step 3:** Run M0 tests to confirm RED, then implement `config.py`, `errors.py`, `canonical.py`, `state_machine.py`, `db/*`, `sandbox.py`.
- [ ] **Step 4:** Run M0 tests to confirm GREEN and write M0 evidence docs (`M0_FREEZE_RECORD.md`, `ADAPTER_PROBE_MATRIX.md`, `SANDBOX_THREAT_EVIDENCE.md`). Commit.

### Task 2: Auth, Grants, No-Model Bootstrap & Stop Control (`PK04`, `G11`)
**Files:**
- Create: `src/opc_os/auth/service.py`, `src/opc_os/auth/bootstrap.py`, `src/opc_os/kernel/stop.py`, `src/opc_os/attention/tracker.py`
- Test: `tests/m1/test_bootstrap_and_auth.py`, `tests/m1/test_state_machines.py`

**Interfaces:**
- Consumes: `CompanyGuard`, `OpcError`, `StateMachineRegistry`.
- Produces: `AuthContext`, `authenticate_bearer(conn, token) -> AuthContext`, `require_permission(conn, auth, perm)`, `verify_grant_chain(conn, auth, scope_ref, purpose)`, `bootstrap_company(...) -> BootstrapResult`, `stop_company(...) -> CommandResult`, `release_stop(...) -> CommandResult`, `record_founder_attention(...)`, `weekly_attention_summary(...)`.

- [ ] **Step 1:** Write failing TDD tests for M30 no-model bootstrap, Bearer auth with server-derived `company_id`, Grant delegation chain + revocation, company stop + stop_release + founder attention weekly cap tracking.
- [ ] **Step 2:** Implement `auth/service.py`, `auth/bootstrap.py`, `kernel/stop.py`, `attention/tracker.py`.
- [ ] **Step 3:** Verify GREEN and commit.

### Task 3: Task, Run, Step, Lease, Rework & Event Recovery (`PK05`, `G05`, `G08`, `G12`)
**Files:**
- Create: `src/opc_os/kernel/tasks.py`, `src/opc_os/kernel/leases.py`, `src/opc_os/kernel/events.py`
- Test: `tests/m1/test_g05_concurrent_claim.py`, `tests/m1/test_g08_late_results_and_rework.py`, `tests/m1/test_g12_event_recovery.py`

**Interfaces:**
- Consumes: `CompanyGuard`, `AuthContext`, `StateMachineRegistry`, `accounts.reserve_for_step`.
- Produces: `create_task`, `ready_task`, `admit_run`, `cancel_task`, `submit_task_result`, `accept_task_result`, `reject_task_for_rework`, `amend_rework_scope`, `claim_step`, `heartbeat_step`, `checkpoint_run`, `fence_lost_lease`, `recover_lost_run`, `open_subscription`, `read_baseline`, `read_event_stream`, `read_result`.

- [ ] **Step 1:** Write failing TDD tests covering G05 (concurrent ClaimStep race, lost-run dual Supervisor race, cancel-first race), G08 (stale lease rejection, rework rounds, scope amendment, same-round step reuse), G12 (open subscription, immutable baseline pages, outbox stream mapping race, 409 `rebase_required`, revocation mid-pagination, opaque `result_ref` ACL).
- [ ] **Step 2:** Implement `kernel/tasks.py`, `kernel/leases.py`, `kernel/events.py`.
- [ ] **Step 3:** Verify GREEN and commit.

### Task 4: Hierarchical Budget, Official Pricing & Billing Ledger (`PK06`, `G06`, `G07`, `G13`)
**Files:**
- Create: `src/opc_os/billing/pricing.py`, `src/opc_os/billing/accounts.py`, `src/opc_os/billing/ledger.py`
- Test: `tests/m1/test_g06_g07_budget_conservation.py`, `tests/m1/test_g13_billing_allocation.py`

**Interfaces:**
- Consumes: `CompanyGuard`, `AuthContext`, `canonical_sha256`.
- Produces: `PriceCatalogService` (`register_price_version`, `calculate_usage_micro_cost`), `create_budget_account`, `create_envelope`, `allocate_child_envelope`, `reserve_envelope`, `close_child_envelope`, `close_root_envelope`, `get_account_headroom`, `settle_usage`, `allocate_usage`, `finalize_reservation`.

- [ ] **Step 1:** Write failing TDD tests for G06 (concurrent last-dollar race), G07 (root 100 -> A/B 50/50, A actual 70 -> overage 20 preserving B=50 & freezing account; risk reserve settlement; official `model_name + official price` micro-unit precision), G13 (`line`, `sealed_bucket` 17/17/16 largest-remainder split, `account_credit`, 100->60/40 allocation, concurrent 40 vs 40 refund race, `finalize_reservation` with `complete`/`verified_no_charge`, `period_adjustment` target enforcement).
- [ ] **Step 2:** Implement `billing/pricing.py`, `billing/accounts.py`, `billing/ledger.py`.
- [ ] **Step 3:** Verify GREEN and commit.

### Task 5: Actions, Egress Dispatcher, Reconciler & Artifacts + DataReleaseGate (`PK07`, `G09`–`G11`, `G16`)
**Files:**
- Create: `src/opc_os/actions/protocol.py`, `src/opc_os/actions/dispatcher.py`, `src/opc_os/actions/reconciler.py`
- Create: `src/opc_os/artifacts/staging.py`, `src/opc_os/artifacts/registry.py`, `src/opc_os/artifacts/release_gate.py`
- Test: `tests/m1/test_g09_g10_g11_actions_stop.py`, `tests/m1/test_g16_artifact_release_gate.py`

**Interfaces:**
- Consumes: `CompanyGuard`, `AuthContext`, `canonical_sha256`, `StateMachineRegistry`.
- Produces: `prepare_action`, `approve_action`, `revoke_approval`, `issue_publish_ticket`, `commit_action`, `handoff_and_dispatch`, `reconcile_action`, `mark_action_retry_ready`, `StagingStore`, `seal_staged_artifact`, `register_artifact`, `reverse_lookup_by_source`, `DataReleaseGate.check_and_release`, `DataReleaseGate.stream_with_fence`.

- [ ] **Step 1:** Write failing TDD tests for G09 (lost receipt -> UNKNOWN -> ReconcileAction; `RETRY_READY` late success convergence), G10 (pre-handoff crash -> `NOT_SENT`; post-handoff crash -> zero duplicate send; post-exhaustion approval revocation; direction publish ticket weekly quota & revocation), G11 (stop vs commit/handoff race + stop inventory + `stop.release`), G16 (two-source artifact lineage, revoke 1 source with stale cache + queued invalidation -> 0 affected bytes while control artifact remains readable, mid-stream revocation fence, fail-closed when authority unavailable).
- [ ] **Step 2:** Implement `actions/*` and `artifacts/*`.
- [ ] **Step 3:** Verify GREEN and commit.

### Task 6: Profile Scoring, Context Assembler, Gateways, Harness & FastAPI + CLI (`PK03`, `PK08`, `PK09`, `G14`–`G16`)
**Files:**
- Create: `src/opc_os/scheduler/profiles.py`, `src/opc_os/scheduler/context.py`, `src/opc_os/scheduler/harness.py`
- Create: `src/opc_os/gateways/model_gateway.py`, `src/opc_os/gateways/mcp_gateway.py`
- Create: `src/opc_os/api/schemas.py`, `src/opc_os/api/app.py`, `src/opc_os/api/routes/*.py`, `src/opc_os/cli.py`, `README.md`
- Test: `tests/m1/test_g14_g15_profile_scoring.py`, `tests/m1/test_m1_end_to_end_acceptance.py`

**Interfaces:**
- Consumes: All kernel, billing, action, artifact, attention, and auth services.
- Produces: `select_execution_profile`, `assemble_context`, `SingleTaskHarness`, `ModelGateway` (with `DeterministicStubAdapter` + `OpenAICompatibleAdapter` + `AnthropicAdapter` + `GeminiAdapter`), `McpGateway` (`opc_task_create`, `opc_artifact_register`), FastAPI app with all 17 OpenAPI 3.1 endpoints + admin/health routes, `opc` CLI.

- [ ] **Step 1:** Write failing TDD tests for G14/G15 (weight=100 unauthorized rejected, T0 preserved, Wilson 95% LB `min_trials=30`, cost-band tolerance 0% default vs authorized 10%, `NO_FEASIBLE_PROFILE`), G16 context overflow preserving fixed governance/goal/acceptance refs, ModelGateway official-pricing end-to-end reserve->call->settle, MCP gateway validation & quarantine enforcement, all 17 HTTP endpoints matching `engineering/schemas/*.json`, and the full M1 Acceptance Sequence (including M33 verifier independence & all negative cases).
- [ ] **Step 2:** Implement `scheduler/*`, `gateways/model_gateway.py`, `gateways/mcp_gateway.py`, `api/*`, `cli.py`, `README.md`.
- [ ] **Step 3:** Run COMPLETE test suite (`pytest`), spec validation (`check_revision.py`, 31 reference tests, all 8 PG SQL fixtures), and live FastAPI server probe in the same command. Commit.
