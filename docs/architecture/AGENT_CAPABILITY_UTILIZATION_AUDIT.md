# OPC OS Agent 能力利用率与自主执行深度审计（Agent Capability Utilization Audit）

> **同步镜像声明**：本文档在 `docs/governance/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（PART 12 治理目录）与 `docs/architecture/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（PART 3.4 架构目录）保持**逐字节一致的权威同步镜像**。
>
> **权威性与证据原则（Honesty & Non-Authority Rule）**
> 1. 本文档基于对 `d:\Project\OPC` 真实运行态调用链（`apps/server/src/index.ts` → `app.ts` → `founder-desk-routes.ts` / `founder-threads-routes.ts` → `background-runtime.ts` → `packages/runtime/src/harness.ts` 及下层 `@opc/*` 包）的只读逐行追踪（证据级别：`STATIC`，辅以 `LOCAL_PG16_DOCKER` 探针校验）。
> 2. **零轻信原则**：不以文件存在、表存在、HTTP 路由存在或单元测试通过推定能力已发挥作用；每项定级均追溯真实生产依赖注入、运行时调用方与执行期门禁。
> 3. `OPC-OS-v4.0.0-draft` 仍为未签批 `draft/candidate` 基线；本文档为现实诊断与收敛输入，不替代权威规范或运行时数据库权威。

---

## 1. 核心诊断摘要与实时调用链真相

OPC OS 已在 M1–M7 阶段建成了异常完备的**内核、领域状态机与控制面 HTTP 服务库**（`@opc/domain`、`@opc/kernel`、`@opc/org`、`@opc/evolution`、`@opc/operations`、`@opc/gateway`）。但沿着生产真实入口逐行追踪后，发现系统存在显著的**架构分裂**：

- **`@opc/org` 零运行态接入**：`hr-compiler.ts`、`lca-router.ts`、`mailbox-handoff.ts`、`org-tree.ts` 全部函数仅被 `apps/server/src/org-routes.ts:57` 与 `apps/cli/src/cli.ts` 导入；`packages/runtime/src/*` 与 `apps/server/src/background-runtime.ts` 导入数为 **0**。
- **`@opc/operations` 零业务/主动运行态接入**：`proactive-and-attention.ts`、`commercial.ts`、`revenue-and-performance.ts`、`maturity-ops.ts`、`continuity-drills.ts`、`asset-lifecycle.ts` 在 `background-runtime.ts`、`founder-desk-routes.ts`、`founder-threads-routes.ts` 中导入数为 **0**（`index.ts:33-35` 仅导入 `FileExternalEpochAnchor` 及 DR 临时恢复辅助）。
- **`@opc/evolution` 仅接入 6 / ~60 个服务**：`background-runtime.ts:5-14` 仅导入 `queryBiTemporalMemory`、`queryHybridRag`、`recordExecutionExperience`、`resolveCanaryRuntimeTarget`、`retrieveExecutionExperiences`、`selectOptimalCognitiveStrategy`，且其中多项受限于默认配置关闭、返回值大部分字段被丢弃或缺少反馈/遥测写回闭环。
- **实时执行真相**：当前在线自主 Agent 循环本质上是一个**单线程串行、静态 ≤5 步 DAG、仅 4 个模型动作（`call_tool`、`prepare_action`、`ask_user`、`complete`）的 LLM 执行器**，大量已建成的组织治理、协作、演化与主动运营能力被隔离在手动 HTTP 控制面中。

```mermaid
flowchart LR
  subgraph LIVE["LIVE PRODUCTION EXECUTION PATH"]
    FD["founder-desk-routes.ts<br/>founder-threads-routes.ts<br/>(静态 <=5 步 DAG)"]
    BG["background-runtime.ts<br/>#executeTick() (1s 串行轮询)"]
    AH["AgentHarness<br/>(4 动作: call_tool, prepare_action,<br/>ask_user, complete)"]
    CA["ContextAssembler<br/>(9 关键块塞入优先丢弃的 L8 scratch)"]
    MCP["ManagedMcpGateway<br/>(进程全局单例 / 内存态 / 无租户与清单过滤)"]
    KN["@opc/kernel CommandBus<br/>(租约 / 等待 / 预算 / SoD / Stop-Rearm)"]
    FD -->|"createTask / clarification"| KN
    BG -->|"1) wakeDueWaits<br/>2) promoteQueuedTickets<br/>3) webhook outbox<br/>4) 串行步骤循环"| KN
    BG --> AH
    AH --> CA
    AH --> MCP
    BG -.->|"部分只读接入:<br/>Memory/RAG 默认关闭<br/>Cognitive 仅取 modelRef<br/>Canary 只读无遥测回写"| EVO_PART["@opc/evolution (6/~60 fns)"]
  end

  subgraph SILOS["HTTP-ONLY SILOS (0 CALLS FROM LIVE RUNTIME)"]
    ORG["@opc/org via org-routes.ts:57<br/>HR Compiler / LCA Router /<br/>Mailbox / Handoff / Goal & Plan Versions"]
    OPT["@opc/evolution via optimization-routes.ts<br/>权重校准 / 推测执行 / 异构算力 / 蒸馏"]
    SRD["@opc/evolution via evolution & self-rd routes<br/>M3 提案实验(硬编码脚本) / M7 自诊断与灰度守护"]
    OPS["@opc/operations via operations & maturity routes<br/>主动任务 / 注意力收件箱 / 商业账本 / DR 与连续性演练"]
  end

  BG -.-x|"NO CALL"| ORG
  BG -.-x|"NO CALL"| OPT
  BG -.-x|"NO TELEMETRY / TRIGGER"| SRD
  BG -.-x|"NO PROACTIVE SCAN / ATTENTION"| OPS
```

---

## 2. 14 项能力完整审计总表（Classification & Root-Cause Matrix）

**能力利用分级定义（`A`–`F`）**：
- **`A`**：已实现且生产路径完整
- **`B`**：已实现但缺少必要配置
- **`C`**：已实现但没有正确接入调用链
- **`D`**：已调用但执行效果不符合预期
- **`E`**：仅存在接口、设计或参考实现
- **`F`**：真实缺少必要能力

