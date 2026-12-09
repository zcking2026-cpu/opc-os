# OPC OS M0 阶段收口审查报告（M0 Closure Review — Batch 5.4）

> # 当前总裁定（EXECUTIVE VERDICT）
> - **M0 阶段状态（M0 STATUS）：`NOT_CLOSED`（BLOCKED ON EXTERNAL / FOUNDER / ADMIN GATES）**
> - **M1 准入决定（M1 ENTRY DECISION）：`DO NOT ENTER M1`（严禁进入 M1 正式开发/收口阶段）**
> - **审查基线（Baseline）：** 仓库 `https://github.com/zcking2026-cpu/opc-os`，分支 `feat/v4-realignment-stage0-m0`，远端 CI 绿灯基线 `ce8aee2806364df3a26457f7282701e06b8b9d23`（Batch 5.3.1，GitHub Actions Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) **9/9 Checks PASS**，`.github/workflows/ai-ux-live.yml` 零自动触发）叠加 **Batch 5.4 本地提交前加固与治理对齐**（Batch 5.4 远端 CI 尚未推送触发，严禁伪造远端 Run ID）。
> - **治理铁律（Non-Authority & Honesty Rule）：**
>   1. **绝不宣告 M0 完成或准入 M1**：[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全量决策台账当前签批率严格为 **`0%`（`0/51` 全量决策项已签）**。必须清晰区分**全量台账口径（`0/51`）**与**M0→M1 准入必签决策子集**：
>      - **M0→M1 准入必签子集（全部未签前严禁准入 M1）：** Wave 1–3 M0/M1 决策项（`Q-03` / `Q-04` / `Q-06` / `Q-07` / `Q-10` / `Q-13` / `Q-15`）、§5 的 4 个有限非负租户配额整数（`max_agents` / `max_requests` / `max_queued` / `max_wait_ms`）、§3 核心 M0/M1 `ADR-0001..0043` + 补立 `ADR-0044`、§2 全部 9 项 `SEM-DEP-01..09`、§4 MVP 商业基线，以及 **§6 RLS 路径二选一（仅须签批方案 A 或方案 B 之一即完成 §6 裁决，严禁且无需同时勾选互斥的两项）**；叠加外部活体/合规前提与远端 GitHub Branch Protection 激活全部闭环后方可重审 M0 关门与 M1 准入（实库 `0011` 非特权 RLS 切库在 §6 未签前严禁执行；签批方案 A 后须在 M1 加固阶段完成作为 M1 退出/M2 准入硬门禁，签批方案 B 后须于 M1 剥离应用特权并启用 `SET LOCAL app.company_id`，并于 M2/Prod 准入前强制完成 129 表全量 `FORCE RLS` 晋升与切库）。
>      - **明确不阻塞 M0→M1 准入的排除项：** **6 项 M5–M15 长期条件项（`Q-L01`–`Q-L06`，见 [FOUNDER_DECISIONS.md §1.2](./FOUNDER_DECISIONS.md)）** 与 **§7 生产外部出站渠道授权**（前提是 M1 阶段继续按 `M1-G10` 保持 `blockUnconfiguredOutboundDispatch: true` fail-closed 阻断）。
>   2. **严格区分验证边界**：一次性 Docker PG16 容器演练（`LOCAL_PG16_DOCKER`）**不等于** `opc_dev` 或生产库实装；Batch 5.3.1 远端 CI Run `#48250600611` **不等于** Batch 5.4 推送后的远端 CI 实跑；设计包 `V0/V1_DESIGN_ONLY` **不等于** `V2–V5` 运行态验收；**`REAL_PRODUCTION_BUSINESS = 0`**。
>   3. **不降标准注水**：本报告沿用 Batch 5.4 §8 严格四态口径（`VERIFIED` / `PARTIAL` / `BLOCKED` / `NOT_STARTED`），并与 6 态全量追溯矩阵（[DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md) / [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md)）保持精确 1:1 映射——原 6 态中仅存的 1 项 `IMPLEMENTED_UNVERIFIED`（`EVA-EXT-001`）在本审查中**保守归入 `PARTIAL`**（绝不抬升为 `VERIFIED`）。

---

## 1. M0 全部 31 项原始需求逐项收口审计（`PK00`–`PK03` Item-by-Item Closure Audit）

> **来源权威：** `OPC-OS-v4.0.0-draft/specifications/TRACEABILITY_MATRIX.csv`（M0 工作包 `PK00`–`PK03` 共 **31** 项需求，零遗漏逐条核查；与 [DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md) 逐行一致）。

### 1.1 31 项需求统计总览（严格 4 态口径 ↔ 6 态追溯对齐）

| 工作包 | 硬依赖 | 范围摘要 | 总数 | `VERIFIED` | `PARTIAL` | `BLOCKED` | `NOT_STARTED` | 6 态追溯对齐说明 |
|---|---|---|---:|---:|---:|---:|---:|---|
| **`PK00`** | `—` | 冻结来源、语义、验收与最小样本（`F28`） | **4** | 0 | 3 | 1 | 0 | 完全一致（`0/3/0/1/0/0`） |
| **`PK01`** | `PK00` | PG 版本、新库 DDL/API/Schema（`001–007→013`）、锁序原型（`F29`） | **13** | 1 | 11 | 1 | 0 | 完全一致（`1/11/0/1/0/0`） |
| **`PK02`** | `PK00` | 沙盒/隔离威胁模型与第三方/供应商/Codex 实探 | **2** | 0 | 1 | 1 | 0 | 完全一致（`0/1/0/1/0/0`） |
| **`PK03`** | `PK00` | 固定评测留出集、静态权重画像与基准（`F27`） | **12** | 0 | 12 | 0 | 0 | 含 1 项 6 态 `IMPLEMENTED_UNVERIFIED`（`EVA-EXT-001`）保守归入 `PARTIAL`（6 态：`0/11/1/0/0/0`） |
| **M0 合计** | **`PK00`–`PK03`** | **全部 31 项 M0 原始需求** | **31** | **1** *(3.2%)* | **27** *(87.1%)* | **3** *(9.7%)* | **0** *(0.0%)* | **6 态合计：`1 VERIFIED / 26 PARTIAL / 1 IMPL_UNVER / 3 BLOCKED / 0 NOT_STARTED`** |

### 1.2 全部 31 项逐条审查明细表

| # | Req ID | 来源包 (`P` 级) | 需求摘要（Verbatim v4.0） | 审查状态 | 代码与实测证据（截至 Batch 5.4） | 剩余缺口 / Founder 门禁 |
|---:|---|---|---|---|---|---|
| 1 | **`HND-001`** | `PK00` (`P1`) | 原始经营方向：AI-native OPC 经营媒体/内容/产品/软件/工具；全面预先设计而非首版全建 | **`PARTIAL`** | 分阶段实现 M1–M7 核心包与 Console；Batch 5.3.1 远端 CI Run `#48250600611` 9/9 PASS（`EV-15`）。 | `OPC-OS-v4.0.0-draft` 宪法、`ADR-0001..0043` 与 MVP 商业契约参数（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1/§3/§4）均未获 Founder 签批。 |
| 2 | **`SPEC-M001`** | `PK00` (`P1`) | 愿景、宪法与人类主权工程契约 | **`PARTIAL`** | `CommandBus` 权限/SoD/预算硬顶/缺席挂起 `WAITING_APPROVAL` 经 PG16 验证；Batch 3 已将主动 UTC 扫描与 `P1`/`P2` 注意力收件箱接入 `background-runtime.ts`（`EV-08`）；Batch 5.3/5.3.1 补齐 `GET /api/approvals/history`（`approval-history-api.test.ts` 5/5 PASS，Batch 5.4 已并入 CI）。 | 正式宪法、Founder 缺席预授权边界与止损熔断阈值未在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §4 书面签批。 |
| 3 | **`FD-01`** | `PK00` (`P0`) | 底层依赖图及 56 领域映射 | **`PARTIAL`** | pnpm Monorepo 8 包无环编译通过（`typecheck` PASS）；301 需求追溯矩阵（[DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md)）覆盖 100%。 | 仓库缺少自动 CI 边界校验脚本对照 v4.0 `FOUNDATION_DAG.yaml` / `COVERAGE.csv` 验证 `FG-01..30` / `A01..A56` 最小切片边界。 |
| 4 | **`AUD-01`** | `PK00` (`P0`) | 活动基线单一权威、来源和历史归档 | **`BLOCKED`** | Stage 0 已完成设计包 493 文件哈希与 9 处内部冲突盘点（`EV-01`、`CONF-V4-01..09`）；[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 锚定 3 跳上游 SHA-256 溯源。 | **强阻塞**：待 Founder 正式冻结 v4.0 单一权威基线、裁决 `Q-03`（11 消息 / 16 操作）、确认 `Q-01`/`Q-02` 历史归档口径并签批 `ADR-0001..0044`。 |
| 5 | **`DOC-001`** | `PK01` (`P1`) | 保留历史与来源：八份可编辑 Markdown，明确用户/建议/待验证 | **`PARTIAL`** | 历史分阶段计划、探针证据与全套治理文档持续保留且不覆盖历史记录（`EV-01`–`EV-16`）。 | 早期阶段文档缺显式 U/D/V 来源标注；`Q-01` 早期原始转录与 `Q-02` `WGT-R-*` 重建别名待 Founder 书面确认。 |
| 6 | **`HND-028`** | `PK01` (`P0`) | 统一契约错误时间迁移：14 错误码；六时间；Schema 兼容旧 Run；代码回滚不等于数据回滚 | **`PARTIAL`** | `pnpm test:migrations`（11/11 迁移 SHA-256 账本 + 幂等重放）、规范 JSON 与 `0011` 无损原子回滚（`batch5-rls-migration-readiness.test.ts` 8/8 PASS）已验证。 | 仓库沿用自定义 `OpcErrorCode`（未与 v4.0 14 码 `ERROR_CODES.md` 一一对齐），缺少 6 时间字段全表审计与机器可读 OpenAPI/JSON Schema 文件。 |
| 7 | **`HND-041`** | `PK01` (`P1`) | 覆盖与审查：32 领域矩阵/六专业审查/返工风险/持续 `ARCHITECTURE_GAPS` | **`PARTIAL`** | 持续维护 [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md)、[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 与本审查报告，并执行多轮 CrossVerify 独立交叉审查。 | v4.0 `GAP-01..55` 仍处于 `OPEN`；PR 侧尚无自动门禁强制校验 32 领域覆盖与返工风险。 |
| 8 | **`HND-042`** | `PK01` (`P0`) | 文档可追溯与边界：编号/来源/优先级/设计实现验收/模块数据接口异常安全测试依赖；原原则修订建议实验；不编造原文不称已实现 | **`PARTIAL`** | 301/301 需求与 44/44 API 均具备 `file:line` 实证索引；`batch5-api-auth-matrix.test.ts` Test 7 程序化校验嵌入式 YAML 摘要与矩阵一致性。 | 尚未作为全分支强制 CI 门禁运行；远端 GitHub Branch Protection 当前仍为 `NOT_ACTIVE`（`protected: false`）。 |
| 9 | **`SPEC-M029`** | `PK01` (`P0`) | 统一数据模型、API 与事件契约工程契约 | **`PARTIAL`** | `CommandBus` 幂等回执、不可变 Outbox、Batch 5.4 SSE 凭据脱敏（`packages/shared/src/redaction.ts` + `formatSseFrame`）与实时 Token 撤销断流已验证。 | `replanTask` 仍绕过 `lca-router.ts` 直写 `opc.plan_version`；`opc.inbox_receipt` 为死表；零 `OPENAPI.yaml`；44 API 中仍有 `27 PARTIAL` + `3 NOT_STARTED`。 |
| 10 | **`REV-004`** | `PK01` (`P0`) | 核心数据模型及版本/事务约束 | **`VERIFIED`** | 11/11 迁移（129 `opc.*` 表 / 499 复合租户 FK / CAS / `protect_immutable_fact()` / `event_seq` / 锁序）通过 `pnpm test:migrations` 与 M1–M7 PG16 套件；Batch 4A `EV-09` v4.0 13-SQL 临时库探针 **13/13 PASS**（97 表 / 97/97 RLS，69/28/60 差异量化）；Batch 5/5.4 `batch5-rls-migration-readiness.test.ts` **8/8 PASS** 验证全 129 表 RLS 兼容与无损回滚。 | 实库 `opc_dev` RLS 正式切换单列于 `ENG-002`/`G02`/`H14`（Founder §6 阻塞）；`SEM-DEP-06`/`07` 签字单列于 `AUD-02`。核心数据模型与版本/事务不变量本身在 M0 阶段已实证满足。 |
| 11 | **`ENG-007`** | `PK01` (`P0`) | 最小机器可读接口与数据库契约 | **`PARTIAL`** | PG16 DDL 迁移稳定；Batch 5.4 Track A 已向 6 个顶层 + 1 个嵌套实时 `routes.ts`（`CREATE_TASK_STEP_SCHEMA` 嵌套于既有 `.strict()` `CREATE_TASK_BODY_SCHEMA`，`TRANSITION_TASK_BODY_SCHEMA` 保持 strip）与 11 个顶层 + 1 个嵌套 `org-routes.ts`（8 个 HR Body + 嵌套 `dependencies` 子项 + 3 个 HR Query = 12 处 `.strict()`，全仓合计 17 个顶层 + 2 个嵌套 = 19 处 `.strict()` 调用）补齐 `.strict()`；44 入口审计推进至 `14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`。 | 仓库仍无 `OPENAPI.yaml` 或 JSON Schema 契约文件；现行 REST `/api/*` 与 v4.0 44 入口映射及权限名对齐仍待 `ADR-0044`。 |
| 12 | **`ENG-008`** | `PK01` (`P0`) | 开发包 DAG 及里程碑追溯 | **`PARTIAL`** | [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md) 与 [DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md) 完成 29 个工作包（`PK00–PK17`, `LP05–LP15`）逐包对齐。 | 代码目录与历史 Phase 0–7 里程碑结构不同于 v4.0 `DEVELOPMENT_DAG.yaml` / `LONG_TERM_DAG.yaml`，且无自动 CI DAG 校验器。 |
| 13 | **`AGX-001`** | `PK01` (`P0`) | 多对象 Agent 生命周期及联合状态 | **`PARTIAL`** | Batch 2 闭合 `CREATED` 执行撤销与回滚后 `DENY` 审计（`EV-07`）；Batch 5.4 Track A 在 `batch5-api-auth-matrix.test.ts` Tests 10–11 完成 `#36 TransitionManifest`（全部 6 路由）与 `#37 TransitionIdentity` 实时 HTTP 全生命周期闭环（`14 VERIFIED`）。 | HR `TRIAL` 试用 Agent 仍以 `CREATED, active=false` 且 0 授权创建（`trial_envelope_id` 未消费）；缺少 `opc.agent_session` 实体。 |
| 14 | **`AGX-015`** | `PK01` (`P0`) | 配置与会话持久化候选迁移 | **`PARTIAL`** | `0002_m2_org_and_hr.sql` 与 `0009_founder_threads_and_media.sql` 在 PG16 与 CI `migrations` 均通过；`docs/migrations/0011_rls_candidate/` 已暂存 129 表 RLS 候选与回滚。 | 缺少 v4.0 `opc.agent_session` 表；实库 `opc_dev` 仍 `0/129` RLS（待 Founder §6）；Manifest 缺 `allowedModels`/`memoryScopes`/`executionTiers` 字段。 |
| 15 | **`FD-02`** | `PK01` (`P0`) | 身份唯一权威和 Run 配置固定迁移 | **`PARTIAL`** | 复合 `(company_id, id)` 外键、`principal.agent_lifecycle` 与 Batch 1 实时 DB Manifest 工具守卫均在 PG16 通过；一次性 PG16 129 表 RLS 演练 `8/8 PASS`。 | 实库 `opc_dev` 仍无非特权角色与强制 RLS（待 Founder §6）；多层策略交集（`H11`）及 Manifest 模型/记忆/执行层上限尚未在运行态强制执行。 |
| 16 | **`FD-03`** | `PK01` (`P0`) | Agent 命令和端口统一契约 | **`PARTIAL`** | 18 个收敛 `CommandBus` 命令 + Batch 5.4 单一来源 `executeWithDeniedAudit`（`packages/kernel/src/bus.ts`）+ `ReconcileFact` HTTP/CLI + 14/44 `VERIFIED` API。 | 零 `OPENAPI.yaml`；`getCommandResult`、`openEnvelope`、`delegateEnvelope`、`grantPermission`、`createPrincipal`、`registerProviderAccount`、`addProviderLimitRule` 仍无 HTTP 路由；3 项 v4.0 操作（`CreateSession`、`TransitionSession`、`CloseEnvelope`）为 `NOT_STARTED`。 |
| 17 | **`AUD-02`** | `PK01` (`P0`) | 基础切片显式契约与后置综合验收 | **`BLOCKED`** | Batch 4/5/5.4 已交付 v4.0 13-SQL 临时库探针（`EV-09`）、`m0-rls-isolation-prototype`（1/1）+ `batch5-rls-migration-readiness`（8/8）、`FT-01..09`（9/9）与 44 API 审计（`14/27/0/3`）。 | **强阻塞**：待 M0 Lead 书面签批全部 9 项 `SEM-DEP-01..09`、补立/签批 `ADR-0044` 完成 `H04` 44-op OpenAPI 契约、并获 Founder §6 批准执行实库 `H14` RLS 切换。 |
| 18 | **`REV-005`** | `PK02` (`P0`) | 正式威胁模型及隔离原型 | **`PARTIAL`** | `DockerSandboxRunner` 6/6 隔离、`networkMode='none'`、`ExternalMcpManager` 23 项环境变量白名单/每公司 `profileDir`/2PC 持久化、一次性 PG16 129 表强制 RLS（8/8 + 1/1 = 9/9 PASS）及 Batch 5.4 `API-01..04` 安全加固均已验证。 | 缺少经 Founder 签署的正式 `THREAT_MODEL.md`（`Q-07`）；默认 Docker 尚未被证明构成防逃逸强隔离（缺 microVM/gVisor 评估结论）；`LocalExternalMcpConfigStore` 锁文件仅限单机本地文件系统；实库 `opc_dev` RLS 未切换（§6）。 |
| 19 | **`FD-04`** | `PK02` (`P0`) | 第三方依赖与隔离/供应商实际探测 | **`BLOCKED`** | Batch 1/4 完成 `probe:phase0`（Magpie 活体模型 + Docker 6/6 + 离线 `--network=none --read-only` `codex-cli 0.172.0` 健康与 `--help`/`exec --help` 参数盘点，`EV-06`/`EV-09`）。 | **强阻塞**：受 `Q-04`/`Q-07` 阻塞，`opc-local/codex:0.172.0-linux-x64` 活体 `CodingRuntimePort` 生命周期单元（`start`/`status`/`events`/`checkpoint`/`resume`/`cancel`/`artifacts`/`usage`/`cleanup`）仍严格保持 **`unknown`**。 |
| 20 | **`WGT-R-008`** | `PK03` (`P1`) | 质量感知与独立验收 | **`PARTIAL`** | SoD 步骤验收（`VerifyStep` 生产者≠验收者）、返工成本结算与 M3 新闻去重留出集在 PG16 验证；Batch 5.4 补齐 `VerifyStep` base-auth-first 与跨租户 `404` 一致性。 | 仅 T0 步骤具备自动独立验收，非 T0 步骤停在 `PENDING_REVIEW` 待人工验收；冻结留出 Rubric 仅覆盖 M3 单一夹具。 |
| 21 | **`WGT-R-010`** | `PK03` (`P1`) | 权重更新置信度与漂移 | **`PARTIAL`** | Wilson 下界、冷启动与漂移回滚在 `m6-routing-calibration.test.ts`（PG16 HTTP）验证通过。 | 100% 为 HTTP 孤岛，与 `background-runtime.ts` 实时执行链零连接，无在线漂移反馈闭环。 |
| 22 | **`INT-009`** | `PK03` (`P1`) | 权重置信度管理 | **`PARTIAL`** | Wilson 置信区间与样本量追踪通过单测与 PG16 HTTP 集成测试。 | 实时 Worker 与模型路由从未消费置信区间或冷启动未知标记。 |
| 23 | **`SCH-EXT-002`** | `PK03` (`P1`) | 端到端质量预算 | **`PARTIAL`** | `transitionTask` 在 PG16 强制所有活跃计划步骤达 `SUCCEEDED+PASS` 后方可转 `COMPLETED`。 | 缺少针对根任务 `acceptance_criteria` 的独立根级证据综合验收器（防止子步骤全过但遗漏根验收条件）。 |
| 24 | **`EVA-EXT-001`** | `PK03` (`P2`) | Agent 及资产贡献归因 | **`PARTIAL`** *(原 6 态 `IMPLEMENTED_UNVERIFIED` 保守映射)* | `getPerformanceAttributionView`、`POST /api/revenue/attribution` 与 `BusinessRevenueTab.tsx` 已实现并通过合成 PG16 HTTP 测试（`m4-revenue-and-performance.test.ts`）。 | 零真实商业运营数据集与反事实归因实证（`Q-12`/`GAP-12`）；严格不得因合成测试通过而抬升为 `VERIFIED`。 |
| 25 | **`EVA-EXT-002`** | `PK03` (`P1`) | 延迟经营反馈 | **`PARTIAL`** | 不可变 `commercial_fact` 与追加式 `commercial_reconciliation` 延迟现金/退款对账在 PG16 HTTP 测试通过。 | 纯人工 HTTP 入口，未回流路由/权重评测，无真实支付 Webhook。 |
| 26 | **`EVA-EXT-003`** | `PK03` (`P1`) | 评测覆盖与样本偏差管理 | **`PARTIAL`** | 失败项保留于分母且 Wilson 置信区间计算在 `m3-execution-rag-and-experiments.test.ts` / `m6-routing-calibration.test.ts` 通过。 | **`Q-10` 未裁决**：缺少预注册分层样本量、统计检验力规则与非异常任务随机抽检采样器。 |
| 27 | **`HND-019`** | `PK03` (`P1`) | 权重评测与治理：独立验证抽检；偏差区间样本 holdout 延迟反馈归因非因果；人工混合自动/版本审批解释/防震荡冷启动探索漂移 | **`PARTIAL`** | M3/M4/M6 单项评测与校准服务均在 PG16 HTTP 测试通过。 | 缺少实时运行态反馈环、随机抽检器及经 Founder 预注册的 `Q-10` 留出集统计方案。 |
| 28 | **`HND-033`** | `PK03` (`P1`) | 测试与批量影响：内核不变量；unit/contract/integration/Agent/RAG/property/security... | **`PARTIAL`** | 远端 CI Run `#48250600611` **9/9 PASS**（含 39 文件 M1–M7 `189/189`、`m1-budget-and-quota` `9/9`、`ui-e2e` `20/20`）；Batch 5.4 将 `approval-history-api.test.ts`（5/5）并入 CI（**60/60** 集成文件全覆盖）并跑通 `batch5-api-auth-matrix`（12/12）与 `batch5-rls-migration-readiness`（8/8）；具备 opt-in Live AI UX 探索与确定性复核门禁（`scripts/ai-browser-qa.ts`）。 | 默认 CI 自动化活体模型 E2E 仍为 **`0`**；无属性测试（Property-based）、混沌/压测测试；实库非特权 RLS 测试待 §6 切换后补齐；**`REAL_PRODUCTION_BUSINESS = 0`**。 |
| 29 | **`HND-038`** | `PK03` (`P1`) | 对照与性能口径：A 单/B 固定多/C OPC；故障注入基线上线门槛；全部数字示例非实测 | **`PARTIAL`** | 合成 PG16 A/B/C 实验框架测试与显式 `FT-01..09`（9/9）通过。 | `experimentArmRunner` / `experimentOutputEvaluator` 未在 `apps/server/src/index.ts` 生产接线；缺少 `Q-10` 预注册 Rubric/样本量与 `Q-15` 合法商业数据源。 |
| 30 | **`SPEC-M025`** | `PK03` (`P1`) | 独立评测、抽检与端到端验收工程契约 | **`PARTIAL`** | 留出集隔离与 `producer !== verifier` SoD 在 PG16+Docker 验证通过。 | 缺少非异常运行随机抽检器、非 T0 自动独立验收 Agent 与根级遗漏检查。 |
| 31 | **`AGX-011`** | `PK03` (`P0`) | 20 维能力基准、来源与画像版本 | **`PARTIAL`** | `opc.capability_profile_metric` 表与指标守恒校验在 PG16 测试通过。 | 缺少标准化 20 维 Agent 能力基准评测集、溯源评测脚手架及运行态实时画像消费。 |

---

## 2. M0 硬退出门禁审计矩阵（M0 Exit Gates Audit）

| 门禁 ID | 门禁类别 | 规格来源 / 目标 | 当前判定 | 实测证据（截至 Batch 5.4） | 未闭环原因 / 解锁条件 |
|---|---|---|---|---|---|
| **`G01`** | M0 主门禁 | 新库迁移序列、表/FK/不变量与 v4.0 13-SQL 探针 | **`PASS` *(技术探针)* / `PARTIAL` *(正式收敛)*** | `pnpm test:migrations`（11/11 迁移、129 表、499 复合 FK、`0` 偷跑 `0011_*`）PASS（含 Run `#48250600611`）；Batch 4A `EV-09` v4.0 13-SQL 临时库探针 **13/13 PASS**（97 表、97/97 RLS、69/28/60 差异量化）。 | Founder 未在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 签批前严格禁止将 `0011_*` 晋升至活跃 `migrations/` 或执行实库切换；签批后按所选方案晋升并遵守对应截止点（**方案 A**于 M1 加固阶段 / M1 退出前完成实库 `0011` 切库；**方案 B**于 M1 剥离应用特权 + `SET LOCAL app.company_id`，并于 M2/Prod 准入前将 `0011` 晋升并完成 129 表全量切库）。 |
| **`G02`** | M0 路径拍板 / M1 退出门禁 | 非 `SUPERUSER` / `NOBYPASSRLS` + 强制 PostgreSQL RLS 租户隔离（**M0→M1 准入**要求 Founder §6 书面拍板；**实库切库**按所签方案归属 M1 退出或 M2/Prod 前） | **`BLOCKED`** *(一次性原型 PASS；§6 未签)* | 一次性 PG16 容器演练全部通过：`m0-rls-isolation-prototype.test.ts` **1/1 PASS** + `batch5-rls-migration-readiness.test.ts` **8/8 PASS**（129/129 全表隔离、10/10 发现函数、`F-006` 函数默认 ACL、含 `0011` DR 与无损回滚重试）。 | `opc_dev` 与活跃 `migrations/0000..0010` 仍为 **`0/129` 表开 RLS**、仅超级用户 `opc`。**统一门禁边界（与 `FOUNDER_DECISIONS.md` §6、`RELEASE_READINESS.md` §1/§2.1 及 `M1-G04` 完全一致）**：Founder §6 未签前，M0 关门与 `M1-G04`（M1 准入）严格 `BLOCKED` 且禁止切库；签批**方案 A**（推荐）后解锁 M1 准入，并将 4 入口（`103` `pool.query` + `35` `withTransaction` + `1` 原始 `pool.connect()` `evolution-pipeline.ts:3883-3963`）重构与实库 `0011` 切库作为 **M1 退出 / M2 准入硬门禁**；签批**方案 B**后解锁 M1 准入（须书面确认单租户过渡风险），M1 剥离应用特权 + `SET LOCAL app.company_id`，M2/Prod 前强制完成 129 表全量 RLS（如 Founder 后续拟将实库 `0011` 切库前置至 M1 准入前，须另行书面修改 §6 决策）。 |
| **`G03`** | M0 主门禁 | 外部模型供应商与 Codex 编码运行时真实能力探测 | **`BLOCKED`** *(Magpie + 离线 Codex PASS；活体 Codex `unknown`)* | `pnpm probe:phase0`（Magpie `codex/gpt-6.2-sol` + 离线 Docker Codex 健康、`EV-06`）与离线 `--network=none --read-only` `codex-cli 0.172.0` 参数盘点（`EV-09`）PASS。 | 活体 `CodingRuntimePort` 生命周期（`start`..`cleanup`）仍为 **`unknown`**，严格等待 Founder 签批 `Q-04` 与 `Q-07`。 |
| **`G04`** | M0 主门禁 | 沙盒硬隔离实测与正式威胁模型 | **`PARTIAL`** *(Docker 6/6 PASS；威胁模型未签)* | `DockerSandboxRunner` 6/6 PASS（含 Run `#48250600611` `docker-sandbox` PASS）、`SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode='none'`、`ExternalMcpManager` 23 项 env 白名单。 | 缺少 Founder 签署的正式 `THREAT_MODEL.md` 与 `Q-07` 非信任代码强隔离决策（Docker vs microVM/gVisor/Firecracker）。 |
| **`E01`** | M0/M1 门禁 | 干净数据库 DDL 与版本迁移可执行性 | **`PASS` *(隔离临时库)* / `PARTIAL` *(正式 `0011`)*** | `migrations` CI 检查 PASS（11/11）；v4.0 13-SQL 临时库 `13/13 PASS`；`0011` 候选+回滚一次性容器 `8/8 PASS`。 | 正式 `0011_rls_non_superuser.sql` 进 `migrations/` 等待 Founder §6 签批。 |
| **`H04`** | M0/M1 门禁 | 44 入口强类型机器可读 OpenAPI / 命令契约 | **`BLOCKED`** | Batch 5.4 已新增 **19 处 `.strict()` 校验**（**17 个顶层 Schema + 2 个嵌套 Schema**：`routes.ts` 6 顶层 + 1 嵌套 `CREATE_TASK_STEP_SCHEMA`，`TRANSITION_TASK_BODY_SCHEMA` 保持 strip；`org-routes.ts` 8 HR Body 顶层 + 1 嵌套 `dependencies` 子项 + 3 HR Query 顶层），44 入口实码审计推进至 `14 VERIFIED / 27 PARTIAL / 3 NOT_STARTED`。 | 零 `OPENAPI.yaml`；缺少 `ADR-0044` 裁决 REST `/api/*` 增量映射策略与 3 项 `NOT_STARTED` 操作范围。 |
| **`H14`** | M0/M1 门禁 | 生产/开发实库全表非特权 `FORCE RLS` 与连接池隔离 | **`BLOCKED`** *(暂存演练 PASS；§6 未签)* | `docs/migrations/0011_rls_candidate/` 暂存演练 `8/8 PASS`（含 `max: 1` 连接池 `pg_backend_pid()` GUC 复位、严格 `app.company_id`、`F-006` 默认函数 ACL 与 §8 `rolinherit` 门禁）。 | 实库 `opc_dev` 仍 `0/129` RLS；Founder §6 未签前 `M1-G04` 严格 `BLOCKED` 且禁止切库；签批方案 A 后于 M1 加固阶段完成实库 `0011` 切库与 4 入口重构（M1 退出硬门禁），签批方案 B 后于 M1 剥离应用特权并在 M2/Prod 前强制完成 129 表全量 `FORCE RLS`。 |
| **`API-01`–`API-04`** | M0/M1 门禁 | 44 入口服务端授权、租户边界、SoD、脱敏与 `DENY` 审计（分两阶段解耦：M0→M1 准入见 `M1-G02`；实库 RLS 复验归属 §6 所选切库门禁） | **`PARTIAL`** | [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 44/44 实码盘点：**`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**；Batch 5.4 Track A 完成单源 `executeWithDeniedAudit`、base-auth-first、跨租户 `404` 齐平、SSE 脱敏、`WakeStep` `READ_ONLY` 冻结与 `#36`/`#37` 实测（`batch5-api-auth-matrix.test.ts` **12/12 PASS**，12 套集成 **73/73 PASS**）。 | **阶段 1（M0→M1 准入，`M1-G02`）：** 需 Founder 签批 `ADR-0044`、发布机器可读 API 契约（`OPENAPI.yaml`/对齐映射）、在本地/CI PG16 授权套件（`batch5-api-auth-matrix.test.ts`）收敛关键 M1 API 差异（27 项 `PARTIAL` 中高危项），并明确 3 项 `NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`）的实施范围。**阶段 2（准入后实库 RLS 复验，与 `M1-G04` 无循环依赖）：** `API-01..04` 在实库非特权 `opc_app` + 129 表 `FORCE RLS` 下的正式关门复验明确归属 Founder §6 所选路径对应的后续切库门禁（**方案 A 为 M1 退出 / M2 准入**；**方案 B 为 M2 / 生产准入前**）。 |
| **`FG-27`** | M0 基础切片 | `PK03` 固定评测留出集与静态权重基线 | **`PARTIAL`** | 合成留出夹具与 M3/M6 评测代码通过 PG16 测试。 | 缺 Founder `Q-10` 预注册留出集/样本量/非劣效边界与 20 维基准。 |
| **`FG-28`** | M0 基础切片 | `PK00` 来源、语义、验收与最小样本冻结 | **`BLOCKED`** | 治理台账与冲突清单（`CONF-V4-01..09`）已备齐。 | `OPC-OS-v4.0.0-draft`、`Q-03`、`Q-10`、`ADR-0001..0044` 全部未获 Founder 签批。 |
| **`FG-29`** | M0 基础切片 | `PK01` PG 版本、DDL/Schema 与锁序原型 | **`PARTIAL`** | PG 16.16、`0000..0010`、v4.0 13-SQL 探针、`FT-01..09` 与锁序测试全部 PASS。 | `SEM-DEP-01..09` 与 `ADR-0011`/`0016` 尚未由 Founder/M0 Lead 书面签字。 |
| **次级门禁-1** | 仓库工程门禁 | **远端 GitHub Branch Protection / Rulesets** | **`BLOCKED`** *(管理员操作)* | [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 已于 `2026-12-09T10:16:59Z` 完成实时 REST API + 认证 `github` MCP 核验并交付可执行 Option A（Repository Rulesets，`integration_id: 15368`，`bypass_actors: []`）与 Option B 脚本 + §7 模式化自动校验脚本。 | 远端全部 4 条分支（`main`、`fix/core-reliability-remediation`、`feat/v4-realignment-stage0-m0`、`feat/magpie-codex-models`）实查均为 **`protected: false`、`rulesets: []`、且 4/4 `/rules/branches/{branch}` 均返回 `200 []`**，待唯一管理员 `zcking2026-cpu` 亲自激活并跑通 §7 `mode1` 校验。 |
| **次级门禁-2** | 数据库工程门禁 | **`0011` RLS 路径拍板与实库切换门禁** | **`BLOCKED`** *(Founder §6 未签)* | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) + `docs/migrations/0011_rls_candidate/` + 一次性 PG16 8/8 演练全部就绪。 | 严禁越权触碰 `opc_dev` 或活跃 `migrations/`；Founder §6 未签前 `M1-G04` 严格 `BLOCKED`；签批方案 A 后于 M1 加固阶段按三阶段 Runbook 完成实库切库（M1 退出硬门禁），签批方案 B 后于 M1 剥离应用特权并于 M2/Prod 前强制完成 129 表全量 `0011` 切库。 |
| **次级门禁-3** | 灾备工程门禁 | **含 `0011` 的非特权 `opc_recovery` DR 演练与持久恢复交接** | **`PASS` *(一次性 PG16 演练)* / `BLOCKED` *(跨机生产)*** | Batch 5.4 Track B 在 `batch5-rls-migration-readiness.test.ts`（8/8 PASS）实测含 `0011` 的 `opc_recovery` 演练、持久 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` §3.2-E 属主交接与 §6.3 Step 3 非特权前属主复权。 | 仍属单机一次性 Docker PG16 演练；生产跨机外部单调 `recovery_epoch` 锚（`Q-14`）与实测 RTO/RPO（`Q-08`）仍为 0。 |
| **次级门禁-4** | CI 质量门禁 | **GitHub Actions 9/9 必检绿灯与 60/60 集成测试入网** | **`PASS` *(Batch 5.3.1 远端)* / `PARTIAL` *(Batch 5.4 待推)*** | Batch 5.3.1 Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 PASS（含 `m1-budget-and-quota` 9/9、`ui-e2e` 20/20）；Batch 5.4 已将 `approval-history-api.test.ts` 并入 `core-governance-and-batch5` 分片（19 → **20 文件**，60/60 集成全入网）。 | Batch 5.4 变更尚在本地提交前状态，须提交推送并实测取得 Batch 5.4 远端 9/9 GREEN 后方可刷新 CI 基线。 |

---

## 3. Batch 5.4 §8 强制七项收口结论（Mandatory 7 Closure Sections）

### 3.1 M0 已完成需求（Completed / `VERIFIED` Requirements）

在严格遵循“绝不降低验证标准”的口径下，M0 全部 31 项原始需求中，**当前仅 `1` 项达到 `VERIFIED`**：
- **`REV-004`（`PK01` / `P0` — 核心数据模型及版本/事务约束）：** 现有 11 份迁移（129 张 `opc.*` 表、499 个含 `company_id` 的外键、CAS 乐观锁、50 表不可变事实触发器、`event_seq` 单调序列与锁序不变量）已通过本地 PG16、远端 CI Run `#48250600611` `migrations` 与 M1–M7 全部 39 套集成测试；Batch 4A `EV-09` 完成 v4.0 13-SQL 临时库 13/13 PASS 与 69/28/60 差异量化；Batch 5/5.4 完成 129 表全量暂存 `0011` RLS 与无损回滚演练（8/8 PASS）。

> **同步完成的工程准备里程碑（已交付可复用资产，但不将未签批/未切库的需求强行抬升为 `VERIFIED`）：**
> 1. 远端 GitHub Actions **9/9 必检全绿**（Batch 5.3.1 Run `#48250600611`，含 Provider RPM/TPM 原子滚动窗根因修复、`AgentHarness` `READ_ONLY`/`SAFE_STOP` 预留清理、8 项 UX 修复与 20/20 `ui-e2e`，`.github/workflows/ai-ux-live.yml` 零默认费用），且 Batch 5.4 已将全部 60/60 集成测试文件纳入 CI。
> 2. 44 入口 API 授权矩阵完成逐项实码审计与 Batch 5.4 Track A 安全止血（`12 → 14 VERIFIED`，闭合 `#36 TransitionManifest` 与 `#37 TransitionIdentity`，单源 `executeWithDeniedAudit`、base-auth-first、跨租户 `404` 齐平、SSE 凭据脱敏、`WakeStep` `READ_ONLY` 冻结、17 个顶层 + 2 个嵌套 `.strict()` Schema 加固（共 19 处 `.strict()`：`routes.ts` 6 顶层 + 1 嵌套 `CREATE_TASK_STEP_SCHEMA` + `org-routes.ts` 11 顶层 + 1 嵌套 `dependencies` 子项））。
> 3. 129 表 `0011` 非特权 RLS 候选迁移、原子回滚、非特权 `opc_recovery` 含 `0011` 灾备演练、持久恢复属主交接与 §6.3 Step 3 前属主复权均已在一次性 PG16 容器 **9/9 PASS**（零触碰 `opc_dev` 与活跃 `migrations/`）。
> 4. 远端 GitHub Branch Protection 实时审计与可执行 Rulesets / Classic 配置 + §7 自动校验脚本已完备交付至 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)。

### 3.2 M0 部分完成需求（`PARTIAL` Requirements & Exact Gaps）

M0 共有 **`27` 项需求处于 `PARTIAL`**（占 87.1%，其中 `EVA-EXT-001` 由 6 态 `IMPLEMENTED_UNVERIFIED` 保守归并而来）：
- **`PK00`（3 项）：**
  - `HND-001`、`SPEC-M001`：核心控制面、审批历史与主动/注意力收件箱均已落地，缺 Founder 书面签批宪法、缺席预授权范围与 MVP 商业契约（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1/§4）。
  - `FD-01`：Monorepo 无环且 301 需求已映射，缺自动 CI 对照 `FOUNDATION_DAG.yaml` / `FG-01..30` 的切片校验。
- **`PK01`（11 项）：**
  - `DOC-001`、`HND-041`、`HND-042`、`ENG-008`：治理文档与追溯体系已同步至 Batch 5.4，缺 `Q-01`/`Q-02` 历史归档签批、自动 CI 追溯/DAG 校验与远端分支保护激活。
  - `HND-028`、`SPEC-M029`、`ENG-007`、`FD-03`：缺少 `OPENAPI.yaml` / JSON Schema、14 错误码与 6 时间语义对齐、`ADR-0044` 签批；27 项 API 仍为 `PARTIAL`（含 7 个核心管理命令无 HTTP 路由）、3 项为 `NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`）；`replanTask` 仍直写 `opc.plan_version`、`opc.inbox_receipt` 为死表。
  - `AGX-001`、`AGX-015`、`FD-02`：`#36`/`#37` HTTP 全路径已闭环，但实库 `opc_dev` 仍 `0/129` RLS（待 §6）、缺 `opc.agent_session` 表、HR `TRIAL` 试用授权/`trial_envelope_id` 未接通、Manifest 缺 `allowedModels`/`memoryScopes`/`executionTiers` 与 `H11` 多层交集。
- **`PK02`（1 项）：**
  - `REV-005`：Docker 6/6、`networkMode='none'`、外部 MCP 硬化与 129 表暂存 RLS 均 PASS，但缺签批版 `THREAT_MODEL.md`（`Q-07`）、强隔离运行时（microVM/gVisor）结论、跨主机 MCP 锁方案与实库 RLS 切换。
- **`PK03`（12 项）：**
  - `WGT-R-008`、`SCH-EXT-002`、`SPEC-M025`：仅 T0 有自动独立验收，缺非 T0 独立验收 Agent、根级 `acceptance_criteria` 综合验收与非异常随机抽检器。
  - `WGT-R-010`、`INT-009`、`EVA-EXT-002`、`HND-019`、`AGX-011`：校准/归因/延迟对账/指标守恒仅为 HTTP 孤岛，未与实时运行态形成反馈环，缺 20 维基准套件。
  - `EVA-EXT-001` *(原 `IMPLEMENTED_UNVERIFIED`)*：仅有合成 PG16 HTTP 测试，零真实商业归因数据（`Q-12`）。
  - `EVA-EXT-003`、`HND-038`：缺 Founder 预注册 `Q-10` 分层样本量/Rubric/非劣效阈值、`Q-15` 合法商业源，且 `experimentArmRunner`/`Evaluator` 未在生产 `index.ts` 接线。
  - `HND-033`：缺默认 CI 自动化活体模型 E2E（`0` 文件）、属性/压测/混沌测试、实库非特权 RLS 回归及生产实绩。

### 3.3 M0 外部阻塞需求（`BLOCKED` External / Third-Party / Admin Requirements）

M0 有 **`3` 项原始需求直接处于 `BLOCKED`**，并伴随 5 类不可由工程代理绕过的外部/管理阻塞门：
1. **`AUD-01`（`PK00` / `P0` — 活动基线单一权威与归档）：** 被 Founder 未冻结 `OPC-OS-v4.0.0-draft`、`Q-03`（11/16）、`CONF-V4-01..09` 与 `ADR-0001..0044` 阻塞。
2. **`AUD-02`（`PK01` / `P0` — 基础切片显式契约与后置综合验收）：** 被 M0 Lead 未签批 9 项 `SEM-DEP-01..09`、`ADR-0044`/`H04` OpenAPI 缺失及 Founder §6 未批准实库 `H14` RLS 切换阻塞。
3. **`FD-04`（`PK02` / `P0` — 第三方依赖与隔离/供应商实际探测）：** 被 Founder 未授权 `Q-04`/`Q-07` 活体 Codex 容器探测（`opc-local/codex:0.172.0-linux-x64` 的 `start`..`cleanup` 仍严格为 `unknown`）阻塞。
4. **配套外部/管理员硬阻塞门：**
   - **合规与外部评估阻塞：** `Q-07` 正式威胁模型签批、`Q-10` 预注册评测留出集与独立审阅人规则、`Q-15` 商业新闻数据源版权白名单（当前 `0` 份核验）；
   - **基础设施与管理员阻塞：** 远端 GitHub 仓库分支保护（`protected: false`，须由唯一管理员 `zcking2026-cpu` 执行 `.github/BRANCH_PROTECTION.md` §4/§5 + §7）与实库 `0011` 非特权 RLS 切换窗口（须由 Founder 签批 §6 并由 DBA 执行 §3.2 Bootstrap/Ownership Handoff）。

### 3.4 Founder 待决策清单（Founder Pending Decision Register — 当前签批率 `0%`）

> 全部待裁决细则、依赖关系、风险、不决策后果与完整签批复选框均集中维护于 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md)（**全部 `[ ]` 严格保持未勾选，严禁代理代签**）。以下按推荐执行波次汇总：

| 推荐波次 | 决策项 / 组合 | 当前状态 | 核心阻塞影响 | 详查位置 |
|---|---|---|---|---|
| **Wave 1（基线与权威解冻，最先拍板）** | **`Q-13`**（PG 单一状态权威）、**`Q-03`**（11 消息/16 操作冻结）、**`SEM-DEP-01..09`**（9 项语义拆分签批）、**`ADR-0001..0043`**（优先 M0/M1 决定性 ADR 组） | `0%` 已签（`[ ]`） | 不签则 `AUD-01`/`AUD-02`/`FG-28`/`FG-29` 永久无法关闭，v4.0 基线始终停在 `draft/candidate`。 | [FOUNDER_DECISIONS.md §1, §2, §3, §9](./FOUNDER_DECISIONS.md) |
| **Wave 2（多租户安全与 API 契约闭环）** | **§6 `0011` RLS 切换方案（推荐方案 A）**、**`ADR-0044`**（44 入口 REST 增量映射 + 3 项 `NOT_STARTED` 范围）、**5 节 4 个有限配额整数**（`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`）、**`Q-07`**（沙盒强隔离边界与 `THREAT_MODEL.md`）、**`Q-06`**（供应商计费对账与硬止损缓冲） | `0%` 已签（`[ ]`） | 不签则 `G02`/`H14`/`H04`/`API-01..04`/`G04` 全部阻塞，实库持续裸奔超级用户且无法合法启用生产租户配额。 | [FOUNDER_DECISIONS.md §1, §3, §5, §6, §9](./FOUNDER_DECISIONS.md) |
| **Wave 3（外部活体探测、评测与合规门槛）** | **`Q-04`**（隔离容器活体 Codex 生命周期探测授权）、**`Q-10`**（预注册留出领域、样本量、非劣效边界与独立审阅人）、**`Q-15`**（首批 MVP 公开新闻源版权白名单与授权证据）、**§4 MVP 商业契约** | `0%` 已签（`[ ]`） | 不签则 `FD-04`/`G03`/`FG-27` 持续阻塞，严禁真实抓取、严禁活体 Codex 接入、严禁启动 M3 A/B/C 实验。 | [FOUNDER_DECISIONS.md §1, §4, §7, §9](./FOUNDER_DECISIONS.md) |
| **Wave 4（生产外发与远端仓库治理）** | **§7 生产 `ExternalActionAdapterPort` 与沙盒 Egress 策略**（建议 M1–M3 继续保持默认阻断）、**管理员激活远端 GitHub Branch Protection**（`.github/BRANCH_PROTECTION.md` §4 Mode 1） | `0%` 已签 / `NOT_ACTIVE` | 不执行则外部副作用维持 fail-closed（安全但无法真实外发），且远端 `main` / `fix/core-reliability-remediation` 持续无防误推/防强推硬屏障。 | [FOUNDER_DECISIONS.md §7, §9](./FOUNDER_DECISIONS.md)；[BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) |

### 3.5 M1 准入检查表（M1 Readiness Matrix）

| Gate ID | 类别 | 准入要求 | 当前状态 | M1 硬阻塞？ | 责任人 | 解锁条件与必须提交的验收证据 |
|---|---|---|---|---|---|---|
| **`M1-G01`** | 治理冻结 | `Q-13`（PG 单一权威）、`Q-03`（11/16）、`ADR-0001..0043` 关键组与 `SEM-DEP-01..09` 书面签批 | **`BLOCKED`** (`0%` signed) | **YES（硬阻塞）** | Founder / M0 Lead | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3 对应条款由 Founder 亲自签署并记录裁决值与日期。 |
| **`M1-G02`** | API 契约 | **阶段 1（M0→M1 准入硬阻塞）：** Founder 签批 **`ADR-0044`**、发布机器可读 API 契约（`OPENAPI.yaml` / 对齐映射）、在本地/CI PG16 授权套件（`batch5-api-auth-matrix.test.ts`）上收敛关键 M1 API 差异，并明确 3 项 `NOT_STARTED` 操作（`CreateSession`、`TransitionSession`、`CloseEnvelope`）的实施范围；**阶段 2（准入后实库 RLS 复验，不阻塞 M0→M1 准入）：** `API-01..04` 在实库非特权 `opc_app` + 129 表 `FORCE RLS` 下的正式关门复验归属 Founder §6 切库门禁（与 `M1-G04` 零循环依赖） | **`BLOCKED`** (`14/27/0/3`, 0 OpenAPI) | **YES（硬阻塞 — 仅限阶段 1 准入条件；阶段 2 实库 RLS 复验随 §6 方案归属 M1 退出或 M2/Prod 前）** | Founder + Engineering | **M0→M1 准入解锁证据：** `ADR-0044` 获 Founder 签批；发布机器可读 API 契约（`OPENAPI.yaml` / 对齐映射）；完成关键 M1 API 差异收敛并在本地/CI PG16 `batch5-api-auth-matrix.test.ts` 通过；明确书面界定 `CreateSession`/`TransitionSession`/`CloseEnvelope` 排期范围。**准入后实库 RLS 复验解锁证据：** 按 Founder §6 选定路径于**方案 A 的 M1 退出 / M2 准入**或**方案 B 的 M2 / 生产准入前**，在实库非特权 `opc_app` + 129 表 `FORCE RLS` 下复验并正式关闭 `API-01..04`。 |
| **`M1-G03`** | 配额契约 | 显式指定 4 个有限非负租户配额整数（`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`）及 `Q-06` 预算止损缓冲 | **`BLOCKED`** (`0/4` set) | **YES（硬阻塞）** | Founder | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §5 填入 4 个有限非负整数及 §1 `Q-06` 阈值；配置 fail-closed 验证通过。 |
| **`M1-G04`** | 数据隔离 | Founder 书面签批 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 明确选择 **方案 A**（推荐：M1 加固阶段前向增量完成 `0011` 129 表切库作为 **M1 退出 / M2 准入硬门禁**）或 **方案 B**（单租户研发过渡：M1 剥离应用 `rolsuper`/`rolbypassrls` + `SET LOCAL app.company_id`，**M2/Prod 前**强制完成 129 表全量 RLS）；**§6 未签前严禁准入 M1 且严禁执行实库 `0011` 切换** | **`BLOCKED`** (§6 未签；暂存 `8/8+1/1` 演练通过；实库 `opc_dev` `0/129` RLS) | **YES（硬阻塞 — §6 书面拍板阻塞 M1 准入；实库切库按方案 A 阻塞 M1 退出/M2 准入，按方案 B 阻塞 M2/Prod）** | Founder + DBA + Engineering | 签批 §6 明确方案 A 或方案 B（若 Founder 后续拟改政策要求 M1 准入前即完成实库 `0011` 切库，须在 §6 另行书面签批覆盖）：若签批**方案 A**，解锁 M0→M1 准入（须同时满足其余 M0 硬门禁），并按 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) §6.2 于 **M1 加固阶段（M1 退出/M2 准入前）强制完成**实库 `0011` 切库、4 入口重构与 `rolsuper=false, rolbypassrls=false` 全仓 PG16 CI 冒烟；若签批**方案 B**，须书面确认单租户研发过渡风险，M1 立即剥离应用特权 + `SET LOCAL app.company_id`，并于 **M2/Prod 准入前强制完成** 129 表全量 `0011` 切库与 `G02`/`H14` 验收。 |
| **`M1-G05`** | 安全威胁 | 签署正式 `THREAT_MODEL.md`（`Q-07`）明确本地 Docker vs 生产强隔离边界（microVM/gVisor）与 Egress 策略（§7） | **`BLOCKED`** (unsigned) | **YES（硬阻塞）** | Founder + Security | 仓库落地经签署的 `THREAT_MODEL.md` 及对应沙盒/MCP 负例测试。 |
| **`M1-G06`** | 外部探测 | 获 `Q-04` 授权后在隔离容器执行 `opc-local/codex:0.172.0-linux-x64` 活体生命周期实测，消除 `FD-04` / `G03` `unknown` 项 | **`BLOCKED`** (offline only) | **YES（硬阻塞）** | Founder + Engineering | 留存受控预算内活体 `CodingRuntimePort` 实测证据至 `docs/evidence/` 与 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md)。 |
| **`M1-G07`** | 评测与合规 | 完成 `Q-10` 留出集/样本量/非劣效边界预注册与 `Q-15` 合法商业数据源版权白名单核验 | **`BLOCKED`** (`0` whitelist) | **YES（硬阻塞）** | Founder / Legal | 签批 `Q-10` 预注册评测配置；提交经核验的 `Q-15` 数据源白名单与条款归档（缺此严禁真实抓取）。 |
| **`M1-G08`** | 仓库保护 | 激活远端 GitHub Branch Protection / Repository Rulesets（`main` & `fix/core-reliability-remediation`，`bypass_actors: []`，9/9 检查锁定 `integration_id: 15368`） | **`BLOCKED`** (`protected: false`) | **YES（硬阻塞）** | Repo Admin (`zcking2026-cpu`) | 执行 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §4（或 §5）+ §7 校验脚本取得 `EXIT 0`，并通过 PR 更新状态横幅。 |
| **`M1-G09`** | CI 基线 | Batch 5.4 提交推送后在 GitHub Actions 取得 **9/9 Checks PASS**（含扩展至 20 文件的 `core-governance-and-batch5` 分片，60/60 集成全入网） | **`PARTIAL`** (Batch 5.3.1 Run `#48250600611` 9/9 PASS; Batch 5.4 待推) | **YES（工程门禁）** | Engineering | 推送 Batch 5.4 后记录真实远端 Run ID 全部 9/9 `completed/success` 至 `EV-16`。 |
| **`M1-G10`** | 外发渠道 | 确认 §7 生产 `ExternalActionAdapterPort` 保持默认阻断或签署受控渠道白名单与对账 SLA | **`PARTIAL`** (fail-closed 阻断中) | **NO（若保持阻断） / YES（若需 M1 真外发）** | Founder | 在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §7 明确选择“M1–M3 维持默认阻断”或逐渠道签批。 |

