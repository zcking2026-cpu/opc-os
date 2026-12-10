# OPC OS 当前权威基线报告（Current Baseline Snapshot — Batch 5.4.1 / Batch 5.4.2）

> **版本与证据一致性声明（Mandatory 6-Field Version Consistency Header）**
> - **Audit Baseline SHA:** `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` (`feat/v4-realignment-stage0-m0`; `chore(governance): Batch 5.4.1 evidence sync, DENY audit/redaction/RLS hardening & M0 final reassessment`, 39 files changed, `+16,370/-1,334`; CrossVerify `aud_2bdda2c65c345707` `F-001`..`F-005` `FIXED` + human sign-off; sole deferred residual edge case `F-006` at `packages/shared/src/redaction.ts:165,914`)
> - **Last Verified Remote CI SHA:** `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` (GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151), `run_number: 8`, `event: push`, `path: .github/workflows/ci.yml`, `app_id: 15368`, `2026-12-09T16:22:22Z–16:30:19Z` [wall-clock `7m 57s / 477s`], **9/9 Checks `completed/success`**; [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) zero auto-trigger — `workflow_runs_for_sha = 1` run only)
> - **Batch 5.4.2 Scope Notice:** **Batch 5.4.2 为纯治理文档同步与 Founder 决策就绪收敛（零修改代码、测试、活跃迁移文件 `migrations/0000..0010` 或 `opc_dev`），完全锚定于已推送并获远端 9/9 CI 全绿验证的 Batch 5.4.1 基线 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（Run `#48348169151`）。历史前序 CI 基线（Batch 5.4 `d0cd59c` Run `#48289696645`、Batch 5.3.1 `ce8aee2` Run `#48250600611`）仅作历史谱系保留，绝不再作为最新 CI 基线。**
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`（严格 6 级证据隔离；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-09T16:22:22Z–16:30:19Z`（远端 GitHub Actions CI Run `#48348169151` UTC 实测窗口）｜ `2026-12-09T17:31:23Z`（完整 6 端点 / 4 分支有效规则快照，含 `feat%2Fmagpie-codex-models`；`17:54:01Z` 复验一致）及 `2026-12-09T16:51:51Z`（初查：4 分支 + `rulesets` + 前 3 条有效规则）｜ `2026-12-09T16:13Z`（最近只读 `opc_dev` RLS 实查）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 Docker PG `16.16`；**非生产库**；本地 `opc_dev` 最近只读实查 `2026-12-09T16:13Z` 仍为 `0/129` RLS 表）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** ｜ **`NOT PRODUCTION-READY`** ｜ Founder 签批率 **`0%`（`0/51`）** ｜ 远端 Branch Protection **`NOT_ACTIVE`（`protected: false`）**

---

## 1. Git 仓库、远端分支与协作者实况快照（`2026-12-09T16:51:51Z`）

### 1.1 本地与远端 `HEAD` 基线一致性

在 Batch 5.4.2 治理基线同步实时核验节点（快照时间 `2026-12-09T16:51:51Z`），实测核验结果如下：

| 核验维度 | 实测真相（`2026-12-09T16:51:51Z`） | 核验方式 |
|---|---|---|
| **仓库远端地址** | `https://github.com/zcking2026-cpu/opc-os`（个人公开仓库，`default_branch: "main"`） | `git remote -v` / GitHub API |
| **当前活动分支** | `feat/v4-realignment-stage0-m0` | `git branch --show-current` |
| **本地 `HEAD` SHA** | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（`chore(governance): Batch 5.4.1 evidence sync, DENY audit/redaction/RLS hardening & M0 final reassessment`，`39` files changed，`+16,370/-1,334`） | `git rev-parse HEAD` |
| **远端 `origin/feat/v4-realignment-stage0-m0`** | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（与本地 `HEAD` 完全一致，`ahead/behind = 0/0`） | `git ls-remote origin` |
| **相对历史基线 `d0cd59c`（Batch 5.4）增量** | `1` commit（`d0cd59c..0c34c9f`；CrossVerify `aud_2bdda2c65c345707` `F-001`..`F-005` `FIXED` + 人工签收；唯一延期边界 `F-006` 位于 `packages/shared/src/redaction.ts:165,914`） | `git rev-list --count d0cd59c..0c34c9f` |
| **Batch 5.4.2 变更边界** | 纯治理文档同步（零修改代码、测试、`migrations/0000..0010` 或 `opc_dev`） | 作用域约束校验 |
| **活跃迁移目录 `migrations/` 变更** | 空（`git diff d0cd59c..0c34c9f -- migrations` = 空；`0000`–`0010` 共 11 份迁移全程零改动） | `git diff --stat d0cd59c..0c34c9f -- migrations` |

