# OPC OS Agent 能力利用率与自主执行深度审计（Agent Capability Utilization Audit — Post-Batch-4）

> **同步镜像声明**：本文档在 `docs/governance/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（PART 12 治理目录）与 `docs/architecture/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（PART 3.4 架构目录）保持**逐字节一致的权威同步镜像**。
>
> **权威性与证据原则（Honesty & Non-Authority Rule）**
> 1. 本文档保留 **Stage 0 基线（`0b1313d`：`A=0, B=0, C=5, D=8, E=0, F=1`）** 作为透明历史对照，并基于 `feat/v4-realignment-stage0-m0` 上 **Batches 1–4**（`d1de30e`、`b886df6`、`7bfcffc` 及 Batch 4 实探/测试）的真实代码调用链与本地 PG16/Docker 实测证据（`EV-06`–`EV-10`）进行诚实复评。
> 2. **零轻信、零越级原则**：保留 **`A = 0`**——任何尚未完成 `opc_dev`/生产非特权 RLS 切换、生产 `ExternalActionAdapterPort`、活体外部供应商自动化回归或真实商业门禁（`REAL_PRODUCTION_BUSINESS = 0`）的能力，**绝不评为 `A`**；仅在核心调用链于本地 PG16 实测闭环且仅缺外部配置/后续阶段签批时谨慎升至 `B`。
> 3. `OPC-OS-v4.0.0-draft` 仍为未签批 `draft/candidate` 基线；本文档为现实诊断与收敛输入，不替代权威规范或运行时数据库权威。

---

## 1. 核心诊断摘要与实时调用链演化真相（Stage 0 → Post-Batch-4）

在 Stage 0 基线（`0b1313d`）时，OPC OS 呈现严重的“控制面深度实现 vs 实时执行链孤岛化”分裂（`A=0, B=0, C=5, D=8, E=0, F=1`）。经过功能分支 `feat/v4-realignment-stage0-m0` 上 **Batches 1–4** 的复用优先收敛（零重复造轮子、零新增第二套调度器/组装器/网关，且全部 3 轮代码交付通过 CrossVerify 独立审查），实时生产主干已完成第一轮结构性止血与闭环接线：

- **安全与上下文止血已落地（Batches 1–2）**：
  - `ContextAssembler`/`AgentHarness` 拆分不可轻易蒸发的 L5（`contextWorkingState`，含活跃 `Skill`）与 L6（`contextEvidenceRefs`，含 DB 核验的 `PASS` `inheritedDeliverables` 与父任务附件），并排除于 schema v1 checkpoint 序列化；
  - 每次工具发现与调用实时重查 DB Manifest 绑定、主体、`grant_record`、租约/守卫/Run；`bus.ts` 与 `actions.ts` 将 `CREATED` 纳入执行撤销拦截并写回滚后持久 `DENY` 审计；
  - `ManagedMcpGateway`（`#companyTools`/`forCompany`、`networkMode='none'`）与 `ExternalMcpManager`（`companyId`、每公司浏览器 `profileDir`、23 项 `STDIO_INHERITED_ENV_ALLOWLIST`、`bindingToken`、单租户 raw stdio opt-in）完成租户隔离，并实现权威 DB `capability_head` 启动回填、发布同步与 `beforeSandboxRun` `FOR SHARE` 校验；`Skill` 从可调用 MCP 工具中剥离；
  - `ReconcileFact` 暴露完整 HTTP/CLI 运维入口；HR 退役 Blocker #7 实查 `opc.asset_lineage_edge`。
- **并发运行态、向量检索、认知策略与受控自主闭环已接线（Batch 3）**：
  - `OpcServerBackgroundRuntime` 解耦为非阻塞双通道 `tickHousekeeping` + 有界并发 `tickSteps` 池（独立定时器异常隔离、未缓存探针重试、无上限 `bigint` tick 锚定防饥饿老化与 SQL 游标重定基）；
  - 可选 `HttpEmbeddingProvider` 上线、全入口向量接线对齐，并通过 `CommandBus.preflightAuthorizeAndCheckReceipt` 确保外部 `embed()` 前完成鉴权/归属/幂等/连续性/停机守卫（PG 事务内零 HTTP）；
  - `@opc/org` 的 `expireDueMailboxMessages`/`expireDueHandoffs` 周期清理、`@opc/operations` 轮转游标主动 UTC 扫描（严守 `PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` Founder Attention 收件箱、M7 `telemetryOnly: true` 灰度遥测写回（`FOR UPDATE` 锁内推导流量，绝不单方扩量）、L5 活跃 `Skill` 三态作用域上限（显式 `[]` = 全拒绝）以及完整 `CognitiveStrategyRecord`（双路 `rrfK`、`maxRetrievalRounds`、确定性 `useReranker`、共享 CJK-aware token 预算、fail-closed `supportsReasoningEffort`、`verificationTier` 路由 + SoD `P2` `VerifyStep` 交接）全部在线生效。
