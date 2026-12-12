# OPC OS M0 收口准备 — CrossVerify 六角色独立交叉审查与主模型统一裁决报告（CrossVerify Six-Role Adjudication Report）

> [!NOTE]
> ### 历史审查快照与后续演进横幅（Historical Snapshot & Post-Audit Progression Banner）
> - **历史冻结范围（Historical Record Preserved Verbatim）：** 本文档正文完整保留 `2026-12-11T13:53:35Z–14:26:10Z` UTC 在变更前基线 `5399b58` 之上对 M0 收口准备包执行的 3 场六角色 CrossVerify 独立审查与裁决记录（`aud_46ec913426cadeba` / `dec_abe47060203f`、`aud_c0a3e689aef530ae` / `thr_90b0a926a542888c` / `dec_e4511ef4efaa`、`aud_92aa9673f92522b6` / `dec_bcc981f3aa53`），该批次随后入库 `27c21694efa93bb82fa2ea79d7cfd1b44a346960`（`27c2169`）并获远端 GitHub Actions Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247)（`499s`）9/9 PASS。正文中的 `M1-G07 BLOCKED` 与 `verified_whitelist_count = 0` 反映**当时审查时点的历史事实**，刻意不改写历史三场审计原文。
> - **后续正式演进（Subsequent Closure in `ea4f41c`）：** 在上述审查与 `27c2169` 入库之后，Founder `zcking2026-cpu` 于 **`2026-12-11T15:26:00Z`**（提交 `ea4f41cf984951fc819d69298840758a92841b36` [`ea4f41c`]，Push CI Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) `838s` 9/9 PASS；PR #1 `pull_request` Run [`#48824332452`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48824332452) `8/9` 偶发金丝雀竞态正在 PR #1 修复）依照 `thr_90b0a926a542888c` / `dec_e4511ef4efaa` 收敛确立的 **Path B** 门禁，签署书面 `Q-15` 采集政策修订、人工浏览器直接捕获 4 页 NVD API ToU PDF（`519,688 B`）、归档 IETF IPMC `/tlp/` 核实 TLP 5.0 `CURRENT_CONFIRMED` 并签收全部 5/5 `MVP-02` 源（**`verified_whitelist_count = 5`**，有效期 `2027-06-01T00:00:00Z`，`github-releases-ghsa` 严格限定 GHSA-only，`automated_ingestion_blocked = true`），正式闭环 **`M1-G07 / BLK-C01`**。截至当前，M1 门禁已推进至 **`7/10` CLOSED**，唯一剩余前置硬阻塞为仓库管理员 **`M1-G08`**（Branch Protection `NOT_ACTIVE`），总体裁定维持 **`M0 NOT_CLOSED / DO NOT ENTER M1`**。现行权威状态请以 [`M0_STATUS_INDEX.json`](./M0_STATUS_INDEX.json) 与 [`M0_FINAL_ACCEPTANCE_PACKAGE.md`](./M0_FINAL_ACCEPTANCE_PACKAGE.md) 为准。

