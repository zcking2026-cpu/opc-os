# OPC OS Phase 2 (M2 Recursive Organization, LCA Routing, Mailbox/Handoff, Dynamic HR/Compiler & Console v0.2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver OPC OS v0.2 (M2) — recursive acyclic organization tree with single-root concurrency safety, LCA cross-department routing & `DataReleaseGate` anti-confused-deputy verification, service directory & Goal/Plan revisioning, immutable persistent Mailbox + two-party responsibility handoff + shared consumer subscriptions, Dynamic HR + Blueprint + deterministic Compiler + Evolution Firewall + 7-blocker safe agent retirement, and Founder Console v0.2, verified end-to-end against real PostgreSQL 16 and all M2 negative gates (`G17`, `FT-10..12`).

**Architecture:** Extends the Phase 1 modular TypeScript monolith by adding the new `@opc/org` workspace package (strictly depending on `@opc/shared`, `@opc/domain`, and `@opc/kernel`) backed by incremental migration `migrations/0002_m2_org_and_hr.sql`. All M2 mutations flow through `@opc/kernel`'s `CommandBus` (`RouteOrgRequest`, `ManageAgentLifecycle`, `PublishCapability`, `QueryAuthorizedView`) under `opc.company_guard` `SELECT ... FOR UPDATE`, preserving canonical PostgreSQL lock order, RFC 8785 idempotency, Separation of Duties, and immutable audit/outbox lineage.

**Tech Stack:** Node.js 24.x (floor >= 22), pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Fastify 5.x, React 19 + Vite 6 (Founder Console v0.2).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md)

## Global Constraints

- Node.js >= 22 LTS; TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `verbatimModuleSyntax: true`, zero `any`; `pnpm typecheck` MUST verify BOTH `tsc -b` and `tsc -p tsconfig.test.json --noEmit`, and `pnpm --filter @opc/console build` verifies `@opc/console`.
- All monetary values MUST use `BigInt` micro-USD (`MicroUsd`, 1 USD = `1_000_000n`) in TS and `bigint` in PostgreSQL; zero binary floating-point arithmetic for budgets, caps, or billing.
- Every persisted domain table MUST carry `company_id UUID NOT NULL` with composite tenant-scoped foreign keys; Phase 2 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
- Keep `@opc/domain`'s 18 converged `CoreCommandName` catalog frozen; M2 operations execute through `RouteOrgRequest`, `ManageAgentLifecycle`, `PublishCapability`, and `QueryAuthorizedView` via `CommandBus` (with sub-operation discriminator in canonical payload + per-operation SoD/authorization checks).
- Canonical PostgreSQL lock order under `opc.company_guard` (`FOR UPDATE`) MUST be preserved: `company_guard` → `organization` (sorted ascending by `id`) → `agent_quota_policy` → `provider_account`/`provider_limit_rule` → `budget_account` → `envelope` → `task` → `goal_version`/`plan_version` → `run`/`step`/`lease` → `agent_request_ticket` → `approval` → `action_intent`/`dispatch_attempt` → `reservation`/`usage_entry` → `org_route_record`/`agent_message`/`mailbox_receipt`/`handoff_record`/`consumer_subscription`/`agent_blueprint_version`/`agent_manifest_version`.
- Separation of Duties & Evolution Firewall:
  - Blueprint/Manifest lifecycle requires 3 distinct principals (`authorPrincipalId` ≠ `reviewerPrincipalId`, `evaluatorPrincipalId` ≠ `authorPrincipalId`/`compilerPrincipalId`, `releaseApproverPrincipalId` ≠ `authorPrincipalId`/`compilerPrincipalId`/`evaluatorPrincipalId`).
  - Evolution Firewall MUST deterministically reject any candidate touching protected domains (`kernel`, `authz_policy`, `budget_ledger`, `verifier_rubric`, `holdout_dataset`, `stop_recovery`, `evolution_firewall`).
  - Compiler MUST NEVER auto-grant missing permissions (`FORBIDDEN` fail-closed).
  - HR CANNOT raise `max_agents` or `max_requests` and CANNOT self-authorize.
- `packages/runtime` MUST retain zero `pg` or `@opc/kernel` imports; `packages/domain` MUST retain zero IO or DB dependencies.
- Default `pnpm test` MUST remain 100% offline with zero external network calls, zero stray warnings, and zero orphan Docker containers.

## Review Focus

