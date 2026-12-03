# OPC OS 项目真实状态报告（Project Reality Report — Stage 0）

> **权威性与非替代声明（Honesty & Non-Authority Rule）**
> 1. **`OPC-OS-v4.0.0-draft` 为草案候选基线（`draft/candidate`）**：尚未经人类签批或冻结；43 份 ADR（`ADR-0001`–`ADR-0043`）全部为 `Proposed`（0 份已批准），v4.0 44 入口权限矩阵尚缺 `ADR-0044`，301 条需求在设计包内均为 `implementation_status=未核验`、`acceptance_status=未执行`，432 行就绪矩阵均为 `UNVERIFIED`。
> 2. **本文档不替代权威规范或运行时数据库**：本文档是 `d:\Project\OPC` 代码库与本地探针在 Stage 0 节点的客观事实快照，**不**替代 Constitution、已批准 ADR、规范单一权威文件（`TRACEABILITY_MATRIX.csv` / `STATE_MACHINE.yaml` / `OPENAPI.yaml` 等）或运行态 PostgreSQL 数据库事实。
> 3. **严格分层披露证据**：本文档与配套治理文件严格区分 6 级证据，绝不以低级别测试冒充高级别验证：
>    - `V0/V1_DESIGN_ONLY`：v4.0.0 设计包内部 Python 静态校验与内存参考模型单测（**非**运行态/安全证明）。
>    - `STATIC`：代码/SQL/测试清单静态审计、`tsc` 类型检查、前端产物构建。
>    - `UNIT_MOCK`：Vitest 纯领域/运行时/网关/控制台单测（使用 `MockModelProvider` / Mock `fetchFn` / 本地回环 HTTP）。
>    - `LOCAL_PG16_DOCKER`：基于本机 PostgreSQL 16.16 (`pgvector 0.8.7`) 与本机 Docker `29.8.2` 沙盒的集成/E2E/探针测试（零真实计费与外部供应商依赖）。
>    - `LIVE_PROVIDER_PROBE`：对本地 Magpie 代理（`http://127.0.0.1:3425/v1`）上 `codex/gpt-6.2-sol` 的实时单轮探针（非生产供应商、非自动化持续回归）。
>    - `REAL_PRODUCTION_BUSINESS`：真实外部客户、授权数据源、非 superuser + RLS 强隔离、外部对账与第三方安全审计（**当前为 0 / 未执行**）。

---

## 1. Git 与持久化基线（Repository & Database Baseline）

### 1.1 Git 仓库基线
| 维度 | 实测事实（`STATIC`） |
|---|---|
| **工作区路径** | `d:\Project\OPC` |
| **上游修复基线分支** | `fix/core-reliability-remediation` @ `5b2df12`（完整哈希 `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`），与 `origin/fix/core-reliability-remediation` 同步状态 **`0 ahead / 0 behind`** |
| **当前 Stage 0 对齐分支** | `feat/v4-realignment-stage0-m0`（从 `5b2df12` 切出，写入 Stage 0 治理文档前工作区干净） |
| **关键历史参考分支** | `main` @ `3215462`（Tier 1 M0–M4 + Tier 2 M5–M7 CrossVerify 合并基线）、`fix/tier1-tier2-crossverify-remediation` @ `126f580`、`feat/magpie-codex-models` @ `70fb634`、`archive/python-v1.3.2` @ `f83e2b8` |
| **主机与工具链** | Windows x64（`win32 10.0.26200`）、Node.js `v24.20.0`、pnpm `10.34.9`、Python `3.11.9`、Git `2.56.0.windows.4`、Docker `29.8.2` |

### 1.2 PostgreSQL 持久化与迁移基线（`LOCAL_PG16_DOCKER` 实测）
- **实例**：Docker 容器 `opc-postgres`（镜像 `pgvector/pgvector:pg16`，端口 `127.0.0.1:54329->5432/tcp`，数据库 `opc_dev`），内核版本 `PostgreSQL 16.16`。
- **已装扩展**：`pgcrypto 1.3`、`plpgsql 1.0`、`vector 0.8.7`。
- **迁移台账**：位于 `public.opc_schema_migrations`（SHA-256 校验 + `pg_advisory_lock` 串行化，见 `packages/kernel/src/db/migrate.ts:1-161`），共应用 **`11`** 份迁移文件（`migrations/0000_phase0_meta.sql`–`0010_orchestration_clarification_replan.sql`），与磁盘文件 100% 一致。
- **表结构规模**：Schema `opc` 下共有 **`129`** 张基础表（`relkind = 'r'`）+ **`1`** 个序列（`opc.capability_eval_order_seq`），外加 `public.opc_schema_migrations`。

