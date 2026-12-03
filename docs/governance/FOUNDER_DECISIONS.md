# OPC OS Founder 决策请求清单（Founder Decisions Request Checklist）

> **权威性与冻结边界声明（Honesty & Non-Authority Rule）**
> 1. `OPC-OS-v4.0.0-draft` 当前为未签批的 **`draft/candidate`** 基线。**未经 Founder 书面裁决，任何工程代理不得私自宣告基线冻结、不得自行拍板业务/配额/法务参数、不得放宽安全边界或启动真实商业外发**。
> 2. 本文档汇总所有待 Founder / 业务 / 安全负责人审签的阻塞项，并在第 8 节明确区分**必须等待裁决的 BLOCKED 项**与**可立即在功能分支推进的安全可逆 M0/M1 工程切片**。

---

## 1. 核心未决问题裁决（`Q-01`–`Q-16` & `Q-L01`–`Q-L06`）

### 1.1 核心未决问题（`Q-01`–`Q-16` ↔ `GAP-01`–`GAP-16`，来源 `architecture/OPEN_QUESTIONS.md`）

| 勾选 | ID（优先级） | 阻塞门禁 | 待裁决问题 | 当前仓库 / 探针现状 | 需 Founder / Lead 明确的裁决项 |
|---|---|---|---|---|---|
| [ ] | **`Q-01`** (P0) | 持续 | 早期原始对话转录缺失 | 仅保留归档摘要，无法逐字恢复早期 WGT/图表。 | 确认是否能导出原始记录；若否，正式批准“永久标注历史覆盖不全、不回溯伪造”。 |
| [ ] | **`Q-02`** (P1) | 冻结前 | 原始 `WGT-001`–`012` 语义表缺失 | `WGT-R-001`–`012` 为重建别名。 | 提供原始表或书面确认以 `WGT-R-*` 别名进入正式需求基线。 |
| [ ] | **`Q-03`** (P0) | **M0** | 消息/操作数冲突（12/17 vs 11/16） | 当前枚举为 **11 条任务消息 / 16 条 Harness 操作**。 | **裁决**：是否正式冻结在 `11 / 16`（推荐），还是提交正式新提案补充条目？ |
| [ ] | **`Q-04`** (P0) | **M0** | 真实 Codex 生命周期能力未探明 | 本地已有镜像 `opc-local/codex:0.172.0-linux-x64`（含 `codex-cli 0.172.0`），但全仓 0 引用，`CodingRuntimePort` 10 项全 `UNKNOWN`。 | 授权在 M0 隔离容器中对 `opc-local/codex:0.172.0-linux-x64` 执行能力矩阵探测，并确认不支持操作（如 `checkpoint`/`resume`）的降级策略。 |
| [ ] | **`Q-05`** (P0) | **M1** | Commit 与 Stop 之间线性化窗口 | 内核已做 `company_guard` 串行 + `HANDOFF_MARKED → UNKNOWN`，但无生产外部派发器实测。 | 确认单派发器串行化 + `UNKNOWN` 人工/自动对账策略满足 M1 风险容忍度。 |
| [ ] | **`Q-06`** (P0) | **M0 / M1** | 外部计费超支与硬预算上限 | 本地账本支持 `net_overspend` 诚实记账与冻结；Magpie 探针每次请求基线 ~`5.4k` `prompt_tokens`。 | 设定供应商计费对账周期、风险缓冲比例（Risk Buffer）与硬止损熔断阈值。 |
| [ ] | **`Q-07`** (P0) | **M0** | 沙盒与非信任代码强隔离威胁模型 | `DockerSandboxRunner` 6/6 检查通过（`--network=none`），但默认 Docker **未被证明**构成防逃逸强隔离；且 `createSandboxScriptTool` 存在 `'restricted'` 声明冲突。 | 明确非信任代码边界（是否接受本地开发阶段用硬化 Docker `--network=none`，生产强制 microVM/gVisor/Firecracker？）及文件/网络/子调用攻击模型。 |
| [ ] | **`Q-08`** (P1) | **M4 前** | 部署规模与 SLO / RTO / RPO 目标 | 零实测吞吐/延迟/恢复窗口指标。 | 设定 M4 目标负载、可用性 SLO、最大可接受 RPO 与 RTO。 |
| [ ] | **`Q-09`** (P1) | **M3** | 中文与跨模态混合检索净收益 | 当前仅有 64 维哈希 `DeterministicEmbeddingProvider`，无真实向量模型与标注集。 | 批准真实神经 Embedding 供应商预算，并确认 M3 留出中文检索评测集与消融门槛。 |
| [ ] | **`Q-10`** (P0) | **M0** | 评估偏差、样本量与独立留出集 | 样本量、抽检率、非劣效边界尚未预注册。 | 批准独立留出领域、预注册样本量、质量非劣效阈值与独立审阅人规则。 |
| [ ] | **`Q-11`** (P1) | 数据入库前 | 知识删除与保留 SLA 语义 | 已有双相源撤销与交付脱敏，但跨备份/缓存删除 SLA 未定。 | 明确撤销传播 SLA、法定审计保留例外及备份失效规则。 |
| [ ] | **`Q-12`** (P1) | **M4** | 真实市场需求与因果价值验证 | 零真实商业实验与留存数据。 | 批准 M4 有界真实商业试点范围与全成本/净贡献核算口径。 |
| [ ] | **`Q-13`** (P0) | **M0** | 单一工作流状态权威（PG vs Temporal） | 现有代码已完整采用 **PostgreSQL 单一状态权威**（对齐 `ADR-0011`/`ADR-0016` 提案）。 | 正式签批确认 **PostgreSQL 为唯一状态权威**（M1–M4 不引入 Temporal 双状态源）。 |
| [ ] | **`Q-14`** (P0) | **Prod 前** | 双活容灾与旧站点复活防回退 | 已实现单机文件 `FileExternalEpochAnchor` + DR 演练 API，但无跨机独立外部锚与生产演练。 | 确认生产级外部单调 `recovery_epoch` 存储方案与旧站点凭据/网络隔离流程。 |
| [ ] | **`Q-15`** (P0) | 真实抓取前 | 数据版权与平台商用许可 | 公开可见 ≠ 允许商用再利用/再分发/跨境传输；当前 0 份已核验版权白名单。 | 提供首批 MVP 公开新闻数据源白名单及经核验的条款/授权证据（**缺此严禁真实爬取**）。 |
| [ ] | **`Q-16`** (P2) | 触发时 | Phase B/C/D 高级算法参数边界 | 仅研究占位，无生产参数。 | 确认保持“按触发条件立项评估 + 单独 ADR”原则，绝不提前冻结参数。 |