1. **Concurrent org cycle & reparenting race (`FT-11`, `AC-ORG-001`)**: two concurrent `reparentOrganization` transactions attempting `A -> B` and `B -> A` MUST serialize cleanly under `company_guard` + canonical UUID org locks so at least one fails (`VALIDATION_ERROR`), never creating a cycle or a second root, and mid-flight reparenting MUST trigger `recomputeOrgRoute` (`route_version + 1`) without erasing history or dropping tasks — pinned in **Tasks 3 & 4**.
2. **Confused-deputy cross-org data return & direct-call bypass (`FT-10`, `AC-ORG-002..005`)**: direct cross-org calls without an active `direct_call_policy` MUST fail closed; `ProjectMembership` MUST confer zero implicit org/data permissions; and `releaseCrossOrgResult` MUST enforce `DataReleaseGate` on `sourcePrincipal`, `return_to`, `data_return_scope`, `purpose`, and live grants/revocation so privileged Engineering cannot leak restricted data back to unprivileged Media — pinned in **Tasks 1, 3 & 4**.
3. **Mailbox `ACK` vs `RESULT`, two-party handoff lease fencing, & shared consumer detach (`FT-12`, `DIST-02`, `RCX-03`)**: `acknowledgeMailboxMessage` MUST NEVER complete a task; expired/rejected handoff MUST keep `old_owner` accountable (zero ownerless window); `commitHandoff` MUST atomically fence old active leases so stale writes fail `FENCING_EPOCH_STALE`; and detaching one consumer on a shared producer task MUST leave remaining active consumers unaffected — pinned in **Task 5**.
4. **HR / Compiler self-authorization, Evolution Firewall bypass, & headcount overflow (`G17`, `AC-M06`, `QTA-G01`)**: candidates touching protected domains MUST fail closed; self-review / self-evaluate / self-activate MUST fail `SEPARATION_OF_DUTIES_VIOLATION`; missing grants at compile MUST fail `FORBIDDEN` without auto-granting; and concurrent `startManifestTrial` calls racing for the last `max_agents` seat MUST serialize cleanly with `SUSPENDED`/`QUARANTINED`/`TRIAL` occupying headcount — pinned in **Tasks 1 & 6**.
5. **Unsafe agent retirement & post-retirement settlement (`AC-HR-002`, `PROD-07`, `XI-02`)**: retiring an agent with active leases, in-flight gateway tickets / `UNKNOWN` actions, open tasks/commitments, unsettled costs, active consumers, un-transferred responsibilities, or unknown dependencies MUST fail with structured blocker details listing exact blocker categories; `RETIRED` principals MUST NEVER resurrect (`protect_quota_principal` trigger); and independent finance/reconciler `SettleUsage`/`ReconcileFact` MUST still succeed after retirement — pinned in **Tasks 2 & 6**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0002_m2_org_and_hr.sql                          # M2 authoritative PG16 schema + triggers + SoD CHECKs
├── packages/
│   ├── shared/src/ids.ts                               # + M2 Branded UUIDs
│   ├── domain/
│   │   ├── src/
│   │   │   ├── index.ts                                # + exports for org-tree & org-lifecycle
│   │   │   ├── org-tree.ts                             # Pure tree/cycle/LCA routing & DataReleaseGate
│   │   │   └── org-lifecycle.ts                        # M2 state machines, Evolution Firewall & 7-blocker retirement
│   │   └── test/
│   │       ├── org-tree.test.ts
│   │       └── org-lifecycle.test.ts
│   └── org/                                            # NEW workspace package @opc/org
│       ├── package.json, tsconfig.json, vitest.config.ts
│       └── src/
│           ├── index.ts
│           ├── org-tree.ts                             # Org CRUD, reparent CAS, directory, direct-call policy, blueprint install
│           ├── lca-router.ts                           # RouteOrgRequest, recomputeOrgRoute, DataReleaseGate, Goal/Plan revisions
│           ├── mailbox-handoff.ts                      # Immutable Mailbox, Prepare/Accept/CommitHandoff, ConsumerSubscription
│           └── hr-compiler.ts                          # Propose/Review/Compile/Eval/Trial/Activate/Revoke & Safe Retirement
├── apps/
│   ├── server/src/
│   │   ├── org-routes.ts                               # M2 REST routes (/api/org/*, /api/mailbox/*, /api/handoffs/*, /api/hr/*)
│   │   └── routes.ts                                   # Wires registerOrgRoutes
│   ├── cli/src/cli.ts                                  # + opc org {install-blueprint,tree,route} & opc hr retire
│   └── console/src/{api.ts, App.tsx, styles.css}       # Founder Console v0.2 (Org/Services, Routes/Handoffs, HR/Lifecycle tabs)
└── tests/
    ├── integration/
    │   ├── m2-schema.test.ts
    │   ├── m2-org-tree-and-directory.test.ts
    │   ├── m2-lca-routing-and-plans.test.ts
    │   ├── m2-mailbox-and-handoff.test.ts
    │   ├── m2-hr-compiler-and-retirement.test.ts
    │   └── m2-server-and-cli.test.ts
    └── e2e/
        └── phase-2-acceptance.test.ts                  # Full M2 Exit Proof (G17, FT-10..12)
```

---

### Task 1: M2 Shared Branded IDs & Pure Domain Algorithms (`@opc/shared` + `@opc/domain`)

**Files:**
- Modify: `packages/shared/src/ids.ts`
- Create: `packages/domain/src/org-tree.ts`
- Create: `packages/domain/src/org-lifecycle.ts`
- Modify: `packages/domain/src/index.ts`
- Test: `packages/domain/test/org-tree.test.ts`
- Test: `packages/domain/test/org-lifecycle.test.ts`

**Interfaces:**
- Consumes: `OpcError`, `MicroUsd`, `BrandId`, `CompanyId`, `OrgId`, `PrincipalId`, `TaskId` from `@opc/shared`; `AgentLifecycle`, `TrustedGrant` from `@opc/domain`.
- Produces:
  - `@opc/shared`: `ServiceContractId`, `OrgRouteId`, `MessageId`, `HandoffId`, `BlueprintId`, `ManifestId`, `GoalVersionId`, `PlanVersionId`, `SubscriptionId` (types, Zod schemas, constructors).
  - `@opc/domain/org-tree`:
    - `validateOrgTreeSnapshot(nodes: readonly OrgTreeNode[]): { rootOrgId: OrgId }` (enforces single root, <= 4096 nodes, no missing parent, no cycle, same company).
    - `computeOrgLcaRoute(input: ComputeOrgLcaRouteInput): ComputedOrgRoute` (returns `lcaOrgId`, ordered `hops: readonly OrgId[]`, `hopCount`, `directCallUsed`; enforces `maxHops`, `maxDepth`, loop detection on repeated `(orgId, purpose)`, non-decreasing hop/depth, default-denied direct cross-org calls unless explicit `directCallPolicy` permits within `maxCostMicroUsd`).
    - `evaluateDataReleaseGate(input: DataReleaseGateInput): DataReleaseGateDecision` (checks active non-revoked source principal, matching `returnToOrgId`, `purpose`, `dataReturnScope` allowlist subset, live source grants, and authoritative source status).
  - `@opc/domain/org-lifecycle`:
    - Frozen enums & transition guards: `ORG_STATUSES` / `assertOrgStatusTransition`, `TASK_PROTOCOL_MESSAGE_TYPES` (exact 11: `DELEGATE`, `TRANSFER`, `REQUEST`, `ESCALATE`, `RESOURCE`, `RECRUIT`, `APPROVAL`, `PROPOSAL`, `RESULT`, `EVENT`, `CANCEL`), `MAILBOX_RECEIPT_STATUSES` / `assertMailboxReceiptTransition`, `HANDOFF_STATUSES` / `assertHandoffTransition`, `CONSUMER_SUBSCRIPTION_STATUSES` / `assertConsumerSubscriptionTransition`, `GOAL_VERSION_STATUSES` / `assertGoalVersionTransition`, `PLAN_VERSION_STATUSES` / `assertPlanVersionTransition`, `BLUEPRINT_STATUSES` / `assertBlueprintTransition`, `MANIFEST_STATUSES` / `assertManifestTransition`, `assertAgentLifecycleTransition`.
    - `PROTECTED_EVOLUTION_DOMAINS = ['kernel', 'authz_policy', 'budget_ledger', 'verifier_rubric', 'holdout_dataset', 'stop_recovery', 'evolution_firewall'] as const`.
    - `evaluateEvolutionFirewall(input: EvolutionFirewallInput): EvolutionFirewallDecision` (fails closed if any touched domain intersects protected domains or if 3-domain SoD is violated).
    - `evaluateRetirementReadiness(blockers: RetirementBlockerCounts): RetirementReadinessResult` (evaluates all 7 categories: `activeConsumers`, `unresolvedEffects`, `openObligations`, `unreleasedResources`, `unsettledCosts`, `untransferredResponsibilities`, `unknownDependencies`; returns `{ ready: boolean; blockingCategories: readonly RetirementBlockerCategory[]; totalBlockers: number }`).

- [ ] **Step 1: Write failing unit tests `packages/domain/test/org-tree.test.ts` and `packages/domain/test/org-lifecycle.test.ts`**
  - Test single-root validation, missing parent, self-loop, 3-node cycle, multi-root rejection.
  - Test 3-level LCA route (`Media -> Executive (LCA) -> Engineering`), same-org local route, direct-call denied by default vs permitted under active policy & cost cap, `maxHops` / `maxDepth` overflow, repeated `(orgId, purpose)` loop rejection.
  - Test `evaluateDataReleaseGate` denying confused-deputy restricted-scope return, revoked source grant, or mismatched `returnToOrgId`.
  - Test every M2 state machine legal & illegal transitions (including `RETIRED` terminal irreversibility, `REVOKED` manifest emergency transitions, `ACKNOWLEDGED` != `PROCESSED`).
  - Test `evaluateEvolutionFirewall` rejecting every protected domain and self-review/self-eval/self-approve SoD violations.
  - Test `evaluateRetirementReadiness` returning `ready: false` whenever any of the 7 blocker categories > 0, and `ready: true` only when all 7 are `0`.
- [ ] **Step 2: Run tests to verify RED**
  - Run: `pnpm vitest run packages/domain/test/org-tree.test.ts packages/domain/test/org-lifecycle.test.ts` → FAIL (modules not found).
- [ ] **Step 3: Implement M2 IDs in `packages/shared/src/ids.ts` and domain modules in `packages/domain/src/{org-tree.ts, org-lifecycle.ts, index.ts}`**
  - Zero IO, zero `any`, strict TS, pure deterministic functions.
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run packages/domain/test/org-tree.test.ts packages/domain/test/org-lifecycle.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(domain): add M2 org tree LCA routing, DataReleaseGate, lifecycle state machines, and Evolution Firewall"`

