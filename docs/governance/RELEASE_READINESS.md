# OPC OS 发布就绪评估报告（Release Readiness — Stage 0 + Batches 1–5）

> # 当前综合判定（CURRENT VERDICT）：`NOT PRODUCTION-READY`
> **（BLOCKED ON FOUNDER DECISIONS & PRODUCTION EVIDENCE）**
>
> **状态定位**：已从 Stage 0 推进至“**已完成 Batches 1–5 安全止血、运行态多实例加固、CI/RLS 迁移准备与 44 入口鉴权审计的本地工程基线（Hardened Local PG16/Docker Engineering Baseline Only）**”，**绝未达到生产环境或真实商业运营就绪标准**。
>
> ### 已实证进展（`LOCAL_PG16_DOCKER` + `UNIT_MOCK` + `LIVE_PROVIDER_PROBE`，Batches 1–5）
> 1. **核心安全、上下文与运行态止血落地**：L5/L6 抗裁剪上下文 + DB 核验父任务绑定 + 实时 DB Manifest/授权/租约工具守卫（Batch 1 `d1de30e`）；租户隔离 `ManagedMcpGateway`/`ExternalMcpManager` + DB 能力头回填/对账 + `networkMode='none'` + `CREATED` 拦截与回滚后 `DENY` 审计 + HR Blocker #7 `asset_lineage_edge` + `ReconcileFact` HTTP/CLI（Batch 2 `b886df6`）；可选 `HttpEmbeddingProvider` + 鉴权前置守卫 + 双通道并发运行态与无上限 `bigint` 老化 + `@opc/org` TTL + 主动 UTC 扫描与去重 `P1`/`P2` 注意力收件箱 + M7 `telemetryOnly` 灰度写回 + L5 活跃 `Skill` 三态作用域 + 完整 `CognitiveStrategyRecord`（Batch 3 `7bfcffc`）；Agent 14 项能力审计由 Stage 0 `A=0, B=0, C=5, D=8, E=0, F=1` 改善至 **`A=0, B=10, C=3, D=1, E=0, F=0`**（`A` 严格保持 `0`）。
> 2. **M0 隔离探针与显式故障矩阵验证（Batch 4）**：`G01` v4.0.0 13-SQL 临时 PG16 探针 **13/13 PASS**（97 表、97/97 RLS、`EV-09`）、`G03`/`Q-04` 离线只读 `codex-cli 0.172.0` 参数盘点（`EV-09`）、`G02`/`H14` 6 核心表非特权 + 强制 RLS 隔离原型 **1/1 PASS**（`EV-10`）、显式 `FT-01`–`FT-09` 故障矩阵 **9/9 PASS**（`EV-10`）。
> 3. **Batch 5 CI、129 表 RLS 候选、44 入口审计、双实例公平调度与 Embedding/MCP 加固（`EV-11`）**：
>    - 新增 `.github/workflows/ci.yml`（7 Jobs / 8 Checks）、`.github/BRANCH_PROTECTION.md`、`scripts/verify-migrations.mjs` 与根+5子包 `passWithNoTests: false`；
>    - 暂存 `docs/migrations/0011_rls_candidate/0011_rls_non_superuser_{candidate,rollback}.sql` 与 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)（零触碰 `opc_dev` 与活跃 `migrations/`），并在独立一次性 PG16 容器完成 129/129 表隔离、10/10 发现函数、非特权 `opc_recovery` 灾备及老库属主交接/回滚重试演练（`batch5-rls-migration-readiness.test.ts` **4/4 PASS**）；
>    - 完成 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)（44×11 实码映射：`12 VERIFIED / 29 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`）、`CommandBus` 全仓回滚后 `DENY` 去重、Oracle 关闭与实时 SSE 撤销断流（`batch5-api-auth-matrix.test.ts` **9/9 PASS**）；
>    - 复用双通道运行态完成双独立实例并发安全与多租户防饥饿公平调度（`batch5-multi-instance-fairness.test.ts` **34/34 PASS**），以及 Embedding 上限与 External MCP 2PC 持久化/单主机本地 PID 锁文件（**明确仅限同主机共享本地文件系统与同一 PID 命名空间，不具备跨主机/NFS/SMB 分布式锁能力**）/URL userinfo Basic Auth/HTTP 诊断脱敏（`external-mcp-manager.test.ts` **28/28 PASS**、`batch5-embedding-mcp-hardening.test.ts` **13/13 PASS**）；
>    - 最新单次全仓 10/10 连续回归全部 **`EXIT 0`**（单元 34/420、沙盒 4/37、迁移 11/11、CI 双分片 58/361、E2E 7/23、控制台 4/34）；3 项 CrossVerify Session-3 Round-3 极窄衍生边界按用户选项 1 单列为下一小批次待办（见 `EV-11`）。
>
> ### 仍严格否决生产上线的硬阻塞项（Fail-Closed Blockers — BLOCKED ON FOUNDER & PROD EVIDENCE）
> 1. **实库 PostgreSQL 非特权角色 + 强制 RLS 尚未切换（`GAP-CODE-01`）**：`opc_dev` 与 `migrations/0000–0010` 仍严格保持 `0/129` 表开 RLS、仅超级用户 `opc`（候选 `0011` 与 129 表临时库演练已 `VERIFIED`，实库切换严格等待 Founder 签批 `FOUNDER_DECISIONS.md` §6 方案 A/B）。
> 2. **生产外部副作用通道未签批（`GAP-CODE-02`）**：`apps/server/src/index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`，待 Founder 签批 §7 外部渠道授权。
> 3. **活体 Codex、强沙盒与商业数据源版权未签批**：`Q-04`（活体 Codex 生命周期 `start`..`cleanup` 仍 `unknown`）、`Q-07`（非信任代码强隔离威胁模型，默认 Docker 未证明强逃逸防护）、`Q-15`（0 份已核验版权白名单）。
> 4. **基线治理、有限配额、远端 CI 分支保护与 44 入口剩余项**：`OPC-OS-v4.0.0-draft` 仍为未冻结 `draft/candidate`；43 份 ADR 0 签批、缺 `ADR-0044`；9 项 `SEM-DEP` 未签字；4 个有限默认租户配额整数未定；44 入口 `API-01..04` 当前 `12 VERIFIED / 29 PARTIAL / 3 NOT_STARTED`（待 `ADR-0044` + 实库 RLS + 补齐 3 缺失入口）；远端 GitHub Actions 首次绿灯与分支保护待管理员激活。
> 5. **零生产实绩与零自动化活体回归**：全仓自动化活体模型 E2E 仍为 **`0`** 文件；**`REAL_PRODUCTION_BUSINESS = 0`**（零真实客户、零外部计费对账、零跨机 RTO/RPO 实测、零第三方安全审计）。

