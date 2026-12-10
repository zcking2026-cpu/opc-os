# OPC OS Founder 决策请求清单（Founder Decisions Request Checklist — Wave 1 Signed: 11/51）

> ### 版本一致性与验证边界元数据（Wave 1 Founder Sign-Off Mirror — 6-Field Consistency Header）
> - **Audit Baseline SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (`feat/v4-realignment-stage0-m0`; Wave 1 Final Decision Readiness commit, 5 docs; 零代码/测试/迁移修改；历史前序基线：`ed51f73`、`e5c6d27`、Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`、Batch 5.4 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`、Batch 5.3.1 `ce8aee2`)
> - **Last Verified Remote CI SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (GitHub Actions Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984), `app_id: 15368`, `2026-12-10T08:05:22Z–08:13:26Z`, **9/9 Checks `completed/success`**; `.github/workflows/ai-ux-live.yml` zero auto-trigger; 历史前序 CI：`ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) `2026-12-10T04:38:27Z–04:46:26Z` 9/9 PASS、`e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) `2026-12-10T02:16:54Z–02:27:04Z` 9/9 PASS、Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) `2026-12-09T16:22:22Z–16:30:19Z` 9/9 PASS、Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) 9/9 PASS、Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 PASS)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE` (`REAL_PRODUCTION_BUSINESS = 0`)
> - **Verification Time:** `2026-12-10T08:31Z`（Wave 1 Founder 签批镜像记录：`zcking2026-cpu` 于 `2026-12-10T08:31Z` / `16:31+08:00` 通过显式书面指令 `"没问题"` → `"按A来"` 签批 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) 全部 17 张卡 / 11 项 Wave 1 账本条目；远端 CI Run `#48501338984` `2026-12-10T08:05:22Z–08:13:26Z`；远端分支保护 `2026-12-10T07:25Z` 认证 `list_branches` 证实 `4/4` 分支 `protected: false`，延续 `2026-12-09T17:31:23Z` 完整 6 端点实查）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 PG `16.16` 容器；非生产库；`opc_dev` 只读复核仍为 `0/129` RLS）
> - **Current Status:** `M0 NOT_CLOSED / DO NOT ENTER M1` | `NOT PRODUCTION-READY` | Founder 签批率 **`21.6%`（`11/51` — Wave 1 `11/11` COMPLETE，`zcking2026-cpu` `2026-12-10`；Wave 2 `0/12` NOW OPEN；Wave 3 `0/7` & M1+ `0/21` OPEN；`M1-G01` 仍 `BLOCKED` 待 Wave 2 `SEM-DEP-09`）** | 远端 Branch Protection `NOT_ACTIVE`（`2026-12-10T07:25Z` 确认 `4/4` 分支 `protected: false`；`2026-12-09T17:31:23Z` 捕获 `rulesets: []` & `rules/branches/*: []`）

> **权威性与冻结边界声明（Honesty & Non-Authority Rule）**
> 1. `OPC-OS-v4.0.0-draft` 当前仍为未签批的 **`draft/candidate`** 基线，[M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md)（延续 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) 基线）与 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) 明确裁定为 **`M0 NOT_CLOSED / DO NOT ENTER M1`**。**未经 Founder 书面裁决，任何工程代理不得私自宣告基线冻结或 M0 完成、不得自行拍板业务/配额/法务参数、不得放宽安全边界或启动真实商业外发**。
> 2. Batches 1–5.4.1 已在功能分支 `feat/v4-realignment-stage0-m0` 完成全部安全可逆的 P0/P1 工程止血并推送至远端，于代码基线提交 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` 取得远端 GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151)（`run_number: 8`, `app_id: 15368`, `2026-12-09T16:22:22Z–16:30:19Z`, 9/9 PASS），并在 Wave 1 文档基线提交 `d029372f9ed57425c5edf93f66e7b96f554adaa0` 续获**最新远端 GitHub Actions Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984)（`app_id: 15368`, `2026-12-10T08:05:22Z–08:13:26Z`, 9/9 Checks `completed/success`，`.github/workflows/ai-ux-live.yml` 零自动触发；历史前序 Run `#48473467905` / `#48455195079` / `#48289696645` 均为 9/9 PASS）**，实证涵盖 Batch 5.4.1 全部安全加固：`DENY` 审计 Tests A–H `8/8 + 8/8`（含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H）、Kernel `readEvents()` 与引号/转义感知多值头脱敏 `5/5`、`403/404` 预言机收口、媒体票据双 Token/非活跃公司实时撤销、44-API 诚实复评 `13/28/0/3`（完整收敛计划见 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)）、暂存 `0011` `pg_temp` 与原子单 `DO` 回滚/Test 11 `F-002` 前向非属主 DBA 与 `NOBYPASSRLS` 属主门禁（专属 PG16 容器 `11/11` + 隔离临时库原型 `1/1` = **`12/12 PASS`**，Founder 决策包见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)），本地 `pnpm test:unit` `37/37 文件 487/487 PASS`，全仓追踪 **`108` 套**自动化测试/规格文件与 **`61/61`** 集成文件全部接入 CI（含已落地远端的 21 文件 shard 1），权威逐套件实跑详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`（零触碰 `opc_dev`、零修改活跃 `migrations/0000..0010`、零启用未授权外发）。Batch 5.4.2 仅同步治理基线文档与 Founder 决策包交叉链接（零代码/测试/迁移改动）。**截至 `2026-12-10T08:31Z`，Founder（`zcking2026-cpu`）已正式签批 Wave 1 全部 `11` 项账本条目（`Q-13`、`Q-03`、`ADR-CORE` [7 项核心 ADR 经 `WAVE1 §3.1 Consolidated Assent` 签批]、`SEM-DEP-01..08`，授权镜像入账依据见 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §3），本清单第 1–7 节 `51` 项签批率为 `21.6%`（`11/51` 已签、`40/51` 仍未签）；Wave 2 签批已解锁，但 `M1-G01`（仍待 Wave 2 `SEM-DEP-09`）、Wave 2/3 其余必签项、仓库分支保护与签后准入工程项全部未闭环，M0 严格维持 `NOT_CLOSED / DO NOT ENTER M1`（完整 51 项 4 桶 / 5 分类 × 9 字段无环波次执行计划见 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)，摘要见第 9 节）**。

---

## 1. 核心未决问题裁决（`Q-01`–`Q-16` & `Q-L01`–`Q-L06`）

### 1.1 核心未决问题（`Q-01`–`Q-16` ↔ `GAP-01`–`GAP-16`，来源 `architecture/OPEN_QUESTIONS.md`）