| 迁移文件 | 表数 | 核心范围与触发器特征 | 已知死表 / 结构缺口 |
|---|---:|---|---|
| `0000_phase0_meta.sql` | 1 | `phase0_fact_canary`、`pgcrypto`/`vector`、`opc.protect_immutable_fact()` 不可变事实触发器基座 | 无 |
| `0001_m1_kernel.sql` | 35 | 公司守卫、主体/授权/Token、命令回执/审计/Outbox/Inbox、预算/预占/账本、Task/Step/Run/Lease/Wait/Checkpoint/Artifact、双层配额队列、ActionIntent/Approval/DispatchAttempt/ExternalEffect/Reconciliation（8 个不可变触发器 + 5 个关键部分唯一索引） | **`opc.inbox_receipt` 100% 死表**（生产代码 0 读写）；**0 RLS** |
| `0002_m2_org_and_hr.sql` | 13 | 组织树、服务契约、直连策略、目标/计划版本、LCA 路由、Agent 消息/邮箱回执/交接、消费者订阅、HR 蓝图/清单/实例绑定；`trg_principal_protect_quota` 强制 `max_agents` | **`opc.goal_version` 与 `opc.project_membership` 100% 死表**；所有 M2 表未接入 `background-runtime` |
| `0003_m3_memory_capability_evolution.sql` | 20 + 1 seq | 双时态记忆/冲突/撤销、血缘边、8 类能力注册表/评估/发布、执行经验、变更提案/SoD 决策、A/B/C 实验（14 个防篡改/状态机/SoD 触发器） | `capability_head` 未在启动时回填至 `ManagedMcpGateway` |
| `0004_m4_business_ops_and_reliability.sql` | 19 | 项目/产品/客户/订单/承诺/履约/工单、5 态商业事实与对账、主动任务策略/发生记录/绑定、Founder 注意力收件箱、备份快照/DR 演练（14 个触发器） | `initiative_*` 与 `attention_item` 无后台定时扫描与自动投递 |
| `0005_m5_maturity_and_continuity.sql` | 8 | 运行窗口、SLO 快照、复盘、技术债、资产退役、供应商连续性计划/演练/降级日志（`provider_continuity_plan` 已接入 `CommandBus` 全局 `SAFE_STOP`/`READ_ONLY`） | 演练与连续性探测仅手动 HTTP，且 `fallbackModelGateway` 未接线 |
| `0006_m6_resource_optimization.sql` | 10 | 路由权重/校准、认知策略配置、推测执行、异构算力池/节点/租约、蒸馏数据集/作业/检查点（8 个触发器） | 除 `cognitive_strategy_profile` 部分读取 `model_ref` 外，其余全部为 HTTP 孤岛 |
| `0007_m7_controlled_self_rd.sql` | 7 | 自诊断发现、系统变更提案、构建证明、发布决策、灰度状态/遥测、回滚日志（9 个触发器） | 实时运行态读取灰度目标但**从未写回** `canary_telemetry_observation` |
| `0008_tier1_tier2_hardening.sql` | 9 (+59 ALTER) | 实验执行、路由反馈、推测回执、算力终止证明、系统范围基线、回归证明、成本计量、连续性探测声明；12 个非 Agent 主体/防篡改触发器 | 仅支撑 M5–M7 控制面加固，未弥补 RLS 缺失 |
| `0009_founder_threads_and_media.sql` | 5 | `conversation_thread`、`conversation_message`、`proposal_dispatch`、`media_attachment`、`media_storage_reservation`（0 触发器） | 支撑 Founder Desk 多模态会话，无不可变触发器 |
| `0010_orchestration_clarification_replan.sql` | 2 (+18 ALTER) | `clarification_request`、`step_execution_diagnostic`；扩展 `task`/`step` 计划版本、角色与能力要求字段 | `replanTask` 直接写入 `opc.plan_version`（`tasks.ts:6211`），绕过 `@opc/org` |

