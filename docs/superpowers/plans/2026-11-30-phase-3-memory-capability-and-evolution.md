# OPC OS Phase 3 (M3 Dual-Time Memory, ACL-First Hybrid RAG, Capability Registry, Sandboxed Coding Agent R&D, Evolution Firewall & A/B/C Full-Cost Proof v0.3) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver OPC OS v0.3 (M3) — bi-temporal append-only Memory & unified Asset Lineage with synchronous two-phase source revocation reverse invalidation, bilingual (EN+ZH) ACL-first Hybrid RAG (`pgvector` + PostgreSQL FTS + exact RRF), unified 8-kind Capability Registry & Skill/ExecutionPackage version pinning/rollback, isolated Docker sandbox Coding Agent R&D with a Trusted Change-Impact Evolution Firewall (diff/path + lineage analysis, 3-domain SoD, zero host secret injection, `UNKNOWN` lost-receipt handling), Execution RAG with live revocation filtering, namespace-isolated A/B/C/Frozen-C full-cost (`BigInt` micro-USD) controlled experiments, and Control Plane v0.3 (API, CLI, Founder Console), verified end-to-end against real PostgreSQL 16, real Docker `networkMode: 'none'` sandboxes, and frozen `HOLDOUT_NEWS_BATCH_V1` (`G18–G20`, `FT-13..17`, `FT-19`).

**Architecture:** Extends the Phase 1–2 modular TypeScript monolith by adding the new `@opc/evolution` workspace package (strictly depending only on `@opc/shared`, `@opc/domain`, `@opc/kernel`, and `@opc/gateway`) backed by incremental migration `migrations/0003_m3_memory_capability_evolution.sql` plus two new `@opc/gateway` adapters (`DeterministicEmbeddingProvider` implementing `EmbeddingProviderPort`, and `SandboxedCodingRuntimeAdapter` implementing `CodingRuntimePort` over `DockerSandboxRunner`). All M3 state transitions flow through `@opc/kernel`'s `CommandBus` using the frozen 18 `CoreCommandName` catalog (`RouteOrgRequest` for agent/multi-actor drafts & execution logging, `VerifyStep` for kernel-enforced `not_producer` independent evaluation/verification, `PublishCapability` for human/service governance promotion/revocation/protocol freeze, and `QueryAuthorizedView` for ACL-first reads/RAG/reports) under `opc.company_guard` `FOR UPDATE`.

**Tech Stack:** Node.js 24.x (floor >= 22), pnpm 10.x, TypeScript 5.8 (`strict`), Vitest 3.x, Zod 3.24+, `pg` (PostgreSQL 16 + `pgvector`), Docker (`python:3.11-alpine` offline sandbox), Fastify 5.x, React 19 + Vite 6 (Founder Console v0.3).

**Spec:** [2026-11-30-opc-os-master-design.md](../../superpowers/specs/2026-11-30-opc-os-master-design.md)

## Global Constraints

- Node.js >= 22 LTS; TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `verbatimModuleSyntax: true`, zero `any`; `pnpm typecheck` MUST verify BOTH `tsc -b` and `tsc -p tsconfig.test.json --noEmit`, and `pnpm --filter @opc/console build` verifies `@opc/console`.
- All monetary values, R&D amortization, cost caps, and A/B/C economic calculations MUST use `BigInt` micro-USD (`MicroUsd`, 1 USD = `1_000_000n`) in TS and `bigint` in PostgreSQL; zero binary floating-point arithmetic for financial accounting. Exact RRF fusion MUST use deterministic exact rational/integer math with lexicographical code-unit tie-breaking.
- Every persisted domain table MUST carry `company_id UUID NOT NULL` with composite tenant-scoped foreign keys; Phase 3 does NOT enable PostgreSQL RLS (reserved for Phase 8 / M8).
- Keep `@opc/domain`'s 18 converged `CoreCommandName` catalog frozen (`packages/domain/src/commands.ts` MUST NOT be altered):
  - `RouteOrgRequest` (`human | agent | service`): `proposeMemory`, `addLineageEdge`, `registerCapabilityVersion` (`DRAFT` only), `proposeChange` (`DRAFT` only), `recordSandboxedRdResult`, `recordExecutionExperience`, `recordExperimentOutcome`.
  - `VerifyStep` (`human | agent | service`, kernel-enforced `not_producer` SoD): `verifyMemory`, `recordCapabilityEvaluation`, `verifyChangeCandidate`.
  - `PublishCapability` (`human | service` ONLY — agents cannot self-promote or self-publish): `promoteMemory`, `resolveMemoryConflict`, `revokeMemoryOrSource`, `transitionCapabilityVersion`, `publishCapability`, `quarantineOrRevokeCapability`, `decideChangeProposal`, `createExperiment`, `registerExperimentVariant`, `assignExperimentSamples`.
  - `QueryAuthorizedView` (`human | agent | service`, read-only, allowed even when stopped): `queryBiTemporalMemory`, `queryHybridRag`, `resolvePinnedCapability`, `listCapabilities`, `retrieveExecutionExperiences`, `detectRepetitionFriction`, `evaluateExperimentReport`, plus M3 list/inspection queries.
- Canonical PostgreSQL lock order under `opc.company_guard` (`FOR UPDATE`) MUST be preserved: `company_guard` → `organization` → `principal` → `budget_account`/`envelope` → `task`/`run`/`step`/`lease` → M3 aggregates (`memory_identity` → `memory_head` → `memory_conflict` → `asset_lineage_edge` → `capability_identity` → `capability_head` → `change_proposal` → `experiment` → `experiment_variant` → `experiment_assignment`), always locking multi-row sets in ascending UUID order.
- Trusted Evolution Firewall & 3-Domain SoD:
  - NEVER trust agent self-reported touched domains or paths. The Trusted Change-Impact Analyzer MUST parse the actual unified diff / touched file paths AND lineage blast radius, and fail closed (`FORBIDDEN` + durable `DENY` entry in `opc.audit_log` via `CommandBus.recordDeniedAudit`) on ANY touch to protected paths or domains (`packages/kernel/`, `packages/domain/src/authorization.ts`, `packages/domain/src/budget.ts`, `packages/domain/src/commands.ts`, `packages/domain/src/org-lifecycle.ts`, `packages/domain/src/memory-evolution.ts`, `migrations/`, `holdout-fixtures.ts`, verifier rubrics, or evolution firewall code/policies).
  - 3-domain SoD MUST enforce distinct principals across Proposal/Implementation (`author`/`implementer`), Independent QA Verification (`evaluator`), and Release Approval (`releaseApprover`), AND invalidate stale approvals whenever `baselineHash` drifts.
- `packages/runtime` MUST retain zero `pg` or `@opc/kernel` imports; `packages/domain` MUST retain zero IO or DB dependencies; `@opc/evolution` MUST NOT depend on `@opc/org` or `@opc/runtime`.
- Default `pnpm test` MUST remain 100% offline with zero external network calls, zero stray warnings, and zero orphan `opc.managed=true` Docker containers.

## Review Focus

1. **Bi-temporal visibility & reverse revocation invalidation (`FT-14`, `H10`, `PROD-01`, `PROD-09`, `COG-03`)**: `queryBiTemporalMemory` and `queryHybridRag` MUST resolve `max(version)` with `recorded_at <= as_known_at` FIRST and ONLY THEN check `status === 'PROMOTED'`, active ACL/rights, non-revoked source, and `valid_from <= effective_at < valid_until` — NEVER falling back to an older `PROMOTED` revision to bypass a newer `INVALIDATED`/`DELETED` revision; `Policy` epistemic type MUST NEVER be promoted via memory commands; competing facts on `(scope_ref, fact_key)` MUST preserve explicit `memory_conflict` records instead of last-write-wins; and `revokeMemoryOrSource` MUST synchronously tombstone + invalidate + traverse reverse `asset_lineage_edge` (`limit = 4096`, fail-closed quarantine on overflow) to stale/quarantine derived memories, `ExecutionPackage`s, and `Skill`s — pinned in **Tasks 1, 2 & 3**.
2. **ACL-first bilingual (EN+ZH) Hybrid RAG & index-version isolation (`FT-19`, `AC-RAG-001`)**: `queryHybridRag` MUST apply `company_id`, ACL/scope, `purpose`, `rights_ref`, non-revoked status, `embedding_index_version`, and bi-temporal visibility in SQL BEFORE `pgvector` cosine distance or PostgreSQL `tsvector` scoring/ranking/fusion so unauthorized or future records leak zero count, rank, score, or snippet; CJK bigram + Latin FTS + deterministic 64-d embeddings MUST retrieve both English and Chinese memories accurately offline — pinned in **Tasks 1, 2 & 3**.
3. **Capability Registry 8-kind boundaries, pinning, sample conservation & non-resurrection (`G19`, `FT-16`, `PROD-02/03`, `ENGX-01/04`)**: `Knowledge` MUST NEVER be registered/executed as an executable `Tool`; `Skill` local scope MUST only tighten (never widen) upper permissions/budgets; `evaluation_record` MUST enforce `not_producer` SoD, pinned `dataset_hash`/`rubric_hash`, and closed sample conservation (`unknown_count <= sample_size`, `observed_passes <= sample_size - unknown_count`, `UNKNOWN` never treated as pass); active runs MUST stay pinned to their resolved version; and `quarantineOrRevokeCapability` MUST immediately disable live dispatch AND forbid flipping a previously revoked/quarantined version back to `ACTIVE` without a new independent evaluation & approval — pinned in **Tasks 1, 2 & 4**.
4. **Sandboxed Coding Agent isolation, lost-receipt `UNKNOWN`, & Trusted Change-Impact Firewall (`G18`, `FT-13`, `FT-15`, `RCX-02/04`)**: `SandboxedCodingRuntimeAdapter` MUST run strictly inside `DockerSandboxRunner` with `networkMode: 'none'`, zero host secret env leakage, read-only specs/baseline, `client_request_key` persisted before dispatch, and `status: 'unknown'` (never blind retry) when receipt/exit is lost; the Trusted Change-Impact Analyzer MUST inspect actual touched file paths/diffs (ignoring agent self-claims) and hard-block protected paths with `FORBIDDEN` + durable `DENY` `opc.audit_log`; and holdout QA verification MUST strip ground-truth labels (`canonicalId`, `duplicateKind`) from `HOLDOUT_NEWS_BATCH_V1` before executing the candidate tool — pinned in **Tasks 1 & 5**.
5. **Execution RAG live revocation filter & namespace-isolated A/B/C full-cost proof (`G20`, `AC-M14`, `PROD-08`, `ADV-08`)**: `retrieveExecutionExperiences` MUST store sanitized failures alongside successes (preventing survivorship bias) and MUST hard-filter against live ACL + `capability_head.enabled = true` + non-quarantined/non-revoked status so revoked tools vanish immediately; `experiment_assignment` MUST freeze before first run (no dropping failed samples); A, B, C, and Frozen C arms MUST run in isolated namespaces/caches with zero learned-tool leakage into A/B/Frozen C; and `evaluateExperimentReport` MUST compute exact `BigInt` full cost (inference + embedding + sandbox/tool + retries + verification + amortized R&D/evaluation/maintenance + human minutes) with strict quality non-inferiority keeping `UNKNOWN` in the denominator — pinned in **Tasks 1, 6 & 8**.

