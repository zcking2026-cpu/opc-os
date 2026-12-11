# OPC OS 当前权威基线报告（Current Baseline Snapshot — `5399b58` & M0 Closure Prep）

> **版本与证据一致性声明（Mandatory 6-Field Version Consistency Header）**
> - **Audit Baseline SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (`5399b58`, `feat/v4-realignment-stage0-m0`; `docs(m0): formalize Q-13 PostgreSQL sole workflow state authority decision and ADR-0016`; 叠加于 `5399b58` 之上的 M0 Closure Prep 新增交付待推送后 CI 验收：[`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)、`tests/unit/m0-governance-status-index.test.ts`、`docs/compliance/` 预审包、[`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[`M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md)、[`M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md)；历史延期边界保留：`F-006` at `packages/shared/src/redaction.ts:165,914`、`F-012` at `packages/gateway/src/probes/codex-live-probe.ts:961`)
> - **Last Verified Remote CI SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (GitHub Actions Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199), `run_number: 20`, `event: push`, `path: .github/workflows/ci.yml`, `app_id: 15368`, UTC `2026-12-11T12:27:48Z–12:36:23Z` [wall-clock `8m 35s / 515s`], **9/9 Checks `completed/success`**; [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) zero auto-trigger — `workflow_runs_for_sha = 1` run only)
> - **Baseline Attribution Notice:** **已验证远端绿灯基线严格锚定于变更前 `HEAD` `5399b5818213b43e1b1e7113b97a2f2adc5028a3`（Run `#48782585199` 9/9 PASS）；M0 Closure Prep 新增交付（[`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)、`tests/unit/m0-governance-status-index.test.ts`、`docs/compliance/` 预审包、[`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[`M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md)、[`M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md)）叠加于 `5399b58` 之上待推送后 CI 验收，绝不归因于 `5399b58`。历史前序 CI 基线（`448acd8` `#48729671396`、`d0708d4` `#48703203354`、`17d787d` `#48604707357`、`cd154d9` `#48563130306`、`0c34c9f` `#48348169151`、`d0cd59c` `#48289696645`、`ce8aee2` `#48250600611`）完整保留于 §2.2。**
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`（严格 6 级证据隔离；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-11T13:21:24Z`（远端 Branch Protection 6 端点 / 4 分支实时快照）｜ `2026-12-11T12:27:48Z–12:36:23Z`（最新远端 GitHub Actions CI Run `#48782585199` on `5399b58`）｜ `2026-12-11T10:41:28Z`（`Q-13` 正式归档）｜ `2026-12-11T05:53Z`（`Q-04` Path 2 闭环 `M1-G06`）｜ `2026-12-10T17:56Z`（`THREAT_MODEL.md §9.2` 闭环 `M1-G05`）｜ `2026-12-09T16:13Z`（最近只读 `opc_dev` RLS 实查）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 Docker PG `16.16`, Docker `opc-local/codex:0.172.0-linux-x64`, 本机 Magpie `http://127.0.0.1:3425/v1`；**非生产库**；本地 `opc_dev` 仍为 `0/129` RLS 表）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** ｜ **`NOT PRODUCTION-READY`** ｜ **`REAL_PRODUCTION_BUSINESS = 0`** ｜ 最新远端 CI `27c2169` Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247) (`499s`, **9/9 PASS**, `unit` `40/561`) ｜ Founder 签批率 **`29/51`（`56.9%` 原始 / `29/50 = 58.0%` 可执行 / `30/51` 槽位已决 = `100%` Bucket 1）** ｜ **`7/10` M1 门禁 CLOSED**（`M1-G01`, `M1-G02` Stage 1, `M1-G03`, `M1-G05`, `M1-G06`, **`M1-G07` [`2026-12-11T15:26:00Z` Path B 5/5 VERIFIED, `verified_whitelist_count = 5`, 活体抓取保持 fail-closed 阻断]**, `M1-G09`），`1/10` 准入决策已清（`M1-G04`: `RLS-PLAN-A`），`1/10` 条件 `PARTIAL`（`M1-G10`），**唯一剩余 `1/10` 硬阻塞 `BLOCKED`**（`M1-G08` 远端 Branch Protection `NOT_ACTIVE` 实查 `2026-12-11T13:21:24Z`） ｜ 44-API **`14/27/0/3`** ｜ **`8/44` ADR 已签** ｜ 机器可读索引：[`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)

---

## 1. Git 仓库、远端分支与协作者实况快照（`2026-12-11T13:21:24Z`）

### 1.1 本地与远端 `HEAD` 基线一致性

在 **`2026-12-11T13:21:24Z`** 实时核验节点，实测核验结果如下：

| 核验维度 | 实测真相（`2026-12-11T13:21:24Z`） | 核验方式 |
|---|---|---|
| **仓库远端地址** | `https://github.com/zcking2026-cpu/opc-os`（个人公开仓库，`default_branch: "main"`） | `git remote -v` / GitHub API |
| **当前活动分支** | `feat/v4-realignment-stage0-m0` | `git branch --show-current` |
| **变更前已验证 `HEAD` SHA** | `5399b5818213b43e1b1e7113b97a2f2adc5028a3`（`5399b58`，`docs(m0): formalize Q-13 PostgreSQL sole workflow state authority decision and ADR-0016`） | `git rev-parse HEAD` |
| **远端 `origin/feat/v4-realignment-stage0-m0`** | `5399b5818213b43e1b1e7113b97a2f2adc5028a3`（与变更前已验证 `HEAD` 一致，Run `#48782585199` 9/9 PASS） | `git ls-remote origin` / GitHub API |
| **叠加于 `5399b58` 之上的 M0 Closure Prep 交付** | 新增 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)、`tests/unit/m0-governance-status-index.test.ts`、`docs/compliance/`（`BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md`、`BLK_C01_REVIEW_MANIFEST.json`、5 份待签 `source-rights.json`、10 份官方 ToS/许可 HTML 快照）、[`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[`M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md)、[`M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md) 及治理同步（待推送后 CI 验收，不归因于 `5399b58`） | 作用域归属校验 |
| **活跃迁移目录 `migrations/` 变更** | 空（`0000`–`0010` 共 11 份迁移全程零改动，`opc_dev` 未触碰） | `git diff --stat -- migrations` |

### 1.2 全量 4 条远端分支实盘清单（`2026-12-11T13:21:24Z` 实时实查）

于 **`2026-12-11T13:21:24Z`** 通过 GitHub API 实查全部 4 条远端分支、`rulesets`、`/rules/branches/*` 及 `.github/workflows/ci.yml` 落盘状态，确认 `4/4` 分支仍为 **`protected: false`**、`rulesets: []`、`rules/branches/*: []`，且 `ci.yml` 在 `main` 与 `fix/core-reliability-remediation` 均返回 **`HTTP 404`** → 状态 **`NOT_ACTIVE`（`M1-G08` BLOCKED）**：

| 分支名 | 远端实测 HEAD SHA | `protected` 标志 | `/rules/branches/{branch}`（`2026-12-11T13:21:24Z`） | `.github/workflows/ci.yml` 状态 | 说明 |
|---|---|---:|---|---|---|
| `main` | `32154624cd5dbcd2e46e16e4e9cda9b42fab571c` | **`false`** | `HTTP 200 []` | **`HTTP 404`（尚未落盘）** | 默认基线分支；目标受保护分支（当前未激活） |
| `fix/core-reliability-remediation` | `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8` | **`false`** | `HTTP 200 []` | **`HTTP 404`（尚未落盘）** | Stage 0 历史稳定分支；目标受保护分支（当前未激活） |
| `feat/v4-realignment-stage0-m0` | `5399b5818213b43e1b1e7113b97a2f2adc5028a3` | **`false`** | `HTTP 200 []` | **已存在（9 必检，61/61 集成）** | 当前 M0 对齐主开发分支（Run `#48782585199` 9/9 PASS） |
| `feat/magpie-codex-models` | `70fb634e8e4b594daa106370cbae84fce39f54c3` | **`false`** | `HTTP 200 []` | 非目标保护分支 | 历史特性分支（按设计不受保护） |

### 1.3 仓库协作者与权限实盘

经认证 `github` MCP `list_repository_collaborators` 核实：

- **唯一协作者：** `zcking2026-cpu`（`id: 344129867`, `role_name: "admin"`）。
- **治理影响：** 因 GitHub 禁止 PR 作者自批，远端分支保护激活必须采用 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §3.2 的 **Mode 1（单人管理员防死锁引导）**，并在第 2 名人类评审加入后立即升级为 **Mode 2 + `.github/CODEOWNERS`**（详见 [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)）。

---

## 2. 远端 GitHub Actions CI 权威基线与历史运行谱系

### 2.1 当前最新已核验远端 CI 绿灯运行：`Q-13` / `ADR-0016` 正式化 Run `#48782585199`（`5399b58`）

- **Workflow:** [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)（`CI`，`run_number: 20`，`event: push`）
- **Run ID / URL:** [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199)（`https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199`）
- **Verified Commit SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3`（`5399b58`，`feat/v4-realignment-stage0-m0`）
- **Check App Identity:** GitHub Actions（`app_slug: "github-actions"`, **`app_id: 15368`**）
- **Real GitHub Actions UTC Window:** `2026-12-11T12:27:48Z` → `2026-12-11T12:36:23Z`（墙钟总耗时 **`8m 35s / 515s`**）
- **Verdict:** **9/9 Checks `completed/success`**（零跳过、零 `--passWithNoTests`）
- **Live Spend Guard:** [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 保持 **零自动触发**（`workflow_runs_for_sha = 1` run only；常规 Push/PR CI 外部活体模型费用为 \$0）

| # | Check Context（精确必检名） | Job ID | UTC 起止窗口（`2026-12-11`） | 耗时 | 实测结论 | 关键覆盖与数量 |
|---:|---|---|---|---:|---|---|
| 1 | `console` | `#149974593866` | `12:27:51Z–12:28:15Z` | `24s` | **`completed/success`** | `@opc/console` 生产构建与契约校验（`pnpm verify:console`，`4/4` 文件 / `35/35` 测试） |
| 2 | `migrations` | `#149974594277` | `12:27:51Z–12:28:20Z` | `29s` | **`completed/success`** | 临时 PG16 干净迁移（`0000`–`0010`）、幂等重放、129 表 / 499 FK 与 Founder §6 `0011_*` 守卫（`11/11`） |
| 3 | `docker-sandbox` | `#149974594380` | `12:27:51Z–12:28:23Z` | `32s` | **`completed/success`** | 真实 Docker 沙盒与编码运行时测试（**`4/4` 文件 / `97/97` 测试**，含 `sandbox-and-probes` `69/69` & live Docker `sandbox-security` `10/10`） |
| 4 | `unit` | `#149974594355` | `12:27:51Z–12:28:25Z` | `34s` | **`completed/success`** | 严格单测套件（`passWithNoTests: false`，**`39/39` 文件 / `555/555` 测试** on `5399b58`） |
| 5 | `typecheck` | `#149974594550` | `12:27:51Z–12:28:45Z` | `54s` | **`completed/success`** | 全仓 TypeScript + `@opc/console` 类型检查 |
| 6 | `e2e` | `#149974594595` | `12:27:51Z–12:29:44Z` | `113s` (`1m 53s`) | **`completed/success`** | Phase 1–7 端到端验收套件（`7` 文件，PG16 + Docker） |
| 7 | `ui-e2e` | `#149974594304` | `12:27:51Z–12:31:21Z` | `210s` (`3m 30s`) | **`completed/success`** | Playwright Chromium + `@playwright/mcp` 浏览器 E2E、4 视口响应式、WCAG 2.1 AA（**`20/20`**） |
| 8 | `pg-integration (m1-to-m7-suites)` | `#149974594468` | `12:27:51Z–12:34:18Z` | `387s` (`6m 27s`) | **`completed/success`** | **`39` 文件**全量 M1–M7 PG16 集成套件（含 `m1-budget-and-quota` `9/9`） |
| 9 | `pg-integration (core-governance-and-batch5)` | `#149974594571` | `12:27:51Z–12:36:23Z` | `512s` (`8m 32s`) | **`completed/success`** | **`21` 文件**核心治理与 Batch 1–5/Pre-M1 PG16 集成套件（**`61/61`** 集成入网：`batch5-api-auth-matrix` **`13/13`**、`batch5-deny-audit-security` **`9/9`**、`batch5-rls-migration-readiness` **`11/11`**） |

> **严格边界声明：** 上表 Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) 验证的是变更前已推送基线 **`5399b5818213b43e1b1e7113b97a2f2adc5028a3`**。叠加于 `5399b58` 之上的 M0 Closure Prep 新增交付（[`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json)、`tests/unit/m0-governance-status-index.test.ts`、`docs/compliance/` 预审包、[`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[`M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md)、[`M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md)）待推送后由下一轮 CI 验收，严禁提前归因于 `5399b58`。

### 2.2 远端 CI 历史演进谱系（保留全部历史前序基线与失败实录，绝不涂改）

| Batch / 里程碑 | Commit SHA | GitHub Actions Run ID | 结果 | 关键说明 |
|---|---|---|---|---|
| **Batch 5.1** *(历史前序基线)* | `4abf5896b0799d388c1e9a897c60bc855c3c0de7` | Run #2 (`#48055042577`) | **8/8 PASS** | 首批干净 Ubuntu Runner 全绿（尚未接入 `ui-e2e`） |
| **Batch 5.2** *(历史前序基线)* | `7ad767123411819772944cc4d595d8b06a148cb8` | Run #4 | **9/9 PASS** | 首次接入 `ui-e2e` Playwright/WCAG 门禁并全绿 |
| **Batch 5.3** *(历史失败实录)* | `2e3a8c222ccaf8aebdefa0119453d79d0cccad87` | [`#48208520032`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48208520032) | **FAIL** *(历史实录)* | `pg-integration (m1-to-m7-suites)` 暴露 `m1-budget-and-quota.test.ts` `expected RESERVED to be QUEUED` 滚动窗竞态失败 |
| **Batch 5.3.1** *(历史前序基线)* | `ce8aee2806364df3a26457f7282701e06b8b9d23` | [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) | **9/9 PASS** | 根治 `guard.ts`/`quota-queue.ts` 锁后时钟与原子配额竞态，`39/189` 全绿恢复 |
| **Batch 5.4** *(历史前序基线)* | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` | [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) | **9/9 PASS** | `2026-12-09T11:16:26Z–11:25:33Z`；44 API 加固、`0011` 暂存演练、shard 1 扩至 `20/187` |
| **Batch 5.4.1** *(历史前序基线)* | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` | [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (Run #8) | **9/9 PASS** | `2026-12-09T16:22:22Z–16:30:19Z` (`477s`)；`DENY` 审计 Tests A–H、脱敏/Oracle 加固、`0011` 属主门禁、`unit` `37/487`、shard 1 扩至 `21` 文件（`61/61` 集成入网） |
| **Wave 3 准备** *(历史前序基线)* | `cd154d997757253496c13050f0a1c15f19f00215` | [`#48563130306`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48563130306) | **9/9 PASS** | `2026-12-10T14:02:53Z–14:10:43Z`；Wave 3 Founder 决策包同步 |
| **Pre-M1 Phase 1** *(历史前序基线)* | `17d787d3807cb75048ccb3cf235ff77818a655ec` | [`#48604707357`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48604707357) | **9/9 PASS** | `2026-12-10T17:29:08Z–17:37:01Z`；闭合 `BLK-E02`（`ADR-0044`+`OPENAPI.yaml`+`14/27/0/3`）& `BLK-E04b`、交付 `BLK-E03`（`THREAT_MODEL.md`+11 负例） |
| **Pre-M1 Phase 2** *(历史前序基线)* | `d0708d4925ba6457a24fa105f7e4b40ce9657f93` | [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354) | **9/9 PASS** | `2026-12-11T03:05:41Z–03:12:07Z`；闭合 `BLK-E03` 批准（§9.2）、加固 `BLK-E04`（`unit` `39/555`、`docker-sandbox` `4/97`） |
| **Pre-M1 Phase 2.1** *(历史前序基线)* | `448acd882204df3bcd516f614f8df94e4c185716` | [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396) | **9/9 PASS** | `2026-12-11T06:36:45Z–06:44:06Z`；Founder Path 2 `Q-04` 修订闭环 `M1-G06` / `BLK-E04`（`6/10` CLOSED） |
| **`Q-13` / `ADR-0016` 正式化** *(当前最新已验证 CI 基线)* | **`5399b5818213b43e1b1e7113b97a2f2adc5028a3`** | [**`#48782585199`**](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) (Run #20) | **9/9 PASS** | `2026-12-11T12:27:48Z–12:36:23Z` (`8m 35s / 515s`)；`Q13_DECISION_RECORD.md` + `ADR-0016` 正式归档，`unit` `39/555`、`docker-sandbox` `4/97`、`ui-e2e` `20/20`、`61/61` 集成、`ai-ux-live.yml` 零触发 |
| **M0 Closure Prep** *(叠加新增交付)* | *叠加于 `5399b58` 之上* | *待推送后 CI 验收* | *Pending Post-Push CI* | 新增 `M0_STATUS_INDEX.json`、`tests/unit/m0-governance-status-index.test.ts`、`docs/compliance/` 预审包、`M0_FINAL_ACCEPTANCE_PACKAGE.md`、`M1_M15_EXECUTION_ROADMAP_BASELINE.md`、`M0_CROSSVERIFY_ADJUDICATION_REPORT.md` 与治理同步 |

---

## 3. 本地开发数据库（`opc_dev`）与迁移不可变性实况

本地开发库（`pgvector/pgvector:pg16`, PG `16.16`, `127.0.0.1:54329`）保持全程零改动：

| 实测指标 | 当前值 | 治理红线对照（已签 `RLS-PLAN-A`） |
|---|---:|---|
| **`total_opc_tables`** | **`129`** | 与 `migrations/0000`–`0010` 完全一致 |
| **`rls_enabled`** | **`0`** | `opc_dev` 全程零触碰，实库切库 `BLK-E05` 严格排期至 M0 关门后的 M1 加固阶段 |
| **`rls_forced`** | **`0`** | 非特权角色与强制 RLS 仅在一次性 Docker PG16 容器演练 |
| **`migrations/` 目录差异** | **空（0 文件修改）** | 活跃迁移维持 11 份（`0000`–`0010`），`founder_sec6_guard: 0 unapproved 0011_*` |
| **候选迁移暂存位置** | `docs/migrations/0011_rls_candidate/` | 严格暂存态；在远端 CI Run `#48782585199` 持续通过 `batch5-rls-migration-readiness` **`11/11`** + `m0-rls-isolation-prototype` **`1/1`** = **`12/12 PASS`**；Founder 已签批 `RLS-PLAN-A` 清除 `M1-G04` 准入决策前置，实库 `BLK-E05` 切库（4 入口 `105/35/1` + `GAP-RLS-03`）留归 M1 加固阶段 |

---

## 4. `5399b58` 已验证代码/测试基线与自动化测试规模

### 4.1 自动化测试文件总盘点（`5399b58` 上 `110` 文件；M0 Closure Prep 叠加 `+1` 单测文件）

| 测试类别 | 路径 | `5399b58` 文件数 | CI 覆盖归属（Run `#48782585199`） |
|---|---|---:|---|
| 子包单元测试 | `packages/*/test/*.test.ts` | **`31`** | `unit`（全量） + `docker-sandbox`（3 份沙盒/编码运行时单测） |
| 顶层单元测试 | `tests/unit/*.test.ts` | **`8`** *(M0 Closure Prep 叠加 `+1` `m0-governance-status-index.test.ts` 待推送 CI)* | `unit`（`39/39` 文件 / `555/555` 测试 on `5399b58`） |
| PG16 集成测试 | `tests/integration/*.test.ts` | **`61`** | **`61/61` 全接入 CI**：`21`（shard 1 `core-governance-and-batch5`）+ `39`（shard 2 `m1-to-m7-suites`）+ `1`（`sandbox-security.test.ts` → `docker-sandbox` `4/97`） |
| 端到端验收测试 | `tests/e2e/*.test.ts` | **`7`** | `e2e`（`pnpm test:e2e`，`113s`） |
| **`.test.ts` 小计（`5399b58`）** | — | **`107`** | 全仓强制 `passWithNoTests: false` |
| 浏览器 Playwright 套件 | `tests/browser/*.spec.ts` | **`3`** | `ui-e2e`（`pnpm test:browser`，`210s`，`20/20`） |
| **全仓自动化测试总计（`5399b58`）** | — | **`110`** *(叠加 M0 Closure Prep `+1` 待推送 CI)* | 常规 CI 自动化活体模型 E2E 仍为 **`0`**（`ai-ux-live.yml` 手动触发，零自动运行） |

### 4.2 `5399b58` 远端 CI Run `#48782585199` 核心模块验收摘要（详单见 [`IMPLEMENTATION_EVIDENCE.md`](./IMPLEMENTATION_EVIDENCE.md) `EV-19`–`EV-22`）

| 验证模块 | 远端 CI Run `#48782585199`（`5399b58`）实测结果 | 详单归档 |
|---|---|---|
| 类型检查与 Console 契约（`pnpm typecheck` / `pnpm verify:console`） | `typecheck` `#149974594550`（`54s`）**`completed/success`**；`console` `#149974593866`（`24s`，`4/4` 文件 / `35/35` PASS）**`completed/success`** | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-22`) |
| 全仓单元测试（`pnpm test:unit`） | `unit` `#149974594355`（`34s`）：**`39/39` 文件，`555/555` PASS**（含 `openapi-and-adr0044.test.ts`、`blk-e04b-evaluation-integrity.test.ts` `6/6`、`bus-denied-audit.test.ts` `8/8`、`redaction.test.ts` `5/5`） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-19`–`EV-22`) |
| Docker 沙盒与活体 Codex 探针单测（`docker-sandbox`） | `docker-sandbox` `#149974594380`（`32s`）：**`4/4` 文件，`97/97` PASS**（含 `sandbox-and-probes.test.ts` `69/69` 与 live Docker `sandbox-security.test.ts` `10/10`） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-20`–`EV-22`) |
| API 授权、DENY 审计与 44-API 矩阵（`BLK-E02` CLOSED） | shard 1 `#149974594571`（`512s`，`21` 文件）：`batch5-api-auth-matrix.test.ts` **`13/13` PASS**、`batch5-deny-audit-security.test.ts` **`9/9` PASS**、`approval-history-api.test.ts` **`5/5` PASS**；44-API 恢复为 **`14/27/0/3`** | [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) / [`ADR-0044`](../adr/ADR-0044-api-authorization-and-route-mapping.md) |
| 暂存 `0011` RLS 就绪与迁移守卫 | `migrations` `#149974594277`（`29s`，`11/11`，129 表 / 499 FK，`founder_sec6_guard: 0`）+ shard 1 `batch5-rls-migration-readiness` **`11/11`** + `m0-rls-isolation-prototype` **`1/1`** = **`12/12 PASS`** | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) / [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) |
| 浏览器 UI-E2E 与 M1–M7 集成 | `ui-e2e` `#149974594304`（`210s`，**`20/20`** WCAG 2.1 AA）；`e2e` `#149974594595`（`113s`）；`m1-to-m7-suites` `#149974594468`（`387s`，**`39` 文件**） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-22`) |
| 远端分支保护实时核验（`2026-12-11T13:21:24Z`） | `4/4` 分支 **`protected: false`**、`rulesets: []`、`rules/branches/*: []` 且 `ci.yml` 在 `main`/`fix/core-reliability-remediation` 返回 `HTTP 404`（**`NOT_ACTIVE / M1-G08 BLOCKED`**） | [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) / [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) |

---

## 5. 当前门禁总态与配套治理文档索引

| 治理维度 | 当前权威判定 | 权威文档 |
|---|---|---|
| **机器可读单一 M0 状态索引** *(叠加于 `5399b58`，待推送 CI)* | 唯一机器可读状态真相源（`6/10` CLOSED · `1/10` admission cleared · `1/10` conditional `PARTIAL` · `2/10` hard blockers `BLOCKED`） | [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json) |
| **M0 终局验收总包 & M1–M15 基线** *(叠加于 `5399b58`，待推送 CI)* | **`M0 NOT_CLOSED / DO NOT ENTER M1`**；收口证据总览、M1–M15 路线图与 CrossVerify 裁决记录 | [`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md) / [`M1_M15_EXECUTION_ROADMAP_BASELINE.md`](./M1_M15_EXECUTION_ROADMAP_BASELINE.md) / [`M0_CROSSVERIFY_ADJUDICATION_REPORT.md`](./M0_CROSSVERIFY_ADJUDICATION_REPORT.md) |
| **M0 阶段收口 / M1 准入与阻塞台账** | **`6/10` CLOSED**（`M1-G01/02/03/05/06/09`）、`M1-G04` 准入决策已清（`RLS-PLAN-A`）、**`2/10` 硬阻塞 `BLOCKED`**（`M1-G07` 人类 `BLK-C01`、`M1-G08` 管理员 Branch Protection） | [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md) / [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) / [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) *(Batch 5.4.2 冻结快照)* |
| **Founder 签批台账与 `Q-13` / ADR 记录** | **`29/51`**（`56.9%` 原始 / `29/50 = 58.0%` 可执行 = `100%` Bucket 1）；**`8/44` ADR 已签**；`Q-13` Option A（`M1–M4`）正式归档 | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) / [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md) / [`Q13_DECISION_RECORD.md`](./Q13_DECISION_RECORD.md) / [`CORE_ADR_DECISION_MATRIX.md`](./CORE_ADR_DECISION_MATRIX.md) |
| **合规版权白名单 `BLK-C01`（`M1-G07` 硬阻塞）** | `BLK-E04b` 已闭环；`docs/compliance/` 预审包已备（10 快照 + 5 待签 `source-rights.json`，`nist-nvd-cve-v2` API ToU 需人工浏览器保存），**`verified_whitelist_count = 0`**，自动化采集 `BLOCKED` | [`BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md`](../compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md) / [`PRE_M1_EVALUATION_MANIFEST.json`](../evaluation/PRE_M1_EVALUATION_MANIFEST.json) |
| **远端 GitHub 分支保护（`M1-G08` 硬阻塞）** | **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**（`2026-12-11T13:21:24Z` 实查 4/4 分支 `protected: false`、`rulesets: []`、`rules/branches/*: []`、`ci.yml` 在 `main`/`fix/core-reliability-remediation` 404） | [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) / [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) |
| **44 入口 API 授权矩阵 & 威胁模型** | 44-API **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（`BLK-E02` / `M1-G02` Stage 1 CLOSED）；`THREAT_MODEL.md` §9.2 获批准（`BLK-E03` / `M1-G05` CLOSED） | [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) / [`ADR-0044`](../adr/ADR-0044-api-authorization-and-route-mapping.md) / [`OPENAPI.yaml`](../api/OPENAPI.yaml) / [`THREAT_MODEL.md`](../security/THREAT_MODEL.md) |
| **PostgreSQL 129 表 RLS 暂存就绪（`M1-G04`）** | 暂存演练 **`11/11 + 1/1 = 12/12 PASS`**（Run `#48782585199`）；`RLS-PLAN-A` SIGNED 清除准入前置，`opc_dev` 保持 **`0/129`** RLS，实库 `BLK-E05` 排期至 M1 加固 | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) / [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) |
| **生产就绪与全历史证据台账** | **`NOT PRODUCTION-READY` ｜ `REAL_PRODUCTION_BUSINESS = 0`**；`EV-01`–`EV-22` 全链可追溯（含 Run `#48782585199` 全 9 Job 实录） | [RELEASE_READINESS.md](./RELEASE_READINESS.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) |