### 1.2 全量 4 条远端分支实盘清单

同时通过 `git ls-remote origin` 与经认证的 GitHub API / `github` MCP 交叉验证：`2026-12-09T16:51:51Z` 初查确认 4/4 分支 `protected: false`、`GET /repos/zcking2026-cpu/opc-os/rulesets` 返回 **`HTTP 200 []`**（`0` rulesets）及前 3 条分支有效规则端点（`main`、`fix/core-reliability-remediation`、`feat/v4-realignment-stage0-m0`）返回 `HTTP 200 []`（当时未查询 `feat/magpie-codex-models`）；随后于 **`2026-12-09T17:31:23.061Z`** 完成全部 **6 端点 / 4 分支有效规则**实查（并于 `2026-12-09T17:54:01.099Z` 实时复验一致，详见 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 与 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-18`），确认全部 4 条分支（含 `feat%2Fmagpie-codex-models`）有效规则均返回 **`HTTP 200 []`** → 状态 **`NOT_ACTIVE`**：

| 分支名 | 远端实测 HEAD SHA | `protected` 标志 | `/rules/branches/{branch}`（`17:31:23Z` 全量 / `17:54:01Z` 复验） | `.github/workflows/ci.yml` 状态 | 说明 |
|---|---|---:|---|---|---|
| `main` | `32154624cd5dbcd2e46e16e4e9cda9b42fab571c` | **`false`** | `HTTP 200 []`（`16:51:51Z` 初查及 `17:31:23Z` 全量均 `[]`） | **尚未落盘** | 默认基线分支；目标受保护分支（当前未激活） |
| `fix/core-reliability-remediation` | `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8` | **`false`** | `HTTP 200 []`（`16:51:51Z` 初查及 `17:31:23Z` 全量均 `[]`） | **尚未落盘** | Stage 0 历史稳定分支；目标受保护分支（当前未激活） |
| `feat/v4-realignment-stage0-m0` | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` | **`false`** | `HTTP 200 []`（`16:51:51Z` 初查及 `17:31:23Z` 全量均 `[]`） | **已存在（9 必检，61/61 集成）** | 当前 M0 对齐主开发分支（含 Batches 1–5.4.1；Run `#48348169151` 9/9 PASS） |
| `feat/magpie-codex-models` | `70fb634e8e4b594daa106370cbae84fce39f54c3` | **`false`** | `HTTP 200 []`（`2026-12-09T17:31:23Z` 6 端点全量补齐并经 `17:54:01Z` 复验一致；`16:51:51Z` 初查未查询此端点） | 非目标保护分支 | 历史特性分支（按设计不受保护） |

### 1.3 仓库协作者与权限实盘

经认证 `github` MCP `list_repository_collaborators`（历史复核与 `2026-12-09T16:51:51Z` 远端权限状态一致）核实：

- **唯一协作者：** `zcking2026-cpu`（`id: 344129867`, `role_name: "admin"`）。
- **治理影响：** 因 GitHub 禁止 PR 作者自批，远端分支保护激活必须采用 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §3.2 的 **Mode 1（单人管理员防死锁引导）**，并在第 2 名人类评审加入后立即升级为 **Mode 2 + `.github/CODEOWNERS`**（详见 [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)）。

---

## 2. 远端 GitHub Actions CI 权威基线与历史运行谱系

### 2.1 当前最新已核验远端 CI 绿灯运行：Batch 5.4.1 Run `#48348169151`（`0c34c9f`）