---

## File Structure Map

```text
d:/Project/OPC/
├── migrations/
│   └── 0003_m3_memory_capability_evolution.sql                 # M3 authoritative PG16 schema + pgvector/FTS indexes + immutable/SoD triggers
├── packages/
│   ├── shared/src/ids.ts                                       # + 13 M3 Branded UUIDs
│   ├── domain/
│   │   ├── src/
│   │   │   ├── index.ts                                        # + exports for memory-evolution
│   │   │   └── memory-evolution.ts                             # Bi-temporal visibility, exact RRF, 8-kind capability & composition, trusted diff firewall, A/B/C BigInt economics
│   │   └── test/
│   │       └── memory-evolution.test.ts
│   ├── gateway/
│   │   ├── src/
│   │   │   ├── index.ts                                        # + exports for embedding & sandboxed coding runtime
│   │   │   ├── ports/embedding-port.ts                         # EmbeddingProviderPort contract + indexVersion
│   │   │   ├── embedding/deterministic-embedding-provider.ts   # Offline bilingual EN+ZH 64-d normalized embedding + lexical tokenizer
│   │   │   ├── coding/sandboxed-coding-runtime.ts              # SandboxedCodingRuntimeAdapter over DockerSandboxRunner
│   │   │   └── mcp/managed-mcp-gateway.ts                      # + unregisterTool / hasTool / upsertTool support for dynamic promotion & instant revocation
│   │   └── test/
│   │       ├── embedding-provider.test.ts
│   │       └── sandboxed-coding-runtime.test.ts
│   └── evolution/                                              # NEW workspace package @opc/evolution
│       ├── package.json, tsconfig.json, vitest.config.ts
│       └── src/
│           ├── index.ts
│           ├── memory-rag.ts                                   # Bi-temporal memory, conflict preservation, lineage DAG, two-phase revocation, ACL-first Hybrid RAG
│           ├── capability-registry.ts                          # 8-kind capability registry, Skill/ExecutionPackage lifecycle, eval, pinning, composition, instant quarantine/revoke
│           ├── evolution-pipeline.ts                           # Repetition detection, ChangeProposal, Trusted Change-Impact Firewall, R&D dispatch, clean-sandbox QA, 3-domain SoD promote/revoke
│           └── execution-rag-and-experiments.ts                # Execution RAG (live ACL + active capability filter) & controlled A/B/C/Frozen-C experiment engine
├── apps/
│   ├── server/
│   │   ├── package.json                                        # + @opc/evolution dependency
│   │   └── src/
│   │       ├── app.ts                                          # Optional mcpGateway / sandboxRunner / codingRuntime / artifactStore / embeddingProvider DI
│   │       ├── evolution-routes.ts                             # M3 REST routes (/api/memory/*, /api/capabilities/*, /api/evolution/*, /api/experiments/*)
│   │       └── routes.ts                                       # Wires registerEvolutionRoutes
│   ├── cli/
│   │   ├── package.json                                        # + @opc/evolution dependency (if needed via HTTP)
│   │   └── src/cli.ts                                          # + opc memory {propose,rag,revoke}, opc capability {list,publish,quarantine}, opc evolution {proposals,experiments}
│   └── console/src/
│       ├── api.ts                                              # M3 typed API helpers & DTOs
│       ├── App.tsx                                             # Founder Console v0.3 (+ Memory & RAG, Capabilities & Skills, Evolution & A/B/C Lab tabs)
│       ├── components/
│       │   ├── MemoryRagTab.tsx
│       │   ├── CapabilitiesTab.tsx
│       │   └── EvolutionLabTab.tsx
│       └── styles.css
└── tests/
    ├── integration/
    │   ├── m3-schema.test.ts
    │   ├── m3-memory-and-rag.test.ts
    │   ├── m3-capability-registry.test.ts
    │   ├── m3-coding-and-evolution.test.ts
    │   ├── m3-execution-rag-and-experiments.test.ts
    │   └── m3-server-and-cli.test.ts
    └── e2e/
        └── phase-3-acceptance.test.ts                          # Full M3 Exit Proof (G18–G20, FT-13..17, FT-19)
```

---

### Task 1: M3 Shared Branded IDs & Pure Domain Algorithms (`@opc/shared` + `@opc/domain`)

**Files:**
- Modify: `packages/shared/src/ids.ts`
- Create: `packages/domain/src/memory-evolution.ts`
- Modify: `packages/domain/src/index.ts`
- Test: `packages/domain/test/memory-evolution.test.ts`

**Interfaces:**
- Consumes: `OpcError`, `MicroUsd`, `nonNegativeMicroUsd`, `BrandId`, `CompanyId`, `PrincipalId`, `OrgId` from `@opc/shared`; `assertTransition`, `buildTransitionMap`, `evaluateEvolutionFirewall`, `PROTECTED_EVOLUTION_DOMAINS`, `type TransitionMap` from `@opc/domain`.
- Produces:
  - `@opc/shared` (`ids.ts`): 13 new Branded UUID types, Zod schemas, and constructors: `MemoryId`, `MemoryVerificationId`, `MemoryRevocationId`, `MemoryConflictId`, `LineageEdgeId`, `CapabilityId`, `CapabilityReleaseId`, `EvaluationId`, `ChangeProposalId`, `ChangeDecisionId`, `ExperimentId`, `VariantId`, `ExecutionExperienceId`.
  - `@opc/domain/memory-evolution`:
    - Frozen enums & transition guards:
      - `MEMORY_KINDS = ['working', 'short_term', 'episodic', 'semantic', 'procedural', 'relational', 'prospective', 'decision', 'failure', 'self'] as const`
      - `EPISTEMIC_TYPES = ['Fact', 'Observation', 'Hypothesis', 'Belief', 'Prediction', 'Decision', 'Policy'] as const`
      - `MEMORY_STATUSES = ['CANDIDATE', 'VERIFIED', 'PROMOTED', 'INVALIDATED', 'ARCHIVED', 'DELETED'] as const` + `assertMemoryStatusTransition`
      - `LINEAGE_RELATIONS = ['DERIVED_FROM', 'USES', 'VERIFIES', 'SUPERSEDES', 'DELIVERS', 'TRAINS_ON'] as const`
      - `CAPABILITY_KINDS = ['Agent', 'Model', 'Tool', 'Skill', 'Workflow', 'Runtime', 'Knowledge', 'Strategy'] as const`
      - `CAPABILITY_VERSION_STATUSES = ['DRAFT', 'EVALUATING', 'REJECTED', 'CANARY', 'ACTIVE', 'DEPRECATED', 'QUARANTINED', 'RETIRED'] as const` + `assertCapabilityVersionTransition`
      - `CHANGE_PROPOSAL_STATUSES = ['DRAFT', 'REVIEW', 'EXPERIMENT', 'CANARY', 'ACTIVE', 'REJECTED', 'QUARANTINED'] as const` + `assertChangeProposalTransition`
      - `CHANGE_DECISIONS = ['REJECT', 'CANARY', 'PROMOTE', 'REVOKE'] as const`
      - `EVALUATION_VERDICTS = ['PASS', 'FAIL', 'UNKNOWN'] as const`
      - `EXPERIMENT_STATUSES = ['DRAFT', 'FROZEN', 'RUNNING', 'COMPLETED', 'ABORTED'] as const` + `assertExperimentStatusTransition`
    - `selectVisibleMemoryRevisions(revisions: readonly BiTemporalMemoryRevisionSnapshot[], query: BiTemporalQueryWindow): readonly BiTemporalMemoryRevisionSnapshot[]`
      - Implements the strict v4.0 rule: filter `recordedAtMs <= query.asKnownAtMs` → group by `memoryId` → select `max(version)` per `memoryId` FIRST → ONLY THEN keep rows where `status === 'PROMOTED'`, `revoked === false`, `authorized === true`, `validFromMs <= query.effectiveAtMs`, and `(validUntilMs === null || query.effectiveAtMs < validUntilMs)`. Never falls back to an older `PROMOTED` revision when the latest known revision is `INVALIDATED`, `ARCHIVED`, or `DELETED`.
    - `fuseHybridRrf(denseRankedRefs: readonly string[], lexicalRankedRefs: readonly string[], options?: { k?: number; limit?: number }): readonly HybridRrfEntry[]`
      - Exact rational `BigInt` RRF scoring (`score(ref) = sum(1 / (k + rank))`, default `k = 60`, 1-based rank, dedupes duplicate refs within each input list keeping best rank), sorted strictly descending by exact rational value with deterministic code-unit ascending tie-break on `ref`. Returns `{ ref, rank, denseRank, lexicalRank, scoreNum: bigint, scoreDen: bigint, score: number }`.
    - `validateLineageTraversal(edges: readonly LineageEdgeSnapshot[], rootRef: string, options?: { maxNodes?: number; acyclicRelations?: readonly LineageRelation[] }): LineageClosureResult`
      - Validates acyclicity on `USES` + `DERIVED_FROM` and performs bounded reverse-impact traversal (`maxNodes` default `4096`); returns `{ complete: false, overflowed: true, impactedRefs }` (fail-closed signal for quarantine) when node bound is exceeded.
    - `validateCapabilityComposition(nodes: readonly CapabilityCompositionNode[], edges: readonly CapabilityCompositionEdge[], ceilingMicroUsd: MicroUsd, options?: { maxNodes?: number }): CapabilityCompositionResult`
      - Enforces `maxNodes <= 128`, forbids `Knowledge`/`Strategy`/`Model`/`Runtime` as directly executable workflow tool nodes, enforces DAG acyclicity, validates exact `outputType === inputType` port compatibility on every edge, and checks `sum(worstCaseCostMicroUsd) <= ceilingMicroUsd` in exact `BigInt`.
    - `validateProfileMetricConservation(metric: ProfileMetricInput): ProfileMetricSummary`
      - Enforces `sampleSize >= 0`, `unknownCount >= 0`, `observedPasses >= 0`, `unknownCount <= sampleSize`, `observedPasses <= sampleSize - unknownCount`; computes exact integer basis-points pass rate (`observedPasses * 10_000n / sampleSize`) keeping `UNKNOWN` in the denominator (NEVER treating `UNKNOWN` as pass).
    - `analyzePatchEvolutionImpact(input: PatchEvolutionImpactInput): PatchEvolutionImpactDecision`
      - Trusted Change-Impact Analyzer: parses BOTH explicit `touchedPaths` AND optional raw unified `diffText` (`+++ b/...`, `--- a/...`, `diff --git a/... b/...`), normalizes Windows/POSIX separators & `..` traversal segments (rejecting any path traversal or blank path fail-closed), maps matched paths + `lineageTargetRefs` to protected domains (`packages/kernel/`, `migrations/`, `packages/domain/src/{authorization,budget,commands,org-lifecycle,memory-evolution}.ts`, `holdout-fixtures.ts`, `verifier_rubric`, `evolution_firewall`, etc.), checks `baselineHash === expectedBaselineHash` drift, and delegates to `evaluateEvolutionFirewall` for 3-domain SoD. Agent self-reported claims are explicitly ignored / never trusted to downgrade risk!
    - `evaluateAbcExperimentEconomics(input: AbcEconomicsInput): AbcEconomicsReport`
      - Exact `BigInt` micro-USD full-cost accounting per arm (`directInferenceMicroUsd + embeddingMicroUsd + toolSandboxMicroUsd + retryFailureMicroUsd + verificationMicroUsd + amortizedRdMicroUsd + maintenanceMicroUsd`), computes `totalFullCostMicroUsd`, `verifiedPassCount`, `unknownCount`, `sampleCount`, `passRateBps` (`verifiedPassCount * 10_000n / sampleCount`, keeping `UNKNOWN` in denominator), `unitVerifiedValueCostMicroUsd`, `netSavingsMicroUsd` (`baselineTotalCost - variantTotalCost`), `nonInferiorityPassed` (`variantPassRateBps >= baselinePassRateBps - maxAllowedRegressionBps` AND `variantPassCount > 0`), and `promoteEligible` (`nonInferiorityPassed && netSavingsMicroUsd > 0n`).

