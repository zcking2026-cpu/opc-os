# OPC OS v4.0.0-draft Implementation & Gate Status Report

> [!IMPORTANT]
> **Governance Notice:** This document and [`DESIGN_TO_CODE_TRACEABILITY.md`](./DESIGN_TO_CODE_TRACEABILITY.md) are **Stage 0 alignment trackers only**. They are **NOT** a second requirement authority (single requirement authority remains `OPC-OS-v4.0.0-draft/specifications/TRACEABILITY_MATRIX.csv`) and **NOT** a runtime database. All status counts below are deterministically aggregated from the 301-row traceability matrix.

## 1. Executive Summary (301 Requirements)

- **Branch / Baseline:** `feat/v4-realignment-stage0-m0` (`d:\Project\OPC`)
- **Database & Runtime Reality:** PG16.16 (`pgvector 0.8.7`) running `11` migrations (`0000`–`0010`, **129 `opc.*` tables**), `0/129` tables with PostgreSQL RLS (superuser `opc` role only), `90` Vitest files (`652` tests across unit, local Docker, and local PG16; `0` automated tests hit live external model providers).
- **Agent Utilization Audit (14 Capabilities):** `A=0`, `B=0`, `C=5` (HR Compiler, Cognitive Engine, Capability Engine, Collaboration, Evolution), `D=8` (Identity, Manifest, Context, Memory, RAG, Scheduler, Harness, Recovery), `E=0`, `F=1` (Goals, Initiatives & Continuous Ops).

| Status | Count | Share of 301 | Interpretation |
|---|---:|---:|---|
| `VERIFIED` | **30** | 10.0% | Real production code + real runtime/HTTP/CLI caller + real local PG16/Docker test evidence, no hard gap blocking core req. |
| `PARTIAL` | **222** | 73.8% | Real code exists, but call-chain is disconnected (e.g. `@opc/org`, `@opc/operations`, Manifest tool bypass, Context L8 cliff drop, missing PG RLS, missing `reconcileFact` HTTP route, hash-only embedder) or covers subset of v4.0.0 scope. |
| `IMPLEMENTED_UNVERIFIED` | **7** | 2.3% | Implemented, compiled, and wired to HTTP/CLI/UI, but lacks real operational/load/live-provider execution evidence. |
| `BLOCKED` | **10** | 3.3% | Blocked by unsigned Founder/M0 decisions, unprobed live Codex CLI (`GAP-04`), missing data rights (`GAP-15`), or unmet predecessor gates. |
| `NOT_STARTED` | **32** | 10.6% | Genuinely absent from repository (e.g. `AgentSession`, `SCH-006`, `RAG-004`, `WGT-007/008`, `REV-007`, `M8–M15` federation/marketplace/causal engines). |
| `NOT_APPLICABLE` | **0** | 0.0% | Non-applicable historical placeholders (all 10 `PK17` items were individually audited against repo code & `LONG_TERM_DAG.yaml`). |
| **TOTAL** | **301** | **100.0%** | **100% 1:1 coverage of `TRACEABILITY_MATRIX.csv`** |

## 2. Exact Counts by Milestone (`M0`–`M15` + `LATER`)

