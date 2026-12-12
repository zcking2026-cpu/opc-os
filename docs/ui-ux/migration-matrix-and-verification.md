# OPC OS Console UI/UX Refactor — Feature Migration Matrix, Test Results & Remaining Risks

- **Branch:** `feat/v4-realignment-stage0-m0`
- **Refactor Phases Completed:** Phase 0 through Phase 6
- **Live Server Verified:** `http://127.0.0.1:3001/`

---

## 1. Per-Phase Commit Log (Auditable & Independently Revertible)

| Phase | Commit | Summary |
|---|---|---|
| Pre-refactor fix | `6982049` | `fix(runtime): add periodic lease keepalive and multi-turn step budget headroom` |
| Phase 0 & 1 | `469b9df` | `docs(ui-ux): complete Phase 0 console audit and Phase 1 IA specification` (`docs/ui-ux/current-state-audit.md`, `docs/ui-ux/information-architecture.md`) |
| Phase 2 | `884901a` | `feat(console): build Phase 2 OPC OS Design System, hash router, and scoped providers` (24 components, `DesignSystemShowcase`, Light/Dark tokens, `status-map.ts`, `approval-policy.ts`, `router.tsx`, `ThemeProvider`, `AuthProvider`, `WorkspaceDataProvider`, `docs/ui-ux/design-system.md`) |
| Phase 3 | `6900434` | `feat(console): implement Phase 3 User Workspace pages and 3-pane AI Conversation Workspace` (`WorkspaceLayout`, `LoginScreen`, `HomePage`, 9-module `features/conversations/`, `MyTasksPage`, `TaskDetailPage`, `ApprovalsPage`, `DeliverablesPage`, `SettingsPage`) |
| Phase 4 | `d93b345` | `feat(console): migrate Phase 4 AI Operations into 8 categories and cut over root App shell` (`OperationsLayout`, 8 Ops category pages, slim ~170-line `app/App.tsx` with `RouteErrorBoundary`, token-pure `styles.css`, retired 6,814-line `FounderWorkspace.tsx` + `ProactiveAttentionTab.tsx` + `ResourceOptimizationTab.tsx`) |
| Phase 5 & Tests | `48ef6ab` | `fix(console): polish Phase 5 responsive layout, dark theme sync, select arrows, and add console UI tests` (all 8 live browser QA polish fixes + 20-test `tests/unit/console-ui-refactor.test.ts`) |
| Phase 6 Docs | `4fece06` | `docs(ui-ux): add Phase 6 migration matrix, test verification report, and remaining risks` |
| CrossVerify S1 R1–R3 | `5e37183`, `3a9b85a`, `64677b1` | Session 1 CrossVerify fixes: candidate scan pagination + cross-tick resume cursor (`#candidateScanResumeCursor`), provider-lifted `pendingChatSendsByThread` & `revalidatingDeliverablesByTask`, `SettingsPage` CAS/guard conflict handling, `scripts/verify-console.mjs` (`pnpm verify:console`), viewport-gated `<MediaTicketPreview>`, and Conversations route cancel & verdict gating |
| CrossVerify S2 Remediation | `e90e98e` | Session 2 CrossVerify fixes across Runtime (`profileSelectionBudgetMicroUsd` fresh-reservation bound, strict capability `NO_FEASIBLE_PROFILE` preflight, in-tick cursor-wrap deferral dedup, `media.process_files` heartbeat drain + distinctive synthetic heartbeat loss test), Console Providers (`getLiveSessionGen` + `expectedSessionGen` guards everywhere, immediate `refreshCore` 401 abort, monotonic guard epoch ordering with boolean `applyGuardUpdate` return, route-scoped discovery `AbortSignal`), User Workspace (`MyTasksPage` paginated archive thread search + 403/coreForbidden eviction, `ApprovalsPage` non-terminal clarification hydration, `TaskDetailPage` `inferMediaDeliverableKind` inline markdown preview), and AI Operations (`OpsExecutionRuntimePage` quota CAS + full category-mount events/proactive/compute including direct `?subTab=compute`, `OpsGovernanceSecurityPage` silence CAS + attention inbox mount + superseded Stop/Rearm notice suppression, `guardBlocked` across all 10 migrated Ops tabs) |
| Batch 3 / PR #1 Verification & Hardening (2026-12-12) | *(working tree / PR #1)* | Batch 3 migrated Ops sub-tabs (`proactive`, `compute`, `attention`, `distillation`, `routing`) + 8/8 mobile drawer quick-nav click assertions (`#/ops/memory`, `#/ops/evolution`) and CrossVerify Audit 2 (`F-001..F-007`) hardening: Continuity Drill & Degradation Tier `<ConfirmDialog tone="danger">` with forced `SAFE_STOP` (`LEDGER_OR_AUTHZ_FAILURE`) warnings, Compute Lease `Mark Unknown` & `Release` danger confirmations, MCP one-click + ephemeral in-memory credential resupply & saved `serverId` recovery, wrapped runtime error redaction in `status-map.ts` / `TaskContextRail`, and revalidation-safe Step `FAIL` confirmation guards across `TaskDetailPage`, `TaskContextRail`, and `OpsExecutionRuntimePage` |

