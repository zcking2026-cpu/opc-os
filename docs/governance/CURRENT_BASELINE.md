# OPC OS 当前权威基线报告（Current Baseline Snapshot — Batch 5.4 / Batch 5.4.1）

> **版本与证据一致性声明（Mandatory 6-Field Version Consistency Header）**
> - **Audit Baseline SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (`feat/v4-realignment-stage0-m0`; delta vs previous reviewed baseline `d0cd59c` = `0` commits; working tree clean before Batch 5.4.1 edits)
> - **Last Verified Remote CI SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645), `https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645`, `app_id: 15368`, `2026-12-09T11:16:26Z–11:25:33Z`, **9/9 Checks `completed/success`**; [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) zero auto-trigger)
> - **Batch 5.4.1 Pending Push Notice:** **Batch 5.4.1 本地加固与治理文档变更尚未推送至远端 CI；严禁将基线提交 `d0cd59c` 的 Run `#48289696645` 冒充为新 Batch 5.4.1 提交的远端 CI 验收证据！（Batch 5.4.1 local hardening/doc changes have NOT yet been pushed to remote CI; NEVER pass off `d0cd59c` Run `#48289696645` as remote CI verification for the new Batch 5.4.1 commit!）**
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`（严格 6 级证据隔离；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-09`（远端 Git / CI / Branch Protection 实时快照 `2026-12-09T11:33:23Z`；Batch 5.4.1 本地验证 `2026-12-09`）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 Docker PG `16.16`；**非生产库**；本地 `opc_dev` 只读实查仍为 `0/129` RLS 表）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** ｜ **`NOT PRODUCTION-READY`** ｜ Founder 签批率 **`0%`（`0/51`）** ｜ 远端 Branch Protection **`NOT_ACTIVE`（`protected: false`）**

---

## 1. Git 仓库、远端分支与协作者实况快照（`2026-12-09T11:33:23Z`）

### 1.1 本地与远端 `HEAD` 基线一致性

在 Batch 5.4.1 本地加固变更开始前（快照时间 `2026-12-09T11:33:23Z`），实测核验结果如下：

| 核验维度 | 实测真相（`2026-12-09T11:33:23Z`） | 核验方式 |
|---|---|---|
| **仓库远端地址** | `https://github.com/zcking2026-cpu/opc-os`（个人公开仓库，`default_branch: "main"`） | `git remote -v` / GitHub API |
| **当前活动分支** | `feat/v4-realignment-stage0-m0` | `git branch --show-current` |
| **本地 `HEAD` SHA** | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`（`feat(governance): Batch 5.4 M0 governance and readiness closure`） | `git rev-parse HEAD` |
| **远端 `origin/feat/v4-realignment-stage0-m0`** | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`（与本地 `HEAD` 完全一致，`ahead/behind = 0/0`） | `git ls-remote origin` |
| **相对上次已审基线 `d0cd59c` 增量** | `deltaVsPrev = 0/0`（`0` commits） | `git rev-list --left-right --count` |
| **Batch 5.4.1 启动前工作区** | 干净（`working tree clean`） | `git status --short` |
| **活跃迁移目录 `migrations/` 变更** | 空（`git diff migrations/` = 空；`0000`–`0010` 共 11 份迁移全程零改动） | `git diff --stat migrations/` |

### 1.2 全量 4 条远端分支实盘清单

同时通过 `git ls-remote origin` 与经认证的 `github` MCP `list_branches`（`2026-12-09T11:33:23Z`）交叉验证：

| 分支名 | 远端实测 HEAD SHA | `protected` 标志 | `/rules/branches/{branch}` | `.github/workflows/ci.yml` 状态 | 说明 |
|---|---|---:|---|---|---|
| `main` | `32154624cd5dbcd2e46e16e4e9cda9b42fab571c` | **`false`** | `200 []` | **尚未落盘** | 默认基线分支；目标受保护分支（当前未激活） |
| `fix/core-reliability-remediation` | `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8` | **`false`** | `200 []` | **尚未落盘** | Stage 0 历史稳定分支；目标受保护分支（当前未激活） |
| `feat/v4-realignment-stage0-m0` | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` | **`false`** | `200 []` | **已存在（9 必检）** | 当前 M0 对齐主开发分支（含 Batches 1–5.4） |
| `feat/magpie-codex-models` | `70fb634e8e4b594daa106370cbae84fce39f54c3` | **`false`** | `200 []` | 非目标保护分支 | 历史特性分支（按设计不受保护） |

### 1.3 仓库协作者与权限实盘

经认证 `github` MCP `list_repository_collaborators`（`2026-12-09T11:33:23Z`）核实：

- **唯一协作者：** `zcking2026-cpu`（`id: 344129867`, `role_name: "admin"`）。
- **治理影响：** 因 GitHub 禁止 PR 作者自批，远端分支保护激活必须采用 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §3.2 的 **Mode 1（单人管理员防死锁引导）**，并在第 2 名人类评审加入后立即升级为 **Mode 2 + `.github/CODEOWNERS`**（详见 [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)）。

---

## 2. 远端 GitHub Actions CI 权威基线与历史运行谱系

### 2.1 最近一次已核验远端 CI 绿灯运行：Batch 5.4 Run `#48289696645`（`d0cd59c`）

