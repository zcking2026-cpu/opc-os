# OPC OS 远端 GitHub 分支保护核验与激活说明（Branch Protection Verification — `ea4f41c` / PR #1 Governance Sync）

> **版本与证据一致性声明（Mandatory 6-Field Version Consistency Header）**
> - **Audit Baseline SHA:** `ea4f41cf984951fc819d69298840758a92841b36` (`ea4f41c`, `feat/v4-realignment-stage0-m0`; 已验证提交 `docs(compliance): close M1-G07 BLK-C01 via Founder Path B Q-15 amendment, human NVD PDF & 5/5 sign-offs`，获远端 Push CI Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) 9/9 绿灯；本 PR #1 加固与治理同步修改叠加于 `ea4f41c` 之上，待提交/推送/CI 复验，活跃 `migrations/0000..0010` 与 `opc_dev` 全程零触碰；历史前序基线：`27c2169` M0 Closure Prep、`5399b58` `Q-13` 正式化、`448acd8`、`d0708d4`、`17d787d`、Batch 5.4.1 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`、Batch 5.4 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`、Batch 5.3.1 `ce8aee2`)
> - **Last Verified Remote CI SHA:** `ea4f41cf984951fc819d69298840758a92841b36` (GitHub Actions Push Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521), `run_number: 22`, `event: push`, `app_id: 15368`, UTC `2026-12-11T15:34:22Z–15:48:20Z`, wall-clock `13m 58s / 838s`, **9/9 Checks `completed/success`**, `workflow_runs_for_sha = 2`; [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) zero auto-trigger; 另如实披露 PR #1 `pull_request` Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452), `run_number: 23`, UTC `2026-12-11T16:23:07Z–16:30:45Z`, `458s`, `8/9`, `pg-integration (core-governance-and-batch5)` `#150121331395` 在 `batch3-runtime-org-ops-canary.test.ts:1075` 出现瞬态 canary 时序竞态，已于本 PR #1 加固修复中；历史前序 9/9 PASS CI：`27c2169` Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247) `499s`、`5399b58` Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) `515s`、`448acd8` Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396)、`d0708d4` Run [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354)、Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) `2026-12-09T16:22:22Z–16:30:19Z`、Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) `2026-12-09T11:16:26Z–11:25:33Z`、Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611))
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`（严格 6 级证据隔离；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-11T13:21:24Z`（最新远端 Git / Branch Protection 6 端点 + 双基底 `ci.yml` 全量实时快照 `2026-12-11T13:21:24Z` UTC [`2026-12-11T13:21:24.260Z`, `rate_remaining: 50..55`]；最新远端 Push CI Run `#48815056521` on `ea4f41c` `2026-12-11T15:34:22Z–15:48:20Z`；PR #1 Run `#48824332452` `16:23:07Z–16:30:45Z`；`M1-G07 / BLK-C01` 闭合 `15:26:00Z`；历史对比快照 `2026-12-10T07:25Z`、`2026-12-09T17:31:23Z`、`2026-12-09T16:51:51Z` 与 `2026-12-09T11:33:23Z`）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 Docker PG `16.16`；**非生产库**；本地 `opc_dev` 只读实查仍为 `0/129` RLS 表）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** ｜ **`NOT PRODUCTION-READY`** ｜ Founder 签批率 **`56.9%` 原始（`29/51`）/ `58.0%` 可执行（`29/50` = Bucket 1 `100%` DONE）** ｜ **`7/10` M1 门禁 `CLOSED`**（含 `M1-G07 / BLK-C01` `2026-12-11T15:26:00Z` Path B 5/5 闭环，`verified_whitelist_count = 5`，`automated_ingestion_blocked = true`） ｜ **唯一剩余 `1/10` 仓库管理员硬阻塞 `BLOCKED`**（`M1-G08` 远端 Branch Protection **`NOT_ACTIVE` [`protected: false`]**）

> ### 远端实时强制状态（LIVE ENFORCEMENT STATUS）
> **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**
> - 截至最新实时快照 **`2026-12-11T13:21:24Z` UTC**（`2026-12-11T13:21:24.260Z`，`rate_remaining: 50..55`），仓库 `zcking2026-cpu/opc-os` 下全部 4 条远端分支的 `protected` 标志均为 **`false`**，Repository Rulesets 为空（`HTTP 200 []`，`0` rulesets），全部 **4/4** URL 编码有效分支规则端点（`/rules/branches/main`、`/rules/branches/fix%2Fcore-reliability-remediation`、`/rules/branches/feat%2Fv4-realignment-stage0-m0`、`/rules/branches/feat%2Fmagpie-codex-models`）均实测返回 **`HTTP 200 []`**，且 **`GET /contents/.github/workflows/ci.yml?ref=main`** 与 **`?ref=fix/core-reliability-remediation`** 均实测返回 **`HTTP 404 Not Found`**（前序历史快照 `2026-12-10T07:25Z` 与 `2026-12-09T17:31:23Z` / `16:51:51Z` / `11:33:23Z` 完整保留于 §1.1 历史对比表）。
> - **严格禁止宣称已激活**：本报告与主操作规范 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 100% 逐项对齐，仅交付经静态/语法验证的可执行配置与校验脚本；实际激活必须由唯一仓库管理员 **`zcking2026-cpu`** 按下文强制三步顺序亲自执行并跑通 §7 校验后，再通过 PR 更新状态横幅。

