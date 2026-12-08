# OPC OS Founder 决策请求清单（Founder Decisions Request Checklist — Post-Batch-5）

> **权威性与冻结边界声明（Honesty & Non-Authority Rule）**
> 1. `OPC-OS-v4.0.0-draft` 当前仍为未签批的 **`draft/candidate`** 基线。**未经 Founder 书面裁决，任何工程代理不得私自宣告基线冻结、不得自行拍板业务/配额/法务参数、不得放宽安全边界或启动真实商业外发**。
> 2. Batches 1–5 已在功能分支 `feat/v4-realignment-stage0-m0` 完成全部安全可逆的 P0/P1 工程止血、CI/分支保护准备、129 表 RLS 候选演练、44 入口授权矩阵实码审计、双实例公平调度与 Embedding/External MCP 加固（零触碰 `opc_dev`、零修改活跃 `migrations/`、零启用未授权外发）。**当前全部剩余 M0/M1 收口与生产推进均聚焦于本清单第 1–7 节的 Founder 书面裁决**。

---

## 1. 核心未决问题裁决（`Q-01`–`Q-16` & `Q-L01`–`Q-L06`）

### 1.1 核心未决问题（`Q-01`–`Q-16` ↔ `GAP-01`–`GAP-16`，来源 `architecture/OPEN_QUESTIONS.md`）

| 勾选 | ID（优先级） | 阻塞门禁 | 待裁决问题 | 当前仓库 / 探针现状（Post-Batch-4 更新） | 需 Founder / Lead 明确的裁决项 |
|---|---|---|---|---|---|
| [ ] | **`Q-01`** (P0) | 持续 | 早期原始对话转录缺失 | 仅保留归档摘要，无法逐字恢复早期 WGT/图表。 | 确认是否能导出原始记录；若否，正式批准“永久标注历史覆盖不全、不回溯伪造”。 |
| [ ] | **`Q-02`** (P1) | 冻结前 | 原始 `WGT-001`–`012` 语义表缺失 | `WGT-R-001`–`012` 为重建别名。 | 提供原始表或书面确认以 `WGT-R-*` 别名进入正式需求基线。 |
| [ ] | **`Q-03`** (P0) | **M0** | 消息/操作数冲突（12/17 vs 11/16） | 当前枚举为 **11 条任务消息 / 16 条 Harness 操作**。 | **裁决**：是否正式冻结在 `11 / 16`（推荐），还是提交正式新提案补充条目？ |
| [ ] | **`Q-04`** (P0) | **M0** | 真实 Codex 生命周期能力未探明 | **Batch 1 & Batch 4 已完成离线只读探测（`EV-06`, `EV-09`）**：通过 `--network=none --read-only` 证实 `opc-local/codex:0.172.0-linux-x64` 健康（`codex-cli 0.172.0`），并盘点 `exec`/`review`/`resume`/`fork`/`mcp`/`doctor`/`sandbox`/`apply` 及非交互参数（`--model`, `--sandbox`, `--cd`, `--worktree`, `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, `--output-schema`, `--json`, `-o`）及只读 rootfs 优雅降级；**活体生命周期单元（`start`..`cleanup`）仍严格保持 `unknown`**。 | 授权在 M0 隔离容器中对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期实测（含预算上限与凭据策略），并确认不支持操作（如 `checkpoint`/`resume`）的降级策略。 |
| [ ] | **`Q-05`** (P0) | **M1** | Commit 与 Stop 之间线性化窗口 | 内核 `company_guard` 串行 + `HANDOFF_MARKED → UNKNOWN` + **Batch 2 `ReconcileFact` HTTP/CLI 运维入口** + **Batch 4 `FT-03`–`FT-07`（PASS）** 均已验证；生产外发适配器仍按 §7 保持阻断。 | 确认单派发器串行化 + `UNKNOWN` 人工/自动对账策略满足 M1 风险容忍度。 |
| [ ] | **`Q-06`** (P0) | **M0 / M1** | 外部计费超支与硬预算上限 | 本地账本支持 `net_overspend` 诚实记账与冻结（`FT-01` PASS）；Magpie 探针每次请求基线 ~`5.4k` `prompt_tokens`（`EV-03`/`EV-06`）。 | 设定供应商计费对账周期、风险缓冲比例（Risk Buffer）与硬止损熔断阈值。 |
| [ ] | **`Q-07`** (P0) | **M0** | 沙盒与非信任代码强隔离威胁模型 | `DockerSandboxRunner` 6/6 检查通过；**Batch 2 已收紧 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode = 'none'`**，并为 `ExternalMcpManager` 补齐 23 项 `STDIO_INHERITED_ENV_ALLOWLIST` 与单租户 raw stdio opt-in；但默认 Docker 仍**未被证明**构成防逃逸强隔离。 | 明确非信任代码边界（是否接受本地开发阶段用硬化 Docker `--network=none`，生产强制 microVM/gVisor/Firecracker？）并签署正式 `THREAT_MODEL.md`。 |
| [ ] | **`Q-08`** (P1) | **M4 前** | 部署规模与 SLO / RTO / RPO 目标 | 零实测生产吞吐/延迟/跨机恢复窗口指标。 | 设定 M4 目标负载、可用性 SLO、最大可接受 RPO 与 RTO。 |
| [ ] | **`Q-09`** (P1) | **M3** | 中文与跨模态混合检索净收益 | **Batch 3 已落地可选 `HttpEmbeddingProvider`（64 维 `strict`/`truncate_l2`/`folded_l2`，fail-closed）+ 全入口接线统一 + 外调前 `preflightAuthorizeAndCheckReceipt` 鉴权守卫（`EV-08`）**；默认仍需 opt-in 配置外部神经向量供应商，且无中文标注评测集。 | 批准真实神经 Embedding 供应商与预算，并确认 M3 留出中文检索评测集与消融门槛。 |
| [ ] | **`Q-10`** (P0) | **M0** | 评估偏差、样本量与独立留出集 | 样本量、抽检率、非劣效边界尚未预注册。 | 批准独立留出领域、预注册样本量、质量非劣效阈值与独立审阅人规则。 |
| [ ] | **`Q-11`** (P1) | 数据入库前 | 知识删除与保留 SLA 语义 | 已有双相源撤销与交付脱敏，但跨备份/缓存删除 SLA 未定。 | 明确撤销传播 SLA、法定审计保留例外及备份失效规则。 |
| [ ] | **`Q-12`** (P1) | **M4** | 真实市场需求与因果价值验证 | 零真实商业实验与留存数据。 | 批准 M4 有界真实商业试点范围与全成本/净贡献核算口径。 |
| [ ] | **`Q-13`** (P0) | **M0** | 单一工作流状态权威（PG vs Temporal） | 现有代码已完整采用 **PostgreSQL 单一状态权威**（对齐 `ADR-0011`/`ADR-0016` 提案），且 Batch 4 `G01` 13-SQL 探针与 `G02`/`H14` RLS 原型均基于 PG16 验证通过。 | 正式签批确认 **PostgreSQL 为唯一状态权威**（M1–M4 不引入 Temporal 双状态源）。 |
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