### 3.6 剩余安全风险（Remaining Security Risks）

以下 **6 类真实安全风险**在 Batch 5.4 收口审查节点仍明确敞口，严禁掩盖或淡化：

1. **【CRITICAL】实库仍为超级用户单角色、零 PostgreSQL RLS（`GAP-CODE-01` / `G02` / `H14`）：**
   - `opc_dev` 及所有基于活跃 `migrations/0000..0010` 部署的数据库仍运行在 `rolsuper=t, rolbypassrls=t` 且 `0/129` 表启用 RLS；应用层 `WHERE company_id = $1` 仍是目前唯一的数据库租户防线。
   - 切库前须完整重构 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) §5 盘点的 **`103` 处 `pool.query`/`queryable.query`、`35` 处 `withTransaction`、以及 `1` 处关键原始 `pool.connect()` + 手动 `BEGIN` 调用点（`packages/evolution/src/evolution-pipeline.ts:3883-3963` `verifyPromotedToolHeadBeforeSandboxRun`）**，并完成 `hydratePromotedToolsFromDb` 的 `runtimePool` 分离与多租户公平调度器按公司分扇出重构，否则上线 `0011` 后将触发静默 fail-closed 阻断。
2. **【HIGH】远端 GitHub 保护分支当前零保护（`protected: false`）：**
   - `2026-12-09` 实时 API 核验确认 `main`、`fix/core-reliability-remediation`、`feat/v4-realignment-stage0-m0` 均无 Branch Protection 或 Repository Rulesets（`rulesets: []`）；任何拥有写权限的凭证当前均可直接 `git push` 或 `--force` 绕过 9/9 CI 检查。
