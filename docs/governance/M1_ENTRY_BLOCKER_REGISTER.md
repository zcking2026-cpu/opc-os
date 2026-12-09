# OPC OS M1 准入阻塞登记簿与四桶责任拆分（M1 Entry Blocker Register — Batch 5.4.1）

> ### 版本一致性与验证边界元数据（Batch 5.4.1 — 6-Field Consistency Header）
> - **Audit Baseline SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (`feat/v4-realignment-stage0-m0`)
> - **Last Verified Remote CI SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645), `app_id: 15368`, `2026-12-09T11:16:26Z–11:25:33Z`, **9/9 Checks `completed/success`**; `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Batch 5.4.1 Pending Push Notice:** Batch 5.4.1 本地安全加固与治理文档同步已于本地提交前验证完成，**尚未推送至远端触发新的 GitHub Actions 运行**；严禁将 `d0cd59c` 的 Run `#48289696645` 宣称为 Batch 5.4.1 新提交的远端 CI 结果。
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE` (`REAL_PRODUCTION_BUSINESS = 0`)
> - **Verification Time:** `2026-12-09`（远端 git/CI/分支保护实查 `2026-12-09T11:33:23Z`；Batch 5.4.1 本地验证 `2026-12-09`）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 PG `16.16` 容器；非生产库；`opc_dev` 只读复核仍为 `0/129` RLS）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | Founder 签批率 **`0%`（`0/51`）** | 远端 Branch Protection `NOT_ACTIVE`（`protected: false`）

> [!CAUTION]
> **准入裁定（M1 ENTRY VERDICT）：`DO NOT ENTER M1`（`8/10` 硬阻塞 `BLOCKED` + `1/10` 工程待推 `PARTIAL`）**
> 本登记簿将 M1 准入与收口前的全部障碍按唯一责任主体清晰切分为 **4 个互不混淆的责任桶**：**Bucket 1（仅需 Founder 书面决策）**、**Bucket 2（仍需工程实施）**、**Bucket 3（仅需仓库管理员 `zcking2026-cpu` 操作）**、**Bucket 4（必须显式保留且绝不可掩盖的残余风险）**。任何高局部测试通过率或暂存容器演练**绝不可抵消**以下任一硬阻断门禁。

---

## 1. M1 准入门禁总矩阵（`M1-G01`–`M1-G10` Complete Gate Matrix）

| Gate ID | 类别 | M1 准入硬要求 | 当前状态（Batch 5.4.1） | 是否 M1 准入硬阻塞 | 主责桶 / 责任人 | 精确解锁条件与必交证据 |
|---|---|---|---|---|---|---|
| **`M1-G01`** | 治理冻结 | **M0→M1 准入必签核心治理冻结（Wave 1 + Wave 2 `SEM-DEP-09`，最终批准权威归属 Founder）：** `Q-13`（PG 单一权威）、`Q-03`（`11/16`）、7 份核心 M0/M1 ADR（`ADR-0011/0012/0016/0031/0032/0035/0043`）与 `SEM-DEP-01..08`（Wave 1），以及紧随 `Q-07` 签批的 `SEM-DEP-09`（Wave 2）；其中 `SEM-DEP-01..09` 按 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则**默认由 Founder 直接签批**，仅当 Founder 在 §2 书面记录具名委派（含 M0 Lead 姓名、日期与范围）时方可由该 M0 Lead 签批（**无 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**）*(注：`Q-01`/`Q-02`/`Q-05`/`Q-11` 与其余 36 份 `ADR-REMAINING` 归属 M1 执行期，不阻塞 M0→M1 准入，须在 M1 退出 / 完整 v4.0 基线冻结前完成，除非 Founder 书面覆盖)* | **`BLOCKED`**（`0%` 已签） | **YES（硬阻塞）** | **Bucket 1**（**Founder** 最终权威；`SEM-DEP-01..09` 默认由 Founder 直接签批，仅在 Founder 于 `FOUNDER_DECISIONS.md` §2 书面具名委派[含日期与范围]时可由受委派 M0 Lead 签批） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–3 中 Wave 1（`Q-13`/`Q-03`/`ADR-CORE`）与 Wave 2（`Q-07`）由 **Founder 直接签署**并落盘裁决值与日期；`SEM-DEP-01..08`（Wave 1）与 `SEM-DEP-09`（Wave 2，紧随 `Q-07`）依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则完成——**默认由 Founder 直接签署**，或**仅当 Founder 在 `FOUNDER_DECISIONS.md` §2 书面记录具名委派（含 M0 Lead 姓名、日期与范围）时**由该受委派 M0 Lead 签署（**未经 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**）。 |
| **`M1-G02`** | API 契约 | **阶段 1（M0→M1 准入硬阻塞）：** Founder 签批 **`ADR-0044`**、工程发布机器可读 `OPENAPI.yaml` / 路由映射、在本地/CI PG16（`batch5-api-auth-matrix.test.ts`）收敛关键 M1 API 差异，并明确界定 3 项 `NOT_STARTED`（`CreateSession`/`TransitionSession`/`CloseEnvelope`）范围；**阶段 2（准入后实库 RLS 复验，与 `M1-G04` 零循环依赖）：** `API-01..04` 在实库非特权 `opc_app` + 129 表 `FORCE RLS` 下的正式关门复验随 §6 所选路径归属 M1 退出（Plan A）或 M2/Prod 前（Plan B） | **`BLOCKED`**（`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`；零 `OPENAPI.yaml`；`ADR-0044` 未签） | **YES（阶段 1 硬阻塞；阶段 2 随 §6 归属后续切库门禁）** | **Bucket 1 + Bucket 2**（Founder + Engineering） | 签批 `ADR-0044` → 发布 `OPENAPI.yaml` → 收敛关键 M1 路由/SoD/全局主键差异并通过 `batch5-api-auth-matrix` & `batch5-deny-audit-security` → 书面定界 3 项 `NOT_STARTED`。 |
| **`M1-G03`** | 配额与预算 | 显式填写 §5 4 个有限非负租户配额整数（`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`）、`Q-06` 对账/缓冲/硬止损阈值及 §4 `MVP-05`/`MVP-06` | **`BLOCKED`**（`0/4` 配额已填；`Q-06` 未签） | **YES（硬阻塞）** | **Bucket 1**（Founder） | [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §5 填入 4 个有限非负整数 + 签批 `Q-06` & `MVP-05`/`06`；保持缺省 fail-closed 验证通过。 |
| **`M1-G04`** | 数据隔离 | Founder 书面签批 §6 **二选一**明确采用 **Plan A**（推荐：M1 加固阶段完成 `0011` 129 表切库作为 **M1 退出 / M2 准入硬门禁**）或 **Plan B**（单租户研发过渡：M1 剥离应用 `rolsuper`/`rolbypassrls` + `SET LOCAL app.company_id`，**M2/Prod 前**强制完成 129 表全量 `FORCE RLS`）；**§6 未签前严禁准入 M1 且严禁对 `opc_dev`/生产库执行 `0011` 切换** | **`BLOCKED`**（§6 未签；专属一次性 PG16 容器 **`11/11`** + `withIsolatedTestDb` 隔离临时库原型 **`1/1`** = **`12/12 PASS`**，详见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`；实库 `opc_dev` 仍 `0/129` RLS） | **YES（§6 拍板硬阻塞 M1 准入；实库切库按 Plan A 阻塞 M1 退出 / 按 Plan B 阻塞 M2/Prod）** | **Bucket 1（准入） + Bucket 2（切库实施）**（Founder + DBA + Engineering） | 签批 §6 选定 Plan A 或 Plan B 解锁准入；随后按所选截止点完成 4 入口重构 + `GAP-RLS-03` + `migrations/0011_rls_non_superuser.sql` 协调晋升 + DBA 属主交接 + 实库切库全仓 PG16 回归。 |
| **`M1-G05`** | 威胁模型 | Founder 签批 `Q-07` 非信任代码强隔离边界（本地硬化 Docker `--network=none` vs 生产强制 microVM）并落地签署版 `THREAT_MODEL.md` | **`BLOCKED`**（无 `THREAT_MODEL.md`；`Q-07` 未签） | **YES（硬阻塞）** | **Bucket 1 + Bucket 2**（Founder + Security/Engineering） | 签批 `Q-07` → 工程落盘经签署的 `THREAT_MODEL.md` 及对应沙盒/MCP 负例测试。 |
| **`M1-G06`** | 活体探测 | 在 `Q-07` + `Q-06` + `Q-04` 签批后，在隔离容器中对 `opc-local/codex:0.172.0-linux-x64` 执行活体 `CodingRuntimePort` 生命周期探测，消除 `FD-04`/`G03` 全部 `unknown` | **`BLOCKED`**（仅离线健康与参数盘点 PASS；活体全 `unknown`） | **YES（硬阻塞）** | **Bucket 1 + Bucket 2**（Founder + Engineering） | 签批 `Q-04` → 运行受控预算隔离活体探测 → 刷新 `docs/evidence/phase-0-probe-report.md` 与 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md)。 |
| **`M1-G07`** | 评测与合规 | 完成 `Q-10`（独立留出集/样本量/非劣效边界/SoD 审阅人）预注册、`Q-15` 合法商业新闻数据源版权白名单核验及 §4 `MVP-01..04` 基线确认 | **`BLOCKED`**（`0` 份版权白名单；`Q-10`/`Q-15` 未签） | **YES（硬阻塞）** | **Bucket 1**（Founder / Legal） | 签批 `Q-10` 预注册评测配置 + 提交经核验的 `Q-15`/`MVP-02` 版权白名单归档 + 冻结 `MVP-01`/`03`/`04`（缺白名单严禁真抓取）。 |
| **`M1-G08`** | 远端分支保护 | 仓库管理员 `zcking2026-cpu` 按 3 步顺序落地 `.github/workflows/ci.yml` 至 `main` & `fix/core-reliability-remediation`，完成逐基底 PR 核验（`app_id: 15368`），并激活 Option A Rulesets Mode 1（`bypass_actors: []`，9/9 检查） | **`BLOCKED`**（`2026-12-09T11:33:23Z` 实查全部 4 分支 `protected: false` / `rulesets: []`） | **YES（硬阻塞）** | **Bucket 3**（Repo Admin `zcking2026-cpu`） | 完成 `.github/BRANCH_PROTECTION.md` 3 步激活流程，执行 §7.1 `mode1` 校验脚本取得 `EXIT 0`，并通过 PR 更新状态横幅与 §7.3 记录。 |
| **`M1-G09`** | CI 远端基线 | **Batch 5.4 已过远端 9/9 + Batch 5.4.1 新提交待推远端 9/9：** Batch 5.4（`d0cd59c`）已在 GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645) 取得 **9/9 Checks `completed/success`**；但 **Batch 5.4.1 新增安全修复与治理同步尚在本地提交前状态**，必须推送至远端并取得针对新提交 SHA 的全新 **9/9 Checks `completed/success`**（涵盖扩至 `21` 文件的 shard 1 / `61/61` 集成全入 CI / `108` 追踪测试文件） | **`PARTIAL`**（`d0cd59c` Run `#48289696645` **9/9 PASS**；**Batch 5.4.1 待推送触发新 Run**） | **YES（工程门禁）** | **Bucket 2**（Engineering） | 提交并推送 Batch 5.4.1 至 `feat/v4-realignment-stage0-m0`，记录真实新 Run ID 全部 9/9 `completed/success`（严禁以 `d0cd59c` Run `#48289696645` 冒充 Batch 5.4.1 远端 CI）。 |
| **`M1-G10`** | 外部副作用渠道 | 确认 §7 `SEC7-OUTBOUND` 生产 `ExternalActionAdapterPort` 在 M1–M3 **继续维持默认阻断**（`blockUnconfiguredOutboundDispatch: true`），或逐渠道签署白名单/幂等键/对账规程 | **`PARTIAL`**（代码侧已安全维持 fail-closed 阻断；§7 未签字确认） | **NO（维持阻断时） / YES（若需 M1 真外发）** | **Bucket 1**（Founder） | 在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §7 书面确认“M1–M3 维持默认阻断”（推荐）或逐渠道签批。 |

