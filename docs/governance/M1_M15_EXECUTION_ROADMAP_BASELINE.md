# OPC OS M1–M15 全生命周期执行路线图与防越界基线（M1–M15 Execution Roadmap Baseline）

> ### 版本一致性与治理边界元数据（6-Field Consistency Header — Synchronized with [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)）
> - **Audit Baseline SHA:** `ea4f41cf984951fc819d69298840758a92841b36` (`ea4f41c`, `feat/v4-realignment-stage0-m0`; commit `docs(compliance): close M1-G07 BLK-C01 via Founder Path B Q-15 amendment, human NVD PDF & 5/5 sign-offs`; 延续 `27c2169` M0 Closure Prep 与 `5399b58` `Q-13` 正式化；本 PR #1 同步与加固叠加于 `ea4f41c` 之上，活跃 `migrations/0000..0010` 与 `opc_dev` 全程 **100% 不可变零改动**，待 post-push CI 验证)
> - **Last Verified Remote CI SHA:** `ea4f41cf984951fc819d69298840758a92841b36`（GitHub Actions Push Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521)，`run_number: 22`，UTC `2026-12-11T15:34:22Z–15:48:20Z` [`838s`]，**9/9 Checks `completed/success`**，`.github/workflows/ai-ux-live.yml` 零自动触发；`unit` **40/40 文件 561/561 测试**、`docker-sandbox` **4/4 文件 97/97 测试**、`pg-integration` **61/61** 全入网 (21 shard 1 + 39 shard 2 + 1 sandbox)、`e2e` **7** 文件、`ui-e2e` **3** 规格文件 / **20/20** WCAG 2.1 AA = `ea4f41c` 基线全仓 **`111`** 套追踪测试/规格文件，**默认 CI 活体模型 E2E = `0`**；另如实披露 PR #1 `pull_request` Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452) `16:23:07Z–16:30:45Z` `458s` **8/9** [`pg-integration (core-governance-and-batch5)` `#150121331395` `batch3-runtime-org-ops-canary.test.ts:1075` 瞬态 canary 时序竞态，已于 PR #1 加固修复中]；延续历史前序 9/9 CI 基线：`27c2169` Run `#48803358247` `499s`、`5399b58` Run `#48782585199` `515s`、`448acd8` Run `#48729671396`、`d0708d4` Run `#48703203354`）
> - **Evidence Type:** `V0/V1_DESIGN_ONLY`（`OPC-OS-v4.0.0-draft`, 301 reqs）+ `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` + `GITHUB_ACTIONS_PG16_CI`（一次性 PG16 容器 ≠ `opc_dev` / 生产库；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-11`（基于 `ea4f41c` Push Run `#48815056521` `2026-12-11T15:34:22Z–15:48:20Z`、`M1-G07 / BLK-C01` Path B 5/5 闭环 `2026-12-11T15:26:00Z` 与 PR #1 `#48824332452` `16:23:07Z–16:30:45Z` 实证基线；同步对齐 `Q-13` Option A `M1–M4` 正式化档案 [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)、[`FOUNDER_DECISIONS.md`](./FOUNDER_DECISIONS.md)、[`M1_ENTRY_BLOCKER_REGISTER.md`](./M1_ENTRY_BLOCKER_REGISTER.md) 与机器可读索引 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 PG `16.16` 容器, Docker `opc-local/codex:0.172.0-linux-x64`；**`opc_dev` 只读复核维持 `0/129` RLS 零触碰**）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | **`NOT PRODUCTION-READY`** | **`REAL_PRODUCTION_BUSINESS = 0`** | Founder 决策台账 **`29/51`**（`56.9%` 原始勾选 / `29/50 = 58.0%` 可执行签批 / `30/51` 槽位已决 = Bucket 1 M0→M1 强制决策 `100%` 完成；ADR 已签 `8/44`，余 `36/43` `ADR-REMAINING` 留归 M1 执行期）| M1 准入门禁 **`7/10` CLOSED**（`M1-G01`, `M1-G02` Stage 1 [`BLK-E02`], `M1-G03`, `M1-G05` [`BLK-E03`], `M1-G06` [`BLK-E04` Path 2], **`M1-G07` [`BLK-E04b` + `BLK-C01` CLOSED `2026-12-11T15:26:00Z` via Founder Path B `Q-15` 修订、人类浏览器 NVD PDF `519,688 B`、IETF IPMC TLP 5.0 `CURRENT_CONFIRMED` 与 5/5 源签收，`verified_whitelist_count = 5`，有效期 `2027-06-01T00:00:00Z`，`github-releases-ghsa` 严格 GHSA-only，`automated_ingestion_blocked = true`]**, `M1-G09` [`ea4f41c` Push Run `#48815056521`]）+ **`1/10` 准入决策已清**（`M1-G04`: `RLS-PLAN-A` 已签，实库 `0011` 切库 `BLK-E05` 严格归 M1 加固）+ **`1/10` 条件非阻塞 `PARTIAL`**（`M1-G10`: `blockUnconfiguredOutboundDispatch: true`）+ **唯一剩余 `1/10` 硬阻塞 `BLOCKED`（100% 仓库管理员负责 — Pre-M1 工程与合规硬阻塞均已归零）**：**`M1-G08`**（仓库管理员 `zcking2026-cpu` Branch Protection `NOT_ACTIVE`，`2026-12-11T13:21:24Z` 实查 `4/4` 分支 `protected: false`）

