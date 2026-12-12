# OPC-OS PR #1 — 完整审计、修复与 CrossVerify 多模型裁决报告

> **Document Status:** `ACTIVE — PR #1 AUDIT & CROSSVERIFY EVIDENCE LEDGER`
> **Repository:** https://github.com/zcking2026-cpu/opc-os
> **Pull Request:** https://github.com/zcking2026-cpu/opc-os/pull/1 (`feat/v4-realignment-stage0-m0` → `main`)
> **PR Base (`main`):** `32154624cd5dbcd2e46e16e4e9cda9b42fab571c`
> **Audited PR #1 Starting Baseline:** `ea4f41cf984951fc819d69298840758a92841b36` (670 files changed vs `main`)
> **Remediation Commit Chain on `feat/v4-realignment-stage0-m0`:**
> - Commit 1 (`9730c47`): `fix(runtime,gateway,kernel,server): harden harness retries, setup parking, HTTP bounds, MCP RBAC & clarification audit`
> - Commit 2 (`a05dae5`): `fix(console): gate destructive Ops & Step FAIL actions, add MCP credential resupply & align API/UX contracts`
> - Commit 3 (`8598fc8`): `test(ci): fix PR #1 canary watermark race, add structural 61/61 CI coverage guard & harden integration suites`
> - Commit 4 (this governance commit): `docs(governance): synchronize post-ea4f41c M0 governance baseline, status index & PR #1 CrossVerify report`
> **Last Verified Remote CI Baseline (prior to PR #1 fix push):** Push Run `#48815056521` on `ea4f41c` (`9/9 PASS`, `838s`); PR #1 Check Run `#48824332452` on `ea4f41c` (`8/9`, `pg-integration (core-gov-batch5)` failed at `batch3-runtime-org-ops-canary.test.ts:1075` — root-caused and fixed in `8598fc8`). Remote CI for the newly pushed PR #1 HEAD is verified immediately upon push.
> **M0 / M1 Governance Boundaries (UNCHANGED):**
> - **M0 Status:** `NOT_CLOSED`
> - **M1 Admission:** `DO NOT ENTER`
> - **Pre-M1 Hard Gate Tally:** `7/10 CLOSED` (`M1-G01`, `M1-G02 Stage 1`, `M1-G03`, `M1-G05`, `M1-G06`, `M1-G07`, `M1-G09`), `1/10 CONDITIONAL` (`M1-G04` RLS-PLAN-A approved for M1 hardening; `0011` NOT promoted), `1/10 NON-BLOCKING` (`M1-G10` fail-closed), **`1/10 BLOCKED` (`M1-G08` GitHub Branch Protection `NOT_ACTIVE`)**.
> - **Protected Invariants Verified Unchanged (`git diff --stat -- migrations docs/evaluation` = empty):** Active `migrations/0000..0010`, `0011` candidate, `opc_dev`, `docs/evaluation/PRE_M1_EVALUATION_MANIFEST.json`, and `docs/governance/FOUNDER_DECISIONS.md` §§1–7 checkbox tally (`29 [x] / 22 [ ] = 51`).

---

## 1. 全量 PR #1 审计范围（670 文件 / 7 大维度）

本次审查覆盖 PR #1 相对于 `main` (`3215462`) 的全部 **670 个变更文件**，按三个独立领域并行深度审查并结合 CrossVerify 跨模型家族复核：

1. **后端架构、安全边界与数据库一致性**（`packages/kernel`, `packages/runtime`, `packages/gateway`, `packages/domain`, `packages/operations`, `packages/evolution`, `apps/server`）：
   - 核验 **Q-13 / ADR-0016**：PostgreSQL 仍为 M1–M4 唯一权威工作流业务状态存储，未引入 Temporal，未破坏 CommandBus / `company_guard` / Outbox / 幂等 / 恢复边界。
   - 核验多租户隔离、RBAC、审批 SoD、`DENY` 审计、预算/配额守恒、HTTP 外连防重定向与流式响应体上限、`0011` 未提前晋升、默认外发 fail-closed。
2. **Founder Console 重构、UI/API 契约与交互安全**（`apps/console/src/**`, `docs/ui-ux/migration-matrix-and-verification.md`, `tests/browser/**`）：
   - 核验旧 Console 全部 M1–M7 核心运维与工作台能力完整迁移至 Workspace + Operations 双空间架构。
   - 逐项核验危险操作二次确认、状态刷新竞态保护、MCP 凭证补录恢复路径、运行时诊断脱敏、桌面/移动端导航一致性。
3. **CI 门禁、集成测试稳定性、数据卫生与 M0 治理一致性**（`.github/workflows/ci.yml`, `.github/BRANCH_PROTECTION.md`, `scripts/**`, `tests/**`, `docs/governance/**`）：
   - 根因定位并修复 PR #1 CI `#48824332452` 失败的 `batch3-runtime-org-ops-canary.test.ts:1075`。
   - 建立结构化 61/61 集成测试覆盖门禁，清除 14 份治理文档基线漂移与本地绝对路径残留。

---

## 2. 第一阶段至第五阶段发现与修复总账（Initial Audit Findings）

| Finding ID | 严重程度 | 代码位置 | 根因与影响 | 修复方案与验证 | 修复 Commit |
| :--- | :---: | :--- | :--- | :--- | :---: |
| `PR1-P0-01` | **P0** | `tests/integration/batch3-runtime-org-ops-canary.test.ts:1075` | PR #1 远程 CI `#48824332452` 真实失败：`FLOOR(EXTRACT(EPOCH FROM NOW()))` 与 `scan_watermark` 存在亚秒边界竞态导致周期触发计数 `0 != 1`。 | 对齐 `slotSec = dbNow65Sec + 3`、增加 watermark 不变量断言并基于 PG `clock_timestamp()` 轮询；本地连续 **3/3 次（每次 9/9，总计 27/27）零抖动通过**。 | `8598fc8` |
| `PR1-P1-01` | **P1** | `packages/runtime/src/harness.ts`, `apps/server/src/background-runtime.ts` | `RETRY_READY` 动作重试时沿用 attempt-1 过期的 `approvalId`，且初始修改影响了 attempt-1 历史幂等收据键兼容性。 | 重试时刷新至 `liveIntent.latestApprovalId`；attempt-1 严格保留旧 `commitKey`/`handoffKey`/`outcomeKey` 兼容，attempt >= 2 按 `dispatchAttemptId` 隔离（`harness.test.ts` **38/38 PASS**）。 | `9730c47` |
| `PR1-P1-02` | **P1** | `apps/server/src/background-runtime.ts`, `tests/unit/background-runtime-setup-park.test.ts`, `tests/integration/batch5-multi-instance-fairness.test.ts` | 执行前 setup 失败（如 `NO_FEASIBLE_PROFILE`）先前反复 5s 定时器自旋，无法区分瞬态竞争与确定性阻塞。 | 瞬态/配额/租约竞争（含 `BUDGET_EXCEEDED`/`QUOTA_EXCEEDED`）保留 5s `TIMER` 停泊；确定性错误先写 `#recordBlockedDiagnostic` 再停泊至 `EVENT` (`task.resumed` / `taskId`) 释放租约，经人类 `pauseTask`→`resumeTask` 恢复（单测 **3/3** + PG16 测试 #35，全套 **35/35 PASS**）。 | `9730c47` |
| `PR1-P1-03` | **P1** | `packages/gateway/src/http-response-bounds.ts`, `external-mcp-manager.ts`, `http-model-gateway.ts`, `model-catalog.ts` | HTTP 传输层缺少统一的重定向拒绝与流式字节上限控制。 | 抽取独立共享模块 `http-response-bounds.ts`，在 MCP / Model Gateway / Model Catalog 三处统一强制 `redirect: 'error'` 与 `readBoundedResponseText` 流式字节上限及 body cancel（**33/33 + 10/10 + 5/5 PASS**）。 | `9730c47` |
| `PR1-P1-04` | **P1** | `apps/server/src/mcp-routes.ts`, `packages/gateway/src/mcp/external-mcp-manager.ts`, `tests/integration/batch5-embedding-mcp-hardening.test.ts` | MCP reconnect 路由先前在人机 RBAC 授权前执行 QA 策略检查与 Zod 请求体解析，与 `/open-login` 授权优先顺序不一致。 | 将 `authorizeMcpAdminHuman` 前移至锁内回调最前端（严格先于 QA 隔离校验与 Zod body 解析），与 `/open-login` 完全对齐（PG16 测试 #14，全套 **14/14 PASS**）。 | `9730c47` |
| `PR1-P1-05` | **P1** | `apps/console/src/features/tasks/TaskDetailPage.tsx`, `TaskContextRail.tsx`, `OpsExecutionRuntimePage.tsx` | 交付物 Step `FAIL` 驳回操作缺少危险二次确认弹窗，且重验刷新期间点击可能静默吞掉提交。 | 全部 3 个验收入口接入 `<ConfirmDialog tone="danger">`，将 `isRevalidating` 纳入 `busy` 状态并增加过期结果提示（Console 单测 **40/40 PASS**）。 | `a05dae5` |
| `PR1-P1-06` | **P1** | `apps/console/src/components/MaturityContinuityTab.tsx`, `OpsExecutionRuntimePage.tsx`, `HrLifecycleTab.tsx`, `MemoryRagTab.tsx`, `EvolutionLabTab.tsx`, `SelfRdTab.tsx`, `ReplayDrTab.tsx`, `RoutesHandoffsTab.tsx`, `ApprovalsPage.tsx` | 11 项高风险运维操作（含 Continuity Drill 强制 `SAFE_STOP` 与 Compute Lease `Mark Unknown`/`Release`）缺少危险二次确认。 | 为全部高风险运维操作补齐 `<ConfirmDialog tone="danger">`，针对 `LEDGER_OR_AUTHZ_FAILURE` 在演练与手动切换弹窗中显式警示强制 `SAFE_STOP` 与租约隔离。 | `a05dae5` |
| `PR1-P1-07` / `PR1-P1-08` | **P1** | `docs/governance/*.md`, `docs/governance/M0_STATUS_INDEX.json`, `.github/BRANCH_PROTECTION.md`, `tests/unit/m0-governance-status-index.test.ts` | 14 份治理文档存在 `ea4f41c` 后基线漂移、旧门禁计数残留及 `EV-23` 未入主表问题。 | 全部 14 份治理报告 + `M0_STATUS_INDEX.json` + `.github/BRANCH_PROTECTION.md` 同步至统一口径（`7/10 CLOSED`，唯一前置硬阻塞 `M1-G08 NOT_ACTIVE`，保持 `FOUNDER_DECISIONS.md` 精确 `29 [x] / 22 [ ] = 51`），`m0-governance-status-index.test.ts` **6/6 PASS**。 | 本治理提交 |
| `PR1-P2-Clarify` | **P2** | `packages/kernel/src/bus.ts`, `packages/kernel/src/services/tasks.ts`, `apps/server/src/founder-desk-routes.ts`, `tests/integration/orchestration-e2e.test.ts` | Clarification 回答授权存在 `view.query` 回退且跨租户拒绝未产生持久化调用方 `DENY` 审计。 | 收紧为严格 `task.transition` + 活跃人类校验，新增可选 `recordTenantDenyAudit` 并让 Founder Desk 走 `bus.preflightAuthorizeAndCheckReceipt`，PG16 验证精确 `404` + `+1` 持久化 `DENY`（**27/27 PASS**）。 | `9730c47` |
| `PR1-P2-Console` | **P2** | `apps/console/src/api.ts`, `CapabilitiesTab.tsx`, `OpsCapabilitiesMcpPage.tsx`, `WorkspaceLayout.tsx`, `TaskContextRail.tsx`, `tests/browser/responsive-a11y.spec.ts`, `docs/ui-ux/migration-matrix-and-verification.md` | MCP 凭证型连接器无法在 Console 完成重连/恢复、stdio 空参数丢失、移动端 Ops 抽屉缺少 2 项入口、包裹型运行时错误文本透出、迁移矩阵分层不清晰。 | 新增临时凭证补录弹窗与已保存 `serverId` 恢复流、stdio JSON 数组模式保留空位置参数、扩展移动端 Ops 抽屉至 8/8 并通过 Playwright 实点验证（`responsive-a11y.spec.ts` **8/8 PASS**）、脱敏包裹型错误、清晰分层文档证据。 | `a05dae5` |
| `PR1-P2-CI` | **P2** | `.github/workflows/ci.yml`, `scripts/verify-ci-integration-coverage.mjs`, `scripts/ai-browser-qa.ts`, `tests/unit/ci-integration-coverage.test.ts`, `tests/unit/ai-browser-qa-controls.test.ts`, `tests/integration/{batch2-hardening,approval-history-api,founder-threads-media}.test.ts`, `docs/evidence/phase-0-probe-report.md` | 集成测试缺乏孤儿文件防漏门禁；部分集成测试存在紧时间窗/宽松断言；AI QA trace 未脱敏百分号编码 `file://` 路径；证据文档残留本地盘符路径。 | 建立结构化 61/61 CI 覆盖门禁（保留 9 个精确 CI Job 名称）、加固 3 个集成测试、补齐 `pathToFileURL` 脱敏及落盘单测（**44/44 PASS**）、清理 `d:\Project\OPC` 路径残留。 | `8598fc8` |

---

## 3. CrossVerify 多模型交叉审查完整记录

### 3.1 审查模型与方法论（诚实披露，零伪造）

- **主模型（裁决方）：** Host `google`（主架构与裁决代理）
- **独立跨家族外部审查模型：** `gpt-sol62`（真实模型 `codex/gpt-6.2-sol`，Provider `magpie`，家族 `openai`）
  - *配置核验说明：* 通过 `verify_models` 查明当前环境唯一可用且满足跨家族约束的外部审查模型为 `gpt-sol62`（`agy-gemini4-neon` 因与主机同属 `google` 家族已被 CrossVerify 自动排除，未伪造未参与模型）。
- **审查组织：** 3 个并行独立 `code_delivery` 审计覆盖全部 7 个维度，共执行 3 轮实质验证，并全部通过 `verify_decide(action="record")` 落盘不可变摘要决策记录：

| Audit ID | 覆盖维度 | 最终轮次与 Verdict | 最终严重度计数 (C/H/M/L) | Immutable Decision ID & Digest |
| :--- | :--- | :---: | :---: | :--- |
| `aud_7b68f4d12c284ee9` | 架构、安全、数据库、运行时与网关 | Round 3 `ESCALATE` *(仅因机械 Rule 2 未修改测试文件重读规则触达 `max_rounds=3`；全部 5 项实质发现已在 R2/R3 独立验证 `FIXED`)* | `0 / 0 / 0 / 1` | `dec_03917bd64121` (`PARTIAL_ACCEPT`)<br>`a5104883a6884e20062ff81d791373d016d664bfa9a24b4ab6d0cfc0d07bdd2b` |
| `aud_8c3992928439a567` | Founder Console UI/UX、功能完整性、可维护性 | Round 3 **NATIVE `PASS`** | `0 / 0 / 0 / 1` | `dec_0a7428d2f61e` (`PARTIAL_ACCEPT`)<br>`f4e7340777d441b5101b0b88653aa5be2a6c75c005d9590a292fbf5dd6a4a614` |
| `aud_1e08c6f5ba3d36d4` | 工程质量、CI、测试、卫生与 M0 治理边界 | Round 3 `ESCALATE` *(R3 检出 `F-001` 跨行续行符边角；已于 R3 后本地修复并经 5/5 单测验证，诚实披露为 Post-R3 本地验证，未虚称 R4 跨模型复审)* | `0 / 1* / 0 / 0`<br>*(Post-R3 本地修复后 `0/0/0/0`)* | `dec_939ed0d1180e` (`ACCEPT`)<br>`2ab9691ef3ec12cbd45b9d4dddda758e04b3539c4f41dd330b4e41e3328651b9` |

---

### 3.2 逐条 Finding 裁决台账（全部 19 条唯一发现，含跨审计去重标注）

#### Audit 1 (`aud_7b68f4d12c284ee9` — 架构 / 安全 / 数据库 / 运行时)

| Finding ID | 严重度 | 代码位置 | 复现步骤与影响范围 | 外部模型 (`gpt-sol62`) 意见 | 主模型裁决 | 处置 | 修复 Commit |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: | :---: |
| `A1:F-001` (`fnd:r3:gpt-sol62:F-001#1`) | **HIGH** | `apps/server/src/background-runtime.ts:6017` | R1 注册无生产者事件 `step.setup_retry_requested`，导致 `NO_FEASIBLE_PROFILE` 停泊后无法通过常规任务恢复唤醒。 | R1 提出 `OPEN`；R2/R3 独立验证改用 `task.resumed`/`taskId` 且 PG16 测试 #35 证毕恢复，判定 **`FIXED`**。 | 采纳并已修复；释放租约、无 5s 自旋且通过人类授权 `pauseTask`→`resumeTask` 恢复。 | `ACCEPT` | `9730c47` |
| `A1:F-002` (`fnd:r3:gpt-sol62:F-002#1`) | **HIGH** | `packages/runtime/src/harness.ts:2206` | R1 对 attempt-1 无条件拼接 `dispatchAttemptId`，破坏跨版本历史 `action-handoff`/`action-outcome` 收据幂等重放兼容。 | R1 提出 `OPEN`；R2/R3 独立确认 attempt-1 保留旧键、attempt>=2 按次隔离，判定 **`FIXED`**。 | 采纳并已修复；`harness.test.ts` 38/38 全通过。 | `ACCEPT` | `9730c47` |
| `A1:F-003` (`fnd:r3:gpt-sol62:F-003#1`) | **HIGH** | `apps/server/src/founder-desk-routes.ts:5924`, `packages/kernel/src/bus.ts`, `packages/kernel/src/services/tasks.ts:4749` | R1 跨租户 clarification 拒绝触发 `NOT_FOUND_OR_FORBIDDEN` 但普通 `bus.execute` 路径跳过调用方 `DENY` 审计写入。 | R1 提出 `OPEN`；R2/R3 独立确认 HTTP 走 `preflightAuthorizeAndCheckReceipt` 且 Kernel 开启 `recordTenantDenyAudit`，判定 **`FIXED`**。 | 采纳并已修复；PG16 `orchestration-e2e.test.ts` 27/27 实测精确 `404` + `+1` 调用方 `DENY`。 | `ACCEPT` | `9730c47` |
| `A1:F-004` (`fnd:r3:gpt-sol62:F-004#1`) | **HIGH** | `apps/server/src/mcp-routes.ts:1087`, `packages/gateway/src/mcp/external-mcp-manager.ts:2823` | R1 reconnect 仍在 RBAC 校验前调用 `RECONNECT_EXTERNAL_MCP_BODY_SCHEMA.safeParse`，未达成与 `/open-login` 一致的先鉴权后解析。 | R1 提出 `OPEN`；R2/R3 独立确认回调内严格先 `authorizeMcpAdminHuman` 再 QA 与 Zod 解析，判定 **`FIXED`**。 | 采纳并已修复；PG16 `batch5-embedding-mcp-hardening.test.ts` 14/14 验证。 | `ACCEPT` | `9730c47` |
| `A1:F-005` (`fnd:r3:gpt-sol62:F-005#1`) | **MEDIUM** | `packages/gateway/src/mcp/external-mcp-manager.ts:9`, `packages/gateway/src/http-response-bounds.ts` | R1 中 MCP Manager 从 `model-catalog.ts` 导入通用 HTTP 限流函数，耦合了 MCP 传输策略与模型目录。 | R1 提出 `OPEN`；R2/R3 独立确认抽取至共享模块 `http-response-bounds.ts`，判定 **`FIXED`**。 | 采纳并已修复；三处 HTTP 传输共用单一策略模块。 | `ACCEPT` | `9730c47` |
| `A1:F-006` (`fnd:r3:gpt-sol62:F-006#1`) | **LOW** | `apps/console/src/api.ts:5480`, `.github/workflows/ci.yml:105` | 预提交工作区同时包含 Console 校准契约与 CI 门禁改动，超出单次后端批次范围。 | R1–R3 保持非阻塞 `LOW` 提示。 | 非阻塞范围提示；对应 Console 与 CI 改动已分别在 sibling Audit 2（`PASS`）与 Audit 3 中独立审查，并于推送前拆分为 4 个清晰语义 Commit。 | `DEFER` *(通过分提交与兄弟审计闭环)* | `a05dae5`, `8598fc8` |

#### Audit 2 (`aud_8c3992928439a567` — Console UI/UX / 功能完整性 / 可维护性 — **NATIVE `PASS`**)

| Finding ID | 严重度 | 代码位置 | 复现步骤与影响范围 | 外部模型 (`gpt-sol62`) 意见 | 主模型裁决 | 处置 | 修复 Commit |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: | :---: |
| `A2:F-001` (`fnd:r3:gpt-sol62:F-001#1`) | **HIGH** | `apps/console/src/components/MaturityContinuityTab.tsx:717` | 连续性演练勾选 `LEDGER_OR_AUTHZ_FAILURE` 时即便未勾选 Apply Tier 也会触发强制 `SAFE_STOP`，原表单直接单次提交无危险确认。 | R1 提出 `OPEN`；R2/R3 验证演练与手动切换均已接入危险弹窗与强制 `SAFE_STOP` 警示，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-002` (`fnd:r3:gpt-sol62:F-002#1`) | **HIGH** | `apps/console/src/features/ops/OpsExecutionRuntimePage.tsx:3134` | Compute Lease `Mark Unknown`（推进 epoch 隔离）与 `Release`（终态释放并摊销）单击即发请求，绕过二次确认。 | R1 提出 `OPEN`；R2/R3 验证两操作均经危险确认弹窗展示 lease/epoch 后才派发，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-003` (`fnd:r3:gpt-sol62:F-003#1`) | **HIGH** | `apps/console/src/features/ops/OpsCapabilitiesMcpPage.tsx:312`, `CapabilitiesTab.tsx` | 凭证型 MCP 连接器在 Console 点击重连仅发空 body 必报 400，且重启跳过后列表无入口恢复。 | R1 提出 `OPEN`；R2/R3 验证已支持补录临时凭证弹窗与按已保存 Server ID 恢复，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-004` (`fnd:r3:gpt-sol62:F-004#1`) | **MEDIUM** | `apps/console/src/features/conversations/TaskContextRail.tsx:794` | `步骤执行出错（EXECUTION_FAILED）：...` 包裹型诊断文本可逃逸脱敏器直出对话侧栏。 | R1 提出 `OPEN`；R2/R3 验证包裹分支已统一脱敏并有单测覆盖，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-005` (`fnd:r3:gpt-sol62:F-005#1`) | **MEDIUM** | `apps/console/src/features/tasks/TaskDetailPage.tsx:3587`, `TaskContextRail.tsx`, `OpsExecutionRuntimePage.tsx` | Step `FAIL` 确认弹窗打开期间若发生后台重载，确认回调先清 target 再被重验守卫静默返回。 | R1 提出 `OPEN`；R2/R3 验证三处弹窗重验期均禁用提交并在目标失效时给出过期提示，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-006` (`fnd:r3:gpt-sol62:F-006#1`) | **LOW** | `tests/browser/responsive-a11y.spec.ts:2026` | 移动端抽屉浏览器测试先前只检查 8 项可见性，未实际点击新增的 Memory / Evolution 入口验证路由与抽屉关闭。 | R1 提出 `OPEN`；R2/R3 验证 Playwright 已点击两入口并断言目标 hash 与抽屉收起，判定 **`FIXED`**。 | 采纳并已修复（`responsive-a11y.spec.ts` 8/8 PASS）。 | `ACCEPT` | `a05dae5` |
| `A2:F-007` (`fnd:r3:gpt-sol62:F-007#1`) | **LOW** | `docs/ui-ux/migration-matrix-and-verification.md:60` | R1 文档残留旧测试数；R2 曾将单测/集成覆盖笼统归入浏览器覆盖。 | R1/R2 提出 `OPEN`；R3 验证已清晰分层标注 Playwright、集成测试与单测/SSR 证据，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-008` (`fnd:r3:gpt-sol62:F-008#1`) | **MEDIUM** | `apps/console/src/components/CapabilitiesTab.tsx:569` | R2 新增的 stdio 补录表单通过空格/逗号分词会静默丢弃空字符串位置参数 `""`。 | R2 提出 `OPEN`；R3 验证已支持 JSON 字符串数组解析并有单测断言保留空位置参数，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `a05dae5` |
| `A2:F-009` (`fnd:r3:gpt-sol62:F-009#1`) | **LOW** | `apps/console/src/components/CapabilitiesTab.tsx:195` | R3 新发现非阻塞提示：以 `[` 开头的输入自动切入 JSON 数组模式，而标签仅提示空格/逗号分隔（如 `[worker] --mode strict` 需改写为 JSON 数组）。 | R3 以非阻塞 `LOW` 记录并给出总体 **`PASS`**。 | 非阻塞 P3 文案/交互优化，延后至 PR #1 合并后统一体验微调；现有 JSON 数组输入完好支持全部合法参数。 | `DEFER` *(P3 非阻塞)* | N/A (P3) |

#### Audit 3 (`aud_1e08c6f5ba3d36d4` — 工程质量 / CI / 测试 / 卫生 / M0 治理)

| Finding ID | 严重度 | 代码位置 | 复现步骤与影响范围 | 外部模型 (`gpt-sol62`) 意见 | 主模型裁决 | 处置 | 修复 Commit |
| :--- | :---: | :--- | :--- | :--- | :--- | :---: | :---: |
| `A3:F-001` (`fnd:r3:gpt-sol62:F-001#1`) | **HIGH** | `scripts/verify-ci-integration-coverage.mjs:814`, `.github/workflows/ci.yml`, `tests/unit/ci-integration-coverage.test.ts` | R1 正则扫全文误计普通提及；R2 检出同行短路 `true \|\| pnpm test:sandbox`；R3 检出跨行续行短路 `true \|\|\n pnpm test:sandbox` 可使 Docker 测试被跳过仍记 61/61。 | R1–R3 逐步收紧至跨行续行符边界，R3 触达 `max_rounds=3` 报 `ESCALATE`。 | **采纳并已在 R3 后立即完成本地修复与验证**：通过 `continuedFromControlOp` 跨行跟踪未闭合 Shell 控制符并新增跨行 Docker CLI 负面夹具单测（`ci-integration-coverage.test.ts` **5/5 PASS**，实跑 `verify-ci-integration-coverage.mjs` **61/61 PASS**）。*诚实披露：本条最终边角修复完成于 R3 结束后，由本地单测与主模型验证，未虚称 R4 跨模型复审。* | `ACCEPT` | `8598fc8` |
| `A3:F-002` (`fnd:r3:gpt-sol62:F-002#1`) | **HIGH** | `apps/server/src/background-runtime.ts:6018` | 同 `A1:F-001`（跨审计独立复现）：确定性 setup 停泊缺少事件生产者。 | R1 提出 `OPEN`；R2/R3 独立验证改用 `task.resumed`/`taskId` 且 PG16 实测恢复，判定 **`FIXED`**。 | 采纳并已修复。 | `ACCEPT` | `9730c47` |
| `A3:F-003` (`fnd:r3:gpt-sol62:F-003#1`) | **MEDIUM** | `scripts/ai-browser-qa.ts:291`, `tests/unit/ai-browser-qa-controls.test.ts:5720` | 临时目录含空格时，`file://` 百分号编码路径可能残留于落盘 partial trace。 | R1 提出 `OPEN`；R2/R3 独立验证 `pathToFileURL` 脱敏及落盘 trace 单测，判定 **`FIXED`**。 | 采纳并已修复（`ai-browser-qa-controls.test.ts` 44/44 PASS）。 | `ACCEPT` | `8598fc8` |
| `A3:F-004` (`fnd:r3:gpt-sol62:F-004#1`) | **LOW** | `docs/governance/FOUNDER_DECISIONS.md:28,35` | `Q-06` 与 `Q-13` 行内仍将 `#48782585199` 称为“最新远端 CI”，与文首 `ea4f41c`/`#48815056521` 基线不一致。 | R1 提出 `OPEN`；R2/R3 验证已更正为历史决策期证据并指向 `EV-23` 与 `#48815056521`，且未改动复选框计数，判定 **`FIXED`**。 | 采纳并已修复（`m0-governance-status-index.test.ts` 6/6 PASS）。 | `ACCEPT` | 本治理提交 |

---

## 4. 本地全链路验证证据汇总（推送前最终快照）

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 全仓类型检查 | `pnpm typecheck` | **PASS** |
| Console 类型检查 | `pnpm typecheck:console` | **PASS** |
| Console 单测与生产构建 | `pnpm verify:console` | **PASS** (`4/4` files, `40/40` tests, 121 modules) |
| 全仓 Unit 测试套件 | `pnpm test:unit` | **PASS** (`42/42` files, `580/580` tests；含 `ci-integration-coverage` `5/5`、`m0-governance-status-index` `6/6`、`openapi-and-adr0044` `3/3` / 228 routes、`harness` `38/38`、`ai-browser-qa-controls` `44/44`) |
| 集成测试 61/61 结构覆盖守卫 | `node scripts/verify-ci-integration-coverage.mjs` | **PASS** (`61/61` scheduled) |
| 数据库迁移与外键幂等验证 | `pnpm test:migrations` | **PASS** (`11/11` idempotent, 129 tables, 499/499 FKs, 0 unapproved `0011_*`) |
| Docker Sandbox 隔离测试 | `pnpm test:sandbox` | **PASS** (`4/4` files, `97/97` tests) |
| 端到端 E2E 测试 | `pnpm test:e2e` | **PASS** (`7/7` files, `23/23` tests) |
| Playwright 浏览器响应式/抽屉测试 | `pnpm exec playwright test tests/browser/responsive-a11y.spec.ts` | **PASS** (`8/8` tests; 此前全套 `pnpm test:browser` `21/21 PASS`) |
| 定向 PG16 集成套件（全部受影响模块） | `batch3-runtime-org-ops-canary` (3×9/9), `batch5-multi-instance-fairness` (35/35), `batch5-embedding-mcp-hardening` (14/14), `orchestration-e2e` (27/27), `batch1-hardening` (6/6), `batch2-hardening` (8/8), `m5-continuity-drills` (5/5), `approval-history-api` (5/5), `m6-heterogeneous-compute` (3/3), `founder-threads-media` (2/2), `founder-desk` (3/3), `batch5-deny-audit-security` (9/9), `batch5-rls-migration-readiness` (11/11), `m1-budget-and-quota` (9/9), `batch5-api-auth-matrix` (13/13) | **全部 PASS** |
| 受保护路径零篡改校验 | `git diff --stat -- migrations docs/evaluation` | **EMPTY（0 修改）** |

---

## 5. 未解决风险与 Founder 专属边界（明确保留）

1. **`M1-G08` GitHub Branch Protection（唯一 M0→M1 硬阻塞）：**
   - 必须通过 GitHub 远端实查确认；在仓库管理员完成 `.github/BRANCH_PROTECTION.md` Mode 1 激活并运行校验脚本返回 `EXIT 0` 之前，保持 **`BLOCKED / NOT_ACTIVE`**，不得弱化保护标准或绕过分支保护。
2. **Audit 3 `F-001` Post-Round-3 跨行修复说明：**
   - `scripts/verify-ci-integration-coverage.mjs` 跨行续行符修复已在本地由 5/5 单测与 61/61 实跑验证，将在推送后的远程 GitHub Actions `unit` Job 中再次接受独立 CI 执行验证。
3. **非阻塞 P3 延后项：**
   - `A2:F-009`（LOW）：`CapabilitiesTab.tsx` stdio 重连参数标签可补充 JSON 数组输入提示。
   - 既有 M1 期架构/安全排期项（`RLS-PLAN-A` 0011 切库、`API Authorization Gap Plan` 中 M1 排期 API、`company_guard` 热点监控与 Q-14 跨主机恢复锚点）继续严格归属 M1 阶段执行，不混入 M0 收口。
4. **严格保留的 Founder 审批权：**
   - 本报告不自动合并 PR #1，不宣布 M0 关闭，不启动 M1 开发；最终合并与阶段放行完全由 Founder 审查并明确批准。