> ### 版本与审查基线元数据（6-Field Consistency Header — Historical `27c2169` Audit Snapshot）
> - **Pre-Change Verified Baseline SHA:** `5399b5818213b43e1b1e7113b97a2f2adc5028a3` (`5399b58`, `feat/v4-realignment-stage0-m0`; GitHub Actions Run [`#48782585199`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48782585199), `run_number: 20`, `app_id: 15368`, UTC `2026-12-11T12:27:48Z–12:36:23Z`, **9/9 Checks `completed/success`**, `.github/workflows/ai-ux-live.yml` 零自动触发)
> - **Reviewed Package Scope:** 叠建于 `5399b58` 之上的 M0 最终收口准备包（[M0_STATUS_INDEX.json](./M0_STATUS_INDEX.json)、[m0-governance-status-index.test.ts](../../tests/unit/m0-governance-status-index.test.ts)、`docs/compliance/` `BLK-C01` 五源预审包、[`.github/BRANCH_PROTECTION.md`](../../.github/BRANCH_PROTECTION.md) 与 [BRANCH_PROTECTION_VERIFICATION.md](./BRANCH_PROTECTION_VERIFICATION.md)、全量同步治理文档、[M0_FINAL_ACCEPTANCE_PACKAGE.md](./M0_FINAL_ACCEPTANCE_PACKAGE.md)、[M1_M15_EXECUTION_ROADMAP_BASELINE.md](./M1_M15_EXECUTION_ROADMAP_BASELINE.md) 及本报告；待提交推送后由远端 CI 复验）
> - **CrossVerify Model Roster (Honest Disclosure — Zero Fabricated Families):**
>   - **主模型（Primary / Adjudicator）：** Host Family `google`（Antigravity 主控架构师/裁决者）
>   - **独立跨族审查模型（External Cross-Family Reviewer）：** `gpt-sol62`（`codex/gpt-6.2-sol`, provider `magpie`, family `openai` — 经 `verify_models` 实查为当前环境唯一可用跨族外部审查模型；`agy-gemini4-neon` 属 `google` 同族并已按 CrossVerify 同族排除策略自动剔除，**绝不伪造未配置模型族参审**）
> - **Review Execution Window (UTC):** `2026-12-11T13:53:35Z` – `2026-12-11T14:26:10Z`（3 场并行专题审查 × 3 轮满额复核 + 1 轮跨模型技术辩论 `verify_discuss` + 3 份不可变裁决账本 `verify_decide`）
> - **Overall Stage Verdict Preserved:** **`M0 NOT_CLOSED / DO NOT ENTER M1`** | `M0_REMAINING_WORK` | `NOT PRODUCTION-READY` | `REAL_PRODUCTION_BUSINESS = 0`（严格保留 `M1-G07` 人类 Founder/法务 `BLK-C01` 与 `M1-G08` 仓库管理员 Branch Protection 两大硬阻塞；零代码/迁移/`opc_dev` 违规改动）

---

## 1. 六角色审查矩阵与 CrossVerify 会话总账

为覆盖全部 **6 大强制审查角色**（架构、安全、数据库、合规、工程、治理）并遵守 CrossVerify 并发上限（`<= 3–4` 并发会话以防上游限流），本轮于 `2026-12-11T13:53:35Z` 同轮并行启动 **3 场专题独立审查**，随后围绕存在治理权限张力的核心争议项开展多轮 `verify_discuss` 技术辩论，并由主模型经 `verify_decide` 逐场落账不可变裁决记录：

| 专题审计场次 | 覆盖审查角色（6/6 全覆盖） | CrossVerify `audit_id` | 外部审查模型 | Round 1 原始发现数 (`C/H/M/L`) | 辩论线程 (`verify_discuss`) | 主模型裁决 ID (`verify_decide`) | 主模型裁决结论 |
|---|---|---|---|---|---|---|---|
| **Audit 1：架构 + 数据库** | **1. 架构审查**（`Q-13`/`ADR-0016`/M1–M15 防越界）<br>**3. 数据库审查**（`0000..0010` 不可变/锁序/事务/DR/`0011` RLS 角色契约） | `aud_46ec913426cadeba` | `gpt-sol62` (`codex/gpt-6.2-sol`, `openai`) | `0C / 5H / 5M / 0L`（10 项） | —（全部具精确代码/迁移实证，直接采纳修复） | **`dec_abe47060203f`** | **`ACCEPT`**（10/10 全部采纳并落地修复） |
| **Audit 2：安全 + 合规** | **2. 安全审查**（租户隔离/权限/`DENY`/Branch Protection/`API_AUTHORIZATION_MATRIX_AUDIT`）<br>**4. 合规审查**（`BLK-C01` 5 源快照/SHA-256/NVD 零绕过/`verified_whitelist_count=0`） | `aud_c0a3e689aef530ae` | `gpt-sol62` (`codex/gpt-6.2-sol`, `openai`) | `0C / 2H / 5M / 0L`（7 项） | **`thr_90b0a926a542888c`**<br>（`prop_47202f2ebba3dbe8`，针对 `F-001` Q-15 人工采集规则 vs 2026-12-11 Founder 指令开展多轮辩论并收敛） | **`dec_e4511ef4efaa`** | **`PARTIAL_ACCEPT`**（`F-002..F-006` 全量 `ACCEPT`；`F-001` 经辩论收敛双轨采集门禁；`F-007` 立即修复矩阵文案并 `DEFER` OpenAPI 200 措辞微调至 Stage 2 `BLK-E06`） |
| **Audit 3：工程 + 治理** | **5. 工程审查**（`m0-governance-status-index.test.ts` 质量/CI 锁步/技术债诚实度）<br>**6. 治理审查**（`29/22=51` Founder 签批/`8/44` ADR/验收包 12 节/跨文档一致性） | `aud_92aa9673f92522b6` | `gpt-sol62` (`codex/gpt-6.2-sol`, `openai`) | `0C / 2H / 3M / 1L`（6 项） | —（全部具明确测试与流程实证，直接采纳修复） | **`dec_bcc981f3aa53`** | **`ACCEPT`**（6/6 全部采纳并落地修复） |

