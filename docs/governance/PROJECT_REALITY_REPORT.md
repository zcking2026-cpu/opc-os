# OPC OS 项目真实状态报告（Project Reality Report — Stage 0 + Batches 1–5.4）

> **M0 阶段收口总裁定（Executive Verdict — `NOT_CLOSED / DO NOT ENTER M1`）**
> 依据 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)，尽管 Batches 1–5.4 已完成全部可逆工程准备与远端 CI 9/9 绿灯基线（Batch 5.3.1 `ce8aee2806364df3a26457f7282701e06b8b9d23`，Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)），**M0 仍处于 `NOT_CLOSED`，严禁进入 M1 正式收口/执行阶段**——阻塞项严格位于：Founder 决策签批率为 **`0%`**（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全部 `0/51` 项未签，含 §6 方案 A/B 非特权 RLS 路径拍板解锁 `M1-G04`，且实库 `opc_dev` 仍 `0/129` 表启用 RLS；方案 A 须于 M1 加固阶段完成实库切库作为 M1 退出硬门禁，方案 B 须于 M1 剥离特权并在 M2/Prod 前完成 129 表 RLS）、外部活体与合规前置（`Q-04`/`Q-07`/`Q-10`/`Q-15`）、`ADR-0001..0044` 签批、以及远端 GitHub Branch Protection 未激活（截至 `2026-12-09` 全部 4 条远端分支 `protected: false`、[BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md)）。

> **权威性与非替代声明（Honesty & Non-Authority Rule）**
> 1. **`OPC-OS-v4.0.0-draft` 仍为草案候选基线（`draft/candidate`）**：尚未经人类签批或冻结；43 份 ADR（`ADR-0001`–`ADR-0043`）全部为 `Proposed`（0 份已批准），v4.0 44 入口权限矩阵尚缺 `ADR-0044`，设计包内 301 条需求与 432 行就绪矩阵均未签批。
> 2. **本文档不替代权威规范或运行时数据库**：本文档是 `d:\Project\OPC` 代码库、远端 CI 基线与本地探针在 **Stage 0 + Batches 1–5.4** 节点的客观事实快照，**不**替代 Constitution、已批准 ADR、规范单一权威文件（`TRACEABILITY_MATRIX.csv` / `STATE_MACHINE.yaml` / `OPENAPI.yaml` 等）或运行态 PostgreSQL 数据库事实。
> 3. **严格分层披露证据**：本文档与配套治理文件严格区分 6 级证据，绝不以低级别测试冒充高级别验证，亦不混淆一次性 PG16 演练库与真实 `opc_dev`/生产库，或混淆 Batch 5.3.1 远端 CI 与 Batch 5.4 本地提交前验证：
>    - `V0/V1_DESIGN_ONLY`：v4.0.0 设计包内部 Python 静态校验与内存参考模型单测（**非**运行态/安全证明）。
>    - `STATIC`：代码/SQL/测试清单静态审计、`tsc` 类型检查、前端产物构建。
>    - `UNIT_MOCK`：Vitest 纯领域/运行时/网关/控制台单测（使用 `MockModelProvider` / Mock `fetchFn` / 本地回环 HTTP）。
>    - `LOCAL_PG16_DOCKER`：基于本机或 CI 一次性 PostgreSQL 16.16 (`pgvector 0.8.7`) 与 Docker 沙盒的集成/E2E/UI-E2E/RLS 演练测试（零真实计费与外部生产供应商依赖）。
>    - `LIVE_PROVIDER_PROBE`：对本地 Magpie 代理（`http://127.0.0.1:3425/v1`）上 `codex/gpt-6.2-sol` 的实时单轮探针（`pnpm probe:phase0`）与手动触发的 opt-in Live Multimodal AI UX 探索（`Goals A–K`，默认 CI 零自动触发、零外调成本）。
>    - `REAL_PRODUCTION_BUSINESS`：真实外部客户、授权数据源、实库非 superuser + RLS 强隔离、外部对账与第三方安全审计（**当前仍为 0 / 未执行**）。

---

## 1. Git、远端 CI 与持久化基线（Repository, Remote CI & Database Baseline）

