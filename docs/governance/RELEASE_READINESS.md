# OPC OS 发布就绪评估报告（Release Readiness — Stage 0 + Batches 1–5.4.1）

| 字段 | 当前基线取值 |
|---|---|
| **Audit Baseline SHA** | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (`feat/v4-realignment-stage0-m0`) |
| **Last Verified Remote CI SHA** | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`（Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)，9/9 PASS；Batch 5.4.1 远端 CI 待推送） |
| **Evidence Type** | 6-tier（`V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE` / `REAL_PRODUCTION_BUSINESS = 0`） |
| **Verification Time** | `2026-12-09`（远端实查基线 `2026-12-09T11:33:23Z`；Batch 5.4.1 本地校验 `2026-12-09`） |
| **Verification Environment** | GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 PG `16.16`；非生产库；`opc_dev` `0/129` RLS） |
| **Current Status** | `M0 NOT_CLOSED / DO NOT ENTER M1` \| `NOT PRODUCTION-READY` \| Founder `0%`（`0/51`） \| Branch Protection `NOT_ACTIVE` |

> # 当前综合判定（CURRENT VERDICT）：`NOT PRODUCTION-READY` ｜ **`M0 NOT CLOSED / DO NOT ENTER M1`**
> **（BLOCKED ON FOUNDER DECISIONS INCL. §6 RLS PATH, EXTERNAL PROBES, REMOTE BRANCH PROTECTION & PRODUCTION EVIDENCE; §6 PLAN A: LIVE `0011` CUTOVER MANDATORY BEFORE M1 CLOSE / M2 ENTRY; §6 PLAN B: SINGLE-TENANT M1 TRANSITION WITH FULL 129-TABLE RLS MANDATORY BEFORE M2 / PRODUCTION）**
>
> **状态定位与基线：** 仓库 `https://github.com/zcking2026-cpu/opc-os`，分支 `feat/v4-realignment-stage0-m0`，**已验证远端绿灯基线 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`（Batch 5.4，GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)，`app_id: 15368`，`2026-12-09T11:16:26Z–11:25:33Z`，9/9 Checks `completed/success`，`.github/workflows/ai-ux-live.yml` 零自动触发）** 叠加 **Batch 5.4.1 本地提交前安全加固与治理一致性同步**（Batch 5.4.1 新提交尚未推送触发远端 CI，严禁宣称 Batch 5.4.1 已获远端 CI PASS）。当前仅代表“**已完成 Batches 1–5.4.1 安全止血、Batch 5.4 远端 CI 9/9 绿灯闭环、129 表 RLS 候选演练与 44 入口授权矩阵加固的本地/CI 工程基线（Hardened PG16/Docker Engineering Baseline Only）**”，**M0 尚未收口（详见 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) 与 [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md)），严禁进入 M1，更绝未达到生产环境或真实商业运营就绪标准**。
>
> ### 已实证进展（`LOCAL_PG16_DOCKER` + `UNIT_MOCK` + `LIVE_PROVIDER_PROBE`，Batches 1–5.4.1）
> 1. **核心安全、上下文与运行态止血落地（Batches 1–3，`EV-06`–`EV-08`）**：L5/L6 抗裁剪上下文 + DB 核验父任务绑定 + 实时 DB Manifest/授权/租约工具守卫（Batch 1 `d1de30e`）；租户隔离 `ManagedMcpGateway`/`ExternalMcpManager` + DB 能力头回填/对账 + `networkMode='none'` + `CREATED` 拦截与回滚后 `DENY` 审计 + HR Blocker #7 `asset_lineage_edge` + `ReconcileFact` HTTP/CLI（Batch 2 `b886df6`）；可选 `HttpEmbeddingProvider` + 鉴权前置守卫 + 双通道并发运行态与无上限 `bigint` 老化 + `@opc/org` TTL + 主动 UTC 扫描与去重 `P1`/`P2` 注意力收件箱 + M7 `telemetryOnly` 灰度写回 + L5 活跃 `Skill` 三态作用域 + 完整 `CognitiveStrategyRecord`（Batch 3 `7bfcffc`）；Agent 14 项能力审计由 Stage 0 `A=0, B=0, C=5, D=8, E=0, F=1` 改善至 **`A=0, B=10, C=3, D=1, E=0, F=0`**（`A` 严格保持 `0`）。
> 2. **M0 隔离探针与显式故障矩阵验证（Batch 4，`EV-09`–`EV-10`）**：`G01` v4.0.0 13-SQL 临时 PG16 探针 **13/13 PASS**（97 表、97/97 RLS、69/28/60 差异量化）、`G03`/`Q-04` 离线只读 `codex-cli 0.172.0` 参数盘点、`G02`/`H14` 6 核心表非特权 + 强制 RLS 隔离原型 **1/1 PASS**、显式 `FT-01`–`FT-09` 故障矩阵 **9/9 PASS**。
> 3. **CI 8 Jobs / 9 Checks 远端绿灯、配额守恒根因修复与 UX / Live AI QA 质量门禁（Batches 5–5.4，`EV-11`–`EV-16`）**：
>    - [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 共 **8 Jobs / 9 Matrix Checks**（根与 5 子包均 `passWithNoTests: false`，含独立 `migrations` 与 `ui-e2e` 门禁）；[`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 严格限定 `workflow_dispatch` 手动/预发布触发、零默认 CI 费用；
>    - **Batch 5.4 远端 GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)（`d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`，`app_id: 15368`，`2026-12-09T11:16:26Z–11:25:33Z`）实测 9/9 Checks 全部 `completed/success`**（`typecheck` 46s、`console` 29s、`unit` 27s、`migrations` 38s 11/11、`docker-sandbox` 29s、`pg-integration (core-governance-and-batch5)` 473s **20/187 PASS**、`pg-integration (m1-to-m7-suites)` 543s **39/189 PASS**、`e2e` 112s、`ui-e2e` 217s **20/20 PASS**），且 `.github/workflows/ai-ux-live.yml` 零自动触发 *(前序 Batch 5.3.1 基线 Run `#48250600611` 亦为 9/9 PASS)*；
>    - **Provider RPM/TPM 配额根因修复与 `AgentHarness` 清理（Batch 5.3.1）**：根治 Run `#48208520032` `m1-budget-and-quota.test.ts` `expected RESERVED to be QUEUED` 竞态（`packages/kernel/src/services/quota-queue.ts` + `guard.ts` 锁后 `clock_timestamp()` 原子滚动窗预留与公平唤醒，零超发，`m1-budget-and-quota.test.ts` **9/9 PASS**）；`packages/runtime/src/harness.ts` 与 `CommandBus` 在 `READ_ONLY`/`SAFE_STOP` 降级态下安全清理未启动预留票据；
>    - **UX 与双层 AI 浏览器质量门禁（Batches 5.2–5.4）**：完成 8 项 UX 修复（含真实 PG16 驱动的 `UX-011` `GET /api/approvals/history` 已处理归档、窄屏跨空间导航与 4 类危险确认弹窗）、确定性 `ui-e2e` **20/20 PASS**（5 旅程、4 视口、12 路由、axe WCAG 2.1 A/AA 零豁免），并建立 opt-in Live Multimodal AI 自主探索（Goals `A`–`K`）与确定性独立复核门禁（`reviewQaFindingsIndependently` 于 [`scripts/ai-browser-qa.ts`](../../scripts/ai-browser-qa.ts)，强制绑定截图 `SHA-256` 与 MCP `callId`/`snapshotId`）；
>    - 复用双通道运行态完成双独立实例并发安全与多租户公平调度（`batch5-multi-instance-fairness.test.ts` **34/34 PASS**），以及 Embedding 上限与 External MCP 2PC 持久化 / **单主机本地活 PID 锁文件（明确仅限同主机共享本地文件系统与同一 PID 命名空间，不具备跨主机/NFS/SMB 分布式锁能力）** / URL userinfo Basic Auth / HTTP 脱敏（`external-mcp-manager.test.ts` **30/30 PASS**、`batch5-embedding-mcp-hardening.test.ts` **13/13 PASS**）。
> 4. **Batch 5.4（远端 Run `#48289696645` 9/9 PASS）与 Batch 5.4.1 本地预推安全加固（`EV-16` / `EV-17`）**：
>    - **Track A & Batch 5.4.1 API / `DENY` 审计 / 脱敏 / 媒体票据加固**：[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) & [API_AUTHORIZATION_REASSESSMENT.md](./API_AUTHORIZATION_REASSESSMENT.md) 诚实统计为 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（Batch 5.4.1 复评因 `CreateTask` 全局主键 `409 CONFLICT_CAS` 残余由 Batch 5.4 历史 `14/27/0/3` 诚实下调为 `PARTIAL`；`#36 TransitionManifest` 全 6 路由与 `#37 TransitionIdentity` 闭环；精确 3 项 `NOT_STARTED` 为 `CreateSession`、`TransitionSession`、`CloseEnvelope`）；Batch 5.4.1 新增 **`bus.ts` `DeniedAuditPersistenceError` + 嵌套 ALS / Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` 同主体并发 `Promise.all` 隔离 Test G & `F-002` `hasExplicitlyStagedTxDenial` 嵌套原始值优先权 Test H + Tests A–H（`8/8` 单测 + `8/8` PG16 集成，[DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md)）**、**Kernel `readEvents()` 直接脱敏 + `packages/shared/src/redaction.ts` Round-2 `F-003` 多值与引号/转义感知 `Digest`/`Proxy-Authorization`/`Cookie` `]`/`}` 脱敏（`redaction.test.ts` `5/5 PASS` + `batch5-api-auth-matrix.test.ts` `12/12 PASS` Section 9）**、**跨端点 `403/404` 预言机闭合（approvals/tasks/deliverables/media/org/wait_anchor）**、以及 **媒体流票据 `GET /api/media/:id/content?ticket=` 绑定源 `opc.api_token.id` 即时撤销校验（含 Round-2 双 Token 与非活跃公司 `401` 回归）**；全仓测试扩至 **`108` 文件**（`105` `.test.ts` + `3` `.spec.ts`，`61/61` 集成入网：`21` shard 1 + `39` shard 2 + `1` `docker-sandbox`；本地 `pnpm test:unit` **`37/37 文件 487/487 PASS`**，`pnpm typecheck` **EXIT 0**，`pnpm verify:console` **4/4 文件 35/35 PASS**，权威逐套件详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）；
>    - **Track B & Batch 5.4.1 `0011` RLS 暂存加固（零触碰 `opc_dev` / `migrations/0000..0010`）**：加固 `docs/migrations/0011_rls_candidate/`，除 `F-006` 默认函数 ACL 与 §8 门禁外，Batch 5.4.1 闭合 **`GAP-RLS-01`**（12 个候选函数全量 `SET search_path = pg_catalog, pg_temp` + §8 `proconfig` 门禁 + `pg_temp` 提权负例）、**原子单 `DO` 回滚 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁（`GAP-RLS-02`）**、**`GAP-RLS-04`**、**`GAP-RLS-06`**（`opc_recovery` `42501` 拒绝辅助函数）与 `GAP-RLS-07b`；隔离演练达 `batch5-rls-migration-readiness.test.ts`（专属一次性 PG16 容器）**11/11 PASS** + `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库，零触碰 `opc_dev`）**1/1 PASS** = **12/12 PASS**（[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）；同时精确校对切库清单（`packages/evolution/src/evolution-pipeline.ts:3866-3946`、`apps/server/src/background-runtime.ts` 实查 **`67` 处查询**含 4 处多行查询与 `:8819` 写操作、及 `GAP-RLS-03` 冷灾备/空库/`capability_eval_order_seq` 同步，见 [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md)）；
>    - **Track C & Batch 5.4.1 远端分支保护审计**：[`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) & [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) 于 `2026-12-09T11:33:23Z` 实时核验远端 4 条分支全为 **`protected: false` / `rulesets: []`**，补充 `.github/workflows/ci.yml` 3 步前置落地次序与 Mode 2 加固；
>    - **Batch 5.4.1 治理报告体系**：新增 **8 份 Batch 5.4.1 专项报告** 并与 **11 份既有治理文档** 全量对齐（2 份 Post-Batch-4 参考基线维持原貌，详见 §3.1）。
>
> ### 仍严格否决 M0 关闭、M1 准入与生产上线的硬阻塞项（Fail-Closed Blockers — BLOCKED ON FOUNDER, ADMIN & PROD EVIDENCE）
> 1. **PostgreSQL 非特权角色 + 强制 RLS 路径未获 Founder §6 签批且实库未切换（`GAP-CODE-01` / `G02` / `H14` / `M1-G04`）**：`opc_dev` 与活跃 `migrations/0000–0010` 仍严格保持 **`0/129` 表开 RLS**、仅超级用户 `opc`（暂存 `0011` 与隔离 PG16 `11/11` 专属一次性容器 + `1/1` 隔离临时库 = `12/12` 演练仅证明方案可行，见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）。**Founder §6（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6）未签批前，`M1-G04` 严格 `BLOCKED`（严禁准入 M1 且严禁执行实库切换）**：签批**方案 A**（推荐）后，实库 `0011` 切库与 4 入口代码重构须在 **M1 加固阶段（M1 退出 / M2 准入前）强制完成**；签批**方案 B**（本地单租户研发过渡）后，M1 须立即剥离应用 `rolsuper`/`rolbypassrls` + 接入 `SET LOCAL app.company_id`，并于 **M2 / 生产准入前**强制完成 129 表全量 `0011` RLS 与 `G02`/`H14` 验收。
> 2. **远端 GitHub Branch Protection 尚未激活（`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`）**：截至 `2026-12-09T11:33:23Z`，`main`、`fix/core-reliability-remediation` 等全部 4 条远端分支实查仍为 `protected: false` / `rulesets: []`，待唯一管理员 `zcking2026-cpu` 按 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §2.2/§4/§5 + §7 落地并激活；且 **Batch 5.4.1 新提交尚待推送触发远端 9/9 CI 实跑**。
> 3. **基线治理、有限配额、ADR 与 44 入口剩余项（Founder 签批率 `0%` / `0/51`）**：`OPC-OS-v4.0.0-draft` 仍为未冻结 `draft/candidate`；M0→M1 准入必签 Wave 1–3（Wave 1：`Q-13`/`Q-03`/7 份核心 M0/M1 ADR/`SEM-DEP-01..08`；Wave 2：§6 Plan A/B 二选一、`ADR-0044`、4 个有限非负配额整数 `max_agents`/`max_requests`/`max_queued`/`max_wait_ms`、`Q-07` → `SEM-DEP-09`、`Q-06`、`MVP-05/06`；Wave 3：`Q-04`/`Q-10`/`Q-15`/`MVP-01..04`）均未签批；44 入口 `API-01..04` 当前 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（待 `ADR-0044` + 实库 RLS + 收敛剩余 **28 `PARTIAL`** 与 3 `NOT_STARTED`；注：M1 执行期范围 `Q-01/02/05/11`、其余 36 份 `ADR-REMAINING`、§7 Egress/Runtime 以及 M5–M15 `Q-L01..06` 与按 `M1-G10` 保持 fail-closed 的 §7 生产外发均不阻塞 M0→M1 准入，见 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)）。
> 4. **活体 Codex、强沙盒威胁模型、预注册评测与商业数据源版权未签批**：`Q-04`（活体 Codex 生命周期 `start`..`cleanup` 仍 `unknown`）、`Q-07`（正式 `THREAT_MODEL.md` 与强隔离边界未签）、`Q-10`（留出样本/非劣效阈值未预注册）、`Q-15`（0 份已核验版权白名单）。
> 5. **生产外部副作用通道未签批（`GAP-CODE-02`）且零生产实绩**：`apps/server/src/index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`（待 Founder §7 授权）；默认 CI 自动化活体模型 E2E 仍为 **`0`** 文件；**`REAL_PRODUCTION_BUSINESS = 0`**（零真实客户、零外部计费对账、零跨机 RTO/RPO 实测、零第三方安全审计）。

---

## 1. M0–M4 分阶段就绪评估矩阵（Honest Readiness Matrix — Batch 5.4.1）

| 阶段 / 范围 | v4.0 需求与工作包 | 当前代码与测试成熟度（Batch 5.4.1） | 当前最高证据级别 | 诚实就绪判定 | 关键阻塞项 |
|---|---|---|---|---|---|
| **M0 — 契约冻结、真实探针与基线** | `PK00`–`PK03`（31 需求：4 态 `VERIFIED=1, PARTIAL=27, BLOCKED=3, NOT_STARTED=0`；6 态 `1/26/1_IMPL_UNVER/3/0/0`） | 全部可逆技术探针与治理准备已收口：`probe:phase0` 活体 Magpie + 离线 Codex（`EV-06`）、v4.0 13-SQL 临时库探针（97/97 RLS，`EV-09`）、离线 `codex-cli 0.172.0` 参数盘点（`EV-09`）、129 表 `0011` RLS + `GAP-RLS-01/02/04/06` + 原子单 `DO` 回滚 + Test 11 `F-002` 前向门禁 + 含 `0011` DR 演练（专属 PG16 容器 `11/11` + 隔离临时库原型 `1/1` = `12/12 PASS`，`EV-10`/[`EV-17`](./IMPLEMENTATION_EVIDENCE.md)）、44 API 审计（**`13/28/0/3`** + `DENY` 审计 Tests A–H `8/8 + 8/8` + Kernel `readEvents` 与多值/引号转义感知脱敏 `5/5` + 预言机/媒体票据撤销，`EV-16`/`EV-17`）、Batch 5.4 远端 CI Run `#48289696645` 9/9 PASS（`EV-16`，Batch 5.4.1 待推）、`.github/BRANCH_PROTECTION.md` `2026-12-09T11:33:23Z` 核验与 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) / [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md)。**仍严格等待 Founder 签批 Wave 1–3 M0→M1 准入必签范围（全量台账 `0/51`，含 §6 RLS 方案 A/B）与管理员激活远端分支保护。** | `LIVE_PROVIDER_PROBE` + `LOCAL_PG16_DOCKER` | **`NOT_CLOSED / DO NOT ENTER M1`**（工程准备已收口，M0 关门严格受 Founder、管理员与外部探测门禁阻塞） | Wave 1–3 必签（`Q-13/03/04/06/07/10/15`, 7 核心 ADR + `ADR-0044`, `SEM-DEP-01..08` + `SEM-DEP-09`, 4 配额, `MVP-01..06`, §6 方案 A/B `M1-G04`）, 远端 Branch Protection, Batch 5.4.1 远端 CI |
| **M1 — 确定性内核、单任务 Harness、配额与最小闭环** | `PK04`–`PK09`（132 需求） | Batches 1–5.4.1 已关闭 L5/L6 上下文、Manifest 实时工具守卫、租户 MCP 与 DB 回填、`CREATED` 审计、`ReconcileFact` HTTP/CLI、双通道并发运行态与多实例公平调度（34/34）、Provider RPM/TPM 原子滚动窗与 `AgentHarness` 降级清理（`m1-budget-and-quota` 9/9）、显式 `FT-01`–`FT-09`（9/9）、单源 `CommandBus` `DENY` 审计 Tests A–H（`8/8 + 8/8`，含 Round-2 `F-001`/`F-002`）/Kernel `readEvents()` 多值与引号转义感知脱敏（`5/5`）/`403/404` 预言机/媒体票据 `api_token.id` 双 Token 与非活跃公司撤销/`WakeStep` `READ_ONLY` 冻结与 **`13/44 VERIFIED`** API（详见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）。**严格区分 M1 准入与 M1 退出门禁**：**M1 准入**被 M0 关门未完成及 Founder §6 方案 A/B 未签批（`M1-G04`）硬阻塞；**M1 退出 / M2 准入**则按 Founder §6 所签方案推进——签批**方案 A**须于 M1 加固阶段完成实库 `0011` PG RLS 切库（`GAP-CODE-01`/`G02`/`H14`），签批**方案 B**须于 M1 剥离应用特权 + `SET LOCAL app.company_id` 并于 M2/Prod 前强制完成 129 表全量 `0011` RLS（若 Founder 后续决定将实库切库前置到 M1 准入前，须在 §6 另行书面裁决）；此外生产 `actionAdapter`（`GAP-CODE-02`）、剩余 **28 `PARTIAL`** + 3 `NOT_STARTED` API（待 `ADR-0044`）、M1 执行期 7 项决策（`Q-01/02/05/11`, 36 `ADR-REMAINING`, §7 Egress/Runtime）与默认 CI 自动化活体模型 E2E（`E12`）仍阻塞 M1 关闭。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`HARDENED_LOCAL / DO NOT ENTER M1`**（本地与 CI 内核/配额/安全大幅加固；M0 关门与 Founder §6 未签阻塞 M1 准入，实库 RLS/44-API/活体 E2E 阻塞 M1 退出） | M0 关门未完成, Founder §6 未签（准入）/ `GAP-CODE-01`（退出）, `GAP-CODE-02`（生产外发）, `GAP-CODE-09`（`API-01..04`）, `H04`, `H14`, 活体 `E12` |
| **M2 — 递归组织、LCA 路由与有界 HR/Compiler** | `PK10`–`PK11`（21 需求） | Batch 2 关闭 HR Blocker #7 `asset_lineage_edge`，Batch 3 接入 `@opc/org` Mailbox/Handoff TTL 清理与 `P2` `VerifyStep` 注意力交接，Batch 5.4 完成 `#36 TransitionManifest`（全 6 路由）与 `#37 TransitionIdentity` 实时 HTTP 权限/SoD 闭环；**但** LCA 路由/交接执行、HR 蓝图自动起草、`TRIAL` 试用激活/`trial_envelope_id`、`replanTask` 对齐与非 T0 自主 SoD 验收 Agent 仍未接入运行态。 | `LOCAL_PG16_DOCKER`（TTL 与 HR HTTP 权限已验证，主体仍控制面） | **`PARTIAL / NOT_READY`** | `GAP-CODE-04`（`TRIAL`）, `GAP-CODE-06`, `GAP-CODE-14`, `G17` |
| **M3 — 知识/RAG、Codex 研发、能力演化与 A/B/C 实验** | `PK12`–`PK14`（55 需求） | Batches 2–5 已闭环 DB 能力头启动回填/同步、L5 活跃 `Skill` 三态作用域加载、带上限的可选 `HttpEmbeddingProvider` + 鉴权前置与完整 `CognitiveStrategyRecord`；**但**活体 `opc-local/codex` 适配（`Q-04`）、生产神经向量供应商（`Q-09`）、`experimentArmRunner` 生产接线与预注册 A/B/C 留出实验（`Q-10`/`Q-15`）仍阻塞。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`PARTIAL / BLOCKED`** | `GAP-CODE-11`（活体 Codex）, `Q-04`, `Q-09`, `Q-10`, `Q-15`, `G18`–`G20` |
| **M4 — 有界真实商业运营、主动任务、财务与容灾** | `PK15`–`PK16`（14 需求） | Batch 3 接入主动 UTC 扫描（`PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` Founder Attention 收件箱，Batch 5.4 在一次性 PG16 验证了含 `0011` RLS 的非特权 `opc_recovery` DR 演练与持久 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` 交接；**但**仍缺持久跨任务 Goal/KPI 模型、规划后主动任务激活、跨机外部 `recovery_epoch` 锚与实测 RTO/RPO、0 版权白名单与 0 真实客户。 | `LOCAL_PG16_DOCKER` | **`NOT_READY`** | `GAP-CODE-02`（生产外发）, `GAP-CODE-10`（Goal/KPI）, `Q-08`, `Q-12`, `Q-14`, `Q-15`, `G21`, `G22` |
| **M5–M15（条件长期） & `PK17`（历史桶）** | `LP05`–`LP15`（38 `LIFE-*`）+ `PK17`（10 历史映射） | Batch 3 补齐了 M6 认知策略消费与 M7 `telemetryOnly` 灰度遥测写回；`PK17` 仍严格为**非可执行历史映射桶**；M5–M15 严禁在 M4 商业证据与独立 ADR 前自动启用。 | `LOCAL_PG16_DOCKER`（部分运行态/控制面） | **`DEFERRED_CONDITIONAL`** | `Q-L01`–`Q-L06`, `LG-05`–`LG-15`, `GAP-CODE-13` |
| **Production / Commercial Go-Live** | 全链路生产上线 | **未达到任何生产准入条件**。 | **`REAL_PRODUCTION_BUSINESS = 0`** | **`NOT PRODUCTION-READY`（硬拒绝）** | 上述全部 M0/Founder/管理员阻塞项 + 实库 RLS + 生产 `actionAdapter` + 第三方安全审计 + Founder 书面签批 |

---

## 2. 跨阶段强制硬门禁（Mandatory Fail-Closed Hard Gates）

> **铁律**：高平均分或局部测试通过**绝不抵消**任何一条失败的硬安全门禁；任一门禁失败即暂停扩张、回退或缩小范围。

### 2.1 `M0 → M1` 准入门禁（详查 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) §2 & §3.5）
- [ ] **Founder M0→M1 准入必签范围（强阻塞，当前 `0%`，待 Founder 书面批准）**：完成 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 中 Wave 1–3 全部必签项（Wave 1：`Q-13`/`Q-03`、7 份核心 M0/M1 ADR [`ADR-0011/0012/0016/0031/0032/0035/0043`]、`SEM-DEP-01..08`；Wave 2：§6 方案 A/B 二选一、`ADR-0044`、`Q-07` → `SEM-DEP-09`、`Q-06`、§5 4 个有限配额整数 `max_agents`/`max_requests`/`max_queued`/`max_wait_ms`、`MVP-05`/`MVP-06`；Wave 3：`Q-04`、`Q-10` → `MVP-04`、`Q-15` → `MVP-01..04`）。*(注：M1 执行期范围 `Q-01/02/05/11`、其余 36 份 `ADR-REMAINING`、§7 Egress/Runtime 以及按 `M1-G10` 保持 fail-closed 的 §7 生产外发不阻塞 M0→M1 准入，其中 M1 执行期 7 项须在 M1 退出 / 完整 v4.0 基线冻结前完成，除非 Founder 覆盖。)*
- [ ] **M0 实探与隔离收口（`G01`–`G04`、`H04`、`H14`）**：
  - [x] `G01`（隔离探测已完成，`EV-09`/`EV-15`）：`migrations` CI 11/11 PASS + 全新临时库 v4.0 13-SQL 按 `probe_order` 执行 **13/13 PASS**（97 表 / 97/97 RLS）并量化 69/28/60 差异对照；
  - [ ] `G02` / `H14` / `M1-G04`（暂存演练 PASS；**Founder §6 强阻塞 M0→M1 准入**）：已验证 `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 6 表原型 `1/1`）+ `batch5-rls-migration-readiness.test.ts`（测试专属一次性 PG16 容器 129 表 `0011` RLS/`GAP-RLS-01/02/04/06`/原子单 `DO` 回滚/Test 11 `F-002` 前向非属主 DBA 与 `NOBYPASSRLS` 属主门禁/DR `11/11`）= **`12/12 PASS`**（`EV-10`/[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`），实库 `opc_dev` 仍 `0/129` RLS；**Founder 在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 签批方案 A 或方案 B 前，`M1-G04` 严格 `BLOCKED` 且严禁准入 M1 或执行实库切换**（签批方案 A 后于 **M1 加固阶段 / M1 退出前**强制完成实库 `0011` 切库与 4 入口重构；签批方案 B 后于 M1 剥离应用特权 + `SET LOCAL app.company_id`，并于 **M2/Prod 准入前**强制完成 129 表全量 RLS）；
  - [ ] `G03`（部分完成，**`Q-04` 强阻塞**）：已修复 `model-probe.ts` 刷新 `phase-0-probe-report.md`（`EV-06`）并完成离线 `codex-cli 0.172.0` 参数盘点（`EV-09`）；**活体 10 项 `CodingRuntimePort` 生命周期实探仍待 `Q-04` 授权**；
  - [ ] `G04`（部分完成，**`Q-07` 强阻塞**）：已将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为 `'none'`（`EV-07`）并通过 Docker 6/6；**正式 `THREAT_MODEL.md` 与 `Q-07` 强隔离边界仍待签批**；
  - [ ] `H04` / `API-01..04`（部分完成，**`ADR-0044` 强阻塞**）：实码审计为 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（`EV-16`/`EV-17`），尚无 `OPENAPI.yaml` 且待 `ADR-0044`。
- [ ] **评估基线（`PK03` / `FG-27`）与版权门槛（`Q-15`）**：固定留出集、样本量与静态权重配置预注册（`Q-10`），以及首批商业源版权白名单（`Q-15`）。
- [ ] **远端分支保护激活与 Batch 5.4.1 远端 CI 9/9 绿灯**：管理员 `zcking2026-cpu` 按 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §2.2/§4/§5 + §7 激活 `main`/`fix/core-reliability-remediation` 保护规则（截至 `2026-12-09T11:33:23Z` 仍 `protected: false`），并推送 **Batch 5.4.1** 新提交验证远端 9/9 CI 全绿（Batch 5.4 `d0cd59c` 已于 Run `#48289696645` 9/9 PASS）。

### 2.2 `M1 → M2` 准入门禁
- [x] **本地安全、配额与并发止血切片（Batches 1–5.4.1）**：L5/L6 抗裁剪上下文与 DB 核验父任务绑定（`GAP-CODE-05`）、Manifest 实时 DB 工具守卫与 `CREATED` 拦截审计（`GAP-CODE-04` 安全侧）、租户隔离 `ManagedMcpGateway`/`ExternalMcpManager` 与 DB 能力头启动回填（`GAP-CODE-03`）、`ReconcileFact` HTTP/CLI（`GAP-CODE-02` 运维侧）、双通道并发运行态与多实例公平调度（34/34）、Provider RPM/TPM 原子滚动窗守恒与 `AgentHarness` 降级清理（`m1-budget-and-quota` 9/9）、显式 `FT-01`–`FT-09`（9/9）、单源 `CommandBus` `DENY` 审计 Tests A–H（`8/8 + 8/8`，含 Round-2 `F-001`/`F-002`）/Kernel `readEvents()` 多值与引号转义感知直接脱敏（`5/5`）/`403/404` 预言机闭合/媒体票据 `api_token.id` 双 Token 与非活跃公司撤销/`WakeStep` `READ_ONLY` 冻结与 **`13/44 VERIFIED`** API（详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`），以及 Batch 5.4 远端 CI Run `#48289696645` **9/9 PASS**（含 20/20 `ui-e2e`）。
- [ ] **实库多租户与 44 入口硬权限验收（阻塞）**：在实库落地非特权角色 + 强制 RLS（`GAP-CODE-01`, `G02`, `H14`）；补齐缺失核心管理 API、收敛 **28 `PARTIAL`** + 3 `NOT_STARTED`（`CreateSession`/`TransitionSession`/`CloseEnvelope`）并完成 44 入口 `API-01`–`API-04` 逐行服务端授权/租户/SoD/脱敏实测与独立审阅签字（待 `ADR-0044`）。
- [ ] **真实端到端闭环（`E12`）**：在真实 PG16 + Docker + 授权活体模型（非 Mock）下跑通确定性 T0 与受控单任务自动化全链路回归。

### 2.3 `M2 → M3` 准入门禁
- [ ] **组织引擎接入实时调用链**：在已完成 Mailbox/Handoff TTL 清理（Batch 3）、HR Blocker #7 `asset_lineage_edge`（Batch 2）与 `#36`/`#37` HR HTTP 权限闭环（Batch 5.4）基础上，关闭 `GAP-CODE-06` 与 `GAP-CODE-04` 剩余项（LCA 路由/交接消费、`replanTask` 对齐 `lca-router`、HR `TRIAL` 试用与 `trial_envelope_id`、非 T0 独立 SoD 验收 Agent）。

### 2.4 `M3 → M4` 准入门禁
- [ ] **替换占位后端与实证经济性（`G18`–`G20`, `FT-13`–`FT-17`, `FT-19`）**：在已完成带上限可选 `HttpEmbeddingProvider`、L5 活跃 `Skill`、DB 能力回填与 M7 `telemetryOnly` 写回（Batches 2–5）基础上，完成 Founder 授权的神经向量供应商接入（`Q-09`）、隔离活体 `opc-local/codex` 编码运行时（`Q-04`/`Q-07`）、`experimentArmRunner` 接线及受控 A/B/C + Frozen-C 留出实验（`Q-10`/`Q-15`）；**若完整 OPC (`C`) 无法证明净收益，立即化繁为简**。

### 2.5 `M4 → Production` 准入门禁
- [ ] **持续运营、生产外发与商业闭环（`G21`–`G22`, `FT-18`, `FT-20`, `INIT-01`–`02`, `E2E-01`–`02`, `PROD-01`–`12`）**：在已完成主动 UTC 扫描与 `P1`/`P2` 注意力收件箱基础上，补齐跨任务 Goal/KPI 持久闭环、授权生产 `ExternalActionAdapterPort`（§7）、合法商业数据源版权白名单（`Q-15`）。
- [ ] **生产安全与容灾硬底线**：全库非 `SUPERUSER`/非 `BYPASSRLS` + 强制 RLS（`G02`/`H14`）、独立跨机单调 `recovery_epoch` 外部锚 + 真实旧站点隔离与 RTO/RPO 实测达标（`Q-08`/`Q-14`）、跨主机分布式外部 MCP 配置锁替代单主机本地 PID 锁文件、强沙盒隔离验收（`Q-07`）、独立第三方安全审计通过、以及 Founder 正式上线书面签批（`REAL_PRODUCTION_BUSINESS` 证据齐备）。

---

## 3. M0 收口具体检查清单（Concrete M0 Closure Checklist — Batch 5.4.1）

### 3.1 治理、追溯与审计文档（精准区分 Batch 5.4.1 新增报告、既有同步文档与 Post-Batch-4 保留参考文档）

**（a）Batch 5.4.1 新建专项审查与治理报告（8 份）：**
- [x] [docs/governance/CURRENT_BASELINE.md](./CURRENT_BASELINE.md)（Batch 5.4.1 唯一基线真相汇总：SHA `d0cd59c`、Run `#48289696645` 9/9 PASS、108 测试文件、61/61 CI 集成与 6 字段统一口径）
- [x] [docs/governance/DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md)（`bus.ts` `DeniedAuditPersistenceError`、嵌套 ALS / `ACTIVE_COMMAND_CAPTURE_ALS` 隔离与 Tests A–H `8/8 + 8/8` 专项安全复审，详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）
- [x] [docs/governance/API_AUTHORIZATION_REASSESSMENT.md](./API_AUTHORIZATION_REASSESSMENT.md)（44 入口重估为 **`13/28/0/3`** [`CreateTask` 因全局 PK `409` 残余诚实降级为 `PARTIAL`]、Kernel `readEvents()` 多值头直接脱敏、`403/404` 预言机闭合、媒体票据 `api_token.id` 双 Token/非活跃公司撤销与 `116` 全局主键 / `account_fingerprint` Schema-ADR 缺口）
- [x] [docs/governance/RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md)（暂存 `0011` `GAP-RLS-01`/`02`/`04`/`06` 闭合 `11/11 + 1/1 = 12/12 PASS`、`GAP-RLS-03` 切库前事项、`evolution-pipeline.ts:3866-3946` 与 `background-runtime.ts` 实查 67 处查询）
- [x] [docs/governance/BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)（`2026-12-09T11:33:23Z` 实时 API + 认证 MCP 复验 `protected: false`、3 步前置落地次序与 Mode 2 加固验证）
- [x] [docs/governance/FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)（Wave 1–4 签批执行路线图，精确区分 `0/51` 全量台账与 M0→M1 准入必签子集）
- [x] [docs/governance/M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md)（Batch 5.4.1 M0 终审就绪综合报告：`M0 NOT_CLOSED / DO NOT ENTER M1`）
- [x] [docs/governance/M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)（M0→M1 准入硬阻塞台账，与 `M0_CLOSURE_REVIEW.md` §3.5 `M1-G01..G10` 1:1 映射）

**（b）Batch 5.4.1 同步对齐的既有治理与规范文档（11 份）：**
- [x] [docs/governance/M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)（回填 Batch 5.4 Run `#48289696645` 9/9 PASS、Batch 5.4.1 安全收口与 8 份新报告交叉索引，保持 31 项 `1/27/3/0` 裁定 `M0 NOT CLOSED / DO NOT ENTER M1`）
- [x] [docs/governance/RELEASE_READINESS.md](./RELEASE_READINESS.md)（本报告：同步 Run `#48289696645` 9/9 PASS、Batch 5.4.1 本地预推清单、8+11+2 治理文档台账与 Batch 5.4.1 推送门禁）
- [x] [docs/governance/IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md)（修复 `S2-CD F-005` 顶栏精准区分 M0→M1 必签子集与 `0/51` 全量台账、更新 `108` 测试文件 / `61/61` CI / `37/37` `487/487` 单测、保持 301 行 `36/216/7/10/32/0`）
- [x] [docs/governance/PROJECT_REALITY_REPORT.md](./PROJECT_REALITY_REPORT.md)（同步提交链至 `d0cd59c` Run `#48289696645` 9/9 PASS → Batch 5.4.1 本地加固实况）
- [x] [docs/governance/ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md)（同步 `GAP-CODE-01`/`09` Batch 5.4.1 闭合项与新登记 `GAP-RLS-03` / `116` 全局主键 / `account_fingerprint` 残余面）
- [x] [docs/governance/DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md)（添加 6 字段一致头并回填 `EV-16` Run `#48289696645` 与 `EV-17` 本地实证，严守 301 需求状态计数零改动）
- [x] [docs/governance/FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md)（§§1–7 全量 `0/51` 决策项保持 `0%` 未签，与 Wave 1–4 同步）
- [x] [docs/governance/IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md)（回填 `EV-16` Batch 5.4 远端 CI Run `#48289696645` 9/9 PASS 与 `EV-17` Batch 5.4.1 本地预推实证）
- [x] [docs/governance/API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)（44×11 实码审计为 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**，叠加 Batch 5.4.1 `DENY`/脱敏/预言机/媒体票据证据与 `CreateTask` 全局主键 `409` 降级）
- [x] [docs/governance/RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)（同步 `GAP-RLS-01/02/04/06`、Test 11 `F-002`、隔离 PG16 `11/11 + 1/1 = 12/12 PASS` 演练、`evolution-pipeline.ts:3866-3946`、`background-runtime.ts` 67 处查询与 `GAP-RLS-03`）
- [x] [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)（`2026-12-09T11:33:23Z` 实时核验 `protected: false`、3 步前置落地次序、Option A/B Mode 1 与 Mode 2 加固）

**（c）保留的 Post-Batch-4 参考产物（2 份 — 未修改，不宣称为 Batch 5.4.1 同步文档）：**
- [x] `docs/governance/AGENT_CAPABILITY_UTILIZATION_AUDIT.md` & `docs/architecture/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（逐字节一致的 **Post-Batch-4 参考基线产物**，记录 Stage 0 → Batch 4 14 项能力复评；刻意未作改动并明确单列标注，不混入 Batch 5.4.1 同步文档计数）

### 3.2 技术探针、CI 与本地环境卫生
- [x] 修复 `model-probe.ts`（`OPC_MODEL_*` 优先 + `OPC_PROBE_ALLOW_LIVE_MODEL=1`）与 `coding-cli-probe.ts`（离线 Docker Codex 健康回退）并刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)（Batch 1 `d1de30e`，`EV-06`）。
- [x] 在全新临时隔离库完成 `OPC-OS-v4.0.0-draft` 13 份候选 SQL（`probe_order`）实探并量化 69/28/60 差异（Batch 4A，`EV-09`，`opc_dev` 零触碰）。
- [x] 完成离线只读 `opc-local/codex:0.172.0-linux-x64` `--help` / `exec --help` 参数盘点（Batch 4A，`EV-09`）。
- [x] 完成 `G02`/`H14` 6 表原型（`1/1`）与 129 表 `0011` RLS + `GAP-RLS-01/02/04/06` + 含 `0011` DR + 持久恢复交接 + `F-006` 默认函数 ACL 演练（`11/11`，合计 **`12/12 PASS`**）与显式 `FT-01`–`FT-09` 故障矩阵（`9/9 PASS`）（Batches 4–5.4.1，`EV-10`/`EV-11`/`EV-16`/`EV-17`）。
- [x] 完成 Batch 5.3.1（Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)）与 **Batch 5.4（`d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`，GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)，`app_id: 15368`，`2026-12-09T11:16:26Z–11:25:33Z`）8 Jobs / 9 Checks 远端 CI 9/9 PASS**（`core-governance-and-batch5` 20/187、`m1-to-m7-suites` 39/189、`ui-e2e` 20/20，`.github/workflows/ai-ux-live.yml` 零自动触发；`EV-15`/`EV-16`）；Batch 5.4.1 已将 `batch5-deny-audit-security.test.ts` 并入 CI shard 1 达到 **61/61** 集成测试全覆盖（全仓 **108** 自动化测试/规格文件）。
- [ ] 提交并推送 **Batch 5.4.1** 新提交至远端 `feat/v4-realignment-stage0-m0`，验证 GitHub Actions 再次取得 **9/9 Checks PASS**（含 21 文件 shard 1）。
- [ ] 管理员 `zcking2026-cpu` 按 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §2.2/§4/§5 + §7 完成 3 步前置落地、激活远端分支保护并跑通自动校验。
- [ ] 在获得 Founder `Q-04`/`Q-07` 授权后，对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期能力验证（`start`..`cleanup`）。
- [ ] 清理宿主机约 30+ 个历史已退出 `opc-local-*` Docker 容器，并评估 `opc_dev` `audit_logs`（`649,011` 行）高频轮询记账降噪方案（不破坏已落账不可变事实）。

### 3.3 Founder / Lead 签批动作（当前主干硬阻塞门 — 签批率 `0%`）
- [ ] Founder 按 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md) 与 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §9 严格无环波次（Wave 1 → Wave 3）逐项审签 M0→M1 准入必签范围（全量台账 `0/51`；Wave 1：`Q-13`/`Q-03`、7 份核心 M0/M1 ADR、`SEM-DEP-01..08`；Wave 2：§6 非 superuser/RLS 方案 A vs B 二选一、`ADR-0044`、`Q-07` → `SEM-DEP-09`、`Q-06`、4 个有限配额整数 `max_agents`/`max_requests`/`max_queued`/`max_wait_ms`、`MVP-05`/`06`；Wave 3：`Q-04`、`Q-10` → `MVP-04`、`Q-15` → `MVP-01..04`；注：M1 执行期范围 `Q-01/02/05/11`、其余 36 份 `ADR-REMAINING`、§7 Egress/Runtime 以及 M5–M15 `Q-L01..06` 与按 `M1-G10` 维持 fail-closed 的 §7 生产外发不阻塞 M0→M1 准入）。

---

## 4. 回退规则与退出条件（Rollback Rules & Exit Conditions）

### 4.1 强制回退规则（Rollback Rules）
1. **分支与代码回退**：所有对齐改造均在独立功能分支（`feat/v4-realignment-stage0-m0`）以小批量模块切片推进并接受 CrossVerify 独立审查（基线 `fix/core-reliability-remediation` @ `5b2df12` 与 `main` @ `3215462` 保持完整未触动）；任何引入安全退化或状态机破坏的切片必须整批次 `git revert`，严禁带病合入 `main`。
2. **数据库迁移回退纪律**：对既有数据库仅允许前向增量迁移（`0011_*.sql` 起）；**严禁**篡改已应用迁移文件的 SHA-256，**严禁**重放 v4.0 13 份独立脚本（已证实将丢失 60 张仓库独有表），**严禁**删除用户业务事实、`audit_log`、`usage_entry`、`external_effect` 或 `reconciliation` 不可变记录；正式切库如遇回退须严格遵循 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) §6.3（含 `opc_migrator` 同属主执行原子回滚与非特权前属主复权冒烟验证）；灾备恢复必须推进独立外部单调 `recovery_epoch`，严禁复活旧站点备份。
3. **能力与演化回退**：任何已提升工具、Skill 或灰度版本出现故障/越权，必须通过 `quarantineOrRevokeCapability` / 灰度回滚原子切换活跃指针，由 `reconcileCapabilityHeadToGateway`/`hydratePromotedToolsFromDb` 永久阻止已隔离版本复活，并沿 `asset_lineage_edge` 追踪受污染产物。
4. **紧急熔断**：出现预算失控、外部副作用异常或跨租户疑似越权时，立即触发 `StopCompany`（递增 `stop_epoch`，撤销活跃租约/审批/票据）或 `provider_continuity_plan` `SAFE_STOP`/`READ_ONLY`（含 `preflightAuthorizeAndCheckReceipt` 拦截外部 `embed()`、`waits.ts` 冻结 `WakeStep` 唤醒与 `AgentHarness` 清理未启动预留票据），所有未知外部状态强制滞留 `UNKNOWN` / `MANUAL_REVIEW` 待人工通过 `ReconcileFact` HTTP/CLI 核实，绝不自动盲重试。

### 4.2 明确退出与简化条件（Exit & Simplification Conditions）
1. **硬安全门禁否决退出**：M0–M4 任一阶段出现无法闭合的 P0 安全门禁（跨租户泄露、权限放大、`UNKNOWN` 双重发单、预算守恒破坏、演化防火墙穿透）时，**立即停止阶段晋升与新功能扩张**，转入止血修复或缩小产品范围。
2. **经济性不达标简化退出（`modules/32_MVP.md`）**：M3 受控 A/B/C + Frozen-C 实验若证明完整 OPC（C）在全成本（含模型、RAG、MCP、R&D、评估、运维与人工分钟）与质量上无法优于单 Agent（A）或固定多 Agent（B），**立即停止堆叠复杂自治模块并执行架构简化**。
3. **外部合规/供应商前提失效退出**：若无法获得合法商业数据源授权（`Q-15`）或无法证明隔离边界（`Q-07`），项目须严格限定在受控内部/离线验证范围，拒绝进入真实外部商业发布。
