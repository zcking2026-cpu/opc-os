# OPC OS Console — Phase 0 Current-State UI/UX & Frontend Architecture Audit

- **Audit Date:** 2026-12-03
- **Repository:** `opc-os` (`fix/core-reliability-remediation`, baseline commit `c5e26101416dd60cee6106288a120b71869249f7` + runtime reliability commit `6982049`)
- **Live Instance Audited:** `http://127.0.0.1:3001/` (authenticated as `Founder Alice`, desktop `1440×900` & mobile `390×844`, strictly read-only)
- **Scope:** All files in `apps/console/`, all 222 server routes in `apps/server/src/`, and console-related unit/integration tests.

---

## 1. Codebase Inventory (`apps/console/`)

| File | Lines | Size | Role & Key Structural Finding |
|---|---:|---:|---|
| `apps/console/index.html` | 12 | 0.3 KB | Minimal Vite SPA shell (`title: OPC OS — Founder Console v1.3`); no theme boot script or CJK font stack. |
| `apps/console/src/main.tsx` | 13 | 0.3 KB | Direct `<App />` mount; zero router, theme provider, or state provider. |
| `apps/console/src/App.tsx` | 3,808 | 154.7 KB | God component: **98 `useState`**, **20 `useRef`**, **144 imported API functions**, inline `Control Overview` (~830 lines), 13 Ops tabs prop-drilled, 54–56 HTTP requests fired every 5 seconds. |
| `apps/console/src/components/FounderWorkspace.tsx` | 6,814 | 270.4 KB | Monolithic 2-pane User View: **162 hooks** (50 `useState`, 37 `useRef`, 43 `useCallback`, 9 `useMemo` + 18 in `MediaAttachmentCard`), 878-line inline `renderTaskDetailSection`, 1,802-line JSX return tree. |
| `apps/console/src/api.ts` | 6,307 | 193.0 KB | Flat file containing **175 exported functions** (171 HTTP + 4 helpers) and **243 exported types/interfaces/constants**; 85/171 HTTP functions lack `AbortSignal` support; multiple duplicated DTOs. |
| `apps/console/src/styles.css` | 3,661 | 66.2 KB | Dark-only (`color-scheme: dark`), 435 unique classes across 5 competing prefixes (`.founder-*`, `.fw-*`, `.ops-*`, `.mcp-*`, `.md-*`), only 16 `:root` tokens, 29 hardcoded hexes, 72 hardcoded `rgba()` values, 18 font sizes, only 3 `@media` blocks. |
| `apps/console/src/form-utils.ts` | 467 | 14.7 KB | 19 pure parsing/validation helpers used by the 12 Ops tabs and 3 unit test files (`console-v02/v03/v10-forms.test.ts`). |
| `apps/console/src/components/MarkdownView.tsx` | 890 | 24.3 KB | Zero-dependency XSS-safe Markdown parser (headings, tables, lists, blockquotes, fenced code, safe `http(s)` links). Lacks image rendering, code copy button, and task-list checkboxes. |
| 12 Operations `*Tab.tsx` files | 10,837 | 428.8 KB | `BusinessRevenueTab` (1,825), `MaturityContinuityTab` (1,745), `ResourceOptimizationTab` (1,038), `SelfRdTab` (872), `CapabilitiesTab` (870), `ProactiveAttentionTab` (862), `HrLifecycleTab` (680), `ReplayDrTab` (614), `MemoryRagTab` (608), `EvolutionLabTab` (536), `RoutesHandoffsTab` (506), `OrgServicesTab` (416). |

---

## 2. Current Navigation, Routes & Mode Structure