> **去重统计：** 三场审查共报告 `23` 条原始发现，其中 `A1:F-001`、`A2:F-002`、`A3:F-001` 共同指向“本裁决报告尚未生成导致 `m0-governance-status-index.test.ts` 测试 5 失败”这一先验时序缺口，去重后共计 **21 项独立发现**（`0 CRITICAL / 7 HIGH / 13 MEDIUM / 1 LOW`）。最终主模型裁决汇总：**19 项 `ACCEPT`**、**2 项 `PARTIAL_ACCEPT`（含 1 项子范围 `DEFER`）**、**0 项盲目 `REJECT`**。

---

## 2. 跨模型核心争议与 `verify_discuss` 多轮技术辩论实录

### 争议焦点：`A2:F-001` — `BLK-C01` 官方许可页面预采集权限冲突（`thr_90b0a926a542888c`）

- **冲突本质：**
  1. **外部模型主张（`gpt-sol62`, `CLAIM` / `DEFEND`）：** 已签 Wave 3 `Q15_MVP_COMPLIANCE_CONTRACT_BRIEF.md:56` 与 `FOUNDER_DECISIONS.md:157` 明确将正式官方 ToS/许可归档采集权限保留给人类 Founder/法务；虽然 `BLK_C01_REVIEW_MANIFEST.json` 保持 `verified_whitelist_count = 0` 且零升级 `VERIFIED`，但原签收清单未强制要求人类对 Agent 已采集的 10 份 HTML 页面执行重新采集或签署书面政策修订，存在越权沿用风险。
  2. **主模型反驳与方案（`primary`, `PROPOSE`, `prop_47202f2ebba3dbe8`）：** 2026-12-11 Founder 执行指令任务二显式授权 Agent 搜集官方材料、整理证据、生成待审查文件、检查哈希并生成归档清单（同时严禁代签、严禁推测、严禁升级 `VERIFIED`、严禁开启抓取）；若直接删除 10 份预采集 HTML，反而违背“不要把 Founder 变成人工文件搬运工”的最高指令。因此提议**双轨权威收口**：明确将全部 10 份 Agent 抓取文件标注为 `PRELIMINARY_AGENT_PRE_REVIEW_ONLY`（本身**零合规签收效力**），并在签收门禁中强制 Founder/法务二选一——**(Path A，Q-15 缺省路径)** 在人类浏览器中独立重新抓取并重算哈希，或 **(Path B，Founder 书面修订路径)** 人工核验每份预审文件的官方 URL、法律原文与 SHA-256 并签署显式书面 `Q-15` 采集政策修订；且在两条路径下，`nvd.nist.gov/developers/terms-of-use` 人类浏览器保存与逐源法务签收均为硬性前提。
  3. **多轮辩论收敛（`msg_c617da194dc5c343`）：** `gpt-sol62` 审阅仓库全部 9 份证据文件后明确确认：只要签收包与 M1 准入清单将 Agent 抓取标注为预审初步材料，并强制要求 Path A（人工全量重抓重算哈希）或 Path B（人工核验 URL/正文/SHA-256 + 落盘 Founder 书面 `Q-15` 修订），同时保留 NVD 人工保存与逐源法务签收，即可完全闭合 `F-001` 合规缺口。
  4. **主模型最终裁决（`dec_e4511ef4efaa`, `PARTIAL_ACCEPT`）：** 采纳收敛后的 `prop_47202f2ebba3dbe8`，拒绝“删除全部 10 份预审快照”的破坏性替代方案，在 `docs/compliance/` 全部 7 份文件及 `M0_FINAL_ACCEPTANCE_PACKAGE.md` 中完整落地双轨签收硬门禁。

---

## 3. 全量 21 项独立发现逐条裁决与修复落地总表

### 3.1 Audit 1 — 架构与数据库审查（`aud_46ec913426cadeba` · `dec_abe47060203f`）