---

## 2. 四桶责任精准拆分（4-Bucket Accountability Split）

### Bucket 1 — 仅需 Founder 书面决策（Zero Code Blockers — Awaiting Signature Only）

> **说明：** 以下项目**工程准备已 100% 就绪**，不依赖任何新代码即可由 Founder 直接在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 签批（逐项详细依据、推荐方案与风险见 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md)）。其中 `SEM-DEP-01`–`SEM-DEP-09` 的 M0→M1 准入最终批准权威归属 **Founder**——依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则**默认由 Founder 直接签批**，**仅当** Founder 在 §2 书面记录具名委派（含 M0 Lead 姓名、日期与范围）时方可由该 M0 Lead 签批（**无 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**）。当前已签：**`0 / 51`**。

| 顺位 / 波次 | 阻塞编号 | 待 Founder 书面签批事项 | 对应 M1 门禁 |
|---|---|---|---|
| **Wave 1** | `BLK-F01` | **`Q-13`**：正式确认 PostgreSQL 为唯一工作流状态权威（M1–M4 不引入 Temporal 双状态源）。 | `M1-G01` |
| **Wave 1** | `BLK-F02` | **`Q-03`**：正式冻结任务消息 / Harness 操作数为枚举现实 `11 / 16`（关闭 `CONF-V4-06`）。 | `M1-G01` |
| **Wave 1** | `BLK-F03` | **`SEM-DEP-01`–`SEM-DEP-08`**（共 8 项，依赖 `Q-13`）：依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则书面签批前 8 项历史语义依赖拆分边界——**默认由 Founder 直接签批**，或**仅当 Founder 在 §2 书面具名委派（含 M0 Lead 姓名、日期与范围）时**由该 M0 Lead 签批（**无 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**；`SEM-DEP-09` 依赖 `Q-07`，归入 Wave 2 紧随 `Q-07` 签批）。 | `M1-G01` |
| **Wave 1** | `BLK-F04` | **核心 M0/M1 `ADR`**（`ADR-0011`/`0012`/`0016`/`0031`/`0032`/`0035`/`0043`）：追认批准已在代码侧落地的 7 份核心 ADR（其余 36 份 `ADR-REMAINING` 与 `Q-01`/`Q-02`/`Q-05`/`Q-11` 归属 M1 执行期，不阻塞 M0→M1 准入）。 | `M1-G01` |
| **Wave 2** | `BLK-F05` | **§6 非 Superuser + RLS 路径二选一**：拍板 **`RLS-PLAN-A`**（强烈推荐：M1 加固阶段完成 `0011` 129 表切库作为 M1 退出/M2 准入硬门禁）或 **`RLS-PLAN-B`**（单租户过渡：M1 剥离应用特权、M2/Prod 前完成全量 129 表 RLS），并核准 4 角色凭据。 | `M1-G04` |
| **Wave 2** | `BLK-F06` | **`ADR-0044`**：裁决 44 入口公共 API 权限/角色名、现有 `/api/*` REST 增量映射（推荐）及 3 项 `NOT_STARTED`（`CreateSession`/`TransitionSession`/`CloseEnvelope`）实施范围。 | `M1-G02` |
| **Wave 2** | `BLK-F07` | **§5 4 项有限非负租户配额整数**：显式指定 `max_agents`、`max_requests`、`max_queued`、`max_wait_ms`（`5/3/10` 仅示意，缺省 fail-closed，`0` = 禁止）。 | `M1-G03` |
| **Wave 2** | `BLK-F08` | **`Q-07`**：明确非信任代码强隔离边界（本地硬化 Docker `--network=none` vs 生产强制 microVM/gVisor/Firecracker），解锁 `THREAT_MODEL.md`、`SEM-DEP-09` 与 `Q-04`。 | `M1-G05` |
| **Wave 2** | `BLK-F08b` | **`SEM-DEP-09`**（紧随 `Q-07` 之后签批，依赖 `Q-13` + `Q-07`）：依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则书面签批 `REV-005 → ENG-002`（PK02 独立隔离与威胁模型验证边界）——**默认由 Founder 直接签批**，或**仅当 Founder 在 §2 书面具名委派（含 M0 Lead 姓名、日期与范围）时**由该 M0 Lead 签批（**无 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**），零跨波次反向依赖。 | `M1-G01` / `M1-G05` |
| **Wave 2** | `BLK-F09` | **`Q-06` + `MVP-05` + `MVP-06`**：设定供应商计费对账周期、Risk Buffer、币种/预算硬帽与 `StopCompany`/`SAFE_STOP` 止损熔断阈值。 | `M1-G03` |
| **Wave 3** | `BLK-F10` | **`Q-04`**：在 `Q-07` + `Q-06` 基础上授权对 `opc-local/codex:0.172.0-linux-x64` 执行受控预算隔离活体生命周期探测及降级策略。 | `M1-G06` |
| **Wave 3** | `BLK-F11` | **`Q-10` → `MVP-04`**（严格单向依赖，并合流 `MVP-03 → MVP-04`）：批准独立留出领域、预注册样本量、质量非劣效边界、随机抽检率与 SoD 独立审阅人/Rubric 规则。 | `M1-G07` |
| **Wave 3** | `BLK-F12` | **`Q-15` → `MVP-01` → `MVP-02` → `MVP-03`（→ `MVP-04`）**（严格单向无环）：提供经核验的商业数据源版权白名单及许可归档、选定 MVP 新闻主题与源台账、冻结交付物格式规范。 | `M1-G07` |
| **Wave 4（条件）** | `BLK-F13` | **§7 `SEC7-OUTBOUND` 条件外发授权**：按 `M1-G10` 规则，**仅当拟议 M1 范围包含真实外部出站派发时**须提前书面逐渠道签批；在代码侧继续维持 `blockUnconfiguredOutboundDispatch: true`（fail-closed 默认阻断）期间，§7 延后处理、**不阻塞 M0→M1 重审**。 | `M1-G10` *(仅真外发时阻塞)* |