- **Workflow:** [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)（`CI`）
- **Run ID / URL:** [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)（`https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645`）
- **Verified Commit SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`（`feat/v4-realignment-stage0-m0`）
- **Check App Identity:** GitHub Actions（`app_slug: "github-actions"`, **`app_id: 15368`**）
- **Execution Window:** `2026-12-09T11:16:26Z` – `2026-12-09T11:25:33Z`
- **Verdict:** **9/9 Checks `completed/success`**（零跳过、零 `--passWithNoTests`）
- **Live Spend Guard:** [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 保持 **零自动触发**（常规 Push/PR CI 外部活体模型费用为 \$0）

| # | Check Context（精确必检名） | Job ID | 耗时 | 实测结论 | 关键覆盖与数量 |
|---:|---|---|---:|---|---|
| 1 | `ui-e2e` | `148253594714` | `217s` | **`completed/success`** | Playwright Chromium + `@playwright/mcp` 浏览器 E2E、4 视口响应式、WCAG 2.1 AA（`20/20`） |
| 2 | `e2e` | `148253595053` | `112s` | **`completed/success`** | Phase 1–7 端到端验收套件（`7` 文件 / `23` 用例，PG16 + Docker） |
| 3 | `console` | `148253595120` | `29s` | **`completed/success`** | `@opc/console` 生产构建与契约校验（`pnpm verify:console`） |
| 4 | `unit` | `148253595134` | `27s` | **`completed/success`** | 严格单测套件（`passWithNoTests: false`，`pnpm test:unit`） |
| 5 | `pg-integration (m1-to-m7-suites)` | `148253595147` | `543s` | **`completed/success`** | **`39` 文件 / `189` 用例**全量 M1–M7 PG16 集成套件（含 `m1-budget-and-quota` 9/9） |
| 6 | `typecheck` | `148253595212` | `46s` | **`completed/success`** | 全仓 TypeScript + `@opc/console` 类型检查 |
| 7 | `migrations` | `148253595262` | `38s` | **`completed/success`** | 临时 PG16 干净迁移（`0000`–`0010`）、幂等重放、129 表 / 499 FK 与 Founder §6 `0011_*` 守卫 |
| 8 | `docker-sandbox` | `148253595360` | `29s` | **`completed/success`** | 真实 Docker 沙盒安全隔离与编码运行时测试（含 `sandbox-security.test.ts`） |
| 9 | `pg-integration (core-governance-and-batch5)` | `148253595423` | `473s` | **`completed/success`** | **`20` 文件 / `187` 用例**核心治理与 Batch 1–5.4 PG16 集成套件（含 `approval-history-api.test.ts`） |

> **严格边界声明：** 上表 Run `#48289696645` 仅证明 **`d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`**（Batch 5.4）在干净 `ubuntu-latest` Runner 上的远端 CI 结果。Batch 5.4.1 本地工作区变更（见 §4）尚未提交推送，推送后必须实跑取得新的远端 9/9 Run ID 方可刷新 CI 基线。

### 2.2 远端 CI 历史演进谱系（保留失败实录，绝不涂改）