| Milestone | Packages | Total | `VERIFIED` | `PARTIAL` | `IMPLEMENTED_UNVERIFIED` | `BLOCKED` | `NOT_STARTED` | `NOT_APPLICABLE` | Honest Assessment |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| **M0** | `PK00`, `PK01`, `PK02`, `PK03` | **31** | 1 | 26 | 1 | 3 | 0 | 0 | PG16 composite FKs & Docker sandbox pass; blocked by unsigned ADRs/9 dep rulings (`AUD-01/02`) and unprobed Codex CLI (`FD-04`). |
| **M1** | `PK04`, `PK05`, `PK06`, `PK07`, `PK08`, `PK09` | **132** | 26 | 99 | 3 | 0 | 4 | 0 | Strongest subsystem: deterministic T0, lease/fencing, atomic budget, stop/rearm, `QTA-001..003` verified on PG16; blocked on full closure by 0 PG RLS, unwired `actionAdapter`, missing `reconcileFact` HTTP, L8 context drop, and global MCP gateway. |
| **M2** | `PK10`, `PK11` | **21** | 1 | 20 | 0 | 0 | 0 | 0 | `ORG-001` tree verified via HTTP/PG16; entire `@opc/org` stack is an HTTP-only silo with 0 runtime calls, 11 dead functions, `TRIAL` deadlock, and retirement blocker #7 defaulting to 0. |
| **M3** | `PK12`, `PK13`, `PK14` | **55** | 2 | 47 | 0 | 4 | 2 | 0 | Evolution Firewall (`EVO-005`) & staging isolation (`ENG-014`) verified on PG16+Docker; real Codex CLI (`DEV-002`), live A/B/C (`HND-037`/`SPEC-M032`), neural embedder, Skill loader & gateway boot hydration remain incomplete. |
| **M4** | `PK15`, `PK16` | **14** | 0 | 11 | 0 | 1 | 2 | 0 | M4 tables/HTTP/UI exist and pass local PG16 tests, but `@opc/operations` proactive/attention/commercial services have 0 runtime calls; real business launch (`AUD-08`) blocked. |
| **LATER (`PK17`)** | `PK17` | **10** | 0 | 8 | 0 | 1 | 1 | 0 | Non-executable `PK17` bucket; 8 items have partial M1/M4/M6 implementations (`SCH-009`, `MEM-004`, `GOV-007`, `INT-014`, `SPEC-M026`, `SPEC-M030`, `WGT-012`, `REV-016`), 1 `BLOCKED` (`TECH-002`), 1 `NOT_STARTED` (`REV-015`). |
| **M5** | `LP05` | **4** | 0 | 1 | 3 | 0 | 0 | 0 | Phase 5 maturity/asset/continuity HTTP & UI built (`0005`), but zero real production operation window & `fallbackModelGateway` unwired. |
| **M6** | `LP06` | **4** | 0 | 4 | 0 | 0 | 0 | 0 | Phase 6 routing calibration, cognitive strategies, compute pools & distillation ledger built (`0006`/`0008`), but HTTP-only silos disconnected from live runtime. |
| **M7** | `LP07` | **4** | 0 | 4 | 0 | 0 | 0 | 0 | Phase 7 self-diagnosis, Docker staging CI & canary router built (`0007`/`0008`), but `background-runtime.ts` never emits live canary telemetry & staging uses demo scripts. |
| **M8** | `LP08` | **4** | 0 | 0 | 0 | 0 | 4 | 0 | Not started (`0` group identity, cross-company contracts/settlement, or PG RLS). |
| **M9** | `LP09` | **4** | 0 | 0 | 0 | 0 | 4 | 0 | Not started (`0` plugin SDK, marketplace, or portable blueprint export/import). |
| **M10** | `LP10` | **3** | 0 | 0 | 0 | 0 | 3 | 0 | Not started (`0` multi-deployment/SaaS platform SLO or managed metering). |
| **M11** | `LP11` | **3** | 0 | 0 | 0 | 0 | 3 | 0 | Not started (`0` innovation portfolio, incubation, or investment stage gates). |
| **M12** | `LP12` | **3** | 0 | 0 | 0 | 0 | 3 | 0 | Not started (`0` prediction calibration or causal experimental framework). |
| **M13** | `LP13` | **3** | 0 | 0 | 0 | 0 | 3 | 0 | Not started (`0` federated inter-company trust, protocol, or settlement). |
| **M14** | `LP14` | **3** | 0 | 1 | 0 | 0 | 2 | 0 | Only provider port abstractions (`LIFE-14-02` `PARTIAL`); export/migration drills not started. |
| **M15** | `LP15` | **3** | 0 | 1 | 0 | 1 | 1 | 0 | Rolling assessment (`LIFE-15-01` `BLOCKED`); governance tracking initiated (`LIFE-15-02` `PARTIAL`); exit drill not started. |
| **TOTAL** | **29 packages** | **301** | **30** | **222** | **7** | **10** | **32** | **0** | Exact sum verified against `DESIGN_TO_CODE_TRACEABILITY.md` |

## 3. Exact Counts by Work Package (`PK00`–`PK17` & `LP05`–`LP15`)

References: `OPC-OS-v4.0.0-draft/engineering/DEVELOPMENT_DAG.yaml` (`PK00`–`PK17`) and `engineering/LONG_TERM_DAG.yaml` (`LP05`–`LP15`).

