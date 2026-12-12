# AI Browser UX Reviewed Findings Ledger (Goal F)

- **Reviewer**: `deterministic-evidence-auditor`
- **Total Candidate Findings**: `2`
- **Verified Findings (Authoritative)**: `0`
- **Needs Human Review**: `2`
- **Rejected Findings**: `0`

## Verified Findings

- No independently verified UX findings in this scope.

## Needs Human Review

### [UX-01] [P3] 连接列表默认展示多行浏览器启动参数
- **findingKind**: `interactive`
- **page**: `#/ops/capabilities`
- **viewport**: `1440x900`
- **userAction**: 连接 qa_test_mcp 后，点击其查看已发现工具按钮。
- **evidenceCallIds**: `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:10`, `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:11`, `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:12`
- **snapshotCallId**: `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:11`
- **screenshotCallId**: `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:12`
- **screenshotSha256**: `2ea0eb09401358c70c3669fd42c313ad1382b3b42b42e0af74cadca3e414de77`
- **expectedBehavior**: 连接状态和工具入口应便于扫读，完整启动参数可按需查看。
- **actualBehavior**: 同一列表中的 qa_browser 卡片直接展示 profileDir 和换行后的完整启动命令，占据多行，新增 HTTP 连接及其工具表位于该卡片下方。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "连接 qa_test_mcp 后; 点击其查看已发现工具按钮"). | actualBehavior could not be deterministically corroborated against bound capture "tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:12" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [UX-02] [P3] 同一实验空态的下拉框和指引使用不同语言
- **findingKind**: `interactive`
- **page**: `#/ops/evolution`
- **viewport**: `1440x900`
- **userAction**: 点击侧栏的演进实验室，查看默认实验标签页的 Controlled A/B/C 区域。
- **evidenceCallIds**: `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:13`, `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:14`, `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:15`
- **snapshotCallId**: `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:14`
- **screenshotCallId**: `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:15`
- **screenshotSha256**: `2e1720279096bc695f054c8b1a6415cbbe55fb53d59ce1bd7103668ef5c96357`
- **expectedBehavior**: 实验下拉框的空状态与同一区域的中文指引使用一致的语言。
- **actualBehavior**: 下拉框显示英文 No experiments，下方指引以中文写明暂无 A/B/C 实验并列出创建步骤。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:15" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).


## Rejected Findings

- None.