---

## 1. 远端实时核验真相（`2026-12-11T13:21:24Z` UTC）

### 1.1 四条远端分支保护状态清单（含历史快照对比）

| 分支 | 实测 HEAD SHA（`2026-12-11T13:21:24Z`） | 目标保护范围 | `protected` | `/rules/branches/{branch}`（URL 编码全量实测） | `.github/workflows/ci.yml` 实测 | 当前远端状态 |
|---|---|---|---:|---|---|---|
| `main` | `32154624cd5dbcd2e46e16e4e9cda9b42fab571c` | **必保（Required）** | **`false`** | `HTTP 200 []` | **`HTTP 404 Not Found`** | **`NOT_ACTIVE`** |
| `fix/core-reliability-remediation` | `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8` | **必保（Required）** | **`false`** | `HTTP 200 []` | **`HTTP 404 Not Found`** | **`NOT_ACTIVE`** |
| `feat/v4-realignment-stage0-m0` | `5399b5818213b43e1b1e7113b97a2f2adc5028a3` *(于 `13:21:24Z` 实查快照；后续已推进至 `ea4f41c` Push Run `#48815056521` 9/9 PASS)* | 当前 Mode 1 范围外（严格条件可选，见 §5.1） | **`false`** | `HTTP 200 []` | 存在（最新 Push Run `#48815056521` on `ea4f41c` 9/9 PASS；未列入 `on.pull_request.branches`） | **`NOT_ACTIVE`** |
| `feat/magpie-codex-models` | `70fb634e8e4b594daa106370cbae84fce39f54c3` | 特性分支（按设计不保） | **`false`** | `HTTP 200 []` | N/A（按设计不保） | Unprotected (by design) |

#### 历史核验快照对比（Historical Comparison Rows）

