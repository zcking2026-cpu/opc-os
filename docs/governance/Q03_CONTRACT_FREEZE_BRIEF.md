# OPC OS — Q-03 Contract Freeze Brief: 11 Task Message Types & 16 Harness Operations

> ### Governance & Baseline Consistency Header (Wave 1 Founder Sign-Off Mirror)
> - **Repository HEAD / Audit Baseline SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (`d029372`, `feat/v4-realignment-stage0-m0`; Wave 1 Final Decision Readiness commit, mirrored after explicit Founder sign-off on `2026-12-10T08:31Z`)
> - **Latest Verified Remote CI SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (GitHub Actions Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984), `app_id: 15368`, `2026-12-10T08:05:22Z–08:13:26Z` = `8m 04s`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Historical Prior CI (Preserved):** `ed51f734e3deffa9101227b8c3d947eb3632d67a` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) (`2026-12-10T04:38:27Z–04:46:26Z`, **9/9 PASS**), `e5c6d27741abe00f91cdba443f6d63aa5614a3f4` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) (`2026-12-10T02:16:54Z–02:27:04Z`, **9/9 PASS**), and Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`2026-12-09T16:22:22Z–16:30:19Z`, **9/9 PASS**; identical code/test/migration tree)
> - **External v4.0.0 Archive Anchor (Verified):** ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347` (matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231)), `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries; `23/23` cited archive sources `MANIFEST_MATCH`)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` (primary `OPC-OS-v4.0.0-draft` source inspection) + `STATIC` + `UNIT_MOCK` + `GITHUB_ACTIONS_PG16_CI` (**`REAL_PRODUCTION_BUSINESS = 0`**)
> - **Founder Sign-Off Mirror (`2026-12-10T08:31Z`):** Founder **`zcking2026-cpu`** explicitly approved **`Q-03` Option A** (freeze at `11` Task Message Types and `16` Harness Operations; close `CONF-V4-06`; zero fabricated entries; mirrored from [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.2 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1); **zero** code, test, or migration modifications.
> - **Current Governance Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | Founder sign-off **`21.6% (11/51)`** (Wave 1 `11/11` COMPLETE; Wave 2 `0/12` OPEN; `M1-G01` still `BLOCKED` pending Wave 2 `SEM-DEP-09`) | Remote Branch Protection **`NOT_ACTIVE`** (`2026-12-09T17:31:23Z` 6-endpoint / 4-branch rulesets capture, corroborated `17:54:01Z`; `16:51:51Z` initial 3-branch capture; `2026-12-10T07:25Z` authenticated `list_branches` confirmed `4/4` branches `protected: false`)

---

## 1. Decision Context & Constitutional Anti-Fabrication Rule

- **Decision ID:** **`Q-03`** (aligned to `GAP-03` in `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:13` and conflict **`CONF-V4-06`** in [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md))
- **Wave Placement & Priority:** **Wave 1 — Priority 2 (Parallel DAG Root Node, in-degree `0`)**; hard M0/M1 admission gate (`M1-G01`, `BLK-F02` in [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)). Unlocks `ADR-CORE` (notably `ADR-0035` and `ADR-0043`) and closes `CONF-V4-06`.
- **Original v4.0.0 Open Question (`OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:13`):**
  > *"Q-03 / GAP-03 | 消息/指令计数冲突 | 历史称 12/17，实际清单 11/16；禁止虚构缺项；冻结列出的 11/16；只有新证据或明确提案才增项 | M0"*
- **Hard Rule:** **Do NOT invent a missing 12th task message type or a missing 17th Harness operation.** Every count below is verified directly against the original `OPC-OS-v4.0.0-draft` design package and the live `opc-os` repository.

---

## 2. Verified Original v4.0.0 Enumerations & Source Locations

### 2.1 The 11 Task Message Types (Exact Original Enumeration)
- **Authoritative v4.0.0 Design Sources:**
  - `OPC-OS-v4.0.0-draft/modules/04_TASK_PROTOCOL.md:15-17` ("已列任务消息类型（11种）") and `:36-52` (full 11-row state/precondition/failure contract table, `SR-01`)
  - `OPC-OS-v4.0.0-draft/MASTER_DESIGN.md:38` ("11 种已列消息与 Harness 16 种已列操作分离")
  - `OPC-OS-v4.0.0-draft/agent-specification/09_ENGINEERING_CONTRACT.md:24` ("不新增与 11 消息 / 16 操作冲突的枚举")
  - `OPC-OS-v4.0.0-draft/engineering/tests/test_audit_contracts.py:18` (programmatic v4.0.0 contract check asserting `11种` in `TASK-002`)

| # | Task Message Type | Original v4.0.0 Semantics (`04_TASK_PROTOCOL.md:17,40-52`) | Live Code Status (`d029372`; identical code/test/migration tree to `ed51f73`, `e5c6d27` & `0c34c9f`) |
|---:|---|---|---|
| 1 | **`DELEGATE`** | Create scoped child task while parent retains accountability; insufficient authority/budget blocks creation. | Present in `TASK_PROTOCOL_MESSAGE_TYPES` & PG `CHECK` (`0002:347-367`); tested in `m2-mailbox-and-handoff.test.ts` |
| 2 | **`TRANSFER`** | Two-way confirmed ownership transfer via CAS; rejection/timeout keeps original owner responsible (no ownerless window). | Present in enum & PG `CHECK`; per-type CAS handler not yet wired to runtime |
| 3 | **`REQUEST`** | Cross-organization service request routed via LCA; unavailable service returns `BLOCKED` to requester. | Present in enum & PG `CHECK`; emitted by `packages/org/src/lca-router.ts:753,1571` |
| 4 | **`ESCALATE`** | Upward escalation to authorized superior with explicit blocking evidence; root remains `BLOCKED` (no infinite recursion). | Present in enum & PG `CHECK` |
| 5 | **`RESOURCE`** | Budget-linked resource request; request != admission; denial waits or exits. | Present in enum & PG `CHECK` |
| 6 | **`RECRUIT`** | Capability-gap staffing proposal to HR with reuse-search evidence; proposal != grant. | Present in enum & PG `CHECK` |
| 7 | **`APPROVAL`** | Immutable action-hash / scope / deadline approval request; parameter mutation or expiry invalidates approval. | Present in enum & PG `CHECK` |
| 8 | **`PROPOSAL`** | Change proposal carrying scope, baseline, and verification method; never takes production effect directly. | Present in enum & PG `CHECK`; tested in `m2-mailbox-and-handoff.test.ts` |
| 9 | **`RESULT`** | Deliverable + verification evidence submission moving work to `VERIFYING`; independent requester verification required. | Present in enum & PG `CHECK`; emitted by `packages/org/src/lca-router.ts:2243` |
| 10 | **`EVENT`** | Verifiable factual notification carrying **zero** implicit execution authorization; deduplicated on redelivery. | Present in enum & PG `CHECK`; tested in `m2-mailbox-and-handoff.test.ts` |
| 11 | **`CANCEL`** | Authorized revocation request entering `CANCELLING` first; shared consumers and in-flight actions reconciled separately. | Present in enum & PG `CHECK`; tested in `m2-mailbox-and-handoff.test.ts` |

- **Exact Count Confirmed:** **`11`** (no 12th message type exists anywhere in `OPC-OS-v4.0.0-draft` or live code).

---

### 2.2 The 16 Harness Operations (Exact Original Enumeration)
- **Authoritative v4.0.0 Design Sources:**
  - `OPC-OS-v4.0.0-draft/agent-specification/schemas/AgentManifest.json:146-170` (`allowed_operations.items.enum` — explicit authoritative JSON Schema enum of **16** operations)
  - `OPC-OS-v4.0.0-draft/agent-specification/HARNESS_OPERATION_MAP.yaml:1-195` (`enum_authority: AgentManifest.json allowed_operations.items.enum` — port, kind, first package, candidate/observation fields, canonical command for all 16 ops)
  - `OPC-OS-v4.0.0-draft/modules/05_AGENT_RUNTIME.md:19, 34-55` (full 16-row operation guard table, `SR-01`)
  - `OPC-OS-v4.0.0-draft/sources/prior-design/MASTER-DESIGN.md:295` (even the earlier `P1` master design explicitly enumerated **only 16** operations!)
  - `OPC-OS-v4.0.0-draft/architecture/adr/0035.md:2` ("保留原 16 种操作") & `engineering/tests/test_audit_contracts.py:18` (asserting `16指令` and rejecting `17指令` in `HND-012`)

| # | Harness Operation | Kind (`HARNESS_OPERATION_MAP.yaml`) | First Pkg | Canonical Command (`HARNESS_OPERATION_MAP.yaml`) | Summary Guard (`05_AGENT_RUNTIME.md:38-55`) |
|---:|---|---|---|---|---|
| 1 | **`RETRIEVE`** | `READ` | `PK08` | `null` | ACL/freshness-filtered retrieval; missing evidence returned explicitly |
| 2 | **`LOAD_SKILL`** | `READ` | `PK08` | `null` | Resolve pinned authorized Skill version; expired/unauthorized executable parts blocked |
| 3 | **`DISCOVER`** | `READ` | `PK08` | `null` | Authorized capability descriptors only; unauthorized capabilities never leaked |
| 4 | **`CALL`** | `EFFECT` | `PK07` | `PrepareAction` | Immutable action candidate / controlled read; external effects require `COMMIT` + ledger; timeout → `UNKNOWN` |
| 5 | **`PLAN`** | `PROPOSE` | `PK08` | `null` | Propose candidate plan version; cannot mutate root acceptance criteria |
| 6 | **`DELEGATE`** | `COMMAND` | `PK10` | `CreateTask` | Scoped child task contract; cannot expand parent authority or budget |
| 7 | **`SPAWN`** | `PROPOSE` | `PK11` | `null` | HR-controlled staffing proposal only; never creates identities/instances directly |
| 8 | **`ESCALATE`** | `COMMAND` | `PK08` | `null` | Upward escalation receipt with diagnostic evidence; root without superior becomes `BLOCKED` |
| 9 | **`REQUEST`** | `COMMAND` | `PK10` | `null` | Cross-org LCA service request respecting return-scope boundaries |
| 10 | **`WAIT`** | `YIELD` | `PK08` | `RegisterWait` | Persist wait + release allowed slots (never hold model slot); finite deadline/wake required |
| 11 | **`CHECKPOINT`** | `COMMAND` | `PK08` | `Checkpoint` | Persist structured version/cursor/unresolved refs; schema failure never overwrites last good snapshot |
| 12 | **`VERIFY`** | `PROPOSE` | `PK08` | `null` | Request independent verification; self-evaluation never substitutes for authorized verifier |
| 13 | **`PROPOSE`** | `PROPOSE` | `PK08` | `null` | Submit versioned change candidate; never self-activates into production |
| 14 | **`COMMIT`** | `EFFECT` | `PK07` | `CommitAction` | Atomic stop/revocation/epoch/max-execution guarded dispatch intent receipt (not remote success) |
| 15 | **`ABORT`** | `YIELD` | `PK08` | `null` | Authorized cancellation request + unresolved effect inventory; never fabricates external undo |
| 16 | **`COMPLETE`** | `YIELD` | `PK08` | `SubmitStepResult` | Submit candidate artifacts + evidence into `VERIFYING`; final completion requires authorized verifier |

- **Exact Count Confirmed:** **`16`** (`3 READ`, `2 EFFECT`, `4 PROPOSE`, `4 COMMAND`, `3 YIELD` — zero 17th operation exists anywhere in `OPC-OS-v4.0.0-draft` or live code).

---

## 3. Forensic Audit of Historical `12 / 17` Discrepancy & Missing Source Provenance

### 3.1 Where the `12 / 17` Numbers Came From
Direct inspection of the archived `OPC-OS-v4.0.0-draft` sources traces the earliest surviving documented references and v1.6 cleanup trail of the historical `12 / 17` discrepancy; the pre-archive original source of the `12` and `17` counts remains unknown because early conversation turns are missing (§3.2):

1. **Earliest Documented References to `"12"` (Task Message Types):**
   - `OPC-OS-v4.0.0-draft/sources/prior-context/02_REQUIREMENTS_REGISTRY.md:25` (secondary handoff `P2`):
     `TASK-002 | D | S1 | MVP | 行为指令集：保留十二种指令，精确定义状态/权限/失败契约`
   - `OPC-OS-v4.0.0-draft/architecture/REQUIREMENT_CHANGE_LOG.json:4-24`: pre-v1.6 CSV rows for `TASK-002` ("保留十二种指令") and `HND-008` ("12 types") repeated the count `"12"` from `P2` without ever naming a 12th distinct message type.
   - `OPC-OS-v4.0.0-draft/SOURCE_LEDGER.md:30` notes that `P2`'s `TASK-002` ("十二种指令") also conflated task message types with Harness instructions before `04_TASK_PROTOCOL.md` separated the 11 task message types from the 16 Harness operations.
2. **Earliest Documented References to `"17"` (Harness Operations):**
   - `OPC-OS-v4.0.0-draft/architecture/DESIGN_AUDIT.md:24` (`C01`) and `architecture/REQUIREMENT_CHANGE_LOG.json:26-33`: pre-v1.6 CSV `AC-HND-012` (`HND-012`) still stated `"17指令"` (with historical provenance missing; `DESIGN_AUDIT.md:24` notes *"历史描述注明来源缺失"*), even though **`sources/prior-design/MASTER-DESIGN.md:295`** (the earliest preserved `P1` design text) ALREADY enumerated **only 16** operations (`RETRIEVE` .. `COMPLETE`).
3. **v1.6 Consolidation Inside `OPC-OS-v4.0.0-draft`:**
   - In v1.6 (`DESIGN_AUDIT.md:24`, `REQUIREMENT_CHANGE_LOG.json:4-33`, `ARCHITECTURE_GAPS.md:20,42,64,103`), the design package unified `TASK-002`, `HND-008`, `HND-012`, `04_TASK_PROTOCOL.md`, `05_AGENT_RUNTIME.md`, `AgentManifest.json`, and `HARNESS_OPERATION_MAP.yaml` on **`11 / 16`**, enforced by `engineering/tests/test_audit_contracts.py:18`, while preserving `Q-03 / GAP-03` (`CONF-V4-06`) open for formal Founder M0 freeze.

### 3.2 Missing Source Provenance (Why No 12th / 17th Entry Can Be Recovered or Invented)
Verified directly from `OPC-OS-v4.0.0-draft/SOURCE_LEDGER.md:20-32, 38-42`:
- On `2026-11-27`, `read_thread` against `conversationId 6b089cc8-bad8-83e8-b9a9-75cd04cd31fd` (`turnLimit=10`, `maxOutputCharsPerItem=20000`, raw capture archived in `sources/history-current.json`) returned **only the trailing 5 turns** (`hasMore=false, nextCursor=null`).
- Earlier verbatim conversation turns (predating those 5 turns) were **not returned by the platform API** (`Q-01 / GAP-01`).
- Neither secondary archive `P1` (`sources/prior-design/MASTER-DESIGN.md`, `SOURCE-AND-DECISIONS.md`) nor `P2` (`sources/prior-context/02_REQUIREMENTS_REGISTRY.md`) lists a 12th task message name or a 17th Harness operation name.
- Under OPC OS's constitutional anti-fabrication rule (`HND-042` / `DOC-001`: *"不编造原文"*), engineering **must not** guess or fabricate a 12th message type or 17th Harness operation.

### 3.3 Verified v4.0.0 Archive Source Provenance
- **External Design Archive:** `OPC-OS-v4.0.0-draft-完整设计书.zip` (`sha256: a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347`, matching [`API_AUTHORIZATION_MATRIX_AUDIT.md:230-231`](./API_AUTHORIZATION_MATRIX_AUDIT.md#L230-L231))
- **Archive Manifest:** `OPC-OS-v4.0.0-draft/FILE_MANIFEST.json` (`sha256: 924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd`)

| Archive Source File & Verified Lines | Verified File SHA-256 (Extracted from Archive) |
|---|---|
| `OPC-OS-v4.0.0-draft/architecture/OPEN_QUESTIONS.md:13` | `e7f6e8e19acb89948b521f93b0cb15f895a2c3565fed71fb92331b53e2af8960` |
| `OPC-OS-v4.0.0-draft/architecture/ARCHITECTURE_GAPS.md:20,42,64,103` | `0f340232cc7af120d862f3820998d502b40116055f126384f4486bd14f827c87` |
| `OPC-OS-v4.0.0-draft/MASTER_DESIGN.md:38` | `f77a5850f1e05d8eb7407c8d3a5e6f02fce229bce4ab54cb050dea676f247118` |
| `OPC-OS-v4.0.0-draft/modules/04_TASK_PROTOCOL.md:15-17,36-52` | `9ca3d70bd66dafebdb9246806f7047e75e240c8dd6a2a7ad6e06078a560970d1` |
| `OPC-OS-v4.0.0-draft/modules/05_AGENT_RUNTIME.md:19,34-55` | `e758a84dbccd5676984179708403706ed71464f4183d1d2e5e27606d9971d5f8` |
| `OPC-OS-v4.0.0-draft/agent-specification/09_ENGINEERING_CONTRACT.md:24` | `b0dc56d0351a40f8a817eaab6f2c972a8596ec4feaa5541ab88ea1dc0f8bea95` |
| `OPC-OS-v4.0.0-draft/agent-specification/schemas/AgentManifest.json:146-170` | `51adc01ea16e0a425eee132f75b519e857f69e583f24ad767100e8503abdb121` |
| `OPC-OS-v4.0.0-draft/agent-specification/HARNESS_OPERATION_MAP.yaml:1-195` | `9f86e45ad3946af531d03fb3bd8400357cebf65bbcfee529c4fe99912eb58133` |
| `OPC-OS-v4.0.0-draft/engineering/tests/test_audit_contracts.py:18-19` | `4a2b439c91b56e96b6381c6a233dd952adbb5cb1f1a547bc16c3341de10873a3` |
| `OPC-OS-v4.0.0-draft/architecture/DESIGN_AUDIT.md:24` | `6c754d2ffcb9807b37a4c61680c1f827a7bd2f458552ae86e486e19df7037d6c` |
| `OPC-OS-v4.0.0-draft/architecture/REQUIREMENT_CHANGE_LOG.json:4-33` | `2d79cd157003f0001084469a59f53b5d9ebd401efd4c51d5bb7f6cc7e870004b` |
| `OPC-OS-v4.0.0-draft/SOURCE_LEDGER.md:22,30,40` | `2c3e5ac933b214f7238f7baff963ea1f60e94e231c290141627e7e648cd1c2eb` |
| `OPC-OS-v4.0.0-draft/sources/prior-context/02_REQUIREMENTS_REGISTRY.md:25` | `066b318ec99b3ba31a75ac0af6ffec23c755581fc517eba8dc886953d2d29f68` |
| `OPC-OS-v4.0.0-draft/sources/prior-design/MASTER-DESIGN.md:295` | `853f560d4193ea99fee3e629eb05076a546bf923584053b4290d99b13258025e` |

---

## 4. Live Codebase Alignment & Honest Implementation Delta (`d029372`; identical code/test/migration tree to `ed51f73`, `e5c6d27` & `0c34c9f`)

To prevent any conflation between **freezing the v4.0.0 design contract (`11 / 16`)** and **claiming full live implementation**, here is the exact live codebase ground truth:

| Contract Surface | v4.0.0 Enumerated Target | Live Repository Reality (`file:line`) | Test Proof | Honest Remaining Gap |
|---|---:|---|---|---|
| **Task Message Types** | **`11`** | **`11 / 11` EXACT PARITY:** frozen array `TASK_PROTOCOL_MESSAGE_TYPES` at [`packages/domain/src/org-lifecycle.ts:9-23`](../../packages/domain/src/org-lifecycle.ts#L9-L23), SQL `CHECK` on `opc.agent_message.message_type` at [`migrations/0002_m2_org_and_hr.sql:347-367`](../../migrations/0002_m2_org_and_hr.sql#L347-L367), Zod validation at [`apps/server/src/org-routes.ts:237,245`](../../apps/server/src/org-routes.ts#L237), runtime checks at [`packages/org/src/mailbox-handoff.ts:808,1063`](../../packages/org/src/mailbox-handoff.ts#L808) | [`packages/domain/test/org-lifecycle.test.ts:71-89`](../../packages/domain/test/org-lifecycle.test.ts#L71-L89) (exact 11 & frozen); [`tests/integration/m2-schema.test.ts:700-792`](../../tests/integration/m2-schema.test.ts#L700-L792) (PG `23514` rejects `'PING'`, inserts all 11); [`tests/integration/m2-mailbox-and-handoff.test.ts:83-480`](../../tests/integration/m2-mailbox-and-handoff.test.ts#L83-L480) | Per-message-type state/authz/failure contracts not yet wired into `background-runtime.ts` / `AgentHarness` (HTTP/CLI silo + TTL expiry sweep only; M2 `GAP-CODE-06`) |
| **Harness Operations** | **`16`** | **`0` 16-op TS/SQL enum; `4` live `ModelDecisionSchema` decision types:** `AgentHarness` lives at [`packages/runtime/src/harness.ts`](../../packages/runtime/src/harness.ts) where `ModelDecisionSchema` (`:501-541`) accepts **exactly 4** strict model decision types: `'call_tool'` (`:504`) and `'prepare_action'` (`:511` → `prepareAction` at `:2693`, covering partial runtime slices of `CALL`), `'ask_user'` (`:524` → clarification request at `:2833`, **not** generic `WAIT`), and `'complete'` (`:534` → `submitStepResult` at `:2938`, mapping to `COMPLETE`). **No live model decision type selects `COMMIT` or generic `WAIT`**: `commitAction` is selected and dispatched internally by the runtime (`harness.ts:2482`), generic `WAIT` / `CHECKPOINT` are runtime/kernel-internal paths rather than model-selectable verbs, and skill context (`LOAD_SKILL`) is injected passively by the runtime (`apps/server/src/background-runtime.ts:9261`). `opc.agent_manifest_version.allowed_operations_json` (`0002:549`) has no SQL `CHECK` constraint yet (`z.array(z.string())` at `org-routes.ts:358`) | [`packages/runtime/test/harness.test.ts`](../../packages/runtime/test/harness.test.ts) (**33** unit tests) + [`runtime-guards.test.ts`](../../packages/runtime/test/runtime-guards.test.ts) (**14** unit tests) | No 16-operation TS or SQL `CHECK` enum yet; the unexposed v4.0.0 design operations (`RETRIEVE`, `LOAD_SKILL`, `DISCOVER`, `PLAN`, `DELEGATE`, `SPAWN`, `ESCALATE`, `REQUEST`, `WAIT`, `CHECKPOINT`, `VERIFY`, `PROPOSE`, `COMMIT`, `ABORT` — plus full `CALL` contract alignment) remain honestly tracked under `GAP-CODE-14` / `RUN-001` (do **not** conflate with the 18 `RuntimeKernelPort` callbacks `:465-496` or 18 `CORE_COMMAND_NAMES` in `commands.ts:11-30`) |

---

## 5. Formal `11 / 16` Freeze Decision Requested from Founder

- **Engineering Recommendation:** **APPROVE Option A — Formally freeze the `OPC-OS-v4.0.0-draft` contract authority at `11` Task Message Types and `16` Harness Operations**, permanently closing conflict `CONF-V4-06` (`Q-03 / GAP-03`) without fabricating any 12th/17th entry. Any future message type or Harness operation requires a new explicit versioned proposal/ADR with clear state, authorization, and failure semantics.
- **What Approval Does (and Does Not) Authorize:**
  - **Does:** Locks the authoritative enum sets (`11` task messages / `16` Harness operations) across governance and design specifications, closes `CONF-V4-06`, and unblocks Wave 1 `ADR-CORE` (`ADR-0035`, `ADR-0043`).
  - **Does NOT:** Claim that the full 16-operation v4.0.0 Harness surface is exposed in live code (live `ModelDecisionSchema` currently accepts 4 model decision types while `COMMIT`/generic `WAIT`/`CHECKPOINT`/skill injection remain runtime-internal and unexposed design operations stay tracked under `GAP-CODE-14`), nor pre-approve `Q-01`/`Q-02` (M1 execution-phase archival items).
- **Exact Decision Requested from Founder** *(authoritative checkbox lives in [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 `Q-03` and mirrored in [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.2)*:

| Selection | Option | Formal Effect |
|---|---|---|
| `[x]` | **Option A (Recommended): Formally freeze at `11` Task Message Types and `16` Harness Operations (close `CONF-V4-06`; prohibit inventing unverified 12th/17th entries)** | Closes `Q-03 / GAP-03` and `CONF-V4-06`; unblocks `ADR-CORE`; future additions require an explicit new ADR/proposal. |
| `[ ]` | **Option B (Alternative): Hold freeze and submit a Founder-authored formal proposal defining a new 12th Task Message Type and/or 17th Harness Operation** | Keeps `Q-03` and `M1-G01` `BLOCKED` until Founder supplies the exact new type name(s), state/authz/failure semantics, and schema updates. |

- **Founder Signature:** `zcking2026-cpu` *(mirrored from [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.2 & [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1)* | **Date (UTC):** `2026-12-10` | **Decision Notes:** `Approved Option A via explicit Founder Method A chat instruction ("没问题" -> "按A来", 2026-12-10T08:31Z)`
