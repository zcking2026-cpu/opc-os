# OPC OS 实施与探针证据台账（Implementation Evidence Ledger — Stage 0 + Batches 1–5.4.2）

> **版本与证据一致性声明（Mandatory 6-Field Version Consistency Header）**
> - **Audit Baseline SHA:** `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` (`feat/v4-realignment-stage0-m0`; `chore(governance): Batch 5.4.1 evidence sync, DENY audit/redaction/RLS hardening & M0 final reassessment`, 39 files changed, `+16,370/-1,334`; CrossVerify `aud_2bdda2c65c345707` `F-001`..`F-005` `FIXED` + human sign-off; sole deferred residual edge case `F-006` at `packages/shared/src/redaction.ts:165,914`)
> - **Last Verified Remote CI SHA:** `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` (GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151), `run_number: 8`, `event: push`, `path: .github/workflows/ci.yml`, `app_id: 15368`, `2026-12-09T16:22:22Z–16:30:19Z` [wall-clock `7m 57s / 477s`], **9/9 Checks `completed/success`**; [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) zero auto-trigger — `workflow_runs_for_sha = 1` run only)
> - **Batch 5.4.2 Scope Notice:** **Batch 5.4.2 为纯治理文档基线同步与 Founder 决策就绪收敛（零修改代码、测试、活跃迁移文件 `migrations/0000..0010` 或 `opc_dev`），完全锚定于已推送并获远端 9/9 CI 绿灯验收的 Batch 5.4.1 提交 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（Run `#48348169151`，见 `EV-18`）。历史前序 CI 基线（Batch 5.4 `d0cd59c` Run `#48289696645` `EV-16`、Batch 5.3.1 `ce8aee2` Run `#48250600611` `EV-15`）严格作为历史前序记录完整保留。**
> - **Evidence Type:** `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`（严格 6 级证据隔离；**`REAL_PRODUCTION_BUSINESS = 0`**）
> - **Verification Time:** `2026-12-09T16:22:22Z–16:30:19Z`（远端 GitHub Actions CI Run `#48348169151` UTC 实测窗口）｜ `2026-12-09T17:31:23Z`（最新远端 Git / Branch Protection 6 端点全量实时快照，含 URL 编码 `rules/branches/feat%2Fmagpie-codex-models`；前序历史快照保留为 `2026-12-09T16:51:51Z` 与 `2026-12-09T11:33:23Z`）｜ `2026-12-09T16:13Z`（最近只读 `opc_dev` RLS 实查）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 Docker PG `16.16`；**非生产库**；本地 `opc_dev` 最近只读实查 `2026-12-09T16:13Z` 仍为 `0/129` RLS 表）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** ｜ **`NOT PRODUCTION-READY`** ｜ Founder 签批率 **`0%`（`0/51`）** ｜ 远端 Branch Protection **`NOT_ACTIVE`（`protected: false`）**

> **权威性与证据分级声明（Honesty & Non-Authority Rule，遵循 `engineering/IMPLEMENTATION_EVIDENCE_TEMPLATE.md`）**
> 1. **`OPC-OS-v4.0.0-draft` 为 `draft/candidate` 基线**：本台账仅客观记录已执行的检查、探针、独立交叉审查（CrossVerify）与测试证据，**不**替代权威规范、已批准 ADR 或运行态 PostgreSQL 数据库权威，更**不**构成生产验收签批。
> 2. **严格禁止越级推定（Non-Equivalence Rules）**：
>    - `V0/V1_DESIGN_ONLY` 绝对**不能**替代 `V2–V5` 真实数据库、HTTP/MCP、沙盒、供应商、并发、安全或业务验证；
>    - `OFFLINE_REPLAY` 不等于 `V2–V5` 在线验证；
>    - `LOCAL_PG16_DOCKER`（本地 PG16/Docker 替身）不证明真实外部供应商计费、强隔离或商业经营；
>    - `DESIGN_READINESS_MATRIX.csv`（432 行 `UNVERIFIED`）与 `API_AUTHORIZATION_MATRIX.yaml` 均为设计目录，**不是**实际测试报告。
> 3. **6 级证据分类**：`V0/V1_DESIGN_ONLY` ｜ `STATIC` ｜ `UNIT_MOCK` ｜ `LOCAL_PG16_DOCKER` ｜ `LIVE_PROVIDER_PROBE` ｜ `REAL_PRODUCTION_BUSINESS`（当前 **`REAL_PRODUCTION_BUSINESS = 0`**）。

---

## 1. 主证据索引总表（Master Evidence Summary）