| 编号 | 级别 | 定位坐标 | 审查发现摘要 | 主模型裁决 | 裁决理由与实际修复证据 |
|---|---|---|---|---|---|
| **`A1:F-001`** *(同 `A2:F-002` / `A3:F-001`)* | **HIGH** | `docs/governance/M0_STATUS_INDEX.json:333` | 索引要求 `M0_CROSSVERIFY_ADJUDICATION_REPORT.md` 存在，审查前尚未落盘导致单测第 5 项失败 | **`ACCEPT`** | 真实缺失；本报告即该正式裁决文档，落地后重跑 `m0-governance-status-index.test.ts` 全绿验收。 |
| **`A1:F-002`** | **HIGH** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:172` | M1 RLS 验收条件未限定角色范围，笼统要求四角色均 `rolbypassrls=false`，与暂存 `0011`（`opc_migrator`/`opc_recovery` 需 `BYPASSRLS`）冲突 | **`ACCEPT`** | 真实契约冲突（经 `0011_rls_non_superuser_candidate.sql:808` 与 `batch5-rls-migration-readiness.test.ts:3280,4041` 实证）；已将 `rolsuper=false, rolbypassrls=false` 精确限定至 `opc_app_svc`/`opc_runtime_svc`，并单独列明 `opc_migrator`/`opc_recovery` 权限与属主约束。 |
| **`A1:F-003`** | **HIGH** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:161` | 路线图将 M1 `ModelDecisionSchema` 4 原语误写为 `call_tool/wait/complete/fail`，实际代码（`packages/runtime/src/harness.ts:501`）为 `call_tool/prepare_action/ask_user/complete` | **`ACCEPT`** | 真实代码事实偏差（`CORE_ADR_DECISION_MATRIX.md:188` 亦确认通用 `WAIT` 留归内核内部）；已修正为精确 4 原语并明确区分运行态/内核操作。 |
| **`A1:F-004`** | **HIGH** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:126` | 路线图要求 M1 晋升 `0011` 与新增 `0012`，但未说明需在授权切库提交内同步演进 `scripts/verify-migrations.mjs:96` 与状态索引单测 | **`ACCEPT`** | 真实可操作性缺口；已在路线图 §2.2 与 §3.1 明确要求在授权切库提交中协调更新迁移校验器与索引单测，同时保留 `0000..0010` 不可变哈希校验。 |
| **`A1:F-005`** | **HIGH** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:116` | M1 预算自动化检查表遗漏了已签 `FOUNDER_DECISIONS.md:28` 的总计 `$100` 自动 `StopCompany` 触发与 24 小时供应商账单对账周期 | **`ACCEPT`** | 真实治理遗漏；已在 M1 能力 #5、§3.1 验收指标与退出条件中补齐日限 `$15` + 累计 `$100` 自动 `StopCompany` 触发及 24 小时对账周期验收证据。 |
| **`A1:F-006`** | **MEDIUM** | `docs/governance/Q13_DECISION_RECORD.md:90` | `wakeDueWaits` 除 `background-runtime.ts:3480` 外还存在 `:7184`（过期 setup-claim 恢复）第二活体调用点，且 `:11732,11794` 存在 `FOR SHARE` 诊断写 `opc.step.blocked_reason` | **`ACCEPT`** | 经实读 `apps/server/src/background-runtime.ts:7184,11732-11810` 确认无误；已在 `Q13_DECISION_RECORD.md`、`M0_STATUS_INDEX.json`、`M0_FINAL_ACCEPTANCE_PACKAGE.md` 与 `M1_M15_EXECUTION_ROADMAP_BASELINE.md` 同步披露双调用点与诊断写交叉索引。 |
| **`A1:F-007`** | **MEDIUM** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:635` | `INT-011` 与 `WGT-007` 在 M1 132 项快照中属 `PK08`，但防越界墙将其归入 M3 且未写明 M1 退出处置 | **`ACCEPT`** | 真实追溯歧义；已在路线图明确保留 `PK08` 原始归属并规定须在 M1 退出时作出显式切片或 Founder 书面延期至 M3 校准的正式处置。 |
| **`A1:F-008`** | **MEDIUM** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:202` | M2 架构描述 `@opc/org` 依赖 `gateway`/`runtime`，但实际 `packages/org/package.json:17` 仅依赖 `domain`/`kernel`/`shared` | **`ACCEPT`** | 真实包依赖事实偏差；已按 `packages/org/package.json:17` 修正并写明应用层调用方向及未来新增端口的评审条件。 |
| **`A1:F-009`** | **MEDIUM** | `docs/governance/M1_M15_EXECUTION_ROADMAP_BASELINE.md:612` | `LP15`（M15）硬依赖为 `LP05`，但架构/验收假设存在可选 `LP14` 可移植导出能力 | **`ACCEPT`** | 真实依赖边界漂移；已明确 `LP14` 缺席时 `LP15` 依托既有 `LP05`/M4 备份快照、DR 演练与治理台账完成交接，`LP14` 仅作增量证据。 |
| **`A1:F-010`** *(同 `A3:F-005` 迁移部分)* | **MEDIUM** | `tests/unit/m0-governance-status-index.test.ts:294` | 单测宣称验证迁移不可变性但仅核对文件数量与无 `0011` 前缀 | **`ACCEPT`** | 真实测试覆盖不足；已升级 `m0-governance-status-index.test.ts` 精确断言全部 11 份 `migrations/0000..0010` 文件名并钉死跨平台 LF 规范化 SHA-256 摘要（与 `5399b58` 一致）。 |

