# OPC OS M0 最终验收与 M1 准入移交总包（M0 Final Acceptance & M1 Admission Handoff Package）

> ### 版本一致性与验证边界元数据（Mandatory 6-Field Version & Evidence Consistency Header）
> - **Audit Baseline SHA (Pre-Change Verified HEAD Baseline):** `ea4f41cf984951fc819d69298840758a92841b36` (`ea4f41c`, branch `feat/v4-realignment-stage0-m0`, commit `docs(compliance): close M1-G07 BLK-C01 via Founder Path B Q-15 amendment, human NVD PDF & 5/5 sign-offs`). **分层归属声明（Attribution Rule）：** M0 收口准备包（[`docs/governance/M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)、[`tests/unit/m0-governance-status-index.test.ts`](../../tests/unit/m0-governance-status-index.test.ts)、[`docs/compliance/`](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md)、[`docs/governance/M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[`docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md) 及 [`docs/governance/M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md)）已先后入库 `27c2169`（Run `#48803358247` 9/9 PASS）与 `ea4f41c`（Push Run `#48815056521` 9/9 PASS）；当前 PR #1 加固与治理同步修订叠加于已验证提交基线 `ea4f41c` 之上，待提交推送后由远端 GitHub Actions CI 复验（不提前宣称当前未提交改动已过提交后远端 CI）。
> - **Last Verified Remote CI SHA (Pre-Change Baseline):** `ea4f41cf984951fc819d69298840758a92841b36` (`ea4f41c`) — Push CI Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) (`run_number: 22`, `event: push`, `.github/workflows/ci.yml`, `app_id: 15368`, UTC `2026-12-11T15:34:22Z–15:48:20Z`, wall-clock `13m 58s / 838s`, **9/9 Checks `completed/success`**, `unit` `40/40` 文件 `561/561` 测试，全仓 `111` 追踪测试/规范文件，[`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 零自动触发 [`workflow_runs_for_sha = 2`])；**透明披露 PR #1 运行实录：** 同 SHA `ea4f41c` 的 PR #1 `pull_request` Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452)（`run_number: 23`, UTC `2026-12-11T16:23:07Z–16:30:45Z`, `458s`）录得 `8/9`（`pg-integration (core-governance-and-batch5)` Job `#150121331395` `455s` 命中 `batch3-runtime-org-ops-canary.test.ts:1075` 偶发金丝雀时序竞态，已在当前 PR #1 加固批次中修复）；历史前序 9/9 CI 基线完整保留：`27c2169` Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247)（`499s`, 9/9 PASS）、`5399b58` Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199)（`515s`, 9/9 PASS）。
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE`（严格 6 级证据分层；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-11T16:23:07Z–16:30:45Z`（PR #1 `pull_request` Run `#48824332452` on `ea4f41c` `8/9` 偶发金丝雀竞态实录）｜ **`2026-12-11T15:34:22Z–15:48:20Z`**（最新已验证 Push CI Run `#48815056521` on `ea4f41c` 9/9 PASS，`838s`）｜ **`2026-12-11T15:26:00Z`**（Founder `zcking2026-cpu` 完成 `M1-G07 / BLK-C01` Path B 书面 `Q-15` 修订 + 人类浏览器 4 页 NVD API ToU PDF [`519,688 B`, `15:11:21Z`] + IETF IPMC TLP 5.0 `CURRENT_CONFIRMED` + 5/5 源签收闭环，有效期至 `2027-06-01T00:00:00Z`）｜ `2026-12-11T14:32:03Z–14:40:22Z`（前序 CI Run `#48803358247` on `27c2169` 9/9 PASS）｜ `2026-12-11T13:21:24Z`（GitHub 远端分支保护 6 端点 + 双基底 `.github/workflows/ci.yml` `404` 实时复核）｜ `2026-12-11T12:27:48Z–12:36:23Z`（前序 CI Run `#48782585199` on `5399b58` 9/9 PASS）｜ `2026-12-11T10:41:28Z`（`Q-13` 正式化提交归档）｜ `2026-12-11T05:53Z`（Founder Path 2 `Q-04` `cancel` 修订闭环 `BLK-E04`/`M1-G06`）｜ `2026-12-10T17:56Z`（Founder 批准 `THREAT_MODEL.md §9.2` 闭环 `BLK-E03`/`M1-G05`）｜ `2026-12-10T08:31Z`/`12:28Z`/`14:26Z`（Founder Waves 1–3 全部签批）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 Docker PG `16.16` 容器, Docker `opc-local/codex:0.172.0-linux-x64`, 本机 Magpie `http://127.0.0.1:3425/v1`；**非生产库**；实库 `opc_dev` 全程零触碰，维持 `0/129` RLS；活跃 `migrations/0000..0010` 不可变零改动）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** ｜ **`M0_REMAINING_WORK`** ｜ **`NOT PRODUCTION-READY`** ｜ **`REAL_PRODUCTION_BUSINESS = 0`** ｜ 机器可读状态单一权威索引：[`docs/governance/M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)

> [!CAUTION]
> # M0 最终验收总裁定（FINAL ACCEPTANCE & ADMISSION VERDICT）
> - **M0 阶段裁定：** **`M0 NOT_CLOSED`** ｜ **`M0_REMAINING_WORK`**（严禁宣告 M0 收口完成）
> - **M1 准入裁定：** **`DO NOT ENTER M1`**（严禁启动 M1 正式执行/收口工作或提前渗透 M2–M15）
> - **生产与实库红线：** **`NOT PRODUCTION-READY`** ｜ **`REAL_PRODUCTION_BUSINESS = 0`** ｜ **`opc_dev` 未触碰（`0/129` 表启用 RLS）** ｜ **活跃 `migrations/0000..0010` 不可变零修改**
> - **零均分抵消与严格四态铁律（No Average-Score Offsetting）：**
>   1. 每一项需求与门禁均严格使用四态分类：**`VERIFIED`** / **`PARTIAL`** / **`BLOCKED`** / **`NOT_STARTED`**；**严禁**将多个门禁、多类测试或不同维度合算为单一平均分，亦**严禁**以远端 CI `9/9 PASS`、Pre-M1 工程硬阻塞 100% 归零或 Bucket 1 决策 100% 签批来冲抵任何剩余 `BLOCKED` 硬门禁。
>   2. 截至 `2026-12-11T16:30:45Z`（已入库基线 `ea4f41c` / Push CI Run `#48815056521` 9/9 PASS；PR #1 `pull_request` Run `#48824332452` `8/9` 偶发竞态在当前 PR #1 加固修复），M1 十条准入门禁精确状态为：**`7/10` CLOSED**（`M1-G01`, `M1-G02` Stage 1, `M1-G03`, `M1-G05`, `M1-G06`, **`M1-G07` [`BLK-E04b` + Founder Path B 5/5 `BLK-C01` 合规签收, `2026-12-11T15:26:00Z`, `verified_whitelist_count = 5`, 有效期 `2027-06-01`, `github-releases-ghsa` 严格限定 GHSA-only, `automated_ingestion_blocked = true`]**, `M1-G09`）、**`1/10` 准入决策前置已清**（`M1-G04`: `RLS-PLAN-A` SIGNED，实库 `BLK-E05` 严格排期至 M0 关门后的 M1 加固阶段）、**`1/10` 条件非阻塞 `PARTIAL`**（`M1-G10`: 代码保持 `blockUnconfiguredOutboundDispatch: true` fail-closed），以及 **唯一剩余的 `1/10` 仓库管理员硬阻塞门禁（Pre-M1 工程与合规硬阻塞均已归零）**：
>      - **`M1-G08` (`BLOCKED`) — 仓库管理员 `zcking2026-cpu` 远端分支保护激活：** `2026-12-11T13:21:24Z` UTC 实时核验确认 4/4 分支 `protected: false`、`rulesets: []`、4/4 `/rules/branches/*: []`，且 `.github/workflows/ci.yml` 在 `main` (`32154624`) 与 `fix/core-reliability-remediation` (`5b2df12f`) 均返回 **`404`**，强制状态 **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**。
> - **机器可读权威同步：** 本文档全部关键计数、SHA、门禁状态与阻断项均以 [`docs/governance/M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json) 为机器可读单一权威索引，并由 [`tests/unit/m0-governance-status-index.test.ts`](../../tests/unit/m0-governance-status-index.test.ts) 实施程序化一致性校验。

---

## 目录（Table of Contents — 12 Mandatory Acceptance Sections）

1. [§1. M0 原始需求逐项验收结果（`PK00`–`PK03`, 31 项）](#1-m0-原始需求逐项验收结果pk00pk03-31-项)
2. [§2. M0 全部硬门禁状态（`G01`–`G04`, `E01`, `H04`, `H14`, `API-01..04`, `FG-27..29`, `M1-G08`, `M1-G09`）](#2-m0-全部硬门禁状态g01g04-e01-h04-h14-api-0104-fg-2729-m1-g08-m1-g09)
3. [§3. `M1-G01` 至 `M1-G10` 完整状态总表](#3-m1-g01-至-m1-g10-完整状态总表)
4. [§4. Founder 决策签批清单（`29/51` 原始勾选 / `29/50 = 58.0%` 可执行 / `30/51` 槽位已决）](#4-founder-决策签批清单2951-原始勾选--2950--580-可执行--3051-槽位已决)
5. [§5. 数据库迁移与 RLS 证据](#5-数据库迁移与-rls-证据)
6. [§6. 安全测试与 CrossVerify 交叉审查摘要](#6-安全测试与-crossverify-交叉审查摘要)
7. [§7. GitHub Actions 远端 CI 运行记录](#7-github-actions-远端-ci-运行记录)
8. [§8. GitHub Branch Protection 实际配置证据](#8-github-branch-protection-实际配置证据)
9. [§9. 合规材料归档证据（`M1-G07 / BLK-C01` + `BLK-E04b`）](#9-合规材料归档证据m1-g07--blk-c01--blk-e04b)
10. [§10. 未解决问题与必须保留的残余风险](#10-未解决问题与必须保留的残余风险)
11. [§11. M1 启动硬准入条件（`Re-Audit & Admission Gate`）](#11-m1-启动硬准入条件re-audit--admission-gate)
12. [§12. M1 正式执行阶段工作范围边界](#12-m1-正式执行阶段工作范围边界)

---

## 1. M0 原始需求逐项验收结果（`PK00`–`PK03`, 31 项）

> **单一需求权威锚点与反注水声明：**
> - 上游原始需求清单严格锚定外部只读设计归档 `OPC-OS-v4.0.0-draft/specifications/TRACEABILITY_MATRIX.csv`（SHA-256 `bb922857fc189a910f364416384c5aacbebd09ad09d92e25bb745988bf576b51`，归档 ZIP SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347`，`FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd`），M0 阶段完整覆盖 `PK00`–`PK03` 全部 **31** 项需求。
> - **冻结基线与实证增量双轨透明原则：** 下方 §1.1 与 §1.2 原样保留 [`M0_FINAL_READINESS_REPORT.md`](./M0_FINAL_READINESS_REPORT.md) §1 冻结的 **Batch 5.4.2 独立基线快照（`1 VERIFIED / 27 PARTIAL / 3 BLOCKED / 0 NOT_STARTED`）**，并在 **§1.3** 单列 **Post-Batch-5.4.2 已核验闭环增量表（Verified Closure Delta Table）**——如实反映 Waves 1–3、`Q-13` 正式化、Pre-M1 Phase 1–2.1 与 `M1-G07 / BLK-C01` 合规签收（`17d787d` → `d0708d4` → `448acd8` → `5399b58` → `27c2169` → `ea4f41c`）的实际推进，**绝不在未经 31 项逐条全量复审前事后虚抬全需求为 `VERIFIED`**。

### 1.1 冻结基线汇总表（Batch 5.4.2 Baseline Snapshot — `1 VERIFIED / 27 PARTIAL / 3 BLOCKED / 0 NOT_STARTED`）

| 工作包 | 硬依赖 | 范围摘要 | 总数 | `VERIFIED` | `PARTIAL` | `BLOCKED` | `NOT_STARTED` | 6 态全量矩阵精确映射 |
|---|---|---|---:|---:|---:|---:|---:|---|
| **`PK00`** | `—` | 冻结来源、语义、验收与最小样本（`F28`） | **4** | 0 | 3 | 1 | 0 | `0 / 3 / 0_IMPL_UNVER / 1 / 0 / 0` |
| **`PK01`** | `PK00` | PG 版本、新库 DDL/API/Schema（`001–007→013`）、锁序原型（`F29`） | **13** | 1 | 11 | 1 | 0 | `1 / 11 / 0_IMPL_UNVER / 1 / 0 / 0` |
| **`PK02`** | `PK00` | 沙盒/隔离威胁模型与第三方/供应商/Codex 实探 | **2** | 0 | 1 | 1 | 0 | `0 / 1 / 0_IMPL_UNVER / 1 / 0 / 0` |
| **`PK03`** | `PK00` | 固定评测留出集、静态权重画像与基准（`F27`） | **12** | 0 | 12 | 0 | 0 | `EVA-EXT-001` 由 `IMPLEMENTED_UNVERIFIED` 保守映射为 `PARTIAL`（6 态：`0 / 11 / 1 / 0 / 0 / 0`） |
| **M0 冻结基线合计** | **`PK00`–`PK03`** | **全部 31 项 M0 原始需求** | **31** | **1** *(3.2%)* | **27** *(87.1%)* | **3** *(9.7%)* | **0** *(0.0%)* | 仅 `REV-004` 在冻结基线达 `VERIFIED`；后续单点阻塞关闭见 §1.3 |

### 1.2 全部 31 项 M0 原始需求逐条清单（Frozen Batch 5.4.2 Baseline + Current Closure Pointer）

| # | Req ID | 工作包 (`P` 级) | 原始需求摘要（Verbatim v4.0） | 冻结基线评定（Batch 5.4.2） | 当前实证指针（截至 `ea4f41c` / Push Run `#48815056521`） | 仍存在的未满足缺口（严禁虚升 `VERIFIED` 的客观依据） |
|---:|---|---|---|---|---|---|
| 1 | **`HND-001`** | `PK00` (`P1`) | 原始经营方向：AI-native OPC 经营媒体/内容/产品/软件/工具；全面预先设计而非首版全建 | **`PARTIAL`** | Waves 1–3 已签 29/51（含 `MVP-01..06` 与 7 份核心 ADR）；Push Run `#48815056521` 9/9 PASS | 其余 36/43 ADR、`MVP-07/08` 及完整 v4.0 宪法基线留归 M1 执行期/后续阶段。 |
| 2 | **`SPEC-M001`** | `PK00` (`P1`) | 愿景、宪法与人类主权工程契约 | **`PARTIAL`** | Wave 2 已签 `MVP-06` 止损熔断；`DENY` Tests A–H `8/8 + 9/9` & 媒体票据撤销全绿 | 缺席预授权细则（`MVP-08`）与完整宪法审签未完成；`REAL_PRODUCTION_BUSINESS = 0`。 |
| 3 | **`FD-01`** | `PK00` (`P0`) | 底层依赖图及 56 领域映射 | **`PARTIAL`** | 8 包无环编译通过（Push Run `#48815056521` `typecheck` `38s` PASS）；301/301 追溯矩阵映射完备 | 缺少自动化 CI 校验器对照 `FOUNDATION_DAG.yaml` / `COVERAGE.csv` 核验 `FG-01..30` / `A01..A56`。 |
| 4 | **`AUD-01`** | `PK00` (`P0`) | 活动基线单一权威、来源和历史归档 | **`BLOCKED`** *(冻结)* | **§1.3 增量：** Wave 1–3 Bucket 1 必签 `100%` CLOSED（`29/51`）+ `Q-13` 正式归档 + `M1-G07 / BLK-C01` Path B 5/5 闭环，闭合 `M1-G01` & `M1-G07` | 剩余 21 项 M1 执行期/Wave 4（含 `Q-01/02/05/11` 与 36 份 `ADR-REMAINING`）及唯一剩余硬阻塞 `M1-G08` 未闭合，完整 v4.0 基线尚未冻结。 |
| 5 | **`DOC-001`** | `PK01` (`P1`) | 保留历史与来源：八份可编辑 Markdown，明确用户/建议/待验证 | **`PARTIAL`** | 完整保留 `EV-01`–`EV-23` 与各阶段基线，绝不覆盖涂改历史失败实录 | `Q-01`（早期对话转录缺失）与 `Q-02`（`WGT-R-*` 重建别名）归 M1 执行期尚未签批。 |
| 6 | **`HND-028`** | `PK01` (`P0`) | 统一契约错误时间迁移：14 错误码；六时间；Schema 兼容旧 Run；代码回滚不等于数据回滚 | **`PARTIAL`** | **§1.3 增量：** `BLK-E02` 已落盘 228 路由 `OPENAPI.yaml`；Push Run `#48815056521` `migrations` (`29s`) & 暂存 `0011` 原子回滚全绿 | 未逐一映射 v4.0 14 码 `ERROR_CODES.md` 与 6 时间字段全表审计；实库 `0011` 归 M1 加固 `BLK-E05`。 |
| 7 | **`HND-041`** | `PK01` (`P1`) | 覆盖与审查：32 领域矩阵/六专业审查/返工风险/持续 `ARCHITECTURE_GAPS` | **`PARTIAL`** | 持续维护缺口台账与多轮 CrossVerify；本次将同步落盘六角色审查裁决报告 | v4.0 `GAP-01..55` 多项仍 `OPEN`；PR 侧尚无自动门禁强制校验 32 领域覆盖。 |
| 8 | **`HND-042`** | `PK01` (`P0`) | 文档可追溯与边界：编号/来源/优先级/设计实现验收/不编造原文不称已实现 | **`PARTIAL`** | 301/301 需求与 44/44 API 具 `file:line` 索引；新增 `M0_STATUS_INDEX.json` + 单测锁步 | 远端 Branch Protection 实查仍 **`NOT_ACTIVE`**（`2026-12-11T13:21:24Z`，`M1-G08` 硬阻塞）。 |
| 9 | **`SPEC-M029`** | `PK01` (`P0`) | 统一数据模型、API 与事件契约工程契约 | **`PARTIAL`** | **§1.3 增量：** `BLK-E02` 已落盘 `OPENAPI.yaml` + `#1 CreateTask` HTTP `400` 剥离，44-API 恢复 `14/27/0/3`；`readEvents()` 脱敏 `5/5` | `replanTask` 旁路、`opc.inbox_receipt` 死表、27 `PARTIAL` + 3 `NOT_STARTED` API、`BLK-E06`/`E07`（含 `F-006`）留归 M1 退出前及 M2+。 |
| 10 | **`REV-004`** | `PK01` (`P0`) | 核心数据模型及版本/事务约束 | **`VERIFIED`** | 11/11 迁移（129 表 / 499 复合租户 FK / 50 表不可变触发器 / 11 步锁序）、13-SQL `13/13`、暂存 `0011` `12/12`、`Q-13`/`ADR-0016` 互锁全绿 | 核心数据模型与事务约束在 M0 达标；实库 `opc_dev` `0011` 切库单列于 `M1-G04`/`BLK-E05`。 |
| 11 | **`ENG-007`** | `PK01` (`P0`) | 最小机器可读接口与数据库契约 | **`PARTIAL`** | **§1.3 增量：** `BLK-E02` 已落盘正式 `ADR-0044` + 228 路由 `docs/api/OPENAPI.yaml` + `openapi-and-adr0044.test.ts`（`14/27/0/3`） | 剩余 27 `PARTIAL` 与 3 `NOT_STARTED`（`#9`/`#10`/`#28`）分别按已签 `ADR-0044` 排期至 Stage 2（M1 退出前）与 Stage 3（M2+）。 |
| 12 | **`ENG-008`** | `PK01` (`P0`) | 开发包 DAG 及里程碑追溯 | **`PARTIAL`** | 29 个工作包（`PK00–PK17`, `LP05–LP15`）逐包聚合对齐，并配套 `M1_M15_EXECUTION_ROADMAP_BASELINE.md` | 仓库历史 Phase 0–7 目录与 v4.0 `DEVELOPMENT_DAG.yaml` 存在结构映射层，缺自动 CI DAG 校验器。 |
| 13 | **`AGX-001`** | `PK01` (`P0`) | 多对象 Agent 生命周期及联合状态 | **`PARTIAL`** | `CREATED` 拦截、`#36`/`#37` 实时 HTTP 闭环、`GAP-RLS-07b` `agent_lifecycle = 'ACTIVE'` 纵深校验全绿 | HR `TRIAL` 激活（`trial_envelope_id` 未消费）与 `opc.agent_session`（Stage 3 `0012+`）仍留归 M2+。 |
| 14 | **`AGX-015`** | `PK01` (`P0`) | 配置与会话持久化候选迁移 | **`PARTIAL`** | `0002`/`0009` 迁移与 `docs/migrations/0011_rls_candidate/` `12/12 PASS` | 缺 `opc.agent_session` 表（Stage 3）；实库 `opc_dev` 仍 `0/129` RLS（`BLK-E05`）；Manifest 缺 `allowedModels`/`memoryScopes`/`executionTiers`。 |
| 15 | **`FD-02`** | `PK01` (`P0`) | 身份唯一权威和 Run 配置固定迁移 | **`PARTIAL`** | 复合 FK、实时 DB Manifest 守卫、媒体流票据 `api_token.id` 即时 `401` 撤销、暂存 `0011` `12/12 PASS` | 实库 `opc_dev` 仍无非特权角色与强制 RLS（`BLK-E05`）；`H11` 多层策略交集与模型/记忆/执行层上限未全强制。 |
| 16 | **`FD-03`** | `PK01` (`P0`) | Agent 命令和端口统一契约 | **`PARTIAL`** | **§1.3 增量：** `BLK-E02` 交付 `OPENAPI.yaml` & `#1 CreateTask` 恢复 `14/44 VERIFIED`；`DENY` Tests A–H `8/8 + 9/9` PASS | Stage 2 `BLK-E06`/`BLK-E07`（`#32`/`#39`/`#17`/`#28`/`#5`/`onDeniedAuditFailure` 告警）与 Stage 3（`#9`/`#10`）仍未在运行态闭环。 |
| 17 | **`AUD-02`** | `PK01` (`P0`) | 基础切片显式契约与后置综合验收 | **`BLOCKED`** *(冻结)* | **§1.3 增量：** `9/9` `SEM-DEP` Founder 直签 + `ADR-0044`/`BLK-E02` Stage 1 + `RLS-PLAN-A` 决策闭环 + `M1-G07 / BLK-C01` Path B 5/5 闭合，关闭 `M1-G01`/`M1-G02` Stage 1/`M1-G07` | 实库 `0011` RLS 切库（`BLK-E05`）与 Stage 2 API 收敛留归 M1 退出前；后置综合验收仍受唯一剩余硬阻塞 `M1-G08` 阻断。 |
| 18 | **`REV-005`** | `PK02` (`P0`) | 正式威胁模型及隔离原型 | **`PARTIAL`** | **§1.3 增量：** `BLK-E03` 交付 `docs/security/THREAT_MODEL.md` + 11 新负例（`docker-sandbox` `4/97`）并获 Founder `2026-12-10T17:56Z` 批准 §9.2（闭合 `M1-G05` 受控试点） | 默认 Docker 共享宿主机内核，非信任多租户生产前强制 microVM（`RISK-03`）；`LocalExternalMcpConfigStore` 仅单机 PID 锁（`RISK-06`）；`opc_dev` `0/129` RLS（`RISK-01`）。 |
| 19 | **`FD-04`** | `PK02` (`P0`) | 第三方依赖与隔离/供应商实际探测 | **`BLOCKED`** *(冻结)* | **§1.3 增量：** `BLK-E04` 经 3 次活体实探（`$0.348092`）+ Founder `2026-12-11T05:53Z` Path 2 双轨证据正式闭合 **`M1-G06` / `G03`**（`10/10` 决定性） | 如实保留 `RISK-04` 4 项残余局限（默认 CI `0` 活体 E2E、活体 Magpie `proxyInFlightAborted=0` 由 `$0` 回环单测覆盖、`checkpoint`/`resume` 不支持、本机 Magpie 与 `F-012`）；生产 `DEV-001` 仍归 §7。 |
| 20 | **`WGT-R-008`** | `PK03` (`P1`) | 质量感知与独立验收 | **`PARTIAL`** | `VerifyStep` SoD、Wave 3 `MVP-04` 与 `BLK-E04b` 不可变 `rubric_hash` 已落地并过 `6/6` 单测 | 仅 T0 有自动独立验收，非 T0 停在 `PENDING_REVIEW`；`MVP-04` 校验器与抽检钩子待 M1 运行态接线。 |
| 21 | **`WGT-R-010`** | `PK03` (`P1`) | 权重更新置信度与漂移 | **`PARTIAL`** | Wilson 下界、冷启动与漂移回滚通过 `m6-routing-calibration.test.ts`（Push Run `#48815056521` PASS） | 100% 为 HTTP 孤岛，与 `background-runtime.ts` 实时执行链零连接，无在线漂移反馈闭环。 |
| 22 | **`INT-009`** | `PK03` (`P1`) | 权重置信度管理 | **`PARTIAL`** | Wilson 置信区间与样本量追踪通过单测与 PG16 集成测试 | 实时 Worker 与模型路由尚未消费置信区间或冷启动未知标记。 |
| 23 | **`SCH-EXT-002`** | `PK03` (`P1`) | 端到端质量预算 | **`PARTIAL`** | `transitionTask` 在 PG16 强制全部活跃步骤达 `SUCCEEDED+PASS` 方可转 `COMPLETED` | 缺少针对根任务 `acceptance_criteria` 的独立根级证据综合验收器。 |
| 24 | **`EVA-EXT-001`** | `PK03` (`P2`) | Agent 及资产贡献归因 | **`PARTIAL`** *(6 态 `IMPLEMENTED_UNVERIFIED` 保守映射)* | `getPerformanceAttributionView`、`POST /api/revenue/attribution` 与 Console 视图过合成 PG16 测试 | 零真实商业运营数据集与反事实归因实证（`Q-12`/`REAL_PRODUCTION_BUSINESS = 0`）；严禁抬升为 `VERIFIED`。 |
| 25 | **`EVA-EXT-002`** | `PK03` (`P1`) | 延迟经营反馈 | **`PARTIAL`** | 不可变 `commercial_fact` 与追加式 `commercial_reconciliation` 延迟对账通过 PG16 测试 | 纯人工 HTTP 入口，未回流路由/权重评测，无真实支付 Webhook。 |
| 26 | **`EVA-EXT-003`** | `PK03` (`P1`) | 评测覆盖与样本偏差管理 | **`PARTIAL`** | **§1.3 增量：** Wave 3 `Q-10` 已签 + `BLK-E04b` 已冻结 `protocol_hash`（`N>=30`/`>=max(50,power_N)`、`>=10%` 抽检） | 运行态非异常随机抽检采样器与真实分层样本统计执行留归 M1/M3。 |
| 27 | **`HND-019`** | `PK03` (`P1`) | 权重评测与治理：独立验证抽检/偏差区间/留出集/延迟反馈/防震荡 | **`PARTIAL`** | M3/M4/M6 单项评测校准过 PG16；`BLK-E04b` 冻结留出集与协议哈希；`BLK-C01` 已于 `ea4f41c` 完成 5/5 源签收 | 缺少实时运行态反馈环、随机抽检器运行态落地，以及 M1/M3 首个活体抓取边界 `CRAWL_DENIED` 实测（当前 `automated_ingestion_blocked = true`）。 |
| 28 | **`HND-033`** | `PK03` (`P1`) | 测试与批量影响：内核不变量与全层测试体系 | **`PARTIAL`** | **§1.3 增量：** Push Run `#48815056521` on `ea4f41c` 9/9 PASS（`111` 追踪测试/规范文件、`61/61` 集成入 CI、`unit` `40/561`、`docker-sandbox` `4/97`、`ui-e2e` `20/20`；另透明记录 PR #1 Run `#48824332452` `8/9` 偶发金丝雀竞态正在 PR #1 修复） | 默认 Push/PR CI 自动化活体模型 E2E 仍为 **`0`**；无压测/混沌测试；缺实库非特权 RLS 回归；`REAL_PRODUCTION_BUSINESS = 0`。 |
| 29 | **`HND-038`** | `PK03` (`P1`) | 对照与性能口径：A/B/C 对照、故障注入基线、数字示例非实测 | **`PARTIAL`** | 合成 PG16 A/B/C、显式 `FT-01..09`（9/9）、`BLK-E04b` 冻结协议/留出/Rubric 哈希及 `BLK-C01` 5/5 源白名单（`verified_whitelist_count = 5`）全闭环 | `experimentArmRunner`/`Evaluator` 未在 `apps/server/src/index.ts` 生产接线；自动化抓取维持 `automated_ingestion_blocked = true` 至 M1/M3 首个活体边界落地 `CRAWL_DENIED`。 |
| 30 | **`SPEC-M025`** | `PK03` (`P1`) | 独立评测、抽检与端到端验收工程契约 | **`PARTIAL`** | `BLK-E04b` 留出隔离与 `producer !== verifier` SoD 在 PG16+Docker 验证通过 | 缺少非异常随机抽检器、非 T0 自动独立验收 Agent 与根级遗漏检查。 |
| 31 | **`AGX-011`** | `PK03` (`P0`) | 20 维能力基准、来源与画像版本 | **`PARTIAL`** | `opc.capability_profile_metric` 表与指标守恒校验在 PG16 测试通过 | 缺少标准化 20 维 Agent 能力基准评测集、溯源评测脚手架与运行态实时消费。 |

### 1.3 Post-Batch-5.4.2 已核验闭环增量表（Verified Closure Delta Table — 零虚假抬升声明）

> 本表精准记录自 Batch 5.4.2 冻结快照（`0c34c9f`, `2026-12-09`）至 `ea4f41c`（`2026-12-11`）之间**已经通过独立实证闭合的子阻塞项**，同时明确说明**为何关联的原始需求仍不擅自抬升为 `VERIFIED`**：

| 闭环增量项 | 关联 M0 需求 ID | 冻结基线状态 | 已核验的实际推进与闭环实证 | 为何未将关联全需求虚抬为 `VERIFIED`（精确残余缺口） |
|---|---|---|---|---|
| **Waves 1–3 Bucket 1 签批 + `Q-13` 正式归档** | `AUD-01`, `AUD-02`, `HND-001`, `SPEC-M001` | `AUD-01`/`02`: `BLOCKED` | Founder 完成 `29/51` 原始 / `29/50 = 58.0%` 可执行 / `30/51` 槽位（`100%` Bucket 1 强制决策：`Q-13`, `Q-03`, `ADR-CORE` 7/43, `ADR-0044`, `9/9` `SEM-DEP`, `RLS-PLAN-A`, `Q-07`, `Q-06`, §5 4 配额, `Q-04`, `Q-10`, `Q-15`, `MVP-01..06`），并于 `2026-12-11` 正式归档 [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)，闭合 **`M1-G01` & `M1-G03`** | 剩余 `21` 项 M1 执行期/Wave 4（`Q-01/02/05/11`, 36 份 `ADR-REMAINING`, `MVP-07/08`, §7）未签批；完整 v4.0 基线冻结与 M0 重审仍受唯一剩余硬阻塞 `M1-G08` 阻断。 |
| **`BLK-E02` (`M1-G02` Stage 1)** | `HND-028`, `SPEC-M029`, `ENG-007`, `FD-03`, `AUD-02` | `PARTIAL` / `BLOCKED` | 提交 `17d787d` / Run `#48604707357` / CrossVerify `aud_76e4597059052ccc` `PASS`：交付正式 `ADR-0044` + 228 路由 `docs/api/OPENAPI.yaml` + `#1 CreateTask` HTTP `400` 剥离与 PG `23505` savepoint 重试保护，44-API 矩阵恢复为 **`14/27/0/3`**（`batch5-api-auth-matrix` `13/13`、`batch5-deny-audit-security` `9/9`） | Stage 2（`BLK-E06`/`BLK-E07`：`#32`/`#39`/`#17`/`#28`/`#5`/告警/`F-006`）、Stage 3（`#9`/`#10`/116 复合主键）与实库 RLS 复验（`BLK-E05`）仍未完成。 |
| **`BLK-E03` (`M1-G05` 受控试点)** | `REV-005`, `AUD-02` | `PARTIAL` / `BLOCKED` | 提交 `17d787d` + CrossVerify `aud_2872a7728143d2c9` `PASS` + Founder `2026-12-10T17:56Z` 书面批准 [`docs/security/THREAT_MODEL.md`](../security/THREAT_MODEL.md) §9.2 + 6 套件 11 项新负例（`docker-sandbox` `4/97`） | 批准严格限定受控 M0/M1 单机试点；默认 Docker 共享宿主机内核（非信任多租户生产强制 microVM，`RISK-03`），`opc_dev` 仍 `0/129` RLS（`RISK-01`）。 |
| **`BLK-E04` (`M1-G06` / `FD-04` / `G03` Path 2)** | `FD-04` | `BLOCKED` | 提交 `d0708d4` / Run `#48703203354` (`sandbox-and-probes` `69/69`) + 3 次活体实探（`$0.348092`）+ CrossVerify `aud_2663b297c821d80e`/`aud_364689217c4bc329` 人类签收 + Founder `2026-12-11T05:53Z` Path 2 双轨证据闭合 **`10/10` 决定性**（`0` `'unknown'`） | **M0 准入门禁 `M1-G06`/`G03` 已闭环**；仍须保留 `RISK-04` 4 项客观局限（默认 CI `0` 活体 E2E、活体 Magpie `proxyInFlightAborted=0` 由 `$0` 单测覆盖、`checkpoint`/`resume` 原生不支持、本机 Magpie & `F-012`）且生产 `DEV-001` 仍归 §7，故在全量 31 项重审前不擅自覆写冻结表。 |
| **`BLK-E04b` + `BLK-C01` (`M1-G07` 完整闭环)** | `WGT-R-008`, `EVA-EXT-003`, `HND-019`, `HND-038`, `SPEC-M025` | `PARTIAL` | `BLK-E04b`（`17d787d` / `aud_beea34b0e1227b57` `PASS`）：落盘 `docs/evaluation/` 不可变 RFC 8785 JCS SHA-256 哈希 + `6/6` 单测；`BLK-C01`（`ea4f41c`, `2026-12-11T15:26:00Z`）：Founder Path B 书面 `Q-15` 修订 + 人类浏览器 4 页 NVD PDF（`519,688 B`）+ IETF IPMC TLP 5.0 `CURRENT_CONFIRMED` + 5/5 源签收（**`verified_whitelist_count = 5`**，有效期 `2027-06-01`，`github-releases-ghsa` GHSA-only）→ **`M1-G07 CLOSED`** | 自动化外网抓取维持 `automated_ingestion_blocked = true` fail-closed 阻断至 M1/M3 首个活体边界落地 `CRAWL_DENIED`；运行态随机抽检器与生产 A/B/C 接线尚未落地。 |
| **最新远端 Push CI `ea4f41c` Run `#48815056521`** | `HND-033`, `HND-042` | `PARTIAL` | `ea4f41c` 取得远端 Push CI Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521)（`838s`）**9/9 PASS**（`111` 追踪测试/规范文件，`unit` `40/561`，`docker-sandbox` `4/97`，`61/61` 集成入 CI，`ai-ux-live.yml` 零触发；透明披露 PR #1 Run `#48824332452` `8/9` 偶发金丝雀时序竞态正在 PR #1 修复；保留历史 `27c2169` `#48803358247` 与 `5399b58` `#48782585199`） | 默认 CI 活体模型 E2E 为 `0`、无压测/混沌测试、缺实库非特权 RLS 回归，且唯一剩余硬阻塞 `M1-G08` 远端分支保护仍 `NOT_ACTIVE`。 |

---

## 2. M0 全部硬门禁状态（`G01`–`G04`, `E01`, `H04`, `H14`, `API-01..04`, `FG-27..29`, `M1-G08`, `M1-G09`）

> **零均分抵消规则（Strict 4-State Gate Classification）：** 每个门禁独立给出 **严格四态分级（`VERIFIED` / `PARTIAL` / `BLOCKED` / `NOT_STARTED`）** 与 **M0→M1 准入子范围处置状态**，严禁合并打分或以绿灯门禁冲抵红灯门禁。

| 门禁 ID | 门禁定义与目标 | 严格四态分级（全目标口径） | M0→M1 准入子范围状态 | 已核验实证（截至 `ea4f41c` / Push Run `#48815056521`） | 剩余缺口或后续强制门禁 |
|---|---|---|---|---|---|
| **`G01`** | 新库迁移序列、表/FK/不变量与 v4.0 13-SQL 探针 | **`PARTIAL`** | `ADMISSION DECISION CLEARED` (`RLS-PLAN-A`) | Push Run `#48815056521` `migrations` (`#150088403189`, `29s`) 11/11 PASS（129 表 / 499 FK / `0` 未授权 `0011_*`）；v4.0 13-SQL 临时库 **13/13 PASS**（97 表 / 97/97 RLS / 69-28-60 差异） | Founder 已签 `RLS-PLAN-A` 清零 `M1-G04` 决策前置；正式晋升 `0011_*` 与实库切库严格门控于 M0 关门后的 M1 加固 `BLK-E05`。 |
| **`G02`** | 非 `SUPERUSER` / `NOBYPASSRLS` + 强制 PG RLS 租户隔离 | **`PARTIAL`** | `ADMISSION DECISION CLEARED` (`RLS-PLAN-A`) | 隔离 PG16 `batch5-rls-migration-readiness` `11/11` + `m0-rls-isolation-prototype` `1/1` = **`12/12 PASS`**（Push Run `#48815056521` shard 1 PASS）；`RLS-PLAN-A` SIGNED | 实库 `opc_dev` 仍 **`0/129` RLS**、仅超级用户 `opc`；`BLK-E05`（`105/35/1` 改造 + `GAP-RLS-03` + 实库 129/129 `FORCE RLS`）为 M1 退出 / M2 准入硬阻塞。 |
| **`G03`** | 外部模型供应商与 Codex 编码运行时真实能力探测 | **`VERIFIED`** *(M0 探针准入)* | `CLOSED` (`2026-12-11T05:53Z`, Path 2) | `d0708d4` / `ea4f41c` Push CI 9/9 PASS（`sandbox-and-probes` `69/69`）+ 3 次活体实探（`$0.348092`）+ CrossVerify `aud_2663b297c821d80e`/`aud_364689217c4bc329` 人类批准 + Founder Path 2 双轨闭环 → **`10/10` 决定性（`0` `'unknown'`）** | 保留 `RISK-04` 4 项残余局限（默认 CI `0` 活体 E2E、活体 Magpie `proxyInFlightAborted=0` 由 `$0` 回环单测覆盖、`checkpoint`/`resume` 不支持、本机 Magpie 与 `F-012` at `:961`）；生产 `DEV-001` 归 §7。 |
| **`G04`** | 沙盒硬隔离实测与正式威胁模型 | **`PARTIAL`** *(全目标含生产 microVM)* | `CLOSED` (受控 M0/M1 单机试点, `2026-12-10T17:56Z`) | `docs/security/THREAT_MODEL.md` + 6 套件 11 项新负例（`docker-sandbox` `4/97` 含 live Docker `sandbox-security` `10/10`）+ CrossVerify `aud_2872a7728143d2c9` `PASS` + Founder 批准 §9.2 | 受控 M0/M1 单机试点已闭合 `M1-G05`；默认 Docker 共享宿主机 Linux 内核，非信任多租户生产前强制 microVM（Firecracker/Kata/gVisor，`RISK-03`）。 |
| **`E01`** | 干净数据库 DDL 与版本迁移可执行性 | **`PARTIAL`** | `ADMISSION DECISION CLEARED` (`RLS-PLAN-A`) | Push Run `#48815056521` `migrations` 11/11 PASS + v4.0 13-SQL `13/13 PASS` + 暂存 `0011` 候选与原子回滚 `12/12 PASS` | 正式 `migrations/0011_rls_non_superuser.sql` 依已签 `RLS-PLAN-A` 留归 M0 关门后的 M1 加固阶段 `BLK-E05`。 |
| **`H04`** | 44 入口强类型机器可读 OpenAPI / 命令契约 | **`PARTIAL`** | `CLOSED (Stage 1 — BLK-E02)` | `ADR-0044` Option A 已签 + `BLK-E02`（`aud_76e4597059052ccc` `PASS`）落盘正式 `ADR-0044` + 228 路由 `OPENAPI.yaml` + `#1 CreateTask` HTTP `400` 剥离与 PG `23505` savepoint | Stage 1 已闭合 `M1-G02`；Stage 2（`BLK-E06`/`BLK-E07`）强制于 M1 退出前闭环，Stage 3（`#9`/`#10`/116 复合主键/`account_fingerprint`）归 M2+。 |
| **`H14`** | 实库全表非特权 `FORCE RLS` 与连接池隔离 | **`PARTIAL`** | `ADMISSION DECISION CLEARED` (`RLS-PLAN-A`) | 专属 PG16 容器 `11/11` + `withIsolatedTestDb` `1/1` = **`12/12 PASS`**（Push Run `#48815056521` 延续全绿） | 实库 `opc_dev` 仍 `0/129` RLS 零触碰；按 `RLS-PLAN-A` 留归 M0 关门后的 M1 加固 `BLK-E05`（M1 退出 / M2 准入硬阻塞）。 |
| **`API-01`** | 44 入口服务端认证、主体解析与命令授权 | **`PARTIAL`** | `CLOSED (Stage 1 — 14/27/0/3)` | `batch5-api-auth-matrix.test.ts` **13/13 PASS**（Push Run `#48815056521`）；44 入口实码审计 **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`** | Stage 2（`#5`/`#17`/`#28`/`#32`/`#39`/`POST /api/logout`/`mcp-routes.ts` QA 守卫排序）与实库 RLS 复验须于 M1 退出前闭环。 |
| **`API-02`** | 租户边界隔离、`403/404` 存在性预言机与票据撤销 | **`PARTIAL`** | `CLOSED (Stage 1 — BLK-E02)` | `#1 CreateTask` HTTP `400` 剥离消除跨租户 `409` Oracle；全路径 `403/404` 齐平；媒体流 `?ticket=` 绑定 `api_token.id` 双 Token 与停用公司即时 `401` | 116 张租户表单列全局主键与 `provider_account.account_fingerprint` 全局唯一索引留归 Stage 3（`RISK-05`）；实库 `FORCE RLS` 复验归 `BLK-E05`。 |
| **`API-03`** | 职责分离（SoD）强制校验 | **`PARTIAL`** | `CLOSED (Stage 1)` | `VerifyStep`（`producer !== verifier`）、`Approval`、`ReconcileAction` DB 级与服务端 SoD 在 PG16 集成套件全绿 | Stage 2 `#32 RearmCompany`（`stopped_by_principal_id` + 保管库人工恢复主体破窗）与 `#39 PromoteMemory`（严格 `not_producer`）归 `BLK-E06`（M1 退出前）。 |
| **`API-04`** | 不可变 `ALLOW` / 回滚后 fail-closed `DENY` 审计与敏感脱敏 | **`PARTIAL`** | `CLOSED (Stage 1)` | `DENY` Tests A–H `8/8` 单测 + `9/9` PG16（`DeniedAuditPersistenceError` HTTP `500`、`ACTIVE_COMMAND_CAPTURE_ALS` Test G、`hasExplicitlyStagedTxDenial` Test H）；Kernel `readEvents()` 脱敏 `5/5` | `BLK-E07`：`apps/server/src/index.ts` `onDeniedAuditFailure` 生产告警接线与暂缓边缘项 `F-006`（`packages/shared/src/redaction.ts:165,914`）须于 M1 退出前闭环。 |
| **`FG-27`** | `PK03` 固定评测留出集、Rubric 与数据源合规白名单 | **`PARTIAL`** *(运行态随机抽检与 `CRAWL_DENIED` 处理器归 M1)* | **`CLOSED`** (`M1-G07` / `BLK-E04b` + Path B 5/5 `BLK-C01`, `2026-12-11T15:26:00Z`) | Wave 3 `Q-10`/`MVP-04`/`Q-15`/`MVP-01..03` 已签；`BLK-E04b` 冻结 RFC 8785 JCS SHA-256 哈希 + `6/6` 单测 PASS；Founder `zcking2026-cpu` 于 `2026-12-11T15:26:00Z` 签署 Path B 书面 `Q-15` 修订 + 人类浏览器 4 页 NVD API ToU PDF + IETF IPMC TLP 5.0 `CURRENT_CONFIRMED` + 5/5 源合规签收（**`verified_whitelist_count = 5`**，有效期至 `2027-06-01`） | M0 准入门禁 `M1-G07` 已闭环；自动化外网抓取继续 fail-closed 阻断，须在 M1/M3 首个活体抓取边界落地并测试 `CRAWL_DENIED` 与运行态随机抽检器。 |
| **`FG-28`** | `PK00` M0→M1 准入必签来源、语义、配额与契约冻结 | **`VERIFIED`** *(Bucket 1 准入范围)* | `CLOSED` (`M1-G01` & `M1-G03`) | Waves 1–3 全部 **`29/29` 实际签批 / `30/30` 槽位** DONE + `Q-13` 正式归档（[`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)） | 其余 21 项 M1 执行期 / Wave 4 决策归属 M1 退出前或后续阶段，不阻塞 M0→M1 准入。 |
| **`FG-29`** | `PK01` PG16 单一业务状态权威、DDL/Schema 与锁序原型 | **`VERIFIED`** *(PG16 治理与原型)* | `CLOSED` (`M1-G01`) | PG 16.16、`0000..0010`、13-SQL `13/13`、`FT-01..09`、`Q-13` Option A（`M1–M4`）、`ADR-0011`/`0016` 与 `9/9` `SEM-DEP` 全部闭环 | 诚实保留 2 条内核 `company_guard FOR UPDATE` 非 `CommandBus` 维护事务（`wakeDueWaits`, `promoteQueuedTickets`；另见 §10.3 `FOR SHARE` 诊断写交叉引用）与 `Q-13` 6 项工程风险（见 §10）。 |
| **`M1-G08`** | GitHub 远端受保护分支防绕过与 9/9 CI 锁定 | **`BLOCKED`** | **`BLOCKED` (Admin `NOT_ACTIVE`)** | `.github/BRANCH_PROTECTION.md` 6/6 JSON + 7/7 `bash -n` PASS；`2026-12-11T13:21:24Z` 实时核验完整留证 | **硬阻塞（`M1-G08`）：** 4/4 分支 `protected: false`、`rulesets: []`、4/4 `/rules/branches/*: []`、`ci.yml` 在 `main`/`fix` 返回 `404`；待管理员 `zcking2026-cpu` 执行 3 步 Mode 1。 |
| **`M1-G09`** | 最新远端 GitHub Actions 9/9 Checks 全绿且零活体自动花费 | **`VERIFIED`** | `CLOSED` (Push Run `#48815056521`) | `ea4f41c` Push CI Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) (`run_number: 22`, `app_id: 15368`, `838s`, `unit 40/561`) **9/9 `completed/success`**，`ai-ux-live.yml` 零自动触发；透明披露 PR #1 `pull_request` Run `#48824332452` `8/9` 偶发金丝雀时序竞态正在 PR #1 修复；保留 `27c2169` `#48803358247` & `5399b58` `#48782585199` | 当前 PR #1 加固与文档同步叠加于 `ea4f41c` 之上，须在提交推送后复验新远端 9/9 CI；且 CI 9/9 永不抵消唯一剩余硬阻塞 `M1-G08`。 |

---

## 3. `M1-G01` 至 `M1-G10` 完整状态总表

> **门禁汇总精确统计（Machine-Checked against [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)）：**
> - **`CLOSED` (`7/10`):** `M1-G01`, `M1-G02` (Stage 1), `M1-G03`, `M1-G05`, `M1-G06`, **`M1-G07`**, `M1-G09`
> - **`ADMISSION DECISION CLEARED` (`1/10`):** `M1-G04`（`RLS-PLAN-A` SIGNED；实库 `BLK-E05` 门控于 M0 关门后的 M1 加固阶段）
> - **`CONDITIONAL NON-BLOCKING PARTIAL` (`1/10`):** `M1-G10`（代码维持 `blockUnconfiguredOutboundDispatch: true` fail-closed 阻断期间不阻塞 M0→M1）
> - **`HARD BLOCKED` (`1/10` — 仅余仓库管理员负责；Pre-M1 工程与合规硬阻塞均已归零):** **`M1-G08`**（GitHub Branch Protection）

| Gate ID | 门禁类别 | 当前状态 | 严格四态 | 是否 M1 硬阻塞 | 责任桶 / 责任人 | 核心核验实证 | 精确解锁条件 |
|---|---|---|---|---|---|---|---|
| **`M1-G01`** | 治理冻结 | **`CLOSED`** (`2026-12-10`; `Q-13` `2026-12-11`) | `VERIFIED` *(Bucket 1)* | **NO** *(已闭环)* | Bucket 1 — Founder | Wave 1 `11/11`（`Q-13`, `Q-03` `11/16`, 7 份核心 ADR, `SEM-DEP-01..08`）+ Wave 2 `Q-07` & `SEM-DEP-09` Founder 直签（`9/9` `SEM-DEP`）+ [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md) 与 `CORE_ADR_DECISION_MATRIX.md §3.3` 互锁 | 已满足（其余 36 份 `ADR-REMAINING` 与 `Q-01/02/05/11` 归 M1 执行期）。 |
| **`M1-G02`** | API 契约 | **`CLOSED (Stage 1)`** (`17d787d` / `ea4f41c`) | `PARTIAL` *(Stage 2/3 后续)* | **NO** *(Stage 1 已闭环)* | Bucket 2 — Engineering | `ADR-0044` Option A 已签 + `BLK-E02`（`aud_76e4597059052ccc` `PASS`）：正式 `ADR-0044` + 228 路由 `docs/api/OPENAPI.yaml` + `#1 CreateTask` HTTP `400` 剥离与 PG `23505` savepoint；44-API 矩阵恢复 `14/27/0/3`（`13/13` & `9/9`） | Stage 1 已满足；Stage 2（`BLK-E06`/`E07`）强制于 M1 退出前闭环；Stage 3 归 M2+。 |
| **`M1-G03`** | 配额与预算 | **`CLOSED`** (`2026-12-10T12:28Z`) | `VERIFIED` | **NO** *(已闭环)* | Bucket 1 — Founder | Wave 2 全部 Option A：`Q-06`（每日对账 + `20%` buffer + 硬止损）、§5 四项有限配额（`max_agents=5`, `max_requests=3`, `max_queued=10`, `max_wait_ms=60000 ms`）、`MVP-05`（USD `$2/$15/$100` + `20%`）、`MVP-06`（3 失败 / `>=2.0x` 或 `net_overspend>0` / `<80%` 或安全停机）；源码缺省维持 fail-closed | 已满足。 |
| **`M1-G04`** | 数据隔离 | **`ADMISSION CLEARED`** (`RLS-PLAN-A` SIGNED) | `PARTIAL` *(实库 `0/129`)* | **NO** *(决策已清；实库 `BLK-E05` 阻塞 M1 退出/M2)* | Bucket 1 (已闭环) + Bucket 2 (M1 加固 `BLK-E05`) | Founder `2026-12-10T12:28Z` 签署 `RLS-PLAN-A`（`RLS-PLAN-B` 互斥未选）；隔离 PG16 `0011` RLS 演练 `12/12 PASS`；`opc_dev` 仍 `0/129` RLS 零触碰、`migrations/0000..0010` 未动 | M0→M1 准入决策前置已清；M0 关门后须在 M1 加固阶段完成 `BLK-E05` 实库 129/129 `FORCE RLS` 切库（M1 退出 / M2 准入硬门禁）。 |
| **`M1-G05`** | 威胁模型 | **`CLOSED`** (`2026-12-10T17:56Z`, 受控试点) | `PARTIAL` *(生产需 microVM)* | **NO** *(受控 M0/M1 试点已闭环)* | Bucket 2 + Founder | `Q-07` Option A + `docs/security/THREAT_MODEL.md` + 6 套件 11 项新负例（`docker-sandbox` `4/97`）+ CrossVerify `aud_2872a7728143d2c9` `PASS` + Founder 书面批准 §9.2 | 受控 M0/M1 单机试点已满足；非信任多租户生产前强制 Firecracker/Kata/gVisor microVM（`RISK-03`）。 |
| **`M1-G06`** | 活体探测 | **`CLOSED`** (`2026-12-11T05:53Z`, Path 2) | `VERIFIED` *(M0 探针)* | **NO** *(已闭环)* | Bucket 2 + Founder | `d0708d4`/`ea4f41c` Push CI 9/9（`sandbox-and-probes` `69/69`）+ CrossVerify `aud_2663b297c821d80e`/`aud_364689217c4bc329` 人类签收 + 3 次活体实探（`$0.348092`）+ Session #3 + Founder Path 2 `$0` 修订 → **`10/10` 决定性（`8 supported + 2 unsupported + 0 unknown`）** | 已满足（原始 Session #3 `proxyInFlightAborted=0` 如实保留；生产 `DEV-001` 仍归 §7）。 |
| **`M1-G07`** | 评测与合规 | **`CLOSED`** (`2026-12-11T15:26:00Z`, `BLK-E04b` + Path B 5/5 `BLK-C01`) | `VERIFIED` *(M0 评测与 5 源白名单)* | **NO** *(已闭环)* | Founder / Legal (`zcking2026-cpu`) | `BLK-E04b` CLOSED（`aud_beea34b0e1227b57` `PASS`, `holdout`/`protocol`/`rubric` JCS 哈希 + `6/6` 单测）；Founder 于 `2026-12-11T15:26:00Z` 签署 Path B 书面 `Q-15` 修订 + 直接人类浏览器捕获 4 页 `nvd.nist.gov/developers/terms-of-use` PDF (`15:11:21Z`) + IETF IPMC `/tlp/` 核实 TLP 5.0 `CURRENT_CONFIRMED` + 5/5 源签收（`github-releases-ghsa` 严格限定 GHSA-only），**`verified_whitelist_count = 5`**（12 份官方文件 SHA-256 全部 CI 校验，有效期至 `2027-06-01T00:00:00Z`） | 已满足（自动化外网抓取继续 fail-closed 阻断，未来 M1/M3 首个活体摄取边界须落地并测试 `CRAWL_DENIED`；冻结 `PRE_M1_EVALUATION_MANIFEST.json` 保持未篡改）。 |
| **`M1-G08`** | 远端分支保护 | **`BLOCKED`** (`NOT_ACTIVE`) | **`BLOCKED`** | **YES（硬阻塞）** | **Bucket 3 — Repo Admin (`zcking2026-cpu`)** | `2026-12-11T13:21:24Z` 实时复查：4/4 分支 `protected: false`、`rulesets: []`、4/4 `/rules/branches/*: []`、`.github/workflows/ci.yml` 在 `main` (`32154624`) 与 `fix/core-reliability-remediation` (`5b2df12f`) 均返回 `404` | 仓库管理员按 3 步顺序落地匹配完整修订（含 `ci.yml`）至双基底 → 双基底真实 PR 验证 9/9 `app_id: 15368` → 启用 Rulesets Mode 1（`bypass_actors: []`, `strict: true`）并跑通 `verify-rulesets.sh mode1` `EXIT 0` + 横幅 PR。 |
| **`M1-G09`** | CI 远端基线 | **`CLOSED`** (Push Run `#48815056521` on `ea4f41c`) | `VERIFIED` | **NO** *(基线持续闭合)* | Bucket 2 — Engineering | `ea4f41c` 取得 Push CI Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) (`run_number: 22`, `app_id: 15368`, `838s`, `unit 40/561`) **9/9 `completed/success`**，`ai-ux-live.yml` 零自动触发；透明披露 PR #1 `pull_request` Run `#48824332452` (`8/9`, Job `#150121331395` `batch3-runtime-org-ops-canary.test.ts:1075` 偶发竞态正在 PR #1 修复)；历史 `27c2169` `#48803358247` & `5399b58` `#48782585199` 保留 | 维持每笔合入/重审提交远端 9/9 全绿（零跳过、`ai-ux-live.yml` 零自动触发）；当前 PR #1 加固提交推送后需复验新 9/9 Run。 |
| **`M1-G10`** | 外部副作用渠道 | **`PARTIAL` (条件非阻塞 — Fail-Closed)** | `PARTIAL` | **NO** *(维持阻断时)* / **YES** *(若开放真外发)* | Bucket 1 — Founder (§7) | `apps/server/src/index.ts` 故意维持 `actionAdapter = undefined` / `blockUnconfiguredOutboundDispatch: true`；`ReconcileFact` HTTP/CLI 与安全负例已验证 | M1–M3 维持默认阻断期间不阻塞 M0→M1；若拟开放任意真实外发渠道，必须先在 `FOUNDER_DECISIONS.md §7` 逐渠道书面签批白名单、幂等键与 `MANUAL_REVIEW` 规程。 |

---

## 4. Founder 决策签批清单（`29/51` 原始勾选 / `29/50 = 58.0%` 可执行 / `30/51` 槽位已决）

> 权威台账：[`docs/governance/FOUNDER_DECISIONS.md`](./FOUNDER_DECISIONS.md) §§1–7（全量 `51` 复选框，`1` 项为 §6 `RLS-PLAN-B` 互斥未选槽位，故可执行签批分母为 `50`）与 [`docs/governance/FOUNDER_DECISION_WAVE_PLAN.md`](./FOUNDER_DECISION_WAVE_PLAN.md)。

### 4.1 全量 51 项四桶五分类精确核对表（`sum == 51`）

| `FOUNDER_DECISIONS.md` 原节 | 原节总数 | 桶 1 / 类别 1 (Wave 1–3 M0→M1 必签) | 桶 2 / 类别 2 (M1 执行期) | 桶 3 / 类别 3 (M2/M3 条件) | 桶 4A / 类别 4 (M5–M15 长期) | 桶 4B / 类别 5 (可延后 M4/Prod) | 已签 `[x]` | 未签 `[ ]` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **§1 核心与长期未决问题** (`Q-01..16`, `Q-L01..06`) | **22** | 7 *(`Q-13,03,07,06,04,10,15`)* | 4 *(`Q-05,01,02,11`)* | 1 *(`Q-09`)* | 6 *(`Q-L01..06`)* | 4 *(`Q-08,12,14,16`)* | **7** | **15** |
| **§2 历史语义依赖** (`SEM-DEP-01..09`) | **9** | 9 *(`SEM-DEP-01..09` 9/9 直签)* | 0 | 0 | 0 | 0 | **9** | **0** |
| **§3 ADR 审签与 `ADR-0044`** | **3** | 2 *(`ADR-CORE` [7/43] + `ADR-0044`)* | 1 *(`ADR-REMAINING` [36/43])* | 0 | 0 | 0 | **2** | **1** |
| **§4 MVP 商业契约** (`MVP-01..08`) | **8** | 6 *(`MVP-01..06`)* | 0 | 2 *(`MVP-07..08`)* | 0 | 0 | **6** | **2** |
| **§5 有限租户配额参数** | **4** | 4 *(`5 / 3 / 10 / 60000 ms`)* | 0 | 0 | 0 | 0 | **4** | **0** |
| **§6 非 Superuser + RLS** (二选一互斥) | **2** | 2 *(`RLS-PLAN-A` `[x]`; `RLS-PLAN-B` `[ ]`)* | 0 | 0 | 0 | 0 | **1** | **1** |
| **§7 生产外发 / Egress / AI 运行时** | **3** | 0 | 2 *(`SEC7-EGRESS`, `SEC7-RUNTIME`)* | 0 | 0 | 1 *(`SEC7-OUTBOUND`)* | **0** | **3** |
| **全量总计** | **51** | **30** *(实际签批 `29/29`, `100%` DONE)* | **7** *(`0/7` OPEN)* | **3** *(`0/3` OPEN)* | **6** *(`0/6` OPEN)* | **5** *(`0/5` OPEN)* | **29** | **22** *(21 待决 + 1 互斥未选)* |

### 4.2 已完成签批明细（Bucket 1 Waves 1–3 `100%` CLOSED + 4 项签后专项批准 / 正式归档）

1. **Wave 1 (`11/11` DONE, `2026-12-10T08:31Z`, commit `4fa896c`, Founder `zcking2026-cpu`)：**
   - `Q-13` Option A（PG 单一权威）、`Q-03` Option A（冻结 `11 / 16`，关闭 `CONF-V4-06`）、`ADR-CORE`（`7/43` 核心 ADR 经 `WAVE1 §3.1 Consolidated Assent` 签批：`ADR-0011`/`0035`/`0043` `Approved-as-Amended`、`ADR-0012` `Approved-with-Conditions`、`ADR-0016`/`0031`/`0032` `Approved`）、`SEM-DEP-01..08`（8/8 由 Founder 直接签批，零 M0 Lead 代签）。
2. **Wave 2 (`11/11` 实际签批 / `12/12` 槽位 DONE, `2026-12-10T12:28Z`, commit `28b1a3b`, Founder `zcking2026-cpu`)：**
   - §6 **`RLS-PLAN-A`**（`[x]` 签批，`RLS-PLAN-B` 互斥未选）、`ADR-0044` Option A（增量 `/api/*` 映射 + 反注水原则 + 全部 8 项 Stage 1 处置）、`Q-07` Option A → **`SEM-DEP-09`** Option A（Founder 直签，收齐 `9/9` `SEM-DEP` 并闭合 `M1-G01`）、`Q-06`（每日对账 + `20%` buffer + 硬止损）+ §5 4 项有限非负配额（`max_agents = 5`, `max_requests = 3`, `max_queued = 10`, `max_wait_ms = 60000 ms`；源码零硬编码，`0` = 禁止）+ `MVP-05`（USD `$2/$15/$100` + `20%` buffer）+ `MVP-06`（`3` 失败 / `>= 2.0x` 或 `net_overspend > 0` / `< 80%` 或安全停机；共同闭合 `M1-G03`）。
3. **Wave 3 (`7/7` DONE, `2026-12-10T14:26Z`, Founder `zcking2026-cpu`)：**
   - `Q-04`（Option A + 单独窄范围探针专用 `Q-07` 隔离例外，单会话 `$5.00` / 单项 `<= $2.00` / `maxRequests <= 20`）、`Q-10` → `MVP-04`（双层隔离留出、Pilot `N >= 30` / Confirmatory `N >= max(50, power_N)`、`>= 80%` 底线、`-200 bps` / `-500 bps` 非劣效、`>= 10%` 抽检、5 维 Rubric 与单终态 `VerifyStep` SoD）、`Q-15` → `MVP-01..03`（Fail-Closed 数据权利政策、`oss-ai-infra-brief`、5 候选源 + `BLK-C01` 默认 `Pre-M1 Hard Gate`、双成对 `brief.json`+`brief.md` 契约）。
4. **签后补充批准 #1 — `docs/security/THREAT_MODEL.md §9.2`（`2026-12-10T17:56Z`, `zcking2026-cpu`）：**
   - 直接书面批准受控 M0/M1 单机试点威胁模型范围，闭合 `BLK-E03` / `M1-G05`，保留生产多租户前 microVM（`RISK-03`）与 M1 加固 `BLK-E05` 实库 RLS 门禁（`RISK-01`）。
5. **签后补充批准 #2 — `Q-04` Path 2 `$0` 额外花费 `cancel` 准则修订（`2026-12-11T05:53Z`, commit `448acd8`, `zcking2026-cpu`）：**
   - 显式书面批准以双轨实证（Live Session #3 `blk-e04-0912c947-a1f` `241 ms` 死亡/零后写/`unresolvedSpend=false`/`billingUnresolved=false`/`0` 孤儿/`0` 泄漏 + `$0` 宿主机代理回环单测 `sandbox-and-probes.test.ts` `69/69 PASS`）将 `cancel` 结案为 `supported`（Path 2 修订），闭合 `BLK-E04` / `M1-G06` / `FD-04` / `G03`（`10/10` 决定性；原始 Session #3 `proxyInFlightAborted=0` 如实保留且运行器代码零削弱）。
6. **签后正式归档 #3 — `Q-13` Option A（Scope `M1–M4`, Supplementary Instructions: `None`, commit `5399b58`, [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md)）：**
   - **双记录诚实溯源（零伪造签名/OAuth 证明）：** 独立归档 Founder 在 ChatGPT 对话中的显式批准（本会话提交归档时间 `2026-12-11T10:41:28Z`, transcript step `17391`；原 ChatGPT 对话未另导出平台时间戳），与先前 `2026-12-10T08:31Z`（`4fa896c`）Wave 1 交互确认分列记录；明确无加密 PGP/SSH 签名或自动化 GitHub OAuth 身份证明。
   - **仓内权威 `ADR-0016`（[`CORE_ADR_DECISION_MATRIX.md` §3.3](./CORE_ADR_DECISION_MATRIX.md#L90)，4 项约束条款）：** 原始上游草案仅存外部只读归档 `OPC-OS-v4.0.0-draft/architecture/adr/0016.md`（`sha256: 9fe19130c0ddfbee0018401459e01ff9e57f5bd5b4780d80a8c619cac2f27b4a`，未改动，零编造 `docs/adr/ADR-0016*` 路径）：(1) PostgreSQL 为 `M1–M4` 唯一持久化工作流业务状态权威（覆盖全部 13 个状态域与 6 项核心机制）；(2) Temporal 不得作为第二任务、预算或授权权威；(3) 任何外部编排仅可调用经授权的幂等 OPC OS 命令（`CommandBus`）；(4) 未来引入 Temporal 必须另立独立 ADR 并获 Founder 显式批准。
   - **8 项显式范围外排除（Out-of-Scope Exclusions）：** `Q-13` 批准明确**不**授权：(1) RLS 迁移 `0011`；(2) 修改 `opc_dev`；(3) 生产数据库角色切换；(4) 生产部署；(5) 外部副作用；(6) Temporal 集成；(7) M1 准入；(8) 自动批准 `Q-03`、其他 ADR 或 `SEM-DEP` 项。
7. **签后补充批准 #4 — `BLK-C01` Path B 书面 `Q-15` 采集政策修订与 5/5 源合规签收（`2026-12-11T15:26:00Z`, commit `ea4f41c`, `zcking2026-cpu`）：**
   - Founder 签署 [`BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md#path-b-q15-intake-amendment-2026-12-11`](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md#path-b-q15-intake-amendment-2026-12-11)，亲手经人类浏览器捕获 4 页 NVD API ToU PDF（`519,688 B`, `15:11:21Z`, 零 Cloudflare 绕过），归档 IETF IPMC `/tlp/` 核实 TLP 5.0 仍为 `CURRENT_CONFIRMED`，完成全部 5/5 `MVP-02` 源签收（**`verified_whitelist_count = 5`**，有效期至 `2027-06-01T00:00:00Z`，`github-releases-ghsa` 严格限定 GHSA-only；活体自动化抓取维持 `automated_ingestion_blocked = true` fail-closed 阻断至 M1/M3 首个活体边界落地 `CRAWL_DENIED`），正式闭合 **`M1-G07`**。

### 4.3 剩余 21 项未签批决策清单（`0/21` 已签，21 项待签 — 均不阻塞 M0→M1 准入）

- **类别 2 — M1 执行期范围（`7` 项，M1 退出 / 完整 v4.0 基线冻结前必签）：** `Q-01`（历史转录不可恢复标注）、`Q-02`（`WGT-R-*` 重建别名入基线）、`Q-05`（`UNKNOWN` 线性化对账 SOP 容忍度）、`Q-11`（知识撤销与备份保留 SLA）、`ADR-REMAINING`（其余 `36/43` 份 ADR 逐份裁定 `Approved`/`Amended`/`Deferred(M2+)`）、`SEC7-EGRESS`（确认沙盒全量维持 `--network=none`）、`SEC7-RUNTIME`（生产 Codex `DEV-001` 与神经 Embedding 选型）。
- **类别 3 — M2/M3 条件性决策（`3` 项）：** `Q-09`（M3 神经 Embedding 供应商与中文检索消融门槛）、`MVP-07`（人工审阅分钟折算费率）、`MVP-08`（Founder 缺席预授权细则，当前默认 fail-closed 挂起 `WAITING_APPROVAL`）。
- **类别 4 — M5–M15 长期条件决策（`6` 项，无 M4 实绩与独立 ADR 前禁止启动）：** `Q-L01` (M5)、`Q-L02` (M6/M12)、`Q-L03` (M8/M13)、`Q-L04` (M9/M10)、`Q-L05` (M7/M14)、`Q-L06` (M15)。
- **类别 5 — 可延后 M4 / Prod / 触发决策（`5` 项）：** `Q-08`（M4 部署规模与 SLO/RTO/RPO）、`Q-12`（M4 有界真实商业试点）、`Q-14`（Prod 跨主机外部单调 `recovery_epoch` 锚）、`Q-16`（Phase B/C/D 触发式立项）、`SEC7-OUTBOUND`（生产 `ExternalActionAdapterPort` 外发授权 — 对应条件门禁 `M1-G10`，维持阻断期间不阻塞 M0–M3）。

---

## 5. 数据库迁移与 RLS 证据

| 维度 | 当前实测事实（截至 `ea4f41c` / Push Run `#48815056521`） | 治理约束与证据锚点 |
|---|---|---|
| **活跃迁移序列（不可变）** | `migrations/0000_phase0_meta.sql` .. `migrations/0010_orchestration_clarification_replan.sql`（**11/11 份迁移**，**`129`** 张 `opc.*` 基础表，**`499`** 条复合租户 FK，`50` 张表受 `protect_immutable_fact()` 保护，**`0`** 份未授权 `0011_*`） | Push Run `#48815056521` `migrations` Job `#150088403189`（`29s`, `completed/success`）；`scripts/verify-migrations.mjs` 强制 `founder_sec6_guard: 0 unapproved 0011_*`；M0 阶段严禁改动既有 `0000..0010`。 |
| **本地实库 `opc_dev` 状态** | PG `16.16`（`pgvector 0.8.7`），唯一非系统角色仍为超级用户 `opc`（`rolsuper=t, rolbypassrls=t`）；**`0/129` 表启用 RLS**（`relrowsecurity = f`, `0` 条 `pg_policies`） | 全程零触碰，严禁在 M0 正式关门前执行 `0011` 切库或破坏性重建（`RISK-01`）。 |
| **v4.0.0 13-SQL 临时库探针** | 全部 **13/13 PASS**（生成 `97` 表、`97/97` RLS、`97` Policy、`104` Trigger）；与仓库 `0000..0010`（129 表）对照为 **`69` 共享 / `28` 仅 v4.0 / `60` 仅仓库 M5–M7 与 Founder-Desk 表** | 硬数据证明**严禁**在现有库重放 v4.0 13-SQL（会直接丢失 60 张既有表），直接支撑已签 `RLS-PLAN-A`（`EV-09`）。 |
| **暂存 `0011` RLS 候选与回滚演练** | [`docs/migrations/0011_rls_candidate/`](../migrations/0011_rls_candidate/)（`0011_rls_non_superuser_candidate.sql` + `0011_rls_non_superuser_rollback.sql`）在一次性 PG16 容器与隔离临时库取得 **`12/12 PASS`**（`batch5-rls-migration-readiness.test.ts` **`11/11`** + `m0-rls-isolation-prototype.test.ts` **`1/1`**，并已在远端 Push CI Run `#48815056521` shard 1 持续 PASS） | 完整验证 129/129 `ENABLE + FORCE RLS`、4 组非超级用户角色（`opc_app`/`opc_runtime` `NOSUPERUSER NOBYPASSRLS NOINHERIT`、`opc_migrator`/`opc_recovery` `NOSUPERUSER BYPASSRLS`）、精确 GUC `app.company_id`、`GAP-RLS-01`（12 函数 `search_path = pg_catalog, pg_temp` + `REVOKE TEMP`）、`GAP-RLS-02`（原子单 `DO` 回滚 + 属主守卫 + `pg_default_acl` 零残留 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁）、`GAP-RLS-06`（`opc_recovery` `42501`）、`GAP-RLS-07b`（`agent_lifecycle = 'ACTIVE'`）与 `F-006` 默认函数 ACL。 |
| **已签 `RLS-PLAN-A` 与 `BLK-E05` 排期** | Founder `2026-12-10T12:28Z` 签署 **`RLS-PLAN-A`**（清除 `M1-G04` M0→M1 准入决策前置），将实库切库 **`BLK-E05`** 严格门控至 **M0 正式关门后的 M1 加固阶段**（M1 退出 / M2 准入强制硬阻塞） | `BLK-E05` 精确工程清单（详查 [`RLS_FOUNDER_DECISION_PACKAGE.md`](./RLS_FOUNDER_DECISION_PACKAGE.md)）：**`105`** 处直连 `*.query`（含 `background-runtime.ts` `67` 处 [含 4 多行 `:5193`, `:6014`, `:8819` 写, `:9786`] 与 `founder-threads-routes.ts:1914,1968`）、**`35`** 处 `withTransaction` → `withTenantTransaction(..., companyId)`、**`1`** 处原始 `pool.connect()`（`packages/evolution/src/evolution-pipeline.ts:3866-3946`, `:3877`）、`hydratePromotedToolsFromDb` `runtimePool` 分离、多租户公平调度两阶段按公司扇出，以及 **`GAP-RLS-03`**（`replay-and-recovery.ts:4945,5974` 恢复目标空库校验 + `opc.capability_eval_order_seq` 序列同步）。 |

---

## 6. 安全测试与 CrossVerify 交叉审查摘要

### 6.1 核心安全测试实证汇总（`ea4f41c` / Push Run `#48815056521`）

| 安全审查与验证域 | 自动化实证结果 | 覆盖核心安全控制与显式保留边界 |
|---|---|---|
| **`CommandBus` `DENY` 审计并发与 fail-closed 加固（Tests A–H）** | 单测 [`packages/kernel/test/bus-denied-audit.test.ts`](../../packages/kernel/test/bus-denied-audit.test.ts) **`8/8 PASS`** + PG16 集成 [`tests/integration/batch5-deny-audit-security.test.ts`](../../tests/integration/batch5-deny-audit-security.test.ts) **`9/9 PASS`** + [`packages/shared/test/redaction.test.ts`](../../packages/shared/test/redaction.test.ts) **`5/5 PASS`** | 覆盖双公司并发零污染（Test A）、嵌套回滚保留外层拒绝（Test B）、HTTP/领域目标保留（Test C）、`opc.audit_log` 写入故障回滚并抛 `DeniedAuditPersistenceError` HTTP `500`（Test D）、重抛与脱离 Promise 去重（Tests E–F）、`ACTIVE_COMMAND_CAPTURE_ALS` 同主体重叠 `Promise.all` 隔离（Test G）、`hasExplicitlyStagedTxDenial` 优先权（Test H）及 Kernel `readEvents()` 引号/转义感知脱敏。**保留边界：** `onDeniedAuditFailure` 生产告警与 `F-006`（`redaction.ts:165,914`）归 Stage 2 `BLK-E07`。 |
| **44 入口 API 授权矩阵与契约固化（`API-01..04` / `BLK-E02`）** | **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED = 44/44`**（[`batch5-api-auth-matrix.test.ts`](../../tests/integration/batch5-api-auth-matrix.test.ts) **`13/13 PASS`** + [`openapi-and-adr0044.test.ts`](../../tests/unit/openapi-and-adr0044.test.ts) PASS） | 正式落盘 [`ADR-0044`](../adr/ADR-0044-api-authorization-and-route-mapping.md) 与 228 路由 [`docs/api/OPENAPI.yaml`](../api/OPENAPI.yaml)；实施 `#1 CreateTask` HTTP `400` 剥离调用方 `taskId`/`stepId` + PG `23505` savepoint 重试/耗尽保护消除跨租户 `409` Oracle；全路径 `403/404` 存在性预言机收口；媒体流 `?ticket=` 绑定 `api_token.id` 双 Token 与停用公司即时 `401` 撤销。 |
| **威胁模型与硬化沙盒隔离（`BLK-E03` / `M1-G05`）** | `docker-sandbox` **`4/4` 文件 `97/97` 测试 PASS**（含 live Linux Docker [`sandbox-security.test.ts`](../../tests/integration/sandbox-security.test.ts) **`10/10`** & [`sandbox-and-probes.test.ts`](../../packages/gateway/test/sandbox-and-probes.test.ts) **`69/69`**） | [`docs/security/THREAT_MODEL.md`](../security/THREAT_MODEL.md) 覆盖 4 信任域与 12 类 v4.0.0 威胁，新增 6 套件 11 项安全负例，获 Founder `2026-12-10T17:56Z` 书面批准 §9.2（严格限定受控 M0/M1 单机试点，保留非信任多租户生产 microVM 门禁 `RISK-03`）。 |
| **`BLK-E04` 活体 Codex 探针与双轨闭环（`M1-G06` / `FD-04` / `G03`）** | 3 次 Founder 授权活体会话累计实结 **`$0.348092`**（峰值敞口 **`$0.443042`** `< 9%` of `$5.00` 硬帽）+ `$0` 宿主机代理回环单测 **`69/69 PASS`** | 镜像 `opc-local/codex:0.172.0-linux-x64`（`sha256:d34c82f7...`）、`--internal` 断网 + 硬化 TCP 中继 + `CodexProbeMeteredProxy`；Session #3 `blk-e04-0912c947-a1f`（`$0.153782`, `49882 ms`, `241 ms` 死亡, `0` 孤儿, `0` 泄漏，原始 `proxyInFlightAborted=0` 与修订前 `conclusiveZeroUnknown=false` 如实保留）+ Founder `2026-12-11T05:53Z` Path 2 双轨证据闭环 **`10/10` 决定性**（`8 supported + 2 unsupported + 0 unknown`；唯一延期窄边界 `F-012` at `codex-live-probe.ts:961`）。 |

### 6.2 历史 CrossVerify 交叉审查链与本次 6 角色审查归档指针

- **历史已完结 CrossVerify 审计谱系（全链可追溯）：**
  - Batch 5.4.1：`aud_2bdda2c65c345707`（`F-001`..`F-005` `FIXED` + 人类签收，延期 `F-006` at `redaction.ts:165,914`）
  - Waves 1 & 3 决策包：`aud_8ff79f982e232ff1`（`PASS`）、`aud_d5abee3f8a10e3a5`（`VERIFIED / PASS`）
  - Pre-M1 Phase 1：`aud_76e4597059052ccc`（`BLK-E02` **`PASS`**）、`aud_2872a7728143d2c9`（`BLK-E03` **`PASS`**）、`aud_beea34b0e1227b57`（`BLK-E04b` **`PASS`**）
  - Pre-M1 Phase 2：`aud_2663b297c821d80e`（代码审计 26/27 修复，延期窄边界 `F-012` at `codex-live-probe.ts:961`）与 `aud_364689217c4bc329`（文档审计 0 CRIT/HIGH/LOW）均于 `2026-12-11T03:04Z` 获 `zcking2026-cpu` 显式人类签收。
- **M0 Final Closure Prep 专属六角色独立 CrossVerify 交叉审查裁决（历史审查快照 — 已于 `27c2169` 入库，先于 `ea4f41c` `M1-G07 / BLK-C01` 闭环；跨家族模型 `gpt-sol62` `codex/gpt-6.2-sol` / `openai` 对抗 `host_family: google`）：**
  - 完整六角色审查实录、多轮技术辩论记录与逐项修正对照表详见同期发布归档文档 **[`docs/governance/M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md)**。
  - **Audit 1（`aud_46ec913426cadeba` — 架构与数据库双角色 Arch + DB）：** `0 CRIT / 5 HIGH / 5 MEDIUM / 0 LOW` → 主模型裁决 **`dec_abe47060203f`（`ACCEPT`）** — 全部 **10/10** 项发现已落地修复（含 `Q-13` 两条内核 `company_guard FOR UPDATE` 维护事务作用域界定、补齐 `wakeDueWaits` 双调用点与 `FOR SHARE` 诊断写交叉引用等）。
  - **Audit 2（`aud_c0a3e689aef530ae` — 安全与合规双角色 Sec + Comp）：** `0 CRIT / 2 HIGH / 5 MEDIUM / 0 LOW` + 多轮 `verify_discuss` 辩论 **`thr_90b0a926a542888c`**（方案 **`prop_47202f2ebba3dbe8`** 收敛）→ 主模型裁决 **`dec_e4511ef4efaa`（`PARTIAL_ACCEPT`）**：
    - `F-002`..`F-006` 全部接受并修复（含 5 源快照缺口确定性 `3/1/1` 分层、区分当前结构性阻断与未来 `CRAWL_DENIED` 运行态错误契约等）；
    - `F-001` 以**双权威预审初采（preliminary pre-review capture）+ `Q-15` 双路径人类重采或副署修订门禁**（Path A 默认独立重采 vs Path B 核验并副署 `Q-15` 采纳修订，两路径均强制人工浏览器保存 NVD API ToU）收敛闭环；
    - `F-007` 矩阵正文已修正，其余 OpenAPI `200` 描述文案打磨显式延后至 Stage 2 `BLK-E06`。
  - **Audit 3（`aud_92aa9673f92522b6` — 工程与治理双角色 Eng + Gov）：** `0 CRIT / 2 HIGH / 3 MEDIUM / 1 LOW` → 主模型裁决 **`dec_bcc981f3aa53`（`ACCEPT`）** — 全部 **6/6** 项发现已落地修复（含本节审查实录回填、§11 `PRE_M1_EVALUATION_MANIFEST.json` 冻结快照不可变边界与 `M0_STATUS_INDEX.json`/`BLK_C01_REVIEW_MANIFEST.json` 过渡安全校验、`API_AUTHORIZATION_GAP_PLAN.md` Wave 2 历史快照取代横幅，以及 `FOUNDER_DECISION_WAVE_PLAN.md` 列头与 `0/21` 消歧）。

---

## 7. GitHub Actions 远端 CI 运行记录

### 7.1 当前最新已核验远端 Push CI 基线：Run `#48815056521`（Pre-Change Verified Baseline `ea4f41c`）

- **Workflow / Run:** [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) (`CI`, `run_number: 22`, `event: push`) — **[Run `#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521)**
- **Verified Commit SHA:** `ea4f41cf984951fc819d69298840758a92841b36` (`ea4f41c`, `feat/v4-realignment-stage0-m0`)
- **Check App Identity:** GitHub Actions（`app_slug: "github-actions"`, **`app_id: 15368`**）
- **UTC Window & Wall-Clock:** `2026-12-11T15:34:22Z` → `2026-12-11T15:48:20Z`（墙钟总耗时 **`13m 58s / 838s`**）
- **Outcome:** **9/9 Checks `completed/success`**（零跳过、零 `--passWithNoTests`）
- **Live Spend Guard:** [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 保持 **零自动触发**（`workflow_runs_for_sha = 2` [Push Run `#48815056521` + PR #1 `pull_request` Run `#48824332452`]，默认 CI 外部活体模型花费 `$0`）
- **Test Inventory on `ea4f41c`:** 全仓 **`111`** 份追踪测试/规范文件（`31` `packages/*/test/*.test.ts` + `9` `tests/unit/*.test.ts` [含 `tests/unit/m0-governance-status-index.test.ts`] + `61` `tests/integration/*.test.ts` + `7` `tests/e2e/*.test.ts` + `3` `tests/browser/*.spec.ts`，`61/61` 集成文件 100% 入网 CI；`unit` `40/40` 文件 / `561/561` 测试）。
- **透明披露 PR #1 `pull_request` 运行实录（`ea4f41c`）：** 同 SHA `ea4f41c` 在 PR #1 触发的 Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452)（`run_number: 23`, `event: pull_request`, `app_id: 15368`, UTC `2026-12-11T16:23:07Z–16:30:45Z`, `458s`, `ai-ux-live.yml` 零自动触发）录得 **`8/9`**——其中 `pg-integration (core-governance-and-batch5)` Job `#150121331395`（`455s`）在 `batch3-runtime-org-ops-canary.test.ts:1075` 命中偶发金丝雀时序竞态，已在当前 PR #1 加固批次中修复，待推送后由下一轮 CI 全绿复验。

| # | Check Context（精确必检名） | Job ID | App ID | 耗时 | 实测结论 |
|---:|---|---:|---:|---:|---|
| 1 | `console` | `#150088402612` | `15368` | `27s` | **`completed/success`** |
| 2 | `docker-sandbox` | `#150088403139` | `15368` | `28s` | **`completed/success`** |
| 3 | `unit` | `#150088403091` | `15368` | `29s` | **`completed/success`** |
| 4 | `migrations` | `#150088403189` | `15368` | `29s` | **`completed/success`** |
| 5 | `typecheck` | `#150088403374` | `15368` | `38s` | **`completed/success`** |
| 6 | `e2e` | `#150088402956` | `15368` | `138s` (`2m 18s`) | **`completed/success`** |
| 7 | `pg-integration (m1-to-m7-suites)` | `#150088403133` | `15368` | `393s` (`6m 33s`) | **`completed/success`** |
| 8 | `pg-integration (core-governance-and-batch5)` | `#150088403088` | `15368` | `471s` (`7m 51s`) | **`completed/success`** |
| 9 | `ui-e2e` | `#150088403162` | `15368` | `836s` (`13m 56s`) | **`completed/success`** |

### 7.2 完整历史远端 CI 谱系（`#48824332452` / `#48815056521` 回溯至 `#48055042577`，保留全部历史失败实录）

| 批次 / 阶段 | Commit SHA | GitHub Actions Run ID | 结果 | 关键说明 |
|---|---|---|---|---|
| **PR #1 `pull_request` 实录 *(偶发竞态修复中)*** | `ea4f41c` | [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452) (`#23`) | **8/9 FAIL** *(如实保留)* | `2026-12-11T16:23:07Z–16:30:45Z` (`458s`)；`pg-integration (core-governance-and-batch5)` Job `#150121331395` 命中 `batch3-runtime-org-ops-canary.test.ts:1075` 偶发金丝雀时序竞态，正在当前 PR #1 修复 |
| **M1-G07 / BLK-C01 Closure *(最新已验 Push CI 基线)*** | **`ea4f41c`** | [**`#48815056521`**](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) (`#22`) | **9/9 PASS** | `2026-12-11T15:34:22Z–15:48:20Z` (`838s`)；Founder Path B `Q-15` 修订 + 人类 NVD PDF + 5/5 签收闭环 `M1-G07`（`7/10` CLOSED），`unit` `40/561`，`111` 追踪测试文件，`ai-ux-live.yml` 零触发 |
| **M0 Closure Prep (`M0_STATUS_INDEX` & CrossVerify)** | `27c2169` | [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247) | **9/9 PASS** | `2026-12-11T14:32:03Z–14:40:22Z` (`499s`)；M0 收口准备包、状态索引、CrossVerify 裁决报告与 `m0-governance-status-index.test.ts`（`unit` `40/561`） |
| **Q-13 Formalization *(历史前序基线)*** | `5399b58` | [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) (`#20`) | **9/9 PASS** | `2026-12-11T12:27:48Z–12:36:23Z` (`515s`)；`Q-13`/`ADR-0016` 正式归档，`110` 测试文件，`unit` `39/555`，`ai-ux-live.yml` 零触发 |
| **Pre-M1 Phase 2.1 (`Q-04` Path 2)** | `448acd8` | [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) | **9/9 PASS** | `2026-12-11T06:36:45Z–06:44:06Z`；Founder Path 2 闭环 `BLK-E04`/`M1-G06`（6/10 闭合） |
| **Pre-M1 Phase 2 (`BLK-E03`/`BLK-E04`)** | `d0708d4` | [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) | **9/9 PASS** | `2026-12-11T03:05:41Z–03:12:07Z`；`unit` `39/555`、`docker-sandbox` `4/97`（`sandbox-and-probes` `69/69` & `sandbox-security` `10/10`） |
| **Pre-M1 Phase 1 (`BLK-E02/E03/E04b`)** | `17d787d` | [`#48604707357`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48604707357) | **9/9 PASS** | `2026-12-10T17:29:08Z–17:37:01Z`；`ADR-0044`/`OPENAPI.yaml`/`#1` HTTP `400`、`THREAT_MODEL.md`、`BLK-E04b` 哈希 |
| **Wave 3 Prep** | `cd154d9` | [`#48563130306`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48563130306) | **9/9 PASS** | `2026-12-10T14:02:53Z–14:10:43Z`；Wave 3 决策准备包 |
| **Wave 2 Sign-Off Mirror** | `28b1a3b` | [`#48551826666`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48551826666) | **9/9 PASS** | Wave 2 All-Option-A 签批镜像（闭合 `M1-G01`/`M1-G03`，清零 `M1-G04` 决策） |
| **Wave 2 Prep** | `cdd1efb` | [`#48537133309`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48537133309) | **9/9 PASS** | Wave 2 决策准备包 |
| **Wave 1 Sign-Off Mirror** | `4fa896c` | [`#48509443383`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48509443383) | **9/9 PASS** | Wave 1 `11/11` 签批镜像 |
| **Wave 1 Prep / Docs Sync** | `d029372` / `ed51f73` / `e5c6d27` | [`#48501338984`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48501338984) / [`#48473467905`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48473467905) / [`#48455195079`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48455195079) | **9/9 PASS** | Wave 1 决策就绪与 Batch 5.4.2 治理文档同步 |
| **Batch 5.4.1** | `0c34c9f` | [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`#8`) | **9/9 PASS** | `DENY` Tests A–H、脱敏、Oracle、暂存 `0011` `pg_temp`/属主门禁，shard 1 扩至 21 文件（`61/61` 集成入 CI） |
| **Batch 5.4** | `d0cd59c` | [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) | **9/9 PASS** | 44 API 加固、`0011` 暂存 DR 演练、shard 1 扩至 20 文件 |
| **Batch 5.3.1** | `ce8aee2` | [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) | **9/9 PASS** | 根治 Provider RPM/TPM 锁后时钟滚动窗竞态与 `READ_ONLY`/`SAFE_STOP` 预留清理 |
| **Batch 5.3 *(历史失败实录)*** | `2e3a8c2` | [`#48208520032`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48208520032) | **FAIL** *(如实保留)* | `pg-integration (m1-to-m7-suites)` 暴露 `m1-budget-and-quota.test.ts` 滚动窗竞态失败（由 `ce8aee2` 根治） |
| **Batch 5.2** | `7ad7671` | Run `#4` | **9/9 PASS** | 首次接入 `ui-e2e` Playwright/WCAG 门禁并全绿 |
| **Batch 5.1** | `4abf589` | `#48055042577` (`#2`) | **8/8 PASS** | 首批干净 `ubuntu-latest` Runner 全绿（修复 Linux Docker `--cap-drop=ALL` UID:GID；接入 `ui-e2e` 前） |

> [!IMPORTANT]
> **反均分铁律声明：** 连续远端 CI **9/9 PASS** 仅代表自动化静态/单元/隔离容器回归持续健康（`M1-G09` CLOSED），**绝不**单独关闭 M0，亦**绝不**替代唯一剩余的管理员远端分支保护激活（`M1-G08`）、实库 `opc_dev` RLS 切库（`BLK-E05`）或真实生产商业实证（`REAL_PRODUCTION_BUSINESS = 0`；注：`M1-G07 / BLK-C01` 已另行经由 Founder Path B 书面签收独立闭合）。

---

## 8. GitHub Branch Protection 实际配置证据

### 8.1 最新实时远端核验快照（`2026-12-11T13:21:24Z` UTC — `NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`）

于 **`2026-12-11T13:21:24Z` UTC**（`2026-12-11T13:21:24.260Z`）对仓库 `zcking2026-cpu/opc-os` 全部 6 个保护/规则端点及双目标基底分支 `.github/workflows/ci.yml` 存在性完成新鲜实时核验，结果确认 **`M1-G08` 仍严格处于硬阻塞态 `NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**：

| 实时探测端点 / 检查项（`2026-12-11T13:21:24Z` UTC） | 实测响应 | 治理判定 |
|---|---|---|
| `GET /repos/zcking2026-cpu/opc-os/branches`（全量 4/4 分支：`main` `32154624`, `fix/core-reliability-remediation` `5b2df12f`, `feat/v4-realignment-stage0-m0` 实查时为 `5399b581` [随后推进至 `27c2169` → `ea4f41cf`], `feat/magpie-codex-models` `70fb634e`） | 全部 **4/4** 分支 **`"protected": false`** | **`NOT_ACTIVE`**（无 Classic Branch Protection，无生效 Rulesets） |
| `GET /repos/zcking2026-cpu/opc-os/rulesets` | **`[]`**（`0` rulesets） | **`NOT_ACTIVE`** |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/{main, fix%2F..., feat%2Fv4-..., feat%2Fmagpie-...}`（全部 4/4 分支） | 全部 **4/4** 返回 **`[]`** | **`NOT_ACTIVE`** |
| `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=main` (`32154624`) | **`HTTP 404 Not Found`** | 基底分支缺失 CI 工作流及配套脚本/测试，提前开保护必致死锁 |
| `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=fix/core-reliability-remediation` (`5b2df12f`) | **`HTTP 404 Not Found`** | 基底分支缺失 CI 工作流及配套脚本/测试，提前开保护必致死锁 |

### 8.2 仓库管理员 `zcking2026-cpu` 强制三步 Mode 1 执行摘要（完整载荷见 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)）

> 本仓库唯一管理员与协作者为 **`zcking2026-cpu`**（`role_name: "admin"`），工程代理与 MCP 工具无分支保护/Rulesets 写权限，须由管理员按以下严格防死锁顺序亲自执行：

1. **Step 1（先落地完整匹配修订，防 PR 检查死锁）：** 在开启保护**之前**，先将来自 `feat/v4-realignment-stage0-m0` 且已获远端 9/9 绿灯的完整匹配修订（含 `.github/workflows/ci.yml`、全部被调 `package.json` 脚本、`scripts/verify-migrations.mjs`、`scripts/verify-console.mjs` 及 61/61 集成与夹具）合入 **`main`** 与 **`fix/core-reliability-remediation`**。
2. **Step 2（双基底真实 PR 核验 9/9 `app_id: 15368`）：** 分别向 `main` 与 `fix/core-reliability-remediation` 发起真实 PR，确认 GitHub Actions（**`app_id: 15368`**）在两条基底上均准确上报全部 9/9 精确上下文（`typecheck`, `console`, `unit`, `migrations`, `docker-sandbox`, `pg-integration (core-governance-and-batch5)`, `pg-integration (m1-to-m7-suites)`, `e2e`, `ui-e2e`），且 `.github/workflows/ai-ux-live.yml` **绝不**加入必检。
3. **Step 3（激活 Option A Rulesets Mode 1 + `verify-rulesets.sh mode1` `EXIT 0` + 状态横幅 PR）：** 执行 `.github/BRANCH_PROTECTION.md §4.1` 启用 **Mode 1**（`enforcement: "active"`, **`bypass_actors: []`**, 9/9 检查锁定 **`integration_id: 15368`**, **`strict_required_status_checks_policy: true`**, `required_approving_review_count: 0` 防单人自批死锁, `required_review_thread_resolution: true`，禁直推/禁强推/禁删分支），立即运行 §7.1 **`bash verify-rulesets.sh mode1`** 取得 **`EXIT 0`**，实测管理员直推被拒并吊销临时 PAT，随后通过 PR 更新状态横幅与 §7.3 签收记录（未来第 2 位人类维护者加入后立即落地 6 路径 `.github/CODEOWNERS` 并升至 Mode 2）。

---

## 9. 合规材料归档证据（`M1-G07 / BLK-C01` + `BLK-E04b`）

### 9.1 `BLK-E04b` 评测协议、留出集与 Rubric 不可变哈希（**`CLOSED`** — `17d787d` / `aud_beea34b0e1227b57` `PASS`）

权威清单：[`docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json`](../evaluation/PRE_M1_EVALUATION_MANIFEST.json)（不可变冻结的 `BLK-E04b` Pre-M1 评测快照，RFC 8785 JCS + 小写 64 位十六进制 SHA-256，由 [`tests/unit/blk-e04b-evaluation-integrity.test.ts`](../../tests/unit/blk-e04b-evaluation-integrity.test.ts) **6/6** 完整性单测锁定；`BLK-C01` 签收时**严禁改动**本冻结清单，见 §11）：

| 序位 | 工件角色 | 仓库路径 | Schema Version | 不可变 RFC 8785 JCS SHA-256 |
|---:|---|---|---|---|
| 1 | `m1_offline_holdout` | `docs/evaluation/m1-offline-holdout.v1.json` | `opc.eval.holdout.v1` | `c09fcccc62948dafd7da7814fb82a5fc4d2a7122820bf9e2ef3bfc6fffc98ccf` |
| 2 | `q10_evaluation_protocol` | `docs/evaluation/q10-evaluation-protocol.v1.json` | `opc.eval.protocol.v1` | `f4f303bcb91db9130aef7c38eb8c5a346e9fc5b6fb97f5235adf0249279fd36f` |
| 3 | `mvp04_rubric` | `docs/evaluation/mvp04-rubric.v1.json` | `opc.eval.rubric.v1` | `096d672dccb8803799929a47ed64c3ad5f6cf19f16f235265c0c95a49604a9d9` |

- 锁定数值门禁：`topic_domain = oss-ai-infra-brief`、`pass_floor_bps = 8000`（`>= 80.0%`）、`max_allowed_regression_bps = 200`（`-200 bps` 点估计）、`lcb_95_max_regression_bps = 500`（`-500 bps` 95% LCB），兼容 `opc.experiment`（`migrations/0003:948-962`）。

### 9.2 `BLK-C01` 五源合规材料归档与签收总表（**`CLOSED` — `5/5 VERIFIED`, `verified_whitelist_count = 5`**, 入库 `ea4f41c`，复审有效期至 `2027-06-01T00:00:00Z`）

> **权威签收包与机器清单：** [`docs/compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md`](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md) · [`docs/compliance/BLK_C01_REVIEW_MANIFEST.json`](../compliance/BLK_C01_REVIEW_MANIFEST.json)（预审制备 `2026-12-11T13:26:00Z`；Founder Path B 签收闭环 `2026-12-11T15:26:00Z`）。
> **双权威边界与 `Q-15` Path B 人工收口执行摘要（`A2:F-001` 收敛决议已落地执行）：** 先前依 `2026-12-11` Founder 指令收集的 **10** 份预审初采 HTML 文件（`0` 个目标数据 Feed 接口被访问、`0` 次 Cloudflare 挑战绕过、`0` 项私自推断商用授权）已按 `A2:F-001` 双路径门禁中的 **Path B（核验采纳路径）** 完成人工收口——由 Founder `zcking2026-cpu` 逐项核验 URL、正文与 SHA-256 并签署书面 `Q-15` 采集政策修订，同时履行两路径共同强制项（使用个人浏览器手工保存 4 页 `https://nvd.nist.gov/developers/terms-of-use` PDF 并登记 SHA-256，零 Cloudflare/SPA 绕过），并补录 IETF IPMC 官方页。
> **合规闭环结果（`2026-12-11T15:26:00Z` — 5/5 源 `VERIFIED`，零缺口，零删减）：**
> - Founder `zcking2026-cpu` 已于 `2026-12-11T15:26:00Z` 签署 [Path B 书面 `Q-15` 采集政策修订](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md#path-b-q15-intake-amendment-2026-12-11)，并在个人浏览器直接捕获 4 页 `https://nvd.nist.gov/developers/terms-of-use` PDF（`15:11:21Z`，零 Cloudflare 绕过），同步归档 IETF IPMC 官方页 `https://www.ietf-ipm.org/tlp/` 确认 TLP 5.0 仍为 `CURRENT_CONFIRMED`，完成全部 **5/5** `MVP-02` 源正式签收（**`verified_whitelist_count = 5`**、**`sources_human_legal_verified = 5`**、复审有效期至 **`2027-06-01T00:00:00Z`**、`M1-G07 = CLOSED`）。
> - **当前结构性阻断与未来 `CRAWL_DENIED` 错误契约保持不变：** 虽然 5 源合规白名单已获批，但所有 5 个 `source-rights.json` 仍强制维持 `automated_ingestion_authorized: false` 且 `automated_ingestion_blocked: true`（当前仓内 `0` 个实时自动化外网抓取器落地），未来首个 M1/M3 外部摄取边界落地时必须强制实施并测试 `CRAWL_DENIED` 运行态门禁；同时冻结快照 [`PRE_M1_EVALUATION_MANIFEST.json`](../evaluation/PRE_M1_EVALUATION_MANIFEST.json) 全程零篡改。

#### (a) 全部 5 源已签收合规状态与绑定范围（`5/5 VERIFIED`，有效期至 `2027-06-01`）

| # | `source_id` | 已签收文件 (`source-rights.json`) | 当前法务状态 | 已归档官方文件数 / 缺口 | 已签署的强制许可边界与条件 |
|---:|---|---|---|---:|---|
| 1 | **`nist-nvd-cve-v2`** | [`sources/nist-nvd-cve-v2/source-rights.json`](../compliance/sources/nist-nvd-cve-v2/source-rights.json) | **`VERIFIED` (`APPROVED`)** | `2` / `0` | 已由人类浏览器直接捕获 4 页 `nvd.nist.gov/developers/terms-of-use` PDF（零绕过）；强制显著展示 `"This product uses the NVD API but is not endorsed or certified by the NVD."`、修改后不得仍署名为 NVD、API Key 严禁共享、遵守公开限速，第三方/CNA CVE 文本仅作事实摘要。 |
| 2 | **`cisa-kev-catalog`** | [`sources/cisa-kev-catalog/source-rights.json`](../compliance/sources/cisa-kev-catalog/source-rights.json) | **`VERIFIED` (`APPROVED`)** | `3` / `0` | 严格限定中立事实性 KEV 引用，严禁商业宣传、暗示 CISA/DHS 背书或使用徽标，不照抄外部第三方厂商公告；礼貌轮询 `<= 1x/hour`。 |
| 3 | **`github-releases-ghsa`** | [`sources/github-releases-ghsa/source-rights.json`](../compliance/sources/github-releases-ghsa/source-rights.json) | **`VERIFIED` (`APPROVED`)** | `2` / `0` | **严格限定 GHSA-only（`/advisories`，`CC-BY-4.0`，署名 `https://github.com/advisories`）**；非 GHSA 仓库 Release Notes 显式排除；严禁原始 API 转售与用户 PII 采集（GitHub ToS Section H）。 |
| 4 | **`arxiv-cc-by-oai`** | [`sources/arxiv-cc-by-oai/source-rights.json`](../compliance/sources/arxiv-cc-by-oai/source-rights.json) | **`VERIFIED` (`APPROVED`)** | `2` / `0` | 仅限 `CC0 1.0` 描述性元数据与逐篇核验为 `CC-BY-4.0`/`CC0-1.0` 的记录；全文 PDF/源码及 `CC-BY-NC-*`/`arXiv 1.0` 严格 fail-closed 排除；全局硬限速 **`<= 1 req / 3s, 1 connection`**。 |
| 5 | **`ietf-rfc-index`** | [`sources/ietf-rfc-index/source-rights.json`](../compliance/sources/ietf-rfc-index/source-rights.json) | **`VERIFIED` (`APPROVED`)** | `3` / `0` | 已归档 IETF IPMC `/tlp/` 状态页确认 TLP 6.0 尚为草案、**TLP 5.0 维持 `CURRENT_CONFIRMED`**；仅限 `rfc-index.xml` 书目元数据 + 原创评述（严禁标准流程外 RFC 正文衍生品，2015 前/Pre-5378 仅作引用）。 |

#### (b) 全部 12 份已校验官方 ToS/许可原文归档 SHA-256 与字节长度全表（Path B Verified + 人类 NVD PDF）

| # | `source_id` | 归档文件路径（`docs/compliance/...`） | 字节长度 | SHA-256（小写 64-Hex） | 官方原文 URL |
|---:|---|---|---:|---|---|
| 1 | `nist-nvd-cve-v2` | [`sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nist-copyright.html`](../compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nist-copyright.html) *(已脱敏 `<head>` 非法律 Drupal 地图组件令牌以遵守 GitHub Push Protection，法律正文零改动；原始响应 `94,062 B` / `c31693e3...`)* | `94,035` | `a0742a9d1801677568480c5b5a9ed31feeddbc074796bfd2cea5cb682610115a` | `https://www.nist.gov/open/copyright-fair-use-and-licensing-statements-srd-data-software-and-technical-series-publications` |
| 2 | `nist-nvd-cve-v2` | [`sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.pdf`](../compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.pdf) *(人类浏览器 4 页 Print-to-PDF 直接捕获，2026-12-11T15:11:21Z)* | `519,688` | `16a679da190a08087ee3701a0ba039e19565eaf64b0bf45082f9cfa35f5b61e8` | `https://nvd.nist.gov/developers/terms-of-use` |
| 3 | `cisa-kev-catalog` | [`sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-terms-use.html`](../compliance/sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-terms-use.html) | `55,313` | `b6d62935c1f241a01cfc78a12a1ec027ac133384acb39dac8f7c565dde9d9b52` | `https://www.cisa.gov/terms-use` |
| 4 | `cisa-kev-catalog` | [`sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-linking-policy.html`](../compliance/sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-linking-policy.html) | `53,632` | `b0705b4393e1049492d43603b78f64b456903361a97421efd634a9042d700d46` | `https://www.cisa.gov/linking-policy` |
| 5 | `cisa-kev-catalog` | [`sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-website-policies.html`](../compliance/sources/cisa-kev-catalog/tos-snapshot-2026-12-11-cisa-website-policies.html) | `61,533` | `4c4a0158263e269c0faff5ff499e4f473667b7af8a9021edac329091f674edf3` | `https://www.cisa.gov/website-privacy-policy` |
| 6 | `github-releases-ghsa` | [`sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-tos.html`](../compliance/sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-tos.html) | `374,185` | `945448f1d567ab4f281789711f186657c0b6938bb897c7b9d755802519075e4b` | `https://docs.github.com/en/site-policy/github-terms/github-terms-of-service` |
| 7 | `github-releases-ghsa` | [`sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-additional-terms.html`](../compliance/sources/github-releases-ghsa/tos-snapshot-2026-12-11-github-additional-terms.html) | `200,282` | `23f761b40368f33a995d100384a4e24bc04463e09ba98db4e79f35f8c751f387` | `https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features` |
| 8 | `arxiv-cc-by-oai` | [`sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-api-tou.html`](../compliance/sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-api-tou.html) | `84,988` | `2fe6f8d90802452678a0cd97d9416b9f04fa21faace271773a5aa170ba72e6fd` | `https://info.arxiv.org/help/api/tou.html` |
| 9 | `arxiv-cc-by-oai` | [`sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-license.html`](../compliance/sources/arxiv-cc-by-oai/tos-snapshot-2026-12-11-arxiv-license.html) | `101,096` | `1313b975dfedaa773f87a7330d8ee20f5ebcc4411a6a9398f5cc1a94dcc0c450` | `https://info.arxiv.org/help/license/index.html` |
| 10 | `ietf-rfc-index` | [`sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-tlp-5.html`](../compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-tlp-5.html) | `71,299` | `c2679e5f020e3fc717d44ee4bffd3e650ba0a1df4f2b146a42e03dbe2a201afd` | `https://trustee.ietf.org/documents/trust-legal-provisions/tlp-5/` |
| 11 | `ietf-rfc-index` | [`sources/ietf-rfc-index/tos-snapshot-2026-12-11-rfc-editor-about.html`](../compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-11-rfc-editor-about.html) | `86,458` | `2628d0860bb761dd158fc00c05ea9c97e9bc7a0185c1c4ba74a2ba65de33cc69` | `https://www.rfc-editor.org/about/` |
| 12 | `ietf-rfc-index` | [`sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html`](../compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html) *(IETF IPMC 官方状态页，确认 TLP 6.0 仍为草案)* | `20,097` | `f40669b220d25decd01f6c0f3ef7f597645c12d8d096295f9ccc81aaab0c9ef5` | `https://www.ietf-ipm.org/tlp/` |

---

## 10. 未解决问题与必须保留的残余风险

> **强制透明红线：** 在对应根除条件真正实证落地前，以下 7 项基础残余风险（`RISK-01`..`RISK-07`）、6 项 `Q-13`/`ADR-0016` 架构固有工程风险、2 条内核 `company_guard FOR UPDATE` 非 `CommandBus` 维护事务披露（并交叉引用 `FOR SHARE` 诊断写）及 3 项后 M0 加固工程包（`BLK-E05`/`E06`/`E07`）**必须**持续完整披露，绝不可删减、降级或掩盖。

### 10.1 七大基础残余风险台账（`RISK-01`–`RISK-07`）

| 风险 ID | 严重级别 | 必须保留的客观事实 | 精确根除条件与门禁 |
|---|---|---|---|
| **`RISK-01`** | **CRITICAL** | 实库 `opc_dev` 仍为 **`0/129` RLS**、仅超级用户 `opc`（单层应用 `WHERE` 防线）；`Q-13` 亦不授权 `0011` 切库 | M0 关门后于 M1 加固阶段执行 `BLK-E05`（已签 `RLS-PLAN-A` 实库 129/129 `FORCE RLS` 切库，M1 退出 / M2 准入硬阻塞）。 |
| **`RISK-02`** | **HIGH** | 远端 4/4 分支仍 **`protected: false`**、`rulesets: []`、`ci.yml` 在 `main`/`fix` 返回 `404`（无平台防直推/防强推硬屏障） | 仓库管理员完成 Bucket 3 全部 3 步 Mode 1 激活且 `verify-rulesets.sh mode1` 返回 `EXIT 0`（闭环 `M1-G08`）。 |
| **`RISK-03`** | **HIGH** | 默认 Docker 共享宿主机 Linux 内核（`THREAT_MODEL.md` 仅获受控 M0/M1 单机试点批准），未证防容器逃逸强隔离 | 试点 Linux 宿主机强制专用非 root OS 用户；非信任多租户生产前强制落地 Firecracker/Kata/gVisor microVM 并获新 Founder 签批。 |
| **`RISK-04`** | **HIGH** | 虽 `BLK-E04`/`M1-G06` 已于 `2026-12-11T05:53Z` 经 Path 2 闭合，仍保留 4 项客观局限：(1) 默认 CI `0` 条活体模型 E2E；(2) 活体 Magpie 未实捕中流中止（原始 `proxyInFlightAborted=0` 如实保留，由 `$0` 回环单测覆盖）；(3) `codex-cli 0.172.0` 原生不支持 `checkpoint`/`resume`；(4) 仅基于本机 Magpie 且无状态探针无 `SR-08` 持久预写，并延期窄边界 `F-012`（`codex-live-probe.ts:961`） | 生产级 Codex 编码运行时须获 Founder 签批 §7 `DEV-001`（补齐 `SR-08` 持久预写），并于 M1 退出前补齐受控预算 `E12` 活体回归。 |
| **`RISK-05`** | **MEDIUM** | 不可变既有迁移中 **`116`** 张租户表仍采用单列全局主键 `PK (id)`、`opc.provider_account.account_fingerprint` 仍为全局唯一索引，且 `BLK-E07` 延期项尚未落地 | Stage 2（M1 退出前）闭环 `BLK-E06` Stage 2 与 `BLK-E07`；Stage 3（M2+）完成复合主键 `(company_id, id)` 与 `(company_id, account_fingerprint)` 迁移。 |
| **`RISK-06`** | **MEDIUM** | `LocalExternalMcpConfigStore`（`packages/gateway/src/mcp/external-mcp-config-store.ts`）采用单机本地活 PID 锁文件，**不具备**跨主机 / NFS / SMB 分布式锁能力（并留存 2 项 Batch 5 Option 1 极窄竞态边界） | 多主机水平扩展前迁移至 PostgreSQL 分布式配置表与数据库锁协调。 |
| **`RISK-07`** | **CRITICAL** | **`REAL_PRODUCTION_BUSINESS = 0`**：生产 `actionAdapter = undefined`（fail-closed）、无跨机外部 `recovery_epoch` 锚与实测 RTO/RPO（`Q-08`/`Q-14`）、活体自动化摄取仍维持 `automated_ingestion_blocked = true`（虽 `BLK-C01` 5/5 源合规白名单已签收）、无真实客户与第三方安全审计 | 依次完成 M1–M4 全量门禁、运行时 `CRAWL_DENIED` 摄取边界测试与 Founder 商业上线书面签批，严禁越级上线。 |

### 10.2 `Q-13` / `ADR-0016` 单一 PostgreSQL 权威必留 6 项工程风险

| # | 工程风险项 | 当前现实与代码/门禁锚点 | 必需缓解与门禁里程碑 |
|---:|---|---|---|
| 1 | **`company_guard` 锁争用** | 单公司核心写与只读 `QueryAuthorizedView` 均获取 `opc.company_guard FOR UPDATE`，零生产高并发/p99 压测基准 | `Q-08` (`FD-09`) 压测验证；如确需扩容，按 `ADR-0016` 另立经压测验证的细粒度锁拆分 ADR。 |
| 2 | **长事务持锁时长** | 模型/工具/外网/沙盒 I/O 误入 `company_guard` 事务将造成同公司写锁级联阻塞 | 严守三阶段 `Admit → 外部执行 → Observe` 短事务纪律，同时显式保留当前事务内本地恢复权威读 `CommandBus.#assertExternalRecoveryAuthorityInTx`（[`packages/kernel/src/bus.ts:832`](../../packages/kernel/src/bus.ts#L832)，本地 `FileExternalEpochAnchor` per `THREAT_MODEL.md:150`）。 |
| 3 | **PostgreSQL 可用性** | 单一状态权威下 PG 主库不可用或连接耗尽直接阻塞任务执行与 fail-closed 审计写入 | `BLK-E07` 接入 `onDeniedAuditFailure` 生产告警；M4/Prod 前按 `Q-08`/`Q-14` 建立受管 HA、连接池上限与实测 RTO/RPO。 |
| 4 | **Outbox 投递语义** | `opc.outbox_event`（`events.ts`）为至少一次（at-least-once）游标消费；死表 `opc.inbox_receipt`（`0001:195`）当前 `0` 运行态调用方 | 强制下游消费者与任何外部编排严格幂等（`ADR-0016` 条款 3）；在 M1/M2 明确 `opc.inbox_receipt` 启用或正式退役。 |
| 5 | **外部动作 `UNKNOWN` 对账** | 外部世界独立事实与提交/停机线性化窗口导致超时/崩溃后转入 `UNKNOWN` 占槽 | 保持生产 `actionAdapter` fail-closed 阻断（`M1-G10`）；启用前完成 `Q-05` 对账 SOP 与 `ADR-0043` 必达外部副作用完成谓词核对。 |
| 6 | **跨主机 Recovery Epoch 锚（`Q-14`）** | 当前 `FileExternalEpochAnchor`（`replay-and-recovery.ts:943-1629`）仅限单机本地文件系统，无法防跨机灾备旧站点脑裂复活 | 生产部署前落地跨主机/共识单调外部 `recovery_epoch` 锚并完成多节点旧站点隔离实演（`Q-14`）。 |

### 10.3 内核 `company_guard FOR UPDATE` 非 `CommandBus` 维护事务披露与后 M0 工程包（`BLK-E05` / `BLK-E06` / `BLK-E07`）

- **2 条内核 `company_guard FOR UPDATE` 受保护非 `CommandBus` 短维护事务（精准限定作用域，如实披露，零粉饰）：**
  1. **`wakeDueWaits`** — [`packages/kernel/src/services/waits.ts:572,578-579`](../../packages/kernel/src/services/waits.ts#L572)（`withTransaction` + `lockCompanyGuard FOR UPDATE`，显式遵守 `guard.stopped` 与 `SAFE_STOP`/`READ_ONLY` 冻结；运行态存在**两处**真实调用点：[`apps/server/src/background-runtime.ts:3480`](../../apps/server/src/background-runtime.ts#L3480) 周期性 housekeeping 巡检唤醒，**以及** [`apps/server/src/background-runtime.ts:7184`](../../apps/server/src/background-runtime.ts#L7184) 过期 setup-claim 恢复路径即时唤醒；迁入 `CommandBus` `#17 WakeStep` 归入 Stage 2 `BLK-E06`）；
  2. **`promoteQueuedTickets`** — [`packages/kernel/src/services/quota-queue.ts:2758,2769-2770`](../../packages/kernel/src/services/quota-queue.ts#L2758)（`withTransaction` + `lockCompanyGuard FOR UPDATE`，由 [`apps/server/src/background-runtime.ts:3492-3527`](../../apps/server/src/background-runtime.ts#L3492-L3527) 于 `:3518` 调用）。
- **另附非 `FOR UPDATE` 后台诊断写交叉引用（`A1:F-006` 边界完整性）：** [`apps/server/src/background-runtime.ts:11732,11794`](../../apps/server/src/background-runtime.ts#L11732-L11794) 在独立 `withTransaction` 中对 `opc.company_guard` 获取 **`FOR SHARE`**（随后锁定 `opc.step FOR UPDATE` 并校验状态/版本 CAS 与无活跃租约），仅写入诊断字段 `opc.step.blocked_reason`（不推进工作流状态机，故不归入上述 2 条内核 `company_guard FOR UPDATE` 维护事务，单列交叉引用以确保完整透明）。
- **后 M0 强制工程收口包（不阻塞 M0→M1 准入，强制于 M1 退出 / M2 准入前闭环）：**
  - **`BLK-E05`（M1 加固阶段实库 `0011` RLS 切库）：** 按已签 `RLS-PLAN-A` 完成 `105` `*.query` / `35` `withTransaction` / `1` `pool.connect()`（`evolution-pipeline.ts:3866-3946`）改造 + `runtimePool` 分离 + 公平两阶段扇出 + `GAP-RLS-03` + 协调晋升 `migrations/0011_rls_non_superuser.sql` 与实库 129/129 `FORCE RLS` 回归；
  - **`BLK-E06`（Stage 2 M1 退出前 + Stage 3 M2+）：** Stage 2 完成 `#32 RearmCompany`（`stopped_by_principal_id` + 保管库人工恢复主体破窗）、`#39 PromoteMemory`（严格 `not_producer`）、`#17 WakeStep` 迁入 `CommandBus`、`#28 CloseEnvelope`（内核内部）、`#5 ActivatePlanRevision`/`replanTask` 收敛至 `lca-router.ts`、`POST /api/logout` 与 `mcp-routes.ts:1072-1112` QA 守卫排序；Stage 3（M2+）承接 `#9`/`#10`（`0012+` `opc.agent_session`）、116 租户表复合主键与 `provider_account(company_id, account_fingerprint)`；
  - **`BLK-E07`（Stage 2 M1 退出前）：** 在 `apps/server/src/index.ts` 接入 `onDeniedAuditFailure`（`bus.ts:309,778,1317`）生产值班告警，并收口 `aud_2bdda2c65c345707` 暂缓边缘项 `F-006`（`packages/shared/src/redaction.ts:165,914`）。

---

## 11. M1 启动硬准入条件（`Re-Audit & Admission Gate`）

> **铁律：** 唯有以下 **5 项准入闭环动作全部完成**（其中硬阻塞 1 `M1-G07 / BLK-C01` 已于 `2026-12-11T15:26:00Z` 闭环，当前仅余 **1 项唯一仓库管理员硬阻塞 `M1-G08`** + 复验 + 重审 + Founder 书面准入），方可将状态由 `M0 NOT_CLOSED / DO NOT ENTER M1` 切换为 `M0 CLOSED / M1 ADMITTED`：

- [x] **硬阻塞 1 — 关闭 `M1-G07 / BLK-C01`（已完成 `2026-12-11T15:26:00Z`，人类 Founder `zcking2026-cpu`）：**
  1. **人类浏览器补齐 NVD API ToU：** Founder 已直接保存 4 页 [`tos-snapshot-2026-12-11-nvd-api-tou.pdf`](../compliance/sources/nist-nvd-cve-v2/tos-snapshot-2026-12-11-nvd-api-tou.pdf)（`519,688 B`，SHA-256 `16a679da190a08087ee3701a0ba039e19565eaf64b0bf45082f9cfa35f5b61e8`，零 Cloudflare 绕过）；
  2. **完成 `Q-15` Path B 书面修订 + IETF IPMC 核实：** 已在 [`BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md`](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md#path-b-q15-intake-amendment-2026-12-11) 落盘 Path B 书面 `Q-15` 采集修订，并归档 [`tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html`](../compliance/sources/ietf-rfc-index/tos-snapshot-2026-12-11-ietf-ipmc-tlp-status.html) 确认 TLP 5.0 为 `CURRENT_CONFIRMED`；
  3. **5/5 源签收落盘且冻结 `BLK-E04b` 快照未篡改：** 全部 5 源 `source-rights.json`、`BLK_C01_REVIEW_MANIFEST.json` 与 `M0_STATUS_INDEX.json` 已更新为 `VERIFIED`（`verified_whitelist_count = 5`，有效期 `2027-06-01T00:00:00Z`；`github-releases-ghsa` 严格限定 GHSA-only；活体自动抓取维持 fail-closed 阻断）。
- [ ] **硬阻塞 2 — 关闭 `M1-G08`（仓库管理员 `zcking2026-cpu` 专属执行）：**
  1. 将匹配的完整远端绿灯修订（含 `.github/workflows/ci.yml` 及全部配套脚本/测试/夹具）合并落地至 `main` 与 `fix/core-reliability-remediation`；
  2. 分别对 `main` 与 `fix/core-reliability-remediation` 发起真实 PR，实证 GitHub Actions（`app_id: 15368`）9/9 精确必检上下文全部 `completed/success`（`ai-ux-live.yml` 零入必检）；
  3. 激活 **Option A Repository Rulesets Mode 1**（推荐：`bypass_actors: []`、`strict: true`、9/9 锁定 `integration_id: 15368`、`required_approving_review_count: 0`、`required_review_thread_resolution: true`，运行 `.github/BRANCH_PROTECTION.md §7.1` **`verify-rulesets.sh mode1`** 取得 **`EXIT 0`**）**或** 备选 **Option B Classic Branch Protection Mode 1**（`enforce_admins: true`、`"restrictions": null`、9/9 `app_id: 15368`，运行 `.github/BRANCH_PROTECTION.md §7.2` **`verify-classic.sh mode1`** 取得 **`EXIT 0`**），完成双受保基线（`main` 与 `fix/core-reliability-remediation`）有效规则回读、受控非空提交的保护拒收验证、常规 PR 合入验证与临时 PAT 吊销，并在 `M0_STATUS_INDEX.json` 回填 `enforcement_mechanism`（`"rulesets"` 或 `"classic"`）、`verified_protected_bases` 与 `mode1_readback_verified: true`。
- [ ] **准入复验 3 — 收口提交后远端 CI 9/9 PASS 与状态迁移锁步校验（`A3:F-002`）：**
  - 完成上述唯一剩余硬阻塞 `M1-G08` 收口及 `M0_STATUS_INDEX.json` 更新提交推送后，取得最新远端 GitHub Actions **9/9 Checks `completed/success`**（`app_id: 15368`，`.github/workflows/ai-ux-live.yml` 零自动触发），且 [`tests/unit/blk-e04b-evaluation-integrity.test.ts`](../../tests/unit/blk-e04b-evaluation-integrity.test.ts)、[`tests/unit/m0-governance-status-index.test.ts`](../../tests/unit/m0-governance-status-index.test.ts) 与 [`M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md) 全绿一致。
  - **门禁关闭状态迁移与冻结快照不可变规则（Gate-Closure Transition Clarity）：**
    1. [`docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json`](../evaluation/PRE_M1_EVALUATION_MANIFEST.json) 是**不可变冻结的 `BLK-E04b` Pre-M1 评测快照**，其 `verified_whitelist_count = 0` 忠实记录 `BLK-E04b` 冻结时点的历史状态，并由 [`tests/unit/blk-e04b-evaluation-integrity.test.ts`](../../tests/unit/blk-e04b-evaluation-integrity.test.ts) 持续钉死校验——**`BLK-C01` 人类签收闭环时严禁修改该冻结文件**；
    2. 签收后的**现行动态合规与门禁状态迁移**统一记录在 [`docs/compliance/BLK_C01_REVIEW_MANIFEST.json`](../compliance/BLK_C01_REVIEW_MANIFEST.json) 与 [`docs/governance/M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)，并由 [`tests/unit/m0-governance-status-index.test.ts`](../../tests/unit/m0-governance-status-index.test.ts) 实施**迁移安全（transition-safe）校验**——即对阻断态与有效签收闭环态均执行基于磁盘实证的 fail-closed 不变量校验，既绝不放行无签收假闭环，亦绝不会错误拒收合法的人类签收闭环。
- [ ] **准入复验 4 — Post-Closure M0 重审（Zero Average-Score Offsetting）：**
  - 召开正式 M0 关门复审，确认 `M1-G01`–`M1-G09` 全部达 `CLOSED` / `ADMISSION CLEARED`、`M1-G10` 保持 fail-closed、Bucket 4 全部残余风险（`RISK-01`..`07` + `Q-13` 6 项工程风险）完整透明保留，且在正式关门前 `opc_dev`（`0/129` RLS）与活跃 `migrations/0000..0010` 全程零触碰。
- [ ] **准入签批 5 — Founder 显式书面 M1 准入批准：**
  - 由 Founder（`zcking2026-cpu`）亲自发出正式书面 M0 关门与 M1 启动批准指令（**严禁任何工程代理自行宣告 M0 关门或自动进入 M1**）。

---

## 12. M1 正式执行阶段工作范围边界

> **全局路线图权威锚点：** 完整 M1–M15 里程碑依赖、准入/退出门禁与条件启动墙见 **[`docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md)**。在正式通过 §11 全部准入条件启动 M1 后，M1 工作范围严格收敛于以下三大受控边界与一道不可逾越的隔离墙：

### 12.1 M1 核心交付范围：10 项确定性内核能力（`PK04`–`PK09`, 132 项需求 — 1:1 对齐 [`M1_M15_EXECUTION_ROADMAP_BASELINE.md` §2.1](./M1_M15_EXECUTION_ROADMAP_BASELINE.md)）

全部运行于已签批的 **PostgreSQL 16 单一工作流业务状态权威**（`Q-13` / `ADR-0016`）之上（M1 绝非仅管理面板或简单对话壳，而是事务化多步骤 Agent 执行内核）：

1. **持久化任务执行（Task / Run / Step / DAG / Plan）：** `opc.task`/`run`/`step`/`step_dependency`/`plan_version`、RFC 8785 幂等回执与单调状态迁移（`BLK-E06` `#5 ActivatePlanRevision` 收敛至 `lca-router.ts`）；
2. **多步骤 `AgentHarness` 执行引擎：** 双通道非阻塞并发运行态、L1–L6 上下文分层、`LoopDetector`、三阶段 `Admit → Handoff → Observe`、每次工具调用实时 DB Manifest/授权/租约重查与 `BLK-E05` 后台 `67` 处查询 / `runtimePool` / `evolution-pipeline.ts:3866-3946` 改造；
3. **多 Agent 任务协作（M1 有界并行与 SoD）：** DAG 跨独立主体并行执行、`opc.step_result` DB 级 `producer !== verifier` SoD、`Q-10`/`MVP-04` 确定性 T0 D2/D4/D5 校验器与 `>= 10%` 随机抽检抑制钩子；
4. **Agent 生命周期管理接口（治理、编译与凭据）：** 无模型自举、`principal.agent_lifecycle` 唯一权威、`#33`–`#37` 治理路由、`CREATED` 拦截、`POST /api/logout` 令牌撤销与 `0011` `resolve_bearer_token_rls` 纵深校验；
5. **预算、配额与并发队列控制：** `MicroUsd` BigInt 信封守恒（`cap = free + delegated + held + risk + actual`）、已签 `5/3/10/60000 ms` 有限配额（缺策 fail-closed）、锁后 `clock_timestamp()` RPM/TPM 滚动窗守恒、`$2/$15/$100 + 20%` buffer、`MVP-06` 自动熔断与 Stage 2 `#28 CloseEnvelope`（内核内部）；
6. **可靠的暂停、恢复与失败处理：** 三重纪元围栏（`step.epoch`, `stop_epoch`, `recovery_epoch`）、`HANDOFF_MARKED → UNKNOWN` 与 `ReconcileFact` 对账、`FT-01..09` 故障门禁、Stage 2 `#32 RearmCompany`（`0012_rearm_company_sod.sql` + 保管库恢复主体破窗）与 `#17 WakeStep` 迁入 `CommandBus`、`GAP-RLS-03` 空库校验与序列同步；
7. **审批与人类介入机制（HITL & SoD）：** `ApproveAction` RFC 8785 `params_hash` 与 `not_requester` SoD、`P1`/`P2` 注意力收件箱、缺席默认 fail-closed `WAITING_APPROVAL`、Stage 2 `#39 PromoteMemory` 严格 `not_producer`、`mcp-routes.ts:1072-1112` QA 守卫排序，并维持 `M1-G10` 默认外发阻断；
8. **Founder Console（治理、审批与交付可观测工作台）：** 鉴权 REST/SSE 工作台（`ui-e2e` 20/20 WCAG 2.1 AA）、补齐 `POST /api/actions/:id/reconcile` 操作界面与 `brief.json`+`brief.md` / 5 维 Rubric 视图，并在实库 `0011` `opc_app_svc` 下全量回归；
9. **完整事件追踪与不可变审计：** 单调 `event_seq`、`opc.outbox_event`、`opc.audit_log`、`DENY` Tests A–H、Kernel `readEvents()` 脱敏，以及 `BLK-E07`（`apps/server/src/index.ts` `onDeniedAuditFailure` 生产告警接线 + `redaction.ts:165,914` `F-006` 收口）；
10. **真实端到端任务交付（Vertical Closure & `E12`）：** `opc.artifact_version` + `LocalArtifactStore` 不可变哈希、`MVP-03` `opc.mvp.brief.v1` 成对 `brief.json`+`brief.md` 联合 SHA-256 校验、Mode 1 离线合成垂直闭环（`--network=none`）及在 `$2/$15/$100` 硬帽内的受控预算 opt-in 活体模型 `E12` 回归。

### 12.2 M1 加固阶段强制收口项（M1 退出 / M2 准入硬门禁）

- **`BLK-E05`（已签 `RLS-PLAN-A`）：** 实库 129/129 `ENABLE + FORCE RLS` 协调晋升（`migrations/0011_rls_non_superuser.sql`、`105/35/1` 入口改造、`runtimePool` 分离、公平分扇出、`GAP-RLS-03`、非特权角色切换及全仓 PG16 回归）；
- **`BLK-E06` Stage 2：** `#32 RearmCompany`（保管库人工恢复主体破窗）、`#39 PromoteMemory`（严格 `not_producer`）、`#17 WakeStep` 迁入 `CommandBus`、`#28 CloseEnvelope`（内核内部）、`#5 ActivatePlanRevision`/`replanTask` 收敛、`POST /api/logout`、`mcp-routes.ts:1072-1112` QA 守卫排序，及实库 RLS 下 `API-01..04` 全量复验；
- **`BLK-E07`：** `apps/server/src/index.ts` `onDeniedAuditFailure` 生产告警接线 + 暂缓 `F-006`（`redaction.ts:165,914`）收口。

### 12.3 M1 执行期必签 7 项 Founder 决策（M1 退出 / 完整 v4.0 基线冻结前）

`Q-01`、`Q-02`、`Q-05`、`Q-11`、`ADR-REMAINING`（其余 `36/43` 份 ADR 逐份裁定）、`SEC7-EGRESS`（沙盒 `--network=none` 基线确认）与 `SEC7-RUNTIME`（受控生产 Codex `DEV-001` 与神经 Embedding 选型）。

### 12.4 严格非渗透隔离墙（Strict Non-Bleed Wall Against M2–M15 & Temporal）

1. **严禁提前渗透 M2–M4：** M1 执行期内**不得**提前夹带 M2（`PK10`/`PK11` 递归组织树 LCA 路由、跨组织预算回流、HR `TRIAL` 激活与 `opc.agent_session`）、M3（`PK12`–`PK14` 神经向量 `Q-09`、生产 Codex `DEV-001` 自主 R&D 与真实 A/B/C 实验）或 M4（`PK15`–`PK16` 跨任务 Goal/KPI、真实商业试点 `Q-12`、跨主机外部 `recovery_epoch` 锚 `Q-14` 与生产 microVM）。
2. **严禁默认启用 M5–M15 条件包（`LP05`–`LP15` / `Q-L01..06`）：** 在取得真实 M4 商业运营实证与独立 ADR 签批前，一切 M5–M15 长期演进与联邦/市场/自修改生产发布保持严格冻结。
3. **严禁引入 Temporal（`Q-13` / `ADR-0016` 硬禁令）：** `M1–M4` 期间 PostgreSQL 为唯一持久化工作流业务状态权威，Temporal 不得作为第二任务、预算或授权权威；任何未来引入 Temporal（哪怕仅作外部编排）必须另立独立 ADR 并获得 Founder 显式书面批准。
4. **严禁擅自打开真实外发或提前触碰实库：** 在未获 §7 逐渠道书面授权前，生产 `actionAdapter` 维持 `undefined` / `blockUnconfiguredOutboundDispatch: true`；在未通过 §11 正式 M0 关门准入前，严禁触碰 `opc_dev` 或修改活跃 `migrations/0000..0010`。
