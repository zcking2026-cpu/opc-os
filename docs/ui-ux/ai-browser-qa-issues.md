# OPC OS — Batch 5.2 AI Browser QA & Human-Centered UX 缺陷台账

- **基线版本（Before）**：`4abf5896b0799d388c1e9a897c60bc855c3c0de7`（`feat/v4-realignment-stage0-m0`）
- **审计证据来源**：
  - 修复前自动化审计数据：[before/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/before/responsive-a11y-audit.json)
  - 修复前 AI Browser QA 轨迹：[before/ai-browser-qa-trace.md](../evidence/batch5.2-browser-qa/before/ai-browser-qa-trace.md)（[JSON](../evidence/batch5.2-browser-qa/before/ai-browser-qa-trace.json)）
  - 修复后严格门禁数据：[after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)
  - 修复后 AI Browser QA 轨迹：[after/ai-browser-qa-trace.md](../evidence/batch5.2-browser-qa/after/ai-browser-qa-trace.md)（[JSON](../evidence/batch5.2-browser-qa/after/ai-browser-qa-trace.json)）
- **状态枚举**：`FIXED` / `VERIFIED` / `PARTIAL` / `BLOCKED` / `NOT_STARTED`
- **严重程度定义**：`P0` 关键操作无法完成或安全风险；`P1` 核心流程明显受阻或严重无障碍违规；`P2` 明显增加用户操作成本；`P3` 视觉、文案或细节体验问题。

---

## 汇总统计

| 严重程度 | 发现数 | `VERIFIED` | `PARTIAL` | `BLOCKED` | 说明 |
|---|---:|---:|---:|---:|---|
| **P0** | 1 | 1 | 0 | 0 | `UX-001` 移动/平板端 AI 总台发送按钮被底部导航遮挡 |
| **P1** | 5 | 5 | 0 | 0 | `UX-002`–`UX-006`（WCAG A/AA 无障碍、对比度、运维中英文割裂、失败任务状态矛盾） |
| **P2** | 4 | 4 | 0 | 0 | `UX-007`–`UX-010`（一级导航缺失/重复按钮、UUID 泄露、移动触控热区、双搜索框） |
| **P3** | 1 | 1 | 0 | 0 | `UX-011`（Batch 5.2 完成侧栏计数同步；Batch 5.3 补齐真实 PG16 `GET /api/approvals/history` 与「已处理归档」页签并复测转 `VERIFIED`） |
| **合计** | **11** | **11** | **0** | **0** | Batch 5.2 全部 11 项已收口为 `VERIFIED`；Batch 5.3 另新增活体自主发现缺陷 `UX-53-01`–`UX-53-07`（7/7 `VERIFIED`）与后续运维/体验优化待办 |

---

## 逐项缺陷记录

### UX-001

- **Issue ID**：`UX-001`
- **严重程度**：`P0`
- **状态**：`VERIFIED`
- **页面**：AI 总台对话工作区（`#/conversations`）
- **视口尺寸**：Mobile `390×844`、Tablet `768×1024`
- **用户目标**：在手机或平板浏览器中向 AI 总台发送新需求或追问补充要求。
- **实际操作步骤**：登录工作空间 → 进入 `#/conversations` → 在 `390×844` 与 `768×1024` 视口下查看底部对话输入区并尝试点击「发送」「添加素材」「深度」。
- **预期行为**：底部输入区（`.conv-composer`）及「发送」按钮完全位于固定底部导航栏（`.ws-bottom-nav`）之上，无遮挡且可直接点击。
- **实际行为（修复前）**：`layouts.css` 在 `@media (max-width: 768px)` 启用了 `position: fixed` 的 `.ws-bottom-nav`，而 `conversations.css` 仅在 `max-width: 767px` 设置 `.conv-workspace` 高度且未扣除底部导航高度，导致 `390×844` 下「发送」「添加素材」「深度」整行被完全遮挡，`768×1024` 下被拦腰截断。
- **用户影响**：移动和平板用户无法完成最核心的「发送对话/创建任务」动作。
- **修复前截图**：
  - [before/vp-mobile-390-conversations.png](../evidence/batch5.2-browser-qa/before/vp-mobile-390-conversations.png)
  - [before/vp-tablet-768-conversations.png](../evidence/batch5.2-browser-qa/before/vp-tablet-768-conversations.png)
- **修复建议与实际改动**：在 `apps/console/src/features/conversations/conversations.css` 新增 `@media (max-width: 768px)` 规则，为 `.conv-workspace` 预留 `96px + env(safe-area-inset-bottom)` 底部导航净空；同时在 `tests/browser/responsive-a11y.spec.ts` 新增 `composerOcclusionFindings` 几何边界断言，防止回归。
- **修复后截图与复测证据**：
  - [after/vp-mobile-390-conversations.png](../evidence/batch5.2-browser-qa/after/vp-mobile-390-conversations.png)（视觉复核：输入区与「发送」按钮完整可见，底部保留清晰留白）
  - [after/vp-tablet-768-conversations.png](../evidence/batch5.2-browser-qa/after/vp-tablet-768-conversations.png)（视觉复核：双栏会话与底部「发送」完全无遮挡）
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：`"composerOcclusionFindings": []`。

---

### UX-002

- **Issue ID**：`UX-002`
- **严重程度**：`P1`
- **状态**：`VERIFIED`
- **页面**：工作台首页（`#/home`）、任务详情澄清卡片（`#/tasks/:id`）
- **视口尺寸**：全部 4 种视口（`1440×900`、`1280×800`、`768×1024`、`390×844`）
- **用户目标**：借助屏幕阅读器或键盘无障碍浏览工作台与任务澄清上传区域。
- **实际操作步骤**：访问 `#/home` 与 `#/tasks/:id` → 执行 `@axe-core/playwright` WCAG 2.1 Level A/AA 扫描。
- **预期行为**：所有表单控件具备有效可访问标签，或视觉隐藏的原生文件选择器不向辅助技术暴露无标签 `input`。
- **实际行为（修复前）**：隐藏的 `<input type="file">` 缺少 `aria-label` 且未设置 `aria-hidden="true"` / `tabIndex={-1}`，在全部 4 个视口触发 WCAG 2.1 Level A `critical` 违规（`ruleId: "label"`，共 8 处）。
- **用户影响**：屏幕阅读器与键盘用户在表单遍历时会遇到无意义且无标签的隐藏输入框。
- **修复前证据**：[before/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/before/responsive-a11y-audit.json)（`home` / `task-detail` `impact: "critical", ruleId: "label"`）。
- **修复建议与实际改动**：在 `apps/console/src/features/home/HomePage.tsx` 与 `apps/console/src/features/tasks/TaskDetailPage.tsx` 的隐藏 `<input type="file">` 上补齐 `aria-label`、`aria-hidden="true"`、`tabIndex={-1}`（由显式带标签的上传按钮触发）。
- **修复后截图与复测证据**：
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：`axeSeriousOrCritical: []`（0 条 `label` 违规）。

---

### UX-003

- **Issue ID**：`UX-003`
- **严重程度**：`P1`
- **状态**：`VERIFIED`
- **页面**：全局顶栏下拉菜单（Workspace + Operations 全部 11 个鉴权路由）、工作台/交付中心卡片图标（`#/home`、`#/deliverables`）、模型与路由横向表格（`#/ops/models`）
- **视口尺寸**：全部 4 种视口（`1440×900`、`1280×800`、`768×1024`、`390×844`）
- **用户目标**：使用语音控制（WCAG 2.5.3 Label in Name）、屏幕阅读器或纯键盘无障碍操作顶栏账号菜单、交付图标与横向滚动数据表。
- **实际操作步骤**：在全部 11 个路由 × 4 种视口运行 `@axe-core/playwright` 扫描。
- **预期行为**：0 条 `serious` 级别 ARIA 与可访问名称违规。
- **实际行为（修复前）**：
  1. 顶栏账号菜单按钮 `aria-label="账号菜单：Founder QA"` / `"Account menu: Founder QA"` 与可见 DOM 文本（含头像缩写 `FQ`）不匹配，且 `HomePage` 「继续现有任务 (3)」下拉触发器 `aria-label` 缺少数量后缀，导致全站 44 处 `label-content-name-mismatch`（`serious`）；
  2. `DeliverableCard` 的 `<span className="ds-deliverable-icon" aria-label=...>` 缺少 `role="img"`，触发 8 处 `aria-prohibited-attr`（`serious`）；
  3. `DataTable` 的 `.ds-table-scroll` 在 `768×1024` / `390×844` 横向溢出容器不可键盘聚焦，触发 2 处 `scrollable-region-focusable`（`serious`）。
