import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SYSTEM_WEBHOOK_OUTBOX_PURPOSE,
  createKernelRuntimePort,
  createOpcServer,
  getOpcServerBackgroundRuntime,
} from '../../apps/server/src/index.js';
import {
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  signWebhookBody,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  ackEvents,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  configureEventSubscription,
  createPgPool,
  createPrincipal,
  createTask,
  getActionIntent,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  readEvents,
  reconcileFact,
  recordAttemptOutcome,
  recordHandedOffAttemptUnknown,
  requestGatewaySlot,
  reserveBudget,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  wakeDueWaits,
  withIsolatedTestDb,
  withTransaction,
} from '../../packages/kernel/src/index.js';
import {
  AgentHarness,
  type ExecutionProfileCandidate,
  type ExternalActionAdapterPort,
} from '../../packages/runtime/src/index.js';
import {
  OpcError,
  canonicalizeJson,
  microUsd,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_PROFILE_CANDIDATES: readonly ExecutionProfileCandidate[] = [
  {
    profileId: 'ft-t1-stub',
    supportedTiers: ['T1', 'T2'],
    modelId: 'ft-stub-model',
    providerId: 'ft-stub',
    dataRegions: ['local'],
    capabilities: ['json', 'tools'],
    maxSensitivity: 'confidential',
    qualityScore: 0.9,
    expectedLatencyMs: 50,
    expectedModelCostMicroUsd: microUsd(1_000n),
  },
];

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

function clonePgPool(basePool: ReturnType<typeof createPgPool>): ReturnType<typeof createPgPool> {
  const opts = basePool.options;
  const connStr =
    opts.connectionString ??
    `postgresql://${opts.user ?? 'opc'}:${String(opts.password ?? 'opc_dev_only')}@${opts.host ?? '127.0.0.1'}:${String(opts.port ?? 54329)}/${opts.database ?? 'postgres'}`;
  return createPgPool(connStr);
}

function createScriptedModelGateway(
  responses: readonly string[],
  onInvoke?: (req: ModelInvokeRequest, callNo: number) => Promise<void> | void,
): ModelGatewayPort {
  let callIndex = 0;
  return {
    describe() {
      return {
        providerId: 'ft-stub',
        modelId: 'ft-stub-model',
        supportsStreaming: true,
        supportsToolCalls: true,
        supportsJsonMode: true,
        maxContextTokens: 32_000,
        maxOutputTokens: 4_096,
      };
    },
    async *invokeStream(req: ModelInvokeRequest): AsyncIterable<ModelStreamEvent> {
      const currentCall = callIndex + 1;
      const text = responses[Math.min(callIndex, responses.length - 1)] ?? '{}';
      callIndex += 1;
      if (onInvoke !== undefined) {
        await onInvoke(req, currentCall);
      }
      const usage = {
        inputTokens: 100,
        outputTokens: 50,
        costMicroUsd: microUsd(500n),
      };
      yield { type: 'chunk', delta: text, index: 0 };
      yield { type: 'usage', usage, usageReported: true };
      yield { type: 'done', finishReason: 'stop', fullText: text, usage, usageReported: true };
    },
  };
}

async function assertEnvelopeConservation(
  pool: ReturnType<typeof createPgPool>,
  companyIdValue: string,
  envelopeIdValue: string,
): Promise<{
  readonly cap: bigint;
  readonly free: bigint;
  readonly delegated: bigint;
  readonly held: bigint;
  readonly risk: bigint;
  readonly actual: bigint;
  readonly netOverspend: bigint;
  readonly frozen: boolean;
}> {
  const res = await pool.query<{
    readonly cap: string;
    readonly free: string;
    readonly delegated: string;
    readonly held: string;
    readonly risk: string;
    readonly actual: string;
    readonly net_overspend: string;
    readonly frozen: boolean;
  }>(
    `SELECT cap, free, delegated, held, risk, actual, net_overspend, frozen
     FROM opc.envelope
     WHERE company_id = $1 AND id = $2`,
    [companyIdValue, envelopeIdValue],
  );
  const row = res.rows[0];
  expect(row).toBeDefined();
  const cap = BigInt(row!.cap);
  const free = BigInt(row!.free);
  const delegated = BigInt(row!.delegated);
  const held = BigInt(row!.held);
  const risk = BigInt(row!.risk);
  const actual = BigInt(row!.actual);
  const netOverspend = BigInt(row!.net_overspend);
  expect(free + delegated + held + risk + actual).toBe(cap);
  return {
    cap,
    free,
    delegated,
    held,
    risk,
    actual,
    netOverspend,
    frozen: row!.frozen,
  };
}

async function startToggleWebhookServer(): Promise<{
  readonly url: string;
  setShouldFail: (fail: boolean) => void;
  readonly deliveries: Array<{
    readonly statusCode: number;
    readonly headers: IncomingMessage['headers'];
    readonly rawBody: string;
  }>;
  readonly close: () => Promise<void>;
}> {
  let shouldFail = true;
  const deliveries: Array<{
    readonly statusCode: number;
    readonly headers: IncomingMessage['headers'];
    readonly rawBody: string;
  }> = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const statusCode = shouldFail ? 500 : 200;
      deliveries.push({ statusCode, headers: req.headers, rawBody });
      res.writeHead(statusCode, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: !shouldFail }));
    });
  });

  await new Promise<void>((resolveListen) =>
    server.listen(0, '127.0.0.1', () => resolveListen()),
  );
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/webhook`,
    setShouldFail: (fail: boolean) => {
      shouldFail = fail;
    },
    deliveries,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resClose, rejClose) =>
        server.close((err) => (err ? rejClose(err) : resClose())),
      );
    },
  };
}

describe('FT-01 to FT-09: Kernel & Runtime Fault-Injection Matrix', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('FT-01: serializes concurrent last-micro-USD reserveBudget race with at most 1 winner, BUDGET_EXCEEDED loser, and strict budget conservation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-01 Budget Race Corp',
        capMicroUsd: microUsd(2_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft01-boot',
      });
      const bus = new CommandBus(pool);

      const worker1 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft01-worker-1',
        kind: 'agent',
        name: 'FT01-Worker-1',
        permissions: ['org.request.route'],
      });
      const worker2 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft01-worker-2',
        kind: 'agent',
        name: 'FT01-Worker-2',
        permissions: ['org.request.route'],
      });
      const finance = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft01-finance',
        kind: 'service',
        name: 'FT01-Finance',
        permissions: ['usage.settle'],
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'FT-01 Last-Micro-USD Envelope',
        idempotencyKey: 'ft01-open-env',
      });

      // Populate spent (400_000n) and held (599_999n), leaving literally 1n micro-USD free.
      const spentRes = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker1.result.principalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(400_000n),
        idempotencyKey: 'ft01-reserve-spent',
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: finance.result.principalId,
        envelopeId: envRes.result.envelopeId,
        reservationId: spentRes.result.reservationId,
        providerAccount: 'model:ft01',
        billLine: 'ft01-bill-1',
        amountMicroUsd: microUsd(400_000n),
        idempotencyKey: 'ft01-settle-1',
      });
      await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker1.result.principalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(599_999n),
        idempotencyKey: 'ft01-reserve-bulk',
      });

      const preRace = await assertEnvelopeConservation(
        pool,
        seeded.companyId,
        envRes.result.envelopeId,
      );
      expect(preRace.free).toBe(1n);
      expect(preRace.held).toBe(599_999n);
      expect(preRace.actual).toBe(400_000n);

      // Two workers concurrently race on independent PG pools for the final 1 micro-USD.
      const pool1 = clonePgPool(pool);
      const pool2 = clonePgPool(pool);
      try {
        const outcomes = await Promise.allSettled([
          reserveBudget(new CommandBus(pool1), {
            companyId: seeded.companyId,
            actorPrincipalId: worker1.result.principalId,
            envelopeId: envRes.result.envelopeId,
            amountMicroUsd: microUsd(1n),
            idempotencyKey: 'ft01-race-w1',
          }),
          reserveBudget(new CommandBus(pool2), {
            companyId: seeded.companyId,
            actorPrincipalId: worker2.result.principalId,
            envelopeId: envRes.result.envelopeId,
            amountMicroUsd: microUsd(1n),
            idempotencyKey: 'ft01-race-w2',
          }),
        ]);

        const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
        const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.reason).toBeInstanceOf(OpcError);
        expect((rejected[0]!.reason as OpcError).code).toBe('BUDGET_EXCEEDED');
      } finally {
        await pool1.end();
        await pool2.end();
      }

      const postRace = await assertEnvelopeConservation(
        pool,
        seeded.companyId,
        envRes.result.envelopeId,
      );
      expect(postRace.free).toBe(0n);
      expect(postRace.held).toBe(600_000n);
      expect(postRace.actual).toBe(400_000n);

      const acctRow = await pool.query<{ readonly allocated: string }>(
        'SELECT allocated FROM opc.budget_account WHERE company_id = $1 AND id = $2',
        [seeded.companyId, seeded.budgetAccountId],
      );
      expect(BigInt(acctRow.rows[0]!.allocated)).toBe(
        postRace.free + postRace.delegated + postRace.held + postRace.risk + postRace.actual,
      );
    });
  });

  it('FT-02: rejects resurrected stale worker (fencing epoch 1) with FENCING_EPOCH_STALE after lease expiry and reclaim (epoch 2)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-02 Fencing Epoch Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft02-boot',
      });
      const bus = new CommandBus(pool);

      const worker1 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft02-w1',
        kind: 'agent',
        name: 'FT02-Worker-1',
        permissions: ['step.claim', 'step.result.submit'],
      });
      const worker2 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft02-w2',
        kind: 'agent',
        name: 'FT02-Worker-2',
        permissions: ['step.claim', 'step.result.submit'],
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft02-task',
        title: 'FT-02 Fenced Step Task',
        steps: [{ stepKey: 's1', title: 'Fenced work', executionTier: 'T1' }],
      });
      const step = taskRes.result.steps[0]!;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft02-ready',
      });

      // Worker 1 claims step at fencing epoch 1.
      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker1.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'ft02-claim-1',
        leaseTtlMs: 30_000,
      });
      expect(claim1.result.fencingEpoch).toBe(1);

      // Deterministically backdate Worker 1's lease expires_at to simulate lease expiry.
      await pool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '15 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, claim1.result.leaseId],
      );

      // Worker 2 reclaims step -> fencing epoch 2, Worker 1 run marked LOST.
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker2.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'ft02-claim-2',
        leaseTtlMs: 30_000,
      });
      expect(claim2.result.fencingEpoch).toBe(2);
      expect(claim2.result.runId).not.toBe(claim1.result.runId);

      const oldRun = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.run WHERE company_id = $1 AND id = $2',
        [seeded.companyId, claim1.result.runId],
      );
      expect(oldRun.rows[0]?.status).toBe('LOST');

      // Resurrected Worker 1 attempts submitStepOutcome (submit_result + heartbeat) with stale epoch 1 -> FENCING_EPOCH_STALE!
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: seeded.companyId,
          actorPrincipalId: worker1.result.principalId,
          stepId: step.stepId,
          runId: claim1.result.runId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: 1,
          output: { staleWriter: true },
          idempotencyKey: 'ft02-stale-submit-w1',
        }),
        'FENCING_EPOCH_STALE',
      );
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: worker1.result.principalId,
          stepId: step.stepId,
          runId: claim1.result.runId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: 1,
          idempotencyKey: 'ft02-stale-hb-w1',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Worker 2 (fencing epoch 2) succeeds uniquely!
      const validSubmit = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: seeded.companyId,
        actorPrincipalId: worker2.result.principalId,
        stepId: step.stepId,
        runId: claim2.result.runId,
        leaseId: claim2.result.leaseId,
        fencingEpoch: 2,
        output: { authoritativeWriter: 'worker-2' },
        idempotencyKey: 'ft02-valid-submit-w2',
      });
      expect(validSubmit.result.kind).toBe('submit_result');
      if (validSubmit.result.kind === 'submit_result') {
        expect(validSubmit.result.stepStatus).toBe('VERIFYING');
      }

      const stepResults = await pool.query<{
        readonly run_id: string;
        readonly producer_principal_id: string;
      }>(
        'SELECT run_id, producer_principal_id FROM opc.step_result WHERE company_id = $1 AND step_id = $2',
        [seeded.companyId, step.stepId],
      );
      expect(stepResults.rows).toEqual([
        {
          run_id: claim2.result.runId,
          producer_principal_id: worker2.result.principalId,
        },
      ]);
    });
  });

  it('FT-03: transitions lost-receipt external action via recordHandedOffAttemptUnknown to UNKNOWN then reconciles to EFFECT_CONFIRMED/SUCCEEDED with externalCalls === 1', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-03 Lost Receipt Reconcile Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft03-boot',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft03-worker',
        kind: 'agent',
        name: 'FT03-Worker',
        permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'action.commit', 'view.query'],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft03-reconciler',
        kind: 'service',
        name: 'FT03-Reconciler',
        permissions: ['action.reconcile', 'usage.settle', 'view.query'],
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'FT-03 Action Envelope',
        idempotencyKey: 'ft03-env',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft03-task',
        title: 'FT-03 Lost Receipt Charge',
        envelopeId: envRes.result.envelopeId,
        steps: [{ stepKey: 'charge', title: 'Charge external provider', executionTier: 'T2' }],
      });
      const step = taskRes.result.steps[0]!;
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft03-ready',
      });
      const claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'ft03-claim',
      });

      const reservation = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(200_000n),
        principalId: worker.result.principalId,
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        idempotencyKey: 'ft03-reserve',
      });

      const prep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft03-prep',
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        runId: claim.result.runId,
        capabilityRef: 'stripe.charge',
        businessKey: 'ft03-charge-001',
        params: { targetRef: 'cus_ft03', amountCents: 2000 },
        reservationId: reservation.result.reservationId,
        estimatedCostMicroUsd: microUsd(200_000n),
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft03-approve',
        actionIntentId: prep.result.actionIntentId,
        expectedParamsHash: prep.result.paramsHash,
        remaining: 2,
      });

      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft03-commit',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft03-handoff',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });

      // External stub applies side effect ONCE, records receipt remotely, then drops TCP response with UNKNOWN_EXTERNAL_EFFECT.
      let externalCalls = 0;
      const remoteLedger = new Map<string, { readonly receiptKey: string; readonly settled: boolean }>();
      const executeExternalWithLostReceipt = async (businessKey: string): Promise<never> => {
        externalCalls += 1;
        remoteLedger.set(businessKey, { receiptKey: 'ch_ft03_confirmed_001', settled: true });
        throw new OpcError(
          'UNKNOWN_EXTERNAL_EFFECT',
          'Response socket timed out after provider accepted request',
        );
      };

      const dispatchErr = await expectOpcErrorCode(
        executeExternalWithLostReceipt('ft03-charge-001'),
        'UNKNOWN_EXTERNAL_EFFECT',
      );
      expect(externalCalls).toBe(1);

      // Even if the worker lease expired during timeout, recordHandedOffAttemptUnknown classifies attempt -> UNKNOWN.
      await pool.query(
        `UPDATE opc.lease SET expires_at = clock_timestamp() - interval '5 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, claim.result.leaseId],
      );
      const unknownRes = await recordHandedOffAttemptUnknown(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft03-mark-unknown',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        errorDetail: dispatchErr.message,
      });
      expect(unknownRes.result.attemptStatus).toBe('UNKNOWN');
      expect(unknownRes.result.intentStatus).toBe('UNKNOWN');
      expect(unknownRes.result.reservationStatus).toBe('AT_RISK');

      // Even after reclaiming a fresh active lease on the step, blind retry while UNKNOWN MUST fail with INVALID_STATE_TRANSITION!
      const freshClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'ft03-reclaim-after-unknown',
      });
      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ft03-blind-retry',
          actionIntentId: prep.result.actionIntentId,
          leaseId: freshClaim.result.leaseId,
          fencingEpoch: freshClaim.result.fencingEpoch,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Independent reconciler queries provider ledger and resolves UNKNOWN -> EFFECT_CONFIRMED / SUCCEEDED.
      const remoteFact = remoteLedger.get('ft03-charge-001')!;
      expect(remoteFact.settled).toBe(true);
      const reconciled = await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'ft03-reconcile-confirm',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        resolvedIntentStatus: 'SUCCEEDED',
        providerAccount: 'stripe:prod-ft03',
        receiptKey: remoteFact.receiptKey,
        evidenceRef: `stripe://charges/${remoteFact.receiptKey}`,
        evidence: { chargeId: remoteFact.receiptKey, amountCents: 2000 },
      });
      expect(reconciled.result.attemptStatus).toBe('EFFECT_CONFIRMED');
      expect(reconciled.result.intentStatus).toBe('SUCCEEDED');
      expect(reconciled.result.externalEffectId).toBeTruthy();

      // Zero duplicate external dispatches occurred.
      expect(externalCalls).toBe(1);
      const detail = await getActionIntent(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        actionIntentId: prep.result.actionIntentId,
      });
      expect(detail.result.status).toBe('SUCCEEDED');
      expect(detail.result.attempts).toHaveLength(1);
      expect(detail.result.attempts[0]?.status).toBe('EFFECT_CONFIRMED');
    });
  });

  it('FT-04: parks timed-out non-idempotent external action in UNKNOWN manual reconciliation queue with zero automatic retry/resend on restart', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-ft04-artifacts-'));
      cleanups.push(async () => rm(artifactDir, { recursive: true, force: true }));

      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-04 Non-Idempotent Action Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft04-boot',
      });
      const bus = new CommandBus(pool);
      const app = createOpcServer({ pool, bus });
      cleanups.push(() => app.close());
      await app.ready();

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft04-worker',
        kind: 'agent',
        name: 'FT04-Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft04-reconciler',
        kind: 'service',
        name: 'FT04-Reconciler',
        permissions: ['action.reconcile', 'view.query'],
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft04-task',
        title: 'FT-04 Non-Idempotent Bank Wire',
        steps: [{ stepKey: 'wire', title: 'Send non-idempotent wire', executionTier: 'T1' }],
      });
      const step = taskRes.result.steps[0]!;
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft04-ready',
      });

      let dispatchCalls = 0;
      const nonIdempotentAdapter: ExternalActionAdapterPort = {
        async dispatch() {
          dispatchCalls += 1;
          throw new OpcError(
            'UNKNOWN_EXTERNAL_EFFECT',
            'Non-idempotent wire endpoint timed out; provider offers no status query API',
          );
        },
      };

      const harness = new AgentHarness({
        kernel: createKernelRuntimePort({
          bus,
          defaultReconcilerPrincipalId: reconciler.result.principalId,
        }),
        modelGateway: createScriptedModelGateway([
          JSON.stringify({
            type: 'prepare_action',
            capabilityRef: 'bank.non_idempotent_wire',
            businessKey: 'wire-ft04-001',
            targetRef: 'iban:DE89370400440532013000',
            params: { amountEur: 7500 },
            requiresApproval: true,
          }),
          JSON.stringify({
            type: 'complete',
            outputText: 'should-never-reach-complete-while-unknown',
            summary: 'unreachable',
          }),
        ]),
        mcpGateway: new ManagedMcpGateway(),
        artifactStore: new LocalArtifactStore(artifactDir),
        actionAdapter: nonIdempotentAdapter,
      });

      const baseExecuteInput = {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        reconcilerPrincipalId: reconciler.result.principalId,
        stepId: step.stepId,
        constitutionPolicy: 'Never auto-retry UNKNOWN external effects.',
        goalAcceptance: 'Execute approved wire exactly once.',
        taskContract: 'Prepare action and await Founder approval.',
        profileCandidates: DEFAULT_PROFILE_CANDIDATES,
        allowedDataRegions: ['local'],
        dataSensitivity: 'internal' as const,
        minQualityScore: 0.5,
        remainingBudgetMicroUsd: microUsd(1_000_000n),
      };

      // Pass 1: Harness prepares action and parks in WAITING_APPROVAL (0 external dispatches).
      const pass1 = await harness.executeStep({
        ...baseExecuteInput,
        claimIdempotencyKey: 'ft04-claim-1',
      });
      expect(pass1.status).toBe('WAITING_APPROVAL');
      expect(dispatchCalls).toBe(0);
      if (pass1.status !== 'WAITING_APPROVAL') {
        throw new Error('Expected WAITING_APPROVAL');
      }

      // Founder approves with remaining = 2 (proving even extra approval uses cannot trigger blind resend).
      const intentBeforeApprove = await getActionIntent(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        actionIntentId: pass1.actionIntentId,
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft04-approve-wire',
        actionIntentId: pass1.actionIntentId,
        expectedParamsHash: intentBeforeApprove.result.paramsHash,
        remaining: 2,
      });
      const woke = await wakeDueWaits(pool, seeded.companyId);
      expect(woke.wokenCount).toBe(1);

      // Pass 2: Harness dispatches ONCE -> timeout throws UNKNOWN_EXTERNAL_EFFECT -> attempt recorded as UNKNOWN.
      await expectOpcErrorCode(
        harness.executeStep({
          ...baseExecuteInput,
          claimIdempotencyKey: 'ft04-claim-2',
        }),
        'UNKNOWN_EXTERNAL_EFFECT',
      );
      expect(dispatchCalls).toBe(1);

      // Verify attempt is in opc.dispatch_attempt (UNKNOWN) and exposed in manual reconciliation queue (/api/actions/reconcilable).
      const attemptsDb1 = await pool.query<{ readonly id: string; readonly status: string }>(
        `SELECT id, status FROM opc.dispatch_attempt
         WHERE company_id = $1 AND action_intent_id = $2`,
        [seeded.companyId, pass1.actionIntentId],
      );
      expect(attemptsDb1.rows).toHaveLength(1);
      expect(attemptsDb1.rows[0]?.status).toBe('UNKNOWN');

      const queueRes = await app.inject({
        method: 'GET',
        url: '/api/actions/reconcilable?status=UNKNOWN',
        headers: { authorization: `Bearer ${seeded.founderToken!}` },
      });
      expect(queueRes.statusCode).toBe(200);
      const queueBody = queueRes.json() as {
        readonly attempts: ReadonlyArray<{
          readonly dispatchAttemptId: string;
          readonly attemptStatus: string;
          readonly intentStatus: string;
        }>;
      };
      expect(queueBody.attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dispatchAttemptId: attemptsDb1.rows[0]!.id,
            attemptStatus: 'UNKNOWN',
            intentStatus: 'UNKNOWN',
          }),
        ]),
      );

      // Pass 3: Simulate worker crash + lease expiry + restart -> harness refuses to resend (CONFLICT_CAS) and dispatchCalls stays strictly 1!
      await pool.query(
        `UPDATE opc.lease SET expires_at = clock_timestamp() - interval '15 seconds'
         WHERE company_id = $1 AND step_id = $2 AND active = true`,
        [seeded.companyId, step.stepId],
      );
      await expectOpcErrorCode(
        harness.executeStep({
          ...baseExecuteInput,
          claimIdempotencyKey: 'ft04-claim-3-restart',
        }),
        'CONFLICT_CAS',
      );
      expect(dispatchCalls).toBe(1);

      const attemptsDb2 = await pool.query<{ readonly id: string; readonly status: string }>(
        `SELECT id, status FROM opc.dispatch_attempt
         WHERE company_id = $1 AND action_intent_id = $2`,
        [seeded.companyId, pass1.actionIntentId],
      );
      expect(attemptsDb2.rows).toHaveLength(1);
      expect(attemptsDb2.rows[0]?.status).toBe('UNKNOWN');
    });
  });

  it('FT-05: preserves crash-boundary consistency across opc.step, opc.dispatch_attempt, opc.outbox_event, and opc.envelope before and after markAttemptHandoff + settleUsage', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-05 Crash Boundary Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft05-boot',
      });
      const bus = new CommandBus(pool);
      const app = createOpcServer({ pool, bus });
      cleanups.push(() => app.close());
      await app.ready();

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft05-worker',
        kind: 'agent',
        name: 'FT05-Worker',
        permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'action.commit', 'view.query'],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft05-reconciler',
        kind: 'service',
        name: 'FT05-Reconciler',
        permissions: ['action.reconcile', 'usage.settle', 'view.query'],
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'FT-05 Envelope',
        idempotencyKey: 'ft05-env',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft05-task',
        title: 'FT-05 Two-Boundary Crash Task',
        envelopeId: envRes.result.envelopeId,
        steps: [
          { stepKey: 'pre-handoff', title: 'Crash before handoff', executionTier: 'T2' },
          { stepKey: 'post-handoff', title: 'Crash after handoff', executionTier: 'T2' },
        ],
      });
      const [s1, s2] = taskRes.result.steps;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft05-ready',
      });

      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s1!.stepId,
        idempotencyKey: 'ft05-claim-1',
      });
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s2!.stepId,
        idempotencyKey: 'ft05-claim-2',
      });

      const res1 = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(200_000n),
        taskId: taskRes.result.taskId,
        stepId: s1!.stepId,
        idempotencyKey: 'ft05-res-1',
      });
      const res2 = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(300_000n),
        taskId: taskRes.result.taskId,
        stepId: s2!.stepId,
        idempotencyKey: 'ft05-res-2',
      });

      const prep1 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-prep-1',
        taskId: taskRes.result.taskId,
        stepId: s1!.stepId,
        runId: claim1.result.runId,
        capabilityRef: 'api.notify',
        businessKey: 'ft05-k1',
        params: { url: 'https://hooks.example.test/1' },
        reservationId: res1.result.reservationId,
      });
      const prep2 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-prep-2',
        taskId: taskRes.result.taskId,
        stepId: s2!.stepId,
        runId: claim2.result.runId,
        capabilityRef: 'api.notify',
        businessKey: 'ft05-k2',
        params: { url: 'https://hooks.example.test/2' },
        reservationId: res2.result.reservationId,
      });

      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft05-app-1',
        actionIntentId: prep1.result.actionIntentId,
        expectedParamsHash: prep1.result.paramsHash,
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft05-app-2',
        actionIntentId: prep2.result.actionIntentId,
        expectedParamsHash: prep2.result.paramsHash,
      });

      // Boundary 1: Interruption BEFORE markAttemptHandoff (plus rolled-back mid-flight tx leaves zero partial mutations).
      const commit1 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-commit-1',
        actionIntentId: prep1.result.actionIntentId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
      });

      await expect(
        withTransaction(pool, async (client) => {
          await client.query(
            `UPDATE opc.dispatch_attempt SET status = 'HANDOFF_MARKED' WHERE company_id = $1 AND id = $2`,
            [seeded.companyId, commit1.result.dispatchAttemptId],
          );
          throw new Error('simulated_power_loss_before_handoff_commit');
        }),
      ).rejects.toThrow('simulated_power_loss_before_handoff_commit');

      const attempt1AfterCrash = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.dispatch_attempt WHERE company_id = $1 AND id = $2',
        [seeded.companyId, commit1.result.dispatchAttemptId],
      );
      expect(attempt1AfterCrash.rows[0]?.status).toBe('AUTHORIZED');

      // Pre-handoff abort cleanly transitions attempt #1 -> NOT_SENT.
      const notSent1 = await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-not-sent-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        outcome: 'NOT_SENT',
        errorDetail: 'Worker crashed prior to socket handoff',
      });
      expect(notSent1.result.attemptStatus).toBe('NOT_SENT');
      expect(notSent1.result.intentStatus).toBe('RETRY_READY');

      // Boundary 2: Crash AFTER markAttemptHandoff (before outcome or step completion), then UNKNOWN + settleUsage.
      const commit2 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-commit-2',
        actionIntentId: prep2.result.actionIntentId,
        leaseId: claim2.result.leaseId,
        fencingEpoch: claim2.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-handoff-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        leaseId: claim2.result.leaseId,
        fencingEpoch: claim2.result.fencingEpoch,
      });

      // Simulate worker crash + lease expiry right after handoff commit!
      await pool.query(
        `UPDATE opc.lease SET expires_at = clock_timestamp() - interval '10 seconds'
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, claim2.result.leaseId],
      );

      // Unresolved HANDOFF_MARKED attempt MUST be immediately enumerable via reconcilable view & DB!
      const enumBeforeUnknown = await app.inject({
        method: 'GET',
        url: '/api/actions/reconcilable',
        headers: { authorization: `Bearer ${seeded.founderToken!}` },
      });
      expect(enumBeforeUnknown.statusCode).toBe(200);
      const enumBody = enumBeforeUnknown.json() as {
        readonly attempts: ReadonlyArray<{ readonly dispatchAttemptId: string; readonly attemptStatus: string }>;
      };
      expect(enumBody.attempts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            dispatchAttemptId: commit2.result.dispatchAttemptId,
            attemptStatus: 'HANDOFF_MARKED',
          }),
        ]),
      );

      // Classify crashed handoff -> UNKNOWN (moves res2 held -> risk), then finance settles actual usage 250_000n.
      const unknown2 = await recordHandedOffAttemptUnknown(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft05-unknown-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        errorDetail: 'Worker terminated after HANDOFF_MARKED',
      });
      expect(unknown2.result.attemptStatus).toBe('UNKNOWN');
      expect(unknown2.result.reservationStatus).toBe('AT_RISK');

      const settled2 = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'ft05-settle-2',
        envelopeId: envRes.result.envelopeId,
        reservationId: res2.result.reservationId,
        providerAccount: 'api-notify:prod',
        billLine: 'ft05-bill-k2',
        amountMicroUsd: microUsd(250_000n),
      });
      expect(settled2.result.reservationStatus).toBe('SETTLED');

      // Cross-table consistency audit: opc.step, opc.dispatch_attempt, opc.outbox_event, opc.envelope.
      const stepRows = await pool.query<{ readonly step_key: string; readonly status: string }>(
        'SELECT step_key, status FROM opc.step WHERE company_id = $1 AND task_id = $2 ORDER BY step_key ASC',
        [seeded.companyId, taskRes.result.taskId],
      );
      expect(stepRows.rows).toEqual([
        { step_key: 'post-handoff', status: 'RUNNING' },
        { step_key: 'pre-handoff', status: 'RUNNING' },
      ]);

      const unresolvedAttempts = await pool.query<{ readonly id: string; readonly status: string }>(
        `SELECT id, status FROM opc.dispatch_attempt
         WHERE company_id = $1 AND status IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')`,
        [seeded.companyId],
      );
      expect(unresolvedAttempts.rows).toEqual([
        { id: commit2.result.dispatchAttemptId, status: 'UNKNOWN' },
      ]);

      const outboxRows = await pool.query<{
        readonly stream_sequence: string;
        readonly event_type: string;
      }>(
        'SELECT stream_sequence, event_type FROM opc.outbox_event WHERE company_id = $1 ORDER BY stream_sequence ASC',
        [seeded.companyId],
      );
      const seqs = outboxRows.rows.map((r) => BigInt(r.stream_sequence));
      for (let i = 1; i < seqs.length; i += 1) {
        expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
      }
      const eventTypes = new Set(outboxRows.rows.map((r) => r.event_type));
      expect(eventTypes.has('action.committed')).toBe(true);
      expect(eventTypes.has('action.handoff_marked')).toBe(true);
      expect(eventTypes.has('action.outcome_unknown')).toBe(true);
      expect(eventTypes.has('usage.settled')).toBe(true);

      const envState = await assertEnvelopeConservation(
        pool,
        seeded.companyId,
        envRes.result.envelopeId,
      );
      expect(envState.cap).toBe(1_000_000n);
      expect(envState.free).toBe(550_000n);
      expect(envState.held).toBe(200_000n);
      expect(envState.risk).toBe(0n);
      expect(envState.actual).toBe(250_000n);
    });
  });

  it('FT-06: rejects mutated params_hash and enforces atomic max_executions = 1 approval consumption across concurrent commitAction races and retries', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-06 Approval Binding Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft06-boot',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft06-worker',
        kind: 'agent',
        name: 'FT06-Worker',
        permissions: ['step.claim', 'action.prepare', 'action.commit', 'view.query'],
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft06-task',
        title: 'FT-06 Approval Integrity Task',
        steps: [
          { stepKey: 'single-use', title: 'Single execution approval', executionTier: 'T2' },
          { stepKey: 'tamper-check', title: 'Tampered params_hash check', executionTier: 'T2' },
        ],
      });
      const [s1, s2] = taskRes.result.steps;
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft06-ready',
      });

      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s1!.stepId,
        idempotencyKey: 'ft06-claim-1',
      });
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s2!.stepId,
        idempotencyKey: 'ft06-claim-2',
      });

      const prep1 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft06-prep-1',
        taskId: taskRes.result.taskId,
        stepId: s1!.stepId,
        runId: claim1.result.runId,
        capabilityRef: 'payments.transfer',
        businessKey: 'ft06-pay-1',
        params: { targetRef: 'acct_legit_001', amountCents: 5000 },
      });

      // 1. Mutated params_hash during approval OR re-prepare fails closed.
      const mutatedHash = createHash('sha256')
        .update(canonicalizeJson({ targetRef: 'acct_attacker_999', amountCents: 999999 }), 'utf8')
        .digest('hex');
      await expectOpcErrorCode(
        approveAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ft06-approve-bad-hash',
          actionIntentId: prep1.result.actionIntentId,
          expectedParamsHash: mutatedHash,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        prepareAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ft06-reprep-mutated',
          taskId: taskRes.result.taskId,
          stepId: s1!.stepId,
          runId: claim1.result.runId,
          capabilityRef: 'payments.transfer',
          businessKey: 'ft06-pay-1',
          params: { targetRef: 'acct_attacker_999', amountCents: 5000 },
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // 2. Founder approves with exact params_hash and max_executions = 1 (remaining: 1).
      const approved1 = await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft06-approve-1',
        actionIntentId: prep1.result.actionIntentId,
        expectedParamsHash: prep1.result.paramsHash,
        remaining: 1,
      });
      expect(approved1.result.remaining).toBe(1);
      expect(approved1.result.status).toBe('ACTIVE');

      // 3. Concurrent dual-pool commitAction race against max_executions = 1 -> strictly 1 winner!
      const pool1 = clonePgPool(pool);
      const pool2 = clonePgPool(pool);
      let winningAttemptId = '';
      try {
        const outcomes = await Promise.allSettled([
          commitAction(new CommandBus(pool1), {
            companyId: seeded.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'ft06-race-commit-a',
            actionIntentId: prep1.result.actionIntentId,
            leaseId: claim1.result.leaseId,
            fencingEpoch: claim1.result.fencingEpoch,
          }),
          commitAction(new CommandBus(pool2), {
            companyId: seeded.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'ft06-race-commit-b',
            actionIntentId: prep1.result.actionIntentId,
            leaseId: claim1.result.leaseId,
            fencingEpoch: claim1.result.fencingEpoch,
          }),
        ]);

        const fulfilled = outcomes.filter(
          (o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof commitAction>>> =>
            o.status === 'fulfilled',
        );
        const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(fulfilled[0]!.value.result.approvalRemaining).toBe(0);
        expect(fulfilled[0]!.value.result.approvalStatus).toBe('EXHAUSTED');
        expect(rejected[0]!.reason).toBeInstanceOf(OpcError);
        expect(['INVALID_STATE_TRANSITION', 'CONFLICT_CAS']).toContain(
          (rejected[0]!.reason as OpcError).code,
        );
        winningAttemptId = fulfilled[0]!.value.result.dispatchAttemptId;
      } finally {
        await pool1.end();
        await pool2.end();
      }

      // Even after clearing in-flight state via NOT_SENT -> RETRY_READY, exhausted approval (remaining=0) blocks a 2nd commit!
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft06-not-sent-1',
        dispatchAttemptId: winningAttemptId,
        outcome: 'NOT_SENT',
      });
      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ft06-second-commit-exceeds-max',
          actionIntentId: prep1.result.actionIntentId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
        }),
        'INVALID_STATE_TRANSITION',
      );

      const approvalRow = await pool.query<{ readonly remaining: number; readonly status: string }>(
        'SELECT remaining, status FROM opc.approval WHERE company_id = $1 AND id = $2',
        [seeded.companyId, approved1.result.approvalId],
      );
      expect(approvalRow.rows[0]).toEqual({ remaining: 0, status: 'EXHAUSTED' });

      // 4. Commit-time params_hash tamper check on s2 fails closed with VALIDATION_ERROR and creates 0 dispatch attempts.
      const prep2 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft06-prep-2',
        taskId: taskRes.result.taskId,
        stepId: s2!.stepId,
        runId: claim2.result.runId,
        capabilityRef: 'payments.transfer',
        businessKey: 'ft06-pay-2',
        params: { targetRef: 'acct_legit_002', amountCents: 1200 },
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft06-approve-2',
        actionIntentId: prep2.result.actionIntentId,
        expectedParamsHash: prep2.result.paramsHash,
        remaining: 1,
      });

      // Simulate post-approval drift of intent params_hash before commit.
      await pool.query(
        `UPDATE opc.action_intent
         SET params_hash = $3,
             params_json = '{"targetRef":"acct_tampered","amountCents":999999}'::jsonb
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, prep2.result.actionIntentId, mutatedHash],
      );

      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ft06-commit-tampered-hash',
          actionIntentId: prep2.result.actionIntentId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: claim2.result.fencingEpoch,
        }),
        'VALIDATION_ERROR',
      );

      const tamperedAttempts = await pool.query<{ readonly id: string }>(
        'SELECT id FROM opc.dispatch_attempt WHERE company_id = $1 AND action_intent_id = $2',
        [seeded.companyId, prep2.result.actionIntentId],
      );
      expect(tamperedAttempts.rows).toHaveLength(0);
    });
  });

  it('FT-07: blocks new side-effects on agent revocation (FORBIDDEN) and emergency stopCompany (COMPANY_STOPPED) while preserving in-flight UNKNOWN and reconciled attempts', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-07 Stop & Revocation Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft07-boot',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft07-worker',
        kind: 'agent',
        name: 'FT07-Active-Worker',
        permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'action.commit', 'view.query'],
      });
      const revokedWorker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft07-revoked-worker',
        kind: 'agent',
        name: 'FT07-Revoked-Worker',
        permissions: ['step.claim', 'action.prepare', 'action.commit', 'view.query'],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft07-reconciler',
        kind: 'service',
        name: 'FT07-Reconciler',
        permissions: ['action.reconcile', 'view.query'],
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft07-task',
        title: 'FT-07 Emergency Stop Task',
        steps: [
          { stepKey: 's-unknown', title: 'In-flight UNKNOWN attempt', executionTier: 'T2' },
          { stepKey: 's-handoff', title: 'In-flight HANDOFF_MARKED attempt', executionTier: 'T2' },
          { stepKey: 's-blocked-stop', title: 'Blocked by StopCompany', executionTier: 'T2' },
          { stepKey: 's-blocked-revoke', title: 'Blocked by grant revocation', executionTier: 'T2' },
        ],
      });
      const [sUnknown, sHandoff, sBlockedStop, sBlockedRevoke] = taskRes.result.steps;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft07-ready',
      });

      const c1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: sUnknown!.stepId,
        idempotencyKey: 'ft07-c1',
      });
      const c2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: sHandoff!.stepId,
        idempotencyKey: 'ft07-c2',
      });
      const c3 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: sBlockedStop!.stepId,
        idempotencyKey: 'ft07-c3',
      });
      const c4 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: revokedWorker.result.principalId,
        stepId: sBlockedRevoke!.stepId,
        idempotencyKey: 'ft07-c4',
      });

      const prepAndApprove = async (
        actorId: typeof worker.result.principalId,
        claim: typeof c1,
        stepIdVal: typeof sUnknown,
        key: string,
      ) => {
        const prep = await prepareAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: actorId,
          idempotencyKey: `ft07-prep-${key}`,
          taskId: taskRes.result.taskId,
          stepId: stepIdVal!.stepId,
          runId: claim.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `ft07-biz-${key}`,
          params: { url: `https://api.example.test/${key}` },
        });
        await approveAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `ft07-app-${key}`,
          actionIntentId: prep.result.actionIntentId,
          expectedParamsHash: prep.result.paramsHash,
        });
        return prep.result.actionIntentId;
      };

      const intentUnknown = await prepAndApprove(worker.result.principalId, c1, sUnknown, 'u1');
      const intentHandoff = await prepAndApprove(worker.result.principalId, c2, sHandoff, 'h2');
      const intentStop = await prepAndApprove(worker.result.principalId, c3, sBlockedStop, 'b3');
      const intentRevoke = await prepAndApprove(
        revokedWorker.result.principalId,
        c4,
        sBlockedRevoke,
        'r4',
      );

      // 1. Agent revocation blocks commitAction with FORBIDDEN.
      await pool.query(
        `UPDATE opc.grant_record
         SET revoked_at = clock_timestamp()
         WHERE company_id = $1 AND principal_id = $2 AND permission = 'action.commit'`,
        [seeded.companyId, revokedWorker.result.principalId],
      );
      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: revokedWorker.result.principalId,
          idempotencyKey: 'ft07-commit-revoked',
          actionIntentId: intentRevoke,
          leaseId: c4.result.leaseId,
          fencingEpoch: c4.result.fencingEpoch,
        }),
        'FORBIDDEN',
      );

      // 2. Hand off attempts #1 (UNKNOWN) and #2 (HANDOFF_MARKED) prior to emergency stop.
      const commit1 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft07-commit-1',
        actionIntentId: intentUnknown,
        leaseId: c1.result.leaseId,
        fencingEpoch: c1.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft07-handoff-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        leaseId: c1.result.leaseId,
        fencingEpoch: c1.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft07-unknown-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        errorDetail: 'Timed out right before emergency stop',
      });

      const commit2 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft07-commit-2',
        actionIntentId: intentHandoff,
        leaseId: c2.result.leaseId,
        fencingEpoch: c2.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'ft07-handoff-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        leaseId: c2.result.leaseId,
        fencingEpoch: c2.result.fencingEpoch,
      });

      // 3. Emergency StopCompany reports BOTH in-flight attempts explicitly and blocks new side-effects.
      const stopped = await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft07-emergency-stop',
        reason: 'FT-07 emergency kill switch',
      });
      expect(stopped.result.stopped).toBe(true);
      expect(stopped.result.stopEpoch).toBe(1);
      expect(
        stopped.result.inFlightDispatchAttempts.map((a) => ({
          id: a.dispatchAttemptId,
          status: a.status,
        })),
      ).toEqual(
        expect.arrayContaining([
          { id: commit1.result.dispatchAttemptId, status: 'UNKNOWN' },
          { id: commit2.result.dispatchAttemptId, status: 'HANDOFF_MARKED' },
        ]),
      );

      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ft07-commit-after-stop',
          actionIntentId: intentStop,
          leaseId: c3.result.leaseId,
          fencingEpoch: c3.result.fencingEpoch,
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        prepareAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ft07-prep-after-stop',
          taskId: taskRes.result.taskId,
          stepId: sBlockedStop!.stepId,
          runId: c3.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: 'ft07-blocked-new',
          params: { url: 'https://api.example.test/blocked' },
        }),
        'COMPANY_STOPPED',
      );

      // 4. In-flight attempts are NEVER silently dropped: attempt #2 can still be reconciled while stopped, while #1 stays UNKNOWN.
      const rec2 = await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'ft07-reconcile-2-while-stopped',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        resolvedIntentStatus: 'SUCCEEDED',
        providerAccount: 'webhook:ft07',
        receiptKey: 'rcpt-ft07-h2',
        evidenceRef: 'webhook://delivery/rcpt-ft07-h2',
      });
      expect(rec2.result.attemptStatus).toBe('EFFECT_CONFIRMED');
      expect(rec2.result.intentStatus).toBe('SUCCEEDED');

      const attemptsAfterStop = await pool.query<{ readonly id: string; readonly status: string }>(
        `SELECT id, status FROM opc.dispatch_attempt
         WHERE company_id = $1 AND id = ANY($2::uuid[])`,
        [seeded.companyId, [commit1.result.dispatchAttemptId, commit2.result.dispatchAttemptId]],
      );
      const byId = new Map(attemptsAfterStop.rows.map((r) => [r.id, r.status]));
      expect(byId.get(commit1.result.dispatchAttemptId)).toBe('UNKNOWN');
      expect(byId.get(commit2.result.dispatchAttemptId)).toBe('EFFECT_CONFIRMED');
    });
  });

  it('FT-08: releases the single maxRequests = 1 model gateway slot when entering WAITING_APPROVAL while preserving wait registration and budget reservation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-ft08-artifacts-'));
      cleanups.push(async () => rm(artifactDir, { recursive: true, force: true }));

      const seeded = await bootstrapCompany(pool, {
        companyName: 'FT-08 Wait Slot Release Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 1, maxQueued: 5, maxWaitMs: 30_000 },
        idempotencyKey: 'ft08-boot',
      });
      const bus = new CommandBus(pool);

      const worker1 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft08-w1',
        kind: 'agent',
        name: 'FT08-Worker-1',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });
      const worker2 = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft08-w2',
        kind: 'agent',
        name: 'FT08-Worker-2',
        permissions: ['org.request.route', 'view.query'],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft08-reconciler',
        kind: 'service',
        name: 'FT08-Reconciler',
        permissions: ['action.reconcile', 'view.query'],
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'FT-08 Wait Envelope',
        idempotencyKey: 'ft08-env',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft08-task',
        title: 'FT-08 External Approval Wait Task',
        envelopeId: envRes.result.envelopeId,
        steps: [
          {
            stepKey: 'wait-approval',
            title: 'Request approval then release slot',
            executionTier: 'T1',
            envelopeId: envRes.result.envelopeId,
          },
        ],
      });
      const step = taskRes.result.steps[0]!;
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ft08-ready',
      });

      // Reserve 300_000n budget for the step before execution.
      const stepReservation = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(300_000n),
        principalId: worker1.result.principalId,
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        idempotencyKey: 'ft08-reserve-step',
      });

      // Verify inside invokeStream that worker1 genuinely occupies the single maxRequests = 1 slot during model call.
      let occupiedDuringModelCall = 0;
      const harness = new AgentHarness({
        kernel: createKernelRuntimePort({
          bus,
          defaultReconcilerPrincipalId: reconciler.result.principalId,
        }),
        modelGateway: createScriptedModelGateway(
          [
            JSON.stringify({
              type: 'prepare_action',
              capabilityRef: 'crm.send_email',
              businessKey: 'ft08-email-1',
              targetRef: 'founder@example.test',
              params: { subject: 'Approval needed' },
              requiresApproval: true,
            }),
          ],
          async () => {
            const occRes = await pool.query<{ readonly cnt: number }>(
              `SELECT COUNT(*)::int AS cnt
               FROM opc.agent_request_ticket
               WHERE company_id = $1 AND state IN ('RESERVED', 'HANDOFF_MARKED', 'UNKNOWN')`,
              [seeded.companyId],
            );
            occupiedDuringModelCall = occRes.rows[0]?.cnt ?? 0;
          },
        ),
        mcpGateway: new ManagedMcpGateway(),
        artifactStore: new LocalArtifactStore(artifactDir),
      });

      const execRes = await harness.executeStep({
        companyId: seeded.companyId,
        actorPrincipalId: worker1.result.principalId,
        reconcilerPrincipalId: reconciler.result.principalId,
        stepId: step.stepId,
        claimIdempotencyKey: 'ft08-claim-1',
        constitutionPolicy: 'Release gateway slots before waiting for human approval.',
        goalAcceptance: 'Park cleanly in WAITING_APPROVAL without holding model slot.',
        taskContract: 'Prepare outbound email action for approval.',
        profileCandidates: DEFAULT_PROFILE_CANDIDATES,
        allowedDataRegions: ['local'],
        dataSensitivity: 'internal',
        minQualityScore: 0.5,
        remainingBudgetMicroUsd: microUsd(300_000n),
      });

      expect(occupiedDuringModelCall).toBe(1);
      expect(execRes.status).toBe('WAITING_APPROVAL');
      if (execRes.status !== 'WAITING_APPROVAL') {
        throw new Error('Expected WAITING_APPROVAL');
      }

      // 1. Model gateway ticket for worker1 MUST be RELEASED (0 occupied slots), allowing worker2 to acquire the sole maxRequests = 1 slot!
      const w1Tickets = await pool.query<{ readonly state: string }>(
        `SELECT state FROM opc.agent_request_ticket
         WHERE company_id = $1 AND principal_id = $2`,
        [seeded.companyId, worker1.result.principalId],
      );
      expect(w1Tickets.rows).toHaveLength(1);
      expect(w1Tickets.rows[0]?.state).toBe('RELEASED');

      const w2Slot = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker2.result.principalId,
        idempotencyKey: 'ft08-w2-acquire-sole-slot',
        requestKind: 'model.invoke',
        requestKey: `ft08-w2-${randomUUID()}`,
      });
      expect(w2Slot.result.state).toBe('RESERVED');

      // 2. Step wait registration and lease deactivation are preserved while waiting.
      const stepRow = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
        [seeded.companyId, step.stepId],
      );
      expect(stepRow.rows[0]?.status).toBe('WAITING');

      const waitRow = await pool.query<{
        readonly state: string;
        readonly wait_kind: string;
        readonly match_event_type: string;
        readonly match_correlation_key: string;
      }>(
        `SELECT state, wait_kind, match_event_type, match_correlation_key
         FROM opc.wait_registration
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, execRes.waitId],
      );
      expect(waitRow.rows[0]).toEqual({
        state: 'PENDING',
        wait_kind: 'EVENT',
        match_event_type: 'action.approved',
        match_correlation_key: execRes.actionIntentId,
      });

      const leaseRow = await pool.query<{ readonly active: boolean }>(
        'SELECT active FROM opc.lease WHERE company_id = $1 AND id = $2',
        [seeded.companyId, execRes.leaseId],
      );
      expect(leaseRow.rows[0]?.active).toBe(false);

      // 3. Budget reservation remains intact (HELD) with strict envelope conservation!
      const resRow = await pool.query<{ readonly status: string; readonly held: string }>(
        'SELECT status, held FROM opc.reservation WHERE company_id = $1 AND id = $2',
        [seeded.companyId, stepReservation.result.reservationId],
      );
      expect(resRow.rows[0]).toEqual({ status: 'HELD', held: '300000' });

      const envState = await assertEnvelopeConservation(
        pool,
        seeded.companyId,
        envRes.result.envelopeId,
      );
      expect(envState.held).toBe(300_000n);
      expect(envState.free).toBe(700_000n);
    });
  });

  it('FT-09: enforces idempotent command replay with zero duplicate outbox/state, monotonic cursor-resumed readEvents without skips, and non-acking poison webhook consumer recovery', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'FT-09 Delivery & Replay Corp A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft09-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'FT-09 Other Tenant B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'ft09-boot-b',
      });
      const bus = new CommandBus(pool);

      // 1. Duplicate/replayed command idempotency key produces ZERO duplicate tasks or outbox events.
      const created1 = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ft09-create-task-1',
        title: 'FT-09 Idempotent Task',
        steps: [{ stepKey: 's1', title: 'Draft step', executionTier: 'T0', capabilityRef: 'text.dedupe_lines', input: { text: 'a\na' } }],
      });
      expect(created1.replayed).toBe(false);

      const countsAfterFirst = await pool.query<{ readonly tasks: number; readonly events: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM opc.task WHERE company_id = $1) AS tasks,
           (SELECT COUNT(*)::int FROM opc.outbox_event WHERE company_id = $1) AS events`,
        [companyA.companyId],
      );
      expect(countsAfterFirst.rows[0]?.tasks).toBe(1);

      const createdReplay = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ft09-create-task-1',
        title: 'FT-09 Idempotent Task',
        steps: [{ stepKey: 's1', title: 'Draft step', executionTier: 'T0', capabilityRef: 'text.dedupe_lines', input: { text: 'a\na' } }],
      });
      expect(createdReplay.replayed).toBe(true);
      expect(createdReplay.result.taskId).toBe(created1.result.taskId);

      // Payload drift under the same idempotency key fails closed with IDEMPOTENCY_CONFLICT.
      await expectOpcErrorCode(
        createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'ft09-create-task-1',
          title: 'FT-09 Mutated Replay Title',
          steps: [{ stepKey: 's1', title: 'Draft step', executionTier: 'T0', capabilityRef: 'text.dedupe_lines', input: { text: 'a\na' } }],
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      const countsAfterReplay = await pool.query<{ readonly tasks: number; readonly events: number }>(
        `SELECT
           (SELECT COUNT(*)::int FROM opc.task WHERE company_id = $1) AS tasks,
           (SELECT COUNT(*)::int FROM opc.outbox_event WHERE company_id = $1) AS events`,
        [companyA.companyId],
      );
      expect(countsAfterReplay.rows[0]).toEqual(countsAfterFirst.rows[0]);

      // Emit additional outbox events so we can verify multi-page cursor resume and monotonic seq ordering.
      await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        accountId: companyA.budgetAccountId,
        capMicroUsd: microUsd(500_000n),
        label: 'FT-09 Env',
        idempotencyKey: 'ft09-env-1',
      });
      await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ft09-agent-1',
        kind: 'agent',
        name: 'FT09-Observer-Agent',
      });

      // 2. Cursor-resumed readEvents delivers strictly monotonic authorized seq without skips; rejects regressive/skip-ahead acks.
      const cursorSub = await configureEventSubscription(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        purpose: 'ft09-cursor-stream',
        scopeRef: '*',
        startFromSeq: 0n,
      });

      const page1 = await readEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: cursorSub.result.subscriptionId,
        generation: cursorSub.result.generation,
        limit: 2,
      });
      expect(page1.result.events).toHaveLength(2);
      const seq1 = BigInt(page1.result.events[0]!.streamSequence);
      const seq2 = BigInt(page1.result.events[1]!.streamSequence);
      expect(seq1).toBe(1n);
      expect(seq2).toBe(2n);

      await ackEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: cursorSub.result.subscriptionId,
        generation: cursorSub.result.generation,
        ackedSeq: seq2,
      });

      // Out-of-order regressive ack (2 -> 1) and future skip-ahead ack (> latestVisibleSeq) MUST fail closed.
      await expectOpcErrorCode(
        ackEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: cursorSub.result.subscriptionId,
          generation: cursorSub.result.generation,
          ackedSeq: seq1,
        }),
        'VALIDATION_ERROR',
      );
      const latestSeq = BigInt(page1.result.latestVisibleSeq);
      await expectOpcErrorCode(
        ackEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: cursorSub.result.subscriptionId,
          generation: cursorSub.result.generation,
          ackedSeq: latestSeq + 1n,
        }),
        'VALIDATION_ERROR',
      );

      // Cross-tenant unauthorized readEvents MUST fail with opaque NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        readEvents(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          subscriptionId: cursorSub.result.subscriptionId,
          generation: cursorSub.result.generation,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Resuming from durable cursor returns strictly monotonic remaining sequences with zero skips or duplicates.
      const page2 = await readEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: cursorSub.result.subscriptionId,
        generation: cursorSub.result.generation,
      });
      expect(page2.result.events.length).toBeGreaterThanOrEqual(2);
      const combinedSeqs = [
        ...page1.result.events.map((e) => BigInt(e.streamSequence)),
        ...page2.result.events.map((e) => BigInt(e.streamSequence)),
      ];
      for (let i = 0; i < combinedSeqs.length; i += 1) {
        expect(combinedSeqs[i]).toBe(BigInt(i + 1));
      }
      expect(combinedSeqs[combinedSeqs.length - 1]).toBe(BigInt(page2.result.latestVisibleSeq));

      // 3. Poison / failing webhook consumer (HTTP 500) MUST NOT ackEvents (remains redeliverable without silent drop) until recovered (HTTP 200).
      const webhookServer = await startToggleWebhookServer();
      cleanups.push(() => webhookServer.close());
      const webhookSecret = 'ft09-webhook-secret-key';

      const webhookSub = await configureEventSubscription(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        purpose: SYSTEM_WEBHOOK_OUTBOX_PURPOSE,
        scopeRef: '*',
      });

      const app = createOpcServer({
        pool,
        bus,
        notifier: new WebhookNotificationAdapter({
          url: webhookServer.url,
          secret: webhookSecret,
        }),
        backgroundWorkers: {
          enabled: true,
          autoStart: false,
        },
      });
      cleanups.push(() => app.close());
      const runtime = getOpcServerBackgroundRuntime(app);
      expect(runtime).toBeDefined();

      // Failing consumer tick: webhook returns HTTP 500 -> deliveredWebhooks = 0, acked_seq stays 0, events still redeliverable.
      const failTick = await runtime!.tick();
      expect(failTick.deliveredWebhooks).toBe(0);
      expect(webhookServer.deliveries.some((d) => d.statusCode === 500)).toBe(true);

      const subWhileFailing = await pool.query<{ readonly acked_seq: string }>(
        'SELECT acked_seq FROM opc.event_subscription WHERE company_id = $1 AND id = $2',
        [companyA.companyId, webhookSub.result.subscriptionId],
      );
      expect(BigInt(subWhileFailing.rows[0]!.acked_seq)).toBe(0n);

      const redeliverable = await readEvents(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        subscriptionId: webhookSub.result.subscriptionId,
        generation: webhookSub.result.generation,
      });
      expect(redeliverable.result.events.length).toBeGreaterThanOrEqual(combinedSeqs.length);

      // Recover consumer (HTTP 200) -> events delivered with valid HMAC signature and acked_seq advances!
      webhookServer.setShouldFail(false);
      const recoverTick = await runtime!.tick();
      expect(recoverTick.deliveredWebhooks).toBeGreaterThanOrEqual(combinedSeqs.length);

      const okDeliveries = webhookServer.deliveries.filter((d) => d.statusCode === 200);
      expect(okDeliveries.length).toBeGreaterThanOrEqual(combinedSeqs.length);
      expect(okDeliveries[0]!.headers['x-opc-signature']).toBe(
        signWebhookBody(okDeliveries[0]!.rawBody, webhookSecret),
      );

      const subAfterRecover = await pool.query<{ readonly acked_seq: string }>(
        'SELECT acked_seq FROM opc.event_subscription WHERE company_id = $1 AND id = $2',
        [companyA.companyId, webhookSub.result.subscriptionId],
      );
      expect(BigInt(subAfterRecover.rows[0]!.acked_seq)).toBeGreaterThanOrEqual(
        BigInt(page2.result.latestVisibleSeq),
      );
    });
  });
});