### 1.1 Git 仓库基线与 Stage 0 → Batch 5.4 提交链
| 维度 | 实测事实（`STATIC`） |
|---|---|
| **远端仓库 / 上游基线** | `https://github.com/zcking2026-cpu/opc-os`；上游基线分支 `fix/core-reliability-remediation` @ `5b2df12`（完整哈希 `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`）保持完整未修改 |
| **当前功能分支** | `feat/v4-realignment-stage0-m0`（从 `5b2df12` 切出） |
| **提交链（Stage 0 → Batch 5.4）** | `0b1313d`（Stage 0 治理基线）→ `d1de30e`（**Batch 1**：M0 探针、L5/L6、DB 父任务绑定、Manifest 守卫）→ `b886df6`（**Batch 2**：租户隔离 MCP/外部服务、DB 能力头回填、`CREATED` 审计、HR Blocker #7、`ReconcileFact` HTTP/CLI）→ `7bfcffc`（**Batch 3**：可选 `HttpEmbeddingProvider`、鉴权前置、双通道并发运行态与老化、`@opc/org` TTL、主动 UTC 扫描与 `P1`/`P2` 注意力、M7 `telemetryOnly` 写回、L5 `Skill` 作用域、完整 `CognitiveStrategyRecord`）→ `dacb5c0`（**Batch 4**：13-SQL 探针、离线 Codex 参数盘点、6 表 RLS 原型、`FT-01`–`FT-09` 显式矩阵）→ `90c6f3a`（**Batch 5**：CI 工作流、暂存 `0011` RLS 129 表 4/4、44-API `12/29/0/3` 9/9、双实例多租户公平性 34/34、`LocalExternalMcpConfigStore` 2PC 持久化与向量边界加固）→ `4abf589`（**Batch 5.1**：Linux Docker `--cap-drop=ALL` UID:GID 对齐，Run `#48055042577` 8/8 GREEN）→ `bf47f4d`/`7ad7671`（**Batch 5.2**：AI 浏览器 QA、WCAG 2.1 AA `8→0` critical/`59→0` serious 与 `ui-e2e` 入 CI）→ `2e3a8c2`（**Batch 5.3**：`UX-011` `GET /api/approvals/history`、Live AI UX `Goals A–G`、`.github/workflows/ai-ux-live.yml`）→ **`ce8aee2806364df3a26457f7282701e06b8b9d23`**（**Batch 5.3.1 远端 CI 绿灯基线**：GitHub Actions Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) **9/9 Checks PASS**，修复 `quota-queue.ts` RPM/TPM 滚动窗口竞态 9/9 PASS、`AgentHarness` `READ_ONLY`/`SAFE_STOP` 预占清理、8 项 UX 修复、`Goals H–K` + `reviewQaFindingsIndependently` 独立复核）→ **Batch 5.4 本地工作区**（Track A 44-API `14/27/0/3` 与安全收口 + `approval-history-api.test.ts` 接入 CI；Track B 暂存 `0011` 8/8 + 1/1 = 9/9；Track C `.github/BRANCH_PROTECTION.md`；Track D `M0_CLOSURE_REVIEW.md` 与全套治理同步；**尚未推送触发远端 CI**） |
| **远端分支保护实况（`2026-12-09`）** | 经 GitHub API 实查，远端全部 4 条分支当前均为 **`protected: false`、`rulesets: []`**（状态 **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**），可执行 Option A/B 配置见 [BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) |
| **主机与工具链** | Windows x64（`win32 10.0.26200`）、Node.js `v24.20.0`、pnpm `10.34.9`、Python `3.11.9`、Git `2.56.0.windows.4`、Docker `29.8.2` |