---

### Bucket 2 — 仍需工程实施（Engineering Work Remaining Before / During M1 Closure & M2+）

| 阻塞编号 | 实施窗口 | 前置依赖 | 工程交付内容与精确代码坐标 | 验收标准 |
|---|---|---|---|---|
| **`BLK-E01`** | **立即（M0 收口前，无 Founder 阻塞）** | 本地 Batch 5.4.1 提交整理完成 | 推送 Batch 5.4.1 本地安全加固与治理文档提交至 `feat/v4-realignment-stage0-m0`，触发并核验全新远端 GitHub Actions **9/9 Checks `completed/success`**（涵盖 `pg-integration (core-governance-and-batch5)` 扩至 `21` 文件、`61/61` 集成文件全入 CI、`108` 套追踪测试/规格文件）。 | 远端新 Run ID（非 `d0cd59c` `#48289696645`）全部 9/9 `completed/success` 且 `.github/workflows/ai-ux-live.yml` 零自动触发（闭环 `M1-G09`）。 |
| **`BLK-E02`** | **M0→M1 准入前（签后实施）** | Founder 签批 `ADR-0044`（`BLK-F06`） | 落盘 `ADR-0044` 正式文档与机器可读 `OPENAPI.yaml`；在本地/CI PG16 授权矩阵套件收敛 `28 PARTIAL` 中关键 M1 路由/权限/全局主键差异，并按 `ADR-0044` 实施或正式排期 `3 NOT_STARTED`（`CreateSession`、`TransitionSession`、`CloseEnvelope`）。 | `OPENAPI.yaml` 通过契约校验；`batch5-api-auth-matrix.test.ts` 与 `batch5-deny-audit-security.test.ts` 全绿（闭环 `M1-G02` 阶段 1）。 |
| **`BLK-E03`** | **M0→M1 准入前（签后实施）** | Founder 签批 `Q-07`（`BLK-F08`） | 起草 `THREAT_MODEL.md`（覆盖容器逃逸边界、Docker vs microVM/gVisor/Firecracker 评估矩阵、外部 MCP 风险面与单主机锁边界）供 Founder 签署，并补齐对应负例测试。 | 仓库落盘签署版 `THREAT_MODEL.md` 与 `docker-sandbox` 负例全绿（闭环 `M1-G05` / `G04`）。 |
| **`BLK-E04`** | **M0→M1 准入前（签后实施）** | Founder 签批 `Q-04` + `Q-07` + `Q-06`（`BLK-F08..F10`） | 在受控预算隔离容器内执行 `opc-local/codex:0.172.0-linux-x64` 活体 `CodingRuntimePort` 全生命周期探测（`start`/`status`/`events`/`checkpoint`/`resume`/`cancel`/`artifacts`/`usage`/`cleanup`），记录真实能力与不支持项降级行为。 | `phase-0-probe-report.md` 与 `IMPLEMENTATION_EVIDENCE.md` 消除全部 `unknown`（闭环 `M1-G06` / `FD-04` / `G03`）。 |
| **`BLK-E05`** | **M1 加固阶段 / M1 退出前（Plan A）或 M2/Prod 前（Plan B）** | Founder 签批 §6 Plan A 或 Plan B（`BLK-F05`） | **实库 `0011` 非特权 RLS 切库 + 4 入口全量代码重构 + `GAP-RLS-03`：** <br>1. `105` 处直连 `*.query`（`d0cd59c` 历史基线 `103` 处 + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；其中 **`apps/server/src/background-runtime.ts` 共 `67` 处**：63 处单行 + **4 处多行 `:5193`, `:6014`, `:8819` [写 `UPDATE opc.media_storage_reservation`], `:9786`**）；<br>2. `35` 处 `withTransaction` 切至 `withTenantTransaction(..., companyId, ...)`（严格 GUC `app.company_id`）；<br>3. `1` 处关键原始 `pool.connect()` + 手动 `BEGIN`：**`packages/evolution/src/evolution-pipeline.ts:3866-3946`**（`verifyPromotedToolHeadBeforeSandboxRun`，`pool.connect()` 位于 `:3877`）；<br>4. `hydratePromotedToolsFromDb` `runtimePool`（`opc_runtime_svc`）分离（含撤销最后一个工具的失效绑定清理回归）+ 多租户公平调度两阶段按公司分扇出；<br>5. **`GAP-RLS-03`**：补齐 `packages/operations/src/replay-and-recovery.ts` 恢复目标空库校验（`:4945`/`5974`）及回放后 `opc.capability_eval_order_seq` 序列同步；<br>6. 单一协调提交晋升 `migrations/0011_rls_non_superuser.sql`、更新 `scripts/verify-migrations.mjs` 与历史零 RLS 测试套件、执行 DBA Bootstrap + §3.2-E 属主交接并切换至非特权角色运行。 | 实库 `129/129` 表 `ENABLE + FORCE RLS`、`rolsuper = false, rolbypassrls = false`、全仓 PG16 CI（含 `API-01..04` 阶段 2 实库复验）100% PASS（闭环 `G02`/`H14`/`GAP-CODE-01`）。 |
| **`BLK-E06`** | **M2+ 工程演进（不阻塞 M0→M1 准入）** | 按 M2/M3 里程碑排期 | 1. **`RearmCompany` 独立审批 SoD 字段：** 新增数据库级 `approver_principal_id !== stopper_principal_id` 校验（将 `#32 RearmCompany` 由 `PARTIAL` 推至 `VERIFIED`）；<br>2. **`PromoteMemory` 策略收口：** 明确并统一人类提议者在独立复核后的自晋升 SoD 边界；<br>3. **`WakeStep` 接入 `CommandBus`：** 补齐 `step.wake` 鉴权与 `opc.audit_log` 记账；<br>4. **`opc.provider_account.account_fingerprint` 增量 ADR/迁移：** 多租户强隔离前从全局唯一索引收敛为 `(company_id, account_fingerprint)`；<br>5. **`@opc/org` LCA & HR `TRIAL`：** 接入运行态 LCA 路由/交接、统一 `replanTask` 经 `lca-router.ts` 消除 `opc.plan_version` 直写旁路、补齐 HR `TRIAL` 试用授权与 `trial_envelope_id` 消费；<br>6. **Batch 5 Option 1 极窄边界 & 宿主机卫生：** 收口 `external-mcp-config-store.ts` 双失败/移除竞态与 `background-runtime.ts` `>4,096` 阻塞步重审，清理宿主机已退出 `opc-local-*` 容器与评估只读审计降噪。 | 对应 M2/M3 集成套件全绿并消除 [API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 与 [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md) 剩余差异。 |

---

### Bucket 3 — 仅需仓库管理员操作（Repo Admin `zcking2026-cpu` Only）

> **硬约束说明：** 实时 API 与认证 `github` MCP 于 `2026-12-09T11:33:23Z` 证实 `zcking2026-cpu` 是仓库唯一管理员（`role_name: "admin"`），本机未装 `gh` CLI 且 `github` MCP 无分支保护/Rulesets 写权限，因此以下操作**必须由 `zcking2026-cpu` 亲自执行**（完整可执行脚本与核验命令见 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md)）：