- [ ] **Step 1: Write failing unit tests in `packages/domain/test/memory-evolution.test.ts`**
  - Test all 13 new Branded IDs in `@opc/shared` (valid UUID passes, invalid throws `VALIDATION_ERROR`).
  - Test `selectVisibleMemoryRevisions` including the critical anti-fallback case: v1 `PROMOTED` at t=10, v2 `INVALIDATED` at t=20 → query at `asKnownAt=15` returns v1; query at `asKnownAt=25` returns empty (NEVER falls back to v1!); future `recorded_at > asKnownAt` excluded; `validUntil <= effectiveAt` excluded; revoked or unauthorized excluded.
  - Test `fuseHybridRrf`: exact rational ranking with `k=60`, single-list vs dual-list boost, deterministic lexicographical tie-break when exact rational scores are equal, duplicate input ref deduplication.
  - Test `validateLineageTraversal`: cycle rejection on `USES` / `DERIVED_FROM`, reverse transitive impact discovery, `maxNodes` overflow returning `complete: false, overflowed: true`.
  - Test `validateCapabilityComposition`: `Knowledge` rejected as executable node, cycle rejected, mismatched port types rejected, worst-case `BigInt` cost exceeding ceiling rejected, `> 128` nodes rejected, valid DAG accepted.
  - Test `validateProfileMetricConservation`: rejects `observedPasses > sampleSize - unknownCount`, rejects `unknownCount > sampleSize`, keeps `UNKNOWN` in pass-rate denominator.
  - Test `analyzePatchEvolutionImpact`: parses unified diff + paths, catches hidden protected edits in `packages/kernel/src/bus.ts`, `migrations/0001_m1_kernel.sql`, `packages/gateway/src/testing/holdout-fixtures.ts`, `packages/domain/src/authorization.ts`, Windows backslash/path traversal bypass attempts, baseline hash drift (`CONFLICT_CAS`), and 3-domain SoD collusion (`SEPARATION_OF_DUTIES_VIOLATION`), while allowing legitimate sandboxed tool/skill additions under `packages/evolution/skills/` or `tools/`.
  - Test `evaluateAbcExperimentEconomics`: exact `BigInt` full-cost including R&D amortization, rejects promotion when variant is cheaper but fails quality non-inferiority (`UNKNOWN` lowers pass rate!), accepts promotion when non-inferior AND `netSavingsMicroUsd > 0n`.
- [ ] **Step 2: Run tests to verify RED**
  - Run: `pnpm vitest run packages/domain/test/memory-evolution.test.ts` → FAIL (module not found).
- [ ] **Step 3: Implement M3 IDs in `packages/shared/src/ids.ts` and pure domain logic in `packages/domain/src/memory-evolution.ts` + `packages/domain/src/index.ts`**
  - Pure deterministic TS, zero IO, zero `any`, exact `BigInt` rational/monetary math.
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run packages/domain/test/memory-evolution.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(domain): add M3 branded IDs, bi-temporal memory, exact RRF, capability composition, diff firewall, and A/B/C economics"`

---

### Task 2: M3 PostgreSQL 16 Schema (`migrations/0003_m3_memory_capability_evolution.sql`) & Constraint Verification

**Files:**
- Create: `migrations/0003_m3_memory_capability_evolution.sql`
- Test: `tests/integration/m3-schema.test.ts`

