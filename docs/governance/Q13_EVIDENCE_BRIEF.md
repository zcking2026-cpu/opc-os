# OPC OS — Q-13 Evidence Brief: PostgreSQL as the Sole Workflow State Authority

> ### Governance & Baseline Consistency Header (Wave 1 Founder Sign-Off Mirror)
> - **Repository HEAD / Audit Baseline SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (`d029372`, `feat/v4-realignment-stage0-m0`; Wave 1 Final Decision Readiness commit, mirrored after explicit Founder sign-off on `2026-12-10T08:31Z`)
> - **Latest Verified Remote CI SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (GitHub Actions Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984), `app_id: 15368`, `2026-12-10T08:05:22Z–08:13:26Z` = `8m 04s`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Historical Prior CI (Preserved):** `ed51f734e3deffa9101227b8c3d947eb3632d67a` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) (`2026-12-10T04:38:27Z–04:46:26Z`, **9/9 PASS**), `e5c6d27741abe00f91cdba443f6d63aa5614a3f4` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (`2026-12-10T02:16:54Z–02:27:04Z`, **9/9 PASS**), and Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`2026-12-09T16:22:22Z–16:30:19Z`, **9/9 PASS**; identical code/test/migration tree)
> - **External v4.0.0 Archive Anchor (Verified):** ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` (matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231)), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; `23/23` cited archive sources `MANIFEST_MATCH`)
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `GITHUB_ACTIONS_PG16_CI` (disposable PG16 container != `opc_dev` / prod DB; **`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Founder Sign-Off Mirror (`2026-12-10T08:31Z`):** Founder **`zcking2026-cpu`** explicitly approved **`Q-13` Option A** (PostgreSQL as sole workflow state authority for M1–M4; mirrored from [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1); **zero** production code, test, migration (`migrations/0000..0010`), or `opc_dev` modifications; **zero** unauthorized promotion of staged `0011` RLS.
> - **Current Governance Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | Founder sign-off **`21.6% (11/51)`** (Wave 1 `11/11` COMPLETE; Wave 2 `0/12` OPEN; `M1-G01` still `BLOCKED` pending Wave 2 `SEM-DEP-09`) | Remote Branch Protection **`NOT_ACTIVE`** (`2026-12-09T17:31:23Z` 6-endpoint / 4-branch rulesets capture, corroborated `17:54:01Z`; `16:51:51Z` initial 3-branch capture; `2026-12-10T07:25Z` authenticated `list_branches` confirmed `4/4` branches `protected: false`)

---

## 1. Decision Context & Original v4.0.0 Question

- **Decision ID:** **`Q-13`** (aligned to `GAP-13` in `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:23`, `ADR-0011`, `ADR-0016`, and `OPC-OS-v4.0.0-draft/engineering/TRANSACTIONS.md:1-6`)
- **Wave Placement & Priority:** **Wave 1 — Priority 1 (DAG Root Node, in-degree `0`)**; hard M0/M1 admission gate (`M1-G01`, `BLK-F01` in [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)). Unlocks `SEM-DEP-01..08`, `ADR-CORE`, and Wave 2 §6 RLS, and satisfies the `Q-13` prerequisite for Wave 2 `SEM-DEP-09` (which opens for signing only after Wave 2 `Q-07`).
- **Original v4.0.0 Open Question (`OPEN_QUESTIONS.md:23`):**
  > *"Q-13 / GAP-13 | 工作流唯一状态权威 | Temporal 与数据库事务边界未选定；ADR-0011 原型确认取消/租约/预算/恢复一致 | M0"*
- **Original v4.0.0 Design Guidance (`ADR-0016`, `TRANSACTIONS.md:3`):**
  - `ADR-0016` proposes **PostgreSQL as M1's sole business state authority** with per-company `company_guard` row serialization for correctness, debuggability, and atomic budget conservation; Temporal is **not** a business state authority.
  - `TRANSACTIONS.md:3` states: *"采用 PostgreSQL 作为唯一权威业务状态的候选决定（ADR-0016），先模块化单体。Temporal 后续可编排，不能成为第二任务/预算/授权权威。"*

### 1.1 Verified v4.0.0 Archive Source Provenance
- **External Design Archive:** `OPC-OS-v4.0.0-draft-完整设计书.zip` (`sha256: a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347`, matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231))
- **Archive Manifest:** `OPC-OS-v4.0.0-draft/FILE_MANIFEST.json` (`sha256: 924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd`)