---

## 2. Original Feature Migration Matrix (100% Preserved, Zero Dropped Capabilities)

| Original Module / Capability | Legacy Location | New Location & Route | Verification Status |
|---|---|---|---|
| **Founder Desk Natural-Language Intake & Quick Starters** | `FounderWorkspace.tsx` | User Workspace → **工作台** (`#/home`) + **AI 对话工作区** (`#/conversations`) | Preserved + Upgraded (Hero composer above 900px fold, multimodal upload handoff) |
| **Founder Threads (Inbox + Per-Task Threads, Search & Pagination)** | `FounderWorkspace.tsx` | User Workspace → **AI 对话工作区** (`#/conversations/:threadId`) | Preserved + Upgraded (3-pane layout, collapsible right rail, zero scroll dead void) |
| **Multimodal Attachments & Stream-Ticket Preview** | `FounderWorkspace.tsx` | `features/conversations/MediaAttachmentCard.tsx`, `TaskDetailPage`, `DeliverablesPage` | Preserved + Hardened (INV-7 media-ticket `401` isolated from Bearer logout) |
| **Proposal Drafting, Bind-Before-READY Dispatch & Replanning** | `FounderWorkspace.tsx` | `features/conversations/useConversationWorkspace.ts` & `StructuredTurnCards.tsx` | Preserved + Hardened (INV-5/6 immutable `PendingChatSend` same-`requestId` retry; duplicate blocker cards removed) |
| **Clarification Questions & Replies** | `FounderWorkspace.tsx` | `TaskDetailPage`, `ApprovalsPage` (`待澄清问题`), `ConversationWorkspacePage` | Preserved + Hardened (human-only reply UI; bounded hydration indicator; inline 403 handling) |
| **Task Portfolio, Filters, Search & Task Detail** | `FounderWorkspace.tsx` + `App.tsx` | User Workspace → **我的任务** (`#/tasks`) & **任务详情** (`#/tasks/:taskId`) | Preserved + Upgraded (7 deterministic buckets, 100-task snapshot disclosure + direct ID jump, dynamic `Timeline`, zero raw jargon) |
| **Step Verification (`PASS` / `RETRY` / `FAIL`)** | `FounderWorkspace.tsx` + `App.tsx` | `TaskDetailPage`, `ApprovalsPage` (`待验收成果`), `ConversationWorkspacePage`, `OpsExecutionRuntimePage` | Preserved + Hardened (INV-3 `expectedResultId` strictly bound everywhere + `409` refresh) |
| **Action Approvals (`待你拍板` & Ops SoD) & Decision History** | `FounderWorkspace.tsx` + `App.tsx` | User Workspace → **待我审批** (`#/approvals`, incl. `已处理归档` `?tab=history` via `GET /api/approvals/history`) & AI Ops → **Governance & Security** (`#/ops/governance`) | Preserved + Upgraded + Hardened (INV-2 single unified 4-state `evaluateApprovalEligibility`, mandatory clause expansion bound to `reviewRef` + expiry invalidation, PG16-backed decision/approval history across actions, verifications & clarifications) |
| **Deliverables Center & Previews** | Inline inside `FounderWorkspace.tsx` | User Workspace → **交付中心** (`#/deliverables`) & `TaskDetailPage` | Preserved + Upgraded (cross-task bounded hydration, `FilePreview` for Markdown/CSV/JSON/Code/Diff/Media/PDF, zero fake downloads) |
| **User Settings (Identity, Attention Silence, Budgets/Quota, Local Prefs, Security)** | Scattered / absent | User Workspace → **系统设置** (`#/settings`) | New — 100% real APIs (`GET /api/session`, `PUT /api/attention/preferences`, `GET /api/overview`, `PUT /api/quota`) + clearly labeled local browser preferences |
| **Organization Tree, Services, HR Manifests & Cross-Org Routes/Handoffs/Mailbox** | `OrgServicesTab`, `HrLifecycleTab`, `RoutesHandoffsTab` | AI Operations → **Agent & Organization** (`#/ops/agents`) | Preserved (`Organization & Services`, `HR & Lifecycle`, `Routes & Handoffs`) |
| **External MCP Connectors, Managed Browser & 8-Kind Capability Registry** | `CapabilitiesTab` | AI Operations → **Capabilities & MCP** (`#/ops/capabilities`) | Preserved (`Capabilities & Skills`) |
| **Model Gateway Catalog + Routing Weights, Calibration, Cognitive Strategies, Speculative Runs** | `App.tsx` Overview + `ResourceOptimizationTab` §1 | AI Operations → **Models & Routing** (`#/ops/models`) | Preserved (`Model Gateway Catalog`, `Resource Optimization`) |
| **Bi-Temporal Enterprise Memory, Bilingual Hybrid RAG, Conflicts & Two-Phase Revocation** | `MemoryRagTab` | AI Operations → **Memory & Knowledge** (`#/ops/memory`) | Preserved (`Memory & RAG`) |
| **Quota & Concurrency, Tasks & Steps (T0 Form + Ops Telemetry), Recent Events, Proactive Missions, Compute Pools/Nodes/GPU Leases** | `App.tsx` Overview + `ProactiveAttentionTab` §1 + `ResourceOptimizationTab` §2 | AI Operations → **Execution & Runtime** (`#/ops/execution`) | Preserved (`Control Overview`, `Proactive & Attention`, `Compute Pools & GPU Leases`) |
| **Emergency Stop / Rearm Kill-Switch, Pending Approvals, Budget Ledger & Attention Inbox** | `App.tsx` Overview + `ProactiveAttentionTab` §2 | AI Operations → **Governance & Security** (`#/ops/governance`) | Preserved + Hardened (epoch-bound CAS Rearm, immediate `applyGuardUpdate`, `guardStale` on tab resume) |
| **A/B/C Evolution Lab, Self-R&D & Canary Rollback, Model Distillation & Source Revocation** | `EvolutionLabTab`, `SelfRdTab`, `ResourceOptimizationTab` §3 | AI Operations → **Evolution Lab** (`#/ops/evolution`) | Preserved (`Evolution & A/B/C Lab`, `Self-R&D & Canary`, `Model Distillation & Lineage`) |
| **Offline Replay, Verified Backups/DR Drills/GC, Maturity/SLO/Debt/Continuity, Commercial Business & Five-State Revenue** | `ReplayDrTab`, `MaturityContinuityTab`, `BusinessRevenueTab` | AI Operations → **System Operations** (`#/ops/system`) | Preserved (`Replay & DR Reliability`, `Maturity & Continuity`, `Business & Revenue`) |
| **OPC OS Design System Gallery** | *(new)* | AI Operations → **Design System** (`#/ops/design-system`) | New interactive Light/Dark showcase of all 24 components & tokens |

