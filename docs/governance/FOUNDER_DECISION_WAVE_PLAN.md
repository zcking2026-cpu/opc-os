# OPC OS Founder 决策波次与全量裁决执行计划（Founder Decision Wave Plan — Wave 1 Signed: 11/51）

> ### 版本一致性与验证边界元数据（Wave 1 Founder Sign-Off Mirror — 6-Field Consistency Header）
> - **Audit Baseline SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (`feat/v4-realignment-stage0-m0`; Wave 1 Final Decision Readiness commit, 零代码/测试/迁移改动；历史前序基线：`ed51f73`、`e5c6d27`、Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`、Batch 5.4 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`、Batch 5.3.1 `ce8aee2`)
> - **Last Verified Remote CI SHA:** `d029372f9ed57425c5edf93f66e7b96f554adaa0` (GitHub Actions Run [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984), `app_id: 15368`, `2026-12-10T08:05:22Z–08:13:26Z` = `8m 04s`, **9/9 Checks `completed/success`**; `.github/workflows/ai-ux-live.yml` zero auto-trigger; 历史前序 CI：`ed51f73` Run [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) `2026-12-10T04:38:27Z–04:46:26Z` 9/9 PASS、`e5c6d27` Run [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) `2026-12-10T02:16:54Z–02:27:04Z` 9/9 PASS、Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) `2026-12-09T16:22:22Z–16:30:19Z` 9/9 PASS、Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) 9/9 PASS、Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) 9/9 PASS)
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE` (`REAL_PRODUCTION_BUSINESS = 0`)
> - **Verification Time:** `2026-12-10T08:31Z`（Founder `zcking2026-cpu` 于 `2026-12-10T08:31Z` / `16:31+08:00` 显式书面签批 Wave 1 全部 `11/11` 账本项 / `17/17` 决策卡，授权镜像入账见 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §3；远端 CI Run `#48501338984` `2026-12-10T08:05:22Z–08:13:26Z`；远端分支保护 `2026-12-10T07:25Z` 认证 `list_branches` 证实 `4/4` 分支 `protected: false`，延续 `2026-12-09T17:31:23Z` 完整 6 端点实查）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 PG `16.16` 容器；非生产库；`opc_dev` 只读复核仍为 `0/129` RLS）
> - **Current Status:** `M0 NOT_CLOSED / DO NOT ENTER M1` | `NOT PRODUCTION-READY` | Founder 签批率 **`21.6%`（`11/51` — Wave 1 `11/11` COMPLETE；Wave 2 `0/12` NOW OPEN；Wave 3 `0/7` & M1+ `0/21` OPEN；`M1-G01` 仍 `BLOCKED` 待 Wave 2 `SEM-DEP-09`）** | 远端 Branch Protection `NOT_ACTIVE`（`2026-12-10T07:25Z` 确认 `4/4` 分支 `protected: false`；`2026-12-09T17:31:23Z` 捕获 `rulesets: []` & `rules/branches/*: []`）

> [!CAUTION]
> **非越权与绝不代签声明（Zero Self-Approval & Non-Authority Rule）：**
> 1. 本计划是 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全量 **`51`** 项决策的**结构化分波次与依赖执行指南**，用于帮助 Founder 以最小认知摩擦、按严格因果顺位推进签批，**绝不替代 Founder 本人书面签批**。
> 2. 截至 `2026-12-10T08:31Z`，经 Founder（`zcking2026-cpu`）通过显式书面指令（`"没问题"` → `"按A来"`）完成 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) Wave 1 签批并授权镜像后，[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全部 **`51`** 个复选框签批率为 **`11/51`（`21.6%`）**（`§1: 2/22`、`§2: 8/9`、`§3: 1/3`、`§4: 0/8`、`§5: 0/4`、`§6: 0/2`、`§7: 0/3`；Wave 1 `11/11` 已完成，其余 **`40/51`** 仍严格为 `[ ]` 未签）。
> 3. **严禁**以任何局部工程测试通过、Wave 1 局部签批、平均分或暂存演练结果冲抵剩余未签硬门禁；当前综合裁定严格维持 **`M0 NOT_CLOSED / DO NOT ENTER M1`**（`M1-G01` 亦仍因 Wave 2 `SEM-DEP-09` 保持 `BLOCKED`，详查 [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md) 与 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)）。

---

## 1. 全量 51 项决策四桶总览与五分类波次架构（Executive 4-Bucket Rollup & 5-Category Wave Architecture）

为避免 Founder 一次性面对 51 项混杂的短期/长期条款导致决策阻塞，本计划将 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全部 **51 项**按严格依赖与里程碑门禁关系收口为 **4 大核心管理桶**（并细分为 **5 个互斥类别**，每项仅在主类别计数 1 次，精确合计 **`30 + 7 + 3 + (6 + 5) = 51`**），映射到 **Wave 1 → Wave 4** 推进路径：

- **管理桶 1 — M0→M1 必签（类别 1）：`30` 项 / `29` 项实际签批**（Waves 1–3；硬阻塞 M0 关门与 M1 准入，含 §6 Plan A vs B 二选一互斥项与 `SEM-DEP-01..09`）；
- **管理桶 2 — M1 执行期决策（类别 2）：`7` 项**（不阻塞 M0→M1 准入；M1 退出 / 完整 v4.0 基线冻结前必签）；
- **管理桶 3 — M2/M3 条件性决策（类别 3）：`3` 项**（+ `SEC7-OUTBOUND` 条件升级引用；M2/M3 或 A/B/C 实验前）；
- **管理桶 4 — M5–M15 长期决策 + 可延后（类别 4 `6` 项 + 类别 5 `5` 项 = `11` 项）**（显式不阻塞 M0–M3，按阶段触发）。

| 管理桶 / 互斥类别 | 对应波次 / 触发时机 | 涵盖条数 | 对应实际签批数 | 是否阻塞 M0→M1 准入 | 核心治理目标 |
|---|---|---:|---:|---|---|
| **桶 1 · 类别 1：M0→M1 必签项目（单一准入必签口径）** | **Wave 1 → Wave 3**（严格无环三波按因果先后签批：`11 + 12 + 7 = 30` 项） | **30** | **29** *（含 §6 Plan A vs B 二选一互斥项）* | **YES（硬阻塞 M0 关门与 M1 准入，最终批准权威归属 Founder；`SEM-DEP-01..09` 依 `FOUNDER_DECISIONS.md` §2 默认由 Founder 直接签批，仅经 §2 书面具名委派[含日期与范围]可由该 M0 Lead 签批，无书面委派的 M0 Lead 签字无效）** | 冻结 PG 单一权威（`Q-13`）、`Q-03`（`11/16`）、7 份核心 M0/M1 ADR 与 `SEM-DEP-01..08`（Wave 1）；拍板 §6 非特权 RLS 路径（二选一）、`ADR-0044`、`Q-07` → `SEM-DEP-09`、`Q-06`、4 项有限配额与 `MVP-05/06`（Wave 2）；解锁 `Q-04`、`Q-10` → `MVP-04` 与 `Q-15` → `MVP-01..04`（Wave 3） |
| **桶 2 · 类别 2：M1 执行期决策（非 M0→M1 准入阻塞）** | **M1 执行期内**（不阻塞 M0→M1 准入；**M1 退出 / 完整 v4.0 基线冻结前必签**，除非 Founder 书面覆盖） | **7** | **7** | **NO（不阻塞 M0→M1 准入；阻塞 M1 退出 / 完整 v4.0 基线冻结）** | 确认 `Q-01`/`Q-02`（历史归档与 `WGT-R-*` 别名）、`Q-05`（线性化对账容忍度）、`Q-11`（数据保留与撤销 SLA）、其余 36 份 `ADR-REMAINING` 处置、§7 沙盒 Egress 维持 `--network=none`（`SEC7-EGRESS`）与 Codex/Embedding 运行时选型（`SEC7-RUNTIME`） |
| **桶 3 · 类别 3：M2/M3 条件性决策** | **M2 / M3 准入或 A/B/C 实验前** | **3** *(+ `SEC7-OUTBOUND` 条件升级引用)* | **3** | **NO（不阻塞 M0 / M1）** | 批准 `Q-09` 神经 Embedding 供应商与中文评测集、确定 `MVP-07` 人工时间折算费率与 `MVP-08` Founder 缺席预授权细则（若 M1–M3 放弃默认外发阻断，须将 `SEC7-OUTBOUND` 提前至此签批） |
| **桶 4A · 类别 4：M5–M15 长期决策** | **M5–M15（`LP05`–`LP15`）条件触发时** | **6** | **6** | **NO（显式不阻塞 M0–M4）** | `Q-L01`–`Q-L06`：无真实 M4 商业证据与独立 ADR 前禁止默认启动 |
| **桶 4B · 类别 5：不阻塞当前阶段的可延后决策** | **Wave 4 / M4 / Prod / 触发时** | **5** | **5** | **NO（前提是 M1–M3 维持 §7 默认外发阻断）** | `Q-08`（M4 SLO/RTO/RPO）、`Q-12`（M4 真实商业试点）、`Q-14`（Prod 跨机外部纪元锚）、`Q-16`（Phase B/C/D 参数）、`SEC7-OUTBOUND`（生产 `ExternalActionAdapterPort` 外发授权） |
| **全量台账合计（4 桶 / 5 分类）** | **`FOUNDER_DECISIONS.md` §§1–7** | **51** | **50** *（§6 二选一）* | 当前已签 **`11 / 51`（`21.6%` — Wave 1 `11/11` COMPLETE；其余 `40/51` OPEN）** | 100% 穷举映射，零遗漏、零重复计数（桶 4 合计 `6 + 5 = 11`） |