- **URL Routing:** **None.** Zero `location.hash`, `history.pushState`, or router library. Refreshing always resets the Ops view to `overview` and cannot deep-link to any task, approval, deliverable, or thread.
- **Top-Level Mode Toggle:** `ConsoleViewMode = 'user' | 'ops'` persisted in `sessionStorage['opc_console_view_mode']`.
  - **`用户工作台` (`user`)**: Single screen (`FounderWorkspace.tsx`) cramming Inbox chat, Task thread chat, Proposal editor, Plan Revision diff, Clarifications, Pending High-Risk Approvals (`待你拍板`), Task List, Deliverables, Media Preview, and Technical Diagnostics into a single 2-column viewport.
  - **`AI 运维控制台` (`ops`)**: Double-stacked top headers (~330px tall on desktop, ~1,100px on mobile) plus 13 flat navigation buttons across 2 rows:
    1. `Control Overview` (inline in `App.tsx`)
    2. `Organization & Services`
    3. `Routes & Handoffs`
    4. `HR & Lifecycle`
    5. `Memory & RAG`
    6. `Capabilities & Skills`
    7. `Evolution & A/B/C Lab`
    8. `Business & Revenue`
    9. `Proactive & Attention`
    10. `Replay & DR Reliability`
    11. `Maturity & Continuity`
    12. `Resource Optimization`
    13. `Self-R&D & Canary`

---

## 3. Confirmed Product, UX, Visual & Engineering Problems

### 3.1 Information Architecture & Duplication
1. **No separation of user workflows inside User Workspace:** Home/intake, ongoing chat, task management, approvals, deliverables, and user settings are either absent or crammed into a single 2-column screen.
2. **Flat 13-tab Operations sprawl organized by milestone history (M1–M7) rather than operator domains:** For example, `ResourceOptimizationTab` mixes Routing Weight Calibration, GPU Compute Leases, and Model Distillation; `Control Overview` mixes Quota, Model Catalog, Budgets, Approvals, Tasks, and raw SSE Events into a 7,130px vertical scroll.
3. **Heavy feature duplication between `App.tsx` and `FounderWorkspace.tsx`:**
   - Pending Approvals implemented twice (Ops lacks `companyStopped` guard and `businessPreview.incomplete` safety check).
   - Task list, task lifecycle transitions (`transitionTaskApi`), step verification (`verifyStepApi`), and deliverables (`fetchTaskDeliverablesUser` vs `fetchTaskDeliverablesOps`) implemented twice with inconsistent labels and capabilities.
   - `Pending Approvals: 0` in Ops header conflicts visually with `待你验收 5` in User View because action approvals and step verifications have separate mental models.

### 3.2 User Experience & Technical Jargon Leaks (Observed in Live Browser + Code)
1. **Raw internal diagnostics & enums leaked to end users:**
   - `FounderWorkspace.tsx:4773-4821` exposes `stepId`, `epoch`, `artifactId`, `blockedCode`, `ragStatus`, `selectionReason`, `strategySummary`.
   - `FounderWorkspace.tsx:4916-4918` renders raw uppercase step enums (`CANCELLED`, `SUPERSEDED`).
   - Live browser observed `FENCING_EPOCH_STALE - Command SubmitStepOutcome...`, `Deterministic Source Analysis`, `T0 确定性工具输出完整性`, `未配置租户级认知策略档案，已回退使用静态模型路由`, `attachment:69a422a2-...`, `memory:ea9bd42a-...`, `$0.060077`, `服务端拦截`, `历史建议卡片缺少基线版本绑定`.
2. **Layout & scroll friction (Live Browser Verified):**
   - On `1440×900`, the initial composer action row (`+ 添加素材`, `默认强度`, `发送`) is clipped below the fold.
   - Expanding a task stretches the right column to ~6,700px while the left chat pane stays fixed at ~740px, leaving the entire left half of the screen empty void when scrolling deliverables.
   - KPI counts (`5 + 1 + 0 = 6`) disagree with the 7 tasks listed below (draft task uncounted).
   - Unconditional auto-scroll (`FounderWorkspace.tsx:1785-1790`) yanks users to the bottom while reading prior proposals.
   - Up to 5 stacked status badges on one task card + 4 overlapping blocked/paused/waiting banners when expanded + duplicate capability blocker cards inside the same chat bubble.