### 1.2 长期路线问题（`Q-L01`–`Q-L06`，M5–M15 条件门禁）
> **明确原则**：以下 6 项均属于 M5–M15（`LP05`–`LP15`）条件工作包，**不阻塞 M0–M4 工程收敛**，但在缺乏真实商业证据与正式 ADR 前**禁止默认自动启动**：
- [ ] **`Q-L01` (M5)**：按真实业务样本确定分业务 SLO、观测窗口、预算与净贡献阈值。
- [ ] **`Q-L02` (M6/M12)**：模型蒸馏与因果研究是否具备合法数据权利、充足样本与可验证净 ROI。
- [ ] **`Q-L03` (M8/M13)**：多公司与联邦协作的法律主体、适用法律、合同、定价与税务规则。
- [ ] **`Q-L04` (M9/M10)**：开放能力市场与通用企业平台的真实需求、安全与可支持性论证。
- [ ] **`Q-L05` (M7/M14)**：开发/生产/灾备环境隔离验收、供应商迁移演练与旧环境安全退出条件。
- [ ] **`Q-L06` (M15)**：跨周期可验证价值单位、人工时间缩减与企业级成熟度安全证据标准。

---

## 2. 9 项历史语义依赖签批（`DEPENDENCY_REVIEW.md` M0 Lead Sign-Off）

请 M0 负责人审阅下表 9 项“前驱切片/端口/原型 vs 后继集成验证”拆分裁决（批准前提：逐项核验前驱替身绝不绕过安全门禁，详见 [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md) 第三部分）：

