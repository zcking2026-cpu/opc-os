# OPC OS Console — Phase 1 Product Information Architecture & Frontend Layering Spec

- **Version:** 1.2 (Finalized after Round 2 CrossVerify alignment)
- **Product Principle:** **让用户管理目标和结果，让 AI OS 管理执行过程。**
- **Two-Space Architecture:** Default **User Workspace** (task-oriented, Chinese-first business language, light theme by default with full dark theme) + **AI Operations** (8-category operator console with explicit mode identity and scoped lazy data fetching inside a single emitted JS bundle).

---

## 1. Routing & URL Structure (Hash-Based SPA Router)

Zero external router dependency; implemented in `apps/console/src/app/router.tsx` using `window.location.hash` (`hashchange` + `pushState`/`replaceState` compatible with Fastify static serving at `/`, browser Back/Forward, and reload persistence).

### 1.1 User Workspace Routes (Default Space)

Primary sidebar navigation contains **strictly 5 top-level entries**:

| # | Primary Nav Entry | Route Pattern | Page Purpose, Authoritative Scope & Primary Focus |
|---|---|---|---|
| 1 | **工作台** (`Home`) | `#/home` (default `/`) | Welcome header + workspace health + **Hero Natural-Language AI Composer** (primary visual focus) + In-Progress work + Needs Attention queue + Recent Deliverables (sourced from the bounded 100-task overview snapshot + bounded on-demand deliverables hydration). |
| 2 | **我的任务** (`My Tasks`) | `#/tasks` | Bounded portfolio of tenant tasks returned by `GET /api/overview` (up to **100** tasks ordered by priority and creation time, matching `apps/server/src/routes.ts:627`; discloses `"当前展示按优先级与创建时间排序的前 100 项任务"` when `tasks.length === 100`, with a direct task-ID input and paginated thread lookup). Supports status filter tabs (`全部` / `正在执行` / `等待用户` / `等待审批` / `已完成` / `已失败` / `已取消`), search, sort, and progress cards. |
| — | *任务详情* (Child of My Tasks) | `#/tasks/:taskId` | Direct-lookup task view supporting **both** overview tasks and deep-linked tasks outside the 100-task overview window via `GET /api/tasks/:id` + `GET /api/tasks/:id/deliverables?audience=user`. Shows overview (budget/cost/progress), dynamic business **Execution Timeline** (expandable stage details), open clarifications, deliverables preview/download/sources, revision feedback, pause/resume/cancel, and jump into AI Conversation. |
| — | *AI 对话工作区* (Child of Home / Tasks) | `#/conversations` & `#/conversations/:threadId` | Redesigned 3-pane collaborative workspace (Left: Paginated searchable Sessions & Tasks via `GET /api/founder-desk/threads`; Center: Natural conversation with selective structured cards; Right: Collapsible live Task Plan & Execution Status rail). Entered seamlessly from Home intake or any task's "进入对话协作". |
| 3 | **待我审批** (`Approvals`) | `#/approvals` | Unified live human decision center in plain business language covering 3 strictly server-authoritative pending queues: **(1) 外部动作授权（待审批）** (`GET /api/approvals/pending`), **(2) 待验收成果** (`VERIFYING` steps discovered from the bounded overview snapshot, each hydrated via `GET /api/tasks/:id/deliverables?audience=user` so verdicts bind `expectedResultId`), and **(3) 待澄清问题** (open clarifications discovered via bounded hydration over non-terminal tasks in the overview snapshot, showing explicit hydration progress until complete). **No fake Decision History tab:** because `GET /api/approvals` and `GET /api/approvals/pending` both filter strictly to `PENDING` (`actions.ts:1495`) and clarifications return open rows only (`founder-desk-routes.ts:5206`), a persistent Decision History view is explicitly deferred until a dedicated backend projection exists; operators are linked to Recent Authorized Events (`GET /api/events/stream?once=1&afterSeq=...&limit=50`) in AI Operations. |
| 4 | **交付中心** (`Deliverables`) | `#/deliverables` | Cross-task output browser scoped honestly to the bounded 100-task overview snapshot (disclosing cap when `tasks.length === 100` and supporting direct jump via `#/tasks/:taskId`). Hydrates task deliverables lazily with bounded concurrency (**max 4 concurrent requests**, prioritizing completed/verifying/selected tasks — never firing 100 parallel fetches on mount). Supports filter by task & type (Markdown 文档 / 表格 / 图片 / 视频 / 音频 / PDF / 代码 / 全部), safe `FilePreview`, real file/text downloads only when actual content/media exists, citations, versions, and verification badges. |
| 5 | **系统设置** (`Settings`) | `#/settings` | Backed strictly by real APIs or explicitly labeled local preferences: Read-only Identity (`GET /api/session`), Notification Silence Policy (`GET /api/attention/inbox` on mount for current policy + version, saved via `PUT /api/attention/preferences`), Budget Overview (`GET /api/overview`, read-only) & Concurrency Quota (`PUT /api/quota`, server grant `company.quota.set`), Local Workspace Preferences (`localStorage`: Theme Light/Dark, Default View, Default Intensity — labeled **本地浏览器偏好**), AI Authorization Summary (read-only explanation + link to `#/approvals`), and Session & Security (`退出登录 / 清除本地令牌`, noting token issuance/rotation is CLI-only). |

