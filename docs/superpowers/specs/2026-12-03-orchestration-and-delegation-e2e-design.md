# OPC OS End-to-End User Interaction & Agent Orchestration Design

**Date:** 2026-12-03  
**Branch:** `feat/magpie-codex-models`  
**Goal:** Close all remaining gaps across the default user execution chain so the full lifecycle — **User goal → Necessary clarification → Executable validated plan → Real HR/capability/memory/RAG/strategy-backed execution → Clarification wait/resume & mid-flight replanning → Rich sourced deliverables, automated checks & safe business approvals → Feedback-driven continuation** — runs end-to-end on real OPC OS kernel, org, HR, memory, RAG, artifact, outbox, and SSE primitives.

---

## 1. Current Default Execution Chain Audit (Baseline on `feat/magpie-codex-models` @ `70fb634`)

| # | Audit Item | Status | Evidence (Service Exists vs. Default Path Wired) |
|---|---|---|---|
| 1 | Ordinary entry maps goal to a single manual-tier step | **Partially Fixed** | `FounderWorkspace.tsx` hides `stepKey`/`T0-T5` behind conversational proposals, **but** `founder-desk-routes.ts` only emits `T1/T2/T3` (never validated `T0` steps or `opc.plan_version`), and `App.tsx:535-536, 1718-1728` Ops quick-create still defaults to `step-1` + `T0` with no tool args. |
| 2 | Default T0 steps lack `capabilityRef` or valid tool args | **Open** | `AgentHarness` (`packages/runtime/src/harness.ts:693-719`) requires `capabilityRef` or `stepInput.toolName` + valid args for `T0`, but neither `createTask` (`tasks.ts`), `POST /api/tasks` (`routes.ts:823-881`), nor `App.tsx` enforces/populates valid T0 tool bindings at creation. |
| 3 | Default executor picked strictly by `created_at ASC` | **Open** | `apps/server/src/background-runtime.ts:1981-2027` falls back silently to `ORDER BY p.created_at ASC LIMIT 1` even when `assigned_principal_id` is unavailable; never inspects HR manifests (`opc.agent_manifest_version`), `role_ref`, or required capabilities. |
| 4 | HR roles, Memory, Execution RAG & Strategy Selection unwired | **Services Exist, Unwired** | `hr-compiler.ts`, `lca-router.ts` (`proposePlan`/`validatePlan`/`activatePlanRevision`), `memory-rag.ts` (`queryHybridRag`/`queryBiTemporalMemory`), `execution-rag-and-experiments.ts` (`retrieveExecutionExperiences`/`recordExecutionExperience`), `capability-registry.ts`, and `routing-calibration.ts` (`selectOptimalCognitiveStrategy`) all exist in `@opc/org` / `@opc/evolution`, **but 0 of them are imported/called in `background-runtime.ts`, `founder-desk-routes.ts`, or `founder-threads-routes.ts`**. |
| 5 | Missing Agent→User clarification wait/resume & mid-flight replanning | **Open** | `ModelDecisionSchema` (`harness.ts:319-347`) lacks `ask_user`; `registerWait` (`waits.ts:300-487`) already releases lease on `WAITING` and wakes via outbox, but isn't wired to clarification requests. `activatePlanRevision` (`lca-router.ts:3121-3382`) updates `opc.plan_version` metadata without materializing `opc.step` rows or revoking stale approvals; no `replanTask`, `pauseTask`, `resumeTask`, or `cancelTaskSafe` exists. |
| 6 | Ordinary UI missing rich evidence/checks/cost/planVersion/controls/approval preview | **Partially Fixed** | Persistent per-task threads, media upload/playback, Markdown rendering, and interactive review exist (`0009`), **but** UI lacks task pause/resume/cancel, clarification answer cards, mid-flight plan revision diff cards, deliverable sources/acceptance checks/limitations/cost/`planVersion`/expandable diagnostics, and rich business previews on approvals. |

---

## 2. Additive Database Migration (`migrations/0010_orchestration_clarification_replan.sql`)