请 M0 负责人审阅下表 9 项“前驱切片/端口/原型 vs 后继集成验证”拆分裁决（Batches 1–4 已补齐 `SEM-DEP-04/05/06/08/09` 的本地 PG16 隔离原型、租户网关、`ReconcileFact` 与 `FT-01`–`FT-09` 证据，详见 [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md) 第三部分）：

| 勾选 | ID | 依赖边 | 拆分类型 | 前驱交付边界（M0/M1） | 后继集成门禁 |
|---|---|---|---|---|---|
| [ ] | `SEM-DEP-01` | `SCH-001 → TASK-003` | Slice | PK05 持久化事件/等待/唤醒/CAS | PK08 Harness 消费 + PK09 `G12` |
| [ ] | `SEM-DEP-02` | `SCH-004 → TASK-003` | Slice | PK05 Claim/租约/Fencing 模型 | PK08 过期拒绝 + PK09 `G05`/`G08` |
| [ ] | `SEM-DEP-03` | `SCH-005 → TASK-001` | Slice | PK06 单公司根任务/资金线/原子预占 | PK10 跨组织回流链 + `G17` |
| [ ] | `SEM-DEP-04` | `MCP-004 → TASK-003` | Port | PK07 网关消费内核状态与权限端口（Batches 1–2 已强化租户与实时 DB Manifest/授权守卫） | PK08 真实消费 + PK09 `G09`–`G11` |
| [ ] | `SEM-DEP-05` | `GOV-004 → TASK-003` | Port | PK07 动作资格与独立对账（Batch 2 已暴露 `ReconcileFact` HTTP/CLI） | PK08 联合执行 + PK09 `G09`–`G11` |
| [ ] | `SEM-DEP-06` | `REV-004 → GOV-004` | Prototype | PK01 隔离状态/DDL/守卫原型（Batch 4 完成 13-SQL 探针 + `FT-01`–`FT-09`） | PK07 实现 + PK09 故障注入 |
| [ ] | `SEM-DEP-07` | `REV-004 → REV-001` | Prototype | PK01 联合状态模型与夹具 | PK08 挂接 + PK09 联合验收 |
| [ ] | `SEM-DEP-08` | `REV-005 → GOV-002` | Prototype | PK02 最小替身身份/隔离夹具（Batch 4 已过 6 核心表非特权 RLS 原型） | PK04 真实授权 + PK09 负例 |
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
- [ ] **补立并签批 `ADR-0044`（v4.0 公共 API 逐入口服务端授权与路由映射）**：Batch 5 已完成 44×11 实码审计（[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)：`12 VERIFIED / 29 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`）与核心 fail-closed 加固（`batch5-api-auth-matrix.test.ts` 9/9 PASS）；请裁决 44 入口 `API_AUTHORIZATION_MATRIX.yaml` 的 `actor_class`/`permission` 名称，并明确现有 `/api/*` REST 路由是**增量映射对齐**（推荐，保护现有 Console 与 **100** 套测试）还是新增 v4.0 OpenAPI 兼容层，以及 3 项未建入口（`CloseEnvelope`、`CreateAgentSession`、`CloseAgentSession`）的实施范围。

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