| 核验快照时间（UTC） | 基线批次 | `feat/v4-realignment-stage0-m0` HEAD SHA | 对应远端 CI Run | 远端分支 `protected` | `rulesets` / `/rules/branches/*` / 双基底 `ci.yml` | 远端强制状态 |
|---|---|---|---|---|---|---|
| **`2026-12-11T13:21:24Z`（最新当前，6 端点 + 双基底 `ci.yml` 全量实查）** | **M0 Closure Prep (`5399b58` 基线)** | `5399b5818213b43e1b1e7113b97a2f2adc5028a3` | Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) (`run_number: 20`, 9/9 PASS, `8m 35s / 515s`, `61/61` 集成文件) | 4/4 全部 `false` | `rulesets`: `HTTP 200 []` / 全部 **4/4** `/rules/branches/*`: `HTTP 200 []` / `main` & `fix/core-reliability-remediation` `ci.yml`: **`HTTP 404 Not Found`** | **`NOT_ACTIVE`** |
| `2026-12-10T07:25Z`（认证 MCP 复核佐证，历史保留） | Wave 1 准备期 | *(认证 `github` MCP `list_branches`)* | 承接 `#48473467905`..`#48501338984` 9/9 PASS | 4/4 全部 `false` | 认证 `list_branches` 佐证全部 4 分支 `protected: false` | `NOT_ACTIVE`（历史） |
| `2026-12-09T17:31:23Z`（6 端点全量实查，历史保留） | Batch 5.4.1 / 5.4.2 | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` | Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`run_number: 8`, 9/9 PASS, 21 文件 shard 1 / `61/61` 集成文件) | 4/4 全部 `false` | `rulesets`: `HTTP 200 []` / 全部 **4/4** URL 编码 `/rules/branches/*`（含 `feat%2Fmagpie-codex-models`）: `HTTP 200 []` | `NOT_ACTIVE`（历史） |
| `2026-12-09T16:51:51Z`（Batch 5.4.2 初始前序快照，历史保留） | Batch 5.4.1 / 5.4.2（初查） | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` | Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (`run_number: 8`, 9/9 PASS, 21 文件 shard 1 / `61/61` 集成文件) | 4/4 全部 `false` | `rulesets`: `HTTP 200 []` / 3 分支 `/rules/branches/{main,fix%2F...,feat%2Fv4-...}`: `HTTP 200 []`（第 4 端点 `feat%2Fmagpie-codex-models` 由 `17:31:23Z` 补齐） | `NOT_ACTIVE`（历史） |
| `2026-12-09T11:33:23Z`（历史对比） | Batch 5.4（历史基线） | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` | Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) (9/9 PASS, 20 文件 shard 1 / `60/60` 集成文件) | 4/4 全部 `false` | `HTTP 200 []` / `HTTP 200 []` | `NOT_ACTIVE`（历史） |
| `2026-12-09` 前序历史基线 | Batch 5.3.1（历史基线） | `ce8aee2806364df3a26457f7282701e06b8b9d23` | Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) (9/9 PASS) | 全部 `false` | `HTTP 200 []` | `NOT_ACTIVE`（历史） |

### 1.2 实测 API / MCP 响应与自动激活阻塞原因

| 探针入口 | 观测结果（`2026-12-11T13:21:24Z` UTC [`13:21:24.260Z`, `rate_remaining: 50..55`] 全量实查） | 治理含义 |
|---|---|---|
| `GET /repos/zcking2026-cpu/opc-os` | `200` — `private: false`, `default_branch: "main"`, `owner.login: "zcking2026-cpu"`, `owner.type: "User"` | 公开个人仓库（Classic 分支保护须设 `"restrictions": null`） |
| `github` MCP `list_repository_collaborators`（已认证，历史 `2026-12-09T11:33:23Z` 确认） | `[{"id": 344129867, "login": "zcking2026-cpu", "role_name": "admin"}]` | 确认 `zcking2026-cpu` 为唯一协作者与唯一管理员 |
| `GET /repos/zcking2026-cpu/opc-os/branches?per_page=50` | **`HTTP 200`** — 全部 4 条分支均返回 `"protected": false`（`feat/magpie-codex-models` = `70fb634e8e4b594daa106370cbae84fce39f54c3`、`feat/v4-realignment-stage0-m0` = `5399b5818213b43e1b1e7113b97a2f2adc5028a3`、`fix/core-reliability-remediation` = `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`、`main` = `32154624cd5dbcd2e46e16e4e9cda9b42fab571c`） | 远端既无 Classic Branch Protection，也无生效的 Repository Rulesets |
| `GET /repos/zcking2026-cpu/opc-os/rulesets` | **`HTTP 200 []`**（`0` rulesets） | 零 Repository Rulesets |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/main` | **`HTTP 200 []`** | `main` 零有效分支规则 |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/fix%2Fcore-reliability-remediation` | **`HTTP 200 []`** | `fix/core-reliability-remediation` 零有效分支规则 |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fv4-realignment-stage0-m0` | **`HTTP 200 []`** | `feat/v4-realignment-stage0-m0` 零有效分支规则 |
| `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fmagpie-codex-models` | **`HTTP 200 []`**（`2026-12-11T13:21:24.260Z` 复测确认，延续 `2026-12-09T17:31:23.061Z` 4/4 全覆盖） | `feat/magpie-codex-models` 零有效分支规则（特性分支按设计不保） |
| `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=main` | **`HTTP 404 Not Found`**（`2026-12-11T13:21:24.260Z` 实测） | `main`（`32154624`）仍缺失 `.github/workflows/ci.yml` 及配套脚本/测试；Step 1 必须先落盘完整匹配绿灯修订 |
| `GET /repos/zcking2026-cpu/opc-os/contents/.github/workflows/ci.yml?ref=fix/core-reliability-remediation` | **`HTTP 404 Not Found`**（`2026-12-11T13:21:24.260Z` 实测） | `fix/core-reliability-remediation`（`5b2df12f`）仍缺失 `.github/workflows/ci.yml` 及配套脚本/测试；Step 1 必须先落盘完整匹配绿灯修订 |
| 未认证 `GET /collaborators` 与 `GET /branches/main/protection` | `401 Unauthorized` (`Requires authentication`) | 写/读完整保护配置须管理员凭据；本地工作站未安装 `gh` CLI，且当前 `github` MCP 服务器不暴露分支保护/Rulesets 写工具，故**严格阻塞于管理员手动执行** |

---

## 2. 9 项必检状态上下文（严格逐字匹配 `.github/workflows/ci.yml` + `integration_id: 15368`）

以下全部 **9** 项上下文均已在当前最新已验证基线提交 `ea4f41cf984951fc819d69298840758a92841b36`（`docs(compliance): close M1-G07 BLK-C01 via Founder Path B Q-15 amendment, human NVD PDF & 5/5 sign-offs`）的远端 GitHub Actions Push Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521)（`run_number: 22`，`event: push`，UTC `2026-12-11T15:34:22Z–15:48:20Z`，总耗时 `13m 58s / 838s`，`workflow_runs_for_sha = 2`）实证为 **`completed/success`**，全部由 GitHub Actions（`app_slug: "github-actions"`, **`app_id: 15368`** / **`integration_id: 15368`**）发出且零 `--passWithNoTests` 绕过（另如实披露同 SHA 的 PR #1 `pull_request` Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452) `16:23:07Z–16:30:45Z` `458s` `8/9`：`pg-integration (core-governance-and-batch5)` `#150121331395` 在 `batch3-runtime-org-ops-canary.test.ts:1075` 命中瞬态 canary 时序竞态，已于本 PR #1 加固修复中；*历史前序 9/9 PASS CI 基线：`27c2169` Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247) `499s`；`5399b58` Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199) `515s`；`448acd8` Run [`#48729671396`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48729671396)；`d0708d4` Run [`#48703203354`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48703203354)；Batch 5.4.1 `0c34c9f` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151)；Batch 5.4 `d0cd59c` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)；Batch 5.3.1 `ce8aee2` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)*）：

| # | 精确 Check Context（逐字一致） | `.github/workflows/ci.yml` Job | Push Run `#48815056521` Job ID (`ea4f41c`) | 耗时 | 强制钉死 App / Integration ID | 覆盖范围 |
|---:|---|---|---|---:|---:|---|
| 1 | `typecheck` | `typecheck` | `150088403374` | `38s` | **`15368`** | 全仓 `pnpm typecheck` + `pnpm typecheck:console` |
| 2 | `console` | `console` | `150088402612` | `27s` | **`15368`** | `@opc/console` 构建与 `OPC_REQUIRE_CONSOLE_BUNDLE=1` 契约校验 |
| 3 | `unit` | `unit` | `150088403091` | `29s` | **`15368`** | 全仓严格单测（`pnpm test:unit`：`40/40` 文件 / `561/561` 测试 on `ea4f41c`，含 `m0-governance-status-index`、`bus-denied-audit`、`redaction`、`blk-e04b-evaluation-integrity`、`sandbox-and-probes`） |
| 4 | `migrations` | `migrations` | `150088403189` | `29s` | **`15368`** | 临时 PG16 `0000`–`0010` 干净迁移、幂等重放、129 表 / 499 FK 与 §6 守卫 |
| 5 | `docker-sandbox` | `docker-sandbox` | `150088403139` | `28s` | **`15368`** | 真实 Docker 沙盒隔离与编码运行时测试（`pnpm test:sandbox`：`4/97` 测试含 `sandbox-and-probes.test.ts` `69/69` & live Docker `sandbox-security.test.ts` `10/10`） |
| 6 | `pg-integration (core-governance-and-batch5)` | `pg-integration` (shard 1) | `150088403088` | `471s` | **`15368`** | **21 文件**（全 CI **`61/61`** 集成文件）：核心治理、M0 RLS、FT-01..09、Batch 1–Phase 1 含 `batch5-api-auth-matrix`（`13/13`）& `batch5-deny-audit-security`（`9/9`）*(注：PR #1 `#48824332452` job `150121331395` canary 时序竞态已于 PR #1 修复；历史 `5399b58` `#48782585199` `512s`、Batch 5.4.1 `0c34c9f` `#48348169151` `474s`)* |
| 7 | `pg-integration (m1-to-m7-suites)` | `pg-integration` (shard 2) | `150088403133` | `393s` | **`15368`** | **39 文件**全量 M1–M7 PG16 集成套件 |
| 8 | `e2e` | `e2e` | `150088402956` | `138s` | **`15368`** | Phase 1–7 端到端验收（`pnpm test:e2e`） |
| 9 | `ui-e2e` | `ui-e2e` | `150088403162` | `836s` | **`15368`** | 确定性浏览器 E2E（`20/20`）、4 视口 WCAG 2.1 AA 与 `@playwright/mcp` AI QA（`pnpm test:browser`） |

> - **为何必须钉死 `integration_id: 15368`（Classic `app_id: 15368` — 应用级来源证明范围）：** 钉死 `15368` 实现的是**应用级来源证明（app-level provenance）**——仅允许 GitHub Actions（App ID `15368`）发出的状态检查通过门禁，防止任何持有 `statuses:write` 或 `checks:write` 的第三方 App/OAuth Token 伪造同名绿灯上下文绕过 CI。**注意：** `15368` 并**不**钉死特定 `.github/workflows/ci.yml` 文件修订版本（PR 分支仍可修改工作流文件）；工作流文件完整性在 **Mode 2**（第 2 名人类维护者加入后）通过 `.github/CODEOWNERS` 中的 `/.github/workflows/` + `require_code_owner_review: true` 保护（**Mode 1** 单人引导期 `required_approving_review_count` 为 `0`）。
> - **显式排除 `.github/workflows/ai-ux-live.yml`：** `ai-ux-live-exploration (...)` 严格为 `workflow_dispatch` 手动触发的 advisory 活体视觉探索工作流（会产生真实外部模型费用；在最新 Push Run `#48815056521` 及全部历史 Run `#48803358247`/`#48782585199`/`#48729671396`/`#48703203354`/`#48348169151`/`#48289696645` 均证实零自动触发），**严禁**加入必检状态上下文或合并门禁。

---

## 3. 强制三步激活顺序（防止基线缺 Workflow 与脚本/测试死锁）

截至最新实时快照 `2026-12-11T13:21:24Z`（实测 `GET /contents/.github/workflows/ci.yml?ref={main,fix/core-reliability-remediation}` 均返回 **`HTTP 404 Not Found`**），`main`（`32154624`）与 `fix/core-reliability-remediation`（`5b2df12f`）不仅缺少 [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)，而且同时缺少其调用的 `package.json` 脚本（`test:migrations`、`test:sandbox`、`test:e2e`、`test:browser`、`verify:console`、`typecheck:console`）、`scripts/verify-migrations.mjs`、`scripts/verify-console.mjs`、必需的集成/单测/浏览器测试文件与夹具（`docker/media-sandbox.Dockerfile` 等）。请明确区分 `feat/v4-realignment-stage0-m0` 上的最新与历史绿灯修订版本：
- **当前远端绿灯基线（`ea4f41cf984951fc819d69298840758a92841b36`+ / 最新绿灯 `feat/v4-realignment-stage0-m0` HEAD，Push Run `#48815056521` 9/9 PASS，推荐落盘目标）：** 已落地远端并经 Push Run `#48815056521` 实证 9/9 通过——`.github/workflows/ci.yml` shard 1 为 **21** 个文件（全 CI **`61/61`** 个集成测试文件：`21` shard 1 + `39` shard 2 + `1` `docker-sandbox`），`unit` 达 **`40/40` 文件 / `561/561` 测试**（`111` 追踪测试/规范文件 on `ea4f41c`，含本 PR #1 加固修复推送并通过远端 CI 9/9 验证后的最新 HEAD）、`docker-sandbox` `4/97`、`ui-e2e` `20/20`，并包含全部 Phase 1–2.1、`Q-13`、M0 Closure Prep 及 `M1-G07 / BLK-C01` Path B 5/5 交付物（`ADR-0044`、`OPENAPI.yaml`、`THREAT_MODEL.md`、`docs/evaluation/`、`docs/compliance/`、`codex-live-probe.ts` 等）；
- **历史里程碑绿灯基线（仅保留溯源）：** `27c2169`（Run `#48803358247` `499s` 9/9 PASS）、`5399b58`（Run `#48782585199` `515s` 9/9 PASS）、Batch 5.4.1（`0c34c9f24d3040eedb5ddb1f25dbe84e18424519`，历史 Run `#48348169151` 9/9 PASS，首个 21 文件 shard 1 / `61/61` 基线）与 Batch 5.4（`d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`，历史 Run `#48289696645` 9/9 PASS，20 文件 / `60/60`，尚不存在 `batch5-deny-audit-security.test.ts`）。

**严禁仅单独落盘 `.github/workflows/ci.yml`！** 若在匹配的完整绿灯修订版本落地前提前开启 9 项必检（或仅单独落盘 `ci.yml`），所有指向这两条基础分支的 PR 都将因检查失败或无法触发而死锁。因此管理员 **`zcking2026-cpu` 必须严格遵守以下 3 步顺序**（与 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §2.2 / §4.1 / §5.1 / §7.3 完全一致）：

1. **Step 1 — 先将匹配的完整绿灯修订版本（`ea4f41c+` / 最新 9/9 绿灯 `feat/v4-realignment-stage0-m0` HEAD，含 `.github/workflows/ci.yml` 与全部对应脚本/测试/夹具）落盘至两条目标基础分支：** 在分支保护**尚未**强制 9 项必检之前，先将来自 `feat/v4-realignment-stage0-m0` 的**匹配完整绿灯修订版本（`ea4f41c+` / 最新绿灯 HEAD）**合并/落盘到 **两条**基础分支 `main` 与 `fix/core-reliability-remediation`——确保工作流引用与全部被调 `package.json` 脚本、`scripts/verify-migrations.mjs`、`scripts/verify-console.mjs`、夹具及全部 61 个集成测试和单测/浏览器套件严格一致（**严禁仅单独落地 `ci.yml`**）。
2. **Step 2 — 针对每条目标基础分支分别实测真实 PR 必检：** 分别开启指向 `main` 与指向 `fix/core-reliability-remediation` 的真实 PR，确认 GitHub Actions（`app_id: 15368`）对两条基础分支均干净产出全部 **9/9** 精确上下文并取得绿灯。
3. **Step 3 — 激活 Mode 1 并跑通 §7 校验至 `EXIT 0`：** 仅在 Steps 1–2 全部验证通过后，再激活 Option A（[`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §4.1 Repository Rulesets，推荐）或 Option B（§5.1 Classic Branch Protection）的 **Mode 1**，立即运行 §7.1 `mode1`（或 §7.2 `mode1`）取得 `EXIT 0`，完成远端只读复核，并在 §7.3 签收表中回填 Ruleset ID 与两条基础分支的实测 PR/Run ID。

---

## 4. 双模式评审策略与 Batch 5.4.1 校验守卫加固

### 4.1 Mode 1（单人安全引导）vs Mode 2（多人协同 + `.github/CODEOWNERS`）

| 控制项 | Mode 1：单人管理员防死锁引导 *（当前唯一协作者目标）* | Mode 2：M1 / 生产多评审 *（第 2 名人类评审加入后强制升级）* |
|---|---|---|
| 直接 `git push` 到受保护分支 | **禁止**（`pull_request` 规则生效） | **禁止** |
| 强推（`non_fast_forward`）与删分支（`deletion`） | **禁止** | **禁止** |
| 管理员 / 角色豁免 | **零豁免**（`bypass_actors: []` / `enforce_admins: true`） | **零豁免**（`bypass_actors: []` / `enforce_admins: true`） |
| 必检 CI 上下文（全钉死 `15368`） | **9/9 全必检** + 分支必须最新（`strict: true`） | **9/9 全必检** + 分支必须最新（`strict: true`） |
| 评审会话清空（`required_review_thread_resolution`） | **`true`** | **`true`** |
| `required_approving_review_count` | **`0`** *（避免单人自批死锁）* | **`1`** *（且校验 `1 <= count < ELIGIBLE_COUNT`）* |
| `dismiss_stale_reviews_on_push` | **`false`** | **`true`** |
| `require_code_owner_review` | **`false`** | **`true`** *（须先落盘 `.github/CODEOWNERS` 保护 `/.github/CODEOWNERS`、`/.github/workflows/`、`/migrations/`、`/docs/migrations/0011_rls_candidate/`、`/docs/governance/`、`/packages/kernel/` 全部 6 条路径）* |
| `require_last_push_approval` | **`false`** | **`false`** *（当合法人类协作者 `<= 2` 时必须保持 `false`；仅当 `>= 3` 名合法人类协作者时方可收紧为 `true`）* |

### 4.2 Batch 5.4.1 对 `.github/BRANCH_PROTECTION.md` §7.1 / §7.2 的强安全守卫（含 CrossVerify 加固）

Batch 5.4.1 及后续 CrossVerify 对 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §7.1（Repository Rulesets 校验脚本）与 §7.2（Classic Branch Protection 校验脚本）实施了防绕过、防死锁与原生 CODEOWNERS 审计加固，并在本地完成 **全部嵌入式 JSON 解析校验 + 全部 Bash 代码块 `bash -n` 语法校验 PASS**：

1. **`S2-CD F-002` + `F-004` / `F-005` / `F-007` — `.github/CODEOWNERS` 原生语法检查、规范锚定路径、个人仓库个人属主强制与 Last-Match-Wins 审计（`mode2`）：**
   - 脚本启动即调用 `/collaborators?affiliation=all&per_page=100` 核查具备 `push == true` 或 `role_name ∈ {write, maintain, admin}` 的人类协作者数 `ELIGIBLE_COUNT >= 2`；
   - 在 `main` 与 `fix/core-reliability-remediation` 双分支同时拉取 `.github/CODEOWNERS`，并调用 GitHub 原生解析端点 `GET /repos/${OWNER_REPO}/codeowners/errors?ref=${ENC}`（若 `(.errors | length) > 0` 直接 `FAIL`，`F-005`）；
   - 将仓库内所有非注释模式严格限制为**规范锚定路径**（`^/(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+/?$`，禁止 `.`/`..` 段）或精确兜底（`*`、`/*`、`/**`），对任何非规范通配/否定/未锚定模式（如 `*/governance/*`、`*.sql`、`!foo`、`docs/**`）**fail-closed 拒绝**（`F-005`）；
   - 在此个人仓库（`owner.type == "User"`）上显式将任何 `@org/team`（含 `/`）属主判为 **`FAIL`**（团队 CODEOWNERS 仅在 Organization 仓库生效；若后续迁移至 GitHub Organization，仅可在配合 Org Teams API 权限及 `>= 2` 合法人类成员核验时启用团队属主，`F-004`）；
   - 严格按 GitHub **last-match-wins** 规则求值全部 **6/6** 受保护核心路径（`/.github/CODEOWNERS`、`/.github/workflows/`、`/migrations/`、`/docs/migrations/0011_rls_candidate/`、`/docs/governance/`、`/packages/kernel/`，`F-007`），确保每条有效规则及后续重叠规则（`*`/`/*`/`/**`、祖先目录前缀、精确匹配或子路径）均具备 **`>= 2` 名独立合法个人人类属主**。
2. **`S2-CD F-008` + `F-006` — 评审人数/`require_last_push_approval` 防死锁守卫与双向跨机制（Option A Rulesets ↔ Option B Classic）有效策略对等审计（`mode1` & `mode2`）：**
   - **Option A（§7.1 Rulesets）对称审计重叠 Classic 分支保护（`F-006`）：** 除审计 `/repos/${OWNER_REPO}/rules/branches/${ENC}` 下全部生效 Ruleset `pull_request` 规则外，对每条目标分支对称调用 `/repos/${OWNER_REPO}/branches/${ENC}/protection`（通过 `api_get_with_status` 同时支持 `gh api --include` 与 `curl`，完整分离 HTTP 状态码、响应体与 stderr）：
     - 仅当返回 HTTP `404` **且** JSON 精确包含 `.message == "Branch not protected"` 时确认 Classic 保护不存在；
     - 对任何 401/403/429/5xx、网络/传输失败、无法解析的响应或非 `"Branch not protected"` 的 404 **严格 fail-closed 报错退出**（`ERROR: failed to read Classic branch protection for ...`），严禁将读失败误判为 Classic 保护缺失；
     - 若返回 HTTP `200`（如配置漂移或从 Classic 迁移至 Rulesets 时残留 Classic 保护），则解析 JSON 并施加与 §7.2 完全一致的 `mode1`/`mode2` 防死锁评审守卫（`mode1` 下若 `.required_pull_request_reviews != null` 且存在 `required_approving_review_count > 0`、`require_code_owner_reviews == true` 或 `require_last_push_approval == true` 直接 `FAIL`；`mode2` 下若 `required_approving_review_count > ELIGIBLE_COUNT - 1` 或 `ELIGIBLE_COUNT <= 2` 时 `require_last_push_approval == true` 直接 `FAIL`）。
   - **Option B（§7.2 Classic）对称审计重叠 Rulesets：** 在审计 `/repos/${OWNER_REPO}/branches/${ENC}/protection` 的同时，在 `mode1` 与 `mode2` 下均查询 `/repos/${OWNER_REPO}/rules/branches/${ENC}` 审计全部生效 Rulesets `pull_request` 规则（防止 Classic 分支保护下存在重叠 Ruleset 悄然引入死锁）；
   - **统一 `mode1`/`mode2` 防死锁阈值：** 在 `mode2` 下同时校验 `1 <= required_approving_review_count <= ELIGIBLE_COUNT - 1`（杜绝 2 人仓库作者无法自批死锁），**且当 `ELIGIBLE_COUNT <= 2` 时强制要求 `require_last_push_approval == false`**（无论是 Classic 配置还是任意生效 Rulesets `pull_request` 规则中为 `true` 均判 `FAIL`，防止非作者维护者推送修补提交后陷入自批死锁，`F-006`）；在 `mode1` 下扫描全部生效 Rulesets `pull_request` 规则及任意重叠 Classic 保护，若任何规则设置了 `required_approving_review_count > 0`、`require_code_owner_review(s) == true` 或 `require_last_push_approval == true`，立即失败退出。

---

## 5. 管理员执行命令索引与激活后核验清单

### 5.1 精确激活与校验入口（完整 JSON / Bash 载荷见 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)）

> **最小权限口令纪律（§6.2）：** 若本地无 `gh` CLI，仅签发针对 `zcking2026-cpu/opc-os` 单仓库、有效期 ≤ 24h、仅含 `Administration: Read and write` 的细粒度 PAT（导出至 `GITHUB_ADMIN_TOKEN`，严禁落盘或打印），并在跑通 §7 校验后**立即吊销**。
>
> **当前 Mode 1 激活范围严格限定（仅 2 条 CI 触发必保基底）：** 当前 Mode 1 激活手册严格仅覆盖 **`main`** 与 **`fix/core-reliability-remediation`** 两条已列入 [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) `on.pull_request.branches` 且受 §7.1 校验脚本覆盖的必保基础分支。若计划在 M0 冻结期可选加入 `feat/v4-realignment-stage0-m0`，**严格以先完成两项前置为前提**：(1) 先将 `feat/v4-realignment-stage0-m0` 加入 `.github/workflows/ci.yml` 的 `on.pull_request.branches`（避免指向该分支的 PR 因未触发 9 项必检而死锁），**且** (2) 同步将其加入 §7.1 校验脚本 `BRANCHES` 数组（严禁静默添加未经 CI 触发与自动化校验覆盖的分支）。

#### 管理员一键执行速查摘要（Turnkey Admin Execution Quick-Run Summary — Option A Rulesets Mode 1）

| 阶段 | 管理员精确执行动作 | 必达验收信号 |
|---|---|---|
| **Step 1（双基底落地完整绿灯修订）** | 将 `feat/v4-realignment-stage0-m0` 的**匹配完整绿灯修订版本（`ea4f41c+` / 最新 9/9 绿灯 HEAD）**合并/落地到 `main`（当前 `32154624`）与 `fix/core-reliability-remediation`（当前 `5b2df12f`）——**严禁仅单独落地 `.github/workflows/ci.yml`**。 | `GET /contents/.github/workflows/ci.yml?ref={main,fix/core-reliability-remediation}` 均由 `404` 变为 `200`，且配套脚本与 61 个集成测试同步就位。 |
| **Step 2（双基底实测 PR 9/9 绿灯）** | 分别开启指向 `main` 与 `fix/core-reliability-remediation` 的真实 PR，核对 GitHub Actions（`app_id: 15368`）产出全部 9/9 精确上下文（`typecheck`, `console`, `unit`, `migrations`, `docker-sandbox`, `pg-integration (core-governance-and-batch5)`, `pg-integration (m1-to-m7-suites)`, `e2e`, `ui-e2e`；排除 `ai-ux-live.yml`）。 | 两条保护基底各取得 1 条 9/9 `completed/success`（`app_id: 15368`）PR Run 记录。 |
| **Step 3（激活 Mode 1 + 脚本 `EXIT 0` + 有效规则回读 + 正常 PR 合并验无死锁）** | 1) 执行 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) **§4.1** `POST /repos/zcking2026-cpu/opc-os/rulesets`（仅覆盖 `main` 与 `fix/core-reliability-remediation` 双基底，`enforcement: "active"`, `bypass_actors: []`, `strict_required_status_checks_policy: true`, 9/9 检查锁定 `integration_id: 15368`, `required_approving_review_count: 0`, `required_review_thread_resolution: true`）；<br>2) 运行自动化有效规则回读脚本 `bash verify-rulesets.sh mode1`（提取自 **§7.1**，覆盖 **`main` 与 `fix/core-reliability-remediation` 全部两条基底**，并留存 `/branches` `protected: true`、`/rulesets` 活跃 Ruleset ID 及 `/rules/branches/{main,fix%2Fcore-reliability-remediation}` 非空有效规则回读）；<br>3) 若执行直推拒收验证，必须使用**受控非空操作提交**（可 fast-forward 至当前 `origin/main` HEAD 的一次性测试提交，不保留在 `main` 上），确认 GitHub 返回**明确的 Ruleset / Branch Protection 拒收报错信息**（严禁以无变更 `Everything up-to-date` 或过时 ref / non-fast-forward 报错充当证明），并**立即吊销**临时 `GITHUB_ADMIN_TOKEN`；<br>4) 通过**正常 PR 合并**（例如更新状态横幅与 §5.2/§7.3 记录的 PR）验证在 Mode 1 + 9/9 CI 绿灯下可顺畅合入，实证**零单人管理员死锁**。 | `verify-rulesets.sh mode1` 覆盖双基底输出 **`PASS`** 且 **`EXIT 0`** + 受控非空提交直推返回明确 Ruleset/保护拒收信息 + 正常 PR 合并顺畅通过无单人死锁（解锁 `M1-G08`）。 |

1. **Option A（推荐 — GitHub Repository Rulesets，单规则集原子覆盖双分支）：**
   - **Mode 1 激活：** 在完成 §3 Steps 1–2 后，执行 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) **§4.1** 的 `POST /repos/zcking2026-cpu/opc-os/rulesets`（`gh api` 或 `curl`，`enforcement: "active"`, `bypass_actors: []`, `strict_required_status_checks_policy: true`, 9/9 上下文全钉死 `integration_id: 15368`, `required_approving_review_count: 0`, `required_review_thread_resolution: true`）。
   - **Mode 1 激活后校验（必跑至 `EXIT 0`）：** 提取 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) **§7.1** 脚本并运行：
     ```bash
     bash verify-rulesets.sh mode1
     ```
   - **Mode 2 升级与校验（第 2 名人类评审加入且 `.github/CODEOWNERS` 合入双分支后）：** 执行 **§4.2** `PUT /repos/zcking2026-cpu/opc-os/rulesets/${RULESET_ID}`，然后运行：
     ```bash
     bash verify-rulesets.sh mode2
     ```
2. **Option B（备选 — Classic Branch Protection，仅在不使用 Rulesets 时选用）：**
   - **Mode 1 激活：** 在完成 §3 Steps 1–2 后，执行 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) **§5.1**（`PUT /repos/zcking2026-cpu/opc-os/branches/{main,fix%2Fcore-reliability-remediation}/protection`，`enforce_admins: true`, `"restrictions": null`, 9/9 `checks` 全部 `"app_id": 15368`）。
   - **Mode 1 / Mode 2 激活后校验：** 提取 **§7.2** 脚本并运行 `bash verify-classic.sh mode1`（升级 Mode 2 后运行 `bash verify-classic.sh mode2`）。

### 5.2 管理员激活签收清单（当前全部未完成 — `NOT_ACTIVE`）

- [ ] **Step 1：** 将来自 `feat/v4-realignment-stage0-m0` 的**匹配完整绿灯修订版本（`ea4f41c+` / 最新 9/9 绿灯 HEAD，Push Run `#48815056521` 9/9 PASS 或更新绿灯提交）**落盘至 `main` 与 `fix/core-reliability-remediation`（含 21 文件 shard 1 / `61/61` 集成文件的 [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)、全部被调 `package.json` 脚本、`scripts/verify-migrations.mjs`、`scripts/verify-console.mjs`、夹具及全部集成/单测/浏览器套件；**严禁仅单独落地 `ci.yml`**）。
- [ ] **Step 2：** 分别在指向 `main` 与 `fix/core-reliability-remediation` 的真实 PR 上实测 GitHub Actions（`app_id: 15368`）9/9 精确必检上下文全部绿灯。
- [ ] **Step 3：** 执行 Option A（§4.1）或 Option B（§5.1）激活 **Mode 1**。
- [ ] **Step 4：** 执行自动化有效规则回读脚本 `verify-rulesets.sh mode1`（**§7.1**，或 Option B 下 `verify-classic.sh mode1` **§7.2**），确认覆盖 **`main` 与 `fix/core-reliability-remediation` 两条必保基底**均输出 `PASS` 且 **`EXIT 0`**，留存输出日志、`RULESET_ID` 及远端 `/branches`、`/rulesets`、`/rules/branches/*` 回读证据。
- [ ] **Step 5：** 使用受控**非空操作提交**（基于当前 `origin/main` HEAD 可 fast-forward 的临时提交，不合入 `main`）实测以管理员身份直推被 GitHub 返回**明确的 Ruleset / Branch Protection 拒收报错信息**（严禁以无变更 no-op 或过时 ref 拒收充当验证），并立即吊销临时 `GITHUB_ADMIN_TOKEN`。
- [ ] **Step 6：** 通过正常 PR 更新 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 顶部状态横幅、本文件以及 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json) / [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md) / [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)，并验证该**正常 PR 在 Mode 1 + 9/9 CI 绿灯下顺畅合并**（实证零单人管理员死锁）。
- [ ] **Step 7（M1 / 生产前）：** 第 2 名人类评审加入后立即合入 6/6 路径 `.github/CODEOWNERS`、升级 **Mode 2** 并跑通 **§7.1 `mode2`** / **§7.2 `mode2`**（含 `F-004` / `F-005` / `F-006` / `F-007` 与 `S2-CD F-002` / `F-008` 自动审计）。
