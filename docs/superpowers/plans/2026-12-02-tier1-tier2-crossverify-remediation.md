# OPC OS Tier 1 & Tier 2 CrossVerify Full Remediation Plan (All 22 HIGH + 1 LOW)

> **Goal**: Close every verified finding across all 4 independent CrossVerify audits (`aud_e1d3b3f27ab5258b`, `aud_d252b0f45fb4073c`, `aud_0c5a133179a22033`, `aud_7c4993a9cd64df03`) covering Tier 1 (M0–M4) and Tier 2 (M5–M7) at `main` `756e189`, bringing the codebase into full conformance with `docs/superpowers/specs/2026-11-30-opc-os-master-design.md` and Phase 0–7 plans, then re-verifying all 4 audits to `PASS` via `verify_reverify`.

## Architectural Guardrails (Hard Invariants)
- **Frozen 18 Core Commands**: `packages/domain/src/commands.ts` (`CORE_COMMAND_NAMES` / `CoreCommandName`) remains strictly frozen and untouched:
  `BootstrapCompany`, `SetQuotaPolicy`, `StopCompany`, `RearmCompany`, `CreateTask`, `TransitionTask`, `ClaimStep`, `SubmitStepOutcome`, `VerifyStep`, `PrepareAction`, `ApproveAction`, `CommitAction`, `ReconcileFact`, `SettleUsage`, `RouteOrgRequest`, `ManageAgentLifecycle`, `PublishCapability`, `QueryAuthorizedView`.
  All command-policy references in this plan use exclusively these 18 canonical command names.
- **Module Dependency DAG**:
  - `@opc/domain`: zero `node:*` imports, pure deterministic TypeScript.
  - `@opc/runtime`: zero `pg`, zero `@opc/kernel`, and **type-only** `@opc/gateway` imports (zero runtime value imports from `@opc/gateway`).
  - `apps/server`: composes `@opc/runtime`, `@opc/gateway`, `@opc/kernel`, `@opc/org`, `@opc/evolution`, `@opc/operations`, `@opc/domain`, `@opc/shared` per Master Design §3.
- **Migrations**: Existing `migrations/0000`–`0007` files remain completely untouched (SHA-256 checksums preserved). All additive hardening DDL lives in a single idempotent `migrations/0008_tier1_tier2_hardening.sql` with composite tenant-scoped FKs referencing real existing/newly-added unique constraints, `bigint` MicroUsd, immutable fact triggers, and **zero PostgreSQL RLS** (reserved for Phase 8 / M8).
- **Branching Discipline**: Developed in 4 sequential batches on feature branch `fix/tier1-tier2-crossverify-remediation` branched from `main` `756e189`.

---

## Additive Schema Design (`migrations/0008_tier1_tier2_hardening.sql`)
All DDL is 100% idempotent (`IF NOT EXISTS` / `DO $$` guard blocks), upgrade-safe over populated `0000`–`0007` databases, and tenant-scoped (`company_id uuid NOT NULL REFERENCES opc.company(id)`):

1. **DR Rearm Cycle State on `opc.company_guard` and `opc.recovery_drill`** (`§2.1`, `§2.2`):
   - `ALTER TABLE opc.company_guard ADD COLUMN IF NOT EXISTS requires_dr_rearm boolean NOT NULL DEFAULT false;`
   - `ALTER TABLE opc.company_guard ADD COLUMN IF NOT EXISTS dr_required_recovery_epoch bigint NULL CHECK (dr_required_recovery_epoch IS NULL OR dr_required_recovery_epoch >= 0);`
   - `ALTER TABLE opc.recovery_drill ADD COLUMN IF NOT EXISTS stop_epoch_at_drill bigint NOT NULL DEFAULT 0 CHECK (stop_epoch_at_drill >= 0);`
   - `ALTER TABLE opc.recovery_drill ADD COLUMN IF NOT EXISTS restore_verified boolean NOT NULL DEFAULT false;`
   - `ALTER TABLE opc.recovery_drill ADD COLUMN IF NOT EXISTS restored_target_digest text NULL CHECK (restored_target_digest IS NULL OR restored_target_digest ~ '^[0-9a-f]{64}$');`
2. **Uniform Business Scope Columns on `opc.task` and `opc.usage_entry`** (`§3.1`):
   - `ALTER TABLE opc.task ADD COLUMN IF NOT EXISTS business_scope text NULL CHECK (business_scope IS NULL OR btrim(business_scope, E' \t\r\n') <> '');`
   - `ALTER TABLE opc.usage_entry ADD COLUMN IF NOT EXISTS business_scope text NULL CHECK (business_scope IS NULL OR btrim(business_scope, E' \t\r\n') <> '');`
   - Indexes: `idx_task_company_business_scope ON opc.task (company_id, business_scope, created_at)` and `idx_usage_entry_company_business_scope ON opc.usage_entry (company_id, business_scope, created_at)`.
3. **Experiment Arm Execution Provenance (`opc.experiment_arm_execution` + `opc.experiment_outcome.execution_id`)** (`§2.5`):
   - Add missing composite unique constraint on `opc.experiment_variant` (via idempotent `DO $$` check):
     `ALTER TABLE opc.experiment_variant ADD CONSTRAINT uq_experiment_variant_company_exp_id_ns UNIQUE (company_id, experiment_id, id, namespace_key);`
   - Create immutable table `opc.experiment_arm_execution`:
     - Columns: `id uuid PRIMARY KEY`, `company_id uuid NOT NULL`, `experiment_id uuid NOT NULL`, `variant_id uuid NOT NULL`, `assignment_id uuid NOT NULL`, `namespace_key text NOT NULL`, `pinned_capability_version_id uuid NULL`, `output_sha256 text NOT NULL CHECK (output_sha256 ~ '^[0-9a-f]{64}$')`, `direct_inference_micro_usd bigint NOT NULL CHECK (>= 0)`, `embedding_micro_usd bigint NOT NULL CHECK (>= 0)`, `tool_sandbox_micro_usd bigint NOT NULL CHECK (>= 0)`, `retry_failure_micro_usd bigint NOT NULL CHECK (>= 0)`, `verification_micro_usd bigint NOT NULL CHECK (>= 0)`, `duration_ms integer NOT NULL CHECK (>= 0)`, `executed_by_principal_id uuid NOT NULL`, `execution_digest text NOT NULL CHECK (execution_digest ~ '^[0-9a-f]{64}$')`, `recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
     - Keys & FKs:
       - `UNIQUE (company_id, id)`
       - `UNIQUE (company_id, experiment_id, variant_id, assignment_id, id)`
       - `FOREIGN KEY (company_id, experiment_id, variant_id, assignment_id) REFERENCES opc.experiment_assignment(company_id, experiment_id, variant_id, id)`
       - `FOREIGN KEY (company_id, experiment_id, variant_id, namespace_key) REFERENCES opc.experiment_variant(company_id, experiment_id, id, namespace_key)`
       - `FOREIGN KEY (company_id, executed_by_principal_id) REFERENCES opc.principal(company_id, id)`
       - `BEFORE UPDATE OR DELETE` trigger -> `opc.protect_immutable_fact()`.
   - Add `ALTER TABLE opc.experiment_outcome ADD COLUMN IF NOT EXISTS execution_id uuid NULL;` with composite FK `(company_id, experiment_id, variant_id, assignment_id, execution_id) REFERENCES opc.experiment_arm_execution(company_id, experiment_id, variant_id, assignment_id, id)`.
4. **Authoritative Routing Feedback Observations (`opc.routing_feedback_observation`)** (`§3.3`):
   - Immutable table keyed by `id uuid PRIMARY KEY`, `company_id uuid NOT NULL`, `policy_id uuid NOT NULL`, `profile_key text NOT NULL`, `domain text NOT NULL`, `provider_account_id uuid NOT NULL`, `provider_version_tag text NOT NULL`, `step_result_id uuid NULL`, `experiment_outcome_id uuid NULL`, `outcome text NOT NULL CHECK (outcome IN ('PASS', 'FAIL', 'UNKNOWN'))`, `net_gain_bps integer NOT NULL`, `observed_cost_micro_usd bigint NOT NULL CHECK (>= 0)`, `recorded_by_principal_id uuid NOT NULL`, `recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
   - Anti-fabrication & anti-double-count constraints:
     - `CHECK ((step_result_id IS NOT NULL) <> (experiment_outcome_id IS NOT NULL))` (every observation MUST bind to exactly one real persisted execution outcome!)
     - Partial unique indexes `uq_routing_feedback_step_result ON opc.routing_feedback_observation (company_id, policy_id, step_result_id) WHERE step_result_id IS NOT NULL` and `uq_routing_feedback_exp_outcome ON opc.routing_feedback_observation (company_id, policy_id, experiment_outcome_id) WHERE experiment_outcome_id IS NOT NULL`.
     - FKs to `opc.routing_weight_policy(company_id, id)`, `opc.provider_account(company_id, id)`, `opc.step_result(company_id, id)`, `opc.experiment_outcome(company_id, id)`, `opc.principal(company_id, id)`.
     - Trigger forbidding `agent` recorders + immutable trigger `opc.protect_immutable_fact()`.
   - Also add `ALTER TABLE opc.provider_account ADD COLUMN IF NOT EXISTS provider_version_tag text NOT NULL DEFAULT 'v1' CHECK (btrim(provider_version_tag, E' \t\r\n') <> '');` so provider versions live authoritatively in PG16.
