# OPC OS Phase 4 (M4 Limited Real Business Operations, Five-State Revenue Ledger, Bounded Proactive Work, Attention Router, Replay Debugger & `recovery_epoch` DR v1.0) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver **OPC OS v1.0 (M4)** — completing the Tier 1 Single-Company Operating System closure with commercial project/product/customer-commitment operations & safe product exit, a five-state revenue ledger (`Estimated / Contracted / Settled / Received / Available Cash`) strictly prohibiting Agent self-reporting + read-only performance attribution, bounded fixed-UTC proactive work & Founder Attention Router (display-only grouping, critical-alert silence immunity, `sent != read != acknowledged != approved`), a zero-side-effect offline deterministic Replay Debugger, an independent `recovery_epoch` Disaster Recovery backup-restore & two-phase artifact GC drill, and Control Plane v1.0 (REST API, CLI, Founder Console v1.0), verified end-to-end against real PostgreSQL 16 and all M4 gates (`G21`, `G22`, `FT-18`, `FT-20`, `H13`, `PROD-10..12`, `DOP-02..04`, `INIT-01..02`, `PERF-01..02`, `DBG-01..02`, `STR-01..02`).

**Architecture:** Extends the Phase 1–3 modular TypeScript monolith by adding the new `@opc/operations` workspace package (strictly depending ONLY on `@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, and `pg` — zero dependency on `@opc/org`, `@opc/evolution`, or `@opc/runtime`) backed by incremental migration `migrations/0004_m4_business_ops_and_reliability.sql` plus backwards-compatible `expectedRecoveryEpoch` / `reconciliationInventoryRef` CAS hardening on `rearmCompany` in `@opc/kernel`. All M4 mutations flow through `@opc/kernel`'s frozen 18 `CoreCommandName` catalog (`RouteOrgRequest`, `VerifyStep`, `ReconcileFact`, `PublishCapability`, `RearmCompany`, `QueryAuthorizedView`) under `opc.company_guard` `FOR UPDATE`.

**Tech Stack:** Node.js 24.x (floor >= 22), pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Fastify 5.x, React 19 + Vite 6 (Founder Console v1.0).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md)

## Global Constraints

- Node.js >= 22 LTS; TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `verbatimModuleSyntax: true`, zero `any`; `pnpm typecheck` MUST verify BOTH `tsc -b` and `tsc -p tsconfig.test.json --noEmit`, and `pnpm --filter @opc/console build` verifies `@opc/console`.
- All monetary values, commercial fact minor units, revenue totals, cost allocations, and net-contribution calculations MUST use exact integer `BigInt` in TS and `bigint` in PostgreSQL; zero binary floating-point arithmetic for financial accounting; cross-currency summation without explicit snapshot FX rate is FORBIDDEN (`VALIDATION_ERROR`).
- Every persisted domain table MUST carry `company_id UUID NOT NULL` with composite tenant-scoped foreign keys; Phase 4 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8 per Master Spec Section 1.2).
- Keep `@opc/domain`'s 18 converged `CoreCommandName` catalog frozen (`packages/domain/src/commands.ts` MUST NOT be altered):
  - `RouteOrgRequest` (`human | agent | service`): `createProject`, `transitionProject`, `recordFulfillment`, `openSupportCase`, `transitionSupportCase`, `proposeEstimatedRevenue` (strictly `kind = 'ESTIMATED'` ONLY!), `scanProactiveUtcSlot`, `recordProactiveEventOccurrence`, `enqueueAttentionItem` (non-`P0` only; `P0` restricted to trusted `human | service`!).
  - `VerifyStep` (`human | agent | service`, kernel-enforced `not_producer` SoD): `acceptFulfillment` (independent `ACCEPTED | REJECTED | DISPUTED` against `fulfillment.producer_principal_id`).
  - `ReconcileFact` (`human | service` ONLY, allowed even when stopped or after execution revoked, `not_producer` SoD): `recordCommercialFact` (real external `ORDER | REVENUE | CASH_IN | CASH_OUT | COST | REFUND | RECEIVABLE | PAYABLE | CORRECTION` — agents physically blocked at BOTH `CommandBus` AND PostgreSQL trigger levels!), `reconcileCommercialFact` (`MATCHED | DISPUTED | UNMATCHED`).
  - `PublishCapability` (`human | service` ONLY): `createProduct`, `publishProductVersion`, `transitionProduct`, `registerCustomerRef`, `observeOrderRef`, `authorizeCustomerCommitment`, `transitionCustomerCommitment`, `publishInitiativePolicy`, `toggleInitiativeHead`, `bindInitiativeTask`, `updateAttentionSilencePolicy`, `markAttentionItemState`, `createVerifiedBackupSnapshot`, `executeDisasterRecoveryDrill` (plus `StopCompany` / `RearmCompany` from `@opc/kernel`).
  - `QueryAuthorizedView` (`human | agent | service`, read-only, allowed even when stopped): `getRevenueFiveStateSummary`, `getPerformanceAttributionView`, `getAttentionInbox`, `runOfflineReplayDebug`, `evaluateArtifactGcPlan`, plus all M4 list/inspection queries.
- Canonical PostgreSQL lock order under `opc.company_guard` (`FOR UPDATE`) MUST be preserved: `company_guard` → `organization` → `principal` → `budget_account`/`envelope` → `task`/`run`/`step`/`lease` → M4 aggregates (`project` → `product` → `customer_ref` → `order_ref` → `customer_commitment` → `fulfillment` → `support_case` → `commercial_fact` → `initiative_head` → `attention_item` → `backup_snapshot` → `recovery_drill`), always locking multi-row sets in ascending UUID order.
- Anti-Self-Reporting & Read-Only Attribution Invariants:
  - Agents MUST NEVER record `ORDER`, `REVENUE`, `CASH_IN`, `CASH_OUT`, `COST`, `REFUND`, `RECEIVABLE`, `PAYABLE`, or `CORRECTION` commercial facts (enforced by BOTH `CommandBus` `ReconcileFact` actor-kind check AND PostgreSQL `BEFORE INSERT` trigger on `opc.commercial_fact`!).
  - Performance Attribution views MUST be 100% read-only (`QueryAuthorizedView`), NEVER mutating permissions, headcount, quotas, budgets, or capabilities; simulation/replay scores can NEVER be promoted as commercial revenue (`DBG-T12`).
- `packages/runtime` MUST retain zero `pg` or `@opc/kernel` imports; `packages/domain` MUST retain zero IO or DB dependencies; `@opc/operations` MUST NOT depend on `@opc/org`, `@opc/evolution`, or `@opc/runtime`.
- Default `pnpm test` MUST remain 100% offline with zero external network calls, zero stray warnings, and zero orphan `opc.managed=true` Docker containers.

## Review Focus

1. **Commercial commitments, independent fulfillment acceptance, & safe product exit (`G22`, `FT-20`, `PROD-10`, `DOP-02`)**: Commitments MUST ONLY be created by authorized `human | service` (`PublishCapability`) on an `OPERATING` product (conversational/agent forgery blocked `FORBIDDEN`); `acceptFulfillment` MUST enforce independent `not_producer` SoD (`VerifyStep`); duplicate delivery evidence MUST NOT inflate scope coverage; `TRANSFERRED` commitments MUST anchor a same-customer non-cyclic successor commitment + non-empty `transfer_evidence_ref`; and retiring a product (`RETIRING -> RETIRED`) MUST first pause sales (`SALES_PAUSED`) and block retirement while any open/partial/disputed commitment or open/investigating support case remains — pinned in **Tasks 1, 2 & 3**.
2. **Five-state revenue separation, anti-self-reporting, & read-only performance attribution (`G22`, `FT-20`, `PROD-11`, `PERF-01..02`, `DBG-T12`)**: Five revenue stages (`Estimated / Contracted / Settled / Received / Available Cash`) MUST stay strictly separated per currency (zero cross-currency summation without explicit FX rate, `Budget != Cash`, `Estimated != Cash`, `Order != Revenue != CashIn`); agents MUST be blocked at BOTH `CommandBus` and SQL trigger levels from recording non-`ESTIMATED` facts; correction chains MUST match exact `(provider, provider_account, currency, currency_exponent)` and preserve cumulative bounds; and `getPerformanceAttributionView` MUST execute zero DB writes, allocate signed integers deterministically (`allocateSignedMinorUnits`), put unattributable costs into explicit `suspense`, and keep `UNKNOWN` slots occupied without clamping `slot_utilization` at 100% — pinned in **Tasks 1, 2 & 4**.
3. **Bounded fixed-UTC proactive work & Founder Attention Router (`INIT-01`, `INIT-02`, `DOP-03`)**: `scanProactiveUtcSlot` MUST fire AT MOST ONE due slot per scan regardless of missed downtime (recording `skipped_count` and advancing monotonic `scan_watermark` without bursting history); suppression MUST follow exact precedence `SUPPRESSED_LINEAGE -> SUPPRESSED_POLICY -> SUPPRESSED_RATE -> PROPOSAL_CANDIDATE_ONLY` (preserving rate history across policy revisions and blocking when `company_guard.stopped = true` or budget/quota exhausted); `PROPOSAL_CANDIDATE_ONLY` MUST NOT auto-create a `Task` without explicit `bindInitiativeTask` approval; untrusted agents MUST NOT forge `P0` alerts; notification silencing MUST NEVER mute `P0` critical governance/stop/audit alerts; display grouping MUST NEVER merge distinct approval IDs/hashes/deadlines; and `READ`/`ACKNOWLEDGED` MUST NEVER approve any action or commitment — pinned in **Tasks 1, 2 & 5**.
4. **Zero-side-effect offline deterministic Replay Debugger (`DBG-01`, `DBG-02`, `DBG-T01..T12`)**: `runOfflineReplayDebug` MUST run strictly read-only (`QueryAuthorizedView`) with zero production DB writes and zero external network/MCP/model calls; breakpoints MUST obey `evaluateBreakpointSafety` (`BEFORE_ADMISSION | AFTER_CHECKPOINT`, no live lease/open gateway/unknown effect); replay MUST fail closed (`diverged: true`) on ANY sequence/operation/target/request-hash divergence, missing fixture, or trailing unconsumed fixture; live ACL & `memory_revocation` tombstones MUST still block revoked sources and cross-tenant data even when inspecting historical snapshots (`DBG-T04`); and replay/simulation outcomes MUST NEVER be promotable as commercial revenue (`DBG-T12`) — pinned in **Tasks 1 & 6**.
5. **`recovery_epoch` independent DR backup-restore drill, old-site fencing, & two-phase artifact GC (`G21`, `FT-18`, `H13`, `STR-01`, `STR-02`, `DBG-T11`)**: `executeDisasterRecoveryDrill` MUST fence the old site (stopping company, revoking all pre-recovery active `opc.lease` rows AND active agent `opc.api_token`s so old workers immediately fail `FENCING_EPOCH_STALE` / `UNAUTHORIZED`), advance `opc.company_guard.recovery_epoch` strictly monotonically above `max(backupEpoch, priorEpoch)` anchored to an independent external anchor, verify backup & `LocalArtifactStore` artifact SHA-256 integrity, verify latest `memory_revocation` tombstones survive restore, reconcile all 6 mandatory post-backup feeds (`revocations_deletions`, `approval_idempotency`, `actions`, `usage`, `request_resources`, `responsibilities`) while keeping unresolved actions `UNKNOWN`, report measured `rpoMs`/`rtoMs` + 7-guard `'REARM_CANDIDATE'` vs `'KEEP_STOPPED'`, require `RearmCompany` CAS (`expectedStopEpoch`, `expectedRecoveryEpoch`, `reconciliationInventoryRef`) to resume, and block artifact GC on any referenced/held/backup-dependent blob (`STR-01`) — pinned in **Tasks 1, 2, 6 & 8**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0004_m4_business_ops_and_reliability.sql                # M4 authoritative PG16 schema (16 tables + triggers + anti-agent revenue guard)
├── packages/
│   ├── shared/src/ids.ts                                       # + 14 M4 Branded UUIDs
│   ├── domain/
│   │   ├── src/
│   │   │   ├── index.ts                                        # + exports for business-ops
│   │   │   └── business-ops.ts                                 # Commercial state machines, 5-stage revenue, signed allocation, cohort, slot util, UTC due_slot, suppression, attention grouping, replay & 7-guard DR/GC
│   │   └── test/
│   │       └── business-ops.test.ts
│   ├── kernel/src/services/governance.ts                       # Backwards-compatible expectedRecoveryEpoch & reconciliationInventoryRef on rearmCompany
│   └── operations/                                             # NEW workspace package @opc/operations
│       ├── package.json, tsconfig.json, vitest.config.ts
│       └── src/
│           ├── index.ts
│           ├── commercial.ts                                   # Projects, Products/Versions, Customers, Orders, Commitments, Fulfillments/Acceptances, SupportCases
│           ├── revenue-and-performance.ts                      # Five-state revenue ledger (anti-agent guard, corrections, reconciliations) & read-only performance attribution
│           ├── proactive-and-attention.ts                      # Bounded fixed-UTC proactive work, policy/head/occurrence/task-binding & Founder Attention Router
│           └── replay-and-recovery.ts                          # Zero-side-effect Replay Debugger, verified backup snapshot, recovery_epoch DR drill, 6-feed reconciliation & artifact GC
├── apps/
│   ├── server/
│   │   ├── package.json, tsconfig.json                         # + @opc/operations dependency & project reference
│   │   └── src/
│   │       ├── operations-routes.ts                            # M4 REST routes (/api/business/*, /api/revenue/*, /api/proactive/*, /api/attention/*, /api/replay/*, /api/dr/*)
│   │       └── routes.ts                                       # Wires registerOperationsRoutes
│   ├── cli/
│   │   ├── package.json, tsconfig.json                         # + @opc/operations dependency & project reference
│   │   └── src/cli.ts                                          # + opc business / proactive / replay / dr subcommands
│   └── console/src/
│       ├── api.ts, form-utils.ts, App.tsx, styles.css          # Founder Console v1.0 (+ Business & Revenue, Proactive & Attention Inbox, Replay & DR Reliability tabs)
│       └── components/
│           ├── BusinessRevenueTab.tsx
│           ├── ProactiveAttentionTab.tsx
│           └── ReplayDrTab.tsx
└── tests/
    ├── unit/
    │   └── console-v10-forms.test.ts
    ├── integration/
    │   ├── m4-schema.test.ts
    │   ├── m4-commercial-ops.test.ts
    │   ├── m4-revenue-and-performance.test.ts
    │   ├── m4-proactive-and-attention.test.ts
    │   ├── m4-replay-and-recovery.test.ts
    │   └── m4-server-and-cli.test.ts
    └── e2e/
        └── phase-4-acceptance.test.ts                          # Full M4 v1.0 Exit Proof (G21, G22, FT-18, FT-20, H13, PROD-10..12, INIT-01..02, PERF-01..02, DBG-01..02, STR-01..02)
```

---

### Task 1: M4 Shared Branded IDs & Pure Domain Algorithms (`@opc/shared` + `@opc/domain`)

**Files:**
- Modify: `packages/shared/src/ids.ts`
- Create: `packages/domain/src/business-ops.ts`
- Modify: `packages/domain/src/index.ts`
- Create: `packages/domain/test/business-ops.test.ts`

**Interfaces:**
- Consumes: `OpcError`, `MicroUsd`, `BrandId`, `CompanyId`, `PrincipalId`, `OrgId` from `@opc/shared`; `assertTransition`, `buildTransitionMap`, `type TransitionMap` from `@opc/domain`.
- Produces:
  - `@opc/shared` (`ids.ts`): 14 new Branded UUID types, Zod schemas, and camelCase constructors: `ProjectId`, `ProductId`, `CustomerRefId`, `OrderRefId`, `CommitmentId`, `FulfillmentId`, `FulfillmentAcceptanceId`, `SupportCaseId`, `CommercialFactId`, `CommercialReconciliationId`, `MissionId`, `AttentionItemId`, `RecoveryDrillId`, `BackupSnapshotId`.
  - `@opc/domain/business-ops`:
    - Frozen enums & transition guards (exact `DOMAIN_STATE_TRANSITIONS.yaml` parity):
      - `PROJECT_STATUSES = ['PROPOSED', 'ACTIVE', 'BLOCKED', 'CLOSED', 'CANCELLED'] as const` + `assertProjectStatusTransition`
      - `PRODUCT_STATUSES = ['DEVELOPMENT', 'OPERATING', 'SALES_PAUSED', 'RETIRING', 'RETIRED'] as const` + `assertProductStatusTransition`
      - `COMMITMENT_STATUSES = ['OPEN', 'PARTIAL', 'FULFILLED', 'DISPUTED', 'CANCELLED', 'TRANSFERRED'] as const` + `assertCommitmentStatusTransition`
      - `FULFILLMENT_VERDICTS = ['ACCEPTED', 'REJECTED', 'DISPUTED'] as const`
      - `SUPPORT_CASE_STATUSES = ['OPEN', 'INVESTIGATING', 'RESOLVED', 'CLOSED'] as const` + `assertSupportCaseStatusTransition`
      - `COMMERCIAL_FACT_KINDS = ['ESTIMATED', 'ORDER', 'REVENUE', 'CASH_IN', 'CASH_OUT', 'COST', 'REFUND', 'RECEIVABLE', 'PAYABLE', 'CORRECTION'] as const`
      - `AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS` (all 9 real kinds; agents may ONLY propose `'ESTIMATED'`)
      - `RECONCILIATION_STATUSES = ['MATCHED', 'DISPUTED', 'UNMATCHED'] as const`
      - `PROACTIVE_SOURCE_KINDS = ['TIME', 'EVENT'] as const`, `PROACTIVE_MISFIRE_POLICIES = ['LATEST', 'SKIP'] as const`, `PROACTIVE_OUTCOMES = ['PROPOSAL_CANDIDATE_ONLY', 'SUPPRESSED_LINEAGE', 'SUPPRESSED_POLICY', 'SUPPRESSED_RATE', 'SKIPPED'] as const`
      - `ATTENTION_PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const`, `ATTENTION_ITEM_STATUSES = ['OPEN', 'READ', 'ACKNOWLEDGED', 'DISMISSED'] as const`, `STOP_PROJECTION_STATES = ['UNKNOWN_OR_PENDING', 'FENCED_RECONCILING', 'STOPPED_VERIFIED'] as const`
      - `REPLAY_MODES = ['INSPECT', 'OFFLINE_REPLAY', 'ISOLATED_LIVE_EVAL', 'AUTHORIZED_PRODUCTION'] as const`, `BREAKPOINT_POINTS = ['BEFORE_ADMISSION', 'AFTER_CHECKPOINT'] as const`
      - `DR_RECONCILIATION_FEEDS = ['revocations_deletions', 'approval_idempotency', 'actions', 'usage', 'request_resources', 'responsibilities'] as const`
    - `summarizeRevenueFiveStages(facts: readonly CommercialFactSnapshot[], options?: { currency?: string }): readonly CurrencyRevenueFiveStageSummary[]`
      - Groups strictly by `(currency, currencyExponent)` — throws `OpcError('VALIDATION_ERROR', ...)` if caller requests single-currency summary across mismatched currencies without explicit FX conversion!
      - Computes exact `BigInt` five-stage totals per currency: `estimatedMinor`, `contractedMinor` (`ORDER` + order corrections), `settledMinor` (`REVENUE` + revenue corrections), `receivedMinor` (`CASH_IN` + cash-in corrections), `availableCashMinor` (`receivedMinor - cashOutMinor - refundMinor` + cash-out/refund corrections), plus separate `cashOutMinor`, `refundMinor`, `costMinor`, `receivableMinor`, `payableMinor`, `netContributionMinor` (`settledMinor - refundMinor - costMinor`).
    - `allocateSignedMinorUnits(amountMinor: bigint, weights: readonly AllocationWeight[]): SignedAllocationResult`
      - Exact signed 64-bit integer allocation (`-(1n << 63n) <= amountMinor < (1n << 63n)`, `weights.length <= 4096`), floors `abs(amount) * w / totalWeight`, distributes remainder deterministically by `(-remainder, consumerId code-unit ASC)`, preserves sign for negative corrections, and routes `amountMinor` to explicit `suspenseMinor` when `weights.length === 0` or `totalWeight === 0n` (never faked via equal split!).
    - `computeFrozenCohortSummary(input: FrozenCohortInput): FrozenCohortSummary`
      - Validates independent `expectedIds` and `costIds`, counts `ACCEPTED | FAILED | CANCELLED | PENDING | UNKNOWN | NOT_STARTED`, computes `acceptanceRateBps` (`accepted * 10_000n / totalExpected`), `costPerAcceptedMinor` (`null` if 0 accepted), `netCostMinor`, and `provisional: pending > 0 || unresolvedCostCount > 0`.
    - `computeSlotUtilization(segments: readonly SlotUtilizationSegment[], windowStartMs: number, windowEndMs: number): SlotUtilizationResult`
      - Validates contiguous full coverage `[windowStartMs, windowEndMs)`, counts `occupied + unknown` over `capacity` weighted by segment duration in exact `BigInt`, returning `utilizationBps` (NOT clamped at `10_000n` when capacity shrinks!).
    - `computeDueUtcSlot(input: DueUtcSlotInput): DueUtcSlotResult`
      - Exact integer UTC seconds (`intervalSec > 0`, `0 <= graceSec < intervalSec`, `nowSec >= watermarkSec`), selects at most 1 slot (`selectedSlotSec: number | null`), computes exact `skippedCount` and `nextWatermarkSec = nowSec`, NEVER bursts missed history!
    - `evaluateInitiativeSuppression(input: InitiativeSuppressionInput): InitiativeSuppressionDecision`
      - Exact v4.0 suppression precedence: (1) `sourceDepth >= maxDepth || missionInAncestry` -> `SUPPRESSED_LINEAGE`, (2) `!(currentAuthorized && goalCurrent && budgetAvailable && productionEnabled)` -> `SUPPRESSED_POLICY`, (3) `recentAcceptedInWindow >= maxPerWindow || (lastAcceptedAtSec !== null && nowSec - lastAcceptedAtSec < cooldownSec)` -> `SUPPRESSED_RATE`, (4) else `PROPOSAL_CANDIDATE_ONLY`.
    - `groupAttentionItemsForDisplay(items: readonly AttentionItemSnapshot[]): readonly AttentionDisplayGroup[]`
      - Groups by `(companyId, recipientPrincipalId, category)` strictly for display while preserving EVERY item's distinct `id`, `decisionRef`, `paramsHash`, `deadlineIso` (detects & preserves distinct approvals with zero merging!).
    - `computeStopProjectionState(input: { stopped: boolean; activeLeaseCount: number; inFlightActionCount: number; unknownActionCount: number }): StopProjectionState`
    - `evaluateBreakpointSafety(input: BreakpointSafetyInput): BreakpointSafetyDecision`
    - `verifyReplayTraceSequence(expectedCalls: readonly ReplayTraceCall[], observedCalls: readonly ReplayTraceCall[]): ReplayVerificationResult`
    - `evaluateRecoveryReadiness(input: RecoveryReadinessInput): RecoveryReadinessDecision` (requires all 7 boolean guards AND all 6 mandatory feeds present & reconciled -> `'REARM_CANDIDATE'` else `'KEEP_STOPPED'`)
    - `evaluateArtifactGcCandidate(input: ArtifactGcCandidateInput): ArtifactGcDecision` (`'DELETE_CANDIDATE'` vs `'BLOCKED'` with explicit blocking reasons).

- [ ] **Step 1: Write failing unit tests in `packages/domain/test/business-ops.test.ts`**
  - Test all 14 new M4 Branded IDs in `@opc/shared`.
  - Test all M4 state machines (`Project`, `Product`, `CustomerCommitment`, `SupportCase`) legal & illegal transitions.
  - Test `summarizeRevenueFiveStages`: five stages strictly separated, negative corrections preserve sign, cross-currency rejected when single currency demanded, zero mixing of `ESTIMATED` into `contracted`/`settled`/`received`/`availableCash`.
  - Test `allocateSignedMinorUnits`: positive & negative exact conservation (`sum(allocations) + suspense === amount`), deterministic remainder tie-break, `> 4096` consumers rejected, empty weights routed to explicit `suspenseMinor`.
  - Test `computeFrozenCohortSummary` (`provisional`, `costPerAcceptedMinor === null` when 0 accepted) and `computeSlotUtilization` (contiguous gap rejected, `UNKNOWN` counted occupied, `utilizationBps > 10_000n` preserved un-clamped!).
  - Test `computeDueUtcSlot` (`LATEST` vs `SKIP`, multi-hour downtime selects at most 1 slot with accurate `skippedCount`, `graceSec >= intervalSec` & clock rollback `nowSec < watermarkSec` rejected) and `evaluateInitiativeSuppression` exact precedence (`LINEAGE > POLICY > RATE > CANDIDATE`).
  - Test `groupAttentionItemsForDisplay` (preserves distinct approvals with different `paramsHash`/`deadlineIso`), `evaluateBreakpointSafety`, `verifyReplayTraceSequence` (`DBG-T01`/`T02` divergence/missing/extra/trailing fails closed), `evaluateRecoveryReadiness` (all 7 guards + all 6 feeds), and `evaluateArtifactGcCandidate` (`STR-01` reference/held/backup/generation/4096-bound blocks).
- [ ] **Step 2: Run tests to verify RED**
  - Run: `pnpm vitest run packages/domain/test/business-ops.test.ts` → FAIL.
- [ ] **Step 3: Implement M4 IDs in `packages/shared/src/ids.ts` and pure domain logic in `packages/domain/src/business-ops.ts` + `packages/domain/src/index.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run packages/domain/test/business-ops.test.ts packages/shared packages/domain && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(domain): add M4 branded IDs, commercial state machines, 5-stage revenue, attribution, UTC proactive, replay, and DR guards"`

---

### Task 2: M4 PostgreSQL 16 Schema (`migrations/0004_m4_business_ops_and_reliability.sql`) & Constraint Verification

**Files:**
- Create: `migrations/0004_m4_business_ops_and_reliability.sql`
- Create: `tests/integration/m4-schema.test.ts`

**Interfaces:**
- Consumes: `migrations/0000`..`0003` (`opc.company`, `opc.principal`, `opc.task`, `opc.artifact_version`, `opc.outbox`, `opc.protect_immutable_fact()`).
- Produces: Idempotent PG16 DDL (`company_id uuid NOT NULL REFERENCES opc.company(id)` + composite tenant FKs, ZERO RLS, `bigint` minor units, immutable triggers) for 16 M4 tables:
  1. `opc.project`: `(company_id, id)` PK/UNIQUE, `owner_principal_id`, `name`, `goal_ref`, `acceptance_ref`, `state IN ('PROPOSED','ACTIVE','BLOCKED','CLOSED','CANCELLED')`, `version bigint DEFAULT 1 CHECK (>= 1)`, `created_at`, `updated_at`.
  2. `opc.product`: `(company_id, id)` PK/UNIQUE, `owner_principal_id`, `name`, `maintenance_ref`, `state IN ('DEVELOPMENT','OPERATING','SALES_PAUSED','RETIRING','RETIRED')`, `version bigint DEFAULT 1 CHECK (>= 1)`, `created_at`, `updated_at`.
  3. `opc.product_version` (immutable trigger): `(company_id, product_id, version)` UNIQUE, `artifact_version_id` (FK `opc.artifact_version`), `release_decision_ref`, `verification_ref`, `recorded_at`.
  4. `opc.customer_ref`: `(company_id, id)` PK/UNIQUE, `provider`, `provider_account`, `external_key`, `display_name`, `rights_ref`, `UNIQUE (company_id, provider, provider_account, external_key)`.
  5. `opc.order_ref` (immutable trigger): `(company_id, id)` PK/UNIQUE, `customer_id` (FK `customer_ref`), `provider`, `provider_account`, `external_key`, `currency text CHECK (currency ~ '^[A-Z]{3}$')`, `currency_exponent smallint NOT NULL DEFAULT 6 CHECK (currency_exponent BETWEEN 0 AND 9)`, `UNIQUE (company_id, provider, provider_account, external_key)`, `UNIQUE (company_id, id, customer_id)`.
  6. `opc.customer_commitment`: `(company_id, id)` PK/UNIQUE, `customer_id`, `order_id` (composite FK `(company_id, order_id, customer_id)` -> `order_ref`), `product_id`, `product_version` (composite FK `(company_id, product_id, product_version)` -> `product_version`), `owner_principal_id`, `scope_ref`, `acceptance_ref`, `authorization_ref`, `deadline timestamptz`, `state IN ('OPEN','PARTIAL','FULFILLED','DISPUTED','CANCELLED','TRANSFERRED')`, `successor_commitment_id`, `transfer_evidence_ref`, `version bigint DEFAULT 1`, `UNIQUE (company_id, id, customer_id)`, composite self-FK `(company_id, successor_commitment_id, customer_id)` -> `customer_commitment(company_id, id, customer_id)`, `CHECK (successor_commitment_id IS NULL OR successor_commitment_id <> id)`, `CHECK ((state = 'TRANSFERRED') = (successor_commitment_id IS NOT NULL AND btrim(COALESCE(transfer_evidence_ref, '')) <> ''))`.
  7. `opc.fulfillment` (immutable trigger): `(company_id, id)` PK/UNIQUE, `commitment_id` (FK `customer_commitment`), `producer_principal_id` (FK `principal`), `artifact_version_id` (FK `artifact_version`), `evidence_ref`, `scope_part_ref`, `recorded_at`, `UNIQUE (company_id, id, commitment_id)`, `UNIQUE (company_id, id, commitment_id, producer_principal_id)`.
  8. `opc.fulfillment_acceptance` (immutable trigger): `(company_id, id)` PK/UNIQUE, `commitment_id`, `fulfillment_id`, `producer_principal_id`, `reviewer_principal_id`, `verdict IN ('ACCEPTED','REJECTED','DISPUTED')`, `evidence_ref`, `recorded_at`, `CHECK (reviewer_principal_id <> producer_principal_id)`, composite FK `(company_id, fulfillment_id, commitment_id, producer_principal_id)` -> `opc.fulfillment(company_id, id, commitment_id, producer_principal_id)` (prevents producer spoofing at DB level!).
  9. `opc.support_case`: `(company_id, id)` PK/UNIQUE, `customer_id`, `commitment_id` (composite FK `(company_id, commitment_id, customer_id)` -> `customer_commitment`), `owner_principal_id`, `summary`, `state IN ('OPEN','INVESTIGATING','RESOLVED','CLOSED')`, `version bigint DEFAULT 1`, `created_at`, `updated_at`.
  10. `opc.commercial_fact` (immutable trigger + `BEFORE INSERT` anti-agent trigger `opc.guard_commercial_fact_insert()`):
      - `(company_id, id)` PK/UNIQUE, `provider`, `provider_account`, `event_key`, `payload_hash` (`^[0-9a-f]{64}$`), `kind IN ('ESTIMATED','ORDER','REVENUE','CASH_IN','CASH_OUT','COST','REFUND','RECEIVABLE','PAYABLE','CORRECTION')`, `amount_minor bigint NOT NULL`, `currency` (`^[A-Z]{3}$`), `currency_exponent smallint NOT NULL DEFAULT 6 CHECK (0..9)`, `order_id` (FK `order_ref`), `corrects_id`, `target_kind` (nullable; required when `kind = 'CORRECTION'`, matches parent's effective stage), `evidence_ref`, `recorded_by_principal_id` (FK `principal`), `occurred_at`, `recorded_at`.
      - `UNIQUE (company_id, provider, provider_account, event_key)`, `UNIQUE (company_id, id, provider, provider_account, currency, currency_exponent)`, `UNIQUE (company_id, id, recorded_by_principal_id)`.
      - `CHECK ((kind = 'CORRECTION') = (corrects_id IS NOT NULL))`, `CHECK (kind = 'CORRECTION' OR amount_minor >= 0)`, `CHECK (corrects_id IS NULL OR corrects_id <> id)`, composite FK `(company_id, corrects_id, provider, provider_account, currency, currency_exponent)` -> `opc.commercial_fact(...)`.
      - **`opc.guard_commercial_fact_insert()` trigger**: looks up `principal.kind` for `(NEW.company_id, NEW.recorded_by_principal_id)`; if `principal.kind = 'agent'` AND `NEW.kind <> 'ESTIMATED'`, RAISES EXCEPTION (`'agents cannot record authoritative commercial facts'`)! Enforces anti-self-reporting at the PostgreSQL engine level!
  11. `opc.commercial_reconciliation` (immutable trigger): `(company_id, id)` PK/UNIQUE, `fact_id`, `recorded_by_principal_id`, `reviewer_principal_id`, `version bigint NOT NULL CHECK (>= 1)`, `status IN ('MATCHED','DISPUTED','UNMATCHED')`, `evidence_ref`, `recorded_at`, `UNIQUE (company_id, fact_id, version)`, `CHECK (reviewer_principal_id <> recorded_by_principal_id)`, composite FK `(company_id, fact_id, recorded_by_principal_id)` -> `opc.commercial_fact(company_id, id, recorded_by_principal_id)`.
  12. `opc.initiative_policy_revision` (immutable trigger): `(company_id, mission_id, revision)` PK, `owner_principal_id`, `goal_ref`, `trigger_ref`, `budget_ref`, `approval_ref`, `content_hash` (`^[0-9a-f]{64}$`), `valid_from`, `valid_until` (`CHECK (valid_until > valid_from)`), `interval_seconds integer CHECK (> 0)`, `grace_seconds integer CHECK (>= 0 AND grace_seconds < interval_seconds)`, `misfire_policy IN ('LATEST','SKIP')`, `max_per_window integer CHECK (>= 0)`, `window_seconds integer CHECK (> 0)`, `cooldown_seconds integer CHECK (>= 0)`, `max_depth integer CHECK (>= 0)`, `recorded_at`.
  13. `opc.initiative_head` (guarded trigger blocking DELETE and enforcing monotonic `version = OLD.version + 1`, `revision IN (OLD.revision, OLD.revision + 1)`, `scan_watermark >= OLD.scan_watermark` + `INSERT` requiring `revision = 0, version = 0, enabled = false` OR initial approved revision cleanly documented): `(company_id, mission_id)` PK, `revision bigint NOT NULL DEFAULT 0`, `enabled boolean NOT NULL DEFAULT false`, `scan_watermark timestamptz NOT NULL`, `version bigint NOT NULL DEFAULT 0`, `updated_at`.
  14. `opc.initiative_occurrence` (immutable trigger): `(company_id, mission_id, occurrence_key)` PK, `revision bigint NOT NULL`, `payload_hash` (`^[0-9a-f]{64}$`), `source_kind IN ('TIME','EVENT')`, `slot_at timestamptz`, `event_id uuid` (FK `opc.outbox`), `evidence_ref`, `skipped_count integer NOT NULL DEFAULT 0 CHECK (>= 0)`, `outcome IN ('PROPOSAL_CANDIDATE_ONLY','SUPPRESSED_LINEAGE','SUPPRESSED_POLICY','SUPPRESSED_RATE','SKIPPED')`, `recorded_at`, `UNIQUE (company_id, mission_id, occurrence_key, outcome)`, partial unique indexes `uq_initiative_one_slot ON (company_id, mission_id, slot_at) WHERE source_kind = 'TIME' AND slot_at IS NOT NULL`, `uq_initiative_one_event ON (company_id, mission_id, event_id) WHERE source_kind = 'EVENT' AND event_id IS NOT NULL`, plus `idx_initiative_rate_history ON (company_id, mission_id, recorded_at) WHERE outcome = 'PROPOSAL_CANDIDATE_ONLY'`.
  15. `opc.initiative_task_binding` (immutable trigger): `(company_id, mission_id, occurrence_key)` PK, `outcome text NOT NULL DEFAULT 'PROPOSAL_CANDIDATE_ONLY' CHECK (outcome = 'PROPOSAL_CANDIDATE_ONLY')`, `task_id uuid NOT NULL` (`UNIQUE (company_id, task_id)`, FK `opc.task`), `approval_ref text NOT NULL`, `created_at`, composite FK `(company_id, mission_id, occurrence_key, outcome)` -> `opc.initiative_occurrence(company_id, mission_id, occurrence_key, outcome)`.
  16. `opc.attention_item`, `opc.attention_preference`, `opc.backup_snapshot` (immutable trigger), `opc.recovery_drill` (immutable trigger):
      - `attention_item`: `(company_id, id)` PK/UNIQUE, `recipient_principal_id`, `source_org_id`, `category`, `priority IN ('P0','P1','P2','P3')`, `status IN ('OPEN','READ','ACKNOWLEDGED','DISMISSED')`, `decision_ref`, `params_hash` (`^[0-9a-f]{64}$`), `dedup_key`, `title`, `evidence_json`, `options_json`, `recommendation`, `ignored_consequence`, `human_minutes_estimate integer CHECK (>= 0)`, `default_authorized_behavior`, `deadline timestamptz`, `version bigint NOT NULL DEFAULT 1`, `created_at`, `updated_at`, `UNIQUE (company_id, recipient_principal_id, dedup_key)`.
      - `attention_preference`: `(company_id, principal_id)` PK, `silenced_priorities_json jsonb NOT NULL DEFAULT '[]'::jsonb`, `digest_batch_window_seconds integer NOT NULL DEFAULT 900 CHECK (>= 0)`, `version bigint NOT NULL DEFAULT 1`, `updated_at`, `CHECK (NOT (silenced_priorities_json ? 'P0'))` (database-level immunity for `P0` critical alerts!).
      - `backup_snapshot` (immutable trigger): `(company_id, id)` PK/UNIQUE, `stop_epoch_at_backup bigint NOT NULL`, `recovery_epoch_at_backup bigint NOT NULL`, `manifest_storage_ref text NOT NULL`, `manifest_sha256 text NOT NULL CHECK (~ '^[0-9a-f]{64}$')`, `artifact_count integer NOT NULL CHECK (>= 0)`, `feed_cuts_json jsonb NOT NULL`, `created_by_principal_id`, `created_at`.
      - `recovery_drill` (immutable trigger): `(company_id, id)` PK/UNIQUE, `backup_snapshot_id` (FK `backup_snapshot`), `prior_recovery_epoch bigint NOT NULL`, `external_anchor_epoch bigint NOT NULL`, `new_recovery_epoch bigint NOT NULL CHECK (new_recovery_epoch > prior_recovery_epoch)`, `rpo_ms integer NOT NULL CHECK (>= 0)`, `rto_ms integer NOT NULL CHECK (>= 0)`, `guards_json jsonb NOT NULL`, `feed_reconciliation_json jsonb NOT NULL`, `verdict IN ('REARM_CANDIDATE','KEEP_STOPPED')`, `reconciliation_inventory_ref text NOT NULL`, `executed_by_principal_id`, `created_at`.

- [ ] **Step 1: Write failing integration test `tests/integration/m4-schema.test.ts`**
  - Verify `runMigrations` applies `0004_m4_business_ops_and_reliability.sql` idempotently, all M4 tables have `company_id uuid NOT NULL` and zero RLS (`relrowsecurity = false`).
  - Verify DB-level triggers & CHECKs:
    - `commercial_fact` rejects `agent` principal inserting `REVENUE`/`CASH_IN`/`ORDER`/`REFUND` while permitting `ESTIMATED`, rejects `UPDATE`/`DELETE`, enforces correction composite FK currency/provider parity.
    - `fulfillment_acceptance` & `commercial_reconciliation` enforce non-spoofable producer/recorder SoD FKs.
    - `customer_commitment` enforces same-customer successor self-FK and `TRANSFERRED` evidence parity.
    - `initiative_head` blocks DELETE, enforces monotonic `version` & `scan_watermark` (rejects clock rollback!); `initiative_occurrence` enforces `uq_initiative_one_slot` & `uq_initiative_one_event`; `initiative_task_binding` rejects binding a `SUPPRESSED_*` occurrence.
    - `attention_preference` rejects silencing `'P0'` at DB CHECK level!
    - `backup_snapshot` & `recovery_drill` reject `UPDATE`/`DELETE` and enforce `new_recovery_epoch > prior_recovery_epoch`.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m4-schema.test.ts` → FAIL.
- [ ] **Step 3: Write `migrations/0004_m4_business_ops_and_reliability.sql`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m4-schema.test.ts tests/integration/m3-schema.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(db): add M4 PostgreSQL 16 schema for commercial ops, 5-stage revenue, proactive work, attention, and DR drills"`

---

### Task 3: `@opc/operations` Scaffold & Commercial Operations Engine (`packages/operations/src/commercial.ts`)

**Files:**
- Create: `packages/operations/package.json`
- Create: `packages/operations/tsconfig.json`
- Create: `packages/operations/vitest.config.ts`
- Create: `packages/operations/src/index.ts`
- Create: `packages/operations/src/commercial.ts`
- Modify: `tsconfig.json` & `tsconfig.test.json` (add `@opc/operations` reference & path mapping; run `pnpm install --offline`)
- Create: `tests/integration/m4-commercial-ops.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`assertProjectStatusTransition`, `assertProductStatusTransition`, `assertCommitmentStatusTransition`, `assertSupportCaseStatusTransition`), `@opc/kernel` (`CommandBus`).
- Produces (`packages/operations/src/commercial.ts`):
  - `createProject`, `transitionProject` (`RouteOrgRequest`, CAS `expectedVersion`, closing a project NEVER closes a product!).
  - `createProduct`, `publishProductVersion`, `transitionProduct` (`PublishCapability` — `human | service` ONLY! `RETIRING -> RETIRED` requires zero open/partial/disputed `customer_commitment`s AND zero open/investigating `support_case`s on the product, otherwise throws `OpcError('CONFLICT_CAS', ...)` with structured blocker counts!).
  - `registerCustomerRef`, `observeOrderRef` (`PublishCapability` — idempotent external key lookup/insert, immutable order ref).
  - `authorizeCustomerCommitment` (`PublishCapability` — `human | service` ONLY so agents CANNOT forge contracts! Requires non-empty `authorizationRef`, existing `(orderId, customerId)`, existing `(productId, productVersion)`, AND `product.state === 'OPERATING'` — rejects commitments on `DEVELOPMENT`/`SALES_PAUSED`/`RETIRING`/`RETIRED` products with `INVALID_STATE_TRANSITION` + durable `DENY` audit!).
  - `transitionCustomerCommitment` (`PublishCapability` — CAS `expectedVersion`; `FULFILLED` requires at least one `ACCEPTED` `fulfillment_acceptance`, zero unresolved `DISPUTED` acceptances, and full declared `requiredScopeParts` coverage with duplicate delivery evidence NOT inflating coverage; `TRANSFERRED` requires same-customer `successorCommitmentId`, non-empty `transferEvidenceRef`, and anti-cycle validation across the successor chain!).
  - `recordFulfillment` (`RouteOrgRequest` — immutable delivery record referencing `artifact_version_id`, `scopePartRef`, `evidenceRef`, requires commitment in `OPEN | PARTIAL | DISPUTED`).
  - `acceptFulfillment` (`VerifyStep` — kernel `not_producer` SoD against `fulfillment.producer_principal_id`! Inserts immutable `opc.fulfillment_acceptance` (`ACCEPTED | REJECTED | DISPUTED`)).
  - `openSupportCase`, `transitionSupportCase` (`RouteOrgRequest` — CAS `expectedVersion`).
  - `listProjects`, `listProducts`, `listCustomerCommitments`, `listSupportCases` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing integration test `tests/integration/m4-commercial-ops.test.ts`**
  - Verify project lifecycle & independence from product closure.
  - Verify unprivileged agent blocked (`FORBIDDEN`) from calling `authorizeCustomerCommitment` (`DOP-02`); product in `SALES_PAUSED` rejects new commitments (`INVALID_STATE_TRANSITION` + durable `DENY` audit).
  - Verify partial fulfillment, independent `VerifyStep` acceptance (self-acceptance rejected `SEPARATION_OF_DUTIES_VIOLATION`), duplicate delivery evidence on same `scopePartRef` cannot satisfy full multi-part scope, disputed acceptance blocks `FULFILLED`.
  - Verify product retirement (`OPERATING -> SALES_PAUSED -> RETIRING -> RETIRED`) blocked while open commitment or open support case exists, and succeeds cleanly once commitment is `TRANSFERRED` to same-customer successor (rejecting cross-customer or cyclic transfers!) and support case is `CLOSED` (`PROD-10`, `FT-20`).
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m4-commercial-ops.test.ts` → FAIL.
- [ ] **Step 3: Scaffold `@opc/operations` and implement `packages/operations/src/commercial.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m4-commercial-ops.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(operations): scaffold @opc/operations and implement commercial projects, products, commitments, fulfillment SoD, and safe exit"`

---

### Task 4: Five-State Revenue Ledger & Read-Only Performance Attribution Engine (`packages/operations/src/revenue-and-performance.ts`)

**Files:**
- Create: `packages/operations/src/revenue-and-performance.ts`
- Modify: `packages/operations/src/index.ts`
- Create: `tests/integration/m4-revenue-and-performance.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`summarizeRevenueFiveStages`, `allocateSignedMinorUnits`, `computeFrozenCohortSummary`, `computeSlotUtilization`, `COMMERCIAL_FACT_KINDS`, `AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS`), `@opc/kernel` (`CommandBus`).
- Produces (`packages/operations/src/revenue-and-performance.ts`):
  - `proposeEstimatedRevenue(bus, input)` (`RouteOrgRequest` — strictly forces `kind = 'ESTIMATED'`; allows agents/humans/services to record projected revenue estimates without EVER touching contracted/settled/received/cash stages!).
  - `recordCommercialFact(bus, input)` (`ReconcileFact` — `human | service` ONLY, allowed even when company stopped / execution revoked! Rejects `agent` callers with `FORBIDDEN` + durable `DENY` audit AND reinforced by PG trigger `guard_commercial_fact_insert()`!):
    - Enforces `(provider, providerAccount, eventKey)` uniqueness: identical `payloadHash` + core fields returns idempotent `{ duplicate: true, fact }`; same key with differing `payloadHash` throws `OpcError('IDEMPOTENCY_CONFLICT', ...)` + durable `DENY` audit!
    - For `kind === 'CORRECTION'`: locks parent `commercial_fact`, verifies exact `(provider, providerAccount, currency, currencyExponent)` parity, verifies cumulative negative corrections/refunds never drive net below legal floor (when bounded against parent confirmed amount), and preserves immutable audit chain.
    - Explicitly rejects simulation/replay evidence refs (`evidenceRef` prefixed with `replay:` or `simulation:` -> `OpcError('FORBIDDEN', ...)` + durable `DENY` audit — `DBG-T12`!).
  - `reconcileCommercialFact(bus, input)` (`ReconcileFact` — kernel `not_producer` SoD via `resolveAuthContext` passing `fact.recorded_by_principal_id`! Inserts immutable `opc.commercial_reconciliation` with monotonic `version = prev + 1`).
  - `getRevenueFiveStateSummary(bus, input)` (`QueryAuthorizedView` — loads company `opc.commercial_fact` rows [optional `currency`, `orderId`, `fromIso`, `toIso`] and delegates to `summarizeRevenueFiveStages`, returning exact `BigInt` 5-stage breakdown per currency: `estimatedMinor`, `contractedMinor`, `settledMinor`, `receivedMinor`, `availableCashMinor`, plus `cashOutMinor`, `refundMinor`, `costMinor`, `receivableMinor`, `payableMinor`, `netContributionMinor`).
  - `listCommercialFacts(bus, input)` (`QueryAuthorizedView`).
  - `getPerformanceAttributionView(bus, input)` (`QueryAuthorizedView` — **100% read-only**, zero DB writes!):
    - Computes exact `BigInt` signed cost allocation across declared consumer weights via `allocateSignedMinorUnits` (routing unattributable costs to `suspenseMinor`, zero fake equal splits!).
    - Computes frozen cohort summary over real `opc.task` / `opc.usage_entry` / `opc.commercial_fact` records via `computeFrozenCohortSummary` (`provisional` flag when pending/unresolved costs exist!).
    - Computes slot utilization over `opc.agent_request_ticket` / `opc.agent_quota_policy` windows via `computeSlotUtilization` (preserving `UNKNOWN` occupied slots & `> 100%` utilization after policy reductions!).
    - Computes Net Contribution (`settledRevenue - refunds - direct/shared/maintenance costs`) with separate disclosure of unsettled liabilities, human minutes, and `ESTIMATED` projections.

- [ ] **Step 1: Write failing integration test `tests/integration/m4-revenue-and-performance.test.ts`**
  - Verify agent calling `proposeEstimatedRevenue` succeeds ONLY for `'ESTIMATED'`, while agent attempting `recordCommercialFact` (`ORDER`/`REVENUE`/`CASH_IN`/`REFUND`) is rejected `FORBIDDEN` (`G22`).
  - Verify `recordCommercialFact` works even after `StopCompany` (reconciliation decoupled from stop!), handles duplicate `(provider, providerAccount, eventKey)` idempotently vs payload-mismatch `IDEMPOTENCY_CONFLICT`, rejects `replay:`/`simulation:` evidence refs (`DBG-T12`), enforces correction chain currency/provider parity & cumulative bounds, and enforces independent `not_producer` SoD on `reconcileCommercialFact`.
  - Verify `getRevenueFiveStateSummary` cleanly separates `Estimated != Contracted != Settled != Received != Available Cash` across `USD` & `EUR` (`FT-20`, `PROD-11`), rejecting mixed-currency collapse without FX!
  - Verify `getPerformanceAttributionView` executes zero writes (verified via `audit_log`/`event_seq` & read-only behavior), produces exact signed integer allocations + `suspenseMinor`, accurate `provisional` cohort metrics, and un-clamped `> 100%` `slotUtilization` (`PERF-01`, `PERF-02`)!
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m4-revenue-and-performance.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/operations/src/revenue-and-performance.ts` and export from `packages/operations/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m4-revenue-and-performance.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(operations): implement 5-state revenue ledger with anti-agent guard and read-only performance attribution"`

---

### Task 5: Bounded Proactive Work & Founder Attention Router (`packages/operations/src/proactive-and-attention.ts`)

**Files:**
- Create: `packages/operations/src/proactive-and-attention.ts`
- Modify: `packages/operations/src/index.ts`
- Create: `tests/integration/m4-proactive-and-attention.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`computeDueUtcSlot`, `evaluateInitiativeSuppression`, `groupAttentionItemsForDisplay`, `computeStopProjectionState`), `@opc/kernel` (`CommandBus`).
- Produces (`packages/operations/src/proactive-and-attention.ts`):
  - **Bounded Proactive Work**:
    - `publishInitiativePolicy(bus, input)` (`PublishCapability` — `human | service` only): inserts immutable `opc.initiative_policy_revision` (`revision = prev + 1`, validates `validUntil > validFrom`, `graceSeconds < intervalSeconds`, `contentHash`), initializes `opc.initiative_head` (`revision = 0, version = 0, enabled = false`) if first revision, and optionally advances `initiative_head` monotonically.
    - `toggleInitiativeHead(bus, input)` (`PublishCapability`): CAS-updates `opc.initiative_head` (`expectedVersion`, monotonic `revision`, `enabled`, advancing `scan_watermark = GREATEST(scan_watermark, now)` on activation so enabling a mission NEVER retroactively fires old pre-activation slots!).
    - `scanProactiveUtcSlot(bus, input)` (`RouteOrgRequest`): locks `opc.initiative_head FOR UPDATE`, verifies `enabled === true` and `nowSec >= watermarkSec` (rejects clock rollback with `VALIDATION_ERROR`!), calls `computeDueUtcSlot` (selecting AT MOST 1 slot with exact `skippedCount` — NEVER bursts missed downtime!), evaluates `evaluateInitiativeSuppression` against live `tx.guard.stopped`, live budget envelope availability, policy window `[valid_from, valid_until)`, lineage depth/ancestry, rolling `max_per_window` & `cooldown_seconds` across ALL prior policy revisions (`opc.initiative_occurrence` WHERE `outcome = 'PROPOSAL_CANDIDATE_ONLY'`), inserts immutable `opc.initiative_occurrence` with deterministic trusted `occurrenceKey = 'utc:' + slotIso`, advances `scan_watermark`, and returns `{ outcome, selectedSlotIso, skippedCount, occurrence }` (duplicate scan of same slot + `payloadHash` returns idempotent historical receipt; differing `payloadHash` throws `IDEMPOTENCY_CONFLICT`!).
    - `recordProactiveEventOccurrence(bus, input)` (`RouteOrgRequest`): event-driven proactive trigger bound to verified `opc.outbox(company_id, event_id)`, enforcing identical suppression precedence & `uq_initiative_one_event` idempotency!
    - `bindInitiativeTask(bus, input)` (`PublishCapability` — `human | service` only): requires `PROPOSAL_CANDIDATE_ONLY` occurrence + non-empty `approvalRef`, atomically inserts `opc.task` (or binds authorized task) + immutable `opc.initiative_task_binding` (`UNIQUE(company_id, task_id)`), strictly separating proactive proposal from execution admission (`INIT-01`)!
    - `listInitiativeMissions(bus, input)` (`QueryAuthorizedView`).
  - **Founder Attention Router**:
    - `enqueueAttentionItem(bus, input)`:
      - If `priority === 'P0'`, MUST execute via `PublishCapability` (`human | service` trusted monitoring/governance ONLY — rejects untrusted `agent` callers attempting to forge `P0` emergencies with `FORBIDDEN` + durable `DENY` audit!).
      - For `P1..P3`, executes via `RouteOrgRequest` (`human | agent | service`).
      - Enforces `(company_id, recipient_principal_id, dedup_key)` deduplication (identical `paramsHash` returns existing item; differing `paramsHash` throws `IDEMPOTENCY_CONFLICT` so distinct approvals are NEVER collapsed!).
    - `updateAttentionSilencePolicy(bus, input)` (`PublishCapability`): updates `opc.attention_preference` with CAS; explicitly rejects `'P0'` in `silencedPriorities` (`FORBIDDEN` + durable `DENY` audit, backed by DB CHECK `NOT (silenced_priorities_json ? 'P0')`!).
    - `markAttentionItemState(bus, input)` (`PublishCapability`): transitions `attention_item.status` (`READ | ACKNOWLEDGED | DISMISSED`) with CAS `expectedVersion`; explicitly verifies & guarantees it NEVER mutates `opc.approval` or `opc.customer_commitment` (`sent != read != acknowledged != approved` — `INIT-02`!).
    - `getAttentionInbox(bus, input)` (`QueryAuthorizedView`): enforces strict recipient/admin ACL (cross-tenant/unauthorized denied), applies silence filter strictly to non-`P0` items (`P0` ALWAYS surfaced regardless of silence settings!), groups via `groupAttentionItemsForDisplay` (preserving every distinct item `id`, `decisionRef`, `paramsHash`, `deadlineIso`), and includes live `stopProjectionState` computed via `computeStopProjectionState` from `opc.company_guard`, active `opc.lease`s, and in-flight/`UNKNOWN` `opc.dispatch_attempt`s!

- [ ] **Step 1: Write failing integration test `tests/integration/m4-proactive-and-attention.test.ts`**
  - Proactive Work (`INIT-01`): missed 5-hour window fires AT MOST 1 slot (`skippedCount = 4`), clock rollback rejected, duplicate slot scan returns historical receipt, `StopCompany` triggers `SUPPRESSED_POLICY`, lineage depth/cycle triggers `SUPPRESSED_LINEAGE`, rate limit/cooldown persists across policy revision upgrades (`SUPPRESSED_RATE`), `PROPOSAL_CANDIDATE_ONLY` creates zero tasks until `bindInitiativeTask` (`PublishCapability`, rejecting `SUPPRESSED_*` occurrences!).
  - Attention Router (`INIT-02`, `DOP-03`): agent attempting `P0` emergency fails `FORBIDDEN`; `updateAttentionSilencePolicy(['P0'])` fails `FORBIDDEN`; silencing `P2`/`P3` hides `P3` in inbox while `P0` stays visible; two approvals in same category with different `paramsHash`/`deadlineIso` are grouped for display ONLY with both distinct items preserved; `READ`/`ACKNOWLEDGED` leaves underlying `opc.approval` `PENDING` (zero auto-approval!); `stopProjectionState` transitions accurately through `UNKNOWN_OR_PENDING` / `FENCED_RECONCILING` / `STOPPED_VERIFIED`!
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m4-proactive-and-attention.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/operations/src/proactive-and-attention.ts` and export from `packages/operations/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m4-proactive-and-attention.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(operations): implement bounded UTC proactive work and Founder Attention Router"`

---

### Task 6: Offline Deterministic Replay Debugger, `recovery_epoch` Independent DR Backup-Restore Drill & Artifact GC (`packages/operations/src/replay-and-recovery.ts`)

**Files:**
- Modify: `packages/kernel/src/services/governance.ts` (backwards-compatible `expectedRecoveryEpoch?: number` & `reconciliationInventoryRef?: string` CAS on `rearmCompany`)
- Create: `packages/operations/src/replay-and-recovery.ts`
- Modify: `packages/operations/src/index.ts`
- Create: `tests/integration/m4-replay-and-recovery.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`evaluateBreakpointSafety`, `verifyReplayTraceSequence`, `evaluateRecoveryReadiness`, `evaluateArtifactGcCandidate`, `DR_RECONCILIATION_FEEDS`), `@opc/kernel` (`CommandBus`, `stopCompany`, `rearmCompany`), `@opc/gateway` (`LocalArtifactStore`).
- Produces:
  - `@opc/kernel/governance.ts`: extends `RearmCompanyInput` with optional `expectedRecoveryEpoch?: number` (when provided, enforces `recovery_epoch = $expectedRecoveryEpoch` CAS in `UPDATE opc.company_guard`, throwing `CONFLICT_CAS` on mismatch!) and optional `reconciliationInventoryRef?: string` (recorded in audit & outbox metadata!). 100% backwards-compatible with all Phase 1–3 tests!
  - `@opc/operations/replay-and-recovery.ts`:
    - **`runOfflineReplayDebug(bus, input)`** (`QueryAuthorizedView` — 100% read-only, ZERO production DB writes, ZERO external calls!):
      - Rejects `mode === 'AUTHORIZED_PRODUCTION'` (replay debugger strictly runs in `OFFLINE_REPLAY` or `INSPECT` mode!).
      - If `breakpoint` is requested, evaluates `evaluateBreakpointSafety` (rejecting unsafe pause with live lease/open gateway/unknown effect).
      - Loads historical `command_receipt` + `outbox` trace for `companyId` within `[fromIso, eventCutoffIso]` (and checks live read ACL + `opc.memory_revocation` tombstones for any referenced `memoryIds`/`sourceRefs` — blocking revoked/cross-tenant data even in historical snapshots `DBG-T04`!).
      - Verifies exact causal order & `(key, operation, target, requestHash)` via `verifyReplayTraceSequence` (returning `diverged: true` and failing closed on ANY mismatch, missing fixture, extra call, or unconsumed trailing fixture — `DBG-T01`/`DBG-T02`!).
      - Re-verifies `Envelope` conservation (`cap === free + delegated + held + risk + actual`) & commercial fact digest integrity without modifying a single row (`zeroProductionWritesVerified: true`, `commercialPromotionAllowed: false` — `DBG-T12`!).
    - **`createVerifiedBackupSnapshot(bus, artifactStore, input)`** (`PublishCapability`):
      - Locks `company_guard` (read-consistent tenant snapshot), captures authoritative 6-feed cuts & SHA-256 digests (`revocations_deletions`, `approval_idempotency`, `actions`, `usage`, `request_resources`, `responsibilities`), re-verifies every tenant `opc.artifact_version` blob on disk via `artifactStore.readVerified(storageRef, contentHash)` (failing closed if any blob is missing or tampered!), writes the canonical RFC 8785 JCS backup manifest into `LocalArtifactStore`, and inserts immutable `opc.backup_snapshot`!
    - **`executeDisasterRecoveryDrill(bus, artifactStore, input)`** (`PublishCapability` — executes safely even when company is stopped by using `ReconcileFact` OR stopping first / fencing inside `ReconcileFact`! Wait: note `PublishCapability` has `allowWhenCompanyStopped: false`, whereas `ReconcileFact` has `allowWhenCompanyStopped: true, allowAfterExecutionRevoked: true, allowedActorKinds: ['human', 'service']`! Using `ReconcileFact` for `executeDisasterRecoveryDrill` allows running the DR drill AFTER `StopCompany` while the company is safely stopped — exact v4.0 spec compliance!!):
      - Inside a single locked `ReconcileFact` tx (measuring `startedAtMs` -> `rtoMs` and `rpoMs`):
        1. **Old-Site Fencing**: sets `opc.company_guard.stopped = true`, bumps `stop_epoch = stop_epoch + 1`, advances `recovery_epoch = GREATEST(recovery_epoch, backupRow.recovery_epoch_at_backup, externalAnchorEpoch) + 1` (requiring `externalAnchorEpoch >= GREATEST(recovery_epoch, backupRow.recovery_epoch_at_backup)` so an old/stale external anchor CANNOT roll back epochs!), revokes ALL active `opc.lease` rows (`active = false, revoked = true`) AND revokes ALL active `agent` `opc.api_token` rows (`revoked_at = clock_timestamp()`), proving pre-recovery workers and old credentials immediately fail `FENCING_EPOCH_STALE` / `UNAUTHORIZED` (`G21`, `DBG-T11`)!
        2. **Backup & Object Verification**: verifies backup manifest SHA-256 via `artifactStore.readVerified` AND re-verifies every tenant `artifact_version` blob SHA-256 on disk (`objectsVerified`), and confirms all `opc.memory_revocation` tombstones remain intact (`currentPolicyVerified`, `DBG-T11`)!
        3. **6-Feed Post-Backup Reconciliation**: computes live observed cuts/hashes across ALL 6 mandatory feeds (`revocations_deletions`, `approval_idempotency`, `actions`, `usage`, `request_resources`, `responsibilities`), reconciles against the backup snapshot's feed cuts + any explicitly supplied post-backup external feed receipts (`observedExternalFeedCuts`), ensures any `HANDOFF_MARKED`/`UNKNOWN` external actions stay isolated (`unknownIsolated`), and records `feedReconciliation`.
        4. **7-Guard Verdict & Immutable Audit**: evaluates `evaluateRecoveryReadiness` across all 7 guards + all 6 feeds -> `'REARM_CANDIDATE'` iff every guard holds, else `'KEEP_STOPPED'`; inserts immutable `opc.recovery_drill` with `rpo_ms`, `rto_ms`, `new_recovery_epoch`, `reconciliation_inventory_ref`, and emits `dr.recovery_drill.recorded` outbox event!
    - **`evaluateArtifactGcPlan(bus, input)`** (`QueryAuthorizedView`):
      - Scans tenant `opc.artifact_version` rows, checks live references across `step_result`, `product_version`, `fulfillment`, `capability_version`, `change_proposal`, and `backup_snapshot`, runs `evaluateArtifactGcCandidate` (enforcing `<= 4096` ref bound, `refCount === 0`, `!held`, `!backupDependency`, `generationMatch`, `deleteIdentityFenced`), and returns structured `DELETE_CANDIDATE` vs `BLOCKED` candidates (`STR-01`)!

- [ ] **Step 1: Write failing integration test `tests/integration/m4-replay-and-recovery.test.ts`**
  - Replay Debugger (`DBG-01`, `DBG-02`, `DBG-T01..T04`, `DBG-T12`): exact trace match succeeds with zero DB writes (`event_seq` & `audit_log` unchanged); tampered `requestHash` / missing fixture / extra call fails `diverged: true`; unsafe breakpoint with live lease fails; revoked memory / cross-tenant ref blocked in replay (`DBG-T04`); `AUTHORIZED_PRODUCTION` mode rejected.
  - Backup & `recovery_epoch` DR Drill (`G21`, `FT-18`, `H13`, `STR-01`, `STR-02`, `DBG-T11`):
    - Create live active worker lease + agent API token + verified artifact + promoted & revoked memory + `UNKNOWN` external action -> `createVerifiedBackupSnapshot` succeeds; tampered blob on disk causes snapshot verification to fail!
    - Run `executeDisasterRecoveryDrill` (after `StopCompany`!) -> verifies `newRecoveryEpoch > priorRecoveryEpoch`, old pre-recovery worker `submitStepOutcome` immediately fails `FENCING_EPOCH_STALE`, old agent Bearer token immediately fails `UNAUTHORIZED`, revoked memory stays invisible in Hybrid RAG, all 6 feeds reconciled, `rpoMs`/`rtoMs` recorded, and `KEEP_STOPPED` returned when a guard fails (e.g., `oldSiteFenced: false` or `unknownIsolated: false`)!
    - Verify `rearmCompany` rejects stale `expectedRecoveryEpoch` (`CONFLICT_CAS`), and succeeds with exact `(expectedStopEpoch, expectedRecoveryEpoch, approvalRef, reconciliationInventoryRef)`!
    - Verify `evaluateArtifactGcPlan` marks backup-referenced & fulfillment-referenced artifacts `BLOCKED` while marking unreferenced expired staging artifacts `DELETE_CANDIDATE` (`STR-01`)!
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m4-replay-and-recovery.test.ts` → FAIL.
- [ ] **Step 3: Extend `rearmCompany` in `packages/kernel/src/services/governance.ts` and implement `packages/operations/src/replay-and-recovery.ts` + export from `packages/operations/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m4-replay-and-recovery.test.ts tests/integration/m1-governance-and-bootstrap.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(operations): add offline replay debugger, recovery_epoch DR backup-restore drill, and artifact GC verifier"`

---

### Task 7: Control Plane M4 API (`apps/server/src/operations-routes.ts`), CLI (`opc business / proactive / replay / dr`) & Founder Console v1.0 (`apps/console`)

**Files:**
- Modify: `apps/server/package.json` & `apps/server/tsconfig.json` (add `@opc/operations`)
- Create: `apps/server/src/operations-routes.ts`
- Modify: `apps/server/src/routes.ts` (wire `registerOperationsRoutes` + optional `expectedRecoveryEpoch` / `reconciliationInventoryRef` on `/api/company/rearm`)
- Modify: `apps/cli/package.json`, `apps/cli/tsconfig.json`, `apps/cli/src/cli.ts` (`opc business`, `opc proactive`, `opc replay`, `opc dr`)
- Modify: `apps/console/index.html` (`OPC OS — Founder Console v1.0`), `apps/console/src/{api.ts, form-utils.ts, App.tsx, styles.css}`
- Create: `apps/console/src/components/BusinessRevenueTab.tsx`
- Create: `apps/console/src/components/ProactiveAttentionTab.tsx`
- Create: `apps/console/src/components/ReplayDrTab.tsx`
- Create: `tests/unit/console-v10-forms.test.ts`
- Create: `tests/integration/m4-server-and-cli.test.ts`

**Interfaces:**
- Consumes: `@opc/operations`, `apps/server/src/http-utils.ts` (`authenticateBearerRequest`, `resolveIdempotencyKey`, `serializeJsonSafe`, `MICRO_USD_INPUT_SCHEMA`, `positiveIntQuerySchema`, signed `BIGINT_MINOR_INPUT_SCHEMA`).
- Produces:
  - **Bearer-authenticated, `.strict()` Zod-validated M4 REST routes (`apps/server/src/operations-routes.ts`, ZERO duplicated SQL!)**:
    - Commercial: `GET/POST /api/business/projects`, `POST /api/business/projects/:projectId/transition`, `GET/POST /api/business/products`, `POST /api/business/products/:productId/versions`, `POST /api/business/products/:productId/transition`, `POST /api/business/customers`, `POST /api/business/orders`, `GET/POST /api/business/commitments`, `POST /api/business/commitments/:commitmentId/transition`, `POST /api/business/commitments/:commitmentId/fulfillments`, `POST /api/business/fulfillments/:fulfillmentId/accept`, `GET/POST /api/business/support-cases`, `POST /api/business/support-cases/:caseId/transition`.
    - Revenue & Read-Only Attribution: `POST /api/revenue/estimates`, `GET/POST /api/revenue/facts`, `POST /api/revenue/facts/:factId/reconcile`, `GET /api/revenue/summary`, `POST /api/revenue/attribution`.
    - Proactive & Attention: `GET /api/proactive/missions`, `POST /api/proactive/policies`, `POST /api/proactive/missions/:missionId/toggle`, `POST /api/proactive/missions/:missionId/scan`, `POST /api/proactive/missions/:missionId/events`, `POST /api/proactive/missions/:missionId/bind-task`, `GET /api/attention/inbox`, `POST /api/attention/items`, `PUT /api/attention/preferences`, `POST /api/attention/items/:itemId/state`.
    - Replay & DR: `POST /api/replay/run`, `POST /api/dr/backups`, `POST /api/dr/drill`, `GET /api/dr/drills`, `POST /api/dr/gc-plan`.
  - **CLI subcommands (`apps/cli/src/cli.ts`)**: `opc business {projects,products,commitments,revenue}`, `opc proactive {missions,scan,inbox}`, `opc replay run`, `opc dr {backup,drill,gc}` supporting both HTTP (`--server-url`) and direct-DB modes with `BigInt`-safe JSON output.
  - **Founder Console v1.0 (`apps/console`)**: adds 3 clean production tabs (**Business & Revenue**, **Proactive & Attention**, **Replay & DR Reliability**), preserves all Phase 1–3 tabs, form state on error, `AbortController` cancellation, disconnect cleanup, and builds cleanly via `pnpm --filter @opc/console build`!

- [ ] **Step 1: Write failing tests `tests/unit/console-v10-forms.test.ts` and `tests/integration/m4-server-and-cli.test.ts`**
  - Verify `401` without Bearer token, `400` on `.strict()` extra fields / invalid signed minor units / invalid query params, `403` when agent tries to record real revenue or forge `P0` alert or silence `P0`!
  - Exercise end-to-end HTTP flows for commercial commitments, 5-stage revenue summary, read-only attribution, bounded UTC proactive scan, attention inbox grouping, offline replay debugger, and `recovery_epoch` backup + DR drill + rearm!
  - Exercise CLI M4 commands in BOTH live TCP HTTP mode AND direct-DB mode, and verify `pnpm --filter @opc/console build` (`OPC OS — Founder Console v1.0`)!
- [ ] **Step 2: Run tests to verify RED**
  - Run: `pnpm vitest run tests/unit/console-v10-forms.test.ts tests/integration/m4-server-and-cli.test.ts` → FAIL.
- [ ] **Step 3: Implement `operations-routes.ts`, wire `routes.ts`, extend `cli.ts`, and implement Founder Console v1.0**
- [ ] **Step 4: Run tests, console build, & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/unit/console-v10-forms.test.ts tests/integration/m4-server-and-cli.test.ts tests/integration/m3-server-and-cli.test.ts && pnpm --filter @opc/console build && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(control-plane): add M4 operations API routes, CLI commands, and Founder Console v1.0"`

---

### Task 8: Phase 4 End-to-End Acceptance Suite (`tests/e2e/phase-4-acceptance.test.ts` — OPC OS v1.0 Exit Proof)

**Files:**
- Create: `tests/e2e/phase-4-acceptance.test.ts`

**Interfaces:**
- Consumes: Full wired Phase 1–4 Single-Company OPC OS v1.0 monolith (`@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, `@opc/runtime`, `@opc/org`, `@opc/evolution`, `@opc/operations`, `@opc/server`, `@opc/cli`) against real PostgreSQL 16 (`withIsolatedTestDb`), real `LocalArtifactStore`, real ephemeral TCP Fastify server (`127.0.0.1:0`), and real `opc` CLI!
- Produces: 3 full-story E2E production scenarios proving every M4 v1.0 exit gate (`G21`, `G22`, `FT-18`, `FT-20`, `H13`, `PROD-10..12`, `DOP-02..04`, `INIT-01..02`, `PERF-01..02`, `DBG-01..02`, `STR-01..02`):
  1. **Scenario 1 — Limited Real Business Operations, Five-State Revenue Separation, Read-Only Attribution & Safe Product Exit (`G22`, `FT-20`, `PROD-10..11`, `DOP-02`, `PERF-01..02`, `DBG-T12`)**:
     - Project + Product (`OPERATING`) + immutable `ProductVersion` + Customer + immutable Order -> Agent blocked from forging commitment (`403`) -> Founder authorizes `CustomerCommitment` -> Agent delivers partial fulfillment, self-accept fails `403 SEPARATION_OF_DUTIES_VIOLATION`, independent verifier accepts via `VerifyStep` -> Duplicate delivery does not satisfy missing scope -> Agent records `ESTIMATED` revenue (`200`), blocked `403` on `REVENUE`/`CASH_IN` -> Reconciler records `ORDER` -> `REVENUE` -> `CASH_IN` -> `REFUND` + `CORRECTION` (works even after `StopCompany`!) -> Rejects `replay:` evidence (`403`, `DBG-T12`) -> `GET /api/revenue/summary` & `opc business revenue` prove 5 distinct exact `BigInt` stages per currency without cross-currency mixing -> `POST /api/revenue/attribution` proves zero DB writes, exact signed allocation + `suspense`, provisional cohort, and `> 100%` un-clamped slot utilization -> Product retirement blocked while open commitment & support case exist, succeeds cleanly after `SALES_PAUSED` + same-customer `TRANSFERRED` commitment + `CLOSED` support case!
  2. **Scenario 2 — Bounded Fixed-UTC Proactive Work & Founder Attention Router (`INIT-01`, `INIT-02`, `DOP-03`)**:
     - Publish proactive policy (`interval = 3600s`, `grace = 600s`, `maxPerWindow = 1`, `cooldown = 1800s`) -> Activate head -> Simulate 5-hour outage (`now = watermark + 5h`) -> `POST /api/proactive/missions/:id/scan` fires AT MOST 1 slot (`skippedCount = 4`, NEVER bursts!), emits `PROPOSAL_CANDIDATE_ONLY` (zero tasks auto-created!) -> Re-scanning hits rate limit (`SUPPRESSED_RATE`), persists across policy revision upgrade -> `StopCompany` triggers `SUPPRESSED_POLICY` -> After rearm, `bindInitiativeTask` binds approved task cleanly (`UNIQUE(company_id, task_id)`)!
     - Attention Router: Agent blocked from creating `P0` emergency (`403`) -> Silencing `P0` blocked (`403`) -> Silencing `P3` hides `P3` in `GET /api/attention/inbox` & `opc proactive inbox` while `P0` critical alert stays surfaced -> Two approvals in same category with distinct `paramsHash`/`deadlineIso` are grouped for display ONLY with both distinct items preserved -> `READ`/`ACKNOWLEDGED` leaves `opc.approval` `PENDING` (zero auto-approval!) -> `stopProjectionState` accurately reflects `FENCED_RECONCILING` / `STOPPED_VERIFIED`!
  3. **Scenario 3 — Offline Deterministic Replay Debugger (`DBG-01..02`, `DBG-T01..T12`) & Independent `recovery_epoch` DR Backup-Restore + GC Drill (`G21`, `FT-18`, `H13`, `STR-01..02`)**:
     - Create active worker lease + agent API token + promoted memory + revoked memory + verified `LocalArtifactStore` artifacts + `UNKNOWN` external action -> Run offline Replay Debugger via `POST /api/replay/run` & `opc replay run`: proves zero production DB writes (`event_seq` unchanged), exact match passes, tampered fixture fails `diverged: true` (`DBG-T01`), missing fixture fails (`DBG-T02`), unsafe live-lease breakpoint rejected (`DBG-T03`), revoked memory blocked even on historical replay (`DBG-T04`), and `commercialPromotionAllowed === false` (`DBG-T12`)!
     - Create verified backup snapshot via `POST /api/dr/backups` & `opc dr backup` -> Stop company -> Execute `recovery_epoch` DR drill via `POST /api/dr/drill`: proves `newRecoveryEpoch > priorRecoveryEpoch`, pre-recovery worker lease immediately fails `FENCING_EPOCH_STALE`, pre-recovery agent Bearer token immediately fails `401 UNAUTHORIZED`, revoked memory stays blocked after restore (`DBG-T11`), all 6 reconciliation feeds verified (`UNKNOWN` external action preserved isolated), measured `rpoMs`/`rtoMs` recorded, `verdict === 'REARM_CANDIDATE'`, and `POST /api/dr/gc-plan` blocks GC of backup/fulfillment-referenced artifacts while marking orphan staging artifacts `DELETE_CANDIDATE` (`STR-01`)!
     - Verify `RearmCompany` rejects stale `expectedRecoveryEpoch` (`409 CONFLICT_CAS`) and succeeds with matching `(expectedStopEpoch, expectedRecoveryEpoch, approvalRef, reconciliationInventoryRef)`!

- [ ] **Step 1: Write `tests/e2e/phase-4-acceptance.test.ts`**
- [ ] **Step 2: Run E2E acceptance suite**
  - Run: `pnpm vitest run tests/e2e/phase-4-acceptance.test.ts` → PASS.
- [ ] **Step 3: Run full repository verification**
  - Run: `pnpm typecheck && pnpm --filter @opc/console build && pnpm test` → ALL PASS (0 errors, 0 warnings, 0 orphan Docker containers).
- [ ] **Step 4: Commit**
  - `git commit -m "test(e2e): add Phase 4 M4 v1.0 acceptance proof covering G21, G22, FT-18, FT-20, and H13"`

---

## Phase 4 (OPC OS v1.0) Exit Checklist

- [ ] `pnpm typecheck` passes (`tsc -b` + `tsc -p tsconfig.test.json --noEmit`, zero `any`).
- [ ] `pnpm --filter @opc/console build` passes with zero errors (Founder Console v1.0).
- [ ] Bare `pnpm test` passes 100% offline (all Phase 0 + Phase 1 + Phase 2 + Phase 3 + Phase 4 unit, integration, and E2E suites) with zero warnings and zero orphan Docker containers.
- [ ] All M4 v1.0 exit gates verified against live PG16 + `LocalArtifactStore` + TCP Fastify + CLI: `G21` (backup restore + old-site fencing + `recovery_epoch` + 6-feed reconciliation + RTO/RPO), `G22` (authorized commitments + 5-state revenue separation + anti-agent self-reporting + refunds/corrections), `FT-18` (replay zero production writes + restore compatibility + measured RPO/RTO), `FT-20` (refunds/delayed cash-in + safe product exit & commitment transfer), `H13` (DR/GC/clock-rollback/exit drills), `PROD-10..12`, `DOP-02..04`, `INIT-01..02`, `PERF-01..02`, `DBG-01..02` (`DBG-T01..T12`), `STR-01..02`.
- [ ] Frozen 18 `CoreCommandName` catalog unchanged; `packages/runtime` still has zero `pg`/`@opc/kernel` imports; `@opc/operations` has zero `@opc/org`/`@opc/evolution`/`@opc/runtime` dependencies; zero RLS enabled in Phase 4; every new table carries `company_id UUID NOT NULL` + composite tenant FKs.
