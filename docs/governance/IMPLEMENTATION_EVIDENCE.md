# OPC OS 实施与探针证据台账（Implementation Evidence Ledger — Stage 0）

> **权威性与证据分级声明（Honesty & Non-Authority Rule，遵循 `engineering/IMPLEMENTATION_EVIDENCE_TEMPLATE.md`）**
> 1. **`OPC-OS-v4.0.0-draft` 为 `draft/candidate` 基线**：本台账仅客观记录已执行的检查、探针与测试证据，**不**替代权威规范、已批准 ADR 或运行态 PostgreSQL 数据库权威，更**不**构成生产验收签批。
> 2. **严格禁止越级推定（Non-Equivalence Rules）**：
>    - `V0/V1_DESIGN_ONLY` 绝对**不能**替代 `V2–V5` 真实数据库、HTTP/MCP、沙盒、供应商、并发、安全或业务验证；
>    - `OFFLINE_REPLAY` 不等于 `V2–V5` 在线验证；
>    - `LOCAL_PG16_DOCKER`（本地 PG16/Docker 替身）不证明真实外部供应商计费、强隔离或商业经营；
>    - `DESIGN_READINESS_MATRIX.csv`（432 行 `UNVERIFIED`）与 `API_AUTHORIZATION_MATRIX.yaml` 均为设计目录，**不是**实际测试报告。
> 3. **6 级证据分类**：`V0/V1_DESIGN_ONLY` ｜ `STATIC` ｜ `UNIT_MOCK` ｜ `LOCAL_PG16_DOCKER` ｜ `LIVE_PROVIDER_PROBE` ｜ `REAL_PRODUCTION_BUSINESS`（当前 `REAL_PRODUCTION_BUSINESS = 0`）。

---

## 1. 主证据索引总表（Master Evidence Summary）