5. **Verified Compute Termination Evidence (`opc.compute_termination_evidence`)** (`§3.6`):
   - Immutable table: `id uuid PRIMARY KEY`, `company_id uuid NOT NULL`, `lease_id uuid NOT NULL`, `node_id uuid NULL`, `lease_epoch bigint NOT NULL CHECK (lease_epoch >= 1)`, `verifier_source text NOT NULL CHECK (btrim(verifier_source) <> '')`, `exit_evidence_hash text NOT NULL CHECK (exit_evidence_hash ~ '^[0-9a-f]{64}$')`, `verified_stopped boolean NOT NULL CHECK (verified_stopped = true)`, `verified_by_principal_id uuid NOT NULL`, `recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
   - Composite FKs to `opc.compute_lease(company_id, id)` and `opc.principal(company_id, id)`, trigger forbidding `agent` verifiers, and `opc.protect_immutable_fact()`.
6. **Authoritative M7 Scope Baselines (`opc.system_scope_baseline`)** (`§4.4`):
   - Composite tenant primary key: `PRIMARY KEY (company_id, scope_ref)` (so multiple tenants can independently own the same `scope_ref`!).
   - Columns: `company_id uuid NOT NULL REFERENCES opc.company(id)`, `scope_ref text NOT NULL CHECK (btrim(scope_ref) <> '')`, `current_baseline_hash text NOT NULL CHECK (current_baseline_hash ~ '^[0-9a-f]{64}$')`, `active_proposal_id uuid NULL`, `active_release_ref text NOT NULL CHECK (btrim(active_release_ref) <> '')`, `previous_baseline_hash text NULL CHECK (previous_baseline_hash IS NULL OR previous_baseline_hash ~ '^[0-9a-f]{64}$')`, `previous_release_ref text NULL`, `registered_by_principal_id uuid NOT NULL`, `version bigint NOT NULL DEFAULT 1 CHECK (version >= 1)`, `created_at timestamptz NOT NULL DEFAULT clock_timestamp()`, `updated_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
   - FKs: `(company_id, active_proposal_id) REFERENCES opc.system_change_proposal(company_id, id)` and `(company_id, registered_by_principal_id) REFERENCES opc.principal(company_id, id)`.
   - Trigger preventing `DELETE` and preventing `version` decrease.