| 勾选 | ID（优先级） | 阻塞门禁 | 待裁决问题 | 当前仓库 / 探针现状（Batch 5.4.2 同步） | 需 Founder 明确的裁决项 |
|---|---|---|---|---|---|
| [ ] | **`Q-01`** (P0) | 持续 | 早期原始对话转录缺失 | 仅保留归档摘要，无法逐字恢复早期 WGT/图表。 | 确认是否能导出原始记录；若否，正式批准“永久标注历史覆盖不全、不回溯伪造”。 |
| [ ] | **`Q-02`** (P1) | 冻结前 | 原始 `WGT-001`–`012` 语义表缺失 | `WGT-R-001`–`012` 为重建别名。 | 提供原始表或书面确认以 `WGT-R-*` 别名进入正式需求基线。 |
| [x] | **`Q-03`** (P0) | **M0** | 消息/操作数冲突（12/17 vs 11/16） | 当前枚举为 **11 条任务消息 / 16 条 Harness 操作**（`CONF-V4-06` 已登记）。 | **已由 Founder 批准 Option A（`zcking2026-cpu`, `2026-12-10`）：** 正式冻结在 `11 / 16`，关闭 `CONF-V4-06`，禁止虚构未核验的第 12/17 项（镜像自 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.2）。 |
| [ ] | **`Q-04`** (P0) | **M0** | 真实 Codex 生命周期能力未探明 | **Batch 1 & Batch 4 已完成离线只读探测（`EV-06`, `EV-09`）**：通过 `--network=none --read-only` 证实 `opc-local/codex:0.172.0-linux-x64` 健康（`codex-cli 0.172.0`），并盘点 `exec`/`review`/`resume`/`fork`/`mcp`/`doctor`/`sandbox`/`apply` 及非交互参数（`--model`, `--sandbox`, `--cd`, `--worktree`, `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, `--output-schema`, `--json`, `-o`）及只读 rootfs 优雅降级；**活体生命周期单元（`start`..`cleanup`）仍严格保持 `unknown`**（阻塞 `FD-04`/`G03`）。 | 授权在 M0 隔离容器中对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期实测（含预算上限与凭据策略），并确认不支持操作（如 `checkpoint`/`resume`）的降级策略。 |
| [ ] | **`Q-05`** (P0) | **M1** | Commit 与 Stop 之间线性化窗口 | 内核 `company_guard` 串行 + `HANDOFF_MARKED → UNKNOWN` + **Batch 2 `ReconcileFact` HTTP/CLI 运维入口** + **Batch 4 `FT-03`–`FT-07`（PASS）** + **Batch 5.4/5.4.1 `ReconcileAction` 跨租户 `404` 齐平与 `DENY` 审计（Tests A–H，`8/8 + 8/8`）**均已验证；生产外发适配器仍按 §7 保持阻断。 | 确认单派发器串行化 + `UNKNOWN` 人工/自动对账策略满足 M1 风险容忍度。 |
| [ ] | **`Q-06`** (P0) | **M0 / M1** | 外部计费超支与硬预算上限 | 本地账本支持 `net_overspend` 诚实记账与冻结（`FT-01` PASS）；**Batch 5.3.1–5.4.1（`EV-15`, 历史代码基线 Run `#48348169151` `0c34c9f` 9/9 PASS 及历史 Run `#48289696645` 9/9 PASS；当前最新远端 CI 见页眉 Run `#48501338984`）验证 Provider RPM/TPM 滚动窗口锁后时钟与原子预留守恒（`m1-budget-and-quota.test.ts` 9/9 PASS），零配额超发**；Magpie 探针每次请求基线 ~`5.4k` `prompt_tokens`（`EV-03`/`EV-06`）。 | 设定供应商计费对账周期、风险缓冲比例（Risk Buffer）与硬止损熔断阈值。 |
| [ ] | **`Q-07`** (P0) | **M0** | 沙盒与非信任代码强隔离威胁模型 | `DockerSandboxRunner` 6/6 检查通过（含历史代码基线 Run `#48348169151` `docker-sandbox` PASS 及历史 Run `#48289696645` PASS；当前最新远端 CI 见页眉 Run `#48501338984`）；Batch 2 已收紧 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode = 'none'` 并补齐 `ExternalMcpManager` 23 项 `STDIO_INHERITED_ENV_ALLOWLIST` 与单租户 raw stdio opt-in；Batch 5.4/5.4.1 完成 `API-01..04` 安全收口（`DENY` Tests A–H `8/8 + 8/8`、Kernel `readEvents()` 与引号/转义感知脱敏 `5/5`、`403/404` 预言机收口、媒体票据撤销）与暂存 `0011` `pg_temp` 防提权及回滚属主/Test 11 `F-002` 前向门禁演练（`11/11 + 1/1 = 12/12 PASS`，`EV-17`）；但默认 Docker 仍**未被证明**构成防逃逸强隔离，且尚无签署版 `THREAT_MODEL.md`。 | 明确非信任代码边界（是否接受本地开发阶段用硬化 Docker `--network=none`，生产强制 microVM/gVisor/Firecracker？）并签署正式 `THREAT_MODEL.md`。 |
| [ ] | **`Q-08`** (P1) | **M4 前** | 部署规模与 SLO / RTO / RPO 目标 | 零实测生产吞吐/延迟/跨机恢复窗口指标。 | 设定 M4 目标负载、可用性 SLO、最大可接受 RPO 与 RTO。 |
| [ ] | **`Q-09`** (P1) | **M3** | 中文与跨模态混合检索净收益 | Batch 3 & Batch 5 已落地可选 `HttpEmbeddingProvider`（64 维 `strict`/`truncate_l2`/`folded_l2`、响应字节与维度上限、fail-closed）+ 全入口接线统一 + 外调前 `preflightAuthorizeAndCheckReceipt` 鉴权守卫（`EV-08`, `EV-11`）；默认仍需 opt-in 配置外部神经向量供应商，且无中文标注评测集。 | 批准真实神经 Embedding 供应商与预算，并确认 M3 留出中文检索评测集与消融门槛。 |
| [ ] | **`Q-10`** (P0) | **M0** | 评估偏差、样本量与独立留出集 | 样本量、抽检率、非劣效边界尚未预注册（阻塞 `FG-27` / `PK03` 评估基线收口）。 | 批准独立留出领域、预注册样本量、质量非劣效阈值与独立审阅人规则。 |
| [ ] | **`Q-11`** (P1) | 数据入库前 | 知识删除与保留 SLA 语义 | 已有双相源撤销与交付脱敏，但跨备份/缓存删除 SLA 未定。 | 明确撤销传播 SLA、法定审计保留例外及备份失效规则。 |
| [ ] | **`Q-12`** (P1) | **M4** | 真实市场需求与因果价值验证 | 零真实商业实验与留存数据（`REAL_PRODUCTION_BUSINESS = 0`）。 | 批准 M4 有界真实商业试点范围与全成本/净贡献核算口径。 |
| [x] | **`Q-13`** (P0) | **M0** | 单一工作流状态权威（PG vs Temporal） | 现有代码已完整采用 **PostgreSQL 单一状态权威**（对齐 `ADR-0011`/`ADR-0016` 提案），且 Batch 4 `G01` 13-SQL 探针（`EV-09`）、远端 CI Run `#48501338984`（`d029372`, 9/9 PASS；历史 `#48473467905`、`#48455195079`、`#48348169151` 9/9 PASS，全 CI `61/61` 集成文件）与 129 表 `0011` RLS 暂存演练（**`11/11 + 1/1 = 12/12 PASS`**）全部基于 PG16 验证通过。 | **已由 Founder 批准 Option A（`zcking2026-cpu`, `2026-12-10`）：** 正式确认 **PostgreSQL 为 M1–M4 唯一工作流状态权威**（不引入 Temporal 双状态源；镜像自 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1）。 |
| [ ] | **`Q-14`** (P0) | **Prod 前** | 双活容灾与旧站点复活防回退 | 已实现单机文件 `FileExternalEpochAnchor` + DR 演练 API；**Batch 5.4（`EV-16`）在一次性 PG16 容器验证了含 `0011` RLS 的非特权 `opc_recovery` 演练与持久 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` 属主交接**，但仍无跨机独立外部锚与生产演练。 | 确认生产级外部单调 `recovery_epoch` 存储方案与旧站点凭据/网络隔离流程。 |
| [ ] | **`Q-15`** (P0) | 真实抓取前 | 数据版权与平台商用许可 | 公开可见 ≠ 允许商用再利用/再分发/跨境传输；当前 **0 份**已核验版权白名单。 | 提供首批 MVP 公开新闻数据源白名单及经核验的条款/授权证据（**缺此严禁真实爬取**）。 |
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

## 2. 9 项历史语义依赖签批（`DEPENDENCY_REVIEW.md` — Founder 最终签批权威，含条件书面委派规则）

> **唯一权威签批规则（Canonical Signing Authority Rule for `SEM-DEP-01`–`SEM-DEP-09`）：**
> 面向 M0→M1 准入，`SEM-DEP-01`–`SEM-DEP-09` 的最终批准权威归属 **Founder**。**默认由 Founder 直接在本节逐项签批 `SEM-DEP-01`–`SEM-DEP-09`**；**仅当** Founder 在本节下方书面记录明确委派（具名指定受委派的 **M0 Lead**，并写明委派日期与委派范围）时，该 **M0 Lead** 方可代签 `SEM-DEP-01`–`SEM-DEP-09`。**未经 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效（NOT valid for M0→M1 admission）。**
> - **Founder 书面委派记录（可选；默认留空，即由 Founder 直接签批）：** 受委派 M0 Lead 姓名：`____` | 委派范围：`____` | 委派日期：`____` | Founder 签字：`____`

请 **Founder**（或仅在上方获 Founder 书面具名委派的 **M0 Lead**）审阅并签批下表 9 项“前驱切片/端口/原型 vs 后继集成验证”拆分裁决（Batches 1–5.4.1 已补齐 `SEM-DEP-04/05/06/08/09` 的本地 PG16 129 表 RLS 暂存演练 **`11/11`（专属 PG16 容器）+ `1/1`（`withIsolatedTestDb` 隔离临时库）= `12/12 PASS`**、租户网关、`ReconcileFact`、`API-01..04` **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**、`DENY` Tests A–H `8/8 + 8/8` 与 `FT-01`–`FT-09` 证据，详见 [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md) 第三部分与 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）：

| 勾选 | ID | 依赖边 | 拆分类型 | 前驱交付边界（M0/M1） | 后继集成门禁 |
|---|---|---|---|---|---|
| [x] | `SEM-DEP-01` | `SCH-001 → TASK-003` | Slice | PK05 持久化事件/等待/唤醒/CAS（Batch 5.4 已补齐 `WakeStep` `READ_ONLY`/`SAFE_STOP` 连续性冻结守卫）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK08 Harness 消费 + PK09 `G12` |
| [x] | `SEM-DEP-02` | `SCH-004 → TASK-003` | Slice | PK05 Claim/租约/Fencing 模型（Batch 5 已强化双实例 `pre_claim_setup` 恢复与租约围栏续约）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK08 过期拒绝 + PK09 `G05`/`G08` |
| [x] | `SEM-DEP-03` | `SCH-005 → TASK-001` | Slice | PK06 单公司根任务/资金线/原子预占（Batch 5.3.1 根治 Provider RPM/TPM 滚动窗口守恒）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK10 跨组织回流链 + `G17` |
| [x] | `SEM-DEP-04` | `MCP-004 → TASK-003` | Port | PK07 网关消费内核状态与权限端口（Batches 1–2 & 5 已强化租户、2PC 配置持久化与实时 DB Manifest/授权守卫）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK08 真实消费 + PK09 `G09`–`G11` |
| [x] | `SEM-DEP-05` | `GOV-004 → TASK-003` | Port | PK07 动作资格与独立对账（Batch 2 暴露 `ReconcileFact` HTTP/CLI；Batch 5.4 补齐跨租户 `404` 齐平与 `DENY` 审计）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK08 联合执行 + PK09 `G09`–`G11` |
| [x] | `SEM-DEP-06` | `REV-004 → GOV-004` | Prototype | PK01 隔离状态/DDL/守卫原型（Batch 4 完成 13-SQL 探针 + `FT-01`–`FT-09`；Batch 5/5.4 完成 129 表暂存演练）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK07 实现 + PK09 故障注入 |
| [x] | `SEM-DEP-07` | `REV-004 → REV-001` | Prototype | PK01 联合状态模型与夹具 — **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK08 挂接 + PK09 联合验收 |
| [x] | `SEM-DEP-08` | `REV-005 → GOV-002` | Prototype | PK02 最小替身身份/隔离夹具（Batch 4 过 6 表 RLS 原型 `1/1` + Batch 5.4.1 过 129 表非特权强制 RLS 演练 `11/11`，合计 `12/12 PASS`；零宣称真实授权/实库 RLS）— **Founder 直签批准 Option A（`zcking2026-cpu`, `2026-12-10`）** | PK04 真实授权 + PK09 负例 |
| [ ] | `SEM-DEP-09` | `REV-005 → ENG-002` | Prototype | PK02 独立隔离与威胁模型验证（129 表 RLS 演练与 Docker 6/6 已过，待 Wave 2 `Q-07` `THREAT_MODEL.md` 与实库切库） | PK04 租户隔离 `G02`/`G04` + PK09 回归 |

---

## 3. 43 份拟议 ADR 审签与缺失 `ADR-0044` 补立

> **现状事实**：`OPC-OS-v4.0.0-draft/architecture/adr/` 共含 **43 份拟议 ADR（`ADR-0001`–`ADR-0043`）**；截至 `2026-12-10`，Founder（`zcking2026-cpu`）已通过 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §3.1 `Optional Consolidated 7-ADR Assent` 正式签批 **7/43 份核心 ADR**（完整控制条款见 [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.1–§3.7，前置 `Q-13` 与 `Q-03` Option A 均已直接批准），**其余 36/43 份仍未签批**（外部只读归档原始状态为 29 份 `Proposed` + 7 份中文 `候选/待批准`），且 v4.0 新增的 44 入口 `API_AUTHORIZATION_CONTRACT` / `API_AUTHORIZATION_MATRIX.yaml` 对应的 **`ADR-0044`** 仍缺失/未签（Wave 2）。

- [x] **优先审签 M0/M1 决定性 ADR 组（`ADR-CORE` — 已由 Founder `zcking2026-cpu` 于 `2026-12-10` 经 `WAVE1 §3.1 Consolidated Assent` 按 [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) §3.1–§3.7 7 项独立控制条款全量签批，零修改/零搁置）**：
  - `ADR-0011`（**`Approved-as-Amended`** — PG M1–M4 唯一工作流状态权威 + 延后 Temporal + 追认 TS/Fastify/React-Vite 与 129 表 PG16 基线） / `ADR-0016`（**`Approved`** — PG16 单一状态权威与 `company_guard` 写串行化）
  - `ADR-0012`（**`Approved-with-Conditions`** — M0/M1 硬化隔离与独立 `recovery_epoch` 容灾，保留 `Q-07`、§6 RLS/`GAP-RLS-03`、生产前 `Q-14` 跨机锚与多节点演练门禁）
  - `ADR-0031`（**`Approved`** — Agent 编制/并发请求/持久排队四维配额 fail-closed，零硬编码 `5/3`） / `ADR-0032`（**`Approved`** — `CONCURRENCY`/`RPM`/`TPM` 多维联合准入与锁后时钟滚动窗守恒）
  - `ADR-0035`（**`Approved-as-Amended`** — 类型化 Harness 安全不变量、具名 `quota-queue.ts`/`actions.ts` 三阶段尝试处理器与 4 决策类型 M1 切片）
  - `ADR-0043`（**`Approved-as-Amended`** — `ArtifactVersion` 不可变哈希、`VerifyStep` SoD 及 Task Completion 与 Business Settlement 严格分离，外部必达副作用核对延后至 §7 启用前与 `Q-05` 同步闭环）
- [ ] **批量审签或修订其余 `ADR-0001`–`ADR-0043`**：明确每份为 `Approved` / `Amended` / `Deferred(M2+)`。
- [ ] **补立并签批 `ADR-0044`（v4.0 公共 API 逐入口服务端授权与路由映射）**：Batch 5.4/5.4.1 44×11 实码审计为 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（逐项缺口收敛计划与分阶段落盘路线见 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)；Batch 5.4.1 诚实将 `CreateTask` `#1` 因不可变迁移全局主键 `409 CONFLICT_CAS` 残余 [`tasks.ts:1712,1725`] 由 Batch 5.4 历史 `14/27/0/3` 下调至 `PARTIAL`；保留 `#36 TransitionManifest` 全 6 路由与 `#37 TransitionIdentity` 闭环，`batch5-api-auth-matrix.test.ts` **12/12 PASS**，并完成单源 `executeWithDeniedAudit` + **Batch 5.4.1 `DENY` 审计 Tests A–H `8/8 + 8/8` [含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H]**、**Kernel `readEvents()` 与引号/转义感知多值头脱敏 `5/5`**、**`403/404` 预言机全路径收口**、**媒体流 `?ticket=` 双 Token/非活跃公司实时撤销**、`WakeStep` `READ_ONLY` 冻结与 17 个顶层 + 2 个嵌套 `.strict()` Schema 加固（共 19 处 `.strict()` 调用：`routes.ts` 6 顶层 + 1 嵌套 `CREATE_TASK_STEP_SCHEMA`，`TRANSITION_TASK_BODY_SCHEMA` 保持默认 strip + `org-routes.ts` 11 顶层 + 1 嵌套 `dependencies` 子项））；请裁决 44 入口 `API_AUTHORIZATION_MATRIX.yaml` 的 `actor_class`/`permission` 名称，并明确现有 `/api/*` REST 路由是**增量映射对齐**（推荐，保护现有 Console 与全仓 **`108` 个追踪自动化测试/规格文件** [`105` `.test.ts` + `3` `.spec.ts`，**`61/61`** 集成文件全部接入 CI 并经 Run `#48348169151` 远端实证 PASS]）还是新增 v4.0 OpenAPI 兼容层，以及 3 项未建入口（**`CreateSession`**、**`TransitionSession`**、**`CloseEnvelope`**）的实施范围。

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