100% idempotent DDL, zero RLS, untouched `migrations/0000..0009` and `packages/domain/src/commands.ts`:

1. **`opc.clarification_request`** (tenant-scoped, composite FKs):
   - `(company_id, id PRIMARY KEY, thread_id NULL, task_id NOT NULL, step_id NOT NULL, run_id NOT NULL, plan_version integer NOT NULL, question text NOT NULL, rationale text NOT NULL, options_json jsonb NOT NULL DEFAULT '[]', required_materials_json jsonb NOT NULL DEFAULT '[]', resume_hint text NOT NULL, correlation_key text NOT NULL, status text CHECK (IN ('OPEN','ANSWERED','CANCELLED','EXPIRED')), answer_text text NULL, answer_attachment_ids uuid[] NOT NULL DEFAULT '{}', answered_by_principal_id uuid NULL, answered_at timestamptz NULL, idempotency_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp())`
   - `UNIQUE (company_id, id)`, `UNIQUE (company_id, idempotency_key)`, partial unique index `UNIQUE (company_id, step_id) WHERE status = 'OPEN'`.
2. **`opc.step_execution_diagnostic`** (persisted runtime facts per step/run — never LLM-fabricated progress):
   - `(company_id, id PRIMARY KEY, task_id NOT NULL, step_id NOT NULL, run_id NULL, plan_version integer NOT NULL DEFAULT 1, executor_principal_id NULL, executor_role_ref NULL, executor_manifest_version_id NULL, selection_reason text NOT NULL, blocked_code text NULL, blocked_next_action text NULL, strategy_json jsonb NOT NULL DEFAULT '{}', sources_json jsonb NOT NULL DEFAULT '[]', acceptance_checks_json jsonb NOT NULL DEFAULT '[]', limitations_json jsonb NOT NULL DEFAULT '[]', created_at, updated_at)`
   - Indexes on `(company_id, task_id, step_id, created_at DESC)` and `(company_id, step_id, run_id)`.
3. **Additive Columns on `opc.task` & `opc.step`**:
   - `opc.task`: `paused boolean NOT NULL DEFAULT false`, `paused_reason text NULL`, `paused_at timestamptz NULL`, `blocked_reason text NULL`.
   - `opc.step`: `plan_version integer NOT NULL DEFAULT 1 CHECK (plan_version >= 1)`, `required_capabilities_json jsonb NOT NULL DEFAULT '[]'::jsonb`, `required_role_ref text NULL`, `fallback_policy text NOT NULL DEFAULT 'BLOCK' CHECK (fallback_policy IN ('BLOCK', 'REASSIGN_QUALIFIED'))`, `acceptance_criteria_json jsonb NOT NULL DEFAULT '[]'::jsonb`, `blocked_reason text NULL`.
4. **Widen `opc.conversation_message.mode` CHECK constraint** (idempotently) to allow `'clarify' | 'proposal' | 'status_answer' | 'qa' | 'plan_revision' | 'clarification_answered' | 'approval_guidance' | 'task_control'`.

---

## 3. Kernel & Runtime Services

### 3.1 Built-in Deterministic T0 Tools (`packages/gateway/src/mcp/managed-mcp-gateway.ts`)
- Add deterministic read-only T0 tool `text.analyze_sources` (`riskTier: 'T0'`, `sideEffect: 'read'`, `idempotent: true`):
  - Strict Zod input: `{ sources: Array<{ id: string; title: string; text: string }>, dimensions: string[], maxExcerptChars?: number }`.
  - Produces structured per-source metrics, dimension-matched line-numbered evidence citations (`[来源: <title> #L<n>]`), and a Markdown evidence comparison table — enabling genuine, deterministic T0 execution with complete schema-validated arguments!
- Also enforce in `createTask` (`packages/kernel/src/services/tasks.ts`): every `executionTier === 'T0'` step MUST declare a non-empty `capabilityRef` (or `input.toolName`) AND object `input.arguments` (when `input.arguments` is provided, must be a plain record; missing both `capabilityRef` and `input.toolName` fails closed at creation with `VALIDATION_ERROR`!).

