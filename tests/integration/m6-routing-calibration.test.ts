import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { computeConservativeLowerBoundBps } from '../../packages/domain/src/index.js';
import {
  assignExperimentSamples,
  completeExperiment,
  createExperiment,
  executeExperimentAssignment,
  executeSpeculativeBranches,
  freezeOrRollbackWeightPolicy,
  listCalibrationSnapshots,
  listCognitiveStrategies,
  listSpeculativeRuns,
  listWeightPolicies,
  promoteCognitiveStrategy,
  recordExperimentOutcome,
  recordRoutingFeedbackObservation,
  recordSpeculativeExecutionRun,
  registerCognitiveStrategy,
  registerExperimentVariant,
  registerWeightPolicy,
  runRoutingWeightCalibration,
  selectOptimalCognitiveStrategy,
} from '../../packages/evolution/src/index.js';
import { DockerSandboxRunner, LocalArtifactStore } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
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
  stepId,
  weightPolicyId,
  type CompanyId,
  type EnvelopeId,
  type ExperimentId,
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

interface PrivilegeSnapshot {
  readonly grants: readonly Record<string, unknown>[];
  readonly quotas: readonly Record<string, unknown>[];
  readonly accounts: readonly Record<string, unknown>[];
  readonly envelopes: readonly Record<string, unknown>[];
  readonly capabilities: readonly Record<string, unknown>[];
}

async function capturePrivilegeSnapshot(
  pool: TestPool,
  companyIdValue: CompanyId,
): Promise<PrivilegeSnapshot> {
  const grants = await pool.query<Record<string, unknown>>(
    `SELECT id, principal_id, issuer_id, permission, scope_ref, purpose, expires_at, revoked_at, version
     FROM opc.grant_record
     WHERE company_id = $1
     ORDER BY id ASC`,
    [companyIdValue],
  );
  const quotas = await pool.query<Record<string, unknown>>(
    `SELECT company_id, max_agents, max_requests, max_queued, max_wait_ms, next_queue_seq, version
     FROM opc.agent_quota_policy
     WHERE company_id = $1`,
    [companyIdValue],
  );
  const accounts = await pool.query<Record<string, unknown>>(
    `SELECT id, name, currency, total_cap, allocated, frozen, version
     FROM opc.budget_account
     WHERE company_id = $1
     ORDER BY id ASC`,
    [companyIdValue],
  );
  const envelopes = await pool.query<Record<string, unknown>>(
    `SELECT id, account_id, parent_envelope_id, owner_principal_id, cap, free, delegated, held, risk, actual, net_overspend, frozen, closed, version
     FROM opc.envelope
     WHERE company_id = $1
     ORDER BY id ASC`,
    [companyIdValue],
  );
  const capabilities = await pool.query<Record<string, unknown>>(
    `SELECT capability_id, active_version_id, active_version, enabled, quarantined, head_cas_version
     FROM opc.capability_head
     WHERE company_id = $1
     ORDER BY capability_id ASC`,
    [companyIdValue],
  );
  return {
    grants: grants.rows,
    quotas: quotas.rows,
    accounts: accounts.rows,
    envelopes: envelopes.rows,
    capabilities: capabilities.rows,
  };
}

async function seedHoldoutExperiment(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly humanId: PrincipalId;
    readonly runnerId: PrincipalId;
    readonly keyPrefix: string;
    readonly baselineVerdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN')[];
    readonly treatmentVerdicts?: readonly ('PASS' | 'FAIL' | 'UNKNOWN' | null)[];
    readonly completeStatus?: 'COMPLETED' | 'ABORTED' | null;
    readonly armCode?: string;
    readonly extraVariantVerdicts?: readonly ('PASS' | 'FAIL' | 'UNKNOWN')[];
    readonly extraArmCode?: string;
    readonly variants?: readonly {
      readonly armCode: string;
      readonly verdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN' | null)[];
    }[];
    readonly maxAllowedRegressionBps?: number;
  },
): Promise<ExperimentId> {
  const exp = await createExperiment(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-exp`,
    name: `Strategy Holdout ${params.keyPrefix}`,
    protocolHash: sha256Hex(`${params.keyPrefix}-proto`),
    datasetRef: `holdout:${params.keyPrefix}`,
    holdoutHash: sha256Hex(`${params.keyPrefix}-holdout`),
    rubricHash: sha256Hex(`${params.keyPrefix}-rubric`),
    maxAllowedRegressionBps: params.maxAllowedRegressionBps ?? 0,
    amortizationRuns: 10,
  });

  const baseVar = await registerExperimentVariant(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-var-base`,
    experimentId: exp.result.experimentId,
    armCode: 'BASELINE',
    role: 'BASELINE',
    namespaceKey: `ns:${params.keyPrefix}:base`,
  });

  const variantSpecs: {
    readonly armCode: string;
    readonly verdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN' | null)[];
  }[] =
    params.variants !== undefined
      ? [...params.variants]
      : [
          ...(params.treatmentVerdicts !== undefined
            ? [{ armCode: params.armCode ?? 'TREATMENT', verdicts: params.treatmentVerdicts }]
            : []),
          ...(params.extraVariantVerdicts !== undefined
            ? [{ armCode: params.extraArmCode ?? 'EXTRA_VARIANT', verdicts: params.extraVariantVerdicts }]
            : []),
        ];

  const registeredVariants: {
    readonly variantId: typeof baseVar.result.variantId;
    readonly namespaceKey: string;
    readonly verdicts: readonly ('PASS' | 'FAIL' | 'UNKNOWN' | null)[];
  }[] = [];

  for (let idx = 0; idx < variantSpecs.length; idx += 1) {
    const spec = variantSpecs[idx]!;
    const ns = `ns:${params.keyPrefix}:var-${idx}`;
    const v = await registerExperimentVariant(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.humanId,
      idempotencyKey: `${params.keyPrefix}-var-${idx}`,
      experimentId: exp.result.experimentId,
      armCode: spec.armCode,
      role: 'VARIANT',
      namespaceKey: ns,
    });
    registeredVariants.push({
      variantId: v.result.variantId,
      namespaceKey: ns,
      verdicts: spec.verdicts,
    });
  }

  const sampleCount = Math.max(
    params.baselineVerdicts.length,
    ...variantSpecs.map((v) => v.verdicts.length),
  );
  const sampleKeys = Array.from({ length: sampleCount }, (_, i) => `sample-${i + 1}`);
  const assigned = await assignExperimentSamples(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-assign`,
    experimentId: exp.result.experimentId,
    sampleKeys,
  });

  const baseAssigns = assigned.result.assignments.filter(
    (a) => a.variantId === baseVar.result.variantId,
  );
  for (let i = 0; i < params.baselineVerdicts.length; i += 1) {
    const verdict = params.baselineVerdicts[i]!;
    const exec = await executeExperimentAssignment(
      bus,
      {
        armRunner: {
          executeArm: async () => ({
            outputBytes: `${params.keyPrefix}-base-${i}`,
            directInferenceMicroUsd: microUsd(5_000n),
            durationMs: 250,
          }),
        },
        outputEvaluator: {
          evaluateOutput: () => verdict,
        },
      },
      {
        companyId: params.companyId,
        actorPrincipalId: params.runnerId,
        idempotencyKey: `${params.keyPrefix}-exec-base-${i}`,
        experimentId: exp.result.experimentId,
        assignmentId: baseAssigns[i]!.assignmentId,
      },
    );
    await recordExperimentOutcome(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.runnerId,
      idempotencyKey: `${params.keyPrefix}-out-base-${i}`,
      experimentId: exp.result.experimentId,
      variantId: baseVar.result.variantId,
      assignmentId: baseAssigns[i]!.assignmentId,
      executionId: exec.result.executionId,
      namespaceKey: `ns:${params.keyPrefix}:base`,
      verdict,
      directInferenceMicroUsd: microUsd(5_000n),
      durationMs: 250,
    });
  }

  for (let vIdx = 0; vIdx < registeredVariants.length; vIdx += 1) {
    const regVar = registeredVariants[vIdx]!;
    const varAssigns = assigned.result.assignments.filter((a) => a.variantId === regVar.variantId);
    for (let i = 0; i < regVar.verdicts.length; i += 1) {
      const verdict = regVar.verdicts[i];
      if (verdict === null || verdict === undefined) {
        continue;
      }
      const exec = await executeExperimentAssignment(
        bus,
        {
          armRunner: {
            executeArm: async () => ({
              outputBytes: `${params.keyPrefix}-v${vIdx}-${i}`,
              directInferenceMicroUsd: microUsd(2_000n),
              durationMs: 120,
            }),
          },
          outputEvaluator: {
            evaluateOutput: () => verdict,
          },
        },
        {
          companyId: params.companyId,
          actorPrincipalId: params.runnerId,
          idempotencyKey: `${params.keyPrefix}-exec-v${vIdx}-${i}`,
          experimentId: exp.result.experimentId,
          assignmentId: varAssigns[i]!.assignmentId,
        },
      );
      await recordExperimentOutcome(bus, {
        companyId: params.companyId,
        actorPrincipalId: params.runnerId,
        idempotencyKey: `${params.keyPrefix}-out-v${vIdx}-${i}`,
        experimentId: exp.result.experimentId,
        variantId: regVar.variantId,
        assignmentId: varAssigns[i]!.assignmentId,
        executionId: exec.result.executionId,
        namespaceKey: regVar.namespaceKey,
        verdict,
        directInferenceMicroUsd: microUsd(2_000n),
        durationMs: 120,
      });
    }
  }

  if (params.completeStatus !== null) {
    await completeExperiment(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.humanId,
      idempotencyKey: `${params.keyPrefix}-complete`,
      experimentId: exp.result.experimentId,
      targetStatus: params.completeStatus ?? 'COMPLETED',
    });
  }

  return exp.result.experimentId;
}

async function seedStepObservations(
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
): Promise<void> {
  const created = await createTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-task`,
    title: `Feedback Batch ${params.keyPrefix}`,
    steps: params.verdicts.map((_, i) => ({
      stepKey: `obs-${i}`,
      title: `Observation Step ${i}`,
    })),
  });
  await transitionTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-ready`,
    taskId: created.result.taskId,
    targetStatus: 'READY',
    expectedVersion: created.result.version,
  });

  for (let i = 0; i < params.verdicts.length; i += 1) {
    const step = created.result.steps[i]!;
    const verdict = params.verdicts[i]!;
    const claimed = await claimStep(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.producerId,
      stepId: step.stepId,
      idempotencyKey: `${params.keyPrefix}-claim-${i}`,
    });
    const submitted = await submitStepOutcome(bus, {
      kind: 'submit_result',
      companyId: params.companyId,
      actorPrincipalId: params.producerId,
      taskId: created.result.taskId,
      stepId: step.stepId,
      runId: claimed.result.runId,
      leaseId: claimed.result.leaseId,
      fencingEpoch: claimed.result.fencingEpoch,
      idempotencyKey: `${params.keyPrefix}-submit-${i}`,
      output: { batch: params.keyPrefix, index: i },
    });
    if (submitted.result.kind !== 'submit_result') {
      throw new Error('Expected submit_result outcome');
    }
    if (verdict === 'PASS' || verdict === 'FAIL') {
      await verifyStep(bus, {
        companyId: params.companyId,
        actorPrincipalId: params.verifierId,
        stepId: step.stepId,
        verdict,
        evidenceRef: `ev://${params.keyPrefix}/${i}`,
        idempotencyKey: `${params.keyPrefix}-verify-${i}`,
      });
    }
    await settleUsage(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.settlerId,
      idempotencyKey: `${params.keyPrefix}-usage-${i}`,
      envelopeId: params.envelopeId,
      providerAccount: params.providerAccountId,
      billLine: `${params.keyPrefix}-bill-${i}`,
      amountMicroUsd: params.amountMicroUsd,
      taskId: created.result.taskId,
      stepId: step.stepId,
      runId: claimed.result.runId,
      principalId: params.producerId,
      metadata: {
        runId: claimed.result.runId,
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
      stepResultId: submitted.result.stepResultId,
    });
  }
}

