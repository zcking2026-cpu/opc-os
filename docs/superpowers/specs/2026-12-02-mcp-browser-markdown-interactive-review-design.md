# OPC OS External MCP (Playwright Managed Browser), Markdown Rendering & Interactive Review Design

Date: 2026-12-02  
Branch: `feat/magpie-codex-models`

## 1. Goals
1. **Rich Safe Markdown Rendering**: Render Markdown cleanly across User View chat bubbles, User View deliverables, and AI Ops deliverable inspection (headings, bold/italic, lists, GFM tables, blockquotes, fenced/inline code, safe `http(s)` links, zero `dangerouslySetInnerHTML` / XSS).
2. **Interactive Review Intervention**: Upgrade Founder step review beyond binary Pass/Retry:
   - **Feedback-driven rework (`RETRY` + `notes`)**: Founder enters concrete revision instructions -> persisted in `opc.step_result.verification_notes` -> `OpcServerBackgroundRuntime` injects previous deliverable + Founder notes into the retry attempt so AI genuinely revises the previous draft.
   - **Human-handoff approval (`PASS` + `notes`)**: Founder can attach manual external completion receipts/notes -> persisted and forwarded automatically into downstream dependent steps alongside upstream deliverables.
   - **In-chat collaborative adjustment (`focusTaskId` / `focusStepId`)**: One click brings a pending deliverable into the left chat desk to discuss/refine adjustments with the assistant before sending feedback.
3. **Standard External MCP Client Engine + Managed Playwright Browser MCP**:
   - Standard MCP JSON-RPC 2.0 client in `@opc/gateway` supporting **Stdio** and **Streamable HTTP** transports, registering discovered tools into `ManagedMcpGateway` under `mcp.<serverId>.<toolName>`.
   - Built-in **Playwright Managed Browser MCP** preset (`npx -y @playwright/mcp@latest --user-data-dir <profileDir> --browser chrome`, headed/visible by default) so the Founder can log in / scan QR codes once in an isolated persistent browser profile and reuse the session.
   - Strict safety & view separation: all MCP configuration, server connections, tool lists, and browser login helpers live strictly in **AI Ops View (`AI 运维控制台 → Capabilities & Skills`)** — NEVER leaked into **User View (`用户工作台`)**; browser tools never bypass CAPTCHAs or anti-bot challenges (explicit handoff to human).
   - Wire live MCP tool catalog into `background-runtime.ts` worker context + serialize `role: 'tool'` safely in `HttpModelGateway` so Magpie Codex executes real multi-turn MCP tool calls cleanly.

## 2. File-Disjoint Module Ownership
- **Group 1 (`@opc/gateway`)**: `packages/gateway/src/mcp/managed-mcp-gateway.ts`, `packages/gateway/src/mcp/external-mcp-manager.ts`, `packages/gateway/src/model/http-model-gateway.ts`, `packages/gateway/src/index.ts`, `packages/gateway/test/external-mcp-manager.test.ts`.
- **Group 2 (`@opc/server`)**: `apps/server/src/app.ts`, `apps/server/src/index.ts`, `apps/server/src/mcp-routes.ts`, `apps/server/src/routes.ts`, `apps/server/src/background-runtime.ts`, `apps/server/src/founder-desk-routes.ts`.
- **Group 3 (`@opc/console`)**: `apps/console/src/components/MarkdownView.tsx`, `apps/console/src/components/FounderWorkspace.tsx`, `apps/console/src/components/CapabilitiesTab.tsx`, `apps/console/src/api.ts`, `apps/console/src/App.tsx`, `apps/console/src/styles.css`.
