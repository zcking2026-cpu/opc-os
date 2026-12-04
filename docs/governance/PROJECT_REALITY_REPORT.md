# OPC OS 项目真实状态报告（Project Reality Report — Stage 0 + Batches 1–4）

> **权威性与非替代声明（Honesty & Non-Authority Rule）**
> 1. **`OPC-OS-v4.0.0-draft` 仍为草案候选基线（`draft/candidate`）**：尚未经人类签批或冻结；43 份 ADR（`ADR-0001`–`ADR-0043`）全部为 `Proposed`（0 份已批准），v4.0 44 入口权限矩阵尚缺 `ADR-0044`，设计包内 301 条需求与 432 行就绪矩阵均未签批。
> 2. **本文档不替代权威规范或运行时数据库**：本文档是 `d:\Project\OPC` 代码库与本地探针在 **Stage 0 + Batches 1–4** 节点的客观事实快照，**不**替代 Constitution、已批准 ADR、规范单一权威文件（`TRACEABILITY_MATRIX.csv` / `STATE_MACHINE.yaml` / `OPENAPI.yaml` 等）或运行态 PostgreSQL 数据库事实。
> 3. **严格分层披露证据**：本文档与配套治理文件严格区分 6 级证据，绝不以低级别测试冒充高级别验证：
>    - `V0/V1_DESIGN_ONLY`：v4.0.0 设计包内部 Python 静态校验与内存参考模型单测（**非**运行态/安全证明）。
>    - `STATIC`：代码/SQL/测试清单静态审计、`tsc` 类型检查、前端产物构建。
>    - `UNIT_MOCK`：Vitest 纯领域/运行时/网关/控制台单测（使用 `MockModelProvider` / Mock `fetchFn` / 本地回环 HTTP）。
>    - `LOCAL_PG16_DOCKER`：基于本机 PostgreSQL 16.16 (`pgvector 0.8.7`) 与本机 Docker `29.8.2` 沙盒的集成/E2E/探针测试（零真实计费与外部供应商依赖）。
>    - `LIVE_PROVIDER_PROBE`：对本地 Magpie 代理（`http://127.0.0.1:3425/v1`）上 `codex/gpt-6.2-sol` 的实时单轮探针与 `pnpm probe:phase0`（非生产供应商、非自动化持续回归）。
>    - `REAL_PRODUCTION_BUSINESS`：真实外部客户、授权数据源、实库非 superuser + RLS 强隔离、外部对账与第三方安全审计（**当前仍为 0 / 未执行**）。

---

## 1. Git 与持久化基线（Repository & Database Baseline）

### 1.1 Git 仓库基线与 Batches 1–4 提交链
| 维度 | 实测事实（`STATIC`） |
|---|---|
| **工作区路径** | `d:\Project\OPC` |
| **上游基线分支（未触动）** | `fix/core-reliability-remediation` @ `5b2df12`（完整哈希 `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`），保持完整未修改 |
| **当前功能分支** | `feat/v4-realignment-stage0-m0`（从 `5b2df12` 切出） |
| **提交链（Stage 0 + Batches 1–4）** | `0b1313d`（Stage 0 治理与审计基线）→ `d1de30e`（**Batch 1**：M0 探针、L5/L6、DB 父任务绑定、Manifest 工具守卫）→ `b886df6`（**Batch 2**：租户隔离 MCP/外部服务、DB 能力头回填、`CREATED` 审计、HR Blocker #7、`ReconcileFact` HTTP/CLI）→ `7bfcffc`（**Batch 3**：可选 `HttpEmbeddingProvider`、鉴权前置、双通道并发运行态与老化、`@opc/org` TTL、主动 UTC 扫描与 `P1`/`P2` 注意力、M7 `telemetryOnly` 写回、L5 `Skill` 作用域、完整 `CognitiveStrategyRecord`）→ **Batch 4**（当前工作区：13-SQL 探针、离线 Codex 参数盘点、6 表 RLS 隔离原型、`FT-01`–`FT-09` 显式矩阵与治理文档同步） |
| **关键历史参考分支** | `main` @ `3215462`、`fix/tier1-tier2-crossverify-remediation` @ `126f580`、`feat/magpie-codex-models` @ `70fb634`、`archive/python-v1.3.2` @ `f83e2b8` |
| **主机与工具链** | Windows x64（`win32 10.0.26200`）、Node.js `v24.20.0`、pnpm `10.34.9`、Python `3.11.9`、Git `2.56.0.windows.4`、Docker `29.8.2` |

