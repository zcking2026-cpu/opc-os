import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpcServerBackgroundRuntime } from '../../apps/server/src/background-runtime.js';
import {
  assignExperimentSamples,
  completeExperiment,
  createExperiment,
  createSystemChangeProposal,
  executeExperimentAssignment,
  executeStagingPatchBuild,
  issueSystemReleaseDecision,
  promoteCognitiveStrategy,
  promoteMemory,
  proposeMemory,
  publishCapability,
  recordCanaryTelemetryAndGuard,
  recordCapabilityEvaluation,
  recordCostMeasurement,
  recordExecutionExperience,
  recordExperimentOutcome,
  registerCapabilityVersion,
  registerCognitiveStrategy,
  registerExperimentVariant,
  registerSystemScopeBaseline,
  resolveCanaryRuntimeTarget,
  runSelfDiagnosisScan,
  verifyMemory,
  verifyStagingBuildAttestation,
  type CognitiveStrategyRagConfig,
  type StagingCiVerificationPort,
  type StagingPatchSandboxPort,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  LocalArtifactStore,
  ManagedMcpGateway,
  type EmbeddingProviderPort,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  openEnvelope,
  settleUsage,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  publishInitiativePolicy,
  registerTechDebtItem,
  toggleInitiativeHead,
} from '../../packages/operations/src/index.js';
import {
  prepareHandoff,
  sendAgentMessage,
} from '../../packages/org/src/index.js';
import { defaultEstimateTokens } from '../../packages/runtime/src/index.js';
import {
  OpcError,
  actionId as toActionId,
  microUsd,
  missionId as toMissionId,
  nonNegativeMicroUsd,
  stepId as toStepId,
  type CompanyId,
  type ExperimentId,
  type PrincipalId,
  type StepId,
  type SystemChangeProposalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 16,
  maxRequests: 16,
  maxQueued: 32,
  maxWaitMs: 10_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function extractRagBlocksFromRequest(req: ModelInvokeRequest): {
  readonly memoryBlock: string | null;
  readonly experienceBlock: string | null;
} {
  const userContent = req.messages.find((m) => m.role === 'user')?.content ?? '';
  const l6Marker = '[L6 EVIDENCE_REFS]\n';
  const l6Start = userContent.indexOf(l6Marker);
  if (l6Start < 0) {
    return { memoryBlock: null, experienceBlock: null };
  }
  const afterL6 = userContent.slice(l6Start + l6Marker.length);
  const nextLayerIdx = afterL6.indexOf('\n\n[L8 ');
  const evidenceText = nextLayerIdx >= 0 ? afterL6.slice(0, nextLayerIdx) : afterL6;

  const memMarker = '[AUTHORIZED_COMPANY_MEMORY]';
  const expMarker = '[ADVISORY_EXECUTION_EXPERIENCES]';
  const memIdx = evidenceText.indexOf(memMarker);
  const expIdx = evidenceText.indexOf(expMarker);

  const memoryBlock =
    memIdx >= 0
      ? (expIdx > memIdx
          ? evidenceText.slice(memIdx, expIdx).replace(/\n$/, '')
          : evidenceText.slice(memIdx))
      : null;
  const experienceBlock = expIdx >= 0 ? evidenceText.slice(expIdx) : null;
  return { memoryBlock, experienceBlock };
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function findCanaryCandidateStepId(
  cid: CompanyId,
  scopeRef: string,
  trafficBps: number,
): StepId {
  for (let i = 0; i < 10_000; i += 1) {
    const candidateId = randomUUID();
    const digest = sha256Hex(`${cid}:${scopeRef}:${candidateId}`);
    const bucket = Number(BigInt(`0x${digest.slice(0, 8)}`) % 10_000n);
    if (bucket < trafficBps) {
      return toStepId(candidateId);
    }
  }
  throw new Error(`Failed to find deterministic canary stepId for trafficBps=${trafficBps}`);
}

function createSimpleModelGateway(opts: {
  readonly modelId?: string;
  readonly providerId?: string;
  readonly supportsReasoningEffort?: boolean;
  readonly onInvoke?: (req: ModelInvokeRequest) => Promise<string> | string;
}): ModelGatewayPort {
  const caps: ModelCapabilities = {
    providerId: opts.providerId ?? 'mock-batch3',
    modelId: opts.modelId ?? 'mock-batch3-model',
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    ...(opts.supportsReasoningEffort !== undefined
      ? { supportsReasoningEffort: opts.supportsReasoningEffort }
      : {}),
    maxContextTokens: 64_000,
    maxOutputTokens: 4_096,
  };
  return {
    describe: () => caps,
    listModels: () => [caps],
    async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
      const text =
        opts.onInvoke !== undefined
          ? await opts.onInvoke(req)
          : JSON.stringify({
              type: 'complete',
              summary: 'Completed step cleanly',
              outputText: 'Batch 3B step deliverable',
            });
      yield { type: 'chunk', delta: text, index: 0 };
      yield {
        type: 'done',
        fullText: text,
        finishReason: 'stop',
        usage: {
          inputTokens: 40,
          outputTokens: 20,
          costMicroUsd: nonNegativeMicroUsd(100n),
        },
        usageReported: true,
      };
    },
  };
}

async function seedAndActivateCognitiveStrategyPublic(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly founderPrincipalId: PrincipalId;
    readonly runnerPrincipalId: PrincipalId;
    readonly keyPrefix: string;
    readonly name: string;
    readonly domain: string;
    readonly tier: 'T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5';
    readonly modelRef: string | null;
    readonly ragConfig: CognitiveStrategyRagConfig;
    readonly supportsReasoningEffort: boolean;
    readonly reasoningEffort: string;
    readonly verificationTier: string;
  },
): Promise<{ readonly strategyId: string; readonly experimentId: ExperimentId }> {
  const exp = await createExperiment(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-exp`,
    name: `Holdout ${params.name}`,
    protocolHash: sha256Hex(`${params.keyPrefix}-proto`),
    datasetRef: `holdout:${params.keyPrefix}`,
    holdoutHash: sha256Hex(`${params.keyPrefix}-holdout`),
    rubricHash: sha256Hex(`${params.keyPrefix}-rubric`),
    maxAllowedRegressionBps: 0,
    amortizationRuns: 5,
  });

  const baseVar = await registerExperimentVariant(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-var-base`,
    experimentId: exp.result.experimentId,
    armCode: 'BASELINE',
    role: 'BASELINE',
    namespaceKey: `ns:${params.keyPrefix}:base`,
  });
  const treatVar = await registerExperimentVariant(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-var-treat`,
    experimentId: exp.result.experimentId,
    armCode: params.name,
    role: 'VARIANT',
    namespaceKey: `ns:${params.keyPrefix}:treat`,
  });

  const sampleKeys = ['sample-1', 'sample-2', 'sample-3'];
  const assigned = await assignExperimentSamples(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-assign`,
    experimentId: exp.result.experimentId,
    sampleKeys,
  });

  for (const [label, variantId, ns] of [
    ['base', baseVar.result.variantId, `ns:${params.keyPrefix}:base`],
    ['treat', treatVar.result.variantId, `ns:${params.keyPrefix}:treat`],
  ] as const) {
    const armAssignments = assigned.result.assignments.filter((a) => a.variantId === variantId);
    for (let i = 0; i < armAssignments.length; i += 1) {
      const a = armAssignments[i]!;
      const exec = await executeExperimentAssignment(
        bus,
        {
          armRunner: {
            executeArm: async () => ({
              outputBytes: `${params.keyPrefix}-${label}-${i}`,
              directInferenceMicroUsd: microUsd(500n),
              durationMs: 100,
            }),
          },
          outputEvaluator: {
            evaluateOutput: () => 'PASS',
          },
        },
        {
          companyId: params.companyId,
          actorPrincipalId: params.runnerPrincipalId,
          idempotencyKey: `${params.keyPrefix}-exec-${label}-${i}`,
          experimentId: exp.result.experimentId,
          assignmentId: a.assignmentId,
        },
      );
      await recordExperimentOutcome(bus, {
        companyId: params.companyId,
        actorPrincipalId: params.runnerPrincipalId,
        idempotencyKey: `${params.keyPrefix}-out-${label}-${i}`,
        experimentId: exp.result.experimentId,
        variantId,
        assignmentId: a.assignmentId,
        executionId: exec.result.executionId,
        namespaceKey: ns,
        verdict: 'PASS',
        directInferenceMicroUsd: microUsd(500n),
        durationMs: 100,
      });
    }
  }

  await completeExperiment(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-complete`,
    experimentId: exp.result.experimentId,
    targetStatus: 'COMPLETED',
  });

  const reg = await registerCognitiveStrategy(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-reg`,
    name: params.name,
    domain: params.domain,
    tier: params.tier,
    modelRef: params.modelRef,
    ragConfig: params.ragConfig,
    capabilities: {
      allowedResidencies: ['us-east-1', 'local'],
      supportedModalities: ['text'],
      supportsStructuredOutput: true,
      supportsTools: true,
      supportsReasoningEffort: params.supportsReasoningEffort,
      versionPinned: true,
    },
    costProfile: {
      inferenceCostMicroUsd: microUsd(500n),
      retrievalCostMicroUsd: microUsd(0n),
      toolCostMicroUsd: microUsd(0n),
      verificationCostMicroUsd: microUsd(0n),
      reworkProbUpperBps: 0,
      reworkCostMicroUsd: microUsd(0n),
      delayLossMicroUsd: microUsd(0n),
      scarceQuotaOpportunityCostMicroUsd: microUsd(0n),
      tailLatencyMs: 300,
    },
    verificationTier: params.verificationTier,
    reasoningEffort: params.reasoningEffort,
    dataResidency: 'us-east-1',
    qualityLowerBoundBps: 9_200,
    fitScoreBps: 9_100,
    initialStatus: 'CANDIDATE',
  });

  const activated = await promoteCognitiveStrategy(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.founderPrincipalId,
    idempotencyKey: `${params.keyPrefix}-activate`,
    strategyId: reg.result.strategyId,
    expectedVersion: reg.result.version,
    nextStatus: 'ACTIVE',
    experimentId: exp.result.experimentId,
    minHoldoutSamples: 3,
    reason: `Activate ${params.name} after holdout pass`,
  });

  return {
    strategyId: activated.result.strategyId,
    experimentId: exp.result.experimentId,
  };
}