### 1.2 PostgreSQL 持久化、实库 vs 一次性库对比与暂存 `0011` RLS 就绪实测（`LOCAL_PG16_DOCKER`）
- **现有开发库 `opc_dev`（全程零修改）**：Docker 容器 `opc-postgres`（`pgvector/pgvector:pg16`，`127.0.0.1:54329->5432/tcp`，PG `16.16`，`pgcrypto 1.3`/`plpgsql 1.0`/`vector 0.8.7`）；`public.opc_schema_migrations` 应用 **`11`** 份迁移（`migrations/0000_phase0_meta.sql`–`0010_orchestration_clarification_replan.sql`）；Schema `opc` 下 **`129`** 张基础表（**499** 复合租户 FK）+ `1` 个序列；**`0/129` 表启用 RLS**，仅存超级用户 `opc`（`rolsuper=t, rolbypassrls=t`）；基线行数 `companies=1, principals=6, tasks=7, runs=18, steps=17, audit_logs=649,011`。
- **Batch 4A `G01` v4.0.0 13-SQL 临时库实探（`EV-09`）**：独立临时库按 `MIGRATION_SEQUENCE.yaml` 执行 13 份候选 SQL **13/13 PASS**（`97` 表、`97/97` RLS、`97` Policy、`104` Trigger），与仓库 `0000–0010`（129 表 / 0 RLS）对照为 **`69` 共享表 / `28` 仅 v4.0 表 / `60` 仅仓库既有表（M5–M7 与 Founder Desk）**——强力支撑 `FOUNDER_DECISIONS.md` §6 **方案 A**（严禁在既有库重放 v4.0 独立脚本）。
- **Batch 5 / 5.4 Track B 暂存 `0011` 129 表 RLS 候选演练（一次性 PG16 容器，非 `opc_dev`；`EV-16`）**：候选文件暂存于 `docs/migrations/0011_rls_candidate/`（`migrations/` 仍零未签批 `0011_*`，由 CI `founder_sec6_guard` 强制守卫），覆盖全部 **129/129 `opc.*` 表**、**499** 复合 FK、10 个 `SECURITY DEFINER` 发现函数、`ENABLE + FORCE RLS`、`NOSUPERUSER NOBYPASSRLS NOINHERIT` 角色契约、精确 GUC `app.company_id`、`F-006` owner-wide `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;` + 对称回滚、以及 `opc_recovery` 携 `0011` 的 DR 恢复演练 + 持久化 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` §3.2-E 所有权交接。一次性 PG16 实跑：`tests/integration/batch5-rls-migration-readiness.test.ts` **8/8 PASS** + `tests/integration/m0-rls-isolation-prototype.test.ts` **1/1 PASS** = **9/9 PASS**。
- **正式切换前剩余代码改造盘点（[RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)）**：静态审计确认 `opc_dev`/生产正式切换（Founder §6 签批后）仍需完成 4 入口租户上下文接线，涵盖 **`103` 处 `pool.query`/`queryable.query`、`35` 处 `withTransaction`、`1` 处新审计的原始 `pool.connect()` + 手动 `BEGIN` 调用点（`packages/evolution/src/evolution-pipeline.ts:3883-3963` `verifyPromotedToolHeadBeforeSandboxRun`）**，加上 `hydratePromotedToolsFromDb` `runtimePool` 分离（`app.ts:319-324`/`index.ts:839-844`）与跨租户公平扫描扇出（`background-runtime.ts:4184-4200, 4464-4594`）。

| 迁移文件 | 表数 | 核心范围与触发器特征 | Batch 5.4 现实状况 |
|---|---:|---|---|
| `0000_phase0_meta.sql` | 1 | `phase0_fact_canary`、`pgcrypto`/`vector`、`opc.protect_immutable_fact()` | 稳定（CI `migrations` 11/11 PASS） |
| `0001_m1_kernel.sql` | 35 | 公司守卫、主体/授权/Token、回执/审计/Outbox/Inbox、预算/预占/账本、Task/Step/Run/Lease/Wait/Checkpoint/Artifact、双层配额队列、ActionIntent/Approval/DispatchAttempt/ExternalEffect/Reconciliation | `opc.inbox_receipt` 仍为死表；实库仍 **0 RLS**（暂存 `0011` 129 表演练 9/9 已过，实库切换待 Founder §6）；因本文件不可变，`opc.task(id)`/`opc.step(id)` 维持全局主键（`F-003` `CreateTask` 显式跨租户重复 ID 由 `tasks.ts:1711,1724` 判重抛出 `409 CONFLICT_CAS`，未捕获 PG `23505` 无本地转换落入 `app.ts:252,286` 返回 `500`） |
| `0002_m2_org_and_hr.sql` | 13 | 组织树、服务契约、直连策略、目标/计划版本、LCA 路由、Agent 消息/邮箱/交接、消费者订阅、HR 蓝图/清单/实例绑定；`trg_principal_protect_quota` | Mailbox/Handoff TTL 已入 `tickHousekeeping`；Batch 5.4 完成 `#36 TransitionManifest` 与 `#37 TransitionIdentity` 实时 HTTP 鉴权闭环；`goal_version`/`project_membership` 仍为死表；LCA/HR 发起仍 HTTP-only |
| `0003_m3_memory_capability_evolution.sql` | 20 + 1 seq | 双时态记忆/冲突/撤销、血缘边、8 类能力注册表/评估/发布、执行经验、变更提案/SoD、A/B/C 实验 | `capability_head` 已实现启动回填/同步与 L5 `Skill` 加载；`asset_lineage_edge` 已接入 HR Blocker #7；Batch 5.4 补齐 Memory/Capability 跨租户 `404` 对齐；`evolution-pipeline.ts:3883-3963` 原始 `pool.connect()` 已登记待 §6 改造 |
| `0004_m4_business_ops_and_reliability.sql` | 19 | 商业项目/订单/承诺/5 态收入/对账、主动任务、Founder 注意力收件箱、备份/DR 演练 | `initiative_*` 主动 UTC 扫描与 `attention_item` `P1`/`P2` 收件箱已入运行态；Batch 5.4 验证携 `0011` 的 `opc_recovery` DR 演练（8/8 一次性库）；商业账本与 DR 仍手动 HTTP |
| `0005_m5_maturity_and_continuity.sql` | 8 | 运行窗口、SLO、复盘、技术债、资产退役、供应商连续性计划/演练/降级日志 | `provider_continuity_plan` 已在 `CommandBus`、`AgentHarness`（Batch 5.3.1 `READ_ONLY`/`SAFE_STOP` 预占清理）与 `WakeStep`（Batch 5.4 `waits.ts` 冻结）全链路生效；`fallbackModelGateway` 未接线 |
| `0006_m6_resource_optimization.sql` | 10 | 路由权重/校准、认知策略、推测执行、异构算力、蒸馏 | `cognitive_strategy_profile` 已完整贯通至运行态；其余 M6 表仍为条件 HTTP 孤岛 |
| `0007_m7_controlled_self_rd.sql` | 7 | 自诊断、系统变更提案、构建证明、发布决策、灰度状态/遥测、回滚日志 | 实时运行态已写回 `canary_telemetry_observation`（`telemetryOnly: true`，`FOR UPDATE` 推导流量） |
| `0008_tier1_tier2_hardening.sql` | 9 (+59 ALTER) | 实验执行、路由反馈、推测回执、算力终止证明、连续性探测声明与防篡改触发器 | 支撑 M5–M7 控制面加固，未替代 PG RLS |
| `0009_founder_threads_and_media.sql` | 5 | `conversation_thread`/`message`/`proposal_dispatch`/`media_attachment`/`media_storage_reservation` | 已与 `#resolveAuthorizedParentTaskId` 统一绑定，杜绝未授权父任务交付物/媒体读取 |
| `0010_orchestration_clarification_replan.sql` | 2 (+18 ALTER) | `clarification_request`、`step_execution_diagnostic` 与计划版本/角色能力字段 | 澄清请求已联动去重 `P1` 注意力收件箱；`replanTask` 直写 `opc.plan_version` 仍待 M2 对齐 `lca-router` |