7. **Candidate-Bound Combined Regression Attestation (`opc.combined_regression_attestation`)** (`§4.5`):
   - Immutable table: `id uuid PRIMARY KEY`, `company_id uuid NOT NULL`, `mutex_group text NOT NULL CHECK (btrim(mutex_group) <> '')`, `covered_proposals_json jsonb NOT NULL CHECK (jsonb_typeof(covered_proposals_json) = 'array' AND jsonb_array_length(covered_proposals_json) >= 2)`, `sandbox_image_digest text NOT NULL`, `network_mode text NOT NULL CHECK (network_mode = 'none')`, `prod_creds_present boolean NOT NULL CHECK (prod_creds_present = false)`, `firewall_passed boolean NOT NULL CHECK (firewall_passed = true)`, `sample_size integer NOT NULL CHECK (sample_size > 0)`, `observed_passes integer NOT NULL CHECK (observed_passes > 0 AND observed_passes <= sample_size)`, `unknown_count integer NOT NULL CHECK (unknown_count = 0)`, `verdict text NOT NULL CHECK (verdict = 'PASS')`, `ci_receipt_digest text NOT NULL CHECK (ci_receipt_digest ~ '^[0-9a-f]{64}$')`, `verifier_principal_id uuid NOT NULL`, `attestation_digest text NOT NULL CHECK (attestation_digest ~ '^[0-9a-f]{64}$')`, `recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
   - Trigger forbidding `agent` verifier + immutable trigger `opc.protect_immutable_fact()`.
8. **Authoritative Full-Cost Measurements (`opc.cost_measurement_record`)** (`§4.7`):
   - Immutable table supporting BOTH `BASELINE` and `CANDIDATE` measurements on comparable workload units:
     - `id uuid PRIMARY KEY`, `company_id uuid NOT NULL`, `role text NOT NULL CHECK (role IN ('BASELINE', 'CANDIDATE'))`, `scope_ref text NOT NULL`, `target_hash text NOT NULL CHECK (target_hash ~ '^[0-9a-f]{64}$')`, `proposal_id uuid NULL`, `workload_unit_key text NOT NULL CHECK (btrim(workload_unit_key) <> '')`, `sample_size integer NOT NULL CHECK (sample_size >= 1)`, `observation_window_seconds integer NOT NULL CHECK (observation_window_seconds >= 1)`, `source_kind text NOT NULL CHECK (source_kind IN ('MEASURED_LEDGER', 'EXPERIMENT_OUTCOME', 'HUMAN_FROZEN_BASELINE'))`, `direct_execution_micro_usd bigint NOT NULL CHECK (>= 0)`, `maintenance_micro_usd bigint NOT NULL CHECK (>= 0)`, `human_minutes integer NOT NULL CHECK (>= 0)`, `human_minutes_cost_micro_usd bigint NOT NULL CHECK (>= 0)`, `full_cost_micro_usd bigint NOT NULL CHECK (full_cost_micro_usd = direct_execution_micro_usd + maintenance_micro_usd + human_minutes_cost_micro_usd)`, `evidence_refs_json jsonb NOT NULL CHECK (jsonb_typeof(evidence_refs_json) = 'array' AND jsonb_array_length(evidence_refs_json) >= 1)`, `measurement_digest text NOT NULL CHECK (measurement_digest ~ '^[0-9a-f]{64}$')`, `recorded_by_principal_id uuid NOT NULL`, `recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()`.
     - `CHECK (role <> 'CANDIDATE' OR proposal_id IS NOT NULL)` and `CHECK (role <> 'CANDIDATE' OR source_kind <> 'HUMAN_FROZEN_BASELINE')` (candidates must be measured from ledger or experiment outcomes, never arbitrary human-asserted estimates!).
     - Composite FKs to `opc.system_change_proposal(company_id, id)` and `opc.principal(company_id, id)`, trigger forbidding `agent` recorder, and `opc.protect_immutable_fact()`.
   - **Migration Upgrade Verification**: Dedicated test applies `0000`–`0007`, seeds populated data across two companies sharing identical `scope_ref` values, applies `0008`, re-applies `0008` idempotently, and asserts zero RLS statements.

---

## Batch 1 — Tier 1 M0–M2 (`aud_e1d3b3f27ab5258b`)

### 1.1 `@opc/runtime` Port-Only Boundary (`B1 F-004` LOW)
- **File**: `packages/runtime/src/index.ts`
- **Fix**: Remove runtime value import `GATEWAY_PACKAGE_VERSION` from `@opc/gateway`; define `RUNTIME_PACKAGE_VERSION = `${OPC_PHASE_ZERO_VERSION}/${DOMAIN_CONTRACT_VERSION}` as const`.
- **Verification**: Unit test scanning `packages/runtime/src/**/*.ts` verifying zero non-type imports from `@opc/gateway` and zero imports from `@opc/kernel` or `pg`.

### 1.2 Cross-Org Result Release Sender-to-Target Binding (`B1 F-002` HIGH)
- **File**: `packages/org/src/lca-router.ts` (`releaseRoutedResult`)
- **Fix**: Immediately after `lockActiveLatestOrgRouteForUpdate` and resolving `targetOrgId` / `targetOrgNode`:
  - Verify `tx.actor` is bound to `targetOrgId`:
    1. `tx.actor.orgId !== null` and `tx.actor.orgId` equals `targetOrgId` or is a descendant of `targetOrgId` in the locked org `tree`; OR
    2. `targetOrgNode.ownerPrincipalId === tx.actor.principalId`.
  - On mismatch, assign the existing post-rollback `deniedAuditEntry` variable (persisted AFTER rollback via `bus.recordDeniedAudit(deniedAuditEntry)` at `packages/kernel/src/bus.ts:432`, matching `lca-router.ts:2157`) with `operation: 'RouteOrgRequest'`, `targetType: 'org_route_record'`, `targetId: latestRow.id`, `reason: 'Authenticated sender is not bound to routed target organization'`, then throw `OpcError('FORBIDDEN', ...)`.
- **Verification**: Negative E2E & unit tests proving an unrelated same-company principal in another org (holding `org.request.route`) receives `403 FORBIDDEN`, a persisted `DENY` row exists in `opc.audit_log` AFTER transaction rollback, route remains `ROUTED`, and task does NOT advance to `VERIFYING`.

### 1.3 Production Monolith Wiring in `apps/server` (`B1 F-001`, `B2 F-003`, `B4 F-001` HIGH)
- **Files**:
  - `packages/kernel/src/services/quota-queue.ts`: export transactional `promoteQueuedTickets(pool, companyId)` that opens `withTransaction`, acquires canonical locks (`lockCompanyGuard` -> `lockQuotaPolicyForUpdate` -> `lockProviderAccountsAndRules`), invokes the existing `grantEligibleQueuedTicketsInTx` (`quota-queue.ts:832`) while respecting company stop + continuity degradation tier, appends emitted events via `appendOutboxEvent`, and commits.
  - `apps/server/package.json` & `apps/server/tsconfig.json`: add `@opc/runtime` workspace dependency and project reference.
  - `apps/server/src/background-runtime.ts` (new): `OpcServerBackgroundRuntime` with single-flight, error-isolated loops (`start()`, `stop()`, deterministic `tick()`):
    1. **Durable Wait Waker**: queries active non-stopped companies with `PENDING` `opc.wait_registration` rows and runs `wakeDueWaits(pool, companyId)`.
    2. **Task Execution Worker (`AgentHarness`)**: queries active non-stopped companies (whose strictest continuity tier is NOT `SAFE_STOP` / `READ_ONLY`) for `READY` steps belonging to `READY`/`RUNNING` tasks; claims and executes them via `AgentHarness` wired with a production `createKernelRuntimePort` (backed by `CommandBus` + `pool`), configured `ModelGatewayPort` (`HttpModelGateway` from `OPC_MODEL_BASE_URL` or injected `modelGateway`), `ManagedMcpGateway`, and `LocalArtifactStore` (consulting `CanaryRuntimeRouter` for self-R&D managed scopes per §4.6).
    3. **Durable Queue Promoter**: queries active non-stopped companies with `QUEUED` or expired `RESERVED` `opc.agent_request_ticket` rows and calls `promoteQueuedTickets(pool, companyId)`.
    4. **Durable Outbox Webhook Consumer**: reuses existing `opc.event_subscription` (`readEvents` + `ackEvents` in `packages/kernel/src/services/events.ts`). For each active `opc.event_subscription` with `purpose = 'system.webhook_outbox'` (configured via `configureEventSubscription`), calls `readEvents(bus, ...)` to read unacked `opc.outbox_event` rows, sends each via `WebhookNotificationAdapter.notify(...)` carrying deterministic idempotency/dedup key `event.eventId` (`X-OPC-Event-Id`), and calls `ackEvents(bus, { ackedSeq })` **strictly AFTER** confirmed HTTP 2xx delivery (at-least-once delivery; failed delivery leaves `acked_seq` unchanged so restart/next tick retries cleanly without skipping!).
  - `apps/server/src/app.ts`: accept optional `modelGateway` and `backgroundRuntime` config on `CreateOpcServerDeps`, attach `stop()` to Fastify `onClose`.
  - `apps/server/src/index.ts`: extract `createProductionServerDepsFromEnv(env)` used by `startServerFromEnv()`, wiring by default:
    - `LocalArtifactStore`
    - `DockerSandboxRunner` (unless `OPC_DISABLE_DOCKER=1`)
    - `SandboxedCodingRuntimeAdapter` (backed by `DockerSandboxRunner` -> unblocks M3 `/api/evolution/.../rd` & `/verify`)
    - `ManagedMcpGateway` (with sandbox script tool)
    - M7 `stagingPatchRunner` & `stagingCiVerifier` (backed by `DockerSandboxRunner` -> unblocks M7 `/api/self-rd/.../build` & `/verify`)
    - `HttpModelGateway` when `OPC_MODEL_BASE_URL` is configured
    - `OpcServerBackgroundRuntime` auto-started and cleanly closed on `SIGINT`/`SIGTERM`.
- **Verification**: Real PG16 + HTTP loopback E2E tests proving:
  1. `createProductionServerDepsFromEnv` wires `sandboxRunner`, `codingRuntime`, `stagingPatchRunner`, `stagingCiVerifier`, and background workers;
  2. Server background loop automatically wakes due TIMER/EVENT waits and executes a `READY` task via `AgentHarness` with zero manual test harness calls;
  3. Server background loop promotes an eligible `QUEUED` gateway ticket via `promoteQueuedTickets`;
  4. Outbox webhook consumer does NOT advance `acked_seq` when webhook returns 500, and delivers + advances `acked_seq` once webhook recovers (surviving worker restart);
  5. M3 & M7 staging/CI HTTP endpoints succeed on the production-wired server.

---

## Batch 2 — Tier 1 M3–M4 (`aud_d252b0f45fb4073c`)

### 2.1 `rearmCompany` Enforces DR Verdict, Verified Inventory & Explicit Cycle State (`B2 F-001` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/kernel/src/repositories/guard.ts`, `packages/kernel/src/services/governance.ts`, `packages/operations/src/replay-and-recovery.ts`
- **Fix**:
  - Track DR-rearm requirement explicitly on `opc.company_guard` (`requires_dr_rearm`, `dr_required_recovery_epoch`) instead of guessing from `recovery_epoch = 0`:
    - When `executeDisasterRecoveryDrill` records a drill on the company (whether `KEEP_STOPPED` or `REARM_CANDIDATE`), it atomically sets `company_guard.requires_dr_rearm = true`, `company_guard.dr_required_recovery_epoch = new_recovery_epoch`, and stores `stop_epoch_at_drill = tx.guard.stopEpoch` on `opc.recovery_drill`.
    - Inside `rearmCompany` (under `company_guard FOR UPDATE`):
      1. If `tx.guard.requiresDrRearm === true` OR `reconciliationInventoryRef !== null`:
         - Require `expectedRecoveryEpoch !== undefined` and `expectedRecoveryEpoch === tx.guard.recoveryEpoch` (and if `dr_required_recovery_epoch !== null`, match it).
         - Query the **latest** `opc.recovery_drill` for `(tx.companyId, new_recovery_epoch = tx.guard.recoveryEpoch)` (`ORDER BY created_at DESC, id DESC LIMIT 1`).
         - Require that latest drill exists, has `verdict === 'REARM_CANDIDATE'`, `restore_verified === true`, and `reconciliation_inventory_ref === reconciliationInventoryRef`! If latest drill is `KEEP_STOPPED` or inventory is missing/mismatched -> throw `CONFLICT_CAS`/`FORBIDDEN`!
      2. Upon successful rearm, atomically update `company_guard` setting `stopped = false, stop_epoch = stop_epoch + 1, recovery_epoch = recovery_epoch + 1, requires_dr_rearm = false, dr_required_recovery_epoch = NULL`.
      3. Ordinary operational stop -> rearm cycles (even AFTER a prior DR cycle incremented `recovery_epoch > 0`) have `requires_dr_rearm = false` and succeed cleanly with `expectedStopEpoch` CAS.
- **Verification**: Tests covering (a) repeated ordinary stop/rearm cycles, (b) ordinary stop/rearm AFTER a completed DR cycle, (c) rejection after `KEEP_STOPPED` drill, (d) rejection with missing `expectedRecoveryEpoch` or missing/fake `reconciliationInventoryRef` after DR drill, and (e) success only with matching `REARM_CANDIDATE` inventory.