| Archive Source File & Verified Lines | Verified File SHA-256 (Extracted from Archive) | Verified Content Anchor |
|---|---|---|
| `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:23` | `e7f6e8e19acb89948b521f93b0cb15f895a2c3565fed71fb92331b53e2af8960` | `Q-13 / GAP-13` M0 gate |
| `OPC-OS-v4.0.0-draft/architecture/ARCHITECTURE_GAPS.md:30` | `0f340232cc7af120d862f3820998d502b40116055f126384f4486bd14f827c87` | `GAP-13` (`P0/软件`) |
| `OPC-OS-v4.0.0-draft/engineering/TRANSACTIONS.md:3,6` | `9746750c8c5cbdf6e0772aec578d87aa93f6f027a7e35b07817abd86c400d38b` | PG sole business state authority, `company_guard FOR UPDATE`, Temporal cannot be second authority |
| `OPC-OS-v4.0.0-draft/architecture/adr/0011.md:7,11,15,19,27` | `e892ec9d02195d7123dba518a29809bcb8b1f7079e9bbe420ac62320351fa494` | Status `Proposed`; candidate stack & Temporal evaluation |
| `OPC-OS-v4.0.0-draft/architecture/adr/0016.md:1-2` | `9fe19130c0ddfbee0018401459e01ff9e57f5bd5b4780d80a8c619cac2f27b4a` | Status `Proposed`; PostgreSQL as M1 sole state authority |

---

## 2. Current PostgreSQL Workflow State Architecture

The entire live OPC OS kernel, runtime, quota/budget engine, approval/action pipeline, and disaster-recovery ledger already run on **PostgreSQL 16** (`pgvector` + `pgcrypto`) as the **sole authoritative workflow state store**, with **zero Temporal SDK, zero secondary workflow engine, and zero external Redis/semaphore authority** anywhere in the repository.

### 2.1 Active Schema & Structural Invariants (`migrations/0000_phase0_meta.sql` .. `migrations/0010_orchestration_clarification_replan.sql`)
Verified programmatically by [`scripts/verify-migrations.mjs`](../../scripts/verify-migrations.mjs) (`11/11` migrations, SHA-256 checksum & idempotency verified in remote CI Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) `migrations` job `29s`, `08:05:25Z–08:05:54Z`; historical `#48473467905` `28s`, `#48455195079` `30s`, `#48348169151` `27s`):
- **129 base tables** in schema `opc` (`128/129` carry `company_id uuid NOT NULL`; only `opc.company` is root) + `public.opc_schema_migrations`.
- **499 foreign keys** in `opc.*`, **100% tenant-anchored** by `company_id`.
- **Immutable business-fact protection:** trigger function `opc.protect_immutable_fact()` enforces append-only immutability on `opc.command_receipt` (`0001:135-138`), `opc.audit_log` (`0001:164-167`), `opc.outbox_event` (`0001:190-193`), `opc.usage_entry` (`0001:809-812`), `opc.external_effect` (`0001:963-966`), and `opc.reconciliation` (`0001:995-998`), while `opc.protect_artifact_version()` (`0001:538-572`) permits only one-way `NULL -> non-NULL` `verification_ref` binding.
- **Database-enforced conservation & SoD constraints:**
  - `opc.envelope` (`0001:254-279`): `CHECK (cap = free + delegated + held + risk + actual)` (`:276`).
  - `opc.step_result` (`0001:615`), `opc.approval` (`0001:882`), `opc.reconciliation` (`0001:986`): DB-level separation-of-duties `CHECK` constraints preventing self-verification/self-approval/self-reconciliation.
  - `opc.lease` (`0001:449,453`): partial unique indexes `uq_lease_active_step` and `uq_lease_active_run` guaranteeing at most one active lease per step and per run.
  - `opc.dispatch_attempt` (`0001:936-938`): partial unique index `uq_dispatch_attempt_in_flight` preventing concurrent duplicate outbound dispatch attempts for an action intent.