- **用户影响**：语音控制用户说出可见按钮文字无法激活账号菜单；键盘用户无法在平板/手机端水平滚动运维数据表。
- **修复前证据**：[before/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/before/responsive-a11y-audit.json)。
- **修复建议与实际改动**：
  - `AgentAvatar.tsx` + `composites.css`：新增 `decorative` 属性，在已有相邻姓名文本的顶栏按钮中使用 CSS `data-initials` 伪元素渲染视觉缩写，并调整 `WorkspaceLayout.tsx` / `OperationsLayout.tsx` `triggerLabel` 为 `${principalName} 账号菜单`，`HomePage.tsx` `triggerLabel` 与可见文案保持一致；
  - `DeliverableCard.tsx`：为 `.ds-deliverable-icon` 补充 `role="img"`；
  - `DataTable.tsx`：为 `.ds-table-scroll` 补充 `tabIndex={0} role="region" aria-label="可横向滚动的数据表格"`。
- **修复后截图与复测证据**：
  - [after/vp-desktop-1440-home.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-home.png)（视觉复核：头像 `FQ` 与 `Founder QA` 视觉完全一致）
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：`axeSeriousOrCritical: []`（全站 48 次扫描 0 违规）。

---

### UX-004

- **Issue ID**：`UX-004`
- **严重程度**：`P1`
- **状态**：`VERIFIED`
- **页面**：工作台（`#/home`）、任务详情（`#/tasks/:id`）、待我审批（`#/approvals`）、交付中心（`#/deliverables`）、系统设置（`#/settings`）、能力与 MCP（`#/ops/capabilities`）
- **视口尺寸**：全部 4 种视口
- **用户目标**：在浅色默认主题下清晰阅读状态徽标、任务元数据标签与主操作按钮，不产生视觉疲劳。
- **实际操作步骤**：在浅色模式下检查所有页面文本与按钮前景色/背景色对比度，并运行 axe-core `color-contrast` 校验。
- **预期行为**：常规字号文本与按钮对比度严格达到 WCAG 2.1 AA 标准（`>= 4.5:1`）。
- **实际行为（修复前）**：
  - `--ds-text-tertiary`（`#64748b`）在浅灰表面（`#f8fafc` / `#f1f5f9`）上对比度仅 `4.44:1`；
  - `--ds-warning-text`（`#b45309`）在 `--ds-warning-soft` 上对比度仅 `4.41:1`；
  - `.ops-page .btn-emerald`（`#059669` 配白字）对比度仅 `3.77:1`。
- **用户影响**：关键告警徽标、版本元信息与托管浏览器启动按钮在普通显示器或强光环境下辨识度偏低。
- **修复前截图与证据**：
  - [before/vp-desktop-1440-ops-capabilities.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-ops-capabilities.png)
  - [before/vp-desktop-1440-approvals.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-approvals.png)
  - [before/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/before/responsive-a11y-audit.json)
- **修复建议与实际改动**：在 `apps/console/src/design-system/tokens.css` 将浅色 `--ds-text-tertiary` 调整为 `#4b5563`（`>= 6.6:1`）、`--ds-warning-text` 调整为 `#92400e`（`>= 6.3:1`），并在浅色与深色双主题新增实心成功按钮令牌 `--ds-success-solid: #047857` / `--ds-success-solid-hover: #065f46`（配白字 `5.48:1` / `7.39:1`）；在 `apps/console/src/features/ops/ops-shared.css`（`.btn-emerald`）与 `components.css`（`.ds-btn--success`）统一引用该令牌，并通过深色模式 axe-core 对比度回归校验。
- **修复后截图与复测证据**：
  - [after/vp-desktop-1440-ops-capabilities.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-ops-capabilities.png)
  - [after/vp-desktop-1440-approvals.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-approvals.png)
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：0 条 `color-contrast` 违规。

---

### UX-005

- **Issue ID**：`UX-005`
- **严重程度**：`P1`
- **状态**：`VERIFIED`（说明：已定位修复 Operations 一级导航、顶栏、急停/刷新控件、核心页面标题与组织创建表单的严重中英文割裂，同时完整保留 `console-ui-refactor.test.ts` 的 13 项 M1–M7 契约标签；深层运维技术子表如 `Service Directory` 字段保持技术双语/原样，避免机械重写全站）
- **页面**：AI 运维空间（`#/ops/agents`、`#/ops/capabilities`、`#/ops/models`、`#/ops/governance`）
- **视口尺寸**：`1440×900`（全视口同步生效）
- **用户目标**：从中文工作台切换进入「AI 运维空间」后，无需重新切换语言语境即可理解导航分类、运行态状态与基础组织管理动作。
- **实际操作步骤**：在中文工作台点击左下角「AI 运维空间」→ 浏览 `#/ops/agents`、`#/ops/capabilities`、`#/ops/models`、`#/ops/governance`。
- **预期行为**：运维空间主导航、顶栏运行状态、急停/刷新按钮与核心页面标题保持与工作空间一致的中文心智模型。
- **实际行为（修复前）**：从全中文工作台切换进入运维空间后，侧栏全部突变为纯英文（`Agent & Organization`、`Capabilities & MCP`、`Models & Routing`、`Governance & Security`、`Design System`、`Dark Theme`），顶栏出现 `ACTIVE` / `Refresh` / `EMERGENCY STOP`，组织管理页主标题与创建表单亦为英文（`Organization Tree & Hierarchy`、`Create Department`），而页脚按钮却为中文「返回用户工作台」，造成明显语言割裂。AI Browser QA 同步独立检出 `UX-QA-LANG-01`。
- **用户影响**：非英语母语的业务负责人切换至运维空间查看 Agent 组织或安全控制时认知切换成本陡增。
- **修复前截图与证据**：
  - [before/vp-desktop-1440-ops-agents.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-ops-agents.png)
  - [before/vp-desktop-1440-ops-capabilities.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-ops-capabilities.png)
  - [before/ai-browser-qa-trace.md](../evidence/batch5.2-browser-qa/before/ai-browser-qa-trace.md)（`UX-QA-LANG-01`）
- **修复建议与实际改动**：在 `OperationsLayout.tsx`（含「紧急止停 / 恢复运行 / 退出登录」二次确认弹窗与安全横幅）、`OpsAgentsOrgPage.tsx`、`OrgServicesTab.tsx`、`OpsCapabilitiesMcpPage.tsx`（渲染主标题 `能力注册表与外部 MCP（Capabilities & Skills）` 显性保留契约模块名）、`OpsModelsRoutingPage.tsx`、`OpsGovernanceSecurityPage.tsx` 完成主导航、顶栏状态/控件、急停确认流、核心页头与部门创建表单的中文一致化，同时保留全部 13 个 M1–M7 契约标签以通过 `pnpm verify:console`（34/34 PASS）。
- **修复后截图与复测证据**：
  - [after/vp-desktop-1440-ops-agents.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-ops-agents.png)
  - [after/vp-desktop-1440-ops-capabilities.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-ops-capabilities.png)
  - [after/ai-qa-screenshots/qa-shot-03-tool_366ea05a-817b-4.png](../evidence/batch5.2-browser-qa/after/ai-qa-screenshots/qa-shot-03-tool_366ea05a-817b-4.png)（AI Browser QA 复测截图：`#/ops/agents` 左侧主导航、顶栏状态/急停按钮、主标题与部门创建表单已全部中文一致化）
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：`"mixedLanguageOpsRoutes": []`；[after/ai-browser-qa-trace.md](../evidence/batch5.2-browser-qa/after/ai-browser-qa-trace.md)：`UX-QA-LANG-01` 已消除。

---

### UX-006

- **Issue ID**：`UX-006`
- **严重程度**：`P1`
- **状态**：`VERIFIED`
- **页面**：我的任务（`#/tasks`）及所有复用 `getTaskStatusDisplay` 的任务卡片
- **视口尺寸**：全视口（在 `1440×900` Journey E 实测暴露）
- **用户目标**：当任务步骤执行失败时，在任务列表一眼识别异常任务并进入排查/重试。
- **实际操作步骤**：创建一个步骤状态为 `FAILED` 的任务（例如外部数据源超时失败）→ 打开 `#/tasks` → 观察顶部状态筛选标签与任务卡片右上角状态徽标。
- **预期行为**：归类在「已失败」分组下的任务，其卡片状态徽标应清晰显示红色告警状态（如「部分步骤遇阻」），而非正常推进/待验收状态。
- **实际行为（修复前）**：`apps/console/src/design-system/status/status-map.ts` 中 `classifyTaskBucket` 优先判定 `FAILED/LOST/BLOCKED` 步骤将其归入「已失败 1」，但 `getTaskStatusDisplay` 却先于失败判定检查了 `VERIFYING`，导致「已失败 1」对应的任务卡片右上角反而显示橙色「● 等待验收」，状态表达自相矛盾。
- **用户影响**：用户误以为失败任务已产出成果等待验收，延误故障介入与重试。
- **修复前截图**：[before/journey-e-01-overview-503.png](../evidence/batch5.2-browser-qa/before/journey-e-01-overview-503.png)（顶部「已失败 1」，卡片却显示「● 等待验收」）。
- **修复建议与实际改动**：在 `apps/console/src/design-system/status/status-map.ts` 的 `getTaskStatusDisplay` 中，将 `activeSteps` 存在 `FAILED/LOST/BLOCKED` 的判断提前至 `VERIFYING` 之前，使卡片状态展示与分桶分类逻辑严格一致。
- **修复后截图与复测证据**：
  - [after/journey-e-01-overview-503.png](../evidence/batch5.2-browser-qa/after/journey-e-01-overview-503.png)（视觉复核：「已失败 2」对应的两个失败任务卡片均准确显示红色「● 部分步骤遇阻」）
  - `pnpm verify:console`（含 `status-map.ts` 全套单元测试 34/34 PASS）。