> **与 `OPC-OS-v4.0.0-draft` 候选迁移链的边界说明**：v4.0.0 设计包中的 `13` 份候选 SQL（拓扑探测序 `001→002→003→004→005→006→007→013→010→012→008→011→009`）仅用于**全新隔离测试库**的 M0 契约验证，**严禁**直接在现有 11 份迁移的 `opc_dev` 库上重放。任何对现有库的结构对齐必须通过增量前向迁移（`0011_*.sql` 起）完成。

---

## 2. 当前 8 Packages + 3 Apps 架构全景图

当前代码库已形成 8 个核心包（`packages/*`）+ 3 个应用（`apps/*`）的清晰单体分层，但存在严重的**“控制面深度实现 vs 实时执行链路脱节”**结构断层。

### 2.1 分层现实映射（Implemented vs. Disconnected vs. Missing）

| 组件 | 真实运行在生产/实时链路中的能力（Wired Live） | 已实现但与实时执行链断开的能力（Disconnected / HTTP-Only） | 真实缺失或未接线的能力（Missing / Unwired） |
|---|---|---|---|
| **`@opc/shared`** (`packages/shared`) | Branded UUID、Zod 校验、BigInt `MicroUsd`、`OpcError`、RFC 8785 规范 JSON 与命令摘要哈希 | — | 无重大缺口 |
| **`@opc/domain`** (`packages/domain`) | `COMMAND_SPECS` 权限/SoD/租期授权引擎、`Task`/`Run`/`Step`/`ActionIntent`/`DispatchAttempt`/`Approval`/`Wait`/`Reservation` 纯状态机、预算守恒与配额公平队列纯模型 | M2 组织树 LCA、蓝图/清单/7 项退役阻塞评估、M3–M7 域模型纯规则（仅被 HTTP 路由服务调用） | 清单缺少 `allowedModels`/`memoryScopes`/`executionTiers` 域契约；缺少统一公司级 Goal/Objective 域模型 |
| **`@opc/kernel`** (`packages/kernel`) | `CommandBus`（`company_guard FOR UPDATE` 根锁、外部 DR 纪元锚、`provider_continuity_plan` 降级门禁、幂等回执/审计/Outbox 原子写）、Task/Step/Run/Lease/Fencing/Wait/Checkpoint、Budget 预占/结算、双层配额队列、Stop/Rearm、Clarification/Replan | `reconcileFact` (`actions.ts:3229`)、`grantPermission`/`createPrincipal` (`governance.ts:503,652`)、`openEnvelope`/`delegateEnvelope`/`listEnvelopes` (`budget.ts:679,843,2486`)、`registerProviderAccount`/`addProviderLimitRule` (`quota-queue.ts:1199,1404`)、`getCommandResult` (`events.ts:65`) **零 HTTP/CLI 入口** | **零 PostgreSQL RLS 与 `SET LOCAL app.company_id`**（`client.ts:7-52`）；`opc.inbox_receipt` 死表无处理器；`CREATED` 态 Agent 绕过 `isAgentExecutionRevoked`（`bus.ts:237-244`）；无独立租约过期后台收割器 |
| **`@opc/org`** (`packages/org`) | **零代码被 `packages/runtime` 或 `background-runtime.ts` 导入**（运行态仅直接 SQL 读 `agent_instance_binding`/`manifest`/`blueprint`） | 全部 `org-tree.ts`、`lca-router.ts`、`mailbox-handoff.ts`、`hr-compiler.ts` 仅挂在 `org-routes.ts` 与 `cli.ts`；其中 **11 个函数彻底无生产调用方**（7 个 Goal/Plan 版本函数 + `addProjectMembership` + `expireDueMailboxMessages` + `expireDueHandoffs` + `satisfyConsumer`） | HR `TRIAL` Agent 创建为 `CREATED, active=false` 且 0 授权导致运行态无法调度；退役第 7 项阻塞 `unknownDependencies` 默认传 `0` 未查 `asset_lineage_edge` |
| **`@opc/evolution`** (`packages/evolution`) | `background-runtime.ts:5-14` 仅导入 ~60 个导出中的 **6 个**：双时态记忆/Hybrid RAG 读、执行经验读/写（默认关闭）、灰度目标解析（只读）、认知策略选取（仅用 `modelRef`/`profileId`） | 能力注册表 `resolvePinnedCapability`、M3 变更提案/A/B/C 实验、M6 权重校准/推测执行/异构算力/蒸馏、M7 自诊断/暂存 CI/灰度遥测守护 `recordCanaryTelemetryAndGuard` 均为 HTTP 孤岛 | 7/8 `CAPABILITY_KINDS` 未在运行态加载执行；无自动摩擦/诊断触发；无真实 AI 编程 Agent（默认硬编码 `NEWS_DEDUPER_BUILDER_SCRIPT`）；无形式化 Grounding 引擎 |
| **`@opc/operations`** (`packages/operations`) | 仅 `FileExternalEpochAnchor` 与 DR 临时库恢复辅助被 `index.ts:33-35` 导入并接入 `CommandBus` | 主动任务（`proactive-and-attention.ts`）、Founder 注意力收件箱、商业项目/5 态收入/对账、M5 成熟度/SLO/技术债/退役、离线重放/DR 备份与演练、连续性演练均 100% 仅限手动 HTTP | 无后台 UTC Slot 扫描器与事件触发器；`bindInitiativeTask` 仅生成 0 步骤 `DRAFT` 任务；无持续性多周期项目/KPI 闭环 |
| **`@opc/gateway`** (`packages/gateway`) | `HttpModelGateway`（支持 `/chat/completions` 与 `/responses`）、`ModelCatalog`、`ManagedMcpGateway`、`ExternalMcpManager`（含 Playwright 托管浏览器）、`DockerSandboxRunner`、`LocalArtifactStore`、`WebhookNotificationAdapter` | `SandboxedCodingRuntimeAdapter` 仅传入 `evolution-routes`/`self-rd-routes`（未入 `background-runtime`）；`probes/*` 仅脚本/测试调用未接入 `/api/health` | **无生产 `ExternalActionAdapterPort`**；`ManagedMcpGateway`/`ExternalMcpManager` 全局进程单例、无持久化、无租户隔离；仅存在 64 维 FNV-1a 哈希 `DeterministicEmbeddingProvider`（无神经向量模型）；`opc-local/codex` 未接入；`createSandboxScriptTool` 暴露 `'restricted'` 网络但 `DockerSandboxRunner` 硬拒绝 |
| **`@opc/runtime`** (`packages/runtime`) | `AgentHarness`（租约/心跳/检查点/结构化 JSON 修复/`LoopDetector`/4 动作）、`assembleEightLayerContext`、`selectStaticExecutionProfile` | — | `ModelDecisionSchema` 仅 4 动作，缺少记忆/重规划/跨组织交接/能力不足上报原语；不执行 Agent Manifest 工具白名单；生产因缺少 `actionAdapter` 强制 `blockUnconfiguredOutboundDispatch: true` 导致审批通过后的外部动作必然失败 |
| **`apps/server`** | 认证中间件、Founder Desk 与多模态 Threads 路由（≤5 步静态 DAG）、`OpcServerBackgroundRuntime` 1s 串行轮询（孤儿预占清理/等待唤醒/配额队列提升/Webhook/就绪步执行/T0 自动验收）、M1–M7 Ops 路由、SPA 托管 | `CreateOpcServerDeps` 中 `actionAdapter`、`fallbackModelGateway`、`continuityDeps`、`experimentArmRunner`、`experimentOutputEvaluator`、`speculative*` 全部为**仅测试注入**，生产 `index.ts` 不构造 | `#executeTick` 内串行 `await` 导致跨租户/多分支队头阻塞；9 项关键上下文块全塞入优先整块丢弃的 L8 `scratch`；重启丢失已提升 MCP 工具与动态外部 MCP；无 `embeddingProvider` 时 `evolution-routes` 与 `background-runtime` 行为分裂；缺少 M1 缺失管理 API 与 v4.0 44 入口逐项权限审计 |
| **`apps/cli`** | `opc` CLI（Bootstrap、配额、任务创建、Stop/Rearm、Org 蓝图/树/路由、HR 生命周期、M3–M7 控制面命令） | 仅覆盖部分核心命令 | 缺少 `reconcileFact`、预算信封管理、供应商账号/限流管理、主体/授权管理等运维命令 |
| **`apps/console`** | 完成 Phase 0–6 重构的单文件生产产物 `index-BY8l94EM.js`：清晰分离 User Workspace（`#/home`、`#/conversations`、`#/tasks`、`#/approvals`、`#/deliverables`、`#/settings`）与 8 大类 AI Operations（`#/ops/*`），Light/Dark 主题与响应式 0px 溢出 | Ops 8 大类页面直接映射后端 M2–M7 HTTP 孤岛 | 后端缺失能力未伪造（审批仅 `PENDING` 无历史投影、无 HTTP 拒绝端点、`/api/overview` 100 任务快照上限）；尚未进行外部真人可用性测试 |

