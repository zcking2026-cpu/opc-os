# OPC OS — `Q-06`, §5 Tenant Quotas (`QUOTA-01..04`) & `MVP-05`/`MVP-06` Decision Brief

> ### Governance & Baseline Consistency Header (Wave 2 Founder Sign-Off Mirror — SIGNED `2026-12-10`)
> - **Repository HEAD / Audit Baseline SHA:** `cdd1efb3729854deb7e6cefa00de1de36c1aef05` (`cdd1efb`, `feat/v4-realignment-stage0-m0`; Wave 2 Founder Decision Preparation commit — zero code/test/migration edits; identical code/test/migration tree to Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`)
> - **Latest Verified Remote CI SHA:** `cdd1efb3729854deb7e6cefa00de1de36c1aef05` (GitHub Actions Run [`#48537133309`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48537133309), `app_id: 15368`, `2026-12-10T11:36:44Z–11:44:33Z`, **9/9 Checks `completed/success`** incl. `m1-budget-and-quota.test.ts` `9/9` & `batch5-multi-instance-fairness.test.ts` `34/34` PASS, `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Historical Prior CI (Preserved):** `4fa896c` Run [`#48509443383`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48509443383) (9/9 PASS), `d029372` Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) (9/9 PASS), `ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) (9/9 PASS), `e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (9/9 PASS), Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (9/9 PASS), Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) (9/9 PASS), and Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) (9/9 PASS; identical code/test/migration tree since `0c34c9f`)
> - **External v4.0.0 Archive Anchor (Verified):** ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` (matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231)), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; all cited archive sources verified `MANIFEST_MATCH`, `0` diffs)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (`OPC-OS-v4.0.0-draft`) + `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` (`EV-03`/`EV-06` Magpie `5427` inputTokens baseline; **`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Decision-Recording Boundary:** Pure Wave 2 Founder sign-off mirror — **zero** production code, test, migration, or `opc_dev` modifications; **zero** hardcoded default quota values in code (`5 / 3 / 10 / 60000 ms` are Founder's explicit Wave 2 signed tenant integers — missing policy MUST still fail closed and `0` = forbid).
> - **Current Governance Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | Founder sign-off **`22/51` (`43.1%` raw / `22/50` = `44.0%` actionable; Waves 1–2 COMPLETE)** | **`Q-06` / `QUOTA-01..04` / `MVP-05` / `MVP-06` Option A SIGNED `2026-12-10T12:28Z` (`zcking2026-cpu`, zero financial conflict)** | **`M1-G03` VERIFIED / CLOSED (`2026-12-10`)** | Wave 3 (`0/7`) NOW OPEN | Remote Branch Protection **`NOT_ACTIVE`** (`2026-12-10T07:25Z` authenticated `list_branches` confirmed `4/4` branches `protected: false`)

---

## 1. Decision Context, Scope & Verified v4.0.0 Source Provenance

This brief prepares all **7 financial, quota, and circuit-breaker ledger decisions** required to close **`M1-G03`** (`BLK-F07` & `BLK-F09` in [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)) in **Wave 2** (prerequisites: Wave 1 `ADR-CORE` — specifically `ADR-0031` & `ADR-0032` — both ratified **`Approved`** on `2026-12-10`):

1. **`Q-06`** (`FOUNDER_DECISIONS.md` §1.1): Provider billing reconciliation cadence, Risk Buffer percentage, and hard USD stop-loss threshold.
2. **`QUOTA-01`–`QUOTA-04`** (`FOUNDER_DECISIONS.md` §5): Four explicit **finite non-negative integers** for initial tenant onboarding (`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`).
3. **`MVP-05`** (`FOUNDER_DECISIONS.md` §4-5): Accounting currency (`USD` / `MicroUsd` BigInt), per-task / daily / total pilot hard budget caps, and overrun buffer.
4. **`MVP-06`** (`FOUNDER_DECISIONS.md` §4-6): Quantitative circuit-breaker thresholds triggering `StopCompany` / `SAFE_STOP` / experiment pause.

### 1.1 Verified v4.0.0 Archive Source Provenance (`MANIFEST_MATCH`, `0` Diffs)

| Archive Source File & Verified Lines | Verified File SHA-256 (Matched Against `FILE_MANIFEST.json`) | Verified Content Anchor |
|---|---|---|
| `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:16` | `e7f6e8e19acb89948b521f93b0cb15f895a2c3565fed71fb92331b53e2af8960` | `Q-06 / GAP-06` (`M0/M1`): atomic reservation limits new commitments, cannot eliminate remote actual overrun liability; keep risk buffer & reconciliation |
| `OPC-OS-v4.0.0-draft/architecture/ARCHITECTURE_GAPS.md:23` | `0f340232cc7af120d862f3820998d502b40116055f126384f4486bd14f827c87` | `GAP-06` (`P0/财务`) |
| `OPC-OS-v4.0.0-draft/engineering/AGENT_QUOTA_CONTRACT.md:4-14,20-34` | `32d39d6de756a0a5b5bbd4659f7d2c39f6a0baa7cc4892af9d533749fa2ffd79` | 4 distinct quota dimensions; **`5/3/10` strictly illustrative (non-default)**; `0` = forbid (NOT unlimited); missing policy fail-closed |
| `OPC-OS-v4.0.0-draft/engineering/QUOTA_GATES.yaml:1-40` | `19d28eb5dbc6c1b942a7cf4bdd9b3a7205f0719eaf53e475bec1679d3426b384` | `QTA-G01`..`QTA-G06` verification criteria |
| `OPC-OS-v4.0.0-draft/modules/32_MVP.md:11,17,25,32` | `13ed65d205cda10ed0020e2316cdffb25b1bf7274347fd8b5ed35a57a5843159` | MVP business contract budget, limits, stop conditions; *"不能用聊天示例填生产参数"* |
| `OPC-OS-v4.0.0-draft/architecture/adr/0031.md:2` | `40ef2e48a620974b664b3cdd679e9bc9f58ebdc5234dd5e9267bf81954cff16c` | Agent headcount & gateway request concurrency (ratified `Approved` Wave 1) |
| `OPC-OS-v4.0.0-draft/architecture/adr/0032.md:2` | `89f42c83099d93d8d2adeca1a41d571271f2a341298e45fe7f4eb166813b0c41` | Multi-dimensional `CONCURRENCY`/`RPM`/`TPM` & independent deadlines (ratified `Approved` Wave 1) |

---

## 2. Verified Live Implementation & Empirical Telemetry (`cdd1efb` / Run `#48537133309`)

### 2.1 Fail-Closed Quota & Concurrency Engine
- **Zero Default Schema (`migrations/0001_m1_kernel.sql:632-641`):** `opc.agent_quota_policy` requires `max_agents integer NOT NULL CHECK (max_agents >= 0)`, `max_requests integer NOT NULL CHECK (max_requests >= 0)`, `max_queued integer NOT NULL CHECK (max_queued >= 0)`, `max_wait_ms bigint NOT NULL CHECK (max_wait_ms >= 0)` with **zero SQL defaults**.
- **Strict Validation & Fail-Closed Admission:** [`validateFiniteIntegerQuotaPolicy`](../../packages/kernel/src/services/governance.ts#L78-L88) enforces finite non-negative PG `int32` (`max_agents`, `max_requests`, `max_queued`) and safe integer (`max_wait_ms`) in `bootstrapCompany` (`:222`) & `setQuotaPolicy` (`:1015-1020`). Confirmed **`0` hardcoded `5/3` defaults** in `packages/*/src` and `apps/`; `createPrincipal` (`governance.ts:738-772`), `lockQuotaPolicyForUpdate` (`quota-queue.ts:456-478`), and `hr-compiler.ts:2095-2149` all fail closed when policy is absent.
- **Rolling-Window Conservation & `UNKNOWN` Slot Retention:** [`packages/kernel/src/services/quota-queue.ts`](../../packages/kernel/src/services/quota-queue.ts) (`:480-2773`) derives joint `CONCURRENCY`/`RPM`/`TPM` admission strictly from `company_guard FOR UPDATE` + post-lock PostgreSQL `clock_timestamp()` (Batch 5.3.1 fix), holds `RESERVED`/`HANDOFF_MARKED`/`UNKNOWN` slots until terminal verification, separates queue wait deadline (`expires_at`) from reserved dispatch TTL (`dispatch_expires_at`), and cleans unstarted reserved tickets safely during `READ_ONLY`/`SAFE_STOP` (`harness.ts:1528-1550`, `bus.ts:1059-1120`).
- **Proven CI Suites:** [`tests/integration/m1-budget-and-quota.test.ts`](../../tests/integration/m1-budget-and-quota.test.ts) (**9/9 PASS**), [`tests/integration/batch5-multi-instance-fairness.test.ts`](../../tests/integration/batch5-multi-instance-fairness.test.ts) (**34/34 PASS**), [`packages/domain/test/quota.test.ts`](../../packages/domain/test/quota.test.ts) (**8/8 PASS**), [`tests/integration/m2-hr-compiler-and-retirement.test.ts`](../../tests/integration/m2-hr-compiler-and-retirement.test.ts) (**5/5 PASS**).

### 2.2 `MicroUsd` Budget Conservation & Emergency Stop
- **Exact Integer Conservation (`migrations/0001_m1_kernel.sql:254-279`):** `opc.envelope` enforces `CHECK (cap = free + delegated + held + risk + actual)` (`:276`) using `bigint` `MicroUsd` (`1 USD = 1,000,000 MicroUsd`).
- **Truthful Overspend Accounting (`packages/kernel/src/services/budget.ts:1882-2590`):** `settleUsage` never truncates actual charges — any overrun beyond `held`/`risk` is recorded truthfully into `net_overspend` and sets `frozen = true` (plus freezes `opc.budget_account` when cumulative `allocated + net_overspend` exceeds `total_cap` at `:2587`). Verified by `FT-01` (`tests/integration/ft-01-to-09-fault-matrix.test.ts:251`, 9/9 PASS) and `packages/domain/test/budget.test.ts`.
- **Emergency Stop & Continuity Freeze:** `stopCompany` (`packages/kernel/src/services/governance.ts:1196-1232`) synchronously increments `company_guard.stop_epoch` and sets `stopped = true`, fencing all new claims, heartbeats, waits, and action commits; `provider_continuity_plan` `SAFE_STOP` / `READ_ONLY` freezes `wakeDueWaits` (`waits.ts:590-614`) and `CommandBus` (`bus.ts:1053-1120`).
- **Empirical Model Telemetry Baseline ([`docs/evidence/phase-0-probe-report.md:54-65`](../evidence/phase-0-probe-report.md#L54-L65)):** Live Magpie probe (`codex/gpt-6.2-sol`) consumed **`5,427` `inputTokens`** (`~5.4k` `prompt_tokens`) and `5` `outputTokens` in `2,026 ms` for a minimal health check — proving that multi-turn agent steps with 8-layer context rapidly consume tens of thousands of tokens per task and warrant conservative initial concurrency (`max_requests`), daily hard caps, and Risk Buffer (`15%–25%`).

### 2.3 Honest Residual Limitations (Zero Concealment)
- **External Shared Provider Quotas Are Approximate (`ADR-0032`):** Requests made outside OPC OS on the same upstream API key cannot be observed by OPC OS — hence the mandatory `Q-06` Risk Buffer and periodic provider billing reconciliation.
- **Child-Envelope Overrun Freeze Propagation (`AUD-05`/`H01`):** `budget.ts:settleUsage` (`:1884`) freezes the overrun child envelope and freezes `budget_account` when total cap is breached, without yet propagating freeze across sibling envelopes under an unbreached parent (tracked for M1/M2 hardening).
- **Automated Circuit-Breaker Wiring:** `StopCompany` and `SAFE_STOP` state machines are built and tested, but Founder's quantitative `MVP-06` thresholds must be wired into runtime alerting/watchdogs during M1 after Founder signs the numbers below.

---

## 3. Recommended Conservative Starter Parameters vs Custom Founder Inputs

> [!IMPORTANT]
> **Anti-Fabrication & Non-Default Rule (`AGENT_QUOTA_CONTRACT.md:10`, `32_MVP.md:25`):** The **"Recommended Starter Pack"** values below are **engineering sizing recommendations ONLY** grounded in the `~5.4k` `prompt_tokens`/req probe baseline and M1 controlled single-company scope. They are **NOT** hardcoded defaults, **NOT** pre-selected, and **NOT** active until Founder explicitly approves them OR writes custom values in the blank fields below. Setting any §5 quota parameter to **`0`** strictly **forbids** new agent creation / new gateway requests / queuing (never means unlimited).

> **Authoritative Financial Field Ownership & Zero-Conflict Reconciliation Rule (`Q-06`, `MVP-05`, `MVP-06`):**
> 1. **Single Authoritative Field Ownership:**
>    - **`Q-06`** is authoritative for: external provider billing **reconciliation cadence**, the canonical **Risk Buffer %**, and the **automatic `StopCompany` hard stop-loss mechanism** (which triggers on reaching the authoritative `MVP-05` daily or total pilot hard ceiling; under the Option A Starter Pack when `MVP-05` Option A is also selected, that ceiling is `\$15.00` daily / `\$100.00` pilot).
>    - **`MVP-05`** is authoritative for: **accounting currency** (`USD` / `MicroUsd` BigInt) and the canonical **per-task, daily, and total controlled pilot hard budget ceilings** (inheriting/referencing `Q-06`'s authoritative Risk Buffer % rather than introducing an independent conflicting percentage).
>    - **`MVP-06`** is authoritative for: the quantitative **circuit-breaker triggers** (failure streak, cost-anomaly multiplier, rolling pass-rate floor, security stop rules), tied directly to `MVP-05`'s authoritative daily/pilot ceilings.
> 2. **Fail-Closed Conflict-Reconciliation Rule:** Whenever mixed Option A / Option B approvals across `Q-06`, `MVP-05`, and `MVP-06` specify conflicting Risk Buffer %, currencies, or hard stop-loss USD ceilings (for example, `Q-06` Option A `20%` / `\$15`–`\$100` alongside `MVP-05` Option B `10%` / `\$25`), engineering **MUST NOT** silently resolve or pick a winner: **ALL conflicting or dependent financial decisions (`Q-06`, `MVP-05`, `MVP-06`) MUST remain `OPEN` (unchecked in `FOUNDER_DECISIONS.md`) and `M1-G03` MUST remain `BLOCKED`** until Founder explicitly reconciles the signed terms into one consistent numeric set.

| Ledger Item | Parameter / Policy | Engineering Recommended Starter Value *(Option A)* | Safe Sizing Range | Hard Constraints & Meaning |
|---|---|---|---|---|
| **`Q-06`** (`§1.1`) | Provider billing reconciliation cadence, Risk Buffer %, hard stop-loss | **Daily (`24h`) reconciliation** + **`20%` Risk Buffer** + **automatic `StopCompany` at `MVP-05` daily (`\$15`) or total pilot (`\$100`) USD ceiling** | `24h` cadence; `15%–25%` buffer | Protects against billing lag & external token overrun; caps Wave 3 `Q-04` live Codex probe budget (e.g. `<= \$5–\$10` sub-cap) |
| **`QUOTA-01`** (`§5-1`) | **`max_agents`** (non-retired headcount) | **`5`** | `3–5` (controlled M1 pilot) | Exact kernel bound **`0 .. 2,147,483,647`** (finite non-negative PG `int32`, `assertNonNegativePgInt32` in `governance.ts:83` / `guard.ts:12,113-122`); includes `CREATED`/`ACTIVE`/`SUSPENDED`/`QUARANTINED` (dormant agents count; `0` = forbid new agents) |
| **`QUOTA-02`** (`§5-2`) | **`max_requests`** (concurrent gateway slots) | **`3`** | `2–3` (aligned to ~`5.4k` prompt baseline) | Exact kernel bound **`0 .. 2,147,483,647`** (finite non-negative PG `int32`, `assertNonNegativePgInt32` in `governance.ts:84` / `guard.ts:12,113-122`); `RESERVED`/`HANDOFF_MARKED`/`UNKNOWN` all hold slots until terminal proof (`0` = forbid new gateway calls) |
| **`QUOTA-03`** (`§5-3`) | **`max_queued`** (durable waiting queue cap) | **`10`** | `8–10` | Exact kernel bound **`0 .. 2,147,483,647`** (finite non-negative PG `int32`, `assertNonNegativePgInt32` in `governance.ts:85` / `guard.ts:12,113-122`); queued tickets hold `0` leases and `0` speculative budget (`0` = no waiting queue; full returns `429`/`RESOURCE_BUSY`) |
| **`QUOTA-04`** (`§5-4`) | **`max_wait_ms`** (queue wait timeout) | **`60000` ms** (`60s`) | `30000–120000` ms *(usable pilot range)* | Policy validation bound **`0 .. 9,007,199,254,740,991`** (finite non-negative JS safe integer / `Number.MAX_SAFE_INTEGER`, PG `bigint`, `assertNonNegativeSafeInt` in `governance.ts:86` / `guard.ts:93-101`); strictly queue wait TTL (`expires_at`), independent of reserved `dispatch_expires_at`. *Operational deadline note:* `quota-queue.ts:1855` derives `expires_at` from `now + maxWaitMs` and `guard.ts:181` parses timestamps via JS `Date`, so usable pilot wait durations MUST stay well below the validation ceiling (e.g., `30,000–120,000` ms) to avoid invalid `Date` timestamps |
| **`MVP-05`** (`§4-5`) | Accounting currency & hard budget ceilings | **`USD` (`MicroUsd` BigInt)**: Per-Task **`\$2.00`** (`2,000,000`), Daily **`\$15.00`** (`15,000,000`), Total Pilot **`\$100.00`** (`100,000,000`), Overrun Buffer **`20%`** | Per-Task `\$1–\$5`; Daily `\$10–\$25`; Pilot `\$50–\$150` | Matches live `opc.envelope` `MicroUsd` BigInt ledger (`1 USD = 1,000,000 MicroUsd`); establishes hard financial ceiling before Wave 3 `Q-04` live probe |
| **`MVP-06`** (`§4-6`) | Stop / `SAFE_STOP` / pause circuit-breaker thresholds | **(1) `3` consecutive core task/step verification failures** → pause & human review; **(2) single-task spend `>= 2.0x` envelope OR any `net_overspend > 0` / daily USD cap hit** → `SAFE_STOP` / `StopCompany`; **(3) verified pass rate `< 80%` over rolling `>= 5` tasks** *(once `Q-10`/`MVP-04` rubric active)* OR any **`DeniedAuditPersistenceError` (HTTP `500`) / cross-tenant security anomaly** → immediate `StopCompany` | Failure streak `2–5`; cost anomaly `1.5x–2.5x`; pass rate floor `75%–85%` | Provides objective, non-subjective safety triggers so runaway loops or degraded outputs halt automatically |

---

## 4. Recorded Founder Approval Blocks (Signed All Option A, `2026-12-10T12:28Z` — Mirrored in `WAVE2_FOUNDER_DECISION_PACKAGE.md` §2.4 & `FOUNDER_DECISIONS.md` §§1, 4, 5)

### 4.1 `Q-06` (`FOUNDER_DECISIONS.md` §1.1 · `M1-G03` · `BLK-F09`)
- `[x]` **APPROVE Option A (Recommended Starter Pack):** Daily (`24h`) billing reconciliation + **`20%` Risk Buffer** + hard automatic `StopCompany` on daily/pilot USD ceiling (aligned with `MVP-05`: `\$15.00` daily / `\$100.00` pilot).
- `[ ]` **APPROVE Option B (Custom Founder Parameters):** Reconciliation cadence: `________` | Risk Buffer: `____%` | Hard USD stop-loss ceiling: must match `MVP-05` daily/pilot caps (`\$________`)
- `[ ]` **HOLD / DEFER `Q-06`** *(keeps `M1-G03`, `QUOTA-01..04`, `MVP-05/06`, and Wave 3 `Q-04` `BLOCKED`)*
- **Founder Signature:** `zcking2026-cpu (Explicit Written Interactive Sign-Off)` | **Date (UTC):** `2026-12-10`

### 4.2 §5 Four Finite Tenant Quota Integers (`QUOTA-01..04` · `M1-G03` · `BLK-F07` · Prereq: `Q-06`)
*(Signed Option A explicit finite non-negative integers recorded below — zero hardcoded defaults in code; `0` = forbid; mirrored in [WAVE2_FOUNDER_DECISION_PACKAGE.md §2.4](./WAVE2_FOUNDER_DECISION_PACKAGE.md#L193):)*

| Selection | ID | Parameter | Policy Validation Bounds (`validateFiniteIntegerQuotaPolicy`) | Recommended Starter *(Option A)* | Founder Approved Finite Non-Negative Integer *(Signed `2026-12-10`)* |
|---|---|---|---|---|---|
| `[x]` | **`QUOTA-01`** | `max_agents` | `0 .. 2,147,483,647` (`PG int32`, `assertNonNegativePgInt32`) | `5` | **`5`** |
| `[x]` | **`QUOTA-02`** | `max_requests` | `0 .. 2,147,483,647` (`PG int32`, `assertNonNegativePgInt32`) | `3` | **`3`** |
| `[x]` | **`QUOTA-03`** | `max_queued` | `0 .. 2,147,483,647` (`PG int32`, `assertNonNegativePgInt32`) | `10` | **`10`** |
| `[x]` | **`QUOTA-04`** | `max_wait_ms` | `0 .. 9,007,199,254,740,991` (`Number.MAX_SAFE_INTEGER`, PG `bigint`; usable pilot range `30,000–120,000` ms so `now + maxWaitMs` stays inside JS `Date` per `quota-queue.ts:1855` / `guard.ts:181`) | `60000` ms | **`60000` ms** |

- **Strict §5 Quota Recording Rule (`governance.ts:78-88` & `guard.ts:12,93-122`):** Any signed §5 quota value that is blank, negative, non-integer, or **outside its exact kernel runtime bound (`0..2147483647` for `max_agents`/`max_requests`/`max_queued`; `0..9007199254740991` for `max_wait_ms`)** is invalid — the affected §5 checkbox(es) **MUST remain unchecked (`OPEN`)** and **`M1-G03` MUST remain `BLOCKED`** until valid in-bounds integers are signed. *(All 4 signed values `5`, `3`, `10`, `60000` ms verified strictly within runtime bounds.)*
- **Founder Signature:** `zcking2026-cpu (Explicit Written Interactive Sign-Off — Option A Explicit Finite Non-Negative Integers; Zero Hardcoded Defaults in Code)` | **Date (UTC):** `2026-12-10`

### 4.3 `MVP-05` & `MVP-06` (`FOUNDER_DECISIONS.md` §4-5 & §4-6 · `M1-G03` · `BLK-F09` · Prereq: `Q-06`)
- **`MVP-05` (Currency & Hard Budget Caps):**
  - `[x]` **APPROVE Option A (Recommended Starter Pack):** `USD` (`MicroUsd` BigInt) — Per-Task `\$2.00` | Daily `\$15.00` | Total Pilot `\$100.00` | Overrun Buffer `20%`.
  - `[ ]` **APPROVE Option B (Custom Founder Parameters):** Currency: `____` | Per-Task: `________` | Daily: `________` | Total Pilot: `________` | Buffer: must match `Q-06` Risk Buffer (`____%`)
  - `[ ]` **HOLD / DEFER `MVP-05`**
- **`MVP-06` (Circuit-Breaker & Stop Thresholds):**
  - `[x]` **APPROVE Option A (Recommended Starter Pack):** `3` consecutive core failures → pause; `>= 2.0x` envelope spend or `net_overspend > 0` / daily cap hit → `SAFE_STOP` / `StopCompany`; rolling `< 80%` pass rate (`>= 5` tasks) or `DeniedAuditPersistenceError` / security anomaly → immediate `StopCompany`.
  - `[ ]` **APPROVE Option B (Custom Founder Thresholds):** Consecutive failures: `____` | Cost anomaly multiplier: `____x` | Quality floor: `____%` | Security stop rule: `____________________`
  - `[ ]` **HOLD / DEFER `MVP-06`**
- **Strict Financial Conflict-Reconciliation Recording Rule (`Q-06`, `MVP-05`, `MVP-06`):** Under the single authoritative field ownership rule in §3 above, whenever mixed Option A / Option B approvals across `Q-06`, `MVP-05`, and `MVP-06` specify conflicting Risk Buffer %, currencies, or hard stop-loss USD ceilings, engineering **MUST NOT** silently resolve or pick a winner: **ALL conflicting or dependent financial decisions (`Q-06`, `MVP-05`, `MVP-06`) MUST remain `OPEN` (unchecked in `FOUNDER_DECISIONS.md`) and `M1-G03` MUST remain `BLOCKED`** until Founder explicitly reconciles the signed terms into one consistent numeric set. *(Zero financial conflict verified across signed Option A `Q-06` / `MVP-05` / `MVP-06`; together with `QUOTA-01..04`, **CLOSES `M1-G03`**.)*
- **Founder Signature:** `zcking2026-cpu (Explicit Written Interactive Sign-Off — Zero Financial Conflict; CLOSES M1-G03)` | **Date (UTC):** `2026-12-10`
