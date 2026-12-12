# AI Browser QA Execution Trace Report

- **Mode**: `deterministic-snapshot`
- **Model / Driver**: `qa/snapshot-explorer-v1`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Verified Step Result / Artifact**: `e9e32798-a3d9-4826-aba7-9f37749b559e` / `e8053bd3-6fc6-41d3-a270-0282b44adeae` (`2152` bytes, SHA-256 verified)
- **Recorded MCP Tool Calls**: `10`
- **Validated PNG Screenshots**: `3`
- **Proxy Allowed Requests**: `20` (Denied: `5`)
- **Founder Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:0` | `mcp.qa_browser.browser_snapshot` | 13 | false | false | 0 |
| 2 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:1` | `mcp.qa_browser.browser_take_screenshot` | 55 | false | false | 1 |
| 3 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:2` | `mcp.qa_browser.browser_navigate` | 40 | false | false | 0 |
| 4 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:3` | `mcp.qa_browser.browser_snapshot` | 14 | false | false | 0 |
| 5 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:4` | `mcp.qa_browser.browser_navigate` | 55 | false | false | 0 |
| 6 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:5` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 7 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:6` | `mcp.qa_browser.browser_take_screenshot` | 44 | false | false | 1 |
| 8 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:7` | `mcp.qa_browser.browser_navigate` | 48 | false | false | 0 |
| 9 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:8` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 10 | `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:9` | `mcp.qa_browser.browser_take_screenshot` | 43 | false | false | 1 |

## Observed UX Findings

- **[UX-QA-NAV-01] [P2] Workspace Home (#/home) (1440x900)** — 左侧/顶部主导航栏仅列出「工作台 / 我的任务 / 待我审批 / 交付中心 / 系统设置」，未提供「AI 总台」一级导航直达入口；首次进入用户需从工作台卡片间接寻找对话区。 (callIds: `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:0`, screenshot: [qa-shot-01-tool_85b539a1-2511-4.png](./ai-qa-screenshots/qa-shot-01-tool_85b539a1-2511-4.png))
- **[UX-QA-LANG-01] [P1] Operations — Agent & Organization (#/ops/agents) (1440x900)** — 用户工作台全中文，但切换至 AI 运维空间后侧边栏、状态徽章与表单标题突然变为全英文（检出：Agent & Organization, Capabilities & MCP, Governance & Security, Organization Tree & Hierarchy, Create Department），造成明显的认知割裂。 (callIds: `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:9`, screenshot: [qa-shot-03-tool_85b539a1-2511-4.png](./ai-qa-screenshots/qa-shot-03-tool_85b539a1-2511-4.png))

## Captured Screenshots

- `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:1`: [qa-shot-01-tool_85b539a1-2511-4.png](./ai-qa-screenshots/qa-shot-01-tool_85b539a1-2511-4.png)
- `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:6`: [qa-shot-02-tool_85b539a1-2511-4.png](./ai-qa-screenshots/qa-shot-02-tool_85b539a1-2511-4.png)
- `tool:85b539a1-2511-4a73-a712-191c073b1b0c:71d98dba-98dd-4713-a7e4-07a639454c03:1:9`: [qa-shot-03-tool_85b539a1-2511-4.png](./ai-qa-screenshots/qa-shot-03-tool_85b539a1-2511-4.png)