---

## 1. M0–M4 分阶段就绪评估矩阵（Honest Readiness Matrix — Post-Batch-4）

| 阶段 / 范围 | v4.0 需求与工作包 | 当前代码与测试成熟度（Post-Batch-4） | 当前最高证据级别 | 诚实就绪判定 | 关键阻塞项 |
|---|---|---|---|---|---|
| **M0 — 契约冻结、真实探针与基线** | `PK00`–`PK03`（31 需求：`VERIFIED=1, PARTIAL=26, IMPL_UNVER=1, BLOCKED=3`） | 全部可逆技术探针已收口：Stage 0 治理与能力审计基线、`probe:phase0` 活体 Magpie + 离线 Codex 健康（`EV-06`）、v4.0 13-SQL 临时库探针（97/97 RLS，`EV-09`）、离线 `codex-cli 0.172.0` 参数盘点（`EV-09`）、6 表非特权强制 RLS 隔离原型（`EV-10`）与 `networkMode='none'` 对齐均 PASS。**仍等待 Founder 签批 ADR/语义依赖/配额/MVP 参数与活体 Codex `Q-04`。** | `LIVE_PROVIDER_PROBE` + `LOCAL_PG16_DOCKER` | **`TECH_PROBES_DONE / FOUNDER_BLOCKED`**（工程探针已收口，冻结严格受 Founder 签批阻塞） | `Q-03/04/06/07/10/13/15`, 9 项 `SEM-DEP`, `ADR-0001..0044`, 4 项配额参数 |
| **M1 — 确定性内核、单任务 Harness、配额与最小闭环** | `PK04`–`PK09`（132 需求：`VERIFIED=30, PARTIAL=95, IMPL_UNVER=3, NOT_STARTED=4`） | Batches 1–4 已关闭 L5/L6 上下文、Manifest 工具守卫、租户 MCP 与 DB 回填、`CREATED` 审计、`ReconcileFact` HTTP/CLI、双通道并发运行态、向量接线对齐、`reasoningEffort`、M7 遥测写回与显式 `FT-01`–`FT-09`（9/9 PASS）。**仍阻塞 M1 正式关闭**：实库 PG RLS 切换（`GAP-CODE-01`）、生产 `actionAdapter`（`GAP-CODE-02`）、剩余管理 API + 44 入口 `API-01..04`（待 `ADR-0044`）、以及自动化活体模型 E2E（`E12`）。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`HARDENED_LOCAL / NOT_READY`**（本地核心安全与并发已大幅加固，未过 M1 实库 RLS/44-API/活体 E2E 硬门禁） | `GAP-CODE-01`, `GAP-CODE-02`（生产外发）, `GAP-CODE-09`（`API-01..04`）, `H04`, `H14`, 活体 `E12` |
| **M2 — 递归组织、LCA 路由与有界 HR/Compiler** | `PK10`–`PK11`（21 需求：`VERIFIED=1, PARTIAL=20`） | Batch 2 关闭 HR Blocker #7 `asset_lineage_edge`，Batch 3 接入 `@opc/org` Mailbox/Handoff TTL 清理与 `P2` `VerifyStep` 注意力交接；**但** LCA 路由/交接执行、HR 蓝图自动起草、`TRIAL` 试用激活/`trial_envelope_id`、`replanTask` 对齐与非 T0 自主 SoD 验收 Agent 仍未接入运行态。 | `LOCAL_PG16_DOCKER`（TTL 已接运行态，主体仍控制面） | **`PARTIAL / NOT_READY`** | `GAP-CODE-04`（`TRIAL`）, `GAP-CODE-06`, `GAP-CODE-14`, `G17` |
| **M3 — 知识/RAG、Codex 研发、能力演化与 A/B/C 实验** | `PK12`–`PK14`（55 需求：`VERIFIED=3, PARTIAL=46, BLOCKED=4, NOT_STARTED=2`） | Batches 2–3 已闭环 DB 能力头启动回填/同步、L5 活跃 `Skill` 三态作用域加载、可选 `HttpEmbeddingProvider` + 鉴权前置与完整 `CognitiveStrategyRecord`；**但**活体 `opc-local/codex` 适配（`Q-04`）、生产神经向量供应商（`Q-09`）、`experimentArmRunner` 生产接线与预注册 A/B/C 留出实验（`Q-10`/`Q-15`）仍阻塞。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`PARTIAL / BLOCKED`** | `GAP-CODE-11`（活体 Codex）, `Q-04`, `Q-09`, `Q-10`, `Q-15`, `G18`–`G20` |
| **M4 — 有界真实商业运营、主动任务、财务与容灾** | `PK15`–`PK16`（14 需求：`VERIFIED=1, PARTIAL=10, BLOCKED=1, NOT_STARTED=2`） | Batch 3 已将主动 UTC 扫描（`PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` Founder Attention 收件箱接入运行态（`REV-013` VERIFIED）；**但**仍缺持久跨任务 Goal/KPI 模型、规划后主动任务激活、跨机外部 `recovery_epoch` 锚与实测 RTO/RPO、0 版权白名单与 0 真实客户。 | `LOCAL_PG16_DOCKER` | **`NOT_READY`** | `GAP-CODE-02`（生产外发）, `GAP-CODE-10`（Goal/KPI）, `Q-08`, `Q-12`, `Q-14`, `Q-15`, `G21`, `G22` |
| **M5–M15（条件长期） & `PK17`（历史桶）** | `LP05`–`LP15`（38 `LIFE-*`）+ `PK17`（10 历史映射） | Batch 3 补齐了 M6 认知策略消费与 M7 `telemetryOnly` 灰度遥测写回；`PK17` 仍严格为**非可执行历史映射桶**；M5–M15 严禁在 M4 商业证据与独立 ADR 前自动启用。 | `LOCAL_PG16_DOCKER`（部分运行态/控制面） | **`DEFERRED_CONDITIONAL`** | `Q-L01`–`Q-L06`, `LG-05`–`LG-15`, `GAP-CODE-13` |
| **Production / Commercial Go-Live** | 全链路生产上线 | **未达到任何生产准入条件**。 | **`REAL_PRODUCTION_BUSINESS = 0`** | **`NOT PRODUCTION-READY`（硬拒绝）** | 上述全部 Founder 阻塞项 + 实库 RLS + 生产 `actionAdapter` + 第三方安全审计 + Founder 书面签批 |