---

## 3. Automated Build & Test Verification Results

### 3.1 Batch 3 / PR #1 Verification (2026-12-12)

| Check / Suite | Evidence Layer | Result | Details |
|---|---|---|---|
| `pnpm verify:console` (`pnpm build:console` + console unit tests w/ `OPC_REQUIRE_CONSOLE_BUNDLE=1`) | **Build + Unit / SSR** | **PASS** | 121 modules transformed; single JS bundle `dist/assets/index-D4kiHG6J.js` (`1,159.09 kB`) + CSS `dist/assets/index-BXSPc3nm.css` (`216.44 kB`); **4 console test files / 40 tests PASS** (`console-v02-forms`: 4, `console-v03-forms`: 4, `console-v10-forms`: 6, `console-ui-refactor`: 26 covering wrapped-runtime-error redaction, MCP credential resupply & JSON stdio args parsing + SSR triggers, `TaskContextRail` SSR redaction, and `MaturityContinuityTab` SSR smoke) |
| `pnpm typecheck:console` & `pnpm exec tsc -p tsconfig.test.json --noEmit` | **Static Typecheck** | **PASS** | Exit 0, zero TypeScript errors across `@opc/console` and all unit/browser test files |
| `pnpm exec playwright test tests/browser/responsive-a11y.spec.ts` *(fresh targeted run)* & `tests/browser/*.spec.ts` *(full 21-spec inventory)* | **Live Browser E2E** | **8 / 8 PASS** *(fresh `responsive-a11y`)*; **21 / 21 PASS** *(pre-R1 full `pnpm test:browser`)* | Fresh 8-test `responsive-a11y.spec.ts` run verifies 4-viewport WCAG 2.1 AA, 5 migrated Ops sub-tabs (`Proactive & Attention`, `Compute Pools & GPU Leases`, `注意力收件箱与静默策略`, `Model Distillation & Lineage`, `Resource Optimization`), and direct mobile-drawer clicks on `记忆与知识库` → `#/ops/memory` & `演进实验室` → `#/ops/evolution` with drawer dismissal. Full 21-spec inventory (`ai-browser-qa.spec.ts` 5, `journeys-core.spec.ts` 8 incl. Approvals reject dialog open/cancel, `responsive-a11y.spec.ts` 8) executes in CI `ui-e2e`. |
| `m5-continuity-drills.test.ts` (5), `m6-heterogeneous-compute.test.ts` (3), `batch5-embedding-mcp-hardening.test.ts` (14) | **Server PG16 Integration** | **22 / 22 PASS** | Verifies server-side `LEDGER_OR_AUTHZ_FAILURE` forced `SAFE_STOP` invariant, compute lease epoch fencing & terminal release/amortization, and MCP reconnect credential resupply / RBAC-before-QA-policy / raw-stdio boundaries. |
| Step `FAIL` confirm dialogs (3 surfaces), Ops/Continuity/Compute Lease danger dialogs, and MCP Console reconnect submit flow | **Source Inspection + Unit/SSR** | **Verified by Source Inspection & Unit/SSR** | Confirmed in source & CrossVerify Round 2 across `TaskDetailPage`, `TaskContextRail`, `OpsExecutionRuntimePage`, `MaturityContinuityTab`, `CapabilitiesTab`, and `OpsCapabilitiesMcpPage` (not yet exercised end-to-end via live browser click tests beyond Approvals reject open/cancel and Capabilities SSR/smoke). |

