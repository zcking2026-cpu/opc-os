# OPC OS Phase 1 (M1 Deterministic Kernel, Gateway, Harness & Console v0.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver OPC OS v0.1 (M1) — a live, database-backed deterministic kernel with hierarchical budget conservation, global headcount/concurrency queuing, external action linearization, real streaming HTTP Model & Managed MCP Gateways, trustworthy Agent Harness with loop/context guards, Fastify API + `opc` CLI + React Founder Console v0.1, verified end-to-end by both vertical slices and all 9 mandatory concurrency/security/fault-injection gates.

**Architecture:** Modular TypeScript monolith backed by PostgreSQL 16 (`pgvector`) as sole business authority. Every mutating command passes through `CommandBus` (trusted principal resolution → `@opc/domain` `evaluateCommandAuthorization` → RFC 8785 idempotency receipt check → `company_guard` `SELECT ... FOR UPDATE` transaction → atomic state + ledger + audit + outbox commit). Network I/O (LLM streaming, MCP calls, webhooks) ALWAYS runs outside PostgreSQL transactions after durable `HANDOFF_MARKED` state transitions.

**Tech Stack:** Node.js 24.x (floor >= 22), pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Fastify 5.x, React 19 + Vite 6 (Founder Console v0.1).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md)

## Global Constraints

- Node.js >= 22 LTS; TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `verbatimModuleSyntax: true`, zero `any`; `pnpm typecheck` MUST verify BOTH `tsc -b` and `tsc -p tsconfig.test.json --noEmit`.
- All monetary values MUST use `BigInt` micro-USD (`MicroUsd`, 1 USD = `1_000_000n`) in TS and `bigint` in PostgreSQL; zero binary floating-point arithmetic for budgets or billing.
- Every persisted domain table MUST carry `company_id UUID NOT NULL`; Phase 1 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
- All company writes serialize on `opc.company_guard` (`SELECT ... FOR UPDATE`) first, then lock in canonical order (`agent_quota_policy` → `provider_account`/`provider_limit_rule` → `budget_account` → `envelope` → `task` → `run`/`step`/`lease` → `agent_request_ticket` → `approval` → `action_intent`/`dispatch_attempt` → `reservation`/`usage_entry`) to eliminate deadlocks.
- Append-only fact tables (`usage_entry`, `outbox_event`, `command_receipt`, `audit_log`, `inbox_receipt`) MUST be protected by `opc.protect_immutable_fact()` PostgreSQL triggers rejecting `UPDATE`/`DELETE` (only `outbox_event.published_at` one-time null→timestamp transition permitted if needed, or immutable event + separate delivery table).
- Separation of Duties: requester cannot `ApproveAction`; producer cannot `VerifyStep` or `ReconcileFact`; independent finance/reconciler MUST still be able to run `SettleUsage` and `ReconcileFact` after `StopCompany` or worker lease revocation without permitting new `CommitAction` dispatches.
- Default `pnpm test` MUST remain 100% offline with zero live paid LLM calls (real HTTP Model Gateway & Webhook adapter tests run against local loopback `node:http` test servers).
- `AgentHarness` MUST NEVER hold direct PostgreSQL credentials or mutate tables directly; all state writes go through Kernel `CommandBus`.

## Review Focus