- **仍诚实留存的孤岛与 Founder 阻塞项（不可掩盖）**：
  - **`@opc/org` 协作/HR 执行仍主要在 HTTP 控制面**：除邮箱/交接 TTL 清理已入 `tickHousekeeping` 外，LCA 跨组织路由、交接执行、`replanTask` 计划版本统一、HR 蓝图自动起草与 `TRIAL` 试用激活仍待 M2 接线；
  - **外部执行与生产强隔离仍受 Founder 阻塞**：生产 `ExternalActionAdapterPort` 故意保持 fail-closed 阻断（§7）、`opc-local/codex` 仅完成离线健康/CLI 参数盘点（活体生命周期 `start`..`cleanup` 仍 `unknown`，待 `Q-04`/`Q-07`）、live `opc_dev` 仍 `0/129` RLS（已通过 6 核心表隔离原型 `EV-10`，实库切换待 §6 方案 A/B 签批）；
  - **持续运营实体与高阶优化待后续阶段**：跨任务持久 Goal/Objective/KPI 实体仍缺（M4）；M6 权重校准/推测执行/异构算力/蒸馏及 M4/M5 商业账本/DR/连续性演练仍为 HTTP 控制面。

```mermaid
flowchart LR
  subgraph LIVE["LIVE PRODUCTION EXECUTION PATH (Post-Batch-4 实测在线闭环)"]
    FD["founder-desk-routes.ts / founder-threads-routes.ts<br/>(Verified Parent Binding + 无 Skill 误报)"]
    HK["background-runtime.ts :: tickHousekeeping()<br/>(等待唤醒 / 配额提升 / Webhook /<br/>@opc/org TTL 清理 / 主动 UTC 扫描 / 异常隔离)"]
    ST["background-runtime.ts :: tickSteps()<br/>(有界并发 Worker 池 + bigint 防饥饿老化)"]
    AH["AgentHarness<br/>(4 动作 + Live DB Manifest/Grant 守卫 +<br/>supportsReasoningEffort + P2 VerifyStep 交接)"]
    CA["ContextAssembler<br/>(L1-L4 不可丢弃 + L5 工作态/活跃Skill +<br/>L6 证据/交付物/记忆 + CJK 共享预算)"]
    MCP["Tenant-Scoped ManagedMcpGateway + ExternalMcpManager<br/>(companyId 隔离 / DB 能力头回填 / networkMode=none /<br/>23-var env allowlist / bindingToken)"]
    KN["@opc/kernel CommandBus<br/>(preflightAuthorizeAndCheckReceipt 鉴权前置 /<br/>CREATED 撤销+DENY审计 / ReconcileFact HTTP+CLI)"]
    EMB["Opt-in HttpEmbeddingProvider +<br/>Canonical CognitiveStrategyRecord<br/>(rrfK / multi-round / reranker / verificationTier)"]
    OPS_L["@opc/operations (已接线子集)<br/>scanProactiveUtcSlot (PROPOSAL_CANDIDATE_ONLY) +<br/>Deduplicated P1/P2 Attention Inbox"]
    CAN_L["M7 Canary Writeback<br/>recordCanaryTelemetryAndGuard (telemetryOnly=true)"]
    FD -->|"createTask / clarification"| KN
    HK --> KN
    HK --> OPS_L
    ST --> KN
    ST --> AH
    AH --> CA
    AH --> MCP
    ST --> EMB
    ST --> CAN_L
    ST --> OPS_L
  end

  subgraph SILOS["REMAINING HTTP-ONLY SILOS / FOUNDER-BLOCKED"]
    ORG["@opc/org (M2 待接运行态)<br/>HR 自动起草 / TRIAL 试用激活 /<br/>LCA 路由与交接执行 / Goal&Plan 版本"]
    OPT["@opc/evolution (条件 M6)<br/>权重校准 / 推测执行 / 异构算力 / 蒸馏"]
    SRD["M3/M7 活体编码与 A/B/C (待 Q-04/Q-10)<br/>opc-local/codex 活体生命周期 / experimentArmRunner"]
    OPS_S["@opc/operations (M4/M5 待签批)<br/>跨任务 Goal/KPI / 商业账本 / DR 与连续性演练 / 生产 actionAdapter"]
  end

  ST -.-x|"M2 待接线"| ORG
  ST -.-x|"条件阶段"| OPT
  ST -.-x|"Founder-Blocked (Q-04/Q-07)"| SRD
  HK -.-x|"M4/Founder-Blocked"| OPS_S
```

---

## 2. 14 项能力完整审计总表（Stage 0 → Post-Batch-4 对照矩阵）

**能力利用分级定义（`A`–`F`，沿用 Stage 0 严格口径）**：
- **`A`**：已实现且生产路径完整（含真实生产强隔离/活体供应商/商业门禁，当前严格 **`0`**）
- **`B`**：已实现且核心实时路径已接线验证，但缺少生产级外部配置、签批门禁或高阶扩展
- **`C`**：已实现但主体仍未接入实时调用链
- **`D`**：已调用但执行效果尚未满足完整端到端预期
- **`E`**：仅存在接口、设计或参考实现
- **`F`**：真实缺少必要能力

