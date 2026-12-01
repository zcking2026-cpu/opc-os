# OPC OS Phase 7 (M7 Controlled System Self-R&D & Canary Auto-Rollback v1.3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver **OPC OS Phase 7 / M7 (`LP07`, `LG-07`, `LIFE-07-01..04`, `ENG-014`, `RCX-02`, `RCX-04`, `ADV-11`, `CXG-02`, `XI-15`, `R-05`)** — completing Tier 2 (Single-Company Self-Evolution Deepening) with:
1. **Self-Diagnosis & Evidence-Backed `SystemChangeProposal` (`LIFE-07-01`)**: Read-only scan of live M5 SLO snapshots/burn, M3 execution friction/failures, M4 replay divergences, and complexity/cost anomalies -> immutable `SelfDiagnosisFinding` -> evidence-, budget-, rollback-, mutex-, and 4096-bounded lineage-backed `SystemChangeProposal` (checking reusable existing capabilities first; rejecting unverified/out-of-bounds proposals).
2. **Isolated Staging/CI Sandbox, `client_request_key` / `UNKNOWN` & `BuildAttestation` (`LIFE-07-02`, `ENG-014`, `RCX-02`)**: Real isolated Docker `networkMode: 'none'` staging sandbox with zero production credentials, persisted `client_request_key` before dispatch (`UNKNOWN` lost-receipt blocks blind retry!), deterministic unified diff + regression test build, and clean-sandbox independent CI verification (`VerifyStep`, `not_producer` SoD) producing immutable `BuildAttestation` with closed sample conservation (`UNKNOWN` in denominator).
3. **Hard Evolution Firewall, AST/Import Blast-Radius & Coupled-Subsystem Mutex (`EVO-005`, `INV-011`, `RCX-04`, `ADV-11`)**: Zero trust in agent self-reports; strict unified diff parser + AST/import blast-radius scanner hard-blocking ANY touch or import of `@opc/kernel`, `@opc/shared`, authz/commands, budget/quota, verifier rubrics, holdouts, stop/recovery, `migrations/`, or Evolution Firewall/sandbox code (`FORBIDDEN` + durable `DENY` audit), plus coupled-subsystem joint-change mutex enforcement (`ADV-11`).
4. **3-Domain SoD Human Approval, `baselineHash` Drift Invalidation & Canary SLO Auto-Rollback (`LIFE-07-02..04`, `LG-07`, `XI-15`, `R-05`)**: Strict 3-domain SoD (proposer/implementer != independent CI verifier != human release approver; agents physically barred from approving), cryptographic `(proposalId, baselineHash, candidateHash, scopeRef)` + `expiresAt` binding (`CONFLICT_CAS` on drift), exact `BigInt` full-cost comparison vs human/frozen baseline (`R-05`), canary error-budget/SLO/security/cost auto-rollback + old-worker fencing + non-resurrection (`QUARANTINED` / `AUTO_ROLLED_BACK`), `HALT_INCOMPATIBLE_MIGRATION` on incompatible data rollback (`ADV-11`), and `XI-15` non-erasure of historical facts/costs/irreversible external effects.
5. **Control Plane v1.3 & Real-Docker `LG-07` E2E Proof**: Bearer `.strict()` REST routes (`/api/self-rd/*`, zero raw SQL), `opc self-rd` CLI, Founder Console v1.3 (`SelfRdTab.tsx` 13th tab), and live PG16 + real Docker `networkMode: 'none'` + Fastify + CLI E2E acceptance suite.

