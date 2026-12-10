# OPC OS — Wave 1 Founder Decision Package

> ### Governance & Baseline Consistency Header (Wave 1 Founder Decision Interface)
> - **Repository / Branch:** `https://github.com/zcking2026-cpu/opc-os` (`feat/v4-realignment-stage0-m0`)
> - **Current Repository Baseline SHA:** `e5c6d27741abe00f91cdba443f6d63aa5614a3f4` (Batch 5.4.2 pure governance doc sync)
> - **Last Verified Remote CI SHA:** `e5c6d27741abe00f91cdba443f6d63aa5614a3f4` (GitHub Actions Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079), `app_id: 15368`, `2026-12-10T02:16:54Z–02:27:04Z`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger; identical code/test/migration tree to Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`, Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151), `2026-12-09T16:22:22Z–16:30:19Z`, **9/9 PASS**)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (`OPC-OS-v4.0.0-draft`) + `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `GITHUB_ACTIONS_PG16_CI` (disposable PG16 container != `opc_dev` / prod DB; **`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Governance Boundaries Preserved:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | **Founder sign-off `0% (0/51)`** (ZERO pre-checked boxes) | **ADR statuses untouched (`0/43` signed: `36` literal `Proposed` incl. all 7 Core ADRs + `7` Chinese `候选/待批准` in `0022.md`–`0028.md`)** | `opc_dev` untouched (`0/129` RLS as of `2026-12-09T16:13Z`) | `migrations/0000..0010` untouched & `0011` staged candidate only | Outbound `actionAdapter` disabled (`blockUnconfiguredOutboundDispatch: true`) | Remote Branch Protection **`NOT_ACTIVE`** (`2026-12-09T17:31:23Z` 6-endpoint / 4-branch capture, corroborated `17:54:01Z`; `16:51:51Z` initial 3-branch capture)

---

## 1. Executive Guide & How to Sign Wave 1

### 1.1 Wave 1 Package Map (5 Companion Documents)
This package is the concise **Founder-facing decision interface** for **Wave 1** (the strictly acyclic root wave of [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)). Every technical claim links directly to its companion evidence brief:

| Companion Deliverable | Purpose | Wave 1 Scope Covered |
|---|---|---|
| **[WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md)** *(this document)* | Executive Founder Decision Interface (all 8 mandatory fields + explicit unchecked approval blocks) | All **17** granular Wave 1 decisions (= **11** ledger checkboxes in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3) |
| **[Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md)** | PostgreSQL vs Temporal state-authority dossier (schema, `CommandBus`, leases, waits/outbox/DR, multi-instance CI) | `Q-13` |
| **[Q03_CONTRACT_FREEZE_BRIEF.md](./Q03_CONTRACT_FREEZE_BRIEF.md)** | Forensic audit of 11 task message types, 16 Harness operations, historical 12/17 trail & missing provenance | `Q-03` (`CONF-V4-06`) |
| **[CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md)** | Original vs live code, test evidence, deviations, risks & approve/amend guidance (zero auto-status change) | `ADR-0011`, `0012`, `0016`, `0031`, `0032`, `0035`, `0043` (`ADR-CORE`) |
| **[SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md)** | Slice/Port/Prototype boundary audit, non-claims, approval/rejection impact & DAG acyclicity proof | `SEM-DEP-01`–`SEM-DEP-08` *(explaining why `SEM-DEP-09` stays in Wave 2 after `Q-07`)* |

### 1.2 Exact Ledger Mapping & Signing Rules (Zero Circularity, Zero Pre-Checking)
- **Ledger Rollup Parity (`17` Granular Decision Cards = `11` Authoritative Wave 1 Checkboxes in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3):**
  1. `Q-13` → `1` checkbox (`FOUNDER_DECISIONS.md` §1.1)
  2. `Q-03` → `1` checkbox (`FOUNDER_DECISIONS.md` §1.1)
  3. `ADR-0011`, `ADR-0012`, `ADR-0016`, `ADR-0031`, `ADR-0032`, `ADR-0035`, `ADR-0043` → **`7` granular decision cards** mapping to the `1` **`ADR-CORE`** group checkbox (`FOUNDER_DECISIONS.md` §3-1)
  4. `SEM-DEP-01` through `SEM-DEP-08` → **`8` checkboxes** (`FOUNDER_DECISIONS.md` §2; **`SEM-DEP-09`** intentionally stays in **Wave 2** immediately after `Q-07` under the sequential Wave 1 completion barrier!)
- **Canonical Signing Authority:**
  - `Q-13`, `Q-03`, and all 7 Core ADRs require **Founder direct signature**.
  - `SEM-DEP-01`–`SEM-DEP-08` default to **Founder direct signature**; per [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2, an **M0 Lead** may sign **only** when Founder records an explicit named written delegation (M0 Lead name, scope, date, Founder signature) in `FOUNDER_DECISIONS.md` §2 (unsigned delegation is **invalid** for M0→M1 admission).
- **Important Gate Notice:** Completing **Wave 1** opens **Wave 2** sign-off (`§6 RLS Plan A/B`, `ADR-0044`, `Q-07 → SEM-DEP-09`, `Q-06`, §5 4 finite quotas, `MVP-05/06`); **Wave 3** sign-off (`Q-04`, `Q-10`, `Q-15`, `MVP-01..04`) opens only after **Wave 2** completes (explicitly preserving Wave 2 `Q-07` and `Q-06` as mandatory prerequisites for `Q-04` per [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md) `:47,100`). **`M0` stays `NOT_CLOSED` and `M1` stays `DO NOT ENTER`** until ALL Waves 1–3, Repo Admin Branch Protection (`M1-G08`), and post-sign engineering proofs (`BLK-E02..E04`) are closed.

---

## 2. Founder Decision Cards (All 17 Wave 1 Decisions — Strictly Unchecked)

### 2.1 Root Architecture Decision — `Q-13` (Priority 1, In-Degree `0`)

#### Decision Card `Q-13` (`FOUNDER_DECISIONS.md` §1.1 · `M1-G01` · `BLK-F01`)
- **Decision ID:** `Q-13` (aligned to `GAP-13`, `ADR-0011`, `ADR-0016`)
- **Question:** Should OPC OS formally confirm **PostgreSQL** as the **sole workflow state authority** for M1–M4 (without introducing Temporal as a second workflow state store)?
- **Recommended option:** **Option A — Confirm PostgreSQL as the sole workflow state authority for M1–M4** (retain `ADR-0016` / `TRANSACTIONS.md` rule that any post-M4 orchestrator may only invoke idempotent `CommandBus` endpoints and never hold competing workflow/budget/auth state).
- **Alternative:** **Option B — Require Temporal / dual-engine workflow state evaluation** before M1 entry.
- **Technical consequences:**
  - *Option A:* Preserves per-command PostgreSQL ACID transactions under `company_guard FOR UPDATE` (`bus.ts:1636`, committing each command's state + applicable `command_receipt` + `outbox_event` + `ALLOW` `audit_log` together) alongside the two guarded maintenance transactions (`wakeDueWaits` `waits.ts:578`; `promoteQueuedTickets` `quota-queue.ts:2769`); across sequential runtime commands (`claimStep` `background-runtime.ts:5882`, `reserveBudget` `:6126`, `settleUsage` `:6358`), workflow consistency relies on single-DB persisted state, multi-epoch fencing (`stop_epoch`/`recovery_epoch`), idempotency receipts, and guarded recovery/cleanup sweeps without rewriting 61/61 PG16 suites. (Live `0011` RLS cutover follows Founder's Wave 2 §6 Plan A/B milestone; load contention benchmarking remains tracked under `Q-08`.)
  - *Option B:* Introduces two state databases (PG + Temporal history/visibility), breaking single-database per-command state/fencing/recovery unity across PG and Temporal event history and synchronous `StopCompany`/DR fencing, requiring a multi-month kernel/scheduler rewrite and a second multi-tenant isolation/DR plane.
- **Business consequences:**
  - *Option A:* Zero engineering rework, fastest safe path to Wave 2 and M1, lowest operational/infrastructure cost for a small team.
  - *Option B:* Severe schedule delay (months), doubled infrastructure/maintenance overhead, and higher operational risk with zero proven PG contention bottleneck yet (`REAL_PRODUCTION_BUSINESS = 0`).
- **Evidence:** [Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md); `migrations/0000_phase0_meta.sql`..`0010_orchestration_clarification_replan.sql` (129 tables / 499 tenant FKs); `packages/kernel/src/{bus.ts,repositories/guard.ts,services/tasks.ts,services/waits.ts,services/events.ts}`; `apps/server/src/background-runtime.ts`; `batch5-multi-instance-fairness.test.ts` (**34/34**), `ft-01-to-09-fault-matrix.test.ts` (**9/9**), `m1-budget-and-quota.test.ts` (**9/9**), `orchestration-e2e.test.ts` (**26/26**); remote CI Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (**9/9 PASS**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: PostgreSQL Sole Workflow State Authority for M1–M4)**
  - `[ ]` **SELECT Option B (Alternative: Hold M1 for Temporal Dual-Engine Evaluation)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

---

### 2.2 Root Contract Freeze Decision — `Q-03` (Priority 2, In-Degree `0`)

#### Decision Card `Q-03` (`FOUNDER_DECISIONS.md` §1.1 · `M1-G01` · `BLK-F02` · `CONF-V4-06`)
- **Decision ID:** `Q-03` (aligned to `GAP-03` & `CONF-V4-06`)
- **Question:** Should OPC OS formally freeze the `OPC-OS-v4.0.0-draft` protocol enumerations at the actually verified **`11` Task Message Types** and **`16` Harness Operations**, closing the historical `12 / 17` count conflict without inventing unverified entries?
- **Recommended option:** **Option A — Formally freeze at `11` Task Message Types and `16` Harness Operations** (close `CONF-V4-06`; prohibit fabricating a 12th message type or 17th Harness op; require a new formal ADR for any future addition).
- **Alternative:** **Option B — Hold freeze and author a formal new Founder proposal** specifying a new 12th Task Message Type and/or 17th Harness Operation with full state/authz/failure semantics.
- **Technical consequences:**
  - *Option A:* Aligns v4.0.0 specifications (`04_TASK_PROTOCOL.md`, `05_AGENT_RUNTIME.md`, `AgentManifest.json`, `HARNESS_OPERATION_MAP.yaml`) with live `TASK_PROTOCOL_MESSAGE_TYPES` (`11/11` exact parity in TS & PG `CHECK` `0002:347-367`), unblocks `ADR-0035`/`ADR-0043`, while recording that live `ModelDecisionSchema` (`packages/runtime/src/harness.ts:501-541`) accepts **4** model decision types (`call_tool`, `prepare_action` → `prepareAction` `:2693`, `ask_user` → clarification `:2833`, `complete` → `submitStepResult` `:2938`), `COMMIT` (`commitAction` `:2482`), generic `WAIT`/`CHECKPOINT`, and passive skill loading (`background-runtime.ts:9261`) remain runtime-internal, and unexposed v4.0.0 design operations remain honestly tracked under `GAP-CODE-14` (`0` 16-op TS/SQL enum).
  - *Option B:* Keeps `CONF-V4-06`, `AUD-01`, and `M1-G01` `BLOCKED` and requires new schema/migration/contract design for newly invented entries.
- **Business consequences:**
  - *Option A:* Preserves audit integrity ("zero fabricated source text", `HND-042`/`DOC-001`) and removes an artificial documentation deadlock immediately.
  - *Option B:* Delays M0 closure while adding unvalidated protocol surface before M1 even launches.
- **Evidence:** [Q03_CONTRACT_FREEZE_BRIEF.md](./Q03_CONTRACT_FREEZE_BRIEF.md); `OPC-OS-v4.0.0-draft/modules/{04_TASK_PROTOCOL,05_AGENT_RUNTIME}.md`; `agent-specification/schemas/AgentManifest.json:146-170`; `HARNESS_OPERATION_MAP.yaml`; `sources/prior-design/MASTER-DESIGN.md:295` (already 16); `SOURCE_LEDGER.md:22-32,40` (trailing-5-turn capture limit); `REQUIREMENT_CHANGE_LOG.json:4-33`; live `packages/domain/src/org-lifecycle.ts:9-23` + `org-lifecycle.test.ts:71-89` + `m2-schema.test.ts:700-792` (`11/11` PASS); live `ModelDecisionSchema` (`packages/runtime/src/harness.ts:501-541`, 4 model decision types: `call_tool`, `prepare_action` `:2693`, `ask_user` `:2833`, `complete` `:2938`; runtime-internal `COMMIT` `:2482`, generic `WAIT`/`CHECKPOINT`, passive skill loading `background-runtime.ts:9261`; `0` 16-op TS/SQL enum, unexposed v4.0.0 design ops tracked under `GAP-CODE-14`; `33` unit tests PASS).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Freeze Design Authority at `11` Task Message Types / `16` Harness Operations)**
  - `[ ]` **SELECT Option B (Alternative: Hold Freeze Pending Founder Proposal for New Entries)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

---

### 2.3 Core M0/M1 ADRs (`ADR-CORE` — 7 Individual Cards Mapping to `FOUNDER_DECISIONS.md` §3-1)

> **Zero Auto-Status Mutation:** All 7 ADRs below remain **`Proposed` (`0/43` signed)** until Founder executes approval.

#### Decision Card `ADR-0011` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`)
- **Decision ID:** `ADR-0011` (Candidate Stack & Temporal Deferred — `OPC-OS-v4.0.0-draft/architecture/adr/0011.md`)
- **Question:** Should Founder approve `ADR-0011` **with an explicit stack/schema amendment** ratifying PostgreSQL sole authority + Temporal deferral alongside the repository's actual **TypeScript / Fastify / React-Vite + 129-table PG16** implementation?
- **Recommended option:** **Option A — Approve with Amendment (`Approve-as-Amended`)** recording the live TypeScript/Fastify/React-Vite stack (replacing v4.0's Python/FastAPI/Next.js candidate, `HND-039`) and preserving all 129 active PG16 tables (`60` repo-only tables kept), while keeping live Codex (`Q-04`) and Chinese RAG (`Q-09`) gates open.
- **Alternative:** **Option B — Reject / Require rewrite** to v4.0's original Python/FastAPI/Next.js candidate stack or defer ADR ratification.
- **Technical consequences:**
  - *Option A:* Closes the `HND-039` stack documentation gap cleanly; preserves 61/61 passing PG16 suites and full React/Vite Console with zero rewrite.
  - *Option B:* Keeps `ADR-0011` unapproved (`M1-G01` `BLOCKED`) or forces a full-stack language rewrite discarding the entire verified codebase.
- **Business consequences:**
  - *Option A:* Zero sunk-cost write-off; unlocks M0/M1 architecture freeze cleanly.
  - *Option B:* Multi-month delay and complete rewrite cost with zero customer benefit.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.1; `OPC-OS-v4.0.0-draft/architecture/adr/0011.md`; `package.json`; `scripts/verify-migrations.mjs` (11/11); `EV-09` 13-SQL probe (13/13; 69/28/60 diff); CI Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (9/9 PASS).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0011` with TS/Fastify/React-Vite + 129-Table Amendment)**
  - `[ ]` **SELECT Option B (Alternative: Reject / Hold `ADR-0011`)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

#### Decision Card `ADR-0012` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`)
- **Decision ID:** `ADR-0012` (Isolation & Independent DR Recovery — `OPC-OS-v4.0.0-draft/architecture/adr/0012.md`)
- **Question:** Should Founder approve `ADR-0012` **with explicit M0/pre-Prod conditions**, ratifying the hardened Docker sandbox + independent `recovery_epoch` DR model while retaining Wave 2 `Q-07` (`THREAT_MODEL.md`/microVM), Wave 2 §6 (`0011` RLS + `GAP-RLS-03`), and pre-Prod `Q-14` (cross-host anchor) as mandatory gates?
- **Recommended option:** **Option A — Approve with Conditions** (ratify `ADR-0012` architecture for M0/M1, preserving `Q-07`, §6 RLS, and `Q-14` as non-waived follow-on gates).
- **Alternative:** **Option B — Reject / Hold `ADR-0012`** until production microVM and cross-host distributed consensus epoch anchor are built first.
- **Technical consequences:**
  - *Option A:* Locks the verified `recovery_epoch` fencing, `FileExternalEpochAnchor` (`replay-and-recovery.ts:943`), `CommandBus` split-brain fence (`bus.ts:809-878`), and hardened Docker `--network=none --read-only --cap-drop=ALL` baseline, unlocking Wave 2 `Q-07` (`THREAT_MODEL.md`).
  - *Option B:* Blocks Wave 2 `Q-07` and `SEM-DEP-09`, pulling M4/Prod multi-region infrastructure ahead of M1.