---

## 2. 跨阶段强制硬门禁（Mandatory Fail-Closed Hard Gates）

> **铁律**：高平均分或局部测试通过**绝不抵消**任何一条失败的硬安全门禁；任一门禁失败即暂停扩张、回退或缩小范围。

### 2.1 `M0 → M1` 准入门禁
- [ ] **Founder M0 裁决签批（强阻塞）**：完成 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 中 `Q-03/04/06/07/10/13`、4 个有限配额整数、PG 非 superuser/RLS 方案（§6）、核心 M0/M1 ADR + `ADR-0044` 与 9 项 `SEM-DEP-01..09` 签字。
- [ ] **M0 实探收口（`G01`–`G04`）**：
  - [x] `G01`（隔离探测已完成，`EV-09`）：全新临时库 13-SQL 按 `probe_order` 执行 **13/13 PASS**（97 表 / 97/97 RLS）并量化 69/28/60 差异对照；
  - [x] `G02`（隔离原型已完成，`EV-10`）：6 核心表非特权角色 + 强制 RLS + `SET LOCAL app.company_id` 负例原型 **1/1 PASS**（实库迁移待 Founder §6）；
  - [ ] `G03`（部分完成）：已修复 `model-probe.ts` 刷新 `phase-0-probe-report.md`（`EV-06`）并完成离线 `codex-cli 0.172.0` 参数盘点（`EV-09`）；**活体 10 项 `CodingRuntimePort` 生命周期实探仍待 `Q-04` 授权**；
  - [ ] `G04`（部分完成）：已将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为 `'none'`（`EV-07`）并通过 Docker 6/6；**正式 `THREAT_MODEL.md` 与 `Q-07` 强隔离边界仍待签批**。