### 1.2 AI Operations Routes (Admin / Technical Space)

Entered via an explicit **"AI 运维空间"** switch in the Workspace layout (displaying an **AI Operations · Founder Console v1.3** mode badge and one-click return to **用户工作台**). Preserves every existing capability across **8 primary categories**:

| # | Primary Category | Route Pattern | Sub-Views (Preserving Exact Verified Module Labels) | Scoped Lazy Data Dependencies (Fetched Only When Active / Selected) |
|---|---|---|---|---|
| 1 | **Agent & Organization** | `#/ops/agents` | `Organization & Services` · `HR & Lifecycle` · `Routes & Handoffs` | Mount: `org/tree`, `org/services`, `org/routes`, `handoffs`, `mailbox`, `hr/blueprints`, `hr/manifests`. On-demand: `hr/agents/:id/retirement-check`. |
| 2 | **Capabilities & MCP** | `#/ops/capabilities` | `Capabilities & Skills` (External MCP Connectors & Managed Browser · 8-Kind Capability Registry) | Mount: `capabilities`, `mcp/servers`. |
| 3 | **Models & Routing** | `#/ops/models` | `Model Gateway Catalog` · `Resource Optimization` (Routing Weight Policies, Calibration, Cognitive Strategies, Speculative Runs) | Mount: `models`, `optimize/weight-policies`, `optimize/calibration-snapshots`, `optimize/strategies`, `optimize/speculative-runs`. |
| 4 | **Memory & Knowledge** | `#/ops/memory` | `Memory & RAG` (Bi-Temporal Memory, Bilingual Hybrid RAG, Conflicts, Two-Phase Revocation) | Mount: `org/tree`, `memory`, `memory/conflicts`. On-demand: `POST /api/memory/rag`. |
| 5 | **Execution & Runtime** | `#/ops/execution` | `Control Overview` (Quota & Concurrency, Tasks & Steps + T0 Form + Ops Deliverables/Cost Telemetry, Recent Authorized Events) · `Proactive & Attention` (Proactive Missions) · Compute Pools, Nodes & GPU Leases | Mount: core `overview` (reused), `GET /api/events/stream?once=1&afterSeq=<cursor>&limit=50` (preserving exact cursor+limit window from `App.tsx:981`), `proactive/missions`, `compute/{pools,nodes,leases}`. On-demand: `tasks/:id/deliverables?audience=ops`. |
| 6 | **Governance & Security** | `#/ops/governance` | Emergency Stop / Rearm Kill-Switch · Pending Action Approvals (SoD) · Budget Ledger · Attention Inbox & Silence Policy | Mount: core `overview` & `approvals/pending` (reused), `attention/inbox`. |
| 7 | **Evolution Lab** | `#/ops/evolution` | `Evolution & A/B/C Lab` · `Self-R&D & Canary` · Model Distillation & Source Revocation | Mount: `evolution/proposals`, `experiments`, `self-rd/{findings,proposals,attestations,decisions,rollouts,telemetry,rollbacks}`, `distill/{datasets,jobs,checkpoints}`. Selection-driven: `experiments/:id` + `experiments/:id/report`. |
| 8 | **System Operations** | `#/ops/system` | `Replay & DR Reliability` · `Maturity & Continuity` · `Business & Revenue` · Design System Showcase (`#/ops/design-system`) | Mount (sub-tab scoped): `dr/{backups,drills}` OR `maturity/*` + `debt/*` + `continuity/*` OR `business/*` + `revenue/*`. On-demand: `POST /api/replay/run`, `POST /api/dr/gc-plan`, `POST /api/debt/retirements/evaluate`, `POST /api/revenue/attribution`. |