- **Business consequences:**
  - *Option A:* Keeps development velocity disciplined while preserving hard security gates before untrusted multi-tenant or production exposure.
  - *Option B:* Prematurely incurs production multi-node/microVM capital and engineering cost before M1 product validation.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.2; `docker-sandbox.ts:549-860`; `replay-and-recovery.ts:943-6575`; `sandbox-security.test.ts` (**9/9** live Docker CI); `m4-replay-and-recovery.test.ts` (**5/5**); `batch5-rls-migration-readiness.test.ts` (**11/11**, `opc_recovery` DR drill + `GAP-RLS-06`).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0012` with `Q-07`, §6 RLS & Pre-Prod `Q-14` Conditions)**
  - `[ ]` **SELECT Option B (Alternative: Reject / Hold `ADR-0012`)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

#### Decision Card `ADR-0016` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`)
- **Decision ID:** `ADR-0016` (PostgreSQL as M1 Sole State Authority — `OPC-OS-v4.0.0-draft/architecture/adr/0016.md`)
- **Question:** Should Founder approve `ADR-0016` adopting PostgreSQL as M1's sole business state authority with per-company `company_guard FOR UPDATE` write serialization (and load-tested future lock splitting if needed)?
- **Recommended option:** **Option A — Approve `ADR-0016`** (paired with `Q-13`; keeping Wave 2 §6 Plan A/B selection and its scheduled `0011` RLS cutover, Stage 1–3 API/PK/alerting follow-ups `BLK-E02`/`BLK-E06`/`BLK-E07`, and `Q-08` load benchmarks tracked honestly).
- **Alternative:** **Option B — Reject / Amend `ADR-0016`** to require fine-grained lock splitting or a non-PG state engine in M1.
- **Technical consequences:**
  - *Option A:* Formally ratifies the live `lockCompanyGuard` (`guard.ts:211-271`) + `CommandBus` (`bus.ts:776-1764`) serialization model that guarantees ACID budget/lease/outbox/audit invariants across all 61 PG16 integration suites.
  - *Option B:* Introduces deadlock/race risks into M1 core write paths before any empirical single-tenant contention has been measured (`Q-08`).
