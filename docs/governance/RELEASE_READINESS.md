# OPC OS 发布就绪评估报告（Release Readiness — Stage 0 + Batches 1–5.4）

> # 当前综合判定（CURRENT VERDICT）：`NOT PRODUCTION-READY` ｜ **`M0 NOT CLOSED / DO NOT ENTER M1`**
> **（BLOCKED ON FOUNDER DECISIONS INCL. §6 RLS PATH, EXTERNAL PROBES, REMOTE BRANCH PROTECTION & PRODUCTION EVIDENCE; LIVE `0011` RLS CUTOVER MANDATORY BEFORE M1 CLOSE / M2 & PROD）**
>
> **状态定位与基线：** 仓库 `https://github.com/zcking2026-cpu/opc-os`，分支 `feat/v4-realignment-stage0-m0`，远端绿灯基线 `ce8aee2806364df3a26457f7282701e06b8b9d23`（Batch 5.3.1，GitHub Actions Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) **9/9 Checks PASS**）叠加 **Batch 5.4 本地提交前加固与治理对齐**（Batch 5.4 远端 CI 尚未推送触发，严禁伪造远端 Run ID）。当前仅代表“**已完成 Batches 1–5.4 安全止血、CI 9/9 绿灯闭环、129 表 RLS 候选演练与 44 入口授权矩阵加固的本地/CI 工程基线（Hardened PG16/Docker Engineering Baseline Only）**”，**M0 尚未收口（详见 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)），严禁进入 M1，更绝未达到生产环境或真实商业运营就绪标准**。
>
> ### 已实证进展（`LOCAL_PG16_DOCKER` + `UNIT_MOCK` + `LIVE_PROVIDER_PROBE`，Batches 1–5.4）
> 1. **核心安全、上下文与运行态止血落地（Batches 1–3，`EV-06`–`EV-08`）**：L5/L6 抗裁剪上下文 + DB 核验父任务绑定 + 实时 DB Manifest/授权/租约工具守卫（Batch 1 `d1de30e`）；租户隔离 `ManagedMcpGateway`/`ExternalMcpManager` + DB 能力头回填/对账 + `networkMode='none'` + `CREATED` 拦截与回滚后 `DENY` 审计 + HR Blocker #7 `asset_lineage_edge` + `ReconcileFact` HTTP/CLI（Batch 2 `b886df6`）；可选 `HttpEmbeddingProvider` + 鉴权前置守卫 + 双通道并发运行态与无上限 `bigint` 老化 + `@opc/org` TTL + 主动 UTC 扫描与去重 `P1`/`P2` 注意力收件箱 + M7 `telemetryOnly` 灰度写回 + L5 活跃 `Skill` 三态作用域 + 完整 `CognitiveStrategyRecord`（Batch 3 `7bfcffc`）；Agent 14 项能力审计由 Stage 0 `A=0, B=0, C=5, D=8, E=0, F=1` 改善至 **`A=0, B=10, C=3, D=1, E=0, F=0`**（`A` 严格保持 `0`）。
> 2. **M0 隔离探针与显式故障矩阵验证（Batch 4，`EV-09`–`EV-10`）**：`G01` v4.0.0 13-SQL 临时 PG16 探针 **13/13 PASS**（97 表、97/97 RLS、69/28/60 差异量化）、`G03`/`Q-04` 离线只读 `codex-cli 0.172.0` 参数盘点、`G02`/`H14` 6 核心表非特权 + 强制 RLS 隔离原型 **1/1 PASS**、显式 `FT-01`–`FT-09` 故障矩阵 **9/9 PASS**。
> 3. **CI 8 Jobs / 9 Checks 远端绿灯、配额守恒根因修复与 UX / Live AI QA 质量门禁（Batches 5–5.3.1，`EV-11`–`EV-15`）**：
>    - [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 共 **8 Jobs / 9 Matrix Checks**（根与 5 子包均 `passWithNoTests: false`，含独立 `migrations` 与 `ui-e2e` 门禁）；[`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 严格限定 `workflow_dispatch` 手动/预发布触发、零默认 CI 费用；
>    - **Batch 5.3.1 远端 GitHub Actions Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)（`ce8aee2806364df3a26457f7282701e06b8b9d23`，`app_id: 15368`）实测 9/9 Checks 全部 `completed/success`**（`typecheck` 40s、`console` 29s、`unit` 27s 35/474、`migrations` 30s 11/11、`docker-sandbox` 27s、`pg-integration (core-governance-and-batch5)` 431s、`pg-integration (m1-to-m7-suites)` 428s 39/189、`e2e` 114s、`ui-e2e` 268s 20/20），且 `.github/workflows/ai-ux-live.yml` 零自动触发；
>    - **Provider RPM/TPM 配额根因修复与 `AgentHarness` 清理（Batch 5.3.1）**：根治 Run `#48208520032` `m1-budget-and-quota.test.ts` `expected RESERVED to be QUEUED` 竞态（`packages/kernel/src/services/quota-queue.ts` + `guard.ts` 锁后 `clock_timestamp()` 原子滚动窗预留与公平唤醒，零超发，`m1-budget-and-quota.test.ts` **9/9 PASS**）；`packages/runtime/src/harness.ts` 与 `CommandBus` 在 `READ_ONLY`/`SAFE_STOP` 降级态下安全清理未启动预留票据；
>    - **UX 与双层 AI 浏览器质量门禁（Batches 5.2–5.3.1）**：完成 8 项 UX 修复（含真实 PG16 驱动的 `UX-011` `GET /api/approvals/history` 已处理归档、窄屏跨空间导航与 4 类危险确认弹窗）、确定性 `ui-e2e` **20/20 PASS**（5 旅程、4 视口、12 路由、axe WCAG 2.1 A/AA 零豁免），并建立 opt-in Live Multimodal AI 自主探索（Goals `A`–`K`）与确定性独立复核门禁（`reviewQaFindingsIndependently` 于 [`scripts/ai-browser-qa.ts`](../../scripts/ai-browser-qa.ts)，强制绑定截图 `SHA-256` 与 MCP `callId`/`snapshotId`）；
>    - 复用双通道运行态完成双独立实例并发安全与多租户公平调度（`batch5-multi-instance-fairness.test.ts` **34/34 PASS**），以及 Embedding 上限与 External MCP 2PC 持久化 / **单主机本地活 PID 锁文件（明确仅限同主机共享本地文件系统与同一 PID 命名空间，不具备跨主机/NFS/SMB 分布式锁能力）** / URL userinfo Basic Auth / HTTP 脱敏（`external-mcp-manager.test.ts` **30/30 PASS**、`batch5-embedding-mcp-hardening.test.ts` **13/13 PASS**）。
> 4. **Batch 5.4 M0 治理与安全就绪收口（本地提交前验证，`EV-16`）**：
>    - **Track A（44 入口 API 矩阵加固）**：[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 诚实统计推进至 **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（新增闭合 `#36 TransitionManifest` 全 6 路由与 `#37 TransitionIdentity`；精确 3 项 `NOT_STARTED` 为 `CreateSession`、`TransitionSession`、`CloseEnvelope`）；落地 `packages/kernel/src/bus.ts` 单源 `AsyncLocalStorage` `executeWithDeniedAudit`、base-auth-first（`VerifyStep` & `CreateTask` T0 预检）、跨租户 `404` 齐平（诚实披露 `F-003` 不可变 `migrations/0001_m1_kernel.sql` 全局主键下 `tasks.ts:1711,1724` 显式判重 `409 CONFLICT_CAS` 残余面）、`packages/shared/src/redaction.ts` + `formatSseFrame` SSE 脱敏、`waits.ts` `READ_ONLY`/`SAFE_STOP` 连续性冻结、17 个顶层 + 2 个嵌套实时 HTTP Zod `.strict()` 加固（共 19 处 `.strict()` 调用：`routes.ts` 6 顶层 + 1 嵌套 `CREATE_TASK_STEP_SCHEMA`，`TRANSITION_TASK_BODY_SCHEMA` 保持 strip + `org-routes.ts` 8 Body + 1 嵌套 `dependencies` 子项 + 3 Query = 11 顶层 + 1 嵌套 / 12 处 `.strict()`）；`batch5-api-auth-matrix.test.ts` **12/12 PASS**，12 套集成 **73/73 PASS**；并将 `tests/integration/approval-history-api.test.ts`（5/5）并入 `.github/workflows/ci.yml`（shard 1 由 19 扩至 **20 文件**，全仓 **60/60** 集成测试全部入网）；
>    - **Track B（`0011` RLS 暂存加固，零触碰 `opc_dev` / `migrations/0000..0010`）**：加固 `docs/migrations/0011_rls_candidate/`（`F-006` 属主级默认函数 ACL + 对称回滚、收紧 §8 `rolinherit` + count=2 门禁、精确 GUC `app.company_id`），刷新 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)（补入原始 `pool.connect()` 调用点 `packages/evolution/src/evolution-pipeline.ts:3883-3963`、`hydratePromotedToolsFromDb` `runtimePool` 分离、公平调度分扇出与 `#recoverExpiredSetupClaims` 权衡）；一次性 PG16 容器演练 `batch5-rls-migration-readiness.test.ts` **8/8 PASS** + `m0-rls-isolation-prototype.test.ts` **1/1 PASS** = **9/9 PASS**（含 `0011` 的 `opc_recovery` DR 演练、持久 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` 交接与 §6.3 Step 3 非特权前属主复权）；
>    - **Track C（远端分支保护实盘审计）**：[`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 于 `2026-12-09` 实时核验远端 4 条分支全为 **`protected: false` / `rulesets: []`**，交付可执行 Option A（Rulesets，`integration_id: 15368`，`bypass_actors: []`，Mode 1 单人安全启动 vs Mode 2 双人+`CODEOWNERS`）与 Option B 脚本 + §7 校验脚本；
>    - **Track D（M0 收口审查与治理同步）**：新建 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) 并同步 8 份既有治理文档（叠加 Track B 更新的 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) 与 Track C 更新的 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)，另 `AGENT_CAPABILITY_UTILIZATION_AUDIT.md` 及其架构镜像作为 Post-Batch-4 参考基线保留未修改，详见 §3.1），3 项 CrossVerify Batch 5 Option 1 极窄衍生边界维持显式追踪（见 `EV-11`）。
>
> ### 仍严格否决 M0 关闭、M1 准入与生产上线的硬阻塞项（Fail-Closed Blockers — BLOCKED ON FOUNDER, ADMIN & PROD EVIDENCE）
> 1. **PostgreSQL 非特权角色 + 强制 RLS 路径未获 Founder §6 签批且实库未切换（`GAP-CODE-01` / `G02` / `H14` / `M1-G04`）**：`opc_dev` 与活跃 `migrations/0000–0010` 仍严格保持 **`0/129` 表开 RLS**、仅超级用户 `opc`（暂存 `0011` 与一次性 PG16 9/9 演练仅证明方案可行）。**Founder §6（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6）未签批前，`M1-G04` 严格 `BLOCKED`（严禁准入 M1 且严禁执行实库切换）**：签批**方案 A**（推荐）后，实库 `0011` 切库与 4 入口代码重构须在 **M1 加固阶段（M1 退出 / M2 准入前）强制完成**；签批**方案 B**（本地单租户研发过渡）后，M1 须立即剥离应用 `rolsuper`/`rolbypassrls` + 接入 `SET LOCAL app.company_id`，并于 **M2 / 生产准入前**强制完成 129 表全量 `0011` RLS 与 `G02`/`H14` 验收。
> 2. **远端 GitHub Branch Protection 尚未激活（`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`）**：`main`、`fix/core-reliability-remediation` 等全部 4 条远端分支实查仍为 `protected: false` / `rulesets: []`，待唯一管理员 `zcking2026-cpu` 执行 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §4/§5 + §7 激活；且 Batch 5.4 提交尚待推送触发远端 9/9 CI 实跑。
> 3. **基线治理、有限配额、ADR 与 44 入口剩余项（Founder 签批率 `0%`）**：`OPC-OS-v4.0.0-draft` 仍为未冻结 `draft/candidate`；43 份 ADR 0 签批、缺 `ADR-0044`；9 项 `SEM-DEP` 未签字；4 个有限非负配额整数（`max_agents`/`max_requests`/`max_queued`/`max_wait_ms`）未定；44 入口 `API-01..04` 当前 `14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`（待 `ADR-0044` + 实库 RLS + 收敛剩余 27 `PARTIAL` 与 3 `NOT_STARTED`）。
> 4. **活体 Codex、强沙盒威胁模型、预注册评测与商业数据源版权未签批**：`Q-04`（活体 Codex 生命周期 `start`..`cleanup` 仍 `unknown`）、`Q-07`（正式 `THREAT_MODEL.md` 与强隔离边界未签）、`Q-10`（留出样本/非劣效阈值未预注册）、`Q-15`（0 份已核验版权白名单）。
> 5. **生产外部副作用通道未签批（`GAP-CODE-02`）且零生产实绩**：`apps/server/src/index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`（待 Founder §7 授权）；默认 CI 自动化活体模型 E2E 仍为 **`0`** 文件；**`REAL_PRODUCTION_BUSINESS = 0`**（零真实客户、零外部计费对账、零跨机 RTO/RPO 实测、零第三方安全审计）。