| Evidence ID | Tier | Commit / Snapshot | Environment | Command / Probe | Expected | Observed Actual | Known Limitations |
|---|---|---|---|---|---|---|---|
| **`EV-01`** | `V0/V1_DESIGN_ONLY` | `OPC-OS-v4.0.0-draft` (494 files; v3.9 archive SHA-256 `28008385...12`) | Windows x64, Python `3.11.9` (`PYTHONUTF8=1`) | `PYTHONUTF8=1` 执行设计包 `preflight` 校验 + 3 组 `unittest`（`engineering/tests`, `agent-specification/tests`, `foundation/tests`） | 493 项清单哈希一致、活动文档相对链接无断链、V0/V1 参考单测全部通过 | **PASS（仅 V0/V1）**：`preflight` 493 哈希 PASS（245 活动 MD / 2,349 相对链接）；`engineering/tests` **291 OK** + `agent-specification/tests` **6 OK** + `foundation/tests` **6 OK** = **303/303 OK** | 仅内存参考模型与静态一致性；**0 项 V2–V5**；432 行矩阵全 `UNVERIFIED`；44 入口 `API-01..04` 实测 `not_executed`；Windows 未设 `PYTHONUTF8=1` 时 `preflight.py`/`readiness.py` 触发 CP936/GBK `UnicodeDecodeError`。 |
| **`EV-02`** | `LOCAL_PG16_DOCKER` | `5b2df12`（Stage 0 只读快照 `2026-12-03T19:52:00Z`） | Docker `opc-postgres` (`pgvector/pgvector:pg16`, `127.0.0.1:54329`, DB `opc_dev`, PG `16.16`) | `docker exec opc-postgres psql -U opc -d opc_dev` 只读探针（扩展、角色、迁移、表数、RLS、`pg_policies`、基线行数） | 数据库健康、扩展齐全、11 份迁移与仓库一致、如实盘点角色与 RLS 现状 | **PASS（发现安全缺口）**：PG `16.16`；`pgcrypto 1.3`/`plpgsql 1.0`/`vector 0.8.7`；`public.opc_schema_migrations` 11/11 迁移已应用；**129** 张 `opc.*` 表；**0/129 表开 RLS（0 `pg_policies`）**；仅存 superuser `opc`（`rolsuper=t, rolbypassrls=t`）；行数 `companies=1, principals=6, tasks=7, runs=18, steps=17, audit_logs=649,011` | 非多租户强隔离配置（缺 `opc_app`/`opc_runtime` 非特权角色与 RLS）；`audit_logs` 已膨胀至 `649,011` 行；本探针仅读 `opc_dev`（后续独立临时库 13-SQL 探针与 RLS 原型见 `EV-09`、`EV-10`）。 |
| **`EV-03`** | `LIVE_PROVIDER_PROBE` | `5b2df12`（Stage 0 实时只读探针 `2026-12-03T19:52:00Z`） | 本机 Magpie OpenAI 兼容网关 `http://127.0.0.1:3425/v1`（key `magpie`），模型 `codex/gpt-6.2-sol` | `GET /v1/models` + 4 项单轮实时调用：(a) 基础补全、(b) `tools` 函数调用、(c) `json_object`、(d) `stream: true` + `include_usage: true` | 模型目录可达，4 项接口协议与用量回传全部正常 | **4/4 PASS**：`GET /v1/models` `HTTP 200` 返回 **`39` 模型**；`codex/gpt-6.2-sol` (a) `"OK"` (5424/5/5429)、(b) `tool_calls[0]=ping({"msg":"hi"})` (5459/35/5494)、(c) `{"ok":true}` (5426/12/5438)、(d) SSE 流 + `[DONE]` + usage (5423/6/5429) | 每次单行请求基线消耗 **`~5,423–5,459` `prompt_tokens`**（代理/上游上下文开销，`cached_tokens=5,248`）；非生产计费供应商；全仓 Vitest 自动化活体模型测试为 **0**（`model-probe.ts` 环境变量漂移已于 Batch 1 `EV-06` 修复）。 |
| **`EV-04`** | `LOCAL_PG16_DOCKER` | `5b2df12`（Stage 0 `2026-12-03T19:52:00Z` 实探 + `2026-11-30T03:51:50Z` Phase 0 报告） | Windows x64, Docker `29.8.2`, 镜像 `python:3.11-alpine` / `opc-local/codex:0.172.0-linux-x64` / `opc-media-sandbox:local` / `node:22-alpine` | `docker version`/`images`/`ps -a` + `docker run --rm --entrypoint sh opc-local/codex:0.172.0-linux-x64` + 既有 `probe:phase0` 报告核验 + 宿主机 `PATH` 与仓库 grep | 核实沙盒隔离历史结果、本地镜像能力、宿主机 CLI 与代码引用真相 | **PASS（Stage 0 基线确认未接线）**：既有 `DockerSandboxRunner` **6/6 隔离项 PASS**（`4823ms`, `0` 孤儿容器）；`opc-local/codex:0.172.0-linux-x64` 内含 `/usr/local/bin/codex`（`codex-cli 0.172.0`）与 `Python 3.11.18`（无 `node`）；宿主机 `PATH` 缺 `codex`/`claude`/`uv`；Stage 0 时全仓对 `opc-local/codex` **0 引用** | `CodingRuntimePort` 活体执行生命周期仍为 `unknown`（后续 Batch 1 `EV-06` 接入离线健康探针、Batch 4 `EV-09` 完成离线 `--help`/`exec --help` 参数盘点）；默认 Docker 未证非信任代码强逃逸防护（`Q-07`）；存在约 30+ 个历史已退出 `opc-local-*` 容器。 |
| **`EV-05`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` | `5b2df12`（Stage 0 基线，`fix/core-reliability-remediation` 未触动） | Windows x64, Node `v24.20.0`, pnpm `10.34.9`, Vitest, PG `16.16`, Docker `29.8.2`, 受控浏览器 `index-BY8l94EM.js` | 全仓 `.test.ts` 静态清单统计 + `5b2df12` 已记录验证套组（`verify:console`、`typecheck`、`test:unit`、13 集成/E2E 套件、Section 7 浏览器恢复矩阵） | 准确区分 Stage 0 静态总库规模、基线实跑通过项与真实基础设施层级 | **Stage 0 基线清单**：90 文件 / 153 `describe` / 652 用例（`30` 纯单测/Mock、`4` 仅 Docker、`43` 仅 PG16、`13` PG16+Docker、**`0` 活体模型**）。**`5b2df12` 实跑 PASS**：`verify:console` **34/34**、`typecheck` **PASS**、`test:unit` 28 文件/334、13 集成/E2E 套件 **67/67**（合计 45 文件/435 用例 PASS）、Section 7 浏览器恢复 **11/11 PASS** | Stage 0 基线快照（Batch 1–4 扩展至 **96** `.test.ts` 文件与最新实跑全量快照见 `EV-10`）；所有集成/E2E 使用 `MockModelProvider` 或 Mock `fetchFn`；无真实商业/多用户负载压测。 |
| **`EV-06`** | `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` | `d1de30e`（**Batch 1**，`feat/v4-realignment-stage0-m0`） | Windows x64, PG `16.16`, Docker `29.8.2`, Magpie `codex/gpt-6.2-sol` | `pnpm probe:phase0`（`OPC_PROBE_ALLOW_LIVE_MODEL=1`）+ `pnpm typecheck` + `pnpm test:unit` + `orchestration-e2e` + 3 套集成/E2E + CrossVerify (`aud_56d8b912e38abe7b` / `aud_ae17298d03e34960`) | M0 探针修复刷新报告；L5/L6 抗裁剪且不污染 schema v1 checkpoint；DB 核验父任务绑定；工具调用实时重查 DB Manifest/授权/租约 | **PASS**：`probe:phase0` 3/3 PASS 并刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)；`typecheck` exit 0；`test:unit` **28/340 PASS**；`orchestration-e2e` **26/26 PASS** + 3 套 **8/8 PASS**；CrossVerify 2 轮共 **9/9 项发现 FIXED（0 遗留发现）** | 仅覆盖 Batch 1 范围（M0 探针、L5/L6、父任务绑定与 Manifest 工具守卫）；2 次 CrossVerify 均在第 3 轮触发机械 Rule 2 anchor-freshness 升级并按 2-session 止损规则结束（0 CRITICAL/HIGH/MEDIUM/LOW 遗留）。 |
| **`EV-07`** | `UNIT_MOCK` + `LOCAL_PG16_DOCKER` | `b886df6`（**Batch 2**，`feat/v4-realignment-stage0-m0`） | Windows x64, PG `16.16`, Docker `29.8.2`, Vitest | `batch2-tenant-mcp-hydration-reconcile.test.ts` + `managed-mcp-gateway` / `external-mcp-manager` 单测 + `phase-3-acceptance` + CrossVerify (`aud_b3e0c1aa2e0fb29c`) | 租户隔离 MCP/ExternalMcp、`networkMode='none'`、DB 能力头回填/对账、`Skill` 不再暴露为 MCP 工具、`CREATED` 拦截与回滚后 `DENY` 审计、HR Blocker #7 `asset_lineage_edge`、`ReconcileFact` HTTP/CLI | **PASS**：`batch2-tenant-mcp-hydration-reconcile` **13/13 PASS**；`ExternalMcpManager` `bindingToken` 最终修复验证 **32/32 PASS**；CrossVerify `aud_b3e0c1aa2e0fb29c` 中 `F-001/002/005/006/007/008` 验证 FIXED、`F-003` 最终修复已验通过、`F-004` 刻意保留 `sandboxRunner.run` 前即时 `FOR SHARE` 校验 | `F-004` 明确不在 `docker run` 子进程启动期间持有 PG 锁（坚守“数据库事务内严禁外部 I/O”核心不变量）；动态外部 MCP 配置重启持久化与生产 `actionAdapter` 外发仍未启用（后者受 Founder 阻塞）。 |
| **`EV-08`** | `UNIT_MOCK` + `LOCAL_PG16_DOCKER` | `7bfcffc`（**Batch 3**，`feat/v4-realignment-stage0-m0`） | Windows x64, PG `16.16`, Vitest | `http-embedding-provider.test.ts` + `http-model-gateway.test.ts` + `batch3-auth-embedding-f001.test.ts` + `batch3-runtime-org-ops-canary.test.ts` + CrossVerify (`aud_1904fbdfae228187`) | 可选 `HttpEmbeddingProvider`、全入口向量接线一致、外调前鉴权/幂等/连续性守卫、双通道非阻塞并发运行态与无上限 `bigint` 老化、`@opc/org` TTL 清理、主动 UTC 扫描与去重 `P1`/`P2` 注意力收件箱、M7 `telemetryOnly` 灰度写回、L5 `Skill` 三态作用域上限、完整 `CognitiveStrategyRecord` | **PASS**：`batch3-auth-embedding-f001` **6/6 PASS**、`batch3-runtime-org-ops-canary` **9/9 PASS**、`http-embedding-provider` & `http-model-gateway` 全通过；CrossVerify `aud_1904fbdfae228187` **11/11 项追踪发现 FIXED（0 CRITICAL/HIGH/MEDIUM/LOW）** | `HttpEmbeddingProvider` 默认按 opt-in 配置启用（生产神经向量供应商待 Founder `Q-09` 裁决）；CrossVerify 第 3 轮仅触发机械 Rule 2 anchor-freshness 升级（0 遗留代码发现）；`bindInitiativeTask` 与跨任务 Goal/KPI 仍属 M4。 |
| **`EV-09`** | `LOCAL_PG16_DOCKER` | **Batch 4A**（工作区，基于 `7bfcffc`） | Docker `opc-postgres`（PG `16.16` 临时库 `opc_v4_probe_9b8327c9`，`finally` 清理，`opc_dev` 零触碰）+ Docker `opc-local/codex:0.172.0-linux-x64`（`--network=none --read-only`） | (a) `G01` 按 `MIGRATION_SEQUENCE.yaml` `probe_order` 执行全部 13 份 v4.0.0 候选 SQL + 与 `migrations/0000–0010` 结构对比；(b) `G03`/`Q-04` 离线只读执行 `codex --help` 与 `codex exec --help` | 实证 v4.0.0 13 份候选脚本可在 PG16 干净建库并量化表结构差异；盘点 `codex-cli 0.172.0` 离线子命令与非交互参数且不越权触发活体调用 | **PASS**：(a) 13/13 SQL 执行 PASS，建 **`97`** 张基表、**`97/97` RLS 启用**、**`97`** 条 Policy、**`104`** 个 Trigger；与仓库 `0000–0010`（129 表 / 0 RLS）对比得 **`69` 共享表 / `28` 仅 v4.0 表 / `60` 仅仓库 M5–M7/Founder-Desk 表**；(b) 确认 `codex-cli 0.172.0` 子命令与非交互参数及只读 rootfs 优雅降级（仅 `os error 30` 警告） | 仅证明全新临时库可执行 v4.0.0 13-SQL（**强力支撑 `FOUNDER_DECISIONS.md` §6 方案 A**，严禁在现有 `opc_dev` 重放）；Codex 活体执行生命周期（`start`..`cleanup`）仍严格保持 `unknown`，待 `Q-04`/`Q-07` Founder 裁决。 |
| **`EV-10`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` | **Batch 4B**（工作区，基于 `7bfcffc`；提交前最终回归快照） | Windows x64, Node `v24.20.0`, pnpm `10.34.9`, Vitest, PG `16.16`（`withIsolatedTestDb`，`opc_dev` 零触碰） | (a) `m0-rls-isolation-prototype.test.ts`（`G02`/`H14`）；(b) `ft-01-to-09-fault-matrix.test.ts`（`FT-01`–`FT-09`）；(c) 4 条单次新鲜回归命令（`verify:console`、`typecheck`、`test:unit`、9 套顺序 PG16 集成/E2E `--fileParallelism=false`） | 隔离原型证明非特权角色 + 强制 RLS 生效且零角色泄漏；显式 `FT-01`–`FT-09` 全过；全套回归 0 失败 0 跳过 | **42 文件 / 469/469 用例 PASS（0 失败 / 0 跳过）**：`verify:console` **4/34**（`index-BY8l94EM.js`）、`typecheck` **exit 0**、`test:unit` **29/362**、9 套 PG16 集成/E2E **9/73**（含 `m0-rls-isolation-prototype` **1/1**、`ft-01-to-09-fault-matrix` **9/9**、`batch2` **13/13**、`batch3-auth` **6/6**、`batch3-runtime` **9/9**、`orchestration-e2e` **26/26**、`phase-1/2/3-acceptance` 各 **3/3**）；全仓增至 **96** `.test.ts` 文件 | `m0-rls-isolation-prototype` 为 6 张核心表隔离原型，**不等于** `opc_dev`/生产库已完成 129 表 RLS 切换；全仓自动化活体模型 E2E 仍为 **0**；`REAL_PRODUCTION_BUSINESS` 仍为 **0**。 |
| **`EV-11`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` | `90c6f3a`（**Batch 5**，`feat/v4-realignment-stage0-m0`） | Windows x64, Node `v24.20.0`, pnpm `10.34.9`, Vitest（全仓 `passWithNoTests: false`）, PG `16.16` + 一次性 PG16 容器 + Docker `29.8.2` | 新增 `.github/workflows/ci.yml` / `scripts/verify-migrations.mjs` + 129 表暂存 `0011` RLS 演练（`4/4`）+ 44 API 审计（`12/29/0/3`，`9/9`）+ 双实例公平调度（`34/34`）+ Embedding/MCP 加固（`28/28` + `13/13`）+ 10/10 全仓回归 | CI、迁移、129 表 RLS 暂存、44 API 审计、双实例公平调度与 MCP 加固全通且零触碰 `opc_dev`/`migrations/` | **10/10 回归全部 `EXIT 0`**（100 独立测试文件 / 104 次执行 / **839/839 PASS**）；`test:migrations` 11/11 PASS（129 表 / 499 FK）；`opc_dev` 维持 `0/129` RLS | 仅本地验证；3 项 CrossVerify Session-3 Option 1 极窄衍生边界单列延后；`LocalExternalMcpConfigStore` 锁文件仅限单主机本地文件系统；远端 CI 与分支保护待推送/管理员激活。 |
| **`EV-12`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(GitHub Actions `ubuntu-latest` CI)* | `4abf5896b0799d388c1e9a897c60bc855c3c0de7`（**Batch 5.1**） | GitHub Actions 干净 `ubuntu-latest` Runner（PG16 service + Docker） | Workflow Run #2（ID `48055042577`）运行 `.github/workflows/ci.yml` 全部 8 项检查 | 修复 Linux Docker `--cap-drop=ALL` UID:GID 挂载与 Phase 3/6/7 回归后全绿 | **8/8 Checks 全部 `success`**（`typecheck`, `console`, `unit`, `migrations`, `docker-sandbox`, 2×`pg-integration`, `e2e`；零跳过、零 `--passWithNoTests`） | 此时尚未接入 `ui-e2e` 浏览器门禁；仍属隔离 PG16/Docker CI，**非** `REAL_PRODUCTION_BUSINESS`；远端分支保护未激活。 |
| **`EV-13`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(含 Playwright Chromium & `@playwright/mcp`)* | `bf47f4d` / `7ad767123411819772944cc4d595d8b06a148cb8`（**Batch 5.2**） | 本地 PG16 + Playwright Chromium / `@playwright/mcp@0.0.86` + GitHub Actions `ubuntu-latest`（Run #4） | Layer A 确定性 E2E & WCAG 2.1 AA + Layer B 真实 AI Browser QA + 11 项 UX 缺陷修复（`UX-001`–`UX-011`）+ 新增 CI `ui-e2e` Job | 消除 8 critical / 59 serious WCAG 缺陷与遮挡/UUID 泄露，并在远端 CI 跑通 `ui-e2e` 9/9 | `UX-001`–`UX-011` **10 VERIFIED / 1 PARTIAL**；WCAG critical `8→0`、serious `59→0`；`7ad7671` 在远端 GitHub Actions Workflow Run #4 取得 **9/9 全部 `success`** | `UX-011` 审批已处理归档与窄屏抽屉深度留待 Batch 5.3 收口；远端分支保护仍待管理员激活。 |
| **`EV-14`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` *(含 opt-in 视觉 LLM)* | `2e3a8c222ccaf8aebdefa0119453d79d0cccad87`（**Batch 5.3**） | 本地 PG16 + Playwright MCP + 本机 Magpie `codex/gpt-6.2-sol`（`OPC_AI_QA_LIVE=1`）+ GitHub Actions Run `#48208520032` | 补齐 `UX-011`（`GET /api/approvals/history`）、窄屏 2 击抽屉、4 确认弹窗；执行 Goals `A`–`G` 活体视觉 Before/After 探索；新增手动触发 `.github/workflows/ai-ux-live.yml` | 本地全通、7/7 活体目标与 16/16 路由全覆盖、`UX-53-01`–`07` 复测消除 | **本地全通**（`verify:console` 35/35、`test:unit` 35/461、`test:browser` 16/16；活体 After **7/7 Goals PASS**, 16/16 路由, 126 MCP 调用, 38 PNG, 实结 `\$6.78`）；**【保留历史失败实录】推送后远端 CI Run `#48208520032` 在 `pg-integration (m1-to-m7-suites)` 的 `m1-budget-and-quota.test.ts` 暴露 `expected RESERVED to be QUEUED` 滚动窗竞态失败** | 远端 CI Run `#48208520032` 失败触发 Batch 5.3.1 根因修复（见 `EV-15`）；留存 12 组观察项于 `ai-browser-qa-issues.md`。 |
| **`EV-15`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` *(含 GitHub Actions Run `#48250600611` 9/9 GREEN)* | `ce8aee2806364df3a26457f7282701e06b8b9d23`（**Batch 5.3.1**，历史前序远端 CI 绿灯基线） | 本地 PG16 + Magpie `codex/gpt-6.2-sol` + GitHub Actions `ubuntu-latest` Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)（`app_id: 15368`） | 根治 `quota-queue.ts`/`guard.ts` 锁后时钟与 RPM/TPM 原子滚动窗竞态 + `AgentHarness` `READ_ONLY`/`SAFE_STOP` 预留清理 + 8 项 UX 修复 + Goals `H`–`K` 活体探索与 `reviewQaFindingsIndependently` 独立复核 + 远端 CI 全量回归 | 根治 `#48208520032` 配额竞态并恢复远端 9/9 全绿，0 误入权威缺陷表 | **远端 CI Run `#48250600611` 9/9 Checks 全部 `completed/success`**（`typecheck` 40s、`console` 29s 4/35 `index-BCo-rusc.js`、`unit` 27s 35/474、`migrations` 30s 11/11、`docker-sandbox` 27s、`core-governance-and-batch5` 431s 19/175、`m1-to-m7-suites` 428s **39/189 含 `m1-budget-and-quota` 9/9**、`e2e` 114s、`ui-e2e` 268s **20/20**；`ai-ux-live.yml` 零自动触发）；活体 After **8/8 Goals PASS**（162 MCP 调用, 47 PNG, `\$9.99`, 23 候选 → 0 误入 / 23 `Needs Human Review`） | 历史前序基线（已被 `EV-16` / `EV-18` 接续）；仍属隔离 PG16/Docker CI 与 opt-in 开发代理探索；`approval-history-api.test.ts` 此时尚未并入 CI shard 1（Batch 5.4 已补齐）；`REAL_PRODUCTION_BUSINESS = 0`。 |
| **`EV-16`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(含 GitHub Actions Run `#48289696645` 9/9 GREEN)* | `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`（**Batch 5.4**，历史前序远端 CI 绿灯基线） | Windows x64 (`Node v24.20.0`, `pnpm 10.34.9`, PG `16.16`) + GitHub Actions `ubuntu-latest` Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)（`app_id: 15368`, `2026-12-09T11:16:26Z–11:25:33Z`）+ Live GitHub API | Track A（44 API 加固、`#36`/`#37` 实测、CI 接入 `approval-history-api.test.ts`）；Track B（`0011` RLS `F-006`/DR/交接/前属主复权演练）；Track C（GitHub 分支保护实时审计）；Track D（新建 `M0_CLOSURE_REVIEW.md` + 全治理同步）+ 远端 CI 9/9 全量实跑 | Track A/B 本地与远端 CI 9/9 全绿、零触碰 `opc_dev`/`migrations/`、诚实记录 `protected: false` 与 `M0 NOT CLOSED / DO NOT ENTER M1` | **远端 CI Run `#48289696645` 9/9 Checks 全部 `completed/success`**（`ui-e2e` `148253594714` 217s、`e2e` `148253595053` 112s、`console` `148253595120` 29s、`unit` `148253595134` 27s、`pg-integration (m1-to-m7-suites)` `148253595147` 543s **[39/189]**、`typecheck` `148253595212` 46s、`migrations` `148253595262` 38s、`docker-sandbox` `148253595360` 29s、`pg-integration (core-governance-and-batch5)` `148253595423` 473s **[20/187]**；`ai-ux-live.yml` 零自动触发）；44 API **Batch 5.4 历史初评 `14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（Batch 5.4.1 CrossVerify 复核将 `#1 CreateTask` 下调为 `PARTIAL`，现行基线见 `EV-17`/`EV-18`：`13/28/0/3`）；`M0_CLOSURE_REVIEW.md` 31 项 `PK00`–`PK03`：`1/27/3/0` | 历史前序基线（仅验证 `d0cd59c`，最新远端 CI 已由 `EV-18` `0c34c9f` Run `#48348169151` 接续）；`opc_dev` 仍 `0/129` RLS；Founder 签批率 `0%`（`0/51`）；远端 Branch Protection `NOT_ACTIVE`；**`M0 NOT_CLOSED / DO NOT ENTER M1`**。 |
| **`EV-17`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(Batch 5.4.1 提交前本地全套验证 + CrossVerify `aud_2bdda2c65c345707`)* | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（**Batch 5.4.1** 提交前本地实跑，后续远端 CI 全绿见 `EV-18`） | Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, Vitest, 一次性 Docker PG `16.16` 容器 `127.0.0.1:0` + 本地隔离临时库）+ CrossVerify `aud_2bdda2c65c345707` | Stage 2（`.github/BRANCH_PROTECTION.md` 三步落地顺序 + `S2-CD F-002`/`F-008`）；Stage 3（`CommandBus` `DENY` 审计加固 Tests A–H，含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` 同主体并发 `Promise.all` 隔离 Test G & `F-002` `hasExplicitlyStagedTxDenial` 嵌套原始值优先权 Test H）；Stage 4（API 鉴权/存在性 Oracle/双 Token+停用公司媒体票据撤销 `F-005`/多值头与 Round-2 `F-003` 引号转义感知 Digest `]`/`}` 脱敏/诚实下调 `#1 CreateTask` → `13/28/0/3` `F-004`）；Stage 5（暂存 `0011` `GAP-RLS-01/02/06/07b` + 原子单 `DO` 回滚 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁）；CrossVerify `aud_2bdda2c65c345707` | 全套本地编译、Console、单测、迁移与 PG16/HTTP 安全加固全绿、61/61 集成入网 CI、CrossVerify 复核闭环、零触碰 `opc_dev`/`migrations/` | `pnpm typecheck` **EXIT 0**；`pnpm verify:console` **4/4 文件, 35/35 PASS**（`index-BCo-rusc.js`）；`pnpm test:unit` **37/37 文件, 487/487 PASS**（含 `bus-denied-audit.test.ts` **8/8** [Tests A–H]、`redaction.test.ts` **5/5**）；`batch5-deny-audit-security.test.ts` **8/8 PASS**（Tests A–H）并入 CI shard 1（21 文件，**61/61** 集成入网；自动化测试/规范 `105→108`）；44 API 现行 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（`batch5-api-auth-matrix.test.ts` **12/12 PASS**，Section 9 含 Round-2 `F-003` 内核 `readEvents()` Digest `]`/`}` 测试）；`batch5-rls-migration-readiness.test.ts`（专属一次性 PG16 容器 **11/11 PASS**，含 Test 11 `F-002`）+ `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 **1/1 PASS**）= **12/12 PASS**；`pnpm test:migrations` **11/11 PASS**（129 表 / 499 FK，`founder_sec6_guard: 0`，0 泄漏库）；`.github/BRANCH_PROTECTION.md` **6/6 JSON + 7/7 `bash -n`** PASS；CrossVerify `aud_2bdda2c65c345707` **`F-001`..`F-005` `FIXED` + 人类签收**，唯一延期边界 `F-006` 登记于 `packages/shared/src/redaction.ts:165,914` | 本条记录本地提交前实跑与 CrossVerify 结论（提交 `0c34c9f` 推送后已于 `EV-18` 获远端 CI Run `#48348169151` 9/9 PASS）；唯一延期边界 `F-006`（`redaction.ts:165,914`）维持显式记录；`opc_dev` 仍 `0/129` RLS；Founder 签批 `0%`（`0/51`）；**`M0 NOT_CLOSED / DO NOT ENTER M1`**；**`REAL_PRODUCTION_BUSINESS = 0`**。 |
| **`EV-18`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(GitHub Actions `ubuntu-latest` Run `#48348169151` 9/9 GREEN + Live GitHub API `2026-12-09T17:31:23Z` [前序历史快照 `16:51:51Z` / `11:33:23Z`])* | `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（**Batch 5.4.1 远端 CI 验收 & Batch 5.4.2 治理同步基线**，当前最新远端 CI 绿灯基线） | GitHub Actions `ubuntu-latest` Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151)（`run_number: 8`, `event: push`, `app_id: 15368`, `2026-12-09T16:22:22Z–16:30:19Z`, `477s`）+ Live GitHub API（`2026-12-09T17:31:23Z` [`17:31:23.061Z`, `rate_remaining: 40`]；前序历史快照 `16:51:51Z` / `11:33:23Z`）+ `opc_dev` 只读复查（`2026-12-09T16:13Z`） | 推送 `0c34c9f`（39 文件 `+16,370/-1,334`）实跑 `.github/workflows/ci.yml` 全 9 项必检；校验 `.github/workflows/ai-ux-live.yml` 零自动触发；实时核验全部 6 项 GitHub 分支保护/Rulesets 端点（`branches?per_page=50`、`rulesets` 及 4/4 URL 编码有效规则端点 `rules/branches/{main,fix%2Fcore-reliability-remediation,feat%2Fv4-realignment-stage0-m0,feat%2Fmagpie-codex-models}`）、`git diff d0cd59c..0c34c9f -- migrations` 及 `opc_dev` 只读状态 | 远端 9/9 必检全绿（含新入网 `batch5-deny-audit-security.test.ts` 8/8 与 `bus-denied-audit.test.ts` 8/8 / `redaction.test.ts` 5/5）、`ai-ux-live.yml` 零触发、6/6 端点全量实证分支保护 `NOT_ACTIVE` 与 `opc_dev` 零改动 | **远端 CI Run `#48348169151` 9/9 Checks 全部 `completed/success`**（`console` `#148460975854` `22s`、`migrations` `#148460975841` `27s`、`docker-sandbox` `#148460976017` `28s`、`unit` `#148460975789` `29s` [37/37 文件, 487/487 测试]、`typecheck` `#148460975923` `53s`、`e2e` `#148460975802` `117s`、`pg-integration (m1-to-m7-suites)` `#148460975765` `268s` [39 文件]、`ui-e2e` `#148460974944` `269s` [20/20]、`pg-integration (core-governance-and-batch5)` `#148460975824` `474s` [**21 文件**含 `batch5-deny-audit-security.test.ts` 8/8，**61/61** 集成入网]；`workflow_runs_for_sha = 1`，`ai-ux-live.yml` 零自动触发）；`2026-12-09T17:31:23Z`（`17:31:23.061Z`, `rate_remaining: 40`）6/6 端点全量实查：`branches?per_page=50` `HTTP 200`（4/4 分支 `protected: false`）、`rulesets` `HTTP 200 []`、全部 4/4 URL 编码有效规则端点（`rules/branches/main`、`rules/branches/fix%2Fcore-reliability-remediation`、`rules/branches/feat%2Fv4-realignment-stage0-m0`、`rules/branches/feat%2Fmagpie-codex-models`）均返回 **`HTTP 200 []`**（**`NOT_ACTIVE`**；完整保留 `2026-12-09T16:51:51Z` 3 分支初查快照与 `2026-12-09T11:33:23Z` `d0cd59c` 历史快照）；`git diff d0cd59c..0c34c9f -- migrations` 空；`opc_dev`（`2026-12-09T16:13Z`）`0/129` RLS；Batch 5.4.2 仅同步治理文档，零代码/测试/迁移变动 | 仍属隔离 PG16/Docker CI，绝非生产运行态验收；远端 4/4 分支仍 `protected: false`（`NOT_ACTIVE`）；`opc_dev` 仍 `0/129` RLS（待 Founder §6）；Founder 签批率 `0%`（`0/51`）；保留 CrossVerify `aud_2bdda2c65c345707` 延期边界 `F-006`（`redaction.ts:165,914`）；**`M0 NOT_CLOSED / DO NOT ENTER M1`**；**`REAL_PRODUCTION_BUSINESS = 0`**。 |

---

## 2. 分项详细证据记录（Detailed Evidence Entries）