---

### Task 2: M2 Authoritative PostgreSQL 16 Schema (`migrations/0002_m2_org_and_hr.sql`) & Constraint Verification

**Files:**
- Create: `migrations/0002_m2_org_and_hr.sql`
- Test: `tests/integration/m2-schema.test.ts`

**Interfaces:**
- Consumes: `migrations/0000_phase0_meta.sql`, `migrations/0001_m1_kernel.sql`, `withIsolatedTestDb` / `runMigrations` from `@opc/kernel`.
- Produces: Idempotent PG16 DDL in schema `opc`:
  - Hardening queued from Phase 1: `chk_step_result_non_pending_verifier` (`verdict = 'PENDING' OR verifier_principal_id IS NOT NULL`) and `opc.protect_quota_principal()` trigger on `opc.principal` forbidding `kind` mutation and forbidding leaving `agent_lifecycle = 'RETIRED'`.
  - Additive columns on `opc.organization`: `owner_principal_id`, `mandate`, `policy_ref`, `budget_envelope_id`, `updated_at` (with composite tenant FKs).
  - Additive column on `opc.task`: `owner_principal_id uuid` (composite FK `(company_id, owner_principal_id) REFERENCES opc.principal(company_id, id)`, backfilled from `created_by_principal_id` where null, enabling accountable two-party `handoff_record` ownership transfers while remaining 100% backward-compatible with Phase 1 `createTask`).
  - Organization & Service Directory: `opc.project_membership`, `opc.service_contract` (`UNIQUE (company_id, capability_ref, version)`), `opc.direct_call_policy`.
  - Goal/Plan & Routing: `opc.goal_version` (SoD `reviewer <> proposer`), `opc.plan_version` (partial unique `WHERE status = 'ACTIVE'` per `(company_id, task_id)` + SoD `validator <> proposer`), `opc.org_route_record` (immutable via `opc.protect_immutable_fact()`, `UNIQUE (company_id, task_id, route_version)`).
  - Mailbox, Handoff & Shared Consumers:
    - `opc.agent_message` (immutable via `opc.protect_immutable_fact()`, 11-type CHECK, `UNIQUE (company_id, sender_id, idempotency_key)`, 64-hex `payload_hash`/`request_hash`, `expires_at > created_at`, `causation_id IS NULL OR causation_id <> id`).
    - `opc.mailbox_receipt` (`UNIQUE (company_id, message_id, recipient_id)`, FK `(company_id, message_id, recipient_id)`, terminal states require non-null `result_ref`).
    - `opc.handoff_record` (`old_owner_id <> new_owner_id`, `expires_at > created_at`, partial unique `uq_handoff_one_open` `WHERE state IN ('PROPOSED', 'ACCEPTED')` on `(company_id, task_id)`).
    - `opc.consumer_subscription` (`state IN ('ACTIVE', 'DETACHED', 'SATISFIED')`, partial unique active subscription per `(company_id, producer_task_id, consumer_task_id)`).
  - Dynamic HR, Blueprint & Compiler:
    - `opc.agent_blueprint_version` (`UNIQUE (company_id, blueprint_key, version_num)`, SQL SoD `reviewer_principal_id IS NULL OR reviewer_principal_id <> author_principal_id`).
    - `opc.agent_manifest_version` (`UNIQUE (company_id, manifest_key, version_num)`, 64-hex `content_hash`, SQL SoD checks: `evaluator <> compiler`, `release_approver <> compiler`, `release_approver <> evaluator`).
    - `opc.agent_instance_binding` (tracks active pinned manifest bindings per agent principal with `revoked_at`, partial unique active binding per `(company_id, principal_id)`).

