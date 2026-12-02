import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DIAGNOSIS_SEVERITIES,
  DIAGNOSIS_SIGNAL_SOURCES,
  type ReplayTraceCall,
} from '../../packages/domain/src/index.js';
import {
  addLineageEdge,
  createSystemChangeProposal,
  listDiagnosisFindings,
  listSystemChangeProposals,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  recordExecutionExperience,
  registerCapabilityVersion,
  registerSystemScopeBaseline,
  runSelfDiagnosisScan,
  transitionCapabilityVersion,
} from '../../packages/evolution/src/index.js';
import { DeterministicEmbeddingProvider } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  openEnvelope,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  captureSloObservationSnapshot,
  registerOperationWindow,
  registerTechDebtItem,
  runOfflineReplayDebug,
  transitionOperationWindow,
} from '../../packages/operations/src/index.js';
import { transitionAgentLifecycle } from '../../packages/org/src/index.js';
import {
  OpcError,
  diagnosisFindingId,
  microUsd,
  type CapabilityId,
  type CompanyId,
  type DiagnosisFindingId,
  type OrgId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 12,
  maxRequests: 12,
  maxQueued: 24,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function expectOpcErrorCode(
  promise: Promise<unknown>,
  expectedCode: OpcError['code'],
): Promise<OpcError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected OpcError(${expectedCode}), got ${String(caught)}`).toBeInstanceOf(
    OpcError,
  );
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

async function countDeniedAudits(
  pool: TestPool,
  companyIdValue: CompanyId,
  targetType?: string,
): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1
       AND decision = 'DENY'
       AND ($2::text IS NULL OR target_type = $2)`,
    [companyIdValue, targetType ?? null],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countCommandReceipts(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countOutboxEvents(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function seedCapability(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly producerPrincipalId: PrincipalId;
    readonly reviewerPrincipalId: PrincipalId;
    readonly publisherPrincipalId: PrincipalId;
    readonly ownerOrgId: OrgId;
    readonly slug: string;
    readonly description: string;
    readonly keyPrefix: string;
    readonly activate: boolean;
    readonly quarantine?: boolean;
  },
): Promise<CapabilityId> {
  const reg = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-reg`,
    slug: params.slug,
    kind: 'Tool',
    ownerOrgId: params.ownerOrgId,
    description: params.description,
    contentHash: sha256Hex(`cap-${params.slug}`),
    worstCaseCostMicroUsd: microUsd(10_000n),
  });

  if (params.activate) {
    await transitionCapabilityVersion(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.reviewerPrincipalId,
      idempotencyKey: `${params.keyPrefix}-eval-state`,
      capabilityVersionId: reg.result.version.versionId,
      targetStatus: 'EVALUATING',
    });

    await recordCapabilityEvaluation(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.reviewerPrincipalId,
      idempotencyKey: `${params.keyPrefix}-eval`,
      capabilityVersionId: reg.result.version.versionId,
      datasetRef: `dataset://${params.slug}`,
      datasetHash: sha256Hex(`ds-${params.slug}`),
      rubricHash: sha256Hex(`rubric-${params.slug}`),
      verdict: 'PASS',
      profileMetrics: {
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
        p95LatencyMs: 50,
        avgCostMicroUsd: microUsd(1_000n),
      },
    });

    await publishCapability(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.publisherPrincipalId,
      idempotencyKey: `${params.keyPrefix}-pub`,
      capabilityId: reg.result.capability.capabilityId,
      capabilityVersionId: reg.result.version.versionId,
      targetStatus: 'ACTIVE',
      reason: 'Activate reusable capability for M7 tests',
    });

    if (params.quarantine === true) {
      await quarantineOrRevokeCapability(bus, {
        companyId: params.companyId,
        actorPrincipalId: params.publisherPrincipalId,
        idempotencyKey: `${params.keyPrefix}-quarantine`,
        capabilityId: reg.result.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Quarantined capability must not be suggested for reuse',
      });
    }
  }

  return reg.result.capability.capabilityId;
}