| 勾选 | ID | 依赖边 | 拆分类型 | 前驱交付边界（M0/M1） | 后继集成门禁 |
|---|---|---|---|---|---|
| [ ] | `SEM-DEP-01` | `SCH-001 → TASK-003` | Slice | PK05 持久化事件/等待/唤醒/CAS | PK08 Harness 消费 + PK09 `G12` |
| [ ] | `SEM-DEP-02` | `SCH-004 → TASK-003` | Slice | PK05 Claim/租约/Fencing 模型 | PK08 过期拒绝 + PK09 `G05`/`G08` |
| [ ] | `SEM-DEP-03` | `SCH-005 → TASK-001` | Slice | PK06 单公司根任务/资金线/原子预占 | PK10 跨组织回流链 + `G17` |
| [ ] | `SEM-DEP-04` | `MCP-004 → TASK-003` | Port | PK07 网关消费内核状态与权限端口（先固定夹具） | PK08 真实消费 + PK09 `G09`–`G11` |
| [ ] | `SEM-DEP-05` | `GOV-004 → TASK-003` | Port | PK07 动作资格与独立对账（依 PK05 模型） | PK08 联合执行 + PK09 `G09`–`G11` |
| [ ] | `SEM-DEP-06` | `REV-004 → GOV-004` | Prototype | PK01 隔离状态/DDL/守卫原型（零真实副作用） | PK07 实现 + PK09 故障注入 |
| [ ] | `SEM-DEP-07` | `REV-004 → REV-001` | Prototype | PK01 联合状态模型与夹具 | PK08 挂接 + PK09 联合验收 |
| [ ] | `SEM-DEP-08` | `REV-005 → GOV-002` | Prototype | PK02 最小替身身份/隔离夹具（不宣称真实授权） | PK04 真实授权 + PK09 负例 |
| [ ] | `SEM-DEP-09` | `REV-005 → ENG-002` | Prototype | PK02 独立隔离与威胁模型验证 | PK04 租户隔离 `G02`/`G04` + PK09 回归 |

---

## 3. 43 份拟议 ADR 审签与缺失 `ADR-0044` 补立

> **现状事实**：`OPC-OS-v4.0.0-draft/architecture/adr/` 共含 **43 份拟议 ADR（`ADR-0001`–`ADR-0043`），0 份已签批**；且 v4.0 新增的 44 入口 `API_AUTHORIZATION_CONTRACT` / `API_AUTHORIZATION_MATRIX.yaml` 缺失对应的 **`ADR-0044`**。

- [ ] **优先审签 M0/M1 决定性 ADR 组**：
  - `ADR-0011` / `ADR-0016`（PostgreSQL 单一状态权威与事务锁序）
  - `ADR-0012`（沙盒隔离边界与容灾外部纪元锚）
  - `ADR-0031` / `ADR-0032`（Agent 编制/并发请求/持久排队四维配额与双层供应商限流）
  - `ADR-0035`（`AdmitAttempt`/`HandoffAttempt`/`ObserveAttempt` 内部尝试端口，不增新服务）
  - `ADR-0043`（Task Completion 与 Business Settlement 严格分离及 11 处端到端交接）
- [ ] **批量审签或修订其余 `ADR-0001`–`ADR-0043`**：明确每份为 `Approved` / `Amended` / `Deferred(M2+)`。
- [ ] **补立并签批 `ADR-0044`（v4.0 公共 API 逐入口服务端授权与路由映射）**：裁决 44 入口 `API_AUTHORIZATION_MATRIX.yaml` 的 `actor_class`/`permission` 名称，并明确现有 `/api/*` REST 路由是**增量映射对齐**（推荐，保护现有 Console 175 API 与 90 套测试）还是新增 v4.0 OpenAPI 兼容层。

---

## 4. MVP 业务契约与经济边界裁决（`modules/32_MVP.md`）