---

## 2. Authorization, Safety & Transaction Invariants

### 2.1 Server-Authoritative Permissions, Route Entry & Per-Action Eligibility (`INV-1`)
- The backend is the **sole authorization authority** for every command and resource (`apps/server/src/auth.ts`, `packages/domain/src/commands.ts:81`). Exact command grants include `task.create`, `task.transition`, `action.approve`, `step.verify`, `company.quota.set`, `company.stop`, `company.rearm`, `view.query`.
- **`session.canUseFounderDesk`** (checks `kind === 'human'` + `view.query` + `task.create`) is ONLY a UI hint for Founder Desk conversational intake/proposal drafting — it **never** determines Operations access or grants `task.transition`, `action.approve`, `company.quota.set`, `company.rearm`, or clarification write eligibility.
- **Open clarification visibility vs write eligibility**: Returning an open clarification in `GET /api/tasks/:id/deliverables` is purely a **read outcome** (`founder-desk-routes.ts:5189`). Submitting an answer (`POST /api/founder-desk/clarifications/:id/answer`) requires an active human plus task creator/owner/org-owner/delegation authorization (`tasks.ts:4694, 4803`), which the current session DTO does not pre-compute. Therefore:
  - For `session.kind !== 'human'`, display open clarification content read-only (no reply form).
  - For `session.kind === 'human'`, display the reply form with clear inline handling if the server denies (`403 FORBIDDEN` / `404 NOT_FOUND_OR_FORBIDDEN`) without assuming guaranteed write eligibility or logging the user out.
- **Direct hash entry (`#/ops/*`, `#/tasks/:id`, `#/approvals`, `#/settings`)**:
  - **HTTP `401` on authenticated Bearer API calls** (excluding isolated media-ticket `401`s, see §2.6): invalidates the session, clears `opc_founder_token` and `opc_desk_active_thread::*` from `sessionStorage`, aborts all controllers, bumps `sessionGen` to wipe all caches, and routes to Login.
  - **HTTP `403 FORBIDDEN` / `SEPARATION_OF_DUTIES_VIOLATION` / `NOT_FOUND_OR_FORBIDDEN`**: **preserves the valid session**, evicts any affected protected cache entry (§4.2), and renders a scoped inline permission-denied `ErrorState` on that section/action.

### 2.2 Stop / Rearm Kill-Switch Guard Lifecycle (`INV-4`)
- Core store tracks **`guardState: 'loading' | 'active' | 'stopped' | 'error'`** plus **`guardStale: boolean`**, `stopEpoch: number | null`, and `recoveryEpoch: number | null`.
- **Action availability matrix:**
  - `guardState === 'loading' || guardState === 'error' || guardStale === true`: disable normal mutating execution/approval/dispatch controls AND disable Rearm (until fresh `stopEpoch`/`recoveryEpoch` are loaded); show explicit sync/retry banner while keeping authorized read-only views visible.
  - `guardState === 'stopped'` (with valid `stopEpoch`/`recoveryEpoch`): display high-visibility stopped banner in BOTH spaces; disable ordinary mutating commands; keep authorized read-only inspection, **Rearm Company** (in Governance & Security), and server-permitted reconciliation/settlement operations accessible (`commands.ts:81`).
  - `guardState === 'active'` (and `!guardStale`): normal mutating controls enabled (subject to server grants).
- **Transitions & Reconciliation:**
  - On `visibilitychange` (tab returns from hidden to visible): immediately set `guardStale = true` and trigger `refreshCore()`, clearing `guardStale` only when the fresh overview commits (or setting `guardState = 'error'` on failure).
  - Immediately after a successful `stopCompanyApi` or `rearmCompanyApi` response: apply the returned guard state/epochs immediately to core state AND trigger `refreshCore()`.
  - On any mutation returning `COMPANY_STOPPED` or `409 CONFLICT_CAS`: trigger immediate `refreshCore()`, reset pending confirmation state, and require fresh operator review against updated epochs.