- **当前事实与 Batch 4–5.4.2 决策包 / 实证（`EV-09`, `EV-10`, `EV-11`, `EV-16`, `EV-17`；完整方案对比、切库清单与风险签收包见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)）**：
  1. `opc_dev` 仍仅有超级用户 `opc`（`rolsuper=t, rolbypassrls=t`），活跃 `migrations/0000–0010` 下 129/129 张表 `relrowsecurity = f`（0 条 `pg_policies`），`packages/kernel/src/db/client.ts` 未设置 `SET LOCAL app.company_id`。
  2. **Batch 4A `G01` v4.0.0 13-SQL 临时库探针实证（`EV-09`）**：全部 13 份候选脚本在 PG16 临时库 13/13 PASS，生成 **`97`** 张基表（**`97/97` RLS 启用**、`97` 条 Policy、`104` 个 Trigger）；精确比对发现与现有仓库 `0000–0010`（129 表）存在 **`69` 张共享表 / `28` 张仅 v4.0 表 / `60` 张仅仓库 M5–M7 与 Founder-Desk 表**。这以硬数据证明：**绝不可在现有库重放 v4.0 独立脚本（会直接丢失 60 张既有表），强烈支持下面的方案 A**！
  3. **Batch 5B / Batch 5.4 / Batch 5.4.1 129 表候选迁移、代码入口盘点与一次性 PG16 全矩阵演练实证（`EV-11`, `EV-16`, `EV-17`）**：
     - [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) 已完成全部 **129 表 / 499 FK / 4 个数据库入口实查：`105` 处 `*.query`（`d0cd59c` 历史基线 `103` 处 + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；其中 `apps/server/src/background-runtime.ts` 共 `67` 处，含 63 处单行 `this.#pool.query` + 4 处多行 `this.#pool\n.query`：`:5193`, `:6014`, `:8819` [写 `UPDATE opc.media_storage_reservation`], `:9786`）+ `35` 处 `withTransaction` + `1` 处关键原始 `pool.connect()` + 手动 `BEGIN` 调用点 `packages/evolution/src/evolution-pipeline.ts:3866-3946`（`verifyPromotedToolHeadBeforeSandboxRun`，`pool.connect()` 位于 `:3877`）**、`hydratePromotedToolsFromDb` `runtimePool` 分离、公平调度按公司分扇出、`#recoverExpiredSetupClaims` 发现权衡、10 个 UUID-only `opc.runtime_list_*` 发现函数、精确 GUC 名称 `app.company_id`、`opc_recovery` 只读序列与维护库 `postgres` `CONNECT` 授权、老库属主交接（§3.2-E）与回滚前属主复权（§6.3 Step 3），以及切库前须同步闭合的 **`GAP-RLS-03`**（`packages/operations/src/replay-and-recovery.ts` 恢复目标空库校验与回放后 `opc.capability_eval_order_seq` 序列同步）；
     - `docs/migrations/0011_rls_candidate/` 已暂存 Batch 5.4.1 加固版 `0011_rls_non_superuser_candidate.sql`（含 `GAP-RLS-01` 全 12 函数 `SET search_path = pg_catalog, pg_temp` + `REVOKE TEMP`、`GAP-RLS-07b` `resolve_bearer_token_rls` `agent_lifecycle = 'ACTIVE'` 纵深防御、`F-006` 属主级 `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;`、Test 11 `F-002` 前向非属主 DBA 与 `NOBYPASSRLS` 属主守卫及收紧的 §8 `rolinherit = false` + count=2 角色门禁）及对称回滚脚本 `0011_rls_non_superuser_rollback.sql`（含原子单 `DO` 回滚、`GAP-RLS-02` 回滚前属主一致性守卫与 Section 6 `pg_default_acl` 零残留自校验）；
     - `tests/integration/batch5-rls-migration-readiness.test.ts`（**11/11 PASS**，运行于测试专属一次性 PG16 Docker 容器）+ `tests/integration/m0-rls-isolation-prototype.test.ts`（**1/1 PASS**，运行于 `withIsolatedTestDb` 隔离临时库并在 `finally` 清理临时角色；两者均零触碰 `opc_dev` 与活跃 `migrations/0000..0010`）= **12/12 PASS**，实证 129/129 全表双租户隔离、10/10 发现函数、`GAP-RLS-01` `pg_temp` 防提权、`GAP-RLS-02` 回滚属主与默认 ACL 门禁、`GAP-RLS-06` `opc_recovery` 调用全部 11 个 `SECURITY DEFINER` 函数返回 `42501`、`GAP-RLS-07b` 非 `ACTIVE` 拒绝、Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主拒绝、含 `0011` 的非特权 `opc_recovery` DR 演练、持久 `restoreFromBackupBundle` + `opc_recovery → opc_migrator` 交接、§6.3 Step 3 非特权前属主复权、以及 `F-006` 默认函数 ACL 生效与回滚对称恢复。