### 3.2 Kernel Services (`packages/kernel/src/services/tasks.ts`)
Reuse existing `CoreCommandName` (`RouteOrgRequest`, `TransitionTask`, `SubmitStepOutcome`) — zero changes to `packages/domain/src/commands.ts`:
1. **`replanTask(bus, input)`** (`RouteOrgRequest` with CAS on `expectedVersion` + `expectedPlanVersion`, idempotent via `CommandBus`):
   - Rejects terminal tasks (`COMPLETED`, `FAILED`, `CANCELLED`) with `INVALID_STATE_TRANSITION` (for `COMPLETED` tasks, Coordinator spins up a linked follow-up Task that inherits uploaded materials & verified deliverables without mutating sealed audit truth!).
   - Locks `opc.task` `FOR UPDATE`, validates all `T0` added/updated steps have valid `capabilityRef`/`toolName` + args, and validates final non-cancelled step DAG is acyclic.
   - Preserves `reuseStepKeys` (`SUCCEEDED` steps stay untouched!).
   - Cancels `cancelStepKeys`: `READY|WAITING|READY_TO_RESUME|RETRY_READY -> CANCELLED`; `LEASED|RUNNING|VERIFYING -> CANCELLING -> CANCELLED` while **immediately deactivating/fencing active `opc.lease` rows**, incrementing `step.epoch`, and setting `PENDING` `opc.wait_registration` rows to `'CANCELLED'` and `OPEN` `opc.clarification_request` rows to `'CANCELLED'`.
   - Updates unstarted `READY|RETRY_READY` steps (`updateSteps`) and inserts new `addSteps` stamped with `plan_version = newPlanVersion`, `required_capabilities_json`, `required_role_ref`, `fallback_policy`, `acceptance_criteria_json`, and `opc.step_dependency` links (including depending on reused `SUCCEEDED` steps!).
   - **Approval Invalidation (Section 6)**: For any cancelled, updated, or explicitly targeted step (or when `invalidateAllPendingApprovals: true`), revokes all `PENDING`/`ACTIVE` `opc.approval` rows (`status = 'REVOKED', revoked_at = clock_timestamp()`) and cancels non-dispatched `PREPARED`/`AUTHORIZED` `opc.action_intent` rows (`status = 'CANCELLED'`) so old approvals can NEVER be applied to new parameters!
   - Increments `opc.task.plan_version` and `opc.task.version`, updates `goal`/`acceptance_criteria` if revised, transitions `VERIFYING|BLOCKED -> ACTIVE` when runnable steps exist, inserts a synchronized `opc.plan_version` snapshot (superseding prior `ACTIVE` row, respecting `validator_principal_id <> proposer_principal_id` SoD when a distinct proposer principal is supplied), and emits outbox event `task.replanned`.
2. **`pauseTask` / `resumeTask` / `cancelTaskSafe`**:
   - `pauseTask` / `resumeTask` toggle `opc.task.paused` with CAS on `expectedVersion` and emit `task.paused` / `task.resumed`.
   - `cancelTaskSafe` transitions task to `CANCELLING`/`CANCELLED`, cancels non-terminal steps & active leases/waits/clarifications & non-dispatched approvals, and returns an exact factual inventory `{ cancelledStepKeys, alreadyCompletedStepKeys, committedExternalActions }` (never falsely claiming external effects were undone!).
3. **`createClarificationRequest` & `answerClarificationRequest`**:
   - `createClarificationRequest` (fenced by active `(stepId, runId, leaseId, fencingEpoch)`): inserts `opc.clarification_request` (`status = 'OPEN'`, deterministic `correlation_key`), emits `clarification.requested`.
   - `answerClarificationRequest` (human-only, idempotent): locks open clarification, validates tenant/human access, updates `status = 'ANSWERED'`, links `answerAttachmentIds` to `task_id`, emits outbox event `clarification.answered` with `correlation_key` (which existing `wakeDueWaits` matches to wake `opc.wait_registration` and transition the parked step `WAITING -> READY_TO_RESUME`!). Never approves any `opc.approval`!