- [ ] **评估基线（`PK03`）**：固定留出集、样本量与静态权重配置预注册（`Q-10`）。

### 2.2 `M1 → M2` 准入门禁
- [x] **本地安全与并发止血切片（Batches 1–3）**：L5/L6 抗裁剪上下文与 DB 核验父任务绑定（`GAP-CODE-05`）、Manifest 实时 DB 工具守卫与 `CREATED` 拦截审计（`GAP-CODE-04` 安全侧）、租户隔离 `ManagedMcpGateway`/`ExternalMcpManager` 与 DB 能力头启动回填（`GAP-CODE-03`）、`ReconcileFact` HTTP/CLI（`GAP-CODE-02` 运维侧）、双通道并发运行态与防饥饿老化（`GAP-CODE-07`）及显式 `FT-01`–`FT-09`（9/9 PASS，`EV-10`）。
- [ ] **实库多租户与 44 入口硬权限验收（阻塞）**：在实库落地非特权角色 + 强制 RLS（`GAP-CODE-01`, `G02`, `H14`）；补齐缺失核心管理 API 并完成 44 入口 `API-01`–`API-04` 逐行服务端授权/租户/SoD/脱敏实测与独立审阅签字（待 `ADR-0044`）。
- [ ] **真实端到端闭环（`E12`）**：在真实 PG16 + Docker + 授权活体模型（非 Mock）下跑通确定性 T0 与受控单任务自动化全链路回归。

### 2.3 `M2 → M3` 准入门禁
- [ ] **组织引擎接入实时调用链**：在已完成 Mailbox/Handoff TTL 清理（Batch 3）与 HR Blocker #7 `asset_lineage_edge`（Batch 2）基础上，关闭 `GAP-CODE-06` 与 `GAP-CODE-04` 剩余项（LCA 路由/交接消费、`replanTask` 对齐 `lca-router`、HR `TRIAL` 试用与 `trial_envelope_id`、非 T0 独立 SoD 验收 Agent）。

