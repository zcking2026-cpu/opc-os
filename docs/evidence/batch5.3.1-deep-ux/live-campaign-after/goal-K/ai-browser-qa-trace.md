# AI Browser QA Execution Trace Report

- **Mode**: `live-multimodal`
- **Goal**: `K`
- **Model / Driver**: `codex/gpt-6.2-sol`
- **AgentHarness Outcome**: `SUBMITTED_FOR_VERIFICATION`
- **Settled Spend (micro-USD)**: `3060528`
- **Goal Verification**: `PASSED`
- **Verified Step Result / Artifact**: `ead559ab-f6f4-45aa-918e-eed0e69e7a30` / `e1c977c3-14ca-4c90-8766-f47b9758e60d` (`4660` bytes, SHA-256 verified)
- **Observed Visited Pages**: `#/home`, `#/ops/evolution`, `#/tasks/e9440797-5b9f-4895-914e-229d54a39b62`, `#/conversations/10d89e8b-baf4-4e19-a9e0-2a7e9bca2526`, `#/tasks`, `#/ops/governance`
- **Recorded MCP Tool Calls**: `35`
- **Validated PNG Screenshots**: `9`
- **Proxy Allowed Requests**: `100` (Denied: `29`)
- **Auth Token Leakage Check**: `CLEAN (0 occurrences)`

## Executed MCP Tool Trace

| # | Call ID | Tool Name | Duration (ms) | Outer Err | Remote Err | Captured Images |
|---|---|---|---:|---|---|---:|
| 1 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:0` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 2 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:1` | `mcp.qa_browser.browser_navigate` | 43 | false | false | 0 |
| 3 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:2` | `mcp.qa_browser.browser_snapshot` | 16 | false | false | 0 |
| 4 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:3` | `mcp.qa_browser.browser_fill_form` | 52 | false | false | 0 |
| 5 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:4` | `mcp.qa_browser.browser_snapshot` | 15 | false | false | 0 |
| 6 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:5` | `mcp.qa_browser.browser_take_screenshot` | 92 | false | false | 1 |
| 7 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:6` | `mcp.qa_browser.browser_select_option` | 22 | false | false | 0 |
| 8 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:7` | `mcp.qa_browser.browser_click` | 1056 | false | false | 0 |
| 9 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:8` | `mcp.qa_browser.browser_snapshot` | 15 | false | false | 0 |
| 10 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:9` | `mcp.qa_browser.browser_click` | 1058 | false | false | 0 |
| 11 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:10` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 12 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:11` | `mcp.qa_browser.browser_take_screenshot` | 78 | false | false | 1 |
| 13 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:12` | `mcp.qa_browser.browser_press_key` | 5 | false | false | 0 |
| 14 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:13` | `mcp.qa_browser.browser_snapshot` | 14 | false | false | 0 |
| 15 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:14` | `mcp.qa_browser.browser_take_screenshot` | 72 | false | false | 1 |
| 16 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:15` | `mcp.qa_browser.browser_navigate` | 59 | false | false | 0 |
| 17 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:16` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 18 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:17` | `mcp.qa_browser.browser_take_screenshot` | 74 | false | false | 1 |
| 19 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:18` | `mcp.qa_browser.browser_click` | 1088 | false | false | 0 |
| 20 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:19` | `mcp.qa_browser.browser_snapshot` | 11 | false | false | 0 |
| 21 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:20` | `mcp.qa_browser.browser_type` | 1054 | false | false | 0 |
| 22 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:21` | `mcp.qa_browser.browser_snapshot` | 12 | false | false | 0 |
| 23 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:22` | `mcp.qa_browser.browser_take_screenshot` | 73 | false | false | 1 |
| 24 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:23` | `mcp.qa_browser.browser_click` | 1050 | false | false | 0 |
| 25 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:24` | `mcp.qa_browser.browser_snapshot` | 10 | false | false | 0 |
| 26 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:25` | `mcp.qa_browser.browser_take_screenshot` | 99 | false | false | 1 |
| 27 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:26` | `mcp.qa_browser.browser_click` | 1069 | false | false | 0 |
| 28 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:27` | `mcp.qa_browser.browser_snapshot` | 13 | false | false | 0 |
| 29 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:28` | `mcp.qa_browser.browser_take_screenshot` | 71 | false | false | 1 |
| 30 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:29` | `mcp.qa_browser.browser_click` | 1073 | false | false | 0 |
| 31 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:30` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 32 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:31` | `mcp.qa_browser.browser_take_screenshot` | 69 | false | false | 1 |
| 33 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:32` | `mcp.qa_browser.browser_navigate` | 30 | false | false | 0 |
| 34 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:33` | `mcp.qa_browser.browser_snapshot` | 9 | false | false | 0 |
| 35 | `tool:6f872ced-b599-4c38-a479-d9f887b615fd:f62769c6-38b0-459b-946d-547a579da539:1:34` | `mcp.qa_browser.browser_take_screenshot` | 54 | false | false | 1 |

## Observed UX Findings (Independently Verified)

- **Review Summary**: verified=`0`, needsHumanReview=`3`, rejected=`0` (reviewer: `deterministic-evidence-auditor`)

- No independently verified UX findings reported for this run.