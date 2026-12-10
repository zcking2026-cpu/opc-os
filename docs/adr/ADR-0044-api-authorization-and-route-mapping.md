# ADR-0044: Public API Server-Side Authorization Contract, 18-to-44 Permission Convergence, and Incremental `/api/*` Route Mapping

| ADR Metadata Field | Authoritative Value |
|---|---|
| **ADR ID** | `ADR-0044` |
| **Title** | Public API Server-Side Authorization Contract, 18-to-44 Permission Convergence, and Incremental `/api/*` Route Mapping |
| **Status** | **Accepted (Founder Option A Signed 2026-12-10T12:28Z; BLK-E02 Stage 1 Delivered)** |
| **Founder Sign-Off** | `zcking2026-cpu` — Explicit Written Interactive Sign-Off (`2026-12-10T12:28Z` / `2026-12-10 20:28+08:00`, Wave 2 Decision Package §2.2 `BLK-F06` CLOSED) |
| **Governance Gates** | `M1-G02` (`BLK-E02` Stage 1 Pre-M1 Engineering Proof; `BLK-E06` & `BLK-E07` Stage 2 M1 Hardening; Stage 3 M2+); paired with `M1-G04` (`RLS-PLAN-A` SIGNED `2026-12-10T12:28Z`, live `0011` `FORCE RLS` cutover `BLK-E05` scheduled in M1 Hardening after formal M0 closure) |
| **Upstream Source Provenance** | `OPC-OS-v4.0.0-draft/engineering/API_AUTHORIZATION_MATRIX.yaml` (SHA-256 `8fe7db1db29ec6fae86dadf516472c58199d025d1b509b392bf18a37444466ee`, `9,831` bytes LF, `281` lines, `44` candidate operations) & `API_AUTHORIZATION_CONTRACT.md` (`API-01..04`); external archive `OPC-OS-v4.0.0-draft-完整设计书.zip` SHA-256 `a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347`; `FILE_MANIFEST.json` SHA-256 `924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd` (`493` entries) |
| **Machine-Readable Contract** | [`docs/api/OPENAPI.yaml`](../api/OPENAPI.yaml) — OpenAPI `3.1.0` covering all **`228`** live Fastify HTTP routes across `10` route modules |
| **Authoritative Matrix Audit** | [`docs/governance/API_AUTHORIZATION_MATRIX_AUDIT.md`](../governance/API_AUTHORIZATION_MATRIX_AUDIT.md) — **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`** (`44/44` accounted for; `#1 CreateTask` restored to `VERIFIED` by `BLK-E02`) |
| **Companion Roadmap** | [`docs/governance/API_AUTHORIZATION_GAP_PLAN.md`](../governance/API_AUTHORIZATION_GAP_PLAN.md) · [`docs/governance/WAVE2_FOUNDER_DECISION_PACKAGE.md`](../governance/WAVE2_FOUNDER_DECISION_PACKAGE.md) · [`docs/governance/M1_ENTRY_BLOCKER_REGISTER.md`](../governance/M1_ENTRY_BLOCKER_REGISTER.md) |
| **Honesty & Gate Boundary** | **M0 remains `NOT_CLOSED / DO NOT ENTER M1`.** Delivering `ADR-0044` + `docs/api/OPENAPI.yaml` + `#1 CreateTask` HTTP `400` ID stripping satisfies Pre-M1 Engineering Proof **`BLK-E02`** (`M1-G02` Stage 1) ONLY; overall M0→M1 admission remains gated on the other pre-M1 proofs (`BLK-E03`, `BLK-E04`, `BLK-E04b`, `BLK-C01`) and GitHub Admin Branch Protection (`M1-G08`: `NOT_ACTIVE`). `opc_dev` remains `0/129` RLS until Stage 2 `BLK-E05`; `REAL_PRODUCTION_BUSINESS = 0`. |

---

## 1. Context & Problem Statement

