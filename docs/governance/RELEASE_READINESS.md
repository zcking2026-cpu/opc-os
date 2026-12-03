# OPC OS 发布就绪评估报告（Release Readiness — Stage 0）

> # 当前综合判定（CURRENT VERDICT）：`NOT PRODUCTION-READY`
> **仅达到“本地工程研发与 M1–M7 控制面基线（Local Engineering & M1–M7 Dev Baseline Only）”状态，绝未达到生产环境或真实商业运营就绪标准。**
>
> **核心否决依据（Fail-Closed Blockers）**：
> 1. **跨租户与运行态安全底线未闭环**：PG 129/129 张表 `0` RLS、仅存超级用户 `opc`（`GAP-CODE-01`）；`ManagedMcpGateway`/`ExternalMcpManager` 全局单例无租户隔离（`GAP-CODE-03`）；`stepMcpGateway` 不执行 Agent Manifest 白名单（`GAP-CODE-04`）；Context L8 `scratch` 溢出即整块蒸发角色边界与关键指令（`GAP-CODE-05`）。
> 2. **生产外部副作用与 `UNKNOWN` 恢复断链**：生产未接线 `ExternalActionAdapterPort` 且 `reconcileFact` 零 HTTP/CLI 入口（`GAP-CODE-02`）。
> 3. **运行态真实自主执行能力严重孤岛化**：14 项 Agent 能力审计结果为 `A=0, B=0, C=5, D=8, E=0, F=1`（`@opc/org`、`@opc/operations` 零运行态接入，M7 灰度遥测不回写，无真实 Codex 编码适配器与神经向量模型）。
> 4. **治理与基线未签批**：`OPC-OS-v4.0.0-draft` 仍为未冻结 `draft/candidate`；43 份 ADR 0 签批、缺 `ADR-0044`；9 项历史语义依赖未签批；44 入口 `API-01..04` 实测 `not_executed`；0 项 `REAL_PRODUCTION_BUSINESS` 证据与 0 项自动化活体模型回归。

---

## 1. M0–M4 分阶段就绪评估矩阵（Honest Readiness Matrix）