- **Workflow:** [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)（`CI`，`run_number: 8`，`event: push`）
- **Run ID / URL:** [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151)（`https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151`）
- **Verified Commit SHA:** `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（`feat/v4-realignment-stage0-m0`）
- **Check App Identity:** GitHub Actions（`app_slug: "github-actions"`, **`app_id: 15368`**）
- **Real GitHub Actions UTC Window:** `2026-12-09T16:22:22Z` → `2026-12-09T16:30:19Z`（墙钟总耗时 **`7m 57s / 477s`**）
- **Verdict:** **9/9 Checks `completed/success`**（零跳过、零 `--passWithNoTests`）
- **Live Spend Guard:** [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 保持 **零自动触发**（`workflow_runs_for_sha = 1` run only；常规 Push/PR CI 外部活体模型费用为 \$0）

| # | Check Context（精确必检名） | Job ID | UTC 起止窗口（`2026-12-09`） | 耗时 | 实测结论 | 关键覆盖与数量 |
|---:|---|---|---|---:|---|---|
| 1 | `console` | `#148460975854` | `16:22:25Z–16:22:47Z` | `22s` | **`completed/success`** | `@opc/console` 生产构建与契约校验（`pnpm verify:console`，`4/4` 文件 / `35/35` 测试，`index-BCo-rusc.js`） |
| 2 | `migrations` | `#148460975841` | `16:22:25Z–16:22:52Z` | `27s` | **`completed/success`** | 临时 PG16 干净迁移（`0000`–`0010`）、幂等重放、129 表 / 499 FK 与 Founder §6 `0011_*` 守卫（`11/11`） |
| 3 | `docker-sandbox` | `#148460976017` | `16:22:25Z–16:22:53Z` | `28s` | **`completed/success`** | 真实 Docker 沙盒安全隔离与编码运行时测试（含 `sandbox-security.test.ts`） |
| 4 | `unit` | `#148460975789` | `16:22:25Z–16:22:54Z` | `29s` | **`completed/success`** | 严格单测套件（`passWithNoTests: false`，**`37/37` 文件 / `487/487` 测试**，含 `bus-denied-audit.test.ts` **8/8** & `redaction.test.ts` **5/5**） |
| 5 | `typecheck` | `#148460975923` | `16:22:25Z–16:23:18Z` | `53s` | **`completed/success`** | 全仓 TypeScript + `@opc/console` 类型检查 |
| 6 | `e2e` | `#148460975802` | `16:22:25Z–16:24:22Z` | `117s` (`1m 57s`) | **`completed/success`** | Phase 1–7 端到端验收套件（`7` 文件 / `23` 用例，PG16 + Docker） |
| 7 | `pg-integration (m1-to-m7-suites)` | `#148460975765` | `16:22:25Z–16:26:53Z` | `268s` (`4m 28s`) | **`completed/success`** | **`39` 文件**全量 M1–M7 PG16 集成套件（含 `m1-budget-and-quota` 9/9） |
| 8 | `ui-e2e` | `#148460974944` | `16:22:25Z–16:26:54Z` | `269s` (`4m 29s`) | **`completed/success`** | Playwright Chromium + `@playwright/mcp` 浏览器 E2E、4 视口响应式、WCAG 2.1 AA（**`20/20`**） |
| 9 | `pg-integration (core-governance-and-batch5)` | `#148460975824` | `16:22:25Z–16:30:19Z` | `474s` (`7m 54s`) | **`completed/success`** | **`21` 文件**核心治理与 Batch 1–5.4.1 PG16 集成套件（含新入网 `batch5-deny-audit-security.test.ts` **8/8**；全仓 **`61/61`** 集成文件 100% 入网 CI） |

> **严格边界声明：** 上表 Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) 完整验证了 **`0c34c9f24d3040eedb5ddb1f25dbe84e18424519`**（Batch 5.4.1 全量代码/测试/CI 变更，叠加 CrossVerify `aud_2bdda2c65c345707` `F-001`..`F-005` `FIXED` + 人工签收，唯一延期边界 `F-006` 见 `packages/shared/src/redaction.ts:165,914`）在干净 `ubuntu-latest` Runner 上的远端 CI 9/9 绿灯结果。Batch 5.4.2 仅执行治理文档基线同步与 Founder 决策包梳理（零代码、零测试、零迁移变更），仍以 `0c34c9f` / Run `#48348169151` 为唯一最新远端 CI 验证基线。