**根因分类定义（`Type A`–`Type E`）**：
- **`Type A`**：已有能力未使用（Unused existing capability）
- **`Type B`**：已有能力未正确使用（Misused existing capability）
- **`Type C`**：缺少跨模块闭环（Missing cross-module closure）
- **`Type D`**：受限于配置（Config-limited）
- **`Type E`**：真实缺失（Genuinely missing）

| # | 能力域（Capability） | Stage 0 基线 | **Post-Batch-4 分级** | 剩余根因类型 | Batches 1–4 已闭环实证 | 仍阻碍晋升 `A` 的诚实残余缺口 |
|---:|---|:-:|:-:|-|-|-|
| 1 | **Agent Identity** | `D` | **`B`** | Type C, Type D | Batch 2 `bus.ts`/`actions.ts` 将 `CREATED` 纳入执行撤销拦截并持久记录回滚后 `DENY` 审计；Batch 1 每次工具调用实时重查 DB 主体/租约/守卫/Run/授权（`EV-06`/`EV-07`）。 | HR `startManifestTrial` 仍创建 `CREATED, active=false` 且 0 授权（`TRIAL` 试用待 M2 对齐）；缺 `opc.agent_session` 表；实库非特权 PG RLS 切换待 Founder §6 签批。 |
| 2 | **Manifest** | `D` | **`B`** | Type C, Type E | Batch 1 每次工具发现与 `callTool` 实时重查 DB Manifest 绑定并硬拒绝越权工具（`orchestration-e2e` 26/26 PASS）；Batch 3 对 L5 活跃 `Skill` 强制校验三态 `scope_ceiling_json.allowedScopes`（`[]` = 全拒绝）。 | 仍未在运行态消费 `trial_envelope_id`；`compileManifest` 仍缺 `allowedModels`/`memoryScopes`/`executionTiers` 扩展字段；缺 `opc.execution_manifest` 不可变快照表。 |
| 3 | **HR Compiler** | `C` | **`C`** | Type A, Type C | Batch 2 关闭退役 Blocker #7：实查 `opc.asset_lineage_edge`（`packages/org/src/hr-compiler.ts:1280-1304`）。 | 主体仍 100% 依赖手动 HTTP（`/api/hr/*`）；遇 `NO_QUALIFIED_EXECUTOR`/`capabilityBlockers` 仍仅输出建议文本，不自动起草蓝图提案推审。 |
| 4 | **Context Assembly** | `D` | **`B`** | Type E, Type D | Batch 1 拆分 L5（`contextWorkingState`）与 L6（`contextEvidenceRefs`）抗裁剪且不污染 schema v1 checkpoint，统一 `#resolveAuthorizedParentTaskId` 服务 `PASS` `inheritedDeliverables` 与父任务媒体；Batch 3 接入 L5 活跃 `Skill` 与共享 CJK-aware `defaultEstimateTokens` 预算。 | 缺持久化 `agent_context_snapshot` 表与可验证压缩锚点（`CTX-003`/`AGX-005`）；缺组织章程 L2 上下文与全序列精确分词器（`COG-01`）。 |
| 5 | **Memory** | `D` | **`B`** | Type D, Type E | 记忆已迁出易蒸发 L8 驻留 L6、应用跨记忆/经验共享 token 预算；Batch 3 上线可选 `HttpEmbeddingProvider`、统一全入口注入，并在外部 `embed()` 前通过 `CommandBus.preflightAuthorizeAndCheckReceipt` 完成鉴权/归属/幂等/连续性守卫。 | 生产神经向量模型需 opt-in 配置并待 Founder `Q-09` 预算/评测签批；`AgentHarness` 仍无交互式 `memory.search`/`memory.propose` 动作；实库 PG RLS 待签批。 |
| 6 | **RAG** | `D` | **`B`** | Type D, Type E | Batch 3 落地 `HttpEmbeddingProvider`（64 维 `strict`/`truncate_l2`/`folded_l2`、fail-closed 无密钥/响应体泄漏），消除 `index.ts`/`evolution-routes.ts` 接线分裂，贯通 `rrfK`（双路 RRF）、`maxRetrievalRounds`（含 0-skip 与多轮）与确定性 `useReranker`。 | 默认需运维显式配置 `OPC_EMBEDDING_PROVIDER=http` 且待 Founder 批复 `Q-09` 中文评测集与供应商；执行经验蒸馏摘要仍可进一步丰富。 |
| 7 | **Cognitive Engine** | `C` | **`B`** | Type A, Type D | Batch 3 完整贯通 `CognitiveStrategyRecord`（双路 `rrfK`、`maxRetrievalRounds`、确定性 `useReranker`、共享 token 预算、每模型 fail-closed `supportsReasoningEffort`、`verificationTier` 路由 + SoD `P2` `VerifyStep` 交接）。 | 新租户默认 0 条 `ACTIVE` 策略种子；M6 权重校准、推测执行、异构算力、蒸馏仍停留在 `optimization-routes.ts`（条件工作包）；`deterministicProgramRef` 待接入。 |
| 8 | **Capability Engine** | `C` | **`B`** | Type E, Type C | Batch 2 实现租户隔离 `ManagedMcpGateway`/`ExternalMcpManager`、权威 DB 能力头启动回填/同步与 `beforeSandboxRun` `FOR SHARE` 校验，从 MCP 目录移除 `Skill`；Batch 3 实现 L5 活跃 `Skill` 加载与三态作用域上限校验。 | 动态外部 MCP 配置跨重启 DB 持久化待补充；其余 6/8 `CAPABILITY_KINDS`（`Workflow`/`Knowledge`/`Strategy`/`Agent`/`Model`/`Runtime`）尚未在运行态直接执行。 |
| 9 | **Scheduler** | `D` | **`B`** | Type E, Type C | Batch 3 解耦双通道非阻塞 `tickHousekeeping` + 有界并发 `tickSteps` 池、独立定时器错误隔离、未缓存探针重试、无上限 `bigint` tick 锚定步骤防饥饿老化（含 SQL 游标重定基）、Mailbox/Handoff TTL 清理与主动 UTC 扫描。 | 缺独立于 `claimStep` 的周期租约过期收割器；缺异构 GPU/验收保留容量池（`SCH-002`/`FT-17`）与依赖优先级继承（`SCH-006`）。 |
| 10 | **Harness (`AgentHarness`)** | `D` | **`B`** | Type D, Type E | Batch 1/3 补齐工具调用前实时 DB Manifest/授权/租约守卫、L5/L6 抗裁剪、每模型 fail-closed `supportsReasoningEffort` 与 `verificationTier` 交接；`call_tool`/`ask_user`/`complete`/循环检测/检查点均实测稳定。 | 生产 `ExternalActionAdapterPort` 故意保持未接线（`blockUnconfiguredOutboundDispatch: true`，受 Founder §7 阻塞）；`ModelDecisionSchema` 仍仅 4/16 动作。 |
| 11 | **Collaboration** | `C` | **`C`** | Type A, Type C, Type E | Batch 3 接入 `@opc/org` `expireDueMailboxMessages`/`expireDueHandoffs` 后台清理、并发执行并行 DAG 步骤，并将非 T0 验收路由至保持 SoD 的去重 `P2` Founder Attention 收件箱。 | `routeOrgRequest`、`releaseCrossOrgResult`、`sendAgentMessage`、`prepareHandoff`、`satisfyConsumer` 及 `lca-router` 计划激活仍为 HTTP 孤岛；`replanTask` 仍直写 `opc.plan_version`；缺非 T0 自主 SoD 验收 Agent。 |
| 12 | **Evolution** | `C` | **`C`** | Type C, Type E, Type D | Batch 2 闭环 M3 提升工具重启回填/租户隔离/同租户 R&D 血缘；Batch 3 接入 M7 `telemetryOnly: true` `recordCanaryTelemetryAndGuard` 真实流量写回（`FOR UPDATE` 锁内推导）；Batch 1/4 完成离线 `codex-cli 0.172.0` 健康与 CLI 参数盘点。 | 仍 0 自动摩擦/自诊断触发；活体 `opc-local/codex` 执行生命周期仍 `unknown`（受 Founder `Q-04`/`Q-07` 阻塞，默认仍为硬编码构建脚本）；`experimentArmRunner`/`canaryModelGateway` 未在生产接线。 |
| 13 | **Recovery** | `D` | **`B`** | Type D, Type C | Batch 2 彻底闭环重启工具失忆（DB 回填）与 `ReconcileFact` HTTP/CLI 运维入口；Batch 4 新增显式 `FT-01`–`FT-09`（9/9 PASS）与 6 核心表非特权强制 RLS 原型（1/1 PASS）。 | 生产外部 `actionAdapter` 查询对端状态受 Founder §7 阻塞；动态外部 MCP 会话重启不持久；跨机单调 `recovery_epoch` 外部锚、计划 DR 演练与 `fallbackModelGateway` 仍待 M4/M5。 |
| 14 | **Goals, Initiatives & Continuous Ops** | `F` | **`D`** | Type E, Type C | Batch 3 接入轮转游标主动 UTC 扫描（`scanProactiveUtcSlot`，严守 `PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` Founder Attention 收件箱（严格收件人绑定与 `actionIntentId`/`clarificationId` 独立去重），已摆脱 `F` 空白态。 | **仍缺跨任务持久 Goal/Objective/KPI 实体**（`opc.goal_version.task_id NOT NULL` 仅任务级）；`bindInitiativeTask` 仍需人工审批且仅建 0 步 `DRAFT` 任务，无法承接多周期持续经营项目（M4 范围）。 |

