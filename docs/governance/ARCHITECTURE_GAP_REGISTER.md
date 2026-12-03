# OPC OS 架构缺口、规范冲突与变更门禁台账（Architecture Gap Register）

> **权威性与非替代声明（Honesty & Non-Authority Rule）**
> 1. **只登记已证实的真实缺口**：本台账仅收录有精确代码 `file:line`、数据库/探针实测或 `OPC-OS-v4.0.0-draft` 原文证据支撑的缺口、冲突与语义依赖，严禁凭空臆测。
> 2. **`OPC-OS-v4.0.0-draft` 仍为未冻结 `draft/candidate` 基线**：本文档不替代 Constitution、已批准 ADR、规范单一权威文件或运行态数据库事实；证据级别严格遵循 6 级分层（`V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE` / `REAL_PRODUCTION_BUSINESS`）。

---

## 第一部分：代码库实证架构缺口登记表（`GAP-CODE-01` – `GAP-CODE-15`）

以下 15 项缺口均经 `d:\Project\OPC`（基线 `5b2df12`）静态逐行审计（`STATIC`）与本机 PG16/Docker 实探（`LOCAL_PG16_DOCKER`）交叉证实：

| ID | 严重度 | 缺口摘要 | 精确证据（`file:line` / 实测） | 违反的 v4.0 契约 / 门禁 | 实际运行影响 | 复用优先收敛方向 | 阻塞里程碑 |
|---|---|---|---|---|---|---|---|
| **`GAP-CODE-01`** | **CRITICAL** | **零 PostgreSQL RLS、零 DB 租户上下文与纯超级用户连接** | `migrations/0000`..`0010`（`ROW LEVEL SECURITY` / `CREATE POLICY` 均 0 匹配）；`packages/kernel/src/db/client.ts:7-52`（0 `SET LOCAL`、0 `SET ROLE`）；实探 `opc_dev` 仅有 `opc`（`rolsuper=t, rolbypassrls=t`），129/129 表未开 RLS，`opc_app`/`opc_runtime` 角色不存在。 | `INV-009`, `G02`, `H14`, `GAP-52`, `TRANSACTIONS.md` | 多租户隔离 100% 依赖应用层 `WHERE company_id = $1` 与 `CommandBus`；任意一条直接 SQL 漏过滤即跨租户泄漏。 | 引入非 `SUPERUSER`/非 `BYPASSRLS` 角色（`opc_app`/`opc_runtime`），在 `withTransaction` 设置 `SET LOCAL app.company_id`，通过增量迁移启用 RLS（需 Founder 裁决节奏）。 | **M1 加固 / Prod** |
| **`GAP-CODE-02`** | **CRITICAL** | **生产未接线 `actionAdapter` 且 `reconcileFact` 零 HTTP/CLI 入口** | `apps/server/src/index.ts:485, 521-524`（仅接受测试 `overrides.actionAdapter`，`OPC_ACTION_ADAPTER` 不存在）；`background-runtime.ts:3757-3758`（恒置 `blockUnconfiguredOutboundDispatch: true`）；`harness.ts:2188-2194, 2464-2474`；`packages/kernel/src/services/actions.ts:3229`（`reconcileFact` 在 `apps/server`/`apps/cli` 0 调用）。 | `INV-005`, `XI-07..10`, `E06`, `G09`, `G10`, `FT-03`, `FT-04` | 所有审批通过的 `prepare_action` 恢复执行时必然抛 `VALIDATION_ERROR`；一旦产生 `UNKNOWN` 动作，运维无法通过 HTTP/CLI 对账解锁 `risk` 资金。 | 立即复用 `actions.ts:3229` 暴露 `POST /api/actions/:id/reconcile` 与 CLI 命令；在 Founder 授权外发通道后实现受限生产 `ExternalActionAdapterPort`。 | **M1 / M4 / Prod** |
| **`GAP-CODE-03`** | **CRITICAL** | **进程全局、纯内存、非租户隔离的 `ManagedMcpGateway` 与 `ExternalMcpManager`（含重启失忆）** | `apps/server/src/index.ts:336-345, 527-555`；`apps/server/src/mcp-routes.ts:205-357`；`packages/gateway/src/mcp/external-mcp-manager.ts:1350-1671`；`apps/server/src/evolution-routes.ts:817, 1058-1066`。 | `INV-009`, `A30`, `A38`, `G19`, `API-01..04` | 公司 A 管理员可列出/断连全局外部 MCP 或拉起登录浏览器；公司 A 隔离能力时调用 `mcpGateway.unregisterTool(name)` 直接注销公司 B 工具；进程重启后 M3 提升工具与动态 MCP 全部消失导致检查点恢复失败。 | 复用 `ManagedMcpGateway` 增加按 `companyId` 分域表，启动时从 `opc.capability_head` 回填活跃 `Tool`，并持久化租户级 MCP 连接配置。 | **M1 / M3** |
| **`GAP-CODE-04`** | **CRITICAL** | **Manifest 执行期零拦截、HR `TRIAL` 执行死锁与 `CREATED` 态绕过撤销校验** | `background-runtime.ts:4513-4783`（`stepMcpGateway` 0 白名单校验）、`L5510-5523`（要求 `ACTIVE` 令 `TRIAL` 死代码）、`L5633-5661`（角色提示标为 advisory 塞入 L8）、`L3123-3139`（忽略 `trial_envelope_id`）；`harness.ts:1638-1717`；`hr-compiler.ts:1818-1835, 2279-2308`；`bus.ts:237-244`（漏 `CREATED`）；`governance.ts:666-682`（`CREATED` 默认 `active=true`）。 | `INV-002`, `INV-007`, `AX-01`, `AX-02`, `AX-13`, `AX-14`, `H08`, `H09` | 选中 Agent 可绕过 Manifest 白名单调用全局任意工具；HR 试运行 Agent 永远无法被运行态调度；`CREATED` 态 Agent 持 Token 可绕过 `isAgentExecutionRevoked` 调内核写命令；Manifest 缺 `allowedModels`/`memoryScopes`/`executionTiers`。 | 在 `stepMcpGateway` 强制过滤并校验 `allowed_operations_json`/`pinned_dependencies_json`；消费 `trial_envelope_id`；`bus.ts` 将 `CREATED` 纳入撤销拦截并统一 `startManifestTrial` 受限权限语义。 | **M1 / M2** |
| **`GAP-CODE-05`** | **CRITICAL** | **Context Assembly L8 `scratch` 悬崖式全量清空与追问 `inheritedDeliverables` 丢失** | `packages/runtime/src/context-assembler.ts:210-215`；`background-runtime.ts:3224-3275, 3490-3495, 3569, 3795`（9 类关键块全塞 L8）；`harness.ts:1525-1531`（L6 仅占位串）；`founder-threads-routes.ts:3614-3616` vs `background-runtime.ts:2741, 4395-4416`。 | `COG-01`, `A09`–`A12`, `G16` | 2–3 轮较长工具输出超预算后，优先于 L7 历史消息整块蒸发角色边界、Founder 反馈、澄清答复、上游产出、附件、MCP 目录、授权记忆与执行 RAG；多轮追问丢失继承交付物。 | 复用 `assembleEightLayerContext`：角色边界升格 L1/L3，反馈/澄清/附件/工具目录/上游/记忆迁入 L5/L6 分级槽位，L8 改分块裁剪，注入 `inheritedDeliverables`。 | **M1** |
| **`GAP-CODE-06`** | **HIGH** | **`@opc/org` 与运行态彻底断链、`opc.plan_version` 直接 SQL 旁路、11 个死函数与死表 `opc.inbox_receipt`** | 全仓 grep：`@opc/org` 仅导入于 `org-routes.ts:57` 与 `cli.ts`；`background-runtime.ts:5499-5508` 直接 SQL 查绑定表；`tasks.ts:6211-6219` 与 `founder-threads-routes.ts:3924-3970` 绕过 `lca-router.ts` 插 `opc.plan_version`；11 个死函数：`lca-router.ts:2495-3387`（7 个 Goal/Plan 函数）、`org-tree.ts:1663`（`addProjectMembership`）、`mailbox-handoff.ts:1359, 2196, 2728`；死表：`opc.inbox_receipt`（`0001:195-212`）、`opc.goal_version`（`0002:231`）、`opc.project_membership`（`0002:151`）。 | `G17`, `FT-10`–`FT-12`, `RCX-03`, `A41`–`A43` | 组织树、LCA 路由、跨组织数据放行、邮箱、交接与消费者订阅均不治理真实执行；计划修订绕过组织协议；外部事件 Inbox 机制为空壳。 | 复用 `@opc/org` 接入 `background-runtime` 消费路由/邮箱/交接并定时清理 TTL；统一 `replanTask` 走 `lca-router` 计划激活；明确 `opc.inbox_receipt` 启用或废弃迁移策略。 | **M2** |
| **`GAP-CODE-07`** | **HIGH** | **单线程串行 Tick 队头阻塞 + 缺失后台巡检器与非 T0 自主验收** | `background-runtime.ts:1870-1879`（`#inFlightTick`）、`L2204-2360`（`#executeTick`）、`L2460`（无步骤老化）、`L2643-2671`（串行 `for ... await`）、`L3907-3931`（仅 T0 自动验收）；`operations-routes.ts:1519, 1557`（主动任务纯手动）；`tasks.ts:2386-2468`（租约仅抢占时惰性回收）。 | `ENGX-03`, `INIT-01`, `E02`, `E03`, `H05`, `H06` | 单个慢步骤阻塞全服等待唤醒、配额队列提升、Webhook、并行 DAG 分支与其他租户；主动任务与邮箱/交接 TTL 永不自动触发；非 T0 步骤卡死在 `PENDING_REVIEW` 阻断多步流转。 | 拆分轻量 housekeeping tick 与有界并发 Step Worker 池；增加步骤老化；接入邮箱/交接 TTL 与主动 UTC 槽扫描；引入独立 SoD 非 T0 验收流。 | **M1 / M2 / M4** |
| **`GAP-CODE-08`** | **HIGH** | **Capability Registry 与运行态断链、7/8 能力类型未消费、直接发布跳过网关且 `Skill` 误报为工具** | `packages/evolution/src/capability-registry.ts:3507, 3752, 3790`（`resolvePinnedCapability` 运行态 0 调用）；`evolution-routes.ts:1011-1093`（直接 `publish` 不同步网关）；`founder-desk-routes.ts:3337-3343`（将 `Skill` 宣传为可调用 MCP 工具）；`background-runtime.ts` 0 次查询 `opc.capability_head`。 | `ENGX-04`, `A37`–`A39`, `G19`, `HARNESS_OPERATION_MAP` (`LOAD_SKILL`) | 已发布的 `Skill`/`Workflow`/`Knowledge`/`Strategy`/`Agent`/`Model`/`Runtime` 在线完全无效；模型被诱导把 `Skill` 当 MCP 工具调用后报 `NOT_FOUND_OR_FORBIDDEN`。 | 同步 `publishCapability` 到租户网关；修正 `founder-desk-routes` 区分 `Skill` 与 `Tool`；实现基于 `resolvePinnedCapability` 的 `LOAD_SKILL` 加载与调度前隔离校验。 | **M1 / M3** |
| **`GAP-CODE-09`** | **HIGH** | **核心运维命令缺少 HTTP/CLI 入口 + 尚未执行 v4.0 44 入口 `API-01..04` 逐项鉴权审计** | `quota-queue.ts:1199, 1301, 1404`（供应商账号/限流）；`budget.ts:679, 843, 2379, 2442, 2486`（预算信封管理）；`governance.ts:503, 652`（主体/授权管理）；`events.ts:65`（`getCommandResult`）全仓 0 HTTP/CLI 路由；v4.0 `API_AUTHORIZATION_MATRIX.yaml` 44 入口实测为 `not_executed`。 | `API-01`–`API-04`, `GAP-55`, `H04`, `OPENAPI.yaml` | `bootstrapCompany` 之后无法通过 HTTP 管理供应商限流、预算信封、主体与授权；现有路由与 v4.0 44 写/读契约及字段脱敏规则尚未逐入口对齐验证。 | 补齐缺失核心管理路由/CLI，并建立 44 入口 `API-01..04` 逐行核验表（身份/授权/租户与嵌套对象归属/SoD/CAS/错误遮蔽/读脱敏/双连接测试）。 | **M0 / M1** |
| **`GAP-CODE-10`** | **HIGH** | **缺失持久跨任务 Goal/Objective/KPI 实体与持续运营闭环** | `0002_m2_org_and_hr.sql:231-257`（`opc.goal_version.task_id NOT NULL` 仅任务级且死表）；`0004:432-620`（`goal_ref` 无外键）；`proactive-and-attention.ts:2373-2415, 2652-2872, 3082`（`bindInitiativeTask` 建 0 步骤 `DRAFT` 任务，`enqueueAttentionItem` 0 运行态调用）；`founder-desk-routes.ts:564, 621`（仅静态 ≤5 步单任务）。 | `GOAL-001`, `INIT-01`, `INIT-02`, `A26`, `A27` | 目标在 `task.goal`、`goal_version`、自由文本 `goal_ref` 三处割裂；Founder 无法委派持续周期性经营项目并接收异常分级升级。 | 先把运行态阻塞/待批接入既有 `enqueueAttentionItem` 并开启 `scanProactiveUtcSlot`（保持 `PROPOSAL_CANDIDATE_ONLY`）；M4 阶段通过单一增量迁移统一 Goal/KPI 实体。 | **M4** |
| **`GAP-CODE-11`** | **HIGH** | **缺失真实 Codex / AI 编程运行时集成 + M7 灰度遥测从未在真实流量中写回** | 实探本地存在 `opc-local/codex:0.172.0-linux-x64`（含 `codex-cli 0.172.0`），但全仓 0 引用、`OPC_CODING_RUNTIME` 不存在；`coding-cli-probe.ts:149-166` 仅探宿主机 PATH；`sandboxed-coding-runtime.ts:207-255, 700-708` 默认硬编码 `NEWS_DEDUPER_BUILDER_SCRIPT`；`staging-ci-pipeline.ts:127-250` 默认硬编码 `normalize_whitespace`；`background-runtime.ts:2743-2889` 读灰度目标但从未调用 `canary-rollback.ts:4544`（`recordCanaryTelemetryAndGuard`）。 | `Q-04`, `DEV-001`, `DEV-002`, `G03`, `G18`, `RCX-02`, `RCX-04`, `LIFE-07` | M3 能力研发与 M7 自主修复无法执行真实编码任务；M7 线上灰度无法依据真实流量触发自动止损回滚。 | 立即在 `background-runtime.ts` 补齐 `recordCanaryTelemetryAndGuard` 写回；在 M0 完成 `opc-local/codex` 10 项 `CodingRuntimePort` 探针矩阵后接入隔离适配层。 | **M0（探针）/ M3** |
| **`GAP-CODE-12`** | **MEDIUM** | **非对称 `embeddingProvider` 接线与仅哈希占位向量器（+ 记忆盲切与低质经验摘要）** | `index.ts:416-426`（仅 `OPC_EMBEDDING_PROVIDER=deterministic` 时开启）vs `evolution-routes.ts:636`（无条件隐式实例化）；`deterministic-embedding-provider.ts:27-247`（64 维 FNV-1a + 12 硬编码概念）；`background-runtime.ts:5913-5922`（未开启时无过滤盲取前 5 条）、`L6455-6477`（1 行模板经验）。 | `Q-09`, `RAG-001`–`005`, `FT-19`, `G18`, `COG-02` | 默认生产配置下 Hybrid RAG 与 Execution RAG 静默失效、记忆召回与任务主题无关；开启后也仅靠哈希与 12 个词表，缺乏跨表述语义召回。 | 统一 `index.ts` 与 `evolution-routes.ts` 注入；实现标准 HTTP 神经 `EmbeddingProviderPort`；丰富 `recordExecutionExperience` 结构化内容。 | **M3** |
| **`GAP-CODE-13`** | **MEDIUM** | **多组 `CreateOpcServerDeps` 仅测试注入未在生产接线 + 认知策略未种入且字段丢弃** | `apps/server/src/app.ts:59-74` vs `index.ts:461-487`（`fallbackModelGateway`、`continuityDeps`、`experimentArmRunner`、`experimentOutputEvaluator`、`speculative*`、`canaryModelGateway` 生产未构造）；`background-runtime.ts:6102-6245`（0 种子策略，命中也仅读 `modelRef`/`profileId`，忽略 `ragConfig`/`verificationTier`/`reasoningEffort`/`deterministicProgramRef`）；`optimization-routes.ts:718-1650`。 | `MOD-001`, `WGT-004`–`007`, `G15`, `G20`, `CTY-01`, `CTY-02` | 连续性故障转移演练无真实备用模型网关；A/B/C 实验与推测执行自动评估在生产无法开箱运行；认知策略配置大多成摆设。 | 按环境配置接线 `fallbackModelGateway`/`canaryModelGateway` 与实验评估器；贯通 `CognitiveStrategyRecord` 完整字段并回写路由校准反馈。 | **M3 / M5** |
| **`GAP-CODE-14`** | **MEDIUM** | **Harness 缺失自主动作原语 + HR 退役第 7 项阻塞（`unknownDependencies`）恒默认 `0`** | `packages/runtime/src/harness.ts:483-521`（仅 4 动作，无记忆/重规划/交接/能力不足上报）；`packages/org/src/hr-compiler.ts:1143-1309`（`collectAgentRetirementBlockersInTx` 实查 6 项，第 7 项 `unknownDependencies` 默认取入参 `0` 未查 `opc.asset_lineage_edge`）。 | `HARNESS_OPERATION_MAP.yaml`（16 操作）, `HR-002`, `A48`, `A56`, `AX-09` | Agent 无法自主查写记忆、请求协助或规范升级；Agent 退役检查可能放行仍存在未知血缘依赖的主体。 | 补齐 `hr-compiler.ts` 对 `opc.asset_lineage_edge` 的实查；按 v4.0 16 操作表渐进开放受控 Harness 原语。 | **M1 / M2** |
| **`GAP-CODE-15`** | **MEDIUM** | **探针/沙盒契约不一致 + 零活体模型自动化测试 + 开发环境卫生风险** | `managed-mcp-gateway.ts:385`（`createSandboxScriptTool` 暴露 `networkMode: 'none' \| 'restricted'`）与 `docker-sandbox.ts:697-703`（硬拒非 `'none'`）矛盾；`model-probe.ts` 读 `OPC_OPENAI_*` 与 `index.ts` `OPC_MODEL_*` 漂移；90 个 `.test.ts` 中 **`0`** 个测试覆盖活体模型；`opc_dev` `audit_logs = 649,011`；宿主机残留 ~30+ 已退出 `opc-local-*` 容器。 | `G03`, `G04`, `Q-07`, `E12` | 工具声明与沙盒校验冲突导致无效调用；Phase 0 探针默认跳过本地 Magpie；开发库审计表膨胀且无持续活体模型冒烟验证。 | 对齐 `createSandboxScriptTool` 与 `DockerSandboxRunner` 契约；统一 `model-probe.ts` 环境变量；增加可选活体模型 E2E 冒烟脚本与 `opc_dev`/容器清理规程。 | **M0 / M1** |

