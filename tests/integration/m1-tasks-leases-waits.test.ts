import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  appendOutboxEvent,
  bootstrapCompany,
  claimStep,
  createPgPool,
  createPrincipal,
  createTask,
  getLatestStepCheckpoint,
  getTask,
  grantPermission,
  listTasks,
  lockCompanyGuard,
  rearmCompany,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  wakeDueWaits,
  withIsolatedTestDb,
  withTransaction,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  microUsd,
  runId,
  stepId,
  taskId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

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
  expect(caught, `Expected OpcError(${expectedCode})`).toBeInstanceOf(OpcError);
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

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

describe('M1 Task 3: Task/Run/Step State Engine, Lease Fencing & Race-Safe Waits', () => {
  it('SM-01: serializes concurrent dual-connection claimStep with exactly 1 active lease and 1 RESOURCE_BUSY, and enforces step DAG dependencies', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Claim Race Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-sm01',
      });
      const bus = new CommandBus(pool);

      const workerA = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-a',
        kind: 'agent',
        name: 'Worker-A',
        permissions: ['step.claim', 'step.result.submit', 'task.transition'],
      });
      const workerB = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-b',
        kind: 'agent',
        name: 'Worker-B',
        permissions: ['step.claim', 'step.result.submit', 'task.transition'],
      });

      const created = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-dag-task-1',
        title: 'Two-Step DAG',
        goal: 'Process and summarize',
        acceptanceCriteria: ['Both steps succeed'],
        steps: [
          {
            stepKey: 'fetch',
            title: 'Fetch data',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'sample\nsample' },
          },
          {
            stepKey: 'summarize',
            title: 'Summarize data',
            executionTier: 'T1',
            dependsOnStepKeys: ['fetch'],
          },
        ],
      });

      expect(created.result.status).toBe('DRAFT');
      expect(created.result.steps).toHaveLength(2);
      const fetchStep = created.result.steps.find((s) => s.stepKey === 'fetch')!;
      const summarizeStep = created.result.steps.find((s) => s.stepKey === 'summarize')!;

      // Cannot claim step while task is still DRAFT.
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: fetchStep.stepId,
          idempotencyKey: 'claim-while-draft',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Transition DRAFT -> READY.
      const readyTask = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'task-ready-1',
      });
      expect(readyTask.result.status).toBe('READY');
      expect(readyTask.result.version).toBe(2);

      // Cannot claim dependent step before upstream 'fetch' has SUCCEEDED.
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: summarizeStep.stepId,
          idempotencyKey: 'claim-dep-early',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Dual-connection race on 'fetch' step!
      const poolA = clonePgPool(pool);
      const poolB = clonePgPool(pool);
      try {
        const busA = new CommandBus(poolA);
        const busB = new CommandBus(poolB);

        const outcomes = await Promise.allSettled([
          claimStep(busA, {
            companyId: seeded.companyId,
            actorPrincipalId: workerA.result.principalId,
            stepId: fetchStep.stepId,
            idempotencyKey: 'race-claim-a',
            leaseTtlMs: 30_000,
          }),
          claimStep(busB, {
            companyId: seeded.companyId,
            actorPrincipalId: workerB.result.principalId,
            stepId: fetchStep.stepId,
            idempotencyKey: 'race-claim-b',
            leaseTtlMs: 30_000,
          }),
        ]);

        const fulfilled = outcomes.filter(
          (o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof claimStep>>> =>
            o.status === 'fulfilled',
        );
        const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.reason).toBeInstanceOf(OpcError);
        expect((rejected[0]!.reason as OpcError).code).toBe('RESOURCE_BUSY');

        const win = fulfilled[0]!.value.result;
        expect(win.fencingEpoch).toBe(1);
        expect(win.stopEpoch).toBe(0);
        expect(win.recoveryEpoch).toBe(0);
        expect(BigInt(win.anchorSequence)).toBeGreaterThanOrEqual(1n);
        expect(new Date(win.expiresAt).getTime()).toBeGreaterThan(Date.now() - 5_000);
      } finally {
        await poolA.end();
        await poolB.end();
      }

      // Verify exactly 1 active lease, 1 running run, 1 wait_anchor, and task ACTIVE in DB.
      const leaseRows = await pool.query<{ active: boolean; epoch: string }>(
        'SELECT active, epoch FROM opc.lease WHERE company_id = $1 AND step_id = $2',
        [seeded.companyId, fetchStep.stepId],
      );
      expect(leaseRows.rows).toHaveLength(1);
      expect(leaseRows.rows[0]).toEqual({ active: true, epoch: '1' });

      const taskRow = await pool.query<{ status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, created.result.taskId],
      );
      expect(taskRow.rows[0]?.status).toBe('ACTIVE');

      const anchorRows = await pool.query<{ anchor_sequence: string }>(
        'SELECT anchor_sequence FROM opc.wait_anchor WHERE company_id = $1 AND step_id = $2',
        [seeded.companyId, fetchStep.stepId],
      );
      expect(anchorRows.rows).toHaveLength(1);
    });
  });

  it('SM-02 (Wake Before Wait): detects outbox events committed between claimStep and register_wait via anchor_sequence and wakes exactly once', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Wake Before Wait Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-sm02',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-sm02',
        kind: 'agent',
        name: 'Wait-Worker',
        permissions: ['step.claim', 'step.result.submit'],
      });

      const created = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-sm02',
        title: 'Event Wait Task',
        steps: [{ stepKey: 'waiter', title: 'Await external webhook' }],
      });
      const step = created.result.steps[0]!;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-sm02',
      });

      // Emit a stale event BEFORE claimStep — must NOT wake the upcoming wait.
      await withTransaction(pool, async (client) => {
        await lockCompanyGuard(client, seeded.companyId);
        await appendOutboxEvent(client, {
          companyId: seeded.companyId,
          eventType: 'external.webhook.received',
          correlationKey: 'corr-sm02',
          payload: { stale: true },
        });
      });

      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sm02-1',
        leaseTtlMs: 30_000,
      });

      // Emit a non-matching event + a matching event AFTER claimStep but BEFORE register_wait!
      const matchingEvent = await withTransaction(pool, async (client) => {
        await lockCompanyGuard(client, seeded.companyId);
        await appendOutboxEvent(client, {
          companyId: seeded.companyId,
          eventType: 'external.webhook.received',
          correlationKey: 'other-corr',
          payload: { match: false },
        });
        return await appendOutboxEvent(client, {
          companyId: seeded.companyId,
          eventType: 'external.webhook.received',
          correlationKey: 'corr-sm02',
          payload: { match: true, ok: 42 },
        });
      });
      expect(matchingEvent.streamSequence).toBeGreaterThan(BigInt(claim1.result.anchorSequence));

      // Now worker calls register_wait -> MUST detect matchingEvent immediately inside the same tx!
      const reg1 = await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        runId: claim1.result.runId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
        anchorId: claim1.result.anchorId,
        anchorSequence: claim1.result.anchorSequence,
        waitKind: 'EVENT',
        matchEventType: 'external.webhook.received',
        matchCorrelationKey: 'corr-sm02',
        checkpointPayload: { phase: 'waiting_webhook' },
        idempotencyKey: 'reg-wait-sm02-1',
      });

      expect(reg1.result.kind).toBe('register_wait');
      if (reg1.result.kind === 'register_wait') {
        expect(reg1.result.wokenImmediately).toBe(true);
        expect(reg1.result.waitState).toBe('CONSUMED');
        expect(reg1.result.matchedEventId).toBe(matchingEvent.eventId);
        expect(reg1.result.stepStatus).toBe('READY_TO_RESUME');
      }

      // Lease must be deactivated; checkpoint saved.
      const leaseAfterWait = await pool.query<{ active: boolean }>(
        'SELECT active FROM opc.lease WHERE id = $1',
        [claim1.result.leaseId],
      );
      expect(leaseAfterWait.rows[0]?.active).toBe(false);

      // Subsequent wakeDueWaits MUST be a strict no-op (woken exactly once).
      const wakeAfterImmediate = await wakeDueWaits(pool, seeded.companyId);
      expect(wakeAfterImmediate.wokenCount).toBe(0);
      expect(wakeAfterImmediate.expiredCount).toBe(0);

      // Verify step.woken was emitted exactly once so far.
      const wokenEvents1 = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'step.woken' AND aggregate_id = $2`,
        [seeded.companyId, step.stepId],
      );
      expect(wokenEvents1.rows[0]?.cnt).toBe('1');

      // Re-claim from READY_TO_RESUME -> MUST reuse the CHECKPOINTED runId; then register normal wait (no event yet) -> event arrives -> wakeDueWaits wakes once!
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sm02-2',
        leaseTtlMs: 30_000,
      });
      expect(claim2.result.fencingEpoch).toBe(2);
      expect(claim2.result.runId).toBe(claim1.result.runId);
      expect(claim2.result.attemptNo).toBe(1);

      const reg2 = await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        runId: claim2.result.runId,
        leaseId: claim2.result.leaseId,
        fencingEpoch: claim2.result.fencingEpoch,
        anchorId: claim2.result.anchorId,
        anchorSequence: claim2.result.anchorSequence,
        waitKind: 'EVENT',
        matchEventType: 'external.job.done',
        matchCorrelationKey: 'job-99',
        idempotencyKey: 'reg-wait-sm02-2',
      });
      if (reg2.result.kind === 'register_wait') {
        expect(reg2.result.wokenImmediately).toBe(false);
        expect(reg2.result.waitState).toBe('PENDING');
        expect(reg2.result.stepStatus).toBe('WAITING');
      }

      const wakeEmpty = await wakeDueWaits(pool, seeded.companyId);
      expect(wakeEmpty.wokenCount).toBe(0);

      const jobDoneEvent = await withTransaction(pool, async (client) => {
        await lockCompanyGuard(client, seeded.companyId);
        return await appendOutboxEvent(client, {
          companyId: seeded.companyId,
          eventType: 'external.job.done',
          correlationKey: 'job-99',
          payload: { ok: true },
        });
      });

      const wakeOnce = await wakeDueWaits(pool, seeded.companyId);
      expect(wakeOnce.wokenCount).toBe(1);
      expect(wakeOnce.woken[0]?.matchedEventId).toBe(jobDoneEvent.eventId);

      const wakeTwice = await wakeDueWaits(pool, seeded.companyId);
      expect(wakeTwice.wokenCount).toBe(0);

      // Re-claim again from READY_TO_RESUME -> still reuses the exact same runId, checkpoint seqNo continues monotonically, and completing leaves zero stranded CHECKPOINTED runs.
      const claim3 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sm02-3',
        leaseTtlMs: 30_000,
      });
      expect(claim3.result.runId).toBe(claim1.result.runId);
      expect(claim3.result.attemptNo).toBe(1);
      expect(claim3.result.fencingEpoch).toBe(3);

      const cpAfterResume = await submitStepOutcome(bus, {
        kind: 'checkpoint',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        runId: claim3.result.runId,
        leaseId: claim3.result.leaseId,
        fencingEpoch: claim3.result.fencingEpoch,
        payload: { phase: 'resumed_after_job_done' },
        idempotencyKey: 'cp-sm02-resumed',
      });
      expect(cpAfterResume.result.kind).toBe('checkpoint');
      if (cpAfterResume.result.kind === 'checkpoint') {
        expect(cpAfterResume.result.seqNo).toBe('2');
      }

      await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step.stepId,
        runId: claim3.result.runId,
        leaseId: claim3.result.leaseId,
        fencingEpoch: claim3.result.fencingEpoch,
        output: { completedAfterWaits: true },
        idempotencyKey: 'submit-sm02-final',
      });

      await verifyStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        stepId: step.stepId,
        verdict: 'PASS',
        evidenceRef: 'verify-sm02-pass',
        idempotencyKey: 'verify-sm02-final',
      });

      const completedSm02 = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'COMPLETED',
        expectedVersion: 4, // DRAFT(1) -> READY(2) -> ACTIVE(3) -> VERIFYING(4)
        idempotencyKey: 'complete-sm02-final',
      });
      expect(completedSm02.result.status).toBe('COMPLETED');

      const runsAfterSm02 = await pool.query<{
        id: string;
        status: string;
        ended_at: Date | null;
      }>(
        'SELECT id, status, ended_at FROM opc.run WHERE company_id = $1 AND step_id = $2',
        [seeded.companyId, step.stepId],
      );
      expect(runsAfterSm02.rows).toHaveLength(1);
      expect(runsAfterSm02.rows[0]?.id).toBe(claim1.result.runId);
      expect(runsAfterSm02.rows[0]?.status).toBe('SUCCEEDED');
      expect(runsAfterSm02.rows[0]?.ended_at).not.toBeNull();
    });
  });

  it('SM-03: enforces fencing epochs across lease expiry + re-claim and StopCompany/RearmCompany epoch bumps', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Fencing Epoch Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-sm03',
      });
      const bus = new CommandBus(pool);

      const workerA = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-sm03-a',
        kind: 'agent',
        name: 'Fenced-Worker-A',
        permissions: ['step.claim', 'step.result.submit'],
      });
      const workerB = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-sm03-b',
        kind: 'agent',
        name: 'Fenced-Worker-B',
        permissions: ['step.claim', 'step.result.submit'],
      });

      const created = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-sm03',
        title: 'Fenced Task',
        steps: [{ stepKey: 'work', title: 'Fenced step' }],
      });
      const step = created.result.steps[0]!;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-sm03',
      });

      // Worker A claims with very short TTL (60ms).
      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sm03-1',
        leaseTtlMs: 60,
      });
      expect(claim1.result.fencingEpoch).toBe(1);

      // Wait until DB clock passes lease expiry.
      await sleepMs(130);

      // Expired lease fails heartbeat with FENCING_EPOCH_STALE even before reclaim.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: step.stepId,
          runId: claim1.result.runId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
          idempotencyKey: 'hb-expired',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Worker B reclaims the expired step -> epoch increments to 2, old run marked LOST.
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerB.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sm03-2',
        leaseTtlMs: 30_000,
      });
      expect(claim2.result.fencingEpoch).toBe(2);
      expect(claim2.result.runId).not.toBe(claim1.result.runId);

      const oldRun = await pool.query<{ status: string }>(
        'SELECT status FROM opc.run WHERE id = $1',
        [claim1.result.runId],
      );
      expect(oldRun.rows[0]?.status).toBe('LOST');

      // Old worker A attempting heartbeat or submit_result with stale epoch=1 fails with FENCING_EPOCH_STALE.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: step.stepId,
          runId: claim1.result.runId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: 1,
          idempotencyKey: 'stale-hb-a',
        }),
        'FENCING_EPOCH_STALE',
      );
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: step.stepId,
          runId: claim1.result.runId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: 1,
          output: { hijacked: true },
          idempotencyKey: 'stale-submit-a',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Even if Worker B submits with wrong fencingEpoch (1 instead of 2) -> FENCING_EPOCH_STALE.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerB.result.principalId,
          stepId: step.stepId,
          runId: claim2.result.runId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: 1,
          idempotencyKey: 'wrong-epoch-b',
        }),
        'FENCING_EPOCH_STALE',
      );

      // StopCompany + RearmCompany invalidates Worker B's pre-stop lease (stop_epoch/recovery_epoch mismatch).
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-sm03',
        reason: 'fence pre-stop worker',
      });
      await rearmCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rearm-sm03',
        expectedStopEpoch: 1,
        approvalRef: 'founder-rearm-sm03',
      });

      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerB.result.principalId,
          stepId: step.stepId,
          runId: claim2.result.runId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: claim2.result.fencingEpoch,
          idempotencyKey: 'pre-stop-hb-b',
        }),
        'FENCING_EPOCH_STALE',
      );
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: seeded.companyId,
          actorPrincipalId: workerB.result.principalId,
          stepId: step.stepId,
          runId: claim2.result.runId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: claim2.result.fencingEpoch,
          output: { preStop: true },
          idempotencyKey: 'pre-stop-submit-b',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Fresh claim after rearm succeeds with epoch=3, stopEpoch=2, recoveryEpoch=1!
      const claim3 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sm03-3',
        leaseTtlMs: 30_000,
      });
      expect(claim3.result.fencingEpoch).toBe(3);
      expect(claim3.result.stopEpoch).toBe(2);
      expect(claim3.result.recoveryEpoch).toBe(1);
    });
  });

  it('SM-07: blocks self-verification with SEPARATION_OF_DUTIES_VIOLATION and enforces PASS gate before Task COMPLETED', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Verification SoD Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-sm07',
      });
      const bus = new CommandBus(pool);

      // Grant producer both claim/submit AND step.verify to prove SoD catches self-verification even with grant!
      const producer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'producer-agent',
        kind: 'agent',
        name: 'Producer-Agent',
        permissions: ['step.claim', 'step.result.submit', 'step.verify'],
      });
      const verifier = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'verifier-human',
        kind: 'human',
        name: 'Independent-Verifier',
        permissions: ['step.verify', 'task.transition'],
      });

      const created = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-sm07',
        title: 'Two-Step Verification Gate',
        steps: [
          { stepKey: 's1', title: 'Step 1' },
          { stepKey: 's2', title: 'Step 2', dependsOnStepKeys: ['s1'] },
        ],
      });
      const s1 = created.result.steps[0]!;
      const s2 = created.result.steps[1]!;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-sm07',
      });

      const c1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        stepId: s1.stepId,
        idempotencyKey: 'claim-s1',
      });

      const sub1 = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        stepId: s1.stepId,
        runId: c1.result.runId,
        leaseId: c1.result.leaseId,
        fencingEpoch: c1.result.fencingEpoch,
        output: { summary: 'draft 1' },
        idempotencyKey: 'submit-s1',
      });
      expect(sub1.result.kind).toBe('submit_result');
      if (sub1.result.kind === 'submit_result') {
        expect(sub1.result.stepStatus).toBe('VERIFYING');
        // s2 is still READY, so task remains ACTIVE (not VERIFYING).
        expect(sub1.result.taskStatus).toBe('ACTIVE');
      }

      // Producer trying to verify its own step fails with SEPARATION_OF_DUTIES_VIOLATION.
      await expectOpcErrorCode(
        verifyStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: producer.result.principalId,
          stepId: s1.stepId,
          verdict: 'PASS',
          evidenceRef: 'self-signed-ref',
          idempotencyKey: 'self-verify-s1',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      // Verifier requests RETRY on s1 -> step becomes RETRY_READY, worker re-claims and submits, then PASS!
      const retry1 = await verifyStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifier.result.principalId,
        stepId: s1.stepId,
        verdict: 'RETRY',
        evidenceRef: 'review-needs-fix-1',
        notes: 'Please include checksum',
        idempotencyKey: 'verify-s1-retry',
      });
      expect(retry1.result.stepStatus).toBe('RETRY_READY');

      const c1Retry = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        stepId: s1.stepId,
        idempotencyKey: 'claim-s1-retry',
      });
      await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        stepId: s1.stepId,
        runId: c1Retry.result.runId,
        leaseId: c1Retry.result.leaseId,
        fencingEpoch: c1Retry.result.fencingEpoch,
        output: { summary: 'final 1', checksum: 'abc' },
        idempotencyKey: 'submit-s1-retry',
      });

      const pass1 = await verifyStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifier.result.principalId,
        stepId: s1.stepId,
        verdict: 'PASS',
        evidenceRef: 'review-pass-s1',
        idempotencyKey: 'verify-s1-pass',
      });
      expect(pass1.result.stepStatus).toBe('SUCCEEDED');
      expect(pass1.result.runStatus).toBe('SUCCEEDED');

      // Cannot complete task while s2 is unverified (still READY).
      await expectOpcErrorCode(
        transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifier.result.principalId,
          taskId: created.result.taskId,
          targetStatus: 'COMPLETED',
          expectedVersion: 3, // DRAFT(1) -> READY(2) -> ACTIVE(3)
          idempotencyKey: 'complete-too-early',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Now claim and submit s2 -> all steps are SUCCEEDED/VERIFYING, so Task auto-enters VERIFYING!
      const c2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        stepId: s2.stepId,
        idempotencyKey: 'claim-s2',
      });
      const sub2 = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: seeded.companyId,
        actorPrincipalId: producer.result.principalId,
        stepId: s2.stepId,
        runId: c2.result.runId,
        leaseId: c2.result.leaseId,
        fencingEpoch: c2.result.fencingEpoch,
        output: { done: true },
        idempotencyKey: 'submit-s2',
      });
      if (sub2.result.kind === 'submit_result') {
        expect(sub2.result.taskStatus).toBe('VERIFYING');
      }

      // Even with task in VERIFYING, COMPLETED MUST fail while s2 is still VERIFYING (not SUCCEEDED + PASS)!
      await expectOpcErrorCode(
        transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifier.result.principalId,
          taskId: created.result.taskId,
          targetStatus: 'COMPLETED',
          expectedVersion: 4,
          idempotencyKey: 'complete-before-s2-pass',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Independently verify s2 -> PASS.
      await verifyStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifier.result.principalId,
        stepId: s2.stepId,
        verdict: 'PASS',
        evidenceRef: 'review-pass-s2',
        idempotencyKey: 'verify-s2-pass',
      });

      // Stale expectedVersion on transitionTask fails with CONFLICT_CAS.
      await expectOpcErrorCode(
        transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifier.result.principalId,
          taskId: created.result.taskId,
          targetStatus: 'COMPLETED',
          expectedVersion: 3,
          idempotencyKey: 'complete-stale-version',
        }),
        'CONFLICT_CAS',
      );

      // Now transitionTask VERIFYING -> COMPLETED succeeds!
      const completed = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: verifier.result.principalId,
        taskId: created.result.taskId,
        targetStatus: 'COMPLETED',
        expectedVersion: 4,
        idempotencyKey: 'complete-task-final',
      });
      expect(completed.result.status).toBe('COMPLETED');
      expect(completed.result.version).toBe(5);
      expect(completed.result.completedAt).toBeTruthy();

      // Terminal COMPLETED cannot transition again.
      await expectOpcErrorCode(
        transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: verifier.result.principalId,
          taskId: created.result.taskId,
          targetStatus: 'ACTIVE',
          expectedVersion: 5,
          idempotencyKey: 'reopen-completed',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('rejects cyclic/unknown step DAGs, saves monotonic checkpoints, wakes TIMER waits once via wakeDueWaits, and enforces cross-tenant isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Timer & DAG Corp A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-timer-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Timer & DAG Corp B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-timer-b',
      });
      const bus = new CommandBus(pool);

      const workerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'worker-timer-a',
        kind: 'agent',
        name: 'Timer-Worker-A',
        permissions: ['step.claim', 'step.result.submit'],
      });
      await grantPermission(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        targetPrincipalId: workerA.result.principalId,
        permission: 'step.verify',
        idempotencyKey: 'grant-verify-a',
      });

      // Cyclic DAGs & unknown dependency rejected with VALIDATION_ERROR.
      await expectOpcErrorCode(
        createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'cyclic-2',
          title: 'Cycle A<->B',
          steps: [
            { stepKey: 'a', dependsOnStepKeys: ['b'] },
            { stepKey: 'b', dependsOnStepKeys: ['a'] },
          ],
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'self-loop',
          title: 'Self loop',
          steps: [{ stepKey: 'a', dependsOnStepKeys: ['a'] }],
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'unknown-dep',
          title: 'Unknown dep',
          steps: [{ stepKey: 'a', dependsOnStepKeys: ['missing'] }],
        }),
        'VALIDATION_ERROR',
      );

      // Valid task with TIMER wait and monotonic checkpoints.
      const created = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'timer-task',
        title: 'Timer Wait Task',
        steps: [{ stepKey: 'sleep-step', title: 'Wait briefly' }],
      });
      const st = created.result.steps[0]!;

      await transitionTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'timer-task-ready',
      });

      const claimed = await claimStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        idempotencyKey: 'timer-claim',
        leaseTtlMs: 30_000,
      });

      const cp1 = await submitStepOutcome(bus, {
        kind: 'checkpoint',
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        payload: { cursor: 10 },
        idempotencyKey: 'cp-1',
      });
      const cp2 = await submitStepOutcome(bus, {
        kind: 'checkpoint',
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        payload: { cursor: 20 },
        idempotencyKey: 'cp-2',
      });
      if (cp1.result.kind === 'checkpoint' && cp2.result.kind === 'checkpoint') {
        expect(cp1.result.seqNo).toBe('1');
        expect(cp2.result.seqNo).toBe('2');
      }

      // Register TIMER wait with 50ms deadline.
      const timerWait = await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        anchorId: claimed.result.anchorId,
        anchorSequence: claimed.result.anchorSequence,
        waitKind: 'TIMER',
        deadlineMs: 50,
        idempotencyKey: 'reg-timer-1',
      });
      if (timerWait.result.kind === 'register_wait') {
        expect(timerWait.result.wokenImmediately).toBe(false);
        expect(timerWait.result.waitState).toBe('PENDING');
        expect(timerWait.result.stepStatus).toBe('WAITING');
      }

      // Before deadline: wakeDueWaits wakes 0.
      const wakeTooEarly = await wakeDueWaits(pool, companyA.companyId);
      expect(wakeTooEarly.wokenCount).toBe(0);

      // After deadline: wakeDueWaits wakes 1 -> READY_TO_RESUME; second call wakes 0.
      await sleepMs(80);
      const wakeTimer = await wakeDueWaits(pool, companyA.companyId);
      expect(wakeTimer.wokenCount).toBe(1);
      expect(wakeTimer.woken[0]?.waitKind).toBe('TIMER');
      expect(wakeTimer.woken[0]?.stepId).toBe(st.stepId);

      const stepAfterTimer = await pool.query<{ status: string }>(
        'SELECT status FROM opc.step WHERE id = $1',
        [st.stepId],
      );
      expect(stepAfterTimer.rows[0]?.status).toBe('READY_TO_RESUME');

      const wakeIdempotent = await wakeDueWaits(pool, companyA.companyId);
      expect(wakeIdempotent.wokenCount).toBe(0);

      // Latest checkpoint query requires view.query grant and returns checkpoint #2.
      await expectOpcErrorCode(
        getLatestStepCheckpoint(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: st.stepId,
        }),
        'FORBIDDEN',
      );
      const latestCpView = await getLatestStepCheckpoint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        stepId: st.stepId,
      });
      expect(latestCpView.result?.seqNo).toBe('2');
      expect(latestCpView.result?.payload).toEqual({ cursor: 20 });

      const reclaimedAfterTimer = await claimStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        idempotencyKey: 'timer-reclaim',
      });
      expect(reclaimedAfterTimer.result.runId).toBe(claimed.result.runId);
      expect(reclaimedAfterTimer.result.attemptNo).toBe(1);
      expect(reclaimedAfterTimer.result.latestCheckpoint?.seqNo).toBe('2');

      const cp3 = await submitStepOutcome(bus, {
        kind: 'checkpoint',
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        runId: reclaimedAfterTimer.result.runId,
        leaseId: reclaimedAfterTimer.result.leaseId,
        fencingEpoch: reclaimedAfterTimer.result.fencingEpoch,
        payload: { cursor: 30 },
        idempotencyKey: 'cp-3',
      });
      if (cp3.result.kind === 'checkpoint') {
        expect(cp3.result.seqNo).toBe('3');
      }

      // Register EVENT wait with 50ms deadline, let deadline expire, emit late event -> EXPIRED, not woken!
      const expWait = await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: st.stepId,
        runId: reclaimedAfterTimer.result.runId,
        leaseId: reclaimedAfterTimer.result.leaseId,
        fencingEpoch: reclaimedAfterTimer.result.fencingEpoch,
        anchorId: reclaimedAfterTimer.result.anchorId,
        anchorSequence: reclaimedAfterTimer.result.anchorSequence,
        waitKind: 'EVENT',
        matchEventType: 'external.late.event',
        matchCorrelationKey: 'late-1',
        deadlineMs: 50,
        idempotencyKey: 'reg-event-expire',
      });
      if (expWait.result.kind === 'register_wait') {
        expect(expWait.result.wokenImmediately).toBe(false);
        expect(expWait.result.waitState).toBe('PENDING');
      }

      await sleepMs(80);
      // Emit event AFTER deadline has already passed -> must NOT satisfy the expired wait.
      await withTransaction(pool, async (client) => {
        await lockCompanyGuard(client, companyA.companyId);
        await appendOutboxEvent(client, {
          companyId: companyA.companyId,
          eventType: 'external.late.event',
          correlationKey: 'late-1',
          payload: { tooLate: true },
        });
      });

      const wakeExpired = await wakeDueWaits(pool, companyA.companyId);
      expect(wakeExpired.wokenCount).toBe(0);
      expect(wakeExpired.expiredCount).toBe(1);
      expect(wakeExpired.expired[0]?.waitKind).toBe('EVENT');

      // Expired EVENT wait MUST transition step -> FAILED and run -> FAILED (with ended_at set).
      const expiredWaitRow = await pool.query<{ state: string; resolved_at: Date | null }>(
        `SELECT state, resolved_at FROM opc.wait_registration
         WHERE company_id = $1 AND step_id = $2 AND wait_kind = 'EVENT'`,
        [companyA.companyId, st.stepId],
      );
      expect(expiredWaitRow.rows[0]?.state).toBe('EXPIRED');
      expect(expiredWaitRow.rows[0]?.resolved_at).not.toBeNull();

      const failedStepRow = await pool.query<{ status: string }>(
        'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
        [companyA.companyId, st.stepId],
      );
      expect(failedStepRow.rows[0]?.status).toBe('FAILED');

      const failedRunRow = await pool.query<{ status: string; ended_at: Date | null }>(
        'SELECT status, ended_at FROM opc.run WHERE company_id = $1 AND id = $2',
        [companyA.companyId, reclaimedAfterTimer.result.runId],
      );
      expect(failedRunRow.rows[0]?.status).toBe('FAILED');
      expect(failedRunRow.rows[0]?.ended_at).not.toBeNull();

      const wakeExpiredAgain = await wakeDueWaits(pool, companyA.companyId);
      expect(wakeExpiredAgain.wokenCount).toBe(0);
      expect(wakeExpiredAgain.expiredCount).toBe(0);

      // Artifact verification binding & cross-task rejection on another task.
      const artTask = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'art-task',
        title: 'Artifact Task',
        steps: [
          {
            stepKey: 'produce',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'sample\nsample' },
          },
        ],
      });
      await transitionTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: artTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'art-task-ready',
      });
      const artStep = artTask.result.steps[0]!;
      const artClaim = await claimStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: artStep.stepId,
        idempotencyKey: 'art-claim',
      });

      const validArtifactId = randomUUID();
      const otherTaskArtifactId = randomUUID();
      const contentHash = createHash('sha256').update('alpha\nbeta\n', 'utf8').digest('hex');
      await pool.query(
        `INSERT INTO opc.artifact_version (
           company_id, id, task_id, step_id, producer_principal_id,
           logical_id, version, content_hash, storage_ref, byte_length
         ) VALUES
           ($1, $2, $4, $5, $6, 'out.txt', 1, $7, 'blobs/out.txt', 11),
           ($1, $3, $8, $9, $6, 'other.txt', 1, $7, 'blobs/other.txt', 11)`,
        [
          companyA.companyId,
          validArtifactId,
          otherTaskArtifactId,
          artTask.result.taskId,
          artStep.stepId,
          workerA.result.principalId,
          contentHash,
          created.result.taskId,
          st.stepId,
        ],
      );

      // Artifact belonging to a different task is rejected with VALIDATION_ERROR.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'submit_result',
          companyId: companyA.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: artStep.stepId,
          runId: artClaim.result.runId,
          leaseId: artClaim.result.leaseId,
          fencingEpoch: artClaim.result.fencingEpoch,
          artifactId: otherTaskArtifactId,
          idempotencyKey: 'art-wrong-task',
        }),
        'VALIDATION_ERROR',
      );

      await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: artStep.stepId,
        runId: artClaim.result.runId,
        leaseId: artClaim.result.leaseId,
        fencingEpoch: artClaim.result.fencingEpoch,
        artifactId: validArtifactId,
        output: { artifact: 'out.txt' },
        idempotencyKey: 'art-submit-ok',
      });

      const verifyArt = await verifyStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        stepId: artStep.stepId,
        verdict: 'PASS',
        evidenceRef: 'verify-art-001',
        idempotencyKey: 'art-verify-pass',
      });
      expect(verifyArt.replayed).toBe(false);
      expect(verifyArt.result.stepStatus).toBe('SUCCEEDED');

      // Replaying VerifyStep returns cached result cleanly without error.
      const verifyArtReplay = await verifyStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        stepId: artStep.stepId,
        verdict: 'PASS',
        evidenceRef: 'verify-art-001',
        idempotencyKey: 'art-verify-pass',
      });
      expect(verifyArtReplay.replayed).toBe(true);
      expect(verifyArtReplay.result.stepResultId).toBe(verifyArt.result.stepResultId);

      // artifact_version.verification_ref is bound immutably.
      const artRow = await pool.query<{ verification_ref: string | null }>(
        'SELECT verification_ref FROM opc.artifact_version WHERE id = $1',
        [validArtifactId],
      );
      expect(artRow.rows[0]?.verification_ref).toBe('verify-art-001');

      // Authorized read views: getTask & listTasks.
      const taskDetail = await getTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: artTask.result.taskId,
      });
      expect(taskDetail.result.steps).toHaveLength(1);
      expect(taskDetail.result.steps[0]?.status).toBe('SUCCEEDED');

      const allTasks = await listTasks(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(allTasks.result).toHaveLength(2);

      // Cross-tenant access checks return opaque NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        transitionTask(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          taskId: created.result.taskId,
          targetStatus: 'CANCELLING',
          expectedVersion: 2,
          idempotencyKey: 'cross-tenant-transition',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.t0WorkerPrincipalId,
          stepId: st.stepId,
          idempotencyKey: 'cross-tenant-claim',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: taskId(randomUUID()),
          targetStatus: 'CANCELLING',
          expectedVersion: 1,
          idempotencyKey: 'missing-task-transition',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: stepId(randomUUID()),
          idempotencyKey: 'missing-step-claim',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('enforces authorization and company stop guard before lease tuple validation in submitStepOutcome', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Lease Auth Order Corp',
        capMicroUsd: microUsd(2_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-auth-order',
      });
      const bus = new CommandBus(pool);

      const workerA = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'auth-order-worker-a',
        kind: 'agent',
        name: 'Worker-A',
        permissions: ['step.claim', 'step.result.submit'],
      });
      const workerB = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'auth-order-worker-b',
        kind: 'agent',
        name: 'Worker-B',
        permissions: ['step.claim', 'step.result.submit'],
      });
      const unauthorizedWorker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'auth-order-unauth-worker',
        kind: 'agent',
        name: 'Unauthorized-Worker',
        permissions: ['step.claim'],
      });

      const created = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'auth-order-task',
        title: 'Auth Order Task',
        steps: [
          {
            stepKey: 's1',
            title: 'Step 1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'sample\nsample' },
          },
        ],
      });
      const targetStep = created.result.steps[0]!;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: created.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'auth-order-ready',
      });

      const claimA = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: targetStep.stepId,
        idempotencyKey: 'auth-order-claim-a',
      });

      const wrongStepId = stepId(randomUUID());
      const wrongRunId = runId(randomUUID());

      // Unauthorized agent lacking step.result.submit with mismatched (stepId, runId) MUST get FORBIDDEN, not VALIDATION_ERROR.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: unauthorizedWorker.result.principalId,
          stepId: wrongStepId,
          runId: wrongRunId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          idempotencyKey: 'auth-order-unauth-worker-mismatch',
        }),
        'FORBIDDEN',
      );

      // Ineligible principal (founder without agent kind) with mismatched tuple MUST get FORBIDDEN.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          stepId: wrongStepId,
          runId: wrongRunId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          idempotencyKey: 'auth-order-founder-mismatch',
        }),
        'FORBIDDEN',
      );

      // Non-leaseholder workerB (has permission, does not own leaseA) with mismatched tuple MUST get FENCING_EPOCH_STALE, not VALIDATION_ERROR.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerB.result.principalId,
          stepId: wrongStepId,
          runId: wrongRunId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          idempotencyKey: 'auth-order-worker-b-mismatch',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Authorized lease holder with mismatched (stepId, runId) still receives VALIDATION_ERROR.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: wrongStepId,
          runId: wrongRunId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          idempotencyKey: 'auth-order-holder-mismatch',
        }),
        'VALIDATION_ERROR',
      );

      // Authorized lease holder with mismatched taskId receives VALIDATION_ERROR.
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          taskId: taskId(randomUUID()),
          stepId: targetStep.stepId,
          runId: claimA.result.runId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          idempotencyKey: 'auth-order-holder-task-mismatch',
        }),
        'VALIDATION_ERROR',
      );

      // Stopped company with mismatched (stepId, runId) MUST get COMPANY_STOPPED, not VALIDATION_ERROR.
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'auth-order-stop',
        reason: 'stop-before-tuple-check',
      });
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          kind: 'heartbeat',
          companyId: seeded.companyId,
          actorPrincipalId: workerA.result.principalId,
          stepId: wrongStepId,
          runId: wrongRunId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          idempotencyKey: 'auth-order-stopped-mismatch',
        }),
        'COMPANY_STOPPED',
      );
    });
  });
});