### EV-01：`OPC-OS-v4.0.0-draft` 设计包 V0/V1 校验与单测（Stage 0 基线）
- **Tier**: `V0/V1_DESIGN_ONLY`
- **Snapshot**: `OPC-OS-v4.0.0-draft`（494 文件 = 493 项 `FILE_MANIFEST.json` 哈希条目 + 清单自身）
- **Environment**: Windows x64 (`win32 10.0.26200`), Python `3.11.9` (`C:\DevEnv\python\Python311\python.exe`)
- **Observed Results**:
  - 在 `PYTHONUTF8=1` 下：
    - `preflight` 完整性校验：493 项文件哈希全部匹配 PASS；245 份活动 Markdown 中 2,349 处相对链接存在性检查 PASS。
    - Python `unittest` 合计 **303 / 303 OK**：`engineering/tests` **291 OK**、`agent-specification/tests` **6 OK**、`foundation/tests` **6 OK**（较 v3.9 的 287 项新增 16 项负例；参见 `CONF-V4-01` 与 `README.md:66` 宣称 14 项的文档偏差）。
  - **Windows 编码缺陷复现记录**：在未设置 `PYTHONUTF8=1` 的默认 CP936/GBK 代码页下，`preflight.py` 与 `readiness.py` 因 `.read_text()` / `.open()` 未传 `encoding='utf-8'` 直接抛出 `UnicodeDecodeError`（登记为 `CONF-V4-08`）。
- **Limitations**: 仅证明设计包文档、Schema、CSV/YAML 交叉引用与内存参考算法自洽；**0 项**真实 PostgreSQL、HTTP、MCP、沙盒、模型供应商或商业验证；301 需求在设计包内全部为 `未核验/未执行`。

### EV-02：本机真实 PostgreSQL 16.16（`opc_dev`）实探（Stage 0 基线）
- **Tier**: `LOCAL_PG16_DOCKER`
- **Commit / Timestamp**: `5b2df12` ｜ `2026-12-03T19:52:00Z`（严格只读，零数据变更；Batches 1–4 期间始终未修改 `opc_dev`）
- **Environment**: 容器 `opc-postgres`（`pgvector/pgvector:pg16`，映射 `127.0.0.1:54329->5432/tcp`）
- **Observed Results**:
  - 内核版本：`PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) x86_64`。
  - 扩展：`pgcrypto 1.3`、`plpgsql 1.0`、`vector 0.8.7`。
  - 角色与权限：唯一非系统角色 `opc`（`rolsuper=t, rolinherit=t, rolcreaterole=t, rolcreatedb=t, rolcanlogin=t, rolbypassrls=t`）；`opc_app` 与 `opc_runtime` **均不存在**。
  - 迁移台账：`public.opc_schema_migrations` 共 **11 行**（`0000_phase0_meta.sql` 至 `0010_orchestration_clarification_replan.sql`，与 `migrations/` 磁盘文件 100% 匹配）。
  - 表与 RLS：Schema `opc` 共 **`129`** 张基础表（`relkind='r'`），**129/129 张表** `relrowsecurity=f` 且 `relforcerowsecurity=f`，`pg_policies` 为 **`0`** 行。
  - `opc_dev` 快照行数：`companies = 1`、`principals = 6`、`tasks = 7`、`runs = 18`、`steps = 17`、`audit_logs = 649,011`。
- **Limitations**: 无法满足 `G02`/`H14` 生产多租户隔离要求（隔离临时库原型验证见 `EV-10`，正式迁移切换仍待 Founder 签批方案 A/B）；开发库 `audit_logs` 存在高频积累。

### EV-03：本机 Live Model Provider（Magpie `http://127.0.0.1:3425/v1`）探针（Stage 0 基线）
- **Tier**: `LIVE_PROVIDER_PROBE`
- **Commit / Timestamp**: `5b2df12` ｜ `2026-12-03T19:52:00Z`
- **Environment**: `http://127.0.0.1:3425/v1`（key `magpie`），目标模型 `codex/gpt-6.2-sol`
- **Observed Results**:
  - `GET /v1/models`：`HTTP 200`，返回 **`39` 个模型 ID**（含 `codex/gpt-6.2-sol`、`codex/gpt-6.2-astra`、`auto/claude-opus-5-5`、`agy-cli/gemini-4-*` 等）。
  - `codex/gpt-6.2-sol` 4 项单轮实时探针全部 **`200 PASS`**：
    1. **基础补全** (`max_tokens: 32`)：`finish_reason="stop"`, `content="OK"`；`prompt_tokens=5424, completion_tokens=5, total_tokens=5429`（`cached_tokens=5248, reasoning_tokens=0`）。
    2. **函数调用 (`tools`)** (`max_tokens: 64`)：`finish_reason="tool_calls"`, `tool_calls[0]={ name: "ping", arguments: "{\"msg\":\"hi\"}" }`；`prompt_tokens=5459, completion_tokens=35, total_tokens=5494`。
    3. **JSON 模式 (`response_format: json_object`)** (`max_tokens: 32`)：`finish_reason="stop"`, `content="{\"ok\":true}"`；`prompt_tokens=5426, completion_tokens=12, total_tokens=5438`。
    4. **流式输出 (`stream: true`, `include_usage: true`)** (`max_tokens: 32`)：SSE 含 `: keepalive`、`delta.content`（`"Hi"`, `"!"`）、`finish_reason="stop"`、末帧 usage 与 `data: [DONE]`；`prompt_tokens=5423, completion_tokens=6, total_tokens=5429`（`cached_tokens=5248`）。
- **Limitations**: 即使单行测试 Prompt 也产生约 `5.4k` `prompt_tokens` 基线开销（做 M1/M3 成本估算与上下文预算核算时必须计入）；本机 Magpie 仅代表开发代理可用，不代表生产 SLA/计费对账。

### EV-04：Docker 29.8.2、沙盒隔离与 `opc-local/codex:0.172.0-linux-x64` 实探（Stage 0 基线）
- **Tier**: `LOCAL_PG16_DOCKER`
- **Commit / Timestamps**: `5b2df12`（Stage 0 实探 `2026-12-03T19:52:00Z`；历史 Phase 0 报告 `2026-11-30T03:51:50.792Z`；Batch 1 已于 `2026-12-03T21:36:35.103Z` 刷新报告见 `EV-06`）
- **Environment**: Docker Client/Server `29.8.2`，宿主机 Windows x64（`node v24.20.0`, `pnpm 10.34.9`, `python 3.11.9`, `git 2.56.0.windows.4`）
- **Observed Results**:
  - **沙盒隔离**：`DockerSandboxRunner`（镜像 `python:3.11-alpine`）**6/6 PASS**（0 孤儿容器）：`benign-exec`、`secret-non-leakage`、`network-egress-blocked`、`read-only-mounts`、`traversal-and-symlink`、`timeout-cleanup`。
  - **本地关键镜像**：`opc-media-sandbox:local`（271MB）、`node:22-alpine`（239MB）、`python:3.11-alpine`（84.6MB）、`pgvector/pgvector:pg16`（647MB）、`postgres:16-alpine`（420MB）、**`opc-local/codex:0.172.0-linux-x64`（534MB, `d34c82f7aa2b`）**。
  - **Codex 容器内实测**：容器内存在 `/usr/local/bin/codex`（**`codex-cli 0.172.0`**）与 `Python 3.11.18`（无 `node`）；宿主机 `PATH` 缺 `codex`/`claude`/`uv`。
  - **容器卫生现状**：`docker ps -a` 存在约 30+ 个历史已退出 `opc-local-*`（`postgres:16-alpine`）容器。
- **Limitations**: 默认 Docker 沙盒尚未完成 `Q-07` 非信任代码强隔离威胁模型验证；Codex 活体生命周期能力矩阵（`start`..`cleanup`）仍为 `unknown`（离线参数盘点见 `EV-09`）。