---

## 第二部分：`OPC-OS-v4.0.0-draft` 设计包内部冲突与草案歧义（`CONF-V4-01` – `CONF-V4-09`）

在只读审阅 `OPC-OS-v4.0.0-draft`（494 文件）时证实以下 **9 处内部冲突与草案歧义**，在冻结 v4.0 基线前必须显式记录与裁决（禁止凭模型猜测或文件日期覆盖）：

| ID | 冲突 / 歧义项 | 精确位置与冲突事实 | 治理处置规则 |
|---|---|---|---|
| **`CONF-V4-01`** | **v4.0 新增测试数不一致（14 vs 16）** | `README.md:66` 宣称新增 **14 项** V0/V1 负例；`DOCUMENT_VERIFICATION.md:3` 与 `architecture/V40_REVIEW.md:13` 实测为 **16 项**（`287 → 303`：`engineering` 291 + `agent-specification` 6 + `foundation` 6）。 | 以实跑日志 `REFERENCE_TEST_RESULTS.txt`（303 项 / +16）为准，冻结前修正 `README.md`。 |
| **`CONF-V4-02`** | **`MASTER_DESIGN.md` 版本横幅自相矛盾** | 第 3 行声明 `版本：v4.0.0-draft · 2026-11-30`，第 8 行仍残留旧副标题 `> 版本 v3.1.0-draft ｜ 架构候选基线`。 | 仅作草案标记修正，不改变单一权威文件优先级。 |
| **`CONF-V4-03`** | **历史版本头与旧计数漂移** | 多份核心文档仍保留早期头戳（`v1.2.0-draft` 见 `OPEN_QUESTIONS.md`/`ARCHITECTURE_DECISIONS.md`/`RISK_REGISTER.md` 等；`ARCHITECTURE_GAPS.md` 中 `v1.6.0-draft` 位于 `## v4.0 追加风险` 下方；`modules/32_MVP.md` 为 `v1.9.0-draft`）；部分追加小节仍写 `298` 需求或 M1 `001–007` 迁移。 | 依据 `BASELINE_AUTHORITY.md`：以 `TRACEABILITY_MATRIX.csv`（**301** 需求）与 `MIGRATION_SEQUENCE.yaml`（M1 **`001–007 → 013`**）为唯一权威。 |
| **`CONF-V4-04`** | **缺失 v4.0 专属 `ADR-0044` 且 43 份 ADR 零人类批准** | `architecture/adr/` 仅含 `0001.md`–`0043.md`（止步于 v3.9 `END_TO_END_AUDIT_CONTRACT`），全部 43 份状态均为 `Proposed`；v4.0 新增的 44 入口 `API_AUTHORIZATION_CONTRACT` / `API_AUTHORIZATION_MATRIX.yaml` 缺少对应 `ADR-0044`。 | 在 `FOUNDER_DECISIONS.md` 提请补立 `ADR-0044` 并审签高优先级 M0/M1 ADR；未签批前不得宣告基线冻结。 |
| **`CONF-V4-05`** | **`TRACEABILITY_MATRIX.csv` 中 `design_status` 标签不统一** | 263 行为 `拟议规范/待评审`，38 行（全部 `LIFE-*`）为 `拟议/待评审`。 | 语义等价（均未冻结、未核验），后续导出脚本需归一化标签。 |
| **`CONF-V4-06`** | **历史溯源缺失与消息/操作计数冲突（`GAP-01`/`02`/`03`）** | 早期原始对话转录与原始 `WGT-001`–`012` 语义表未找回（`WGT-R-*` 为重建别名）；旧稿提及 12 条任务消息 / 17 条 Harness 指令，实际枚举仅 **11 条消息 / 16 条操作**。 | 严格 fail-closed：严禁编造缺失条目；冻结枚举的 11/16，除非后续有原始证据或正式提案增补（`Q-03`）。 |
| **`CONF-V4-07`** | **YAML 门禁 Schema 不对称（`PRODUCTION_GATES.yaml`）** | 20 份 `engineering/*_GATES.yaml` 中 19 份使用 `packages: [...]`，唯独 `PRODUCTION_GATES.yaml` 使用斜杠字符串 `implementation_slices: "PK12/PK13"`（靠 `preflight.py`/`readiness.py` 兼容回退）。 | 在仓库校验脚本中保留兼容逻辑，并在后续设计修订时统一字段名。 |
| **`CONF-V4-08`** | **Windows 非 UTF-8 区域下校验脚本崩溃** | `preflight.py` 与 `readiness.py` 调用 `.read_text()` / `.open()` 未显式传 `encoding='utf-8'`，在 Windows CP936/GBK 默认编码下直接抛 `UnicodeDecodeError`。 | 本机运行必须显式加 `PYTHONUTF8=1`（见 `IMPLEMENTATION_EVIDENCE.md` `EV-01`）。 |
| **`CONF-V4-09`** | **设计参考算法（`*_reference.py`）严禁冒充运行态安全守卫** | `api_authorization_reference.py`、`engine_reference.py`、`control_reference.py` 等全部操作预信任的内存投影；`V40_REVIEW.md` 与 `AGENTS.md` 明确禁止将其接入生产中间件或把 V1 通过当成 V2–V5 验证。 | 严格执行 6 级证据隔离，所有真实门禁必须在 TypeScript 运行态 + 真实 PG16/Docker 中重新实现并负例测试。 |