3. **【HIGH】44 入口 API 授权矩阵仍有 `27 PARTIAL` + `3 NOT_STARTED` 及未闭合契约差异：**
   - 除已实测的 14 项 `VERIFIED` 外，仍有 27 项为 `PARTIAL`（含 `RearmCompany` 缺少数据库级 `approver_principal_id !== stopper_principal_id` 独立审批 SoD、`PromoteMemory` 允许人类提议者在独立复核后自行晋升、`WakeStep` 后台扫描未走 `CommandBus`/无 `step.wake` 鉴权与 `audit_log`、以及 14 项内核/组织服务未暴露 HTTP 路由或受合并映射）及 3 项 `NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`）。
4. **【MEDIUM】`F-003` 既有不可变迁移全局主键残余碰撞面（与 `provider_account` 全局唯一提示）：**
   - 因已应用迁移 [`migrations/0001_m1_kernel.sql`](../../migrations/0001_m1_kernel.sql) 不可变，`opc.task(id)` 与 `opc.step(id)` 仍为全局单列主键；调用方在 `CreateTask` 中显式传入其他租户已占用的 `taskId`/`stepId` 时，`packages/kernel/src/services/tasks.ts:1711,1724` 的插入前全局主键判重查询仍会显式抛出 `409 CONFLICT_CAS`（并非 SQLSTATE `23505` 转换；未捕获的 PostgreSQL `23505` 唯一冲突无本地映射，会落入 `apps/server/src/app.ts:252,286` 返回通用 HTTP `500 INTERNAL_ERROR`；已在 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 诚实披露为 M0 残余敞口）。类似地，`opc.provider_account(account_fingerprint)` 目前为全局唯一索引，多租户强隔离前建议在后续增量迁移中收敛为 `(company_id, account_fingerprint)`。