### EV-05：Stage 0 代码库自动化测试全量盘点与 `5b2df12` 实跑基线
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER`
- **Commit**: `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`（引证 [migration-matrix-and-verification.md](../ui-ux/migration-matrix-and-verification.md)）
- **Stage 0 基线静态清单（90 文件 / 153 `describe` / 652 用例）**：
  - 按目录：`packages/*/test/*.test.ts` **28 文件**；`tests/unit/*.test.ts` **5 文件**；`tests/integration/*.test.ts` **50 文件**；`tests/e2e/*.test.ts` **7 文件**。
  - 按底层基础设施：`UNIT_MOCK` **30 文件**、仅 Docker **4 文件**、仅 PG16 **43 文件**、PG16+Docker **13 文件**、活体模型 **`0` 文件**。
- **`5b2df12` 实跑通过记录（0 失败 / 0 跳过）**：
  - `pnpm verify:console`：**4 文件 / 34/34 PASS**（`dist/assets/index-BY8l94EM.js`）。
  - `pnpm typecheck`：**PASS**（Exit 0）。
  - `pnpm test:unit`：**28 文件 / 334 PASS**（含 `harness.test.ts` **27/27 PASS**）。
  - 13 个集成/E2E 套件：**67/67 PASS**（合计 **45 文件 / 435 用例 PASS**）。
  - **Section 7 受控 API 浏览器恢复矩阵（`index-BY8l94EM.js` @ `http://127.0.0.1:3099/`）**：**11/11 场景 PASS**（`S1–S5, S7–S12`，0 JS 控制台错误，0 更改 `opc_dev`）。

---

### EV-06：Batch 1 — M0 探针修复 + Runtime L5/L6 分层与 Manifest 执行期工具强约束
- **Tier**: `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`
- **Commit / Branch**: `d1de30e`（`feat/v4-realignment-stage0-m0`，基于 Stage 0 基线 `0b1313d`）
- **关键变更文件**：`packages/gateway/src/probes/model-probe.ts`、`packages/gateway/src/probes/coding-cli-probe.ts`、`apps/server/src/background-runtime.ts`、`packages/runtime/src/harness.ts`、`docs/evidence/phase-0-probe-report.md`、`packages/gateway/test/sandbox-and-probes.test.ts`、`packages/runtime/test/harness.test.ts`、`tests/integration/orchestration-e2e.test.ts`。
- **实测结果（全部 `exit 0`）**：
  1. **`pnpm probe:phase0`（`OPC_PROBE_ALLOW_LIVE_MODEL=1` + Magpie `codex/gpt-6.2-sol`）**：
     - `sandboxStatus: PASSED`（6/6 隔离项通过，`8241 ms`，`sandboxOrphans: 0`，`python:3.11-alpine`）；
     - `codingCliStatus: PASSED`（`git worktree: supported`；`codex` 通过离线 `--network=none --read-only` Docker 镜像 `opc-local/codex:0.172.0-linux-x64` `--entrypoint codex --version` 实测 `codex-cli 0.172.0`，严格按 `Q-04` 保留未探明生命周期单元为 `'unknown'`、仅 `health = 'supported'`）；
     - `modelStatus: PASSED`（`OPC_MODEL_*` 优先解析，`codex/gpt-6.2-sol` @ `http://127.0.0.1:3425/v1`，`inputTokens=5427`, `outputTokens=5`, `Response Preview: OK`）；已实时刷新 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)。
  2. **上下文与工具守卫实测**：
     - `ContextAssembler` / `AgentHarness` 拆分 L5（`contextWorkingState`）与 L6（`contextEvidenceRefs`）且排除于 schema v1 checkpoint 序列化；
     - 统一 DB 核验 `#resolveAuthorizedParentTaskId`（`apps/server/src/background-runtime.ts:5735`），同时服务 `PASS` `inheritedDeliverables` 回查与父任务媒体附件访问；
     - 每次工具调用实时重查 DB Manifest 绑定、主体状态、租约/守卫/Run 与授权记录（拦截中途撤销 Manifest 或过期 `grant_record`）。
     - `pnpm test:unit` **28 文件 / 340 PASS**、`orchestration-e2e.test.ts` **26/26 PASS** + 3 套集成/E2E **8/8 PASS**。
  3. **独立交叉审查（CrossVerify）**：
     - Session 1 `aud_56d8b912e38abe7b`：**5/5 项发现 FIXED**；
     - Session 2 `aud_ae17298d03e34960`：**4/4 项发现 FIXED**；
     - 跨 CRITICAL/HIGH/MEDIUM/LOW **0 项遗留发现**（两轮均于第 3 轮触发机械 Rule 2 anchor-freshness 升级，遵循 2-session 止损上限收口）。

### EV-07：Batch 2 — 租户隔离 MCP/外部服务器、权威能力头回填/围栏、`CREATED` 审计、HR Blocker #7 与 `ReconcileFact` HTTP/CLI
- **Tier**: `UNIT_MOCK` + `LOCAL_PG16_DOCKER`
- **Commit / Branch**: `b886df6`（`feat/v4-realignment-stage0-m0`）
- **关键变更文件**：`packages/gateway/src/mcp/managed-mcp-gateway.ts`、`packages/gateway/src/mcp/external-mcp-manager.ts`、`packages/evolution/src/evolution-pipeline.ts`、`packages/kernel/src/bus.ts`、`packages/kernel/src/services/actions.ts`、`packages/org/src/hr-compiler.ts`、`apps/server/src/{app,index,routes,mcp-routes,evolution-routes,founder-desk-routes,founder-threads-routes,background-runtime}.ts`、`apps/cli/src/cli.ts`、`tests/integration/batch2-tenant-mcp-hydration-reconcile.test.ts`。
- **实测与实现要点**：
  1. **租户隔离 `ManagedMcpGateway` 与 `ExternalMcpManager`**：
     - `ManagedMcpGateway` 按公司隔离工具表（`#companyTools`、`forCompany(companyId)`），并将 `SANDBOX_SCRIPT_INPUT_SCHEMA.networkMode` 收紧为仅允许 `'none'`（与 `DockerSandboxRunner` 契约一致）；
     - `ExternalMcpManager` 按 `companyId` 隔离服务实例与每公司浏览器 `profileDir`，使用 23 项 `STDIO_INHERITED_ENV_ALLOWLIST` 剥离宿主机敏感环境变量，增加每服务实例唯一 `bindingToken` 防止重连/断连误伤，并对租户原生 stdio MCP 强制单租户显式 opt-in（`OPC_ALLOW_TENANT_RAW_STDIO_MCP=1` + `OPC_RAW_STDIO_TRUSTED_COMPANY_ID`）。
  2. **权威 DB 能力头回填、对账与 `Skill` 分离**：
     - 新增 `reconcileCapabilityHeadToGateway` 与 `hydratePromotedToolsFromDb`（`packages/evolution/src/evolution-pipeline.ts:4282,4434`），校验 `cv.artifact_ref`/`content_hash` 与同租户 R&D 血缘，在 `beforeSandboxRun`（`readVerified` 之后、`sandboxRunner.run` 之前）即时执行 `FOR SHARE` 校验；
     - `Skill` 从可调用 MCP 工具目录中彻底剥离，不再诱导模型误调。
  3. **内核 `CREATED` 拦截 + 回滚后持久 `DENY` 审计、HR 退役第 7 项阻塞与 `ReconcileFact` 运维入口**：
     - `bus.ts` 与 `actions.ts` 将 `CREATED` 态纳入执行撤销拦截，并在事务回滚后持久化 `DENY` 审计；
     - `packages/org/src/hr-compiler.ts` 的 `collectAgentRetirementBlockersInTx` 实查 `opc.asset_lineage_edge`（`USES`/`DERIVED_FROM`）关闭退役第 7 项阻塞；
     - 新增 HTTP 入口 `GET /api/actions/reconcilable`、`POST /api/actions/attempts/:dispatchAttemptId/reconcile`（及别名 `POST /api/actions/:dispatchAttemptId/reconcile`）与 CLI 命令 `opc action list-reconcilable`、`opc action reconcile`（严格遵守 `not_producer` SoD）。
  4. **独立交叉审查（CrossVerify `aud_b3e0c1aa2e0fb29c`）与测试**：
     - Session 1（1 轮 triage + 3 轮 substantive）：`F-001, F-002, F-005, F-006, F-007, F-008` 验证 FIXED；`F-003` 最终 `ExternalMcpManager` `bindingToken` 修复已落地并实跑 **32/32 PASS**；`F-004` 经刻意架构权衡保留在 `sandboxRunner.run` 前即时执行 DB `FOR SHARE` 校验（严禁跨越 `docker run` 子进程持有 PG 事务锁，以守住“数据库事务内严禁外部 I/O”核心不变量）；
     - `tests/integration/batch2-tenant-mcp-hydration-reconcile.test.ts`：**13/13 PASS**（真实 PG16）。

### EV-08：Batch 3 — 可选 `HttpEmbeddingProvider`、鉴权前置守卫、双通道并发运行态、`@opc/org`/`@opc/operations` 接线、M7 遥测写回、L5 `Skill` 加载与完整 `CognitiveStrategyRecord`
- **Tier**: `UNIT_MOCK` + `LOCAL_PG16_DOCKER`
- **Commit / Branch**: `7bfcffc`（`feat/v4-realignment-stage0-m0`）
- **关键变更文件**：`packages/gateway/src/embedding/http-embedding-provider.ts`、`packages/gateway/src/model/{http-model-gateway,model-catalog}.ts`、`packages/kernel/src/bus.ts`、`packages/evolution/src/{memory-rag,execution-rag-and-experiments,canary-rollback}.ts`、`packages/runtime/src/harness.ts`、`apps/server/src/{index,app,routes,evolution-routes,background-runtime}.ts`、`packages/gateway/test/{http-embedding-provider,http-model-gateway}.test.ts`、`tests/integration/{batch3-auth-embedding-f001,batch3-runtime-org-ops-canary}.test.ts`。
- **实测与实现要点**：
  1. **可选 `HttpEmbeddingProvider` 与鉴权前置（Auth-Before-Embed）**：
     - 新增 `HttpEmbeddingProvider`（`packages/gateway/src/embedding/http-embedding-provider.ts`）：支持 64 维 `strict`/`truncate_l2`/`folded_l2` 投影策略、fail-closed 配置与错误处理（零响应体/密钥泄漏）、显式区分 `transport: 'local' | 'external'`；
     - 统一 `index.ts`、`app.ts`、`routes.ts`、`evolution-routes.ts`、`background-runtime.ts` 的向量提供者构造与注入，彻底消除默认写入/读取分裂；
     - 新增 `CommandBus.preflightAuthorizeAndCheckReceipt`：在外部 `embed()` HTTP 调用**之前**完成鉴权、租户/对象归属校验、幂等回执重放以及外发连续性/停机/撤销守卫（PG 事务内零外部 HTTP，同时保留 `transport: 'local'` 既有行为）。
  2. **双通道非阻塞并发运行态、`@opc/org` TTL 清理与 `@opc/operations` 主动/注意力闭环**：
     - `background-runtime.ts` 解耦为 `tickHousekeeping` 与有界并发 `tickSteps` Worker 池，具备独立定时器异常隔离、未缓存探针重试，以及无上限 `bigint` tick 锚定步骤防饥饿老化（含 SQL 游标重定基）；
     - `tickHousekeeping` 接入 `@opc/org` `expireDueMailboxMessages` 与 `expireDueHandoffs` 周期清理；
     - 接入 `@opc/operations` 轮转游标主动 UTC 任务扫描器（严格守住 `PROPOSAL_CANDIDATE_ONLY` 门禁）与去重 `P1`/`P2` Founder Attention 收件箱（收件人严格绑定至 `BootstrapCompany` 回执或经校验的 `attentionRecipientByCompany`，按 `actionIntentId`/`clarificationId` 独立去重）。
  3. **M7 `telemetryOnly` 灰度写回、L5 活跃 `Skill` 加载与完整 `CognitiveStrategyRecord`**：
     - `background-runtime.ts` 步骤完成后调用 `recordCanaryTelemetryAndGuard(..., { telemetryOnly: true })`，在 `FOR UPDATE` 锁内推导流量状态，绝不单方面自动扩量；
     - 新增 `#loadActiveSkillsForStep`（L5 注入，脱离 MCP 工具目录），强制执行 `capability_version.scope_ceiling_json.allowedScopes` 三态语义（显式 `[]` = 全拒绝）；
     - 完整消费 `CognitiveStrategyRecord`：`rrfK` 同时作用于两路 RRF 查询、`maxRetrievalRounds`（含 0 跳过与多轮检索）、确定性 `useReranker`、跨记忆与经验共享的 `defaultEstimateTokens` 预算（含 CJK 估算）、每模型 fail-closed `supportsReasoningEffort` 能力表、以及结果关联的 `verificationTier` 路由 + 保持 SoD 的 `P2` `VerifyStep` 交接。
  4. **独立交叉审查（CrossVerify `aud_1904fbdfae228187`）与测试**：
     - 1 轮 triage + 3 轮 substantive：**11/11 项追踪发现全部 FIXED（0 CRITICAL, 0 HIGH, 0 MEDIUM, 0 LOW）**；第 3 轮仅触及机械 Rule 2 anchor-freshness；
     - `batch3-auth-embedding-f001.test.ts` **6/6 PASS**、`batch3-runtime-org-ops-canary.test.ts` **9/9 PASS**（真实 PG16）。

### EV-09：Batch 4A — `G01` v4.0.0 13-SQL 临时库实探与 `G03`/`Q-04` 离线只读 Codex CLI 参数盘点
- **Tier**: `LOCAL_PG16_DOCKER`
- **Snapshot**: Batch 4 工作区（基于 `7bfcffc`，零修改 `opc_dev`、零修改 `migrations/`）
- **1) `G01` v4.0.0 13 份候选 SQL 临时 PG16 实探**：
  - 在 `opc-postgres`（PG `16.16`）新建独立临时库 `opc_v4_probe_9b8327c9`（在 `finally` 中安全删除，`opc_dev` 零触碰），严格按 `OPC-OS-v4.0.0-draft/engineering/MIGRATION_SEQUENCE.yaml` 的 `probe_order`（`001..007 → 013 → 010 → 012 → 008 → 011 → 009`）顺序执行全部 13 份候选 SQL：
    - **结果**：**13/13 SQL 全部 PASS**；共创建 **`97`** 张基础表、**`97/97` 张表启用 RLS**、**`97`** 条 `pg_policies`、**`104`** 个 Trigger。
  - **与当前仓库 `migrations/0000–0010`（129 表 / 0/129 RLS）精确结构差异**：
    - **`69` 张共享表**；
    - **`28` 张仅 v4.0.0 存在表**：`agent_context_snapshot`, `agent_instance`, `agent_session`, `audit_record`, `bootstrap_receipt`, `capability_profile_revision`, `company_settings_head`, `company_settings_revision`, `event_delivery`, `event_projection`, `event_stream`, `execution_manifest`, `goal_decision`, `goal_head`, `goal_identity`, `goal_revision`, `harness_attempt`, `harness_control`, `harness_progress`, `inbox`, `lease_resource`, `outbox`, `plan_revision`, `profile_certification`, `profile_head`, `provider_account_identity`, `provider_limit_use`, `resource_pool`；
    - **`60` 张仅当前仓库存在表**（覆盖 M5 成熟度/连续性、M6 资源优化、M7 受控自研、Tier1/Tier2 加固及 Founder Desk 多模态会话/媒体/澄清表）。
  - **架构意义**：精确量化了在既有仓库库上重放 v4.0 独立脚本会丢失 60 张已验证表，**强力支撑 `FOUNDER_DECISIONS.md` §6 方案 A（基于现有 11 迁移前向增量 `0011_*` 落地非特权角色 + RLS 与所需表对齐）**。
- **2) `G03` / `Q-04` 离线只读 Codex CLI 参数盘点**：
  - 命令：`docker run --rm --network=none --read-only --entrypoint codex opc-local/codex:0.172.0-linux-x64 --help` 与 `exec --help`。
  - **观测实况**：确认 `codex-cli 0.172.0` 完整子命令集合（`exec`, `review`, `resume`, `fork`, `mcp`, `doctor`, `sandbox`, `apply` 等）及非交互执行参数（`--model`, `--sandbox [read-only|workspace-write|danger-full-access]`, `--cd`, `--worktree`, `--ephemeral`, `--ignore-user-config`, `--ignore-rules`, `--output-schema`, `--json` JSONL stdout, `-o/--output-last-message`），同时验证在 `--read-only` rootfs 下可优雅降级输出（仅打印 `os error 30` 警告而非崩溃）。
  - **严格诚实边界**：因未获 Founder 对 `Q-04`/`Q-07` 活体编码执行契约签批，所有活体生命周期能力单元（`start`/`status`/`events`/`checkpoint`/`resume`/`cancel`/`artifacts`/`usage`/`cleanup`）仍严格维持 **`unknown`**。

### EV-10：Batch 4B — `G02`/`H14` 非特权强制 RLS 隔离原型、`FT-01`–`FT-09` 显式故障注入矩阵与全仓最终新鲜回归快照
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER`
- **Snapshot**: Batch 4 工作区（基于 `7bfcffc`）
- **1) `G02` / `H14` 非特权角色 + 强制 RLS 隔离原型**：
  - 测试文件：`tests/integration/m0-rls-isolation-prototype.test.ts`（**1/1 PASS**，基于 `withIsolatedTestDb` 临时库，`opc_dev` 与 `migrations/` 零修改，集群零残留临时角色）。
  - 验证项：临时 `NOSUPERUSER NOBYPASSRLS` 角色（实查 `rolsuper=false, rolbypassrls=false`）在 6 张核心表（`opc.task`, `opc.step`, `opc.envelope`, `opc.action_intent`, `opc.approval`, `opc.audit_log`）开启 `ENABLE + FORCE ROW LEVEL SECURITY` 后：(a) 空租户 GUC 下 fail-closed（`SELECT` 返回 `0` 行、`INSERT` 报 `42501`）；(b) 无需 SQL `WHERE company_id` 即可严格租户隔离；(c) `WITH CHECK` 拦截跨租户写入（`42501`）；(d) 连接池复用下事务级 `set_config('app.company_id', ..., true)` 自动复位不跨事务串味。
- **2) `FT-01`–`FT-09` 显式故障注入矩阵**：
  - 测试文件：`tests/integration/ft-01-to-09-fault-matrix.test.ts`（**9/9 PASS**，真实 PG16），与 `TEST_STRATEGY.md:15-23` 逐项字面对应：
    - `FT-01` 最后微美元并发 `reserveBudget` 竞态与预算守恒；
    - `FT-02` 过期 Worker 复活遭 `FENCING_EPOCH_STALE` 拒绝；
    - `FT-03` 丢失回执外部动作转 `UNKNOWN` 后经 `reconcileFact` 确证且 `externalCalls === 1`；
    - `FT-04` 超时非幂等外部动作滞留 `UNKNOWN` 人工对账队列且重启零自动重发；
    - `FT-05` `markAttemptHandoff` + `settleUsage` 前后跨表崩溃边界一致性；
    - `FT-06` 篡改 `params_hash` 拦截与 `max_executions = 1` 并发审批原子扣减；
    - `FT-07` Agent 撤销（`FORBIDDEN`）与紧急 `stopCompany`（`COMPANY_STOPPED`）阻断新副作用同时保留在途 `UNKNOWN`/已对账记录；
    - `FT-08` 进入 `WAITING_APPROVAL` 时释放唯一 `maxRequests = 1` 网关槽并保留等待与预占；
    - `FT-09` 幂等重放零重复 Outbox/状态、单调游标续读不漏事件及毒丸 Webhook 不误 ACK 恢复。
- **3) 全仓测试规模与最终单次新鲜回归实跑（4 条命令全部 `exit 0`）**：
  - **全仓静态规模**：**96** 个 `.test.ts` 文件（较 Stage 0 的 90 个新增 6 个：`packages/*/test` **29**、`tests/unit` **5**、`tests/integration` **55**、`tests/e2e` **7**；按基础设施：`UNIT_MOCK` **31**、仅 Docker **4**、仅 PG16 **48**、PG16+Docker **13**、自动化活体模型 **`0`**）。
  - **单次新鲜回归实跑合计：42 文件 / 469/469 用例 PASS，0 失败，0 跳过**：
    1. `pnpm verify:console`：**4 文件 / 34/34 PASS**（产物 `dist/assets/index-BY8l94EM.js`）；
    2. `pnpm typecheck`：**PASS（exit 0）**；
    3. `pnpm test:unit`：**29 文件 / 362/362 PASS**；
    4. 9 套顺序 PG16 集成/E2E（`--fileParallelism=false`）：**9 文件 / 73/73 PASS**（`m0-rls-isolation-prototype` 1/1、`ft-01-to-09-fault-matrix` 9/9、`batch2-tenant-mcp-hydration-reconcile` 13/13、`batch3-auth-embedding-f001` 6/6、`batch3-runtime-org-ops-canary` 9/9、`orchestration-e2e` 26/26、`phase-1-acceptance` 3/3、`phase-2-acceptance` 3/3、`phase-3-acceptance` 3/3）。

#### `FT-01`–`FT-20` 故障注入覆盖现状映射（Post-Batch-4 更新）
| 门禁 ID | 代码库标注状态 | 对应测试文件 | 当前最高证据级别 |
|---|---|---|---|
| **`FT-01`–`FT-09`** | **显式逐项标注（Batch 4 新增 9/9 PASS）** + 既有 `m1-*`/`batch1-hardening`/`phase-1-acceptance` 交叉覆盖 | `tests/integration/ft-01-to-09-fault-matrix.test.ts`（9/9）, `sandbox-security.test.ts`, `m1-*`, `phase-1-acceptance.test.ts` | `LOCAL_PG16_DOCKER` + `UNIT_MOCK`（仍缺活体模型 E2E、缺 `opc_dev`/生产非 superuser RLS 切换、缺生产 `actionAdapter` 外发与独立 DLQ） |
| **`FT-10`–`FT-12`** | 显式标注 | `m2-lca-routing-and-plans.test.ts`, `m2-mailbox-and-handoff.test.ts`, `m2-server-and-cli.test.ts`, `phase-2-acceptance.test.ts`, `batch3-runtime-org-ops-canary.test.ts` | `LOCAL_PG16_DOCKER`（Mailbox/Handoff TTL 清理已入运行态，LCA 路由与交接执行仍为 HTTP 孤岛） |
| **`FT-13`–`FT-17`, `FT-19`** | 显式标注 | `m3-memory-and-rag.test.ts`, `m3-capability-registry.test.ts`, `m3-coding-and-evolution.test.ts`, `m3-execution-rag-and-experiments.test.ts`, `phase-3-acceptance.test.ts`, `batch2-tenant-mcp-hydration-reconcile.test.ts`, `batch3-auth-embedding-f001.test.ts` | `LOCAL_PG16_DOCKER` + `UNIT_MOCK`（已具备可选 `HttpEmbeddingProvider` 与租户隔离回填；生产神经向量与活体 Codex 构建仍待 `Q-04`/`Q-09`） |
| **`FT-18`, `FT-20`** | 显式标注 | `m4-commercial-ops.test.ts`, `m4-replay-and-recovery.test.ts`, `phase-4-acceptance.test.ts`, `batch3-runtime-org-ops-canary.test.ts` | `LOCAL_PG16_DOCKER`（主动 UTC 扫描与 `P1`/`P2` 注意力已入运行态；跨机 DR 实测 RTO/RPO 与真实商业账本仍为 0） |

### EV-11：Batch 5 — CI/分支保护、129 表 RLS 候选迁移准备、44 入口授权矩阵审计、多实例公平调度与 Embedding/External MCP 加固
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER`（本地验证，严禁等同于生产验证）
- **Snapshot**: `feat/v4-realignment-stage0-m0`（基于 `dacb5c0`；`fix/core-reliability-remediation` 保持 `5b2df12`、`main` 保持 `3215462`；零新建队列/调度器/数据库表/活跃迁移；`opc_dev` 实查维持 `129` 表 / `0/129` RLS / `0` policies / `0` 候选角色 / `11` 迁移）
- **1) Batch 5A — GitHub Actions CI、严格 Vitest 与迁移独立验证**：
  - 新增 [.github/workflows/ci.yml](../../.github/workflows/ci.yml)（7 Jobs / 8 Check Contexts）、[.github/BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md)（远端分支保护待仓库管理员激活，标记 `PARTIAL`）及 [scripts/verify-migrations.mjs](../../scripts/verify-migrations.mjs)（`pnpm test:migrations` EXIT 0，验证 11/11 迁移正向+幂等重放、129 基表、499 复合 FK、`opc.capability_eval_order_seq` 与 Founder §6 防偷跑守卫，0 残留 DB）。
  - 根 [vitest.config.ts](../../vitest.config.ts) 与全部 5 个子包（`domain`/`gateway`/`kernel`/`runtime`/`shared`）均收紧为 `passWithNoTests: false`（空套件均实测 exit 1 拒跑）；定位 [m6-routing-calibration.test.ts](../../tests/integration/m6-routing-calibration.test.ts) 单测 ~1,060 次顺序 PG16 `CommandBus` 事务耗时并设显式 `120_000ms` 超时。
- **2) Batch 5B — PostgreSQL 129 表 RLS 候选迁移准备（严格遵守 Founder §6）**：
  - 仅在 `docs/migrations/0011_rls_candidate/` 暂存 `0011_rls_non_superuser_candidate.sql` 与原子回滚脚本 `0011_rls_non_superuser_rollback.sql`（含 `public.opc_schema_migrations` 原子删账），形成 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)（覆盖 129 表、499 FK、4 入口 96 `pool.query`/35 `withTransaction`、10 个双阶段 `opc.runtime_list_*` 发现函数、`#recoverExpiredSetupClaims` 排序、`opc_recovery` 只读 `SELECT` 序列权限、§3.2-E 老库属主交接 SQL、`psql --single-transaction` 回滚命令与分阶段切换/回滚 Runbook）。
  - `tests/integration/batch5-rls-migration-readiness.test.ts`（**4/4 PASS**，测试专属一次性 `pgvector/pgvector:pg16` 容器，显式验证容器清理无残留）：完成 129/129 表双租户预置与 `opc_app` 隔离/防篡改、`resolve_bearer_token_rls` + `max: 1` 连接池复用、`opc_runtime` 10/10 发现函数、真实非特权 `opc_recovery` 灾备演练，以及老库属主交接 → `opc_migrator` 上线 `0011` → 原子回滚 → `runMigrations` 重试再上线 → 二次无损回滚。
- **3) Batch 5C — Embedding 上限与 External MCP 持久化/重启/撤销/重连加固**：
  - `HttpEmbeddingProvider` 新增响应字节上限、向量数组/维度上限与异常负载校验，严格保持 opt-in 默认策略（`http-embedding-provider.test.ts` **15/15 PASS**）。
  - 新增 `LocalExternalMcpConfigStore`（单主机本地活 PID 锁文件——明确仅限同主机共享本地文件系统与同一 PID 命名空间，不具备跨主机/NFS/SMB 分布式锁能力、2 阶段 `stagePending`/`commitPending`/CAS `rollbackMutation`、严格非密白名单、URL 敏感段剥离、raw stdio `args` 禁落盘）；`ExternalMcpManager` 补齐重连覆盖项元数据持久化、激活围栏内与 `COMMIT` 后双层 stdio 存活复查、默认 Node `globalThis.fetch` URL userinfo 转内存 `Authorization: Basic`；`mcp-routes.ts` 实现响应/错误/`lastError` 脱敏与提交后对账非致命隔离（`external-mcp-manager.test.ts` **28/28 PASS**、`batch5-embedding-mcp-hardening.test.ts` **13/13 PASS**）。
