# AI Browser UX Reviewed Findings Ledger (Goal C)

- **Reviewer**: `deterministic-evidence-auditor`
- **Total Candidate Findings**: `2`
- **Verified Findings (Authoritative)**: `0`
- **Needs Human Review**: `2`
- **Rejected Findings**: `0`

## Verified Findings

- No independently verified UX findings in this scope.

## Needs Human Review

### [GOV-01] [P3] 治理页的待审批区标题使用英文，所在标签、计数和空态说明使用中文。
- **findingKind**: `interactive`
- **page**: `#/ops/governance`
- **viewport**: `1440x900`
- **userAction**: 进入「治理与安全控制」，查看默认选中的「外部动作审批与护栏」。
- **evidenceCallIds**: `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:17`, `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:19`
- **snapshotCallId**: `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:19`
- **screenshotCallId**: `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:19`
- **screenshotSha256**: `db72c4ded73d0382ab6744c8facc52f14b0a3045b74eef64e1f410a8a8286c87`
- **expectedBehavior**: 待审批区标题沿用当前中文界面的语言，并说明职责分离要求。
- **actualBehavior**: 区块标题显示「Pending Action Approvals (SoD Enforced)」，其右侧显示「0 项待审批」，下方显示「暂无待审批外部动作」。
- **humanReviewReasons**: Interactive finding claims userAction "进入「治理与安全控制」，查看默认选中的「外部动作审批与护栏」。", but no matching successful MCP interaction call was recorded on this navigation episode at or before screenshot "tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:19". | actualBehavior could not be deterministically corroborated against bound capture "tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:19" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [HIST-01] [P3] 归档卡片在标题和下方字段中重复展示收件人。
- **findingKind**: `interactive`
- **page**: `#/approvals?tab=history`
- **viewport**: `1440x900`
- **userAction**: 批准邮件后切换到「已处理归档」，查看该邮件的归档卡片。
- **evidenceCallIds**: `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:14`, `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:15`, `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:16`
- **snapshotCallId**: `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:15`
- **screenshotCallId**: `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:16`
- **screenshotSha256**: `87ae527c63656dbb9d10d30cb12a1460db4cdb557d5b7e6a763f5572ce3867c6`
- **expectedBehavior**: 卡片标题突出邮件主题，收件人由独立字段呈现。
- **actualBehavior**: 标题在邮件主题之后列出「对象：partner-qa@example.invalid」，下方「作用对象」字段再次显示同一地址。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "批准邮件"). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).


## Rejected Findings

- None.