- **Business consequences:**
  - *Option A:* Prioritizes financial/authorization correctness and fast debugging in M1 over premature horizontal optimization.
  - *Option B:* Increases correctness bug risk and delays M1 entry without workload evidence.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.3; [Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md); `guard.ts:211-271`; `bus.ts:776-1764`; `batch5-multi-instance-fairness.test.ts` (**34/34**); `ft-01-to-09-fault-matrix.test.ts` (**9/9**); `batch5-deny-audit-security.test.ts` (**8/8**) + `bus-denied-audit.test.ts` (**8/8**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0016`)**
  - `[ ]` **SELECT Option B (Alternative: Reject / Require Amendment to `ADR-0016`)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

#### Decision Card `ADR-0031` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`)
- **Decision ID:** `ADR-0031` (Agent Headcount & Gateway Concurrency — `OPC-OS-v4.0.0-draft/architecture/adr/0031.md`)
- **Question:** Should Founder approve `ADR-0031` enforcing non-retired Agent headcount, live gateway request concurrency, and persistent `agent_request_ticket` queuing inside `company_guard` with strict fail-closed missing-policy behavior (zero hardcoded `5/3` defaults)?
- **Recommended option:** **Option A — Approve `ADR-0031`** (paired with Wave 2 §5 Founder selection of the 4 finite non-negative quota integers; keeping `createPrincipal` HTTP route in `ADR-0044` and M2 fair-share/verifier pools tracked).
- **Alternative:** **Option B — Reject / Amend `ADR-0031`** (e.g., introduce Redis/external semaphore service or relax fail-closed quota enforcement).
- **Technical consequences:**
  - *Option A:* Keeps staffing headcount (`opc.protect_quota_principal` `0002:15`), slot occupancy (`RESERVED|HANDOFF_MARKED|UNKNOWN`), and durable FIFO+aging queue inside one transactional PostgreSQL authority with zero extra distributed semaphore service.
  - *Option B:* Adds Redis/semaphore split-brain complexity or risks unbounded agent/request spend if fail-closed is weakened.