1. **Dual-connection concurrency & serialization races on real PG16**: concurrent `ClaimStep`, concurrent last-1-dollar reservation, concurrent last-headcount-slot creation, concurrent last-concurrency-slot admission, and `StopCompany` vs `CommitAction` race MUST serialize cleanly via `company_guard` with zero deadlocks, zero double-leases, and zero budget/quota over-allocation — pinned in **Tasks 2, 3, 4, 5**.
2. **Wake-before-wait race & duplicate wake idempotency**: an event recorded to `outbox_event` *before* `RegisterWait` commits MUST be detected inside `RegisterWait`'s `company_guard` transaction via `anchor_seq`, waking the step exactly once (`PENDING -> CONSUMED`) without losing wakeups or double-waking — pinned in **Task 3**.
3. **Post-handoff `UNKNOWN` & post-stop fact settlement**: crashing or dropping network after `HANDOFF_MARKED` MUST leave the attempt `UNKNOWN`, keep risk hold and gateway slot occupied, reject blind retry, and allow an independent Reconciler/Finance actor to resolve and settle usage even after `StopCompany` or lease expiry — pinned in **Tasks 4 & 5**.
4. **LLM loop runaway, malformed JSON & context overflow**: `AgentHarness` MUST preserve non-droppable policy/goal/acceptance/output-reserve anchors when history overflows token budget, bound JSON repair retries, and halt repeated/oscillating tool-call loops deterministically without leaking budget — pinned in **Task 7**.
5. **Auth bypass & self-approval on HTTP / Console / CLI boundaries**: unauthenticated or forged-header requests, cross-tenant IDs, and requester self-approval via `POST /api/approvals/:id/approve` MUST fail closed with non-enumerable or SoD error codes — pinned in **Tasks 8 & 9**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0001_m1_kernel.sql                        # Full M1 core schema (30+ tables, CHECKs, immutable triggers)
├── packages/
│   ├── shared/src/errors.ts                      # (+ optional INFRASTRUCTURE_ERROR / LOOP_DETECTED if needed)
│   ├── kernel/src/
│   │   ├── bus.ts                                # CommandBus: AuthN -> AuthZ -> Idempotency -> Tx -> Audit/Outbox
│   │   ├── repositories/guard.ts                 # company_guard lock, DB clock, outbox/audit helpers
│   │   └── services/
│   │       ├── governance.ts                     # BootstrapCompany, createPrincipal, SetQuotaPolicy, Stop/Rearm
│   │       ├── events.ts                         # QueryAuthorizedView (GetCommandResult, Subscriptions, Read/AckEvents)
│   │       ├── tasks.ts                          # CreateTask, TransitionTask, ClaimStep, SubmitStepOutcome, VerifyStep
│   │       ├── waits.ts                          # RegisterWait race-safe anchor scan, wakeDueWaits (event + timer)
│   │       ├── budget.ts                         # Open/Delegate/Reserve/Release/SettleUsage + immutable corrections
│   │       ├── quota-queue.ts                    # Request/Grant/Handoff/Release/Cancel tickets + provider limits + fair wake
│   │       └── actions.ts                        # Prepare/Approve/Commit/Handoff/Outcome/ReconcileFact + registerArtifact
│   ├── gateway/src/
│   │   ├── artifacts/local-artifact-store.ts     # Content-addressed SHA-256 artifact staging, commit, verified read
│   │   ├── model/http-model-gateway.ts           # OpenAI-compatible SSE streaming ModelGatewayPort + BigInt pricing
│   │   ├── mcp/managed-mcp-gateway.ts            # Zod-validated McpGatewayPort + local/sandboxed tool registry
│   │   └── notifications/webhook-notifier.ts     # Webhook / Feishu / Telegram / Slack approval & alert notifier
│   └── runtime/                                  # NEW workspace package @opc/runtime
│       ├── package.json, tsconfig.json, vitest.config.ts
│       └── src/
│           ├── index.ts
│           ├── context-assembler.ts              # 8-layer Context Assembler with non-droppable anchors
│           ├── structured-output.ts              # Zod JSON extractor + bounded repair loop
│           ├── loop-detector.ts                  # Repeated & oscillating action cycle breaker
│           ├── profile-router.ts                 # Static T0-T5 ExecutionProfile router
│           └── harness.ts                        # Trustworthy AgentHarness (claim -> checkpoint -> loop -> artifact -> submit)
├── apps/
│   ├── server/                                   # Fastify monolith API + SSE event stream + Console static host
│   ├── cli/                                      # `opc` CLI (init, quota, task, stop, rearm)
│   └── console/                                  # React + Vite Founder Console v0.1 (Tasks, Budget, Quota, Approvals, Stop)
└── tests/
    ├── integration/
    │   ├── m1-schema.test.ts
    │   ├── m1-governance-and-bootstrap.test.ts
    │   ├── m1-tasks-leases-waits.test.ts
    │   ├── m1-budget-and-quota.test.ts
    │   ├── m1-actions-and-stop.test.ts
    │   └── m1-server-and-cli.test.ts
    └── e2e/
        └── phase-1-acceptance.test.ts            # Vertical Slice 1 (T0), Vertical Slice 2 (Model+Approval), 9 Negative Gates
```

---

### Task 1: M1 Core PostgreSQL Schema (`migrations/0001_m1_kernel.sql`) & Constraint/Trigger Verification

**Files:**
- Create: `migrations/0001_m1_kernel.sql`
- Test: `tests/integration/m1-schema.test.ts`

**Interfaces:**
- Consumes: `migrations/0000_phase0_meta.sql` (`opc` schema, `pgcrypto`, `vector`, `opc.protect_immutable_fact()`), `withIsolatedTestDb` / `runMigrations` from `@opc/kernel`
- Produces: Complete M1 authoritative tables in schema `opc`:
  - Tenancy & Auth: `company`, `company_guard` (`stop_epoch`, `recovery_epoch`, `stopped`, `event_seq`), `organization` (unique single root per company), `principal` (`kind IN ('human','agent','service')`, `agent_lifecycle`, `active`), `grant_record`, `api_token` (hashed bearer tokens for server/CLI auth).
  - Control & Events: `command_receipt` (immutable, unique `(company_id, principal_id, operation, idempotency_key)`), `audit_log` (immutable), `outbox_event` (immutable, unique `(company_id, stream_sequence)`), `inbox_receipt` (immutable), `event_subscription` (`generation`, `acked_seq`, `version`).
  - Budget & Quotas: `budget_account`, `envelope` (`CHECK(cap = free + delegated + held + risk + actual)`, `net_overspend bigint >= 0`, `frozen boolean`), `reservation` (`CHECK(held + risk <= original_amount)`), `usage_entry` (immutable, `correction_of`, unique `(company_id, provider_account, bill_line)`), `agent_quota_policy` (`max_agents`, `max_requests`, `max_queued`, `max_wait_ms`, `next_queue_seq`, `version`), `provider_account` (unique global `account_fingerprint`), `provider_limit_rule`, `agent_request_ticket` (`state`, `queue_seq`, `priority`, `expires_at`, `request_deadline`, `dispatch_expires_at`, `ended_at`, `version`), `provider_ticket_binding`.
  - Execution: `task`, `run`, `step`, `step_dependency`, `lease` (partial unique `WHERE active` on `(company_id, step_id)` AND `(company_id, run_id)`), `wait_anchor`, `wait_registration`, `checkpoint`, `step_result` (`verdict`, `producer_principal_id`, `verifier_principal_id`, `CHECK(verifier_principal_id IS NULL OR verifier_principal_id <> producer_principal_id)`), `artifact_version` (immutable content hash binding).
  - External Actions: `action_intent` (unique `(company_id, capability_ref, business_key)`), `approval` (`remaining >= 0`, `requester_principal_id`, `issuer_id`, `CHECK(issuer_id <> requester_principal_id)`), `dispatch_attempt`, `external_effect` (unique `(company_id, provider_account, receipt_key)`), `reconciliation`.

- [ ] **Step 1: Write failing PG16 integration test `tests/integration/m1-schema.test.ts`**
  - Verify `0000` + `0001` apply cleanly and re-apply idempotently.
  - Verify `envelope` rejects `INSERT` violating `cap = free + delegated + held + risk + actual`.
  - Verify `lease` partial unique index rejects a second active lease on the same `(company_id, step_id)`.
  - Verify `approval` CHECK rejects `issuer_id = requester_principal_id`, and `step_result` CHECK rejects `verifier_principal_id = producer_principal_id`.
  - Verify `UPDATE` and `DELETE` fail with `immutable fact` trigger error on `usage_entry`, `outbox_event`, `command_receipt`, `audit_log`, and `inbox_receipt`.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m1-schema.test.ts` → FAIL (`0001_m1_kernel.sql` missing).