### 2.4 `M3 → M4` 准入门禁
- [ ] **替换占位后端与实证经济性（`G18`–`G20`, `FT-13`–`FT-17`, `FT-19`）**：在已完成可选 `HttpEmbeddingProvider`、L5 活跃 `Skill`、DB 能力回填与 M7 `telemetryOnly` 写回（Batches 2–3）基础上，完成 Founder 授权的神经向量供应商接入（`Q-09`）、隔离活体 `opc-local/codex` 编码运行时（`Q-04`/`Q-07`）、`experimentArmRunner` 接线及受控 A/B/C + Frozen-C 留出实验（`Q-10`/`Q-15`）；**若完整 OPC (`C`) 无法证明净收益，立即化繁为简**。

### 2.5 `M4 → Production` 准入门禁
- [ ] **持续运营、生产外发与商业闭环（`G21`–`G22`, `FT-18`, `FT-20`, `INIT-01`–`02`, `E2E-01`–`02`, `PROD-01`–`12`）**：在已完成主动 UTC 扫描与 `P1`/`P2` 注意力收件箱基础上，补齐跨任务 Goal/KPI 持久闭环、授权生产 `ExternalActionAdapterPort`（§7）、合法商业数据源版权白名单（`Q-15`）。
- [ ] **生产安全与容灾硬底线**：全库非 `SUPERUSER`/非 `BYPASSRLS` + 强制 RLS（`G02`/`H14`）、独立跨机单调 `recovery_epoch` 外部锚 + 真实旧站点隔离与 RTO/RPO 实测达标（`Q-08`/`Q-14`）、强沙盒隔离验收（`Q-07`）、独立第三方安全审计通过、以及 Founder 正式上线书面签批（`REAL_PRODUCTION_BUSINESS` 证据齐备）。

---

## 3. M0 收口具体检查清单（Concrete M0 Closure Checklist — Post-Batch-4）