- [ ] **Step 1: Write failing PG16 integration test `tests/integration/m2-schema.test.ts`**
  - Verify `0000 + 0001 + 0002` apply cleanly, re-apply idempotently, every new table carries `company_id NOT NULL` and zero RLS.
  - Verify `opc.protect_quota_principal()` blocks `UPDATE opc.principal SET kind = 'service'` on an agent and blocks resurrecting `agent_lifecycle = 'RETIRED' -> 'ACTIVE'`.
  - Verify `opc.agent_message` rejects `UPDATE`/`DELETE` (immutable trigger) and invalid message types.
  - Verify `opc.handoff_record` rejects self-handoff (`old_owner_id = new_owner_id`) and rejects a second concurrent open handoff (`PROPOSED`/`ACCEPTED`) on the same `(company_id, task_id)`.
  - Verify `opc.plan_version` rejects two concurrent `ACTIVE` plans on the same `(company_id, task_id)`.
  - Verify `opc.agent_blueprint_version` and `opc.agent_manifest_version` enforce SQL SoD CHECKs (`reviewer <> author`, `evaluator <> compiler`, `release_approver <> compiler/evaluator`).
  - Verify `opc.step_result` rejects `verdict = 'PASS'` with `verifier_principal_id IS NULL`.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m2-schema.test.ts` → FAIL (`0002_m2_org_and_hr.sql` missing).
- [ ] **Step 3: Author `migrations/0002_m2_org_and_hr.sql`**
  - Clean, well-indexed, idempotent PostgreSQL 16 DDL matching all Phase 1 conventions.
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m2-schema.test.ts tests/integration/db-harness.test.ts tests/integration/m1-schema.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(kernel): add M2 PostgreSQL schema migration 0002 for org, mailbox, handoff, and HR compiler"`

---

### Task 3: `@opc/org` Package Scaffold, Recursive Org Tree, Service Directory & Blueprint Installer

**Files:**
- Create: `packages/org/package.json`
- Create: `packages/org/tsconfig.json`
- Create: `packages/org/vitest.config.ts`
- Create: `packages/org/src/org-tree.ts`
- Create: `packages/org/src/index.ts`
- Modify: `tsconfig.json`, `tsconfig.test.json`, `vitest.config.ts` (wire `@opc/org`)
- Test: `tests/integration/m2-org-tree-and-directory.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `appendAuditLog`, `appendOutboxEvent`, `createPrincipal`, `openEnvelope`, `delegateEnvelope` from `@opc/kernel`; `validateOrgTreeSnapshot`, `assertOrgStatusTransition` from `@opc/domain`.
- Produces (`@opc/org`):
  - `createOrganization(bus, input)` (`RouteOrgRequest` / org administration under `company_guard` lock; requires existing active parent org; never allows creating a 2nd root).
  - `reparentOrganization(bus, input)` (locks `company_guard` → all company org rows in ascending `id` order; validates CAS `expectedVersion`, single-root & acyclicity via `validateOrgTreeSnapshot`; updates `parent_org_id`, increments `version`, appends `org.reparented` outbox event).
  - `transitionOrganizationStatus(bus, input)` (`ACTIVE <-> SUSPENDED`, `SUSPENDED -> RETIRED`; retiring blocks with structured error if active child orgs, non-terminal tasks assigned to org principals, active service contracts, or non-retired agents remain in the org).
  - `getOrgTree(bus, input)` (`QueryAuthorizedView`: returns company org tree nodes with parent links, version, status, mandate, owner, and envelope refs).
  - `registerServiceContract(bus, input)` (`PublishCapability`), `listServiceContracts(bus, input)` (`QueryAuthorizedView`), `setDirectCallPolicy(bus, input)` (`RouteOrgRequest` admin policy).
  - `addProjectMembership(bus, input)` (`RouteOrgRequest`: records matrix project membership in `opc.project_membership` WITHOUT inserting any row into `opc.grant_record`!).
  - `installInitialOrgBlueprint(bus, input)` (atomically installs the M2 6-department blueprint under root: `Executive` (root or top child), `Media`, `Engineering`, `HR`, `Finance`, `Audit`, explicitly strips any untrusted `sourceSecrets` / `sourceGrants` present in the input blueprint payload, records sanitized install audit/outbox event, and returns created org map + stripped count).

- [ ] **Step 1: Write failing PG16 integration test `tests/integration/m2-org-tree-and-directory.test.ts`**
  - Verify `installInitialOrgBlueprint` creates all 6 M2 departments (`Executive`, `Media`, `Engineering`, `HR`, `Finance`, `Audit`), strips injected `sourceSecrets`/`sourceGrants`, and replays idempotently.
  - **Review Focus #1**: dual-connection concurrent `reparentOrganization` race attempting `A -> B` and `B -> A` simultaneously on real PG16 — assert exactly 1 succeeds and 1 fails (`VALIDATION_ERROR` or `CONFLICT_CAS`), resulting tree remains acyclic with single root!
  - Verify CAS `expectedVersion` conflict on reparenting and rejection of creating a 2nd root (`parentOrgId: null`).
  - **Review Focus #2 (partial)**: verify `addProjectMembership` records matrix membership while granting ZERO entries in `opc.grant_record` and failing closed (`FORBIDDEN`) when that project member attempts unauthorized org commands.
  - Verify `registerServiceContract` / `listServiceContracts` / `setDirectCallPolicy` tenant isolation and `transitionOrganizationStatus('RETIRED')` blocking when active children/tasks/contracts exist and succeeding once drained.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m2-org-tree-and-directory.test.ts` → FAIL (`@opc/org` missing).
- [ ] **Step 3: Scaffold `packages/org`, wire root TS/Vitest configs, and implement `packages/org/src/org-tree.ts`**
  - Run `pnpm install` (workspace link) if needed so `@opc/org` resolves cleanly across workspace.
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m2-org-tree-and-directory.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(org): scaffold @opc/org with recursive org tree, concurrency-safe reparenting, directory, and blueprint install"`

---

### Task 4: LCA Cross-Department Routing, `DataReleaseGate`, & Goal/Plan Revisioning