> [!IMPORTANT]
> **非扩张与严格防越界铁律（Non-Expansion & Non-Bleed Guard — Binding Governance Constraint）**
> 1. **严守 `M0 NOT_CLOSED / DO NOT ENTER M1`：** 本路线图基线同步于已验证提交 `ea4f41c`（PR #1 同步与加固待 post-push CI）之上，旨在为 M0 关门后的全周期演进建立唯一、诚实、可审计的工程与治理坐标；**本文件绝不扩张 M0 范围、绝不宣告 M0 关门、亦绝不授权启动 M1 执行**。`M1-G07`（人类 Founder/法务 `BLK-C01`）已于 `2026-12-11T15:26:00Z` 闭环，在唯一剩余 M0 关门硬门禁 **`M1-G08`**（仓库管理员 Branch Protection Mode 1 `EXIT 0`）闭环前，任何工程代理均不得进入 M1。
> 2. **严禁抢跑破坏既有边界：** 本文件**绝不授权**执行实库 `0011` RLS 切库（`BLK-E05` 严格门禁于 M0 正式关门后的 M1 加固阶段）、**绝不授权**修改 `opc_dev`（保持 `0/129` RLS 零触碰）或篡改已应用的 `migrations/0000..0010`、**绝不授权**开启任何生产外部副作用派发（维持 `blockUnconfiguredOutboundDispatch: true`）或自动化外网抓取（尽管 `BLK-C01` 白名单已达 `verified_whitelist_count = 5`，但活体自动抓取仍保持 `automated_ingestion_blocked = true` / `automated_ingestion_authorized = false` 直至 M1/M3 首个活体摄取边界落地并实测 `CRAWL_DENIED`）。
> 3. **`Q-13` / `ADR-0016` 架构硬约束（Scope `M1–M4`）：** PostgreSQL 为 M1–M4 期间**唯一权威持久化工作流业务状态存储**；Temporal **不得**作为第二任务、预算或授权权威；任何外部编排仅可调用经授权的幂等 OPC OS 命令（`CommandBus`）；未来引入 Temporal 必须另立独立 ADR 并获 Founder 书面批准。
> 4. **核心交付与条件远期严格分界：** 仅 **M0–M4（`PK00`–`PK16`）** 属于 `DEVELOPMENT_DAG.yaml` 授权核心交付里程碑；**M5–M15（`LP05`–`LP15`, 38 项 `LIFE-*`）** 在 `LONG_TERM_DAG.yaml` 中明确标注为 **`conditional_not_authorized`**，严禁在缺乏 M4 真实商业实绩、独立 ADR 与 `Q-L01..Q-L06` 书面签批前提前实施；且 **M15（`LP15`）为滚动企业成熟度评估，绝非软件开发包**。
> 5. **机器可读同步锚点：** 本路线图与 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)、[`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)、[`FOUNDER_DECISIONS.md`](./FOUNDER_DECISIONS.md)、[`M1_ENTRY_BLOCKER_REGISTER.md`](./M1_ENTRY_BLOCKER_REGISTER.md) 及 [`ARCHITECTURE_GAP_REGISTER.md`](./ARCHITECTURE_GAP_REGISTER.md) 保持口径一致。*注：仓内 301 项全量追溯矩阵（[`DESIGN_TO_CODE_TRACEABILITY.md`](./DESIGN_TO_CODE_TRACEABILITY.md) / [`IMPLEMENTATION_STATUS.md`](./IMPLEMENTATION_STATUS.md)）及历史快照文档（如 [`M0_CLOSURE_REVIEW.md`](./M0_CLOSURE_REVIEW.md)、[`ARCHITECTURE_GAP_REGISTER.md`](./ARCHITECTURE_GAP_REGISTER.md)）按反注水纪律保留 Batch 5.4.2（`0c34c9f`, `2026-12-09`）301 行冻结统计快照（`36 V / 216 P / 7 IU / 10 B / 32 NS`），实时 M0 门禁、签批与 CI 状态一律以 `ea4f41c`（Push Run `#48815056521`；PR #1 `#48824332452` 竞态修复中）及 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json) 为准。*

---

## §1. 总体阶段架构总览与授权边界（`M0`–`M15` Master Stage Architecture & Authorization Map）

### 1.1 全生命周期 DAG 分层与授权流向

```mermaid
flowchart TD
    M0["M0: 契约冻结与底座探针 (PK00-PK03, 31 reqs)\nStatus: NOT_CLOSED / DO NOT ENTER M1"]
    G_M0{"M0 关门硬门禁\nM1-G07 已闭环 · 唯一剩余 M1-G08 Branch Protection"}

    subgraph CORE["授权核心交付梯队 Core Delivery (DEVELOPMENT_DAG.yaml: PK04-PK16, PG Sole Authority Q-13/ADR-0016)"]
        M1["M1: 确定性执行内核与最小闭环\nPK04-PK09 (132 reqs) · 10 大内核能力 + 0011 RLS"]
        M2["M2: 递归组织、LCA 路由与有界 HR/编译器\nPK10-PK11 (21 reqs) · ADR-0044 Stage 3"]
        M3["M3: 知识 RAG、Codex 研发、MCP/Skill 进化与 A/B/C\nPK12-PK14 (55 reqs) · DEV-001 + Q-09"]
        M4["M4: 有界真实商业运营、财务与跨机容灾\nPK15-PK16 (14 reqs) · Q-08/12/14 + SEC7-OUTBOUND"]
        M1 --> M2 --> M3 --> M4
    end

    G_M4{"Post-M4 条件授权总闸\n真实商业实绩 + 独立 ADR + Q-L01..Q-L06 签批"}

    subgraph COND["未授权条件远期梯队 Conditional Not Authorized (LONG_TERM_DAG.yaml: LP05-LP14, 35 LIFE-* reqs)"]
        M5["M5 (LP05): 持续经营与运营成熟度\nQ-L01 · Dep: PK16"]
        M6["M6 (LP06): 高级智能资源优化\nQ-L02 · Dep: LP05, PK14"]
        M7["M7 (LP07): 受控系统自主研发\nQ-L05 · Dep: LP05, PK13"]
        M8["M8 (LP08): 多公司与集团治理\nQ-L03 · Dep: PK16"]
        M9["M9 (LP09): 开放能力生态与 SDK\nQ-L04 · Dep: PK13"]
        M10["M10 (LP10): 通用企业基础设施与多部署\nQ-L04 · Dep: LP05"]
        M11["M11 (LP11): 自主创新与商业孵化\nDep: LP05"]
        M12["M12 (LP12): 科学经营与因果决策\nQ-L02 · Dep: LP05"]
        M13["M13 (LP13): 独立企业联邦协作\nQ-L03 · Dep: PK16"]
        M14["M14 (LP14): 持续技术适应与可移植迁移\nQ-L05 · Dep: LP05"]
        M5 --> M6
        M5 --> M7
        M5 --> M10
        M5 --> M11
        M5 --> M12
        M5 --> M14
    end

    M15["M15 (LP15): 滚动企业成熟度评估 (3 LIFE-* reqs)\nNOT a Software Build Package · Q-L06 · Dep: LP05"]

    M0 --> G_M0 --> M1
    M4 --> G_M4
    G_M4 --> M5
    G_M4 --> M8
    G_M4 --> M9
    G_M4 --> M13
    M5 --> M15
```

### 1.2 仓库客观实施盘点（Honest Repo Reality on `ea4f41c`）

- **活跃数据库迁移（`migrations/0000`–`0010`）：** 共 `11` 个 SQL 文件、`129` 张 `opc.*` 基表、`499` 条复合租户锚定外键（`public.opc_schema_migrations` 账本）。实库 **`opc_dev` 仍为 `0/129` 表启用 RLS**（仅超级用户 `opc` 零触碰）；暂存候选迁移 `docs/migrations/0011_rls_candidate/`（前向 `0011_rls_non_superuser_candidate.sql` + 原子单 `DO` 对称回滚 `0011_rls_non_superuser_rollback.sql`）在一次性 PG16 容器通过 **`12/12 PASS`**（`batch5-rls-migration-readiness.test.ts` `11/11` + `m0-rls-isolation-prototype.test.ts` `1/1`），未晋升至活跃 `migrations/`。
- **代码架构拓扑：** `8` 个 Monorepo 包（`@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/org`, `@opc/evolution`, `@opc/operations`, `@opc/runtime`, `@opc/gateway`）+ `3` 个应用入口（`apps/server` Fastify REST/SSE/后台运行态、`apps/cli`、`apps/console` React/Vite SPA `index-BCo-rusc.js`）。
- **自动化测试实况（`ea4f41c` Push Run `#48815056521` `838s` 9/9 PASS；另如实披露 PR #1 `#48824332452` `8/9` canary 时序竞态已于 PR #1 修复，并保留历史 `27c2169` `#48803358247` 与 `5399b58` `#48782585199`）：** `ea4f41c` 基线全仓共 **`111`** 个追踪测试/规格文件——`unit`（`40` 文件 / `561` 用例）、`docker-sandbox`（`4` 文件 / `97` 用例，含 `sandbox-and-probes` `69/69` 与实时 Linux Docker `sandbox-security` `10/10`）、`pg-integration`（`61/61` 全入网：21 shard 1 + 39 shard 2 + 1 sandbox）、`e2e`（`7` 个阶段验收套件）、`ui-e2e`（`3` 个 Playwright 规格文件 / `20/20` WCAG 2.1 AA；本 PR #1 工作树新增 `tests/unit/background-runtime-setup-park.test.ts` 待推送 CI）。**默认 CI 活体模型 E2E 为 `0`**，**`REAL_PRODUCTION_BUSINESS = 0`**。
- **预建脚手架与真实空白诚实边界：** 仓库已在 M1–M4 之上预建 `0005`–`0008` 的合成 M5–M7 脚手架（多为 HTTP/UI 孤岛且零真实生产运营窗口）；**M8–M13 100% 为 `NOT_STARTED`**（`0` 表、`0` 包、`0` 路由、`0` 测试）；**M14–M15 无专用运行态实现**（仅具端口抽象与治理追踪文档）。

### 1.3 `M0`–`M15` 主阶段授权与覆盖总表（301 项 v4.0.0 需求精确对齐）

| 里程碑 | v4.0.0 权威名称与定位 | 工作包（严格硬依赖） | 需求数（合计 301） | 授权状态 | 关键门禁 | 当前仓库实况（`ea4f41c` + Batch 5.4.2 301 需求滚算 `V/P/IU/B/NS`） |
|---|---|---|---:|---|---|---|
| *(前置)* **M0** | **契约冻结、真实探针与基线** *(Contract Freeze, Real Probes & Baselines)* | `PK00`（`—`）, `PK01`–`PK03`（`PK00`） | **31** | **Core Delivery（进行中 — `M0 NOT_CLOSED`）** | `G01–G04`, `FG-27..29`, `E01`, `H04/14`, `API-01/03`, `M1-G01..G10` | `0000_phase0_meta.sql` (1 表) + 探针 + `THREAT_MODEL.md` + `docs/evaluation/` + `docs/compliance/` + `ADR-0044` + `OPENAPI.yaml` + 暂存 `0011`；Batch 5.4.2 快照 `1/26/1/3/0`；**`ea4f41c` 实时进展：`7/10` 门禁 `CLOSED`（含 `M1-G07 / BLK-C01` Path B 5/5 闭环，`verified_whitelist_count = 5`，`automated_ingestion_blocked = true`）、`M1-G04` 决策已清、仅余唯一仓库管理员硬阻塞 `M1-G08`**。 |
| **M1** | **确定性内核、单任务 Harness、配额与最小闭环** *(Deterministic Kernel, Single-Task Harness, Quotas & Minimal Closure)* | `PK04`（`PK01,PK02`）→ `PK05`（`PK04`）→ `PK06`（`PK04,PK05`）→ `PK07`（`PK05,PK06,PK02`）→ `PK08`（`PK07,PK03`）→ `PK09`（`PK08`） | **132** | **Core Delivery（授权目标 — 当前 `DO NOT ENTER M1`）** | `G05–G16`, `FT-01..09`, `FG-01..12/17..21/23..26/30`, `E02..12`, `H01..03/05..09/11/12`, `QTA-G01..06` | `0001` (35 表), `0009` (5 表), `0010` (2 表+18 ALTER)；核心 5 包 + 3 应用已实质建设（快照 `30/95/3/0/4`，`NS`: `ECO-EXT-001`, `INT-011`, `WGT-007`, `AGX-003`；*注：`INT-011` 与 `WGT-007` 保留其原始 `PK08` [M1 132 项需求快照] 追溯归属且当前为 `NOT_STARTED`，须在 M1 退出前作出显式处置——在 M1 交付有界静态路由切片，或由 Founder 于 M1 退出时书面延期批准将动态模型档位升降级移交 M3 路由校准，严禁与 §4 M3 边界墙静默冲突*）；**M1 执行期仍需完成 `BLK-E05` 实库 `0011` RLS、`BLK-E06` Stage 2、`BLK-E07`、`MVP-03..06` 接线、`E12` 受控活体回归及 7 项 M1 执行期决策**。 |
| **M2** | **递归组织、LCA 路由与有界 HR/编译器** *(Recursive Organization, LCA Routing & Bounded HR/Compiler)* | `PK10`（`PK09`）→ `PK11`（`PK10`） | **21** | **Core Delivery（依赖 M1 退出）** | `G17`, `FT-10..12`, `AC-A02/03/05/41–43/48/56`, `RCX-03`, `QTA-G01/05` | `0002_m2_org_and_hr.sql` (13 表) + `@opc/org` + `org-routes.ts`；快照 `1/20/0/0/0`；当前多为 HTTP/CLI 孤岛（仅 Mailbox/Handoff TTL 已接 `tickHousekeeping`，LCA/交接/HR `TRIAL`/`trial_envelope_id`/Stage 3 复合主键与 `opc.agent_session` 待 M2 实现）。 |
| **M3** | **知识/RAG、Codex 研发、MCP/Skill 进化与受控 A/B/C** *(Knowledge/RAG, Codex R&D, MCP/Skill Evolution & Controlled A/B/C)* | `PK12`（`PK11`）→ `PK13`（`PK12,PK02`）→ `PK14`（`PK13`） | **55** | **Core Delivery（依赖 M2 退出）** | `G18–G20`, `FT-13..17/19`, `FG-13..16/22`, `H10`, `RCX-02/04`, `PROD-08/12` | `0003` (20 表+1 seq) + `@opc/evolution` + `evolution-routes.ts` + DB Tool 回填 + L5 Skill + `HttpEmbeddingProvider`；快照 `3/46/0/4/2`（`B`: `DEV-002` [M0 探针闭环，生产 `DEV-001` 开放], `HND-037`, `SPEC-M032`, `WGT-011`; `NS`: `RAG-004`, `SCH-006`）；缺生产 Codex `DEV-001`、神经向量 `Q-09`、实盘 A/B/C 评估器。 |
| **M4** | **有界真实商业运营、主动工作、财务与容灾** *(Bounded Real Business Operations, Initiatives, Finance & DR)* | `PK15`（`PK14`）→ `PK16`（`PK15`） | **14** | **Core Delivery（依赖 M3 退出；单公司 v1.0 闭环终点）** | `G21–G22`, `FT-18/20`, `INIT-01/02`, `H13`, `E2E-02`, `PROD-06/10–12` | `0004` (19 表) + `@opc/operations` + `operations-routes.ts` + 主动 UTC 扫描 & `P1`/`P2` 注意力 + 单机 DR 演练；快照 `1/10/0/1/2`（`B`: `AUD-08`; `NS`: `WGT-008`, `REV-007`）；缺跨任务 Goal/KPI 引擎、生产外发/CRM/支付、跨机 DR 锚（`Q-14`）、SLO/RTO/RPO（`Q-08`）与真实商业试点（`Q-12`）。 |
| *(历史桶)* **LATER** | **不可执行历史重分配桶** *(Non-Executable Historical Bucket)* | `PK17`（`PK16`）→ 重映射至 `LP06/08/09/12/14` | **10** | **Non-Executable Historical Bucket** | 仅历史映射（不可独立排期执行） | 快照 `0/8/0/1/1`（`B`: `TECH-002`; `NS`: `REV-015`）；精准重分配至 `LP06`（`SCH-009`,`MEM-004`,`INT-014`,`WGT-012`,`REV-016`）、`LP08`（`GOV-007`）、`LP09`（`SPEC-M030`,`REV-015`）、`LP12`（`SPEC-M026`）、`LP14`（`TECH-002`）。 |
| **M5** | **持续经营与运营成熟度** *(Sustained Operations & Operational Maturity)* | `LP05`（`PK16`） | **4** (`LIFE-05-01..04`) | **`conditional_not_authorized`**（待 M4 实绩 + 独立 ADR + `Q-L01`） | `LG-05` | 预建合成脚手架 `0005` (8 表) + `0008` + `maturity-routes.ts`（快照 `0/1/3/0/0`）；`SAFE_STOP`/`READ_ONLY` 已活体拦截，但 `fallbackModelGateway` 未接线且 `0` 真实 30/90 天生产观测窗。 |
| **M6** | **高级智能资源优化** *(Advanced Intelligent Resource Optimization)* | `LP06`（`LP05, PK14`） | **4** (`LIFE-06-01..04`) | **`conditional_not_authorized`**（待 `LP05` + `PK14` + 独立 ADR + `Q-L02`） | `LG-06` | 预建合成脚手架 `0006` (10 表) + `0008` + `optimization-routes.ts`（快照 `0/4/0/0/0`）；规范 `CognitiveStrategyRecord` 已接运行态，但校准/投机分支/GPU 池/蒸馏全为 HTTP 孤岛（`0` 真实 ML 训练）。 |
| **M7** | **受控系统自主研发** *(Controlled Autonomous System R&D)* | `LP07`（`LP05, PK13`） | **4** (`LIFE-07-01..04`) | **`conditional_not_authorized`**（待 `LP05` + `PK13` + 独立 ADR + `Q-L05`） | `LG-07` | 预建合成脚手架 `0007` (7 表) + `0008` + `self-rd-routes.ts`（快照 `0/4/0/0/0`）；`telemetryOnly: true` 灰度遥测写回已接线，但 `canaryModelGateway` 未接线且 Staging 仅用示例脚本。 |
| **M8** | **多公司与集团治理** *(Multi-Company & Group Governance)* | `LP08`（`PK16`） | **4** (`LIFE-08-01..04`) | **`conditional_not_authorized`**（待 `PK16` + 实库 RLS + 独立 ADR + `Q-L03`） | `LG-08` | **`NOT_STARTED`（100% 空白，`0/0/0/0/4`）** — 无集团/控股身份、跨公司服务合约、公司间结算或分立退出机制。 |
| **M9** | **开放能力生态与 SDK** *(Open Capability Ecosystem & SDK)* | `LP09`（`PK13`） | **4** (`LIFE-09-01..04`) | **`conditional_not_authorized`**（待 `PK13` + 强隔离 + 独立 ADR + `Q-L04`） | `LG-09` | **`NOT_STARTED`（100% 空白，`0/0/0/0/4`）** — 无开发者插件 SDK、签名市场供应链、脱敏可移植组织蓝图或商业许可结算。 |
| **M10** | **通用企业基础设施与多部署形态** *(Generic Enterprise Infrastructure & Multi-Deployment)* | `LP10`（`LP05`） | **3** (`LIFE-10-01..03`) | **`conditional_not_authorized`**（待 `LP05` + 独立 ADR + `Q-L04`） | `LG-10` | **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 仅单机开发 `docker-compose`，无 K8s/Helm/离线专有云/多租户 SaaS 拓扑、噪邻隔离或托管计量。 |
| **M11** | **自主创新与商业孵化** *(Autonomous Innovation & Commercial Incubation)* | `LP11`（`LP05`） | **3** (`LIFE-11-01..03`) | **`conditional_not_authorized`**（待 `LP05` + 独立 ADR） | `LG-11` | **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 无机会研究组合库、受限商业孵化沙盒或投资阶段门/退出损益账本。 |
| **M12** | **科学经营与因果决策** *(Scientific Operations & Causal Decision-Making)* | `LP12`（`LP05`） | **3** (`LIFE-12-01..03`) | **`conditional_not_authorized`**（待 `LP05` + 真实数据 + 独立 ADR + `Q-L02`） | `LG-12` | **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 无时点预测校准、预注册因果推断识别框架或不确定性/敏感性决策模型。 |
| **M13** | **独立企业联邦协作** *(Federated Inter-Company Collaboration)* | `LP13`（`PK16`） | **3** (`LIFE-13-01..03`) | **`conditional_not_authorized`**（待 `PK16` + 法务协议 + 独立 ADR + `Q-L03`） | `LG-13` | **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 无跨法人联邦 mTLS/OIDC 信任边界、双边跨企事务协议或争议结算账本。 |
| **M14** | **持续技术适应与可移植迁移** *(Continuous Tech Adaptation & Migration)* | `LP14`（`LP05`） | **3** (`LIFE-14-01..03`) | **`conditional_not_authorized`**（待 `LP05` + `Q-14` + 独立 ADR + `Q-L05`） | `LG-14` | **基本 `NOT_STARTED`（`0/1/0/0/2`）** — 仅 `LIFE-14-02` 因 `ModelGatewayPort`/`CodingRuntimePort`/结构化 Checkpoint 为 `PARTIAL`（`fallbackModelGateway` 未接线）；版本化验权导出（`LIFE-14-01`）与供应商退役迁移演练（`LIFE-14-03`）均 `NOT_STARTED`。 |
| **M15** | **滚动企业成熟度评估** *(Rolling Enterprise Maturity Assessment)* | `LP15`（`LP05`） | **3** (`LIFE-15-01..03`) | **`conditional_not_authorized` · NOT a Software Build Package**（滚动治理评估，需 `Q-L06`） | `LG-15` | **非软件开发包（`0/1/0/1/1`）** — `LIFE-15-01` `BLOCKED`（需 M0–M5+ 真实经营实证）；`LIFE-15-02` `PARTIAL`（治理台账与 Test 7 锁步存在，远端 Branch Protection `NOT_ACTIVE`）；`LIFE-15-03` 长期经营暂停/接管/退出实演 `NOT_STARTED`。 |
| **合计** | **全生命周期 16 阶段（`M0`–`M15` + `LATER`）** | **29 个工作包（`PK00`–`PK17` + `LP05`–`LP15`）** | **301** | 核心 `253`（M0–M4）+ 历史桶 `10`（`PK17`）+ 条件远期 `38`（`LP05`–`LP15` `LIFE-*`，其中 `LP15` 含 3 项非软件评估） | `G01..G22`, `FT-01..20`, `LG-05..15` | Batch 5.4.2 全量滚算 `36 V / 216 P / 7 IU / 10 B / 32 NS`（`ea4f41c` 已推进 Pre-M1 Phase 1–2.1 工程闭环、`Q-13` 正式化与 `M1-G07 / BLK-C01` Path B 5/5 闭环，严格维持 `M0 NOT_CLOSED`）。 |

---

## §2. M1 确定性执行内核深度蓝图（10 大核心能力 — NOT Just an Admin Console!）

> [!NOTE]
> **M1 的真实工程定位（Anti-Oversimplification Rule）：**
> M1（`PK04`–`PK09`, `132` 项需求）**绝不是**一个“后台管理面板 + 简单 LLM 对话壳”。M1 是整个 OPC OS 的**确定性、PostgreSQL 唯一权威、事务化多步骤 Agent 执行内核与治理底座**。Agent 与模型输出在 M1 中一律被视为**不可信意图（Untrusted Intent）**；所有任务流转、租约围栏、预算守恒、并发排队、工具鉴权、审批职责分离（SoD）、急停恢复与不可变审计均必须在 PostgreSQL 16 事务内由确定性代码强制执行。Founder Console（能力 #8）仅是内核治理与交付的可观测交互面之一，绝不能替代内核 10 大能力中的其余 9 项。

### 2.1 M1 十大数据与执行内核能力全景矩阵（Live Code vs Remaining M1 Hardening）

| # | M1 核心内核能力 | 当前已验证活体代码锚点（PG16 / Push CI Run `#48815056521`） | 核心 DB 不变量与安全守卫 | M1 执行与加固阶段剩余必做项（M1 退出 / M2 准入前强制闭环） | 验收标准与回归套件 |
|---:|---|---|---|---|---|
| **1** | **持久化任务执行（Task / Run / Step / DAG / Plan）** | `migrations/0001_m1_kernel.sql`（35 表）, `0010_orchestration_clarification_replan.sql`（2 表 + 18 ALTER）, `packages/kernel/src/services/tasks.ts`, `apps/server/src/routes.ts`（`POST /api/tasks` 含 `BLK-E02` HTTP `400` 调用方 `taskId`/`stepId` 剥离 + PG `23505` savepoint 重试/耗尽保护, `POST /api/tasks/:id/transition`）, `apps/server/src/founder-threads-routes.ts` | `opc.task`/`opc.run`/`opc.step`/`opc.step_dependency`/`opc.plan_version`（`uq_plan_version_one_active`）、`opc.command_receipt` RFC 8785 幂等、严格单调状态迁移、仅全部活跃步骤 `SUCCEEDED+PASS` 可转 `COMPLETED` | 1. **`BLK-E06` Stage 2（`#5 ActivatePlanRevision`）：** 将 `POST /api/founder-desk/tasks/:id/replan` 收敛至 `@opc/org` `lca-router.ts`（`validatePlan` + `activatePlanRevision`），彻底消除直接写 `opc.plan_version` 旁路；<br>2. **`BLK-E05`：** 将任务/线程路由直连 `*.query` 与 `withTransaction` 重构为 `withTenantTransaction(..., companyId, ...)` 并在实库 `0011` `FORCE RLS` 下回归；<br>3. 明确死表 `opc.inbox_receipt`（`0001:195`）在 M1/M2 的启用或退役处置。 | `m1-tasks-leases-waits`, `orchestration-e2e` (26/26), `batch5-api-auth-matrix` (13/13), `G05`, `E02`, `E03` |
| **2** | **多步骤 `AgentHarness` 执行引擎** | `packages/runtime/src/{harness,context-assembler,loop-detector,profile-router,structured-output}.ts`, `apps/server/src/background-runtime.ts`（双通道 `tickHousekeeping` + 有界并发 `tickSteps`、`bigint` 老化、双实例跨租户公平 34/34、L5/L6 抗蒸发分层、每次工具调用实时重查 DB Manifest/主体/授权/租约/守卫、`supportsReasoningEffort` fail-closed、`#cancelUnstartedReservedTicket` `READ_ONLY`/`SAFE_STOP` 预占清理、4 原语 `ModelDecisionSchema` [`packages/runtime/src/harness.ts:501`：`call_tool` / `prepare_action` / `ask_user` / `complete`；等待 `RegisterWait`、检查点、失败处理与动作提交均为独立运行态/内核操作，通用 `WAIT` 按 `CORE_ADR_DECISION_MATRIX.md:188` 保持内核内部路径]） | 3 阶段分段纪律（`Admit → 外部模型/工具/沙盒执行 → Observe`，严禁外部 I/O 持 `company_guard` 锁）；L5/L6 排除出 schema v1 checkpoint；单租户非特权隔离 | 1. **`BLK-E05` 核心重构：** 重构 `apps/server/src/background-runtime.ts` 全部 **`67` 处查询**（63 单行 + **4 多行 `:5193`, `:6014`, `:8819` [写 `UPDATE opc.media_storage_reservation`], `:9786`**）、分离 `hydratePromotedToolsFromDb` 的 `runtimePool`（`opc_runtime_svc`）、实现两阶段按公司分扇出（10 个 UUID-only `opc.runtime_list_*` 函数），并重构 `packages/evolution/src/evolution-pipeline.ts:3866-3946` 原始 `pool.connect()`；<br>2. 在 `opc_runtime_svc` 下实测 `#11 AssembleContext` 取数边界 RLS 隔离；<br>3. 补齐检查点恢复后外调前撤销复检（`AGX-006` / `E04`）。*(4→16 原语与 `opc.agent_session` 归 M2/Stage 3)* | `harness.test.ts`, `runtime-guards.test.ts`, `batch5-multi-instance-fairness` (34/34), `batch5-rls-migration-readiness` (实库切库后全量回归), `G15`, `G16`, `E04`, `E05` |
| **3** | **多 Agent 任务协作（M1 有界并行与 SoD）** | DAG 多步骤跨独立主体并行执行（`#selectQualifiedExecutor` 角色/能力匹配）、`opc.step_result` DB 级 `producer !== verifier` SoD `CHECK`（`0001:615`）、T0 `service` 确定性验收 vs 非 T0 人工验收路由、双实例并发安全、`@opc/org` Mailbox/Handoff TTL 周期清理 | 严禁生产者自验（`VerifyStep` SoD）；已提交 `PENDING` 结果严格单终态路由；提交前失败独立分流计入分母 | 1. 落地已签 **`Q-10` / `MVP-04`** M1 验收路由：接入确定性 T0 D2/D4/D5 校验器、临时证据落账、严格 `verifier !== producer` 单终态 `VerifyStep` 路由；<br>2. 接入确定性 **`>= 10%`** 预选随机人工抽检抑制钩子（防止高估自动验收通过率）。*(跨部门 LCA/交接/Mailbox 原语与非 T0 自主验收 Agent 严格留归 M2)* | `m1-governance-and-bootstrap`, `batch3-runtime-org-ops-canary` (9/9), `blk-e04b-evaluation-integrity` (6/6), `G14`, `H08`, `H09` |
| **4** | **Agent 生命周期管理接口（治理、编译与凭据）** | `packages/kernel/src/services/governance.ts`（`bootstrapCompany`, `createPrincipal`, `grantPermission`）、`packages/org/src/hr-compiler.ts`、`apps/server/src/org-routes.ts`（`#33`–`#37` Blueprint/Compile/Manifest/Identity HTTP 路由全 `VERIFIED`、退役 7 项阻塞检查含 `opc.asset_lineage_edge`、`CREATED` 态拦截 + 回滚后 `DENY` 审计） | 无模型自举（`opc init` / `BootstrapCompany`）；`principal.agent_lifecycle` 唯一权威；`CREATED` 零绕过；媒体票据绑定 `opc.api_token.id` 即时撤销 `401` | 1. **`BLK-E06` Stage 2：** 新增经 `CommandBus` 的自助 **`POST /api/logout`**，撤销调用方当前 `opc.api_token.id` 并同步切断 SSE 与媒体流票据；<br>2. **`BLK-E05`：** 随实库 `0011` 正式启用 `resolve_bearer_token_rls`（含 `GAP-RLS-07b` `agent_lifecycle = 'ACTIVE'` 纵深校验）。*(HR `TRIAL` 激活/`trial_envelope_id` 与 `#9`/`#10` `CreateSession`/`TransitionSession` 严格归 M2/Stage 3)* | `batch5-api-auth-matrix` (Tests 10–11 `#36`/`#37` + `#33–#35`), `batch5-deny-audit-security` (9/9), `E09`, `H03`, `API-01..04` |
| **5** | **预算、配额与并发队列控制** | `packages/kernel/src/services/{budget,quota-queue}.ts`, `packages/kernel/src/repositories/guard.ts`（`MicroUsd` BigInt 守恒 `CHECK (cap = free + delegated + held + risk + actual)`、超支诚实入账 `net_overspend` 冻结、缺失 `agent_quota_policy` fail-closed 零硬编码默认、锁后 `clock_timestamp()` Provider RPM/TPM 滚动窗守恒 `9/9 PASS`、`PUT /api/quota`）；Wave 2 已签参数：`5/3/10/60000ms`、`$2/$15/$100 + 20%` buffer、`Q-06`/`MVP-05`/`MVP-06`（`FOUNDER_DECISIONS.md:28`）熔断与 `24h` 对账 | `max_agents`（编制）与 `max_requests`（出站并发槽）解耦；`0` = 禁止非无限；排队期零租约/零投机预算；`usage_entry` 不可变触发器；*诚实披露：`promoteQueuedTickets` (`quota-queue.ts:2758,2769-2770`) 为两项具名内核 `opc.company_guard FOR UPDATE` 非 `CommandBus` 短维护事务之一* | 1. **`BLK-E06` Stage 2（`#28 CloseEnvelope`）：** 按已签 `ADR-0044` Option A 在 `budget.ts` 实现内核内部 `closeEnvelope(bus, input)`（零冗余公共 HTTP 路由）；<br>2. 落地已签 Wave 2 **`Q-06` / `MVP-05` / `MVP-06`**（`FOUNDER_DECISIONS.md:28`）租户初始化模板、**强制 `24h` 供应商计费对账节律**（含显式对账验收证据）与自动化熔断规则：连续 `3` 次核心失败 → 暂停审阅；`>= 2.0x` 信封或 `net_overspend > 0` → `SAFE_STOP`/`StopCompany`；**触及每日 `$15.00` 硬帽或试点总计 `$100.00` USD 硬帽均自动触发 `StopCompany`**（保留 `20%` Risk Buffer，须具备自动化触发验收证据，而非仅观测实耗阈值）；滚动质量 `< 80%` 或 `DeniedAuditPersistenceError`/安全异常 → `StopCompany`；<br>3. **`BLK-E05`：** 将 `quota-queue.ts:2769`（`promoteQueuedTickets`）切至 `withTenantTransaction` 并在实库 `0011` RLS 下实测。 | `m1-budget-and-quota` (9/9), `ft-01-to-09-fault-matrix` (`FT-01`), `G06`, `G07`, `G13`, `QTA-G01..06` |
| **6** | **可靠的暂停、恢复与失败处理** | `tasks.ts`（`pauseTask`, `resumeTask`, `cancelTaskSafe`, `claimStep` 租约续约/回收与三重纪元围栏）、`waits.ts`（`registerWaitInsideTx`, `wakeDueWaits` 遵守 `READ_ONLY`/`SAFE_STOP` 冻结）、`governance.ts`（`stopCompany`, `rearmCompany`）、`actions.ts`（`HANDOFF_MARKED → UNKNOWN` + `ReconcileFact` HTTP/CLI）、`replay-and-recovery.ts`（`FileExternalEpochAnchor`, DR 演练）、`founder-threads-routes.ts`（`/pause`, `/resume`, `/cancel`, `/clarifications/:id/answer`）、`FT-01..09` **9/9 PASS** | 三重围栏纪元（`step.epoch`, `company_guard.stop_epoch`, `recovery_epoch`）；`StopCompany` 与 `CommitAction` 在 `company_guard` 串行线性化；`RearmCompany` 绝不复活旧租约/旧任务；`UNKNOWN` 禁止盲重发 | 1. **`BLK-E06` Stage 2（`#32 RearmCompany`）：** 前向迁移 `0012_rearm_company_sod.sql` 新增 `opc.company_guard.stopped_by_principal_id` + DB 级 `approver !== stopper` SoD + 按已签 `ADR-0044` 落地**带外托管独立人类恢复主体（out-of-band vaulted human recovery principal）破窗机制**；<br>2. **`BLK-E06` Stage 2（`#17 WakeStep`）：** 将 `wakeDueWaits`（`waits.ts:572,578-579`）的全部两处活体调用点——`apps/server/src/background-runtime.ts:3480`（housekeeping 循环）与 `apps/server/src/background-runtime.ts:7184`（过期 setup-claim 恢复）——**共同收敛**至 `CommandBus` `#17 WakeStep`（内部 `service` 主体 + DR 栅栏 + `opc.audit_log` + `withTenantTransaction`）；<br>3. **`BLK-E05`（`GAP-RLS-03`）：** 补齐 `replay-and-recovery.ts:4945,5974` 恢复目标空库校验与 `opc.capability_eval_order_seq` 序列同步；<br>4. 关闭 M1 执行期 **`Q-05`**（`UNKNOWN` 人工/自动对账 SOP）。 | `ft-01-to-09-fault-matrix` (9/9), `m1-actions-and-stop`, `m4-replay-and-recovery`, `batch5-rls-migration-readiness` (11/11), `G08`, `G10`, `G11`, `G12` |
| **7** | **审批与人类介入机制（HITL & SoD）** | `actions.ts`（`prepareAction`, `approveAction` RFC 8785 `params_hash` + DB `not_requester` SoD `0001:882`）、`routes.ts`（`GET /api/approvals`, `/pending`, `/history` 5/5 CI, `POST /api/approvals/:id/approve`）、`founder-threads-routes.ts`（追问澄清与提案派发）、`proactive-and-attention.ts`（去重 `P1`/`P2` Founder Attention 收件箱）、`ApprovalsPage.tsx` | 发起者不可自批（`ApproveAction` SoD）；`params_hash` 防篡改；Founder 缺席默认 fail-closed 挂起 `WAITING_APPROVAL`；生产出站 `blockUnconfiguredOutboundDispatch: true` 阻断（`M1-G10`） | 1. **`BLK-E06` Stage 2（`#39 PromoteMemory`）：** 按已签 `ADR-0044` Option A 于 `packages/evolution/src/memory-rag.ts:1990` 强制实施严格 `not_producer` SoD（并同步更新 `m3-memory-and-rag.test.ts`）；<br>2. **`BLK-E06` Stage 2（`apps/server/src/mcp-routes.ts:1072-1112`）：** 将 `authorizeMcpAdminHuman` 前移至 QA 隔离策略抛错之前，确保越权拒绝落入 `CommandBus` `DENY` 审计；<br>3. 严守 `M1-G10` fail-closed（除非 Founder 另行书面签批 §7 `SEC7-OUTBOUND`）。 | `approval-history-api` (5/5), `batch5-api-auth-matrix` (13/13), `batch5-deny-audit-security` (9/9), `G09`, `G11`, `API-01..04` |
| **8** | **Founder Console（治理、审批与交付可观测工作台）** | `apps/console`（`index-BCo-rusc.js`, User Workspace + 8 个 AI Operations 页面、明暗主题、`verify:console` `4/35 PASS`、WCAG 2.1 A/AA `0 critical / 0 serious`、`ui-e2e` **`20/20 PASS`**、4 项破坏性操作确认弹窗、窄屏抽屉导航、`UX-011` 真实审批历史、`MediaTicketPreview` 绑定 `api_token.id` 即时撤销） | 仅依赖 `@opc/shared` + 鉴权 REST/SSE API；绝不直连 DB 或绕过 `CommandBus`；全部敏感回显经内核/共享脱敏层 | 1. 在 Stop / Approvals 视图暴露 `POST /api/actions/:id/reconcile` 人工对账操作界面；<br>2. 渲染成对 `brief.json` + `brief.md` 交付物及 `MVP-03`/`MVP-04` 5 维 Rubric 验收状态视图；<br>3. 在实库 `0011` `opc_app_svc` 非特权 RLS 后端上重跑完整 `ui-e2e`（`20/20`+）回归。*(Run 分叉与交互式断点调试器属 M2+/M4)* | `verify:console` (4/35), `ui-e2e` (20/20 WCAG 2.1 AA), opt-in `qa:ai-browser` |
| **9** | **完整事件追踪与不可变审计** | `opc.outbox_event`, `opc.audit_log`, `opc.command_receipt`（50 表 `protect_immutable_fact()` 防篡改触发器）、`packages/kernel/src/bus.ts`（`executeWithDeniedAudit`, `DeniedAuditPersistenceError` HTTP `500`, `ACTIVE_COMMAND_CAPTURE_ALS` Tests A–H `8/8` 单测 + `9/9` PG16 集成）、`packages/kernel/src/services/events.ts`（`readEvents()` 内核级直接脱敏）、`packages/shared/src/redaction.ts`（`5/5`）、`GET /api/events/stream` SSE 实时撤销与脱敏 | 单调递增 `company_guard.event_seq`；状态变更与 Outbox 同事务原子提交；`DENY` 审计写入失败强制 fail-closed 返回 HTTP `500`；事件流无密钥/凭据泄漏 | 1. **`BLK-E07` 生产告警接线（M1 退出前强制）：** 在 `apps/server/src/index.ts` 为 `CommandBusOptions.onDeniedAuditFailure`（`bus.ts:309,778,1317`）注入结构化告警与指标发射器，确保 `DeniedAuditPersistenceError` 即时触发值班告警；<br>2. **`BLK-E07` 脱敏边缘收口（CrossVerify `aud_2bdda2c65c345707` `F-006`）：** 修复 `packages/shared/src/redaction.ts:165,914`（调整 `URL_SCHEME_RE`/`redactUrlMatch` 与 `redactCredentialHeaderValues` 执行顺序，消除序列化绝对 URI `Digest` 头边界缺口）并补齐单测与 PG16 `readEvents()` 回归。*(OpenTelemetry 分布式链路追踪属 M2+/M4)* | `bus-denied-audit` (8/8), `batch5-deny-audit-security` (9/9), `redaction.test.ts` (5/5+), `E10`, `E11`, `H07` |
| **10** | **真实端到端任务交付（Vertical Closure & `E12`）** | 离线 PG16 + Docker E2E（`phase-1-acceptance.test.ts`, `orchestration-e2e.test.ts` `26/26`, `ui-e2e` `20/20`, `docs/evaluation/` 不可变 `HOLDOUT_NEWS_BATCH_V1` 夹具）；*诚实缺口：`founder-desk-routes.ts:4917,4958` 当前每最新 `step_result` 仅关联 1 个 `artifact_id`；默认 CI 活体模型 E2E = `0`* | `opc.artifact_version` + `LocalArtifactStore` 不可变内容寻址 SHA-256；`brief.json` + `brief.md` 双产物成对一致；受控试点预算硬帽（`$2/$15/$100 + 20%`）；Mode 1 离线 `--network=none` 零违规抓取 | 1. **`MVP-03`：** 实施 `opc.mvp.brief.v1` JSON Schema 校验器 + `brief.json`/`brief.md` 成对发布、检索与联合 SHA-256 校验（复用既有表，零新增表）；<br>2. **`MVP-04` / `Q-10` / `E12`：** 打通 M1 Mode 1 离线合成垂直闭环（`--network=none`，基于冻结 `HOLDOUT_NEWS_BATCH_V1`）+ 在已签 `$2/$15/$100` 硬帽内执行受控预算 opt-in 活体模型 E2E 回归（`E12`）；<br>3. **M1 全量退出硬门禁合流：** 完成 **`BLK-E05`**（实库 129 表 `0011` RLS 切库、`105/35/1` 调用点重构、4 组非特权角色 `opc_migrator`/`opc_app`/`opc_runtime`/`opc_recovery`、`API-01..04` 实库复验）、**`BLK-E06` Stage 2**、**`BLK-E07`**，并关闭 **7 项 M1 执行期 Founder 决策**（`Q-01`, `Q-02`, `Q-05`, `Q-11`, `ADR-REMAINING` 36/43, `SEC7-EGRESS`, `SEC7-RUNTIME`）。 | `phase-1-acceptance`, `orchestration-e2e` (26/26), `E12`（Mode 1 离线 + 受控预算活体 E2E）, 实库 `0011` RLS 全仓 9/9 CI |

### 2.2 M1 执行期强制收口清单（M1 Exit Hardening Summary）

M0 正式关门并获准进入 M1 后，M1 退出前必须顺序闭环以下 4 组硬交付（缺一不可退出 M1 或进入 M2）：
1. **实库 129 表非特权 `0011` RLS 切库（`BLK-E05` — 依已签 `RLS-PLAN-A`）：** 重构 `105` 处直连 `*.query`（含 `background-runtime.ts` `67` 处及 `founder-threads-routes.ts:1914,1968` `2` 处）、`35` 处 `withTransaction` 与 `1` 处 `packages/evolution/src/evolution-pipeline.ts:3866-3946` 原始 `pool.connect()`；补齐 `GAP-RLS-03`（`replay-and-recovery.ts:4945,5974` 空库校验与 `opc.capability_eval_order_seq` 序列同步）；单一协调提交晋升 `migrations/0011_rls_non_superuser.sql`（**且在 M1 获准加固阶段晋升 `0011` 与后续新增 `migrations/0012_rearm_company_sod.sql` 时，均须在对应的获批切库提交内同步协调更新 `scripts/verify-migrations.mjs` 与 `tests/unit/m0-governance-status-index.test.ts`**：严格保留 `0000..0010` 不可变性校验，同时随每份获批前向迁移激活逐项补充精确文件名与校验和预期）、完成 4 角色属主交接——其中应用/运行态服务角色 `opc_app_svc` 与 `opc_runtime_svc`（分别继承 `opc_app`、`opc_runtime`）严格满足 `rolsuper=false, rolbypassrls=false`，而按暂存 `0011` 角色契约（`docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql:808`、`RLS_FINAL_PREPARATION_REVIEW.md`、`RLS_FOUNDER_DECISION_PACKAGE.md`、`batch5-rls-migration-readiness.test.ts:3280,4041`）独立配置的非超级用户 `opc_migrator`（拥有 `SECURITY DEFINER` 辅助函数）与 `opc_recovery`（DR 还原专用）持受限属主/权限的 `rolsuper=false, rolbypassrls=true` 且零直接应用源路径访问——并全仓 PG16 实库 RLS 复验 `G02`/`H14`/`API-01..04`。
2. **`ADR-0044` Stage 2 & 安全收口（`BLK-E06` Stage 2 + `BLK-E07`）：** 落地 `0012_rearm_company_sod.sql`（`#32 RearmCompany` `stopped_by_principal_id` + 托管恢复主体破窗）、`#39 PromoteMemory` `not_producer`、`#17 WakeStep` 迁入 `CommandBus`、`#28 CloseEnvelope`（kernel-internal）、`#5 ActivatePlanRevision` 收敛至 `lca-router.ts`、`POST /api/logout`、`mcp-routes.ts:1072-1112` 守卫排序，以及 `BLK-E07`（`onDeniedAuditFailure` 生产告警 + `redaction.ts:165,914` `F-006`）。
3. **垂直交付与熔断接线（`MVP-03`/`04`/`05`/`06` + `E12`）：** `opc.mvp.brief.v1` 成对产物校验、T0 确定性 D2/D4/D5 + `>= 10%` 抽检钩子、已签配额/硬帽/熔断模板、Console 对账与交付视图、Mode 1 离线垂直闭环 + 受控预算 `E12` 活体回归。
4. **7 项 M1 执行期 Founder 决策（Category 2，不阻塞 M0→M1，强制阻塞 M1 退出）：** `Q-01`（早期转录不可恢复声明）、`Q-02`（`WGT-R-*` 重建别名入基线）、`Q-05`（`UNKNOWN` 对账容忍度 SOP）、`Q-11`（数据撤销与保留 SLA）、`ADR-REMAINING`（其余 `36/43` 份 ADR 逐份定性 `Approved`/`Amended`/`Deferred(M2+)`）、`SEC7-EGRESS`（确认全量维持 `--network=none`）、`SEC7-RUNTIME`（确认受控 Codex/Embedding 选型与预算路线）。

---

## §3. `M1`–`M15` 逐阶段完整基线规范（All 15 Stages × All 12 Mandatory Fields）

> **统一体例说明：** 以下 `§3.1` 至 `§3.15` 逐一规范 **M1 至 M15 全部 15 个阶段**，每个阶段严格包含全部 **12 项强制字段**（`1. 阶段目标`、`2. 核心功能`、`3. 前置依赖`、`4. 输入与输出`、`5. 核心架构`、`6. 数据库变化`、`7. Agent 能力`、`8. Founder 参与边界`、`9. 安全风险`、`10. 验收指标`、`11. 阶段退出条件`、`12. 下一阶段准入条件`），无一折叠或省略。

---

### §3.1 M1 — 确定性执行内核、单任务 Harness、配额与最小闭环（`PK04`–`PK09` · Core Delivery）

* **工作包与需求规模：** `PK04`–`PK09`（`132` 项 v4.0.0 需求） | **授权状态：** Core Delivery（当前受 M0 阻塞：`DO NOT ENTER M1`） | **仓内现状（`ea4f41c`）：** 实质建成（`0001`/`0009`/`0010` + 5 核心包 + 3 应用）；仍缺实库 `0011` RLS 切库（`BLK-E05`）、`BLK-E06` Stage 2、`BLK-E07`、`MVP-03..06` 接线、`E12` 受控活体回归与 7 项 M1 执行期决策。

1. **阶段目标 (Stage Goal):** 交付生产级单公司确定性执行内核（10 大核心能力完整闭环），确保所有多步骤 Agent 任务、预算/配额、审批/SoD、急停/恢复与不可变审计均由 PostgreSQL 16 事务内确定性逻辑裁决，完成实库 129 表非特权 `0011` `FORCE RLS` 切库（`RLS-PLAN-A`）并跑通 `oss-ai-infra-brief` Mode 1 离线及受控预算活体垂直交付。
2. **核心功能 (Core Features):** §2 所列全部 10 大内核能力——无模型自举（`opc init`/`BootstrapCompany`）、Task/Run/Step/DAG/Plan 持久化状态机、双通道并发 `AgentHarness`（L5/L6 抗裁剪、死循环熔断、检查点恢复与预撤销复检）、M1 有界并行协作与 `VerifyStep` SoD + `>= 10%` 抽检、Agent 生命周期与 `POST /api/logout`、层级 `MicroUsd` 预算守恒 + `#28 CloseEnvelope` + 四维 fail-closed 配额队列（`5/3/10/60000ms`）+ `MVP-05/06` 自动熔断、三重围栏急停/恢复（`#32 RearmCompany` 托管恢复主体 SoD + `#17 WakeStep` 迁入 `CommandBus` + `ReconcileFact`）、审批/HITL（`#39 PromoteMemory` `not_producer` + `mcp-routes.ts` 守卫排序）、Founder Console（对账与 `brief.json`/`brief.md` 交付视图）、全事件不可变审计与 `BLK-E07` 告警/脱敏收口、真实端到端 `opc.mvp.brief.v1` 交付。
3. **前置依赖 (Prerequisites & DAG Deps):**
   - **DAG 硬依赖：** `PK01`, `PK02`, `PK03`（M0 全闭环），内部顺序 `PK04 → PK05 → PK06 → PK07 → PK08 → PK09`；
   - **M0 关门硬前提：** `M1-G01..G03`、`M1-G05..G07`（含 `BLK-C01` 5/5 源 Path B 闭环）、`M1-G09` 已闭环，`M1-G04` 准入决策前置已清，`M1-G10` 保持 fail-closed，且唯一剩余硬阻塞仓库管理员 **`M1-G08`（Branch Protection Mode 1 `EXIT 0`）** 关闭。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 冻结的 M0 契约基线（`ADR-0011/0012/0016/0031/0032/0035/0043/0044`, 228 路由 `OPENAPI.yaml`, `THREAT_MODEL.md` 单机试点范围, `docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json`, `docs/compliance/sources/`）、Founder 签批配额/预算（`5/3/10/60000ms`, `$2/$15/$100 + 20%`）、离线 `HOLDOUT_NEWS_BATCH_V1` 夹具及受控预算测试任务。
   - **输出：** 实库运行于非特权 4 角色 + `129/129 FORCE RLS` 的 OPC OS 内核、`migrations/0011_rls_non_superuser.sql` 与 `0012_rearm_company_sod.sql`、成对校验通过的 `brief.json` + `brief.md`（SHA-256 绑定）、`E12` 受控活体实测报告、`API-01..04` 实库 RLS 复验报告及 7 项 M1 执行期决策归档。
5. **核心架构 (Core Architecture):**
   - **严守 `Q-13` / `ADR-0016`（PG 唯一业务状态权威，M1–M4）：** 单机模块化单体（`apps/server` + 8 个 `@opc/*` 包）+ PostgreSQL 16 (`pgvector`) 为全部 13 类业务状态域唯一持久化权威；严禁引入 Temporal/Kafka/Redis 作为第二状态源；外部编排仅可经授权幂等 `CommandBus` 调用；
   - **关键事务边界：** `CommandBus` 串行获取 `opc.company_guard FOR UPDATE` + 锁后 `clock_timestamp()`；所有外部模型/工具/沙盒 I/O 严格处于事务外（3 阶段 `Admit → 外部执行 → Observe`），保留事务内本地 `FileExternalEpochAnchor` 读校验（`bus.ts:832`）；在两项具名内核 `opc.company_guard FOR UPDATE` 非 `CommandBus` 短维护事务中，M1 Stage 2（`BLK-E06`）要求将 `wakeDueWaits`（`waits.ts:572,578-579`）的全部两处活体调用点——`apps/server/src/background-runtime.ts:3480`（housekeeping 循环）与 `apps/server/src/background-runtime.ts:7184`（过期 setup-claim 恢复）——**共同收敛**至 `#17 WakeStep`（`CommandBus`），并诚实保留 `promoteQueuedTickets`（`quota-queue.ts:2758,2769-2770`）为 `withTenantTransaction` + `company_guard FOR UPDATE` 保护短维护事务；同时交叉披露 `apps/server/src/background-runtime.ts:11732,11794`（`opc.company_guard FOR SHARE` + `opc.step FOR UPDATE` 围栏写 `opc.step.blocked_reason` 诊断状态）及 `BLK-E05` 追踪的全量 `105/35/1` 直连数据库调用点清单；不可信脚本与外部 MCP 隔离于 `--network=none --read-only --cap-drop=ALL` Docker 沙盒。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（不可篡改）：** `migrations/0001_m1_kernel.sql`（35 表）、`migrations/0009_founder_threads_and_media.sql`（5 表）、`migrations/0010_orchestration_clarification_replan.sql`（2 表 + 18 ALTER）；
   - **M1 加固阶段计划前向迁移：**
     1. 晋升 `migrations/0011_rls_non_superuser.sql`（`BLK-E05`：全部 `129/129` 表 `ENABLE + FORCE RLS`、按暂存 `0011` 角色契约 [`0011_rls_non_superuser_candidate.sql:808`、`RLS_FINAL_PREPARATION_REVIEW.md`、`RLS_FOUNDER_DECISION_PACKAGE.md`、`batch5-rls-migration-readiness.test.ts:3280,4041`] 配置应用/运行态服务角色 `opc_app_svc`/`opc_runtime_svc` [继承 `opc_app`/`opc_runtime`，严格 `rolsuper=false, rolbypassrls=false`] 及独立非超级用户 `opc_migrator` [拥有 `SECURITY DEFINER` 辅助函数] 与 `opc_recovery` [DR 还原专用，二者持受限属主/权限的 `rolsuper=false, rolbypassrls=true` 且零直接应用源路径访问]、`app.company_id` GUC、`resolve_bearer_token_rls`、`10` 个 UUID-only `opc.runtime_list_*` 发现函数、`GAP-RLS-01/02/04/06/07b` 与 `F-006` 默认函数 ACL）；
     2. 新增 `migrations/0012_rearm_company_sod.sql`（`BLK-E06` Stage 2：`opc.company_guard.stopped_by_principal_id` + DB 级 `approver !== stopper` SoD 约束）；
     3. **前向迁移校验锁步要求：** 在获批的 M1 加固阶段晋升 `migrations/0011_rls_non_superuser.sql` 及新增 `migrations/0012_rearm_company_sod.sql` 时，**必须**在对应的获批切库提交内同步协调更新 `scripts/verify-migrations.mjs` 与 `tests/unit/m0-governance-status-index.test.ts`——完整保留对 `migrations/0000..0010` 的不可变性检查，同时随每份获批前向迁移正式激活，加入其精确文件名与校验和预期；
     4. `MVP-03` 复用现有 `opc.artifact_version`，**零新增表**；评估并决议死表 `opc.inbox_receipt`（`0001:195`）去留。
7. **Agent 能力 (Agent Capabilities):**
   - 静态配置驱动的单公司多步骤 `AgentHarness`（4 原语 `ModelDecisionSchema` [`packages/runtime/src/harness.ts:501`]：**`call_tool`** / **`prepare_action`** / **`ask_user`** / **`complete`**；等待 `RegisterWait`、检查点、失败处理与动作提交 `commitAction` 均为独立运行态/内核操作，通用 `WAIT` 按 `CORE_ADR_DECISION_MATRIX.md:188` 保持内核内部路径而不直接作为模型决策字面量暴露）、8 层 Context 组装（L5 工作态/活跃 `Skill` + L6 证据引用抗裁剪）、实时 DB Manifest/授权/租约/守卫校验、DAG 内多主体有界并行执行、确定性 T0 验收与 `producer !== verifier` 隔离；**不具备**跨组织 LCA 路由、动态 HR 孵化、生产 Codex 自主编程或自主商业外发能力。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):**
   - **执行期必签 7 项（Category 2，M1 退出前强制关闭）：** `Q-01`、`Q-02`、`Q-05`、`Q-11`、`ADR-REMAINING`（其余 `36/43` 份 ADR 定性）、`SEC7-EGRESS`（确认全量维持 `--network=none`）、`SEC7-RUNTIME`（确认受控 Codex/Embedding 选型与预算路线）；
   - **运行态主权：** 持有 `StopCompany` / `RearmCompany`（双主体或托管恢复主体破窗）、非 T0 成果人工验收、高风险动作 `ApproveAction`、`UNKNOWN` 人工对账（`ReconcileFact`）、以及 `>= 10%` 随机抽检复核权；缺席时系统严格 fail-closed 挂起 `WAITING_APPROVAL`。
