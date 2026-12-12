# AI Browser UX Reviewed Findings Ledger (Suite (A,C,E,F,H,I,J,K))

- **Reviewer**: `deterministic-evidence-auditor`
- **Total Candidate Findings**: `23`
- **Verified Findings (Authoritative)**: `0`
- **Needs Human Review**: `23`
- **Rejected Findings**: `0`

## Verified Findings

- No independently verified UX findings in this scope.

## Needs Human Review

### [Goal A] [A-01] [P2] 报告摘要称已完成三家平台调研，正文仅以 A、B、C 指代竞品，缺少定价。
- **findingKind**: `interactive`
- **page**: `#/deliverables`
- **viewport**: `1440x900`
- **userAction**: 在交付中心点击调研报告卡片的「预览成果」，阅读抽屉正文。
- **evidenceCallIds**: `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:18`, `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:19`, `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:20`
- **snapshotCallId**: `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:19`
- **screenshotCallId**: `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:20`
- **screenshotSha256**: `6c58e37f9ff06501a816d2e8756d3fa4d50da6e6a791599743e18ae1512f267f`
- **expectedBehavior**: 报告列出三家具体平台，逐家对比核心能力与定价，并给出产品建议。
- **actualBehavior**: 背景卡片摘要称已完成三家 AI 协作平台的调研。正文列出竞品 A、B、C 的类型和简评，以及两条落地建议。正文未列平台名称、价格或定价方案。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:20" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal A] [A-02] [P3] 交付列表在搜索区上方突出展示任务 ID 跳转和索引术语。
- **findingKind**: `interactive`
- **page**: `#/deliverables`
- **viewport**: `1440x900`
- **userAction**: 从左侧导航进入交付中心，查看首屏查找入口。
- **evidenceCallIds**: `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:15`, `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:16`, `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:17`
- **snapshotCallId**: `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:16`
- **screenshotCallId**: `tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:17`
- **screenshotSha256**: `21ade937ed6fad3ec5b2d14e3abd8730b42ee7b23fee5e9105a6b5ce491eacbf`
- **expectedBehavior**: 业务负责人能通过任务名称和成果标题定位报告，页面说明使用易懂的业务语言。
- **actualBehavior**: 页面在「所属任务」和「搜索交付成果」筛选区上方放置了通栏的「跨任务成果索引（实时按需同步）」面板，其中的输入示例为「输入任务 ID（如 task_...）」。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:de0b6cb0-6947-4424-ae9e-56f96a8df4d8:6af0b95d-0f81-4a77-a8e7-f82208dee35c:1:17" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal C] [GOV-01] [P3] 治理页的待审批区标题使用英文，所在标签、计数和空态说明使用中文。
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

### [Goal C] [HIST-01] [P3] 归档卡片在标题和下方字段中重复展示收件人。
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

### [Goal E] [E-01] [P3] Tasks & Steps 的现有任务表格位于 Create Task 表单上方。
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

### [Goal E] [E-02] [P3] 零备份时 Execute DR Drill 已禁用，旁边有明确的前置操作提示和旧站点隔离警告。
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

### [Goal E] [E-03] [P3] 离线回放区提供近期任务下拉框及回放窗口定位说明。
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

### [Goal E] [E-04] [P3] Approval Ref 输入框在默认视图中截断了引用值末尾。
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

### [Goal F] [UX-01] [P3] 连接列表默认展示多行浏览器启动参数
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

### [Goal F] [UX-02] [P3] 同一实验空态的下拉框和指引使用不同语言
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