---

### UX-007

- **Issue ID**：`UX-007`
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：工作空间全局侧边栏/移动端底部导航（`#/home` 等）、AI 总台对话页顶栏（`#/conversations`）
- **视口尺寸**：`1440×900`、`1280×800`、`390×844`
- **用户目标**：从任何工作空间页面一键直达「AI 总台」对话区，且在桌面端三栏工作区不被多余的移动/平板端折叠按钮干扰。
- **实际操作步骤**：登录工作空间 → 在左侧主导航寻找「AI 总台」入口 → 进入 `#/conversations` 检查三栏中央顶栏按钮。
- **预期行为**：主导航栏直接提供「AI 总台」一级入口；桌面 `1440×900` 仅展示桌面端「收起任务栏」控件，隐藏移动端会话抽屉图标与平板端「任务上下文」按钮。
- **实际行为（修复前）**：
  1. 左侧主导航仅有 5 项（工作台 / 我的任务 / 待我审批 / 交付中心 / 系统设置），缺少「AI 总台」直达项（AI Browser QA 独立检出 `UX-QA-NAV-01`）；
  2. `conversations.css` 中 `.conv-mobile-only-btn, .conv-tablet-rail-toggle { display: none; }` 优先级低于后加载的 `.ds-icon-btn` / `.ds-btn`（`display: inline-flex`），导致桌面 `1440×900` 左侧已显示会话列表、右侧已展开任务栏时，中间顶栏仍同时多出汉堡图标和重复的「任务上下文」按钮。
- **用户影响**：首次使用者寻找 AI 总台需要额外跳转；桌面端重复折叠按钮增加认知噪音与误点风险。
- **修复前截图与证据**：
  - [before/vp-desktop-1440-home.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-home.png)
  - [before/vp-desktop-1440-conversations.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-conversations.png)
  - [before/ai-browser-qa-trace.md](../evidence/batch5.2-browser-qa/before/ai-browser-qa-trace.md)（`UX-QA-NAV-01`）
- **修复建议与实际改动**：在 `WorkspaceLayout.tsx` 一级导航栏与移动端 5 格底部导航栏中加入「AI 总台」（`#/conversations`），设置页继续通过左侧抽屉与账号菜单直达；在 `conversations.css` 提高 `.conv-center-header .conv-mobile-only-btn` 与 `.conv-center-header .conv-tablet-rail-toggle` 选择器优先级；并在 `responsive-a11y.spec.ts` 新增桌面端直达导航与隐藏重复按钮回归断言。
- **修复后截图与复测证据**：
  - [after/vp-desktop-1440-home.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-home.png)（左侧主导航清晰呈现「AI 总台」）
  - [after/vp-desktop-1440-conversations.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-conversations.png)（中央顶栏仅保留「收起任务栏」，重复按钮已彻底消除）
  - [after/ai-browser-qa-trace.md](../evidence/batch5.2-browser-qa/after/ai-browser-qa-trace.md)：`UX-QA-NAV-01` 已消除。

---

### UX-008

- **Issue ID**：`UX-008`
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：待我审批（`#/approvals`）、任务详情（`#/tasks/:id`）、系统设置（`#/settings`）
- **视口尺寸**：全视口（在 `1440×900` 扫描确认）
- **用户目标**：普通业务负责人浏览待审批事项、任务概况与个人设置时，看到可读的业务名称而非 36 位内部 UUID 字符串。
- **实际操作步骤**：依次进入 `#/approvals`、`#/tasks/:id`、`#/settings`，检查默认视窗展示内容。
- **预期行为**：工作空间面向业务用户展示友好角色/短编号，完整内部 UUID 仅保留于悬停提示、复制按钮或折叠技术详情中。
- **实际行为（修复前）**：
  - `#/approvals` 审批卡片「发起方」直接渲染 36 位 UUID（且头像显示无意义前缀 `74`）；
  - `#/tasks/:id` 顶部直接渲染完整 36 位 `任务 ID：...`；
  - `#/settings` 个人资料默认网格直接暴露 `Principal ID` 与 `工作空间 ID` 两条原始 UUID。
- **用户影响**：暴露内部数据库主键增加页面信息噪音，削弱产品专业度与业务可读性。
- **修复前截图与证据**：
  - [before/vp-desktop-1440-approvals.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-approvals.png)
  - [before/journey-b-02-waiting-clarification.png](../evidence/batch5.2-browser-qa/before/journey-b-02-waiting-clarification.png)
  - [before/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/before/responsive-a11y-audit.json)（`workspaceJargonFindings` 命中 3 个路由 4 条 UUID）
- **修复建议与实际改动**：
  - `ApprovalCard.tsx`：对无显式前缀的裸 UUID `requesterPrincipalId`（可能来源于 Agent 或 Service Principal，避免误断言角色）采用中性短号 `执行主体 #XXXXXXXX` 与中性头像（仅对 `agent:` 前缀标注 `AI 专员`），并提供默认折叠、支持键盘与触控展开的 `<details>`「技术标识」披露区以查阅完整 `requesterPrincipalId`、`taskId` 与 `approvalId`；
  - `TaskDetailPage.tsx`：顶部显示易读短号 `任务编号 #XXXXXXXX`（悬停 `title` 与「复制 ID」保留完整 UUID）；
  - `SettingsPage.tsx`：将 `Principal ID` 与 `工作空间 ID` 收纳至 `<details>`「查看技术标识（账号与工作空间 ID）」折叠区。
- **修复后截图与复测证据**：
  - [after/vp-desktop-1440-approvals.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-approvals.png)（发起方中性短号显示，技术标识可键盘/触控展开）
  - [after/journey-b-02-waiting-clarification.png](../evidence/batch5.2-browser-qa/after/journey-b-02-waiting-clarification.png)（顶部显示 `任务编号 #70877D0F` + `复制 ID`）
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：`"workspaceJargonFindings": []`。

---

### UX-009

- **Issue ID**：`UX-009`
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：工作空间与运维空间顶栏、首页主提交按钮及窄屏导航抽屉（`#/home`、`#/ops/agents` 及全站）
- **视口尺寸**：Tablet `768×1024`、Mobile `390×844`
- **用户目标**：在手机与平板屏幕上单手舒适点击顶栏菜单、刷新、账号下拉菜单与首页主提交按钮，并通过导航抽屉顺畅跳转或关闭，不发生误触。
- **实际操作步骤**：在 `768×1024` 与 `390×844` 视口打开 `#/home` 与 `#/ops/agents`，测量顶栏/导航按钮及首页主提交按钮（`main button[type="submit"]`）渲染尺寸，并测试导航抽屉展开、跳转及 `Escape` 关闭。
- **预期行为**：移动端顶栏/导航核心控件及首页主提交按钮宽高均达到 `>= 40px` 舒适触控目标；`768×1024` 与 `390×844` 导航抽屉可达、点击菜单项自动关闭并跳转目标路由，且支持 `Escape` 键盘关闭。
- **实际行为（修复前）**：`打开导航菜单`（`34×34px`）、`刷新工作区状态`（`46×30px`）、`账号菜单`（`82×34px`）高度均低于 `36px` 触控门槛；首页主提交按钮采用 `.ds-btn--md` 默认 `36px` 高度。
- **用户影响**：手机端容易点偏或误触相邻顶栏控件，且窄屏主提交按钮高度偏紧。
- **修复前截图与证据**：
  - [before/vp-mobile-390-home.png](../evidence/batch5.2-browser-qa/before/vp-mobile-390-home.png)
  - [before/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/before/responsive-a11y-audit.json)（`touchTargetFindings` 3 条）
- **修复建议与实际改动**：在 `apps/console/src/layouts/layouts.css`（`@media (max-width: 768px)`）与 `apps/console/src/layouts/ops-layout.css`（`@media (max-width: 640px)`）中为顶栏菜单、刷新、下拉按钮显式设置 `min-width: 40px; min-height: 40px;`；在 `apps/console/src/features/home/home.css`（`@media (max-width: 768px)`）中将首页主提交按钮（`.home-composer-tools-right > .ds-btn[type="submit"]`）提升至 `min-height: 40px; min-width: 40px;`；并在 `tests/browser/responsive-a11y.spec.ts` 中对顶栏/导航及首页主提交按钮统一强制 `>= 40px` 门禁，同时在 `768×1024` 与 `390×844` 双视口覆盖工作空间与运维空间导航抽屉的打开、链接跳转自动关闭、Tab 焦序与 `Escape` 关闭回归校验。
- **修复后截图与复测证据**：
  - [after/vp-mobile-390-conversations.png](../evidence/batch5.2-browser-qa/after/vp-mobile-390-conversations.png)
  - [after/vp-mobile-390-home.png](../evidence/batch5.2-browser-qa/after/vp-mobile-390-home.png)
  - [after/responsive-a11y-audit.json](../evidence/batch5.2-browser-qa/after/responsive-a11y-audit.json)：`"touchTargetFindings": []`。