### 2.2 实时执行链 vs HTTP 孤岛架构图

```mermaid
flowchart LR
  subgraph LIVE["LIVE PRODUCTION EXECUTION PATH (实际在线闭环)"]
    CON["apps/console (index-BY8l94EM.js)<br/>User Workspace + 8 Ops Categories"]
    FD["founder-desk-routes / founder-threads-routes<br/>(静态 <=5 步 DAG + 多模态附件)"]
    BG["OpcServerBackgroundRuntime<br/>#executeTick() (1s 单线程串行轮询)"]
    AH["AgentHarness<br/>(4 动作: call_tool / prepare_action / ask_user / complete)"]
    CA["ContextAssembler<br/>(9 关键块塞入优先丢弃的 L8 scratch)"]
    MCP["ManagedMcpGateway + ExternalMcpManager<br/>(进程全局单例 / 无持久化 / 无租户隔离)"]
    KN["@opc/kernel CommandBus + PG16 (opc superuser / 0 RLS)"]
    CON --> FD
    FD -->|"createTask / clarification / replan"| KN
    BG -->|"wakeDueWaits / promoteQueuedTickets / webhook / serial step"| KN
    BG --> AH
    AH --> CA
    AH --> MCP
    BG -.->|"部分只读接线 (6/~60 fns):<br/>Memory/RAG 默认关闭<br/>Cognitive 仅读 modelRef<br/>Canary 只读无遥测回写"| EVO_P["@opc/evolution (部分)"]
  end

  subgraph SILOS["HTTP-ONLY SILOS (0 LIVE RUNTIME CALLERS)"]
    ORG["@opc/org (仅 org-routes.ts:57)<br/>OrgTree / LCA / Mailbox / Handoff / HR Compiler"]
    OPT["@opc/evolution (optimization-routes.ts)<br/>权重校准 / 推测执行 / 异构算力 / 蒸馏"]
    SRD["@opc/evolution (evolution & self-rd routes)<br/>M3 提案实验(硬编码脚本) / M7 自诊断与灰度守护"]
    OPS["@opc/operations (operations & maturity routes)<br/>主动任务 / 注意力收件箱 / 商业账本 / DR 与连续性演练"]
  end

  BG -.-x|"未接线"| ORG
  BG -.-x|"未接线"| OPT
  BG -.-x|"无自动触发/无遥测回写"| SRD
  BG -.-x|"无 UTC 扫描/无注意力路由"| OPS
```