---

## 2. 当前 8 Packages + 3 Apps 架构全景图（Batch 5.4）

### 2.1 分层现实映射（Wired Live vs. Disconnected / HTTP-Only vs. Missing / Founder-Blocked）

| 组件 | 真实运行在生产/实时链路中的能力（Wired Live） | 已实现但仍与实时执行链断开的能力（HTTP-Only） | 真实缺失或受 Founder 阻塞的能力（Missing / Blocked） |
|---|---|---|---|
| **`@opc/shared`** | Branded UUID、Zod 校验、BigInt `MicroUsd`、`OpcError`、RFC 8785 规范 JSON、命令摘要哈希、**Batch 5.4 公共脱敏模块 `packages/shared/src/redaction.ts`** | — | 无重大缺口 |
| **`@opc/domain`** | `COMMAND_SPECS` 权限/SoD/租期授权、核心状态机、预算守恒与配额公平队列 | M2 组织树 LCA、HR 蓝图/清单、M3–M7 域规则 | Manifest 仍缺 `allowedModels`/`memoryScopes`/`executionTiers`；缺跨任务 Goal/Objective 域模型 |
| **`@opc/kernel`** | `CommandBus`（**Batch 5.4 单一来源回滚后 `DENY` 审计 `executeWithDeniedAudit`**、Batch 5.3.1 `isReservationCleanup` 允许 `READ_ONLY`/`SAFE_STOP` 预占清理、`preflightAuthorizeAndCheckReceipt`、外部 DR 纪元锚）、Task/Step/Run/Lease/Wait（**Batch 5.4 `waits.ts` `WakeStep` 遵守连续性冻结**）/Checkpoint、Budget、**Batch 5.3.1 `quota-queue.ts`/`guard.ts` 锁后 `clock_timestamp()` RPM/TPM 滚动窗口守恒**、Stop/Rearm、Clarification/Replan、**`ReconcileFact`（Batch 5.4 `404` 对齐与脱敏）**、**Batch 5.4 `VerifyStep` 基础鉴权前置** | `grantPermission`/`createPrincipal`、`openEnvelope`/`delegateEnvelope`/`listEnvelopes`、`registerProviderAccount`/`addProviderLimitRule`、`getCommandResult` 仍缺 HTTP 路由 | 实库零 PG RLS 与 `SET LOCAL app.company_id`（暂存 `0011` 129 表演练 9/9 已过，实库切换待 Founder §6）；`RearmCompany` 独立审批 SoD 差额；`CreateTask` `F-003` 全局 PK 残余 `409`；`opc.inbox_receipt` 仍死表；缺独立后台租约过期收割器 |
| **`@opc/org`** | `expireDueMailboxMessages` 与 `expireDueHandoffs` 已接入 `tickHousekeeping`；HR 退役 Blocker #7 实查 `opc.asset_lineage_edge`；**Batch 5.4 `#36 TransitionManifest` 与 `#37 TransitionIdentity` 实时 HTTP 全链路闭环 + HR 跨租户 `404` 对齐** | 其余 `org-tree.ts`、`lca-router.ts`、`mailbox-handoff.ts`、`hr-compiler.ts`（含 9 个无运行态调用函数）仍挂在 `org-routes.ts`/`cli.ts` | HR `TRIAL` Agent 仍创建为 `CREATED, active=false` 且 0 授权（运行态未消费 `trial_envelope_id`）；`replanTask` 仍绕过 `lca-router` |
| **`@opc/evolution`** | 双时态记忆/Hybrid RAG、Execution RAG、权威 DB 能力头启动回填/对账、L5 活跃 `Skill` 加载、完整 `CognitiveStrategyRecord`、M7 `telemetryOnly: true` 灰度遥测写回、**Batch 5.4 Memory/Capability 跨租户 `404` 对齐** | M3 变更提案/A/B/C 实验、M6 权重校准/推测执行/异构算力/蒸馏、M7 自诊断/暂存 CI | 其余 6/8 `CAPABILITY_KINDS` 未执行；零自动摩擦/诊断触发；`evolution-pipeline.ts:3883-3963` 原始 `pool.connect()` 待 §6 RLS 改造；无活体 Codex 编码适配器（`Q-04`/`Q-07` Founder-Blocked） |
| **`@opc/operations`** | `FileExternalEpochAnchor`、轮转游标主动 UTC 任务扫描（`scanProactiveUtcSlot`）、去重 `P1`/`P2` Founder Attention 收件箱（`enqueueAttentionItem`） | 商业项目/5 态收入/对账、M5 成熟度/SLO/技术债/退役、离线重放/DR 备份与演练（含 Batch 5.4 `opc_recovery` 携 `0011` 演练）、连续性演练 | 缺跨任务持久 Goal/KPI 实体；`bindInitiativeTask` 仅建 0 步 `DRAFT` 任务；跨机外部锚与实测 RTO/RPO 待 M4/Prod |
| **`@opc/gateway`** | `HttpModelGateway`、`ModelCatalog`、租户隔离 `ManagedMcpGateway`、租户隔离 `ExternalMcpManager` + **Batch 5C `LocalExternalMcpConfigStore`（2PC 持久化 + 重连与凭据脱敏）**、**可选 `HttpEmbeddingProvider`（Batch 5C 字节/维度边界加固 15/15）**、`DockerSandboxRunner`（**Batch 5.1 Linux `--cap-drop=ALL` UID:GID 对齐**）、`LocalArtifactStore`、`WebhookNotificationAdapter`、修复后的 M0 探针 | `SandboxedCodingRuntimeAdapter` 仍仅传入 `evolution-routes`/`self-rd-routes`（默认硬编码脚本）；`probes/*` 仅脚本/测试调用 | **生产 `ExternalActionAdapterPort` 故意保持未接线（Founder-Blocked §7）**；`LocalExternalMcpConfigStore` 采用单机本地 PID 锁文件（非多机 PG 协同）；活体 `opc-local/codex` 生命周期仍 `unknown`（`Q-04`） |
| **`@opc/runtime`** | `AgentHarness`（L5/L6 抗裁剪、实时 DB Manifest/授权/租约守卫、`supportsReasoningEffort`、LoopDetector、检查点、**Batch 5.3.1 `#cancelUnstartedReservedTicket`（`packages/runtime/src/harness.ts:1528`）在 `READ_ONLY`/`SAFE_STOP` 下自动清理未启动预占**）、`assembleEightLayerContext`、`selectStaticExecutionProfile` | — | `ModelDecisionSchema` 仍仅 4/16 动作；生产因无 `actionAdapter` 维持 `blockUnconfiguredOutboundDispatch: true` |
| **`apps/server`** | 认证中间件、Founder Desk 与多模态 Threads、解耦双通道 `OpcServerBackgroundRuntime` + **Batch 5E 双实例多租户公平性（34/34）**、`ReconcileFact` HTTP 入口、**Batch 5.3 `GET /api/approvals/history`（`approval-history-api.test.ts` 5/5 已入 CI）**、**Batch 5.4 SSE `formatSseFrame` 脱敏与实时撤销断流、7 处 `routes.ts`（`TRANSITION_TASK_BODY_SCHEMA` 保持 strip）+ 11 处顶层 `org-routes.ts`（8 Body 含嵌套 `dependencies` 子项 + 3 Query = 12 `.strict()` 调用）Zod Schema、`POST /api/tasks` 基础鉴权前置**、对齐向量接线、M1–M7 Ops 路由、SPA 托管 | `fallbackModelGateway`、`continuityDeps`、`experimentArmRunner`/`Evaluator`、`speculative*`、`canaryModelGateway` 仍为仅测试注入 | 44 入口审计仍有 `27 PARTIAL` + `3 NOT_STARTED`（`CreateSession`/`TransitionSession`/`CloseEnvelope`），缺 `OPENAPI.yaml` 与 `ADR-0044` |
| **`apps/cli`** | `opc` CLI（Bootstrap、配额、任务、Stop/Rearm、Org/HR、M3–M7、`opc action list-reconcilable` / `opc action reconcile`） | 覆盖主要控制面与对账运维 | 仍缺预算信封、供应商账号/限流、主体/授权管理 CLI |
| **`apps/console`** | **`dist/assets/index-BCo-rusc.js`**（User Workspace + 8 大类 AI Operations，Light/Dark 主题，`verify:console` **4/35 PASS**，**Batches 5.2–5.3.1 8 项 UX 修复**：`UX-011` 真实审批历史、窄屏跨空间导航抽屉、4 项破坏性操作确认弹窗、WCAG 2.1 A/AA `0 critical / 0 serious`、**确定性 `ui-e2e` 20/20 PASS** + opt-in Live Multimodal AI UX 探索 `Goals A–K` 与独立复核 `reviewQaFindingsIndependently` `scripts/ai-browser-qa.ts:4444`） | Ops 8 大类页面直接映射后端 M2–M7 控制面 | 尚未接入 `POST /api/actions/:id/reconcile` 控制台按钮与 Run Fork 干预 |