### 2.3 Unified Action Approval Eligibility & Invalidation (`INV-2`)
Both User Workspace (`#/approvals`, `#/conversations`) and AI Operations (`#/ops/governance`) enforce **one shared approval eligibility contract** (`design-system/status/approval-policy.ts`) so neither space can bypass the incomplete-terms rule:
1. **Four Explicit Preview States:**
   - **`reviewable`**: `businessPreview` present, `businessPreview.incomplete !== true`, `reviewRef` present, and `Date.now() < Date.parse(expiresAt)` → eligible human approver MUST expand full approval details (binding `reviewedKey = "${approvalId}:${reviewRef}:${expiresAt}"`) before submitting via `approvePendingActionByReviewRef(token, approvalId, reviewRef)`.
   - **`incomplete`**: `businessPreview` present and `businessPreview.incomplete === true` → Approve button is **strictly disabled in both spaces** with clear warning that incomplete/conflicting payment or action terms cannot be approved from the console UI.
   - **`redacted_or_ineligible_human`**: `businessPreview` absent AND `session.kind === 'human'` (requester self-approval SoD or ineligible preview audience) → Approve button is **strictly disabled** with clear explanation that this human credential is not eligible to review/approve this request (never treated as an unexpanded simple action).
   - **`service_principal_console_disabled`**: `session.kind === 'service'` (server omits `businessPreview` for all service principals at `routes.ts:1211, 1254`, so the console cannot rule out incomplete terms) → Approve button is **strictly disabled in the console UI** (with clear notice instructing human review or authorized CLI/API workflow), while preserving `approvePendingAction` in `api.ts` for backwards-compatible programmatic/API callers!
2. **State Invalidation:** Any refresh changing `reviewRef`, `paramsHash`, or `expiresAt` — or crossing `Date.now() >= Date.parse(expiresAt)` — immediately invalidates `reviewedKey`, resets the reviewed state, and requires fresh expansion before submission.

### 2.4 Step Verification Result-ID Binding (`INV-3`)
- Every verification entry point (`TaskDetailPage`, `ApprovalsPage`, `ConversationWorkspacePage`, and `OpsExecutionRuntimePage`) **MUST** submit `expectedResultId` matching the displayed `resultId` loaded from `GET /api/tasks/:id/deliverables` for `PASS`, `RETRY`, and `FAIL`.
- Verdict buttons remain disabled while deliverables are loading or when `resultId` is missing.
- On `409 CONFLICT_CAS`, immediately invalidate and re-fetch that task's deliverables, clear pending verdict state, show a stale-result warning, and require a fresh human confirmation against the updated `resultId`.

### 2.5 Threaded Chat Retry Transaction Identity (`INV-5`, `INV-6`)
- Maintain an immutable **`PendingChatSend`** record scoped to `(sessionGen, threadId)` that freezes the **exact resolved `threadId` AND exact outgoing `SendFounderDeskChatInput` payload**:
  `{ threadId: string; requestId: string; body: Readonly<SendFounderDeskChatInput>; draftText: string; attachmentIds: readonly string[]; createdAtIso: string }` — explicitly including `messages`, `attachmentIds`, `preferredIntensity`, `focusTaskId`, `focusStepId`, and `answerClarificationId` (matching `founder-desk-routes.ts:5825`).
- On network error, timeout, or 5xx:
  - Keep `PendingChatSend` tracked and visible (even while user edits a new draft in the composer, keep a dismissible "待恢复的未完成发送" bar until explicitly resolved or discarded).
  - Clicking **"重试本次发送"** reconciles using real persisted server `turnState` values (`CLAIMED` | `HANDED_OFF` | `INTERRUPTED` | `COMPLETED`, `founder-desk-routes.ts:6090-6140`):
    1. First fetch `GET /api/founder-desk/threads/:threadId/messages`: if a matching **`assistant`** row with `requestId === pending.requestId` exists (`turnState === 'COMPLETED'`), reconcile thread history cleanly and clear `PendingChatSend` without resending.
    2. Otherwise (whether no row exists yet OR only a user-only persisted row exists in `CLAIMED`/`HANDED_OFF`/`INTERRUPTED`), replay the **exact frozen `pending.body` with the same `pending.requestId`** via `POST /api/founder-desk/chat`:
       - If server returns **`429 RESOURCE_BUSY`** (`inFlightTurns.has(inFlightKey)`), keep `PendingChatSend` locked and display `"原请求仍在服务端处理中，请稍候刷新或重试"` (never mint a new `requestId`).
       - If server recovers a `CLAIMED` turn or emits the terminal `INTERRUPTED` assistant reply, reconcile thread history and clear `PendingChatSend`.
  - Starting a brand-new message allocates a fresh `requestId` only for the new turn (and does not silently overwrite an unresolved `PendingChatSend` recovery notice until the user resolves or dismisses it).