---

### UX-010

- **Issue ID**：`UX-010`
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：我的任务（`#/tasks`）
- **视口尺寸**：全视口（`1440×900` 首屏尤为明显）
- **用户目标**：快速按关键词筛选当前任务列表并浏览任务卡片，而无需在首屏辨别两个功能重叠的搜索框。
- **实际操作步骤**：打开 `#/tasks`，观察顶部筛选工具栏与任务卡片之间的区域。
- **预期行为**：首屏仅展示一个主搜索框，全量历史分页检索作为按需展开的次级工具，避免将任务卡片推至屏幕下半区。
- **实际行为（修复前）**：页面同时垂直堆叠了「搜索任务」与默认展开的「跨全量任务会话分页检索」两个搜索卡片，并直接暴露了「超出前 100 项快照范围」的内部实现术语，挤占首屏视觉焦点。
- **用户影响**：用户困惑两个搜索框有何区别，且增加了首屏滚动距离。
- **修复前截图**：[before/vp-desktop-1440-tasks.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-tasks.png)
- **修复建议与实际改动**：在 `apps/console/src/features/tasks/MyTasksPage.tsx` 将全量历史分页检索收纳为工具栏中的「历史全量检索」按需展开按钮（由 `archivePanelOpen` 唯一控制显隐，保留检索结果/错误状态，点击「收起」可随时收起并将键盘焦点归还工具栏按钮），并改写提示文案为业务语言（去除「前 100 项快照」技术表述）。
- **修复后截图与复测证据**：
  - [after/vp-desktop-1440-tasks.png](../evidence/batch5.2-browser-qa/after/vp-desktop-1440-tasks.png)（视觉复核：首屏清爽呈现单一主搜索栏 + 任务卡片网格，工具栏清晰提供「历史全量检索」与「按任务 ID 直达」按需展开）

---

### UX-011

- **Issue ID**：`UX-011`
- **严重程度**：`P3`
- **状态**：`VERIFIED`（Batch 5.2 完成侧边栏计数同步；Batch 5.3 零迁移补齐真实 PG16 驱动的 `GET /api/approvals/history` 后端接口与「已处理归档」标签页，并经集成测试、Playwright 确定性回归与活体 AI Goal C 复测确认）
- **页面**：工作空间侧边栏 + 待我审批（`#/approvals`）
- **视口尺寸**：全视口
- **用户目标**：侧边栏待办数字与审批中心实际待办总数一致，且在审批完成后可直接在审批中心查阅真实已处理历史记录。
- **实际操作步骤**：预置外部审批 / 待验收 / 待澄清 → 核对侧栏与页头计数 → 完成 SoD 审批 → 切换「已处理归档」标签页并按分类筛选核验服务端落库记录。
- **预期行为**：侧边栏数字与页头总数完全一致；审批完成后真实记录即时落入「已处理归档」供分类追溯（零前端伪造数据）。
- **实际行为（修复前）**：Batch 5.2 修复前侧栏漏计待澄清且缺少历史归档接口；Batch 5.2 修复了计数同步并诚实保留归档占位。
- **用户影响**：数字不一致引发信任疑虑；审批历史查询需跳转运维空间。
- **修复前截图**：[before/vp-desktop-1440-approvals.png](../evidence/batch5.2-browser-qa/before/vp-desktop-1440-approvals.png)（左侧 `2` vs 页头 `共 3 项待处理`）。
- **修复建议与实际改动**：
  - Batch 5.2：在 `apps/console/src/design-system/status/status-map.ts` 抽离 `countPendingVerifyingItems`，对齐侧栏与页头待处理总数。
  - Batch 5.3：在 `apps/server/src/routes.ts` 新增 `GET /api/approvals/history`（经 `authenticateBearerRequest` + `CommandBus` `QueryAuthorizedView` 授权，零 SQL 迁移直查真实 PG16 `opc.approval`/`opc.action_intent`/`opc.audit_log`/`opc.step_result`/`opc.clarification_request`，按内核时间语义区分 `effectiveLifecycleStatus` 与原始 `decisionOutcome`）；在 `apps/console/src/api.ts`、`router.tsx`、`ApprovalsPage.tsx` 新增「已处理归档」标签页及全量/外部动作授权/阶段验收/待澄清答复分类筛选。
- **修复后截图与复测证据**：
  - 集成测试：`tests/integration/approval-history-api.test.ts`（**3/3 PASS**，验证 401/403/400 鉴权与校验、真实 PG16 审批/验收/澄清归档、租户隔离、过期语义与全响应 token 形态 / 32 位十六进制 URL 主机名脱敏并保留干净跳转目标）
  - 确定性浏览器验收：[deterministic-captures/journey-d-02b-approval-history.png](../evidence/batch5.3-autonomous-ux/deterministic-captures/journey-d-02b-approval-history.png)
  - 活体 AI Goal C 复测截图：[live-campaign-after/goal-C/qa-shot-07](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-C/ai-qa-screenshots/qa-shot-07-tool_3f15760a-668e-4.png)（视觉复核：SoD 批准邮件后活体 AI 自主点击「查看已处理审批归档」，真实 PG16 审批记录即时呈现于「已处理归档 1」）

---

## Batch 5.3 — 活体自主 AI UX 发现与闭环台账

- **基线版本**：`7ad767123411819772944cc4d595d8b06a148cb8`（Batch 5.2 GitHub Actions 9/9 GREEN）
- **活体模型与网关**：`codex/gpt-6.2-sol`（本地 Magpie OpenAI-compatible 网关，`OPC_AI_QA_LIVE=1`，强隔离测试库 + 独立计费信封 + 11 工具安全白名单 + 括号化前后快照截图强绑定）
- **可复现 CLI 命令**（与 `.github/workflows/ai-ux-live.yml` 及 `package.json` `"qa:ai-browser": "tsx scripts/ai-browser-qa.ts"` 一致，支持 `--live`、`--goal`、`--model`、`--max-budget-micro-usd`、`--output-dir`）：
  `OPC_AI_QA_LIVE=1 pnpm exec tsx scripts/ai-browser-qa.ts --live --goal=all --max-budget-micro-usd=12000000 --output-dir=docs/evidence/batch5.3-autonomous-ux/live-campaign-after`
  （或 `OPC_AI_QA_LIVE=1 pnpm qa:ai-browser -- --live --goal=all --max-budget-micro-usd=12000000 --output-dir=docs/evidence/batch5.3-autonomous-ux/live-campaign-after`）
- **修复前活体证据**：
  - 首次全目标扫描（Before）：[live-campaign-before/ai-ux-suite-summary.md](../evidence/batch5.3-autonomous-ux/live-campaign-before/ai-ux-suite-summary.md)（3/7 目标通过，10/16 路由，消耗 `4,445,374 micro-USD`，23 条带截图证据发现）
  - 首次 Goal A 活体探针：[live-probe-a/goal-A/ai-browser-qa-trace.md](../evidence/batch5.3-autonomous-ux/live-probe-a/goal-A/ai-browser-qa-trace.md)（消耗 `964,364 micro-USD`，4 条带截图证据发现）
- **修复后活体复测证据（After）**：
  - 完整全目标复测：[live-campaign-after/ai-ux-suite-summary.md](../evidence/batch5.3-autonomous-ux/live-campaign-after/ai-ux-suite-summary.md)（**7/7 目标 A–G 全部 `PASSED`，16/16 路由完整覆盖且 `conversations` 总台入口与 `conversation-thread` 任务会话严格分离**，126 次真实 MCP 调用，38 张校验 PNG，0 令牌泄露，消耗 `6,775,956 / 12,000,000 micro-USD`）
  - 确定性截图归档（含 4 类确认弹窗与窄屏 2 击抽屉）：[docs/evidence/batch5.3-autonomous-ux/deterministic-captures/](../evidence/batch5.3-autonomous-ux/deterministic-captures/)
  - Batch 5.3 自动化回归验证：`pnpm typecheck`（EXIT 0）、`pnpm typecheck:console`（EXIT 0）、`pnpm verify:console`（**35/35 PASS**）、`pnpm test:unit`（**35 文件 / 461/461 PASS**，含 `ai-browser-qa-controls.test.ts` **31/31 PASS**）、`pnpm test:migrations`（**11/11 PASS**）、`tests/integration/approval-history-api.test.ts`（**3/3 PASS**）、`pnpm test:browser`（**16/16 PASS**）

### Batch 5.3 汇总统计