---

## 3. 真实运行与验证证据汇总（按证据级别严格分离）

详细命令、环境与局限性台账见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md)。

| 证据级别 | 证据编号 | 实测结果摘要 | 严禁越级声明边界 |
|---|---|---|---|
| **`V0/V1_DESIGN_ONLY`** | `EV-01` | `OPC-OS-v4.0.0-draft`（494 文件）在 `PYTHONUTF8=1` 下通过 preflight（493 哈希、245 活动 MD / 2,349 相对链接）及 **303/303** Python 参考单测（`engineering` 291 + `agent-specification` 6 + `foundation` 6）。 | **0 项 V2–V5** 真实 PG/HTTP/沙盒/供应商/业务验证；432 行矩阵全 `UNVERIFIED`；Windows 无 `PYTHONUTF8=1` 会触发 CP936 解码失败。 |
| **`STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER`** | `EV-05` | 全仓静态测试清单：**90 个 `.test.ts` 文件 / 153 个 `describe` / 652 个用例**（`30` 纯单测/Mock、`4` 仅 Docker、`43` 仅 PG16、`13` PG16+Docker、**`0` 真实外部模型测试**）。`5b2df12` 基线最近实跑：`pnpm verify:console` **34/34 PASS**（`index-BY8l94EM.js`）、`pnpm typecheck` **PASS**、`harness.test.ts` **27/27 PASS**（含于 `test:unit` 28 文件）、13 个集成/E2E 套件 **67/67 PASS**（共 45 文件 / 435 用例 PASS），以及受控 API 浏览器 Section 7 恢复矩阵 **11/11 场景 PASS**（`S1–S5, S7–S12`，0 JS 控制台错误）。 | 全部集成/E2E 均使用 `MockModelProvider` 或脚本化 `fetchFn`；无真实活体模型端到端回归；`FT-01`–`FT-09` 无字面标签。 |
| **`LOCAL_PG16_DOCKER`** | `EV-02`, `EV-04` | PG `16.16`（`opc_dev`, `127.0.0.1:54329`）实探通过：11 迁移、129 表、`pgvector 0.8.7`；Docker `29.8.2` 既有 Phase 0 `DockerSandboxRunner` **6/6 隔离项 PASS**（`4823ms`，0 孤儿容器）；本地存在 `opc-local/codex:0.172.0-linux-x64`（内含 `codex-cli 0.172.0` + Python 3.11.18）。 | `opc` 为 superuser 且 **0/129 表启用 RLS**；`opc-local/codex` 全仓 **0 引用**；`CodingRuntimePort` 10 项生命周期全 `UNKNOWN`；默认 Docker 尚未经过非信任代码强隔离威胁模型验收。 |
| **`LIVE_PROVIDER_PROBE`** | `EV-03` | 本机 Magpie 代理（`http://127.0.0.1:3425/v1`, key `magpie`）实时探针：`GET /v1/models` 返回 **`39` 个模型**；`codex/gpt-6.2-sol` **4/4 单轮探针 PASS**（基础补全、`tools` 函数调用、`json_object`、含 usage 的 SSE 流式输出）。 | 每次单行请求均产生 **`~5,423–5,459` `prompt_tokens`** 基线开销；非生产直连供应商；`model-probe.ts` 环境变量名与 `apps/server` 不一致。 |
| **`REAL_PRODUCTION_BUSINESS`** | *(无)* | **0 项已执行**。 | 无真实客户、无授权数据爬取、无真实外部计费对账、无生产 RTO/RPO 实测、无第三方安全审计。 |