> **14 项分布统计演化（严格零虚标）**：
> - **Stage 0 基线（`0b1313d`）**：`A = 0` ｜ `B = 0` ｜ `C = 5`（#3, #7, #8, #11, #12）｜ `D = 8`（#1, #2, #4, #5, #6, #9, #10, #13）｜ `E = 0` ｜ `F = 1`（#14）。
> - **Post-Batch-4（`feat/v4-realignment-stage0-m0`）**：**`A = 0`** ｜ **`B = 10`**（#1, #2, #4, #5, #6, #7, #8, #9, #10, #13）｜ **`C = 3`**（#3, #11, #12）｜ **`D = 1`**（#14）｜ **`E = 0`** ｜ **`F = 0`**。

---

## 3. 14 项能力逐项调用链实况与残余修复清单（Post-Batch-4）

### 1. Agent Identity — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type C`, `Type D`
- **已闭环在线链路**：`CommandBus`（`packages/kernel/src/bus.ts`）与 `actions.ts` 现已将 `CREATED | SUSPENDED | QUARANTINED | RETIRED` 全部纳入执行撤销阻断，并在事务回滚后持久写入 `DENY` 审计（`b886df6`）；每次工具发现/调用均在 `background-runtime.ts` 实时重查 DB 主体状态、租约、守卫、Run 与 `grant_record`（`d1de30e`）。
- **残余缺口**：HR `startManifestTrial()`（`packages/org/src/hr-compiler.ts:2279-2308`）仍创建 `CREATED, active=false` 且 0 授权（需 M2 对齐试用权限与准入谓词）；缺少 `opc.agent_session` 表；真实 `opc_dev`/生产非特权 PG RLS 角色切换待 Founder §6 签批。

