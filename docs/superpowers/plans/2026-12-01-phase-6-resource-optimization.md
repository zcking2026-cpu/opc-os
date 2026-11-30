# OPC OS Phase 6 (M6 Advanced Intelligent Resource Optimization v1.2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver **OPC OS Phase 6 / M6 (`LP06`, `LG-06`, `LIFE-06-01..04`, `SCH-009`, `WGT-012`, `INT-014`, `REV-016`, `ADV-09`)** — extending the single-company OPC OS v1.1 operating system with:
1. **Feedback-driven routing weight auto-calibration** (`LIFE-06-01`, `WGT-012`, `INT-014`): 6-dimension isolation (capability/trust/authority/priority/affinity/ModelProfile — weights NEVER grant permissions or budgets), `MANUAL | HYBRID | AUTO` modes with separate `exploration_cap_micro_usd`, exact integer/rational confidence lower bounds, closed sample conservation (`UNKNOWN` in denominator), cold-start refusal, bounded step delta, cooldown, hysteresis anti-flap, version-drift detection, quality non-inferiority floor, and immediate freeze/rollback to static baseline.
2. **Joint cognitive strategy optimization & sandboxed speculative execution** (`LIFE-06-02`, `A36`, `SCH-009`): Stage-1 hard filtering (`NO_FEASIBLE_PROFILE` instead of silent quality drop, `T0` deterministic programs NEVER overridden) + Stage-2 Pareto expected-full-cost minimization, A/B/C holdout experiment promotion gate (`opc.experiment`), and strictly sandboxed zero-side-effect speculative execution billing ALL branches while committing at most one verified winner.
3. **Heterogeneous compute & local GPU/accelerator scheduling** (`LIFE-06-04`, `R-08`, `ENGX-03`, `GSE-02`): `ComputePool` (`capacity` vs trusted `observed_capacity`), trusted worker registration (`service_principal` + `boot_nonce` + `deployment_version` + `active_session_ref`), atomic all-or-nothing VRAM/slot reservation under `company_guard`, thermal/stale/drop admission freeze preserving existing holds, `UNKNOWN` disconnect retention (zero blind release or double dispatch), data-residency-safe local-GPU -> remote-gateway fallback, and exact `BigInt` hardware amortization + energy accounting.
4. **Optional Phase D vertical model distillation research pipeline** (`LIFE-06-03`, `R-02`, `ADV-09`): rights/PII/provider-ToS validated `TrainingDataset` (physically barring `HOLDOUT` split at DB level) with immutable `TRAINS_ON` edges in `opc.asset_lineage_edge`, 4096-bounded upstream source revocation cascading `TAINTED_REVOKED` datasets + mandatory `QUARANTINED` checkpoints (anti-"fake unlearning"), independent `VerifyStep` holdout non-inferiority & full-cost baseline comparison, and human-only `PublishCapability` registration as a `Model` capability.
5. **Control Plane v1.2 & `LG-06` E2E proof**: Bearer `.strict()` REST routes (`/api/optimize/*`, `/api/compute/*`, `/api/distill/*`), `opc optimize / compute / distill` CLI, Founder Console v1.2 (`ResourceOptimizationTab.tsx`), and full live PG16 + Fastify + CLI E2E acceptance suite.