- **请 Founder 拍板实施路径**：
  - [ ] **方案 A（强烈推荐 — M1 加固阶段前向增量一步到位）**：基于现有 `0000–0010`（保留全部 60 张 M5–M7/Founder-Desk 表）通过前向增量迁移 `0011_*` 创建非 `SUPERUSER`/非 `BYPASSRLS` 应用角色 `opc_app`（普通业务读写）与 `opc_runtime`（后台调度，按公司循环设置 `SET LOCAL app.company_id`），在 `withTransaction` 强制绑定租户 GUC，对多租户表启用 `ENABLE + FORCE ROW LEVEL SECURITY` 并补齐 `G02`/`H14` 全表负例测试。
  - [ ] **方案 B（分两步 — 仅限本地单租户研发过渡）**：M1 立即剥离应用连接的 `rolsuper`/`rolbypassrls` 权限（保留 `opc` 仅用于迁移）并接入 `SET LOCAL app.company_id`，严格禁止对外开放多租户；M2/Prod 门禁前完成 129 表全量 RLS 策略与 `G02`/`H14` 验证。
- **M0→M1 准入门禁（`M1-G04`）与分阶段切库约束（统一口径，零越权代签）**：
  - **§6 未签批前（方案 A/B 均未选择）**：`M1-G04` 严格保持 **`BLOCKED`**，严禁宣告 M0 关门、严禁准入 M1，且严禁对 `opc_dev`/生产库执行 `0011` 切换；
  - **若 Founder 签批方案 A（推荐）**：签批 §6 并满足其余 M0 硬门禁后可解锁 M0→M1 准入，且**实库 `0011_rls_non_superuser.sql` 切库（`opc_app`/`opc_runtime`/`opc_migrator`/`opc_recovery` 含 `rolinherit = false`、精确 GUC `app.company_id`、4 入口 `105`（`d0cd59c` 历史基线 `103` + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`）/`35`/`1` 调用点重构、129/129 表 `ENABLE + FORCE RLS` 与全仓 PG16 CI 回归）须在 M1 加固阶段作为 M1 退出 / M2 准入强制硬门禁完成**；
  - **若 Founder 签批方案 B（单租户研发过渡）**：须书面接受单租户研发过渡风险，签批 §6 并满足其余 M0 硬门禁后可解锁 M0→M1 准入；M1 须立即剥离应用 `rolsuper`/`rolbypassrls` 并接入 `SET LOCAL app.company_id`（严禁多租户），**129 表全量 `0011` RLS 切库与 `G02`/`H14` 验收须在 M2 / 生产准入前强制完成**。

---

## 7. 生产级外部 `actionAdapter`、Egress 授权与 AI 运行时裁决

- [ ] **生产 `ExternalActionAdapterPort` 范围与外发授权**：
  - Batch 2 已上线运维对账入口（`GET /api/actions/reconcilable`、`POST /api/actions/attempts/:dispatchAttemptId/reconcile` 与 `opc action list-reconcilable`/`reconcile`），Batch 5.4 已完成跨租户 `404` 齐平与 `DENY` 审计加固；生产 `apps/server/src/index.ts` 仍故意保持未注入 `actionAdapter`（所有外发 `prepare_action` 被 `blockUnconfiguredOutboundDispatch: true` 安全拦截）。
  - 请裁决：M1–M3 阶段是否**继续保持外发默认阻断**（推荐；或仅对白名单只读 HTTP/Webhook / 指定单一低风险渠道开放受限适配器）？若开放，请逐项签署允许的目标域名/渠道、幂等键要求、对账查询能力，以及非幂等不可查询动作超时转 `MANUAL_REVIEW`（严禁自动重发）的运维规程。
- [ ] **沙盒 Egress 策略**：
  - Batch 2 已将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为仅 `'none'`（彻底移除误导性 `'restricted'`），并为 `ExternalMcpManager` 补齐 23 项 env 白名单与单租户 raw stdio opt-in。请确认全量维持 `--network=none`，或是否需要为特定受控工具设计独立域名白名单代理（需配套 `Q-07` 威胁模型与负例测试）。
- [ ] **Codex 编码运行时与神经 Embedding 选型**：
  - 确认授权对本地 `opc-local/codex:0.172.0-linux-x64` 执行活体生命周期验证与受控接入（绑定 Magpie 或指定官方 API 密钥及独立预算上限，关联 `Q-04`）。
  - Batch 3 & Batch 5 已备好带响应字节/维度上限的可选 `HttpEmbeddingProvider` 适配器（支持 64 维 `strict`/`truncate_l2`/`folded_l2`）与外调前鉴权守卫；请选定生产神经 Embedding 供应商/模型（或本地向量服务）及计费口径（关联 `Q-09`）。

---

## 8. 阻塞边界清晰划分（BLOCKED vs. 安全可逆工程切片执行进度）

### 8.1 强阻塞区（BLOCKED — 未获 Founder 书面签批严禁执行）
1. **宣告 M0 完成、宣告准入 M1、宣告 `OPC-OS-v4.0.0-draft` 冻结或代签任何未获 Founder 书面授权的 ADR / `SEM-DEP` 条款**（除 Founder `zcking2026-cpu` 已于 `2026-12-10` 书面签批的 Wave 1 7 项核心 ADR 与 `SEM-DEP-01..08` 外，其余 `36/43` 份 ADR、`ADR-0044`、`SEM-DEP-09` 及全部 Wave 2–4 / M1+ 条款仍严格禁止代签；`SEM-DEP-09` 依 §2 唯一签批规则默认由 Founder 直接签批，未经 Founder 在 §2 书面具名委派[含日期与范围]的 M0 Lead 签字对 M0→M1 准入无效）；
2. **自行设定默认租户配额值**（`max_agents`/`max_requests`/`max_queued`/`max_wait_ms`）或绕过 fail-closed；
3. **对 `opc_dev`/生产库执行非特权角色 + RLS 正式切换（§6 方案 A/B 未签批前）或修改已应用的 `migrations/0000..0010`**；
4. **接入任何真实生产外部副作用渠道（`ExternalActionAdapterPort`）、开启沙盒非 `'none'` 外网 Egress 或运行未授权活体 Codex 代码修改**；
5. **对未经版权核验（`Q-15`）的真实外部网站执行商业抓取、发布或真实客户经营（M4/Prod）**；
6. **自动启用 M5–M15（`LP05`–`LP15`）长期工作包或放开自修改生产自动发布**；
7. **对现有 `opc_dev` 数据库做破坏性重建或重放 v4.0 13 份独立候选脚本**。

### 8.2 安全可逆工程切片（SAFE & REVERSIBLE — Batches 1–5.4.1 工程推进记录，不替代 Founder 签批）
以下安全可逆工程切片均已在功能分支 `feat/v4-realignment-stage0-m0` 完成代码与测试交付（详细实测命令、远端 Run ID 与局限边界见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-06`–`EV-17`；**以下仅记录工程交付状态，绝不代表任何 Founder 决策已被签批**）：
- **已完成工程切片 · Batch 1 (`d1de30e`, `EV-06`)**：M0 `model-probe.ts`（`OPC_MODEL_*` 优先 + `OPC_PROBE_ALLOW_LIVE_MODEL=1`）& `coding-cli-probe.ts`（离线 Docker Codex 健康探测 + 刷新 `phase-0-probe-report.md`）；L5/L6 上下文分层（排除于 schema v1 checkpoint）+ DB 核验 `#resolveAuthorizedParentTaskId`；每次工具调用实时重查 DB Manifest/主体/租约/守卫/Run/授权。
- **已完成工程切片 · Batch 2 (`b886df6`, `EV-07`)**：租户隔离 `ManagedMcpGateway`（`#companyTools`/`forCompany`/`networkMode='none'`）与 `ExternalMcpManager`（`companyId`/每公司 `profileDir`/23 项 env 白名单/`bindingToken`/单租户 raw stdio opt-in）；权威 DB 能力头启动回填/对账（`reconcileCapabilityHeadToGateway`/`hydratePromotedToolsFromDb`/`beforeSandboxRun` `FOR SHARE`）；从 MCP 目录剔除 `Skill`；Kernel `CREATED` 拦截 + 回滚后持久 `DENY` 审计；HR Blocker #7 `opc.asset_lineage_edge` 实查；`ReconcileFact` HTTP & CLI 入口。
- **已完成工程切片 · Batch 3 (`7bfcffc`, `EV-08`)**：可选 `HttpEmbeddingProvider` + 全入口向量接线对齐 + `CommandBus.preflightAuthorizeAndCheckReceipt` 外调前鉴权/幂等/连续性守卫；双通道非阻塞并发 `background-runtime.ts`（`tickHousekeeping` / `tickSteps`）+ 独立异常隔离 + 无上限 `bigint` 防饥饿老化；`@opc/org` Mailbox/Handoff TTL 清理；`@opc/operations` 轮转主动 UTC 扫描（`PROPOSAL_CANDIDATE_ONLY`）与去重 `P1`/`P2` 注意力收件箱；M7 `telemetryOnly: true` 灰度遥测写回；L5 活跃 `Skill` 三态作用域加载；完整 `CognitiveStrategyRecord`。
- **已完成工程切片 · Batch 4 (`dacb5c0`, `EV-09`, `EV-10`)**：`G01` v4.0.0 13-SQL 临时库实探（13/13 PASS，97/97 RLS，69/28/60 差异对照）；`G03`/`Q-04` 离线只读 `codex-cli 0.172.0` 参数盘点；`G02`/`H14` 6 核心表非特权强制 RLS 隔离原型（1/1 PASS）；显式 `FT-01`–`FT-09` 故障矩阵（9/9 PASS）。
- **已完成工程切片 · Batch 5 (`90c6f3a`, `EV-11`)**：GitHub Actions CI（`.github/workflows/ci.yml` + `.github/BRANCH_PROTECTION.md`）+ 根与 5 子包 `passWithNoTests: false` + 临时库迁移验证器（`scripts/verify-migrations.mjs`）；129 表 RLS 候选与原子回滚 SQL（`docs/migrations/0011_rls_candidate/`）+ [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)；[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)（44×11 实码审计）；复用双通道运行态完成多实例并发安全与多租户公平调度（34/34 PASS）；Embedding 上限与 External MCP 2PC 持久化 / **单机活 PID 锁文件（明确仅限同主机共享本地文件系统与同一 PID 命名空间，不具备跨主机/NFS/SMB 分布式锁能力）** / URL userinfo Basic Auth / HTTP 脱敏（28/28 单元 + 13/13 集成 PASS）。
- **已完成工程切片 · Batch 5.1–5.3.1 (`4abf589` → `ce8aee2`, `EV-12`–`EV-15`)**：Linux Docker CI 绿灯闭环（8/8 → 9/9）；新增 `ui-e2e` 确定性浏览器/无障碍门禁（20/20 PASS）与 opt-in Live Multimodal AI 自主探索（Goals `A`–`K`）及确定性独立复核门禁（`scripts/ai-browser-qa.ts`，`.github/workflows/ai-ux-live.yml` 手动触发、默认 CI 零外部费用）；修复远端 CI Run `#48208520032` `m1-budget-and-quota.test.ts` 竞态（Provider RPM/TPM 原子滚动窗与锁后时钟 + `AgentHarness` `READ_ONLY`/`SAFE_STOP` 预留清理，9/9 PASS）；**远端 GitHub Actions Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 Checks PASS**（39 文件 M1–M7 `189/189 PASS`）。
- **已完成工程切片 · Batch 5.4（历史基线 `d0cd59c`, 历史远端 Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) 9/9 `completed/success`, `EV-16`）**：Track A `API-01..04` 安全加固与 `#36`/`#37` 实测闭环（Batch 5.4 历史复评前口径 `14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`、`batch5-api-auth-matrix.test.ts` 12/12 PASS、12 套件 73/73 PASS、`approval-history-api.test.ts` 5/5 并入 CI 达 60/60 集成全覆盖）；Track B `0011` RLS 暂存加固（`F-006` 属主级默认函数 ACL、紧缩 §8 门禁、含 `0011` DR 与持久恢复交接、9/9 PASS）；Track C `.github/BRANCH_PROTECTION.md` `2026-12-09` 实时审计与可执行 Rulesets/Classic 脚本；Track D 新建 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) 并同步治理文档；推送至 `feat/v4-realignment-stage0-m0` 后取得历史远端 GitHub Actions Run `#48289696645` **9/9 Checks `completed/success`**（`app_id: 15368`, `2026-12-09T11:16:26Z–11:25:33Z`, `.github/workflows/ai-ux-live.yml` 零自动触发）。
- **已完成工程切片 · Batch 5.4.1（`0c34c9f`, 历史代码基线远端 Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) `run_number: 8`, `2026-12-09T16:22:22Z–16:30:19Z`, 9/9 `completed/success`, `app_id: 15368`, 详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`；当前最新远端 CI 见下方 Run `#48501338984`）**：(1) 新增 `DENY` 审计安全闭环 Tests A–H（`tests/integration/batch5-deny-audit-security.test.ts` **8/8 PASS** + `packages/kernel/test/bus-denied-audit.test.ts` **8/8 PASS**，覆盖双公司并发隔离/Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` 同主体并发隔离 Test G、嵌套回滚、HTTP/域目标保留、审计写入故障 fail-closed `DeniedAuditPersistenceError` HTTP `500`、按传播链原始值去重/Round-2 `F-002` `hasExplicitlyStagedTxDenial` 优先权 Test H 与脱离 Promise 免疫），将 `batch5-deny-audit-security.test.ts` 接入 CI shard 1（20 → **21 文件**，已落地远端 `feat/v4-realignment-stage0-m0` 并经 Run `#48348169151` 实证 PASS，全仓 **`61/61`** 集成全入 CI、**`108`** 套追踪自动化测试/规格文件，本地 `pnpm test:unit` **`37/37 文件 487/487 PASS`**）；(2) Kernel `readEvents()` 下沉脱敏与多值/Round-2 `F-003` 引号转义感知 `Digest`/`Proxy-Authorization`/`Cookie` `]`/`}` 脱敏（`packages/kernel/src/services/events.ts:579` + `packages/shared/src/redaction.ts` + `packages/shared/test/redaction.test.ts` **5/5 PASS**）；(3) `403/404` 存在性预言机全路径收口、媒体流 `?ticket=` 绑定 `api_token.id` 双 Token 与非活跃公司即时撤销 `401`（`founder-threads-routes.ts`、`founder-desk-routes.ts`、`mcp-routes.ts`、`lca-router.ts`、`waits.ts`、`batch5-api-auth-matrix.test.ts` **12/12 PASS**），并将 `CreateTask` `#1` 因全局 PK `409` 残余诚实降级为 `PARTIAL`（**`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**）；(4) 暂存 `0011` `pg_temp` 防提权（`GAP-RLS-01`）、`agent_lifecycle = 'ACTIVE'`（`GAP-RLS-07b`）、原子单 `DO` 回滚 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁与 `pg_default_acl` 自校验（`GAP-RLS-02`）及 `opc_recovery` `42501` 拒绝（`GAP-RLS-06`），专属 PG16 容器 `11/11` + `withIsolatedTestDb` 隔离临时库原型 `1/1` = **`12/12 PASS`**（`opc_dev` 仍 `0/129` RLS 零触碰）；(5) 增补 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)、[M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md) 与 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) 并推送至远端取得 Run `#48348169151` 9/9 `completed/success`（`.github/workflows/ai-ux-live.yml` 零自动触发）。
- **已完成文档切片 · Batch 5.4.2（历史快照，基于 `0c34c9f` 的纯治理文档同步与 Founder 决策就绪包对齐，零代码/测试/迁移修改）**：同步全部治理文档基线至 `0c34c9f` / Run `#48348169151` 与远端分支保护实时复核（`2026-12-09T16:51:51Z` 初查 4 分支 `protected: false` / `rulesets: []` / 前 3 条有效规则 `[]`，`2026-12-09T17:31:23Z` 完整 6 端点 / 4 分支 `rules/branches/*: []` 实查确认并经 `17:54:01Z` 复验一致，`NOT_ACTIVE`），在 §3 `ADR-0044` 接入 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)、在 §6 RLS 方案接入 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)，并在 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md) 补全 11 项核心决策就绪简报（当时维持 `0/51` 未签）。
- **已完成文档与签批镜像切片 · Wave 1 Final Decision Readiness & Founder Sign-Off Mirror（`d029372`, 最新远端 Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) `2026-12-10T08:05:22Z–08:13:26Z`, 9/9 `completed/success`；零代码/测试/迁移修改）**：交付 5 份 Wave 1 决策包文档并获 CrossVerify `aud_8ff79f982e232ff1` 原生 `PASS` 与远端 9/9 CI；随后依 Founder `zcking2026-cpu` 于 `2026-12-10T08:31Z` 发出的显式书面指令（`"没问题"` → `"按A来"`），严格仅将 Wave 1 11/11 账本条目（`Q-13`、`Q-03`、`ADR-CORE` 7/43 核心 ADR 经 `WAVE1 §3.1 Consolidated Assent`、`SEM-DEP-01..08`）镜像入账（总计 **`11/51` = `21.6%`**，其余 **`40/51`** 严格保持 `[ ]`、`M1-G01` 仍 `BLOCKED`、`M0 NOT_CLOSED / DO NOT ENTER M1`）。