3. **Approval safety UX gap:** High-risk approval cards disable `同意执行` when `businessPreview.incomplete`, instructing users to verify or return, yet provide no clear review-detail drawer or explicit explanation of backend approval scope.
4. **Ops language & header fragmentation:** Switching to Ops flips the interface from Chinese to English while keeping mixed Chinese buttons (`查看产出 / 耗费`), keeps the raw Bearer token `<input>` visible in the header while connected, and omits `aria-current` / `role="tab"` on the 13 nav buttons.

### 3.3 Visual Design & Mobile Breakage (Live Browser Measured)
1. **Dark-only hardcoded styling:** No light mode (`Modern Minimal Enterprise` default requires light-first + complete dark theme). 29 hardcoded hex colors and 72 `rgba()` values bypass `:root`.
2. **Severe mobile horizontal overflow at configured viewport `390×844` (`document.documentElement.clientWidth = 375px` with vertical scrollbar):**
   - **`用户工作台`:** Measured horizontal scroll range `+487px` beyond `375px` (`effective scrollWidth ≈ 862px > 375px`).
   - **`AI 运维控制台`:** Measured horizontal scroll range `+113px` beyond `375px` (`effective scrollWidth ≈ 488px > 375px`, caused by unwrapped data tables and fixed-min-width grids/inputs).
   - Mobile Ops headers + 13-button nav push primary content ~1,100px down.
3. **Component inconsistency:** 8 competing border-radii (`4px`–`10px`), 18 font sizes (including `.5px` fractions), 9 incompatible button styles, 4 competing badge/pill systems, and ~250 lines of duplicated flex/card rules.

### 3.4 Frontend Engineering & Performance Bugs Confirmed in Code
1. **54–56 HTTP request polling storm every 5 seconds (`App.tsx:918-1009, 1150-1162`):** Even in User Workspace (which only needs 3 endpoints), `refreshAll` fires 53 parallel `Promise.all` GETs + events + experiment calls every 5s. A failure in any of 51 unrelated Ops endpoints fails the entire User Workspace refresh!
2. **Zero frontend RBAC / permission awareness (`App.tsx`):** `sessionIdentity.canUseFounderDesk` and `sessionIdentity.kind` are never checked by `App.tsx` for navigation/access clarity; Ops actions do not disable on `companyStopped`.
3. **Concrete interactive bugs in `FounderWorkspace.tsx`:**
   - Optimistic user message & attachments are cleared before `sendFounderDeskChatApi` resolves and lost on error (`L2582-2608`).
   - Shared `actionAbortRef` (`L1228`) lets an approval click abort an in-flight step verification or pause/cancel request.
   - `handleDisconnect` (`App.tsx:1201-1208`) deletes obsolete `opc_desk_chat::*` keys while leaking `opc_desk_active_thread::*`.
   - `openTaskThread` retry button reloads the *previous* thread instead of retrying the failed task thread (`L1571-1572`).
   - Redundant 5-second deliverable re-fetch storm (`L1921-2027`) aborts and reloads deliverables even when task fingerprints are unchanged.

---

## 4. Real Backend API Truth Table (Preventing Fake Shell Pages)

All 222 registered routes in `apps/server/src/` were audited to guarantee **zero mocked data, zero fake progress, and zero placeholder endpoints**:

| Product Area | Real Backend Capability | Honest UI Design Rule |
|---|---|---|
| **Identity / Profile** | `GET /api/session` (read-only: `companyId`, `principalId`, `principalName`, `kind`, `canUseFounderDesk`). No edit-profile endpoint. | Display verified read-only identity card in Settings; do NOT add fake profile edit forms. |
| **Notification Preferences** | `GET /api/attention/inbox` + `PUT /api/attention/preferences` (`silencedPriorities` for `P1`/`P2`/`P3`, `P0` locked immune, `digestBatchWindowSeconds`). | Wire real silence & digest controls in Settings (and Ops Governance); do NOT fake email/SMS/push toggles. |
| **Budgets & Concurrency** | `GET /api/overview` (read-only accounts/envelopes) + `PUT /api/quota` (`maxAgents`, `maxRequests`, `maxQueued`, `maxWaitMs`). No HTTP budget mutation API. | Show real read-only budget ledger + editable concurrency quota; clearly note budget cap changes are managed via CLI/Governance. |
| **Workspace Preferences** | Client-side only (no server endpoint). | Store theme (`light`/`dark`), default landing view, and default task intensity in `localStorage` and label clearly as **本地工作区偏好**. |
| **Approvals & Verification** | Action Approvals: `GET /api/approvals/pending` and `GET /api/approvals` share the same handler (`routes.ts:1186, 1275`) and query strictly `PENDING` rows (`actions.ts:1495`) — **no server-backed Decision History projection exists**. `POST /api/approvals/:id/approve` (no HTTP reject endpoint). Step Verification: `POST /api/steps/:id/verify` (`PASS`/`RETRY`/`FAIL`, optional `expectedResultId` MUST be sent by UI). Clarifications: `GET /api/tasks/:id/deliverables` exposes open clarifications only (`founder-desk-routes.ts:5206`); `POST /api/founder-desk/clarifications/:id/answer`. | Present unified Decision Center for live pending Action Approvals (business language + unified preview eligibility + mandatory expand), Pending Verifications (always binding `expectedResultId`), and Open Clarifications. Do NOT fake a full Decision History tab; link operators to recent outbox events (`GET /api/events/stream?once=1`, last 50 events) and explicitly defer full persistent Decision History until a server projection is added. |
| **Task Portfolio Scope** | `GET /api/overview` returns at most **100** tenant tasks ordered by priority and creation time (`routes.ts:619`). `GET /api/tasks/:id` and `GET /api/tasks/:id/deliverables` support direct lookup of any authorized task by ID; `GET /api/founder-desk/threads` supports paginated search (`offset`, `limit=50`, `q`). | Clearly bound `My Tasks`, `Home`, `Approvals`, and `Deliverables` portfolio discovery to the 100-task overview snapshot (disclosing the cap when `tasks.length === 100`), while preserving direct lookup for deep-linked `#/tasks/:taskId` and paginated thread search. |
| **Deliverables** | `GET /api/tasks/:id/deliverables?audience=user\|ops`, `POST /api/media/:id/stream-ticket`, `GET /api/media/:id/content`. | Load real deliverables per task; preview Markdown/Tables/Code/PDF/Image/Video/Audio; only expose download buttons when real text or media artifact exists. |
| **Account Security / Tokens** | Bearer token auth (`opc.api_token`); no HTTP token rotation/revocation endpoints. | Show active session identity, connection status, and real `退出登录 / 清除本地令牌` action; note token provisioning/rotation is managed via CLI. |
| **Models Catalog & Routing** | `GET /api/models` (read-only catalog) + full `/api/optimize/*` routing weight policies, calibration, cognitive strategies, speculative runs. | Present real read-only Model Catalog + real Routing Optimization controls; do NOT fake API-key editing forms. |

---

## 5. Compatibility Constraints (Existing Test Suite)