**Architecture:** Extends `@opc/shared`, `@opc/domain` (`system-self-rd.ts`), and `@opc/evolution` (`self-diagnosis.ts`, `staging-ci-pipeline.ts`, `canary-rollback.ts`) backed by `migrations/0007_m7_controlled_self_rd.sql`, keeping the package DAG strictly acyclic (`@opc/domain` zero IO/`node:*`; `@opc/runtime` zero `pg`/`@opc/kernel`; `@opc/evolution` depends ONLY on `@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, `pg`), zero RLS (reserved for Phase 8 / M8), and the 18 frozen `CoreCommandName` catalog (`packages/domain/src/commands.ts`) 100% untouched.

**Tech Stack:** Node.js 24.x, pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Docker (`networkMode: 'none'`), Fastify 5.x, React 19 + Vite 6 (Founder Console v1.3).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md) & `OPC-OS-v4.0.0-draft/planning/lifecycle/M7.md` (`LP07` / `LG-07`)

## Global Constraints

- Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, zero `any`); `pnpm typecheck` & `pnpm --filter @opc/console build` must pass with 0 errors.
- Exact `BigInt` micro-USD / integer bps math everywhere; zero binary floating-point financial/cost/conservation calculations.
- Every new table carries `company_id uuid NOT NULL REFERENCES opc.company(id)` + composite tenant-scoped FKs and **zero RLS** (RLS reserved for Phase 8 / M8).
- Frozen 18 `CoreCommandName` catalog (`packages/domain/src/commands.ts`) MUST NOT be modified:
  - `RouteOrgRequest`: `runSelfDiagnosisScan`, `createSystemChangeProposal`, `executeStagingPatchBuild`, `recordCanaryTelemetryAndGuard`.
  - `VerifyStep` (`not_producer` SoD): `verifyStagingBuildAttestation` (independent CI verifier != proposer & != implementer!).
  - `PublishCapability` (`human | service` ONLY; `issueSystemReleaseDecision` additionally enforces `tx.actor.kind === 'human'`!): `issueSystemReleaseDecision`, `executeManualSystemRollback`.
  - `QueryAuthorizedView` (read-only, zero `idempotencyKey`): `listDiagnosisFindings`, `listSystemChangeProposals`, `listBuildAttestations`, `listReleaseDecisions`, `listCanaryRollouts`, `listRollbackLogs`.
- 100% offline `pnpm test` with 0 warnings and 0 orphan `opc.managed=true` Docker containers.

## Review Focus

1. **Hard Evolution Firewall, AST/Import Blast-Radius & Coupled-Subsystem Mutex (`EVO-005`, `INV-011`, `RCX-04`, `ADV-11`)**: Agent self-reports ignored; unified diff + AST/import scanner blocks protected paths/imports (`@opc/kernel`, `@opc/shared`, authz, budget, quota, rubrics, holdouts, stop/recovery, migrations, firewall/sandbox, `process.env`/`child_process`/`eval`/direct `pg`); coupled subsystems require mutex or combined regression — pinned in **Tasks 1, 2 & 4**.
2. **Evidence-backed self-diagnosis, `client_request_key` & `UNKNOWN` non-retry (`LIFE-07-01`, `LIFE-07-02`, `RCX-02`)**: Proposals require non-empty reproducible evidence, reusable-capability check, rollback plan, and 4096-bounded lineage closure; `client_request_key` persisted BEFORE staging dispatch; `UNKNOWN` lost-receipt blocks blind retry; real Docker `networkMode: 'none'` with zero prod creds — pinned in **Tasks 1, 2, 3 & 4**.
3. **3-Domain SoD, `baselineHash` drift, `R-05` full-cost & Canary Auto-Rollback (`LIFE-07-02..04`, `XI-15`, `LG-07`)**: Proposer/implementer != CI verifier != human approver; `baselineHash` drift (`CONFLICT_CAS`), expired approval, or revoked attestation blocks release; canary SLO/error-budget/security/quality/cost breach auto-rolls back, quarantines non-resurrectably, fences old workers, preserves historical facts (`XI-15`), and halts on incompatible data migration (`ADV-11`) — pinned in **Tasks 1, 2 & 5**.
4. **Control Plane v1.3 `.strict()` parity & real-Docker `LG-07` E2E proof**: Zero raw SQL in `self-rd-routes.ts`, `.strict()` Zod, CLI + Console v1.3, and live PG16 + Docker `networkMode: 'none'` + Fastify + CLI E2E — pinned in **Task 6**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0007_m7_controlled_self_rd.sql                          # 7 M7 tables + immutable/non-resurrection triggers + 3-domain SoD CHECKs (zero RLS)
├── packages/
│   ├── shared/src/ids.ts                                       # + 6 M7 Branded UUIDs
│   ├── domain/
│   │   ├── src/
│   │   │   ├── index.ts                                        # + exports system-self-rd
│   │   │   └── system-self-rd.ts                               # Self-diagnosis ranking, AST/import+diff Evolution Firewall, coupled-subsystem mutex, BuildAttestation/3-domain SoD/R-05 full-cost gate, Canary SLO auto-rollback & XI-15 guard
│   │   └── test/
│   │       └── system-self-rd.test.ts
│   └── evolution/src/
│       ├── index.ts                                            # + exports self-diagnosis, staging-ci-pipeline, canary-rollback
│       ├── self-diagnosis.ts                                   # Live PG16 bottleneck scan -> SelfDiagnosisFinding -> SystemChangeProposal
│       ├── staging-ci-pipeline.ts                              # Isolated Docker networkMode=none staging build, client_request_key/UNKNOWN guard, AST+diff Firewall, VerifyStep BuildAttestation
│       └── canary-rollback.ts                                  # Human 3-domain SoD ReleaseDecision, baselineHash drift, mutex rollout, Canary SLO auto-rollback, worker fencing & RollbackExecutionLog
├── apps/
│   ├── server/src/{self-rd-routes.ts, routes.ts}               # M7 Bearer+.strict() REST routes (/api/self-rd/*)
│   ├── cli/src/cli.ts                                          # + opc self-rd subcommands
│   └── console/src/{index.html, api.ts, App.tsx, components/SelfRdTab.tsx}
└── tests/
    ├── integration/
    │   ├── m7-schema.test.ts
    │   ├── m7-self-diagnosis.test.ts
    │   ├── m7-staging-ci-pipeline.test.ts
    │   ├── m7-canary-rollback.test.ts
    │   └── m7-server-and-cli.test.ts
    └── e2e/
        └── phase-7-acceptance.test.ts                          # Full M7 LG-07 Exit Proof (real Docker networkMode=none)
```

---

### Task 1: M7 Branded IDs & Pure Domain Self-R&D / AST Firewall / Canary Evaluators (`@opc/shared` + `@opc/domain`)

**Files:**
- Modify: `packages/shared/src/ids.ts`
- Create: `packages/domain/src/system-self-rd.ts`
- Modify: `packages/domain/src/index.ts`
- Create: `packages/domain/test/system-self-rd.test.ts`

**Interfaces:**
- `@opc/shared`: `DiagnosisFindingId`, `SystemChangeProposalId`, `BuildAttestationId`, `ReleaseDecisionId`, `CanaryRolloutId`, `RollbackLogId`.
- `@opc/domain/system-self-rd`:
  - Frozen enums & transitions: `DIAGNOSIS_SIGNAL_SOURCES` (`SLO_BURN | EXECUTION_FRICTION | REPLAY_DIVERGENCE | COMPLEXITY_COST`), `SYSTEM_PROPOSAL_STATUSES` (`DRAFT | REVIEW | EXPERIMENT | CANARY | ACTIVE | REJECTED | QUARANTINED | ROLLED_BACK`) + `assertSystemProposalTransition`, `RD_RUNTIME_STATES` (`NOT_STARTED | DISPATCHED | COMPLETED | UNKNOWN | CANCEL_REQUESTED | FAILED`), `RELEASE_DECISION_KINDS` (`REJECT | CANARY | PROMOTE | REVOKE`), `CANARY_ROLLOUT_STATUSES` (`CANARY_ACTIVE | EXPANDING | PROMOTED | AUTO_ROLLED_BACK | HALTED_MIGRATION | QUARANTINED`), `CANARY_GUARD_ACTIONS` (`CONTINUE | EXPAND | AUTO_ROLLBACK_QUARANTINE | HALT_INCOMPATIBLE_MIGRATION`), `COUPLED_SUBSYSTEM_PAIRS`.
  - `evaluateSelfDiagnosisSignals(input)`: scores and prioritizes verified read-only signals (`SLO_BURN`, `EXECUTION_FRICTION`, `REPLAY_DIVERGENCE`, `COMPLEXITY_COST`) using exact `BigInt` impact cost + severity rank, rejecting speculative/evidence-less signals (`evidenceRefs.length === 0`) and flagging reusable existing capabilities before proposing R&D.
  - `inspectSystemPatchFirewallAndAst(input)`: wraps hardened `analyzePatchEvolutionImpact` (`memory-evolution.ts`), ignores agent `selfReportedDomains`, parses ALL added/modified diff lines (`+...`) for forbidden imports/requires/dynamic imports/re-exports/dangerous APIs (`@opc/kernel`, `@opc/shared`, `migrations/`, authz/commands/budget/quota/rubric/holdout/stop/recovery/evolution-firewall/sandbox-runner, `process.env`, `child_process`, `eval(`, `new Function`, `fs.rm`, raw `pg` bypasses), checks 4096-bounded reverse lineage closure (`!lineageClosureComplete` -> fail closed!), and checks coupled-subsystem joint-change rule (`ADV-11`: touching coupled pairs without registered `mutexGroup` + non-overlapping rollouts OR `combinedRegressionPassed === true` -> `FORBIDDEN`!).
  - `evaluateBuildAttestationAndReleaseGate(input)`: validates 64-hex `baselineHash`/`candidateHash`, closed sample conservation (`unknownCount <= sampleSize && observedPasses <= sampleSize - unknownCount`), `baselineHash === currentBaselineHash` (`CONFLICT_CAS` on drift!), `nowMs < expiresAtMs`, non-revoked attestation (`verdict === 'PASS'`), strict 3-domain SoD (`proposer`, `implementer`, `verifier`, `approver` — `verifier` distinct from `proposer`/`implementer`, `approver` distinct from ALL three AND `approverKind === 'human'`), and exact `BigInt` full-cost comparison vs human/frozen baseline (`R-05`: `candidateTotalFullCostMicroUsd < baselineTotalFullCostMicroUsd` -> `netSavingsMicroUsd > 0n`, security/SLO failures CANNOT be offset by cost savings!).
  - `evaluateCanaryRolloutGuard(input)`: evaluates `errorBudgetRemainingBps < 0n || sloBreached || securityAlert || qualityRegression || cumulativeCostMicroUsd > costCapMicroUsd` -> `AUTO_ROLLBACK_QUARANTINE` (`allowExpand: false`, `fenceOldWorkers: true`, `nonResurrectable: true`, `preserveHistoricalFacts: true`), `incompatibleDataMigration` -> `HALT_INCOMPATIBLE_MIGRATION`, `requestedTrafficBps > trafficCapBps` or `overlappingMutexActive` -> blocks expansion, else `EXPAND` / `CONTINUE`!

- [ ] **Step 1: Write failing unit tests in `packages/domain/test/system-self-rd.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement M7 IDs & `packages/domain/src/system-self-rd.ts` + export**
- [ ] **Step 4: Run `pnpm vitest run packages/domain/test/system-self-rd.test.ts packages/shared packages/domain; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(domain): add M7 branded IDs and pure self-diagnosis, AST/diff firewall, release gate, and canary auto-rollback evaluators`)

---

### Task 2: M7 PostgreSQL 16 Schema (`migrations/0007_m7_controlled_self_rd.sql`) & Constraint Verification

**Files:**
- Create: `migrations/0007_m7_controlled_self_rd.sql`
- Create: `tests/integration/m7-schema.test.ts`

**Interfaces:**
- Produces 7 idempotent PG16 tables (zero RLS, `company_id uuid NOT NULL REFERENCES opc.company(id)` + composite tenant FKs, exact `bigint` micro-USD/epochs, immutable `opc.protect_immutable_fact()` triggers, DB-level 3-domain SoD, `network_mode = 'none'`, `prod_creds_present = false`, `historical_facts_preserved = true`, digest composite FKs, and non-resurrection guard triggers):
  1. `opc.self_diagnosis_finding` (immutable)
  2. `opc.system_change_proposal` (with `guard_system_change_proposal_mutation`)
  3. `opc.build_attestation` (immutable)
  4. `opc.system_release_decision` (immutable, 3-domain SoD CHECK + `(company_id, proposal_id, baseline_hash, scope_ref)` composite FK)
  5. `opc.canary_rollout_state` (with `guard_canary_rollout_state_mutation`)
  6. `opc.canary_telemetry_observation` (immutable)
  7. `opc.rollback_execution_log` (immutable)

- [ ] **Step 1: Write failing `tests/integration/m7-schema.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `migrations/0007_m7_controlled_self_rd.sql`**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m7-schema.test.ts tests/integration/m6-schema.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(db): add M7 PostgreSQL 16 schema for self-diagnosis, system change proposals, build attestations, release decisions, and canary rollbacks`)

---

### Task 3: Self-Diagnosis Scanner & Evidence-Backed `SystemChangeProposal` (`packages/evolution/src/self-diagnosis.ts`)

**Files:**
- Create: `packages/evolution/src/self-diagnosis.ts`
- Modify: `packages/evolution/src/index.ts`
- Create: `tests/integration/m7-self-diagnosis.test.ts`

**Interfaces:**
- `runSelfDiagnosisScan` (`RouteOrgRequest`): queries live PG16 M5 `slo_observation_snapshot`, M3 `execution_experience` / `run` failures, M4 `replay_session` divergences, and `usage_entry` / `tech_debt_item` cost anomalies; checks `opc.capability_identity`/`capability_head` for reusable existing capabilities; persists immutable `opc.self_diagnosis_finding` rows with RFC 8785 digests.
- `createSystemChangeProposal` (`RouteOrgRequest`): binds verified `findingId` + `evidenceRefs` + `baseRelease` + 64-hex `baselineHash` + `scopeRef` + `mutexGroup` + `coupledSubsystems` + `costCapMicroUsd` + `trafficCapBps` + `rollbackPlan`, runs 4096-bounded reverse `opc.asset_lineage_edge` impact closure (overflow fails closed!), rejects unverified/evidence-less or protected-domain proposals (`FORBIDDEN` + durable `DENY` audit), persists `opc.system_change_proposal`.
- `listDiagnosisFindings`, `listSystemChangeProposals` (`QueryAuthorizedView`, zero `idempotencyKey`).

- [ ] **Step 1: Write failing `tests/integration/m7-self-diagnosis.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/evolution/src/self-diagnosis.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m7-self-diagnosis.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(evolution): implement M7 live self-diagnosis scanner and evidence-backed SystemChangeProposal`)

---

### Task 4: Isolated Staging/CI Sandbox, Hard AST/Diff Firewall & `BuildAttestation` (`packages/evolution/src/staging-ci-pipeline.ts`)

**Files:**
- Create: `packages/evolution/src/staging-ci-pipeline.ts`
- Modify: `packages/evolution/src/index.ts`
- Create: `tests/integration/m7-staging-ci-pipeline.test.ts`

**Interfaces:**
- `executeStagingPatchBuild` (`RouteOrgRequest`): persists `rd_client_request_key` & `rd_runtime_state = 'DISPATCHED'` BEFORE invoking `SandboxedCodingRuntimeAdapter` / `SandboxRunnerPort` inside an isolated Docker `networkMode: 'none'` container (zero prod creds, `assertSafeCodingEnv`); on lost receipt / timeout transitions `rd_runtime_state = 'UNKNOWN'` and **BLOCKS blind retry** (`CONFLICT_CAS` / `UNKNOWN_EXTERNAL_EFFECT`); inspects the actual returned unified diff via `inspectSystemPatchFirewallAndAst` (ignoring agent self-report! Rejecting protected-domain paths/imports or un-mutexed coupled subsystems with `FORBIDDEN` + durable `DENY` audit + transitioning proposal to `'REJECTED'`); on clean build stores `candidate_hash` + `diff_digest` + `rd_runtime_state = 'COMPLETED'`!
- `verifyStagingBuildAttestation` (`VerifyStep` with `resolveAuthContext` supplying `producerPrincipalId = proposal.implementer_principal_id` kernel `not_producer` SoD, PLUS rejecting `proposer_principal_id` & `agent` actors!): runs clean-sandbox independent CI verification in Docker `networkMode: 'none'`, enforces closed sample conservation (`UNKNOWN` in denominator), persists immutable `opc.build_attestation` (`network_mode = 'none'`, `prod_creds_present = false`), and transitions proposal to `'EXPERIMENT'` (if `PASS`) or `'REJECTED'` (if `FAIL`).
- `listBuildAttestations` (`QueryAuthorizedView`, zero `idempotencyKey`).

- [ ] **Step 1: Write failing `tests/integration/m7-staging-ci-pipeline.test.ts`** (with real Docker `networkMode: 'none'` sandbox!)
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/evolution/src/staging-ci-pipeline.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m7-staging-ci-pipeline.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(evolution): implement M7 isolated Docker staging build, AST/diff firewall, UNKNOWN non-retry, and VerifyStep BuildAttestation`)