**根因分类定义（`Type A`–`Type E`）**：
- **`Type A`**：已有能力未使用（Unused existing capability）
- **`Type B`**：已有能力未正确使用（Misused existing capability）
- **`Type C`**：缺少跨模块闭环（Missing cross-module closure）
- **`Type D`**：受限于配置（Config-limited）
- **`Type E`**：真实缺失（Genuinely missing）

| # | 能力域（Capability） | 分级 | 根因类型 | 实时运行态真实状况 | 关键断裂调用链证据（`file:line`） |
|---:|---|---|---|---|---|
| 1 | **Agent Identity** | **D** | Type B, Type C | `ACTIVE`/`SUSPENDED`/`QUARANTINED`/`RETIRED` 与 `claims_blocked` 已在 `CommandBus` 和 `background-runtime` 强制校验。 | HR `TRIAL` Agent 创建为 `CREATED, active=false` 且 0 授权（`hr-compiler.ts:2279-2283`），导致 `background-runtime.ts:5523`（`amv.state IN ('ACTIVE','TRIAL')`）成不可达死代码；`bus.ts:237-244` 遗漏 `CREATED` 拦截，而 `governance.ts:682` 默认将 `CREATED` 置为 `active=true`。 |
| 2 | **Manifest** | **D** | Type B, Type C, Type E | 仅在抢占步骤前的 `evaluateWorkerFit` 读取以匹配候选 Worker。 | `stepMcpGateway`（`background-runtime.ts:4513-4783`）与 `AgentHarness`（`harness.ts:1638-1717`）**从未执行** `allowed_operations_json`/`pinned_dependencies_json`；角色边界以建议文本塞入优先丢弃的 L8 `scratch`（`background-runtime.ts:5633-5661`）；忽略 `trial_envelope_id`（`L3123-3139`）；编译产物缺 `allowedModels`/`memoryScopes`/`executionTiers`（`hr-compiler.ts:1818-1835`）。 |
| 3 | **HR Compiler** | **C** | Type A, Type C | 运行态调用数为 0；100% 依赖人工 HTTP（`/api/hr/*`）。 | `@opc/org` 仅由 `org-routes.ts:57` 导入；遇 `NO_QUALIFIED_EXECUTOR`（`background-runtime.ts:5546-5553, 5770-5785`）与 `capabilityBlockers`（`founder-desk-routes.ts:3609`）时仅输出中文提示文本，不触发蓝图草案或编译闭环。 |
| 4 | **Context Assembly** | **D** | Type B, Type C | 每步均执行 `assembleEightLayerContext` 并保护 L1–L4 不可丢弃锚点。 | 9 类关键上下文块（角色、反馈、上游产出、澄清答复、附件、MCP 工具目录、记忆、执行 RAG、灰度产物）全塞入 L8 `scratch`（`background-runtime.ts:3224-3275, 3490-3495, 3569, 3795`），溢出时由 `context-assembler.ts:210-215` **最先整块清空**；`inheritedDeliverables`（`founder-threads-routes.ts:3614-3616`）从未被 `background-runtime.ts` 读取。 |
| 5 | **Memory** | **D** | Type B, Type C, Type D, Type E | 双时态读取、`requester ∩ worker` ACL 交集、交付期撤销脱敏均在线运行。 | `ModelDecisionSchema`（`harness.ts:483-521`）与 MCP 网关无 `query_memory`/`propose_memory` 工具；生产默认 `embeddingProvider=undefined`（`index.ts:416-426`）时退化为无相关性过滤的前 5 条 SQL 盲切（`background-runtime.ts:5913-5922`）；记忆注入在易蒸发 L8 `scratch`。 |
| 6 | **RAG** | **D** | Type D, Type E, Type B | Hybrid RAG 与 Execution RAG 均已挂载进 `background-runtime.ts`。 | 未设 `OPC_EMBEDDING_PROVIDER=deterministic` 时默认关闭（`index.ts:416-426`），且 `evolution-routes.ts:636` 隐式实例化造成读写分裂；全仓仅有 64 维 FNV-1a + 12 个硬编码正则的 `DeterministicEmbeddingProvider`（`deterministic-embedding-provider.ts:27-247`）；执行经验仅写 1 行模板废话（`background-runtime.ts:6455-6477`）。 |
| 7 | **Cognitive Engine** | **C** | Type A, Type B, Type C, Type D | 静态 Profile 路由在线；若租户种入配置可调 `selectOptimalCognitiveStrategy`。 | 新租户 0 条 `ACTIVE` 策略（`L6102-6109`）；即便命中策略，运行态也**仅读取** `modelRef`/`profileId`，丢弃 `ragConfig`/`verificationTier`/`reasoningEffort`/`deterministicProgramRef`（`L6178-6245`）；权重校准、推测执行、异构算力、蒸馏 100% 停留在 `optimization-routes.ts:718-1650`。 |
| 8 | **Capability Engine** | **C** | Type C, Type B, Type E | 内置工具、在线外部 MCP/Playwright 与内存态 M3 提升 `Tool` 可调用。 | 启动（`index.ts:336-345`）**从未将 DB `capability_head` 活跃工具回填至 `ManagedMcpGateway`**（重启失忆）；7/8 `CAPABILITY_KINDS` 从未被运行态消费，`founder-desk-routes.ts:3337-3343` 将 `Skill` 误报为可调用 MCP 工具；直接 `publish` 跳过网关同步（`evolution-routes.ts:1011-1038`）；全局单网关无租户隔离。 |
| 9 | **Scheduler** | **D** | Type C, Type B | 1s Tick 负责孤儿预占清理、等待唤醒、配额老化提升、Webhook 与预算预检。 | `background-runtime.ts` 对 `scanProactiveUtcSlot` 零引用；`#executeTick` 在 `#inFlightTick`（`L1870-1879`）下串行 `await` 每个步骤（`L2643-2671`），单步耗时阻塞全服心跳/唤醒/并行 DAG；步骤扫描无防饥饿老化（`L2460`）。 |
| 10 | **Harness** | **D** | Type E, Type C, Type D | `call_tool`、`ask_user`、`complete`、循环检测、JSON 修复与检查点均工作正常。 | `index.ts:485` 无生产 `actionAdapter` → `blockUnconfiguredOutboundDispatch: true`（`background-runtime.ts:3758`）导致审批后恢复执行的 `prepare_action` 必败（`harness.ts:2188-2194`）；`ModelDecisionSchema`（`harness.ts:483-521`）缺失记忆、重规划、交接与结构化无法完成上报原语。 |
| 11 | **Collaboration** | **C** | Type A, Type C, Type E | 支持静态 ≤5 步 DAG、3KB 上游摘要与 T0 自动 SoD 验收。 | 整个 `@opc/org`（LCA/Mailbox/Handoff/跨组织数据放行/Goal&Plan 版本）100% 仅挂 HTTP（`org-routes.ts:57`）；并行分支被串行执行（`background-runtime.ts:2643-2671`）；非 T0 步骤无自主验收 Agent 而卡在 `PENDING_REVIEW`；无动态拆分子任务。 |
| 12 | **Evolution** | **C** | Type C, Type E, Type D | M3 与 M7 流水线存在于 HTTP；运行态步骤前执行 `resolveCanaryRuntimeTarget`。 | 零自动摩擦/自诊断触发；无真实 Codex/AI 编码运行时（`coding-cli-probe.ts` 仅探测；M3/M7 默认硬编码示例脚本）；`index.ts` 未注入 `experimentArmRunner`/`canaryModelGateway`；M3 提升工具重启丢失；运行态**从未在步骤完成后调用 `recordCanaryTelemetryAndGuard`**（自动回滚在真实流量下失效）。 |
| 13 | **Recovery** | **D** | Type C, Type E | 孤儿预占清理、租约过期回收、检查点恢复、等待唤醒、Stop/Rearm 与脑裂纪元锚均在线。 | 重启丢失内存态提升工具与动态外部 MCP 会话，导致检查点恢复步骤报 `NOT_FOUND_OR_FORBIDDEN`；`UNKNOWN` 对账无后台轮询且无 HTTP/CLI 入口；DR 备份/演练/离线重放/连续性演练 100% 手动触发（`operations-routes.ts:1749-1964`）。 |
| 14 | **Goals, Initiatives & Continuous Ops** | **F** | Type E, Type C, Type A | 存在任务级 `goal_version` 及手动 HTTP `initiative_*`/`business_*` 表。 | 缺少持久跨任务 Goal/Objective/KPI 实体（`opc.goal_version.task_id NOT NULL`, `0002:234`）；`proactive_missions` 无后台扫描；`bindInitiativeTask`（`proactive-and-attention.ts:2652-2872`）需手动审批且只建 0 步骤 `DRAFT` 任务；`enqueueAttentionItem` 未接运行态；Founder 无法委派持续运营项目。 |