---

## 第三部分：9 项历史语义依赖登记表（`SEM-DEP-01` – `SEM-DEP-09`，来源 `engineering/DEPENDENCY_REVIEW.md`）

> 硬工作包 DAG（`DEVELOPMENT_DAG.yaml`）保持严格无环。以下 9 项历史语义依赖**均未删除**，均拆分为“前驱最小切片/端口/原型”与“后继集成验收证据”。**当前 9 项均未签字（等待 M0 负责人签批）**；批准条件为：逐切片实查代码与测试，确认前驱替身绝不绕过安全边界。

| ID | 依赖边 | 分类 | 前驱交付物（严禁反向依赖未来产物） | 后继集成验证证据 | 当前代码库实况 | M0 签批状态 |
|---|---|---|---|---|---|---|
| **`SEM-DEP-01`** | `SCH-001 → TASK-003` | **Slice（切片）** | **PK05**：持久化事件、等待注册、唤醒与 CAS。 | **PK08** Harness 端到端消费；**PK09** `G12`。 | `waits.ts` + `outbox_event` 已实现并接入 `background-runtime`；但 `opc.inbox_receipt` 死表。 | `PENDING` |
| **`SEM-DEP-02`** | `SCH-004 → TASK-003` | **Slice（切片）** | **PK05**：Claim、租约与 Fencing 状态模型。 | **PK08** 过期 Worker 拒绝；**PK09** `G05`/`G08`。 | `claimStep`/`submitStepOutcome` 租约与纪元围栏已实测；缺独立后台过期收割器。 | `PENDING` |
| **`SEM-DEP-03`** | `SCH-005 → TASK-001` | **Slice（切片）** | **PK06**：单公司根任务、资金线与原子预占。 | **PK10** 跨组织完整溯源与预算回流链；`G17`。 | 单公司 `envelope`/`reservation`/`settleUsage` 已在线；跨组织回流随 `@opc/org` 断链。 | `PENDING` |
| **`SEM-DEP-04`** | `MCP-004 → TASK-003` | **Port（端口）** | **PK07**：网关消费内核状态与权限端口（Harness 接入前用固定夹具）。 | **PK08** 真实消费；**PK09** `G09`–`G11`。 | `ManagedMcpGateway` 存在但无租户隔离且不查 Manifest/内核权限（`GAP-CODE-03`/`04`）。 | `PENDING` |
| **`SEM-DEP-05`** | `GOV-004 → TASK-003` | **Port（端口）** | **PK07**：基于 PK05 状态模型的动作资格与独立对账。 | **PK08** 联合执行；**PK09** `G09`–`G11`。 | `actions.ts` 完整但在生产因缺 `actionAdapter` 阻断，且 `reconcileFact` 零 HTTP/CLI 入口（`GAP-CODE-02`）。 | `PENDING` |
| **`SEM-DEP-06`** | `REV-004 → GOV-004` | **Prototype（原型）** | **PK01**：无真实外部副作用的隔离状态/DDL/守卫原型。 | **PK07** 实现；**PK09** 故障注入。 | 现有 `0001_m1_kernel.sql` 与 `m1-actions-and-stop.test.ts` 已在本地 PG16 验证；v4.0 `001–007→013` 独立库探针未执行。 | `PENDING` |
| **`SEM-DEP-07`** | `REV-004 → REV-001` | **Prototype（原型）** | **PK01**：联合状态模型与测试夹具。 | **PK08** Harness 挂接；**PK09** 联合验收。 | `harness.test.ts`（27/27）与 `phase-1-acceptance.test.ts` 已跑通本地模拟流。 | `PENDING` |
| **`SEM-DEP-08`** | `REV-005 → GOV-002` | **Prototype（原型）** | **PK02**：最小替身身份/隔离测试夹具（**不宣称真实授权**）。 | **PK04** 真实授权；**PK09** 负例测试。 | `sandbox-probe.ts` 6/6 已跑通；但生产非 superuser RLS 与 44 入口权限矩阵未完成（`GAP-CODE-01`/`09`）。 | `PENDING` |
| **`SEM-DEP-09`** | `REV-005 → ENG-002` | **Prototype（原型）** | **PK02**：独立隔离与威胁模型验证。 | **PK04** 产品租户隔离、`G02`/`G04` 与 **PK09** 回归。 | `DockerSandboxRunner` 6/6 通过，但默认 Docker 强隔离威胁模型（`Q-07`）与 PG RLS（`G02`）未闭环。 | `PENDING` |