### 3.2 Historical Baseline Verification (Phase 6 / CrossVerify Session 2 Snapshot)

| Check / Suite | Result | Details |
|---|---|---|
| *(Historical — Phase 6 / S2)* `pnpm verify:console` (`pnpm build:console` + console unit tests w/ `OPC_REQUIRE_CONSOLE_BUNDLE=1`) | **PASS** (historical) | 121 modules transformed; single JS bundle `dist/assets/index-BY8l94EM.js` + CSS `dist/assets/index-Bx6D6nlv.css`; 4 console test files / 34 tests PASS |
| *(Historical — Phase 6 / S2)* `pnpm typecheck` (`tsc -b && tsc -p tsconfig.test.json --noEmit`) | **PASS** (historical) | Exit 0, zero TypeScript errors across backend, runtime, gateway, kernel, domain, CLI & tests |
| *(Historical — Phase 6 / S2)* `tests/unit/console-*.test.ts` (4 files) | **34 / 34 PASS** (historical) | `console-v02-forms` (4), `console-v03-forms` (4), `console-v10-forms` (6), `console-ui-refactor` (20 tests covering router, 18-state status map, 7-bucket filter precedence, 5-state approval eligibility, SSR component security/ARIA markup, and M1–M7 bundle contract) |
| *(Historical — Phase 6 / S2)* `pnpm test:unit` (all package suites) | **28 files / 334 tests PASS** (historical) | Zero regressions across domain, shared, kernel, gateway, runtime (incl. `packages/runtime/test/harness.test.ts` 27/27 covering deferred-heartbeat drain, `managesOwnLeaseKeepalive` deduplication, and `profileSelectionBudgetMicroUsd` fresh-reservation selection bound) |
| *(Historical — Phase 6 / S2)* `tests/integration/m1..m7-server-and-cli.test.ts` + `m1-actions-and-stop.test.ts` + `m1-budget-and-quota.test.ts` | **9 files / 35 tests PASS** (historical) | All existing M1–M7 server/CLI/console serving, actions/stop, and budget/quota assertions pass unchanged |
| *(Historical — Phase 6 / S2)* `tests/integration/founder-desk.test.ts`, `founder-threads-media.test.ts`, `orchestration-e2e.test.ts`, `tests/e2e/phase-1-acceptance.test.ts` | **4 files / 32 tests PASS** (historical) | Full Founder Desk, multimodal threads (incl. Docker FFmpeg sandbox), approvals, replan, clarification, step budget cap, capability-specific budget/profile blocks (`BUDGET_INSUFFICIENT`, `NO_FEASIBLE_PROFILE`), `freshReservationMicroUsd` resumed-step bounding, in-tick cursor-wrap deferral dedup, `media.process_files` heartbeat drain, 16-step & 256-step cross-tick cursor persistence, & Phase 1 acceptance pass |
| *(Historical — Phase 6 / S2)* **Total Automated Verification** | **45 files / 435 tests PASS** (historical) | **0 failures, 0 skipped** |