### 2.2 Independent Disaster Recovery Restore & Crash-Safe Epoch Handover Protocol (`B2 F-002` HIGH)
- **Files**: `packages/operations/src/replay-and-recovery.ts`, `packages/operations/src/index.ts`, `apps/server/src/operations-routes.ts`
- **Fix**:
  1. **Consistent Dependency-Closed Backup Bundle (`createBackupSnapshot`)**:
     - Run inside a `REPEATABLE READ` snapshot transaction (`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ`) so all exported tables share one consistent PostgreSQL MVCC snapshot!
     - Export a **dependency-closed topological row dump** for `company_id` across ALL `opc.*` tables populated for that tenant (discovering FK order dynamically from `pg_constraint` over schema `opc` so every referenced parent row — `company`, `company_guard`, `organization`, `principal`, `grant_record`, `api_token`, `budget_account`, `envelope`, `task`, `step`, `run`, `lease`, `artifact_version`, `memory_identity`, `memory_revision`, `memory_revocation`, commercial/operations tables, and all 6 mandatory feeds — is captured in FK-valid topological order with canonical SHA-256 digest per table!).
     - Copy/embed byte-verified artifact payloads from the source `LocalArtifactStore` for every tenant `opc.artifact_version` row into the backup bundle stored in `LocalArtifactStore`.
  2. **Independent External Epoch Anchor (`ExternalRecoveryEpochAnchorPort` + `FileExternalEpochAnchor`)**:
     - Out-of-band file-backed monotonic epoch anchor stored outside PostgreSQL using atomic `write temp -> fsync -> rename` with SHA-256 checksum envelope (`readAnchorEpoch(companyId)` / `advanceAnchorEpoch(companyId, minNextEpoch)`).
  3. **Strict 4-Step Crash-Safe Handover Protocol (`executeDisasterRecoveryDrill`)**:
     - **Step 1 (Fence Source Site)**: On the source pool, lock `company_guard`, ensure `stopped = true`, fence all active `opc.lease` rows (`active = false, revoked = true`), revoke active agent `opc.api_token` rows, and snapshot any **post-backup `opc.memory_revocation` tombstones** (`created_at > backup.created_at`). The source site remains **permanently stopped and fenced**!
     - **Step 2 (Write-Ahead External Anchor Advance)**: Read `anchorEpoch` from `ExternalRecoveryEpochAnchorPort`; compute `targetRecoveryEpoch = max(source.recovery_epoch, backup.recovery_epoch, anchorEpoch) + 1`; durably write `targetRecoveryEpoch` to `ExternalRecoveryEpochAnchorPort` BEFORE touching the target database (crash after Step 2 leaves anchor >= DB epoch, safe on retry).
     - **Step 3 (Independent Target Database & Artifact Store Restore)**:
       - Restore into an **independent empty PostgreSQL database** (`restoreTargetPool`, or auto-provisioned ephemeral DB on PG server when `createRestoreTarget` is configured) AND an **independent empty `LocalArtifactStore` directory** (`restoreArtifactStore`).
       - Apply migrations `0000`–`0008` to the fresh target DB; restore all topological tenant rows inside one transaction (disabling/deferring only non-tenant self-reference ordering via topological sort, keeping all FKs & immutable triggers intact); replay all post-backup `opc.memory_revocation` tombstones onto the restored target DB so revoked memories NEVER resurrect; write & verify SHA-256 of every restored artifact blob into `restoreArtifactStore`.
       - Recompute all 6 mandatory feed digests directly on the **restored target database** (`restoreTargetPool`), verify artifact integrity on `restoreArtifactStore`, verify post-backup tombstones exist and hide revoked memory in the restored target DB (`currentPolicyVerified`), and set `opc.company_guard` in the **restored target DB** to `stopped = true, recovery_epoch = targetRecoveryEpoch, requires_dr_rearm = true, dr_required_recovery_epoch = targetRecoveryEpoch`.
     - **Step 4 (Record Verified Drill & Rearm Target Only)**:
       - Persist immutable `opc.recovery_drill` (`restore_verified = true`, `restored_target_digest`, `external_anchor_epoch = targetRecoveryEpoch`, `new_recovery_epoch = targetRecoveryEpoch`, `verdict = 'REARM_CANDIDATE'` iff all 7 guards + 6 feeds + restore succeeded, else `'KEEP_STOPPED'`) in the restored target DB (and record corresponding drill audit in source DB while keeping source DB stopped).
       - If no independent `restoreTargetPool` + `restoreArtifactStore` + `ExternalRecoveryEpochAnchorPort` is supplied/verified -> `restoreVerified = false`, `objectsVerified = false`, `verdict = 'KEEP_STOPPED'`!
- **Verification**: Real PG16 E2E test backing up a populated tenant (including memory, tasks, artifacts, commercial facts) -> revoking a memory post-backup -> running `executeDisasterRecoveryDrill` with `FileExternalEpochAnchor` restoring into a brand-new empty PG16 database + brand-new artifact folder -> verifying: (a) restored DB has all rows + post-backup tombstone hiding the revoked memory, (b) old source site remains stopped & fenced, (c) crash-retry after anchor advance succeeds cleanly, and (d) rearming the **restored target DB** succeeds ONLY with `targetRecoveryEpoch` + verified inventory ref!

### 2.3 Offline Replay Fail-Closed on Missing Fixtures (`B2 F-004` HIGH)
- **File**: `packages/operations/src/replay-and-recovery.ts` (`runOfflineReplayDebug`)
- **Fix**:
  - Authoritative `observedCalls` ALWAYS comes strictly from `dbObservedCalls` read from PostgreSQL (remove `input.observedCalls ?? dbObservedCalls`; reject caller-supplied `observedCalls` if passed).
  - Remove `input.expectedFixtureCalls ?? observedCalls` self-comparison! When `input.expectedFixtureCalls === undefined`, fail closed with `traceVerification = { matched: false, code: 'MISSING_FIXTURE', divergenceIndex: 0, reason: 'expectedFixtureCalls is required for deterministic offline replay' }` and `allowed = false`.
- **Verification**: Negative test omitting `expectedFixtureCalls` -> `allowed = false`, `matched = false` (`MISSING_FIXTURE`); negative test passing spoofed `observedCalls` -> rejected.

### 2.4 M3 Evolution Release Authoritative Baseline Drift Detection (`B2 F-005` HIGH)
- **File**: `packages/evolution/src/evolution-pipeline.ts`
- **Fix**:
  - Compute authoritative live capability baseline hash in PostgreSQL from `opc.capability_head` joined with active `opc.capability_version.content_hash` (or canonical empty-head digest `sha256('capability_head:empty:' + slug)` when no active version exists yet).
  - On `createEvolutionProposal`: verify/bind `baseline_hash` to the authoritative live head hash.
  - On `publishEvolutionReleaseDecision` (`CANARY`/`PROMOTE`): lock `opc.capability_head` `FOR UPDATE`, compute the live authoritative baseline hash from PG16, and require BOTH `liveBaselineHash === row.baseline_hash` AND (if caller supplied `currentBaselineHash`) `currentBaselineHash === liveBaselineHash`.
- **Verification**: Negative test creating P1 and P2 against H0 -> promoting P1 (advancing `capability_head` to H1) -> attempting to promote P2 while passing stale `currentBaselineHash: H0` -> rejected with `CONFLICT_CAS`.

### 2.5 M3 Experiment Outcome Provenance Binding & Production HTTP Flow (`B2 F-006` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/evolution/src/execution-rag-and-experiments.ts`, `apps/server/src/evolution-routes.ts`
- **Fix**:
  - Implement `executeExperimentAssignment` (and expose `POST /api/experiments/:experimentId/assignments/:assignmentId/execute` in `apps/server/src/evolution-routes.ts`):
    - Executes the assignment inside the variant's isolated `namespace_key` and pinned `capability_version_id` (using isolated arm gateway/runtime execution), computes authoritative `output_sha256` and exact measured costs, and persists an immutable `opc.experiment_arm_execution` row bound by composite FKs to `opc.experiment_assignment` and `opc.experiment_variant(company_id, experiment_id, id, namespace_key)`.
  - Update `recordExperimentOutcome` AND `POST /api/experiments/:experimentId/outcomes` (`apps/server/src/evolution-routes.ts:1435`):
    - Require `executionId`; load and verify `opc.experiment_arm_execution` for `(tx.companyId, targetExpId, targetVarId, targetAssignId, executionId)`!
    - Verify `execRow.namespace_key === varRow.namespace_key` and `execRow.pinned_capability_version_id === varRow.capability_version_id`; derive `outputSha256` and measured costs authoritatively from `execRow` (rejecting mismatched values or cross-arm `executionId` with `FORBIDDEN` + post-rollback `DENY` audit!).
  - In `getExperimentReport`: filter/flag legacy pre-0008 `opc.experiment_outcome` rows with `execution_id IS NULL` as `unverifiedLegacyCount` and refuse passing/promotion verdicts when unprovenanced rows are present.
- **Verification**: Production HTTP E2E test executing assignments via `POST .../execute` and recording outcomes via `POST .../outcomes` with `executionId`; negative tests for cross-arm `executionId`, spoofed costs, and legacy unprovenanced outcomes.

---

## Batch 3 — Tier 2 M5–M6 (`aud_0c5a133179a22033`)

### 3.1 M5 SLO Eligibility Uniform `business_scope` Filtering (`B3 F-003` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/kernel/src/services/tasks.ts`, `packages/kernel/src/services/budget.ts`, `packages/operations/src/maturity-ops.ts`
- **Fix**:
  - Add optional `businessScope` on `CreateTask` (`opc.task.business_scope`) and `SettleUsage` (`opc.usage_entry.business_scope`):
    - On `SettleUsage`, when `taskId` is present: if `input.businessScope` is provided AND `task.business_scope` is set AND they conflict -> throw `VALIDATION_ERROR`! Otherwise inherit `task.business_scope` (falling back to `organization.name` of `task.org_id`).
  - Use ONE identical SQL scope predicate across ALL 4 SLO feeds (`opc.run`, `opc.dispatch_attempt`, `opc.agent_request_ticket`, `opc.usage_entry`) when `window.businessScope !== '*'`:
    - `COALESCE(t.business_scope, o.name)` for task-linked rows (`LEFT JOIN opc.task t` + `LEFT JOIN opc.organization o ON o.company_id = t.company_id AND o.id = t.org_id`), and `u.business_scope` for standalone `usage_entry` rows where `u.task_id IS NULL`. Never read unverified `metadata_json->>'businessScope'`.
