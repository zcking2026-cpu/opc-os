# OPC OS Phase 5 (M5 Continuous Operations, 30/90-Day SLO Retrospectives, Asset & Tech-Debt Retirement, & Provider Continuity Drills v1.1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver **OPC OS Phase 5 / M5 (`LP05`, `LG-05`, `LIFE-05-01..04`)** — extending the single-company OPC OS v1.0 operating system (without creating second ledgers or new microservices) with pre-registered 30/90-day rolling SLO observation windows, 8 Cognitive Health diagnostics, strictly read-only operational retrospectives (cold-start vs reuse full-cost baseline, anti-starvation fair aging), unified Asset & Technical Debt lifecycle & 7-blocker controlled retirement (`CXG-02`), and Provider Disconnection / 429 Rate-Limit / Quota Exhaustion / MCP Disconnect 5-tier degradation & failover continuity drills (`CTY-01`, `CTY-02`, `ENGX-03`, `DIST-03`), plus Control Plane v1.1 (API, CLI, Founder Console tab) and full E2E acceptance proof (`tests/e2e/phase-5-acceptance.test.ts`).

**Architecture:** Follows the v4.0 M5 architectural rule (`planning/lifecycle/M5.md`) by extending `@opc/shared`, `@opc/domain` (`maturity-continuity.ts`), and `@opc/operations` (`maturity-ops.ts`, `asset-lifecycle.ts`, `continuity-drills.ts`) backed by incremental migration `migrations/0005_m5_maturity_and_continuity.sql`, keeping the package DAG strictly acyclic (`@opc/operations` depends only on `@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, `pg`; `@opc/runtime` zero `pg`/`@opc/kernel`) and keeping the 18 frozen `CoreCommandName` catalog untouched.

**Tech Stack:** Node.js 24.x, pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Fastify 5.x, React 19 + Vite 6 (Founder Console v1.1).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md) & `OPC-OS-v4.0.0-draft/planning/lifecycle/M5.md` (`LP05` / `LG-05`)

## Global Constraints

- Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, zero `any`); `pnpm typecheck` (`tsc -b && tsc -p tsconfig.test.json --noEmit`) & `pnpm --filter @opc/console build` must pass with 0 errors.
- Exact `BigInt` micro-USD / minor-unit arithmetic and integer basis-points (`bps`) everywhere; zero binary floating-point financial math.
- Every new table carries `company_id uuid NOT NULL REFERENCES opc.company(id)` with composite tenant-scoped FKs and zero RLS (RLS reserved for Phase 8 / M8).
- Frozen 18 `CoreCommandName` catalog (`packages/domain/src/commands.ts`) MUST NOT be modified:
  - `RouteOrgRequest`: `registerTechDebtItem`, `transitionTechDebtItem` (non-approval updates).
  - `VerifyStep` (`not_producer` SoD): `recordOperationalRetrospective` (independent evaluator != window owner!).
  - `PublishCapability` (`human | service` ONLY): `registerOperationWindow`, `transitionOperationWindow`, `captureSloObservationSnapshot`, `executeControlledAssetRetirement`, `registerContinuityPlan`, `transitionDegradationTier`, `executeProviderContinuityDrill` (with `ReconcileFact` fallback for `transitionDegradationTier`/`executeProviderContinuityDrill` when stopped).
  - `QueryAuthorizedView` (read-only): `listOperationWindows`, `listSloSnapshots`, `listRetrospectives`, `buildAssetInventoryHealth`, `evaluateAssetRetirementReadiness`, `listTechDebtItems`, `listContinuityPlans`, `listContinuityDrills`, `getCurrentDegradationState`.
- Read-only retrospective & anti-self-promotion invariant: Passing 30/90 days without full samples or passing hard gates NEVER promotes maturity; retrospective scores NEVER auto-grant permissions, raise budgets, expand `max_agents`/`max_requests`, or auto-retire critical `DR`/`audit`/`compliance` assets.
- Anti-429 account hopping & `UNKNOWN` retention invariant: `429` rate limits MUST respect bounded backoff within the approved account (NEVER silently hop accounts to evade rate limits); `UNKNOWN` external effects MUST NEVER be retried during failover and MUST preserve their slots/reserves; `NATIVE_RESUME` requires exact same `(runtimeRef, deploymentRef, accountRef)` + fenced writer, otherwise defaults to structured `REBUILD`.
- 100% offline `pnpm test` with 0 warnings and 0 orphan `opc.managed=true` Docker containers.

## Review Focus

1. **Pre-registered 30/90-day SLO windows & zero-sample honesty (`LIFE-05-01`, `LIFE-05-04`, `LG-05`)**: `evaluateSloWindowSnapshot` MUST separate cold-start vs reuse costs, mark missing/0-sample Cognitive Health diagnostics as `'UNKNOWN'` (never `'HEALTHY'`), and set `eligibleForMaturityPromotion: false` whenever sample coverage is incomplete or any hard gate fails (no time-elapsed promotion) — pinned in **Tasks 1, 2 & 3**.
2. **Conservative reverse-lineage closure & 7-blocker controlled retirement (`LIFE-05-02`, `CXG-02`)**: `evaluateAssetRetirementReadiness` MUST traverse reverse `opc.asset_lineage_edge` (`limit = 4096`, failing closed on overflow), refuse naive auto-retirement of `CRITICAL_GUARD` (`DR`/`audit`/`compliance`) assets, verify ALL 7 blocker categories (`activeConsumers`, `unresolvedEffects`, `openObligations`, `unreleasedResources`, `unsettledCosts`, `untransferredResponsibilities`, `unknownDependencies`), and forbid resurrecting revoked tombstones on rollback — pinned in **Tasks 1, 2 & 4**.
3. **Provider continuity, no-429-hopping, `REBUILD` vs `NATIVE_RESUME`, & fair anti-starvation (`LIFE-05-03`, `CTY-01`, `CTY-02`, `ENGX-03`, `DIST-03`)**: `429` MUST NOT trigger silent cross-account hopping; failover MUST preserve `UNKNOWN` actions without duplicate send, enforce monotonic checkpoint counters, require exact `(runtimeRef, deploymentRef, accountRef)` + fenced writer for `NATIVE_RESUME` (defaulting to `REBUILD`), enforce MCP `(connection, generation, schemaDigest)` re-auth on disconnect, and protect `emergencyReserve` + aging anti-starvation without exceeding `max_agents`/`max_requests` — pinned in **Tasks 1, 2 & 5**.
4. **Control Plane `.strict()` parity & full M5 E2E proof (`LG-05`)**: Zero duplicated SQL in `maturity-routes.ts`, `.strict()` Zod on every endpoint, `BigInt`-safe JSON/CLI serialization, Console v1.1 tab cleanly wired, and live PG16 E2E proof — pinned in **Task 6**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0005_m5_maturity_and_continuity.sql                     # 8 M5 tables + immutable triggers + SoD CHECKs (zero RLS)
├── packages/
│   ├── shared/src/ids.ts                                       # + 8 M5 Branded UUIDs
│   ├── domain/
│   │   ├── src/
│   │   │   ├── index.ts                                        # + exports maturity-continuity
│   │   │   └── maturity-continuity.ts                          # SLO window & 8 cognitive health diagnostics, 7-blocker asset retirement, 5-tier degradation, continuity failover, fair aging scheduler
│   │   └── test/
│   │       └── maturity-continuity.test.ts
│   └── operations/src/
│       ├── index.ts                                            # + exports maturity-ops, asset-lifecycle, continuity-drills
│       ├── maturity-ops.ts                                     # 30/90-day OperationWindow, immutable SLO snapshots, read-only Retrospectives
│       ├── asset-lifecycle.ts                                  # Asset health inventory, TechDebt register, 4096-bounded reverse closure & 7-blocker controlled retirement + safe rollback
│       └── continuity-drills.ts                                # ProviderContinuityPlan, 5-tier Degradation ladder, Provider/429/Quota/MCP/WorkerDrain continuity drills
├── apps/
│   ├── server/src/{maturity-routes.ts, routes.ts}              # M5 Bearer+.strict() REST routes (/api/maturity/*, /api/debt/*, /api/continuity/*)
│   ├── cli/src/cli.ts                                          # + opc maturity / debt / continuity subcommands
│   └── console/src/{index.html, api.ts, App.tsx, components/MaturityContinuityTab.tsx}
└── tests/
    ├── integration/
    │   ├── m5-schema.test.ts
    │   ├── m5-maturity-ops.test.ts
    │   ├── m5-asset-lifecycle.test.ts
    │   ├── m5-continuity-drills.test.ts
    │   └── m5-server-and-cli.test.ts
    └── e2e/
        └── phase-5-acceptance.test.ts                          # Full M5 LG-05 Exit Proof
```

---

### Task 1: M5 Branded IDs & Pure Domain Algorithms (`@opc/shared` + `@opc/domain`)

**Files:**
- Modify: `packages/shared/src/ids.ts`
- Create: `packages/domain/src/maturity-continuity.ts`
- Modify: `packages/domain/src/index.ts`
- Create: `packages/domain/test/maturity-continuity.test.ts`

**Interfaces:**
- Produces:
  - `@opc/shared`: `OperationWindowId`, `SloSnapshotId`, `RetrospectiveId`, `TechDebtId`, `AssetRetirementId`, `ContinuityPlanId`, `ContinuityDrillId`, `DegradationEventId`.
  - `@opc/domain/maturity-continuity`:
    - Frozen enums & transitions: `OPERATION_WINDOW_STATUSES` (`DRAFT | ACTIVE | CLOSED | ABORTED`) + `assertOperationWindowTransition`, `COGNITIVE_HEALTH_DIMENSIONS` (exact 8: `knowledge_freshness`, `context_anchor_completeness`, `evidence_coverage`, `prediction_calibration`, `memory_conflict_rate`, `capability_drift`, `repetition_rate`, `goal_deviation`), `COGNITIVE_HEALTH_STATUSES` (`HEALTHY | DEGRADED | UNHEALTHY | UNKNOWN`), `TECH_DEBT_STATUSES` (`OPEN | TRIAGED | MITIGATING | RESOLVED | ACCEPTED_RISK | WONT_FIX`) + `assertTechDebtTransition`, `ASSET_CRITICALITY_LEVELS` (`CRITICAL_GUARD | STANDARD | LOW`), `DEGRADATION_TIERS` (`FULL | CAPACITY_LIMITED | CORE_ONLY | READ_ONLY | SAFE_STOP`), `CONTINUITY_DRILL_KINDS` (`PROVIDER_DISCONNECT | RATE_LIMIT_429 | QUOTA_EXHAUSTION | MCP_DISCONNECT | WORKER_DRAIN`), `FAILOVER_MODES` (`REBUILD | NATIVE_RESUME`), `CONTINUITY_FAILURE_CAUSES` (`CAPABILITY_INSUFFICIENT | DATA_INSUFFICIENT | PROVIDER_OUTAGE | RATE_LIMIT_429 | TOOL_FAILURE | POLICY_ERROR | LEDGER_OR_AUTHZ_FAILURE`).
    - `evaluateSloWindowSnapshot(input)`: computes exact integer `BigInt` `p50/p95/p99` percentiles (nearest-rank), `errorBudgetRemainingBps`, `burnRateBps`, 8 Cognitive Health statuses (marking ANY dimension with `sampleCount === 0` strictly `'UNKNOWN'`, NEVER `'HEALTHY'`), `coldStartCostMicroUsd` vs `reuseCostMicroUsd`, and `eligibleForMaturityPromotion` (`false` if `sampleCount < minRequiredSamples || !allHardGatesPassed || unknownRateBps > maxUnknownRateBps || errorBudgetRemainingBps < 0n || rtoMs > maxRtoMs || rpoMs > maxRpoMs || anyCognitiveUnhealthy`).
    - `evaluateAssetRetirementDecision(input)`: enforces anti-naive-deletion (`criticality === 'CRITICAL_GUARD' && !explicitCriticalOverrideApproval` -> `'BLOCKED'`), enforces complete reverse lineage closure (`!lineageClosureComplete` -> `'BLOCKED'`), and checks all 7 blocker categories (`activeConsumers`, `unresolvedEffects`, `openObligations`, `unreleasedResources`, `unsettledCosts`, `untransferredResponsibilities`, `unknownDependencies`) -> `'RETIRE_READY'` iff all 7 are `0` and guards pass, else `'BLOCKED'` with structured reasons.
    - `evaluateProviderContinuitySwitch(input)`:
      - Enforces root-cause rules: `failureCause === 'LEDGER_OR_AUTHZ_FAILURE'` -> forces `recommendedTier = 'SAFE_STOP'`, `allowFailover = false`; `failureCause === 'RATE_LIMIT_429'` -> forbids silent cross-account hopping (`accountSwitchAttempted === true` -> `{ allowed: false, code: 'FORBIDDEN', reason: 'rate_limit_429_forbids_silent_account_hopping' }`), permits bounded backoff within same approved account; `failureCause === 'POLICY_ERROR'` -> forbids capability/model escalation!
      - Enforces `UNKNOWN` action retention (`unresolvedUnknownActionCount > 0 && retryUnknownAttempted` -> `{ allowed: false, code: 'FORBIDDEN' }`).
      - Enforces checkpoint counter monotonicity (`targetCounters < sourceCounters` -> `{ allowed: false, code: 'CONFLICT_CAS' }`) and distinct target bindings (`targetLeaseRef !== sourceLeaseRef`, `targetManifestRef !== sourceManifestRef`).
      - Enforces `NATIVE_RESUME` strict preconditions (`sameRuntime && sameDeployment && sameAccount && nativeFormatVerified && oldWriterFenced && liveAclAndRevocationEnforced`), otherwise rejects `NATIVE_RESUME` and requires `REBUILD` (`loadsOpaque: false`).
      - For MCP failover (`MCP_DISCONNECT`), requires `targetGeneration > sourceGeneration && reauthenticated && schemaRediscovered && !replayedIrreversibleAction`.
    - `evaluateFairAgingAdmission(input)` (`ENGX-03`): deterministic fair scheduling across waiting requests with `emergencyReserve` protection (low-priority batch jobs cannot consume the last `emergencyReserve` slots), priority + aging boost (`waitSec >= agingThresholdSec` prevents starvation), and exact over-limit admission freeze (`occupiedSlots >= maxRequests` -> deny new admission without dropping existing holds!).

- [ ] **Step 1: Write failing unit tests in `packages/domain/test/maturity-continuity.test.ts`**
- [ ] **Step 2: Run tests to verify RED**
- [ ] **Step 3: Implement M5 IDs & `packages/domain/src/maturity-continuity.ts` + export from `packages/domain/src/index.ts`**
- [ ] **Step 4: Run `pnpm vitest run packages/domain/test/maturity-continuity.test.ts packages/shared packages/domain && pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(domain): add M5 branded IDs, SLO/cognitive health evaluator, asset retirement, continuity failover, and fair aging`)