---

## 3. 真实运行与验证证据汇总（按证据级别严格分离）

完整命令、远端 CI Run 与 CrossVerify 审计 ID 台账见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md)。

| 证据级别 | 证据编号 | 实测结果摘要 | 严禁越级声明边界 |
|---|---|---|---|
| **`V0/V1_DESIGN_ONLY`** | `EV-01` | `OPC-OS-v4.0.0-draft`（494 文件）在 `PYTHONUTF8=1` 下通过 preflight（493 哈希、245 活动 MD / 2,349 相对链接）及 **303/303** Python 参考单测。 | **0 项 V2–V5** 真实运行态证明；432 行矩阵全 `UNVERIFIED`。 |
| **`STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER`（远端 CI 基线）** | `EV-12`, `EV-13`, `EV-14`, **`EV-15`** | 全仓追踪自动化测试增至 **`105` 个文件**（**`102` `.test.ts`**：`29` `packages/*/test`、`6` `tests/unit`、`60` `tests/integration`、`7` `tests/e2e`；+ **`3` `.spec.ts`** 浏览器测试；`60/60` 集成测试文件覆盖于 CI）。**Batch 5.3.1 远端 CI 基线 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 Checks PASS**（`typecheck` 40s、`console` 29s 4/35 `index-BCo-rusc.js`、`unit` 27s 35/474、`migrations` 30s 11/11 129 表 499 FK `founder_sec6_guard=0`、`docker-sandbox` 27s、`pg-integration core-governance-and-batch5` 431s 19/175、`pg-integration m1-to-m7-suites` 428s 39/189 含 `m1-budget-and-quota` 9/9 PASS、`e2e` 114s、`ui-e2e` 268s 20/20 WCAG 2.1 AA；`.github/workflows/ai-ux-live.yml` 零自动触发）。 | 默认 CI 全部使用 `MockModelProvider`/Mock `fetchFn` 与一次性 PG16 容器（**`0` 默认 CI 活体模型 E2E**）；Batch 5.3.1 远端 CI **不等于** Batch 5.4 推送后的远端 CI 实跑。 |
| **`LOCAL_PG16_DOCKER`（Batch 5.4 本地提交前实测）** | **`EV-16`** *(叠加 `EV-02`/`04`/`09`/`11`)* | **Track A**：`batch5-api-auth-matrix.test.ts` **12/12 PASS**（含 Test 7 CI 矩阵锁步与 Test 12 回归）、44-API **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**、12 套集成套件 73/73 PASS、`approval-history-api.test.ts` 5/5 并入 CI（`core-governance-and-batch5` 19 → **20** 文件）。**Track B**：暂存 `0011` 129 表 RLS + `F-006` + 回滚 + `opc_recovery` DR 演练 **`8/8 + 1/1 = 9/9 PASS`**（一次性 PG16 容器）。**Track C**：实查远端 4 分支 `protected: false`。 | 全部属本地提交前一次性 PG16 实测；`opc_dev` 仍 `0/129` RLS（待 Founder §6）；Batch 5.4 尚未推送运行远端 CI；远端 Branch Protection 仍 `NOT_ACTIVE`。 |
| **`LIVE_PROVIDER_PROBE`** | `EV-03`, `EV-06`, `EV-14`, `EV-15` | `pnpm probe:phase0`（`OPC_PROBE_ALLOW_LIVE_MODEL=1`）对本机 Magpie `codex/gpt-6.2-sol` 实时 PASS 并刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)；Batch 5.3 / 5.3.1 手动触发 Live Multimodal AI UX 探索（`Goals A–K`）+ `reviewQaFindingsIndependently`（`scripts/ai-browser-qa.ts:4444`，23 候选项 → 0 自动采纳 / 23 `Needs Human Review`，SHA-256 + MCP `callId`/`snapshotId` 绑定）。 | 仅开发代理与手动 opt-in 探索（默认 CI 零成本、零触发）；非生产供应商计费、SLA 或长期稳定性证明。 |
| **`REAL_PRODUCTION_BUSINESS`** | *(无)* | **0 项已执行**。 | 无真实客户、无授权数据爬取（`Q-15`）、无真实外部计费对账、无生产跨机 RTO/RPO 实测、无第三方安全审计。 |