| 类别 | 项数 | `VERIFIED` | `NOT_STARTED` | 说明 |
|---|---:|---:|---:|---|
| **Batch 5.2 第十一节遗留项收口** | 3 | 3 | 0 | `UX-011` 真实 PG16 归档、窄屏跨空间 `4 → 2` 次点击（`<= 768px`）、4 类危险确认弹窗展开态抓图与回归断言 |
| **Batch 5.3 活体新发现并闭环修复（`UX-53-01`–`UX-53-07`）** | 7 | 7 | 0 | 全部经真实重构建 → 重启页面 → 同目标活体复测 + 确定性回归验证 |
| **活体复测剩余观察项（1 组已归档 `P1–P2` 夹具产物观察 + 11 组 `P2–P3` 次级优化项）** | 12 | 0 | 12 | 诚实登记至下方剩余缺口表（含 Goal A `F-01` `[P1]` / `F-02` `[P2]` 离线夹具示例正文归档记录），不掩盖、不虚报为已修复 |

---

### UX-53-01

- **Issue ID**：`UX-53-01`（原活体发现 ID：`F01`）
- **严重程度**：`P1`（核心任务对话状态误导，存在重复误触启动风险）
- **状态**：`VERIFIED`
- **页面**：任务专属对话（`#/conversations/:threadId`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：在 Goal A 中从 AI 总台提交需求并点击「确认并启动任务」后，跳转至任务专属对话并等待成果进入「等待验收」；中央对话区原方案卡仍显示「可编辑确认」与醒目蓝色「确认并启动任务」按钮（MCP `callId`: `tool:db668183-4d03-4a27-b55d-d761e2476bc8:c0fe024a-5355-44d9-82c5-dcc9bf83057c:1:11`）。
- **修复前截图**：[live-probe-a/goal-A/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-probe-a/goal-A/ai-qa-screenshots/qa-shot-03-tool_db668183-4d03-4.png)
- **实际改动**：修改 `apps/server/src/founder-threads-routes.ts`（查询范围覆盖 `pd.thread_id = $2 OR pd.task_thread_id = $2`，仅按 `meta_json.dispatchRef` 绑定真正启动的那条方案）与 `apps/console/src/features/conversations/MessageStream.tsx`，仅对具备匹配 `DISPATCHED` 快照的选中方案渲染绿色「已确认并启动」徽标与「查看任务详情」入口，将同会话复制带入的早期未选中草案渲染为只读「历史草案 · 未启动」（无确认徽标、无启动按钮）；在 `tests/browser/journeys-core.spec.ts` 新增双方案仅启动其二并刷新复核的确定性回归断言。
- **修复后截图与活体复测证据（After）**：[live-campaign-after/goal-A/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-04-tool_b5a3f93d-2dc0-4.png)（视觉复核与 Goal A 复测轨迹确认：原方案卡显示「已确认并启动」+「查看任务详情」，`F01` 彻底消失）。

### UX-53-02

- **Issue ID**：`UX-53-02`（原活体发现 ID：`UX-01` / `F02` / `B-02`）
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：任务详情（`#/tasks/:id`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：在 Goal A 与 Goal B 中打开「等待验收」状态的任务详情，顶部显示「成果已产出」，但进度条标签为「执行进度：已完成 0 / 1 个执行阶段 · 1 个待验收 0%」，造成「成果已产出却仍显示执行 0%」的认知矛盾（`callId`: `tool:543ff749-5618-400b-ad92-fbb6194baea0:44cf0ab0-db77-4127-857f-db7a9d7effbd:1:10`）。
- **修复前截图**：[live-campaign-before/goal-A/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-A/ai-qa-screenshots/qa-shot-03-tool_543ff749-5618-4.png)
- **实际改动**：修改 `apps/console/src/features/tasks/TaskDetailPage.tsx`，在存在待验收阶段时将标签改为「验收进度」，明确展示「已验收通过 X / Y 个执行阶段 · Z 个已产出待验收」。
- **修复后截图与活体复测证据（After）**：[live-campaign-after/goal-A/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-05-tool_b5a3f93d-2dc0-4.png)（Goal A/B 复测均不再报出进度条矛盾）。

### UX-53-03

- **Issue ID**：`UX-53-03`（原活体发现 ID：`UX-02` / `F04`）
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：任务详情（`#/tasks/:id`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：在 Goal A 打开待验收任务详情时，首屏优先级仅显示裸代码 `P0` 且缺少直达待验收成果的按钮，下方「下一步」要求核对待验收正文但首屏操作行只有绿色「确认结案」（`callId`: `tool:543ff749-5618-400b-ad92-fbb6194baea0:44cf0ab0-db77-4127-857f-db7a9d7effbd:1:10`）。
- **修复前截图**：[live-campaign-before/goal-A/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-A/ai-qa-screenshots/qa-shot-03-tool_543ff749-5618-4.png)
- **实际改动**：修改 `apps/console/src/features/tasks/TaskDetailPage.tsx` 与 `Timeline.tsx`，将优先级卡片统一本地化为与内核调度降序（`ORDER BY t.priority DESC`）严格一致的业务中文（`紧急 (优先级 ≥3)` / `高 (优先级 2)` / `较高 (优先级 1)` / `常规 (默认)` / `低 (优先级 <0)`），并在存在待验收阶段时于首屏操作行突出主按钮「核对待验收成果」（点击直接平滑定位至首个待验收阶段节点）。
- **修复后截图与活体复测证据（After）**：[live-campaign-after/goal-A/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-05-tool_b5a3f93d-2dc0-4.png)（视觉复核：显示「紧急 (P0)」与首屏蓝色「核对待验收成果」主按钮）。

### UX-53-04

- **Issue ID**：`UX-53-04`（原活体发现 ID：`E-01` / `E-03`）
- **严重程度**：`P1`（失败任务状态表达矛盾，核心排障原因埋藏过深）
- **状态**：`VERIFIED`
- **页面**：失败任务详情（`#/tasks/:id`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：在 Goal E 打开执行失败的任务详情时，「当前卡点」未展示具体失败原因（原因被埋在下方「历史验收备注」），且已失败步骤的元数据竟错误显示「交付于 刚刚」，与下方「该阶段暂未产出正文成果」直接矛盾（`callId`: `tool:5bb7e769-fcc9-4043-ade4-95fb48820653:51c3f6ce-a62b-4cd7-a624-51f5f6888f66:1:9`）。
- **修复前截图**：[live-campaign-before/goal-E/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-E/ai-qa-screenshots/qa-shot-03-tool_5bb7e769-fcc9-4.png)
- **实际改动**：修改 `apps/server/src/founder-desk-routes.ts`、`apps/console/src/api.ts` 与 `apps/console/src/features/tasks/TaskDetailPage.tsx`，在「当前卡点」与失败步骤告警框中前置展示经脱敏的业务失败原因与恢复指引，并严格按验收结论显示时间标签（仅在 `verificationVerdict === 'FAIL'` 且具备真实 `verifiedAtIso` 时标注「失败于」，其余失败/重试/无验收时间场景一律使用中性「记录于」，杜绝「交付于」）；在 `tests/browser/journeys-core.spec.ts` 新增覆盖 `FAIL`/`RETRY`/`NULL` 三种分支的确定性回归断言。
- **修复后截图与活体复测证据（After）**：
  - 活体 Goal E 复测截图：[live-campaign-after/goal-E/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-03-tool_6d2994b2-591e-4.png)（Goal E 复测在 `#/tasks/:id` 实现 **0 条缺陷**！）
  - 确定性 Journey E 截图：[deterministic-captures/journey-e-02-failed-task-detail.png](../evidence/batch5.3-autonomous-ux/deterministic-captures/journey-e-02-failed-task-detail.png)

### UX-53-05

- **Issue ID**：`UX-53-05`（原活体发现 ID：`OPC-A-03`）
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：系统设置（`#/settings`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：活体探针进入面向业务负责人的工作空间 `#/settings` 后，在配额只读卡与通知偏好中发现直接暴露底层字段名与技术缩写（`maxAgents`、`maxRequests`、`maxQueued`、`maxWaitMs` 与 `CAS`）。
- **实际改动**：修改 `apps/console/src/features/settings/SettingsPage.tsx`，全面替换为业务中文配额名称与并发保护说明，在 `tests/browser/responsive-a11y.spec.ts` 新增回归断言禁止上述底层变量名出现在 `#/settings`。
- **修复后截图与活体复测证据（After）**：[live-campaign-after/goal-B/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-B/ai-qa-screenshots/qa-shot-05-tool_4c76ec8d-b813-4.png)（Goal B 复测在 `#/settings` 零技术字段泄露）。

### UX-53-06