### 1.2 PostgreSQL 持久化、v4.0 13-SQL 探针与隔离 RLS 原型（`LOCAL_PG16_DOCKER` 实测）
- **现有开发库 `opc_dev`（全程零修改）**：Docker 容器 `opc-postgres`（`pgvector/pgvector:pg16`，`127.0.0.1:54329->5432/tcp`，PG `16.16`，`pgcrypto 1.3`/`plpgsql 1.0`/`vector 0.8.7`）；`public.opc_schema_migrations` 应用 **`11`** 份迁移（`migrations/0000_phase0_meta.sql`–`0010_orchestration_clarification_replan.sql`）；Schema `opc` 下 **`129`** 张基础表 + `1` 个序列；**`0/129` 表启用 RLS**，仅存超级用户 `opc`（`rolsuper=t, rolbypassrls=t`）；基线行数 `companies=1, principals=6, tasks=7, runs=18, steps=17, audit_logs=649,011`。
- **Batch 4A `G01` v4.0.0 13-SQL 临时库实探（`EV-09`）**：在独立临时库 `opc_v4_probe_9b8327c9`（`finally` 删除，`opc_dev` 零触碰）按 `MIGRATION_SEQUENCE.yaml` `probe_order`（`001..007 → 013 → 010 → 012 → 008 → 011 → 009`）执行全部 13 份候选 SQL：**13/13 PASS**，创建 **`97`** 张基表、**`97/97` RLS 启用**、**`97`** 条 Policy、**`104`** 个 Trigger。与当前仓库 `0000–0010`（129 表 / 0 RLS）精确对照：
  - **`69` 张共享表**；
  - **`28` 张仅 v4.0.0 表**（`agent_context_snapshot`, `agent_instance`, `agent_session`, `audit_record`, `bootstrap_receipt`, `capability_profile_revision`, `company_settings_head/revision`, `event_delivery/projection/stream`, `execution_manifest`, `goal_decision/head/identity/revision`, `harness_attempt/control/progress`, `inbox`, `lease_resource`, `outbox`, `plan_revision`, `profile_certification/head`, `provider_account_identity`, `provider_limit_use`, `resource_pool`）；
  - **`60` 张仅当前仓库存在表**（M5–M7 与 Founder Desk 表）。
  - **结论**：强力支撑 `FOUNDER_DECISIONS.md` §6 **方案 A**（基于现有 `0000–0010` 以增量迁移 `0011_*` 推进非特权角色 + RLS，严禁在现有库重放 v4.0 独立脚本以免破坏 60 张既有表）。
- **Batch 4B `G02`/`H14` 非特权 + 强制 RLS 隔离原型（`EV-10`）**：`tests/integration/m0-rls-isolation-prototype.test.ts`（**1/1 PASS**，基于 `withIsolatedTestDb`，零残留集群角色，`opc_dev`/`migrations/` 零修改）验证临时 `NOSUPERUSER NOBYPASSRLS` 角色 + 6 核心表（`task`/`step`/`envelope`/`action_intent`/`approval`/`audit_log`）`ENABLE + FORCE RLS` + 事务级 `set_config('app.company_id', ..., true)` 在连接池复用下严格 fail-closed 并阻断跨租户读写（`42501`）。