- **当前事实与 Batch 4 新实证（`EV-09`, `EV-10`）**：
  1. `opc_dev` 仍仅有超级用户 `opc`（`rolsuper=t, rolbypassrls=t`），`migrations/0000–0010` 下 129/129 张表 `relrowsecurity = f`（0 条 `pg_policies`），`packages/kernel/src/db/client.ts` 未设置 `SET LOCAL app.company_id`。
  2. **Batch 4A `G01` v4.0.0 13-SQL 临时库探针实证（`EV-09`）**：全部 13 份候选脚本在 PG16 临时库 13/13 PASS，生成 **`97`** 张基表（**`97/97` RLS 启用**、`97` 条 Policy、`104` 个 Trigger）；精确比对发现与现有仓库 `0000–0010`（129 表）存在 **`69` 张共享表 / `28` 张仅 v4.0 表 / `60` 张仅仓库 M5–M7 与 Founder-Desk 表**。这以硬数据证明：**绝不可在现有库重放 v4.0 独立脚本（会直接丢失 60 张既有表），强烈支持下面的方案 A**！
  3. **Batch 4B & Batch 5B `G02`/`H14` 129 表候选迁移与隔离演练实证（`EV-10`, `EV-11`）**：[RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) 已完成全部 129 表 / 499 FK / 4 入口（96 `pool.query` + 35 `withTransaction`）/ 10 发现函数 / `opc_recovery` 只读序列与老库属主交接盘点，并在 `docs/migrations/0011_rls_candidate/` 备齐 `0011` 候选与原子回滚脚本；`tests/integration/batch5-rls-migration-readiness.test.ts`（**4/4 PASS**，测试专属一次性 PG16 容器，零触碰 `opc_dev` 与活跃 `migrations/`）已实证 129/129 全表双租户隔离、非特权 `opc_recovery` 灾备、老库属主交接 → `opc_migrator` 上线 → 原子回滚 → 重试再上线全链路。
- **请 Founder 拍板实施路径**：
  - [ ] **方案 A（强烈推荐 — M1 加固阶段前向增量一步到位）**：基于现有 `0000–0010`（保留全部 60 张 M5–M7/Founder-Desk 表）通过前向增量迁移 `0011_*` 创建非 `SUPERUSER`/非 `BYPASSRLS` 应用角色 `opc_app`（普通业务读写）与 `opc_runtime`（后台调度，按公司循环设置 `SET LOCAL app.company_id`），在 `withTransaction` 强制绑定租户 GUC，对多租户表启用 `ENABLE + FORCE ROW LEVEL SECURITY` 并补齐 `G02`/`H14` 全表负例测试。
  - [ ] **方案 B（分两步 — 仅限本地单租户研发过渡）**：M1 立即剥离应用连接的 `rolsuper`/`rolbypassrls` 权限（保留 `opc` 仅用于迁移）并接入 `SET LOCAL app.company_id`，严格禁止对外开放多租户；M2/Prod 门禁前完成 129 表全量 RLS 策略与 `G02`/`H14` 验证。