### 3.2 Audit 2 — 安全与合规审查（`aud_c0a3e689aef530ae` · `thr_90b0a926a542888c` · `dec_e4511ef4efaa`）

| 编号 | 级别 | 定位坐标 | 审查发现摘要 | 主模型裁决 | 裁决理由与实际修复证据 |
|---|---|---|---|---|---|
| **`A2:F-001`** | **HIGH** | `docs/compliance/BLK_C01_FOUNDER_LEGAL_SIGNOFF_PACKAGE.md:7` | Agent 预抓取官方许可页与已签 `Q-15` 人工采集条款存在权限张力，签收表未强制人类重新采集或书面政策修订 | **`PARTIAL_ACCEPT`** *(经 `thr_90b0a926a542888c` 收敛)* | 拒绝删除预审快照（以遵守 2026-12-11 Founder 执行指令），同时将全部 10 份文件显式降标为 `PRELIMINARY_AGENT_PRE_REVIEW_ONLY` 并强制双轨人工签收门禁（Path A 人工重抓重算哈希，或 Path B 人工核验 URL/正文/SHA-256 + 落盘 Founder 书面 `Q-15` 修订；NVD 人工保存恒为强制）。另增 `.gitattributes` 锁死跨 OS 原字节完整性。 |
| **`A2:F-002`** | **HIGH** | `docs/governance/M0_STATUS_INDEX.json:333` | 缺少本裁决报告导致 CI 单测失败（与 `A1:F-001` 同源） | **`ACCEPT`** | 同 `A1:F-001`，本报告发布并全绿验收集齐。 |
| **`A2:F-003`** | **MEDIUM** | `docs/compliance/BLK_C01_REVIEW_MANIFEST.json:9` | `CRAWL_DENIED` 在源码中尚无运行态外网抓取处理函数，仅为已声明契约 | **`ACCEPT`** | 真实边界澄清；已在清单、签收包、状态索引与验收包中显式区分“当前结构性阻断（零活体外部爬虫入口）”与“`CRAWL_DENIED` 作为首个未来活体抓取边界必建的 fail-closed 运行态契约”。 |
| **`A2:F-004`** | **MEDIUM** | `docs/compliance/BLK_C01_REVIEW_MANIFEST.json:14` | `sources_with_complete_official_snapshots_collected: 4` 与 `ietf-rfc-index` 带有 `missing_or_blocked_count: 1`（404/IPMC 时效核验）统计口径不一致 | **`ACCEPT`** | 真实统计歧义；已拆分为确定性三栏统计：`sources_with_zero_open_snapshot_gaps: 3`、`sources_with_advisory_currency_check_only: 1`（`ietf-rfc-index`）、`sources_with_blocking_missing_snapshot: 1`（`nist-nvd-cve-v2`），并在单测中按单源字段自动推导校核。 |
| **`A2:F-005`** | **MEDIUM** | `.github/BRANCH_PROTECTION.md:148` | 可选保护目标 `feat/v4-realignment-stage0-m0` 不在 `.github/workflows/ci.yml:9` PR 触发列表及 `§7.1` 校验分支列表内 | **`ACCEPT`** | 真实运维盲点；已明确默认 Mode 1 手册仅针对 `main` 与 `fix/core-reliability-remediation` 双受保基线，纳入 `feat/v4-realignment-stage0-m0` 须以先同步增补 `ci.yml` PR 触发器及 `§7.1` 校验脚本分支数组为硬前提。 |
| **`A2:F-006`** | **MEDIUM** | `docs/governance/BRANCH_PROTECTION_VERIFICATION.md:163` | 直接 `git push origin main` 检查未排除无变更 no-op 或过期分支拒收，也未要求验证 Mode 1 下正常 PR 可合入 | **`ACCEPT`** | 真实核验缺口；已强化激活后检查为：(1) 双基线 `verify-rulesets.sh mode1` (`EXIT 0`) 有效规则回读，(2) 受控非空测试提交确认返回显式分支保护/Ruleset 拒收，(3) 验证状态横幅更新 PR 正常合入以证无单人死锁。 |
| **`A2:F-007`** | **MEDIUM** | `docs/governance/API_AUTHORIZATION_MATRIX_AUDIT.md:176` | `#42 ReadEvents` 失败列将流建立后的撤销归在 `401` 下，而实际代码（`routes.ts:2725,2802`）对响应头后撤销发送 HTTP `200` + 终结 SSE `error` 帧并关流 | **`PARTIAL_ACCEPT`** *(OpenAPI 描述微调 **`DEFER`** 至 Stage 2 `BLK-E06`)* | 立即精准修正 `API_AUTHORIZATION_MATRIX_AUDIT.md:176` 第 11 列说明（且保持 CI Test 7 `1/1 PASS`）；为避免在 M0 治理收口阶段无谓扰动已通过 `BLK-E02` 验收的 228 路由 `docs/api/OPENAPI.yaml`，将 `OPENAPI.yaml` `200` 响应描述镜像延期至 M1 Stage 2（`BLK-E06`）一并收口。 |