- **Verification**: Tests covering (a) two distinct scopes in the same window (zero cross-scope leakage), (b) legacy tasks with `business_scope IS NULL` matching consistently by `organization.name` across BOTH runs and usage, (c) standalone unbound usage excluded from scoped windows, and (d) conflicting `SettleUsage.businessScope` vs `task.business_scope` rejected.

### 3.2 M5 Live Continuity Enforcement Across All Transitions & Quota Paths (`B3 F-002` HIGH)
- **Files**: `packages/kernel/src/bus.ts`, `packages/kernel/src/services/quota-queue.ts`, `packages/operations/src/continuity-drills.ts`
- **Fix**:
  1. **Unified Atomic `SAFE_STOP` Enforcement Across BOTH Paths**:
     - Extract `enforceSafeStopGuardInTx(client, companyId, nowIso)` setting `opc.company_guard.stopped = true, stop_epoch = stop_epoch + 1` and fencing all active `opc.lease` rows (`active = false, revoked = true`).
     - Invoke `enforceSafeStopGuardInTx` inside BOTH `executeProviderContinuityDrill` AND `transitionDegradationTier` (`continuity-drills.ts:1404`) whenever `nextTier === 'SAFE_STOP'`!
  2. **Kernel `CommandBus.execute` Enforcement (Exact Frozen 18 Command Catalog)**:
     - Inside `CommandBus.execute`'s locked `company_guard` transaction, query the strictest active `degradation_tier` in `opc.provider_continuity_plan` for `company_id`:
       - `SAFE_STOP`: treat identically to `guard.stopped = true` under `COMMAND_POLICY_REGISTRY` (allowing only `QueryAuthorizedView`, `StopCompany`, `RearmCompany`, `ReconcileFact`, `SettleUsage`).
       - `READ_ONLY`: allow ONLY `QueryAuthorizedView`, `StopCompany`, `RearmCompany`, `ReconcileFact`, `SettleUsage`, plus `RouteOrgRequest` exclusively when `payload.action === 'transition_degradation_tier'` (for human/service recovery out of `READ_ONLY`); reject all other commands (`BootstrapCompany`, `SetQuotaPolicy`, `CreateTask`, `TransitionTask`, `ClaimStep`, `SubmitStepOutcome`, `VerifyStep`, `PrepareAction`, `ApproveAction`, `CommitAction`, `ManageAgentLifecycle`, `PublishCapability`, and other `RouteOrgRequest` actions) with `OpcError('COMPANY_STOPPED', 'Company continuity plan is in READ_ONLY degradation tier')`!
  3. **Quota Queue & Handoff Continuity Enforcement**:
     - Inside `grantEligibleQueuedTicketsInTx` (`quota-queue.ts:832`), `requestGatewaySlot` (`quota-queue.ts:1355`), AND `markTicketHandoff`: query `opc.provider_continuity_plan` for the company/provider:
       - Under `SAFE_STOP` / `READ_ONLY`: admit/promote 0 requests and block handoff (`COMPANY_STOPPED`);
       - Under `CAPACITY_LIMITED`: strictly reserve `emergency_reserve_slots` for emergency/high-priority requests (`priority >= 80`) for BOTH new arrivals and preexisting queued tickets;
       - Under `CORE_ONLY`: admit/promote ONLY core requests (`priority >= 50`), rejecting/holding lower-priority tickets!
  4. **Real Runtime Probes in `executeProviderContinuityDrill`**:
     - Accept `ContinuityDrillRuntimeDeps` (`primaryModelGateway`, `fallbackModelGateway`, `mcpGateway`) and require real live probe/DB verification to earn `PASS`:
       - `PROVIDER_DISCONNECT`: execute real primary failure check + real fallback gateway probe (or verified PG16 `opc.checkpoint` rebuild) -> `PASS` fails if fallback probe fails or no live probe/checkpoint evidence exists!
       - `MCP_DISCONNECT`: invoke real `mcpGateway.listTools()` reconnect probe + verify live `UNKNOWN` `dispatch_attempt` rows remain untouched in PG16.
       - `WORKER_DRAIN`: atomically fence target worker leases when `drainWorker: true` and verify zero active unfenced leases/runs remain in PG16.
- **Verification**: Tests exercising BOTH `transitionDegradationTier` and `executeProviderContinuityDrill` -> `SAFE_STOP` (verifying active leases fenced and live `CreateTask`/`PrepareAction`/`CommitAction` blocked), `READ_ONLY` (blocking `CreateTask`/`CommitAction` while permitting `ReconcileFact`/`SettleUsage`), `CAPACITY_LIMITED`/`CORE_ONLY` against preexisting `QUEUED` tickets & `markTicketHandoff`, and failing `PROVIDER_DISCONNECT`/`MCP_DISCONNECT` drills when real fallback/reconnect fails.

### 3.3 M6 Authoritative Routing Feedback & Real Provider Version Drift (`B3 F-004` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/evolution/src/routing-calibration.ts`, `apps/server/src/optimization-routes.ts`
- **Fix**:
  - Implement `recordRoutingFeedbackObservation` (`human | service` ONLY via `PublishCapability`):
    - Requires a real `stepResultId` OR `experimentOutcomeId` (enforced by DB `CHECK` + partial unique indexes preventing repeat counting!).
    - Derives `outcome` (`PASS`/`FAIL`/`UNKNOWN`) and `observedCostMicroUsd` directly from the authoritative PG16 `opc.step_result` / `opc.experiment_outcome` / `opc.usage_entry` rows, and reads `provider_version_tag` authoritatively from `opc.provider_account.provider_version_tag` (never caller-spoofed strings!).
  - In `runRoutingWeightCalibration`:
    1. Load `currentAuthoritativeProviderVersionTag` directly from `opc.provider_account` (bound to the policy/request); load the previous `opc.calibration_snapshot` for `(company_id, policy_id, profile_key, domain)`. If a prior snapshot exists and its `provider_version_tag !== currentAuthoritativeProviderVersionTag`, **force `effectiveVersionDriftDetected = true`** regardless of caller's `versionDriftDetected` flag!
    2. Aggregate `sampleSize`, `observedPasses`, `unknownCount`, and mean `netGainBps` strictly from `opc.routing_feedback_observation` rows matching `(company_id, policy_id, profile_key, domain, provider_version_tag = currentAuthoritativeProviderVersionTag)` recorded after `policy.lastCalibratedAt`. Reject or hold when authoritative DB observations are missing or below `minSampleSize`!
- **Verification**: Tests proving (a) source-free or duplicate feedback inserts are rejected by DB constraints, (b) updating `provider_account.provider_version_tag` triggers `FREEZE_ROLLBACK` even with `versionDriftDetected: false`, (c) zero feedback rows -> `HOLD`, and (d) caller cannot spoof `providerVersionTag` or sample counts.

### 3.4 M6 Server-Side Resource-Level Authorization in Cognitive Strategy Selector (`B3 F-007` HIGH)
- **File**: `packages/evolution/src/routing-calibration.ts` (`selectOptimalCognitiveStrategy`)
- **Fix**:
  - Query live active `opc.grant_record` rows for `(tx.companyId, tx.actor.principalId)` (`revoked_at IS NULL AND (expires_at IS NULL OR expires_at > tx.nowIso)`) with `permission IN ('strategy.select', 'capability.use', 'capability.publish')`.
  - Compute `dbAuthorized` per strategy against `grant.scope_ref` (`*`, `domain`, `domain:${domain}`, `strategy:${strategy.strategyId}`, `strategy:${strategy.name}`, `tier:${strategy.tier}`).
  - Intersect with optional caller narrowing filter (`dbAuthorized && (callerFilter === null || callerFilter.has(strategy.strategyId))`). Never default `authorized = true`!
- **Verification**: Negative test where actor lacks grant for `T5` strategy and omits `authorizedStrategyIds` -> `T5` rejected as unauthorized.