| Package | Milestone | Hard Deps | Scope | Total | `VERIFIED` | `PARTIAL` | `IMPL_UNVER` | `BLOCKED` | `NOT_STARTED` | `N/A` | Key Gates |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| **`PK00`** | M0 | `—` | Freeze sources, semantics, acceptance, min sample (`F28`) | **4** | 0 | 3 | 0 | 1 | 0 | 0 | G01–G04, FG-28, ADV-15, COG-05 |
| **`PK01`** | M0 | `PK00` | PG version, fresh DDL/API/Schema (`001–007→013`), lock-order prototype (`F29`) | **13** | 1 | 11 | 0 | 1 | 0 | 0 | G01–G04, FG-29, E01, H04, H14, API-01/03 |
| **`PK02`** | M0 | `PK00` | Sandbox/isolation threat model & live provider/MCP/Codex probes | **2** | 0 | 1 | 0 | 1 | 0 | 0 | G02–G04, AC-A50, CTY-01/02, QTA-G04 |
| **`PK03`** | M0 | `PK00` | Fixed eval holdout, static weight profiles & benchmarks (`F27`) | **12** | 0 | 11 | 1 | 0 | 0 | 0 | G01–G04, FG-27, AC-A33/54, PROD-02 |
| **`PK04`** | M1 | `PK01, PK02` | Tenant identity, authz, model-less bootstrap, `QTA-001`, stop/rearm (`F01/02/04/24/30`) | **19** | 7 | 11 | 1 | 0 | 0 | 0 | G05–G16, FG-01/02/04/24/30, E09, H03, QTA-G01 |
| **`PK05`** | M1 | `PK04` | Task/Run/Step state machine, lease, dependencies, outbox/wait/timer (`F03/05/06/07`) | **8** | 4 | 4 | 0 | 0 | 0 | 0 | G05–G16, FG-03/05/06/07, E02/03, H03/05/06, INIT-01 |
| **`PK06`** | M1 | `PK04, PK05` | Root budget envelopes, joint resources, usage/overrun/correction ledger (`F25`) | **15** | 3 | 11 | 0 | 0 | 1 | 0 | G06/07/13, FG-25, E07/08, H01/02/12, QTA-G02 |
| **`PK07`** | M1 | `PK05, PK06, PK02` | ActionIntent/Attempt, MCP/Model gateway, `QTA-002`, Artifact store (`F18–21/23`) | **18** | 3 | 15 | 0 | 0 | 0 | 0 | G09–G11, FG-18–21/23, E06, QTA-G02/04/06 |
| **`PK08`** | M1 | `PK07, PK03` | Static profiles, weights, Step scheduling, Context/Harness/Recovery, `QTA-003` (`F08–12/17`) | **61** | 7 | 51 | 0 | 0 | 3 | 0 | G05–G16, FG-08–12/17, E02/04/05, H03/08/09/11/12, QTA-G03 |
| **`PK09`** | M1 | `PK08` | Independent verification, observability, event projections, T0 E2E & M1 fault gate (`F26/30`) | **11** | 2 | 7 | 2 | 0 | 0 | 0 | G05–G16, FT-01–09, FG-26/30, E09–12, H02/07, INIT-02 |
| **`PK10`** | M2 | `PK09` | Recursive org tree, LCA routing, Mailbox, service contracts, plan activation | **13** | 1 | 12 | 0 | 0 | 0 | 0 | G17, FT-10–12, AC-A02/41–43, RCX-03 |
| **`PK11`** | M2 | `PK10` | HR, dynamic Compiler, bounded spawning & responsibility handover | **8** | 0 | 8 | 0 | 0 | 0 | 0 | G17, FT-12, AC-A03/05/48/56, QTA-G01/05 |
| **`PK12`** | M3 | `PK11` | Minimal Memory/Hybrid RAG, Skill, Capability Registry & eval (`F13–16`) | **20** | 0 | 19 | 0 | 0 | 1 | 0 | G18–G20, FT-14/16/19, FG-13–16, H10 |
| **`PK13`** | M3 | `PK12, PK02` | Codex isolated R&D, supply chain, MCP lifecycle, evolution & reuse (`F22`) | **20** | 2 | 17 | 0 | 1 | 0 | 0 | G18–G20, FT-13/15/16, FG-22, RCX-02/04 |
| **`PK14`** | M3 | `PK13` | Controlled A/B/C + frozen-C experiment, Execution RAG & full-cost verification | **15** | 0 | 11 | 0 | 3 | 1 | 0 | G18–G20, FT-17, AC-A22, PROD-08/12 |
| **`PK15`** | M4 | `PK14` | Operations, finance, projects, customer commitments, Initiatives, reliability | **12** | 0 | 10 | 0 | 0 | 2 | 0 | G21–G22, FT-20, INIT-01/02, PROD-06/10/11 |
| **`PK16`** | M4 | `PK15` | Production acceptance, security, DR drills, real business & exit verification | **2** | 0 | 1 | 0 | 1 | 0 | 0 | G21–G22, FT-18, H13, E2E-02, PROD-10/12 |
| **`PK17`** | LATER | `PK16` | Non-executable historical bucket (mapped via `LONG_TERM_DAG.yaml` to `LP06/08/09/12/14`) | **10** | 0 | 8 | 0 | 1 | 1 | 0 | Historical mapping only (not executable) |
| **`LP05`** | M5 | `PK16` | Sustained operations & operational maturity (conditional) | **4** | 0 | 1 | 3 | 0 | 0 | 0 | LG-05 |
| **`LP06`** | M6 | `LP05, PK14` | Advanced intelligent resource optimization (conditional; legacy `SCH-009/MEM-004/INT-014/WGT-012/REV-016`) | **4** | 0 | 4 | 0 | 0 | 0 | 0 | LG-06 |
| **`LP07`** | M7 | `LP05, PK13` | Controlled autonomous system R&D (conditional) | **4** | 0 | 4 | 0 | 0 | 0 | 0 | LG-07 |
| **`LP08`** | M8 | `PK16` | Multi-company & group governance (conditional; legacy `GOV-007`) | **4** | 0 | 0 | 0 | 0 | 4 | 0 | LG-08 |
| **`LP09`** | M9 | `PK13` | Open capability ecosystem & SDK (conditional; legacy `SPEC-M030/REV-015`) | **4** | 0 | 0 | 0 | 0 | 4 | 0 | LG-09 |
| **`LP10`** | M10 | `LP05` | Generic enterprise infrastructure & multi-deployment (conditional) | **3** | 0 | 0 | 0 | 0 | 3 | 0 | LG-10 |
| **`LP11`** | M11 | `LP05` | Autonomous innovation & commercial incubation (conditional) | **3** | 0 | 0 | 0 | 0 | 3 | 0 | LG-11 |
| **`LP12`** | M12 | `LP05` | Scientific operations & causal decision-making (conditional; legacy `SPEC-M026`) | **3** | 0 | 0 | 0 | 0 | 3 | 0 | LG-12 |
| **`LP13`** | M13 | `PK16` | Federated inter-company collaboration (conditional) | **3** | 0 | 0 | 0 | 0 | 3 | 0 | LG-13 |
| **`LP14`** | M14 | `LP05` | Continuous tech adaptation & migration (conditional; legacy `TECH-002`) | **3** | 0 | 1 | 0 | 0 | 2 | 0 | LG-14 |
| **`LP15`** | M15 | `LP05` | Rolling enterprise maturity assessment — NOT a software build package (conditional) | **3** | 0 | 1 | 0 | 1 | 1 | 0 | LG-15 |
| **TOTAL** | `M0`–`M15` + `LATER` | — | **29 packages (18 PK + 11 LP)** | **301** | **30** | **222** | **7** | **10** | **32** | **0** | — |