```mermaid
flowchart LR
    W1["Wave 1: 基线与权威解冻 (11/11 DONE 2026-12-10)\nQ-13 & Q-03 → SEM-DEP-01..08 & ADR-CORE"]
    W2["Wave 2: 多租户安全/API/配额边界 (0/12 NOW OPEN)\n§6 RLS(A/B二选一) + ADR-0044 + Q-07 → SEM-DEP-09 + Q-06 → 4配额 & MVP-05/06"]
    W3["Wave 3: 外部活体探针/评测/合规 (0/7 待Wave 2后开启)\nQ-04 + Q-10 → MVP-04 & Q-15 → MVP-01 → MVP-02 → MVP-03 → MVP-04"]
    ADM["并行: 仓库管理员操作\n3步落地 ci.yml + 激活 Branch Protection Mode 1"]
    ENG["并行: 工程收口 (d029372 Run #48501338984 9/9 CI 已 PASS)\n签后落地 OpenAPI / 活体 Codex / THREAT_MODEL / 0011 切库"]
    GATE{"M0 关门复审\nM1-G01..G09 (+M1-G10条件)"}
    W4["M1执行期 & Wave 4+ 分期决策\nCat2(7) / Cat3(3) / Cat5(5) / Cat4(6)"]

    W1 --> W2 --> W3 --> GATE
    ADM --> GATE
    ENG --> GATE
    GATE --> W4
```

---

## 2. 全部 51 项逐条九维决策明细（5 Categories × All 9 Mandatory Fields）

> **字段规范说明（对齐 Batch 5.4.1 §7）：** 下表对全部 **51** 项均严格给出全部 9 个必填字段：`ID` | `决策内容` | `当前证据` | `依赖` | `推荐方案` | `风险` | `是否阻塞 M0` | `是否阻塞 M1` | `决策后需要实施的工作`。

### 2.1 类别 1 — M0→M1 必签项目（Wave 1–3 Mandatory Admission Decisions，共 **30** 项 / **29** 项实际签批）

> **签批权威统一规则（Canonical Signing Authority for `SEM-DEP-01`–`SEM-DEP-09`）：** 类别 1 全部条款的 M0→M1 准入最终批准权威均归属 **Founder**。其中 Wave 1 `SEM-DEP-01`–`SEM-DEP-08` 与 Wave 2 `SEM-DEP-09` 依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则：**默认由 Founder 直接签批**；**仅当** Founder 在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 书面记录明确委派（具名指定 M0 Lead、日期与范围）时，该 **M0 Lead** 方可代签。**未经 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效（NOT valid for M0→M1 admission）。**

#### Wave 1：基线、单一状态权威与核心契约解冻（**`11/11` 已于 `2026-12-10` 由 Founder `zcking2026-cpu` 签批 COMPLETE**；全图严格无环起点：`Q-13` & `Q-03`；详见 [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md)）

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`Q-13`** (`§1.1`) **`[SIGNED 2026-12-10]`** | 正式确认 **PostgreSQL 为唯一工作流状态权威**（M1–M4 不引入 Temporal 双状态源） | **已由 Founder `zcking2026-cpu` 批准 Option A（`2026-12-10`，[Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md)）；** 现行 129 表 PG16 内核 + `migrations/0000..0010` + 13-SQL 探针 `13/13` + 最新远端 Run `#48501338984`（`d029372`, 9/9 PASS；历史 `#48473467905`、`#48455195079`、`#48348169151` 9/9 PASS）+ 暂存 `0011` `12/12 PASS` | 无前置（Wave 1 起跑根节点） | **已批准 Option A（PG 唯一状态权威）** | 中途改换双状态引擎将触发内核重写与跨引擎状态分裂 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED；`M1-G01` 仍待 Wave 2 `SEM-DEP-09`）** | 已镜像闭环 `Q-13`，解锁 Wave 2 §6 RLS 决策，并满足 Wave 2 `SEM-DEP-09` 的 `Q-13` 前置条件（`SEM-DEP-09` 须待 Wave 2 `Q-07` 签批后方可签批） |
| **`Q-03`** (`§1.1`) **`[SIGNED 2026-12-10]`** | 裁决任务消息/Harness 操作总数冻结在枚举现实 **`11 / 16`**（而非旧稿 12/17） | **已由 Founder `zcking2026-cpu` 批准 Option A（`2026-12-10`，[Q03_CONTRACT_FREEZE_BRIEF.md](./Q03_CONTRACT_FREEZE_BRIEF.md)）；** `CONF-V4-06` 已关闭；`OPC-OS-v4.0.0-draft` 实存 11 条任务消息与 16 条 Harness 操作枚举 | 无前置（Wave 1 并行起跑根节点；历史溯源 `Q-01`/`Q-02` 归属类别 2 M1 执行期，不阻塞 `Q-03`） | **已批准 Option A（冻结在 `11 / 16`）** | 若强行补造条目违反“不编造原文”宪法与可追溯原则 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已关闭 `CONF-V4-06` 并在治理台账锁定 `11 / 16` |
| **`SEM-DEP-01`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `SCH-001 → TASK-003`（Slice）：PK05 持久化事件/等待/唤醒/CAS 前驱切片边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`，[SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md)）；** `waits.ts` + `outbox_event` + `FT-08`/`FT-09` PASS | `Q-13` *(已签)* | **已批准 Slice 拆分**，端到端消费留归 `PK08`/`PK09` `G12` | 若前驱切片未界定，`PK05` 无法独立退出并引发循环依赖 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED；`M1-G01` 仍待 `SEM-DEP-09`）** | 已镜像入账；M1/M2 评估 `opc.inbox_receipt` 启用或退役与 Stage 2 `#17 WakeStep` |
| **`SEM-DEP-02`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `SCH-004 → TASK-003`（Slice）：PK05 Claim/租约/Fencing 状态模型前驱边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** `tasks.ts` Claim/Fencing + `batch5-multi-instance-fairness.test.ts` `34/34 PASS` + Run `#48501338984` PASS | `Q-13` *(已签)* | **已批准 Slice 拆分**，过期 Worker 拒绝留归 `PK08`/`PK09` `G05`/`G08` | 无签批则 `PK05` 租约契约处于未审定状态 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账；M1/M2 补齐独立后台租约过期收割器回归 |
| **`SEM-DEP-03`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `SCH-005 → TASK-001`（Slice）：PK06 单公司根任务/资金线/原子预占边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** `envelope`/`reservation`/`settleUsage` + Batch 5.3.1 RPM/TPM 守恒 `9/9 PASS` | `Q-13` *(已签)* | **已批准 Slice 拆分**，跨组织预算回流留归 `PK10` / `G17` | 未拆分将把 M2 跨组织复杂度反向绑死到 M1 内核 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账；M2 阶段对接 `@opc/org` LCA 跨组织回流链 |
| **`SEM-DEP-04`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `MCP-004 → TASK-003`（Port）：PK07 网关消费内核状态与权限端口边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** 租户隔离 `ManagedMcpGateway` + `ExternalMcpManager` 2PC + 实时 DB Manifest/主体/租约/守卫校验 | `Q-13` *(已签)* | **已批准 Port 拆分**，Harness 真实消费留归 `PK08`/`PK09` `G09`–`G11` | 若端口替身边界不明确，存在绕过实时 DB Manifest 校验风险 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账；在 `PK08`/`PK09` 持续回归实时权限撤回负例 |
| **`SEM-DEP-05`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `GOV-004 → TASK-003`（Port）：PK07 动作资格与独立对账端口边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** `ReconcileFact` HTTP/CLI + `FT-03`–`FT-07` PASS + `actionAdapter` 维持 fail-closed 阻断 | `Q-13` *(已签)* | **已批准 Port 拆分**，保持 `UNKNOWN` 人工/独立对账契约，联合执行留归 `PK08`/`PK09` | 跳过对账端口边界将导致外部动作超时重发风险 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账；联动 `Q-05` 与 `SEC7-OUTBOUND` 推进后续生产适配器 |
| **`SEM-DEP-06`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `REV-004 → GOV-004`（Prototype）：PK01 无副作用隔离状态/DDL/守卫原型边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** v4.0 13-SQL `13/13` + `0011` `12/12` + `FT-01`–`FT-09` `9/9 PASS` | `Q-13` *(已签)* | **已批准 Prototype 拆分**，真实实现与故障注入留归 `PK07`/`PK09` | 未签字导致已达 `VERIFIED` 的 `REV-004` 仍被 `AUD-02` 牵连无法收口 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账并解除 `REV-004` 与 `AUD-02` 间的形式门禁阻塞 |
| **`SEM-DEP-07`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `REV-004 → REV-001`（Prototype）：PK01 联合状态模型与测试夹具边界 | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** `harness.test.ts`、`orchestration-e2e`、`ft-01-to-09`、`batch5-api-auth-matrix`、`batch5-deny-audit-security` 全过 | `Q-13` *(已签)* | **已批准 Prototype 拆分**，联合运行态挂接与验收留归 `PK08`/`PK09` | 夹具边界未签批会阻碍 M1 联合验收基线冻结 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账并锁定 PK01 状态夹具版本 |
| **`SEM-DEP-08`** (`§2`) **`[SIGNED 2026-12-10]`** | 依 §2 签批权威（Founder 直接签批）批准 `REV-005 → GOV-002`（Prototype）：PK02 最小替身身份/隔离夹具（不宣称真实授权） | **已由 Founder `zcking2026-cpu` 直签批准 Option A（`2026-12-10`）；** 6 表 RLS 原型 `1/1` + 129 表 `0011` 演练 `11/11` = `12/12 PASS` + 44-API `13/28/0/3` | `Q-13` *(已签)* | **已批准 Prototype 拆分**（零宣称真实授权/实库 RLS），真实授权负例留归 `PK04`/`PK09` | 误把替身夹具当真实授权会掩盖 `API-01..04` 与实库 RLS 缺口 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED）** | 已镜像入账；在 `M1-G02` 与 `M1-G04` 分别落实真实授权与实库 RLS |
| **`ADR-CORE`** (`§3-1`) **`[SIGNED 2026-12-10]`** | 优先审签 M0/M1 决定性 7 份核心 ADR 组（`ADR-0011`/`0012`/`0016`/`0031`/`0032`/`0035`/`0043`） | **已由 Founder `zcking2026-cpu` 于 `2026-12-10` 经 `WAVE1 §3.1 Consolidated Assent` 签批全部 7 份核心 ADR（`7/43` 已签；`0011/0035/0043` `Approved-as-Amended`、`0012` `Approved-with-Conditions`、`0016/0031/0032` `Approved`，详表见 [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md)；其余 `36/43` 仍未签）** | `Q-13`, `Q-03` *(均已签 Option A)* | **已追认批准 7 份核心 ADR**（其余 36 份 `ADR-REMAINING` 留归类别 2 M1 执行期） | 0 签批 ADR 状态下持续开发会造成规范与实现永久漂移及高额返工 | **已闭环（Wave 1 SIGNED）** | **已闭环（Wave 1 SIGNED；绑定条件与 Wave 2/3/M1 门禁仍有效）** | 已更新 7 份核心 ADR 治理状态并解锁 Wave 2；持续跟踪所有记录的约束条件与下游门禁 |

