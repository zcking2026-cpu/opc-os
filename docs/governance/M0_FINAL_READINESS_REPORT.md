# OPC OS M0 最终就绪度独立评估报告（M0 Final Readiness Report — Batch 5.4.1）

> ### 版本一致性与验证边界元数据（Batch 5.4.1 — 6-Field Consistency Header）
> - **Audit Baseline SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (`feat/v4-realignment-stage0-m0`)
> - **Last Verified Remote CI SHA:** `d0cd59c99d909fc5b261c6ebb52230a9e6e2389a` (GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645), `app_id: 15368`, `2026-12-09T11:16:26Z–11:25:33Z`, **9/9 Checks `completed/success`**; `.github/workflows/ai-ux-live.yml` zero auto-trigger)
> - **Batch 5.4.1 Pending Push Notice:** Batch 5.4.1 本地安全加固与治理文档同步已于本地提交前验证完成，**尚未推送至远端触发新的 GitHub Actions 运行**；严禁将 `d0cd59c` 的 Run `#48289696645` 宣称为 Batch 5.4.1 新提交的远端 CI 结果。
> - **Evidence Type:** `V0/V1_DESIGN_ONLY` / `STATIC` / `UNIT_MOCK` / `LOCAL_PG16_DOCKER` / `LIVE_PROVIDER_PROBE` (`REAL_PRODUCTION_BUSINESS = 0`)
> - **Verification Time:** `2026-12-09`（远端 git/CI/分支保护实查 `2026-12-09T11:33:23Z`；Batch 5.4.1 本地验证 `2026-12-09`）
> - **Verification Environment:** GitHub Actions `ubuntu-latest`（PG16 + Docker）+ 本地 Windows x64（`Node v24.20.0`, `pnpm 10.34.9`, 一次性 PG `16.16` 容器；非生产库；`opc_dev` 只读复核仍为 `0/129` RLS）
> - **Current Status:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `NOT PRODUCTION-READY` | Founder 签批率 **`0%`（`0/51`）** | 远端 Branch Protection `NOT_ACTIVE`（`protected: false`）

> [!CAUTION]
> # 最终独立评估总裁定（FINAL READINESS VERDICT）
> - **M0 阶段状态：** **`M0 NOT_CLOSED`**（严禁宣告 M0 收口完成）
> - **M1 准入决定：** **`DO NOT ENTER M1`**（严禁启动 M1 正式开发/收口阶段）
> - **反注水与零均分抵消铁律（No Average-Score Offsetting）：**
>   1. 本报告严格基于 `OPC-OS-v4.0.0-draft/specifications/TRACEABILITY_MATRIX.csv`（SHA-256 `bb922857fc189a910f364416384c5aacbebd09ad09d92e25bb745988bf576b51`）对全部 **31** 项 M0 原始需求（`PK00`–`PK03`）逐条独立复评；**每一项 `VERIFIED` 必须具备真实生产代码 + 实测负例/集成测试 + CI 实证，绝不降低验收标准**。
>   2. 尽管工程侧已在 Batch 5.4（远端 Run `#48289696645` 9/9 PASS）及 Batch 5.4.1（本地 `pnpm test:unit` `37/37 文件 487/487 PASS`、`DENY` 审计 Tests A–H `8/8 + 8/8` 含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H、Kernel `readEvents()` 与引号/转义感知多值头脱敏 `5/5`、`403/404` 预言机收口、媒体票据双 Token/非活跃公司实时撤销、暂存 `0011` `pg_temp` 与原子单 `DO` 回滚/Test 11 `F-002` 前向非属主 DBA 与 `NOBYPASSRLS` 属主门禁：专属 PG16 容器 `11/11` + 隔离临时库原型 `1/1` = `12/12 PASS`，权威逐套件实跑详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）取得显著安全进展，**任何高测试通过率、局部安全闭环或平均分，均绝对不能抵消任何一条失败或未签的 M0 硬门禁**（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 签批率 `0/51`、实库 `opc_dev` `0/129` RLS、活体 Codex `unknown`、缺 `THREAT_MODEL.md` / `OPENAPI.yaml` / `Q-10` / `Q-15` 白名单、远端 Branch Protection `protected: false`、Batch 5.4.1 待推送远端 CI）。

---

## 1. M0 全部 31 项原始需求逐项独立评估（`PK00`–`PK03` Full Assessment）

> **单一需求权威锚点：** `OPC-OS-v4.0.0-draft/specifications/TRACEABILITY_MATRIX.csv`（SHA-256 `bb922857fc189a910f364416384c5aacbebd09ad09d92e25bb745988bf576b51`），M0 覆盖 `PK00`–`PK03` 全部 **31** 项需求。本报告沿用严格四态口径（`VERIFIED` / `PARTIAL` / `BLOCKED` / `NOT_STARTED`），与 6 态全量矩阵（[DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md) / [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md)）保持 1:1 可逆映射——6 态中仅存的 1 项 `IMPLEMENTED_UNVERIFIED`（`EVA-EXT-001`）在本评估中**保守归入 `PARTIAL`**，绝不抬升为 `VERIFIED`。

### 1.1 31 项需求按工作包汇总表

| 工作包 | 硬依赖 | 范围摘要 | 总数 | `VERIFIED` | `PARTIAL` | `BLOCKED` | `NOT_STARTED` | 6 态追溯精确映射 |
|---|---|---|---:|---:|---:|---:|---:|---|
| **`PK00`** | `—` | 冻结来源、语义、验收与最小样本（`F28`） | **4** | 0 | 3 | 1 | 0 | `0 / 3 / 0_IMPL_UNVER / 1 / 0 / 0` |
| **`PK01`** | `PK00` | PG 版本、新库 DDL/API/Schema（`001–007→013`）、锁序原型（`F29`） | **13** | 1 | 11 | 1 | 0 | `1 / 11 / 0_IMPL_UNVER / 1 / 0 / 0` |
| **`PK02`** | `PK00` | 沙盒/隔离威胁模型与第三方/供应商/Codex 实探 | **2** | 0 | 1 | 1 | 0 | `0 / 1 / 0_IMPL_UNVER / 1 / 0 / 0` |
| **`PK03`** | `PK00` | 固定评测留出集、静态权重画像与基准（`F27`） | **12** | 0 | 12 | 0 | 0 | `EVA-EXT-001` 从 `IMPLEMENTED_UNVERIFIED` 保守归入 `PARTIAL`（6 态：`0 / 11 / 1 / 0 / 0 / 0`） |
| **M0 合计** | **`PK00`–`PK03`** | **全部 31 项 M0 原始需求** | **31** | **1** *(3.2%)* | **27** *(87.1%)* | **3** *(9.7%)* | **0** *(0.0%)* | **严格达标率：`1 / 31 = 3.2%`（仅 `REV-004`）** |

### 1.2 全部 31 项逐条独立审计表（代码 + 测试 + CI 实证与精确缺口）