9. **安全风险 (Security & Governance Risks):**
   - **`RISK-01`（切库期）：** 切库 `0011` 前 `opc_dev` 仍为 `0/129` RLS；重构 `105/35/1` 调用点遗漏任一非租户查询将导致权限阻断或跨租户泄漏；
   - **`RISK-03`：** 默认 Docker 共享宿主机内核，仅获批单机试点非 root Linux 宿主机范围，严禁承接非信任多租户生产；
   - **`RISK-05`（部分残余）：** 116 张租户表仍维持全局单列主键且 `provider_account.account_fingerprint` 全局唯一（Stage 3 M2 才迁移）；
   - **`Q-13` 风险 #1–#5：** `company_guard` 争用、长事务误入外部 I/O、`DeniedAuditPersistenceError` 告警缺失（须 `BLK-E07` 闭合）、Outbox 至少一次投递及外部 `UNKNOWN` 线性化窗口（须维持 `blockUnconfiguredOutboundDispatch: true`）。
10. **验收指标 (Acceptance Metrics & Gates):**
    - 门禁：`G05`–`G16`、`FT-01`–`FT-09`（9/9）、`E02`–`E12`、`H01`–`H03`/`H05`–`H09`/`H11`/`H12`/`H14`、`QTA-G01`–`QTA-G06`、`API-01`–`API-04`（Stage 2 实库 RLS 复验）；
    - 量化红线：`129/129` 表 `ENABLE + FORCE RLS`，且应用/运行态服务角色（`opc_app_svc`、`opc_runtime_svc`，继承 `opc_app`/`opc_runtime`）严格满足 `rolsuper=false, rolbypassrls=false`（按暂存 `0011` 角色契约 [`docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql:808`、`RLS_FINAL_PREPARATION_REVIEW.md`、`RLS_FOUNDER_DECISION_PACKAGE.md`、`batch5-rls-migration-readiness.test.ts:3280,4041`]，独立配置的非超级用户 `opc_migrator` [拥有 `SECURITY DEFINER` 辅助函数] 与 `opc_recovery` [DR 还原专用] 持受限属主/权限的 `rolsuper=false, rolbypassrls=true` 且零直接应用源路径访问）；全仓 CI `9/9 PASS`（含实库 RLS 回归与 `ui-e2e` `20/20` WCAG 2.1 AA）；`MVP-04` 5 维 Rubric 得分 `>= 80/100` 且零 Hard-Fail；受控预算 `E12` 实耗严格 `<= $2.00` 单任务 / `<= $15.00` 单日 / `<= $100.00` 总试点且 `net_overspend = 0`，并完整兑现已签 `FOUNDER_DECISIONS.md:28`（`Q-06`/`MVP-05`）强制预算义务——提供**每日 `$15.00` 硬帽与总试点 `$100.00` 硬帽双项自动触发 `StopCompany` 的自动化触发验收证据**（绝不仅限于观测实耗阈值）及**强制 `24h` 供应商计费对账节律的显式对账验收证据**；`DENY` 审计与 `F-006` 脱敏 100% 负例通过。