---

## 1. M0–M4 分阶段就绪评估矩阵（Honest Readiness Matrix — Batch 5.4）

| 阶段 / 范围 | v4.0 需求与工作包 | 当前代码与测试成熟度（Batch 5.4） | 当前最高证据级别 | 诚实就绪判定 | 关键阻塞项 |
|---|---|---|---|---|---|
| **M0 — 契约冻结、真实探针与基线** | `PK00`–`PK03`（31 需求：4 态 `VERIFIED=1, PARTIAL=27, BLOCKED=3, NOT_STARTED=0`；6 态 `1/26/1_IMPL_UNVER/3/0/0`） | 全部可逆技术探针与治理准备已收口：`probe:phase0` 活体 Magpie + 离线 Codex（`EV-06`）、v4.0 13-SQL 临时库探针（97/97 RLS，`EV-09`）、离线 `codex-cli 0.172.0` 参数盘点（`EV-09`）、129 表 `0011` RLS + 含 `0011` DR 演练（8/8 + 1/1 = 9/9 PASS，`EV-10`/`EV-16`）、44 API 审计（`14/27/0/3`，`EV-16`）、远端 CI Run `#48250600611` 9/9 PASS（`EV-15`）、`.github/BRANCH_PROTECTION.md` 实时核验与 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)。**仍严格等待 Founder 签批 §§1–7（含 §6 RLS 方案 A/B，当前 `0/51`）与管理员激活远端分支保护。** | `LIVE_PROVIDER_PROBE` + `LOCAL_PG16_DOCKER` | **`NOT_CLOSED / DO NOT ENTER M1`**（工程准备已收口，M0 关门严格受 Founder、管理员与外部探测门禁阻塞） | `Q-03/04/06/07/10/13/15`, 9 项 `SEM-DEP`, `ADR-0001..0044`, 4 项配额参数, Founder §6 方案 A/B 签批（`M1-G04`）, 远端 Branch Protection |
| **M1 — 确定性内核、单任务 Harness、配额与最小闭环** | `PK04`–`PK09`（132 需求） | Batches 1–5.4 已关闭 L5/L6 上下文、Manifest 实时工具守卫、租户 MCP 与 DB 回填、`CREATED` 审计、`ReconcileFact` HTTP/CLI、双通道并发运行态与多实例公平调度（34/34）、Provider RPM/TPM 原子滚动窗与 `AgentHarness` 降级清理（`m1-budget-and-quota` 9/9）、显式 `FT-01`–`FT-09`（9/9）、单源 `CommandBus` `DENY` 审计/SSE 脱敏/`WakeStep` `READ_ONLY` 冻结与 14/44 `VERIFIED` API。**严格区分 M1 准入与 M1 退出门禁**：**M1 准入**被 M0 关门未完成及 Founder §6 方案 A/B 未签批（`M1-G04`）硬阻塞；**M1 退出 / M2 准入**则按 Founder §6 所签方案推进——签批**方案 A**须于 M1 加固阶段完成实库 `0011` PG RLS 切库（`GAP-CODE-01`/`G02`/`H14`），签批**方案 B**须于 M1 剥离应用特权 + `SET LOCAL app.company_id` 并于 M2/Prod 前强制完成 129 表全量 `0011` RLS（若 Founder 后续决定将实库切库前置到 M1 准入前，须在 §6 另行书面裁决）；此外生产 `actionAdapter`（`GAP-CODE-02`）、剩余 27 `PARTIAL` + 3 `NOT_STARTED` API（待 `ADR-0044`）与默认 CI 自动化活体模型 E2E（`E12`）仍阻塞 M1 关闭。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`HARDENED_LOCAL / DO NOT ENTER M1`**（本地与 CI 内核/配额/安全大幅加固；M0 关门与 Founder §6 未签阻塞 M1 准入，实库 RLS/44-API/活体 E2E 阻塞 M1 退出） | M0 关门未完成, Founder §6 未签（准入）/ `GAP-CODE-01`（退出）, `GAP-CODE-02`（生产外发）, `GAP-CODE-09`（`API-01..04`）, `H04`, `H14`, 活体 `E12` |
| **M2 — 递归组织、LCA 路由与有界 HR/Compiler** | `PK10`–`PK11`（21 需求） | Batch 2 关闭 HR Blocker #7 `asset_lineage_edge`，Batch 3 接入 `@opc/org` Mailbox/Handoff TTL 清理与 `P2` `VerifyStep` 注意力交接，Batch 5.4 完成 `#36 TransitionManifest`（全 6 路由）与 `#37 TransitionIdentity` 实时 HTTP 权限/SoD 闭环；**但** LCA 路由/交接执行、HR 蓝图自动起草、`TRIAL` 试用激活/`trial_envelope_id`、`replanTask` 对齐与非 T0 自主 SoD 验收 Agent 仍未接入运行态。 | `LOCAL_PG16_DOCKER`（TTL 与 HR HTTP 权限已验证，主体仍控制面） | **`PARTIAL / NOT_READY`** | `GAP-CODE-04`（`TRIAL`）, `GAP-CODE-06`, `GAP-CODE-14`, `G17` |
| **M3 — 知识/RAG、Codex 研发、能力演化与 A/B/C 实验** | `PK12`–`PK14`（55 需求） | Batches 2–5 已闭环 DB 能力头启动回填/同步、L5 活跃 `Skill` 三态作用域加载、带上限的可选 `HttpEmbeddingProvider` + 鉴权前置与完整 `CognitiveStrategyRecord`；**但**活体 `opc-local/codex` 适配（`Q-04`）、生产神经向量供应商（`Q-09`）、`experimentArmRunner` 生产接线与预注册 A/B/C 留出实验（`Q-10`/`Q-15`）仍阻塞。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`PARTIAL / BLOCKED`** | `GAP-CODE-11`（活体 Codex）, `Q-04`, `Q-09`, `Q-10`, `Q-15`, `G18`–`G20` |
| **M4 — 有界真实商业运营、主动任务、财务与容灾** | `PK15`–`PK16`（14 需求） | Batch 3 接入主动 UTC 扫描（`PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` Founder Attention 收件箱，Batch 5.4 在一次性 PG16 验证了含 `0011` RLS 的非特权 `opc_recovery` DR 演练与持久 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` 交接；**但**仍缺持久跨任务 Goal/KPI 模型、规划后主动任务激活、跨机外部 `recovery_epoch` 锚与实测 RTO/RPO、0 版权白名单与 0 真实客户。 | `LOCAL_PG16_DOCKER` | **`NOT_READY`** | `GAP-CODE-02`（生产外发）, `GAP-CODE-10`（Goal/KPI）, `Q-08`, `Q-12`, `Q-14`, `Q-15`, `G21`, `G22` |
| **M5–M15（条件长期） & `PK17`（历史桶）** | `LP05`–`LP15`（38 `LIFE-*`）+ `PK17`（10 历史映射） | Batch 3 补齐了 M6 认知策略消费与 M7 `telemetryOnly` 灰度遥测写回；`PK17` 仍严格为**非可执行历史映射桶**；M5–M15 严禁在 M4 商业证据与独立 ADR 前自动启用。 | `LOCAL_PG16_DOCKER`（部分运行态/控制面） | **`DEFERRED_CONDITIONAL`** | `Q-L01`–`Q-L06`, `LG-05`–`LG-15`, `GAP-CODE-13` |
| **Production / Commercial Go-Live** | 全链路生产上线 | **未达到任何生产准入条件**。 | **`REAL_PRODUCTION_BUSINESS = 0`** | **`NOT PRODUCTION-READY`（硬拒绝）** | 上述全部 M0/Founder/管理员阻塞项 + 实库 RLS + 生产 `actionAdapter` + 第三方安全审计 + Founder 书面签批 |

---

## 2. 跨阶段强制硬门禁（Mandatory Fail-Closed Hard Gates）

> **铁律**：高平均分或局部测试通过**绝不抵消**任何一条失败的硬安全门禁；任一门禁失败即暂停扩张、回退或缩小范围。

### 2.1 `M0 → M1` 准入门禁（详查 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) §2 & §3.5）
- [ ] **Founder M0 裁决签批（强阻塞，当前 `0%`）**：完成 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 中 `Q-03/04/06/07/10/13/15`、4 个有限配额整数（`max_agents`/`max_requests`/`max_queued`/`max_wait_ms`）、PG 非 superuser/RLS 方案（§6）、核心 M0/M1 ADR + `ADR-0044` 与 9 项 `SEM-DEP-01..09` 签字。
- [ ] **M0 实探与隔离收口（`G01`–`G04`、`H04`、`H14`）**：
  - [x] `G01`（隔离探测已完成，`EV-09`/`EV-15`）：`migrations` CI 11/11 PASS + 全新临时库 v4.0 13-SQL 按 `probe_order` 执行 **13/13 PASS**（97 表 / 97/97 RLS）并量化 69/28/60 差异对照；
  - [ ] `G02` / `H14` / `M1-G04`（暂存演练 PASS；**Founder §6 强阻塞 M0→M1 准入**）：一次性 PG16 容器已验证 6 表原型 1/1 + 129 表 `0011` RLS/DR/回滚重试 8/8 = **9/9 PASS**（`EV-10`/`EV-16`），实库 `opc_dev` 仍 `0/129` RLS；**Founder 在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 签批方案 A 或方案 B 前，`M1-G04` 严格 `BLOCKED` 且严禁准入 M1 或执行实库切换**（签批方案 A 后于 **M1 加固阶段 / M1 退出前**强制完成实库 `0011` 切库与 4 入口重构；签批方案 B 后于 M1 剥离应用特权 + `SET LOCAL app.company_id`，并于 **M2/Prod 准入前**强制完成 129 表全量 RLS）；
  - [ ] `G03`（部分完成，**`Q-04` 强阻塞**）：已修复 `model-probe.ts` 刷新 `phase-0-probe-report.md`（`EV-06`）并完成离线 `codex-cli 0.172.0` 参数盘点（`EV-09`）；**活体 10 项 `CodingRuntimePort` 生命周期实探仍待 `Q-04` 授权**；
  - [ ] `G04`（部分完成，**`Q-07` 强阻塞**）：已将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为 `'none'`（`EV-07`）并通过 Docker 6/6；**正式 `THREAT_MODEL.md` 与 `Q-07` 强隔离边界仍待签批**；
  - [ ] `H04` / `API-01..04`（部分完成，**`ADR-0044` 强阻塞**）：实码审计推进至 `14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`（`EV-16`），尚无 `OPENAPI.yaml` 且待 `ADR-0044`。
- [ ] **评估基线（`PK03` / `FG-27`）与版权门槛（`Q-15`）**：固定留出集、样本量与静态权重配置预注册（`Q-10`），以及首批商业源版权白名单（`Q-15`）。
- [ ] **远端分支保护激活与 Batch 5.4 远端 CI 9/9 绿灯**：管理员 `zcking2026-cpu` 按 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 激活 `main`/`fix/core-reliability-remediation` 保护规则（当前 `protected: false`），并推送 Batch 5.4 验证远端 9/9 CI 全绿。

### 2.2 `M1 → M2` 准入门禁
- [x] **本地安全、配额与并发止血切片（Batches 1–5.4）**：L5/L6 抗裁剪上下文与 DB 核验父任务绑定（`GAP-CODE-05`）、Manifest 实时 DB 工具守卫与 `CREATED` 拦截审计（`GAP-CODE-04` 安全侧）、租户隔离 `ManagedMcpGateway`/`ExternalMcpManager` 与 DB 能力头启动回填（`GAP-CODE-03`）、`ReconcileFact` HTTP/CLI（`GAP-CODE-02` 运维侧）、双通道并发运行态与多实例公平调度（34/34）、Provider RPM/TPM 原子滚动窗守恒与 `AgentHarness` 降级清理（`m1-budget-and-quota` 9/9）、显式 `FT-01`–`FT-09`（9/9）、单源 `CommandBus` `DENY` 审计/SSE 脱敏/`WakeStep` `READ_ONLY` 冻结与 14/44 `VERIFIED` API，以及远端 CI Run `#48250600611` **9/9 PASS**（含 20/20 `ui-e2e`）。
- [ ] **实库多租户与 44 入口硬权限验收（阻塞）**：在实库落地非特权角色 + 强制 RLS（`GAP-CODE-01`, `G02`, `H14`）；补齐缺失核心管理 API、收敛 27 `PARTIAL` + 3 `NOT_STARTED`（`CreateSession`/`TransitionSession`/`CloseEnvelope`）并完成 44 入口 `API-01`–`API-04` 逐行服务端授权/租户/SoD/脱敏实测与独立审阅签字（待 `ADR-0044`）。
- [ ] **真实端到端闭环（`E12`）**：在真实 PG16 + Docker + 授权活体模型（非 Mock）下跑通确定性 T0 与受控单任务自动化全链路回归。