---

## 4. Live Browser QA, Section 7 Recovery Matrix & Responsive Verification

### 4.1 Live Workspace QA (`http://127.0.0.1:3001/`)

| Metric / Check | Before Refactor (Phase 0 Baseline) | After Refactor & CrossVerify Remediation |
|---|---|---|
| **Routing, Deep-Link Reload & History** | Single monolith with tabs only | `#/home -> #/tasks -> #/tasks/:id`, Browser Back (`#/tasks`) / Forward (`#/tasks/:id`), and direct reload on `#/tasks/:id` render cleanly with 0 error banners |
| **Home Polling Requests (10s idle)** | ~110+ requests (54–56 every 5s including all Ops APIs) | **4 requests** (`2× overview`, `2× approvals/pending`, **0** Ops API calls) |
| **Ops Execution Mount Fan-out** | Auto-fetched deliverables for all verifying tasks | **`0` `/deliverables?audience=ops` requests on mount**; 56px single-row header, `"AI Operations · Founder Console v1.3"` sidebar, 10 on-demand `"加载验收结果"` buttons; `#/ops/models` loads `magpie` 10 models cleanly |
| **Task Revision Feedback (`提出修改意见`)** | Previously routed into inbox with auto-send | Opens the task's own thread (`#/conversations/:threadId`) and prefills composer (`messageCount` unchanged / 0 auto-send) |
| **Deliverables Filter Switch & Settings** | No Deliverables Center / mixed Ops settings | `#/deliverables` filter switch (`10/10 -> 4/10 -> 10/10`) + Preview Drawer `Escape` focus restoration to `预览成果`; `#/settings` notification (`v0`) & quota (`v1`) forms render cleanly with 0 alerts |
| **Mobile (`390×844`) Horizontal Overflow** | `+487px` (User View) / `+113px` (Ops View) | **`0px`** (`htmlWidth = 375`, `horizontalScrollDetected = false` on Home, Tasks, Approvals) |
| **Tablet (`768×1024`) Horizontal Overflow** | Unwrapped tables overflowed | **`0px`** (`htmlWidth = 753`, `horizontalScrollDetected = false` on Home, Tasks) |
| **Desktop (`1440×900`) Layout** | Clipped below 900px fold | **`0px`** overflow across Home, Tasks, Approvals, Deliverables, Conversations, Ops Execution (`htmlWidth = 1425`) |
| **Ops Header Height** | ~330px double-stacked desktop / ~1,100px mobile | **56px** single-row topbar |
| **Theme Support** | Dark-only hardcoded (`29` hex + `72` rgba literals) | **Light default** + full **Dark theme** (`data-theme="light" <-> "dark"`, 0 errors) |
| **Uncaught JS Console Errors** | — | **0** across all User Workspace and AI Operations routes |
| **Keyboard & Focus Restoration** | Missing ARIA tabs & Escape focus restore | `ArrowRight` advances tabs (`#/tasks`, `#/approvals`), `Escape` closes Preview Drawer (`#/deliverables`) and restores focus to `预览成果` trigger |
| **User-Facing Jargon Leak** | `FENCING_EPOCH_STALE`, `SubmitStepOutcome`, raw enums | Sanitized/filtered cleanly in User Workspace |

### 4.2 Section 7 Controlled-API Browser Recovery & Acceptance Matrix (Verified on Rebuilt Bundle `index-BY8l94EM.js`)

Executed against the rebuilt production bundle `apps/console/dist/assets/index-BY8l94EM.js` via a disposable local controlled-API harness (`http://127.0.0.1:3099/`, zero mutation to `opc_dev`, **all 11 scenarios PASS**, **0 uncaught JS console errors**):