- [ ] **Step 3: Author `migrations/0001_m1_kernel.sql`**
  - Clean, well-indexed PostgreSQL 16 DDL with `company_id UUID NOT NULL` on every table, zero RLS, explicit foreign keys & CHECK constraints, and immutable triggers.
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m1-schema.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(kernel): add M1 authoritative PostgreSQL schema migration 0001"`

---

### Task 2: Kernel Command Bus, No-Model Bootstrap, Principal Headcount Guard, Stop/Rearm & Authorized Views

**Files:**
- Create: `packages/kernel/src/repositories/guard.ts`
- Create: `packages/kernel/src/bus.ts`
- Create: `packages/kernel/src/services/governance.ts`
- Create: `packages/kernel/src/services/events.ts`
- Modify: `packages/kernel/src/index.ts`
- Test: `tests/integration/m1-governance-and-bootstrap.test.ts`

**Interfaces:**
- Consumes: `withTransaction` (`@opc/kernel`), `evaluateCommandAuthorization` / `COMMAND_POLICY_REGISTRY` (`@opc/domain`), `computeCommandDigest` / `OpcError` (`@opc/shared`)
- Produces:
  - `lockCompanyGuard(client: PoolClient, companyId: CompanyId): Promise<CompanyGuardRow>` (`SELECT ... FOR UPDATE` + DB `clock_timestamp()`)
  - `appendOutboxEvent(client, input): Promise<{ eventId: string; streamSequence: bigint }>`
  - `appendAuditLog(client, input): Promise<string>`
  - `class CommandBus` with `execute<TResult>(req: CommandEnvelope<unknown>, handler: CommandHandler<TResult>): Promise<CommandExecutionResult<TResult>>` (resolves principal & grants from DB inside tx, enforces `evaluateCommandAuthorization`, handles idempotency receipt replay vs `IDEMPOTENCY_CONFLICT`, writes receipt + audit + outbox atomically)
  - `bootstrapCompany(pool, input: BootstrapCompanyInput): Promise<BootstrapCompanyResult>` (creates company, guard, root org, founder human + API token + grants, T0 service principal, initial budget account, explicit finite quota policy; idempotent on exact key, rejects re-seed of existing company)
  - `createPrincipal(bus, input)` (enforces `max_agents` headcount under `company_guard` lock — dormant/suspended/quarantined agents count; `RETIRED` excluded; service/human excluded)
  - `setQuotaPolicy(bus, input)` (CAS on version, allows lowering below current usage/headcount with `overLimit: true` flag without deleting agents or in-flight requests)
  - `stopCompany(bus, input)` & `rearmCompany(bus, input)` (increments `stop_epoch` / `recovery_epoch`, returns in-flight active leases & `HANDOFF_MARKED`/`UNKNOWN` attempts on stop, never revives old leases on rearm)
  - `getCommandResult(bus, input)` & `configureSubscription / readEvents / ackEvents` (enforces original `(company, principal, operation, idempotency_key)` + current permission; returns opaque `NOT_FOUND_OR_FORBIDDEN` for cross-tenant or unauthorized principal)