## 4. Key Gate Families Honest Status

Honest Gate States: `LOCAL_PG_DOCKER_PASS` (verified via real local PG16 and/or Docker suites on this repo's schema), `PARTIAL` (subset verified or HTTP-only silo with broken runtime/prod wiring), `NOT_EXECUTED` (gate suite/harness not yet executed against v4.0 spec), `BLOCKED` (blocked by missing prerequisite/live probe/unsigned decision).

### 4.1 Gate Family Rollup

| Gate Family | Spec Authority | Honest State | Evidence & Exact Gaps |
|---|---|---|---|
| **`G01`–`G22`** (Core Dev Gates) | `engineering/GATE_TESTS.md` | `PARTIAL` | Local PG16/Docker pass for `G01` (repo migrations), `G05`–`G08`, `G11`–`G14`, `G17`–`G22` (HTTP/synthetic); **`G02` (PG RLS)** missing (`0/129` tables); **`G03` (live Codex)** `BLOCKED`; **`G04`** Docker passes (6/6) but lacks strong microVM + formal `THREAT_MODEL.md`; **`G09`/`G10`** kernel tests pass but prod `actionAdapter` & `reconcileFact` HTTP route missing; **`G15`/`G16`** L8 context drop & global MCP gateway gaps; **`G20`** synthetic only (live A/B/C `BLOCKED`). |
| **`FT-01`–`FT-20`** (Fault-Injection Fixtures) | `planning/TEST_STRATEGY.md` | `PARTIAL` | `FT-10`–`FT-20` explicitly tagged & pass on local PG16/Docker (`m2-*`..`m4-*`, `phase-2..4-acceptance.test.ts`), though `FT-10..12`/`FT-18`/`FT-20` run on HTTP silos disconnected from runtime and `FT-19` uses hash-only 64-d embedder. `FT-01`–`FT-09` have no literal `FT-*` tags (partially covered via `SM-01..07`, `m1-*`, `phase-1-acceptance.test.ts`; `FT-03/04/05` prod `actionAdapter`/`reconcileFact` unwired; `FT-08` GPU/verifier pool reserve incomplete). |
| **`FG-01`–`FG-30`** (Foundation Minimal Slices) | `foundation/FOUNDATION_ACCEPTANCE.md` | `PARTIAL` | Core PG16/Docker capabilities corresponding to `F01–F07`, `F18`, `F23`, `F25`, `F30` pass local tests (`m1-*`, `sandbox-security.test.ts`), **but** formal v4.0 `FG-01`–`FG-30` isolated minimal-slice test suite is `NOT_EXECUTED`, PG RLS (`F02/F24`) is absent, `F22` Codex external runtime is `BLOCKED`, and `F09–F17` cognitive/RAG/capability runtime seams are broken. |
| **`E01`–`E12`** (Execution Closure Gates) | `engineering/EXECUTION_GATES.md` | `PARTIAL` | `E02`, `E03`, `E05`, `E09`, `E12` (T0) pass on local PG16 (`m1-*`, `batch1-hardening`, `phase-1-acceptance`); **`E01`** fresh v4.0 `001–007→013` PG probe `NOT_EXECUTED`; **`E04`** no `AgentSession` & pre-egress checkpoint check missing; **`E06`** prod `actionAdapter` unwired; **`E07`/`E08`** single-envelope overrun works, `reconcileFact` HTTP missing; **`E10`/`E11`** `getCommandResult` has 0 HTTP routes & no hidden-count visible-seq projection. |
| **`H01`–`H14`** (Contract Hardening Gates) | `engineering/HARDENING_GATES.md` | `PARTIAL` | `H03` (3-epoch fencing), `H05`/`H06` (wait/anchor), `H10` (memory conflicts/revocation), `H13` (local ephemeral DR/GC drill) pass local PG16 tests. **`H01`/`H02`** shared-account ancestor freeze propagation incomplete; **`H04`** 44-op typed OpenAPI contract `NOT_EXECUTED` (0 OpenAPI files); **`H07`** no revocation cursor rebase / `getCommandResult` route; **`H08`/`H09`** no `AgentSession` / `ExecutionManifest` snapshot binding; **`H11`** policy intersection incomplete; **`H12`** GPU/MCP reserve unintegrated; **`H14`** fresh v4.0 `001–007→013` + PG RLS `BLOCKED`/`NOT_EXECUTED`. |
| **`API-01`–`API-04`** (Public API Authz Gates) | `engineering/API_AUTHORIZATION_CONTRACT.md` | `NOT_EXECUTED` | Repo exposes REST `/api/*` with 18 converged `CommandBus` commands (`COMMAND_POLICY_REGISTRY`) and **zero `OPENAPI.yaml`**; v4.0 44-endpoint POST command authz matrix (`API_AUTHORIZATION_MATRIX.yaml`, `GAP-55`) is unratified and unverified; `mcp-routes.ts` allows cross-tenant admin mutations; `reconcileFact`/`getCommandResult`/`grantPermission` lack HTTP routes. |
| **`QTA-G01`–`QTA-G06`** (Quota & Entitlement Gates) | `engineering/AGENT_QUOTA_CONTRACT.md` | `LOCAL_PG_DOCKER_PASS` *(core `G01`–`G03`)* / `PARTIAL` *(overall)* | `QTA-G01` (`max_agents` trigger), `QTA-G02` (`max_requests` ticket slots), `QTA-G03` (fair persistent queue & Console counts) pass local PG16 concurrency tests (`m1-budget-and-quota.test.ts`, `m2-hr-compiler-and-retirement.test.ts`, `phase-1-acceptance.test.ts`). `QTA-G04`/`G05`/`G06` partial: `registerProviderAccount`/`addProviderLimitRule` lack HTTP routes, Founder initial production quota policy unsigned (`OPEN_QUESTIONS.md`). |
| **`INIT-01`–`INIT-02`** (Controlled Initiative & Attention Gates) | `engineering/INITIATIVE_GATES.yaml` | `PARTIAL` | UTC slot dedupe, misfire policy, silence policy & read≠approval pass local PG16 HTTP tests (`m4-proactive-and-attention.test.ts`, `phase-4-acceptance.test.ts`), **but** `background-runtime.ts` has 0 proactive UTC scanning and 0 `enqueueAttentionItem` calls, and `bindInitiativeTask` produces step-less `DRAFT` tasks. |
| **`E2E-01`–`E2E-02`** (End-to-End Audit & Settlement Separation) | `engineering/END_TO_END_AUDIT_CONTRACT.md` | `PARTIAL` | Task Completion (`StepResult` SoD + `ArtifactVersion` immutability) vs Business Settlement (`commercial_fact` 5-state separation) pass local PG16 tests independently (`phase-1-acceptance.test.ts`, `phase-4-acceptance.test.ts`), **but** the 11 authoritative handoffs are broken across live runtime (`@opc/org`, `actionAdapter`, `reconcileFact`, Skill/Memory loops) and zero real external business/provider E2E exists. |
| **`LG-05`–`LG-15`** (Long-Term Conditional Gates) | `engineering/LONG_TERM_GATES.md` | `PARTIAL` (`LG-05..07` synthetic) / `NOT_EXECUTED` (`LG-08..15`) | `phase-5-acceptance.test.ts`, `phase-6-acceptance.test.ts`, and `phase-7-acceptance.test.ts` pass synthetic local PG16+Docker tests for `LG-05..07`, **but** zero real production operation window, unwired `fallbackModelGateway`/`speculative*`/canary telemetry, and conditional Founder authorization absent. `LG-08`–`LG-15` are `NOT_EXECUTED` / `BLOCKED`. |

### 4.2 Detailed Gate Breakdown (`G01`–`G22` & `FT-01`–`FT-20`)

| Gate ID | Milestone | Honest State | Backing Repo Tests / Evidence | Key Gap Blocking Full v4.0 Pass |
|---|---|---|---|---|
| `G01` | M0 | `LOCAL_PG_DOCKER_PASS` *(repo schema)* / `NOT_EXECUTED` *(v4.0 `001–013`)* | `tests/integration/db-harness.test.ts`, `m1-schema.test.ts` | Repo migrations `0000`–`0010` pass; v4.0 fresh `001–007→013` migration probe not executed. |
| `G02` | M0 | `BLOCKED` | `m1-schema.test.ts` (composite FKs only) | **0/129 tables have PG RLS**, 0 `pg_policies`, superuser `opc` role only; global non-tenant `ManagedMcpGateway`. |
| `G03` | M0 | `BLOCKED` | `docs/evidence/phase-0-probe-report.md`, `audit_m0_probes.md` | Magpie live 1-turn probe passed manually, **but** host `codex`/`claude` absent, `opc-local/codex` unprobed, all 10 lifecycle caps `unknown` (`GAP-04`). |
| `G04` | M0 | `LOCAL_PG_DOCKER_PASS` *(Docker)* / `PARTIAL` *(v4.0)* | `tests/integration/sandbox-security.test.ts` (7 tests), `phase-0-probe-report.md` (6/6) | Docker hardened flags pass; lacks formal `THREAT_MODEL.md`, strong microVM isolation (`GAP-07`), and external MCP sandboxing. |
| `G05` | M1 | `LOCAL_PG_DOCKER_PASS` | `tests/integration/m1-tasks-leases-waits.test.ts` (`SM-01..07`), `phase-1-acceptance.test.ts` | Dual-worker claim race passes on local PG16. |
| `G06` | M1 | `LOCAL_PG_DOCKER_PASS` | `tests/integration/m1-budget-and-quota.test.ts`, `phase-1-acceptance.test.ts` | Last-dollar concurrent reservation conservation passes on local PG16. |
| `G07` | M1 | `PARTIAL` | `m1-budget-and-quota.test.ts`, `m2-hr-compiler-and-retirement.test.ts` | Parent/child envelope conservation & single-envelope overrun freeze pass; shared-account ancestor freeze (`H01`) & runtime `trial_envelope_id` missing. |
| `G08` | M1 | `LOCAL_PG_DOCKER_PASS` *(kernel)* / `PARTIAL` *(prod)* | `m1-tasks-leases-waits.test.ts`, `m1-actions-and-stop.test.ts` | Stale epoch rejection & `reconcileFact` pass in PG16 kernel tests, but `reconcileFact` lacks HTTP/CLI route in prod. |
| `G09` | M1 | `PARTIAL` | `m1-actions-and-stop.test.ts`, `phase-1-acceptance.test.ts` | Kernel `HANDOFF_MARKED→UNKNOWN` passes in PG16 tests; prod `actionAdapter` unwired (`index.ts:485`) & `reconcileFact` has 0 HTTP routes. |
| `G10` | M1 | `PARTIAL` | `m1-actions-and-stop.test.ts`, `batch1-hardening.test.ts` | Crash before/after handoff mark verified in kernel/Harness tests; prod outbound dispatch blocked (`blockUnconfiguredOutboundDispatch: true`). |
| `G11` | M1 | `LOCAL_PG_DOCKER_PASS` | `m1-actions-and-stop.test.ts`, `batch1-hardening.test.ts`, `phase-1-acceptance.test.ts` | `StopCompany` vs `CommitAction` linearization under `company_guard` lock passes on local PG16. |
| `G12` | M1 | `LOCAL_PG_DOCKER_PASS` | `m1-tasks-leases-waits.test.ts`, `m1-server-and-cli.test.ts` | Wait anchor replay & outbox dedupe pass on local PG16 (`opc.inbox_receipt` dead; tracked separately). |
| `G13` | M1 | `LOCAL_PG_DOCKER_PASS` | `m1-budget-and-quota.test.ts`, `m4-revenue-and-performance.test.ts` | Duplicate billing/refund idempotency & post-stop delayed usage settlement pass on local PG16. |
| `G14` | M1 | `LOCAL_PG_DOCKER_PASS` | `packages/domain/test/authorization.test.ts`, `m1-governance-and-bootstrap.test.ts`, `phase-1-acceptance.test.ts` | Weight non-escalation & T0 deterministic preservation pass on local PG16. |
| `G15` | M1 | `LOCAL_PG_DOCKER_PASS` | `packages/runtime/test/runtime-guards.test.ts`, `m1-tasks-leases-waits.test.ts`, `orchestration-e2e.test.ts` | Per-step profile routing & explicit no-candidate fail pass locally (company residency filter still partial). |
| `G16` | M1 | `PARTIAL` | `packages/runtime/test/runtime-guards.test.ts`, `m3-memory-and-rag.test.ts` | L1–L4 overflow & deliverable redaction pass, **but** live `background-runtime.ts` stuffs 9 critical blocks into droppable L8 `scratch` & lacks pre-egress checkpoint revocation check. |
| `G17` | M2 | `PARTIAL` | `tests/e2e/phase-2-acceptance.test.ts`, `m2-*` (HTTP-only) | Passes on local PG16 HTTP/CLI, **but** `@opc/org` has 0 runtime callers, 11 dead functions, `TRIAL` deadlock, and retirement blocker #7 = 0. |
| `G18` | M3 | `PARTIAL` | `tests/e2e/phase-3-acceptance.test.ts`, `m3-coding-and-evolution.test.ts` | Passes with Docker Python hardcoded builder script; **zero live Codex CLI integration** (`GAP-04`). |
| `G19` | M3 | `PARTIAL` | `tests/e2e/phase-3-acceptance.test.ts`, `m3-capability-registry.test.ts` | Promoted tool works in-memory in same process, **but** disappears on restart (no boot hydration), global gateway leaks quarantine across tenants, and Skills never execute. |
| `G20` | M3 | `BLOCKED` | `m3-execution-rag-and-experiments.test.ts` (synthetic only) | `experimentArmRunner`/`Evaluator` unwired in `index.ts`; pre-registered rubric (`GAP-10`), live Codex (`GAP-04`), and licensed data (`GAP-15`) missing. |
| `G21` | M4 | `PARTIAL` | `tests/integration/m4-replay-and-recovery.test.ts`, `phase-4-acceptance.test.ts` | Local ephemeral PG restore & `FileExternalEpochAnchor` pass; zero multi-node stale-site isolation (`GAP-14`) or measured RTO/RPO (`GAP-08`). |
| `G22` | M4 | `PARTIAL` | `m4-commercial-ops.test.ts`, `m4-revenue-and-performance.test.ts`, `phase-4-acceptance.test.ts` | Cash vs forecast & commitment exit guard pass on local PG16 HTTP; 0 runtime integration and 0 real external customers/payments. |
| `FT-01`–`FT-09` | M1 | `PARTIAL` | Implicitly covered via `SM-01..07`, `m1-*`, `batch1-hardening`, `phase-1-acceptance` | No literal `FT-01..09` test tags; `FT-03/04/05` prod `actionAdapter`/`reconcileFact` unwired; `FT-08` GPU/external reserve partial; `FT-09` DLQ missing. |
| `FT-10`–`FT-12` | M2 | `PARTIAL` | Explicitly tagged in `m2-lca-routing-and-plans.test.ts`, `m2-mailbox-and-handoff.test.ts`, `phase-2-acceptance.test.ts` | Pass on PG16 HTTP/CLI, **but** `@opc/org` disconnected from runtime, `cancelTaskSafe` ignores `consumer_subscription`, `expireDueHandoffs`/`satisfyConsumer` dead. |
| `FT-13`–`FT-17`, `FT-19` | M3 | `PARTIAL` | Explicitly tagged in `m3-*`, `phase-3-acceptance.test.ts` | `FT-13`/`FT-15` firewall pass PG16+Docker; `FT-14`/`FT-16` global MCP gateway cross-tenant blast radius; `FT-17` GPU/verifier reserve incomplete & RAG off by default; `FT-19` hash-only 64-d embedder. |
| `FT-18`, `FT-20` | M4 | `PARTIAL` | Explicitly tagged in `m4-replay-and-recovery.test.ts`, `m4-commercial-ops.test.ts`, `phase-4-acceptance.test.ts` | Pass on local PG16 HTTP; manual HTTP-only silos disconnected from live runtime & real external payment/multi-node infra. |

## 5. Critical Production-Wiring Blockers & Unsigned M0 Decisions

Before advancing out of Stage 0 realignment or claiming M1–M4 completion, the following audited blockers MUST be resolved:

1. **Zero PostgreSQL RLS & Tenant DB Context (`ENG-002`, `G02`, `H14`):** `0/129` tables have RLS, only superuser `opc` exists, and `packages/kernel/src/db/client.ts` never sets `SET LOCAL app.company_id` or switches to a non-superuser role.
2. **Global Non-Tenant In-Memory MCP Gateway & Restart Amnesia (`MCP-001/002`, `ENG-010`, `G19`):** `ManagedMcpGateway` & `ExternalMcpManager` are process-global singletons without DB persistence or tenant scoping; server boot never hydrates `opc.capability_head` Tools; quarantine unregisters tools across all companies.
3. **Unwired `actionAdapter` & Missing `reconcileFact` HTTP/CLI Route (`GOV-005`, `ENG-004`, `G09/G10`):** Production `index.ts:485` never configures `actionAdapter` (blocking every outbound `prepare_action` in `AgentHarness`), and `reconcileFact` (`actions.ts:3229`) has zero HTTP/CLI endpoints.
4. **Manifest Runtime Bypass & Context L8 Cliff Wipe (`AGX-002`, `CTX-002`, `G16`):** `stepMcpGateway` never enforces `allowed_operations_json`, HR `TRIAL` agents are un-executable dead code (`CREATED, active=false`, 0 grants), and `background-runtime.ts` stuffs 9 critical blocks into droppable L8 `scratch`.
5. **Disconnected `@opc/org`, `@opc/operations`, & `@opc/evolution` Silos (`ORG-003`, `REV-008/013`, `LIFE-07-03`):** Zero imports of `@opc/org` or `@opc/operations` business/proactive/attention services in `background-runtime.ts`; `background-runtime.ts` never emits `recordCanaryTelemetryAndGuard`; 11 `@opc/org` functions and `opc.inbox_receipt` are dead; serial in-tick step `await` blocks housekeeping & parallel DAG branches.
6. **Toy Hash-Only Embedder, Zero Live Codex Adapter & Missing Goal Engine (`RAG-001`, `DEV-002`, `GOAL-001`):** Only 64-dim FNV-1a `DeterministicEmbeddingProvider` exists (disabled by default in `index.ts`), `opc-local/codex:0.172.0-linux-x64` is unprobed & unwired, and no persistent multi-task Goal/Objective/KPI entity exists.
7. **Unsigned M0 Founder & Architecture Decisions (`AUD-01`, `AUD-02`, `FD-04`, `AUD-08`):** `ADR-0001`–`ADR-0043` (+ missing `ADR-0044`), all 9 `DEPENDENCY_REVIEW.md` rulings, `GAP-03` 11/16 freeze, quota policy initial values, MVP news source rights (`GAP-15`), pre-registered evaluation rubric (`GAP-10`), and RTO/RPO targets (`GAP-08`) remain unsigned.
