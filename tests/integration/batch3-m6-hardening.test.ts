import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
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
import { DockerSandboxRunner, LocalArtifactStore } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  grantPermission,
  openEnvelope,
  registerProviderAccount,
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
): Promise<readonly string[]> {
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

  const stepResultIds: string[] = [];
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
    stepResultIds.push(sub.result.stepResultId);
  }
  return stepResultIds;
}

async function seedObsForBatch(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly humanId: PrincipalId;
    readonly producerId: PrincipalId;
    readonly verifierId: PrincipalId;
    readonly policyId: WeightPolicyId;
    readonly profileKey: string;
    readonly domain: string;
    readonly providerAccountId: string;
    readonly keyPrefix: string;
    readonly verdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN')[];
    readonly netGainBps: number;
  },
): Promise<readonly string[]> {
  const srIds = await seedVerifiedStepResults(bus, params);
  for (let i = 0; i < srIds.length; i += 1) {
    await recordRoutingFeedbackObservation(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.humanId,
      idempotencyKey: `${params.keyPrefix}-obs-${i}`,
      policyId: params.policyId,
      profileKey: params.profileKey,
      domain: params.domain,
      providerAccountId: params.providerAccountId,
      netGainBps: params.netGainBps,
      stepResultId: srIds[i]!,
    });
  }
  return srIds;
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

      const policy = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-f004-wp',
        scope: 'domain:coding',
        mode: 'AUTO',
        bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, deep: 6_000 },
        explorationCapMicroUsd: microUsd(100_000n),
        cooldownSeconds: 0,
        minSampleSize: 20,
        hysteresisMinGainBps: 100,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:b3-f004',
      });

      // Seed 1 verified step result for RBAC / duplicate / constraint tests
      const singleSrIds = await seedVerifiedStepResults(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: workerAgent.result.principalId,
        verifierId: verifierSvc.result.principalId,
        keyPrefix: 'b3-f004-single',
        verdicts: ['PASS'],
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
          netGainBps: 300,
          stepResultId: singleSrIds[0]!,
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
        netGainBps: 300,
        stepResultId: singleSrIds[0]!,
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
          netGainBps: 300,
          stepResultId: singleSrIds[0]!,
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
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        keyPrefix: 'b3-f004-batch1',
        verdicts: Array.from({ length: 24 }, () => 'PASS' as const),
        netGainBps: 300,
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
        policyId: policy.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId,
        keyPrefix: 'b3-f004-batch-v2',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        netGainBps: 400,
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
        const verifierHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-f005-verifier',
          kind: 'human',
          name: 'Independent Speculative Verifier',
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

        // 2. Self-verification or agent verifier is rejected in Phase A preflight
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            { sandboxRunner, artifactStore },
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
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );

        // 3. Normal 4-phase reserve-first Docker speculative execution:
        //    Executes 2 branches in networkMode='none' Docker, settles opc.usage_entry for BOTH (winner + loser),
        //    commits ONE verified winner in opc.step_result + opc.speculative_execution_run.
        const okRun = await executeSpeculativeBranches(
          bus,
          { sandboxRunner, artifactStore },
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
            verifierPrincipalId: verifierHuman.result.principalId,
            settlerPrincipalId: verifierHuman.result.principalId,
            branches: [
              {
                branchRef: 'winner-branch',
                reservedMicroUsd: microUsd(25_000n),
                actualCostMicroUsd: microUsd(22_000n),
                scriptSource: "open('/output/result.txt', 'w').write('winner-output')\n",
                outputFilePath: 'result.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 9_600,
              },
              {
                branchRef: 'loser-branch',
                reservedMicroUsd: microUsd(25_000n),
                actualCostMicroUsd: microUsd(18_000n),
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
        expect(srOkRes.rows[0]!.verifier_principal_id).toBe(verifierHuman.result.principalId);

        // 4. Over-cap scenario: reserved within cap (40_000n <= 50_000n), actual cost exceeds rootBudgetCapMicroUsd (30_000n + 30_000n = 60_000n > 50_000n)
        //    ALL executed branches STILL have truthful settled opc.usage_entry rows, NO winner is promoted, and over-cap fails closed with BUDGET_EXCEEDED!
        await expectOpcErrorCode(
          executeSpeculativeBranches(
            bus,
            { sandboxRunner, artifactStore },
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
              verifierPrincipalId: verifierHuman.result.principalId,
              settlerPrincipalId: verifierHuman.result.principalId,
              branches: [
                {
                  branchRef: 'over-a',
                  reservedMicroUsd: microUsd(20_000n),
                  actualCostMicroUsd: microUsd(30_000n),
                  scriptSource: "open('/output/result.txt', 'w').write('over-a')\n",
                  outputFilePath: 'result.txt',
                  timeoutMs: 15_000,
                  qualityScoreBps: 9_500,
                },
                {
                  branchRef: 'over-b',
                  reservedMicroUsd: microUsd(20_000n),
                  actualCostMicroUsd: microUsd(30_000n),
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
      //    detects the live container (terminated: false -> CONFLICT_CAS), then stop/remove it and verify
      //    createDockerComputeTerminationVerifier() confirms termination and allows lease release!
      const containerName = `opc-b3-f006-${randomUUID().slice(0, 8)}`;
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

      const verifiedEvidence = await recordComputeTerminationEvidence(bus, dockerVerifier, {
        companyId: seeded.companyId,
        actorPrincipalId: nodeSvc.result.principalId,
        idempotencyKey: 'b3-f006-docker-stopped-ok',
        leaseId,
      });
      expect(verifiedEvidence.result.verifiedStopped).toBe(true);
      expect(verifiedEvidence.result.verifierSource).toBe('docker_runtime_inspect');
      expect(verifiedEvidence.result.nodeId).toBe(node.result.nodeId);
      expect(verifiedEvidence.result.leaseEpoch).toBe(2);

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
});