- [ ] **Step 1: Write failing PG16 integration tests `tests/integration/m1-governance-and-bootstrap.test.ts`**
  - Test `bootstrapCompany` creates all seed entities + API token; second bootstrap on same company fails.
  - Test idempotent command replay (same key + same payload returns cached result without executing handler twice; same key + different payload throws `OpcError('IDEMPOTENCY_CONFLICT')`).
  - Test **Review Focus #1 (headcount race)**: with `maxAgents = 5`, 4 active + 1 suspended (dormant) = 5; two concurrent `createPrincipal` calls racing for the last slot when count is 4 yield **exactly 1 success and 1 `QUOTA_EXCEEDED`**; lowering `maxAgents` below current count sets `overLimit: true` and freezes new creations without deleting existing agents.
  - Test `stopCompany` increments `stop_epoch` and blocks new mutating commands with `COMPANY_STOPPED`; `rearmCompany` requires expected `stop_epoch` and increments `stop_epoch` + `recovery_epoch`.
  - Test `getCommandResult` denies another principal (`NOT_FOUND_OR_FORBIDDEN`) and denies cross-tenant query (`NOT_FOUND_OR_FORBIDDEN`); `readEvents`/`ackEvents` enforces subscription `generation` and monotonic `acked_seq`.
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement `guard.ts`, `bus.ts`, `governance.ts`, `events.ts` and export from `packages/kernel/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
- [ ] **Step 5: Commit** (`feat(kernel): implement CommandBus, bootstrap, headcount guard, stop/rearm, and authorized event views`)

---

### Task 3: Task/Run/Step Engine, Lease Fencing & Race-Safe Durable Wait/Wake

**Files:**
- Create: `packages/kernel/src/services/tasks.ts`
- Create: `packages/kernel/src/services/waits.ts`
- Modify: `packages/kernel/src/index.ts`
- Test: `tests/integration/m1-tasks-leases-waits.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `appendOutboxEvent`, `assertTaskTransition` / `assertRunTransition` / `assertStepTransition` (`@opc/domain`)
- Produces:
  - `createTask(bus, input)` (creates `DRAFT` task + step DAG with acyclicity validation + `step_dependency` rows)
  - `transitionTask(bus, input)` (enforces `assertTaskTransition`; `VERIFYING -> COMPLETED` verifies EVERY step in current plan is `SUCCEEDED` with `PASS` verdict)
  - `claimStep(bus, input)` (serializes under `company_guard`, checks dependencies `SUCCEEDED`, no competing unexpired active lease, creates/reuses `run`, creates `lease` with incremented `step.epoch` + `stop_epoch`, creates `wait_anchor` recording `anchor_sequence = company_guard.event_seq`, transitions `Step -> RUNNING`)
  - `submitStepOutcome(bus, input)` discriminated union (`kind: 'heartbeat' | 'checkpoint' | 'register_wait' | 'submit_result'`): validates active lease + matching `fencingEpoch` & `stopEpoch` + DB clock expiry; `register_wait` saves checkpoint + `wait_registration` (`EVENT` or `TIMER`), transitions `Step -> WAITING`, deactivates lease, AND **scans `outbox_event` (`stream_sequence > anchor_sequence`) inside the same transaction** so an already-arrived matching event wakes the step immediately (`PENDING -> CONSUMED`, `Step -> READY_TO_RESUME`)!
  - `wakeDueWaits(pool, companyId)` (matches pending `EVENT` waits against `outbox_event` and expired `TIMER` waits against DB `clock_timestamp()` inside `company_guard`, CAS `PENDING -> CONSUMED` exactly once, transitions `Step -> READY_TO_RESUME`)
  - `verifyStep(bus, input)` (enforces Separation of Duties `actor !== step_result.producer_principal_id`, transitions `Step` `VERIFYING -> SUCCEEDED | RETRY_READY | FAILED` with immutable evidence ref)

