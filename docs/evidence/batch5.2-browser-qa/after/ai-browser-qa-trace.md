# AI Browser QA Execution Trace Report

- **Mode**: `deterministic-snapshot`
- **Model / Driver**: `qa/snapshot-explorer-v1`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Verified Step Result / Artifact**: `7dde78bc-19d4-4d85-814a-cf1c87a0bdfc` / `da8c1706-e544-464b-984b-4a1906fba17a` (`593` bytes, SHA-256 verified)
- **Recorded MCP Tool Calls**: `10`
- **Validated PNG Screenshots**: `3`
- **Proxy Allowed Requests**: `20` (Denied: `5`)
- **Founder Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:0` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 2 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:1` | `mcp.qa_browser.browser_take_screenshot` | 43 | false | false | 1 |
| 3 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:2` | `mcp.qa_browser.browser_click` | 568 | false | false | 0 |
| 4 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:3` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 5 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:4` | `mcp.qa_browser.browser_click` | 1082 | false | false | 0 |
| 6 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:5` | `mcp.qa_browser.browser_snapshot` | 8 | false | false | 0 |
| 7 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:6` | `mcp.qa_browser.browser_take_screenshot` | 36 | false | false | 1 |
| 8 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:7` | `mcp.qa_browser.browser_navigate` | 40 | false | false | 0 |
| 9 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:8` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 10 | `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:9` | `mcp.qa_browser.browser_take_screenshot` | 38 | false | false | 1 |

## Observed UX Findings

- No UX issues detected in this automated snapshot pass.

## Captured Screenshots

- `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:1`: [qa-shot-01-tool_366ea05a-817b-4.png](./ai-qa-screenshots/qa-shot-01-tool_366ea05a-817b-4.png)
- `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:6`: [qa-shot-02-tool_366ea05a-817b-4.png](./ai-qa-screenshots/qa-shot-02-tool_366ea05a-817b-4.png)
- `tool:366ea05a-817b-4388-96d8-0ccd6c8a825e:e9f83852-748e-4b3a-9827-9e3f5fc65403:1:9`: [qa-shot-03-tool_366ea05a-817b-4.png](./ai-qa-screenshots/qa-shot-03-tool_366ea05a-817b-4.png)