| 迁移文件 | 表数 | 核心范围与触发器特征 | Post-Batch-4 现实状况 |
|---|---:|---|---|
| `0000_phase0_meta.sql` | 1 | `phase0_fact_canary`、`pgcrypto`/`vector`、`opc.protect_immutable_fact()` | 稳定 |
| `0001_m1_kernel.sql` | 35 | 公司守卫、主体/授权/Token、回执/审计/Outbox/Inbox、预算/预占/账本、Task/Step/Run/Lease/Wait/Checkpoint/Artifact、双层配额队列、ActionIntent/Approval/DispatchAttempt/ExternalEffect/Reconciliation | `opc.inbox_receipt` 仍为死表；实库仍 **0 RLS**（隔离原型已过，实库切换待 Founder §6） |
| `0002_m2_org_and_hr.sql` | 13 | 组织树、服务契约、直连策略、目标/计划版本、LCA 路由、Agent 消息/邮箱/交接、消费者订阅、HR 蓝图/清单/实例绑定；`trg_principal_protect_quota` | Mailbox/Handoff TTL 已入 `tickHousekeeping`；`goal_version`/`project_membership` 仍为死表；LCA/HR 仍 HTTP-only |
| `0003_m3_memory_capability_evolution.sql` | 20 + 1 seq | 双时态记忆/冲突/撤销、血缘边、8 类能力注册表/评估/发布、执行经验、变更提案/SoD、A/B/C 实验 | `capability_head` 已实现启动回填/同步与 L5 `Skill` 加载；`asset_lineage_edge` 已接入 HR Blocker #7 |
| `0004_m4_business_ops_and_reliability.sql` | 19 | 商业项目/订单/承诺/5 态收入/对账、主动任务、Founder 注意力收件箱、备份/DR 演练 | `initiative_*` 主动 UTC 扫描与 `attention_item` `P1`/`P2` 收件箱已入运行态；商业账本与 DR 仍手动 HTTP |
| `0005_m5_maturity_and_continuity.sql` | 8 | 运行窗口、SLO、复盘、技术债、资产退役、供应商连续性计划/演练/降级日志 | `provider_continuity_plan` 已在 `CommandBus` 含 `preflightAuthorizeAndCheckReceipt` 生效；`fallbackModelGateway` 未接线 |
| `0006_m6_resource_optimization.sql` | 10 | 路由权重/校准、认知策略、推测执行、异构算力、蒸馏 | `cognitive_strategy_profile` 已完整贯通至运行态；其余 M6 表仍为条件 HTTP 孤岛 |
| `0007_m7_controlled_self_rd.sql` | 7 | 自诊断、系统变更提案、构建证明、发布决策、灰度状态/遥测、回滚日志 | 实时运行态已写回 `canary_telemetry_observation`（`telemetryOnly: true`，`FOR UPDATE` 推导流量） |
| `0008_tier1_tier2_hardening.sql` | 9 (+59 ALTER) | 实验执行、路由反馈、推测回执、算力终止证明、连续性探测声明与防篡改触发器 | 支撑 M5–M7 控制面加固，未替代 PG RLS |
| `0009_founder_threads_and_media.sql` | 5 | `conversation_thread`/`message`/`proposal_dispatch`/`media_attachment`/`media_storage_reservation` | 已与 `#resolveAuthorizedParentTaskId` 统一绑定，杜绝未授权父任务交付物/媒体读取 |
| `0010_orchestration_clarification_replan.sql` | 2 (+18 ALTER) | `clarification_request`、`step_execution_diagnostic` 与计划版本/角色能力字段 | 澄清请求已联动去重 `P1` 注意力收件箱；`replanTask` 直写 `opc.plan_version` 仍待 M2 对齐 `lca-router` |

---

## 2. 当前 8 Packages + 3 Apps 架构全景图（Post-Batch-4）

### 2.1 分层现实映射（Wired Live vs. Disconnected / HTTP-Only vs. Missing / Founder-Blocked）