- [ ] **Step 1: Write failing PG16 concurrency & race tests `tests/integration/m1-tasks-leases-waits.test.ts`**
  - **SM-01 (Concurrent Claim)**: 2 workers invoke `claimStep` concurrently via `Promise.allSettled` → exactly 1 succeeds with active lease, 1 fails with `CONFLICT_CAS`/`RESOURCE_BUSY`.
  - **SM-02 (Wake Before Wait — Review Focus #2)**: worker gets `wait_anchor` from `claimStep`, a matching event is committed to `outbox_event` *before* worker calls `register_wait` → `register_wait` immediately detects the event, marks wait `CONSUMED`, transitions step to `READY_TO_RESUME`, and subsequent `wakeDueWaits` is a no-op (woken exactly once).
  - **SM-03 (Stale Lease / Fencing Epoch)**: after lease expiry + new worker re-claims with `epoch + 1`, old worker attempting `heartbeat` or `submit_result` with old epoch fails with `FENCING_EPOCH_STALE`.
  - **SM-07 (Self-Verification Denied)**: producer principal calling `verifyStep` on its own step fails with `SEPARATION_OF_DUTIES_VIOLATION`; independent verifier succeeds (`VERIFYING -> SUCCEEDED`) and allows `Task` `VERIFYING -> COMPLETED`.
  - **Timer Wake**: `register_wait` (`TIMER`, `deadlineMs = 50ms`) → after wait expires, `wakeDueWaits` transitions step to `READY_TO_RESUME` exactly once.
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement `tasks.ts`, `waits.ts`, export in `packages/kernel/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
- [ ] **Step 5: Commit** (`feat(kernel): implement Task/Run/Step state engine, lease fencing, and race-safe waits`)

---

### Task 4: Hierarchical Budget Ledger, Gateway Concurrency Slots, Provider Entitlements & Fair Queue

**Files:**
- Create: `packages/kernel/src/services/budget.ts`
- Create: `packages/kernel/src/services/quota-queue.ts`
- Modify: `packages/kernel/src/index.ts`
- Test: `tests/integration/m1-budget-and-quota.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `reserveFromEnvelope` / `delegateFromEnvelope` / `moveHeldToRisk` / `releaseReservationFromEnvelope` / `settleUsageOnEnvelope` / `assertEnvelopeConservation` / `selectFairQueuedTickets` / `countOccupiedRequestSlots` (`@opc/domain`)
- Produces:
  - `openEnvelope(bus, input)` & `delegateEnvelope(bus, input)` (enforces parent account/envelope capacity conservation, no negative free balance)
  - `reserveBudget(client, input)` & `releaseReservation(client, input)` & `moveReservationToRisk(client, input)`
  - `settleUsage(bus, input)` (unique `(company_id, provider_account, bill_line)`, supports immutable `correctionOf` adjustments, handles truthful overspend setting `net_overspend` + `frozen = true`, works after `StopCompany` or execution revocation via independent finance actor!)
  - `registerProviderAccount(bus, input)` & `addProviderLimitRule(bus, input)` (global unique `account_fingerprint`, explicit finite rolling/concurrency bounds)
  - `requestGatewaySlot(bus, input)` (atomic admission under `company_guard`: checks company `max_requests` AND all active provider account/deployment rules; grants immediately as `RESERVED` if available & queue empty, else enqueues `QUEUED` up to `max_queued` with `expires_at = min(request_deadline, now + max_wait_ms)` and returns `QUEUED`, or throws `RESOURCE_BUSY` if queue full; separates `dispatch_expires_at` on grant)
  - `markTicketHandoff(bus, input)` (re-verifies `dispatch_expires_at`, stop epoch, lease, active rules; marks `HANDOFF_MARKED` once; never re-dispatches historical receipt)
  - `releaseOrObserveTicket(bus, input)` (`UNKNOWN` stays occupied; `RELEASED` with evidence frees slot AND triggers fair queue grant `grantEligibleQueuedTickets` inside same tx, emitting `quota.request_ready` outbox signal)
  - `cancelQueuedTicket(bus, input)` (only `QUEUED` or un-handed-off `RESERVED` may cancel; `HANDOFF_MARKED`/`UNKNOWN` rejected)

- [ ] **Step 1: Write failing PG16 concurrency & accounting tests `tests/integration/m1-budget-and-quota.test.ts`**
  - **Last-dollar concurrency race (Review Focus #1)**: envelope `cap = 1_000_000n`; 2 concurrent reservations of `1_000_000n` → exactly 1 succeeds, 1 fails with `BUDGET_EXCEEDED`, `cap = free + delegated + held + risk + actual` holds.
  - **Truthful overspend & immutability**: reserve `500_000n` on `cap = 600_000n`, settle actual `900_000n` → succeeds truthfully, `free = 0n`, `net_overspend = 300_000n`, `frozen = true`, next reservation throws `BUDGET_EXCEEDED`, duplicate `bill_line` rejected, `correctionOf` appends negative adjustment row cleanly without mutating original row.
  - **5 agents / 3 concurrency slots & provider limit stress test**:
    - `maxRequests = 3`, `maxQueued = 10`; 5 concurrent requests → 3 `RESERVED`, 2 `QUEUED` (same agent issuing 2 requests consumes 2 slots);
    - Releasing 1 slot wakes next queued ticket by fair priority/aging/`queue_seq`;
    - Marking a ticket `UNKNOWN` keeps slot occupied (cannot be cancelled or freed without verified release evidence);
    - Provider account concurrency limit (`limit = 2`) blocks 3rd call to same provider even when company `maxRequests = 5`.
  - **Post-stop finance settlement**: after `StopCompany`, independent finance principal succeeds calling `settleUsage` for in-flight reservation while new `requestGatewaySlot` is rejected with `COMPANY_STOPPED`.
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement `budget.ts`, `quota-queue.ts`, export in `packages/kernel/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
- [ ] **Step 5: Commit** (`feat(kernel): implement hierarchical budget ledger, provider entitlements, and fair quota queue`)

---

### Task 5: External Action Linearization (`Prepare`/`Approve`/`Commit`/`ReconcileFact`) & Local Content-Addressed Artifact Store

**Files:**
- Create: `packages/kernel/src/services/actions.ts`
- Create: `packages/gateway/src/artifacts/local-artifact-store.ts`
- Modify: `packages/kernel/src/index.ts`, `packages/gateway/src/index.ts`
- Test: `tests/integration/m1-actions-and-stop.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `assertActionTransition` / `assertDispatchAttemptTransition` (`@opc/domain`), `canonicalizeJson` / `OpcError` (`@opc/shared`), `reserveBudget` / `moveReservationToRisk` (`@opc/kernel`)
- Produces:
  - `prepareAction(bus, input)` (computes server RFC 8785 `params_hash`, idempotent on `(company_id, capability_ref, business_key)` + same hash, throws `IDEMPOTENCY_CONFLICT` on hash mismatch)
  - `approveAction(bus, input)` (enforces `not_requester` SoD, binds exact `params_hash`, `remaining`, `expires_at`)
  - `commitAction(bus, input)` (under `company_guard`: checks active approval/lease/stop/budget/quota, decrements `approval.remaining`, creates `dispatch_attempt` `AUTHORIZED` + `action_intent` `DISPATCH_INTENT`, returns `ACCEPTED`)
  - `markAttemptHandoff(bus, input)` (checks `stop_epoch` + `lease`, persists `HANDOFF_MARKED` BEFORE any network call; rejects already-handed-off attempt so no double-dispatch)
  - `recordAttemptOutcome(bus, input)` (`EFFECT_CONFIRMED` / `UNKNOWN` / `NOT_SENT`; `UNKNOWN` moves reservation `held -> risk`)
  - `reconcileFact(bus, input)` (independent Reconciler with `not_producer` SoD, permitted after `StopCompany` & lease expiry; inserts immutable `external_effect` + `reconciliation`, resolves `UNKNOWN -> SUCCEEDED | FAILED | RETRY_READY`, never triggers new dispatch)
  - `class LocalArtifactStore` (`writeContent(companyId, logicalId, bytes)` -> `{ storageRef, contentHash, byteLength }`, `readVerified(storageRef, expectedContentHash)` re-verifying SHA-256 and rejecting traversal/symlinks) + `registerArtifact(bus, input)` binding `artifact_version` to `(company_id, task_id)`.

- [ ] **Step 1: Write failing PG16 & Artifact tests `tests/integration/m1-actions-and-stop.test.ts`**
  - Test `prepareAction` idempotency + hash-mismatch rejection.
  - Test **Self-Approval Denied**: requester calling `approveAction` fails with `SEPARATION_OF_DUTIES_VIOLATION`; independent approver succeeds; tampered `params_hash` rejected.
  - Test **Review Focus #3 (`UNKNOWN` + Reconciliation)**: `commitAction` → `markAttemptHandoff` → simulated network crash → `recordAttemptOutcome(UNKNOWN)` moves budget `held -> risk`, blocks blind second `commitAction`, and independent `reconcileFact` confirms external effect cleanly.
  - Test **`StopCompany` vs `CommitAction` Race (Review Focus #1)**: `stopCompany` committed concurrently with `commitAction` → any commit serialized after stop is rejected with `COMPANY_STOPPED`, while pre-stop `HANDOFF_MARKED` attempt is listed in stop inventory and can still be resolved via `reconcileFact`.
  - Test `LocalArtifactStore` writes, verifies SHA-256 on read, detects on-disk tampering (`VALIDATION_ERROR`), and rejects path traversal.
- [ ] **Step 2: Run test to verify RED**
- [ ] **Step 3: Implement `actions.ts` and `local-artifact-store.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
- [ ] **Step 5: Commit** (`feat(kernel,gateway): implement action linearization protocol and verified local artifact store`)

---

### Task 6: Real Gateway Adapters (`HttpModelGateway`, `ManagedMcpGateway`, `WebhookNotificationAdapter`)

**Files:**
- Create: `packages/gateway/src/model/http-model-gateway.ts`
- Create: `packages/gateway/src/mcp/managed-mcp-gateway.ts`
- Create: `packages/gateway/src/notifications/webhook-notifier.ts`
- Modify: `packages/gateway/src/index.ts`
- Test: `packages/gateway/test/http-model-gateway.test.ts`, `packages/gateway/test/managed-mcp-gateway.test.ts`, `packages/gateway/test/webhook-notifier.test.ts`

**Interfaces:**
- Consumes: `ModelGatewayPort`, `McpGatewayPort`, `SandboxRunnerPort` (`@opc/gateway`), `MicroUsd` / `nonNegativeMicroUsd` / `OpcError` (`@opc/shared`), `zod`
- Produces:
  - `class HttpModelGateway implements ModelGatewayPort`: OpenAI-compatible `/chat/completions` streaming SSE client (`stream: true`, `stream_options: { include_usage: true }`), exact `BigInt` micro-USD cost calculation from `ModelPricing { inputMicroUsdPerMillion: bigint; outputMicroUsdPerMillion: bigint }` (ceiling division, zero float!), guards `"error": null` vs non-null SSE errors, respects `AbortSignal` & timeout, throws `OpcError('UNKNOWN_EXTERNAL_EFFECT')` if socket drops after partial content was streamed.
  - `class ManagedMcpGateway implements McpGatewayPort`: registers typed tools (`{ name, description, inputSchema: ZodType, sideEffect: 'read' | 'write', execute }`), validates inputs with Zod, enforces `timeoutMs` & `AbortSignal`, ships built-in deterministic T0 `text.dedupe_lines` tool + optional `DockerSandboxRunner` bridge tool.
  - `class WebhookNotificationAdapter`: formats & POSTs signed JSON payloads (`approval_requested`, `company_stopped`, `budget_frozen`, `alert_summary`) with formatters for `'generic' | 'feishu' | 'telegram' | 'slack'`, bounded timeout, and non-throwing delivery receipt `{ delivered: boolean; statusCode?: number; error?: string }`.

- [ ] **Step 1: Write failing loopback HTTP/MCP/Webhook tests**
  - `http-model-gateway.test.ts`: spins up local `node:http` SSE server (100% offline!) testing: normal multi-chunk SSE stream + exact `BigInt` micro-USD pricing, `"error": null` normal chunk tolerance, SSE `{"error": ...}` rejection, socket drop mid-stream throwing `OpcError('UNKNOWN_EXTERNAL_EFFECT')`, and `AbortSignal` cancellation.
  - `managed-mcp-gateway.test.ts`: tests Zod schema rejection on malformed args, T0 `text.dedupe_lines`, timeout cancellation, and unknown tool rejection.
  - `webhook-notifier.test.ts`: spins up local `node:http` receiver verifying `generic`/`feishu`/`telegram`/`slack` payload formatting, HMAC-SHA256 signature header when secret provided, and clean timeout failure receipt.
- [ ] **Step 2: Run tests to verify RED**
- [ ] **Step 3: Implement `http-model-gateway.ts`, `managed-mcp-gateway.ts`, `webhook-notifier.ts` and export from `packages/gateway/src/index.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
- [ ] **Step 5: Commit** (`feat(gateway): implement streaming HttpModelGateway, ManagedMcpGateway, and WebhookNotificationAdapter`)

---

### Task 7: `@opc/runtime` — Trustworthy Harness, 8-Layer Context Assembler, Loop Detector, Checkpoint Recovery & Static Profile Router

**Files:**
- Create: `packages/runtime/package.json`, `packages/runtime/tsconfig.json`, `packages/runtime/vitest.config.ts`
- Modify: `tsconfig.json`, `tsconfig.test.json` (add `./packages/runtime` reference & `@opc/runtime` path)
- Create: `packages/runtime/src/{index.ts, context-assembler.ts, structured-output.ts, loop-detector.ts, profile-router.ts, harness.ts}`
- Test: `packages/runtime/test/runtime-guards.test.ts`, `packages/runtime/test/harness.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain`, Kernel command ports (`CommandBus` / `tasks` / `quota-queue` / `actions` / `budget` via narrow `RuntimeKernelPort` interface — ZERO direct `pg` import in `@opc/runtime`!), `ModelGatewayPort`, `McpGatewayPort`, `LocalArtifactStore`
- Produces:
  - `assembleEightLayerContext(input: ContextAssemblyInput): ContextSnapshot` (layers 1–4 non-droppable: constitution/policy, goal/acceptance, task contract, reserved output tokens; layers 5–8 progressively trimmed: working state, evidence refs, episodic history, scratch; fails closed if non-droppable anchors exceed `maxContextTokens`!)
  - `parseStructuredWithRepair<T>(schema: ZodType<T>, invoke: ..., maxRetries: number): Promise<T>`
  - `class LoopDetector` (`record(actionSignature: string): { looped: boolean; reason?: string }` detecting `>= 3` identical consecutive signatures OR `A-B-A-B` 2-cycle oscillation)
  - `selectStaticExecutionProfile(input: ProfileSelectionInput): ExecutionProfileSelection` (hard-filters policy/data-scope/budget/tier, chooses lowest expected `MicroUsd` total cost meeting quality floor; returns `T0` deterministic profile when `tier === 'T0'`, throws `OpcError('VALIDATION_ERROR', 'NO_FEASIBLE_PROFILE')` if none qualify — never silently downgrades quality!)
  - `class AgentHarness` (`executeStep(stepRef)`): claims step, loads checkpoint if present, routes profile (T0 executes MCP/deterministic function with **zero LLM calls**; T1–T5 runs finite step loop bounded by `maxIterations`, `LoopDetector`, `assembleEightLayerContext`, Kernel gateway slot tickets, and Action protocol for side effects), stores output via `LocalArtifactStore`, submits `SubmitStepOutcome('submit_result')`, cleanly checkpoints on `WAITING`/preemption.

- [ ] **Step 1: Add `@opc/runtime` package skeleton + write failing tests (`runtime-guards.test.ts` & `harness.test.ts` — Review Focus #4)**
  - Test `assembleEightLayerContext` keeps all 4 anchor layers intact while trimming layer 7/8 history when near budget, and throws `VALIDATION_ERROR` if anchors alone exceed `maxContextTokens`.
  - Test `parseStructuredWithRepair` succeeds on retry after 1 malformed JSON response and fails cleanly after `maxRetries`.
  - Test `LoopDetector` halts 3 identical calls and halts `A -> B -> A -> B` oscillation.
  - Test `selectStaticExecutionProfile` picks T0 with 0 model cost, filters out disallowed data-region/over-budget profiles, and throws `NO_FEASIBLE_PROFILE` rather than downgrading below quality floor.
  - Test `AgentHarness`: runs T0 task with 0 model calls, runs T2 model task through mock/loopback provider, halts runaway loop deterministically, and resumes cleanly from Checkpoint after simulated worker crash without re-executing a completed step.
- [ ] **Step 2: Run `pnpm install` and test to verify RED**
- [ ] **Step 3: Implement all 5 `@opc/runtime` modules and verify zero `pg` import in `packages/runtime`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
- [ ] **Step 5: Commit** (`feat(runtime): add trustworthy AgentHarness, 8-layer context assembler, loop detector, and profile router`)

---

### Task 8: Runnable Monolith Server (`apps/server`), `opc` CLI (`apps/cli`) & React Founder Console v0.1 (`apps/console`)

**Files:**
- Create: `apps/server/{package.json, tsconfig.json, vitest.config.ts, src/{index.ts, app.ts, auth.ts, routes.ts}}`
- Create: `apps/cli/{package.json, tsconfig.json, src/{index.ts, cli.ts}}`
- Create: `apps/console/{package.json, tsconfig.json, vite.config.ts, index.html, src/{main.tsx, App.tsx, api.ts, styles.css}}`
- Modify: `tsconfig.json`, `tsconfig.test.json`, root `package.json` (add `build:console`, `dev:server`, `opc` scripts)
- Test: `tests/integration/m1-server-and-cli.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, `@opc/runtime`, `fastify`, `react`, `react-dom`, `vite`
- Produces:
  - `createOpcServer(deps): FastifyInstance` with bearer token authentication (SHA-256 lookup against `opc.api_token` — never trusts client-supplied `principalId`/`companyId` headers!), exposing:
    - `GET /api/health`
    - `GET /api/overview` (tasks, budget accounts & envelopes, headcount/concurrency/queue live counts, stop state)
    - `POST /api/tasks`, `POST /api/tasks/:id/transition`, `POST /api/steps/:id/verify`
    - `GET /api/approvals/pending`, `POST /api/approvals/:id/approve` (enforces SoD!)
    - `PUT /api/quota`, `POST /api/company/stop`, `POST /api/company/rearm`
    - `GET /api/events/stream` (authorized SSE projection stream)
    - Serves built `apps/console/dist` static bundle at `/` when present.
  - `runCli(argv, deps)`: `opc init`, `opc quota show`, `opc quota set`, `opc task create`, `opc stop`, `opc rearm`.
  - **Founder Console v0.1 (`apps/console`)**: crisp React TypeScript SPA showing: Company Status & Big Red Stop/Rearm control, 4 separated Quota counters (Headcount / Running / Occupied Slots / Queued), Budget Ledger (`cap / free / held / risk / actual / netOverspend`), Task & Step table, and Pending Approval cards displaying `params_hash`, target, requester, and Approve button.

- [ ] **Step 1: Scaffold `apps/{server,cli,console}` + write failing integration tests `tests/integration/m1-server-and-cli.test.ts` (Review Focus #5)**
  - Test unauthenticated request returns `401 UNAUTHORIZED`; forged `x-company-id` / `x-principal-id` headers are ignored.
  - Test `runCli(['init', ...])` bootstraps company + outputs founder token; `runCli(['quota', 'set', ...])` updates limits via CAS; `runCli(['stop', ...])` / `runCli(['rearm', ...])` work cleanly.
  - Test HTTP `POST /api/approvals/:id/approve` returns `403 SEPARATION_OF_DUTIES_VIOLATION` when called with requester's bearer token, and `200` when called with founder's bearer token.
  - Test `POST /api/company/stop` blocks subsequent `POST /api/tasks` mutations (`409 COMPANY_STOPPED`) and reflects `stopped: true` in `GET /api/overview`.
  - Test `pnpm --filter @opc/console build` produces a clean static bundle with 0 errors.
- [ ] **Step 2: Run `pnpm install` and test to verify RED**
- [ ] **Step 3: Implement `apps/server`, `apps/cli`, and `apps/console`**
- [ ] **Step 4: Run `pnpm --filter @opc/console build`, `pnpm typecheck`, and integration tests to verify GREEN**
- [ ] **Step 5: Commit** (`feat(apps): add Fastify API server, opc CLI, and React Founder Console v0.1`)

---

### Task 9: Phase 1 End-to-End Acceptance Suite (Vertical Slices 1 & 2 + All 9 Mandatory Negative Gates)

**Files:**
- Create: `tests/e2e/phase-1-acceptance.test.ts`

**Interfaces:**
- Consumes: Full wired monolith (`apps/server`, `apps/cli`, `@opc/runtime` `AgentHarness`, `@opc/kernel`, `@opc/gateway` `HttpModelGateway` + `ManagedMcpGateway` + `LocalArtifactStore` + `WebhookNotificationAdapter`) against real PostgreSQL 16 (`withIsolatedTestDb`).
- Produces: Executable end-to-end Phase 1 exit proof covering every single M1 acceptance criterion from the approved Master Plan.

- [ ] **Step 1: Write `tests/e2e/phase-1-acceptance.test.ts` covering both vertical slices end-to-end**
  - **Vertical Slice 1 (Zero-Cost T0 Deterministic Closure)**:
    - `opc init` seeds company, founder, verifier, and T0 worker + quota (`maxAgents=5, maxRequests=3, maxQueued=10, maxWaitMs=5000`);
    - `CreateTask` (`alpha\nbeta\nalpha\n` dedupe) → `DRAFT -> READY` → `AgentHarness` runs T0 profile via `ManagedMcpGateway` (`text.dedupe_lines`, **0 LLM calls**, **0n MicroUsd model cost**) → `LocalArtifactStore` commits exact `alpha\nbeta\n` bytes with verified SHA-256 → independent Verifier calls `POST /api/steps/:id/verify` (`PASS`) → `Task COMPLETED` → duplicate idempotency key replays safely, mutated params rejected (`IDEMPOTENCY_CONFLICT`).
  - **Vertical Slice 2 (Authorized Streaming Model + Human Approval + Webhook + Settlement Closure)**:
    - Loopback `node:http` SSE model server + loopback `node:http` Webhook receiver;
    - `AgentHarness` runs T2 model step through Kernel quota ticket + `HttpModelGateway` (streaming chunks + exact usage tokens) → prepares external side-effect Action → Webhook receives signed `approval_requested` notification → requester self-approval fails (`403`), Founder approves via HTTP API (`200`) → `CommitAction` + `HANDOFF_MARKED` + simulated external execution + `ReconcileFact` → `SettleUsage` posts exact `BigInt` micro-USD matching streamed usage → independent Verifier `PASS` → `Task COMPLETED`, envelope conservation verified.
  - **Crash-Recovery E2E Check**:
    - Worker checkpoints mid-run, simulates crash/lease expiry, fresh worker resumes from checkpoint under new fencing epoch and finishes without duplicating the already-confirmed Action!
- [ ] **Step 2: Run full Phase 1 verification (`pnpm typecheck && pnpm --filter @opc/console build && pnpm test`)**
  - Expected: All unit, PG16 integration, Docker sandbox security, server/CLI, and E2E acceptance suites PASS with zero warnings and zero orphan containers.
- [ ] **Step 3: Commit** (`test(e2e): add Phase 1 end-to-end vertical slice and acceptance suite`)

---

## Phase 1 Exit Checklist (Gate to Phase 2)

- [ ] `pnpm typecheck` (source + test strict TS) passes with 0 errors.
- [ ] `pnpm --filter @opc/console build` builds Founder Console v0.1 cleanly.
- [ ] `pnpm test` passes 100% offline (unit + live PG16 concurrency/fault + live Docker sandbox + loopback HTTP/Webhook + E2E Vertical Slices 1 & 2) with 0 warnings and 0 orphan containers.
- [ ] All 9 mandatory Phase 1 concurrency/security/fault negative gates green on real PG16.
- [ ] Ready for Phase 2 (M2 Recursive Organization, LCA Routing & Dynamic HR/Compiler).