---

## 4. 环境限制与硬约束清单（Environment Limits）

1. **数据库超级用户与零 RLS**：当前 `opc_dev` 仅有单一角色 `opc`（`rolsuper = t`, `rolbypassrls = t`），`opc_app` / `opc_runtime` 非特权角色不存在，129/129 张 `opc.*` 表均未开启 RLS（`pg_policies = 0`）。多租户隔离 100% 依赖应用层 `WHERE company_id = $1`、复合外键与 `CommandBus`。
2. **开发环境脏数据与容器残留**：`opc_dev` 中 `audit_logs` 已累积 **`649,011`** 行（对应仅 1 公司 / 6 主体 / 7 任务 / 18 运行 / 17 步骤），高频轮询鉴权审计存在膨胀隐患；宿主机存在约 30+ 个未清理的已退出 `opc-local-*`（`postgres:16-alpine`）历史容器。
3. **本地 Codex 镜像未接线且宿主机缺失 CLI**：宿主机 `PATH` 上 `codex`、`claude`、`uv` 均为 `NOT_FOUND`；Docker 镜像 `opc-local/codex:0.172.0-linux-x64` 虽已就绪且含 `codex-cli 0.172.0`，但代码库 `apps/`、`packages/`、`docker/`、`scripts/`、`tests/` 均无任何引用，环境变量 `OPC_CODING_RUNTIME` 不存在。
4. **向量检索仅为哈希占位且接线不对称**：`@opc/gateway` 中唯一的 `EmbeddingProviderPort` 实现为 64 维 FNV-1a + 12 个硬编码双语概念正则的 `DeterministicEmbeddingProvider`；且 `apps/server/src/index.ts:416-426` 默认不开启，而 `evolution-routes.ts:636` 默认偷偷实例化，导致写入与运行态检索分裂。
5. **生产外发动作阻断且无对账入口**：`apps/server/src/index.ts:485` 未构造任何生产级 `ExternalActionAdapterPort`（`OPC_ACTION_ADAPTER` 不存在），`background-runtime.ts:3758` 恒置 `blockUnconfiguredOutboundDispatch: true`，导致审批通过的外部动作在恢复执行时必然抛出 `VALIDATION_ERROR`；同时 `reconcileFact` 没有任何 HTTP/CLI 入口。
6. **探测工具与服务端配置漂移**：`packages/gateway/src/probes/model-probe.ts` 读取 `OPC_OPENAI_BASE_URL`/`OPC_OPENAI_MODEL`/`OPC_OPENAI_API_KEY`，与服务端 `OPC_MODEL_BASE_URL`/`OPC_MODEL_DEFAULT`/`OPC_MODEL_API_KEY` 不一致。