### 2.3 `M2 → M3` 准入门禁
- [ ] **组织引擎接入实时调用链**：在已完成 Mailbox/Handoff TTL 清理（Batch 3）、HR Blocker #7 `asset_lineage_edge`（Batch 2）与 `#36`/`#37` HR HTTP 权限闭环（Batch 5.4）基础上，关闭 `GAP-CODE-06` 与 `GAP-CODE-04` 剩余项（LCA 路由/交接消费、`replanTask` 对齐 `lca-router`、HR `TRIAL` 试用与 `trial_envelope_id`、非 T0 独立 SoD 验收 Agent）。

### 2.4 `M3 → M4` 准入门禁
- [ ] **替换占位后端与实证经济性（`G18`–`G20`, `FT-13`–`FT-17`, `FT-19`）**：在已完成带上限可选 `HttpEmbeddingProvider`、L5 活跃 `Skill`、DB 能力回填与 M7 `telemetryOnly` 写回（Batches 2–5）基础上，完成 Founder 授权的神经向量供应商接入（`Q-09`）、隔离活体 `opc-local/codex` 编码运行时（`Q-04`/`Q-07`）、`experimentArmRunner` 接线及受控 A/B/C + Frozen-C 留出实验（`Q-10`/`Q-15`）；**若完整 OPC (`C`) 无法证明净收益，立即化繁为简**。