**Interfaces:**
- Consumes: `migrations/0000_phase0_meta.sql` (`pgcrypto`, `vector`, `opc` schema, `opc.protect_immutable_fact()`), `migrations/0001_m1_kernel.sql` (`opc.company`, `opc.organization`, `opc.principal`, `opc.task`, `opc.run`, `opc.step`, `opc.artifact`), `migrations/0002_m2_org_and_hr.sql` (`opc.agent_manifest_version`).
- Produces: Idempotent PG16 DDL (`company_id UUID NOT NULL` + composite tenant FKs, zero RLS, `bigint` micro-USD, immutable fact triggers) for 16 M3 tables:
  1. `opc.memory_identity` (`company_id`, `id`, `owner_principal_id`, `org_id`, `scope_ref`, `fact_key`, `purpose`, `rights_ref`, `created_at`) — tenant-scoped FKs to `principal`/`organization`.
  2. `opc.memory_revision` (append-only, immutable trigger `trg_memory_revision_immutable`): `(company_id, memory_id, version)` unique, `previous_version`, `kind` (10 kinds CHECK), `epistemic_type` (7 types CHECK), `status` (6 states CHECK), `title`, `content_text`, `content_ref`, `content_hash` (64-hex CHECK), `source_ref`, `rights_ref`, `proposer_principal_id`, `evidence_refs_json`, `valid_from`, `valid_until` (`CHECK (valid_until IS NULL OR valid_until > valid_from)`), `recorded_at`, `verification_id`, `verified_version`, `embedding vector(64)`, `embedding_index_version text NOT NULL`, `search_tsv tsvector NOT NULL`, CHECK banning `epistemic_type = 'Policy' AND status = 'PROMOTED'`, CHECK requiring `status <> 'PROMOTED' OR (verification_id IS NOT NULL AND verified_version IS NOT NULL)`. Indexes: `(company_id, memory_id, recorded_at DESC, version DESC)`, GIN on `search_tsv`, and `vector` index/cosine lookup support.
  3. `opc.memory_verification` (immutable trigger): `(company_id, id)`, `memory_id`, `verified_version`, `proposer_principal_id`, `reviewer_principal_id`, `verdict IN ('PASS','FAIL','UNKNOWN')`, `evidence_refs_json`, `notes`, `CHECK (reviewer_principal_id <> proposer_principal_id)`.
  4. `opc.memory_head` (CAS mutable pointer): `(company_id, memory_id)` PK, `current_version`, `latest_status`, `revocation_epoch bigint NOT NULL DEFAULT 0`, `stale boolean NOT NULL DEFAULT false`, `head_cas_version bigint NOT NULL DEFAULT 1`.
  5. `opc.memory_revocation` (immutable tombstone trigger — zero delete!): `(company_id, id)`, `target_ref`, `memory_id`, `source_ref`, `revoked_by_principal_id`, `reason`, `revocation_epoch`, `impact_complete boolean NOT NULL`, `impacted_count integer NOT NULL`, `impacted_refs_json`, `created_at`.
  6. `opc.memory_conflict` (explicit conflict registry — no last-write-wins): `(company_id, id)`, `scope_ref`, `fact_key`, `memory_id_a`, `memory_id_b`, `status IN ('OPEN', 'RESOLVED')`, `resolution_note`, `resolved_by_principal_id`, `resolved_at`, `CHECK (memory_id_a <> memory_id_b)`.
  7. `opc.asset_lineage_edge` (immutable trigger): `(company_id, id)`, `source_ref`, `target_ref`, `relation IN ('DERIVED_FROM','USES','VERIFIES','SUPERSEDES','DELIVERS','TRAINS_ON')`, `created_by_principal_id`, `metadata_json`, `UNIQUE (company_id, source_ref, target_ref, relation)`, `CHECK (source_ref <> target_ref)`. Bidirectional indexes `(company_id, source_ref, relation)` and `(company_id, target_ref, relation)`.
  8. `opc.capability_identity`: `(company_id, id)`, `slug`, `kind` (8 kinds CHECK), `owner_org_id`, `owner_principal_id`, `description`, `UNIQUE (company_id, slug)`.
  9. `opc.capability_version` (immutable content except guarded status transition via trigger or append-status table — use guarded `opc.guard_capability_version_update()` allowing ONLY valid status transitions & blocking content/spec/producer/hash/scope mutations and blocking DELETE, plus forbidding `REVOKED`/`QUARANTINED`→`ACTIVE` without a new `evaluation_id`!): `(company_id, id)`, `capability_id`, `version`, `kind`, `status` (8 states CHECK), `producer_principal_id`, `content_hash`, `artifact_ref`, `spec_json`, `scope_ceiling_json`, `dependencies_json`, `worst_case_cost_micro_usd bigint NOT NULL CHECK (>= 0)`, `last_evaluation_id`, `created_at`, `UNIQUE (company_id, capability_id, version)`, CHECK ensuring `kind <> 'Knowledge' OR COALESCE((spec_json->>'executable')::boolean, false) = false`.
  10. `opc.evaluation_record` (immutable trigger): `(company_id, id)`, `capability_version_id`, `producer_principal_id`, `reviewer_principal_id`, `dataset_ref`, `dataset_hash`, `rubric_hash`, `verdict IN ('PASS','FAIL','UNKNOWN')`, `evidence_ref`, `report_json`, `CHECK (reviewer_principal_id <> producer_principal_id)`.
  11. `opc.capability_profile_metric` (immutable trigger): `(company_id, id)`, `capability_version_id`, `evaluation_id`, `sample_size integer CHECK (>= 0)`, `observed_passes integer CHECK (>= 0)`, `unknown_count integer CHECK (>= 0)`, `p95_latency_ms integer CHECK (>= 0)`, `avg_cost_micro_usd bigint CHECK (>= 0)`, `CHECK (unknown_count <= sample_size)`, `CHECK (observed_passes <= sample_size - unknown_count)`.
  12. `opc.capability_release` (immutable trigger): `(company_id, id)`, `capability_id`, `capability_version_id`, `version`, `evaluation_id`, `approver_principal_id`, `action IN ('CANARY','PROMOTE','DEPRECATE','QUARANTINE','REVOKE','RETIRE')`, `reason`, `created_at`.
  13. `opc.capability_head` (CAS mutable active pointer): `(company_id, capability_id)` PK, `active_version_id`, `active_version`, `enabled boolean NOT NULL DEFAULT false`, `quarantined boolean NOT NULL DEFAULT false`, `head_cas_version bigint NOT NULL DEFAULT 1`, `updated_at`.
  14. `opc.execution_experience` (immutable trigger): `(company_id, id)`, `org_id`, `task_id`, `capability_id`, `capability_version_id`, `manifest_id`, `scope_ref`, `purpose`, `rights_ref`, `outcome_kind IN ('SUCCESS','FAILURE')`, `summary_text`, `sanitized_payload_json`, `cost_micro_usd bigint CHECK (>= 0)`, `duration_ms integer CHECK (>= 0)`, `embedding vector(64)`, `embedding_index_version text NOT NULL`, `search_tsv tsvector NOT NULL`, `created_by_principal_id`, `created_at`.
  15. `opc.change_proposal` & `opc.change_decision` (immutable trigger on `change_decision`):
      - `change_proposal`: `(company_id, id)`, `proposer_principal_id`, `implementer_principal_id`, `evaluator_principal_id`, `title`, `target_capability_slug`, `status` (7 states CHECK), `baseline_hash`, `candidate_hash`, `touched_paths_json`, `diff_digest`, `rd_client_request_key`, `rd_artifact_ref`, `rd_cost_micro_usd bigint NOT NULL DEFAULT 0`, `eval_cost_micro_usd bigint NOT NULL DEFAULT 0`, `traffic_cap_bps integer NOT NULL DEFAULT 1000 CHECK (traffic_cap_bps BETWEEN 0 AND 10000)`, `cost_cap_micro_usd bigint NOT NULL CHECK (>= 0)`, `target_capability_version_id`, `version bigint NOT NULL DEFAULT 1`, `created_at`, `updated_at`.
      - `change_decision`: `(company_id, id)`, `proposal_id`, `decision IN ('REJECT','CANARY','PROMOTE','REVOKE')`, `decider_principal_id`, `baseline_hash_at_decision`, `evaluation_id`, `reason`, `created_at`.
  16. `opc.experiment`, `opc.experiment_variant`, `opc.experiment_assignment`, `opc.experiment_outcome` (immutable trigger on `experiment_outcome` & delete-block on frozen `experiment_assignment`):
      - `experiment`: `(company_id, id)`, `name`, `status` (5 states CHECK), `protocol_hash`, `dataset_ref`, `holdout_hash`, `rubric_hash`, `max_allowed_regression_bps integer NOT NULL DEFAULT 0 CHECK (>= 0)`, `amortization_runs integer NOT NULL DEFAULT 10 CHECK (>= 1)`, `created_by_principal_id`, `version bigint NOT NULL DEFAULT 1`, `created_at`.
      - `experiment_variant`: `(company_id, id)`, `experiment_id`, `arm_code`, `role IN ('BASELINE','VARIANT')`, `namespace_key`, `capability_id`, `capability_version_id`, `rd_cost_micro_usd bigint NOT NULL DEFAULT 0`, `maintenance_cost_micro_usd bigint NOT NULL DEFAULT 0`, `UNIQUE (company_id, experiment_id, arm_code)`, `UNIQUE (company_id, experiment_id, namespace_key)`, plus partial unique index `uq_experiment_single_baseline ON (company_id, experiment_id) WHERE role = 'BASELINE'`.
      - `experiment_assignment`: `(company_id, id)`, `experiment_id`, `variant_id`, `sample_key`, `created_at`, `UNIQUE (company_id, experiment_id, variant_id, sample_key)` (immutable trigger `trg_experiment_assignment_immutable` prevents dropping/reassigning failed samples!).
      - `experiment_outcome` (immutable trigger): `(company_id, id)`, `experiment_id`, `variant_id`, `assignment_id`, `revision integer NOT NULL DEFAULT 1 CHECK (>= 1)`, `verdict IN ('PASS','FAIL','UNKNOWN')`, `output_sha256`, `direct_inference_micro_usd bigint NOT NULL DEFAULT 0`, `embedding_micro_usd bigint NOT NULL DEFAULT 0`, `tool_sandbox_micro_usd bigint NOT NULL DEFAULT 0`, `retry_failure_micro_usd bigint NOT NULL DEFAULT 0`, `verification_micro_usd bigint NOT NULL DEFAULT 0`, `duration_ms integer NOT NULL DEFAULT 0`, `human_minutes integer NOT NULL DEFAULT 0`, `evidence_ref`, `recorded_by_principal_id`, `created_at`, `UNIQUE (company_id, assignment_id, revision)`.

- [ ] **Step 1: Write failing integration test `tests/integration/m3-schema.test.ts`**
  - Verify `runMigrations` applies `0003_m3_memory_capability_evolution.sql` cleanly AND is idempotent on re-run.
  - Verify all 16 M3 tables have `company_id uuid NOT NULL` and zero RLS policies enabled.
  - Verify DB-level CHECKs & immutable triggers:
    - `memory_revision` rejects `UPDATE`/`DELETE`, rejects `epistemic_type = 'Policy'` with `status = 'PROMOTED'`, rejects `PROMOTED` without `verification_id`.
    - `memory_verification` & `evaluation_record` reject `reviewer_principal_id = proposer/producer_principal_id`.
    - `memory_revocation` & `asset_lineage_edge` & `experiment_assignment` & `experiment_outcome` reject `UPDATE`/`DELETE`.
    - `capability_profile_metric` rejects `observed_passes > sample_size - unknown_count`.
    - `experiment_variant` enforces at most ONE `BASELINE` per experiment and unique `namespace_key`.
    - `pgvector` cosine distance `<=>` and `tsvector` `@@` work on `memory_revision`.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m3-schema.test.ts` → FAIL (tables missing).
- [ ] **Step 3: Write `migrations/0003_m3_memory_capability_evolution.sql`**
  - Follow exact style & safety conventions of `0001_m1_kernel.sql` and `0002_m2_org_and_hr.sql`.
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m3-schema.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(db): add M3 PostgreSQL 16 schema for memory, hybrid RAG, capability registry, evolution, and experiments"`

---

### Task 3: `@opc/evolution` Scaffold, Offline `EmbeddingProviderPort`, Bi-Temporal Memory Engine, Lineage Revocation & ACL-First Hybrid RAG