- **4) Batch 5D — 44 入口 API 授权矩阵真实代码审计与 Fail-Closed 加固**：
  - 完成 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)（`API_AUTHORIZATION_MATRIX.yaml` 44×11 逐行实码映射，诚实统计 **`12 VERIFIED / 29 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**）。
  - 实现 `CommandBus` 回滚后统一持久 `DENY` 审计与全仓 15 文件 `wasDeniedAuditRecorded` 去重 + `deniedAuditTarget`、`skipReceiptCheck: true` 鉴权预检隔离、`TransitionTask`/`CancelTaskSafe`/`ApproveAction` 存在性与状态 Oracle 关闭、`GET /api/actions/reconcilable` 脱敏及真实 loopback SSE 初始/在途撤销断流与错误遮蔽（`batch5-api-auth-matrix.test.ts` **9/9 PASS**）。
- **5) Batch 5E — 双实例运行态并发安全与多租户公平调度**：
  - 复用既有双通道 `OpcServerBackgroundRuntime`（零新增队列/表/迁移）：实现 `claimStep(pre_claim_setup)` 先于 lease-fenced `reserveBudget` 与过期未花同步预占事务性回收、`AgentHarness` `onBeforeExecutionHandoff` 围栏续约、`parkExpiredSetupClaim` + `claimStep` 过期 setup-only 保护 + `max_retries=0` housekeeping/peer step-lane 双通道恢复、事务级诊断与 Founder Attention 活租约/已提交决策围栏，以及 SQL CTE 实时租约占用 + 跨 tick 服务近度 + 精确 `step_id` 到期优先有界重审（单 tick ≤32）与超容量快照前进边界（`batch5-multi-instance-fairness.test.ts` **34/34 PASS**）。
- **6) Batch 5 最终全仓单次连续回归实跑（10/10 全部 `EXIT 0`，0 失败、0 超时、0 跳过）**：
  1. `pnpm typecheck`（`5.3s`）、`pnpm typecheck:console`（`5.0s`）、`pnpm verify:console`（**4 文件 / 34/34 PASS**，`8.2s`）；
  2. `packages/gateway/test/external-mcp-manager.test.ts`（**1 文件 / 28/28 PASS**，`4.7s`）；
  3. `pnpm test:unit`（**34 文件 / 420/420 PASS**，`9.7s`）；
  4. `pnpm test:migrations`（11/11 迁移，129 表 / 499 FK，0 残留 DB，`2.0s`）；
  5. `pnpm test:sandbox`（**4 文件 / 37/37 PASS**，含 `sandbox-security.test.ts` 7/7，`12.2s`）；
  6. `shard:core-governance-and-batch5`（**19 文件 / 175/175 PASS**，`687.2s`，含全部 4 套 Batch 5 集成测试 + `orchestration-e2e` 26/26）；
  7. `shard:m1-to-m7-suites`（**39 文件 / 186/186 PASS**，`580.5s`，含 `m6-routing-calibration` 3/3）；
  8. `pnpm test:e2e`（**7 文件 / 23/23 PASS**，`136.6s`）。
  - *注：全仓测试文件覆盖 34 单元 + 59 集成（39 M1–M7 + 19 Core/Batch5 + 1 Sandbox）+ 7 E2E = **100 个独立测试文件（含 Console 子集重复计入共 104 次执行 / 839/839 PASS）**。*
- **7) CrossVerify 独立交叉审查台账与 Option 1 延期边界项**：
  - 完成 3 个并行审计会话（9 轮 substantive + 2 轮 pre-code triage）：
    - Session 1：`aud_1915ef344fc42660`（5-I）、`aud_2b3d6e47537594ac`（5-II）、`aud_e70589be70d336dc`（5-III）— `ESCALATE`；
    - Session 2：`aud_85feaefbefe0ce56`（5-I）、`aud_e0a42158ea650ff6`（5-II）、`aud_f354bffe846c3eb6`（5-III）— `ESCALATE`；
    - Session 3：`aud_f2f95c6e976618fe`（5-I）、`aud_e94a044e2bc95969`（5-II）、`aud_ab45d7a1a1ec96e1`（5-III）— `ESCALATE`（每组均为 `0 CRITICAL / 1 HIGH / 0 MEDIUM / 0 LOW`）。
  - **经用户显式选择 Stop-Loss 选项 1 收口并单列至下一小批次待办的 3 项极窄衍生边界**：
    1. `5-I F-002`（`external-mcp-config-store.ts:1598`）：同机双实例对同一 MCP server 并发执行且双双在 `commitPending` 后失败时的极端交错复活边界；
    2. `5-II F-006`（`external-mcp-config-store.ts:1359`）：`remove()` 未同步清理 `doc.pendingActivations[key]`，与跨实例暂停在 `stagePending..commitPending` 间的重连并发竞争；
    3. `5-III F-001`（`background-runtime.ts:4370`）：单租户同时积压 >4,096 阻塞步触发溢出边界时，溢出前既有依赖解除步骤与被逐出旧 ID 的精确重审边界。

### EV-12：Batch 5.1 — GitHub Actions 干净 Ubuntu Runner CI 红转绿与回归闭环（8/8 GREEN）
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(GitHub Actions 干净 `ubuntu-latest` CI Runner — 仍属隔离 PG16/Docker 自动化验证，绝非 `REAL_PRODUCTION_BUSINESS`)*
- **Snapshot**: Commit `4abf5896b0799d388c1e9a897c60bc855c3c0de7` on `feat/v4-realignment-stage0-m0`
- **远端 CI 验收记录**：GitHub Actions Workflow Run #2（ID `48055042577`）在干净 `ubuntu-latest` Runner 上取得 **8/8 全部 `success`**（零跳过、零 `--passWithNoTests`）：
  1. `typecheck` — `success`
  2. `console` — `success`
  3. `unit` — `success`
  4. `migrations` — `success`
  5. `docker-sandbox` — `success`
  6. `pg-integration (core-governance-and-batch5)` — `success`
  7. `pg-integration (m1-to-m7-suites)` — `success`
  8. `e2e` — `success`
- **关键根因修复闭环**：修复 Linux `ubuntu-latest` 下 Docker rootless/UID 绑定挂载只读权限兼容与容器清理时序、Phase 3 Docker R&D 演进防火墙与能力晋级路径、Phase 6 Cognitive Strategy Promotion 样本/评估门槛逻辑、Phase 7 `FORBIDDEN` 错误分类 / `unifiedDiff` 空值处理与 Docker 清理断言，同时完整保留 Batch 5 全部能力并保持 `opc_dev` 与 `main`/`fix/core-reliability-remediation` 零改动。

### EV-13：Batch 5.2 — AI Browser QA + Human-Centered UX Quality Gate（双层浏览器验收与外科手术式体验修复）
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(含隔离 PG16 + Playwright Chromium / `@playwright/mcp` 浏览器 E2E，并已于 `7ad7671` 取得远端 GitHub Actions Run #4 `ui-e2e` 9/9 `success`)*
- **Snapshot**: `feat/v4-realignment-stage0-m0`（基于 `4abf5896b0799d388c1e9a897c60bc855c3c0de7`；`opc_dev`、`migrations/0000–0010`、`fix/core-reliability-remediation`、`main` 零改动；零新增 Scheduler / Task Engine / 第二套 MCP Client / 第二套 Browser Agent Framework）
- **1) 最小核心扩展与单元测试**：
  - `packages/gateway/src/mcp/external-mcp-manager.ts`：向后兼容扩展 `buildPlaywrightBrowserMcpConfig`（`browser` / `headless`，保留原有默认与 `isPersistablePlaywrightBrowserArgs`）并新增有界同步 `onToolImageCapture`（单次 ≤4 张 / 单张 ≤4 MiB / PNG|JPEG|WebP 白名单 / 错误隔离）（`external-mcp-manager.test.ts` **30/30 PASS**）。
  - `packages/runtime/src/harness.ts` & `apps/server/src/background-runtime.ts`：在 `#invokeModelWithQuota` 槽位与预算准入前新增可选 `prepareModelRequest` 钩子，并通过真实内核 `cancelQueuedTicket` 安全取消超额已晋级 `RESERVED` 票据并确认终态后再重入（`harness.test.ts` **32/32 PASS**；`tests/unit/ai-browser-qa-controls.test.ts` **12/12 PASS**）。
- **2) 双层浏览器验收体系（隔离 PG16 + Fail-Closed Loopback 代理）**：
  - **Layer A（确定性 E2E + 多视口/WCAG 2.1 AA）**：`tests/browser/fixtures/loopback-proxy.ts`、`opc-test-app.ts`、`journeys-core.spec.ts`（Loopback 隔离 + 核心旅程 A–E 闭环与 PG16 `opc.approval`/`opc.step_result`/`opc.audit_log` 落库断言）、`responsive-a11y.spec.ts`（`1440×900` / `1280×800` / `768×1024` / `390×844` × 12 路由的溢出、键盘、平板与移动端抽屉导航及 `Escape` 关闭、`>= 40px` 主操作触控热区、底部导航遮挡、UUID 泄露、运维语言与 `@axe-core/playwright` WCAG 2.1 AA 零豁免门禁）。
  - **Layer B（真实 AI Browser QA）**：`scripts/ai-browser-qa.ts` + `tests/browser/fixtures/playwright-mcp-launch.ts` + `tests/browser/ai-browser-qa.spec.ts`，严格复用 `ExternalMcpManager` + `ManagedMcpGateway` + `AgentHarness` + 锁文件固定版本 `@playwright/mcp@0.0.86`（`npm_config_offline=true`），经由 `RecordingMcpGateway` 执行双侧工具白名单并将完整工具描述与紧凑参数 Schema 透传至模型契约，实测通过真实 `browser_snapshot`/`browser_click`/`browser_take_screenshot` 产出经 PNG 魔数头校验的截图与 SHA-256 校验的内核 Artifact（0 令牌泄露；每条实盘发现强制绑定已落盘截图），并在真实 PG16 `opc.usage_entry` 上验证 opt-in `OPC_AI_QA_LIVE=1` 的 `MeteredLiveQaModelGateway` 保守预算上界预占、超额权威计费落库后即刻阻断与单次计费结算。
- **3) 证据驱动 UX 缺陷台账与外科手术式修复**：
  - 产出 [docs/ui-ux/ai-browser-qa-issues.md](../ui-ux/ai-browser-qa-issues.md)（11 项实测问题 `UX-001`–`UX-011`：`10 VERIFIED / 1 PARTIAL / 0 BLOCKED`）与 [docs/ui-ux/ai-browser-qa-report.md](../ui-ux/ai-browser-qa-report.md)（12/12 人机交互准则 Before/After 逐项评估），完整留存 `docs/evidence/batch5.2-browser-qa/before/`（53 文件）与 `after/`（57 文件，含 4 张打开态危险操作确认弹窗截图）。
  - 关键量化改善：WCAG 2.1 AA `critical` `8 → 0`、`serious` `59 → 0`；移动/平板 AI 总台发送区遮挡 `2 → 0`；移动顶栏小触控热区 `3 → 0`；Workspace UUID 泄露 `4 → 0`；Operations 导航/页头中英文割裂 `4 路由 → 0`；失败任务状态矛盾 `1 → 0`；AI Browser QA 探索缺陷 `2 → 0`。
- **4) CI `ui-e2e` 独立门禁与分支保护更新**：
  - 在 [.github/workflows/ci.yml](../../.github/workflows/ci.yml) 新增独立 `ui-e2e` Job（独立 PG16 容器、离线 Chromium + `@playwright/mcp`、`pnpm verify:console`、`pnpm test:browser`、`if: always()` 上传 Playwright 报告/截图/trace）；提交 `7ad767123411819772944cc4d595d8b06a148cb8` 在远端 GitHub Actions Workflow Run #4 取得 **9/9 全部 `success`**；同步更新 [.github/BRANCH_PROTECTION.md](../../.github/BRANCH_PROTECTION.md) 为 9 项必检上下文（远端服务器规则仍需仓库管理员激活）。

### EV-14：Batch 5.3 — Autonomous AI UX Exploration & Human-Centered Product Quality
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` *(含隔离 PG16 + Playwright MCP + opt-in `OPC_AI_QA_LIVE=1` 本机 Magpie 视觉模型自主探索；推送后远端 CI Run `#48208520032` 暴露配额竞态失败并由 `EV-15` 根治恢复)*
- **Snapshot**: `2e3a8c222ccaf8aebdefa0119453d79d0cccad87`（`feat/v4-realignment-stage0-m0`，基于 `7ad767123411819772944cc4d595d8b06a148cb8`；`opc_dev`、`migrations/0000–0010`、`fix/core-reliability-remediation`、`main`、`.github/workflows/ci.yml` 零改动；严格复用 `ExternalMcpManager`/`ManagedMcpGateway`/`AgentHarness`/`HttpModelGateway`/`RecordingMcpGateway`/`MeteredLiveQaModelGateway`，零第二套框架/调度器/数据库表）
- **1) Batch 5.2 遗留项全量闭环（`UX-011`、窄屏 2 击抽屉、4 类确认弹窗）**：
  - `apps/server/src/routes.ts`：零迁移新增 `GET /api/approvals/history`（`CommandBus` `QueryAuthorizedView` 授权、租户隔离、内核时间过期与原始审批事实精确分离、全响应敏感目标及 token/32 位十六进制 URL 主机名脱敏）；`tests/integration/approval-history-api.test.ts` **3/3 PASS**。
  - `apps/console/src/api.ts`、`router.tsx`、`ApprovalsPage.tsx`、`WorkspaceLayout.tsx`、`layouts.css`：补齐真实 PG16 驱动的「已处理归档」页签与窄屏抽屉「AI 运维快捷入口」（`768×1024`/`390×844` 跨空间点击深度 `4 → 2`），并在 `tests/browser/journeys-core.spec.ts` 与 `responsive-a11y.spec.ts` 补齐全部 4 类确认弹窗（取消任务、验收驳回、外部审批/急停、退出登录）打开态断言与高清截图。
- **2) 真实目标导向自主 AI 探索引擎、截图强绑定与隔离护栏**：
  - `apps/server/src/mcp-routes.ts`、`apps/server/src/app.ts`、`tests/browser/fixtures/opc-test-app.ts`：新增可选测试态 `QaMcpIsolationPolicy`（零影响生产路径），锁定 `qa_browser` 不可变、禁止 UI 新增 raw `stdio`/第二套 `playwright-browser`，仅放行 Goal F 临时回环测试 HTTP MCP 服务（`qa_test_mcp`）；新增 `seedLongRunningTaskForModification` 与 `plan_revision` 模拟模式支持 Goal G 原位计划升级验证。
  - `tests/browser/fixtures/playwright-mcp-launch.ts`、`scripts/ai-browser-qa-goals.ts`、`scripts/ai-browser-qa.ts`：彻底修复原 `firstPngShot` 复用问题，在 `RecordingMcpGateway` 实施 11 工具白名单 + `filename` 先于严格 Schema 校验的 `FORBIDDEN` 策略拒绝 + 截图前后自动括弧快照探针（单探针失败 fail-closed），按 `pageKey`/`viewport`/`mainContentHash` 一对一强绑定截图并强制 7 字段 Finding 校验（禁止引用失败工具调用及歧义/冲突页面标签）；建立 16 路由定义（总台入口 `conversations` 与具体任务会话 `conversation-thread` 严格互斥计分）与 Goals A–G 独立 PG16/Artifact/MCP/UI 验收器，采用独立 `QA Explorer Metered Envelope`、单/多目标计划默认上限（`500,000` / `2,000,000 micro-USD`）、停机前部分证据先落盘、全生命周期实结费用与计费异常传播及机器可读停机状态（`INCOMPLETE_BUDGET_EXHAUSTED` / `FAILED_BILLING_UNRESOLVED`）。`tests/unit/ai-browser-qa-controls.test.ts` **31/31 PASS**、`tests/browser/ai-browser-qa.spec.ts` **5/5 PASS**。
- **3) 真实视觉大模型（`codex/gpt-6.2-sol`）Before/After 自主探索与外科手术式修复闭环**：
  - Before 活体探索（[live-campaign-before](../evidence/batch5.3-autonomous-ux/live-campaign-before/ai-ux-suite-summary.md) + [live-probe-a](../evidence/batch5.3-autonomous-ux/live-probe-a/goal-A/ai-browser-qa-trace.md)）发现 7 组真实用户体验缺陷（`UX-53-01`–`UX-53-07`，含已启动任务对话仍现蓝色「确认并启动任务」按钮、失败步骤显示「交付于 刚刚」且隐藏失败原因、`#/settings` 泄露 `maxAgents`/`CAS` 等）。
  - 在 `founder-threads-routes.ts`、`founder-desk-routes.ts`、`MessageStream.tsx`、`TaskDetailPage.tsx`、`Timeline.tsx`、`SettingsPage.tsx`、`ApprovalsPage.tsx`、`OpsGovernanceSecurityPage.tsx` 实施最小修复并重新构建前端后，在全部收紧验收器下执行完整 After 活体全量复测（[live-campaign-after](../evidence/batch5.3-autonomous-ux/live-campaign-after/ai-ux-suite-summary.md)；可复现 CLI 调用：`OPC_AI_QA_LIVE=1 pnpm exec tsx scripts/ai-browser-qa.ts --live --goal=all --max-budget-micro-usd=12000000 --output-dir=docs/evidence/batch5.3-autonomous-ux/live-campaign-after`，或 `OPC_AI_QA_LIVE=1 pnpm qa:ai-browser -- --live --goal=all --max-budget-micro-usd=12000000 --output-dir=docs/evidence/batch5.3-autonomous-ux/live-campaign-after`，支持参数 `--live`、`--goal`、`--model`、`--max-budget-micro-usd`、`--output-dir`）：**7/7 目标（A–G）全部 `PASSED`、16/16 路由完整覆盖（每行均有独立绑定截图）、126 次真实 MCP 调用、38 张校验 PNG、0 令牌泄露、真实 PG16 计费结算 `6,775,956 / 12,000,000 micro-USD`（`\$6.78`）**，`UX-53-01`–`UX-53-07` 全部复测消除；剩余 12 组 `NOT_STARTED` 观察项（含 **1 组已归档 `P1–P2` 离线夹具示例产物观察 Goal A `F-01`/`F-02`** 与 **11 组次级 `P2–P3` 体验/运维优化项**）诚实登记于 [docs/ui-ux/ai-browser-qa-issues.md](../ui-ux/ai-browser-qa-issues.md)。