### 2. Manifest — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type C`, `Type E`
- **已闭环在线链路**：`stepMcpGateway` 现按实时 DB Manifest 绑定强制过滤可见工具并拦截越权 `call_tool`（`FORBIDDEN`），中途调用 `revokeManifest` 或 `grant_record` 过期可立即阻断后续工具执行（`d1de30e`，`orchestration-e2e.test.ts` 26/26 PASS）；L5 活跃 `Skill` 加载强制执行 `scope_ceiling_json.allowedScopes` 三态语义（`7bfcffc`）。
- **残余缺口**：运行态尚未优先消费 `aib.trial_envelope_id`；`compileManifest()` 仍缺 `allowedModels`/`memoryScopes`/`executionTiers` 约束字段；缺不可变 `opc.execution_manifest` 快照实体。

### 3. HR Compiler — Stage 0: `C` → **Post-Batch-4: `C`** ｜ 残余根因：`Type A`, `Type C`
- **已闭环项**：Batch 2（`b886df6`）已在 `packages/org/src/hr-compiler.ts:1280-1304` 实查 `opc.asset_lineage_edge`（`USES`/`DERIVED_FROM`），关闭退役 Blocker #7 恒默认 `0` 的漏洞。
- **残余缺口**：`proposeBlueprint`/`compileManifest`/`startManifestTrial` 仍 100% 停留在手动 HTTP（`/api/hr/*`），`NO_QUALIFIED_EXECUTOR` 与 `capabilityBlockers` 仍仅返回文本建议，未触发受审蓝图草案闭环（保留 `C`）。

### 4. Context Assembly — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type E`, `Type D`
- **已闭环在线链路**：Batch 1（`d1de30e`）将运营工作态与证据/交付物/附件分别迁入 L5（`contextWorkingState`）与 L6（`contextEvidenceRefs`），排除于 schema v1 checkpoint，并统一 DB 核验 `#resolveAuthorizedParentTaskId`（`apps/server/src/background-runtime.ts:5735`）同时服务 `PASS` `inheritedDeliverables` 与父任务媒体；Batch 3（`7bfcffc`）新增 L5 活跃 `Skill` 加载与跨记忆/经验共享的 `defaultEstimateTokens`（含 CJK 估算）。
- **残余缺口**：缺少持久化 `agent_context_snapshot` 表、可验证压缩锚点（`CTX-003`/`AGX-005`）、组织章程 L2 层与全序列精确分词器（`COG-01`）。

### 5. Memory — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type D`, `Type E`
- **已闭环在线链路**：双时态读取、`requester ∩ worker` ACL 交集、交付期撤销脱敏、L6 驻留与共享 CJK-aware 预算全部在线；Batch 3（`7bfcffc`）统一全入口向量提供者注入并新增 `CommandBus.preflightAuthorizeAndCheckReceipt` 确保外部 `embed()` 前完成鉴权/归属/幂等/连续性/停机/撤销守卫（PG 事务内零 HTTP）。
- **残余缺口**：仍需运维显式配置 `OPC_EMBEDDING_PROVIDER=http` 及 Founder 批复 `Q-09` 向量供应商；Agent 仍缺少主动 `memory.search`/`memory.propose` 工具；实库 PG RLS 待签批。

