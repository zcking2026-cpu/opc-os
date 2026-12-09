# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `F`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `827100`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `52ee6cdf-6fbd-4f69-a377-8638b039185a` / `29a33ad6-1c5e-467a-a115-66eb8885d2ad` (`3269` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/ops/capabilities`, `#/ops/evolution`
- **Recorded MCP Tool Calls**: `16`
- **Validated PNG Screenshots**: `4`
- **Proxy Allowed Requests**: `49` (Denied: `11`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:0` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 2 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:1` | `mcp.qa_browser.browser_take_screenshot` | 67 | false | false | 1 |
| 3 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:2` | `mcp.qa_browser.browser_navigate` | 33 | false | false | 0 |
| 4 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:3` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 5 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:4` | `mcp.qa_browser.browser_take_screenshot` | 74 | false | false | 1 |
| 6 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:5` | `mcp.qa_browser.browser_click` | 1068 | false | false | 0 |
| 7 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:6` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 8 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:7` | `mcp.qa_browser.browser_fill_form` | 22 | false | false | 0 |
| 9 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:8` | `mcp.qa_browser.browser_click` | 1057 | false | false | 0 |
| 10 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:9` | `mcp.qa_browser.browser_snapshot` | 13 | false | false | 0 |
| 11 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:10` | `mcp.qa_browser.browser_click` | 685 | false | false | 0 |
| 12 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:11` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 13 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:12` | `mcp.qa_browser.browser_take_screenshot` | 76 | false | false | 1 |
| 14 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:13` | `mcp.qa_browser.browser_click` | 1056 | false | false | 0 |
| 15 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:14` | `mcp.qa_browser.browser_snapshot` | 8 | false | false | 0 |
| 16 | `tool:a3074c68-8353-4493-ac55-8c6b3daa7d85:7c981fbe-117f-4d2c-bdba-cf39a1a128e0:1:15` | `mcp.qa_browser.browser_take_screenshot` | 54 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`2`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.