| # | Section 7 Acceptance / Recovery Scenario | Result | Verified Server & DOM Observations (`index-BY8l94EM.js`) |
|---|---|---|---|
| **S1** | Out-of-snapshot (`> 100` task) paginated archive lookup + direct `#/tasks/:id` hard reload | **PASS** | `MyTasksPage` `"跨全量任务会话分页检索"` issued `GET /api/founder-desk/threads?limit=20&offset=0` (`20/25`) -> `"加载更多"` issued `offset=20` (`25/25`, `"第二页历史归档任务 #21"`) -> opened `#/tasks/task-out-of-snapshot` (absent from `/api/overview`) -> hard reload (`page.reload()`) called `GET /api/tasks/task-out-of-snapshot` + `/deliverables?audience=user` and stayed authenticated |
| **S2** | Expired media content ticket `401` local 1× renewal WITHOUT Bearer logout (image + inline markdown) | **PASS** | Both `q4-trend-chart.png` (`<img>` capture retry: `401 -> 200`, `mediaImageTicketCount=3`) and `summary-note.md` (`fetch()` text retry: `401 -> 200`, `mediaTextTicketCount=2`, rendered inline markdown) renewed locally via `POST /api/media/:id/stream-ticket` without invalidating the Bearer session |
| **S3** | `409 CONFLICT_CAS` step verification conflict recovery | **PASS** | 1st click `"验收通过"` sent `expectedResultId="res-cas-v1"` -> `409 CONFLICT_CAS` -> showed conflict alert, cleared verdict, auto-reloaded fresh `res-cas-v2` (`"第二版修订稿"`), required renewed review -> 2nd click sent `expectedResultId="res-cas-v2"` -> `200` (`"已验收通过"`) |
| **S4** | Failed chat send (`503`) + reconciliation + exact same-`requestId` replay | **PASS** | 1st `POST /api/founder-desk/chat` (`requestId=46c73fda-9433-4c9c-b4fb-6c361e908363`) returned `503` -> preserved frozen `PendingChatSend` with `"重试本次发送"` -> click ran `GET /api/founder-desk/threads/thread-inbox-1/messages` reconciliation first, then replayed `POST /api/founder-desk/chat` with identical `requestId` -> `200` |
| **S5** | Live `404` task revocation eviction + late-`200` suppression preserving Bearer session | **PASS** | `#/tasks/task-revoked` initially rendered `"旧版敏感成果内容"` -> `"刷新进度"` returned immediate `404` on `/deliverables` plus 200ms-delayed late `200` on `/tasks/task-revoked` -> DOM evicted `"旧版敏感成果内容"` (`s5SensitiveAfterCount=0`), suppressed late `200`, displayed inline `"无法访问该任务"`, and kept Bearer session authenticated |
| **S7** | Core Bearer `401` immediate session invalidation while sibling `/api/overview` stalls 8s | **PASS** | Signed in with stall-test token -> `/api/approvals/pending` returned `401` while `/api/overview` stalled 8s -> `refreshCore` aborted sibling `/api/overview` (`net::ERR_ABORTED`, `core401OverviewAborted=true`) and returned to `LoginScreen` in `1060ms` displaying `"凭据无效或已过期"` |
| **S8** | Initial `#/home` mount exact request set (zero Ops leakage) | **PASS** | Clean login onto `#/home` issued strictly `GET /api/session`, `GET /api/founder-desk/threads?limit=10&offset=0`, `GET /api/overview`, `GET /api/approvals/pending`, and user deliverable hydration for active overview tasks (`homeOverviewCalled=true`, `homeApprovalsCalled=true`, **`homeOpsLeakCount=0`**) |
| **S9** | Live approval re-review invalidation on `reviewRef` & expiry change in BOTH `#/approvals` and `#/ops/governance` | **PASS** | In both `#/approvals` and `#/ops/governance`: expanding `"展开核对完整业务条款"` unlocked `"确认批准执行"` for `Acme Cloud` (`$1,200`, `rev-ref-v1`) -> mutating server response to `$1,450` (`rev-ref-v2`) & expiring `VIP 客户列表` immediately re-locked `Acme Cloud` demanding fresh clause review and marked `VIP 客户列表` `"已过期"` with approve disabled |
| **S10** | Exact-trigger `Escape` focus restoration across `Dropdown`, `ConfirmDialog`, `Drawer`, and `Dialog` | **PASS** | `Dropdown` (`Escape` -> `button[aria-label="账号菜单：Founder (Section 7)"]`), `ConfirmDialog` (`"确认退出登录？"` `Escape` -> `dlgCountAfterEsc=0`, `stillLoggedIn=true`, focus restored to Account trigger), `Drawer` (`Escape` -> exact `"预览成果"` trigger `matches=1` for both attachments), `Dialog` (`"Confirm Emergency Company Stop"` `Escape` -> exact `"Emergency Stop"` button `matchesTrigger=1`) |
| **S11** | `MyTasksPage` archive `403` read-permission denial eviction preserving Bearer session | **PASS** | Populated 25 archive rows via `"搜索全量任务"` + `"加载更多"` -> switched `/api/founder-desk/threads` to `403 FORBIDDEN` and re-searched -> all cached rows & counters evicted (`oosRowCountAfter403=0`, `page2RowCountAfter403=0`, `countBadgeAfter403=0`), inline `"全量检索权限受限"` rendered, Bearer session stayed authenticated |
| **S12** | Direct non-default `#/ops/execution?subTab=compute` & `#/ops/governance` category-mount request sets | **PASS** | Direct navigation/reload onto `#/ops/execution?subTab=compute` issued `GET /api/events/stream?once=1&afterSeq=0&limit=50`, `/api/proactive/missions`, `/api/compute/pools`, `/api/compute/nodes`, `/api/compute/leases` with **`0`** `/deliverables?audience=ops` auto-fetches; `#/ops/governance` mount issued `GET /api/attention/inbox` |