- **4) 独立人工触发活体 CI 工作流与 Batch 5.3 全量回归实跑**：
  - 新增 [.github/workflows/ai-ux-live.yml](../../.github/workflows/ai-ux-live.yml)（仅 `workflow_dispatch` 手动/预发布触发、advisory-only、独立凭证/预算守卫与全量证据上传，调用 `pnpm exec tsx scripts/ai-browser-qa.ts --live ...`），确保常规 PR/Push CI 维持 `$0` 外部费用。
  - Batch 5.3 全量自动化回归实跑（0 失败 / 0 跳过）：`pnpm typecheck`（EXIT 0）、`pnpm typecheck:console`（EXIT 0）、`pnpm verify:console`（**35/35 PASS**）、`pnpm test:unit`（**35 文件 / 461/461 PASS**，含 `tests/unit/ai-browser-qa-controls.test.ts` **31/31 PASS**）、`pnpm test:migrations`（**11/11 PASS**）、`tests/integration/approval-history-api.test.ts`（**3/3 PASS**）、`pnpm test:browser`（**16/16 PASS**）。
  - **【保留历史远端 CI 失败记录】**：`2e3a8c2` 推送至远端后，GitHub Actions Run `#48208520032` 在 `pg-integration (m1-to-m7-suites)` 分片的 `tests/integration/m1-budget-and-quota.test.ts` 暴露 `expected RESERVED to be QUEUED`（Provider RPM/TPM 滚动窗口锁前时钟采样竞态），直接促成 Batch 5.3.1（`EV-15`）根因修复并恢复 Run `#48250600611` 9/9 绿灯。

### EV-15：Batch 5.3.1 — PG16 Provider Quota Conservation Recovery + Deep Autonomous UX Exploration & Independent Finding Review（远端 CI Run `#48250600611` 9/9 GREEN）
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE` *(含 GitHub Actions `ubuntu-latest` Run `#48250600611` 9/9 GREEN、39 文件全套 M1–M7 PG16 集成、Playwright MCP 20/20 与 opt-in `OPC_AI_QA_LIVE=1` 视觉模型深层复测)*
- **Snapshot**: Commit `ce8aee2806364df3a26457f7282701e06b8b9d23` on `feat/v4-realignment-stage0-m0`（基于 `2e3a8c222ccaf8aebdefa0119453d79d0cccad87`；`opc_dev`、`migrations/0000–0010`、`.github/workflows/ci.yml`、`main` 零改动；零第二套 Browser Agent Framework / MCP Client / Scheduler / Task Engine）
- **1) Provider RPM/TPM 滚动窗口竞态与预留守恒根因修复（修复远端 CI Run `48208520032` `m1-budget-and-quota.test.ts`）**：
  - `packages/kernel/src/repositories/guard.ts`：`lockCompanyGuard` 改用 PG16 `WITH locked AS MATERIALIZED (... FOR UPDATE) SELECT locked.*, clock_timestamp() AS db_now FROM locked`，确保事务权威时钟 `tx.nowIso`/`tx.nowMs` 严格在获取行锁之后采样（解决锁等待前采样漂移）。
  - `packages/kernel/src/services/quota-queue.ts`：将 `computeProviderRuleUsage`、`expireStaleTicketsInTx`、`cancelQueuedTicket` 与 `releaseOrObserveTicketInTx`（经 `ReleaseOrObserveTicketTxInput.nowIso` 透传）统一锚定至锁后事务时钟 `tx.nowIso`；移除 `requestGatewaySlot` 中冗余的 3 表 JOIN 统计与重复连续性策略查询（非竞争 `dbDelta` 从 `36–50ms (max 50ms)` 降至 `25–27ms (max 27ms)`）；`evaluateProviderEligibility` 改为两阶段校验防止饱和 RPM 掩盖硬超限 TPM `QUOTA_EXCEEDED`；`addProviderLimitRule` 创建非 `RETIRED` 规则时即时回填 `opc.provider_ticket_binding`（覆盖在途 `HANDOFF_MARKED`/`UNKNOWN` 与窗口内 `RELEASED`）；`markTicketHandoff` 交接前核验并绑定后增规则，禁止超发。
  - `packages/kernel/src/bus.ts` & `packages/runtime/src/harness.ts`：`CommandBus` 在 `READ_ONLY` 及生产 `transitionDegradationTier(..., 'SAFE_STOP')`（触发 `enforceSafeStopGuardInTx` 置 `company_guard.stopped = true`）连续性降级态下允许经完整 RBAC 与租户校验的 `cancel_queued_ticket` 预留清理（受 `!guard.fencedSourcePermanently && !guard.requiresDrRearm` 与持久化 `SAFE_STOP` 态双重守卫，保持 `tx.guard.stopped = true` → 0 队列晋级，且无 `SAFE_STOP` 的人工 `StopCompany` 仍严格拒收）；`AgentHarness.#cancelUnstartedReservedTicket` 在新预留与晋级预留交接被拒时即时释放槽位且永不掩盖原始交接错误（0 模型调用）。
  - 回归验证：`packages/runtime/test/harness.test.ts` **33/33 PASS**、`tests/integration/m1-budget-and-quota.test.ts` **9/9 PASS**（含 6 连接池 RPM/TPM 并发守恒、基于 `pg_blocking_pids()` 的确定性 2 连接锁后时钟跨窗边界、释放触发晋级时钟一致性、以及真实 `CommandBus + createKernelRuntimePort + AgentHarness` `READ_ONLY` 与生产 `SAFE_STOP` 释放预留测试）、`tests/integration/batch1-hardening.test.ts` **6/6 PASS**、`tests/integration/m5-continuity-drills.test.ts` **5/5 PASS**、全套 **39 文件 M1–M7 PG16 集成套件 39/39 文件 · 189/189 用例 PASS（642.50s，0 失败）**。
- **2) 独立 Finding 确定性复核门禁与深层自主探索（Goals `H`–`K`）**：
  - `tests/browser/fixtures/playwright-mcp-launch.ts`、`tests/browser/fixtures/opc-test-app.ts`、`scripts/ai-browser-qa-goals.ts`、`scripts/ai-browser-qa.ts`、`.github/workflows/ai-ux-live.yml`：补齐截图捕获期/落盘期 `SHA-256`、9 字段 Finding 契约、`reviewQaFindingsIndependently` 独立确定性证据复核（按条解析 + 落盘 PNG 魔数/SHA-256 + 完整规范 `pageKey` 与单导航回合边界 + 结构化动作描述符全量对齐 + 剥离文本框回显与无框测量视觉主张降级 + 仅权威 `verifiedFindings` 入账且套件边界零回退并生成 `ai-ux-reviewed-findings.json/.md`）、`CORE`/`DEEP`/`ALL` 目标分离（保留 16 路由完整覆盖契约）以及 Goals `H`（HR 蓝图 SoD 编译与暂停）、`I`（`/fail` 503 到 `/mcp` 有序恢复与全捕获假连接扫描）、`J`（模型目录单位 + `#/ops/models?subTab=routing` 策略行 + 作用域双语 RAG + 冲突裁决）、`K`（经真实 `@opc/evolution` 服务流水线 `proposeChange → runSandboxedRdTask → verifyChangeCandidate` 预置的 `opc.change_proposal` SoD 决策 + `opc.experiment` 报告 + 原位计划修订 + 预算账本）。`tests/unit/ai-browser-qa-controls.test.ts` **43/43 PASS**，`pnpm test:unit` **35 文件 / 474/474 PASS**。
- **3) 12 组观察项分级处置与 8 项 UX 修复双通道复测（`UX-531-01`–`UX-531-08`）**：
  - `apps/server/src/routes.ts`（`GET /api/approvals/history` 从 `ai.params_json` 提取并脱敏邮件主题，含单双引号及空赋值紧跟键值凭证形态；`GET /api/overview` 增补租户隔离的最新创建时间排序 `recentTasks` 供离线回放选取；`tests/integration/approval-history-api.test.ts` **5/5 PASS**）、`ReplayDrTab.tsx`、`CapabilitiesTab.tsx`、`EvolutionLabTab.tsx`（含准确 `POST /api/experiments` 必填字段与实验组注册引导）、`OpsExecutionRuntimePage.tsx`、`ApprovalsPage.tsx`（区分加载中/空队列/降级不可用）、`OpsModelsRoutingPage.tsx`、`MemoryRagTab.tsx`、`FilePreview.tsx`、`MediaTicketPreview.tsx`、`DeliverablesPage.tsx` 完成 8 项修复，严格保留全部 13 项 M1–M7 英文契约标签（`pnpm verify:console` **35/35 PASS**、`pnpm test:migrations` **11/11 PASS**、`pnpm test:browser` **20/20 PASS**）。
  - 权威活体多模态复测战役（[docs/evidence/batch5.3.1-deep-ux/live-campaign-after/ai-ux-suite-summary.md](../evidence/batch5.3.1-deep-ux/live-campaign-after/ai-ux-suite-summary.md)，`codex/gpt-6.2-sol`，`--goal=A,C,E,F,H,I,J,K`，含 Goal `F` / `K` 在收紧验收器与真实服务夹具后重跑）：**8/8 目标全通 (`PASSED`)**、`162` 次真实 MCP 调用、`47` 张括弧绑定 PNG、0 令牌泄露、总实结 `9,994,174 / 16,000,000 micro-USD`（`\$9.99`，其中深层目标 `H–K` 小计 `6,234,076 micro-USD`）；收紧版独立复核全战役 `23` 候选（含 `H–K` 小计 `13` 候选、`A,C,E,F` 小计 `10` 候选）→ **`0` 条自动入账 / `23` 条分流 `Needs Human Review` / `0` 条拒收**（0 误入权威缺陷表、23 条均完整保留 9 字段 + PNG `SHA-256`）。台账与报告同步更新至 [ai-browser-qa-issues.md](../ui-ux/ai-browser-qa-issues.md) 与 [ai-browser-qa-report.md](../ui-ux/ai-browser-qa-report.md)（`checked_links=289, broken_links=0`）。
- **4) 远端 GitHub Actions Run [`#48250600611`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48250600611)（9/9 Checks GREEN，`.github/workflows/ai-ux-live.yml` 零自动触发）**：
  - 提交 `ce8aee2806364df3a26457f7282701e06b8b9d23` 由 GitHub Actions（`app_id: 15368`）在干净 `ubuntu-latest` Runner 实测 **9/9 全部 `completed/success`**（零跳过、零 `--passWithNoTests`）：
    1. `typecheck`（`40s`）— `completed/success`
    2. `console`（`29s`；`verify:console` 4 文件 / 35 测试，产物 `index-BCo-rusc.js`）— `completed/success`
    3. `unit`（`27s`；35 文件 / 474 测试）— `completed/success`
    4. `migrations`（`30s`；11/11 迁移，129 `opc.*` 表，499 FK，`founder_sec6_guard: 0 unapproved 0011_*`）— `completed/success`
    5. `docker-sandbox`（`27s`）— `completed/success`
    6. `pg-integration (core-governance-and-batch5)`（`431s`；19 文件 / 175 测试）— `completed/success`
    7. `pg-integration (m1-to-m7-suites)`（`428s`；**39 文件 / 189 测试 PASS**，含 `m1-budget-and-quota.test.ts` **9/9 PASS**）— `completed/success`
    8. `e2e`（`114s`）— `completed/success`
    9. `ui-e2e`（`268s`；**20/20 PASS**，覆盖 5 旅程、4 视口、12 路由与 axe WCAG 2.1 A/AA）— `completed/success`
  - 核实 `.github/workflows/ai-ux-live.yml` 保持 **零自动触发**（默认 CI 外部模型花费 `\$0`）。