---

### Task 2: M5 PostgreSQL 16 Schema (`migrations/0005_m5_maturity_and_continuity.sql`) & Constraint Verification

**Files:**
- Create: `migrations/0005_m5_maturity_and_continuity.sql`
- Create: `tests/integration/m5-schema.test.ts`

**Interfaces:**
- Produces 8 idempotent PG16 tables (`company_id uuid NOT NULL REFERENCES opc.company(id)` + composite tenant FKs, zero RLS, `bigint` micro-USD/ms, immutable triggers):
  1. `opc.operation_window`: `(company_id, id)`, `name`, `business_scope`, `window_days CHECK (>= 1)`, `baseline_ref`, `metric_policy_version`, `objectives_json` (`jsonb_typeof = 'object'`), `owner_principal_id`, `evaluator_principal_id` (`CHECK (evaluator_principal_id <> owner_principal_id)`), `status IN ('DRAFT','ACTIVE','CLOSED','ABORTED')`, `started_at`, `ends_at`, `version bigint DEFAULT 1`, `UNIQUE (company_id, id, owner_principal_id)`.
  2. `opc.slo_observation_snapshot` (immutable trigger): `(company_id, id)`, `window_id`, `cutoff_at`, `sample_count integer CHECK (>= 0)`, `p50_ms`, `p95_ms`, `p99_ms`, `error_budget_remaining_bps integer`, `burn_rate_bps integer CHECK (>= 0)`, `unknown_count integer CHECK (>= 0)`, `measured_rpo_ms integer CHECK (>= 0)`, `measured_rto_ms integer CHECK (>= 0)`, `cold_start_cost_micro_usd bigint CHECK (>= 0)`, `reuse_cost_micro_usd bigint CHECK (>= 0)`, `human_minutes integer CHECK (>= 0)`, `cognitive_health_json` (`object`), `slo_passed boolean`, `eligible_for_promotion boolean`, `snapshot_digest text CHECK (~ '^[0-9a-f]{64}$')`, `recorded_by_principal_id`, `recorded_at`.
  3. `opc.operational_retrospective` (immutable trigger): `(company_id, id)`, `window_id`, `snapshot_id`, `owner_principal_id`, `reviewer_principal_id`, `verdict IN ('ACCEPTED','REJECTED','DEFERRED')`, `findings_json` (`array`), `proposal_refs_json` (`array`), `evidence_refs_json` (`array`), `notes`, `recorded_at`, `CHECK (reviewer_principal_id <> owner_principal_id)`, composite FK `(company_id, window_id, owner_principal_id)` -> `opc.operation_window(company_id, id, owner_principal_id)` (prevents owner spoofing at DB level!).
  4. `opc.tech_debt_item`: `(company_id, id)`, `asset_ref`, `asset_kind`, `criticality IN ('CRITICAL_GUARD','STANDARD','LOW')`, `owner_principal_id`, `purpose`, `maintenance_commitment`, `exit_criteria`, `upkeep_cost_micro_usd bigint CHECK (>= 0)`, `status IN ('OPEN','TRIAGED','MITIGATING','RESOLVED','ACCEPTED_RISK','WONT_FIX')`, `version bigint DEFAULT 1`, `created_at`, `updated_at`.
  5. `opc.asset_retirement_record` (immutable trigger): `(company_id, id)`, `asset_ref`, `asset_kind`, `criticality`, `lineage_complete boolean`, `impacted_count integer CHECK (>= 0)`, `impact_closure_hash text CHECK (~ '^[0-9a-f]{64}$')`, `blockers_json` (`object`), `replacement_ref`, `decision IN ('BLOCKED','DRAINING','RETIRED','RESTORED_PRIOR')`, `approver_principal_id`, `reason`, `recorded_at`.
  6. `opc.provider_continuity_plan`: `(company_id, id)`, `provider_key`, `primary_account_id` (FK `opc.provider_account`), `fallback_targets_json` (`array`), `degradation_tier IN ('FULL','CAPACITY_LIMITED','CORE_ONLY','READ_ONLY','SAFE_STOP')`, `max_429_backoff_ms integer CHECK (>= 0)`, `emergency_reserve_slots integer CHECK (>= 0)`, `aging_threshold_seconds integer CHECK (>= 1)`, `last_tested_at`, `version bigint DEFAULT 1`, `UNIQUE (company_id, provider_key)`.
  7. `opc.continuity_drill_record` (immutable trigger): `(company_id, id)`, `plan_id`, `drill_kind IN ('PROVIDER_DISCONNECT','RATE_LIMIT_429','QUOTA_EXHAUSTION','MCP_DISCONNECT','WORKER_DRAIN')`, `failure_cause`, `failover_mode IN ('REBUILD','NATIVE_RESUME')`, `degradation_tier`, `account_hop_blocked boolean`, `unknown_actions_preserved boolean`, `duplicate_sends_prevented boolean`, `quota_caps_preserved boolean`, `reconciled_billing_micro_usd bigint CHECK (>= 0)`, `verdict IN ('PASS','FAIL','UNKNOWN')`, `evidence_json` (`object`), `executed_by_principal_id`, `recorded_at`.
  8. `opc.degradation_state_log` (immutable trigger): `(company_id, id)`, `plan_id`, `previous_tier`, `next_tier`, `trigger_reason`, `actor_principal_id`, `recorded_at`.