- **Issue ID**：`UX-53-06`（原活体发现 ID：`B-01` / `C-04` / `C-05`）
- **严重程度**：`P2`
- **状态**：`VERIFIED`
- **页面**：待我审批（`#/approvals`）与治理与安全控制（`#/ops/governance`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：Goal B 提交澄清后成功横幅缺少直达任务的入口（`B-01`）；Goal C 进入 `#/ops/governance` 后页签与急停卡片混用英文（`Emergency Stop`、`ACTIVE`），且待审批空态缺少回溯已处理审批归档的快捷按钮（`C-04`/`C-05`）。
- **修复前截图**：
  - [live-campaign-before/goal-B/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-B/ai-qa-screenshots/qa-shot-03-tool_6e1d5180-1001-4.png)
  - [live-campaign-before/goal-C/qa-shot-02](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-C/ai-qa-screenshots/qa-shot-02-tool_55bd5159-2f70-4.png)
- **实际改动**：在 `apps/console/src/features/approvals/ApprovalsPage.tsx` 澄清成功横幅中新增「查看任务进展」按钮；在 `apps/console/src/features/ops/OpsGovernanceSecurityPage.tsx` 完成页签、急停护栏卡与按钮中文化（保留 M1–M7 契约标题 `Pending Action Approvals (SoD Enforced)`），并在空态新增「查看已处理审批归档」直达入口。
- **修复后截图与活体复测证据（After）**：
  - [live-campaign-after/goal-B/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-B/ai-qa-screenshots/qa-shot-03-tool_4c76ec8d-b813-4.png)（视觉复核：「查看任务进展」按钮清晰可见且被活体 AI 真实点击直达任务详情）
  - [live-campaign-after/goal-C/qa-shot-06](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-C/ai-qa-screenshots/qa-shot-06-tool_3f15760a-668e-4.png)（视觉复核：中文页签、中文急停护栏与「查看已处理审批归档」快捷入口全部就位）

### UX-53-07

- **Issue ID**：`UX-53-07`（原活体发现 ID：`Goal G UX-01` / `UX-02`）
- **严重程度**：`P3`
- **状态**：`VERIFIED`
- **页面**：任务专属对话（`#/conversations/:threadId`）
- **视口尺寸**：Desktop `1440×900`
- **实际操作与证据（Before）**：Goal G 从长期任务详情进入任务专属对话时，欢迎区快捷操作仍为总台通用项（发起新需求/查看全部任务），缺少修改当前任务的上下文入口；此外测试夹具模拟的计划修订卡片 `impactSummary` 暴露了内部步骤 ID `step-1`。
- **修复前截图**：
  - [live-campaign-before/goal-G/qa-shot-02](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-G/ai-qa-screenshots/qa-shot-02-tool_45f7170f-4b49-4.png)
  - [live-campaign-before/goal-G/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-before/goal-G/ai-qa-screenshots/qa-shot-03-tool_45f7170f-4b49-4.png)
- **实际改动**：在 `apps/console/src/features/conversations/MessageStream.tsx` 为任务专属会话提供上下文快捷操作（「修改或补充当前任务要求」「查看当前任务进展与交付」「调整当前任务的执行步骤」），并清理夹具修订建议中的内部 `step-1` 标识。
- **修复后截图与活体复测证据（After）**：[live-campaign-after/goal-G/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-G/ai-qa-screenshots/qa-shot-05-tool_32811fca-fa6e-4.png) & [qa-shot-06](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-G/ai-qa-screenshots/qa-shot-06-tool_32811fca-fa6e-4.png)（Goal G 复测通过，不再出现通用快捷入口与 `step-1` 泄露）。

---

### Batch 5.3 活体复测剩余待优化项（诚实登记 · `NOT_STARTED`）

以下 12 组问题为 `live-campaign-after`（7/7 目标全通、31 条带截图发现）中归纳出的 **1 组已归档 `P1–P2` 离线夹具示例产物观察（Goal A `F-01`/`F-02`）与 11 组次级 `P2–P3` 体验/运维深层优化项**，尚未改动代码，按诚实原则原样登记供后续迭代排期：

| 活体 Finding ID | 级别 | 页面 | 问题摘要 | 状态 | 证据截图 |
|---|---|---|---|---|---|
| `F-01` / `F-03` (Goal F) | `P2` | `#/ops/capabilities` | MCP 已展开工具表 `DESCRIPTION` 列浅蓝灰文字对比度偏低，且 `T2`/`WRITE` 风险徽标缺少就地业务影响说明 | `NOT_STARTED` | [goal-F/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-F/ai-qa-screenshots/qa-shot-03-tool_1d7a1d7d-cce8-4.png) |
| `F-05` / `F-06` (Goal F) | `P2` | `#/ops/evolution` | 提案表单 `trafficCapBps (1000)` / `Cost Cap (µUSD) (500000)` 缺百分比与美元换算；A/B/C 实验空态未指明创建前置路径 | `NOT_STARTED` | [goal-F/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-F/ai-qa-screenshots/qa-shot-04-tool_1d7a1d7d-cce8-4.png) |
| `E-03` / `E-04` (Goal E) | `P2` | `#/ops/system` | 离线回放表单未提供按任务定位入口；无可用备份时红色 `Execute DR Drill` 仍可点且缺 `Fence Old Site` 前置影响说明 | `NOT_STARTED` | [goal-E/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-05-tool_6d2994b2-591e-4.png) |
| `E-01` (Goal E) | `P2` | `#/ops/execution` | 执行总览首屏先展示配额与新建任务表单，现有任务行位于首屏下方 | `NOT_STARTED` | [goal-E/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-04-tool_6d2994b2-591e-4.png) |
| `C-03` / `C-04` (Goal C) | `P2`–`P3` | `#/approvals?tab=history` | 外部邮件归档卡片未单独突出邮件主题字段；归档视图顶部的「当前队列已清空」可更明确标注为「待办队列已清空」 | `NOT_STARTED` | [goal-C/qa-shot-07](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-C/ai-qa-screenshots/qa-shot-07-tool_3f15760a-668e-4.png) |
| `D-01` / `D-02` (Goal D) | `P2`–`P3` | `#/ops/models` | 模型目录深层页签/表头为英文（受 M1–M7 契约保留约束），且 `Quality` 列同时叠放评分与毫秒延迟未分列标注量表 | `NOT_STARTED` | [goal-D/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-D/ai-qa-screenshots/qa-shot-03-tool_8574b1f8-b49d-4.png) |
| `D-03` / `D-04` / `D-05` (Goal D) | `P2`–`P3` | `#/ops/memory` | 记忆页深层表单使用英文技术字段（`scopeRef`/`rightsRef`/`Tombstone + Reverse Lineage`）、窄输入框裁切示例且空态缺直达录入引导 | `NOT_STARTED` | [goal-D/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-D/ai-qa-screenshots/qa-shot-04-tool_8574b1f8-b49d-4.png) |
| `F-01` / `F-02` (Goal A) | `P1`–`P2` | `#/deliverables` | 注：系离线确定性 QA 夹具生成的匿名「竞品 A/B/C」示例正文而非生产模型输出，保留诚实记录 | `NOT_STARTED` | [goal-A/qa-shot-06](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-06-tool_b5a3f93d-2dc0-4.png)、[qa-shot-07](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-07-tool_b5a3f93d-2dc0-4.png) |
| `F-03` / `F-04` (Goal A) | `P3` | `#/deliverables` | 交付页顶部突出 `task_...` 格式任务 ID 查找入口；预览抽屉标题与下载/关闭按钮在顶部和底栏重复出现 | `NOT_STARTED` | [goal-A/qa-shot-06](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-06-tool_b5a3f93d-2dc0-4.png)、[qa-shot-07](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-07-tool_b5a3f93d-2dc0-4.png) |
| `UX-01`–`03` (Goal B & G) | `P3` | `#/tasks/:id`, `#/settings`, `#/conversations/:id` | 摘要卡标题「已完成」与验收口径可进一步统一；首屏两处「进入 AI 对话协作」按钮；`#/settings`「信封/预占/财务 CLI」术语可补充业务释义；对话右栏底部验收按钮在首屏下缘半露 | `NOT_STARTED` | [goal-B/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-B/ai-qa-screenshots/qa-shot-04-tool_4c76ec8d-b813-4.png)、[qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-B/ai-qa-screenshots/qa-shot-05-tool_4c76ec8d-b813-4.png)、[goal-G/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-G/ai-qa-screenshots/qa-shot-05-tool_32811fca-fa6e-4.png) |
| `C-01` / `C-02` (Goal C) | `P3` | `#/ops/governance` | 契约标题 `Pending Action Approvals (SoD Enforced)` 保持英文；顶栏与护栏卡同屏各有一处红色「紧急止停」按钮 | `NOT_STARTED` | [goal-C/qa-shot-06](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-C/ai-qa-screenshots/qa-shot-06-tool_3f15760a-668e-4.png) |
| `E-02` / `E-05` / `F-02` / `F-04` / `F-07` | `P3` | `#/ops/*` | 运维子页部分英文技术页签、`qa_browser` 启动参数默认展开、`Approval Ref` / `touchedPaths` 预填输入框末位轻微裁切等细节打磨 | `NOT_STARTED` | [goal-E/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-05-tool_6d2994b2-591e-4.png)、[goal-F/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-F/ai-qa-screenshots/qa-shot-03-tool_1d7a1d7d-cce8-4.png) |