---

### Task 5: 3-Domain SoD Release Decision, `baselineHash` Drift & Canary SLO Auto-Rollback (`packages/evolution/src/canary-rollback.ts`)

**Files:**
- Create: `packages/evolution/src/canary-rollback.ts`
- Modify: `packages/evolution/src/index.ts`
- Create: `tests/integration/m7-canary-rollback.test.ts`

**Interfaces:**
- `issueSystemReleaseDecision` (`PublishCapability`, strict `tx.actor.kind === 'human'`!): enforces 3-domain SoD (approver != proposer, != implementer, != verifier), verifies `currentBaselineHash === proposal.baselineHash` (`CONFLICT_CAS` on drift!), verifies `nowMs < expiresAtMs`, verifies non-revoked `PASS` `opc.build_attestation`, enforces coupled-subsystem mutex exclusivity (`ADV-11`: blocks overlapping active rollouts in same `mutex_group` without combined regression!), verifies exact `BigInt` full-cost `R-05` net savings vs human/frozen baseline, inserts immutable `opc.system_release_decision`, and atomically creates/updates `opc.canary_rollout_state` (`CANARY_ACTIVE` / `PROMOTED`) & `opc.system_change_proposal.status` (`CANARY` / `ACTIVE` / `REJECTED` / `QUARANTINED`).
- `recordCanaryTelemetryAndGuard` (`RouteOrgRequest`): records immutable `opc.canary_telemetry_observation` (closed sample conservation), calls `evaluateCanaryRolloutGuard`:
  - On ANY SLO/error-budget/security/quality/cost breach -> automatically transitions rollout to `'AUTO_ROLLED_BACK'` & proposal to `'QUARANTINED'` (non-resurrectable!), increments `fenced_worker_epoch`, fences active worker leases for the canary scope, writes immutable `opc.rollback_execution_log` (`historical_facts_preserved = true`, recording `reconcile_refs_json` for unresolved external actions per `XI-15`!), and writes durable audit/outbox event!
  - On `incompatibleDataMigration: true` -> transitions rollout to `'HALTED_MIGRATION'` (`ADV-11`) instead of force-switching!
  - On healthy telemetry + requested traffic expansion within `traffic_cap_bps` -> expands `current_traffic_bps`.