- **Business consequences:**
  - *Option A:* Gives Founder deterministic cost and concurrency control from day one, unlocking Wave 2 §5 quota sizing (`QUOTA-01..04`).
  - *Option B:* Weakens budget/concurrency predictability or inflates infrastructure cost.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.4; `0001:632-730`, `0002:15`; `packages/domain/src/quota.ts:101-220`; `governance.ts:78-88,738-772`; `quota-queue.ts:456-478`; confirmed `0` hardcoded `5/3` defaults in `src/`; `quota.test.ts` (**8**), `m1-budget-and-quota.test.ts` (**9**), `m2-hr-compiler-and-retirement.test.ts` (**5**), `batch5-multi-instance-fairness.test.ts` (**34**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0031`)**
  - `[ ]` **SELECT Option B (Alternative: Reject / Require Amendment to `ADR-0031`)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

#### Decision Card `ADR-0032` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`)
- **Decision ID:** `ADR-0032` (Multi-Dimensional Quota Joint Admission & Deadlines — `OPC-OS-v4.0.0-draft/architecture/adr/0032.md`)
- **Question:** Should Founder approve `ADR-0032` deriving `CONCURRENCY`/`RPM`/`TPM` joint admission, post-lock `clock_timestamp()` rolling windows, independent wait (`expires_at`) vs dispatch (`dispatch_expires_at`) deadlines, and `UNKNOWN` slot retention from the same `company_guard` and `agent_request_ticket`?
- **Recommended option:** **Option A — Approve `ADR-0032`** (ratifying live PG16 joint admission & Batch 5.3.1 rolling-window conservation; explicitly tracking provider admin HTTP routes in `ADR-0044`, account-wide overrun freeze propagation `AUD-05`, and Stage 3 tenant-scoped `account_fingerprint`).
- **Alternative:** **Option B — Reject / Amend `ADR-0032`** (e.g., build per-dimension external rate limiters or auto-release `UNKNOWN` in-flight provider slots).
- **Technical consequences:**
  - *Option A:* Preserves verified zero-overcommit RPM/TPM conservation under multi-connection concurrency and safe `READ_ONLY`/`SAFE_STOP` ticket cleanup without race-prone separate counters.
  - *Option B:* Auto-releasing `UNKNOWN` slots risks upstream provider 429 cascades and hidden external overbilling; separate rate-limiter stores reintroduce split-brain accounting.
- **Business consequences:**
  - *Option A:* Protects upstream API accounts from rate-limit bans and runaway bills; unlocks Wave 2 `Q-06` Risk Buffer and §5 quota sizing.
  - *Option B:* Exposes early pilots to provider throttling, unexpected charges, and re-engineering delay.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.5; `0001:643-746`; `quota-queue.ts:480-2625`; `harness.ts:1528-1550`; `m1-budget-and-quota.test.ts` (**9/9**, Batch 5.3.1 rolling-window fix verified on CI Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079)); `harness.test.ts` (**33**); `batch5-multi-instance-fairness.test.ts` (**34**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0032`)**
  - `[ ]` **SELECT Option B (Alternative: Reject / Require Amendment to `ADR-0032`)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

#### Decision Card `ADR-0035` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`, `Q-03`)
- **Decision ID:** `ADR-0035` (Typed Harness & Trusted Internal Attempt Ports — `OPC-OS-v4.0.0-draft/architecture/adr/0035.md`)
- **Question:** Should Founder approve `ADR-0035` **with an explicit M1-slice amendment** ratifying zero model-supplied authority/credentials and 3-phase `Admit → Handoff → Observe` server-side guards, while recording the 4 live `ModelDecisionSchema` decision types (`call_tool`, `prepare_action`, `ask_user`, `complete`; runtime-internal `COMMIT`/generic `WAIT`/`CHECKPOINT`/skill loading; unexposed v4.0.0 ops tracked in `GAP-CODE-14`), checkpoint-backed loop caps (no v4.0 `007` `harness_control` tables), and 18-command `quota-queue.ts`/`actions.ts` port realization?
- **Recommended option:** **Option A — Approve with Amendment (`Approve-as-Amended`)** locking the M1 typed-Harness security invariants now while recording the 4 live `ModelDecisionSchema` decision types (`call_tool`, `prepare_action`, `ask_user`, `complete`; runtime-internal `COMMIT`/generic `WAIT`/`CHECKPOINT`/skill loading; unexposed v4.0.0 ops tracked in `GAP-CODE-14`), `opc.agent_session` (Stage 3 per `ADR-0044`), and pre-egress memory check (`AGX-006`) transparently scheduled.
- **Alternative:** **Option B — Hold `ADR-0035` until all 16 v4.0.0 Harness design operations, v4.0 `007` `harness_control` tables, and `opc.agent_session` are built before M1**.
- **Technical consequences:**
  - *Option A:* Keeps the strict trust boundary (`ModelDecisionSchema` carries zero identity/lease/budget; `HANDOFF_MARKED` persists before external I/O; live DB manifest re-check on every tool call) without forcing premature M2/M3 schema expansion into M1.
  - *Option B:* Forces new database migrations (`007` equivalents + `opc.agent_session`) and unexposed v4.0.0 design operations (`GAP-CODE-14`) into M0 before Founder has even ratified `ADR-0044` or Wave 3 `MVP-01..04`.
