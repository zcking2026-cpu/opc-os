# AI Browser UX Reviewed Findings Ledger (Goal E)

- **Reviewer**: `deterministic-evidence-auditor`
- **Total Candidate Findings**: `4`
- **Verified Findings (Authoritative)**: `0`
- **Needs Human Review**: `4`
- **Rejected Findings**: `0`

## Verified Findings

- No independently verified UX findings in this scope.

## Needs Human Review

### [E-01] [P3] Tasks & Steps 的现有任务表格位于 Create Task 表单上方。
- **findingKind**: `static-observation`
- **page**: `#/ops/execution`
- **viewport**: `1440x900`
- **userAction**: 打开 AI 运维空间并查看默认的 Control Overview。
- **evidenceCallIds**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:8`, `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:9`
- **snapshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:9`
- **screenshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:9`
- **screenshotSha256**: `697372266ba9aca31ece680f9e6a5df9404a4d74cfc03945c9a60c28de5035a1`
- **expectedBehavior**: 先显示现有任务列表，再显示创建任务表单。
- **actualBehavior**: 截图完整显示两条现有任务及其状态、步骤和操作。Task Title、Goal、Step Key、Tier 和 Create Task 位于表格下方，表单顶部出现在视口底部。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:9" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [E-02] [P3] 零备份时 Execute DR Drill 已禁用，旁边有明确的前置操作提示和旧站点隔离警告。
- **findingKind**: `interactive`
- **page**: `#/ops/system`
- **viewport**: `1440x900`
- **userAction**: 打开「系统运维」，查看 Replay & DR Reliability 中的备份与演练表单。
- **evidenceCallIds**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:11`, `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **snapshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **screenshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **screenshotSha256**: `deb89f8cae8d4eb7baf3806dcba960ab644a5d29bddd9c5100670957e4d83935`
- **expectedBehavior**: 零备份时禁用演练按钮并说明如何继续，同时在 Fence Old Site 旁说明隔离后果。
- **actualBehavior**: 页面显示 0 BACKUPS · 0 DRILLS，Backup Snapshot 显示 No backups，快照将 Execute DR Drill 标记为禁用。按钮下方提示先创建快照备份，左侧提供 Create Verified Backup。Fence Old Site 当前已勾选，下方红字说明勾选后将永久隔离旧站点以防脑裂，并提示演练前确认最新快照已就绪。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "查看 Replay & DR Reliability 中的备份与演练表单"). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [E-03] [P3] 离线回放区提供近期任务下拉框及回放窗口定位说明。
- **findingKind**: `static-observation`
- **page**: `#/ops/system`
- **viewport**: `1440x900`
- **userAction**: 查看 Replay & DR Reliability 顶部的离线回放调试区。
- **evidenceCallIds**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:11`, `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **snapshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **screenshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **screenshotSha256**: `deb89f8cae8d4eb7baf3806dcba960ab644a5d29bddd9c5100670957e4d83935`
- **expectedBehavior**: 提供按近期任务定位回放时间窗口的入口，并清楚说明其用途。
- **actualBehavior**: 区块标题标明只读且不写入生产环境。「选择近期任务」下拉框位于 From ISO 和 Cutoff ISO 字段上方，旁边文案说明选择任务后会自动填充回放起止时间。页面快照中的选项包含「外部数据源采集异常演练」。
- **humanReviewReasons**: Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text. | expectedBehavior criterion could not be independently grounded against a concrete subject, control, or verified defect condition in the bound capture (self-references to actualBehavior and bare route labels are insufficient).

### [E-04] [P3] Approval Ref 输入框在默认视图中截断了引用值末尾。
- **findingKind**: `interactive`
- **page**: `#/ops/system`
- **viewport**: `1440x900`
- **userAction**: 查看演练表单中 Fence Old Site 上方的 Approval Ref 字段。
- **evidenceCallIds**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:11`, `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **snapshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **screenshotCallId**: `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12`
- **screenshotSha256**: `deb89f8cae8d4eb7baf3806dcba960ab644a5d29bddd9c5100670957e4d83935`
- **expectedBehavior**: 运维用户能在表单默认视图中读到完整的审批引用。
- **actualBehavior**: 快照记录的字段值为 appr:dr-console-001，截图中末尾的 1 在输入框右侧被截断。
- **humanReviewReasons**: Recorded episode interaction calls do not match all material interactions claimed in userAction (click:"Fence Old Site", click:"Approval Ref") for "查看演练表单中 Fence Old Site 上方的 Approval Ref 字段。". | Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text. | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).


## Rejected Findings

- None.