---

## 4. 环境限制与硬约束清单（Batch 5.4 更新）

1. **真实库仍为超级用户与零 RLS（暂存 `0011` 演练 9/9 已过，实库切换严格等待 Founder §6）**：`opc_dev` 仍仅有 `opc`（`rolsuper=t, rolbypassrls=t`），129/129 张表未开启 RLS；正式切换须经 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 签批并完成 `103 pool.query` + `35 withTransaction` + `1` 原始 `pool.connect()`（`packages/evolution/src/evolution-pipeline.ts:3883-3963`）+ `runtimePool` 分离 + 公平扇出改造。
2. **远端 GitHub Branch Protection 尚未激活**：截至 `2026-12-09` 实查全部 4 条远端分支 `protected: false`、`rulesets: []`；须由具备仓库管理员权限的人员执行 [BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) Option A 或 Option B。
3. **开发环境脏数据与容器残留**：`opc_dev` `audit_logs` 仍累积 `649,011` 行，宿主机仍残留 ~30+ 已退出 `opc-local-*` 容器，待例行运维清理。
4. **Codex 镜像已完成离线健康与参数盘点，活体执行仍阻塞**：离线 `--network=none --read-only` 已验证 `codex-cli 0.172.0` 健康与参数，但全仓无活体执行适配，生命周期 `start`..`cleanup` 仍严格保持 `unknown`（待 `Q-04`/`Q-07`）。
5. **外部 MCP 配置已支持 2PC 本地持久化，但限于单机本地 PID 锁**：Batch 5C `LocalExternalMcpConfigStore` 已闭合跨重启持久化与凭据脱敏，多机水平扩展仍需后续迁移至 PG 分布式存储。
6. **生产外发动作与神经向量供应商保持 fail-closed**：`index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`（待 Founder §7）；生产神经向量模型需运维配置 `OPC_EMBEDDING_PROVIDER=http` 及 Founder 批复 `Q-09`。