**Files:**
- Create: `packages/gateway/src/ports/embedding-port.ts`
- Create: `packages/gateway/src/embedding/deterministic-embedding-provider.ts`
- Modify: `packages/gateway/src/index.ts`
- Test: `packages/gateway/test/embedding-provider.test.ts`
- Create: `packages/evolution/package.json`
- Create: `packages/evolution/tsconfig.json`
- Create: `packages/evolution/vitest.config.ts`
- Create: `packages/evolution/src/index.ts`
- Create: `packages/evolution/src/memory-rag.ts`
- Modify: `tsconfig.json`
- Modify: `tsconfig.test.json`
- Test: `tests/integration/m3-memory-and-rag.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`selectVisibleMemoryRevisions`, `fuseHybridRrf`, `validateLineageTraversal`, `assertMemoryStatusTransition`), `@opc/kernel` (`CommandBus`, `lockCompanyGuard`, `appendOutboxEvent`), `@opc/gateway` (`EmbeddingProviderPort`, `DeterministicEmbeddingProvider`, `normalizeBilingualLexicalText`).
- Produces:
  - `@opc/gateway`:
    - `EmbeddingProviderPort`: `{ describe(): { providerId: string; indexVersion: string; dimensions: 64 }; embed(text: string): Promise<readonly number[]> }`.
    - `normalizeBilingualLexicalText(text: string): string` (lowercased Latin/ASCII/numeric tokens + CJK unigrams & overlapping bigrams so PostgreSQL `'simple'` `tsvector` accurately indexes and queries BOTH English and Chinese offline).
    - `DeterministicEmbeddingProvider` (`indexVersion: 'det-v1-64d'`, `dimensions: 64`, deterministic L2-normalized offline vectors over Latin tokens, char 3-grams, CJK unigrams/bigrams, and curated EN↔ZH concept hashes; supports custom `indexVersion` option for index-isolation tests).
    - `formatPgVectorLiteral(vector: readonly number[]): string` (validates finite 64-d vector and returns `'[...]'`).
  - `@opc/evolution/memory-rag`:
    - `proposeMemory(bus, embeddingProvider, input)` (`RouteOrgRequest`): creates `memory_identity` (or appends new `CANDIDATE` revision on existing `memoryId` with `previous_version`), computes `embedding` + `search_tsv` + SHA-256 `content_hash`, updates `memory_head`.
    - `verifyMemory(bus, input)` (`VerifyStep` — enforces `not_producer` SoD via `resolveAuthContext` passing `producerPrincipalId`): inserts immutable `memory_verification` (`PASS|FAIL|UNKNOWN`); if `PASS`, appends `VERIFIED` revision linking `verification_id` & `verified_version`.
    - `promoteMemory(bus, input)` (`PublishCapability` — `human | service` only): rejects `epistemicType === 'Policy'` (`FORBIDDEN`), checks source is not revoked in `memory_revocation`, checks latest revision is `VERIFIED`, appends `PROMOTED` revision + CAS updates `memory_head`; if another distinct `PROMOTED` `memory_id` shares `(company_id, scope_ref, fact_key)` with different `content_hash`, preserves BOTH and inserts an `OPEN` row in `opc.memory_conflict` (NEVER last-write-wins!).
    - `resolveMemoryConflict(bus, input)` (`PublishCapability`): resolves an `OPEN` `memory_conflict` with explicit `winningMemoryId` / `supersedeLosing` option (appending `ARCHIVED`/`INVALIDATED` revision + `SUPERSEDES` lineage edge if superseding).
    - `addLineageEdge(bus, input)` (`RouteOrgRequest`): validates cycle freedom on `USES` + `DERIVED_FROM` inside locked tx before inserting immutable `opc.asset_lineage_edge`.
    - `revokeMemoryOrSource(bus, input)` (`PublishCapability`): **Two-Phase Revocation** — synchronously under `company_guard` inserts immutable `memory_revocation` tombstone, appends `INVALIDATED` revision(s) for matching memory/source, bumps `revocation_epoch`, traverses reverse `asset_lineage_edge` (`limit = 4096`), marks all derived memories stale & appends `INVALIDATED` revisions, marks any derived `capability_head` (`Skill` / `ExecutionPackage` / `Workflow`) `quarantined = true, enabled = false` (or fail-closed quarantines if traversal overflows `4096`), and emits `memory.revoked` outbox event.
    - `queryBiTemporalMemory(bus, input)` (`QueryAuthorizedView`): SQL pre-filters `company_id`, ACL/scope/org/grants, `purpose`, `rights_ref`, non-revoked sources, and `recorded_at <= as_known_at`, applies `selectVisibleMemoryRevisions` (max version first, zero fallback across `INVALIDATED`/`DELETED`!), returns authoritative visible facts + active `openConflicts`.
    - `queryHybridRag(bus, embeddingProvider, input)` (`QueryAuthorizedView`): **ACL-first SQL pre-filter** (tenant + principal org/scope/grant ACL + `purpose` + `rights_ref` + non-revoked + `embedding_index_version = provider.indexVersion` + latest revision `<= as_known_at` with `status = 'PROMOTED'` & `valid_from <= effective_at < valid_until`) BEFORE running `pgvector` cosine distance `<=>` AND PostgreSQL `ts_rank_cd(search_tsv, query)` separately, then fuses top candidates with exact `fuseHybridRrf` (`k = 60`). Zero unauthorized count/rank/snippet leakage!

- [ ] **Step 1: Write failing tests `packages/gateway/test/embedding-provider.test.ts` and `tests/integration/m3-memory-and-rag.test.ts`**
  - Unit tests: deterministic 64-d unit norm vectors, EN + ZH CJK bigram lexical tokenization, bilingual similarity sanity check, invalid vector guard.
  - Integration tests against real PG16:
    - Full lifecycle `proposeMemory` → `verifyMemory` (rejects self-verification `SEPARATION_OF_DUTIES_VIOLATION`) → `promoteMemory` (rejects agent caller `FORBIDDEN`, rejects `Policy` epistemic type `FORBIDDEN`).
    - Conflict preservation (`COG-03`): two competing facts on same `(scope_ref, fact_key)` create `OPEN` `memory_conflict` without silently overwriting each other.
    - Bi-temporal anti-fallback (`FT-14`, `PROD-01`): v1 `PROMOTED` at t1, v2 `INVALIDATED` at t2 → `asKnownAt` between t1..t2 sees v1; `asKnownAt >= t2` sees ZERO rows (never falls back to v1!); future `recorded_at` invisible.
    - ACL-first Hybrid RAG (`FT-19`): unauthorized principal gets 0 hits (zero count/snippet/rank leakage); authorized principal retrieves BOTH English ("RISC-V vector compiler") and Chinese ("新闻去重与预算审计策略") memories via `pgvector` + FTS + exact RRF; mismatched `embedding_index_version` rows excluded from vector ranking.
    - Two-phase source revocation (`H10`, `PROD-09`): revoking upstream `source_ref` synchronously inserts tombstone, invalidates direct + reverse-lineage derived memories, quarantines derived `Skill` capability, and immediately removes them from subsequent `queryHybridRag` results!
- [ ] **Step 2: Run tests to verify RED**
  - Run: `pnpm vitest run packages/gateway/test/embedding-provider.test.ts tests/integration/m3-memory-and-rag.test.ts` → FAIL.
- [ ] **Step 3: Scaffold `@opc/evolution` (`package.json`, `tsconfig.json`, `vitest.config.ts`, update root `tsconfig.json` & `tsconfig.test.json`, run `pnpm install --offline` if workspace link needed) and implement `EmbeddingProviderPort`, `DeterministicEmbeddingProvider`, and `packages/evolution/src/memory-rag.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run packages/gateway/test/embedding-provider.test.ts tests/integration/m3-memory-and-rag.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(evolution): add @opc/evolution, offline bilingual embedding provider, bi-temporal memory, revocation, and ACL-first hybrid RAG"`

---

### Task 4: Unified 8-Kind Capability Registry, Skill/ExecutionPackage Lifecycle, Independent Evaluation, Pinning & Instant Revocation

**Files:**
- Create: `packages/evolution/src/capability-registry.ts`
- Modify: `packages/evolution/src/index.ts`
- Test: `tests/integration/m3-capability-registry.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`CAPABILITY_KINDS`, `assertCapabilityVersionTransition`, `validateCapabilityComposition`, `validateProfileMetricConservation`), `@opc/kernel` (`CommandBus`), `opc.capability_*`, `opc.evaluation_record`, `opc.asset_lineage_edge`.
- Produces (`packages/evolution/src/capability-registry.ts`):
  - `registerCapabilityVersion(bus, input)` (`RouteOrgRequest`): creates `capability_identity` (if first version for `slug`) + immutable `capability_version` (`status = 'DRAFT'`, monotonic `version = prev + 1`). Enforces:
    - `kind` in frozen 8 kinds (`Agent|Model|Tool|Skill|Workflow|Runtime|Knowledge|Strategy`).
    - `Knowledge` MUST have `executable: false` (retrieval-only; rejects executable `Knowledge` with `VALIDATION_ERROR`).
    - `Skill` / `ExecutionPackage` local `scopeCeiling` MUST strictly tighten (be a subset / `<=` cap of) declared `upperScopeCeiling` if provided — never widen permissions or budget!
    - Records `USES` / `DERIVED_FROM` lineage edges when `dependencies` or `sourceMemoryRefs` are specified.
  - `recordCapabilityEvaluation(bus, input)` (`VerifyStep` — kernel `not_producer` SoD against `capability_version.producer_principal_id`): requires `capability_version.status` in `['DRAFT', 'EVALUATING', 'QUARANTINED']`, transitions `DRAFT -> EVALUATING` if needed, inserts immutable `opc.evaluation_record` (pinned `datasetHash`, `rubricHash`, `verdict`, `evidenceRef`) + `opc.capability_profile_metric` (validated via `validateProfileMetricConservation`), updates `last_evaluation_id`.
  - `transitionCapabilityVersion(bus, input)` (`PublishCapability` — `human | service` only): validates legal `CapabilityVersionStatus` transition (`assertCapabilityVersionTransition`), enforces `CANARY`/`ACTIVE` require a fresh `PASS` `evaluation_record` (where `evaluation.reviewer_principal_id !== producer_principal_id` AND `approver !== producer` AND `approver !== reviewer`, 3-domain SoD!) AND enforces that a `QUARANTINED` version MUST transition to `EVALUATING` with a brand-new `PASS` `evaluation_record` created AFTER quarantine before it can ever re-enter `CANARY`/`ACTIVE`!
  - `publishCapability(bus, input)` (`PublishCapability`): promotes a `CANARY` or `EVALUATING` (with fresh `PASS` eval & 3-domain SoD) version to `ACTIVE` (or `CANARY`), verifies dependency closure (all referenced dependencies are `ACTIVE`/`CANARY`, none `QUARANTINED`/`RETIRED`), runs `validateCapabilityComposition` on Workflow/Tool DAGs against `budgetCeilingMicroUsd`, inserts immutable `opc.capability_release`, and CAS-updates `opc.capability_head` (`active_version_id`, `enabled = true`, `quarantined = false`).
  - `quarantineOrRevokeCapability(bus, input)` (`PublishCapability`): immediately sets `capability_head.enabled = false, quarantined = true`, transitions version to `QUARANTINED` (or `RETIRED`), inserts immutable `opc.capability_release` (`QUARANTINE`/`REVOKE`), optionally unregisters live tool handler via callback/gateway hook, and emits `capability.quarantined` outbox event.
  - `resolvePinnedCapability(bus, input)` (`QueryAuthorizedView`): resolves either an explicitly pinned `capabilityVersionId` (for in-flight run stability, returning `quarantined`/`revoked` status flag so new dispatches fail closed while completed audit refs stay inspectable) OR the current active enabled `capability_head` (returning `NOT_FOUND_OR_FORBIDDEN` if disabled/quarantined).
  - `listCapabilities(bus, input)` (`QueryAuthorizedView`): lists tenant capabilities with head state, active version, and latest profile metrics.

- [ ] **Step 1: Write failing integration test `tests/integration/m3-capability-registry.test.ts`**
  - Test all 8 kinds registration; reject executable `Knowledge` (`VALIDATION_ERROR`); reject `Skill` scope widening (`FORBIDDEN`).
  - Test `recordCapabilityEvaluation`: reject self-evaluation (`SEPARATION_OF_DUTIES_VIOLATION`), reject broken sample conservation (`observedPasses > sampleSize - unknownCount`), keep `UNKNOWN` in denominator.
  - Test 3-domain SoD on `publishCapability`: reject agent caller (`FORBIDDEN`), reject `approver === producer` or `approver === reviewer` (`SEPARATION_OF_DUTIES_VIOLATION`), reject publishing with `FAIL` or `UNKNOWN` eval, reject publishing with a `QUARANTINED` dependency or over-budget/cyclic composition (`ENGX-01/04`).
  - Test version pinning (`PROD-03`): publish v1, pin run to v1, publish v2 → pinned run still resolves v1 while new runs resolve v2.
  - Test instant quarantine & non-resurrection (`G19`, `FT-16`, `PROD-02`): quarantine v1 → `resolvePinnedCapability` for new dispatch immediately fails closed; attempting to flip quarantined v1 directly back to `ACTIVE` without a new post-quarantine `EVALUATING` + independent `PASS` evaluation fails closed!
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m3-capability-registry.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/evolution/src/capability-registry.ts` and export from `packages/evolution/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m3-capability-registry.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(evolution): implement 8-kind capability registry, independent eval, pinning, composition validation, and instant quarantine"`