### 2.5 `M4 → Production` 准入门禁
- [ ] **持续运营、生产外发与商业闭环（`G21`–`G22`, `FT-18`, `FT-20`, `INIT-01`–`02`, `E2E-01`–`02`, `PROD-01`–`12`）**：在已完成主动 UTC 扫描与 `P1`/`P2` 注意力收件箱基础上，补齐跨任务 Goal/KPI 持久闭环、授权生产 `ExternalActionAdapterPort`（§7）、合法商业数据源版权白名单（`Q-15`）。
- [ ] **生产安全与容灾硬底线**：全库非 `SUPERUSER`/非 `BYPASSRLS` + 强制 RLS（`G02`/`H14`）、独立跨机单调 `recovery_epoch` 外部锚 + 真实旧站点隔离与 RTO/RPO 实测达标（`Q-08`/`Q-14`）、跨主机分布式外部 MCP 配置锁替代单主机本地 PID 锁文件、强沙盒隔离验收（`Q-07`）、独立第三方安全审计通过、以及 Founder 正式上线书面签批（`REAL_PRODUCTION_BUSINESS` 证据齐备）。

---

## 3. M0 收口具体检查清单（Concrete M0 Closure Checklist — Batch 5.4）

### 3.1 治理、追溯与审计文档（精准区分 Batch 5.4 同步范围与 Post-Batch-4 保留参考文档）