| Evidence ID | Tier | Commit / Snapshot | Environment | Command / Probe | Expected | Observed Actual | Known Limitations |
|---|---|---|---|---|---|---|---|
| **`EV-01`** | `V0/V1_DESIGN_ONLY` | `OPC-OS-v4.0.0-draft` (494 files; v3.9 archive SHA-256 `28008385...12`) | Windows x64, Python `3.11.9` (`PYTHONUTF8=1`) | `PYTHONUTF8=1` 执行设计包 `preflight` 校验 + 3 组 `unittest`（`engineering/tests`, `agent-specification/tests`, `foundation/tests`） | 493 项清单哈希一致、活动文档相对链接无断链、V0/V1 参考单测全部通过 | **PASS（仅 V0/V1）**：`preflight` 493 哈希 PASS（245 活动 MD / 2,349 相对链接）；`engineering/tests` **291 OK** + `agent-specification/tests` **6 OK** + `foundation/tests` **6 OK** = **303/303 OK** | 仅内存参考模型与静态一致性；**0 项 V2–V5**；432 行矩阵全 `UNVERIFIED`；44 入口 `API-01..04` 实测 `not_executed`；Windows 未设 `PYTHONUTF8=1` 时 `preflight.py`/`readiness.py` 触发 CP936/GBK `UnicodeDecodeError`。 |
| **`EV-02`** | `LOCAL_PG16_DOCKER` | `5b2df12`（只读快照 `2026-12-03T19:52:00Z`） | Docker `opc-postgres` (`pgvector/pgvector:pg16`, `127.0.0.1:54329`, DB `opc_dev`, PG `16.16`) | `docker exec opc-postgres psql -U opc -d opc_dev` 只读探针（扩展、角色、迁移、表数、RLS、`pg_policies`、基线行数） | 数据库健康、扩展齐全、11 份迁移与仓库一致、如实盘点角色与 RLS 现状 | **PASS（发现安全缺口）**：PG `16.16`；`pgcrypto 1.3`/`plpgsql 1.0`/`vector 0.8.7`；`public.opc_schema_migrations` 11/11 迁移已应用；**129** 张 `opc.*` 表；**0/129 表开 RLS（0 `pg_policies`）**；仅存 superuser `opc`（`rolsuper=t, rolbypassrls=t`）；行数 `companies=1, principals=6, tasks=7, runs=18, steps=17, audit_logs=649,011` | 非多租户强隔离配置（缺 `opc_app`/`opc_runtime` 非特权角色与 RLS）；`audit_logs` 已膨胀至 `649,011` 行；本探针仅读 `opc_dev`，未在独立空库执行 v4.0 13 份候选迁移。 |
| **`EV-03`** | `LIVE_PROVIDER_PROBE` | `5b2df12`（实时只读探针 `2026-12-03T19:52:00Z`） | 本机 Magpie OpenAI 兼容网关 `http://127.0.0.1:3425/v1`（key `magpie`），模型 `codex/gpt-6.2-sol` | `GET /v1/models` + 4 项单轮实时调用：(a) 基础补全、(b) `tools` 函数调用、(c) `json_object`、(d) `stream: true` + `include_usage: true` | 模型目录可达，4 项接口协议与用量回传全部正常 | **4/4 PASS**：`GET /v1/models` `HTTP 200` 返回 **`39` 模型**；`codex/gpt-6.2-sol` (a) `"OK"` (5424/5/5429)、(b) `tool_calls[0]=ping({"msg":"hi"})` (5459/35/5494)、(c) `{"ok":true}` (5426/12/5438)、(d) SSE 流 + `[DONE]` + usage (5423/6/5429) | 每次单行请求基线消耗 **`~5,423–5,459` `prompt_tokens`**（代理/上游上下文开销，`cached_tokens=5,248`）；非生产计费供应商；全仓 Vitest 自动化活体模型测试为 **0**；`model-probe.ts` 读 `OPC_OPENAI_*` 与服务端 `OPC_MODEL_*` 不一致。 |
| **`EV-04`** | `LOCAL_PG16_DOCKER` | `5b2df12`（`2026-12-03T19:52:00Z` 实探 + `2026-11-30T03:51:50Z` Phase 0 报告） | Windows x64, Docker `29.8.2`, 镜像 `python:3.11-alpine` / `opc-local/codex:0.172.0-linux-x64` / `opc-media-sandbox:local` / `node:22-alpine` | `docker version`/`images`/`ps -a` + `docker run --rm --entrypoint sh opc-local/codex:0.172.0-linux-x64` + 既有 `probe:phase0` 报告核验 + 宿主机 `PATH` 与仓库 grep | 核实沙盒隔离历史结果、本地镜像能力、宿主机 CLI 与代码引用真相 | **PASS（确认未接线）**：既有 `DockerSandboxRunner` **6/6 隔离项 PASS**（`4823ms`, `0` 孤儿容器）；`opc-local/codex:0.172.0-linux-x64` 内含 `/usr/local/bin/codex`（`codex-cli 0.172.0`）与 `Python 3.11.18`（无 `node`）；宿主机 `PATH` 缺 `codex`/`claude`/`uv`；全仓对 `opc-local/codex` **0 引用** | `CodingRuntimePort` 10 项生命周期全 `UNKNOWN`；默认 Docker 未证非信任代码强逃逸防护（`Q-07`）；`createSandboxScriptTool` 暴露 `'restricted'` 与 `DockerSandboxRunner` 硬拒绝矛盾；存在约 30+ 个历史已退出 `opc-local-*` 容器。 |
| **`EV-05`** | `STATIC` + `UNIT_MOCK` + `LOCAL_PG16_DOCKER` | `5b2df12`（`fix/core-reliability-remediation` @ `5b2df12`，同步 `origin` 0/0） | Windows x64, Node `v24.20.0`, pnpm `10.34.9`, Vitest, PG `16.16`, Docker `29.8.2`, 受控浏览器 `index-BY8l94EM.js` | 全仓 `.test.ts` 静态清单统计 + `5b2df12` 已记录验证套组（`verify:console`、`typecheck`、`test:unit`、`harness.test.ts`、13 集成/E2E 套件、Section 7 浏览器恢复矩阵） | 准确区分静态总库规模、最近基线实跑通过项与真实基础设施层级 | **清单**：90 文件 / 153 `describe` / **652** 用例（`30` 纯单测/Mock、`4` 仅 Docker、`43` 仅 PG16、`13` PG16+Docker、**`0` 活体模型**）。**`5b2df12` 实跑 PASS**：`verify:console` **34/34**（`index-BY8l94EM.js`）、`typecheck` **PASS**、`harness.test.ts` **27/27**（含于 `test:unit` 28 文件/334）、13 集成/E2E 套件 **67/67**（共 45 文件/435 用例 PASS）、Section 7 浏览器恢复 **11/11 PASS** | Stage 0 本次只读审计未重跑全部 90 文件（引用 `5b2df12` 既有实跑记录与静态盘点）；所有集成/E2E 使用 `MockModelProvider` 或 Mock `fetchFn`；`FT-01`–`FT-09` 无字面标签；无真实商业/多用户负载压测。 |