| 步骤 | 管理员操作内容 | 关键参数与防死锁硬要求 | 验收产出 |
|---|---|---|---|
| **Step 1（先落 CI）** | 在开启分支保护**之前**，先将 `.github/workflows/ci.yml` 合并/落地至 **`main`**（当前 `32154624`）与 **`fix/core-reliability-remediation`**（当前 `5b2df12f`）。 | 必须先于 Step 3 执行，否则因基底分支缺失 `.github/workflows/ci.yml` 导致 PR 检查永不触发而死锁。 | 两条保护基底分支均包含最新 `.github/workflows/ci.yml`。 |
| **Step 2（双基底 PR 验证）** | 分别针对 `main` 和 `fix/core-reliability-remediation` 发起真实 PR，核验 GitHub Actions（**`app_id: 15368`**）均准确上报全部 **9/9** 精确检查上下文。 | 精确核对 9 个上下文字符串（`typecheck`, `console`, `unit`, `migrations`, `docker-sandbox`, `pg-integration (core-governance-and-batch5)`, `pg-integration (m1-to-m7-suites)`, `e2e`, `ui-e2e`），且 `.github/workflows/ai-ux-live.yml` **绝不**加入必检。 | 两条基底分支各留存 1 条 9/9 `completed/success`（`app_id: 15368`）PR Run 记录。 |
| **Step 3（激活 Mode 1 + 校验 `EXIT 0` + 横幅 PR）** | 启用 **Option A（Repository Rulesets — 推荐，`.github/BRANCH_PROTECTION.md` §4.1）Mode 1**：`bypass_actors: []`（零管理员绕过）、`strict: true`、禁止直接推送/强推/删分支、9/9 检查全部锁定 `integration_id: 15368`、`required_approving_review_count: 0`（防单人自审死锁）。 | 执行 `.github/BRANCH_PROTECTION.md` §7.1 `mode1` 自动校验脚本并确保返回 **`EXIT 0`**；随后提交 PR 将 `.github/BRANCH_PROTECTION.md` 状态横幅从 `NOT_ACTIVE` 刷新为 `ACTIVE (Mode 1)` 并回填 §7.3 签收表。*(第 2 位人类审阅人加入时，立即新增 `.github/CODEOWNERS` 并执行 §4.2 升级至 Mode 2。)* | §7.1 `mode1` 返回 `EXIT 0` + 横幅更新 PR 经保护规则合入（闭环 `M1-G08`）。 |

