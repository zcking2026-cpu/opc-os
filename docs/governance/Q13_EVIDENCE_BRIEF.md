# OPC OS — Q-13 Evidence Brief: PostgreSQL as the Sole Workflow State Authority

> ### Governance & Baseline Consistency Header (Wave 1 Founder Sign-Off Mirror + Q-13 Formalization Sync)
> - **Verified Pre-Formalization Baseline SHA:** `448acd882204df3bcd516f614f8df94e4c185716` (`448acd8`, `feat/v4-realignment-stage0-m0`, Phase 2.1 `Q-04` Path 2 commit; verified pre-formalization remote CI Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) completed `2026-12-11T06:44:06Z` **before** this `10:41:28Z` docs-only `Q-13` formalization layered on top of `448acd8`, pending post-push CI)
> - **Latest Verified Remote CI SHA:** `448acd882204df3bcd516f614f8df94e4c185716` (GitHub Actions Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396), `app_id: 15368`, UTC `2026-12-11T06:36:45Z–06:44:06Z`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Historical Prior CI (Preserved):** `d0708d4925ba6457a24fa105f7e4b40ce9657f93` Run [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) (`2026-12-11T03:05:41Z–03:12:07Z`, **9/9 PASS**; `unit` `39/555`, `docker-sandbox` `4/97` incl. `sandbox-and-probes` `69/69`), `17d787d` Run [`#48604707357`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48604707357) (`2026-12-10T17:29:08Z–17:37:01Z`, **9/9 PASS**), `d029372` Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) (`2026-12-10T08:05:22Z–08:13:26Z`, **9/9 PASS**), `ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) (`2026-12-10T04:38:27Z–04:46:26Z`, **9/9 PASS**), `e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (`2026-12-10T02:16:54Z–02:27:04Z`, **9/9 PASS**), and Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`2026-12-09T16:22:22Z–16:30:19Z`, **9/9 PASS**)
> - **External v4.0.0 Archive Anchor (Verified):** ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` (matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231)), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; `23/23` cited archive sources `MANIFEST_MATCH`)
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `GITHUB_ACTIONS_PG16_CI` (disposable PG16 container != `opc_dev` / prod DB; **`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Formal `Q-13` Decision & Provenance (`2026-12-11` Formalization + `2026-12-10T08:31Z` Prior Wave 1 Record):** **`Q-13` = `APPROVED` (`Option A`, Scope: `M1–M4`, Supplementary Founder Instructions: `None`)** — PostgreSQL shall remain the sole authoritative persistent workflow business-state store throughout `M1–M4`. Formally recorded in **[`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)** and authoritative in-repo **`ADR-0016`** record **[`CORE_ADR_DECISION_MATRIX.md` §3.3](./CORE_ADR_DECISION_MATRIX.md)** (zero `*0016*` path exists in repo; upstream `0016.md` stays untouched in external archive) following explicit Founder approval in the **ChatGPT conversation** (`2026-12-11`; session formalization submission timestamp `2026-12-11T10:41:28Z` UTC / `18:41:28+08:00`, transcript step `17391`; external ChatGPT message timestamp not separately exported), recorded separately from the earlier Wave 1 confirmation (`2026-12-10T08:31Z` on `4fa896c`, `"没问题"` → `"按A来"`, [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1). **Non-Fabrication Attestation:** no cryptographic PGP/SSH signature, no automated GitHub OAuth identity verification, and no exported external ChatGPT platform timestamp exist for this decision; zero production code, test, migration (`migrations/0000..0010`), `docs/adr/`, or `opc_dev` modifications; zero unauthorized promotion of staged `0011` RLS.
> - **Current Governance Status (`448acd8`):** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | **`REAL_PRODUCTION_BUSINESS = 0`** | `opc_dev` untouched (`0/129` RLS) | `FOUNDER_DECISIONS.md` §§1–7 remains **`29 [x] / 22 [ ] = 51`** (`29/50 = 58.0%` actionable = `100%` Bucket 1; Waves 1–3 signed `2026-12-10`, plus `THREAT_MODEL.md` §9.2 `2026-12-10T17:56Z` & `Q-04` Path 2 `2026-12-11T05:53Z`) | Gate Matrix: **`6/10` CLOSED** (`M1-G01`, `M1-G02` Stage 1 [`BLK-E02`], `M1-G03`, `M1-G05` [`BLK-E03`], `M1-G06` [`BLK-E04` Path 2], `M1-G09`), **`1/10` admission cleared** (`M1-G04`: `RLS-PLAN-A`, live `BLK-E05` M1 Hardening), **`1/10` conditional `PARTIAL`** (`M1-G10` fail-closed), **`2/10` hard blockers `BLOCKED`** (`M1-G07` human Founder/Legal `BLK-C01` `verified_whitelist_count = 0`, `M1-G08` Repo Admin Branch Protection `NOT_ACTIVE`)

---

## 1. Decision Context & Original v4.0.0 Question

- **Decision ID:** **`Q-13`** (aligned to `GAP-13` in `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:23`, `ADR-0011`, `ADR-0016`, and `OPC-OS-v4.0.0-draft/engineering/TRANSACTIONS.md:1-6`)
- **Wave Placement & Priority:** **Wave 1 — Priority 1 (DAG Root Node, in-degree `0`)**; hard M0/M1 admission gate (`M1-G01`, `BLK-F01` in [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)). Unlocks `SEM-DEP-01..08`, `ADR-CORE`, and Wave 2 §6 RLS, and satisfies the `Q-13` prerequisite for Wave 2 `SEM-DEP-09` (which opens for signing only after Wave 2 `Q-07`).
- **Original v4.0.0 Open Question (`OPEN_QUESTIONS.md:23`):**
  > *"Q-13 / GAP-13 | 工作流唯一状态权威 | Temporal 与数据库事务边界未选定；ADR-0011 原型确认取消/租约/预算/恢复一致 | M0"*
- **Original v4.0.0 Design Guidance (`ADR-0016`, `TRANSACTIONS.md:3`) & Formalized `M1–M4` Clauses ([`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md) §2, [`CORE_ADR_DECISION_MATRIX.md`](./CORE_ADR_DECISION_MATRIX.md) §3.3):**
  - `ADR-0016` (authoritative in-repo record at [`CORE_ADR_DECISION_MATRIX.md` §3.3](./CORE_ADR_DECISION_MATRIX.md); zero `*0016*` file exists in `d:\Project\OPC` — `docs/adr/` contains only `ADR-0044-api-authorization-and-route-mapping.md`, and upstream draft `0016.md` lives read-only in the external ZIP archive) codifies **4 mandatory `M1–M4` clauses**: (1) **PostgreSQL is the sole workflow business-state authority** throughout `M1–M4`; (2) **Temporal is NOT a second task, budget, or authorization authority**; (3) **Any external orchestration must invoke authorized, idempotent OPC OS commands** (`CommandBus`); (4) **Any future Temporal integration requires a separate ADR and explicit Founder approval**.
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
Verified programmatically by [`scripts/verify-migrations.mjs`](../../scripts/verify-migrations.mjs) (`11/11` migrations, SHA-256 checksum & idempotency verified in latest remote CI Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) on `448acd8` [**9/9 PASS**]; historical `d0708d4` `#48703203354`, `17d787d` `#48604707357`, `d029372` `#48501338984` `29s`, `#48473467905` `28s`, `#48455195079` `30s`, `#48348169151` `27s`):
- **129 base tables** in schema `opc` (`128/129` carry `company_id uuid NOT NULL`; only `opc.company` is root) + `public.opc_schema_migrations`.
- **499 foreign keys** in `opc.*`, **100% tenant-anchored** by `company_id`.
- **Immutable business-fact protection:** trigger function `opc.protect_immutable_fact()` enforces append-only immutability on `opc.command_receipt` (`0001:135-138`), `opc.audit_log` (`0001:164-167`), `opc.outbox_event` (`0001:190-193`), `opc.usage_entry` (`0001:809-812`), `opc.external_effect` (`0001:963-966`), and `opc.reconciliation` (`0001:995-998`), while `opc.protect_artifact_version()` (`0001:538-572`) permits only one-way `NULL -> non-NULL` `verification_ref` binding.
- **Database-enforced conservation & SoD constraints:**
  - `opc.envelope` (`0001:254-279`): `CHECK (cap = free + delegated + held + risk + actual)` (`:276`).
  - `opc.step_result` (`0001:615`), `opc.approval` (`0001:882`), `opc.reconciliation` (`0001:986`): DB-level separation-of-duties `CHECK` constraints preventing self-verification/self-approval/self-reconciliation.
  - `opc.lease` (`0001:449,453`): partial unique indexes `uq_lease_active_step` and `uq_lease_active_run` guaranteeing at most one active lease per step and per run.
  - `opc.dispatch_attempt` (`0001:936-938`): partial unique index `uq_dispatch_attempt_in_flight` preventing concurrent duplicate outbound dispatch attempts for an action intent.