### EV-16：Batch 5.4 — M0 治理与安全就绪收口（44 API 加固、`0011` RLS 暂存演练、远端分支保护审计与远端 CI Run `#48289696645` 9/9 GREEN — 历史前序基线）
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(含 GitHub Actions `ubuntu-latest` Run `#48289696645` 9/9 GREEN — **历史前序远端 CI 基线**，最新远端 CI 已由 `EV-18` `0c34c9f` Run `#48348169151` 接续；仍属隔离 PG16/Docker 验证，绝非 `REAL_PRODUCTION_BUSINESS`)*
- **Snapshot**: Commit `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` on `feat/v4-realignment-stage0-m0`（基于 `ce8aee2806364df3a26457f7282701e06b8b9d23`；`opc_dev`、活跃 `migrations/0000..0010`、`fix/core-reliability-remediation`、`main` 全程零改动；零新增内核/调度器/MCP Client/Browser Framework）
- **1) Track A — `API-01..04` 安全加固、`#36`/`#37` 实测闭环与 60/60 集成测试入网**：
  - **单源回滚后 `DENY` 审计**：`packages/kernel/src/bus.ts` 引入共享 `AsyncLocalStorage` `executeWithDeniedAudit` 统一承接全部 17 处域/业务封装的回滚后 `DENY` 审计，消除手工重复与漏记。
  - **Base-Auth-First 与跨租户 `404` 齐平**：`VerifyStep` 与 `CreateTask` T0 工具预检改为基础授权/停机守卫优先于资源查表（杜绝未授权工具枚举与 `403`-vs-`404` 存在性 Oracle）；跨 `ReconcileAction`、`VerifyStep`、`CreateTask`、HR、Memory、Capability 与 Events 统一 foreign==absent `404` 措辞齐平（同时诚实披露 `F-003` 残余面：因已应用 [`migrations/0001_m1_kernel.sql`](../../migrations/0001_m1_kernel.sql) 不可变，`opc.task(id)`/`opc.step(id)` 维持全局主键，显式传入跨租户重复 `taskId`/`stepId` 时由 `packages/kernel/src/services/tasks.ts:1712,1725` 插入前全局主键判重显式抛出 `409 CONFLICT_CAS`，而非 SQLSTATE `23505` 转换——未捕获的 PostgreSQL `23505` 唯一冲突无本地映射，会落入 `apps/server/src/app.ts:252,286` 返回通用 HTTP `500 INTERNAL_ERROR`）。
  - **SSE 脱敏、`WakeStep` 连续性冻结与 `.strict()` 加固**：新增 `packages/shared/src/redaction.ts`（`redactSensitiveDestinationText` / `sanitizeEventPayloadForPublicView`），同步应用于 `packages/kernel/src/services/actions.ts` 写入与 `apps/server/src/routes.ts` `formatSseFrame` 实时及历史行输出；`packages/kernel/src/services/waits.ts` 接入 `opc.provider_continuity_plan` `SAFE_STOP`/`READ_ONLY` 冻结守卫；向 **6 个顶层 + 1 个嵌套**实时 `routes.ts`（顶层 `VERIFY_STEP_BODY_SCHEMA`、`LIST_APPROVALS_QUERY_SCHEMA`、`APPROVE_ACTION_BODY_SCHEMA`、`SET_QUOTA_BODY_SCHEMA`、`STOP_COMPANY_BODY_SCHEMA`、`EVENT_STREAM_QUERY_SCHEMA` + 嵌套于既有 `.strict()` `CREATE_TASK_BODY_SCHEMA` 内的 `CREATE_TASK_STEP_SCHEMA`；`TRANSITION_TASK_BODY_SCHEMA` 保持 Zod 默认 strip 以兼容 `m1-server-and-cli.test.ts:241-260` 伪造租户字段返回 `404` 契约）与 **11 个顶层 + 1 个嵌套** `org-routes.ts`（8 个 HR Body + `PROPOSE_BLUEPRINT_BODY_SCHEMA` 内嵌 `dependencies` 子项 + 3 个 HR Query = 12 处 `.strict()` 调用；全仓合计 **17 个顶层 + 2 个嵌套 = 19 处 `.strict()` 调用**）补齐 `.strict()`。
  - **实测与矩阵升级（Batch 5.4 历史记录）**：`tests/integration/batch5-api-auth-matrix.test.ts` 扩充至 **12/12 PASS**（新增 Test 10 `#36 TransitionManifest` 全 6 路由实测、Test 11 `#37 TransitionIdentity` 全生命周期实测、Test 12 Batch 5.4 安全回归），关联 12 套集成测试 **73/73 PASS**；[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 在 Batch 5.4 历史节点记录为 **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（后在 Batch 5.4.1 CrossVerify 复核中因上述 `#1 CreateTask` 跨租户全局主键 `409 CONFLICT_CAS` 残余将 `CreateTask` 诚实下调为 `PARTIAL`，现行基线见 `EV-17`：**`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**；精确 3 项 `NOT_STARTED`：`CreateSession`, `TransitionSession`, `CloseEnvelope`）。
  - **CI 覆盖补齐**：将 `tests/integration/approval-history-api.test.ts`（**5/5 PASS**）接入 [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) 的 `pg-integration (core-governance-and-batch5)` 分片（19 → **20 文件**），实现全仓 **60/60** 集成测试文件 CI 100% 覆盖（全仓共 `102` `.test.ts` + `3` `.spec.ts` = `105` 自动化测试文件）。
- **2) Track B — `0011` RLS 暂存迁移加固与一次性 PG16 全链路演练（严格遵守 Founder §6）**：
  - 仅在 `docs/migrations/0011_rls_candidate/` 暂存加固（零触碰 `opc_dev` 与活跃 `migrations/0000..0010`）：修正 `F-006` 为属主级 `ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;` 及回滚脚本对称恢复；收紧 §8 角色门禁校验 `rolinherit = false` 且严格匹配 `2` 基础角色；重申精确 GUC 名 `app.company_id`。
  - 刷新 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md)（纳入 `HEAD ce8aee2` 实查 **`103` `pool.query`/`queryable.query` + `35` `withTransaction` + `1` 原始 `pool.connect()` 调用点 `packages/evolution/src/evolution-pipeline.ts:3883-3963` `verifyPromotedToolHeadBeforeSandboxRun`**、`hydratePromotedToolsFromDb` `runtimePool` 分离、多租户公平调度按公司分扇出与 `#recoverExpiredSetupClaims` 权衡、持久 DR 恢复 `opc_recovery → opc_migrator` 交接与 §6.3 Step 3 非特权前属主复权）。
  - 隔离 PG16 实测：`tests/integration/batch5-rls-migration-readiness.test.ts`（专属一次性 PG16 容器 **8/8 PASS**）+ `tests/integration/m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 **1/1 PASS**）= **9/9 PASS**（含 `0011` 的 `opc_recovery` DR 演练、持久 `restoreFromBackupBundle` + §3.2-E 交接、§6.3 Step 3 前属主复权与 `F-006` 探针）；`pnpm test:migrations` **11/11 PASS**。
- **3) Track C — GitHub Branch Protection 实时核验与可执行脚本（`2026-12-09T10:16:59Z`）**：
  - 更新 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)：经 `2026-12-09T10:16:59Z` 实时 REST API + 认证 `github` MCP 核验，远端全部 4 条分支（`main`、`fix/core-reliability-remediation`、`feat/v4-realignment-stage0-m0`、`feat/magpie-codex-models`）均为 **`protected: false`**、**`rulesets: []`**、且 **4/4 `/rules/branches/{branch}` 全部返回 `200 []`**（唯一协作者 `zcking2026-cpu` `role_name: "admin"` 经认证 `github` MCP `list_repository_collaborators` 核实；公网 `GET /repos/zcking2026-cpu/opc-os` 返回 `owner.login: "zcking2026-cpu"`，未认证 REST `GET /collaborators` 与 `/branches/main/protection` 均返回 `401`），状态诚实标注 **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**；提供可执行 Option A（Repository Rulesets，`integration_id: 15368`，`bypass_actors: []`，Mode 1 单人防死锁 vs Mode 2 双人+`CODEOWNERS`）与 Option B 脚本、管理员权限治理及 §7 模式化双分支自动校验脚本（强制 `mode1|mode2` 参数与 `RULESET_ID` 绑定）。
- **4) Track D — 新建 `M0_CLOSURE_REVIEW.md` 与治理文档同步**：
  - 新建 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md)，完成 31 项 `PK00`–`PK03` 逐项审计（`1 VERIFIED / 27 PARTIAL / 3 BLOCKED / 0 NOT_STARTED`）、M0 硬门禁矩阵与 Batch 5.4 §8 强制 7 项结论，明确总裁定为 **`M0 NOT CLOSED / DO NOT ENTER M1`**；同步刷新 8 份既有治理文档（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全部 **`0/51`** 决策项维持 `0%` 签批并新增 §9 决策矩阵、[RELEASE_READINESS.md](./RELEASE_READINESS.md)、本证据台账、[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 及 Track D2 配套 4 份治理文档；叠加 Track B 的 [RLS_MIGRATION_READINESS_REPORT.md](./RLS_MIGRATION_READINESS_REPORT.md) 与 Track C 的 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)；`AGENT_CAPABILITY_UTILIZATION_AUDIT.md` 及其架构镜像作为 Post-Batch-4 参考基线保留未修改）。
- **5) Batch 5.4 本地全分片提交前回归实测（全部 PASS）**：
  - `pnpm typecheck` + `pnpm typecheck:console`：**PASS**；
  - `pnpm verify:console`：**4/4 文件、35/35 测试 PASS**（产物 `index-BCo-rusc.js`）；
  - `pnpm test:unit`：**35/35 文件、474/474 测试 PASS**；
  - `pnpm test:migrations`：**11/11 迁移幂等 PASS**（129 表 / 499 FK，`founder_sec6_guard: 0`，0 泄漏库），并实时核验 `opc_dev` `pg_tables` `rowsecurity=true` 为 **`0/129`**（零改动）；
  - `pg-integration (core-governance-and-batch5)` 全 20 文件分片：**20/20 文件、187/187 测试 PASS**（含 `approval-history-api.test.ts` 5/5、`batch5-api-auth-matrix.test.ts` 12/12、`batch5-rls-migration-readiness.test.ts` 8/8、`m0-rls-isolation-prototype.test.ts` 1/1）；
  - `pg-integration (m1-to-m7-suites)` 全 39 文件分片：**39/39 文件、189/189 测试 PASS**（38/39 整分片通过 + `TRANSITION_TASK_BODY_SCHEMA` 保持默认 strip 后复测 `m1-server-and-cli.test.ts` 5/5 & `batch5-api-auth-matrix.test.ts` 12/12 均 PASS）；
  - `pnpm test:e2e`：**7/7 文件、23/23 测试 PASS**；
  - `pnpm test:browser`（`ui-e2e`）：**20/20 测试 PASS**；
  - 治理文档一致性与链接自动校验：13 份文档 / **152 条相对链接 `0` 失效**、0 遗留命名错误、0 过时计数/断言残留、`FOUNDER_DECISIONS.md` §§1–7 决策项 **`0/51` 勾选**（`0` 项批准；另含 §9 摘要表内联状态标记 `13` 处与引言说明 `1` 处，均单列计数不计入决策分母），且 `.github/BRANCH_PROTECTION.md` 全部嵌入式 JSON 与 Bash 代码块通过 JSON 解析与 `bash -n` 语法验证。
- **6) Batch 5.4 远端 GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)（9/9 Checks GREEN，`.github/workflows/ai-ux-live.yml` 零自动触发）**：
  - 提交 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` 由 GitHub Actions（`app_id: 15368`）在干净 `ubuntu-latest` Runner（`2026-12-09T11:16:26Z–11:25:33Z`）实测 **9/9 Checks 全部 `completed/success`**（零跳过、零 `--passWithNoTests`）：
    1. `ui-e2e`（Job ID `148253594714`, `217s`）— `completed/success`
    2. `e2e`（Job ID `148253595053`, `112s`）— `completed/success`
    3. `console`（Job ID `148253595120`, `29s`）— `completed/success`
    4. `unit`（Job ID `148253595134`, `27s`）— `completed/success`
    5. `pg-integration (m1-to-m7-suites)`（Job ID `148253595147`, `543s`, **39 文件 / 189 测试**）— `completed/success`
    6. `typecheck`（Job ID `148253595212`, `46s`）— `completed/success`
    7. `migrations`（Job ID `148253595262`, `38s`）— `completed/success`
    8. `docker-sandbox`（Job ID `148253595360`, `29s`）— `completed/success`
    9. `pg-integration (core-governance-and-batch5)`（Job ID `148253595423`, `473s`, **20 文件 / 187 测试**）— `completed/success`
  - 核实 [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 保持 **零自动触发**（默认 CI 外部活体模型花费 \$0）。

### EV-17：Batch 5.4.1 — Governance Evidence Synchronization, `CommandBus` `DENY` Audit Hardening (Tests A–H), API Auth/Redaction Closure, Staged `0011` `pg_temp` / Owner Guard Fix & CrossVerify `aud_2bdda2c65c345707`（本地预推验收）
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(Batch 5.4.1 提交前本地全套验证与独立交叉审查记录；本批次最终以提交 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` 推送远端并获 GitHub Actions Run `#48348169151` 9/9 全绿验证，详见 **`EV-18`**)*
- **Snapshot**: Commit `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`（`chore(governance): Batch 5.4.1 evidence sync, DENY audit/redaction/RLS hardening & M0 final reassessment`，`39` files changed，`+16,370/-1,334`，基于 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`；`opc_dev`、活跃 `migrations/0000..0010`、`fix/core-reliability-remediation`、`main` 全程零改动）
- **1) Stage 2 — `.github/BRANCH_PROTECTION.md` 加固与实时远端复核（`2026-12-09T11:33:23Z`）**：
  - 经 `git ls-remote` 与已认证 `github` MCP（`list_branches` / `list_repository_collaborators`）复核全部 4 条远端分支（`main` `32154624`、`fix/core-reliability-remediation` `5b2df12f`、`feat/v4-realignment-stage0-m0` `d0cd59c9`、`feat/magpie-codex-models` `70fb634e`）仍全部为 **`protected: false`**、`/rulesets` 为 `200 []`、`/rules/branches/{branch}` 4/4 为 `200 []`，唯一管理员仍为 `zcking2026-cpu`（`id: 344129867`, `role_name: "admin"`），远端分支保护严格维持 **`NOT_ACTIVE / BLOCKED ON ADMIN EXECUTION`**。
  - 在 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 补齐强制 3 步激活前落地顺序（因 `.github/workflows/ci.yml` 尚未存在于 `main` 与 `fix/core-reliability-remediation`），并在 §7.1 / §7.2 校验脚本加固 **`S2-CD F-002`**（`.github/CODEOWNERS` last-match-wins 覆盖劫持与合法协作者评审资格审计）及 **`S2-CD F-008`**（`1 <= required_approving_review_count < ELIGIBLE_COUNT` 防死锁守卫 + 全规则集有效 PR 策略审计）；全部 **`6/6` 嵌入式 JSON** 与 **`7/7` Bash 代码块 `bash -n`** 验证 PASS（详见 [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)）。
- **2) Stage 3 — `CommandBus` `DENY` 审计安全加固（Tests A–H + CrossVerify Round-2 `F-001`/`F-002` 收口，详见 [DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md)）**：
  - 加固 [`packages/kernel/src/bus.ts`](../../packages/kernel/src/bus.ts)（`DeniedAuditPersistenceError`、`RECORDED_DENIED_AUDIT_ERRORS`、`ERROR_ORIGIN_CONTEXT`、`EXTERNAL_DENIED_AUDIT_ALS`、`ACTIVE_COMMAND_CAPTURE_ALS`、`hasExplicitlyStagedTxDenial`、`wasDeniedAuditRecorded`、`executeWithDeniedAudit`、`#persistDeniedAuditOrFailClosed`、`#resolveAndRecordPostRollbackDeniedAudit`、`preflightAuthorizeAndCheckReceipt`、`execute`、`recordDeniedAudit`）及 3 处业务调用方（`packages/operations/src/proactive-and-attention.ts`、`packages/kernel/src/services/quota-queue.ts`、`apps/server/src/mcp-routes.ts`），全面闭环 **`A-1`、`B-1..B-4`、`C-1..C-3`、`D-1..D-3`、`E-1..E-3`**、首轮 `F-001`（命令自有槽位保留 + 确定性屏障同步）/`F-002`（按传播链作用域原始值去重，Test F），以及 **CrossVerify Round-2 `F-001`（`ACTIVE_COMMAND_CAPTURE_ALS` 隔离共享同一 `executeWithDeniedAudit` 的同主体并发 `Promise.all` 重叠命令，Test G）** 与 **CrossVerify Round-2 `F-002`（内层捕获嵌套原始值拒绝后 `hasExplicitlyStagedTxDenial` 优先落账外层显式暂存拒绝，同时保持未变嵌套重抛去重为 1 条，Test H）**。
  - 新增双层自动化安全验证套件并全通：[`packages/kernel/test/bus-denied-audit.test.ts`](../../packages/kernel/test/bus-denied-audit.test.ts)（**8/8 PASS**，Tests A–H）与 [`tests/integration/batch5-deny-audit-security.test.ts`](../../tests/integration/batch5-deny-audit-security.test.ts)（**8/8 PASS**，真实 PG16 + Fastify HTTP Tests A–H），且已将后者接入 [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) shard 1 `core-governance-and-batch5`（分片 `20 → 21` 文件，实现全仓 **`61/61`** 集成文件 100% CI 接入；自动化测试/浏览器规范由 **`105` 增至 `108`** = `105` `.test.ts` [`31` `packages/*/test` + `6` `tests/unit` + `61` `tests/integration` + `7` `tests/e2e`] + `3` `.spec.ts`）。
- **3) Stage 4 — API 授权、跨租户存在性 Oracle、媒体票据撤销、多值与引号感知敏感头脱敏（Round-2 `F-003`）及 `#1 CreateTask` 诚实下调闭环**：
  - 加固 [`packages/shared/src/redaction.ts`](../../packages/shared/src/redaction.ts)（覆盖裸 `token`、复合 `*Token/*Secret`、`x-api-key`、`set-cookie`、`jwt`、`privateKeyPem`、`Authorization: Basic/Bearer/...`、冒号内联凭据、独立 JWT、完整/截断 PEM 私钥、供应商前缀令牌、多值 `Authorization`/`Cookie`/`Set-Cookie` 整值脱敏，**并经 CrossVerify Round-2 `F-003` 补齐引号/转义状态跟踪，确保 `Digest`/`Proxy-Authorization`/`Cookie` 引号参数值内含 `]` 或 `}` 时绝不提前截断脱敏**，同时精准保留 `totalTokens`/`promptTokens`/`tokenBudget` 等运维计数字段、`credentialRef`、`paramsHash` 与 UUID），新增 [`packages/shared/test/redaction.test.ts`](../../packages/shared/test/redaction.test.ts)（**5/5 PASS**），并在 [`packages/kernel/src/services/events.ts`](../../packages/kernel/src/services/events.ts) `readEvents` 应用 `sanitizeEventPayloadForPublicView`。
  - 清理 [`packages/kernel/src/services/actions.ts`](../../packages/kernel/src/services/actions.ts)（`listPendingApprovals`）、[`packages/kernel/src/services/waits.ts`](../../packages/kernel/src/services/waits.ts)（`registerWaitInsideTx`）、[`packages/org/src/lca-router.ts`](../../packages/org/src/lca-router.ts)、[`apps/server/src/founder-desk-routes.ts`](../../apps/server/src/founder-desk-routes.ts) 与 [`apps/server/src/founder-threads-routes.ts`](../../apps/server/src/founder-threads-routes.ts) 的跨租户裸 `WHERE id = $1` 存在性 Oracle 查表；补齐 `NormalizeFounderProposalAuth` 与任务重规划前置人工/权限守卫、媒体流票据签发与核销时的源 `opc.api_token.id` 实时吊销/过期校验（**并经 CrossVerify Round-2 `F-005` 补齐双 Token + 停用公司媒体流票据回归验证**），以及 `registerProviderAccount` SQLSTATE `23505 → 409 CONFLICT_CAS` 映射。
  - **诚实矩阵再评（CrossVerify Round-2 `F-004`）：** 因已证实 `#1 CreateTask` 存在受不可变 [`migrations/0001_m1_kernel.sql`](../../migrations/0001_m1_kernel.sql) 约束的跨租户全局主键 `409 CONFLICT_CAS` 残余（[`packages/kernel/src/services/tasks.ts:1712,1725`](../../packages/kernel/src/services/tasks.ts#L1712-L1725)），在 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)、[API_AUTHORIZATION_REASSESSMENT.md](./API_AUTHORIZATION_REASSESSMENT.md) 与全套治理文档中将 **`CreateTask` (`#1`)** 从 `VERIFIED` 诚实下调为 **`PARTIAL`**，现行 44-API 总表为 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（精确 13 项 `VERIFIED`：`TransitionTask`, `ApproveAction`, `ReconcileAction`, `VerifyStep`, `StopCompany`, `ProposeBlueprint`, `TransitionBlueprint`, `CompileManifest`, `TransitionManifest`, `TransitionIdentity`, `ProposeMemory`, `RecordCapabilityEvaluation`, `ReadEvents`）。
  - 本地实测：`tests/integration/batch5-api-auth-matrix.test.ts` **12/12 PASS**（Section 9 含 Round-2 `F-003` 直接调用 Kernel `readEvents()` 验证 Digest `]`/`}` 脱敏回归）。
- **4) Stage 5 — 暂存 `0011` RLS 候选迁移 `pg_temp` / `pg_default_acl` / 原子单 `DO` 回滚 / 前向属主与 `NOBYPASSRLS` 门禁加固（零触碰 `opc_dev` 与 `migrations/`）**：
  - 仅在 `docs/migrations/0011_rls_candidate/` 暂存目录实施加固：`GAP-RLS-01`（全部 12 个辅助函数改为 `SET search_path = pg_catalog, pg_temp` + 全限定 `pg_catalog.*`/`opc.*` + §8 门禁 + `REVOKE TEMP`，彻底阻断 `pg_temp` 阴影提权）、`GAP-RLS-07b`（`opc.resolve_bearer_token_rls` 纵深增加 `agent_lifecycle = 'ACTIVE'` 过滤）、`GAP-RLS-02`（回滚脚本以单 `DO` 块原子执行并增加 `opc` Schema 属主前置守卫、§6 `pg_default_acl` 零残留 fail-closed 断言与 `relkind IN ('r', 'p')`）、`GAP-RLS-06`（实证 `opc_recovery` 对全部 11 个 `SECURITY DEFINER` 辅助函数报 `42501` 拒绝），以及 **Test 11 `F-002` 前向迁移属主与 `NOBYPASSRLS` 属主门禁**（拒绝非属主 DBA 针对 `opc_migrator` 所有 Schema 应用 `0011`，并在 Section 8 拒绝 `NOBYPASSRLS` Schema 属主）。
  - 隔离 PG16 实测：`tests/integration/batch5-rls-migration-readiness.test.ts`（专属一次性 Docker PG `16.16` 容器 `127.0.0.1:0` **11/11 PASS**，Tests 1–11）+ `tests/integration/m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 本地/CI PG16 隔离临时库 **1/1 PASS**，`finally` 清理临时角色，`opc_dev` 零触碰）= **12/12 PASS**；`pnpm test:migrations` **11/11 PASS**（`129` 表 / `499/499` FK，`founder_sec6_guard: 0`，`0` 泄漏库）；本地 `opc_dev` 只读复核维持 **`0/129` 表开 RLS**，`migrations/` 零修改；同步纠偏 RLS 原始调用点台账至 Batch 5.4.1 现行工作区（`105` 处直连 `*.query` = `d0cd59c` 历史基线 `103` 处 + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；其中 `apps/server/src/background-runtime.ts` 实查 **`67`** 处查询含 4 处多行 `.catch` 吞错位点 `:5193/:6014/:8819[写]/:9786`，以及 `packages/evolution/src/evolution-pipeline.ts:3866-3946` 原始 `pool.connect()`，详见 [RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md)）。
- **5) Batch 5.4.1 本地提交前逐套件新鲜实跑总表（`2026-12-09`，最终工作区权威唯一数字，对应 Round-2 `F-009` 全量同步）**：

| # | 执行命令 / 套件路径 | 环境 / 范围 | 实测结果（`2026-12-09` 本地） | 关键覆盖与说明 |
|---:|---|---|---|---|
| 1 | `pnpm typecheck` | 本地 Windows x64 (`tsc -b && tsc -p tsconfig.test.json --noEmit`) | **EXIT 0** | 全仓 8 包 + 3 应用 + 全量测试类型检查零错误 |
| 2 | `pnpm verify:console` | `@opc/console` 生产构建与契约套件 | **4/4 文件，35/35 PASS** | 产物 `index-BCo-rusc.js`，M1–M7 契约标签完整保留 |
| 3 | `pnpm test:unit` | 全仓单元测试（`31` `packages/*/test` + `6` `tests/unit`） | **37/37 文件，487/487 PASS** | 全仓 `passWithNoTests: false`，含下方 #4 与 #5 套件 |
| 4 | `packages/kernel/test/bus-denied-audit.test.ts` *(含于 `test:unit`)* | Vitest 单元测试 | **8/8 PASS** | Tests A–H（含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` 同主体并发 `Promise.all` 隔离 Test G & `F-002` `hasExplicitlyStagedTxDenial` 优先权 Test H） |
| 5 | `packages/shared/test/redaction.test.ts` *(含于 `test:unit`)* | Vitest 单元测试 | **5/5 PASS** | 覆盖裸/复合密文键、多值头脱敏及 Round-2 `F-003` 引号/转义感知 `Digest`/`Proxy-Authorization`/`Cookie` `]`/`}` 防截断脱敏 |
| 6 | `pnpm test:migrations` | 临时 PG16 干净库 + 幂等重放 + 守卫校验 | **11/11 PASS** | `129` `opc.*` 表、`499/499` FK、`founder_sec6_guard: 0`、`0` 泄漏库；`opc_dev` 零触碰仍 **`0/129` RLS** |
| 7 | `tests/integration/batch5-deny-audit-security.test.ts` | 真实 PG16 + Fastify HTTP | **8/8 PASS** | Tests A–H（对应单测全集）；已接入 CI shard 1 `core-governance-and-batch5`（`21` 文件 / **`61/61`** 集成入网） |
| 8 | `tests/integration/batch5-api-auth-matrix.test.ts` | 真实 PG16 + Fastify HTTP | **12/12 PASS** | 44-API 矩阵 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**；`#1 CreateTask` 诚实 `PARTIAL`；Section 9 含 Round-2 `F-003` 内核 `readEvents()` Digest `]`/`}` 回归 |
| 9 | `tests/integration/batch5-rls-migration-readiness.test.ts` | 测试专属一次性 Docker PG `16.16` 容器（`127.0.0.1:0`） | **11/11 PASS** | 129 表双租户 RLS、DR/交接、`GAP-RLS-01/02/06/07b`、原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁 |
| 10 | `tests/integration/m0-rls-isolation-prototype.test.ts` | `withIsolatedTestDb` 隔离临时库（配置 PG16 集群） | **1/1 PASS** | 与 #9 合计隔离 RLS 验证 **`11/11 + 1/1 = 12/12 PASS`**，`finally` 清理临时角色，`opc_dev` 零触碰 |
| 11 | `.github/BRANCH_PROTECTION.md` 语法校验 | 嵌入式 JSON + Bash 块静态验证 | **6/6 JSON + 7/7 `bash -n` PASS** | `2026-12-09T11:33:23Z` 实时核验远端 4/4 分支仍 `protected: false` |

  - **全仓自动化测试/规范文件规模：** 共 **`108`** 份（`105` `.test.ts` [`31` `packages/*/test` + `6` `tests/unit` + `61` `tests/integration` + `7` `tests/e2e`] + `3` `.spec.ts`；`61/61` 集成文件全入 CI）。
  - **CrossVerify 独立交叉审查与人类签收（`aud_2bdda2c65c345707`）：** 提交 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` 前，CrossVerify `aud_2bdda2c65c345707` 全部追踪缺陷 **`F-001`..`F-005`** 均已完成修复复验（`FIXED`）并获人类签收；唯一延期残余边界项 **`F-006`** 位于 [`packages/shared/src/redaction.ts:165,914`](../../packages/shared/src/redaction.ts#L165)（显式登记保留，未静默吞除）。
  - **治理文档同步：** 完成 Batch 5.4.1 全部 **8 份新建交付报告**（[CURRENT_BASELINE.md](./CURRENT_BASELINE.md)、[DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md)、[API_AUTHORIZATION_REASSESSMENT.md](./API_AUTHORIZATION_REASSESSMENT.md)、[RLS_FINAL_PREPARATION_REVIEW.md](./RLS_FINAL_PREPARATION_REVIEW.md)、[BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)、[FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)、[M0_FINAL_READINESS_REPORT.md](./M0_FINAL_READINESS_REPORT.md)、[M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md)）与全部 **11 份既有治理文档**同步（统一 6 字段版本一致性声明、统一单一 M0→M1 准入范围、无环 Wave 1–3 依赖图、统一 `SEM-DEP-01..09` 签批权威规则、44-API `13/28/0/3` 与本表 `EV-17` 权威测试计数全量对齐，0/51 Founder 勾选不变）。
  - **提交与远端 CI 接续：** Batch 5.4.1 随后以 `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` 提交并推送至远端，实跑取得 GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) **9/9 Checks `completed/success`**，完整实录见下方 **`EV-18`**。

### EV-18：Batch 5.4.1 远端 GitHub Actions CI 全绿验收（Run `#48348169151`，9/9 PASS）与 Batch 5.4.2 实时分支保护核验及治理基线同步
- **Tier**: `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` *(GitHub Actions 干净 `ubuntu-latest` CI Runner 远端实测 + 实时 GitHub API / MCP 分支保护核验 — 仍属隔离 PG16/Docker 自动化验证，绝非 `REAL_PRODUCTION_BUSINESS`)*
- **Snapshot**: Commit `0c34c9f24d3040eedb5ddb1f25dbe84e18424519` on `feat/v4-realignment-stage0-m0`（`chore(governance): Batch 5.4.1 evidence sync, DENY audit/redaction/RLS hardening & M0 final reassessment`，39 files changed，`+16,370/-1,334`；Batch 5.4.2 在 `0c34c9f` 之上仅执行纯治理文档同步，零修改代码、测试、迁移文件或 `opc_dev`）
- **1) 远端 GitHub Actions Run [`#48348169151`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48348169151) 逐 Job 实录（`run_number: 8`, `event: push`, `path: .github/workflows/ci.yml`, `app_id: 15368`）**：
  - **实测 UTC 墙钟窗口：** `2026-12-09T16:22:22Z` → `2026-12-09T16:30:19Z`（总耗时 **`7m 57s / 477s`**），**9/9 Checks 全部 `completed/success`**（零跳过、零 `--passWithNoTests`）。
  - **活体费用护栏核验：** `workflow_runs_for_sha = 1` run only，确认 [`.github/workflows/ai-ux-live.yml`](../../.github/workflows/ai-ux-live.yml) 保持 **零自动触发**（默认 Push/PR CI 外部活体模型费用为 `$0`）。

| # | Check Context（精确必检名） | Job ID | UTC 起止窗口（`2026-12-09`） | 耗时 | 实测结论 | 关键覆盖与数量 |
|---:|---|---|---|---:|---|---|
| 1 | `console` | `#148460975854` | `16:22:25Z–16:22:47Z` | `22s` | **`completed/success`** | `@opc/console` 生产构建与契约校验（`4/4` 文件 / `35/35` 测试，`index-BCo-rusc.js`） |
| 2 | `migrations` | `#148460975841` | `16:22:25Z–16:22:52Z` | `27s` | **`completed/success`** | 临时 PG16 干净迁移（`0000`–`0010`）、幂等重放、129 表 / 499 FK、`founder_sec6_guard: 0` |
| 3 | `docker-sandbox` | `#148460976017` | `16:22:25Z–16:22:53Z` | `28s` | **`completed/success`** | 真实 Docker 沙盒安全隔离与编码运行时测试（含 `sandbox-security.test.ts`） |
| 4 | `unit` | `#148460975789` | `16:22:25Z–16:22:54Z` | `29s` | **`completed/success`** | **`37/37` 文件、`487/487` 测试**（含 `bus-denied-audit.test.ts` **8/8** & `redaction.test.ts` **5/5**） |
| 5 | `typecheck` | `#148460975923` | `16:22:25Z–16:23:18Z` | `53s` | **`completed/success`** | 全仓 TypeScript + `@opc/console` 类型检查 |
| 6 | `e2e` | `#148460975802` | `16:22:25Z–16:24:22Z` | `117s` (`1m 57s`) | **`completed/success`** | Phase 1–7 端到端验收套件（`7` 文件 / `23` 用例，PG16 + Docker） |
| 7 | `pg-integration (m1-to-m7-suites)` | `#148460975765` | `16:22:25Z–16:26:53Z` | `268s` (`4m 28s`) | **`completed/success`** | **`39` 文件**全量 M1–M7 PG16 集成套件（含 `m1-budget-and-quota` 9/9） |
| 8 | `ui-e2e` | `#148460974944` | `16:22:25Z–16:26:54Z` | `269s` (`4m 29s`) | **`completed/success`** | Playwright Chromium + `@playwright/mcp` 浏览器 E2E、4 视口响应式、WCAG 2.1 AA（**`20/20`**） |
| 9 | `pg-integration (core-governance-and-batch5)` | `#148460975824` | `16:22:25Z–16:30:19Z` | `474s` (`7m 54s`) | **`completed/success`** | **`21` 文件**核心治理与 Batch 1–5.4.1 PG16 集成套件（含新入网 `batch5-deny-audit-security.test.ts` **8/8**；全仓 **`61/61`** 集成文件 100% 入网 CI） |

- **2) 实时远端分支保护与 Rulesets 全量 6 端点快照核验（最新 `2026-12-09T17:31:23Z` UTC — 实测 `2026-12-09T17:31:23.061Z`，经 `batch542-verify-remote.mts`，`rate_remaining: 40`）**：
  - **全部 6 个 GitHub REST API 端点实时观测响应（HTTP 状态码 + 响应体 + 实际 UTC 时间戳）：**
    1. `GET /repos/zcking2026-cpu/opc-os/branches?per_page=50` → **`HTTP 200`**（4 条远端分支全为 **`protected: false`**）：
       - `feat/magpie-codex-models`：SHA `70fb634e8e4b594daa106370cbae84fce39f54c3`，**`protected: false`**；
       - `feat/v4-realignment-stage0-m0`：SHA `0c34c9f24d3040eedb5ddb1f25dbe84e18424519`，**`protected: false`**；
       - `fix/core-reliability-remediation`：SHA `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`，**`protected: false`**；
       - `main`：SHA `32154624cd5dbcd2e46e16e4e9cda9b42fab571c`，**`protected: false`**。
    2. `GET /repos/zcking2026-cpu/opc-os/rulesets` → **`HTTP 200 []`**（`0` rulesets）。
    3. `GET /repos/zcking2026-cpu/opc-os/rules/branches/main` → **`HTTP 200 []`**。
    4. `GET /repos/zcking2026-cpu/opc-os/rules/branches/fix%2Fcore-reliability-remediation` → **`HTTP 200 []`**。
    5. `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fv4-realignment-stage0-m0` → **`HTTP 200 []`**。
    6. `GET /repos/zcking2026-cpu/opc-os/rules/branches/feat%2Fmagpie-codex-models` → **`HTTP 200 []`**。
  - **结论：** 6/6 端点全部实证无任何分支保护或生效 Ruleset → 远端分支保护诚实状态严格维持 **`NOT_ACTIVE`**。
  - **保留历史前序快照（Dated Prior Snapshots）：**
    - **`2026-12-09T16:51:51Z` UTC（Batch 5.4.2 初始前序快照）：** `branches?per_page=50`（同上 4/4 分支 SHA、`protected: false`）、`rulesets`（`HTTP 200 []`）及前 3 条分支有效规则端点（`rules/branches/main`、`rules/branches/fix%2Fcore-reliability-remediation`、`rules/branches/feat%2Fv4-realignment-stage0-m0` 均为 `HTTP 200 []`；当时未单独采集 `rules/branches/feat%2Fmagpie-codex-models`，已由上方 `2026-12-09T17:31:23Z` 6 端点全量实查补齐）。
    - **`2026-12-09T11:33:23Z` UTC（Batch 5.4 `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` 历史前序快照）：** 4/4 远端分支 `protected: false`、`rulesets` `HTTP 200 []`、有效分支规则 `HTTP 200 []`，且经认证 `github` MCP `list_repository_collaborators` 证实唯一管理员为 `zcking2026-cpu`（`id: 344129867`, `role_name: "admin"`）。