---

## Batch 5.3.1 独立复核 UX 缺陷台账与 12 组观察项逐项处置

- **基线提交**：`2e3a8c222ccaf8aebdefa0119453d79d0cccad87`
- **权威活体复测与深层探索报告**：[docs/evidence/batch5.3.1-deep-ux/live-campaign-after/ai-ux-suite-summary.md](../evidence/batch5.3.1-deep-ux/live-campaign-after/ai-ux-suite-summary.md)（`PASSED` · 8/8 目标 `A,C,E,F,H,I,J,K` 全通 · `162` 次 MCP 调用 · `47` 张括弧绑定 PNG · 0 令牌泄露 · 总实结 `9,994,174 / 16,000,000 micro-USD`，其中深层探索 `H–K` 小计 `6,234,076 micro-USD`；Goal `F` 与 Goal `K` 已在收紧验收器、更新 `EvolutionLabTab` 空态指引与 `@opc/evolution` 真实服务夹具后完整活体重跑通过）
- **独立 Finding 复核台账（`deterministic-evidence-auditor`）**：[ai-ux-reviewed-findings.md](../evidence/batch5.3.1-deep-ux/live-campaign-after/ai-ux-reviewed-findings.md)
  - **全战役 8 目标总计（`A,C,E,F,H,I,J,K`）**：`23` 条候选 → **`0` 条自动入账 `verifiedFindings`、`23` 条分流 `Needs Human Review`、`0` 条 `Rejected`**；
  - **其中深层业务目标小计（`H,I,J,K`）**：`13` 条候选（`H: 5`、`I: 2`、`J: 3`、`K: 3`）→ **`0` 条 `verifiedFindings`、`13` 条 `Needs Human Review`、`0` 条 `Rejected`**；
  - **其中修复回归目标小计（`A,C,E,F`）**：`10` 条候选（`A: 2`、`C: 2`、`E: 4`、`F: 2`）→ **`0` 条 `verifiedFindings`、`10` 条 `Needs Human Review`、`0` 条 `Rejected`**；
  - *门禁说明*：在收紧后的确定性证据审计器（禁止无像素/几何框测量的视觉裁切判定、禁止仅凭文本偶然重合或输入框回显自证、禁止缺具体可验证规范预期的纯主观润色文案自动升格）下，全部 23 条候选均因属于正向核查记录、主观中英润色建议、无边界框测量的输入截断观感或需人工结合业务语境裁决的深层体验提示而被精确隔离至 `Needs Human Review`（0 条误入权威缺陷表、每条均完整保留 9 字段 + 落盘 PNG `SHA-256` 供人工研判）。

### 1. 原 12 组 `NOT_STARTED` 观察项逐项分级与处置汇总

| 原序号 | 对应发现 ID | 路由 | 重新分级 | 处置结论 | 对应修复 ID / 说明 |
|---|---|---|---|---|---|
| 1 | Goal F `F-01`/`F-03` | `#/ops/capabilities` | `P2` | **已修复并复测通过（`VERIFIED`）** | `UX-531-02`（工具描述对比度提升至 WCAG AA、修复失败连接误报「已连接」、补充风险与读写影响提示） |
| 2 | Goal F `F-05`/`F-06` | `#/ops/evolution` | `P2` | **已修复并复测通过（`VERIFIED`）** | `UX-531-03`（提案表单实时 `%`/`USD` 换算预览 + 空实验 `POST /api/experiments` 必填字段与实验组注册准确指引） |
| 3 | Goal E `E-03`/`E-04` | `#/ops/system` | **`P1`（升级）** | **已修复并复测通过（`VERIFIED`）** | `UX-531-01`（零备份禁用红色 `Execute DR Drill` 并提示先建快照、补充 `Fence Old Site` 防脑裂高风险警示、回放区增加由后端 `overview.recentTasks` 按最新创建时间提供的近期任务快速选择器） |
| 4 | Goal E `E-01` | `#/ops/execution` | `P2` | **已修复并复测通过（`VERIFIED`）** | `UX-531-04`（将 `Tasks & Steps` 任务表前移至 `Create Task` 表单上方，首屏可见运行/失败任务） |
| 5 | Goal C `C-03`/`C-04` | `#/approvals?tab=history` | `P2` | **已修复并复测通过（`VERIFIED`）** | `UX-531-05`（从 `opc.action_intent.params_json` 提取并脱敏邮件主题呈现在归档卡片，严格按接口结果区分「待办加载中…」「待办队列已清空」「待办状态暂不可用」） |
| 6 | Goal D `D-01`/`D-02` | `#/ops/models` | `D-02`: `P2`；`D-01`: `P3` | **`D-02` 已修复（`VERIFIED`）；`D-01` 保留延迟（`NOT_STARTED`）** | `UX-531-06`（`Quality / Latency` 列明确标注 `质量分 X/100` 与 `延迟 Y ms`；`D-01` 英文页签受 M1–M7 契约保护） |
| 7 | Goal D `D-03`/`D-04`/`D-05` | `#/ops/memory` | `P2` | **已修复并复测通过（`VERIFIED`）** | `UX-531-07`（补充 `scopeRef`/`rightsRef`/`Tombstone + Reverse Lineage` 中文辅助说明、响应式加宽输入框、空目录增加直达录入聚焦按钮） |
| 8 | Goal A `F-01`/`F-02` | `#/deliverables` | `FIXTURE_ARTIFACT` | **非产品缺陷（诚实保留归档）** | 匿名「竞品 A/B/C」正文系离线确定性 QA 测试夹具生成，不伪造业务改动 |
| 9 | Goal A `F-03`/`F-04` | `#/deliverables` | `P3` | **`F-04` 下载去重已修复（`VERIFIED`）；`F-04` 标题/关闭与 `F-03` 延迟（`NOT_STARTED`）** | `UX-531-08`（预览抽屉内仅保留底栏唯一主下载按钮与头部「复制内容」；抽屉标准标题/关闭控件与 ID 入口按 `P3` 保留避免破坏无障碍/选择器契约） |
| 10 | Goal B & G `UX-01`–`03` | `#/tasks/:id`, `#/settings`, `#/conversations/:id` | `P3` | **延迟（`NOT_STARTED`）** | 次级文案与布局微调，不阻断核心流程，避免无意义改动 |
| 11 | Goal C `C-01`/`C-02` | `#/ops/governance` | `P3` | **延迟（`NOT_STARTED`）** | `Pending Action Approvals (SoD Enforced)` 受 M1–M7 契约锁定；双急停入口均受二次确认弹窗保护 |
| 12 | Goal E `E-02`/`E-05`, Goal F `F-02`/`F-04`/`F-07` | `#/ops/*` | `P3` | **延迟（`NOT_STARTED`）** | 受 13 项 M1–M7 英文契约标签约束及次级视觉打磨 |

### 2. Batch 5.3.1 已修复并双通道复测通过的 8 项 UX 缺陷（`UX-531-01`–`UX-531-08` · 8/8 `VERIFIED`）