---

## 7. 生产级外部 `actionAdapter`、Egress 授权与 AI 运行时裁决

- [ ] **生产 `ExternalActionAdapterPort` 范围与外发授权**：
  - Batch 2 已上线运维对账入口（`GET /api/actions/reconcilable`、`POST /api/actions/attempts/:dispatchAttemptId/reconcile` 与 `opc action list-reconcilable`/`reconcile`）；生产 `apps/server/src/index.ts` 仍故意保持未注入 `actionAdapter`（所有外发 `prepare_action` 被 `blockUnconfiguredOutboundDispatch: true` 安全拦截）。
  - 请裁决：M1–M3 阶段是否**继续保持外发默认阻断**（仅对白名单只读 HTTP/Webhook 或指定单一低风险渠道开放受限适配器）？若开放，请逐项签署允许的目标域名/渠道、幂等键要求、对账查询能力，以及非幂等不可查询动作超时转 `MANUAL_REVIEW`（严禁自动重发）的运维规程。
- [ ] **沙盒 Egress 策略**：
  - Batch 2 已将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为仅 `'none'`（彻底移除误导性 `'restricted'`），并为 `ExternalMcpManager` 补齐 23 项 env 白名单与单租户 raw stdio opt-in。请确认全量维持 `--network=none`，或是否需要为特定受控工具设计独立域名白名单代理（需配套 `Q-07` 威胁模型与负例测试）。
- [ ] **Codex 编码运行时与神经 Embedding 选型**：
  - 确认授权对本地 `opc-local/codex:0.172.0-linux-x64` 执行活体生命周期验证与受控接入（绑定 Magpie 或指定官方 API 密钥及独立预算上限，关联 `Q-04`）。
  - Batch 3 已备好可选 `HttpEmbeddingProvider` 适配器（支持 64 维 `strict`/`truncate_l2`/`folded_l2`）与外调前鉴权守卫；请选定生产神经 Embedding 供应商/模型（或本地向量服务）及计费口径（关联 `Q-09`）。

---

## 8. 阻塞边界清晰划分（BLOCKED vs. 安全可逆工程切片执行进度）

### 8.1 强阻塞区（BLOCKED — 未获 Founder 书面签批严禁执行）
1. **宣告 `OPC-OS-v4.0.0-draft` 冻结或签署 `ADR-0001`–`0044` / 9 项 `SEM-DEP`**；
2. **自行设定默认租户配额值**（`max_agents`/`max_requests`/`max_queued`/`max_wait_ms`）或绕过 fail-closed；
3. **对 `opc_dev`/生产库执行非特权角色 + RLS 正式切换（§6 方案 A/B 未签批前）**；
4. **接入任何真实生产外部副作用渠道（`ExternalActionAdapterPort`）、开启沙盒非 `'none'` 外网 Egress 或运行未授权活体 Codex 代码修改**；
5. **对未经版权核验（`Q-15`）的真实外部网站执行商业抓取、发布或真实客户经营（M4/Prod）**；
6. **自动启用 M5–M15（`LP05`–`LP15`）长期工作包或放开自修改生产自动发布**；
7. **对现有 `opc_dev` 数据库做破坏性重建或重放 v4.0 13 份独立候选脚本**。