describe('M6 Task 3: Routing Weight Calibration, Joint Cognitive Strategy Optimization & Speculative Sandbox Runs', () => {
  it('enforces routing weight calibration bounds, cold-start, cooldown, hysteresis, AUTO cap, drift/quality rollback, CAS, idempotency, and INV-002/INV-011 zero privilege escalation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Calibration Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cal-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Calibration Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cal-other',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cal-agent',
        kind: 'agent',
        name: 'Routing Agent',
        permissions: [
          'capability.publish',
          'org.request.route',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const opsService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-cal-service',
        kind: 'service',
        name: 'Routing Calibrator Service',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });

      const manualProvider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-cal-manual',
        providerName: 'openai-manual',
        accountFingerprint: `fp-cal-manual-${randomUUID()}`,
        credentialRef: 'secret://cal/manual',
        providerVersionTag: 'v1.0',
      });
      const mainProvider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-cal-main',
        providerName: 'openai-main',
        accountFingerprint: `fp-cal-main-${randomUUID()}`,
        credentialRef: 'secret://cal/main',
        providerVersionTag: 'model-v1',
      });
      const cooldownProvider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-cal-cooldown',
        providerName: 'openai-cooldown',
        accountFingerprint: `fp-cal-cooldown-${randomUUID()}`,
        credentialRef: 'secret://cal/cooldown',
        providerVersionTag: 'model-v1',
      });
      const hystProvider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-cal-hyst',
        providerName: 'openai-hyst',
        accountFingerprint: `fp-cal-hyst-${randomUUID()}`,
        credentialRef: 'secret://cal/hyst',
        providerVersionTag: 'model-v1',
      });
      const capProvider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-cal-cap',
        providerName: 'openai-cap',
        accountFingerprint: `fp-cal-cap-${randomUUID()}`,
        credentialRef: 'secret://cal/cap',
        providerVersionTag: 'model-v1',
      });
      const adj2Provider = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-cal-adj2',
        providerName: 'openai-adj2',
        accountFingerprint: `fp-cal-adj2-${randomUUID()}`,
        credentialRef: 'secret://cal/adj2',
        providerVersionTag: 'model-v1',
      });

      // Agents barred from PublishCapability commands
      await expectOpcErrorCode(
        registerWeightPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'wp-agent-denied',
          scope: 'domain:coding',
          mode: 'HYBRID',
          bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
          fixedWeights: { fast: 5_000, deep: 5_000 },
          explorationCapMicroUsd: microUsd(100_000n),
          cooldownSeconds: 300,
          minSampleSize: 20,
          hysteresisMinGainBps: 150,
          qualityFloorBps: 7_000,
          approvalRef: 'approval:wgt-agent',
        }),
        'FORBIDDEN',
      );

      // Static baseline weight outside [minWeightBps, maxWeightBps] rejected
      await expectOpcErrorCode(
        registerWeightPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'wp-bad-bounds',
          scope: 'domain:coding',
          mode: 'HYBRID',
          bounds: { minWeightBps: 2_000, maxWeightBps: 8_000, maxStepDeltaBps: 500 },
          fixedWeights: { fast: 1_500 },
          explorationCapMicroUsd: microUsd(100_000n),
          cooldownSeconds: 300,
          minSampleSize: 20,
          hysteresisMinGainBps: 150,
          qualityFloorBps: 7_000,
          approvalRef: 'approval:wgt-bad',
        }),
        'VALIDATION_ERROR',
      );

      const obsEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-cal-obs',
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: seeded.founderPrincipalId,
        label: 'Calibration Observation Envelope',
        capMicroUsd: microUsd(1_000_000n),
      });

      const beforePriv = await capturePrivilegeSnapshot(pool, seeded.companyId);

      // Register MANUAL policy & confirm MANUAL mode never adjusts
      const manualReg = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-manual-1',
        scope: 'domain:manual',
        mode: 'MANUAL',
        bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
        fixedWeights: { baseline: 5_000 },
        baselineCostMicroUsd: microUsd(1_000n),
        explorationCapMicroUsd: microUsd(50_000n),
        cooldownSeconds: 0,
        minSampleSize: 1,
        hysteresisMinGainBps: 0,
        qualityFloorBps: 0,
        approvalRef: 'approval:manual-1',
      });
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: manualReg.result.policyId,
        profileKey: 'baseline',
        domain: 'manual',
        providerAccountId: manualProvider.result.providerAccountId,
        keyPrefix: 'obs-manual',
        verdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
        amountMicroUsd: microUsd(950n),
      });
      const manualRun = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-manual-hold',
        policyId: manualReg.result.policyId,
        profileKey: 'baseline',
        domain: 'manual',
        providerAccountId: manualProvider.result.providerAccountId,
        providerVersionTag: 'v1.0',
        sampleSize: 5,
        observedPasses: 5,
        unknownCount: 0,
        proposedWeightBps: 7_000,
        candidateNetGainBps: 500,
        versionDriftDetected: false,
      });
      expect(manualRun.result.decision.action).toBe('HOLD');
      expect(manualRun.result.decision.reasons).toContain('manual_mode_forbids_auto_calibration');
      expect(manualRun.result.policy.activeWeights['baseline']).toBe(5_000);

      // Register AUTO policy + test idempotent replay BigInt revival
      const autoReg1 = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-auto-1',
        scope: 'domain:coding',
        mode: 'AUTO',
        bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, deep: 6_000 },
        baselineCostMicroUsd: microUsd(1_000n),
        explorationCapMicroUsd: microUsd(35_000n),
        cooldownSeconds: 300,
        minSampleSize: 20,
        hysteresisMinGainBps: 150,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:coding-v1',
      });
      expect(autoReg1.replayed).toBe(false);
      expect(autoReg1.result.explorationCapMicroUsd).toBe(microUsd(35_000n));
      expect(autoReg1.result.explorationSpentMicroUsd).toBe(microUsd(0n));
      expect(autoReg1.result.activeWeights).toEqual({ fast: 4_000, deep: 6_000 });
      expect(autoReg1.result.version).toBe(1);

      const autoRegReplay = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-auto-1',
        scope: 'domain:coding',
        mode: 'AUTO',
        bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, deep: 6_000 },
        baselineCostMicroUsd: microUsd(1_000n),
        explorationCapMicroUsd: microUsd(35_000n),
        cooldownSeconds: 300,
        minSampleSize: 20,
        hysteresisMinGainBps: 150,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:coding-v1',
      });
      expect(autoRegReplay.replayed).toBe(true);
      expect(typeof autoRegReplay.result.explorationCapMicroUsd).toBe('bigint');
      expect(autoRegReplay.result.explorationCapMicroUsd).toBe(microUsd(35_000n));
      expect(autoRegReplay.result.explorationSpentMicroUsd).toBe(microUsd(0n));

      // CAS upsert mismatch rejected; valid CAS update preserves active weights clamped & bumps version
      await expectOpcErrorCode(
        registerWeightPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'wp-auto-bad-cas',
          scope: 'domain:coding',
          mode: 'AUTO',
          bounds: { minWeightBps: 1_000, maxWeightBps: 9_000, maxStepDeltaBps: 500 },
          fixedWeights: { fast: 4_000, deep: 6_000 },
          baselineCostMicroUsd: microUsd(1_000n),
          explorationCapMicroUsd: microUsd(35_000n),
          cooldownSeconds: 300,
          minSampleSize: 20,
          hysteresisMinGainBps: 150,
          qualityFloorBps: 7_000,
          approvalRef: 'approval:coding-v2',
          expectedVersion: 99,
        }),
        'CONFLICT_CAS',
      );

      // Unknown profileKey rejected
      await expectOpcErrorCode(
        runRoutingWeightCalibration(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: opsService.result.principalId,
          idempotencyKey: 'cal-unknown-profile',
          policyId: autoReg1.result.policyId,
          profileKey: 'nonexistent',
          domain: 'coding',
          providerAccountId: mainProvider.result.providerAccountId,
          providerVersionTag: 'model-v1',
          proposedWeightBps: 5_000,
          versionDriftDetected: false,
        }),
        'VALIDATION_ERROR',
      );

      // Cold-start refusal: 3/3 passes MUST HOLD when minSampleSize=20, and NOT set lastCalibratedAtIso
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        keyPrefix: 'obs-cold',
        verdicts: ['PASS', 'PASS', 'PASS'],
        amountMicroUsd: microUsd(400n),
      });
      const coldStart = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-cold-start',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 3,
        observedPasses: 3,
        unknownCount: 0,
        proposedWeightBps: 8_000,
        candidateNetGainBps: 6_000,
        versionDriftDetected: false,
      });
      expect(coldStart.result.decision.action).toBe('HOLD');
      expect(coldStart.result.decision.reasons).toContain('insufficient_samples_cold_start_unknown');
      expect(coldStart.result.policy.activeWeights['fast']).toBe(4_000);
      expect(coldStart.result.policy.lastCalibratedAtIso).toBeNull();
      expect(coldStart.result.policy.explorationSpentMicroUsd).toBe(microUsd(0n));
      expect(coldStart.result.snapshot.action).toBe('HOLD');
      expect(coldStart.result.snapshot.deltaBps).toBe(0);

      // Valid AUTO adjustment: add 22 more observations (total 25: 23 PASS, 1 FAIL, 1 UNKNOWN); proposed=6000 clamped by maxStepDeltaBps=500 => 4500; exploration spent = 10_000n
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        keyPrefix: 'obs-adj1',
        verdicts: [
          ...Array.from({ length: 20 }, () => 'PASS' as const),
          'FAIL',
          'UNKNOWN',
        ],
        amountMicroUsd: microUsd(400n),
      });
      const privBeforeCal = await capturePrivilegeSnapshot(pool, seeded.companyId);
      const adjust1 = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-adjust-1',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 25,
        observedPasses: 23,
        unknownCount: 1,
        proposedWeightBps: 6_000,
        candidateNetGainBps: 5_512,
        versionDriftDetected: false,
      });
      expect(await capturePrivilegeSnapshot(pool, seeded.companyId)).toEqual(privBeforeCal);
      expect(adjust1.result.decision.action).toBe('ADJUST');
      expect(adjust1.result.decision.nextWeightBps).toBe(4_500);
      expect(adjust1.result.decision.appliedDeltaBps).toBe(500);
      expect(adjust1.result.decision.qualityLowerBoundBps).toBe(
        computeConservativeLowerBoundBps(23, 25, 1),
      );
      expect(adjust1.result.policy.activeWeights['fast']).toBe(4_500);
      expect(adjust1.result.policy.explorationSpentMicroUsd).toBe(microUsd(10_000n));
      expect(adjust1.result.policy.lastCalibratedAtIso).not.toBeNull();
      expect(adjust1.result.policy.version).toBe(2);

      // Immediate retry blocked by cooldown (and does NOT advance lastCalibratedAtIso)
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: cooldownProvider.result.providerAccountId,
        keyPrefix: 'obs-cooldown',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(200n),
      });
      const cooldownHold = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-cooldown-hold',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: cooldownProvider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        proposedWeightBps: 5_000,
        candidateNetGainBps: 8_000,
        versionDriftDetected: false,
      });
      expect(cooldownHold.result.decision.action).toBe('HOLD');
      expect(cooldownHold.result.decision.reasons).toContain('cooldown_window_active');
      expect(cooldownHold.result.policy.lastCalibratedAtIso).toBe(
        adjust1.result.policy.lastCalibratedAtIso,
      );
      expect(cooldownHold.result.policy.activeWeights['fast']).toBe(4_500);

      // Backdate last_calibrated_at past cooldown window to test hysteresis & AUTO exploration cap
      await pool.query(
        `UPDATE opc.routing_weight_policy
         SET last_calibrated_at = clock_timestamp() - interval '600 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, autoReg1.result.policyId],
      );

      // Below hysteresis min net gain -> HOLD
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: hystProvider.result.providerAccountId,
        keyPrefix: 'obs-hyst',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(990n), // netGainBps=100 < 150
      });
      const hystHold = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-hyst-hold',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: hystProvider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        proposedWeightBps: 5_000,
        candidateNetGainBps: 100,
        versionDriftDetected: false,
      });
      expect(hystHold.result.decision.action).toBe('HOLD');
      expect(hystHold.result.decision.reasons).toContain('below_hysteresis_min_net_gain');

      // AUTO exploration cap exhausted: 10_000 + 25_220 = 35_220 > 35_000 -> HOLD without burning cap
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: capProvider.result.providerAccountId,
        keyPrefix: 'obs-cap',
        verdicts: Array.from({ length: 26 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(970n), // 26 * 970 = 25_220; netGainBps=300 >= 150
      });
      const capHold = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-cap-hold',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: capProvider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 26,
        observedPasses: 26,
        unknownCount: 0,
        proposedWeightBps: 5_000,
        candidateNetGainBps: 300,
        versionDriftDetected: false,
      });
      expect(capHold.result.decision.action).toBe('HOLD');
      expect(capHold.result.decision.reasons).toContain('exploration_cap_exhausted');
      expect(capHold.result.policy.explorationSpentMicroUsd).toBe(microUsd(10_000n));

      // Within remaining cap (10_000 + 24_500 = 34_500 <= 35_000) -> ADJUSTs fast to 5000
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: adj2Provider.result.providerAccountId,
        keyPrefix: 'obs-adj2',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(980n), // 25 * 980 = 24_500; netGainBps=200 >= 150
      });
      const adjust2 = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-adjust-2',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: adj2Provider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        proposedWeightBps: 5_000,
        candidateNetGainBps: 200,
        versionDriftDetected: false,
      });
      expect(adjust2.result.decision.action).toBe('ADJUST');
      expect(adjust2.result.policy.activeWeights['fast']).toBe(5_000);
      expect(adjust2.result.policy.explorationSpentMicroUsd).toBe(microUsd(34_500n));
      expect(adjust2.result.policy.version).toBe(3);

      // Verify idempotent replay on runRoutingWeightCalibration revives BigInt fields
      const adjust2Replay = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-adjust-2',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: adj2Provider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        proposedWeightBps: 5_000,
        candidateNetGainBps: 200,
        versionDriftDetected: false,
      });
      expect(adjust2Replay.replayed).toBe(true);
      expect(typeof adjust2Replay.result.policy.explorationSpentMicroUsd).toBe('bigint');
      expect(adjust2Replay.result.policy.explorationSpentMicroUsd).toBe(microUsd(34_500n));

      // Quality non-inferiority breach (high UNKNOWN keeping denominator drops lower bound < 7000) -> FREEZE_ROLLBACK!
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        keyPrefix: 'obs-breach',
        verdicts: [
          ...Array.from({ length: 15 }, () => 'PASS' as const),
          ...Array.from({ length: 9 }, () => 'UNKNOWN' as const),
          'FAIL',
        ],
        amountMicroUsd: microUsd(500n),
      });
      const qualityBreach = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-quality-breach',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v1',
        sampleSize: 25,
        observedPasses: 15,
        unknownCount: 9,
        proposedWeightBps: 5_200,
        candidateNetGainBps: 2_960,
        versionDriftDetected: false,
      });
      expect(qualityBreach.result.decision.action).toBe('FREEZE_ROLLBACK');
      expect(qualityBreach.result.decision.freezePolicy).toBe(true);
      expect(qualityBreach.result.decision.reasons).toContain(
        'quality_non_inferiority_floor_breached',
      );
      expect(qualityBreach.result.policy.frozen).toBe(true);
      expect(qualityBreach.result.policy.activeWeights).toEqual({ fast: 4_000, deep: 6_000 });
      expect(qualityBreach.result.policy.version).toBe(4);

      // Verify outbox event emitted for FREEZE_ROLLBACK
      const outboxRes = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type FROM opc.outbox_event
         WHERE company_id = $1 AND aggregate_id = $2
         ORDER BY stream_sequence ASC`,
        [seeded.companyId, autoReg1.result.policyId],
      );
      expect(outboxRes.rows.map((r) => r.event_type)).toContain(
        'ROUTING_CALIBRATION_FROZEN_ROLLBACK',
      );
      expect(outboxRes.rows.map((r) => r.event_type)).toContain('ROUTING_CALIBRATION_ADJUSTED');
      expect(outboxRes.rows.map((r) => r.event_type)).toContain('ROUTING_CALIBRATION_HELD');

      // While frozen, normal calibration is held; UNFREEZE with CAS restores active operation; versionDriftDetected triggers FREEZE_ROLLBACK
      await expectOpcErrorCode(
        freezeOrRollbackWeightPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'wp-unfreeze-bad-cas',
          policyId: autoReg1.result.policyId,
          expectedVersion: 3,
          operation: 'UNFREEZE',
          reason: 'stale cas',
        }),
        'CONFLICT_CAS',
      );

      const unfrozen = await freezeOrRollbackWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-unfreeze-ok',
        policyId: autoReg1.result.policyId,
        expectedVersion: 4,
        operation: 'UNFREEZE',
        reason: 'Operator verified baseline recovery',
      });
      expect(unfrozen.result.frozen).toBe(false);
      expect(unfrozen.result.version).toBe(5);

      // Update policy via CAS preserving explorationSpentMicroUsd (34_500n + 12_500n from qualityBreach = 47_000n) & testing active key reset/clamp
      const updatedPolicy = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-auto-update-v6',
        scope: 'domain:coding',
        mode: 'AUTO',
        bounds: { minWeightBps: 2_000, maxWeightBps: 5_500, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, deep: 5_000 },
        baselineCostMicroUsd: microUsd(1_000n),
        explorationCapMicroUsd: microUsd(50_000n),
        cooldownSeconds: 0,
        minSampleSize: 20,
        hysteresisMinGainBps: 100,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:coding-v2',
        expectedVersion: 5,
      });
      expect(updatedPolicy.result.version).toBe(6);
      expect(updatedPolicy.result.explorationSpentMicroUsd).toBe(microUsd(47_000n));
      expect(updatedPolicy.result.activeWeights).toEqual({ fast: 4_000, deep: 5_500 });

      // Version drift via authoritative opc.provider_account.provider_version_tag mutation triggers immediate FREEZE_ROLLBACK even with 100% passes and versionDriftDetected=false!
      await updateProviderAccountVersionTag(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-drift-v2',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v2-unpinned-drift',
      });
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        keyPrefix: 'obs-drift-v2',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(500n),
      });
      const driftRollback = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-drift-rollback',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v2-unpinned-drift',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        proposedWeightBps: 4_400,
        candidateNetGainBps: 5_000,
        versionDriftDetected: false,
      });
      expect(driftRollback.result.decision.action).toBe('FREEZE_ROLLBACK');
      expect(driftRollback.result.decision.reasons).toContain(
        'provider_or_profile_version_drift_detected',
      );
      expect(driftRollback.result.policy.frozen).toBe(true);
      expect(driftRollback.result.policy.activeWeights).toEqual({ fast: 4_000, deep: 5_000 });
      expect(driftRollback.result.policy.version).toBe(7);

      // Running calibration on ALREADY-frozen policy with drifted version tag still produces FREEZE_ROLLBACK cleanly
      await updateProviderAccountVersionTag(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pa-drift-v3',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v3-drift',
      });
      await seedStepObservations(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        producerId: agent.result.principalId,
        verifierId: opsService.result.principalId,
        settlerId: seeded.founderPrincipalId,
        envelopeId: obsEnvelope.result.envelopeId,
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        keyPrefix: 'obs-drift-v3',
        verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
        amountMicroUsd: microUsd(500n),
      });
      const privBeforeFinalPolicyOps = await capturePrivilegeSnapshot(pool, seeded.companyId);
      const alreadyFrozenDrift = await runRoutingWeightCalibration(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsService.result.principalId,
        idempotencyKey: 'cal-already-frozen-drift',
        policyId: autoReg1.result.policyId,
        profileKey: 'fast',
        domain: 'coding',
        providerAccountId: mainProvider.result.providerAccountId,
        providerVersionTag: 'model-v3-drift',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
        proposedWeightBps: 4_400,
        candidateNetGainBps: 5_000,
        versionDriftDetected: false,
      });
      expect(alreadyFrozenDrift.result.decision.action).toBe('FREEZE_ROLLBACK');
      expect(alreadyFrozenDrift.result.decision.reasons).toContain(
        'provider_or_profile_version_drift_detected',
      );
      expect(alreadyFrozenDrift.result.policy.frozen).toBe(true);
      expect(alreadyFrozenDrift.result.policy.activeWeights).toEqual({ fast: 4_000, deep: 5_000 });
      expect(alreadyFrozenDrift.result.policy.version).toBe(8);

      // Explicit FREEZE & ROLLBACK_TO_BASELINE via freezeOrRollbackWeightPolicy
      const explicitRollback = await freezeOrRollbackWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-rollback-explicit',
        policyId: autoReg1.result.policyId,
        expectedVersion: 8,
        operation: 'ROLLBACK_TO_BASELINE',
        reason: 'Manual emergency baseline pin',
      });
      expect(explicitRollback.result.frozen).toBe(true);
      expect(explicitRollback.result.activeWeights).toEqual({ fast: 4_000, deep: 5_000 });
      expect(explicitRollback.result.version).toBe(9);

      // CAS update removing a previously active profile key ('deep') and adding 'turbo' cleanly drops 'deep' from activeWeights
      const removedKeyUpdate = await registerWeightPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'wp-remove-key-v10',
        scope: 'domain:coding',
        mode: 'AUTO',
        bounds: { minWeightBps: 2_000, maxWeightBps: 5_500, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 4_000, turbo: 5_000 },
        baselineCostMicroUsd: microUsd(1_000n),
        explorationCapMicroUsd: microUsd(50_000n),
        cooldownSeconds: 0,
        minSampleSize: 20,
        hysteresisMinGainBps: 100,
        qualityFloorBps: 7_000,
        approvalRef: 'approval:coding-v3-drop-deep',
        expectedVersion: 9,
      });
      expect(removedKeyUpdate.result.version).toBe(10);
      expect(removedKeyUpdate.result.activeWeights).toEqual({ fast: 4_000, turbo: 5_000 });
      expect(Object.hasOwn(removedKeyUpdate.result.activeWeights, 'deep')).toBe(false);

      // List views + cross-tenant isolation
      const policies = await listWeightPolicies(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        scope: 'domain:coding',
      });
      expect(policies.result).toHaveLength(1);
      expect(policies.result[0]!.policyId).toBe(autoReg1.result.policyId);

      const snapshots = await listCalibrationSnapshots(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        policyId: autoReg1.result.policyId,
      });
      expect(snapshots.result.length).toBeGreaterThanOrEqual(7);

      await expectOpcErrorCode(
        listCalibrationSnapshots(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          policyId: autoReg1.result.policyId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        runRoutingWeightCalibration(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'cross-tenant-cal',
          policyId: weightPolicyId(autoReg1.result.policyId),
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId: mainProvider.result.providerAccountId,
          providerVersionTag: 'v1',
          proposedWeightBps: 4_500,
          versionDriftDetected: false,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // INV-002 / INV-011: ZERO mutation to grants, quotas, budgets, envelopes, or capability heads!
      const afterPriv = await capturePrivilegeSnapshot(pool, seeded.companyId);
      expect(afterPriv.grants).toEqual(beforePriv.grants);
      expect(afterPriv.quotas).toEqual(beforePriv.quotas);
      expect(afterPriv.accounts).toEqual(beforePriv.accounts);
      expect(afterPriv.capabilities).toEqual(beforePriv.capabilities);
      expect(afterPriv).toEqual(privBeforeFinalPolicyOps);
    });
    // Executes 10 seedStepObservations batches (206 observations -> ~1,060 sequential PG16
    // CommandBus transactions) inside one isolated DB (~41.6s idle, >45s under sequential CI load).
  }, 120_000);

  it('enforces A/B/C holdout promotion gate, Stage-1 hard filters, T0 non-override, live compute pool check, and Stage-2 Pareto expected full cost', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Pareto Strategy Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-strat-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Strategy Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-strat-other',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-strat-agent',
        kind: 'agent',
        name: 'Strategy Consumer Agent',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });

      // Agent barred from registering or promoting cognitive strategies
      await expectOpcErrorCode(
        registerCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'strat-agent-denied',
          name: 'agent-strat',
          domain: 'coding',
          tier: 'T2',
          modelRef: 'model-t2',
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
            inferenceCostMicroUsd: microUsd(10_000n),
            retrievalCostMicroUsd: microUsd(1_000n),
            toolCostMicroUsd: microUsd(0n),
            verificationCostMicroUsd: microUsd(2_000n),
            reworkProbUpperBps: 500,
            reworkCostMicroUsd: microUsd(10_000n),
            delayLossMicroUsd: microUsd(500n),
            scarceQuotaOpportunityCostMicroUsd: microUsd(0n),
            tailLatencyMs: 600,
          },
          verificationTier: 'rubric',
          reasoningEffort: 'medium',
          dataResidency: 'US',
          qualityLowerBoundBps: 8_800,
          fitScoreBps: 8_500,
        }),
        'FORBIDDEN',
      );

      // T0 without deterministicProgramRef rejected
      await expectOpcErrorCode(
        registerCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'strat-t0-no-prog',
          name: 't0-bad',
          domain: 'coding',
          tier: 'T0',
          modelRef: null,
          deterministicProgramRef: null,
          ragConfig: {},
          capabilities: {
            allowedResidencies: ['LOCAL_ONLY'],
            supportedModalities: ['text'],
            supportsStructuredOutput: true,
            supportsTools: false,
            supportsReasoningEffort: false,
            versionPinned: true,
          },
          costProfile: {
            inferenceCostMicroUsd: 0n,
            retrievalCostMicroUsd: 0n,
            toolCostMicroUsd: 200n,
            verificationCostMicroUsd: 100n,
            reworkProbUpperBps: 0,
            reworkCostMicroUsd: 0n,
            delayLossMicroUsd: 0n,
            scarceQuotaOpportunityCostMicroUsd: 0n,
            tailLatencyMs: 15,
          },
          verificationTier: 'deterministic',
          reasoningEffort: 'none',
          dataResidency: 'LOCAL_ONLY',
          qualityLowerBoundBps: 9_800,
          fitScoreBps: 9_900,
        }),
        'VALIDATION_ERROR',
      );

      // Register strategies in DRAFT / CANDIDATE
      const t0Draft = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'strat-t0-reg',
        name: 't0-deterministic-parser',
        domain: 'dedup',
        tier: 'T0',
        modelRef: null,
        deterministicProgramRef: 'tool://dedup-parser-v1',
        ragConfig: { maxRetrievalRounds: 0 },
        capabilities: {
          allowedResidencies: ['LOCAL_ONLY', 'US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: false,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: '0',
          retrievalCostMicroUsd: '0',
          toolCostMicroUsd: microUsd(500n),
          verificationCostMicroUsd: microUsd(500n),
          reworkProbUpperBps: 0,
          reworkCostMicroUsd: '0',
          delayLossMicroUsd: '0',
          scarceQuotaOpportunityCostMicroUsd: '0',
          tailLatencyMs: 25,
        },
        verificationTier: 'deterministic',
        reasoningEffort: 'none',
        dataResidency: 'LOCAL_ONLY',
        qualityLowerBoundBps: 9_600,
        fitScoreBps: 9_500,
        initialStatus: 'DRAFT',
      });
      expect(t0Draft.result.status).toBe('DRAFT');
      expect(t0Draft.result.costProfile.toolCostMicroUsd).toBe(microUsd(500n));

      const t2Cheap = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'strat-t2-cheap',
        name: 't2-local-rag-cheap',
        domain: 'dedup',
        tier: 'T2',
        modelRef: 'local-qwen-14b-v1',
        ragConfig: { rrfK: 60, maxRetrievalRounds: 2, useReranker: true, contextTokenBudget: 4096 },
        capabilities: {
          allowedResidencies: ['LOCAL_ONLY', 'US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: true,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: microUsd(3_000n),
          retrievalCostMicroUsd: microUsd(500n),
          toolCostMicroUsd: microUsd(500n),
          verificationCostMicroUsd: microUsd(1_000n),
          reworkProbUpperBps: 1_000, // 10%
          reworkCostMicroUsd: microUsd(5_000n), // +500n expected rework
          delayLossMicroUsd: microUsd(200n),
          scarceQuotaOpportunityCostMicroUsd: microUsd(300n),
          tailLatencyMs: 250,
        },
        verificationTier: 'holdout_rubric',
        reasoningEffort: 'medium',
        dataResidency: 'LOCAL_ONLY',
        qualityLowerBoundBps: 8_800,
        fitScoreBps: 8_700,
      });

      const t3Expensive = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'strat-t3-expensive',
        name: 't3-remote-frontier',
        domain: 'dedup',
        tier: 'T3',
        modelRef: 'frontier-v1',
        ragConfig: { rrfK: 60, maxRetrievalRounds: 3, useReranker: true, contextTokenBudget: 16_384 },
        capabilities: {
          allowedResidencies: ['US'],
          supportedModalities: ['text', 'vision'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: true,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: microUsd(25_000n),
          retrievalCostMicroUsd: microUsd(2_000n),
          toolCostMicroUsd: microUsd(1_000n),
          verificationCostMicroUsd: microUsd(3_000n),
          reworkProbUpperBps: 200,
          reworkCostMicroUsd: microUsd(20_000n),
          delayLossMicroUsd: microUsd(1_000n),
          scarceQuotaOpportunityCostMicroUsd: microUsd(5_000n),
          tailLatencyMs: 120,
        },
        verificationTier: 'multi_judge',
        reasoningEffort: 'high',
        dataResidency: 'US',
        qualityLowerBoundBps: 9_400,
        fitScoreBps: 9_600,
      });

      // Replay test for BigInt revival on CognitiveStrategyRecord
      const t2Replay = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'strat-t2-cheap',
        name: 't2-local-rag-cheap',
        domain: 'dedup',
        tier: 'T2',
        modelRef: 'local-qwen-14b-v1',
        ragConfig: { rrfK: 60, maxRetrievalRounds: 2, useReranker: true, contextTokenBudget: 4096 },
        capabilities: {
          allowedResidencies: ['LOCAL_ONLY', 'US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: true,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: microUsd(3_000n),
          retrievalCostMicroUsd: microUsd(500n),
          toolCostMicroUsd: microUsd(500n),
          verificationCostMicroUsd: microUsd(1_000n),
          reworkProbUpperBps: 1_000,
          reworkCostMicroUsd: microUsd(5_000n),
          delayLossMicroUsd: microUsd(200n),
          scarceQuotaOpportunityCostMicroUsd: microUsd(300n),
          tailLatencyMs: 250,
        },
        verificationTier: 'holdout_rubric',
        reasoningEffort: 'medium',
        dataResidency: 'LOCAL_ONLY',
        qualityLowerBoundBps: 8_800,
        fitScoreBps: 8_700,
      });
      expect(t2Replay.replayed).toBe(true);
      expect(typeof t2Replay.result.costProfile.inferenceCostMicroUsd).toBe('bigint');
      expect(t2Replay.result.costProfile.inferenceCostMicroUsd).toBe(microUsd(3_000n));

      // State machine: DRAFT -> ACTIVE forbidden directly
      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-draft-active-fail',
          strategyId: t0Draft.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Move t0Draft: DRAFT -> CANDIDATE
      const t0Cand = await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-t0-cand',
        strategyId: t0Draft.result.strategyId,
        expectedVersion: 1,
        nextStatus: 'CANDIDATE',
        reason: 'Ready for A/B/C holdout test',
      });
      expect(t0Cand.result.status).toBe('CANDIDATE');
      expect(t0Cand.result.version).toBe(2);

      // Seed incomplete (RUNNING) experiment and failing COMPLETED experiment (with missing/UNKNOWN outcome)
      const runningExpId = await seedHoldoutExperiment(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        runnerId: agent.result.principalId,
        keyPrefix: 'running-holdout',
        armCode: 't2-local-rag-cheap',
        baselineVerdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
        treatmentVerdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
        completeStatus: null,
      });

      const deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // Promote with RUNNING experiment -> FORBIDDEN + durable DENY audit!
      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-running-fail',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: runningExpId,
          minHoldoutSamples: 5,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 1);

      // Failing COMPLETED experiment (unrecorded assignment counts as UNKNOWN in denominator, dropping lower bound!)
      const failingExpId = await seedHoldoutExperiment(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        runnerId: agent.result.principalId,
        keyPrefix: 'failing-holdout',
        armCode: 't2-local-rag-cheap',
        baselineVerdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
        treatmentVerdicts: ['PASS', 'PASS', 'PASS', 'PASS', null, null],
        completeStatus: 'COMPLETED',
      });

      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-inferior-fail',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: failingExpId,
          minHoldoutSamples: 6,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 2);

      // Low caller qualityFloorBps CANNOT weaken baseline non-inferiority!
      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-low-floor-cannot-weaken',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: failingExpId,
          minHoldoutSamples: 6,
          qualityFloorBps: 1_000,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 3);

      // Passing COMPLETED A/B/C holdout experiment with matching VARIANT arms for t2, t3, t0 alongside regressed EXTRA_VARIANT
      const passingExpId = await seedHoldoutExperiment(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        runnerId: agent.result.principalId,
        keyPrefix: 'passing-holdout',
        baselineVerdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
        variants: [
          {
            armCode: 't2-local-rag-cheap',
            verdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
          },
          {
            armCode: 't3-remote-frontier',
            verdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
          },
          {
            armCode: 't0-deterministic-parser',
            verdicts: ['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS'],
          },
          {
            armCode: 'EXTRA_VARIANT',
            verdicts: ['PASS', 'PASS', 'PASS', 'FAIL', 'UNKNOWN', 'FAIL'],
          },
        ],
        completeStatus: 'COMPLETED',
      });

      // Strategy matching regressed arm 'EXTRA_VARIANT' CANNOT piggyback on passing arms (and low qualityFloorBps cannot weaken)!
      const regressedStrat = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'strat-extra-regressed-reg',
        name: 'EXTRA_VARIANT',
        domain: 'dedup',
        tier: 'T2',
        modelRef: 'regressed-model',
        ragConfig: {},
        capabilities: {
          allowedResidencies: ['US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: false,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: 1_000n,
          retrievalCostMicroUsd: 0n,
          toolCostMicroUsd: 0n,
          verificationCostMicroUsd: 500n,
          reworkProbUpperBps: 1_000,
          reworkCostMicroUsd: 2_000n,
          delayLossMicroUsd: 0n,
          scarceQuotaOpportunityCostMicroUsd: 0n,
          tailLatencyMs: 200,
        },
        verificationTier: 'rubric',
        reasoningEffort: 'low',
        dataResidency: 'US',
        qualityLowerBoundBps: 7_000,
        fitScoreBps: 7_000,
      });

      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-regressed-arm-fail',
          strategyId: regressedStrat.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: passingExpId,
          minHoldoutSamples: 6,
          qualityFloorBps: 500,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 4);

      // Unmatched strategy name CANNOT piggyback on passing arms in passingExpId!
      const unmatchedStrat = await registerCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'strat-unmatched-reg',
        name: 'unmatched-strategy-no-arm',
        domain: 'dedup',
        tier: 'T2',
        modelRef: 'untested-model',
        ragConfig: {},
        capabilities: {
          allowedResidencies: ['US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: false,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: 1_000n,
          retrievalCostMicroUsd: 0n,
          toolCostMicroUsd: 0n,
          verificationCostMicroUsd: 500n,
          reworkProbUpperBps: 0,
          reworkCostMicroUsd: 0n,
          delayLossMicroUsd: 0n,
          scarceQuotaOpportunityCostMicroUsd: 0n,
          tailLatencyMs: 200,
        },
        verificationTier: 'rubric',
        reasoningEffort: 'low',
        dataResidency: 'US',
        qualityLowerBoundBps: 9_000,
        fitScoreBps: 9_000,
      });

      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-unmatched-arm-fail',
          strategyId: unmatchedStrat.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: passingExpId,
          minHoldoutSamples: 6,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 5);

      // High caller qualityFloorBps tightens gate above baseline lower bound and denies promotion
      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-tightened-floor-fail',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: passingExpId,
          minHoldoutSamples: 6,
          qualityFloorBps: 9_500,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 6);

      // Baseline sampleSize < minHoldoutSamples blocked even if treatment had >= minHoldoutSamples
      const smallBaseExpId = await seedHoldoutExperiment(bus, {
        companyId: seeded.companyId,
        humanId: seeded.founderPrincipalId,
        runnerId: agent.result.principalId,
        keyPrefix: 'small-baseline-holdout',
        armCode: 't2-local-rag-cheap',
        baselineVerdicts: ['PASS', 'PASS'],
        treatmentVerdicts: ['PASS', 'PASS'],
        completeStatus: 'COMPLETED',
      });
      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-small-base-fail',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: smallBaseExpId,
          minHoldoutSamples: 5,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 7);

      // Insufficient minHoldoutSamples still blocked
      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-min-samples-fail',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 1,
          nextStatus: 'ACTIVE',
          experimentId: passingExpId,
          minHoldoutSamples: 10,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 8);

      // Promote t2Cheap, t3Expensive, and t0Cand to ACTIVE
      const t2Active = await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-t2-active',
        strategyId: t2Cheap.result.strategyId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
        experimentId: passingExpId,
        minHoldoutSamples: 6,
        reason: 'Passed 6/6 holdout A/B/C gate',
      });
      expect(t2Active.result.status).toBe('ACTIVE');
      expect(t2Active.result.experimentId).toBe(passingExpId);
      expect(t2Active.result.approvedByPrincipalId).toBe(seeded.founderPrincipalId);
      expect(t2Active.result.version).toBe(2);

      // Test FROZEN -> ACTIVE lifecycle (rejected without experimentId, allowed with valid passingExpId)
      const t2Frozen = await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-t2-freeze',
        strategyId: t2Cheap.result.strategyId,
        expectedVersion: 2,
        nextStatus: 'FROZEN',
        reason: 'Temporary freeze check',
      });
      expect(t2Frozen.result.status).toBe('FROZEN');
      expect(t2Frozen.result.version).toBe(3);

      await expectOpcErrorCode(
        promoteCognitiveStrategy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-t2-unfreeze-no-exp',
          strategyId: t2Cheap.result.strategyId,
          expectedVersion: 3,
          nextStatus: 'ACTIVE',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 9);

      const t2Reactivated = await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-t2-reactivate-ok',
        strategyId: t2Cheap.result.strategyId,
        expectedVersion: 3,
        nextStatus: 'ACTIVE',
        experimentId: passingExpId,
        minHoldoutSamples: 6,
        reason: 'Re-activated with holdout proof',
      });
      expect(t2Reactivated.result.status).toBe('ACTIVE');
      expect(t2Reactivated.result.version).toBe(4);

      const t3Active = await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-t3-active',
        strategyId: t3Expensive.result.strategyId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
        experimentId: passingExpId,
        minHoldoutSamples: 6,
      });
      expect(t3Active.result.status).toBe('ACTIVE');

      // T0 strategy remains CANDIDATE first so we can test Stage-2 Pareto between t2Cheap & t3Expensive
      // Check Pareto selection between t2Cheap (expected cost = 3000+500+500+1000+500+200+300 = 6000n, latency=250, quality=8800)
      // and t3Expensive (expected cost = 25000+2000+1000+3000+400+1000+5000 = 37400n, latency=120, quality=9400)
      // Both are Pareto non-dominated (t2 is cheaper, t3 is faster & higher quality); Stage-2 chooses minimum expected total cost -> t2Cheap!
      const paretoUs = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: {
          requiredResidency: 'US',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: true,
          deterministicCapable: false,
          qualityFloorBps: 8_500,
          deadlineMs: 500,
          maxBudgetMicroUsd: microUsd(100_000n),
        },
      });
      expect(paretoUs.result.status).toBe('SELECTED');
      expect(paretoUs.result.selected?.profileId).toBe(t2Cheap.result.strategyId);
      expect(paretoUs.result.selected?.expectedTotalCostMicroUsd).toBe(microUsd(6_000n));
      expect(paretoUs.result.paretoFrontierIds).toContain(t2Cheap.result.strategyId);
      expect(paretoUs.result.paretoFrontierIds).toContain(t3Expensive.result.strategyId);
      // t0Cand is still CANDIDATE, so excluded when includeCandidates is omitted/false
      expect(
        paretoUs.result.rankedFeasible.some((p) => p.profileId === t0Cand.result.strategyId),
      ).toBe(false);

      // Local-only data residency hard filter rejects t3Expensive (US only) and selects t2Cheap
      const localOnlySelect = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: {
          requiredResidency: 'LOCAL_ONLY',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: false,
          deterministicCapable: false,
          qualityFloorBps: 8_500,
          deadlineMs: 500,
          maxBudgetMicroUsd: microUsd(100_000n),
        },
      });
      expect(localOnlySelect.result.status).toBe('SELECTED');
      expect(localOnlySelect.result.selected?.profileId).toBe(t2Cheap.result.strategyId);
      expect(localOnlySelect.result.rejections).toContainEqual({
        profileId: t3Expensive.result.strategyId,
        reasons: ['data_residency_or_export_forbidden'],
      });

      // Impossible quality floor returns NO_FEASIBLE_PROFILE (NEVER silently degrades quality!)
      const infeasibleQuality = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: {
          requiredResidency: 'LOCAL_ONLY',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: false,
          deterministicCapable: false,
          qualityFloorBps: 9_900,
          deadlineMs: 500,
          maxBudgetMicroUsd: microUsd(100_000n),
        },
      });
      expect(infeasibleQuality.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(infeasibleQuality.result.selected).toBeNull();
      expect(
        infeasibleQuality.result.rejections.find((r) => r.profileId === t2Cheap.result.strategyId)
          ?.reasons,
      ).toContain('quality_below_floor');

      // Budget hard filter rejects strategies whose expected cost exceeds maxBudgetMicroUsd
      const overBudgetSelect = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: {
          requiredResidency: 'US',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: true,
          deterministicCapable: false,
          qualityFloorBps: 8_500,
          deadlineMs: 500,
          maxBudgetMicroUsd: microUsd(1_000n),
        },
      });
      expect(overBudgetSelect.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(
        overBudgetSelect.result.rejections.find((r) => r.profileId === t2Cheap.result.strategyId)
          ?.reasons,
      ).toContain('expected_cost_exceeds_budget');

      // includeCandidates: true evaluates CANDIDATE strategies and respects authorizedStrategyIds
      const includeCandSelect = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        includeCandidates: true,
        authorizedStrategyIds: [t0Cand.result.strategyId, t2Cheap.result.strategyId],
        requirements: {
          requiredResidency: 'LOCAL_ONLY',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: false,
          deterministicCapable: true,
          qualityFloorBps: 8_500,
          deadlineMs: 500,
          maxBudgetMicroUsd: microUsd(100_000n),
        },
      });
      expect(includeCandSelect.result.status).toBe('SELECTED');
      expect(includeCandSelect.result.selected?.profileId).toBe(t0Cand.result.strategyId);
      expect(
        includeCandSelect.result.rejections.find((r) => r.profileId === t3Expensive.result.strategyId)
          ?.reasons,
      ).toContain('unauthorized_profile');

      // Promote T0 to ACTIVE & verify T0 deterministic non-override when deterministicCapable: true!
      const t0Active = await promoteCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-t0-active',
        strategyId: t0Cand.result.strategyId,
        expectedVersion: 2,
        nextStatus: 'ACTIVE',
        experimentId: passingExpId,
        minHoldoutSamples: 6,
      });
      expect(t0Active.result.status).toBe('ACTIVE');

      const deterministicSelected = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: {
          requiredResidency: 'LOCAL_ONLY',
          requiredModalities: ['text'],
          requiresStructuredOutput: true,
          requiresTools: true,
          requiresReasoningEffort: false,
          deterministicCapable: true,
          qualityFloorBps: 8_500,
          deadlineMs: 500,
          maxBudgetMicroUsd: microUsd(100_000n),
        },
      });
      expect(deterministicSelected.result.status).toBe('SELECTED');
      expect(deterministicSelected.result.selected?.profileId).toBe(t0Active.result.strategyId);
      expect(deterministicSelected.result.selected?.tier).toBe('T0');
      expect(deterministicSelected.result.rejections).toContainEqual({
        profileId: t2Cheap.result.strategyId,
        reasons: ['deterministic_t0_cannot_be_overridden_by_llm'],
      });

      // Live opc.compute_pool isolation and unhealthy ONLINE telemetry checks for LOCAL_ONLY
      const localPoolId = randomUUID();
      await pool.query(
        `INSERT INTO opc.compute_pool (
           id, company_id, pool_key, placement, region, data_residency_policy,
           isolation_level, vram_capacity_mb, slot_capacity, max_temp_celsius, max_observation_age_sec, status
         ) VALUES (
           $1, $2, 'gpu-local-1', 'LOCAL_GPU', 'local', 'LOCAL_ONLY',
           'dedicated', 24576, 4, 85, 60, 'ISOLATED'
         )`,
        [localPoolId, seeded.companyId],
      );
      const localOnlyRequirements = {
        requiredResidency: 'LOCAL_ONLY',
        requiredModalities: ['text'],
        requiresStructuredOutput: true,
        requiresTools: true,
        requiresReasoningEffort: false,
        deterministicCapable: true,
        qualityFloorBps: 8_500,
        deadlineMs: 500,
        maxBudgetMicroUsd: microUsd(100_000n),
      };
      const poolIsolated = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: localOnlyRequirements,
      });
      expect(poolIsolated.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(
        poolIsolated.result.rejections.find((r) => r.profileId === t0Active.result.strategyId)
          ?.reasons,
      ).toContain('compute_pool_unavailable');

      // ONLINE pool with NULL observation telemetry MUST still be unavailable
      await pool.query(
        `UPDATE opc.compute_pool
         SET status = 'ONLINE'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, localPoolId],
      );
      const poolNullTelemetry = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: localOnlyRequirements,
      });
      expect(poolNullTelemetry.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(
        poolNullTelemetry.result.rejections.find((r) => r.profileId === t0Active.result.strategyId)
          ?.reasons,
      ).toContain('compute_pool_unavailable');

      // ONLINE pool with stale observed_at (> max_observation_age_sec) MUST be unavailable
      await pool.query(
        `UPDATE opc.compute_pool
         SET observed_vram_mb = 24576,
             observed_slots = 4,
             observed_temp_celsius = 62,
             observed_at = clock_timestamp() - interval '300 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, localPoolId],
      );
      const poolStaleTelemetry = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: localOnlyRequirements,
      });
      expect(poolStaleTelemetry.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(
        poolStaleTelemetry.result.rejections.find((r) => r.profileId === t0Active.result.strategyId)
          ?.reasons,
      ).toContain('compute_pool_unavailable');

      // ONLINE pool with observed_temp_celsius > max_temp_celsius MUST be unavailable
      await pool.query(
        `UPDATE opc.compute_pool
         SET observed_temp_celsius = 95,
             observed_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, localPoolId],
      );
      const poolOverheated = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: localOnlyRequirements,
      });
      expect(poolOverheated.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(
        poolOverheated.result.rejections.find((r) => r.profileId === t0Active.result.strategyId)
          ?.reasons,
      ).toContain('compute_pool_unavailable');

      // ONLINE pool with exhausted slots (min(slot_capacity, observed_slots) <= slots_reserved) MUST be unavailable
      await pool.query(
        `UPDATE opc.compute_pool
         SET observed_temp_celsius = 62,
             slots_reserved = 4,
             observed_slots = 4,
             observed_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, localPoolId],
      );
      const poolNoSlots = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: localOnlyRequirements,
      });
      expect(poolNoSlots.result.status).toBe('NO_FEASIBLE_PROFILE');
      expect(
        poolNoSlots.result.rejections.find((r) => r.profileId === t0Active.result.strategyId)
          ?.reasons,
      ).toContain('compute_pool_unavailable');

      // ONLINE pool with fresh, cool, available capacity succeeds!
      await pool.query(
        `UPDATE opc.compute_pool
         SET slots_reserved = 1,
             observed_slots = 4,
             observed_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, localPoolId],
      );
      const poolHealthy = await selectOptimalCognitiveStrategy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        requirements: localOnlyRequirements,
      });
      expect(poolHealthy.result.status).toBe('SELECTED');
      expect(poolHealthy.result.selected?.profileId).toBe(t0Active.result.strategyId);

      // listCognitiveStrategies + cross-tenant isolation
      const listed = await listCognitiveStrategies(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        domain: 'dedup',
        status: 'ACTIVE',
      });
      expect(listed.result).toHaveLength(3);

      const otherList = await listCognitiveStrategies(bus, {
        companyId: otherCompany.companyId,
        actorPrincipalId: otherCompany.founderPrincipalId,
      });
      expect(otherList.result).toHaveLength(0);
    });
  });

  it('enforces speculative sandbox isolation, side-effect block, root budget cap, billing all branches, single winner, immutability, and idempotency (SCH-009)', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-m6-spec-art-'));
    const containerPrefix = `opc-m6-spec-${randomUUID().slice(0, 8)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Speculative Sandbox Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-spec-1',
        });
        const otherCompany = await bootstrapCompany(pool, {
          companyName: 'Other Speculative Corp',
          capMicroUsd: microUsd(5_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-spec-other',
        });
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempArtDir);

        const runnerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-spec-agent',
          kind: 'agent',
          name: 'Speculative Runner',
          permissions: [
            'org.request.route',
            'task.create',
            'step.claim',
            'step.result.submit',
            'view.query',
          ],
        });
        const specService = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-spec-service',
          kind: 'service',
          name: 'Speculative Settlement & Verification Service',
          permissions: ['usage.settle', 'step.verify', 'view.query'],
        });

        const envelope = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'spec-env-1',
          accountId: seeded.budgetAccountId,
          ownerPrincipalId: runnerAgent.result.principalId,
          label: 'Speculative Budget Envelope',
          capMicroUsd: microUsd(200_000n),
        });

        const createdTask = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'spec-task-1',
          title: 'Parallel Speculative Search',
          steps: [
            { stepKey: 's1', title: 'Explore candidates' },
            { stepKey: 's2', title: 'Explore candidates (no winner)' },
          ],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'spec-task-ready',
          taskId: createdTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: createdTask.result.version,
        });
        const tId = createdTask.result.taskId;
        const sId = createdTask.result.steps[0]!.stepId;
        const sId2 = createdTask.result.steps[1]!.stepId;

        const otherTask = await createTask(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'spec-other-task-1',
          title: 'Other Tenant Task',
          steps: [{ stepKey: 's1', title: 'Other step' }],
        });
        const otherSId = otherTask.result.steps[0]!.stepId;

        // Non-string branchRef rejected with VALIDATION_ERROR (no String(...) coercion)
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-non-string-branch-ref',
            speculationBatchKey: 'batch-neg-1',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(100_000n),
            branches: [
              {
                branchRef: 123 as unknown as string,
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_000,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b2',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: false,
                qualityScoreBps: 7_000,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'VALIDATION_ERROR',
        );

        const deniesBefore = await countDeniedAudits(pool, seeded.companyId);

        // Non-sandboxed -> FORBIDDEN + DENY audit
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-no-sandbox',
            speculationBatchKey: 'batch-neg-2',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: false,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(100_000n),
            branches: [
              {
                branchRef: 'b1',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_000,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b2',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: false,
                qualityScoreBps: 7_000,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 1);

        // External side effects unblocked -> FORBIDDEN + DENY audit
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-side-effects-unblocked',
            speculationBatchKey: 'batch-neg-3',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: false,
            rootBudgetCapMicroUsd: microUsd(100_000n),
            branches: [
              {
                branchRef: 'b1',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_000,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b2',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: false,
                qualityScoreBps: 7_000,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 2);

        // Branch attempted external side effect -> FORBIDDEN + DENY audit
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-side-effect',
            speculationBatchKey: 'batch-neg-4',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(100_000n),
            branches: [
              {
                branchRef: 'b1',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_000,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b2',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_500,
                attemptedExternalSideEffect: true,
              },
            ],
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 3);

        // Sum of ALL branches exceeds rootBudgetCapMicroUsd -> BUDGET_EXCEEDED + DENY audit
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-over-budget',
            speculationBatchKey: 'batch-neg-5',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(45_000n),
            branches: [
              {
                branchRef: 'b1',
                costMicroUsd: microUsd(20_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_100,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b2',
                costMicroUsd: microUsd(15_000n),
                verifiedPassed: false,
                qualityScoreBps: 6_000,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b3',
                costMicroUsd: microUsd(15_000n),
                verifiedPassed: true,
                qualityScoreBps: 8_800,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'BUDGET_EXCEEDED',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore + 4);

        // Cross-tenant stepId rejected
        await expectOpcErrorCode(
          recordSpeculativeExecutionRun(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-cross-tenant',
            speculationBatchKey: 'batch-neg-6',
            taskId: tId,
            stepId: stepId(otherSId),
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: microUsd(100_000n),
            branches: [
              {
                branchRef: 'b1',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: true,
                qualityScoreBps: 9_000,
                attemptedExternalSideEffect: false,
              },
              {
                branchRef: 'b2',
                costMicroUsd: microUsd(10_000n),
                verifiedPassed: false,
                qualityScoreBps: 5_000,
                attemptedExternalSideEffect: false,
              },
            ],
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // Valid 4-phase reserve-first Docker speculative execution bills ALL 3 branches (50_000n) and commits single highest-quality verified winner ('b3')
        const specOkInput = {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: 'spec-valid-1',
          speculationBatchKey: 'batch-valid-1',
          taskId: tId,
          stepId: sId,
          envelopeId: envelope.result.envelopeId,
          rootBudgetCapMicroUsd: microUsd(60_000n),
          producerPrincipalId: runnerAgent.result.principalId,
          branches: [
            {
              branchRef: 'b1',
              reservedMicroUsd: microUsd(20_000n),
              scriptSource: "open('/output/out.txt', 'w').write('candidate-b1')\n",
              outputFilePath: 'out.txt',
              timeoutMs: 15_000,
              qualityScoreBps: 8_900,
            },
            {
              branchRef: 'b2',
              reservedMicroUsd: microUsd(15_000n),
              scriptSource: 'import sys\nsys.exit(1)\n', // fails verification despite higher score!
              outputFilePath: 'out.txt',
              timeoutMs: 15_000,
              qualityScoreBps: 9_900,
            },
            {
              branchRef: 'b3',
              reservedMicroUsd: microUsd(15_000n),
              scriptSource: "open('/output/out.txt', 'w').write('candidate-b3')\n",
              outputFilePath: 'out.txt',
              timeoutMs: 15_000,
              qualityScoreBps: 9_400,
            },
          ],
        } as const;

        const specOkDeps = {
          sandboxRunner,
          artifactStore,
          settlerPrincipalId: specService.result.principalId,
          trustedVerifierPrincipalId: specService.result.principalId,
          measureBranchCost: ({ branchRef }: { readonly branchRef: string }) =>
            branchRef === 'b1' ? microUsd(20_000n) : microUsd(15_000n),
          branchOutputEvaluator: ({ outputText }: { readonly outputText: string }) =>
            outputText === 'candidate-b1' || outputText === 'candidate-b3'
              ? { passed: true }
              : 'FAIL',
        };

        const specOk = await executeSpeculativeBranches(bus, specOkDeps, specOkInput);
        expect(specOk.replayed).toBe(false);
        expect(specOk.result.winnerBranchRef).toBe('b3');
        expect(specOk.result.discardedBranchRefs).toEqual(['b1', 'b2']);
        expect(specOk.result.losersMustNotPublish).toBe(true);
        expect(specOk.result.totalBranchesCostMicroUsd).toBe(microUsd(50_000n));
        expect(specOk.result.rootBudgetCapMicroUsd).toBe(microUsd(60_000n));
        expect(specOk.result.branchCount).toBe(3);
        expect(specOk.result.winningStepResultId).toBeTruthy();
        expect(specOk.result.usageEntryIds).toHaveLength(3);

        // Idempotent replay revives BigInt fields
        const specReplay = await executeSpeculativeBranches(bus, specOkDeps, specOkInput);
        expect(specReplay.replayed).toBe(true);
        expect(typeof specReplay.result.totalBranchesCostMicroUsd).toBe('bigint');
        expect(specReplay.result.totalBranchesCostMicroUsd).toBe(microUsd(50_000n));
        expect(typeof specReplay.result.branches[0]!.costMicroUsd).toBe('bigint');

        // Immutable in PG
        await expect(
          pool.query("UPDATE opc.speculative_execution_run SET winner_branch_ref = 'b1' WHERE id = $1", [
            specOk.result.speculativeRunId,
          ]),
        ).rejects.toThrow(/immutable fact/);

        // All branches fail verification -> winnerBranchRef is null, ALL branches discarded & ALL billed!
        const specNoWinner = await executeSpeculativeBranches(
          bus,
          {
            sandboxRunner,
            artifactStore,
            settlerPrincipalId: specService.result.principalId,
            trustedVerifierPrincipalId: specService.result.principalId,
            measureBranchCost: ({ branchRef }) =>
              branchRef === 'fail-1' ? microUsd(12_000n) : microUsd(18_000n),
            branchOutputEvaluator: () => 'FAIL',
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: 'spec-no-winner-1',
            speculationBatchKey: 'batch-no-winner-1',
            taskId: tId,
            stepId: sId2,
            envelopeId: envelope.result.envelopeId,
            rootBudgetCapMicroUsd: microUsd(40_000n),
            producerPrincipalId: runnerAgent.result.principalId,
            branches: [
              {
                branchRef: 'fail-1',
                reservedMicroUsd: microUsd(12_000n),
                scriptSource: 'import sys\nsys.exit(1)\n',
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 8_000,
              },
              {
                branchRef: 'fail-2',
                reservedMicroUsd: microUsd(18_000n),
                scriptSource: 'import sys\nsys.exit(1)\n',
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 7_500,
              },
            ],
          },
        );
        expect(specNoWinner.result.winnerBranchRef).toBeNull();
        expect(specNoWinner.result.discardedBranchRefs).toEqual(['fail-1', 'fail-2']);
        expect(specNoWinner.result.totalBranchesCostMicroUsd).toBe(microUsd(30_000n));
        expect(specNoWinner.result.usageEntryIds).toHaveLength(2);

        // List view + cross-tenant isolation
        const runs = await listSpeculativeRuns(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          taskId: tId,
        });
        expect(runs.result).toHaveLength(2);
        expect(runs.result.map((r) => r.speculativeRunId)).toContain(specOk.result.speculativeRunId);
        expect(runs.result.map((r) => r.speculativeRunId)).toContain(
          specNoWinner.result.speculativeRunId,
        );

        await expectOpcErrorCode(
          listSpeculativeRuns(bus, {
            companyId: otherCompany.companyId,
            actorPrincipalId: otherCompany.founderPrincipalId,
            taskId: tId,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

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
});