### 3.3 `AgentHarness` Clarification Protocol (`packages/runtime/src/harness.ts`)
- Extend `ModelDecisionSchema` with 4th variant:
  `{ type: 'ask_user', question, rationale, options?, requiredMaterials?, resumeHint? }`.
- Add optional `requestClarification` on `RuntimeKernelPort`.
- On `decision.type === 'ask_user'`: run loop detector, save checkpoint, call `kernel.requestClarification`, then call `kernel.registerWait({ waitKind: 'EVENT', matchEventType: 'clarification.answered', matchCorrelationKey })` — **immediately releasing the lease** and returning `{ status: 'WAITING_CLARIFICATION', clarificationId, waitId, ... }` without polling or re-calling the model until the user replies!

---

## 4. Background Worker: Real Executor Selection, HR Roles, Memory/RAG, Strategy & Auto-Verification (`apps/server/src/background-runtime.ts`)

1. **Task-Scoped `materials.list_and_read` Tool**:
   - Exposes uploaded text/document `opc.media_attachment` files (`.txt`, `.md`, `.csv`, `.json`, up to bounded 64 KiB total) to both `T0` and `T1–T5` steps with line numbers and exact filenames, so comparison reports cite real uploaded text materials!
2. **Decision 1 — Qualified Executor Selection (`#selectQualifiedExecutor`)**:
   - Evaluates eligible principals (`active = true`, `claims_blocked = false`, `step.claim` grant, `agent_lifecycle = 'ACTIVE'` for agents) joined with active `opc.agent_instance_binding` -> `opc.agent_manifest_version` (`state IN ('ACTIVE','TRIAL')`) -> `opc.agent_blueprint_version` (`role_ref`, `mission_ref`, `spec_json`, `home_org_id`) and active lease count (load).
   - **Explicit `assigned_principal_id` unavailable**: honors `step.fallback_policy`:
     - `'BLOCK'` (default): refuses silent fallback, records `blocked_code = 'ASSIGNED_EXECUTOR_UNAVAILABLE'` + clear Chinese `blocked_next_action` in `opc.step_execution_diagnostic` and `opc.step.blocked_reason`.
     - `'REASSIGN_QUALIFIED'`: picks best qualified alternative and records explicit substitution reason.
   - **Capability & role matching**: matches `required_role_ref`, `required_capabilities_json`, `step.capability_ref` against manifest `role_ref` / `allowed_operations_json` / `pinned_dependencies_json` / active grants, preferring matching HR-compiled agents + org alignment + lower active lease count. If required role/capability has NO qualified principal, blocks cleanly with `NO_QUALIFIED_EXECUTOR` + user-visible explanation!
   - Injects `[EXECUTOR_ROLE_AND_BOUNDARIES]` into context with explicit disclaimer that role text confers ZERO kernel permissions.
3. **Decision 2 — Authorized Memory, Execution RAG & Cognitive Strategy**:
   - **Enterprise Memory**: calls `queryBiTemporalMemory` (or `queryHybridRag` when `embeddingProvider` is configured) with strict permission intersection of BOTH `task.created_by_principal_id` AND `workerPrincipalId` via existing `buildMemoryAclSql`! Injects bounded top 5 promoted non-revoked memories with `sourceRef`, `version`, `validFrom`, `recordedAt` into `[AUTHORIZED_COMPANY_MEMORY]` and records them in `sources_json`. Unauthorized memories are strictly invisible.
   - **Execution RAG**: when `embeddingProvider` is configured, calls `retrieveExecutionExperiences` (respecting ACL + live capability status) and records `SUCCESS`/`FAILURE` experience post-step via `recordExecutionExperience`; when `embeddingProvider` is NOT configured, honestly records `{ status: 'UNAVAILABLE', reason: 'embedding_provider_not_configured' }` in `strategy_json` (never pretending it ran).
   - **Cognitive Strategy**: when active `opc.cognitive_strategy_profile` records exist, invokes `selectOptimalCognitiveStrategy`; otherwise honestly records static profile-router fallback in `strategy_json` and routes via `selectStaticExecutionProfile` over real available models.
   - **Clarification Resume**: on `READY_TO_RESUME` after `clarification.answered`, queries answered `opc.clarification_request` rows for the step and injects `[USER_CLARIFICATION_ANSWERS]` (including newly attached files) into context!