### 2.2 Single-Choke-Point `CommandBus` & Canonical Lock Order
Core business commands execute through [`packages/kernel/src/bus.ts`](../../packages/kernel/src/bus.ts) (`CommandBus` `:771-1764`; `CommandBus.execute` `:1609-1720`; `preflightAuthorizeAndCheckReceipt` `:1560-1607`), which opens **one PostgreSQL transaction per command** (`bus.ts:1636`, `withTransaction` in [`packages/kernel/src/db/client.ts:25-52`](../../packages/kernel/src/db/client.ts#L25-L52)), committing that single command's domain state together with its applicable `opc.command_receipt`, `opc.outbox_event`, and `ALLOW` `opc.audit_log` under `company_guard FOR UPDATE`. Outside `CommandBus`, two guarded maintenance write paths — **`wakeDueWaits`** ([`packages/kernel/src/services/waits.ts:572,578-579`](../../packages/kernel/src/services/waits.ts#L572), invoked by [`apps/server/src/background-runtime.ts:3480`](../../apps/server/src/background-runtime.ts#L3480); honors `guard.stopped` and `provider_continuity_plan` `SAFE_STOP`/`READ_ONLY`; `#17 WakeStep` migration onto `CommandBus` tracked in Stage 2 `BLK-E06`) and **`promoteQueuedTickets`** ([`packages/kernel/src/services/quota-queue.ts:2758,2769-2770`](../../packages/kernel/src/services/quota-queue.ts#L2758), invoked by [`apps/server/src/background-runtime.ts:3492-3527`](../../apps/server/src/background-runtime.ts#L3492-L3527)) — also open their own short PostgreSQL transactions under the same `company_guard FOR UPDATE` lock (explicitly disclosing that not every DB write traverses `CommandBus`):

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

### 2.3 Complete Authoritative Boundary Inventory (13 PostgreSQL Domains & 6 Preserved Mechanisms)

Aligned verbatim with [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md) §3:
- **13 PostgreSQL-Authoritative Business-State Domains (`migrations/0001..0010`):**
  1. **`Task`**: `opc.task` (`0001:290`), `opc.plan_version` (`0002:259`)
  2. **`Run`**: `opc.run` (`0001:390`)
  3. **`Step`**: `opc.step` (`0001:330`), `opc.step_dependency` (`0001:375`), `opc.step_result` (`0001:597`)
  4. **`Lease`**: `opc.lease` (`0001:425`), `uq_lease_active_step` (`:449`), `uq_lease_active_run` (`:453`)
  5. **`Fencing`**: `opc.company_guard` `stop_epoch`/`recovery_epoch` (`0001:21-28`, `0008:53-84`), `opc.step.epoch`, `opc.lease` `(epoch, stop_epoch, recovery_epoch)`
  6. **`Workflow Events`**: `opc.outbox_event` (`0001:169`), `opc.company_guard.event_seq`, `opc.event_subscription` (`0001:214`)
  7. **`Budget`**: `opc.budget_account` (`0001:239`), `opc.envelope` (`0001:254`, `CHECK (cap = free + delegated + held + risk + actual)` `:276`), `opc.reservation` (`0001:752`), `opc.usage_entry` (`0001:779`)
  8. **`Quota`**: `opc.agent_quota_policy` (`0001:632`), `opc.provider_account` (`0001:643`), `opc.provider_limit_rule` (`0001:658`), `opc.agent_request_ticket` (`0001:681`), `opc.provider_ticket_binding` (`0001:732`)
  9. **`Action`**: `opc.action_intent` (`0001:818`), `opc.dispatch_attempt` (`0001:891`, `uq_dispatch_attempt_in_flight` `:936-938`), `opc.external_effect` (`0001:943`), `opc.reconciliation` (`0001:968`)
  10. **`Approval`**: `opc.approval` (`0001:862`, DB SoD `CHECK` `:882`)
  11. **`Checkpoint`**: `opc.checkpoint` (`0001:574`, monotonic `seq_no`)
  12. **`Wait`**: `opc.wait_anchor` (`0001:461`), `opc.wait_registration` (`0001:477`)
  13. **`Recovery business state`**: `opc.backup_snapshot` (`0004:686`), `opc.recovery_drill` (`0004:711`, `0008:86-129`), `opc.company_guard` failover/fencing columns (`0008:53-84`), paired with out-of-band `FileExternalEpochAnchor` (`replay-and-recovery.ts:943-1629`)
- **6 Preserved Core Mechanisms:**
  1. **`CommandBus`**: [`packages/kernel/src/bus.ts:771-1764`](../../packages/kernel/src/bus.ts#L771-L1764)
  2. **`company_guard`**: [`packages/kernel/src/repositories/guard.ts:211-271`](../../packages/kernel/src/repositories/guard.ts#L211-L271) (`FOR UPDATE` + post-lock `clock_timestamp()`)
  3. **`Outbox`**: [`packages/kernel/src/repositories/guard.ts:274-315`](../../packages/kernel/src/repositories/guard.ts#L274-L315), [`packages/kernel/src/services/events.ts`](../../packages/kernel/src/services/events.ts)
  4. **`Idempotency`**: `opc.command_receipt` (`0001:118`), RFC 8785 digest in [`packages/kernel/src/bus.ts:880-909,1259-1293,1658-1682`](../../packages/kernel/src/bus.ts#L880-L909)
  5. **`Reconciliation`**: [`packages/kernel/src/services/actions.ts`](../../packages/kernel/src/services/actions.ts), [`packages/kernel/src/services/quota-queue.ts:2404-2625`](../../packages/kernel/src/services/quota-queue.ts#L2404-L2625), `ReconcileFact`
  6. **`Recovery`**: [`packages/operations/src/replay-and-recovery.ts:943-6575`](../../packages/operations/src/replay-and-recovery.ts#L943-L6575), `CommandBus.#assertExternalRecoveryAuthorityInTx` (`bus.ts:809-878,1256`)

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
- **Verified Automated PG16 Evidence (100% Green in Latest Verified Remote CI Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) [`448acd8`, 9/9 PASS]; Historical [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) [`d0708d4`: `unit` `39/555`, `docker-sandbox` `4/97` incl. `sandbox-and-probes` `69/69`], [`#48604707357`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48604707357) [`17d787d`], [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) [`d029372`], [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) [`ed51f73`], [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) [`e5c6d27`] & [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) [`0c34c9f`]):**

| Test Suite | Scope Verified Against Real PG16 | Passing Tests |
|---|---|---:|
| [`tests/integration/batch5-multi-instance-fairness.test.ts`](../../tests/integration/batch5-multi-instance-fairness.test.ts) | Multi-instance claim races, epoch-1/epoch-2 `FENCING_EPOCH_STALE`, Stop/revocation, zero duplicate budget holds, multi-tenant fairness & uncapped aging, graceful drain, `pre_claim_setup` / `parkExpiredSetupClaim` failover | **34 / 34 PASS** |
| [`tests/integration/ft-01-to-09-fault-matrix.test.ts`](../../tests/integration/ft-01-to-09-fault-matrix.test.ts) | `FT-01`..`FT-09`: last-dollar race, stale worker reject, lost-receipt `UNKNOWN` reconcile, non-idempotent no-resend, crash boundary, `params_hash` + `max_executions=1`, revocation vs `UNKNOWN`, wait slot release, idempotent replay + cursor-resumed outbox | **9 / 9 PASS** |
| [`tests/integration/m1-budget-and-quota.test.ts`](../../tests/integration/m1-budget-and-quota.test.ts) | Budget conservation races, truthful `net_overspend` freeze, 5-agent/3-slot queue, post-stop `SettleUsage`, Batch 5.3.1 post-lock `clock_timestamp()` RPM/TPM rolling-window conservation | **9 / 9 PASS** |
| [`tests/integration/orchestration-e2e.test.ts`](../../tests/integration/orchestration-e2e.test.ts) | Full task/step/harness orchestration, L5/L6 context, clarification/replan, live DB manifest guard | **26 / 26 PASS** |
| [`tests/integration/m1-tasks-leases-waits.test.ts`](../../tests/integration/m1-tasks-leases-waits.test.ts) + [`m1-actions-and-stop.test.ts`](../../tests/integration/m1-actions-and-stop.test.ts) + [`m1-governance-and-bootstrap.test.ts`](../../tests/integration/m1-governance-and-bootstrap.test.ts) | Core M1 kernel state transitions, wake-before-wait (`SM-02`), lease epochs (`SM-03`), `StopCompany` vs `CommitAction` races, bootstrap fail-closed | **17 / 17 PASS** (`6+6+5`) |
| [`tests/integration/m4-replay-and-recovery.test.ts`](../../tests/integration/m4-replay-and-recovery.test.ts) + [`batch5-rls-migration-readiness.test.ts`](../../tests/integration/batch5-rls-migration-readiness.test.ts) + [`m0-rls-isolation-prototype.test.ts`](../../tests/integration/m0-rls-isolation-prototype.test.ts) | Cryptographic backup/restore, `FileExternalEpochAnchor` DR drills, staged 129-table non-superuser `0011` RLS + `opc_recovery` DR & rollback parity (disposable PG16 != `opc_dev`) | **17 / 17 PASS** (`5+11+1`) |
| [`tests/integration/batch5-deny-audit-security.test.ts`](../../tests/integration/batch5-deny-audit-security.test.ts) + [`packages/kernel/test/bus-denied-audit.test.ts`](../../packages/kernel/test/bus-denied-audit.test.ts) | Post-rollback `DENY` audit concurrency, nested ALS isolation, fail-closed `DeniedAuditPersistenceError` HTTP `500` | **17 / 17 PASS** (`9+8`) |
| Full CI Regression (Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) [`448acd8`]; historical `#48703203354` [`d0708d4`], `#48604707357` [`17d787d`], `#48501338984` [`d029372`], `#48473467905` [`ed51f73`], `#48455195079` [`e5c6d27`] & `#48348169151` [`0c34c9f`]) | All **61/61** PG16 integration suites + `unit` (`39/555`) + `migrations` (`11/11`) + `docker-sandbox` (`4/97` incl. `sandbox-and-probes` `69/69`) + `e2e` + `ui-e2e` (`20/20`) | **9 / 9 Jobs PASS** |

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

## 7. Preserved Engineering Risk Register, Honest Limitations & Out-of-Scope Boundaries

Ratifying `Q-13 = PostgreSQL Sole State Authority` (`M1–M4`) does **not** claim production completion. All **6 preserved engineering risks** (mirrored in [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md) §4 & [`CORE_ADR_DECISION_MATRIX.md`](./CORE_ADR_DECISION_MATRIX.md) §3.3) remain tracked transparently:

| # | Preserved Engineering Risk | Verified Reality & Gate Anchor |
|---:|---|---|
| 1 | **`company_guard` contention** | Per-company `company_guard FOR UPDATE` (including read-only `QueryAuthorizedView`) is correctness-first and unbenchmarked under production concurrency (**`Q-08` / `FD-09`**). |
| 2 | **Long transaction duration** | Keep model, tool, and outbound network or sandbox calls strictly outside business DB transactions (enforced via 3-phase `Admit -> Handoff -> Observe`), while explicitly preserving the current in-transaction local recovery-authority read (`CommandBus.#assertExternalRecoveryAuthorityInTx` at [`packages/kernel/src/bus.ts:832`](../../packages/kernel/src/bus.ts#L832), local `FileExternalEpochAnchor` per [`docs/security/THREAT_MODEL.md:150`](../security/THREAT_MODEL.md#L150)). |
| 3 | **PostgreSQL availability** | Single-DB primary availability and production HA / RTO / RPO targets remain gated under **`Q-08` / `Q-14`**. |
| 4 | **Outbox delivery semantics** | `opc.outbox_event` uses at-least-once cursor-resumed consumption requiring idempotent consumers; dead table `opc.inbox_receipt` (`0001:195`) has `0` runtime callers. |
| 5 | **External action `UNKNOWN` reconciliation** | External services retain independent real-world facts requiring verification via `ReconcileFact`; production `actionAdapter` remains disabled under §7 / `M1-G10` (`blockUnconfiguredOutboundDispatch: true`), and **`Q-05`** remains M1-phase open. |
| 6 | **Cross-host Recovery Epoch Anchor (`Q-14`)** | `FileExternalEpochAnchor` (`replay-and-recovery.ts:943-1629`) is single-host local FS only today; cross-host monotonic external anchor & multi-node stale-site isolation drills are required pre-Prod. |

- **Additional Tracked PG/Kernel Follow-Ups:**
  - **Live `opc_dev` RLS still `0/129` (`RISK-01`):** Staged `0011` candidate passed `12/12` in disposable PG16 containers; Founder separately signed Wave 2 §6 **`RLS-PLAN-A`** on `2026-12-10` ([RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)), keeping live `opc_dev` untouched (`0/129` RLS) until M1 Hardening (`BLK-E05`) **after M0 closure**.
  - **Tracked kernel follow-ups (Stage 2/3):** `#17 WakeStep` migration onto `CommandBus` (`BLK-E06`), `replanTask` convergence onto `lca-router.ts` (`GAP-CODE-06`), `opc.inbox_receipt` dead-table disposition, `onDeniedAuditFailure` production alerting wiring (`BLK-E07`), and independent periodic execution-lease reaper (`RUN-02`).
- **8 Explicitly Out-of-Scope Exclusions (`Q-13` approval does NOT authorize):** (1) RLS migration `0011` (staged only; live `BLK-E05` gated to M1 Hardening after M0 closure per §6 `RLS-PLAN-A`), (2) modification of `opc_dev` (`0/129` RLS untouched), (3) production DB role switching, (4) production deployment (`NOT PRODUCTION-READY`, `REAL_PRODUCTION_BUSINESS = 0`), (5) external side effects (`blockUnconfiguredOutboundDispatch: true`), (6) Temporal integration (requires separate ADR + explicit Founder approval), (7) M1 admission (**`M0 NOT_CLOSED / DO NOT ENTER M1`**), (8) automatic approval of `Q-03`, other ADRs, or `SEM-DEP` items.

---

## 8. Engineering Recommendation & Formal Founder Decision Record

- **Engineering Recommendation:** **APPROVE Option A — Confirm PostgreSQL as the sole workflow business-state authority throughout M1–M4** (codifying all 4 mandatory `ADR-0016` clauses: PG sole authority; Temporal NOT a second task/budget/authz authority; external orchestration via authorized idempotent `CommandBus` commands only; future Temporal integration requires a separate ADR and explicit Founder approval).
- **Formal Decision Record:** Dedicated record in **[`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)** (synchronized with [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 `Q-13`, [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.3, and [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1):

| Selection | Option | Formal Effect |
|---|---|---|
| `[x]` | **Option A (Approved, Scope `M1–M4`): PostgreSQL shall remain the sole authoritative persistent workflow business-state store throughout M1–M4** | Closes `Q-13` / `GAP-13` and binds all 4 mandatory `ADR-0016` clauses with zero kernel rewrite and strict preservation of all 8 out-of-scope exclusions (`M0 NOT_CLOSED / DO NOT ENTER M1`). |
| `[ ]` | **Option B (Alternative — Not Selected): Mandate Temporal / dual-engine workflow state evaluation before M1** | Keeps `Q-13` and `M1-G01` `BLOCKED`; freezes M1 entry pending a new dual-store architecture ADR, split-brain DR proof, and kernel/scheduler redesign. |

- **Decision:** `APPROVED` | **Selected Option:** `A` | **Scope:** `M1–M4` | **Supplementary Founder Instructions:** `None`
- **Formalization Provenance (`2026-12-11`; session submission / recording timestamp `2026-12-11T10:41:28Z` UTC / `18:41:28+08:00`, transcript step `17391`):** Explicit Founder approval in the **ChatGPT conversation** submitted by the Founder in this session for formal governance recording ([`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md); external ChatGPT message timestamp not separately exported); recorded separately from the earlier interactive Wave 1 record (`2026-12-10T08:31Z` on `4fa896c`, `zcking2026-cpu`, `"没问题"` -> `"按A来"`, [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1). **Non-Fabrication Attestation:** no cryptographic PGP/SSH signature, no automated GitHub OAuth identity verification, and no exported external ChatGPT platform timestamp exist for this decision.