---

## 5. 顶级结构性风险（Top Structural Risks）

| 优先级 | 风险标题 | 关联缺口 / 审计定位 | 业务与安全后果 |
|---|---|---|---|
| **P0** | **跨租户纵深防御缺失（0 RLS + 全局单例 MCP 网关）** | `GAP-CODE-01`, `GAP-CODE-03` | 任意 SQL 漏写 `company_id` 即越权；公司 A 的 MCP 断开或能力隔离直接注销公司 B 的在线工具，形成跨租户爆炸半径。 |
| **P0** | **Agent 运行态不受 Manifest 约束且关键上下文随时整块蒸发** | `GAP-CODE-04`, `GAP-CODE-05` | Agent 可越过 Manifest 白名单调用全局任意 MCP/沙盒/浏览器工具；2–3 轮长工具输出触发 Token 溢出时，L8 `scratch` 整块清空角色边界、审批/澄清回复、上游产出与记忆。 |
| **P0** | **生产外部副作用与 `UNKNOWN` 对账双断链** | `GAP-CODE-02` | 审批通过的 `prepare_action` 无法真实派发；一旦出现 `UNKNOWN` 外部意图，运维无 HTTP/CLI 手段解除风险资金锁定（`held -> risk`）。 |
| **P1** | **核心 M2–M7 组织/协作/演化/主动运营成 HTTP 孤岛，运行态退化为单线程串行执行器** | `GAP-CODE-06`, `GAP-CODE-07`, `GAP-CODE-08`, `GAP-CODE-10`, `GAP-CODE-11` | 多分支 DAG 串行阻塞全服心跳/唤醒/Webhook；无持久 Goal/KPI 与主动任务扫描；M3 提升工具重启即丢；M7 灰度只读不回写遥测导致自动回滚失效；真实自主 R&D 缺失。 |
| **P1** | **基线治理未签批（0/43 ADR、44 入口权限矩阵未审计、9 项语义依赖未签字）** | `CONF-V4-04`, `GAP-CODE-09`, `FOUNDER_DECISIONS.md` | 若在未冻结权威契约与业务/配额边界前盲目扩张功能，将触发高返工（锁序、权限模型、数据库角色、配额默认值与成本核算口径漂移）。 |

---

## 6. 已有可靠资产声明（Reuse-First 基石）

为避免推倒重来造成返工，以下已通过 `LOCAL_PG16_DOCKER` 与 `UNIT_MOCK` 实测的资产应明确**保留并作为后续收敛基石复用**：
1. **`@opc/kernel` 确定性事务内核**：`CommandBus` 的 `company_guard FOR UPDATE` 根锁、外部 DR 纪元锚校验、连续性降级门禁、SHA-256 幂等回执、不可变审计与 Outbox 原子写入、租约/围栏纪元、Wait Anchor 防丢失唤醒、BigInt 微美元预算守恒与 `net_overspend` 诚实记账、Stop/Rearm 与 SoD 校验。
2. **M2–M7 领域规则与 PostgreSQL 触发器护栏**：`@opc/org`、`@opc/evolution`、`@opc/operations` 已建成的大量 DB 不可变/状态机/SoD 触发器与纯领域校验逻辑（问题主要是**未接入实时调用链**，而非需要重写第二套系统）。
3. **Console Phase 0–6 视图分离架构**：`apps/console` 已完成 User Workspace 与 8 大类 AI Operations 严格分离并通过 Section 7 11 项浏览器恢复场景验证。