**剩余可选安全可逆小切片（不越权、可独立于 Founder 签批外按需安排）**：
- Batch 5 Option 1 延期三项极窄衍生边界收口（见 `EV-11`：`packages/gateway/src/mcp/external-mcp-config-store.ts` 同 server 并发双失败串行化与 `remove()` 同步清 `pendingActivations`；`apps/server/src/background-runtime.ts` 单租户 >4,096 阻塞步溢出精确重审）；
- GitHub 远端分支保护规则激活（按 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §4/§5 + §7 由仓库管理员 `zcking2026-cpu` 在 GitHub 仓库设置启用）；
- HR `TRIAL` 试用授权与 `trial_envelope_id` 运行态对齐（M2 前置）；
- `replanTask` 统一走 `@opc/org` `lca-router.ts` 消除 `opc.plan_version` 直写旁路；
- 宿主机历史已退出 `opc-local-*` 容器例行清理与只读轮询审计降噪评估。

---

## 9. Founder 决策影响、依赖、风险与推荐执行顺序矩阵（Decision Impact, Dependency, Risk & Sequence Matrix — Batch 5.4.2 摘要）

> 本节为 M0/M1 核心阻塞项的快速总览摘要；**全部 `51` 项（含 M0→M1 必签、M1 执行期、M2/M3 条件项、M5–M15 长期项及可延后项）的完整 4 桶 / 5 分类 × 9 字段逐条执行计划、11 项核心决策就绪简报与 51/51 核对表，详见独立文档 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)**，配套专题决策包见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)（§6 RLS Plan A/B）与 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)（§3 `ADR-0044`），配套 M0 最终评估与 M1 四桶阻塞拆分详见 [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md) 与 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)。

