# PostgreSQL Non-Superuser & 129-Table RLS Migration Readiness Report (Batch 5B → Batch 5.4.2)

| Governance Metadata Field | Authoritative Value |
|---|---|
| **Audit Baseline SHA** | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` (`feat/v4-realignment-stage0-m0`; Batch 5.4.1 remote HEAD; historical Batch 5.4 prior SHA: `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`) |
| **Last Verified Remote CI SHA** | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` (GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151), `app_id: 15368`, `2026-12-09T16:22:22Z–16:30:19Z`, **9/9 Checks `completed/success`**; `.github/workflows/ai-ux-live.yml` zero auto-trigger; `migrations` `27s` `11/11 PASS` + `pg-integration (core-governance-and-batch5)` `474s` `21` files PASS incl. `batch5-rls-migration-readiness.test.ts` **11/11** & `m0-rls-isolation-prototype.test.ts` **1/1** = **12/12 PASS** in disposable PG16; historical prior Batch 5.4 CI: `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645), `2026-12-09T11:16:26Z–11:25:33Z`, 9/9 PASS) |
| **Evidence Type** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `REMOTE_GITHUB_ACTIONS_PG16` (`batch5-rls-migration-readiness.test.ts` **11/11 PASS** against suite-owned disposable Docker PG16 container `127.0.0.1:0` in Run `#48348169151`; `m0-rls-isolation-prototype.test.ts` **1/1 PASS** via `withIsolatedTestDb` on CI PG16 / local PG16 `54329` without touching `opc_dev`; `REAL_PRODUCTION_BUSINESS = 0`) |
| **Verification Time** | `2026-12-09T16:51:51Z` (Remote CI Run `#48348169151` `2026-12-09T16:22:22Z–16:30:19Z`; last live read-only `opc_dev` check `2026-12-09T16:13Z`; local Docker daemon stopped at `2026-12-09T16:51Z`, zero mutations) |
| **Verification Environment** | GitHub Actions `ubuntu-latest` (PG16 + Docker; Run `#48348169151` `9/9 PASS`) + local Windows x64 (`Node v24.20.0`, `pnpm 10.34.9`; `opc_dev` last verified read-only `total_opc_tables=129, rls_enabled=0` at `2026-12-09T16:13Z`, local Docker stopped `16:51Z`, zero mutations) |
| **Current Status** | `M0 NOT_CLOSED / DO NOT ENTER M1` \| 44-API Matrix `13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED` \| Founder `0% (0/51)` \| `opc_dev` `0/129` RLS (Founder §6 `BLOCKED`) |

> **Companion Governance & Decision Documents (Batch 5.4.2):**
> - [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) — Founder §6 side-by-side **Plan A vs Plan B** technical comparison (12 dimensions) & executable cutover/transition package;
> - [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md) — Stage 5 independent security audit covering `GAP-RLS-01..07` closures, live `pg_temp` privilege-escalation negative proofs, and the reconciled raw DB callsite inventory;
> - [GOVERNANCE_SYNCHRONIZATION_REPORT.md](./GOVERNANCE_SYNCHRONIZATION_REPORT.md) — Batch 5.4.2 cross-document baseline synchronization report (`0c34c9f` / Run `#48348169151`).