### 3.5 M6 Reserve-First Sandboxed Speculative Execution, Truthful Settlement & Authenticated Independent Verification (`B3 F-005` HIGH)
- **Files**: `packages/evolution/src/routing-calibration.ts`, `apps/server/src/optimization-routes.ts`
- **Fix**: Follow Master Design budget conservation and command separation strictly via a 4-phase lifecycle:
  1. **Phase A (Pre-Execution Budget Reservation via `reserveBudget`)**: Before launching ANY container, compute total worst-case reservation across all `>= 2` branches (verifying `totalReserved <= rootBudgetCapMicroUsd`), and execute `reserveBudget` (`packages/kernel/src/services/budget.ts`, routed through `CommandBus`) on the root task's `opc.envelope` (`free -> held` under lock)! Concurrent callers serialize on `opc.envelope` `FOR UPDATE` — zero oversubscription!
  2. **Phase B (Isolated Docker Execution outside DB lock)**: Run each branch in its own `networkMode: 'none'` Docker sandbox (`SandboxRunnerPort`), storing each branch's immutable output artifact in `LocalArtifactStore` and recording exact branch cost immediately.
  3. **Phase C (Truthful Ledger Settlement ALWAYS via `SettleUsage`)**: Settle EVERY executed branch's actual cost (winning AND discarded, AND even if total cost exceeds `rootBudgetCapMicroUsd` or all branches fail!) via `settleUsage` (`SettleUsage`, moving `held -> actual`, releasing unused `held -> free`, or recording truthful overspend + freezing budget account on overspend per Master Design §2!).
  4. **Phase D (Authenticated Independent Verification via `VerifyStep` & At-Most-One Commit)**:
     - Branch results are submitted via `SubmitStepOutcome` (`producerPrincipalId`) and verified by a **distinct authenticated verifier principal** executing `VerifyStep` (`verifierPrincipalId !== producerPrincipalId`, non-agent, verified through `CommandBus` auth + SoD!).
     - Only if `totalBranchesCostMicroUsd <= rootBudgetCapMicroUsd` AND independent `VerifyStep` returns `PASS` on a candidate is AT MOST ONE winner committed into `opc.step_result`, and immutable `opc.speculative_execution_run` persisted referencing all `usage_entry` IDs and the committed `step_result` ID! If over cap, commit is blocked (`BUDGET_EXCEEDED`) while ALL incurred branch costs remain truthfully settled in `opc.usage_entry` and `opc.envelope`!
- **Verification**: Real Docker + PG16 tests covering: (a) reserve-before-execute + concurrent reservation contention, (b) both winning and losing branches settled in `opc.usage_entry` & `opc.envelope`, (c) independent authenticated `VerifyStep` required before winner commit (self-verification rejected), (d) over-cap run aborts commit YET preserves truthful ledger settlement of all incurred branch costs!

### 3.6 M6 Disconnected Compute Lease Verified Worker Termination (`B3 F-006` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/evolution/src/heterogeneous-compute.ts`, `apps/server/src/optimization-routes.ts`
- **Fix**:
  - Define `ComputeWorkerTerminationVerifierPort`:
    `verifyWorkerTerminated(req: { companyId; leaseId; nodeId; bootNonce; leaseEpoch }) -> Promise<{ terminated: boolean; verifierSource: string; exitEvidenceHash: string; reason?: string }>`
    - Production implementation inspects real runtime/Docker container state (for containers labeled `opc.compute_lease_id=<leaseId>`) or queries an independent node-agent/orchestrator termination receipt — NEVER trusting DB `FENCED` status alone!
  - `recordComputeTerminationEvidence` (`human | service` ONLY):
    1. Calls `ComputeWorkerTerminationVerifierPort.verifyWorkerTerminated(...)` outside DB lock; if `terminated !== true` (worker still running or unreachable), **fails closed** with `CONFLICT_CAS` (`worker_not_confirmed_terminated`)!
    2. Inside DB tx, verifies node is `FENCED`/`OFFLINE` AND persists immutable `opc.compute_termination_evidence (verified_stopped = true, verifier_source, exit_evidence_hash)`.
  - `releaseComputeLease`: when `leaseRow.state === 'UNKNOWN_DISCONNECTED'`:
    1. Forbids `agent` principals (even holder) with `FORBIDDEN` + post-rollback `DENY` audit;
    2. Requires `releaseEvidenceRef` to match an existing `opc.compute_termination_evidence` row for `(tx.companyId, lease_id = validLeaseId, lease_epoch = leaseRow.lease_epoch, verified_stopped = true)` before subtracting VRAM/slots from `opc.compute_pool`!
- **Verification**: Negative tests proving: (a) holder agent cannot release `UNKNOWN_DISCONNECTED` lease, (b) fencing a node in DB while worker process is still alive (`terminated: false`) FAILS `recordComputeTerminationEvidence` and keeps pool capacity reserved, (c) arbitrary `releaseEvidenceRef` string fails release, and (d) confirmed process termination + fenced node allows release and frees VRAM/slots.

---

## Batch 4 — Tier 2 M7 (`aud_7c4993a9cd64df03`)

### 4.1 M7 Self-Diagnosis & Proposal Semantic Evidence Provenance (`B4 F-005` HIGH)
- **File**: `packages/evolution/src/self-diagnosis.ts`
- **Fix**:
  - In `runSystemSelfDiagnosis`:
    - Authoritative findings in `opc.self_diagnosis_finding` are derived **strictly from live PostgreSQL telemetry** (`collectLiveDiagnosisTelemetryInTx` within `[lookbackCutoffIso, nowIso]`).
    - Any caller `extraSignals` entry that does NOT match a live DB-derived signal's `(signalKey, signalSource)` AND whose `evidenceRefs` are not a subset of that live signal's verified DB-derived evidence refs is **rejected into `rejectedSignals` (`unverified_caller_signal`)** and NEVER persisted into `opc.self_diagnosis_finding`!
  - In `createSystemChangeProposal`:
    - Every entry in `proposal.evidenceRefs` MUST be contained in the referenced `finding.evidence_refs_json` (which itself was derived from live PG16 telemetry) OR resolve to a DB record explicitly linked to that `finding_id` / `scope_ref` within the tenant! Unrelated same-tenant rows (e.g. an audit log or run from a different scope/window) and fabricated strings are rejected with `FORBIDDEN` + post-rollback `DENY` audit!
- **Verification**: Negative tests proving (a) fabricated non-empty strings, (b) cross-tenant IDs, AND (c) real but **unrelated same-tenant** DB record IDs are ALL rejected in both `runSystemSelfDiagnosis` and `createSystemChangeProposal`.

### 4.2 M7 Tamper-Proof Verifier-Owned Independent Docker CI with Real Patching & Behavioral Regressions (`B4 F-002` HIGH — Resolves `CHEATING`)
- **File**: `packages/evolution/src/staging-ci-pipeline.ts`
- **Fix**:
  - **Close ALL Override Bypasses (`F-014`)**:
    - Expand `RESERVED_CI_INPUT_FILES` to include `'verify.py'`, `'regression_tests.py'`, `'baseline_source.txt'`, `'patch.diff'`, `'ci_spec.json'`, `'source.txt'`.
    - Inside `createDockerStagingCiVerifier` (`staging-ci-pipeline.ts:1685-1713`), **REMOVE** caller `req.task?.command` override and **REMOVE** caller `inputFiles['verify.py']` override! Always run `['python3', '/input/verify.py']` using the trusted verifier-owned `DEFAULT_CI_VERIFIER_SCRIPT`.
    - Load `baseline_source.txt` and `regression_tests.py` exclusively from trusted verifier configuration (`StagingCiVerifierOptions.resolveBaselineAndSuite(scopeRef, baselineHash)` — verifying `sha256(baseline_source) === proposal.baseline_hash`!), NOT from untrusted request payloads!
  - **Real Patch Application + Real Behavioral Regression Execution**:
    - `DEFAULT_STAGING_PATCH_SCRIPT` takes `/input/baseline_source.txt`, produces modified candidate code `/output/candidate_source.txt`, and computes genuine `difflib.unified_diff` `/output/patch.diff`.
    - `DEFAULT_CI_VERIFIER_SCRIPT` inside clean `networkMode: 'none'` Docker container:
      1. Verifies network egress blocked, zero secret env vars, and `sha256(patch.diff) == spec.diffDigest`;
      2. **Applies `/input/patch.diff` onto `/input/baseline_source.txt`** (real unified-diff hunk applier, failing closed on hunk mismatch or if `sha256(patched_source) != spec.sourceDigest`);
      3. **Executes every test case in verifier-owned `/input/regression_tests.py`** against the patched candidate module, reporting REAL `sampleSize` (executed cases), REAL `observedPasses` (passed assertions), and REAL `unknownCount` (timed-out/inconclusive cases) — zero synthetic copying of `minRequiredSamples`!
      4. Emits `PASS` strictly when `egress_blocked && !prod_creds_present && patch_applied && digest_ok && sampleSize >= minRequiredSamples && observedPasses == sampleSize && unknownCount == 0`.
- **Verification**: Real Docker E2E tests proving: (a) a syntactically valid candidate with a **behavioral regression** fails CI (`FAIL`, `observedPasses < sampleSize`) and transitions proposal to `REJECTED`; (b) attempting to inject `command` or override `verify.py` / `regression_tests.py` is rejected; (c) valid candidate passing all behavioral regression cases succeeds (`PASS`).