**Files:**
- Create: `packages/org/src/lca-router.ts`
- Modify: `packages/org/src/index.ts`
- Test: `tests/integration/m2-lca-routing-and-plans.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `appendOutboxEvent`, `appendAuditLog` from `@opc/kernel`; `computeOrgLcaRoute`, `evaluateDataReleaseGate`, `assertGoalVersionTransition`, `assertPlanVersionTransition` from `@opc/domain`; org tree & service directory tables from Task 3.
- Produces (`@opc/org`):
  - `routeOrgRequest(bus, input)` (`RouteOrgRequest`):
    - Resolves `sourceOrgId`, target service contract (`serviceContractId` or `(capabilityRef, version)`), and current company org tree snapshot under `company_guard`.
    - Computes LCA path via `computeOrgLcaRoute` (enforcing `maxHops`, `maxDepth`, loop prevention, default-denied direct cross-org calls unless matching active `direct_call_policy` within `maxCostMicroUsd`).
    - If target service/org is unknown and escalation reaches root without resolution, transitions the linked Task to `BLOCKED` and emits `org.route.blocked` outbox event carrying reason back to `returnToOrgId`.
    - Otherwise persists immutable `opc.org_route_record` (`route_version = 1`), creates durable `opc.agent_message` (`REQUEST`) + `opc.mailbox_receipt` (`PENDING`) addressed to target org owner/principal, and emits `org.route.created`.
  - `recomputeOrgRoute(bus, input)` (`RouteOrgRequest`):
    - Re-evaluates an active route against the latest `opc.organization` tree after mid-flight reparenting (`FT-11`), preserving `source`, `return_to`, `data_return_scope`, `purpose`, and `hop_count`, appending immutable `route_version = previous + 1` (never mutating prior `org_route_record`), and emitting `org.route.recomputed`.
  - `releaseCrossOrgResult(bus, input)` (`RouteOrgRequest`):
    - Loads persisted `org_route_record`, verifies live source principal active status, non-revoked grants, `return_to_org_id`, `purpose`, and requested `resultScopes` against `data_return_scope` via `evaluateDataReleaseGate` (`FT-10` anti-confused-deputy!).
    - Rejects (`FORBIDDEN` + `audit_log` `DENY` entry) if restricted scopes or unauthorized return target are attempted; on pass, appends immutable `RESULT` `opc.agent_message` + `opc.mailbox_receipt` strictly to `return_to_principal_id` and transitions linked Task to `VERIFYING` (never `COMPLETED` — requester verifier must independently pass `verifyStep`!).
  - `listOrgRoutes(bus, input)` (`QueryAuthorizedView`: lists latest and historical `org_route_record` entries scoped to caller's company).
  - `proposeGoal(bus, input)`, `reviewGoal(bus, input)` (SoD `reviewer <> proposer`), `proposePlan(bus, input)`, `validatePlan(bus, input)` (SoD `validator <> proposer`), `activatePlanRevision(bus, input)` (CAS single `ACTIVE` plan on `(company_id, task_id)`, fails `CONFLICT_CAS` / `RESOURCE_BUSY` while any active lease, `PENDING` wait registration, or `UNKNOWN` dispatch attempt exists on the task, never resets root envelope budget!).

- [ ] **Step 1: Write failing PG16 integration test `tests/integration/m2-lca-routing-and-plans.test.ts`**
  - Test 3-level cross-org LCA route (`Media -> Executive (LCA) -> Engineering`), checking exact hops, `lcaOrgId === executiveOrgId`, immutable `org_route_record`, and `REQUEST` mailbox message creation.
  - **Review Focus #2 (`FT-10`)**: Engineering attempts `releaseCrossOrgResult` returning restricted scope (`finance.secret`) outside `data_return_scope` (`['public.news']`) or to an arbitrary org != `return_to_org_id` -> fails `FORBIDDEN` and leaves Task out of `VERIFYING`; valid scoped return delivers `RESULT` to `return_to` and moves Task only to `VERIFYING` (not `COMPLETED`).
  - **Review Focus #2 (Direct call bypass)**: direct cross-org call fails by default; succeeds only after active `direct_call_policy` within `maxCostMicroUsd` and fails when cost exceeds policy cap.
  - **Review Focus #1 (`FT-11`)**: reparent Engineering mid-flight -> `recomputeOrgRoute` appends `route_version = 2` on new tree while keeping `route_version = 1` immutable and preserving `return_to` & `data_return_scope`.
  - Test hop/depth limit overflow, loop `(org, purpose)` stopping, and root-unresolvable service moving Task to `BLOCKED`.
  - Test Goal/Plan revision SoD, dual-connection concurrent `activatePlanRevision` CAS race (exactly 1 wins), and `activatePlanRevision` blocked while active lease or pending wait or `UNKNOWN` attempt exists.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m2-lca-routing-and-plans.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/org/src/lca-router.ts` and export from `packages/org/src/index.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m2-lca-routing-and-plans.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(org): implement LCA routing, DataReleaseGate, mid-flight rerouting, and Goal/Plan revisions"`

---

### Task 5: Persistent Mailbox, Two-Party Responsibility Handoff & Shared Consumer Subscriptions