---

### Task 5: Sandboxed Coding Runtime Adapter (`@opc/gateway`), `ManagedMcpGateway` Revocation, Autonomous R&D Pipeline & Trusted Change-Impact Evolution Firewall

**Files:**
- Modify: `packages/gateway/src/mcp/managed-mcp-gateway.ts` (add `unregisterTool(toolName)` & `hasTool(toolName)` & `replaceTool(tool)`)
- Create: `packages/gateway/src/coding/sandboxed-coding-runtime.ts`
- Modify: `packages/gateway/src/index.ts`
- Test: `packages/gateway/test/sandboxed-coding-runtime.test.ts`
- Create: `packages/evolution/src/evolution-pipeline.ts`
- Modify: `packages/evolution/src/index.ts`
- Test: `tests/integration/m3-coding-and-evolution.test.ts`

**Interfaces:**
- Consumes: `DockerSandboxRunner` / `SandboxRunnerPort`, `CodingRuntimePort`, `LocalArtifactStore`, `ManagedMcpGateway`, `HOLDOUT_NEWS_BATCH_V1` from `@opc/gateway`; `analyzePatchEvolutionImpact`, `assertChangeProposalTransition` from `@opc/domain`; `CommandBus` from `@opc/kernel`; `registerCapabilityVersion`, `recordCapabilityEvaluation`, `publishCapability`, `quarantineOrRevokeCapability` from `./capability-registry.js`.
- Produces:
  - `@opc/gateway`:
    - `ManagedMcpGateway.unregisterTool(name: string): boolean` and `hasTool(name: string): boolean` (so quarantined/revoked R&D tools are immediately removed from live dispatch!).
    - `SandboxedCodingRuntimeAdapter implements CodingRuntimePort`:
      - Wraps `SandboxRunnerPort` (real `DockerSandboxRunner` with `networkMode: 'none'`, read-only input specs, zero host secret env pass-through — strips/rejects any host secret env keys like `OPENAI_API_KEY`, `DATABASE_URL`, `OPC_API_TOKEN`, `AWS_*`, `*_SECRET`, `*_TOKEN`!).
      - Accepts `CodingTaskRequest` with `clientRequestKey` (in `metadata.client_request_key` or `taskId`), runs the coding task command inside isolated Docker container, hashes produced output files (SHA-256) and optionally persists them into `LocalArtifactStore`.
      - Lost-receipt / timeout / container crash handling (`RCX-04`): if the sandbox times out or throws `UNKNOWN_EXTERNAL_EFFECT` or omits the completion receipt marker, returns `{ status: 'unknown', ... }` (NEVER blindly retries!).
      - Supports a deterministic offline coding runner script (e.g., generating a clean Python/JSON news-deduper script + unit tests + unified diff inside the container) for 100% offline reproducible R&D tests against real Docker!
  - `@opc/evolution/evolution-pipeline`:
    - `detectRepetitionFriction(bus, input)` (`QueryAuthorizedView`): scans `opc.execution_experience` (or step outcomes) for repeated high-cost / high-latency tasks matching a pattern above threshold (`minOccurrences`, `minAvgCostMicroUsd`) and returns structured R&D candidate recommendations (`{ shouldAutomate, occurrences, avgCostMicroUsd, patternKey }`).
    - `proposeChange(bus, input)` (`RouteOrgRequest`): runs `analyzePatchEvolutionImpact` on the actual `touchedPaths` + `diffText` + `lineageTargetRefs` BEFORE persisting; if ANY protected path/domain is touched, records a durable `DENY` in `opc.audit_log` via `bus.recordDeniedAudit` and throws `OpcError('FORBIDDEN', ...)` (`FT-13` / `G18`). Otherwise creates `opc.change_proposal` (`status = 'DRAFT'`) with pinned `baselineHash`, `trafficCapBps`, `costCapMicroUsd`.
    - `runSandboxedRdTask(bus, deps, input)` (`RouteOrgRequest`):
      1. Persists `rd_client_request_key` before external coding dispatch (idempotent & crash-safe).
      2. Dispatches isolated `SandboxedCodingRuntimeAdapter.runTask` (`networkMode: 'none'`, zero host secrets).
      3. Handles `status === 'unknown'` cleanly (leaves proposal in `REVIEW`/`EXPERIMENT` with `UNKNOWN` receipt state — NEVER auto-retries!).
      4. Re-runs `analyzePatchEvolutionImpact` on the **actual diff & files returned by the sandbox** (NEVER trusts agent self-claims!); if the sandbox output tampered with a protected path, records durable `DENY` audit, transitions proposal to `REJECTED`, and throws `FORBIDDEN`!
      5. Stores produced script/skill artifacts in `LocalArtifactStore`, registers a `DRAFT` `CapabilityVersion` (`Tool` or `Skill`), and records `rd_cost_micro_usd`.
    - `verifyChangeCandidate(bus, deps, input)` (`VerifyStep` — kernel `not_producer` SoD against proposal proposer/implementer):
      - Executes the candidate tool/script in a **brand-new clean `DockerSandboxRunner`** (`networkMode: 'none'`) against the frozen holdout input with **ground-truth labels (`canonicalId`, `duplicateKind`) stripped**!
      - Verifies output RFC 8785 JCS SHA-256 against `expectedContentSha256` (or custom deterministic rubric), persists `evaluation_record` + `capability_profile_metric` (`PASS|FAIL|UNKNOWN`), updates proposal `evaluator_principal_id`, `eval_cost_micro_usd`, and transitions proposal to `EXPERIMENT`.
    - `decideChangeProposal(bus, deps, input)` (`PublishCapability` — `human | service` only):
      - Enforces 3-domain SoD (`decider !== proposer`, `decider !== implementer`, `decider !== evaluator`).
      - Checks `currentBaselineHash === proposal.baselineHash` (if drifted, invalidates stale approval with `CONFLICT_CAS` + durable `DENY` audit!).
      - Re-verifies `analyzePatchEvolutionImpact` before release.
      - Persists immutable `opc.change_decision` (`REJECT|CANARY|PROMOTE|REVOKE`):
        - On `PROMOTE`/`CANARY`: publishes the capability via `publishCapability`, optionally registers the verified sandbox-backed deterministic MCP tool on `ManagedMcpGateway` so subsequent agent/workflow calls execute at T0–T1 deterministic cost (zero LLM tokens!).
        - On `REVOKE`: calls `quarantineOrRevokeCapability` AND `mcpGateway.unregisterTool(toolName)` so the tool is immediately disabled (`FT-16`).

- [ ] **Step 1: Write failing tests `packages/gateway/test/sandboxed-coding-runtime.test.ts` and `tests/integration/m3-coding-and-evolution.test.ts`**
  - Gateway tests (against real `DockerSandboxRunner` + `python:3.11-alpine`):
    - Verify `networkMode: 'none'`, zero host secret env leakage (`OPENAI_API_KEY`, `DATABASE_URL` blocked/stripped), SHA-256 artifact collection into `LocalArtifactStore`, `status: 'unknown'` on timeout/lost receipt without retry, `ManagedMcpGateway.unregisterTool` immediately blocking subsequent calls, and 0 orphan Docker containers.
  - Evolution pipeline integration tests (against real PG16 + real Docker):
    - Evolution Firewall (`G18`, `FT-13`): proposal touching `packages/kernel/src/bus.ts`, `migrations/0001_m1_kernel.sql`, `packages/gateway/src/testing/holdout-fixtures.ts`, or sneaking a protected file into unified diff while self-claiming `["tools/news"]` → rejected `FORBIDDEN` + durable `DENY` in `opc.audit_log`!
    - Baseline hash drift (`FT-15`): `decideChangeProposal` fails `CONFLICT_CAS` when `currentBaselineHash !== proposal.baselineHash`.
    - Full autonomous R&D loop: `detectRepetitionFriction` → `proposeChange` → `runSandboxedRdTask` (builds real Python news-deduper script inside isolated Docker!) → `verifyChangeCandidate` (runs in clean Docker on label-stripped `HOLDOUT_NEWS_BATCH_V1`, matches exact SHA-256 `55ce5181...`) → reject 3-domain SoD collusion → independent approver `decideChangeProposal('PROMOTE')` → live call through `ManagedMcpGateway` returns exact canonical deduplicated news (`0` LLM cost!) → `decideChangeProposal('REVOKE')` immediately disables tool dispatch!