### [Goal H] [HR-02] [P2] 暂停和退役按钮旁的目标信息仅显示 UUID。
- **findingKind**: `interactive`
- **page**: `#/ops/agents?subTab=hr`
- **viewport**: `1440x900`
- **userAction**: 点选 912ee811，点击 Inspect Readiness，再核对暂停对象。
- **evidenceCallIds**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:15`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:17`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19`
- **snapshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19`
- **screenshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19`
- **screenshotSha256**: `bd0b0ce125ea85d315359d5e8962d1ea11b4f81bec602f04d4ee24f7a4523261`
- **expectedBehavior**: 在生命周期操作旁显示智能体名称和所属部门，便于核对操作对象。
- **actualBehavior**: 候选按钮仅显示 UUID 前缀，选中项的输入框和状态行显示完整 UUID。退场面板可见区域未显示 QA Lifecycle Agent 或增长分析部。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "再核对暂停对象"). | expectedBehavior criterion could not be independently grounded against a concrete subject, control, or verified defect condition in the bound capture (self-references to actualBehavior and bare route labels are insufficient).

### [Goal H] [HR-04] [P3] 蓝图表单中的部分值在控件内显示不全。
- **findingKind**: `static-observation`
- **page**: `#/ops/agents?subTab=hr`
- **viewport**: `1440x900`
- **userAction**: 在最终状态截图中查看蓝图表单的预填和保留值。
- **evidenceCallIds**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22`
- **snapshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21`
- **screenshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22`
- **screenshotSha256**: `e8429b767abb7d38e0ee15f1cc241d2092804c048d08d3f5bab7688804a73179`
- **expectedBehavior**: 组织选项、允许操作和填写理由在默认显示状态下可完整读出。
- **actualBehavior**: 截图中的 Home Org、allowedOps 和 gapRationale 在控件右侧截断。页面快照可读到完整的 Root Organization、QueryAuthorizedView 和 Monitor QA workflows using authorized read-only views.。
- **humanReviewReasons**: Visual/geometry claim requires pixel or bounding-box measurement unavailable in ARIA snapshot text. | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal H] [HR-01] [P3] 中文导航下的 HR 操作面板使用英文标题和按钮。
- **findingKind**: `static-observation`
- **page**: `#/ops/agents?subTab=hr`
- **viewport**: `1440x900`
- **userAction**: 在已选中的「智能体招聘与生命周期」子页查看退场面板。
- **evidenceCallIds**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:20`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22`
- **snapshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21`
- **screenshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22`
- **screenshotSha256**: `e8429b767abb7d38e0ee15f1cc241d2092804c048d08d3f5bab7688804a73179`
- **expectedBehavior**: 面板标题、字段和主要操作沿用当前导航的中文或中英并列方式。
- **actualBehavior**: 侧栏和子页标签含中文。面板标题为 AGENT RETIREMENT READINESS (7 BLOCKER CATEGORIES)，字段和按钮显示 Agent Principal UUID、Inspect Readiness、Suspend Agent 和 Retire Agent。
- **humanReviewReasons**: expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal H] [HR-03] [P3] 就绪检查后的视口显示总体结论，七项明细位于视口下方。
- **findingKind**: `interactive`
- **page**: `#/ops/agents?subTab=hr`
- **viewport**: `1440x900`
- **userAction**: 点击 Inspect Readiness，查看检查完成后的视口。
- **evidenceCallIds**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:17`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19`
- **snapshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19`
- **screenshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19`
- **screenshotSha256**: `bd0b0ce125ea85d315359d5e8962d1ea11b4f81bec602f04d4ee24f7a4523261`
- **expectedBehavior**: 检查完成后，当前视口优先呈现检查结果，便于逐项核对。
- **actualBehavior**: 截图中上部仍显示蓝图表单与两张表。退场面板可见 READY TO RETIRE、操作按钮及 Lifecycle: ACTIVE，七项门控明细未出现在视口内。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal H] [HR-05] [P3] 清单已编译后，蓝图行仍显示可点击的 Compile Manifest。
- **findingKind**: `interactive`
- **page**: `#/ops/agents?subTab=hr`
- **viewport**: `1440x900`
- **userAction**: 完成编译和暂停操作后，核对蓝图与清单两张表。
- **evidenceCallIds**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:12`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21`, `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22`
- **snapshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21`
- **screenshotCallId**: `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22`
- **screenshotSha256**: `e8429b767abb7d38e0ee15f1cc241d2092804c048d08d3f5bab7688804a73179`
- **expectedBehavior**: 蓝图行能指向已生成的清单，让用户从该行确认编译结果。
- **actualBehavior**: 蓝图行显示 APPROVED v2 和 Compile Manifest，同名清单在下方显示 COMPILED v1，并提供 Evaluate 操作。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "完成编译和暂停操作后"). | actualBehavior could not be deterministically corroborated against bound capture "tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal I] [MCP-01] [P3] 连接失败提示未给出恢复指引。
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

### [Goal I] [MCP-02] [P3] 展开后的工具表格使用英文列标题，与同一区域的中文操作控件混用。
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

### [Goal J] [MEM-01] [P2] 冲突裁决按钮的 A/B 与检索结果标题中的 A/B 指向相反的记录。
- **findingKind**: `static-observation`
- **page**: `#/ops/memory`
- **viewport**: `1440x900`
- **userAction**: 检索「新闻去重」后，查看同一页面中的命中标题与 dedup.threshold 的裁决选项。
- **evidenceCallIds**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:11`, `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:12`, `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:13`
- **snapshotCallId**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:12`
- **screenshotCallId**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:13`
- **screenshotSha256**: `66a24c45a219b1876e53aa316ebf023e06e09ac379d09bcdb02bc47f0991ad54`
- **expectedBehavior**: 裁决卡在按钮旁明确显示将保留和归档的记录标题及阈值，让管理员能核对操作对象。
- **actualBehavior**: 冲突卡只用 UUID 标识两条记录。卡片的 A 对应目录中标题为 Dedup Threshold B 的 0.92 记录，卡片的 B 对应标题为 Dedup Threshold A 的 0.85 记录。
- **humanReviewReasons**: expectedBehavior criterion could not be independently grounded against a concrete subject, control, or verified defect condition in the bound capture (self-references to actualBehavior and bare route labels are insufficient).

### [Goal J] [MEM-02] [P2] 裁决后，检索结果与目录对同一条记忆显示不同状态。
- **findingKind**: `interactive`
- **page**: `#/ops/memory`
- **viewport**: `1440x900`
- **userAction**: 点击 Keep A (Archive B)，在冲突卡显示 RESOLVED 后核对原检索结果和记忆目录。
- **evidenceCallIds**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:14`, `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:15`, `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:16`
- **snapshotCallId**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:15`
- **screenshotCallId**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:16`
- **screenshotSha256**: `cbe92e6fa148921103b9a6b701d06349ffebe09de8808e1f7381c876178bc60f`
- **expectedBehavior**: 裁决完成后，已显示的检索结果应同步当前记录状态，或明确标注结果生成于裁决前。
- **actualBehavior**: 裁决后的截图仍显示 2 HITS，0.85 命中显示 PROMOTED、v3。绑定快照中的目录已将该记录显示为 ARCHIVED、v4，检索区未标注结果生成于裁决前。
- **humanReviewReasons**: Interactive finding target could not be resolved against recorded episode MCP actions (unresolved action clause: "在冲突卡显示 RESOLVED 后核对原检索结果和记忆目录"). | actualBehavior could not be deterministically corroborated against bound capture "tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:16" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal J] [MEM-03] [P3] 中文导航与表单辅助说明之间夹杂仅用英文呈现的主要操作。
- **findingKind**: `interactive`
- **page**: `#/ops/memory`
- **viewport**: `1440x900`
- **userAction**: 在「记忆与知识库」查看表单并执行「新闻去重」检索。
- **evidenceCallIds**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:11`, `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:12`, `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:13`
- **snapshotCallId**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:12`
- **screenshotCallId**: `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:13`
- **screenshotSha256**: `66a24c45a219b1876e53aa316ebf023e06e09ac379d09bcdb02bc47f0991ad54`
- **expectedBehavior**: 页面标题和主要操作沿用中文导航的语言，或提供对应的中英文标签。
- **actualBehavior**: 侧栏显示「记忆与知识库」，scopeRef 和 rightsRef 提供中文说明。主标题 Memory & RAG、检索按钮 Search Hybrid RAG 和两项裁决按钮均仅显示英文。
- **humanReviewReasons**: Recorded episode interaction calls do not match all material interactions claimed in userAction (click:"新闻去重") for "在「记忆与知识库」查看表单并执行「新闻去重」检索。". | actualBehavior could not be deterministically corroborated against bound capture "tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:13" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient).