### 4.3 M7 Fail-Closed Multi-File Candidate Tree AST & Transitive Import Graph Firewall (`B4 F-004` HIGH)
- **Files**: `packages/evolution/package.json` (`typescript: ^5.8.3`), new `packages/evolution/src/ast-import-analyzer.ts`, `packages/evolution/src/staging-ci-pipeline.ts`
- **Fix**:
  - **Single Authoritative Multi-File Candidate Tree**: Apply ALL patched files in `unifiedDiff` simultaneously onto an in-memory overlay of the baseline repository tree so that importing a simultaneously edited helper resolves against the **candidate tree** (not the stale baseline!).
  - **Real Language AST Parsers (Zero Regex Fallbacks)**:
    - `.ts`/`.tsx`/`.js`/`.mjs`/`.cjs`: parse full reconstructed candidate files with `ts.createSourceFile` (fail closed on syntax diagnostics!). Walk AST for `ImportDeclaration`, `ExportDeclaration`, `ImportEqualsDeclaration`, dynamic `import()`/`require()`, `eval`/`Function`, `process.env`, `child_process`, `vm`, `fs` mutations.
    - `.py`: parse full reconstructed candidate files with real Python `ast.parse` inside the offline `networkMode: 'none'` sandbox (extracting `Import`, `ImportFrom`, `Call` nodes; **fail closed** if `ast.parse` fails or Python parser execution fails — NO regex/structural fallback!).
  - **Strictly Fail-Closed Transitive Import Graph (Max 4096 Nodes)**:
    - Resolve every relative and `@opc/*` workspace import against the multi-file candidate overlay; BFS up to 4096 nodes.
    - **HARD BLOCK (`firewallPassed = false`)** on ANY of:
      1. Direct OR transitive dependency reaching `PROTECTED_SELF_RD_PATHS`;
      2. ANY dynamic/computed import specifier;
      3. ANY unresolved relative or workspace import specifier (regardless of name!);
      4. Parser error or BFS overflow (`> 4096` nodes).
- **Verification**: Negative tests proving hard-block on (a) multiline reconstructed TS import across unchanged context lines, (b) benign candidate importing an edited helper that transitively imports `packages/kernel/src/bus.ts`, (c) unresolved import with benign-looking name `./mystery-module`, (d) dynamic `import(expr)`, and (e) Python `SyntaxError` / unparseable candidate.

### 4.4 M7 Trusted Scope Baseline Registry & Owner-Checked Rollback CAS (`B4 F-003` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/evolution/src/self-diagnosis.ts`, `packages/evolution/src/canary-rollback.ts`, `apps/server/src/self-rd-routes.ts`
- **Fix**:
  - Add `registerSystemScopeBaseline` (`PublishCapability`, `human | service` ONLY) + HTTP route `POST /api/self-rd/baselines` to register/initialize `opc.system_scope_baseline (company_id, scope_ref)` with verified `current_baseline_hash` and `active_release_ref`.
  - `createSystemChangeProposal` NEVER creates or upserts a missing baseline row — it requires an existing `opc.system_scope_baseline` row for `(tx.companyId, scopeRef)` and rejects with `CONFLICT_CAS` / `NOT_FOUND_OR_FORBIDDEN` if missing or if `baselineHash !== row.current_baseline_hash`!
  - `issueSystemReleaseDecision` locks `opc.system_scope_baseline` `FOR UPDATE`, reads authoritative `current_baseline_hash` directly from PostgreSQL for release CAS, and on `PROMOTE` advances `current_baseline_hash = candidate_hash, active_proposal_id = proposal_id, previous_baseline_hash = OLD.current_baseline_hash, version = version + 1`.
  - Rollback locks `opc.system_scope_baseline` `FOR UPDATE` and restores `previous_baseline_hash` **ONLY IF** `baselineRow.active_proposal_id === rollout.proposal_id` (checking active owner + `version` CAS so rolling back an older rollout never overwrites a newer promoted baseline!).
- **Verification**: Tests proving: (a) proposal creation without registered baseline fails, (b) P1 promotion invalidates P2 even when caller passes stale `currentBaselineHash: H0`, and (c) rolling back an older rollout after a newer promotion does NOT overwrite the active baseline.

### 4.5 M7 Candidate-Bound Combined Regression Attestation at ALL 4 Decision Points (`B4 F-006` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/evolution/src/staging-ci-pipeline.ts`, `packages/evolution/src/canary-rollback.ts`, `apps/server/src/self-rd-routes.ts`
- **Fix**:
  - Implement `runCombinedRegressionAttestation` (`VerifyStep`, non-agent verifier ONLY): actually executes the independent Docker `networkMode: 'none'` CI verifier against the combined candidate patches of all specified `(proposalId, candidateHash)` pairs, verifying all pass with 0 unknowns and firewall pass, and inserts immutable `opc.combined_regression_attestation` with `ci_receipt_digest`!
  - Remove raw caller boolean `combinedRegressionPassed` from ALL 4 decision points:
    1. `runStagingPatchBuild` (`staging-ci-pipeline.ts:2643`)
    2. `verifyStagingBuildAttestation` (`staging-ci-pipeline.ts:3001`)
    3. `issueSystemReleaseDecision` (`canary-rollback.ts:2160`)
    4. `recordCanaryTelemetryAndGuard` (`canary-rollback.ts:2682`)
  - Every decision point computes `combinedRegressionPassed` strictly by querying `opc.combined_regression_attestation` by `combinedRegressionAttestationId` and verifying `verdict = 'PASS'`, `mutex_group = row.mutex_group`, and `covered_proposals_json` covers BOTH the target `(proposalId, candidateHash)` AND EVERY **currently active** overlapping rollout's `(proposalId, candidateHash)` at that moment!
- **Verification**: Negative tests across staging, verification, release, AND canary expansion (including when a NEW overlapping rollout starts before expansion!) proving raw booleans and stale/partial attestations are rejected, and only a real CI-backed combined regression attestation covering the exact live overlapping set is accepted.

### 4.6 M7 Production Execution Canary Routing, `HALTED_MIGRATION`, & Effect-Boundary Worker Fencing (`B4 F-007` HIGH)
- **Files**: new `packages/evolution/src/canary-runtime-router.ts`, `packages/evolution/src/canary-rollback.ts`, `apps/server/src/background-runtime.ts`, `apps/server/src/self-rd-routes.ts`
- **Fix**:
  - Implement `CanaryRuntimeRouter`:
    - `resolveCanaryRuntimeTarget(pool, companyId, scopeRef, routingKey)`: queries live `opc.canary_rollout_state` + `opc.system_change_proposal` + `opc.system_scope_baseline` and handles ALL 6 statuses:
      - `PROMOTED`: 100% candidate (`candidate_hash`, `fenced_worker_epoch`);
      - `CANARY_ACTIVE` / `EXPANDING`: deterministic bucket `< current_traffic_bps` -> candidate, else baseline;
      - `HALTED_MIGRATION`: 0% new candidate traffic (fail-closed / route strictly to baseline with `migrationHalted: true`, blocking new candidate writes);
      - `AUTO_ROLLED_BACK` / `QUARANTINED`: 100% prior baseline!
    - `assertCanaryWorkerEpochActiveInTx(client, companyId, rolloutId, workerEpoch)`: **effect-boundary fencing** called inside the PostgreSQL commit transaction (`SubmitStepOutcome` / `CommitAction` / runtime step completion) whenever a worker executes a canary candidate — rejects any in-flight worker whose `workerEpoch < rollout.fenced_worker_epoch` OR whose rollout left `('CANARY_ACTIVE', 'EXPANDING', 'PROMOTED')` with `OpcError('FENCING_EPOCH_STALE', ...)`!
  - Wire `CanaryRuntimeRouter` directly into `apps/server/src/background-runtime.ts` (production step execution dispatches against the resolved candidate vs baseline handler and passes `rolloutId` + `fencedWorkerEpoch` to the effect-boundary fence!) AND expose `POST /api/self-rd/runtime/route` for inspection/dispatch.
- **Verification**: E2E test executing real tasks/requests through the production runtime during `CANARY_ACTIVE` (observing candidate vs baseline execution outputs matching `current_traffic_bps`), keeping an in-flight candidate worker paused across an SLO-breach auto-rollback -> observing (a) 100% of new traffic immediately executes the prior baseline, (b) the in-flight candidate worker is rejected with `FENCING_EPOCH_STALE` at commit boundary, and (c) `HALTED_MIGRATION` routes 0% new candidate traffic.

