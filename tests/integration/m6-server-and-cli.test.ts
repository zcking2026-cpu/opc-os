import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  acquireComputeLease,
  assignExperimentSamples,
  completeExperiment,
  createDistillationJob,
  createDockerComputeTerminationVerifier,
  createExperiment,
  executeExperimentAssignment,
  proposeMemory,
  promoteMemory,
  recordCapabilityEvaluation,
  recordExperimentOutcome,
  registerCapabilityVersion,
  registerCognitiveStrategy,
  registerComputeNode,
  registerComputePool,
  registerExperimentVariant,
  registerTrainingDataset,
  registerWeightPolicy,
  submitDistillationCheckpoint,
  updateComputePoolObservation,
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
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { microUsd, type CompanyId, type ExperimentId, type PrincipalId } from '../../packages/shared/src/index.js';

const execFileAsync = promisify(execFile);

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST';
    readonly token?: string;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {
    ...(options.extraHeaders ?? {}),
  };
  if (options.token !== undefined) {
    headers['authorization'] = `Bearer ${options.token}`;
  }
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
    name: `Holdout ${params.keyPrefix}`,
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
    sampleKeys: Array.from({ length: 12 }, (_, idx) => `s-${idx + 1}`),
  });

  const baseAssigns = assigned.result.assignments.filter((a) => a.variantId === baseVar.result.variantId);
  for (let i = 0; i < baseAssigns.length; i += 1) {
    const exec = await executeExperimentAssignment(
      bus,
      {
        armRunner: {
          executeArm: async () => ({
            outputBytes: `${params.keyPrefix}-base-${i}`,
            directInferenceMicroUsd: microUsd(4_000n),
            durationMs: 180,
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
      durationMs: 180,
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
              outputBytes: `${params.keyPrefix}-var-${vIdx}-${i}`,
              directInferenceMicroUsd: microUsd(2_000n),
              durationMs: 90,
            }),
          },
          outputEvaluator: {
            evaluateOutput: ({ outputBytes }) =>
              String(outputBytes) === `${params.keyPrefix}-var-${vIdx}-${i}` ? 'PASS' : 'FAIL',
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
        durationMs: 90,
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

describe('M6 Task 6: Control Plane M6 API, opc CLI & Founder Console v1.2', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-m6-console-dist-'));
    execFileSync(
      process.execPath,
      [CONSOLE_VITE_BIN, 'build', '--outDir', tempConsoleDistDir, '--emptyOutDir'],
      { cwd: CONSOLE_DIR, stdio: 'pipe' },
    );
  });

  afterAll(async () => {
    if (tempConsoleDistDir.length > 0) {
      await rm(tempConsoleDistDir, { recursive: true, force: true });
    }
  });

  it('enforces Bearer auth (401), strict .strict() Zod/query/BigInt validation (400), agent RBAC (403), and cross-tenant isolation (404) across all 30 M6 routes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M6 Auth Tenant A',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm6-auth-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M6 Auth Tenant B',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm6-auth-boot-b',
      });

      const serviceA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm6-auth-svc-a',
        orgId: companyA.rootOrgId,
        kind: 'service',
        name: 'Tenant A Host Service',
        permissions: ['capability.publish', 'org.request.route', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const evaluatorA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm6-auth-eval-a',
        orgId: companyA.rootOrgId,
        kind: 'human',
        name: 'Tenant A Independent Evaluator',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const agentA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm6-auth-agent-a',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Tenant A Over-Granted Agent',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'capability.publish',
          'step.verify',
          'org.request.route',
          'view.query',
        ],
        issueApiToken: true,
      });

      // Seed Tenant B records for cross-tenant 404 isolation verification
      const evaluatorB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-auth-eval-b',
        orgId: companyB.rootOrgId,
        kind: 'human',
        name: 'Tenant B Evaluator',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const serviceB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-auth-svc-b',
        orgId: companyB.rootOrgId,
        kind: 'service',
        name: 'Tenant B Host Service',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      const policyB = await registerWeightPolicy(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-policy',
        scope: 'domain:b',
        mode: 'AUTO',
        bounds: { minWeightBps: 1000, maxWeightBps: 9000, maxStepDeltaBps: 500 },
        fixedWeights: { fast: 5000 },
        explorationCapMicroUsd: microUsd(10_000n),
        cooldownSeconds: 60,
        minSampleSize: 10,
        hysteresisMinGainBps: 100,
        qualityFloorBps: 7000,
        approvalRef: 'app:b',
      });
      const strategyB = await registerCognitiveStrategy(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-strat',
        name: 'b-strat',
        domain: 'coding',
        tier: 'T2',
        modelRef: 'model:b',
        ragConfig: { rrfK: 60 },
        capabilities: {
          allowedResidencies: ['US'],
          supportedModalities: ['text'],
          supportsStructuredOutput: true,
          supportsTools: true,
          supportsReasoningEffort: false,
          versionPinned: true,
        },
        costProfile: {
          inferenceCostMicroUsd: microUsd(5_000n),
          retrievalCostMicroUsd: microUsd(500n),
          toolCostMicroUsd: microUsd(0n),
          verificationCostMicroUsd: microUsd(500n),
          reworkProbUpperBps: 100,
          reworkCostMicroUsd: microUsd(1_000n),
          delayLossMicroUsd: microUsd(0n),
          scarceQuotaOpportunityCostMicroUsd: microUsd(0n),
          tailLatencyMs: 200,
        },
        verificationTier: 'rubric',
        reasoningEffort: 'low',
        dataResidency: 'US',
        qualityLowerBoundBps: 8500,
        fitScoreBps: 8000,
      });
      const poolB = await registerComputePool(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-pool',
        poolKey: 'gpu-b-0',
        placement: 'LOCAL_GPU',
        region: 'local-b',
        dataResidencyPolicy: 'LOCAL_ONLY',
        isolationLevel: 'VM_SANDBOX',
        vramCapacityMb: 16_384,
        slotCapacity: 4,
        emergencyReserveSlots: 1,
        maxTempCelsius: 85,
        maxObservationAgeSec: 60,
        hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
        energyMicroUsdPerHour: microUsd(100_000n),
      });
      // Observe poolB so a lease can be created on B
      const { updateComputePoolObservation } = await import('../../packages/evolution/src/index.js');
      await updateComputePoolObservation(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-pool-obs',
        poolId: poolB.result.poolId,
        expectedVersion: 1,
        observedVramMb: 16_384,
        observedSlots: 4,
        observedTempCelsius: 60,
        capacityEvidenceRef: 'nvidia-smi://b/0',
      });
      const nodeB = await registerComputeNode(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-node',
        poolId: poolB.result.poolId,
        servicePrincipalId: serviceB.result.principalId,
        deploymentVersion: 'v1',
        failureDomain: 'rack-b',
        bootNonce: 'nonce-b-1',
        activeSessionRef: 'sess-b-1',
      });
      const { acquireComputeLease } = await import('../../packages/evolution/src/index.js');
      const leaseB = await acquireComputeLease(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-lease',
        poolId: poolB.result.poolId,
        nodeId: nodeB.result.nodeId,
        holderPrincipalId: companyB.founderPrincipalId,
        requiredVramMb: 4_096,
        requiredSlots: 1,
        isEmergency: false,
        requiredResidency: 'LOCAL_ONLY',
        allowRemoteFallback: false,
      });

      const memB = await proposeMemory(bus, embedder, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-mem-prop',
        scopeRef: 'company:shared',
        factKey: 'b.fact',
        purpose: 'distillation-source',
        rightsRef: 'rights:b',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Tenant B Fact',
        contentText: 'Tenant B private distillation corpus',
        sourceRef: 'doc:b-v1',
      });
      await verifyMemory(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: evaluatorB.result.principalId,
        idempotencyKey: 'm6-b-mem-ver',
        memoryId: memB.result.memory.memoryId,
        version: 1,
        verdict: 'PASS',
        notes: 'ok',
      });
      await promoteMemory(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-mem-prom',
        memoryId: memB.result.memory.memoryId,
        expectedVersion: 2,
      });
      const datasetB = await registerTrainingDataset(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-ds',
        name: 'ds-b',
        split: 'TRAIN',
        rightsRef: 'rights:b',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memB.result.memory.memoryId}`],
        expiresAtIso: new Date(Date.now() + 86_400_000 * 30).toISOString(),
      });
      const { createDistillationJob } = await import('../../packages/evolution/src/index.js');
      const jobB = await createDistillationJob(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-job',
        datasetId: datasetB.result.datasetId,
        teacherModelRef: 'teacher:b',
        studentBaseRef: 'student:b',
        baselineComparisonRef: 'skill:b',
        researchBudgetCapMicroUsd: microUsd(1_000_000n),
        ownerPrincipalId: companyB.founderPrincipalId,
        evaluatorPrincipalId: evaluatorB.result.principalId,
      });
      const ckptB = await submitDistillationCheckpoint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm6-b-ckpt',
        jobId: jobB.result.jobId,
        artifactDigest: sha256Hex('b-ckpt'),
        actualCostMicroUsd: microUsd(200_000n),
      });
      const ckptBId = ckptB.result.checkpoint!.checkpointId;

      const app = createOpcServer({ pool, bus });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const fakeUuid = randomUUID();

        // 1. All 35 M6 endpoints require Bearer auth -> 401 UNAUTHORIZED
        const unauthCases: Array<{
          method: 'GET' | 'POST';
          path: string;
          body?: Record<string, unknown>;
        }> = [
          { method: 'POST', path: '/api/optimize/weight-policies', body: {} },
          { method: 'GET', path: '/api/optimize/weight-policies' },
          { method: 'POST', path: '/api/optimize/feedback-observations', body: {} },
          { method: 'GET', path: '/api/optimize/feedback-observations' },
          { method: 'POST', path: `/api/optimize/weight-policies/${fakeUuid}/calibrate`, body: {} },
          { method: 'POST', path: `/api/optimize/weight-policies/${fakeUuid}/freeze-rollback`, body: {} },
          { method: 'GET', path: '/api/optimize/calibration-snapshots' },
          { method: 'POST', path: '/api/optimize/strategies', body: {} },
          { method: 'GET', path: '/api/optimize/strategies' },
          { method: 'POST', path: `/api/optimize/strategies/${fakeUuid}/promote`, body: {} },
          { method: 'POST', path: '/api/optimize/strategies/select', body: {} },
          { method: 'POST', path: '/api/optimize/speculative-runs', body: {} },
          { method: 'POST', path: '/api/optimize/speculative-runs/execute', body: {} },
          { method: 'GET', path: '/api/optimize/speculative-runs' },
          { method: 'POST', path: '/api/compute/pools', body: {} },
          { method: 'GET', path: '/api/compute/pools' },
          { method: 'POST', path: `/api/compute/pools/${fakeUuid}/observation`, body: {} },
          { method: 'POST', path: '/api/compute/nodes', body: {} },
          { method: 'GET', path: '/api/compute/nodes' },
          { method: 'POST', path: `/api/compute/nodes/${fakeUuid}/heartbeat`, body: {} },
          { method: 'POST', path: '/api/compute/leases/acquire', body: {} },
          { method: 'POST', path: `/api/compute/leases/${fakeUuid}/mark-unknown`, body: {} },
          { method: 'POST', path: `/api/compute/leases/${fakeUuid}/release`, body: {} },
          { method: 'GET', path: '/api/compute/leases' },
          { method: 'POST', path: `/api/compute/leases/${fakeUuid}/termination-evidence`, body: {} },
          { method: 'GET', path: '/api/compute/termination-evidence' },
          { method: 'POST', path: '/api/distill/datasets', body: {} },
          { method: 'GET', path: '/api/distill/datasets' },
          { method: 'POST', path: '/api/distill/jobs', body: {} },
          { method: 'GET', path: '/api/distill/jobs' },
          { method: 'POST', path: `/api/distill/jobs/${fakeUuid}/checkpoints`, body: {} },
          { method: 'POST', path: `/api/distill/checkpoints/${fakeUuid}/evaluate`, body: {} },
          { method: 'POST', path: `/api/distill/checkpoints/${fakeUuid}/approve-register`, body: {} },
          { method: 'GET', path: '/api/distill/checkpoints' },
          { method: 'POST', path: '/api/distill/revoke-source', body: {} },
        ];
        expect(unauthCases).toHaveLength(35);

        for (const c of unauthCases) {
          const res = await httpJson(baseUrl + c.path, {
            method: c.method,
            ...(c.body !== undefined ? { body: c.body } : {}),
          });
          expect(res.status, `${c.method} ${c.path} without auth`).toBe(401);
          expect(res.json).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
        }

        const founderTokenA = companyA.founderToken!;
        const agentTokenA = agentA.result.apiToken!;

        // 2. Malformed UUID params -> 400 VALIDATION_ERROR
        for (const [path, body] of [
          ['/api/optimize/weight-policies/bad-uuid/calibrate', { profileKey: 'fast', domain: 'd', providerAccountId: fakeUuid, providerVersionTag: 'v1', sampleSize: 1, observedPasses: 1, unknownCount: 0, proposedWeightBps: 5000, candidateNetGainBps: 0, versionDriftDetected: false, idempotencyKey: 'k1' }],
          ['/api/optimize/weight-policies/bad-uuid/freeze-rollback', { expectedVersion: 1, operation: 'FREEZE', reason: 'r', idempotencyKey: 'k2' }],
          ['/api/optimize/strategies/bad-uuid/promote', { expectedVersion: 1, nextStatus: 'FROZEN', idempotencyKey: 'k3' }],
          ['/api/compute/pools/bad-uuid/observation', { expectedVersion: 1, observedVramMb: 1000, observedSlots: 1, observedTempCelsius: 50, capacityEvidenceRef: 'ev', idempotencyKey: 'k4' }],
          ['/api/compute/nodes/bad-uuid/heartbeat', { bootNonce: 'b', activeSessionRef: 's', idempotencyKey: 'k5' }],
          ['/api/compute/leases/bad-uuid/mark-unknown', { reason: 'r', idempotencyKey: 'k6' }],
          ['/api/compute/leases/bad-uuid/release', { releaseEvidenceRef: 'ev', idempotencyKey: 'k7' }],
          ['/api/compute/leases/bad-uuid/termination-evidence', { idempotencyKey: 'k7b' }],
          ['/api/distill/jobs/bad-uuid/checkpoints', { artifactDigest: sha256Hex('a'), actualCostMicroUsd: '100', idempotencyKey: 'k8' }],
          ['/api/distill/checkpoints/bad-uuid/evaluate', { holdoutEvalId: fakeUuid, holdoutNonInferior: true, holdoutSampleSize: 10, holdoutUnknownCount: 0, minHoldoutSamples: 5, netEconomicGainMicroUsd: '100', idempotencyKey: 'k9' }],
          ['/api/distill/checkpoints/bad-uuid/approve-register', { capabilitySlug: 'm1', capabilityTitle: 'M1', versionLabel: 'v1', artifactRef: 'art://1', reason: 'ok', idempotencyKey: 'k10' }],
        ] as const) {
          const res = await httpJson(baseUrl + path, { method: 'POST', token: founderTokenA, body });
          expect(res.status, `Malformed UUID ${path}`).toBe(400);
          expect(res.json).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // 3. Strict .strict() extra body keys, strict query schemas & limit=500 cap -> 400
        const extraBodyRes = await httpJson(baseUrl + '/api/optimize/weight-policies', {
          method: 'POST',
          token: founderTokenA,
          body: {
            scope: 'domain:strict',
            mode: 'AUTO',
            bounds: { minWeightBps: 1000, maxWeightBps: 9000, maxStepDeltaBps: 500 },
            fixedWeights: { fast: 5000 },
            explorationCapMicroUsd: '1000',
            cooldownSeconds: 60,
            minSampleSize: 10,
            hysteresisMinGainBps: 100,
            qualityFloorBps: 7000,
            approvalRef: 'app:strict',
            sneakyExtra: true,
            idempotencyKey: 'strict-extra-1',
          },
        });
        expect(extraBodyRes.status).toBe(400);
        expect(extraBodyRes.json).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        for (const badQueryPath of [
          '/api/optimize/weight-policies?unknownParam=1',
          '/api/optimize/weight-policies?limit=0',
          '/api/optimize/weight-policies?limit=501',
          '/api/optimize/weight-policies?frozen=maybe',
          '/api/optimize/feedback-observations?policyId=bad-uuid',
          '/api/optimize/calibration-snapshots?policyId=bad-uuid',
          '/api/optimize/strategies?limit=1e2',
          '/api/optimize/speculative-runs?taskId=bad',
          '/api/compute/pools?limit=501',
          '/api/compute/nodes?poolId=bad',
          '/api/compute/leases?holderPrincipalId=bad',
          '/api/compute/termination-evidence?leaseId=bad-uuid',
          '/api/distill/datasets?limit=0',
          '/api/distill/jobs?datasetId=bad',
          '/api/distill/checkpoints?jobId=bad',
        ]) {
          const res = await httpJson(baseUrl + badQueryPath, { method: 'GET', token: founderTokenA });
          expect(res.status, `Bad GET query ${badQueryPath}`).toBe(400);
          expect(res.json).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // 4. Micro-USD unsigned vs signed int64 bounds validation -> 400
        for (const badUnsigned of [-1, 12.5, '12.5', '+100', '1e4', '9223372036854775808', 'abc']) {
          const res = await httpJson(baseUrl + '/api/compute/pools', {
            method: 'POST',
            token: founderTokenA,
            body: {
              poolKey: 'bad-pool-cost',
              placement: 'LOCAL_GPU',
              region: 'us',
              dataResidencyPolicy: 'US',
              isolationLevel: 'VM',
              vramCapacityMb: 8192,
              slotCapacity: 2,
              emergencyReserveSlots: 0,
              maxTempCelsius: 85,
              maxObservationAgeSec: 60,
              hwAmortizationMicroUsdPerHour: badUnsigned,
              energyMicroUsdPerHour: '100',
              idempotencyKey: `bad-unsigned-${String(badUnsigned)}`,
            },
          });
          expect(res.status, `badUnsigned=${String(badUnsigned)}`).toBe(400);
          expect(res.json).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        for (const badSigned of [12.5, '12.5', '+100', '9223372036854775808', '-9223372036854775809', 'nan']) {
          const res = await httpJson(baseUrl + `/api/distill/checkpoints/${fakeUuid}/evaluate`, {
            method: 'POST',
            token: founderTokenA,
            body: {
              holdoutEvalId: fakeUuid,
              holdoutNonInferior: true,
              holdoutSampleSize: 10,
              holdoutUnknownCount: 0,
              minHoldoutSamples: 5,
              netEconomicGainMicroUsd: badSigned,
              idempotencyKey: `bad-signed-${String(badSigned)}`,
            },
          });
          expect(res.status, `badSigned=${String(badSigned)}`).toBe(400);
          expect(res.json).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // Missing idempotencyKey on mutating POST -> 400
        const missingIdem = await httpJson(baseUrl + '/api/distill/revoke-source', {
          method: 'POST',
          token: founderTokenA,
          body: { revokedSourceRef: 'doc:x', reason: 'missing idem' },
        });
        expect(missingIdem.status).toBe(400);
        expect(missingIdem.json).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // 5. Agent RBAC 403 FORBIDDEN on PublishCapability / VerifyStep / node reg / human-only routes
        const poolA = await registerComputePool(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm6-a-pool',
          poolKey: 'gpu-a-0',
          placement: 'LOCAL_GPU',
          region: 'local-a',
          dataResidencyPolicy: 'LOCAL_ONLY',
          isolationLevel: 'VM_SANDBOX',
          vramCapacityMb: 16_384,
          slotCapacity: 4,
          emergencyReserveSlots: 1,
          maxTempCelsius: 85,
          maxObservationAgeSec: 60,
          hwAmortizationMicroUsdPerHour: microUsd(1_000_000n),
          energyMicroUsdPerHour: microUsd(100_000n),
        });
        const policyA = await registerWeightPolicy(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm6-a-policy',
          scope: 'domain:a',
          mode: 'AUTO',
          bounds: { minWeightBps: 1000, maxWeightBps: 9000, maxStepDeltaBps: 500 },
          fixedWeights: { fast: 5000 },
          explorationCapMicroUsd: microUsd(10_000n),
          cooldownSeconds: 60,
          minSampleSize: 10,
          hysteresisMinGainBps: 100,
          qualityFloorBps: 7000,
          approvalRef: 'app:a',
        });

        const agentForbiddenCases: Array<{ path: string; body: Record<string, unknown> }> = [
          {
            path: '/api/optimize/weight-policies',
            body: {
              scope: 'domain:ag',
              mode: 'AUTO',
              bounds: { minWeightBps: 1000, maxWeightBps: 9000, maxStepDeltaBps: 500 },
              fixedWeights: { fast: 5000 },
              explorationCapMicroUsd: '1000',
              cooldownSeconds: 60,
              minSampleSize: 10,
              hysteresisMinGainBps: 100,
              qualityFloorBps: 7000,
              approvalRef: 'app:ag',
              idempotencyKey: 'ag-wp',
            },
          },
          {
            path: `/api/optimize/weight-policies/${policyA.result.policyId}/calibrate`,
            body: {
              profileKey: 'fast',
              domain: 'coding',
              providerAccountId: fakeUuid,
              providerVersionTag: 'v1',
              sampleSize: 20,
              observedPasses: 19,
              unknownCount: 0,
              proposedWeightBps: 5500,
              candidateNetGainBps: 200,
              versionDriftDetected: false,
              idempotencyKey: 'ag-cal',
            },
          },
          {
            path: '/api/optimize/feedback-observations',
            body: {
              policyId: policyA.result.policyId,
              profileKey: 'fast',
              domain: 'coding',
              providerAccountId: fakeUuid,
              stepResultId: fakeUuid,
              idempotencyKey: 'ag-obs-fb',
            },
          },
          {
            path: `/api/compute/leases/${fakeUuid}/termination-evidence`,
            body: { idempotencyKey: 'ag-term-ev' },
          },
          {
            path: `/api/optimize/weight-policies/${policyA.result.policyId}/freeze-rollback`,
            body: { expectedVersion: 1, operation: 'FREEZE', reason: 'ag', idempotencyKey: 'ag-fr' },
          },
          {
            path: '/api/optimize/strategies',
            body: {
              name: 'ag-strat',
              domain: 'coding',
              tier: 'T2',
              modelRef: 'm',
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
                inferenceCostMicroUsd: '1000',
                retrievalCostMicroUsd: '0',
                toolCostMicroUsd: '0',
                verificationCostMicroUsd: '0',
                reworkProbUpperBps: 0,
                reworkCostMicroUsd: '0',
                delayLossMicroUsd: '0',
                scarceQuotaOpportunityCostMicroUsd: '0',
                tailLatencyMs: 100,
              },
              verificationTier: 'rubric',
              reasoningEffort: 'low',
              dataResidency: 'US',
              qualityLowerBoundBps: 8500,
              fitScoreBps: 8000,
              idempotencyKey: 'ag-strat',
            },
          },
          {
            path: `/api/optimize/strategies/${fakeUuid}/promote`,
            body: { expectedVersion: 1, nextStatus: 'FROZEN', idempotencyKey: 'ag-prom' },
          },
          {
            path: '/api/compute/pools',
            body: {
              poolKey: 'ag-pool',
              placement: 'LOCAL_GPU',
              region: 'us',
              dataResidencyPolicy: 'LOCAL_ONLY',
              isolationLevel: 'VM',
              vramCapacityMb: 8192,
              slotCapacity: 2,
              emergencyReserveSlots: 0,
              maxTempCelsius: 85,
              maxObservationAgeSec: 60,
              hwAmortizationMicroUsdPerHour: '100',
              energyMicroUsdPerHour: '10',
              idempotencyKey: 'ag-pool',
            },
          },
          {
            path: `/api/compute/pools/${poolA.result.poolId}/observation`,
            body: {
              expectedVersion: 1,
              observedVramMb: 8192,
              observedSlots: 2,
              observedTempCelsius: 50,
              capacityEvidenceRef: 'ev',
              idempotencyKey: 'ag-obs',
            },
          },
          {
            path: '/api/compute/nodes',
            body: {
              poolId: poolA.result.poolId,
              servicePrincipalId: serviceA.result.principalId,
              deploymentVersion: 'v1',
              failureDomain: 'rack-1',
              bootNonce: 'ag-nonce',
              activeSessionRef: 'ag-sess',
              idempotencyKey: 'ag-node',
            },
          },
          {
            path: '/api/distill/datasets',
            body: {
              name: 'ag-ds',
              split: 'TRAIN',
              rightsRef: 'rights:ag',
              providerTosAllowsDistillation: true,
              piiCleared: true,
              residencyRegion: 'LOCAL_ONLY',
              sourceRefs: ['doc:ag'],
              expiresAtIso: new Date(Date.now() + 86_400_000).toISOString(),
              idempotencyKey: 'ag-ds',
            },
          },
          {
            path: '/api/distill/revoke-source',
            body: { revokedSourceRef: 'doc:ag', reason: 'ag', idempotencyKey: 'ag-rev' },
          },
        ];

        for (const c of agentForbiddenCases) {
          const res = await httpJson(baseUrl + c.path, { method: 'POST', token: agentTokenA, body: c.body });
          expect(res.status, `Agent POST ${c.path}`).toBe(403);
          expect(res.json).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }

        // 6. Cross-tenant isolation with forged headers -> 404 NOT_FOUND_OR_FORBIDDEN
        const forgedHeaders = {
          'x-company-id': companyB.companyId,
          'x-principal-id': companyB.founderPrincipalId,
        };
        for (const [method, path, body] of [
          [
            'POST',
            `/api/optimize/weight-policies/${policyB.result.policyId}/calibrate`,
            {
              profileKey: 'fast',
              domain: 'coding',
              providerAccountId: fakeUuid,
              providerVersionTag: 'v1',
              sampleSize: 20,
              observedPasses: 20,
              unknownCount: 0,
              proposedWeightBps: 5500,
              candidateNetGainBps: 200,
              versionDriftDetected: false,
              idempotencyKey: 'x-cal',
            },
          ],
          [
            'POST',
            '/api/optimize/feedback-observations',
            {
              policyId: policyB.result.policyId,
              profileKey: 'fast',
              domain: 'coding',
              providerAccountId: fakeUuid,
              stepResultId: fakeUuid,
              idempotencyKey: 'x-fb-obs',
            },
          ],
          [
            'POST',
            `/api/compute/leases/${leaseB.result.lease.leaseId}/termination-evidence`,
            { idempotencyKey: 'x-term-ev' },
          ],
          [
            'POST',
            `/api/optimize/weight-policies/${policyB.result.policyId}/freeze-rollback`,
            { expectedVersion: 1, operation: 'FREEZE', reason: 'x', idempotencyKey: 'x-fr' },
          ],
          ['GET', `/api/optimize/calibration-snapshots?policyId=${policyB.result.policyId}`, undefined],
          [
            'POST',
            `/api/optimize/strategies/${strategyB.result.strategyId}/promote`,
            { expectedVersion: 1, nextStatus: 'FROZEN', idempotencyKey: 'x-prom' },
          ],
          [
            'POST',
            `/api/compute/pools/${poolB.result.poolId}/observation`,
            {
              expectedVersion: 2,
              observedVramMb: 8192,
              observedSlots: 2,
              observedTempCelsius: 55,
              capacityEvidenceRef: 'x',
              idempotencyKey: 'x-obs',
            },
          ],
          ['GET', `/api/compute/nodes?poolId=${poolB.result.poolId}`, undefined],
          [
            'POST',
            `/api/compute/nodes/${nodeB.result.nodeId}/heartbeat`,
            { bootNonce: 'nonce-b-1', activeSessionRef: 's', idempotencyKey: 'x-hb' },
          ],
          [
            'POST',
            `/api/compute/leases/${leaseB.result.lease.leaseId}/mark-unknown`,
            { reason: 'x', idempotencyKey: 'x-unk' },
          ],
          [
            'POST',
            `/api/compute/leases/${leaseB.result.lease.leaseId}/release`,
            { releaseEvidenceRef: 'x', idempotencyKey: 'x-rel' },
          ],
          ['GET', `/api/compute/leases?poolId=${poolB.result.poolId}`, undefined],
          ['GET', `/api/distill/jobs?datasetId=${datasetB.result.datasetId}`, undefined],
          ['GET', `/api/distill/checkpoints?jobId=${jobB.result.jobId}`, undefined],
          [
            'POST',
            `/api/distill/jobs/${jobB.result.jobId}/checkpoints`,
            { artifactDigest: sha256Hex('x'), actualCostMicroUsd: '100', idempotencyKey: 'x-sub' },
          ],
          [
            'POST',
            `/api/distill/checkpoints/${ckptBId}/approve-register`,
            {
              capabilitySlug: 'x-model',
              capabilityTitle: 'X',
              versionLabel: 'v1',
              artifactRef: 'art://x',
              reason: 'x',
              idempotencyKey: 'x-app',
            },
          ],
        ] as const) {
          const res = await httpJson(baseUrl + path, {
            method,
            token: founderTokenA,
            extraHeaders: forgedHeaders,
            ...(body !== undefined ? { body } : {}),
          });
          expect(res.status, `Cross-tenant ${method} ${path}`).toBe(404);
          expect(res.json).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
        }
      } finally {
        await app.close();
      }
    });
  });

  it('exercises M6 HTTP routes (BigInt > 2^53 & idempotent replay), opc optimize/compute/distill CLI in HTTP + Direct-DB modes, and Console v1.2 build', async () => {
    const tempArtDir = await mkdtemp(join(tmpdir(), 'opc-m6-srv-art-'));
    const containerPrefix = `opc-m6-srv-${randomUUID().slice(0, 8)}-`;
    try {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();
      const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
      const artifactStore = new LocalArtifactStore(tempArtDir);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'M6 Control Plane Corp',
        capMicroUsd: microUsd(100_000_000_000_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 60_000 },
        idempotencyKey: 'm6-cp-boot',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-eval',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'M6 Independent Evaluator',
        permissions: ['capability.publish', 'step.verify', 'org.request.route', 'usage.settle', 'view.query'],
        issueApiToken: true,
      });
      const hostSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-svc',
        orgId: seeded.rootOrgId,
        kind: 'service',
        name: 'M6 Host Compute Daemon',
        permissions: ['capability.publish', 'org.request.route', 'step.verify', 'usage.settle', 'view.query'],
        issueApiToken: true,
      });
      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-owner-agent',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'M6 Worker Agent',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'org.request.route',
          'task.create',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
        issueApiToken: true,
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-task',
        title: 'M6 Speculative Task',
        steps: [{ stepKey: 's1', title: 'Step 1' }],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-task-ready',
        taskId: createdTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: createdTask.result.version,
      });
      const tId = createdTask.result.taskId;
      const sId = createdTask.result.steps[0]!.stepId;

      const specEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-spec-env',
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: ownerAgent.result.principalId,
        label: 'M6 Server Speculative Envelope',
        capMicroUsd: microUsd(20_000_000_000_000_000n),
      });

      const providerAcct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm6-cp-prov-1',
        providerName: 'openai-cp',
        accountFingerprint: `fp-m6-cp-${randomUUID()}`,
        credentialRef: 'secret://m6-cp/openai',
        providerVersionTag: 'model-v1',
      });

      const app = createOpcServer({
        pool,
        bus,
        consoleDistDir: tempConsoleDistDir,
        sandboxRunner,
        artifactStore,
        computeTerminationVerifier: createDockerComputeTerminationVerifier(),
        speculativeCostMeter: ({ branchRef }) =>
          branchRef === 'b1' ? microUsd(9007199254740990n) : microUsd(5n),
        speculativeBranchEvaluator: ({ outputText }) =>
          outputText === 'ok-b1' ? { passed: true, qualityScoreBps: 9000 } : 'FAIL',
        speculativeSettlerPrincipalId: hostSvc.result.principalId,
        speculativeTrustedVerifierPrincipalId: hostSvc.result.principalId,
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const evaluatorToken = evaluator.result.apiToken!;
        const svcToken = hostSvc.result.apiToken!;

        // --- A. Routing Weight Policies, Calibration, Strategies & Speculative Runs ---
        const wpCreate = await httpJson<{ policyId: string; explorationCapMicroUsd: string; version: number }>(
          baseUrl + '/api/optimize/weight-policies',
          {
            method: 'POST',
            token: founderToken,
            body: {
              scope: 'domain:coding',
              mode: 'AUTO',
              bounds: { minWeightBps: 1000, maxWeightBps: 8000, maxStepDeltaBps: 500 },
              fixedWeights: { fast: 4000, deep: 6000 },
              baselineCostMicroUsd: '10000',
              explorationCapMicroUsd: '9007199254740993',
              cooldownSeconds: 0,
              minSampleSize: 20,
              hysteresisMinGainBps: 100,
              qualityFloorBps: 7000,
              approvalRef: 'app:m6-wp-1',
              idempotencyKey: 'http-wp-1',
            },
          },
        );
        expect(wpCreate.status).toBe(201);
        expect(wpCreate.json.explorationCapMicroUsd).toBe('9007199254740993');

        // Idempotent replay -> 200 replayed: true & BigInt string intact
        const wpReplay = await httpJson<{ policyId: string; explorationCapMicroUsd: string; replayed: boolean }>(
          baseUrl + '/api/optimize/weight-policies',
          {
            method: 'POST',
            token: founderToken,
            body: {
              scope: 'domain:coding',
              mode: 'AUTO',
              bounds: { minWeightBps: 1000, maxWeightBps: 8000, maxStepDeltaBps: 500 },
              fixedWeights: { fast: 4000, deep: 6000 },
              baselineCostMicroUsd: '10000',
              explorationCapMicroUsd: '9007199254740993',
              cooldownSeconds: 0,
              minSampleSize: 20,
              hysteresisMinGainBps: 100,
              qualityFloorBps: 7000,
              approvalRef: 'app:m6-wp-1',
              idempotencyKey: 'http-wp-1',
            },
          },
        );
        expect(wpReplay.status).toBe(200);
        expect(wpReplay.json.replayed).toBe(true);
        expect(wpReplay.json.explorationCapMicroUsd).toBe('9007199254740993');

        // Seed 25 verified step_result observations via settled usage_entry + POST /api/optimize/feedback-observations
        const obsEnvelope = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm6-cp-obs-env',
          accountId: seeded.budgetAccountId,
          ownerPrincipalId: seeded.founderPrincipalId,
          label: 'M6 CP Observation Budget',
          capMicroUsd: microUsd(1_000_000n),
        });
        const obsTask = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm6-cp-obs-task',
          title: 'HTTP Calibration Observations',
          steps: Array.from({ length: 25 }, (_, i) => ({ stepKey: `obs-${i}`, title: `Obs ${i}` })),
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm6-cp-obs-ready',
          taskId: obsTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: obsTask.result.version,
        });
        for (let i = 0; i < 25; i += 1) {
          const step = obsTask.result.steps[i]!;
          const claimed = await claimStep(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: ownerAgent.result.principalId,
            stepId: step.stepId,
            idempotencyKey: `m6-cp-obs-claim-${i}`,
          });
          const submitted = await submitStepOutcome(bus, {
            kind: 'submit_result',
            companyId: seeded.companyId,
            actorPrincipalId: ownerAgent.result.principalId,
            taskId: obsTask.result.taskId,
            stepId: step.stepId,
            runId: claimed.result.runId,
            leaseId: claimed.result.leaseId,
            fencingEpoch: claimed.result.fencingEpoch,
            idempotencyKey: `m6-cp-obs-sub-${i}`,
            output: { i },
          });
          if (submitted.result.kind !== 'submit_result') {
            throw new Error('Expected submit_result');
          }
          await verifyStep(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: evaluator.result.principalId,
            stepId: step.stepId,
            verdict: i === 24 ? 'FAIL' : 'PASS',
            evidenceRef: `ev://cp-obs/${i}`,
            idempotencyKey: `m6-cp-obs-ver-${i}`,
          });
          await settleUsage(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: hostSvc.result.principalId,
            idempotencyKey: `m6-cp-obs-usage-${i}`,
            envelopeId: obsEnvelope.result.envelopeId,
            providerAccount: providerAcct.result.providerAccountId,
            billLine: `cp-obs-bill-${i}`,
            amountMicroUsd: microUsd(9_750n),
            taskId: obsTask.result.taskId,
            stepId: step.stepId,
            runId: claimed.result.runId,
            principalId: ownerAgent.result.principalId,
            metadata: {
              runId: claimed.result.runId,
              profileKey: 'fast',
              domain: 'coding',
            },
          });
          const fbPost = await httpJson<{ observationId: string }>(
            baseUrl + '/api/optimize/feedback-observations',
            {
              method: 'POST',
              token: founderToken,
              body: {
                policyId: wpCreate.json.policyId,
                profileKey: 'fast',
                domain: 'coding',
                providerAccountId: providerAcct.result.providerAccountId,
                stepResultId: submitted.result.stepResultId,
                idempotencyKey: `http-fb-obs-${i}`,
              },
            },
          );
          expect(fbPost.status).toBe(201);
        }

        const fbList = await httpJson<{ observations: unknown[] }>(
          baseUrl + `/api/optimize/feedback-observations?policyId=${wpCreate.json.policyId}`,
          { method: 'GET', token: founderToken },
        );
        expect(fbList.status).toBe(200);
        expect(fbList.json.observations).toHaveLength(25);

        const calRes = await httpJson<{
          policy: { version: number; activeWeights: Record<string, number> };
          decision: { action: string };
        }>(baseUrl + `/api/optimize/weight-policies/${wpCreate.json.policyId}/calibrate`, {
          method: 'POST',
          token: founderToken,
          body: {
            profileKey: 'fast',
            domain: 'coding',
            providerAccountId: providerAcct.result.providerAccountId,
            providerVersionTag: 'model-v1',
            sampleSize: 25,
            observedPasses: 24,
            unknownCount: 0,
            proposedWeightBps: 5000,
            candidateNetGainBps: 236,
            versionDriftDetected: false,
            idempotencyKey: 'http-cal-1',
          },
        });
        expect(calRes.status).toBe(201);
        expect(calRes.json.decision.action).toBe('ADJUST');
        expect(calRes.json.policy.activeWeights['fast']).toBe(4500);

        // CLI freeze-rollback in HTTP mode
        const cliFreezeHttp = await runCli(
          [
            'optimize',
            'policies',
            'freeze-rollback',
            wpCreate.json.policyId,
            '--expected-version',
            String(calRes.json.policy.version),
            '--operation',
            'ROLLBACK_TO_BASELINE',
            '--reason',
            'HTTP CLI rollback test',
            '--idempotency-key',
            'cli-wp-rb-http',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliFreezeHttp.exitCode, cliFreezeHttp.stderr).toBe(0);
        expect(JSON.parse(cliFreezeHttp.stdout)).toMatchObject({
          frozen: true,
          activeWeights: { fast: 4000, deep: 6000 },
        });

        // CLI UNFREEZE in Direct-DB mode
        const cliUnfreezeDb = await runCli(
          [
            'optimize',
            'policies',
            'freeze-rollback',
            wpCreate.json.policyId,
            '--expected-version',
            String(calRes.json.policy.version + 1),
            '--operation',
            'UNFREEZE',
            '--reason',
            'Direct-DB CLI unfreeze test',
            '--idempotency-key',
            'cli-wp-unfreeze-db',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliUnfreezeDb.exitCode, cliUnfreezeDb.stderr).toBe(0);
        expect(JSON.parse(cliUnfreezeDb.stdout)).toMatchObject({ frozen: false });

        // Cognitive strategy register + holdout promote + read-only select + speculative run
        const stratRes = await httpJson<{ strategyId: string; version: number }>(
          baseUrl + '/api/optimize/strategies',
          {
            method: 'POST',
            token: founderToken,
            body: {
              name: 'cp-t2-fast',
              domain: 'coding',
              tier: 'T2',
              modelRef: 'model:fast-v1',
              ragConfig: { rrfK: 60, maxRetrievalRounds: 2, useReranker: false },
              capabilities: {
                allowedResidencies: ['US'],
                supportedModalities: ['text'],
                supportsStructuredOutput: true,
                supportsTools: true,
                supportsReasoningEffort: false,
                versionPinned: true,
              },
              costProfile: {
                inferenceCostMicroUsd: '9007199254740993',
                retrievalCostMicroUsd: '0',
                toolCostMicroUsd: '0',
                verificationCostMicroUsd: '0',
                reworkProbUpperBps: 0,
                reworkCostMicroUsd: '0',
                delayLossMicroUsd: '0',
                scarceQuotaOpportunityCostMicroUsd: '0',
                tailLatencyMs: 250,
              },
              verificationTier: 'rubric',
              reasoningEffort: 'low',
              dataResidency: 'US',
              qualityLowerBoundBps: 8800,
              fitScoreBps: 9000,
              idempotencyKey: 'http-strat-1',
            },
          },
        );
        expect(stratRes.status).toBe(201);

        const expId = await seedCompletedHoldoutExperiment(bus, {
          companyId: seeded.companyId,
          humanId: evaluator.result.principalId,
          runnerId: hostSvc.result.principalId,
          keyPrefix: 'cp-strat-holdout',
          armCodes: ['cp-t2-fast'],
        });

        const promRes = await httpJson<{ status: string }>(
          baseUrl + `/api/optimize/strategies/${stratRes.json.strategyId}/promote`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              expectedVersion: stratRes.json.version,
              nextStatus: 'ACTIVE',
              experimentId: expId,
              minHoldoutSamples: 10,
              reason: 'Passed holdout',
              idempotencyKey: 'http-strat-prom',
            },
          },
        );
        expect(promRes.status).toBe(200);
        expect(promRes.json.status).toBe('ACTIVE');

        // Read-only select (NO idempotencyKey required!)
        const selRes = await httpJson<{ status: string; selected: { expectedTotalCostMicroUsd: string } }>(
          baseUrl + '/api/optimize/strategies/select',
          {
            method: 'POST',
            token: founderToken,
            body: {
              domain: 'coding',
              requirements: {
                requiredResidency: 'US',
                requiredModalities: ['text'],
                requiresStructuredOutput: true,
                requiresTools: true,
                requiresReasoningEffort: false,
                deterministicCapable: false,
                qualityFloorBps: 8000,
                deadlineMs: 500,
                maxBudgetMicroUsd: '9007199254740999',
              },
            },
          },
        );
        expect(selRes.status).toBe(200);
        expect(selRes.json.status).toBe('SELECTED');
        expect(selRes.json.selected.expectedTotalCostMicroUsd).toBe('9007199254740993');

        const specRes = await httpJson<{ speculativeRunId: string; totalBranchesCostMicroUsd: string }>(
          baseUrl + '/api/optimize/speculative-runs/execute',
          {
            method: 'POST',
            token: ownerAgent.result.apiToken!,
            body: {
              speculationBatchKey: 'http-spec-batch-1',
              taskId: tId,
              stepId: sId,
              envelopeId: specEnvelope.result.envelopeId,
              rootBudgetCapMicroUsd: '9007199254740999',
              producerPrincipalId: ownerAgent.result.principalId,
              branches: [
                {
                  branchRef: 'b1',
                  reservedMicroUsd: '9007199254740990',
                  scriptSource: "open('/output/out.txt', 'w').write('ok-b1')\n",
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                  qualityScoreBps: 9000,
                },
                {
                  branchRef: 'b2',
                  reservedMicroUsd: '5',
                  scriptSource: 'import sys\nsys.exit(1)\n',
                  outputFilePath: 'out.txt',
                  timeoutMs: 15_000,
                  qualityScoreBps: 5000,
                },
              ],
              idempotencyKey: 'http-spec-1',
            },
          },
        );
        expect(specRes.status).toBe(201);
        expect(specRes.json.totalBranchesCostMicroUsd).toBe('9007199254740995');

        // --- B. Compute Pools, Nodes & Leases ---
        const poolRes = await httpJson<{ poolId: string; hwAmortizationMicroUsdPerHour: string; version: number }>(
          baseUrl + '/api/compute/pools',
          {
            method: 'POST',
            token: founderToken,
            body: {
              poolKey: 'gpu-cp-local',
              placement: 'LOCAL_GPU',
              region: 'local-dc',
              dataResidencyPolicy: 'LOCAL_ONLY',
              isolationLevel: 'DEDICATED_GPU',
              vramCapacityMb: 24_576,
              slotCapacity: 4,
              emergencyReserveSlots: 1,
              maxTempCelsius: 85,
              maxObservationAgeSec: 120,
              hwAmortizationMicroUsdPerHour: '9007199254740995',
              energyMicroUsdPerHour: '360000',
              idempotencyKey: 'http-pool-1',
            },
          },
        );
        expect(poolRes.status).toBe(201);
        expect(poolRes.json.hwAmortizationMicroUsdPerHour).toBe('9007199254740995');

        const obsRes = await httpJson<{ version: number; observedVramMb: number }>(
          baseUrl + `/api/compute/pools/${poolRes.json.poolId}/observation`,
          {
            method: 'POST',
            token: svcToken,
            body: {
              expectedVersion: poolRes.json.version,
              observedVramMb: 24_576,
              observedSlots: 4,
              observedTempCelsius: 60,
              capacityEvidenceRef: 'nvidia-smi://cp-local',
              idempotencyKey: 'http-pool-obs-1',
            },
          },
        );
        expect(obsRes.status).toBe(200);
        expect(obsRes.json.observedVramMb).toBe(24_576);

        const nodeRes = await httpJson<{ nodeId: string }>(baseUrl + '/api/compute/nodes', {
          method: 'POST',
          token: svcToken,
          body: {
            poolId: poolRes.json.poolId,
            servicePrincipalId: hostSvc.result.principalId,
            deploymentVersion: 'v1.2.0',
            failureDomain: 'rack-a',
            bootNonce: 'cp-boot-nonce-1',
            activeSessionRef: 'sess-cp-1',
            idempotencyKey: 'http-node-1',
          },
        });
        expect(nodeRes.status).toBe(201);

        const hbRes = await httpJson<{ activeSessionRef: string }>(
          baseUrl + `/api/compute/nodes/${nodeRes.json.nodeId}/heartbeat`,
          {
            method: 'POST',
            token: svcToken,
            body: {
              bootNonce: 'cp-boot-nonce-1',
              activeSessionRef: 'sess-cp-2',
              idempotencyKey: 'http-hb-1',
            },
          },
        );
        expect(hbRes.status).toBe(200);
        expect(hbRes.json.activeSessionRef).toBe('sess-cp-2');

        const leaseRes = await httpJson<{
          lease: {
            leaseId: string;
            state: string;
            workloadRef: string | null;
            boundBootNonce: string | null;
          };
        }>(
          baseUrl + '/api/compute/leases/acquire',
          {
            method: 'POST',
            token: ownerAgent.result.apiToken!,
            body: {
              poolId: poolRes.json.poolId,
              nodeId: nodeRes.json.nodeId,
              holderPrincipalId: ownerAgent.result.principalId,
              taskId: tId,
              stepId: sId,
              requiredVramMb: 8_192,
              requiredSlots: 2,
              isEmergency: false,
              requiredResidency: 'LOCAL_ONLY',
              allowRemoteFallback: false,
              idempotencyKey: 'http-lease-1',
            },
          },
        );
        expect(leaseRes.status).toBe(201);
        const leaseId1 = leaseRes.json.lease.leaseId;

        // CLI mark-unknown in HTTP mode
        const cliMarkUnkHttp = await runCli(
          [
            'compute',
            'leases',
            'mark-unknown',
            leaseId1,
            '--reason',
            'Worker telemetry dropped',
            '--idempotency-key',
            'cli-lease-unk',
            '--server-url',
            baseUrl,
            '--token',
            svcToken,
          ],
          { pool },
        );
        expect(cliMarkUnkHttp.exitCode, cliMarkUnkHttp.stderr).toBe(0);
        expect(JSON.parse(cliMarkUnkHttp.stdout)).toMatchObject({ state: 'UNKNOWN_DISCONNECTED' });

        // Fence node + record verified termination evidence via HTTP before releasing UNKNOWN_DISCONNECTED lease (`B3 F-006`)
        const fenceRes = await httpJson(
          baseUrl + `/api/compute/nodes/${nodeRes.json.nodeId}/heartbeat`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              bootNonce: 'cp-boot-nonce-1',
              activeSessionRef: 'sess-cp-fenced',
              nextStatus: 'FENCED',
              idempotencyKey: 'http-node-fence-1',
            },
          },
        );
        expect(fenceRes.status).toBe(200);

        const termContainerName = `${containerPrefix}term-lease1`;
        let termEvRes: { readonly status: number; readonly json: { evidenceId: string; verifiedStopped: boolean } };
        try {
          await execFileAsync('docker', [
            'run',
            '--name',
            termContainerName,
            '--network=none',
            '--label',
            `opc.compute_lease_id=${leaseId1}`,
            '--label',
            `opc.compute_node_id=${nodeRes.json.nodeId}`,
            '--label',
            `opc.boot_nonce=${leaseRes.json.lease.boundBootNonce!}`,
            '--label',
            `opc.workload_ref=${leaseRes.json.lease.workloadRef!}`,
            'python:3.11-alpine',
            'true',
          ]);

          termEvRes = await httpJson<{ evidenceId: string; verifiedStopped: boolean }>(
            baseUrl + `/api/compute/leases/${leaseId1}/termination-evidence`,
            {
              method: 'POST',
              token: svcToken,
              body: { idempotencyKey: 'http-term-ev-1' },
            },
          );
          expect(termEvRes.status).toBe(201);
          expect(termEvRes.json.verifiedStopped).toBe(true);
        } finally {
          await execFileAsync('docker', ['rm', '-f', termContainerName]).catch(() => undefined);
        }

        const termListRes = await httpJson<{ evidence: Array<{ evidenceId: string }> }>(
          baseUrl + `/api/compute/termination-evidence?leaseId=${leaseId1}`,
          { method: 'GET', token: founderToken },
        );
        expect(termListRes.status).toBe(200);
        expect(termListRes.json.evidence.some((e) => e.evidenceId === termEvRes.json.evidenceId)).toBe(true);

        // CLI release in Direct-DB mode using verified termination evidence UUID
        const cliRelDb = await runCli(
          [
            'compute',
            'leases',
            'release',
            leaseId1,
            '--evidence-ref',
            termEvRes.json.evidenceId,
            '--duration-ms',
            '3600000',
            '--idempotency-key',
            'cli-lease-rel',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliRelDb.exitCode, cliRelDb.stderr).toBe(0);
        const relOut = JSON.parse(cliRelDb.stdout) as {
          lease: { state: string; amortizedCostMicroUsd: string };
          amortization: { totalMicroUsd: string };
        };
        expect(relOut.lease.state).toBe('RELEASED');
        expect(relOut.amortization.totalMicroUsd).toBe(String(9007199254740995n + 360000n));

        // --- C. Vertical Model Distillation Research & Revocation ---
        const memProp = await proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'm6-cp-mem',
          scopeRef: 'company:shared',
          factKey: 'cp.distill.fact',
          purpose: 'distillation-source',
          rightsRef: 'rights:cp-ok',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'CP Distill Source',
          contentText: 'Invoice rules for distillation',
          sourceRef: 'doc:cp-distill-v1',
        });
        await verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'm6-cp-mem-ver',
          memoryId: memProp.result.memory.memoryId,
          version: 1,
          verdict: 'PASS',
          notes: 'ok',
        });
        await promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm6-cp-mem-prom',
          memoryId: memProp.result.memory.memoryId,
          expectedVersion: 2,
        });

        const dsRes = await httpJson<{ datasetId: string; status: string }>(
          baseUrl + '/api/distill/datasets',
          {
            method: 'POST',
            token: founderToken,
            body: {
              name: 'cp-train-ds',
              split: 'TRAIN',
              rightsRef: 'rights:cp-ok',
              providerTosAllowsDistillation: true,
              piiCleared: true,
              residencyRegion: 'LOCAL_ONLY',
              sourceRefs: [`memory:${memProp.result.memory.memoryId}`],
              expiresAtIso: new Date(Date.now() + 86_400_000 * 30).toISOString(),
              idempotencyKey: 'http-ds-1',
            },
          },
        );
        expect(dsRes.status).toBe(201);
        expect(dsRes.json.status).toBe('VERIFIED');

        const jobRes = await httpJson<{ jobId: string; researchBudgetCapMicroUsd: string }>(
          baseUrl + '/api/distill/jobs',
          {
            method: 'POST',
            token: founderToken,
            body: {
              datasetId: dsRes.json.datasetId,
              teacherModelRef: 'teacher:v1',
              studentBaseRef: 'student:7b',
              baselineComparisonRef: 'skill:base',
              researchBudgetCapMicroUsd: '9007199254740997',
              ownerPrincipalId: ownerAgent.result.principalId,
              evaluatorPrincipalId: evaluator.result.principalId,
              idempotencyKey: 'http-job-1',
            },
          },
        );
        expect(jobRes.status).toBe(201);
        expect(jobRes.json.researchBudgetCapMicroUsd).toBe('9007199254740997');

        const ckptRes1 = await httpJson<{ checkpoint: { checkpointId: string } }>(
          baseUrl + `/api/distill/jobs/${jobRes.json.jobId}/checkpoints`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              artifactDigest: sha256Hex('cp-ckpt-1'),
              actualCostMicroUsd: '500000',
              netEconomicGainEstimateMicroUsd: '-50000',
              idempotencyKey: 'http-ckpt-1',
            },
          },
        );
        expect(ckptRes1.status).toBe(201);

        // Seed holdout evaluation_record for negative gain -> RETIRED test
        const capAnchor = await registerCapabilityVersion(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'cp-eval-anchor',
          slug: 'cp-eval-anchor',
          kind: 'Model',
          description: 'Anchor',
          contentHash: sha256Hex('anchor'),
          artifactRef: 'artifact://anchor',
        });
        const evalRec = await recordCapabilityEvaluation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'cp-eval-rec',
          capabilityVersionId: capAnchor.result.version.versionId,
          datasetRef: 'holdout:cp',
          datasetHash: sha256Hex('holdout-cp'),
          rubricHash: sha256Hex('rubric-cp'),
          verdict: 'PASS',
          evidenceRef: 'ev://cp',
          report: { sampleSize: 30, observedPasses: 29, unknownCount: 0 },
          profileMetrics: {
            sampleSize: 30,
            observedPasses: 29,
            unknownCount: 0,
            p95LatencyMs: 100,
            avgCostMicroUsd: microUsd(1_000n),
          },
        });

        // Negative netEconomicGainMicroUsd accepted at HTTP Zod and retires checkpoint!
        const evalNegRes = await httpJson<{
          checkpoint: { status: string; netEconomicGainMicroUsd: string };
          evaluationPassed: boolean;
        }>(baseUrl + `/api/distill/checkpoints/${ckptRes1.json.checkpoint.checkpointId}/evaluate`, {
          method: 'POST',
          token: evaluatorToken,
          body: {
            holdoutEvalId: evalRec.result.evaluation.evaluationId,
            holdoutNonInferior: true,
            holdoutSampleSize: 30,
            holdoutUnknownCount: 0,
            minHoldoutSamples: 20,
            netEconomicGainMicroUsd: '-50000',
            notes: 'Negative economic gain',
            idempotencyKey: 'http-eval-neg',
          },
        });
        expect(evalNegRes.status).toBe(200);
        expect(evalNegRes.json.evaluationPassed).toBe(false);
        expect(evalNegRes.json.checkpoint.status).toBe('RETIRED');
        expect(evalNegRes.json.checkpoint.netEconomicGainMicroUsd).toBe('-50000');

        // Second job + positive checkpoint -> evaluate -> approve-register -> CLI revoke
        const jobRes2 = await httpJson<{ jobId: string }>(baseUrl + '/api/distill/jobs', {
          method: 'POST',
          token: founderToken,
          body: {
            datasetId: dsRes.json.datasetId,
            teacherModelRef: 'teacher:v1',
            studentBaseRef: 'student:7b',
            baselineComparisonRef: 'skill:base',
            researchBudgetCapMicroUsd: '2000000',
            ownerPrincipalId: ownerAgent.result.principalId,
            evaluatorPrincipalId: evaluator.result.principalId,
            idempotencyKey: 'http-job-2',
          },
        });
        const ckptRes2 = await httpJson<{ checkpoint: { checkpointId: string } }>(
          baseUrl + `/api/distill/jobs/${jobRes2.json.jobId}/checkpoints`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              artifactDigest: sha256Hex('cp-ckpt-2'),
              actualCostMicroUsd: '400000',
              idempotencyKey: 'http-ckpt-2',
            },
          },
        );
        const evalPosRes = await httpJson<{ evaluationPassed: boolean }>(
          baseUrl + `/api/distill/checkpoints/${ckptRes2.json.checkpoint.checkpointId}/evaluate`,
          {
            method: 'POST',
            token: evaluatorToken,
            body: {
              holdoutEvalId: evalRec.result.evaluation.evaluationId,
              holdoutNonInferior: true,
              holdoutSampleSize: 30,
              holdoutUnknownCount: 0,
              minHoldoutSamples: 20,
              netEconomicGainMicroUsd: '9007199254740993',
              idempotencyKey: 'http-eval-pos',
            },
          },
        );
        expect(evalPosRes.status).toBe(200);
        expect(evalPosRes.json.evaluationPassed).toBe(true);

        const approveRes = await httpJson<{ capabilityId: string; checkpoint: { status: string } }>(
          baseUrl + `/api/distill/checkpoints/${ckptRes2.json.checkpoint.checkpointId}/approve-register`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              capabilitySlug: 'cp-distilled-model',
              capabilityTitle: 'CP Distilled Model',
              versionLabel: 'v1.0.0',
              artifactRef: 'artifact://cp-model.safetensors',
              reason: 'Approved positive gain',
              idempotencyKey: 'http-approve-model',
            },
          },
        );
        expect(approveRes.status).toBe(201);
        expect(approveRes.json.checkpoint.status).toBe('REGISTERED_MODEL');

        // --- D. Verify ALL M6 List CLI Commands in BOTH HTTP & Direct-DB modes ---
        const listCommands: Array<{ args: string[]; expectMatch: Record<string, unknown> }> = [
          { args: ['optimize', 'policies', 'list'], expectMatch: { policies: expect.any(Array) } },
          { args: ['optimize', 'snapshots', 'list'], expectMatch: { snapshots: expect.any(Array) } },
          { args: ['optimize', 'strategies', 'list'], expectMatch: { strategies: expect.any(Array) } },
          { args: ['optimize', 'speculative', 'list'], expectMatch: { runs: expect.any(Array) } },
          { args: ['compute', 'pools', 'list'], expectMatch: { pools: expect.any(Array) } },
          { args: ['compute', 'nodes', 'list'], expectMatch: { nodes: expect.any(Array) } },
          { args: ['compute', 'leases', 'list'], expectMatch: { leases: expect.any(Array) } },
          { args: ['distill', 'datasets', 'list'], expectMatch: { datasets: expect.any(Array) } },
          { args: ['distill', 'jobs', 'list'], expectMatch: { jobs: expect.any(Array) } },
          { args: ['distill', 'checkpoints', 'list'], expectMatch: { checkpoints: expect.any(Array) } },
        ];

        for (const { args, expectMatch } of listCommands) {
          const httpRes = await runCli([...args, '--server-url', baseUrl, '--token', founderToken], { pool });
          expect(httpRes.exitCode, `HTTP CLI ${args.join(' ')}: ${httpRes.stderr}`).toBe(0);
          expect(JSON.parse(httpRes.stdout)).toMatchObject(expectMatch);

          const dbRes = await runCli([...args, '--token', founderToken], { pool });
          expect(dbRes.exitCode, `DB CLI ${args.join(' ')}: ${dbRes.stderr}`).toBe(0);
          expect(JSON.parse(dbRes.stdout)).toMatchObject(expectMatch);
        }

        // CLI revoke via HTTP mode
        const cliRevokeHttp = await runCli(
          [
            'distill',
            'revoke',
            '--source-ref',
            `memory:${memProp.result.memory.memoryId}`,
            '--reason',
            'Rights revocation via CLI HTTP',
            '--idempotency-key',
            'cli-revoke-http',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliRevokeHttp.exitCode, cliRevokeHttp.stderr).toBe(0);
        expect(JSON.parse(cliRevokeHttp.stdout)).toMatchObject({
          taintedDatasetIds: [dsRes.json.datasetId],
          quarantinedCapabilityIds: [approveRes.json.capabilityId],
        });

        // --- E. Verify Founder Console Build Contains Resource Optimization Tab ---
        expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
        const indexHtml = await readFile(resolve(tempConsoleDistDir, 'index.html'), 'utf8');
        expect(indexHtml).toContain('<title>OPC OS — Founder Console');

        const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
        const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
        expect(jsAsset).toBeDefined();
        const jsText = await readFile(resolve(tempConsoleDistDir, 'assets', jsAsset!), 'utf8');
        expect(jsText).toContain('Resource Optimization');
        expect(jsText).toContain('Founder Console');
        expect(jsText).toContain('/api/optimize/weight-policies');
        expect(jsText).toContain('/api/compute/pools');
        expect(jsText).toContain('/api/distill/datasets');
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
});