### [Goal K] [UX-01] [P1] 任务卡片展示与华东区渠道复盘目标不符的最新成果。
- **findingKind**: `interactive`
- **page**: `#/tasks`
- **viewport**: `1440x900`
- **userAction**: 从升级后的原任务详情点击「返回我的任务」，查看该任务卡片。
- **evidenceCallIds**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:29`, `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:30`, `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31`
- **snapshotCallId**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:30`
- **screenshotCallId**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31`
- **screenshotSha256**: `afd39c0efda254a43e10406d4cdcb0de13d0c8d1a9c5d51583669ea0c821fada`
- **expectedBehavior**: 最新成果摘要应反映当前任务的渠道复盘交付。
- **actualBehavior**: 任务目标写明补充华东区渠道复盘与区域增长策略建议，最新成果却显示「已完成 3 家 AI 协作平台的竞品深度调研与对比建议。」
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal K] [UX-02] [P2] 任务卡片的进度文案未说明完成数的统计口径。
- **findingKind**: `interactive`
- **page**: `#/tasks`
- **viewport**: `1440x900`
- **userAction**: 返回「我的任务」，查看该任务的状态和进度条。
- **evidenceCallIds**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:29`, `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:30`, `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31`
- **snapshotCallId**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:30`
- **screenshotCallId**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31`
- **screenshotSha256**: `afd39c0efda254a43e10406d4cdcb0de13d0c8d1a9c5d51583669ea0c821fada`
- **expectedBehavior**: 进度文案应明确区分已产出待验收和已验收通过。
- **actualBehavior**: 卡片同时显示「2 步待验收」与「步骤进度 0/2 步已完成 0%」，进度条旁没有说明「已完成」的统计口径。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior lacks a concrete verifiable normative UX criterion (must specify an explicit UI rule/expectation, not vague polish prose).

### [Goal K] [UX-03] [P2] 中文预算账本入口下，核心账本标题和金额字段使用英文。
- **findingKind**: `static-observation`
- **page**: `#/ops/governance?subTab=budgets`
- **viewport**: `1440x900`
- **userAction**: 打开「治理与安全控制」的「预算账本」子页，查看预置预算包。
- **evidenceCallIds**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:32`, `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:33`, `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:34`
- **snapshotCallId**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:34`
- **screenshotCallId**: `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:34`
- **screenshotSha256**: `cf161d2aae87d0e8f447db23a26831769841c82efc7c7870ec696fa02041dc03`
- **expectedBehavior**: 中文界面的账本标题和核心金额字段应提供一致的中文标签。
- **actualBehavior**: 页面标题「治理与安全控制」和选中标签「预算账本」为中文，正文显示「Budget Ledger (Exact Micro-USD)」，预算包字段使用「Cap」「Free」「Delegated」「Held」「Risk」「Actual」「Net Overspend」。
- **humanReviewReasons**: actualBehavior could not be deterministically corroborated against bound capture "tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:34" snapshot text or DOM/a11y facts (incidental text overlap or echoing control/input text is insufficient). | expectedBehavior criterion could not be independently grounded against a concrete subject, control, or verified defect condition in the bound capture (self-references to actualBehavior and bare route labels are insufficient).


## Rejected Findings

- None.
