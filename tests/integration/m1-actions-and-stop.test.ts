import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LocalArtifactStore,
  type StoredArtifactReceipt,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPgPool,
  createPrincipal,
  createTask,
  getActionIntent,
  getEnvelope,
  listPendingApprovals,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  rearmCompany,
  reconcileFact,
  recordAttemptOutcome,
  registerArtifact,
  reserveBudget,
  settleUsage,
  stopCompany,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  canonicalizeJson,
  microUsd,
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

describe('M1 Task 5: External Action Linearization & Local Content-Addressed Artifact Store', () => {
  it('enforces prepareAction RFC 8785 params_hash idempotency, IDEMPOTENCY_CONFLICT, and listPendingApprovals isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Action Idempotency A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-act-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Action Idempotency B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-act-b',
      });

      const bus = new CommandBus(pool);

      const workerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'worker-a',
        kind: 'agent',
        name: 'Action-Worker-A',
        permissions: ['step.claim', 'action.prepare', 'action.commit'],
      });

      const taskRes = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'task-a',
        title: 'External Webhook Task',
        steps: [{ stepKey: 'send', title: 'Send webhook', executionTier: 'T1' }],
      });
      const step = taskRes.result.steps[0]!;
      await transitionTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-a',
      });
      const claim = await claimStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-a',
      });

      const paramsOrder1 = {
        targetRef: 'https://hooks.example.test/deploy',
        payload: { b: 2, a: 1 },
        method: 'POST',
      };
      const paramsOrder2 = {
        method: 'POST',
        payload: { a: 1, b: 2 },
        targetRef: 'https://hooks.example.test/deploy',
      };
      const expectedHash = createHash('sha256')
        .update(canonicalizeJson(paramsOrder1), 'utf8')
        .digest('hex');

      const prep1 = await prepareAction(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: 'prep-1',
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        runId: claim.result.runId,
        capabilityRef: 'webhook.post',
        businessKey: 'deploy-001',
        params: paramsOrder1,
        estimatedCostMicroUsd: microUsd(50_000n),
      });

      expect(prep1.result.status).toBe('PREPARED');
      expect(prep1.result.paramsHash).toBe(expectedHash);
      expect(prep1.result.approvalId).toBeTruthy();
      expect(prep1.result.requiresApproval).toBe(true);

      // Re-preparing with different idempotencyKey AND re-ordered JSON keys produces identical RFC 8785 hash -> idempotent return!
      const prep2 = await prepareAction(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: 'prep-2-different-key',
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        runId: claim.result.runId,
        capabilityRef: 'webhook.post',
        businessKey: 'deploy-001',
        params: paramsOrder2,
        estimatedCostMicroUsd: microUsd(50_000n),
      });

      expect(prep2.result.actionIntentId).toBe(prep1.result.actionIntentId);
      expect(prep2.result.approvalId).toBe(prep1.result.approvalId);
      expect(prep2.result.paramsHash).toBe(expectedHash);

      // Same (companyId, capabilityRef, businessKey) with mutated params -> IDEMPOTENCY_CONFLICT.
      await expectOpcErrorCode(
        prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerA.result.principalId,
          idempotencyKey: 'prep-3-mutated',
          taskId: taskRes.result.taskId,
          stepId: step.stepId,
          runId: claim.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: 'deploy-001',
          params: { ...paramsOrder1, payload: { a: 1, b: 999 } },
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Verify exactly 1 action_intent and 1 PENDING approval in DB.
      const pendingA = await listPendingApprovals(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(pendingA.result).toHaveLength(1);
      expect(pendingA.result[0]).toMatchObject({
        approvalId: prep1.result.approvalId,
        actionIntentId: prep1.result.actionIntentId,
        capabilityRef: 'webhook.post',
        targetRef: 'https://hooks.example.test/deploy',
        paramsHash: expectedHash,
        requesterPrincipalId: workerA.result.principalId,
        status: 'PENDING',
      });
      expect(Date.parse(pendingA.result[0]!.expiresAt)).toBeGreaterThan(Date.now());

      // Company B cannot see Company A's pending approvals.
      const pendingB = await listPendingApprovals(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(pendingB.result).toHaveLength(0);

      // requiresApproval: false prepares without inserting a PENDING approval, commits, hands off, and confirms effect cleanly.
      const autoPrep = await prepareAction(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: 'prep-auto',
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        runId: claim.result.runId,
        capabilityRef: 'internal.log',
        businessKey: 'log-001',
        params: { message: 'hello' },
        requiresApproval: false,
      });
      expect(autoPrep.result.approvalId).toBeNull();
      expect(autoPrep.result.requiresApproval).toBe(false);

      const autoCommit = await commitAction(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: 'commit-auto',
        actionIntentId: autoPrep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: 'handoff-auto',
        dispatchAttemptId: autoCommit.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      const autoConfirmed = await recordAttemptOutcome(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: 'confirm-auto',
        dispatchAttemptId: autoCommit.result.dispatchAttemptId,
        outcome: 'EFFECT_CONFIRMED',
        providerAccount: 'internal-logger:prod',
        receiptKey: 'log-rcpt-001',
        evidence: { ok: true },
      });
      expect(autoConfirmed.result.attemptStatus).toBe('EFFECT_CONFIRMED');
      expect(autoConfirmed.result.intentStatus).toBe('SUCCEEDED');
      expect(autoConfirmed.result.externalEffectId).toBeTruthy();

      const intentDetail = await getActionIntent(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        actionIntentId: autoPrep.result.actionIntentId,
      });
      expect(intentDetail.result.status).toBe('SUCCEEDED');
      expect(intentDetail.result.attempts).toHaveLength(1);
      expect(intentDetail.result.attempts[0]?.status).toBe('EFFECT_CONFIRMED');
    });
  });

  it('denies self-approval (SEPARATION_OF_DUTIES_VIOLATION), rejects tampered params_hash, allows independent approver, and enforces NOT_SENT rules', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Approval SoD Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-sod',
      });
      const bus = new CommandBus(pool);

      // Service requester that ALSO has action.approve grant — SoD must still deny self-approval!
      const requesterSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'svc-requester',
        kind: 'service',
        name: 'Requester-Service',
        permissions: ['step.claim', 'action.prepare', 'action.approve', 'action.commit'],
      });
      const approverHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'human-approver',
        kind: 'human',
        name: 'Approver-Human',
        permissions: ['action.approve', 'view.query'],
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-sod',
        title: 'SoD Action Task',
        steps: [{ stepKey: 'pay', title: 'Execute payout', executionTier: 'T2' }],
      });
      const step = taskRes.result.steps[0]!;
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-sod',
      });
      const claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: requesterSvc.result.principalId,
        stepId: step.stepId,
        idempotencyKey: 'claim-sod',
      });

      const prep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: requesterSvc.result.principalId,
        idempotencyKey: 'prep-sod',
        taskId: taskRes.result.taskId,
        stepId: step.stepId,
        runId: claim.result.runId,
        capabilityRef: 'payments.payout',
        businessKey: 'payout-42',
        params: { targetRef: 'acct_42', amountCents: 2500 },
      });

      // Cannot commit BEFORE approval!
      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: requesterSvc.result.principalId,
          idempotencyKey: 'commit-unapproved',
          actionIntentId: prep.result.actionIntentId,
          leaseId: claim.result.leaseId,
          fencingEpoch: claim.result.fencingEpoch,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Self-approval MUST fail with SEPARATION_OF_DUTIES_VIOLATION even though requesterSvc has action.approve!
      await expectOpcErrorCode(
        approveAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: requesterSvc.result.principalId,
          idempotencyKey: 'self-approve',
          actionIntentId: prep.result.actionIntentId,
          expectedParamsHash: prep.result.paramsHash,
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      // Tampered expectedParamsHash MUST fail with VALIDATION_ERROR.
      await expectOpcErrorCode(
        approveAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: approverHuman.result.principalId,
          idempotencyKey: 'tampered-hash-approve',
          actionIntentId: prep.result.actionIntentId,
          expectedParamsHash: '0'.repeat(64),
        }),
        'VALIDATION_ERROR',
      );

      // Independent approver succeeds with exact paramsHash and remaining = 2.
      const approved = await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approverHuman.result.principalId,
        idempotencyKey: 'valid-approve',
        approvalId: prep.result.approvalId!,
        expectedParamsHash: prep.result.paramsHash,
        remaining: 2,
      });
      expect(approved.result.status).toBe('ACTIVE');
      expect(approved.result.intentStatus).toBe('AUTHORIZED');
      expect(approved.result.issuerId).toBe(approverHuman.result.principalId);
      expect(approved.result.remaining).toBe(2);

      // Pending list is now empty.
      const pendingAfter = await listPendingApprovals(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approverHuman.result.principalId,
      });
      expect(pendingAfter.result).toHaveLength(0);

      // Commit attempt #1 -> AUTHORIZED, remaining decrements 2 -> 1.
      const commit1 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: requesterSvc.result.principalId,
        idempotencyKey: 'commit-1',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      expect(commit1.result.attemptStatus).toBe('AUTHORIZED');
      expect(commit1.result.intentStatus).toBe('DISPATCH_INTENT');
      expect(commit1.result.attemptNo).toBe(1);
      expect(commit1.result.approvalRemaining).toBe(1);

      // Pre-handoff abort -> NOT_SENT transitions intent to RETRY_READY.
      const notSent = await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: requesterSvc.result.principalId,
        idempotencyKey: 'outcome-not-sent',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        outcome: 'NOT_SENT',
        errorDetail: 'validation aborted before socket connect',
      });
      expect(notSent.result.attemptStatus).toBe('NOT_SENT');
      expect(notSent.result.intentStatus).toBe('RETRY_READY');

      // Second commit from RETRY_READY succeeds (remaining 1 -> 0 -> EXHAUSTED).
      const commit2 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: requesterSvc.result.principalId,
        idempotencyKey: 'commit-2',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      expect(commit2.result.attemptNo).toBe(2);
      expect(commit2.result.approvalRemaining).toBe(0);
      expect(commit2.result.approvalStatus).toBe('EXHAUSTED');

      const handoff2 = await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: requesterSvc.result.principalId,
        idempotencyKey: 'handoff-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      expect(handoff2.result.attemptStatus).toBe('HANDOFF_MARKED');
      expect(handoff2.result.intentStatus).toBe('DISPATCHED');

      // NOT_SENT is ONLY allowed from pre-handoff AUTHORIZED — post-handoff NOT_SENT is rejected!
      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: requesterSvc.result.principalId,
          idempotencyKey: 'invalid-post-handoff-not-sent',
          dispatchAttemptId: commit2.result.dispatchAttemptId,
          outcome: 'NOT_SENT',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('Review Focus #3 (UNKNOWN + Reconciliation): moves reservation held -> risk, blocks blind retry/re-handoff, enforces reconciler SoD, and resolves cleanly', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Unknown Reconcile Corp',
        capMicroUsd: microUsd(2_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-rf3',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-rf3',
        kind: 'agent',
        name: 'Worker-RF3',
        permissions: ['step.claim', 'action.prepare', 'action.commit'],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reconciler-rf3',
        kind: 'service',
        name: 'Independent-Reconciler',
        permissions: ['action.reconcile', 'usage.settle', 'action.approve'],
      });
      // Give worker action.reconcile too so we explicitly prove SoD rejects producer self-reconciliation!
      await pool.query(
        `INSERT INTO opc.grant_record (company_id, id, principal_id, issuer_id, permission, purpose)
         VALUES ($1, $2, $3, $4, 'action.reconcile', 'test-sod')`,
        [seeded.companyId, randomUUID(), worker.result.principalId, seeded.founderPrincipalId],
      );

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'Action Envelope',
        idempotencyKey: 'env-rf3',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-rf3',
        title: 'Unknown External Charge',
        envelopeId: envRes.result.envelopeId,
        steps: [
          { stepKey: 'charge', title: 'Charge card', executionTier: 'T2' },
          { stepKey: 'refund-check', title: 'Secondary no-effect check', executionTier: 'T2' },
        ],
      });
      const step1 = taskRes.result.steps[0]!;
      const step2 = taskRes.result.steps[1]!;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-rf3',
      });
      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: step1.stepId,
        idempotencyKey: 'claim-rf3-1',
      });

      const res1 = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(300_000n),
        principalId: worker.result.principalId,
        taskId: taskRes.result.taskId,
        stepId: step1.stepId,
        idempotencyKey: 'reserve-rf3-1',
      });

      const prep1 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'prep-rf3-1',
        taskId: taskRes.result.taskId,
        stepId: step1.stepId,
        runId: claim1.result.runId,
        capabilityRef: 'stripe.charge',
        businessKey: 'charge-001',
        params: { amount: 3000, currency: 'usd' },
        reservationId: res1.result.reservationId,
        estimatedCostMicroUsd: microUsd(300_000n),
      });

      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'approve-rf3-1',
        actionIntentId: prep1.result.actionIntentId,
        expectedParamsHash: prep1.result.paramsHash,
        remaining: 2,
      });

      const commit1 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'commit-rf3-1',
        actionIntentId: prep1.result.actionIntentId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
      });

      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'handoff-rf3-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
      });

      // Second handoff on already HANDOFF_MARKED attempt MUST fail (no double-dispatch!).
      await expectOpcErrorCode(
        markAttemptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'handoff-rf3-dup',
          dispatchAttemptId: commit1.result.dispatchAttemptId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Simulated socket drop/crash after handoff -> recordAttemptOutcome('UNKNOWN').
      const unknownOut = await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'outcome-unknown-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        errorDetail: 'ECONNRESET after TCP write',
      });
      expect(unknownOut.result.attemptStatus).toBe('UNKNOWN');
      expect(unknownOut.result.intentStatus).toBe('UNKNOWN');

      // Reservation moved held -> risk!
      const envAfterUnknown = await getEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
      });
      expect(envAfterUnknown.result.freeMicroUsd).toBe('700000');
      expect(envAfterUnknown.result.heldMicroUsd).toBe('0');
      expect(envAfterUnknown.result.riskMicroUsd).toBe('300000');

      const resDb = await pool.query<{ status: string; held: string; risk: string }>(
        'SELECT status, held, risk FROM opc.reservation WHERE id = $1',
        [res1.result.reservationId],
      );
      expect(resDb.rows[0]).toEqual({ status: 'AT_RISK', held: '0', risk: '300000' });

      // Blind retry while action_intent is UNKNOWN MUST fail with INVALID_STATE_TRANSITION (even though approval remaining = 1!).
      await expectOpcErrorCode(
        commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'blind-retry-unknown',
          actionIntentId: prep1.result.actionIntentId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Producer attempting reconcileFact MUST fail with SEPARATION_OF_DUTIES_VIOLATION.
      // (Note: worker is kind 'agent', which is also disallowed for ReconcileFact -> test with a service producer too below, or check service producer).
      const svcProducer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'svc-prod-rf3',
        kind: 'service',
        name: 'Service-Producer-RF3',
        permissions: ['step.claim', 'action.prepare', 'action.commit', 'action.reconcile'],
      });
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: svcProducer.result.principalId,
        stepId: step2.stepId,
        idempotencyKey: 'claim-rf3-2',
      });
      const res2 = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(200_000n),
        principalId: svcProducer.result.principalId,
        taskId: taskRes.result.taskId,
        stepId: step2.stepId,
        idempotencyKey: 'reserve-rf3-2',
      });
      const prep2 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: svcProducer.result.principalId,
        idempotencyKey: 'prep-rf3-2',
        taskId: taskRes.result.taskId,
        stepId: step2.stepId,
        runId: claim2.result.runId,
        capabilityRef: 'stripe.charge',
        businessKey: 'charge-002',
        params: { amount: 2000, currency: 'usd' },
        reservationId: res2.result.reservationId,
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'approve-rf3-2',
        actionIntentId: prep2.result.actionIntentId,
        expectedParamsHash: prep2.result.paramsHash,
      });
      const commit2 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: svcProducer.result.principalId,
        idempotencyKey: 'commit-rf3-2',
        actionIntentId: prep2.result.actionIntentId,
        leaseId: claim2.result.leaseId,
        fencingEpoch: claim2.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: svcProducer.result.principalId,
        idempotencyKey: 'handoff-rf3-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        leaseId: claim2.result.leaseId,
        fencingEpoch: claim2.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: svcProducer.result.principalId,
        idempotencyKey: 'unknown-rf3-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
      });

      // Service producer (with action.reconcile grant) CANNOT reconcile its own attempt -> SEPARATION_OF_DUTIES_VIOLATION!
      await expectOpcErrorCode(
        reconcileFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: svcProducer.result.principalId,
          idempotencyKey: 'self-reconcile-2',
          dispatchAttemptId: commit2.result.dispatchAttemptId,
          resolvedAttemptStatus: 'NO_EFFECT',
          resolvedIntentStatus: 'RETRY_READY',
          evidenceRef: 'stripe://audit/not-found',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      // Contradictory reconciliation EFFECT_CONFIRMED + RETRY_READY MUST fail with VALIDATION_ERROR.
      await expectOpcErrorCode(
        reconcileFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reconciler.result.principalId,
          idempotencyKey: 'contradictory-reconcile',
          dispatchAttemptId: commit1.result.dispatchAttemptId,
          resolvedAttemptStatus: 'EFFECT_CONFIRMED',
          resolvedIntentStatus: 'RETRY_READY',
          evidenceRef: 'stripe://bad',
        }),
        'VALIDATION_ERROR',
      );

      // Independent Reconciler resolves attempt #1 UNKNOWN -> EFFECT_CONFIRMED / SUCCEEDED with immutable external_effect + reconciliation.
      const rec1 = await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'reconcile-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        providerAccount: 'stripe:prod-1',
        receiptKey: 'ch_confirmed_001',
        evidenceRef: 'stripe://events/evt_001',
        evidence: { chargeId: 'ch_confirmed_001', amountCents: 3000 },
        notes: 'Verified charge settled on Stripe dashboard',
      });
      expect(rec1.result.attemptStatus).toBe('EFFECT_CONFIRMED');
      expect(rec1.result.intentStatus).toBe('SUCCEEDED');
      expect(rec1.result.externalEffectId).toBeTruthy();

      // Verify immutable triggers on external_effect and reconciliation.
      await expect(
        pool.query("UPDATE opc.external_effect SET receipt_key = 'tampered' WHERE id = $1", [
          rec1.result.externalEffectId,
        ]),
      ).rejects.toThrow(/immutable fact/);
      await expect(
        pool.query("UPDATE opc.reconciliation SET notes = 'tampered' WHERE id = $1", [
          rec1.result.reconciliationId,
        ]),
      ).rejects.toThrow(/immutable fact/);

      // Reconcile attempt #2 as NO_EFFECT -> RETRY_READY and release risk reservation back to free!
      const rec2 = await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'reconcile-2',
        dispatchAttemptId: commit2.result.dispatchAttemptId,
        resolvedAttemptStatus: 'NO_EFFECT',
        resolvedIntentStatus: 'RETRY_READY',
        providerAccount: 'stripe:prod-1',
        receiptKey: 'no_charge_002',
        evidenceRef: 'stripe://logs/missing_002',
      });
      expect(rec2.result.attemptStatus).toBe('NO_EFFECT');
      expect(rec2.result.intentStatus).toBe('RETRY_READY');

      // Risk from res2 (200_000n) returned to free; res1 (300_000n) remains AT_RISK awaiting settleUsage.
      const envAfterRec = await getEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
      });
      expect(envAfterRec.result.freeMicroUsd).toBe('700000');
      expect(envAfterRec.result.riskMicroUsd).toBe('300000');
    });
  });

  it('Review Focus #1 & #3: serializes StopCompany vs CommitAction concurrency race, reports in-flight attempts, blocks post-stop handoffs, and allows post-stop/expired-lease reconcileFact + settleUsage', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Stop Commit Race Corp',
        capMicroUsd: microUsd(3_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-stop-race',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-stop',
        kind: 'service',
        name: 'Worker-Stop',
        permissions: ['step.claim', 'action.prepare', 'action.commit'],
      });
      const reconciler = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reconciler-stop',
        kind: 'service',
        name: 'Reconciler-Stop',
        permissions: ['action.reconcile', 'usage.settle'],
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'Stop Race Env',
        idempotencyKey: 'env-stop',
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-stop',
        title: 'Stop Race Task',
        envelopeId: envRes.result.envelopeId,
        steps: [
          { stepKey: 's1', title: 'Pre-stop handoff action', executionTier: 'T2' },
          { stepKey: 's2', title: 'Raced commit action', executionTier: 'T2' },
          { stepKey: 's3', title: 'Pre-stop commit blocked at handoff', executionTier: 'T2' },
        ],
      });
      const [s1, s2, s3] = taskRes.result.steps;

      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-stop',
      });

      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s1!.stepId,
        idempotencyKey: 'claim-stop-1',
      });
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s2!.stepId,
        idempotencyKey: 'claim-stop-2',
      });
      const claim3 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s3!.stepId,
        idempotencyKey: 'claim-stop-3',
      });

      const res1 = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envRes.result.envelopeId,
        amountMicroUsd: microUsd(300_000n),
        taskId: taskRes.result.taskId,
        stepId: s1!.stepId,
        idempotencyKey: 'res-stop-1',
      });

      const prep1 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'prep-stop-1',
        taskId: taskRes.result.taskId,
        stepId: s1!.stepId,
        runId: claim1.result.runId,
        capabilityRef: 'api.post',
        businessKey: 'stop-k1',
        params: { url: 'https://api.example.test/1' },
        reservationId: res1.result.reservationId,
      });
      const prep2 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'prep-stop-2',
        taskId: taskRes.result.taskId,
        stepId: s2!.stepId,
        runId: claim2.result.runId,
        capabilityRef: 'api.post',
        businessKey: 'stop-k2',
        params: { url: 'https://api.example.test/2' },
      });
      const prep3 = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'prep-stop-3',
        taskId: taskRes.result.taskId,
        stepId: s3!.stepId,
        runId: claim3.result.runId,
        capabilityRef: 'api.post',
        businessKey: 'stop-k3',
        params: { url: 'https://api.example.test/3' },
      });

      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'app-stop-1',
        actionIntentId: prep1.result.actionIntentId,
        expectedParamsHash: prep1.result.paramsHash,
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'app-stop-2',
        actionIntentId: prep2.result.actionIntentId,
        expectedParamsHash: prep2.result.paramsHash,
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'app-stop-3',
        actionIntentId: prep3.result.actionIntentId,
        expectedParamsHash: prep3.result.paramsHash,
      });

      // Attempt 1 is handed off BEFORE StopCompany.
      const commit1 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'commit-stop-1',
        actionIntentId: prep1.result.actionIntentId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'handoff-stop-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
      });

      // Attempt 3 is committed (AUTHORIZED) BEFORE StopCompany, not yet handed off.
      const commit3 = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'commit-stop-3',
        actionIntentId: prep3.result.actionIntentId,
        leaseId: claim3.result.leaseId,
        fencingEpoch: claim3.result.fencingEpoch,
      });

      // Dual-connection race between StopCompany and CommitAction (Attempt 2)!
      const poolStop = clonePgPool(pool);
      const poolCommit = clonePgPool(pool);
      let stopResult!: Awaited<ReturnType<typeof stopCompany>>;
      let commit2Outcome!: PromiseSettledResult<Awaited<ReturnType<typeof commitAction>>>;
      try {
        const busStop = new CommandBus(poolStop);
        const busCommit = new CommandBus(poolCommit);
        const [stopOutcome, commitOutcome] = await Promise.allSettled([
          stopCompany(busStop, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'race-stop-now',
            reason: 'stop-vs-commit-race',
          }),
          commitAction(busCommit, {
            companyId: seeded.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'race-commit-2',
            actionIntentId: prep2.result.actionIntentId,
            leaseId: claim2.result.leaseId,
            fencingEpoch: claim2.result.fencingEpoch,
          }),
        ]);
        expect(stopOutcome.status).toBe('fulfilled');
        stopResult = (stopOutcome as PromiseFulfilledResult<Awaited<ReturnType<typeof stopCompany>>>)
          .value;
        commit2Outcome = commitOutcome;
      } finally {
        await poolStop.end();
        await poolCommit.end();
      }

      // StopCompany ALWAYS succeeds and reports pre-stop HANDOFF_MARKED attempt 1 in inventory!
      expect(stopResult.result.stopped).toBe(true);
      expect(stopResult.result.stopEpoch).toBe(1);
      expect(
        stopResult.result.inFlightDispatchAttempts.some(
          (a) => a.dispatchAttemptId === commit1.result.dispatchAttemptId && a.status === 'HANDOFF_MARKED',
        ),
      ).toBe(true);

      // If commit2 lost the lock race, it MUST have failed with COMPANY_STOPPED; if it ran pre-stop, it cannot handoff post-stop!
      if (commit2Outcome.status === 'rejected') {
        expect(commit2Outcome.reason).toBeInstanceOf(OpcError);
        expect((commit2Outcome.reason as OpcError).code).toBe('COMPANY_STOPPED');
      } else {
        await expectOpcErrorCode(
          markAttemptHandoff(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'post-stop-handoff-2',
            dispatchAttemptId: commit2Outcome.value.result.dispatchAttemptId,
            leaseId: claim2.result.leaseId,
            fencingEpoch: claim2.result.fencingEpoch,
          }),
          'COMPANY_STOPPED',
        );
      }

      // Post-stop markAttemptHandoff on pre-stop Attempt 3 MUST fail with COMPANY_STOPPED!
      await expectOpcErrorCode(
        markAttemptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'post-stop-handoff-3',
          dispatchAttemptId: commit3.result.dispatchAttemptId,
          leaseId: claim3.result.leaseId,
          fencingEpoch: claim3.result.fencingEpoch,
        }),
        'COMPANY_STOPPED',
      );

      // Post-stop new commitAction MUST fail with COMPANY_STOPPED!
      const prepPostStop = await pool.query<{ id: string }>(
        'SELECT id FROM opc.action_intent WHERE id = $1',
        [prep2.result.actionIntentId],
      );
      expect(prepPostStop.rows).toHaveLength(1);
      if (commit2Outcome.status === 'rejected') {
        await expectOpcErrorCode(
          commitAction(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: 'post-stop-commit-2',
            actionIntentId: prep2.result.actionIntentId,
            leaseId: claim2.result.leaseId,
            fencingEpoch: claim2.result.fencingEpoch,
          }),
          'COMPANY_STOPPED',
        );
      }

      // Expire & revoke worker's lease (simulating lease expiration/revocation while stopped!).
      await pool.query(
        `UPDATE opc.lease
         SET expires_at = clock_timestamp() - interval '10 seconds',
             revoked = true
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, claim1.result.leaseId],
      );

      // Independent reconciler & finance CAN still reconcile Attempt 1 and settle its usage WHILE stopped & lease expired!
      const postStopRec = await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'post-stop-reconcile-1',
        dispatchAttemptId: commit1.result.dispatchAttemptId,
        resolvedAttemptStatus: 'EFFECT_CONFIRMED',
        providerAccount: 'external-api:prod',
        receiptKey: 'post-stop-rcpt-1',
        evidenceRef: 'provider://webhook/rcpt-1',
      });
      expect(postStopRec.result.attemptStatus).toBe('EFFECT_CONFIRMED');
      expect(postStopRec.result.intentStatus).toBe('SUCCEEDED');

      const postStopSettle = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconciler.result.principalId,
        idempotencyKey: 'post-stop-settle-1',
        envelopeId: envRes.result.envelopeId,
        reservationId: res1.result.reservationId,
        providerAccount: 'external-api:prod',
        billLine: 'post-stop-bill-1',
        amountMicroUsd: microUsd(250_000n),
      });
      expect(postStopSettle.result.reservationStatus).toBe('SETTLED');
      expect(postStopSettle.result.envelope.actualMicroUsd).toBe('250000');
      expect(postStopSettle.result.envelope.freeMicroUsd).toBe('750000');

      // RearmCompany increments stop_epoch + recovery_epoch; stale Attempt 3 lease CANNOT handoff even after rearm!
      const rearmed = await rearmCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rearm-stop-race',
        expectedStopEpoch: stopResult.result.stopEpoch,
        approvalRef: 'founder-cleared',
      });
      expect(rearmed.result.stopEpoch).toBe(2);
      expect(rearmed.result.recoveryEpoch).toBe(1);

      await expectOpcErrorCode(
        markAttemptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'post-rearm-stale-handoff-3',
          dispatchAttemptId: commit3.result.dispatchAttemptId,
          leaseId: claim3.result.leaseId,
          fencingEpoch: claim3.result.fencingEpoch,
        }),
        'FENCING_EPOCH_STALE',
      );
    });
  });

  it('LocalArtifactStore + registerArtifact: writes content-addressed blobs, registers monotonic versions, detects byte tampering, and rejects path traversal & symlinks', async () => {
    const storeRoot = await mkdtemp(join(tmpdir(), 'opc-artifact-store-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'opc-artifact-outside-'));
    try {
      const store = new LocalArtifactStore(storeRoot);
      const outsideSecretPath = join(outsideDir, 'secret.txt');
      await writeFile(outsideSecretPath, 'top-secret-outside', 'utf8');

      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Artifact Store Corp',
          capMicroUsd: microUsd(2_000_000n),
          quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
          idempotencyKey: 'boot-art',
        });
        const otherCompany = await bootstrapCompany(pool, {
          companyName: 'Other Tenant Corp',
          capMicroUsd: microUsd(2_000_000n),
          quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
          idempotencyKey: 'boot-art-other',
        });
        const bus = new CommandBus(pool);

        const taskRes = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'task-art',
          title: 'Artifact Task',
          steps: [
            {
              stepKey: 'gen',
              title: 'Generate report',
              executionTier: 'T0',
              capabilityRef: 'text.dedupe_lines',
              input: { text: 'sample\nsample' },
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
          idempotencyKey: 'ready-art',
        });
        const claim = await claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.t0WorkerPrincipalId,
          stepId: step.stepId,
          idempotencyKey: 'claim-art',
        });

        // Write v1 & v2 content to LocalArtifactStore.
        const v1Bytes = 'alpha\nbeta\n';
        const v2Bytes = Buffer.from('alpha\nbeta\ngamma\n', 'utf8');

        const receipt1: StoredArtifactReceipt = await store.writeContent({
          companyId: seeded.companyId,
          logicalId: 'deduped-output.txt',
          bytes: v1Bytes,
        });
        const expectedHash1 = createHash('sha256').update(v1Bytes, 'utf8').digest('hex');
        expect(receipt1.contentHash).toBe(expectedHash1);
        expect(receipt1.byteLength).toBe(Buffer.byteLength(v1Bytes, 'utf8'));
        expect(receipt1.storageRef).toBe(`blobs/${expectedHash1.slice(0, 2)}/${expectedHash1}`);

        // Writing identical bytes is idempotent and leaves .staging clean.
        const receipt1Dup = await store.writeContent({
          companyId: seeded.companyId,
          logicalId: 'deduped-output.txt',
          bytes: v1Bytes,
        });
        expect(receipt1Dup).toEqual(receipt1);
        const stagingFiles = await readdir(join(storeRoot, '.staging'));
        expect(stagingFiles).toHaveLength(0);

        const receipt2 = await store.writeContent({
          companyId: seeded.companyId,
          logicalId: 'deduped-output.txt',
          bytes: v2Bytes,
        });

        // Verify readVerified succeeds with intact content.
        const readBack1 = await store.readVerified(receipt1.storageRef, receipt1.contentHash);
        expect(Buffer.from(readBack1).toString('utf8')).toBe(v1Bytes);

        // Register monotonic versions (v1 via worker active lease -> SubmitStepOutcome, v2 via founder -> PublishCapability).
        const reg1 = await registerArtifact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.t0WorkerPrincipalId,
          idempotencyKey: 'reg-art-1',
          taskId: taskRes.result.taskId,
          stepId: step.stepId,
          runId: claim.result.runId,
          leaseId: claim.result.leaseId,
          fencingEpoch: claim.result.fencingEpoch,
          logicalId: 'deduped-output.txt',
          contentHash: receipt1.contentHash,
          storageRef: receipt1.storageRef,
          byteLength: receipt1.byteLength,
          mediaType: 'text/plain',
        });
        expect(reg1.result.version).toBe(1);
        expect(reg1.result.contentHash).toBe(receipt1.contentHash);

        const reg2 = await registerArtifact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-art-2',
          taskId: taskRes.result.taskId,
          stepId: step.stepId,
          logicalId: 'deduped-output.txt',
          contentHash: receipt2.contentHash,
          storageRef: receipt2.storageRef,
          byteLength: receipt2.byteLength,
          mediaType: 'text/plain',
        });
        expect(reg2.result.version).toBe(2);

        // Stale fencingEpoch on worker registerArtifact MUST fail with FENCING_EPOCH_STALE.
        await expectOpcErrorCode(
          registerArtifact(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.t0WorkerPrincipalId,
            idempotencyKey: 'reg-art-stale',
            taskId: taskRes.result.taskId,
            stepId: step.stepId,
            runId: claim.result.runId,
            leaseId: claim.result.leaseId,
            fencingEpoch: claim.result.fencingEpoch + 1,
            logicalId: 'deduped-output.txt',
            contentHash: receipt2.contentHash,
            storageRef: receipt2.storageRef,
            byteLength: receipt2.byteLength,
          }),
          'FENCING_EPOCH_STALE',
        );

        // Cross-tenant taskId MUST fail with NOT_FOUND_OR_FORBIDDEN.
        await expectOpcErrorCode(
          registerArtifact(bus, {
            companyId: otherCompany.companyId,
            actorPrincipalId: otherCompany.founderPrincipalId,
            idempotencyKey: 'reg-art-cross-tenant',
            taskId: taskRes.result.taskId,
            logicalId: 'stolen.txt',
            contentHash: receipt1.contentHash,
            storageRef: receipt1.storageRef,
            byteLength: receipt1.byteLength,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // Tamper 1 byte on disk -> readVerified MUST throw VALIDATION_ERROR!
        const blobAbsPath = join(storeRoot, 'blobs', receipt1.contentHash.slice(0, 2), receipt1.contentHash);
        await writeFile(blobAbsPath, 'alpha\nbetA\n', 'utf8');
        await expectOpcErrorCode(
          store.readVerified(receipt1.storageRef, receipt1.contentHash),
          'VALIDATION_ERROR',
        );

        // Path traversal / absolute / backslash / colon rejections on both writeContent & readVerified.
        const badRefs = [
          '../outside.txt',
          'blobs/../../outside.txt',
          '/etc/passwd',
          'C:\\Windows\\win.ini',
          'blobs\\aa\\bb',
          'blobs/aa/con',
          'blobs/aa/trailing.',
          `blobs/aa/${'a'.repeat(64)}\0`,
        ];
        for (const badRef of badRefs) {
          await expectOpcErrorCode(
            store.readVerified(badRef, receipt2.contentHash),
            'VALIDATION_ERROR',
          );
        }

        await expectOpcErrorCode(
          store.writeContent({ companyId: '../escape', logicalId: 'ok.txt', bytes: 'x' }),
          'VALIDATION_ERROR',
        );
        await expectOpcErrorCode(
          store.writeContent({ companyId: seeded.companyId, logicalId: '../escape.txt', bytes: 'x' }),
          'VALIDATION_ERROR',
        );

        // Directory junction and file symlink escapes inside blobs/ MUST be rejected!
        await mkdir(join(storeRoot, 'blobs'), { recursive: true });
        const linkDirPath = join(storeRoot, 'blobs', 'linkdir');
        await symlink(outsideDir, linkDirPath, 'junction');
        await expectOpcErrorCode(
          store.readVerified('blobs/linkdir/secret.txt', createHash('sha256').update('top-secret-outside').digest('hex')),
          'VALIDATION_ERROR',
        );

        const linkFilePath = join(storeRoot, 'blobs', 'linkfile.txt');
        await symlink(outsideSecretPath, linkFilePath, 'file');
        await expectOpcErrorCode(
          store.readVerified('blobs/linkfile.txt', createHash('sha256').update('top-secret-outside').digest('hex')),
          'VALIDATION_ERROR',
        );

        // Symlink/junction rootDir MUST be rejected by writeContent and write nothing outside!
        const symlinkRootDir = join(outsideDir, 'symlink-store-root');
        const symlinkTargetDir = join(outsideDir, 'escape-target');
        await mkdir(symlinkTargetDir, { recursive: true });
        await symlink(symlinkTargetDir, symlinkRootDir, 'junction');
        const symlinkStore = new LocalArtifactStore(symlinkRootDir);
        await expectOpcErrorCode(
          symlinkStore.writeContent({
            companyId: seeded.companyId,
            logicalId: 'escape.txt',
            bytes: 'should-not-write',
          }),
          'VALIDATION_ERROR',
        );
        const escapedEntries = await readdir(symlinkTargetDir);
        expect(escapedEntries).toHaveLength(0);
      });
    } finally {
      await rm(storeRoot, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('returns NOT_FOUND_OR_FORBIDDEN (not FENCING_EPOCH_STALE) when recordAttemptOutcome targets a nonexistent dispatchAttemptId without leaseId, with active leaseId, or with cross-tenant leaseId', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Missing Attempt A',
        capMicroUsd: microUsd(2_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-miss-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Missing Attempt B',
        capMicroUsd: microUsd(2_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-miss-b',
      });
      const bus = new CommandBus(pool);

      const taskA = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'task-miss-a',
        title: 'Task A',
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
      await transitionTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: taskA.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-miss-a',
      });
      const claimA = await claimStep(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.t0WorkerPrincipalId,
        stepId: taskA.result.steps[0]!.stepId,
        idempotencyKey: 'claim-miss-a',
      });

      const taskB = await createTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'task-miss-b',
        title: 'Task B',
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
      await transitionTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        taskId: taskB.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'ready-miss-b',
      });
      const claimB = await claimStep(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.t0WorkerPrincipalId,
        stepId: taskB.result.steps[0]!.stepId,
        idempotencyKey: 'claim-miss-b',
      });

      const missingAttemptId = randomUUID();

      // 1. Authorized worker, nonexistent attempt, no leaseId -> NOT_FOUND_OR_FORBIDDEN (not FENCING_EPOCH_STALE).
      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.t0WorkerPrincipalId,
          idempotencyKey: 'missing-attempt-no-lease',
          dispatchAttemptId: missingAttemptId,
          outcome: 'UNKNOWN',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 2. Authorized worker, nonexistent attempt, valid active leaseId -> NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.t0WorkerPrincipalId,
          idempotencyKey: 'missing-attempt-active-lease',
          dispatchAttemptId: missingAttemptId,
          leaseId: claimA.result.leaseId,
          fencingEpoch: claimA.result.fencingEpoch,
          outcome: 'UNKNOWN',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 3. Authorized worker, nonexistent attempt, cross-tenant leaseId -> opaque NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.t0WorkerPrincipalId,
          idempotencyKey: 'missing-attempt-cross-tenant-lease',
          dispatchAttemptId: missingAttemptId,
          leaseId: claimB.result.leaseId,
          fencingEpoch: claimB.result.fencingEpoch,
          outcome: 'UNKNOWN',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 4. Ineligible actor (human) still fails FORBIDDEN before NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        recordAttemptOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'missing-attempt-human-forbidden',
          dispatchAttemptId: missingAttemptId,
          outcome: 'UNKNOWN',
        }),
        'FORBIDDEN',
      );
    });
  });
});
