# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `C`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `988324`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `45de3c0f-34dd-488c-b87c-c78b01844f6a` / `a2f3dd11-d790-4610-991a-a1a9e392e094` (`3589` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/approvals`, `#/ops/governance`
- **Recorded MCP Tool Calls**: `20`
- **Validated PNG Screenshots**: `7`
- **Proxy Allowed Requests**: `57` (Denied: `5`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:0` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 2 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:1` | `mcp.qa_browser.browser_take_screenshot` | 71 | false | false | 1 |
| 3 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:2` | `mcp.qa_browser.browser_click` | 1108 | false | false | 0 |
| 4 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:3` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 5 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:4` | `mcp.qa_browser.browser_take_screenshot` | 62 | false | false | 1 |
| 6 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:5` | `mcp.qa_browser.browser_click` | 555 | false | false | 0 |
| 7 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:6` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 8 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:7` | `mcp.qa_browser.browser_take_screenshot` | 49 | false | false | 1 |
| 9 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:8` | `mcp.qa_browser.browser_click` | 548 | false | false | 0 |
| 10 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:9` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 11 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:10` | `mcp.qa_browser.browser_take_screenshot` | 71 | false | false | 1 |
| 12 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:11` | `mcp.qa_browser.browser_click` | 1051 | false | false | 0 |
| 13 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:12` | `mcp.qa_browser.browser_snapshot` | 7 | false | false | 0 |
| 14 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:13` | `mcp.qa_browser.browser_take_screenshot` | 56 | false | false | 1 |
| 15 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:14` | `mcp.qa_browser.browser_click` | 1058 | false | false | 0 |
| 16 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:15` | `mcp.qa_browser.browser_snapshot` | 8 | false | false | 0 |
| 17 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:16` | `mcp.qa_browser.browser_take_screenshot` | 55 | false | false | 1 |
| 18 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:17` | `mcp.qa_browser.browser_navigate` | 44 | false | false | 0 |
| 19 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:18` | `mcp.qa_browser.browser_snapshot` | 8 | false | false | 0 |
| 20 | `tool:1da77397-95e3-4ed2-bb3d-5b1e0ba163d9:985bd996-d1d3-454f-98fe-6e4d65d5c462:1:19` | `mcp.qa_browser.browser_take_screenshot` | 60 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`2`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.