The external v4.0.0-draft design specification defines `44` candidate operation-level authorization rules in `API_AUTHORIZATION_MATRIX.yaml` (`SHA-256: 8fe7db1db29ec6fae86dadf516472c58199d025d1b509b392bf18a37444466ee`, verbatim snapshot embedded in [`API_AUTHORIZATION_MATRIX_AUDIT.md §7.3`](../governance/API_AUTHORIZATION_MATRIX_AUDIT.md#73-verbatim-embedded-snapshot-engineeringapi_authorization_matrixyaml)) alongside `API_AUTHORIZATION_CONTRACT.md` (`API-01..04`). As explicitly noted by `API_AUTHORIZATION_CONTRACT.md:9`, those `44` permission names are M0 candidates requiring formal architectural ratification (`ADR-0044`) against the live repository control plane.

In the real repository (`d:\Project\OPC`):

1. **Converged 18-Command Control Plane:** The authoritative kernel policy catalog [`packages/domain/src/commands.ts:78-134`](../../packages/domain/src/commands.ts) (`COMMAND_POLICY_REGISTRY`) enforces **18 converged core commands** through `CommandBus` (`packages/kernel/src/bus.ts`) under `opc.company_guard FOR UPDATE`, trusted DB principal + `opc.grant_record` projection, separation-of-duties (SoD) evaluation (`packages/domain/src/authorization.ts:181-246`), continuity degradation fencing (`SAFE_STOP`/`READ_ONLY`), external DR authority split-brain fencing, RFC 8785 idempotency receipts, and single-source durable post-rollback `DENY` audit persistence (`packages/kernel/src/bus.ts:339,412-767,1335-1763`).
2. **Existing 228-Route `/api/*` Surface:** The Fastify 5 monolith registers **`228` live `/api/*` HTTP endpoints** across 10 route modules (`routes.ts`, `founder-desk-routes.ts`, `founder-threads-routes.ts`, `mcp-routes.ts`, `org-routes.ts`, `evolution-routes.ts`, `operations-routes.ts`, `maturity-routes.ts`, `optimization-routes.ts`, `self-rd-routes.ts`), actively consumed by the Founder Console (`apps/console/`), CLI (`apps/cli/`), and `108` automated test suites (`61/61` PG16 integration suites).
3. **Authentication Trust Boundary:** Every exposed `/api/*` route enforces server-authoritative Bearer token resolution (`apps/server/src/auth.ts:33-49` → `packages/kernel/src/services/governance.ts:118-159`, SHA-256 lookup against active `opc.api_token` × `opc.principal.active = true` × `opc.company.status = 'ACTIVE'`, ignoring client `x-company-id`/`x-principal-id` headers), with strictly **two** explicitly documented exceptions:
   - `GET /api/health` (`apps/server/src/routes.ts:713`): unauthenticated liveness probe (`security: []`).
   - `GET /api/media/:id/content` (`apps/server/src/founder-threads-routes.ts:1958-2010`): accepts either `Authorization: Bearer` OR a short-lived HMAC-SHA256 `?ticket=` minted by `POST /api/media/:id/stream-ticket` (`:1907-1955`), re-validating live `opc.api_token` non-revocation + `opc.principal.active` + `opc.company.status = 'ACTIVE'` + `CommandBus` `authorizeMediaAccess` on every redemption.
4. **Pre-`BLK-E02` Gaps Requiring Formal Resolution:** Prior to Founder sign-off of `ADR-0044` Option A (`2026-12-10T12:28Z`), the repository lacked a formal `ADR-0044` document and machine-readable `OPENAPI.yaml`, and `#1 CreateTask` (`POST /api/tasks`) still forwarded optional caller-supplied `taskId`/`stepId` into global single-column PK tables (`opc.task`, `opc.step`), creating a cross-tenant `409 CONFLICT_CAS` UUID existence oracle.

---

## 2. Decision

On **`2026-12-10T12:28Z`**, Founder `zcking2026-cpu` signed **`ADR-0044` Option A** (`BLK-F06` CLOSED). OPC OS formally adopts:

1. **Incremental `/api/*` REST Alignment** (governed by machine-readable [`docs/api/OPENAPI.yaml`](../api/OPENAPI.yaml)), rejecting a duplicate parallel v4.0 OpenAPI compatibility layer that would split routing/auth surfaces and disrupt Console and `108` automated test suites.
2. **The Anti-Inflation Principle (Hard Architectural Rule):** **NEVER create artificial public HTTP routes for kernel-internal worker, scheduler, receipt, or budget-settlement operations merely to inflate `VERIFIED` counts in the 44-entry matrix.** Kernel-internal operations remain strictly internal to `CommandBus` / Kernel services unless a dedicated future ADR + `OPENAPI.yaml` revision explicitly justifies external HTTP exposure.
3. **All 8 Authoritative Stage 1 Option A Dispositions**, locked below with exact code anchors and synchronized across Stage 1 (Pre-M1 Admission `BLK-E02`), Stage 2 (M1 Execution / Pre-M1-Exit Hardening `BLK-E06` & `BLK-E07`), and Stage 3 (M2+ / Multi-Tenant Scale).

---

## 3. Authoritative 8 Signed Stage 1 Option A Dispositions

### Disposition 1 — Incremental `/api/*` Mapping, `docs/api/OPENAPI.yaml`, `#1 CreateTask` HTTP `400` ID Strip, and `#20` / `#43` Scope Locks *(Stage 1 — `BLK-E02` Delivered)*

1. **Incremental `/api/*` Contract & `OPENAPI.yaml`:** All **`228`** live Fastify endpoints across the 10 server route modules are codified in OpenAPI `3.1.0` at [`docs/api/OPENAPI.yaml`](../api/OPENAPI.yaml), with 1:1 automated route-parity verification in [`tests/unit/openapi-and-adr0044.test.ts`](../../tests/unit/openapi-and-adr0044.test.ts). Unmapped `/api/*` paths fail closed with `404 NOT_FOUND_OR_FORBIDDEN` (`apps/server/src/routes.ts:2948-2978`).
2. **`#1 CreateTask` HTTP `400` Caller-Supplied ID Strip (`POST /api/tasks`):**
   - Optional caller-supplied `taskId` and `stepId` fields are **removed** from `.strict()` `CREATE_TASK_BODY_SCHEMA` and `CREATE_TASK_STEP_SCHEMA` (`apps/server/src/routes.ts:208-245`) and are **never forwarded** by `POST /api/tasks` (`apps/server/src/routes.ts:1206-1389`).
   - Any HTTP caller passing `taskId` or `stepId` receives **byte-identical `HTTP 400 VALIDATION_ERROR`** regardless of whether the supplied UUID exists in another tenant or is absent — completely eliminating the cross-tenant global-PK `409 CONFLICT_CAS` existence oracle on `POST /api/tasks` (mirroring Batch 5.4 HR creation-ID stripping on `POST /api/hr/blueprints`, `/compile`, `/trial`).
   - Direct HTTP callers must omit `taskId`/`stepId` and consume the server-minted UUIDs returned in `201 CreateTaskResponse` (`apps/cli/src/cli.ts:3562` and `apps/console/src/api.ts:1926` already omit them).
   - Inside `packages/kernel/src/services/tasks.ts` (`createTask`), optional `taskId?`/`stepId?` remain strictly on internal non-HTTP TypeScript interfaces (`CreateTaskInput`/`CreateTaskStepInput`) for deterministic internal kernel tests, while a bounded PostgreSQL SQLSTATE `23505` guard protects `INSERT INTO opc.task`, `INSERT INTO opc.step`, and `INSERT INTO opc.step_dependency`:
     - Server-minted UUID insertions (`input.taskId === undefined` and all steps omit `stepId`) execute inside `SAVEPOINT opc_create_task_ids` and retry minting fresh UUIDs up to `3` times before failing closed with `OpcError('CONFLICT_CAS', ...)` (zero raw `500 INTERNAL_ERROR` leak even under Stage 2 `0011` `FORCE RLS`).
     - Explicit non-HTTP kernel caller `taskId`/`stepId` `23505` collisions translate deterministically to `OpcError('CONFLICT_CAS', ...)` (never raw `500`).
   - `#1 CreateTask` is restored from `PARTIAL` to **`VERIFIED`** in [`API_AUTHORIZATION_MATRIX_AUDIT.md`](../governance/API_AUTHORIZATION_MATRIX_AUDIT.md) (`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`).
3. **`#20 Diagnose` Scope Lock:** Locked to company-wide **`POST /api/self-rd/diagnose`** (`apps/server/src/self-rd-routes.ts:641` → `packages/evolution/src/self-diagnosis.ts:1980`) authorized under converged permission **`org.request.route`** (`RouteOrgRequest`). Optional `runId`-scoped supervisor filtering is deferred to Stage 3 (M2+).
4. **`#43 ConfigureEventSubscription` Scope Lock:** Locked to implicit per-caller `(companyId, principalId)` configuration via **`GET /api/events/stream`** (`apps/server/src/routes.ts:2626,2642` → `packages/kernel/src/services/events.ts:205`) under converged permission **`view.query`** (`QueryAuthorizedView`). A dedicated `PUT /api/events/subscriptions` endpoint is NOT added unless a future Console/SDK contract explicitly requires caller-driven generation rotation.

### Disposition 2 — §3.1 `KERNEL_INTERNAL` Classification of 20 Operations *(Stage 1 — Anti-Inflation Ratified)*

Under the Anti-Inflation Principle, **20** v4.0.0 candidate operations are formally classified **`KERNEL_INTERNAL`** requiring **zero artificial public HTTP routes**:

| Subgroup | Count | Operations (`#` & `operationId`) | Authoritative Implementation Anchor | Rationale |
|---|---:|---|---|---|
| **§3.1-A: Kernel-Internal `CommandBus` Services** | **13** | `#6 ClaimStep`, `#7 Heartbeat`, `#8 Checkpoint`, `#16 RegisterWait`, `#18 SubmitStepResult`, `#21 PrepareAction`, `#23 CommitAction`, `#26 RegisterArtifact`, `#27 OpenEnvelope`, `#29 SettleUsage`, `#30 RecordUsageCorrection` *(folded in `settleUsage`)*, `#41 GetCommandResult`, `#44 AckEvents` | `packages/kernel/src/services/{tasks,waits,actions,budget,events}.ts` | All 13 already enforce `CommandBus` RBAC, tenant scoping, triple-epoch fencing, and durable post-rollback `DENY` audit in PG16. Worker lease/heartbeat/action-commit/usage-settlement internals stay behind internal runtime ports rather than exposing unnecessary public HTTP attack surface. *(Production outbound dispatch after `CommitAction` remains separately blocked under `FOUNDER_DECISIONS.md` §7.)* |
| **§3.1-B: Atomically Folded Parent `CommandBus` Operations** | **7** | `#2 CreateRun` *(in `claimStep`)*, `#3 CreateStep` *(in `createTask`/`replanTask`)*, `#12 CreateInstance` *(in `/api/hr/manifests/:id/trial`)*, `#13 TransitionInstance` *(HR manifest/lifecycle side effect)*, `#14 TransitionRun` *(parent step/task commands)*, `#15 StartStep` *(in `claimStep`)*, `#19 TransitionStep` *(parent step/task commands)* | `packages/kernel/src/services/{tasks,waits}.ts`, `packages/org/src/hr-compiler.ts` | Atomic folding preserves single-transaction canonical lock-order invariants (`task -> step -> run -> lease`). Splitting them into standalone public HTTP endpoints would break transactional atomicity solely to chase 1:1 count parity. |
| **Total `KERNEL_INTERNAL`** | **20** | **13 + 7 = 20 operations** | — | Zero artificial public HTTP endpoints permitted. |

### Disposition 3 — `#11 AssembleContext` Pure Deterministic In-Process Helper Ratification *(Stage 1 Codified; Stage 2 RLS Fetch Verification)*

- `assembleEightLayerContext` (`packages/runtime/src/context-assembler.ts:143-321`) is formally ratified as a **pure, deterministic, in-process L1–L8 prompt context builder** (enforcing non-droppable L1–L4 anchor budgets and deterministic L8→L7→L6→L5 trimming + SHA-256 `snapshotHash`) with **no artificial public HTTP route and no per-turn transactional `CommandBus` wrapper**.
- Authorization, tenant isolation, active lease/manifest/generation freshness, and payload redaction are enforced strictly at the **calling Kernel / Runtime data-fetch boundaries** (`claimStep`, `QueryAuthorizedView`, `readEvents`, and Stage 2 `withTenantTransaction` under `0011` `FORCE RLS`) before bytes enter `assembleEightLayerContext`.
- Optional persisted `context_snapshot` archival (`AGX-005`, `0012+`) is deferred to Stage 3 (M2+).

### Disposition 4 — `#32 RearmCompany` SoD & Solo-Founder Break-Glass Policy *(Locked in Stage 1; Implementation in Stage 2 — M1 Hardening)*

- Live `POST /api/company/rearm` (`apps/server/src/routes.ts:2595` → `packages/kernel/src/services/governance.ts:1376-1565`) remains honestly rated **`PARTIAL`** until Stage 2 implementation lands.
- **Stage 2 M1 Hardening Mandate (before M1 exit / M2 entry, sequenced after `0011_rls_non_superuser.sql`):**
  1. Forward migration `0012+` adds nullable `stopped_by_principal_id uuid` + composite FK `FOREIGN KEY (company_id, stopped_by_principal_id) REFERENCES opc.principal(company_id, id)` on `opc.company_guard`.
  2. `stopCompany` (`packages/kernel/src/services/governance.ts:1196-1232`) persists `stopped_by_principal_id = tx.actor.principalId`.
  3. `rearmCompany` enforces DB-backed **`approver_principal_id !== stopper_principal_id`** SoD (`403 SEPARATION_OF_DUTIES_VIOLATION` + single-source post-rollback `DENY` audit), clearing `stopped_by_principal_id = NULL` on authorized rearm.
  4. **Locked Solo-Founder Break-Glass Policy:** A dedicated **out-of-band vaulted human recovery principal** (`kind = 'human'`, distinct `principal_id` holding `company.rearm`, credentials stored out-of-band in vault, audited separately in `opc.audit_log`) — **never a silent SoD bypass**.

### Disposition 5 — `#39 PromoteMemory` Option A Strict `not_producer` SoD Policy *(Locked in Stage 1; Implementation in Stage 2 — M1 Hardening)*

- Live `POST /api/memory/:memoryId/promote` (`apps/server/src/evolution-routes.ts:746` → `packages/evolution/src/memory-rag.ts:1879-2030`) remains honestly rated **`PARTIAL`** until Stage 2 implementation lands.
- **Stage 2 M1 Hardening Mandate (Option A — Strict `not_producer`, Signed & Locked):** Add the strict guard at `packages/evolution/src/memory-rag.ts:1990` rejecting `tx.actor.principalId === latestRev.proposer_principal_id` with `403 SEPARATION_OF_DUTIES_VIOLATION` + durable `DENY` audit (matching v4.0.0 YAML verbatim alongside existing `verifyMemory` `reviewer !== proposer` SoD, zero DB migration), and update legacy M3 self-promotion contract tests (`tests/integration/m3-memory-and-rag.test.ts:312-349,990-996`) to use an independent promoter principal.

### Disposition 6 — `#28 CloseEnvelope` Retained in Stage 2 M1 Hardening (Kernel-Internal) *(Locked in Stage 1; Implementation in Stage 2 — M1 Hardening)*

- `#28 CloseEnvelope` remains honestly rated **`NOT_STARTED`** until Stage 2 implementation lands (unmapped HTTP routes fail closed `404`).
- **Stage 2 M1 Hardening Mandate (Retained — Kernel-Internal):** Implement `closeEnvelope(bus, input)` in `packages/kernel/src/services/budget.ts` on `CommandBus` (`human|service`, zero DB migration — reuses existing `opc.envelope.closed` column at `migrations/0001_m1_kernel.sql:270` and conservation invariant `CHECK (cap = free + delegated + held + risk + actual)` at `:276`), locking `budget_account -> parent_envelope -> envelope` in canonical order, verifying zero active obligations (`held = 0`, `risk = 0`, `delegated = 0`, no open child envelopes, no active leases), and atomically returning unused `free` balance to parent/account.
- **Zero new public HTTP route** by default (symmetrical with kernel-internal `#27 OpenEnvelope` under the Anti-Inflation Principle).

### Disposition 7 — `#9 CreateSession` & `#10 TransitionSession` Formally Deferred to Stage 3 (M2+) *(Stage 1 Deferred; Implementation in Stage 3 — M2+)*

- `#9 CreateSession` and `#10 TransitionSession` remain honestly rated **`NOT_STARTED`** throughout M0 and M1, with unmapped HTTP routes failing closed `404 NOT_FOUND_OR_FORBIDDEN` (`apps/server/src/routes.ts:2948`).
- Formally deferred to **Stage 3 (M2+)** via forward migration `0012+` introducing `opc.agent_session` with **`FORCE RLS` enabled from day 1**, composite tenant FKs, and kernel/scheduler-internal `CommandBus` services (`SCHEDULER`/`SUPERVISOR` actor classes; distinct from Founder Desk `opc.conversation_thread` in `migrations/0009_founder_threads_and_media.sql`).

### Disposition 8 — `BLK-E07` Stage 2 M1 Hardening Schedule Confirmed *(Schedule Confirmed in Stage 1; Implementation in Stage 2 — M1 Hardening)*

- `BLK-E07` retains its **Stage 2 M1 Hardening** schedule (mandatory BEFORE M1 exit / M2 entry; NOT advanced into Pre-M1 `M1-G02`):
  1. Wire `CommandBusOptions.onDeniedAuditFailure` (`packages/kernel/src/bus.ts:309,778,1317`) to structured production alerting/metrics in `apps/server/src/index.ts` whenever `DeniedAuditPersistenceError` (HTTP `500`) occurs.
  2. Fix deferred CrossVerify `aud_2bdda2c65c345707` `F-006` at `packages/shared/src/redaction.ts:165,914` (reorder credential-header redactors ahead of `URL_SCHEME_RE` and preserve serialized quote escapes in JSON-serialized absolute-URI `Digest` diagnostics) with unit + Kernel `readEvents()` regressions.

---

## 4. Converged 18-Command Registry ↔ 44 v4.0.0 Candidate Operations Mapping

Authoritative live source: [`packages/domain/src/commands.ts:78-134`](../../packages/domain/src/commands.ts) (`COMMAND_POLICY_REGISTRY`).

| # | Live `CoreCommandName` | Live Permission | Allowed Actor Kinds | Live SoD | Flags (`stopped` / `revoked` / `lease`) | Mapped v4.0.0 Matrix Operations (`#` & `operationId`) |
|---:|---|---|---|---|---|---|
| 1 | `BootstrapCompany` | `company.bootstrap` | `human`, `service` | `none` | `false / false / false` | Company tenant bootstrap (pre-matrix control-plane setup) |
| 2 | `SetQuotaPolicy` | `company.quota.set` | `human`, `service` | `none` | `false / false / false` | Tenant quota administration (`PUT /api/quota`) |
| 3 | `StopCompany` | `company.stop` | `human`, `service` | `none` | `true / false / false` | `#31 StopCompany` (`VERIFIED`, `POST /api/company/stop`) |
| 4 | `RearmCompany` | `company.rearm` | `human`, `service` | `none` *(Stage 2 DB `approver !== stopper` SoD)* | `true / false / false` | `#32 RearmCompany` (`PARTIAL` → Stage 2, `POST /api/company/rearm`) |
| 5 | `CreateTask` | `task.create` | `human`, `agent`, `service` | `none` | `false / false / false` | `#1 CreateTask` (`VERIFIED` via `BLK-E02`, `POST /api/tasks`); `#3 CreateStep` *(folded, `KERNEL_INTERNAL`)* |
| 6 | `TransitionTask` | `task.transition` | `human`, `agent`, `service` | `none` *(step-PASS SoD on `COMPLETED`)* | `false / false / false` | `#4 TransitionTask` (`VERIFIED`, `POST /api/tasks/:id/transition`); `#14 TransitionRun` / `#19 TransitionStep` *(folded, `KERNEL_INTERNAL`)* |
| 7 | `ClaimStep` | `step.claim` | `agent`, `service` | `none` | `false / false / false` | `#6 ClaimStep` (`KERNEL_INTERNAL`); `#2 CreateRun` & `#15 StartStep` *(folded, `KERNEL_INTERNAL`)* |
| 8 | `SubmitStepOutcome` | `step.result.submit` | `agent`, `service` | `none` | `false / false / true` | `#7 Heartbeat`, `#8 Checkpoint`, `#16 RegisterWait`, `#18 SubmitStepResult`, `#26 RegisterArtifact` *(worker path)* — all `KERNEL_INTERNAL` |
| 9 | `VerifyStep` | `step.verify` | `human`, `agent`, `service` | `not_producer` | `false / false / false` | `#25 VerifyStep` (`VERIFIED`, `POST /api/steps/:id/verify`); `#39 PromoteMemory` *(prerequisite `/verify`)*; `#40 RecordCapabilityEvaluation` (`VERIFIED`, `POST /api/capabilities/versions/:versionId/evaluate`) |
| 10 | `PrepareAction` | `action.prepare` | `agent`, `service` | `none` | `false / false / false` | `#21 PrepareAction` (`KERNEL_INTERNAL`) |
| 11 | `ApproveAction` | `action.approve` | `human`, `service` | `not_requester` | `false / false / false` | `#22 ApproveAction` (`VERIFIED`, `POST /api/approvals/:id/approve`) |
| 12 | `CommitAction` | `action.commit` | `agent`, `service` | `none` | `false / false / true` | `#23 CommitAction` (`KERNEL_INTERNAL`) |
| 13 | `ReconcileFact` | `action.reconcile` | `human`, `service` | `not_producer` | `true / true / false` | `#24 ReconcileAction` (`VERIFIED`, `POST /api/actions/attempts/:dispatchAttemptId/reconcile` & alias `/api/actions/:dispatchAttemptId/reconcile`) |
| 14 | `SettleUsage` | `usage.settle` | `human`, `service` | `none` | `true / true / false` | `#29 SettleUsage`, `#30 RecordUsageCorrection` *(folded)* — `KERNEL_INTERNAL` |
| 15 | `RouteOrgRequest` | `org.request.route` | `human`, `agent`, `service` | `none` *(handler SoD where required)* | `false / false / false` | `#5 ActivatePlanRevision` *(Stage 2 convergence)*; `#20 Diagnose` (`POST /api/self-rd/diagnose`); `#27 OpenEnvelope` (`KERNEL_INTERNAL`); `#28 CloseEnvelope` *(Stage 2 `KERNEL_INTERNAL`)*; `#38 ProposeMemory` (`VERIFIED`, `POST /api/memory/propose`) |
| 16 | `ManageAgentLifecycle` | `agent.lifecycle.manage` | `human`, `service` | `none` *(2-/3-domain HR SoD inside `hr-compiler.ts`)* | `false / false / false` | `#12 CreateInstance` & `#13 TransitionInstance` *(folded, `KERNEL_INTERNAL`)*; `#33 ProposeBlueprint`, `#34 TransitionBlueprint`, `#35 CompileManifest`, `#36 TransitionManifest`, `#37 TransitionIdentity` (all `VERIFIED`) |
| 17 | `PublishCapability` | `capability.publish` | `human`, `service` | `none` *(Stage 2 strict `not_producer` on `promoteMemory`)* | `false / false / false` | `#26 RegisterArtifact` *(operator path, `KERNEL_INTERNAL`)*; `#39 PromoteMemory` (`PARTIAL` → Stage 2, `POST /api/memory/:memoryId/promote`) |
| 18 | `QueryAuthorizedView` | `view.query` | `human`, `agent`, `service` | `none` | `true / true / false` | `#41 GetCommandResult` (`KERNEL_INTERNAL`); `#42 ReadEvents` (`VERIFIED`, `GET /api/events/stream`); `#43 ConfigureEventSubscription` *(implicit via `GET /api/events/stream`)*; `#44 AckEvents` (`KERNEL_INTERNAL`) |

*Non-`CommandBus` / Deferred Operations (4 of 44):* `#11 AssembleContext` (pure in-process helper ratified behind Kernel/RLS fetch boundaries, Disposition 3), `#17 WakeStep` (internal DB sweeper `packages/kernel/src/services/waits.ts:572`, scheduled for Stage 2 `CommandBus` `service`-principal convergence), and `#9 CreateSession` / `#10 TransitionSession` (`NOT_STARTED`, formally deferred to Stage 3 M2+ `0012+`, Disposition 7).

---

## 5. Stage 2 & Stage 3 Roadmap and Honest Residual Risks

### 5.1 Stage 2 — M1 Execution / Pre-M1-Exit Hardening Window *(Mandatory BEFORE M1 Exit / M2 Entry)*

1. **`#32 RearmCompany`** (`0012+` `stopped_by_principal_id` + DB `approver !== stopper` SoD + out-of-band vaulted human recovery principal break-glass).
2. **`#39 PromoteMemory`** (Option A strict `not_producer` guard at `packages/evolution/src/memory-rag.ts:1990`).
3. **`#17 WakeStep`** (`CommandBus` internal `service` principal + DR fencing + `opc.audit_log` + `withTenantTransaction`).
4. **`#28 CloseEnvelope`** (kernel-internal `closeEnvelope` service in `packages/kernel/src/services/budget.ts`, zero new public HTTP route).
5. **Plan-Path & HTTP Hardening:** `#5 ActivatePlanRevision` dual-path convergence (`/api/founder-desk/tasks/:id/replan` → `lca-router.ts`), `POST /api/logout` self-service token revocation, and `apps/server/src/mcp-routes.ts:1072-1112` QA-guard authorization ordering.
6. **`BLK-E07`:** `CommandBusOptions.onDeniedAuditFailure` production alerting wiring (`apps/server/src/index.ts`) + deferred `aud_2bdda2c65c345707` `F-006` (`packages/shared/src/redaction.ts:165,914`).
7. **`M1-G04` / `BLK-E05` Live-RLS Re-Verification (under Signed `RLS-PLAN-A`):** After formal M0 closure, complete 129-table `0011_rls_non_superuser.sql` cutover and re-verify `API-01..04` + `#11 AssembleContext` fetch boundaries under non-superuser `opc_app` + `FORCE RLS`.

### 5.2 Stage 3 — M2+ / Multi-Tenant Production Scale

1. **`#9 CreateSession` & `#10 TransitionSession`:** Forward migration `0012+` (`opc.agent_session` with `FORCE RLS` from day 1) + kernel/scheduler `CommandBus` state machine.
2. **Composite `(company_id, id)` Primary Keys:** Dedicated forward schema ADR migrating the `116` tenant tables carrying global single-column `id uuid PRIMARY KEY` (`migrations/0001..0010`) to composite `(company_id, id)` PKs, paired with stripping optional caller-supplied creation UUIDs from remaining out-of-matrix create routes (`org-routes.ts`, `maturity-routes.ts`, `operations-routes.ts`, `optimization-routes.ts`, `self-rd-routes.ts`).
3. **Tenant-Scoped `provider_account` Uniqueness:** Forward migration replacing global `UNIQUE (account_fingerprint)` (`migrations/0001_m1_kernel.sql:647`) with tenant-scoped `UNIQUE (company_id, account_fingerprint)`.

### 5.3 Honest Residual Risks & Explicit Non-Claims

- **M0 Is NOT Closed / Do NOT Enter M1:** This ADR and `BLK-E02` satisfy `M1-G02` Stage 1 engineering deliverables only. M0 closure still requires closing `BLK-E03`, `BLK-E04`, `BLK-E04b`, `BLK-C01`, and `M1-G08` (GitHub Admin Branch Protection).
- **Live DB RLS Not Yet Active:** `opc_dev` remains `0/129` RLS (`rolsuper=t`) until Stage 2 `BLK-E05` executes after M0 closure per signed `RLS-PLAN-A`.
- **Out-of-Matrix Creation UUIDs & Global PKs:** Eliminating caller-supplied `taskId`/`stepId` on `POST /api/tasks` closes the `#1 CreateTask` HTTP `409` oracle, while the underlying 116-table global single-column PK schema and out-of-matrix optional creation UUIDs remain honestly tracked for Stage 3 M2+.
- **Zero Production Business Execution:** `REAL_PRODUCTION_BUSINESS = 0`; production outbound external dispatch remains fail-closed blocked (`FOUNDER_DECISIONS.md` §7).

---

## 6. Verification & Acceptance Criteria

1. [`tests/unit/openapi-and-adr0044.test.ts`](../../tests/unit/openapi-and-adr0044.test.ts): proves 100% 1:1 set parity between all `228` live Fastify routes across the 10 `apps/server/src/*routes*.ts` modules and [`docs/api/OPENAPI.yaml`](../api/OPENAPI.yaml), validates OpenAPI `3.1.0` security schemes (`BearerAuth`, unauthenticated `GET /api/health`, dual Bearer/ticket `GET /api/media/{id}/content`), confirms `CreateTaskRequest` & `CreateTaskStepInput` set `additionalProperties: false` and omit `taskId`/`stepId`, and verifies all 8 signed Option A dispositions in this ADR.
2. [`tests/integration/batch5-api-auth-matrix.test.ts`](../../tests/integration/batch5-api-auth-matrix.test.ts): Test 7 verifies embedded YAML SHA-256 `8fe7db1db29ec6fae86dadf516472c58199d025d1b509b392bf18a37444466ee`, `44/44` parity, **`14 VERIFIED / 27 PARTIAL / 0 BLOCKED / 3 NOT_STARTED`** rollup, and 14-for-14 Section 6.1 reconciliation; Test 13 proves byte-identical `400 VALIDATION_ERROR` for foreign vs absent `taskId` and `stepId` on `POST /api/tasks`, missing-idempotency-key `400` and `200` replay parity, `201` server-minted creation, and PostgreSQL `SAVEPOINT opc_create_task_ids` `23505` retry and exhaustion rollback.
3. [`tests/integration/batch5-deny-audit-security.test.ts`](../../tests/integration/batch5-deny-audit-security.test.ts): verifies unauthorized `POST /api/tasks` yields `403` + durable `DENY` audit while caller-supplied `taskId`/`stepId` returns `400 VALIDATION_ERROR` cleanly with zero cross-tenant `409` leak and zero `DENY` audit corruption.