| 阶段 / 范围 | v4.0 需求与工作包 | 当前代码与测试成熟度 | 当前最高证据级别 | 诚实就绪判定 | 关键阻塞项 |
|---|---|---|---|---|---|
| **M0 — 契约冻结、真实探针与基线** | `PK00`–`PK03`（31 需求） | PG16/Magpie/Docker 读探针已落地；Stage 0 治理与能力审计已建立；但未签批 ADR/语义依赖/配额/MVP 参数，`opc-local/codex` 未做 10 项生命周期实探，未做全新隔离库 `001–007→013` 探测，`Q-10` 留出集未预注册。 | `LIVE_PROVIDER_PROBE` + `LOCAL_PG16_DOCKER` | **`IN_PROGRESS / BLOCKED`**（待 Founder 签批 + Codex/隔离库探针收口） | `Q-03/04/06/07/10/13/15`, 9 项 `SEM-DEP`, `ADR-0001..0044`, `G01`–`G04` |
| **M1 — 确定性内核、单任务 Harness、配额与最小闭环** | `PK04`–`PK09`（132 需求） | 内核事务、`CommandBus`、预算守恒、Wait Anchor、Stop/Rearm、配额队列与 Console 视图重构扎实并经本地 PG16/Mock 实测；**但** 存在 5 项 P0 级缺口（0 RLS、无 `actionAdapter`/`reconcileFact` API、全局非租户 MCP、Manifest 未执行与 `CREATED`/`TRIAL` 错位、L8 上下文整块清空）+ 串行 Tick 阻塞 + 44 入口 `API-01..04` 未实测 + 0 活体模型 E2E。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK` | **`PARTIAL / NOT_READY`**（本地研发基线可用，未通过 M1 硬安全门禁） | `GAP-CODE-01`..`05`, `GAP-CODE-07`, `GAP-CODE-09`, `G05`–`G16`, `E01`–`E12`, `H01`–`H14`, `API-01`–`04`, `FT-01`–`09` |
| **M2 — 递归组织、LCA 路由与有界 HR/Compiler** | `PK10`–`PK11`（21 需求） | `@opc/org` 领域逻辑、数据库表与 HTTP/CLI/集成测试已建成；**但 `@opc/org` 在 `background-runtime.ts` 与 `packages/runtime` 中调用数为 0**，11 个函数彻底死代码，`replanTask` 直接插表绕过 `lca-router`，HR `TRIAL` 死锁，退役第 7 项阻塞恒 `0`。 | `LOCAL_PG16_DOCKER`（仅控制面孤岛） | **`DISCONNECTED / NOT_READY`** | `GAP-CODE-04`, `GAP-CODE-06`, `GAP-CODE-07`, `GAP-CODE-14`, `G17` |
| **M3 — 知识/RAG、Codex 研发、能力演化与 A/B/C 实验** | `PK12`–`PK14`（55 需求） | M3 表、触发器、HTTP 流水线与本地 Docker 演示测试已建成；**但** 仅哈希玩具向量器且默认关闭、重启丢失已提升 MCP 工具、7/8 能力类型未消费且 `Skill` 误报为工具、`opc-local/codex` 未接线（默认硬编码脚本）、`experimentArmRunner` 未接线。 | `LOCAL_PG16_DOCKER` + `UNIT_MOCK`（演示脚本） | **`DISCONNECTED / NOT_READY`** | `GAP-CODE-03`, `GAP-CODE-08`, `GAP-CODE-11`, `GAP-CODE-12`, `GAP-CODE-13`, `Q-09`, `G18`–`G20` |
| **M4 — 有界真实商业运营、主动任务、财务与容灾** | `PK15`–`PK16`（14 需求） | M4 商业账本、5 态收入、主动任务表、注意力收件箱与本机临时库 DR 演练 API 已建成；**但** 无后台 UTC 槽扫描、无跨任务 Goal/KPI 模型、无注意力运行态路由、无跨机外部纪元锚与实测 RTO/RPO、0 版权白名单与 0 真实客户验证。 | `LOCAL_PG16_DOCKER`（仅控制面） | **`NOT_READY`** | `GAP-CODE-02`, `GAP-CODE-07`, `GAP-CODE-10`, `Q-08`, `Q-12`, `Q-14`, `Q-15`, `G21`, `G22`, `INIT-01`–`02` |
| **M5–M15（条件长期） & `PK17`（历史桶）** | `LP05`–`LP15`（38 `LIFE-*`）+ `PK17`（10 历史映射） | 代码库已有 M5/M6/M7 控制面与本地集成测试（但连续性备用网关、校准反馈、M7 真实流量灰度遥测回写均未接线）；`PK17` 严格为**非可执行历史映射桶**。 | `LOCAL_PG16_DOCKER`（部分控制面） | **`DEFERRED_CONDITIONAL`**（按规则严禁在 M4 商业证据与独立 ADR 前自动启用） | `Q-L01`–`Q-L06`, `LG-05`–`LG-15`, `GAP-CODE-11`, `GAP-CODE-13` |
| **Production / Commercial Go-Live** | 全链路生产上线 | **未达到任何生产准入条件**。 | **`REAL_PRODUCTION_BUSINESS = 0`** | **`NOT PRODUCTION-READY`（硬拒绝）** | 上述全部 P0 缺口 + 第三方安全审计 + Founder 上线签批 |

---

## 2. 跨阶段强制硬门禁（Mandatory Fail-Closed Hard Gates）

> **铁律**：高平均分或局部测试通过**绝不抵消**任何一条失败的硬安全门禁；任一门禁失败即暂停扩张、回退或缩小范围。

### 2.1 `M0 → M1` 准入门禁
- [ ] **Founder M0 裁决签批**：完成 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 中 `Q-03/04/06/07/10/13`、有限配额参数、PG 非 superuser/RLS 路径、核心 M0/M1 ADR + `ADR-0044` 与 9 项 `SEM-DEP-01..09` 签字。
- [ ] **M0 实探收口（`G01`–`G04`）**：
  - `G01`：全新隔离库 DDL/重复/回滚探测实跑并归档与现有 11 迁移的增量对齐差异；
  - `G02`：非 superuser 角色 + `SET LOCAL app.company_id` + RLS 租户负例原型验证；
  - `G03`：对 `opc-local/codex:0.172.0-linux-x64` 输出完整 10 项 `CodingRuntimePort` 实探矩阵，修复 `model-probe.ts` 环境变量漂移；
  - `G04`：修正 `createSandboxScriptTool` 与 `DockerSandboxRunner` 契约矛盾并确立 `Q-07` 威胁模型。
- [ ] **评估基线（`PK03`）**：固定留出集、样本量与静态权重配置完成预注册（`Q-10`）。

### 2.2 `M1 → M2` 准入门禁
- [ ] **全部 P0 运行态与安全止血闭环**：关闭 `GAP-CODE-01`（非特权角色 + 租户上下文 + RLS 落地或经签批的严格单租户阶段边界）、`GAP-CODE-02`（`reconcileFact` HTTP/CLI 入口就绪）、`GAP-CODE-03`（按 `companyId` 隔离 `ManagedMcpGateway` + 启动回填 DB 活跃工具）、`GAP-CODE-04`（执行期 Manifest 白名单强拦截 + `CREATED`/`TRIAL` 修正）、`GAP-CODE-05`（拆分 L8 `scratch` 防止关键上下文清空）、`GAP-CODE-07`（解除串行 Tick 队头阻塞）。
- [ ] **硬核内核与权限验收**：`G05`–`G16`、`E01`–`E12`、`H01`–`H14`、`QTA-G01`–`G06`、`FT-01`–`FT-09`（含显式标签与双连接并发故障注入）全部在真实 PG16/Docker 通过；完成 44 入口 `API-01`–`API-04` 逐行服务端授权/租户/SoD/脱敏实测并经独立审阅人签字。
- [ ] **真实端到端闭环（`E12`）**：在真实 PG16 + Docker + 授权活体模型（非 Mock）下跑通确定性 T0 与受控单任务全链路（含预算结算、检查点恢复、Stop/Rearm 与独立 SoD 验收）。

### 2.3 `M2 → M3` 准入门禁
- [ ] **组织引擎接入实时调用链**：关闭 `GAP-CODE-06`（`@opc/org` 真实驱动跨组织 LCA 路由、Mailbox、Handoff、TTL 后台清理与 `plan_version` 统一路径），消除 `replanTask` 旁路。
- [ ] **协作与 HR 闭环（`G17`, `FT-10`–`FT-12`）**：验证 HR `TRIAL` 试用全链路（含 `trial_envelope_id` 与第 7 项 `asset_lineage_edge` 退役阻塞实查）、非 T0 独立 SoD 验收与跨组织数据防越权放行。

### 2.4 `M3 → M4` 准入门禁
- [ ] **替换占位后端与重启持久化**：接入真实神经 `EmbeddingProviderPort`（关闭 `GAP-CODE-12`）、接入隔离 `opc-local/codex` 编码运行时替代硬编码演示脚本、补齐 M7 `recordCanaryTelemetryAndGuard` 实时写回（`GAP-CODE-11`）、贯通 `LOAD_SKILL` 与 `CapabilityRegistry` 生命周期（`GAP-CODE-08`）。
- [ ] **受控 A/B/C + Frozen-C 经济性实验（`G18`–`G20`, `FT-13`–`FT-17`, `FT-19`）**：在隔离命名空间/缓存/预算下完成真实公开新闻留出集对比（失败留在分母、`UNKNOWN ≠ PASS`、计入全成本含人工分钟）；**若完整 OPC (`C`) 无法证明相对 `A`/`B`/`Frozen-C` 的净收益，必须化繁为简而非继续堆模块**。

### 2.5 `M4 → Production` 准入门禁
- [ ] **持续运营与商业闭环（`G21`–`G22`, `FT-18`, `FT-20`, `INIT-01`–`02`, `E2E-01`–`02`, `PROD-01`–`12`）**：后台 `scanProactiveUtcSlot`（保持 `PROPOSAL_CANDIDATE_ONLY`）、`enqueueAttentionItem`、持久 Goal/KPI 闭环、授权生产 `ExternalActionAdapterPort`（配对账与 `MANUAL_REVIEW` 规程）、全部商业数据源版权证据归档（`Q-15`）。
- [ ] **生产安全与容灾硬底线**：全库非 `SUPERUSER`/非 `BYPASSRLS` + 强制 RLS（`G02`/`H14`）、独立跨机单调 `recovery_epoch` 外部锚 + 真实旧站点隔离与 RTO/RPO 实测达标（`Q-08`/`Q-14`）、强沙盒隔离验收（`Q-07`）、独立第三方安全审计通过、以及 Founder 正式上线书面签批。

---

## 3. M0 收口具体检查清单（Concrete M0 Closure Checklist）

### 3.1 Stage 0 治理与审计基线
- [x] `docs/governance/PROJECT_REALITY_REPORT.md`（真实代码/DB/环境现状报告）
- [x] `docs/governance/AGENT_CAPABILITY_UTILIZATION_AUDIT.md` & `docs/architecture/AGENT_CAPABILITY_UTILIZATION_AUDIT.md`（14 项能力深度审计同步镜像）
- [x] `docs/governance/ARCHITECTURE_GAP_REGISTER.md`（15 项代码缺口 + 9 项 v4.0 冲突 + 9 项语义依赖 + 架构变更门禁）
- [x] `docs/governance/FOUNDER_DECISIONS.md`（可执行 Founder 决策请求与安全/阻塞边界）
- [x] `docs/governance/IMPLEMENTATION_EVIDENCE.md`（`EV-01`–`EV-05` 6 级分层证据台账）
- [x] `docs/governance/RELEASE_READINESS.md`（本报告）
- [ ] 完成 `DESIGN_TO_CODE_TRACEABILITY.md` 与 `IMPLEMENTATION_STATUS.md`（由主线协同任务维护，本文件不越权修改）

### 3.2 技术探针与本地环境卫生（可立即推进，非破坏性）
- [ ] 在隔离容器内对 `opc-local/codex:0.172.0-linux-x64` 执行 10 项 `CodingRuntimePort` 生命周期实探并写入证据台账（关闭 `Q-04` 未知项）。
- [ ] 在**全新临时隔离数据库**运行 `OPC-OS-v4.0.0-draft` 13 份候选 SQL（`001–007→013→010→012→008→011→009`）+ 非 superuser RLS 探测，不触碰 `opc_dev`。
- [ ] 修复 `packages/gateway/src/probes/model-probe.ts` 环境变量命名漂移（兼容 `OPC_MODEL_*`）并重跑 `pnpm probe:phase0` 刷新证据报告。
- [ ] 清理宿主机约 30+ 个历史已退出 `opc-local-*` Docker 容器，并评估 `opc_dev` `audit_logs`（`649,011` 行）高频轮询记账降噪方案（不破坏已落账不可变事实）。

### 3.3 Founder / Lead 签批动作
- [ ] Founder 审签 `FOUNDER_DECISIONS.md` 第 1–7 节阻塞项（特别是 `Q-03/04/06/07/10/13/15`、4 个有限配额整数、非 superuser/RLS 路径、`ADR-0001..0044` 与 9 项 `SEM-DEP`）。

---

## 4. 回退规则与退出条件（Rollback Rules & Exit Conditions）

### 4.1 强制回退规则（Rollback Rules）
1. **分支与代码回退**：所有对齐改造必须在独立功能分支（如 `feat/v4-realignment-*`）以小批量模块切片推进并接受 CrossVerify 独立审查；任何引入安全退化或状态机破坏的切片必须整批次 `git revert`，严禁带病合入 `main`。
2. **数据库迁移回退纪律**：对既有数据库仅允许前向增量迁移（`0011_*.sql` 起）；**严禁**篡改已应用迁移文件的 SHA-256，**严禁**删除用户业务事实、`audit_log`、`usage_entry`、`external_effect` 或 `reconciliation` 不可变记录；灾备恢复必须推进独立外部单调 `recovery_epoch`，严禁复活旧站点备份。
3. **能力与演化回退**：任何已提升工具、Skill 或灰度版本出现故障/越权，必须通过 `quarantineOrRevokeCapability` / 灰度回滚原子切换活跃指针（在途 Run 保留 pinned 版本或按 `StopCompany` 围栏），并在重启回填链路中永久阻止已隔离版本复活，同时沿 `asset_lineage_edge` 追踪受污染产物。
4. **紧急熔断**：出现预算失控、外部副作用异常或跨租户疑似越权时，立即触发 `StopCompany`（递增 `stop_epoch`，撤销活跃租约/审批/票据）或 `provider_continuity_plan` `SAFE_STOP`/`READ_ONLY`，所有未知外部状态强制滞留 `UNKNOWN` / `MANUAL_REVIEW` 待人工核实，绝不自动盲重试。

### 4.2 明确退出与简化条件（Exit & Simplification Conditions）
1. **硬安全门禁否决退出**：M0–M4 任一阶段出现无法闭合的 P0 安全门禁（跨租户泄露、权限放大、`UNKNOWN` 双重发单、预算守恒破坏、演化防火墙穿透）时，**立即停止阶段晋升与新功能扩张**，转入止血修复或缩小产品范围。
2. **经济性不达标简化退出（`modules/32_MVP.md`）**：M3 受控 A/B/C + Frozen-C 实验若证明完整 OPC（C）在全成本（含模型、RAG、MCP、R&D、评估、运维与人工分钟）与质量上无法优于单 Agent（A）或固定多 Agent（B），**立即停止堆叠复杂自治模块并执行架构简化**。
3. **外部合规/供应商前提失效退出**：若无法获得合法商业数据源授权（`Q-15`）或无法证明隔离边界（`Q-07`），项目须严格限定在受控内部/离线验证范围，拒绝进入真实外部商业发布。