11. **阶段退出条件 (Stage Exit Criteria):**
    1. `BLK-E05` 全量完成并验证实库 129 表 `0011` RLS + `GAP-RLS-03` + 全仓 PG16/UI-E2E CI 绿灯；
    2. `BLK-E06` Stage 2（`#32`, `#39`, `#17`, `#28`, `#5`, `POST /api/logout`, `mcp-routes.ts`）与 `BLK-E07`（`onDeniedAuditFailure` 生产告警 + `F-006` 脱敏）全部闭环并经 CrossVerify 独立验证；
    3. `MVP-03` 成对 `brief.json`/`brief.md` 校验、`MVP-04` T0 路由+抽检、`Q-06`/`MVP-05`/`MVP-06`（`FOUNDER_DECISIONS.md:28`）全部预算/熔断与对账义务（含**每日 `$15.00` 硬帽与总试点 `$100.00` 硬帽双项自动触发 `StopCompany` 的自动化触发验收证据**，以及**强制 `24h` 供应商计费对账节律的显式对账验收证据**）、Mode 1 离线闭环及受控预算 `E12` 活体回归全部实证通过；
    4. 7 项 M1 执行期 Founder 决策（`Q-01/02/05/11`, `ADR-REMAINING` 36/43, `SEC7-EGRESS`, `SEC7-RUNTIME`）全部书面闭环；
    5. 远端 Branch Protection Mode 1 持续 `ACTIVE`，更新后 `M0_STATUS_INDEX.json` 与 M1 退出报告零未披露残余风险；
    6. **`PK08` 遗留项（`INT-011`、`WGT-007`）显式退出处置：** 在 M1 退出报告中逐条记录上述 2 项原 `PK08` 需求的已验收 M1 静态路由切片（如有）、未实施的动态模型档位升降级/路由校准剩余范围，以及经 Founder 批准的正式移交目标阶段（M3 路由校准）。
12. **下一阶段准入条件 (Next-Stage Entry Criteria — M2 Entry):**
    - M1 全部退出条件书面签收通过；`0011` `FORCE RLS` 与 `0012` `RearmCompany` SoD 已稳定运行于非特权角色；`ADR-0044` Stage 3 变更设计（`opc.agent_session`、116 表复合主键、租户作用域 `account_fingerprint`）与 M2 相关 `ADR-REMAINING` 已获批准。

---

### §3.2 M2 — 递归组织、LCA 路由与有界 HR / 编译器（`PK10`–`PK11` · Core Delivery）

* **工作包与需求规模：** `PK10`–`PK11`（`21` 项 v4.0.0 需求） | **授权状态：** Core Delivery（严格依赖 M1 退出） | **仓内现状（`ea4f41c`）：** `0002_m2_org_and_hr.sql`（13 表）与 `@opc/org` 已作为 HTTP/CLI 孤岛建成（快照 `1/20/0/0/0`），仅 Mailbox/Handoff TTL 已接后台；LCA 路由/交接、HR `TRIAL` 激活、`opc.agent_session`、Harness 4→16 原语与 Stage 3 复合主键全部留归 M2。

1. **阶段目标 (Stage Goal):** 将单公司内核升级为支持多部门协作的递归组织架构，实现部门自治、最近共同上级（LCA）路由与跨部门责任交接，打通有界 HR 编排与动态 Manifest 编译（含受限 `TRIAL` 试用态与安全退役），并同步收敛 `ADR-0044` Stage 3 底层多租户主键与 `AgentSession` 契约。
2. **核心功能 (Core Features):**
   - 递归组织树（无环检测、部门服务目录与版本化组织内服务契约）、运行态 LCA 路由（`routeOrgRequest`, `releaseCrossOrgResult`）与跨部门持久化交接/邮箱（`prepareHandoff`, `satisfyConsumer`, 消费者订阅取消守卫 `SCH-008`）；
   - 有界 HR 编译器闭环：能力缺口提案 → Blueprint → Compile → 受限 `TRIAL` 试用激活（真实消费 `trial_envelope_id` + 扩展 Manifest `allowedModels`/`memoryScopes`/`executionTiers`）→ 独立评估 → `ACTIVE` → 7 项阻塞检查安全退役与责任交接；
   - 运行态能力升级：Harness 决策原语从 4 项渐进扩展至冻结的 16 项（`Q-03` / `GAP-CODE-14`，含记忆读写、重规划、交接与结构化上报）、持久化 `context_snapshot`（`AGX-005`）、每组织公平配额上限（`SCH-007`）、遵守 SoD 的非 T0 自主验收 Agent；
   - `ADR-0044` Stage 3：`#9 CreateSession` / `#10 TransitionSession`（`opc.agent_session`）、116 张租户表复合主键 `(company_id, id)`、租户作用域 `provider_account(company_id, account_fingerprint)` 及多机 PG 外部 MCP 配置锁替代单机 PID 锁（`RISK-06`）。
3. **前置依赖 (Prerequisites & DAG Deps):**
   - **DAG 硬依赖：** `PK09`（M1 全闭环）→ `PK10` → `PK11`；
   - **前置条件：** 实库 `0011` `FORCE RLS` 稳定运行；`#5 ActivatePlanRevision` 已在 M1 收敛至 `lca-router.ts`；M2 关联的 `ADR-REMAINING` 已定性批准。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 跨部门复杂任务、组织拓扑与服务目录配置、HR 角色 Blueprint 提案、M1 稳定运行内核与非特权 RLS 角色体系。
   - **输出：** 运行态打通的 `@opc/org` LCA 跨部门协作链路、支持受限 `TRIAL` 预算封套与完整 Manifest 边界约束的 HR 编译器、16 原语 `AgentHarness`、`opc.agent_session` 与复合主键迁移（`0013+`）、多机 PG MCP 配置锁及 Console v0.2（组织树/路由交接/HR 试用管理）。
5. **核心架构 (Core Architecture):**
   - **严守 `Q-13` / `ADR-0016`（PG 唯一业务状态权威，M1–M4）：** 所有组织树、LCA 路由、Mailbox、Handoff、HR Blueprint/Manifest/Trial 状态及 `opc.agent_session` 均由 PostgreSQL 16 事务内 `CommandBus` 原子维护；零 Temporal 或外部队列作为第二状态权威；
   - 保持 `@opc/org` 严守既定单向依赖方向（与 `packages/org/package.json:17` 精确一致：`@opc/org` **仅**依赖 `@opc/domain`、`@opc/kernel` 与 `@opc/shared`，**零** `@opc/gateway` 或 `@opc/runtime` 导入，且反向不污染 `@opc/kernel` 确定性小内核）；Stage 2 `#5 ActivatePlanRevision` 由应用层（`apps/server`）调用 `@opc/org`（`packages/org/src/lca-router.ts`），完整维持既有包边界；M2 期间任何未来 `@opc/org` 与 `@opc/gateway`/`@opc/runtime` 的协作均须在 M2 另行执行显式端口评审（port review）；所有新增/修改表首日强制 `ENABLE + FORCE RLS` 并按 `(company_id, id)` 复合主键锚定。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（预建）：** `migrations/0002_m2_org_and_hr.sql`（13 表：`org_unit`, `service_contract`, `plan_version`, `mailbox_message`, `handoff`, `agent_blueprint`, `agent_manifest`, 等）；
   - **M2 计划前向迁移（`0013+`，首日强制 `FORCE RLS`）：**
     1. 新增 `opc.agent_session` 表（`#9`/`#10` `CreateSession`/`TransitionSession`）与 `opc.agent_context_snapshot` 表（`AGX-005`）；
     2. 执行 `ADR-0044` Stage 3 复合主键迁移（将 `116` 张租户表由全局单列 `PK (id)` 迁移为复合 `PK (company_id, id)`）并将 `opc.provider_account` 全局 `UNIQUE (account_fingerprint)` 收敛为 `UNIQUE (company_id, account_fingerprint)`；
     3. 新增 PG 分布式外部 MCP 配置锁/状态表（根除 `RISK-06` 单机 PID 锁）及 `agent_manifest.compiled_spec_json` 扩展约束字段校验。
7. **Agent 能力 (Agent Capabilities):**
   - 多部门协同：跨部门能力超出时携带 `source`/`return_to` 上报 LCA 并原路返回请求方验收；
   - 16 项类型化 Harness 原语（可读写受控记忆、发起交接、触发结构化澄清与重规划）；
   - 受控非 T0 自主验收 Agent（严守 `verifier !== producer` SoD 与权限不可提升）；
   - `TRIAL` 试用 Agent 仅可在独立 `trial_envelope_id` 预算与收紧的 Manifest `allowedModels`/`memoryScopes`/`executionTiers` 范围内执行，绝不可突破编制上限 `max_agents`。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):**
   - 批准组织顶层结构变更、高权限岗位 Blueprint 晋升（`TRIAL → ACTIVE` 审批门）、以及 `ADR-0044` Stage 3 复合主键在线迁移停机/切换窗口；
   - 无需介入部门内部常规 LCA 派单与低风险内部交接，但保留一键急停任意部门或全公司及强制退役任意 Agent 的最终主权。
9. **安全风险 (Security & Governance Risks):**
   - **权限膨胀与回环路由：** 跨部门委托若未取权限交集或未检测组织环路，将导致越权调用或无限转发死循环；
   - **HR 编制绕过与僵尸试用：** `TRIAL` Agent 必须计入 `max_agents` 且超时自动回收，防止 `service` 类型绕过编制上限；
   - **大规模主键迁移风险：** `116` 张表复合主键与外键重写存在锁表与回归风险，必须在隔离 PG16 演练对称前向/回滚并校验零数据丢失；
   - **16 原语扩展面：** 新增 Harness 原语若缺少严格 Zod 校验与实时 DB 授权守卫，可能扩大提示注入影响面。
10. **验收指标 (Acceptance Metrics & Gates):**
    - 门禁：`G17`、`FT-10`–`FT-12`、`AC-A02`/`A03`/`A05`/`A41`–`A43`/`A48`/`A56`、`RCX-03`、`QTA-G01`/`QTA-G05`、`API-01`–`API-04`（Stage 3 全量收敛，消除 `#9`/`#10` `NOT_STARTED` 与 `RISK-05`/`RISK-06`）；
    - 量化指标：跨部门 LCA 路由与 Handoff 故障注入 `100%` 通过（零丢消息、零权限提升、取消任务触发 `consumer_subscription` 清理）；HR `TRIAL → ACTIVE → RETIRE` 全链路含 `trial_envelope_id` 实耗扣减与 7 项阻塞拦截 `100%` 通过；116 表复合主键迁移与多机 MCP 并发锁回归全绿。
11. **阶段退出条件 (Stage Exit Criteria):**
    1. `@opc/org` 全部运行态链路（LCA 路由、跨部门交接、HR `TRIAL` 激活与 Manifest 边界强制、`cancelTaskSafe` 订阅检查）彻底消除 HTTP 孤岛状态并通过 PG16 E2E；
    2. `ADR-0044` Stage 3（`opc.agent_session`、116 表复合主键、租户作用域 `account_fingerprint`）与 PG 分布式 MCP 配置锁全部落地并零回归通过 `9/9` CI；
    3. 16 原语 Harness、非 T0 自主验收 Agent（SoD 负例）与每组织公平配额（`SCH-007`）全部验证通过；
    4. 更新 `API_AUTHORIZATION_MATRIX_AUDIT.md`、`ARCHITECTURE_GAP_REGISTER.md`（闭环 `GAP-CODE-04/06/14`, `RISK-05/06`）。
12. **下一阶段准入条件 (Next-Stage Entry Criteria — M3 Entry):**
    - M2 全部退出条件闭环；Founder 书面签批 Category 3 全部 M3 前置决策：**`Q-09`**（生产神经 Embedding 供应商与中文混合检索评测集）、**`MVP-07`**（人工审阅分钟折算费率）、**`MVP-08`**（Founder 缺席预授权边界确认）以及 §7 **`DEV-001`** 生产 Codex 编码运行时接入授权（含 `SR-08` 持久预写要求）。

---

### §3.3 M3 — 知识 / RAG、Codex 研发、MCP / Skill 进化与受控 A/B/C（`PK12`–`PK14` · Core Delivery）

* **工作包与需求规模：** `PK12`–`PK14`（`55` 项 v4.0.0 需求） | **授权状态：** Core Delivery（严格依赖 M2 退出与 Category 3 签批） | **仓内现状（`ea4f41c`）：** `0003`（20 表 + 1 seq）与 `@opc/evolution` 已部分建成（快照 `3/46/0/4/2`），已完成 DB Tool 启动回填、L5 Skill 作用域加载与 `HttpEmbeddingProvider` 边界加固；缺生产 Codex `DEV-001`、神经向量激活（`Q-09`）、6/8 能力执行器及实盘 A/B/C + Frozen-C 评估器。

1. **阶段目标 (Stage Goal):** 建立合法合规、ACL 优先的双时间知识/混合 RAG 体系与生产级隔离 Codex 自主研发流水线（严守进化防火墙），将重复任务沉淀为可复用 MCP 工具与 L5 Skill，并通过预注册的 A/B/C + Frozen-C 全成本对照实验实证“自进化复用确实带来真实成本/耗时净收益（而非复杂化自嗨）”。
2. **核心功能 (Core Features):**
   - **知识与混合 RAG（`PK12`）：** 双时间 Memory（来源追踪 + 双相撤销反向失效链 + `Q-11` 删除 SLA）、接入 `Q-09` 批准的生产神经 Embedding（`OPC_EMBEDDING_PROVIDER=http`）+ 词法/向量 ACL 优先混合检索、`RAG-004` 缺口二次检索、中文混合检索消融基准；
   - **能力供应链与生产 Codex 研发（`PK13`）：** 生产级 `CodingRuntimePort` Codex 适配器（`DEV-001`，严格补齐 `SR-08` 启动前持久预写 + `Q-04` 实探确认的 `checkpoint`/`resume` 产物快照降级策略）、隔离 git worktree/Docker 沙盒研发、AST 进化防火墙（硬阻断修改 `@opc/kernel`/权限/预算/验收/防火墙）、完善剩余 6/8 `CAPABILITY_KINDS` 执行器（`Workflow`/`Knowledge`/`Strategy`/`Agent`/`Model`/`Runtime`）、自主 Skill 提炼与沙盒回归晋升/回滚；
   - **受控 A/B/C 与 Execution RAG（`PK14`）：** 在 `apps/server/src/index.ts` 正式接线 `experimentArmRunner` 与 `experimentOutputEvaluator`，按已签 `Q-10`（Pilot `N >= 30` / Confirmatory `N >= max(50, power_N)` / `>= 80.0%` 底线 / `-200 bps` 点估计 / `-500 bps` 95% LCB）+ `MVP-07` 人工分钟折算费率运行 A（基线）/ B（工具增强）/ C（完整自进化）+ Frozen-C 留出对照实验，接入 `SCH-006` 优先级继承；并在经 M1 退出显式处置（保留 `INT-011`/`WGT-007` 原始 `PK08` [M1 132 项需求快照] 追溯归属且当前均 `NOT_STARTED`，由 M1 交付有界静态路由切片后的演进或 Founder 于 M1 退出书面延期批准将动态模型档位升降级移交 M3 路由校准）前提下，纳入 `WGT-007`/`INT-011` 受控动态模型层级升降级。