**附加已澄清跨阶段关联（`DEPENDENCY_REVIEW.md`）**：
1. `WGT-006` 依赖 M1 `ENG-001`（基础 Step 调度），而高级调度 `SCH-002` 保留在 `PK14`。
2. `GOV-007` 基础隔离在 M1 由 `ENG-002` 强制执行（多企业深化延后至 `LP08`，绝不要求先做 `PK17`）；`SPEC-M030` 无模型引导由 `ENG-003` 在 M1 执行。
3. `PK04` 静态工厂先于 `PK11` 动态编译器；`PK08` 认知端口先于 `PK12` 长期 RAG/Memory。
4. `AUD-02`（M0 设计契约）不反向硬依赖 `FD-06` 产品实现；`AUD-08` 分别校验基础隔离与多企业隔离。
5. 若后续任一切片暴露真实硬依赖，必须拆分工作包或更新 DAG，严禁静默延期测试。

---

## 第四部分：架构变更门禁清单（Architecture Change Gate Checklist — PART 4.2）

> **强制触发原则**：任何触及以下 6 类受保护架构边界的代码修改、Schema 迁移、依赖接线或配置放宽，在动手实现或合入主干前，**必须**逐项通过本门禁并记录 ADR（或更新既有 ADR + `ARCHITECTURE_GAP_REGISTER.md`）；无法证明安全时一律 **Fail Closed（拒绝或缩小范围）**。