### 3.3 Audit 3 — 工程与治理审查（`aud_92aa9673f92522b6` · `dec_bcc981f3aa53`）

| 编号 | 级别 | 定位坐标 | 审查发现摘要 | 主模型裁决 | 裁决理由与实际修复证据 |
|---|---|---|---|---|---|
| **`A3:F-001`** | **HIGH** | `docs/governance/M0_STATUS_INDEX.json:333` | 缺少本裁决报告导致单测失败（与 `A1:F-001`/`A2:F-002` 同源） | **`ACCEPT`** | 同 `A1:F-001`，本报告发布并全绿验收。 |
| **`A3:F-002`** | **HIGH** | `docs/governance/M0_FINAL_ACCEPTANCE_PACKAGE.md:405` | 必跑单测 `m0-governance-status-index.test.ts` 将当前阻塞态写死，导致日后合法闭环 `M1-G07`/`M1-G08` 时反而被 CI 误拒；且未阐明冻结 `PRE_M1_EVALUATION_MANIFEST.json` 的不变性角色 | **`ACCEPT`** | 极高价值工程发现；已将 `m0-governance-status-index.test.ts` 重构为**证据驱动的状态迁移安全不变量**（任一门禁离开 `BLOCKED` 必须具备完整人签/实测证据，否则 fail-closed；证据齐备时允许合法状态演进），并在验收包 §11 明确 `PRE_M1_EVALUATION_MANIFEST.json` 为不可变冻结 `BLK-E04b` 快照（不得在 `BLK-C01` 签收时篡改）。 |
| **`A3:F-003`** | **MEDIUM** | `docs/governance/API_AUTHORIZATION_GAP_PLAN.md:11` | 被 `M1_ENTRY_BLOCKER_REGISTER.md:13` 引用但仍将 Wave 2 `13/28/0/3` 与 `BLK-E02` 阻塞标为 `Current Status` | **`ACCEPT`** | 真实跨文档漂移；已在 `API_AUTHORIZATION_GAP_PLAN.md` 顶部增补 Wave 2 历史快照与取代横幅，指向 `14/27/0/3` Stage 1 已闭环现状并保留 Stage 2/3 排期正文。 |
| **`A3:F-004`** | **MEDIUM** | `tests/unit/m0-governance-status-index.test.ts:414` | 跨文档测试未校验验收包 12 节编号、精确 `M1-G01..G10` 集合与门禁汇总行推导一致性 | **`ACCEPT`** | 真实测试覆盖缺口；已强化单测断言 `M0_FINAL_ACCEPTANCE_PACKAGE.md` 全部 12 节编号、精确 `M1-G01..G10` 无重复集合、由逐行状态推导汇总计数，并直接解析验收包与阻塞登记簿门禁表比对 `BLOCKED` 集合。 |
| **`A3:F-005`** | **MEDIUM** | `tests/unit/m0-governance-status-index.test.ts:294` | `Q-13` 仅测数组长度、迁移未校验精确 11 文件名与基准哈希 | **`ACCEPT`** | 真实测试覆盖缺口；已在单测中增加 `ADR-0016` 4 条款核心语义与 `Q13_DECISION_RECORD.md`/`CORE_ADR_DECISION_MATRIX.md` 对齐校验，并精确钉死 `migrations/0000..0010` 全部 11 个文件名与 LF 规范化 SHA-256 摘要。 |
| **`A3:F-006`** | **LOW** | `docs/governance/FOUNDER_DECISION_WAVE_PLAN.md:28` | 汇总表列名 `对应实际签批数` 展示未签待办槽位数（`7/3/6/5`、合计 `50`），易令读者误判已全签 | **`ACCEPT`** | 真实文案歧义；已更名为 `对应可执行签批槽位` 并将 `0/21 OPEN` 清晰表述为 `0/21 已签（21 项待签）`，同时原样保留 §4 51 项核验表。 |