4. **Automated Acceptance Checks & Deterministic T0 Auto-Verification**:
   - On step completion, deterministically evaluates each acceptance criterion (non-empty output, source citations present when requested, requested comparison dimensions covered, expected files produced) and persists `acceptance_checks_json`, `sources_json`, `limitations_json` in `opc.step_execution_diagnostic`.
   - For `T0` deterministic tool steps (e.g. `text.analyze_sources` / `materials.list_and_read`) whose execution exited cleanly with non-empty output: automatically verifies `PASS` via a **distinct reconciler/verifier principal** (`verifierPrincipalId !== workerPrincipalId`, preserving strict kernel SoD!) so Step 2 starts immediately without forcing the user to manually push intermediate T0 state transitions! Subjective final deliverables stay in `PENDING_REVIEW` (`待你验收`) with automated checkmarks shown clearly.
   - Skips paused tasks (`t.paused = true`) cleanly and persists explicit blocked diagnostics (`BUDGET_INSUFFICIENT`, `MODEL_UNAVAILABLE`, `MISSING_CAPABILITY`, `TASK_PAUSED`) whenever a step cannot proceed.

---

## 5. Persistent Coordinator Layer & Rich User Interface

### 5.1 Coordinator Routes (`apps/server/src/founder-desk-routes.ts` & `founder-threads-routes.ts`)
- Upgrade `POST /api/founder-desk/chat` intent classification to cover all 7 intents (`qa`, `status_answer`, `proposal`, `clarify`, `clarification_answered`, `plan_revision`, `approval_guidance`, `task_control`):
  - `qa` and `status_answer` NEVER create tasks.
  - Injects **real live catalog** (registered MCP tools including `text.analyze_sources` & `materials.list_and_read`, active HR agents, budget status) so generated plans ONLY reference real capabilities — returning explicit blocking reason + alternatives when a requested capability is missing!
  - Allows 1-step plans for simple tasks; supports validated `T0` deterministic steps (auto-populated with valid `capabilityRef` + schema-checked `input`!) chained into `T1–T3` synthesis steps when beneficial (such as the flagship sourced comparison report scenario!).
  - When user sends feedback/new dimension inside a task thread (`VERIFYING`/`ACTIVE` or `COMPLETED`):
    - If non-terminal (`VERIFYING`/`ACTIVE`/`BLOCKED`): returns `mode: 'plan_revision'` with structured `planRevision` (`reuseStepKeys`, `addSteps`, `cancelStepKeys`, `impactSummary`, `willInvalidateApprovals`)!
    - If `COMPLETED`: returns `mode: 'proposal'` pre-linked to `parentTaskId` carrying existing uploaded materials + prior report deliverable so user can continue seamlessly!
  - When an `OPEN` `opc.clarification_request` exists on the task thread and the user answers it in chat: automatically answers & wakes the parked step (never touching approvals!).
  - When user says vague `"可以"` with pending approvals: NEVER auto-approves; replies with `approval_guidance` pointing to the specific version-bound approval card(s)!
- New Founder Desk API endpoints:
  - `POST /api/founder-desk/tasks/:id/replan`: validates & calls `replanTask`, syncs plan version & task thread notice, returns updated plan summary & invalidated approvals.
  - `POST /api/founder-desk/tasks/:id/pause`, `POST /api/founder-desk/tasks/:id/resume`, `POST /api/founder-desk/tasks/:id/cancel`: human-only CAS task controls with factual completion/external-effect summaries.
  - `POST /api/founder-desk/clarifications/:id/answer`: answers open clarification (with optional attachments) and wakes the parked step.
  - Enhanced `GET /api/tasks/:id/deliverables?audience=user`: adds `planVersion`, `paused`, `pausedReason`, `blockedReason`, `openClarifications`, `actualCostUsdFormatted`, `statusNarrative` (`completedSummary`, `blockedSummary`, `nextSummary`), and per-step `planVersion`, `sources`, `acceptanceChecks`, `limitations`, `actualCostUsdFormatted`, `blockedCode`, `blockedNextAction`, plus an optional `diagnostics` summary (`executorRole`, `selectionReason`, `strategyStatus`, `stepId`, `epoch`, `artifactId`) rendered strictly inside a collapsed `<details>` drawer!
  - Enhanced `GET /api/approvals` business payload preview (`businessPreview`: structured fields by action kind — `fileDiff`, `recipient`/`subject`/`body`, `publishTarget`/`content`, `target`/`amount` — computed strictly from the exact `params_json` hashed into `paramsHash` + `reviewRef`!).