---

## 5. Uncompleted Items & Remaining Risks (Transparent Disclosure)

1. **Human Multi-Participant Usability Study (Section 11 Usability Testing):**
   - Automated walkthrough and live browser verification were executed across all 5 core user tasks (delegation intake, progress inspection, clarification/stage inspection, approval/verification center, deliverables preview) by the engineering agent; formal timed usability testing with external human participants of varying technical backgrounds remains for human team rollout.
2. **Backend Capabilities Intentionally Not Faked in UI:**
   - **Persistent Decision History projection (Shipped):** `GET /api/approvals/history` is already shipped in `apps/server/src/routes.ts` and wired to `ApprovalsPage.tsx` (`已处理归档`, `#/approvals?tab=history`), projecting PG16-backed `action`, `verification`, and `clarification` decision records; `GET /api/approvals` and `GET /api/approvals/pending` remain scoped to active `PENDING` action items.
   - **Action Approval HTTP Reject endpoint:** Only `POST /api/approvals/:id/approve` exists on the server; rejecting/aborting a pending action intent currently requires cancelling or replanning the parent task.
   - **HTTP User Profile Editing / Token Rotation / Budget Cap Mutation:** Profile updates, API token issuance/rotation, and budget cap modifications remain CLI/kernel governance operations (`opc` CLI).
   - **Portfolio Pagination Beyond 100 Tasks:** `GET /api/overview` caps at 100 tenant tasks (`routes.ts:627`); the UI honestly discloses the cap and provides direct `#/tasks/:taskId` lookup + paginated thread search, while full cursor-paginated task listing remains a backend enhancement.
3. **Modularizing `apps/console/src/api.ts` (6,307 lines) & Legacy `*Tab.tsx` Internals:**
   - To maintain 100% zero-risk compatibility with all 175 API exports and the 9 migrated Ops tab components (`OrgServicesTab`, `HrLifecycleTab`, `RoutesHandoffsTab`, `CapabilitiesTab`, `MemoryRagTab`, `EvolutionLabTab`, `SelfRdTab`, `ReplayDrTab`, `MaturityContinuityTab`, `BusinessRevenueTab`), `api.ts` and those 9 Ops tab interiors were preserved intact while restyling them uniformly onto `--ds-*` tokens via `ops-shared.css` and wrapping them in scoped lazy-fetching category pages. Splitting `api.ts` into domain submodules behind the `api.ts` barrel can be done safely in a follow-up cleanup PR.
4. **Git Push / CrossVerify Code Delivery Gate:**
   - Console UI refactor, `GET /api/approvals/history`, and P1/P2 safety confirmation dialogs (`ConfirmDialog`) are integrated on branch `feat/v4-realignment-stage0-m0`. Before pushing (`git push`), run CrossVerify `code_delivery` verification per repository policy.