---

## 4. 跨角色交叉验证结论与保留边界

1. **所有 6 大审查角色共同确认的无争议事实：**
   - `Q-13` / `ADR-0016` PostgreSQL 单一业务状态权威边界与仓内代码一致，零 Temporal SDK 依赖，活跃 `migrations/0000..0010` 零修改，暂存 `0011` 未违规晋升，`opc_dev` 维持 `0/129` RLS 未触碰；
   - `FOUNDER_DECISIONS.md` §§1–7 精确为 `29 [x] / 22 [ ] = 51`（分节 `7/15, 9/0, 2/1, 6/2, 4/0, 1/1, 0/3`），Bucket 1 M0→M1 强制决策 100% 闭环；
   - 全部 5 项 `MVP-02` 候选源均完整保留（零擅自缩减），`verified_whitelist_count = 0`，自动化外网抓取保持阻断，无任何 Agent 代签法务授权或绕过 `nvd.nist.gov` Cloudflare 验证；
   - 总体阶段裁定严格维持 **`M0 NOT_CLOSED / DO NOT ENTER M1`（`M0_REMAINING_WORK`）**，高测试通过率绝不抵消 **`M1-G07`（人类 `BLK-C01`）** 与 **`M1-G08`（管理员 Branch Protection `NOT_ACTIVE`）** 两大硬阻塞。
2. **Round 2 复核与二次微调闭环记录（`2026-12-11T14:15Z–14:17Z`）：**
   - **Audit 1（`aud_46ec913426cadeba`, Round 2）：** 全部 **5/5 HIGH**（`F-001`–`F-005`）及 `F-008`/`F-009` 均获独立验证为 **`FIXED`**；残余 3 项 MEDIUM（`F-006` `CORE_ADR_DECISION_MATRIX.md` & `API_AUTHORIZATION_GAP_PLAN.md` 同步补齐 `background-runtime.ts:7184` 第二调用点、`F-007` M1 退出清单增补 `INT-011`/`WGT-007` 显式切片与移交记录、`F-010` 精确将单测迁移哈希标注为跨平台 LF 规范化内容校验并区分 Git 基准对比与 `migrate.ts` 原始字节账本）已全部同步收口。
   - **Audit 2（`aud_c0a3e689aef530ae`, Round 2）：** 全部 **6/6 已采纳前置发现**（`F-001`–`F-006`）获独立验证为 **`FIXED`**（`F-007` `OPENAPI.yaml` 200 响应描述镜像维持已登记的 Stage 2 `BLK-E06` `DEFER`）；针对 Round 2 新识别的 2 项测试断言精度缺陷（`F-008` 支持 Option A Rulesets 与 Option B Classic 双机制及双受保基线回读校验、`F-009` 完整校验人签有效期/商业许可/人类采集路径/NVD API ToU 归档与 IETF 现行处置），已在 `M0_STATUS_INDEX.json`、`M0_FINAL_ACCEPTANCE_PACKAGE.md` §11 与 `tests/unit/m0-governance-status-index.test.ts`（含新增正反迁移单测 Test 6）完成根治。
   - **Audit 3（`aud_92aa9673f92522b6`, Round 2）：** `F-001`/`F-003` 获验证为 **`FIXED`**；残余项（`F-002` 与 `A2:F-008/F-009` 同源 + PDF/HTML 格式自适应快照校验、`F-004` 拒绝重复门禁行并严格校验状态枚举与阻断列、`F-005` 校验 `Q-13` 4 条款/6 风险/8 排除规范文本、`F-006` 同步 `M0_FINAL_READINESS_REPORT.md:161` 与 `M1_ENTRY_BLOCKER_REGISTER.md:38` 为 `0/21 已签（21 项待签）`）已全部同步收口。
