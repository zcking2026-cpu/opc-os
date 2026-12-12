# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `J`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `971910`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `1d1d4727-a6d1-499d-b40b-5f2396f7997f` / `d96b83b5-532d-4966-aa3f-d6def6cccf9d` (`5018` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/ops/models`, `#/ops/memory`
- **Recorded MCP Tool Calls**: `17`
- **Validated PNG Screenshots**: `5`
- **Proxy Allowed Requests**: `56` (Denied: `11`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:0` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 2 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:1` | `mcp.qa_browser.browser_navigate` | 39 | false | false | 0 |
| 3 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:2` | `mcp.qa_browser.browser_snapshot` | 16 | false | false | 0 |
| 4 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:3` | `mcp.qa_browser.browser_take_screenshot` | 88 | false | false | 1 |
| 5 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:4` | `mcp.qa_browser.browser_click` | 569 | false | false | 0 |
| 6 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:5` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 7 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:6` | `mcp.qa_browser.browser_take_screenshot` | 63 | false | false | 1 |
| 8 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:7` | `mcp.qa_browser.browser_click` | 1062 | false | false | 0 |
| 9 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:8` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 10 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:9` | `mcp.qa_browser.browser_take_screenshot` | 71 | false | false | 1 |
| 11 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:10` | `mcp.qa_browser.browser_type` | 16 | false | false | 0 |
| 12 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:11` | `mcp.qa_browser.browser_click` | 1055 | false | false | 0 |
| 13 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:12` | `mcp.qa_browser.browser_snapshot` | 14 | false | false | 0 |
| 14 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:13` | `mcp.qa_browser.browser_take_screenshot` | 73 | false | false | 1 |
| 15 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:14` | `mcp.qa_browser.browser_click` | 1049 | false | false | 0 |
| 16 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:15` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 17 | `tool:5287523f-e70a-4fc1-90da-3463e3e630e5:2c364e2a-f6d1-45f2-9c5b-09399dbf0faa:1:16` | `mcp.qa_browser.browser_take_screenshot` | 80 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`3`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.