---

### Bucket 4 — 必须显式保留且绝不可掩盖的残余风险（Retained Risks — Mandatory Transparency Register）

> **治理红线：** 无论工程测试取得多少项 `PASS`，以下 **7 项客观残余风险**在真正根除前**必须**持续保留在全部就绪评估、发布说明与架构台账中，绝不可隐藏、降级或粉饰：

| 风险 ID | 严重级别 | 必须显式保留的风险事实 | 精确技术范围与根除条件 |
|---|---|---|---|
| **`RISK-01`** | **CRITICAL** | **`opc_dev` 仍为 `0/129` RLS 超级用户单层隔离** | 实库与活跃 `migrations/0000..0010` 仍运行于 `opc`（`rolsuper=t, rolbypassrls=t`），目前唯一数据库租户防线是应用层 `WHERE company_id = $1`。隔离 PG16 演练（专属一次性 PG16 容器 `11/11` + `withIsolatedTestDb` 隔离临时库 `1/1` = `12/12 PASS`，[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）仅证明方案可行。**根除条件：** Founder 签批 §6 并完成 `BLK-E05` 实库切库。 |
| **`RISK-02`** | **HIGH** | **远端受保护分支当前 `protected: false`** | `2026-12-09T11:33:23Z` 实时核验确认 `main`、`fix/core-reliability-remediation`、`feat/v4-realignment-stage0-m0`、`feat/magpie-codex-models` 全部 `protected: false` / `rulesets: []`，当前无平台级防直接推/防强推硬屏障。**根除条件：** Bucket 3 全部 3 步落地且 §7.1 `mode1` 返回 `EXIT 0`。 |
| **`RISK-03`** | **HIGH** | **默认 Docker ≠ 已证实的非信任代码防逃逸强隔离（`Q-07`）** | `DockerSandboxRunner`（`--network=none --read-only --cap-drop=ALL`）虽通过 6/6 检查，但与宿主机共享 Linux 内核，**未被证明**构成防逃逸强隔离，且尚无签署版 `THREAT_MODEL.md`。**根除条件：** 签批 `Q-07`、落地 `THREAT_MODEL.md`，并在生产多租户前完成 microVM（Firecracker/gVisor/Kata）评估与部署。 |
| **`RISK-04`** | **HIGH** | **活体 Codex 生命周期 `unknown`（`Q-04`）且默认 CI 活体模型 E2E 为 `0`** | `opc-local/codex:0.172.0-linux-x64` 仅完成离线 `--network=none --read-only` 健康与参数盘点，活体 `start`..`cleanup` 全为 `unknown`；默认 CI（Run `#48289696645`）全部为确定性/Mock 测试，`0` 条自动活体模型 E2E。**根除条件：** 签批 `Q-04`/`Q-07`/`Q-06` 完成 `BLK-E04` 活体实探，并在 M1 退出前补齐受控预算 `E12` 活体回归。 |
| **`RISK-05`** | **MEDIUM** | **116 张表全局单列主键 + `provider_account.account_fingerprint` 全局 UNIQUE + `CreateTask` `F-003` 残余 `409`（`PARTIAL`）** | 不可变既有迁移中 `116` 张租户表采用单列全局 `PK (id)`；`CreateTask` 传入跨租户碰撞 `taskId`/`stepId` 时，`packages/kernel/src/services/tasks.ts:1712,1725` 显式判重仍会抛出 `409 CONFLICT_CAS`（未捕获 PG `23505` 无本地映射，会落入 `apps/server/src/app.ts:252,286` 返回通用 `500 INTERNAL_ERROR`），因此 Batch 5.4.1 将 `CreateTask` (`#1`) 诚实降级为 `PARTIAL`（44-API 矩阵 `13/28/0/3`）；`opc.provider_account.account_fingerprint` 亦为全局唯一索引。**根除条件：** 保持服务端统一生成 UUID，并在 M2 增量迁移收敛 `provider_account` 唯一索引至 `(company_id, account_fingerprint)`。 |
| **`RISK-06`** | **MEDIUM** | **`LocalExternalMcpConfigStore` 仅限单机本地 PID 锁** | `packages/gateway/src/mcp/external-mcp-config-store.ts` 采用单机本地活 PID 锁文件，严格限定同主机共享本地文件系统与同一 PID 命名空间，**不具备跨主机 / NFS / SMB 分布式锁能力**（且保留 2 项 Batch 5 Option 1 极窄并发边界）。**根除条件：** 多主机水平扩展前迁移至 PostgreSQL 分布式配置表与数据库锁协调。 |
| **`RISK-07`** | **CRITICAL** | **`REAL_PRODUCTION_BUSINESS = 0`（零生产实绩、零外发、零跨机 DR、零版权白名单）** | 生产 `apps/server/src/index.ts` 保持 `actionAdapter = undefined`（fail-closed 阻断）；无跨机独立外部单调 `recovery_epoch` 锚与实测 RTO/RPO（`Q-08`/`Q-14`）；`Q-15` 核验版权白名单为 **`0` 份**；无真实客户、无外部计费对账、无第三方安全审计。**根除条件：** 依次完成 M1–M4 全部门禁与 Founder 商业上线书面签批，严禁越级上线。 |

---

## 3. M0 关门与 M1 准入重审触发条件（Re-Audit Trigger Checklist）

仅当以下 **5 项硬前提全部满足**时，方可重新召开 M0 关门与 M1 准入复审（任一项缺失即自动维持 `M0 NOT_CLOSED / DO NOT ENTER M1`）：

1. **Bucket 2 立即项闭环（`M1-G09`）：** Batch 5.4.1 已推送至 `feat/v4-realignment-stage0-m0` 并取得真实新一轮 GitHub Actions **9/9 Checks `completed/success`**；
2. **Bucket 1 M0→M1 准入必签闭环（`M1-G01`, `M1-G02` 阶段 1 `ADR-0044`, `M1-G03`, `M1-G04`, `M1-G05`, `M1-G06`, `M1-G07`；并直接适用 `M1-G10` 条件口径）：** 按 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md) 在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 完成全部 **Wave 1–3 M0→M1 准入必签范围**签批（Wave 1：`Q-13`、`Q-03`、7 份核心 M0/M1 ADR、`SEM-DEP-01..08`；Wave 2：§6 Plan A 或 Plan B 二选一、`ADR-0044`、`Q-07` → `SEM-DEP-09`、`Q-06`、4 项有限配额、`MVP-05`、`MVP-06`；Wave 3：`Q-04`、`Q-10` → `MVP-04`、`Q-15` → `MVP-01` → `MVP-02` → `MVP-03` → `MVP-04`）——其中除 `SEM-DEP-01..09` 外其余全部条款均须由 **Founder 直接签署**；`SEM-DEP-01..09` 最终批准权威同属 **Founder**，依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则**默认由 Founder 直接签署**，或**仅当 Founder 在 `FOUNDER_DECISIONS.md` §2 书面记录具名委派（含 M0 Lead 姓名、日期与范围）时**方可由该 M0 Lead 签署（**未经 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**）。**严格适用 `M1-G10`：** Wave 4 §7 书面外部渠道外发授权**仅在拟议 M1 范围包含真实外部出站派发时为必签前提**；只要代码侧继续维持 `blockUnconfiguredOutboundDispatch: true`（fail-closed 默认阻断），§7 即予延后且**不阻塞 M0→M1 重审**！*(注：M1 执行期范围 `Q-01`/`Q-02`/`Q-05`/`Q-11`、其余 36 份 `ADR-REMAINING`、§7 沙盒 Egress 与 Codex/Embedding 运行时选型亦不阻塞 M0→M1 重审，须在 M1 退出 / 完整 v4.0 基线冻结前完成，除非 Founder 书面覆盖。)*
3. **Bucket 2 签后准入工程项闭环（`M1-G02` 阶段 1, `M1-G05`, `M1-G06`）：** 落盘 `ADR-0044` 与 `OPENAPI.yaml` 并完成关键 M1 API 差异收敛、落盘签署版 `THREAT_MODEL.md`、完成隔离容器活体 Codex 生命周期探测消除 `FD-04`/`G03` `unknown`；
4. **Bucket 3 管理员操作闭环（`M1-G08`）：** 管理员 `zcking2026-cpu` 完成 `.github/BRANCH_PROTECTION.md` 3 步落地与 Mode 1 激活，取得 §7.1 `mode1` `EXIT 0` 并通过 PR 更新状态横幅；
5. **Bucket 4 风险透明度留存：** 重新审查后的准入报告仍完整披露上述未根除的残余风险（特别是 `RISK-01` 在 §6 Plan A 切库前、`RISK-03` 生产 microVM、`RISK-05`/`06`/`07`），严禁任何注水或均分抵消。