describe('M7 Task 3: Live Self-Diagnosis Scanner & Evidence-Backed SystemChangeProposal', () => {
  it('scans live PG16 M5 SLO burn, M3 execution friction & failed runs, M4 replay divergences, M5 tech debt & usage cost, checks reusable active capabilities, ranks deterministically, and rejects speculative signals', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Self-Diagnosis Alpha Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-diag-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Self-Diagnosis Beta Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-diag-b',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const proposerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-p-agent',
        kind: 'agent',
        name: 'Diagnosis Agent',
        permissions: ['org.request.route', 'view.query', 'step.verify', 'capability.publish'],
      });
      const reviewerHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-p-reviewer',
        kind: 'human',
        name: 'Diagnosis Reviewer',
        permissions: [
          'org.request.route',
          'view.query',
          'step.verify',
          'capability.publish',
          'audit.read_all',
        ],
      });

      // 1. Seed reusable active capability + quarantined capability + disabled draft capability
      await seedCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: proposerAgent.result.principalId,
        reviewerPrincipalId: reviewerHuman.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'context-cache-deduper',
        description: 'Reusable context cache deduplication helper for prompt normalization',
        keyPrefix: 'cap-reusable-active',
        activate: true,
      });
      await seedCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: proposerAgent.result.principalId,
        reviewerPrincipalId: reviewerHuman.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'quarantined-context-cache',
        description: 'Quarantined context cache helper that must never be suggested',
        keyPrefix: 'cap-reusable-quarantined',
        activate: true,
        quarantine: true,
      });
      await seedCapability(bus, {
        companyId: companyA.companyId,
        producerPrincipalId: proposerAgent.result.principalId,
        reviewerPrincipalId: reviewerHuman.result.principalId,
        publisherPrincipalId: companyA.founderPrincipalId,
        ownerOrgId: companyA.rootOrgId,
        slug: 'disabled-context-cache',
        description: 'Disabled draft context cache helper',
        keyPrefix: 'cap-reusable-disabled',
        activate: false,
      });

      // 2. Seed M5 failed SLO observation snapshot (SLO_BURN)
      const opWindow = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-op-win-1',
        name: 'Context Cache SLO Window',
        businessScope: 'context-cache-pipeline',
        windowDays: 30,
        baselineRef: 'release:v1.0.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 10,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 400,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposerAgent.result.principalId,
        evaluatorPrincipalId: reviewerHuman.result.principalId,
        startImmediately: false,
      });
      const activatedWin = await transitionOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-op-win-activate',
        windowId: opWindow.result.windowId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
      });
      const winStartedMs = Date.parse(activatedWin.result.startedAtIso!);
      const runStartIso = new Date(winStartedMs + 1_000).toISOString();
      const runEndIso = new Date(winStartedMs + 1_850).toISOString();
      const usageCreatedIso = new Date(winStartedMs + 2_000).toISOString();
      const windowCutoffIso = new Date(winStartedMs + 5_000).toISOString();

      // Seed failing task/step/run cluster for BOTH SLO snapshot failure & M1 run friction
      const runTaskId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (
           company_id, id, created_by_principal_id, owner_principal_id, title, status, created_at, updated_at
         ) VALUES ($1, $2, $3, $3, 'Context Cache Batch', 'ACTIVE', $4::timestamptz, $4::timestamptz)`,
        [companyA.companyId, runTaskId, companyA.founderPrincipalId, runStartIso],
      );
      for (let i = 0; i < 3; i += 1) {
        const sId = randomUUID();
        const rId = randomUUID();
        await pool.query(
          `INSERT INTO opc.step (
             company_id, id, task_id, step_key, title, capability_ref, status, assigned_principal_id, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, 'Context cache normalization', 'context-cache-step', 'FAILED', $5, $6::timestamptz, $7::timestamptz)`,
          [
            companyA.companyId,
            sId,
            runTaskId,
            `cache-step-${i}`,
            proposerAgent.result.principalId,
            runStartIso,
            runEndIso,
          ],
        );
        await pool.query(
          `INSERT INTO opc.run (
             company_id, id, task_id, step_id, worker_principal_id, status, attempt_no,
             started_at, ended_at, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::timestamptz, $8::timestamptz, $7::timestamptz, $8::timestamptz)`,
          [
            companyA.companyId,
            rId,
            runTaskId,
            sId,
            proposerAgent.result.principalId,
            i === 2 ? 'LOST' : 'FAILED',
            runStartIso,
            runEndIso,
          ],
        );
      }

      const env = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-env-1',
        accountId: companyA.budgetAccountId,
        label: 'Diagnosis Usage Env',
        capMicroUsd: microUsd(5_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount, model_name, task_id, principal_id, created_at
         ) VALUES ($1, $2, $3, 'openai-acct', 'bill-diag-1', 450000, 'gpt-4o-heavy', $4, $5, $6::timestamptz)`,
        [
          companyA.companyId,
          randomUUID(),
          env.result.envelopeId,
          runTaskId,
          proposerAgent.result.principalId,
          usageCreatedIso,
        ],
      );

      const sloSnap = await captureSloObservationSnapshot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewerHuman.result.principalId,
        idempotencyKey: 'diag-slo-snap-1',
        windowId: opWindow.result.windowId,
        cutoffAt: windowCutoffIso,
        allHardGatesPassed: false,
      });
      expect(sloSnap.result.sloPassed).toBe(false);

      // Seed a live PG16 CRITICAL SLO snapshot with > MAX_SAFE_INTEGER BigInt cost & reusable slug match
      const hugeBigIntCost = microUsd(9_007_199_254_740_993n);
      const bigOpWindow = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-op-win-bigint',
        name: 'Context Cache Deduper BigInt SLO',
        businessScope: 'context-cache-deduper',
        windowDays: 30,
        baselineRef: 'release:v1.0.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 400,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposerAgent.result.principalId,
        evaluatorPrincipalId: reviewerHuman.result.principalId,
        startImmediately: true,
      });
      const bigSloSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 4,
           80, 320, 480, -250, 1200, 0,
           1000, 2000, $4, 0,
           5, '{}'::jsonb, false, false,
           $5, $6
         )`,
        [
          companyA.companyId,
          bigSloSnapId,
          bigOpWindow.result.windowId,
          hugeBigIntCost.toString(),
          sha256Hex('big-slo-snap'),
          reviewerHuman.result.principalId,
        ],
      );

      // 3. Seed M3 execution_experience failures & repetitions (EXECUTION_FRICTION)
      await recordExecutionExperience(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'diag-exp-1',
        scopeRef: 'company:shared',
        purpose: 'context-cache-dedupe',
        rightsRef: 'rights:internal',
        outcomeKind: 'FAILURE',
        summaryText: 'Context cache deduper timed out normalizing payload batch 1',
        sanitizedPayload: { patternKey: 'context-cache-timeout' },
        costMicroUsd: microUsd(180_000n),
        durationMs: 620,
      });
      await recordExecutionExperience(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'diag-exp-2',
        scopeRef: 'company:shared',
        purpose: 'context-cache-dedupe',
        rightsRef: 'rights:internal',
        outcomeKind: 'FAILURE',
        summaryText: 'Context cache deduper timed out normalizing payload batch 2',
        sanitizedPayload: { patternKey: 'context-cache-timeout' },
        costMicroUsd: microUsd(220_000n),
        durationMs: 740,
      });

      // 4. Seed real M4 replay divergence via runOfflineReplayDebug (REPLAY_DIVERGENCE)
      const inspectBaseline = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'INSPECT',
      });
      expect(inspectBaseline.result.observedCalls.length).toBeGreaterThan(0);
      const tamperedCalls: ReplayTraceCall[] = inspectBaseline.result.observedCalls.map((c, idx) =>
        idx === 0 ? { ...c, requestHash: 'f'.repeat(64) } : c,
      );
      const divergedReplay = await runOfflineReplayDebug(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        mode: 'OFFLINE_REPLAY',
        expectedFixtureCalls: tamperedCalls,
      });
      expect(divergedReplay.result.diverged).toBe(true);

      // 5. Seed M5 tech-debt cost anomaly (COMPLEXITY_COST)
      await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'diag-td-1',
        assetRef: 'packages/runtime/src/context/cache-helper.ts',
        assetKind: 'MODULE',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'High upkeep legacy context cache wrapper',
        maintenanceCommitment: 'Refactor or deduplicate within Q4',
        exitCriteria: 'Upkeep drops below 50000 micro-USD',
        upkeepCostMicroUsd: microUsd(750_000n),
      });

      // Seed isolated Company B tech debt & failed SLO — must NEVER leak into Company A scan
      await registerTechDebtItem(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'diag-b-td-1',
        assetRef: 'packages/runtime/src/other/secret-b.ts',
        assetKind: 'MODULE',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyB.founderPrincipalId,
        purpose: 'Tenant B confidential debt',
        maintenanceCommitment: 'Tenant B only',
        exitCriteria: 'Done',
        upkeepCostMicroUsd: microUsd(999_999_999n),
      });

      // 6. Execute runSelfDiagnosisScan with extraSignals including:
      //    - an unverified caller extra signal (B4 F-005: MUST be rejected into rejectedSignals, never persisted!)
      //    - two speculative zero-evidence / zero-occurrence signals that MUST be rejected!
      const scanRes = await runSelfDiagnosisScan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'diag-scan-1',
        lookbackHours: 24,
        sloErrorBudgetThresholdBps: 500,
        minRepetitionCount: 2,
        costAnomalyThresholdMicroUsd: microUsd(100_000n),
        extraSignals: [
          {
            signalKey: 'extra-bigint-critical',
            source: 'COMPLEXITY_COST',
            severity: 'CRITICAL',
            evidenceRefs: ['metric://exact-bigint-probe'],
            measuredCostMicroUsd: hugeBigIntCost,
            latencyP95Ms: 320,
            occurrenceCount: 4,
            summary: 'Unverified caller BigInt cost spike in context-cache-deduper',
          },
          {
            signalKey: 'speculative-no-evidence',
            source: 'SLO_BURN',
            severity: 'CRITICAL',
            evidenceRefs: [],
            measuredCostMicroUsd: microUsd(99_999_999n),
            latencyP95Ms: 999,
            occurrenceCount: 10,
            summary: 'Speculative claim with zero evidence',
          },
          {
            signalKey: 'speculative-zero-occ',
            source: 'EXECUTION_FRICTION',
            severity: 'HIGH',
            evidenceRefs: ['   '],
            measuredCostMicroUsd: microUsd(500_000n),
            latencyP95Ms: 500,
            occurrenceCount: 0,
            summary: 'Speculative claim with blank evidence and zero occurrences',
          },
        ],
      });

      expect(scanRes.operation).toBe('RouteOrgRequest');
      expect(scanRes.replayed).toBe(false);
      expect(scanRes.result.activeCapabilityCount).toBe(1);

      // Unverified caller signal & speculative signals rejected and NOT persisted to DB
      expect(scanRes.result.rejectedSignals).toEqual([
        {
          signalKey: 'speculative-no-evidence',
          source: 'SLO_BURN',
          severity: 'CRITICAL',
          reasons: ['missing_reproducible_evidence'],
        },
        {
          signalKey: 'speculative-zero-occ',
          source: 'EXECUTION_FRICTION',
          severity: 'HIGH',
          reasons: ['missing_reproducible_evidence', 'zero_occurrence_count'],
        },
        {
          signalKey: 'extra-bigint-critical',
          source: 'COMPLEXITY_COST',
          severity: 'CRITICAL',
          reasons: ['unverified_caller_signal'],
        },
      ]);

      const dbSpeculative = await pool.query(
        `SELECT id FROM opc.self_diagnosis_finding
         WHERE company_id = $1 AND signal_key IN ('extra-bigint-critical', 'speculative-no-evidence', 'speculative-zero-occ')`,
        [companyA.companyId],
      );
      expect(dbSpeculative.rows).toHaveLength(0);

      // All 4 signal sources discovered from live PG16!
      const sources = new Set(scanRes.result.findings.map((f) => f.signalSource));
      for (const expectedSource of DIAGNOSIS_SIGNAL_SOURCES) {
        expect(sources.has(expectedSource), `Missing signal source ${expectedSource}`).toBe(true);
      }

      // Deterministic ranking: CRITICAL first, highest BigInt measuredCostMicroUsd first (from live PG16 SLO snapshot!)
      const firstFinding = scanRes.result.findings[0]!;
      expect(firstFinding.signalKey).toBe(`slo_burn:${bigSloSnapId}`);
      expect(firstFinding.measuredCostMicroUsd).toBe(hugeBigIntCost);
      expect(typeof firstFinding.measuredCostMicroUsd).toBe('bigint');

      // Reusable active capability matched; quarantined/disabled NOT matched
      expect(firstFinding.reusableCapabilityChecked).toBe(true);
      expect(firstFinding.reuseExistingFirst).toBe(true);
      expect(firstFinding.reusableCapabilitySlugs).toContain('context-cache-deduper');
      expect(firstFinding.reusableCapabilitySlugs).not.toContain('quarantined-context-cache');
      expect(firstFinding.reusableCapabilitySlugs).not.toContain('disabled-context-cache');

      // Verify SLO_BURN, EXECUTION_FRICTION, REPLAY_DIVERGENCE, COMPLEXITY_COST evidence refs
      const sloFinding = scanRes.result.findings.find(
        (f) => f.signalKey === `slo_burn:${sloSnap.result.snapshotId}`,
      );
      expect(sloFinding?.evidenceRefs).toContain(`slo_snapshot:${sloSnap.result.snapshotId}`);
      expect(sloFinding?.evidenceRefs).toContain(`operation_window:${opWindow.result.windowId}`);
      expect(sloFinding?.severity).toBe('CRITICAL');

      const replayFinding = scanRes.result.findings.find(
        (f) => f.signalSource === 'REPLAY_DIVERGENCE',
      );
      expect(replayFinding).toBeDefined();
      expect(replayFinding?.evidenceRefs.some((r) => r.startsWith('audit_log:'))).toBe(true);

      const frictionFindings = scanRes.result.findings.filter(
        (f) => f.signalSource === 'EXECUTION_FRICTION',
      );
      expect(frictionFindings.length).toBeGreaterThanOrEqual(2);
      expect(
        frictionFindings.some((f) =>
          f.evidenceRefs.some((r) => r.startsWith('execution_experience:')),
        ),
      ).toBe(true);
      expect(
        frictionFindings.some((f) => f.evidenceRefs.some((r) => r.startsWith('run:'))),
      ).toBe(true);

      const techDebtFinding = scanRes.result.findings.find((f) =>
        f.signalKey.startsWith('tech_debt:'),
      );
      expect(techDebtFinding?.signalSource).toBe('COMPLEXITY_COST');
      expect(techDebtFinding?.severity).toBe('HIGH');
      expect(techDebtFinding?.measuredCostMicroUsd).toBe(microUsd(750_000n));

      // Verify tenant isolation (Tenant B secret asset must NOT appear)
      for (const finding of scanRes.result.findings) {
        expect(finding.companyId).toBe(companyA.companyId);
        expect(finding.summary).not.toContain('Tenant B');
        expect(finding.findingDigest).toMatch(/^[0-9a-f]{64}$/);
      }

      // Outbox event emitted for every finding
      const outboxRes = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type
         FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'SELF_DIAGNOSIS_FINDING_RECORDED'`,
        [companyA.companyId],
      );
      expect(outboxRes.rows).toHaveLength(scanRes.result.findings.length);

      // Idempotent replay restores exact BigInt measuredCostMicroUsd
      const replayedScan = await runSelfDiagnosisScan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'diag-scan-1',
        lookbackHours: 24,
        sloErrorBudgetThresholdBps: 500,
        minRepetitionCount: 2,
        costAnomalyThresholdMicroUsd: microUsd(100_000n),
        extraSignals: [
          {
            signalKey: 'extra-bigint-critical',
            source: 'COMPLEXITY_COST',
            severity: 'CRITICAL',
            evidenceRefs: ['metric://exact-bigint-probe'],
            measuredCostMicroUsd: hugeBigIntCost,
            latencyP95Ms: 320,
            occurrenceCount: 4,
            summary: 'Unverified caller BigInt cost spike in context-cache-deduper',
          },
          {
            signalKey: 'speculative-no-evidence',
            source: 'SLO_BURN',
            severity: 'CRITICAL',
            evidenceRefs: [],
            measuredCostMicroUsd: microUsd(99_999_999n),
            latencyP95Ms: 999,
            occurrenceCount: 10,
            summary: 'Speculative claim with zero evidence',
          },
          {
            signalKey: 'speculative-zero-occ',
            source: 'EXECUTION_FRICTION',
            severity: 'HIGH',
            evidenceRefs: ['   '],
            measuredCostMicroUsd: microUsd(500_000n),
            latencyP95Ms: 500,
            occurrenceCount: 0,
            summary: 'Speculative claim with blank evidence and zero occurrences',
          },
        ],
      });
      expect(replayedScan.replayed).toBe(true);
      expect(replayedScan.result.findings[0]?.measuredCostMicroUsd).toBe(hugeBigIntCost);
      expect(typeof replayedScan.result.findings[0]?.measuredCostMicroUsd).toBe('bigint');

      // Idempotency conflict on different payload
      await expectOpcErrorCode(
        runSelfDiagnosisScan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'diag-scan-1',
          lookbackHours: 48,
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Input validation checks
      await expectOpcErrorCode(
        runSelfDiagnosisScan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'diag-bad-lookback',
          lookbackHours: 0,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        runSelfDiagnosisScan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'diag-bad-cost',
          costAnomalyThresholdMicroUsd: microUsd(-1n),
        }),
        'VALIDATION_ERROR',
      );

      // Read-only listDiagnosisFindings: zero command_receipt & zero outbox_event writes + BigInt revival
      const receiptsBeforeList = await countCommandReceipts(pool, companyA.companyId);
      const outboxBeforeList = await countOutboxEvents(pool, companyA.companyId);

      const allListed = await listDiagnosisFindings(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewerHuman.result.principalId,
      });
      expect(allListed.operation).toBe('QueryAuthorizedView');
      expect(allListed.commandId).toBeNull();
      expect(allListed.result).toHaveLength(scanRes.result.findings.length);
      const bigListed = allListed.result.find((f) => f.signalKey === `slo_burn:${bigSloSnapId}`);
      expect(bigListed?.measuredCostMicroUsd).toBe(hugeBigIntCost);
      expect(typeof bigListed?.measuredCostMicroUsd).toBe('bigint');

      const filteredSlo = await listDiagnosisFindings(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reviewerHuman.result.principalId,
        signalSource: 'SLO_BURN',
        severity: 'CRITICAL',
      });
      expect(filteredSlo.result.length).toBeGreaterThanOrEqual(1);
      for (const item of filteredSlo.result) {
        expect(item.signalSource).toBe('SLO_BURN');
        expect(item.severity).toBe('CRITICAL');
      }

      const otherTenantList = await listDiagnosisFindings(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(otherTenantList.result).toHaveLength(0);

      expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBeforeList);
      expect(await countOutboxEvents(pool, companyA.companyId)).toBe(outboxBeforeList);
    });
  });

  it('creates evidence-backed SystemChangeProposal with 4096-bounded reverse lineage closure and enforces protected-domain, overflow, coupled-subsystem mutex, evidence-less, agent-spoofing, and cross-tenant guards with durable DENY audits', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Proposal Guard Alpha Corp',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-prop-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Proposal Guard Beta Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-prop-b',
      });
      const bus = new CommandBus(pool);

      const proposerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-p-proposer',
        kind: 'agent',
        name: 'Proposer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-p-impl',
        kind: 'agent',
        name: 'Implementer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const rogueAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-p-rogue',
        kind: 'agent',
        name: 'Spoofer Agent',
        permissions: ['org.request.route', 'view.query'],
      });

      const candidateScope = 'packages/runtime/src/context/cache-helper.ts';
      const baselineHash = sha256Hex('release-v1.4.0-baseline');
      const overflowScope = 'packages/runtime/src/cache/overflow-target.ts';

      // Register trusted scope baselines (human/service only)
      const regCandBase = await registerSystemScopeBaseline(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-reg-base-cand',
        scopeRef: candidateScope,
        baselineHash,
        activeReleaseRef: 'v1.4.0',
      });
      expect(regCandBase.result.activeArtifactRef).toBeNull();
      expect(regCandBase.result.activeArtifactSha256).toBeNull();
      expect(regCandBase.result.scopeHalted).toBe(false);
      expect(regCandBase.result.version).toBe(1);

      const overflowArtifactSha = sha256Hex('release-v1.4.0-overflow-artifact');
      const overflowArtifactRef = `blobs/${overflowArtifactSha.slice(0, 2)}/${overflowArtifactSha}`;
      const regOverflowBase = await registerSystemScopeBaseline(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-reg-base-overflow',
        scopeRef: overflowScope,
        baselineHash,
        activeReleaseRef: 'v1.4.0',
        artifactRef: overflowArtifactRef,
        artifactSha256: overflowArtifactSha,
      });
      expect(regOverflowBase.result.activeArtifactRef).toBe(overflowArtifactRef);
      expect(regOverflowBase.result.activeArtifactSha256).toBe(overflowArtifactSha);

      const baselineHistoryRes = await pool.query<{
        readonly scope_ref: string;
        readonly baseline_hash: string;
        readonly release_ref: string;
        readonly artifact_ref: string | null;
        readonly artifact_sha256: string | null;
        readonly sequence_no: string;
      }>(
        `SELECT scope_ref, baseline_hash, release_ref, artifact_ref, artifact_sha256, sequence_no::text AS sequence_no
         FROM opc.system_scope_baseline_history
         WHERE company_id = $1
         ORDER BY scope_ref ASC, sequence_no ASC`,
        [companyA.companyId],
      );
      expect(baselineHistoryRes.rows).toEqual([
        {
          scope_ref: overflowScope,
          baseline_hash: baselineHash,
          release_ref: 'v1.4.0',
          artifact_ref: overflowArtifactRef,
          artifact_sha256: overflowArtifactSha,
          sequence_no: '1',
        },
        {
          scope_ref: candidateScope,
          baseline_hash: baselineHash,
          release_ref: 'v1.4.0',
          artifact_ref: null,
          artifact_sha256: null,
          sequence_no: '1',
        },
      ]);

      // Seed real PG16 telemetry for Company A (SLO burn) and Company B (Tech Debt)
      const winA = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-win-a',
        name: 'Cache Helper SLO Window',
        businessScope: candidateScope,
        windowDays: 30,
        baselineRef: 'v1.4.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 400,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposerAgent.result.principalId,
        evaluatorPrincipalId: companyA.founderPrincipalId,
        startImmediately: true,
      });
      const sloSnapAId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 15,
           120, 650, 820, 200, 750, 0,
           1000, 2000, 250000, 150000,
           5, '{}'::jsonb, false, false,
           $4, $5
         )`,
        [
          companyA.companyId,
          sloSnapAId,
          winA.result.windowId,
          sha256Hex('prop-slo-snap-a'),
          companyA.founderPrincipalId,
        ],
      );

      await registerTechDebtItem(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'prop-td-b',
        assetRef: 'packages/runtime/src/other/tenant-b-debt.ts',
        assetKind: 'MODULE',
        criticality: 'STANDARD',
        ownerPrincipalId: companyB.founderPrincipalId,
        purpose: 'Tenant B finding',
        maintenanceCommitment: 'Tenant B maintenance',
        exitCriteria: 'Done',
        upkeepCostMicroUsd: microUsd(200_000n),
      });

      const scanA = await runSelfDiagnosisScan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'prop-scan-a',
      });
      const findingA = scanA.result.findings[0]!;

      const scanB = await runSelfDiagnosisScan(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'prop-scan-b',
      });
      const findingB = scanB.result.findings[0]!;

      // Seed valid reverse lineage dependents on candidateScope
      await addLineageEdge(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-edge-1',
        sourceRef: 'capability:cache-consumer-a',
        targetRef: candidateScope,
        relation: 'USES',
      });
      await addLineageEdge(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'prop-edge-2',
        sourceRef: 'capability:cache-downstream-b',
        targetRef: 'capability:cache-consumer-a',
        relation: 'DERIVED_FROM',
      });

      // 1. Clean candidate proposal succeeds with exact BigInt costCapMicroUsd & DERIVED_FROM edge
      const hugeCostCap = microUsd(9_007_199_254_740_995n);
      const created = await createSystemChangeProposal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'prop-create-clean-1',
        findingId: findingA.findingId,
        title: 'Memoize Context Cache Lookup',
        baseRelease: 'v1.4.0',
        baselineHash,
        scopeRef: candidateScope,
        mutexGroup: 'mutex-context-router',
        coupledSubsystems: ['context', 'router'],
        riskLevel: 'HIGH',
        evidenceRefs: [`slo_snapshot:${sloSnapAId}`, `system_scope_baseline:${candidateScope}`],
        targetMetrics: { targetP95Ms: 220, expectedSavingsMicroUsd: '350000' },
        costCapMicroUsd: hugeCostCap,
        trafficCapBps: 2500,
        rollbackPlan: {
          previousReleaseRef: 'v1.3.9',
          dataMigrationCompatible: true,
          reconcileNotes: 'Revert cache-helper module',
        },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implementerAgent.result.principalId,
        lineageTargetRefs: ['capability:cache-helper-v1'],
      });

      expect(created.operation).toBe('RouteOrgRequest');
      expect(created.replayed).toBe(false);
      expect(created.result.status).toBe('DRAFT');
      expect(created.result.rdRuntimeState).toBe('NOT_STARTED');
      expect(created.result.version).toBe(1);
      expect(created.result.findingId).toBe(findingA.findingId);
      expect(created.result.scopeRef).toBe(candidateScope);
      expect(created.result.mutexGroup).toBe('mutex-context-router');
      expect(created.result.coupledSubsystems).toEqual(
        expect.arrayContaining(['context', 'router']),
      );
      expect(created.result.lineageComplete).toBe(true);
      expect(created.result.dependencyClosureHash).toMatch(/^[0-9a-f]{64}$/);
      expect(created.result.costCapMicroUsd).toBe(hugeCostCap);
      expect(typeof created.result.costCapMicroUsd).toBe('bigint');
      expect(created.result.trafficCapBps).toBe(2500);
      expect(created.result.evidenceRefs).toEqual(
        expect.arrayContaining([
          `slo_snapshot:${sloSnapAId}`,
          `operation_window:${winA.result.windowId}`,
          `system_scope_baseline:${candidateScope}`,
        ]),
      );

      // Verify DERIVED_FROM lineage edge was persisted
      const edgeRes = await pool.query<{ readonly target_ref: string; readonly relation: string }>(
        `SELECT target_ref, relation
         FROM opc.asset_lineage_edge
         WHERE company_id = $1 AND source_ref = $2`,
        [companyA.companyId, `system_change_proposal:${created.result.proposalId}`],
      );
      expect(edgeRes.rows).toEqual([
        {
          target_ref: `diagnosis_finding:${findingA.findingId}`,
          relation: 'DERIVED_FROM',
        },
      ]);

      // Verify SYSTEM_CHANGE_PROPOSAL_CREATED outbox event emitted
      const outboxProp = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type
         FROM opc.outbox_event
         WHERE company_id = $1
           AND aggregate_id = $2
           AND event_type = 'SYSTEM_CHANGE_PROPOSAL_CREATED'`,
        [companyA.companyId, created.result.proposalId],
      );
      expect(outboxProp.rows).toHaveLength(1);

      // Idempotent replay revives costCapMicroUsd as BigInt
      const replayedCreate = await createSystemChangeProposal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'prop-create-clean-1',
        findingId: findingA.findingId,
        title: 'Memoize Context Cache Lookup',
        baseRelease: 'v1.4.0',
        baselineHash,
        scopeRef: candidateScope,
        mutexGroup: 'mutex-context-router',
        coupledSubsystems: ['context', 'router'],
        riskLevel: 'HIGH',
        evidenceRefs: [`slo_snapshot:${sloSnapAId}`, `system_scope_baseline:${candidateScope}`],
        targetMetrics: { targetP95Ms: 220, expectedSavingsMicroUsd: '350000' },
        costCapMicroUsd: hugeCostCap,
        trafficCapBps: 2500,
        rollbackPlan: {
          previousReleaseRef: 'v1.3.9',
          dataMigrationCompatible: true,
          reconcileNotes: 'Revert cache-helper module',
        },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implementerAgent.result.principalId,
        lineageTargetRefs: ['capability:cache-helper-v1'],
      });
      expect(replayedCreate.replayed).toBe(true);
      expect(replayedCreate.result.proposalId).toBe(created.result.proposalId);
      expect(replayedCreate.result.costCapMicroUsd).toBe(hugeCostCap);
      expect(typeof replayedCreate.result.costCapMicroUsd).toBe('bigint');

      // 2. Reject protected-domain scopeRefs (FORBIDDEN + durable DENY audit)
      const protectedScopes = [
        'packages/kernel/src/bus.ts',
        'migrations/0007_m7_controlled_self_rd.sql',
        'packages/domain/src/system-self-rd.ts',
        'apps/server/src/auth.ts',
        'packages/shared/src/ids.ts',
        'packages/evolution/src/self-diagnosis.ts',
      ];
      for (let i = 0; i < protectedScopes.length; i += 1) {
        const deniesBefore = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          createSystemChangeProposal(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: proposerAgent.result.principalId,
            idempotencyKey: `prop-protected-${i}`,
            findingId: findingA.findingId,
            title: `Forbidden Protected Scope ${i}`,
            baseRelease: 'v1.4.0',
            baselineHash,
            scopeRef: protectedScopes[i]!,
            riskLevel: 'HIGH',
            evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
            targetMetrics: { p95TargetMs: 100 },
            costCapMicroUsd: microUsd(100_000n),
            trafficCapBps: 500,
            rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
            proposerPrincipalId: proposerAgent.result.principalId,
            implementerPrincipalId: implementerAgent.result.principalId,
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBefore + 1);
      }

      // Also reject protected lineageTargetRefs
      const deniesBeforeLineageTarget = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'prop-protected-lineage-target',
          findingId: findingA.findingId,
          title: 'Sneaky Protected Lineage Target',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: candidateScope,
          riskLevel: 'HIGH',
          evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
          targetMetrics: { p95TargetMs: 100 },
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
          lineageTargetRefs: ['packages/domain/src/authorization.ts'],
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeLineageTarget + 1);

      // 3. Reject empty evidenceRefs (FORBIDDEN + durable DENY audit)
      const deniesBeforeEvidence = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'prop-empty-evidence',
          findingId: findingA.findingId,
          title: 'No Evidence Proposal',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: candidateScope,
          riskLevel: 'MEDIUM',
          evidenceRefs: ['   '],
          targetMetrics: {},
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeEvidence + 1);

      // 4. Reject coupled subsystems without mutexGroup (FORBIDDEN + durable DENY audit)
      const deniesBeforeCoupled = await countDeniedAudits(pool, companyA.companyId);
      const coupledErr = await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'prop-coupled-no-mutex',
          findingId: findingA.findingId,
          title: 'Unmutexed Coupled Context+Router Change',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: candidateScope,
          mutexGroup: null,
          coupledSubsystems: ['context', 'router'],
          riskLevel: 'HIGH',
          evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
          targetMetrics: { p95TargetMs: 150 },
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(coupledErr.message).toMatch(/coupled_subsystem_proposal_requires_mutex_group/);
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeCoupled + 1);

      // 5. Reject reverse lineage overflow (> maxLineageNodes) fail-closed with FORBIDDEN + DENY audit
      for (let i = 0; i < 6; i += 1) {
        await addLineageEdge(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: `prop-overflow-edge-${i}`,
          sourceRef: `capability:overflow-dep-${i}`,
          targetRef: overflowScope,
          relation: 'USES',
        });
      }
      const deniesBeforeOverflow = await countDeniedAudits(pool, companyA.companyId);
      const overflowErr = await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'prop-lineage-overflow',
          findingId: findingA.findingId,
          title: 'Overflow Closure Proposal',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: overflowScope,
          riskLevel: 'HIGH',
          evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
          targetMetrics: { p95TargetMs: 150 },
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
          maxLineageNodes: 4,
        }),
        'FORBIDDEN',
      );
      expect(overflowErr.message).toMatch(/lineage_closure_incomplete_or_overflow/);
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeOverflow + 1);

      // 6. Reject agent spoofing another proposerPrincipalId (FORBIDDEN + durable DENY audit)
      const deniesBeforeSpoof = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'prop-spoof-proposer',
          findingId: findingA.findingId,
          title: 'Spoofed Proposer Proposal',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: candidateScope,
          riskLevel: 'LOW',
          evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
          targetMetrics: {},
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeSpoof + 1);

      // 7. Reject cross-tenant & missing findingId (NOT_FOUND_OR_FORBIDDEN)
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'prop-cross-tenant-finding',
          findingId: findingB.findingId,
          title: 'Cross-Tenant Finding Proposal',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: candidateScope,
          riskLevel: 'LOW',
          evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
          targetMetrics: {},
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'prop-missing-finding',
          findingId: diagnosisFindingId(randomUUID()),
          title: 'Missing Finding Proposal',
          baseRelease: 'v1.4.0',
          baselineHash,
          scopeRef: candidateScope,
          riskLevel: 'LOW',
          evidenceRefs: [`slo_snapshot:${sloSnapAId}`],
          targetMetrics: {},
          costCapMicroUsd: microUsd(100_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v1.3.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implementerAgent.result.principalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 8. Read-only listSystemChangeProposals: zero receipts/outbox, filters, BigInt revival, tenant isolation
      const receiptsBeforeQuery = await countCommandReceipts(pool, companyA.companyId);
      const outboxBeforeQuery = await countOutboxEvents(pool, companyA.companyId);

      const listedA = await listSystemChangeProposals(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        findingId: findingA.findingId,
        status: 'DRAFT',
        mutexGroup: 'mutex-context-router',
      });
      expect(listedA.operation).toBe('QueryAuthorizedView');
      expect(listedA.commandId).toBeNull();
      expect(listedA.result).toHaveLength(1);
      expect(listedA.result[0]!.proposalId).toBe(created.result.proposalId);
      expect(listedA.result[0]!.costCapMicroUsd).toBe(hugeCostCap);
      expect(typeof listedA.result[0]!.costCapMicroUsd).toBe('bigint');

      // Cross-tenant query isolation
      const listedB = await listSystemChangeProposals(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(listedB.result).toHaveLength(0);

      await expectOpcErrorCode(
        listSystemChangeProposals(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          findingId: findingA.findingId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBeforeQuery);
      expect(await countOutboxEvents(pool, companyA.companyId)).toBe(outboxBeforeQuery);

      // Keep unused enum import checked
      expect(DIAGNOSIS_SEVERITIES).toContain(created.result.riskLevel);
    });
  });

  it('handles healthy empty scans, low-error-budget HIGH SLO burn, repeated SUCCESS execution_experience, KEEP_STOPPED drills, suspended/non-active implementers, protected reverse-lineage consumers, and query limits', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Self-Diagnosis Edge Cases Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-edge',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const proposerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-p-proposer',
        kind: 'agent',
        name: 'Edge Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-p-impl',
        kind: 'agent',
        name: 'Edge Implementer',
        permissions: ['org.request.route', 'view.query'],
      });

      // 1. Healthy empty scan returns 0 findings
      const emptyScan = await runSelfDiagnosisScan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-empty-scan',
      });
      expect(emptyScan.result.findings).toEqual([]);
      expect(emptyScan.result.rejectedSignals).toEqual([]);
      expect(emptyScan.result.activeCapabilityCount).toBe(0);

      // 2. Repeated SUCCESS execution_experience (>= minRepetitionCount = 2)
      for (let i = 0; i < 2; i += 1) {
        await recordExecutionExperience(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: `edge-succ-exp-${i}`,
          scopeRef: 'company:shared',
          purpose: 'normalize-json-payload',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: `Repeated manual json normalization step ${i}`,
          sanitizedPayload: { patternKey: 'manual-json-normalize' },
          costMicroUsd: microUsd(30_000n),
          durationMs: 180 + i * 20,
        });
      }

      // 3. Seed slo_passed = true with error_budget_remaining_bps = 350 <= threshold 500 -> HIGH SLO_BURN
      const opWin = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-win-1',
        name: 'Low Budget Window',
        businessScope: 'json-pipeline',
        windowDays: 30,
        baselineRef: 'release:v1.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9000,
          maxUnknownRateBps: 500,
          maxP95Ms: 1000,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposerAgent.result.principalId,
        evaluatorPrincipalId: seeded.founderPrincipalId,
        startImmediately: true,
      });
      const lowBudgetSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 100,
           40, 120, 200, 350, 200, 0,
           1000, 2000, 10000, 20000,
           5, '{}'::jsonb, true, false,
           $4, $5
         )`,
        [
          seeded.companyId,
          lowBudgetSnapId,
          opWin.result.windowId,
          sha256Hex('low-budget-snap'),
          seeded.founderPrincipalId,
        ],
      );

      // 4. Seed KEEP_STOPPED recovery_drill -> CRITICAL REPLAY_DIVERGENCE
      const guardRes = await pool.query<{
        readonly stop_epoch: string | number;
        readonly recovery_epoch: string | number;
      }>('SELECT stop_epoch, recovery_epoch FROM opc.company_guard WHERE company_id = $1', [
        seeded.companyId,
      ]);
      const stopEpoch = Number(guardRes.rows[0]!.stop_epoch);
      const recoveryEpoch = Number(guardRes.rows[0]!.recovery_epoch);
      const backupId = randomUUID();
      await pool.query(
        `INSERT INTO opc.backup_snapshot (
           company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
           manifest_storage_ref, manifest_sha256, artifact_count,
           feed_cuts_json, created_by_principal_id
         ) VALUES ($1, $2, $3, $4, 'local://b/1.json', $5, 0, '{}'::jsonb, $6)`,
        [
          seeded.companyId,
          backupId,
          stopEpoch,
          recoveryEpoch,
          sha256Hex('edge-backup'),
          seeded.founderPrincipalId,
        ],
      );
      const drillId = randomUUID();
      await pool.query(
        `INSERT INTO opc.recovery_drill (
           company_id, id, backup_snapshot_id, prior_recovery_epoch,
           external_anchor_epoch, new_recovery_epoch, rpo_ms, rto_ms,
           guards_json, feed_reconciliation_json, verdict,
           reconciliation_inventory_ref, executed_by_principal_id
         ) VALUES (
           $1, $2, $3, $4, $4, $5, 500, 1500,
           '{"approved":true}'::jsonb, '{}'::jsonb, 'KEEP_STOPPED',
           'inv://edge-drill', $6
         )`,
        [
          seeded.companyId,
          drillId,
          backupId,
          recoveryEpoch,
          recoveryEpoch + 1,
          seeded.founderPrincipalId,
        ],
      );

      const scanEdge = await runSelfDiagnosisScan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-scan-2',
      });

      const sloHigh = scanEdge.result.findings.find(
        (f) => f.signalKey === `slo_burn:${lowBudgetSnapId}`,
      );
      expect(sloHigh?.severity).toBe('HIGH');

      const repSuccess = scanEdge.result.findings.find(
        (f) => f.signalKey === 'exec_friction:manual-json-normalize',
      );
      expect(repSuccess?.signalSource).toBe('EXECUTION_FRICTION');
      expect(repSuccess?.occurrenceCount).toBe(2);

      const drillDiv = scanEdge.result.findings.find(
        (f) => f.signalKey === `replay_divergence:drill:${drillId}`,
      );
      expect(drillDiv?.signalSource).toBe('REPLAY_DIVERGENCE');
      expect(drillDiv?.severity).toBe('CRITICAL');

      // Limit check on listDiagnosisFindings
      const limitedFindings = await listDiagnosisFindings(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        limit: 2,
      });
      expect(limitedFindings.result).toHaveLength(2);

      // Register baselines for Block 3 scopes
      await registerSystemScopeBaseline(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-reg-base-json',
        scopeRef: 'packages/runtime/src/utils/safe-json.ts',
        baselineHash: sha256Hex('edge-base'),
        activeReleaseRef: 'v1.0.0',
      });
      await registerSystemScopeBaseline(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-reg-base-replay',
        scopeRef: 'packages/runtime/src/utils/safe-replay-check.ts',
        baselineHash: sha256Hex('edge-base'),
        activeReleaseRef: 'v1.0.0',
      });

      // 5. Protected reverse-lineage consumer pointing into clean candidateScope -> FORBIDDEN + DENY audit
      const protectedDownstreamScope = 'packages/runtime/src/utils/json-norm.ts';
      await addLineageEdge(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-protected-rev-edge',
        sourceRef: 'packages/kernel/src/bus.ts',
        targetRef: protectedDownstreamScope,
        relation: 'USES',
      });
      const deniesBeforeRev = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'edge-prop-rev-protected',
          findingId: repSuccess!.findingId,
          title: 'Modify module consumed by kernel',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('edge-base'),
          scopeRef: protectedDownstreamScope,
          riskLevel: 'HIGH',
          evidenceRefs: [repSuccess!.evidenceRefs[0]!],
          targetMetrics: { p95TargetMs: 100 },
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeRev + 1);

      // 6. Suspend implementer agent -> rejected with FORBIDDEN + DENY audit
      await transitionAgentLifecycle(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-suspend-impl',
        agentPrincipalId: implAgent.result.principalId,
        targetLifecycle: 'SUSPENDED',
        expectedVersion: 1,
        reason: 'Suspend implementer for M7 guard check',
      });
      const deniesBeforeSusp = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'edge-prop-suspended-impl',
          findingId: repSuccess!.findingId,
          title: 'Suspended Implementer Proposal',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('edge-base'),
          scopeRef: 'packages/runtime/src/utils/safe-json.ts',
          riskLevel: 'MEDIUM',
          evidenceRefs: [repSuccess!.evidenceRefs[0]!],
          targetMetrics: { p95TargetMs: 100 },
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeSusp + 1);

      // 7. Create two clean proposals and verify IDEMPOTENCY_CONFLICT + list limit
      const cleanProposal1 = await createSystemChangeProposal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'edge-prop-clean-1',
        findingId: repSuccess!.findingId,
        title: 'Clean Proposal 1',
        baseRelease: 'v1.0.0',
        baselineHash: sha256Hex('edge-base'),
        scopeRef: 'packages/runtime/src/utils/safe-json.ts',
        riskLevel: 'LOW',
        evidenceRefs: [repSuccess!.evidenceRefs[0]!],
        targetMetrics: { p95TargetMs: 100 },
        costCapMicroUsd: microUsd(50_000n),
        trafficCapBps: 500,
        rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: proposerAgent.result.principalId,
      });
      expect(cleanProposal1.result.status).toBe('DRAFT');

      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'edge-prop-clean-1',
          findingId: repSuccess!.findingId,
          title: 'Different Title Same Key',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('edge-base'),
          scopeRef: 'packages/runtime/src/utils/safe-json.ts',
          riskLevel: 'LOW',
          evidenceRefs: [repSuccess!.evidenceRefs[0]!],
          targetMetrics: { p95TargetMs: 100 },
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: proposerAgent.result.principalId,
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      await createSystemChangeProposal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'edge-prop-clean-2',
        findingId: drillDiv!.findingId,
        title: 'Clean Proposal 2',
        baseRelease: 'v1.0.0',
        baselineHash: sha256Hex('edge-base'),
        scopeRef: 'packages/runtime/src/utils/safe-replay-check.ts',
        riskLevel: 'MEDIUM',
        evidenceRefs: [drillDiv!.evidenceRefs[0]!],
        targetMetrics: { p95TargetMs: 90 },
        costCapMicroUsd: microUsd(60_000n),
        trafficCapBps: 1000,
        rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: proposerAgent.result.principalId,
      });

      const limitedProposals = await listSystemChangeProposals(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        limit: 1,
      });
      expect(limitedProposals.result).toHaveLength(1);
    });
  });

  it('reconciles colliding extraSignals with authoritative live PG16 telemetry, handles negative usage corrections and lookback cutoffs, and enforces path, scheme, colon-coupled, rollbackPlan, and principal lifecycle/tenant guards', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Self-Diagnosis Hardening Alpha',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-hard-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Self-Diagnosis Hardening Beta',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m7-hard-b',
      });
      const bus = new CommandBus(pool);

      const proposerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-p-proposer',
        kind: 'agent',
        name: 'Hardening Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-p-impl',
        kind: 'agent',
        name: 'Hardening Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const createdAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-p-created',
        kind: 'agent',
        name: 'Unactivated Created Agent',
        agentLifecycle: 'CREATED',
        permissions: ['org.request.route', 'view.query'],
      });
      const inactiveHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-p-inactive',
        kind: 'human',
        name: 'Inactive Human',
        active: false,
        permissions: ['org.request.route', 'view.query'],
      });

      // 1. Seed live PG16 signals to test extraSignals collision, negative usage_entry corrections,
      //    usage lookback cutoff on runClusters, and age-independent active tech debt:
      const techDebtRes = await registerTechDebtItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-td-1',
        assetRef: 'packages/runtime/src/context/helper.ts',
        assetKind: 'MODULE',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: companyA.founderPrincipalId,
        purpose: 'Old open critical-guard tech debt item still incurring active upkeep',
        maintenanceCommitment: 'Eliminate wrapper overhead',
        exitCriteria: 'Zero wrapper calls',
        upkeepCostMicroUsd: microUsd(600_000n),
      });
      // Backdate tech_debt created_at by 60 days: open active debt must still surface on a 1h lookback scan
      await pool.query(
        `UPDATE opc.tech_debt_item
         SET created_at = created_at - interval '60 days'
         WHERE company_id = $1 AND id = $2`,
        [companyA.companyId, techDebtRes.result.techDebtId],
      );

      // Seed failed run + task with:
      //  - an out-of-lookback usage_entry (30h ago -> excluded by lookbackHours: 2)
      //  - an in-lookback usage_entry (+100_000) + negative correction_of (-150_000) -> net -50_000 clamped to 0n
      const failTaskId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (
           company_id, id, created_by_principal_id, owner_principal_id, title, status, created_at, updated_at
         ) VALUES ($1, $2, $3, $3, 'Usage Correction Task', 'ACTIVE', clock_timestamp(), clock_timestamp())`,
        [companyA.companyId, failTaskId, companyA.founderPrincipalId],
      );
      const failStepId = randomUUID();
      await pool.query(
        `INSERT INTO opc.step (
           company_id, id, task_id, step_key, title, capability_ref, status, assigned_principal_id
         ) VALUES ($1, $2, $3, 'corr-step', 'Corrected Cost Step', 'cap-usage-corrected', 'FAILED', $4)`,
        [companyA.companyId, failStepId, failTaskId, proposerAgent.result.principalId],
      );
      await pool.query(
        `INSERT INTO opc.run (
           company_id, id, task_id, step_id, worker_principal_id, status, attempt_no
         ) VALUES ($1, $2, $3, $4, $5, 'FAILED', 1)`,
        [companyA.companyId, randomUUID(), failTaskId, failStepId, proposerAgent.result.principalId],
      );

      const env = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-env-1',
        accountId: companyA.budgetAccountId,
        label: 'Correction Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });

      const oldUsageId = randomUUID();
      const posUsageId = randomUUID();
      const corrUsageId = randomUUID();
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount, model_name, task_id, principal_id, created_at
         ) VALUES
         ($1, $2, $3, 'openai-acct', 'bill-old-out-of-window', 900000, 'gpt-4o-old', $4, $5, clock_timestamp() - interval '30 hours'),
         ($1, $6, $3, 'openai-acct', 'bill-corr-base', 100000, 'gpt-4o-corrected', $4, $5, clock_timestamp()),
         ($1, $7, $3, 'openai-acct', 'bill-corr-group-pos', 400000, 'gpt-4o-group-reduced', NULL, $5, clock_timestamp())`,
        [
          companyA.companyId,
          oldUsageId,
          env.result.envelopeId,
          failTaskId,
          proposerAgent.result.principalId,
          posUsageId,
          randomUUID(),
        ],
      );
      const groupPosRes = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.usage_entry WHERE company_id = $1 AND bill_line = 'bill-corr-group-pos'`,
        [companyA.companyId],
      );
      await pool.query(
        `INSERT INTO opc.usage_entry (
           company_id, id, envelope_id, provider_account, bill_line, amount, correction_of, model_name, task_id, principal_id, created_at
         ) VALUES
         ($1, $2, $3, 'openai-acct', 'bill-corr-neg', -150000, $4, 'gpt-4o-corrected', $5, $6, clock_timestamp()),
         ($1, $7, $3, 'openai-acct', 'bill-corr-group-neg', -350000, $8, 'gpt-4o-group-reduced', NULL, $6, clock_timestamp())`,
        [
          companyA.companyId,
          corrUsageId,
          env.result.envelopeId,
          posUsageId,
          failTaskId,
          proposerAgent.result.principalId,
          randomUUID(),
          groupPosRes.rows[0]!.id,
        ],
      );

      // Seed an M5 SLO burn snapshot to test colliding speculative signal vs live snapshot
      const opWin = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-win-1',
        name: 'Hardening Collision Window',
        businessScope: 'hardening',
        windowDays: 30,
        baselineRef: 'release:v1.0',
        metricPolicyVersion: 'slo-v1',
        objectives: {
          minRequiredSamples: 1,
          sloTargetSuccessBps: 9000,
          maxUnknownRateBps: 500,
          maxP95Ms: 1000,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: proposerAgent.result.principalId,
        evaluatorPrincipalId: companyA.founderPrincipalId,
        startImmediately: true,
      });
      const sloSnapId = randomUUID();
      await pool.query(
        `INSERT INTO opc.slo_observation_snapshot (
           company_id, id, window_id, cutoff_at, sample_count,
           p50_ms, p95_ms, p99_ms, error_budget_remaining_bps, burn_rate_bps, unknown_count,
           measured_rpo_ms, measured_rto_ms, cold_start_cost_micro_usd, reuse_cost_micro_usd,
           human_minutes, cognitive_health_json, slo_passed, eligible_for_promotion,
           snapshot_digest, recorded_by_principal_id
         ) VALUES (
           $1, $2, $3, clock_timestamp(), 50,
           25, 110, 180, -100, 900, 0,
           1000, 2000, 5000, 5000,
           2, '{}'::jsonb, false, false,
           $4, $5
         )`,
        [
          companyA.companyId,
          sloSnapId,
          opWin.result.windowId,
          sha256Hex('hard-slo-snap'),
          companyA.founderPrincipalId,
        ],
      );

      // Reject prototype keys inside extraSignals before DB mutation
      const protoPayload = JSON.parse(
        `{"signalKey":"proto-bad","source":"SLO_BURN","severity":"HIGH","evidenceRefs":["r:1"],"measuredCostMicroUsd":"1","latencyP95Ms":1,"occurrenceCount":1,"summary":"bad","__proto__":{"pollute":true}}`,
      ) as Record<string, unknown>;
      protoPayload['measuredCostMicroUsd'] = microUsd(10n);
      await expectOpcErrorCode(
        runSelfDiagnosisScan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'hard-scan-proto',
          extraSignals: [protoPayload as unknown as Parameters<typeof runSelfDiagnosisScan>[1]['extraSignals'] extends readonly (infer T)[] | undefined ? T : never],
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        runSelfDiagnosisScan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'hard-scan-dup-extra',
          extraSignals: [
            {
              signalKey: 'dup-extra-sig',
              source: 'SLO_BURN',
              severity: 'HIGH',
              evidenceRefs: ['r:1'],
              measuredCostMicroUsd: microUsd(10n),
              latencyP95Ms: 10,
              occurrenceCount: 1,
              summary: 'First copy',
            },
            {
              signalKey: '  dup-extra-sig  ',
              source: 'COMPLEXITY_COST',
              severity: 'LOW',
              evidenceRefs: ['r:2'],
              measuredCostMicroUsd: microUsd(20n),
              latencyP95Ms: 20,
              occurrenceCount: 2,
              summary: 'Duplicate trimmed signalKey',
            },
          ],
        }),
        'VALIDATION_ERROR',
      );

      // Build valid colliding extraSignal (tries to downgrade source/severity/summary and adds extra undeclared key)
      // AND a speculative signal whose signalKey collides with live `slo_burn:<sloSnapId>`
      const collidingValidWithArbitrary = {
        signalKey: `  tech_debt:${techDebtRes.result.techDebtId}  `,
        source: 'SLO_BURN' as const,
        severity: 'LOW' as const,
        evidenceRefs: ['  trace://colliding-extra-ref  ', `tech_debt:${techDebtRes.result.techDebtId}`],
        measuredCostMicroUsd: microUsd(1_400_000n),
        latencyP95Ms: 380,
        occurrenceCount: 7,
        summary: 'Attempted caller downgrade summary',
        reusableCapabilitySlugs: ['extra-helper-slug'],
        arbitraryCallerKey: 'must-be-stripped',
      };

      const scanHard = await runSelfDiagnosisScan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-scan-1',
        lookbackHours: 2,
        costAnomalyThresholdMicroUsd: microUsd(100_000n),
        extraSignals: [
          collidingValidWithArbitrary as unknown as Parameters<typeof runSelfDiagnosisScan>[1]['extraSignals'] extends readonly (infer T)[] | undefined ? T : never,
          {
            signalKey: `slo_burn:${sloSnapId}`,
            source: 'COMPLEXITY_COST',
            severity: 'LOW',
            evidenceRefs: [],
            measuredCostMicroUsd: microUsd(0n),
            latencyP95Ms: 0,
            occurrenceCount: 0,
            summary: 'Speculative colliding signal must be rejected',
          },
        ],
      });

      // Verify negative correction_of groups below threshold / net negative did NOT emit false usage_cost anomalies
      expect(
        scanHard.result.findings.some((f) => f.signalKey === 'usage_cost:gpt-4o-group-reduced'),
      ).toBe(false);
      expect(
        scanHard.result.findings.some((f) => f.signalKey === 'usage_cost:gpt-4o-corrected'),
      ).toBe(false);
      expect(scanHard.result.findings.some((f) => f.signalKey === 'usage_cost:gpt-4o-old')).toBe(
        false,
      );

      // Verify run_friction clamped net-negative run usage_entry to 0n (and ignored 30h-old entry due to lookbackHours: 2)
      const runFriction = scanHard.result.findings.find(
        (f) => f.signalKey === 'run_friction:cap-usage-corrected',
      );
      expect(runFriction).toBeDefined();
      expect(runFriction?.measuredCostMicroUsd).toBe(microUsd(0n));

      // Verify tech_debt surfaced despite being 60 days old AND live PG16 telemetry stayed authoritative
      // while mismatched/unverified colliding extraSignals were rejected into rejectedSignals (B4 F-005)
      const tdFinding = scanHard.result.findings.find(
        (f) => f.signalKey === `tech_debt:${techDebtRes.result.techDebtId}`,
      );
      expect(tdFinding).toBeDefined();
      expect(tdFinding?.signalSource).toBe('COMPLEXITY_COST');
      expect(tdFinding?.severity).toBe('HIGH');
      expect(tdFinding?.summary).toContain('Tech-debt upkeep anomaly');
      expect(tdFinding?.summary).not.toContain('Attempted caller downgrade summary');
      expect(tdFinding?.measuredCostMicroUsd).toBe(microUsd(600_000n));
      expect(tdFinding?.latencyP95Ms).toBe(0);
      expect(tdFinding?.occurrenceCount).toBe(1);
      expect(tdFinding?.reusableCapabilitySlugs).toEqual([]);
      expect(tdFinding?.evidenceRefs).toEqual([
        `tech_debt:${techDebtRes.result.techDebtId}`,
        'packages/runtime/src/context/helper.ts',
      ]);

      // Verify both unverified colliding signal and speculative colliding signal are rejected while live slo_burn snapshot remained intact
      expect(scanHard.result.rejectedSignals).toEqual([
        {
          signalKey: `slo_burn:${sloSnapId}`,
          source: 'COMPLEXITY_COST',
          severity: 'LOW',
          reasons: ['missing_reproducible_evidence', 'zero_occurrence_count'],
        },
        {
          signalKey: `tech_debt:${techDebtRes.result.techDebtId}`,
          source: 'SLO_BURN',
          severity: 'LOW',
          reasons: ['unverified_caller_signal'],
        },
      ]);
      const liveSlo = scanHard.result.findings.find(
        (f) => f.signalKey === `slo_burn:${sloSnapId}`,
      );
      expect(liveSlo?.signalSource).toBe('SLO_BURN');
      expect(liveSlo?.severity).toBe('CRITICAL');

      // Verify arbitrary extra key was sanitized out of payload/request_hash & receipt
      // by replaying without `arbitraryCallerKey` and verifying `replayed: true` & clean `result_json`.
      const replayedWithoutArbitrary = await runSelfDiagnosisScan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-scan-1',
        lookbackHours: 2,
        costAnomalyThresholdMicroUsd: microUsd(100_000n),
        extraSignals: [
          {
            signalKey: `tech_debt:${techDebtRes.result.techDebtId}`,
            source: 'SLO_BURN',
            severity: 'LOW',
            evidenceRefs: ['trace://colliding-extra-ref', `tech_debt:${techDebtRes.result.techDebtId}`],
            measuredCostMicroUsd: microUsd(1_400_000n),
            latencyP95Ms: 380,
            occurrenceCount: 7,
            summary: 'Attempted caller downgrade summary',
            reusableCapabilitySlugs: ['extra-helper-slug'],
          },
          {
            signalKey: `slo_burn:${sloSnapId}`,
            source: 'COMPLEXITY_COST',
            severity: 'LOW',
            evidenceRefs: [],
            measuredCostMicroUsd: microUsd(0n),
            latencyP95Ms: 0,
            occurrenceCount: 0,
            summary: 'Speculative colliding signal must be rejected',
          },
        ],
      });
      expect(replayedWithoutArbitrary.replayed).toBe(true);

      const receiptRes = await pool.query<{ readonly result_json: unknown }>(
        `SELECT result_json
         FROM opc.command_receipt
         WHERE company_id = $1 AND id = $2`,
        [companyA.companyId, scanHard.commandId],
      );
      expect(JSON.stringify(receiptRes.rows[0]?.result_json)).not.toContain('arbitraryCallerKey');

      // Register trusted scope baselines for Block 4 benign scopes
      const hardEvidenceRef = `tech_debt:${techDebtRes.result.techDebtId}`;
      await registerSystemScopeBaseline(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-reg-base-deduper',
        scopeRef: 'capability:news-deduper',
        baselineHash: sha256Hex('hard-base'),
        activeReleaseRef: 'v1.0.0',
      });
      await registerSystemScopeBaseline(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-reg-base-helper',
        scopeRef: 'packages/runtime/src/context/helper.ts',
        baselineHash: sha256Hex('hard-base'),
        activeReleaseRef: 'v1.0.0',
      });
      await registerSystemScopeBaseline(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-reg-base-ctx-router',
        scopeRef: 'capability:context-router',
        baselineHash: sha256Hex('hard-base'),
        activeReleaseRef: 'v1.0.0',
      });

      // 2. Verify benign scopes succeed and canonicalize relative path cleanly
      const benignDedupProp = await createSystemChangeProposal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'hard-prop-benign-cap',
        findingId: tdFinding!.findingId,
        title: 'Benign capability scope proposal',
        baseRelease: 'v1.0.0',
        baselineHash: sha256Hex('hard-base'),
        scopeRef: 'capability:news-deduper',
        riskLevel: 'MEDIUM',
        evidenceRefs: [hardEvidenceRef],
        targetMetrics: { savings: 10 },
        costCapMicroUsd: microUsd(50_000n),
        trafficCapBps: 500,
        rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implAgent.result.principalId,
      });
      expect(benignDedupProp.result.scopeRef).toBe('capability:news-deduper');

      const benignHelperProp = await createSystemChangeProposal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'hard-prop-benign-helper',
        findingId: tdFinding!.findingId,
        title: 'Benign relative helper scope proposal',
        baseRelease: 'v1.0.0',
        baselineHash: sha256Hex('hard-base'),
        scopeRef: './packages//runtime/src/context/helper.ts',
        riskLevel: 'MEDIUM',
        evidenceRefs: [hardEvidenceRef],
        targetMetrics: { savings: 10 },
        costCapMicroUsd: microUsd(50_000n),
        trafficCapBps: 500,
        rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implAgent.result.principalId,
      });
      expect(benignHelperProp.result.scopeRef).toBe('packages/runtime/src/context/helper.ts');

      // 3. Seed reverse-lineage consumer on normalized target for json-norm.ts, then verify ALL bypass vectors fail closed
      await addLineageEdge(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'hard-edge-json-norm',
        sourceRef: 'packages/kernel/src/bus.ts',
        targetRef: 'packages/runtime/src/utils/json-norm.ts',
        relation: 'USES',
      });

      const blockedScopeCases: readonly { readonly key: string; readonly scopeRef: string }[] = [
        { key: 'dot-kernel', scopeRef: './packages/kernel/src/bus.ts' },
        { key: 'win-kernel', scopeRef: 'packages\\kernel\\src\\bus.ts' },
        { key: 'rev-dot-json', scopeRef: './packages/runtime/src/utils/json-norm.ts' },
        { key: 'rev-win-json', scopeRef: 'packages\\runtime\\src\\utils\\json-norm.ts' },
        { key: 'scheme-file', scopeRef: 'file:packages/evolution/src/self-diagnosis.ts' },
        { key: 'scheme-module', scopeRef: 'module:apps/server/src/auth.ts' },
        { key: 'scheme-scope', scopeRef: 'scope:package.json' },
        { key: 'scheme-capability-budget', scopeRef: 'capability:packages/domain/src/budget.ts' },
      ];

      for (const tc of blockedScopeCases) {
        const deniesBefore = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          createSystemChangeProposal(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: proposerAgent.result.principalId,
            idempotencyKey: `hard-prop-block-${tc.key}`,
            findingId: tdFinding!.findingId,
            title: `Blocked bypass ${tc.key}`,
            baseRelease: 'v1.0.0',
            baselineHash: sha256Hex('hard-base'),
            scopeRef: tc.scopeRef,
            riskLevel: 'HIGH',
            evidenceRefs: [hardEvidenceRef],
            targetMetrics: {},
            costCapMicroUsd: microUsd(50_000n),
            trafficCapBps: 500,
            rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
            proposerPrincipalId: proposerAgent.result.principalId,
            implementerPrincipalId: implAgent.result.principalId,
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBefore + 1);
      }

      // 4. Colon-delimited coupled subsystem 'capability:context-router' without mutexGroup -> FORBIDDEN; WITH mutexGroup -> ALLOWED
      const deniesBeforeColonCoupled = await countDeniedAudits(pool, companyA.companyId);
      const colonCoupledErr = await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'hard-prop-colon-coupled-fail',
          findingId: tdFinding!.findingId,
          title: 'Colon coupled without mutex',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('hard-base'),
          scopeRef: 'capability:context-router',
          mutexGroup: null,
          riskLevel: 'HIGH',
          evidenceRefs: [hardEvidenceRef],
          targetMetrics: {},
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(colonCoupledErr.message).toMatch(/coupled_subsystem_proposal_requires_mutex_group/);
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBeforeColonCoupled + 1);

      const colonCoupledWithMutex = await createSystemChangeProposal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: proposerAgent.result.principalId,
        idempotencyKey: 'hard-prop-colon-coupled-ok',
        findingId: tdFinding!.findingId,
        title: 'Colon coupled with mutex',
        baseRelease: 'v1.0.0',
        baselineHash: sha256Hex('hard-base'),
        scopeRef: 'capability:context-router',
        mutexGroup: 'mutex-context-router-hard',
        riskLevel: 'HIGH',
        evidenceRefs: [hardEvidenceRef],
        targetMetrics: {},
        costCapMicroUsd: microUsd(50_000n),
        trafficCapBps: 500,
        rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
        proposerPrincipalId: proposerAgent.result.principalId,
        implementerPrincipalId: implAgent.result.principalId,
      });
      expect(colonCoupledWithMutex.result.coupledSubsystems).toEqual(
        expect.arrayContaining(['context', 'router']),
      );

      // 5. Invalid rollbackPlan checks (VALIDATION_ERROR)
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'hard-bad-rb-blank',
          findingId: tdFinding!.findingId,
          title: 'Blank rollback release',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('hard-base'),
          scopeRef: 'capability:news-deduper',
          riskLevel: 'LOW',
          evidenceRefs: [hardEvidenceRef],
          targetMetrics: {},
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: '   ', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implAgent.result.principalId,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'hard-bad-rb-bool',
          findingId: tdFinding!.findingId,
          title: 'Non-boolean rollback flag',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('hard-base'),
          scopeRef: 'capability:news-deduper',
          riskLevel: 'LOW',
          evidenceRefs: [hardEvidenceRef],
          targetMetrics: {},
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: {
            previousReleaseRef: 'v0.9.9',
            dataMigrationCompatible: 'true' as unknown as boolean,
          },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: implAgent.result.principalId,
        }),
        'VALIDATION_ERROR',
      );

      // 6. Cross-tenant proposerPrincipalId & implementerPrincipalId -> NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'hard-cross-tenant-proposer',
          findingId: tdFinding!.findingId,
          title: 'Cross tenant proposer',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('hard-base'),
          scopeRef: 'capability:news-deduper',
          riskLevel: 'LOW',
          evidenceRefs: [hardEvidenceRef],
          targetMetrics: {},
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: companyB.founderPrincipalId,
          implementerPrincipalId: implAgent.result.principalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        createSystemChangeProposal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'hard-cross-tenant-impl',
          findingId: tdFinding!.findingId,
          title: 'Cross tenant impl',
          baseRelease: 'v1.0.0',
          baselineHash: sha256Hex('hard-base'),
          scopeRef: 'capability:news-deduper',
          riskLevel: 'LOW',
          evidenceRefs: [hardEvidenceRef],
          targetMetrics: {},
          costCapMicroUsd: microUsd(50_000n),
          trafficCapBps: 500,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposerAgent.result.principalId,
          implementerPrincipalId: companyB.founderPrincipalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 7. CREATED agent & inactive human proposer/implementer -> FORBIDDEN + durable DENY audits
      const principalGuardCases: readonly {
        readonly key: string;
        readonly actorId: PrincipalId;
        readonly proposerId: PrincipalId;
        readonly implId: PrincipalId;
      }[] = [
        {
          key: 'created-proposer',
          actorId: createdAgent.result.principalId,
          proposerId: createdAgent.result.principalId,
          implId: implAgent.result.principalId,
        },
        {
          key: 'created-impl',
          actorId: companyA.founderPrincipalId,
          proposerId: proposerAgent.result.principalId,
          implId: createdAgent.result.principalId,
        },
        {
          key: 'inactive-proposer',
          actorId: companyA.founderPrincipalId,
          proposerId: inactiveHuman.result.principalId,
          implId: implAgent.result.principalId,
        },
        {
          key: 'inactive-impl',
          actorId: companyA.founderPrincipalId,
          proposerId: proposerAgent.result.principalId,
          implId: inactiveHuman.result.principalId,
        },
      ];

      for (const tc of principalGuardCases) {
        const deniesBefore = await countDeniedAudits(pool, companyA.companyId);
        await expectOpcErrorCode(
          createSystemChangeProposal(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: tc.actorId,
            idempotencyKey: `hard-prop-principal-${tc.key}`,
            findingId: tdFinding!.findingId,
            title: `Blocked principal ${tc.key}`,
            baseRelease: 'v1.0.0',
            baselineHash: sha256Hex('hard-base'),
            scopeRef: 'capability:news-deduper',
            riskLevel: 'LOW',
            evidenceRefs: [hardEvidenceRef],
            targetMetrics: {},
            costCapMicroUsd: microUsd(50_000n),
            trafficCapBps: 500,
            rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
            proposerPrincipalId: tc.proposerId,
            implementerPrincipalId: tc.implId,
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, companyA.companyId)).toBe(deniesBefore + 1);
      }
    });
  });
});