| 组件 | 真实运行在生产/实时链路中的能力（Wired Live） | 已实现但仍与实时执行链断开的能力（HTTP-Only） | 真实缺失或受 Founder 阻塞的能力（Missing / Blocked） |
|---|---|---|---|
| **`@opc/shared`** | Branded UUID、Zod 校验、BigInt `MicroUsd`、`OpcError`、RFC 8785 规范 JSON 与命令摘要哈希 | — | 无重大缺口 |
| **`@opc/domain`** | `COMMAND_SPECS` 权限/SoD/租期授权、核心状态机、预算守恒与配额公平队列 | M2 组织树 LCA、HR 蓝图/清单、M3–M7 域规则 | Manifest 仍缺 `allowedModels`/`memoryScopes`/`executionTiers`；缺跨任务 Goal/Objective 域模型 |
| **`@opc/kernel`** | `CommandBus`（含 `preflightAuthorizeAndCheckReceipt` 外调前鉴权/幂等/连续性守卫、`CREATED` 拦截与回滚后 `DENY` 审计、外部 DR 纪元锚、不可变审计/Outbox）、Task/Step/Run/Lease/Wait/Checkpoint、Budget、双层配额队列、Stop/Rearm、Clarification/Replan、**`ReconcileFact`（已接 HTTP/CLI）** | `grantPermission`/`createPrincipal`、`openEnvelope`/`delegateEnvelope`/`listEnvelopes`、`registerProviderAccount`/`addProviderLimitRule`、`getCommandResult` 仍缺 HTTP 路由 | 实库零 PG RLS 与 `SET LOCAL app.company_id`（隔离原型已过，实库切换待 Founder §6）；`opc.inbox_receipt` 仍死表；缺独立后台租约过期收割器 |
| **`@opc/org`** | **`expireDueMailboxMessages` 与 `expireDueHandoffs` 已接入 `tickHousekeeping`**；HR 退役 Blocker #7 已实查 `opc.asset_lineage_edge` | 其余 `org-tree.ts`、`lca-router.ts`、`mailbox-handoff.ts`、`hr-compiler.ts`（含 9 个无运行态调用函数）仍挂在 `org-routes.ts`/`cli.ts` | HR `TRIAL` Agent 仍创建为 `CREATED, active=false` 且 0 授权（运行态未消费 `trial_envelope_id`）；`replanTask` 仍绕过 `lca-router` |
| **`@opc/evolution`** | 双时态记忆/Hybrid RAG、Execution RAG、权威 DB 能力头启动回填/对账（`hydratePromotedToolsFromDb`/`reconcileCapabilityHeadToGateway`/`beforeSandboxRun` `FOR SHARE`）、L5 活跃 `Skill` 加载（三态 `allowedScopes`）、**完整 `CognitiveStrategyRecord`**（`rrfK`/多轮/重排/CJK 预算/`reasoningEffort`/`verificationTier`）、**M7 `telemetryOnly: true` 灰度遥测写回** | M3 变更提案/A/B/C 实验、M6 权重校准/推测执行/异构算力/蒸馏、M7 自诊断/暂存 CI | 其余 6/8 `CAPABILITY_KINDS` 未执行；零自动摩擦/诊断触发；无活体 Codex 编码适配器（`Q-04`/`Q-07` Founder-Blocked） |
| **`@opc/operations`** | `FileExternalEpochAnchor`、**轮转游标主动 UTC 任务扫描（`scanProactiveUtcSlot`，`PROPOSAL_CANDIDATE_ONLY`）**、**去重 `P1`/`P2` Founder Attention 收件箱（`enqueueAttentionItem`）** | 商业项目/5 态收入/对账、M5 成熟度/SLO/技术债/退役、离线重放/DR 备份与演练、连续性演练 | 缺跨任务持久 Goal/KPI 实体；`bindInitiativeTask` 仅建 0 步 `DRAFT` 任务；跨机外部锚与实测 RTO/RPO 待 M4/Prod |
| **`@opc/gateway`** | `HttpModelGateway`（含 per-model fail-closed `supportsReasoningEffort`）、`ModelCatalog`、**租户隔离 `ManagedMcpGateway`（`#companyTools`/`forCompany`/`networkMode='none'`）**、**租户隔离 `ExternalMcpManager`（`companyId`、每公司 `profileDir`、23 项 `STDIO_INHERITED_ENV_ALLOWLIST`、`bindingToken`、单租户 raw stdio opt-in）**、**可选 `HttpEmbeddingProvider`**、`DockerSandboxRunner`、`LocalArtifactStore`、`WebhookNotificationAdapter`、修复后的 M0 `model-probe`/`coding-cli-probe` | `SandboxedCodingRuntimeAdapter` 仍仅传入 `evolution-routes`/`self-rd-routes`（默认硬编码脚本）；`probes/*` 仅脚本/测试调用 | **生产 `ExternalActionAdapterPort` 故意保持未接线（Founder-Blocked §7）**；动态外部 MCP 配置跨重启不持久；活体 `opc-local/codex` 生命周期仍 `unknown`（`Q-04`） |
| **`@opc/runtime`** | `AgentHarness`（L5/L6 抗裁剪且不污染 schema v1 checkpoint、实时 DB Manifest/授权/租约守卫、`supportsReasoningEffort`、LoopDetector、检查点）、`assembleEightLayerContext`、`selectStaticExecutionProfile` | — | `ModelDecisionSchema` 仍仅 4/16 动作；生产因无 `actionAdapter` 维持 `blockUnconfiguredOutboundDispatch: true` |
| **`apps/server`** | 认证中间件、Founder Desk 与多模态 Threads（`#resolveAuthorizedParentTaskId` 统一核验 + 剔除 `Skill` 误报）、**解耦双通道 `OpcServerBackgroundRuntime`（`tickHousekeeping` + 有界并发 `tickSteps` + 独立异常隔离 + `bigint` 老化）**、**`ReconcileFact` HTTP 入口**、对齐的向量接线、M1–M7 Ops 路由、SPA 托管 | `fallbackModelGateway`、`continuityDeps`、`experimentArmRunner`/`Evaluator`、`speculative*`、`canaryModelGateway` 仍为仅测试注入 | 缺其余 M1 管理路由与 v4.0 44 入口 `API-01..04` 逐项鉴权台账（待 `ADR-0044`） |
| **`apps/cli`** | `opc` CLI（Bootstrap、配额、任务、Stop/Rearm、Org/HR、M3–M7、**新增 `opc action list-reconcilable` 与 `opc action reconcile`**） | 覆盖主要控制面与对账运维 | 仍缺预算信封、供应商账号/限流、主体/授权管理 CLI |
| **`apps/console`** | `dist/assets/index-BY8l94EM.js`（User Workspace + 8 大类 AI Operations，Light/Dark 主题，响应式 0px 溢出，`verify:console` 34/34 PASS） | Ops 8 大类页面直接映射后端 M2–M7 控制面 | 尚未接入新建的 `ReconcileFact` UI 操作与真人可用性测试 |

