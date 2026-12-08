# PostgreSQL Non-Superuser & 129-Table RLS Migration Readiness Report (Batch 5B)

> **Founder §6 Non-Authority & Isolation Declaration**
> 1. This report and its staged SQL candidate artifacts are **engineering preparation ONLY** under [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 (Plan A vs Plan B).
> 2. **Live `opc_dev` is 100% UNMODIFIED** (`0/129` tables with RLS enabled, `0` `pg_policies`, only cluster role `opc`), **active `migrations/0000..0010` are 100% UNMODIFIED**, and **live `apps/server/` + `.env` connection roles are 100% UNMODIFIED**.
> 3. Staged SQL candidates live strictly outside active `migrations/` at:
>    - [0011_rls_non_superuser_candidate.sql](../migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql)
>    - [0011_rls_non_superuser_rollback.sql](../migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql)
> 4. All PostgreSQL 16 execution proofs in [batch5-rls-migration-readiness.test.ts](../../tests/integration/batch5-rls-migration-readiness.test.ts) run strictly against a **suite-owned disposable `pgvector/pgvector:pg16` Docker container** bound to a random loopback port (`127.0.0.1:0:5432`) with **zero fallback to live `opc_dev` / `127.0.0.1:54329`**, fail-closed verification that `opc_app` and `opc_runtime` do not exist prior to first apply, and unconditional `docker rm -f` teardown.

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
   - **Single-`id` PKs (`116` tenant tables):** Because PostgreSQL enforces unique/PK B-tree checks beneath RLS, inserting a caller-chosen `id` owned by another tenant surfaces `23505 unique_violation`. In OPC, row UUIDs are server-generated via `randomUUID()` across operational commands; only `bootstrapCompany` accepts optional caller-supplied `companyId`/`founderPrincipalId`/`t0WorkerPrincipalId` (operator provisioning path, where `23505` should be mapped to `CONFLICT_CAS`).
   - **2 Global Non-PK Unique Constraints (`195/197` already include `company_id`):**
     - `opc.api_token.api_token_token_hash_key (token_hash)`: **Intentional** — required for deterministic pre-tenant `opc.resolve_bearer_token_rls(token_hash)` lookup, and tokens are server-generated 256-bit random secrets (`opc_tok_<64 hex>`).
     - `opc.provider_account.provider_account_account_fingerprint_key (account_fingerprint)`: **Hardening Advisory** — currently globally unique across companies. If multi-tenant deployments later allow two companies to register the same upstream provider account fingerprint (or to eliminate cross-tenant fingerprint probing via `23505`), a future migration should scope this unique constraint to `(company_id, account_fingerprint)`.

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
   - **`FORCE RLS` + `SECURITY DEFINER` owner contract:** Because all 129 `opc.*` tables enforce `FORCE ROW LEVEL SECURITY`, even a table owner without `BYPASSRLS` is subject to RLS. Therefore `opc_migrator` (or a dedicated `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS` definer owner role) MUST hold `BYPASSRLS` so `opc.resolve_bearer_token_rls(text)` and all **10** `opc.runtime_list_*_company_ids()` helpers are not blocked by `FORCE ROW LEVEL SECURITY`.
3. **`opc_recovery` (`LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE` + `GRANT SET ON PARAMETER session_replication_role TO opc_recovery` + Read Access on Source DB + `template1` Pre-Installed `pgcrypto`/`vector`):**
   - Executes `createEphemeralPgRestoreTarget`, `executeDisasterRecoveryDrill`, and `restoreFromBackupBundle` completely without `SUPERUSER` (`rolsuper = false`!).
   - Creates/drops ephemeral restore databases it owns (`CREATE DATABASE` / `DROP DATABASE WITH (FORCE)`), runs `migrations/0000..0010` inheriting `pgcrypto`/`vector` from `template1`, executes `SET LOCAL session_replication_role = 'replica'` via PostgreSQL 15+ `GRANT SET ON PARAMETER`, and reads source DB tables under `BYPASSRLS` without write/DDL privileges on the production source schema.
4. **`opc_app` & `opc_runtime` (`NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`):**
   - Least-privilege tenant roles strictly bound by `FORCE ROW LEVEL SECURITY` on all 129 `opc.*` tables.

| Capability / Object | One-Time DBA (`postgres` / `opc_dba`) | `opc_migrator` *(DDL & Helper Owner)* | `opc_recovery` *(Non-Superuser DR)* | `opc_app` *(HTTP / CLI API)* | `opc_runtime` *(Background Scheduler)* |
|---|---|---|---|---|---|
| Cluster Flags | `SUPERUSER` *(one-time bootstrap only)* | `NOSUPERUSER BYPASSRLS CREATEDB NOCREATEROLE` | `LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE` | `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT` | `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT` |
| Cluster Roles & `template1` Extensions | Provisions roles, `pgcrypto`/`vector` in `template1`, `GRANT SET ON PARAMETER` | Consumes DBA-provisioned roles & extensions | Inherits `pgcrypto`/`vector` from `template1` on `CREATE DATABASE` | **DENIED (`42501`)** | **DENIED (`42501`)** |
| Schema `opc` (Source DB) | Bootstrap transfer to `opc_migrator` (Sec. 3.2-E) | `ALL` (Owner) | `USAGE` + `SELECT` on `opc.*` (read-only on source) | `USAGE` only (no `CREATE`) | `USAGE` only (no `CREATE`) |
| 129 `opc.*` Tables (Source DB) | Bootstrap transfer (Sec. 3.2-E) | `ALL` (Owner, `BYPASSRLS`) | `SELECT` (`BYPASSRLS`) | `SELECT, INSERT, UPDATE, DELETE` — **strict `FORCE RLS`**, **NO `TRUNCATE`** | `SELECT, INSERT, UPDATE, DELETE` — **strict `FORCE RLS`**, **NO `TRUNCATE`** |
| `opc.capability_eval_order_seq` & future seqs | Bootstrap transfer (Sec. 3.2-E) | `ALL` (Owner) | `SELECT` only *(read-only on source; owner on restore target)* | `USAGE, SELECT` | `USAGE, SELECT` |
| `opc.current_company_id()` (`STABLE`, `INVOKER`) | Bootstrap | Owner / `EXECUTE` | `EXECUTE` | `EXECUTE` | `EXECUTE` |
| `opc.resolve_bearer_token_rls(text)` (`DEFINER`) | Bootstrap | Owner (`BYPASSRLS`) | **DENIED (`42501`)** | **`EXECUTE` (Exclusive)** | **DENIED (`42501`)** |
| `opc.runtime_list_*_company_ids()` (**10** helpers, `DEFINER`) | Bootstrap | Owner (`BYPASSRLS`) | **DENIED (`42501`)** | **DENIED (`42501`)** | **`EXECUTE` (Exclusive — UUIDs ONLY)** |
| `public.opc_schema_migrations` | Bootstrap transfer (Sec. 3.2-E) | `ALL` (Owner) | `SELECT` (source) / `ALL` (owned restore target DB) | **DENIED (`42501`)** | **DENIED (`42501`)** |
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

   -- D. Database-scoped grants on target DB (e.g., opc_prod):
   \c opc_prod
   GRANT CONNECT ON DATABASE opc_prod TO opc_app_svc, opc_runtime_svc, opc_migrator, opc_recovery;
   GRANT USAGE ON SCHEMA opc TO opc_recovery;
   GRANT SELECT ON ALL TABLES IN SCHEMA opc TO opc_recovery;
   -- Read-only source sequence access ONLY (`SELECT` without `USAGE`, preventing `nextval()` mutation on source;
   -- `opc_recovery` owns all tables and sequences inside its disposable restore target DB):
   GRANT SELECT ON ALL SEQUENCES IN SCHEMA opc TO opc_recovery;
   ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT ON TABLES TO opc_recovery;
   ALTER DEFAULT PRIVILEGES FOR ROLE opc_migrator IN SCHEMA opc GRANT SELECT ON SEQUENCES TO opc_recovery;
   -- For existing legacy-owned databases (`opc_prod` / `opc_dev`), ALSO run Section 3.2-E below before `0011`.
   ```
   PostgreSQL 16 verification confirms that `LOGIN INHERIT ... IN ROLE opc_app` inherits all `opc_app` table, sequence, and function privileges while keeping `rolsuper = false`, `rolbypassrls = false`, and 100% subjection to `FORCE ROW LEVEL SECURITY`, AND that `opc_recovery` (`rolsuper = false`) runs full ephemeral DR database creation, `migrations/0000..0010`, `SET LOCAL session_replication_role = 'replica'`, row replay, verification, and `DROP DATABASE WITH (FORCE)` cleanly!
2. **Section 3.2-E — Existing-Database DBA Ownership Handoff (Legacy `opc` Owner → `opc_migrator`, Run Once Before `0011`):**
   On any existing target database (`opc_prod` / `opc_dev`) whose baseline (`migrations/0000..0010`) was applied by the legacy `opc` role, `opc_migrator` (`rolsuper = false`) does not yet own schema `opc`, its migration-managed objects, or `public.opc_schema_migrations`, and will fail with SQLSTATE `42501` on `0011`'s first owner-only DDL statement (`CREATE INDEX` on `opc.phase0_fact_canary`, `REVOKE/GRANT`, `ALTER TABLE ... ENABLE/FORCE ROW LEVEL SECURITY`, `CREATE POLICY`). Connect to the target database (`\c opc_prod`) as DBA (`postgres` / `opc_dba` / legacy `opc`) and execute the idempotent handoff below **before** `opc_migrator` applies `0011`. *(Uses explicit schema-scoped transfers instead of `REASSIGN OWNED BY` so cluster bootstrap superuser system objects and `public` extensions `pgcrypto`/`vector` are never reassigned.)*
   ```sql
   -- E. Existing-database ownership handoff (run as DBA while connected to target DB `opc_prod`):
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
   ```
3. **`FORCE ROW LEVEL SECURITY` + `SECURITY DEFINER` Function Owner Contract:** Under `FORCE ROW LEVEL SECURITY`, even a table owner without `BYPASSRLS` is subject to RLS! Therefore, the role owning `opc.resolve_bearer_token_rls` and all **10** `opc.runtime_list_*_company_ids` functions **MUST** carry `BYPASSRLS` (`opc_migrator`, or a dedicated `NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS` definer owner role with `SET search_path = opc, pg_catalog`). Neither `opc_app` nor `opc_runtime` ever receives `BYPASSRLS`.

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

1. **Strict Ban on Session-Level GUC:** `SET app.company_id = ...` and `set_config('app.company_id', ..., false)` are strictly prohibited across the entire codebase. Transaction-local `set_config(..., true)` (equivalent to `SET LOCAL`) is automatically discarded by PostgreSQL upon `COMMIT` or `ROLLBACK`, making it 100% safe across `pg.Pool` reuse AND PgBouncer transaction pooling.
2. **Broken-Connection Eviction:** `withTransaction` in `packages/kernel/src/db/client.ts:44-50` already sets `destroyClient = true` and calls `client.release(destroyClient)` whenever `ROLLBACK` fails, preventing poisoned sockets from returning to the pool.
3. **Fail-Closed `opc.current_company_id()`:**
   - Declared `STABLE` (NEVER `IMMUTABLE` — `IMMUTABLE` would let PostgreSQL constant-fold tenant context across prepared statement invocations and leak rows!).
   - Validates `current_setting('app.company_id', true)` against strict UUID regex `^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`, returning `NULL::uuid` instead of raising `22P02` on unset, empty `''`, or malformed values.
   - Because `company_id = NULL` evaluates to `UNKNOWN` (falsy in RLS), any uninitialized, reset, or pooled connection fails closed to `0` visible rows and `42501` on writes.
4. **No Bare Tenant `pool.query(...)`:** Under `FORCE RLS`, any bare `pool.query(...)` on a tenant table outside `withTenantTransaction` fails closed (`0` rows / `42501`). Only `SELECT 1` healthchecks, `to_regclass(...)` catalog checks, `clock_timestamp()`, `opc.resolve_bearer_token_rls($1)`, and `opc.runtime_list_*_company_ids()` may execute outside a tenant transaction.

---

## 5. Exhaustive Code-Level Impact Audit Across All 4 Database Entrypoints

Static codebase audit of non-test runtime source files identified **`96` direct `pool.query(...)` / `queryable.query(...)` sites** and **`35` `withTransaction(...)` call sites** across `packages/` and `apps/`. Every site maps cleanly to one of the 4 entrypoints below:

### 5.1 Entrypoint 1: Pre-Tenant HTTP Auth, Direct HTTP Routes & External MCP Activation/Hydration (`opc_app`)

| File & Line(s) | Current Behavior | Required Cutover Change (Post-Approval) |
|---|---|---|
| `apps/server/src/auth.ts:33-48` + `packages/kernel/src/services/governance.ts:118-159` (`resolveBearerToken`) | Direct `pool.query` joining `opc.api_token`, `opc.principal`, `opc.company` **before** `company_id` is known | Replace SQL body with `SELECT company_id, principal_id, kind, scopes_json FROM opc.resolve_bearer_token_rls($1)` (runs as `opc_app` without `app.company_id`; `opc.api_token` remains 100% locked under `FORCE RLS`) |
| `apps/server/src/routes.ts:512` | `await pool.query('SELECT 1')` healthcheck | **No change required** (touches no tenant table) |
| `apps/server/src/routes.ts:1150-1210` (`POST /api/tasks/:id/transition`) | Pre-transition `opc.task` + `opc.proposal_dispatch` check via `bus.preflightAuthorizeAndCheckReceipt` | **Protected automatically** once `CommandBus.preflightAuthorizeAndCheckReceipt` switches to `withTenantTransaction` (§5.2) |
| `apps/server/src/founder-desk-routes.ts` (4 `pool.query` at `:6542, :6831, :8274` + 3 `withTransaction` at `:5940, :6666, :8735`) | Direct tenant queries/txs on `media_attachment`, `conversation_*`, `principal` | Wrap all sites in `withTenantTransaction(pool, auth.companyId, ...)` |
| `apps/server/src/founder-threads-routes.ts` (10 `pool.query` at `:4025..:5714` + 11 `withTransaction` at `:1727..:3692`) | Direct tenant queries/txs on `task`, `proposal_dispatch`, `conversation_thread`, `media_*` | Wrap all sites in `withTenantTransaction(pool, auth.companyId, ...)` |
| `apps/server/src/mcp-routes.ts:349-483` (`createMcpActivationFence`, `withTransaction` at `:360`; invoked for External MCP `connect` at `:660` & `reconnect` at `:770`) | Calls `withTransaction(params.pool, ...)` without binding `app.company_id`, then locks `opc.company_guard` (`lockCompanyGuard` at `:361`) and reads `opc.company` (`:363-366`) & `opc.provider_continuity_plan` (`:435-445`) | Switch `:360` to `withTenantTransaction(params.pool, params.auth.companyId, ...)` using authenticated `auth.companyId` while preserving the post-handshake `SELECT ... FROM opc.company_guard WHERE company_id = $1 FOR UPDATE` activation fence, `opc.company` status check, and `opc.provider_continuity_plan` (and any `opc.degradation_state_log`) continuity checks |
| `apps/server/src/app.ts:113-226` (`hasBlockingContinuityTier` at `:113-137` & `hydratePersistedExternalMcpServersFromDb` at `:144-226`; invoked on `onReady` at `:337` and startup at `apps/server/src/index.ts:860`) | Bare `params.pool.query` (`:159-167`) + `hasBlockingContinuityTier(params.pool, rawCompanyId)` (`:171`, querying `opc.provider_continuity_plan` at `:123-129`) in `isCompanyAllowed`, plus `withTransaction(params.pool, ...)` (`:182-209`) activation fence in `runActivationUnderFence` | Wrap BOTH `isCompanyAllowed` (`:155-173`, passing the tx `client` to `hasBlockingContinuityTier`) AND `runActivationUnderFence` (`:182-209`) in `withTenantTransaction(params.pool, toCompanyId(rawCompanyId), ...)` using each persisted record's pre-validated UUID `companyId` (`EXTERNAL_MCP_COMPANY_UUID_PATTERN` checked at `:156` & `:179` from `ExternalMcpConfigStore`) while preserving `opc.company`, `opc.company_guard FOR UPDATE`, and `opc.provider_continuity_plan` (and any `opc.degradation_state_log`) checks *(also works identically on `runtimePool` / `opc_runtime_svc`; see §5.3)* |
| `apps/server/src/index.ts:684-794` (`connectStartupExternalMcpServersFromJson`, `params.pool.query` at `:745`, invoked at `:895`) | Startup check `SELECT id FROM opc.company WHERE id = $1` | Wrap in `withTenantTransaction(params.pool, toCompanyId(rawCompanyId), ...)` (since `rawCompanyId` is already validated against `UUID_PATTERN` at `:730`) |

### 5.2 Entrypoint 2: Kernel `CommandBus`, `bootstrapCompany` & Package-Level Transactions (`opc_app` / `opc_runtime`)

| File & Line(s) | Current Behavior | Required Cutover Change (Post-Approval) |
|---|---|---|
| `packages/kernel/src/bus.ts:746, 806, 919` (`preflightAuthorizeAndCheckReceipt`, `execute`, `recordDeniedAudit`) | Calls `withTransaction(this.pool, ...)` without setting `app.company_id` | Switch all 3 choke points to `withTenantTransaction(this.pool, validCompanyId, ...)`. **Immediately protects all 18+ `CommandBus` commands** across `@opc/kernel`, `@opc/org`, `@opc/evolution`, and `@opc/operations`! |
| `packages/kernel/src/services/governance.ts:257-460` (`bootstrapCompany`) | Calls `withTransaction(pool, ...)` to check/insert new `opc.company` + initial entities | Switch to `withTenantTransaction(pool, targetCompanyId, ...)` BEFORE `SELECT/INSERT opc.company` (verified in PG16 test: `WITH CHECK (id = opc.current_company_id())` succeeds for brand-new company creation!); map PG `23505` on explicit bootstrap principal IDs to `CONFLICT_CAS` |
| `packages/kernel/src/services/waits.ts:581` (`wakeDueWaits`) | Calls `withTransaction(pool, ...)` with `validCompanyId` | Switch to `withTenantTransaction(pool, validCompanyId, ...)` |
| `packages/kernel/src/services/quota-queue.ts:2611` (`promoteQueuedTickets`) | Calls `withTransaction(pool, ...)` with `validCompanyId` | Switch to `withTenantTransaction(pool, validCompanyId, ...)` |
| `packages/operations/src/continuity-drills.ts:1232, 1251, 1272, 1296, 1333` | 5 `withTransaction` calls on `continuity_probe_claim` / preflight with `targetCompanyId` | Switch all 5 sites to `withTenantTransaction(pool, targetCompanyId, ...)` |
| `packages/evolution/src/canary-runtime-router.ts:107` & `packages/evolution/src/evolution-pipeline.ts:3866, 4329` | Tenant-scoped `pool.query` calls that already receive `companyId` | Wrap in `withTenantTransaction(pool, validCompanyId, ...)` (when passed a `Pool`; if already inside a `PoolClient` tenant tx, reuse directly) |

### 5.3 Entrypoint 3: Background Runtime & Startup Promoted/Persisted MCP Hydration (`opc_runtime` Separate Pool)

`apps/server/src/index.ts` will instantiate a dedicated `runtimePool` (`OPC_RUNTIME_DATABASE_URL` → `opc_runtime_svc IN ROLE opc_runtime`) passed to `OpcServerBackgroundRuntime`, `hydratePromotedToolsFromDb`, and (optionally) `hydratePersistedExternalMcpServersFromDb`, strictly separated from HTTP `appPool` (`OPC_DATABASE_URL` → `opc_app_svc IN ROLE opc_app`).

Every cross-company scan in `apps/server/src/background-runtime.ts` (62 `pool.query` + 6 `withTransaction`) and `packages/evolution/src/evolution-pipeline.ts:4458` transitions to the **Two-Phase Discovery + Per-Company RLS Pattern**:
1. **Phase A (Discovery):** Call narrow `SECURITY DEFINER` function `opc.runtime_list_*_company_ids()` → returns **ONLY `company_id uuid[]`** (zero business data).
2. **Phase B (Per-Company Tenant Execution):** Iterate discovered `cid`s and run all detailed reads/writes inside `withTenantTransaction(runtimePool, cid, ...)` (or `this.#bus` backed by `runtimePool`) under full `FORCE ROW LEVEL SECURITY`.

| Runtime Scan / Operation | Current Location | Staged `opc_runtime` Discovery Helper / Tenant Binding |
|---|---|---|
| Active company enumeration | General sweeps / startup reconciliation | `opc.runtime_list_active_company_ids()` |
| Orphaned background `HELD` reservation sweep | `background-runtime.ts:2870-2906` | `opc.runtime_list_orphaned_reservation_company_ids()` |
| Abandoned `pre_claim_setup` lease recovery (`#recoverExpiredSetupClaims`) | `background-runtime.ts:3071-3288` *(invoked in `#executeHousekeepingTick` at `:3314-3317` BEFORE wait discovery at `:3319-3327`)* | Reuse `opc.runtime_list_active_company_ids()` for Phase A discovery, then execute the existing per-company expired `pre_claim_setup` lease query (filtering `s.company_id = $1`, checking `opc.step`, `opc.company`, `opc.company_guard`, `opc.lease`, `opc.run`, `opc.wait_anchor`, `opc.audit_log`, and absence of execution evidence across `step_result`, `checkpoint`, `action_intent`, `dispatch_attempt`, `agent_request_ticket`, `artifact_version`, `usage_entry`, bounded by the existing per-tick cap) + `#resolveCompanyGovernanceActor` + `parkExpiredSetupClaim(this.#bus, ...)` inside `withTenantTransaction(runtimePool, cid, ...)` strictly **BEFORE** wait discovery (`opc.runtime_list_due_wait_company_ids()` + `wakeDueWaits`) so parked `deadlineMs: 0` waits wake in the same housekeeping tick *(no extra `SECURITY DEFINER` helper needed)* |
| Durable wait wakeups (`TIMER` + `EVENT`) | `background-runtime.ts:3005-3011` | `opc.runtime_list_due_wait_company_ids()` |
| Gateway ticket queue promotion / stale reserve expiry | `background-runtime.ts:3039-3049` | `opc.runtime_list_due_queue_company_ids()` |
| Durable outbox webhook subscriptions | `background-runtime.ts:3069-3075` | `opc.runtime_list_webhook_company_ids(p_purpose)` |
| `@opc/org` Mailbox & Handoff TTL sweeps | `background-runtime.ts:3153-3215` | `opc.runtime_list_due_org_sweep_company_ids()` |
| Proactive UTC mission scanner (`PROPOSAL_CANDIDATE_ONLY`) | `background-runtime.ts:3278-3315` | `opc.runtime_list_due_proactive_company_ids()` |
| Ready step candidate scan (`tickSteps`) | `background-runtime.ts:3600-3766` | `opc.runtime_list_ready_step_company_ids()` *(excludes `t.paused = true` and `SAFE_STOP` / `READ_ONLY` continuity tiers)* |
| Blocked-step diagnostic scan (`#diagnoseBlockedReadySteps`) | `background-runtime.ts:9557-9710` | `opc.runtime_list_diagnostic_company_ids()` *(intentionally INCLUDES `t.paused = true` tasks and `SAFE_STOP` / `READ_ONLY` continuity-degraded companies so `TASK_PAUSED` and `CONTINUITY_DEGRADED` diagnostics remain operational under RLS)* |
| Startup promoted `Tool` hydration into `ManagedMcpGateway` | `evolution-pipeline.ts:4458-4472` (`apps/server/src/app.ts:315`, `apps/server/src/index.ts:839`) | `opc.runtime_list_promoted_tool_company_ids()` + per-company `reconcileCompanyPromotedToolsFromDb` |
| Startup persisted External MCP server hydration (`hydratePersistedExternalMcpServersFromDb`) | `apps/server/src/app.ts:113-226` (`onReady` at `:337`, startup at `apps/server/src/index.ts:860`) | **Direct per-company `withTenantTransaction(pool, validatedCompanyId, ...)` — NO cross-company scan needed:** `ExternalMcpConfigStore` already keys persisted records by validated `companyId` (`EXTERNAL_MCP_COMPANY_UUID_PATTERN`), so both `isCompanyAllowed` (`:155-173`, querying `opc.company`, `opc.company_guard`, and `opc.provider_continuity_plan` via `hasBlockingContinuityTier`) and `runActivationUnderFence` (`:182-209`, `opc.company_guard FOR UPDATE` + eligibility/continuity checks) run directly with full tenant-scoped read access on `runtimePool` (`opc_runtime_svc`) or `appPool` (`opc_app_svc`) without adding an extra `runtime_list_*` helper |

*(Note: All per-company helper reads/writes inside `background-runtime.ts` — principal resolution, usage settlement sums, attachment reads, step diagnostics, canary rollout lookup — already hold `company_id` in scope and simply switch from bare `this.#pool.query` to `withTenantTransaction(this.#pool, cid, ...)`.)*

### 5.4 Entrypoint 4: CLI (`apps/cli/src/cli.ts`) & DR Restore / Backup (`packages/operations/src/replay-and-recovery.ts`)

1. **CLI HTTP Mode (`--server-url`):** Zero direct DB access — unaffected.
2. **CLI Direct-DB Mode (`apps/cli/src/cli.ts`):**
   - Standard operator commands (`opc init`, `opc task create`, `opc action list-reconcilable`, `opc stop`, `opc rearm`, `opc dr backup`, etc.) run via `resolveBearerToken` + `CommandBus` (`withTenantTransaction`) and work cleanly under **`opc_app`**!
   - **CRITICAL PRIVILEGE BOUNDARY FOR DR DRILLS / RESTORE:**
     - `createVerifiedBackupSnapshot` (`captureTenantTableDumpInTx` at `replay-and-recovery.ts:1714`) executes inside `CommandBus` (`withTenantTransaction`) and dumps **only the caller's single company** across all 129 tables — **100% compatible with `opc_app` + `FORCE RLS`**.
     - Conversely, `createEphemeralPgRestoreTarget` (`replay-and-recovery.ts:1662, 1676-1686`, called from `apps/server/src/index.ts:560` and `apps/cli/src/cli.ts:5014`) executes `CREATE DATABASE` / `DROP DATABASE WITH (FORCE)`, AND `executeDisasterRecoveryDrill` (`:4947, :5024`) + `restoreFromBackupBundle` (`:5974, :6062`) execute **`runMigrations(...)`** AND **`SET LOCAL session_replication_role = 'replica'`** (required to replay immutable fact rows without triggering `protect_immutable_fact()`).
     - `opc_app` and `opc_runtime` strictly CANNOT run `CREATE DATABASE`, DDL migrations, or `SET LOCAL session_replication_role = 'replica'`. Therefore, DR restore targets (`drDeps.createRestoreTarget` / `OPC_RECOVERY_DATABASE_URL`) MUST use the dedicated non-superuser **`opc_recovery`** pool (`LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE` + `GRANT SET ON PARAMETER session_replication_role TO opc_recovery` + `template1` pre-installed `pgcrypto`/`vector`), strictly decoupled from `opc_app`, `opc_runtime`, and `opc_migrator`!

---

## 6. Staged Cutover Runbook, Verification Gates & Instant Rollback

### 6.1 Founder §6 Sign-Off Prerequisites (BLOCKED Until Approved)

Before executing ANY step below against `opc_dev` or production:
- [ ] Founder signs off [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 selecting **Plan A** (recommended) or **Plan B**.
- [ ] Founder/Ops approve separate credential provisioning for One-Time DBA Bootstrap (`postgres`/`opc_dba`), `OPC_DATABASE_URL` (`opc_app_svc`), `OPC_RUNTIME_DATABASE_URL` (`opc_runtime_svc`), `OPC_ADMIN_DATABASE_URL` (`opc_migrator`), and `OPC_RECOVERY_DATABASE_URL` (`opc_recovery` with `GRANT SET ON PARAMETER session_replication_role TO opc_recovery` and `template1` pre-installed `pgcrypto`/`vector`).
- [ ] Confirm production `SECURITY DEFINER` function owner role (`opc_migrator` with `BYPASSRLS` vs dedicated `opc_auth_definer` `NOLOGIN BYPASSRLS` owner role).

### 6.2 Staged Forward Cutover Sequence (Zero Data Loss)

1. **Stage 1 — Backward-Compatible Application Code Prep (Safe BEFORE `0011`):**
   - Introduce `withTenantTransaction` in `packages/kernel/src/db/client.ts` and wire all 4 entrypoints above (`set_config('app.company_id', ..., true)` is a harmless custom GUC no-op while RLS is still disabled).
   - Add feature-gated fallback (or staged cutover flag) so `resolveBearerToken` uses `opc.resolve_bearer_token_rls` and `background-runtime.ts` uses `opc.runtime_list_*` once `0011` is applied.
   - Split DR ephemeral restore target pool in `apps/server/src/index.ts` and `apps/cli/src/cli.ts` onto `OPC_RECOVERY_DATABASE_URL` (`opc_recovery`, non-superuser).
2. **Stage 2 — Coordinated Migration Promotion & Full Regression Gate (Single Founder-Approved Promotion Commit):**
   When Founder §6 approval is granted, apply ALL of the following updates together in the **same promotion commit** so `pnpm test:migrations`, `batch5-rls-migration-readiness.test.ts`, and ALL protected M1–M7 / orchestration CI integration shards remain green:
   - Copy `docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql` → `migrations/0011_rls_non_superuser.sql`.
   - **Update `scripts/verify-migrations.mjs` in the same commit (separate baseline-only zero-RLS vs post-`0011` assertions):**
     1. Remove the pre-approval `0011_*` rejection guard in `readMigrationFiles` (`scripts/verify-migrations.mjs:96-101`);
     2. Advance `EXPECTED_BASELINE_MIGRATIONS` from `11` (`0000..0010`) to `12` (`0000..0011`, adding `'0011_rls_non_superuser.sql'`);
     3. **Move/replace the pre-approval zero-RLS assertions at `scripts/verify-migrations.mjs:282-296`** (`rlsEnabledTables.length === 0` and `policy_count === 0`): keep zero-RLS checks strictly in an optional pre-`0011` baseline-only verification step (`0000..0010`), and assert on the full `0000..0011` active migration chain that `129/129` `opc.*` tables have `relrowsecurity = true AND relforcerowsecurity = true`, `129/129` `pg_policies` exist, all `12` `opc.*` helper functions and `idx_phase0_fact_canary_company_id` exist, and `opc_app`/`opc_runtime` carry `rolsuper = false, rolbypassrls = false`.
   - **Update or pin ALL historical zero-RLS integration suites in the same commit:** Because the suites below apply the active `migrations/` directory directly (`REPO_MIGRATIONS_DIR`) and assert `relrowsecurity = false` / `0` RLS tables, each MUST be coordinated in the promotion commit:
     - **Pin to pre-`0011` (`0000..0010`) fixture** when intentionally verifying historical pre-RLS migration milestones:
       - `tests/integration/batch5-rls-migration-readiness.test.ts:362-417` *(already pinned strictly to `/^00(?:0[0-9]|10)_.*\.sql$/` so pre-`0011` → `0011` transition & legacy ownership handoff tests never pre-apply `0011`)*;
       - `tests/integration/m0-rls-isolation-prototype.test.ts:232-244` *(pin baseline setup to `0000..0010` or retire in favor of `batch5-rls-migration-readiness.test.ts` once `0011` is active)*.
     - **Either pin to their historical milestone migrations (`0000..000N`) OR update their `relrowsecurity` expectations to `true` (`129/129` forced RLS) when intentionally exercising the full active `0000..0011` chain:**
       - `tests/integration/m1-schema.test.ts:148, 193-200` (`0000..0001` zero-RLS check);
       - `tests/integration/m2-schema.test.ts:189, 234-241` (`0000..0002` zero-RLS check);
       - `tests/integration/m3-schema.test.ts:211, 258-265` (`0000..0003` zero-RLS check);
       - `tests/integration/m4-schema.test.ts:192, 239-246` (`0000..0004` zero-RLS check);
       - `tests/integration/m5-schema.test.ts:167, 215-222` (`0000..0005` zero-RLS check);
       - `tests/integration/m6-schema.test.ts:150, 199-206` (`0000..0006` zero-RLS check);
       - `tests/integration/m7-schema.test.ts:156, 202-209` (`0000..0007` zero-RLS check);
       - `tests/integration/batch2-hardening.test.ts:252-257` (schema zero-RLS check);
       - `tests/integration/orchestration-e2e.test.ts:190` (`0010` zero-RLS check).
   - **Verify abandoned `pre_claim_setup` lease recovery under `opc_runtime` (`#recoverExpiredSetupClaims`):** Confirm `apps/server/src/background-runtime.ts:3071-3288` (invoked in `#executeHousekeepingTick` at `:3314-3317`) discovers active non-stopped companies via `opc.runtime_list_active_company_ids()` and runs its per-company expired-setup lease query + `parkExpiredSetupClaim` inside `withTenantTransaction(runtimePool, cid, ...)` strictly **BEFORE** wait discovery (`opc.runtime_list_due_wait_company_ids()` + `wakeDueWaits`), and verify the existing `max_retries = 0` expired setup-only failover cases in `tests/integration/batch5-multi-instance-fairness.test.ts` (including case 25 at `:4727` covering housekeeping recovery of abandoned `pre_claim_setup` leases after worker `FORBIDDEN`/crash while refusing leases with execution evidence) pass under the restricted `opc_runtime` cutover gate.
   - Run `pnpm test:migrations` and the full integration + E2E suites (`pnpm test:integration` and `pnpm test:e2e`) against isolated PG16 databases running under `opc_app`, `opc_runtime`, and `opc_recovery` pools, confirming 100% pass rate across all shards including `batch5-rls-migration-readiness.test.ts`, `batch5-multi-instance-fairness.test.ts`, `m1..m7-schema.test.ts`, `orchestration-e2e.test.ts`, and `ft-01-to-09-fault-matrix.test.ts`.
3. **Stage 3 — Production / `opc_dev` Cutover Window:**
   - Take a verified `pg_dump` / `createVerifiedBackupSnapshot` baseline.
   - Run One-Time DBA Bootstrap (Section 3.2 Steps A–D): pre-install `pgcrypto` & `vector` in `template1` (and target DB if absent), create `opc_app`, `opc_runtime`, `opc_migrator`, `opc_recovery`, `opc_app_svc`, `opc_runtime_svc`, grant `SET ON PARAMETER session_replication_role TO opc_recovery`, and apply database-scoped `CONNECT` and `opc_recovery` read grants.
   - **Run Existing-Database DBA Ownership Handoff (Section 3.2-E — Required Before `0011` on Legacy-Owned Databases):** Connected to the target database (`opc_prod` / `opc_dev`) as DBA (`postgres` / `opc_dba` / legacy `opc`), run the idempotent Section 3.2-E SQL to transfer ownership of the target database (or grant `CREATE`), schema `opc`, all migration-managed objects in `opc` (129 tables/partitions, `opc.capability_eval_order_seq` and any sequences, views, materialized views, 22 functions/procedures/aggregates, and user-defined types/domains), and `public.opc_schema_migrations` (plus `GRANT USAGE, CREATE ON SCHEMA public TO opc_migrator`) from the legacy `opc` role to `opc_migrator`, then verify zero remaining non-`opc_migrator` migration-managed objects in `opc` or `public.opc_schema_migrations`.
   - Apply `0011_rls_non_superuser.sql` using non-superuser `opc_migrator` via `runMigrations` (skips `0000..0010` checksum-verified baseline rows, executes `0011`'s self-verifying `DO $$` gate atomically, and records `0011_rls_non_superuser.sql` in `public.opc_schema_migrations`).
   - Roll servers/workers onto `OPC_DATABASE_URL` (`opc_app_svc`), `OPC_RUNTIME_DATABASE_URL` (`opc_runtime_svc`), and `OPC_RECOVERY_DATABASE_URL` (`opc_recovery`), keeping `OPC_ADMIN_DATABASE_URL` (`opc_migrator`) restricted to migrations.
   - Run post-cutover smoke checks: verify `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user` returns `(false, false)` on both app and runtime pools, `(false, true)` on `opc_recovery`, and verify unset-GUC `SELECT count(*) FROM opc.task` returns `0`.

### 6.3 Instant Reversible Rollback Procedure

If an operational regression occurs during cutover:
1. **Pause all migration runners & drain/pause traffic:** Before running rollback SQL, pause **all** automated migration runners (`runMigrations`, CI/CD deploy hooks, startup init containers) and pause/drain application & background-runtime traffic so no concurrent deploy races with the rollback transaction or re-applies `0011` mid-rollback.
2. **Execute atomic rollback SQL as `opc_migrator`:** Execute [0011_rls_non_superuser_rollback.sql](../migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql) as `opc_migrator` inside a **single atomic transaction** with stop-on-error enforced (idempotent):
   ```bash
   psql "$OPC_ADMIN_DATABASE_URL" --single-transaction --set=ON_ERROR_STOP=1 --file=docs/migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql
   ```
   *(Transaction-boundary note: `0011_rls_non_superuser_rollback.sql` intentionally omits internal `BEGIN`/`COMMIT` statements so the exact same file executes atomically without nested-transaction errors both under `psql --single-transaction --set=ON_ERROR_STOP=1` AND inside Node/`pg` `withTransaction(...)`.)*
   - Drops all 129 policies, disables and unforces RLS on all 129 tables, drops all 12 candidate helper functions + `idx_phase0_fact_canary_company_id`, and revokes `opc_app`/`opc_runtime` candidate grants and default privileges;
   - **Unconditionally deletes** the exact `0011_rls_non_superuser.sql` / `0011_rls_non_superuser_candidate.sql` row(s) from `public.opc_schema_migrations` in the **SAME transaction** as the schema rollback (NOT conditional on reverting the git branch!) so a subsequent deployment / `runMigrations` retry cleanly re-applies `0011` instead of silently skipping it while RLS remains disabled;
   - Runs its self-verifying post-rollback `DO $$` gate asserting `>= 129` tables preserved, `0/129` RLS/FORCE, `0` `pg_policies`, `0` candidate helpers, and `0` remaining `0011` ledger rows in `public.opc_schema_migrations`.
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
   -- Also grant migration ledger access if the reverted role runs or inspects migrations:
   GRANT USAGE ON SCHEMA public TO <legacy_role>;
   GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.opc_schema_migrations TO <legacy_role>;
   ```
   - **Mandatory Pre-Resume Smoke Check:** Open a **fresh connection** using the reverted `<legacy_role>` credentials (do NOT rely on an existing `opc_migrator` or DBA session) and verify both `SELECT current_user;` and a real tenant query (e.g., `SELECT count(*) FROM opc.company;`) succeed BEFORE resuming application/runtime traffic!
4. **Revert connection strings, resume traffic & gate runner re-enablement:** Switch application/runtime connection strings back to the pre-cutover role (only after Step 3 privileges and fresh-connection smoke verification succeed) and resume traffic. Keep migration runners paused until the team either reverts `0011_rls_non_superuser.sql` from the deployment branch or intentionally retries the `0011` cutover (which will now cleanly re-apply `0011` via `runMigrations`).
5. **Zero data loss:** No table is dropped, truncated, or structurally altered; 100% of tenant rows across all 129 tables remain byte-for-byte intact (verified live in `batch5-rls-migration-readiness.test.ts`, including full rollback → `runMigrations` retry re-apply → second rollback round-trip).

---

## 7. Automated PG 16 Verification Evidence

Staged verification is automated in [batch5-rls-migration-readiness.test.ts](../../tests/integration/batch5-rls-migration-readiness.test.ts) using a **suite-owned disposable `pgvector/pgvector:pg16` Docker container** (zero fallback to live `opc_dev` / `127.0.0.1:54329`, unconditional `docker rm -f` teardown):

1. **Suite-Owned Disposable PG16 Cluster & Idempotent Candidate Gate:** Boots a fresh `pgvector/pgvector:pg16` container on a random loopback port; asserts fail-closed that `opc_app` and `opc_runtime` do NOT exist before first apply; applies `migrations/0000..0010` followed by `0011_rls_non_superuser_candidate.sql` twice; asserts `129/129` `relrowsecurity = true` & `relforcerowsecurity = true`, `129/129` `pg_policies`, `499/499` FKs carrying `company_id`, all 10 `opc.runtime_list_*` discovery helpers, and strict non-privileged role flags.
2. **Pre-Migration 129/129 FK-Valid Dual-Tenant Seeding, Full-Matrix RLS Isolation & Lossless Rollback:** Seeds **both Company A and Company B** with FK-valid, CHECK-valid, trigger-valid rows across **all 129/129 `opc.*` tables** (zero `session_replication_role = 'replica'` tricks) *before* applying `0011`; captures an authoritative pre-migration `(countA, countB, digestA, digestB)` snapshot across all 129 tables; applies `0011` and proves as `opc_app` that unset/empty/malformed `app.company_id` returns `0` rows across `129/129` tables, Company A sees exact `(countA, digestA)` across `129/129` tables (0 Company B rows), Company B sees exact `(countB, digestB)` across `129/129` tables (0 Company A rows), cross-tenant `UPDATE`/`DELETE` affects `0` rows, cross-tenant `INSERT` & `TRUNCATE` & `opc_schema_migrations` tampering throw `42501`, and `opc.capability_eval_order_seq` + `stamp_evaluation_record()` succeed; applies `0011_rls_non_superuser_rollback.sql` twice and proves `0/129` RLS/FORCE, `0` policies, `0` candidate helpers, and 100% `(countA, countB, digestA, digestB)` match against the pre-`0011` snapshot across all `129/129` tables!
3. **Pre-Tenant Bearer Auth & `max: 1` Pool Reuse:** Proves `opc.resolve_bearer_token_rls(sha256)` resolves active token identity before `app.company_id` is set, returns `0` rows for revoked/expired/unknown/malformed hashes, and is denied (`42501`) to `opc_runtime`; proves `max: 1` pooled connection reuse on identical `pg_backend_pid()` resets `app.company_id` between Tx 1 (Company A) → Tx 2 (unset → `0` rows) → Tx 3 (Company B).
4. **`opc_runtime` Role Separation & All 10 Two-Phase Discovery Helpers:** Proves direct `SELECT` on `opc.task` / `opc.company` by `opc_runtime` returns `0` rows without `SET LOCAL app.company_id`; proves all **10/10** `opc.runtime_list_*_company_ids()` helpers (`active`, `due_wait`, `due_queue`, `ready_step`, `due_org_sweep`, `due_proactive`, `promoted_tool`, `orphaned_reservation`, `webhook(p_purpose)`, and `diagnostic`) return exact positive/negative `company_id` inclusion/exclusion sets and strict single-column `['company_id']` rows (zero business payloads) for `opc_runtime`, specifically confirming `opc.runtime_list_diagnostic_company_ids()` returns paused-task and `SAFE_STOP`/`READ_ONLY` continuity-degraded companies while `opc.runtime_list_ready_step_company_ids()` excludes them; proves `opc_app` receives `42501` on all 10 runtime discovery helpers.
5. **Real Non-Superuser `opc_recovery` Disaster Recovery Rehearsal:** On the disposable PG16 cluster, pre-installs `pgcrypto` & `vector` in `template1`, provisions `opc_recovery` (`LOGIN NOSUPERUSER CREATEDB BYPASSRLS NOCREATEROLE`) with source-DB read access + `GRANT SET ON PARAMETER session_replication_role TO opc_recovery`, asserts `rolsuper = false`, and runs the real `createVerifiedBackupSnapshot` + `createEphemeralPgRestoreTarget` + `executeDisasterRecoveryDrill` path strictly connecting the restore target as `opc_recovery` (`migrations/0000..0010` + `SET LOCAL session_replication_role = 'replica'` + full row replay + SHA-256 verification → `REARM_CANDIDATE`, `blockingReasons: []`).
6. **Populated Legacy-Owned Baseline → Section 3.2-E DBA Ownership Handoff → Non-Superuser `opc_migrator` `0011` Cutover, Atomic Rollback & `runMigrations` Retry Re-Apply Rehearsal:** Creates a fresh disposable PG16 database owned by a legacy owner role (`opc_legacy_*`), runs the pinned `0000..0010` baseline fixture, and seeds real populated Company A & Company B rows (`opc.company`, `opc.company_guard`, `opc.organization`, `opc.principal`, `opc.api_token`, `opc.task`, `opc.step`, `opc.phase0_fact_canary`, etc.) *before* handoff; proves negatively that non-superuser `opc_migrator` (`rolsuper = false`, `rolcreaterole = false`, `rolbypassrls = true`) fails with `42501` (`permission denied` / `must be owner`) when attempting `0011` prior to handoff; executes the **exact documented Section 3.2-E DBA Ownership Handoff SQL** from this report (twice for idempotency) and verifies `pg_database`, `pg_namespace` (`opc`), all 129 `opc.*` tables, `opc.capability_eval_order_seq`, all 22 `opc.*` functions, and `public.opc_schema_migrations` are now owned by `opc_migrator`; applies `0011` via `runMigrations` + idempotent re-run strictly as non-superuser `opc_migrator`, verifies `129/129` `ENABLE + FORCE RLS`, tenant isolation & `resolve_bearer_token_rls` under `opc_app` on the pre-existing legacy rows, and `opc_recovery` read access; runs `0011_rls_non_superuser_rollback.sql` twice as `opc_migrator` (with ZERO manual `DELETE` from `public.opc_schema_migrations`) and proves `0/129` RLS/FORCE and `0` remaining `0011` ledger rows (`11` `0000..0010` rows preserved); then re-runs `runMigrations(migratorPool, cutoverMigrationsDir)` as non-superuser `opc_migrator` (simulating a subsequent deploy retry while retaining the branch) and proves `0011_rls_non_superuser.sql` is cleanly **re-applied** with `129/129` RLS/FORCE and `opc_app` isolation active again, followed by a final clean rollback preserving 100% of all pre-existing populated legacy rows across all 129 tables.