describe('Batch 3B: Background Runtime Concurrency & Aging, @opc/org TTL Sweeps, @opc/operations Proactive & Attention, M7 Canary Telemetry Writeback, Skill Loading & Full CognitiveStrategy Application', () => {
  let tempRoot = '';

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'opc-batch3b-'));
  });

  afterAll(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('1) executes independent READY steps concurrently in one tick and runs housekeeping without head-of-line blocking (GAP-CODE-07)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `conc-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Concurrency & Non-Blocking Co',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-conc-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(20_000_000n),
      });
      const svc = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-svc',
        kind: 'service',
        name: 'Runtime Settler Service',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'view.query'],
      });
      expect(svc.result.principalId).toBeTruthy();

      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Concurrent Worker Agent',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      });

      // Part A: 2 independent READY tasks overlap inside a single tickSteps() with maxConcurrentSteps: 2
      const task1 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-t1',
        title: 'Concurrent Task 1',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Parallel Step 1',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      const task2 = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-t2',
        title: 'Concurrent Task 2',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Parallel Step 2',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-t1-rdy',
        taskId: task1.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-conc-t2-rdy',
        taskId: task2.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      let inFlightNow = 0;
      let maxConcurrentObserved = 0;
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((res) => {
        releaseBarrier = res;
      });
      const barrierTimeout = setTimeout(() => releaseBarrier(), 5_000);

      const parallelGateway = createSimpleModelGateway({
        onInvoke: async (req) => {
          inFlightNow += 1;
          if (inFlightNow > maxConcurrentObserved) {
            maxConcurrentObserved = inFlightNow;
          }
          if (inFlightNow >= 2) {
            releaseBarrier();
          }
          await barrier;
          inFlightNow -= 1;
          return JSON.stringify({
            type: 'complete',
            summary: `Done ${String(req.metadata?.['stepId'] ?? '')}`,
            outputText: 'Concurrent execution ok',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: parallelGateway,
        options: {
          enabled: true,
          autoStart: false,
          maxConcurrentSteps: 2,
          maxStepsPerTick: 2,
        },
      });

      try {
        const stepTick = await runtimeA.tickSteps();
        expect(stepTick.errors).toEqual([]);
        expect(stepTick.executedSteps).toBe(2);
        expect(maxConcurrentObserved).toBe(2);
      } finally {
        clearTimeout(barrierTimeout);
        await runtimeA.stop();
      }

      // Part B: While a slow step is in-flight inside tickSteps(), tickHousekeeping() immediately wakes a due TIMER wait!
      const slowTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-slow-task',
        title: 'Slow Blocking Model Task',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'slow',
            title: 'Slow step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-slow-ready',
        taskId: slowTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const waitTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-wait-task',
        title: 'Due Timer Wait Task',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'wait-step',
            title: 'Waiting step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-wait-ready',
        taskId: waitTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const waitStepId = waitTask.result.steps[0]!.stepId;
      const waitClaim = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: waitStepId,
        idempotencyKey: 'b3b-wait-claim',
      });
      await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        taskId: waitTask.result.taskId,
        stepId: waitStepId,
        runId: waitClaim.result.runId,
        leaseId: waitClaim.result.leaseId,
        fencingEpoch: waitClaim.result.fencingEpoch,
        idempotencyKey: 'b3b-wait-reg',
        anchorId: waitClaim.result.anchorId,
        anchorSequence: waitClaim.result.anchorSequence,
        waitKind: 'TIMER',
        deadlineMs: 60,
      });
      await new Promise((r) => setTimeout(r, 150));

      let markSlowEntered!: () => void;
      const slowEntered = new Promise<void>((res) => {
        markSlowEntered = res;
      });
      let releaseSlowStep!: () => void;
      const slowGate = new Promise<void>((res) => {
        releaseSlowStep = res;
      });
      let slowStepFinished = false;

      const slowGateway = createSimpleModelGateway({
        onInvoke: async () => {
          markSlowEntered();
          await slowGate;
          slowStepFinished = true;
          return JSON.stringify({
            type: 'complete',
            summary: 'Slow step completed',
            outputText: 'Slow step finished after housekeeping woke timer',
          });
        },
      });

      const runtimeB = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: slowGateway,
        options: {
          enabled: true,
          autoStart: false,
          maxConcurrentSteps: 1,
          maxStepsPerTick: 1,
        },
      });

      const slowTickPromise = runtimeB.tickSteps();
      await slowEntered;
      expect(slowStepFinished).toBe(false);

      // Lane A runs immediately while Lane B is still blocked in the slow model call!
      const hkSummary = await runtimeB.tickHousekeeping();
      expect(slowStepFinished).toBe(false);
      expect(hkSummary.errors).toEqual([]);
      expect(hkSummary.wokenWaits).toBeGreaterThanOrEqual(1);

      const wokenStepRow = (
        await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [co.companyId, waitStepId],
        )
      ).rows[0]!;
      expect(wokenStepRow.status).toBe('READY_TO_RESUME');

      releaseSlowStep();
      const slowSummary = await slowTickPromise;
      expect(slowSummary.errors).toEqual([]);
      expect(slowSummary.executedSteps).toBe(1);
      expect(slowStepFinished).toBe(true);
      await runtimeB.stop();
    });
  }, 60_000);

  it('2) promotes an aged priority=0 step past a fresh priority=100 step (>50 spread) and handles MAX_INT32 aged steps with uncapped bigint ordering without SQL overflow (GAP-CODE-07, F-003)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `aging-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Anti-Starvation Aging Co',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-aging-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(10_000_000n),
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-svc',
        kind: 'service',
        name: 'Aging Settler',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Aging Worker',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      });

      const lowTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-low',
        title: 'Low Priority Old Task',
        priority: 0,
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'old-low',
            title: 'Aged low-priority step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      const highTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-high',
        title: 'Fresh Priority-100 Task',
        priority: 100,
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'fresh-high',
            title: 'Fresh priority-100 step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      const maxInt32Task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-maxint32',
        title: 'Aged MAX_INT32 Priority Task',
        priority: 2_147_483_647,
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 'aged-max-int32',
            title: 'Aged MAX_INT32 step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-low-rdy',
        taskId: lowTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-high-rdy',
        taskId: highTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-aging-maxint32-rdy',
        taskId: maxInt32Task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const lowStepId = lowTask.result.steps[0]!.stepId;
      const highStepId = highTask.result.steps[0]!.stepId;
      const maxInt32StepId = maxInt32Task.result.steps[0]!.stepId;

      // Backdate low-priority (0) and MAX_INT32 (2147483647) steps by 2 hours (+120 intervals @ 60s):
      // - maxInt32Step effective_priority = 2147483767n (exceeds int32 -> proves uncapped bigint without SQL overflow)
      // - lowStep effective_priority = 120n > fresh highStep effective_priority = 100n (proves >50 spread overcome!)
      await pool.query(
        `UPDATE opc.step
         SET created_at = clock_timestamp() - interval '2 hours'
         WHERE company_id = $1 AND id = ANY($2::uuid[])`,
        [co.companyId, [lowStepId, maxInt32StepId]],
      );

      const executedOrder: string[] = [];
      const gateway = createSimpleModelGateway({
        onInvoke: (req) => {
          executedOrder.push(String(req.metadata?.['stepId'] ?? ''));
          return JSON.stringify({
            type: 'complete',
            summary: 'Aged execution done',
            outputText: 'Step completed',
          });
        },
      });

      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          stepAgingIntervalSeconds: 60,
        },
      });

      const tick1 = await runtime.tick();
      expect(tick1.errors).toEqual([]);
      expect(tick1.executedSteps).toBe(1);
      expect(executedOrder).toEqual([maxInt32StepId]);

      const tick2 = await runtime.tick();
      expect(tick2.errors).toEqual([]);
      expect(tick2.executedSteps).toBe(1);
      expect(executedOrder).toEqual([maxInt32StepId, lowStepId]);

      const tick3 = await runtime.tick();
      expect(tick3.errors).toEqual([]);
      expect(tick3.executedSteps).toBe(1);
      expect(executedOrder).toEqual([maxInt32StepId, lowStepId, highStepId]);
      await runtime.stop();
    });
  }, 60_000);

  it('3) sweeps due @opc/org mailbox messages and task handoffs to EXPIRED during background ticks (GAP-CODE-06)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `org-ttl-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Org TTL Sweeps Co',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-org-boot',
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-org-svc',
        kind: 'service',
        name: 'Org Governance Sweeper',
        permissions: ['org.request.route', 'view.query'],
      });
      const agentA = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-org-a',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Agent Alpha',
        permissions: ['org.request.route', 'task.create', 'view.query'],
      });
      const agentB = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-org-b',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Agent Beta',
        permissions: ['org.request.route', 'view.query'],
      });

      const msgRes = await sendAgentMessage(bus, {
        companyId: co.companyId,
        actorPrincipalId: agentA.result.principalId,
        idempotencyKey: 'b3b-org-msg-1',
        recipientId: agentB.result.principalId,
        messageType: 'REQUEST',
        payload: { note: 'expiring mailbox test' },
        ttlMs: 120,
      });

      const handoffTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: agentA.result.principalId,
        idempotencyKey: 'b3b-org-handoff-task',
        title: 'Task for expiring handoff',
        steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
      });
      const handoffRes = await prepareHandoff(bus, {
        companyId: co.companyId,
        actorPrincipalId: agentA.result.principalId,
        idempotencyKey: 'b3b-org-handoff-1',
        taskId: handoffTask.result.taskId,
        newOwnerId: agentB.result.principalId,
        packageRef: 'handoff:pkg-expiring-1',
        packagePayload: { summary: 'pending handoff' },
        ttlMs: 120,
      });

      // Let both TTLs pass naturally against DB clock_timestamp()
      await new Promise((r) => setTimeout(r, 260));

      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        options: {
          enabled: true,
          autoStart: false,
          enableOrgTtlSweeps: true,
        },
      });

      const tick = await runtime.tick();
      expect(tick.errors).toEqual([]);
      expect(tick.expiredMailboxMessages).toBeGreaterThanOrEqual(1);
      expect(tick.expiredHandoffs).toBeGreaterThanOrEqual(1);

      const receiptRow = (
        await pool.query<{ readonly state: string; readonly result_ref: string | null }>(
          `SELECT state, result_ref FROM opc.mailbox_receipt WHERE company_id = $1 AND id = $2`,
          [co.companyId, msgRes.result.receiptId],
        )
      ).rows[0]!;
      expect(receiptRow.state).toBe('EXPIRED');
      expect(receiptRow.result_ref).toBe('expired:deadline_passed');

      const handoffRow = (
        await pool.query<{ readonly state: string }>(
          `SELECT state FROM opc.handoff_record WHERE company_id = $1 AND id = $2`,
          [co.companyId, handoffRes.result.handoffId],
        )
      ).rows[0]!;
      expect(handoffRow.state).toBe('EXPIRED');
      await runtime.stop();
    });
  }, 60_000);

  it('4) rotates proactive UTC mission scan past 64-mission batch boundary strictly as PROPOSAL_CANDIDATE_ONLY (F-004) and creates distinct deduplicated Founder Attention items per approval wait identity on the same planVersion (GAP-CODE-10, F-005)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `ops-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Proactive & Attention Ops Co',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-ops-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-ops-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(10_000_000n),
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-ops-svc',
        kind: 'service',
        name: 'Ops Governance Service',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-ops-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Ops Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });

      // Part A (F-004): Register 65 enabled proactive missions using default batch size (64).
      // Missions #1..#64 sort first by (company_id, mission_id) and are NOT due (24h interval).
      // Mission #65 sorts LAST and becomes due within its grace window -> rotating cursor MUST examine #65!
      const dbNowRow = (
        await pool.query<{ readonly epoch_sec: string }>(
          `SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))::text AS epoch_sec`,
        )
      ).rows[0]!;
      const dbNowSec = Number.parseInt(dbNowRow.epoch_sec, 10);
      const validFromIso = new Date((dbNowSec - 3_600) * 1000).toISOString();
      const validUntilIso = new Date((dbNowSec + 86_400) * 1000).toISOString();
      const notDueAnchorIso = new Date(dbNowSec * 1000).toISOString();

      for (let idx = 1; idx <= 64; idx += 1) {
        const hexIdx = idx.toString(16).padStart(12, '0');
        const mId = toMissionId(`00000000-0000-4000-8000-${hexIdx}`);
        const pub = await publishInitiativePolicy(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `b3b-proactive-pub-${idx}`,
          missionId: mId,
          goalRef: `goal:not-due-${idx}`,
          triggerRef: 'utc:daily',
          budgetRef: env.result.envelopeId,
          approvalRef: 'approval:founder-proactive-policy',
          validFromIso,
          validUntilIso,
          anchorAtIso: notDueAnchorIso,
          intervalSeconds: 86_400,
          graceSeconds: 60,
          misfirePolicy: 'SKIP',
          maxPerWindow: 5,
          windowSeconds: 300,
          cooldownSeconds: 0,
          maxDepth: 2,
          activateRevision: true,
        });
        await toggleInitiativeHead(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `b3b-proactive-enable-${idx}`,
          missionId: pub.result.head.missionId,
          expectedVersion: pub.result.head.version,
          enabled: true,
        });
      }

      // Mission #65 sorted LAST by (company_id, mission_id): schedule slot at dbNow65Sec + 3s with 30s grace window
      // so publishInitiativePolicy + toggleInitiativeHead never cross the target slot second boundary.
      const dbNow65Row = (
        await pool.query<{ readonly epoch_sec: string }>(
          `SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()))::text AS epoch_sec`,
        )
      ).rows[0]!;
      const dbNow65Sec = Number.parseInt(dbNow65Row.epoch_sec, 10);
      const slotSec = dbNow65Sec + 3;
      const mission65Id = toMissionId('ffffffff-ffff-4fff-8fff-ffffffffffff');
      const published65 = await publishInitiativePolicy(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-proactive-pub-65',
        missionId: mission65Id,
        goalRef: 'goal:mission-65-digest',
        triggerRef: 'utc:every-60s-grace-30s',
        budgetRef: env.result.envelopeId,
        approvalRef: 'approval:founder-proactive-policy',
        validFromIso,
        validUntilIso,
        anchorAtIso: new Date((slotSec - 60) * 1000).toISOString(),
        intervalSeconds: 60,
        graceSeconds: 30,
        misfirePolicy: 'SKIP',
        maxPerWindow: 5,
        windowSeconds: 300,
        cooldownSeconds: 0,
        maxDepth: 2,
        activateRevision: true,
      });
      const toggled65 = await toggleInitiativeHead(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-proactive-enable-65',
        missionId: published65.result.head.missionId,
        expectedVersion: published65.result.head.version,
        enabled: true,
      });
      expect(Math.floor(Date.parse(toggled65.result.scanWatermarkIso) / 1000)).toBeLessThan(
        slotSec,
      );

      // Poll PostgreSQL clock_timestamp() until mission #65's scheduled slot is due (well within its 30s grace window)
      const waitSlotDeadlineMs = Date.now() + 10_000;
      let dbNowMs = 0;
      while (Date.now() < waitSlotDeadlineMs) {
        const nowRow = (
          await pool.query<{ readonly now_ms: string }>(
            `SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::text AS now_ms`,
          )
        ).rows[0]!;
        dbNowMs = Number(nowRow.now_ms);
        if (Math.floor(dbNowMs / 1000) >= slotSec) {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(Math.floor(dbNowMs / 1000)).toBeGreaterThanOrEqual(slotSec);

      const runtimeProactive = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        options: {
          enabled: true,
          autoStart: false,
          enableProactiveScanner: true,
          enableAttentionRouting: true,
        },
      });

      // Tick 1 scans missions #1..#64 (all not due) and advances rotating cursor past #64
      const scanTick1 = await runtimeProactive.tick();
      expect(scanTick1.errors).toEqual([]);
      expect(scanTick1.scannedProactiveMissions).toBe(0);

      // Tick 2 resumes after #64, examines mission #65, and emits PROPOSAL_CANDIDATE_ONLY
      const scanTick2 = await runtimeProactive.tick();
      expect(scanTick2.errors).toEqual([]);
      expect(scanTick2.scannedProactiveMissions).toBe(1);

      const occRows = (
        await pool.query<{ readonly outcome: string }>(
          `SELECT outcome FROM opc.initiative_occurrence WHERE company_id = $1 AND mission_id = $2`,
          [co.companyId, mission65Id],
        )
      ).rows;
      expect(occRows.length).toBeGreaterThanOrEqual(1);
      expect(occRows.every((r) => r.outcome === 'PROPOSAL_CANDIDATE_ONLY')).toBe(true);

      // Zero auto-created tasks or initiative_task_binding rows!
      const bindingCount = Number(
        (
          await pool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.initiative_task_binding WHERE company_id = $1',
            [co.companyId],
          )
        ).rows[0]!.cnt,
      );
      expect(bindingCount).toBe(0);
      const taskCountAfterProactive = Number(
        (
          await pool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.task WHERE company_id = $1',
            [co.companyId],
          )
        ).rows[0]!.cnt,
      );
      expect(taskCountAfterProactive).toBe(0);
      await runtimeProactive.stop();

      // Part B (F-005): Approval #1 -> Attention #1 -> repeat dedup -> Founder approves #1 ->
      // step resumes on SAME planVersion and hits Approval #2 (different actionIntentId) ->
      // Attention #2 created (2 distinct rows with distinct dedup_key & decision_ref) -> repeat dedup!
      const approvalTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-attn-approval-task',
        title: 'Task Requiring Two Sequential Founder Approvals',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Prepare two external emails',
            executionTier: 'T2',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-attn-approval-rdy',
        taskId: approvalTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const approvalStepId = approvalTask.result.steps[0]!.stepId;

      const emptyEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-attn-empty-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(0n),
      });
      const blockedTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-attn-blocked-task',
        title: 'Task Blocked On Insufficient Budget',
        envelopeId: emptyEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Blocked T1 step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-attn-blocked-rdy',
        taskId: blockedTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      let approvalModelCall = 0;
      const approvalGateway = createSimpleModelGateway({
        onInvoke: () => {
          approvalModelCall += 1;
          if (approvalModelCall === 1) {
            return JSON.stringify({
              type: 'prepare_action',
              capabilityRef: 'email.send',
              businessKey: 'attn-email-1',
              params: { to: 'partner1@example.com', subject: 'Hello 1' },
              requiresApproval: true,
            });
          }
          return JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'email.send',
            businessKey: 'attn-email-2',
            params: { to: 'partner2@example.com', subject: 'Hello 2' },
            requiresApproval: true,
          });
        },
      });

      const dispatchedActionKeys: string[] = [];
      const runtimeAttn = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: approvalGateway,
        actionAdapter: {
          dispatch: async (req) => {
            dispatchedActionKeys.push(req.businessKey);
            return {
              providerAccount: 'smtp:mock',
              receiptKey: `rcpt:${req.businessKey}`,
              evidence: { ok: true },
            };
          },
        },
        options: {
          enabled: true,
          autoStart: false,
          enableProactiveScanner: false,
          enableAttentionRouting: true,
          maxStepsPerTick: 4,
        },
      });

      // Tick 1: Approval #1 + Blocked step -> 2 Attention items created
      const attnTick1 = await runtimeAttn.tick();
      expect(attnTick1.errors).toEqual([]);
      expect(attnTick1.enqueuedAttentionItems).toBe(2);

      const approvalAttnAfter1 = (
        await pool.query<{
          readonly recipient_principal_id: string;
          readonly category: string;
          readonly priority: string;
          readonly dedup_key: string;
          readonly decision_ref: string | null;
          readonly evidence_json: Record<string, unknown>;
        }>(
          `SELECT recipient_principal_id, category, priority, dedup_key, decision_ref, evidence_json
           FROM opc.attention_item
           WHERE company_id = $1
             AND category = 'step_waiting_approval'
           ORDER BY created_at ASC`,
          [co.companyId],
        )
      ).rows;
      expect(approvalAttnAfter1).toHaveLength(1);
      const attn1 = approvalAttnAfter1[0]!;
      expect(attn1.recipient_principal_id).toBe(co.founderPrincipalId);
      expect(attn1.priority).toBe('P1');
      const actionIntentId1 = String(attn1.evidence_json['actionIntentId'] ?? '');
      const approvalId1 = String(attn1.evidence_json['approvalId'] ?? '');
      expect(actionIntentId1.length).toBeGreaterThan(0);
      expect(approvalId1.length).toBeGreaterThan(0);
      expect(attn1.dedup_key).toBe(`step-wait:${approvalStepId}:WAITING_APPROVAL:${actionIntentId1}`);
      expect(attn1.decision_ref).toBe(`action_intent:${actionIntentId1}`);

      const allAttnAfter1 = (
        await pool.query<{ readonly category: string; readonly priority: string }>(
          `SELECT category, priority FROM opc.attention_item WHERE company_id = $1`,
          [co.companyId],
        )
      ).rows;
      expect(allAttnAfter1.some((r) => r.category === 'step_blocked')).toBe(true);
      expect(allAttnAfter1.every((r) => r.priority === 'P1' || r.priority === 'P2')).toBe(true);
      expect(allAttnAfter1.some((r) => r.priority === 'P0')).toBe(false);

      // Repeat tick deduplicates cleanly with zero duplicate rows
      const attnTick2 = await runtimeAttn.tick();
      expect(attnTick2.errors).toEqual([]);
      expect(attnTick2.enqueuedAttentionItems).toBe(0);

      // Founder approves Approval #1
      const intent1Row = (
        await pool.query<{ readonly params_hash: string }>(
          `SELECT params_hash FROM opc.action_intent WHERE company_id = $1 AND id = $2`,
          [co.companyId, actionIntentId1],
        )
      ).rows[0]!;
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-attn-approve-1',
        actionIntentId: toActionId(actionIntentId1),
        expectedParamsHash: intent1Row.params_hash,
        reason: 'Approved first external email',
      });

      // Next tick wakes the wait, dispatches Action #1, resumes SAME planVersion (v1), and hits Approval #2!
      const attnTick3 = await runtimeAttn.tick();
      expect(attnTick3.errors).toEqual([]);
      expect(attnTick3.wokenWaits).toBeGreaterThanOrEqual(1);
      expect(attnTick3.executedSteps).toBe(1);
      expect(attnTick3.enqueuedAttentionItems).toBe(1);
      expect(dispatchedActionKeys).toEqual(['attn-email-1']);

      const stepPlanVersionRow = (
        await pool.query<{ readonly plan_version: number }>(
          `SELECT plan_version FROM opc.step WHERE company_id = $1 AND id = $2`,
          [co.companyId, approvalStepId],
        )
      ).rows[0]!;
      expect(stepPlanVersionRow.plan_version).toBe(1);

      const approvalAttnAfter3 = (
        await pool.query<{
          readonly dedup_key: string;
          readonly decision_ref: string | null;
          readonly evidence_json: Record<string, unknown>;
        }>(
          `SELECT dedup_key, decision_ref, evidence_json
           FROM opc.attention_item
           WHERE company_id = $1
             AND category = 'step_waiting_approval'
           ORDER BY created_at ASC`,
          [co.companyId],
        )
      ).rows;
      expect(approvalAttnAfter3).toHaveLength(2);
      const attn2 = approvalAttnAfter3[1]!;
      const actionIntentId2 = String(attn2.evidence_json['actionIntentId'] ?? '');
      const approvalId2 = String(attn2.evidence_json['approvalId'] ?? '');
      expect(actionIntentId2.length).toBeGreaterThan(0);
      expect(approvalId2.length).toBeGreaterThan(0);
      expect(actionIntentId2).not.toBe(actionIntentId1);
      expect(attn2.dedup_key).toBe(`step-wait:${approvalStepId}:WAITING_APPROVAL:${actionIntentId2}`);
      expect(attn2.decision_ref).toBe(`action_intent:${actionIntentId2}`);
      expect(attn2.dedup_key).not.toBe(attn1.dedup_key);
      expect(attn2.decision_ref).not.toBe(attn1.decision_ref);

      // Repeat tick deduplicates Attention #2 cleanly
      const attnTick4 = await runtimeAttn.tick();
      expect(attnTick4.errors).toEqual([]);
      expect(attnTick4.enqueuedAttentionItems).toBe(0);
      const finalApprovalAttnCount = Number(
        (
          await pool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.attention_item
             WHERE company_id = $1 AND category = 'step_waiting_approval'`,
            [co.companyId],
          )
        ).rows[0]!.cnt,
      );
      expect(finalApprovalAttnCount).toBe(2);
      await runtimeAttn.stop();
    });
  }, 60_000);

  it('5) writes M7 canary failure telemetry via a governance actor at currentTrafficBps (never expanding) and triggers auto-rollback/quarantine (GAP-CODE-11)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `canary-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Canary Telemetry Writeback Co',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-canary-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-canary-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(20_000_000n),
      });

      const proposer = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-proposer',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Self-RD Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const implementer = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-impl',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Self-RD Implementer',
        permissions: ['org.request.route', 'view.query'],
      });
      const verifier = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-verifier',
        kind: 'service',
        name: 'Self-RD CI Verifier & Governance Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'step.verify',
          'view.query',
        ],
      });
      const approver = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-approver',
        kind: 'human',
        name: 'Release Approver Human',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      // Agent worker holds org.request.route for gateway slots, while recordCanaryTelemetryAndGuard
      // strictly forbids agent principals (`tx.actor.kind === 'agent'`), proving background runtime
      // resolves an active `service | human` governance actor (never the executing agent worker).
      const canaryWorker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Canary Executing Agent Worker',
        permissions: ['step.claim', 'step.result.submit', 'view.query', 'org.request.route'],
      });

      const scopeRef = 'packages/runtime/src/context/batch3b-canary.ts';
      const baselineSource = 'export function score(x: number): number { return x + 1; }\n';
      const candidateSource = 'export function score(x: number): number { return x + 2; }\n';
      const baselineHash = sha256Hex(baselineSource);

      const baseArt = await artifactStore.writeContent({
        companyId: co.companyId,
        logicalId: 'baselines/b3b-canary/v1.0.0.ts',
        bytes: baselineSource,
      });
      await registerSystemScopeBaseline(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-baseline',
        scopeRef,
        baselineHash,
        activeReleaseRef: 'v1.0.0',
        artifactRef: baseArt.storageRef,
        artifactSha256: baseArt.contentHash,
      });

      await registerTechDebtItem(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-debt',
        assetRef: scopeRef,
        assetKind: 'MODULE',
        criticality: 'CRITICAL_GUARD',
        ownerPrincipalId: co.founderPrincipalId,
        purpose: 'Canary telemetry writeback target module',
        maintenanceCommitment: 'Weekly check',
        exitCriteria: 'Zero SLO breach under canary',
        upkeepCostMicroUsd: microUsd(400_000n),
      });

      const scan = await runSelfDiagnosisScan(bus, {
        companyId: co.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'b3b-can-scan',
        costAnomalyThresholdMicroUsd: microUsd(100_000n),
      });
      const finding =
        scan.result.findings.find((f) => f.evidenceRefs.includes(scopeRef)) ??
        scan.result.findings[0]!;

      const prop = await createSystemChangeProposal(bus, {
        companyId: co.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'b3b-can-prop',
        findingId: finding.findingId,
        title: 'Batch 3B Canary Telemetry Proposal',
        baseRelease: 'v1.0.0',
        baselineHash,
        scopeRef,
        riskLevel: 'MEDIUM',
        evidenceRefs: [...finding.evidenceRefs],
        targetMetrics: { targetP95Ms: 50 },
        costCapMicroUsd: microUsd(2_000_000n),
        trafficCapBps: 5_000,
        rollbackPlan: {
          previousReleaseRef: 'v1.0.0',
          dataMigrationCompatible: true,
        },
        proposerPrincipalId: proposer.result.principalId,
        implementerPrincipalId: implementer.result.principalId,
      });

      const stagingRunner: StagingPatchSandboxPort = {
        resolveBaselineSource: async () => baselineSource,
        runStagingBuild: async (req) => ({
          status: 'completed',
          clientRequestKey: req.clientRequestKey,
          unifiedDiff: [
            `diff --git a/${scopeRef} b/${scopeRef}`,
            `--- a/${scopeRef}`,
            `+++ b/${scopeRef}`,
            '@@ -1 +1 @@',
            `-${baselineSource.trimEnd()}`,
            `+${candidateSource.trimEnd()}`,
            '',
          ].join('\n'),
          sourceContent: candidateSource,
          sandboxImageDigest: 'sha256:b3b-canary-image',
          networkMode: 'none',
          prodCredsPresent: false,
          touchedPaths: [scopeRef],
          rdCostMicroUsd: nonNegativeMicroUsd(10_000n),
          testResult: { passed: true, networkMode: 'none', prodCredsPresent: false },
        }),
      };
      const built = await executeStagingPatchBuild(
        bus,
        { stagingRunner, artifactStore },
        {
          companyId: co.companyId,
          actorPrincipalId: implementer.result.principalId,
          idempotencyKey: 'b3b-can-build',
          proposalId: prop.result.proposalId,
          clientRequestKey: `ck-b3b-${randomUUID()}`,
          rdCostMicroUsd: nonNegativeMicroUsd(10_000n),
        },
      );
      const rcpt = built.result.buildReceipt!;

      const ciVerifier: StagingCiVerificationPort = {
        resolveBaselineSource: async () => baselineSource,
        verifyCandidateInSandbox: async (req) => ({
          sampleSize: 10,
          observedPasses: 10,
          unknownCount: 0,
          verdict: 'PASS',
          networkMode: 'none',
          prodCredsPresent: false,
          sandboxImageDigest: req.sandboxImageDigest,
          ciCostMicroUsd: nonNegativeMicroUsd(5_000n),
          logs: 'batch3b ci pass',
        }),
      };
      const verified = await verifyStagingBuildAttestation(
        bus,
        { ciVerifier, artifactStore },
        {
          companyId: co.companyId,
          actorPrincipalId: verifier.result.principalId,
          idempotencyKey: 'b3b-can-verify',
          proposalId: prop.result.proposalId,
          unifiedDiff: rcpt.unifiedDiff,
          sourceDigest: rcpt.sourceDigest,
          dependenciesLockDigest: rcpt.dependenciesLockDigest,
          sandboxImageDigest: rcpt.sandboxImageDigest,
          rdCostMicroUsd: rcpt.rdCostMicroUsd,
          ciCostMicroUsd: nonNegativeMicroUsd(5_000n),
        },
      );

      const seedMeasuredCohort = async (params: {
        readonly targetHash: string;
        readonly canaryProposalId?: SystemChangeProposalId;
        readonly totalAmountMicroUsd: bigint;
        readonly runCount: number;
        readonly keyPrefix: string;
        readonly modelName: string;
      }): Promise<readonly string[]> => {
        const cohortWorker = await createPrincipal(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${params.keyPrefix}-worker`,
          kind: 'service',
          name: `Cohort Worker ${params.keyPrefix}`,
          permissions: [
            'task.create',
            'task.transition',
            'step.claim',
            'step.result.submit',
            'usage.settle',
          ],
        });
        const cohortTask = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${params.keyPrefix}-task`,
          title: `Cohort ${params.keyPrefix}`,
          businessScope: scopeRef,
          envelopeId: env.result.envelopeId,
          metadata: { workloadUnitKey: 'unit:score' },
          steps: Array.from({ length: params.runCount }, (_, idx) => ({
            stepKey: `s-${idx}`,
            title: `Cohort step ${idx}`,
            capabilityRef: scopeRef,
            assignedPrincipalId: cohortWorker.result.principalId,
          })),
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${params.keyPrefix}-rdy`,
          taskId: cohortTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        const perRun = params.totalAmountMicroUsd / BigInt(params.runCount);
        const remainder = params.totalAmountMicroUsd % BigInt(params.runCount);
        const ids: string[] = [];
        for (let idx = 0; idx < params.runCount; idx += 1) {
          const st = cohortTask.result.steps[idx]!;
          const amt = idx === 0 ? perRun + remainder : perRun;
          const cl = await claimStep(bus, {
            companyId: co.companyId,
            actorPrincipalId: cohortWorker.result.principalId,
            idempotencyKey: `${params.keyPrefix}-cl-${idx}`,
            stepId: st.stepId,
            executedReleaseHash: params.targetHash,
            ...(params.canaryProposalId !== undefined
              ? { canaryProposalId: params.canaryProposalId }
              : {}),
          });
          const settled = await settleUsage(bus, {
            companyId: co.companyId,
            actorPrincipalId: co.founderPrincipalId,
            idempotencyKey: `${params.keyPrefix}-settle-${idx}`,
            envelopeId: env.result.envelopeId,
            providerAccount: 'openai:main',
            billLine: `${params.keyPrefix}-bill-${idx}`,
            amountMicroUsd: nonNegativeMicroUsd(amt),
            modelName: params.modelName,
            taskId: cohortTask.result.taskId,
            stepId: st.stepId,
            runId: cl.result.runId,
            principalId: cohortWorker.result.principalId,
            businessScope: scopeRef,
            executedReleaseHash: params.targetHash,
            metadata: { runId: cl.result.runId, workloadUnitKey: 'unit:score' },
          });
          await submitStepOutcome(bus, {
            kind: 'submit_result',
            companyId: co.companyId,
            actorPrincipalId: cohortWorker.result.principalId,
            taskId: cohortTask.result.taskId,
            stepId: st.stepId,
            runId: cl.result.runId,
            leaseId: cl.result.leaseId,
            fencingEpoch: cl.result.fencingEpoch,
            idempotencyKey: `${params.keyPrefix}-sub-${idx}`,
            output: { ok: true },
          });
          ids.push(settled.result.usageEntryId);
        }
        return ids;
      };

      const cohortSamples = 25;
      const baseUsageIds = await seedMeasuredCohort({
        targetHash: baselineHash,
        totalAmountMicroUsd: 500_000n,
        runCount: cohortSamples,
        keyPrefix: 'b3b-can-base',
        modelName: 'baseline-model',
      });
      const candUsageIds = await seedMeasuredCohort({
        targetHash: rcpt.candidateHash,
        canaryProposalId: prop.result.proposalId,
        totalAmountMicroUsd: 40_000n,
        runCount: cohortSamples,
        keyPrefix: 'b3b-can-cand',
        modelName: 'candidate-model',
      });

      const baseMeas = await recordCostMeasurement(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-meas-base',
        role: 'BASELINE',
        scopeRef,
        targetHash: baselineHash,
        workloadUnitKey: 'unit:score',
        sampleSize: cohortSamples,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(0n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: baseUsageIds,
        evidenceRefs: baseUsageIds.map((id) => `usage_entry:${id}`),
      });
      const candMeas = await recordCostMeasurement(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-meas-cand',
        role: 'CANDIDATE',
        scopeRef,
        targetHash: rcpt.candidateHash,
        proposalId: prop.result.proposalId,
        workloadUnitKey: 'unit:score',
        sampleSize: cohortSamples,
        observationWindowSeconds: 1,
        sourceKind: 'MEASURED_LEDGER',
        maintenanceMicroUsd: nonNegativeMicroUsd(30_000n),
        humanMinutes: 0,
        humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
        usageEntryIds: candUsageIds,
        evidenceRefs: candUsageIds.map((id) => `usage_entry:${id}`),
      });

      // Start canary rollout at 1000 bps (10%)
      const canaryDecision = await issueSystemReleaseDecision(
        bus,
        {
          companyId: co.companyId,
          actorPrincipalId: approver.result.principalId,
          idempotencyKey: 'b3b-can-release-1000',
          proposalId: prop.result.proposalId,
          attestationId: verified.result.attestation.attestationId,
          decision: 'CANARY',
          currentBaselineHash: baselineHash,
          expiresAtIso: '2099-01-01T00:00:00.000Z',
          initialTrafficBps: 1_000,
          rolloutPolicy: { initialTrafficBps: 1_000, maxStepBps: 2_000 },
          baselineMeasurementId: baseMeas.result.measurementId,
          candidateMeasurementId: candMeas.result.measurementId,
          qualityNonInferior: true,
          securityGatesPassed: true,
        },
        { artifactStore },
      );
      const rolloutId = canaryDecision.result.rollout!.rolloutId;
      expect(canaryDecision.result.rollout!.currentTrafficBps).toBe(1_000);

      // Open a clean, unfrozen execution envelope (unreserved cohort settlements freeze `env`)
      const execEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-exec-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(10_000_000n),
      });

      // Phase A (F-006): Interleave an authorized traffic reduction (1000 -> 500 bps) WHILE the healthy
      // CANDIDATE step is in flight (AFTER pre-step route resolution). Atomic telemetryOnly writeback MUST
      // keep current_traffic_bps at 500, record NO EXPAND action, and use a service|human actor.
      const candidatePassStepId = findCanaryCandidateStepId(co.companyId, scopeRef, 1_000);
      const preRoutePass = await resolveCanaryRuntimeTarget(
        pool,
        co.companyId,
        scopeRef,
        candidatePassStepId,
      );
      expect(preRoutePass.selectedTarget).toBe('CANDIDATE');
      expect(preRoutePass.rolloutId).toBe(rolloutId);
      expect(preRoutePass.trafficBps).toBe(1_000);

      const canaryPassTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-pass-task',
        title: 'Canary Success Telemetry Task',
        businessScope: scopeRef,
        envelopeId: execEnv.result.envelopeId,
        steps: [
          {
            stepId: candidatePassStepId,
            stepKey: 's-pass',
            title: 'Run candidate that succeeds',
            capabilityRef: scopeRef,
            executionTier: 'T1',
            assignedPrincipalId: canaryWorker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-pass-rdy',
        taskId: canaryPassTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      let interleavedReductionApplied = false;
      const baselineGateway = createSimpleModelGateway({ modelId: 'baseline-model' });
      const passingCanaryGateway = createSimpleModelGateway({
        providerId: 'mock-canary',
        modelId: 'canary-passing-model',
        onInvoke: async () => {
          // Operator reduces rollout traffic 1000 -> 500 bps while the candidate step is already running!
          if (!interleavedReductionApplied) {
            interleavedReductionApplied = true;
            const reduced = await recordCanaryTelemetryAndGuard(bus, {
              companyId: co.companyId,
              actorPrincipalId: approver.result.principalId,
              idempotencyKey: 'b3b-can-interleaved-reduce-500',
              rolloutId,
              requestedTrafficBps: 500,
              sampleSize: 1,
              observedPasses: 1,
              unknownCount: 0,
              errorBudgetRemainingBps: 1_000,
              sloBreached: false,
              securityAlert: false,
              qualityRegression: false,
              incrementalCostMicroUsd: nonNegativeMicroUsd(0n),
              reason: 'Authorized operator traffic reduction 1000 -> 500 bps',
            });
            expect(reduced.result.rollout.currentTrafficBps).toBe(500);
          }
          return JSON.stringify({
            type: 'complete',
            summary: 'Candidate completed cleanly',
            outputText: 'Canary healthy step output',
          });
        },
      });
      const passRuntime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: baselineGateway,
        options: {
          enabled: true,
          autoStart: false,
          canaryModelGateway: passingCanaryGateway,
          enableCanaryTelemetryWriteback: true,
        },
      });
      const passTick = await passRuntime.tick();
      expect(interleavedReductionApplied).toBe(true);
      expect(passTick.executedSteps).toBe(1);
      expect(passTick.recordedCanaryTelemetry).toBe(1);
      await passRuntime.stop();

      const allObsAfterPass = (
        await pool.query<{
          readonly observed_traffic_bps: number;
          readonly sample_size: number;
          readonly observed_passes: number;
          readonly slo_breached: boolean;
          readonly quality_regression: boolean;
          readonly action_taken: string;
          readonly recorded_by_principal_id: string;
          readonly actor_kind: string;
        }>(
          `SELECT
             o.observed_traffic_bps,
             o.sample_size,
             o.observed_passes,
             o.slo_breached,
             o.quality_regression,
             o.action_taken,
             o.recorded_by_principal_id,
             p.kind AS actor_kind
           FROM opc.canary_telemetry_observation o
           JOIN opc.principal p
             ON p.company_id = o.company_id
            AND p.id = o.recorded_by_principal_id
           WHERE o.company_id = $1 AND o.rollout_id = $2
           ORDER BY o.recorded_at ASC`,
          [co.companyId, rolloutId],
        )
      ).rows;
      expect(allObsAfterPass).toHaveLength(2);
      expect(allObsAfterPass.some((r) => r.action_taken === 'EXPAND')).toBe(false);
      const passObsRow = allObsAfterPass[1]!;
      expect(passObsRow.observed_traffic_bps).toBe(500);
      expect(passObsRow.sample_size).toBe(1);
      expect(passObsRow.observed_passes).toBe(1);
      expect(passObsRow.slo_breached).toBe(false);
      expect(passObsRow.quality_regression).toBe(false);
      expect(passObsRow.action_taken).toBe('CONTINUE');
      expect(passObsRow.recorded_by_principal_id).not.toBe(canaryWorker.result.principalId);
      expect(['service', 'human']).toContain(passObsRow.actor_kind);

      const rolloutAfterPass = (
        await pool.query<{ readonly status: string; readonly current_traffic_bps: number }>(
          'SELECT status, current_traffic_bps FROM opc.canary_rollout_state WHERE company_id = $1 AND id = $2',
          [co.companyId, rolloutId],
        )
      ).rows[0]!;
      expect(rolloutAfterPass.status).toBe('CANARY_ACTIVE');
      expect(rolloutAfterPass.current_traffic_bps).toBe(500);

      // Phase B: Failing CANDIDATE step at 500 bps writes telemetryOnly failure and still triggers AUTO_ROLLBACK_QUARANTINE
      const candidateStepId = findCanaryCandidateStepId(co.companyId, scopeRef, 500);
      const preRoute = await resolveCanaryRuntimeTarget(
        pool,
        co.companyId,
        scopeRef,
        candidateStepId,
      );
      expect(preRoute.selectedTarget).toBe('CANDIDATE');
      expect(preRoute.rolloutId).toBe(rolloutId);
      expect(preRoute.trafficBps).toBe(500);

      const canaryTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-step-task',
        title: 'Canary Failure Telemetry Task',
        businessScope: scopeRef,
        envelopeId: execEnv.result.envelopeId,
        steps: [
          {
            stepId: candidateStepId,
            stepKey: 's1',
            title: 'Run candidate that crashes',
            capabilityRef: scopeRef,
            executionTier: 'T1',
            assignedPrincipalId: canaryWorker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-can-step-rdy',
        taskId: canaryTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const failingCanaryGateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-canary',
          modelId: 'canary-failing-model',
          supportsStreaming: true,
          supportsToolCalls: false,
          supportsJsonMode: true,
          maxContextTokens: 64_000,
          maxOutputTokens: 4_096,
        }),
        async *invokeStream() {
          throw new Error('simulated_canary_candidate_crash');
        },
      };

      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: baselineGateway,
        options: {
          enabled: true,
          autoStart: false,
          canaryModelGateway: failingCanaryGateway,
          enableCanaryTelemetryWriteback: true,
        },
      });

      const tick = await runtime.tick();
      expect(tick.recordedCanaryTelemetry).toBe(1);

      const obsRow = (
        await pool.query<{
          readonly observed_traffic_bps: number;
          readonly sample_size: number;
          readonly observed_passes: number;
          readonly slo_breached: boolean;
          readonly quality_regression: boolean;
          readonly action_taken: string;
          readonly recorded_by_principal_id: string;
          readonly actor_kind: string;
        }>(
          `SELECT
             o.observed_traffic_bps,
             o.sample_size,
             o.observed_passes,
             o.slo_breached,
             o.quality_regression,
             o.action_taken,
             o.recorded_by_principal_id,
             p.kind AS actor_kind
           FROM opc.canary_telemetry_observation o
           JOIN opc.principal p
             ON p.company_id = o.company_id
            AND p.id = o.recorded_by_principal_id
           WHERE o.company_id = $1 AND o.rollout_id = $2
           ORDER BY o.recorded_at DESC
           LIMIT 1`,
          [co.companyId, rolloutId],
        )
      ).rows[0]!;
      expect(obsRow.observed_traffic_bps).toBe(500);
      expect(obsRow.sample_size).toBe(1);
      expect(obsRow.observed_passes).toBe(0);
      expect(obsRow.slo_breached).toBe(true);
      expect(obsRow.quality_regression).toBe(true);
      expect(obsRow.action_taken).toBe('AUTO_ROLLBACK_QUARANTINE');
      expect(obsRow.recorded_by_principal_id).not.toBe(canaryWorker.result.principalId);
      expect(['service', 'human']).toContain(obsRow.actor_kind);

      const rolloutAfter = (
        await pool.query<{ readonly status: string; readonly current_traffic_bps: number }>(
          'SELECT status, current_traffic_bps FROM opc.canary_rollout_state WHERE company_id = $1 AND id = $2',
          [co.companyId, rolloutId],
        )
      ).rows[0]!;
      expect(rolloutAfter.status).toBe('AUTO_ROLLED_BACK');
      expect(rolloutAfter.current_traffic_bps).toBe(0);

      const proposalAfter = (
        await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.system_change_proposal WHERE company_id = $1 AND id = $2',
          [co.companyId, prop.result.proposalId],
        )
      ).rows[0]!;
      expect(proposalAfter.status).toBe('QUARANTINED');
      await runtime.stop();
    });
  }, 60_000);

  it('6) enforces tri-state Skill scope_ceiling_json (F-007) and full canonical CognitiveStrategyRecord RAG + reasoningEffort + verificationTier execution controls via public APIs (GAP-CODE-08, GAP-CODE-13, F-008)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `skill-cog-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();

      const co = await bootstrapCompany(pool, {
        companyName: 'Skills & Cognitive Strategy Co',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-skill-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(15_000_000n),
      });
      const producer = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-producer',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Skill Author Agent',
        permissions: ['org.request.route', 'view.query', 'memory.propose'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-reviewer',
        kind: 'human',
        name: 'Skill & Memory Reviewer',
        permissions: ['step.verify', 'view.query', 'org.request.route'],
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-svc',
        kind: 'service',
        name: 'Strategy Settler Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'view.query',
          'capability.use',
        ],
      });
      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Execution Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'step.verify',
          'org.request.route',
          'view.query',
          'capability.use',
          'memory.propose',
        ],
      });

      // 1. Register, evaluate, and activate TWO Skill capabilities through the public capability registry path:
      // (a) Allowed skill with non-empty scopeCeiling.allowedScopes matching 'strategy-demo'
      const skillInstructions =
        'ALWAYS include SKILL_MARKER_EXEC_BRIEFING and structure deliverables with 3 executive bullets.';
      const regAllowedSkill = await registerCapabilityVersion(bus, {
        companyId: co.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'b3b-skill-reg-allowed',
        slug: 'skill.executive_briefing',
        kind: 'Skill',
        description: 'Executive briefing formatting skill',
        contentHash: sha256Hex(skillInstructions),
        scopeCeiling: {
          allowedScopes: ['strategy-demo'],
        },
        spec: {
          instructions: skillInstructions,
          scopes: ['strategy-demo'],
        },
        worstCaseCostMicroUsd: microUsd(0n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: co.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b3b-skill-eval-allowed',
        capabilityVersionId: regAllowedSkill.result.version.versionId,
        datasetRef: 'holdout:skill-briefing',
        datasetHash: sha256Hex('ds:skill-briefing'),
        rubricHash: sha256Hex('rubric:skill-briefing'),
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 5,
          observedPasses: 5,
          unknownCount: 0,
          p95LatencyMs: 10,
          avgCostMicroUsd: microUsd(0n),
        },
      });
      await publishCapability(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-pub-allowed',
        capabilityId: regAllowedSkill.result.capability.capabilityId,
        capabilityVersionId: regAllowedSkill.result.version.versionId,
        targetStatus: 'ACTIVE',
        reason: 'Activate executive briefing skill',
      });

      // (b) Denied-all skill with empty scopeCeiling.allowedScopes: [] (even though spec.scopes hints 'strategy-demo'!)
      const deniedSkillInstructions =
        'FORBIDDEN_EMPTY_CEILING_SKILL_MARKER must NEVER be injected into L5 context.';
      const regDeniedSkill = await registerCapabilityVersion(bus, {
        companyId: co.companyId,
        actorPrincipalId: producer.result.principalId,
        idempotencyKey: 'b3b-skill-reg-denied',
        slug: 'skill.empty_ceiling_denied',
        kind: 'Skill',
        description: 'Skill locked down with empty allowedScopes ceiling',
        contentHash: sha256Hex(deniedSkillInstructions),
        scopeCeiling: {
          allowedScopes: [],
        },
        spec: {
          instructions: deniedSkillInstructions,
          scopes: ['strategy-demo', 'zero-rounds-demo'],
        },
        worstCaseCostMicroUsd: microUsd(0n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: co.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'b3b-skill-eval-denied',
        capabilityVersionId: regDeniedSkill.result.version.versionId,
        datasetRef: 'holdout:skill-denied',
        datasetHash: sha256Hex('ds:skill-denied'),
        rubricHash: sha256Hex('rubric:skill-denied'),
        verdict: 'PASS',
        profileMetrics: {
          sampleSize: 5,
          observedPasses: 5,
          unknownCount: 0,
          p95LatencyMs: 10,
          avgCostMicroUsd: microUsd(0n),
        },
      });
      await publishCapability(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-pub-denied',
        capabilityId: regDeniedSkill.result.capability.capabilityId,
        capabilityVersionId: regDeniedSkill.result.version.versionId,
        targetStatus: 'ACTIVE',
        reason: 'Activate empty-ceiling skill to verify runtime deny-all enforcement',
      });

      // 2. Seed 3 promoted company memories + 2 execution experiences authorized for both Founder and Worker
      const baseEmbeddingProvider = new DeterministicEmbeddingProvider();
      let embedCallCount = 0;
      const spyEmbeddingProvider: EmbeddingProviderPort = {
        describe: () => baseEmbeddingProvider.describe(),
        embed: async (req) => {
          embedCallCount += 1;
          return await baseEmbeddingProvider.embed(req);
        },
      };

      const seededMemories = [
        {
          factKey: 'fact.briefing.1',
          title: 'General Archive Note',
          contentText:
            'Legacy warehouse inventory count archival memo with zero overlap against briefing priorities and filler padding text to test budget.',
          sourceRef: 'doc:archive-1',
        },
        {
          factKey: 'fact.briefing.2',
          title: 'Executive Briefing Strategy Facts',
          contentText:
            'Generate executive briefing synthesize company facts into an executive briefing with revenue margin delta and verified metrics.',
          sourceRef: 'doc:briefing-2',
        },
        {
          factKey: 'fact.briefing.3',
          title: 'Board Governance Compliance Rubric',
          contentText:
            'Quarterly margin rubric delta and board governance compliance checkpoints required by acceptance criteria for executive review.',
          sourceRef: 'doc:briefing-3',
        },
      ] as const;

      for (let i = 0; i < seededMemories.length; i += 1) {
        const m = seededMemories[i]!;
        const memProp = await proposeMemory(bus, baseEmbeddingProvider, {
          companyId: co.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `b3b-mem-prop-${i + 1}`,
          scopeRef: 'company:public',
          factKey: m.factKey,
          purpose: 'company.general',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: m.title,
          contentText: m.contentText,
          sourceRef: m.sourceRef,
          validFromIso: '2025-01-01T00:00:00.000Z',
        });
        await verifyMemory(bus, {
          companyId: co.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: `b3b-mem-ver-${i + 1}`,
          memoryId: memProp.result.memory.memoryId,
          version: memProp.result.memory.version,
          verdict: 'PASS',
          notes: 'Verified fact',
        });
        await promoteMemory(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `b3b-mem-prom-${i + 1}`,
          memoryId: memProp.result.memory.memoryId,
        });
      }

      await recordExecutionExperience(bus, baseEmbeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'b3b-exp-seed-1',
        scopeRef: 'strategy-demo',
        purpose: 'execution_feedback',
        rightsRef: 'internal',
        outcomeKind: 'SUCCESS',
        summaryText:
          'Prior executive briefing step succeeded when synthesizing company facts with quarterly margin delta and governance rubric citations.',
        costMicroUsd: nonNegativeMicroUsd(150n),
        durationMs: 220,
      });
      await recordExecutionExperience(bus, baseEmbeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'b3b-exp-seed-2',
        scopeRef: 'strategy-demo',
        purpose: 'execution_feedback',
        rightsRef: 'internal',
        outcomeKind: 'FAILURE',
        summaryText:
          'Previous draft omitted board governance compliance checkpoints and failed acceptance review.',
        costMicroUsd: nonNegativeMicroUsd(180n),
        durationMs: 310,
      });

      // 3. Publicly register & activate TWO CognitiveStrategyRecords via @opc/evolution public APIs (ZERO raw SQL!)
      const zeroRoundsStrat = await seedAndActivateCognitiveStrategyPublic(bus, {
        companyId: co.companyId,
        founderPrincipalId: co.founderPrincipalId,
        runnerPrincipalId: worker.result.principalId,
        keyPrefix: 'b3b-cog-zero',
        name: 'b3b-zero-retrieval-rounds',
        domain: 'zero-rounds-demo',
        tier: 'T1',
        modelRef: 'cog-high-model',
        ragConfig: { maxRetrievalRounds: 0 },
        supportsReasoningEffort: false,
        reasoningEffort: 'none',
        verificationTier: 'rubric',
      });

      const canonicalStrat = await seedAndActivateCognitiveStrategyPublic(bus, {
        companyId: co.companyId,
        founderPrincipalId: co.founderPrincipalId,
        runnerPrincipalId: worker.result.principalId,
        keyPrefix: 'b3b-cog-canon',
        name: 'b3b-canonical-high-reasoning-rag',
        domain: 'strategy-demo',
        tier: 'T1',
        modelRef: 'cog-high-model',
        ragConfig: {
          rrfK: 10,
          maxRetrievalRounds: 2,
          useReranker: true,
          contextTokenBudget: 120,
        },
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        verificationTier: 'rubric',
      });

      // 4A. Prove maxRetrievalRounds: 0 executes 0 retrieval queries, injects 0 memory/experience blocks,
      // and empty-ceiling Skill does NOT slip in via general fallback when no allowed Skill matches!
      const zeroTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-zero-rag-task',
        title: 'Zero Retrieval Rounds Task',
        goal: 'Draft brief without RAG queries',
        businessScope: 'zero-rounds-demo',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Zero RAG step',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-zero-rag-rdy',
        taskId: zeroTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const zeroCapturedRequests: ModelInvokeRequest[] = [];
      let zeroEmbedCallsBeforeModel = -1;
      const zeroGateway = createSimpleModelGateway({
        modelId: 'cog-high-model',
        supportsReasoningEffort: true,
        onInvoke: (req) => {
          zeroEmbedCallsBeforeModel = embedCallCount;
          zeroCapturedRequests.push(req);
          return JSON.stringify({
            type: 'complete',
            summary: 'Zero-RAG completed',
            outputText: 'Zero retrieval rounds deliverable',
          });
        },
      });

      embedCallCount = 0;
      const zeroRuntime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        embeddingProvider: spyEmbeddingProvider,
        modelGateway: zeroGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });
      const zeroTick = await zeroRuntime.tick();
      expect(zeroTick.errors).toEqual([]);
      expect(zeroTick.executedSteps).toBe(1);
      expect(zeroCapturedRequests).toHaveLength(1);
      expect(zeroEmbedCallsBeforeModel).toBe(0);
      expect(zeroCapturedRequests[0]!.reasoningEffort).toBeUndefined();

      const zeroPromptText = zeroCapturedRequests[0]!.messages.map((m) => m.content).join('\n');
      expect(zeroPromptText).not.toContain('[AUTHORIZED_COMPANY_MEMORY]');
      expect(zeroPromptText).not.toContain('[ADVISORY_EXECUTION_EXPERIENCES]');
      expect(zeroPromptText).not.toContain('FORBIDDEN_EMPTY_CEILING_SKILL_MARKER');

      const zeroDiag = (
        await pool.query<{ readonly strategy_json: Record<string, unknown> }>(
          `SELECT strategy_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, zeroTask.result.steps[0]!.stepId],
        )
      ).rows[0]!.strategy_json;
      expect(zeroDiag['cognitiveApplied']).toBe(true);
      expect(zeroDiag['activeSkills']).toEqual({ count: 0, keys: [] });
      expect(zeroDiag['cognitiveStrategy']).toMatchObject({
        profileId: zeroRoundsStrat.strategyId,
        skippedZeroRetrievalRounds: true,
      });
      expect(zeroDiag['enterpriseMemory']).toMatchObject({
        status: 'SKIPPED_ZERO_RETRIEVAL_ROUNDS',
        skippedZeroRetrievalRounds: true,
        retrievedCount: 0,
        retrievalRoundsExecuted: 0,
        queriesExecuted: 0,
      });
      expect(zeroDiag['executionRag']).toMatchObject({
        status: 'SKIPPED_ZERO_RETRIEVAL_ROUNDS',
        skippedZeroRetrievalRounds: true,
        retrievedCount: 0,
        retrievalRoundsExecuted: 0,
        queriesExecuted: 0,
      });
      await zeroRuntime.stop();

      // 4B. Execute T1 task under canonical strategy ({ rrfK: 10, maxRetrievalRounds: 2, useReranker: true, contextTokenBudget: 120 },
      // reasoningEffort: 'high', verificationTier: 'rubric') with supportsReasoningEffort: true
      const capturedRequests: ModelInvokeRequest[] = [];
      let canonEmbedCallsBeforeModel = -1;
      const capturingGateway = createSimpleModelGateway({
        modelId: 'cog-high-model',
        supportsReasoningEffort: true,
        onInvoke: (req) => {
          canonEmbedCallsBeforeModel = embedCallCount;
          capturedRequests.push(req);
          return JSON.stringify({
            type: 'complete',
            summary: 'Executive briefing generated',
            outputText: 'SKILL_MARKER_EXEC_BRIEFING\n- Bullet 1\n- Bullet 2\n- Bullet 3',
          });
        },
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-cog-task',
        title: 'Generate Executive Briefing',
        goal: 'Synthesize company facts into an executive briefing',
        acceptanceCriteria: [
          'Include quarterly margin rubric delta and board governance compliance checkpoints',
        ],
        businessScope: 'strategy-demo',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Draft executive briefing',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-skill-cog-ready',
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const stepIdMain = task.result.steps[0]!.stepId;

      embedCallCount = 0;
      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        embeddingProvider: spyEmbeddingProvider,
        modelGateway: capturingGateway,
        mcpGateway,
        options: {
          enabled: true,
          autoStart: false,
        },
      });

      const tick = await runtime.tick();
      expect(tick.errors).toEqual([]);
      expect(tick.executedSteps).toBe(1);
      expect(capturedRequests).toHaveLength(1);
      expect(canonEmbedCallsBeforeModel).toBeGreaterThanOrEqual(4); // 2 rounds memory + 2 rounds execution RAG

      // (a) reasoningEffort: 'high' forwarded to ModelInvokeRequest when model supportsReasoningEffort: true
      expect(capturedRequests[0]!.reasoningEffort).toBe('high');

      // Verify captured prompt contents
      const fullPromptText = capturedRequests[0]!.messages.map((m) => m.content).join('\n');

      // (b) Allowed Skill loaded into L5 contextWorkingState['activeSkills']; empty-ceiling Skill DENIED!
      expect(fullPromptText).toContain('"activeSkills"');
      expect(fullPromptText).toContain('skill.executive_briefing');
      expect(fullPromptText).toContain('SKILL_MARKER_EXEC_BRIEFING');
      expect(fullPromptText).not.toContain('skill.empty_ceiling_denied');
      expect(fullPromptText).not.toContain('FORBIDDEN_EMPTY_CEILING_SKILL_MARKER');

      // (c) Skills are NEVER exposed as callable MCP tools
      const gatewayTools = await mcpGateway.listToolsForCompany(co.companyId);
      expect(gatewayTools.map((t) => t.name)).not.toContain('skill.executive_briefing');
      expect(gatewayTools.map((t) => t.name)).not.toContain('skill.empty_ceiling_denied');

      // (d) Shared contextTokenBudget (120 tokens via defaultEstimateTokens) enforced across BOTH Memory + Execution RAG combined!
      const diagStrategy = (
        await pool.query<{ readonly strategy_json: Record<string, unknown> }>(
          `SELECT strategy_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, stepIdMain],
        )
      ).rows[0]!.strategy_json;

      const extractedMainRag = extractRagBlocksFromRequest(capturedRequests[0]!);
      expect(extractedMainRag.memoryBlock).not.toBeNull();
      expect(extractedMainRag.experienceBlock).not.toBeNull();
      const actualMainMemTokens = defaultEstimateTokens(extractedMainRag.memoryBlock!);
      const actualMainExpTokens = defaultEstimateTokens(extractedMainRag.experienceBlock!);
      expect(actualMainMemTokens).toBeGreaterThan(0);
      expect(actualMainExpTokens).toBeGreaterThan(0);
      expect(actualMainMemTokens + actualMainExpTokens).toBeLessThanOrEqual(120);

      expect(diagStrategy['cognitiveApplied']).toBe(true);
      expect(diagStrategy['activeSkills']).toEqual({
        count: 1,
        keys: ['skill.executive_briefing'],
      });
      expect(diagStrategy['cognitiveStrategy']).toMatchObject({
        profileId: canonicalStrat.strategyId,
        reasoningEffort: 'high',
        reasoningEffortForwarded: 'high',
        verificationTier: 'rubric',
        combinedTokenBudget: 120,
        memoryTokensUsed: actualMainMemTokens,
        experienceTokensUsed: actualMainExpTokens,
        totalRagTokensUsed: actualMainMemTokens + actualMainExpTokens,
        ragConfigApplied: {
          rrfK: 10,
          maxRetrievalRounds: 2,
          effectiveRetrievalRounds: 2,
          useReranker: true,
          contextTokenBudget: 120,
          combinedTokenBudget: 120,
        },
      });
      expect(diagStrategy['enterpriseMemory']).toMatchObject({
        status: 'USED',
        retrievalRoundsExecuted: 2,
        rrfK: 10,
        reranked: true,
        combinedTokenBudget: 120,
        usedTokens: actualMainMemTokens,
      });
      expect(diagStrategy['executionRag']).toMatchObject({
        status: 'USED',
        retrievalRoundsExecuted: 2,
        rrfK: 10,
        reranked: true,
        combinedTokenBudget: 120,
        usedTokens: actualMainExpTokens,
      });

      const ragBudget = diagStrategy['ragContextBudget'] as {
        readonly combinedTokenBudget: number;
        readonly memoryTokensUsed: number;
        readonly experienceTokensUsed: number;
        readonly totalRagTokensUsed: number;
        readonly memoryChars: number;
        readonly experienceChars: number;
        readonly combinedChars: number;
      };
      expect(ragBudget.combinedTokenBudget).toBe(120);
      expect(ragBudget.memoryTokensUsed).toBe(actualMainMemTokens);
      expect(ragBudget.experienceTokensUsed).toBe(actualMainExpTokens);
      expect(ragBudget.totalRagTokensUsed).toBe(actualMainMemTokens + actualMainExpTokens);
      expect(ragBudget.totalRagTokensUsed).toBeLessThanOrEqual(120);
      expect(ragBudget.memoryChars + ragBudget.experienceChars).toBe(ragBudget.combinedChars);

      // Verify exact blocks present in prompt
      expect(fullPromptText).toContain('[AUTHORIZED_COMPANY_MEMORY]');
      expect(fullPromptText).toContain('[ADVISORY_EXECUTION_EXPERIENCES]');
      expect(fullPromptText).toContain('Executive Briefing Strategy Facts');

      // (e) verificationTier: 'rubric' routing -> step remains VERIFYING, result-linked P2 Attention item enqueued,
      // producer self-verification REJECTED by SoD, independent verifier completes via verifyStep!
      const stepRowBeforeVerify = (
        await pool.query<{ readonly status: string }>(
          `SELECT status FROM opc.step WHERE company_id = $1 AND id = $2`,
          [co.companyId, stepIdMain],
        )
      ).rows[0]!;
      expect(stepRowBeforeVerify.status).toBe('VERIFYING');

      const stepResultRow = (
        await pool.query<{ readonly id: string; readonly verdict: string }>(
          `SELECT id, verdict
           FROM opc.step_result
           WHERE company_id = $1 AND step_id = $2
           ORDER BY submitted_at DESC
           LIMIT 1`,
          [co.companyId, stepIdMain],
        )
      ).rows[0]!;
      expect(stepResultRow.verdict).toBe('PENDING');
      const stepResultId = stepResultRow.id;

      expect(diagStrategy['verificationRouting']).toMatchObject({
        verificationTier: 'rubric',
        stepResultId,
        requiresIndependentVerifier: true,
        verifierCommand: 'VerifyStep',
        autoVerifySuppressed: false,
      });

      const verAttnRows = (
        await pool.query<{
          readonly recipient_principal_id: string;
          readonly category: string;
          readonly priority: string;
          readonly dedup_key: string;
          readonly decision_ref: string | null;
          readonly evidence_json: Record<string, unknown>;
        }>(
          `SELECT recipient_principal_id, category, priority, dedup_key, decision_ref, evidence_json
           FROM opc.attention_item
           WHERE company_id = $1
             AND category = 'verification_handoff'
             AND decision_ref = $2`,
          [co.companyId, `step_result:${stepResultId}`],
        )
      ).rows;
      expect(verAttnRows).toHaveLength(1);
      expect(verAttnRows[0]!.recipient_principal_id).toBe(co.founderPrincipalId);
      expect(verAttnRows[0]!.priority).toBe('P2');
      expect(verAttnRows[0]!.dedup_key).toBe(`step-verify:${stepIdMain}:${stepResultId}`);
      expect(verAttnRows[0]!.evidence_json).toMatchObject({
        stepId: stepIdMain,
        taskId: task.result.taskId,
        stepResultId,
        verificationTier: 'rubric',
        verifierCommand: 'VerifyStep',
      });

      // Producer self-verification MUST be rejected by SoD!
      let selfVerifyError: unknown;
      try {
        await verifyStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: stepIdMain,
          verdict: 'PASS',
          expectedResultId: stepResultId,
          evidenceRef: 'rubric:self-attempt',
          idempotencyKey: 'b3b-self-verify-denied',
        });
      } catch (err: unknown) {
        selfVerifyError = err;
      }
      expect(selfVerifyError).toBeInstanceOf(OpcError);
      expect(['SEPARATION_OF_DUTIES_VIOLATION', 'FORBIDDEN']).toContain(
        (selfVerifyError as OpcError).code,
      );

      // Independent verifier completes step via verifyStep!
      const verified = await verifyStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: reviewer.result.principalId,
        stepId: stepIdMain,
        verdict: 'PASS',
        expectedResultId: stepResultId,
        evidenceRef: 'rubric:independent-pass',
        notes: 'Independent rubric check passed',
        idempotencyKey: 'b3b-independent-verify-pass',
      });
      expect(verified.result.stepStatus).toBe('SUCCEEDED');
      await runtime.stop();

      // 4C. Prove reasoningEffort is OMITTED when live model declares supportsReasoningEffort: false!
      const noEffortTask = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-no-effort-task',
        title: 'Generate Executive Briefing Without Reasoning Effort Support',
        goal: 'Synthesize company facts into an executive briefing',
        businessScope: 'strategy-demo',
        envelopeId: env.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            title: 'Draft executive briefing on non-reasoning model',
            executionTier: 'T1',
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-no-effort-rdy',
        taskId: noEffortTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const noEffortCaptured: ModelInvokeRequest[] = [];
      const noEffortGateway = createSimpleModelGateway({
        modelId: 'cog-high-model',
        supportsReasoningEffort: false,
        onInvoke: (req) => {
          noEffortCaptured.push(req);
          return JSON.stringify({
            type: 'complete',
            summary: 'Completed without reasoningEffort',
            outputText: 'SKILL_MARKER_EXEC_BRIEFING\n- Done',
          });
        },
      });
      const noEffortRuntime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        embeddingProvider: baseEmbeddingProvider,
        modelGateway: noEffortGateway,
        mcpGateway,
        options: { enabled: true, autoStart: false },
      });
      const noEffortTick = await noEffortRuntime.tick();
      expect(noEffortTick.errors).toEqual([]);
      expect(noEffortTick.executedSteps).toBe(1);
      expect(noEffortCaptured).toHaveLength(1);
      expect(noEffortCaptured[0]!.reasoningEffort).toBeUndefined();

      const noEffortDiag = (
        await pool.query<{ readonly strategy_json: Record<string, unknown> }>(
          `SELECT strategy_json
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [co.companyId, noEffortTask.result.steps[0]!.stepId],
        )
      ).rows[0]!.strategy_json;
      expect(noEffortDiag['cognitiveStrategy']).toMatchObject({
        profileId: canonicalStrat.strategyId,
        reasoningEffort: 'high',
        reasoningEffortForwarded: null,
      });
      await noEffortRuntime.stop();
    });
  }, 60_000);

  it('7) enforces shared RAG token budget via defaultEstimateTokens on multi-byte CJK memories/experiences, omits both at contextTokenBudget=0, and gates reasoningEffort per selected model in a mixed-model catalog (F-008)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f008-cjk-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();
      const embeddingProvider = new DeterministicEmbeddingProvider();

      const co = await bootstrapCompany(pool, {
        companyName: 'CJK Token Budget & Mixed Model Co',
        capMicroUsd: microUsd(40_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-f008-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f008-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(20_000_000n),
      });
      const reviewer = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f008-reviewer',
        kind: 'human',
        name: 'CJK Memory Reviewer',
        permissions: ['step.verify', 'view.query', 'org.request.route'],
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f008-svc',
        kind: 'service',
        name: 'F008 Settler Service',
        permissions: [
          'org.request.route',
          'usage.settle',
          'action.reconcile',
          'view.query',
          'capability.use',
        ],
      });
      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f008-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'F008 CJK Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'org.request.route',
          'view.query',
          'capability.use',
          'memory.propose',
        ],
      });

      // Seed multi-byte Chinese/CJK memories (~240+ CJK chars = ~240+ tokens each under defaultEstimateTokens,
      // which would silently overflow 120 tokens by 4x under a naive UTF-16 `120 * 4 = 480` char budget!)
      const cjkMemoryBody1 =
        '华东区季度经营复盘核心指标说明：毛利率提升与渠道留存率优化方案必须覆盖供应链履约时效、客户复购周期、现金流周转天数以及合规风控审计清单。'.repeat(
          4,
        );
      const cjkMemoryBody2 =
        '董事会治理预算约束细则：所有重点项目立项前均须完成成本收益测算、风险隔离评估、里程碑验收口径以及跨部门协作责任矩阵确认。'.repeat(
          4,
        );
      expect(defaultEstimateTokens(cjkMemoryBody1)).toBeGreaterThan(200);
      expect(defaultEstimateTokens(cjkMemoryBody2)).toBeGreaterThan(200);

      for (const [idx, mem] of [
        {
          factKey: 'fact.cjk.1',
          title: '季度经营复盘指标规范',
          contentText: cjkMemoryBody1,
          sourceRef: 'doc:cjk-mem-1',
        },
        {
          factKey: 'fact.cjk.2',
          title: '董事会预算治理细则',
          contentText: cjkMemoryBody2,
          sourceRef: 'doc:cjk-mem-2',
        },
      ].entries()) {
        const proposed = await proposeMemory(bus, embeddingProvider, {
          companyId: co.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `b3b-f008-mem-prop-${idx}`,
          scopeRef: 'company:public',
          factKey: mem.factKey,
          purpose: 'company.general',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: mem.title,
          contentText: mem.contentText,
          sourceRef: mem.sourceRef,
          validFromIso: '2025-01-01T00:00:00.000Z',
        });
        await verifyMemory(bus, {
          companyId: co.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: `b3b-f008-mem-ver-${idx}`,
          memoryId: proposed.result.memory.memoryId,
          version: proposed.result.memory.version,
          verdict: 'PASS',
          notes: 'CJK verified',
        });
        await promoteMemory(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `b3b-f008-mem-prom-${idx}`,
          memoryId: proposed.result.memory.memoryId,
        });
      }

      const cjkExperience1 =
        '历史执行复盘：华东区季度经营复盘报告在汇总供应链履约时效、客户复购周期与毛利率指标时，提前校验数据口径即可一次通过董事会验收审核。'.repeat(
          3,
        );
      const cjkExperience2 =
        '历史失败警示：上次季度经营复盘遗漏现金流周转天数与合规风控审计清单，导致验收阶段退回返工。'.repeat(
          3,
        );
      expect(defaultEstimateTokens(cjkExperience1)).toBeGreaterThan(150);

      await recordExecutionExperience(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'b3b-f008-exp-1',
        scopeRef: 'cjk-budget-demo',
        purpose: 'execution_feedback',
        rightsRef: 'internal',
        outcomeKind: 'SUCCESS',
        summaryText: cjkExperience1,
        costMicroUsd: nonNegativeMicroUsd(120n),
        durationMs: 180,
      });
      await recordExecutionExperience(bus, embeddingProvider, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'b3b-f008-exp-2',
        scopeRef: 'cjk-budget-demo',
        purpose: 'execution_feedback',
        rightsRef: 'internal',
        outcomeKind: 'FAILURE',
        summaryText: cjkExperience2,
        costMicroUsd: nonNegativeMicroUsd(140n),
        durationMs: 210,
      });

      // Register & activate cognitive strategies targeting 3 distinct models in ONE mixed-model catalog
      const cjkBudgetStrat = await seedAndActivateCognitiveStrategyPublic(bus, {
        companyId: co.companyId,
        founderPrincipalId: co.founderPrincipalId,
        runnerPrincipalId: worker.result.principalId,
        keyPrefix: 'b3b-f008-cjk120',
        name: 'f008-cjk-120-reasoning',
        domain: 'cjk-budget-demo',
        tier: 'T1',
        modelRef: 'mixed-reasoning-model',
        ragConfig: {
          rrfK: 10,
          maxRetrievalRounds: 2,
          useReranker: true,
          contextTokenBudget: 120,
        },
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        verificationTier: 'T0',
      });

      const zeroBudgetStrat = await seedAndActivateCognitiveStrategyPublic(bus, {
        companyId: co.companyId,
        founderPrincipalId: co.founderPrincipalId,
        runnerPrincipalId: worker.result.principalId,
        keyPrefix: 'b3b-f008-zero',
        name: 'f008-zero-token-budget',
        domain: 'cjk-zero-budget-demo',
        tier: 'T1',
        modelRef: 'mixed-reasoning-model',
        ragConfig: {
          maxRetrievalRounds: 2,
          contextTokenBudget: 0,
        },
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        verificationTier: 'T0',
      });

      const ordinaryModelStrat = await seedAndActivateCognitiveStrategyPublic(bus, {
        companyId: co.companyId,
        founderPrincipalId: co.founderPrincipalId,
        runnerPrincipalId: worker.result.principalId,
        keyPrefix: 'b3b-f008-ord',
        name: 'f008-mixed-ordinary-model',
        domain: 'mixed-ordinary-demo',
        tier: 'T1',
        modelRef: 'mixed-ordinary-model',
        ragConfig: {
          maxRetrievalRounds: 1,
          contextTokenBudget: 120,
        },
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        verificationTier: 'T0',
      });

      const omittedFlagStrat = await seedAndActivateCognitiveStrategyPublic(bus, {
        companyId: co.companyId,
        founderPrincipalId: co.founderPrincipalId,
        runnerPrincipalId: worker.result.principalId,
        keyPrefix: 'b3b-f008-omit',
        name: 'f008-mixed-omitted-flag-model',
        domain: 'mixed-omitted-demo',
        tier: 'T1',
        modelRef: 'mixed-omitted-model',
        ragConfig: {
          maxRetrievalRounds: 1,
          contextTokenBudget: 120,
        },
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        verificationTier: 'T0',
      });

      // Mixed-model gateway: describe() is the reasoning model (supportsReasoningEffort: true),
      // while listModels() ALSO includes an ordinary model (false) and an omitted-flag model (undefined).
      const reasoningModelCaps: ModelCapabilities = {
        providerId: 'mock-mixed',
        modelId: 'mixed-reasoning-model',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        supportsReasoningEffort: true,
        maxContextTokens: 64_000,
        maxOutputTokens: 4_096,
      };
      const ordinaryModelCaps: ModelCapabilities = {
        providerId: 'mock-mixed',
        modelId: 'mixed-ordinary-model',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        supportsReasoningEffort: false,
        maxContextTokens: 64_000,
        maxOutputTokens: 4_096,
      };
      const omittedModelCaps: ModelCapabilities = {
        providerId: 'mock-mixed',
        modelId: 'mixed-omitted-model',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        maxContextTokens: 64_000,
        maxOutputTokens: 4_096,
      };

      const capturedByStepId = new Map<string, ModelInvokeRequest>();
      const mixedGateway: ModelGatewayPort = {
        describe: () => reasoningModelCaps,
        listModels: () => [reasoningModelCaps, ordinaryModelCaps, omittedModelCaps],
        async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
          const sid = String(req.metadata?.['stepId'] ?? '');
          capturedByStepId.set(sid, req);
          const text = JSON.stringify({
            type: 'complete',
            summary: `Completed on ${req.model ?? 'default'}`,
            outputText: 'CJK & mixed model deliverable',
          });
          yield { type: 'chunk', delta: text, index: 0 };
          yield {
            type: 'done',
            fullText: text,
            finishReason: 'stop',
            usage: {
              inputTokens: 40,
              outputTokens: 20,
              costMicroUsd: nonNegativeMicroUsd(100n),
            },
            usageReported: true,
          };
        },
      };

      const createAndReadyTask = async (
        key: string,
        title: string,
        goal: string,
        businessScope: string,
      ): Promise<StepId> => {
        const t = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-task`,
          title,
          goal,
          businessScope,
          envelopeId: env.result.envelopeId,
          steps: [
            {
              stepKey: 's1',
              title: `${title} step`,
              executionTier: 'T1',
              assignedPrincipalId: worker.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-rdy`,
          taskId: t.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        return t.result.steps[0]!.stepId;
      };

      const cjkStepId = await createAndReadyTask(
        'b3b-f008-t-cjk',
        '华东区季度经营复盘报告',
        '汇总毛利率提升、供应链履约时效与董事会预算治理指标',
        'cjk-budget-demo',
      );
      const zeroBudgetStepId = await createAndReadyTask(
        'b3b-f008-t-zero',
        '零上下文预算任务',
        '验证 contextTokenBudget=0 省略记忆与经验块',
        'cjk-zero-budget-demo',
      );
      const ordinaryStepId = await createAndReadyTask(
        'b3b-f008-t-ord',
        '普通模型推理参数过滤任务',
        '验证普通模型不转发 reasoningEffort',
        'mixed-ordinary-demo',
      );
      const omittedStepId = await createAndReadyTask(
        'b3b-f008-t-omit',
        '默认未声明推理能力模型任务',
        '验证未声明 supportsReasoningEffort 时不转发 reasoningEffort',
        'mixed-omitted-demo',
      );

      const runtime = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        embeddingProvider,
        modelGateway: mixedGateway,
        mcpGateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 8,
          maxConcurrentSteps: 2,
        },
      });

      const tick = await runtime.tick();
      expect(tick.errors).toEqual([]);
      expect(tick.executedSteps).toBe(4);
      await runtime.stop();

      const loadDiag = async (stepId: StepId): Promise<Record<string, unknown>> =>
        (
          await pool.query<{ readonly strategy_json: Record<string, unknown> }>(
            `SELECT strategy_json
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [co.companyId, stepId],
          )
        ).rows[0]!.strategy_json;

      // (1) CJK shared token budget (120 tokens) strictly enforced by defaultEstimateTokens (UTF-8), NOT 480 chars!
      const cjkReq = capturedByStepId.get(cjkStepId)!;
      expect(cjkReq).toBeDefined();
      expect(cjkReq.model).toBe('mixed-reasoning-model');
      expect(cjkReq.reasoningEffort).toBe('high');

      const cjkBlocks = extractRagBlocksFromRequest(cjkReq);
      expect(cjkBlocks.memoryBlock).not.toBeNull();
      expect(cjkBlocks.experienceBlock).not.toBeNull();
      expect(/[\u4e00-\u9fff]/.test(cjkBlocks.memoryBlock!)).toBe(true);
      expect(/[\u4e00-\u9fff]/.test(cjkBlocks.experienceBlock!)).toBe(true);

      const cjkMemTokens = defaultEstimateTokens(cjkBlocks.memoryBlock!);
      const cjkExpTokens = defaultEstimateTokens(cjkBlocks.experienceBlock!);
      expect(cjkMemTokens).toBeGreaterThan(0);
      expect(cjkExpTokens).toBeGreaterThan(0);
      expect(cjkMemTokens + cjkExpTokens).toBeLessThanOrEqual(120);
      // Confirm multi-byte CJK blocks were bounded by token budget (~<=120 tokens), far below 480 UTF-16 chars
      expect(cjkBlocks.memoryBlock!.length + cjkBlocks.experienceBlock!.length).toBeLessThan(260);

      const cjkDiag = await loadDiag(cjkStepId);
      expect(cjkDiag['cognitiveStrategy']).toMatchObject({
        profileId: cjkBudgetStrat.strategyId,
        reasoningEffort: 'high',
        reasoningEffortForwarded: 'high',
        combinedTokenBudget: 120,
        memoryTokensUsed: cjkMemTokens,
        experienceTokensUsed: cjkExpTokens,
        totalRagTokensUsed: cjkMemTokens + cjkExpTokens,
      });

      // (2) contextTokenBudget === 0 omits BOTH Enterprise Memory and Execution RAG blocks (0 tokens)
      const zeroReq = capturedByStepId.get(zeroBudgetStepId)!;
      expect(zeroReq).toBeDefined();
      const zeroBlocks = extractRagBlocksFromRequest(zeroReq);
      expect(zeroBlocks.memoryBlock).toBeNull();
      expect(zeroBlocks.experienceBlock).toBeNull();
      const zeroDiag = await loadDiag(zeroBudgetStepId);
      expect(zeroDiag['cognitiveStrategy']).toMatchObject({
        profileId: zeroBudgetStrat.strategyId,
        combinedTokenBudget: 0,
        memoryTokensUsed: 0,
        experienceTokensUsed: 0,
        totalRagTokensUsed: 0,
      });

      // (3) Ordinary model (supportsReasoningEffort: false) in mixed catalog MUST NOT receive reasoningEffort
      const ordReq = capturedByStepId.get(ordinaryStepId)!;
      expect(ordReq).toBeDefined();
      expect(ordReq.model).toBe('mixed-ordinary-model');
      expect(ordReq.reasoningEffort).toBeUndefined();
      const ordDiag = await loadDiag(ordinaryStepId);
      expect(ordDiag['cognitiveStrategy']).toMatchObject({
        profileId: ordinaryModelStrat.strategyId,
        reasoningEffort: 'high',
        reasoningEffortForwarded: null,
      });

      // (4) Omitted-flag model (supportsReasoningEffort: undefined) in mixed catalog MUST NOT inherit true from describe()
      const omitReq = capturedByStepId.get(omittedStepId)!;
      expect(omitReq).toBeDefined();
      expect(omitReq.model).toBe('mixed-omitted-model');
      expect(omitReq.reasoningEffort).toBeUndefined();
      const omitDiag = await loadDiag(omittedStepId);
      expect(omitDiag['cognitiveStrategy']).toMatchObject({
        profileId: omittedFlagStrat.strategyId,
        reasoningEffort: 'high',
        reasoningEffortForwarded: null,
      });
    });
  }, 60_000);

  it('8) resolves Founder Attention recipients strictly from authoritative BootstrapCompany receipt or validated explicit attentionRecipientByCompany and fails closed when inactive (F-010)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f010-founder-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Authoritative Founder Recipient Co',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-f010-boot',
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f010-svc',
        kind: 'service',
        name: 'F010 Governance Service',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f010-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'F010 Worker',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      });
      // Second active human who holds `company.stop`!
      const secondHuman = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f010-human2',
        kind: 'human',
        name: 'Second Human Holding company.stop',
        permissions: ['company.stop', 'org.request.route', 'view.query'],
      });

      // Revoke `company.stop` from the bootstrap Founder while keeping the Founder active!
      await pool.query(
        `UPDATE opc.grant_record
         SET revoked_at = clock_timestamp()
         WHERE company_id = $1
           AND principal_id = $2
           AND permission = 'company.stop'`,
        [co.companyId, co.founderPrincipalId],
      );

      const zeroEnv = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f010-zero-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(0n),
      });

      const createBlockedTask = async (key: string): Promise<StepId> => {
        const t = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-task`,
          title: `Blocked Attention Task ${key}`,
          envelopeId: zeroEnv.result.envelopeId,
          steps: [
            {
              stepKey: 's1',
              title: `Blocked step ${key}`,
              executionTier: 'T1',
              assignedPrincipalId: worker.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-rdy`,
          taskId: t.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        return t.result.steps[0]!.stepId;
      };

      const dummyGateway = createSimpleModelGateway({ modelId: 'f010-model' });

      // Phase A: Even with company.stop revoked from Bootstrap Founder and held by secondHuman,
      // attention MUST still route strictly to the authoritative BootstrapCompany Founder!
      const stepA = await createBlockedTask('b3b-f010-a');
      const runtimeDefault = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: dummyGateway,
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
        },
      });
      const tickA = await runtimeDefault.tick();
      expect(tickA.errors).toEqual([]);
      expect(tickA.enqueuedAttentionItems).toBe(1);

      const attnAfterA = (
        await pool.query<{ readonly recipient_principal_id: string; readonly decision_ref: string | null }>(
          `SELECT recipient_principal_id, decision_ref
           FROM opc.attention_item
           WHERE company_id = $1
           ORDER BY created_at ASC`,
          [co.companyId],
        )
      ).rows;
      expect(attnAfterA).toHaveLength(1);
      expect(attnAfterA[0]!.recipient_principal_id).toBe(co.founderPrincipalId);
      expect(attnAfterA[0]!.decision_ref).toBe(`step:${stepA}:v1`);

      // Phase B: Deactivate the Bootstrap Founder -> MUST fail closed (ZERO items routed to secondHuman!)
      const stepB = await createBlockedTask('b3b-f010-b');
      await pool.query(
        `UPDATE opc.principal
         SET active = false
         WHERE company_id = $1 AND id = $2`,
        [co.companyId, co.founderPrincipalId],
      );

      const tickB = await runtimeDefault.tick();
      expect(tickB.errors).toEqual([]);
      expect(tickB.enqueuedAttentionItems).toBe(0);
      const secondHumanCountAfterB = Number(
        (
          await pool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.attention_item
             WHERE company_id = $1 AND recipient_principal_id = $2`,
            [co.companyId, secondHuman.result.principalId],
          )
        ).rows[0]!.cnt,
      );
      expect(secondHumanCountAfterB).toBe(0);
      await runtimeDefault.stop();

      // Phase C: Explicit authorized replacement via attentionRecipientByCompany routes strictly to validated active human!
      const runtimeReplaced = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: dummyGateway,
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
          attentionRecipientByCompany: {
            [co.companyId]: secondHuman.result.principalId,
          },
        },
      });
      const tickC = await runtimeReplaced.tick();
      expect(tickC.errors).toEqual([]);
      expect(tickC.enqueuedAttentionItems).toBe(2); // stepA + stepB under new recipient's idempotency/dedup scope

      const attnForReplacement = (
        await pool.query<{ readonly recipient_principal_id: string; readonly decision_ref: string | null }>(
          `SELECT recipient_principal_id, decision_ref
           FROM opc.attention_item
           WHERE company_id = $1 AND recipient_principal_id = $2
           ORDER BY created_at ASC`,
          [co.companyId, secondHuman.result.principalId],
        )
      ).rows;
      expect(attnForReplacement.some((r) => r.decision_ref === `step:${stepB}:v1`)).toBe(true);
      await runtimeReplaced.stop();

      // Phase D: Invalid explicit override (non-human agent) fails closed even if Bootstrap Founder is active again!
      await pool.query(
        `UPDATE opc.principal
         SET active = true
         WHERE company_id = $1 AND id = $2`,
        [co.companyId, co.founderPrincipalId],
      );
      const stepD = await createBlockedTask('b3b-f010-d');
      const runtimeInvalidOverride = new OpcServerBackgroundRuntime({
        pool,
        bus,
        artifactStore,
        modelGateway: dummyGateway,
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
          attentionRecipientByCompany: {
            [co.companyId]: worker.result.principalId,
          },
        },
      });
      const tickD = await runtimeInvalidOverride.tick();
      expect(tickD.errors).toEqual([]);
      expect(tickD.enqueuedAttentionItems).toBe(0);
      const stepDAttnCount = Number(
        (
          await pool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.attention_item
             WHERE company_id = $1 AND decision_ref = $2`,
            [co.companyId, `step:${stepD}:v1`],
          )
        ).rows[0]!.cnt,
      );
      expect(stepDAttnCount).toBe(0);
      await runtimeInvalidOverride.stop();
    });
  }, 60_000);

  it('9) isolates timer-launched housekeeping probe failures and lane rejections with zero unhandledRejection events, uncached probe retry, and independent step execution (F-011)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(tempRoot, `f011-timer-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Timer Lane Resilience Co',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3b-f011-boot',
      });
      const env = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f011-env',
        accountId: co.budgetAccountId,
        capMicroUsd: microUsd(15_000_000n),
      });
      await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f011-svc',
        kind: 'service',
        name: 'F011 Governance Service',
        permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: 'b3b-f011-worker',
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'F011 Worker',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      });

      const createReadyStep = async (key: string): Promise<StepId> => {
        const t = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-task`,
          title: `F011 Ready Task ${key}`,
          envelopeId: env.result.envelopeId,
          steps: [
            {
              stepKey: 's1',
              title: `Ready step ${key}`,
              executionTier: 'T1',
              assignedPrincipalId: worker.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-rdy`,
          taskId: t.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        return t.result.steps[0]!.stepId;
      };

      const createDueTimerWait = async (key: string): Promise<StepId> => {
        const t = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-wait-task`,
          title: `F011 Timer Wait Task ${key}`,
          envelopeId: env.result.envelopeId,
          steps: [
            {
              stepKey: 'w1',
              title: `Waiting step ${key}`,
              executionTier: 'T1',
              assignedPrincipalId: worker.result.principalId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `${key}-wait-rdy`,
          taskId: t.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        const sid = t.result.steps[0]!.stepId;
        const cl = await claimStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: sid,
          idempotencyKey: `${key}-wait-claim`,
        });
        await submitStepOutcome(bus, {
          kind: 'register_wait',
          companyId: co.companyId,
          actorPrincipalId: worker.result.principalId,
          taskId: t.result.taskId,
          stepId: sid,
          runId: cl.result.runId,
          leaseId: cl.result.leaseId,
          fencingEpoch: cl.result.fencingEpoch,
          idempotencyKey: `${key}-wait-reg`,
          anchorId: cl.result.anchorId,
          anchorSequence: cl.result.anchorSequence,
          waitKind: 'TIMER',
          deadlineMs: 50,
        });
        await new Promise((r) => setTimeout(r, 120));
        return sid;
      };

      const wrapPoolWithOneShotContinuityProbeFailure = (): {
        readonly wrappedPool: typeof pool;
        readonly getProbeAttempts: () => number;
      } => {
        let probeAttempts = 0;
        const wrappedPool = new Proxy(pool, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return (...args: unknown[]) => {
                const sql =
                  typeof args[0] === 'string'
                    ? args[0]
                    : typeof args[0] === 'object' &&
                        args[0] !== null &&
                        'text' in args[0] &&
                        typeof (args[0] as { readonly text?: unknown }).text === 'string'
                      ? (args[0] as { readonly text: string }).text
                      : '';
                if (sql.includes("to_regclass('opc.provider_continuity_plan')")) {
                  probeAttempts += 1;
                  if (probeAttempts === 1) {
                    return Promise.reject(new Error('transient_pg_continuity_probe_failure'));
                  }
                }
                return Reflect.apply(target.query, target, args);
              };
            }
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        return {
          wrappedPool,
          getProbeAttempts: () => probeAttempts,
        };
      };

      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandledRejection);

      try {
        // Part A: Direct tickHousekeeping() with uncached continuity probe failure does NOT reject
        // and does NOT cache a false negative — retries cleanly on the next tick!
        const directFault = wrapPoolWithOneShotContinuityProbeFailure();
        const directHkRuntime = new OpcServerBackgroundRuntime({
          pool: directFault.wrappedPool,
          bus,
          options: { enabled: true, autoStart: false },
        });
        const hkFailTick = await directHkRuntime.tickHousekeeping();
        expect(directFault.getProbeAttempts()).toBe(1);
        expect(hkFailTick.errors.some((e) => e.includes('continuity_table_probe'))).toBe(true);

        const directWaitStepId = await createDueTimerWait('b3b-f011-direct');
        const hkRetryTick = await directHkRuntime.tickHousekeeping();
        expect(directFault.getProbeAttempts()).toBe(2);
        expect(hkRetryTick.errors).toEqual([]);
        expect(hkRetryTick.wokenWaits).toBeGreaterThanOrEqual(1);
        const directWaitStatus = (
          await pool.query<{ readonly status: string }>(
            `SELECT status FROM opc.step WHERE company_id = $1 AND id = $2`,
            [co.companyId, directWaitStepId],
          )
        ).rows[0]!.status;
        expect(directWaitStatus).toBe('READY_TO_RESUME');
        await directHkRuntime.stop();

        // Mark directWaitStepId terminal so later runtimes don't re-run it
        await pool.query(
          `UPDATE opc.step SET status = 'SUCCEEDED' WHERE company_id = $1 AND id = $2`,
          [co.companyId, directWaitStepId],
        );

        // Part B: Timer-launched polling (pollIntervalMs: 50) when first automatic poll hits a transient
        // PG error on `to_regclass('opc.provider_continuity_plan')`:
        // 1) ZERO unhandledRejection events;
        // 2) Step lane executes READY step while housekeeping probe failed;
        // 3) Continuity probe is NOT cached on error (retried >= 2 times) and due wait is woken!
        const timerStepId = await createReadyStep('b3b-f011-timer-ready');
        const timerWaitStepId = await createDueTimerWait('b3b-f011-timer-wait');
        const timerFault = wrapPoolWithOneShotContinuityProbeFailure();
        const timerLaneErrors: Array<{ readonly lane: string; readonly error: unknown }> = [];
        const timerRuntime = new OpcServerBackgroundRuntime({
          pool: timerFault.wrappedPool,
          bus,
          artifactStore,
          modelGateway: createSimpleModelGateway({ modelId: 'f011-timer-model' }),
          options: {
            enabled: true,
            autoStart: false,
            pollIntervalMs: 50,
            onLaneError: (lane, error) => {
              timerLaneErrors.push({ lane, error });
            },
          },
        });
        try {
          timerRuntime.start();
          await waitForCondition(async () => {
            const rows = (
              await pool.query<{ readonly id: string; readonly status: string }>(
                `SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])`,
                [co.companyId, [timerStepId, timerWaitStepId]],
              )
            ).rows;
            const readyRow = rows.find((r) => r.id === timerStepId);
            const waitRow = rows.find((r) => r.id === timerWaitStepId);
            return (
              timerFault.getProbeAttempts() >= 2 &&
              (readyRow?.status === 'VERIFYING' || readyRow?.status === 'SUCCEEDED') &&
              (waitRow?.status === 'READY_TO_RESUME' ||
                waitRow?.status === 'VERIFYING' ||
                waitRow?.status === 'SUCCEEDED')
            );
          }, 10_000);
        } finally {
          await timerRuntime.stop();
        }
        expect(timerFault.getProbeAttempts()).toBeGreaterThanOrEqual(2);
        expect(unhandledRejections).toEqual([]);
        expect(timerLaneErrors).toEqual([]);

        // Part C: Even if an unexpected rejection escapes timer-launched tickHousekeeping(),
        // start()'s .catch() invokes onLaneError('housekeeping', err) with ZERO unhandledRejection,
        // keeps the independent steps lane executing READY steps, and recovers housekeeping on next poll!
        const escapedStepId = await createReadyStep('b3b-f011-escaped-ready');
        const escapedWaitStepId = await createDueTimerWait('b3b-f011-escaped-wait');
        const escapedLaneErrors: Array<{ readonly lane: 'housekeeping' | 'steps'; readonly message: string }> =
          [];
        const escapedRuntime = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway: createSimpleModelGateway({ modelId: 'f011-escaped-model' }),
          options: {
            enabled: true,
            autoStart: false,
            pollIntervalMs: 50,
            onLaneError: (lane, error) => {
              escapedLaneErrors.push({
                lane,
                message: error instanceof Error ? error.message : String(error),
              });
            },
          },
        });
        const realTickHousekeeping = escapedRuntime.tickHousekeeping.bind(escapedRuntime);
        let hkTimerCalls = 0;
        escapedRuntime.tickHousekeeping = async () => {
          hkTimerCalls += 1;
          if (hkTimerCalls === 1) {
            throw new Error('simulated_escaped_housekeeping_rejection');
          }
          return await realTickHousekeeping();
        };

        try {
          escapedRuntime.start();
          await waitForCondition(async () => {
            const rows = (
              await pool.query<{ readonly id: string; readonly status: string }>(
                `SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])`,
                [co.companyId, [escapedStepId, escapedWaitStepId]],
              )
            ).rows;
            const readyRow = rows.find((r) => r.id === escapedStepId);
            const waitRow = rows.find((r) => r.id === escapedWaitStepId);
            return (
              escapedLaneErrors.length >= 1 &&
              hkTimerCalls >= 2 &&
              (readyRow?.status === 'VERIFYING' || readyRow?.status === 'SUCCEEDED') &&
              (waitRow?.status === 'READY_TO_RESUME' ||
                waitRow?.status === 'VERIFYING' ||
                waitRow?.status === 'SUCCEEDED')
            );
          }, 10_000);
        } finally {
          await escapedRuntime.stop();
        }

        expect(escapedLaneErrors).toEqual([
          {
            lane: 'housekeeping',
            message: 'simulated_escaped_housekeeping_rejection',
          },
        ]);
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandledRejection);
      }
    });
  }, 60_000);
});
