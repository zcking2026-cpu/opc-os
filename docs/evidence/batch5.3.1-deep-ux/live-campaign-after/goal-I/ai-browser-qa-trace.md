# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `I`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `900920`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `7d03e567-296f-44d4-9681-88684934c9c1` / `a1d72bb1-8697-4934-a12a-13f480f935ee` (`3499` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/ops/capabilities`
- **Recorded MCP Tool Calls**: `17`
- **Validated PNG Screenshots**: `4`
- **Proxy Allowed Requests**: `50` (Denied: `8`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:0` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 2 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:1` | `mcp.qa_browser.browser_take_screenshot` | 65 | false | false | 1 |
| 3 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:2` | `mcp.qa_browser.browser_navigate` | 41 | false | false | 0 |
| 4 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:3` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 5 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:4` | `mcp.qa_browser.browser_take_screenshot` | 88 | false | false | 1 |
| 6 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:5` | `mcp.qa_browser.browser_click` | 561 | false | false | 0 |
| 7 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:6` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 8 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:7` | `mcp.qa_browser.browser_fill_form` | 23 | false | false | 0 |
| 9 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:8` | `mcp.qa_browser.browser_click` | 1053 | false | false | 0 |
| 10 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:9` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 11 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:10` | `mcp.qa_browser.browser_take_screenshot` | 81 | false | false | 1 |
| 12 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:11` | `mcp.qa_browser.browser_fill_form` | 21 | false | false | 0 |
| 13 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:12` | `mcp.qa_browser.browser_click` | 1057 | false | false | 0 |
| 14 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:13` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 15 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:14` | `mcp.qa_browser.browser_click` | 536 | false | false | 0 |
| 16 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:15` | `mcp.qa_browser.browser_snapshot` | 17 | false | false | 0 |
| 17 | `tool:2112bf79-12eb-48f9-9f3e-3cb52190abb1:8f10420b-f903-473d-ba4c-f004893c1fad:1:16` | `mcp.qa_browser.browser_take_screenshot` | 73 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`2`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.