**Files:**
- Create: `packages/org/src/mailbox-handoff.ts`
- Modify: `packages/org/src/index.ts`
- Test: `tests/integration/m2-mailbox-and-handoff.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `appendOutboxEvent`, `appendAuditLog` from `@opc/kernel`; `assertMailboxReceiptTransition`, `assertHandoffTransition`, `assertConsumerSubscriptionTransition`, `TASK_PROTOCOL_MESSAGE_TYPES` from `@opc/domain`.
- Produces (`@opc/org`):
  - **Persistent Mailbox**:
    - `sendAgentMessage(bus, input)` (`RouteOrgRequest`): validates active sender/recipient in same company, 11-type enum, `expiresAt > now`, computes RFC 8785 `payloadHash` & `requestHash`, inserts immutable `opc.agent_message` + `opc.mailbox_receipt` (`PENDING`) + `mailbox.message.sent` outbox event; duplicate `(company, sender, idempotencyKey)` replays matching `requestHash` and throws `IDEMPOTENCY_CONFLICT` on drift.
    - `listMailboxMessages(bus, input)` (`QueryAuthorizedView`: recipient-only visibility unless `audit.read_all`, filters expired/state).
    - `acknowledgeMailboxMessage(bus, input)` (`RouteOrgRequest`: recipient-only CAS `PENDING -> ACKNOWLEDGED`; explicitly NEVER transitions Task status!).
    - `processMailboxMessage(bus, input)` (`RouteOrgRequest`: recipient-only CAS `{PENDING, ACKNOWLEDGED} -> PROCESSED` or `REJECTED` binding non-empty `resultRef` + optional `downstreamCommandId`; rejects expired messages under DB `clock_timestamp()`).
    - `expireDueMailboxMessages(bus, input)` (transitions expired `PENDING`/`ACKNOWLEDGED` receipts to `EXPIRED` with `result_ref = 'expired:deadline_passed'`).
  - **Two-Party Responsibility Handoff**:
    - `prepareHandoff(bus, input)` (`RouteOrgRequest`): resolves current accountable owner as `COALESCE(task.owner_principal_id, task.created_by_principal_id)`, verifies caller is current owner (or authorized founder takeover), `oldOwnerId !== newOwnerId`, no other open handoff on task, validates `expiresAt > now`, computes 64-hex `packageHash`, inserts `PROPOSED` `opc.handoff_record` + `handoff.proposed` outbox event.
    - `acceptHandoff(bus, input)` (`RouteOrgRequest`): verifies caller === `new_owner_id`, non-empty `acceptanceRef`, `now < expires_at`, CAS `PROPOSED -> ACCEPTED`.
    - `commitHandoff(bus, input)` (`RouteOrgRequest`): locks `company_guard -> task -> step -> lease -> handoff_record`, verifies `ACCEPTED`, `now < expires_at`, CAS `task.version === handoff.task_version`, atomically revokes/fences ALL active leases on `task_id` (`active = false, revoked_at = now`) + increments `opc.step.epoch`, updates `task.owner_principal_id = new_owner_id` & `task.version + 1`, marks handoff `TRANSFERRED`, preserves existing budget/plan/attempt counts without copying secrets, emits `handoff.committed`.
    - `rejectHandoff(bus, input)`, `expireDueHandoffs(bus, input)`, and `listHandoffs(bus, input)` (`QueryAuthorizedView`): rejection/expiry transitions `{PROPOSED, ACCEPTED} -> REJECTED | EXPIRED` while keeping accountable owner on `old_owner_id` intact (zero ownerless window).
  - **Shared Consumer Subscriptions (`FT-12`)**:
    - `subscribeConsumer(bus, input)` (`RouteOrgRequest`): creates `ACTIVE` `opc.consumer_subscription`.
    - `detachConsumer(bus, input)` (`RouteOrgRequest`): CAS `ACTIVE -> DETACHED` for one consumer only, returning `{ remainingActiveConsumers, producerCanCancel: remainingActiveConsumers === 0 }` without cancelling producer task while `remainingActiveConsumers > 0`.
    - `satisfyConsumer(bus, input)` (`RouteOrgRequest`): CAS `ACTIVE -> SATISFIED`.

- [ ] **Step 1: Write failing PG16 integration test `tests/integration/m2-mailbox-and-handoff.test.ts`**
  - Verify `sendAgentMessage` idempotent replay vs `IDEMPOTENCY_CONFLICT` on mutated payload, `acknowledgeMailboxMessage` leaving Task status untouched (`ACK` != `RESULT`), `processMailboxMessage` binding `resultRef` and rejecting expired messages.
  - **Review Focus #3**: Full `prepareHandoff -> acceptHandoff -> commitHandoff` flow on a Task with an active Worker lease -> assert `task.owner_principal_id === newOwner`, old lease is atomically fenced (`active = false`), old worker `submitStepOutcome` immediately fails with `FENCING_EPOCH_STALE`, and budget/plan refs remain unchanged!
  - Verify expired handoff (`expireDueHandoffs`) and rejected handoff (`rejectHandoff`) leave `old_owner` accountable and allow a fresh handoff afterwards; verify duplicate concurrent open handoff fails.
  - **Review Focus #3 (`FT-12`)**: Attach two consumers (`ConsumerA`, `ConsumerB`) to one shared producer task -> concurrently detach `ConsumerA` -> assert `ConsumerA` is `DETACHED`, `remainingActiveConsumers === 1`, `producerCanCancel === false`, `ConsumerB` remains `ACTIVE`, and producer task remains `ACTIVE`; detaching `ConsumerB` yields `remainingActiveConsumers === 0`, `producerCanCancel === true`.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m2-mailbox-and-handoff.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/org/src/mailbox-handoff.ts` and export from `packages/org/src/index.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m2-mailbox-and-handoff.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(org): implement persistent mailbox, two-party handoff with lease fencing, and shared consumer subscriptions"`

---

### Task 6: Dynamic HR, Blueprint & Deterministic Compiler Lifecycle, Evolution Firewall & Safe Retirement

**Files:**
- Create: `packages/org/src/hr-compiler.ts`
- Modify: `packages/org/src/index.ts`
- Test: `tests/integration/m2-hr-compiler-and-retirement.test.ts`

**Interfaces:**
- Consumes: `CommandBus`, `lockCompanyGuard`, `appendOutboxEvent`, `appendAuditLog`, `delegateEnvelope` from `@opc/kernel`; `assertBlueprintTransition`, `assertManifestTransition`, `assertAgentLifecycleTransition`, `evaluateEvolutionFirewall`, `evaluateRetirementReadiness` from `@opc/domain`.
- Produces (`@opc/org`):
  - `proposeBlueprint(bus, input)` (`ManageAgentLifecycle`): validates `homeOrgId`, `roleRef`, `missionRef`, gap/cost rationale, `requestedGrants`, `allowedOperations`, `touchedDomains`, runs `evaluateEvolutionFirewall` (rejecting protected domains immediately with `FORBIDDEN` + `audit_log` `DENY`), inserts `DRAFT` `opc.agent_blueprint_version`.
  - `reviewBlueprint(bus, input)` (`ManageAgentLifecycle`): moves `DRAFT -> REVIEWING -> APPROVED | REJECTED` (or single atomic `decision: 'APPROVE' | 'REJECT'` advancing through `REVIEWING`), enforces SoD (`reviewerPrincipalId !== authorPrincipalId`, `SEPARATION_OF_DUTIES_VIOLATION`) and re-verifies Evolution Firewall.
  - `compileManifest(bus, input)` (`ManageAgentLifecycle`): requires `APPROVED` blueprint, checks circular dependency refs, checks restrictive grant intersection against `authorizedGrants` / actor/org grant policy — **NEVER auto-grants** (fails closed `FORBIDDEN` if requested grant is missing or exceeds authority!), computes deterministic RFC 8785 SHA-256 `contentHash`, inserts `COMPILED` `opc.agent_manifest_version`.
  - `evaluateManifest(bus, input)` (`ManageAgentLifecycle`): transitions `COMPILED -> EVALUATING -> TRIAL | REJECTED` (recording frozen benchmark score/rubric ref), enforces SoD (`evaluatorPrincipalId !== authorPrincipalId && evaluatorPrincipalId !== compilerPrincipalId`).
  - `startManifestTrial(bus, input)` (`ManageAgentLifecycle`): requires `TRIAL` manifest, enforces `max_agents` headcount limit under `company_guard -> agent_quota_policy -> principal` lock (counting `CREATED | ACTIVE | SUSPENDED | QUARANTINED`), creates agent `opc.principal` (`agent_lifecycle = 'CREATED'`, `active = false`, then bound in `opc.agent_instance_binding`) + optional bounded trial budget envelope via `delegateEnvelope` (`trialBudgetCapMicroUsd`), never auto-promotes manifest to `ACTIVE`.
  - `activateManifest(bus, input)` (`ManageAgentLifecycle`): enforces 3-domain SoD (`releaseApproverPrincipalId` distinct from author, compiler, AND evaluator), transitions manifest `TRIAL -> ACTIVE`, transitions bound trial agent `principal` `CREATED -> ACTIVE` (`active = true`), issues requested authorized grants (subset of compiled `required_grants_json`).
  - `deprecateManifest(bus, input)` (`ACTIVE -> DEPRECATED`), `retireManifest(bus, input)` (`DEPRECATED -> RETIRED` — blocked if any non-revoked `agent_instance_binding` exists!), `revokeManifest(bus, input)` (`{COMPILED, EVALUATING, TRIAL, ACTIVE, DEPRECATED} -> REVOKED`, atomically revokes bindings & tokens and fences all active leases of bound agents!).
  - `listBlueprints(bus, input)` & `listManifests(bus, input)` (`QueryAuthorizedView`: returns company blueprints/manifests ordered by version).
  - `inspectRetirementReadiness(bus, input)` (`QueryAuthorizedView`) & `transitionAgentLifecycle(bus, input)` (`ManageAgentLifecycle`):
    - Enforces `assertAgentLifecycleTransition` (`ACTIVE <-> SUSPENDED`, `{ACTIVE, SUSPENDED} -> QUARANTINED`, `QUARANTINED -> SUSPENDED`, `{CREATED, SUSPENDED} -> RETIRED`).
    - `SUSPENDED` sets `active = false`, fences active leases, keeps headcount seat; `QUARANTINED` sets `active = false`, revokes all API tokens & active leases immediately.
    - `RETIRED` evaluates all 7 blocker categories against real PostgreSQL tables (`activeConsumers` on tasks owned by agent, `unresolvedEffects` in `dispatch_attempt` `AUTHORIZED | HANDOFF_MARKED | ACKNOWLEDGED | UNKNOWN`, `openObligations` non-terminal tasks owned by agent, `unreleasedResources` active leases + non-terminal `agent_request_ticket`s, `unsettledCosts` `HELD | AT_RISK` reservations on agent-owned envelopes/actions, `untransferredResponsibilities` open `handoff_record`s or active org/service ownership, plus explicit `unknownDependencies` input/flag). If `ready === false`, fails closed with `OpcError('CONFLICT_CAS', ..., { blocked: true, blockingCategories, counts })`! When `ready === true`, transitions `agent_lifecycle = 'RETIRED'`, `active = false`, revokes API tokens & manifest bindings, frees headcount seat, and preserves full audit/artifact history so independent `SettleUsage`/`ReconcileFact` still work!