| Batch | Commit SHA | GitHub Actions Run ID | 结果 | 关键说明 |
|---|---|---|---|---|
| **Batch 5.1** | `4abf5896b0799d388c1e9a897c60bc855c3c0de7` | Run #2 (`#48055042577`) | **8/8 PASS** | 首批干净 Ubuntu Runner 全绿（尚未接入 `ui-e2e`） |
| **Batch 5.2** | `7ad767123411819772944cc4d595d8b06a148cb8` | Run #4 | **9/9 PASS** | 首次接入 `ui-e2e` Playwright/WCAG 门禁并全绿 |
| **Batch 5.3** | `2e3a8c222ccaf8aebdefa0119453d79d0cccad87` | [`#48208520032`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48208520032) | **FAIL** *(历史实录)* | `pg-integration (m1-to-m7-suites)` 暴露 `m1-budget-and-quota.test.ts` `expected RESERVED to be QUEUED` 滚动窗竞态失败 |
| **Batch 5.3.1** | `ce8aee2806364df3a26457f7282701e06b8b9d23` | [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611) | **9/9 PASS** | 根治 `guard.ts`/`quota-queue.ts` 锁后时钟与原子配额竞态，`39/189` 全绿恢复 |
| **Batch 5.4** | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` | [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) | **9/9 PASS** | 44 API 加固、`0011` 暂存演练、shard 1 扩至 `20/187`、`M0_CLOSURE_REVIEW.md` 同步 |
| **Batch 5.4.1** | *（本地未推送工作区，基于 `d0cd59c`）* | **PENDING PUSH** | *本地验证 PASS* | 严禁以 `#48289696645` 替代；待提交推送后实跑补录 |

---

## 3. 本地开发数据库（`opc_dev`）与迁移不可变性实况

通过只读探针 `docker exec opc-postgres psql -U opc -d opc_dev` 复核本地开发库（`pgvector/pgvector:pg16`, PG `16.16`, `127.0.0.1:54329`）：