### 6. RAG — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type D`, `Type E`
- **已闭环在线链路**：Batch 3（`7bfcffc`）实现可选 `HttpEmbeddingProvider`（`packages/gateway/src/embedding/http-embedding-provider.ts`，64 维 `strict`/`truncate_l2`/`folded_l2`、fail-closed 无响应体/密钥泄漏、`transport: 'local' | 'external'`），消除 `index.ts` 与 `evolution-routes.ts` 接线不对称，并贯通双路 `rrfK`、`maxRetrievalRounds`（含 0-skip 与多轮）及确定性 `useReranker`。
- **残余缺口**：生产启用神经向量模型仍待 Founder `Q-09` 选型与中文留出评测集验证；`recordExecutionExperience` 蒸馏摘要仍可进一步增强。

### 7. Cognitive Engine — Stage 0: `C` → **Post-Batch-4: `B`** ｜ 残余根因：`Type A`, `Type D`
- **已闭环在线链路**：Batch 3（`7bfcffc`）完整贯通 `CognitiveStrategyRecord`：双路 `rrfK`、`maxRetrievalRounds`、确定性 `useReranker`、共享 token 预算、每模型 fail-closed `supportsReasoningEffort` 能力表（`packages/gateway/src/model/model-catalog.ts` & `http-model-gateway.ts`）、结果关联的 `verificationTier` 路由与保持 SoD 的 `P2` `VerifyStep` 交接。
- **残余缺口**：新租户默认 0 条 `ACTIVE` 策略种子；`deterministicProgramRef` 及 M6 `routing-calibration.ts`/`heterogeneous-compute.ts`/`distillation-research.ts`/推测执行仍停留在条件 HTTP 路由（`optimization-routes.ts`）。

### 8. Capability Engine — Stage 0: `C` → **Post-Batch-4: `B`** ｜ 残余根因：`Type E`, `Type C`
- **已闭环在线链路**：Batch 2（`b886df6`）实现 `ManagedMcpGateway` 按公司隔离（`#companyTools`/`forCompany`、`networkMode='none'`）、`ExternalMcpManager` 租户隔离（每公司浏览器 `profileDir`、23 项 `STDIO_INHERITED_ENV_ALLOWLIST`、`bindingToken`、单租户 raw stdio opt-in）、权威 DB 能力头启动回填与发布同步（`reconcileCapabilityHeadToGateway`/`hydratePromotedToolsFromDb`/`beforeSandboxRun` `FOR SHARE` 校验、严格 `artifact_ref`/`content_hash` 与同租户 R&D 血缘），并将 `Skill` 从 MCP 工具目录移除；Batch 3（`7bfcffc`）接入 L5 活跃 `Skill` 加载（强制三态 `scope_ceiling_json.allowedScopes`）。
- **残余缺口**：动态外部 MCP 服务器配置跨重启 DB 持久化待补充；其余 6/8 能力类型（`Workflow`/`Knowledge`/`Strategy`/`Agent`/`Model`/`Runtime`）尚未在运行态直接执行。

### 9. Scheduler — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type E`, `Type C`
- **已闭环在线链路**：Batch 3（`7bfcffc`）在唯一 `OpcServerBackgroundRuntime` 内解耦 `tickHousekeeping` 与有界并发 `tickSteps` Worker 池（`apps/server/src/background-runtime.ts:2390-2458`），带独立定时器错误隔离、未缓存探针重试、无上限 `bigint` tick 锚定步骤老化（含 SQL 游标重定基），并在 housekeeping 周期驱动等待唤醒、配额提升、Webhook、Mailbox/Handoff TTL 清理与主动 UTC 任务扫描。
- **残余缺口**：租约过期仍主要在 `claimStep`/孤儿清理触发（缺独立后台收割器）；缺异构 GPU/验收保留容量池（`SCH-002`/`FT-17`）与依赖优先级继承（`SCH-006`）。

### 10. Harness（`AgentHarness`）— Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type D`, `Type E`
- **已闭环在线链路**：`AgentHarness` 结合 `stepMcpGateway` 实时 DB Manifest/授权/租约重查、L5/L6 抗裁剪、fail-closed `supportsReasoningEffort` 与 `verificationTier` 交接，完整支撑 `call_tool`/`ask_user`/`complete`、循环检测、JSON 修复与检查点恢复。
- **残余缺口**：生产 `index.ts` 故意未接线 `ExternalActionAdapterPort`（`blockUnconfiguredOutboundDispatch: true`，待 Founder §7 签批）；`ModelDecisionSchema` 仍仅 4/16 操作，缺记忆查写、重规划、交接与结构化无法完成上报原语。