---

## 3. 真实运行与验证证据汇总（按证据级别严格分离）

完整命令、CrossVerify 审计 ID 与局限性台账见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md)。

| 证据级别 | 证据编号 | 实测结果摘要 | 严禁越级声明边界 |
|---|---|---|---|
| **`V0/V1_DESIGN_ONLY`** | `EV-01` | `OPC-OS-v4.0.0-draft`（494 文件）在 `PYTHONUTF8=1` 下通过 preflight（493 哈希、245 活动 MD / 2,349 相对链接）及 **303/303** Python 参考单测。 | **0 项 V2–V5** 真实运行态证明；432 行矩阵全 `UNVERIFIED`。 |
| **`STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER`** | `EV-05`, `EV-06`, `EV-07`, `EV-08`, `EV-10` | 全仓测试从 Stage 0 的 90 个增至 **96 个 `.test.ts` 文件**（`29` `packages/*/test`、`5` `tests/unit`、`55` `tests/integration`、`7` `tests/e2e`；`31` `UNIT_MOCK`、`4` 仅 Docker、`48` 仅 PG16、`13` PG16+Docker、**`0` 自动化活体模型 E2E**）。Batch 4 最终单次新鲜回归 **42 文件 / 469/469 用例 PASS（0 失败 / 0 跳过）**：`verify:console` 4/34、`typecheck` exit 0、`test:unit` 29/362、9 套顺序 PG16 套件 9/73（含 6 表 RLS 原型 1/1、显式 `FT-01`–`FT-09` 9/9、Batch 2 13/13、Batch 3 15/15、`orchestration-e2e` 26/26、`phase-1/2/3-acceptance` 9/9）。Batches 1–3 CrossVerify 独立审查遗留 0 CRITICAL/HIGH/MEDIUM/LOW（Batch 2 `F-004` 刻意坚守 PG 事务内零外部 I/O）。 | 自动化集成/E2E 仍使用 `MockModelProvider`/Mock `fetchFn`；6 表 RLS 原型不等于 `opc_dev`/生产 129 表 RLS 切换；无多用户压力/混沌测试。 |
| **`LOCAL_PG16_DOCKER`（M0 实探）** | `EV-02`, `EV-04`, `EV-09` | PG `16.16`（`opc_dev` 11 迁移/129 表/0 RLS 零触碰）；v4.0.0 13-SQL 临时库探针 **13/13 PASS**（97 表、97/97 RLS、97 Policy、104 Trigger；69 共享 / 28 v4 独有 / 60 仓库独有）；Docker `DockerSandboxRunner` 6/6 PASS；离线 `--network=none --read-only` 盘点 `codex-cli 0.172.0` 子命令与非交互参数（优雅降级 `os error 30`）。 | `opc_dev` 仍无非特权角色与 RLS；Codex 活体执行生命周期（`start`..`cleanup`）仍为 `unknown`（待 `Q-04`/`Q-07`）。 |
| **`LIVE_PROVIDER_PROBE`** | `EV-03`, `EV-06` | `pnpm probe:phase0`（`OPC_PROBE_ALLOW_LIVE_MODEL=1`）在 Batch 1 修复后对本机 Magpie `codex/gpt-6.2-sol` 实时 PASS 并刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)（`inputTokens=5427, outputTokens=5`）。 | 单行请求基线消耗 ~`5.4k` `prompt_tokens`；仅开发代理探针，非生产供应商计费与 SLA。 |
| **`REAL_PRODUCTION_BUSINESS`** | *(无)* | **0 项已执行**。 | 无真实客户、无授权数据爬取（`Q-15`）、无真实外部计费对账、无生产跨机 RTO/RPO 实测、无第三方安全审计。 |