3. **前置依赖 (Prerequisites & DAG Deps):**
   - **DAG 硬依赖：** `PK11`（M2 退出）→ `PK12` → `PK13`（另依赖 `PK02`）→ `PK14`；
   - **前置决策：** Founder 签批 `Q-09`、`MVP-07`、`MVP-08` 与 §7 `DEV-001` 生产 Codex 授权；`BLK-C01` 已于 M0 闭合确保合法数据源白名单生效。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 合规白名单（`docs/compliance/sources/`）驱动的 `oss-ai-infra-brief` 真实/半真实周期任务流、预注册不可变 `docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json` 留出集、`Q-09` 中文检索评测集、独立 Codex 研发预算封套。
   - **输出：** 经隔离研发并晋升的 MCP 工具与 Skill 资产版本库、中文混合 RAG 消融实证报告、包含完整机器算力 + 人工审阅全成本的 A/B/C + Frozen-C 因果对照评测报告（含 `C` 臂是否净优于 `A`/`B` 的诚实结论）。
5. **核心架构 (Core Architecture):**
   - **严守 `Q-13` / `ADR-0016`（PG 唯一业务状态权威，M1–M4）：** 所有记忆条目、向量索引（`pgvector`）、能力版本头、实验臂分配、评测分数及 Codex 研发任务 `SR-08` 预写记录均持久化于 PostgreSQL 16（全表 `FORCE RLS`）；`CommandBus.preflightAuthorizeAndCheckReceipt` 确保外部 `embed()` 与 Codex 调用严格位于 PG 事务之外；
   - **进化防火墙（Evolution Firewall）：** 隔离研发工作区无权访问生产凭据与主库写权限；产物须经静态 AST 路径/导入检查、独立沙盒测试与 SoD 独立审批方可晋升至 `opc.capability_version` 并在重启时通过 `hydratePromotedToolsFromDb` 确定性回填。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（预建）：** `migrations/0003_m3_memory_capability_evolution.sql`（20 表 + 1 序列 `opc.capability_eval_order_seq`）；
   - **M3 计划前向迁移（`0014+`，首日强制 `FORCE RLS`）：**
     1. `SR-08` 持久预写表/列扩展（Codex 外部运行启动前落盘不可变运行句柄与预算绑定，防崩溃孤儿容器与隐性计费）；
     2. 中文混合检索评测基准与 `MVP-07` 人工审阅时长/费率记录表字段补齐（支持全成本可复算审计）；
     3. 扩展 `opc.capability_version` 对剩余 6/8 能力类型元数据约束。
7. **Agent 能力 (Agent Capabilities):**
   - 双时间长期记忆读写（仅限授权域，严守 `#39 PromoteMemory` `not_producer` SoD）与 ACL 优先混合 RAG 检索（含 `RAG-004` 二次补检）；
   - 通过受限 `CodingRuntimePort` 在隔离沙盒内识别重复人工/模型工作流、编写并单测新 MCP 工具与 Skill、提交晋升提案（严禁自批上线）；
   - 在权限不膨胀前提下（按经 M1 退出显式处置/移交的边界）依 `WGT-007`/`INT-011` 进行受控动态模型档位升降级与 T0 确定性程序优先复用。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):**
   - **进入前必签：** `Q-09`、`MVP-07`、`MVP-08`、§7 `DEV-001` 生产 Codex 运行时授权；
   - **运行期审批：** 审批全部高影响能力（新外部 MCP 工具/关键 Skill）晋升与高成本实验批次、按 `MVP-08` 维持缺席默认挂起或批准极窄低风险预授权、并对 A/B/C 实验结果执行最终商业 Go/No-Go 裁决（若 `C` 臂未证净收益则强制裁剪系统复杂度，绝不带病进 M4）。
9. **安全风险 (Security & Governance Risks):**
   - **供应链与提示注入投毒：** 外部资料进入 Memory/RAG 或 Codex 生成代码携带恶意依赖/后门，须由 ACL 优先检索、来源撤回反向失效链、`--network=none` 沙盒、AST 进化防火墙与独立审阅阻断；
   - **Codex 计费与孤儿容器风险（`RISK-04`）：** `codex-cli 0.172.0` 原生不支持 `checkpoint`/`resume`，须严格执行 `SR-08` 预写、宿主机计量代理硬帽与容器死亡确认清理；
   - **评测过拟合与虚假智能增益：** 若未冻结留出集或忽略 `MVP-07` 人工审阅时间，可能得出虚假正收益，须由 `Q-10` 预注册哈希与 Frozen-C 硬门禁防偏。
10. **验收指标 (Acceptance Metrics & Gates):**
    - 门禁：`G18`–`G20`、`FT-13`–`FT-17`、`FT-19`、`FG-13`–`FG-16`/`FG-22`、`H10`、`RCX-02`/`RCX-04`、`PROD-08`/`PROD-12`；
    - 量化指标：中文混合 RAG 相对纯词法/占位哈希基线呈统计显著正净收益；Codex 研发隔离沙盒逃逸与防火墙越界负例 `100%` 拦截、`0` 孤儿容器；预注册 A/B/C + Frozen-C 达 `Pilot N >= 30` / `Confirmatory N >= max(50, power_N)`、绝对通过率 `>= 80.0%`、非劣效满足 `-200 bps` 点估计与 `-500 bps` 95% LCB，且全成本（含 `MVP-07` 人工时间）诚实核算过关。
11. **阶段退出条件 (Stage Exit Criteria):**
    1. 生产 Codex `DEV-001`（含 `SR-08` 持久预写）、生产神经 Embedding（`Q-09`）、剩余 6/8 能力执行器及 `experimentArmRunner`/`Evaluator` 全量接入生产运行态并过 `9/9` CI；
    2. 真实完成预注册 A/B/C + Frozen-C 全成本对照实验并产出具名审计报告（零事后挑样本、零伪造分数）；
    3. 闭环 `GAP-CODE-08`（6/8 执行器）、`GAP-CODE-11`（`DEV-001`）、`GAP-CODE-12`（生产向量）与 `GAP-CODE-13`（实验评估器）。
12. **下一阶段准入条件 (Next-Stage Entry Criteria — M4 Entry):**
    - M3 全成本 A/B/C 实证获 Founder 书面认可（证明单公司自进化闭环经济可行）；
    - Founder 书面签批 Category 5 M4 前置决策：**`Q-08`**（目标负载/SLO/RTO/RPO）、**`Q-12`**（有界真实商业试点范围与净贡献核算口径）、**`Q-14`**（生产跨主机单调 `recovery_epoch` 锚方案），以及若拟开放真实外部商业渠道则逐渠道签批 **`§7 SEC7-OUTBOUND`**（生产 `ExternalActionAdapterPort` + 幂等/对账 SOP），非信任多租户生产前同步评估 microVM（`RISK-03`）。

---

### §3.4 M4 — 有界真实商业运营、主动工作、财务与容灾（`PK15`–`PK16` · Core Delivery · 单公司 v1.0 闭环终点）

* **工作包与需求规模：** `PK15`–`PK16`（`14` 项 v4.0.0 需求） | **授权状态：** Core Delivery（核心交付终段，严格依赖 M3 退出与 `Q-08/12/14` + `SEC7-OUTBOUND`） | **仓内现状（`ea4f41c`）：** `0004`（19 表）与 `@opc/operations` 已建成主动 UTC 扫描、`P1`/`P2` 注意力收件箱及单机 DR 演练（快照 `1/10/0/1/2`）；缺跨任务 Goal/KPI 引擎、受限生产 `actionAdapter`、真实客户/支付通道、跨主机 `Q-14` 锚与实测 RTO/RPO。

1. **阶段目标 (Stage Goal):** 交付单公司生产可用 OPC OS v1.0，上线有界真实商业试点（突破 `REAL_PRODUCTION_BUSINESS = 0`），建立跨任务 Goal/KPI 持续经营闭环、五态财务收入账本与不可篡改绩效归因，并完成跨主机单调 `recovery_epoch` 灾备实演与生产级安全/压测验收。
2. **核心功能 (Core Features):**
   - **商业运营与跨任务 Goal/KPI（`PK15`）：** 持久跨任务 Goal/Objective/KPI 实体引擎（闭合 `GAP-CODE-10`，打破 `opc.goal_version.task_id NOT NULL` 局限，桥接 `initiative_*`、客户承诺与项目交付）、五态收入账本（预计/成交/结算/到账/可用现金，**硬禁止 Agent 自报实收**，仅外部财务/支付核销对账入账）、只读绩效与贡献归因视图、`WGT-008` 加权决策异议留痕、`REV-007` 组织冲突升级协议、有界主动工作（固定 UTC 周期 + 错过周期有界补跑 + `PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` Founder Attention 路由；
   - **受限生产外发与可靠性（`PK16`）：** 按 Founder 逐渠道签批的 `§7 SEC7-OUTBOUND` 实现受限生产 `ExternalActionAdapterPort`（目标域名白名单 + 幂等键 + 外部对账查询 + 不可查询超时强制转 `MANUAL_REVIEW` 严禁自动重发）、离线回放调试器（Console v1.0）、`Q-14` 生产级跨主机独立外部单调 `recovery_epoch` 锚（替代单机 `FileExternalEpochAnchor`）与多节点旧站点凭据/网络隔离防脑裂容灾演练、面向 `Q-08` 的负载/p99 `company_guard` 锁争用压测与生产安全验收（如涉及非信任多租户则落地 `RISK-03` microVM）。
3. **前置依赖 (Prerequisites & DAG Deps):**
   - **DAG 硬依赖：** `PK14`（M3 退出）→ `PK15` → `PK16`；
   - **前置决策：** Founder 签批 `Q-08`、`Q-12`、`Q-14`、`SEC7-OUTBOUND`（若开启真实外发）及 `ADR-0043` 外部必达副作用完成谓词与 `Q-05` 对齐闭环。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 获批的有界商业试点目标与客户/渠道边界（`Q-12`）、目标 SLO/RTO/RPO（`Q-08`）、跨主机共识存储配置（`Q-14`）、第三方支付/渠道只读对账 Webhook 凭据。
   - **输出：** 单公司生产 OPC OS v1.0、真实商业运营与全成本/净贡献首期报表（`REAL_PRODUCTION_BUSINESS > 0`）、跨主机灾备实测 RTO/RPO 验收报告、`company_guard` 压测 p99 基准报告及第三方安全/合规审计结论。
5. **核心架构 (Core Architecture):**
   - **严守 `Q-13` / `ADR-0016`（M1–M4 终点边界）：** PostgreSQL 16（受管 HA 主备 + 非特权 4 角色 + 全表 `FORCE RLS`）依然是 M4 全程唯一持久化工作流业务状态权威；`Q-13` 风险 #1（`company_guard` 争用）由 `Q-08` 压测实证，如确认瓶颈须通过独立压测 ADR 实施细粒度锁拆分，仍不得引入 Temporal 作为第二业务权威；
   - **跨主机防脑裂：** `ExternalEpochAnchor` 升级为独立于 PG 主库故障域的强一致外部共识单调锚（如独立 KMS/Etcd/云托管单调锁），配合切换时自动吊销旧站点凭据与网络隔离；
   - **多租户生产强隔离边界：** 单公司托管或受控试点可延续硬化 Docker + 非 root 宿主机；一旦面向外部非信任多租户生产，必须前置部署 Firecracker/Kata/gVisor microVM（`RISK-03`）。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（预建）：** `migrations/0004_m4_business_ops_and_reliability.sql`（19 表：`commercial_fact`, `commercial_reconciliation`, `customer_commitment`, `backup_snapshot`, `recovery_drill`, 等）+ `migrations/0008_tier1_tier2_hardening.sql`（`company_guard` 容灾/围栏列与 DR 演练加固）；
   - **M4 计划前向迁移（`0015+`，首日强制 `FORCE RLS`）：**
     1. 新增跨任务持久 `opc.objective` / `opc.kpi_metric` / `opc.objective_task_link` 表（闭合 `GAP-CODE-10`），与既有 `initiative_*` 及商业项目表复合租户外键关联；
     2. 新增 `WGT-008` 决策异议留痕表与 `REV-007` 组织冲突裁决记录表；
     3. 生产外发渠道白名单与对账回调幂等表（严格受 `SEC7-OUTBOUND` 审批范围约束）。
7. **Agent 能力 (Agent Capabilities):**
   - 在有界周期内基于跨任务 Goal/KPI 主动生成 `PROPOSAL_CANDIDATE_ONLY` 工作提案（绝不未经审批私自启动外部商业承诺）；
   - 执行受白名单与 `ApproveAction` SoD 约束的生产外部交互（发稿、工单、客户交付等），超时落 `UNKNOWN` 后等待独立对账；
   - 严禁自报“已到账/已成交”实收，严禁自行变更客户核心条款或绕过停止/熔断护栏。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):**
   - **进入前必签：** `Q-08`、`Q-12`、`Q-14`、`SEC7-OUTBOUND`；
   - **经营期主权：** 设定商业目标与红线预算、审批客户重大承诺与高风险外发、审阅 `P1`/`P2` 注意力收件箱与真实全成本现金流看板、审批生产灾备切换与真实上线放行（`AUD-08`）。
9. **安全风险 (Security & Governance Risks):**
   - **真实外部副作用双发/资损（`GAP-CODE-02` / `Q-13` 风险 #5）：** 生产 `actionAdapter` 必须具备幂等键与外部查询对账，不可查询动作超时强制 `MANUAL_REVIEW`；
   - **旧站点复活脑裂（`Q-14` / `Q-13` 风险 #6）：** 缺乏跨机独立单调 `recovery_epoch` 锚与旧凭据吊销将导致已停机旧主库重复派发外部副作用；
   - **虚假商业收入与合规风险：** 严禁把预测/意向记作可用现金，严禁在无合法许可与数据保留 SLA（`Q-11`/`Q-15`）下处理客户数据；
   - **单主库高并发瓶颈（`Q-13` 风险 #1–#3）：** 须经 `Q-08` 压测验证 PG HA 故障转移与 `company_guard` p99 锁等待在目标内。
10. **验收指标 (Acceptance Metrics & Gates):**
    - 门禁：`G21`、`G22`、`FT-18`、`FT-20`、`INIT-01`、`INIT-02`、`H13`、`E2E-02`、`PROD-06`、`PROD-10`–`PROD-12`、`AUD-08`；
    - 量化指标：跨主机 DR 实演实测 RTO/RPO 满足 `Q-08` 签批值且旧站点复活攻击 `100%` 围栏拒绝；`company_guard` 压测 p99 延迟达标；五态财务账本零 Agent 自报实收、零资金守恒偏差；真实有界商业试点完整交付并产生可独立审计的真实客户/全成本财务台账（`REAL_PRODUCTION_BUSINESS > 0`）。
11. **阶段退出条件 (Stage Exit Criteria):**
    1. `PK15`–`PK16` 全部门禁（`G21`–`G22`, `FT-18/20`, `E2E-02`, `AUD-08`）实证通过；
    2. 跨任务 Goal/KPI 引擎（`GAP-CODE-10`）、受限生产 `actionAdapter`（`GAP-CODE-02`）、跨主机 `Q-14` 锚与实测 RTO/RPO（`Q-08`）全部闭环；
    3. 根除 `RISK-07`（产生真实受控商业运营记录与独立对账），正式达成 **单公司 OPC OS v1.0 生产闭环**。
12. **下一阶段准入条件 (Next-Stage Entry Criteria — Post-M4 Conditional Gate):**
    - **重要授权分界：** M4 退出即完成 `DEVELOPMENT_DAG.yaml` 全部授权核心交付。进入 M5–M15 中**任意**条件工作包（`LP05`–`LP15`），均须满足**三重前置**：(1) M4 `PK16` 真实商业运营稳定运行并输出客观经营证据；(2) 为目标工作包另立独立 ADR（如需引入新编排引擎/Temporal/新存储亦须独立 ADR）；(3) Founder 书面签批对应 `Q-L01..Q-L06` 条件授权。**默认不自动进入 M5**。

---

### §3.5 M5 — 持续经营与运营成熟度（`LP05` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP05`（`4` 项：`LIFE-05-01..04`） | **授权状态：** `conditional_not_authorized`（待 M4 实绩 + 独立 ADR + `Q-L01`） | **仓内现状（`ea4f41c`）：** 预建合成脚手架 `0005`（8 表）+ `0008` + `maturity-routes.ts`（快照 `0/1/3/0/0`）；`SAFE_STOP`/`READ_ONLY` 已活体拦截，但 `fallbackModelGateway` 未接线且 `0` 真实 30/90 天生产窗。

1. **阶段目标 (Stage Goal):** 在 M4 真实生产运行基础上，通过连续 30/90 天真实观测窗口验证持续经营 SLO、技术债与能力资产有序退役机制、真实多供应商降级/故障切换连续性，以及冷启动投入 vs 稳态复用的真实长期单位经济性。
2. **核心功能 (Core Features):**
   - `LIFE-05-01` 运营观察与复盘（真实 30/90 天 `operation_window`、实时 SLO/故障/人工分钟快照自动采集与复盘）；
   - `LIFE-05-02` 资产及技术债全生命周期（运行态失败遥测自动生成 `tech_debt_item`、依赖排空、受控资产退役与回退至先验版本）；
   - `LIFE-05-03` 供应商与经营连续性（在 `apps/server/src/index.ts` 正式接线 `fallbackModelGateway`，实盘演练主供应商断联/配额耗尽时的自动降级、主备切换与账单对账）；
   - `LIFE-05-04` 成本及持续经营基准（真实持续现金流、未确认损失与冷启动 vs 复用成本曲线跟踪）。
3. **前置依赖 (Prerequisites & DAG Deps):** `PK16`（M4 真实商业上线）；独立 M5 ADR；Founder 书面签批 **`Q-L01`**（基于 M4 真实业务样本设定分业务 SLO、观测窗、预算与净贡献阈值）。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** M4 真实生产流量、真实供应商账单、人工介入耗时日志、技术债与能力使用遥测、备用模型供应商凭据与合约。
   - **输出：** 30/90 天真实生产 SLO 与单位经济性复盘报告、真实资产退役/回退实演记录、主备模型供应商切换与账单核对演练报告。
5. **核心架构 (Core Architecture):** 在 M4 生产 PostgreSQL + HA 单一权威底座上，将已预建但离线孤立的 `maturity-ops.ts`、`asset-lifecycle.ts`、`continuity-drills.ts` 与 `background-runtime.ts` 真实生产遥测及 `index.ts` `fallbackModelGateway` 打通；维持 `CommandBus` / `WakeStep` / `AgentHarness` 在 `READ_ONLY`/`SAFE_STOP` 下的确定性守卫；不改变单公司核心安全边界。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（预建脚手架）：** `migrations/0005_m5_maturity_and_continuity.sql`（8 表：`operation_window`, `slo_observation_snapshot`, `operational_retrospective`, `tech_debt_item`, `asset_retirement_record`, `provider_continuity_plan`, `continuity_drill_record`, `degradation_state_log`）+ `migrations/0008_tier1_tier2_hardening.sql`；
   - **M5 条件前向迁移（按 M5 ADR 审定）：** 仅按实测需要补充 SLO 聚合索引、备用供应商故障切换计费对账关联字段（全表维持 `FORCE RLS`）。