- Proposal dispatch continues using `dispatchProposalInThreadApi` (bind-before-READY), and replanning always submits exact reviewed `expectedVersion`, `expectedPlanVersion`, and `revisionId`.

### 2.6 Preview Safety & Media-Ticket `401` Isolation (`INV-7`)
- **`MarkdownView`**: Retains strict XSS-safe React node rendering (never `dangerouslySetInnerHTML`, strict `http:`/`https:` URL allowlist). External Markdown images `![alt](https://...)` are **NEVER auto-loaded as `<img>` tags**; they render as explicit safe clickable link cards (`target="_blank" rel="noopener noreferrer"`).
- **Authenticated OPC Media Attachments (`MediaAttachmentCard` & `FilePreview`)**: Inline `<img>`/`<video>`/`<audio>` rendering is restricted strictly to authenticated OPC media IDs loaded via short-lived stream tickets (`POST /api/media/:id/stream-ticket` → `/api/media/:id/content?ticket=...`), gated by `IntersectionObserver` and scoped to `sessionGen`.
- **Media-ticket `401` isolation**: A `401` or playback error on a media content ticket triggers ONLY a bounded single local ticket renewal inside `MediaAttachmentCard` and **NEVER** invokes global Bearer session logout (whereas a Bearer `401` on `POST /api/media/:id/stream-ticket` itself follows the authenticated Bearer `401` session rule).

---

## 3. Exhaustive Unified Status Language & Deterministic Task Filter Membership

Implemented centrally in `apps/console/src/design-system/status/status-map.ts`:

### 3.1 Complete Status Map (All Domain Task & Step States + Orthogonal Flags)

| Domain State / Condition | User Workspace Label | Semantic Tone | Ops Raw Label |
|---|---|---|---|
| `paused === true` (non-terminal task override) | 已暂停 | `warning` | `PAUSED` |
| `inActivePlan === false` (superseded step) | 已替换（历史步骤） | `neutral` | `SUPERSEDED` |
| `DRAFT` | 草稿（待启动） | `neutral` | `DRAFT` |
| `READY` | 等待开始 | `info` | `READY` |
| `LEASED` | 正在准备 | `info` | `LEASED` |
| `RUNNING` / `ACTIVE` | 正在执行 | `primary` | `RUNNING` / `ACTIVE` |
| `WAITING` | 等待外部条件 | `warning` | `WAITING` |
| `WAITING_APPROVAL` | 等待审批 | `warning` | `WAITING_APPROVAL` |
| `READY_TO_RESUME` | 等待继续 | `info` | `READY_TO_RESUME` |
| `RETRY_READY` | 正在准备重试 | `warning` | `RETRY_READY` |
| `VERIFYING` | 等待验收 | `warning` | `VERIFYING` |
| `BLOCKED` | 存在卡点 | `danger` | `BLOCKED` |
| `STALE` | 状态待刷新 | `warning` | `STALE` |
| `CANCELLING` | 正在取消 | `neutral` | `CANCELLING` |
| `SUCCEEDED` / `COMPLETED` | 已完成 | `success` | `SUCCEEDED` / `COMPLETED` |
| `FAILED` | 执行失败 | `danger` | `FAILED` |
| `LOST` | 执行中断 | `danger` | `LOST` |
| `CANCELLED` | 已取消 | `neutral` | `CANCELLED` |

When server-provided Chinese `businessStatus` already supplies a richer human description, User Workspace reuses it while preserving deterministic tone mapping.