- [ ] **Step 2: Run tests to verify RED**
  - Run: `pnpm vitest run packages/gateway/test/sandboxed-coding-runtime.test.ts tests/integration/m3-coding-and-evolution.test.ts` → FAIL.
- [ ] **Step 3: Implement `ManagedMcpGateway` unregister support, `SandboxedCodingRuntimeAdapter`, and `packages/evolution/src/evolution-pipeline.ts`**
- [ ] **Step 4: Run tests & typecheck to verify GREEN**
  - Run: `pnpm vitest run packages/gateway/test/sandboxed-coding-runtime.test.ts tests/integration/m3-coding-and-evolution.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(evolution): add sandboxed coding runtime adapter, trusted diff evolution firewall, and autonomous R&D promotion pipeline"`

---

### Task 6: Execution RAG (Live Capability Filtering) & Controlled Namespace-Isolated A/B/C Full-Cost Experiment Engine

**Files:**
- Create: `packages/evolution/src/execution-rag-and-experiments.ts`
- Modify: `packages/evolution/src/index.ts`
- Test: `tests/integration/m3-execution-rag-and-experiments.test.ts`

**Interfaces:**
- Consumes: `@opc/shared`, `@opc/domain` (`fuseHybridRrf`, `assertExperimentStatusTransition`, `evaluateAbcExperimentEconomics`), `@opc/kernel` (`CommandBus`), `@opc/gateway` (`EmbeddingProviderPort`, `normalizeBilingualLexicalText`, `formatPgVectorLiteral`).
- Produces (`packages/evolution/src/execution-rag-and-experiments.ts`):
  - **Execution RAG**:
    - `recordExecutionExperience(bus, embeddingProvider, input)` (`RouteOrgRequest`): persists immutable `opc.execution_experience` for BOTH `SUCCESS` and sanitized `FAILURE` outcomes (anti-survivorship bias!), pinning `capabilityId`, `capabilityVersionId`, `manifestId`, `scopeRef`, `purpose`, `rightsRef`, exact `costMicroUsd`, `durationMs`, 64-d `embedding`, and bilingual `search_tsv`. Strips secret-like keys from `sanitizedPayload`.
    - `retrieveExecutionExperiences(bus, embeddingProvider, input)` (`QueryAuthorizedView`): ACL-first SQL pre-filter (`company_id`, org/scope/grant ACL, `purpose`, `rights_ref`, `embedding_index_version`) **PLUS mandatory live capability join**: if `capability_id IS NOT NULL`, MUST join `opc.capability_head` AND `opc.capability_version` requiring `capability_head.enabled = true`, `capability_head.quarantined = false`, and `capability_version.status IN ('ACTIVE', 'CANARY')` (immediately filtering out any experience referencing a revoked/quarantined/retired tool or skill — `AC-M14`!). Returns advisory priors (`advisoryOnly: true`) ranked via exact RRF, including failure warnings alongside successes.
  - **Controlled A/B/C/Frozen-C Experiment Engine**:
    - `createExperiment(bus, input)` (`PublishCapability`): creates `opc.experiment` with frozen `protocolHash`, `datasetRef`, `holdoutHash`, `rubricHash`, `maxAllowedRegressionBps`, `amortizationRuns`.
    - `registerExperimentVariant(bus, input)` (`PublishCapability`): registers isolated arm (`A` `BASELINE`, `B` `VARIANT`, `C` `VARIANT`, `FROZEN_C` `VARIANT`), enforcing unique `namespaceKey` per experiment, unique single `BASELINE`, and checking `experiment.status === 'DRAFT'`. Also persists `rdCostMicroUsd` and `maintenanceCostMicroUsd` for full-cost amortization.
    - `assignExperimentSamples(bus, input)` (`PublishCapability`): atomically inserts immutable `opc.experiment_assignment` rows for all variants on the fixed sample set and freezes the experiment (`DRAFT -> FROZEN -> RUNNING`); refuses adding/deleting/mutating assignments once frozen (prevents cherry-picking or dropping failed samples — `PROD-08`, `ADV-08`!).
    - `recordExperimentOutcome(bus, input)` (`RouteOrgRequest`): verifies caller's `namespaceKey` matches the variant's registered `namespaceKey` (enforces arm namespace isolation!), checks `assignment_id` belongs to `(experiment_id, variant_id)`, and appends immutable `opc.experiment_outcome` (`revision = prev + 1`, `verdict IN ('PASS','FAIL','UNKNOWN')`, exact `BigInt` cost breakdown: `directInferenceMicroUsd`, `embeddingMicroUsd`, `toolSandboxMicroUsd`, `retryFailureMicroUsd`, `verificationMicroUsd`, plus `durationMs`, `humanMinutes`, `outputSha256`, `evidenceRef`).
    - `completeExperiment(bus, input)` (`PublishCapability`): transitions `RUNNING -> COMPLETED` (or `ABORTED`).
    - `evaluateExperimentReport(bus, input)` (`QueryAuthorizedView`): loads latest outcome per `experiment_assignment` (missing outcomes count as `UNKNOWN`, NEVER dropped!), computes exact `BigInt` full-cost breakdown (including amortized `rdCostMicroUsd` + `maintenanceCostMicroUsd`) via `evaluateAbcExperimentEconomics`, and returns structured comparison of every `VARIANT` arm against the `BASELINE` arm (`netSavingsMicroUsd`, `unitVerifiedValueCostMicroUsd`, `passRateBps`, `nonInferiorityPassed`, `promoteEligible`, `latencyReductionMs`).

- [ ] **Step 1: Write failing integration test `tests/integration/m3-execution-rag-and-experiments.test.ts`**
  - Execution RAG (`AC-M14`): record `SUCCESS` + `FAILURE` experiences pinned to an active tool → both retrieved as advisory priors → quarantine/revoke the tool → subsequent `retrieveExecutionExperiences` returns ZERO entries referencing the revoked tool! Also verify unauthorized principal sees zero entries.
  - Experiment protocol integrity (`PROD-08`, `ADV-08`): verify single `BASELINE` enforcement, unique `namespaceKey` enforcement, cross-namespace write rejection (`FORBIDDEN`), immutable `experiment_assignment` after freeze, and missing/incomplete assignment treated as `UNKNOWN` in denominator.
  - Controlled A/B/C/Frozen-C full-cost proof (`G20`):
    - Arm A (`BASELINE`, pure LLM: high inference cost, 100% pass), Arm B (`VARIANT`, LLM + Execution RAG: medium cost), Arm C (`VARIANT`, promoted deterministic MCP tool + amortized R&D/eval/maintenance cost: much lower full cost, 100% pass, lower latency), Arm C-Regressed (`VARIANT`, cheaper cost but 1 `UNKNOWN` / `FAIL` → `nonInferiorityPassed: false, promoteEligible: false`!).
    - Verify `evaluateExperimentReport` confirms Arm C has `nonInferiorityPassed: true`, positive `BigInt` `netSavingsMicroUsd`, and `promoteEligible: true`, while Arm C-Regressed is blocked from promotion!
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m3-execution-rag-and-experiments.test.ts` → FAIL.
- [ ] **Step 3: Implement `packages/evolution/src/execution-rag-and-experiments.ts` and export from `packages/evolution/src/index.ts`**
- [ ] **Step 4: Run test & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m3-execution-rag-and-experiments.test.ts && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(evolution): implement live-filtered execution RAG and namespace-isolated A/B/C full-cost experiment engine"`

---

### Task 7: Control Plane M3 API (`apps/server`), CLI (`apps/cli`) & Founder Console v0.3 (`apps/console`)

**Files:**
- Modify: `apps/server/package.json` (add `@opc/evolution: workspace:*`)
- Create: `apps/server/src/evolution-routes.ts`
- Modify: `apps/server/src/app.ts` (accept optional `embeddingProvider`, `mcpGateway`, `sandboxRunner`, `codingRuntime`, `artifactStore`)
- Modify: `apps/server/src/routes.ts` (wire `registerEvolutionRoutes`)
- Modify: `apps/cli/src/cli.ts` (`opc memory {propose,rag,revoke}`, `opc capability {list,publish,quarantine}`, `opc evolution {proposals,experiments}`)
- Modify: `apps/console/src/api.ts`
- Create: `apps/console/src/components/MemoryRagTab.tsx`
- Create: `apps/console/src/components/CapabilitiesTab.tsx`
- Create: `apps/console/src/components/EvolutionLabTab.tsx`
- Modify: `apps/console/src/App.tsx`
- Modify: `apps/console/src/styles.css`
- Test: `tests/integration/m3-server-and-cli.test.ts`

**Interfaces:**
- Consumes: `@opc/evolution`, `@opc/gateway`, `@opc/kernel`, `apps/server/src/http-utils.ts` (`requireBearerIdentity`, `parseJsonBody`, `requireIdempotencyKey`, `serializeJsonSafe`).
- Produces:
  - Bearer-authenticated, Zod-validated M3 REST endpoints in `apps/server/src/evolution-routes.ts` (zero duplicated SQL; delegates strictly to `@opc/evolution` services):
    - Memory & Hybrid RAG: `POST /api/memory/propose`, `POST /api/memory/:memoryId/verify`, `POST /api/memory/:memoryId/promote`, `POST /api/memory/conflicts/:conflictId/resolve`, `POST /api/memory/lineage`, `POST /api/memory/revoke`, `POST /api/memory/query`, `POST /api/memory/rag`.
    - Capability Registry: `GET /api/capabilities`, `POST /api/capabilities/versions`, `POST /api/capabilities/versions/:versionId/evaluate`, `POST /api/capabilities/versions/:versionId/transition`, `POST /api/capabilities/:capabilityId/publish`, `POST /api/capabilities/:capabilityId/quarantine`, `GET /api/capabilities/:capabilityId/resolve`.
    - Autonomous R&D & Evolution Firewall: `POST /api/evolution/friction`, `GET /api/evolution/proposals`, `POST /api/evolution/proposals`, `POST /api/evolution/proposals/:proposalId/rd`, `POST /api/evolution/proposals/:proposalId/verify`, `POST /api/evolution/proposals/:proposalId/decide`.
    - Execution RAG & A/B/C Experiments: `POST /api/execution-rag/experiences`, `POST /api/execution-rag/query`, `GET /api/experiments`, `POST /api/experiments`, `POST /api/experiments/:experimentId/variants`, `POST /api/experiments/:experimentId/assign`, `POST /api/experiments/:experimentId/outcomes`, `POST /api/experiments/:experimentId/complete`, `GET /api/experiments/:experimentId/report`.
  - CLI subcommands (`opc memory`, `opc capability`, `opc evolution`) using the server HTTP API.
  - Founder Console v0.3 adding 3 clean tabs (**Memory & RAG**, **Capabilities & Skills**, **Evolution & A/B/C Lab**) while preserving all Phase 1–2 tabs, form state preservation, strict non-negative integer / UUID validation, and Vite production build!