- **Business consequences:**
  - *Option A:* Avoids over-building unused agent operations before real M1 vertical workflow validation, while maintaining strict anti-hallucination and anti-privilege-escalation controls.
  - *Option B:* Adds weeks/months of speculative pre-M1 build cost for operations not yet required by M1's first vertical loop.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.6; `packages/runtime/src/{harness.ts:465-541,1021-3201,context-assembler.ts:143,loop-detector.ts:67}`; `quota-queue.ts:1643,2069,2543`; `actions.ts:2033,2430,2650,2947`; `harness.test.ts` (**33**), `runtime-guards.test.ts` (**14**), `orchestration-e2e.test.ts` (**26**), `ft-01-to-09-fault-matrix.test.ts` (**9**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0035` with 4 live `ModelDecisionSchema` decision types [`call_tool`, `prepare_action`, `ask_user`, `complete`; runtime-internal `COMMIT`/generic `WAIT`/`CHECKPOINT`/skill loading; unexposed v4.0.0 ops tracked in `GAP-CODE-14`] & 18-Command Port Amendment)**
  - `[ ]` **SELECT Option B (Alternative: Hold `ADR-0035` Pending Full 16-Operation / `007` Table Implementation)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

#### Decision Card `ADR-0043` (`FOUNDER_DECISIONS.md` §3-1 `ADR-CORE` · Prereq: `Q-13`, `Q-03`)
- **Decision ID:** `ADR-0043` (End-to-End Verification Evidence Chain & Business Settlement Separation — `OPC-OS-v4.0.0-draft/architecture/adr/0043.md`)
- **Question:** Should Founder approve `ADR-0043` **with an explicit M1/M2 scope clarification** ratifying immutable `ArtifactVersion` content binding, independent `VerifyStep` SoD, and strict separation of Task Completion from Business Settlement, while recording that `@opc/org` cross-org handoffs wire in M2 (`GAP-CODE-06`), non-T0 rubric/sampling gate on `Q-10`/`MVP-04`, commercial settlement stays manual HTTP-only until M4 (`Q-12`), and live `transitionTask` `VERIFYING -> COMPLETED` (`tasks.ts:1932-1974`) checks active-plan step `SUCCEEDED` + independent `PASS` `step_result` and lacks a required-external-effect predicate (`0043.md:2`: *"当前计划必需Step与必需效果精确核对"*) — explicitly deferring required-effect completion reconciliation to M1/M2 alongside `Q-05` before any affected production outbound capability activates under §7?
- **Recommended option:** **Option A — Approve with Amendment (`Approve-as-Amended`)** ratifying the core M1 evidence-chain and settlement-separation invariants while keeping M2 runtime handoffs, Wave 3 `Q-10` sampling, M4 live commercial channels, and required-effect completion reconciliation (`0043.md:2` vs `tasks.ts:1932-1974`, deferred to M1/M2 alongside `Q-05` and required to be implemented and verified before any affected production outbound capability is activated under §7; zero live production impact while `blockUnconfiguredOutboundDispatch: true`) honestly gated.
- **Alternative:** **Option B — Hold `ADR-0043` until live runtime cross-org handoffs, non-T0 autonomous verifiers, required-effect completion predicate, and external payment/CRM connectors are built before M1**.
- **Technical consequences:**
  - *Option A:* Locks DB-enforced `opc.protect_artifact_version()` (`0001:538-572`), `VerifyStep` `not_producer` SoD (`0001:615`, `tasks.ts:3766`), and `AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS` (`business-ops.ts:54-82`) across M1 without leaking unapproved external payment channels into M1. Explicitly records that live `transitionTask` `VERIFYING -> COMPLETED` (`tasks.ts:1932-1974`) currently checks active-plan step `SUCCEEDED` + independent `PASS` `step_result` and lacks a required-external-effect predicate (`0043.md:2`: *"当前计划必需Step与必需效果精确核对"*), deferring required-effect completion reconciliation to M1/M2 alongside `Q-05` with zero live production impact while `blockUnconfiguredOutboundDispatch: true`, and requiring implementation and verification before any affected production outbound capability is activated under §7.
  - *Option B:* Pulls M2 multi-org runtime routing, required-effect reconciliation, and M4 live financial integrations backward into M0, violating staged milestone safety.
- **Business consequences:**
  - *Option A:* Guarantees agents can never self-approve deliverables or fabricate revenue/cash facts while letting M1 prove single-company end-to-end delivery first.
  - *Option B:* Delays M1 indefinitely and violates the `REAL_PRODUCTION_BUSINESS = 0` safety boundary prior to M3/M4 validation.