### 2.2 Single-Choke-Point `CommandBus` & Canonical Lock Order
Core business commands execute through [`packages/kernel/src/bus.ts`](../../packages/kernel/src/bus.ts) (`CommandBus.execute` `:1609-1720`; `preflightAuthorizeAndCheckReceipt` `:1560-1607`), which opens **one PostgreSQL transaction per command** (`bus.ts:1636`, `withTransaction` in [`packages/kernel/src/db/client.ts:25-52`](../../packages/kernel/src/db/client.ts#L25-L52)), committing that single command's domain state together with its applicable `opc.command_receipt`, `opc.outbox_event`, and `ALLOW` `opc.audit_log` under `company_guard FOR UPDATE`. Outside `CommandBus`, two guarded maintenance write paths — `wakeDueWaits` ([`packages/kernel/src/services/waits.ts:572,578-579`](../../packages/kernel/src/services/waits.ts#L572)) and `promoteQueuedTickets` ([`packages/kernel/src/services/quota-queue.ts:2758,2769-2770`](../../packages/kernel/src/services/quota-queue.ts#L2758)) — also open their own short PostgreSQL transactions under the same `company_guard FOR UPDATE` lock (with `#17 WakeStep` migration onto `CommandBus` tracked in Stage 2 `BLK-E06`):

1. **Per-Company Guard Serialization & Post-Lock Authoritative Clock (`packages/kernel/src/repositories/guard.ts:211-271`):**
   - `lockCompanyGuard` runs `WITH locked AS MATERIALIZED (SELECT ... FROM opc.company_guard WHERE company_id = $1 FOR UPDATE) SELECT locked.*, clock_timestamp() AS db_now FROM locked`, serializing every core write for a company and reading PostgreSQL `clock_timestamp()` strictly **after** lock acquisition (preventing rolling-window and TTL drift under contention, proven in Batch 5.3.1 `m1-budget-and-quota.test.ts` 9/9 PASS).
2. **Authoritative Execution Sequence Inside One Atomic Transaction (`packages/kernel/src/bus.ts:959-1299, 1609-1720`):**
   - `lockCompanyGuard` `FOR UPDATE` (`:979`) → `loadTrustedActor` (`opc.principal` + live non-revoked `opc.grant_record`, `:209-254,982`) → `provider_continuity_plan` `SAFE_STOP`/`READ_ONLY` check (with scoped `isReservationCleanup` exception `:1053-1120`) → `@opc/domain` `evaluateCommandAuthorization` (`:1137`, incl. `isAgentExecutionRevoked` `:278-286`) → `#assertExternalRecoveryAuthorityInTx` DR split-brain `recovery_epoch` / `activeOwnerTargetId` fence (`:809-878,1256`) → RFC 8785 `computeCommandDigest` + `opc.command_receipt` idempotency lookup (`:880-909,937-942,1259-1293`) → domain handler → atomic `INSERT` into `opc.command_receipt` (`:1658-1682`) + `appendOutboxEvent` (`:1684-1693`, incrementing `company_guard.event_seq`) + `appendAuditLog(..., 'ALLOW')` (`:1695-1705`).
3. **Fail-Closed Post-Rollback `DENY` Audit (`packages/kernel/src/bus.ts:339-365,633-767,1301-1552,1726-1763`):**
   - Authorization failures roll back the business transaction and commit a durable `DENY` row in a dedicated short transaction (`AsyncLocalStorage` isolated via `ACTIVE_COMMAND_CAPTURE_ALS` `:413`); audit storage failure raises `DeniedAuditPersistenceError` (HTTP `500`, fail-closed — never silently swallowed).
4. **Canonical Lock Orders Across Kernel Modules:**
   - `tasks.ts`: `company_guard → task → step → (lease / run)` (`claimStep` `:2212-2414`); `company_guard → task → step → run → lease` (`submitStepOutcome` `:3136-3193`, `parkExpiredSetupClaim` `:7121-7140`); `company_guard → task → step → step_result → run` (`verifyStep` `:3831-3947`).
   - `actions.ts`: `company_guard → task → step → run → lease → action_intent → dispatch_attempt` (`:2454-2490`).
   - `quota-queue.ts`: `company_guard → agent_quota_policy → provider_account (ORDER BY id ASC) → provider_limit_rule (ORDER BY id ASC) → (lease →) agent_request_ticket` (`:456-507,1039-1046,2113-2182,2770-2773`).

---

## 3. Task / Run / Step / Lease Persistence & Fencing

Implemented in [`migrations/0001_m1_kernel.sql`](../../migrations/0001_m1_kernel.sql) (`opc.task` `:290`, `opc.step` `:330`, `opc.step_dependency` `:375`, `opc.run` `:390`, `opc.lease` `:425`, `opc.checkpoint` `:574`, `opc.step_result` `:597`) and [`packages/kernel/src/services/tasks.ts`](../../packages/kernel/src/services/tasks.ts):

- **Task & Dependency Persistence:** `createTask` (`:1588-1863`) inserts `DRAFT` task, `READY` steps (`epoch = 0`), and `opc.step_dependency`. `transitionTask` (`:1869-2046`) enforces optimistic CAS (`expectedVersion`) and blocks `VERIFYING -> COMPLETED` unless every active-plan step is `SUCCEEDED` with an independently verified `PASS` `step_result` (`verifier_principal_id <> producer_principal_id`, `:1932-1974`).
- **Lease Claiming & Setup-Failover Isolation (`claimStep`, `:2058-2855`):**
  - Supports `claimMode: 'execution' | 'pre_claim_setup'` (`:232,2067`).
  - Blocks drained principals (`claims_blocked = true` with post-rollback `DENY` audit `:2176-2200`), checks active plan, non-paused task, and all `step_dependency` `SUCCEEDED` (`:2333-2360`).
  - Recovers expired or stop-fenced leases (`:2365-2517`), isolating abandoned `pre_claim_setup` leases with zero execution evidence (`inspectSetupOnlyLeaseEvidenceInTx` `:2420-2473`) so `max_retries = 0` steps route cleanly to `parkExpiredSetupClaim` (`:7029-7427`) without burning retry budget.
  - Atomically increments `opc.step.epoch` (`:2522-2544`), creates/resumes `opc.run` (`:2566-2728`), inserts `opc.lease` carrying `(epoch, stop_epoch, recovery_epoch, expires_at)` (`:2730-2757`), and anchors `opc.wait_anchor` at `guard.eventSeq` (`:2759-2774`).
- **Multi-Epoch Fencing on Step Progress (`submitStepOutcome`, `:2861-3759`):**
  - Discriminated `kind` branches handle `heartbeat` (`:3259-3314`), `checkpoint` (`:3316-3360`, monotonic `opc.checkpoint.seq_no`), `register_wait` (`:3362-3441`), `submit_result` (`:3443-3581`, inserts `PENDING` `opc.step_result`, releases lease, moves step `RUNNING -> VERIFYING` — never directly `SUCCEEDED`), and `request_clarification` (`:3583-3755`).
  - Every branch verifies (`:3042-3107,3204-3239`): `lease.active && !lease.revoked && expires_at > clock_timestamp()`, `lease.worker_principal_id === actor`, `lease.epoch === fencingEpoch && step.epoch === fencingEpoch`, `lease.stop_epoch === guard.stopEpoch`, `lease.recovery_epoch === guard.recoveryEpoch`, and active `canary_worker_epoch` (`:590,3225-3239`). Resurrected stale workers fail closed with `FENCING_EPOCH_STALE`.
- **Independent Verification (`verifyStep`, `:3766-4082`):** Enforces `not_producer` SoD (`:3793-3818,3905-3910`), transitions `VERIFYING -> SUCCEEDED | RETRY_READY | FAILED`, and binds `opc.artifact_version.verification_ref` on `PASS` (`:3980-3987`).

---

## 4. Event, Wait & Disaster-Recovery Mechanisms

- **Outbox & Cursor-Based Event Streaming ([`packages/kernel/src/services/events.ts`](../../packages/kernel/src/services/events.ts)):**
  - Each new committed command execution that emits domain events appends strictly monotonic per-company `opc.outbox_event` rows (`UNIQUE(company_id, stream_sequence)` via `company_guard.event_seq`) in the **same transaction** as that command's state mutation; idempotent replays return their recorded receipt before running the handler or emitting duplicate events (`packages/kernel/src/bus.ts:1645,1684`, verified by `FT-09` at `tests/integration/ft-01-to-09-fault-matrix.test.ts:1957`).
  - `configureEventSubscription` (`:205-399`), `readEvents` (`:447-597`, direct secret redaction via `sanitizeEventPayloadForPublicView` at `:579`), and `ackEvents` (`:612-736`, monotonic CAS) deliver at-least-once cursor-resumed consumption without external brokers.
  - *(Honest dead-table note: `opc.inbox_receipt` at `0001:195` currently has `0` runtime callers; tracked for M1/M2 disposition.)*
- **Wake-Before-Wait Safe Persistence ([`packages/kernel/src/services/waits.ts`](../../packages/kernel/src/services/waits.ts)):**
  - `registerWaitInsideTx` (`:303-563`) verifies `opc.wait_anchor`, releases the execution lease, parks the step `WAITING` in `opc.wait_registration` (`0001:477`), and atomically scans `opc.outbox_event` (`stream_sequence > anchor_sequence`) plus `action_intent`/`approval` races (`:425-546`) so events arriving between claim and wait registration never strand a step.
  - `wakeDueWaits` (`:572-796`) locks `company_guard FOR UPDATE` (`:579`) and freezes with `0` wakes whenever `guard.stopped` (`:580-588`) or `opc.provider_continuity_plan.degradation_tier IN ('SAFE_STOP', 'READ_ONLY')` (`:590-614`).
- **Cryptographic Backup, External Epoch Fence & DR Drills ([`packages/operations/src/replay-and-recovery.ts`](../../packages/operations/src/replay-and-recovery.ts)):**
  - `FileExternalEpochAnchor` (`:943-1629`): out-of-band SHA-256-verified JSON envelope outside PostgreSQL (atomic `temp -> fsync -> rename`), enforcing monotonic `recovery_epoch` and `activeOwnerTargetId` inside `CommandBus` (`bus.ts:809-878,1256`). *(Single-host local FS today; cross-host anchor deferred to pre-Prod `Q-14`.)*
  - `createVerifiedBackupSnapshot` (`:3462-3969`, `REPEATABLE READ`, verifies every artifact/media blob SHA-256), `executeDisasterRecoveryDrill` (`:3975-5644`, marks `fenced_source_permanently = true` on persistent failover `REARM_CANDIDATE`, fails closed `KEEP_STOPPED` when anchor/target missing), and `restoreFromBackupBundle` (`:5655-6575`, write-ahead epoch advance + post-backup revocation replay).

---

## 5. Multi-Instance Execution Evidence & Existing Scheduler Integration

- **Dual-Lane Non-Blocking Background Runtime ([`apps/server/src/background-runtime.ts`](../../apps/server/src/background-runtime.ts)):**
  - `tickHousekeeping()` (`:2767`) and `tickSteps()` (`:2780`) run concurrently with independent in-flight guards and isolated lane error handling (`#handleTimerLaneError` `:2735`).
  - **Housekeeping lane (`#executeHousekeepingTick` `:3437-3560+`):** cleans orphan `HELD` reservations (`:3459`), runs `#recoverExpiredSetupClaims` (`:3322-3435,3463` → `parkExpiredSetupClaim`) strictly before `wakeDueWaits` (`:3468-3489`), promotes fair queued gateway tickets (`promoteQueuedTickets` `:3492-3527`), dispatches outbox webhooks (`:3530-3560+`), and runs `@opc/org` mailbox/handoff TTL sweeps (`:3178,3229`).
  - **Step execution lane & multi-tenant fairness:** keyset-paginated read-only fair CTE (`:4414-4594`) ranks by `fair_rank_num = active_running + ROW_NUMBER() OVER (PARTITION BY company_id ...)` ASC + `tenant_last_serviced_us` ASC with uncapped `bigint` anti-starvation aging (`:2156-2171,4431-4433`), dispatched to bounded concurrent workers (`runWorker` `:4607-4660`).
  - **No `SKIP LOCKED` shortcut (`0` occurrences):** candidate discovery is strictly read-only; multi-instance mutual exclusion is enforced authoritatively inside PostgreSQL by `CommandBus` (`company_guard FOR UPDATE` + `task -> step -> lease FOR UPDATE` + `uq_lease_active_step`), cleanly resolving races via `RESOURCE_BUSY` / `CONFLICT_CAS`.
- **Verified Automated PG16 Evidence (100% Green in Latest Verified Remote CI Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) [`d029372`, 9/9 PASS]; Historical [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) [`ed51f73`], [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) [`e5c6d27`] & [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) [`0c34c9f`]):**

| Test Suite | Scope Verified Against Real PG16 | Passing Tests |
|---|---|---:|
| [`tests/integration/batch5-multi-instance-fairness.test.ts`](../../tests/integration/batch5-multi-instance-fairness.test.ts) | Multi-instance claim races, epoch-1/epoch-2 `FENCING_EPOCH_STALE`, Stop/revocation, zero duplicate budget holds, multi-tenant fairness & uncapped aging, graceful drain, `pre_claim_setup` / `parkExpiredSetupClaim` failover | **34 / 34 PASS** |
| [`tests/integration/ft-01-to-09-fault-matrix.test.ts`](../../tests/integration/ft-01-to-09-fault-matrix.test.ts) | `FT-01`..`FT-09`: last-dollar race, stale worker reject, lost-receipt `UNKNOWN` reconcile, non-idempotent no-resend, crash boundary, `params_hash` + `max_executions=1`, revocation vs `UNKNOWN`, wait slot release, idempotent replay + cursor-resumed outbox | **9 / 9 PASS** |
| [`tests/integration/m1-budget-and-quota.test.ts`](../../tests/integration/m1-budget-and-quota.test.ts) | Budget conservation races, truthful `net_overspend` freeze, 5-agent/3-slot queue, post-stop `SettleUsage`, Batch 5.3.1 post-lock `clock_timestamp()` RPM/TPM rolling-window conservation | **9 / 9 PASS** |
| [`tests/integration/orchestration-e2e.test.ts`](../../tests/integration/orchestration-e2e.test.ts) | Full task/step/harness orchestration, L5/L6 context, clarification/replan, live DB manifest guard | **26 / 26 PASS** |
| [`tests/integration/m1-tasks-leases-waits.test.ts`](../../tests/integration/m1-tasks-leases-waits.test.ts) + [`m1-actions-and-stop.test.ts`](../../tests/integration/m1-actions-and-stop.test.ts) + [`m1-governance-and-bootstrap.test.ts`](../../tests/integration/m1-governance-and-bootstrap.test.ts) | Core M1 kernel state transitions, wake-before-wait (`SM-02`), lease epochs (`SM-03`), `StopCompany` vs `CommitAction` races, bootstrap fail-closed | **17 / 17 PASS** (`6+6+5`) |
| [`tests/integration/m4-replay-and-recovery.test.ts`](../../tests/integration/m4-replay-and-recovery.test.ts) + [`batch5-rls-migration-readiness.test.ts`](../../tests/integration/batch5-rls-migration-readiness.test.ts) + [`m0-rls-isolation-prototype.test.ts`](../../tests/integration/m0-rls-isolation-prototype.test.ts) | Cryptographic backup/restore, `FileExternalEpochAnchor` DR drills, staged 129-table non-superuser `0011` RLS + `opc_recovery` DR & rollback parity (disposable PG16 != `opc_dev`) | **17 / 17 PASS** (`5+11+1`) |
| [`tests/integration/batch5-deny-audit-security.test.ts`](../../tests/integration/batch5-deny-audit-security.test.ts) + [`packages/kernel/test/bus-denied-audit.test.ts`](../../packages/kernel/test/bus-denied-audit.test.ts) | Post-rollback `DENY` audit concurrency, nested ALS isolation, fail-closed `DeniedAuditPersistenceError` HTTP `500` (Tests A–H) | **16 / 16 PASS** (`8+8`) |
| Full CI Regression (`Run #48501338984` [`d029372`]; historical `#48473467905` [`ed51f73`], `#48455195079` [`e5c6d27`] & `#48348169151` [`0c34c9f`]) | All **61/61** PG16 integration suites + `unit` (`37/487`) + `migrations` (`11/11`) + `docker-sandbox` + `e2e` + `ui-e2e` (`20/20`) | **9 / 9 Jobs PASS** |

---

## 6. Consequences of Introducing Temporal as a Second State Authority

Introducing Temporal as a second workflow state authority during M1–M4 would directly violate core OPC OS architectural invariants and create severe engineering, security, and operational damage:

1. **Split-Brain State Authority (Breaks Per-Command ACID Atomicity & Single-Database Consistency):**
   - Each individual command (`claimStep`, `reserveBudget`, `approveAction`, `commitAction`, `settleUsage`) runs in **its own PostgreSQL ACID transaction** under `company_guard FOR UPDATE` (`packages/kernel/src/bus.ts:1636`), committing that command's state transition together with its applicable `opc.command_receipt`, `opc.outbox_event`, and `ALLOW` `opc.audit_log`, while maintenance paths `wakeDueWaits` (`waits.ts:578`) and `promoteQueuedTickets` (`quota-queue.ts:2769`) use the same `company_guard FOR UPDATE` transaction boundary.
   - Across multi-step workflow execution, `apps/server/src/background-runtime.ts` invokes separate sequential commands (`claimStep` `:5882`, `reserveBudget` `:6126`, `settleUsage` `:6358`), and cross-command workflow consistency is maintained inside the single PostgreSQL database via persisted state, multi-epoch fencing (`step.epoch`, `stop_epoch`, `recovery_epoch`), idempotency receipts (`opc.command_receipt`), and guarded recovery/cleanup sweeps (`#recoverExpiredSetupClaims` / `parkExpiredSetupClaim`, orphan `HELD` reservation cleanup, `wakeDueWaits`).
   - By contrast, Temporal persists workflow state in its own event-history database outside PostgreSQL, creating a **dual-store** boundary where a crash between a PostgreSQL command commit and Temporal recording the Activity outcome splits state across two independent databases — re-introducing ghost-reservation, duplicate-dispatch, and stale-lease hazards that single-database fencing and recovery currently prevent (`FT-01`–`FT-09`).
2. **Synchronous Emergency Stop & DR Epoch Fencing Breakdown:**
   - `StopCompany` updates `company_guard.stop_epoch` synchronously in one guarded PG transaction (`packages/kernel/src/services/governance.ts:1205`), immediately fencing subsequent claims, heartbeats, waits, and action commits; `executeDisasterRecoveryDrill` enforces `recovery_epoch` across ordered phases — fencing the source (`packages/operations/src/replay-and-recovery.ts:4140`), advancing the external `FileExternalEpochAnchor` (`:4683`), restoring the target in a separate transaction (`:4996`), and finalizing the source (`:5401`).
   - With Temporal holding workflow timers/signals/retries independently, stopping or failing over a company would require asynchronous cross-system cancellation and dual-store backup synchronization (PG snapshot + Temporal history/visibility cluster), creating split-brain resurrection windows on DR restore (`ADR-0012` / `Q-14`).
3. **Massive Rework & Invalidation of Existing Verified Assets:**
   - Re-architecting around Temporal would force a rewrite of `packages/kernel/src/{bus,services/tasks,services/waits,services/quota-queue}.ts`, `apps/server/src/background-runtime.ts`, and large portions of the **61/61** PG16 integration suites (including 34 multi-instance fairness tests and `FT-01`–`FT-09`), violating OPC OS's strict anti-duplication rule (no second Scheduler or Task Engine) while delaying M1 by months with zero proven throughput bottleneck yet (`Q-08` load targets are not even set).
4. **Operational & Compliance Footprint Overhead:**
   - Adds Temporal Server, History/Matching/Worker services, separate persistence/visibility schemas, versioned workflow replay determinism hazards (non-deterministic code edits break in-flight Temporal replays), and multi-tenant isolation engineering across a second datastore — duplicating the §6 RLS security boundary.
5. **Preserved Future Escape Hatch (Zero Lock-In):**
   - Confirming PostgreSQL as the **sole workflow state authority** for M1–M4 does **not** permanently ban external orchestration after M4 if empirical load benchmarks (`Q-08`) ever prove per-company `company_guard` contention requires horizontal offload — per `ADR-0016` and `TRANSACTIONS.md:3`, any future orchestrator could only act as a stateless/derived dispatch trigger calling idempotent `CommandBus` endpoints and could **never** become a second authoritative writer of task, budget, lease, or authorization state.

---

## 7. Honest Limitations & Known Follow-Ups (Zero Concealment)

Ratifying `Q-13 = PostgreSQL Sole State Authority` does **not** claim production completion; the following PG-side items remain tracked transparently:
- **Live `opc_dev` RLS still `0/129` (`RISK-01`):** Staged `0011` candidate passed `12/12` in disposable PG16 containers, but live `opc_dev` remains superuser `opc` pending Founder's Wave 2 §6 Plan A vs B decision ([RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)).
- **No load/p99 contention benchmark yet (`FD-09`/`Q-08`):** Per-company `company_guard FOR UPDATE` (including read-only `QueryAuthorizedView`) is correctness-first and has not yet been stress-benchmarked at production concurrency.
- **Tracked kernel follow-ups (Stage 2/3):** `#17 WakeStep` migration onto `CommandBus` (`BLK-E06`), `replanTask` convergence onto `lca-router.ts` (`GAP-CODE-06`), `opc.inbox_receipt` dead-table disposition, `onDeniedAuditFailure` production alerting wiring (`BLK-E07`), independent periodic execution-lease reaper (`RUN-02`), and pre-Prod cross-host external `recovery_epoch` anchor (`Q-14`).

---

## 8. Engineering Recommendation & Exact Decision Requested from Founder

- **Engineering Recommendation:** **APPROVE Option A — Confirm PostgreSQL as the sole workflow state authority for M1–M4** (do **not** introduce Temporal as a second state authority; preserve the `ADR-0016` / `TRANSACTIONS.md` rule that any post-M4 orchestrator may only trigger idempotent `CommandBus` commands and never hold competing workflow/budget/auth state).
- **Exact Decision Requested from Founder** *(authoritative checkbox lives in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 `Q-13` and mirrored in [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1)*:

| Selection | Option | Formal Effect |
|---|---|---|
| `[x]` | **Option A (Recommended): Confirm PostgreSQL as the sole workflow state authority (M1–M4; no Temporal second state authority)** | Closes `Q-13` / `GAP-13`; unblocks Wave 1 `SEM-DEP-01..08`, `ADR-CORE` (`ADR-0011`/`ADR-0016`), and Wave 2 §6 RLS decision with zero kernel rewrite. |
| `[ ]` | **Option B (Alternative): Mandate Temporal / dual-engine workflow state evaluation before M1** | Keeps `Q-13` and `M1-G01` `BLOCKED`; freezes M1 entry pending a new dual-store architecture ADR, split-brain DR proof, and kernel/scheduler redesign. |

- **Founder Signature:** `zcking2026-cpu` *(mirrored from [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1)* | **Date (UTC):** `2026-12-10` | **Decision Notes:** `Approved Option A via explicit Founder Method A chat instruction ("没问题" -> "按A来", 2026-12-10T08:31Z)`