**Architecture:** Extends `@opc/shared`, `@opc/domain` (`resource-optimization.ts`), and `@opc/evolution` (`routing-calibration.ts`, `heterogeneous-compute.ts`, `distillation-research.ts`) backed by `migrations/0006_m6_resource_optimization.sql`, keeping the package DAG strictly acyclic (`@opc/domain` zero IO/`node:*`; `@opc/runtime` zero `pg`/`@opc/kernel`; `@opc/evolution` depends ONLY on `@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, `pg`), zero RLS (reserved for Phase 8 / M8), and the 18 frozen `CoreCommandName` catalog (`packages/domain/src/commands.ts`) 100% untouched.

**Tech Stack:** Node.js 24.x, pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Fastify 5.x, React 19 + Vite 6 (Founder Console v1.2).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md) & `OPC-OS-v4.0.0-draft/planning/lifecycle/M6.md` (`LP06` / `LG-06`)

## Global Constraints

- Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, zero `any`); `pnpm typecheck` & `pnpm --filter @opc/console build` must pass with 0 errors.
- Exact `BigInt` micro-USD / integer basis-points (`bps`) / rational arithmetic everywhere; zero binary floating-point math for financial, Wilson/confidence lower bound, Pareto cost, or amortization calculations.
- Every new table carries `company_id uuid NOT NULL REFERENCES opc.company(id)` + composite tenant-scoped FKs and **zero RLS** (RLS reserved for Phase 8 / M8).
- Frozen 18 `CoreCommandName` catalog (`packages/domain/src/commands.ts`) MUST NOT be modified:
  - `RouteOrgRequest`: `registerComputeNode`, `recordComputeHeartbeat`, `acquireComputeLease`, `releaseComputeLease`, `markComputeLeaseUnknown`, `recordSpeculativeExecutionRun`, `createDistillationJob`.
  - `VerifyStep` (`not_producer` SoD): `evaluateDistillationCheckpoint` (independent evaluator != job owner!).
  - `PublishCapability` (`human | service` ONLY): `registerWeightPolicy`, `runRoutingWeightCalibration`, `freezeOrRollbackWeightPolicy`, `registerCognitiveStrategy`, `promoteCognitiveStrategy`, `registerComputePool`, `updateComputePoolObservation`, `registerTrainingDataset`, `revokeTrainingSourceAndQuarantine`, `approveAndRegisterDistilledModel`.
  - `QueryAuthorizedView` (read-only, zero `idempotencyKey`): `listWeightPolicies`, `listCalibrationSnapshots`, `listCognitiveStrategies`, `selectOptimalCognitiveStrategy`, `listSpeculativeRuns`, `listComputePools`, `listComputeNodes`, `listComputeLeases`, `listTrainingDatasets`, `listDistillationJobs`, `listDistillationCheckpoints`.
- 100% offline `pnpm test` with 0 warnings and 0 orphan `opc.managed=true` Docker containers.

## Review Focus

1. **Anti-privilege-escalation & exact calibration math (`LIFE-06-01`, `WGT-012`, `INV-002`, `INV-011`)**: Weight calibration NEVER modifies grants, quotas, budgets, kernel, or rubrics; cold-start/sub-threshold/drift/non-inferiority failures freeze & rollback to static baseline; `UNKNOWN` stays in denominator — pinned in **Tasks 1, 2 & 3**.
2. **Hard-filter Pareto optimality & zero-side-effect speculative execution (`LIFE-06-02`, `SCH-009`, `A36`)**: `T0` deterministic programs NEVER overridden; zero feasible profiles returns `NO_FEASIBLE_PROFILE` (never silently degrades quality/residency); speculative execution bills ALL branches and commits at most one verified winner — pinned in **Tasks 1, 2 & 3**.
3. **Atomic GPU/VRAM scheduling, disconnect `UNKNOWN` retention & residency-safe fallback (`LIFE-06-04`, `ENGX-03`, `GSE-02`)**: Trusted `observed_capacity` vs approved `capacity`, stale/thermal freeze preserves `reserved`, disconnect retains `UNKNOWN` without blind release/double dispatch, private/local-only data NEVER falls back to remote cloud, exact `BigInt` hardware+energy amortization — pinned in **Tasks 1, 2 & 4**.
4. **Distillation rights/ToS/holdout isolation & anti-"fake unlearning" revocation (`LIFE-06-03`, `ADV-09`)**: DB CHECK excludes `HOLDOUT` split; `TRAINS_ON` reverse closure (`4096` cap, fail closed on overflow) immediately taints datasets AND quarantines checkpoints; human-only `PublishCapability` registration after independent `VerifyStep` holdout non-inferiority — pinned in **Tasks 1, 2 & 5**.
5. **Control Plane v1.2 `.strict()` parity & full `LG-06` E2E proof**: Zero raw SQL in `optimization-routes.ts`, `.strict()` Zod, CLI + Console v1.2, and live PG16/Fastify/CLI E2E — pinned in **Task 6**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0006_m6_resource_optimization.sql                       # 10 M6 tables + immutable triggers + SoD & split CHECKs (zero RLS)
├── packages/
│   ├── shared/src/ids.ts                                       # + 10 M6 Branded UUIDs
│   ├── domain/
│   │   ├── src/
│   │   │   ├── index.ts                                        # + exports resource-optimization
│   │   │   └── resource-optimization.ts                        # Exact BigInt calibration, Pareto strategy + speculative commit, compute placement/fallback/amortization, distillation rights/revocation
│   │   └── test/
│   │       └── resource-optimization.test.ts
│   └── evolution/src/
│       ├── index.ts                                            # + exports routing-calibration, heterogeneous-compute, distillation-research
│       ├── routing-calibration.ts                              # WeightPolicy, CalibrationSnapshot, CognitiveStrategy, Pareto selector, A/B/C promotion, SpeculativeExecutionRun
│       ├── heterogeneous-compute.ts                            # ComputePool, ComputeNodeRegistration, atomic ComputeLease, fallback, amortization
│       └── distillation-research.ts                            # TrainingDataset + TRAINS_ON lineage, DistillationJob, DistillationCheckpoint, revocation cascade, Model registration
├── apps/
│   ├── server/src/{optimization-routes.ts, routes.ts}          # M6 Bearer+.strict() REST routes (/api/optimize/*, /api/compute/*, /api/distill/*)
│   ├── cli/src/cli.ts                                          # + opc optimize / compute / distill subcommands
│   └── console/src/{index.html, api.ts, App.tsx, components/ResourceOptimizationTab.tsx}
└── tests/
    ├── integration/
    │   ├── m6-schema.test.ts
    │   ├── m6-routing-calibration.test.ts
    │   ├── m6-heterogeneous-compute.test.ts
    │   ├── m6-distillation-research.test.ts
    │   └── m6-server-and-cli.test.ts
    └── e2e/
        └── phase-6-acceptance.test.ts                          # Full M6 LG-06 Exit Proof
```

---

### Task 1: M6 Branded IDs & Pure Domain Optimization Algorithms (`@opc/shared` + `@opc/domain`)

**Files:**
- Modify: `packages/shared/src/ids.ts`
- Create: `packages/domain/src/resource-optimization.ts`
- Modify: `packages/domain/src/index.ts`
- Create: `packages/domain/test/resource-optimization.test.ts`

**Interfaces:**
- `@opc/shared`: `WeightPolicyId`, `CalibrationSnapshotId`, `CognitiveStrategyId`, `SpeculativeRunId`, `ComputePoolId`, `ComputeNodeId`, `ComputeLeaseId`, `TrainingDatasetId`, `DistillationJobId`, `DistillationCheckpointId`.
- `@opc/domain/resource-optimization`:
  - Frozen enums & transition guards: `WEIGHT_POLICY_MODES` (`MANUAL | HYBRID | AUTO`), `CALIBRATION_ACTIONS` (`HOLD | ADJUST | FREEZE_ROLLBACK`), `COGNITIVE_TIERS` (`T0 | T1 | T2 | T3 | T4 | T5`), `COGNITIVE_STRATEGY_STATUSES` (`DRAFT | CANDIDATE | ACTIVE | FROZEN | RETIRED`) + `assertCognitiveStrategyTransition`, `COMPUTE_PLACEMENTS` (`LOCAL_GPU | LOCAL_CPU | REMOTE_GATEWAY | EDGE`), `COMPUTE_POOL_STATUSES` (`ONLINE | DRAINING | DEGRADED | ISOLATED | OFFLINE`), `COMPUTE_LEASE_STATES` (`ACTIVE | RELEASED | UNKNOWN_DISCONNECTED | FENCED`), `TRAINING_DATASET_SPLITS` (`TRAIN | VALIDATION`), `TRAINING_DATASET_STATUSES` (`DRAFT | VERIFIED | TAINTED_REVOKED | EXPIRED`), `DISTILLATION_JOB_STATUSES` (`PENDING | RUNNING | COMPLETED | STOPPED_BUDGET | STOPPED_NO_GAIN | TAINTED_ABORTED`), `DISTILLATION_CHECKPOINT_STATUSES` (`EVALUATING | APPROVED_CANDIDATE | REGISTERED_MODEL | QUARANTINED | RETIRED`).
  - `computeConservativeLowerBoundBps(observedPasses, sampleSize, unknownCount)`: exact `BigInt` Wilson 95% lower bound (`z = 1.96` represented via exact integer square-root `isqrtBigInt` at fixed scale `10^12`!), enforcing `unknownCount <= sampleSize && observedPasses <= sampleSize - unknownCount`, returning `0` on `sampleSize === 0` and ALWAYS satisfying `lowerBoundBps * sampleSize <= observedPasses * 10000`.
  - `evaluateRoutingWeightCalibration(input)`: checks `mode === 'MANUAL'` (`HOLD`), `policyFrozen` (`HOLD`), `versionDriftDetected` (`FREEZE_ROLLBACK` to static baseline), `sampleSize < minSampleSize` (`HOLD`, cold-start refusal), `qualityLowerBoundBps < qualityFloorBps` (`FREEZE_ROLLBACK`), `elapsedSinceLastCalibrationSec < cooldownSeconds` (`HOLD`), `netGainBps < hysteresisMinGainBps` (`HOLD`), bounds step delta to `[-maxStepDeltaBps, +maxStepDeltaBps]` and clamps within `[minWeightBps, maxWeightBps]`.
  - `evaluateJointCognitiveStrategy(input)`: Stage-1 hard filter (ACL, data residency/export, modality/structured/tool/reasoning compatibility, pinned version valid, `qualityLowerBoundBps >= qualityFloorBps`, tail latency `<= deadlineMs`, budget available, `T0` deterministic non-override when `deterministicCapable` & `t0Profile` feasible) -> `NO_FEASIBLE_PROFILE` with per-candidate rejection reasons if empty; Stage-2 Pareto expected full cost (`BigInt`) + deterministic sort (`cost ASC -> fitScoreBps DESC -> qualityMarginBps DESC -> profileId ASC`).
  - `evaluateSpeculativeSandboxCommit(input)`: enforces `sandboxIsolated === true && externalSideEffectsBlocked === true`, verifies `branches.length >= 2`, sums ALL branch costs in exact `BigInt` (`totalBranchesCostMicroUsd <= rootBudgetCapMicroUsd`), permits at most ONE verified winner (`verifiedPassed === true`), rejects losers from publishing.
  - `evaluateComputePlacementAndFallback(input)`: enforces trusted non-stale `observedCapacity`, `observedTempCelsius <= maxTempCelsius`, `effectiveCap = min(capacity, observedCapacity)`, freeze on `observed < reserved` or stale/unknown observation without truncating `reserved`, `emergencyReserveSlots` protection for non-emergency tasks, all-or-nothing VRAM + slot admission, and strict local->remote fallback checks (`contextRebuilt && tokenizerRecalculated && qualityFloorVerified && remoteResidencyAllowed` — blocks private/local-only data exfiltration!).
  - `computeAmortizedComputeCostMicroUsd(input)`: exact `BigInt` hardware amortization + energy cost for duration ms + deterministic largest-remainder allocation across consumers (`consumerId ASC` tie-break, exact conservation `sum(allocations) + suspense === total`).
  - `evaluateDistillationDatasetEligibility(input)` & `evaluateDistillationCheckpointPromotion(input)`: blocks `HOLDOUT` split, missing rights/PII/provider-ToS permission, budget overflow, non-holdout/inferior quality, negative net economic gain vs deterministic/Skill/lightweight baseline, and tainted/revoked upstream lineage (anti-"fake unlearning").

- [ ] **Step 1: Write failing unit tests in `packages/domain/test/resource-optimization.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement M6 IDs & `packages/domain/src/resource-optimization.ts` + export**
- [ ] **Step 4: Run `pnpm vitest run packages/domain/test/resource-optimization.test.ts packages/shared packages/domain; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(domain): add M6 branded IDs and pure routing calibration, Pareto strategy, compute placement, and distillation evaluators`)

---

### Task 2: M6 PostgreSQL 16 Schema (`migrations/0006_m6_resource_optimization.sql`) & Constraint Verification

**Files:**
- Create: `migrations/0006_m6_resource_optimization.sql`
- Create: `tests/integration/m6-schema.test.ts`

**Interfaces:**
- Produces 10 idempotent PG16 tables (zero RLS, `company_id uuid NOT NULL REFERENCES opc.company(id)` + composite tenant FKs, exact `bigint` micro-USD, immutable `opc.protect_immutable_fact()` triggers, DB-level sample conservation, split exclusion `split IN ('TRAIN','VALIDATION')`, and SoD CHECKs):
  1. `opc.routing_weight_policy`
  2. `opc.calibration_snapshot` (immutable)
  3. `opc.cognitive_strategy_profile`
  4. `opc.speculative_execution_run` (immutable)
  5. `opc.compute_pool`
  6. `opc.compute_node_registration`
  7. `opc.compute_lease`
  8. `opc.training_dataset`
  9. `opc.distillation_job`
  10. `opc.distillation_checkpoint`

- [ ] **Step 1: Write failing `tests/integration/m6-schema.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `migrations/0006_m6_resource_optimization.sql`**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m6-schema.test.ts tests/integration/m5-schema.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(db): add M6 PostgreSQL 16 schema for routing calibration, cognitive strategies, heterogeneous compute, and distillation research`)

---

### Task 3: Feedback-Driven Routing Calibration & Joint Cognitive Strategy Optimization (`packages/evolution/src/routing-calibration.ts`)

**Files:**
- Create: `packages/evolution/src/routing-calibration.ts`
- Modify: `packages/evolution/src/index.ts`
- Create: `tests/integration/m6-routing-calibration.test.ts`

**Interfaces:**
- `registerWeightPolicy`, `runRoutingWeightCalibration`, `freezeOrRollbackWeightPolicy` (`PublishCapability`, `human | service` ONLY — zero mutation to grants/quotas/budgets/rubrics!), `listWeightPolicies`, `listCalibrationSnapshots` (`QueryAuthorizedView`).
- `registerCognitiveStrategy`, `promoteCognitiveStrategy` (`PublishCapability`, requiring passing A/B/C holdout `opc.experiment` + `opc.experiment_outcome` non-inferiority when promoting to `ACTIVE`!), `selectOptimalCognitiveStrategy` (`QueryAuthorizedView`, Stage-1 hard filter + Stage-2 Pareto full cost, `T0` deterministic protection, `NO_FEASIBLE_PROFILE`), `listCognitiveStrategies` (`QueryAuthorizedView`).
- `recordSpeculativeExecutionRun` (`RouteOrgRequest`, enforces `sandboxIsolated && externalSideEffectsBlocked`, bills ALL branch costs in `BigInt`, commits at most one verified winner), `listSpeculativeRuns` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing `tests/integration/m6-routing-calibration.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/evolution/src/routing-calibration.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m6-routing-calibration.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(evolution): implement M6 routing weight calibration, Pareto cognitive strategy optimization, and speculative sandbox runs`)

---

### Task 4: Heterogeneous Compute, Local GPU/Accelerator Scheduler & Amortization (`packages/evolution/src/heterogeneous-compute.ts`)

**Files:**
- Create: `packages/evolution/src/heterogeneous-compute.ts`
- Modify: `packages/evolution/src/index.ts`
- Create: `tests/integration/m6-heterogeneous-compute.test.ts`

**Interfaces:**
- `registerComputePool`, `updateComputePoolObservation` (`PublishCapability`, `human | service` ONLY — trusted host telemetry, never agent self-report! Enforces `observed < reserved` freeze without truncating `reserved`, prevents lowering `capacity` below `reserved`).
- `registerComputeNode`, `recordComputeHeartbeat` (`RouteOrgRequest`, requires active `service` principal + `boot_nonce` + `deployment_version` + `active_session_ref`, rejects mismatched `boot_nonce` / fenced nodes).
- `acquireComputeLease`, `releaseComputeLease`, `markComputeLeaseUnknown` (`RouteOrgRequest` under `company_guard`: atomic all-or-nothing VRAM/slot admission respecting `min(capacity, observed)`, thermal & freshness gates, `emergencyReserveSlots`, data-residency-safe local->remote fallback, `UNKNOWN_DISCONNECTED` retention without blind release/double-dispatch, immutable `release_evidence_ref` release, and exact `BigInt` amortized hardware + energy billing!).
- `listComputePools`, `listComputeNodes`, `listComputeLeases` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing `tests/integration/m6-heterogeneous-compute.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/evolution/src/heterogeneous-compute.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m6-heterogeneous-compute.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(evolution): implement M6 heterogeneous compute pool, GPU/VRAM atomic leases, residency-safe fallback, and BigInt amortization`)

---

### Task 5: Optional Vertical Model Distillation Research & Anti-Fake-Unlearning Revocation (`packages/evolution/src/distillation-research.ts`)

**Files:**
- Create: `packages/evolution/src/distillation-research.ts`
- Modify: `packages/evolution/src/index.ts`
- Create: `tests/integration/m6-distillation-research.test.ts`

**Interfaces:**
- `registerTrainingDataset` (`PublishCapability`, `human | service` ONLY — blocks `HOLDOUT` split, verifies rights/PII/provider-ToS permission, verifies NO upstream source is already revoked in `opc.memory_revocation`/`opc.capability_head`, and writes immutable `TRAINS_ON` edges into `opc.asset_lineage_edge`!).
- `createDistillationJob` (`RouteOrgRequest`, verifies verified non-tainted non-expired dataset, enforces `evaluatorPrincipalId !== ownerPrincipalId` SoD and separate research budget cap; transitions job cleanly or halts `STOPPED_BUDGET` / `STOPPED_NO_GAIN`).
- `evaluateDistillationCheckpoint` (`VerifyStep` with `resolveAuthContext` supplying `producerPrincipalId = job.owner_principal_id` kernel `not_producer` SoD! Verifies independent `opc.evaluation_record` on frozen holdout, checks dataset/lineage not revoked, records `holdout_non_inferior` & exact `BigInt` `net_economic_gain_micro_usd`).
- `revokeTrainingSourceAndQuarantine` (`PublishCapability`, `human | service` ONLY — anti-"fake unlearning": traverses 4096-bounded reverse `opc.asset_lineage_edge` (`TRAINS_ON`, `DERIVED_FROM`, `USES`), marks ALL impacted `opc.training_dataset` as `'TAINTED_REVOKED'`, aborts in-flight jobs `'TAINTED_ABORTED'`, forces ALL downstream `opc.distillation_checkpoint` to `'QUARANTINED'`, and immediately quarantines any already-registered `Model` `opc.capability_head`/`opc.capability_version`! Overflow fails closed!).
- `approveAndRegisterDistilledModel` (`PublishCapability`, `human | service` ONLY — requires `tx.actor.kind === 'human'`, passing non-inferior `APPROVED_CANDIDATE` checkpoint, zero tainted dataset/lineage, non-negative economic gain, and registers an actual `kind = 'Model'` capability in `opc.capability_identity`/`capability_version`/`capability_release`/`capability_head`!).
- `listTrainingDatasets`, `listDistillationJobs`, `listDistillationCheckpoints` (`QueryAuthorizedView`).

- [ ] **Step 1: Write failing `tests/integration/m6-distillation-research.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/evolution/src/distillation-research.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m6-distillation-research.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(evolution): implement M6 distillation research pipeline, TRAINS_ON lineage, anti-fake-unlearning quarantine, and human-approved Model registration`)

---

### Task 6: Control Plane M6 API, CLI, Founder Console v1.2 Tab & Phase 6 E2E Acceptance Suite (`LG-06`)

**Files:**
- Create: `apps/server/src/optimization-routes.ts`
- Modify: `apps/server/src/routes.ts` (wire `registerOptimizationRoutes`)
- Modify: `apps/cli/src/cli.ts` (`opc optimize`, `opc compute`, `opc distill`)
- Modify: `apps/console/index.html`, `apps/console/src/api.ts`, `apps/console/src/App.tsx`
- Create: `apps/console/src/components/ResourceOptimizationTab.tsx`
- Create: `tests/integration/m6-server-and-cli.test.ts`
- Create: `tests/e2e/phase-6-acceptance.test.ts`

**Interfaces:**
- Zero raw SQL in `optimization-routes.ts`; Bearer auth, `.strict()` Zod, `positiveIntQuerySchema(500)`, signed-int64 `MicroUsd`, `resolveIdempotencyKey`, `serializeJsonSafe`.
- Founder Console bumped to **v1.2** with 12th tab `Resource Optimization` (Routing Calibration & Pareto Strategies, Heterogeneous Compute Pools & GPU Leases, Vertical Distillation Research & Revocation).
- `tests/e2e/phase-6-acceptance.test.ts` proves ALL 4 `LG-06` pillars (`LIFE-06-01..04`, `SCH-009`, `ADV-09`, `ENGX-03`, `GSE-02`, `GSE-04`) live against PG16 + Fastify TCP + `opc` CLI!

- [ ] **Step 1: Write failing `tests/integration/m6-server-and-cli.test.ts` and `tests/e2e/phase-6-acceptance.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `optimization-routes.ts`, CLI commands, `ResourceOptimizationTab.tsx`, and wire `routes.ts` & `App.tsx`**
- [ ] **Step 4: Run `pnpm typecheck; pnpm --filter @opc/console build; pnpm vitest run tests/integration/m6-server-and-cli.test.ts tests/e2e/phase-6-acceptance.test.ts` → GREEN**
- [ ] **Step 5: Commit** (`feat(m6): add M6 optimization/compute/distill API, CLI, Console v1.2 tab, and LG-06 E2E acceptance suite`)