- **Evidence:** [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.7; `0001:517-615`, `0004:18,41,269,399`; `business-ops.ts:54-82`; `local-artifact-store.ts:403`; `tasks.ts:1932-1974,3766-4082`; `m4-commercial-ops.test.ts` (**4**), `m4-revenue-and-performance.test.ts` (**5**), `m2-mailbox-and-handoff.test.ts` (**4**), `batch5-api-auth-matrix.test.ts` (**12**), `phase-1-acceptance.test.ts` (**3**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `ADR-0043` with M1/M2 Scope Clarification & Pre-§7 Required-Effect Reconciliation Deferral)**
  - `[ ]` **SELECT Option B (Alternative: Hold `ADR-0043` Pending M2/M4 Runtime, Required-Effect & Commercial Wiring)**
  - Founder Signature: `________________` | Date (UTC): `____-__-__` | Notes: `____________________`

---

### 2.4 Wave 1 Semantic Dependency Boundaries (`SEM-DEP-01`–`SEM-DEP-08`, Mapping 1:1 to `FOUNDER_DECISIONS.md` §2)

> **Canonical Signing Rule (`FOUNDER_DECISIONS.md` §2 & `M1-G01`):** Final authority belongs to **Founder** (direct sign-off by default). An M0 Lead may sign **only** with Founder's explicit written named delegation (name, scope, date, Founder signature) recorded in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2. **`SEM-DEP-09` stays in Wave 2 after `Q-07` under the sequential Wave 1 completion barrier.** Full code/test audit in [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md).

#### Decision Card `SEM-DEP-01` (`SCH-001 → TASK-003` · Slice · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-01` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve splitting `PK05` persistent events/wait/wake/CAS as a minimal precursor slice while assigning `PK08` Harness end-to-end consumption and `PK09` `G12` downstream?
- **Recommended option:** **Option A — Approve Slice Split** (retaining `opc.inbox_receipt` dead-table review, Stage 2 `#17 WakeStep` `CommandBus` migration, and `BLK-E07` `F-006` explicitly downstream).
- **Alternative:** **Option B — Reject Split** and require full `PK08`/`PK09` Harness event-consumption closure inside `PK05`.
- **Technical consequences:** *Option A:* Keeps the work-package DAG acyclic and validates `PK05` wake-before-wait (`SM-02`) and `READ_ONLY`/`SAFE_STOP` freeze without circular dependency on `PK08`. *Option B:* Creates a circular `PK05 ↔ PK08` dependency blocking M0/M1 exit.
- **Business consequences:** *Option A:* Unblocks staged M1 delivery while keeping downstream integration gates intact (`AUD-02` 1/8). *Option B:* Stalls `AUD-02` and `M1-G01` indefinitely with no security gain.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-01`); `waits.ts:303,572`; `events.ts:447,579`; `m1-tasks-leases-waits.test.ts:223,889`; `ft-01-to-09-fault-matrix.test.ts` (`FT-08`/`FT-09`); `batch5-api-auth-matrix.test.ts` (Tests 6, 12); `redaction.test.ts` (5/5).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-01` Slice Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-02` (`SCH-004 → TASK-003` · Slice · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-02` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve splitting `PK05` claim/lease/fencing state model as a minimal precursor slice while assigning `PK08` stale-worker rejection and `PK09` `G05`/`G08` downstream?
- **Recommended option:** **Option A — Approve Slice Split** (honestly tracking the lack of an independent periodic execution-lease reaper `RUN-02` and §6 two-phase RLS fan-out downstream).
- **Alternative:** **Option B — Reject Split** and merge `PK05` lease state with `PK08`/`PK09` worker acceptance into one package.
- **Technical consequences:** *Option A:* Preserves verified `uq_lease_active_step`, `FENCING_EPOCH_STALE`, and `parkExpiredSetupClaim` guarantees in `PK05` without cyclic dependence on `PK08`. *Option B:* Breaks modular package isolation and holds `AUD-02` `BLOCKED`.
- **Business consequences:** *Option A:* Advances M0 closure cleanly (`AUD-02` 2/8) with zero weakening of stale-worker protection. *Option B:* Unnecessary schedule stall on `M1-G01`.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-02`); `0001:425,449,453`; `tasks.ts:590-639,2058,2861,7029`; `batch5-multi-instance-fairness.test.ts` (**34/34**); `ft-01-to-09-fault-matrix.test.ts:382` (`FT-02`); `harness.test.ts` (`F-002` cleanup).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-02` Slice Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-03` (`SCH-005 → TASK-001` · Slice · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-03` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve splitting `PK06` single-company root task, funding line, and atomic budget/quota reservation from `PK10` cross-organization provenance/budget return chains (`G17`)?
- **Recommended option:** **Option A — Approve Slice Split** (keeping M2 `@opc/org` LCA cross-org return chains in `PK10`, and Wave 2 §5 quotas / `Q-06` thresholds on their dedicated gates).
- **Alternative:** **Option B — Reject Split** and require full M2 cross-org budget-return chains inside M1 `PK06`.
- **Technical consequences:** *Option A:* Locks verified M1 single-company conservation (`cap = free + delegated + held + risk + actual`) and atomic RPM/TPM rolling-window enforcement without coupling M1 kernel to M2 org routing. *Option B:* Pulls M2 `lca-router.ts` runtime wiring into M1 kernel scope.
- **Business consequences:** *Option A:* Enables faster, safer single-company M1 delivery (`AUD-02` 3/8) while keeping M2 multi-org billing cleanly scoped. *Option B:* Inflates M1 scope and delays first vertical business loop.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-03`); `0001:239-279,632-779`; `budget.ts:921,1884`; `quota-queue.ts:544-546,1643-2758`; `m1-budget-and-quota.test.ts` (**9/9**); `ft-01-to-09-fault-matrix.test.ts:251` (`FT-01`).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-03` Slice Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-04` (`MCP-004 → TASK-003` · Port · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-04` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve separating `PK07` MCP/Runtime gateway consumption of Kernel state & permission ports (validated via fixtures prior to Harness wire-up) from `PK08` live Harness consumption and `PK09` `G09`–`G11`?
- **Recommended option:** **Option A — Approve Port Split** (confirming live DB manifest/grant/lease re-checks already run on every tool call while honestly keeping live Codex `Q-04` `unknown`, single-host PID lockfile `RISK-06`, and Stage 2 `mcp-routes.ts` QA-guard ordering tracked).
- **Alternative:** **Option B — Reject Split** and couple `PK07` gateway acceptance directly to `PK08`/`PK09` live external runtime runs.
- **Technical consequences:** *Option A:* Validates tenant-isolated `ManagedMcpGateway`, `ExternalMcpManager` (23-var allowlist, 2PC, `bindingToken`), and `FOR SHARE` promoted-tool fencing cleanly at the port layer without bypassing auth. *Option B:* Blocks `PK07` on Wave 3 `Q-04` live Codex probing and breaks DAG acyclicity.
- **Business consequences:** *Option A:* Advances M0 governance (`AUD-02` 4/8) while keeping unapproved external runtimes strictly gated on `Q-04`/`Q-07`. *Option B:* Unnecessary cross-package deadlock.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-04`); `managed-mcp-gateway.ts:382,449,802`; `external-mcp-manager.ts:75-99,1815,2767`; `evolution-pipeline.ts:3877,4266,4418`; `background-runtime.ts:5280,6496-6512`; `batch2-tenant-mcp-hydration-reconcile.test.ts` (**13/13**); `batch5-embedding-mcp-hardening.test.ts` (**13/13**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-04` Port Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-05` (`GOV-004 → TASK-003` · Port · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-05` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve separating `PK07` action-eligibility and independent fact-reconciliation ports (built on `PK05` state) from `PK08` combined execution and `PK09` `G09`–`G11`?
- **Recommended option:** **Option A — Approve Port Split** (retaining `blockUnconfiguredOutboundDispatch: true` fail-closed blocking in prod `index.ts:662` until §7 authorization, and `Q-05` SOP in M1 execution phase).
- **Alternative:** **Option B — Reject Split** and withhold `PK07` governance-port approval until live production outbound adapters execute end-to-end.
- **Technical consequences:** *Option A:* Freezes verified RFC 8785 `params_hash` binding, `uq_dispatch_attempt_in_flight`, `UNKNOWN` `held -> risk` retention, and `ReconcileFact` HTTP/CLI SoD without enabling live outbound side effects prematurely. *Option B:* Creates a contradiction with §7 (`SEC7-OUTBOUND`) fail-closed outbound blocking.
- **Business consequences:** *Option A:* Zero risk of unapproved real-world side effects while closing `AUD-02` 5/8. *Option B:* Either blocks M0 forever or pressures premature outbound dispatch activation.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-05`); `actions.ts:1053-3572`; `routes.ts:2357,2527`; `cli.ts:861,1083`; `m1-actions-and-stop.test.ts` (**6**); `ft-01-to-09-fault-matrix.test.ts` (`FT-03`..`FT-07`); `batch2-tenant-mcp-hydration-reconcile.test.ts:1330`.
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-05` Port Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-06` (`REV-004 → GOV-004` · Prototype · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-06` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve separating `PK01`'s zero-side-effect isolated state/DDL/guard prototype (`REV-004`, already `VERIFIED`) from downstream `PK07` product implementation and `PK09` fault injection?
- **Recommended option:** **Option A — Approve Prototype Split** (explicitly preserving non-claims: live `opc_dev` stays `0/129` RLS pending Wave 2 §6, and zero real external side effects exist).
- **Alternative:** **Option B — Reject Split** and keep `PK01` (`REV-004`) tied to downstream `PK07`/`PK09` product gates.
- **Technical consequences:** *Option A:* Removes formal `AUD-02` drag on the sole `VERIFIED` M0 requirement (`REV-004`) while keeping live `0011` cutover (`M1-G04`) and `OPENAPI.yaml` (`M1-G02`) strictly enforced downstream. *Option B:* Leaves even completed M0 prototypes unable to close cleanly.
- **Business consequences:** *Option A:* Clarifies M0 vs M1 accountability (`AUD-02` 6/8) with full honesty about disposable vs live DB proof. *Option B:* Blocks M0 closure without adding any engineering verification.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-06`); `scripts/verify-migrations.mjs` (11/11); `EV-09` v4.0 13-SQL probe (13/13); `ft-01-to-09-fault-matrix.test.ts` (**9/9**); `batch5-rls-migration-readiness.test.ts` (**11/11**) + `m0-rls-isolation-prototype.test.ts` (**1/1**) = **12/12 PASS**.
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-06` Prototype Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-07` (`REV-004 → REV-001` · Prototype · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-07` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve separating `PK01` combined state-model & deterministic test fixtures from downstream `PK08` live Harness wire-up and `PK09` combined acceptance?
- **Recommended option:** **Option A — Approve Prototype Split** (explicitly preserving non-claims: CI tests use deterministic offline mocks with `0` default-CI live-model tests, and live `ModelDecisionSchema` accepts 4 model decision types while `COMMIT`/generic `WAIT`/`CHECKPOINT`/skill loading stay runtime-internal and unexposed v4.0.0 ops stay tracked under `GAP-CODE-14`).
- **Alternative:** **Option B — Reject Split** and block `PK01` fixture sign-off on live-model `PK08`/`PK09` end-to-end runs.
- **Technical consequences:** *Option A:* Locks deterministic state-machine/fixture contracts in `PK01` while keeping live-model regression (`E12`) and 16-operation expansion (`GAP-CODE-14`) honestly tracked for M1/M2. *Option B:* Couples zero-cost deterministic CI foundations to paid live-model runs before `Q-04`/`Q-06` budgets are approved.
- **Business consequences:** *Option A:* Preserves \$0 deterministic CI gate (`Run #48455195079` 9/9 PASS) and advances `AUD-02` (7/8). *Option B:* Blocks M0 closure and forces premature live-model spend.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-07`); `state-machines.ts:1-223`; `harness.ts:465-585`; `mock-model-provider.ts:47`; `state-machines.test.ts` (**18**); `harness.test.ts` (**33**); `orchestration-e2e.test.ts` (**26/26**); `phase-1-acceptance.test.ts` (**3**).
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-07` Prototype Split)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