| Fix ID | 级别 | 页面 | 修复前证据（Before） | 修复内容与确定性断言 | 修复后活体复测截图与 SHA-256（After） | 状态 |
|---|---|---|---|---|---|---|
| `UX-531-01` | `P1` | `#/ops/system` | [batch5.3/goal-E/qa-shot-05](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-05-tool_6d2994b2-591e-4.png) | `apps/server/src/routes.ts`（`GET /api/overview` 增加租户隔离的按最新创建时间排序 `recentTasks`）+ `ReplayDrTab.tsx`：零备份禁用 `Execute DR Drill` 并提示先建快照；新增 `Fence Old Site` 防脑裂红字警示；「选择近期任务」覆盖 >100 任务仍准确展示最新任务（`approval-history-api.test.ts` 5/5 + `journeys-core.spec.ts` + `responsive-a11y.spec.ts` 通过） | [batch5.3.1/goal-E/qa-shot-04](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-04-tool_eabd61d9-c694-4.png) (`sha256: deb89f8cae8d...`) | `VERIFIED` |
| `UX-531-02` | `P2` | `#/ops/capabilities` | [batch5.3/goal-F/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-F/ai-qa-screenshots/qa-shot-03-tool_1d7a1d7d-cce8-4.png) | `CapabilitiesTab.tsx`：描述文字改为 `--ds-text-secondary`（WCAG AA 0 违规）；仅 `status==='connected'` 才显示「已连接」；补充 `T0`–`T3` 与读写中文影响标签（`responsive-a11y.spec.ts` + Goal I 双验证） | 失败态：[goal-I/qa-shot-03](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-I/ai-qa-screenshots/qa-shot-03-tool_2112bf79-12eb-4.png) (`4016cf0b7d6f...`)；恢复工具表：[goal-I/qa-shot-04](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-I/ai-qa-screenshots/qa-shot-04-tool_2112bf79-12eb-4.png) (`4a125c65def5...`) | `VERIFIED` |
| `UX-531-03` | `P2` | `#/ops/evolution` | [batch5.3/goal-F/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-F/ai-qa-screenshots/qa-shot-04-tool_1d7a1d7d-cce8-4.png) | `EvolutionLabTab.tsx`：表单 `trafficCapBps`/`Cost Cap` 旁实时展示「当前流量上限 %」「折合美元 $」（Playwright 验证 `2500→25.00%`、`750000→$0.75`）；空实验状态准确说明通过 `POST /api/experiments` 提供 `name`/`protocolHash`/`datasetRef`/`holdoutHash`/`rubricHash` 并注册 `BASELINE` 与 `VARIANT` 实验组（`responsive-a11y.spec.ts` + 活体 Goal `F`/`K` 重跑双验证） | 空态引导：[goal-F/qa-shot-04](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-F/ai-qa-screenshots/qa-shot-04-tool_a3074c68-8353-4.png) (`2e1720279096...`)；实时换算+报告：[goal-K/qa-shot-03](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-K/ai-qa-screenshots/qa-shot-03-tool_6f872ced-b599-4.png) (`310285b960f8...`) | `VERIFIED` |
| `UX-531-04` | `P2` | `#/ops/execution` | [batch5.3/goal-E/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-04-tool_6d2994b2-591e-4.png) | `OpsExecutionRuntimePage.tsx`：`Tasks & Steps` 任务列表前移至 `Create Task` 表单上方（`journeys-core.spec.ts` `1440×900` 几何坐标断言预置失败任务行及状态徽标在滚动前直接可见于首屏且 `table.y < form.y`） | [batch5.3.1/goal-E/qa-shot-03](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-E/ai-qa-screenshots/qa-shot-03-tool_eabd61d9-c694-4.png) (`sha256: 697372266ba9...`) | `VERIFIED` |
| `UX-531-05` | `P2` | `#/approvals?tab=history` | [batch5.3/goal-C/qa-shot-07](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-C/ai-qa-screenshots/qa-shot-07-tool_3f15760a-668e-4.png) | `apps/server/src/routes.ts` 从 `ai.params_json` 提取并脱敏邮件 `subject`（覆盖无引号、单双引号及空赋值紧跟键值凭证形态）注入 `businessSummary`（`approval-history-api.test.ts` 5/5 PASS）；`ApprovalsPage.tsx` 按接口状态诚实显示「待办加载中…」「待办队列已清空」「待办状态暂不可用」（`journeys-core.spec.ts` 503/403 降级恢复与卡片主题双断言） | [batch5.3.1/goal-C/qa-shot-06](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-C/ai-qa-screenshots/qa-shot-06-tool_1da77397-95e3-4.png) (`sha256: 87ae527c6365...`) | `VERIFIED` |
| `UX-531-06` | `P2` | `#/ops/models` | [batch5.3/goal-D/qa-shot-03](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-D/ai-qa-screenshots/qa-shot-03-tool_8574b1f8-b49d-4.png) | `OpsModelsRoutingPage.tsx`：`Quality / Latency` 列拆分为「质量分 X/100」与「延迟 Y ms」，同时保持 `Model Gateway Catalog` 契约标签不变 | [batch5.3.1/goal-J/qa-shot-01](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-J/ai-qa-screenshots/qa-shot-01-tool_5287523f-e70a-4.png) (`sha256: c26eb9320f2a...`) | `VERIFIED` |
| `UX-531-07` | `P2` | `#/ops/memory` | [batch5.3/goal-D/qa-shot-04](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-D/ai-qa-screenshots/qa-shot-04-tool_8574b1f8-b49d-4.png) | `MemoryRagTab.tsx`：新增 `scopeRef`/`rightsRef`/`Tombstone + Reverse Lineage` 中文说明、响应式加宽输入框（`390×844` 零溢出）、空目录增加「去录入第一条记忆」聚焦 CTA（`journeys-core.spec.ts` 补齐冲突裁决+刷新持久回归） | [batch5.3.1/goal-J/qa-shot-05](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-J/ai-qa-screenshots/qa-shot-05-tool_5287523f-e70a-4.png) (`sha256: cbe92e6fa148...`) | `VERIFIED` |
| `UX-531-08` | `P3` | `#/deliverables` | [batch5.3/goal-A/qa-shot-07](../evidence/batch5.3-autonomous-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-07-tool_b5a3f93d-2dc0-4.png) | `FilePreview.tsx`、`MediaTicketPreview.tsx`、`DeliverablesPage.tsx`：预览抽屉传入 `hideDownload` 仅留底栏 1 个主下载按钮并保留「复制内容」（`journeys-core.spec.ts` 断言下载按钮数 === 1） | [batch5.3.1/goal-A/qa-shot-07](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-A/ai-qa-screenshots/qa-shot-07-tool_de0b6cb0-6947-4.png) (`sha256: 6c58e37f9ff0...`) | `VERIFIED` |

### 3. Batch 5.3.1 深层自主探索候选观察项（经收紧版 `deterministic-evidence-auditor` 分流 `Needs Human Review` · `NOT_STARTED`）

全战役 8 目标（`A,C,E,F,H,I,J,K`）共产生 **`23` 条候选观察项**（`0` 条满足确定性 ARIA 缺陷自动入账、`23` 条精确分流 `Needs Human Review`、`0` 条 `Rejected`），其中**深层业务探索目标（`H,I,J,K`）小计 `13` 条候选**（其余 `10` 条来自 `A,C,E,F` 修复回归确认与中英润色建议）。下方登记深层目标（`H`–`K`）最具业务价值的候选观察项供下阶段人工评估与迭代排期（不制造无意义修改）：

| 候选 ID | 模型标注级别 | 来源目标与路由 | 核心观察摘要 | 独立审查去向 / 处置状态 | 落盘证据截图与 SHA-256 |
|---|---|---|---|---|---|
| `HR-02` | `P2` | Goal `H` · `#/ops/agents?subTab=hr` | 退场与暂停面板仅通过 UUID / UUID 前缀标识目标智能体，未在操作按钮旁展示名称与所属部门 | `Needs Human Review` · `NOT_STARTED` | [goal-H/qa-shot-06](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-H/ai-qa-screenshots/qa-shot-06-tool_8a1258b4-0713-4.png) (`bd0b0ce125ea...`) |
| `MEM-01` | `P2` | Goal `J` · `#/ops/memory` | 冲突裁决卡片仅用 UUID 标注 A/B，且按钮 `Keep A (Archive B)` / `Keep B (Archive A)` 未直接展示将保留/归档的记忆标题 | `Needs Human Review` · `NOT_STARTED` | [goal-J/qa-shot-04](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-J/ai-qa-screenshots/qa-shot-04-tool_5287523f-e70a-4.png) (`66a24c45a219...`) |
| `MEM-02` | `P2` | Goal `J` · `#/ops/memory` | 冲突裁决完成后目录实时更新为 `ARCHIVED`，但左侧既有混合检索结果未自动刷新或标注「裁决前快照」 | `Needs Human Review` · `NOT_STARTED` | [goal-J/qa-shot-05](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-J/ai-qa-screenshots/qa-shot-05-tool_5287523f-e70a-4.png) (`cbe92e6fa148...`) |
| `UX-01` (Goal `K`) | `P1`（离线夹具产物） | Goal `K` · `#/tasks` | 离线确定性测试 Worker 对修订后的「华东区渠道复盘」步骤仍产出模板化「AI 竞品调研」示例摘要（系离线测试夹具特性，非真实生产模型） | `Needs Human Review` · `NOT_STARTED` | [goal-K/qa-shot-08](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-K/ai-qa-screenshots/qa-shot-08-tool_6f872ced-b599-4.png) (`afd39c0efda2...`) |
| `UX-02` / `UX-03` (Goal `K`) | `P2` | Goal `K` · `#/tasks`, `#/ops/governance?subTab=budgets` | 任务卡片「0/2 步已完成」与「2 步待验收」口径说明；预算账本正文英文字段（`Cap`/`Free`/`Held`/`Risk`）与中文页签并存 | `Needs Human Review` · `NOT_STARTED` | [goal-K/qa-shot-08](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-K/ai-qa-screenshots/qa-shot-08-tool_6f872ced-b599-4.png) (`afd39c0efda2...`)、[goal-K/qa-shot-09](../evidence/batch5.3.1-deep-ux/live-campaign-after/goal-K/ai-qa-screenshots/qa-shot-09-tool_6f872ced-b599-4.png) (`cf161d2aae87...`) |
| `HR-01`/`HR-03`/`HR-04`/`HR-05`/`MCP-01`/`MCP-02`/`MEM-03` | `P3` | `#/ops/agents?subTab=hr`, `#/ops/capabilities`, `#/ops/memory` | 运维深层英文列标题与按钮、失败告警恢复引导文案、表单默认值可视宽度及就绪门控首屏折叠等次级打磨项 | `Needs Human Review` · `NOT_STARTED` | 详见完整台账 [ai-ux-reviewed-findings.md](../evidence/batch5.3.1-deep-ux/live-campaign-after/ai-ux-reviewed-findings.md) |