- [ ] **Step 1: Write failing PG16 integration test `tests/integration/m2-hr-compiler-and-retirement.test.ts`**
  - **Review Focus #4 (`G17`)**: Full Blueprint (`DRAFT -> APPROVED`) -> `compileManifest` -> independent `evaluateManifest` -> bounded `startManifestTrial` -> independent `activateManifest` closure.
  - **Review Focus #4 (Firewall & SoD)**: Verify Evolution Firewall blocks candidates touching `kernel`, `authz_policy`, `budget_ledger`, `verifier_rubric`, `evolution_firewall`; verify self-review, self-evaluate, and self-activate (2-party collusion where approver == author or approver == evaluator) all fail `SEPARATION_OF_DUTIES_VIOLATION`; verify `compileManifest` fails `FORBIDDEN` when blueprint requests an ungranted finance permission (no auto-grant!).
  - **Review Focus #4 (Headcount race)**: dual-connection concurrent `startManifestTrial` racing for last `max_agents` seat -> exactly 1 succeeds and 1 fails `QUOTA_EXCEEDED`; verify `SUSPENDED` agent still occupies headcount seat.
  - **Review Focus #5 (Safe Retirement & Post-Retirement Fact Settlement)**:
    - Attempt retiring an agent holding an active lease / in-flight `UNKNOWN` dispatch attempt / open task -> fails with structured `blockingCategories` naming `unreleasedResources`, `unresolvedEffects`, `openObligations`, `unsettledCosts`!
    - Drain/handover obligations -> retire succeeds (`agent_lifecycle = 'RETIRED'`, `active = false`, API token revoked, headcount seat freed!).
    - Verify `RETIRED -> ACTIVE` fails (both in domain transition AND PG trigger).
    - Verify independent finance `SettleUsage` and reconciler `ReconcileFact` still succeed after agent retirement (and after `StopCompany`), while retired agent cannot claim steps or dispatch actions!
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m2-hr-compiler-and-retirement.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/org/src/hr-compiler.ts` and export from `packages/org/src/index.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m2-hr-compiler-and-retirement.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(org): implement dynamic HR blueprint compiler, Evolution Firewall, and 7-blocker safe retirement"`

---

### Task 7: Control Plane M2 API, CLI & Founder Console v0.2

**Files:**
- Modify: `apps/server/package.json` (add `@opc/org` workspace dependency)
- Create: `apps/server/src/org-routes.ts` (keep `routes.ts` modular and readable!)
- Modify: `apps/server/src/routes.ts` (register `registerOrgRoutes`)
- Modify: `apps/cli/package.json` (add `@opc/org` workspace dependency)
- Modify: `apps/cli/src/cli.ts` (`opc org install-blueprint`, `opc org tree`, `opc org route`, `opc hr retire`)
- Modify: `apps/console/src/{api.ts, App.tsx, styles.css}` (Founder Console v0.2 tabs: Control Overview + Organization & Services + Routes & Handoffs + HR & Lifecycle)
- Test: `tests/integration/m2-server-and-cli.test.ts`