---

## 4. 环境限制与硬约束清单（Post-Batch-4 更新）

1. **真实库仍为超级用户与零 RLS（已验证隔离原型，实库待 Founder 签批）**：`opc_dev` 仍仅有 `opc`（`rolsuper=t, rolbypassrls=t`），129/129 张表未开启 RLS；Batch 4 已在临时隔离库验证 6 核心表非特权 + 强制 RLS（`EV-10`）与 v4.0 13-SQL 差异（`EV-09`），正式切换严格等待 `FOUNDER_DECISIONS.md` §6 签批。
2. **开发环境脏数据与容器残留**：`opc_dev` `audit_logs` 仍累积 `649,011` 行，宿主机仍残留 ~30+ 已退出 `opc-local-*` 容器，待例行运维清理。
3. **Codex 镜像已完成离线健康与参数盘点，活体执行仍阻塞**：Batch 1/4 已用离线 `--network=none --read-only` 验证 `codex-cli 0.172.0` 健康与 `--help`/`exec --help` 参数，但全仓无活体执行适配，生命周期 `start`..`cleanup` 仍严格保持 `unknown`（待 `Q-04`/`Q-07`）。
4. **向量检索已补齐可选 `HttpEmbeddingProvider` 与统一接线，生产神经向量待配置**：Batch 3 已彻底解决接线不对称与仅哈希占位问题，并在外部 `embed()` 前强制鉴权/幂等/连续性守卫；启用生产神经向量模型仍需运维配置 `OPC_EMBEDDING_PROVIDER=http` 及 Founder 批复 `Q-09`。
5. **运维 `ReconcileFact` 已上线，生产外发动作保持 fail-closed 阻断**：Batch 2 已补齐 `ReconcileFact` HTTP/CLI 运维入口；`index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`，待 Founder §7 签批外部渠道授权。
6. **M0 探针与沙盒契约漂移已修复**：Batch 1 已修复 `model-probe.ts` 环境变量漂移（优先 `OPC_MODEL_*` + `OPC_PROBE_ALLOW_LIVE_MODEL=1`），Batch 2 已将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为 `'none'`。

