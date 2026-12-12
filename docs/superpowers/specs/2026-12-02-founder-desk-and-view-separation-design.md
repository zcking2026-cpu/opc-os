# OPC OS Founder Desk & User/AI View Separation Design (v2 — Aligned)

Date: 2026-12-02  
Branch: `feat/magpie-codex-models`  
Selected Architecture: Option 1 — Stateless Authorized Chat API + Principal-Scoped Browser Session History (Zero DB Migration), validated by blind cross-model selection (`aud_ad0b6328f18d4728`, `gpt-sol62`) and triage-aligned across `F-001`–`F-014` (`aud_02602ec124e68f2f`).

## 1. Intent & Product Motivation

The Founder Console v1.3 exposes 13 low-level governance and operations tabs (quotas, exact micro-USD ledgers, 10 Codex models, artifacts, epochs, retries, RAG, SLO windows, canary rollouts). A Founder assigning business work should NOT have to fill technical step forms or see AI internals (which model ran, where artifacts are stored, token counts, retries/epochs, or internal memory/RAG state).

We introduce two cleanly separated workspaces inside the same authenticated SPA (`apps/console`), switchable via a top-level mode toggle:

1. **User View (`用户工作台`, default on connect)** — pure business-outcome interface:
   - **Founder Conversational Desk** (left): describe a need in plain language -> AI extracts structured requirement, goal, acceptance criteria, and execution plan -> asks focused clarifying questions when ambiguous -> presents an editable plain-language **Task Proposal Card** (`需求确认卡`) -> explicit Founder click dispatches the task through audited OPC OS commands (`CreateTask` + `TransitionTask(READY)`). The same chat box answers natural-language progress, verified deliverable, and pending-decision questions in plain business language.
   - **My Tasks & Deliverables** (right): shows only plain-language task status (`草稿` / `已派发，等待 AI 接单` / `处理中` / `待你验收` / `已完成` / `已终止`), readable deliverable previews, and simple Founder decisions (`确认验收通过` / `退回重做` / `标记失败` / `确认结案` / `终止任务`, plus a clean `待你拍板` card only when high-risk human approvals exist).
   - **Strict Information Hiding in User View**: NEVER displays model names/catalogs, token counts, micro-USD unit rates, `T0`–`T5` tier codes, step keys, fencing epochs, retry counters, artifact storage paths/SHA-256 hashes, raw action `params`/`paramsHash`, raw server error codes/details, or the 13 internal governance/AI tabs.
2. **AI Ops View (`AI 运维控制台`, opt-in toggle)** — full 13-tab governance/engineering console preserved intact, plus a technical **"查看产出 / 耗费"** panel on `Tasks & Steps` (`audience=ops`) displaying model used, tokens, exact micro-USD cost, artifact hash, and full deliverable text.

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Multi-turn requirement intake, clarifying follow-up questions, and an editable plain-language proposal card before explicit dispatch.
- Replay-safe, recoverable two-command task confirmation (`CreateTask` -> `TransitionTask(READY)`) with persisted confirmation snapshot and targeted task lookup (`GET /api/tasks/:id`).
- Live, server-grounded Q&A over authorized company tasks, independently verified (`PASS`) deliverables, and pending approvals.
- Per-step verification for multi-step dependent tasks (even while task status is `ACTIVE`), retryable rework (`RETRY`), explicit terminal failure disposition, and result-identity binding (`expectedResultId`) against stale reviews.
- Clear default User View (business-only DTOs & redacted errors) vs. opt-in AI Ops View (full 13 tabs + full technical telemetry).
- Zero database schema migrations (`migrations/0000`–`0008` untouched; `packages/domain/src/commands.ts` untouched).

### Non-Goals
- Multi-device PostgreSQL chat history persistence (Option 2 — deferred).
- Direct mutation of governance/lifecycle controls from unconfirmed chat turns (Option B — excluded by user choosing Option A).

### Anti-Goals
- Never hold a PostgreSQL tenant guard lock (`CommandBus` transaction) while awaiting upstream LLM HTTP I/O.
- Never invoke an upstream billable LLM without an active credential-bound provider account, funded unfrozen reservation, verified settler, distinct SoD `(ticketActor, reconciler)` pair, and fresh committed `markTicketHandoff`.
- Never expose non-human principals (`agent` / `service`) or view-only humans without `task.create` to Founder Desk chat.
- Never leak prior principal history or stale async responses across token switches, disconnects, or 401 transitions.

