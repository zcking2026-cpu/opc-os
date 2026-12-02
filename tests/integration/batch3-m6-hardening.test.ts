import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  acquireComputeLease,
  assignExperimentSamples,
  completeExperiment,
  createDockerComputeTerminationVerifier,
  createExperiment,
  executeExperimentAssignment,
  executeSpeculativeBranches,
  listComputePools,
  listComputeTerminationEvidence,
  markComputeLeaseUnknown,
  promoteCognitiveStrategy,
  recordComputeHeartbeat,
  recordComputeTerminationEvidence,
  recordExperimentOutcome,
  recordRoutingFeedbackObservation,
  recordSpeculativeExecutionRun,
  registerCognitiveStrategy,
  registerComputeNode,
  registerComputePool,
  registerExperimentVariant,
  registerWeightPolicy,
  releaseComputeLease,
  runRoutingWeightCalibration,
  selectOptimalCognitiveStrategy,
  updateComputePoolObservation,
  type ComputeWorkerTerminationVerifierPort,
} from '../../packages/evolution/src/index.js';
import {
  DockerSandboxRunner,
  LocalArtifactStore,
  type SandboxRunnerPort,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  grantPermission,
  openEnvelope,
  registerProviderAccount,
  settleUsage,
  submitStepOutcome,
  transitionTask,
  updateProviderAccountVersionTag,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  microUsd,
  type CompanyId,
  type EnvelopeId,
  type MicroUsd,
  type PrincipalId,
  type WeightPolicyId,
} from '../../packages/shared/src/index.js';

const execFileAsync = promisify(execFile);

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 10,
  maxQueued: 20,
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

async function countDeniedAudits(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function seedVerifiedStepResults(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly humanId: PrincipalId;
    readonly producerId: PrincipalId;
    readonly verifierId: PrincipalId;
    readonly keyPrefix: string;
    readonly verdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN')[];
  },
): Promise<
  readonly {
    readonly stepResultId: string;
    readonly taskId: ReturnType<typeof createTask> extends Promise<infer R>
      ? R extends { readonly result: { readonly taskId: infer T } }
        ? T
        : never
      : never;
    readonly stepId: ReturnType<typeof createTask> extends Promise<infer R>
      ? R extends { readonly result: { readonly steps: readonly (infer S)[] } }
        ? S extends { readonly stepId: infer SI }
          ? SI
          : never
        : never
      : never;
    readonly runId: ReturnType<typeof claimStep> extends Promise<infer R>
      ? R extends { readonly result: { readonly runId: infer RI } }
        ? RI
        : never
      : never;
  }[]
> {
  const task = await createTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-task`,
    title: `Step Batch ${params.keyPrefix}`,
    steps: params.verdicts.map((_, i) => ({ stepKey: `s-${i}`, title: `Step ${i}` })),
  });
  await transitionTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-ready`,
    taskId: task.result.taskId,
    targetStatus: 'READY',
    expectedVersion: task.result.version,
  });

  const seededSteps: {
    readonly stepResultId: string;
    readonly taskId: typeof task.result.taskId;
    readonly stepId: (typeof task.result.steps)[number]['stepId'];
    readonly runId: Awaited<ReturnType<typeof claimStep>>['result']['runId'];
  }[] = [];
  for (let i = 0; i < params.verdicts.length; i += 1) {
    const step = task.result.steps[i]!;
    const verdict = params.verdicts[i]!;
    const claim = await claimStep(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.producerId,
      stepId: step.stepId,
      idempotencyKey: `${params.keyPrefix}-claim-${i}`,
    });
    const sub = await submitStepOutcome(bus, {
      kind: 'submit_result',
      companyId: params.companyId,
      actorPrincipalId: params.producerId,
      taskId: task.result.taskId,
      stepId: step.stepId,
      runId: claim.result.runId,
      leaseId: claim.result.leaseId,
      fencingEpoch: claim.result.fencingEpoch,
      idempotencyKey: `${params.keyPrefix}-sub-${i}`,
      output: { idx: i },
    });
    if (sub.result.kind !== 'submit_result') {
      throw new Error('Expected submit_result');
    }
    if (verdict === 'PASS' || verdict === 'FAIL') {
      await verifyStep(bus, {
        companyId: params.companyId,
        actorPrincipalId: params.verifierId,
        stepId: step.stepId,
        verdict,
        evidenceRef: `ev://${params.keyPrefix}/${i}`,
        idempotencyKey: `${params.keyPrefix}-ver-${i}`,
      });
    }
    seededSteps.push({
      stepResultId: sub.result.stepResultId,
      taskId: task.result.taskId,
      stepId: step.stepId,
      runId: claim.result.runId,
    });
  }
  return seededSteps;
}

async function seedObsForBatch(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly humanId: PrincipalId;
    readonly producerId: PrincipalId;
    readonly verifierId: PrincipalId;
    readonly settlerId: PrincipalId;
    readonly envelopeId: EnvelopeId;
    readonly policyId: WeightPolicyId;
    readonly profileKey: string;
    readonly domain: string;
    readonly providerAccountId: string;
    readonly keyPrefix: string;
    readonly verdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN')[];
    readonly amountMicroUsd: MicroUsd;
  },
): Promise<readonly string[]> {
  const srEntries = await seedVerifiedStepResults(bus, params);
  for (let i = 0; i < srEntries.length; i += 1) {
    const entry = srEntries[i]!;
    await settleUsage(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.settlerId,
      idempotencyKey: `${params.keyPrefix}-usage-${i}`,
      envelopeId: params.envelopeId,
      providerAccount: params.providerAccountId,
      billLine: `${params.keyPrefix}-bill-${i}`,
      amountMicroUsd: params.amountMicroUsd,
      taskId: entry.taskId,
      stepId: entry.stepId,
      runId: entry.runId,
      principalId: params.producerId,
      metadata: {
        runId: entry.runId,
        profileKey: params.profileKey,
        domain: params.domain,
      },
    });
    await recordRoutingFeedbackObservation(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.humanId,
      idempotencyKey: `${params.keyPrefix}-obs-${i}`,
      policyId: params.policyId,
      profileKey: params.profileKey,
      domain: params.domain,
      providerAccountId: params.providerAccountId,
      stepResultId: entry.stepResultId,
    });
  }
  return srEntries.map((e) => e.stepResultId);
}