---

## 5. 顶级结构性风险（Mitigated vs. Remaining Open）

### 5.1 Batches 1–5.4 已止血与收敛的工程风险
- **已止血/收敛**：全局非租户 MCP 网关与重启失忆（Batch 2 + Batch 5C 2PC 持久化）、Manifest 执行期绕过与 `CREATED` 审计（Batches 1–2）、Context L8 悬崖清空与 `inheritedDeliverables` 丢失（Batch 1）、`ReconcileFact` HTTP/CLI 与 `404`/脱敏（Batches 2 & 5.4）、单线程 Tick 阻塞与多实例公平性（Batch 3 + Batch 5E 34/34）、RPM/TPM 滚动窗口竞态与 `READ_ONLY`/`SAFE_STOP` 预占清理（Batch 5.3.1）、`WakeStep` 连续性冻结与 SSE 实时撤销/脱敏与单一来源 `executeWithDeniedAudit`（Batch 5.4）、44-API 实测基线 `14/27/0/3`（Batches 5D & 5.4）、`Skill` 误报与 L5 加载（Batches 2–3）、M7 `telemetryOnly` 写回（Batch 3）、向量统一接线与边界加固（Batches 3 & 5C）、Linux Docker `--cap-drop=ALL` UID:GID 对齐与 CI 9/9 绿灯（Batches 5.1–5.3.1）、Console `UX-011` / WCAG 2.1 AA / `ui-e2e` 20/20（Batches 5.2–5.4）。

