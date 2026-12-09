# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `H`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `1300718`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `580d135d-57d2-4b2e-ae12-193e7af0e87d` / `2db6ab7d-7e46-48c9-9af8-18a82615ba16` (`6673` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/ops/agents`
- **Recorded MCP Tool Calls**: `23`
- **Validated PNG Screenshots**: `7`
- **Proxy Allowed Requests**: `101` (Denied: `14`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:0` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 2 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:1` | `mcp.qa_browser.browser_take_screenshot` | 60 | false | false | 1 |
| 3 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:2` | `mcp.qa_browser.browser_navigate` | 40 | false | false | 0 |
| 4 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:3` | `mcp.qa_browser.browser_snapshot` | 14 | false | false | 0 |
| 5 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:4` | `mcp.qa_browser.browser_take_screenshot` | 75 | false | false | 1 |
| 6 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:5` | `mcp.qa_browser.browser_fill_form` | 38 | false | false | 0 |
| 7 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:6` | `mcp.qa_browser.browser_click` | 1055 | false | false | 0 |
| 8 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:7` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 9 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:8` | `mcp.qa_browser.browser_take_screenshot` | 93 | false | false | 1 |
| 10 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:9` | `mcp.qa_browser.browser_click` | 1050 | false | false | 0 |
| 11 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:10` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 12 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:11` | `mcp.qa_browser.browser_take_screenshot` | 63 | false | false | 1 |
| 13 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:12` | `mcp.qa_browser.browser_click` | 1062 | false | false | 0 |
| 14 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:13` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 15 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:14` | `mcp.qa_browser.browser_take_screenshot` | 68 | false | false | 1 |
| 16 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:15` | `mcp.qa_browser.browser_click` | 1048 | false | false | 0 |
| 17 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:16` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 18 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:17` | `mcp.qa_browser.browser_click` | 1048 | false | false | 0 |
| 19 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:18` | `mcp.qa_browser.browser_snapshot` | 8 | false | false | 0 |
| 20 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:19` | `mcp.qa_browser.browser_take_screenshot` | 80 | false | false | 1 |
| 21 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:20` | `mcp.qa_browser.browser_click` | 1045 | false | false | 0 |
| 22 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:21` | `mcp.qa_browser.browser_snapshot` | 15 | false | false | 0 |
| 23 | `tool:8a1258b4-0713-49ad-a972-949c02beeb3b:43088c98-9faf-4ed8-becc-545e4cb63fa3:1:22` | `mcp.qa_browser.browser_take_screenshot` | 73 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`5`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.