7. **Agent 能力 (Agent Capabilities):** 自动采集运行健康与技术债信号、生成周期性运营复盘草稿与低活跃资产退役候选清单、在连续性降级（`READ_ONLY`/`SAFE_STOP`）时自动停止新建高风险动作并安全释放未启动预留槽位；严禁擅自更改 SLO 阈值或未经审批直接销毁活跃客户依赖资产。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L01` 真实 SLO/净贡献阈值、审阅 30/90 天复盘报告、批准关键资产正式退役与备用供应商合约切换预算；可随时冻结不达标业务线。
9. **安全风险 (Security & Governance Risks):** 合成观测伪造真实成熟度（严禁将测试窗口充当 30/90 天生产证据）；备用模型供应商切换引入合规/数据驻留偏差或账单失控；资产退役排空不全导致线上在途步骤崩溃。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-05`**；完成至少 1 个完整 30/90 天真实生产观测窗口且达到 `Q-L01` 约定 SLO/人工耗时上限；完成至少 1 次真实生产资产退役+回退演练及 1 次真实主备模型供应商切换+账单 100% 对账演练。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-05-01..04` 全部由 `IMPLEMENTED_UNVERIFIED`/`PARTIAL` 转为真实生产 `VERIFIED`；`LG-05` 报告经 Founder 签收，证实单公司具备长期稳态可持续经营能力。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP05` 退出后，按真实经营痛点**按需选择性**立项解锁 `LP06`（M6，需另备 `PK14` + `Q-L02`）、`LP07`（M7，需另备 `PK13` + `Q-L05`）、`LP10`（M10，需 `Q-L04`）、`LP11`（M11）、`LP12`（M12，需 `Q-L02`）、`LP14`（M14，需 `Q-L05`）或滚动启动 `LP15`（M15，需 `Q-L06`）；各分支互不强制串联。

---

### §3.6 M6 — 高级智能资源优化（`LP06` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP06`（`4` 项：`LIFE-06-01..04`；承接原 `PK17` `SCH-009`/`MEM-004`/`INT-014`/`WGT-012`/`REV-016`） | **授权状态：** `conditional_not_authorized`（待 `LP05` + `PK14` + 独立 ADR + `Q-L02`） | **仓内现状（`ea4f41c`）：** 预建合成脚手架 `0006`（10 表）+ `0008` + `optimization-routes.ts`（快照 `0/4/0/0/0`）；仅 `CognitiveStrategyRecord` 字段已接运行态，其余权重校准、投机分支、异构 GPU 池与蒸馏均为 HTTP 孤岛（`0` 真实 ML 训练）。

1. **阶段目标 (Stage Goal):** 在 M5 稳态运行与 M3 评测体系之上，以真实成本/质量反馈驱动智能路由权重防抖校准、联合认知与执行策略优化、异构/本地 GPU 算力调度，并在具备合法数据权利与明确正 ROI 时审慎探索垂类模型蒸馏研究。
2. **核心功能 (Core Features):**
   - `LIFE-06-01` 反馈驱动权重校准（将真实步骤结果回流至 `routing_feedback_observation`，实施带 Wilson 置信下界、冷却期、回滞防抖与留出集漂移自动回滚的在线校准）；
   - `LIFE-06-02` 联合认知与执行策略优化（为新租户种入默认策略、接线 `deterministicProgramRef` 确定性程序优先路径、受控 `executeSpeculativeBranches` 预算有界投机执行）；
   - `LIFE-06-03` 蒸馏与专用模型研究（严格验权的训练数据集治理、来源撤回连带隔离熔断、真实微调/蒸馏作业与相对 Skill/T0 程序的严格全成本 ROI 对比）；
   - `LIFE-06-04` 异构算力与容量优化（将 `compute_pool`/`compute_lease` 接入联合调度器准入、实现硬件拓扑放置、`UNKNOWN` 禁重发与终止实证核验）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 稳态生产数据）+ `PK14`（M3 受控实验框架）；独立 M6 ADR；Founder 书面签批 **`Q-L02`**（合法训练数据权利、充分样本量与可验证正 ROI 门槛）及（如涉高级参数）`Q-16`。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** M5 积累的真实任务成本/质量/延迟观测样本、冻结留出集、异构计算节点/GPU 集群凭据、经 `Q-11`/`Q-15`/`Q-L02` 核验的合法训练数据切片。
   - **输出：** 带漂移回滚保护的在线路由校准策略、生产接线的异构算力联合调度器、经实证（或诚实证伪淘汰）的蒸馏模型评估报告与单位任务推理降本曲线。
5. **核心架构 (Core Architecture):** 在不突破内核确定性边界与预算守恒的前提下，将 `@opc/evolution` 的 `routing-calibration.ts`、`heterogeneous-compute.ts`、`distillation-research.ts` 接入 `background-runtime.ts` 联合调度与只读反馈环；所有权重变更均保留版本快照并受留出集漂移守卫实时监控；外部训练/GPU 算力继续通过隔离作业与租约状态机管理。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（预建脚手架）：** `migrations/0006_m6_resource_optimization.sql`（10 表：`routing_weight_policy`, `routing_feedback_observation`, `calibration_snapshot`, `cognitive_strategy_profile`, `speculative_execution_run`, `training_dataset`, `distillation_job`, `distillation_checkpoint`, `compute_pool`, `compute_node_registration`, `compute_lease`, `compute_termination_evidence` 等）+ `migrations/0008_tier1_tier2_hardening.sql`；
   - **M6 条件前向迁移（按 M6 ADR）：** 仅在新增真实 GPU 调度指标或蒸馏模型血缘索引时做增量前向迁移（首日 `FORCE RLS`）。
7. **Agent 能力 (Agent Capabilities):** 自动依据置信度与任务复杂度选择最优 `CognitiveStrategyRecord`（优先低成本确定性 T0 程序与已验证 Skill）、提出权重校准与异构算力配比建议；严禁擅自绕过权限边界提升自身模型预算、严禁在无合法数据权利下采集样本训练模型。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L02`（数据权利与 ROI 门禁）及独立 M6 ADR；审批 GPU/训练算力资本预算与任意新蒸馏模型的正式注册上线（`approveAndRegisterDistilledModel`）；对收益不及 Skill/T0 程序的蒸馏项目行使一票否决。
9. **安全风险 (Security & Governance Risks):** 反馈环正反馈震荡或针对错误指标过拟合导致线上质量雪崩；未授权/受版权污染数据混入蒸馏训练集引发重大法务与溯源污染（须强制来源撤回级联隔离）；投机分支放大 Token/GPU 费用；GPU 节点租约失联造成算力僵尸计费。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-06`**；在留出集质量不劣效前提下实现可核验的单位任务真实成本或 P95 延迟净下降；漂移注入演练触发自动冷却与秒级回滚；蒸馏模型必须严格在全成本（含训练/运维摊销）上跑赢 Skill/T0 基线方可上线；来源撤回级联隔离负例 `100%` 通过。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-06-01..04` 已授权子项全部在真实生产数据上验证闭环（允许基于真实 ROI 诚实裁剪无正收益的蒸馏子项），`LG-06` 报告经 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP06` 属于可选优化分支，不硬阻塞 M7–M15；其真实成本/质量观测数据可按需反哺 `LP12`（M12 科学经营）与 `LP15`（M15 滚动成熟度评估）。

---

### §3.7 M7 — 受控系统自主研发（`LP07` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP07`（`4` 项：`LIFE-07-01..04`） | **授权状态：** `conditional_not_authorized`（待 `LP05` + `PK13` + 独立 ADR + `Q-L05`） | **仓内现状（`ea4f41c`）：** 预建合成脚手架 `0007`（7 表）+ `0008` + `self-rd-routes.ts`（快照 `0/4/0/0/0`）；`recordCanaryTelemetryAndGuard(..., { telemetryOnly: true })` 已接运行态，但 `canaryModelGateway` 未接线且 Staging 仅用硬编码示例脚本。

1. **阶段目标 (Stage Goal):** 在绝对不可逾越的进化防火墙、独立 Staging/CI 隔离环境与人类最终发布主权保护下，使系统能够基于 M5 真实运行故障与瓶颈自主诊断、在独立容器内生成系统改进 PR 并完成全量回归鉴证，经人工批准后以有界灰度与秒级自动回滚机制安全发布。
2. **核心功能 (Core Features):**
   - `LIFE-07-01` 系统改进提案及影响评估（将 `runSelfDiagnosisScan` 接入真实异常遥测，自动生成绑定证据、影响面与范围基线的 `system_change_proposal`）；
   - `LIFE-07-02` 独立构建验收与发布（以真实隔离容器化 Codex + 独立 git worktree + 完整仓库 CI 测试套件与加密产物签名替代示例脚本，AST 进化防火墙硬阻断触碰 `PROTECTED_SELF_RD_PATHS`）；
   - `LIFE-07-03` 灰度、回退及恢复边界（在 `apps/server/src/index.ts` 接线 `canaryModelGateway` 与受控流量切分，保留 `telemetryOnly` 永不单方面自动扩量不变量，异常触发确定性自动/人工回滚）；
   - `LIFE-07-04` 演化速率及因果证据（实施预注册变更速率预算上限，要求真实灰度因果遥测达标后方可由人类批准扩量）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 真实生产遥测与稳态基线）+ `PK13`（M3 生产 Codex 隔离研发与供应链）；独立 M7 ADR；Founder 书面签批 **`Q-L05`**（开发/预发/生产/灾备物理环境隔离验收标准与退出条件）；已激活的 GitHub Branch Protection Mode 1/2。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** M5 生产异常/瓶颈遥测、受保护路径基线清单（`PROTECTED_SELF_RD_PATHS`）、独立 Staging 克隆库与全量测试套件、预注册变更速率与灰度止损预算。
   - **输出：** 经签名鉴证的隔离构建报告（`build_attestation`, `combined_regression_attestation`）、受人类审阅的改进 PR、有界灰度因果对照报表及可验证的一键回滚实演记录。
5. **核心架构 (Core Architecture):**
   - **物理与逻辑双隔离：** Staging/CI 构建环境与生产数据库/凭据严格物理隔离（独立网络、无生产密钥、只读代码镜像）；
   - **进化防火墙绝对红线：** AST 导入分析器与路径守卫硬阻断任何修改 `@opc/kernel`、授权矩阵、预算守恒、验收标准、审计日志、Branch Protection 或进化防火墙自身的提案；
   - **人类发布锁：** 灰度决策（`issueSystemReleaseDecision`）与正式扩量/合入主干永远需要人类显式批准，运行态仅允许向下自动回滚，绝不允许向上自动扩量。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移（预建脚手架）：** `migrations/0007_m7_controlled_self_rd.sql`（7 表：`self_diagnosis_finding`, `system_change_proposal`, `system_scope_baseline`, `build_attestation`, `combined_regression_attestation`, `system_release_decision`, `canary_rollout_state`, `canary_telemetry_observation`, `rollback_execution_log`, `cost_measurement_record` 等）+ `migrations/0008_tier1_tier2_hardening.sql`；
   - **M7 条件前向迁移（按 M7 ADR）：** 仅补充加密构建签名（Sigstore/SLSA 风格 provenance）存储字段与变更速率限流计数列（全表维持 `FORCE RLS`）。
7. **Agent 能力 (Agent Capabilities):** 扫描真实异常提出有证据支撑的改进提案、在受限非内核范围内通过隔离 Codex 编写补丁与回归测试、运行完整 Staging 鉴证并提交待审 PR；**绝对禁止**自修改内核/权限/防火墙、自审批 PR、绕过分支保护或单方面扩大灰度比例。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L05` 与独立 M7 ADR；审阅并最终批准所有进入 Staging 发布与生产灰度的系统变更 PR 及扩量步骤；随时拥有一键紧急回滚（`executeManualSystemRollback`）与永久冻结自研通道的最高权限。
9. **安全风险 (Security & Governance Risks):** 自我修改逃逸进化防火墙（通过间接依赖/配置文件篡改安全边界，须由 AST 导入图传递闭包审查 + 人工 Code Review 拦截）；测试造假或削弱断言骗过 CI（须严守 Branch Protection 与独立 CrossVerify/人类复审）；过高自研频率引入系统性回归与稳定性劣化（须强制变更速率上限）。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-07`**；针对内核/权限/预算/防火墙的模拟越权篡改攻击 `100%` 被 AST 防火墙与 CI 阻断；至少完成 1 次真实低风险非内核改进从诊断 → 隔离构建签名 → 人工审批 → 灰度实测 → 完整因果复盘（含至少 1 次故障注入自动回滚实演）。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-07-01..04` 全部实证闭环，证实受控自研在零安全红线妥协下可稳定交付可验证系统改进，`LG-07` 获 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP07` 为条件分支，可为 `LP09`（M9 生态供应链安全）与 `LP15`（M15 滚动成熟度评估）提供安全供应链与持续治理实证，不强制阻塞其他独立分支。

---

### §3.8 M8 — 多公司与集团治理（`LP08` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP08`（`4` 项：`LIFE-08-01..04`；承接原 `PK17` `GOV-007` 多企业深化） | **授权状态：** `conditional_not_authorized`（待 `PK16` + 实库 RLS + 独立法务/财务 ADR + `Q-L03`） | **仓内现状（`ea4f41c`）：** **`NOT_STARTED`（100% 空白，`0/0/0/0/4`）** — 无集团/控股身份、跨公司服务合约、公司间结算或分立退出机制。

1. **阶段目标 (Stage Goal):** 当单公司 OPC OS 成熟并具备真实多法人扩张需求时，在严格的多租户数据库 RLS 与强沙盒隔离底座上，构建控股集团治理、显式跨公司共享服务授权、公司间独立账套与合并抵销结算，以及子公司分立/迁移/退出机制。
2. **核心功能 (Core Features):**
   - `LIFE-08-01` 独立公司及集团身份（控股/子公司层级身份模型、显式跨公司授权委托与回收、默认全拒绝跨公司访问）；
   - `LIFE-08-02` 跨公司共享服务与数据授权（版本化跨公司服务合约、用途/有效期/撤销绑定、跨公司只读/受限共享边界与负例回归）；
   - `LIFE-08-03` 跨公司预算与结算（集团总配额受控分发、公司间内部成本分摊、多币种结算账本与集团合并收入抵销防重复计数）；
   - `LIFE-08-04` 企业迁移、分立与退出（按单公司粒度导出完整资产与状态包、子公司分立时客户承诺交接、退出凭据销毁与法定保留例外）。
3. **前置依赖 (Prerequisites & DAG Deps):** `PK16`（M4 单公司真实生产闭环）；M1/M2 已落地实库 `129+` 表 `FORCE RLS` 与复合主键 `(company_id, id)`；非信任多租户强隔离 microVM（`RISK-03`）；独立 M8 法务/财务/安全 ADR；Founder 书面签批 **`Q-L03`**（法律主体、适用法律、合同、内部定价与税务合规规则）。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 获批的多法人组织章程、内部转让定价与税务规则（`Q-L03`）、各子公司独立账套与配额预算、跨公司服务合约模板。
   - **输出：** 集团多公司治理模块、经跨租户渗透测试验证的跨公司共享服务协议、集团合并抵销财务台账及单公司分立/退出实演报告。
5. **核心架构 (Core Architecture):** 在 M1–M4 已落实的全表 `FORCE RLS`（`app.company_id`）与复合主键 `(company_id, id)` 之上，引入显式跨公司合约中介层（严禁通过开放跨租户 `BYPASSRLS` 捷径实现共享，所有跨公司调用必须经显式双边合约校验与独立审计账本记录）；各子公司保持独立账套、独立 `company_guard` 故障域与独立急停开关。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张集团/跨公司表）** — 现有 `opc.service_contract`、`opc.budget_account`、`opc.commercial_fact` 均为严格单公司外键；
   - **M8 条件前向迁移（按 M8 独立 ADR 设计，首日强制 `FORCE RLS`）：** 新增 `opc.corporate_group`、`opc.company_group_membership`、`opc.cross_company_grant`、`opc.intercompany_service_contract`、`opc.intercompany_settlement_entry`、`opc.company_spinoff_export` 等表。
7. **Agent 能力 (Agent Capabilities):** 仅在生效的 `intercompany_service_contract` 显式授权范围内跨子公司消费共享服务（数据最小化、不可转授权）；严禁跨公司默认读取他司记忆/交付物、严禁在无人类审批下调整内部定价或变更集团股权/隶属关系。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L03` 法务/税务规则与独立 M8 ADR；批准新子公司创立、集团总配额分配、跨公司共享数据合约、关联交易定价及任意子公司的分立或清算退出。
9. **安全风险 (Security & Governance Risks):** 跨公司权限越界与共享服务混淆代理人攻击（Confused Deputy）；多币种与关联交易重复计收导致虚假集团营收；税务/隐私跨境数据流动违约；子公司退出时遗留跨司访问凭据或未清偿客户义务。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-08`**；跨公司越权读写/伪造合约渗透负例 `100%` 阻断；撤销跨公司合约在 SLA 内立即切断在途与新建访问；集团合并报表准确抵销 100% 内部关联交易；至少完成 1 次单公司完整导出 → 分立 → 凭据注销实演。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-08-01..04` 全部实证 `VERIFIED`，法务/财务/安全三方复核与 `LG-08` 获 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP08` 退出可为 `LP13`（M13 独立企业联邦协作）提供多实体治理经验与合规模式，亦纳入 `LP15` 集团级成熟度评估。

---

### §3.9 M9 — 开放能力生态与 SDK（`LP09` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP09`（`4` 项：`LIFE-09-01..04`；承接原 `PK17` `SPEC-M030`/`REV-015`） | **授权状态：** `conditional_not_authorized`（待 `PK13` + 强隔离 + 独立 ADR + `Q-L04`） | **仓内现状（`ea4f41c`）：** **`NOT_STARTED`（100% 空白，`0/0/0/0/4`）** — 无开发者插件 SDK、签名市场供应链、可移植组织蓝图或商业许可结算引擎。

1. **阶段目标 (Stage Goal):** 在内部能力供应链与强隔离沙盒高度成熟后，按需开放面向私有或第三方开发者的版本化插件 SDK、签名加密能力市场、脱敏可移植组织/公司蓝图格式，以及与运行态授权严格解耦的商业许可结算机制。
2. **核心功能 (Core Features):**
   - `LIFE-09-01` 开发者 SDK 与插件兼容性（稳定版本化插件 Manifest 契约、向后兼容 API 边界、隔离插件加载与干净安装/卸载运行态）；
   - `LIFE-09-02` 能力市场与签名供应链（发布者身份信任库、加密包签名验证、独立静态/动态安全扫描、跨租户供应链应急下架与追溯）；
   - `LIFE-09-03` 组织与公司蓝图可移植（导出时自动剥离私有数据/凭据/专有记忆、导入时强制目标租户显式重授权并校验权限边界）；
   - `LIFE-09-04` 授权许可及商业结算（将市场购买/订阅许可权与内核运行态权限严格隔离，支持许可到期停用、下架回收与退款结算）。
3. **前置依赖 (Prerequisites & DAG Deps):** `PK13`（M3 内部能力注册表与进化供应链）；生产级非信任代码强隔离 microVM（`RISK-03`）；建议具备 `LP07` 供应链鉴证成熟度；独立 M9 安全与生态 ADR；Founder 书面签批 **`Q-L04`**（真实市场需求、安全责任边界与可支持性论证）。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 生态安全策略与开发者协议（`Q-L04`）、版本化 SDK 规范、第三方/私有签名能力包（MCP 工具/Skill/组织蓝图）。
   - **输出：** 公开/受控 `@opc/plugin-sdk`、签名验证与扫描流水线、脱敏可移植组织蓝图导出/导入工具、许可/下架追溯审计系统。
5. **核心架构 (Core Architecture):** 严格遵循“安装权 ≠ 执行权 ≠ 付费许可权”三权分离原则；所有第三方插件强制运行于无生产内网权限的 microVM 沙盒并仅通过声明式受控端口与 `ManagedMcpGateway` 交互；发布者私钥验证与撤回黑名单独立存储并在每次加载与调用前校验；蓝图导入经 `CommandBus` 事务审计且默认零权限启动，需目标租户逐项确认。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张生态/SDK/市场表）** — 现有 `installInitialOrgBlueprint`（`org-tree.ts:1858`）仅为硬编码单公司种子函数，非可移植导出/导入格式；
   - **M9 条件前向迁移（按 M9 独立 ADR 设计，首日强制 `FORCE RLS`）：** 新增 `opc.plugin_publisher`、`opc.signed_plugin_package`、`opc.plugin_security_scan`、`opc.tenant_plugin_installation`、`opc.portable_blueprint_bundle`、`opc.marketplace_license_entitlement`、`opc.supply_chain_revocation` 等表。