> **14 项分布统计**：`A = 0` ｜ `B = 0` ｜ `C = 5`（#3, #7, #8, #11, #12）｜ `D = 8`（#1, #2, #4, #5, #6, #9, #10, #13）｜ `E = 0` ｜ `F = 1`（#14）。

---

## 3. 14 项能力逐项深度调用链审计与复用清单

### 1. Agent Identity — 定级：`D` ｜ 根因：`Type B`, `Type C`
- **在线链路**：领域状态枚举 `CREATED | ACTIVE | SUSPENDED | QUARANTINED | RETIRED`（`packages/domain/src/quota.ts:3-9`、`org-lifecycle.ts:166-173`）；`CommandBus.execute()`（`packages/kernel/src/bus.ts:168-244, 430-523`）校验 `principal.active`、`agent_lifecycle` 与有效 `grant_record`；`claimStep()`（`packages/kernel/src/services/tasks.ts:2197-2221`）拒绝 `claims_blocked = true`；`background-runtime.ts:2632-2635, 5510-5513, 2153-2154` 过滤活跃可执行主体；`revokeManifest()`（`packages/org/src/hr-compiler.ts:2888-2950`）原子围栏租约并转 `QUARANTINED`。
- **断裂证据**：
  1. **HR `TRIAL` 死锁（`Type C + Type B`）**：`startManifestTrial()`（`hr-compiler.ts:2279-2308`）创建绑定主体为 `agent_lifecycle = 'CREATED', active = false` 且 **0 条 `grant_record`**（授权推迟到 `activateManifest()`, `L2586-2622`）；但 `background-runtime.ts:5523` 查 `amv.state IN ('ACTIVE','TRIAL')` 时同时硬要求 `p.active = true AND p.agent_lifecycle = 'ACTIVE'`（`L5510-5512`）与 `g_claim.permission = 'step.claim'`（`L5519`），使 `TRIAL` 分支成不可达死代码。
  2. **`CREATED` 态绕过 `CommandBus` 撤销判断（`Type B`）**：`createPrincipal()`（`packages/kernel/src/services/governance.ts:666-682`）默认 `active = input.active ?? (lifecycle !== 'RETIRED')`，而 `bus.ts:237-244` 的 `isAgentExecutionRevoked()` 仅拦截 `SUSPENDED | QUARANTINED | RETIRED`（漏掉 `CREATED`），导致刚创建未激活的 Agent 持 Token 仍可直接调内核写命令。
- **最小复用修复**：复用现有 `hr-compiler.ts`、`bus.ts`、`background-runtime.ts`，将 `CREATED` 纳入 `isAgentExecutionRevoked` 并在 `startManifestTrial` 显式授予受限试用权限（绑定 `trial_envelope_id`）或显式对齐试用执行准入谓词。