## 3. Approaches Considered
1. **Option 1 (Selected — Unanimous Host + CrossVerify `gpt-sol62`)**: Stateless authorized chat API (`POST /api/founder-desk/chat`), targeted task lookup (`GET /api/tasks/:id`), audience-scoped deliverables API (`GET /api/tasks/:id/deliverables?audience=user|ops`), session identity endpoint (`GET /api/session`), and principal+connection-generation-scoped browser session history. Zero DB migrations.
2. **Option 2 (Deferred)**: Additive `migrations/0009` with `opc.founder_chat_session` and `opc.founder_chat_message`. Higher write/backup/ownership surface than needed.
3. **Option 3 (Rejected)**: Reusing `AgentHarness` task loop for chat. Dealbreaker: requires creating and dispatching a runnable OPC task before Founder confirmation.

## 4. Detailed Backend Contracts

### 4.1 Session Identity Endpoint: `GET /api/session` (`F-001`, `F-014`)
- Authenticated via `authenticateBearerRequest(pool, request)` (resolves trusted `auth.companyId`, `auth.principalId`, `auth.kind` from `opc.api_token`; ignores forged headers).
- Executes `QueryAuthorizedView` (`payload: { view: 'SessionIdentity' }`):
  - Queries `opc.principal` (`name`, `kind`, `active`) for `(tx.companyId, auth.principalId)` and checks whether caller holds active, non-revoked, unexpired grants for BOTH `view.query` and `task.create` (`canUseFounderDesk: auth.kind === 'human' && hasViewQuery && hasTaskCreate`).
  - Returns `{ companyId, principalId, principalName, kind, canUseFounderDesk }`.