**（a）Batch 5.4 Track D（含 Track A）同步治理文档（8 份既有文档同步 + 1 份新建 `M0_CLOSURE_REVIEW.md` = 9 份）：**
- [x] `docs/governance/M0_CLOSURE_REVIEW.md`（Batch 5.4 Track D **新建**：31 项 `PK00`–`PK03` 逐项审计、M0 门禁矩阵、强制 7 项收口结论与 M1 准入检查表，明确裁定 `M0 NOT CLOSED / DO NOT ENTER M1`）
- [x] `docs/governance/FOUNDER_DECISIONS.md`（Batch 5.4 Track D 同步：新增 §9 决策影响/依赖/风险/推荐波次矩阵，修正 `CreateSession`/`TransitionSession`/`CloseEnvelope`，保留 §6 方案 A/B 原始条款，§§1–7 全部 `0/51` 决策项保持 `0%` 未签）
- [x] `docs/governance/RELEASE_READINESS.md`（Batch 5.4 Track D 同步，本报告：同步 8 Jobs / 9 Checks、Run `#48250600611` 9/9 GREEN、统一 `M1-G04` RLS 门禁口径与 Batch 5.4 全量证据）
- [x] `docs/governance/IMPLEMENTATION_EVIDENCE.md`（Batch 5.4 Track D 同步：扩充至 `EV-01`–`EV-16`，回填 §1 总表、规范 6 级证据口径、完整留存 Batch 5.3 `#48208520032` 失败→Batch 5.3.1 `#48250600611` 绿灯链及 Batch 5.4 本地预推证据）
- [x] `docs/governance/API_AUTHORIZATION_MATRIX_AUDIT.md`（Batch 5.4 Track A + Track D 同步：44×11 实码审计更新至 `14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`、`batch5-api-auth-matrix.test.ts` 12/12 PASS）
- [x] `docs/governance/PROJECT_REALITY_REPORT.md`（Batch 5.4 Track D 同步至 Batches 1–5.4）
- [x] `docs/governance/ARCHITECTURE_GAP_REGISTER.md`（Batch 5.4 Track D 同步：`GAP-CODE-01`–`15` 与 `SEM-DEP-01`–`09` 实况）
- [x] `docs/governance/DESIGN_TO_CODE_TRACEABILITY.md`（Batch 5.4 Track D 同步：301/301 需求逐行追溯）
- [x] `docs/governance/IMPLEMENTATION_STATUS.md`（Batch 5.4 Track D 同步：与 301 行矩阵 100% 聚合一致，门禁矩阵同步至 Batch 5.4）