| # | Req ID | 来源包 (`P` 级) | 原始需求摘要（Verbatim v4.0） | 独立评定 | 真实代码 + 测试 + CI 实证（截至 Batch 5.4.1） | 尚未满足 / 阻塞关闭原因 |
|---:|---|---|---|---|---|---|
| 1 | **`HND-001`** | `PK00` (`P1`) | 原始经营方向：AI-native OPC 经营媒体/内容/产品/软件/工具；全面预先设计而非首版全建 | **`PARTIAL`** | 分阶段实现 M1–M7 核心包与 Founder Console；Batch 5.4 远端 CI Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)（`d0cd59c`）9/9 `completed/success`。 | `OPC-OS-v4.0.0-draft` 宪法、`ADR-0001..0043` 与 MVP 商业契约（[FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §1/§3/§4）全部未签（`0/51`）。 |
| 2 | **`SPEC-M001`** | `PK00` (`P1`) | 愿景、宪法与人类主权工程契约 | **`PARTIAL`** | `CommandBus` 权限/SoD/预算硬顶/缺席挂起 `WAITING_APPROVAL` + `GET /api/approvals/history`（`approval-history-api.test.ts` 5/5 于 Run `#48289696645` PASS）+ Batch 5.4.1 `DENY` 审计 Tests A–H（`batch5-deny-audit-security.test.ts` 本地 `8/8 PASS`，`EV-17`）与媒体流票据即时 Token 撤销验证。 | 正式宪法、止损熔断数值（`MVP-06`）与缺席预授权边界（`MVP-08`）未获 Founder 书面签批。 |
| 3 | **`FD-01`** | `PK00` (`P0`) | 底层依赖图及 56 领域映射 | **`PARTIAL`** | Monorepo 8 包无环编译通过（Run `#48289696645` `typecheck` 46s PASS）；301/301 追溯矩阵（[DESIGN_TO_CODE_TRACEABILITY.md](./DESIGN_TO_CODE_TRACEABILITY.md)）100% 映射。 | 缺少自动化 CI 校验脚本对照 v4.0 `FOUNDATION_DAG.yaml` / `COVERAGE.csv` 校验 `FG-01..30` / `A01..A56` 边界。 |
| 4 | **`AUD-01`** | `PK00` (`P0`) | 活动基线单一权威、来源和历史归档 | **`BLOCKED`** | Stage 0 已完成设计包哈希盘点与 `CONF-V4-01..09` 登记；[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 锚定 3 跳上游 SHA-256 溯源。 | **硬阻塞（统一 M0→M1 准入必签范围，最终批准权威归属 Founder）：** 须先签批 Wave 1–3 必签范围——Wave 1：`Q-13`、`Q-03`（`11/16`）、7 份核心 M0/M1 ADR（`ADR-0011/0012/0016/0031/0032/0035/0043`）、`SEM-DEP-01..08`；Wave 2：§6 RLS 方案 A/B（二选一）、`ADR-0044`、4 项有限配额、`Q-07` → `SEM-DEP-09`、`Q-06`、`MVP-05`/`06`；Wave 3：`Q-04`、`Q-10`、`Q-15`、`MVP-01..04`；其中 `SEM-DEP-01..09` 依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则默认由 Founder 直接签批，仅当 Founder 在 §2 书面具名委派（含 M0 Lead 姓名、日期与范围）时可由该 M0 Lead 签批（无书面委派的 M0 Lead 签字对 M0→M1 准入无效）。*(注：`Q-01`、`Q-02`、`Q-05`、`Q-11`、其余 36 份 `ADR-REMAINING`、§7 沙盒 Egress 确认与 Codex/Embedding 选型归属 **M1 执行期范围**，不阻塞 M0→M1 准入，但须在 M1 退出 / 完整 v4.0 基线冻结前完成，除非 Founder 书面覆盖。)* |
| 5 | **`DOC-001`** | `PK01` (`P1`) | 保留历史与来源：八份可编辑 Markdown，明确用户/建议/待验证 | **`PARTIAL`** | 完整保留分阶段历史治理记录与 `EV-01`–`EV-17` 证据链，不覆盖不伪造。 | 早期阶段文档缺显式 U/D/V 标注；`Q-01` 早期转录与 `Q-02` `WGT-R-*` 重建别名待 Founder 书面确认。 |
| 6 | **`HND-028`** | `PK01` (`P0`) | 统一契约错误时间迁移：14 错误码；六时间；Schema 兼容旧 Run；代码回滚不等于数据回滚 | **`PARTIAL`** | Run `#48289696645` `migrations`（38s，11/11 迁移 SHA-256 账本 + 幂等重放）PASS；Batch 5.4.1 暂存 `0011` 无损原子回滚 + `GAP-RLS-02` 属主守卫与 `pg_default_acl` 自校验 + Test 11 `F-002` 前向门禁（`batch5-rls-migration-readiness.test.ts` `11/11 PASS`，`EV-17`）。 | 未与 v4.0 14 码 `ERROR_CODES.md` 逐一映射，缺 6 时间字段全表审计与机器可读 `OPENAPI.yaml`/JSON Schema。 |
| 7 | **`HND-041`** | `PK01` (`P1`) | 覆盖与审查：32 领域矩阵/六专业审查/返工风险/持续 `ARCHITECTURE_GAPS` | **`PARTIAL`** | 持续维护 [ARCHITECTURE_GAP_REGISTER.md](./ARCHITECTURE_GAP_REGISTER.md)、[API_AUTHORIZATION_MATRIX_AUDIT.md](./API_AUTHORIZATION_MATRIX_AUDIT.md) 与本报告并接受多轮 CrossVerify 交叉审查。 | v4.0 `GAP-01..55` 仍处于 `OPEN`；PR 侧尚无自动门禁强制校验 32 领域覆盖。 |
| 8 | **`HND-042`** | `PK01` (`P0`) | 文档可追溯与边界：编号/来源/优先级/设计实现验收/不编造原文不称已实现 | **`PARTIAL`** | 301/301 需求与 44/44 API 均具 `file:line` 索引；`batch5-api-auth-matrix.test.ts` Test 7 程序化锁步校验嵌入 YAML 摘要与统计一致性（Run `#48289696645` PASS）。 | 未形成全分支自动门禁；远端 GitHub Branch Protection 实查仍为 `NOT_ACTIVE`（`protected: false`）。 |
| 9 | **`SPEC-M029`** | `PK01` (`P0`) | 统一数据模型、API 与事件契约工程契约 | **`PARTIAL`** | `CommandBus` 幂等回执、不可变 Outbox、SSE 脱敏与 Token 撤销断流、及 Batch 5.4.1 **Kernel `readEvents()` 脱敏**（`packages/kernel/src/services/events.ts:579` + `packages/shared/src/redaction.ts` 含多值头与 Round-2 `F-003` 引号/转义感知 Digest `]`/`}` 脱敏 + `packages/shared/test/redaction.test.ts` `5/5 PASS`，`EV-17`）均已验证。 | `replanTask` 仍直写 `opc.plan_version`；`opc.inbox_receipt` 为死表；零 `OPENAPI.yaml`；44 API 中 **`28 PARTIAL`**（含 `CreateTask` 全局主键 `409` 残余）+ `3 NOT_STARTED`。 |
| 10 | **`REV-004`** | `PK01` (`P0`) | 核心数据模型及版本/事务约束 | **`VERIFIED`** | **真实代码 + 测试 + CI 全闭环**：11/11 迁移（129 `opc.*` 表 / 499 复合租户 FK / CAS / 50 表 `protect_immutable_fact()` / `event_seq` / 11 步锁序）通过 Run `#48289696645` `migrations` 与 M1–M7 全部 39 套 PG16 集成套件；Batch 4A v4.0 13-SQL 探针 **13/13 PASS**（97 表 / 97/97 RLS / 69-28-60 差异）；Batch 5.4.1 129 表暂存 `0011` RLS + `GAP-RLS-01/02/06/07b` + 原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁（专属 PG16 容器 `11/11` + 隔离临时库原型 `1/1` = **`12/12 PASS`**，`EV-17`）。 | 核心数据模型与版本/事务约束本身已在 M0 达标；实库 `opc_dev` RLS 切换单列于 `G02`/`H14`/`M1-G04`（Founder §6 阻塞），`SEM-DEP-06`/`07` 签字单列于 `AUD-02`。 |
| 11 | **`ENG-007`** | `PK01` (`P0`) | 最小机器可读接口与数据库契约 | **`PARTIAL`** | PG16 DDL 迁移稳定；19 处 `.strict()` 校验（17 顶层 + 2 嵌套 Schema）与 44 入口审计为 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（Run `#48289696645` 历史 `14/27/0/3` 经 Batch 5.4.1 诚实下调 `CreateTask` + `403/404` 预言机收口本地 PASS）。 | 仓库仍无 `OPENAPI.yaml` / JSON Schema 契约文件；REST `/api/*` 与 44 入口权限名对齐待 `ADR-0044`。 |
| 12 | **`ENG-008`** | `PK01` (`P0`) | 开发包 DAG 及里程碑追溯 | **`PARTIAL`** | [IMPLEMENTATION_STATUS.md](./IMPLEMENTATION_STATUS.md) 完成全部 29 个工作包（`PK00–PK17`, `LP05–LP15`）逐包聚合对齐。 | 代码目录与历史 Phase 0–7 里程碑结构不同于 v4.0 `DEVELOPMENT_DAG.yaml`，缺自动 CI DAG 校验器。 |
| 13 | **`AGX-001`** | `PK01` (`P0`) | 多对象 Agent 生命周期及联合状态 | **`PARTIAL`** | `CREATED` 拦截与回滚后 `DENY` 审计 + `#36 TransitionManifest`（全 6 路由）与 `#37 TransitionIdentity` 实时 HTTP 全生命周期闭环（`batch5-api-auth-matrix.test.ts` Tests 10–11，Run `#48289696645` PASS）+ Batch 5.4.1 `GAP-RLS-07b` `resolve_bearer_token_rls` 增加 `agent_lifecycle = 'ACTIVE'` 纵深校验。 | HR `TRIAL` 试用 Agent 仍以 `CREATED, active=false` 且 0 授权创建（`trial_envelope_id` 未消费）；缺少 `opc.agent_session` 实体。 |
| 14 | **`AGX-015`** | `PK01` (`P0`) | 配置与会话持久化候选迁移 | **`PARTIAL`** | `0002_m2_org_and_hr.sql` 与 `0009_founder_threads_and_media.sql` 于 Run `#48289696645` `migrations` PASS；`docs/migrations/0011_rls_candidate/` 暂存 129 表 RLS 候选与回滚。 | 缺 v4.0 `opc.agent_session` 表；实库 `opc_dev` 仍 `0/129` RLS（§6 阻塞）；Manifest 缺 `allowedModels`/`memoryScopes`/`executionTiers`。 |
| 15 | **`FD-02`** | `PK01` (`P0`) | 身份唯一权威和 Run 配置固定迁移 | **`PARTIAL`** | 复合 `(company_id, id)` FK、`principal.agent_lifecycle`、实时 DB Manifest 工具守卫、Batch 5.4.1 媒体流票据绑定 `api_token.id` + `revoked_at IS NULL` 即时 `401` 撤销及隔离 PG16 129 表 RLS 演练（`11/11` 专属容器 + `1/1` 隔离临时库 = `12/12 PASS`，`EV-17`）。 | 实库 `opc_dev` 仍无非特权角色与强制 RLS（§6 阻塞）；`H11` 多层策略交集与 Manifest 模型/记忆/执行层上限尚未在运行态全强制。 |
| 16 | **`FD-03`** | `PK01` (`P0`) | Agent 命令和端口统一契约 | **`PARTIAL`** | 18 收敛 `CommandBus` 命令 + Batch 5.4.1 `DENY` 审计 Tests A–H `8/8 + 8/8`（并发隔离/Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G、嵌套回滚、HTTP/域目标保留、写入失败 fail-closed `DeniedAuditPersistenceError` HTTP `500`、按传播链原始值去重与 Round-2 `F-002` `hasExplicitlyStagedTxDenial` Test H + 脱离 Promise 免疫，`EV-17`）+ **`13/44 VERIFIED`** API（`CreateTask` 因不可变全局 PK `409` 下调至 `PARTIAL`）。 | 零 `OPENAPI.yaml`；7 项管理命令无 HTTP 路由；3 项 v4.0 操作（`CreateSession`、`TransitionSession`、`CloseEnvelope`）为 `NOT_STARTED`。 |
| 17 | **`AUD-02`** | `PK01` (`P0`) | 基础切片显式契约与后置综合验收 | **`BLOCKED`** | 已备齐 v4.0 13-SQL 探针（13/13）、暂存 `0011` RLS（专属容器 `11/11` + 隔离临时库原型 `1/1` = `12/12`）、`FT-01..09`（9/9）、44-API 审计（**`13/28/0/3`**）及 `DENY` Tests A–H（`8/8 + 8/8`，`EV-17`）。 | **硬阻塞**：待依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则完成 `SEM-DEP-01..08`（Wave 1）及紧随 `Q-07` 的 `SEM-DEP-09`（Wave 2）签批（**默认由 Founder 直接签批**，仅当 Founder 在 §2 书面具名委派[含 M0 Lead 姓名、日期与范围]时可由该 M0 Lead 签批，**无 Founder 书面委派的 M0 Lead 签字对 M0→M1 准入无效**）、补立/签批 `ADR-0044` 闭环 `H04` OpenAPI，并获 Founder §6 拍板 `H14` RLS 路径。 |
| 18 | **`REV-005`** | `PK02` (`P0`) | 正式威胁模型及隔离原型 | **`PARTIAL`** | Run `#48289696645` `docker-sandbox` PASS（6/6 隔离、`--network=none --read-only --cap-drop=ALL`）、`ExternalMcpManager` 23 项 env 白名单/2PC 持久化、Batch 5.4.1 暂存 `0011` `pg_temp` 防提权与 `11/11 + 1/1 = 12/12` 强制 RLS 演练及 `DENY`（`8/8 + 8/8`）/预言机/媒体票据安全闭环（`EV-17`）。 | 缺少 Founder 签署版 `THREAT_MODEL.md`（`Q-07`）；默认 Docker 共享内核未被证明为防逃逸强隔离（缺 microVM 评估结论）；`LocalExternalMcpConfigStore` 锁仅限单机本地文件系统；实库 `opc_dev` 仍 `0/129` RLS（§6）。 |
| 19 | **`FD-04`** | `PK02` (`P0`) | 第三方依赖与隔离/供应商实际探测 | **`BLOCKED`** | 已完成 `probe:phase0`（Magpie 活体模型 + Docker 6/6 + 离线 `--network=none --read-only` `codex-cli 0.172.0` 健康与参数盘点，`EV-06`/`EV-09`）。 | **硬阻塞**：受 `Q-04`/`Q-07` 阻塞，`opc-local/codex:0.172.0-linux-x64` 活体 `CodingRuntimePort` 生命周期（`start`..`cleanup`）仍严格保持 **`unknown`**。 |
| 20 | **`WGT-R-008`** | `PK03` (`P1`) | 质量感知与独立验收 | **`PARTIAL`** | `VerifyStep` SoD（`producer !== verifier`）、返工结算、base-auth-first 与跨租户 `404` 齐平在 PG16 与 Run `#48289696645` PASS。 | 仅 T0 有自动独立验收，非 T0 停在 `PENDING_REVIEW` 待人工；冻结留出 Rubric 仅覆盖 M3 单一合成夹具。 |
| 21 | **`WGT-R-010`** | `PK03` (`P1`) | 权重更新置信度与漂移 | **`PARTIAL`** | Wilson 下界、冷启动与漂移回滚通过 `m6-routing-calibration.test.ts`（Run `#48289696645` PASS）。 | 100% 为 HTTP 孤岛，与 `background-runtime.ts` 实时执行链零连接，无在线漂移反馈闭环。 |
| 22 | **`INT-009`** | `PK03` (`P1`) | 权重置信度管理 | **`PARTIAL`** | Wilson 置信区间与样本量追踪通过单测与 PG16 HTTP 集成测试。 | 实时 Worker 与模型路由从未消费置信区间或冷启动未知标记。 |
| 23 | **`SCH-EXT-002`** | `PK03` (`P1`) | 端到端质量预算 | **`PARTIAL`** | `transitionTask` 在 PG16 强制全部活跃步骤达 `SUCCEEDED+PASS` 方可转 `COMPLETED`。 | 缺少针对根任务 `acceptance_criteria` 的独立根级证据综合验收器。 |
| 24 | **`EVA-EXT-001`** | `PK03` (`P2`) | Agent 及资产贡献归因 | **`PARTIAL`** *(6 态 `IMPLEMENTED_UNVERIFIED` 保守映射)* | `getPerformanceAttributionView`、`POST /api/revenue/attribution` 与 Console 视图已通过合成 PG16 HTTP 测试（`m4-revenue-and-performance.test.ts`，Run `#48289696645` PASS）。 | 零真实商业运营数据集与反事实归因实证（`Q-12`/`REAL_PRODUCTION_BUSINESS = 0`）；严禁因合成测试抬升为 `VERIFIED`。 |
| 25 | **`EVA-EXT-002`** | `PK03` (`P1`) | 延迟经营反馈 | **`PARTIAL`** | 不可变 `commercial_fact` 与追加式 `commercial_reconciliation` 延迟对账通过 PG16 HTTP 测试。 | 纯人工 HTTP 入口，未回流路由/权重评测，无真实支付 Webhook。 |
| 26 | **`EVA-EXT-003`** | `PK03` (`P1`) | 评测覆盖与样本偏差管理 | **`PARTIAL`** | 失败项保留于分母且 Wilson 区间计算在 M3/M6 集成测试通过。 | **`Q-10` 未裁决**：缺少预注册分层样本量、统计检验力规则与非异常随机抽检采样器。 |
| 27 | **`HND-019`** | `PK03` (`P1`) | 权重评测与治理：独立验证抽检/偏差区间/留出集/延迟反馈/防震荡 | **`PARTIAL`** | M3/M4/M6 单项评测与校准服务均在 PG16 与 Run `#48289696645` 通过。 | 缺少实时运行态反馈环、随机抽检器及 Founder 预注册 `Q-10` 留出集统计方案。 |
| 28 | **`HND-033`** | `PK03` (`P1`) | 测试与批量影响：内核不变量与全层测试体系 | **`PARTIAL`** | Batch 5.4 远端 CI Run `#48289696645` **9/9 PASS**（含 39 文件 M1–M7、20/20 `ui-e2e`、20 文件 shard 1）；Batch 5.4.1 新增 `bus-denied-audit.test.ts`（`8/8`）、`redaction.test.ts`（`5/5`）与 `batch5-deny-audit-security.test.ts`（`8/8`）并接入 CI，本地 `pnpm test:unit` **37/37 文件 487/487 PASS**、`batch5-rls-migration-readiness.test.ts` **11/11** + `m0-rls-isolation-prototype.test.ts` **1/1** = **12/12 PASS**（全仓 **`108` 套追踪测试/规格文件**，**`61/61` 集成测试全入 CI**，shard 1 扩至 21 文件，权威详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）。 | Batch 5.4.1 待推送触发远端 CI；默认 CI 自动化活体模型 E2E 仍为 **`0`**；无属性/压测/混沌测试；缺实库非特权 RLS 回归；**`REAL_PRODUCTION_BUSINESS = 0`**。 |
| 29 | **`HND-038`** | `PK03` (`P1`) | 对照与性能口径：A/B/C 对照、故障注入基线、数字示例非实测 | **`PARTIAL`** | 合成 PG16 A/B/C 框架测试与显式 `FT-01..09`（9/9）在 Run `#48289696645` 通过。 | `experimentArmRunner`/`Evaluator` 未在 `apps/server/src/index.ts` 生产接线；缺 `Q-10` 预注册 Rubric/样本量与 `Q-15` 合法商业数据源。 |
| 30 | **`SPEC-M025`** | `PK03` (`P1`) | 独立评测、抽检与端到端验收工程契约 | **`PARTIAL`** | 留出集隔离与 `producer !== verifier` SoD 在 PG16+Docker 验证通过。 | 缺少非异常随机抽检器、非 T0 自动独立验收 Agent 与根级遗漏检查。 |
| 31 | **`AGX-011`** | `PK03` (`P0`) | 20 维能力基准、来源与画像版本 | **`PARTIAL`** | `opc.capability_profile_metric` 表与指标守恒校验在 PG16 测试通过。 | 缺少标准化 20 维 Agent 能力基准评测集、溯源评测脚手架与运行态实时消费。 |

---

## 2. M0 硬门禁矩阵与 Batch 5.4 / 5.4.1 安全实证审查（Zero Average-Score Offsetting）

### 2.1 M0 全部硬门禁状态矩阵

| 门禁 ID | 门禁目标 | 当前判定 | 已核验实证（含 Run `#48289696645` & Batch 5.4.1 本地） | 仍阻断关闭的精确硬缺口 |
|---|---|---|---|---|
| **`G01`** | 新库迁移序列、表/FK/不变量与 v4.0 13-SQL 探针 | **`PASS` *(技术探针)* / `PARTIAL` *(正式收敛)*** | Run `#48289696645` `migrations`（38s，11/11 迁移、129 表、499 FK、`0` 未授权 `0011_*`）PASS；v4.0 13-SQL 临时库 **13/13 PASS**（97 表、97/97 RLS、69/28/60 差异）。 | Founder §6 未签前严禁晋升 `0011_*` 至活跃 `migrations/`；签批后按 Plan A（M1 加固阶段）或 Plan B（M2/Prod 前）执行协调晋升。 |
| **`G02`** | 非 `SUPERUSER` / `NOBYPASSRLS` + 强制 PG RLS 租户隔离 | **`BLOCKED`** *(演练 `12/12 PASS`；§6 未签)* | Batch 5.4.1 实跑 **`batch5-rls-migration-readiness.test.ts`（专属一次性 PG16 容器 `11/11 PASS`）+ `m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 `1/1 PASS`，零触碰 `opc_dev`）= `12/12 PASS`**（全 129 表隔离、10 发现函数、`GAP-RLS-01/02/06/07b`、原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁、含 `0011` `opc_recovery` DR，详见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）。 | `opc_dev` 仍 **`0/129` 表开 RLS**、仅超级用户 `opc`。§6 未签前 `M1-G04` 严格 `BLOCKED`；签批后仍须完成 4 入口重构（`105` `*.query` [`d0cd59c` 历史基线 `103` + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；含 `background-runtime.ts` `67` 处 (4 多行含写 `:8819`)]、`35` `withTransaction`、`evolution-pipeline.ts:3866-3946`）与 `GAP-RLS-03`。 |
| **`G03`** | 外部模型供应商与 Codex 编码运行时真实能力探测 | **`BLOCKED`** *(活体 Codex `unknown`)* | Magpie 活体模型探针 + 离线 `--network=none --read-only` `codex-cli 0.172.0` 健康与参数盘点 PASS（`EV-06`/`EV-09`）。 | 活体 `CodingRuntimePort` 生命周期（`start`..`cleanup`）仍严格 `unknown`，待 Founder 签批 `Q-04` 与 `Q-07`。 |
| **`G04`** | 沙盒硬隔离实测与正式威胁模型 | **`PARTIAL`** *(Docker 6/6 PASS；威胁模型未签)* | Run `#48289696645` `docker-sandbox`（29s，6/6 隔离、`--network=none --read-only --cap-drop=ALL`）PASS；`ExternalMcpManager` 23 项 env 白名单与单租户 raw stdio opt-in。 | 缺签署版 `THREAT_MODEL.md` 与 `Q-07` 非信任代码强隔离决策（默认 Docker 共享内核 != microVM）。 |
| **`E01`** | 干净数据库 DDL 与版本迁移可执行性 | **`PASS` *(隔离临时库)* / `PARTIAL` *(正式 `0011`)*** | Run `#48289696645` `migrations` PASS + v4.0 13-SQL `13/13 PASS` + `0011` 候选与回滚 `11/11`（专属容器，含原型 `1/1` 合计 `12/12 PASS`，`EV-17`）。 | 正式 `migrations/0011_rls_non_superuser.sql` 晋升受 Founder §6 阻塞。 |
| **`H04`** | 44 入口强类型机器可读 OpenAPI / 命令契约 | **`BLOCKED`** | 19 处 `.strict()` Schema 校验 + 44 入口实码审计 **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**。 | 零 `OPENAPI.yaml`；缺少 Founder 签批 `ADR-0044` 裁决映射策略与 3 项 `NOT_STARTED` 范围。 |
| **`H14`** | 实库全表非特权 `FORCE RLS` 与连接池隔离 | **`BLOCKED`** *(暂存 `12/12 PASS`；§6 未签)* | 专属 PG16 容器 `11/11` + `withIsolatedTestDb` 原型 `1/1` = `12/12 PASS`（含 `max: 1` 连接池 `pg_backend_pid()` GUC 复位、精确 GUC `app.company_id`、`GAP-RLS-01/02/06/07b`、原子单 `DO` 回滚与 Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁，`EV-17`）。 | 实库 `opc_dev` 仍 `0/129` RLS；待 Founder §6 拍板后按 Plan A（M1 退出）或 Plan B（M2/Prod 前）完成实库切库。 |
| **`API-01`–`API-04`** | 44 入口服务端授权、租户边界、SoD、脱敏与 `DENY` 审计 | **`PARTIAL`** *(安全加固深度推进；契约/实库待闭环)* | **`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`**（Batch 5.4 Run `#48289696645` 历史 `14/27/0/3` 经 Batch 5.4.1 诚实下调 `CreateTask` 至 `PARTIAL`）+ Batch 5.4.1 本地闭环：`DENY` Tests A–H `8/8 + 8/8`（含 Round-2 `F-001` `ACTIVE_COMMAND_CAPTURE_ALS` Test G 与 `F-002` `hasExplicitlyStagedTxDenial` Test H）、Kernel `readEvents()` 与引号/转义感知多值头脱敏 `5/5`（Round-2 `F-003`）、`403/404` 预言机收口、媒体票据双 Token/非活跃公司实时撤销（`401`），见 `EV-17`。 | 阶段 1（`M1-G02`）：缺 `ADR-0044`、`OPENAPI.yaml`、关键 M1 路由/SoD/全局主键收敛与 3 项 `NOT_STARTED` 定界；阶段 2：需在 §6 实库 RLS 切库后复验。 |
| **`FG-27`** | `PK03` 固定评测留出集与静态权重基线 | **`PARTIAL`** | 合成留出夹具与 M3/M6 评测套件通过 Run `#48289696645`。 | 缺 Founder 预注册 `Q-10` 留出领域、样本量、非劣效边界与 20 维基准。 |
| **`FG-28`** | `PK00` 来源、语义、验收与最小样本冻结 | **`BLOCKED`** | 冲突台账（`CONF-V4-01..09`）与全量 51 项波次计划已备齐。 | M0→M1 准入必签 Wave 1–3（`Q-13`/`Q-03`/7 份核心 M0/M1 ADR/`ADR-0044`/`Q-10`/`Q-15`/`MVP-01..06` 等）签批率 `0%`（`Q-01/02/05/11` 与其余 36 份 `ADR-REMAINING` 归属 M1 执行期，须在 M1 退出 / 完整 v4.0 基线冻结前完成）。 |
| **`FG-29`** | `PK01` PG 版本、DDL/Schema 与锁序原型 | **`PARTIAL`** | PG 16.16、`0000..0010`、13-SQL 探针、`FT-01..09` 与锁序测试全部 PASS。 | `ADR-0011`/`0016` 尚未由 Founder 书面签批；`SEM-DEP-01..09` 尚未依 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §2 唯一签批规则完成有效签批（默认由 Founder 直接签批，仅在 Founder 于 §2 书面具名委派[含日期与范围]时可由该 M0 Lead 签批，无书面委派的 M0 Lead 签字无效）。 |
| **Remote Branch Protection** | GitHub 远端受保护分支防绕过与 9/9 CI 锁定 | **`BLOCKED`** *(管理员操作)* | [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 于 `2026-12-09T11:33:23Z` 完成实时 REST + 认证 `github` MCP 核验并交付可执行 Option A/B 与 3 步落地剧本。 | 远端全部 4 条分支实查仍为 **`protected: false` / `rulesets: []`**，且 `.github/workflows/ci.yml` 尚未落地至 `main` / `fix/core-reliability-remediation`。 |
| **Batch 5.4 Remote CI** | `d0cd59c` 远端 GitHub Actions 9/9 全绿基准 | **`PASS` *(仅针对 `d0cd59c`)*** | GitHub Actions Run [`#48289696645`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48289696645)（`d0cd59c99d909fc5b261c6ebb52230a9e6e2389a`, `app_id: 15368`, `2026-12-09T11:16:26Z–11:25:33Z`）：**9/9 Checks `completed/success`**；`.github/workflows/ai-ux-live.yml` 零自动触发。 | 仅覆盖 Batch 5.4（`d0cd59c`）；**不可冒充 Batch 5.4.1 远端 CI**。 |
| **Batch 5.4.1 Security & CI Sync** | Batch 5.4.1 本地安全加固推送与远端 9/9 复验 | **`PARTIAL` *(本地验证通过；待推远端 CI)*** | 本地新增 `bus-denied-audit.test.ts`（`8/8`）、`redaction.test.ts`（`5/5`）、`batch5-deny-audit-security.test.ts`（`8/8`，Tests A–H）及 `batch5-rls-migration-readiness.test.ts`（`11/11`，Tests 9–11；含原型 `1/1` 合计 `12/12`），`pnpm test:unit` **37/37 文件 487/487 PASS**，CI shard 1 扩至 21 文件（`61/61` 集成全入 CI，`108` 套追踪测试/规格文件，逐套件实跑详单见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）。 | 须推送 Batch 5.4.1 提交并实测取得新一轮 GitHub Actions **9/9 `completed/success`**（`M1-G09`）。 |

### 2.2 Batch 5.4.1 安全加固实证清单（本地提交前已验证，待推送远端 CI — 逐套件实跑见 [IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`）

| 加固项 | 修改/新增核心代码与测试路径 | 闭合的安全缺陷与实证要点 |
|---|---|---|
| **1. `DENY` 审计并发隔离与 fail-closed 持久化（Tests A–H，`8/8` 单测 + `8/8` PG16/HTTP + Round-2 `F-001`/`F-002`）** | `packages/kernel/src/bus.ts`、`packages/kernel/src/index.ts`、`packages/kernel/src/services/quota-queue.ts`、`packages/operations/src/proactive-and-attention.ts`、`packages/org/src/lca-router.ts`、`apps/server/src/mcp-routes.ts`、`packages/kernel/test/bus-denied-audit.test.ts`（**8/8**）、`tests/integration/batch5-deny-audit-security.test.ts`（**8/8**）、`.github/workflows/ci.yml` | **Test A：** 双公司多主体 `Promise.all` 并发拒绝零跨租户/跨主体污染；**Test B：** 嵌套 `executeWithDeniedAudit` / `bus.execute` 回滚外层业务写且内层成功保留外层暂存项；**Test C：** HTTP 多层 `FORBIDDEN`/SoD 及 `updateProviderAccountVersionTag` / `enqueueAttentionItem` 领域目标保留（含 `mcp-routes.ts` `deniedAuditTarget`）；**Test D：** `opc.audit_log` 写入故障时回滚业务写、抛 `DeniedAuditPersistenceError` 并返回不泄 SQL 的 fail-closed HTTP `500 INTERNAL_ERROR`；**Test E & Test F：** 嵌套重抛错误严格去重为 1 条 `DENY` + 按传播链原始值去重且对已结算后的脱离 Promise 免疫；**Test G（Round-2 `F-001`）：** `ACTIVE_COMMAND_CAPTURE_ALS` 隔离共享同一 `executeWithDeniedAudit` 的同主体重叠 `Promise.all` 命令；**Test H（Round-2 `F-002`）：** 内层捕获嵌套原始值拒绝后 `hasExplicitlyStagedTxDenial` 优先落账外层显式暂存拒绝同时保持未变重抛去重。已写入 `.github/workflows/ci.yml`（shard 1 = `21` 文件，全仓 `61/61` 集成全入 CI）。 |
| **2. Kernel `readEvents()` 脱敏与共享红线规则（`5/5 PASS`，含 Round-2 `F-003`）** | `packages/kernel/src/services/events.ts:579`、`packages/shared/src/redaction.ts`、`packages/shared/test/redaction.test.ts`（**5/5**） | 将 `sanitizeEventPayloadForPublicView(row.payload_json)` 下沉至内核 `readEvents()` 返回路径（不仅限 HTTP SSE 封装层），覆写裸 `token`、`*Token/*Secret`、`x-api-key`、多值 `Authorization`/`Cookie`/`Set-Cookie` 全值脱敏、**Round-2 `F-003` 引号/转义状态感知防 `]`/`}` 截断脱敏（并在 `batch5-api-auth-matrix.test.ts` Section 9 直接核验 Kernel `readEvents()`）**、`jwt`、PEM 私钥与 URL 凭据，同时完整保留 `paramsHash`、UUID、`credentialRef` 与 token 计数指标。 |
| **3. `403/404` 存在性预言机收口与 `CreateTask` 诚实降级** | `apps/server/src/founder-desk-routes.ts`、`apps/server/src/founder-threads-routes.ts`、`packages/kernel/src/services/actions.ts`、`packages/kernel/src/services/waits.ts`、`packages/org/src/lca-router.ts`、`tests/integration/batch5-api-auth-matrix.test.ts`（**12/12**） | 闭合 `StopCompany`、`ProposeBlueprint`、`TransitionBlueprint`、`CompileManifest`、`ValidatePlan`/`ActivatePlanRevision`、`registerWaitInsideTx` `wait_anchor` 及 Founder Desk/Threads 路由在“无权限同租户 vs 跨租户 vs 不存在”下的 `403+DENY` 齐平与“有权限跨租户 vs 不存在”下的字节级 `404` 齐平；同时按零未解授权边界差额标准将 `CreateTask` (`#1`) 诚实降级为 `PARTIAL`（`13 VERIFIED / 28 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`）。 |
| **4. 媒体流 `?ticket=` 实时 Token 撤销与非活跃公司保护（含 Round-2 `F-005`）** | `apps/server/src/founder-threads-routes.ts:1935-2000`、`tests/integration/batch5-api-auth-matrix.test.ts` | 媒体流签名票据载荷绑定签发 `opc.api_token.id`（`${companyId}:${principalId}:${tokenRow.id}:${attachmentId}:${expMs}`），兑换 `GET /api/media/:id/content?ticket=` 时实时校验该 `opc.api_token` `revoked_at IS NULL`、有效期及 `company.status = 'ACTIVE'`——含 **Round-2 双 Token 隔离与非活跃公司回归**（吊销 Token A 即时返回 **`401 UNAUTHORIZED`** 而不误伤同主体 Token B，且非活跃公司即时拒收 `401`）；同时验证 `POST /api/media/:id/stream-ticket` 无权限探测三态一致返回 `403+DENY`。 |
| **5. 暂存 `0011` RLS `pg_temp` 防提权、原子单 `DO` 回滚与属主/`NOBYPASSRLS` 门禁（`11/11 + 1/1 = 12/12 PASS`）** | `docs/migrations/0011_rls_candidate/0011_rls_non_superuser_candidate.sql`、`docs/migrations/0011_rls_candidate/0011_rls_non_superuser_rollback.sql`、`tests/integration/batch5-rls-migration-readiness.test.ts`（专属一次性 PG16 容器 **11/11**）+ `tests/integration/m0-rls-isolation-prototype.test.ts`（`withIsolatedTestDb` 隔离临时库 **1/1**） | **`GAP-RLS-01`：** 全 12 个候选 RLS 函数强制 `SET search_path = pg_catalog, pg_temp` + 显式 `pg_catalog.*`/`opc.*` 限定 + Section 8 `proconfig` 门禁 + `REVOKE TEMP`，阻断 `pg_temp` 域/类型遮蔽提权；**`GAP-RLS-07b`：** `opc.resolve_bearer_token_rls` 增加 `agent_lifecycle = 'ACTIVE'` 纵深校验；**原子单 `DO` 回滚 + Test 11 `F-002` 前向非属主 DBA / `NOBYPASSRLS` 属主门禁（`GAP-RLS-02`）：** 回滚脚本以单 `DO` 块原子执行并校验 `current_user == schema opc owner` 与 Section 6 `pg_default_acl` 零残留，正向脚本拒绝非属主 DBA 并在 Section 8 拒绝 `NOBYPASSRLS` Schema 属主；**`GAP-RLS-06`：** 验证 `opc_recovery` 调用全部 11 个 `SECURITY DEFINER` 函数均返回 `42501`。`opc_dev` 保持零触碰（`0/129` RLS）。 |

---

## 3. 证据分级纪律与绝不均分抵消原则（Anti-Gaming & Evidence Boundary）

| 证据层级 | 当前覆盖现状 | 严禁越级宣称红线 |
|---|---|---|
| **`V0/V1_DESIGN_ONLY`** | `OPC-OS-v4.0.0-draft` 494 文件规范与 `*_reference.py`（303 参考检查） | 严禁将草案或内存参考脚本宣称为运行态安全门禁 |
| **`STATIC`** | `pnpm typecheck`（**EXIT 0**）、`pnpm verify:console`（**4/4 文件 35/35 PASS**）、44 入口静态盘点、129 表与 4 入口（`105` [`d0cd59c` 历史基线 `103` + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`]/`35`/`1`）代码扫描 | 严禁将静态编译通过当作运行态隔离或契约闭环 |
| **`UNIT_MOCK`** | `pnpm test:unit` **37/37 文件 487/487 PASS**（`packages/*/test` `31` 文件 + `tests/unit` `6` 文件，含 `bus-denied-audit.test.ts` **8/8** & `redaction.test.ts` **5/5**，[IMPLEMENTATION_EVIDENCE.md](./IMPLEMENTATION_EVIDENCE.md) `EV-17`） | 严禁以 Mock 测试替代真实 PG16/Docker 并发与约束验证 |
| **`LOCAL_PG16_DOCKER`** | Batch 5.4 远端 CI Run `#48289696645` 9/9 PASS + Batch 5.4.1 本地 `batch5-deny-audit-security`（**8/8**，Tests A–H）+ `batch5-api-auth-matrix`（**12/12**）+ 隔离 PG16 `0011` RLS（专属容器 **11/11** + 隔离临时库 **1/1** = **12/12**）+ `pnpm test:migrations`（**11/11**）+ `61/61` CI 集成覆盖（全仓 `108` 套测试/规格文件，见 `EV-17`） | 一次性 PG16 容器演练 **≠** `opc_dev` / 生产库实装（`opc_dev` 仍 `0/129` RLS）；`d0cd59c` Run `#48289696645` **≠** Batch 5.4.1 新提交的远端 CI |
| **`LIVE_PROVIDER_PROBE`** | Magpie 活体模型单轮探针 + 离线 `codex-cli 0.172.0` 参数盘点；默认 CI 活体模型 E2E 为 **`0`** | 离线 Codex 健康 **≠** 活体 `CodingRuntimePort` 生命周期实测（仍 `unknown`） |
| **`REAL_PRODUCTION_BUSINESS`** | **`0`（零真实客户、零真实商业抓取、零真实外发对账、零跨机 RTO/RPO）** | **严禁宣称生产就绪或启动未经授权的真实商业运营** |

---

## 4. Batch 5.4.1 §10 六大收口治理问题正式逐项回答（Verbatim Answers to All 6 Closing Governance Questions）

### 问题 1：M0 是否可以关闭？
**明确回答：不可以 — `M0 NOT_CLOSED`。**
- **硬证据依据：**
  1. 31 项 M0 原始需求（`PK00`–`PK03`，权威来源 `TRACEABILITY_MATRIX.csv` SHA-256 `bb922857fc189a910f364416384c5aacbebd09ad09d92e25bb745988bf576b51`）中，严格达标仅 **`1 / 31 VERIFIED`（`REV-004`，`3.2%`）**，另有 **`27 PARTIAL`**（含 `EVA-EXT-001` 保守映射）与 **`3 BLOCKED`**（`AUD-01`、`AUD-02`、`FD-04`）。
  2. M0 硬退出门禁中，`G02`、`G03`、`H04`、`H14`、`FG-28` 及远端 Branch Protection 全部处于 **`BLOCKED`**，`G04`、`API-01..04`、`FG-27`、`FG-29` 处于 **`PARTIAL`**。
  3. [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) §§1–7 全部 51 项签批率为 **`0%`（`0/51`）**，高测试覆盖率绝不可抵消任何一条失败/未签硬门禁。

### 问题 2：M1 是否可以启动？
**明确回答：不可以 — `DO NOT ENTER M1`。**
- **硬证据依据：** 全部 10 条 M1 准入门禁（[M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) `M1-G01`–`M1-G10`）中，**`8` 条处于硬 `BLOCKED`**（`M1-G01`..`M1-G08`），**`1` 条工程门禁处于 `PARTIAL`**（`M1-G09`：Batch 5.4 Run `#48289696645` 已过 9/9，但 Batch 5.4.1 新安全提交待推送并取得新一轮远端 9/9 PASS），仅 `M1-G10` 在维持 fail-closed 默认阻断前提下为非硬阻塞。在 Wave 1–3 必签决策、关键签后工程收口（`OPENAPI.yaml` / 活体 Codex / `THREAT_MODEL.md` / Batch 5.4.1 远端 9/9 CI）与仓库管理员激活远端 Branch Protection Mode 1 全部达标前，严禁进入 M1。

### 问题 3：哪些事情只需要 Founder 决策？
**纯书面签批事项（零额外工程阻塞，最终批准权威归属 Founder，在 [FOUNDER_DECISIONS.md](./FOUNDER_DECISIONS.md) 完成签字，详见 [FOUNDER_DECISION_WAVE_PLAN.md](./FOUNDER_DECISION_WAVE_PLAN.md) 严格无环波次；其中 `SEM-DEP-01`–`SEM-DEP-09` 依 `FOUNDER_DECISIONS.md` §2 唯一签批规则默认由 Founder 直接签批，仅当 Founder 在 §2 书面具名委派[含 M0 Lead 姓名、日期与范围]时方可由该 M0 Lead 签批，无书面委派的 M0 Lead 签字对 M0→M1 准入无效）：**
1. **Wave 1（11 项 — M0→M1 准入必签）：** 签批 `Q-13`（PG 单一权威）、`Q-03`（`11/16` 枚举冻结）、7 份核心 M0/M1 ADR（`ADR-0011`/`0012`/`0016`/`0031`/`0032`/`0035`/`0043`）与 `SEM-DEP-01..08`（依 §2 规则默认由 Founder 直接签批，或经 §2 书面具名委派由该 M0 Lead 签批）；
2. **Wave 2（12 项 / 11 项实际签批 — M0→M1 准入必签）：** 在 §6 **二选一**拍板 `RLS-PLAN-A`（推荐）或 `RLS-PLAN-B`（解锁 `M1-G04`）；拍板 `ADR-0044`（44 入口 REST 增量映射及 3 项 `NOT_STARTED` 范围）；裁决 `Q-07`（非信任代码强隔离边界）→ 紧随其后签批 **`SEM-DEP-09`**（零跨波次反向依赖；同依 §2 规则默认由 Founder 直接签批，无 §2 书面委派的 M0 Lead 签字无效）；裁决 `Q-06`（计费对账周期/Risk Buffer/硬止损阈值）→ 填写 §5 4 个有限非负租户配额整数（`max_agents`、`max_requests`、`max_queued`、`max_wait_ms`）及 `MVP-05`/`MVP-06`；
3. **Wave 3（7 项 — M0→M1 准入必签）：** 授权 `Q-04`（隔离活体 Codex 探测，依赖 `Q-07`+`Q-06`），并按严格单向顺序签批 `Q-10` → `MVP-04` 与 `Q-15` → `MVP-01` → `MVP-02` → `MVP-03` → `MVP-04`（独立评测规则/合法数据源白名单/新闻主题/台账/交付格式/独立 Rubric）；
4. **M1 执行期范围 & Wave 4（不阻塞 M0→M1 准入）：**
   - **M1 执行期范围（7 项，不阻塞 M0→M1 准入；M1 退出 / 完整 v4.0 基线冻结前必签，除非 Founder 覆盖）：** `Q-01`、`Q-02`、`Q-05`、`Q-11`、其余 36 份 `ADR-REMAINING`、§7 沙盒 Egress 确认（`SEC7-EGRESS`）与 Codex/Embedding 运行时选型（`SEC7-RUNTIME`）；
   - **Wave 4 §7 `SEC7-OUTBOUND`（按 `M1-G10` 条件适用）：** 只要代码侧继续维持 `blockUnconfiguredOutboundDispatch: true`（fail-closed 默认阻断），§7 延后且**不阻塞 M0→M1 重审**；仅当拟议 M1 范围包含真实外部出站派发时须前置书面逐渠道授权。*(其余 M2/M3 条件 3 项、M5–M15 长期 6 项及 M4/Prod 可延后 4 项亦不阻塞 M0→M1 准入。)*

### 问题 4：哪些事情仍然需要工程实施？
**仍待工程侧交付的精确工作项（详列于 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) Bucket 2）：**
1. **立即可执行（无 Founder 阻塞）：** 推送 Batch 5.4.1 本地安全加固提交至远端 `feat/v4-realignment-stage0-m0`，验证新一轮 GitHub Actions **9/9 Checks `completed/success`**（覆盖 21 文件 shard 1 / `61/61` 集成文件 / `108` 追踪测试文件，闭环 `M1-G09`）；
2. **待 Founder 签批后于 M0→M1 准入前完成：**
   - 签批 `ADR-0044` 后：落盘 `ADR-0044` 与机器可读 `OPENAPI.yaml`，收敛 **28 项 `PARTIAL`**（含 `CreateTask` 全局主键 `409` 残余）中关键 M1 路由/SoD 差异并按批复落实或排期 `CreateSession`/`TransitionSession`/`CloseEnvelope`（`M1-G02` 阶段 1）；
   - 签批 `Q-07` 后：起草并落盘 `THREAT_MODEL.md` 及生产 microVM 评估结论（`M1-G05`）；
   - 签批 `Q-04` + `Q-07` + `Q-06` 后：在隔离容器执行 `opc-local/codex:0.172.0-linux-x64` 活体 `CodingRuntimePort` 生命周期探测，消除 `FD-04`/`G03` 全部 `unknown`（`M1-G06`）；
3. **待 Founder §6 签批后按选定路径完成实库切库（Plan A 于 M1 加固阶段 / M1 退出前；Plan B 于 M1 剥离特权 + M2/Prod 前全量切库）：**
   - 4 入口全量重构：`105` 处 `*.query`（`d0cd59c` 历史基线 `103` 处 + Batch 5.4.1 新增 `2` 处媒体票据 `opc.api_token` 查询 `apps/server/src/founder-threads-routes.ts:1914,1968`；含 `apps/server/src/background-runtime.ts` **`67` 处**，内含 4 处多行调用 `:5193, :6014, :8819` *(write)*, `:9786`）、`35` 处 `withTransaction`、`1` 处原始 `pool.connect()`（`packages/evolution/src/evolution-pipeline.ts:3866-3946` `verifyPromotedToolHeadBeforeSandboxRun`）、`hydratePromotedToolsFromDb` `runtimePool` 分离与多租户公平两阶段分扇出；
   - 闭合 **`GAP-RLS-03`**（`packages/operations/src/replay-and-recovery.ts` 恢复目标空库校验与回放后 `opc.capability_eval_order_seq` 序列同步）；
   - 单一协调提交晋升 `migrations/0011_rls_non_superuser.sql`、更新 `scripts/verify-migrations.mjs` 与历史零 RLS 测试套件、执行 DBA 属主交接与实库切库，并在实库非特权 `opc_app` 下完成 `API-01..04` 阶段 2 复验；
4. **M2+ 工程项：** `RearmCompany` 数据库级独立审批 SoD 字段（`approver_principal_id !== stopper_principal_id`）、`PromoteMemory` 人类自晋升规则收敛、`WakeStep` 接入 `CommandBus` 与 `audit_log`、`opc.provider_account.account_fingerprint` 增量 ADR/迁移收敛至 `(company_id, account_fingerprint)`、`@opc/org` LCA/交接/`replanTask` 对齐与 HR `TRIAL`/`trial_envelope_id` 激活。

### 问题 5：哪些事情需要仓库管理员操作？
**唯一仓库管理员 `zcking2026-cpu` 专属操作（工程代理与当前工具环境无权代执行，详查 [`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 与 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) Bucket 3）：**
1. **第 1 步（先落地 CI 文件防死锁）：** 在开启保护前，先将 `.github/workflows/ci.yml` 合并/落地到 `main`（当前 `32154624`）与 `fix/core-reliability-remediation`（当前 `5b2df12f`）；
2. **第 2 步（逐基底 PR 实测 `app_id: 15368`）：** 分别向 `main` 与 `fix/core-reliability-remediation` 发起真实 PR，确认 GitHub Actions（`app_id: 15368`）针对两条基底分支均完整上报全部 **9/9** 精确检查上下文（`typecheck`, `console`, `unit`, `migrations`, `docker-sandbox`, `pg-integration (core-governance-and-batch5)`, `pg-integration (m1-to-m7-suites)`, `e2e`, `ui-e2e`）；
3. **第 3 步（激活 Mode 1 + 自动校验 `EXIT 0` + 更新横幅）：** 启用 Option A Repository Rulesets **Mode 1**（`bypass_actors: []`、`required_approving_review_count: 0` 防单人死锁、9/9 检查锁定 `integration_id: 15368`），运行 `.github/BRANCH_PROTECTION.md` §7.1 `mode1` 验证脚本取得 `EXIT 0`，并通过 PR 更新状态横幅与 §7.3 签收记录（未来第 2 位人类审阅人加入后立即补 `.github/CODEOWNERS` 并升至 Mode 2）。

### 问题 6：哪些风险必须保留？
**必须持续公开披露、绝不可掩盖或粉饰的 7 项残余风险（详见 [M1_ENTRY_BLOCKER_REGISTER.md](./M1_ENTRY_BLOCKER_REGISTER.md) Bucket 4）：**
1. **`opc_dev` 仍为 `0/129` RLS 超级用户单层防线：** 当前活跃 `migrations/0000..0010` 与 `opc_dev` 仍运行在超级用户 `opc` 下，数据库层租户强制隔离尚未在实库生效；
2. **远端受保护分支当前 `protected: false`：** `main` 与 `fix/core-reliability-remediation` 在管理员完成 3 步激活前仍无防直接推/防强推平台级硬屏障；
3. **默认 Docker 不等于已证实的非信任代码防逃逸强隔离（`Q-07`）：** 硬化 Docker（`--network=none --read-only --cap-drop=ALL`）仍共享宿主机 Linux 内核，生产多租户/非信任代码须评估并落地 microVM；
4. **活体 Codex 能力仍为 `unknown`（`Q-04`）且默认 CI 活体模型 E2E 为 `0`：** 编码运行时尚未完成隔离活体实测，默认 CI 全部依赖 Mock 模型与确定性测试；
5. **不可变既有迁移全局键残余碰撞面：** `116` 张表采用单列全局主键（`CreateTask` 显式传入跨租户冲突 ID 时由 `tasks.ts:1712,1725` 抛 `409 CONFLICT_CAS`，未捕获 PG `23505` 映射为通用 `500`；Batch 5.4.1 已据此将 `CreateTask` `#1` 降级为 `PARTIAL`，44-API 矩阵为 `13/28/0/3`）+ `opc.provider_account.account_fingerprint` 当前为全局唯一索引；
6. **`LocalExternalMcpConfigStore` 单机本地 PID 锁边界：** 仅适用于同主机共享本地文件系统与同一 PID 命名空间，不具备跨主机 / NFS / SMB 分布式锁能力；
7. **`REAL_PRODUCTION_BUSINESS = 0`：** 生产 `actionAdapter` 未启用（fail-closed 阻断）、无跨机独立外部 `recovery_epoch` 锚与实测 RTO/RPO（`Q-08`/`Q-14`）、`Q-15` 核验商业版权白名单为 `0` 份、无第三方安全审计与真实客户业务闭环。