### 11. Collaboration — Stage 0: `C` → **Post-Batch-4: `C`** ｜ 残余根因：`Type A`, `Type C`, `Type E`
- **已闭环进展**：Batch 3（`7bfcffc`）已将 `@opc/org` 的 `expireDueMailboxMessages` 与 `expireDueHandoffs` 接入 `tickHousekeeping`，通过有界并发 `tickSteps` 消除并行 DAG 分支串行阻塞，并将非 T0 `verificationTier` 步骤路由至保持 SoD 的去重 `P2` Founder Attention 收件箱。
- **残余缺口**：跨组织 LCA 路由（`routeOrgRequest`/`releaseCrossOrgResult`）、邮箱消息消费与交接执行（`prepareHandoff`/`satisfyConsumer`）仍仅挂在 `org-routes.ts`；`replanTask` 仍直写 `opc.plan_version`；仍缺非 T0 自主 SoD 验收 Agent（保留 `C`）。

### 12. Evolution — Stage 0: `C` → **Post-Batch-4: `C`** ｜ 残余根因：`Type C`, `Type E`, `Type D`
- **已闭环进展**：Batch 2（`b886df6`）闭环 M3 提升工具重启持久回填与同租户血缘校验；Batch 3（`7bfcffc`）在 `background-runtime.ts:9918` 接入 M7 `recordCanaryTelemetryAndGuard(..., { telemetryOnly: true })` 实时遥测写回（`FOR UPDATE` 锁内推导流量，绝不单方面扩量）；Batch 1/4（`EV-06`/`EV-09`）完成离线 `opc-local/codex:0.172.0-linux-x64` 健康探测与 CLI 参数盘点。
- **残余缺口**：仍零自动摩擦/自诊断触发；活体 Codex 执行生命周期仍 `unknown`（待 `Q-04`/`Q-07` Founder 签批，默认仍用硬编码构建脚本）；`experimentArmRunner`/`experimentOutputEvaluator`/`canaryModelGateway` 仍未在生产接线（保留 `C`）。

### 13. Recovery — Stage 0: `D` → **Post-Batch-4: `B`** ｜ 残余根因：`Type D`, `Type C`
- **已闭环在线链路**：原有孤儿预占清理、租约/围栏、检查点、Wait Anchor、Stop/Rearm、连续性降级与 `FileExternalEpochAnchor` 均稳健运行；Batch 2（`b886df6`）彻底修复重启工具失忆并补齐 `ReconcileFact` HTTP/CLI 运维入口；Batch 4（`EV-10`）通过显式 `FT-01`–`FT-09`（9/9 PASS）与 6 核心表非特权强制 RLS 隔离原型（1/1 PASS）。
- **残余缺口**：生产外部对端状态查询依赖未签批的 `actionAdapter`；动态外部 MCP 会话重启不持久；跨机单调 `recovery_epoch` 外部锚、计划 DR 演练与 `fallbackModelGateway` 待 M4/M5。

### 14. Goals, Initiatives & Continuous Operations — Stage 0: `F` → **Post-Batch-4: `D`** ｜ 残余根因：`Type E`, `Type C`
- **已闭环进展**：Batch 3（`7bfcffc`）在 `background-runtime.ts` 接入轮转游标主动 UTC 扫描器（`scanProactiveUtcSlot`，严守 `PROPOSAL_CANDIDATE_ONLY` 门禁）与去重 `P1`/`P2` Founder Attention 收件箱（严格绑定 `BootstrapCompany` 回执或经校验 `attentionRecipientByCompany`，按 `actionIntentId`/`clarificationId` 独立去重），打破 Stage 0 的零运行态接入僵局（`F → D`）。
- **残余缺口**：仍缺少跨任务持久 Goal/Objective/KPI 实体（`opc.goal_version.task_id NOT NULL` 仅任务级且为死表）；`bindInitiativeTask` 仍需人工审批且只建 0 步 `DRAFT` 任务，无法端到端承接持续多周期经营项目（留待 M4 增量迁移与 Founder 签批）。

---

## 4. 跨能力根因汇总（Post-Batch-4 Systemic Synthesis）

| 根因类型 | Stage 0 受影响数 | **Post-Batch-4 受影响数** | 当前系统性现状 |
|---|---:|---:|---|
| **`Type C` — 缺少跨模块闭环** | 13 / 14 | **8 / 14**（#1–3, #8, #9, #11, #12, #14） | Batches 1–3 已打通上下文/Manifest/MCP 回填/双通道调度/TTL 清理/主动扫描/注意力收件箱/M7 灰度遥测；残余断链主要集中在 M2 `@opc/org` 协作与 HR、M3 活体演化触发及 M4 持续目标。 |
| **`Type E` — 真实缺失** | 9 / 14 | **10 / 14**（#2, #4–6, #8–12, #14） | 随接线债大幅收敛，剩余真实缺失更加清晰：活体 Codex 适配层（`Q-04`）、持久跨任务 Goal/KPI 实体、上下文快照/压缩锚点、非 T0 自主 SoD 验收 Agent、Harness 扩展动作原语、外部 MCP 持久化与多能力类型执行器。 |
| **`Type D` — 受限于配置 / 签批** | 5 / 14 | **8 / 14**（#1, #4–7, #10, #12, #13） | 生产 `ExternalActionAdapterPort`、神经 `HttpEmbeddingProvider` 供应商（`Q-09`）、实库 PG 非特权 RLS（§6）、默认租户策略种子、活体 Codex（`Q-04`/`Q-07`）与 `fallbackModelGateway` 现均为受控配置/Founder 签批边界。 |
| **`Type A` — 已有能力未使用** | 6 / 14 | **3 / 14**（#3, #7, #11） | 从 6 项收敛至 3 项：主要剩余 HR Compiler 自动起草、`@opc/org` LCA/交接与条件 M6 优化模块。 |
| **`Type B` — 已有能力未正确使用** | 10 / 14 | **0 / 14（核心误用已止血）** | Stage 0 的 10 项误用（L8 悬崖清空、Manifest 绕过、全局非租户 MCP、`Skill` 误报工具、串行 Tick 队头阻塞、策略参数丢弃、`CREATED` 遗漏、HR Blocker #7 默认 0、向量接线分裂、沙盒 `networkMode` 冲突）已在 Batches 1–3 全面止血。 |