### 2. Manifest — 定级：`D` ｜ 根因：`Type B`, `Type C`, `Type E`
- **在线链路**：`background-runtime.ts:5463-5543` 联查 `opc.agent_instance_binding → agent_manifest_version → agent_blueprint_version`，并在 `evaluateWorkerFit()`（`L5571-5631`）抢占前校验 `requiredRoleRef`（`L5586-5593`）与 `required_capabilities_json`/`capability_ref`（`L5595-5613`）。
- **断裂证据**：
  1. **工具发现与调用期零执行（`Type B`）**：`stepMcpGateway.listTools()`（`background-runtime.ts:4513-4526`）与 `callTool()`（`L4541-4783`）及 `AgentHarness.#handleToolCallDecision()`（`harness.ts:1638-1717`）从未过滤或校验 `worker.allowed_operations_json`/`pinned_dependencies_json`，任何已选中 Agent 均可看见并调用全局任意工具（包括 `sandbox.run_script`、`media.process_files`、Playwright 浏览器）。
  2. **角色边界退化为易丢弃提示文本（`Type B`）**：`buildRoleContextBlock()`（`background-runtime.ts:5633-5661`）明写 `"Role boundaries are advisory context only"`（`L5658`）并塞入优先丢弃的 L8 `scratch`（`L3228-3230`）。
  3. **缺少模型/记忆域/执行层级约束（`Type E`）**：`compileManifest()`（`hr-compiler.ts:1818-1835`）仅产出 `allowedOperations`、`pinnedDependencies`、`requiredGrants`、`trialBudgetCapMicroUsd`，缺 `allowedModels`、`memoryScopes`、`executionTiers`。
  4. **忽略 `trial_envelope_id`（`Type A + Type C`）**：`background-runtime.ts:3123-3139` 仅从 `step.envelope_id ?? task.envelope_id ?? first company envelope` 选信封，忽略 `hr-compiler.ts:2286-2308` 委派的 `trial_envelope_id`。
- **最小复用修复**：在既有 `stepMcpGateway` 包装层内直接按已加载的 `worker.allowed_operations_json`/`pinned_dependencies_json` 做工具白名单过滤与调用拦截；消费 `aib.trial_envelope_id`；在 `agent_manifest_version.compiled_spec_json` 渐进扩展模型/记忆域约束。

### 3. HR Compiler — 定级：`C` ｜ 根因：`Type A`, `Type C`
- **在线链路**：`packages/org/src/hr-compiler.ts`（3,574 行）已完整实现蓝图提议/评审、清单编译/评估/试用/激活/弃用/退役/撤销及权限上限检查，但仅暴露于 `apps/server/src/org-routes.ts:1132-1419` 与 `cli.ts:3552`。
- **断裂证据**：
  1. **零运行态导入（`Type A`）**：全仓仅 `org-routes.ts:57` 与 `cli.ts` 导入 `@opc/org`。
  2. **缺角色/能力时仅文本死胡同（`Type C`）**：`NO_QUALIFIED_EXECUTOR`（`background-runtime.ts:5546-5553, 5770-5785`）与 `capabilityBlockers`（`founder-desk-routes.ts:3609`、`founder-threads-routes.ts:3373-3463`）仅返回人工建议文本，不自动生成蓝图提案草案，也不向 Founder Attention Inbox 推审。
  3. **退役第 7 项阻塞未实查（`Type B`）**：`collectAgentRetirementBlockersInTx`（`hr-compiler.ts:1143-1309`）实查前 6 项阻塞，但第 7 项 `unknownDependencies` 默认取可选入参 `0`，未查询 `opc.asset_lineage_edge`。
- **最小复用修复**：复用既有 `proposeBlueprint` + `enqueueAttentionItem`，在 `NO_QUALIFIED_EXECUTOR` / `capabilityBlockers` 触发结构化招聘提案草案（受 SoD 与审批门禁保护），并补齐 `asset_lineage_edge` 退役阻塞实查。

### 4. Context Assembly — 定级：`D` ｜ 根因：`Type B`, `Type C`
- **在线链路**：`AgentHarness` 在每次模型调用前调用 `assembleEightLayerContext()`（`packages/runtime/src/context-assembler.ts:143-321`, `harness.ts:1510-1545`），保护 L1–L4 并按 `L8 scratch → L7 episodicHistory → L6 evidenceRefs → L5 workingState` 裁剪（`L205-269`）。
- **断裂证据**：
  1. **L8 `scratch` 悬崖式全量清空（`Type B`）**：`background-runtime.ts:3224-3275, 3490-3495, 3569, 3795` 将 9 项关键块（灰度产物、角色边界、历史失败与 Founder 反馈、上游完成产出、用户澄清答复、媒体附件清单、可用 MCP 工具目录、授权企业记忆、执行 RAG 经验）全部拼入 L8 `scratch`；而 `context-assembler.ts:210-215` 一旦超限即**先于裁剪 L7 历史消息，整块原子删除整个 L8**！仅需 2–3 次较长工具输出，上述 9 项关键信息即被全部静默蒸发（而 L6 `evidenceRefs` 仅存 `tool:call_1` 占位串，`harness.ts:1525-1531`）。
  2. **追问继承交付物丢失（`Type C`）**：`founder-threads-routes.ts:3614-3616` 将 `inheritedDeliverables` 写入 `task.metadata_json`，但 `background-runtime.ts`（`L2741, L4395-4416`）仅加载父任务附件，从未注入 `inheritedDeliverables`。
  3. **上游摘要过紧且缺组织上下文（`Type B + Type E`）**：上游交接硬限 `MAX_UPSTREAM_HANDOFF_STEPS = 3`、`3,072` 字节（`L134-135, 4120-4245`），且无组织章程/汇报层级上下文。
- **最小复用修复**：**复用既有 `assembleEightLayerContext` 8 层模型，禁止新建第二套组装器**——将角色边界/约束升格至不可丢弃的 L1/L3 合同层，将澄清答复/Founder 反馈/附件清单/MCP 目录/上游交付物分级放入 L5 `workingState` 与 L6 `evidenceRefs`，并对 L8 改为分块优先级裁剪而非全量清空，同时读取 `inheritedDeliverables`。

### 5. Memory — 定级：`D` ｜ 根因：`Type B`, `Type C`, `Type D`, `Type E`
- **在线链路**：`background-runtime.ts:5844-5969` 对非 T0 步骤计算严格 `requester ∩ worker` ACL 交集（`L5862-5890`），有 `embeddingProvider` 时调用 `queryHybridRag()`（`L5894-5911`），否则降级为 `queryBiTemporalMemory()`（`L5913-5924`）；交付读取时 `founder-desk-routes.ts:4241-4344` 复验 ACL 与 `opc.memory_revocation` 实施撤销脱敏。
- **断裂证据**：
  1. **Agent 无主动读写记忆工具（`Type E + Type C`）**：`ModelDecisionSchema`（`harness.ts:483-521`）与 `stepMcpGateway` 均无 `query_memory` / `propose_memory` 工具，记忆写入仅停留在 `evolution-routes.ts:681-815`。
  2. **默认生产配置退化为无相关性盲切（`Type D + Type B`）**：因 `index.ts:416-426` 默认 `embeddingProvider=undefined`，`background-runtime.ts:5913-5922` 以 `limit: 50` 且**零关键词/主题/作用域过滤**查询后盲取前 5 条。
  3. **注入易蒸发 L8（`Type B`）**：记忆块放于 L8 `scratch`（`L3490-3495`）。