- `executeManualSystemRollback` (`PublishCapability`, `human | service` ONLY): explicit rollback recording `opc.rollback_execution_log`, fencing old workers, preserving historical facts (`XI-15`), and preventing resurrection.
- `listReleaseDecisions`, `listCanaryRollouts`, `listRollbackLogs` (`QueryAuthorizedView`, zero `idempotencyKey`).

- [ ] **Step 1: Write failing `tests/integration/m7-canary-rollback.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `packages/evolution/src/canary-rollback.ts` & export**
- [ ] **Step 4: Run `pnpm vitest run tests/integration/m7-canary-rollback.test.ts; pnpm typecheck` → GREEN**
- [ ] **Step 5: Commit** (`feat(evolution): implement M7 3-domain SoD release decisions, baselineHash drift guard, and canary SLO auto-rollback`)

---

### Task 6: Control Plane M7 API, CLI, Founder Console v1.3 Tab & Phase 7 E2E Acceptance Suite (`LG-07`)

**Files:**
- Create: `apps/server/src/self-rd-routes.ts`
- Modify: `apps/server/src/routes.ts` (wire `registerSelfRdRoutes`)
- Modify: `apps/cli/src/cli.ts` (`opc self-rd {findings,proposals,attestations,decisions,rollouts,rollbacks,diagnose,rollback}`)
- Modify: `apps/console/index.html`, `apps/console/src/api.ts`, `apps/console/src/App.tsx` (and update `v1.2 -> v1.3` copy across `apps/console/src`!)
- Create: `apps/console/src/components/SelfRdTab.tsx` (13th tab!)
- Create: `tests/integration/m7-server-and-cli.test.ts`
- Create: `tests/e2e/phase-7-acceptance.test.ts` (Full `LG-07` real-Docker E2E Proof!)

**Interfaces:**
- Zero raw SQL in `self-rd-routes.ts`; Bearer auth, `.strict()` Zod, `positiveIntQuerySchema(500)`, int64 `MicroUsd`, `resolveIdempotencyKey`, `serializeJsonSafe`.
- Founder Console bumped to **v1.3** with 13th tab `Self-R&D & Canary`.
- `tests/e2e/phase-7-acceptance.test.ts` executes the complete `LG-07` end-to-end fault-injection -> self-diagnosis -> real Docker `networkMode: 'none'` staging build -> Evolution Firewall + AST/import attack rejection -> `UNKNOWN` lost-receipt non-retry -> independent clean-sandbox `VerifyStep` `BuildAttestation` -> `baselineHash` drift & 3-domain SoD enforcement -> human `CANARY` release -> coupled-subsystem mutex `ADV-11` -> Canary SLO error-budget breach auto-rollback + worker fencing + `XI-15` non-erasure + non-resurrection -> clean replacement fix `R-05` full-cost promotion -> `opc self-rd` CLI proof!

- [ ] **Step 1: Write failing `tests/integration/m7-server-and-cli.test.ts` and `tests/e2e/phase-7-acceptance.test.ts`**
- [ ] **Step 2: Verify RED**
- [ ] **Step 3: Implement `self-rd-routes.ts`, CLI commands, `SelfRdTab.tsx`, and wire `routes.ts` & `App.tsx`**
- [ ] **Step 4: Run `pnpm typecheck; pnpm --filter @opc/console build; pnpm vitest run tests/integration/m7-server-and-cli.test.ts tests/e2e/phase-7-acceptance.test.ts tests/integration/m6-server-and-cli.test.ts` → GREEN**
- [ ] **Step 5: Commit** (`feat(m7): add M7 self-rd API, CLI, Console v1.3 tab, and LG-07 real-Docker E2E acceptance suite`)