7. **Agent 能力 (Agent Capabilities):** 可在只读市场目录中检索兼容能力包并向人类提出安装建议，或导出当前组织脱敏结构草稿；**绝对禁止**自行安装未签名/未审批第三方插件、自动同意商业许可协议或绕过蓝图重授权流程。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L04`、生态安全准入与开发者法律条款；审定官方信任根（Trust Store）发布者资格、市场分成与退款规则，以及目标公司导入外部插件/蓝图时的最终安全批准。
9. **安全风险 (Security & Governance Risks):** 第三方恶意插件供应链投毒、依赖混淆与零日逃逸（高危 — 必须依赖 microVM + 最小权限 + 加密签名 + 全局应急吊销）；组织蓝图导出意外夹带私有商业数据、密钥或未授权语料（须强制脱敏校验器与负例测试）；许可计费纠纷与下架回滚不全。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-09`**；伪造签名、篡改包哈希、越权声明及含私密凭据蓝图导出负例 `100%` 阻断；发布应急吊销指令后所有受影响租户在约定 SLA 内中止执行并留存追溯审计；SDK 版本兼容性测试矩阵全绿。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-09-01..04` 全部实证 `VERIFIED`，第三方供应链红队安全审计通过，`LG-09` 获 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP09` 属独立生态分支，不阻塞核心或其他分支；其签名包与安全扫描能力可反哺 `LP10`（企业托管）与 `LP13`（跨企协作协议）。

---

### §3.10 M10 — 通用企业基础设施与多部署形态（`LP10` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP10`（`3` 项：`LIFE-10-01..03`） | **授权状态：** `conditional_not_authorized`（待 `LP05` + 独立 ADR + `Q-L04`） | **仓内现状（`ea4f41c`）：** **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 当前仅具单机开发 `deploy/docker-compose.yml`，无 K8s/Helm/离线专有云/多租户 SaaS 拓扑、噪邻隔离或托管计量。

1. **阶段目标 (Stage Goal):** 当 OPC OS 从自用单机/受管部署演进为面向多客户交付的通用企业级平台时，提供经验证的多部署形态打包（私有单租户、物理离线专有云、受管多租户 SaaS）、平台级故障域与噪邻 SLO 治理，以及独立于核心业务账本的托管计量与审计支持访问。
2. **核心功能 (Core Features):**
   - `LIFE-10-01` 多部署形态与租户自举（Kubernetes/Helm/Terraform 模板、私有单租户/Air-Gapped 离线包/托管多租户标准部署拓扑、零停机滚动升级校验与全配置导出）；
   - `LIFE-10-02` 平台级 SLO 与容量治理（拆分独立无状态 API / Worker / Gateway 集群、租户级入口与 Worker 速率限流、噪邻故障域隔离与可复现尾延迟容量基准套件）；
   - `LIFE-10-03` 托管支持及独立计量（多租户 SaaS 独立用量计量与账单开票、带时间窗与全程审计的 Break-Glass 支持 RBAC、客户规范下线与数据清零流程）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 稳态运维与 SLO 实证）；生产级强隔离 microVM（`RISK-03`）与跨主机容灾（`Q-14`）；独立 M10 基础设施与架构 ADR（如在此阶段评估分布式事件总线或外部编排引擎，须另立独立 ADR 并遵守 `Q-13` 边界）；Founder 书面签批 **`Q-L04`**。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 目标客户部署形态需求与 SLA 契约（`Q-L04`）、M5 真实生产负载画像、安全合规标准（如 ISO 27001 / SOC 2 对齐基线）。
   - **输出：** 经自动化验证的 Helm/IaC 多形态部署包（含离线镜像清单）、平台级压测与噪邻隔离实测报告、托管计量/审计支持 RBAC 与租户下线剧本。
5. **核心架构 (Core Architecture):** 沿用既有清晰包边界与端口抽象，将单机模块化单体按端口水平拆分为独立可扩缩的 API/Gateway/Worker 节点池；PostgreSQL 保持租户级强 `FORCE RLS` 或高隔离客户独立数据库分片（按租户等级可选）；托管计量与运维控制平面独立于业务租户数据平面；任何平台级异步总线或调度组件仍须遵守“仅调用经授权幂等命令”的内核权威原则。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张平台托管/多部署表）**；
   - **M10 条件前向迁移（独立控制平面数据库 / 按 M10 ADR 设计）：** 建立与业务数据平面分离的控制平面表（`platform.deployment_cluster`, `platform.tenant_placement`, `platform.tenant_metering_record`, `platform.support_breakglass_session`, `platform.tenant_offboarding_job`），绝不污染租户 `opc.*` 内核表。
7. **Agent 能力 (Agent Capabilities):** 平台运维辅助 Agent 仅可读取脱敏健康指标、生成容量扩容建议或离线升级预检报告；**严禁**任何 Agent 持有跨租户平台管理权限、开启 Break-Glass 支持会话或修改底层集群安全策略。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L04` 商业化交付形态、平台 SLA 承诺、多租户 SaaS 定价与数据托管责任条款；审批每项 Break-Glass 紧急运维策略与大版本基础设施迁移。
9. **安全风险 (Security & Governance Risks):** 托管多租户噪邻引发级联雪崩或旁路信息泄漏；运维支持人员滥用 Break-Glass 权限窥探客户私有数据（须强制客户授权令牌 + 时限自动过期 + 不可篡改审计）；离线专有云升级包完整性被篡改或回滚失败；租户下线后备份/缓存残留数据。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-10`**；全部获批部署形态（单租户/离线/托管多租户）均通过端到端自动化部署、滚动升级与回滚校验；噪邻压测下受干扰租户 P99 延迟与吞吐波动在 SLO 红线内；Break-Glass 无授权拒绝与到期自动失效 `100%` 通过；租户下线清零核验无残留。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-10-01..03` 全部实证 `VERIFIED`，完成平台级压力测试与托管安全合规评审，`LG-10` 获 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP10` 为企业平台化分支，可增强 `LP08`（集团部署）、`LP13`（联邦基础设施）与 `LP14`（基础设施迁移）的落地能力。

---

### §3.11 M11 — 自主创新与商业孵化（`LP11` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP11`（`3` 项：`LIFE-11-01..03`） | **授权状态：** `conditional_not_authorized`（待 `LP05` + 独立 ADR） | **仓内现状（`ea4f41c`）：** **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 无机会研究组合库、受限商业孵化沙盒或投资阶段门/退出损益账本。

1. **阶段目标 (Stage Goal):** 在主营业务于 M5 稳定盈利运行后，建立受严格预算封套、使命边界与阶段门（Stage-Gate）止损约束的新机会研究与商业孵化体系，使企业能够以可控成本系统性探索新业务线，并在低于预设商业指标时果断止损退出并完整核算损益。
2. **核心功能 (Core Features):**
   - `LIFE-11-01` 机会及研究组合管理（带强制来源引用、不确定性区间与使命准入审查的结构化机会/研究组合库）；
   - `LIFE-11-02` 受限商业实验与孵化（独立孵化组织单元与预算封套、预批市场实验上限、严格止损规则与真实市场反馈门禁）；
   - `LIFE-11-03` 投资阶段门及退出（多阶段投资预算门控，低于门槛自动触发停止新支出、有序清偿未决承诺并落账完整孵化项目损益 P&L）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 稳态现金流与单位经济性基线）；M4 五态真实收入账本与有界商业外发合规机制；独立 M11 商业孵化与风险投资治理 ADR；Founder 书面批准年度/季度创新预算总池。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 合法合规的行业调研数据（遵守 `Q-15`）、企业使命边界、Founder 签批的孵化总预算池与各阶段门止损阈值。
   - **输出：** 可审计的机会组合档案、有界市场实验真实转化数据、晋级为主营业务线或按规则干净止损退出的完整项目 P&L 复盘报告。
5. **核心架构 (Core Architecture):** 利用 M2 递归组织与 M1/M4 层级预算封套能力，将每个孵化项目隔离为独立的受限子组织与封顶 `opc.envelope`（故障与声誉边界与主营业务隔离）；所有对外市场触达复用 `ApproveAction` + `ExternalActionAdapterPort` 白名单与合规审查；阶段门控制器在 PG 事务内强制冻结未达标项目的新预算预留。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张创新/孵化表）**；
   - **M11 条件前向迁移（按 M11 独立 ADR 设计，首日强制 `FORCE RLS`）：** 新增 `opc.opportunity_thesis`、`opc.incubation_venture`、`opc.venture_stage_gate`、`opc.venture_exit_pnl_ledger` 等表，复合外键锚定 `opc.org_unit` 与 `opc.envelope`。
7. **Agent 能力 (Agent Capabilities):** 自动开展合法公开市场调研、起草附来源引用与反证假设的机会报告、在获批阶段门与封顶预算内执行低风险验证实验并汇总真实指标；**严禁**擅自突破阶段门预算、擅自对外发布未经批准的商业承诺或隐瞒负面市场信号。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 设定创新总预算比例与使命禁区；逐一审批机会立项进入孵化、每个投资阶段门（Seed → Validation → Scale）的资金解锁、以及孵化项目的晋级转正或提前止损终止。
9. **安全风险 (Security & Governance Risks):** 沉没成本偏误导致持续向亏损项目注资（须由阶段门硬止损与自动冻结支出防呆）；低质量商业实验损害主品牌声誉或触碰广告/隐私法规；未经验证的合成反馈冒充真实市场付费意愿。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-11`**；每项立项机会 `100%` 附带可核验来源与不确定性边界；阶段门止损注入测试验证低于门槛时立即冻结支出并有序清偿存量承诺；完整闭环真实孵化项目（含至少 1 次干净退出 P&L 结算或 1 次达标晋级）。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-11-01..03` 全部实证 `VERIFIED`，孵化组合投资与退出台账经 Founder 审核签收（`LG-11`）。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP11` 产生的真实商业实验数据可直接作为 `LP12`（M12 科学经营与因果决策）的实证输入，并纳入 `LP15` 滚动成熟度评估。

---

### §3.12 M12 — 科学经营与因果决策（`LP12` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP12`（`3` 项：`LIFE-12-01..03`；承接原 `PK17` `SPEC-M026`） | **授权状态：** `conditional_not_authorized`（待 `LP05` + 真实数据 + 独立 ADR + `Q-L02`） | **仓内现状（`ea4f41c`）：** **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 无时点预测校准、预注册因果推断框架或不确定性/敏感性决策模型。

1. **阶段目标 (Stage Goal):** 用预注册的统计学与因果推断纪律取代“相关性拍脑袋决策”，建立时点预测登记与事后校准审计、可识别性检验的对照因果实验框架，以及显式保留反证与退出触发条件的不确定性/敏感性决策支持体系。
2. **核心功能 (Core Features):**
   - `LIFE-12-01` 预测校准和决策证据（不可篡改的时点预测注册、真实业务结果回填、Brier/ECE 等统计校准误差审计报表）；
   - `LIFE-12-02` 因果与对照实验研究（预注册识别假设、随机化/准实验分组与样本偏差检查；当识别假设失效或存在混杂偏误时自动强制降级结论，严禁输出伪因果断言）；
   - `LIFE-12-03` 不确定性及敏感性分析（参数敏感性区间建模、显式保留少数派反证与异议 `WGT-008`、预先固化决策失效退出触发条件）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 持续真实业务样本）；建议具备 `LP11` 真实商业实验场景与 `PK14` 预注册评测纪律；独立 M12 统计/方法论 ADR；Founder 书面签批 **`Q-L02`**（样本充分性、数据权利与方法论审查）。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 真实运营与商业实验时序观测数据（严禁使用合成数据宣称商业因果）、预注册实验方案（不可变哈希锁定）、业务决策假设集。
   - **输出：** 预测校准历史记分卡、通过识别性检验（或诚实标注“无法识别因果”）的实验因果报告、含敏感性区间与反证清单的正式决策档案。
5. **核心架构 (Core Architecture):** 在 PostgreSQL 不可变事实触发器保护下建立只增不改的预测登记与实验预注册账本（防止事后篡改预测或 HARKing 事后拼凑假设）；统计与因果推断计算在隔离只读分析环境（如沙盒化 Python/TS 确定性统计工作器）执行，结果携代码版本与输入数据集 SHA-256 写回决策证据表。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张因果/校准分析表）**；
   - **M12 条件前向迁移（按 M12 独立 ADR 设计，首日强制 `FORCE RLS`）：** 新增 `opc.prediction_registration`（不可变触发器）、`opc.prediction_outcome_backfill`、`opc.causal_study_preregistration`、`opc.causal_identification_audit`、`opc.decision_sensitivity_dossier` 等表。
7. **Agent 能力 (Agent Capabilities):** 自动起草预注册实验设计、校验样本量与混杂变量、执行敏感性区间扫描并在识别假设被破坏时主动发出降级警告；**严禁**事后修改预注册假设、严禁把相关性包装为因果性、严禁隐藏反证观点。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L02` 与重大经营决策的预注册实验方案；基于完整敏感性区间与反证档案作出最终商业战略决策，审阅季度预测校准偏差复盘。
9. **安全风险 (Security & Governance Risks):** P-hacking、事后选择性报告与辛普森悖论导致错误战略投入；利用合成/测试数据虚构商业因果关系（违反证据诚实红线）；实验分组触碰价格歧视或隐私合规红线。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-12`**；篡改已登记预测或跳过预注册直接出因果报告的负例 `100%` 阻断；植入混杂偏差的对照用例 `100%` 被识别审计器检出并自动降级结论；在真实业务周期内形成可复核的预测校准误差趋势报告。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-12-01..03` 全部实证 `VERIFIED`，真实业务决策档案与校准报告获 Founder 签收（`LG-12`）。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP12` 为决策科学化分支，直接提升 `LP15` 长期企业成熟度与投资决策质量。

---

### §3.13 M13 — 独立企业联邦协作（`LP13` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP13`（`3` 项：`LIFE-13-01..03`） | **授权状态：** `conditional_not_authorized`（待 `PK16` + 法务协议 + 独立 ADR + `Q-L03`） | **仓内现状（`ea4f41c`）：** **`NOT_STARTED`（100% 空白，`0/0/0/0/3`）** — 无跨法人联邦 mTLS/OIDC 信任边界、双边跨企事务协议或争议结算账本。

1. **阶段目标 (Stage Goal):** 使两个或多个彼此独立法人、互不共享数据库与控制权的 OPC OS 实例，能够在严格双边加密信任边界、数据最小化与双方独立审批约束下开展安全可靠的跨企业服务调用、状态对账与商业结算。
2. **核心功能 (Core Features):**
   - `LIFE-13-01` 联邦身份与信任边界（跨组织 mTLS / OIDC 联邦认证、防冒充与防重放 Nonce/时间戳校验、可验证跨网即时吊销机制）；
   - `LIFE-13-02` 跨企业服务与事务协议（版本化双边服务接口、双边各自准入审批、双边幂等键、`UNKNOWN` 跨企对账协议与字段级数据最小化过滤）；
   - `LIFE-13-03` 跨企业结算与争议（双边独立核对结算账本、存在差异自动触发双确认冻结、正式争议升级人工仲裁流程及真实/演练账目硬隔离）。
3. **前置依赖 (Prerequisites & DAG Deps):** `PK16`（M4 生产可靠底座）；推荐先具备 `LP08`（多公司边界）、`LP09`（契约/签名验证）与 `LP10`（公网高可用基础设施）经验；独立 M13 联邦协议与安全 ADR；双边独立法务商务合约及 Founder 书面签批 **`Q-L03`**。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 双边签署的商业与数据处理协议（DPA/SLA）、双方联邦根证书/OIDC 信任元数据、白名单跨企服务契约与对账周期规则。
   - **输出：** 联邦网关协议栈、双边防重放/撤销安全实测报告、跨企业 `UNKNOWN` 对账与争议冻结实演记录及真实联邦结算单。
5. **核心架构 (Core Architecture):** 坚持零共享数据库、零共享特权角色原则——每个独立企业保留完全自治的 PostgreSQL 单一状态权威与 `CommandBus`；联邦网关作为受限外部协议适配层接入双方既有 `PrepareAction → ApproveAction → CommitAction → ReconcileFact` 线性化状态机，所有入站联邦请求须经 mTLS/OIDC 验签、防重放校验与本司独立授权后映射为受控幂等命令。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张联邦协作表）**；
   - **M13 条件前向迁移（按 M13 独立 ADR 设计，首日强制 `FORCE RLS`）：** 新增 `opc.federation_peer`、`opc.federation_trust_credential`、`opc.federation_bilateral_contract`、`opc.federation_tx_reconciliation`、`opc.federation_dispute_case` 等表。
7. **Agent 能力 (Agent Capabilities):** 仅可在双边已签有效契约内发起标准化跨企服务请求、接收最小化返回数据并触发对账草稿；**严禁**擅自与未认证外部实体建立联邦信任、扩大数据共享字段或单方面解除争议冻结。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L03` 与每家合作企业的双边法律合同/信任锚建立；审批高金额跨企承诺、争议最终人工仲裁及紧急切断合作伙伴联邦信任关系。
9. **安全风险 (Security & Governance Risks):** 中间人攻击、凭据重放与合作方失陷导致的横向供应链渗透；双边对账不一致引发重复扣款或拒付争议；跨法人数据越界泄露违反数据保护法律；演练交易误入真实财务账本。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-13`**；证书伪造、重放攻击、已吊销节点回连及超范围字段传输负例 `100%` 阻断；网络分区注入下双边 `UNKNOWN` 对账收敛率 `100%` 且零双发；争议触发后相关结算项 `100%` 自动冻结直至双边人工确认。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-13-01..03` 全部实证 `VERIFIED`，完成双实例真实联邦安全攻防与争议结算演练，`LG-13` 获 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP13` 属最高级别外部协作分支，独立演进并纳入 `LP15` 生态与治理成熟度评估。

---

### §3.14 M14 — 持续技术适应与可移植迁移（`LP14` · `conditional_not_authorized`）

* **工作包与需求规模：** `LP14`（`3` 项：`LIFE-14-01..03`；承接原 `PK17` `TECH-002`） | **授权状态：** `conditional_not_authorized`（待 `LP05` + `Q-14` + 独立 ADR + `Q-L05`） | **仓内现状（`ea4f41c`）：** **基本 `NOT_STARTED`（`0/1/0/0/2`）** — 仅 `LIFE-14-02` 具 `ModelGatewayPort`/`CodingRuntimePort`/结构化 Checkpoint 抽象（`PARTIAL`，`fallbackModelGateway` 未接线）；版本化验权导出（`LIFE-14-01`）与供应商退役迁移演练（`LIFE-14-03`）均 `NOT_STARTED`。

1. **阶段目标 (Stage Goal):** 消除对任何单一底层 LLM 厂商、编码运行时或云基础设施的锁定风险，建立版本化验权全资产可移植导出能力、无隐藏状态的跨模型/跨运行时平滑替换能力，以及覆盖凭据吊销与旧环境清退的端到端技术栈退役迁移实演体系。
2. **核心功能 (Core Features):**
   - `LIFE-14-01` 版本化导出及资产可移植（生成含完整清单摘要、Schema 版本与数据权利校验的可移植业务状态/知识/技能/交付物导出包，自动剥离明文凭据与无再分发许可数据）；
   - `LIFE-14-02` 运行环境与模型替换（补齐 `fallbackModelGateway` 生产接线、建立跨厂商模型与替代编码运行时实测能力矩阵、基于非隐藏状态结构化 `opc.checkpoint` 执行跨模型/跨运行时无缝恢复与独立质量回归）；
   - `LIFE-14-03` 技术退役与迁移演练（全栈基础设施/云商/模型商迁移实演：冻结快照 → 异构目标恢复 → 业务对账校验 → 吊销旧环境全部密钥与网络出口 → 验证旧环境不可复活）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 稳态生产基线）；`Q-14`（跨主机单调 `recovery_epoch` 锚与防复活机制）；`Q-11`/`Q-15` 数据权利与保留规则；独立 M14 迁移架构 ADR；Founder 书面签批 **`Q-L05`**（迁移与旧环境退出验收条件）。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** 生产全量状态与资产、数据权利清单（`source-rights.json`）、候选替代模型/编码运行时/云平台目标环境、`Q-L05` 迁移验收准则。
   - **输出：** 经加密摘要校验的可移植资产导出包、跨供应商模型/运行时替换独立评测对比表、全栈供应商迁移与旧环境安全退出实演认证报告。