- **最小复用修复**：在 `stepMcpGateway` 注册受租户与 ACL 交集约束的虚拟工具 `memory.search` / `memory.propose`（底层直接复用 `packages/evolution/src/memory-rag.ts`），并将记忆上下文迁入受保护的 L6 分级槽位。

### 6. RAG — 定级：`D` ｜ 根因：`Type D`, `Type E`, `Type B`
- **在线链路**：Hybrid RAG（`background-runtime.ts:5894` → `memory-rag.ts:3227`）、Execution RAG 检索（`L5970-6051` → `execution-rag-and-experiments.ts:1507`）与成功/失败回写（`L3823, 3958, 6422-6477`）。
- **断裂证据**：
  1. **默认关闭且路由/运行态不对称（`Type D`）**：`index.ts:416-426` 仅当 `OPC_EMBEDDING_PROVIDER=deterministic` 时构造 `embeddingProvider`；未设时 `background-runtime.ts` 跳过 Hybrid RAG 与 Execution RAG 读写（`L5972-5981, 6422-6424`），而 `evolution-routes.ts:636` 却隐式构造 `DeterministicEmbeddingProvider`。
  2. **唯一实现为哈希玩具向量器（`Type E`）**：全仓仅有 `DeterministicEmbeddingProvider`（`deterministic-embedding-provider.ts:27-247`，64 维 FNV-1a + 12 个硬编码双语正则概念桶），零真实神经/HTTP/本地向量模型实现。
  3. **执行经验回写低信噪比（`Type B`）**：`background-runtime.ts:3960-3975, 6455-6477` 成功时仅记录 1 行模板废话（`步骤「...」完成并提交校验，引用来源 N 条`），缺失有效工具序列与排障要点。
- **最小复用修复**：复用 `EmbeddingProviderPort` 接口新增 `HttpEmbeddingProvider`（支持 OpenAI 兼容 `/v1/embeddings`），统一 `index.ts` 与 `evolution-routes.ts` 构造逻辑，并丰富 `recordExecutionExperience` 结构化摘要。

### 7. Cognitive Engine — 定级：`C` ｜ 根因：`Type A`, `Type B`, `Type C`, `Type D`
- **在线链路**：`selectStaticExecutionProfile()` 兜底运行；`background-runtime.ts:6053-6290` 查询 `opc.cognitive_strategy_profile` 并调用 `selectOptimalCognitiveStrategy()`（`L6154`）；`founder-desk-routes.ts:3580-3866` 执行 8 模式任务理解。
- **断裂证据**：
  1. **零默认策略种子（`Type D`）**：新公司无 `ACTIVE` 策略行，始终回落静态路由（`L3893-3894, 6102-6109`）。
  2. **命中策略大部分参数被丢弃（`Type B`）**：`background-runtime.ts:6178-6245` 仅消费 `modelRef` 与 `profileId`，完全忽略 `ragConfig`（`rrfK`/`maxRetrievalRounds`/`useReranker`/`contextTokenBudget`）、`verificationTier`、`reasoningEffort` 与 `deterministicProgramRef`。
  3. **权重校准 / 推测执行 / 异构算力 / 蒸馏 100% 断链（`Type A + Type C + Type D`）**：`routing-calibration.ts`、`heterogeneous-compute.ts`、`distillation-research.ts` 仅存在于 `optimization-routes.ts:718-1650`；`index.ts` 未注入 `speculativeBranchEvaluator`/`speculativeCostMeter`（`app.ts:69-71`）；运行态从未记录路由反馈观测。
  4. **无形式化 Grounding 引擎（`Type E`）**：仅靠正则引文检查（`background-runtime.ts:6496-6672`）。
- **最小复用修复**：复用 `opc.cognitive_strategy_profile` 与 `routing-calibration.ts`，先将 `ragConfig`/`reasoningEffort`/`verificationTier` 真实贯通至检索、上下文预算和模型调用，并在步骤完成/验证后写回 `recordRoutingFeedbackObservation`（暂不盲目开启未经经济验证的高成本推测/蒸馏）。

### 8. Capability Engine — 定级：`C` ｜ 根因：`Type C`, `Type B`, `Type E`
- **在线链路**：`CAPABILITY_KINDS` 定义 8 类能力（`packages/domain/src/memory-evolution.ts:66-75`）；`ManagedMcpGateway` 注册内置 `text.*`/`sandbox.run_script` 及虚拟工具 `materials.list_and_read`/`media.process_files`；`ExternalMcpManager` 接入外部 stdio/HTTP MCP 与 Playwright 托管浏览器；M3 `decideChangeProposal`（`evolution-pipeline.ts:3457-3474`）向内存网关注册 `Tool`。
- **断裂证据**：
  1. **重启失忆（`Type C`）**：`index.ts:336-345` 启动时新建空 `ManagedMcpGateway`，**从未从 `opc.capability_head` / `capability_version` 回填活跃 `Tool`**；动态连接的外部 MCP 服务器也不持久化（重启即失，形成幽灵工具）。
  2. **7/8 能力类型从未消费 + `Skill` 误报为工具（`Type A + Type C + Type E + Type B`）**：`background-runtime.ts` 从未查询 `opc.capability_head` / `resolvePinnedCapability`；`Skill`/`Workflow`/`Knowledge`/`Strategy`/`Agent`/`Model`/`Runtime` 在执行期完全不被加载；且 `founder-desk-routes.ts:3337-3343` 将 `Skill` 与 `Tool` 一并宣传为可调用 MCP 工具，导致执行时 `NOT_FOUND_OR_FORBIDDEN`。
  3. **直接发布不同步网关（`Type C`）**：`POST /api/capabilities/:capabilityId/publish`（`evolution-routes.ts:1011-1038`）只写 DB 不注册工具；仅 `quarantine` 回调 `unregisterTool`。
  4. **全局单网关跨租户污染（`Type B`）**：`index.ts:336` 全局共享唯一 `ManagedMcpGateway`，公司 A 的提升工具或外部 MCP 连接对公司 B 可见可调，且公司 A 隔离能力会注销公司 B 的同名工具（`evolution-routes.ts:1058-1066`）。