### 4.2 Targeted Task Lookup Endpoint: `GET /api/tasks/:id` (`F-007`)
- Authenticated via `authenticateBearerRequest(pool, request)` + `QueryAuthorizedView` (`payload: { view: 'TaskDetail', taskId }`).
- Returns exact authoritative `TaskDetailView` (including `version`, `status`, `acceptanceCriteria`, and every step's `status`, `retryCount`, `maxRetries`, `dependsOnStepKeys`) strictly scoped to `tx.companyId`, or opaque `404 NOT_FOUND_OR_FORBIDDEN` if missing or cross-tenant.
- Used by confirmation saga recovery so recovery NEVER depends on `/api/overview`'s 100-task cap.

### 4.3 Audience-Scoped Deliverables Endpoint: `GET /api/tasks/:id/deliverables` (`F-009`, `F-011`, `F-012`)
- Query param: `audience=user|ops` (defaults to `ops`; validated by Zod).
- Authenticated via `authenticateBearerRequest(pool, request)` + `QueryAuthorizedView` (`payload: { view: 'TaskDeliverables', taskId, audience }`):
  1. Verifies task exists for `(tx.companyId, taskId)`; returns opaque `404 NOT_FOUND_OR_FORBIDDEN` otherwise.
  2. Queries `opc.step` ordered deterministically, latest `opc.step_result` per step (`id`, `step_id`, `run_id`, `producer_principal_id`, `verifier_principal_id`, `verdict`, `output_json`, `artifact_id`, `submitted_at`, `verified_at`, `verification_notes`), and `opc.artifact_version` joined strictly on `(av.company_id = sr.company_id AND av.task_id = sr.task_id AND av.step_id = sr.step_id AND av.id = sr.artifact_id)`.
  3. **Trusted Tenant-Bound Write Provenance (`F-011`)**: joins `opc.command_log` on `(cl.company_id = av.company_id AND cl.command_type = 'RegisterArtifact' AND cl.target_id = av.id::text AND cl.status = 'COMMITTED')` (or verifies `av.producer_principal_id = sr.producer_principal_id` AND canonical `av.storage_ref === 'blobs/' + av.content_hash.slice(0, 2) + '/' + av.content_hash` AND committed tenant `RegisterArtifact` audit/command provenance!). Any row lacking canonical blob path or committed tenant write provenance is NEVER dereferenced — instead marked `deliverableUnavailableReason: 'unverified_provenance'`.
  4. When `audience === 'ops'`, also queries `opc.usage_entry` aggregated by `(step_id, model_name)` (`SUM(input_tokens)`, `SUM(output_tokens)`, `SUM(amount)`) strictly for `(tx.companyId, taskId)`.
- **After the SQL transaction closes**: for each step result whose artifact passed provenance checks and `artifactStore` is present, calls `artifactStore.readVerified(av.storage_ref, av.content_hash)` (never accepting caller-supplied paths/hashes), decodes UTF-8 bounded to `32 KiB` (`truncated: boolean`).
- **Response Shapes (`F-012`)**:
  - `audience === 'user'`: strict business-only DTO containing ONLY `{ taskId, title, goal, acceptanceCriteria, businessStatus, waitingReason?, steps: [{ stepId, title, businessStatus, reviewStatus ('NONE' | 'PENDING_REVIEW' | 'APPROVED' | 'NEEDS_REWORK' | 'FAILED'), resultId, canRetry, retriesExhausted, summary, deliverableText, deliverableTruncated, deliverableUnavailableReason, submittedAtIso }] }`. Completely omits `modelName`, `inputTokens`, `outputTokens`, `costMicroUsd`, `artifactId`, `contentHash`, `storageRef`, `stepKey`, `executionTier`, `epoch`, and `producerPrincipalId`.
  - `audience === 'ops'`: includes all business fields PLUS full technical fields (`stepKey`, `executionTier`, `status`, `retryCount`, `maxRetries`, `verdict`, `artifactId`, `contentHash`, `storageRef`, `byteLength`, `usageByModel: [{ modelName, inputTokens, outputTokens, costMicroUsd }]`, `totalCostMicroUsd`).
  - Pending (`verdict === 'PENDING'`) artifact text is returned for Founder review preview with `reviewStatus: 'PENDING_REVIEW'` (never misrepresented as verified).

### 4.4 Result-Bound Step Verification: `POST /api/steps/:id/verify` (`F-008`, `F-009`)
- Add optional `expectedResultId?: string` (UUID) to `VerifyStepInput` (`packages/kernel/src/services/tasks.ts`) and `VERIFY_STEP_BODY_SCHEMA` (`apps/server/src/routes.ts`).
- Include `expectedResultId: input.expectedResultId ?? null` in the `VerifyStep` `CommandBus` payload so it is bound into the command digest!
- Inside the locked verification transaction (`tasks.ts`):
  - If `input.expectedResultId !== undefined` and (`pendingResult === undefined` OR `pendingResult.id !== input.expectedResultId`), throw `OpcError('CONFLICT_CAS', 'Displayed step result has been superseded or is no longer pending')` (`409`).
  - Existing callers omitting `expectedResultId` preserve 100% backward compatibility.
- User View ALWAYS sends `expectedResultId` from the displayed deliverable card; on `409 CONFLICT_CAS`, refreshes `GET /api/tasks/:id/deliverables?audience=user` and displays a calm Chinese notice (`"产出已更新，请先查看最新结果再确认"`).

### 4.5 Safe High-Risk Approval Binding: `GET /api/approvals/pending` & `POST /api/approvals/:id/approve` (`F-013`)
- Extend `GET /api/approvals/pending` with additive optional fields (preserving all existing fields for AI Ops View):
  - `businessSummary`: server-generated plain-language business summary derived from `capabilityRef`, sanitized `targetRef` (stripped of raw secrets/URLs/credentials), and formatted USD ceiling (e.g., `"请求外部操作（预算上限约 $0.50）"`).
  - `reviewRef`: server-computed opaque binding token `sha256("approval-review-v1:" + companyId + ":" + approvalId + ":" + paramsHash + ":" + expiresAtIso)` bound to the exact approval, parameter hash, and expiry!
- Extend `POST /api/approvals/:id/approve` (`APPROVE_ACTION_BODY_SCHEMA`) to accept EITHER `expectedParamsHash` (existing AI Ops callers) OR `reviewRef` (User View callers): when `reviewRef` is provided, the route resolves the tenant's pending approval inside `QueryAuthorizedView` / locked lookup, verifies `reviewRef === computeReviewRef(companyId, approvalId, row.params_hash, row.expires_at)` (throwing `409 CONFLICT_CAS` on mismatch!), and forwards the verified `row.params_hash` into `approveAction(..., { expectedParamsHash: row.params_hash })`, preserving `action.approve` permission, expiry, and `not_requester` SoD checks!

### 4.6 Conversational Founder Desk Endpoint: `POST /api/founder-desk/chat` (`F-001`–`F-006`, `F-010`–`F-012`)

#### Request Validation (Zod strict)
- `requestId`: required UUID (stable caller turn identifier for idempotent per-attempt metering & replay safety, `F-006`).
- `messages`: 1–20 items of `{ role: 'user' | 'assistant', content: string }` (trimmed non-empty, <= 4,000 chars each, <= 24,000 total chars).
- `preferredIntensity?`: `'light' | 'standard' | 'deep'` (optional business hint).

#### Step 1 — Explicit Entitlement & Minimized Read-Only Context (`F-001`, `F-002`, `F-011`, `F-012`)
- Authenticate via `authenticateBearerRequest(pool, request)`.
- Enforce `auth.kind === 'human'` immediately (`403 FORBIDDEN` for `agent` / `service`).
- Execute `QueryAuthorizedView` (`payload: { view: 'FounderDeskContext', requestId }`):
  - Verify active, non-revoked, unexpired `view.query` AND `task.create` grants for `auth.principalId` inside the transaction (`403 FORBIDDEN` for view-only humans or revoked grants!).
  - Capture authoritative `guard.stopped` and `guard.stopEpoch`.
  - Load minimized business-safe snapshot:
    - Company name; active org list (`orgId`, `name`, `mandate`).
    - Up to 30 most recent tasks (`taskId`, `title`, `goal`, `acceptanceCriteria`, `status`, `updatedAtIso`, and per-step `title`, `status`, `verdict`, `retryCount`, `maxRetries`, plus latest `step_result` metadata).
    - **Verified vs Pending Deliverables (`F-011`)**: ONLY for step results with independent `verdict === 'PASS'` (`verifier_principal_id IS NOT NULL AND verifier_principal_id <> producer_principal_id`) AND verified tenant-bound `RegisterArtifact` provenance, queue artifact refs (top 5 most recent) to read up to `1,000` chars excerpt AFTER the SQL transaction closes. For `verdict === 'PENDING'` results, provide ONLY status `"待你验收"` (never expose unverified drafts as verified deliverables to the LLM!).
    - Pending approvals summary: count + server-generated `businessSummary` only (NO raw `params`, NO `paramsHash`).
    - Operational readiness summary (for explaining why `READY` tasks may be waiting): `hasFundedEnvelope`, `hasActiveBoundProvider`, `companyStopped`.
  - Also resolve billable chat admission actors/resources in the same read transaction:
    - **Credential-Bound Provider Account (`F-003`)**: resolve `opc.provider_account` strictly matching `company_id = tx.companyId AND status = 'ACTIVE'` AND `credential_ref = 'env://OPC_MODEL_API_KEY'` (or matching configured gateway `providerId` / `provider_name`). If no bound active provider account exists, mark `admissionUnavailableReason = 'provider_binding_missing'`.
    - Active unfrozen `opc.envelope` with `free >= attemptReserveMicroUsd` (and unfrozen `opc.budget_account`).
    - Active `ticketActorPrincipalId` (`kind = 'service'` holding active `org.request.route`, e.g., `t0WorkerPrincipalId`).
    - Active distinct `reconcilerPrincipalId` (`kind IN ('human', 'service')` holding active `action.reconcile` AND `id !== ticketActorPrincipalId`, e.g., `auth.principalId` if holding `action.reconcile`).
    - Active `settlerPrincipalId` (`kind IN ('human', 'service')` holding active `usage.settle`).
- **Transaction closes here** before any artifact file read or network I/O (`F-001`).

#### Step 2 — Deterministic Read-Only Fallback When Prerequisites Fail (`F-001`, `F-002`, `F-003`)
- If `modelGateway === undefined` OR `guard.stopped === true` OR ANY billable admission prerequisite is missing (`providerAccountId`, funded unfrozen `envelopeId`, distinct `(ticketActorPrincipalId, reconcilerPrincipalId)`, or `settlerPrincipalId`):
  - Do NOT perform upstream HTTP I/O!
  - Synthesize a clean, accurate, deterministic `status_answer` in plain Chinese directly from the authorized projection (listing current tasks by business status, pending approvals count, and cleanly stating in business terms why intelligent drafting is paused — e.g. `"当前公司已暂停运行"` or `"当前暂无可用对话预算/执行通道，已为你整理最新任务状态"` — plus if any `READY` tasks are waiting due to missing funding/provider, plainly explain that). Return `degraded: true`.

#### Step 3 — Per-Attempt Kernel Admission, Metering, Idempotency & Cleanup (`F-002`–`F-006`)
- Select target model from `modelGateway`: prefer `'codex/gpt-6.2-sol'` if in catalog else `modelGateway.describe().modelId`.
- Compute deterministic input digest: `inputDigest = sha256(canonicalJson({ companyId: auth.companyId, principalId: auth.principalId, requestId: body.requestId, preferredIntensity: body.preferredIntensity ?? null, messages: body.messages }))`.
- Compute bounded attempt reserve (`attemptReserveMicroUsd`) and TPM token estimate (`requestedTokens`) sized for the full assembled prompt tokens + `MAX_CHAT_OUTPUT_TOKENS` (`1500`) using exact `BigInt` pricing from the selected model catalog entry (`calculateModelCostMicroUsd(estimatedPromptTokens, 1500, pricing)` with safe minimum floor `20_000n` micro-USD for `gpt-6.2-sol`).
- Helper `executeMeteredChatAttempt(attemptIndex: 0 | 1, messages)`:
  - Stable per-attempt idempotency keys anchored to `(auth.companyId, auth.principalId, body.requestId, attemptIndex)` (NEVER varying on message edits — so replaying the same `requestId` with different payload hits `CommandBus` digest mismatch -> `409 IDEMPOTENCY_CONFLICT` cleanly!):
    - `reserveKey = "desk-res:" + auth.principalId + ":" + body.requestId + ":" + attemptIndex`
    - `slotKey = "desk-slot:" + auth.principalId + ":" + body.requestId + ":" + attemptIndex`
    - `handoffKey = "desk-handoff:" + auth.principalId + ":" + body.requestId + ":" + attemptIndex`
    - `settleKey = "desk-settle:" + auth.principalId + ":" + body.requestId + ":" + attemptIndex`
    - `billLine = "desk:" + body.requestId + ":" + attemptIndex`
  - **1. Reserve Budget (`reserveBudget`)**: passes `amountMicroUsd: attemptReserveMicroUsd`, `reason: "founder_desk_chat:" + inputDigest` (binds input digest into durable reservation command receipt!).
  - **2. Request Quota Slot (`requestGatewaySlot`)**: actor = `ticketActorPrincipalId`, `providerAccountId`, `deploymentRef: selectedModelId`, `requestedTokens`, `payload` includes `inputDigest` via `idempotencyKey`.
    - If `slot.state === 'QUEUED'`: immediately `cancelQueuedTicket` (`desk-cancel-q:...`) + `releaseReservation` (`desk-rel-q:...`) and throw internal `DeskDegradedError('quota_busy')` -> deterministic read-only fallback!
    - If `slot.state !== 'RESERVED'` (e.g. replayed already-handed-off/released ticket): do NOT send network I/O; throw `409 IDEMPOTENCY_CONFLICT`.
  - **3. Final Gate Before Network I/O (`markTicketHandoff`)**: actor = `ticketActorPrincipalId`, `expectedStopEpoch: projection.stopEpoch`.
    - If `handoff.replayed === true`: do NOT perform network I/O (`F-006`)! Throw `409 IDEMPOTENCY_CONFLICT` ("Request already dispatched").
    - If `markTicketHandoff` fails (e.g., `COMPANY_STOPPED` or `RESOURCE_BUSY` continuity block): ticket is still `RESERVED` -> cleanly run `cancelQueuedTicket` + `releaseReservation` (and if cleanup fails, record error without hiding original status) and degrade cleanly to deterministic read-only fallback!
  - **4. Upstream Streaming Call (`modelGateway.invokeStream`)**: bounded 30s AbortController timeout, `maxOutputTokens: 1500`, `responseFormat: { type: 'json_object' }`. Track `emittedChunks` and whether an explicit `usage` event was emitted by provider (`sawAuthoritativeUsage`).
  - **5. Authoritative Settlement & Ticket Reconciliation (`F-004`, `F-005`)**:
    - **Case A — Completed stream with authoritative usage (`costMicroUsd >= 0n` & `sawAuthoritativeUsage`)**:
      - If `costMicroUsd > 0n`: call `settleUsage` (`actorPrincipalId: settlerPrincipalId`, `idempotencyKey: settleKey`, `billLine`, `envelopeId`, `reservationId`, `amountMicroUsd: costMicroUsd`, `providerAccountId`, `modelName: selectedModelId`, `inputTokens`, `outputTokens`, `releaseUnusedReservation: true` — which atomically settles usage and releases confirmed unused headroom!). If `costMicroUsd === 0n` with authoritative zero usage, call `releaseReservation`.
      - Call `releaseOrObserveTicket` (`actorPrincipalId: reconcilerPrincipalId`, `outcome: 'RELEASED'`, `evidenceRef: "desk-ok:" + body.requestId + ":" + attemptIndex`).
      - If `settleUsage` fails unexpectedly after stream completed, preserve the reservation via `moveReservationToRisk` (never release!) and mark ticket `UNKNOWN` (`desk-settle-err:...`).
    - **Case B — Completed stream WITHOUT authoritative usage**:
      - Call `moveReservationToRisk` (preserving funds for reconciliation rather than releasing!) and `releaseOrObserveTicket(outcome: 'UNKNOWN', evidenceRef: "desk-missing-usage:...")`.
    - **Case C — Deterministic pre-effect 4xx error (`emittedChunks === 0` and error code in `VALIDATION_ERROR | UNAUTHORIZED | FORBIDDEN | QUOTA_EXCEEDED`)**:
      - Release ticket `RELEASED` (`evidenceRef: "desk-rejected:" + err.code`) and release unused reservation via `releaseReservation`.
    - **Case D — Transport error, timeout, 5xx, abort, or mid-stream interruption (`emittedChunks > 0` or `UNKNOWN_EXTERNAL_EFFECT`)**:
      - Mark ticket `UNKNOWN` (`actorPrincipalId: reconcilerPrincipalId`, `evidenceRef: "desk-unknown:..."`) AND call `moveReservationToRisk` (preserving funds for reconciliation!).

#### Step 4 — Strict Structured Parsing, Grounding & Normalization (`F-004`, `F-010`, `F-012`)
- Use `parseStructuredWithRepair` (reusing `@opc/runtime`, `maxRetries = 1`) where `attempt = 0` and optional `attempt = 1` BOTH run through `executeMeteredChatAttempt`!
- Validate against strict Zod `FounderDeskModelOutputSchema`:
  - `mode`: `'clarify' | 'proposal' | 'status_answer'`
  - `reply`: non-empty string (<= 3,000 chars)
  - `followUpQuestions?`: array of up to 4 non-empty strings
  - `taskProposal?`: required when `mode === 'proposal'` (`title`, `goal`, `acceptanceCriteria` 1–6 items, `orgName?`, `intensity: 'light' | 'standard' | 'deep'`, `steps`: 1–5 items with `{ title, intensity?, dependsOnStepIndexes? }`)
  - `referencedTaskIds?`: optional string array
- Server-side post-processing & normalization (`F-010`, `F-012`):
  - Filter `referencedTaskIds` strictly against authorized tenant task IDs from Step 1; construct `referencedTasks` exclusively from server SQL rows (`taskId`, `title`, `businessStatus`, `summary`, `reviewStatus`) — never trusting LLM-fabricated status claims!
  - Normalize `taskProposal` via a shared deterministic `normalizeTaskProposal()` helper (also invoked via `POST /api/founder-desk/normalize-proposal` when the Founder edits a card before confirming!):
    - Assigns deterministic `stepKey` (`step-1` .. `step-N`).
    - Validates `dependsOnStepIndexes` / `dependsOnStepKeys` are strictly in-bounds and acyclic (topological check; rejects cycles with `400 VALIDATION_ERROR`).
    - Maps whole-card/per-step `intensity` deterministically (`light` -> `T1`, `standard` -> `T2`, `deep` -> `T3`; if card intensity changes and step intensity matches prior card intensity or is omitted, applies card intensity).
    - Resolves `orgName` -> authorized `orgId` from `tx.companyId` active orgs (or `null` -> company root org).
  - Returns clean User View response DTO (`mode`, `reply`, `followUpQuestions`, `normalizedProposal` (display fields + opaque `dispatchSpec`), `referencedTasks`, `degraded`).

### 4.7 Worker Contract Propagation (`F-010`)
- Update `apps/server/src/background-runtime.ts` ready-step SQL query to select `t.acceptance_criteria` (`jsonb`) and format `goalAcceptance` passed to `AgentHarness.executeStep` as:
  - Goal + explicit numbered Acceptance Criteria lines whenever `acceptance_criteria.length > 0`, ensuring the executing Codex model receives the Founder's exact confirmed acceptance criteria!

## 5. Detailed Frontend Design (`apps/console`)

### 5.1 View Mode Switcher & Connection Generation Guard (`F-014`)
- Maintain `connectionGenRef` in `App.tsx`, incremented atomically on every Connect, Disconnect, Token change, and 401 Unauthorized transition. Abort active controllers whenever `connectionGenRef` changes; every `setState`, `sessionStorage.setItem`, 401 handler, and multi-step confirmation continuation checks `gen === connectionGenRef.current`.
- Top bar displays segmented mode switch once connected:
  - **`用户工作台`** (`viewMode === 'user'`, default)
  - **`AI 运维控制台`** (`viewMode === 'ops'`)
- Header in `user` mode shows only Company Name, plain status pill (`运行中` / `已暂停`), mode switch, `Refresh`, and `Disconnect` (hiding `stopEpoch`, `recoveryEpoch`, `eventSeq`, `Orgs`, and the 13 technical tabs).

### 5.2 User View (`apps/console/src/components/FounderWorkspace.tsx`)
- **Left Pane — 需求对话台**:
  - Transcript stored in `sessionStorage` keyed strictly by `opc_desk_chat::${companyId}::${principalId}` (`F-005`), cleared on Disconnect / identity switch, guarded by `connectionGen`.
  - Quick business prompts ("我想交办一个新需求", "当前所有任务进度如何？", "有哪些成果在等我验收？").
  - `clarify` mode renders clickable follow-up question chips.
  - `proposal` mode renders an editable **需求确认卡**:
    - Editable Title, Goal, Acceptance Criteria (multiline), Overall Intensity (`轻量快速` / `标准均衡` / `深度分析`), Step titles (NO `T0`–`T5` codes, NO model names!).
    - **Recoverable Two-Command Confirmation Saga (`F-007`)**:
      - On click **`确认并交办`**: calls `POST /api/founder-desk/normalize-proposal` (server normalizes edited card cleanly), freezes immutable `confirmedPayload` + stable `createKey = "desk-create:" + proposalId` + `readyKey = "desk-ready:" + proposalId` into `sessionStorage` (`opc_desk_confirm::${companyId}::${principalId}`) BEFORE calling `POST /api/tasks`!
      - Saves returned `{ taskId, version, status }` into the persisted snapshot immediately, then calls `POST /api/tasks/:id/transition` (`READY`, `expectedVersion: version`, `idempotencyKey: readyKey`).
      - On retry after network/partial error: replays exact `confirmedPayload` with `createKey` (or queries `GET /api/tasks/:id` if `taskId` is already persisted!), checks authoritative task status, only mints a new `readyKey` if `status === 'DRAFT'` with a newer `version` after prior conflict, and reports `"已派发，等待 AI 接单"` (`READY`) separately from `"处理中"` (`ACTIVE`)!
- **Right Pane — 我的任务与交付成果**:
  - 3 plain KPI badges: `待你验收` / `处理中` / `已完成`.
  - If `approvals.length > 0`, displays a clean **待你拍板** section showing each approval's server-generated `businessSummary` + **`同意执行`** button (sends `{ reviewRef }` to `POST /api/approvals/:id/approve` without exposing raw `params` or `paramsHash`, `F-013`).
  - Task list (business-only labels):
    - Clicking a task loads `GET /api/tasks/:id/deliverables?audience=user` and expands readable deliverable summaries & full text (zero model names, tokens, micro-USD, hashes, paths, or step keys!).
    - **Per-Step Review & Task Completion (`F-008`, `F-009`)**:
      - For EVERY step with `reviewStatus === 'PENDING_REVIEW'` (regardless of whether task is `ACTIVE` or `VERIFYING`): renders **`确认验收通过`** (`PASS` with `expectedResultId: step.resultId`) and either **`退回重做`** (`RETRY` with `expectedResultId`, when `canRetry === true`) or **`标记失败`** (`FAIL` with `expectedResultId`, when `retriesExhausted === true`).
      - On `409 CONFLICT_CAS`: automatically reloads `GET /api/tasks/:id/deliverables?audience=user` and shows `"交付结果已更新，请先确认最新内容"`.
      - When a task has failed step(s) and is still `ACTIVE`, renders **`终止任务`** (`TransitionTask(FAILED)`).
      - When `task.status === 'VERIFYING'` and EVERY step is `SUCCEEDED`, renders **`确认结案`** (`TransitionTask(COMPLETED)`).
  - User View error banners map server errors to calm, redacted Chinese business messages (no raw codes or JSON details, `F-012`).

### 5.3 AI Ops View (`apps/console/src/App.tsx`)
- Preserves all 13 existing governance & AI tabs unchanged, including **Model Gateway Catalog** (10 Codex models), Quota, Budget Ledger, etc.
- Adds a **`查看产出 / 耗费`** toggle button on each task row in `Tasks & Steps` calling `GET /api/tasks/:id/deliverables?audience=ops` to inspect full technical telemetry (model names, input/output tokens, exact micro-USD, artifact hash/storage ref, and full deliverable text).

## 6. Verification Plan
- **Automated Tests (`tests/integration/founder-desk.test.ts` + unit tests)**:
  1. `GET /api/session`: returns `(companyId, principalId, principalName, kind, canUseFounderDesk)` accurately; rejects missing/revoked tokens.
  2. `GET /api/tasks/:id`: returns authoritative task detail; enforces tenant isolation (404 cross-tenant).
  3. `GET /api/tasks/:id/deliverables`:
     - `audience=user` strips all technical fields (`modelName`, tokens, cost, hashes, storageRef, tier, stepKey); `audience=ops` includes full usage telemetry.
     - Proves tenant-bound artifact provenance (rejects forged/legacy artifact rows lacking committed tenant `RegisterArtifact` provenance).
     - Enforces cross-tenant 404.
  4. `POST /api/steps/:id/verify` with `expectedResultId`: passes when matching locked pending result; rejects stale/superseded result with `409 CONFLICT_CAS`; allows `RETRY` rework and `FAIL` after exhaustion; preserves callers omitting `expectedResultId`.
  5. `POST /api/approvals/:id/approve` with `reviewRef`: succeeds when binding matches, rejects tampered `reviewRef` with `409 CONFLICT_CAS`, preserves SoD and expiry.
  6. `POST /api/founder-desk/chat`:
     - Rejects `agent`, `service`, and view-only `human` (lacking `task.create`) with `403 FORBIDDEN`.
     - Executes `clarify` -> `proposal` -> `status_answer` via stubbed `HttpModelGateway`, validates strict schema + bounded repair (`attempt=0` and `attempt=1` independently metered with separate bill lines!), filters hallucinated `referencedTaskIds`.
     - Verifies quota admission + distinct reconciler release + `settleUsage` + unused reservation release on normal completion, `UNKNOWN` ticket + `AT_RISK` reservation on uncertain transport error, `409 IDEMPOTENCY_CONFLICT` on duplicate/mismatched `requestId` replay without resending HTTP.
     - Verifies deterministic read-only fallback when `STOPPED`, missing funded envelope, or missing bound provider account (zero upstream HTTP calls).
     - Verifies `PENDING` step results are NOT injected into LLM prompt as verified deliverables while independent `PASS` deliverables ARE.
  7. `background-runtime` test: verifies confirmed `acceptanceCriteria` propagates verbatim into `AgentHarness.executeStep` `goalAcceptance`.
- **Build & Live Browser Verification**:
  - `pnpm typecheck`, `pnpm build:console`, full new test suite + existing M1 server regression suite pass cleanly.
  - Restart live server with Magpie Codex (`10 models`), verify default **User View** in browser (real multi-turn Chinese chat -> clarifying follow-up -> editable proposal card -> confirm & dispatch -> live deliverable preview & verification, with zero AI jargon visible), then switch to **AI Ops View** to confirm all 13 governance tabs + technical deliverable telemetry work cleanly.