5. **【HIGH】非信任代码强隔离威胁模型未签（`Q-07`）、活体 Codex 未探（`Q-04`）与商业版权白名单为空（`Q-15`）：**
   - 默认 `DockerSandboxRunner`（`--network=none --read-only --cap-drop=ALL`）虽通过 6/6 检查，但共享宿主机 Linux 内核，**未被证明**满足非信任代码防逃逸强隔离；未经 `Q-07` 签批与 `Q-04` 隔离实探禁止开放活体编码代理；`Q-15` 为 `0` 份白名单前禁止任何真实外部抓取。
6. **【MEDIUM】单机锁文件边界、3 项 Batch 5 Option 1 极窄衍生边界与开发环境卫生：**
   - `LocalExternalMcpConfigStore`（`packages/gateway/src/mcp/external-mcp-config-store.ts`）采用**单机本地活 PID 锁文件**，明确仅限同主机共享本地文件系统与同一 PID 命名空间，**不具备跨主机 / NFS / SMB 分布式锁能力**（多主机部署须切换至数据库/外部锁协调）；
   - Batch 5 Stop-Loss Option 1 单列的 3 项极窄衍生边界尚未收敛（`external-mcp-config-store.ts` 同 server 双实例 `commitPending` 后双失败交错与 `remove()` 清理 `pendingActivations` 竞态、`apps/server/src/background-runtime.ts` 单租户 >4,096 阻塞步溢出精确重审边界）；
   - 本机 `opc_dev` `audit_logs` 已累积 `649,011` 行且宿主机残留约 30+ 个已退出 `opc-local-*` 容器，需按运维规程清理并评估只读轮询审计降噪。