- **最小复用修复**：改造 `ManagedMcpGateway` 为按 `companyId` 隔离作用域（复用既有实现），启动时从 `opc.capability_head` 回填活跃 `Tool`，同步 `publishCapability` 钩子，修正 `founder-desk-routes` 不再误将 `Skill` 暴露为工具，并增加受 Manifest 约束的 `Skill` 指令加载器（对应 v4.0 `LOAD_SKILL`）。

### 9. Scheduler — 定级：`D` ｜ 根因：`Type C`, `Type B`
- **在线链路**：`OpcServerBackgroundRuntime.#executeTick()`（`background-runtime.ts:2204-2728`, 默认 1s）按阶段执行：孤儿预占清理 → `wakeDueWaits` → `promoteQueuedTickets`（含公平老化）→ Webhook Outbox 投递 → 就绪步扫描/依赖校验/预算预检/`AgentHarness` 执行/阻塞诊断。
- **断裂证据**：
  1. **主动 UTC 槽位扫描完全缺席（`Type C + Type A`）**：`background-runtime.ts` 零引用 `scanProactiveUtcSlot` 或 `opc.initiative_head`，主动任务需手工 POST `operations-routes.ts:1519`。
  2. **串行步执行引发严重队头阻塞（`Type B`）**：`#executeTick` 在 `#inFlightTick`（`L1870-1879`）内顺序 `for ... await this.#executeReadyStepCandidate(...)`（`L2643-2671`），单个 45–90s LLM/浏览器步骤阻塞全服的等待唤醒、配额队列提升、Webhook、所有并行 DAG 分支与其他租户。
  3. **无步骤级老化防饥饿（`Type B`）**：`L2460` 仅按 `t.priority DESC, s.created_at ASC` 排序，持续高优任务可永久饿死低优步骤。
- **最小复用修复**：保留唯一 `OpcServerBackgroundRuntime`（**严禁引入第二套调度器**），将 housekeeping tick（等待唤醒/配额提升/Webhook/租约与邮箱 TTL/主动 UTC 槽扫描）与有界并发 Step Worker 池解耦，并复用 `quota.ts` 的老化思想为步骤扫描增加老化加权。

### 10. Harness（`AgentHarness`）— 定级：`D` ｜ 根因：`Type E`, `Type C`, `Type D`
- **在线链路**：`AgentHarness.executeStep()`（`packages/runtime/src/harness.ts:680-2959`）已实现租约抢占与心跳保活、检查点读写、8 层上下文组装、Profile 路由、结构化 JSON 修复、`LoopDetector` 及 4 个决策动作（`call_tool`/`prepare_action`/`ask_user`/`complete`，`L483-521`）。
- **断裂证据**：
  1. **生产 `prepare_action` 审批后必然失败（`Type D + Type E`）**：`index.ts:485` 仅允许测试通过 `overrides.actionAdapter` 注入，生产环境 `actionAdapter === undefined` → `background-runtime.ts:3758` 置 `blockUnconfiguredOutboundDispatch: true` → 审批通过恢复后 `harness.ts:2188-2194` 直接抛 `VALIDATION_ERROR`。
  2. **缺失关键自主动作原语（`Type E + Type C`）**：`ModelDecisionSchema`（`L483-521`）缺乏记忆查询/提案、动态重规划提案、跨组织协作/交接请求、以及结构化无法完成/升级上报原语（Agent 被迫滥用 `ask_user` 或提交失败散文）。
  3. **缺少调用前 Manifest 白名单守卫（`Type B`）**：见能力 #2。
- **最小复用修复**：渐进扩展 `ModelDecisionSchema`（或按 v4.0 16 操作表映射受控虚拟工具），全部复用 `@opc/kernel`、`@opc/org`、`@opc/evolution`、`@opc/operations` 已有命令服务，并在 Founder 批准具体外发通道后实现受限生产 `ExternalActionAdapterPort`。

### 11. Collaboration — 定级：`C` ｜ 根因：`Type A`, `Type C`, `Type E`
- **在线链路**：Founder Desk 仅支持 ≤5 步静态 DAG（`founder-desk-routes.ts:564, 621`）、最多 3 个上游步 × 3KB 摘要（`background-runtime.ts:4120-4245`）以及 T0 确定性自动 SoD 验收（`L3907-3931, 6674-6726`）。
- **断裂证据**：
  1. **整套 `@opc/org` 协作栈 100% 仅挂 HTTP（`Type A + Type C`）**：`routeOrgRequest`、`releaseCrossOrgResult`、`sendAgentMessage`、`prepareHandoff`、`subscribeConsumer`、Goal/Plan 版本控制全部只由 `org-routes.ts:57` 暴露，`replanTask`（`tasks.ts:6211`）甚至绕过 `lca-router.ts` 直接插 `opc.plan_version`。
  2. **无并行 DAG 分支并发执行（`Type B + Type E`）**：受限于 #9 串行 Tick 循环。
  3. **非 T0 步骤无自主验收 Agent（`Type E`）**：`#autoVerifyT0StepIfEligible()` 仅处理 T0，所有 T1–T3 中间步骤停在 `PENDING_REVIEW` 等待人工验收，阻断多步自动流转。
  4. **无 Mailbox/Handoff 后台消费与超时清理（`Type C + Type E`）**：`expireDueMailboxMessages`（`mailbox-handoff.ts:1359`）、`expireDueHandoffs`（`L2196`）、`satisfyConsumer`（`L2728`）全仓 0 生产调用方。
- **最小复用修复**：先在 `background-runtime.ts` 接入 `expireDueMailboxMessages`/`expireDueHandoffs` 与跨组织路由消费，并引入严格遵守 SoD（`verifier !== producer`）的独立非 T0 验收服务/Agent，再通过 Harness 受控操作桥接 `@opc/org` 的 `routeOrgRequest` 与 `prepareHandoff`。