### 2.2 远端 CI 历史演进谱系（保留历史前序基线与失败实录，绝不涂改）

| Batch | Commit SHA | GitHub Actions Run ID | 结果 | 关键说明 |
|---|---|---|---|---|
| **Batch 5.1** *(历史前序基线)* | `4abf5896b0799d388c1e9a897c60bc855c3c0de7` | Run #2 (`#48055042577`) | **8/8 PASS** | 首批干净 Ubuntu Runner 全绿（尚未接入 `ui-e2e`） |
| **Batch 5.2** *(历史前序基线)* | `7ad767123411819772944cc4d595d8b06a148cb8` | Run #4 | **9/9 PASS** | 首次接入 `ui-e2e` Playwright/WCAG 门禁并全绿 |
| **Batch 5.3** *(历史失败实录)* | `2e3a8c222ccaf8aebdefa0119453d79d0cccad87` | [`#48208520032`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48208520032) | **FAIL** *(历史实录)* | `pg-integration (m1-to-m7-suites)` 暴露 `m1-budget-and-quota.test.ts` `expected RESERVED to be QUEUED` 滚动窗竞态失败 |
| **Batch 5.3.1** *(历史前序基线)* | `ce8aee2806364df3a26457f7282701e06b8b9d23` | [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) | **9/9 PASS** | 根治 `guard.ts`/`quota-queue.ts` 锁后时钟与原子配额竞态，`39/189` 全绿恢复 |
| **Batch 5.4** *(历史前序基线)* | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` | [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) | **9/9 PASS** | `2026-12-09T11:16:26Z–11:25:33Z`；44 API 加固、`0011` 暂存演练、shard 1 扩至 `20/187`、`M0_CLOSURE_REVIEW.md` 同步（已由 `#48348169151` 替代为历史前序基线） |
| **Batch 5.4.1** *(当前最新 CI 基线)* | **`0c34c9f24d3040eedb5ddb1f25dbe84e18424519`** | [**`#48348169151`**](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) (Run #8) | **9/9 PASS** | `2026-12-09T16:22:22Z–16:30:19Z` (`477s`)；`DENY` 审计 Tests A–H、脱敏与 Oracle 加固、`0011` `pg_temp`/属主门禁、`unit` 37/487、shard 1 扩至 **21 文件**（`61/61` 集成入网）、`ai-ux-live.yml` 零触发 |
| **Batch 5.4.2** *(纯治理文档同步)* | *锚定于已验基线 `0c34c9f`* | *复用 `#48348169151` 代码/CI 基线* | *Docs-Only Sync* | 纯治理文档基线同步与 Founder 决策就绪收敛（零代码/测试/迁移/`opc_dev` 变更） |

---

## 3. 本地开发数据库（`opc_dev`）与迁移不可变性实况

通过只读探针 `docker exec opc-postgres psql -U opc -d opc_dev`（最近只读复核 `2026-12-09T16:13Z`）复核本地开发库（`pgvector/pgvector:pg16`, PG `16.16`, `127.0.0.1:54329`）：

| 实测指标 | 当前值 | 治理红线对照（Founder §6） |
|---|---:|---|
| **`total_opc_tables`** | **`129`** | 与 `migrations/0000`–`0010` 完全一致 |
| **`rls_enabled`** | **`0`** | `opc_dev` 全程零触碰（最近只读复核 `2026-12-09T16:13Z`），严禁在 §6 签批前切库 |
| **`rls_forced`** | **`0`** | 非特权角色与强制 RLS 仅在一次性 Docker PG16 容器演练 |
| **`migrations/` 目录差异** | **空（0 文件修改）** | `git diff d0cd59c..0c34c9f -- migrations` 为空；活跃迁移维持 11 份，`founder_sec6_guard: 0 unapproved 0011_*` |
| **候选迁移暂存位置** | `docs/migrations/0011_rls_candidate/` | 严格暂存态；Batch 5.4.1 已补齐 `GAP-RLS-01/02/06/07b`、原子单 `DO` 回滚与 Test 11 `F-002` 前向门禁加固，完成 **`11/11`** 专属一次性容器 + **`1/1`** 隔离临时库 = **`12/12 PASS`** 验证，并已在远端 CI Run `#48348169151` `pg-integration (core-governance-and-batch5)` 中全绿通过（[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`/`EV-18`）；正式切库前仍需完成 `105` 处直连非 `client` `*.query(...)` 调用点（含 `background-runtime.ts` `67` 处）改造 |

---

## 4. Batch 5.4.1 已验证代码/测试基线（`0c34c9f`）与自动化测试规模

### 4.1 自动化测试文件总盘点（`105 → 108`）

Batch 5.4.1（`0c34c9f24d3040eedb5ddb1f25dbe84e18424519`）新增 **3** 份高密度安全验证套件（`packages/kernel/test/bus-denied-audit.test.ts`、`packages/shared/test/redaction.test.ts`、`tests/integration/batch5-deny-audit-security.test.ts`），使全仓自动化测试/浏览器规范文件由 **`105` 增至 `108`**，且已于远端 CI Run `#48348169151` 全量实跑通过：

| 测试类别 | 路径 | 文件数 | CI 覆盖归属 |
|---|---|---:|---|
| 子包单元测试 | `packages/*/test/*.test.ts` | **`31`** | `unit`（全量） + `docker-sandbox`（3 份沙盒/编码运行时单测） |
| 顶层单元测试 | `tests/unit/*.test.ts` | **`6`** | `unit`（全量） |
| PG16 集成测试 | `tests/integration/*.test.ts` | **`61`** | **`61/61` 全接入 CI**：`21`（shard 1 `core-governance-and-batch5`）+ `39`（shard 2 `m1-to-m7-suites`）+ `1`（`sandbox-security.test.ts` → `docker-sandbox`） |
| 端到端接受测试 | `tests/e2e/*.test.ts` | **`7`** | `e2e`（`pnpm test:e2e`） |
| **`.test.ts` 小计** | — | **`105`** | 全仓强制 `passWithNoTests: false` |
| 浏览器 Playwright 套件 | `tests/browser/*.spec.ts` | **`3`** | `ui-e2e`（`pnpm test:browser`） |
| **全仓自动化测试总计** | — | **`108`** | 常规 CI 自动化活体模型 E2E 仍为 **`0`**（`ai-ux-live.yml` 手动触发，零自动运行） |

### 4.2 Batch 5.4.1 本地预推与远端 CI 双重验收摘要（`0c34c9f`；详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17` / `EV-18`）

| 验证模块 | 本地预推与远端 CI Run `#48348169151` 实测结果 | 详单归档 |
|---|---|---|
| 类型检查与 Console 契约（`pnpm typecheck` / `pnpm verify:console`） | 本地与远端 CI 双绿：`typecheck` `#148460975923`（`53s`）**`completed/success`**；`console` `#148460975854`（`22s`，`4/4` 文件 / `35/35` PASS，`index-BCo-rusc.js`）**`completed/success`** | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17` / `EV-18`) |
| 全仓单元测试（`pnpm test:unit`） | 本地与远端 CI `unit` `#148460975789`（`29s`）双绿：**37/37 文件，487/487 PASS**（含 `bus-denied-audit.test.ts` **8/8** [Tests A–H]、`redaction.test.ts` **5/5**） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17` / `EV-18`) |
| `CommandBus` `DENY` 审计安全加固（Stage 3） | 单元 `bus-denied-audit.test.ts` **8/8** + PG16/HTTP `batch5-deny-audit-security.test.ts` **8/8**（Tests A–H，含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H；已在远端 CI `unit` 29s 与 shard 1 `core-governance-and-batch5` `#148460975824` 474s **21 文件**双双 PASS） | [DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17` / `EV-18`) |
| API 授权、存在性 Oracle、媒体票据撤销与脱敏（Stage 4） | `batch5-api-auth-matrix.test.ts` **12/12 PASS** + `redaction.test.ts` **5/5 PASS**（已在远端 CI Run `#48348169151` 通过；CrossVerify `aud_2bdda2c65c345707` `F-001`..`F-005` `FIXED` + 人工签收，唯一延期边界 `F-006` 显式登记于 `packages/shared/src/redaction.ts:165,914`） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17` / `EV-18`) |
| 暂存 `0011` RLS `pg_temp` / `pg_default_acl` / 原子回滚与前向属主门禁加固（Stage 5） | `batch5-rls-migration-readiness.test.ts`（专属一次性 PG `16.16` 容器 **11/11 PASS**，含原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁）+ `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 **1/1 PASS**）= **12/12 PASS**；远端 CI `migrations` `#148460975841`（`27s`，129 表 / 499 FK，`founder_sec6_guard: 0`）与 shard 1 双绿 | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17` / `EV-18`) |
| 分支保护规范与校验脚本（Stage 2） | [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) **6/6 JSON** + **7/7 `bash -n`** PASS；`2026-12-09T16:51:51Z` 初查（4 分支 `protected: false`、`/rulesets` `HTTP 200 []`、前 3 条有效规则 `[]`）及 `2026-12-09T17:31:23Z` 完整 6 端点实查（4/4 有效规则 `HTTP 200 []`，`17:54:01Z` 复验一致）均确认远端仍 `NOT_ACTIVE` | [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17` / `EV-18`) |

---

## 5. 当前门禁总态与配套治理文档索引

| 治理维度 | 当前权威判定 | 权威文档 |
|---|---|---|
| **Batch 5.4.2 治理同步总报告** | 全仓治理文档已同步至已验证远端 CI 基线 `0c34c9f` / Run `#48348169151`（零代码/测试/迁移修改） | [GOVERNANCE_SYNCHRONIZATION_REPORT.md](./GOVERNANCE_SYNCHRONIZATION_REPORT.md) |
| **M0 阶段收口 / M1 准入** | **`M0 NOT_CLOSED / DO NOT ENTER M1`**（31 项 `PK00`–`PK03`：`1 VERIFIED / 27 PARTIAL / 3 BLOCKED / 0 NOT_STARTED`；全量 301 项：`36/216/7/10/32/0 = 301`） | [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) / [M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md) |
| **Founder 签批台账与 RLS 决策包** | **`0%`（`0/51` 全量决策项已签）**；§6 方案 A/B 专向决策包已就绪待签批 | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) / [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) |
| **生产就绪与真实商业证据** | **`NOT PRODUCTION-READY` ｜ `REAL_PRODUCTION_BUSINESS = 0`** | [RELEASE_READINESS.md](./RELEASE_READINESS.md) |
| **远端 GitHub 分支保护** | **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**（`2026-12-09T16:51:51Z` 初查 4/4 分支 `protected: false`、`/rulesets` `HTTP 200 []`、前 3 条有效规则 `[]`；`2026-12-09T17:31:23Z` 完整 6 端点实查确认 4/4 有效规则 `HTTP 200 []`，`17:54:01Z` 复验一致） | [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) / [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) |
| **`CommandBus` `DENY` 审计安全审查** | Stage 3 全部缺陷 `A-1` / `B-1..B-4` / `C-1..C-3` / `D-1..D-3` / `E-1..E-3` + Round-2 `F-001`/`F-002` 已在本地与远端 CI Run `#48348169151` 经单元（**8/8**，`unit` `29s`）+ PG16/HTTP（**8/8**，shard 1 `474s` `21` 文件）Tests A–H 双重验证通过（详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17` / `EV-18`） | [DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md) |
| **44 入口 API 授权矩阵与缺口收敛计划** | **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（`batch5-api-auth-matrix.test.ts` **12/12** 与 `redaction.test.ts` **5/5** 已在 Run `#48348169151` 验证；剩余 28 `PARTIAL` + 3 `NOT_STARTED` 收敛路线见专项缺口计划） | [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) / [API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md) |
| **PostgreSQL 129 表 RLS 暂存就绪** | 专属一次性容器 **11/11** + `withIsolatedTestDb` 隔离临时库原型 **1/1** = **12/12 PASS**（Run `#48348169151` 已通过，见 `EV-17`/`EV-18`）；`opc_dev` 严格保持 **`0/129`** RLS（`2026-12-09T16:13Z` 只读复核，等待 Founder §6 签批） | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) / [RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md) |
| **全历史实施与探针证据台账** | `EV-01`–`EV-18` 全链可追溯（含 Run `#48348169151` 全 9 Job 实录） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) |