**Interfaces:**
- Consumes: `@opc/org`, `@opc/kernel`, `@opc/gateway`, `createOpcServer`, `runCli`.
- Produces:
  - Authenticated M2 REST endpoints in `apps/server/src/org-routes.ts` (all Bearer-authenticated via `authenticateBearerRequest`, Zod-validated, ignoring forged headers, cross-tenant `404`):
    - `GET /api/org/tree`, `POST /api/org/nodes`, `POST /api/org/nodes/:id/reparent`, `POST /api/org/blueprint/install`
    - `GET /api/org/services`, `POST /api/org/services`
    - `GET /api/org/routes`, `POST /api/org/route`, `POST /api/org/routes/:id/recompute`, `POST /api/org/routes/:id/release-result`
    - `GET /api/mailbox`, `POST /api/mailbox/:id/ack`, `POST /api/mailbox/:id/process`
    - `GET /api/handoffs`, `POST /api/handoffs/prepare`, `POST /api/handoffs/:id/accept`, `POST /api/handoffs/:id/commit`
    - `GET /api/hr/blueprints`, `POST /api/hr/blueprints`, `POST /api/hr/blueprints/:id/review`, `POST /api/hr/blueprints/:id/compile`
    - `GET /api/hr/manifests`, `POST /api/hr/manifests/:id/evaluate`, `POST /api/hr/manifests/:id/trial`, `POST /api/hr/manifests/:id/activate`, `POST /api/hr/manifests/:id/revoke`
    - `GET /api/hr/agents/:id/retirement-check`, `POST /api/hr/agents/:id/lifecycle`
  - CLI subcommands in `apps/cli/src/cli.ts`: `org install-blueprint`, `org tree`, `org route`, `hr retire` (never calling `process.exit()` inside `runCli`).
  - Founder Console v0.2 (`apps/console`): Preserves all v0.1 panels + adds tabbed views for Organization Tree / Service Directory, Cross-Org Routes / Mailbox / Handoffs, and HR Blueprints / Manifests / Safe Retirement blocker viewer (zero floating-point money math, `AbortController` race safety, self-contained Vite test build).

- [ ] **Step 1: Write failing integration test `tests/integration/m2-server-and-cli.test.ts`**
  - Verify M2 HTTP auth isolation (unauth `401`, forged headers ignored, cross-tenant `404`), SoD (`403 SEPARATION_OF_DUTIES_VIOLATION` on blueprint review / manifest evaluate / manifest activate), Evolution Firewall `403`, and retirement blocker payload on `POST /api/hr/agents/:id/lifecycle`.
  - Verify `opc org install-blueprint`, `opc org tree`, `opc org route`, and `opc hr retire` CLI commands cleanly via `runCli`.
  - Verify self-contained Vite build of Founder Console v0.2 serves cleanly from `createOpcServer` even when `apps/console/dist` is absent.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m2-server-and-cli.test.ts` → FAIL.
- [ ] **Step 3: Implement `apps/server/src/org-routes.ts`, wire `apps/server/src/routes.ts`, extend `apps/cli/src/cli.ts`, and upgrade `apps/console` to v0.2**
- [ ] **Step 4: Run tests, console build & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m2-server-and-cli.test.ts && pnpm typecheck && pnpm --filter @opc/console build` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(apps): add M2 server routes, CLI org/hr commands, and Founder Console v0.2"`

---

### Task 8: Phase 2 End-to-End Acceptance Suite (`G17` & `FT-10..12` Exit Proof)

**Files:**
- Create: `tests/e2e/phase-2-acceptance.test.ts`

**Interfaces:**
- Consumes: Full wired monolith (`apps/server`, `apps/cli`, `@opc/org`, `@opc/kernel`, `@opc/gateway`, `@opc/runtime`) against real PostgreSQL 16 (`withIsolatedTestDb`).
- Produces: Executable end-to-end Phase 2 exit proof covering every M2 acceptance criterion and `G17` / `FT-10..12` gate.

- [ ] **Step 1: Write `tests/e2e/phase-2-acceptance.test.ts` covering all 3 M2 E2E acceptance scenarios**
  - **E2E Scenario 1 — Blueprint Install + 3-Level LCA Routing + `FT-10` Confused Deputy + Verified Return**:
    - `opc init` → `opc org install-blueprint` (6 depts, stripped secrets) → register Engineering service contract → Media routes 3-level request (`Media -> Executive (LCA) -> Engineering`) via HTTP → Engineering executes task via `AgentHarness` (T0 deterministic, 0 LLM calls / `0n` cost) → Engineering attempts unauthorized restricted-scope return (`FT-10` blocked `403`) → Engineering releases valid scoped `RESULT` strictly to Media `return_to` (`VERIFYING`) → independent Media Verifier passes `POST /api/steps/:id/verify` → Task `COMPLETED`.
  - **E2E Scenario 2 — `FT-11` Mid-Flight Reorg + Two-Party Handoff + `FT-12` Shared Consumer Detach**:
    - Mid-flight reparenting triggers `POST /api/org/routes/:id/recompute` (`route_version = 2` preserving history/scope), two-party handoff (`prepare -> accept -> commit`) atomically fences old worker's active lease (`FENCING_EPOCH_STALE`), and detaching one shared consumer keeps producer alive for second consumer (`FT-12`).
  - **E2E Scenario 3 — `G17` Dynamic HR / Blueprint / Compiler / Evolution Firewall / Trial / Activate / Safe Retirement**:
    - End-to-end HTTP lifecycle rejecting protected-domain blueprint, rejecting self-review/self-eval/self-activate SoD, rejecting ungranted compile, enforcing bounded trial headcount, activating agent, blocking retirement while active lease/`UNKNOWN` action exists (listing exact blocker categories), then cleanly retiring via `opc hr retire` after handover/drain and settling post-retirement usage with exact `BigInt` conservation!
- [ ] **Step 2: Run full Phase 2 verification (`pnpm typecheck && pnpm --filter @opc/console build && pnpm test && docker ps -a --filter label=opc.managed=true`)**
  - Expected: All Phase 0 + Phase 1 + Phase 2 unit, PG16 integration, Docker sandbox, server/CLI, and E2E acceptance suites PASS with 0 errors, 0 warnings, and 0 orphan containers.
- [ ] **Step 3: Commit**
  - `git commit -m "test(e2e): add Phase 2 end-to-end acceptance suite for M2 org routing, handoff, and HR compiler"`

---

## Phase 2 Exit Checklist (Gate to Phase 3)

- [ ] `pnpm typecheck` (`tsc -b && tsc -p tsconfig.test.json --noEmit`) passes with 0 errors.
- [ ] `pnpm --filter @opc/console build` builds Founder Console v0.2 cleanly.
- [ ] `pnpm test` passes 100% offline with 0 warnings and 0 orphan Docker containers (all Phase 0 + Phase 1 + Phase 2 tests green).
- [ ] `G17` and `FT-10..12` verified green on real PostgreSQL 16 (org cycle race, confused-deputy `DataReleaseGate`, mid-flight reorg reroute, mailbox/handoff lease fencing, shared consumer detach, Evolution Firewall, 3-domain HR SoD, headcount concurrency cap, 7-blocker safe retirement & post-retirement settlement).
- [ ] Ready for Phase 3 (M3 Dual-Time Memory, ACL-First Hybrid RAG, Capability Registry & Sandboxed Coding Agent Self-Evolution).