### 3.2 Exhaustive Primary-Bucket Filter Membership (`My Tasks` 7 Filter Tabs)
Every legal domain `TaskStatus` (`DRAFT`, `READY`, `ACTIVE`, `WAITING`, `WAITING_APPROVAL`, `VERIFYING`, `BLOCKED`, `CANCELLING`, `COMPLETED`, `FAILED`, `CANCELLED`, plus `SUCCEEDED`/`RUNNING`/`LEASED`/`READY_TO_RESUME`/`RETRY_READY`/`STALE`/`LOST` defensively) is guaranteed to belong to **`全部`** AND to at least one operational bucket via this deterministic priority order:
1. **`已取消` (`cancelled`)**: `task.status === 'CANCELLED' || task.status === 'CANCELLING'`
2. **`已失败` (`failed`)**: `task.status === 'FAILED' || task.status === 'BLOCKED' || task.status === 'LOST'` OR any active step is `FAILED` / `LOST` / `BLOCKED` (on a non-cancelled, non-completed task)
3. **`已完成` (`completed`)**: `task.status === 'COMPLETED' || task.status === 'SUCCEEDED'`
4. **`等待审批` (`waiting_approval`)**: Has a matching pending action approval (`approval.taskId === task.taskId`) OR `task.status === 'WAITING_APPROVAL'` OR any active step is `WAITING_APPROVAL`
5. **`等待用户` (`waiting_user`)**: Has a hydrated open clarification (`hydratedClarificationCount > 0`) OR `task.status === 'VERIFYING'` OR any active step is `VERIFYING` OR `task.paused === true` OR `task.status === 'DRAFT'`
6. **`正在执行` (`running`)**: Any remaining non-terminal task (`READY`, `ACTIVE`, `RUNNING`, `LEASED`, `WAITING`, `READY_TO_RESUME`, `RETRY_READY`, `STALE`)
7. **`全部` (`all`)**: Every task in the bounded portfolio snapshot (zero uncounted tasks!).

**Unknown clarification hydration rule**: Because `GET /api/overview` task rows omit `openClarificationCount`, non-terminal `ACTIVE`/`WAITING` tasks start in `正在执行` (unless already `VERIFYING`/`paused`/`WAITING_APPROVAL`) until bounded deliverables hydration inspects them; once hydrated with an open clarification, they automatically classify into `等待用户`. While hydration is still running, the `等待用户` badge/header displays an explicit sync indicator (`"同步澄清状态中..."`) so counts are never misrepresented as final before discovery finishes.

---

## 4. Scoped Data Fetching, Session-Isolated Cache & Request Budget

Replaces the 56-request/5s global storm with **strictly scoped, visibility-aware fetching**:

1. **Core Workspace Store (`WorkspaceDataProvider`):**
   - **Initial connect**: exactly **3** core requests (`GET /api/session`, `GET /api/overview`, `GET /api/approvals/pending`).
   - **Steady-state User Workspace polling tick**: exactly **2** requests (`GET /api/overview`, `GET /api/approvals/pending`), every 5s when any task is actively running or 10s when idle; paused when `document.visibilityState === 'hidden'`, immediately setting `guardStale = true` and revalidating on tab focus resume.
2. **Session-Isolated & Revocation-Safe Deliverables Cache:**
   - Keyed by `${sessionGen}::${companyId}::${principalId}::${audience}::${taskId}`, storing `{ data, fingerprint, fetchedAtMs, keyGen }`.
   - **Per-key invalidation generation (`keyGen`)**: Every eviction or forced invalidation increments `keyGen` for all affected cache keys. Every async response commit checks **both** `currentSessionGen === reqSessionGen` **and** `currentKeyGen === reqKeyGen` so a late in-flight response started before eviction can NEVER repopulate evicted data.
   - **Atomic session wipe**: Connect, disconnect, token switch, or Bearer `401` increments `sessionGen` and wipes the entire cache map.
   - **Authorization-scoped eviction**:
     - A task-scoped `403 FORBIDDEN` or `404 NOT_FOUND_OR_FORBIDDEN` on `GET /api/tasks/:id` or `GET /api/tasks/:id/deliverables` immediately evicts and increments `keyGen` for **both** `audience='user'` and `audience='ops'` deliverables entries AND task detail for that `taskId`.
     - A shared `view.query` `403 FORBIDDEN` denial (e.g. on `GET /api/overview` or protected read) hides/evicts ALL cached `view.query`-dependent projections (`overview`, task details, and deliverables across both audiences) and increments `sessionGen` cache epoch until a fresh authorized read succeeds.
   - **Revalidation triggers**: Route entry to `#/tasks/:taskId` or `#/deliverables`, `taskFingerprint` change (overview tasks), `overviewEventSeq` change or manual refresh (deep-linked tasks outside overview), any verification/replan/clarification/pause/resume/cancel mutation, or `409 CONFLICT_CAS`.
   - **Direct filter URL support on `My Tasks`**: `#/tasks?filter=waiting_user|waiting_approval|running|completed|failed|cancelled` works cleanly on direct URL entry and triggers bounded clarification hydration when needed.