| 受保护边界域 | 强制 ADR 检查项 | 禁止红线（Hard Prohibitions） | 最低必附验证证据 |
|---|---|---|---|
| **1. 内核状态机与不变量** (`Task`/`Run`/`Step`/`Action`/`Approval`/`Reservation`/`CapabilityVersion`/`DispatchAttempt`, `INV-001`–`012`, `XI-01`–`27`) | 是否改变合法状态迁移图、终态不可逆性、三重纪元（`step_epoch`/`stop_epoch`/`recovery_epoch`）或独立验收（`COMPLETION` vs `SETTLEMENT`）边界？ | 严禁绕过 `CommandBus` 直接改写核心状态表；严禁允许生产者自批 `VerifyStep(PASS)`；严禁让 `RearmCompany` 复活旧租约或旧任务。 | 状态机正/负例单测 + PG16 并发双连接竞态测试（`G05`/`G08`/`E02`–`E05`）。 |
| **2. 认证、授权、多租户隔离与 RLS** (`CommandBus`, `API-01..04`, `opc_app`/`opc_runtime`, `app.company_id`) | 是否新增/变更 HTTP/CLI 入口、权限点、SoD 规则、租户对象归属校验、错误遮蔽（`NOT_FOUND_OR_FORBIDDEN`）或数据库角色/RLS 策略？ | 严禁把 `bearerAuth` 当授权；严禁引入跨租户全局可变状态（如新共享单例网关）；严禁在错误码/计数中泄露隐藏对象存在性；严禁以 `rolbypassrls=t` 宣称通过 `G02`/`H14`。 | 44 入口权限清单条目更新 + 跨租户/权限撤回/SoD 负例测试（`API-01..04`, `G02`, `H14`）。 |
| **3. 预算、账本、配额与全局锁序** (11 步 PG 锁序, `MicroUsd` BigInt 守恒, `QTA-001`–`003`) | 是否触及 `company_guard`→配额→账户/信封→任务→步/租约→票据→审批→动作→预占锁序、资金守恒、超支冻结或 `max_agents`/`max_requests`/`max_queued`/`max_wait_ms`？ | 严禁在数据库事务内发起网络 I/O；严禁隐式设置未签批的无限配额或默认数值；严禁在等待队列中持有租约/模型槽/预占；严禁截断真实超支或篡改已落账 `usage_entry`。 | 最后一美元并发争用与超支冻结测试（`G06`/`G07`/`E07`/`H01`/`QTA-G01..06`/`FT-01`）。 |
| **4. Agent 身份、Manifest、HR 生命周期与演化防火墙** (`principal.agent_lifecycle`, 不可变 `Manifest`, 受保护路径) | 是否变更 `agent_lifecycle` 准入、Manifest 哈希/字段白名单、编译上限、能力晋升/隔离传播或 Evolution Firewall 保护目录？ | 严禁让编译产物自动赋予新运行时权限（Manifest 仅作上限 cap）；严禁演化提案修改宪法/预算/审计/留出评估集/授权/止损代码；严禁在重启后丢失隔离状态或复活已撤销能力。 | 权限天花板、演化防火墙负例与重启回填测试（`AX-01..14`, `FT-13`, `FT-15`, `FT-16`）。 |
| **5. 持久化 Schema 与数据库迁移** (`migrations/*.sql`, `public.opc_schema_migrations`, DR 纪元锚) | 是否新增增量迁移（`0011+`）、触发器、索引或修改不可变事实表？是否兼容既有运行数据与 `recovery_epoch`？ | **严禁**在既有数据库上重放 v4.0 13 份独立候选脚本；严禁修改已应用迁移文件导致 SHA-256 校验失败；严禁破坏 `protect_immutable_fact` 或删除历史业务/审计事实。 | 全新库与既有库增量升级测试 + 回退/离线重放兼容验证（`G01`, `FT-18`, `H13`）。 |
| **6. 外部副作用、沙盒 Egress 与外部 Provider** (`ExternalActionAdapterPort`, `DockerSandboxRunner`, `CodingRuntimePort`, `HttpModelGateway`) | 是否新增或放宽外发动作适配器、沙盒网络模式（`networkMode`）、挂载边界、外部 MCP 持久化、Codex 镜像接入或外部计费供应商？ | 严禁对 `HANDOFF_MARKED`/`UNKNOWN` 动作自动盲重试；严禁未经 Founder 威胁模型签批开启非 `'none'` 沙盒外网；严禁将未核实版权的数据源接入真实爬取；严禁把 Mock/单轮探针宣称为生产就绪。 | 真实探针矩阵 + 故障注入（`G03`/`G04`/`G09`/`G10`/`FT-03`–`FT-07`）+ Founder 书面签批。 |

**冲突与修订必填记录字段（`BASELINE_AUTHORITY.md` 协议）**：
1. 原始文件与需求/缺口 ID；
2. 仓库或探针实证依据（`file:line` / 命令输出 / 证据级别）；
3. 影响面评估（受影响的契约、表、状态机与门禁）；
4. 拟议修订与最小复用方案；
5. 明确验收标准（需包含负例测试）；
6. 独立回退计划（不删除用户代码与不可变事实）。
