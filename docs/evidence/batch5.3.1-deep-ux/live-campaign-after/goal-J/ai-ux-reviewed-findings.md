# AI Browser UX Reviewed Findings Ledger (Goal J)

- **Reviewer**: `deterministic-evidence-auditor`
- **Total Candidate Findings**: `3`
- **Verified Findings (Authoritative)**: `0`
- **Needs Human Review**: `3`
- **Rejected Findings**: `0`

## Verified Findings

- No independently verified UX findings in this scope.

## Needs Human Review

### [MEM-01] [P2] 冲突裁决按钮的 A/B 与检索结果标题中的 A/B 指向相反的记录。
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

### [MEM-02] [P2] 裁决后，检索结果与目录对同一条记忆显示不同状态。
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

### [MEM-03] [P3] 中文导航与表单辅助说明之间夹杂仅用英文呈现的主要操作。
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


## Rejected Findings

- None.