### 4.7 M7 Authoritative Comparable Baseline & Candidate Full-Cost Measurements (`B4 F-008` HIGH)
- **Files**: `migrations/0008_tier1_tier2_hardening.sql`, `packages/evolution/src/canary-rollback.ts`, `apps/server/src/self-rd-routes.ts`
- **Fix**:
  - Implement `recordCostMeasurement` (`PublishCapability`, `human | service` ONLY) + HTTP route `POST /api/self-rd/cost-measurements` persisting immutable `opc.cost_measurement_record`:
    - `MEASURED_LEDGER`: aggregates authoritative `direct_execution_micro_usd` directly from PG16 `opc.usage_entry` / `opc.slo_observation_snapshot` for the referenced IDs;
    - `EXPERIMENT_OUTCOME`: aggregates authoritative costs directly from completed `opc.experiment_outcome` (with verified `execution_id IS NOT NULL`) for the referenced experiment arm;
    - `HUMAN_FROZEN_BASELINE`: permitted ONLY for `role = 'BASELINE'` (blocked for `CANDIDATE` by DB `CHECK` constraint!) with verified tenant evidence refs.
  - In `issueSystemReleaseDecision` (`CANARY`/`PROMOTE`):
    - Require BOTH `baselineMeasurementId` (`role = 'BASELINE'`, matching `(scope_ref, baseline_hash)`) AND `candidateMeasurementId` (`role = 'CANDIDATE'`, matching `(scope_ref, candidate_hash, proposal_id)`)!
    - Enforce workload comparability: `baselineMeasurement.workload_unit_key === candidateMeasurement.workload_unit_key` AND `candidateMeasurement.sample_size >= minRequiredSamples`!
    - Compute `candidateTotalFullCostMicroUsd = authoritativeRdCost + totalCiCost + candidateMeasurement.full_cost_micro_usd` and `netSavingsMicroUsd = baselineMeasurement.full_cost_micro_usd - candidateTotalFullCostMicroUsd` strictly from **authoritative DB rows** (zero caller-supplied cost override fields!).
- **Verification**: Negative tests proving rejection on (a) missing `baselineMeasurementId` or `candidateMeasurementId`, (b) mismatched `workload_unit_key`, (c) `CANDIDATE` attempting `HUMAN_FROZEN_BASELINE`, and (d) non-positive `netSavingsMicroUsd` computed strictly from DB measurements; positive test passing with comparable measured baseline + candidate records.

---

## Traceability Appendix — All 22 HIGH + 1 LOW Original Audit Findings

### Batch 1 (`aud_e1d3b3f27ab5258b`, M0–M2, `0C / 2H / 1M / 2L`)
- **`B1 F-001` [HIGH]** `apps/server/src/index.ts:59` — The runnable monolith leaves task execution (`AgentHarness`, `HttpModelGateway`) and durable wait (`wakeDueWaits`)/outbox/queue consumption unwired -> **§1.3**.
- **`B1 F-002` [HIGH]** `packages/org/src/lca-router.ts:2140` — `releaseRoutedResult` does not bind `tx.actor.principalId` to the routed `targetOrgId` before inserting `RESULT` and advancing task to `VERIFYING` -> **§1.2**.
- **`B1 F-004` [LOW]** `packages/runtime/src/index.ts:2` — Runtime entry point value-imports `GATEWAY_PACKAGE_VERSION` from `@opc/gateway` -> **§1.1**.
- *(Non-code harness items `B1 F-003` [MEDIUM] git HEAD/log merge-commit provenance & `B1 F-005` [LOW] Console build + Docker inventory -> addressed via `host_command_outputs` on `verify_reverify`.)*

### Batch 2 (`aud_d252b0f45fb4073c`, M3–M4, `0C / 6H / 1M / 0L`)
- **`B2 F-001` [HIGH]** `packages/kernel/src/services/governance.ts:1398` — `rearmCompany` makes `expectedRecoveryEpoch` optional and does not verify `reconciliationInventoryRef` against a `REARM_CANDIDATE` `recovery_drill` -> **§2.1**.
- **`B2 F-002` [HIGH]** `packages/operations/src/replay-and-recovery.ts:2084` — Disaster-recovery drill checks a manifest against the same live DB and trusts caller `externalAnchorEpoch` without independent restore -> **§2.2**.
- **`B2 F-003` [HIGH]** `apps/server/src/index.ts:65` — Standard server launcher leaves M3 `DockerSandboxRunner` and `SandboxedCodingRuntimeAdapter` unwired -> **§1.3**.
- **`B2 F-004` [HIGH]** `packages/operations/src/replay-and-recovery.ts:1214` — Offline replay substitutes caller `observedCalls` over DB observations and defaults missing `expectedFixtureCalls` to `observedCalls` -> **§2.3**.
- **`B2 F-005` [HIGH]** `packages/evolution/src/evolution-pipeline.ts:2853` — M3 evolution release checks caller-supplied `currentBaselineHash` against `proposal.baseline_hash` without live baseline lookup -> **§2.4**.
- **`B2 F-006` [HIGH]** `packages/evolution/src/execution-rag-and-experiments.ts:2089` — Experiment outcome provenance checks a caller-supplied `namespaceKey` string without binding execution to an isolated arm run -> **§2.5**.
- *(Non-code harness item `B2 F-007` [MEDIUM] git provenance + Console build -> `host_command_outputs`.)*

### Batch 3 (`aud_0c5a133179a22033`, M5–M6, `0C / 6H / 0M / 1L`)
- **`B3 F-002` [HIGH]** `packages/operations/src/continuity-drills.ts:2067` — Continuity drills record simulated decisions without live failover and Kernel/Runtime do not consume `provider_continuity_plan`/`degradation_state_log` -> **§3.2**.
- **`B3 F-003` [HIGH]** `packages/operations/src/maturity-ops.ts:1491` — SLO eligibility queries company-wide runs/dispatches/tickets/usage without filtering by window `business_scope` -> **§3.1**.
- **`B3 F-004` [HIGH]** `packages/evolution/src/routing-calibration.ts:1487` — Calibration depends on caller-reported feedback metrics and `versionDriftDetected` instead of DB-authoritative telemetry & version comparison -> **§3.3**.
- **`B3 F-005` [HIGH]** `packages/evolution/src/routing-calibration.ts:3017` — Speculative execution persists a declaration without sandbox execution, authoritative ledger billing, or single verified commit -> **§3.5**.
- **`B3 F-006` [HIGH]** `packages/evolution/src/heterogeneous-compute.ts:2414` — `UNKNOWN_DISCONNECTED` compute leases allow holder self-release and unverified `releaseEvidenceRef` strings -> **§3.6**.
- **`B3 F-007` [HIGH]** `packages/evolution/src/routing-calibration.ts:2779` — Cognitive strategy selection defaults candidates to `authorized: true` without server-side resource-level authorization -> **§3.4**.
- *(Non-code harness item `B3 F-001` [LOW] git provenance -> `host_command_outputs`.)*

### Batch 4 (`aud_7c4993a9cd64df03`, M7, `0C / 8H / 1M / 0L`, Stage 2 `CHEATING`)
- **`B4 F-001` [HIGH]** `apps/server/src/index.ts:63` — Normal server startup leaves M7 staging and CI runners unwired -> **§1.3**.
- **`B4 F-002` [HIGH]** `packages/evolution/src/staging-ci-pipeline.ts:202` — Default CI synthesizes passing regression samples without applying candidate patch or running regression tests -> **§4.2**.
- **`B4 F-003` [HIGH]** `packages/evolution/src/canary-rollback.ts:2130` — Release gate checks caller-supplied `currentBaselineHash` instead of live scope baseline -> **§4.4**.
- **`B4 F-004` [HIGH]** `packages/domain/src/system-self-rd.ts:1995` — Firewall regex-scans added diff lines without parsing reconstructed candidate files or resolving transitive repository imports -> **§4.3**.
- **`B4 F-005` [HIGH]** `packages/evolution/src/self-diagnosis.ts:1791` — Caller `extraSignals` become immutable findings without live DB verification, and proposal `evidenceRefs` are not semantically verified -> **§4.1**.
- **`B4 F-006` [HIGH]** `packages/evolution/src/canary-rollback.ts:2115` — Coupled-subsystem mutex exception (`combinedRegressionPassed`) relies on unverified caller boolean -> **§4.5**.
- **`B4 F-007` [HIGH]** `packages/evolution/src/canary-rollback.ts:2275` — Canary rollout/rollback updates DB state without live runtime routing or in-flight candidate fencing -> **§4.6**.
- **`B4 F-008` [HIGH]** `packages/evolution/src/canary-rollback.ts:1627` — Exact full-cost R-05 calculation lacks bound comparable baseline & candidate cost measurements -> **§4.7**.
- *(Non-code harness item `B4 F-009` [MEDIUM] git provenance -> `host_command_outputs`.)*

---

## Verification & Re-Verification Matrix
After each batch is committed on `fix/tier1-tier2-crossverify-remediation`:
1. Run `pnpm typecheck`, `pnpm --filter @opc/console build`, batch unit + integration + real-PG16/Docker E2E tests, and `docker ps -a --filter label=opc.managed=true`.
2. Capture `git branch --show-current`, `git rev-parse HEAD`, `git status --porcelain=v1 --untracked-files=all`, and test/build outputs.
3. Call `verify_reverify` on the corresponding original audit session (`aud_e1d3b3f27ab5258b` -> `aud_d252b0f45fb4073c` -> `aud_0c5a133179a22033` -> `aud_7c4993a9cd64df03`) with neutral `author_response` + fresh `host_command_outputs`.
4. After all 4 audits return `PASS`, run full `pnpm test`, `pnpm typecheck`, `pnpm --filter @opc/console build`, verify zero orphan `opc.managed=true` Docker containers, and merge (`--no-ff`) into `main`.