---

## 5. 最小复用优先修复顺序进展（Reuse-First Remediation Tracker）

> **铁律验证**：Batches 1–4 全程复用既有 `assembleEightLayerContext`、`OpcServerBackgroundRuntime`、`ManagedMcpGateway`、`CommandBus`、`@opc/org`、`@opc/evolution`、`@opc/operations`，**零新建第二套调度器/上下文组装器/工具网关，零绕过 `CommandBus`**。

| 批次 | 优先级 | 核心修复目标 | Post-Batch-4 执行状态 | 覆盖能力域 | Founder 前置裁决边界 |
|---|---|---|---|---|---|
| **R1 — 安全与上下文止血** | **P0** | ① L5/L6 分层与 `inheritedDeliverables`/父媒体统一 DB 核验；② `stepMcpGateway` 实时 DB Manifest/授权/租约守卫与 `companyId` 隔离 MCP；③ `CREATED` 撤销与回滚后 `DENY` 审计。 | **`COMPLETED`（Batch 1 `d1de30e` + Batch 2 `b886df6`）** *(注：HR `TRIAL` 试用授权与 `trial_envelope_id` 延至 R4/M2)* | #1, #2, #4, #8 | 无需前置裁决（已验证可逆） |
| **R2 — 运行态解耦与关键运维闭环** | **P0** | ① 双通道非阻塞 `tickHousekeeping` + 有界并发 `tickSteps` + `bigint` 防饥饿老化；② DB `capability_head` 启动回填与发布同步；③ `ReconcileFact` HTTP/CLI；④ M7 `telemetryOnly` 灰度写回与 `P1`/`P2` 注意力收件箱。 | **`COMPLETED`（Batch 2 `b886df6` + Batch 3 `7bfcffc`）** | #8, #9, #12, #13, #14 | 无需前置裁决（已验证可逆） |
| **R3 — 向量检索、技能作用域与认知策略闭环** | **P1** | ① 可选 `HttpEmbeddingProvider` + 全入口接线对齐 + 鉴权前置守卫；② L5 活跃 `Skill` 三态作用域加载与 MCP 目录分离；③ 完整消费 `CognitiveStrategyRecord`（双路 `rrfK`/多轮/重排/CJK 预算/`supportsReasoningEffort`/`verificationTier`）。 | **`COMPLETED`（核心代码与接线，Batch 3 `7bfcffc`）** *(注：交互式 Harness 记忆/重规划动作与生产神经向量供应商待 R4/`Q-09`)* | #5, #6, #7, #8, #10 | 生产神经向量供应商与预算需 `Q-09` 确认 |
| **R4 — 组织协作、HR `TRIAL` 与非 T0 自主验收闭环** | **P1** | ① `@opc/org` TTL 清理已入 `tickHousekeeping`（Batch 3 完成）+ HR Blocker #7 `asset_lineage_edge` 已闭环（Batch 2 完成）；② 待完成：LCA 路由/交接消费、`replanTask` 对齐 `lca-router`、HR `TRIAL` 试用与 `trial_envelope_id`、非 T0 独立 SoD 验收 Agent、缺能力蓝图自动起草。 | **`IN_PROGRESS`（TTL 与 Blocker #7 已完；主体待 M2）** | #1, #2, #3, #11 | 部分需 M2 策略边界确认 |
| **R5 — 实库 PG RLS、活体 Codex R&D、持续 Goal/KPI 与生产外发** | **P2 / BLOCKED** | ① M0 13-SQL 探针、6 表 RLS 原型、离线 Codex 参数盘点与 `FT-01`–`FT-09` 已完（Batch 4）；② 待签批：实库非特权 PG RLS 切换（§6）、活体 `opc-local/codex` 适配层（`Q-04`/`Q-07`）、跨任务 Goal/KPI 实体（M4）、生产 `ExternalActionAdapterPort`（§7）。 | **`FOUNDER-BLOCKED`（前置探针/原型已完成）** | #1, #10, #12, #13, #14 | **强阻塞（必须先签批 `FOUNDER_DECISIONS.md`）** |