---

## 5. 顶级结构性风险（Mitigated vs. Remaining Open）

### 5.1 Batches 1–4 已止血的 Stage 0 顶级风险
- **已止血**：全局单例非租户 MCP 网关与重启失忆（`GAP-CODE-03`）、Manifest 执行期工具绕过与 `CREATED` 拦截缺口（`GAP-CODE-04` 核心）、Context L8 `scratch` 悬崖清空与 `inheritedDeliverables` 丢失（`GAP-CODE-05`）、`ReconcileFact` 零 HTTP/CLI 入口（`GAP-CODE-02` 运维侧）、单线程串行 Tick 队头阻塞（`GAP-CODE-07`）、`Skill` 误报为 MCP 工具与 L5 缺失（`GAP-CODE-08`）、M7 灰度遥测不回写（`GAP-CODE-11` 遥测侧）、非对称向量接线与外调前缺鉴权（`GAP-CODE-12`）、策略字段丢弃（`GAP-CODE-13` 策略侧）、HR 退役 Blocker #7 盲区（`GAP-CODE-14` 血缘侧）。

### 5.2 仍开放 / 受 Founder 阻塞的顶级结构性风险
| 优先级 | 剩余风险标题 | 关联缺口 / 决策 | 业务与安全后果 |
|---|---|---|---|
| **P0** | **实库 PostgreSQL 非特权角色 + 强制 RLS 尚未切换** | `GAP-CODE-01`, `FOUNDER_DECISIONS.md` §6 | 虽然 6 表隔离原型已验证通过，但在正式迁移切换前，应用层仍是唯一 DB 租户防线。 |
| **P0** | **生产 `ExternalActionAdapterPort` 与强沙盒威胁模型（`Q-07`）未签批** | `GAP-CODE-02`, `Q-07`, §7 | 审批通过的外部副作用目前安全拦截无法真实外发；默认 Docker 容器尚未按非信任代码逃逸威胁模型升级为强隔离运行时。 |
| **P0** | **基线治理未签批（0/43 ADR、缺 `ADR-0044`、44 入口 `API-01..04` 未实测、9 项 `SEM-DEP` 未签字、配额参数未定）** | `CONF-V4-04`, `GAP-CODE-09`, `FOUNDER_DECISIONS.md` §1–5 | 未冻结权威契约与有限配额默认值前不可宣告 M0/M1 正式完成或开放生产流量。 |
| **P1** | **M2 `@opc/org` 协作/HR `TRIAL`、M3 活体 Codex（`Q-04`）与 M4 跨任务 Goal/KPI 仍待收口** | `GAP-CODE-04/06/10/11` | 跨组织 LCA 路由/交接与 HR 自动起草/试用尚未驱动运行态；M3/M7 编码仍为示例脚本；Founder 仍无法委派持久多周期 Goal/KPI 经营项目。 |

---

## 6. 已有可靠资产声明（Reuse-First 基石）

Batches 1–4 实践再次证明以下资产可作为后续 M1 加固与 M2–M4 收敛的稳固基石（严禁推倒重写）：
1. **`@opc/kernel` 确定性事务内核**：`CommandBus` 根锁、`preflightAuthorizeAndCheckReceipt` 外调前守卫、`CREATED` 撤销与回滚后 `DENY` 审计、外部 DR 纪元锚、幂等回执/审计/Outbox、租约/围栏、Wait Anchor、BigInt 预算守恒、Stop/Rearm、SoD 与 `ReconcileFact` HTTP/CLI。
2. **租户隔离网关与双通道并发运行态**：`ManagedMcpGateway`/`ExternalMcpManager` 租户分域、DB 能力头回填/对账、L5/L6 抗裁剪上下文、`OpcServerBackgroundRuntime` 双通道并发池与老化、以及已接线的 `@opc/org` TTL / `@opc/operations` 主动与注意力 / M7 遥测闭环。
3. **Console Phase 0–6 视图分离架构**：`apps/console`（`index-BY8l94EM.js`）维持 User Workspace 与 8 大类 AI Operations 清晰分离，`verify:console` 34/34 PASS。