---

## 2. 分项详细证据记录（Detailed Evidence Entries）

### EV-01：`OPC-OS-v4.0.0-draft` 设计包 V0/V1 校验与单测
- **Tier**: `V0/V1_DESIGN_ONLY`
- **Snapshot**: `OPC-OS-v4.0.0-draft`（494 文件 = 493 项 `FILE_MANIFEST.json` 哈希条目 + 清单自身）
- **Environment**: Windows x64 (`win32 10.0.26200`), Python `3.11.9` (`C:\DevEnv\python\Python311\python.exe`)
- **Observed Results**:
  - 在 `PYTHONUTF8=1` 下：
    - `preflight` 完整性校验：493 项文件哈希全部匹配 PASS；245 份活动 Markdown 中 2,349 处相对链接存在性检查 PASS。
    - Python `unittest` 合计 **303 / 303 OK**：`engineering/tests` **291 OK**、`agent-specification/tests` **6 OK**、`foundation/tests` **6 OK**（较 v3.9 的 287 项新增 16 项负例；参见 `CONF-V4-01` 与 `README.md:66` 宣称 14 项的文档偏差）。
  - **Windows 编码缺陷复现记录**：在未设置 `PYTHONUTF8=1` 的默认 CP936/GBK 代码页下，`preflight.py` 与 `readiness.py` 因 `.read_text()` / `.open()` 未传 `encoding='utf-8'` 直接抛出 `UnicodeDecodeError`（登记为 `CONF-V4-08`）。
- **Limitations**: 仅证明设计包文档、Schema、CSV/YAML 交叉引用与内存参考算法自洽；**0 项**真实 PostgreSQL、HTTP、MCP、沙盒、模型供应商或商业验证；301 需求全部为 `未核验/未执行`。

### EV-02：本机真实 PostgreSQL 16.16（`opc_dev`）实探
- **Tier**: `LOCAL_PG16_DOCKER`
- **Commit / Timestamp**: `5b2df12` ｜ `2026-12-03T19:52:00Z`（严格只读，零数据变更）
- **Environment**: 容器 `opc-postgres`（`pgvector/pgvector:pg16`，状态 `Up 8 hours (healthy)`，映射 `127.0.0.1:54329->5432/tcp`）
- **Observed Results**:
  - 内核版本：`PostgreSQL 16.16 (Debian 16.16-1.pgdg12+1) x86_64`。
  - 扩展：`pgcrypto 1.3`、`plpgsql 1.0`、`vector 0.8.7`。
  - 角色与权限：唯一非系统角色 `opc`（`rolsuper=t, rolinherit=t, rolcreaterole=t, rolcreatedb=t, rolcanlogin=t, rolbypassrls=t`）；`opc_app` 与 `opc_runtime` **均不存在**。
  - 迁移台账：`public.opc_schema_migrations` 共 **11 行**（`0000_phase0_meta.sql` 至 `0010_orchestration_clarification_replan.sql`，与 `migrations/` 磁盘文件 100% 匹配）。
  - 表与 RLS：Schema `opc` 共 **`129`** 张基础表（`relkind='r'`），**129/129 张表** `relrowsecurity=f` 且 `relforcerowsecurity=f`，`pg_policies` 为 **`0`** 行。
  - `opc_dev` 快照行数：`companies = 1`、`principals = 6`、`tasks = 7`、`runs = 18`、`steps = 17`、`audit_logs = 649,011`。
- **Limitations**: 无法满足 `G02`/`H14` 对非 `SUPERUSER`/非 `BYPASSRLS` 与强制 RLS 的安全证明要求；开发库 `audit_logs` 存在高频积累。