3. **Bounded Cross-Task Discovery (`#/approvals`, `#/deliverables`, `#/home`):**
   - Hydrates relevant tasks through a shared concurrency-limited queue (**max 4 concurrent requests**) rather than firing 100 simultaneous fetches. Tracks `{ checkedCount, totalCandidates, loading }` so pages honestly indicate partial discovery progress while loading.
4. **Scoped Operations Category Hooks (`useOpsCategoryData`):**
   - Fetches ONLY the endpoints listed in §1.2 for the active category (preserving `afterSeq` cursor + `limit=50` on `fetchRecentEvents` and selection-driven `getExperimentApi` + `fetchExperimentReport`). Partial failures render scoped inline `ErrorState` without breaking sibling views or User Workspace.

---

## 5. Target Frontend Directory Structure (`apps/console/src/`)

```text
apps/console/src/
├── main.tsx
├── api.ts                        # Preserved backwards-compatible barrel (re-exports ./api/*)
├── form-utils.ts                 # Preserved pure form validators (imported by unit tests & Ops)
├── styles.css                    # Global entry (Design System tokens + components + layouts + ops)
├── app/
│   ├── App.tsx                   # Clean <120-line root shell (Providers + Router + AuthGate)
│   ├── router.tsx                # Hash SPA router, typed RouteState, navigation helpers
│   └── providers/
│       ├── ThemeProvider.tsx     # Light (default) / Dark theme with localStorage persistence
│       ├── AuthProvider.tsx      # Bearer token session, 401 hygiene, sessionGen counter
│       └── WorkspaceDataProvider.tsx  # Scoped polling, guardState/guardStale, revocation-safe deliverables cache
├── design-system/
│   ├── tokens.css                # Light + Dark CSS tokens
│   ├── colors.ts / typography.ts / spacing.ts
│   ├── status/
│   │   ├── status-map.ts         # Exhaustive User & Ops status + deterministic 7-bucket filter precedence
│   │   └── approval-policy.ts    # Unified 4-state approval eligibility (service console-disabled) & reviewRef invalidation
│   └── components/               # 24 reusable accessible primitives + composite workspace cards + DesignSystemShowcase
├── layouts/
│   ├── WorkspaceLayout.tsx       # 5-nav User Workspace shell (desktop sidebar + mobile nav)
│   └── OperationsLayout.tsx      # 8-category AI Operations shell + mode badge ("Founder Console v1.3") + Kill-Switch modals
├── features/
│   ├── auth/LoginScreen.tsx
│   ├── home/HomePage.tsx
│   ├── conversations/            # Decomposed 3-pane AI Conversation Workspace (replaces 6,814-line FounderWorkspace.tsx)
│   ├── tasks/                    # MyTasksPage.tsx + TaskDetailPage.tsx
│   ├── approvals/ApprovalsPage.tsx
│   ├── deliverables/DeliverablesPage.tsx
│   ├── settings/SettingsPage.tsx
│   └── ops/                      # 8 category pages + scoped data hooks (statically imported for single-bundle compat)
└── components/
    ├── MarkdownView.tsx          # XSS-safe Markdown renderer (+ code copy button; external images remain safe links)
    └── *Tab.tsx                  # Migrated Ops tabs styled with unified Design System tokens
```

---

## 6. Backwards-Compatibility & Build Acceptance Contract (`INV-8`)