| 决策项 / 组合 | 决策内容 | 当前状态 | 依赖关系 | 风险 | 不决策的后果 | 推荐决策顺序 |
|---|---|---|---|---|---|---|
| **`Q-13`** | 正式确认 **PostgreSQL 为唯一工作流状态权威**（M1–M4 不引入 Temporal 双状态源） | **已签（`[x]` Option A，`zcking2026-cpu`, `2026-12-10`）** | 无前置（全图起跑节点）；已解锁 `ADR-CORE`、`SEM-DEP-01..08` 与 Wave 2 §6 `0011` RLS 决策，并满足 Wave 2 `SEM-DEP-09` 的 `Q-13` 前置条件（`SEM-DEP-09` 须待 Wave 2 `Q-07` 签批后方可解锁签批） | 若中途改换双状态引擎，将引发大规模内核重写与跨系统状态分裂风险 | 已闭环（M1–M4 锁定 PG16 单一状态权威） | **Wave 1（第 1 顺位 — DONE）** |
| **`Q-03`** | 裁决任务消息/Harness 操作数是否正式冻结在枚举现实 **`11 / 16`**（而非旧稿 12/17） | **已签（`[x]` Option A，`zcking2026-cpu`, `2026-12-10`）** | 无前置（Wave 1 并行起跑节点；`Q-01`/`Q-02` 归属 M1 执行期非阻塞项）；已解锁 `ADR-CORE` | 若强行追补无原始出处的第 12/17 项，会破坏“不编造原文”宪法原则 | 已闭环（正式冻结 `11 / 16`，关闭 `CONF-V4-06`） | **Wave 1（第 2 顺位 — DONE）** |
| **`SEM-DEP-01`–`SEM-DEP-08`** | 依 §2 唯一签批规则书面签批前 8 项历史语义依赖拆分（Founder 直接签批；前驱最小切片/端口/原型 vs 后继集成门禁；`SEM-DEP-09` 仍归入 Wave 2 紧随 `Q-07`） | **8/8 已签（`[x]` Option A Founder 直签，`zcking2026-cpu`, `2026-12-10`）** | 依赖 `Q-13`（已签）；已备齐 Batches 1–5.4.1 本地 PG16 原型、租户网关、`ReconcileFact` 与 `FT-01..09` 实证 | 若前驱替身边界未审定，后继 M1/M2 集成可能出现静默绕过安全边界或循环依赖 | Wave 1 8/8 已闭环；`AUD-02` 与 `M1-G01` 仍须等待 Wave 2 `SEM-DEP-09`（紧随 `Q-07`）签批后方可关闭 | **Wave 1（第 3 顺位 — DONE）** |
| **7 份核心 M0/M1 `ADR` (`ADR-CORE`)** | 追认批准已在代码侧落地的 7 份核心 ADR（`0011`/`0012`/`0016`/`0031`/`0032`/`0035`/`0043`）；其余 36 份 `ADR-REMAINING` 与 `Q-01/02/05/11` 归属 M1 执行期，不阻塞 M0→M1 准入 | **7/7 已签（`[x]` 经 `WAVE1 §3.1 Consolidated Assent`，`zcking2026-cpu`, `2026-12-10`：`0011/0035/0043` `Approved-as-Amended`、`0012` `Approved-with-Conditions`、`0016/0031/0032` `Approved`；其余 36/43 仍未签）** | 依赖 `Q-13`、`Q-03`（均已签 Option A） | 长期在 0 签批 ADR 状态下推进编码，会导致规范与代码漂移且后续返工成本倍增 | Wave 1 `ADR-CORE` 已闭环并解锁 Wave 2 签批；所有记录的约束条件与 M1/M2/Prod 下游门禁仍严格有效 | **Wave 1（第 4 顺位 — DONE）** |
| **§6 `0011` RLS 非特权切换方案（Plan A vs Plan B，详见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)）** | 拍板采用 **方案 A（推荐：M1 加固阶段前向增量一步到位完成 `0011` 129 表切库作为 M1 退出/M2 准入硬门禁）** 或 **方案 B（本地单租户过渡：M1 剥离应用特权 + `SET LOCAL app.company_id`，M2/Prod 前强制完成 129 表全量 RLS）**，并批准 4 角色凭据与切库窗口 | 未签（`[ ]`；专属容器 `11/11` + 隔离临时库 `1/1` = **`12/12 PASS`**，`EV-17`，实库 `0/129` RLS） | 依赖 `Q-13`、`ADR-CORE`；§6 签批解锁 `M1-G04` M0→M1 准入，随后按所选方案执行实库 `G02`/`H14`/`FD-02`/`AGX-015` 切库与 4 入口（`105` `*.query` [`d0cd59c` 历史基线 `103` + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；含 `background-runtime.ts` **`67`** 处 (4 多行 `:5193,:6014,:8819` *(写)*,`:9786`)] + `35` `withTransaction` + `1` 原始 `pool.connect()` `evolution-pipeline.ts:3866-3946`）重构及 `GAP-RLS-03` | 延迟切库使实库长期依赖单层应用 `WHERE` 过滤且运行在超级用户 `opc` 下；严禁重放 v4.0 13-SQL（会丢 60 张既有表） | §6 未签前 `M1-G04` 严格 `BLOCKED`（严禁进入 M1 且严禁执行实库 `0011` 切库）；`GAP-CODE-01`/`G02`/`H14` 无法收敛 | **Wave 2（第 5 顺位）** |
| **`ADR-0044`（44 入口公共 API 授权与路由映射，详见 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)）** | 补立并签批 `ADR-0044`：确认 44 入口权限/角色名、REST `/api/*` 增量映射（推荐，保护现有 **108 套**追踪测试）与 3 项 `NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`）的实施范围 | 缺失/未签（`[ ]`；实码审计 **`13/28/0/3`**） | 依赖 `ADR-CORE` 与 §6 RLS 角色策略；前置解锁 `H04`、`ENG-007`、`FD-03`、`API-01..04` | 未统一 18 收敛命令 vs 44 候选权限前，后续 HTTP/CLI/Console 接口会持续产生映射分歧 | `H04` 永久 `BLOCKED`，**28 项 `PARTIAL`** 与 3 项 `NOT_STARTED` API 无法收敛，M1 公共 API 门禁不可签收 | **Wave 2（第 6 顺位）** |
| **`Q-07`** | 明确非信任代码强隔离边界（本地硬化 Docker `--network=none` vs 生产强制 microVM/gVisor/Firecracker）并签署正式 `THREAT_MODEL.md` | 未签（`[ ]`） | 依赖 `ADR-CORE`（`ADR-0012`）；**强前置约束 `SEM-DEP-09`、`Q-04` 活体 Codex 探测与 §7 Egress 边界** | 默认 Docker 共享宿主机内核，未经威胁模型边界界定即运行非信任生成代码存在容器逃逸风险 | `G04`/`REV-005` 停留在 `PARTIAL`，且依法禁止签批 `SEM-DEP-09`、授权 `Q-04` 活体 Codex 代码执行与生产沙盒上线 | **Wave 2（第 7 顺位）** |
| **`SEM-DEP-09`** | 依 §2 唯一签批规则书面签批 `REV-005 → ENG-002`（**默认由 Founder 直接签批**；仅当 Founder 在 §2 书面具名委派[含 M0 Lead 姓名、日期与范围]时可由该 M0 Lead 签批；**无 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**；PK02 独立隔离与威胁模型验证边界；紧随 `Q-07` 签批，零跨波次反向依赖） | 未签（`[ ]`） | 依赖 `Q-13` 与 `Q-07` | 隔离边界未定导致 PK02 与 PK04 责任交错 | `AUD-02` 语义依赖阻塞无法完全关闭 | **Wave 2（第 8 顺位，紧随 `Q-07`）** |
| **`Q-06`** | 设定供应商计费对账周期、风险缓冲比例（Risk Buffer）与硬止损熔断阈值 | 未签（`[ ]`；本地 `FT-01` & Batch 5.3.1 RPM/TPM 9/9 已过） | 依赖 `ADR-CORE`（`ADR-0031`/`0032`）；前置于 §5 4 项配额、`MVP-05/06` 与 `Q-04` | 即使内核配额守恒，上游代理/供应商单次请求基线约 `5.4k` `prompt_tokens` 且存在账单延迟，无缓冲易触发超额透支 | 无法激活受控活体模型回归与 M1/M3 预算熔断参数 | **Wave 2（第 9 顺位）** |
| **§5 4 个有限租户配额整数 & `MVP-05`/`06`** | 为首批租户显式指定 4 个有限非负整数（`max_agents`/`max_requests`/`max_queued`/`max_wait_ms`；`5/3/10` 仅示意，缺失必须 fail-closed，`0` = 禁止）及计价币种/预算硬帽/止损阈值 | 0/6 已填（`[ ]`） | 依赖 `ADR-CORE`（`ADR-0031`/`0032`）与 `Q-06`；前置解锁 `QTA-G01..06` 与生产租户引导 | 设值过大引发供应商限流与成本失控；无 Founder 值则任何生产引导按 fail-closed 必须拒收 | 无法合法初始化生产首批租户配额与商业预算熔断，M1 `PK04`/`PK06` 无法收口 | **Wave 2（第 10 顺位）** |
| **`Q-04`** | 授权在隔离容器中对 `opc-local/codex:0.172.0-linux-x64` 执行受控预算活体 `CodingRuntimePort` 生命周期实探（`start`..`cleanup`）及不支持项降级策略 | 未签（`[ ]`；离线健康与参数盘点 PASS，活体全 `unknown`） | **强依赖 Wave 2 `Q-07`（隔离边界）与 `Q-06`（探针预算硬帽）** | 未定隔离与预算上限即运行活体编码代理存在外网泄露、成本失控或宿主机污染风险 | `FD-04`/`G03` 永久 `BLOCKED`，M3/M7 编码运行时持续停留在离线示例脚本 | **Wave 3（第 11 顺位）** |
| **`Q-10` → `MVP-04`** | 批准独立留出领域、预注册样本量、质量非劣效边界、随机抽检率与独立审阅人规则（SoD），并据此制定 `MVP-04` 独立验收 Rubric（合流 `MVP-03 → MVP-04`） | 未签（`[ ]`） | 严格单向：`ADR-CORE` → `Q-10` → `MVP-04`（零循环依赖） | 事后挑样本或无预注册阈值会导致 A/B/C 评测严重过拟合与虚假“智能增益” | `FG-27`/`EVA-EXT-003`/`HND-019`/`HND-038` 无法闭环，禁止启动 M3 正式 A/B/C 实验 | **Wave 3（第 12 顺位）** |
| **`Q-15` → `MVP-01` → `MVP-02` → `MVP-03`（→ `MVP-04`）** | 提供首批 MVP 公开新闻数据源许可标准与经核验版权白名单，依次冻结垂直主题（`MVP-01`）、具名源台账（`MVP-02`）与交付物格式（`MVP-03`） | 未签（`[ ]`；当前 `0` 份白名单） | 严格单向：`ADR-CORE` → `Q-15` → `MVP-01` → `MVP-02` → `MVP-03` → `MVP-04`（零循环依赖） | 公开可见≠商用授权；无核验即爬取构成版权/服务条款侵权与合规事故 | **严禁任何真实外部抓取与真实商业数据实验**，M3/M4 商业闭环永久阻断 | **Wave 3（第 13 顺位）** |
| **§7 外部 `ExternalActionAdapterPort`（条件外发授权）** | 按 `M1-G10`：M1–M3 维持 `blockUnconfiguredOutboundDispatch: true`（fail-closed 默认阻断）期间延后且**不阻塞 M0→M1 重审**；**仅当拟议 M1 范围包含真实外部出站派发时**须提前逐渠道签批允许目标、幂等键、对账能力与 `MANUAL_REVIEW` 规程 | 未签（`[ ]`；当前安全保持 `blockUnconfiguredOutboundDispatch: true`） | 依赖 `Q-07`（威胁模型）、`Q-05`（线性化窗口容忍度）与 `Q-15`（合法渠道） | 过早接通无幂等对账能力的外部写渠道会在超时/崩机时引发不可逆双重发单或资损 | 维持默认阻断期间安全不阻塞 M0→M1，但禁止真实外部派发；若拟开放真实外发则必须先行签批 | **Wave 4（条件项；与管理员激活 `.github/BRANCH_PROTECTION.md` 并行）** |