| 勾选 | 决策项 | 需 Founder 填写的具体取值 / 批准内容 |
|---|---|---|
| [ ] | **首批公开新闻主题** | 选定具体垂直主题领域（用于 M1/M3 端到端垂直闭环与 A/B/C 实验）。 |
| [ ] | **合法数据源白名单与版权证据** | 列出允许抓取/消费的具体公开源 URL/API、许可条款与核验记录（关联 `Q-15`）。 |
| [ ] | **交付物格式与结构规范** | 明确最终交付格式（Markdown / JSON / 简报结构、引文与出处强制要求）。 |
| [ ] | **独立验收标准（Rubric）与验收主体** | 明确质量评分维度、非劣效边界、独立验收人/服务角色（遵守 SoD，生产与验收分离，关联 `Q-10`）。 |
| [ ] | **计价币种与硬预算上限** | 确认记账币种（当前内核为 `MicroUsd` BigInt）、单任务/单日/总试点预算硬帽与超支缓冲比例。 |
| [ ] | **止损阈值与熔断条件** | 明确触发 `StopCompany` / `SAFE_STOP` / 暂停实验的连续失败率、成本异常倍率或质量跌破阈值。 |
| [ ] | **人工时间折算费率** | 设定 Founder/人工审阅分钟折算成本（用于 M3 A/B/C + Frozen-C 全成本真实对比）。 |
| [ ] | **Founder 缺席预授权范围与安全默认动作** | 明确 Founder 不在线时哪些低风险动作可预授权、哪些必须挂起等待（默认 fail-closed 挂起 `WAITING_APPROVAL`）。 |

---

## 5. 初始配额有限默认参数（`AGENT_QUOTA_CONTRACT.md`）

> **强制 Fail-Closed 规则**：v4.0 规范中的 `5 / 3 / 10` 仅为**示意样例，绝非默认配置**；缺失配额策略时系统必须 **Fail Closed**；数值 `0` 表示**禁止新建或禁止发起请求**，绝不代表“无限制”。

请 Founder 为首批租户显式指定 4 个**有限非负整数**：

| 勾选 | 参数名 | 语义说明 | Founder 批准值（有限非负整数） |
|---|---|---|---|
| [ ] | **`max_agents`** | 非退役 Agent 编制上限（休眠 Agent 计入编制，占用 0 请求槽；禁止 `service` 类型绕过） | `____` |
| [ ] | **`max_requests`** | 同时占用生产网关请求槽上限（`RESERVED`/`HANDOFF_MARKED`/`UNKNOWN` 均占槽直至终态确证） | `____` |
| [ ] | **`max_queued`** | 持久化等待队列最大排队长度（排队期 0 租约、0 投机预算/算力占用） | `____` |
| [ ] | **`max_wait_ms`** | 队列等待最大超时毫秒数（独立于 `dispatch_expires_at`） | `____` ms |

---

## 6. 数据库非 Superuser + PostgreSQL RLS 迁移方案裁决

- **当前事实**：`opc_dev` 仅有超级用户 `opc`（`rolsuper=t, rolbypassrls=t`），129/129 张表 `relrowsecurity = f`（0 条 `pg_policies`），`packages/kernel/src/db/client.ts:7-52` 未设置 `SET LOCAL app.company_id`。
- **请 Founder 拍板实施路径**：
  - [ ] **方案 A（推荐 — M1 加固阶段一步到位）**：通过增量迁移 `0011_*` 创建非 `SUPERUSER`/非 `BYPASSRLS` 应用角色 `opc_app`（普通业务读写）与 `opc_runtime`（后台调度，按公司循环设置 `SET LOCAL app.company_id`），在 `withTransaction` 强制绑定租户 GUC，对核心多租户表启用 `ENABLE + FORCE ROW LEVEL SECURITY` 并补齐 `G02`/`H14` 负例测试。
  - [ ] **方案 B（分两步 — 仅限本地单租户研发过渡）**：M1 立即剥离应用连接的 `rolsuper`/`rolbypassrls` 权限（保留 `opc` 仅用于迁移）并接入 `SET LOCAL app.company_id`，严格禁止对外开放多租户；M2/Prod 门禁前完成 129 表全量 RLS 策略与 `G02`/`H14` 验证。

---

## 7. 生产级外部 `actionAdapter`、Egress 授权与 AI 运行时裁决

- [ ] **生产 `ExternalActionAdapterPort` 范围与外发授权**：
  - 当前 `apps/server/src/index.ts:485` 未注入生产 `actionAdapter`（所有外发 `prepare_action` 被 `blockUnconfiguredOutboundDispatch: true` 安全拦截）。
  - 请裁决：M1–M3 阶段是否**继续保持外发默认阻断**（仅对白名单只读 HTTP/Webhook 或指定单一低风险渠道开放受限适配器）？若开放，请逐项签署允许的目标域名/渠道、幂等键要求、对账查询能力，以及非幂等不可查询动作超时转 `MANUAL_REVIEW`（严禁自动重发）的运维规程。