### 5.2 Console UI (`apps/console/src/components/FounderWorkspace.tsx`, `App.tsx`, `api.ts`, `styles.css`)
- **Daily Delegation Workspace (`FounderWorkspace.tsx`)**:
  - Live 3-line task status bar (**已完成 · 当前卡点 · 下一步**), task control buttons (**暂停 / 继续 / 取消**), `方案 vN` badge.
  - Dedicated **Clarification Request Card** (question, rationale, option chips, attachment picker, answer input -> resumes parked step!).
  - Interactive **Plan Revision Card** (`plan_revision` diff preview: reused steps, new/updated/cancelled steps, cost/scope/approval impact -> one-click apply!).
  - Enriched **Deliverable Card**: rendered Markdown + media/file previews + **来源与证据** + **验收标准核验清单** (auto-verified vs user-review) + **已知限制** + **实际费用** + **计划版本** + collapsed **技术诊断详情** drawer!
  - Rich **Approval Preview Card**: business preview by action type (diff / email / publish / payment) strictly tied to single action `reviewRef`!
- **Ops Quick-Create T0 Fix (`App.tsx`)**:
  - When `Ops Overview` creates a `T0` step, require selecting a real registered tool (`capabilityRef`, e.g. `text.dedupe_lines` / `text.analyze_sources`) and valid JSON tool arguments instead of submitting an empty invalid T0 step!

---

## 6. Verification Plan (Flagship Scenario + 9 E2E Acceptance Checks)

1. **Deterministic Fixture E2E Suite (`tests/integration/orchestration-e2e.test.ts`)** covering ALL 9 acceptance scenarios from Section 10:
   - Flagship scenario: upload 2+ text material files -> natural-language goal (*"对比这几份材料，生成带来源的对比报告"*, no tier/Step Key/principalId) -> real validated T0 (`text.analyze_sources`) + T2 synthesis -> auto-verified T0 -> sourced comparison report with automated acceptance checks, citations, cost & `planVersion = 1` -> user appends new comparison dimension -> `replanTask` (`plan_version = 2`, reusing Step 1!) -> updated report delivered!
   - Default `T0` validation (invalid T0 without capability/args rejected; valid T0 executes end-to-end).
   - Agent `ask_user` clarification parks without holding lease (`opc.lease.active = false`), survives reload/restart, user answers -> original step wakes & completes (no duplicate task!).
   - Authorized vs unauthorized Enterprise Memory retrieval (user A's private memory excluded from user B / cross-tenant; authorized shared/org memory retrieved with source/version/timestamp).
   - Restart / page reload / duplicate message idempotency without duplicating external actions.
   - Mid-flight requirement revision invalidates old `PENDING`/`ACTIVE` approval so stale approval cannot execute on new parameters.
   - Explicit blocked states for missing capability, unavailable assigned executor (`BLOCK` policy), and insufficient budget — with clear user-visible reason & next action.
   - General Q&A (`qa`) and progress query (`status_answer`) create ZERO tasks.
2. **Real Provider Verification**:
   - Run the flagship scenario live against local **Magpie (`codex/gpt-6.2-sol` / `codex/gpt-6-luna`)** + live `opc_dev` PostgreSQL + live `http://127.0.0.1:3001/` via `browser` subagent, verifying every UI element and capturing screenshot evidence!