- **3) 迁移不可变性、`opc_dev` 复核与 Batch 5.4.2 纯文档同步边界**：
  - `git diff d0cd59c..0c34c9f -- migrations` 为空（`migrations/0000..0010` 全程零修改；`0011` 严格停留在 `docs/migrations/0011_rls_candidate/` 暂存态）；
  - 本地 `opc_dev` 最近只读复核（`2026-12-09T16:13Z`）确认 **`0/129`** 表启用 RLS；静态盘点维持 `105` 处直连非 `client` `*.query(...)` 调用点（其中 `background-runtime.ts` `67` 处）；
  - 不变计数 100% 维持不变：M0 31 项 `PK00`–`PK03`（`1 VERIFIED [REV-004] / 27 PARTIAL / 3 BLOCKED [AUD-01, AUD-02, FD-04] / 0 NOT_STARTED`）、全量 301 项追溯矩阵（`36/216/7/10/32/0 = 301`）、44-API 矩阵（`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`）、Founder 签批率 **`0%`（`0/51`）**、**`M0 NOT_CLOSED / DO NOT ENTER M1`**、**`NOT PRODUCTION-READY`**、**`REAL_PRODUCTION_BUSINESS = 0`**；
  - Batch 5.4.2 同步全部既有治理文档并新增 3 份 Founder 决策与缺口收敛配套文档（[GOVERNANCE_SYNCHRONIZATION_REPORT.md](./GOVERNANCE_SYNCHRONIZATION_REPORT.md)、[API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)、[RLS_FOUNDER_DECISION_PACKAGE.md](./RLS_FOUNDER_DECISION_PACKAGE.md)），零改动任何生产代码、测试或迁移文件。

---

## 3. 待建强制证据清单（Mandatory Pending Ledgers per `IMPLEMENTATION_EVIDENCE_TEMPLATE.md`）

1. **v4.0 44 入口 `API-01..04` 逐入口服务端权限核验表**：当前状态已由 `not_executed` 推进至 **`PARTIAL`（`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED = 44/44`；Batch 5.4.1 诚实将存在跨租户全局主键 `409` 残余的 `#1 CreateTask` 下调为 `PARTIAL`）**，详见 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md)、[API_AUTHORIZATION_REASSESSMENT.md](./API_AUTHORIZATION_REASSESSMENT.md)、[API_AUTHORIZATION_GAP_PLAN.md](./API_AUTHORIZATION_GAP_PLAN.md)、[DENY_AUDIT_SECURITY_REVIEW.md](./DENY_AUDIT_SECURITY_REVIEW.md) 与已在远端 CI Run `#48348169151` 全绿通过的 `tests/integration/batch5-api-auth-matrix.test.ts`（**12/12 PASS**）/ `tests/integration/batch5-deny-audit-security.test.ts`（**8/8 PASS**，Tests A–H，详见 `EV-17`/`EV-18`）。进入 M1 正式验收前仍须待 `ADR-0044` 与 Founder §6 签批后收敛剩余 28 项 `PARTIAL`、明确 3 个未建入口（**`CreateSession`**、**`TransitionSession`**、**`CloseEnvelope`**）的实施范围、在实库非特权角色 + 强制 RLS 下复验并完成独立审阅人签字（完整 M0 关门阻碍清单见 [M0_CLOSURE_REVIEW.md](./M0_CLOSURE_REVIEW.md) 与 [CURRENT_BASELINE.md](./CURRENT_BASELINE.md)）。
2. **故障/并发调试归档（v3.2 要求）**：后续 `FT-01`–`FT-20` 正式阶段签收运行必须留存 `case_id`、随机种子/并发交错计划、初末状态与外部调用计数、首个分歧点、原始日志摘要及独立审查记录。
3. **远端仓库保护激活与真实商业/生产证据（`REAL_PRODUCTION_BUSINESS`）**：远端 GitHub Branch Protection 在最新 `2026-12-09T17:31:23Z`（前序历史快照 `2026-12-09T16:51:51Z` / `2026-12-09T11:33:23Z`）6 端点全量实查仍为 **`NOT_ACTIVE`**（4/4 分支 `protected: false`、`/rulesets` `HTTP 200 []`、全部 4/4 URL 编码有效规则端点含 `/rules/branches/feat%2Fmagpie-codex-models` 均为 `HTTP 200 []`，待管理员 `zcking2026-cpu` 按 [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md) 与 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) §2.2 三步顺序执行 §4/§5 + §7 并回填验收证据）；**`REAL_PRODUCTION_BUSINESS` 仍为 `0`**，须在 M4/Prod 门禁前补齐授权数据版权证据（`Q-15`）、真实外部 `actionAdapter` 与计费对账、跨机 DR 与单调外部 `recovery_epoch` 锚实测、强沙盒威胁模型验收（`Q-07`）与第三方安全审计报告。