> **Founder §6 Non-Authority & Isolation Declaration**
> 1. This report and its staged SQL candidate artifacts are **engineering preparation ONLY** under [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 (Plan A vs Plan B; currently `0/51` checked overall, `0/2` signed in §6). While Founder §6 remains unsigned, promoting `0011_*` into active `migrations/` or running live cutover is **strictly prohibited**. Once signed: under **Plan A (Recommended)**, coordinated promotion (`migrations/0011_rls_non_superuser.sql` + 4-entrypoint refactor + non-superuser `opc_app`/`opc_runtime` pool split + green PG16 CI) and live cutover are due during **M1 Hardening (mandatory M1 exit / M2 entry gate)**; under **Plan B (Single-Tenant Dev Transition)**, M1 strips app `rolsuper`/`rolbypassrls` + enables `SET LOCAL app.company_id`, and coordinated promotion + full 129-table `FORCE RLS` cutover are due **before M2 / Production entry**.
> 2. **Live `opc_dev` is 100% UNMODIFIED** (`total_opc_tables=129, rls_enabled=0`, `0` `pg_policies`, only cluster role `opc`; last live read-only check `2026-12-09T16:13Z`; local Docker daemon stopped at `2026-12-09T16:51Z`, zero mutations), **active `migrations/0000..0010` are 100% UNMODIFIED** (`git diff d0cd59c..0c34c9f -- migrations` empty), and **live `apps/server/` + `.env` connection roles are 100% UNMODIFIED** (ZERO formal DB role switch).
> 3. Staged SQL candidates live strictly outside active `migrations/` at:
>    - [0011_rls_non_superuser_candidate.sql](../migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql)
>    - [0011_rls_non_superuser_rollback.sql](../migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql)
> 4. Cluster isolation boundaries of the two PG16 RLS test suites are strictly distinct (combined **12/12 PASS**, verified live on remote GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) `pg-integration (core-governance-and-batch5)` `474s` `21` files PASS):
>    - [batch5-rls-migration-readiness.test.ts](../../tests/integration/batch5-rls-migration-readiness.test.ts) (**11/11 PASS**) launches its own **suite-owned disposable `pgvector/pgvector:pg16` Docker container** bound to a random loopback port (`127.0.0.1:0:5432`) with **zero connection to port `54329` / dev cluster (`opc_dev`)**, fail-closed verification that `opc_app` and `opc_runtime` do not exist prior to first apply, and unconditional `docker rm -f` teardown.
>    - [m0-rls-isolation-prototype.test.ts](../../tests/integration/m0-rls-isolation-prototype.test.ts) (**1/1 PASS**) runs via `withIsolatedTestDb` ([`packages/kernel/src/db/test-db.ts:23`](../../packages/kernel/src/db/test-db.ts#L23)), creating an isolated fresh database (`opc_test_<random>`) + ephemeral `NOSUPERUSER NOBYPASSRLS` role on the configured PG16 cluster (port `54329` locally or CI PG16 service) and dropping both in `finally` without touching `opc_dev`.

---

## 1. Executive Summary & Plan A Recommendation

Live read-only catalog inspection against PostgreSQL **16.16** (`opc_dev`, `migrations/0000..0010`) confirms that the repository schema is **structurally ready** for forward incremental **Plan A** migration (`0011_*`) with **zero destructive DDL** and **zero table/column breakage**:

| Catalog Dimension | Verified PG 16.16 Count | RLS Readiness Assessment |
|---|---|---|
| Base tables in schema `opc` (`relkind = 'r'`) | **129** (`0` views / matviews / partitions) | **100% Ready**: `1` tenant root (`opc.company`, `PK (id)`) + `128` tenant tables (100% `company_id uuid NOT NULL`) |
| Foreign key constraints (`contype = 'f'`) | **499** | **499/499 (100%)** include `company_id` (`127` direct FKs to `opc.company(id)` + `372` composite `(company_id, ...)` tenant FKs) |
| Primary key constraints (`contype = 'p'`) | **129** | `1` root (`company(id)`), `2` single-col `(company_id)`, `10` composite `(company_id, ...)`, `116` single `(id)` backed by `UNIQUE (company_id, id)` |
| Unique constraints (`contype = 'u'`) | **197** | **195/197** include `company_id`; `2` intentional/audited global uniques (`api_token.token_hash`, `provider_account.account_fingerprint`) |
| Leading `company_id` B-tree indexes | **127 / 128** pre-0011 → **128 / 128** post-0011 | Sole pre-0011 exception (`opc.phase0_fact_canary`) remediated via `idx_phase0_fact_canary_company_id` in candidate `0011` |
| Sequences in schema `opc` (`relkind = 'S'`) | **1** (`opc.capability_eval_order_seq`) | Invoked by `SECURITY INVOKER` triggers (`stamp_evaluation_record`, `guard_capability_version_mutation`); granted `USAGE, SELECT` to `opc_app` & `opc_runtime` |
| Existing functions / triggers in `opc` | **22** functions / **75** triggers across **64** tables | **22/22** are `SECURITY INVOKER` and filter `company_id = NEW.company_id`; `50` tables carry `protect_immutable_fact()` (`TRUNCATE` revoked to close row-trigger bypass) |
| Extensions (`public` schema) | `pgcrypto 1.3`, `plpgsql 1.0`, `vector 0.8.7` | Must preserve `USAGE` on `public` for `vector(...)` types while revoking `PUBLIC` access from `opc` and `public.opc_schema_migrations` |

**Why Plan A (`0011_*` forward incremental) over replaying v4.0 standalone SQL:**
Batch 4A (`EV-09`) established that v4.0's 13 standalone SQL files create only 97 tables (`69` shared, `28` v4.0-only) and omit **60 existing M5–M7 and Founder-Desk tables**. Candidate `0011_rls_non_superuser_candidate.sql` protects **all 129/129 tables** in place, preserves 100% of data and M5–M7/Founder-Desk schema, and rolls back losslessly via `0011_rls_non_superuser_rollback.sql`.

---

## 2. Complete 129-Table Inventory, FK Audit & Index/Key Findings

### 2.1 129-Table Classification by Originating Migration

Every ordinary table in `opc` (`129/129`) receives `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` + a permissive `FOR ALL TO opc_app, opc_runtime` isolation policy:

- **Tenant Root (`1` table — policy `opc_tenant_isolation_company`: `id = opc.current_company_id()`):**
  - `0001_m1_kernel.sql`: `company`
- **Tenant-Scoped Tables (`128` tables — policy `opc_tenant_isolation`: `company_id = opc.current_company_id()`):**

| Migration File | Count | Tables (`opc.*`) |
|---|---:|---|
| `0000_phase0_meta.sql` | 1 | `phase0_fact_canary` |
| `0001_m1_kernel.sql` | 35 | `company` *(root)*, `action_intent`, `agent_quota_policy`, `agent_request_ticket`, `api_token`, `approval`, `artifact_version`, `audit_log`, `budget_account`, `checkpoint`, `command_receipt`, `company_guard`, `dispatch_attempt`, `envelope`, `event_subscription`, `external_effect`, `grant_record`, `inbox_receipt`, `lease`, `organization`, `outbox_event`, `principal`, `provider_account`, `provider_limit_rule`, `provider_ticket_binding`, `reconciliation`, `reservation`, `run`, `step`, `step_dependency`, `step_result`, `task`, `usage_entry`, `wait_anchor`, `wait_registration` |
| `0002_m2_org_and_hr.sql` | 13 | `agent_blueprint_version`, `agent_instance_binding`, `agent_manifest_version`, `agent_message`, `consumer_subscription`, `direct_call_policy`, `goal_version`, `handoff_record`, `mailbox_receipt`, `org_route_record`, `plan_version`, `project_membership`, `service_contract` |
| `0003_m3_memory_capability_evolution.sql` | 20 | `asset_lineage_edge`, `capability_head`, `capability_identity`, `capability_profile_metric`, `capability_release`, `capability_version`, `change_decision`, `change_proposal`, `evaluation_record`, `execution_experience`, `experiment`, `experiment_assignment`, `experiment_outcome`, `experiment_variant`, `memory_conflict`, `memory_head`, `memory_identity`, `memory_revision`, `memory_revocation`, `memory_verification` |
| `0004_m4_business_ops_and_reliability.sql` | 19 | `attention_item`, `attention_preference`, `backup_snapshot`, `commercial_fact`, `commercial_reconciliation`, `customer_commitment`, `customer_ref`, `fulfillment`, `fulfillment_acceptance`, `initiative_head`, `initiative_occurrence`, `initiative_policy_revision`, `initiative_task_binding`, `order_ref`, `product`, `product_version`, `project`, `recovery_drill`, `support_case` |
| `0005_m5_maturity_and_continuity.sql` | 8 | `asset_retirement_record`, `continuity_drill_record`, `degradation_state_log`, `operation_window`, `operational_retrospective`, `provider_continuity_plan`, `slo_observation_snapshot`, `tech_debt_item` |
| `0006_m6_resource_optimization.sql` | 10 | `calibration_snapshot`, `cognitive_strategy_profile`, `compute_lease`, `compute_node_registration`, `compute_pool`, `distillation_checkpoint`, `distillation_job`, `routing_weight_policy`, `speculative_execution_run`, `training_dataset` |
| `0007_m7_controlled_self_rd.sql` | 7 | `build_attestation`, `canary_rollout_state`, `canary_telemetry_observation`, `rollback_execution_log`, `self_diagnosis_finding`, `system_change_proposal`, `system_release_decision` |
| `0008_tier1_tier2_hardening.sql` | 9 | `combined_regression_attestation`, `compute_termination_evidence`, `continuity_probe_claim`, `cost_measurement_record`, `experiment_arm_execution`, `routing_feedback_observation`, `speculative_branch_receipt`, `system_scope_baseline`, `system_scope_baseline_history` |
| `0009_founder_threads_and_media.sql` | 5 | `conversation_message`, `conversation_thread`, `media_attachment`, `media_storage_reservation`, `proposal_dispatch` |
| `0010_orchestration_clarification_replan.sql` | 2 | `clarification_request`, `step_execution_diagnostic` |
| **Total** | **129** | **1 tenant root + 128 tenant-scoped tables** |

### 2.2 Foreign Key, Primary Key, Unique Index & Sequence Audit Findings

1. **499/499 Foreign Key Audit (100% Tenant-Consistent):**
   - `127` FKs reference `opc.company(id)` directly (`company_id -> company.id`).
   - `372` FKs are composite tenant FKs (`(company_id, <fk_col>) -> parent(company_id, <pk_or_uq>)`), making cross-company relational references structurally impossible even beneath RLS.
   - `opc.phase0_fact_canary` is the sole tenant table without a direct FK to `opc.company(id)` (it was created in `0000_phase0_meta.sql` before `opc.company` existed) and the sole table without a leading `company_id` index. Candidate `0011` adds `idx_phase0_fact_canary_company_id` and still enforces `FORCE ROW LEVEL SECURITY` on `opc.phase0_fact_canary`.
   - Candidate `0011` ends with an atomic `DO $$` catalog gate asserting `0` FKs omit `company_id`, `0` tables lack `ENABLE + FORCE RLS`, and `0` tables lack a `pg_policies` row.

2. **Primary Key & Global Unique Constraint Collision-Channel Analysis:**
   - **Composite/company-leading PKs (`12` tables):** `agent_quota_policy (company_id)`, `company_guard (company_id)`, `attention_preference (company_id, principal_id)`, `capability_head (company_id, capability_id)`, `continuity_probe_claim (company_id, idempotency_key)`, `initiative_head (company_id, mission_id)`, `initiative_occurrence (company_id, mission_id, occurrence_key)`, `initiative_policy_revision (company_id, mission_id, revision)`, `initiative_task_binding (company_id, mission_id, occurrence_key)`, `memory_head (company_id, memory_id)`, `product_version (company_id, product_id, version)`, `system_scope_baseline (company_id, scope_ref)`.
   - **Single-`id` PKs (`116` tenant tables + `1` root `opc.company` = `117` global single-column PKs):** Because PostgreSQL enforces unique/PK B-tree checks beneath RLS, inserting a caller-chosen `id` owned by another tenant surfaces `23505 unique_violation` (which maps to HTTP `500 INTERNAL_ERROR` in `apps/server/src/app.ts:252-292` unless translated locally). While HR creation routes (`POST /api/hr/blueprints`, `/compile`, `/trial`) were hardened in Batch 5.4 to mint server-generated UUIDs exclusively, caller-supplied optional creation UUIDs still exist on **`bootstrapCompany`** (operator provisioning path, where `23505` should map to `CONFLICT_CAS`), **`CreateTask`** (`taskId`/`stepId`, pre-insert global duplicate checks at `packages/kernel/src/services/tasks.ts:1712,1725` returning `409 CONFLICT_CAS`, disclosed as residual `F-003`), AND out-of-matrix create routes in `apps/server/src/org-routes.ts` (non-HR routes), `maturity-routes.ts`, `operations-routes.ts`, `optimization-routes.ts`, and `self-rd-routes.ts` (detailed inventory in [API_AUTHORIZATION_REASSESSMENT.md](./API_AUTHORIZATION_REASSESSMENT.md) §4.1). Eliminating caller-supplied creation UUIDs on those remaining routes (or moving to composite `(company_id, id)` PKs in a future migration) is tracked as a pre-multi-tenant hardening requirement.
   - **2 Global Non-PK Unique Constraints (`195/197` already include `company_id`; `25/25` standalone unique indexes lead with `company_id`):**
     - `opc.api_token.api_token_token_hash_key (token_hash)`: **Intentional** — required for deterministic pre-tenant `opc.resolve_bearer_token_rls(token_hash)` lookup, and tokens are server-generated 256-bit random secrets (`opc_tok_<64 hex>`).
     - `opc.provider_account.provider_account_account_fingerprint_key (account_fingerprint)`: **Hardening Advisory (`migrations/0001_m1_kernel.sql:647`)** — currently globally unique across companies (asserted by `m1-schema.test.ts:757-765` & `m1-budget-and-quota.test.ts:536-555`). Batch 5.4.1 added a surgical `23505 -> CONFLICT_CAS` catch in `registerProviderAccount` (`packages/kernel/src/services/quota-queue.ts:1274-1309`) for future-RLS runtime parity; scoping the constraint itself to `(company_id, account_fingerprint)` requires a forward migration (`0011+`) + ADR.

3. **Sequence & Trigger Compatibility:**
   - `opc.capability_eval_order_seq` is the sole sequence in `opc`. It is invoked by `opc.stamp_evaluation_record()` (on `INSERT` to `opc.evaluation_record`) and `opc.guard_capability_version_mutation()` (on `QUARANTINED` transition of `opc.capability_version`).
   - All **22** existing functions in `opc` are `SECURITY INVOKER` trigger functions, and every cross-table trigger lookup filters `WHERE company_id = NEW.company_id`. Because `NEW.company_id` must match `opc.current_company_id()` to satisfy `WITH CHECK`, all 75 triggers execute cleanly under `opc_app` / `opc_runtime` once `USAGE, SELECT` on `opc.capability_eval_order_seq` is granted.
   - `TRUNCATE` is explicitly withheld from both `opc_app` and `opc_runtime`, closing the PostgreSQL vector where `TRUNCATE` would bypass the 50 `BEFORE UPDATE OR DELETE` `opc.protect_immutable_fact()` triggers.

---

## 3. Role Architecture, Privilege Matrix & `FORCE RLS` + `SECURITY DEFINER` Boundary

### 3.1 Explicit PostgreSQL 16 Four-Role Administrative & Runtime Separation

PostgreSQL 16 separates cluster-level role/extension administration, schema DDL ownership, non-superuser disaster recovery, and least-privilege runtime access into four explicit boundaries (zero `SUPERUSER` required for steady-state migrations, DR restores, API traffic, or background scheduling):

1. **One-Time DBA / Superuser Bootstrap (`postgres` / `opc_dba` — Run Once Per Cluster):**
   - Creates the cluster-global roles (`opc_app`, `opc_runtime`, `opc_migrator`, `opc_recovery`, and vaulted `LOGIN` service users `opc_app_svc`, `opc_runtime_svc`), or grants `ADMIN OPTION` / executes initial `0011` role creation as DBA.
   - Pre-installs `pgcrypto` and `vector` into `template1` (and any pre-existing target database) so every subsequent non-superuser `CREATE DATABASE` inherits both extensions and `CREATE EXTENSION IF NOT EXISTS` in `migrations/0000_phase0_meta.sql` completes cleanly without superuser privileges.
   - Grants PostgreSQL 15+ granular GUC control to `opc_recovery`:
     `GRANT SET ON PARAMETER session_replication_role TO opc_recovery;`
     eliminating any need for `SUPERUSER` during immutable-fact backup replay!
2. **`opc_migrator` (`NOSUPERUSER BYPASSRLS CREATEDB NOCREATEROLE` + Owner of `opc` Schema & `SECURITY DEFINER` Helpers):**
   - Owns forward/rollback DDL (`migrations/0000..0011` and `0011_rls_non_superuser_rollback.sql`).
   - **Role DDL boundary:** Cluster-wide `CREATE ROLE` / `ALTER ROLE` is DBA-provisioned in Bootstrap Step 1; candidate `0011` only executes `ALTER ROLE` when a pre-existing `opc_app`/`opc_runtime` carries an unsafe flag, so `opc_migrator` requires zero `CREATEROLE` or `SUPERUSER` once roles are provisioned.
   - **`FORCE RLS` + `SECURITY DEFINER` owner contract (`F-002`):** Because all 129 `opc.*` tables enforce `FORCE ROW LEVEL SECURITY`, even a table owner without `BYPASSRLS` is subject to RLS. **`opc_migrator` (`LOGIN NOSUPERUSER CREATEDB NOCREATEROLE BYPASSRLS`, owning schema `opc`) is the sole production schema owner and `SECURITY DEFINER` function owner for staged `0011`** so `opc.resolve_bearer_token_rls(text)` and all **10** `opc.runtime_list_*_company_ids()` helpers are not blocked by `FORCE ROW LEVEL SECURITY`. Staged `0011` explicitly enforces `current_user = n.nspowner` before `ALTER DEFAULT PRIVILEGES` (Section 3, `docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql:111`) and `p.proowner = n.nspowner` + `rolbypassrls OR rolsuper` across all 11 `SECURITY DEFINER` helpers in Section 8 (`0011_rls_non_superuser_candidate.sql:806-837`), verified by Test 11 (`tests/integration/batch5-rls-migration-readiness.test.ts:5401-5603`); a separate definer-owner role is disallowed and will fail the forward gate.
3. **`opc_recovery` (`LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE` + `GRANT SET ON PARAMETER session_replication_role TO opc_recovery` + `GRANT CONNECT ON DATABASE postgres TO opc_recovery` + Read Access on Source DB + `template1` Pre-Installed `pgcrypto`/`vector`):**
   - Executes `createEphemeralPgRestoreTarget`, `executeDisasterRecoveryDrill`, and `restoreFromBackupBundle` completely without `SUPERUSER` (`rolsuper = false`!).
   - Creates/drops ephemeral restore databases it owns (`CREATE DATABASE` / `DROP DATABASE WITH (FORCE)` via maintenance DB `postgres`), runs `migrations/0000..0010` **and `0011_rls_non_superuser.sql`** inheriting `pgcrypto`/`vector` from `template1`, executes `SET LOCAL session_replication_role = 'replica'` via PostgreSQL 15+ `GRANT SET ON PARAMETER`, and reads source DB tables under `BYPASSRLS` without write/DDL privileges on the production source schema.
4. **`opc_app` & `opc_runtime` (`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`):**
   - Least-privilege tenant roles strictly bound by `FORCE ROW LEVEL SECURITY` on all 129 `opc.*` tables.

| Capability / Object | One-Time DBA (`postgres` / `opc_dba`) | `opc_migrator` *(DDL & Helper Owner)* | `opc_recovery` *(Non-Superuser DR)* | `opc_app` *(HTTP / CLI API)* | `opc_runtime` *(Background Scheduler)* |
|---|---|---|---|---|---|
| Cluster Flags | `SUPERUSER` *(one-time bootstrap only)* | `NOSUPERUSER BYPASSRLS CREATEDB NOCREATEROLE` | `LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE` | `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT` | `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT` |
| Cluster Roles & `template1` Extensions | Provisions roles, `pgcrypto`/`vector` in `template1`, `GRANT SET ON PARAMETER` | Consumes DBA-provisioned roles & extensions | Inherits `pgcrypto`/`vector` from `template1` on `CREATE DATABASE` | **DENIED (`42501`)** | **DENIED (`42501`)** |
| Schema `opc` (Source DB) | Bootstrap transfer to `opc_migrator` (Sec. 3.2-E) | `ALL` (Owner) | `USAGE` + `SELECT` on `opc.*` (read-only on source) | `USAGE` only (no `CREATE`) | `USAGE` only (no `CREATE`) |
| 129 `opc.*` Tables (Source DB) | Bootstrap transfer (Sec. 3.2-E) | `ALL` (Owner, `BYPASSRLS`) | `SELECT` (`BYPASSRLS`) | `SELECT, INSERT, UPDATE, DELETE` — **strict `FORCE RLS`**, **NO `TRUNCATE`** | `SELECT, INSERT, UPDATE, DELETE` — **strict `FORCE RLS`**, **NO `TRUNCATE`** |
| `opc.capability_eval_order_seq` & future seqs | Bootstrap transfer (Sec. 3.2-E) | `ALL` (Owner) | `SELECT` only *(read-only on source; owner on restore target)* | `USAGE, SELECT` | `USAGE, SELECT` |
| `opc.current_company_id()` (`STABLE`, `INVOKER`) | Bootstrap | Owner / `EXECUTE` | **DENIED (`42501`)** on source (`BYPASSRLS` bypasses RLS; `0011:140-141` grants `EXECUTE` strictly to `opc_app, opc_runtime`) / Owner on owned restore target DB | `EXECUTE` | `EXECUTE` |
| `opc.resolve_bearer_token_rls(text)` (`DEFINER`) | Bootstrap | Owner (`BYPASSRLS`) | **DENIED (`42501`)** *(proven live in `GAP-RLS-06` test)* | **`EXECUTE` (Exclusive)** | **DENIED (`42501`)** |
| `opc.runtime_list_*_company_ids()` (**10** helpers, `DEFINER`) | Bootstrap | Owner (`BYPASSRLS`) | **DENIED (`42501`)** *(all 10 proven live in `GAP-RLS-06` test)* | **DENIED (`42501`)** | **`EXECUTE` (Exclusive — UUIDs ONLY)** |
| `public.opc_schema_migrations` | Bootstrap transfer (Sec. 3.2-E) | `ALL` (Owner) | `SELECT` (source, granted in §3.2-D & §3.2-E) / `ALL` (owned restore target DB) | **DENIED (`42501`)** | **DENIED (`42501`)** |
| `CREATE/DROP DATABASE` & `SET LOCAL session_replication_role = 'replica'` | Allowed | `CREATE DATABASE` only (no `session_replication_role` needed) | **Allowed without `SUPERUSER`** (`CREATEDB` + `GRANT SET ON PARAMETER session_replication_role`) | **DENIED (`42501`)** | **DENIED (`42501`)** |

### 3.2 Critical Deployment Invariants & One-Time DBA Bootstrap SQL

1. **One-Time DBA Cluster Bootstrap (Outside Git / Secret-Vaulted Passwords):**
   ```sql
   -- A. Pre-install extensions into template1 (and existing target DB) so non-superuser CREATEDB inherits them:
   \c template1
   CREATE EXTENSION IF NOT EXISTS pgcrypto;
   CREATE EXTENSION IF NOT EXISTS vector;

   -- B. Provision cluster roles (ZERO passwords committed in migrations SQL):
   CREATE ROLE opc_app      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
   CREATE ROLE opc_runtime  NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT;
   CREATE ROLE opc_migrator LOGIN   NOSUPERUSER CREATEDB   NOCREATEROLE BYPASSRLS   NOREPLICATION PASSWORD '<vault-migrator-secret>';
   CREATE ROLE opc_recovery LOGIN   NOSUPERUSER CREATEDB   NOCREATEROLE BYPASSRLS   NOREPLICATION PASSWORD '<vault-recovery-secret>';
   CREATE ROLE opc_app_svc     LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION IN ROLE opc_app     PASSWORD '<vault-app-secret>';
   CREATE ROLE opc_runtime_svc LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION IN ROLE opc_runtime PASSWORD '<vault-runtime-secret>';

   -- C. PostgreSQL 15+ granular GUC privilege: lets non-superuser opc_recovery replay immutable facts!
   GRANT SET ON PARAMETER session_replication_role TO opc_recovery;

   -- D. Database-scoped grants on maintenance DB `postgres` & target DB (e.g., `opc_prod`):
   --    `createEphemeralPgRestoreTarget` cleanup connects to maintenance DB `postgres` as `opc_recovery`
   --    to run `DROP DATABASE IF EXISTS ... WITH (FORCE)`, so hardened clusters that revoke
   --    `CONNECT ON DATABASE postgres FROM PUBLIC` require this explicit maintenance-DB grant:
   GRANT CONNECT ON DATABASE postgres TO opc_recovery;

   \c opc_prod
   -- GAP-RLS-01 defense-in-depth: block non-privileged roles from creating `pg_temp` tables/domains/functions:
   REVOKE TEMP ON DATABASE opc_prod FROM PUBLIC;
   GRANT CONNECT ON DATABASE opc_prod TO opc_app_svc, opc_runtime_svc, opc_migrator, opc_recovery;
   GRANT USAGE ON SCHEMA opc TO opc_recovery;
   GRANT SELECT ON ALL TABLES IN SCHEMA opc TO opc_recovery;
   -- Read-only source sequence access ONLY (`SELECT` without `USAGE`, preventing `nextval()` mutation on source;
   -- `opc_recovery` owns all tables and sequences inside its disposable restore target DB):
   GRANT SELECT ON ALL SEQUENCES IN SCHEMA opc TO opc_recovery;
   -- Reconcile source migration-ledger read access with Privilege Matrix row `public.opc_schema_migrations`:
   DO $$
   BEGIN
     IF to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
       GRANT SELECT ON TABLE public.opc_schema_migrations TO opc_recovery;
     END IF;
   END
   $$;
   ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT ON TABLES TO opc_recovery;
   ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT ON SEQUENCES TO opc_recovery;
   -- For existing legacy-owned databases (`opc_prod` / `opc_dev`), ALSO run Section 3.2-E below before `0011`.
   ```
   PostgreSQL 16 verification confirms that `LOGIN INHERIT ... IN ROLE opc_app` inherits all `opc_app` table, sequence, and function privileges while keeping `rolsuper = false`, `rolbypassrls = false`, and 100% subjection to `FORCE ROW LEVEL SECURITY`, AND that `opc_recovery` (`rolsuper = false`) runs full ephemeral DR database creation, `migrations/0000..0010` **plus `0011`**, `SET LOCAL session_replication_role = 'replica'`, row replay, verification, and `DROP DATABASE WITH (FORCE)` cleanly!
2. **Section 3.2-E — Existing-Database DBA Ownership Handoff (Legacy `opc` Owner → `opc_migrator`, Run Once Before `0011`):**
   On any existing target database (`opc_prod` / `opc_dev`) whose baseline (`migrations/0000..0010`) was applied by the legacy `opc` role, `opc_migrator` (`rolsuper = false`) does not yet own schema `opc`, its migration-managed objects, or `public.opc_schema_migrations`, and will fail with SQLSTATE `42501` on `0011`'s first owner-only DDL statement (`CREATE INDEX` on `opc.phase0_fact_canary`, `REVOKE/GRANT`, `ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY`, `CREATE POLICY`). Connect to the target database (`\c opc_prod`) as DBA (`postgres` / `opc_dba` / legacy `opc`) and execute the idempotent handoff below **before** `opc_migrator` applies `0011`. *(Uses explicit schema-scoped transfers instead of `REASSIGN OWNED BY` so cluster bootstrap superuser system objects and `public` extensions `pgcrypto`/`vector` are never reassigned.)*
   ```sql
   -- E. Existing-database ownership handoff (run as DBA while connected to target DB `opc_prod`;
   --    on managed Postgres without superuser, run as a role holding membership in both
   --    `opc_migrator` and `opc_recovery`, or run each `ALTER DEFAULT PRIVILEGES` statement
   --    directly as its respective target role):
   --    If managed Postgres reserves database-level ownership, replace `ALTER DATABASE ... OWNER TO`
   --    with `GRANT CREATE ON DATABASE opc_prod TO opc_migrator;`.
   ALTER DATABASE opc_prod OWNER TO opc_migrator;
   GRANT USAGE, CREATE ON SCHEMA public TO opc_migrator;
   ALTER SCHEMA opc OWNER TO opc_migrator;
   -- Transfers `public.opc_schema_migrations` and any owned sequence attached to it:
   ALTER TABLE IF EXISTS public.opc_schema_migrations OWNER TO opc_migrator;

   DO $$
   DECLARE
     v_rec record;
   BEGIN
     -- 1. All tables & partitioned tables in schema `opc`
     --    (also transfers attached indexes, constraints, triggers, TOAST, and owned sequences).
     FOR v_rec IN
       SELECT c.relname AS obj_name
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'opc'
         AND c.relkind IN ('r', 'p')
         AND NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_depend d
           WHERE d.classid = 'pg_catalog.pg_class'::regclass
             AND d.objid = c.oid
             AND d.deptype = 'e'
         )
       ORDER BY c.relname ASC
     LOOP
       EXECUTE format('ALTER TABLE opc.%I OWNER TO opc_migrator', v_rec.obj_name);
     END LOOP;

     -- 2. All sequences in schema `opc` (including standalone `opc.capability_eval_order_seq`).
     FOR v_rec IN
       SELECT c.relname AS obj_name
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'opc'
         AND c.relkind = 'S'
         AND NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_depend d
           WHERE d.classid = 'pg_catalog.pg_class'::regclass
             AND d.objid = c.oid
             AND d.deptype = 'e'
         )
       ORDER BY c.relname ASC
     LOOP
       EXECUTE format('ALTER SEQUENCE opc.%I OWNER TO opc_migrator', v_rec.obj_name);
     END LOOP;

     -- 3. All views in schema `opc`.
     FOR v_rec IN
       SELECT c.relname AS obj_name
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'opc'
         AND c.relkind = 'v'
         AND NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_depend d
           WHERE d.classid = 'pg_catalog.pg_class'::regclass
             AND d.objid = c.oid
             AND d.deptype = 'e'
         )
       ORDER BY c.relname ASC
     LOOP
       EXECUTE format('ALTER VIEW opc.%I OWNER TO opc_migrator', v_rec.obj_name);
     END LOOP;

     -- 4. All materialized views in schema `opc`.
     FOR v_rec IN
       SELECT c.relname AS obj_name
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'opc'
         AND c.relkind = 'm'
         AND NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_depend d
           WHERE d.classid = 'pg_catalog.pg_class'::regclass
             AND d.objid = c.oid
             AND d.deptype = 'e'
         )
       ORDER BY c.relname ASC
     LOOP
       EXECUTE format('ALTER MATERIALIZED VIEW opc.%I OWNER TO opc_migrator', v_rec.obj_name);
     END LOOP;

     -- 5. All functions, procedures & aggregates in schema `opc` (skip extension-owned routines).
     FOR v_rec IN
       SELECT
         p.proname AS obj_name,
         CASE p.prokind
           WHEN 'p' THEN 'PROCEDURE'
           WHEN 'a' THEN 'AGGREGATE'
           ELSE 'FUNCTION'
         END AS routine_kind,
         CASE
           WHEN p.prokind = 'a' AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
             THEN '*'
           ELSE pg_catalog.pg_get_function_identity_arguments(p.oid)
         END AS identity_args
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'opc'
         AND NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_depend d
           WHERE d.classid = 'pg_catalog.pg_proc'::regclass
             AND d.objid = p.oid
             AND d.deptype = 'e'
         )
       ORDER BY p.proname ASC, p.oid ASC
     LOOP
       EXECUTE format(
         'ALTER %s opc.%I(%s) OWNER TO opc_migrator',
         v_rec.routine_kind,
         v_rec.obj_name,
         v_rec.identity_args
       );
     END LOOP;

     -- 6. All user-defined types & domains in schema `opc` (composites, domains, enums, ranges;
     --    excludes table/view rowtypes, auto-generated array/range-coupled multirange types,
     --    and extension-owned types).
     FOR v_rec IN
       SELECT
         t.typname AS obj_name,
         CASE WHEN t.typtype = 'd' THEN 'DOMAIN' ELSE 'TYPE' END AS type_kind
       FROM pg_catalog.pg_type t
       JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'opc'
         AND t.typtype IN ('c', 'd', 'e', 'r', 'm')
         AND (
           t.typrelid = 0
           OR EXISTS (
             SELECT 1
             FROM pg_catalog.pg_class c
             WHERE c.oid = t.typrelid
               AND c.relkind = 'c'
           )
         )
         AND NOT EXISTS (
           SELECT 1
           FROM pg_catalog.pg_depend d
           WHERE d.classid = 'pg_catalog.pg_type'::regclass
             AND d.objid = t.oid
             AND d.deptype = 'e'
         )
         AND NOT (
           t.typtype = 'm'
           AND EXISTS (
             SELECT 1
             FROM pg_catalog.pg_depend d
             WHERE d.classid = 'pg_catalog.pg_type'::regclass
               AND d.objid = t.oid
               AND d.refclassid = 'pg_catalog.pg_type'::regclass
               AND d.deptype = 'i'
           )
         )
       ORDER BY t.typname ASC
     LOOP
       EXECUTE format(
         'ALTER %s opc.%I OWNER TO opc_migrator',
         v_rec.type_kind,
         v_rec.obj_name
       );
     END LOOP;
   END
   $$;

   -- Re-assert source-DB read-only access for `opc_recovery` and default privileges for `opc_migrator`
   -- (`SELECT` only on sequences — withholding `USAGE` prevents `nextval()` mutation on source):
   GRANT USAGE ON SCHEMA opc TO opc_recovery;
   GRANT SELECT ON ALL TABLES IN SCHEMA opc TO opc_recovery;
   GRANT SELECT ON ALL SEQUENCES IN SCHEMA opc TO opc_recovery;
   DO $$
   BEGIN
     IF to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
       GRANT SELECT ON TABLE public.opc_schema_migrations TO opc_recovery;
     END IF;
   END
   $$;
   ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT ON TABLES TO opc_recovery;
   ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT ON SEQUENCES TO opc_recovery;

   -- Transfer `0011` owner-scoped `pg_default_acl` hardening (`opc_recovery` -> `opc_migrator`) when
   -- promoting a persistent DR restored database where `0011` was already applied by `opc_recovery`
   -- (because `runMigrations` skips already-applied `0011`, leaving `opc_migrator` with PG's built-in
   -- global `PUBLIC EXECUTE` default on future functions and leaving stale `pg_default_acl` rows on
   -- `opc_recovery`). On pre-`0011` legacy DBs, `0011` applies these defaults directly as `opc_migrator`.
   DO $$
   DECLARE
     v_0011_active boolean := false;
   BEGIN
     IF to_regclass('public.opc_schema_migrations') IS NOT NULL THEN
       SELECT EXISTS (
         SELECT 1
         FROM public.opc_schema_migrations
         WHERE filename IN ('0011_rls_non_superuser.sql', '0011_rls_non_superuser_candidate.sql')
       ) INTO v_0011_active;
     END IF;

     IF NOT v_0011_active THEN
       SELECT EXISTS (
         SELECT 1
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'opc'
           AND p.proname = 'current_company_id'
       ) INTO v_0011_active;
     END IF;

     IF v_0011_active THEN
       -- Set incoming owner `opc_migrator`'s 0011 owner-wide function default ACL + schema `opc` defaults:
       ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator REVOKE ALL ON FUNCTIONS FROM PUBLIC;
       IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opc_app')
          AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opc_runtime') THEN
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc REVOKE ALL ON TABLES FROM PUBLIC;
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO opc_app, opc_runtime;
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc REVOKE ALL ON SEQUENCES FROM PUBLIC;
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT USAGE, SELECT ON SEQUENCES TO opc_app, opc_runtime;
       END IF;

       -- Clean up outgoing restore owner `opc_recovery`'s stale `0011` `pg_default_acl` entries now that
       -- `opc_recovery` no longer owns or creates objects on this promoted database:
       ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
       IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opc_app') THEN
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery IN SCHEMA opc REVOKE ALL ON TABLES FROM opc_app;
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery IN SCHEMA opc REVOKE ALL ON SEQUENCES FROM opc_app;
       END IF;
       IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'opc_runtime') THEN
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery IN SCHEMA opc REVOKE ALL ON TABLES FROM opc_runtime;
         ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery IN SCHEMA opc REVOKE ALL ON SEQUENCES FROM opc_runtime;
       END IF;
     END IF;
   END
   $$;
   ```
3. **`FORCE ROW LEVEL SECURITY` + `SECURITY DEFINER` Function Owner Contract & `GAP-RLS-01` / `F-002` Hardening:** Under `FORCE ROW LEVEL SECURITY`, even a table owner without `BYPASSRLS` is subject to RLS! Therefore, **`opc_migrator` (`LOGIN NOSUPERUSER CREATEDB NOCREATEROLE BYPASSRLS`, owning schema `opc`)** is the **sole** production schema owner and `SECURITY DEFINER` function owner for `opc.resolve_bearer_token_rls` and all **10** `opc.runtime_list_*_company_ids` functions (enforced by staged `0011` Section 3 `:111` + Section 8 `:806-837` requiring `current_user = n.nspowner`, `p.proowner = n.nspowner`, and `rolbypassrls OR rolsuper`, verified by Test 11 at `tests/integration/batch5-rls-migration-readiness.test.ts:5401-5603`; a separate definer-owner role will fail the forward gate). Neither `opc_app` nor `opc_runtime` ever receives `BYPASSRLS`. **Batch 5.4.1 `GAP-RLS-01` (HIGH) + `F-002` (HIGH) remediation:** Because PostgreSQL implicitly searches `pg_temp` *before* `pg_catalog` whenever `pg_temp` is omitted from `SET search_path`, a `SECURITY DEFINER` function pinning `SET search_path = opc, pg_catalog` with an unqualified cast (`'[]'::jsonb`) was vulnerable to a malicious `CREATE DOMAIN pg_temp.jsonb` privilege escalation by `opc_app`. Candidate `0011` now:
   - Pins **`SET search_path = pg_catalog, pg_temp`** on all **12** helper functions (`1` `INVOKER` + `11` `DEFINER`) and explicitly schema-qualifies all `pg_catalog.*` (`::pg_catalog.jsonb`, `::pg_catalog.uuid`, `pg_catalog.clock_timestamp()`) and `opc.*` references;
   - Adds defense-in-depth `AND (p.kind <> 'agent' OR p.agent_lifecycle = 'ACTIVE')` in `opc.resolve_bearer_token_rls` (`GAP-RLS-07b`) and widens `0011`/rollback loops to `relkind IN ('r', 'p')` (`GAP-RLS-07a`);
   - Enforces a fail-closed owner guard (`DO $$ ... END $$;`) directly before Section 3 `ALTER DEFAULT PRIVILEGES` (`current_user = nspowner`), preventing a non-owner DBA apply against an `opc_migrator`-owned `opc` schema from writing DBA-keyed `pg_default_acl` entries (`F-002`);
   - Enforces in Section 8's atomic post-migration gate that: (a) all **12/12** helpers carry `search_path=pg_catalog, pg_temp` in `pg_proc.proconfig`, (b) all **11/11** `SECURITY DEFINER` helpers (`opc.resolve_bearer_token_rls` + all `10` `opc.runtime_list_*`) are owned by schema `opc` owner (`p.proowner = n.nspowner`), and (c) that schema/definer owner holds `rolbypassrls = true OR rolsuper = true` (`F-002`), paired with §3.2-D `REVOKE TEMP ON DATABASE opc_prod FROM PUBLIC;`.
4. **Owner-Wide Default Function Privilege Policy & Rollback Symmetry (`F-006` + `F-001` + `GAP-RLS-02`) + Tightened Section 8 Role Gate:**
   - PostgreSQL grants `EXECUTE` on newly created functions to `PUBLIC` via a built-in global default ACL. A schema-scoped `ALTER DEFAULT PRIVILEGES IN SCHEMA opc REVOKE ALL ON FUNCTIONS FROM PUBLIC;` does **NOT** suppress that built-in global `PUBLIC` `EXECUTE` grant; therefore candidate `0011` Section 3 executes **owner-wide** `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;` (intentionally omitting `IN SCHEMA opc`) so future functions created by `opc_migrator` (e.g., future `0012+` `SECURITY DEFINER` helpers) are never implicitly executable by `opc_app` or `opc_runtime` via `PUBLIC`.
   - Candidate `0011` Section 8's atomic post-migration gate asserts that `pg_roles` contains **strictly `2`** matching base roles (`opc_app`, `opc_runtime`), that neither role carries `rolsuper`, `rolbypassrls`, `rolcreatedb`, `rolcreaterole`, `rolreplication`, or **`rolinherit = true`**, that all **12/12** candidate helpers carry `search_path=pg_catalog, pg_temp` in `pg_proc.proconfig`, and that all **11/11** `SECURITY DEFINER` helpers are owned by schema `opc`'s owner with `rolbypassrls = true OR rolsuper = true` (`F-002`).
   - **Single-statement server-side atomic rollback & `pg_default_acl` verification (`F-001` + `GAP-RLS-02`):** The ENTIRE `0011_rls_non_superuser_rollback.sql` script (Sections 0..6) is consolidated into **ONE single server-side atomic `DO $$ ... END $$;` statement**. Even an accidental plain `psql -f 0011_rls_non_superuser_rollback.sql` WITHOUT `-v ON_ERROR_STOP=1` or `--single-transaction` executes atomically on the server and rolls back cleanly with ZERO partial mutations when Section 0 (`current_user IS DISTINCT FROM v_opc_owner`) or any later check raises `P0001`. Section 4 re-verifies owner match before `ALTER DEFAULT PRIVILEGES`, and Section 6 asserts `0` lingering `opc_app`/`opc_runtime` table/sequence default grants and `0` lingering owner-wide function `PUBLIC EXECUTE` revokes in `pg_default_acl` for the schema `opc` owner.
5. **Post-Restore Persistent DR Ownership & Default-ACL Handoff (`opc_recovery → opc_migrator`):**
   - When `restoreFromBackupBundle` (`packages/operations/src/replay-and-recovery.ts:5655-5965`) restores a verified backup bundle onto a **persistent** target database under `opc_recovery` with `0000..0010` + `0011` applied, `opc_recovery` initially owns the restored database, schema `opc`, all `129` tables, `1` sequence (`opc.capability_eval_order_seq`), all `34` `opc.*` functions (`22` baseline trigger functions + `12` `0011` RLS/discovery helpers), `public.opc_schema_migrations`, AND the `0011` `pg_default_acl` entries (including owner-wide `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;` keyed to `defaclrole = opc_recovery`).
   - Because `runMigrations` skips already-applied `0011`, simply transferring object ownership without updating `pg_default_acl` would leave `opc_migrator` with PostgreSQL's built-in global `PUBLIC EXECUTE` default on future `0012+` functions and leave stale `0011` default ACL entries attached to `opc_recovery`. Before promoting that persistent restored database into live service, operators **MUST** run **Section 3.2-E** (substituting `<restored_db>` for `opc_prod`) to transfer object ownership (`opc_recovery → opc_migrator`), apply `opc_migrator`'s `0011` owner-wide function & schema-`opc` default ACL hardening (`ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator REVOKE ALL ON FUNCTIONS FROM PUBLIC;` plus `opc_app`/`opc_runtime` table/sequence defaults), and reset `opc_recovery`'s stale `0011` `pg_default_acl` entries (`ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery GRANT EXECUTE ON FUNCTIONS TO PUBLIC;` plus revoking stale `opc_app`/`opc_runtime` defaults), plus **Section 3.2-D** (`REVOKE TEMP` + `GRANT CONNECT ON DATABASE <restored_db> TO opc_app_svc, opc_runtime_svc, opc_migrator, opc_recovery;`). Automated PG16 verification proves `remaining_legacy_objects === 0`, zero stale `opc_recovery` `pg_default_acl` rows, `42501` denial on new `opc_migrator` probe functions for both `opc_app` and `opc_runtime`, full `opc_app` tenant RLS isolation, and symmetric `0011` rollback restoration as `opc_migrator`. **Pre-cutover DR engineering notes (`GAP-RLS-03`):** (a) cold-standby DBA §3.2-A/B/C bootstrap (`template1` extensions + roles + `GRANT SET ON PARAMETER session_replication_role TO opc_recovery`) is a mandatory cluster prerequisite before any `opc_recovery` restore; (b) `replay-and-recovery.ts:4940,5967` checks `opc.company` emptiness only for the target `companyId`, and `opc.capability_eval_order_seq` is not yet resynchronized to `MAX(eval_seq)` post-restore (retained as pre-cutover engineering work in [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md) §4).

---

## 4. Transaction-Scoped `app.company_id` & Connection Pool Reuse Contract

### 4.1 `withTenantTransaction` Contract (`packages/kernel/src/db/client.ts` — Post-Approval)

Every tenant-scoped read or write MUST execute inside a transaction that binds `app.company_id` locally (`is_local = true`):

```ts
export async function withTenantTransaction<T>(
  pool: Pool,
  targetCompanyId: CompanyId,
  fn: (client: PoolClient) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  const validCompanyId = companyId(targetCompanyId);
  return await withTransaction(
    pool,
    async (client) => {
      await client.query("SELECT set_config('app.company_id', $1, true)", [validCompanyId]);
      return await fn(client);
    },
    options,
  );
}
```

### 4.2 Pool Hygiene & Fail-Closed Guarantees

> **CRITICAL GUC NAME WARNING — `app.company_id` ONLY (NOT `app.current_company_id`)**
> `opc.current_company_id()` reads strictly `current_setting('app.company_id', true)`. Passing `app.current_company_id` (a common typo from external Postgres RLS examples) does **not** raise an error in PostgreSQL — it silently sets an unused custom GUC while `opc.current_company_id()` remains `NULL`. Under PostgreSQL RLS, `USING`-filtered vs `WITH CHECK`-filtered statements fail closed differently (`F-009`):
> - **`USING`-filtered `SELECT` / `UPDATE` / `DELETE`** evaluates `company_id = NULL` (`UNKNOWN`) and **returns `0` rows / affects `0` rows silently without raising `42501`** (specifically, an unbound `UPDATE opc.media_storage_reservation SET status = 'RELEASED'` at `apps/server/src/background-runtime.ts:8819` would silently affect `0` rows and leave the reservation `ACTIVE`!).
> - **`WITH CHECK`-rejected `INSERT` (and `UPDATE` changing `company_id` to an unauthorized value)** raises PostgreSQL SQLSTATE **`42501`** (`new row violates row-level security policy`).
> All application cutover code and runbook smoke checks MUST use the exact GUC name **`app.company_id`**.

1. **Strict Ban on Session-Level GUC:** `SET app.company_id = ...` and `set_config('app.company_id', ..., false)` are strictly prohibited across the entire codebase. Transaction-local `set_config('app.company_id', ..., true)` (equivalent to `SET LOCAL`) is automatically discarded by PostgreSQL upon `COMMIT` or `ROLLBACK`, making it 100% safe across `pg.Pool` reuse AND PgBouncer transaction pooling.
2. **Broken-Connection Eviction:** `withTransaction` in `packages/kernel/src/db/client.ts:25-53` already sets `destroyClient = true` (`:45`) and calls `client.release(destroyClient)` (`:50`) whenever `ROLLBACK` fails, preventing poisoned sockets from returning to the pool.
3. **Fail-Closed `opc.current_company_id()`:**
   - Declared `STABLE` (NEVER `IMMUTABLE` — `IMMUTABLE` would let PostgreSQL constant-fold tenant context across prepared statement invocations and leak rows!).
   - Validates `current_setting('app.company_id', true)` against strict UUID regex `^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`, returning `NULL::uuid` instead of raising `22P02` on unset, empty `''`, or malformed values.
   - Because `company_id = NULL` evaluates to `UNKNOWN` (falsy in RLS), any uninitialized, reset, or pooled connection fails closed: `0` visible/affected rows silently without raising `42501` on `USING`-filtered `SELECT`/`UPDATE`/`DELETE`, and `42501` on `WITH CHECK`-rejected `INSERT` (or `UPDATE` changing `company_id`).
4. **No Bare Tenant `pool.query(...)`:** Under `FORCE RLS`, any bare `pool.query(...)` on a tenant table outside `withTenantTransaction` fails closed (`0` visible/affected rows silently without `42501` on `USING`-filtered `SELECT`/`UPDATE`/`DELETE`, or `42501` on `WITH CHECK`-rejected `INSERT` or `company_id`-changing `UPDATE`). Only `SELECT 1` healthchecks, `to_regclass(...)` catalog checks, `clock_timestamp()`, `opc.resolve_bearer_token_rls($1)`, and `opc.runtime_list_*_company_ids()` may execute outside a tenant transaction.

---

## 5. Exhaustive Code-Level Impact Audit Across All 4 Database Entrypoints (`0c34c9f` / Batch 5.4.2)

Static codebase audit of non-test runtime source files across `packages/` and `apps/` reconciled **`105` current direct non-`client` `*.query(...)` sites** (`103` on historical Batch 5.4 baseline `d0cd59c` + `2` Batch 5.4.1 media stream-ticket `opc.api_token` lookups at `founder-threads-routes.ts:1914,1968`), **`35` `withTransaction(...)` call sites**, AND **`3` `pool.connect()` sites** (`packages/kernel/src/db/client.ts:30`, `packages/kernel/src/db/migrate.ts:98`, and **`1` critical raw non-helper `pool.connect()` + manual `BEGIN` site** at `packages/evolution/src/evolution-pipeline.ts:3866-3946` [`pool.connect()` `:3877`, `BEGIN` `:3880`]). Notably, Batch 5.4.1 multiline scanning uncovered **4 `.catch`-swallowed multiline queries in `apps/server/src/background-runtime.ts`** (`:5193, :6014, :8819 [WRITE], :9786`), correcting the previously reported single-line count of `63` to **`67`**, and explicitly itemized **`5` `restoreTarget.pool.query`** sites (`replay-and-recovery.ts:4892,4940,5619,5967,6551`), **`1` `to_regclass`** catalog check (`evolution-pipeline.ts:3839`), and **`2` test-DB admin lifecycle queries** (`packages/kernel/src/db/test-db.ts:63,74`). Every site maps cleanly to one of the 4 entrypoints below (complete file-by-file inventory in [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md) §5):

### 5.1 Entrypoint 1: Pre-Tenant HTTP Auth, Direct HTTP Routes & External MCP Activation/Hydration (`opc_app`)

| File & Line(s) (Current Working Tree) | Current Behavior | Required Cutover Change (Post-Approval) |
|---|---|---|
| `apps/server/src/auth.ts:33-48` + `packages/kernel/src/services/governance.ts:118-159` (`resolveBearerToken`, `pool.query` at `:126`) | Direct `pool.query` joining `opc.api_token`, `opc.principal`, `opc.company` **before** `company_id` is known | Replace SQL body with `SELECT company_id, principal_id, kind, scopes_json FROM opc.resolve_bearer_token_rls($1)` (runs as `opc_app` without `app.company_id`; `opc.api_token` remains 100% locked under `FORCE RLS`) |
| `apps/server/src/routes.ts:714` (`GET /api/health`) | `await pool.query('SELECT 1')` healthcheck | **No change required** (touches no tenant table) |
| `apps/server/src/routes.ts:1392-1466` (`POST /api/tasks/:id/transition`) | Pre-transition `opc.task` + `opc.proposal_dispatch` check via `bus.preflightAuthorizeAndCheckReceipt` (`:1400`) | **Protected automatically** once `CommandBus.preflightAuthorizeAndCheckReceipt` switches to `withTenantTransaction` (§5.2) |
| `apps/server/src/founder-desk-routes.ts` (**4** `pool.query` at `:6566, :6855, :8298` + multiline `:8583`; **3** `withTransaction` at `:5964, :6690, :8759`) | Direct tenant queries/txs on `media_attachment`, `conversation_*`, `principal` | Wrap all sites in `withTenantTransaction(pool, auth.companyId, ...)` |
| `apps/server/src/founder-threads-routes.ts` (**12** `pool.query`: Batch 5.4.1 media ticket `opc.api_token` checks at `:1914, :1968` + `4` single-line `:4050, :4086, :4144, :5767` + `6` multiline `:2528, :3673, :4036, :4102, :4115, :4132`; **11** `withTransaction` at `:1689, :1748, :2287, :2441, :2582, :2798, :2837, :2901, :3131, :3685, :3709`) | Direct tenant queries/txs on `api_token`, `task`, `proposal_dispatch`, `conversation_thread`, `media_*` | Wrap all 10 post-auth sites + `:1914` in `withTenantTransaction(pool, auth.companyId, ...)` and wrap `:1968` (`GET /api/media/:id/content?ticket=`) in `withTenantTransaction(pool, claims.companyId, ...)` (using the verified HMAC ticket's `claims.companyId` so `opc.api_token` remains locked under `FORCE RLS`) |
| `apps/server/src/mcp-routes.ts:642-775` (`createMcpActivationFence`, `withTransaction` at `:653`; invoked for External MCP `connect` at `:984` & `reconnect` at `:1141`) | Calls `withTransaction(params.pool, ...)` without binding `app.company_id`, then locks `opc.company_guard` (`lockCompanyGuard` at `:654`) and reads `opc.company` & `opc.provider_continuity_plan` | Switch `:653` to `withTenantTransaction(params.pool, params.auth.companyId, ...)` using authenticated `auth.companyId` while preserving the post-handshake `SELECT ... FROM opc.company_guard WHERE company_id = $1 FOR UPDATE` activation fence, `opc.company` status check, and `opc.provider_continuity_plan` (and any `opc.degradation_state_log`) continuity checks |
| `apps/server/src/app.ts:117-230` (`hasBlockingContinuityTier` at `:117-141` [`queryable.query` `:121, :127`] & `hydratePersistedExternalMcpServersFromDb` at `:148-230` [`params.pool.query` `:163`, `withTransaction` `:186`]; invoked on `onReady` at `:340-349` and startup at `apps/server/src/index.ts:860-872`) | Bare `params.pool.query` (`:163-171`) + `hasBlockingContinuityTier(params.pool, rawCompanyId)` (`:175`, querying `opc.provider_continuity_plan` at `:127-133`) in `isCompanyAllowed`, plus `withTransaction(params.pool, ...)` (`:186-213`) activation fence in `runActivationUnderFence` | Wrap BOTH `isCompanyAllowed` (`:159-177`, passing the tx `client` to `hasBlockingContinuityTier`) AND `runActivationUnderFence` (`:178-214`) in `withTenantTransaction(params.pool, toCompanyId(rawCompanyId), ...)` using each persisted record's pre-validated UUID `companyId` (`EXTERNAL_MCP_COMPANY_UUID_PATTERN` checked at `:160` & `:183` from `ExternalMcpConfigStore`) while preserving `opc.company`, `opc.company_guard FOR UPDATE`, and `opc.provider_continuity_plan` (and any `opc.degradation_state_log`) checks *(also works identically on `runtimePool` / `opc_runtime_svc`; see §5.3)* |
| `apps/server/src/index.ts:684-794` (`connectStartupExternalMcpServersFromJson`, `params.pool.query` at `:745`, invoked at `:895`) | Startup check `SELECT id FROM opc.company WHERE id = $1` | Wrap in `withTenantTransaction(params.pool, toCompanyId(rawCompanyId), ...)` (since `rawCompanyId` is already validated against `UUID_PATTERN` at `:730`) |

### 5.2 Entrypoint 2: Kernel `CommandBus`, `bootstrapCompany` & Package-Level Transactions (`opc_app` / `opc_runtime`)

| File & Line(s) (Current Working Tree) | Current Behavior | Required Cutover Change (Post-Approval) |
|---|---|---|
| `packages/kernel/src/bus.ts:1580, 1636, 1739` (`preflightAuthorizeAndCheckReceipt` `:1560`, `execute` `:1609`, `recordDeniedAudit` `:1726`) | Calls `withTransaction(this.pool, ...)` without setting `app.company_id` | Switch all 3 choke points to `withTenantTransaction(this.pool, validCompanyId, ...)`. **Immediately protects all 18+ `CommandBus` commands** across `@opc/kernel`, `@opc/org`, `@opc/evolution`, and `@opc/operations`! |
| `packages/kernel/src/services/governance.ts:197-498` (`bootstrapCompany`, `withTransaction` at `:257`) | Calls `withTransaction(pool, ...)` to check/insert new `opc.company` + initial entities | Switch to `withTenantTransaction(pool, targetCompanyId, ...)` BEFORE `SELECT/INSERT opc.company` (verified in PG16 test: `WITH CHECK (id = opc.current_company_id())` succeeds for brand-new company creation!); map PG `23505` on explicit bootstrap principal IDs to `CONFLICT_CAS` |
| `packages/kernel/src/services/waits.ts:578` (`wakeDueWaits` `:572`) | Calls `withTransaction(pool, ...)` with `validCompanyId` | Switch to `withTenantTransaction(pool, validCompanyId, ...)` |
| `packages/kernel/src/services/quota-queue.ts:2769` (`promoteQueuedTickets` `:2758`) | Calls `withTransaction(pool, ...)` with `validCompanyId` | Switch to `withTenantTransaction(pool, validCompanyId, ...)` |
| `packages/operations/src/continuity-drills.ts:1225, 1244, 1265, 1289, 1326` | 5 `withTransaction` calls on `continuity_probe_claim` / preflight with `targetCompanyId` | Switch all 5 sites to `withTenantTransaction(pool, targetCompanyId, ...)` |
| `packages/evolution/src/canary-runtime-router.ts:107` & `packages/evolution/src/evolution-pipeline.ts:3839, 3850, 4313` | `to_regclass('opc.capability_head')` catalog probe (`:3839`, touches no tenant table) + tenant-scoped `pool.query` calls (`loadCapabilityHeadToolRow` `:3850`, `reconcileCompanyPromotedToolsFromDb` `:4313`, canary route snapshot `:107`) that already receive `companyId` | Leave `:3839` (`to_regclass`) unchanged; wrap `:107, :3850, :4313` in `withTenantTransaction(pool, validCompanyId, ...)` (when passed a `Pool`; if already inside a `PoolClient` tenant tx, reuse directly) |
| **`packages/evolution/src/evolution-pipeline.ts:3866-3946` (`verifyPromotedToolHeadBeforeSandboxRun`) — CRITICAL RAW-CLIENT CALLSITE** | Acquires raw `pool.connect()` (`:3877`) + manual `BEGIN` (`:3880`) **without setting `app.company_id`**, then runs `SELECT 1 FROM opc.capability_head ... FOR SHARE` (`:3884-3891`) and verifies `opc.capability_head` / `opc.capability_version` / `opc.change_proposal` (`:3899-3932`). **Under `FORCE RLS`, missing `set_config('app.company_id', $1, true)` causes `lockRes.rows.length === 0` → returns `false` and silently blocks 100% of promoted MCP tool executions!** | Refactor onto `withTenantTransaction(pool, params.companyId, ...)` (or issue `await client.query("SELECT set_config('app.company_id', $1, true)", [params.companyId])` immediately after `BEGIN` at `:3880`) so `FOR SHARE` serialization + live-head provenance check execute under bound tenant context |
| `packages/kernel/src/db/test-db.ts:63, 74` (`CREATE DATABASE` / `DROP DATABASE`) | Test-only helper module in `src/db/` (not used in production HTTP/runtime paths) | **No runtime cutover change required** (isolated test DBA harness only) |

### 5.3 Entrypoint 3: Background Runtime & Startup Promoted/Persisted MCP Hydration (`opc_runtime` Separate Pool)

`apps/server/src/index.ts` will instantiate a dedicated `runtimePool` (`OPC_RUNTIME_DATABASE_URL` → `opc_runtime_svc IN ROLE opc_runtime`) passed to `OpcServerBackgroundRuntime`, unscoped startup `hydratePromotedToolsFromDb`, and (optionally) `hydratePersistedExternalMcpServersFromDb`, strictly separated from HTTP `appPool` (`OPC_DATABASE_URL` → `opc_app_svc IN ROLE opc_app`).

- **`hydratePromotedToolsFromDb` `runtimePool` Split & Stale Binding Reconciliation (`apps/server/src/app.ts:319-324`, `apps/server/src/index.ts:839-844`):**
  Currently BOTH `createOpcServer`'s `onReady` hook (`apps/server/src/app.ts:319-324`) and `startServerFromEnv` (`apps/server/src/index.ts:839-844`) invoke unscoped `hydratePromotedToolsFromDb({ pool: deps.pool, ... })` using HTTP `deps.pool` (`appPool` / `opc_app_svc`), which runs a cross-company `SELECT ... FROM opc.capability_head` (`packages/evolution/src/evolution-pipeline.ts:4442-4487`). Under `FORCE RLS`, `opc_app` is strictly denied `opc.runtime_list_promoted_tool_company_ids()` (`42501`) and sees `0` rows on bare `opc.capability_head`. Post-approval cutover MUST expose `runtimePool` on `CreateOpcServerDeps`, route BOTH unscoped startup/onReady hydration calls (`app.ts:319-324` & `index.ts:839-844`) onto `runtimePool`, and reconcile the **union** of (a) company IDs returned by `opc.runtime_list_promoted_tool_company_ids()` AND (b) company IDs that currently hold existing promoted bindings in `ManagedMcpGateway` (`PROMOTED_TOOL_BINDINGS.get(input.mcpGateway)`, mirroring `packages/evolution/src/evolution-pipeline.ts:4463`) via per-company `reconcileCompanyPromotedToolsFromDb` inside `withTenantTransaction(runtimePool, cid, ...)`. Reconciling that union guarantees that when a company's final eligible promoted tool is revoked, disabled, or quarantined (removing the company from Phase A discovery), its stale runtime binding is still reconciled and unregistered from `ManagedMcpGateway`. Single-company post-publish reconciliations remain on `appPool` under `withTenantTransaction(appPool, companyId, ...)`. **Explicit cutover test requirement:** during Stage 2 cutover verification under `opc_runtime`, hydrate an active promoted tool for a company, revoke/disable that company's **final** eligible promoted tool, run a second unscoped `hydratePromotedToolsFromDb` on `runtimePool`, and assert the company's stale runtime binding is cleanly unregistered from `ManagedMcpGateway`.
- **Multi-Tenant Fairness Scheduler Per-Company Fan-Out + In-Memory Fair Merge (`apps/server/src/background-runtime.ts:4184-4200, 4464-4594`):**
  At `0c34c9f` (Batch 5.4.1 / Batch 5.4.2), `tickSteps` runs two cross-tenant SQL queries when `#enableMultiTenantFairness` is enabled:
  1. `:4184-4200` — prunes stale entries from `#scanCyclePendingReconsiderStepIds` via a single cross-tenant `SELECT s.id FROM opc.step s ... WHERE s.id = ANY($1::uuid[])`;
  2. `:4464-4594` — computes cross-tenant fairness ranking (`company_running` live-lease count, `company_last_serviced` max lease timestamp, `ROW_NUMBER() OVER (PARTITION BY ec.company_id ...)` → `fair_rank_num`, `tenant_last_serviced_us`, `is_due_reconsider`, `effective_priority_num`, `step_created_at`, `step_id`, plus `overflowFloorClause` and `keysetClause`) in a single cross-tenant CTE query.
  Under `FORCE RLS` (`opc_runtime`), a single cross-tenant query over `opc.step`/`opc.task`/`opc.lease` returns `0` rows. Post-approval cutover MUST refactor BOTH sites into **Two-Phase Per-Company Fan-Out + In-Memory Fair Merge**:
  - For `:4184-4200`, group `#scanCyclePendingReconsiderStepIds` by its already-stored `companyId` value (`Map<stepId, companyId>`) and prune each company inside `withTenantTransaction(runtimePool, cid, ...)`.
  - For `:4464-4594`, call `opc.runtime_list_ready_step_company_ids()` in Phase A, fan out per discovered `cid` inside `withTenantTransaction(runtimePool, cid, ...)` to fetch that tenant's `active_running`, `last_serviced_us`, and bounded top-`k` eligible steps ordered by `(is_due_reconsider DESC, effective_priority_num DESC, step_created_at ASC, step_id ASC)` (applying that tenant's `activeOverflowFloors.get(cid)` and `excludedStepIds`), compute `fair_rank_num = active_running + intra_company_row_number` per tenant, and merge globally in memory sorted by `(fair_rank_num ASC, tenant_last_serviced_us ASC, is_due_reconsider DESC, effective_priority_num DESC, step_created_at ASC, step_id ASC)` while applying the keyset cursor and bounded per-tick inspection limits!

Every cross-company scan in `apps/server/src/background-runtime.ts` (**`67`** `this.#pool.query` calls = `63` single-line + **`4` multiline `.catch`-swallowed queries at `:5193` [`conversation_thread`], `:6014` [`lease`], `:8819` [`UPDATE opc.media_storage_reservation` — `USING`-filtered `UPDATE` silently affects `0` rows without raising `42501` under `FORCE RLS`, leaving the reservation `ACTIVE` if unwrapped!], `:9786` [`cognitive_strategy_profile`]** + `6` `withTransaction` at `:8572, :8674, :11732, :11856, :12103, :12125`) and `packages/evolution/src/evolution-pipeline.ts:4442` transitions to the **Two-Phase Discovery + Per-Company RLS Pattern**:
1. **Phase A (Discovery):** Call narrow `SECURITY DEFINER` function `opc.runtime_list_*_company_ids()` → returns **ONLY `company_id uuid[]`** (zero business data).
2. **Phase B (Per-Company Tenant Execution):** Iterate discovered `cid`s and run all detailed reads/writes inside `withTenantTransaction(runtimePool, cid, ...)` (or `this.#bus` backed by `runtimePool`) under full `FORCE ROW LEVEL SECURITY`.

| Runtime Scan / Operation | Current Location (Current Working Tree) | Staged `opc_runtime` Discovery Helper / Tenant Binding |
|---|---|---|
| Active company enumeration | General sweeps / startup reconciliation | `opc.runtime_list_active_company_ids()` |
| Orphaned background `HELD` reservation sweep | `background-runtime.ts:3205-3314` | `opc.runtime_list_orphaned_reservation_company_ids()` |
| Abandoned `pre_claim_setup` lease recovery (`#recoverExpiredSetupClaims`) | `background-runtime.ts:3322-3435` (query `:3324-3386`; invoked in `#executeHousekeepingTick` at `:3463` BEFORE wait discovery at `:3468-3480`) | **Discovery trade-off:** Reuse `opc.runtime_list_active_company_ids()` for Phase A discovery, then execute the existing per-company expired `pre_claim_setup` lease query (filtering `s.company_id = $1`, checking `opc.step`, `opc.company`, `opc.company_guard`, `opc.lease`, `opc.run`, `opc.wait_anchor`, `opc.audit_log`, and absence of execution evidence across `step_result`, `checkpoint`, `action_intent`, `dispatch_attempt`, `agent_request_ticket`, `artifact_version`, `usage_entry`, bounded by the existing per-tick cap) + `#resolveCompanyGovernanceActor` + `parkExpiredSetupClaim(this.#bus, ...)` inside `withTenantTransaction(runtimePool, cid, ...)` strictly **BEFORE** wait discovery (`opc.runtime_list_due_wait_company_ids()` + `wakeDueWaits`) so parked `deadlineMs: 0` waits wake in the same housekeeping tick. *Trade-off:* reusing `runtime_list_active_company_ids()` avoids widening the `SECURITY DEFINER` surface beyond 10 helpers and is well-suited for small-to-medium active tenant counts (dozens to low hundreds), at the cost of `O(N_active_companies)` per-company scans per housekeeping tick; if production later scales to high multi-tenant cardinality (thousands of active companies), introduce a narrow UUID-only `opc.runtime_list_expired_setup_claim_company_ids()` helper in a subsequent `0012+` migration. |
| Durable wait wakeups (`TIMER` + `EVENT`) | `background-runtime.ts:3468-3489` | `opc.runtime_list_due_wait_company_ids()` |
| Gateway ticket queue promotion / stale reserve expiry | `background-runtime.ts:3491-3526` | `opc.runtime_list_due_queue_company_ids()` |
| Durable outbox webhook subscriptions | `background-runtime.ts:3532-3604` | `opc.runtime_list_webhook_company_ids(p_purpose)` |
| `@opc/org` Mailbox & Handoff TTL sweeps | `background-runtime.ts:3616-3712` | `opc.runtime_list_due_org_sweep_company_ids()` |
| Proactive UTC mission scanner (`PROPOSAL_CANDIDATE_ONLY`) | `background-runtime.ts:3741-3858` | `opc.runtime_list_due_proactive_company_ids()` |
| Ready step candidate scan & multi-tenant fairness (`tickSteps`) | `background-runtime.ts:4184-4200, 4464-4594` | `opc.runtime_list_ready_step_company_ids()` *(excludes `t.paused = true` and `SAFE_STOP` / `READ_ONLY` continuity tiers)* + per-company `withTenantTransaction` fan-out & in-memory fair merge (see above) |
| Blocked-step diagnostic scan (`#diagnoseBlockedReadySteps`) | `background-runtime.ts:11070-11338` | `opc.runtime_list_diagnostic_company_ids()` *(intentionally INCLUDES `t.paused = true` tasks and `SAFE_STOP` / `READ_ONLY` continuity-degraded companies so `TASK_PAUSED` and `CONTINUITY_DEGRADED` diagnostics remain operational under RLS)* |
| Startup promoted `Tool` hydration into `ManagedMcpGateway` | `evolution-pipeline.ts:4442-4487` (`apps/server/src/app.ts:319-324`, `apps/server/src/index.ts:839-844`) | Route unscoped startup/onReady calls onto `runtimePool` (`opc_runtime_svc`) reconciling the **union** of `opc.runtime_list_promoted_tool_company_ids()` AND company IDs currently holding existing promoted bindings in `ManagedMcpGateway` (`PROMOTED_TOOL_BINDINGS.get(input.mcpGateway)`, mirroring `:4463`) via per-company `reconcileCompanyPromotedToolsFromDb` under `withTenantTransaction(runtimePool, cid, ...)` (so revoking a company's final promoted tool still unregisters its stale binding) |
| Startup persisted External MCP server hydration (`hydratePersistedExternalMcpServersFromDb`) | `apps/server/src/app.ts:117-230` (`onReady` at `:340-349`, startup at `apps/server/src/index.ts:860-872`) | **Direct per-company `withTenantTransaction(pool, validatedCompanyId, ...)` — NO cross-company scan needed:** `ExternalMcpConfigStore` already keys persisted records by validated `companyId` (`EXTERNAL_MCP_COMPANY_UUID_PATTERN`), so both `isCompanyAllowed` (`:159-177`, querying `opc.company`, `opc.company_guard`, and `opc.provider_continuity_plan` via `hasBlockingContinuityTier`) and `runActivationUnderFence` (`:178-214`, `opc.company_guard FOR UPDATE` + eligibility/continuity checks) run directly with full tenant-scoped read access on `runtimePool` (`opc_runtime_svc`) or `appPool` (`opc_app_svc`) without adding an extra `runtime_list_*` helper |

*(Note: All per-company helper reads/writes inside `background-runtime.ts` — principal resolution, usage settlement sums, attachment reads, step diagnostics, canary rollout lookup — already hold `company_id` in scope and simply switch from bare `this.#pool.query` to `withTenantTransaction(this.#pool, cid, ...)`.)*

### 5.4 Entrypoint 4: CLI (`apps/cli/src/cli.ts`) & DR Restore / Backup (`packages/operations/src/replay-and-recovery.ts`)

1. **CLI HTTP Mode (`--server-url`):** Zero direct DB access — unaffected.
2. **CLI Direct-DB Mode (`apps/cli/src/cli.ts`):**
   - Standard operator commands (`opc init`, `opc task create`, `opc action list-reconcilable`, `opc stop`, `opc rearm`, `opc dr backup`, etc.) run via `resolveBearerToken` + `CommandBus` (`withTenantTransaction`) and work cleanly under **`opc_app`**!
   - **CRITICAL PRIVILEGE BOUNDARY FOR DR DRILLS / RESTORE:**
     - `createVerifiedBackupSnapshot` (`captureTenantTableDumpInTx` at `replay-and-recovery.ts:1696`) executes inside `CommandBus` (`withTenantTransaction`) and dumps **only the caller's single company** across all 129 tables — **100% compatible with `opc_app` + `FORCE RLS`**.
     - Conversely, `createEphemeralPgRestoreTarget` (`replay-and-recovery.ts:1630-1675`: `CREATE DATABASE` at `:1644`, maintenance DB `postgres` connection & `DROP DATABASE WITH (FORCE)` at `:1658-1668`; called from `apps/server/src/index.ts:619` and `apps/cli/src/cli.ts:5014`) executes database lifecycle DDL, AND `executeDisasterRecoveryDrill` (`:3975`; `runMigrations` `:4938`, `SET LOCAL session_replication_role = 'replica'` `:5015`, `restoreTarget.pool.query` `:4892, :4940, :5619`) + `restoreFromBackupBundle` (`:5655`; `runMigrations` `:5965`, `SET LOCAL session_replication_role = 'replica'` `:6053`, `restoreTarget.pool.query` `:5967, :6551`) execute **`runMigrations(...)`** (including `0011` once promoted!) AND **`SET LOCAL session_replication_role = 'replica'`** (required to replay immutable fact rows without triggering `protect_immutable_fact()`).
     - `opc_app` and `opc_runtime` strictly CANNOT run `CREATE DATABASE`, DDL migrations, or `SET LOCAL session_replication_role = 'replica'`. Therefore, DR restore targets (`drDeps.createRestoreTarget` / `OPC_RECOVERY_DATABASE_URL`) MUST use the dedicated non-superuser **`opc_recovery`** pool (`LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE` + `GRANT SET ON PARAMETER session_replication_role TO opc_recovery` + `GRANT CONNECT ON DATABASE postgres TO opc_recovery` + `template1` pre-installed `pgcrypto`/`vector`), strictly decoupled from `opc_app`, `opc_runtime`, and `opc_migrator`!
     - **Persistent Restore Post-Restore Ownership & Default-ACL Handoff:** For ephemeral DR drills (`executeDisasterRecoveryDrill`), `opc_recovery` creates, migrates (`0000..0010` + `0011`), verifies, and drops the disposable DB automatically. For **persistent** production disaster recovery via `restoreFromBackupBundle` onto a permanent replacement DB, `opc_recovery` owns all newly migrated objects and `0011` `pg_default_acl` entries immediately post-restore; operators MUST execute **Section 3.2-E** (`opc_recovery → opc_migrator`, transferring both object ownership AND `0011` owner-wide function/table/sequence default ACL hardening while cleaning up `opc_recovery`'s stale `pg_default_acl` entries) + **Section 3.2-D** (`REVOKE TEMP` + `GRANT CONNECT`) before routing steady-state `opc_app` / `opc_runtime` / `opc_migrator` traffic onto the promoted replacement database! *(Pre-cutover `GAP-RLS-03` items — cold-standby DBA bootstrap prerequisite, whole-DB emptiness verification, and post-restore `opc.capability_eval_order_seq` resynchronization — are tracked in [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md) §4.)*

---

## 6. Staged Cutover Runbook, Verification Gates & Instant Rollback

### 6.1 Founder §6 Sign-Off Prerequisites (BLOCKED Until Approved)

Before executing ANY step below against `opc_dev` or production:
- [ ] Founder reviews [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) and signs off [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 selecting **Plan A** (recommended) or **Plan B** (`0/2` signed today).
- [ ] Founder/Ops approve separate credential provisioning for One-Time DBA Bootstrap (`postgres`/`opc_dba`), `OPC_DATABASE_URL` (`opc_app_svc`), `OPC_RUNTIME_DATABASE_URL` (`opc_runtime_svc`), `OPC_ADMIN_DATABASE_URL` (`opc_migrator`), and `OPC_RECOVERY_DATABASE_URL` (`opc_recovery` with `GRANT SET ON PARAMETER session_replication_role TO opc_recovery` and `template1` pre-installed `pgcrypto`/`vector`).
- [ ] Confirm **`opc_migrator`** (`LOGIN NOSUPERUSER CREATEDB NOCREATEROLE BYPASSRLS`, owning schema `opc` after §3.2-E handoff) is provisioned as the **sole** production schema owner and `SECURITY DEFINER` function owner for staged `0011` (enforced by staged `0011` Section 3 `current_user = n.nspowner` and Section 8 `p.proowner = n.nspowner` + `rolbypassrls OR rolsuper` across all 11 `SECURITY DEFINER` helpers at `docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql:111,806-837`, verified by Test 11 at `tests/integration/batch5-rls-migration-readiness.test.ts:5401-5603`; a separate definer-owner role is disallowed and will fail the forward gate).

### 6.2 Staged Forward Cutover Sequence (Zero Data Loss)

1. **Stage 1 — Backward-Compatible Application Code Prep (Safe BEFORE `0011`):**
   - Introduce `withTenantTransaction` in `packages/kernel/src/db/client.ts` and wire all 4 entrypoints above (`set_config('app.company_id', ..., true)` is a harmless custom GUC no-op while RLS is still disabled).
   - Add feature-gated fallback (or staged cutover flag) so `resolveBearerToken` uses `opc.resolve_bearer_token_rls` and `background-runtime.ts` uses `opc.runtime_list_*` once `0011` is applied.
   - Split DR ephemeral restore target pool in `apps/server/src/index.ts` and `apps/cli/src/cli.ts` onto `OPC_RECOVERY_DATABASE_URL` (`opc_recovery`, non-superuser).
2. **Stage 2 — Coordinated Migration Promotion & Full Regression Gate (Single Founder-Approved Promotion Commit — Two-Path Milestone Rule):**
   - **Unsigned §6 Hard Prohibition:** While [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 remains unsigned, promoting `0011_*` into active `migrations/` or executing live cutover against `opc_dev` or production is **strictly prohibited** (`M1-G04` remains `BLOCKED`).
   - **Plan A (Recommended) Due Window:** Coordinated promotion commit (moving `0011_rls_non_superuser.sql` into `migrations/` + 4-entrypoint code refactor + non-superuser `opc_app`/`opc_runtime` pool split + green PG16 CI) and Stage 3 live cutover are due during **M1 Hardening (mandatory M1 exit / M2 entry gate)**.
   - **Plan B (Single-Tenant Dev Transition) Due Window:** M1 strips app `rolsuper`/`rolbypassrls` + enables `SET LOCAL app.company_id` (strictly single-tenant dev only), and the coordinated promotion commit (moving `0011_rls_non_superuser.sql` into `migrations/` + full 129-table `FORCE RLS` + 4-entrypoint code refactor + green PG16 CI) and Stage 3 live cutover are due **before M2 / Production entry**.

   When executing the coordinated promotion commit under the approved §6 path (Plan A during M1 Hardening, or Plan B before M2 / Production entry), apply ALL of the following updates together in the **same promotion commit** so `pnpm test:migrations`, `batch5-rls-migration-readiness.test.ts`, and ALL protected M1–M7 / orchestration CI integration shards remain green:
   - Copy `docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql` → `migrations/0011_rls_non_superuser.sql`.
   - **Update `scripts/verify-migrations.mjs` in the same commit (separate baseline-only zero-RLS vs post-`0011` assertions):**
     1. Remove the pre-approval `0011_*` rejection guard in `readMigrationFiles` (`scripts/verify-migrations.mjs:96-101`);
     2. Advance `EXPECTED_BASELINE_MIGRATIONS` from `11` (`0000..0010`) to `12` (`0000..0011`, adding `'0011_rls_non_superuser.sql'`);
     3. **Move/replace the pre-approval zero-RLS assertions at `scripts/verify-migrations.mjs:282-296`** (`rlsEnabledTables.length === 0` and `policy_count === 0`): keep zero-RLS checks strictly in an optional pre-`0011` baseline-only verification step (`0000..0010`), and assert on the full `0000..0011` active migration chain that `129/129` `opc.*` tables have `relrowsecurity = true AND relforcerowsecurity = true`, `129/129` `pg_policies` exist, all `12` `opc.*` helper functions and `idx_phase0_fact_canary_company_id` exist, and `opc_app`/`opc_runtime` carry `rolsuper = false, rolbypassrls = false`.
   - **Update or pin ALL historical zero-RLS integration suites in the same commit:** Because the suites below apply the active `migrations/` directory directly (`REPO_MIGRATIONS_DIR`) and assert `relrowsecurity = false` / `0` RLS tables, each MUST be coordinated in the promotion commit:
     - **Pin to pre-`0011` (`0000..0010`) fixture** when intentionally verifying historical pre-RLS migration milestones:
       - `tests/integration/batch5-rls-migration-readiness.test.ts:428-455` *(already pinned strictly to `/^00(?:0[0-9]|10)_.*\.sql$/` so pre-`0011` → `0011` transition & legacy ownership handoff tests never pre-apply `0011`)*;
       - `tests/integration/m0-rls-isolation-prototype.test.ts:232-244` *(pin baseline setup to `0000..0010` or retire in favor of `batch5-rls-migration-readiness.test.ts` once `0011` is active)*.
     - **Either pin to their historical milestone migrations (`0000..000N`) OR update their `relrowsecurity` expectations to `true` (`129/129` forced RLS) when intentionally exercising the full active `0000..0011` chain:**
       - `tests/integration/m1-schema.test.ts:150, 193-200` (`0000..0001` zero-RLS check);
       - `tests/integration/m2-schema.test.ts:191, 234-241` (`0000..0002` zero-RLS check);
       - `tests/integration/m3-schema.test.ts:213, 258-265` (`0000..0003` zero-RLS check);
       - `tests/integration/m4-schema.test.ts:194, 239-246` (`0000..0004` zero-RLS check);
       - `tests/integration/m5-schema.test.ts:169, 215-222` (`0000..0005` zero-RLS check);
       - `tests/integration/m6-schema.test.ts:152, 199-206` (`0000..0006` zero-RLS check);
       - `tests/integration/m7-schema.test.ts:158, 202-209` (`0000..0007` zero-RLS check);
       - `tests/integration/batch2-hardening.test.ts:252-257` (schema zero-RLS check);
       - `tests/integration/orchestration-e2e.test.ts:190-197` (`0010` zero-RLS check).
   - **Verify abandoned `pre_claim_setup` lease recovery under `opc_runtime` (`#recoverExpiredSetupClaims`):** Confirm `apps/server/src/background-runtime.ts:3322-3435` (query `:3324-3386`, invoked in `#executeHousekeepingTick` at `:3463`) discovers active non-stopped companies via `opc.runtime_list_active_company_ids()` and runs its per-company expired-setup lease query + `parkExpiredSetupClaim` inside `withTenantTransaction(runtimePool, cid, ...)` strictly **BEFORE** wait discovery (`opc.runtime_list_due_wait_company_ids()` + `wakeDueWaits`), and verify the existing `max_retries = 0` expired setup-only failover cases in `tests/integration/batch5-multi-instance-fairness.test.ts` (including case 25 at `:4728` covering housekeeping recovery of abandoned `pre_claim_setup` leases after worker `FORBIDDEN`/crash while refusing leases with execution evidence) pass under the restricted `opc_runtime` cutover gate.
   - **Verify `hydratePromotedToolsFromDb` stale binding reconciliation under `opc_runtime`:** Confirm unscoped `hydratePromotedToolsFromDb` reconciles the **union** of `opc.runtime_list_promoted_tool_company_ids()` AND company IDs with existing bindings in `ManagedMcpGateway` (`PROMOTED_TOOL_BINDINGS.get(input.mcpGateway)`), and include an explicit cutover test that hydrates a company's promoted tool, revokes/disables that company's **final** eligible promoted tool, runs a second unscoped hydration on `runtimePool`, and asserts the stale runtime binding is cleanly unregistered.
   - Run `pnpm test:migrations` and the full integration + E2E suites (`pnpm test:integration` and `pnpm test:e2e`) against isolated PG16 databases running under `opc_app`, `opc_runtime`, and `opc_recovery` pools, confirming 100% pass rate across all shards including `batch5-rls-migration-readiness.test.ts`, `batch5-multi-instance-fairness.test.ts`, `m1..m7-schema.test.ts`, `orchestration-e2e.test.ts`, and `ft-01-to-09-fault-matrix.test.ts`.
3. **Stage 3 — Production / `opc_dev` Cutover Window:**
   - Take a verified `pg_dump` / `createVerifiedBackupSnapshot` baseline.
   - Run One-Time DBA Bootstrap (Section 3.2 Steps A–D): pre-install `pgcrypto` & `vector` in `template1` (and target DB if absent), create `opc_app`, `opc_runtime`, `opc_migrator`, `opc_recovery`, `opc_app_svc`, `opc_runtime_svc`, grant `SET ON PARAMETER session_replication_role TO opc_recovery`, and apply database-scoped `CONNECT` and `opc_recovery` read grants.
   - **Run Existing-Database DBA Ownership Handoff (Section 3.2-E — Required Before `0011` on Legacy-Owned Databases):** Connected to the target database (`opc_prod` / `opc_dev`) as DBA (`postgres` / `opc_dba` / legacy `opc`), run the idempotent Section 3.2-E SQL to transfer ownership of the target database (or grant `CREATE`), schema `opc`, all migration-managed objects in `opc` (129 tables/partitions, `opc.capability_eval_order_seq` and any sequences, views, materialized views, 22 functions/procedures/aggregates, and user-defined types/domains), and `public.opc_schema_migrations` (plus `GRANT USAGE, CREATE ON SCHEMA public TO opc_migrator`) from the legacy `opc` role to `opc_migrator`, then verify zero remaining non-`opc_migrator` migration-managed objects in `opc` or `public.opc_schema_migrations`.
   - **Enter Planned Maintenance Window & Drain Running Servers / Workers (Zero Live Traffic and Zero Background Polling — Required Before `0011`):** Enter a **planned maintenance window, drain HTTP servers, and stop all background workers (zero live traffic and zero background polling — applies to both Plan A legacy deployments and Plan B transition deployments)** BEFORE applying `0011_rls_non_superuser.sql` as `opc_migrator` (legacy pre-`0011` processes and Plan B transition builds still execute legacy direct Bearer lookup `packages/kernel/src/services/governance.ts:126` and legacy unscoped worker discovery under `opc_app_svc`/`opc_runtime_svc`, which would immediately return `0` visible rows and fail auth/scheduling when `FORCE RLS` commits).
   - While drained and with all workers stopped, apply `0011_rls_non_superuser.sql` using non-superuser `opc_migrator` via `runMigrations` (skips `0000..0010` checksum-verified baseline rows, executes `0011`'s self-verifying `DO $$` gate atomically, and records `0011_rls_non_superuser.sql` in `public.opc_schema_migrations`).
   - **Start Replacement HTTP Behind Traffic Gate WITH Ordinary Background Worker Polling Disabled (`OPC_DISABLE_BACKGROUND_WORKERS=1`):** Start ONLY the `0011`-compatible replacement HTTP server(s) on `OPC_DATABASE_URL` (`opc_app_svc`), `OPC_RUNTIME_DATABASE_URL` (`opc_runtime_svc`), and `OPC_RECOVERY_DATABASE_URL` (`opc_recovery`) **behind the external HTTP traffic gate** AND explicitly set **`OPC_DISABLE_BACKGROUND_WORKERS=1`** (`apps/server/src/index.ts:588`, preventing `apps/server/src/app.ts:428-431` from calling `runtime.start()` / `apps/server/src/background-runtime.ts:2718-2733,3466` `setInterval` polling on `onReady`). Keep `OPC_ADMIN_DATABASE_URL` (`opc_migrator`) restricted to migrations, and keep **ordinary background worker polling disabled** (`runtime.start()` NOT running; live tenant queues untouched/paused) throughout the entire 4-part pre-traffic smoke checklist below.
   - **Run the Complete 4-Part Pre-Traffic Smoke Checklist (While Traffic Is Gated & Ordinary Worker Polling Is Disabled):**
     1. **Role privilege, unset-GUC fail-closed & `REVOKE TEMP` checks:** Verify `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user` returns `(false, false)` on `appPool` (`opc_app_svc`) and `runtimePool` (`opc_runtime_svc`) and `(false, true)` on `recoveryPool` (`opc_recovery`); verify unset-GUC `SELECT count(*) FROM opc.task` returns `0` on both `opc_app_svc` and `opc_runtime_svc`; and verify `CREATE TEMP TABLE _probe(x int)` fails with `42501` (`REVOKE TEMP`).
     2. **Live HTTP Bearer authentication, negative cross-tenant & promoted MCP tool smoke (against the gated HTTP server running with `OPC_DISABLE_BACKGROUND_WORKERS=1`):** Verify live valid Bearer authentication succeeds via `opc.resolve_bearer_token_rls` (`opc_app_svc`); verify Company A cannot read/update/delete Company B (`0` rows / `404`); verify `opc.resolve_bearer_token_rls` denies `opc_runtime` (`42501`) and non-`ACTIVE` agents (`GAP-RLS-07b`); verify `opc_recovery` receives `42501` on all `11/11` `SECURITY DEFINER` helpers (`GAP-RLS-06`); and invoke a promoted MCP tool exercising `packages/evolution/src/evolution-pipeline.ts:3866-3946` (`verifyPromotedToolHeadBeforeSandboxRun`) confirming live `FOR SHARE` verification passes under `opc_app` / `opc_runtime`.
     3. **Controlled-fixture worker discovery & `F-009` deployed-worker cleanup smoke (WITHOUT starting ordinary polling):** While ordinary background worker polling remains disabled (`OPC_DISABLE_BACKGROUND_WORKERS=1` on live servers; live tenant work paused), run an **isolated one-shot cutover smoke invocation** of the actual replacement worker code (`autoStart: false` — never calling `runtime.start()` / `setInterval` — scoped strictly to a dedicated controlled smoke tenant/fixture so zero live tenant queues are processed):
        - execute the actual `opc_runtime_svc` Two-Phase discovery helper queries (`opc.runtime_list_*` ready-step + blocked-step diagnostic discovery) against the controlled smoke fixture; and
        - trigger the actual replacement worker's media storage reservation cleanup path (`apps/server/src/background-runtime.ts:8816-8828`) against a dedicated smoke-test `'ACTIVE'` row in `opc.media_storage_reservation` inside the controlled smoke tenant and assert in PostgreSQL that **the same reservation row transitions `'ACTIVE' -> 'RELEASED'`** (confirming the worker binds `app.company_id` before executing `UPDATE opc.media_storage_reservation` rather than silently affecting `0` rows; retaining standalone tenant-bound SQL — `SET LOCAL app.company_id = '<smoke_company_id>'; UPDATE opc.media_storage_reservation SET status = 'RELEASED' WHERE company_id = $1 AND id = $2 AND status = 'ACTIVE' RETURNING status` as `opc_runtime_svc`, asserting `rowCount = 1` — strictly as a diagnostic fallback if the worker smoke fails), then clean up the smoke fixture.
     4. **Non-superuser `opc_recovery` DR verification:** Run `executeDisasterRecoveryDrill` under `opc_recovery` with `0000..0011` active, confirming `REARM_CANDIDATE`, `blockingReasons: []`, and `0` leaked ephemeral DBs.
   - **Enable ordinary worker polling & lift HTTP traffic gate:** ONLY AFTER ALL four pre-traffic smoke checks (1–4 above) pass completely, remove/unset `OPC_DISABLE_BACKGROUND_WORKERS` (re-enabling `apps/server/src/index.ts:588` / `apps/server/src/app.ts:428-431` `runtime.start()` so ordinary background worker polling resumes) AND lift the external HTTP traffic gate to resume live HTTP and worker traffic.

### 6.3 Instant Reversible Rollback Procedure

If an operational regression occurs during cutover:
1. **Pause all migration runners & drain/pause traffic:** Before running rollback SQL, pause **all** automated migration runners (`runMigrations`, CI/CD deploy hooks, startup init containers) and pause/drain application & background-runtime traffic so no concurrent deploy races with the rollback transaction or re-applies `0011` mid-rollback.
2. **Execute atomic rollback SQL as `opc_migrator`:** Execute [0011_rls_non_superuser_rollback.sql](../migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql) as `opc_migrator` (idempotent):
   ```bash
   psql "$OPC_ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction -f docs/migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql
   ```
   *(Single-Statement Server-Side Atomicity + `psql` Exit Status Note [`F-001`]: The entire rollback script — Sections 0..6 — is consolidated into **ONE single server-side atomic `DO $$ ... END $$;` statement** with zero internal `BEGIN`/`COMMIT`. Consequently, even an accidental plain `psql -f 0011_rls_non_superuser_rollback.sql` WITHOUT `-v ON_ERROR_STOP=1` or `--single-transaction` (`-1`) executes as a single atomic statement on PostgreSQL and rolls back with ZERO partial mutations on any failure such as Section 0 owner mismatch, while remaining 100% compatible with Node/`pg` `withTransaction(...)`. Operators MUST still invoke `psql` with `-v ON_ERROR_STOP=1 --single-transaction` so `psql` also returns a nonzero OS exit status on failure!)*
   - Drops all 129 policies, disables and unforces RLS on all 129 tables, drops all 12 candidate helper functions + `idx_phase0_fact_canary_company_id`, revokes `opc_app`/`opc_runtime` candidate grants and default privileges, and restores PostgreSQL's built-in owner-wide default function ACL via `ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;` (**owner-matching & persistent-DR symmetry caveat:** MUST run as `opc_migrator`, which owns the `0011` default ACLs both after standard cutover and after Section 3.2-E persistent DR promotion — where Section 3.2-E already transferred `0011` default ACLs to `opc_migrator` and cleared `opc_recovery`'s stale `pg_default_acl` entries; if an administrator ever rolls back under a different DBA role or rolls back a persistent DR database *before* Section 3.2-E, they MUST additionally run `ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator GRANT EXECUTE ON FUNCTIONS TO PUBLIC;` and/or `ALTER DEFAULT PRIVILEGES FOR ROLE opc_recovery GRANT EXECUTE ON FUNCTIONS TO PUBLIC;` plus `FOR ROLE <role> IN SCHEMA opc REVOKE ALL ON TABLES/SEQUENCES FROM opc_app, opc_runtime` so zero stale `pg_default_acl` entries remain);
   - **Unconditionally deletes** the exact `0011_rls_non_superuser.sql` / `0011_rls_non_superuser_candidate.sql` row(s) from `public.opc_schema_migrations` in the **SAME atomic `DO $$` statement** as the schema rollback (NOT conditional on reverting the git branch!) so a subsequent deployment / `runMigrations` retry cleanly re-applies `0011` instead of silently skipping it while RLS remains disabled;
   - Inside that single `DO $$ ... END $$;` statement, pre-flight Section 0 and Section 4 fail closed (`P0001`) before any DDL or `ALTER DEFAULT PRIVILEGES` if `current_user IS DISTINCT FROM <schema opc owner>` (`GAP-RLS-02`), and Section 6 runs its self-verifying post-rollback assertions confirming `>= 129` tables preserved (`relkind IN ('r', 'p')`), `0/129` RLS/FORCE, `0` `pg_policies`, `0` candidate helpers, `0` remaining `0011` ledger rows in `public.opc_schema_migrations`, `0` lingering `opc_app`/`opc_runtime` table/sequence `pg_default_acl` grants, and `0` lingering owner-wide function `PUBLIC EXECUTE` revokes.
3. **Pre-Cutover Role Privilege Restoration Prerequisite (Required After Section 3.2-E Ownership Handoff for Non-Superuser Former Owners):**
   - If reverting `OPC_DATABASE_URL` / `OPC_RUNTIME_DATABASE_URL` to the pre-cutover connection role after Section 3.2-E transferred object ownership to `opc_migrator`, verify whether that pre-cutover role is a superuser (such as local `opc_dev`'s `opc`) or a **non-superuser former owner**.
   - For any **non-superuser former owner** (`rolsuper = false`), Section 3.2-E ownership transfer removed its implicit owner privileges on schema `opc` and its tables, sequences, and functions. **BEFORE** resuming traffic on the reverted role (`<legacy_role>`), connect as `opc_migrator` or DBA and verify/apply the explicit grants below:
   ```sql
   -- Required BEFORE resuming traffic on a reverted non-superuser pre-cutover role
   -- whose implicit owner privileges were removed by Section 3.2-E ownership handoff
   -- (including database CONNECT on deployments that revoked CONNECT FROM PUBLIC):
   GRANT CONNECT ON DATABASE opc_prod TO <legacy_role>;
   GRANT USAGE ON SCHEMA opc TO <legacy_role>;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA opc TO <legacy_role>;
   GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA opc TO <legacy_role>;
   GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA opc TO <legacy_role>;
   -- Also grant migration ledger + CREATE ON SCHEMA public (`GAP-RLS-04`) so `runMigrations`
   -- (`CREATE TABLE IF NOT EXISTS public.opc_schema_migrations`) succeeds on the reverted role:
   GRANT USAGE, CREATE ON SCHEMA public TO <legacy_role>;
   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.opc_schema_migrations TO <legacy_role>;
   ```
   - **Mandatory Pre-Resume DB Smoke Check:** Open a **fresh connection** using the reverted `<legacy_role>` credentials (do NOT rely on an existing `opc_migrator` or DBA session) and verify both `SELECT current_user;` and a real tenant query (e.g., `SELECT count(*) FROM opc.company;`) succeed before advancing to Step 4.
4. **Restore application compatibility behind the traffic gate with `OPC_DISABLE_BACKGROUND_WORKERS=1`, run mandatory pre-traffic auth/worker smoke checks, and resume traffic (Mandatory Pre-Traffic Gate — identical to [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) Phase 6 & Phase B4):**
   - **Keep HTTP servers and background workers DRAINED (stopped / zero live traffic and zero background polling)** throughout SQL rollback AND until BOTH:
     1. **Application compatibility is restored with `OPC_DISABLE_BACKGROUND_WORKERS=1`:** Redeploy the pre-`0011` application artifact **OR** activate a pre-tested compatibility toggle (legacy direct-query fallback per §6.2 above) behind the external HTTP traffic gate with **`OPC_DISABLE_BACKGROUND_WORKERS=1`** (`apps/server/src/index.ts:588` / `apps/server/src/app.ts:428-431` — keeping `runtime.start()` ordinary background worker polling disabled) so Bearer authentication and worker discovery execute legacy direct queries instead of calling the dropped `0011` helper functions (`opc.resolve_bearer_token_rls`, `opc.runtime_list_*`); **and**
     2. **Matching credentials & grants are active:** Switch `OPC_DATABASE_URL` / `OPC_RUNTIME_DATABASE_URL` back to the matching pre-`0011` role (with Step 3 former-owner privileges applied for non-superuser legacy roles, or Plan B Phase B1 base-role grants re-applied if Plan B final-cutover rollback resumes on `opc_app_svc`/`opc_runtime_svc`).
   - **Mandatory Pre-Traffic Application Smoke Check (while traffic is gated and `OPC_DISABLE_BACKGROUND_WORKERS=1` keeps ordinary polling disabled):** Against the rolled-back database using the restored application/flag and matching credentials, verify BOTH:
     - **Bearer token authentication** (against the gated HTTP server running with `OPC_DISABLE_BACKGROUND_WORKERS=1`: `GET /api/approvals` or live `resolveBearerToken` lookup across `opc.api_token`/`opc.principal`/`opc.company` succeeds without calling dropped `opc.resolve_bearer_token_rls`); **and**
     - **Controlled-fixture background worker discovery (`autoStart: false`, zero ordinary polling)** (execute an isolated one-shot smoke check with `autoStart: false` — never calling `runtime.start()` / `setInterval` — against a controlled smoke fixture verifying ready-step scan and blocked-step diagnostic scan succeed without calling dropped `opc.runtime_list_*`).
   - **Re-enable ordinary worker polling, lift traffic gate & gate runner re-enablement:** ONLY AFTER both rollback smoke checks pass completely, unset/remove `OPC_DISABLE_BACKGROUND_WORKERS` (re-enabling `runtime.start()` ordinary worker polling) AND lift the external HTTP traffic gate to resume HTTP and worker traffic within the approved operating boundary. Keep migration runners paused until the team either reverts `0011_rls_non_superuser.sql` from the deployment branch or intentionally retries the `0011` cutover (which will now cleanly re-apply `0011` via `runMigrations`).
5. **Zero data loss:** No table is dropped, truncated, or structurally altered; 100% of tenant rows across all 129 tables remain byte-for-byte intact (verified live in `batch5-rls-migration-readiness.test.ts`, including full rollback → `runMigrations` retry re-apply → second rollback round-trip).

---

## 7. Automated PG 16 Verification Evidence (`11/11` Disposable Docker + `1/1` Isolated PG16 = `12/12 PASS`, Remote CI Run `#48348169151`)

Staged PG16 verification is split cleanly across two isolated test suites (combined **12/12 PASS**, **zero mutation of `opc_dev`**), verified live on **GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151)** (`0c34c9f24d3040eedb5ddb1f25dbe84e18424519`, `2026-12-09T16:22:22Z–16:30:19Z`, **9/9 Checks `completed/success`**, `migrations` `27s` `11/11 PASS` + `pg-integration (core-governance-and-batch5)` `474s` `21` files PASS; historical prior Batch 5.4 CI: `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645), `9/9 PASS`):
- [batch5-rls-migration-readiness.test.ts](../../tests/integration/batch5-rls-migration-readiness.test.ts) (**11/11 PASS**): launches its own **suite-owned disposable `pgvector/pgvector:pg16` Docker container** (`127.0.0.1:0:5432`, zero connection to port `54329` / dev cluster, unconditional `docker rm -f` teardown):

1. **Test 1 (`L1931`) — Pre-Migration 129/129 FK-Valid Dual-Tenant Seeding, Full-Matrix RLS Isolation & Lossless Rollback:** Boots a fresh disposable PG16 cluster, verifies `opc_app`/`opc_runtime` absent pre-apply, seeds **both Company A and Company B** across **all 129/129 `opc.*` tables** (zero `session_replication_role = 'replica'` tricks), captures pre-0011 `(countA, countB, digestA, digestB)`, applies `0011` twice, asserts `129/129` `ENABLE + FORCE RLS`, `129/129` policies, `499/499` tenant FKs, unset/empty/malformed GUC → `0` rows across `129/129` tables, exact Company A & B isolation digests across `129/129` tables, `0`-row cross-tenant `UPDATE`/`DELETE`, `42501` on cross-tenant `INSERT`/`TRUNCATE`/`opc_schema_migrations` tampering, and `100%` byte-for-byte preservation after idempotent double rollback.
2. **Test 2 (`L2272`) — Same-Tenant Writes, `capability_eval_order_seq`, Company Bootstrap, Pre-Tenant Bearer Auth & `max: 1` Pool Reuse:** Proves same-tenant `INSERT`, `opc.capability_eval_order_seq` + `stamp_evaluation_record()`, pre-bound `opc.company` bootstrap, `opc.resolve_bearer_token_rls(sha256)` positive/revoked/expired/unknown/malformed lookups + `opc_runtime` `42501` denial, and `max: 1` pool reuse on identical `pg_backend_pid()` resetting `app.company_id` between Tx 1 (Company A) → Tx 2 (unset → `0` rows) → Tx 3 (Company B).
3. **Test 3 (`L2466`) — `opc_runtime` Role Separation & All 10 Two-Phase Discovery Helpers:** Proves direct `SELECT` by `opc_runtime` returns `0` rows without `app.company_id`; proves all **10/10** `opc.runtime_list_*_company_ids()` helpers return exact positive/negative UUID-only sets (confirming `diagnostic` includes paused-task & `SAFE_STOP`/`READ_ONLY` companies excluded by `ready_step`); proves `opc_app` receives `42501` on all 10 helpers.
4. **Test 4 (`L2915`) — Real Non-Superuser `opc_recovery` DR Rehearsal (Pre-`0011` Baseline) & Legacy-Owned §3.2-E Handoff → `opc_migrator` `0011` Cutover, Rollback & `runMigrations` Retry Re-Apply:** Proves `opc_recovery` (`rolsuper = false`) runs full ephemeral DR restore via `template1` extensions + `GRANT SET ON PARAMETER session_replication_role`; proves non-superuser `opc_migrator` fails `42501` pre-handoff, succeeds after exact §3.2-E SQL, applies/rolls back `0011` atomically (clearing `public.opc_schema_migrations`), and cleanly re-applies `0011` via `runMigrations`.
5. **Test 5 (`L3693`) — Owner-Wide Default Function ACL (`F-006`), Rollback Symmetry & Tightened Section 8 Role Gate:** Proves Section 1 & Section 8 reject `opc_app INHERIT` and missing base role (`P0001`), proves new `opc_migrator` probe functions deny `EXECUTE` (`42501`) to `opc_app`/`opc_runtime`, and proves symmetric rollback restores default `PUBLIC EXECUTE`.
6. **Test 6 (`L3939`) — Real Non-Superuser `opc_recovery` DR Drill WITH `0011_rls_non_superuser_candidate.sql` Included in `migrationsDir`:** Confirms `0000..0010 + 0011` DR drill returns `REARM_CANDIDATE`, `blockingReasons: []`, `129/129` `ENABLE + FORCE RLS` verified on target, and `0` leaked ephemeral DBs.
7. **Test 7 (`L4140`) — Persistent `restoreFromBackupBundle` (`0000..0010 + 0011`) → §3.2-E Ownership & Default-ACL Handoff (`opc_recovery → opc_migrator`):** Proves `remaining_legacy_objects === 0`, `0` stale `opc_recovery` `pg_default_acl` rows, `42501` denial on new `opc_migrator` probe functions, full `opc_app` RLS isolation on restored rows, and clean rollback symmetry.
8. **Test 8 (`L4618`) — Section 6.3 Step 3 Non-Superuser Former-Owner Privilege Restoration & `GAP-RLS-04` `runMigrations` Proof:** Seeds all 129/129 tables under a non-superuser former owner, runs §3.2-E + `0011` + rollback, proves `42501` pre-restoration, applies exact §6.3 Step 3 SQL (including `GRANT USAGE, CREATE ON SCHEMA public`, `GAP-RLS-04`), verifies `runMigrations(legacyRestoredPool, baselineDir)` succeeds cleanly, verifies mutable-table DML, and proves 100% 129/129 digest parity.
9. **Test 9 (`L4888`, Batch 5.4.1) — `GAP-RLS-01` Live `pg_temp` Privilege-Escalation Negative Exploit Test + `GAP-RLS-07b` `agent_lifecycle = 'ACTIVE'` Defense-in-Depth:** Asserts all `12/12` candidate helpers pin `search_path=pg_catalog, pg_temp` in `pg_proc.proconfig`; proves Section 8 fails closed (`P0001`) if any helper drops `pg_temp`; proves non-`ACTIVE` agents (`CREATED`, `SUSPENDED`, `QUARANTINED`) with `active = true` are denied by `opc.resolve_bearer_token_rls` (`GAP-RLS-07b`); plants malicious `CREATE DOMAIN pg_temp.jsonb` and `pg_temp.uuid` raising CHECK payloads as `opc_app_svc`, proves non-vacuous control triggers on unqualified casts (`'[]'::jsonb`, `'...'::uuid`), proves neither `opc.resolve_bearer_token_rls` (both 0-grant fallback and granted founder paths) nor `opc.current_company_id()` invokes `pg_temp` domains, and proves `REVOKE TEMP ON DATABASE <db> FROM PUBLIC` blocks both `CREATE TEMP TABLE` and `CREATE DOMAIN pg_temp.*` with `42501`.
10. **Test 10 (`L5142`, Batch 5.4.1 + `F-001`) — `GAP-RLS-02` Rollback Owner Guard, Single-Statement Server-Side Atomicity (`F-001`), Section 6 `pg_default_acl` Gate & `GAP-RLS-06` `opc_recovery` `42501` Denial on All 11 `SECURITY DEFINER` Helpers:** Proves `opc_recovery` (`rolsuper = false, rolbypassrls = true`, holding §3.2-E `USAGE ON SCHEMA opc` + read grants) receives `42501` on `opc.resolve_bearer_token_rls` AND all `10` `opc.runtime_list_*` helpers (`11/11` denied); proves `0011_rls_non_superuser_rollback.sql` is strictly ONE single `DO $$ ... END $$;` statement; proves BOTH **plain non-transactional invocation (direct `pool.query(rollbackSql)` outside `withTransaction`)** and `withTransaction` as wrong owner (`opc_dba` superuser while `opc` is owned by `opc_migrator`) abort atomically (`P0001`) leaving `129/129` forced RLS, `129` policies, `12` helpers, `0011` migration ledger row, and `pg_default_acl` 100% intact; proves idempotent rollback as `opc_migrator` (both direct `pool.query` and `withTransaction`) clears all `opc_app`/`opc_runtime` default grants and function revokes; and directly triggers Section 6's `pg_default_acl` negative assertions (`P0001`).
11. **Test 11 (`L5401`, `F-002`) — Forward `0011` Non-Owner DBA Owner Guard & Section 8 `SECURITY DEFINER` Owner / `BYPASSRLS` Gate:** Proves (a) non-owner DBA (`opc_dba` superuser) running forward `0011` (`runMigrations`) against an `opc_migrator`-owned `opc` schema fails closed (`P0001` before Section 3 `ALTER DEFAULT PRIVILEGES`) with `0` partial RLS, policy, helper, index, ledger, `USAGE` grant, or `pg_default_acl` mutations (and succeeds when run by `opc_migrator`); and (b) a `NOSUPERUSER NOBYPASSRLS` schema owner running forward `0011` fails closed (`P0001` definer owner lacks `BYPASSRLS` or `SUPERUSER`) at Section 8 with `0` partial mutations (succeeds once `BYPASSRLS` is granted), plus direct negative proof that Section 8 rejects `p.proowner IS DISTINCT FROM n.nspowner` (`P0001`).

- [m0-rls-isolation-prototype.test.ts](../../tests/integration/m0-rls-isolation-prototype.test.ts) (**1/1 PASS**): runs via `withIsolatedTestDb` ([`packages/kernel/src/db/test-db.ts:23`](../../packages/kernel/src/db/test-db.ts#L23)), creating an isolated fresh database (`opc_test_<random>`) + ephemeral `NOSUPERUSER NOBYPASSRLS` role on the configured PG16 cluster (port `54329` locally or CI PG16 service) and dropping both in `finally` without touching `opc_dev`.

For the full Stage 5 security review & gap tracking (`GAP-RLS-01..07`), see [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md); for the Founder §6 Plan A vs Plan B technical comparison & executable cutover package, see [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md); for Batch 5.4.2 cross-document governance synchronization, see [GOVERNANCE_SYNCHRONIZATION_REPORT.md](./GOVERNANCE_SYNCHRONIZATION_REPORT.md).