- [ ] **Step 1: Write failing `tests/integration/m5-schema.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `migrations/0005_m5_maturity_and_continuity.sql`**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m5-schema.test.ts tests/integration/m4-schema.test.ts && pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(db): add M5 PostgreSQL 16 schema for SLO windows, retrospectives, tech debt, asset retirement, and continuity drills`)

---

### Task 3: 30/90-Day Rolling SLO Observation Windows & Read-Only Retrospectives (`packages/operations/src/maturity-ops.ts`)

**Files:**
- Create: `packages/operations/src/maturity-ops.ts`
- Modify: `packages/operations/src/index.ts`
- Create: `tests/integration/m5-maturity-ops.test.ts`

**Interfaces:**
- Produces:
  - `registerOperationWindow` (`PublishCapability`, enforces `evaluatorPrincipalId !== ownerPrincipalId` SoD).
  - `transitionOperationWindow` (`PublishCapability`, CAS `expectedVersion`, `assertOperationWindowTransition`).
  - `captureSloObservationSnapshot` (`PublishCapability`, queries live PG16 tables `opc.run`, `opc.step`, `opc.agent_request_ticket`, `opc.dispatch_attempt`, `opc.usage_entry`, `opc.memory_conflict`, `opc.recovery_drill` for `[started_at, cutoff_at]`, evaluates `evaluateSloWindowSnapshot` separating cold-start vs reuse costs, zero-sample `'UNKNOWN'` cognitive health, and no time-elapsed promotion, inserts immutable `opc.slo_observation_snapshot`).
  - `recordOperationalRetrospective` (`VerifyStep` with `resolveAuthContext` returning `resource.producerPrincipalId = window.owner_principal_id` kernel `not_producer` SoD! Strictly read-only attribution — verifies zero mutation to grants/quotas/budgets and inserts immutable `opc.operational_retrospective`).
  - `listOperationWindows`, `listSloSnapshots`, `listRetrospectives` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing `tests/integration/m5-maturity-ops.test.ts`** (verify 30/90-day pre-registration, SoD self-review blocked, zero-sample `'UNKNOWN'` cognitive health blocks promotion even if 30 days elapsed, cold-start vs reuse cost separation, read-only retrospective leaves grants/quotas/budgets untouched!)
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/operations/src/maturity-ops.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m5-maturity-ops.test.ts && pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(operations): implement 30/90-day SLO observation windows, cognitive health snapshots, and read-only retrospectives`)

---

### Task 4: Asset & Technical Debt Full Lifecycle & Controlled Retirement (`packages/operations/src/asset-lifecycle.ts`)

**Files:**
- Create: `packages/operations/src/asset-lifecycle.ts`
- Modify: `packages/operations/src/index.ts`
- Create: `tests/integration/m5-asset-lifecycle.test.ts`

**Interfaces:**
- Produces:
  - `registerTechDebtItem`, `transitionTechDebtItem` (`RouteOrgRequest` / `PublishCapability`, CAS `expectedVersion`, `assertTechDebtTransition`).
  - `buildAssetInventoryHealth` (`QueryAuthorizedView` aggregating active capabilities, products, memories, agents, tech-debt upkeep costs, and open obligations).
  - `evaluateAssetRetirementReadiness` (`QueryAuthorizedView` — conservative reverse closure over `opc.asset_lineage_edge` up to `4096` nodes failing closed on overflow + live 7-blocker check across `consumer_subscription`, `dispatch_attempt`, `customer_commitment`, `lease`/`agent_request_ticket`, `usage_entry`/`commercial_fact`, `handoff_record`, and unknown deps!).
  - `executeControlledAssetRetirement` (`PublishCapability` — enforces anti-naive-deletion for `CRITICAL_GUARD` assets, blocks if any of 7 blockers > 0 or lineage incomplete recording `'BLOCKED'` immutable `opc.asset_retirement_record` + durable `DENY` audit; when ready, disables capability head / retires target atomically and records `'RETIRED'`; supports `restorePriorVersionOnFailure` recording `'RESTORED_PRIOR'` ONLY via a non-revoked valid replacement without resurrecting revoked tombstones!).
  - `listTechDebtItems`, `listAssetRetirements` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing `tests/integration/m5-asset-lifecycle.test.ts`** (cover `CXG-02`: reverse closure overflow fails closed, `CRITICAL_GUARD` blocks naive retirement, each blocker category blocks retirement, clean retirement after drain/migrate succeeds, and rollback rejects revoked tombstone resurrection!)
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/operations/src/asset-lifecycle.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m5-asset-lifecycle.test.ts && pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(operations): implement asset inventory, tech debt register, and 7-blocker controlled asset retirement`)