### 3.7 不能进入下一阶段（M1）的理由（Explicit Reasons Why OPC OS Cannot Enter M1 Yet）

尽管 Batches 1–5.4 在代码止血、CI 9/9 绿灯、UX 质量门禁、44 API 实码审计与 129 表 RLS 暂存演练上取得了实质工程进展，**OPC OS 当前在治理、安全与外部前提上仍存在 7 条不可绕过的硬否决理由，严禁宣告 M0 完成或进入 M1**：

1. **M0 原始 31 项需求达标率仅为 `1/31 VERIFIED`（3.2%），且仍有 `3` 项处于硬 `BLOCKED`（`AUD-01`、`AUD-02`、`FD-04`）、`27` 项处于 `PARTIAL`：** M0 核心交付物是“契约冻结 + 真实探针 + 隔离与评估基线”，远未满足退出条件。
2. **Founder 书面决策签批率为 `0%`（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全量台账 `0/51` 决策项均未勾，M0→M1 准入必签子集亦为 `0%`）：** `OPC-OS-v4.0.0-draft` 仍为未冻结 `draft/candidate`；M0→M1 准入必签的 Wave 1–3 项（`Q-03/04/06/07/10/13/15`、4 个有限租户配额整数 `max_agents`/`max_requests`/`max_queued`/`max_wait_ms`、核心 M0/M1 `ADR-0001..0043` + `ADR-0044`、全部 9 项 `SEM-DEP-01..09`、§4 MVP 商业基线，以及 §6 方案 A 或方案 B 二选一）均未获签字（注：6 项 M5–M15 长期条件项 `Q-L01`–`Q-L06` 及按 `M1-G10` 保持 fail-closed 的 §7 生产出站授权不阻塞 M0→M1 准入）。
3. **PostgreSQL 非特权角色 + 强制 RLS 实施路径未获 Founder §6 签批，且实库尚未切换（`G02` / `H14` / `M1-G04`）：** 一次性 Docker 演练（8/8 + 1/1 PASS）仅证明“方案可行与回滚无损”，**不代表** `opc_dev` 或生产库已具备 DB 级租户隔离（目前仍 `0/129` 表开 RLS，且 `103` `pool.query` + `35` `withTransaction` + `1` 原始 `pool.connect()` 切库重构尚未落地）；在 Founder §6 拍板方案 A（M1 加固阶段完成实库 `0011` 切库作为 M1 退出/M2 准入硬门禁）或方案 B（单租户过渡，M1 剥离应用特权、M2/Prod 前完成 129 表全量 RLS）前，`M1-G04` 严格 `BLOCKED` 且严禁准入 M1 或执行实库切换。
4. **远端 GitHub Branch Protection 处于 `NOT_ACTIVE`（`protected: false`）：** `main` 与 `fix/core-reliability-remediation` 均未启用强制 PR 与 9/9 CI 锁定规则，主干尚无平台级防篡改与防绕过防线。
5. **外部活体探测与合规门槛未闭环（`Q-04` / `Q-07` / `Q-10` / `Q-15`）：** 活体 Codex 生命周期能力矩阵仍为 `unknown`；无签署版 `THREAT_MODEL.md`；无预注册留出评估样本方案；商业数据源版权白名单仍为 `0` 份。
6. **44 入口公共 API 契约与 `H04` 未收敛：** 尚无 `OPENAPI.yaml` 与 `ADR-0044`，44 入口中仍有 `27 PARTIAL` 与 `3 NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`），尚不足以作为 M1 冻结对外契约。
7. **Batch 5.4 尚未推送并通过远端 GitHub Actions 9/9 实跑确认，且全仓 `REAL_PRODUCTION_BUSINESS = 0`：** 必须先完成 Batch 5.4 提交推送与远端 9/9 绿灯闭环，并按 Wave 1 → Wave 4 逐项取得 Founder 与仓库管理员签批/激活，方可重新复审 M0 关门与 M1 准入。