### EV-03：本机 Live Model Provider（Magpie `http://127.0.0.1:3425/v1`）探针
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
- **Limitations**: 即使单行测试 Prompt 也产生约 `5.4k` `prompt_tokens` 基线开销（做 M1/M3 成本估算与上下文预算核算时必须计入）；本机 Magpie 仅代表开发代理可用，不代表生产 SLA/计费对账；`packages/gateway/src/probes/model-probe.ts` 默认读取 `OPC_OPENAI_*` 而非 `OPC_MODEL_*`，导致 `pnpm probe:phase0` 默认跳过。

### EV-04：Docker 29.8.2、沙盒隔离与 `opc-local/codex:0.172.0-linux-x64` 实探
- **Tier**: `LOCAL_PG16_DOCKER`
- **Commit / Timestamps**: `5b2df12`（本次镜像/环境实探 `2026-12-03T19:52:00Z`；引证 `docs/evidence/phase-0-probe-report.md` 实跑 `2026-11-30T03:51:50.792Z`）
- **Environment**: Docker Client/Server `29.8.2`，宿主机 Windows x64（`node v24.20.0`, `pnpm 10.34.9`, `python 3.11.9`, `git 2.56.0.windows.4`）
- **Observed Results**:
  - **沙盒隔离（既有 Phase 0 实跑记录）**：`DockerSandboxRunner`（镜像 `python:3.11-alpine`）**6/6 PASS**（耗时 `4823ms`，`0` 孤儿容器）：`benign-exec`、`secret-non-leakage`、`network-egress-blocked`、`read-only-mounts`、`traversal-and-symlink`、`timeout-cleanup`。
  - **本地关键镜像**：`opc-media-sandbox:local`（271MB）、`node:22-alpine`（239MB）、`python:3.11-alpine`（84.6MB）、`pgvector/pgvector:pg16`（647MB）、`postgres:16-alpine`（420MB）、**`opc-local/codex:0.172.0-linux-x64`（534MB, `d34c82f7aa2b`）**。
  - **Codex 容器内实测**：`docker run --rm --entrypoint sh opc-local/codex:0.172.0-linux-x64` 证实容器内存在 `/usr/local/bin/codex`（**`codex-cli 0.172.0`**）与 `Python 3.11.18`（无 `node`）。
  - **宿主机 PATH 与代码引用**：宿主机 `PATH` 中 `codex`/`claude`/`uv` 均 `NOT_FOUND`；全仓（`apps/`、`packages/`、`docker/`、`scripts/`、`tests/`、`docs/`）对 `opc-local/codex` 引用数为 **`0`**；`OPC_CODING_RUNTIME` 环境变量不存在。
  - **容器卫生现状**：`docker ps -a` 存在约 30+ 个历史已退出 `opc-local-*`（`postgres:16-alpine`）容器。
- **Limitations**: `CodingRuntimePort` 全部 10 项能力（`start`/`status`/`events`/`checkpoint`/`resume`/`cancel`/`artifacts`/`usage`/`health`/`cleanup`）仍为 `UNKNOWN`；默认 Docker 沙盒尚未完成 `Q-07` 非信任代码强隔离威胁模型验证。

### EV-05：代码库自动化测试全量盘点、`5b2df12` 实跑记录与 `FT-01`–`FT-20` 映射
- **Tier**: `STATIC`（全仓静态盘点）+ `UNIT_MOCK` + `LOCAL_PG16_DOCKER`（`5b2df12` 实跑）
- **Commit**: `5b2df12f3424e38a1c2fcc038f18e894acc7f4a8`（引证 [migration-matrix-and-verification.md](../ui-ux/migration-matrix-and-verification.md)）
- **全仓测试静态清单（90 文件 / 153 `describe` / 652 用例）**：
  - 按目录：`packages/*/test/*.test.ts` **28 文件 / 226 用例**；`tests/unit/*.test.ts` **5 文件 / 34 用例**；`tests/integration/*.test.ts` **50 文件 / 369 用例**；`tests/e2e/*.test.ts` **7 文件 / 23 用例**。
  - 按真实底层基础设施：
    - `UNIT_MOCK`（纯内存/Mock `fetchFn`/回环 HTTP）：**30 文件**
    - `LOCAL_PG16_DOCKER`（仅 Docker）：**4 文件**
    - `LOCAL_PG16_DOCKER`（仅本机 PG16 `withIsolatedTestDb`）：**43 文件**
    - `LOCAL_PG16_DOCKER`（本机 PG16 + 本机 Docker）：**13 文件**
    - `LIVE_PROVIDER_PROBE`（活体外部模型端到端）：**`0` 文件**