### 5.2 仍开放 / 阻塞 M0 收口与 M1 准入的顶级结构性风险
| 优先级 | 剩余风险标题 | 关联缺口 / 决策 | 业务与安全后果 |
|---|---|---|---|
| **P0** | **Founder 决策签批率为 `0%`（§§1–7 全部 `0/51` 未签：`ADR-0001..0043` 零批准、缺 `ADR-0044`、9 项 `SEM-DEP` 未签、§6 方案 A/B 及配额/阈值/数据源权利未定）** | `CONF-V4-04`, `GAP-CODE-09`, [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 | 未获书面签批前，**M0 不可关闭、严禁进入 M1**，亦不可宣告权威契约冻结。 |
| **P0** | **PostgreSQL 非特权角色 + 强制 RLS 路径未获 §6 签批且实库未切换（`opc_dev` 仍 `0/129` RLS）** | `GAP-CODE-01`, [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md), §6 | 暂存 `0011` 演练 9/9 仅覆盖一次性 PG16；§6 未签前 `M1-G04` 严格 `BLOCKED`；签批方案 A 后于 M1 加固阶段完成 4 入口（含 `evolution-pipeline.ts:3883-3963`）切库作为 M1 退出硬门禁，签批方案 B 后于 M1 剥离特权并在 M2/Prod 前强制完成 129 表 RLS。 |
| **P0** | **远端 GitHub Branch Protection 未激活（`protected: false`）** | Track C, [BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) | 9 项必过 CI 检查尚未在远端受保护分支强制门禁，存在绕过 CI 直接合入或强推风险。 |
| **P0** | **44-API 矩阵尚余 `27 PARTIAL` + `3 NOT_STARTED` + `F-003` 全局 PK 残余 `409 CONFLICT_CAS` + 生产 `actionAdapter` / `Q-07` 未签批** | `GAP-CODE-02`, `GAP-CODE-09`, [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md), `Q-07`, §7 | `CreateSession`/`TransitionSession`/`CloseEnvelope` 尚未建设，`RearmCompany` 独立审批差额未收口，`CreateTask` 显式重复 ID 由 `tasks.ts:1711,1724` 抛出 `409 CONFLICT_CAS`（未捕获 PG `23505` 返回 `500`）；外发副作用与强沙盒逃逸边界待签批。 |
| **P1** | **M2 `@opc/org` 协作/HR `TRIAL`、M3 活体 Codex（`Q-04`）、M4 跨任务 Goal/KPI 与多机 MCP 锁** | `GAP-CODE-03/04/06/10/11` | 跨组织 LCA 路由/交接与 HR 自动试用尚未驱动运行态；M3/M7 编码仍为示例脚本；`LocalExternalMcpConfigStore` 为单机 PID 锁；无跨任务 Goal/KPI；`REAL_PRODUCTION_BUSINESS = 0`。 |

---

## 6. 已有可靠资产声明与 M0 收口结论（Reuse-First 基石）

Batches 1–5.4 实践证实以下资产可作为后续 M0 关门签批后 M1–M4 收敛的稳固基石（严禁推倒重写）：
1. **`@opc/kernel` 确定性事务内核**：`CommandBus` 根锁、单一来源 `executeWithDeniedAudit`、`isReservationCleanup`、`preflightAuthorizeAndCheckReceipt`、外部 DR 纪元锚、幂等回执/审计/Outbox、租约/围栏、Wait Anchor（含连续性冻结）、BigInt 预算守恒、锁后 `clock_timestamp()` RPM/TPM 滚动窗口守恒、Stop/Rearm、SoD 与 `ReconcileFact` HTTP/CLI。
2. **租户隔离网关、持久化 MCP 与多实例公平运行态**：`ManagedMcpGateway`/`ExternalMcpManager` 租户分域 + `LocalExternalMcpConfigStore` 2PC 持久化、DB 能力头回填/对账、L5/L6 抗裁剪上下文、`OpcServerBackgroundRuntime` 双通道并发池 + 双实例多租户公平调度（34/34）、以及已接线的 `@opc/org` TTL / `@opc/operations` 主动与注意力 / M7 遥测闭环。
3. **CI 绿灯门禁与 Console 可访问性基线**：`apps/console`（`index-BCo-rusc.js`、`verify:console` 4/35、`ui-e2e` 20/20 WCAG 2.1 AA、`UX-011` `GET /api/approvals/history` 5/5）、暂存 `0011` 129 表 RLS 演练资产（9/9）、44-API Test 7 锁步基线（12/12）与 Batch 5.3.1 远端 CI Run `#48250600611`（9/9 PASS）。

**最终结论：** 工程准备已高度就绪，但受制于 Founder 决策未签批（`0%` / `0/51`，含 §6 方案 A/B RLS 路径）、外部探针/权利未授权、缺 `ADR-0044` 及远端 Branch Protection 未激活，**M0 当前结论为 `NOT_CLOSED`——`DO NOT ENTER M1`**（详见 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)）。