The 7 server integration tests (`tests/integration/m1-server-and-cli.test.ts` through `m7-server-and-cli.test.ts`) build `apps/console` via `vite build`, locate a single `.js` bundle asset, and assert exact strings including:
- `index.html`: `<div id="root"></div>`, `OPC OS — Founder Console`
- Built JS bundle: `'Founder Console v1.3'`, `'Control Overview'`, `'Organization & Services'`, `'Routes & Handoffs'`, `'HR & Lifecycle'`, `'Memory & RAG'`, `'Capabilities & Skills'`, `'Evolution & A/B/C Lab'`, `'Business & Revenue'`, `'Proactive & Attention'`, `'Replay & DR Reliability'`, `'Maturity & Continuity'`, `'Resource Optimization'`, `'Self-R&D & Canary'`, plus `/api/optimize/*`, `/api/compute/pools`, `/api/distill/datasets`, `/api/self-rd/*` endpoints, and NOT `'Founder Console v1.2'`.
- Pure unit tests (`tests/unit/console-v02/v03/v10-forms.test.ts`) import `apps/console/src/form-utils.ts` and `formatMicroUsdString` from `apps/console/src/api.ts`.

**Architecture Constraint:** Keep Vite single-entry JS bundle output, preserve `apps/console/src/api.ts` and `apps/console/src/form-utils.ts` barrel exports, keep `index.html` title compatible, and retain those exact sub-module labels inside the 8 AI Operations categories so all existing M1–M7 tests remain 100% green without weakening any assertions.

---

## 6. Preservation & Feature Migration Map (Summary)

Every existing feature is retained and mapped into the new two-space architecture (full route-level detail in [information-architecture.md](file:///d:/Project/OPC/docs/ui-ux/information-architecture.md)):

| Existing Module / Screen | Destination in New Product |
|---|---|
| `FounderWorkspace` — Intake, Quick Starters, Summary | **User Workspace → 工作台 (Home)** + **AI 对话工作区** |
| `FounderWorkspace` — Threads, Chat, Proposal Editor, Plan Revision, Follow-ups | **User Workspace → AI 对话工作区** (`#/conversations`) |
| `FounderWorkspace` — Task Cards, KPIs, Filters, Pause/Resume/Cancel, Clarifications | **User Workspace → 我的任务 (`#/tasks`)** & **任务详情 (`#/tasks/:taskId`)** |
| `FounderWorkspace` — `待你拍板` Approvals + Step Verification + Clarifications | **User Workspace → 待我审批 (`#/approvals`)** |
| `FounderWorkspace` — Deliverables, Media Cards, Sources, Acceptance Checks | **User Workspace → 交付中心 (`#/deliverables`)** & **任务详情** |
| New User Settings (backed by `/api/session`, `/api/attention/preferences`, `/api/overview`, `/api/quota`) | **User Workspace → 系统设置 (`#/settings`)** |
| `OrgServicesTab`, `HrLifecycleTab`, `RoutesHandoffsTab` | **AI Operations → Agent & Organization (`#/ops/agents`)** |
| `CapabilitiesTab` (External MCP, Managed Browser, 8-Kind Registry) | **AI Operations → Capabilities & MCP (`#/ops/capabilities`)** |
| Overview Model Catalog + `ResourceOptimizationTab` §1 (Weight Policies, Calibration, Cognitive Strategies, Speculative Runs) | **AI Operations → Models & Routing (`#/ops/models`)** |
| `MemoryRagTab` | **AI Operations → Memory & Knowledge (`#/ops/memory`)** |
| Overview Quota, Tasks & Steps (incl. T0 form & Ops Telemetry), Recent Events + `ProactiveAttentionTab` §1 + `ResourceOptimizationTab` §2 (Compute Pools/Nodes/Leases) | **AI Operations → Execution & Runtime (`#/ops/execution`)** |
| Overview Emergency Stop/Rearm, Pending Approvals, Budget Ledger + `ProactiveAttentionTab` §2 (Attention Inbox & Silence Policy) | **AI Operations → Governance & Security (`#/ops/governance`)** |
| `EvolutionLabTab` + `SelfRdTab` + `ResourceOptimizationTab` §3 (Distillation & Source Revocation) | **AI Operations → Evolution Lab (`#/ops/evolution`)** |
| `ReplayDrTab` + `MaturityContinuityTab` + `BusinessRevenueTab` + Design System Showcase | **AI Operations → System Operations (`#/ops/system`)** |