To keep all existing M1–M7 server/CLI integration tests and pure unit tests 100% green without weakening any assertions:
1. **`apps/console/index.html`**: Preserve `<div id="root"></div>` and `<title>OPC OS — Founder Console v1.3</title>`.
2. **Emitted JS Version Marker**: Render `'Founder Console v1.3'` in the AI Operations mode badge/header (and ensure `'Founder Console v1.2'` never appears anywhere in emitted JS).
3. **Preserved Module Labels & Endpoint Strings**: Retain exact sub-module labels (`'Control Overview'`, `'Organization & Services'`, `'Routes & Handoffs'`, `'HR & Lifecycle'`, `'Memory & RAG'`, `'Capabilities & Skills'`, `'Evolution & A/B/C Lab'`, `'Business & Revenue'`, `'Proactive & Attention'`, `'Replay & DR Reliability'`, `'Maturity & Continuity'`, `'Resource Optimization'`, `'Self-R&D & Canary'`) and all exact API paths (`/api/optimize/weight-policies`, `/api/compute/pools`, `/api/distill/datasets`, `/api/self-rd/diagnose`, `/api/self-rd/rollouts`, `/api/self-rd/rollbacks`) in the emitted bundle.
4. **Single-Asset Vite Bundle**: Data fetching is lazy at runtime per active route/category, while all Ops modules remain **statically imported** (no route-level dynamic `import()` / `manualChunks` splitting) so `vite build` emits a single primary `.js` asset checked by `m1`–`m7-server-and-cli.test.ts`.
5. **Preserved Import Paths**: Keep `apps/console/src/form-utils.ts` and `apps/console/src/api.ts` (including `formatMicroUsdString` and all existing exports) intact.

---

## 7. Observable Phase 6 Browser & Quality Acceptance Scenarios

1. **Routing, Deep Links & History**: Navigate Home → My Tasks → `#/tasks/:taskId` → Browser Back/Forward returns cleanly; reload `#/tasks/:taskId` (including a task outside the 100-task overview window) loads directly via `GET /api/tasks/:id` + deliverables.
2. **Exact Request Budgets (Separated by Phase)**:
   - Initial connect on `#/home`: **3** core requests (`session`, `overview`, `approvals/pending`).
   - Steady-state `#/home` polling tick: **2** requests (`overview`, `approvals/pending`), zero Ops endpoint traffic.
   - Navigating to `#/settings` adds `GET /api/attention/inbox`; navigating to `#/ops/models` fetches only Models & Routing endpoints; navigating to `#/ops/execution` fetches `GET /api/events/stream?once=1&afterSeq=<cursor>&limit=50` plus Execution endpoints.
3. **Approval Eligibility, Safety & Invalidation**: In `#/approvals` and `#/ops/governance`: `incomplete` previews disable Approve; `service` credentials disable console Approve; `reviewable` human previews require expansion bound to `(approvalId, reviewRef, expiresAt)` and reset on refresh if `reviewRef` changes or expires; `guardState === 'stopped' | 'loading' | 'error'` or `guardStale === true` disables Approve.
4. **Verification `expectedResultId` & Conflict Recovery**: Submitting `PASS` / `RETRY` / `FAIL` sends `expectedResultId` from displayed deliverables; `409 CONFLICT_CAS` refreshes deliverable, clears pending verdict state, and requires fresh human confirmation.
5. **Chat Retry Transaction Safety**: Simulated failed send keeps immutable `PendingChatSend` (frozen `threadId`, `requestId`, full body including focus/clarification fields); retry reconciles `GET /api/founder-desk/threads/:threadId/messages` by `(requestId, role, turnState)` before deciding between already-completed reconciliation, `IN_PROGRESS` wait, or exact same-`requestId` replay.
6. **Session Switch, Revocation Eviction & Media-Ticket `401` Isolation**: Token switch wipes cache (`sessionGen` bump); live `403`/`404` on deliverables evicts the cached entry and increments `keyGen` blocking late in-flight repopulation; expired media content ticket `401` renews ticket locally without signing out the Bearer session.
7. **Responsive Layout, Theme & Keyboard Focus Accessibility**:
   - Desktop (`1440×900`), tablet (`768×1024`), and mobile (`390×844`) in BOTH Light (default) and Dark themes across all 5 User Workspace pages + AI Operations: `document.documentElement.scrollWidth <= document.documentElement.clientWidth` (zero horizontal overflow), primary Home composer visible above the fold at `1440×900`.
   - Keyboard accessibility: `Tab`/`Shift+Tab` navigates sidebar and interactive controls with visible focus rings; `ArrowLeft`/`ArrowRight` switches `Tabs`; `Escape` closes `Dialog`, `Drawer`, `ConfirmDialog`, and `Dropdown` and **restores focus to the exact trigger element that opened it**.
8. **End-to-End 5-Task Usability Walkthrough**: Verify live against `http://127.0.0.1:3001/` — (1) create AI delegation from Home, (2) inspect real Agent execution progress, (3) answer clarification or inspect active stage, (4) inspect/handle approval & verification, (5) find and preview deliverable in Deliverables Center.