- **`5b2df12` 最近实跑通过记录（0 失败 / 0 跳过）**：
  - `pnpm verify:console`（构建 `dist/assets/index-BY8l94EM.js` + `OPC_REQUIRE_CONSOLE_BUNDLE=1`）：**4 文件 / 34/34 PASS**。
  - `pnpm typecheck`（`tsc -b && tsc -p tsconfig.test.json --noEmit`）：**PASS**（Exit 0）。
  - `pnpm test:unit`：**28 文件 / 334 assertions PASS**（含 `packages/runtime/test/harness.test.ts` **27/27 PASS**）。
  - **13 个集成/E2E 套件（67/67 PASS）**：9 个 M1–M7 server/CLI/actions/budget 文件 **35/35 PASS** + 4 个核心编排文件（`founder-desk.test.ts`、`founder-threads-media.test.ts`、`orchestration-e2e.test.ts`、`tests/e2e/phase-1-acceptance.test.ts`）**32/32 PASS**（上述自动测试合计 **45 文件 / 435 用例 PASS**）。
  - **Section 7 受控 API 浏览器恢复矩阵（`index-BY8l94EM.js` @ `http://127.0.0.1:3099/`）**：**11/11 场景 PASS**（`S1, S2, S3, S4, S5, S7, S8, S9, S10, S11, S12`，0 JS 控制台错误，0 更改 `opc_dev`）。

#### `FT-01`–`FT-20` 故障注入覆盖现状映射
| 门禁 ID | 代码库标注状态 | 对应测试文件 | 当前最高证据级别 |
|---|---|---|---|
| **`FT-01`–`FT-09`** | **无字面 `FT-01..09` 标签**（由 `SM-01..07`、`sandbox-security`、`m1-*` 与 `phase-1-acceptance` 间接覆盖） | `sandbox-security.test.ts`, `m1-governance-and-bootstrap.test.ts`, `m1-tasks-leases-waits.test.ts`, `m1-budget-and-quota.test.ts`, `m1-actions-and-stop.test.ts`, `phase-1-acceptance.test.ts` | `LOCAL_PG16_DOCKER` + `UNIT_MOCK`（缺活体模型、缺非 superuser RLS、缺生产 `actionAdapter`） |
| **`FT-10`–`FT-12`** | 显式标注 | `m2-lca-routing-and-plans.test.ts`, `m2-mailbox-and-handoff.test.ts`, `m2-server-and-cli.test.ts`, `phase-2-acceptance.test.ts` | `LOCAL_PG16_DOCKER`（仅控制面 HTTP/服务层，`@opc/org` 未接运行态） |
| **`FT-13`–`FT-17`, `FT-19`** | 显式标注 | `m3-memory-and-rag.test.ts`, `m3-capability-registry.test.ts`, `m3-coding-and-evolution.test.ts`, `m3-execution-rag-and-experiments.test.ts`, `phase-3-acceptance.test.ts` | `LOCAL_PG16_DOCKER` + `UNIT_MOCK`（哈希向量器 + 硬编码构建脚本 + MockModel） |
| **`FT-18`, `FT-20`** | 显式标注 | `m4-commercial-ops.test.ts`, `m4-replay-and-recovery.test.ts`, `phase-4-acceptance.test.ts` | `LOCAL_PG16_DOCKER`（本机临时库 DR 演练，非跨机生产 RTO/RPO） |

---