### 3.1 治理、追溯与审计文档（全部 9 份已对齐同步）
- [x] `docs/governance/PROJECT_REALITY_REPORT.md`（已刷新至 Batches 1–4）
- [x] `docs/governance/AGENT_CAPABILITY_UTILIZATION_AUDIT.md` & `docs/architecture/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（逐字节同步镜像，已刷新 Stage 0 → Post-Batch-4 14 项能力复评）
- [x] `docs/governance/ARCHITECTURE_GAP_REGISTER.md`（已刷新 `GAP-CODE-01`–`15` 闭环状态与 `SEM-DEP-01`–`09` 实况）
- [x] `docs/governance/FOUNDER_DECISIONS.md`（已刷新 Batches 1–4 实探/原型证据与安全切片进展）
- [x] `docs/governance/IMPLEMENTATION_EVIDENCE.md`（已扩充至 `EV-01`–`EV-10` 含 CrossVerify 与 469/469 新鲜回归快照）
- [x] `docs/governance/DESIGN_TO_CODE_TRACEABILITY.md`（301/301 需求逐行追溯已刷新至 Batches 1–4）
- [x] `docs/governance/IMPLEMENTATION_STATUS.md`（与 301 行矩阵 100% 聚合一致，门禁矩阵已刷新）
- [x] `docs/governance/RELEASE_READINESS.md`（本报告）

### 3.2 技术探针与本地环境卫生
- [x] 修复 `model-probe.ts`（`OPC_MODEL_*` 优先 + `OPC_PROBE_ALLOW_LIVE_MODEL=1`）与 `coding-cli-probe.ts`（离线 Docker Codex 健康回退）并刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)（Batch 1 `d1de30e`，`EV-06`）。
- [x] 在全新临时隔离库完成 `OPC-OS-v4.0.0-draft` 13 份候选 SQL（`probe_order`）实探并量化 69/28/60 差异（Batch 4A，`EV-09`，`opc_dev` 零触碰）。
- [x] 完成离线只读 `opc-local/codex:0.172.0-linux-x64` `--help` / `exec --help` 参数盘点（Batch 4A，`EV-09`）。
- [x] 完成 `G02`/`H14` 6 核心表非特权 + 强制 RLS 隔离原型（`m0-rls-isolation-prototype.test.ts` 1/1 PASS）与显式 `FT-01`–`FT-09` 故障矩阵（`ft-01-to-09-fault-matrix.test.ts` 9/9 PASS）（Batch 4B，`EV-10`）。
- [ ] 在获得 Founder `Q-04` 授权后，对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期能力验证（`start`..`cleanup`）。
- [ ] 清理宿主机约 30+ 个历史已退出 `opc-local-*` Docker 容器，并评估 `opc_dev` `audit_logs`（`649,011` 行）高频轮询记账降噪方案（不破坏已落账不可变事实）。

### 3.3 Founder / Lead 签批动作（当前唯一主干阻塞门）
- [ ] Founder 审签 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 第 1–7 节阻塞项（特别是 `Q-03/04/06/07/10/13/15`、4 个有限配额整数、§6 非 superuser/RLS 方案 A vs B、`ADR-0001..0044`、9 项 `SEM-DEP` 与 §7 外发通道边界）。

---

## 4. 回退规则与退出条件（Rollback Rules & Exit Conditions）

### 4.1 强制回退规则（Rollback Rules）
1. **分支与代码回退**：所有对齐改造均在独立功能分支（`feat/v4-realignment-stage0-m0`）以小批量模块切片推进并接受 CrossVerify 独立审查（基线 `fix/core-reliability-remediation` @ `5b2df12` 保持完整未触动）；任何引入安全退化或状态机破坏的切片必须整批次 `git revert`，严禁带病合入 `main`。
2. **数据库迁移回退纪律**：对既有数据库仅允许前向增量迁移（`0011_*.sql` 起）；**严禁**篡改已应用迁移文件的 SHA-256，**严禁**重放 v4.0 13 份独立脚本（已证实将丢失 60 张仓库独有表），**严禁**删除用户业务事实、`audit_log`、`usage_entry`、`external_effect` 或 `reconciliation` 不可变记录；灾备恢复必须推进独立外部单调 `recovery_epoch`，严禁复活旧站点备份。
3. **能力与演化回退**：任何已提升工具、Skill 或灰度版本出现故障/越权，必须通过 `quarantineOrRevokeCapability` / 灰度回滚原子切换活跃指针，由 `reconcileCapabilityHeadToGateway`/`hydratePromotedToolsFromDb` 永久阻止已隔离版本复活，并沿 `asset_lineage_edge` 追踪受污染产物。
4. **紧急熔断**：出现预算失控、外部副作用异常或跨租户疑似越权时，立即触发 `StopCompany`（递增 `stop_epoch`，撤销活跃租约/审批/票据）或 `provider_continuity_plan` `SAFE_STOP`/`READ_ONLY`（含 `preflightAuthorizeAndCheckReceipt` 拦截外部 `embed()`），所有未知外部状态强制滞留 `UNKNOWN` / `MANUAL_REVIEW` 待人工通过 `ReconcileFact` HTTP/CLI 核实，绝不自动盲重试。

### 4.2 明确退出与简化条件（Exit & Simplification Conditions）
1. **硬安全门禁否决退出**：M0–M4 任一阶段出现无法闭合的 P0 安全门禁（跨租户泄露、权限放大、`UNKNOWN` 双重发单、预算守恒破坏、演化防火墙穿透）时，**立即停止阶段晋升与新功能扩张**，转入止血修复或缩小产品范围。
2. **经济性不达标简化退出（`modules/32_MVP.md`）**：M3 受控 A/B/C + Frozen-C 实验若证明完整 OPC（C）在全成本（含模型、RAG、MCP、R&D、评估、运维与人工分钟）与质量上无法优于单 Agent（A）或固定多 Agent（B），**立即停止堆叠复杂自治模块并执行架构简化**。
3. **外部合规/供应商前提失效退出**：若无法获得合法商业数据源授权（`Q-15`）或无法证明隔离边界（`Q-07`），项目须严格限定在受控内部/离线验证范围，拒绝进入真实外部商业发布。
