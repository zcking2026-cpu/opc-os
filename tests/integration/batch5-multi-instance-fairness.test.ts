import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpcServerBackgroundRuntime } from '../../apps/server/src/background-runtime.js';
import {
  LocalArtifactStore,
  ManagedMcpGateway,
  type McpGatewayPort,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  answerClarificationRequest,
  approveAction,
  bootstrapCompany,
  claimStep,
  createPgPool,
  createPrincipal,
  createTask,
  openEnvelope,
  parkExpiredSetupClaim,
  pauseTask,
  reserveBudget,
  resumeTask,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { enqueueAttentionItem } from '../../packages/operations/src/index.js';
import { transitionAgentLifecycle } from '../../packages/org/src/index.js';
import type {
  ExecutionProfileCandidate,
  ExternalActionAdapterPort,
} from '../../packages/runtime/src/index.js';
import {
  OpcError,
  actionId as toActionId,
  approvalId as toApprovalId,
  leaseId as toLeaseId,
  microUsd,
  nonNegativeMicroUsd,
  runId as toRunId,
  stepId as toStepId,
  taskId as toTaskId,
  type CompanyId,
  type EnvelopeId,
  type PrincipalId,
  type StepId,
  type TaskId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

type PgPool = ReturnType<typeof createPgPool>;

const DEFAULT_QUOTA = {
  maxAgents: 16,
  maxRequests: 32,
  maxQueued: 64,
  maxWaitMs: 10_000,
};

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

/**
 * Synchronizes `partyCount` concurrent async callers so they enter the critical section
 * (e.g. `claimStep` or `reserveBudget`) simultaneously across independent PG pools.
 */
function createRaceBarrier(partyCount: number, timeoutMs = 5_000): () => Promise<void> {
  let arrived = 0;
  let released = false;
  const gate = createDeferred<void>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  return async () => {
    if (released) {
      return;
    }
    arrived += 1;
    if (arrived >= partyCount) {
      released = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      gate.resolve();
      return;
    }
    if (timer === null) {
      timer = setTimeout(() => {
        if (!released) {
          released = true;
          gate.resolve();
        }
      }, timeoutMs);
    }
    await gate.promise;
  };
}

function createBarrierMcpGateway(barrier: () => Promise<void>): McpGatewayPort {
  const base = new ManagedMcpGateway();
  return {
    listTools: async () => {
      const tools = await base.listTools();
      await barrier();
      return tools;
    },
    callTool: (req, signal) => base.callTool(req, signal),
  };
}

async function resolveIsolatedDbConnectionString(adminPool: PgPool): Promise<string> {
  const explicit = (adminPool as unknown as { options?: { connectionString?: unknown } }).options
    ?.connectionString;
  if (typeof explicit === 'string' && explicit.trim().length > 0) {
    return explicit;
  }
  const dbRes = await adminPool.query<{ readonly db: string }>('SELECT current_database() AS db');
  const dbName = dbRes.rows[0]?.db;
  if (dbName === undefined || dbName.trim().length === 0) {
    throw new Error('Failed to determine isolated test database name');
  }
  const baseUrl =
    process.env['OPC_ADMIN_DATABASE_URL'] ??
    process.env['OPC_DATABASE_URL'] ??
    'postgresql://opc:opc_dev_only@127.0.0.1:54329/postgres';
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

interface MultiInstanceDbContext {
  readonly adminPool: PgPool;
  readonly poolA: PgPool;
  readonly poolB: PgPool;
  readonly busA: CommandBus;
  readonly busB: CommandBus;
}

async function withMultiInstanceDb<T>(
  fn: (ctx: MultiInstanceDbContext) => Promise<T>,
): Promise<T> {
  return await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (adminPool) => {
    const connStr = await resolveIsolatedDbConnectionString(adminPool);
    const poolA = createPgPool(connStr);
    const poolB = createPgPool(connStr);
    const busA = new CommandBus(poolA);
    const busB = new CommandBus(poolB);
    try {
      return await fn({ adminPool, poolA, poolB, busA, busB });
    } finally {
      await Promise.all([
        poolA.end().catch(() => undefined),
        poolB.end().catch(() => undefined),
      ]);
    }
  });
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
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

function createMockModelGateway(opts: {
  readonly modelId?: string;
  readonly providerId?: string;
  readonly costMicroUsd?: bigint;
  readonly onInvoke?: (req: ModelInvokeRequest) => Promise<string> | string;
}): ModelGatewayPort {
  const caps: ModelCapabilities = {
    providerId: opts.providerId ?? 'mock-batch5',
    modelId: opts.modelId ?? 'mock-batch5-model',
    supportsStreaming: true,
    supportsToolCalls: true,
    supportsJsonMode: true,
    maxContextTokens: 64_000,
    maxOutputTokens: 4_096,
  };
  const cost = opts.costMicroUsd ?? 1_000n;
  return {
    describe: () => caps,
    listModels: () => [caps],
    async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
      const text =
        opts.onInvoke !== undefined
          ? await opts.onInvoke(req)
          : JSON.stringify({
              type: 'complete',
              summary: 'Completed cleanly',
              outputText: 'Batch 5E deliverable',
            });
      yield { type: 'chunk', delta: text, index: 0 };
      yield {
        type: 'done',
        fullText: text,
        finishReason: 'stop',
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          costMicroUsd: nonNegativeMicroUsd(cost),
        },
        usageReported: true,
      };
    },
  };
}

interface SeededTenant {
  readonly companyId: CompanyId;
  readonly founderPrincipalId: PrincipalId;
  readonly budgetAccountId: string;
  readonly envelopeId: EnvelopeId;
  readonly settlerPrincipalId: PrincipalId;
  readonly workerPrincipalId: PrincipalId;
}

async function seedTenant(
  pool: PgPool,
  bus: CommandBus,
  opts: {
    readonly tag: string;
    readonly companyName: string;
    readonly accountCapMicroUsd?: bigint;
    readonly envelopeCapMicroUsd?: bigint;
    readonly extraWorkerPermissions?: readonly string[];
  },
): Promise<SeededTenant> {
  const co = await bootstrapCompany(pool, {
    companyName: opts.companyName,
    founderName: `Founder ${opts.tag}`,
    capMicroUsd: microUsd(opts.accountCapMicroUsd ?? 50_000_000n),
    quotaPolicy: DEFAULT_QUOTA,
    idempotencyKey: `b5e-boot-${opts.tag}-${randomUUID()}`,
  });

  const env = await openEnvelope(bus, {
    companyId: co.companyId,
    actorPrincipalId: co.founderPrincipalId,
    idempotencyKey: `b5e-env-${opts.tag}-${randomUUID()}`,
    accountId: co.budgetAccountId,
    label: `Envelope ${opts.tag}`,
    capMicroUsd: microUsd(opts.envelopeCapMicroUsd ?? 10_000_000n),
  });

  const settler = await createPrincipal(bus, {
    companyId: co.companyId,
    actorPrincipalId: co.founderPrincipalId,
    idempotencyKey: `b5e-settler-${opts.tag}-${randomUUID()}`,
    kind: 'service',
    name: `Settler ${opts.tag}`,
    permissions: ['org.request.route', 'usage.settle', 'action.reconcile', 'view.query'],
  });

  const workerPerms = Array.from(
    new Set<string>([
      'step.claim',
      'step.result.submit',
      'org.request.route',
      'view.query',
      ...(opts.extraWorkerPermissions ?? []),
    ]),
  );
  const worker = await createPrincipal(bus, {
    companyId: co.companyId,
    actorPrincipalId: co.founderPrincipalId,
    idempotencyKey: `b5e-worker-${opts.tag}-${randomUUID()}`,
    kind: 'agent',
    agentLifecycle: 'ACTIVE',
    name: `Worker ${opts.tag}`,
    permissions: workerPerms,
  });

  await pool.query(
    `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
     VALUES ($1, $2, 'mock-batch5', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
    [co.companyId, randomUUID(), `mock-batch5:${co.companyId}:${opts.tag}`],
  );

  return {
    companyId: co.companyId,
    founderPrincipalId: co.founderPrincipalId,
    budgetAccountId: co.budgetAccountId,
    envelopeId: env.result.envelopeId,
    settlerPrincipalId: settler.result.principalId,
    workerPrincipalId: worker.result.principalId,
  };
}

async function createReadyT1Task(
  bus: CommandBus,
  opts: {
    readonly tenant: SeededTenant;
    readonly tag: string;
    readonly title?: string;
    readonly priority?: number;
    readonly assignedPrincipalId?: PrincipalId | null;
    readonly envelopeId?: EnvelopeId;
    readonly maxRetries?: number;
    readonly requiredRoleRef?: string | null;
    readonly capabilityRef?: string | null;
    readonly fallbackPolicy?: 'BLOCK' | 'REASSIGN_QUALIFIED';
  },
): Promise<{ readonly taskId: TaskId; readonly stepId: StepId }> {
  const task = await createTask(bus, {
    companyId: opts.tenant.companyId,
    actorPrincipalId: opts.tenant.founderPrincipalId,
    idempotencyKey: `b5e-task-${opts.tag}-${randomUUID()}`,
    title: opts.title ?? `Task ${opts.tag}`,
    priority: opts.priority ?? 50,
    envelopeId: opts.envelopeId ?? opts.tenant.envelopeId,
    steps: [
      {
        stepKey: 's1',
        title: `Step ${opts.tag}`,
        executionTier: 'T1',
        ...(opts.assignedPrincipalId !== null
          ? { assignedPrincipalId: opts.assignedPrincipalId ?? opts.tenant.workerPrincipalId }
          : {}),
        ...(opts.maxRetries !== undefined ? { maxRetries: opts.maxRetries } : {}),
        ...(opts.requiredRoleRef !== undefined ? { requiredRoleRef: opts.requiredRoleRef } : {}),
        ...(opts.capabilityRef !== undefined ? { capabilityRef: opts.capabilityRef } : {}),
        ...(opts.fallbackPolicy !== undefined ? { fallbackPolicy: opts.fallbackPolicy } : {}),
      },
    ],
  });
  await transitionTask(bus, {
    companyId: opts.tenant.companyId,
    actorPrincipalId: opts.tenant.founderPrincipalId,
    idempotencyKey: `b5e-ready-${opts.tag}-${randomUUID()}`,
    taskId: task.result.taskId,
    targetStatus: 'READY',
    expectedVersion: 1,
  });
  return {
    taskId: task.result.taskId,
    stepId: task.result.steps[0]!.stepId,
  };
}

describe('Batch 5E: Multi-Instance Runtime Safety & Multi-Tenant Fair Scheduling (PG16)', () => {
  let tempRoot = '';

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'opc-batch5e-multi-inst-'));
  });

  afterAll(async () => {
    if (tempRoot.length > 0) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('1) enforces single-winner step claim under concurrent multi-instance race (runtimeA vs runtimeB)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `race-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'race',
        companyName: 'Single Winner Race Co',
      });

      const task = await createReadyT1Task(busA, { tenant, tag: 'race-step-1' });

      let modelInvokeCalls = 0;
      const winningInstances: string[] = [];
      const barrier = createRaceBarrier(2);

      const gatewayA = createMockModelGateway({
        onInvoke: () => {
          modelInvokeCalls += 1;
          winningInstances.push('A');
          return JSON.stringify({
            type: 'complete',
            summary: 'Executed by instance A',
            outputText: 'Deliverable from runtimeA',
          });
        },
      });
      const gatewayB = createMockModelGateway({
        onInvoke: () => {
          modelInvokeCalls += 1;
          winningInstances.push('B');
          return JSON.stringify({
            type: 'complete',
            summary: 'Executed by instance B',
            outputText: 'Deliverable from runtimeB',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        mcpGateway: createBarrierMcpGateway(barrier),
        options: { enabled: true, autoStart: false, maxStepsPerTick: 2, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        mcpGateway: createBarrierMcpGateway(barrier),
        options: { enabled: true, autoStart: false, maxStepsPerTick: 2, maxConcurrentSteps: 1 },
      });

      const [resA, resB] = await Promise.all([runtimeA.tickSteps(), runtimeB.tickSteps()]);

      expect(resA.errors).toEqual([]);
      expect(resB.errors).toEqual([]);
      expect(resA.executedSteps + resB.executedSteps).toBe(1);
      expect(modelInvokeCalls).toBe(1);
      expect(winningInstances).toHaveLength(1);

      const runCountRes = await adminPool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.run WHERE company_id = $1 AND step_id = $2',
        [tenant.companyId, task.stepId],
      );
      expect(Number(runCountRes.rows[0]!.cnt)).toBe(1);

      const stepRow = (
        await adminPool.query<{
          readonly status: string;
          readonly epoch: string | number;
          readonly blocked_reason: string | null;
        }>(
          'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [tenant.companyId, task.stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('VERIFYING');
      expect(Number(stepRow.epoch)).toBe(1);
      expect(stepRow.blocked_reason).toBeNull();

      const resultCountRes = await adminPool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
        [tenant.companyId, task.stepId],
      );
      expect(Number(resultCountRes.rows[0]!.cnt)).toBe(1);

      await Promise.all([runtimeA.stop(), runtimeB.stop()]);
    });
  }, 60_000);

  it('2) enforces lease fencing (FENCING_EPOCH_STALE) when stalled runtimeA resumes after runtimeB reclaims & completes epoch 2', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `fencing-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'fencing',
        companyName: 'Lease Fencing Co',
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'fencing-step',
        maxRetries: 3,
      });

      const runtimeAInModel = createDeferred<void>();
      const releaseRuntimeA = createDeferred<void>();

      const gatewayA = createMockModelGateway({
        onInvoke: async () => {
          runtimeAInModel.resolve();
          await releaseRuntimeA.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'Stale output from epoch 1 runtimeA',
            outputText: 'STALE_RUNTIME_A_RESULT',
          });
        },
      });
      const gatewayB = createMockModelGateway({
        onInvoke: () =>
          JSON.stringify({
            type: 'complete',
            summary: 'Authoritative output from epoch 2 runtimeB',
            outputText: 'AUTHORITATIVE_RUNTIME_B_RESULT',
          }),
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      // Start runtimeA; it claims epoch 1 and stalls inside its model call
      const tickAPromise = runtimeA.tickSteps();
      await runtimeAInModel.promise;

      const epoch1Lease = (
        await adminPool.query<{
          readonly id: string;
          readonly run_id: string;
          readonly epoch: string | number;
          readonly active: boolean;
        }>(
          `SELECT id, run_id, epoch, active
           FROM opc.lease
           WHERE company_id = $1 AND step_id = $2 AND active = true`,
          [tenant.companyId, task.stepId],
        )
      ).rows[0]!;
      expect(Number(epoch1Lease.epoch)).toBe(1);
      expect(epoch1Lease.active).toBe(true);

      // Expire runtimeA's lease so runtimeB can reclaim under epoch 2
      await adminPool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '5 seconds'
         WHERE company_id = $1 AND id = $2`,
        [tenant.companyId, epoch1Lease.id],
      );

      // runtimeB reclaims under epoch 2 and completes cleanly
      const tickB = await runtimeB.tickSteps();
      expect(tickB.errors).toEqual([]);
      expect(tickB.executedSteps).toBe(1);

      const stepAfterB = (
        await adminPool.query<{ readonly status: string; readonly epoch: string | number }>(
          'SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
          [tenant.companyId, task.stepId],
        )
      ).rows[0]!;
      expect(stepAfterB.status).toBe('VERIFYING');
      expect(Number(stepAfterB.epoch)).toBe(2);

      // Direct verification that epoch 1 lease is rejected with FENCING_EPOCH_STALE by kernel
      await expect(
        submitStepOutcome(busA, {
          kind: 'submit_result',
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          stepId: task.stepId,
          runId: toRunId(epoch1Lease.run_id),
          leaseId: toLeaseId(epoch1Lease.id),
          fencingEpoch: 1,
          idempotencyKey: `stale-direct-submit:${randomUUID()}`,
          output: { summary: 'must be fenced' },
        }),
      ).rejects.toMatchObject({ code: 'FENCING_EPOCH_STALE' });

      // Release stalled runtimeA so its AgentHarness attempts to write under stale epoch 1
      releaseRuntimeA.resolve();
      const tickA = await tickAPromise;
      expect(tickA.executedSteps).toBe(0);
      expect(tickA.errors.length).toBeGreaterThanOrEqual(1);
      expect(tickA.errors.join(' ')).toMatch(/stale|fencing|FENCING_EPOCH_STALE/i);

      // Verify runtimeB's result remains the SOLE authoritative outcome and step is untouched
      const finalStep = (
        await adminPool.query<{
          readonly status: string;
          readonly epoch: string | number;
          readonly blocked_reason: string | null;
        }>(
          'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [tenant.companyId, task.stepId],
        )
      ).rows[0]!;
      expect(finalStep.status).toBe('VERIFYING');
      expect(Number(finalStep.epoch)).toBe(2);
      expect(finalStep.blocked_reason).toBeNull();

      const resultsRes = await adminPool.query<{
        readonly output_json: Record<string, unknown>;
      }>(
        'SELECT output_json FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
        [tenant.companyId, task.stepId],
      );
      expect(resultsRes.rows).toHaveLength(1);
      expect(JSON.stringify(resultsRes.rows[0]!.output_json)).toContain(
        'Authoritative output from epoch 2 runtimeB',
      );
      expect(JSON.stringify(resultsRes.rows[0]!.output_json)).not.toContain(
        'STALE_RUNTIME_A_RESULT',
      );

      const runsRes = await adminPool.query<{
        readonly attempt_no: number;
        readonly status: string;
      }>(
        `SELECT attempt_no, status
         FROM opc.run
         WHERE company_id = $1 AND step_id = $2
         ORDER BY attempt_no ASC`,
        [tenant.companyId, task.stepId],
      );
      expect(runsRes.rows).toEqual([
        { attempt_no: 1, status: 'LOST' },
        { attempt_no: 2, status: 'RUNNING' },
      ]);

      await Promise.all([runtimeA.stop(), runtimeB.stop()]);
    });
  }, 60_000);

  it('3) enforces StopCompany, agent suspension, and step.claim grant revocation immediately across multi-instance pool', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `stop-revoke-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      let modelCalls = 0;
      const gateway = createMockModelGateway({
        onInvoke: () => {
          modelCalls += 1;
          return JSON.stringify({
            type: 'complete',
            summary: 'Should never execute',
            outputText: 'Unexpected execution',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 4, maxConcurrentSteps: 2 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 4, maxConcurrentSteps: 2 },
      });

      // Part A: StopCompany blocks both runtimeA and runtimeB from claiming or executing
      const stoppedTenant = await seedTenant(adminPool, busA, {
        tag: 'stop',
        companyName: 'Emergency Stopped Co',
      });
      const stoppedTask1 = await createReadyT1Task(busA, {
        tenant: stoppedTenant,
        tag: 'stopped-1',
      });
      const stoppedTask2 = await createReadyT1Task(busB, {
        tenant: stoppedTenant,
        tag: 'stopped-2',
      });

      await stopCompany(busA, {
        companyId: stoppedTenant.companyId,
        actorPrincipalId: stoppedTenant.founderPrincipalId,
        idempotencyKey: `b5e-stop-co:${randomUUID()}`,
        reason: 'multi_instance_emergency_stop',
      });

      const [stopResA, stopResB] = await Promise.all([
        runtimeA.tickSteps(),
        runtimeB.tickSteps(),
      ]);
      expect(stopResA.errors).toEqual([]);
      expect(stopResB.errors).toEqual([]);
      expect(stopResA.executedSteps).toBe(0);
      expect(stopResB.executedSteps).toBe(0);
      expect(modelCalls).toBe(0);

      const stoppedRuns = await adminPool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.run WHERE company_id = $1',
        [stoppedTenant.companyId],
      );
      expect(Number(stoppedRuns.rows[0]!.cnt)).toBe(0);

      // Part B1: Suspending worker agent via transitionAgentLifecycle blocks both runtimes
      const suspendTenant = await seedTenant(adminPool, busA, {
        tag: 'suspend',
        companyName: 'Agent Suspended Co',
      });
      const suspendTask = await createReadyT1Task(busA, {
        tenant: suspendTenant,
        tag: 'suspended-worker-step',
      });

      await transitionAgentLifecycle(busB, {
        companyId: suspendTenant.companyId,
        actorPrincipalId: suspendTenant.founderPrincipalId,
        idempotencyKey: `b5e-suspend-agent:${randomUUID()}`,
        agentPrincipalId: suspendTenant.workerPrincipalId,
        targetLifecycle: 'SUSPENDED',
        reason: 'revoke_worker_across_pool',
      });

      const [suspResA, suspResB] = await Promise.all([
        runtimeA.tickSteps(),
        runtimeB.tickSteps(),
      ]);
      expect(suspResA.errors).toEqual([]);
      expect(suspResB.errors).toEqual([]);
      expect(suspResA.executedSteps).toBe(0);
      expect(suspResB.executedSteps).toBe(0);
      expect(modelCalls).toBe(0);

      const suspendedRuns = await adminPool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.run WHERE company_id = $1',
        [suspendTenant.companyId],
      );
      expect(Number(suspendedRuns.rows[0]!.cnt)).toBe(0);

      // Part B2: Revoking worker's step.claim grant blocks both runtimes
      const revokeTenant = await seedTenant(adminPool, busA, {
        tag: 'revoke',
        companyName: 'Grant Revoked Co',
      });
      const revokeTask = await createReadyT1Task(busA, {
        tenant: revokeTenant,
        tag: 'revoked-grant-step',
      });

      await adminPool.query(
        `UPDATE opc.grant_record
         SET revoked_at = clock_timestamp()
         WHERE company_id = $1
           AND principal_id = $2
           AND permission = 'step.claim'
           AND revoked_at IS NULL`,
        [revokeTenant.companyId, revokeTenant.workerPrincipalId],
      );

      const [revResA, revResB] = await Promise.all([
        runtimeA.tickSteps(),
        runtimeB.tickSteps(),
      ]);
      expect(revResA.errors).toEqual([]);
      expect(revResB.errors).toEqual([]);
      expect(revResA.executedSteps).toBe(0);
      expect(revResB.executedSteps).toBe(0);
      expect(modelCalls).toBe(0);

      const revokedRuns = await adminPool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.run WHERE company_id = $1',
        [revokeTenant.companyId],
      );
      expect(Number(revokedRuns.rows[0]!.cnt)).toBe(0);

      const allStillReady = await adminPool.query<{ readonly id: string; readonly status: string }>(
        'SELECT id, status FROM opc.step WHERE id = ANY($1::uuid[])',
        [[stoppedTask1.stepId, stoppedTask2.stepId, suspendTask.stepId, revokeTask.stepId]],
      );
      expect(allStillReady.rows).toHaveLength(4);
      for (const row of allStillReady.rows) {
        expect(row.status).toBe('READY');
      }

      await Promise.all([runtimeA.stop(), runtimeB.stop()]);
    });
  }, 60_000);

  it('4) creates zero duplicate budget reservations under concurrent race on a strictly 1-step envelope and preserves budget conservation', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `budget-race-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      // Envelope funded for strictly 1 step (cap = 100_000 micro-USD, profile min = 100_000 micro-USD)
      const ENVELOPE_CAP = 100_000n;
      const ACTUAL_CALL_COST = 40_000n;
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'budget-race',
        companyName: 'Exact Budget Race Co',
        envelopeCapMicroUsd: ENVELOPE_CAP,
      });

      const task = await createReadyT1Task(busA, { tenant, tag: 'exact-budget-step' });

      const exactProfile: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'exact-t1-profile',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(ENVELOPE_CAP),
        },
      ];

      let modelInvokeCalls = 0;
      const barrier = createRaceBarrier(2);
      const gateway = createMockModelGateway({
        costMicroUsd: ACTUAL_CALL_COST,
        onInvoke: () => {
          modelInvokeCalls += 1;
          return JSON.stringify({
            type: 'complete',
            summary: 'Settled within exact 1-step envelope',
            outputText: 'Budget-safe deliverable',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        mcpGateway: createBarrierMcpGateway(barrier),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfile,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        mcpGateway: createBarrierMcpGateway(barrier),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfile,
        },
      });

      const [resA, resB] = await Promise.all([runtimeA.tickSteps(), runtimeB.tickSteps()]);

      expect(resA.errors).toEqual([]);
      expect(resB.errors).toEqual([]);
      expect(resA.executedSteps + resB.executedSteps).toBe(1);
      expect(modelInvokeCalls).toBe(1);

      // Strictly 1 opc.reservation row created for the raced step (ZERO duplicate reservations!)
      const resvCountRes = await adminPool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.reservation WHERE company_id = $1 AND step_id = $2',
        [tenant.companyId, task.stepId],
      );
      expect(Number(resvCountRes.rows[0]!.cnt)).toBe(1);

      // ZERO false BUDGET_INSUFFICIENT diagnostics or attention items written by the losing instance
      const blockedDiagCount = await adminPool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.step_execution_diagnostic
         WHERE company_id = $1 AND step_id = $2 AND blocked_code IS NOT NULL`,
        [tenant.companyId, task.stepId],
      );
      expect(Number(blockedDiagCount.rows[0]!.cnt)).toBe(0);

      const attentionCount = await adminPool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.attention_item
         WHERE company_id = $1`,
        [tenant.companyId],
      );
      expect(Number(attentionCount.rows[0]!.cnt)).toBe(0);

      const stepRow = (
        await adminPool.query<{ readonly status: string; readonly blocked_reason: string | null }>(
          'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
          [tenant.companyId, task.stepId],
        )
      ).rows[0]!;
      expect(stepRow.status).toBe('VERIFYING');
      expect(stepRow.blocked_reason).toBeNull();

      // Strict budget conservation: free + held + spent === cap, held === 0, not frozen
      const envRow = (
        await adminPool.query<{
          readonly cap: string;
          readonly free: string;
          readonly held: string;
          readonly actual: string;
          readonly frozen: boolean;
        }>(
          'SELECT cap, free, held, actual, frozen FROM opc.envelope WHERE company_id = $1 AND id = $2',
          [tenant.companyId, tenant.envelopeId],
        )
      ).rows[0]!;
      const cap = BigInt(envRow.cap);
      const free = BigInt(envRow.free);
      const held = BigInt(envRow.held);
      const spent = BigInt(envRow.actual);
      expect(cap).toBe(ENVELOPE_CAP);
      expect(held).toBe(0n);
      expect(spent).toBe(ACTUAL_CALL_COST);
      expect(free).toBe(ENVELOPE_CAP - ACTUAL_CALL_COST);
      expect(free + held + spent).toBe(cap);
      expect(envRow.frozen).toBe(false);

      // Also prove safe post-claim cleanup when TWO distinct steps share a 1-step envelope and both pass preflight:
      // the step whose reserveBudget hits BUDGET_EXCEEDED MUST park cleanly in WAITING with lease released (NEVER stranded in RUNNING!).
      const sharedEnv = await openEnvelope(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.founderPrincipalId,
        idempotencyKey: `b5e-shared-1step-env:${randomUUID()}`,
        accountId: tenant.budgetAccountId,
        label: 'Shared 1-Step Envelope',
        capMicroUsd: microUsd(ENVELOPE_CAP),
      });
      const stepPairA = await createReadyT1Task(busA, {
        tenant,
        tag: 'pair-a',
        envelopeId: sharedEnv.result.envelopeId,
      });
      const stepPairB = await createReadyT1Task(busA, {
        tenant,
        tag: 'pair-b',
        envelopeId: sharedEnv.result.envelopeId,
      });

      // Hold the winning step inside invokeStream so its reservation stays HELD while the second step hits BUDGET_EXCEEDED
      const winnerEnteredModel = createDeferred<void>();
      const releaseWinnerModel = createDeferred<void>();
      const pairBarrier = createRaceBarrier(2);
      let pairModelCalls = 0;
      const pairGateway = createMockModelGateway({
        costMicroUsd: ACTUAL_CALL_COST,
        onInvoke: async () => {
          pairModelCalls += 1;
          winnerEnteredModel.resolve();
          await releaseWinnerModel.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'Pair winner completed',
            outputText: 'Winner done',
          });
        },
      });

      const pairRuntime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: pairGateway,
        mcpGateway: createBarrierMcpGateway(pairBarrier),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 2,
          profileCandidates: exactProfile,
        },
      });

      const pairTickPromise = pairRuntime.tickSteps();
      await winnerEnteredModel.promise;

      // Wait briefly for the second concurrent worker to hit BUDGET_EXCEEDED and park in WAITING
      await waitForCondition(async () => {
        const rows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenant.companyId, [stepPairA.stepId, stepPairB.stepId]],
          )
        ).rows;
        return rows.some((r) => r.status === 'WAITING');
      }, 10_000);

      releaseWinnerModel.resolve();
      const pairTick = await pairTickPromise;
      expect(pairTick.executedSteps).toBe(1);
      expect(pairModelCalls).toBe(1);

      const pairStepRows = (
        await adminPool.query<{ readonly id: string; readonly status: string }>(
          'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC',
          [tenant.companyId, [stepPairA.stepId, stepPairB.stepId]],
        )
      ).rows;
      const statuses = pairStepRows.map((r) => r.status).sort();
      expect(statuses).toEqual(['VERIFYING', 'WAITING']);

      const parkedStepId = pairStepRows.find((r) => r.status === 'WAITING')!.id;
      const activeLeasesOnParked = await adminPool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.lease
         WHERE company_id = $1 AND step_id = $2 AND active = true`,
        [tenant.companyId, parkedStepId],
      );
      expect(Number(activeLeasesOnParked.rows[0]!.cnt)).toBe(0);

      const pendingWaitOnParked = await adminPool.query<{
        readonly wait_kind: string;
        readonly state: string;
      }>(
        `SELECT wait_kind, state
         FROM opc.wait_registration
         WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
        [tenant.companyId, parkedStepId],
      );
      expect(pendingWaitOnParked.rows).toEqual([{ wait_kind: 'TIMER', state: 'PENDING' }]);

      await Promise.all([runtimeA.stop(), runtimeB.stop(), pairRuntime.stop()]);
    });
  }, 60_000);

  it('5) prevents multi-tenant starvation under single-tenant flood while preserving single-tenant anti-starvation aging', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `fairness-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      // Part A: Multi-tenant flood (Company A floods 8 high-priority tasks, Company B submits 2 lower-priority tasks)
      const companyA = await seedTenant(adminPool, busA, {
        tag: 'flood-a',
        companyName: 'Flooding Tenant A',
      });
      const companyB = await seedTenant(adminPool, busA, {
        tag: 'normal-b',
        companyName: 'Normal Tenant B',
      });

      const stepToTenant = new Map<string, 'A' | 'B'>();
      for (let i = 0; i < 8; i += 1) {
        const t = await createReadyT1Task(busA, {
          tenant: companyA,
          tag: `flood-a-${i}`,
          priority: 100,
        });
        stepToTenant.set(t.stepId, 'A');
      }
      for (let i = 0; i < 2; i += 1) {
        const t = await createReadyT1Task(busB, {
          tenant: companyB,
          tag: `normal-b-${i}`,
          priority: 50,
        });
        stepToTenant.set(t.stepId, 'B');
      }

      const executionOrder: Array<'A' | 'B'> = [];
      const gateway = createMockModelGateway({
        onInvoke: (req) => {
          const sid = String(req.metadata?.['stepId'] ?? '');
          const tenantLabel = stepToTenant.get(sid);
          if (tenantLabel !== undefined) {
            executionOrder.push(tenantLabel);
          }
          return JSON.stringify({
            type: 'complete',
            summary: `Done for tenant ${tenantLabel ?? 'unknown'}`,
            outputText: 'Fairness deliverable',
          });
        },
      });

      // Default enableMultiTenantFairness = true, bounded maxStepsPerTick: 2, maxConcurrentSteps: 1
      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
        },
      });

      // Tick 1 on runtimeA (2 steps): must interleave A rank 1 + B rank 1 instead of executing 2 of A!
      const tick1 = await runtimeA.tickSteps();
      expect(tick1.errors).toEqual([]);
      expect(tick1.executedSteps).toBe(2);
      expect(executionOrder.slice(0, 2)).toEqual(['A', 'B']);

      // Tick 2 on runtimeB (2 steps): must interleave A + B so BOTH of B's tasks finish within the first 4 executions!
      const tick2 = await runtimeB.tickSteps();
      expect(tick2.errors).toEqual([]);
      expect(tick2.executedSteps).toBe(2);
      expect(executionOrder.slice(2, 4)).toEqual(['A', 'B']);

      // Drain remaining 6 tasks of Company A across runtimeA & runtimeB
      let safetyTicks = 0;
      while (executionOrder.length < 10 && safetyTicks < 10) {
        safetyTicks += 1;
        const r = safetyTicks % 2 === 1 ? await runtimeA.tickSteps() : await runtimeB.tickSteps();
        expect(r.errors).toEqual([]);
      }
      expect(executionOrder).toHaveLength(10);
      const lastBIndex = executionOrder.lastIndexOf('B');
      const lastAIndex = executionOrder.lastIndexOf('A');
      expect(lastBIndex).toBeLessThan(4);
      expect(lastAIndex).toBe(9);

      // Also verify active-running fairness boost across instances:
      // While runtimeA is actively RUNNING a Company A step (active_A = 1),
      // runtimeB MUST pick Company B's task FIRST (fair_rank(B) = 0 + 1 = 1 < fair_rank(A) = 1 + 1 = 2)
      // even when Company B has MORE RECENT last_serviced AND lower priority (50 vs 100)!
      const busyTaskA1 = await createReadyT1Task(busA, {
        tenant: companyA,
        tag: 'busy-a-1',
        priority: 100,
      });
      const busyTaskA2 = await createReadyT1Task(busA, {
        tenant: companyA,
        tag: 'busy-a-2',
        priority: 100,
      });

      const aHoldingRunning = createDeferred<void>();
      const releaseAHolding = createDeferred<void>();
      const pickedByRuntimeB: string[] = [];

      const holdingGatewayA = createMockModelGateway({
        onInvoke: async () => {
          aHoldingRunning.resolve();
          await releaseAHolding.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'A holding slot done',
            outputText: 'A done',
          });
        },
      });
      const fastGatewayB = createMockModelGateway({
        onInvoke: (req) => {
          pickedByRuntimeB.push(String(req.metadata?.['stepId'] ?? ''));
          return JSON.stringify({
            type: 'complete',
            summary: 'B picked first while A is running',
            outputText: 'B done',
          });
        },
      });

      const holdingRuntimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: holdingGatewayA,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const observerRuntimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: fastGatewayB,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      // Start holdingRuntimeA on busyTaskA1 FIRST so Company A holds active_running = 1
      const holdPromise = holdingRuntimeA.tickSteps();
      await aHoldingRunning.promise;

      // Run one quick step on Company B so Company B's last_serviced_us is STRICTLY NEWER than Company A's,
      // proving active_running (fair_rank = 1 vs 2) alone beats both priority (100 vs 50) AND recency!
      const busyTaskB0 = await createReadyT1Task(busB, {
        tenant: companyB,
        tag: 'busy-b-0',
        priority: 50,
      });
      const tickB0 = await observerRuntimeB.tickSteps();
      expect(tickB0.errors).toEqual([]);
      expect(tickB0.executedSteps).toBe(1);
      expect(pickedByRuntimeB).toEqual([busyTaskB0.stepId]);

      const busyTaskB1 = await createReadyT1Task(busB, {
        tenant: companyB,
        tag: 'busy-b-1',
        priority: 50,
      });
      const tickWhileABusy = await observerRuntimeB.tickSteps();
      expect(tickWhileABusy.errors).toEqual([]);
      expect(tickWhileABusy.executedSteps).toBe(1);
      expect(pickedByRuntimeB).toEqual([busyTaskB0.stepId, busyTaskB1.stepId]);

      releaseAHolding.resolve();
      const holdRes = await holdPromise;
      expect(holdRes.errors).toEqual([]);
      expect(holdRes.executedSteps).toBe(1);

      // Drain remaining busyTaskA2 so no pending tasks interfere with Part B
      const drainA2 = await observerRuntimeB.tickSteps();
      expect(drainA2.errors).toEqual([]);
      expect(drainA2.executedSteps).toBe(1);
      expect([busyTaskA1.stepId, busyTaskA2.stepId]).toContain(pickedByRuntimeB[2]);

      // Part B: Verify single-tenant anti-starvation aging (priority=0 aged beats fresh priority=100) still holds
      const agingCo = await seedTenant(adminPool, busA, {
        tag: 'single-aging',
        companyName: 'Single Tenant Aging Co',
      });
      const agedLow = await createReadyT1Task(busA, {
        tenant: agingCo,
        tag: 'aged-low',
        priority: 0,
      });
      const freshHigh = await createReadyT1Task(busA, {
        tenant: agingCo,
        tag: 'fresh-high',
        priority: 100,
      });

      await adminPool.query(
        `UPDATE opc.step
         SET created_at = clock_timestamp() - interval '2 hours'
         WHERE company_id = $1 AND id = $2`,
        [agingCo.companyId, agedLow.stepId],
      );

      const agingOrder: string[] = [];
      const agingRuntime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            agingOrder.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'Aging check',
              outputText: 'Aging done',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          stepAgingIntervalSeconds: 60,
        },
      });

      const ageTick1 = await agingRuntime.tickSteps();
      expect(ageTick1.errors).toEqual([]);
      expect(ageTick1.executedSteps).toBe(1);
      expect(agingOrder).toEqual([agedLow.stepId]);

      const ageTick2 = await agingRuntime.tickSteps();
      expect(ageTick2.errors).toEqual([]);
      expect(ageTick2.executedSteps).toBe(1);
      expect(agingOrder).toEqual([agedLow.stepId, freshHigh.stepId]);

      await Promise.all([
        runtimeA.stop(),
        runtimeB.stop(),
        holdingRuntimeA.stop(),
        observerRuntimeB.stop(),
        agingRuntime.stop(),
      ]);
    });
  }, 60_000);

  it('6) isolates graceful instance exit: stop() awaits confirmed in-flight barrier drain on runtimeA while runtimeB drains subsequent tasks cleanly', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `graceful-exit-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'exit',
        companyName: 'Graceful Exit Isolation Co',
      });

      const laneErrorsA: unknown[] = [];
      const laneErrorsB: unknown[] = [];
      const executedByInstance = new Map<string, 'A' | 'B'>();
      const runtimeAInFlight = createDeferred<void>();
      const releaseRuntimeA = createDeferred<void>();
      let barrierUsed = false;

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: async (req) => {
            if (!barrierUsed) {
              barrierUsed = true;
              runtimeAInFlight.resolve();
              await releaseRuntimeA.promise;
            }
            executedByInstance.set(String(req.metadata?.['stepId'] ?? ''), 'A');
            return JSON.stringify({
              type: 'complete',
              summary: 'Done by A',
              outputText: 'A output',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          pollIntervalMs: 40,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 2,
          onLaneError: (_lane, err) => laneErrorsA.push(err),
        },
      });

      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: createMockModelGateway({
          onInvoke: async (req) => {
            await new Promise((r) => setTimeout(r, 15));
            executedByInstance.set(String(req.metadata?.['stepId'] ?? ''), 'B');
            return JSON.stringify({
              type: 'complete',
              summary: 'Done by B',
              outputText: 'B output',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          pollIntervalMs: 40,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 2,
          onLaneError: (_lane, err) => laneErrorsB.push(err),
        },
      });

      try {
        // Seed initial task and hold runtimeA at a confirmed in-flight barrier inside its mock model gateway
        const inFlightTask = await createReadyT1Task(busA, { tenant, tag: 'init-inflight-a' });
        runtimeA.start();
        expect(runtimeA.running).toBe(true);
        await runtimeAInFlight.promise;

        // Start runtimeB alongside runtimeA, then initiate graceful stop() on runtimeA while in-flight
        runtimeB.start();
        expect(runtimeB.running).toBe(true);

        let stopResolved = false;
        const stopPromise = runtimeA.stop().then(() => {
          stopResolved = true;
        });

        // Confirm stopPromise genuinely waits while runtimeA is in-flight at the barrier
        await new Promise((r) => setTimeout(r, 120));
        expect(stopResolved).toBe(false);

        // Release the barrier so runtimeA finishes its in-flight step and drains cleanly
        releaseRuntimeA.resolve();
        await stopPromise;
        expect(stopResolved).toBe(true);
        expect(runtimeA.running).toBe(false);
        expect(runtimeB.running).toBe(true);
        expect(executedByInstance.get(inFlightTask.stepId)).toBe('A');

        const drainedStep = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, inFlightTask.stepId],
          )
        ).rows[0]!;
        expect(drainedStep.status).toBe('VERIFYING');

        // Enqueue new tasks AFTER runtimeA has drained and exited; runtimeB must execute all of them cleanly
        const postStopTasks = [
          await createReadyT1Task(busB, { tenant, tag: 'post-stop-1' }),
          await createReadyT1Task(busB, { tenant, tag: 'post-stop-2' }),
          await createReadyT1Task(busB, { tenant, tag: 'post-stop-3' }),
        ];

        const allStepIds = [inFlightTask, ...postStopTasks].map((t) => t.stepId);
        await waitForCondition(async () => {
          const res = await adminPool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.step
             WHERE company_id = $1 AND id = ANY($2::uuid[]) AND status = 'VERIFYING'`,
            [tenant.companyId, allStepIds],
          );
          return Number(res.rows[0]!.cnt) === allStepIds.length;
        }, 15_000);

        for (const t of postStopTasks) {
          expect(executedByInstance.get(t.stepId)).toBe('B');
        }

        const stuckLeases = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.lease WHERE company_id = $1 AND active = true',
          [tenant.companyId],
        );
        expect(Number(stuckLeases.rows[0]!.cnt)).toBe(0);
        expect(laneErrorsA).toEqual([]);
        expect(laneErrorsB).toEqual([]);
      } finally {
        releaseRuntimeA.resolve();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('7) safely recovers a checkpointed task across instances after abrupt mid-flight crash without duplicating confirmed external side-effects or corrupting takeover result', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `checkpoint-recovery-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'cp-rec',
        companyName: 'Checkpoint Crash Recovery Co',
        extraWorkerPermissions: ['action.prepare', 'action.commit', 'action.reconcile'],
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'checkpoint-action-step',
        maxRetries: 3,
      });

      let externalCalls = 0;
      const receiptKey = `rcpt-b5e-${randomUUID()}`;
      const sharedActionAdapter: ExternalActionAdapterPort = {
        async dispatch(req) {
          externalCalls += 1;
          return {
            providerAccount: 'email-provider-prod',
            receiptKey,
            evidence: {
              capabilityRef: req.capabilityRef,
              businessKey: req.businessKey,
              dispatchNo: externalCalls,
            },
          };
        },
      };

      const actionDecisionJson = JSON.stringify({
        type: 'prepare_action',
        capabilityRef: 'email.send',
        businessKey: 'order-confirmation-42',
        params: { recipient: 'founder@example.com', orderId: 'ORD-42' },
        requiresApproval: true,
      });

      const runtimeASuspendedAfterCheckpoint = createDeferred<void>();
      const releaseSuspendedRuntimeA = createDeferred<void>();

      let runtimeAModelTurns = 0;
      const gatewayA = createMockModelGateway({
        onInvoke: async () => {
          runtimeAModelTurns += 1;
          if (runtimeAModelTurns === 1) {
            return actionDecisionJson;
          }
          // Turn 2 runs immediately AFTER the approved action has been dispatched, confirmed,
          // and checkpoint #2 committed (BEFORE AgentHarness/finally cleanup ever runs).
          // Hold runtimeA suspended in-flight while its lease expires and runtimeB takes over!
          runtimeASuspendedAfterCheckpoint.resolve();
          await releaseSuspendedRuntimeA.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'STALE_CRASHED_RUNTIME_A_COMPLETION',
            outputText: 'MUST_NEVER_CORRUPT_RUNTIME_B_DELIVERABLE',
          });
        },
      });

      let runtimeBModelTurns = 0;
      let runtimeBSawCheckpointEvidence = false;
      const gatewayB = createMockModelGateway({
        onInvoke: (req) => {
          runtimeBModelTurns += 1;
          const promptBlob = req.messages.map((m) => m.content).join('\n');
          if (promptBlob.includes(receiptKey)) {
            runtimeBSawCheckpointEvidence = true;
          }
          if (runtimeBModelTurns === 1) {
            // Even if the recovered model re-proposes the exact same external action,
            // AgentHarness MUST recognize the checkpointed SUCCEEDED action and NEVER dispatch twice!
            return actionDecisionJson;
          }
          return JSON.stringify({
            type: 'complete',
            summary: 'Recovered cleanly on runtimeB after runtimeA crash',
            outputText: `Order confirmation verified with receipt ${receiptKey}`,
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        actionAdapter: sharedActionAdapter,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        actionAdapter: sharedActionAdapter,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      try {
        // Step 1: runtimeA runs Turn 1, prepares approval-gated action, saves checkpoint #1, parks in WAITING
        const tickA1 = await runtimeA.tickSteps();
        expect(tickA1.errors).toEqual([]);
        expect(tickA1.executedSteps).toBe(1);
        expect(externalCalls).toBe(0);

        const pendingApproval = (
          await adminPool.query<{
            readonly approval_id: string;
            readonly action_intent_id: string;
            readonly params_hash: string;
          }>(
            `SELECT a.id AS approval_id, a.action_intent_id, ai.params_hash
             FROM opc.approval a
             JOIN opc.action_intent ai
               ON ai.company_id = a.company_id AND ai.id = a.action_intent_id
             WHERE a.company_id = $1 AND ai.step_id = $2
             ORDER BY a.created_at DESC
             LIMIT 1`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;

        // Step 2: Founder approves the external action; housekeeping wakes WAITING -> READY_TO_RESUME
        await approveAction(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `b5e-approve-action:${randomUUID()}`,
          approvalId: toApprovalId(pendingApproval.approval_id),
          actionIntentId: toActionId(pendingApproval.action_intent_id),
          expectedParamsHash: pendingApproval.params_hash,
        });

        const hkTick = await runtimeA.tickHousekeeping();
        expect(hkTick.errors).toEqual([]);
        expect(hkTick.wokenWaits).toBeGreaterThanOrEqual(1);

        // Step 3: runtimeA resumes, dispatches approved external action ONCE, commits checkpoint #2,
        // and freezes at the barrier BEFORE AgentHarness/finally cleanup ever runs!
        const tickA2Promise = runtimeA.tickSteps();
        await runtimeASuspendedAfterCheckpoint.promise;
        expect(externalCalls).toBe(1);

        // Verify checkpoint #2 is already committed and epoch 2 lease is still active while runtimeA is frozen
        const checkpointsRes = await adminPool.query<{ readonly seq_no: string }>(
          `SELECT seq_no::text
           FROM opc.checkpoint
           WHERE company_id = $1 AND step_id = $2
           ORDER BY seq_no ASC`,
          [tenant.companyId, task.stepId],
        );
        expect(checkpointsRes.rows.length).toBeGreaterThanOrEqual(2);

        const crashedLease = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(crashedLease.epoch)).toBe(2);

        // Step 4: Backdate/expire runtimeA's lease WHILE runtimeA is STILL suspended in-flight
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '5 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, crashedLease.id],
        );

        // Step 5: runtimeB reclaims under epoch 3, restores checkpoint, skips duplicate external dispatch, completes!
        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);
        expect(externalCalls).toBe(1);
        expect(runtimeBSawCheckpointEvidence).toBe(true);
        expect(runtimeBModelTurns).toBe(2);

        // Step 6: ONLY NOW release suspended runtimeA so its late fenced completion & finally cleanup run;
        // prove runtimeA is rejected with FENCING_EPOCH_STALE and CANNOT corrupt runtimeB's committed result!
        releaseSuspendedRuntimeA.resolve();
        const tickA2 = await tickA2Promise;
        expect(tickA2.executedSteps).toBe(0);
        expect(tickA2.errors.length).toBeGreaterThanOrEqual(1);
        expect(tickA2.errors.join(' ')).toMatch(/stale|fencing|FENCING_EPOCH_STALE/i);

        // External side-effect executed STRICTLY ONCE across crash, takeover, and late stale wakeup!
        expect(externalCalls).toBe(1);

        const recoveredStep = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(recoveredStep.status).toBe('VERIFYING');
        expect(Number(recoveredStep.epoch)).toBe(3);
        expect(recoveredStep.blocked_reason).toBeNull();

        const resultsRes = await adminPool.query<{
          readonly output_json: Record<string, unknown>;
        }>(
          'SELECT output_json FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
          [tenant.companyId, task.stepId],
        );
        expect(resultsRes.rows).toHaveLength(1);
        expect(JSON.stringify(resultsRes.rows[0]!.output_json)).toContain(
          'Recovered cleanly on runtimeB after runtimeA crash',
        );
        expect(JSON.stringify(resultsRes.rows[0]!.output_json)).not.toContain(
          'STALE_CRASHED_RUNTIME_A_COMPLETION',
        );

        const intentRow = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.action_intent WHERE company_id = $1 AND id = $2',
            [tenant.companyId, pendingApproval.action_intent_id],
          )
        ).rows[0]!;
        expect(intentRow.status).toBe('SUCCEEDED');

        const falseBlockedAttentionCount = await adminPool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.attention_item
           WHERE company_id = $1 AND category = 'step_blocked'`,
          [tenant.companyId],
        );
        expect(Number(falseBlockedAttentionCount.rows[0]!.cnt)).toBe(0);

        const latestRecoveredDiag = (
          await adminPool.query<{ readonly blocked_code: string | null }>(
            `SELECT blocked_code
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(latestRecoveredDiag.blocked_code).toBeNull();
      } finally {
        releaseSuspendedRuntimeA.resolve();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('8) enforces lease-fenced reserveBudget (F-002): stalled epoch-1 pre-claim fails FENCING_EPOCH_STALE with zero duplicate hold even on an ample envelope', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `fenced-reserve-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      // Ample envelope capable of holding TWO full step reservations (500_000 vs 100_000 each)
      const ENVELOPE_CAP = 500_000n;
      const STEP_MIN = 100_000n;
      const ACTUAL_COST = 40_000n;
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'fenced-resv',
        companyName: 'Lease Fenced Budget Reserve Co',
        envelopeCapMicroUsd: ENVELOPE_CAP,
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'fenced-resv-step',
        maxRetries: 3,
      });

      // Validate fail-closed partial pair rejection on reserveBudget
      await expect(
        reserveBudget(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.settlerPrincipalId,
          idempotencyKey: `partial-lease-only:${randomUUID()}`,
          envelopeId: tenant.envelopeId,
          amountMicroUsd: nonNegativeMicroUsd(STEP_MIN),
          principalId: tenant.workerPrincipalId,
          taskId: task.taskId,
          stepId: task.stepId,
          leaseId: toLeaseId(randomUUID()),
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      await expect(
        reserveBudget(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.settlerPrincipalId,
          idempotencyKey: `partial-epoch-only:${randomUUID()}`,
          envelopeId: tenant.envelopeId,
          amountMicroUsd: nonNegativeMicroUsd(STEP_MIN),
          principalId: tenant.workerPrincipalId,
          taskId: task.taskId,
          stepId: task.stepId,
          fencingEpoch: 1,
        }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

      const exactProfile: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'fenced-t1-profile',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(STEP_MIN),
        },
      ];

      const runtimeABeforeReserve = createDeferred<void>();
      const releaseRuntimeAReserve = createDeferred<void>();
      const origBusAExecute = busA.execute.bind(busA);
      let pausedFirstReserve = false;
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        if (
          !pausedFirstReserve &&
          cmd.command === 'RouteOrgRequest' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { action?: unknown }).action === 'reserve_budget'
        ) {
          pausedFirstReserve = true;
          runtimeABeforeReserve.resolve();
          await releaseRuntimeAReserve.promise;
        }
        return await origBusAExecute(cmd);
      });

      const gateway = createMockModelGateway({
        costMicroUsd: ACTUAL_COST,
        onInvoke: () =>
          JSON.stringify({
            type: 'complete',
            summary: 'Authoritative epoch-2 completion',
            outputText: 'Fenced reservation deliverable',
          }),
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfile,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfile,
        },
      });

      try {
        // runtimeA pre-claims epoch 1 and stalls RIGHT BEFORE calling reserveBudget
        const tickAPromise = runtimeA.tickSteps();
        await runtimeABeforeReserve.promise;

        const epoch1Lease = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(epoch1Lease.epoch)).toBe(1);

        // Expire epoch 1 lease so runtimeB reclaims epoch 2 & reserves on the ample envelope
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '5 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, epoch1Lease.id],
        );

        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        // Release stalled runtimeA: its epoch-1 reserveBudget MUST fail FENCING_EPOCH_STALE!
        releaseRuntimeAReserve.resolve();
        const tickA = await tickAPromise;
        expect(tickA.executedSteps).toBe(0);
        expect(tickA.errors.length).toBeGreaterThanOrEqual(1);
        expect(tickA.errors.join(' ')).toMatch(/active, matching worker lease|FENCING_EPOCH_STALE/i);

        // Direct kernel verification of FENCING_EPOCH_STALE for epoch-1 lease on ample envelope
        await expect(
          reserveBudget(busA, {
            companyId: tenant.companyId,
            actorPrincipalId: tenant.settlerPrincipalId,
            idempotencyKey: `direct-stale-reserve:${randomUUID()}`,
            envelopeId: tenant.envelopeId,
            amountMicroUsd: nonNegativeMicroUsd(STEP_MIN),
            principalId: tenant.workerPrincipalId,
            taskId: task.taskId,
            stepId: task.stepId,
            leaseId: toLeaseId(epoch1Lease.id),
            fencingEpoch: 1,
          }),
        ).rejects.toMatchObject({ code: 'FENCING_EPOCH_STALE' });

        // Total opc.reservation rows created is STRICTLY 1 (ZERO duplicate hold!)
        const resvCountRes = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.reservation WHERE company_id = $1 AND step_id = $2',
          [tenant.companyId, task.stepId],
        );
        expect(Number(resvCountRes.rows[0]!.cnt)).toBe(1);

        const envRow = (
          await adminPool.query<{
            readonly cap: string;
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT cap, free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(envRow.held)).toBe(0n);
        expect(BigInt(envRow.actual)).toBe(ACTUAL_COST);
        expect(BigInt(envRow.free)).toBe(ENVELOPE_CAP - ACTUAL_COST);
        expect(BigInt(envRow.free) + BigInt(envRow.held) + BigInt(envRow.actual)).toBe(
          ENVELOPE_CAP,
        );
      } finally {
        releaseRuntimeAReserve.resolve();
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('9) parks expired post-claim setup on a max_retries=0 step via parkExpiredSetupClaim so peer wakes & completes it, and no-ops when superseded (F-003)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `expired-setup-park-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'exp-setup',
        companyName: 'Expired Setup Park Co',
      });

      // maxRetries = 0 billable step: without fenced expired-setup parking, lease expiry would permanently wedge it!
      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'zero-retry-setup',
        maxRetries: 0,
      });

      const runtimeABeforeReserve = createDeferred<void>();
      const releaseRuntimeAReserve = createDeferred<void>();
      const origBusAExecute = busA.execute.bind(busA);
      let pausedFirstReserve = false;
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        if (
          !pausedFirstReserve &&
          cmd.command === 'RouteOrgRequest' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { action?: unknown }).action === 'reserve_budget'
        ) {
          pausedFirstReserve = true;
          runtimeABeforeReserve.resolve();
          await releaseRuntimeAReserve.promise;
        }
        return await origBusAExecute(cmd);
      });

      const gateway = createMockModelGateway({
        onInvoke: () =>
          JSON.stringify({
            type: 'complete',
            summary: 'Completed after expired setup recovery',
            outputText: 'Zero-retry step recovered cleanly',
          }),
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      try {
        const tickAPromise = runtimeA.tickSteps();
        await runtimeABeforeReserve.promise;

        const epoch1Info = (
          await adminPool.query<{
            readonly lease_id: string;
            readonly run_id: string;
            readonly epoch: string | number;
            readonly anchor_id: string;
            readonly anchor_sequence: string;
          }>(
            `SELECT
               l.id AS lease_id,
               l.run_id,
               l.epoch,
               wa.id AS anchor_id,
               wa.anchor_sequence::text AS anchor_sequence
             FROM opc.lease l
             JOIN opc.wait_anchor wa
               ON wa.company_id = l.company_id
              AND wa.lease_id = l.id
             WHERE l.company_id = $1
               AND l.step_id = $2
               AND l.active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(epoch1Info.epoch)).toBe(1);

        // Non-governance agent actor MUST be forbidden from invoking parkExpiredSetupClaim
        await expect(
          parkExpiredSetupClaim(busA, {
            companyId: tenant.companyId,
            actorPrincipalId: tenant.workerPrincipalId,
            idempotencyKey: `agent-forbidden-park:${randomUUID()}`,
            taskId: task.taskId,
            stepId: task.stepId,
            runId: toRunId(epoch1Info.run_id),
            leaseId: toLeaseId(epoch1Info.lease_id),
            workerPrincipalId: tenant.workerPrincipalId,
            fencingEpoch: 1,
            anchorId: epoch1Info.anchor_id,
            anchorSequence: epoch1Info.anchor_sequence,
            deadlineMs: 5_000,
          }),
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });

        // Force epoch 1 lease expiration BEFORE setup completes (reserveBudget will fail FENCING_EPOCH_STALE)
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '5 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, epoch1Info.lease_id],
        );

        releaseRuntimeAReserve.resolve();
        const tickA = await tickAPromise;
        expect(tickA.executedSteps).toBe(0);
        // No unresolved parkPreClaim error: finally cleanly fell back to parkExpiredSetupClaim
        expect(tickA.errors.some((e) => e.startsWith('parkPreClaim('))).toBe(false);

        // Verify step is cleanly parked in WAITING with 0 active leases and a PENDING TIMER wait
        const parkedStep = (
          await adminPool.query<{
            readonly status: string;
            readonly retry_count: number;
          }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(parkedStep.status).toBe('WAITING');
        expect(parkedStep.retry_count).toBe(0);

        const activeLeaseCount = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.lease WHERE company_id = $1 AND step_id = $2 AND active = true',
          [tenant.companyId, task.stepId],
        );
        expect(Number(activeLeaseCount.rows[0]!.cnt)).toBe(0);

        const pendingWaits = await adminPool.query<{
          readonly id: string;
          readonly wait_kind: string;
          readonly state: string;
        }>(
          `SELECT id, wait_kind, state
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
          [tenant.companyId, task.stepId],
        );
        expect(pendingWaits.rows).toHaveLength(1);
        expect(pendingWaits.rows[0]!.wait_kind).toBe('TIMER');
        expect(pendingWaits.rows[0]!.state).toBe('PENDING');

        // Backdate TIMER wait deadline so peer runtimeB wakes & resumes the max_retries=0 step to VERIFYING!
        await adminPool.query(
          `UPDATE opc.wait_registration
           SET deadline_at = clock_timestamp() - interval '1 second'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, pendingWaits.rows[0]!.id],
        );

        const hkB = await runtimeB.tickHousekeeping();
        expect(hkB.errors).toEqual([]);
        expect(hkB.wokenWaits).toBeGreaterThanOrEqual(1);

        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        const finalStep = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly retry_count: number;
          }>(
            'SELECT status, epoch, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalStep.status).toBe('VERIFYING');
        expect(Number(finalStep.epoch)).toBe(2);
        expect(finalStep.retry_count).toBe(0);

        // Prove parkExpiredSetupClaim is a safe no-op once the step has been superseded by epoch 2 / VERIFYING
        const noopRes = await parkExpiredSetupClaim(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.settlerPrincipalId,
          idempotencyKey: `noop-superseded-park:${randomUUID()}`,
          taskId: task.taskId,
          stepId: task.stepId,
          runId: toRunId(epoch1Info.run_id),
          leaseId: toLeaseId(epoch1Info.lease_id),
          workerPrincipalId: tenant.workerPrincipalId,
          fencingEpoch: 1,
          anchorId: epoch1Info.anchor_id,
          anchorSequence: epoch1Info.anchor_sequence,
          deadlineMs: 5_000,
        });
        expect(noopRes.result.parked).toBe(false);
        if (!noopRes.result.parked) {
          expect(noopRes.result.reason).toBe('superseded_or_not_running');
        }

        const stepAfterNoop = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepAfterNoop.status).toBe('VERIFYING');
      } finally {
        releaseRuntimeAReserve.resolve();
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('10) gates pre-claim diagnostics, blocked_reason, and Attention atomically (F-001): losing runtimeB reading depleted envelope after runtimeA submits VERIFYING writes 0 false diagnostics/Attention', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `atomic-diag-gate-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      // Envelope funded for strictly 1 step AND fully consumed by runtimeA so free === 0n when runtimeB reads it
      const ENVELOPE_CAP = 100_000n;
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'diag-gate',
        companyName: 'Atomic Pre-Claim Diagnostic Gate Co',
        envelopeCapMicroUsd: ENVELOPE_CAP,
      });

      const task = await createReadyT1Task(busA, { tenant, tag: 'diag-gate-step' });

      const exactProfile: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'diag-gate-t1-profile',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(ENVELOPE_CAP),
        },
      ];

      const runtimeBEnteredPreflight = createDeferred<void>();
      const releaseRuntimeBPreflight = createDeferred<void>();
      const baseMcpB = new ManagedMcpGateway();
      let pausedRuntimeB = false;
      const gatedMcpB: McpGatewayPort = {
        listTools: async () => {
          const tools = await baseMcpB.listTools();
          if (!pausedRuntimeB) {
            pausedRuntimeB = true;
            runtimeBEnteredPreflight.resolve();
            await releaseRuntimeBPreflight.promise;
          }
          return tools;
        },
        callTool: (req, signal) => baseMcpB.callTool(req, signal),
      };

      const gateway = createMockModelGateway({
        costMicroUsd: ENVELOPE_CAP,
        onInvoke: () =>
          JSON.stringify({
            type: 'complete',
            summary: 'Completed by winning runtimeA consuming full envelope',
            outputText: 'Winner deliverable',
          }),
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfile,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        mcpGateway: gatedMcpB,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfile,
        },
      });

      try {
        // runtimeB scans READY step (version 1) and pauses BEFORE reading opc.envelope
        const tickBPromise = runtimeB.tickSteps();
        await runtimeBEnteredPreflight.promise;

        // Winning runtimeA claims, reserves 100_000, settles 100_000 (free = 0), and submits VERIFYING
        const tickA = await runtimeA.tickSteps();
        expect(tickA.errors).toEqual([]);
        expect(tickA.executedSteps).toBe(1);

        const envAfterA = (
          await adminPool.query<{ readonly free: string }>(
            'SELECT free FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(envAfterA.free)).toBe(0n);

        // Release losing runtimeB: it reads free === 0 < 100_000, hits BUDGET_INSUFFICIENT preflight,
        // and MUST detect staleness under company_guard FOR SHARE -> step FOR UPDATE!
        releaseRuntimeBPreflight.resolve();
        const tickB = await tickBPromise;
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(0);

        const blockedDiagCount = await adminPool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2 AND blocked_code IS NOT NULL`,
          [tenant.companyId, task.stepId],
        );
        expect(Number(blockedDiagCount.rows[0]!.cnt)).toBe(0);

        const stepRow = (
          await adminPool.query<{ readonly status: string; readonly blocked_reason: string | null }>(
            'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepRow.status).toBe('VERIFYING');
        expect(stepRow.blocked_reason).toBeNull();

        const attentionCount = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
          [tenant.companyId],
        );
        expect(Number(attentionCount.rows[0]!.cnt)).toBe(0);
      } finally {
        releaseRuntimeBPreflight.resolve();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('11) excludes expired retry-exhausted RUNNING steps from company_running occupancy (F-004): Tenant B healthy READY step receives fair_rank = 1', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `live-occupancy-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 'occ-a',
        companyName: 'Occupancy Tenant A',
      });
      const tenantB = await seedTenant(adminPool, busA, {
        tag: 'occ-b',
        companyName: 'Occupancy Tenant B',
      });

      // Seed Tenant B with an expired, retry-exhausted RUNNING step (maxRetries = 0, claimed, lease expired)
      const deadStepB = await createReadyT1Task(busB, {
        tenant: tenantB,
        tag: 'dead-running-b',
        priority: 50,
        maxRetries: 0,
      });
      const deadClaim = await claimStep(busB, {
        companyId: tenantB.companyId,
        actorPrincipalId: tenantB.workerPrincipalId,
        stepId: deadStepB.stepId,
        idempotencyKey: `claim-dead-b:${randomUUID()}`,
        leaseTtlMs: 30_000,
      });
      await adminPool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '10 seconds'
         WHERE company_id = $1 AND id = $2`,
        [tenantB.companyId, deadClaim.result.leaseId],
      );

      // Seed Tenant B's healthy READY step (priority 50) alongside Tenant A's continuous high-priority READY tasks (priority 100)
      const healthyStepB = await createReadyT1Task(busB, {
        tenant: tenantB,
        tag: 'healthy-b-1',
        priority: 50,
      });
      const readyA1 = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 'ready-a-1',
        priority: 100,
      });
      const readyA2 = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 'ready-a-2',
        priority: 100,
      });
      const readyA3 = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 'ready-a-3',
        priority: 100,
      });

      const stepToTenant = new Map<string, 'A' | 'B'>([
        [healthyStepB.stepId, 'B'],
        [readyA1.stepId, 'A'],
        [readyA2.stepId, 'A'],
        [readyA3.stepId, 'A'],
      ]);
      const executionOrder: Array<'A' | 'B'> = [];

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            const sid = String(req.metadata?.['stepId'] ?? '');
            const label = stepToTenant.get(sid);
            if (label !== undefined) {
              executionOrder.push(label);
            }
            return JSON.stringify({
              type: 'complete',
              summary: 'Occupancy check done',
              outputText: 'Done',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
        },
      });

      // Tick 1 (2 steps): Tenant B's healthy step MUST get fair_rank = 1 (interleaved ['A', 'B']),
      // NOT penalized to fair_rank = 2 behind Tenant A's second priority-100 step!
      const tick1 = await runtimeA.tickSteps();
      expect(tick1.errors).toEqual([]);
      expect(tick1.executedSteps).toBe(2);
      expect(executionOrder).toEqual(['A', 'B']);

      // Part 2: While Tenant A holds a LIVE unexpired RUNNING step (active_running = 1) and has READY tasks remaining,
      // Tenant B (still having the expired retry-exhausted RUNNING step + a new healthy READY step) MUST beat Tenant A!
      const healthyStepB2 = await createReadyT1Task(busB, {
        tenant: tenantB,
        tag: 'healthy-b-2',
        priority: 50,
      });
      const aHoldingLive = createDeferred<void>();
      const releaseALive = createDeferred<void>();
      const pickedByRuntimeB: string[] = [];

      const holdingRuntimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: async () => {
            aHoldingLive.resolve();
            await releaseALive.promise;
            return JSON.stringify({
              type: 'complete',
              summary: 'A live running done',
              outputText: 'A live done',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });
      const observerRuntimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            pickedByRuntimeB.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'B picked first',
              outputText: 'B done',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // First let holdingRuntimeA claim one of Tenant A's remaining priority-100 READY tasks
        const holdPromise = holdingRuntimeA.tickSteps();
        await aHoldingLive.promise;

        // Now Tenant A has active_running = 1 (live lease) while Tenant B has active_running = 0 (only expired dead step)
        // -> observerRuntimeB MUST pick healthyStepB2 FIRST (fair_rank(B) = 1 < fair_rank(A) = 2)!
        const tickB = await observerRuntimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);
        expect(pickedByRuntimeB).toEqual([healthyStepB2.stepId]);

        releaseALive.resolve();
        const holdRes = await holdPromise;
        expect(holdRes.errors).toEqual([]);
        expect(holdRes.executedSteps).toBe(1);
      } finally {
        releaseALive.resolve();
        await Promise.all([runtimeA.stop(), holdingRuntimeA.stop(), observerRuntimeB.stop()]);
      }
    });
  }, 60_000);

  it('12) paginates past >16 fairness-ranked candidates and recovers a mid-scan rank-shifted candidate before cursor via wrap-around (F-005)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `fair-pagination-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const companyA = await seedTenant(adminPool, busA, {
        tag: 'page-a',
        companyName: 'Pagination Tenant A',
      });
      const companyB = await seedTenant(adminPool, busA, {
        tag: 'page-b',
        companyName: 'Pagination Tenant B',
      });

      // Seed 20 candidates (> 16 minimum scan page size):
      // - Company A: A1..A9 unrunnable (requiredRoleRef missing) + A10 runnable (initial fair_rank = 10)
      // - Company B: B1..B9 unrunnable (requiredRoleRef missing) + B10 runnable (initial fair_rank = 10)
      const unrunnableB: Array<{ readonly taskId: TaskId; readonly stepId: StepId }> = [];
      for (let i = 1; i <= 9; i += 1) {
        await createReadyT1Task(busA, {
          tenant: companyA,
          tag: `page-a-unrunnable-${i}`,
          priority: 100,
          requiredRoleRef: 'missing-specialist-role',
        });
      }
      const runnableA10 = await createReadyT1Task(busA, {
        tenant: companyA,
        tag: 'page-a-runnable-10',
        priority: 100,
      });

      for (let i = 1; i <= 9; i += 1) {
        const t = await createReadyT1Task(busA, {
          tenant: companyB,
          tag: `page-b-unrunnable-${i}`,
          priority: 50,
          requiredRoleRef: 'missing-specialist-role',
        });
        unrunnableB.push(t);
      }
      const runnableB10 = await createReadyT1Task(busA, {
        tenant: companyB,
        tag: 'page-b-runnable-10',
        priority: 50,
      });

      // Mid-scan eligibility change: right as the 16th candidate (end of Page 1, cursor fair_rank = 8) is processed,
      // cancel B1..B8 so B10's fair_rank shifts down from 10 to 2 (strictly BEFORE cursor fair_rank = 8)!
      const baseMcp = new ManagedMcpGateway();
      let listToolsCalls = 0;
      let shiftedMidScan = false;
      const midScanShiftMcp: McpGatewayPort = {
        listTools: async () => {
          listToolsCalls += 1;
          if (!shiftedMidScan && listToolsCalls === 16) {
            shiftedMidScan = true;
            for (const bTask of unrunnableB.slice(0, 8)) {
              await transitionTask(busA, {
                companyId: companyB.companyId,
                actorPrincipalId: companyB.founderPrincipalId,
                idempotencyKey: `cancel-mid-scan-${bTask.taskId}`,
                taskId: bTask.taskId,
                targetStatus: 'CANCELLED',
                expectedVersion: 2,
                reason: 'mid_scan_rank_shift',
              });
            }
          }
          return await baseMcp.listTools();
        },
        callTool: (req, signal) => baseMcp.callTool(req, signal),
      };

      const executedStepIds: string[] = [];
      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            executedStepIds.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'Executed after multi-page scan',
              outputText: 'Pagination deliverable',
            });
          },
        }),
        mcpGateway: midScanShiftMcp,
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
        },
      });

      try {
        const tick = await runtime.tickSteps();
        expect(tick.errors).toEqual([]);
        expect(shiftedMidScan).toBe(true);
        expect(tick.executedSteps).toBe(2);
        // Page 2 reaches runnableA10 (fair_rank = 10 > 8); wrap-around Page 3 recovers shifted runnableB10 (fair_rank = 2 < 8)!
        expect(executedStepIds).toEqual([runnableA10.stepId, runnableB10.stepId]);

        const finalSteps = await adminPool.query<{ readonly id: string; readonly status: string }>(
          'SELECT id, status FROM opc.step WHERE id = ANY($1::uuid[])',
          [[runnableA10.stepId, runnableB10.stepId]],
        );
        expect(finalSteps.rows).toHaveLength(2);
        for (const row of finalSteps.rows) {
          expect(row.status).toBe('VERIFYING');
        }
      } finally {
        await runtime.stop();
      }
    });
  }, 60_000);

  it('13) keeps TransitionTask foreign-tenant and absent task errors identical (Audit 5-II F-004)', async () => {
    await withMultiInstanceDb(async ({ adminPool, busA, busB }) => {
      const tenantA = await seedTenant(adminPool, busA, {
        tag: 'tt-iso-a',
        companyName: 'TransitionTask Tenant A',
      });
      const tenantB = await seedTenant(adminPool, busB, {
        tag: 'tt-iso-b',
        companyName: 'TransitionTask Tenant B',
      });

      const foreignTask = await createReadyT1Task(busA, { tenant: tenantA, tag: 'foreign-task' });
      const missingTaskId = toTaskId(randomUUID());

      let foreignErr: unknown;
      try {
        await transitionTask(busB, {
          companyId: tenantB.companyId,
          actorPrincipalId: tenantB.founderPrincipalId,
          idempotencyKey: `cross-tenant-tt:${randomUUID()}`,
          taskId: foreignTask.taskId,
          targetStatus: 'CANCELLED',
          expectedVersion: 2,
        });
      } catch (err) {
        foreignErr = err;
      }

      let missingErr: unknown;
      try {
        await transitionTask(busB, {
          companyId: tenantB.companyId,
          actorPrincipalId: tenantB.founderPrincipalId,
          idempotencyKey: `missing-tt:${randomUUID()}`,
          taskId: missingTaskId,
          targetStatus: 'CANCELLED',
          expectedVersion: 2,
        });
      } catch (err) {
        missingErr = err;
      }

      expect(foreignErr).toBeInstanceOf(OpcError);
      expect(missingErr).toBeInstanceOf(OpcError);
      const fe = foreignErr as OpcError;
      const me = missingErr as OpcError;
      expect(fe.code).toBe('NOT_FOUND_OR_FORBIDDEN');
      expect(me.code).toBe('NOT_FOUND_OR_FORBIDDEN');
      expect(fe.message).toBe('Task not found or access denied');
      expect(me.message).toBe('Task not found or access denied');
      expect(fe.details).toBeUndefined();
      expect(me.details).toBeUndefined();
    });
  }, 60_000);

  it('14) dispatches cleanly with enableMultiTenantFairness=false and stepAgingIntervalSeconds=0 without SQL bind-parameter mismatch (Audit 5-III F-007)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `no-fair-no-aging-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f007',
        companyName: 'No Fairness No Aging Co',
      });

      const step1 = await createReadyT1Task(busA, {
        tenant,
        tag: 'f007-step-1',
        priority: 40,
      });

      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            JSON.stringify({
              type: 'complete',
              summary: 'Dispatched with fairness=false and aging=0',
              outputText: 'F-007 deliverable',
            }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: false,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 2,
          maxConcurrentSteps: 1,
        },
      });

      try {
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(1);

        const row1 = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, step1.stepId],
          )
        ).rows[0]!;
        expect(row1.status).toBe('VERIFYING');

        // Also exercise keyset cursor pagination with fairness=false & aging=0 (>16 candidates)
        for (let i = 0; i < 17; i += 1) {
          await createReadyT1Task(busA, {
            tenant,
            tag: `f007-unrunnable-${i}`,
            priority: 100,
            requiredRoleRef: 'missing-f007-role',
          });
        }
        const pagedRunnable = await createReadyT1Task(busA, {
          tenant,
          tag: 'f007-paged-runnable',
          priority: 10,
        });

        const tick2 = await runtime.tickSteps();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(1);

        const pagedRow = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, pagedRunnable.stepId],
          )
        ).rows[0]!;
        expect(pagedRow.status).toBe('VERIFYING');
      } finally {
        await runtime.stop();
      }
    });
  }, 60_000);

  it('15) prevents cross-tick tenant starvation across saturated single-slot ticks while preserving intra-tenant priority order (Audit 5-III F-009)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `cross-tick-fair-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 'xtick-a',
        companyName: 'Cross-Tick High Priority Tenant A',
      });
      const tenantB = await seedTenant(adminPool, busB, {
        tag: 'xtick-b',
        companyName: 'Cross-Tick Lower Priority Tenant B',
      });

      const stepMeta = new Map<string, { readonly tenant: 'A' | 'B'; readonly priority: number }>();

      const initialHighA = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 'xtick-a-high-0',
        priority: 10,
      });
      stepMeta.set(initialHighA.stepId, { tenant: 'A', priority: 10 });

      const lowPriorityA = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 'xtick-a-low',
        priority: 2,
      });
      stepMeta.set(lowPriorityA.stepId, { tenant: 'A', priority: 2 });

      for (let i = 0; i < 4; i += 1) {
        const bStep = await createReadyT1Task(busB, {
          tenant: tenantB,
          tag: `xtick-b-${i}`,
          priority: 5,
        });
        stepMeta.set(bStep.stepId, { tenant: 'B', priority: 5 });
      }

      const dispatchedSteps: Array<{
        readonly stepId: string;
        readonly tenant: 'A' | 'B';
        readonly priority: number;
      }> = [];
      const gateway = createMockModelGateway({
        onInvoke: (req) => {
          const sid = String(req.metadata?.['stepId'] ?? '');
          const meta = stepMeta.get(sid);
          if (meta !== undefined) {
            dispatchedSteps.push({ stepId: sid, tenant: meta.tenant, priority: meta.priority });
          }
          return JSON.stringify({
            type: 'complete',
            summary: `Cross-tick serviced ${meta?.tenant ?? 'unknown'}`,
            outputText: 'Fair cross-tick deliverable',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        let replenishCounter = 0;
        for (let tickNo = 1; tickNo <= 6; tickNo += 1) {
          const beforeLen = dispatchedSteps.length;
          const res = tickNo % 2 === 1 ? await runtimeA.tickSteps() : await runtimeB.tickSteps();
          expect(res.errors).toEqual([]);
          expect(res.executedSteps).toBe(1);
          expect(dispatchedSteps.length).toBe(beforeLen + 1);

          const executed = dispatchedSteps[dispatchedSteps.length - 1]!;
          if (executed.tenant === 'A') {
            replenishCounter += 1;
            const replenishedA = await createReadyT1Task(busA, {
              tenant: tenantA,
              tag: `xtick-a-high-replenish-${replenishCounter}`,
              priority: 10,
            });
            stepMeta.set(replenishedA.stepId, { tenant: 'A', priority: 10 });
          }
        }

        const tenantSequence = dispatchedSteps.map((d) => d.tenant);
        const tenantBDispatches = dispatchedSteps.filter((d) => d.tenant === 'B');
        const tenantADispatches = dispatchedSteps.filter((d) => d.tenant === 'A');

        // Tenant B is serviced repeatedly without starvation (strict cross-tick alternation A, B, A, B, A, B)
        expect(tenantSequence).toEqual(['A', 'B', 'A', 'B', 'A', 'B']);
        expect(tenantBDispatches.length).toBeGreaterThanOrEqual(2);
        expect(tenantADispatches.length).toBe(3);

        // Intra-tenant priority order is preserved: every Tenant A dispatch was priority 10,
        // NEVER dispatching priority-2 lowPriorityA ahead of priority-10 work!
        for (const aDisp of tenantADispatches) {
          expect(aDisp.priority).toBe(10);
          expect(aDisp.stepId).not.toBe(lowPriorityA.stepId);
        }
        const lowARow = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenantA.companyId, lowPriorityA.stepId],
          )
        ).rows[0]!;
        expect(lowARow.status).toBe('READY');
      } finally {
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('16) parks max_retries=0 step when AgentHarness initialization fails after pendingPreClaim consumption and before execution handoff so peer wakes & completes (Audit 5-III F-003)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `harness-init-park-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f003-init',
        companyName: 'Harness Init Park Co',
      });

      const liveStep = await createReadyT1Task(busA, {
        tenant,
        tag: 'f003-live-init-fail',
        maxRetries: 0,
      });

      let runtimeAModelCalls = 0;
      let runtimeBModelCalls = 0;
      const gatewayA = createMockModelGateway({
        onInvoke: () => {
          runtimeAModelCalls += 1;
          return JSON.stringify({
            type: 'complete',
            summary: 'Should never execute on runtimeA',
            outputText: 'Unexpected runtimeA execution',
          });
        },
      });
      const gatewayB = createMockModelGateway({
        onInvoke: () => {
          runtimeBModelCalls += 1;
          return JSON.stringify({
            type: 'complete',
            summary: 'Completed by peer runtimeB after setup park',
            outputText: 'Recovered F-003 deliverable',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      const origBusAExecute = busA.execute.bind(busA);
      let failCheckpointStepId: string | null = liveStep.stepId;
      let expireLeaseBeforeFail = false;
      let interceptedLiveInit = false;
      let interceptedExpiredInit = false;

      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        if (
          failCheckpointStepId !== null &&
          cmd.command === 'QueryAuthorizedView' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { view?: unknown; stepId?: unknown }).view === 'GetLatestStepCheckpoint' &&
          (cmd.payload as { view?: unknown; stepId?: unknown }).stepId === failCheckpointStepId
        ) {
          const targetSid = failCheckpointStepId;
          failCheckpointStepId = null;
          if (expireLeaseBeforeFail) {
            interceptedExpiredInit = true;
            await adminPool.query(
              `UPDATE opc.lease
               SET expires_at = clock_timestamp() - interval '5 seconds'
               WHERE company_id = $1 AND step_id = $2 AND active = true`,
              [tenant.companyId, targetSid],
            );
            throw new Error('TRANSIENT_CHECKPOINT_LOAD_FAILURE_WITH_EXPIRED_LEASE');
          }
          interceptedLiveInit = true;
          throw new Error('TRANSIENT_CHECKPOINT_LOAD_FAILURE_AFTER_PRECLAIM_CONSUMED');
        }
        return await origBusAExecute(cmd);
      });

      try {
        // Part A: Failure inside AgentHarness.executeStep (loadLatestCheckpoint) AFTER pendingPreClaim is consumed
        // and BEFORE onBeforeExecutionHandoff — live lease parked via registerWait(TIMER).
        const tickA1 = await runtimeA.tickSteps();
        expect(interceptedLiveInit).toBe(true);
        expect(runtimeAModelCalls).toBe(0);
        expect(tickA1.executedSteps).toBe(0);
        expect(tickA1.errors.some((e) => e.startsWith('parkPreClaim('))).toBe(false);

        const liveStepAfterA = (
          await adminPool.query<{
            readonly status: string;
            readonly retry_count: number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, retry_count, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, liveStep.stepId],
          )
        ).rows[0]!;
        expect(liveStepAfterA.status).toBe('WAITING');
        expect(liveStepAfterA.retry_count).toBe(0);
        expect(liveStepAfterA.blocked_reason).toBeNull();

        const liveActiveLeases = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.lease WHERE company_id = $1 AND step_id = $2 AND active = true',
          [tenant.companyId, liveStep.stepId],
        );
        expect(Number(liveActiveLeases.rows[0]!.cnt)).toBe(0);

        const livePendingWaits = await adminPool.query<{
          readonly id: string;
          readonly wait_kind: string;
          readonly state: string;
        }>(
          `SELECT id, wait_kind, state
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
          [tenant.companyId, liveStep.stepId],
        );
        expect(livePendingWaits.rows).toHaveLength(1);
        expect(livePendingWaits.rows[0]!.wait_kind).toBe('TIMER');

        const attnAfterLivePark = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
          [tenant.companyId],
        );
        expect(Number(attnAfterLivePark.rows[0]!.cnt)).toBe(0);

        // Peer runtimeB wakes TIMER and completes the max_retries=0 step to VERIFYING
        await adminPool.query(
          `UPDATE opc.wait_registration
           SET deadline_at = clock_timestamp() - interval '1 second'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, livePendingWaits.rows[0]!.id],
        );
        const hkB1 = await runtimeB.tickHousekeeping();
        expect(hkB1.errors).toEqual([]);
        expect(hkB1.wokenWaits).toBeGreaterThanOrEqual(1);

        const tickB1 = await runtimeB.tickSteps();
        expect(tickB1.errors).toEqual([]);
        expect(tickB1.executedSteps).toBe(1);
        expect(runtimeBModelCalls).toBe(1);

        const liveStepFinal = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly retry_count: number;
          }>(
            'SELECT status, epoch, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, liveStep.stepId],
          )
        ).rows[0]!;
        expect(liveStepFinal.status).toBe('VERIFYING');
        expect(Number(liveStepFinal.epoch)).toBe(2);
        expect(liveStepFinal.retry_count).toBe(0);

        // Part B: Same harness-init failure when the setup lease ALSO expired before handoff ->
        // registerWait hits FENCING_EPOCH_STALE and falls back cleanly to parkExpiredSetupClaim!
        const expiredStep = await createReadyT1Task(busA, {
          tenant,
          tag: 'f003-expired-init-fail',
          maxRetries: 0,
        });
        failCheckpointStepId = expiredStep.stepId;
        expireLeaseBeforeFail = true;

        const tickA2 = await runtimeA.tickSteps();
        expect(interceptedExpiredInit).toBe(true);
        expect(runtimeAModelCalls).toBe(0);
        expect(tickA2.executedSteps).toBe(0);
        expect(tickA2.errors.some((e) => e.startsWith('parkPreClaim('))).toBe(false);

        const expiredStepAfterA = (
          await adminPool.query<{
            readonly status: string;
            readonly retry_count: number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, retry_count, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, expiredStep.stepId],
          )
        ).rows[0]!;
        expect(expiredStepAfterA.status).toBe('WAITING');
        expect(expiredStepAfterA.retry_count).toBe(0);
        expect(expiredStepAfterA.blocked_reason).toBeNull();

        const expPendingWaits = await adminPool.query<{ readonly id: string; readonly wait_kind: string }>(
          `SELECT id, wait_kind
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
          [tenant.companyId, expiredStep.stepId],
        );
        expect(expPendingWaits.rows).toHaveLength(1);
        expect(expPendingWaits.rows[0]!.wait_kind).toBe('TIMER');

        await adminPool.query(
          `UPDATE opc.wait_registration
           SET deadline_at = clock_timestamp() - interval '1 second'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, expPendingWaits.rows[0]!.id],
        );
        const hkB2 = await runtimeB.tickHousekeeping();
        expect(hkB2.errors).toEqual([]);
        expect(hkB2.wokenWaits).toBeGreaterThanOrEqual(1);

        const tickB2 = await runtimeB.tickSteps();
        expect(tickB2.errors).toEqual([]);
        expect(tickB2.executedSteps).toBe(1);
        expect(runtimeBModelCalls).toBe(2);

        const expStepFinal = (
          await adminPool.query<{ readonly status: string; readonly retry_count: number }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, expiredStep.stepId],
          )
        ).rows[0]!;
        expect(expStepFinal.status).toBe('VERIFYING');
        expect(expStepFinal.retry_count).toBe(0);
      } finally {
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('17) rejects parkExpiredSetupClaim with INVALID_STATE_TRANSITION for non-setup claims and for pre_claim_setup claims with persisted execution evidence (Audit 5-III F-008)', async () => {
    await withMultiInstanceDb(async ({ adminPool, busA, busB }) => {
      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f008-guard',
        companyName: 'Park Expired Setup Proof Co',
      });

      // Case 1: Ordinary execution claim (without claimMode: 'pre_claim_setup') on max_retries=0 step
      const ordinaryTask = await createReadyT1Task(busA, {
        tenant,
        tag: 'f008-ordinary-claim',
        maxRetries: 0,
      });
      const ordinaryClaim = await claimStep(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.workerPrincipalId,
        stepId: ordinaryTask.stepId,
        idempotencyKey: `f008-ord-claim:${randomUUID()}`,
        leaseTtlMs: 30_000,
      });
      await adminPool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '5 seconds'
         WHERE company_id = $1 AND id = $2`,
        [tenant.companyId, ordinaryClaim.result.leaseId],
      );

      await expect(
        parkExpiredSetupClaim(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.settlerPrincipalId,
          idempotencyKey: `f008-park-ordinary:${randomUUID()}`,
          taskId: ordinaryTask.taskId,
          stepId: ordinaryTask.stepId,
          runId: ordinaryClaim.result.runId,
          leaseId: ordinaryClaim.result.leaseId,
          workerPrincipalId: tenant.workerPrincipalId,
          fencingEpoch: ordinaryClaim.result.fencingEpoch,
          anchorId: ordinaryClaim.result.anchorId,
          anchorSequence: ordinaryClaim.result.anchorSequence,
          deadlineMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

      // Case 2: pre_claim_setup lease that ALREADY committed an opc.checkpoint row under that lease
      const cpTask = await createReadyT1Task(busA, {
        tenant,
        tag: 'f008-checkpoint-evidence',
        maxRetries: 0,
      });
      const cpClaim = await claimStep(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.workerPrincipalId,
        stepId: cpTask.stepId,
        idempotencyKey: `f008-cp-claim:${randomUUID()}`,
        leaseTtlMs: 30_000,
        claimMode: 'pre_claim_setup',
      });
      await submitStepOutcome(busA, {
        kind: 'checkpoint',
        companyId: tenant.companyId,
        actorPrincipalId: tenant.workerPrincipalId,
        taskId: cpTask.taskId,
        stepId: cpTask.stepId,
        runId: cpClaim.result.runId,
        leaseId: cpClaim.result.leaseId,
        fencingEpoch: cpClaim.result.fencingEpoch,
        idempotencyKey: `f008-cp-save:${randomUUID()}`,
        payload: { phase: 'execution_in_progress' },
      });
      await adminPool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '5 seconds'
         WHERE company_id = $1 AND id = $2`,
        [tenant.companyId, cpClaim.result.leaseId],
      );

      await expect(
        parkExpiredSetupClaim(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `f008-park-cp:${randomUUID()}`,
          taskId: cpTask.taskId,
          stepId: cpTask.stepId,
          runId: cpClaim.result.runId,
          leaseId: cpClaim.result.leaseId,
          workerPrincipalId: tenant.workerPrincipalId,
          fencingEpoch: cpClaim.result.fencingEpoch,
          anchorId: cpClaim.result.anchorId,
          anchorSequence: cpClaim.result.anchorSequence,
          deadlineMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

      // Case 3: pre_claim_setup lease that ALREADY committed markExecutionStarted: true heartbeat audit
      const hbTask = await createReadyT1Task(busA, {
        tenant,
        tag: 'f008-exec-started-hb',
        maxRetries: 0,
      });
      const hbClaim = await claimStep(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.workerPrincipalId,
        stepId: hbTask.stepId,
        idempotencyKey: `f008-hb-claim:${randomUUID()}`,
        leaseTtlMs: 30_000,
        claimMode: 'pre_claim_setup',
      });
      await submitStepOutcome(busA, {
        kind: 'heartbeat',
        companyId: tenant.companyId,
        actorPrincipalId: tenant.workerPrincipalId,
        taskId: hbTask.taskId,
        stepId: hbTask.stepId,
        runId: hbClaim.result.runId,
        leaseId: hbClaim.result.leaseId,
        fencingEpoch: hbClaim.result.fencingEpoch,
        leaseTtlMs: 30_000,
        markExecutionStarted: true,
        idempotencyKey: `f008-hb-exec-started:${randomUUID()}`,
      });
      await adminPool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '5 seconds'
         WHERE company_id = $1 AND id = $2`,
        [tenant.companyId, hbClaim.result.leaseId],
      );

      await expect(
        parkExpiredSetupClaim(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.settlerPrincipalId,
          idempotencyKey: `f008-park-hb:${randomUUID()}`,
          taskId: hbTask.taskId,
          stepId: hbTask.stepId,
          runId: hbClaim.result.runId,
          leaseId: hbClaim.result.leaseId,
          workerPrincipalId: tenant.workerPrincipalId,
          fencingEpoch: hbClaim.result.fencingEpoch,
          anchorId: hbClaim.result.anchorId,
          anchorSequence: hbClaim.result.anchorSequence,
          deadlineMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

      // All 3 steps MUST remain RUNNING, have ZERO TIMER waits, and reject ordinary reclaim (enforcing max_retries=0)!
      for (const sid of [ordinaryTask.stepId, cpTask.stepId, hbTask.stepId]) {
        const sRow = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly retry_count: number;
          }>(
            'SELECT status, epoch, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, sid],
          )
        ).rows[0]!;
        expect(sRow.status).toBe('RUNNING');
        expect(Number(sRow.epoch)).toBe(1);
        expect(sRow.retry_count).toBe(0);

        const timerWaits = await adminPool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.wait_registration
           WHERE company_id = $1 AND step_id = $2 AND wait_kind = 'TIMER'`,
          [tenant.companyId, sid],
        );
        expect(Number(timerWaits.rows[0]!.cnt)).toBe(0);

        await expect(
          claimStep(busB, {
            companyId: tenant.companyId,
            actorPrincipalId: tenant.workerPrincipalId,
            stepId: sid,
            idempotencyKey: `f008-reclaim-must-fail-${sid}:${randomUUID()}`,
            leaseTtlMs: 30_000,
          }),
        ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
      }
    });
  }, 60_000);

  it('18) atomically rejects stale pre-claim Attention enqueue at the CommandBus lock boundary after Winner submits VERIFYING (Audit 5-III F-001 Barrier A)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `f001-barrier-a-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f001-ba',
        companyName: 'Pre-Claim Attention Barrier A Co',
      });

      // Step requires tool capability text.dedupe_lines:
      // - runtimeA (Winner) has profile with ['streaming', 'json_mode', 'tool_calls'] -> executes cleanly
      // - runtimeB (Loser) has profile with ['streaming', 'json_mode'] only -> passes SQL scan (tierMinBudgets),
      //   fails pre-claim capability check (NO_FEASIBLE_PROFILE) with preClaimGuard, then pauses right before enqueueAttentionItem!
      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'f001-barrier-a-step',
        capabilityRef: 'text.dedupe_lines',
      });

      const winnerProfiles: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'winner-t1-tools',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(100_000n),
        },
      ];
      const loserProfiles: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'loser-t1-no-tools',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(100_000n),
        },
      ];

      const loserPausedBeforeAttention = createDeferred<void>();
      const releaseLoserAttention = createDeferred<void>();
      let pausedLoserAttention = false;
      let capturedAttentionError: unknown = null;

      const origBusBExecute = busB.execute.bind(busB);
      const busBSpy = vi.spyOn(busB, 'execute').mockImplementation(async (cmd) => {
        if (
          !pausedLoserAttention &&
          cmd.command === 'RouteOrgRequest' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { action?: unknown }).action === 'enqueue_attention_item'
        ) {
          pausedLoserAttention = true;
          loserPausedBeforeAttention.resolve();
          await releaseLoserAttention.promise;
          try {
            return await origBusBExecute(cmd);
          } catch (err: unknown) {
            capturedAttentionError = err;
            throw err;
          }
        }
        return await origBusBExecute(cmd);
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            JSON.stringify({
              type: 'complete',
              summary: 'Winner completed step cleanly',
              outputText: 'Winner authoritative deliverable',
            }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: winnerProfiles,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: createMockModelGateway({}),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: loserProfiles,
        },
      });

      try {
        // 1. Loser completes its pre-claim diagnostic tx while step is still READY v1,
        //    and pauses RIGHT BEFORE enqueueAttentionItem acquires its CommandBus tx locks!
        const tickBPromise = runtimeB.tickSteps();
        await loserPausedBeforeAttention.promise;

        // 2. Winner claims the step, clears blocked_reason, executes, and submits VERIFYING!
        const tickA = await runtimeA.tickSteps();
        expect(tickA.errors).toEqual([]);
        expect(tickA.executedSteps).toBe(1);

        // 3. Release Loser's enqueueAttentionItem -> MUST be rejected atomically inside CommandBus tx!
        releaseLoserAttention.resolve();
        const tickB = await tickBPromise;
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(0);
        expect(tickB.enqueuedAttentionItems).toBe(0);

        expect(capturedAttentionError).toBeInstanceOf(OpcError);
        const attnErr = capturedAttentionError as OpcError;
        expect(attnErr.code).toBe('CONFLICT_CAS');
        expect(attnErr.details?.['staleStepPrecondition']).toBe(true);

        const attentionCount = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
          [tenant.companyId],
        );
        expect(Number(attentionCount.rows[0]!.cnt)).toBe(0);

        const stepRow = (
          await adminPool.query<{ readonly status: string; readonly blocked_reason: string | null }>(
            'SELECT status, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepRow.status).toBe('VERIFYING');
        expect(stepRow.blocked_reason).toBeNull();

        const latestDiag = (
          await adminPool.query<{ readonly blocked_code: string | null }>(
            `SELECT blocked_code
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(latestDiag.blocked_code).toBeNull();
      } finally {
        releaseLoserAttention.resolve();
        busBSpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('19) fences post-claim late execution-error diagnostic, blocked_reason, and Attention writes after peer takeover to VERIFYING (Audit 5-III F-001 Barrier B)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `f001-barrier-b-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f001-bb',
        companyName: 'Post-Claim Late Error Barrier B Co',
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'f001-barrier-b-step',
        maxRetries: 3,
      });

      const runtimeAPausedAfterCheckpoint = createDeferred<void>();
      const releaseRuntimeA = createDeferred<void>();
      let runtimeATurns = 0;

      const gatewayA = createMockModelGateway({
        onInvoke: async () => {
          runtimeATurns += 1;
          if (runtimeATurns === 1) {
            // Turn 1 invokes deterministic T0 tool -> commits checkpoint #1 under epoch 1
            return JSON.stringify({
              type: 'call_tool',
              toolName: 'text.dedupe_lines',
              args: { text: 'alpha\nbeta\nalpha\n' },
            });
          }
          // Turn 2 pauses AFTER checkpoint #1 committed; upon release throws an execution error
          // hitting background-runtime.ts catch -> #recordBlockedDiagnostic with postClaimLeaseGuard!
          runtimeAPausedAfterCheckpoint.resolve();
          await releaseRuntimeA.promise;
          throw new Error('SYNTHETIC_POST_TAKEOVER_MODEL_FAILURE');
        },
      });
      const gatewayB = createMockModelGateway({
        onInvoke: () =>
          JSON.stringify({
            type: 'complete',
            summary: 'Authoritative epoch 2 takeover completion',
            outputText: 'Winner epoch 2 deliverable',
          }),
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      try {
        // 1. runtimeA claims epoch 1, commits checkpoint #1, and pauses on Turn 2
        const tickAPromise = runtimeA.tickSteps();
        await runtimeAPausedAfterCheckpoint.promise;

        const epoch1Lease = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(epoch1Lease.epoch)).toBe(1);

        const cpCount = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.checkpoint WHERE company_id = $1 AND step_id = $2',
          [tenant.companyId, task.stepId],
        );
        expect(Number(cpCount.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);

        // 2. Expire runtimeA's epoch 1 lease and let runtimeB take over (epoch 2) and submit VERIFYING!
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '5 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, epoch1Lease.id],
        );

        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        const diagAfterWinner = await adminPool.query<{
          readonly id: string;
          readonly run_id: string | null;
          readonly blocked_code: string | null;
        }>(
          `SELECT id, run_id, blocked_code
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC`,
          [tenant.companyId, task.stepId],
        );
        expect(diagAfterWinner.rows.length).toBe(1);
        expect(diagAfterWinner.rows[0]!.blocked_code).toBeNull();
        const winnerRunId = diagAfterWinner.rows[0]!.run_id;

        // 3. Release runtimeA -> throws execution error -> postClaimLeaseGuard MUST suppress all stale writes!
        releaseRuntimeA.resolve();
        const tickA = await tickAPromise;
        expect(tickA.executedSteps).toBe(0);
        expect(tickA.errors.join(' ')).toContain('SYNTHETIC_POST_TAKEOVER_MODEL_FAILURE');

        // Zero post-takeover error diagnostic rows written by runtimeA!
        const diagAfterLateError = await adminPool.query<{
          readonly id: string;
          readonly run_id: string | null;
          readonly blocked_code: string | null;
        }>(
          `SELECT id, run_id, blocked_code
           FROM opc.step_execution_diagnostic
           WHERE company_id = $1 AND step_id = $2
           ORDER BY created_at DESC`,
          [tenant.companyId, task.stepId],
        );
        expect(diagAfterLateError.rows.length).toBe(1);
        expect(diagAfterLateError.rows[0]!.blocked_code).toBeNull();
        expect(diagAfterLateError.rows[0]!.run_id).toBe(winnerRunId);

        const finalStep = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalStep.status).toBe('VERIFYING');
        expect(Number(finalStep.epoch)).toBe(2);
        expect(finalStep.blocked_reason).toBeNull();

        const attentionCount = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
          [tenant.companyId],
        );
        expect(Number(attentionCount.rows[0]!.cnt)).toBe(0);
      } finally {
        releaseRuntimeA.resolve();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('20) fences delayed non-blocked wait diagnostic so it cannot overwrite resumed worker final diagnostic on the same checkpointed run (Audit 5-III F-001)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `f001-delayed-wait-diag-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f001-wait-diag',
        companyName: 'Delayed Wait Diagnostic Fence Co',
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'f001-wait-diag-step',
        maxRetries: 2,
      });

      const runtimeAPausedBeforeWaitDiag = createDeferred<void>();
      const releaseRuntimeAWaitDiag = createDeferred<void>();
      let clarificationWaitCommitted = false;
      let pausedBeforeWaitDiag = false;
      let capturedClarificationId: string | null = null;
      let capturedRunIdA: string | null = null;

      const origBusAExecute = busA.execute.bind(busA);
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        const res = await origBusAExecute(cmd);
        if (
          !clarificationWaitCommitted &&
          cmd.command === 'SubmitStepOutcome' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { kind?: unknown }).kind === 'request_clarification'
        ) {
          clarificationWaitCommitted = true;
          const out = res.result as {
            readonly clarificationId?: unknown;
            readonly runId?: unknown;
          };
          if (typeof out.clarificationId === 'string') {
            capturedClarificationId = out.clarificationId;
          }
          if (typeof out.runId === 'string') {
            capturedRunIdA = out.runId;
          }
        }
        return res;
      });

      const origPoolAConnect = poolA.connect.bind(poolA);
      const poolAConnectSpy = vi.spyOn(poolA, 'connect').mockImplementation(((...args: unknown[]) => {
        if (clarificationWaitCommitted && !pausedBeforeWaitDiag && args.length === 0) {
          pausedBeforeWaitDiag = true;
          return (async () => {
            runtimeAPausedBeforeWaitDiag.resolve();
            await releaseRuntimeAWaitDiag.promise;
            return await origPoolAConnect();
          })();
        }
        return (origPoolAConnect as (...innerArgs: unknown[]) => unknown)(...args);
      }) as typeof poolA.connect);

      const gatewayA = createMockModelGateway({
        onInvoke: () =>
          JSON.stringify({
            type: 'ask_user',
            question: 'Please confirm the target audience for the final report.',
            rationale: 'Needed to tailor the executive summary and acceptance evidence.',
            options: ['Engineering', 'Executive'],
            resumeHint: 'Resume and finalize report on the same checkpointed run.',
          }),
      });
      const gatewayB = createMockModelGateway({
        onInvoke: () =>
          JSON.stringify({
            type: 'complete',
            summary: 'Authoritative epoch-2 executive deliverable after clarification',
            outputText:
              '## Executive ROI Summary\n\nIncorporated founder clarification answer with complete evidence and verification readiness.',
          }),
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      try {
        // 1. Runtime A claims epoch 1, commits checkpoint + WAITING_CLARIFICATION, and pauses
        //    right before its post-harness #upsertStepDiagnosticFenced transaction opens.
        const tickAPromise = runtimeA.tickSteps();
        await runtimeAPausedBeforeWaitDiag.promise;

        expect(capturedClarificationId).not.toBeNull();
        expect(capturedRunIdA).not.toBeNull();

        const stepWhileAPaused = (
          await adminPool.query<{ readonly status: string; readonly epoch: string | number }>(
            'SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepWhileAPaused.status).toBe('WAITING');
        expect(Number(stepWhileAPaused.epoch)).toBe(1);

        // 2. Founder answers the clarification & runtimeB wakes the wait -> READY_TO_RESUME on SAME runId!
        await answerClarificationRequest(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `f001-wait-answer:${randomUUID()}`,
          clarificationId: capturedClarificationId!,
          answerText: 'Executive audience: emphasize annual ROI and operational savings.',
        });
        const hkB = await runtimeB.tickHousekeeping();
        expect(hkB.errors).toEqual([]);
        expect(hkB.wokenWaits).toBeGreaterThanOrEqual(1);

        // 3. Runtime B resumes the SAME checkpointed run under epoch 2, completes to VERIFYING,
        //    and writes the authoritative final diagnostic (with acceptance checks & clarification source).
        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        const leasesAfterB = (
          await adminPool.query<{
            readonly epoch: string | number;
            readonly run_id: string;
          }>(
            `SELECT epoch, run_id
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2
             ORDER BY epoch ASC`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(leasesAfterB).toHaveLength(2);
        expect(Number(leasesAfterB[0]!.epoch)).toBe(1);
        expect(Number(leasesAfterB[1]!.epoch)).toBe(2);
        expect(leasesAfterB[0]!.run_id).toBe(capturedRunIdA);
        expect(leasesAfterB[1]!.run_id).toBe(capturedRunIdA);

        const diagRowsBeforeRelease = (
          await adminPool.query<{
            readonly id: string;
            readonly run_id: string | null;
            readonly strategy_json: Record<string, unknown>;
            readonly sources_json: unknown[];
            readonly acceptance_checks_json: unknown[];
            readonly limitations_json: unknown[];
            readonly blocked_code: string | null;
            readonly updated_at_iso: string;
          }>(
            `SELECT
               id,
               run_id,
               strategy_json,
               sources_json,
               acceptance_checks_json,
               limitations_json,
               blocked_code,
               updated_at::text AS updated_at_iso
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(diagRowsBeforeRelease).toHaveLength(1);
        const authoritativeDiag = diagRowsBeforeRelease[0]!;
        expect(authoritativeDiag.run_id).toBe(capturedRunIdA);
        expect(authoritativeDiag.blocked_code).toBeNull();
        expect(authoritativeDiag.acceptance_checks_json.length).toBeGreaterThanOrEqual(1);
        expect(authoritativeDiag.sources_json.length).toBeGreaterThanOrEqual(1);
        expect(authoritativeDiag.strategy_json['waitingClarification']).toBeUndefined();

        // 4. Release Runtime A's delayed wait diagnostic write -> MUST be fenced out under step lock!
        releaseRuntimeAWaitDiag.resolve();
        const tickA = await tickAPromise;
        expect(tickA.errors).toEqual([]);

        const diagRowsAfterRelease = (
          await adminPool.query<{
            readonly id: string;
            readonly run_id: string | null;
            readonly strategy_json: Record<string, unknown>;
            readonly sources_json: unknown[];
            readonly acceptance_checks_json: unknown[];
            readonly limitations_json: unknown[];
            readonly blocked_code: string | null;
            readonly updated_at_iso: string;
          }>(
            `SELECT
               id,
               run_id,
               strategy_json,
               sources_json,
               acceptance_checks_json,
               limitations_json,
               blocked_code,
               updated_at::text AS updated_at_iso
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(diagRowsAfterRelease).toHaveLength(1);
        const finalDiag = diagRowsAfterRelease[0]!;
        expect(finalDiag.id).toBe(authoritativeDiag.id);
        expect(finalDiag.run_id).toBe(authoritativeDiag.run_id);
        expect(finalDiag.blocked_code).toBeNull();
        expect(finalDiag.strategy_json).toEqual(authoritativeDiag.strategy_json);
        expect(finalDiag.sources_json).toEqual(authoritativeDiag.sources_json);
        expect(finalDiag.acceptance_checks_json).toEqual(authoritativeDiag.acceptance_checks_json);
        expect(finalDiag.limitations_json).toEqual(authoritativeDiag.limitations_json);
        expect(finalDiag.updated_at_iso).toBe(authoritativeDiag.updated_at_iso);

        const attentionCount = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
          [tenant.companyId],
        );
        expect(Number(attentionCount.rows[0]!.cnt)).toBe(0);
      } finally {
        releaseRuntimeAWaitDiag.resolve();
        poolAConnectSpy.mockRestore();
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('21) parks expired pre-claim setup on a max_retries=0 step resuming a previously checkpointed run and lets peer wake & complete (Audit 5-III F-003)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `f003-resumed-ckpt-park-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f003-resumed',
        companyName: 'Resumed Checkpoint Setup Park Co',
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'f003-resumed-zero-retry',
        maxRetries: 0,
      });

      let runtimeAModelCalls = 0;
      let runtimeBModelCalls = 0;

      const gatewayA = createMockModelGateway({
        onInvoke: () => {
          runtimeAModelCalls += 1;
          return JSON.stringify({
            type: 'ask_user',
            question: 'Confirm required scope before generating final output.',
            rationale: 'Phase 1 commits a real epoch-1 checkpoint and parks in WAITING.',
            options: ['Standard', 'Detailed'],
            resumeHint: 'Continue on the same checkpointed run once answered.',
          });
        },
      });
      const gatewayB = createMockModelGateway({
        onInvoke: () => {
          runtimeBModelCalls += 1;
          return JSON.stringify({
            type: 'complete',
            summary: 'Peer runtimeB completed resumed max_retries=0 step after expired setup park',
            outputText: 'Recovered resumed checkpoint deliverable',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: { enabled: true, autoStart: false, maxStepsPerTick: 1, maxConcurrentSteps: 1 },
      });

      const origBusAExecute = busA.execute.bind(busA);
      let injectResumeExpiredSetupFail = false;
      let interceptedResumeInit = false;
      let capturedEpoch2LeaseId: string | null = null;
      let capturedEpoch2RunId: string | null = null;

      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        if (
          injectResumeExpiredSetupFail &&
          cmd.command === 'QueryAuthorizedView' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { view?: unknown; stepId?: unknown }).view === 'GetLatestStepCheckpoint' &&
          (cmd.payload as { view?: unknown; stepId?: unknown }).stepId === task.stepId
        ) {
          injectResumeExpiredSetupFail = false;
          interceptedResumeInit = true;
          const activeLease = (
            await adminPool.query<{
              readonly id: string;
              readonly run_id: string;
              readonly epoch: string | number;
            }>(
              `SELECT id, run_id, epoch
               FROM opc.lease
               WHERE company_id = $1 AND step_id = $2 AND active = true`,
              [tenant.companyId, task.stepId],
            )
          ).rows[0]!;
          capturedEpoch2LeaseId = activeLease.id;
          capturedEpoch2RunId = activeLease.run_id;
          expect(Number(activeLease.epoch)).toBe(2);

          await adminPool.query(
            `UPDATE opc.lease
             SET expires_at = clock_timestamp() - interval '10 seconds'
             WHERE company_id = $1 AND id = $2`,
            [tenant.companyId, activeLease.id],
          );
          throw new Error('SYNTHETIC_RESUMED_HARNESS_INIT_FAILURE_WITH_EXPIRED_EPOCH2_LEASE');
        }
        return await origBusAExecute(cmd);
      });

      try {
        // Phase 1: Runtime A claims epoch 1, commits a real epoch-1 checkpoint + clarification wait.
        const tickA1 = await runtimeA.tickSteps();
        expect(tickA1.errors).toEqual([]);
        expect(tickA1.executedSteps).toBe(1);
        expect(runtimeAModelCalls).toBe(1);

        const openClar = (
          await adminPool.query<{ readonly id: string; readonly run_id: string }>(
            `SELECT id, run_id
             FROM opc.clarification_request
             WHERE company_id = $1 AND step_id = $2 AND status = 'OPEN'`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        const runId1 = openClar.run_id;

        const ckptCountPhase1 = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.checkpoint WHERE company_id = $1 AND step_id = $2 AND run_id = $3',
          [tenant.companyId, task.stepId, runId1],
        );
        expect(Number(ckptCountPhase1.rows[0]!.cnt)).toBeGreaterThanOrEqual(1);

        // Answer clarification & wake wait so step is READY_TO_RESUME on the SAME checkpointed runId1.
        await answerClarificationRequest(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `f003-resumed-answer:${randomUUID()}`,
          clarificationId: openClar.id,
          answerText: 'Proceed with the detailed executive scope.',
        });
        const hkWake1 = await runtimeB.tickHousekeeping();
        expect(hkWake1.errors).toEqual([]);
        expect(hkWake1.wokenWaits).toBeGreaterThanOrEqual(1);

        const stepBeforePhase2 = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly retry_count: number;
          }>(
            'SELECT status, epoch, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepBeforePhase2.status).toBe('READY_TO_RESUME');
        expect(Number(stepBeforePhase2.epoch)).toBe(1);
        expect(stepBeforePhase2.retry_count).toBe(0);

        // Phase 2: Runtime A resumes SAME checkpointed runId1 under pre_claim_setup (epoch 2),
        //          fails during AgentHarness init AFTER pendingPreClaim is consumed & epoch-2 lease expires,
        //          and BEFORE onBeforeExecutionHandoff -> parkExpiredSetupClaim MUST succeed despite epoch-1 checkpoint!
        injectResumeExpiredSetupFail = true;
        const tickA2 = await runtimeA.tickSteps();
        expect(interceptedResumeInit).toBe(true);
        expect(capturedEpoch2LeaseId).not.toBeNull();
        expect(capturedEpoch2RunId).toBe(runId1);
        expect(runtimeAModelCalls).toBe(1);
        expect(tickA2.executedSteps).toBe(0);
        expect(tickA2.errors.some((e) => e.startsWith('parkPreClaim('))).toBe(false);

        const stepAfterPark = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly retry_count: number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, epoch, retry_count, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepAfterPark.status).toBe('WAITING');
        expect(Number(stepAfterPark.epoch)).toBe(2);
        expect(stepAfterPark.retry_count).toBe(0);
        expect(stepAfterPark.blocked_reason).toBeNull();

        const pendingTimerWaits = (
          await adminPool.query<{
            readonly id: string;
            readonly run_id: string;
            readonly wait_kind: string;
          }>(
            `SELECT id, run_id, wait_kind
             FROM opc.wait_registration
             WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(pendingTimerWaits).toHaveLength(1);
        expect(pendingTimerWaits[0]!.wait_kind).toBe('TIMER');
        expect(pendingTimerWaits[0]!.run_id).toBe(runId1);

        // Phase 3: Peer Runtime B wakes the TIMER wait and completes the max_retries=0 step to VERIFYING.
        await adminPool.query(
          `UPDATE opc.wait_registration
           SET deadline_at = clock_timestamp() - interval '1 second'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, pendingTimerWaits[0]!.id],
        );
        const hkWake2 = await runtimeB.tickHousekeeping();
        expect(hkWake2.errors).toEqual([]);
        expect(hkWake2.wokenWaits).toBeGreaterThanOrEqual(1);

        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);
        expect(runtimeBModelCalls).toBe(1);

        const finalStep = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly retry_count: number;
          }>(
            'SELECT status, epoch, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalStep.status).toBe('VERIFYING');
        expect(Number(finalStep.epoch)).toBe(3);
        expect(finalStep.retry_count).toBe(0);

        const finalResult = (
          await adminPool.query<{ readonly run_id: string }>(
            'SELECT run_id FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalResult.run_id).toBe(runId1);
      } finally {
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('22) reconciles superseded unspent background hold transactionally on takeover without stacking two holds on an ample envelope (Audit 5-III F-010)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `f010-no-stacked-hold-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      // Ample envelope (10_000_000n) easily fits multiple step holds (<= 2_000_000n each),
      // so hold stacking would NOT be prevented by budget exhaustion.
      const ENVELOPE_CAP = 10_000_000n;
      const EXPECTED_MODEL_COST = 500_000n;
      const ACTUAL_COST_A = 10_000n;
      const ACTUAL_COST_B = 40_000n;

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'f010-takeover-hold',
        companyName: 'Takeover Unspent Hold Reconcile Co',
        envelopeCapMicroUsd: ENVELOPE_CAP,
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'f010-hold-step',
        maxRetries: 3,
      });

      const exactProfiles: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 'f010-t1-profile',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(EXPECTED_MODEL_COST),
        },
      ];

      const runtimeAStalledInModel = createDeferred<void>();
      const releaseRuntimeA = createDeferred<void>();
      const runtimeBInModelWithLiveLease = createDeferred<void>();
      const releaseRuntimeB = createDeferred<void>();

      const gatewayA = createMockModelGateway({
        costMicroUsd: ACTUAL_COST_A,
        onInvoke: async () => {
          runtimeAStalledInModel.resolve();
          await releaseRuntimeA.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'Stale epoch-1 output must be fenced',
            outputText: 'Stale epoch-1 deliverable',
          });
        },
      });
      const gatewayB = createMockModelGateway({
        costMicroUsd: ACTUAL_COST_B,
        onInvoke: async () => {
          runtimeBInModelWithLiveLease.resolve();
          await releaseRuntimeB.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'Authoritative epoch-2 takeover output',
            outputText: 'Takeover epoch-2 deliverable',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfiles,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfiles,
        },
      });

      try {
        // Phase 1: Runtime A claims epoch 1, reserves background budget (resA, HELD),
        //          and stalls inside its model call before settling usage or creating action_intent.
        const tickAPromise = runtimeA.tickSteps();
        await runtimeAStalledInModel.promise;

        const leaseA = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(leaseA.epoch)).toBe(1);

        const resRowsPhase1 = (
          await adminPool.query<{
            readonly id: string;
            readonly status: string;
            readonly held: string;
            readonly risk: string;
            readonly settled_amount: string;
          }>(
            `SELECT id, status, held, risk, settled_amount
             FROM opc.reservation
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at ASC`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(resRowsPhase1).toHaveLength(1);
        const resA = resRowsPhase1[0]!;
        expect(resA.status).toBe('HELD');
        expect(BigInt(resA.held)).toBeGreaterThan(0n);
        expect(BigInt(resA.held) * 2n).toBeLessThan(ENVELOPE_CAP);
        expect(BigInt(resA.risk)).toBe(0n);
        expect(BigInt(resA.settled_amount)).toBe(0n);

        // Phase 2: Expire Runtime A's epoch-1 lease in PG.
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, leaseA.id],
        );

        // Phase 3: Runtime B takes over (epoch 2), reserves its replacement hold (resB),
        //          and pauses INSIDE its model call while holding the live epoch-2 lease
        //          (BEFORE Runtime B completes or housekeeping runs).
        const tickBPromise = runtimeB.tickSteps();
        await runtimeBInModelWithLiveLease.promise;

        const liveLeaseB = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(liveLeaseB.epoch)).toBe(2);

        const resRowsDuringB = (
          await adminPool.query<{
            readonly id: string;
            readonly status: string;
            readonly held: string;
            readonly risk: string;
            readonly settled_amount: string;
          }>(
            `SELECT id, status, held, risk, settled_amount
             FROM opc.reservation
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at ASC`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        const resADuringB = resRowsDuringB.find((r) => r.id === resA.id);
        expect(resADuringB).toBeDefined();
        expect(resADuringB!.status).toBe('RELEASED');
        expect(BigInt(resADuringB!.held)).toBe(0n);

        const heldDuringB = resRowsDuringB.filter((r) => r.status === 'HELD');
        expect(heldDuringB).toHaveLength(1);
        const resB = heldDuringB[0]!;
        expect(resB.id).not.toBe(resA.id);
        expect(BigInt(resB.held)).toBeGreaterThan(0n);

        const envDuringB = (
          await adminPool.query<{
            readonly cap: string;
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT cap, free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(envDuringB.held)).toBe(BigInt(resB.held));
        expect(BigInt(envDuringB.free) + BigInt(envDuringB.held) + BigInt(envDuringB.actual)).toBe(
          ENVELOPE_CAP,
        );

        // Phase 4: Release Runtime B to finish VERIFYING, verify exact budget after B,
        //          then release stalled Runtime A (asserting A is fenced out and accounting stays exact).
        releaseRuntimeB.resolve();
        const tickB = await tickBPromise;
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        const envAfterB = (
          await adminPool.query<{
            readonly cap: string;
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT cap, free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(envAfterB.held)).toBe(0n);
        expect(BigInt(envAfterB.actual)).toBe(ACTUAL_COST_B);
        expect(BigInt(envAfterB.free)).toBe(ENVELOPE_CAP - ACTUAL_COST_B);

        releaseRuntimeA.resolve();
        const tickA = await tickAPromise;
        expect(tickA.executedSteps).toBe(0);
        expect(tickA.errors.join(' ')).toMatch(/stale|fencing|FENCING_EPOCH_STALE/i);

        const finalStep = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalStep.status).toBe('VERIFYING');
        expect(Number(finalStep.epoch)).toBe(2);
        expect(finalStep.blocked_reason).toBeNull();

        const finalEnv = (
          await adminPool.query<{
            readonly cap: string;
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT cap, free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        const totalSettledCost = ACTUAL_COST_A + ACTUAL_COST_B;
        expect(BigInt(finalEnv.held)).toBe(0n);
        expect(BigInt(finalEnv.actual)).toBe(totalSettledCost);
        expect(BigInt(finalEnv.free)).toBe(ENVELOPE_CAP - totalSettledCost);
        expect(BigInt(finalEnv.free) + BigInt(finalEnv.held) + BigInt(finalEnv.actual)).toBe(
          ENVELOPE_CAP,
        );
      } finally {
        releaseRuntimeB.resolve();
        releaseRuntimeA.resolve();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('23) prevents an unrunnable tenant head from starving lower-priority runnable work of the same tenant under sustained single-slot contention (Audit 5-III Session 2 F-001)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s2-f001-blocked-head-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 's2-f001-a',
        companyName: 'Continuous Runnable Tenant A',
      });
      const tenantB = await seedTenant(adminPool, busA, {
        tag: 's2-f001-b',
        companyName: 'Blocked Head Tenant B',
      });

      const stepToTenant = new Map<string, 'A' | 'B'>();
      const executedOrder: Array<{ readonly tenant: 'A' | 'B'; readonly stepId: string }> = [];

      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            const sid = String(req.metadata?.['stepId'] ?? '');
            const label = stepToTenant.get(sid);
            if (label !== undefined) {
              executedOrder.push({ tenant: label, stepId: sid });
            }
            return JSON.stringify({
              type: 'complete',
              summary: 'Fairness blocked-head rerank complete',
              outputText: 'Deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // Warm up Tenant A with 1 executed step so Tenant A has last_serviced > 0 while Tenant B has last_serviced = 0.
        const aWarmup = await createReadyT1Task(busA, {
          tenant: tenantA,
          tag: 'f001-a-warmup',
          priority: 10,
        });
        stepToTenant.set(aWarmup.stepId, 'A');
        const warmupTick = await runtime.tickSteps();
        expect(warmupTick.errors).toEqual([]);
        expect(warmupTick.executedSteps).toBe(1);
        executedOrder.length = 0;

        // Seed Tenant A with priority-10 runnable work and Tenant B with:
        //  - priority-20 unrunnable head (missing required role -> fails preflight)
        //  - priority-5 lower-priority runnable step (strictly lower priority than Tenant A!)
        const a1 = await createReadyT1Task(busA, {
          tenant: tenantA,
          tag: 'f001-a-1',
          priority: 10,
        });
        stepToTenant.set(a1.stepId, 'A');

        await createReadyT1Task(busA, {
          tenant: tenantB,
          tag: 'f001-b-blocked-1',
          priority: 20,
          requiredRoleRef: 'unavailable-specialist-role',
        });
        const bRunnable1 = await createReadyT1Task(busA, {
          tenant: tenantB,
          tag: 'f001-b-runnable-1',
          priority: 5,
        });
        stepToTenant.set(bRunnable1.stepId, 'B');

        // Tick 1: B's blocked head fails preflight; runtime MUST rerank BEFORE spending the single slot on A,
        // promoting bRunnable1 to fair_rank = 1 so Tenant B wins Tick 1 immediately!
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(1);
        expect(executedOrder).toEqual([{ tenant: 'B', stepId: bRunnable1.stepId }]);

        // Sustained single-slot contention with:
        //  - bBlocked1 STILL deferred in #preflightDeferredUntilMs (must be excluded BEFORE ROW_NUMBER())
        //  - a fresh bBlocked2 (priority 20, unavailable role) requiring mid-tick rerank again
        //  - bRunnable2 & bRunnable3 (priority 5)
        //  - continuous Tenant A priority-10 replenishment after every A execution!
        await createReadyT1Task(busA, {
          tenant: tenantB,
          tag: 'f001-b-blocked-2',
          priority: 20,
          requiredRoleRef: 'unavailable-specialist-role',
        });
        const bRunnable2 = await createReadyT1Task(busA, {
          tenant: tenantB,
          tag: 'f001-b-runnable-2',
          priority: 5,
        });
        stepToTenant.set(bRunnable2.stepId, 'B');
        const bRunnable3 = await createReadyT1Task(busA, {
          tenant: tenantB,
          tag: 'f001-b-runnable-3',
          priority: 5,
        });
        stepToTenant.set(bRunnable3.stepId, 'B');

        let aSeq = 1;
        for (let tickNo = 2; tickNo <= 5; tickNo += 1) {
          const prevLen = executedOrder.length;
          const tickRes = await runtime.tickSteps();
          expect(tickRes.errors).toEqual([]);
          expect(tickRes.executedSteps).toBe(1);
          expect(executedOrder.length).toBe(prevLen + 1);
          if (executedOrder[executedOrder.length - 1]!.tenant === 'A') {
            aSeq += 1;
            const nextA = await createReadyT1Task(busA, {
              tenant: tenantA,
              tag: `f001-a-${aSeq}`,
              priority: 10,
            });
            stepToTenant.set(nextA.stepId, 'A');
          }
        }

        // Strict alternating service across all 5 saturated single-slot ticks: zero starvation of B!
        expect(executedOrder.map((e) => e.tenant)).toEqual(['B', 'A', 'B', 'A', 'B']);
        expect(executedOrder.filter((e) => e.tenant === 'B').map((e) => e.stepId)).toEqual([
          bRunnable1.stepId,
          bRunnable2.stepId,
          bRunnable3.stepId,
        ]);
      } finally {
        await runtime.stop();
      }
    });
  }, 60_000);

  it('24) selects and replaces an expired worker hold on a strictly 1-step exhausted envelope (raw free === 0) via step lane alone without housekeeping (Audit 5-III Session 2 F-002)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `s2-f002-tight-envelope-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      // Envelope cap fits STRICTLY ONE step hold: once Runtime A reserves, raw envelope.free === 0n!
      const ENVELOPE_CAP = 500_000n;
      const EXPECTED_MODEL_COST = 500_000n;
      const ACTUAL_COST_A = 10_000n;
      const ACTUAL_COST_B = 40_000n;

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's2-f002-tight',
        companyName: 'One-Step Exhausted Envelope Takeover Co',
        envelopeCapMicroUsd: ENVELOPE_CAP,
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 's2-f002-step',
        maxRetries: 3,
      });

      const exactProfiles: readonly ExecutionProfileCandidate[] = [
        {
          profileId: 's2-f002-t1-profile',
          supportedTiers: ['T1'],
          modelId: 'mock-batch5-model',
          providerId: 'mock-batch5',
          dataRegions: ['us-east-1', 'local'],
          capabilities: ['streaming', 'json_mode', 'tool_calls'],
          maxSensitivity: 'confidential',
          qualityScore: 90,
          expectedLatencyMs: 200,
          expectedModelCostMicroUsd: microUsd(EXPECTED_MODEL_COST),
        },
      ];

      const runtimeAStalledInModel = createDeferred<void>();
      const releaseRuntimeA = createDeferred<void>();
      const runtimeBInModel = createDeferred<void>();
      const releaseRuntimeB = createDeferred<void>();

      const gatewayA = createMockModelGateway({
        costMicroUsd: ACTUAL_COST_A,
        onInvoke: async () => {
          runtimeAStalledInModel.resolve();
          await releaseRuntimeA.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'Stale epoch-1 output must be fenced',
            outputText: 'Stale epoch-1 deliverable',
          });
        },
      });
      const gatewayB = createMockModelGateway({
        costMicroUsd: ACTUAL_COST_B,
        onInvoke: async () => {
          runtimeBInModel.resolve();
          await releaseRuntimeB.promise;
          return JSON.stringify({
            type: 'complete',
            summary: 'Takeover on 1-step envelope succeeded',
            outputText: 'Authoritative epoch-2 deliverable',
          });
        },
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gatewayA,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfiles,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: gatewayB,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          profileCandidates: exactProfiles,
        },
      });

      try {
        // Phase 1: Runtime A claims epoch 1, consumes the entire 1-step envelope (raw free === 0n),
        // and stalls inside its model call with zero usage settled and zero action_intent.
        const tickAPromise = runtimeA.tickSteps();
        await runtimeAStalledInModel.promise;

        const leaseA = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number }>(
            `SELECT id, epoch
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(Number(leaseA.epoch)).toBe(1);

        const resA = (
          await adminPool.query<{
            readonly id: string;
            readonly status: string;
            readonly held: string;
            readonly risk: string;
            readonly settled_amount: string;
          }>(
            `SELECT id, status, held, risk, settled_amount
             FROM opc.reservation
             WHERE company_id = $1 AND step_id = $2`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(resA.status).toBe('HELD');
        expect(BigInt(resA.held)).toBe(ENVELOPE_CAP);
        expect(BigInt(resA.risk)).toBe(0n);
        expect(BigInt(resA.settled_amount)).toBe(0n);

        // Phase 2: Expire Runtime A's epoch-1 lease in PG WITHOUT releasing resA and WITHOUT running housekeeping!
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, leaseA.id],
        );

        // Confirm raw envelope.free === 0n and resA is STILL HELD immediately before Runtime B's step tick.
        const envBeforeB = (
          await adminPool.query<{
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(envBeforeB.free)).toBe(0n);
        expect(BigInt(envBeforeB.held)).toBe(ENVELOPE_CAP);

        const resABeforeB = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.reservation WHERE company_id = $1 AND id = $2',
            [tenant.companyId, resA.id],
          )
        ).rows[0]!;
        expect(resABeforeB.status).toBe('HELD');

        // Phase 3: Run ONLY Runtime B's step lane (tickSteps) — NO housekeeping sweep!
        // Runtime B must include reclaimable superseded same-step held balance in its scan + preflight estimate,
        // reach reserveBudget, transactionally release resA and fund resB, and complete the step to VERIFYING!
        const tickBPromise = runtimeB.tickSteps();
        await runtimeBInModel.promise;

        const resDuringB = (
          await adminPool.query<{
            readonly id: string;
            readonly status: string;
            readonly held: string;
          }>(
            `SELECT id, status, held
             FROM opc.reservation
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at ASC`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        const resADuringB = resDuringB.find((r) => r.id === resA.id);
        expect(resADuringB?.status).toBe('RELEASED');
        expect(BigInt(resADuringB!.held)).toBe(0n);
        const heldDuringB = resDuringB.filter((r) => r.status === 'HELD');
        expect(heldDuringB).toHaveLength(1);
        expect(heldDuringB[0]!.id).not.toBe(resA.id);
        expect(BigInt(heldDuringB[0]!.held)).toBe(ENVELOPE_CAP);

        releaseRuntimeB.resolve();
        const tickB = await tickBPromise;
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        const stepAfterB = (
          await adminPool.query<{ readonly status: string; readonly epoch: string | number }>(
            'SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepAfterB.status).toBe('VERIFYING');
        expect(Number(stepAfterB.epoch)).toBe(2);

        const envAfterB = (
          await adminPool.query<{
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(envAfterB.held)).toBe(0n);
        expect(BigInt(envAfterB.actual)).toBe(ACTUAL_COST_B);
        expect(BigInt(envAfterB.free)).toBe(ENVELOPE_CAP - ACTUAL_COST_B);

        // Release stalled Runtime A -> fenced out, exact conservation preserved!
        releaseRuntimeA.resolve();
        const tickA = await tickAPromise;
        expect(tickA.executedSteps).toBe(0);
        expect(tickA.errors.join(' ')).toMatch(/stale|fencing|FENCING_EPOCH_STALE/i);

        const finalEnv = (
          await adminPool.query<{
            readonly free: string;
            readonly held: string;
            readonly actual: string;
          }>(
            'SELECT free, held, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
            [tenant.companyId, tenant.envelopeId],
          )
        ).rows[0]!;
        expect(BigInt(finalEnv.held)).toBe(0n);
        expect(BigInt(finalEnv.actual)).toBe(ACTUAL_COST_A + ACTUAL_COST_B);
        expect(BigInt(finalEnv.free) + BigInt(finalEnv.held) + BigInt(finalEnv.actual)).toBe(
          ENVELOPE_CAP,
        );
      } finally {
        releaseRuntimeB.resolve();
        releaseRuntimeA.resolve();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('25) recovers expired pre_claim_setup lease on a max_retries=0 step via housekeeping lane after worker FORBIDDEN/crash while refusing leases with execution evidence (Audit 5-III Session 2 F-003)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `s2-f003-hk-setup-recover-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's2-f003-hk',
        companyName: 'Housekeeping Setup Recovery Co',
      });

      // Add a healthy second worker so peer Runtime B can execute after Worker 1 loses step.result.submit!
      const worker2Res = await createPrincipal(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.founderPrincipalId,
        idempotencyKey: `s2-f003-worker2-${randomUUID()}`,
        kind: 'agent',
        agentLifecycle: 'ACTIVE',
        name: 'Healthy Peer Worker 2',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route', 'view.query'],
      });
      const worker2Id = worker2Res.result.principalId;

      // Sub-case A: max_retries = 0 step with REASSIGN_QUALIFIED so Worker 1 claims first and healthy Worker 2
      // can fail over & complete after Worker 1 loses step.result.submit and housekeeping recovers the expired setup lease.
      const recoverableTask = await createReadyT1Task(busA, {
        tenant,
        tag: 's2-f003-recoverable',
        assignedPrincipalId: null,
        fallbackPolicy: 'REASSIGN_QUALIFIED',
        maxRetries: 0,
      });

      // Intercept right AFTER Runtime A's ClaimStep (pre_claim_setup) succeeds and expire Worker 1's
      // step.result.submit grant during harness initialization so BOTH handoff and registerWait return FORBIDDEN
      // while the lease is still unexpired (matching the exact F-003 counterexample!).
      let revokedWorker1Submit = false;
      const origBusAExecute = busA.execute.bind(busA);
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        const res = await origBusAExecute(cmd);
        if (
          !revokedWorker1Submit &&
          cmd.command === 'ClaimStep' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { claimMode?: unknown }).claimMode === 'pre_claim_setup'
        ) {
          revokedWorker1Submit = true;
          await adminPool.query(
            `UPDATE opc.grant_record
             SET expires_at = clock_timestamp() - interval '1 second'
             WHERE company_id = $1
               AND principal_id = $2
               AND permission = 'step.result.submit'`,
            [tenant.companyId, cmd.actorPrincipalId],
          );
        }
        return res;
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            JSON.stringify({
              type: 'complete',
              summary: 'Worker 1 should never reach model after submit grant expires',
              outputText: 'Unreachable',
            }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            JSON.stringify({
              type: 'complete',
              summary: 'Recovered max_retries=0 step completed by healthy Worker 2',
              outputText: 'Housekeeping recovery deliverable',
            }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // 1. Runtime A claims in pre_claim_setup, loses step.result.submit before handoff, and fails cleanup registerWait with FORBIDDEN.
        const tickA = await runtimeA.tickSteps();
        expect(revokedWorker1Submit).toBe(true);
        expect(tickA.executedSteps).toBe(0);
        expect(tickA.errors.length).toBeGreaterThanOrEqual(1);

        const stuckStep = (
          await adminPool.query<{ readonly status: string; readonly retry_count: number }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, recoverableTask.stepId],
          )
        ).rows[0]!;
        expect(stuckStep.status).toBe('RUNNING');
        expect(stuckStep.retry_count).toBe(0);

        const waitsBeforeExpiry = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.wait_registration WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, recoverableTask.stepId],
          )
        ).rows[0]!;
        expect(Number(waitsBeforeExpiry.cnt)).toBe(0);

        // 2. Expire the abandoned setup lease in PG.
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND step_id = $2 AND active = true`,
          [tenant.companyId, recoverableTask.stepId],
        );

        // 3. Peer Runtime B's housekeeping lane discovers the expired pre_claim_setup lease from persisted DB evidence,
        //    parks it via parkExpiredSetupClaim, and wakes it to READY_TO_RESUME in the same housekeeping tick!
        const hkB = await runtimeB.tickHousekeeping();
        expect(hkB.errors).toEqual([]);
        expect(hkB.wokenWaits).toBeGreaterThanOrEqual(1);

        const stepAfterHk = (
          await adminPool.query<{ readonly status: string; readonly retry_count: number }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, recoverableTask.stepId],
          )
        ).rows[0]!;
        expect(stepAfterHk.status).toBe('READY_TO_RESUME');
        expect(stepAfterHk.retry_count).toBe(0);

        // 4. Peer Runtime B's step lane executes the recovered max_retries=0 step on healthy Worker 2 to VERIFYING!
        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);

        const finalRecoverable = (
          await adminPool.query<{ readonly status: string; readonly retry_count: number }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, recoverableTask.stepId],
          )
        ).rows[0]!;
        expect(finalRecoverable.status).toBe('VERIFYING');
        expect(finalRecoverable.retry_count).toBe(0);

        // Sub-case B (Negative guard): an expired pre_claim_setup lease WITH a committed opc.checkpoint
        // under that lease MUST NOT be parked by housekeeping (retry limit max_retries=0 preserved!).
        const executedTask = await createReadyT1Task(busB, {
          tenant,
          tag: 's2-f003-with-checkpoint',
          assignedPrincipalId: worker2Id,
          maxRetries: 0,
        });
        const setupClaimWithEvidence = await claimStep(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: worker2Id,
          stepId: executedTask.stepId,
          idempotencyKey: `s2-f003-neg-claim-${randomUUID()}`,
          leaseTtlMs: 30_000,
          claimMode: 'pre_claim_setup',
        });
        await submitStepOutcome(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: worker2Id,
          idempotencyKey: `s2-f003-neg-cp-${randomUUID()}`,
          kind: 'checkpoint',
          stepId: executedTask.stepId,
          runId: setupClaimWithEvidence.result.runId,
          leaseId: setupClaimWithEvidence.result.leaseId,
          fencingEpoch: setupClaimWithEvidence.result.fencingEpoch,
          payload: { phase: 'already_started_execution' },
        });
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, setupClaimWithEvidence.result.leaseId],
        );

        const hkNeg = await runtimeB.tickHousekeeping();
        expect(hkNeg.errors).toEqual([]);
        expect(hkNeg.wokenWaits).toBe(0);

        const negStep = (
          await adminPool.query<{ readonly status: string; readonly retry_count: number }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, executedTask.stepId],
          )
        ).rows[0]!;
        expect(negStep.status).toBe('RUNNING');
        expect(negStep.retry_count).toBe(0);

        const negWaits = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.wait_registration WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, executedTask.stepId],
          )
        ).rows[0]!;
        expect(Number(negWaits.cnt)).toBe(0);
      } finally {
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('26) rejects obsolete verification handoff and wait Attention notifications inside the Attention transaction (even with unchanged step.epoch) (Audit 5-III Session 2 F-004)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `s2-f004-obsolete-attn-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's2-f004-attn',
        companyName: 'Obsolete Attention Fence Co',
      });

      // Seed an ACTIVE cognitive strategy with verification_tier = 'rubric' so T1 completion
      // routes through #enqueueVerificationAttentionBestEffort!
      const shaHex = (tag: string): string => createHash('sha256').update(tag).digest('hex');
      const expId = randomUUID();
      await adminPool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES ($1, $2, 'S2 F004 Verification Holdout', 'COMPLETED', $3, 'ds://f004', $4, $5, $6)`,
        [
          tenant.companyId,
          expId,
          shaHex('s2-f004-proto'),
          shaHex('s2-f004-holdout'),
          shaHex('s2-f004-rubric'),
          tenant.founderPrincipalId,
        ],
      );
      await adminPool.query(
        `INSERT INTO opc.cognitive_strategy_profile (
           id, company_id, name, domain, tier, model_ref, deterministic_program_ref,
           rag_config_json, capabilities_json, cost_profile_json,
           verification_tier, reasoning_effort, data_residency,
           quality_lower_bound_bps, fit_score_bps, status, experiment_id, approved_by_principal_id
         ) VALUES (
           $1, $2, 's2-f004-rubric-t1', 'general', 'T1', 'mock-batch5-model', NULL,
           $3::jsonb, $4::jsonb, $5::jsonb,
           'rubric', 'low', 'us-east-1',
           9200, 9100, 'ACTIVE', $6, $7
         )`,
        [
          randomUUID(),
          tenant.companyId,
          JSON.stringify({ topK: 4 }),
          JSON.stringify({
            allowedResidencies: ['us-east-1', 'local'],
            supportedModalities: ['text'],
            supportsStructuredOutput: true,
            supportsTools: true,
            supportsReasoningEffort: false,
            versionPinned: true,
          }),
          JSON.stringify({
            inferenceCostMicroUsd: '1000',
            retrievalCostMicroUsd: '0',
            toolCostMicroUsd: '0',
            verificationCostMicroUsd: '0',
            reworkProbUpperBps: 0,
            reworkCostMicroUsd: '0',
            delayLossMicroUsd: '0',
            scarceQuotaOpportunityCostMicroUsd: '0',
            tailLatencyMs: 200,
          }),
          expId,
          tenant.founderPrincipalId,
        ],
      );

      // --- Sub-case A: Obsolete Verification Handoff Attention ---
      const verifyTask = await createReadyT1Task(busA, {
        tenant,
        tag: 's2-f004-verify',
      });

      const pausedBeforeVerifyAttn = createDeferred<void>();
      const releaseVerifyAttn = createDeferred<void>();
      let capturedVerifyAttnError: unknown = null;

      const pausedBeforeWaitAttn = createDeferred<void>();
      const releaseWaitAttn = createDeferred<void>();
      let capturedClarificationId: string | null = null;
      let capturedWaitAttnError: unknown = null;

      const origBusAExecute = busA.execute.bind(busA);
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        const payloadObj =
          typeof cmd.payload === 'object' && cmd.payload !== null
            ? (cmd.payload as Record<string, unknown>)
            : null;
        if (
          cmd.command === 'RouteOrgRequest' &&
          payloadObj?.['action'] === 'enqueue_attention_item' &&
          payloadObj?.['category'] === 'verification_handoff'
        ) {
          pausedBeforeVerifyAttn.resolve();
          await releaseVerifyAttn.promise;
          try {
            return await origBusAExecute(cmd);
          } catch (err: unknown) {
            capturedVerifyAttnError = err;
            throw err;
          }
        }
        if (
          cmd.command === 'RouteOrgRequest' &&
          payloadObj?.['action'] === 'enqueue_attention_item' &&
          payloadObj?.['category'] === 'step_waiting_clarification'
        ) {
          pausedBeforeWaitAttn.resolve();
          await releaseWaitAttn.promise;
          try {
            return await origBusAExecute(cmd);
          } catch (err: unknown) {
            capturedWaitAttnError = err;
            throw err;
          }
        }
        const res = await origBusAExecute(cmd);
        if (
          cmd.command === 'SubmitStepOutcome' &&
          payloadObj?.['kind'] === 'request_clarification'
        ) {
          const out = res.result as { readonly clarificationId?: unknown };
          if (typeof out.clarificationId === 'string') {
            capturedClarificationId = out.clarificationId;
          }
        }
        return res;
      });

      let modelMode: 'complete' | 'ask_user' = 'complete';
      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            modelMode === 'complete'
              ? JSON.stringify({
                  type: 'complete',
                  summary: 'Deliverable ready for independent rubric verification',
                  outputText: 'Rubric-verified deliverable body',
                })
              : JSON.stringify({
                  type: 'ask_user',
                  question: 'Confirm scope boundary before continuing?',
                  rationale: 'Need founder decision to proceed.',
                  options: ['Narrow', 'Full'],
                  resumeHint: 'Continue once founder answers.',
                }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
        },
      });

      try {
        // Run Sub-case A: pause Runtime A right BEFORE its verification_handoff enqueueAttentionItem executes.
        const tickVerifyPromise = runtimeA.tickSteps();
        await pausedBeforeVerifyAttn.promise;

        // Independent verifier (Founder != Worker, SoD satisfied) passes the pending step_result BEFORE Attention commits!
        await verifyStep(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `s2-f004-pass-${randomUUID()}`,
          stepId: verifyTask.stepId,
          verdict: 'PASS',
          evidenceRef: 'ev://s2-f004-independent-pass',
        });

        const stepAfterVerify = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, verifyTask.stepId],
          )
        ).rows[0]!;
        expect(stepAfterVerify.status).toBe('SUCCEEDED');

        releaseVerifyAttn.resolve();
        const tickVerify = await tickVerifyPromise;
        expect(tickVerify.errors).toEqual([]);
        expect(tickVerify.executedSteps).toBe(1);
        expect(tickVerify.enqueuedAttentionItems).toBe(0);

        expect(capturedVerifyAttnError).toBeInstanceOf(OpcError);
        const verifyErr = capturedVerifyAttnError as OpcError;
        expect(verifyErr.code).toBe('CONFLICT_CAS');
        expect(verifyErr.details?.['staleStepPrecondition']).toBe(true);
        expect(verifyErr.details?.['mode']).toBe('verifying_result');

        const verifyAttnCount = (
          await adminPool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.attention_item
             WHERE company_id = $1 AND category = 'verification_handoff'`,
            [tenant.companyId],
          )
        ).rows[0]!;
        expect(Number(verifyAttnCount.cnt)).toBe(0);

        // --- Sub-case B: Obsolete Clarification Wait Attention with UNCHANGED step.epoch! ---
        modelMode = 'ask_user';
        const waitTask = await createReadyT1Task(busA, {
          tenant,
          tag: 's2-f004-wait',
        });

        const tickWaitPromise = runtimeA.tickSteps();
        await pausedBeforeWaitAttn.promise;
        expect(capturedClarificationId).not.toBeNull();

        const stepBeforeWake = (
          await adminPool.query<{ readonly status: string; readonly epoch: string | number }>(
            'SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;
        expect(stepBeforeWake.status).toBe('WAITING');
        expect(Number(stepBeforeWake.epoch)).toBe(1);

        // Founder answers the clarification and Runtime B wakes the wait (WAITING -> READY_TO_RESUME)
        // WITHOUT claiming a new lease so step.epoch REMAINS 1 (unchanged)!
        await answerClarificationRequest(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `s2-f004-answer-${randomUUID()}`,
          clarificationId: capturedClarificationId!,
          answerText: 'Use the narrow scope.',
        });
        const hkWake = await runtimeB.tickHousekeeping();
        expect(hkWake.errors).toEqual([]);
        expect(hkWake.wokenWaits).toBeGreaterThanOrEqual(1);

        const stepAfterWake = (
          await adminPool.query<{ readonly status: string; readonly epoch: string | number }>(
            'SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;
        expect(stepAfterWake.status).toBe('READY_TO_RESUME');
        expect(Number(stepAfterWake.epoch)).toBe(1);

        const pendingWaitsAfterWake = (
          await adminPool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.wait_registration
             WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'`,
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;
        expect(Number(pendingWaitsAfterWake.cnt)).toBe(0);

        // Release Runtime A's obsolete WAITING_CLARIFICATION enqueueAttentionItem -> MUST reject with CONFLICT_CAS!
        releaseWaitAttn.resolve();
        const tickWait = await tickWaitPromise;
        expect(tickWait.errors).toEqual([]);
        expect(tickWait.executedSteps).toBe(1);
        expect(tickWait.enqueuedAttentionItems).toBe(0);

        expect(capturedWaitAttnError).toBeInstanceOf(OpcError);
        const waitErr = capturedWaitAttnError as OpcError;
        expect(waitErr.code).toBe('CONFLICT_CAS');
        expect(waitErr.details?.['staleStepPrecondition']).toBe(true);
        expect(waitErr.details?.['mode']).toBe('post_claim_lease');

        const waitAttnCount = (
          await adminPool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.attention_item
             WHERE company_id = $1 AND category IN ('step_waiting_clarification', 'step_waiting_approval')`,
            [tenant.companyId],
          )
        ).rows[0]!;
        expect(Number(waitAttnCount.cnt)).toBe(0);
      } finally {
        releaseVerifyAttn.resolve();
        releaseWaitAttn.resolve();
        busASpy.mockRestore();
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('27) preserves scan progress across ticks when 256 blocked steps exhaust inspection budget on a short final page even after 15s deferrals expire (Audit 5-III Session 2 F-001)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s2-f001-inspection-cap-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's2-f001-cap',
        companyName: 'Inspection Cap Backlog Co',
      });

      // Seed 256 higher-priority (priority=20) steps that fail role preflight + 2 lower-priority (priority=5)
      // runnable steps on the same tenant. With maxStepsPerTick=1, scanLimit=16, maxCandidatesPerTick=256:
      // Tick 1's 256th query returns a short page of 3 rows [blocked_256, runnable_1, runnable_2] (< 16),
      // hitting the inspection cap on row[0] while runnable_1 & runnable_2 remain uninspected.
      const blockedTask = await createTask(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.founderPrincipalId,
        idempotencyKey: `s2-f001-blocked-256-${randomUUID()}`,
        title: 'Blocked Backlog 256 Steps',
        priority: 20,
        envelopeId: tenant.envelopeId,
        steps: Array.from({ length: 256 }, (_, idx) => ({
          stepKey: `blk_${idx + 1}`,
          title: `Blocked Step ${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenant.workerPrincipalId,
          requiredRoleRef: 'missing-f001-specialist-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.founderPrincipalId,
        idempotencyKey: `s2-f001-blocked-ready-${randomUUID()}`,
        taskId: blockedTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const runnableTask = await createTask(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.founderPrincipalId,
        idempotencyKey: `s2-f001-runnable-2-${randomUUID()}`,
        title: 'Lower Priority Runnable Steps',
        priority: 5,
        envelopeId: tenant.envelopeId,
        steps: [
          {
            stepKey: 'run_1',
            title: 'Runnable Step 1',
            executionTier: 'T1',
            assignedPrincipalId: tenant.workerPrincipalId,
          },
          {
            stepKey: 'run_2',
            title: 'Runnable Step 2',
            executionTier: 'T1',
            assignedPrincipalId: tenant.workerPrincipalId,
          },
        ],
      });
      await transitionTask(busA, {
        companyId: tenant.companyId,
        actorPrincipalId: tenant.founderPrincipalId,
        idempotencyKey: `s2-f001-runnable-ready-${randomUUID()}`,
        taskId: runnableTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const runnableStepIds = runnableTask.result.steps.map((s) => s.stepId);

      const executedStepIds: string[] = [];
      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            executedStepIds.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'Dispatched past 256 blocked backlog',
              outputText: 'F-001 backlog recovery deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          enableAttentionRouting: false,
        },
      });

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const dateNowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realDateNow() + clockOffsetMs);

      try {
        // Tick 1: exhausts the 256-candidate inspection budget on the short final page without clearing progress.
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(executedStepIds).toEqual([]);

        // Simulate a 20-second polling interval so ALL 15-second preflight deferrals expire before Tick 2.
        clockOffsetMs += 20_000;

        // Tick 2: MUST skip past all 256 blocked steps and immediately dispatch runnable step #1!
        const tick2 = await runtime.tickSteps();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(1);
        expect(runnableStepIds).toContain(executedStepIds[0]);

        const step1Row = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, executedStepIds[0]],
          )
        ).rows[0]!;
        expect(step1Row.status).toBe('VERIFYING');

        // Simulate another 20-second polling interval before Tick 3.
        clockOffsetMs += 20_000;

        // Tick 3: MUST dispatch runnable step #2 without getting trapped behind the 256 blocked steps!
        const tick3 = await runtime.tickSteps();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(2);
        expect(new Set(executedStepIds)).toEqual(new Set(runnableStepIds));

        const finalRunnableRows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenant.companyId, runnableStepIds],
          )
        ).rows;
        expect(finalRunnableRows).toHaveLength(2);
        for (const row of finalRunnableRows) {
          expect(row.status).toBe('VERIFYING');
        }
      } finally {
        dateNowSpy.mockRestore();
        await runtime.stop();
      }
    });
  }, 90_000);

  it('28) routes peer step lane arriving first on an expired setup-only lease through TIMER recovery without marking run LOST or consuming a retry (Audit 5-III Session 2 F-003)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, poolB, busA, busB }) => {
      const artifactDir = join(tempRoot, `s2-f003-step-lane-first-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);
      const storeB = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's2-f003-step-first',
        companyName: 'Step Lane Setup Recovery Co',
      });

      // maxRetries = 1 (retry_count = 0): previously, peer step lane arriving before housekeeping
      // would reclaim directly, mark the checkpointed run LOST, and burn the sole execution retry!
      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 's2-f003-retry-preserved',
        maxRetries: 1,
      });

      let runtimeBModelCalls = 0;
      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            JSON.stringify({
              type: 'ask_user',
              question: 'Confirm output format before finalizing?',
              rationale: 'Phase 1 commits a real checkpoint under runId1 and waits for answer.',
              options: ['Markdown', 'JSON'],
              resumeHint: 'Resume runId1 with founder preference.',
            }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });
      const runtimeB = new OpcServerBackgroundRuntime({
        pool: poolB,
        bus: busB,
        artifactStore: storeB,
        modelGateway: createMockModelGateway({
          onInvoke: () => {
            runtimeBModelCalls += 1;
            return JSON.stringify({
              type: 'complete',
              summary: 'Completed on resumed runId1 with retry_count preserved at 0',
              outputText: 'Step-lane TIMER recovery deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // Phase 1: Runtime A claims epoch 1, commits a real checkpoint under runId1, and enters WAITING_CLARIFICATION.
        const tickA1 = await runtimeA.tickSteps();
        expect(tickA1.errors).toEqual([]);
        expect(tickA1.executedSteps).toBe(1);

        const openClar = (
          await adminPool.query<{ readonly id: string; readonly run_id: string }>(
            `SELECT id, run_id
             FROM opc.clarification_request
             WHERE company_id = $1 AND step_id = $2 AND status = 'OPEN'`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        const runId1 = openClar.run_id;

        const ckptCount = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.checkpoint WHERE company_id = $1 AND step_id = $2 AND run_id = $3',
            [tenant.companyId, task.stepId, runId1],
          )
        ).rows[0]!;
        expect(Number(ckptCount.cnt)).toBeGreaterThanOrEqual(1);

        // Founder answers and wakes wait -> step is READY_TO_RESUME on runId1 (retry_count === 0).
        await answerClarificationRequest(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `s2-f003-step-first-ans-${randomUUID()}`,
          clarificationId: openClar.id,
          answerText: 'Deliver in Markdown format.',
        });
        const hkWake = await runtimeB.tickHousekeeping();
        expect(hkWake.errors).toEqual([]);
        expect(hkWake.wokenWaits).toBeGreaterThanOrEqual(1);

        // Phase 2: Acquire a pre_claim_setup lease (epoch 2) on runId1 with ZERO epoch-2 execution evidence
        // (simulating worker exit during pre-handoff setup) and expire epoch-2 lease in PG.
        const setupEpoch2 = await claimStep(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          stepId: task.stepId,
          idempotencyKey: `s2-f003-setup-epoch2-${randomUUID()}`,
          leaseTtlMs: 30_000,
          claimMode: 'pre_claim_setup',
        });
        expect(setupEpoch2.result.runId).toBe(runId1);
        expect(setupEpoch2.result.fencingEpoch).toBe(2);

        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, setupEpoch2.result.leaseId],
        );

        // Phase 3: Peer step lane arrives FIRST (NO housekeeping run!).
        // First prove kernel claimStep directly refuses destructive reclaim and preserves runId1 + retry_count=0.
        let directClaimErr: unknown = null;
        try {
          await claimStep(busB, {
            companyId: tenant.companyId,
            actorPrincipalId: tenant.workerPrincipalId,
            stepId: task.stepId,
            idempotencyKey: `s2-f003-direct-reclaim-${randomUUID()}`,
            leaseTtlMs: 30_000,
            claimMode: 'pre_claim_setup',
          });
        } catch (err: unknown) {
          directClaimErr = err;
        }
        expect(directClaimErr).toBeInstanceOf(OpcError);
        const claimOpcErr = directClaimErr as OpcError;
        expect(claimOpcErr.code).toBe('CONFLICT_CAS');
        expect(claimOpcErr.details?.['expiredSetupLeaseOnly']).toBe(true);
        expect(claimOpcErr.details?.['runId']).toBe(runId1);
        expect(claimOpcErr.details?.['fencingEpoch']).toBe(2);

        const stateAfterBlockedReclaim = (
          await adminPool.query<{
            readonly step_status: string;
            readonly retry_count: number;
            readonly step_epoch: string | number;
            readonly run_status: string;
          }>(
            `SELECT s.status AS step_status, s.retry_count, s.epoch AS step_epoch, r.status AS run_status
             FROM opc.step s
             JOIN opc.run r ON r.company_id = s.company_id AND r.id = $3
             WHERE s.company_id = $1 AND s.id = $2`,
            [tenant.companyId, task.stepId, runId1],
          )
        ).rows[0]!;
        expect(stateAfterBlockedReclaim.step_status).toBe('RUNNING');
        expect(stateAfterBlockedReclaim.retry_count).toBe(0);
        expect(Number(stateAfterBlockedReclaim.step_epoch)).toBe(2);
        expect(stateAfterBlockedReclaim.run_status).toBe('RUNNING');

        // Now run peer Runtime B's step lane ONLY (still ZERO housekeeping!):
        // Runtime B must route setup-only expiry via parkExpiredSetupClaim + wakeDueWaits,
        // reclaim READY_TO_RESUME on the SAME runId1, preserve retry_count === 0, and complete to VERIFYING!
        const tickB = await runtimeB.tickSteps();
        expect(tickB.errors).toEqual([]);
        expect(tickB.executedSteps).toBe(1);
        expect(runtimeBModelCalls).toBe(1);

        const finalStep = (
          await adminPool.query<{
            readonly status: string;
            readonly retry_count: number;
            readonly epoch: string | number;
          }>(
            'SELECT status, retry_count, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalStep.status).toBe('VERIFYING');
        expect(finalStep.retry_count).toBe(0);
        expect(Number(finalStep.epoch)).toBe(3);

        const runsForStep = (
          await adminPool.query<{ readonly id: string; readonly attempt_no: number; readonly status: string }>(
            'SELECT id, attempt_no, status FROM opc.run WHERE company_id = $1 AND step_id = $2 ORDER BY attempt_no ASC',
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(runsForStep).toHaveLength(1);
        expect(runsForStep[0]!.id).toBe(runId1);
        expect(runsForStep[0]!.attempt_no).toBe(1);
        expect(runsForStep[0]!.status).not.toBe('LOST');

        const finalResult = (
          await adminPool.query<{ readonly run_id: string }>(
            'SELECT run_id FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalResult.run_id).toBe(runId1);

        const timerWaits = (
          await adminPool.query<{ readonly state: string; readonly run_id: string }>(
            `SELECT state, run_id
             FROM opc.wait_registration
             WHERE company_id = $1 AND step_id = $2 AND wait_kind = 'TIMER'`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(timerWaits).toHaveLength(1);
        expect(timerWaits[0]!.state).toBe('CONSUMED');
        expect(timerWaits[0]!.run_id).toBe(runId1);

        // --- Sub-case B (Audit 5-III Session 3 F-002): max_retries = 0 (at retry limit) ---
        // Peer step lane MUST discover and recover an expired setup-only pre_claim_setup lease
        // even when retry_count === max_retries === 0 and housekeeping is completely paused!
        const zeroRetryTask = await createReadyT1Task(busA, {
          tenant,
          tag: 's3-f002-max-retries-0',
          maxRetries: 0,
        });
        const zeroRetrySetupClaim = await claimStep(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          stepId: zeroRetryTask.stepId,
          idempotencyKey: `s3-f002-setup-zero-retry-${randomUUID()}`,
          leaseTtlMs: 30_000,
          claimMode: 'pre_claim_setup',
        });
        const zeroRetryRunId = zeroRetrySetupClaim.result.runId;
        expect(zeroRetrySetupClaim.result.fencingEpoch).toBe(1);

        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, zeroRetrySetupClaim.result.leaseId],
        );

        // Run peer Runtime B's step lane ONLY (ZERO housekeeping ticks!):
        const beforeZeroRetryCalls = runtimeBModelCalls;
        const tickBZero = await runtimeB.tickSteps();
        expect(tickBZero.errors).toEqual([]);
        expect(tickBZero.executedSteps).toBe(1);
        expect(runtimeBModelCalls).toBe(beforeZeroRetryCalls + 1);

        const zeroRetryFinalStep = (
          await adminPool.query<{
            readonly status: string;
            readonly retry_count: number;
            readonly max_retries: number;
            readonly epoch: string | number;
          }>(
            'SELECT status, retry_count, max_retries, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, zeroRetryTask.stepId],
          )
        ).rows[0]!;
        expect(zeroRetryFinalStep.status).toBe('VERIFYING');
        expect(zeroRetryFinalStep.retry_count).toBe(0);
        expect(zeroRetryFinalStep.max_retries).toBe(0);
        expect(Number(zeroRetryFinalStep.epoch)).toBe(2);

        const zeroRetryRuns = (
          await adminPool.query<{ readonly id: string; readonly attempt_no: number; readonly status: string }>(
            'SELECT id, attempt_no, status FROM opc.run WHERE company_id = $1 AND step_id = $2 ORDER BY attempt_no ASC',
            [tenant.companyId, zeroRetryTask.stepId],
          )
        ).rows;
        expect(zeroRetryRuns).toHaveLength(1);
        expect(zeroRetryRuns[0]!.id).toBe(zeroRetryRunId);
        expect(zeroRetryRuns[0]!.attempt_no).toBe(1);
        expect(zeroRetryRuns[0]!.status).not.toBe('LOST');

        const zeroRetryResult = (
          await adminPool.query<{ readonly run_id: string }>(
            'SELECT run_id FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, zeroRetryTask.stepId],
          )
        ).rows[0]!;
        expect(zeroRetryResult.run_id).toBe(zeroRetryRunId);

        const zeroRetryTimerWaits = (
          await adminPool.query<{ readonly state: string; readonly run_id: string }>(
            `SELECT state, run_id
             FROM opc.wait_registration
             WHERE company_id = $1 AND step_id = $2 AND wait_kind = 'TIMER'`,
            [tenant.companyId, zeroRetryTask.stepId],
          )
        ).rows;
        expect(zeroRetryTimerWaits).toHaveLength(1);
        expect(zeroRetryTimerWaits[0]!.state).toBe('CONSUMED');
        expect(zeroRetryTimerWaits[0]!.run_id).toBe(zeroRetryRunId);

        // Negative guard on step lane: expired pre_claim_setup lease at max_retries = 0 WITH
        // committed execution evidence (checkpoint) MUST NOT be selected or recovered by step lane.
        const zeroRetryWithEvidenceTask = await createReadyT1Task(busA, {
          tenant,
          tag: 's3-f002-max-retries-0-evidenced',
          maxRetries: 0,
        });
        const evidencedClaim = await claimStep(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          stepId: zeroRetryWithEvidenceTask.stepId,
          idempotencyKey: `s3-f002-setup-evidenced-${randomUUID()}`,
          leaseTtlMs: 30_000,
          claimMode: 'pre_claim_setup',
        });
        await submitStepOutcome(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          idempotencyKey: `s3-f002-evidenced-cp-${randomUUID()}`,
          kind: 'checkpoint',
          stepId: zeroRetryWithEvidenceTask.stepId,
          runId: evidencedClaim.result.runId,
          leaseId: evidencedClaim.result.leaseId,
          fencingEpoch: evidencedClaim.result.fencingEpoch,
          payload: { phase: 'committed_execution_evidence' },
        });
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, evidencedClaim.result.leaseId],
        );

        const tickBEvidenced = await runtimeB.tickSteps();
        expect(tickBEvidenced.errors).toEqual([]);
        expect(tickBEvidenced.executedSteps).toBe(0);

        const evidencedStepRow = (
          await adminPool.query<{ readonly status: string; readonly retry_count: number }>(
            'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, zeroRetryWithEvidenceTask.stepId],
          )
        ).rows[0]!;
        expect(evidencedStepRow.status).toBe('RUNNING');
        expect(evidencedStepRow.retry_count).toBe(0);

        const evidencedWaits = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.wait_registration WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, zeroRetryWithEvidenceTask.stepId],
          )
        ).rows[0]!;
        expect(Number(evidencedWaits.cnt)).toBe(0);
      } finally {
        await Promise.all([runtimeA.stop(), runtimeB.stop()]);
      }
    });
  }, 60_000);

  it('29) rejects obsolete clarification wait Attention when decision commits while housekeeping is PAUSED (step still WAITING, wait still PENDING) (Audit 5-III Session 2 F-004)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA, busB }) => {
      const artifactDir = join(tempRoot, `s2-f004-paused-hk-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's2-f004-paused-hk',
        companyName: 'Paused Housekeeping Attention Fence Co',
      });

      const waitTask = await createReadyT1Task(busA, {
        tenant,
        tag: 's2-f004-paused-hk-step',
      });

      const pausedBeforeWaitAttn = createDeferred<void>();
      const releaseWaitAttn = createDeferred<void>();
      let capturedClarificationId: string | null = null;
      let capturedWaitAttnError: unknown = null;

      const origBusAExecute = busA.execute.bind(busA);
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        const payloadObj =
          typeof cmd.payload === 'object' && cmd.payload !== null
            ? (cmd.payload as Record<string, unknown>)
            : null;
        if (
          cmd.command === 'RouteOrgRequest' &&
          payloadObj?.['action'] === 'enqueue_attention_item' &&
          payloadObj?.['category'] === 'step_waiting_clarification'
        ) {
          pausedBeforeWaitAttn.resolve();
          await releaseWaitAttn.promise;
          try {
            return await origBusAExecute(cmd);
          } catch (err: unknown) {
            capturedWaitAttnError = err;
            throw err;
          }
        }
        const res = await origBusAExecute(cmd);
        if (
          cmd.command === 'SubmitStepOutcome' &&
          payloadObj?.['kind'] === 'request_clarification'
        ) {
          const out = res.result as { readonly clarificationId?: unknown };
          if (typeof out.clarificationId === 'string') {
            capturedClarificationId = out.clarificationId;
          }
        }
        return res;
      });

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            JSON.stringify({
              type: 'ask_user',
              question: 'Confirm delivery channel before continuing?',
              rationale: 'Wait attention must be fenced if decision commits before housekeeping wakes.',
              options: ['Internal', 'External'],
              resumeHint: 'Proceed with chosen delivery channel.',
            }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // 1. Runtime A registers WAITING_CLARIFICATION and pauses right BEFORE enqueueAttentionItem.
        const tickAPromise = runtimeA.tickSteps();
        await pausedBeforeWaitAttn.promise;
        expect(capturedClarificationId).not.toBeNull();

        // 2. Founder answers the clarification while HOUSEKEEPING REMAINS COMPLETELY PAUSED
        //    (NO tickHousekeeping / NO wakeDueWaits!).
        await answerClarificationRequest(busB, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          idempotencyKey: `s2-f004-paused-hk-ans-${randomUUID()}`,
          clarificationId: capturedClarificationId!,
          answerText: 'Use the Internal channel.',
        });

        // 3. Assert exact pre-housekeeping state right before releasing Runtime A:
        //    clarification is ANSWERED & outbox event is committed, yet step is STILL WAITING (epoch=1)
        //    and wait_registration is STILL PENDING!
        const clarRow = (
          await adminPool.query<{ readonly status: string }>(
            'SELECT status FROM opc.clarification_request WHERE company_id = $1 AND id = $2',
            [tenant.companyId, capturedClarificationId!],
          )
        ).rows[0]!;
        expect(clarRow.status).toBe('ANSWERED');

        const outboxRow = (
          await adminPool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.outbox_event
             WHERE company_id = $1
               AND event_type = 'clarification.answered'
               AND correlation_key = $2`,
            [tenant.companyId, `clarification:${capturedClarificationId!}`],
          )
        ).rows[0]!;
        expect(Number(outboxRow.cnt)).toBeGreaterThanOrEqual(1);

        const stepBeforeRelease = (
          await adminPool.query<{ readonly status: string; readonly epoch: string | number }>(
            'SELECT status, epoch FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;
        expect(stepBeforeRelease.status).toBe('WAITING');
        expect(Number(stepBeforeRelease.epoch)).toBe(1);

        const waitBeforeRelease = (
          await adminPool.query<{ readonly state: string }>(
            'SELECT state FROM opc.wait_registration WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;
        expect(waitBeforeRelease.state).toBe('PENDING');

        // 4. Release Runtime A's enqueueAttentionItem -> MUST reject with CONFLICT_CAS (staleStepPrecondition: true)
        //    even though wait_registration is STILL PENDING and housekeeping never ran!
        releaseWaitAttn.resolve();
        const tickA = await tickAPromise;
        expect(tickA.errors).toEqual([]);
        expect(tickA.executedSteps).toBe(1);
        expect(tickA.enqueuedAttentionItems).toBe(0);

        expect(capturedWaitAttnError).toBeInstanceOf(OpcError);
        const attnErr = capturedWaitAttnError as OpcError;
        expect(attnErr.code).toBe('CONFLICT_CAS');
        expect(attnErr.details?.['staleStepPrecondition']).toBe(true);
        expect(attnErr.details?.['mode']).toBe('post_claim_lease');
        expect(attnErr.details?.['reason']).toBe('wait_event_already_committed');

        const attnCount = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
            [tenant.companyId],
          )
        ).rows[0]!;
        expect(Number(attnCount.cnt)).toBe(0);
      } finally {
        releaseWaitAttn.resolve();
        busASpy.mockRestore();
        await runtimeA.stop();
      }
    });
  }, 60_000);

  it('30) never hides newly arrived higher-priority work behind scan-cycle progress and reconsiders unblocked deferred steps within bounded ticks under saturated two-tenant contention (Audit 5-III Session 2 Round 3 F-005)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s2-r3-f005-scan-cycle-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 's2-r3-f005-a',
        companyName: 'Scan Cycle Tenant A',
      });
      const tenantB = await seedTenant(adminPool, busA, {
        tag: 's2-r3-f005-b',
        companyName: 'Saturating Tenant B',
      });

      // Seed Tenant A with 256 blocked steps (priority=20, missing specialist role) + 1 low-priority runnable step (priority=5).
      const blockedTaskA = await createTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s2-r3-f005-a-blocked-256-${randomUUID()}`,
        title: 'Tenant A Blocked Backlog 256 Steps',
        priority: 20,
        envelopeId: tenantA.envelopeId,
        steps: Array.from({ length: 256 }, (_, idx) => ({
          stepKey: `blk_${idx + 1}`,
          title: `Blocked Step ${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenantA.workerPrincipalId,
          requiredRoleRef: 'missing-f005-specialist-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s2-r3-f005-a-blocked-ready-${randomUUID()}`,
        taskId: blockedTaskA.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const blk1StepId = blockedTaskA.result.steps[0]!.stepId;
      const blk2StepId = blockedTaskA.result.steps[1]!.stepId;

      const runLowA = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 's2-r3-f005-a-run-low',
        priority: 5,
      });

      const executedStepIds: string[] = [];
      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            executedStepIds.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'F-005 scan-cycle dispatch complete',
              outputText: 'F-005 deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          enableAttentionRouting: false,
        },
      });

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const dateNowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realDateNow() + clockOffsetMs);

      try {
        // Part (a): Tick 1 exhausts the 256-candidate inspection budget on Tenant A's blocked backlog
        // (Tenant B is seeded right after Tick 1 so Tick 1 deterministically hits the 256 inspection cap).
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(executedStepIds).toEqual([]);

        // Seed Tenant B with 16 runnable steps (priority=10) to saturate every subsequent tick,
        // AND seed a brand-new uninspected higher-priority runnable step `a_urgent` (priority=100) on Tenant A.
        const saturatingTaskB = await createTask(busA, {
          companyId: tenantB.companyId,
          actorPrincipalId: tenantB.founderPrincipalId,
          idempotencyKey: `s2-r3-f005-b-sat-16-${randomUUID()}`,
          title: 'Tenant B Saturating Runnable Backlog',
          priority: 10,
          envelopeId: tenantB.envelopeId,
          steps: Array.from({ length: 16 }, (_, idx) => ({
            stepKey: `b_${idx + 1}`,
            title: `Tenant B Step ${idx + 1}`,
            executionTier: 'T1' as const,
            assignedPrincipalId: tenantB.workerPrincipalId,
          })),
        });
        await transitionTask(busA, {
          companyId: tenantB.companyId,
          actorPrincipalId: tenantB.founderPrincipalId,
          idempotencyKey: `s2-r3-f005-b-sat-ready-${randomUUID()}`,
          taskId: saturatingTaskB.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        const tenantBStepIds = new Set<string>(saturatingTaskB.result.steps.map((s) => s.stepId));

        const urgentTaskA = await createReadyT1Task(busA, {
          tenant: tenantA,
          tag: 's2-r3-f005-a-urgent',
          priority: 100,
        });

        // Expire 15s preflight deferrals so ONLY bounded scan-cycle progress memory skips blk_1..blk_256.
        clockOffsetMs += 20_000;

        // Tick 2: Brand-new higher-priority `a_urgent` (priority=100) MUST NOT be hidden by scan progress
        // and MUST execute immediately on Tenant A's fair turn (ahead of `run_low` priority=5).
        const tick2 = await runtime.tickSteps();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(1);
        expect(executedStepIds).toEqual([urgentTaskA.stepId]);

        // Tick 3: Tenant B takes its fair turn, saturating the tick.
        const tick3 = await runtime.tickSteps();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(2);
        expect(tenantBStepIds.has(executedStepIds[1]!)).toBe(true);

        // Tick 4: Tenant A's next fair turn skips the 256 deferred blocked steps and executes `run_low`.
        const tick4 = await runtime.tickSteps();
        expect(tick4.errors).toEqual([]);
        expect(tick4.executedSteps).toBe(1);
        expect(executedStepIds[2]).toBe(runLowA.stepId);

        const partARows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenantA.companyId, [urgentTaskA.stepId, runLowA.stepId]],
          )
        ).rows;
        expect(partARows).toHaveLength(2);
        for (const row of partARows) {
          expect(row.status).toBe('VERIFYING');
        }

        // Part (b): Only Tenant A's 256 previously rejected steps + Tenant B's 15 remaining runnable steps
        // remain READY, so Tenant B saturates EVERY single tick (executedSteps === 1, never hitting reachedEnd).
        // Unblock `blk_1` (while `blk_2..blk_256` remain blocked) and advance past PREFLIGHT_DEFER_MS.
        await adminPool.query(
          `UPDATE opc.step
           SET required_role_ref = NULL
           WHERE company_id = $1 AND id = $2`,
          [tenantA.companyId, blk1StepId],
        );
        clockOffsetMs += 20_000;

        let partBTicks = 0;
        let tenantBPartBDispatches = 0;
        while (partBTicks < 10 && !executedStepIds.includes(blk1StepId)) {
          partBTicks += 1;
          const beforeCount = executedStepIds.length;
          const tick = await runtime.tickSteps();
          expect(tick.errors).toEqual([]);
          expect(tick.executedSteps).toBe(1);
          expect(executedStepIds).toHaveLength(beforeCount + 1);
          const dispatchedId = executedStepIds[executedStepIds.length - 1]!;
          if (tenantBStepIds.has(dispatchedId)) {
            tenantBPartBDispatches += 1;
          }
        }

        expect(executedStepIds).toContain(blk1StepId);
        expect(partBTicks).toBeLessThanOrEqual(10);
        expect(tenantBPartBDispatches).toBeGreaterThanOrEqual(1);

        const partBCheckRows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenantA.companyId, [blk1StepId, blk2StepId]],
          )
        ).rows;
        const statusByStepId = new Map(partBCheckRows.map((r) => [r.id, r.status]));
        expect(statusByStepId.get(blk1StepId)).toBe('VERIFYING');
        expect(statusByStepId.get(blk2StepId)).toBe('READY');
      } finally {
        dateNowSpy.mockRestore();
        await runtime.stop();
      }
    });
  }, 120_000);

  it('31) bounds expired scan-cycle reconsideration per tick to prevent multi-cohort expiring backlog starvation across saturated tenants (Audit 5-III Session 3 F-001)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s3-f001-bounded-reconsider-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 's3-f001-a',
        companyName: 'Multi-Cohort Backlog Tenant A',
      });
      const tenantB = await seedTenant(adminPool, busA, {
        tag: 's3-f001-b',
        companyName: 'Saturating Runnable Tenant B',
      });

      // Seed Tenant A with TWO 256-step blocked cohorts (512 blocked steps total, priority=20)
      // plus 1 lower-priority runnable step `a_run` (priority=5).
      const cohort1Task = await createTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-f001-a-cohort1-${randomUUID()}`,
        title: 'Tenant A Blocked Cohort 1 (256 Steps)',
        priority: 20,
        envelopeId: tenantA.envelopeId,
        steps: Array.from({ length: 256 }, (_, idx) => ({
          stepKey: `c1_blk_${idx + 1}`,
          title: `Cohort 1 Blocked ${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenantA.workerPrincipalId,
          requiredRoleRef: 'missing-s3-f001-specialist-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-f001-a-cohort1-ready-${randomUUID()}`,
        taskId: cohort1Task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const cohort2Task = await createTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-f001-a-cohort2-${randomUUID()}`,
        title: 'Tenant A Blocked Cohort 2 (256 Steps)',
        priority: 20,
        envelopeId: tenantA.envelopeId,
        steps: Array.from({ length: 256 }, (_, idx) => ({
          stepKey: `c2_blk_${idx + 1}`,
          title: `Cohort 2 Blocked ${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenantA.workerPrincipalId,
          requiredRoleRef: 'missing-s3-f001-specialist-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-f001-a-cohort2-ready-${randomUUID()}`,
        taskId: cohort2Task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      // Read Cohort 1 in exact SQL scan order (created_at ASC, id ASC) so batch boundaries are exact.
      const cohort1OrderedIds = (
        await adminPool.query<{ readonly id: string }>(
          `SELECT id
           FROM opc.step
           WHERE company_id = $1 AND task_id = $2
           ORDER BY created_at ASC, id ASC`,
          [tenantA.companyId, cohort1Task.result.taskId],
        )
      ).rows.map((r) => r.id);
      expect(cohort1OrderedIds).toHaveLength(256);

      const runnableA = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 's3-f001-a-run',
        priority: 5,
      });

      const executedStepIds: string[] = [];
      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            executedStepIds.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'S3 F-001 bounded reconsideration dispatch complete',
              outputText: 'S3 F-001 deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          enableAttentionRouting: false,
        },
      });

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const dateNowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realDateNow() + clockOffsetMs);

      try {
        // Tick 1 (T=0): Tenant A inspects Cohort 1 (256 blocked steps), hitting the 256 inspection cap.
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(executedStepIds).toEqual([]);

        // Seed Tenant B with 20 runnable steps (priority=10) to saturate every subsequent tick.
        const saturatingTaskB = await createTask(busA, {
          companyId: tenantB.companyId,
          actorPrincipalId: tenantB.founderPrincipalId,
          idempotencyKey: `s3-f001-b-sat-20-${randomUUID()}`,
          title: 'Tenant B Saturating Runnable Backlog (20 Steps)',
          priority: 10,
          envelopeId: tenantB.envelopeId,
          steps: Array.from({ length: 20 }, (_, idx) => ({
            stepKey: `b_${idx + 1}`,
            title: `Tenant B Step ${idx + 1}`,
            executionTier: 'T1' as const,
            assignedPrincipalId: tenantB.workerPrincipalId,
          })),
        });
        await transitionTask(busA, {
          companyId: tenantB.companyId,
          actorPrincipalId: tenantB.founderPrincipalId,
          idempotencyKey: `s3-f001-b-sat-ready-${randomUUID()}`,
          taskId: saturatingTaskB.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        const tenantBStepIds = new Set<string>(saturatingTaskB.result.steps.map((s) => s.stepId));

        // Advance past SCAN_CYCLE_PROGRESS_MAX_MS (120s) so ALL 256 entries of Cohort 1 expire simultaneously!
        clockOffsetMs += 130_000;

        // Tick 2 (T=130s): Bounded reconsideration admits ONLY 32 oldest expired entries (Cohort 1 [0..31]),
        // reserving 224 inspection slots to advance into Cohort 2 ([0..223]) instead of re-scanning all 256!
        const tick2 = await runtime.tickSteps();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(0);

        // Advance past SCAN_CYCLE_PROGRESS_MAX_MS (120s) AGAIN so ALL 480 deferred steps (Cohort 1 + scanned Cohort 2)
        // are simultaneously expired! Without bounded reconsideration, Cohort 1 would loop forever here.
        clockOffsetMs += 130_000;

        // Tick 3 (T=260s): Admits ONLY 32 oldest expired entries (Cohort 1 [32..63]), inspects remaining 32 of
        // Cohort 2 ([224..255]) (64 total <= 256), and immediately yields remaining tick capacity to Tenant B
        // (priority=10 > a_run priority=5 while both have last_serviced=0) instead of starving Tenant B!
        const tick3 = await runtime.tickSteps();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(1);
        expect(tenantBStepIds.has(executedStepIds[0]!)).toBe(true);

        clockOffsetMs += 20_000;

        // Tick 4 (T=280s): Now Tenant A (last_serviced=0) strictly beats Tenant B (last_serviced > 0).
        // Bounded reconsideration admits ONLY 32 expired entries (Cohort 1 [64..95]), reserving 224 slots so
        // Tenant A IMMEDIATELY reaches and dispatches `a_run` (priority=5) on Tick 4!
        const tick4 = await runtime.tickSteps();
        expect(tick4.errors).toEqual([]);
        expect(tick4.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(2);
        expect(executedStepIds[1]).toBe(runnableA.stepId);

        // Now unblock Cohort 1 index 96 (the very first entry of the next 32-entry expired batch [96..127]).
        const nextBatchFirstId = cohort1OrderedIds[96]!;
        const nextBatchSecondId = cohort1OrderedIds[97]!;
        await adminPool.query(
          `UPDATE opc.step
           SET required_role_ref = NULL
           WHERE company_id = $1 AND id = $2`,
          [tenantA.companyId, nextBatchFirstId],
        );
        clockOffsetMs += 20_000;

        // Tick 5 (T=300s): Cohort 1 [96..127] are admitted into pending-reconsideration, while Tenant B
        // (last_serviced from Tick 3 < Tenant A from Tick 4) takes its fair turn and saturates the tick!
        const tick5 = await runtime.tickSteps();
        expect(tick5.errors).toEqual([]);
        expect(tick5.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(3);
        expect(tenantBStepIds.has(executedStepIds[2]!)).toBe(true);

        // Tick 6: Tenant A's fair turn arrives; admitted [96..127] survived Tenant B's saturated tick,
        // so unblocked `nextBatchFirstId` executes immediately without starving!
        const tick6 = await runtime.tickSteps();
        expect(tick6.errors).toEqual([]);
        expect(tick6.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(4);
        expect(executedStepIds[3]).toBe(nextBatchFirstId);

        // Tick 7: Tenant B cleanly resumes its interleaved fair turn.
        const tick7 = await runtime.tickSteps();
        expect(tick7.errors).toEqual([]);
        expect(tick7.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(5);
        expect(tenantBStepIds.has(executedStepIds[4]!)).toBe(true);

        const verifyRows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenantA.companyId, [runnableA.stepId, nextBatchFirstId, nextBatchSecondId]],
          )
        ).rows;
        const statusMap = new Map(verifyRows.map((r) => [r.id, r.status]));
        expect(statusMap.get(runnableA.stepId)).toBe('VERIFYING');
        expect(statusMap.get(nextBatchFirstId)).toBe('VERIFYING');
        expect(statusMap.get(nextBatchSecondId)).toBe('READY');
      } finally {
        dateNowSpy.mockRestore();
        await runtime.stop();
      }
    });
  }, 120_000);

  it('32) rejects late blocked diagnostic, blocked_reason, and RUNNING-step post_claim_lease Attention writes after lease expiry before peer takeover while preserving committed WAITING and VERIFYING Attention writes (Audit 5-III Session 3 F-003)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s3-f003-expired-pre-takeover-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 's3-f003-fence',
        companyName: 'Expired Pre-Takeover Fence Co',
      });

      // --- Sub-case A: Expired RUNNING lease BEFORE any peer reclaims it ---
      // step.status = 'RUNNING', step.epoch = 1 (unchanged), lease.active = true, lease.revoked = false,
      // lease.expires_at <= clock_timestamp().
      const runningTask = await createReadyT1Task(busA, {
        tenant,
        tag: 's3-f003-running-expired',
        priority: 10,
        maxRetries: 2,
      });

      const workerPausedInModel = createDeferred<void>();
      const releaseWorkerFailure = createDeferred<void>();

      const runtimeA = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: async () => {
            workerPausedInModel.resolve();
            await releaseWorkerFailure.promise;
            throw new Error('SYNTHETIC_EXPIRED_LEASE_PRE_TAKEOVER_FAILURE');
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: true,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      // Helper runtimes for Sub-case B (committed WAITING and VERIFYING states with released/expired leases).
      let subBModelMode: 'ask_user' | 'complete' = 'ask_user';
      const runtimeSubB = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: () =>
            subBModelMode === 'ask_user'
              ? JSON.stringify({
                  type: 'ask_user',
                  question: 'Confirm release target before continuing?',
                  rationale: 'Committed WAITING attention must outlive lease release.',
                  options: ['Staging', 'Production'],
                  resumeHint: 'Continue once founder responds.',
                })
              : JSON.stringify({
                  type: 'complete',
                  summary: 'Deliverable submitted for verification',
                  outputText: 'Committed VERIFYING attention must outlive lease release.',
                }),
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableAttentionRouting: false,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // 1. Worker 1 claims epoch 1 and pauses inside model invocation.
        const tickAPromise = runtimeA.tickSteps();
        await workerPausedInModel.promise;

        const epoch1Lease = (
          await adminPool.query<{
            readonly id: string;
            readonly epoch: string | number;
            readonly active: boolean;
            readonly revoked: boolean;
          }>(
            `SELECT id, epoch, active, revoked
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2 AND active = true`,
            [tenant.companyId, runningTask.stepId],
          )
        ).rows[0]!;
        expect(Number(epoch1Lease.epoch)).toBe(1);
        expect(epoch1Lease.active).toBe(true);
        expect(epoch1Lease.revoked).toBe(false);

        // 2. Expire Worker 1's lease in PG WITHOUT any peer taking over (epoch stays 1, revoked stays false).
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, epoch1Lease.id],
        );

        const preCheckState = (
          await adminPool.query<{
            readonly step_status: string;
            readonly step_epoch: string | number;
            readonly lease_active: boolean;
            readonly lease_revoked: boolean;
            readonly lease_unexpired: boolean;
          }>(
            `SELECT
               s.status AS step_status,
               s.epoch AS step_epoch,
               l.active AS lease_active,
               l.revoked AS lease_revoked,
               (l.expires_at > clock_timestamp()) AS lease_unexpired
             FROM opc.step s
             JOIN opc.lease l ON l.company_id = s.company_id AND l.id = $3
             WHERE s.company_id = $1 AND s.id = $2`,
            [tenant.companyId, runningTask.stepId, epoch1Lease.id],
          )
        ).rows[0]!;
        expect(preCheckState.step_status).toBe('RUNNING');
        expect(Number(preCheckState.step_epoch)).toBe(1);
        expect(preCheckState.lease_active).toBe(true);
        expect(preCheckState.lease_revoked).toBe(false);
        expect(preCheckState.lease_unexpired).toBe(false);

        // 3. Direct enqueueAttentionItem with post_claim_lease against the expired RUNNING step MUST fail closed!
        let directAttnErr: unknown = null;
        try {
          await enqueueAttentionItem(busA, {
            companyId: tenant.companyId,
            actorPrincipalId: tenant.workerPrincipalId,
            idempotencyKey: `s3-f003-direct-expired-running-attn-${randomUUID()}`,
            recipientPrincipalId: tenant.founderPrincipalId,
            category: 'step_blocked',
            priority: 'P1',
            dedupKey: `s3-f003-direct-expired:${runningTask.stepId}`,
            title: 'Stale expired-lease RUNNING step blocked attention',
            stepPrecondition: {
              mode: 'post_claim_lease',
              stepId: runningTask.stepId,
              leaseId: epoch1Lease.id,
              expectedFencingEpoch: 1,
            },
          });
        } catch (err: unknown) {
          directAttnErr = err;
        }
        expect(directAttnErr).toBeInstanceOf(OpcError);
        const attnOpcErr = directAttnErr as OpcError;
        expect(attnOpcErr.code).toBe('CONFLICT_CAS');
        expect(attnOpcErr.details?.['staleStepPrecondition']).toBe(true);
        expect(attnOpcErr.details?.['mode']).toBe('post_claim_lease');
        expect(attnOpcErr.details?.['reason']).toBe('lease_expired_or_inactive');

        // 4. Release Worker 1 -> throws execution error -> late blocked diagnostic, blocked_reason,
        //    and step_blocked Attention writes MUST ALL be rejected under the tx locks!
        releaseWorkerFailure.resolve();
        const tickA = await tickAPromise;
        expect(tickA.executedSteps).toBe(0);
        expect(tickA.errors.join(' ')).toContain('SYNTHETIC_EXPIRED_LEASE_PRE_TAKEOVER_FAILURE');

        const lateDiagCount = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.step_execution_diagnostic WHERE company_id = $1 AND step_id = $2',
            [tenant.companyId, runningTask.stepId],
          )
        ).rows[0]!;
        expect(Number(lateDiagCount.cnt)).toBe(0);

        const runningStepAfterLateErr = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, runningTask.stepId],
          )
        ).rows[0]!;
        expect(runningStepAfterLateErr.status).toBe('RUNNING');
        expect(Number(runningStepAfterLateErr.epoch)).toBe(1);
        expect(runningStepAfterLateErr.blocked_reason).toBeNull();

        const attentionAfterSubA = (
          await adminPool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.attention_item WHERE company_id = $1',
            [tenant.companyId],
          )
        ).rows[0]!;
        expect(Number(attentionAfterSubA.cnt)).toBe(0);

        // --- Sub-case B: Legitimate committed WAITING and VERIFYING Attention notifications ---
        // MUST still succeed even after the owning lease has been released (active=false) and expired!
        // Prevent runtimeSubB from picking up runningTask by marking it CANCELLED or prioritizing wait/verify tasks higher.
        subBModelMode = 'ask_user';
        const waitTask = await createReadyT1Task(busA, {
          tenant,
          tag: 's3-f003-committed-wait',
          priority: 80,
        });
        const tickWait = await runtimeSubB.tickSteps();
        expect(tickWait.errors).toEqual([]);
        expect(tickWait.executedSteps).toBe(1);

        const waitLease = (
          await adminPool.query<{ readonly id: string; readonly epoch: string | number; readonly active: boolean }>(
            `SELECT id, epoch, active
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2
             ORDER BY epoch DESC LIMIT 1`,
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;
        expect(waitLease.active).toBe(false);

        const waitRow = (
          await adminPool.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.wait_registration
             WHERE company_id = $1 AND step_id = $2 AND state = 'PENDING'
             LIMIT 1`,
            [tenant.companyId, waitTask.stepId],
          )
        ).rows[0]!;

        // Expire the already-released WAITING lease in PG too; WAITING attention must still succeed!
        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, waitLease.id],
        );

        const waitAttnRes = await enqueueAttentionItem(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          idempotencyKey: `s3-f003-valid-wait-attn-${randomUUID()}`,
          recipientPrincipalId: tenant.founderPrincipalId,
          category: 'step_waiting_clarification',
          priority: 'P2',
          dedupKey: `s3-f003-valid-wait:${waitTask.stepId}`,
          title: 'Valid committed WAITING clarification attention',
          stepPrecondition: {
            mode: 'post_claim_lease',
            stepId: waitTask.stepId,
            leaseId: waitLease.id,
            expectedFencingEpoch: Number(waitLease.epoch),
            requiredStepStatus: 'WAITING',
            requirePendingWait: true,
            waitId: waitRow.id,
          },
        });
        expect(waitAttnRes.result.item.status).toBe('OPEN');

        // Now verify committed VERIFYING attention (`mode: 'verifying_result'`) with released & expired lease!
        subBModelMode = 'complete';
        const verifyTask = await createReadyT1Task(busA, {
          tenant,
          tag: 's3-f003-committed-verify',
          priority: 90,
        });
        const tickVerify = await runtimeSubB.tickSteps();
        expect(tickVerify.errors).toEqual([]);
        expect(tickVerify.executedSteps).toBe(1);

        const verifyLease = (
          await adminPool.query<{ readonly id: string; readonly active: boolean }>(
            `SELECT id, active
             FROM opc.lease
             WHERE company_id = $1 AND step_id = $2
             ORDER BY epoch DESC LIMIT 1`,
            [tenant.companyId, verifyTask.stepId],
          )
        ).rows[0]!;
        expect(verifyLease.active).toBe(false);

        await adminPool.query(
          `UPDATE opc.lease
           SET expires_at = clock_timestamp() - interval '10 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, verifyLease.id],
        );

        const pendingResultRow = (
          await adminPool.query<{ readonly id: string }>(
            `SELECT id
             FROM opc.step_result
             WHERE company_id = $1 AND step_id = $2 AND verdict = 'PENDING'
             LIMIT 1`,
            [tenant.companyId, verifyTask.stepId],
          )
        ).rows[0]!;

        const verifyAttnRes = await enqueueAttentionItem(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.workerPrincipalId,
          idempotencyKey: `s3-f003-valid-verify-attn-${randomUUID()}`,
          recipientPrincipalId: tenant.founderPrincipalId,
          category: 'verification_handoff',
          priority: 'P2',
          dedupKey: `s3-f003-valid-verify:${verifyTask.stepId}`,
          title: 'Valid committed VERIFYING handoff attention',
          stepPrecondition: {
            mode: 'verifying_result',
            stepId: verifyTask.stepId,
            stepResultId: pendingResultRow.id,
          },
        });
        expect(verifyAttnRes.result.item.status).toBe('OPEN');
      } finally {
        releaseWorkerFailure.resolve();
        await Promise.all([runtimeA.stop(), runtimeSubB.stop()]);
      }
    });
  }, 60_000);

  it('33) reserves bounded due-inspection priority so due deferred steps are never dropped uninspected behind sustained higher-priority work (Audit 5-III Session 3 Round 2 F-001 Gap A)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s3-r2-f001-gap-a-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 's3-r2-f001-a',
        companyName: 'Sustained Higher-Priority Due Inspection Co',
      });

      // Seed Tenant A with 256 blocked steps (priority=20, missing specialist role).
      const blockedTaskA = await createTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-r2-f001-a-blocked-256-${randomUUID()}`,
        title: 'Tenant A Blocked Backlog 256 Steps',
        priority: 20,
        envelopeId: tenantA.envelopeId,
        steps: Array.from({ length: 256 }, (_, idx) => ({
          stepKey: `gap_a_blk_${idx + 1}`,
          title: `Gap A Blocked Step ${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenantA.workerPrincipalId,
          requiredRoleRef: 'missing-s3-r2-f001-gap-a-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-r2-f001-a-blocked-ready-${randomUUID()}`,
        taskId: blockedTaskA.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      // Query blocked steps in exact SQL scan order (created_at ASC, id ASC).
      const orderedBlockedIds = (
        await adminPool.query<{ readonly id: string }>(
          `SELECT id
           FROM opc.step
           WHERE company_id = $1 AND task_id = $2
           ORDER BY created_at ASC, id ASC`,
          [tenantA.companyId, blockedTaskA.result.taskId],
        )
      ).rows.map((r) => r.id);
      expect(orderedBlockedIds).toHaveLength(256);
      const blk1Id = orderedBlockedIds[0]!;
      const blk2Id = orderedBlockedIds[1]!;
      const blk35Id = orderedBlockedIds[34]!;

      const executedStepIds: string[] = [];
      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            executedStepIds.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'Gap A due-inspection dispatch complete',
              outputText: 'Gap A deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          enableAttentionRouting: false,
        },
      });

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const dateNowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realDateNow() + clockOffsetMs);

      try {
        // Tick 1: Inspects all 256 blocked steps, hitting the inspection cap and deferring all 256.
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(executedStepIds).toEqual([]);

        // Seed sustained higher-priority runnable work (20 steps at priority=100, strictly above priority=20)
        // AND unblock both blk_1 (1st due batch) and blk_35 (2nd due batch).
        const highPrioTask = await createTask(busA, {
          companyId: tenantA.companyId,
          actorPrincipalId: tenantA.founderPrincipalId,
          idempotencyKey: `s3-r2-f001-a-highprio-20-${randomUUID()}`,
          title: 'Tenant A Sustained Priority-100 Stream',
          priority: 100,
          envelopeId: tenantA.envelopeId,
          steps: Array.from({ length: 20 }, (_, idx) => ({
            stepKey: `urgent_${idx + 1}`,
            title: `Sustained Priority-100 Step ${idx + 1}`,
            executionTier: 'T1' as const,
            assignedPrincipalId: tenantA.workerPrincipalId,
          })),
        });
        await transitionTask(busA, {
          companyId: tenantA.companyId,
          actorPrincipalId: tenantA.founderPrincipalId,
          idempotencyKey: `s3-r2-f001-a-highprio-ready-${randomUUID()}`,
          taskId: highPrioTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
        const highPrioStepIds = new Set<string>(highPrioTask.result.steps.map((s) => s.stepId));

        await adminPool.query(
          `UPDATE opc.step
           SET required_role_ref = NULL
           WHERE company_id = $1 AND id = ANY($2::uuid[])`,
          [tenantA.companyId, [blk1Id, blk35Id]],
        );

        // Expire 15s preflight deferrals while keeping SCAN_CYCLE_PROGRESS_MAX_MS (120s) unexpired
        // so due admission triggers purely via ticksRemaining while priority=100 saturates every tick.
        clockOffsetMs += 20_000;

        // Ticks 2..9 (8 ticks): priority=100 runnable work saturates every tick while ticksRemaining counts 8 -> 0.
        for (let tickNo = 2; tickNo <= 9; tickNo += 1) {
          const tick = await runtime.tickSteps();
          expect(tick.errors).toEqual([]);
          expect(tick.executedSteps).toBe(1);
          expect(highPrioStepIds.has(executedStepIds[executedStepIds.length - 1]!)).toBe(true);
        }
        expect(executedStepIds).toHaveLength(8);

        // Tick 10: blk_1..blk_32 become due; blk_1 (priority=20) MUST be inspected and dispatched
        // ahead of the 12 remaining priority=100 runnable steps (NOT dropped uninspected!).
        const tick10 = await runtime.tickSteps();
        expect(tick10.errors).toEqual([]);
        expect(tick10.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(9);
        expect(executedStepIds[8]).toBe(blk1Id);

        // Tick 11: Remaining retained due batch [blk_2..blk_32] + newly admitted blk_33 (32 total) are
        // inspected and rejected within the 32-inspection cap, then priority=100 resumes immediately.
        const tick11 = await runtime.tickSteps();
        expect(tick11.errors).toEqual([]);
        expect(tick11.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(10);
        expect(highPrioStepIds.has(executedStepIds[9]!)).toBe(true);

        // Tick 12: Next due batch [blk_34..blk_65] is admitted; blk_35 (priority=20) MUST execute
        // while 11 priority=100 runnable steps remain continuously READY!
        const tick12 = await runtime.tickSteps();
        expect(tick12.errors).toEqual([]);
        expect(tick12.executedSteps).toBe(1);
        expect(executedStepIds).toHaveLength(11);
        expect(executedStepIds[10]).toBe(blk35Id);

        const verifyRows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenantA.companyId, [blk1Id, blk2Id, blk35Id]],
          )
        ).rows;
        const statusByStepId = new Map(verifyRows.map((r) => [r.id, r.status]));
        expect(statusByStepId.get(blk1Id)).toBe('VERIFYING');
        expect(statusByStepId.get(blk35Id)).toBe('VERIFYING');
        expect(statusByStepId.get(blk2Id)).toBe('READY');

        const remainingHighPrioReady = (
          await adminPool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.step
             WHERE company_id = $1 AND task_id = $2 AND status = 'READY'`,
            [tenantA.companyId, highPrioTask.result.taskId],
          )
        ).rows[0]!;
        expect(Number(remainingHighPrioReady.cnt)).toBe(11);
      } finally {
        dateNowSpy.mockRestore();
        await runtime.stop();
      }
    });
  }, 120_000);

  it('34) preserves forward scan progress via per-company overflow floor when blocked backlog exceeds maxScanCycleDeferredSteps without hiding newly arrived higher-priority work (Audit 5-III Session 3 Round 2 F-001 Gap B)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `s3-r2-f001-gap-b-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenantA = await seedTenant(adminPool, busA, {
        tag: 's3-r2-f001-b',
        companyName: 'Overflow Floor Backlog Tenant A',
      });

      // Seed 300 blocked steps (> 256 inspection cap AND >> maxScanCycleDeferredSteps=32) at priority=20,
      // split across 256 + 44 steps, plus 1 lower-priority runnable tail step `a_tail` (priority=5).
      const blockedBatch1 = await createTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-r2-f001-b-blk1-256-${randomUUID()}`,
        title: 'Overflow Backlog Batch 1 (256 Steps)',
        priority: 20,
        envelopeId: tenantA.envelopeId,
        steps: Array.from({ length: 256 }, (_, idx) => ({
          stepKey: `ov_blk1_${idx + 1}`,
          title: `Overflow Blocked 1-${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenantA.workerPrincipalId,
          requiredRoleRef: 'missing-s3-r2-f001-gap-b-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-r2-f001-b-blk1-ready-${randomUUID()}`,
        taskId: blockedBatch1.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const blockedBatch2 = await createTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-r2-f001-b-blk2-44-${randomUUID()}`,
        title: 'Overflow Backlog Batch 2 (44 Steps)',
        priority: 20,
        envelopeId: tenantA.envelopeId,
        steps: Array.from({ length: 44 }, (_, idx) => ({
          stepKey: `ov_blk2_${idx + 1}`,
          title: `Overflow Blocked 2-${idx + 1}`,
          executionTier: 'T1' as const,
          assignedPrincipalId: tenantA.workerPrincipalId,
          requiredRoleRef: 'missing-s3-r2-f001-gap-b-role',
        })),
      });
      await transitionTask(busA, {
        companyId: tenantA.companyId,
        actorPrincipalId: tenantA.founderPrincipalId,
        idempotencyKey: `s3-r2-f001-b-blk2-ready-${randomUUID()}`,
        taskId: blockedBatch2.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const orderedBlockedIds = (
        await adminPool.query<{ readonly id: string }>(
          `SELECT id
           FROM opc.step
           WHERE company_id = $1 AND task_id = ANY($2::uuid[])
           ORDER BY created_at ASC, id ASC`,
          [tenantA.companyId, [blockedBatch1.result.taskId, blockedBatch2.result.taskId]],
        )
      ).rows.map((r) => r.id);
      expect(orderedBlockedIds).toHaveLength(300);
      const blk1Id = orderedBlockedIds[0]!;
      const blk2Id = orderedBlockedIds[1]!;

      const tailTaskA = await createReadyT1Task(busA, {
        tenant: tenantA,
        tag: 's3-r2-f001-b-tail',
        priority: 5,
      });

      const executedStepIds: string[] = [];
      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: createMockModelGateway({
          onInvoke: (req) => {
            executedStepIds.push(String(req.metadata?.['stepId'] ?? ''));
            return JSON.stringify({
              type: 'complete',
              summary: 'Gap B overflow floor dispatch complete',
              outputText: 'Gap B deliverable',
            });
          },
        }),
        options: {
          enabled: true,
          autoStart: false,
          enableMultiTenantFairness: true,
          stepAgingIntervalSeconds: 0,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
          maxScanCycleDeferredSteps: 32,
          enableAttentionRouting: false,
        },
      });

      const realDateNow = Date.now.bind(Date);
      let clockOffsetMs = 0;
      const dateNowSpy = vi
        .spyOn(Date, 'now')
        .mockImplementation(() => realDateNow() + clockOffsetMs);

      try {
        // Tick 1: Inspects first 256 blocked steps -> hits inspection cap -> exact deferred map caps at 32
        // and advances the per-company overflow floor over the 224 evicted blocked steps!
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(executedStepIds).toEqual([]);

        // Expire all 15s preflight deferrals, then seed a brand-new higher-priority `a_urgent` (priority=100)
        // created strictly AFTER Tick 1's overflow snapshot.
        clockOffsetMs += 20_000;
        const urgentTaskA = await createReadyT1Task(busA, {
          tenant: tenantA,
          tag: 's3-r2-f001-b-urgent',
          priority: 100,
        });

        // Tick 2: Newly arrived `a_urgent` (created_at > snapshot_created_at) MUST NOT be hidden by
        // the overflow floor and MUST execute immediately!
        const tick2 = await runtime.tickSteps();
        expect(tick2.errors).toEqual([]);
        expect(tick2.executedSteps).toBe(1);
        expect(executedStepIds).toEqual([urgentTaskA.stepId]);

        // Expire all 15s deferrals again -> Tick 3 MUST skip all 224 overflow-evicted + 32 deferred steps,
        // inspect only the remaining 44 blocked steps (257..300), and reach & execute `a_tail` (priority=5)!
        clockOffsetMs += 20_000;
        const tick3 = await runtime.tickSteps();
        expect(tick3.errors).toEqual([]);
        expect(tick3.executedSteps).toBe(1);
        expect(executedStepIds).toEqual([urgentTaskA.stepId, tailTaskA.stepId]);

        // Part B: Unblock `blk_1` (evicted into overflow floor on Tick 1) and advance past
        // SCAN_CYCLE_PROGRESS_MAX_MS (120s) so the overflow floor expires -> `blk_1` MUST be reconsidered!
        await adminPool.query(
          `UPDATE opc.step
           SET required_role_ref = NULL
           WHERE company_id = $1 AND id = $2`,
          [tenantA.companyId, blk1Id],
        );
        clockOffsetMs += 130_000;

        const tick4 = await runtime.tickSteps();
        expect(tick4.errors).toEqual([]);
        expect(tick4.executedSteps).toBe(1);
        expect(executedStepIds).toEqual([urgentTaskA.stepId, tailTaskA.stepId, blk1Id]);

        const verifyRows = (
          await adminPool.query<{ readonly id: string; readonly status: string }>(
            'SELECT id, status FROM opc.step WHERE company_id = $1 AND id = ANY($2::uuid[])',
            [tenantA.companyId, [urgentTaskA.stepId, tailTaskA.stepId, blk1Id, blk2Id]],
          )
        ).rows;
        const statusByStepId = new Map(verifyRows.map((r) => [r.id, r.status]));
        expect(statusByStepId.get(urgentTaskA.stepId)).toBe('VERIFYING');
        expect(statusByStepId.get(tailTaskA.stepId)).toBe('VERIFYING');
        expect(statusByStepId.get(blk1Id)).toBe('VERIFYING');
        expect(statusByStepId.get(blk2Id)).toBe('READY');
      } finally {
        dateNowSpy.mockRestore();
        await runtime.stop();
      }
    });
  }, 120_000);

  it('35) parks deterministic post-claim NO_FEASIBLE_PROFILE setup failures on EVENT wait task.resumed (zero 5s spin) and wakes once to VERIFYING on Pause -> Resume (A1:F-001 & A3:F-002)', async () => {
    await withMultiInstanceDb(async ({ adminPool, poolA, busA }) => {
      const artifactDir = join(tempRoot, `det-setup-park-${randomUUID()}`);
      const storeA = new LocalArtifactStore(artifactDir);

      const tenant = await seedTenant(adminPool, busA, {
        tag: 'det-park',
        companyName: 'Deterministic Setup Wait Recovery Co',
      });

      const task = await createReadyT1Task(busA, {
        tenant,
        tag: 'det-no-feasible-profile',
        maxRetries: 0,
      });

      let postClaimNoFeasibleMode = false;
      let modelInvokeCount = 0;
      const gateway: ModelGatewayPort = {
        describe: () => ({
          providerId: 'mock-batch5',
          modelId: 'mock-batch5-model',
          supportsStreaming: true,
          supportsToolCalls: true,
          supportsJsonMode: !postClaimNoFeasibleMode,
          maxContextTokens: 64_000,
          maxOutputTokens: 4_096,
        }),
        listModels: () => [
          {
            providerId: 'mock-batch5',
            modelId: 'mock-batch5-model',
            supportsStreaming: true,
            supportsToolCalls: true,
            supportsJsonMode: !postClaimNoFeasibleMode,
            maxContextTokens: 64_000,
            maxOutputTokens: 4_096,
          },
        ],
        async *invokeStream(): AsyncIterable<ModelStreamEvent> {
          modelInvokeCount += 1;
          const text = JSON.stringify({
            type: 'complete',
            summary: 'Recovered after Pause -> Resume',
            outputText: 'Deterministic setup wait recovery succeeded',
          });
          yield { type: 'chunk', delta: text, index: 0 };
          yield {
            type: 'done',
            fullText: text,
            finishReason: 'stop',
            usage: {
              inputTokens: 100,
              outputTokens: 50,
              costMicroUsd: nonNegativeMicroUsd(1_000n),
            },
            usageReported: true,
          };
        },
      };

      const origBusAExecute = busA.execute.bind(busA);
      let triggerPostClaimFailureOnNextReserve = true;
      const busASpy = vi.spyOn(busA, 'execute').mockImplementation(async (cmd) => {
        const res = await origBusAExecute(cmd);
        if (
          triggerPostClaimFailureOnNextReserve &&
          cmd.command === 'RouteOrgRequest' &&
          typeof cmd.payload === 'object' &&
          cmd.payload !== null &&
          (cmd.payload as { action?: unknown }).action === 'reserve_budget'
        ) {
          // Claim has already succeeded; flip live gateway capabilities so post-claim
          // selectStaticExecutionProfile fails deterministically with NO_FEASIBLE_PROFILE.
          triggerPostClaimFailureOnNextReserve = false;
          postClaimNoFeasibleMode = true;
        }
        return res;
      });

      const runtime = new OpcServerBackgroundRuntime({
        pool: poolA,
        bus: busA,
        artifactStore: storeA,
        modelGateway: gateway,
        options: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          maxConcurrentSteps: 1,
        },
      });

      try {
        // 1. Pre-claim passes -> claimStep succeeds -> reserveBudget succeeds -> post-claim NO_FEASIBLE_PROFILE triggers
        const tick1 = await runtime.tickSteps();
        expect(tick1.errors).toEqual([]);
        expect(tick1.executedSteps).toBe(0);
        expect(modelInvokeCount).toBe(0);

        // 2. Verify diagnostic, released lease, WAITING step, and EVENT wait on task.resumed (NO deadline)
        const diag1 = (
          await adminPool.query<{
            readonly blocked_code: string | null;
            readonly blocked_next_action: string | null;
          }>(
            `SELECT blocked_code, blocked_next_action
             FROM opc.step_execution_diagnostic
             WHERE company_id = $1 AND step_id = $2
             ORDER BY created_at DESC
             LIMIT 1`,
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(diag1.blocked_code).toBe('NO_FEASIBLE_PROFILE');
        expect(diag1.blocked_next_action).toMatch(/Pause.*Resume|暂停.*恢复/);

        const activeLeases1 = await adminPool.query<{ readonly cnt: string }>(
          'SELECT COUNT(*)::text AS cnt FROM opc.lease WHERE company_id = $1 AND step_id = $2 AND active = true',
          [tenant.companyId, task.stepId],
        );
        expect(Number(activeLeases1.rows[0]!.cnt)).toBe(0);

        const stepRow1 = (
          await adminPool.query<{
            readonly status: string;
            readonly retry_count: number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, retry_count, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(stepRow1.status).toBe('WAITING');
        expect(stepRow1.retry_count).toBe(0);
        expect(stepRow1.blocked_reason).toContain('NO_FEASIBLE_PROFILE');

        const waitRows1 = (
          await adminPool.query<{
            readonly id: string;
            readonly state: string;
            readonly wait_kind: string;
            readonly match_event_type: string | null;
            readonly match_correlation_key: string | null;
            readonly deadline_at: Date | null;
          }>(
            `SELECT id, state, wait_kind, match_event_type, match_correlation_key, deadline_at
             FROM opc.wait_registration
             WHERE company_id = $1 AND step_id = $2`,
            [tenant.companyId, task.stepId],
          )
        ).rows;
        expect(waitRows1).toHaveLength(1);
        expect(waitRows1[0]!.state).toBe('PENDING');
        expect(waitRows1[0]!.wait_kind).toBe('EVENT');
        expect(waitRows1[0]!.match_event_type).toBe('task.resumed');
        expect(waitRows1[0]!.match_correlation_key).toBe(task.taskId);
        expect(waitRows1[0]!.deadline_at).toBeNull();

        // 3. Even after advancing >5s, housekeeping + step ticks keep the step ASLEEP in WAITING (zero 5s spin)
        await adminPool.query(
          `UPDATE opc.wait_registration
           SET created_at = clock_timestamp() - interval '15 seconds'
           WHERE company_id = $1 AND id = $2`,
          [tenant.companyId, waitRows1[0]!.id],
        );
        const hkAsleep = await runtime.tickHousekeeping();
        expect(hkAsleep.errors).toEqual([]);
        expect(hkAsleep.wokenWaits).toBe(0);
        expect(hkAsleep.expiredWaits).toBe(0);

        const tickAsleep = await runtime.tickSteps();
        expect(tickAsleep.errors).toEqual([]);
        expect(tickAsleep.executedSteps).toBe(0);
        expect(modelInvokeCount).toBe(0);

        const waitStillPending = (
          await adminPool.query<{ readonly state: string }>(
            'SELECT state FROM opc.wait_registration WHERE company_id = $1 AND id = $2',
            [tenant.companyId, waitRows1[0]!.id],
          )
        ).rows[0]!;
        expect(waitStillPending.state).toBe('PENDING');

        // 4. Restore feasible profile configuration, then run authorized Pause -> Resume -> housekeeping -> tickSteps
        postClaimNoFeasibleMode = false;
        const taskVerRow = (
          await adminPool.query<{ readonly version: string | number }>(
            'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.taskId],
          )
        ).rows[0]!;

        const pausedRes = await pauseTask(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          taskId: task.taskId,
          expectedVersion: Number(taskVerRow.version),
          reason: 'Pause while fixing model profile configuration',
          idempotencyKey: `det-park-pause:${randomUUID()}`,
        });
        expect(pausedRes.result.paused).toBe(true);

        // Pausing preserves WAITING step & PENDING wait_registration
        const waitAfterPause = (
          await adminPool.query<{ readonly state: string }>(
            'SELECT state FROM opc.wait_registration WHERE company_id = $1 AND id = $2',
            [tenant.companyId, waitRows1[0]!.id],
          )
        ).rows[0]!;
        expect(waitAfterPause.state).toBe('PENDING');

        const resumedRes = await resumeTask(busA, {
          companyId: tenant.companyId,
          actorPrincipalId: tenant.founderPrincipalId,
          taskId: task.taskId,
          expectedVersion: pausedRes.result.version,
          reason: 'Model profile configuration restored',
          idempotencyKey: `det-park-resume:${randomUUID()}`,
        });
        expect(resumedRes.result.paused).toBe(false);

        const hkWake = await runtime.tickHousekeeping();
        expect(hkWake.errors).toEqual([]);
        expect(hkWake.wokenWaits).toBeGreaterThanOrEqual(1);

        const waitAfterWake = (
          await adminPool.query<{
            readonly state: string;
            readonly matched_event_id: string | null;
          }>(
            'SELECT state, matched_event_id FROM opc.wait_registration WHERE company_id = $1 AND id = $2',
            [tenant.companyId, waitRows1[0]!.id],
          )
        ).rows[0]!;
        expect(waitAfterWake.state).toBe('CONSUMED');
        expect(waitAfterWake.matched_event_id).toBeTruthy();

        const tickRecover = await runtime.tickSteps();
        expect(tickRecover.errors).toEqual([]);
        expect(tickRecover.executedSteps).toBe(1);
        expect(modelInvokeCount).toBe(1);

        const finalStepRow = (
          await adminPool.query<{
            readonly status: string;
            readonly epoch: string | number;
            readonly blocked_reason: string | null;
          }>(
            'SELECT status, epoch, blocked_reason FROM opc.step WHERE company_id = $1 AND id = $2',
            [tenant.companyId, task.stepId],
          )
        ).rows[0]!;
        expect(finalStepRow.status).toBe('VERIFYING');
        expect(Number(finalStepRow.epoch)).toBe(2);
        expect(finalStepRow.blocked_reason).toBeNull();
      } finally {
        busASpy.mockRestore();
        await runtime.stop();
      }
    });
  }, 60_000);
});