3. **Round 3 终轮独立复核结果与会后本地测试加固透明披露（`2026-12-11T14:22Z–14:26Z`）：**
   - **Audit 1（`aud_46ec913426cadeba`, 架构 + 数据库，Round 3）：** **`0 CRITICAL / 0 HIGH / 0 MEDIUM / 0 LOW`** — 全部 **10/10 项工作区发现均获独立复核确认 `FIXED`**。会话在达 `max_rounds = 3` 后返回 `ESCALATE` 的唯一原因是外部只读审查沙箱无法联网或读取本地库/外置设计书 ZIP（无法自行复查远端 Run `#48782585199`、本机 `opc_dev` 及外部压缩包；上述三项均由主控环境与远端 GitHub Actions 独立实证）。
   - **Audit 2（`aud_c0a3e689aef530ae`, 安全 + 合规，Round 3）：** `0 CRITICAL / 1 HIGH / 1 MEDIUM / 0 LOW` — 前置 `F-001`–`F-006` 及 Round 2 新增 **`F-008`（Classic-only Mode 1 分支保护校验）** 均获独立确认 `FIXED`；`F-007`（`docs/api/OPENAPI.yaml:2796` `200` SSE 响应描述镜像）按不可变裁决 `dec_e4511ef4efaa` 维持登记 **`DEFER`** 至 M1 Stage 2 `BLK-E06`（`API_AUTHORIZATION_MATRIX_AUDIT.md:176` 已修复并过测）。Round 3 仅余 1 项测试谓词 `HIGH`（`F-009`：CI 需显式强制 Path B 书面 `Q-15` 修订引用与 `ietf-rfc-index` 现行/替代快照哈希处置）。
   - **Audit 3（`aud_92aa9673f92522b6`, 工程 + 治理，Round 3）：** `0 CRITICAL / 1 HIGH / 2 MEDIUM / 0 LOW` — `F-001`、`F-003`、`F-006`（`0 LOW`）已获确认 `FIXED`；Round 3 残余 1 项测试谓词 `HIGH`（`F-002`：去除 HTML 快照任意 `10_000` 字节硬下限、补全 Path B 书面修订引用及双基线 Mode 1 回读/PR 证据校验）及 2 项未修改旧支撑报告历史摘要提示（`MEDIUM`，`API_AUTHORIZATION_REASSESSMENT.md` / `ARCHITECTURE_GAP_REGISTER.md` 均已标注为历史基线）。
   - **会后本地精准加固（诚实披露，不冒充 Round 4 跨模型复审）：** 针对 Round 3 残余的 2 项有效测试断言缺陷（`A2:F-009` 与 `A3:F-002`），主控在提交前已直接在 `docs/governance/M0_STATUS_INDEX.json` 与 `tests/unit/m0-governance-status-index.test.ts` 完成本地加固（支持 Path B `q15_amendment_ref` 强制校验、`ietf_currency_determination` 与替代快照哈希校验、去硬下限 HTML 内容格式与 SPA/Cloudflare 壳拦截校验、`mode1_readback_evidence_ref` + 双基线 `9/9` PR 运行证据校验，并全部覆盖正反单测），提交前经本地全量验证通过，并在提交推送 `27c21694efa93bb82fa2ea79d7cfd1b44a346960`（`27c2169`）后获远端 GitHub Actions Run [`#48803358247`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48803358247)（`2026-12-11T14:32:03Z–14:40:22Z`, `499s`）9/9 实测全绿确认（后续 `ea4f41c` Push Run [`#48815056521`](https://github.com/zcking2026-cpu/opc-os/actions/runs/48815056521) 延续 9/9 PASS）。遵循 CrossVerify 止损与防膨胀原则，3 场咨询性 `general_artifact` 审计均已满额 3 轮，不再为沙箱不可达外部证据或已登记的 Stage 2 延期项另起第二轮会话。