### 12. Evolution — 定级：`C` ｜ 根因：`Type C`, `Type E`, `Type D`
- **在线链路**：M3 能力演化流水线（`evolution-pipeline.ts`）与 M7 受控自研流水线（`self-diagnosis.ts`、`staging-ci-pipeline.ts`、`canary-rollback.ts`）存在于 HTTP；唯一运行态挂钩是 `background-runtime.ts:2743-2889` 执行 `resolveCanaryRuntimeTarget()` 并核验产物哈希。
- **断裂证据**：
  1. **零自动触发闭环（`Type A + Type C`）**：重复失败、高成本或诊断信号不会自动触发 `runSelfDiagnosisScan` 或摩擦提案。
  2. **无真实 Codex / AI 编码适配器（`Type E`）**：`coding-cli-probe.ts:149-166` 仅查宿主机 `PATH`；M3 默认跑硬编码 `NEWS_DEDUPER_BUILDER_SCRIPT`（`sandboxed-coding-runtime.ts:207-255, 700-708`）+ `HOLDOUT_NEWS_BATCH_V1`；M7 默认跑硬编码 `normalize_whitespace`（`staging-ci-pipeline.ts:127-250`）；本地已有 `opc-local/codex:0.172.0-linux-x64` 但 0 引用。
  3. **M7 灰度遥测从未从真实流量写回（`Type C`）**：`background-runtime.ts` 读取灰度目标后，在步骤完成/失败时**从未调用 `recordCanaryTelemetryAndGuard()`**（`canary-rollback.ts:4544`，仅在 `self-rd-routes.ts:1154` 手动调），且 `canaryModelGateway` 在 `index.ts` 未接线（`background-runtime.ts:1538, 1780`），导致灰度自动回滚在真实流量下形同虚设。
  4. **A/B/C 实验与重启复用断链（`Type D + Type C`）**：`index.ts` 未注入 `experimentArmRunner`/`experimentOutputEvaluator`（`app.ts:66-68`），且 M3 提升工具重启即丢。
- **最小复用修复**：先在 `background-runtime.ts` 补齐 `recordCanaryTelemetryAndGuard` 实时回写与启动工具回填（低风险纯接线）；随后按 M0 探针矩阵为 `opc-local/codex:0.172.0-linux-x64` 编写遵守 `CodingRuntimePort` 与 Evolution Firewall 的隔离适配层。

### 13. Recovery — 定级：`D` ｜ 根因：`Type C`, `Type E`
- **在线链路（当前最扎实子系统）**：孤儿预占清理（`background-runtime.ts:2093-2202`）、租约过期与纪元围栏回收（`tasks.ts:2386-2468`）、检查点恢复（`harness.ts:819-899, 1056-1069`）、等待唤醒与心跳保活、`HANDOFF_MARKED → UNKNOWN` 防盲重试（`harness.ts:1763-1796`）、`StopCompany`/`RearmCompany`、`provider_continuity_plan` 降级门禁与外部 `FileExternalEpochAnchor`（`index.ts:448-449`, `bus.ts:295-364`）。
- **断裂证据**：
  1. **重启后工具注册表失忆破坏检查点续跑（`Type C`）**：恢复中的步骤找不到已提升或动态挂载的 MCP 工具。
  2. **`UNKNOWN` 外部动作对账既无后台轮询也无 HTTP/CLI 入口（`Type E + Type C`）**：`reconcileFact`（`actions.ts:3229`）在 `apps/server` 与 `apps/cli` 均无入口，且缺少生产 `actionAdapter` 查询对端状态。
  3. **DR 备份/演练/离线重放/连续性演练纯手动（`Type A + Type C`）**：`operations-routes.ts:1749-1964` 与 `maturity-routes.ts:839-1023` 无周期调度，且 `fallbackModelGateway` 未接线。
- **最小复用修复**：补齐 DB→Gateway 启动回填、暴露 `POST /api/actions/:id/reconcile` 与 `opc action:reconcile` CLI 入口，并增加独立于 `claimStep` 的周期租约过期扫描与计划备份钩子。

### 14. Goals, Initiatives & Continuous Operations — 定级：`F` ｜ 根因：`Type E`, `Type C`, `Type A`
- **已有基础**：任务级 `opc.goal_version`（`0002:231-257`, `task_id NOT NULL`）、M4 `initiative_head`/`policy_revision`/`occurrence`/`task_binding` 与 `attention_item`（`0004:432-685`, `proactive-and-attention.ts`）、商业项目/收入账本（`commercial.ts`, `revenue-and-performance.ts`）。
- **断裂与真实缺失证据**：
  1. **零后台主动任务扫描（`Type A + Type C`）**：`background-runtime.ts` 未导入 `@opc/operations`，活跃 `initiative_head` 永久沉睡。
  2. **提案绑定死胡同（`Type C + Type E`）**：`scanProactiveUtcSlot()`（`proactive-and-attention.ts:2373-2415`）仅记 `PROPOSAL_CANDIDATE_ONLY`；`bindInitiativeTask()`（`L2652-2872`）需人工审批且只插 0 步骤 `DRAFT` 任务（`L2848-2870`），不规划不激活。
  3. **缺少跨任务 Goal/Objective/KPI 持久模型（`Type E`）**：`initiative_policy_revision.goal_ref`（`L1531`）与 `opc.project` 仅存无外键自由文本；Founder Desk 只能派发有限 1–5 步单任务（`founder-desk-routes.ts:564, 621`），无法承接持续多周期运营项目。
  4. **Founder Attention 收件箱未接入运行态（`Type A + Type C`）**：阻塞、澄清、预算耗尽与待验收事件均未写入 `enqueueAttentionItem()`（`proactive-and-attention.ts:3082`）。
- **最小复用修复**：在 M2/M4 推进前，先将运行态关键阻塞/待审批事件接入既有 `enqueueAttentionItem`，并在 `background-runtime.ts` 接入 `scanProactiveUtcSlot`（仍严格遵守 `PROPOSAL_CANDIDATE_ONLY` 门禁）；待 M4/Founder 审批后再通过单一受控增量迁移建设跨任务 Goal/KPI 实体并桥接 `initiative_*` 与 `business_project`。