- [ ] **沙盒 Egress 策略**：确认是否从 `createSandboxScriptTool` 移除误导性的 `'restricted'` 选项、全量维持 `--network=none`，或为特定受控工具设计独立域名白名单代理（需配套威胁模型与负例测试）。
- [ ] **Codex 编码运行时与神经 Embedding 选型**：
  - 确认授权对本地 `opc-local/codex:0.172.0-linux-x64` 执行隔离探测与受控接入（绑定 Magpie 或指定官方 API 密钥及独立预算上限）。
  - 选定替代 `DeterministicEmbeddingProvider` 的真实神经 Embedding 供应商/模型（或本地向量服务）及计费口径。

---

## 8. 阻塞边界清晰划分（BLOCKED vs. 可立即推进的安全可逆工程切片）

为避免工程停滞同时绝不越权，特将后续工作严格划分为两大象限：

### 8.1 强阻塞区（BLOCKED — 未获 Founder 书面签批严禁执行）
1. **宣告 `OPC-OS-v4.0.0-draft` 冻结或签署 `ADR-0001`–`0044`**；
2. **自行设定默认租户配额值**（`max_agents`/`max_requests`/`max_queued`/`max_wait_ms`）或绕过 fail-closed；
3. **接入任何真实生产外部副作用渠道（`ExternalActionAdapterPort`）或开启沙盒非 `'none'` 外网 Egress**；
4. **对未经版权核验（`Q-15`）的真实外部网站执行商业抓取、发布或真实客户经营（M4/Prod）**；
5. **自动启用 M5–M15（`LP05`–`LP15`）长期工作包或放开自修改生产自动发布**；
6. **对现有 `opc_dev` 数据库做破坏性重建或重放 v4.0 13 份独立候选脚本**。

### 8.2 可立即安全推进区（SAFE & REVERSIBLE — 可在功能分支推进的 M0/M1 收敛切片）
以下工作均不涉及业务参数拍板、不放宽任何安全边界、且全部可独立回退：
1. **P0 上下文与安全止血（复用既有模块）**：
   - 拆分 `background-runtime.ts` L8 `scratch` 悬崖清空问题并读取 `inheritedDeliverables`（`GAP-CODE-05`）；
   - 在 `stepMcpGateway` 强制执行 Manifest `allowed_operations_json`/`pinned_dependencies_json` 白名单过滤与调用拦截，并按 `companyId` 隔离 `ManagedMcpGateway`（`GAP-CODE-03`, `GAP-CODE-04`）；
   - 修复 `bus.ts` 遗漏 `CREATED` 态撤销拦截与 HR `TRIAL` 授权/信封死锁（`GAP-CODE-04`）；
   - 修正 `founder-desk-routes.ts` 停止把 `Skill` 误报为可调用 MCP 工具（`GAP-CODE-08`）。
2. **P0 运行态解耦与可观测/对账补齐**：
   - 将 `#executeTick` 串行步骤执行解耦为轻量 housekeeping tick + 有界并发 Step Worker 池 + 步骤防饥饿老化（`GAP-CODE-07`）；
   - 启动时从 `opc.capability_head` 回填活跃 `Tool` 并同步 `publishCapability`（`GAP-CODE-03`, `GAP-CODE-08`）；
   - 复用 `actions.ts:3229` 暴露 `reconcileFact` HTTP/CLI 入口（严格维持既有 `not_producer` SoD，不开启新外发）（`GAP-CODE-02`）；
   - 在 `background-runtime.ts` 接入 `recordCanaryTelemetryAndGuard` 实时写回与 `enqueueAttentionItem` 阻塞入箱（`GAP-CODE-11`, `GAP-CODE-10`）。
3. **M0 非破坏性探针与测试对齐**：
   - 修正 `model-probe.ts` 环境变量漂移（兼容 `OPC_MODEL_*`）与 `createSandboxScriptTool` 契约对齐（`GAP-CODE-15`）；
   - 在**全新隔离临时库**运行 v4.0 13 份候选迁移探测（只探不触碰 `opc_dev`）并产出差异对照表；
   - 补齐 `FT-01`–`FT-09` 显式标签映射与 `hr-compiler.ts` 第 7 项退役阻塞 `asset_lineage_edge` 查询（`GAP-CODE-14`）。