#### Wave 2：多租户数据隔离、公共 API 契约、安全边界（含 `Q-07 → SEM-DEP-09`）与配额（12 项 / 11 项实际签批；严格拓扑序，起跑项：`RLS-PLAN-A/B`、`Q-07`、`Q-06`）

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`RLS-PLAN-A`** (`§6-1`, *与 `RLS-PLAN-B` 互斥二选一*) | **方案 A（推荐）**：基于现有 `0000–0010`（保留 60 张既有表）前向增量晋升 `0011_rls_non_superuser.sql`（`opc_app`/`opc_runtime`/`opc_migrator`/`opc_recovery` + 129/129 `FORCE RLS` + 4 入口重构），在 **M1 加固阶段作为 M1 退出 / M2 准入硬门禁**完成实库切库（详见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)） | `batch5-rls-migration-readiness.test.ts`（测试专属一次性 PG16 容器）**`11/11 PASS`** + `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库，零触碰 `opc_dev`）**`1/1 PASS`** = **`12/12 PASS`**（含 `GAP-RLS-01` `pg_temp` 加固、原子单 `DO` 回滚 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁、`GAP-RLS-06` `opc_recovery` 拒绝、`GAP-RLS-07b` `ACTIVE` 校验与含 `0011` DR 演练，[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`、Run `#48348169151` 9/9 PASS）；v4.0 13-SQL 探针证实重放会丢 60 表；实库 `opc_dev` 仍 `0/129` RLS | `Q-13`, `ADR-CORE`（`ADR-0011`/`0016`） | **强烈推荐选择方案 A**（与 `RLS-PLAN-B` 互斥，仅勾选此项即可解锁 §6 / `M1-G04`） | 未切库前实库仍为超级用户单层 `WHERE` 防线；切库须严格按 4 入口清单（`105` `*.query` [`d0cd59c` 历史基线 `103` + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；含 `background-runtime.ts` `67` 处 (4 处多行含写 `:8819`)]、`35` `withTransaction`、`evolution-pipeline.ts:3866-3946`）与 `GAP-RLS-03` 同步改造，否则触发静默 fail-closed | **YES**（§6 未二选一则 `M1-G04` 硬阻塞 M0→M1） | **YES**（选定方案 A 后解锁 M1 准入；实库切库为 **M1 退出 / M2 准入硬门禁**） | 1. 批准 4 角色凭据与 DBA Bootstrap；2. M1 加固阶段落地 4 入口重构 + `GAP-RLS-03` + 单一协调晋升提交（`migrations/0011_rls_non_superuser.sql` + `verify-migrations.mjs` + 历史套件对齐）；3. 执行实库切库与全仓 PG16 CI 回归 |
| **`RLS-PLAN-B`** (`§6-2`, *与 `RLS-PLAN-A` 互斥二选一*) | **方案 B（单租户研发过渡）**：M1 立即剥离应用连接 `rolsuper`/`rolbypassrls` 并接入 `SET LOCAL app.company_id`（严格禁止对外开放多租户）；**M2 / 生产准入前**强制完成 129 表全量 `0011` RLS 与 `G02`/`H14` 验收（详见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)） | 同 `RLS-PLAN-A` 暂存实证；`opc_dev` 当前仅超级用户 `opc` | `Q-13`, `ADR-CORE`（`ADR-0011`/`0016`） | **仅作备选**：仅在需要极短 M1 本地单租户过渡窗口时选用，且须书面承担多租户延期风险 | 若在 M1 期间误接多租户流量将缺乏数据库层强隔离；二次切换增加运维成本 | **YES**（与 `RLS-PLAN-A` 互斥二选一） | **YES**（选定方案 B 后 M1 须剥离应用特权；129 表全量 RLS 为 **M2 / Prod 准入硬门禁**） | 1. 书面确认单租户过渡风险声明；2. M1 立即剥离应用 `rolsuper`/`rolbypassrls` + 启用 `SET LOCAL app.company_id`；3. M2/Prod 前完成完整 129 表 `0011` 晋升、4 入口重构与 `GAP-RLS-03` |
| **`ADR-0044`** (`§3-3`) | 补立并签批 `ADR-0044`：确认 44 入口 `API_AUTHORIZATION_MATRIX.yaml` 权限/角色名、现有 `/api/*` REST **增量映射对齐** vs 新建 OpenAPI 兼容层，以及 3 项 `NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`）实施范围（完整收敛计划见 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)） | [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 完成 44×11 实码审计（**`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**，含 `CreateTask` 全局主键 `409` 诚实降级为 `PARTIAL`）；Batch 5.4.1 补齐 `DENY` Tests A–H `8/8 + 8/8`（含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H）、Kernel `readEvents()` 与引号/转义感知多值头脱敏 `5/5`（Round-2 `F-003`）、`403/404` 齐平与媒体票据双 Token/非活跃公司撤销；全仓 **`108`** 套追踪测试（`105` `.test.ts` + `3` `.spec.ts`，Run `#48348169151` 9/9 PASS，详单见 `EV-17`） | `ADR-CORE`, §6（`RLS-PLAN-A` 或 `RLS-PLAN-B`） | **推荐增量映射对齐**现有 `/api/*`（保护 Console 与 108 套测试），明确将 18 收敛命令映射至 44 入口表，并明确 `CreateSession`/`TransitionSession`/`CloseEnvelope` 排期（M1 最小补齐或 M2 延后） | 不立 `ADR-0044` 则 18 命令 vs 44 权限名冲突持续扩大，HTTP/CLI/Console 漂移不可控 | **YES**（阻塞 `H04`/`AUD-02`/`ENG-007`/`FD-03`） | **YES**（`M1-G02` 阶段 1 硬阻塞） | 1. 落盘 `ADR-0044` 正式文件；2. 生成机器可读 `OPENAPI.yaml` / 映射表；3. 按 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md) 收敛 28 项 `PARTIAL` 中关键 M1 路由/SoD/全局主键差异并按批复范围实现或排期 3 项 `NOT_STARTED` |
| **`Q-07`** (`§1.1`) | 明确非信任代码强隔离边界（本地硬化 Docker `--network=none` vs 生产强制 microVM/gVisor/Firecracker）并签署 `THREAT_MODEL.md` | `DockerSandboxRunner` 6/6 PASS（历史代码基线 Run `#48348169151` `docker-sandbox` PASS 及历史 Run `#48289696645` PASS；当前最新远端 CI 见页眉 Run `#48501338984`）、`networkMode='none'`、`ExternalMcpManager` 23 项 env 白名单；但默认 Docker 共享宿主机内核且无签署 `THREAT_MODEL.md` | `ADR-CORE`（`ADR-0012`） | **分层边界**：批准研发/受控单机阶段采用硬化 Docker（`--network=none --read-only --cap-drop=ALL`），**强制规定生产多租户/非信任代码上线前必须评估并部署 microVM（Firecracker/gVisor/Kata）**，同步签署 `THREAT_MODEL.md` | 默认 Docker 存在内核共享逃逸风险；未签威胁模型无法合法授权 `SEM-DEP-09` 与活体 Codex 探测 | **YES**（阻塞 `G04`/`REV-005`/`SEM-DEP-09`/`Q-04`） | **YES**（`M1-G05`） | 1. 工程起草并提交 `THREAT_MODEL.md` 供 Founder 签字；2. 补齐对应沙盒/MCP 负例测试；3. 排期生产 microVM 评估 |
| **`SEM-DEP-09`** (`§2`) | 依 §2 签批权威（默认 Founder 直接签批；仅经 §2 书面具名委派[含日期与范围]可由该 M0 Lead 签批）签批 `REV-005 → ENG-002`（Prototype）：PK02 独立隔离与威胁模型验证边界（置于 Wave 2 紧随 `Q-07` 之后，零反向依赖） | `docker-sandbox` 6/6 PASS（Linux `--cap-drop=ALL`、`networkMode='none'`）+ 租户 MCP 隔离 + 暂存 129 表 RLS 专属容器 `11/11` & 原型临时库 `1/1` = `12/12 PASS`（`EV-17`）；待 `Q-07` 与 §6 | `Q-13`, `Q-07` | **紧随 `Q-07` 批准 Prototype 拆分**，生产多租户隔离回归留归 `PK04` `G02`/`G04` 与 `PK09` | 隔离边界未定导致 PK02 与 PK04 责任交错 | **YES**（阻塞 `AUD-02`） | **YES**（`M1-G01` / `M1-G05`） | 记录签批；联动 `Q-07` 签署 `THREAT_MODEL.md` 与 §6 实库切库 |
| **`Q-06`** (`§1.1`) | 设定供应商计费对账周期、风险缓冲比例（Risk Buffer）与硬止损熔断阈值 | `FT-01` 超支冻结 PASS + Batch 5.3.1 RPM/TPM 原子守恒 `9/9 PASS`（Run `#48348169151` 9/9 PASS）；Magpie 基线约 `5.4k` `prompt_tokens`/请求（`EV-03`/`EV-06`） | `ADR-CORE`（`ADR-0031`/`0032`） | 建议：每日自动/人工对账、预留 `15%`–`25%` Risk Buffer、设定单日/总试点绝对美元硬顶触发自动 `StopCompany` | 上游账单延迟或代理 token 计费偏差可能导致未设缓冲的账单超支 | **YES**（阻塞 `QUOTA-01..04`、`MVP-05`/`06`、`Q-04` 探针预算与 `M1-G03`） | **YES**（`M1-G03`） | 将缓冲比例与止损阈值固化至预算策略与告警规则，并作为 `Q-04` 探针硬预算帽 |
| **`QUOTA-01`** (`§5-1`, `max_agents`) | 指定首批租户非退役 Agent 编制上限（有限非负整数；`0` = 禁止新建，非无限制；休眠计入编制） | `AGENT_QUOTA_CONTRACT` 机制与 fail-closed 已在 PG16 验证；v4.0 `5 / 3 / 10` 明确仅为示意样例 | `ADR-CORE`（`ADR-0031`/`0032`）, `Q-06` | 显式填入保守有限正整数（如首个受控试点 `3`–`5`，由 Founder 最终拍板），保持缺省 fail-closed | 设值过大导致并发治理与成本失控；不填则生产租户引导按 fail-closed 拒收 | **YES**（阻塞 `M1-G03`） | **YES**（`M1-G03`/`QTA-G01`） | 写入首批租户正式引导配置，保留代码缺省 fail-closed 断言并运行 `QTA-G01` 回归 |
| **`QUOTA-02`** (`§5-2`, `max_requests`) | 指定同时占用生产网关请求槽上限（`RESERVED`/`HANDOFF_MARKED`/`UNKNOWN` 均占槽直至终态确证） | Batch 5.3.1 `m1-budget-and-quota.test.ts` `9/9 PASS`（历史代码基线 Run `#48348169151` 及历史 Run `#48289696645`；当前最新远端 CI 见页眉 Run `#48501338984`）验证原子滚动窗零超发；Magpie 单次探针基线约 `5.4k` `prompt_tokens` | `ADR-CORE`（`ADR-0031`/`0032`）, `Q-06` | 显式填入匹配上游 RPM/TPM 限额的有限正整数（如 `2`–`3`，由 Founder 最终拍板） | 超过上游限速会触发高频 `429` 与重试雪崩 | **YES**（阻塞 `M1-G03`） | **YES**（`M1-G03`/`QTA-G02`） | 写入首批租户配置，并与 `provider_limit_rule` RPM/TPM 配置联合验证 |
| **`QUOTA-03`** (`§5-3`, `max_queued`) | 指定持久化等待队列最大排队长度（排队期 0 租约、0 投机预算/算力占用） | `quota-queue.ts` 持久排队与双实例公平调度（`34/34 PASS`）已验证 | `ADR-CORE`（`ADR-0031`/`0032`）, `QUOTA-02` | 显式填入有限正整数（如 `8`–`10`，由 Founder 最终拍板） | 队列过长导致任务陈旧超时；`0` 则无缓冲直接拒收 | **YES**（阻塞 `M1-G03`） | **YES**（`M1-G03`/`QTA-G03`） | 写入首批租户配置并验证满队 `429 QUOTA_EXCEEDED` 回归 |
| **`QUOTA-04`** (`§5-4`, `max_wait_ms`) | 指定队列等待最大超时毫秒数（独立于 `dispatch_expires_at`） | `quota-queue.ts` 超时回收与 `READ_ONLY`/`SAFE_STOP` 预留清理已在 PG16 验证 | `ADR-CORE`（`ADR-0031`/`0032`）, `QUOTA-03` | 显式填入有限正整数毫秒值（如 `30000`–`120000` ms，由 Founder 最终拍板） | 过短导致正常排队误杀，过长拖垮端到端响应 SLO | **YES**（阻塞 `M1-G03`） | **YES**（`M1-G03`/`QTA-G03`） | 写入首批租户配置并校验与 `dispatch_expires_at` 的边界关系 |
| **`MVP-05`** (`§4-5`) | 确认 MVP 计价币种（当前内核 `MicroUsd` BigInt）、单任务/单日/总试点预算硬帽与超支缓冲比例 | 内核账本全量采用 `MicroUsd` BigInt 守恒（`FT-01` PASS），但无 Founder 签署的商业数值上限 | `Q-06` | 确认以 **`USD`（`MicroUsd` BigInt）** 记账，并为 M1/M3 试点设定明确单任务/单日/总预算硬顶 | 缺币种与硬帽无法合法开启受控活体模型与商业试点核算 | **YES**（`PK00`/`M1-G03` 商业边界） | **YES**（M1 活体回归预算前提） | 写入试点 `budget_account` / `envelope` 初始化模板与运维硬帽校验 |
| **`MVP-06`** (`§4-6`) | 明确触发 `StopCompany` / `SAFE_STOP` / 暂停实验的连续失败率、成本异常倍率或质量跌破阈值 | `StopCompany`/`SAFE_STOP`/`READ_ONLY` 状态机与 `WakeStep` 冻结均已实测通过，缺 Founder 业务阈值 | `Q-06`, `MVP-05` | 设定清晰量化止损规则（如连续 N 次核心失败、单任务成本超基线 K 倍或质量跌破底线即自动停机/转人工） | 无客观止损线将导致失控循环烧钱或产出低质交付物 | **YES**（`SPEC-M001`/`PK00` 宪法边界） | **YES**（M1 自动化安全前提） | 将阈值接入运维巡检/告警规则并补充自动触发 `SAFE_STOP` 回归测试 |

#### Wave 3：外部活体探测、独立评测基线与合规数据源白名单（7 项；严格单向无环：起跑项 `Q-04`、`Q-10`、`Q-15`，单向链 `Q-10 → MVP-04` 与 `Q-15 → MVP-01 → MVP-02 → MVP-03 → MVP-04`）

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`Q-04`** (`§1.1`) | 授权在隔离容器中对 `opc-local/codex:0.172.0-linux-x64` 执行受控预算活体 `CodingRuntimePort` 生命周期实测（`start`..`cleanup`）及不支持项降级策略 | 离线 `--network=none --read-only` 证实镜像健康（`codex-cli 0.172.0`）并完成 `--help`/`exec --help` 参数盘点（`EV-06`/`EV-09`）；**活体 10 项生命周期仍严格 `unknown`** | `Q-07`, `Q-06`（Wave 2） | 在 `Q-07` + `Q-06` 签批后，授权单次预算封顶（如 ≤ \$5–\$10）隔离容器活体探测，明确不支持 `checkpoint`/`resume` 时以新任务+产物快照降级 | 未定隔离与预算帽即运行活体编码代理有外网泄露、成本失控或宿主机污染风险 | **YES**（强阻塞 `FD-04`/`G03`） | **YES**（`M1-G06`） | 执行隔离活体 `CodingRuntimePort` 探测脚本，更新 `phase-0-probe-report.md` 与 `IMPLEMENTATION_EVIDENCE.md`，消除 `unknown` |
| **`Q-10`** (`§1.1`) | 批准独立留出领域、预注册样本量、质量非劣效边界、随机抽检率与独立审阅人规则（SoD） | 合成 PG16 A/B/C 与 `VerifyStep` SoD 测试已过；缺 Founder 预注册样本量、抽检率与非劣效阈值 | `ADR-CORE`（Wave 1；Wave 3 评测起跑项，前置于 `MVP-04`） | 预注册独立留出集（与训练/调优集严格隔离）、明确最小样本量与非劣效底线、规定生产与验收分离（SoD）与非异常随机抽检率 | 事后挑样本或无预注册阈值会造成虚假“智能增益”与评测失效 | **YES**（强阻塞 `FG-27`/`PK03`） | **YES**（`M1-G07`） | 落盘不可变预注册评测配置文件与留出集哈希，解锁 `MVP-04` Rubric 制定，M3 接入 `experimentArmRunner` 与随机抽检器 |
| **`Q-15`** (`§1.1`) | 提供首批 MVP 公开新闻数据源版权与商用许可准入规则及经核验的商业许可/服务条款证据 | **当前 `0` 份已核验版权白名单**；公开可见 ≠ 商用再利用/再分发授权 | `ADR-CORE`（Wave 1；Wave 3 合规数据源起跑项，前置于 `MVP-01`） | 确立许可准入标准并提供 3–5 个许可清晰（如官方公开 API / CC / 明确允许商业汇总的 RSS/数据源）的条款归档；**缺此严禁真实抓取** | 无授权抓取构成版权/ToS 侵权与合规事故 | **YES**（`M1-G07` 合规前置；严禁真抓取） | **YES**（`M1-G07`） | 将核验许可标准与条款快照归档至合规目录，解锁 `MVP-01` 主题选定与 `MVP-02` 白名单台账 |
| **`MVP-01`** (`§4-1`) | 选定首批公开新闻垂直主题领域（用于 M1/M3 端到端垂直闭环与 A/B/C 实验） | M3 合成新闻夹具已就绪，缺 Founder 真实垂直主题选型 | `Q-15` | 在 `Q-15` 合规许可边界内选定 1 个信息公开度高、客观事实易验证的单一垂直领域（如开源基础设施/AI 工程周报） | 主题过宽导致评测 Rubric 发散、数据源难合规 | **YES**（`HND-001` 最小样本冻结） | **YES**（M1 垂直闭环目标） | 冻结主题定义并解锁 `MVP-02` 具名公开源白名单台账 |
| **`MVP-02`** (`§4-2`) | 列出允许抓取/消费的具体公开源 URL/API、许可条款与核验记录（§4 落地台账） | 当前为空（`0` 份核验记录） | `Q-15`, `MVP-01` | 在 `Q-15` 合规边界与 `MVP-01` 主题下逐源填写 `URL/API + 许可类型 + 核验日期 + 归档路径` | 缺少具名源清单则采集模块无法通过合规审查 | **YES**（关联 `Q-15`/`M1-G07`） | **YES**（关联 `M1-G07`） | 写入只读数据源白名单配置并在采集入口强制 fail-closed 校验，解锁 `MVP-03` 交付物格式 |
| **`MVP-03`** (`§4-3`) | 明确最终交付物格式与结构规范（Markdown / JSON / 简报结构、引文与出处强制要求） | `artifact_version` 与 Console 交付物渲染已支持 Markdown/JSON，缺正式业务结构契约 | `MVP-01`, `MVP-02` | 冻结最小结构化简报模板（摘要 + 事实要点 + 强制原始 URL/发布时间引文 + 置信度标注） | 无固定结构导致独立验收 Rubric（`MVP-04`）无法机械校验 | **YES**（`PK00` 验收口径） | **YES**（M1 端到端输出契约） | 固化 JSON Schema / Markdown 校验模板并接入验收检查器，解锁 `MVP-04` |
| **`MVP-04`** (`§4-4`) | 明确独立验收标准（Rubric）与验收主体（质量评分维度、非劣效边界、遵守 SoD 的独立验收人/服务） | `VerifyStep` `producer !== verifier` SoD 在 PG16 已验证，但仅 T0 有自动验收、非 T0 待人工；缺正式 Rubric | `Q-10`, `MVP-03` | 基于 `Q-10` 预注册评测规则与 `MVP-03` 交付结构签批 4–5 维可量化 Rubric（事实准确/引文完整/去重/时效/格式）及独立验收主体规则（M1 人工/独立审阅人，M2/M3 扩展独立验收 Agent） | 缺客观 Rubric 使 `VerifyStep` 流于形式且无法支撑 A/B/C 对比 | **YES**（关联 `Q-10`/`FG-27`） | **YES**（`M1-G07`） | 将 Rubric 固化入留出验收文档与 T0/非 T0 验收脚手架 |

---

### 2.2 类别 2 — M1 执行期范围（M1 Execution-Phase Scope — Non-Blocking M0→M1 Admission; Mandatory Before M1 Exit / Full v4.0 Baseline Freeze Unless Founder Overrides，共 **7** 项）

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`Q-05`** (`§1.1`) | 确认单派发器串行化（`company_guard`）+ `HANDOFF_MARKED → UNKNOWN` 人工/自动对账策略满足 M1 风险容忍度 | `ReconcileFact` HTTP/CLI + `FT-03`–`FT-07` PASS + `ReconcileAction` `404` 齐平与 `DENY` 审计已验证；生产外发仍阻断 | `SEM-DEP-05` | **批准当前单派发器串行 + `UNKNOWN` 强制人工/独立对账（严禁盲重试）**作为 M1 标准 | 若允许未经对账自动重试会导致外部不可逆双发 | **NO**（不阻塞 M0→M1 准入） | **YES（阻塞 M1 退出 / 完整 v4.0 基线冻结，除非 Founder 覆盖）** | 固化 `UNKNOWN → MANUAL_REVIEW` 运维 SOP，M4 前对接真实外部对账查询 |
| **`Q-01`** (`§1.1`) | 确认能否导出早期原始对话转录；若否，正式批准“永久标注历史覆盖不全、不回溯伪造” | 仅保留归档摘要，无法逐字恢复早期对话 | 无 | 若无法导出原始记录，**正式签批永久标注覆盖不全、严格不回溯伪造** | 悬而未决会持续影响 `DOC-001` 文档溯源完整性评分与完整基线冻结 | **NO**（不阻塞 M0→M1 准入） | **YES（M1 退出 / 完整 v4.0 基线冻结前必签，除非 Founder 覆盖）** | 在历史归档索引补充不可恢复声明与签批记录 |
| **`Q-02`** (`§1.1`) | 提供原始 `WGT-001`–`012` 语义表或书面确认以 `WGT-R-001`–`012` 重建别名进入正式需求基线 | 仓库与 v4.0 均使用 `WGT-R-001`–`012` 重建别名 | `Q-01` | 若原始表不可得，**正式确认 `WGT-R-*` 别名进入基线**并标注为重建项 | 别名口径未签会导致 `DOC-001`/`PK03` 编号歧义 | **NO**（不阻塞 M0→M1 准入） | **YES（M1 退出 / 完整 v4.0 基线冻结前必签，除非 Founder 覆盖）** | 在追溯矩阵标注 `WGT-R-*` 获准进入正式基线 |
| **`Q-11`** (`§1.1`) | 明确知识删除与保留 SLA 语义（跨备份/缓存撤销传播 SLA、法定审计保留例外、备份失效规则） | 已实现双相源撤销与交付脱敏，但跨备份/缓存删除 SLA 未定 | `MVP-02`（数据入库前） | 签批最小数据保留与撤销 SLA（在线记忆立即隐藏、缓存 TTL 内失效、不可变审计保留最小脱敏元数据、旧备份按周期过期销毁） | 真实外部数据入库后若无撤销/保留规则会引发隐私与合规违约 | **NO**（不阻塞 M0→M1 准入） | **YES（阻塞 M1 真实数据入库及 M1 退出，除非 Founder 覆盖）** | 实现缓存失效/备份过期核对清单并写入运维 Runbook |
| **`ADR-REMAINING`** (`§3-2`) | 批量审签或修订除 7 份核心 ADR 外的其余 36 份 `ADR-0001`–`ADR-0043`，逐份标注 `Approved` / `Amended` / `Deferred(M2+)` | `OPC-OS-v4.0.0-draft/architecture/adr/` 共 43 份（Wave 1 已签 **`7/43`** 核心 ADR；其余 **`36/43`** 仍未签：29 份 `Proposed` + 7 份中文 `候选/待批准`） | Wave 1 `ADR-CORE` *(已签)* | 在 M1 执行期内按领域分批审签：M1 相关逐份 `Approved`/`Amended`，M2–M15 相关显式标 `Deferred(M2+)` | 长期悬置会导致 M2/M3 设计评审重复争论 | **NO**（Wave 1 已签批 7 份 `ADR-CORE`） | **YES（M1 退出 / 完整 v4.0 基线冻结前必签，除非 Founder 覆盖）** | 更新全部 36 份 ADR 状态头并归档变更记录 |
| **`SEC7-EGRESS`** (`§7-2`) | 确认沙盒全量维持 `--network=none`，或是否需要为特定受控工具设计独立域名白名单代理 | `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 已收紧为仅 `'none'`；`ExternalMcpManager` 具备 23 项 env 白名单与单租户 raw stdio opt-in | `Q-07` | **M1–M3 全量维持 `--network=none`**；任何网络访问一律经独立网关端口而非沙盒直连外网 | 过早在沙盒开放外网会放大容器逃逸与凭证外泄风险 | **NO**（当前已 fail-closed `'none'`；不阻塞 M0→M1 准入） | **YES（M1 退出前必签沙盒安全基线确认，除非 Founder 覆盖）** | 保持 CI `docker-sandbox` `--network=none` 负例断言；若未来放宽须配套独立域名代理与新 ADR |
| **`SEC7-RUNTIME`** (`§7-3`) | 确认受控 Codex 编码运行时接入配置（绑定 Magpie 或官方 API 密钥与独立预算）及后续神经 Embedding 选型路线 | 离线 `codex-cli 0.172.0` 盘点完成；可选 `HttpEmbeddingProvider`（64 维 `strict`/`truncate_l2`/`folded_l2` + 字节/维度上限 + 外调前鉴权守卫）已落地 | `Q-04`, `Q-06` *(后续 M3 神经 Embedding 选型另关联类别 3 `Q-09`)* | M1 阶段确认 Codex 探测凭据/预算路线；Embedding 保持 opt-in 占位直到 M3 批复 `Q-09` | 凭据与预算路由不清晰会导致探测和 M3 研发停摆 | **NO**（探测授权本身在 Wave 3 `Q-04`；不阻塞 M0→M1 准入） | **YES（M1 退出前必签运行时接线配置，除非 Founder 覆盖）** | 配置隔离凭据与独立预算信封，M3 接入生产 `CodingRuntimePort` 与 `HttpEmbeddingProvider` |

---

### 2.3 类别 3 — M2/M3 条件性决策（M2/M3 Conditional Decisions，共 **3** 项主计数）

> **关于 `SEC7-OUTBOUND`（§7-1 生产 `ExternalActionAdapterPort`）的条件升级提示：** 若 Founder 在 M1–M3 阶段接受推荐方案（**维持 `blockUnconfiguredOutboundDispatch: true` 默认阻断**），则 `SEC7-OUTBOUND` 属于类别 5（Wave 4 / M4 决策，不阻塞 M0–M3）；**仅当 Founder 明确决定在 M1–M3 打破默认阻断、开放受限单一低风险外发渠道时**，`SEC7-OUTBOUND` 方提前升级至本类审签（全量计数表严格仅在类别 5 计数 1 次，杜绝重复统计）。

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`Q-09`** (`§1.1`) | 批准生产神经 Embedding 供应商/模型与预算，并确认 M3 中文与跨模态混合检索留出评测集及消融门槛 | `HttpEmbeddingProvider`（64 维模式 + 字节/维度边界 `15/15` + 外调前鉴权守卫 `13/13`）已闭环，默认仍需 opt-in 外部服务且无中文标注集 | `Q-06`, `Q-10` | M3 启动前选定 1 家合规低成本神经向量供应商（或本地向量服务）并建立固定中文留出检索集，要求证明混合检索净收益高于基线 | 无消融门槛直接引入神经向量会增加延迟与成本而无实证增益 | **NO** | **NO**（阻塞 **M3** `PK12`/`PK14`） | 配置 `OPC_EMBEDDING_PROVIDER=http` 并执行 M3 中文混合检索消融实验 |
| **`MVP-07`** (`§4-7`) | 设定 Founder/人工审阅分钟折算费率（用于 M3 A/B/C + Frozen-C 全成本真实对比） | 成本账本支持机器算力/API 费用核算，人工审阅耗时折算费率待 Founder 设定 | `MVP-05`, `Q-10` | 在 M3 A/B/C 实验启动前设定统一每小时/每分钟人工折算率（如标准工程时薪口径） | 忽略人工审阅时间成本会严重高估“全自动多 Agent”净收益 | **NO** | **NO**（阻塞 **M3** A/B/C 全成本核算） | 将费率写入 M3 实验评估器核算公式并在 A/B/C 报表强制披露全成本 |
| **`MVP-08`** (`§4-8`) | 明确 Founder 缺席预授权范围与安全默认动作（哪些低风险动作可预授权、哪些必须挂起等待） | 内核与运行态当前默认 **fail-closed 挂起 `WAITING_APPROVAL`** + `P1`/`P2` 注意力收件箱（PG16 已验证） | `SPEC-M001`, `MVP-06` | M1–M2 维持全量默认挂起 `WAITING_APPROVAL`（零风险）；M3/M4 仅在有明确审计证据后逐类开通只读/低风险预授权 | 过宽预授权在 Founder 缺席时可能造成未经批准的外部或预算副作用 | **NO** | **NO**（默认 fail-closed 已满足 M1；阻塞 M3/M4 自主委派扩展） | 在 `approval` / 策略层配置受限预授权白名单并补充越界自动挂起负例测试 |

---

### 2.4 类别 4 — M5–M15 长期决策（Long-Term Conditional Decisions — Explicitly NOT Blocking M0–M4，共 **6** 项）

> **硬约束原则：** 以下 6 项归属 `LP05`–`LP15`，**严格不阻塞 M0、M1、M2、M3、M4 任何收口门禁**；在缺乏 M4 真实商业运营证据与独立 ADR 前，**严禁默认自动启用**。

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`Q-L01`** (`§1.2`, M5) | 按真实业务样本确定分业务 SLO、观测窗口、预算与净贡献阈值 | 已有 `0005` 连续性/资产表与 `READ_ONLY`/`SAFE_STOP` 降级保护；`REAL_PRODUCTION_BUSINESS = 0` | M4 `G21`–`G22` 真实运营证据 | **保持 `DEFERRED_CONDITIONAL`**，待 M4 产生真实生产样本后再立项签批 | 脱离真实样本臆造 SLO 会导致假成熟度指标 | **NO** | **NO** | M5 启动时接入真实 SLO 观测窗口与 `fallbackModelGateway` |
| **`Q-L02`** (`§1.2`, M6/M12) | 评估模型蒸馏与因果研究是否具备合法数据权利、充足样本与可验证净 ROI | 已有 `0006` 校准/蒸馏 HTTP 孤岛与完整 `CognitiveStrategyRecord`；零真实因果数据集 | M4 商业数据与 `Q-11`/`Q-15` 合规 | **保持 `DEFERRED_CONDITIONAL`**，仅在具备合法数据权与正 ROI 论证后开启 | 无合法数据权或样本不足会导致合规风险与算力浪费 | **NO** | **NO** | M6/M12 立项并接入在线路由反馈与因果实验脚手架 |
| **`Q-L03`** (`§1.2`, M8/M13) | 确定多公司与联邦协作的法律主体、适用法律、合同、定价与税务规则 | `LP08`/`LP13` 当前 `0` 代码实现（`NOT_STARTED`）；单机多租户 RLS 尚待 §6 | M4+ 真实业务 + 全量实库 RLS + 法务审查 | **保持 `DEFERRED_CONDITIONAL`**，严禁在单公司闭环验证前引入集团/联邦复杂度 | 法律与税务主体不明会导致跨公司结算不可合规 | **NO** | **NO** | M8/M13 单独编写法务/财务 ADR 后再启动集团身份与跨公司结算开发 |
| **`Q-L04`** (`§1.2`, M9/M10) | 论证开放能力市场与通用企业平台的真实需求、安全与可支持性 | `LP09`/`LP10` 当前 `0` 代码实现（`NOT_STARTED`） | M4–M7 成熟 + 强沙盒隔离（microVM） | **保持 `DEFERRED_CONDITIONAL`**，避免过早平台化与插件供应链风险 | 缺乏强隔离与需求验证即建市场会引入严重供应链攻击面 | **NO** | **NO** | M9/M10 独立立项设计插件 SDK、签名供应链与多部署 SaaS 架构 |
| **`Q-L05`** (`§1.2`, M7/M14) | 明确开发/生产/灾备环境隔离验收、供应商迁移演练与旧环境安全退出条件 | `LIFE-14-02` 仅具端口抽象；M7 `telemetryOnly` 写回已就绪；无跨环境迁移演练 | M4 生产环境 + `Q-14` 跨机 DR | **保持 `DEFERRED_CONDITIONAL`**，随生产上线与供应商演进按需立项 | 无隔离验收即做自修改发布或供应商切换会造成生产中断 | **NO** | **NO** | M7/M14 建设独立预发/灰度环境、迁移演练剧本与退出核销清单 |
| **`Q-L06`** (`§1.2`, M15) | 确立跨周期可验证价值单位、人工时间缩减与企业级成熟度安全证据标准 | `LP15` 属滚动评估包（非软件开发包），治理台账持续维护中 | M5–M14 长期实证积累 | **保持 `DEFERRED_CONDITIONAL`**，随年度企业成熟度评估周期定义 | 提前虚构成熟度标准违背证据优先原则 | **NO** | **NO** | M15 阶段建立第三方审计与跨周期商业价值评估报告体系 |

---

### 2.5 类别 5 — 不阻塞当前阶段的可延后决策（Deferrable Non-Blocking Decisions — M4 / Prod / Triggered，共 **5** 项）

| ID | 决策内容 | 当前证据 | 依赖 | 推荐方案 | 风险 | 是否阻塞 M0 | 是否阻塞 M1 | 决策后需要实施的工作 |
|---|---|---|---|---|---|---|---|---|
| **`Q-08`** (`§1.1`, M4 前) | 设定 M4 部署规模、目标吞吐/延迟、可用性 SLO 及最大可接受 RPO / RTO | 零实测生产负载、压测与跨机恢复时间窗口指标 | M3 闭环后 | **延后至 M4 准入前签批**，当前不凭空编造数字 | 过早拍脑袋定 SLO 既无实测依据又误导容量规划 | **NO** | **NO**（阻塞 **M4** 准入） | M4 前开展压测与跨机恢复窗口实测，校验 RTO/RPO 达标 |
| **`Q-12`** (`§1.1`, M4) | 批准 M4 有界真实商业试点范围与全成本/净贡献核算口径 | `REAL_PRODUCTION_BUSINESS = 0`；`EVA-EXT-001` 仅有合成 PG16 HTTP 测试 | M3 A/B/C 净收益实证 + `Q-15` | **延后至 M4 试点立项前签批**；若 M3 `C` 臂未证净收益则先简化系统 | 在未证明 M3 收益前进入真实商业经营会扩大亏损与声誉风险 | **NO** | **NO**（阻塞 **M4** 商业试点） | 签批有界客户/产品试点边界并上线真实全成本核算看板 |
| **`Q-14`** (`§1.1`, Prod 前) | 确认生产级跨机外部单调 `recovery_epoch` 存储方案与旧站点凭据/网络隔离流程 | 已有单机 `FileExternalEpochAnchor`；一次性 PG16 已验证含 `0011` RLS 的非特权 `opc_recovery` DR 演练与 `opc_recovery → opc_migrator` 交接；**仍无跨机独立外部锚** | `Q-08`, §6 实库 RLS | **延后至生产架构冻结前签批**，推荐采用独立于主库故障域的强一致外部存储（如独立 KMS/Etcd/云托管单调锁）+ 自动化旧站点凭据吊销 | 单机锚无法防跨机脑裂与旧站点复活回退 | **NO** | **NO**（阻塞 **Prod** 上线） | 实现生产级 `ExternalEpochAnchor` 适配器并完成双站点防脑裂演练 |
| **`Q-16`** (`§1.1`, 触发时) | 确认 Phase B/C/D 高级算法参数保持“按触发条件立项评估 + 单独 ADR”原则，绝不提前冻结 | 仅研究占位，无生产参数 | M5+ 触发条件满足 | **维持触发立项原则，永不提前拍板参数** | 提前硬编码未验证研究参数会锁死架构演进 | **NO** | **NO** | 仅在触发条件达成时提交独立 ADR 与消融实验 |
| **`SEC7-OUTBOUND`** (`§7-1`, Wave 4 / M4 / Prod) | 裁决生产 `ExternalActionAdapterPort` 范围与外发授权：M1–M3 **继续保持默认阻断**（推荐）或逐渠道签批允许目标域名/渠道、幂等键、对账查询能力与 `MANUAL_REVIEW` 规程 | `apps/server/src/index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`；`ReconcileFact` HTTP/CLI + `404` 齐平 + 脱敏已验证 | `Q-07`, `Q-05`, `Q-15` | **强烈推荐 Wave 4 确认 M1–M3 维持 fail-closed 默认阻断**，将真实外发渠道逐项签批延后至 M4 商业运营前（*若改选在 M1–M3 开放受限渠道，则升级至类别 3 前置签批*） | 过早接通无幂等对账能力的外部写通道会在超时/崩溃时造成不可逆双发或资损 | **NO**（维持阻断时 `M1-G10` 非硬阻塞） | **NO**（维持阻断时不阻塞 M1；若要真外发则硬阻塞） | 维持阻断：仅确认 `blockUnconfiguredOutboundDispatch: true` 回归常绿；若开放渠道：实现白名单受限适配器 + 幂等对账集成测试 |

---

## 3. 11 项核心决策就绪简报与证据交叉索引（11 Highlighted Decision-Readiness Briefs & Cross-Links）

下表将 M0→M1 最关键的 **11 项核心裁决对象**收口为一页式决策就绪简报，明确每项的波次顺位、已就绪实证、推荐裁决、唯一签批权威与权威专题文档交叉链接（**Wave 1 项 `Q-13`、`Q-03`、`SEM-DEP-01..08` [8/9] 已于 `2026-12-10` 由 Founder `zcking2026-cpu` 签批；Wave 2–3 其余 8 项 + `SEM-DEP-09` 仍严格未签**）：

| # | 核心决策项 | 所属波次 | 当前工程就绪证据（`d029372` / Run `#48501338984` 9/9 PASS） | 推荐裁决方案 | 签批权威 | 专题决策包 / 权威交叉链接 |
|---:|---|---|---|---|---|---|
| 1 | **`Q-13`** **`[SIGNED]`** | Wave 1 (`DONE`) | **Founder `zcking2026-cpu` 已批 Option A（`2026-12-10`）；** 129 表 PG16 内核 + 13-SQL 探针 `13/13` + 暂存 `0011` `12/12` + Run `#48501338984` 9/9 PASS（`61/61` 集成） | **已签批：PostgreSQL 为唯一状态权威**（M1–M4 不引入 Temporal） | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | **[Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md)** · [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.1 |
| 2 | **`Q-03`** **`[SIGNED]`** | Wave 1 (`DONE`) | **Founder `zcking2026-cpu` 已批 Option A（`2026-12-10`）；** `CONF-V4-06` 已闭环；设计包实存 11 条任务消息 / 16 条 Harness 操作枚举 | **已签批：冻结在 `11 / 16`**，遵守“不编造原文”原则 | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | **[Q03_CONTRACT_FREEZE_BRIEF.md](./Q03_CONTRACT_FREEZE_BRIEF.md)** · [WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) §2.2 |
| 3 | **`SEM-DEP-01`–`09`** | Wave 1 (`01..08` **`SIGNED`**) + Wave 2 (`09` **`OPEN`**) | **Wave 1 `SEM-DEP-01..08`（8/9）已由 Founder `zcking2026-cpu` 直签批准（`2026-12-10`）；** `SEM-DEP-09` 仍置于 Wave 2 紧随 `Q-07` 保全图无环（`M1-G01` 仍 `BLOCKED`） | Wave 1 8/8 已批；待 `Q-07` 后批准 `SEM-DEP-09` 以彻底解除 `AUD-02` / `M1-G01` | **Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一权威；仅经 §2 书面具名委派[含日期与范围]可由 M0 Lead 代签；无书面委派的 M0 Lead 签字对 M0→M1 无效）** | **[SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md)** · [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 |
| 4 | **§6 RLS 方案 A / B** | Wave 2 | 暂存 `0011` 专属容器 `11/11` + 原型 `1/1` = `12/12 PASS`（含 `GAP-RLS-01/02/06/07b` + Test 11 `F-002`）；v4.0 13-SQL 证实重放会丢 60 表；实库 `opc_dev` 仍 `0/129` RLS 零触碰 | **强烈推荐方案 A**（M1 加固阶段前向增量 `0011` 一步到位切库并作为 M1 退出 / M2 准入硬门禁） | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §6 二选一互斥） | **[RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)** · [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) |
| 5 | **`ADR-0044`** | Wave 2 | 44×11 实码审计 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（含 `DENY` `8/8+8/8`、`403/404` 齐平、脱敏 `5/5`、媒体票据撤销）；全仓 `108` 套追踪测试 | 补立 `ADR-0044`，采用**现有 `/api/*` REST 增量映射对齐**（保护 Console 与 108 套测试）并明确 3 项未建入口排期 | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §3） | **[API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)** · [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) |
| 6 | **`Q-07`** | Wave 2 | `docker-sandbox` 6/6 PASS（Run `#48348169151`）、`networkMode='none'`、`ExternalMcpManager` 23 项 env 白名单；默认 Docker 共享内核且缺签署 `THREAT_MODEL.md` | 分层边界：研发采用硬化 Docker `--network=none`，生产多租户强制评估部署 microVM，并签署 `THREAT_MODEL.md` | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 · [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G05` |
| 7 | **`Q-06`** | Wave 2 | `FT-01` 超支冻结 PASS + Provider RPM/TPM 锁后时钟守恒 `9/9 PASS`（Run `#48348169151`）；Magpie 基线 ~`5.4k` `prompt_tokens`/次 | 每日对账 + `15%`–`25%` Risk Buffer + 绝对美元硬止损自动触发 `StopCompany` | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 · [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G03` |
| 8 | **§5 4 项租户配额** | Wave 2 | `AGENT_QUOTA_CONTRACT` 与 `quota-queue.ts` / 双实例公平调度（`34/34 PASS`）均已验证 fail-closed；`5/3/10` 仅为示意 | 显式填入 4 个保守有限非负整数（`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`；`0` = 禁止，非无限制） | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §5） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §5 · [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G03` |
| 9 | **`Q-04`** | Wave 3 | 离线 `--network=none --read-only` 证实 `opc-local/codex:0.172.0-linux-x64` 健康与参数清单（`EV-06`/`EV-09`）；活体 10 项生命周期仍 `unknown` | 在 `Q-07` + `Q-06` 签批后，授权有预算硬帽（如 ≤ \$5–\$10）的隔离容器活体实测与降级策略 | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 · [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G06` |
| 10 | **`Q-10`** | Wave 3 | 合成 PG16 A/B/C 与 `VerifyStep` SoD 已过；缺预注册样本量、独立留出领域、非劣效边界与随机抽检率 | 批准独立留出集、预注册样本量、质量非劣效底线与独立审阅人（SoD）规则 | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 · [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G07` |
| 11 | **`Q-15`** | Wave 3 | 当前核验版权白名单为 **`0` 份**；公开可见 ≠ 商用再利用/再分发许可 | 提供 3–5 个许可清晰公开新闻源的版权/ToS 归档证据（**缺此严禁真实爬取**） | Founder（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1.1 · [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G07` |

### 3.1 `Q-13`、`Q-03`、`ADR-CORE` 与 `SEM-DEP-01`–`08`（Wave 1 根基组合 — **已于 `2026-12-10` 全部签批**）及 `SEM-DEP-09`（Wave 2 紧随 `Q-07` — **`OPEN`**）
- **`Q-13`（PG 单一状态权威 — 已批 Option A）：** Founder `zcking2026-cpu` 已于 `2026-12-10` 正式确认 PostgreSQL 为 M1–M4 唯一工作流状态权威（[Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md)，Run `#48501338984` `d029372` 9/9 PASS）。
- **`Q-03`（`11 / 16` 枚举冻结 — 已批 Option A）：** Founder `zcking2026-cpu` 已于 `2026-12-10` 正式冻结在 `11 / 16` 并关闭 `CONF-V4-06`（[Q03_CONTRACT_FREEZE_BRIEF.md](./Q03_CONTRACT_FREEZE_BRIEF.md)）。
- **`ADR-CORE`（7/43 核心 ADR — 已批）与 `SEM-DEP-01..08`（8/9 — 已批） / `SEM-DEP-09`（Wave 2 — 仍 `OPEN`）：** Founder `zcking2026-cpu` 已于 `2026-12-10` 通过 `WAVE1 §3.1 Consolidated Assent` 签批全部 7 项核心 ADR（`0011/0035/0043` `Approved-as-Amended`、`0012` `Approved-with-Conditions`、`0016/0031/0032` `Approved`；[CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md)）并直接签批 `SEM-DEP-01..08`（[SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md)）。因 `SEM-DEP-09`（`REV-005 → ENG-002`）依赖 Wave 2 `Q-07`，`SEM-DEP-09` 仍严格保持 `[ ]` 未签（`AUD-02` 与 `M1-G01` 仍保持 `BLOCKED` 直至 `Q-07` 与 `SEM-DEP-09` 依 §2 唯一签批规则有效签署）。

### 3.2 §6 数据库非 Superuser + 129 表强制 RLS（Plan A vs Plan B，详单见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)）
- **不可破坏事实底线：** v4.0 13-SQL 探针已证实在现有库重放会直接丢失 **60 张** M5–M7 与 Founder-Desk 既有表；而暂存的 `docs/migrations/0011_rls_candidate/` 前向增量迁移已于测试专属一次性 PG16 Docker 容器通过 **`batch5-rls-migration-readiness.test.ts` `11/11 PASS`**，叠加 `withIsolatedTestDb` 隔离临时库上的 6 表原型 **`m0-rls-isolation-prototype.test.ts` `1/1 PASS`** = **`12/12 PASS`**（Run `#48348169151` 9/9 PASS 实证；Batch 5.4.1 新增闭环 `GAP-RLS-01` `pg_temp` 搜索路径防提权 + `REVOKE TEMP`、`GAP-RLS-07b` `agent_lifecycle = 'ACTIVE'` 纵深防御、原子单 `DO` 回滚 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁与 Section 6 `pg_default_acl` 自校验、`GAP-RLS-06` `opc_recovery` 对全 11 个 `SECURITY DEFINER` 函数返回 `42501`，详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17` 与 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)），且 **`opc_dev` 与活跃 `migrations/0000..0010` 100% 零触碰（仍 `0/129` RLS）**。
- **统一 `M1-G04` 门禁口径（与 `M0_CLOSURE_REVIEW.md`、`M1_ENTRY_BLOCKER_REGISTER.md`、`RLS_FOUNDER_DECISION_PACKAGE.md` 100% 一致）：**
  1. **§6 未签批前（Plan A 与 Plan B 均未勾）：** `M1-G04` 严格保持 **`BLOCKED`**，严禁关闭 M0、严禁准入 M1，且严禁对 `opc_dev` 或生产库执行 `0011` 切换；
  2. **签批 Plan A（强烈推荐）：** 满足其余 M0 硬门禁后解锁 M0→M1 准入，并将**实库 `0011` 切库与全量代码重构作为 M1 加固阶段的强制 M1 退出 / M2 准入硬门禁**；
  3. **签批 Plan B（单租户研发过渡）：** 须书面接受单租户过渡风险，满足其余 M0 硬门禁后解锁 M0→M1 准入；M1 立即剥离应用 `rolsuper`/`rolbypassrls` 并接入 `SET LOCAL app.company_id`（严禁多租户），**129 表全量 `FORCE RLS` 切库在 M2 / 生产准入前强制完成**。
- **签批后必须落地的精确工程清单（4 入口 + `GAP-RLS-03`，详表见 [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) & [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)）：**
  - `105` 处直连 `*.query` 调用点（`d0cd59c` 历史基线 `103` 处 + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；其中 **`apps/server/src/background-runtime.ts` 共 `67` 处**，含 63 处单行 `this.#pool.query` + **4 处多行 `this.#pool\n.query`：`:5193` 读、`:6014` 读、`:8819` 写 `UPDATE opc.media_storage_reservation`、`:9786` 读**）；
  - `35` 处 `withTransaction(...)` 切换为 `withTenantTransaction(..., companyId, ...)`（严格使用精确 GUC 名 `app.company_id`）；
  - `1` 处关键原始 `pool.connect()` + 手动 `BEGIN` 调用点：**`packages/evolution/src/evolution-pipeline.ts:3866-3946`**（`verifyPromotedToolHeadBeforeSandboxRun`，`pool.connect()` 位于 `:3877`）；
  - `hydratePromotedToolsFromDb` `runtimePool` 分离 + 多租户公平调度两阶段按公司分扇出；
  - **`GAP-RLS-03`**：补齐 `packages/operations/src/replay-and-recovery.ts` 恢复目标空库校验（`:4945`/`5974`）及回放后的 `opc.capability_eval_order_seq` 序列同步。

### 3.3 `ADR-0044`（44 入口公共 API 授权矩阵与路由收敛，详单见 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)）
- 实码审计 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 为 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED = 44/44`**（Batch 5.4.1 诚实将 `CreateTask` 因不可变迁移全局主键 `409` 残余由 Batch 5.4 历史 `14/27/0/3` 下调至 `PARTIAL`），并进一步在内核与路由层补齐 `DENY` 审计 Tests A–H（`8/8` 单元 + `8/8` PG16/HTTP：并发隔离/Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G、嵌套回滚、HTTP/域目标保留、写入失败 fail-closed `DeniedAuditPersistenceError` HTTP `500`、按传播链原始值去重与 Round-2 `F-002` `hasExplicitlyStagedTxDenial` Test H）、Kernel `readEvents()` 与引号/转义感知多值头脱敏 `5/5`（`packages/kernel/src/services/events.ts:579`，Round-2 `F-003`）、全路径 `403/404` 存在性预言机收敛与媒体流票据双 Token/非活跃公司实时撤销（`401`），全部在远端 Run `#48348169151` 9/9 PASS 实证，详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17` 与 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)。
- 强烈建议 Founder 在 `ADR-0044` 中拍板 **“现有 `/api/*` REST 增量映射对齐”**（保护现行 Console 与全仓 **`108` 套**自动化测试），并将 `M1-G02` 保持为与 `M1-G04` 无循环依赖的两阶段：阶段 1 在本地/CI PG16 按 [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md) 收敛 `OPENAPI.yaml` 与关键 M1 API 差异（含明确 `CreateSession`/`TransitionSession`/`CloseEnvelope` 排期），阶段 2 在 §6 实库 RLS 切库后复验 `API-01..04`。

### 3.4 §5 4 项有限租户配额参数（`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`）与 `Q-06`
- **铁律：** `5 / 3 / 10` 仅为设计文档示意，**绝非系统默认值**；策略缺失必须 **Fail Closed**；数值 **`0` 表示禁止新建或禁止发起请求**，绝不代表无限制。
- 建议 Founder 结合 `Q-06`（供应商计费对账周期、Risk Buffer、硬止损熔断阈值）与 Magpie 单次请求 ~`5.4k` `prompt_tokens` 的实测基线，一次性填齐 4 个保守有限正整数，避免高并发下上游限流或预算透支。

### 3.5 `Q-07` → `Q-04`、以及 `Q-10` 与 `Q-15`（安全、活体探针与合规三道硬门）
- **`Q-07` 先于 `Q-04`：** 默认 Docker 虽通过 6/6 检查与 `--network=none --read-only --cap-drop=ALL`，但共享宿主机 Linux 内核，**未被证明**构成防逃逸强隔离。必须先由 Founder 拍板 `Q-07`（研发硬化 Docker vs 生产强制 microVM）并签署 `THREAT_MODEL.md`，再叠加 `Q-06` 预算硬帽，方可合法授权 `Q-04` 对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期实测（关闭 `FD-04`/`G03` 的 `unknown`）。
- **`Q-10` 与 `Q-15` 并行锁合规底线：** `Q-10` 预注册独立留出集、样本量、非劣效边界与 SoD 审阅人是 `PK03` / `FG-27` 唯一科学防过拟合底线；`Q-15` 当前核验白名单为 **`0` 份**，在 Founder 提供带许可证据的白名单前，**绝对禁止任何真实外部商业抓取**。

---

## 4. 全量 51 项核对校验表（Tally Verification Table — `sum == 51`, `signed == 11/51`, `unchecked == 40/51`）

下表交叉校验 `FOUNDER_DECISIONS.md` §§1–7 原始节结构与本计划 5 大分类的精确 1:1 映射，确保**无一遗漏、无一重复、且仅镜像 Founder `zcking2026-cpu` 于 `2026-12-10` 显式书面签批的 Wave 1 11 项（其余 40 项严格未签）**：

| `FOUNDER_DECISIONS.md` 原节 | 原节条数 | 类别 1（Wave 1–3 M0→M1 必签） | 类别 2（M1 执行期） | 类别 3（M2/M3 条件） | 类别 4（M5–M15 长期） | 类别 5（可延后 M4/Prod） | 行合计 | 已签数（`[x]`） | 未签数（`[ ]`） |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **§1 核心与长期未决问题**（`Q-01..16` + `Q-L01..06`） | **22** | 7 *(`Q-13,03` 已签; `07,06,04,10,15` 未签)* | 4 *(`Q-05,01,02,11`)* | 1 *(`Q-09`)* | 6 *(`Q-L01..06`)* | 4 *(`Q-08,12,14,16`)* | **22** | **2** | **20** |
| **§2 历史语义依赖**（`SEM-DEP-01..09`） | **9** | 9 *(`SEM-DEP-01..08` 已签; `SEM-DEP-09` 未签)* | 0 | 0 | 0 | 0 | **9** | **8** | **1** |
| **§3 ADR 审签与 `ADR-0044`** | **3** | 2 *(`ADR-CORE` [7/43] 已签; `ADR-0044` 未签)* | 1 *(`ADR-REMAINING` [36/43])* | 0 | 0 | 0 | **3** | **1** | **2** |
| **§4 MVP 商业契约**（`MVP-01..08`） | **8** | 6 *(`MVP-01..06`)* | 0 | 2 *(`MVP-07..08`)* | 0 | 0 | **8** | **0** | **8** |
| **§5 有限租户配额参数**（4 项整数） | **4** | 4 *(`max_agents/requests/queued/wait_ms`)* | 0 | 0 | 0 | 0 | **4** | **0** | **4** |
| **§6 非 Superuser + RLS 方案**（互斥二选一） | **2** | 2 *(`RLS-PLAN-A`, `RLS-PLAN-B`)* | 0 | 0 | 0 | 0 | **2** | **0** | **2** |
| **§7 生产外发 / Egress / AI 运行时** | **3** | 0 | 2 *(`SEC7-EGRESS`, `SEC7-RUNTIME`)* | 0 *(条件引用 `SEC7-OUTBOUND`)* | 0 | 1 *(`SEC7-OUTBOUND`)* | **3** | **0** | **3** |
| **全量总计（Cross-Check Sum）** | **51** | **30** *(Wave 1 `11/11` 已签; Wave 2–3 `0/19` 未签)* | **7** | **3** | **6** | **5** | **51** | **11** | **40** |

- **校验断言：** `22 + 9 + 3 + 8 + 4 + 2 + 3 = 51`；`30 + 7 + 3 + 6 + 5 = 51`（Wave 1 `11/11` SIGNED + Wave 2 `0/12` OPEN + Wave 3 `0/7` OPEN = `30`，全图严格无环）；`signed = 11 / 51 (21.6%)`（`2 + 8 + 1 = 11`）；`unchecked = 40 / 51`（`20 + 1 + 2 + 8 + 4 + 2 + 3 = 40`）。
- **关联治理文档：**
  - 原始签批清单（`11` `[x]` / `40` `[ ]` 所在）：[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md)
  - Wave 1 Founder 签批执行包与 4 份配套简报：[WAVE1_FOUNDER_DECISION_PACKAGE.md](./WAVE1_FOUNDER_DECISION_PACKAGE.md) · [Q13_EVIDENCE_BRIEF.md](./Q13_EVIDENCE_BRIEF.md) · [Q03_CONTRACT_FREEZE_BRIEF.md](./Q03_CONTRACT_FREEZE_BRIEF.md) · [CORE_ADR_DECISION_MATRIX.md](./CORE_ADR_DECISION_MATRIX.md) · [SEM_DEP_01_08_DECISION_MATRIX.md](./SEM_DEP_01_08_DECISION_MATRIX.md)
  - §6 数据库非 Superuser + 129 表 RLS Founder 决策包：[RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)
  - §3 `ADR-0044` 公共 API 授权缺口收敛计划：[API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)
  - M0 最终就绪度独立评估（31 项逐条审计与 6 问闭环）：[M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md)
  - M1 准入阻塞登记簿（`M1-G01..G10` 与 4 桶责任拆分）：[M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)
  - M0 历史收口审查基线（Batch 5.4）：[M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)
  - 远端分支保护核验与激活说明：[BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)
  - 远端分支保护规范与 3 步激活指南：[BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md)