### `EV-06` · Batch 1 安全最小实施切片实测（M0 探针修复 + Runtime L5/L6 分层与 Manifest 执行期工具强约束）
- **Tier：** `UNIT_MOCK` + `LOCAL_PG16_DOCKER` + `LIVE_PROVIDER_PROBE`
- **Commit / Branch：** `feat/v4-realignment-stage0-m0`（基于 Stage 0 基线 `0b1313d` 的 Batch 1 增量修复）
- **实测结果（全部 `exit 0`）**：
  1. **`pnpm probe:phase0`（`OPC_PROBE_ALLOW_LIVE_MODEL=1` + Magpie `codex/gpt-6.2-sol`）**：
     - `sandboxStatus: PASSED`（6/6 隔离项通过，`sandboxOrphans: 0`，`python:3.11-alpine`）
     - `codingCliStatus: PASSED`（`git worktree: supported`；`codex` 通过本地离线 Docker 镜像 `opc-local/codex:0.172.0-linux-x64` `--entrypoint codex --version` 实测 `codex-cli 0.172.0`，同时严格按 Q-04 保留 `start/status/events/checkpoint/resume/cancel/artifacts/usage/cleanup = unknown`、仅 `health = supported`）
     - `modelStatus: PASSED`（`codex/gpt-6.2-sol` @ `http://127.0.0.1:3425/v1`，`inputTokens=5427`, `outputTokens=5`, `Response Preview: OK`）；已刷新写入 [phase-0-probe-report.md](../evidence/phase-0-probe-report.md)。
  2. **`pnpm typecheck`**：`tsc -b && tsc -p tsconfig.test.json --noEmit`（Exit 0）。
  3. **`pnpm test:unit`**：**28 文件 / 340 测试 PASS**（含 `packages/gateway/test/sandbox-and-probes.test.ts` **20/20 PASS**、`packages/runtime/test/harness.test.ts` **28/28 PASS**，新增 L5/L6 抗裁剪且不污染 schema v1 checkpoint 单测）。
  4. **`tests/integration/orchestration-e2e.test.ts`**：**26/26 PASS**（新增 5 项真实 PG16 回归：(a) HR Manifest 执行期隐藏未授权工具并硬拒绝越权 `call_tool -> FORBIDDEN`；(b) 续接任务仅在服务端 `opc.proposal_dispatch` + `opc.conversation_thread` + 同公司 `COMPLETED` 父任务真实绑定成立时，统一解析已验证的父任务 ID 用于 `[L6 EVIDENCE_REFS]` 独立 `PASS` 交付物回查与父任务附件访问，完全忽略篡改摘要并拒绝直接伪造 `createTask` 元数据或读取未绑定父任务附件；(c) 仅凭 `grant_record` 放行的工具在每次 `callTool` 前即时重查数据库，拦截任务中途过期/撤销的授权并保证执行 0 次；(d) 紧急 `revokeManifest` 中途生效时实时拦截静态允许工具 `text.dedupe_lines` 并保证执行 0 次；(e) 选人预检复用同一 Manifest 判定谓词支持 T0 `materials.list_and_read`、兼容无 `isDeterministicReadOnlyTool` 的描述式网关及无 media 表模式，且附件与 PDF Prompt 指引严格按允许工具集过滤）。
  5. **`founder-threads-media.test.ts` + `phase-1-acceptance.test.ts` + `phase-2-acceptance.test.ts`**：**3 文件 / 8/8 PASS**（以上 4 套集成/E2E 合计 **4 文件 / 34/34 PASS**）。
- **Known Limitations：** 本批次仅关闭 M0 探针环境变量/Codex 镜像检测、`ContextAssembler` L5/L6 分层、`inheritedDeliverables` 断链与 Manifest 运行期工具守卫；非特权 PG RLS 角色迁移、生产 `actionAdapter`、真实 Codex 运行态生命周期接入与 `@opc/org`/`@opc/operations` 调度闭环仍按阶段排期推进。

---

## 3. 待建强制证据清单（Mandatory Pending Ledgers per `IMPLEMENTATION_EVIDENCE_TEMPLATE.md`）

1. **v4.0 44 入口 `API-01..04` 逐入口服务端权限核验表**：当前状态 **`not_executed`**。进入 M1 验收前必须按 `IMPLEMENTATION_EVIDENCE_TEMPLATE.md` 逐行记录 44 项 `operationId` 的认证来源、当前 grant 来源/版本、租户与全部嵌套对象归属、SoD、事务函数与非特权 DB 角色/RLS、CAS/读快照、错误遮蔽、响应字段过滤、正负例与双连接时序测试名称、日志哈希及独立审阅人签字。
2. **故障/并发调试归档（v3.2 要求）**：后续 `FT-01`–`FT-20` 正式验收运行必须留存 `case_id`、随机种子/并发交错计划、初末状态与外部调用计数、首个分歧点、原始日志摘要及独立审查记录。
3. **真实商业与生产证据（`REAL_PRODUCTION_BUSINESS`）**：当前为 **0**，须在 M4/Prod 门禁前补齐授权数据版权证据、真实计费对账、跨机 DR 实测与第三方安全审计报告。