---

### Task 5: Provider Disconnection, Degradation & Quota Exhaustion Continuity Drills (`packages/operations/src/continuity-drills.ts`)

**Files:**
- Create: `packages/operations/src/continuity-drills.ts`
- Modify: `packages/operations/src/index.ts`
- Create: `tests/integration/m5-continuity-drills.test.ts`

**Interfaces:**
- Produces:
  - `registerContinuityPlan` (`PublishCapability`, CAS update/create on `(company_id, provider_key)`, verifies `primaryAccountId` belongs to `company_id`).
  - `transitionDegradationTier` (`PublishCapability` with `ReconcileFact` fallback when stopped — enforces 5-tier ladder, logs immutable `opc.degradation_state_log`, and automatically forces `SAFE_STOP` on `LEDGER_OR_AUTHZ_FAILURE`).
  - `executeProviderContinuityDrill` (`PublishCapability` with `ReconcileFact` fallback when stopped — executes & verifies `PROVIDER_DISCONNECT`, `RATE_LIMIT_429` [blocks silent cross-account hopping `FORBIDDEN` + durable `DENY` audit!], `QUOTA_EXHAUSTION` [verifies `evaluateFairAgingAdmission` protecting `emergencyReserve` + aging anti-starvation without violating `max_agents`/`max_requests`!], `MCP_DISCONNECT` [verifies new generation + re-auth + schema rediscovery + zero duplicate irreversible sends!], `WORKER_DRAIN` [drains in-flight work cleanly without new claims!], enforces `REBUILD` vs strict `NATIVE_RESUME`, verifies `UNKNOWN` action retention & checkpoint counter monotonicity, reconciles billing in exact `BigInt`, records immutable `opc.continuity_drill_record` and updates `plan.last_tested_at`!).
  - `listContinuityPlans`, `listContinuityDrills`, `getCurrentDegradationState` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing `tests/integration/m5-continuity-drills.test.ts`** (cover `CTY-01`, `CTY-02`, `ENGX-03`, `DIST-03`: 429 silent account-hopping blocked, `UNKNOWN` retry blocked, `NATIVE_RESUME` rejected across different deployment/account while `REBUILD` succeeds, MCP disconnect requires new generation & re-auth, quota exhaustion protects emergency reserve & prevents starvation, ledger failure forces `SAFE_STOP`!)
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/operations/src/continuity-drills.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m5-continuity-drills.test.ts && pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(operations): implement 5-tier degradation, fair aging, and provider/MCP/quota continuity drills`)

---

### Task 6: Control Plane M5 API, CLI, Founder Console v1.1 Tab & Phase 5 E2E Acceptance Suite (`LG-05`)

**Files:**
- Create: `apps/server/src/maturity-routes.ts`
- Modify: `apps/server/src/routes.ts` (wire `registerMaturityRoutes`)
- Modify: `apps/cli/src/cli.ts` (`opc maturity {windows,snapshots,retrospectives}`, `opc debt {list,inventory,retire}`, `opc continuity {plans,drills,degradation}`)
- Modify: `apps/console/src/{api.ts, App.tsx}` & Create: `apps/console/src/components/MaturityContinuityTab.tsx`
- Create: `tests/integration/m5-server-and-cli.test.ts`
- Create: `tests/e2e/phase-5-acceptance.test.ts`

**Interfaces:**
- Zero duplicated SQL in `maturity-routes.ts`; every route Bearer-authenticated, `.strict()` Zod, `positiveIntQuerySchema`, `resolveIdempotencyKey` on mutating routes, `serializeJsonSafe`.
- `tests/e2e/phase-5-acceptance.test.ts` exercises all 3 live E2E pillars of `LG-05` (`LIFE-05-01..04`, `CXG-02`, `CTY-01`, `CTY-02`, `ENGX-03`, `DIST-03`) against real PG16 + TCP Fastify + `opc` CLI!

- [ ] **Step 1: Write failing `tests/integration/m5-server-and-cli.test.ts` and `tests/e2e/phase-5-acceptance.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `maturity-routes.ts`, CLI commands, `MaturityContinuityTab.tsx`, and wire `routes.ts` & `App.tsx`**
- [ ] **Step 4: Run `pnpm typecheck && pnpm --filter @opc/console build && pnpm vitest run tests/integration/m5-server-and-cli.test.ts tests/e2e/phase-5-acceptance.test.ts` → GREEN**
- [ ] **Step 5: Commit** (`feat(m5): add M5 maturity/debt/continuity API, CLI, Console tab, and LG-05 E2E acceptance suite`)