#### Decision Card `SEM-DEP-08` (`REV-005 → GOV-002` · Prototype · Prereq: `Q-13`)
- **Decision ID:** `SEM-DEP-08` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` · `BLK-F03`)
- **Question:** Approve separating `PK02`'s minimal stub identity & isolation test fixtures (**explicitly NOT claiming real production authorization or live DB RLS**) from downstream `PK04` real authorization and `PK09` negative-security acceptance?
- **Recommended option:** **Option A — Approve Prototype Split** (strictly retaining `API-01..04` real-code matrix at `13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`, live `opc_dev` `0/129` RLS, and `BLK-E07` under Stage 2; keeping the canonical milestone split of `FOUNDER_DECISIONS.md:130-133` & `M1_ENTRY_BLOCKER_REGISTER.md:22,24`: Founder's written **§6 Plan A/B selection** clears **`M1-G04` M0→M1 admission** [once other admission gates close], **`ADR-0044`** sign-off unlocks **`M1-G02` Stage 1** pre-M1 engineering proof [`BLK-E02`], and **live `0011` RLS cutover (`BLK-E05`) + post-cutover live-RLS `API-01..04` revalidation** execute at Founder's chosen §6 milestone — **Plan A:** during M1 hardening before M1 exit / M2 entry; **Plan B:** before M2 / multi-tenant / production entry).
- **Alternative:** **Option B — Reject Split** and require downstream `PK04` real authorization (`M1-G02`) + live `0011` RLS cutover (`BLK-E05`) before closing `PK02` prototype scope.
- **Technical consequences:** *Option A:* Prevents conflating disposable isolation tests with real production authorization while allowing `PK02` prototype acceptance and `PK04` real-auth / `0011` RLS cutover gates to remain independently auditable across their canonical stages (Wave 2 `ADR-0044` + §6 Plan A/B admission decisions → pre-M1 `M1-G02` Stage 1 `BLK-E02` proof [`ADR-0044` + `OPENAPI.yaml` + `#1 CreateTask` HTTP ID strip] → post-admission live `0011` RLS cutover [`BLK-E05`] + live-RLS `API-01..04` revalidation at Plan A/B milestone). *Option B:* Forces downstream `PK04` real authorization (`M1-G02`) and live `0011` RLS cutover (`BLK-E05`) backward into `PK02` prototype exit, creating a cross-milestone dependency inversion.
- **Business consequences:** *Option A:* Completes all 8/8 Wave 1 `SEM-DEP` items with zero dilution of real security milestones (Wave 2 **§6 Plan A/B** selection clears **`M1-G04` M0→M1 admission** and **`ADR-0044`** unlocks **`M1-G02` Stage 1** pre-M1 proof `BLK-E02`, while live `0011` RLS cutover `BLK-E05` and live-RLS `API-01..04` revalidation execute strictly at Founder's selected §6 milestone: Plan A during M1 hardening before M1 exit / M2 entry, or Plan B before M2 / multi-tenant / production entry). *Option B:* Deadlocks the Founder decision sequence.
- **Evidence:** [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md) §2 (`SEM-DEP-08`); `bus.ts:278-1609`; `batch5-deny-audit-security.test.ts` (**8/8**) + `bus-denied-audit.test.ts` (**8/8**); `batch5-api-auth-matrix.test.ts` (**12/12**, Test 7 `13/28/0/3` lockstep); `m0-rls-isolation-prototype.test.ts` (**1/1**) + `batch5-rls-migration-readiness.test.ts` (**11/11**) = **12/12 PASS**.
- **Explicit approval field:**
  - `[ ]` **APPROVE Option A (Recommended: Approve `SEM-DEP-08` Prototype Split — Zero Claim of Real Auth/Live RLS)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `________________` | Date (UTC): `____-__-__`

---

## 3. Master Wave 1 Sign-Off Receipt & Post-Approval Protocol

> **Execution & Mixed-Outcome Protocol:**
> 1. **Authoritative Ledger, Valid Signers & Recorder Role:** [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3 is the **sole authoritative governance ledger**. Founder directly signs `Q-13`, `Q-03`, and all 7 Core ADRs; `SEM-DEP-01..08` are signed by Founder directly by default or by a named M0 Lead strictly within the scope of a dated written delegation signed by Founder and recorded in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 (`:53-55`). Any card may be signed, rejected/held, or intentionally left pending. Upon receiving the signed Master Receipt below, **engineering** is authorized ONLY to mirror each valid, explicitly signed disposition (Founder direct signatures plus valid in-scope §2 delegated M0 Lead signatures) into [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3 and update status headers ONLY for explicitly approved/amended Core ADRs. Engineering will **NOT** modify production code, toggle unsigned or invalidly delegated checkboxes, promote `0011` RLS, or enter M1.
> 2. **Strict Mixed-Outcome, Group-Checkbox & Post-Wave 1 Gate Rules:**
>    - `ADR-CORE` (`FOUNDER_DECISIONS.md` §3-1) is a single group checkbox covering all **7** Core ADRs (`ADR-0011`, `0012`, `0016`, `0031`, `0032`, `0035`, `0043`) with prerequisites `Q-13` and `Q-03` (`FOUNDER_DECISION_WAVE_PLAN.md:77`). Engineering may mark `ADR-CORE` checked/closed **once `Q-13`, `Q-03`, and all 7/7 Core ADRs** have signed approvals under Founder's recorded terms (Approve / Approve with Amendment / Approve with Conditions) — even if an unrelated `SEM-DEP-01..08` item is held or left pending. Conversely, if `Q-13`, `Q-03`, or **any** of the 7 Core ADRs is marked **Reject / Hold** or left unsigned, engineering records the partial per-item dispositions faithfully in the audit notes and leaves `ADR-CORE` **unchecked (`OPEN`)**.
>    - In **any** mixed-outcome case where **any** required Wave 1 item (`Q-13`, `Q-03`, any of the 7 Core ADRs, or any of `SEM-DEP-01..08`) is marked **Reject / Hold**, left pending/unsigned, or lacks valid authority, engineering leaves that unresolved ledger checkbox **unchecked (`OPEN`)**, keeps **Wave 1** and **`M1-G01` OPEN**, and does **NOT** advance dependent Wave 2 sign-offs until all required Wave 1 items are validly resolved.
>    - **Post-Wave 1 `M1-G01` Boundary (`M1_ENTRY_BLOCKER_REGISTER.md:21,50`):** Full valid approval of all 17 Wave 1 cards (all 11 Wave 1 ledger checkboxes) completes Wave 1 and opens **Wave 2** sign-off, while **`M1-G01` MUST remain `BLOCKED` until `SEM-DEP-09` is also validly signed in Wave 2 immediately after `Q-07`**.

- **Wave 1 Granular Decision Tally:** `0 / 17` approved (`0 / 11` corresponding Wave 1 checkboxes in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3; overall ledger **`0 / 51` = `0.0%`**)
- **What Remains Hard-Blocked Even After Wave 1 Sign-Off:**
  1. **Wave 2 Decisions (`12` ledger items / `11` actual sign-offs):** §6 RLS Plan A vs B (`M1-G04`, [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)), `ADR-0044` (`M1-G02`, [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)), `Q-07` (`M1-G05`) → `SEM-DEP-09` (**`M1-G01` / `M1-G05`** — keeps `M1-G01` `BLOCKED` until validly signed after `Q-07`), `Q-06`, §5 4 finite quota integers (`M1-G03`), `MVP-05/06`.
  2. **Wave 3 Decisions (`7` ledger items):** `Q-04` (`M1-G06`), `Q-10 → MVP-04` & `Q-15 → MVP-01..04` (`M1-G07`).
  3. **Repo Admin Activation (`M1-G08`):** `zcking2026-cpu` activating Branch Protection Mode 1 per [BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) (`EXIT 0`).
  4. **Post-Sign Pre-M1 Engineering Proofs:** `BLK-E02` (`ADR-0044` + `OPENAPI.yaml` + `#1 CreateTask` HTTP ID strip), `BLK-E03` (signed `THREAT_MODEL.md`), `BLK-E04` (budget-capped live Codex probe).

- **Master Wave 1 Founder Sign-Off:**
  - `[ ]` I confirm the Wave 1 dispositions recorded on the 17 cards above — including my direct signatures, any valid in-scope `SEM-DEP-01..08` signatures by a Founder-delegated M0 Lead recorded in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2, and any cards intentionally left pending or marked Reject/Hold — and authorize engineering ONLY to mirror each valid, explicitly signed disposition into [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3, update status headers ONLY for explicitly approved/amended Core ADRs, mark `ADR-CORE` checked/closed once its prerequisites (`Q-13`, `Q-03`) and all 7/7 Core ADRs have valid signed approvals under my terms (leaving `ADR-CORE` unchecked/`OPEN` otherwise), keep every pending/held/rejected ledger item unchecked and `OPEN`, open **Wave 2** sign-off only when all 11 Wave 1 ledger items are validly approved, keep **`M1-G01` `BLOCKED` even after Wave 1 completes until `SEM-DEP-09` is validly signed after `Q-07`**, and keep `M0 NOT_CLOSED / DO NOT ENTER M1` until Waves 2–3, Branch Protection, and pre-M1 proofs complete.
  - **Founder Signature:** `____________________` | **Date (UTC):** `____-__-__`
  - **Optional Written `SEM-DEP-01..08` Delegation (Must Also Be Recorded in `FOUNDER_DECISIONS.md` §2):** Delegated M0 Lead Name: `____` | Scope: `____` | Date: `____-__-__` | Founder Signature: `____`