### 8.2 安全可逆工程切片（SAFE & REVERSIBLE — Batches 1–4 推进记录）
以下 Stage 0 列出的安全可逆工程切片**已全部在功能分支 `feat/v4-realignment-stage0-m0` 完成、实测（469/469 PASS）并通过 CrossVerify 独立审查**：
- [x] **Batch 1 (`d1de30e`)**：M0 `model-probe.ts`（`OPC_MODEL_*` 优先 + `OPC_PROBE_ALLOW_LIVE_MODEL=1`）& `coding-cli-probe.ts`（离线 Docker Codex 健康探测 + 刷新 `phase-0-probe-report.md`）；L5/L6 上下文分层（排除于 schema v1 checkpoint）+ DB 核验 `#resolveAuthorizedParentTaskId`（统一 `PASS` `inheritedDeliverables` 与父任务媒体）；每次工具调用实时重查 DB Manifest/主体/租约/守卫/Run/授权。
- [x] **Batch 2 (`b886df6`)**：租户隔离 `ManagedMcpGateway`（`#companyTools`/`forCompany`/`networkMode='none'`）与 `ExternalMcpManager`（`companyId`/每公司 `profileDir`/23 项 env 白名单/`bindingToken`/单租户 raw stdio opt-in）；权威 DB 能力头启动回填/对账（`reconcileCapabilityHeadToGateway`/`hydratePromotedToolsFromDb`/`beforeSandboxRun` `FOR SHARE`）；从 MCP 目录剔除 `Skill`；Kernel `CREATED` 拦截 + 回滚后持久 `DENY` 审计；HR Blocker #7 `opc.asset_lineage_edge` 实查；`ReconcileFact` HTTP & CLI 入口。
- [x] **Batch 3 (`7bfcffc`)**：可选 `HttpEmbeddingProvider` + 全入口向量接线对齐 + `CommandBus.preflightAuthorizeAndCheckReceipt` 外调前鉴权/幂等/连续性守卫；双通道非阻塞并发 `background-runtime.ts`（`tickHousekeeping` / `tickSteps`）+ 独立异常隔离 + 无上限 `bigint` 防饥饿老化；`@opc/org` Mailbox/Handoff TTL 清理；`@opc/operations` 轮转主动 UTC 扫描（`PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` 注意力收件箱；M7 `telemetryOnly: true` 灰度遥测写回；L5 活跃 `Skill` 三态作用域加载；完整 `CognitiveStrategyRecord`（`rrfK`/多轮/重排/CJK 预算/`supportsReasoningEffort`/`verificationTier` + SoD `P2` 交接）。
- [x] **Batch 4 (`dacb5c0`)**：`G01` v4.0.0 13-SQL 临时库实探（13/13 PASS，97/97 RLS，69/28/60 差异对照，`EV-09`）；`G03`/`Q-04` 离线只读 `codex-cli 0.172.0` 参数盘点（`EV-09`）；`G02`/`H14` 6 核心表非特权强制 RLS 隔离原型（1/1 PASS，`EV-10`）；显式 `FT-01`–`FT-09` 故障矩阵（9/9 PASS，`EV-10`）。
- [x] **Batch 5（当前提交，`EV-11`）**：GitHub Actions CI（`.github/workflows/ci.yml` + `.github/BRANCH_PROTECTION.md`）+ 根与 5 子包 `passWithNoTests: false` + 临时库迁移验证器（`scripts/verify-migrations.mjs`）；129 表 RLS 候选与原子回滚 SQL（`docs/migrations/0011_rls_candidate/`）+ [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) + 一次性 PG16 全矩阵演练（4/4 PASS）；[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)（44×11 实码审计）+ `CommandBus` 回滚后 `DENY` 去重/Oracle 关闭/实时 SSE 撤销（9/9 PASS）；复用双通道运行态完成多实例并发安全与多租户公平调度（34/34 PASS）；Embedding 上限与 External MCP 2PC 持久化/活 PID 跨进程锁/URL userinfo Basic Auth/HTTP 脱敏（28/28 单元 + 13/13 集成 PASS）；全仓 10/10 回归 `EXIT 0`。

**剩余可选安全可逆小切片（不越权、可独立于 Founder 签批外按需安排）**：
- [ ] Batch 5 Option 1 延期三项极窄衍生边界收口（见 `EV-11`：`external-mcp-config-store.ts` 同 server 并发双失败串行化与 `remove()` 同步清 `pendingActivations`；`background-runtime.ts` 单租户 >4,096 阻塞步溢出精确重审）；
- [ ] GitHub 远端分支保护规则激活（按 `.github/BRANCH_PROTECTION.md` 由仓库管理员在 GitHub 仓库设置启用）；
- [ ] HR `TRIAL` 试用授权与 `trial_envelope_id` 运行态对齐（M2 前置）；
- [ ] `replanTask` 统一走 `@opc/org` `lca-router.ts` 消除 `opc.plan_version` 直写旁路；
- [ ] 宿主机历史已退出 `opc-local-*` 容器例行清理与只读轮询审计降噪评估。