describe('Batch 3 M6 CrossVerify Hardening (B3 F-004, B3 F-005, B3 F-006, B3 F-007)', () => {
  it('B3 F-004: enforces authoritative DB routing feedback observations, rejects agent/spoofed metrics, holds on zero new obs, and forces FREEZE_ROLLBACK on provider_version_tag mutation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'B3 F004 Calibration Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-f004-boot',
      });

      const workerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-agent',
        kind: 'agent',
        name: 'Worker Agent',
        permissions: ['capability.publish', 'step.claim', 'step.result.submit', 'view.query'],
      });
      const verifierSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-svc',
        kind: 'service',
        name: 'Verifier Service',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });

      const provider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-prov',
        providerName: 'anthropic-prod',
        accountFingerprint: `fp-b3-f004-${randomUUID()}`,
        credentialRef: 'secret://b3-f004/anthropic',
        providerVersionTag: 'claude-v1',
      });
      const providerAccountId = provider.result.providerAccountId;

      const obsEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-env',
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: seeded.founderPrincipalId,
        label: 'B3 F004 Observation Envelope',
        capMicroUsd: microUsd(2_000_000n),
      });

      const policy = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-wp',
        scope: 'domain:coding',
        mode: 'AUTO',
        bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, deep: 6_000 },
        baselineCostMicroUsd: microUsd(10_000n),
        explorationCapMicroUsd: microUsd(1_000_000n),
        cooldownSeconds: 0,
        minSampleSize: 20,
        hysteresisMinGainBps: 100,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:b3-f004',
      });

      // Seed 1 verified step result with settled usage_entry for RBAC / duplicate / constraint tests
      const singleSrEntries = await seedVerifiedStepResults(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: workerAgent.result.principalId,
        verifierId: verifierSvc.result.principalId,
        keyPrefix: 'b3-f004-single',
        verdicts: ['PASS'],
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-single-usage',
        envelopeId: obsEnvelope.result.envelopeId,
        providerAccount: providerAccountId,
        billLine: 'b3-f004-single-bill',
        amountMicroUsd: microUsd(9_700n),
        taskId: singleSrEntries[0]!.taskId,
        stepId: singleSrEntries[0]!.stepId,
        runId: singleSrEntries[0]!.runId,
        principalId: workerAgent.result.principalId,
        metadata: {
          runId: singleSrEntries[0]!.runId,
          profileKey: 'fast',
          domain: 'coding',
        },
      });

      const deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // 1. Agent attempting recordRoutingFeedbackObservation or updateProviderAccountVersionTag is rejected (FORBIDDEN + DENY audit)
      await expectOpcErrorCode(
        recordRoutingFeedbackObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          idempotencyKey: 'b3-f004-agent-obs-deny',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId,
          stepResultId: singleSrEntries[0]!.stepResultId,
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        updateProviderAccountVersionTag(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          idempotencyKey: 'b3-f004-agent-tag-deny',
          providerAccountId,
          providerVersionTag: 'claude-spoof',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 2);

      // 2. DB constraint rejects source-free observation inserts; duplicate stepResultId is rejected with CONFLICT_CAS
      await expect(
        pool.query(
          `INSERT INTO opc.routing_feedback_observation (
             id, company_id, policy_id, profile_key, domain, provider_account_id, provider_version_tag,
             step_result_id, experiment_outcome_id, outcome, net_gain_bps, observed_cost_micro_usd,
             recorded_by_principal_id
           ) VALUES ($1, $2, $3, 'fast', 'coding', $4, 'claude-v1', NULL, NULL, 'PASS', 300, 0, $5)`,
          [
            randomUUID(),
            seeded.companyId,
            policy.result.policyId,
            providerAccountId,
            seeded.founderPrincipalId,
          ],
        ),
      ).rejects.toThrow();

      await recordRoutingFeedbackObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-first-obs',
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        stepResultId: singleSrEntries[0]!.stepResultId,
      });
      await expectOpcErrorCode(
        recordRoutingFeedbackObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f004-dup-sr',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId,
          stepResultId: singleSrEntries[0]!.stepResultId,
        }),
        'CONFLICT_CAS',
      );

      // 3. Caller passing sampleSize/observedPasses inconsistent with DB is rejected (VALIDATION_ERROR)
      await expectOpcErrorCode(
        runRoutingWeightCalibration(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'b3-f004-spoof-counts',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId,
          proposedWeightBps: 5_000,
          sampleSize: 50,
          observedPasses: 50,
          unknownCount: 0,
        }),
        'VALIDATION_ERROR',
      );

      // Caller passing wrong providerVersionTag is also rejected (VALIDATION_ERROR)
      await expectOpcErrorCode(
        runRoutingWeightCalibration(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'b3-f004-spoof-tag',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId,
          providerVersionTag: 'spoofed-v99',
          proposedWeightBps: 5_000,
        }),
        'VALIDATION_ERROR',
      );

      // 4. Real observations (1 + 24 = 25 PASS) yield ADJUST (4000 -> 4500)
      await seedObsForBatch(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: workerAgent.result.principalId,
        verifierId: verifierSvc.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        keyPrefix: 'b3-f004-batch1',
        verdicts: Array.from({ length: 24 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(9_700n),
      });

      const adjustOk = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifierSvc.result.principalId,
        idempotencyKey: 'b3-f004-adj-ok',
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        proposedWeightBps: 5_000,
      });
      expect(adjustOk.result.decision.action).toBe('ADJUST');
      expect(adjustOk.result.policy.activeWeights['fast']).toBe(4_500);
      expect(adjustOk.result.snapshot.sampleSize).toBe(25);
      expect(adjustOk.result.snapshot.observedPasses).toBe(25);
      expect(adjustOk.result.snapshot.providerVersionTag).toBe('claude-v1');

      // 5. Zero new observations after last_calibrated_at yields HOLD (no weight update)
      const zeroNewObsHold = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifierSvc.result.principalId,
        idempotencyKey: 'b3-f004-zero-new-hold',
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        proposedWeightBps: 5_500,
      });
      expect(zeroNewObsHold.result.decision.action).toBe('HOLD');
      expect(zeroNewObsHold.result.decision.reasons).toContain('insufficient_samples_cold_start_unknown');
      expect(zeroNewObsHold.result.snapshot.sampleSize).toBe(0);
      expect(zeroNewObsHold.result.policy.activeWeights['fast']).toBe(4_500);

      // 6. Mutating provider_account.provider_version_tag forces effectiveVersionDriftDetected=true -> FREEZE_ROLLBACK EVEN IF caller passes versionDriftDetected: false!
      await updateProviderAccountVersionTag(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-update-tag-v2',
        providerAccountId,
        providerVersionTag: 'claude-v2',
      });
      await seedObsForBatch(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: workerAgent.result.principalId,
        verifierId: verifierSvc.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        keyPrefix: 'b3-f004-batch-v2',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(9_600n),
      });

      const forcedDrift = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifierSvc.result.principalId,
        idempotencyKey: 'b3-f004-forced-drift',
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        proposedWeightBps: 5_000,
        versionDriftDetected: false,
      });
      expect(forcedDrift.result.decision.action).toBe('FREEZE_ROLLBACK');
      expect(forcedDrift.result.decision.reasons).toContain('provider_or_profile_version_drift_detected');
      expect(forcedDrift.result.policy.frozen).toBe(true);
      expect(forcedDrift.result.policy.activeWeights['fast']).toBe(4_000);
      expect(forcedDrift.result.snapshot.providerVersionTag).toBe('claude-v2');
    });
  });

  it('B3 F-007: enforces live DB opc.grant_record authorization in selectOptimalCognitiveStrategy (rejects ungranted principals even with authorizedStrategyIds, grants enable, revoking immediately blocks)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'B3 F007 Grant Enforcement Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-f007-boot',
      });

      const ungrantedAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-agent',
        kind: 'agent',
        name: 'Ungranted Selector Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['view.query', 'org.request.route'],
      });

      // Register and promote a valid ACTIVE cognitive strategy via completed holdout experiment
      const strategy = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-strat',
        name: 't5-restricted-reasoning',
        domain: 'legal',
        tier: 'T5',
        modelRef: 'frontier-legal-v1',
        ragConfig: { rrfK: 60 },
        capabilities: {
          allowedResidencies: ['US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: true,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: microUsd(4_000n),
          retrievalCostMicroUsd: microUsd(500n),
          toolCostMicroUsd: microUsd(0n),
          verificationCostMicroUsd: microUsd(500n),
          reworkProbUpperBps: 0,
          reworkCostMicroUsd: microUsd(0n),
          delayLossMicroUsd: microUsd(0n),
          scarceQuotaOpportunityCostMicroUsd: microUsd(0n),
          tailLatencyMs: 250,
        },
        verificationTier: 'rubric',
        reasoningEffort: 'high',
        dataResidency: 'US',
        qualityLowerBoundBps: 9_200,
        fitScoreBps: 9_100,
      });

      const exp = await createExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-exp',
        name: 'F007 Holdout',
        protocolHash: sha256Hex('f007-proto'),
        datasetRef: 'holdout:f007',
        holdoutHash: sha256Hex('f007-holdout'),
        rubricHash: sha256Hex('f007-rubric'),
        maxAllowedRegressionBps: 0,
        amortizationRuns: 5,
      });
      const baseVar = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-v-base',
        experimentId: exp.result.experimentId,
        armCode: 'BASELINE',
        role: 'BASELINE',
        namespaceKey: 'ns:f007:base',
      });
      const treatVar = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-v-treat',
        experimentId: exp.result.experimentId,
        armCode: 't5-restricted-reasoning',
        role: 'VARIANT',
        namespaceKey: 'ns:f007:treat',
      });
      const assigned = await assignExperimentSamples(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-assign',
        experimentId: exp.result.experimentId,
        sampleKeys: ['s1', 's2', 's3', 's4', 's5'],
      });
      for (const [tag, vId, ns] of [
        ['base', baseVar.result.variantId, 'ns:f007:base'],
        ['treat', treatVar.result.variantId, 'ns:f007:treat'],
      ] as const) {
        const armAssigns = assigned.result.assignments.filter((a) => a.variantId === vId);
        for (let i = 0; i < armAssigns.length; i += 1) {
          const exec = await executeExperimentAssignment(
            bus,
            {
              armRunner: {
                executeArm: async () => ({
                  outputBytes: `f007-${tag}-${i}`,
                  directInferenceMicroUsd: microUsd(2_000n),
                  durationMs: 100,
                }),
              },
              outputEvaluator: { evaluateOutput: () => 'PASS' },
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: seeded.founderPrincipalId,
              idempotencyKey: `b3-f007-exec-${tag}-${i}`,
              experimentId: exp.result.experimentId,
              assignmentId: armAssigns[i]!.assignmentId,
            },
          );
          await recordExperimentOutcome(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: `b3-f007-out-${tag}-${i}`,
            experimentId: exp.result.experimentId,
            variantId: vId,
            assignmentId: armAssigns[i]!.assignmentId,
            executionId: exec.result.executionId,
            namespaceKey: ns,
            verdict: 'PASS',
            directInferenceMicroUsd: microUsd(2_000n),
            durationMs: 100,
          });
        }
      }
      await completeExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-complete',
        experimentId: exp.result.experimentId,
        targetStatus: 'COMPLETED',
      });
      await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f007-prom',
        strategyId: strategy.result.strategyId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
        experimentId: exp.result.experimentId,
        minHoldoutSamples: 5,
      });

      const requirements = {
        requiredResidency: 'US',
        requiredModalities: ['text'],
        requiresStructuredOutput: true,
        requiresTools: true,
        requiresReasoningEffort: true,
        deterministicCapable: false,
        qualityFloorBps: 8_500,
        deadlineMs: 1_000,
        maxBudgetMicroUsd: microUsd(100_000n),
      };

      // 1. Principal without DB grant is rejected even when passing authorizedStrategyIds!
      const withoutGrant = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ungrantedAgent.result.principalId,
        domain: 'legal',
        requirements,
        authorizedStrategyIds: [strategy.result.strategyId],
      });
      expect(withoutGrant.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(withoutGrant.result.selected).toBeNull();
      expect(withoutGrant.result.rejections).toContainEqual({
        profileId: strategy.result.strategyId,
        reasons: ['unauthorized_profile'],
      });

      // 2. Granting 'strategy.select' enables selection
      const grantRes = await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: ungrantedAgent.result.principalId,
        permission: 'strategy.select',
        scopeRef: 'domain:legal',
        purpose: 'Allow legal domain cognitive strategy selection',
        idempotencyKey: 'b3-f007-grant-select',
      });

      const withGrant = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ungrantedAgent.result.principalId,
        domain: 'legal',
        requirements,
      });
      expect(withGrant.result.status).toBe('SELECTED');
      expect(withGrant.result.selected?.profileId).toBe(strategy.result.strategyId);

      // 3. Revoking the grant immediately blocks selection again
      await pool.query(
        `UPDATE opc.grant_record
         SET revoked_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, grantRes.result.grantId],
      );

      const afterRevoke = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ungrantedAgent.result.principalId,
        domain: 'legal',
        requirements,
        authorizedStrategyIds: [strategy.result.strategyId],
      });
      expect(afterRevoke.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(afterRevoke.result.selected).toBeNull();
      expect(afterRevoke.result.rejections).toContainEqual({
        profileId: strategy.result.strategyId,
        reasons: ['unauthorized_profile'],
      });
    });
  });

  it('B3 F-005: executes 4-phase reserve-first Docker speculative branches, settles usage_entry for ALL branches (including loser & over-cap), enforces non-agent VerifyStep SoD, and rejects forged recordSpeculativeExecutionRun', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-b3-f005-art-'));
    const containerPrefix = `opc-b3-f005-${randomUUID().slice(0, 8)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempArtDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'B3 F005 Speculative Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b3-f005-boot',
        });

        const producerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-producer',
          kind: 'agent',
          name: 'Speculative Producer Agent',
          agentLifecycle: 'ACTIVE',
          permissions: [
            'org.request.route',
            'step.claim',
            'step.result.submit',
            'step.verify',
            'view.query',
          ],
        });
        const verifierService = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-verifier-svc',
          kind: 'service',
          name: 'Independent Speculative Service Verifier',
          permissions: ['step.verify', 'usage.settle', 'view.query'],
        });

        const envelope = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-env',
          accountId: seeded.budgetAccountId,
          ownerPrincipalId: producerAgent.result.principalId,
          label: 'Speculative Root Envelope',
          capMicroUsd: microUsd(500_000n),
        });

        const task = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-task',
          title: 'B3 F005 Speculative Execution',
          steps: [
            { stepKey: 's-ok', title: 'Normal Speculative Step' },
            { stepKey: 's-overcap', title: 'Over-Cap Speculative Step' },
          ],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-task-ready',
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: task.result.version,
        });
        const sOkId = task.result.steps[0]!.stepId;
        const sOverCapId = task.result.steps[1]!.stepId;

        // 1. Forged recordSpeculativeExecutionRun without real settled opc.speculative_branch_receipt rows is rejected (FORBIDDEN + DENY audit)
        const deniesBefore = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: producerAgent.result.principalId,
            idempotencyKey: 'b3-f005-forged-run',
            speculationBatchKey: 'forged-batch-no-receipts',
            taskId: task.result.taskId,
            stepId: sOkId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(50_000n),
            branches: [
              {
                branchRef: 'fake-1',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_500,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'fake-2',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: false,
                qualityScoreBps: 5_000,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 1);

        // 2. Caller verifierPrincipalId override is rejected (VALIDATION_ERROR), and self-verification via trustedVerifierPrincipalId is rejected (SEPARATION_OF_DUTIES_VIOLATION)
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            { sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: producerAgent.result.principalId,
              idempotencyKey: 'b3-f005-caller-verifier-deny',
              speculationBatchKey: 'batch-caller-verifier',
              taskId: task.result.taskId,
              stepId: sOkId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: microUsd(50_000n),
              producerPrincipalId: producerAgent.result.principalId,
              verifierPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'b1',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('x')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
                {
                  branchRef: 'b2',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('y')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
              ],
            } as unknown as Parameters<typeof executeSpeculativeBranches>[2],
          ),
          'VALIDATION_ERROR',
        );
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            {
              sandboxRunner,
              artifactStore,
              settlerPrincipalId: verifierService.result.principalId,
              trustedVerifierPrincipalId: producerAgent.result.principalId,
              branchOutputEvaluator: () => 'PASS',
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: producerAgent.result.principalId,
              idempotencyKey: 'b3-f005-self-verify-deny',
              speculationBatchKey: 'batch-self-verify',
              taskId: task.result.taskId,
              stepId: sOkId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: microUsd(50_000n),
              producerPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'b1',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('x')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
                {
                  branchRef: 'b2',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('y')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
              ],
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );

        // 3. Normal 4-phase reserve-first Docker speculative execution:
        //    Executes 2 branches in networkMode='none' Docker, settles opc.usage_entry for BOTH (winner + loser),
        //    commits ONE verified winner in opc.step_result + opc.speculative_execution_run.
        const okRun = await executeSpeculativeBranches(
          bus,
          {
            sandboxRunner,
            artifactStore,
            settlerPrincipalId: verifierService.result.principalId,
            trustedVerifierPrincipalId: verifierService.result.principalId,
            measureBranchCost: ({ branchRef }) =>
              branchRef === 'winner-branch' ? microUsd(22_000n) : microUsd(18_000n),
            branchOutputEvaluator: ({ outputText }) =>
              outputText === 'winner-output' || outputText === 'loser-output'
                ? { passed: true }
                : 'FAIL',
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: producerAgent.result.principalId,
            idempotencyKey: 'b3-f005-ok-run',
            speculationBatchKey: 'b3-f005-batch-ok',
            taskId: task.result.taskId,
            stepId: sOkId,
            envelopeId: envelope.result.envelopeId,
            rootBudgetCapMicroUsd: microUsd(60_000n),
            producerPrincipalId: producerAgent.result.principalId,
            branches: [
              {
                branchRef: 'winner-branch',
                reservedMicroUsd: microUsd(25_000n),
                scriptSource: "open('/output/result.txt', 'w').write('winner-output')\n",
                outputFilePath: 'result.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 9_600,
              },
              {
                branchRef: 'loser-branch',
                reservedMicroUsd: microUsd(25_000n),
                scriptSource: "open('/output/result.txt', 'w').write('loser-output')\n",
                outputFilePath: 'result.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 7_200,
              },
            ],
          },
        );

        expect(okRun.result.winnerBranchRef).toBe('winner-branch');
        expect(okRun.result.discardedBranchRefs).toEqual(['loser-branch']);
        expect(okRun.result.totalBranchesCostMicroUsd).toBe(microUsd(40_000n));
        expect(okRun.result.winningStepResultId).toBeTruthy();
        expect(okRun.result.usageEntryIds).toHaveLength(2);

        // Verify BOTH winner and loser have settled usage_entry rows and artifacts
        const usageOkRes = await pool.query<{ readonly amount: string; readonly bill_line: string }>(
          `SELECT amount::text AS amount, bill_line
           FROM opc.usage_entry
           WHERE company_id = $1 AND step_id = $2
           ORDER BY bill_line ASC`,
          [seeded.companyId, sOkId],
        );
        expect(usageOkRes.rows).toEqual([
          { amount: '18000', bill_line: 'speculative:b3-f005-batch-ok:loser-branch' },
          { amount: '22000', bill_line: 'speculative:b3-f005-batch-ok:winner-branch' },
        ]);

        // Verify AT MOST ONE PASS step_result committed on sOkId
        const srOkRes = await pool.query<{
          readonly id: string;
          readonly verdict: string;
          readonly verifier_principal_id: string | null;
        }>(
          `SELECT id, verdict, verifier_principal_id
           FROM opc.step_result
           WHERE company_id = $1 AND step_id = $2`,
          [seeded.companyId, sOkId],
        );
        expect(srOkRes.rows).toHaveLength(1);
        expect(srOkRes.rows[0]!.id).toBe(okRun.result.winningStepResultId);
        expect(srOkRes.rows[0]!.verdict).toBe('PASS');
        expect(srOkRes.rows[0]!.verifier_principal_id).toBe(verifierService.result.principalId);

        // 4. Over-cap scenario: reserved within cap (40_000n <= 50_000n), actual cost exceeds rootBudgetCapMicroUsd (30_000n + 30_000n = 60_000n > 50_000n)
        //    ALL executed branches STILL have truthful settled opc.usage_entry rows, NO winner is promoted, and over-cap fails closed with BUDGET_EXCEEDED!
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            {
              sandboxRunner,
              artifactStore,
              settlerPrincipalId: verifierService.result.principalId,
              trustedVerifierPrincipalId: verifierService.result.principalId,
              measureBranchCost: () => microUsd(30_000n),
              branchOutputEvaluator: () => ({ passed: true }),
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: producerAgent.result.principalId,
              idempotencyKey: 'b3-f005-overcap-run',
              speculationBatchKey: 'b3-f005-batch-overcap',
              taskId: task.result.taskId,
              stepId: sOverCapId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: microUsd(50_000n),
              producerPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'over-a',
                  reservedMicroUsd: microUsd(20_000n),
                  scriptSource: "open('/output/result.txt', 'w').write('over-a')\n",
                  outputFilePath: 'result.txt',
                  timeoutMs: 15_000,
                  qualityScoreBps: 9_500,
                },
                {
                  branchRef: 'over-b',
                  reservedMicroUsd: microUsd(20_000n),
                  scriptSource: "open('/output/result.txt', 'w').write('over-b')\n",
                  outputFilePath: 'result.txt',
                  timeoutMs: 15_000,
                  qualityScoreBps: 8_500,
                },
              ],
            },
          ),
          'BUDGET_EXCEEDED',
        );

        // Both over-cap branches MUST have truthful settled usage_entry rows
        const usageOverCapRes = await pool.query<{ readonly amount: string; readonly bill_line: string }>(
          `SELECT amount::text AS amount, bill_line
           FROM opc.usage_entry
           WHERE company_id = $1 AND step_id = $2
           ORDER BY bill_line ASC`,
          [seeded.companyId, sOverCapId],
        );
        expect(usageOverCapRes.rows).toEqual([
          { amount: '30000', bill_line: 'speculative:b3-f005-batch-overcap:over-a' },
          { amount: '30000', bill_line: 'speculative:b3-f005-batch-overcap:over-b' },
        ]);

        // Zero step_result and zero speculative_execution_run committed for over-cap step
        const srOverCapRes = await pool.query<{ readonly id: string }>(
          `SELECT id FROM opc.step_result WHERE company_id = $1 AND step_id = $2`,
          [seeded.companyId, sOverCapId],
        );
        expect(srOverCapRes.rows).toHaveLength(0);
        const specRunOverCapRes = await pool.query<{ readonly id: string }>(
          `SELECT id FROM opc.speculative_execution_run WHERE company_id = $1 AND step_id = $2`,
          [seeded.companyId, sOverCapId],
        );
        expect(specRunOverCapRes.rows).toHaveLength(0);

        const { stdout: leftoverContainers } = await execFileAsync('docker', [
          'ps',
          '-a',
          '-q',
          '--filter',
          `name=${containerPrefix}`,
        ]);
        expect(leftoverContainers.trim()).toBe('');
      });
    } finally {
      await rm(tempArtDir, { recursive: true, force: true });
    }
  });

  it('B3 F-006: requires non-agent operator, FENCED/OFFLINE node, and verified Docker worker termination evidence before releasing UNKNOWN_DISCONNECTED compute leases', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'B3 F006 Compute Termination Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-f006-boot',
      });

      const holderAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-agent',
        kind: 'agent',
        name: 'Compute Holder Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const nodeSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-svc',
        kind: 'service',
        name: 'GPU Node Host Service',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });

      const computePool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-pool',
        poolKey: 'gpu-f006-0',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 24_576,
        slotCapacity: 4,
        emergencyReserveSlots: 0,
        maxTempCelsius: 85,
        maxObservationAgeSec: 120,
        hwAmortizationMicroUsdPerHour: microUsd(3_600_000n),
        energyMicroUsdPerHour: microUsd(720_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-obs',
        poolId: computePool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 24_576,
        observedSlots: 4,
        observedTempCelsius: 58,
        capacityEvidenceRef: 'nvidia-smi://f006/init',
      });
      const node = await registerComputeNode(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-node',
        poolId: computePool.result.poolId,
        servicePrincipalId: nodeSvc.result.principalId,
        deploymentVersion: 'v1.0.0',
        failureDomain: 'rack-a',
        bootNonce: 'f006-boot-nonce',
        activeSessionRef: 'f006-sess-1',
      });

      const acquired = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: holderAgent.result.principalId,
        idempotencyKey: 'b3-f006-lease',
        poolId: computePool.result.poolId,
        nodeId: node.result.nodeId,
        holderPrincipalId: holderAgent.result.principalId,
        requiredVramMb: 12_288,
        requiredSlots: 2,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      const leaseId = acquired.result.lease.leaseId;

      await markComputeLeaseUnknown(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-mark-unknown',
        leaseId,
        reason: 'network_partition',
      });

      const dockerVerifier = createDockerComputeTerminationVerifier();
      const liveVerifier: ComputeWorkerTerminationVerifierPort = {
        verifyWorkerTerminated: async () => ({
          terminated: false,
          verifierSource: 'mock_live_probe',
          exitEvidenceHash: sha256Hex('still-running'),
          reason: 'worker_process_still_alive',
        }),
      };
      const passVerifier: ComputeWorkerTerminationVerifierPort = {
        verifyWorkerTerminated: async () => ({
          terminated: true,
          verifierSource: 'mock_verified_stop',
          exitEvidenceHash: sha256Hex('stopped-ok'),
        }),
      };

      const deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // 1. Agent calling recordComputeTerminationEvidence or releaseComputeLease on UNKNOWN_DISCONNECTED fails with FORBIDDEN
      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, dockerVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: holderAgent.result.principalId,
          idempotencyKey: 'b3-f006-agent-term-deny',
          leaseId,
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: holderAgent.result.principalId,
          idempotencyKey: 'b3-f006-agent-rel-deny',
          leaseId,
          releaseEvidenceRef: randomUUID(),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 2);

      // 2. Arbitrary string or non-existent UUID passed as releaseEvidenceRef fails closed without freeing pool capacity
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-arbitrary-ref',
          leaseId,
          releaseEvidenceRef: 'arbitrary-string-evidence',
        }),
        'CONFLICT_CAS',
      );
      await expectOpcErrorCode(
        releaseComputeLease(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-missing-uuid-ref',
          leaseId,
          releaseEvidenceRef: randomUUID(),
        }),
        'CONFLICT_CAS',
      );

      // 3. Node still ACTIVE (not FENCED/OFFLINE) fails closed without creating evidence or freeing pool capacity
      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, passVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-active-node-deny',
          leaseId,
        }),
        'CONFLICT_CAS',
      );

      // Fence node (now FENCED), keeping pool capacity reserved
      await recordComputeHeartbeat(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-fence-node',
        nodeId: node.result.nodeId,
        bootNonce: 'f006-boot-nonce',
        activeSessionRef: 'f006-sess-fenced',
        nextStatus: 'FENCED',
      });

      // 4. Live/running worker verifier returning terminated: false fails closed without creating evidence or freeing capacity
      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, liveVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-live-worker-deny',
          leaseId,
        }),
        'CONFLICT_CAS',
      );

      // 5. Real Docker check: spin up an actual labeled container for leaseId, verify createDockerComputeTerminationVerifier()
      //    detects the live container (terminated: false -> CONFLICT_CAS), then prove empty Docker listing ALSO fails closed,
      //    and finally run an exited container with all 4 exact labels to confirm termination and allow lease release!
      const containerName = `opc-b3-f006-${randomUUID().slice(0, 8)}`;
      const exitedContainerName = `opc-b3-f006-exit-${randomUUID().slice(0, 8)}`;
      let containerStarted = false;
      try {
        await execFileAsync('docker', [
          'run',
          '-d',
          '--rm',
          '--name',
          containerName,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${leaseId}`,
          '--label',
          `opc.compute_node_id=${node.result.nodeId}`,
          '--label',
          `opc.boot_nonce=${acquired.result.lease.boundBootNonce!}`,
          '--label',
          `opc.workload_ref=${acquired.result.lease.workloadRef!}`,
          'python:3.11-alpine',
          'sleep',
          '30',
        ]);
        containerStarted = true;

        await expectOpcErrorCode(
          recordComputeTerminationEvidence(bus, dockerVerifier, {
            companyId: seeded.companyId,
            actorPrincipalId: nodeSvc.result.principalId,
            idempotencyKey: 'b3-f006-docker-live-deny',
            leaseId,
          }),
          'CONFLICT_CAS',
        );

        const evMid = await listComputeTerminationEvidence(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          leaseId,
        });
        expect(evMid.result).toHaveLength(0);

        const poolsMid = await listComputePools(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
        });
        expect(poolsMid.result[0]!.vramReservedMb).toBe(12_288);
        expect(poolsMid.result[0]!.slotsReserved).toBe(2);

        await execFileAsync('docker', ['rm', '-f', containerName]);
        containerStarted = false;
      } finally {
        if (containerStarted) {
          await execFileAsync('docker', ['rm', '-f', containerName]).catch(() => undefined);
        }
      }

      // Empty Docker listing fails closed (`CONFLICT_CAS`)
      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, dockerVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-docker-empty-deny',
          leaseId,
        }),
        'CONFLICT_CAS',
      );

      let verifiedEvidence: Awaited<ReturnType<typeof recordComputeTerminationEvidence>>;
      try {
        await execFileAsync('docker', [
          'run',
          '--name',
          exitedContainerName,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${leaseId}`,
          '--label',
          `opc.compute_node_id=${node.result.nodeId}`,
          '--label',
          `opc.boot_nonce=${acquired.result.lease.boundBootNonce!}`,
          '--label',
          `opc.workload_ref=${acquired.result.lease.workloadRef!}`,
          'python:3.11-alpine',
          'true',
        ]);

        verifiedEvidence = await recordComputeTerminationEvidence(bus, dockerVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-docker-stopped-ok',
          leaseId,
        });
        expect(verifiedEvidence.result.verifiedStopped).toBe(true);
        expect(verifiedEvidence.result.verifierSource).toBe('docker_runtime_inspect');
        expect(verifiedEvidence.result.nodeId).toBe(node.result.nodeId);
        expect(verifiedEvidence.result.leaseEpoch).toBe(2);
      } finally {
        await execFileAsync('docker', ['rm', '-f', exitedContainerName]).catch(() => undefined);
      }

      const released = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-release-ok',
        leaseId,
        releaseEvidenceRef: verifiedEvidence.result.evidenceId,
        durationMsOverride: 1_000,
      });
      expect(released.result.lease.state).toBe('RELEASED');
      expect(released.result.pool.vramReservedMb).toBe(0);
      expect(released.result.pool.slotsReserved).toBe(0);
    });
  });

  it('B3 F-004 Round-3: rejects caller netGainBps/explorationCostMicroUsd, enforces usage_entry attribution & auto-stamps providerVersionTag, derives gain/cost server-side, and freezes on mixed window versions', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'B3 F004 R3 Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-f004-r3-boot',
      });
      const workerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-r3-agent',
        kind: 'agent',
        name: 'R3 Worker Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['step.claim', 'step.result.submit', 'view.query'],
      });
      const verifierSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-r3-svc',
        kind: 'service',
        name: 'R3 Verifier Service',
        permissions: ['capability.publish', 'step.verify', 'usage.settle', 'view.query'],
        issueApiToken: true,
      });
      const provA = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-r3-provA',
        providerName: 'openai-r3-a',
        accountFingerprint: `fp-r3-a-${randomUUID()}`,
        credentialRef: 'secret://r3/a',
        providerVersionTag: 'v1.0',
      });
      const provB = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-r3-provB',
        providerName: 'openai-r3-b',
        accountFingerprint: `fp-r3-b-${randomUUID()}`,
        credentialRef: 'secret://r3/b',
        providerVersionTag: 'v1.0',
      });
      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-r3-env',
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: seeded.founderPrincipalId,
        label: 'R3 Obs Env',
        capMicroUsd: microUsd(5_000_000n),
      });
      const policy = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-r3-wp',
        scope: 'domain:r3',
        mode: 'AUTO',
        bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, deep: 6_000 },
        baselineCostMicroUsd: microUsd(10_000n),
        explorationCapMicroUsd: microUsd(500_000n),
        cooldownSeconds: 0,
        minSampleSize: 4,
        hysteresisMinGainBps: 100,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:r3-f004',
      });

      const srEntries = await seedVerifiedStepResults(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: workerAgent.result.principalId,
        verifierId: verifierSvc.result.principalId,
        keyPrefix: 'r3-f004-attr',
        verdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'FAIL', 'PASS'],
      });

      const app = createOpcServer({ pool, bus });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;

        // 1. Reject caller netGainBps & explorationCostMicroUsd overrides at service AND HTTP layers
        await expectOpcErrorCode(
          recordRoutingFeedbackObservation(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'r3-svc-netgain-reject',
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            stepResultId: srEntries[0]!.stepResultId,
            netGainBps: 999,
          } as unknown as Parameters<typeof recordRoutingFeedbackObservation>[1]),
          'VALIDATION_ERROR',
        );
        await expectOpcErrorCode(
          runRoutingWeightCalibration(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: verifierSvc.result.principalId,
            idempotencyKey: 'r3-svc-expcost-reject',
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            proposedWeightBps: 5_000,
            explorationCostMicroUsd: microUsd(1n),
          } as unknown as Parameters<typeof runRoutingWeightCalibration>[1]),
          'VALIDATION_ERROR',
        );

        const httpObsOverrideRes = await fetch(baseUrl + '/api/optimize/feedback-observations', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            stepResultId: srEntries[0]!.stepResultId,
            netGainBps: 999,
            idempotencyKey: 'r3-http-netgain-reject',
          }),
        });
        expect(httpObsOverrideRes.status).toBe(400);

        const httpCalOverrideRes = await fetch(
          baseUrl + `/api/optimize/weight-policies/${policy.result.policyId}/calibrate`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${founderToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              profileKey: 'fast',
              domain: 'r3',
              providerAccountId: provA.result.providerAccountId,
              proposedWeightBps: 5_000,
              explorationCostMicroUsd: '1',
              idempotencyKey: 'r3-http-expcost-reject',
            }),
          },
        );
        expect(httpCalOverrideRes.status).toBe(400);

        // 2. Reject missing usage_entry (srEntries[0]) -> VALIDATION_ERROR
        await expectOpcErrorCode(
          recordRoutingFeedbackObservation(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'r3-no-usage',
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            stepResultId: srEntries[0]!.stepResultId,
          }),
          'VALIDATION_ERROR',
        );

        // 3. Reject usage_entry missing profileKey / domain metadata (srEntries[1]) -> VALIDATION_ERROR
        await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'r3-usage-missing-meta',
          envelopeId: env.result.envelopeId,
          providerAccount: provA.result.providerAccountId,
          billLine: 'r3-missing-meta',
          amountMicroUsd: microUsd(8_000n),
          taskId: srEntries[1]!.taskId,
          stepId: srEntries[1]!.stepId,
          runId: srEntries[1]!.runId,
          metadata: { runId: srEntries[1]!.runId },
        });
        await expectOpcErrorCode(
          recordRoutingFeedbackObservation(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'r3-obs-missing-meta',
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            stepResultId: srEntries[1]!.stepResultId,
          }),
          'VALIDATION_ERROR',
        );

        // 4. Reject usage_entry with mismatched providerAccount / profileKey / domain (srEntries[2]) -> FORBIDDEN
        await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'r3-usage-mismatch',
          envelopeId: env.result.envelopeId,
          providerAccount: provB.result.providerAccountId,
          billLine: 'r3-mismatch',
          amountMicroUsd: microUsd(8_000n),
          taskId: srEntries[2]!.taskId,
          stepId: srEntries[2]!.stepId,
          runId: srEntries[2]!.runId,
          metadata: { runId: srEntries[2]!.runId, profileKey: 'deep', domain: 'r3' },
        });
        await expectOpcErrorCode(
          recordRoutingFeedbackObservation(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'r3-obs-mismatch',
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            stepResultId: srEntries[2]!.stepResultId,
          }),
          'FORBIDDEN',
        );

        // 5. Reject usage_entry settled under an unlinked providerAccount (missing providerVersionTag) -> VALIDATION_ERROR
        await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'r3-usage-unregistered-prov',
          envelopeId: env.result.envelopeId,
          providerAccount: 'unregistered-provider-name',
          billLine: 'r3-unregistered-prov',
          amountMicroUsd: microUsd(8_000n),
          taskId: srEntries[3]!.taskId,
          stepId: srEntries[3]!.stepId,
          runId: srEntries[3]!.runId,
          metadata: { runId: srEntries[3]!.runId, profileKey: 'fast', domain: 'r3' },
        });
        await expectOpcErrorCode(
          recordRoutingFeedbackObservation(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'r3-obs-unregistered-prov',
            policyId: policy.result.policyId,
            profileKey: 'fast',
            domain: 'r3',
            providerAccountId: provA.result.providerAccountId,
            stepResultId: srEntries[3]!.stepResultId,
          }),
          'FORBIDDEN',
        );

        // 6. Verify settleUsage auto-stamps providerAccountId + providerVersionTag when providerAccount matches,
        //    and server derives netGainBps & explorationSpentMicroUsd accurately!
        const settledPass = await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'r3-usage-pass-stamped',
          envelopeId: env.result.envelopeId,
          providerAccount: provA.result.providerAccountId,
          billLine: 'r3-pass-stamped',
          amountMicroUsd: microUsd(7_500n), // ((10000 - 7500) * 10000) / 10000 = +2500 bps
          taskId: srEntries[4]!.taskId,
          stepId: srEntries[4]!.stepId,
          runId: srEntries[4]!.runId,
          metadata: { runId: srEntries[4]!.runId, profileKey: 'fast', domain: 'r3' },
        });
        const ueRow = await pool.query<{ readonly metadata_json: Record<string, unknown> }>(
          `SELECT metadata_json FROM opc.usage_entry WHERE id = $1`,
          [settledPass.result.usageEntryId],
        );
        expect(ueRow.rows[0]!.metadata_json['providerAccountId']).toBe(provA.result.providerAccountId);
        expect(ueRow.rows[0]!.metadata_json['providerVersionTag']).toBe('v1.0');

        const obsPass = await recordRoutingFeedbackObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-obs-pass-stamped',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'r3',
          providerAccountId: provA.result.providerAccountId,
          stepResultId: srEntries[4]!.stepResultId,
        });
        expect(obsPass.result.netGainBps).toBe(2_500);
        expect(obsPass.result.observedCostMicroUsd).toBe(microUsd(7_500n));
        expect(obsPass.result.baselineCostMicroUsd).toBe(microUsd(10_000n));
        expect(obsPass.result.providerVersionTag).toBe('v1.0');

        // FAIL verdict with cheaper cost (5_000n) still yields negative netGainBps <= -100!
        await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'r3-usage-fail-clamped',
          envelopeId: env.result.envelopeId,
          providerAccount: provA.result.providerAccountId,
          billLine: 'r3-fail-clamped',
          amountMicroUsd: microUsd(5_000n),
          taskId: srEntries[5]!.taskId,
          stepId: srEntries[5]!.stepId,
          runId: srEntries[5]!.runId,
          metadata: { runId: srEntries[5]!.runId, profileKey: 'fast', domain: 'r3' },
        });
        const obsFail = await recordRoutingFeedbackObservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-obs-fail-clamped',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'r3',
          providerAccountId: provA.result.providerAccountId,
          stepResultId: srEntries[5]!.stepResultId,
        });
        expect(obsFail.result.outcome).toBe('FAIL');
        expect(obsFail.result.netGainBps).toBe(-100);

        // 7. Mixed providerVersionTag in the same calibration window triggers FREEZE_ROLLBACK!
        await seedObsForBatch(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: verifierSvc.result.principalId,
          settlerId: verifierSvc.result.principalId,
          envelopeId: env.result.envelopeId,
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'r3',
          providerAccountId: provA.result.providerAccountId,
          keyPrefix: 'r3-mix-v1',
          verdicts: ['PASS', 'PASS'],
          amountMicroUsd: microUsd(8_000n),
        });
        await updateProviderAccountVersionTag(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-provA-bump-v2',
          providerAccountId: provA.result.providerAccountId,
          providerVersionTag: 'v2.0',
        });
        await seedObsForBatch(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: verifierSvc.result.principalId,
          settlerId: verifierSvc.result.principalId,
          envelopeId: env.result.envelopeId,
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'r3',
          providerAccountId: provA.result.providerAccountId,
          keyPrefix: 'r3-mix-v2',
          verdicts: ['PASS', 'PASS'],
          amountMicroUsd: microUsd(8_000n),
        });
        // Even if account tag is reverted back to 'v1.0', window has mixed ['v1.0', 'v2.0'] -> FREEZE_ROLLBACK!
        await updateProviderAccountVersionTag(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-provA-revert-v1',
          providerAccountId: provA.result.providerAccountId,
          providerVersionTag: 'v1.0',
        });

        const mixedCal = await runRoutingWeightCalibration(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifierSvc.result.principalId,
          idempotencyKey: 'r3-mixed-version-cal',
          policyId: policy.result.policyId,
          profileKey: 'fast',
          domain: 'r3',
          providerAccountId: provA.result.providerAccountId,
          proposedWeightBps: 5_000,
          versionDriftDetected: false,
        });
        expect(mixedCal.result.decision.action).toBe('FREEZE_ROLLBACK');
        expect(mixedCal.result.decision.reasons).toContain('provider_or_profile_version_drift_detected');
        expect(mixedCal.result.policy.frozen).toBe(true);
        // Server-derived explorationSpent = 7_500 + 5_000 + 2*8_000 + 2*8_000 = 44_500n!
        expect(mixedCal.result.policy.explorationSpentMicroUsd).toBe(microUsd(44_500n));
      } finally {
        await app.close();
      }
    });
  });

  it('B3 F-005 Round-3: enforces durable pre-artifact metering, crash-safe idempotent settlement on retry, and retains reservations on UNKNOWN_EXTERNAL_EFFECT', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-b3-f005-r3-art-'));
    const containerPrefix = `opc-b3-f005-r3-${randomUUID().slice(0, 8)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const realArtifactStore = new LocalArtifactStore(tempArtDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'B3 F005 R3 Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b3-f005-r3-boot',
        });
        const producerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-r3-producer',
          kind: 'agent',
          name: 'R3 Spec Producer',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'step.claim', 'step.result.submit', 'view.query'],
          issueApiToken: true,
        });
        const specService = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-r3-svc',
          kind: 'service',
          name: 'R3 Spec Service',
          permissions: ['step.verify', 'usage.settle', 'view.query'],
        });
        const envelope = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-r3-env',
          accountId: seeded.budgetAccountId,
          ownerPrincipalId: producerAgent.result.principalId,
          label: 'R3 Spec Envelope',
          capMicroUsd: microUsd(500_000n),
        });
        const task = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-r3-task',
          title: 'B3 F005 R3 Speculative Task',
          steps: [
            { stepKey: 's-art-fail', title: 'Artifact failure after execution' },
            { stepKey: 's-eval-retry', title: 'Evaluator crash + idempotent retry' },
            { stepKey: 's-unknown', title: 'Uncertain sandbox failure retention' },
          ],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-r3-task-ready',
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: task.result.version,
        });
        const sArtFailId = task.result.steps[0]!.stepId;
        const sEvalRetryId = task.result.steps[1]!.stepId;
        const sUnknownId = task.result.steps[2]!.stepId;

        // 1. Reject caller actualCostMicroUsd override at service & HTTP layers
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            {
              sandboxRunner,
              artifactStore: realArtifactStore,
              settlerPrincipalId: specService.result.principalId,
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: producerAgent.result.principalId,
              idempotencyKey: 'b3-f005-r3-actual-override',
              speculationBatchKey: 'r3-batch-actual-override',
              taskId: task.result.taskId,
              stepId: sArtFailId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: microUsd(50_000n),
              producerPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'b1',
                  reservedMicroUsd: microUsd(10_000n),
                  actualCostMicroUsd: microUsd(5_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('ok')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
                {
                  branchRef: 'b2',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('ok2')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
              ],
            } as unknown as Parameters<typeof executeSpeculativeBranches>[2],
          ),
          'VALIDATION_ERROR',
        );

        const app = createOpcServer({
          pool,
          bus,
          sandboxRunner,
          artifactStore: realArtifactStore,
          speculativeSettlerPrincipalId: specService.result.principalId,
        });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          const httpActualOverride = await fetch(baseUrl + '/api/optimize/speculative-runs/execute', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${producerAgent.result.apiToken!}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              speculationBatchKey: 'r3-http-actual-override',
              taskId: task.result.taskId,
              stepId: sArtFailId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: '50000',
              producerPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'b1',
                  reservedMicroUsd: '10000',
                  actualCostMicroUsd: '100',
                  scriptSource: "open('/output/out.txt', 'w').write('ok')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
                {
                  branchRef: 'b2',
                  reservedMicroUsd: '10000',
                  scriptSource: "open('/output/out.txt', 'w').write('ok2')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
              ],
              idempotencyKey: 'r3-http-actual-override',
            }),
          });
          expect(httpActualOverride.status).toBe(400);
        } finally {
          await app.close();
        }

        // 2. Inject artifactStore.writeContent failure AFTER real Docker execution completes ->
        //    proves receipt reached 'EXECUTED' before artifact store and Phase C settled ALL executed branches ('SETTLED' + usage_entry)!
        const failingArtifactStore = Object.create(realArtifactStore) as LocalArtifactStore;
        failingArtifactStore.writeContent = async () => {
          throw new Error('simulated_artifact_store_outage');
        };
        await expect(
          executeSpeculativeBranches(
            bus,
            {
              sandboxRunner,
              artifactStore: failingArtifactStore,
              settlerPrincipalId: specService.result.principalId,
              measureBranchCost: ({ branchRef }) =>
                branchRef === 'art-a' ? microUsd(7_000n) : microUsd(9_000n),
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: producerAgent.result.principalId,
              idempotencyKey: 'b3-f005-r3-art-fail',
              speculationBatchKey: 'r3-batch-art-fail',
              taskId: task.result.taskId,
              stepId: sArtFailId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: microUsd(50_000n),
              producerPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'art-a',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('a')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
                {
                  branchRef: 'art-b',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('b')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
              ],
            },
          ),
        ).rejects.toThrow('simulated_artifact_store_outage');

        const artFailReceipts = await pool.query<{
          readonly branch_ref: string;
          readonly status: string;
          readonly actual_cost_micro_usd: string;
          readonly usage_entry_id: string | null;
        }>(
          `SELECT branch_ref, status, actual_cost_micro_usd::text, usage_entry_id
           FROM opc.speculative_branch_receipt
           WHERE company_id = $1 AND speculation_batch_key = 'r3-batch-art-fail'
           ORDER BY branch_ref ASC`,
          [seeded.companyId],
        );
        expect(artFailReceipts.rows).toHaveLength(2);
        expect(artFailReceipts.rows[0]!.status).toBe('SETTLED');
        expect(artFailReceipts.rows[0]!.actual_cost_micro_usd).toBe('7000');
        expect(artFailReceipts.rows[0]!.usage_entry_id).toBeTruthy();
        expect(artFailReceipts.rows[1]!.status).toBe('SETTLED');
        expect(artFailReceipts.rows[1]!.actual_cost_micro_usd).toBe('9000');
        expect(artFailReceipts.rows[1]!.usage_entry_id).toBeTruthy();

        const artFailUsage = await pool.query<{ readonly bill_line: string; readonly amount: string }>(
          `SELECT bill_line, amount::text FROM opc.usage_entry
           WHERE company_id = $1 AND step_id = $2
           ORDER BY bill_line ASC`,
          [seeded.companyId, sArtFailId],
        );
        expect(artFailUsage.rows).toEqual([
          { bill_line: 'speculative:r3-batch-art-fail:art-a', amount: '7000' },
          { bill_line: 'speculative:r3-batch-art-fail:art-b', amount: '9000' },
        ]);

        // 3. Crash after artifact capture (in evaluator) -> settles once, and retry with SAME idempotencyKey recovers & settles idempotently!
        let evalShouldFail = true;
        let sandboxExecCount = 0;
        const countingSandboxRunner: SandboxRunnerPort = {
          run: async (req) => {
            sandboxExecCount += 1;
            return await sandboxRunner.run(req);
          },
        };
        const retryInput = {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'b3-f005-r3-eval-retry',
          speculationBatchKey: 'r3-batch-eval-retry',
          taskId: task.result.taskId,
          stepId: sEvalRetryId,
          envelopeId: envelope.result.envelopeId,
          rootBudgetCapMicroUsd: microUsd(50_000n),
          producerPrincipalId: producerAgent.result.principalId,
          branches: [
            {
              branchRef: 'retry-a',
              reservedMicroUsd: microUsd(12_000n),
              scriptSource: "open('/output/out.txt', 'w').write('retry-ok')\n",
              outputFilePath: 'out.txt',
              timeoutMs: 15_000,
              qualityScoreBps: 9_200,
            },
            {
              branchRef: 'retry-b',
              reservedMicroUsd: microUsd(12_000n),
              scriptSource: "open('/output/out.txt', 'w').write('retry-other')\n",
              outputFilePath: 'out.txt',
              timeoutMs: 15_000,
              qualityScoreBps: 7_000,
            },
          ],
        } as const;
        const retryDeps = {
          sandboxRunner: countingSandboxRunner,
          artifactStore: realArtifactStore,
          settlerPrincipalId: specService.result.principalId,
          trustedVerifierPrincipalId: specService.result.principalId,
          measureBranchCost: ({ branchRef }: { readonly branchRef: string }) =>
            branchRef === 'retry-a' ? microUsd(8_000n) : microUsd(6_000n),
          branchOutputEvaluator: ({ outputText }: { readonly outputText: string }) => {
            if (evalShouldFail) {
              throw new Error('simulated_post_artifact_eval_crash');
            }
            return outputText === 'retry-ok' ? { passed: true } : 'FAIL';
          },
        };
        await expect(executeSpeculativeBranches(bus, retryDeps, retryInput)).rejects.toThrow(
          'simulated_post_artifact_eval_crash',
        );
        expect(sandboxExecCount).toBe(2);

        evalShouldFail = false;
        const retryRecovered = await executeSpeculativeBranches(bus, retryDeps, retryInput);
        // Recovery MUST NOT re-run sandboxes or double-bill!
        expect(sandboxExecCount).toBe(2);
        expect(retryRecovered.result.winnerBranchRef).toBe('retry-a');
        expect(retryRecovered.result.totalBranchesCostMicroUsd).toBe(microUsd(14_000n));
        expect(retryRecovered.result.usageEntryIds).toHaveLength(2);

        const retryUsageRows = await pool.query<{ readonly id: string; readonly amount: string }>(
          `SELECT id, amount::text FROM opc.usage_entry WHERE company_id = $1 AND step_id = $2`,
          [seeded.companyId, sEvalRetryId],
        );
        expect(retryUsageRows.rows).toHaveLength(2);

        // 4. Uncertain UNKNOWN_EXTERNAL_EFFECT sandbox failure -> receipt becomes 'UNKNOWN' and reservation stays HELD (NOT released!)
        const uncertainRunner: SandboxRunnerPort = {
          run: async (req) => {
            if (req.inputFiles?.['branch.py']?.toString().includes('UNCERTAIN_TRIGGER')) {
              throw new OpcError('UNKNOWN_EXTERNAL_EFFECT', 'sandbox container timed out ambiguously');
            }
            return await sandboxRunner.run(req);
          },
        };
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            {
              sandboxRunner: uncertainRunner,
              artifactStore: realArtifactStore,
              settlerPrincipalId: specService.result.principalId,
              measureBranchCost: () => microUsd(4_000n),
            },
            {
              companyId: seeded.companyId,
              actorPrincipalId: producerAgent.result.principalId,
              idempotencyKey: 'b3-f005-r3-unknown-run',
              speculationBatchKey: 'r3-batch-unknown',
              taskId: task.result.taskId,
              stepId: sUnknownId,
              envelopeId: envelope.result.envelopeId,
              rootBudgetCapMicroUsd: microUsd(50_000n),
              producerPrincipalId: producerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'uncertain-branch',
                  reservedMicroUsd: microUsd(15_000n),
                  scriptSource: "# UNCERTAIN_TRIGGER\nopen('/output/out.txt', 'w').write('x')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
                {
                  branchRef: 'clean-branch',
                  reservedMicroUsd: microUsd(10_000n),
                  scriptSource: "open('/output/out.txt', 'w').write('clean')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                },
              ],
            },
          ),
          'UNKNOWN_EXTERNAL_EFFECT',
        );

        const unknownReceiptRes = await pool.query<{
          readonly branch_ref: string;
          readonly status: string;
          readonly reservation_id: string;
          readonly res_status: string;
          readonly res_held: string;
          readonly res_released: string;
        }>(
          `SELECT r.branch_ref, r.status, r.reservation_id,
                  res.status AS res_status, res.held::text AS res_held, res.released_amount::text AS res_released
           FROM opc.speculative_branch_receipt r
           JOIN opc.reservation res
             ON res.company_id = r.company_id
            AND res.id = r.reservation_id
           WHERE r.company_id = $1 AND r.speculation_batch_key = 'r3-batch-unknown'
           ORDER BY r.branch_ref ASC`,
          [seeded.companyId],
        );
        expect(unknownReceiptRes.rows).toEqual([
          {
            branch_ref: 'clean-branch',
            status: 'SETTLED',
            reservation_id: expect.any(String),
            res_status: 'SETTLED',
            res_held: '0',
            res_released: '6000',
          },
          {
            branch_ref: 'uncertain-branch',
            status: 'UNKNOWN',
            reservation_id: expect.any(String),
            res_status: 'HELD',
            res_held: '15000',
            res_released: '0',
          },
        ]);
      });
    } finally {
      await rm(tempArtDir, { recursive: true, force: true });
    }
  });

  it('B3 F-008 Round-3: rejects HTTP verifierPrincipalId/settlerPrincipalId, leaves PENDING without trusted server auto-verifier until human VerifyStep, and binds auto-verification to artifactRef+outputSha256', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-b3-f008-art-'));
    const containerPrefix = `opc-b3-f008-${randomUUID().slice(0, 8)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempArtDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'B3 F008 Verification Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b3-f008-boot',
        });
        const producerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f008-agent',
          kind: 'agent',
          name: 'F008 Producer Agent',
          agentLifecycle: 'ACTIVE',
          permissions: ['org.request.route', 'step.claim', 'step.result.submit', 'view.query'],
          issueApiToken: true,
        });
        const humanVerifier = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f008-human',
          kind: 'human',
          name: 'F008 Distinct Human Verifier',
          permissions: ['step.verify', 'view.query'],
        });
        const serviceRuntime = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f008-svc',
          kind: 'service',
          name: 'F008 Trusted Verifier Service',
          permissions: ['step.verify', 'usage.settle', 'view.query'],
        });
        const envelope = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f008-env',
          accountId: seeded.budgetAccountId,
          ownerPrincipalId: producerAgent.result.principalId,
          label: 'F008 Envelope',
          capMicroUsd: microUsd(500_000n),
        });
        const task = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f008-task',
          title: 'B3 F008 Non-Impersonation Task',
          steps: [
            { stepKey: 's-manual-verify', title: 'Pending human verification' },
            { stepKey: 's-auto-verify', title: 'Trusted service auto verification' },
          ],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f008-ready',
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: task.result.version,
        });
        const sManualId = task.result.steps[0]!.stepId;
        const sAutoId = task.result.steps[1]!.stepId;

        // 1. HTTP POST /api/optimize/speculative-runs/execute rejects verifierPrincipalId and settlerPrincipalId (400)
        const app = createOpcServer({
          pool,
          bus,
          sandboxRunner,
          artifactStore,
          speculativeSettlerPrincipalId: serviceRuntime.result.principalId,
        });
        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
          for (const badField of [
            { verifierPrincipalId: humanVerifier.result.principalId },
            { settlerPrincipalId: serviceRuntime.result.principalId },
          ]) {
            const res = await fetch(baseUrl + '/api/optimize/speculative-runs/execute', {
              method: 'POST',
              headers: {
                authorization: `Bearer ${producerAgent.result.apiToken!}`,
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                speculationBatchKey: `http-reject-${Object.keys(badField)[0]}`,
                taskId: task.result.taskId,
                stepId: sManualId,
                envelopeId: envelope.result.envelopeId,
                rootBudgetCapMicroUsd: '50000',
                producerPrincipalId: producerAgent.result.principalId,
                ...badField,
                branches: [
                  {
                    branchRef: 'b1',
                    reservedMicroUsd: '10000',
                    scriptSource: "open('/output/out.txt', 'w').write('ok')\n",
                    outputFilePath: 'out.txt',
                    timeoutMs: 15_000,
                  },
                  {
                    branchRef: 'b2',
                    reservedMicroUsd: '10000',
                    scriptSource: "open('/output/out.txt', 'w').write('ok2')\n",
                    outputFilePath: 'out.txt',
                    timeoutMs: 15_000,
                  },
                ],
                idempotencyKey: `http-reject-${Object.keys(badField)[0]}`,
              }),
            });
            expect(res.status).toBe(400);
          }
        } finally {
          await app.close();
        }

        // 2. Without server-configured trustedVerifierPrincipalId + branchOutputEvaluator:
        //    leaves opc.step_result in PENDING (winningStepResultId: null), NEVER stamps PASS under any human's identity!
        const pendingRes = await executeSpeculativeBranches(
          bus,
          {
            sandboxRunner,
            artifactStore,
            settlerPrincipalId: serviceRuntime.result.principalId,
            measureBranchCost: ({ branchRef }) =>
              branchRef === 'cand-high' ? microUsd(9_000n) : microUsd(8_000n),
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: producerAgent.result.principalId,
            idempotencyKey: 'b3-f008-pending',
            speculationBatchKey: 'f008-batch-pending',
            taskId: task.result.taskId,
            stepId: sManualId,
            envelopeId: envelope.result.envelopeId,
            rootBudgetCapMicroUsd: microUsd(50_000n),
            producerPrincipalId: producerAgent.result.principalId,
            branches: [
              {
                branchRef: 'cand-high',
                reservedMicroUsd: microUsd(12_000n),
                scriptSource: "open('/output/out.txt', 'w').write('high-quality-candidate')\n",
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 9_500,
              },
              {
                branchRef: 'cand-low',
                reservedMicroUsd: microUsd(12_000n),
                scriptSource: "open('/output/out.txt', 'w').write('low-quality-candidate')\n",
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 7_000,
              },
            ],
          },
        );
        expect(pendingRes.result.verificationStatus).toBe('PENDING_HUMAN_VERIFICATION');
        expect(pendingRes.result.winningStepResultId).toBeNull();
        expect(pendingRes.result.winnerBranchRef).toBeNull();
        expect(pendingRes.result.pendingStepResultId).toBeTruthy();
        expect(pendingRes.result.candidateBranchRef).toBe('cand-high');

        const pendingSrRow = await pool.query<{
          readonly verdict: string;
          readonly verifier_principal_id: string | null;
        }>(
          `SELECT verdict, verifier_principal_id FROM opc.step_result WHERE company_id = $1 AND id = $2`,
          [seeded.companyId, pendingRes.result.pendingStepResultId],
        );
        expect(pendingSrRow.rows[0]).toEqual({ verdict: 'PENDING', verifier_principal_id: null });

        // Cannot finalize recordSpeculativeExecutionRun while step_result is still PENDING!
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: producerAgent.result.principalId,
            idempotencyKey: 'b3-f008-premature-commit',
            speculationBatchKey: 'f008-batch-pending',
            taskId: task.result.taskId,
            stepId: sManualId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(50_000n),
            winningStepResultId: pendingRes.result.pendingStepResultId!,
            branches: [
              {
                branchRef: 'cand-high',
                costMicroUsd: microUsd(9_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_500,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'cand-low',
                costMicroUsd: microUsd(8_000n),
                verifiedPassed: false,
                qualityScoreBps: 7_000,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'FORBIDDEN',
        );

        // Distinct human calls verifyStep(..., PASS), then recordSpeculativeExecutionRun finalizes winner!
        await verifyStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanVerifier.result.principalId,
          stepId: sManualId,
          verdict: 'PASS',
          evidenceRef: 'human-review://cand-high',
          idempotencyKey: 'b3-f008-human-pass',
        });
        const finalizedManual = await recordSpeculativeExecutionRun(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producerAgent.result.principalId,
          idempotencyKey: 'b3-f008-final-commit',
          speculationBatchKey: 'f008-batch-pending',
          taskId: task.result.taskId,
          stepId: sManualId,
          sandboxIsolated: true,
          externalSideEffectsBlocked: true,
          rootBudgetCapMicroUsd: microUsd(50_000n),
          winningStepResultId: pendingRes.result.pendingStepResultId!,
          branches: [
            {
              branchRef: 'cand-high',
              costMicroUsd: microUsd(9_000n),
              verifiedPassed: true,
              qualityScoreBps: 9_500,
              attemptedExternalSideEffect: false,
            },
            {
              branchRef: 'cand-low',
              costMicroUsd: microUsd(8_000n),
              verifiedPassed: false,
              qualityScoreBps: 7_000,
              attemptedExternalSideEffect: false,
            },
          ],
        });
        expect(finalizedManual.result.winnerBranchRef).toBe('cand-high');
        expect(finalizedManual.result.winningStepResultId).toBe(pendingRes.result.pendingStepResultId);

        // 3. With server-configured trustedVerifierPrincipalId (service) + branchOutputEvaluator:
        //    evaluator receives exact artifactRef & outputSha256 and auto-verification stamps PASS under service identity!
        const seenEvals: Array<{
          readonly branchRef: string;
          readonly artifactRef: string;
          readonly outputSha256: string;
          readonly outputText: string;
        }> = [];
        const autoRes = await executeSpeculativeBranches(
          bus,
          {
            sandboxRunner,
            artifactStore,
            settlerPrincipalId: serviceRuntime.result.principalId,
            trustedVerifierPrincipalId: serviceRuntime.result.principalId,
            measureBranchCost: () => microUsd(5_000n),
            branchOutputEvaluator: (ctx) => {
              seenEvals.push({
                branchRef: ctx.branchRef,
                artifactRef: ctx.artifactRef,
                outputSha256: ctx.outputSha256,
                outputText: ctx.outputText,
              });
              expect(ctx.outputSha256).toBe(sha256Hex(ctx.outputText));
              return ctx.outputText === 'auto-winner'
                ? { passed: true, qualityScoreBps: 9_800 }
                : 'FAIL';
            },
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: producerAgent.result.principalId,
            idempotencyKey: 'b3-f008-auto',
            speculationBatchKey: 'f008-batch-auto',
            taskId: task.result.taskId,
            stepId: sAutoId,
            envelopeId: envelope.result.envelopeId,
            rootBudgetCapMicroUsd: microUsd(50_000n),
            producerPrincipalId: producerAgent.result.principalId,
            branches: [
              {
                branchRef: 'auto-a',
                reservedMicroUsd: microUsd(10_000n),
                scriptSource: "open('/output/out.txt', 'w').write('auto-winner')\n",
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
              },
              {
                branchRef: 'auto-b',
                reservedMicroUsd: microUsd(10_000n),
                scriptSource: "open('/output/out.txt', 'w').write('auto-loser')\n",
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
              },
            ],
          },
        );
        expect(seenEvals).toHaveLength(2);
        expect(autoRes.result.verificationStatus).toBe('VERIFIED');
        expect(autoRes.result.winnerBranchRef).toBe('auto-a');
        expect(autoRes.result.winningStepResultId).toBeTruthy();

        const winnerEval = seenEvals.find((e) => e.branchRef === 'auto-a')!;
        const autoSrRow = await pool.query<{
          readonly verdict: string;
          readonly verifier_principal_id: string | null;
          readonly output_json: Record<string, unknown>;
        }>(
          `SELECT verdict, verifier_principal_id, output_json
           FROM opc.step_result WHERE company_id = $1 AND id = $2`,
          [seeded.companyId, autoRes.result.winningStepResultId],
        );
        expect(autoSrRow.rows[0]!.verdict).toBe('PASS');
        expect(autoSrRow.rows[0]!.verifier_principal_id).toBe(serviceRuntime.result.principalId);
        expect(autoSrRow.rows[0]!.output_json['artifactRef']).toBe(winnerEval.artifactRef);
        expect(autoSrRow.rows[0]!.output_json['outputSha256']).toBe(winnerEval.outputSha256);
      });
    } finally {
      await rm(tempArtDir, { recursive: true, force: true });
    }
  });

  it('B3 F-006 Round-3: createDockerComputeTerminationVerifier fails closed on empty listing, mismatched workload_ref/boot_nonce, or running container, and succeeds only on exited container with all 4 exact labels', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'B3 F006 R3 Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-f006-r3-boot',
      });
      const nodeSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-r3-svc',
        kind: 'service',
        name: 'F006 R3 Node Service',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const computePool = await registerComputePool(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-r3-pool',
        poolKey: 'gpu-f006-r3',
        placement: 'LOCAL_GPU',
        region: 'local-dc-1',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 24_576,
        slotCapacity: 4,
        emergencyReserveSlots: 0,
        maxTempCelsius: 85,
        maxObservationAgeSec: 120,
        hwAmortizationMicroUsdPerHour: microUsd(3_600_000n),
        energyMicroUsdPerHour: microUsd(720_000n),
      });
      await updateComputePoolObservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-r3-obs',
        poolId: computePool.result.poolId,
        expectedVersion: 1,
        observedVramMb: 24_576,
        observedSlots: 4,
        observedTempCelsius: 55,
        capacityEvidenceRef: 'nvidia-smi://f006-r3/init',
      });
      const node = await registerComputeNode(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-r3-node',
        poolId: computePool.result.poolId,
        servicePrincipalId: nodeSvc.result.principalId,
        deploymentVersion: 'v1.0.0',
        failureDomain: 'rack-r3',
        bootNonce: 'r3-boot-nonce-exact',
        activeSessionRef: 'r3-sess-1',
      });
      const acquired = await acquireComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-r3-lease',
        poolId: computePool.result.poolId,
        nodeId: node.result.nodeId,
        workloadRef: 'workload:r3-exact-job',
        holderPrincipalId: seeded.founderPrincipalId,
        requiredVramMb: 8_192,
        requiredSlots: 2,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });
      const targetLeaseId = acquired.result.lease.leaseId;
      await markComputeLeaseUnknown(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-r3-unk',
        leaseId: targetLeaseId,
        reason: 'r3_disconnect',
      });
      await recordComputeHeartbeat(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f006-r3-fence',
        nodeId: node.result.nodeId,
        bootNonce: 'r3-boot-nonce-exact',
        activeSessionRef: 'r3-sess-fenced',
        nextStatus: 'FENCED',
      });

      const dockerVerifier = createDockerComputeTerminationVerifier();
      const assertPoolStillReserved = async () => {
        const poolsNow = await listComputePools(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
        });
        expect(poolsNow.result[0]!.vramReservedMb).toBe(8_192);
        expect(poolsNow.result[0]!.slotsReserved).toBe(2);
      };

      // 1. ZERO Docker containers -> terminated: false, CONFLICT_CAS, pool capacity stays reserved
      const emptyCheck = await dockerVerifier.verifyWorkerTerminated({
        companyId: seeded.companyId,
        leaseId: targetLeaseId,
        nodeId: node.result.nodeId,
        bootNonce: 'r3-boot-nonce-exact',
        workloadRef: 'workload:r3-exact-job',
        leaseEpoch: 2,
      });
      expect(emptyCheck.terminated).toBe(false);
      await expectOpcErrorCode(
        recordComputeTerminationEvidence(bus, dockerVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-r3-empty',
          leaseId: targetLeaseId,
        }),
        'CONFLICT_CAS',
      );
      await assertPoolStillReserved();

      // 2. Exited container with mismatched opc.workload_ref -> terminated: false, CONFLICT_CAS
      const mismatchWorkloadContainer = `opc-b3-f006-r3-wl-${randomUUID().slice(0, 8)}`;
      try {
        await execFileAsync('docker', [
          'run',
          '--name',
          mismatchWorkloadContainer,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${targetLeaseId}`,
          '--label',
          `opc.compute_node_id=${node.result.nodeId}`,
          '--label',
          'opc.boot_nonce=r3-boot-nonce-exact',
          '--label',
          'opc.workload_ref=workload:wrong-job',
          'python:3.11-alpine',
          'true',
        ]);
        const wlCheck = await dockerVerifier.verifyWorkerTerminated({
          companyId: seeded.companyId,
          leaseId: targetLeaseId,
          nodeId: node.result.nodeId,
          bootNonce: 'r3-boot-nonce-exact',
          workloadRef: 'workload:r3-exact-job',
          leaseEpoch: 2,
        });
        expect(wlCheck.terminated).toBe(false);
        await expectOpcErrorCode(
          recordComputeTerminationEvidence(bus, dockerVerifier, {
            companyId: seeded.companyId,
            actorPrincipalId: nodeSvc.result.principalId,
            idempotencyKey: 'b3-f006-r3-wl-fail',
            leaseId: targetLeaseId,
          }),
          'CONFLICT_CAS',
        );
        await assertPoolStillReserved();
      } finally {
        await execFileAsync('docker', ['rm', '-f', mismatchWorkloadContainer]).catch(() => undefined);
      }

      // 3. Exited container with mismatched opc.boot_nonce -> terminated: false, CONFLICT_CAS
      const mismatchNonceContainer = `opc-b3-f006-r3-bn-${randomUUID().slice(0, 8)}`;
      try {
        await execFileAsync('docker', [
          'run',
          '--name',
          mismatchNonceContainer,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${targetLeaseId}`,
          '--label',
          `opc.compute_node_id=${node.result.nodeId}`,
          '--label',
          'opc.boot_nonce=stale-wrong-nonce',
          '--label',
          'opc.workload_ref=workload:r3-exact-job',
          'python:3.11-alpine',
          'true',
        ]);
        const bnCheck = await dockerVerifier.verifyWorkerTerminated({
          companyId: seeded.companyId,
          leaseId: targetLeaseId,
          nodeId: node.result.nodeId,
          bootNonce: 'r3-boot-nonce-exact',
          workloadRef: 'workload:r3-exact-job',
          leaseEpoch: 2,
        });
        expect(bnCheck.terminated).toBe(false);
        await expectOpcErrorCode(
          recordComputeTerminationEvidence(bus, dockerVerifier, {
            companyId: seeded.companyId,
            actorPrincipalId: nodeSvc.result.principalId,
            idempotencyKey: 'b3-f006-r3-bn-fail',
            leaseId: targetLeaseId,
          }),
          'CONFLICT_CAS',
        );
        await assertPoolStillReserved();
      } finally {
        await execFileAsync('docker', ['rm', '-f', mismatchNonceContainer]).catch(() => undefined);
      }

      // 4. Running container with all 4 exact labels -> terminated: false, CONFLICT_CAS
      const runningExactContainer = `opc-b3-f006-r3-run-${randomUUID().slice(0, 8)}`;
      try {
        await execFileAsync('docker', [
          'run',
          '-d',
          '--name',
          runningExactContainer,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${targetLeaseId}`,
          '--label',
          `opc.compute_node_id=${node.result.nodeId}`,
          '--label',
          'opc.boot_nonce=r3-boot-nonce-exact',
          '--label',
          'opc.workload_ref=workload:r3-exact-job',
          'python:3.11-alpine',
          'sleep',
          '30',
        ]);
        const runCheck = await dockerVerifier.verifyWorkerTerminated({
          companyId: seeded.companyId,
          leaseId: targetLeaseId,
          nodeId: node.result.nodeId,
          bootNonce: 'r3-boot-nonce-exact',
          workloadRef: 'workload:r3-exact-job',
          leaseEpoch: 2,
        });
        expect(runCheck.terminated).toBe(false);
        await expectOpcErrorCode(
          recordComputeTerminationEvidence(bus, dockerVerifier, {
            companyId: seeded.companyId,
            actorPrincipalId: nodeSvc.result.principalId,
            idempotencyKey: 'b3-f006-r3-run-fail',
            leaseId: targetLeaseId,
          }),
          'CONFLICT_CAS',
        );
        await assertPoolStillReserved();
      } finally {
        await execFileAsync('docker', ['rm', '-f', runningExactContainer]).catch(() => undefined);
      }

      // 5. Exited container with all 4 exact labels -> recordComputeTerminationEvidence succeeds & releaseComputeLease restores pool capacity!
      const exitedExactContainer = `opc-b3-f006-r3-ok-${randomUUID().slice(0, 8)}`;
      let evidenceId = '';
      try {
        await execFileAsync('docker', [
          'run',
          '--name',
          exitedExactContainer,
          '--network=none',
          '--label',
          `opc.compute_lease_id=${targetLeaseId}`,
          '--label',
          `opc.compute_node_id=${node.result.nodeId}`,
          '--label',
          'opc.boot_nonce=r3-boot-nonce-exact',
          '--label',
          'opc.workload_ref=workload:r3-exact-job',
          'python:3.11-alpine',
          'true',
        ]);
        const ev = await recordComputeTerminationEvidence(bus, dockerVerifier, {
          companyId: seeded.companyId,
          actorPrincipalId: nodeSvc.result.principalId,
          idempotencyKey: 'b3-f006-r3-ok',
          leaseId: targetLeaseId,
        });
        expect(ev.result.verifiedStopped).toBe(true);
        expect(ev.result.verifierSource).toBe('docker_runtime_inspect');
        evidenceId = ev.result.evidenceId;
      } finally {
        await execFileAsync('docker', ['rm', '-f', exitedExactContainer]).catch(() => undefined);
      }

      const rel = await releaseComputeLease(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-r3-rel',
        leaseId: targetLeaseId,
        releaseEvidenceRef: evidenceId,
        durationMsOverride: 1_000,
      });
      expect(rel.result.lease.state).toBe('RELEASED');
      expect(rel.result.pool.vramReservedMb).toBe(0);
      expect(rel.result.pool.slotsReserved).toBe(0);
    });
  });
});