- [ ] **Step 1: Write failing integration test `tests/integration/m3-server-and-cli.test.ts`**
  - Verify all M3 endpoints reject missing/invalid Bearer tokens (`401`) and invalid Zod payloads (`400`).
  - Exercise HTTP end-to-end flows: Memory propose → verify → promote → bilingual EN+ZH RAG → revoke; Capability register → evaluate → publish → quarantine; Evolution Firewall `403 FORBIDDEN` on protected path; Experiment create → variants → assign → outcomes → full-cost report (`BigInt` serialized safely as strings!).
  - Verify CLI commands (`opc memory`, `opc capability`, `opc evolution`) against live ephemeral TCP Fastify server.
  - Verify `pnpm --filter @opc/console build` succeeds cleanly.
- [ ] **Step 2: Run test to verify RED**
  - Run: `pnpm vitest run tests/integration/m3-server-and-cli.test.ts` → FAIL.
- [ ] **Step 3: Implement `apps/server/src/evolution-routes.ts`, wire `app.ts` & `routes.ts`, extend `apps/cli/src/cli.ts`, and implement Founder Console v0.3 components**
- [ ] **Step 4: Run test, console build, & typecheck to verify GREEN**
  - Run: `pnpm vitest run tests/integration/m3-server-and-cli.test.ts && pnpm --filter @opc/console build && pnpm typecheck` → PASS.
- [ ] **Step 5: Commit**
  - `git commit -m "feat(control-plane): add M3 memory/capability/evolution API routes, CLI commands, and Founder Console v0.3"`

---

### Task 8: Phase 3 End-to-End Acceptance Suite (`tests/e2e/phase-3-acceptance.test.ts` — `G18–G20`, `FT-13..17`, `FT-19`)

**Files:**
- Create: `tests/e2e/phase-3-acceptance.test.ts`

**Interfaces:**
- Consumes: Full wired Phase 1–3 monolith (`@opc/shared`, `@opc/domain`, `@opc/kernel`, `@opc/gateway`, `@opc/runtime`, `@opc/org`, `@opc/evolution`, `@opc/server`, `@opc/cli`) against real PostgreSQL 16 (`withIsolatedTestDb`), real `DockerSandboxRunner` (`python:3.11-alpine`, `networkMode: 'none'`), real `LocalArtifactStore`, real `ManagedMcpGateway`, real ephemeral TCP Fastify server, and frozen `HOLDOUT_NEWS_BATCH_V1`.
- Produces: Comprehensive 3-scenario Phase 3 E2E acceptance proof covering every Phase 3 exit gate:
  1. **Scenario 1 — Bi-Temporal Memory, Bilingual EN+ZH ACL-First Hybrid RAG (`FT-19`) & Two-Phase Source Revocation Reverse Invalidation (`FT-14`, `H10`, `COG-03`)**:
     - Proposes & verifies & promotes English + Chinese memories via HTTP API, creates a competing memory on the same `(scope_ref, fact_key)` proving conflict preservation, links a derived memory & `Skill` capability via `DERIVED_FROM`/`USES` lineage.
     - Proves unauthorized principal gets zero RAG results (zero leakage), authorized principal retrieves both EN & ZH memories via `pgvector` + FTS + exact RRF, and historical `asKnownAt` sees v1 while current time respects invalidation without fallback.
     - Revokes upstream `source_ref` → verifies synchronous tombstone, reverse lineage invalidation of derived memory AND quarantine of derived `Skill`, and immediate removal from Hybrid RAG!
  2. **Scenario 2 — Autonomous Sandboxed R&D, Trusted Change-Impact Evolution Firewall (`G18`, `FT-13`, `FT-15`), Tool/Skill Promotion & Instant Rollback (`G19`, `FT-16`)**:
     - Records repeated high-cost LLM executions on news deduplication → `detectRepetitionFriction` flags automation candidate.
     - Negative firewall attacks: (a) candidate claiming benign domain while diff touches `packages/kernel/src/bus.ts` → `403 FORBIDDEN` + durable `DENY` in `opc.audit_log`; (b) candidate touching `holdout-fixtures.ts` or `migrations/` → `403 FORBIDDEN` + durable `DENY`; (c) stale approval after `baselineHash` drift → `409 CONFLICT_CAS`.
     - Legitimate autonomous R&D: sandboxed Coding Agent (`DockerSandboxRunner`, `networkMode: 'none'`, zero host secrets) builds deterministic news-deduper script + Skill; independent QA (`VerifyStep`, `not_producer` SoD) verifies it in a **clean Docker sandbox** on label-stripped `HOLDOUT_NEWS_BATCH_V1` matching exact SHA-256 `55ce518189c9c2906ca4a894743bdd59b22aa676d05622581a0cac1011477897`; 3-domain SoD blocks collusion (`403`) then independent approver promotes (`PROMOTE`) into `CapabilityRegistry` + `ManagedMcpGateway`.
     - Next-round execution invokes the promoted deterministic MCP tool via `ManagedMcpGateway` (`0n` LLM cost!) and reproduces exact SHA-256 `55ce5181...`.
     - Canary fault triggers instant `REVOKE`/`QUARANTINE` → immediately blocks tool dispatch (`404`/`403`) AND rejects flipping the revoked version back to `ACTIVE` without a new independent evaluation!
  3. **Scenario 3 — Execution RAG Live Revocation Filter (`AC-M14`) & Namespace-Isolated A/B/C/Frozen-C Full-Cost Controlled Proof (`G20`)**:
     - Records `SUCCESS` and sanitized `FAILURE` execution experiences; proves revoked tool experiences disappear immediately from `retrieveExecutionExperiences` while active tool priors remain advisory.
     - Runs a 4-arm controlled experiment on `HOLDOUT_NEWS_BATCH_V1`:
       - Arm A (`BASELINE`, pure LLM via `AgentHarness` + `MockModelProvider`, high inference cost),
       - Arm B (`VARIANT`, LLM + Execution RAG/Skill prior, medium cost),
       - Arm C (`VARIANT`, promoted deterministic MCP tool from Scenario 2 executed in real Docker sandbox + full amortized R&D/evaluation/maintenance cost),
       - Arm Frozen-C (`VARIANT`, isolated frozen control with zero learned-tool leakage).
     - Proves namespace isolation (cross-arm write rejected `403`), frozen immutable assignments (cannot drop failed sample), exact `BigInt` full-cost report proving Arm C passes quality non-inferiority (`PASS`, `10000 bps`), achieves positive `Net Savings` (`netSavingsMicroUsd > 0n`) and lower latency, AND proves a regressed cheap arm with `UNKNOWN` verdict is rejected (`promoteEligible: false`).
     - Asserts zero orphan `opc.managed=true` Docker containers at test exit.

- [ ] **Step 1: Write `tests/e2e/phase-3-acceptance.test.ts`**
- [ ] **Step 2: Run E2E acceptance suite**
  - Run: `pnpm vitest run tests/e2e/phase-3-acceptance.test.ts` → PASS.
- [ ] **Step 3: Run full repository verification**
  - Run: `pnpm typecheck && pnpm --filter @opc/console build && pnpm test` → ALL PASS (0 errors, 0 warnings, 0 orphan containers).
- [ ] **Step 4: Commit**
  - `git commit -m "test(e2e): add Phase 3 M3 acceptance proof covering G18-G20, FT-13..17, and FT-19"`

---

## Phase 3 Exit Checklist

- [ ] `pnpm typecheck` passes (`tsc -b` + `tsc -p tsconfig.test.json --noEmit`, zero `any`).
- [ ] `pnpm --filter @opc/console build` passes with zero errors (Founder Console v0.3).
- [ ] Bare `pnpm test` passes 100% offline (all Phase 0 + Phase 1 + Phase 2 + Phase 3 unit, integration, and E2E suites) with zero warnings and zero orphan Docker containers.
- [ ] All M3 gates verified by live PG16 + Docker tests: `G18` (Evolution Firewall + 3-domain SoD + sandboxed Coding Agent), `G19` (8-kind Capability Registry + Skill/Tool promotion + version pinning + instant quarantine/non-resurrection), `G20` (Namespace-isolated A/B/C/Frozen-C full-cost `BigInt` proof on `HOLDOUT_NEWS_BATCH_V1`), `FT-13` (protected-path diff attack blocked + durable `DENY` audit), `FT-14` / `H10` (bi-temporal anti-fallback + two-phase source revocation reverse invalidation), `FT-15` (`baselineHash` drift invalidates stale approval), `FT-16` (revoked tool immediately fenced & non-resurrectable), `FT-17` / `AC-M14` (Execution RAG live revocation filtering & sanitized failure retention), `FT-19` (bilingual EN+ZH ACL-first Hybrid RAG with `pgvector` + FTS + exact RRF).
- [ ] Frozen 18 `CoreCommandName` catalog unchanged; `packages/runtime` still has zero `pg`/`@opc/kernel` imports; zero RLS enabled in Phase 3; every new table carries `company_id UUID NOT NULL` + composite tenant FKs.
