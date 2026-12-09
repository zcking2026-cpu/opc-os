# AI Browser UX Reviewed Findings Ledger (Goal I)

- **Reviewer**: `deterministic-evidence-auditor`
- **Total Candidate Findings**: `2`
- **Verified Findings (Authoritative)**: `0`
- **Needs Human Review**: `2`
- **Rejected Findings**: `0`

## Verified Findings

- No independently verified UX findings in this scope.

## Needs Human Review

### [MCP-01] [P3] 连接失败提示未给出恢复指引。
- **findingKind**: `interactive`
- **page**: `#/ops/capabilities`
- **viewport**: `1440x900`
- **userAction**: 选择 HTTP，填写 qa_fail_mcp 与 http://127.0.0.1:63531/fail 后点击「连接 HTTP MCP Server」。
- **evidenceCallIds**: `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:7`, `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:8`, `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:9`, `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:10`
- **snapshotCallId**: `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:9`
- **screenshotCallId**: `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:10`
- **screenshotSha256**: `4016cf0b7d6f2218b14a193d7c6b524696e0f0426a39476a4787c1c9f480308a`
- **expectedBehavior**: 失败提示说明连接结果，并给出检查端点后重新连接的下一步。
- **actualBehavior**: 红色横幅显示「Connect MCP Server: UNKNOWN_EXTERNAL_EFFECT (HTTP 502)」和「External MCP server connection failed」。横幅仅提供关闭按钮，表单仍保留输入并允许再次提交。
- **humanReviewReasons**: Recorded episode interaction calls do not match all material interactions claimed in userAction (type:"HTTP") for "选择 HTTP，填写 qa_fail_mcp 与 http://127.0.0.1:63531/fail 后点击「连接 HTTP MCP Server」。". | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [MCP-02] [P3] 展开后的工具表格使用英文列标题，与同一区域的中文操作控件混用。
- **findingKind**: `interactive`
- **page**: `#/ops/capabilities`
- **viewport**: `1440x900`
- **userAction**: 连接 qa_test_mcp 后点击「查看已发现工具 (2)」。
- **evidenceCallIds**: `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:14`, `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:15`, `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:16`
- **snapshotCallId**: `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:15`
- **screenshotCallId**: `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:16`
- **screenshotSha256**: `4a125c65def51e3a3b57f0bed723bfa93401726754570563308d5a0a756306dc`
- **expectedBehavior**: 工具表格的界面列标题与同一区域的操作控件采用一致的本地化方式。
- **actualBehavior**: 展开按钮显示「收起工具列表」，四个列标题显示「Registered Tool Name」「Remote Name」「Risk / Side Effect」「Description」，风险和读写标签包含中文。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "连接 qa_test_mcp"). | actualBehavior could not be deterministically corroborated against bound capture "tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:16" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).


## Rejected Findings

- None.