| 实测指标 | 当前值 | 治理红线对照（Founder §6） |
|---|---:|---|
| **`total_opc_tables`** | **`129`** | 与 `migrations/0000`–`0010` 完全一致 |
| **`rls_enabled`** | **`0`** | `opc_dev` 全程零触碰，严禁在 §6 签批前切库 |
| **`rls_forced`** | **`0`** | 非特权角色与强制 RLS 仅在一次性 Docker PG16 容器演练 |
| **`migrations/` 目录差异** | **空（0 文件修改）** | 活跃迁移维持 11 份，`founder_sec6_guard: 0 unapproved 0011_*` |
| **候选迁移暂存位置** | `docs/migrations/0011_rls_candidate/` | 严格暂存态；Batch 5.4.1 已补齐 `GAP-RLS-01/02/06/07b`、原子单 `DO` 回滚与 Test 11 `F-002` 前向门禁加固，完成 **`11/11`** 专属一次性容器 + **`1/1`** 隔离临时库 = **`12/12 PASS`** 验证（[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`） |

---

## 4. Batch 5.4.1 本地未推送增量与自动化测试规模

### 4.1 自动化测试文件总盘点（`105 → 108`）

Batch 5.4.1 新增 **3** 份高密度安全验证套件（`packages/kernel/test/bus-denied-audit.test.ts`、`packages/shared/test/redaction.test.ts`、`tests/integration/batch5-deny-audit-security.test.ts`），使全仓自动化测试/浏览器规范文件由 **`105` 增至 `108`**：

| 测试类别 | 路径 | 文件数 | CI 覆盖归属 |
|---|---|---:|---|
| 子包单元测试 | `packages/*/test/*.test.ts` | **`31`** | `unit`（全量） + `docker-sandbox`（3 份沙盒/编码运行时单测） |
| 顶层单元测试 | `tests/unit/*.test.ts` | **`6`** | `unit`（全量） |
| PG16 集成测试 | `tests/integration/*.test.ts` | **`61`** | **`61/61` 全接入 CI**：`21`（shard 1 `core-governance-and-batch5`）+ `39`（shard 2 `m1-to-m7-suites`）+ `1`（`sandbox-security.test.ts` → `docker-sandbox`） |
| 端到端接受测试 | `tests/e2e/*.test.ts` | **`7`** | `e2e`（`pnpm test:e2e`） |
| **`.test.ts` 小计** | — | **`105`** | 全仓强制 `passWithNoTests: false` |
| 浏览器 Playwright 套件 | `tests/browser/*.spec.ts` | **`3`** | `ui-e2e`（`pnpm test:browser`） |
| **全仓自动化测试总计** | — | **`108`** | 常规 CI 自动化活体模型 E2E 仍为 **`0`**（`ai-ux-live.yml` 手动触发） |

### 4.2 Batch 5.4.1 本地验证实况摘要（`2026-12-09`，待推远端 CI — 权威逐套件详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）

| 验证模块 | 本地执行结果 | 详单归档 |
|---|---|---|
| 类型检查与 Console 契约（`pnpm typecheck` / `pnpm verify:console`） | `pnpm typecheck` **EXIT 0**（`tsc -b && tsc -p tsconfig.test.json --noEmit`）；`pnpm verify:console` **4/4 文件，35/35 PASS**（`index-BCo-rusc.js`） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17`) |
| 全仓单元测试（`pnpm test:unit`） | **37/37 文件，487/487 PASS**（含 `bus-denied-audit.test.ts` **8/8** [Tests A–H]、`redaction.test.ts` **5/5**） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17`) |
| `CommandBus` `DENY` 审计安全加固（Stage 3） | 单元 `bus-denied-audit.test.ts` **8/8** + PG16/HTTP `batch5-deny-audit-security.test.ts` **8/8**（Tests A–H，含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H；已接入 CI shard 1 → `21` 文件） | [DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17`) |
| API 授权、存在性 Oracle、媒体票据撤销与脱敏（Stage 4） | `batch5-api-auth-matrix.test.ts` **12/12 PASS**（Section 9 含 Round-2 `F-003` 直接调用 Kernel `readEvents()` Digest `]`/`}` 回归）+ `redaction.test.ts` **5/5 PASS**（含 Round-2 `F-003` 引号/转义感知脱敏） | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17`) |
| 暂存 `0011` RLS `pg_temp` / `pg_default_acl` / 原子回滚与前向属主门禁加固（Stage 5） | `batch5-rls-migration-readiness.test.ts`（专属一次性 PG `16.16` 容器 **11/11 PASS**，含原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁）+ `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 **1/1 PASS**）= **12/12 PASS**；`pnpm test:migrations` **11/11 PASS**（129 表 / 499 FK，`founder_sec6_guard: 0`，0 泄漏库） | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17`) |
| 分支保护规范与校验脚本（Stage 2） | [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) **6/6 JSON** + **7/7 `bash -n`** PASS；远端仍 `NOT_ACTIVE` | [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) / [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) (`EV-17`) |

---

## 5. 当前门禁总态与配套治理文档索引

| 治理维度 | 当前权威判定 | 权威文档 |
|---|---|---|
| **M0 阶段收口 / M1 准入** | **`M0 NOT_CLOSED / DO NOT ENTER M1`**（31 项 `PK00`–`PK03`：`1 VERIFIED / 27 PARTIAL / 3 BLOCKED / 0 NOT_STARTED`） | [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) |
| **Founder 签批台账** | **`0%`（`0/51` 全量决策项已签）** | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) |
| **生产就绪与真实商业证据** | **`NOT PRODUCTION-READY` ｜ `REAL_PRODUCTION_BUSINESS = 0`** | [RELEASE_READINESS.md](./RELEASE_READINESS.md) |
| **远端 GitHub 分支保护** | **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**（4/4 分支 `protected: false`） | [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) / [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) |
| **`CommandBus` `DENY` 审计安全审查** | Stage 3 全部缺陷 `A-1` / `B-1..B-4` / `C-1..C-3` / `D-1..D-3` / `E-1..E-3` + Round-2 `F-001`（`ACTIVE_COMMAND_CAPTURE_ALS` 同主体并发 `Promise.all` 隔离 Test G）与 `F-002`（`hasExplicitlyStagedTxDenial` 嵌套原始值优先权 Test H）本地修复并经单元（**8/8**）+ PG16/HTTP（**8/8**）Tests A–H 验证（待推远端 CI，详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`） | [DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md) |
| **44 入口 API 授权矩阵** | **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（Batch 5.4.1 诚实下调 `#1 CreateTask` 为 `PARTIAL` 并增补多值/引号转义感知敏感头全值脱敏 `5/5`、Oracle 与双 Token/停用公司媒体票据撤销收口，`batch5-api-auth-matrix.test.ts` **12/12 PASS**，见 `EV-17`） | [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) |
| **PostgreSQL 129 表 RLS 暂存就绪** | 专属一次性容器 **11/11**（含原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁）+ `withIsolatedTestDb` 隔离临时库原型 **1/1** = **12/12 PASS**（见 `EV-17`）；`opc_dev` 严格保持 **`0/129`** RLS（等待 Founder §6 签批） | [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) |
| **全历史实施与探针证据台账** | `EV-01`–`EV-17` 全链可追溯 | [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) |