---

## 4. 跨能力根因汇总（Type A–E Systemic Synthesis）

| 根因类型 | 受影响能力数 | 仓库级系统性模式 |
|---|---:|---|
| **`Type C` — 缺少跨模块闭环** | **13 / 14**（#1–5, #7–14） | **首要系统性病灶**。M2–M7 大量高质量模块按独立 HTTP/契约测试建成，从未接入 `background-runtime.ts`、`AgentHarness` 与 `founder-desk-routes.ts`。 |
| **`Type B` — 已有能力未正确使用** | **10 / 14**（#1, #2, #4–9, #11） | 原语调用方式反而瓦解其设计保障（L8 `scratch` 悬崖清空、Manifest 仅预检不执行、全局非租户 MCP 网关、`Skill` 误报工具、串行 Tick 阻塞、策略参数丢弃）。 |
| **`Type E` — 真实缺失** | **9 / 14**（#2, #5, #6, #8, #10–14） | 单靠接线无法解决的真实能力缺口：神经 Embedding、真实 Codex 编码适配器、生产 `actionAdapter`、Harness 自主动作原语、非 T0 自主验收 Agent、Skill/Workflow 加载器、Manifest 模型/记忆域约束、跨任务 Goal/KPI 持久模型。 |
| **`Type A` — 已有能力未使用** | **6 / 14**（#3, #7, #11, #12, #13, #14） | 已具备生产级数据库护栏与领域逻辑却完全闲置在手动 HTTP 路由后的服务（HR、LCA、Mailbox/Handoff、校准/推测/算力/蒸馏、主动任务、注意力收件箱、DR/连续性演练）。 |
| **`Type D` — 受限于配置** | **5 / 14**（#5, #6, #7, #10, #12） | 生产入口 `apps/server/src/index.ts` 默认将 `embeddingProvider`、`actionAdapter`、`experimentArmRunner`、`speculative*`、`canaryModelGateway` 留空，且无默认策略种子。 |

---

## 5. 最小复用优先修复顺序（Reuse-First Minimal Remediation Order）

> **铁律**：优先**接线与修正在场模块**，严禁新建第二套调度器、第二套上下文组装器、第二套工具网关或绕过 `CommandBus` 的旁路写入。

| 批次 | 优先级 | 核心修复目标 | 复用既有模块（禁止重复造轮子） | 解决能力域 | 是否需 Founder 前置裁决 |
|---|---|---|---|---|---|
| **R1 — 安全与上下文止血** | **P0** | ① 拆分 L8 `scratch`（角色/约束升格 L1/L3，澄清/反馈/附件/上游/工具目录/记忆迁入 L5/L6 分级保留，读取 `inheritedDeliverables`）；② `stepMcpGateway` 强制执行 Manifest 白名单并按 `companyId` 隔离 `ManagedMcpGateway`；③ 补全 `CREATED` 拦截与 HR `TRIAL` 授权/信封闭环。 | `context-assembler.ts`, `background-runtime.ts`, `managed-mcp-gateway.ts`, `bus.ts`, `hr-compiler.ts` | #1, #2, #4, #8 | **否**（纯安全与正确性修复，可逆） |
| **R2 — 运行态解耦与关键运维闭环** | **P0** | ① 将 `#executeTick` 拆为轻量 housekeeping tick + 有界并发 Step Worker 池 + 步骤防饥饿老化；② 启动时从 `opc.capability_head` 回填活跃 `Tool` 并同步 `publishCapability`；③ 暴露 `reconcileFact` 及缺失核心管理 API/CLI；④ 运行态接入 `recordCanaryTelemetryAndGuard` 与 `enqueueAttentionItem`。 | `background-runtime.ts`, `capability-registry.ts`, `actions.ts`, `canary-rollback.ts`, `proactive-and-attention.ts` | #8, #9, #12, #13 | **否**（纯内部可靠性闭环；`reconcileFact` 遵守现有 SoD） |
| **R3 — 真实记忆/向量/认知与 Harness 自主原语** | **P1** | ① 实现标准 HTTP `EmbeddingProviderPort` 并消除 `index.ts`/`evolution-routes.ts` 不对称；② 注册受 ACL 保护的 `memory.search`/`memory.propose` 与 `LOAD_SKILL` 加载器，停止把 `Skill` 误报为工具；③ 消费完整 `CognitiveStrategyRecord` 并写回路由反馈；④ 扩展 `ModelDecisionSchema` 受控原语（重规划提案/交接/结构化上报）。 | `memory-rag.ts`, `execution-rag-and-experiments.ts`, `routing-calibration.ts`, `harness.ts`, `capability-registry.ts` | #5, #6, #7, #8, #10 | **部分需确认**（向量模型供应商选择与预算计费口径） |
| **R4 — 组织协作与非 T0 自主验收闭环** | **P1** | ① `background-runtime.ts` 接入 `expireDueMailboxMessages`/`expireDueHandoffs` 与跨组织路由/交接消费；② `replanTask` 对齐 `lca-router.ts` 消除 `opc.plan_version` 旁路；③ 引入遵守 SoD 的非 T0 独立验收执行流；④ 缺能力时自动起草 HR Blueprint 推审。 | `packages/org/src/*`, `tasks.ts`, `proactive-and-attention.ts` | #3, #11 | **部分需确认**（M2 范围与自主验收策略边界） |
| **R5 — 隔离 Codex R&D、主动运营与生产外发** | **P2** | ① 基于 M0 实探矩阵接入 `opc-local/codex:0.172.0-linux-x64` 替代硬编码脚本；② 后台周期扫描 `scanProactiveUtcSlot`（保持 `PROPOSAL_CANDIDATE_ONLY` 门禁）并设计跨任务 Goal/KPI 实体；③ 在 Founder 批准通道与安全模型后实现生产级 `ExternalActionAdapterPort` 与 PG 非 superuser + RLS 迁移。 | `sandboxed-coding-runtime.ts`, `evolution-pipeline.ts`, `proactive-and-attention.ts`, `docker-sandbox.ts` | #10, #12, #14 | **是（强阻塞）**（需 `Q-04`/`Q-07`/`Q-15`、外发授权、RLS 方案签批） |