**（b）Batch 5.4 Track B 与 Track C 专项更新文档（2 份）：**
- [x] `docs/governance/RLS_MIGRATION_READINESS_REPORT.md`（Batch 5.4 Track B 更新：129 表 `0011` 暂存准备、4 入口 `103`/`35`/`1` 调用点与 `batch5-rls-migration-readiness.test.ts` 8/8 PASS）
- [x] `.github/BRANCH_PROTECTION.md`（Batch 5.4 Track C 更新：`2026-12-09` 实时 API + 认证 `github` MCP 核验 `protected: false` + 可执行 Option A/B 与 §7 模式化校验脚本）

**（c）保留的 Post-Batch-4 参考产物（Batch 5.4 未修改 — 不宣称为 Batch 5.4 同步文档）：**
- [x] `docs/governance/AGENT_CAPABILITY_UTILIZATION_AUDIT.md` & `docs/architecture/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（逐字节一致的 **Post-Batch-4 参考基线产物**，记录 Stage 0 → Batch 4 14 项能力复评；Batch 5.4 刻意未作改动并明确单列标注，不混入 Batch 5.4 同步文档计数）

### 3.2 技术探针、CI 与本地环境卫生
- [x] 修复 `model-probe.ts`（`OPC_MODEL_*` 优先 + `OPC_PROBE_ALLOW_LIVE_MODEL=1`）与 `coding-cli-probe.ts`（离线 Docker Codex 健康回退）并刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)（Batch 1 `d1de30e`，`EV-06`）。
- [x] 在全新临时隔离库完成 `OPC-OS-v4.0.0-draft` 13 份候选 SQL（`probe_order`）实探并量化 69/28/60 差异（Batch 4A，`EV-09`，`opc_dev` 零触碰）。
- [x] 完成离线只读 `opc-local/codex:0.172.0-linux-x64` `--help` / `exec --help` 参数盘点（Batch 4A，`EV-09`）。
- [x] 完成 `G02`/`H14` 6 表原型（1/1）与 129 表 `0011` RLS + 含 `0011` DR + 持久恢复交接 + `F-006` 默认函数 ACL 演练（8/8，合计 **9/9 PASS**）与显式 `FT-01`–`FT-09` 故障矩阵（9/9 PASS）（Batches 4–5.4，`EV-10`/`EV-11`/`EV-16`）。
- [x] 完成 GitHub Actions **8 Jobs / 9 Checks** 远端首次全绿（Batch 5.3.1 Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 PASS，`EV-15`），并在 Batch 5.4 将 `approval-history-api.test.ts` 接入 CI 达到 **60/60** 集成测试全覆盖。
- [ ] 提交并推送 Batch 5.4 至远端 `feat/v4-realignment-stage0-m0`，验证 GitHub Actions 再次取得 **9/9 Checks PASS**。
- [ ] 管理员 `zcking2026-cpu` 按 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §4/§5 + §7 激活远端分支保护并跑通自动校验。
- [ ] 在获得 Founder `Q-04`/`Q-07` 授权后，对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期能力验证（`start`..`cleanup`）。
- [ ] 清理宿主机约 30+ 个历史已退出 `opc-local-*` Docker 容器，并评估 `opc_dev` `audit_logs`（`649,011` 行）高频轮询记账降噪方案（不破坏已落账不可变事实）。

### 3.3 Founder / Lead 签批动作（当前主干硬阻塞门 — 签批率 `0%`）
- [ ] Founder 按 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §9 推荐波次（Wave 1 → Wave 4）逐项审签第 1–7 节阻塞项（特别是 `Q-13/03/06/07/04/10/15`、4 个有限配额整数 `max_agents`/`max_requests`/`max_queued`/`max_wait_ms`、§6 非 superuser/RLS 方案 A vs B、`ADR-0001..0044`、9 项 `SEM-DEP` 与 §7 外发通道边界）。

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
