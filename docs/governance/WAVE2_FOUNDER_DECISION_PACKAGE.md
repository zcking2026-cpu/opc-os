# OPC OS — Wave 2 Founder Decision Package

> ### Governance & Baseline Consistency Header (Wave 2 Founder Sign-Off Mirror — COMPLETE)
> - **Repository / Branch:** `https://github.com/zcking2026-cpu/opc-os` (`feat/v4-realignment-stage0-m0`)
> - **Repository HEAD / Audit Baseline SHA:** `cdd1efb3729854deb7e6cefa00de1de36c1aef05` (`cdd1efb`, `feat/v4-realignment-stage0-m0`; Wave 2 Founder Decision Preparation commit — zero code/test/migration edits; identical code/test/migration tree to Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`)
> - **Latest Verified Remote CI SHA:** `cdd1efb3729854deb7e6cefa00de1de36c1aef05` (GitHub Actions Run [`#48537133309`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48537133309), `app_id: 15368`, `2026-12-10T11:36:44Z–11:44:33Z`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger; historical prior CI on identical code/test/migration tree: `4fa896c` Run [`#48509443383`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48509443383) 9/9 PASS, `d029372` Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) 9/9 PASS, `ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) 9/9 PASS, `e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) 9/9 PASS, Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) 9/9 PASS, Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) 9/9 PASS, and Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 PASS)
> - **Sign-Off Timestamp & Provenance:** `2026-12-10T12:28Z` (`2026-12-10 20:28+08:00`) — Founder `zcking2026-cpu` explicitly signed **Wave 2 All Option A (`11/11` actual sign-offs; `12/12` Wave 2 checkboxes resolved)** via explicit written interactive confirmation
> - **External v4.0.0 Archive Anchor (Verified):** ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` (matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231)), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; all cited Wave 2 archive sources verified `MANIFEST_MATCH`, `0` diffs)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (`OPC-OS-v4.0.0-draft`) + `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `GITHUB_ACTIONS_PG16_CI` + `LIVE_PROVIDER_PROBE` (`EV-03`/`EV-06`; disposable PG16 container != `opc_dev` / prod DB; **`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Governance Boundaries Preserved:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | **Wave 2 SIGNED / COMPLETE (`11/11` actual sign-offs; `12/12` Wave 2 checkboxes resolved — `zcking2026-cpu`, `2026-12-10T12:28Z`)** | **Overall Founder Ledger `22/51` (`43.1%` raw / `22/50` = `44.0%` actionable; `23/51` slots resolved across Waves 1–2)** | **`M1-G01` & `M1-G03` VERIFIED / CLOSED** | `M1-G04` admission decision cleared (`RLS-PLAN-A`; live `BLK-E05` stays gated to M1 Hardening AFTER formal M0 closure) | `M1-G02` awaiting pre-M1 `BLK-E02` & `M1-G05` awaiting pre-M1 `BLK-E03` | **Wave 3 (`0/7`) NOW OPEN** (M1+/Wave 4 `0/21` OPEN; `1` unselected §6 `RLS-PLAN-B` mutex box stays `[ ]`) | `opc_dev` untouched (`0/129` RLS as of `2026-12-09T16:13Z`) | `migrations/0000..0010` untouched & `0011` staged candidate only | Outbound `actionAdapter` disabled (`blockUnconfiguredOutboundDispatch: true`) | Remote Branch Protection **`NOT_ACTIVE`** (`2026-12-10T07:25Z` authenticated `list_branches` confirmed `4/4` branches `protected: false`; `2026-12-09T17:31:23Z` 6-endpoint / 4-branch `rulesets: []` & `rules/branches/*: []`)

---

## 1. Executive Guide & Wave 2 Architecture

### 1.1 Wave 2 Package Map (5 Companion Documents)
With **Wave 1 (`11/11`)** validly signed on `2026-12-10T08:31Z` (committed in `4fa896c`, 9/9 CI Run `#48509443383`) and **Wave 2 All Option A (`11/11` actual sign-offs; `12/12` Wave 2 ledger slots resolved)** explicitly signed by Founder `zcking2026-cpu` at `2026-12-10T12:28Z` (`20:28+08:00`; Wave 2 preparation commit `cdd1efb`, 9/9 CI Run `#48537133309`), this package now serves as the authoritative **Wave 2 Sign-Off Mirror** across all **12 Wave 2 ledger items (`11` actual sign-offs due to the §6 Plan A vs Plan B mutual exclusion)**:

| Companion Deliverable | Purpose | Wave 2 Scope Covered |
|---|---|---|
| **[WAVE2_FOUNDER_DECISION_PACKAGE.md](./WAVE2_FOUNDER_DECISION_PACKAGE.md)** *(this document)* | Executive Founder Decision Interface & Signed Mirror (all 8 mandatory fields + recorded Option A approvals + Master Wave 2 Receipt) | All **12** Wave 2 ledger checkboxes (= **11** actual sign-offs across `FOUNDER_DECISIONS.md` §§1–6) |
| **[RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)** | 12-dimension Plan A vs Plan B comparison, executable cutover runbooks (Phases 0–6 / B0–B4), 105-query audit & atomic rollback | **`§6 RLS`** (`RLS-PLAN-A` XOR `RLS-PLAN-B`, Gate `M1-G04`, `BLK-F05`) |
| **[API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)** | 44-API matrix (`13/28/0/3`), Priority-8 remediation specs, Anti-Inflation rule, 8-item Stage 1 `ADR-0044` checklist & Stage 1–3 roadmap | **`ADR-0044`** (Gate `M1-G02`, `BLK-F06`) |
| **[Q07_SEM_DEP_09_ISOLATION_BRIEF.md](./Q07_SEM_DEP_09_ISOLATION_BRIEF.md)** | Hardened Docker vs prod microVM isolation audit, `THREAT_MODEL.md` scope (`BLK-E03`), & `REV-005 → ENG-002` prototype boundary | **`Q-07`** (`M1-G05`, `BLK-F08`) → **`SEM-DEP-09`** (`M1-G01`/`M1-G05`, `BLK-F08b`) |
| **[Q06_QUOTA_MVP_BUDGET_BRIEF.md](./Q06_QUOTA_MVP_BUDGET_BRIEF.md)** | Provider billing risk buffer, fail-closed finite integer quotas (`0` = forbid; zero hardcoded `5/3`), Magpie `~5.4k` prompt baseline, & circuit-breaker thresholds | **`Q-06`** (`§1.1`), **`QUOTA-01..04`** (`§5`), **`MVP-05`** (`§4-5`), **`MVP-06`** (`§4-6`) (`M1-G03`, `BLK-F07`/`BLK-F09`) |

### 1.2 Wave 2 Strictly Acyclic Dependency Graph & Exact Ledger Math

```mermaid
flowchart LR
    W1["Wave 1 DONE (11/11)\nQ-13, Q-03, ADR-CORE (7/43), SEM-DEP-01..08"]
    RLS["§6 RLS (Plan A XOR Plan B)\nM1-G04 / BLK-F05"]
    ADR44["ADR-0044 (8-Item Stage 1)\nM1-G02 / BLK-F06"]
    Q07["Q-07 Isolation Threat Model\nM1-G05 / BLK-F08"]
    SD09["SEM-DEP-09 (REV-005 -> ENG-002)\nCLOSES M1-G01 / BLK-F08b"]
    Q06["Q-06 Reconciliation & Risk Buffer\nM1-G03 / BLK-F09"]
    QTA["§5 QUOTA-01..04 (4 Finite Ints)\nQ2 -> Q3 -> Q4 / BLK-F07"]
    MVP56["MVP-05 -> MVP-06\nBudget Caps & Stop Breakers / BLK-F09"]
    W3["Wave 3 (Opens After Wave 2)\nQ-04, Q-10 -> MVP-04, Q-15 -> MVP-01..04"]

    W1 --> RLS --> ADR44
    W1 --> Q07 --> SD09
    W1 --> Q06 --> QTA
    Q06 --> MVP56
    RLS --> W3
    ADR44 --> W3
    SD09 --> W3
    QTA --> W3
    MVP56 --> W3
```

- **Exact Wave 2 Ledger Mapping (`12` Checkboxes in `FOUNDER_DECISIONS.md` §§1–6 = `11` Actual Sign-Offs):**
  1. **§6 RLS (`RLS-PLAN-A` vs `RLS-PLAN-B`)** → `2` mutually exclusive checkboxes (`FOUNDER_DECISIONS.md` §6; sign **EXACTLY ONE** — signing both is invalid/conflicted)
  2. **`ADR-0044`** → `1` checkbox (`FOUNDER_DECISIONS.md` §3-3; depends on §6 RLS choice)
  3. **`Q-07`** → `1` checkbox (`FOUNDER_DECISIONS.md` §1.1; prerequisite for `SEM-DEP-09`, `BLK-E03`, and Wave 3 `Q-04`)
  4. **`SEM-DEP-09`** → `1` checkbox (`FOUNDER_DECISIONS.md` §2; strictly after `Q-07`; Founder direct by default, or M0 Lead ONLY via dated written Founder delegation recorded in `FOUNDER_DECISIONS.md` §2 — **completes `9/9` `SEM-DEP` and closes `M1-G01`**)
  5. **`Q-06`** → `1` checkbox (`FOUNDER_DECISIONS.md` §1.1; prerequisite for `QUOTA-01..04`, `MVP-05/06`, and Wave 3 `Q-04`)
  6. **`QUOTA-01` (`max_agents`), `QUOTA-02` (`max_requests`), `QUOTA-03` (`max_queued`), `QUOTA-04` (`max_wait_ms`)** → `4` checkboxes (`FOUNDER_DECISIONS.md` §5; **each requires an explicit finite non-negative integer**; `0` = forbid; `5/3/10` is illustrative ONLY and never auto-filled)
  7. **`MVP-05` & `MVP-06`** → `2` checkboxes (`FOUNDER_DECISIONS.md` §4-5, §4-6; requires explicit currency/caps & circuit-breaker thresholds)
- **Exact Post-Wave-2 Ledger Tally Math (Zero Ambiguity):**
  - Before Wave 2: `11` checked / `40` unchecked = `51` (`21.6%` of 51 checkboxes; `22.0%` of 50 actionable sign-offs).
  - After full valid Wave 2 sign-off (**CURRENT — SIGNED `2026-12-10T12:28Z` by `zcking2026-cpu`**): **`22` checked / `29` unchecked = `51`** ledger checkboxes (**`43.1%` raw; `22/50` = `44.0%` actionable sign-offs**, because `1` unselected mutually exclusive §6 `RLS-PLAN-B` box intentionally stays unchecked; **`23/51` ledger slots resolved** across Waves 1–2; remaining `29` `[ ]` = Wave 3 `7` NOW OPEN + M1+/Wave 4 `21` + `1` unselected §6 mutex box).
- **Important Gate Notice:** Completing **Wave 2** has **CLOSED `M1-G01` & `M1-G03`** (`VERIFIED / CLOSED`, `2026-12-10`), cleared the **`M1-G04`** admission choice (`RLS-PLAN-A`; live `BLK-E05` cutover remains gated to M1 Hardening AFTER formal M0 closure), unblocked pre-M1 engineering proofs **`BLK-E02`** (`ADR-0044`/`OPENAPI.yaml`/`#1 CreateTask` ID strip) & **`BLK-E03`** (`THREAT_MODEL.md`), and **OPENED Wave 3 (`0/7`)** (`Q-04`, `Q-10`, `Q-15`, `MVP-01..04`). **`M0` STILL STAYS `NOT_CLOSED` AND `M1` STILL STAYS `DO NOT ENTER`** until Wave 3, Repo Admin Branch Protection Mode 1 (`M1-G08`), and pre-M1 proofs (`BLK-E02..E04`) all complete.

---

## 2. Founder Decision Cards (All 12 Wave 2 Ledger Items — Signed All Option A, `2026-12-10T12:28Z`)

### 2.1 Multi-Tenant Database Isolation — `§6 RLS` (`RLS-PLAN-A` XOR `RLS-PLAN-B`)

#### Decision Card `§6 RLS` (`FOUNDER_DECISIONS.md` §6 · `M1-G04` · `BLK-F05` · Prereqs: Wave 1 `Q-13`, `ADR-CORE` [SIGNED])
- **Decision ID:** **`RLS-PLAN-A`** vs **`RLS-PLAN-B`** *(mutually exclusive — select **EXACTLY ONE**; both checked = conflicted/`OPEN`)*
- **Question:** Which forward incremental migration path should OPC OS adopt to move off legacy PostgreSQL superuser `opc` onto least-privilege roles (`opc_migrator`, `opc_app`/`opc_app_svc`, `opc_runtime`/`opc_runtime_svc`, `opc_recovery`) and 129-table `FORCE ROW LEVEL SECURITY` (`0011_rls_non_superuser.sql`)? *(Replaying v4.0's 13 standalone SQL files is permanently disqualified because Batch 4A proved it destroys `60` live M5–M7/Founder-Desk tables.)*
- **Recommended option:** **Option A (`RLS-PLAN-A` — Full 129-Table `FORCE RLS` Cutover in M1 Hardening):** Keep `migrations/0000..0010` untouched; approve the 4 vaulted credentials (`opc_migrator`, `opc_recovery`, `opc_app_svc`, `opc_runtime_svc`) and `opc_migrator` as sole schema/`SECURITY DEFINER` owner (`F-002`); execute the 4-entrypoint refactor (`105` direct queries + `35` `withTransaction` + `1` raw `pool.connect()` at `evolution-pipeline.ts:3866-3946` + `GAP-RLS-03`) and live 129-table `0011` `FORCE RLS` cutover in **one coordinated pass during M1 Hardening as a mandatory M1 exit / M2 entry hard gate**.
- **Alternative:** **Option B (`RLS-PLAN-B` — Bounded Single-Tenant M1 Dev Transition → Mandatory Pre-M2 `0011` Promotion):** Immediately strip `SUPERUSER`/`BYPASSRLS` from M1 app connections (`opc_app_svc`/`opc_runtime_svc`) + wire `SET LOCAL app.company_id` with `relrowsecurity = false` under a **strict single-tenant-only M1 operational cap (max 1 active company, zero external customer/2nd-tenant traffic)**, deferring full 129-table `0011` `FORCE RLS` cutover to **M1 exit / mandatory BEFORE M2, any 2nd tenant, or production**.
- **Technical consequences:**
  - *Plan A:* Lowest total engineering cost (zero double-touch rework on `background-runtime.ts`'s `67` queries and newly added M1 routes); DB-enforced 129/129 `FORCE RLS`, `NO TRUNCATE`, `REVOKE TEMP`, and `opc_recovery` DR active throughout M1 hardening; atomic single-statement `DO` rollback (`0011_rls_non_superuser_rollback.sql`, proven 129/129 parity) protects cutover.
  - *Plan B:* Smaller first M1 PR, but incurs double-touch rework across `background-runtime.ts`, `hydratePromotedToolsFromDb`, and all new M1 endpoints at the M2 gate, plus zero DB-enforced row isolation during M1 (relying solely on app `WHERE` + single-tenant guard until Pre-M2 cutover).
- **Business consequences:**
  - *Plan A:* Eliminates multi-tenant data-isolation technical debt in M1 with zero rework tax before M2 commercialization.
  - *Plan B:* Slightly faster early M1 dev start, but strictly forbids onboarding a 2nd tenant until full `0011` cutover finishes before M2.
- **Evidence:** [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md); [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md); [`docs/migrations/0011_rls_candidate/`](../migrations/0011_rls_candidate/); remote CI Run [`#48537133309`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48537133309) (`cdd1efb`, 9/9 PASS; prior `4fa896c` Run `#48509443383` 9/9 PASS: `batch5-rls-migration-readiness.test.ts` **11/11** disposable PG16 + `m0-rls-isolation-prototype.test.ts` **1/1** = **12/12 PASS**, `migrations` `11/11 PASS`; `opc_dev` untouched `0/129` RLS).
- **Explicit approval field (Check EXACTLY ONE — checking both is invalid):**
  - `[x]` **APPROVE `RLS-PLAN-A` (Recommended: Full 129-Table `FORCE RLS` Cutover in M1 Hardening as M1 Exit / M2 Entry Gate + Provision 4 Vaulted DB Roles with `opc_migrator` Sole Owner)**
  - `[ ]` **APPROVE `RLS-PLAN-B` (Unselected — Mutually Exclusive with Plan A; Alternative: Single-Tenant-Only M1 Non-Superuser Transition + Mandatory Pre-M2 / Pre-2nd-Tenant Full `0011` `FORCE RLS` Cutover + Provision 4 Vaulted DB Roles)**
  - `[ ]` **HOLD / DEFER §6** *(keeps `M1-G04`, `ADR-0044`, and M1 admission `BLOCKED`; `0011` stays staged and `opc_dev` stays untouched)*
  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10` | Notes: `Approved RLS-PLAN-A at 2026-12-10T12:28Z; clears M1-G04 admission decision prerequisite; live BLK-E05 cutover stays gated to M1 Hardening AFTER formal M0 closure; opc_dev untouched (0/129 RLS); 0011 remains staged only`

---

### 2.2 Public API Authorization Contract — `ADR-0044`

#### Decision Card `ADR-0044` (`FOUNDER_DECISIONS.md` §3-3 · `M1-G02` · `BLK-F06` · Prereqs: Wave 1 `ADR-CORE` [SIGNED], Wave 2 `§6 RLS`)
- **Decision ID:** **`ADR-0044`** (44-Entry Public API Server-Side Authorization Matrix & Route Convergence)
- **Question:** Should Founder ratify **`ADR-0044`** adopting **incremental REST `/api/*` alignment** (protecting Console and `108` automated test suites), enforcing the **Anti-Inflation Principle** (zero artificial public HTTP routes for kernel-internal worker/scheduler commands), and approving the **8 Authoritative Stage 1 `ADR-0044` Dispositions** below?
- **Authoritative 8-Item Stage 1 `ADR-0044` Disposition Checklist (Exact Parity with [`API_AUTHORIZATION_GAP_PLAN.md` §1 & §4](./API_AUTHORIZATION_GAP_PLAN.md#L24) & [`M1_ENTRY_BLOCKER_REGISTER.md` `M1-G02`](./M1_ENTRY_BLOCKER_REGISTER.md#L22)):**
  1. **18 Converged Commands vs 44 Candidate Permissions Mapping + `OPENAPI.yaml` + `#1 CreateTask` HTTP ID Strip (`BLK-E02`, Stage 1 pre-M1):** Ratify incremental `/api/*` mapping (explicitly keeping `#20 Diagnose` at company-wide `POST /api/self-rd/diagnose` under `org.request.route` with optional `runId` filter deferred to M2+, and `#43 ConfigureEventSubscription` implicit via `GET /api/events/stream` unless SDK/Console later requires `PUT /api/events/subscriptions`), commit machine-readable `OPENAPI.yaml`, and remove optional caller-supplied `taskId`/`stepId` from strict Zod schemas on `POST /api/tasks` (`apps/server/src/routes.ts:210,229,1335,1357`, returning `HTTP 400 VALIDATION_ERROR` if supplied; server-minted UUIDs only) before M1 entry. Direct HTTP callers currently supplying optional `taskId`/`stepId` on `POST /api/tasks` will receive `HTTP 400 VALIDATION_ERROR` and must omit those fields and consume the server-minted UUIDs returned in the response (first-party `apps/cli/` and `apps/console/` request builders omit them; full static + dynamic verification across CLI, Console, and integration suites stays scheduled in `API_AUTHORIZATION_GAP_PLAN.md` §2.1).
  2. **§3.1 `KERNEL_INTERNAL` Classification (Anti-Inflation):** Formally classify the `13` kernel-internal `CommandBus` services + `7` atomically folded commands (`20` ops total) as `KERNEL_INTERNAL` requiring zero artificial public HTTP routes.
  3. **`#11 AssembleContext` Pure Helper Ratification:** Keep `assembleEightLayerContext` (`packages/runtime/src/context-assembler.ts:143-321`) as a pure deterministic in-process helper backed by authorized Kernel/RLS fetch boundaries (`claimStep`/`QueryAuthorizedView`/`readEvents`), avoiding destructive DB write amplification on every LLM turn.
  4. **`#32 RearmCompany` SoD & Solo-Founder Break-Glass Policy *(Stage 2 M1 Hardening)*:** Add `0012+` `stopped_by_principal_id` enforcing DB-backed `approver_principal_id !== stopper_principal_id` SoD, with **Recommended Solo-Founder Break-Glass:** a dedicated vaulted out-of-band human recovery principal (`human` kind, distinct `principal_id`, audited separately — never a silent SoD bypass!).
  5. **`#39 PromoteMemory` SoD Policy *(Stage 2 M1 Hardening)*:** Choose **Recommended Option A (Strict `not_producer` on `promoteMemory`):** enforce `tx.actor.principalId !== latestRev.proposer_principal_id` (4-line guard at `packages/evolution/src/memory-rag.ts:1990`) matching v4.0.0 YAML verbatim — *OR* **Option B (Two-Step Acceptance):** codify human proposer self-promotion after independent `PASS` verification (`reviewer !== proposer`).
  6. **`#28 CloseEnvelope` Disposition *(Authoritative Stage 1 Choice Required per `M1_ENTRY_BLOCKER_REGISTER.md:22` & `API_AUTHORIZATION_GAP_PLAN.md:239`)*:**
     - **Option A (Recommended — Retain in Stage 2 M1 Hardening):** implement `closeEnvelope` in `packages/kernel/src/services/budget.ts` on `CommandBus` (zero DB migration — `opc.envelope.closed` exists at `0001:270`), kernel-internal by default (symmetrical with `OpenEnvelope`; add HTTP pair only if Finance Console routes are added later); **OR**
     - **Option B (Explicit Deferral):** formally defer `#28 CloseEnvelope` to an explicit Founder-designated **Target Milestone** (e.g., `Stage 3 / M2+`), keeping `closeEnvelope` absent until that milestone.
  7. **`#9 CreateSession` & `#10 TransitionSession` Disposition *(Stage 3 M2+)*:** **Recommended:** formally defer `opc.agent_session` (`0012+`, `FORCE RLS` from day 1, kernel/scheduler-internal) to Stage 3 (M2+), keeping routes fail-closed `404` during M1.
  8. **`BLK-E07` Schedule Confirmation *(Stage 2 M1 Hardening)*:** Confirm `BLK-E07` (`onDeniedAuditFailure` production alerting wiring at `apps/server/src/index.ts` + deferred CrossVerify `F-006` at `packages/shared/src/redaction.ts:165,914`) retains its Stage 2 M1 hardening schedule (mandatory before M1 exit, NOT advancing into pre-M1 `M1-G02`).
- **Recommended option:** **Option A — Ratify `ADR-0044` with Incremental REST `/api/*` Alignment + All 8 Recommended Stage 1 Dispositions Above** (explicitly confirming all 8 recommended dispositions including **`#28` Retain in Stage 2 (kernel-internal)**, `#32` Out-of-Band Recovery Principal Break-Glass, and `#39` Option A Strict `not_producer`), unlocking pre-M1 `BLK-E02` (`ADR-0044` file + `OPENAPI.yaml` + `#1 CreateTask` HTTP ID strip).
- **Alternative:** **Option B — Require a New Separate v4.0 OpenAPI Compatibility Layer / Custom Sub-Dispositions** (explicitly specify all 8 dispositions in the signed record below, including `#28 CloseEnvelope` disposition choice [`Retain in Stage 2` OR `Defer to Target Milestone: ________`] alongside `#39` Option B / `#32` custom break-glass / custom HTTP exposure, or advancing `BLK-E07` into Stage 1; all 8 dispositions MUST be resolved in the signed record).
- **Technical consequences:**
  - *Option A:* Preserves Console and all `108` tracked test suites (`61/61` PG16 integration suites); immediately eliminates the `#1 CreateTask` cross-tenant `409` UUID oracle in Stage 1 (`BLK-E02`) by stripping optional `taskId`/`stepId` from strict Zod schemas (`apps/server/src/routes.ts:210,229,1335,1357`) — direct HTTP callers currently supplying optional `taskId`/`stepId` on `POST /api/tasks` will receive `HTTP 400 VALIDATION_ERROR` and must omit those fields and consume the server-minted UUIDs returned in the response (first-party `apps/cli/` and `apps/console/` request builders omit them; full static + dynamic verification across CLI, Console, and integration suites stays scheduled in `API_AUTHORIZATION_GAP_PLAN.md` §2.1); prevents unnecessary public HTTP attack surface across 20 kernel-internal operations.
  - *Option B:* Building a parallel v4.0 OpenAPI layer duplicates routing/auth surfaces and expands M0→M1 schedule; custom overrides on `#32`/`#39`/`#28` are cleanly supported if explicitly written below.
- **Business consequences:**
  - *Option A:* Fastest secure path to closing `M1-G02` Stage 1 with full authorization transparency (`13/28/0/3` honest baseline → `#1 CreateTask` restored to `VERIFIED` after `BLK-E02`).
  - *Option B:* Delays M1 entry if a full duplicate HTTP layer is demanded before product validation.
- **Evidence:** [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md); [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) (`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`); `batch5-api-auth-matrix.test.ts` (**12/12**); `batch5-deny-audit-security.test.ts` (**8/8**) + `bus-denied-audit.test.ts` (**8/8**); `OPC-OS-v4.0.0-draft/engineering/API_AUTHORIZATION_CONTRACT.md` & `API_AUTHORIZATION_MATRIX.yaml` (`MANIFEST_MATCH`).
- **Explicit approval field:**
  - `[x]` **APPROVE Option A (Recommended: Ratify `ADR-0044` with Incremental `/api/*` Alignment + All 8 Recommended Dispositions Above, incl. `#28` Retain in Stage 2 (kernel-internal), `#32` Out-of-Band Recovery Principal Break-Glass, & `#39` Option A Strict `not_producer`)**
  - `[ ]` **APPROVE Option B (Ratify `ADR-0044` with Explicit Founder Sub-Overrides — All 8 Dispositions MUST Be Resolved Below: `#28 CloseEnvelope` [`Retain in Stage 2` OR `Defer to Target Milestone: ________`] alongside `#39` Option B / `#32` Custom Break-Glass / Custom HTTP Exposure)**
  - `[ ]` **HOLD / DEFER `ADR-0044`** *(keeps `M1-G02` & `BLK-E02` `BLOCKED`)*
  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10` | Sub-Overrides / Notes *(all 8 dispositions resolved)*: `Approved Option A at 2026-12-10T12:28Z — all 8 recommended Stage 1 dispositions resolved (#1 CreateTask HTTP 400 strip pre-M1 BLK-E02, #20 org.request.route, #43 implicit GET /api/events/stream, §3.1 KERNEL_INTERNAL 20 ops, #11 pure helper, #32 out-of-band vaulted human recovery principal break-glass in Stage 2, #39 Option A strict not_producer in Stage 2, #28 CloseEnvelope Retain in Stage 2 M1 Hardening [kernel-internal], #9/#10 deferred to Stage 3 M2+, BLK-E07 retains Stage 2 M1 Hardening); unlocks pre-M1 BLK-E02; M1-G02 stays BLOCKED until BLK-E02 passes CI`

---

### 2.3 Isolation Threat Model & Final Semantic Dependency — `Q-07` → `SEM-DEP-09`

#### Decision Card `Q-07` (`FOUNDER_DECISIONS.md` §1.1 · `M1-G05` · `BLK-F08` · Prereq: Wave 1 `ADR-CORE` / `ADR-0012` [SIGNED])
- **Decision ID:** **`Q-07`** (aligned to `GAP-07` in `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:17`)
- **Question:** Should OPC OS adopt a **Stratified Isolation Boundary** — approving hardened Docker (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges`, conditional Linux host-matched `--user <uid>:<gid>` with non-root pilot runner host requirement, scoped `/input:ro` & `/output:rw` staging bind mounts only, resource caps) for controlled M0/M1 dev & single-host pilot scope ONLY, while **mandating microVM/gVisor/Firecracker evaluation & deployment before production multi-tenant untrusted execution** and authoring repository `THREAT_MODEL.md` (`BLK-E03`) for Founder sign-off before M1?
- **Recommended option:** **Option A — Stratified Isolation Boundary (Hardened Docker for M0/M1 Dev/Single-Host ONLY + Mandatory Prod microVM/gVisor/Firecracker Gate + Pre-M1 `THREAT_MODEL.md` [`BLK-E03`])** (unblocks `SEM-DEP-09`, `BLK-E03`, and Wave 3 `Q-04`).
- **Alternative:** **Option B — Mandate Production microVM (Firecracker/Kata/gVisor) Implementation & Attack Benchmarks Before M1 Entry** (holds `M1-G05`, `SEM-DEP-09`, and `Q-04` in M0 until bare-metal/KVM microVM infra is built).
- **Technical consequences:**
  - *Option A:* Recognizes verified `DockerSandboxRunner` controls (`9/9` CI `docker-sandbox` PASS: `CapEff=0`, `NoNewPrivs=1`, `--network=none`, EROFS, conditional Linux host-matched `--user <uid>:<gid>` with non-root pilot runner host requirement, scoped `/input:ro` & `/output:rw` staging bind mounts only with symlink/traversal rejection, 0 orphans) and 23-var `ExternalMcpManager` allowlist without falsely claiming Docker kernel-escape immunity; enforces formal `THREAT_MODEL.md` (`BLK-E03`) before M1 and microVM before untrusted multi-tenant production.
  - *Option B:* Pulls bare-metal/KVM hypervisor infrastructure engineering backward into M0 before M1 single-company vertical validation.
- **Business consequences:**
  - *Option A:* Balances disciplined security boundaries with practical M1 execution speed and zero premature multi-node infra spend.
  - *Option B:* Delays M1 by months with high infrastructure overhead while `REAL_PRODUCTION_BUSINESS = 0`.
- **Evidence:** [Q07_SEM_DEP_09_ISOLATION_BRIEF.md](./Q07_SEM_DEP_09_ISOLATION_BRIEF.md); `packages/gateway/src/sandbox/docker-sandbox.ts:546,648-675,856-860`; `packages/gateway/src/mcp/external-mcp-manager.ts:75-99,1815,2159`; `tests/integration/sandbox-security.test.ts` (**9/9** CI Run `#48537133309` PASS; prior Run `#48509443383` PASS); `docs/evidence/phase-0-probe-report.md:17-32` (**6/6**); `OPC-OS-v4.0.0-draft/{foundation/RUNTIME_ISOLATION.md,specifications/THREAT_MODEL.md,modules/23_SECURITY.md}` (`MANIFEST_MATCH`).
- **Explicit approval field:**
  - `[x]` **APPROVE Option A (Recommended: Stratified Isolation Boundary — Hardened Docker `--network=none` for M0/M1 Controlled Dev/Single-Host ONLY + Mandatory Prod microVM/gVisor/Firecracker Gate + Pre-M1 `THREAT_MODEL.md` [`BLK-E03`])**
  - `[ ]` **SELECT Option B (Alternative: Mandate Production microVM Before M1 Entry)**
  - `[ ]` **HOLD / DEFER `Q-07`** *(keeps `M1-G05`, `SEM-DEP-09`, `M1-G01`, and Wave 3 `Q-04` `BLOCKED`)*
  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10` | Notes: `Approved Option A at 2026-12-10T12:28Z (Stratified Isolation Boundary incl. non-root pilot Linux host requirement + mandatory prod microVM/gVisor/Firecracker + pre-M1 BLK-E03 THREAT_MODEL.md); M1-G05 stays BLOCKED until BLK-E03 signed repository THREAT_MODEL.md + negative tests land`

#### Decision Card `SEM-DEP-09` (`FOUNDER_DECISIONS.md` §2 · `M1-G01` & `M1-G05` · `BLK-F08b` · Prereqs: Wave 1 `Q-13` [SIGNED], Wave 2 `Q-07` [ABOVE])
- **Decision ID:** **`SEM-DEP-09`** (`REV-005 → ENG-002` · Prototype · `OPC-OS-v4.0.0-draft/engineering/DEPENDENCY_REVIEW.md:14`)
- **Question:** Immediately following valid approval of `Q-07` above, approve separating `PK02` isolated security/threat-model prototype verification from downstream `PK04` product tenant isolation (`G02`/`G04`) and `PK09` regression — completing **`9/9` `SEM-DEP`** and **closing `M1-G01`**?
- **Recommended option:** **Option A — Approve Prototype Split (Valid ONLY with `Q-07` Approved Above)**, explicitly preserving non-claims: live `opc_dev` remains `0/129` RLS until §6 cutover (`BLK-E05`), `THREAT_MODEL.md` stays required pre-M1 (`BLK-E03`), and production microVM stays required before untrusted multi-tenant production (`Q-07` Option A).
- **Alternative:** **Option B — Reject Split** and force `PK04` product tenant isolation (`G02`/`G04`) + prod microVM backward into `PK02`.
- **Technical consequences:** *Option A:* Closes the 9th and final semantic dependency (`AUD-02` `9/9`) and **closes `M1-G01`** with zero circularity and zero weakening of `PK04`/`PK09` production gates. *Option B:* Leaves `M1-G01` and `AUD-02` permanently blocked by a cross-stage dependency inversion.
- **Business consequences:** *Option A:* Completes core M0 governance freeze (`M1-G01` CLOSED) while keeping every real production isolation gate intact. *Option B:* Deadlocks M0 closure unnecessarily.
- **Evidence:** [Q07_SEM_DEP_09_ISOLATION_BRIEF.md](./Q07_SEM_DEP_09_ISOLATION_BRIEF.md) §5.2; `DEPENDENCY_REVIEW.md:14,18` (`MANIFEST_MATCH`); `sandbox-security.test.ts` (**9/9**); `batch5-rls-migration-readiness.test.ts` (**11/11**) + `m0-rls-isolation-prototype.test.ts` (**1/1**) = **12/12**; `batch2-tenant-mcp-hydration-reconcile.test.ts` (**13/13**); `batch5-embedding-mcp-hardening.test.ts` (**13/13**).
- **Explicit approval field *(Canonical §2 Rule: Founder direct by default; M0 Lead ONLY via dated written Founder delegation in `FOUNDER_DECISIONS.md` §2)*:**
  - `[x]` **APPROVE Option A (Recommended — Valid ONLY with `Q-07` Approved Above: Approve `SEM-DEP-09` Prototype Split; Completes `9/9` `SEM-DEP` & Closes `M1-G01`)**
  - `[ ]` **SELECT Option B (Alternative: Reject Split / Require Re-Scoping)**
  - Signer (Founder default, or written-delegated M0 Lead per §2): `zcking2026-cpu (Explicit Written Interactive Sign-Off — Direct Founder Approval; Zero M0 Lead Delegation)` | Date (UTC): `2026-12-10`

---

### 2.4 Billing Controls, Four Finite Tenant Quotas & MVP Budget/Stop Boundaries — `Q-06`, `QUOTA-01..04`, `MVP-05`, `MVP-06`

> **Fail-Closed & Zero-Default Reminder (`AGENT_QUOTA_CONTRACT.md:10`, `32_MVP.md:25`):** `5 / 3 / 10` in v4.0.0 is strictly illustrative, never a hardcoded default; setting any §5 quota to `0` strictly **forbids** new agent creation / new gateway requests / queuing (never unlimited). Engineering provides the **Option A Pilot Starter Pack** as a sizing recommendation grounded in the `~5.4k` `prompt_tokens`/req Magpie baseline (`phase-0-probe-report.md:64`), OR Founder may specify custom finite integers/thresholds in Option B!

> **Authoritative Financial Field Ownership & Zero-Conflict Reconciliation Rule (`Q-06`, `MVP-05`, `MVP-06`):**
> 1. **Single Authoritative Field Ownership:**
>    - **`Q-06`** is authoritative for: external provider billing **reconciliation cadence**, the canonical **Risk Buffer %**, and the **automatic `StopCompany` hard stop-loss mechanism** (which triggers on reaching the authoritative `MVP-05` daily or total pilot hard ceiling; under the Option A Starter Pack when `MVP-05` Option A is also selected, that ceiling is `\$15.00` daily / `\$100.00` pilot).
>    - **`MVP-05`** is authoritative for: **accounting currency** (`USD` / `MicroUsd` BigInt) and the canonical **per-task, daily, and total controlled pilot hard budget ceilings** (inheriting/referencing `Q-06`'s authoritative Risk Buffer % rather than introducing an independent conflicting percentage).
>    - **`MVP-06`** is authoritative for: the quantitative **circuit-breaker triggers** (failure streak, cost-anomaly multiplier, rolling pass-rate floor, security stop rules), tied directly to `MVP-05`'s authoritative daily/pilot ceilings.
> 2. **Fail-Closed Conflict-Reconciliation Rule:** Whenever mixed Option A / Option B approvals across `Q-06`, `MVP-05`, and `MVP-06` specify conflicting Risk Buffer %, currencies, or hard stop-loss USD ceilings (for example, `Q-06` Option A `20%` / `\$15`–`\$100` alongside `MVP-05` Option B `10%` / `\$25`), engineering **MUST NOT** silently resolve or pick a winner: **ALL conflicting or dependent financial decisions (`Q-06`, `MVP-05`, `MVP-06`) MUST remain `OPEN` (unchecked in `FOUNDER_DECISIONS.md`) and `M1-G03` MUST remain `BLOCKED`** until Founder explicitly reconciles the signed terms into one consistent numeric set.

#### Decision Card `Q-06` (`FOUNDER_DECISIONS.md` §1.1 · `M1-G03` · `BLK-F09` · Prereq: Wave 1 `ADR-CORE` / `ADR-0031`/`0032` [SIGNED])
- **Decision ID:** **`Q-06`** (aligned to `GAP-06` in `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:16`)
- **Question:** What external provider billing reconciliation cadence, Risk Buffer percentage, and hard USD stop-loss rule should govern OPC OS to prevent unbudgeted upstream overrun?
- **Recommended option:** **Option A (Recommended Starter Pack):** **Daily (`24h`) billing reconciliation**, **`20%` Risk Buffer** (safe range `15%–25%`), and **hard automatic `StopCompany` on reaching the authoritative signed `MVP-05` daily or total pilot USD ceiling (Starter Pack default: `\$15.00` daily / `\$100.00` pilot when `MVP-05` Option A is also selected)** (also serving as the parent budget ceiling for Wave 3 `Q-04` live Codex probing).
- **Alternative:** **Option B (Custom Founder Parameters):** Specify exact reconciliation cadence, Risk Buffer %, and hard USD stop-loss ceiling below (or hold `Q-06`, keeping `M1-G03` & Wave 3 `Q-04` `BLOCKED`).
- **Technical consequences:** *Option A:* Aligns `settleUsage` `net_overspend` freezing (`budget.ts:1884,2587`), `quota-queue.ts` atomic rolling windows, and `StopCompany` with concrete operational guardrails against external billing lag. *Hold:* Blocks §5 quotas, `MVP-05/06`, and Wave 3 `Q-04`.
- **Business consequences:** *Option A:* Caps maximum financial exposure during M1/M3 controlled pilots while accounting for Magpie's `~5.4k` `prompt_tokens`/req baseline. *Hold:* Prevents launching any live-model pilot safely.
- **Evidence:** [Q06_QUOTA_MVP_BUDGET_BRIEF.md](./Q06_QUOTA_MVP_BUDGET_BRIEF.md); `budget.ts:1882-2590`; `quota-queue.ts:480-2773`; `m1-budget-and-quota.test.ts` (**9/9**); `ft-01-to-09-fault-matrix.test.ts` (`FT-01`); `phase-0-probe-report.md:64` (`inputTokens=5427`).
- **Explicit approval field:**
  - `[x]` **APPROVE Option A (Recommended Starter Pack: Daily `24h` Reconciliation + `20%` Risk Buffer + Automatic `StopCompany` at `MVP-05` Daily/Pilot USD Cap)**
  - `[ ]` **APPROVE Option B (Custom Founder Parameters):** Cadence: `________` | Risk Buffer: `____%` | Hard USD Ceiling: must match `MVP-05` daily/pilot caps (`\$________`)
  - `[ ]` **HOLD / DEFER `Q-06`**
  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10`

#### Decision Cards `QUOTA-01`–`QUOTA-04` (`FOUNDER_DECISIONS.md` §5 · `M1-G03` · `BLK-F07` · Prereqs: Wave 1 `ADR-0031`/`0032` [SIGNED], Wave 2 `Q-06`, `QUOTA-02 → QUOTA-03 → QUOTA-04`)
- **Decision IDs:** **`QUOTA-01`** (`max_agents`), **`QUOTA-02`** (`max_requests`), **`QUOTA-03`** (`max_queued`), **`QUOTA-04`** (`max_wait_ms`)
- **Question:** What **4 explicit finite non-negative integers** should initialize the first controlled tenant's `opc.agent_quota_policy` (preserving strict fail-closed missing-policy behavior in code)?
- **Recommended option:** **Option A (Recommended Pilot Starter Pack):** `max_agents = 5`, `max_requests = 3`, `max_queued = 10`, `max_wait_ms = 60000` ms (`60s`) — conservative single-company M1 pilot sizing matching Magpie's `~5.4k` `prompt_tokens`/req baseline without triggering upstream 429 cascades.
- **Alternative:** **Option B (Custom Founder Finite Non-Negative Integers):** Enter Founder's exact chosen finite non-negative integers in the table below (`0` = forbid; negative/blank/non-integer or out-of-bounds values rejected by `validateFiniteIntegerQuotaPolicy` at `governance.ts:78-88` & `guard.ts:12,93-122`: `0 .. 2,147,483,647` PG `int32` for `QUOTA-01..03`, `0 .. 9,007,199,254,740,991` `Number.MAX_SAFE_INTEGER` PG `bigint` for `QUOTA-04`).
- **Technical consequences:** *Approved integers:* Unlocks `bootstrapCompany` / `setQuotaPolicy` (`governance.ts:78-88,222,1020`) onboarding template while keeping zero hardcoded defaults in source code and enforcing `QTA-G01..G03`. *Hold/Blank/Out-of-Bounds:* Tenant onboarding stays fail-closed (`M1-G03` `BLOCKED`).
- **Business consequences:** *Approved integers:* Gives deterministic upper bounds on headcount, parallel API spend, and queue latency before any pilot runs. *Oversized values:* Risks upstream throttling and cost spikes.
- **Evidence:** [Q06_QUOTA_MVP_BUDGET_BRIEF.md](./Q06_QUOTA_MVP_BUDGET_BRIEF.md) §§2–3; `migrations/0001_m1_kernel.sql:632-641`; `governance.ts:78-88,222,738-772,1015-1020`; `guard.ts:12,93-122`; `quota-queue.ts:456-2773`; `m1-budget-and-quota.test.ts` (**9/9**); `batch5-multi-instance-fairness.test.ts` (**34/34**); `AGENT_QUOTA_CONTRACT.md:4-14` (`MANIFEST_MATCH`).
- **Explicit approval field (Either check Option A Starter Pack accepting all 4 recommended integers below, OR check each row with custom finite non-negative integers within exact kernel runtime bounds):**
  - `[x]` **APPROVE Option A (Recommended Starter Pack for All 4 §5 Quotas: `max_agents = 5`, `max_requests = 3`, `max_queued = 10`, `max_wait_ms = 60000` ms)** *(explicit finite non-negative integers signed by Founder; zero hardcoded defaults in code; `0` = forbid)*

| Selection | ID | Parameter | Semantic Rule (`0` = Forbid, Never Unlimited) | Policy Validation Bounds (`validateFiniteIntegerQuotaPolicy`) | Recommended *(Option A)* | Founder Approved Value *(Signed `2026-12-10`)* |
|---|---|---|---|---|---:|---|
| `[x]` | **`QUOTA-01`** | `max_agents` | Non-retired Agent headcount (`CREATED`, `ACTIVE`, `SUSPENDED`, `QUARANTINED`) | `0 .. 2,147,483,647` (`PG int32`, `assertNonNegativePgInt32`) | `5` | **`5`** *(Option A)* |
| `[x]` | **`QUOTA-02`** | `max_requests` | Concurrent gateway request slots (`RESERVED`, `HANDOFF_MARKED`, `UNKNOWN`) | `0 .. 2,147,483,647` (`PG int32`, `assertNonNegativePgInt32`) | `3` | **`3`** *(Option A)* |
| `[x]` | **`QUOTA-03`** | `max_queued` | Persistent waiting queue cap (`0` leases / `0` budget while queued) | `0 .. 2,147,483,647` (`PG int32`, `assertNonNegativePgInt32`) | `10` | **`10`** *(Option A)* |
| `[x]` | **`QUOTA-04`** | `max_wait_ms` | Queue wait timeout (`expires_at`, independent of `dispatch_expires_at`) | `0 .. 9,007,199,254,740,991` (`Number.MAX_SAFE_INTEGER`, PG `bigint`; usable pilot range `30,000–120,000` ms so `now + maxWaitMs` stays inside JS `Date` per `quota-queue.ts:1855` / `guard.ts:181`) | `60000` ms | **`60000` ms** *(Option A)* |

  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10`

#### Decision Card `MVP-05` (`FOUNDER_DECISIONS.md` §4-5 · `M1-G03` · `BLK-F09` · Prereq: `Q-06`)
- **Decision ID:** **`MVP-05`** (`OPC-OS-v4.0.0-draft/modules/32_MVP.md:11,25`)
- **Question:** Confirm the MVP accounting currency (`USD` / `MicroUsd` BigInt) and set explicit hard budget ceilings (per-task, daily, total controlled pilot) plus overrun buffer?
- **Recommended option:** **Option A (Recommended Starter Pack):** **`USD` (`MicroUsd` BigInt, `1 USD = 1,000,000 MicroUsd`)** — Per-Task **`\$2.00`**, Daily **`\$15.00`**, Total Controlled Pilot **`\$100.00`**, Overrun Buffer **`20%`** (aligned with `Q-06`).
- **Alternative:** **Option B (Custom Founder Parameters):** Specify exact currency, per-task, daily, total pilot ceilings, and overrun buffer below (or hold `MVP-05`).
- **Technical consequences:** *Option A:* Maps 1:1 to existing `bigint` `MicroUsd` `opc.envelope` conservation (`CHECK (cap = free + delegated + held + risk + actual)`) with zero ledger schema changes. *Alternative non-USD currency:* Requires FX conversion table before multi-currency provider billing.
- **Business consequences:** *Option A:* Establishes an explicit hard dollar ceiling (`\$100` total pilot / `\$15` daily / `\$2` per task) before any live-model spend occurs.
- **Evidence:** [Q06_QUOTA_MVP_BUDGET_BRIEF.md](./Q06_QUOTA_MVP_BUDGET_BRIEF.md) §§2.2, 3; `0001_m1_kernel.sql:254-279`; `budget.ts:921,1884`; `ft-01-to-09-fault-matrix.test.ts:251` (`FT-01`); `32_MVP.md:11,25` (`MANIFEST_MATCH`).
- **Explicit approval field:**
  - `[x]` **APPROVE Option A (Recommended Starter Pack: `USD`/`MicroUsd` BigInt — Per-Task `\$2.00` | Daily `\$15.00` | Total Pilot `\$100.00` | Overrun Buffer `20%`)**
  - `[ ]` **APPROVE Option B (Custom Founder Parameters):** Currency: `____` | Per-Task: `________` | Daily: `________` | Total Pilot: `________` | Buffer: must match `Q-06` Risk Buffer (`____%`)
  - `[ ]` **HOLD / DEFER `MVP-05`**
  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10`

#### Decision Card `MVP-06` (`FOUNDER_DECISIONS.md` §4-6 · `M1-G03` · `BLK-F09` · Prereqs: `Q-06`, `MVP-05`)
- **Decision ID:** **`MVP-06`** (`OPC-OS-v4.0.0-draft/modules/32_MVP.md:11`, `SPEC-M001`)
- **Question:** What quantitative failure-rate, cost-anomaly, quality-drop, and security circuit-breaker thresholds should trigger automatic pause, `SAFE_STOP`, or `StopCompany`?
- **Recommended option:** **Option A (Recommended Starter Pack):** **(1) `3` consecutive core task/step verification failures** → pause & human review; **(2) single-task spend `>= 2.0x` envelope OR any `net_overspend > 0` / daily USD cap hit** → immediate `SAFE_STOP` / `StopCompany`; **(3) verified pass rate `< 80%` over any rolling window of `>= 5` completed tasks** *(once Wave 3 `Q-10`/`MVP-04` rubric active)* OR any **`DeniedAuditPersistenceError` (HTTP `500`) / cross-tenant security anomaly** → immediate `StopCompany` + mandatory human review.
- **Alternative:** **Option B (Custom Founder Thresholds):** Specify exact failure streak, cost multiplier, quality floor, and security stop rules below (or hold `MVP-06`).
- **Technical consequences:** *Option A:* Gives concrete numeric thresholds for wiring `StopCompany` (`governance.ts:1196`) and `SAFE_STOP` (`provider_continuity_plan`) watchdogs during M1 execution.
- **Business consequences:** *Option A:* Prevents silent runaway loops, hidden budget blowups, or degraded output quality from continuing unattended.
- **Evidence:** [Q06_QUOTA_MVP_BUDGET_BRIEF.md](./Q06_QUOTA_MVP_BUDGET_BRIEF.md) §§2.2, 3; `governance.ts:1196-1232`; `waits.ts:590-614`; `bus.ts:1053-1120`; `batch5-deny-audit-security.test.ts` (**8/8**); `32_MVP.md:11` (`MANIFEST_MATCH`).
- **Explicit approval field:**
  - `[x]` **APPROVE Option A (Recommended Starter Pack: `3` Consecutive Failures → Pause; `>= 2.0x` Cost or `net_overspend > 0`/Daily Cap → `SAFE_STOP`/`StopCompany`; `< 80%` Rolling Pass Rate [`>= 5` Tasks] or `DeniedAuditPersistenceError`/Security Anomaly → Immediate `StopCompany`)**
  - `[ ]` **APPROVE Option B (Custom Founder Thresholds):** Failure Streak: `____` | Cost Multiplier: `____x` | Quality Floor: `____%` | Security Rule: `____________________`
  - `[ ]` **HOLD / DEFER `MVP-06`**
  - Founder Signature: `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | Date (UTC): `2026-12-10`

---

## 3. Master Wave 2 Mixed-Outcome Recording Receipt & Post-Approval Protocol

> **Execution, Mutual-Exclusion & Mixed-Outcome Protocol:**
> 1. **Authoritative Ledger & Recorder Role:** [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–6 is the **sole authoritative governance ledger**. Founder directly signs §6 (`RLS-PLAN-A` XOR `RLS-PLAN-B`), `ADR-0044`, `Q-07`, `Q-06`, §5 `QUOTA-01..04`, `MVP-05`, and `MVP-06`; `SEM-DEP-09` is signed by Founder directly by default or by a named M0 Lead strictly within a dated written Founder delegation recorded in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2. Upon receiving Founder's explicit signed Wave 2 instruction / receipt below, engineering is authorized **ONLY** to mirror valid, explicitly signed Wave 2 dispositions (and Founder's exact numeric parameters) into [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–6 and directly impacted governance registers. Engineering will **NOT** modify production code, promote `0011` RLS, touch `opc_dev`, fabricate numeric parameters, or enter M1.
> 2. **Strict Validation & Prerequisite Rules:**
>    - **§6 Mutual Exclusion:** Checking **both** `RLS-PLAN-A` and `RLS-PLAN-B` is invalid (`conflicted`); `M1-G04` stays `BLOCKED` until Founder selects exactly one.
>    - **Prerequisite Chain, Bounds & Financial Conflict Rules:**
>      - **`ADR-0044`:** Recording **`ADR-0044`** as complete requires a valid §6 selection **AND explicit resolution of all 8 Stage 1 dispositions** (including `#28 CloseEnvelope` retain-in-Stage-2 OR explicit deferral with a non-blank Target Milestone — deferring `#28` without a target milestone leaves `ADR-0044` and `M1-G02` `OPEN`/`BLOCKED`), while preserving `M1-G02`'s separate pre-M1 engineering proof requirements (`BLK-E02`: formal `ADR-0044` doc + `OPENAPI.yaml` + `#1 CreateTask` HTTP ID strip).
>      - **`SEM-DEP-09`:** Requires valid `Q-07` approval (completing `9/9` `SEM-DEP` and closing **`M1-G01`** ONLY when both `Q-07` and `SEM-DEP-09` are validly signed).
>      - **§5 Quota Runtime Bounds (`QUOTA-01..04`):** Requires valid `Q-06` approval AND explicit finite non-negative integers within exact kernel runtime bounds (`validateFiniteIntegerQuotaPolicy` at `governance.ts:78-88` & `guard.ts:12,93-122`). Any signed §5 quota value that is blank, negative, non-integer, or **outside its exact kernel runtime bound (`0..2147483647` for `max_agents`/`max_requests`/`max_queued`; `0..9007199254740991` for `max_wait_ms`)** is invalid — the affected §5 checkbox(es) **MUST remain unchecked (`OPEN`)** and **`M1-G03` MUST remain `BLOCKED`** until valid in-bounds integers are signed.
>      - **Authoritative Financial Field Ownership & Zero-Conflict Reconciliation (`Q-06`, `MVP-05`, `MVP-06`):** `Q-06` is authoritative for reconciliation cadence, Risk Buffer %, and the automatic `StopCompany` hard stop-loss mechanism (triggered at `MVP-05`'s daily/pilot hard ceiling); `MVP-05` is authoritative for accounting currency (`USD`/`MicroUsd`) and per-task/daily/pilot hard ceilings (inheriting `Q-06`'s Risk Buffer %); `MVP-06` is authoritative for quantitative circuit-breaker triggers tied to `MVP-05`'s daily/pilot ceilings. Whenever mixed Option A / Option B approvals across `Q-06`, `MVP-05`, and `MVP-06` specify conflicting Risk Buffer %, currencies, or hard stop-loss USD ceilings, engineering **MUST NOT** silently resolve or pick a winner: **ALL conflicting or dependent financial decisions (`Q-06`, `MVP-05`, `MVP-06`) MUST remain `OPEN` (unchecked in `FOUNDER_DECISIONS.md`) and `M1-G03` MUST remain `BLOCKED`** until Founder explicitly reconciles the signed terms into one consistent numeric set.
>    - **Wave 3 Barrier:** Wave 3 (`Q-04`, `Q-10`, `Q-15`, `MVP-01..04`) opens **ONLY** when all 11 actual Wave 2 sign-offs (`22/50` actionable sign-offs across Waves 1–2) are validly completed.
> 3. **What Remains Hard-Blocked Even After Full Wave 2 Sign-Off:**
>    - **Wave 3 Decisions (`7` ledger items):** `Q-04` (`M1-G06`), `Q-10 → MVP-04` & `Q-15 → MVP-01..04` (`M1-G07`).
>    - **Repo Admin Branch Protection (`M1-G08`):** `zcking2026-cpu` activating Option A Rulesets Mode 1 per [BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) (`EXIT 0`).
>    - **Post-Sign Pre-M1 Engineering Proofs:** `BLK-E02` (formal `ADR-0044` + `OPENAPI.yaml` + `#1 CreateTask` HTTP ID strip), `BLK-E03` (signed repository `THREAT_MODEL.md`), `BLK-E04` (budget-capped isolated live Codex probe after Wave 3 `Q-04`).
>    - **Live `0011` RLS Cutover (`BLK-E05`):** Scheduled at Founder's selected §6 milestone (**Plan A:** during M1 hardening before M1 exit; **Plan B:** immediate M1 non-superuser transition + mandatory full `0011` before M2 / 2nd tenant / Prod).

- **Wave 2 Decision Tally (Post-Approval):** **`11 / 11` actual Wave 2 sign-offs completed (`12/12` Wave 2 slots resolved; overall ledger `22/51` = `43.1%` raw, `22/50` = `44.0%` actionable; `M1-G01` & `M1-G03` CLOSED; `M1-G04` admission decision cleared [`RLS-PLAN-A`]; Wave 3 NOW OPEN)**
- **Master Wave 2 Mixed-Outcome Recording Receipt:**
  - `[x]` I confirm my Wave 2 decisions recorded across the cards above (including my single exclusive §6 choice of `RLS-PLAN-A` OR `RLS-PLAN-B`; my `ADR-0044` disposition with explicit resolution of all 8 Stage 1 dispositions incl. `#28 CloseEnvelope` retain-in-Stage-2 OR explicit non-blank Target Milestone; my `Q-07` and `SEM-DEP-09` dispositions; my conflict-free `Q-06` / `MVP-05` / `MVP-06` thresholds under single authoritative field ownership; and my 4 explicit finite non-negative §5 quota integers within `0..2147483647` / `0..9007199254740991`). I authorize engineering **ONLY** to mirror each valid, explicitly signed Wave 2 disposition into [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–6 and directly impacted governance registers (leaving `ADR-0044`/`M1-G02` `OPEN`/`BLOCKED` if `#28` lacks a disposition or Target Milestone, leaving invalid/out-of-bounds §5 quota checkboxes unchecked/`OPEN` and `M1-G03` `BLOCKED`, and leaving ALL conflicting/dependent `Q-06`/`MVP-05`/`MVP-06` entries `OPEN` and `M1-G03` `BLOCKED` on any financial conflict), close `M1-G01` once `Q-07` and `SEM-DEP-09` are validly signed, close `M1-G03` once `Q-06` / `QUOTA-01..04` / `MVP-05` / `MVP-06` are validly and consistently signed, clear the `M1-G04` admission decision (without executing live `0011` cutover or touching `opc_dev` in this documentation mirroring step), open **Wave 3** sign-off only when all 11 Wave 2 actual sign-offs complete, and keep **`M0 NOT_CLOSED / DO NOT ENTER M1`** until Wave 3, Branch Protection (`M1-G08`), and pre-M1 proofs (`BLK-E02..E04`) all complete.
  - **Founder Signature:** `zcking2026-cpu (Explicit Written Interactive Sign-Off — Wave 2 All Option A at 2026-12-10T12:28Z / 20:28+08:00)` | **Date (UTC):** `2026-12-10`
  - **Optional Written `SEM-DEP-09` Delegation (Must Also Be Recorded in `FOUNDER_DECISIONS.md` §2):** `None — Founder zcking2026-cpu signed SEM-DEP-09 directly (zero M0 Lead delegation used)`

---

## 4. Exact Founder Action List (Step-by-Step Wave 2 Execution Sequence)

1. **`[DONE — 2026-12-10, zcking2026-cpu]` Select §6 Database Isolation Path (`RLS-PLAN-A`, §2.1):** Approved **`RLS-PLAN-A`** (M1 Hardening 129-table `FORCE RLS` cutover as mandatory M1 exit / M2 entry gate + 4 vaulted DB roles with `opc_migrator` sole owner; `RLS-PLAN-B` left unchecked/mutex); clears `M1-G04` admission decision prerequisite (`opc_dev` untouched `0/129` RLS; `0011` staged only).
2. **`[DONE — 2026-12-10, zcking2026-cpu]` Ratify `ADR-0044` (§2.2):** Approved **Option A** (incremental `/api/*` alignment + Anti-Inflation Principle + all 8 recommended Stage 1 dispositions incl. `#1 CreateTask` HTTP `400` strip in `BLK-E02`, `#28 CloseEnvelope` Retain in Stage 2 M1 Hardening [kernel-internal], `#32` out-of-band vaulted human recovery principal break-glass, `#39` Option A strict `not_producer`); unlocks pre-M1 `BLK-E02` (`M1-G02` stays `BLOCKED` until `BLK-E02` passes CI).
3. **`[DONE — 2026-12-10, zcking2026-cpu]` Approve `Q-07`, Then Sign `SEM-DEP-09` (§2.3):** Approved **`Q-07` Option A** (Stratified Isolation Boundary + non-root pilot Linux host requirement + mandatory prod microVM/gVisor/Firecracker + pre-M1 `BLK-E03` `THREAT_MODEL.md`) and directly signed **`SEM-DEP-09` Option A** as Founder (zero M0 Lead delegation) — completing **`9/9` `SEM-DEP`** (`AUD-02`) and **CLOSING `M1-G01` (`VERIFIED / CLOSED`, `2026-12-10`)**.
4. **`[DONE — 2026-12-10, zcking2026-cpu]` Approve `Q-06`, Supply All 4 Finite §5 Quota Integers, & Approve `MVP-05`/`MVP-06` (§2.4):** Approved **Option A Pilot Starter Pack** (`Q-06`: `24h` + `20%` buffer + daily/pilot cap `StopCompany`; §5: `max_agents = 5`, `max_requests = 3`, `max_queued = 10`, `max_wait_ms = 60000` ms [zero hardcoded defaults in code]; `MVP-05`: `USD`/`MicroUsd` `\$2.00`/`\$15.00`/`\$100.00` + `20%`; `MVP-06`: `3` failures / `>= 2.0x` or `net_overspend > 0` / `< 80%` rolling or security stop) with zero financial conflict — **CLOSING `M1-G03` (`VERIFIED / CLOSED`, `2026-12-10`)**.
5. **`[DONE — 2026-12-10, zcking2026-cpu]` Confirm Master Wave 2 Receipt (§3):** Confirmed via explicit written interactive authorization (`2026-12-10T12:28Z` / `20:28+08:00`) and mirrored into [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–6 (`22` `[x]` / `29` `[ ]` = `51`; `44.0%` actionable) without modifying code, tests, migrations, or `opc_dev`.
6. **`[NEXT]` Advance to Wave 3, Repo Admin Branch Protection Mode 1, & Unlocked Pre-M1 Proofs:** Wave 3 (`0/7`: `Q-04`, `Q-10 → MVP-04`, `Q-15 → MVP-01..04`) is **NOW OPEN**; activate Branch Protection Mode 1 ([`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md), `M1-G08`); execute unlocked pre-M1 engineering proofs **`BLK-E02`** (`ADR-0044`/`OPENAPI.yaml`/`#1 CreateTask` ID strip) & **`BLK-E03`** (signed repository `THREAT_MODEL.md` + negative tests), followed by **`BLK-E04`** after Wave 3 `Q-04`.

---

## 5. Outstanding Risks Register (Active Even After Wave 2 Sign-Off)

| Risk ID / Gate | Severity | Current Verified Reality (`cdd1efb` / Run `#48537133309`; Wave 2 Signed `2026-12-10T12:28Z`) | Required Mitigation & Target Milestone |
|---|---|---|---|
| **`RISK-01` / `M1-G04`** | **CRITICAL** | **Wave 2 §6 `RLS-PLAN-A` SIGNED** (clears `M1-G04` admission decision); however `opc_dev` remains superuser `opc` with `0/129` RLS (`0011` staged candidate only; `105` `*.query` + `35` `withTransaction` + `1` `pool.connect()` + `GAP-RLS-03`). | Execute live `BLK-E05` 129-table `FORCE RLS` cutover + 4 vaulted DB roles (`opc_migrator` sole owner) during **M1 Hardening AFTER formal M0 closure** as mandatory M1 exit / M2 entry hard gate. |
| **`RISK-02` / `M1-G08`** | **HIGH** | Remote Branch Protection remains **`NOT_ACTIVE`** (`4/4` branches `protected: false` confirmed `2026-12-10T07:25Z`; `rulesets: []`). | Repo Admin `zcking2026-cpu` 3-step Mode 1 activation per [BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) (`EXIT 0`) prior to M0 closure. |
| **`RISK-03` / `M1-G05`** | **HIGH** | **Wave 2 `Q-07` Option A & `SEM-DEP-09` Option A SIGNED** (`M1-G01` CLOSED); however no signed repository `THREAT_MODEL.md` exists yet, M0/M1 Linux pilot hosts require non-root OPC runner user, and hardened Docker shares host Linux kernel. | Deliver pre-M1 `BLK-E03` signed repository `THREAT_MODEL.md` + negative tests (closes `M1-G05`) + mandatory prod microVM (Firecracker/Kata/gVisor) before untrusted multi-tenant production. |
| **`RISK-04` / `M1-G06`** | **HIGH** | **Wave 2 `Q-07` & `Q-06` SIGNED** (unlocking Wave 3 `Q-04`); offline `health` check (`--network=none --read-only`, `codex-cli 0.172.0`) passed (`supported`), while **9** live Codex CLI lifecycle capabilities (`start`, `status`, `events`, `checkpoint`, `resume`, `cancel`, `artifacts`, `usage`, `cleanup`) remain `unknown` (`0` default-CI live-model E2E). | Wave 3 `Q-04` (NOW OPEN) + pre-M1 `BLK-E04` budget-capped isolated live probe. |
| **`RISK-05` / `M1-G02`** | **MEDIUM** | **Wave 2 `ADR-0044` Option A SIGNED** (unlocking pre-M1 `BLK-E02`); 44-API matrix remains at `13/28/0/3`, `#1 CreateTask` global-PK `409` Oracle still open in code, `116` global UUID PKs, global `UNIQUE (account_fingerprint)`, and `BLK-E07` (`onDeniedAuditFailure` + `F-006`) pending. | Execute Stage 1 `BLK-E02` (`ADR-0044` + `OPENAPI.yaml` + `#1 CreateTask` HTTP `400` ID strip pre-M1 to close `M1-G02`) → Stage 2 (`BLK-E06`/`BLK-E07` + `#28` kernel-internal `closeEnvelope` before M1 exit) → Stage 3 composite PKs & tenant-scoped `account_fingerprint`. |
| **`RISK-06` / `Q-14`** | **MEDIUM** | `LocalExternalMcpConfigStore` PID lockfile and `FileExternalEpochAnchor` are single-host local FS only. | Cross-host epoch anchor (`Q-14`) & distributed config lock before multi-node/Prod. |
| **`RISK-07` / `M1-G07` / `M1-G10`** | **CRITICAL** | **Wave 2 `Q-06`/`QUOTA-01..04`/`MVP-05`/`MVP-06` SIGNED (`M1-G03` CLOSED)**; however `REAL_PRODUCTION_BUSINESS = 0`, `0` verified copyright whitelists (`Q-15`/`MVP-02`), `0` pre-registered holdout rubrics (`Q-10`/`MVP-04`), and production `actionAdapter` remains disabled (`blockUnconfiguredOutboundDispatch: true`). | Wave 3 `Q-10`/`Q-15`/`MVP-01..04` (NOW OPEN); §7 outbound remains fail-closed until explicit authorization. |