5. **核心架构 (Core Architecture):** 充分发挥 M0 起预留的端口与适配器隔离（`ModelGatewayPort`, `CodingRuntimePort`, `ArtifactStorePort`, `ExternalEpochAnchor`）与无供应商私有隐式状态的结构化 `opc.checkpoint`；导出器以只读 `opc_recovery`/受控验权路径执行并经共享脱敏与数据权利过滤管线；迁移切换严格由外部单调 `recovery_epoch` 围栏协调。
6. **数据库变化 (Database Changes):**
   - **已有活跃迁移：** **None（`0` 张专用迁移/可移植导出表）** — 现有仅单机 DR 备份表 `opc.backup_snapshot`/`opc.recovery_drill`；
   - **M14 条件前向迁移（按 M14 独立 ADR 设计，首日强制 `FORCE RLS`）：** 新增 `opc.portable_export_manifest`、`opc.provider_capability_matrix`、`opc.stack_migration_drill`、`opc.legacy_decommission_receipt` 等表。
7. **Agent 能力 (Agent Capabilities):** 可自动执行替代模型/运行时的离线留出集对比评测、生成迁移差异预检报告与依赖核对清单；**严禁**自行切换生产主模型/云商、擅自导出含私有凭据快照或未经批准销毁旧环境备份。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 `Q-L05`、目标替代供应商选择、生产割接窗口及旧环境永久退役清退签收令。
9. **安全风险 (Security & Governance Risks):** 可移植导出包意外泄露明文密钥、API Token 或受版权限制不可迁移数据；替换模型后隐性安全边界退化（如抗提示注入或结构化输出遵循率下降）；旧环境密钥未彻底吊销导致迁移后脑裂回写。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-14`**；导出包扫描 `0` 明文密钥、`0` 无权数据且在干净目标环境 `100%` 验签还原成功；替换模型/运行时须通过 `Q-10` 冻结留出集非劣效评测；全栈迁移演练完成旧环境凭据 100% 吊销与旧站重连 100% 拒收。
11. **阶段退出条件 (Stage Exit Criteria):** `LIFE-14-01..03` 全部实证 `VERIFIED`，证实系统具备可重复、无锁定的端到端供应商与技术栈迁移能力，`LG-14` 获 Founder 签收。
12. **下一阶段准入条件 (Next-Stage Entry Criteria):** `LP14` 退出后将定期技术适应与退出演练固化进年度运维日历，在 `LP14` 另行获批启用时为 `LP15` 长期企业韧性与退出就绪度提供可选增量证据（不构成 `LP15` 基线接管/退出演练的硬依赖）。

---

### §3.15 M15 — 滚动企业成熟度评估（`LP15` · `conditional_not_authorized` · NOT a Software Build Package）

* **工作包与需求规模：** `LP15`（`3` 项：`LIFE-15-01..03`） | **授权状态：** `conditional_not_authorized` · **显式声明：M15（`LP15`）是持续滚动的企业成熟度与治理评估机制，绝非软件功能开发包**（per `LONG_TERM_DAG.yaml:190`） | **仓内现状（`ea4f41c`）：** 无专用运行态实现（`0/1/0/1/1`：`LIFE-15-01` `BLOCKED`、`LIFE-15-02` `PARTIAL`、`LIFE-15-03` `NOT_STARTED`）。

1. **阶段目标 (Stage Goal):** 建立长期、诚实、反注水的七维企业级成熟度滚动复盘、开放需求池与架构持续治理机制，并确保人类创始人随时具备无损暂停、全面人工接管或有序退出关闭企业的最终主权实证能力。
2. **核心功能 (Core Features):**
   - `LIFE-15-01` 滚动成熟度与长期价值验证（按季度/半年度对照 `MATURITY_MODEL.md` 与 `LG-15` 七维成熟度模型逐能力诚实评级，核验真实商业价值、安全实证与人类介入时间缩减趋势，严禁以均分或合成数据虚报成熟度）；
   - `LIFE-15-02` 开放需求池与架构持续治理（制度化开放需求准入、返工风险分诊、已签 ADR 强制门禁、追溯矩阵与 Test 7 CI 锁步校验及受保护分支治理）；
   - `LIFE-15-03` 长期经营退出与恢复（端到端企业级暂停、人类全面接管与有序退出实演——覆盖存量客户承诺移交、全资产交割与退出后滞后账单/合规审计续存）。
3. **前置依赖 (Prerequisites & DAG Deps):** `LP05`（M5 持续真实生产经营实证，叠加 M0–M4 全量闭环与已激活的 Branch Protection）；Founder 书面签批 **`Q-L06`**（跨周期可验证价值单位、人工时间缩减口径与企业级安全证据标准）。**显式解耦边界：** `LP15` 对可选条件包 `LP14`（M14）**不存在**隐性硬依赖。
4. **输入与输出 (Inputs & Outputs):**
   - **输入：** M0–M5+（及已独立授权启用的 M6–M14 分支）累积的真实生产安全、财务、SLO、人工耗时与合规审计原始证据；既有 `LP05`/M4 备份快照、DR 演练与治理台账（若 `LP14` 另行获批启用则叠加其可移植导出证据）；开放需求与技术债池；`M0_STATUS_INDEX.json` 演进后的全周期治理索引。
   - **输出：** 经签收的滚动七维企业成熟度评估报告（精确到逐能力真实等级，零虚高）、下一周期立项/裁剪/退役路线决议、以及企业暂停/人工接管/退出实演认证报告。
5. **核心架构 (Core Architecture):** **非软件功能开发架构**——M15 不新增业务微服务或核心运行时，而是依托既有的治理文档体系（ADR 台账、追溯矩阵、缺口登记簿、CI 锁步与 Branch Protection）与既有 M1/M4/`LP05` 已具备的 `StopCompany`、备份快照（`opc.backup_snapshot`）、DR 演练（`opc.recovery_drill`）及治理台账能力，形成“证据收集 → 独立交叉验证 → 创始人决策 → 滚动归档”的治理闭环；**基线接管/退出演练与可选 `LP14` 严格解耦**——当 `LP14` 未部署或未获单独授权时，`LP15` 退出演练完全基于既有 `LP05`/M4 备份快照、DR 演练与治理台账完成，不产生对 `LP14` 的未声明硬依赖；若 `LP14` 后续另行获批实施，其可移植导出包作为增量（additive）证据并入。
6. **数据库变化 (Database Changes):** **None（零新增业务表 — M15 非软件开发包）**；所有成熟度评估与退出演练证据均以不可变治理报告、加密哈希清单与审计归档落盘，直接读取既有生产只读账本与审计日志。
7. **Agent 能力 (Agent Capabilities):** 仅可作为只读治理助理汇总原始指标、交叉比对追溯矩阵与检测文档漂移（如锁步脚本）；**绝对禁止**任何 Agent 自我评定成熟度升级、自批需求池立项、解除分支保护或替创始人签收退出演练结论。
8. **Founder 参与边界 (Founder Participation & Decision Boundary):** 签批 **`Q-L06`** 评估标准；亲自主持每期滚动成熟度评审、决定新条件分支的立项或无价值能力的永久裁剪，并亲自签收企业级暂停/接管/退出实演报告，始终保留最高终极主权。
9. **安全风险 (Security & Governance Risks):** 成熟度通货膨胀（用局部单测通过率或均分掩盖未闭环高危缺口）；治理疲劳导致 ADR/Branch Protection 形同虚设或架构回漂；长期运行后丧失人类接管可读性（系统黑箱化，一旦停机人类无法手工履约与结清账务）。
10. **验收指标 (Acceptance Metrics & Gates):** 门禁 **`LG-15`**；七维成熟度逐能力评级 100% 绑定可复核生产证据链（零无证据跳级）；所有受保护分支 CI 锁步与签名 ADR 门禁 100% 生效；成功完成 1 次端到端企业级暂停 → 人类接管存量承诺与资产 → 退出后滞后对账审计续存实演（基线接管/退出演练直接采用既有 `LP05`/M4 备份快照、DR 演练与治理台账作为充分证据，零对 `LP14` 的未声明硬依赖；当 `LP14` 另行获批启用时，叠加其可移植导出包作为增量证据）。
11. **阶段退出条件 (Stage Exit Criteria):** M15 **无一次性“代码完工终点”**；每轮滚动周期以 `LG-15` 成熟度报告、开放需求池处置决议与最新接管/退出实演报告三件套经 Founder 书面签收作为当期治理周期闭环。
12. **下一阶段准入条件 (Next-Stage Entry Criteria — 持续滚动治理周期):** 本周期签收后自动转入**下一滚动治理与持续演进周期**（定期重审 M5–M14 各条件分支的真实 ROI、保留/扩展/裁剪决策、以及年度基于 `LP05`/M4 备份/DR/台账基线的人类接管退出复演——若 `LP14` 另行获批则叠加年度技术适应与可移植导出复演），确保持续符合 OPC OS 宪法与人类主权原则。

---

## §4. M2–M15 依赖分层与严格防越界清单（M1 Non-Bleed Wall）

> [!CAUTION]
> **防越界硬红线（M1 Scope Freeze & Non-Bleed Wall）：**
> 工程团队与任何 AI 编码代理在推进 M0 关门及后续 M1 执行期时，必须严格遵守下方 5 道隔离墙。**严禁**以“顺手一起做了”“以后迟早要用”“仓库里已经有表/路由了”为借口，将 M2–M15 或 Temporal 的高复杂度功能提前塞入 M0 或 M1。任何触犯下表边界的 PR 必须直接打回或拆出至对应阶段。

### 4.1 五层防越界隔离墙（Explicit Boundary Matrix）

| 隔离层级 | 严禁提前渗入 M0 / M1 的能力与决策项 | 权威归属阶段与门禁 | 严禁越界的工程与治理理由 |
|---|---|---|---|
| **第 0 层：M0 硬围栏（严禁扩张 M0 或抢跑 M1）** | 1. 在唯一剩余硬阻塞 **`M1-G08`**（仓库管理员 Branch Protection Mode 1 `EXIT 0`；`M1-G07 / BLK-C01` 已于 `2026-12-11T15:26:00Z` 闭环）闭环前宣告 M0 关门或启动 M1 执行；<br>2. 在 M0 期间对 `opc_dev` 执行 `0011` RLS 切库或修改活跃 `migrations/0000..0010`（`opc_dev` 必须保持 `0/129` RLS 零触碰）；<br>3. 在 M1/M3 首个活体摄取边界落地并实测 `CRAWL_DENIED` 前解除 `automated_ingestion_blocked = true` 或运行任何自动化外网抓取（尽管 `BLK-C01` 白名单已达 `verified_whitelist_count = 5`）。 | **M0 关门硬门禁（唯一剩余 `M1-G08`；`M1-G07` 已闭环，`M1-G04` `BLK-E05` 排期至 M1 加固）** | 维持“先关门、后进 M1”的绝对契约严肃性，避免在无分支保护与无 `CRAWL_DENIED` 边界情况下引入不可逆变更或合规事故。 |
| **第 1 层：M2 边界墙（`PK10`–`PK11`, `ADR-0044` Stage 3）** | 1. **`#9 CreateSession` & `#10 TransitionSession`**（`opc.agent_session` 表 `0012+`/`0013+`）；<br>2. **116 张租户表复合主键 `(company_id, id)` 迁移** 与 **租户作用域 `provider_account(company_id, account_fingerprint)`**（`RISK-05`）；<br>3. 运行态 `@opc/org` LCA 跨部门路由/交接执行（`routeOrgRequest`, `releaseCrossOrgResult`, `prepareHandoff`, `satisfyConsumer`）；<br>4. 动态 HR 缺口自动生成 Blueprint、HR `TRIAL` 激活/`trial_envelope_id` 运行态消费、组织合并；<br>5. `cancelTaskSafe` `consumer_subscription` 检查（`SCH-008`）、非 T0 自主验收 Agent、每组织公平配额上限（`SCH-007`）；<br>6. `AgentHarness` 从 4 原语扩展至 16 原语（`GAP-CODE-14`）、持久化 `context_snapshot`（`AGX-005`）及多机 PG 分布式 MCP 配置锁（`RISK-06`）。 | **M2（`PK10`–`PK11`, `ADR-0044` Stage 3, `G17`）** | Founder 已在 Wave 2 `ADR-0044` Option A 明确将 `#9`/`#10` 与复合主键排期至 Stage 3；M1 必须先稳固单公司 10 大内核能力与实库 `0011` RLS，防止组织拓扑与大规模主键重写拖垮 M1 收口。 |
| **第 2 层：M3 边界墙（`PK12`–`PK14`, Category 3 决策）** | 1. **生产级 Codex CLI 编码运行时适配器（`DEV-001` 含 `SR-08` 持久预写）** — *注：M0 仅闭环了无状态探针 `BLK-E04`/`M1-G06`，绝非生产研发运行时*；<br>2. 生产神经 Embedding 供应商激活与中文混合 RAG 消融基准（**`Q-09`**）；<br>3. 生产接线 `experimentArmRunner`/`experimentOutputEvaluator` 跑 A/B/C + Frozen-C、**`MVP-07`** 人工分钟折算费率、**`MVP-08`** Founder 缺席预授权扩展；<br>4. 剩余 6/8 `CAPABILITY_KINDS` 执行器（`Workflow`/`Knowledge`/`Strategy`/`Agent`/`Model`/`Runtime`）、自主 Skill 提炼、`RAG-004` 二次检索、`SCH-006` 优先级继承，以及 `WGT-007`/`INT-011` **动态**模型档位升降级与路由校准（*追溯与处置说明：`INT-011` 与 `WGT-007` 保留其原 `PK08` [M1 132 项需求快照] 追溯归属且当前均 `NOT_STARTED`，须在 M1 退出条件第 6 项中逐条记录已验收的 M1 静态路由切片（如有）、剩余未实施动态工作范围及经 Founder 书面批准的 M3 路由校准移交去向，杜绝静默归属冲突*）。 | **M3（`PK12`–`PK14`, Category 3 `Q-09`/`MVP-07`/`MVP-08`, §7 `DEV-001`, `G18`–`G20`）** | 依赖 M2 组织/HR 稳定与 Category 3 专门预算/费率签批；过早把自主编程与神经向量拉进 M1 会混淆核心内核正确性与自进化实验噪音。 |
| **第 3 层：M4 边界墙（`PK15`–`PK16`, Category 5 决策）** | 1. 持久跨任务 Goal/Objective/KPI 实体引擎（`GAP-CODE-10`）、`WGT-008` 加权异议、`REV-007` 组织冲突协议；<br>2. 真实商业/CRM/支付渠道与 **`Q-12`** 真实商业试点；<br>3. **`Q-08`**（M4 目标负载/SLO/RTO/RPO）、**`Q-14`**（跨主机共识 `recovery_epoch` 锚与多节点防脑裂 DR）、**`Q-16`**（Phase B/C/D 触发式高级参数）；<br>4. **`§7 SEC7-OUTBOUND` 生产 `ExternalActionAdapterPort`**（M1 必须严格保持 `blockUnconfiguredOutboundDispatch: true` fail-closed）；<br>5. 生产级非信任多租户 **microVM（Firecracker/Kata/gVisor）** 部署（`RISK-03` — 仅在非信任多租户生产前强制，不阻塞 M1 单机试点）。 | **M4 / Prod（`PK15`–`PK16`, Category 5 `Q-08`/`Q-12`/`Q-14`/`Q-16`/`SEC7-OUTBOUND`, `G21`–`G22`）** | M1 尚处于单机受控试点与离线/受控预算闭环阶段，未获真实商业授权、跨机容灾基础设施或外发渠道逐项签批，提前接线外部写副作用存在不可逆资损与声誉风险。 |
| **第 4 层：M5–M15 条件包与 Temporal 硬隔离墙（`LP05`–`LP15`, `Q-L01..06`, `Q-13`/`ADR-0016`）** | 1. **M5（`LP05`, `Q-L01`）：** 30/90 天生产 SLO 窗口、`fallbackModelGateway` 生产切换、线上资产自动退役；<br>2. **M6（`LP06`, `Q-L02`）：** 在线权重自动校准、投机分支执行、异构 GPU 算力池接入、模型蒸馏训练；<br>3. **M7（`LP07`, `Q-L05`）：** 后台自动触发自诊断、`canaryModelGateway` 流量切分、活体 Codex 自动提 PR/灰度扩量；<br>4. **M8–M15（`LP08`–`LP15`, `Q-L03`/`Q-L04`/`Q-L05`/`Q-L06`）：** 多公司集团治理（`LP08`）、插件 SDK/签名市场（`LP09`）、K8s/离线/SaaS 多部署平台化（`LP10`）、商业孵化（`LP11`）、因果推断（`LP12`）、联邦协作（`LP13`）、全栈供应商退出迁移（`LP14`）及企业级退出成熟度演练（`LP15`）；<br>5. **Temporal（`Q-13` / `ADR-0016`）：** 在 **M1–M4 全程严格禁止**引入 Temporal 作为第二任务/预算/授权状态权威，未来任何引入均须另立独立 ADR 并获 Founder 书面批准；<br>6. **历史桶 `PK17 LATER`：** 严禁独立排期，全部 10 项严格按 `LONG_TERM_DAG.yaml` 归并至 `LP06`/`LP08`/`LP09`/`LP12`/`LP14`。 | **`conditional_not_authorized`（Post-M4 实绩 + 独立 ADR + `Q-L01..06`）& `Q-13` / `ADR-0016`** | 仓内虽已存在 `0005`–`0008` 合成 M5–M7 脚手架，但其均属于未获授权的远期条件工作包；严禁在 M1–M4 期间为未授权分支投入工程资源或引入双状态引擎破坏 PostgreSQL 单一业务状态权威。 |

### 4.2 M1 PR / 变更评审防越界自检清单（6-Question Fail-Closed PR Gate）

在 M0 关门并获准启动 M1 后，任何合入 M1 分支的 PR 必须在评审前逐项回答以下 6 问（任一回答为“是”但缺少对应阶段授权即**直接拒合**）：
1. **是否触碰了未授权的 M0 边界？**（如在 `M1-G08` 关闭前改 `opc_dev` 或晋升 `0011`，或在 M1/M3 实测 `CRAWL_DENIED` 边界前解除 `automated_ingestion_blocked = true` 开启外网抓取）
2. **是否引入了第二持久化业务状态权威或绕过了 `CommandBus`？**（违背 `Q-13`/`ADR-0016`；除已按内核 `opc.company_guard FOR UPDATE` 作用域披露的 `promoteQueuedTickets` 短维护事务及 Stage 2 `BLK-E06` 收敛至 `#17 WakeStep` 前的 `wakeDueWaits` 双活体调用点 [`apps/server/src/background-runtime.ts:3480` 与 `:7184`]，以及交叉披露的 `apps/server/src/background-runtime.ts:11732,11794` [`opc.company_guard FOR SHARE` + `opc.step FOR UPDATE` 围栏诊断写 `opc.step.blocked_reason`] 与 `BLK-E05` 追踪的 `105/35/1` 直连数据库调用点清单外，严禁新增非 `CommandBus` 状态写路径或引入 Temporal）
3. **是否把 `ADR-0044` Stage 3 或 M2 组织/HR 功能提前塞入了 M1？**（如 `opc.agent_session`、116 表复合主键、运行态 LCA/交接、HR `TRIAL` 激活或 16 原语扩展）
4. **是否把 M3/M4 未签批外部能力提前接线到了 `apps/server/src/index.ts`？**（如生产 `DEV-001` Codex、生产神经 Embedding `Q-09`、实盘 A/B/C、跨任务 Goal/KPI、生产 `actionAdapter` 外发或跨机 `Q-14`）
5. **是否启用了 M5–M15（`LP05`–`LP15`）任一 `conditional_not_authorized` 能力？**（如 `fallbackModelGateway`、`canaryModelGateway`、在线权重校准、GPU 池或 M8–M15 新表）
6. **是否诚实保留并同步了所有未根除的残余风险（`RISK-01`–`RISK-07` 与 `Q-13` 6 项工程风险）及 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json) 状态口径？**（严格遵循反注水与零均分抵消铁律）
