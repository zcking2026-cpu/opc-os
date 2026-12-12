# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `E`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `734238`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `a02f25af-1423-4033-b888-7e314bb89d40` / `a28f46ad-00ec-4fd6-8ad7-4c2b5059d5aa` (`5554` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/tasks`, `#/tasks/48fc6712-888d-488a-8192-3853b7afa3e5`, `#/ops/execution`, `#/ops/system`
- **Recorded MCP Tool Calls**: `13`
- **Validated PNG Screenshots**: `4`
- **Proxy Allowed Requests**: `55` (Denied: `14`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:0` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 2 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:1` | `mcp.qa_browser.browser_click` | 581 | false | false | 0 |
| 3 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:2` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 4 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:3` | `mcp.qa_browser.browser_take_screenshot` | 70 | false | false | 1 |
| 5 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:4` | `mcp.qa_browser.browser_click` | 1088 | false | false | 0 |
| 6 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:5` | `mcp.qa_browser.browser_snapshot` | 8 | false | false | 0 |
| 7 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:6` | `mcp.qa_browser.browser_take_screenshot` | 64 | false | false | 1 |
| 8 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:7` | `mcp.qa_browser.browser_click` | 1109 | false | false | 0 |
| 9 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:8` | `mcp.qa_browser.browser_snapshot` | 31 | false | false | 0 |
| 10 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:9` | `mcp.qa_browser.browser_take_screenshot` | 96 | false | false | 1 |
| 11 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:10` | `mcp.qa_browser.browser_click` | 1067 | false | false | 0 |
| 12 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:11` | `mcp.qa_browser.browser_snapshot` | 13 | false | false | 0 |
| 13 | `tool:eabd61d9-c694-4100-a615-4048850098b5:ee2277b4-c6df-4f1f-a17b-082f9164390a:1:12` | `mcp.qa_browser.browser_take_screenshot` | 65 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`4`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.