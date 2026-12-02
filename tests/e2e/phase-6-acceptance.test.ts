import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  assignExperimentSamples,
  completeExperiment,
  createDockerComputeTerminationVerifier,
  createExperiment,
  executeExperimentAssignment,
  promoteMemory,
  proposeMemory,
  recordCapabilityEvaluation,
  recordExperimentOutcome,
  recordRoutingFeedbackObservation,
  registerCapabilityVersion,
  registerExperimentVariant,
  resolvePinnedCapability,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  LocalArtifactStore,
} from '../../packages/gateway/src/index.js';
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
  capabilityId,
  microUsd,
  weightPolicyId,
  type CompanyId,
  type EnvelopeId,
  type ExperimentId,
  type MicroUsd,
  type PrincipalId,
  type WeightPolicyId,
} from '../../packages/shared/src/index.js';

const execFileAsync = promisify(execFile);

type PgPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST';
    readonly token: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${options.token}`,
  };
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await response.json()) as T;
  return { status: response.status, json };
}

async function countDeniedAudits(
  pool: PgPool,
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

async function snapshotAuthorityTables(pool: PgPool, companyIdValue: CompanyId) {
  const [grants, quota, accounts, envelopes, capHeads] = await Promise.all([
    pool.query('SELECT * FROM opc.grant_record WHERE company_id = $1 ORDER BY id ASC', [
      companyIdValue,
    ]),
    pool.query('SELECT * FROM opc.agent_quota_policy WHERE company_id = $1', [companyIdValue]),
    pool.query('SELECT * FROM opc.budget_account WHERE company_id = $1 ORDER BY id ASC', [
      companyIdValue,
    ]),
    pool.query('SELECT * FROM opc.envelope WHERE company_id = $1 ORDER BY id ASC', [
      companyIdValue,
    ]),
    pool.query(
      'SELECT * FROM opc.capability_head WHERE company_id = $1 ORDER BY capability_id ASC',
      [companyIdValue],
    ),
  ]);
  return {
    grants: grants.rows,
    quota: quota.rows,
    accounts: accounts.rows,
    envelopes: envelopes.rows,
    capHeads: capHeads.rows,
  };
}

async function seedCompletedHoldoutExperiment(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly humanId: PrincipalId;
    readonly runnerId: PrincipalId;
    readonly keyPrefix: string;
    readonly armCodes: readonly string[];
  },
): Promise<ExperimentId> {
  const exp = await createExperiment(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-exp`,
    name: `LG-06 Holdout ${params.keyPrefix}`,
    protocolHash: sha256Hex(`${params.keyPrefix}-proto`),
    datasetRef: `holdout:${params.keyPrefix}`,
    holdoutHash: sha256Hex(`${params.keyPrefix}-holdout`),
    rubricHash: sha256Hex(`${params.keyPrefix}-rubric`),
    maxAllowedRegressionBps: 0,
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

  const variantEntries: { readonly variantId: typeof baseVar.result.variantId; readonly ns: string }[] = [];
  for (let i = 0; i < params.armCodes.length; i += 1) {
    const ns = `ns:${params.keyPrefix}:var-${i}`;
    const v = await registerExperimentVariant(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.humanId,
      idempotencyKey: `${params.keyPrefix}-var-${i}`,
      experimentId: exp.result.experimentId,
      armCode: params.armCodes[i]!,
      role: 'VARIANT',
      namespaceKey: ns,
    });
    variantEntries.push({ variantId: v.result.variantId, ns });
  }

  const assigned = await assignExperimentSamples(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-assign`,
    experimentId: exp.result.experimentId,
    sampleKeys: Array.from({ length: 12 }, (_, idx) => `lg06-sample-${idx + 1}`),
  });

  const baseAssigns = assigned.result.assignments.filter((a) => a.variantId === baseVar.result.variantId);
  for (let i = 0; i < baseAssigns.length; i += 1) {
    const exec = await executeExperimentAssignment(
      bus,
      {
        armRunner: {
          executeArm: async () => ({
            outputBytes: `lg06-base-${i}`,
            directInferenceMicroUsd: microUsd(4_000n),
            durationMs: 200,
          }),
        },
        outputEvaluator: {
          evaluateOutput: () => (i === 0 ? 'FAIL' : 'PASS'),
        },
      },
      {
        companyId: params.companyId,
        actorPrincipalId: params.runnerId,
        idempotencyKey: `${params.keyPrefix}-base-exec-${i}`,
        experimentId: exp.result.experimentId,
        assignmentId: baseAssigns[i]!.assignmentId,
      },
    );
    await recordExperimentOutcome(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.runnerId,
      idempotencyKey: `${params.keyPrefix}-base-out-${i}`,
      experimentId: exp.result.experimentId,
      variantId: baseVar.result.variantId,
      assignmentId: baseAssigns[i]!.assignmentId,
      executionId: exec.result.executionId,
      namespaceKey: `ns:${params.keyPrefix}:base`,
      verdict: i === 0 ? 'FAIL' : 'PASS',
      directInferenceMicroUsd: microUsd(4_000n),
      durationMs: 200,
    });
  }

  for (let vIdx = 0; vIdx < variantEntries.length; vIdx += 1) {
    const entry = variantEntries[vIdx]!;
    const vAssigns = assigned.result.assignments.filter((a) => a.variantId === entry.variantId);
    for (let i = 0; i < vAssigns.length; i += 1) {
      const exec = await executeExperimentAssignment(
        bus,
        {
          armRunner: {
            executeArm: async () => ({
              outputBytes: `lg06-var-${vIdx}-${i}`,
              directInferenceMicroUsd: microUsd(2_000n),
              durationMs: 100,
            }),
          },
          outputEvaluator: {
            evaluateOutput: ({ outputBytes }) =>
              String(outputBytes) === `lg06-var-${vIdx}-${i}` ? 'PASS' : 'FAIL',
          },
        },
        {
          companyId: params.companyId,
          actorPrincipalId: params.runnerId,
          idempotencyKey: `${params.keyPrefix}-var-${vIdx}-exec-${i}`,
          experimentId: exp.result.experimentId,
          assignmentId: vAssigns[i]!.assignmentId,
        },
      );
      await recordExperimentOutcome(bus, {
        companyId: params.companyId,
        actorPrincipalId: params.runnerId,
        idempotencyKey: `${params.keyPrefix}-var-${vIdx}-out-${i}`,
        experimentId: exp.result.experimentId,
        variantId: entry.variantId,
        assignmentId: vAssigns[i]!.assignmentId,
        executionId: exec.result.executionId,
        namespaceKey: entry.ns,
        verdict: 'PASS',
        directInferenceMicroUsd: microUsd(2_000n),
        durationMs: 100,
      });
    }
  }

  await completeExperiment(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.humanId,
    idempotencyKey: `${params.keyPrefix}-complete`,
    experimentId: exp.result.experimentId,
    targetStatus: 'COMPLETED',
  });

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
    title: `LG-06 Feedback Batch ${params.keyPrefix}`,
    steps: params.verdicts.map((_, i) => ({ stepKey: `obs-${i}`, title: `Obs ${i}` })),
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
      idempotencyKey: `${params.keyPrefix}-sub-${i}`,
      output: { batch: params.keyPrefix, index: i },
    });
    if (submitted.result.kind !== 'submit_result') {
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

describe('Phase 6 End-to-End Acceptance Suite (OPC OS M6 v1.2 LG-06: LIFE-06-01..04, SCH-009, WGT-012, INT-014, ADV-09, ENGX-03, GSE-02, GSE-04)', () => {
  it('Pillar 1 (LIFE-06-01, WGT-012, INT-014) — AUTO weight policy cold-start 3/3 HOLD, bounded step & cooldown, quality-floor/drift FREEZE_ROLLBACK, and ZERO mutation to grants/quotas/budgets', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-06 Pillar 1 Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'lg06-p1-boot',
      });
      const opsSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p1-svc',
        orgId: seeded.rootOrgId,
        kind: 'service',
        name: 'Routing Calibration Service',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const workerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p1-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'Routing Worker',
        agentLifecycle: 'ACTIVE',
        permissions: ['step.claim', 'step.result.submit', 'view.query'],
      });
      const providerMain = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p1-prov-main',
        providerName: 'openai-main',
        accountFingerprint: `fp-lg06-main-${randomUUID()}`,
        credentialRef: 'secret://lg06/main',
        providerVersionTag: 'model-v1',
      });
      const providerCooldown = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p1-prov-cool',
        providerName: 'openai-cool',
        accountFingerprint: `fp-lg06-cool-${randomUUID()}`,
        credentialRef: 'secret://lg06/cool',
        providerVersionTag: 'model-v1',
      });

      const obsEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p1-obs-env',
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: seeded.founderPrincipalId,
        label: 'LG-06 P1 Observation Budget',
        capMicroUsd: microUsd(1_000_000n),
      });

      const app = createOpcServer({
        pool,
        bus,
        computeTerminationVerifier: createDockerComputeTerminationVerifier(),
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const svcToken = opsSvc.result.apiToken!;

        const authBefore = await snapshotAuthorityTables(pool, seeded.companyId);

        // 1. Register AUTO weight policy via HTTP
        const wpRes = await httpJson<{
          policyId: string;
          mode: string;
          frozen: boolean;
          activeWeights: Record<string, number>;
          fixedWeights: Record<string, number>;
          version: number;
        }>(baseUrl + '/api/optimize/weight-policies', {
          method: 'POST',
          token: founderToken,
          body: {
            scope: 'domain:coding',
            mode: 'AUTO',
            bounds: { minWeightBps: 1000, maxWeightBps: 8000, maxStepDeltaBps: 500 },
            fixedWeights: { fast: 4000, deep: 6000 },
            baselineCostMicroUsd: '1000',
            explorationCapMicroUsd: '50000',
            cooldownSeconds: 300,
            minSampleSize: 20,
            hysteresisMinGainBps: 150,
            qualityFloorBps: 7000,
            approvalRef: 'approval:lg06-p1',
            idempotencyKey: 'lg06-p1-wp',
          },
        });
        expect(wpRes.status).toBe(201);
        expect(wpRes.json.mode).toBe('AUTO');
        expect(wpRes.json.frozen).toBe(false);
        const policyId = wpRes.json.policyId;

        // 2. Cold-start 3/3 (< minSampleSize=20) MUST HOLD
        await seedStepObservations(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: opsSvc.result.principalId,
          settlerId: seeded.founderPrincipalId,
          envelopeId: obsEnvelope.result.envelopeId,
          policyId: weightPolicyId(policyId),
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId: providerMain.result.providerAccountId,
          keyPrefix: 'lg06-cold',
          verdicts: ['PASS', 'PASS', 'PASS'],
          amountMicroUsd: microUsd(600n),
        });
        const coldHold = await httpJson<{
          policy: { activeWeights: Record<string, number>; frozen: boolean; version: number };
          decision: { action: string; reasons: string[]; appliedDeltaBps: number };
        }>(baseUrl + `/api/optimize/weight-policies/${policyId}/calibrate`, {
          method: 'POST',
          token: svcToken,
          body: {
            profileKey: 'fast',
            domain: 'coding',
            providerAccountId: providerMain.result.providerAccountId,
            providerVersionTag: 'model-v1',
            sampleSize: 3,
            observedPasses: 3,
            unknownCount: 0,
            proposedWeightBps: 5500,
            candidateNetGainBps: 4000,
            versionDriftDetected: false,
            idempotencyKey: 'lg06-p1-cold',
          },
        });
        expect(coldHold.status).toBe(201);
        expect(coldHold.json.decision.action).toBe('HOLD');
        expect(coldHold.json.decision.reasons).toContain('insufficient_samples_cold_start_unknown');
        expect(coldHold.json.policy.activeWeights['fast']).toBe(4000);

        // 3. Valid calibration adjusts within bounded step delta (+500: 4000 -> 4500)
        await seedStepObservations(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: opsSvc.result.principalId,
          settlerId: seeded.founderPrincipalId,
          envelopeId: obsEnvelope.result.envelopeId,
          policyId: weightPolicyId(policyId),
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId: providerMain.result.providerAccountId,
          keyPrefix: 'lg06-adj1',
          verdicts: [
            ...Array.from({ length: 21 }, () => 'PASS' as const),
            'FAIL',
          ],
          amountMicroUsd: microUsd(600n),
        });
        const adj1 = await httpJson<{
          policy: { activeWeights: Record<string, number>; explorationSpentMicroUsd: string; version: number };
          decision: { action: string; nextWeightBps: number; appliedDeltaBps: number };
        }>(baseUrl + `/api/optimize/weight-policies/${policyId}/calibrate`, {
          method: 'POST',
          token: svcToken,
          body: {
            profileKey: 'fast',
            domain: 'coding',
            providerAccountId: providerMain.result.providerAccountId,
            providerVersionTag: 'model-v1',
            sampleSize: 25,
            observedPasses: 24,
            unknownCount: 0,
            proposedWeightBps: 6000,
            candidateNetGainBps: 3836,
            versionDriftDetected: false,
            idempotencyKey: 'lg06-p1-adj1',
          },
        });
        expect(adj1.status).toBe(201);
        expect(adj1.json.decision.action).toBe('ADJUST');
        expect(adj1.json.decision.appliedDeltaBps).toBe(500);
        expect(adj1.json.policy.activeWeights['fast']).toBe(4500);
        expect(adj1.json.policy.explorationSpentMicroUsd).toBe('15000');

        // 4. Immediate follow-up respects cooldown (300s) -> HOLD
        await seedStepObservations(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: opsSvc.result.principalId,
          settlerId: seeded.founderPrincipalId,
          envelopeId: obsEnvelope.result.envelopeId,
          policyId: weightPolicyId(policyId),
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId: providerCooldown.result.providerAccountId,
          keyPrefix: 'lg06-cool',
          verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
          amountMicroUsd: microUsd(200n),
        });
        const cooldownHold = await httpJson<{
          policy: { activeWeights: Record<string, number> };
          decision: { action: string; reasons: string[] };
        }>(baseUrl + `/api/optimize/weight-policies/${policyId}/calibrate`, {
          method: 'POST',
          token: svcToken,
          body: {
            profileKey: 'fast',
            domain: 'coding',
            providerAccountId: providerCooldown.result.providerAccountId,
            providerVersionTag: 'model-v1',
            sampleSize: 25,
            observedPasses: 25,
            unknownCount: 0,
            proposedWeightBps: 5000,
            candidateNetGainBps: 8000,
            versionDriftDetected: false,
            idempotencyKey: 'lg06-p1-cooldown',
          },
        });
        expect(cooldownHold.status).toBe(201);
        expect(cooldownHold.json.decision.action).toBe('HOLD');
        expect(cooldownHold.json.decision.reasons).toContain('cooldown_window_active');
        expect(cooldownHold.json.policy.activeWeights['fast']).toBe(4500);

        // 5. Quality floor breach (high UNKNOWN keeps denominator -> lower bound < 7000) -> FREEZE_ROLLBACK!
        await seedStepObservations(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: opsSvc.result.principalId,
          settlerId: seeded.founderPrincipalId,
          envelopeId: obsEnvelope.result.envelopeId,
          policyId: weightPolicyId(policyId),
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId: providerMain.result.providerAccountId,
          keyPrefix: 'lg06-breach',
          verdicts: [
            ...Array.from({ length: 15 }, () => 'PASS' as const),
            ...Array.from({ length: 9 }, () => 'UNKNOWN' as const),
            'FAIL',
          ],
          amountMicroUsd: microUsd(500n),
        });
        const breachRollback = await httpJson<{
          policy: { frozen: boolean; activeWeights: Record<string, number>; version: number };
          decision: { action: string; freezePolicy: boolean; reasons: string[] };
        }>(baseUrl + `/api/optimize/weight-policies/${policyId}/calibrate`, {
          method: 'POST',
          token: svcToken,
          body: {
            profileKey: 'fast',
            domain: 'coding',
            providerAccountId: providerMain.result.providerAccountId,
            providerVersionTag: 'model-v1',
            sampleSize: 25,
            observedPasses: 15,
            unknownCount: 9,
            proposedWeightBps: 5000,
            candidateNetGainBps: 2960,
            versionDriftDetected: false,
            idempotencyKey: 'lg06-p1-breach',
          },
        });
        expect(breachRollback.status).toBe(201);
        expect(breachRollback.json.decision.action).toBe('FREEZE_ROLLBACK');
        expect(breachRollback.json.decision.freezePolicy).toBe(true);
        expect(breachRollback.json.decision.reasons).toContain('quality_non_inferiority_floor_breached');
        expect(breachRollback.json.policy.frozen).toBe(true);
        expect(breachRollback.json.policy.activeWeights).toEqual({ fast: 4000, deep: 6000 });

        // 6. Unfreeze via CLI, then mutate provider_account.provider_version_tag and prove automatic DB version drift -> immediate FREEZE_ROLLBACK!
        const cliUnfreeze = await runCli(
          [
            'optimize',
            'policies',
            'freeze-rollback',
            policyId,
            '--expected-version',
            String(breachRollback.json.policy.version),
            '--operation',
            'UNFREEZE',
            '--reason',
            'Re-enabled after baseline inspection',
            '--idempotency-key',
            'lg06-p1-unfreeze',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliUnfreeze.exitCode, cliUnfreeze.stderr).toBe(0);

        await updateProviderAccountVersionTag(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg06-p1-prov-drift',
          providerAccountId: providerMain.result.providerAccountId,
          providerVersionTag: 'model-v2-drifted',
        });
        await seedStepObservations(bus, {
          companyId: seeded.companyId,
          humanId: seeded.founderPrincipalId,
          producerId: workerAgent.result.principalId,
          verifierId: opsSvc.result.principalId,
          settlerId: seeded.founderPrincipalId,
          envelopeId: obsEnvelope.result.envelopeId,
          policyId: weightPolicyId(policyId),
          profileKey: 'fast',
          domain: 'coding',
          providerAccountId: providerMain.result.providerAccountId,
          keyPrefix: 'lg06-drift',
          verdicts: Array.from({ length: 25 }, () => 'PASS' as const),
          amountMicroUsd: microUsd(500n),
        });
        const authBeforeDriftCal = await snapshotAuthorityTables(pool, seeded.companyId);
        const driftRollback = await httpJson<{
          policy: { frozen: boolean; activeWeights: Record<string, number> };
          decision: { action: string; reasons: string[] };
        }>(baseUrl + `/api/optimize/weight-policies/${policyId}/calibrate`, {
          method: 'POST',
          token: svcToken,
          body: {
            profileKey: 'fast',
            domain: 'coding',
            providerAccountId: providerMain.result.providerAccountId,
            providerVersionTag: 'model-v2-drifted',
            sampleSize: 25,
            observedPasses: 25,
            unknownCount: 0,
            proposedWeightBps: 5000,
            candidateNetGainBps: 5000,
            versionDriftDetected: false,
            idempotencyKey: 'lg06-p1-drift',
          },
        });
        expect(driftRollback.status).toBe(201);
        expect(driftRollback.json.decision.action).toBe('FREEZE_ROLLBACK');
        expect(driftRollback.json.decision.reasons).toContain('provider_or_profile_version_drift_detected');
        expect(driftRollback.json.policy.frozen).toBe(true);
        expect(driftRollback.json.policy.activeWeights).toEqual({ fast: 4000, deep: 6000 });

        // Verify via CLI HTTP & Direct-DB
        const cliSnapshots = await runCli(
          ['optimize', 'snapshots', 'list', '--policy-id', policyId, '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliSnapshots.exitCode, cliSnapshots.stderr).toBe(0);
        expect((JSON.parse(cliSnapshots.stdout) as { snapshots: unknown[] }).snapshots).toHaveLength(5);

        // INV-002 / INV-011: ZERO mutation to grants, quotas, budgets, capability heads!
        const authAfter = await snapshotAuthorityTables(pool, seeded.companyId);
        expect(authAfter.grants).toEqual(authBefore.grants);
        expect(authAfter.quota).toEqual(authBefore.quota);
        expect(authAfter.accounts).toEqual(authBefore.accounts);
        expect(authAfter.capHeads).toEqual(authBefore.capHeads);
        expect(authAfter).toEqual(authBeforeDriftCal);
      } finally {
        await app.close();
      }
    });
  });

  it('Pillar 2 (LIFE-06-02, A36, SCH-009, GSE-04) — Holdout-gated cognitive strategy promotion, Stage-1 NO_FEASIBLE_PROFILE, T0 non-override, Pareto BigInt selection & sandboxed speculative commit', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-lg06-p2-art-'));
    const containerPrefix = `opc-lg06-p2-${randomUUID().slice(0, 8)}-`;
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
      const artifactStore = new LocalArtifactStore(tempArtDir);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-06 Pillar 2 Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'lg06-p2-boot',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p2-eval',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'P2 Holdout Evaluator',
        permissions: ['capability.publish', 'step.verify', 'usage.settle', 'view.query'],
      });
      const specService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p2-spec-svc',
        orgId: seeded.rootOrgId,
        kind: 'service',
        name: 'P2 Speculative Settlement & Verification Service',
        permissions: ['step.verify', 'usage.settle', 'view.query'],
      });
      const runnerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p2-agent',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'P2 Speculative Runner',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'org.request.route',
          'task.create',
          'strategy.select',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
        issueApiToken: true,
      });

      const task = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p2-task',
        title: 'LG-06 Speculative Verification',
        steps: [{ stepKey: 'solve', title: 'Speculative solve' }],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p2-task-ready',
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: task.result.version,
      });
      const tId = task.result.taskId;
      const sId = task.result.steps[0]!.stepId;

      const specEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p2-spec-env',
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: runnerAgent.result.principalId,
        label: 'LG-06 P2 Speculative Envelope',
        capMicroUsd: microUsd(50_000n),
      });

      const app = createOpcServer({
        pool,
        bus,
        sandboxRunner,
        artifactStore,
        speculativeCostMeter: ({ branchRef }) =>
          branchRef === 'branch-a'
            ? microUsd(2_200n)
            : branchRef === 'branch-b'
              ? microUsd(3_100n)
              : microUsd(1_700n),
        speculativeBranchEvaluator: ({ branchRef, outputText }) => {
          if (branchRef === 'branch-a' && outputText === 'a') {
            return { passed: true, qualityScoreBps: 8800 };
          }
          if (branchRef === 'branch-b' && outputText === 'b') {
            return { passed: true, qualityScoreBps: 9400 };
          }
          return 'FAIL';
        },
        speculativeSettlerPrincipalId: specService.result.principalId,
        speculativeTrustedVerifierPrincipalId: specService.result.principalId,
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const agentToken = runnerAgent.result.apiToken!;

        // 1. Register T0 deterministic + T2 + T3 cognitive strategies
        const regT0 = await httpJson<{ strategyId: string; version: number }>(
          baseUrl + '/api/optimize/strategies',
          {
            method: 'POST',
            token: founderToken,
            body: {
              name: 't0-det-invoice',
              domain: 'finance',
              tier: 'T0',
              modelRef: null,
              deterministicProgramRef: 'prog:invoice-reconcile-v1',
              ragConfig: { maxRetrievalRounds: 0, useReranker: false },
              capabilities: {
                allowedResidencies: ['LOCAL_ONLY', 'US'],
                supportedModalities: ['text'],
                supportsStructuredOutput: true,
                supportsTools: false,
                supportsReasoningEffort: false,
                versionPinned: true,
              },
              costProfile: {
                inferenceCostMicroUsd: '100',
                retrievalCostMicroUsd: '0',
                toolCostMicroUsd: '0',
                verificationCostMicroUsd: '50',
                reworkProbUpperBps: 0,
                reworkCostMicroUsd: '0',
                delayLossMicroUsd: '0',
                scarceQuotaOpportunityCostMicroUsd: '0',
                tailLatencyMs: 15,
              },
              verificationTier: 'deterministic',
              reasoningEffort: 'none',
              dataResidency: 'LOCAL_ONLY',
              qualityLowerBoundBps: 9800,
              fitScoreBps: 9500,
              idempotencyKey: 'lg06-p2-t0',
            },
          },
        );
        expect(regT0.status).toBe(201);

        const regT2 = await httpJson<{ strategyId: string; version: number }>(
          baseUrl + '/api/optimize/strategies',
          {
            method: 'POST',
            token: founderToken,
            body: {
              name: 't2-cheap-fast',
              domain: 'finance',
              tier: 'T2',
              modelRef: 'model:small-v1',
              ragConfig: { rrfK: 60, maxRetrievalRounds: 1, useReranker: false },
              capabilities: {
                allowedResidencies: ['US'],
                supportedModalities: ['text'],
                supportsStructuredOutput: true,
                supportsTools: true,
                supportsReasoningEffort: false,
                versionPinned: true,
              },
              costProfile: {
                inferenceCostMicroUsd: '2000',
                retrievalCostMicroUsd: '500',
                toolCostMicroUsd: '200',
                verificationCostMicroUsd: '300',
                reworkProbUpperBps: 2000, // 20% rework * 10000 = 2000 expected rework
                reworkCostMicroUsd: '10000',
                delayLossMicroUsd: '0',
                scarceQuotaOpportunityCostMicroUsd: '0',
                tailLatencyMs: 250,
              },
              verificationTier: 'rubric',
              reasoningEffort: 'low',
              dataResidency: 'US',
              qualityLowerBoundBps: 8600,
              fitScoreBps: 8500,
              idempotencyKey: 'lg06-p2-t2',
            },
          },
        );
        expect(regT2.status).toBe(201);

        const regT3 = await httpJson<{ strategyId: string; version: number }>(
          baseUrl + '/api/optimize/strategies',
          {
            method: 'POST',
            token: founderToken,
            body: {
              name: 't3-reliable-lower-full-cost',
              domain: 'finance',
              tier: 'T3',
              modelRef: 'model:mid-v1',
              ragConfig: { rrfK: 60, maxRetrievalRounds: 2, useReranker: true },
              capabilities: {
                allowedResidencies: ['US'],
                supportedModalities: ['text'],
                supportsStructuredOutput: true,
                supportsTools: true,
                supportsReasoningEffort: true,
                versionPinned: true,
              },
              costProfile: {
                inferenceCostMicroUsd: '3200',
                retrievalCostMicroUsd: '400',
                toolCostMicroUsd: '200',
                verificationCostMicroUsd: '300',
                reworkProbUpperBps: 100, // 1% * 1000 = 10 -> total 4110 (< 5000 for T2!)
                reworkCostMicroUsd: '1000',
                delayLossMicroUsd: '0',
                scarceQuotaOpportunityCostMicroUsd: '0',
                tailLatencyMs: 400,
              },
              verificationTier: 'rubric',
              reasoningEffort: 'medium',
              dataResidency: 'US',
              qualityLowerBoundBps: 9300,
              fitScoreBps: 9100,
              idempotencyKey: 'lg06-p2-t3',
            },
          },
        );
        expect(regT3.status).toBe(201);

        // 2. Promotion without passing A/B/C holdout experiment -> 403 FORBIDDEN + DENY audit
        const unverifiedProm = await httpJson(
          baseUrl + `/api/optimize/strategies/${regT2.json.strategyId}/promote`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              expectedVersion: regT2.json.version,
              nextStatus: 'ACTIVE',
              reason: 'Attempt unverified promotion',
              idempotencyKey: 'lg06-p2-prom-denied',
            },
          },
        );
        expect(unverifiedProm.status).toBe(403);
        expect(unverifiedProm.json).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // 3. Complete A/B/C holdout experiment matching all 3 arms & promote to ACTIVE
        const expId = await seedCompletedHoldoutExperiment(bus, {
          companyId: seeded.companyId,
          humanId: evaluator.result.principalId,
          runnerId: runnerAgent.result.principalId,
          keyPrefix: 'lg06-p2-holdout',
          armCodes: ['t0-det-invoice', 't2-cheap-fast', 't3-reliable-lower-full-cost'],
        });

        for (const s of [
          { id: regT0.json.strategyId, ver: regT0.json.version, key: 't0' },
          { id: regT2.json.strategyId, ver: regT2.json.version, key: 't2' },
          { id: regT3.json.strategyId, ver: regT3.json.version, key: 't3' },
        ]) {
          const prom = await httpJson<{ status: string }>(
            baseUrl + `/api/optimize/strategies/${s.id}/promote`,
            {
              method: 'POST',
              token: founderToken,
              body: {
                expectedVersion: s.ver,
                nextStatus: 'ACTIVE',
                experimentId: expId,
                minHoldoutSamples: 10,
                reason: 'Passed holdout experiment',
                idempotencyKey: `lg06-p2-prom-${s.key}`,
              },
            },
          );
          expect(prom.status).toBe(200);
          expect(prom.json.status).toBe('ACTIVE');
        }

        // 4. Stage-1 impossible floor -> NO_FEASIBLE_PROFILE (no silent quality drop)
        const noFeasible = await httpJson<{ status: string; selected: null; rejections: unknown[] }>(
          baseUrl + '/api/optimize/strategies/select',
          {
            method: 'POST',
            token: agentToken,
            body: {
              domain: 'finance',
              requirements: {
                requiredResidency: 'US',
                requiredModalities: ['text'],
                requiresStructuredOutput: true,
                requiresTools: true,
                requiresReasoningEffort: false,
                deterministicCapable: false,
                qualityFloorBps: 9999,
                deadlineMs: 1000,
                maxBudgetMicroUsd: '100000',
              },
            },
          },
        );
        expect(noFeasible.status).toBe(200);
        expect(noFeasible.json.status).toBe('NO_FEASIBLE_PROFILE');
        expect(noFeasible.json.selected).toBeNull();
        expect(noFeasible.json.rejections.length).toBeGreaterThanOrEqual(3);

        // 5. deterministicCapable=true selects T0 and NEVER overrides with LLM!
        const detSelect = await httpJson<{
          status: string;
          selected: { profileId: string; tier: string; expectedTotalCostMicroUsd: string };
        }>(baseUrl + '/api/optimize/strategies/select', {
          method: 'POST',
          token: agentToken,
          body: {
            domain: 'finance',
            requirements: {
              requiredResidency: 'US',
              requiredModalities: ['text'],
              requiresStructuredOutput: true,
              requiresTools: false,
              requiresReasoningEffort: false,
              deterministicCapable: true,
              qualityFloorBps: 8000,
              deadlineMs: 500,
              maxBudgetMicroUsd: '100000',
            },
          },
        });
        expect(detSelect.status).toBe(200);
        expect(detSelect.json.status).toBe('SELECTED');
        expect(detSelect.json.selected.profileId).toBe(regT0.json.strategyId);
        expect(detSelect.json.selected.tier).toBe('T0');

        // 6. deterministicCapable=false picks Pareto lowest FULL expected cost (T3=4110 < T2=5000)!
        const paretoSelect = await httpJson<{
          status: string;
          selected: { profileId: string; tier: string; expectedTotalCostMicroUsd: string };
        }>(baseUrl + '/api/optimize/strategies/select', {
          method: 'POST',
          token: agentToken,
          body: {
            domain: 'finance',
            requirements: {
              requiredResidency: 'US',
              requiredModalities: ['text'],
              requiresStructuredOutput: true,
              requiresTools: true,
              requiresReasoningEffort: false,
              deterministicCapable: false,
              qualityFloorBps: 8000,
              deadlineMs: 500,
              maxBudgetMicroUsd: '100000',
            },
          },
        });
        expect(paretoSelect.status).toBe(200);
        expect(paretoSelect.json.status).toBe('SELECTED');
        expect(paretoSelect.json.selected.profileId).toBe(regT3.json.strategyId);
        expect(paretoSelect.json.selected.expectedTotalCostMicroUsd).toBe('4110');

        // 7. Sandboxed speculative execution: reject side-effects & over-budget, bill ALL branches & commit single winner via real Docker execute
        const sideEffectReject = await httpJson(baseUrl + '/api/optimize/speculative-runs', {
          method: 'POST',
          token: agentToken,
          body: {
            speculationBatchKey: 'lg06-p2-batch-se',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: '10000',
            branches: [
              { branchRef: 'b-side-effect', costMicroUsd: '1000', verifiedPassed: true, qualityScoreBps: 9500, attemptedExternalSideEffect: true },
              { branchRef: 'b-clean', costMicroUsd: '1000', verifiedPassed: true, qualityScoreBps: 9000, attemptedExternalSideEffect: false },
            ],
            idempotencyKey: 'lg06-p2-spec-se',
          },
        });
        expect(sideEffectReject.status).toBe(403);
        expect(sideEffectReject.json).toMatchObject({ error: { code: 'FORBIDDEN' } });

        const overBudgetReject = await httpJson(baseUrl + '/api/optimize/speculative-runs', {
          method: 'POST',
          token: agentToken,
          body: {
            speculationBatchKey: 'lg06-p2-batch-budget',
            taskId: tId,
            stepId: sId,
            sandboxIsolated: true,
            externalSideEffectsBlocked: true,
            rootBudgetCapMicroUsd: '2500',
            branches: [
              { branchRef: 'b1', costMicroUsd: '1500', verifiedPassed: true, qualityScoreBps: 9000, attemptedExternalSideEffect: false },
              { branchRef: 'b2', costMicroUsd: '1500', verifiedPassed: true, qualityScoreBps: 8500, attemptedExternalSideEffect: false },
            ],
            idempotencyKey: 'lg06-p2-spec-budget',
          },
        });
        expect(overBudgetReject.status).toBe(402);
        expect(overBudgetReject.json).toMatchObject({ error: { code: 'BUDGET_EXCEEDED' } });

        const specWin = await httpJson<{
          winnerBranchRef: string;
          discardedBranchRefs: string[];
          totalBranchesCostMicroUsd: string;
          losersMustNotPublish: boolean;
          winningStepResultId: string | null;
          usageEntryIds: string[];
        }>(baseUrl + '/api/optimize/speculative-runs/execute', {
          method: 'POST',
          token: agentToken,
          body: {
            speculationBatchKey: 'lg06-p2-batch-exec-ok',
            taskId: tId,
            stepId: sId,
            envelopeId: specEnvelope.result.envelopeId,
            rootBudgetCapMicroUsd: '10000',
            producerPrincipalId: runnerAgent.result.principalId,
            branches: [
              {
                branchRef: 'branch-a',
                reservedMicroUsd: '2500',
                scriptSource: "open('/output/out.txt', 'w').write('a')\n",
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 8800,
              },
              {
                branchRef: 'branch-b',
                reservedMicroUsd: '3500',
                scriptSource: "open('/output/out.txt', 'w').write('b')\n",
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 9400,
              },
              {
                branchRef: 'branch-c',
                reservedMicroUsd: '2000',
                scriptSource: 'import sys\nsys.exit(1)\n',
                outputFilePath: 'out.txt',
                timeoutMs: 15_000,
                qualityScoreBps: 4000,
              },
            ],
            idempotencyKey: 'lg06-p2-spec-ok',
          },
        });
        expect(specWin.status).toBe(201);
        expect(specWin.json.winnerBranchRef).toBe('branch-b');
        expect(specWin.json.discardedBranchRefs).toEqual(['branch-a', 'branch-c']);
        expect(specWin.json.totalBranchesCostMicroUsd).toBe('7000');
        expect(specWin.json.losersMustNotPublish).toBe(true);
        expect(specWin.json.winningStepResultId).toBeTruthy();
        expect(specWin.json.usageEntryIds).toHaveLength(3);

        const cliStrats = await runCli(
          ['optimize', 'strategies', 'list', '--domain', 'finance', '--status', 'ACTIVE', '--token', founderToken],
          { pool },
        );
        expect(cliStrats.exitCode, cliStrats.stderr).toBe(0);
        expect((JSON.parse(cliStrats.stdout) as { strategies: unknown[] }).strategies).toHaveLength(3);
      } finally {
        await app.close();
      }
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

  it('Pillar 3 (LIFE-06-04, ENGX-03, GSE-02) — Atomic GPU/VRAM leases, emergencyReserveSlots, LOCAL_ONLY anti-exfil block, PRIVATE_VPC remote fallback, UNKNOWN retention & BigInt largest-remainder amortization', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-06 Pillar 3 Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'lg06-p3-boot',
      });
      const hostSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p3-svc',
        orgId: seeded.rootOrgId,
        kind: 'service',
        name: 'GPU Host Daemon',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
        issueApiToken: true,
      });
      const workerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p3-agent',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'GPU Consumer Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
        issueApiToken: true,
      });

      const app = createOpcServer({
        pool,
        bus,
        computeTerminationVerifier: createDockerComputeTerminationVerifier(),
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const svcToken = hostSvc.result.apiToken!;
        const agentToken = workerAgent.result.apiToken!;

        // 1. Register LOCAL_ONLY GPU pool, PRIVATE_VPC GPU pool, and REMOTE_GATEWAY pool
        const localOnly = await httpJson<{ poolId: string; version: number }>(
          baseUrl + '/api/compute/pools',
          {
            method: 'POST',
            token: founderToken,
            body: {
              poolKey: 'gpu-local-only',
              placement: 'LOCAL_GPU',
              region: 'on-prem-1',
              dataResidencyPolicy: 'LOCAL_ONLY',
              isolationLevel: 'DEDICATED_GPU',
              vramCapacityMb: 24_576,
              slotCapacity: 4,
              emergencyReserveSlots: 1,
              maxTempCelsius: 85,
              maxObservationAgeSec: 120,
              hwAmortizationMicroUsdPerHour: '3600000',
              energyMicroUsdPerHour: '720000',
              idempotencyKey: 'lg06-p3-pool-lo',
            },
          },
        );
        const privateLocal = await httpJson<{ poolId: string; version: number }>(
          baseUrl + '/api/compute/pools',
          {
            method: 'POST',
            token: founderToken,
            body: {
              poolKey: 'gpu-vpc-local',
              placement: 'LOCAL_GPU',
              region: 'vpc-local-1',
              dataResidencyPolicy: 'PRIVATE_VPC',
              isolationLevel: 'VM_SANDBOX',
              vramCapacityMb: 8_192,
              slotCapacity: 1,
              emergencyReserveSlots: 0,
              maxTempCelsius: 85,
              maxObservationAgeSec: 120,
              hwAmortizationMicroUsdPerHour: '1800000',
              energyMicroUsdPerHour: '360000',
              idempotencyKey: 'lg06-p3-pool-vpc',
            },
          },
        );
        const remoteGw = await httpJson<{ poolId: string; version: number }>(
          baseUrl + '/api/compute/pools',
          {
            method: 'POST',
            token: founderToken,
            body: {
              poolKey: 'gw-remote-vpc',
              placement: 'REMOTE_GATEWAY',
              region: 'us-vpc-cloud',
              dataResidencyPolicy: 'PRIVATE_VPC',
              isolationLevel: 'VPC_TLS',
              vramCapacityMb: 65_536,
              slotCapacity: 8,
              emergencyReserveSlots: 1,
              maxTempCelsius: 95,
              maxObservationAgeSec: 120,
              hwAmortizationMicroUsdPerHour: '5400000',
              energyMicroUsdPerHour: '0',
              idempotencyKey: 'lg06-p3-pool-rem',
            },
          },
        );

        // Observe all 3 pools with trusted host telemetry
        for (const [poolId, ver, vram, slots, temp, key] of [
          [localOnly.json.poolId, localOnly.json.version, 24_576, 4, 62, 'lo'],
          [privateLocal.json.poolId, privateLocal.json.version, 8_192, 1, 64, 'vpc'],
          [remoteGw.json.poolId, remoteGw.json.version, 65_536, 8, null, 'rem'],
        ] as const) {
          const obs = await httpJson(baseUrl + `/api/compute/pools/${poolId}/observation`, {
            method: 'POST',
            token: svcToken,
            body: {
              expectedVersion: ver,
              observedVramMb: vram,
              observedSlots: slots,
              observedTempCelsius: temp,
              capacityEvidenceRef: `telemetry://${key}`,
              idempotencyKey: `lg06-p3-obs-${key}`,
            },
          });
          expect(obs.status).toBe(200);
        }

        // Register active service compute node on localOnly
        const nodeRes = await httpJson<{ nodeId: string }>(baseUrl + '/api/compute/nodes', {
          method: 'POST',
          token: svcToken,
          body: {
            poolId: localOnly.json.poolId,
            servicePrincipalId: hostSvc.result.principalId,
            deploymentVersion: 'v1.2.0',
            failureDomain: 'rack-01',
            bootNonce: 'lg06-boot-1',
            activeSessionRef: 'sess-lg06-1',
            idempotencyKey: 'lg06-p3-node',
          },
        });
        expect(nodeRes.status).toBe(201);

        // 2. Acquire 3 slots on localOnly (leaving 1 emergencyReserveSlot)
        const lease1 = await httpJson<{
          lease: {
            leaseId: string;
            vramReservedMb: number;
            slotsReserved: number;
            workloadRef: string | null;
            boundBootNonce: string | null;
          };
          admittedPool: { slotsReserved: number; vramReservedMb: number };
        }>(baseUrl + '/api/compute/leases/acquire', {
          method: 'POST',
          token: agentToken,
          body: {
            poolId: localOnly.json.poolId,
            nodeId: nodeRes.json.nodeId,
            holderPrincipalId: workerAgent.result.principalId,
            requiredVramMb: 12_288,
            requiredSlots: 3,
            isEmergency: false,
            requiredResidency: 'LOCAL_ONLY',
            allowRemoteFallback: false,
            idempotencyKey: 'lg06-p3-lease-1',
          },
        });
        expect(lease1.status).toBe(201);
        expect(lease1.json.admittedPool.slotsReserved).toBe(3);

        // Non-emergency blocked by emergencyReserveSlots -> 429 QUOTA_EXCEEDED
        const nonEmergBlocked = await httpJson(baseUrl + '/api/compute/leases/acquire', {
          method: 'POST',
          token: agentToken,
          body: {
            poolId: localOnly.json.poolId,
            holderPrincipalId: workerAgent.result.principalId,
            requiredVramMb: 2_048,
            requiredSlots: 1,
            isEmergency: false,
            requiredResidency: 'LOCAL_ONLY',
            allowRemoteFallback: false,
            idempotencyKey: 'lg06-p3-non-emerg',
          },
        });
        expect(nonEmergBlocked.status).toBe(429);

        // LOCAL_ONLY NEVER falls back to REMOTE_GATEWAY even when allowRemoteFallback=true -> 403 FORBIDDEN + DENY audit!
        const deniesBeforeExfil = await countDeniedAudits(pool, seeded.companyId, 'compute_lease');
        const exfilAttempt = await httpJson(baseUrl + '/api/compute/leases/acquire', {
          method: 'POST',
          token: agentToken,
          body: {
            poolId: localOnly.json.poolId,
            holderPrincipalId: workerAgent.result.principalId,
            requiredVramMb: 2_048,
            requiredSlots: 1,
            isEmergency: false,
            requiredResidency: 'LOCAL_ONLY',
            allowRemoteFallback: true,
            remoteResidencyAllowed: true,
            fallback: {
              targetPoolId: remoteGw.json.poolId,
              contextRebuilt: true,
              tokenizerRecalculated: true,
              qualityFloorVerified: true,
              remoteResidencyAllowed: true,
            },
            idempotencyKey: 'lg06-p3-exfil-blocked',
          },
        });
        expect(exfilAttempt.status).toBe(403);
        expect(exfilAttempt.json).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(await countDeniedAudits(pool, seeded.companyId, 'compute_lease')).toBe(deniesBeforeExfil + 1);

        // 3. Saturate privateLocal (1 slot), then verify PRIVATE_VPC cleanly falls back to REMOTE_GATEWAY!
        const vpcPrimaryLease = await httpJson(baseUrl + '/api/compute/leases/acquire', {
          method: 'POST',
          token: agentToken,
          body: {
            poolId: privateLocal.json.poolId,
            holderPrincipalId: workerAgent.result.principalId,
            requiredVramMb: 8_192,
            requiredSlots: 1,
            isEmergency: false,
            requiredResidency: 'PRIVATE_VPC',
            allowRemoteFallback: false,
            idempotencyKey: 'lg06-p3-vpc-fill',
          },
        });
        expect(vpcPrimaryLease.status).toBe(201);

        const vpcFallback = await httpJson<{
          lease: { leaseId: string; poolId: string; fallbackUsed: boolean; fallbackTargetRef: string };
          placementDecision: { decision: string };
        }>(baseUrl + '/api/compute/leases/acquire', {
          method: 'POST',
          token: agentToken,
          body: {
            poolId: privateLocal.json.poolId,
            holderPrincipalId: workerAgent.result.principalId,
            requiredVramMb: 8_192,
            requiredSlots: 1,
            isEmergency: false,
            requiredResidency: 'PRIVATE_VPC',
            allowRemoteFallback: true,
            remoteResidencyAllowed: true,
            fallback: {
              targetPoolId: remoteGw.json.poolId,
              contextRebuilt: true,
              tokenizerRecalculated: true,
              qualityFloorVerified: true,
              remoteResidencyAllowed: true,
            },
            idempotencyKey: 'lg06-p3-vpc-fb',
          },
        });
        expect(vpcFallback.status).toBe(201);
        expect(vpcFallback.json.placementDecision.decision).toBe('FALLBACK_REMOTE');
        expect(vpcFallback.json.lease.fallbackUsed).toBe(true);
        expect(vpcFallback.json.lease.poolId).toBe(remoteGw.json.poolId);

        // 4. Disconnect retains UNKNOWN_DISCONNECTED without blind release
        const markUnk = await httpJson<{ state: string; leaseEpoch: string }>(
          baseUrl + `/api/compute/leases/${lease1.json.lease.leaseId}/mark-unknown`,
          {
            method: 'POST',
            token: svcToken,
            body: { reason: 'Worker link disconnected', idempotencyKey: 'lg06-p3-unk' },
          },
        );
        expect(markUnk.status).toBe(200);
        expect(markUnk.json.state).toBe('UNKNOWN_DISCONNECTED');

        // Pool holds STILL retained at 12288 MB & 3 slots!
        const poolsDuringUnknown = await httpJson<{
          pools: Array<{ poolId: string; vramReservedMb: number; slotsReserved: number }>;
        }>(baseUrl + '/api/compute/pools', { method: 'GET', token: founderToken });
        const loSnapshot = poolsDuringUnknown.json.pools.find((p) => p.poolId === localOnly.json.poolId)!;
        expect(loSnapshot.vramReservedMb).toBe(12_288);
        expect(loSnapshot.slotsReserved).toBe(3);

        // 5. Holder agent forbidden from releasing UNKNOWN_DISCONNECTED; node fencing + verified termination evidence required before release
        const agentRelDenied = await httpJson(
          baseUrl + `/api/compute/leases/${lease1.json.lease.leaseId}/release`,
          {
            method: 'POST',
            token: agentToken,
            body: {
              releaseEvidenceRef: randomUUID(),
              idempotencyKey: 'lg06-p3-rel-agent-denied',
            },
          },
        );
        expect(agentRelDenied.status).toBe(403);

        // Recording termination evidence while bound node is still ACTIVE fails closed (409 CONFLICT_CAS)
        const termBeforeFence = await httpJson(
          baseUrl + `/api/compute/leases/${lease1.json.lease.leaseId}/termination-evidence`,
          {
            method: 'POST',
            token: founderToken,
            body: { idempotencyKey: 'lg06-p3-term-unfenced' },
          },
        );
        expect(termBeforeFence.status).toBe(409);

        // Fence node, record verified termination evidence via Docker runtime inspector, then release
        const fenceNodeRes = await httpJson(
          baseUrl + `/api/compute/nodes/${nodeRes.json.nodeId}/heartbeat`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              bootNonce: 'lg06-boot-1',
              activeSessionRef: 'sess-lg06-fenced',
              nextStatus: 'FENCED',
              idempotencyKey: 'lg06-p3-node-fence',
            },
          },
        );
        expect(fenceNodeRes.status).toBe(200);

        const termContainerName = `opc-lg06-p3-term-${randomUUID().slice(0, 8)}`;
        let termEvRes: { readonly status: number; readonly json: { evidenceId: string; verifiedStopped: boolean } };
        try {
          await execFileAsync('docker', [
            'run',
            '--name',
            termContainerName,
            '--network=none',
            '--label',
            `opc.compute_lease_id=${lease1.json.lease.leaseId}`,
            '--label',
            `opc.compute_node_id=${nodeRes.json.nodeId}`,
            '--label',
            `opc.boot_nonce=${lease1.json.lease.boundBootNonce!}`,
            '--label',
            `opc.workload_ref=${lease1.json.lease.workloadRef!}`,
            'python:3.11-alpine',
            'true',
          ]);

          termEvRes = await httpJson<{ evidenceId: string; verifiedStopped: boolean }>(
            baseUrl + `/api/compute/leases/${lease1.json.lease.leaseId}/termination-evidence`,
            {
              method: 'POST',
              token: svcToken,
              body: { idempotencyKey: 'lg06-p3-term-ok' },
            },
          );
          expect(termEvRes.status).toBe(201);
          expect(termEvRes.json.verifiedStopped).toBe(true);
        } finally {
          await execFileAsync('docker', ['rm', '-f', termContainerName]).catch(() => undefined);
        }

        const relRes = await httpJson<{
          lease: { state: string; amortizedCostMicroUsd: string };
          pool: { vramReservedMb: number; slotsReserved: number };
          amortization: {
            hardwareCostMicroUsd: string;
            energyCostMicroUsd: string;
            totalMicroUsd: string;
            suspenseMicroUsd: string;
            allocations: Array<{ consumerId: string; allocatedMicroUsd: string }>;
          };
        }>(baseUrl + `/api/compute/leases/${lease1.json.lease.leaseId}/release`, {
          method: 'POST',
          token: founderToken,
          body: {
            releaseEvidenceRef: termEvRes.json.evidenceId,
            durationMsOverride: 1_000, // 1s out of 3600s -> 1000 hw + 200 energy = 1200 total!
            consumers: [
              { consumerId: 'task-alpha', weight: '1' },
              { consumerId: 'task-beta', weight: '2' },
              { consumerId: 'task-gamma', weight: '4' },
            ],
            idempotencyKey: 'lg06-p3-rel',
          },
        });
        expect(relRes.status).toBe(200);
        expect(relRes.json.lease.state).toBe('RELEASED');
        expect(relRes.json.pool.vramReservedMb).toBe(0);
        expect(relRes.json.pool.slotsReserved).toBe(0);
        expect(relRes.json.amortization.hardwareCostMicroUsd).toBe('1000');
        expect(relRes.json.amortization.energyCostMicroUsd).toBe('200');
        expect(relRes.json.amortization.totalMicroUsd).toBe('1200');
        const allocSum = relRes.json.amortization.allocations.reduce(
          (acc, a) => acc + BigInt(a.allocatedMicroUsd),
          0n,
        );
        expect(allocSum + BigInt(relRes.json.amortization.suspenseMicroUsd)).toBe(1200n);
      } finally {
        await app.close();
      }
    });
  });

  it('Pillar 4 (LIFE-06-03, ADV-09) — HOLDOUT/ToS blocks, TRAINS_ON lineage, budget stop, VerifyStep SoD, human-only Model registration, anti-fake-unlearning quarantine & opc CLI visibility', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-06 Pillar 4 Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'lg06-p4-boot',
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p4-eval',
        orgId: seeded.rootOrgId,
        kind: 'service',
        name: 'Independent Distillation Evaluator',
        permissions: ['capability.publish', 'step.verify', 'org.request.route', 'view.query'],
        issueApiToken: true,
      });
      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p4-owner',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'Distillation Owner Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
        issueApiToken: true,
      });
      const unrelatedSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p4-unrel-svc',
        orgId: seeded.rootOrgId,
        kind: 'service',
        name: 'Automation Service',
        permissions: ['capability.publish', 'view.query'],
        issueApiToken: true,
      });

      const mem = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'lg06-p4-mem',
        scopeRef: 'company:shared',
        factKey: 'lg06.source.fact',
        purpose: 'distillation-source',
        rightsRef: 'rights:lg06-license',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'LG-06 Licensed Corpus',
        contentText: 'Verified domain training examples for vertical model distillation',
        sourceRef: 'doc:lg06-corpus-v1',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'lg06-p4-mem-ver',
        memoryId: mem.result.memory.memoryId,
        version: 1,
        verdict: 'PASS',
        notes: 'ok',
      });
      await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg06-p4-mem-prom',
        memoryId: mem.result.memory.memoryId,
        expectedVersion: 2,
      });

      const app = createOpcServer({
        pool,
        bus,
        computeTerminationVerifier: createDockerComputeTerminationVerifier(),
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const evalToken = evaluatorSvc.result.apiToken!;
        const ownerToken = ownerAgent.result.apiToken!;
        const unrelSvcToken = unrelatedSvc.result.apiToken!;

        const futureExp = new Date(Date.now() + 86_400_000 * 30).toISOString();

        // 1. HOLDOUT split & missing ToS blocked with 403 FORBIDDEN + DENY audit
        const deniesStart = await countDeniedAudits(pool, seeded.companyId, 'training_dataset');
        const holdoutBlocked = await httpJson(baseUrl + '/api/distill/datasets', {
          method: 'POST',
          token: founderToken,
          body: {
            name: 'bad-holdout-ds',
            split: 'HOLDOUT',
            rightsRef: 'rights:ok',
            providerTosAllowsDistillation: true,
            piiCleared: true,
            residencyRegion: 'LOCAL_ONLY',
            sourceRefs: [`memory:${mem.result.memory.memoryId}`],
            expiresAtIso: futureExp,
            idempotencyKey: 'lg06-p4-holdout-ban',
          },
        });
        expect(holdoutBlocked.status).toBe(403);

        const tosBlocked = await httpJson(baseUrl + '/api/distill/datasets', {
          method: 'POST',
          token: founderToken,
          body: {
            name: 'bad-tos-ds',
            split: 'TRAIN',
            rightsRef: 'rights:ok',
            providerTosAllowsDistillation: false,
            piiCleared: true,
            residencyRegion: 'LOCAL_ONLY',
            sourceRefs: [`memory:${mem.result.memory.memoryId}`],
            expiresAtIso: futureExp,
            idempotencyKey: 'lg06-p4-tos-ban',
          },
        });
        expect(tosBlocked.status).toBe(403);
        expect(await countDeniedAudits(pool, seeded.companyId, 'training_dataset')).toBe(deniesStart + 2);

        // 2. Register verified TRAIN dataset + verify TRAINS_ON lineage
        const dsRes = await httpJson<{ datasetId: string; status: string }>(
          baseUrl + '/api/distill/datasets',
          {
            method: 'POST',
            token: founderToken,
            body: {
              name: 'lg06-clean-train',
              split: 'TRAIN',
              rightsRef: 'rights:lg06-license',
              providerTosAllowsDistillation: true,
              piiCleared: true,
              residencyRegion: 'LOCAL_ONLY',
              sourceRefs: [`memory:${mem.result.memory.memoryId}`],
              expiresAtIso: futureExp,
              idempotencyKey: 'lg06-p4-ds-ok',
            },
          },
        );
        expect(dsRes.status).toBe(201);
        expect(dsRes.json.status).toBe('VERIFIED');

        const edgeCheck = await pool.query<{ readonly relation: string; readonly target_ref: string }>(
          `SELECT relation, target_ref FROM opc.asset_lineage_edge WHERE company_id = $1 AND source_ref = $2`,
          [seeded.companyId, `training_dataset:${dsRes.json.datasetId}`],
        );
        expect(edgeCheck.rows).toContainEqual({
          relation: 'TRAINS_ON',
          target_ref: `memory:${mem.result.memory.memoryId}`,
        });

        // 3. Budget-cap stop job -> STOPPED_BUDGET
        const cappedJob = await httpJson<{ jobId: string }>(baseUrl + '/api/distill/jobs', {
          method: 'POST',
          token: ownerToken,
          body: {
            datasetId: dsRes.json.datasetId,
            teacherModelRef: 'teacher:frontier',
            studentBaseRef: 'student:7b',
            baselineComparisonRef: 'skill:det-v1',
            researchBudgetCapMicroUsd: '500000',
            ownerPrincipalId: ownerAgent.result.principalId,
            evaluatorPrincipalId: evaluatorSvc.result.principalId,
            idempotencyKey: 'lg06-p4-job-cap',
          },
        });
        expect(cappedJob.status).toBe(201);

        const stoppedRes = await httpJson<{
          job: { status: string };
          checkpoint: null;
          stoppedReason: string;
        }>(baseUrl + `/api/distill/jobs/${cappedJob.json.jobId}/checkpoints`, {
          method: 'POST',
          token: ownerToken,
          body: {
            artifactDigest: sha256Hex('over-budget-ckpt'),
            actualCostMicroUsd: '600000',
            idempotencyKey: 'lg06-p4-ckpt-over',
          },
        });
        expect(stoppedRes.status).toBe(201);
        expect(stoppedRes.json.job.status).toBe('STOPPED_BUDGET');
        expect(stoppedRes.json.checkpoint).toBeNull();
        expect(stoppedRes.json.stoppedReason).toBe('research_budget_cap_exceeded');

        // 4. Main distillation job -> submit checkpoint -> block owner self-eval -> independent VerifyStep -> block service/agent -> human-only Model registration
        const mainJob = await httpJson<{ jobId: string }>(baseUrl + '/api/distill/jobs', {
          method: 'POST',
          token: ownerToken,
          body: {
            datasetId: dsRes.json.datasetId,
            teacherModelRef: 'teacher:frontier',
            studentBaseRef: 'student:7b',
            baselineComparisonRef: 'skill:det-v1',
            researchBudgetCapMicroUsd: '2000000',
            ownerPrincipalId: ownerAgent.result.principalId,
            evaluatorPrincipalId: evaluatorSvc.result.principalId,
            idempotencyKey: 'lg06-p4-job-main',
          },
        });
        const ckptSub = await httpJson<{ checkpoint: { checkpointId: string } }>(
          baseUrl + `/api/distill/jobs/${mainJob.json.jobId}/checkpoints`,
          {
            method: 'POST',
            token: ownerToken,
            body: {
              artifactDigest: sha256Hex('lg06-good-ckpt'),
              actualCostMicroUsd: '900000',
              idempotencyKey: 'lg06-p4-ckpt-main',
            },
          },
        );
        const ckptId = ckptSub.json.checkpoint.checkpointId;

        const capAnchor = await registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'lg06-p4-eval-anchor',
          slug: 'lg06-eval-anchor',
          kind: 'Model',
          description: 'Holdout anchor',
          contentHash: sha256Hex('lg06-anchor'),
          artifactRef: 'artifact://lg06-anchor',
        });
        const holdoutEval = await recordCapabilityEvaluation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluatorSvc.result.principalId,
          idempotencyKey: 'lg06-p4-holdout-rec',
          capabilityVersionId: capAnchor.result.version.versionId,
          datasetRef: 'holdout:lg06',
          datasetHash: sha256Hex('holdout-lg06'),
          rubricHash: sha256Hex('rubric-lg06'),
          verdict: 'PASS',
          evidenceRef: 'ev://lg06',
          report: { sampleSize: 50, observedPasses: 49, unknownCount: 0 },
          profileMetrics: {
            sampleSize: 50,
            observedPasses: 49,
            unknownCount: 0,
            p95LatencyMs: 90,
            avgCostMicroUsd: microUsd(1_000n),
          },
        });

        // Owner self-evaluation blocked with 403 SEPARATION_OF_DUTIES_VIOLATION
        const selfEval = await httpJson(
          baseUrl + `/api/distill/checkpoints/${ckptId}/evaluate`,
          {
            method: 'POST',
            token: ownerToken,
            body: {
              holdoutEvalId: holdoutEval.result.evaluation.evaluationId,
              holdoutNonInferior: true,
              holdoutSampleSize: 50,
              holdoutUnknownCount: 0,
              minHoldoutSamples: 25,
              netEconomicGainMicroUsd: '1500000',
              idempotencyKey: 'lg06-p4-self-eval',
            },
          },
        );
        expect(selfEval.status).toBe(403);
        expect(selfEval.json).toMatchObject({ error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' } });

        // Independent VerifyStep approves candidate
        const indEval = await httpJson<{ evaluationPassed: boolean; checkpoint: { status: string } }>(
          baseUrl + `/api/distill/checkpoints/${ckptId}/evaluate`,
          {
            method: 'POST',
            token: evalToken,
            body: {
              holdoutEvalId: holdoutEval.result.evaluation.evaluationId,
              holdoutNonInferior: true,
              holdoutSampleSize: 50,
              holdoutUnknownCount: 0,
              minHoldoutSamples: 25,
              netEconomicGainMicroUsd: '1500000',
              notes: 'Non-inferior on frozen holdout with positive net gain',
              idempotencyKey: 'lg06-p4-ind-eval',
            },
          },
        );
        expect(indEval.status).toBe(200);
        expect(indEval.json.evaluationPassed).toBe(true);
        expect(indEval.json.checkpoint.status).toBe('APPROVED_CANDIDATE');

        // Agent & service blocked from human-only Model registration
        for (const [tok, key] of [
          [ownerToken, 'agent'],
          [unrelSvcToken, 'service'],
        ] as const) {
          const blockedReg = await httpJson(
            baseUrl + `/api/distill/checkpoints/${ckptId}/approve-register`,
            {
              method: 'POST',
              token: tok,
              body: {
                capabilitySlug: 'lg06-vertical-model',
                capabilityTitle: 'LG-06 Vertical Model',
                versionLabel: 'v1.0.0',
                artifactRef: 'artifact://lg06-model.safetensors',
                reason: 'Blocked non-human registration',
                idempotencyKey: `lg06-p4-block-${key}`,
              },
            },
          );
          expect(blockedReg.status).toBe(403);
          expect(blockedReg.json).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }

        // Independent human founder registers real kind='Model' capability
        const regModel = await httpJson<{
          capabilityId: string;
          checkpoint: { status: string; registeredCapabilityId: string };
        }>(baseUrl + `/api/distill/checkpoints/${ckptId}/approve-register`, {
          method: 'POST',
          token: founderToken,
          body: {
            capabilitySlug: 'lg06-vertical-model',
            capabilityTitle: 'LG-06 Vertical Model',
            versionLabel: 'v1.0.0',
            artifactRef: 'artifact://lg06-model.safetensors',
            reason: 'Human founder approved vertical Model registration',
            idempotencyKey: 'lg06-p4-approve-human',
          },
        });
        expect(regModel.status).toBe(201);
        expect(regModel.json.checkpoint.status).toBe('REGISTERED_MODEL');

        const liveModelBefore = await resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          capabilityId: capabilityId(regModel.json.capabilityId),
          requireDispatchable: true,
        });
        expect(liveModelBefore.result.capability.kind).toBe('Model');
        expect(liveModelBefore.result.head.quarantined).toBe(false);

        // 5. Anti-fake-unlearning source revocation cascades TAINTED_REVOKED + QUARANTINED + capability_head.quarantined = true
        const revokeRes = await httpJson<{
          lineageClosureComplete: boolean;
          taintedDatasetIds: string[];
          abortedJobIds: string[];
          quarantinedCheckpointIds: string[];
          quarantinedCapabilityIds: string[];
          disclosureNote: string;
        }>(baseUrl + '/api/distill/revoke-source', {
          method: 'POST',
          token: founderToken,
          body: {
            revokedSourceRef: `memory:${mem.result.memory.memoryId}`,
            reason: 'Upstream source takedown (ADV-09 anti-fake-unlearning)',
            idempotencyKey: 'lg06-p4-revoke',
          },
        });
        expect(revokeRes.status).toBe(200);
        expect(revokeRes.json.lineageClosureComplete).toBe(true);
        expect(revokeRes.json.taintedDatasetIds).toContain(dsRes.json.datasetId);
        expect(revokeRes.json.quarantinedCheckpointIds).toContain(ckptId);
        expect(revokeRes.json.quarantinedCapabilityIds).toContain(regModel.json.capabilityId);
        expect(revokeRes.json.disclosureNote).toContain('quarantined');

        const headRow = await pool.query<{ readonly quarantined: boolean; readonly enabled: boolean }>(
          `SELECT quarantined, enabled FROM opc.capability_head WHERE company_id = $1 AND capability_id = $2`,
          [seeded.companyId, regModel.json.capabilityId],
        );
        expect(headRow.rows[0]).toEqual({ quarantined: true, enabled: false });

        // 6. Verify visibility via opc optimize / compute / distill CLI!
        for (const [args, key] of [
          [['optimize', 'policies', 'list'], 'policies'],
          [['compute', 'pools', 'list'], 'pools'],
          [['distill', 'datasets', 'list', '--status', 'TAINTED_REVOKED'], 'datasets'],
          [['distill', 'jobs', 'list'], 'jobs'],
          [['distill', 'checkpoints', 'list', '--status', 'QUARANTINED'], 'checkpoints'],
        ] as const) {
          const httpCli = await runCli([...args, '--server-url', baseUrl, '--token', founderToken], { pool });
          expect(httpCli.exitCode, httpCli.stderr).toBe(0);
          expect(Array.isArray((JSON.parse(httpCli.stdout) as Record<string, unknown>)[key])).toBe(true);

          const dbCli = await runCli([...args, '--token', founderToken], { pool });
          expect(dbCli.exitCode, dbCli.stderr).toBe(0);
          expect(Array.isArray((JSON.parse(dbCli.stdout) as Record<string, unknown>)[key])).toBe(true);
        }
      } finally {
        await app.close();
      }
    });
  });
});
