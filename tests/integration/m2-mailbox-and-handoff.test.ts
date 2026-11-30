import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPgPool,
  createPrincipal,
  createTask,
  openEnvelope,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  acceptHandoff,
  acknowledgeMailboxMessage,
  commitHandoff,
  detachConsumer,
  expireDueHandoffs,
  expireDueMailboxMessages,
  installInitialOrgBlueprint,
  listConsumerSubscriptions,
  listHandoffs,
  listMailboxMessages,
  prepareHandoff,
  processMailboxMessage,
  rejectHandoff,
  satisfyConsumer,
  sendAgentMessage,
  subscribeConsumer,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  canonicalizeJson,
  microUsd,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 20,
  maxRequests: 10,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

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

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

describe('M2 Task 5: Persistent Mailbox, Two-Party Responsibility Handoff & Shared Consumer Subscriptions', () => {
  it('enforces sendAgentMessage idempotency/conflict, recipient-only visibility, ACK!=RESULT, CANCEL non-auto-cancel, and DB-clock expiry', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Mailbox Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-mailbox-1',
      });
      const foreign = await bootstrapCompany(pool, {
        companyName: 'Foreign Mailbox Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-mailbox-foreign',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-mailbox-1',
      });
      const { media, engineering, audit } = bp.result.orgs;

      const senderAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mb-sender',
        kind: 'agent',
        name: 'Mailbox-Sender',
        orgId: media.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });
      const recipientAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mb-recipient',
        kind: 'agent',
        name: 'Mailbox-Recipient',
        orgId: engineering.id,
        permissions: ['org.request.route', 'view.query'],
      });
      const retiredAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mb-retired',
        kind: 'agent',
        name: 'Mailbox-Retired',
        orgId: engineering.id,
        agentLifecycle: 'RETIRED',
        active: false,
      });
      const auditorPrincipal = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mb-auditor',
        kind: 'human',
        name: 'Mailbox-Auditor',
        orgId: audit.id,
        permissions: ['view.query', 'audit.read_all'],
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        orgId: media.id,
        title: 'Mailbox-tracked task',
        steps: [{ stepKey: 's1', title: 'Step 1' }],
        idempotencyKey: 'mb-task-1',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        taskId: createdTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: createdTask.result.version,
        idempotencyKey: 'mb-task-ready',
      });

      // Inactive/retired recipient rejected; cross-tenant recipient rejected; invalid ttl rejected.
      await expectOpcErrorCode(
        sendAgentMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          recipientId: retiredAgent.result.principalId,
          taskId: createdTask.result.taskId,
          messageType: 'DELEGATE',
          payload: { step: 's1' },
          idempotencyKey: 'msg-retired',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        sendAgentMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          recipientId: foreign.founderPrincipalId,
          taskId: createdTask.result.taskId,
          messageType: 'DELEGATE',
          payload: { step: 's1' },
          idempotencyKey: 'msg-foreign',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        sendAgentMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          recipientId: recipientAgent.result.principalId,
          taskId: createdTask.result.taskId,
          messageType: 'DELEGATE',
          ttlMs: 0,
          payload: { step: 's1' },
          idempotencyKey: 'msg-zero-ttl',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        sendAgentMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          recipientId: recipientAgent.result.principalId,
          taskId: createdTask.result.taskId,
          messageType: 'DELEGATE',
          expiresAtIso: new Date(Date.now() - 10_000).toISOString(),
          payload: { step: 's1' },
          idempotencyKey: 'msg-past-exp',
        }),
        'VALIDATION_ERROR',
      );

      // Send valid DELEGATE message and verify RFC 8785 hashes & outbox event.
      const sentPayload = { b: 2, a: 1, nested: { z: true, y: 'ok' } };
      const sent = await sendAgentMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        recipientId: recipientAgent.result.principalId,
        taskId: createdTask.result.taskId,
        messageType: 'DELEGATE',
        correlationId: 'corr-delegate-1',
        routeRef: 'route:media->eng',
        routeVersion: 1,
        scopeRef: '["artifact.summary"]',
        payloadRef: 'pkg://delegate/1',
        payload: sentPayload,
        ttlMs: 60_000,
        idempotencyKey: 'msg-delegate-1',
      });
      expect(sent.replayed).toBe(false);
      expect(sent.result.state).toBe('PENDING');
      expect(sent.result.version).toBe(1);
      expect(sent.result.payloadHash).toBe(sha256Hex(canonicalizeJson(sentPayload)));
      expect(sent.result.requestHash).toMatch(/^[0-9a-f]{64}$/);

      // Idempotent replay (canonically equivalent key order) -> replayed: true.
      const replayed = await sendAgentMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        recipientId: recipientAgent.result.principalId,
        taskId: createdTask.result.taskId,
        messageType: 'DELEGATE',
        correlationId: 'corr-delegate-1',
        routeRef: 'route:media->eng',
        routeVersion: 1,
        scopeRef: '["artifact.summary"]',
        payloadRef: 'pkg://delegate/1',
        payload: { nested: { y: 'ok', z: true }, a: 1, b: 2 },
        ttlMs: 60_000,
        idempotencyKey: 'msg-delegate-1',
      });
      expect(replayed.replayed).toBe(true);
      expect(replayed.result.messageId).toBe(sent.result.messageId);
      expect(replayed.result.receiptId).toBe(sent.result.receiptId);

      // Mutated payload with same idempotencyKey -> IDEMPOTENCY_CONFLICT.
      await expectOpcErrorCode(
        sendAgentMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          recipientId: recipientAgent.result.principalId,
          taskId: createdTask.result.taskId,
          messageType: 'DELEGATE',
          correlationId: 'corr-delegate-1',
          routeRef: 'route:media->eng',
          routeVersion: 1,
          scopeRef: '["artifact.summary"]',
          payloadRef: 'pkg://delegate/1',
          payload: { a: 1, b: 999 },
          ttlMs: 60_000,
          idempotencyKey: 'msg-delegate-1',
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Recipient-only visibility: sender sees 0 in own inbox and fails NOT_FOUND_OR_FORBIDDEN if querying recipient's inbox without audit.read_all.
      const senderInbox = await listMailboxMessages(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
      });
      expect(senderInbox.result).toHaveLength(0);

      await expectOpcErrorCode(
        listMailboxMessages(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          recipientId: recipientAgent.result.principalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Auditor WITH audit.read_all can read recipient's inbox (same company only!).
      const auditorView = await listMailboxMessages(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: auditorPrincipal.result.principalId,
        recipientId: recipientAgent.result.principalId,
      });
      expect(auditorView.result).toHaveLength(1);
      expect(auditorView.result[0]?.messageId).toBe(sent.result.messageId);

      await expectOpcErrorCode(
        listMailboxMessages(bus, {
          companyId: foreign.companyId,
          actorPrincipalId: foreign.founderPrincipalId,
          recipientId: recipientAgent.result.principalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Non-recipient cannot acknowledge or process.
      await expectOpcErrorCode(
        acknowledgeMailboxMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: senderAgent.result.principalId,
          messageId: sent.result.messageId,
          idempotencyKey: 'ack-wrong-actor',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Recipient acknowledges: PENDING -> ACKNOWLEDGED; task status MUST remain READY (ACK != RESULT).
      const acked = await acknowledgeMailboxMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
        messageId: sent.result.messageId,
        expectedVersion: 1,
        idempotencyKey: 'ack-delegate-1',
      });
      expect(acked.result.state).toBe('ACKNOWLEDGED');
      expect(acked.result.version).toBe(2);
      expect(acked.result.acknowledgedAtIso).toBeTruthy();

      const taskAfterAck = await pool.query<{ status: string; version: string }>(
        'SELECT status, version FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, createdTask.result.taskId],
      );
      expect(taskAfterAck.rows[0]).toEqual({ status: 'READY', version: '2' });

      // Blank resultRef rejected; CAS mismatch rejected; valid process binds resultRef + downstreamCommandId.
      await expectOpcErrorCode(
        processMailboxMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: recipientAgent.result.principalId,
          messageId: sent.result.messageId,
          decision: 'PROCESSED',
          resultRef: '   ',
          idempotencyKey: 'proc-blank-ref',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        processMailboxMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: recipientAgent.result.principalId,
          messageId: sent.result.messageId,
          decision: 'PROCESSED',
          resultRef: 'result:step-done',
          expectedVersion: 1,
          idempotencyKey: 'proc-bad-cas',
        }),
        'CONFLICT_CAS',
      );

      const downstreamCmdId = randomUUID();
      const processed = await processMailboxMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
        messageId: sent.result.messageId,
        decision: 'PROCESSED',
        resultRef: 'result:delegate-accepted',
        downstreamCommandId: downstreamCmdId,
        expectedVersion: 2,
        idempotencyKey: 'proc-delegate-1',
      });
      expect(processed.result.state).toBe('PROCESSED');
      expect(processed.result.resultRef).toBe('result:delegate-accepted');
      expect(processed.result.downstreamCommandId).toBe(downstreamCmdId);
      expect(processed.result.completedAtIso).toBeTruthy();

      // CANCEL message processed does NOT auto-cancel the linked task.
      const cancelMsg = await sendAgentMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        recipientId: recipientAgent.result.principalId,
        taskId: createdTask.result.taskId,
        causationId: sent.result.messageId,
        messageType: 'CANCEL',
        payload: { reason: 'operator_requested_cancel' },
        idempotencyKey: 'msg-cancel-1',
      });
      const cancelProcessed = await processMailboxMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
        receiptId: cancelMsg.result.receiptId,
        decision: 'REJECTED',
        resultRef: 'cancel:deferred_for_manual_review',
        idempotencyKey: 'proc-cancel-1',
      });
      expect(cancelProcessed.result.state).toBe('REJECTED');

      const taskAfterCancelMsg = await pool.query<{ status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, createdTask.result.taskId],
      );
      expect(taskAfterCancelMsg.rows[0]?.status).toBe('READY');

      // Short-TTL message expires under DB clock_timestamp() -> blocks ack & process, expired via expireDueMailboxMessages.
      const shortMsg = await sendAgentMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        recipientId: recipientAgent.result.principalId,
        taskId: createdTask.result.taskId,
        messageType: 'REQUEST',
        payload: { urgent: true },
        ttlMs: 80,
        idempotencyKey: 'msg-short-ttl',
      });
      await sleepMs(140);

      await expectOpcErrorCode(
        acknowledgeMailboxMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: recipientAgent.result.principalId,
          messageId: shortMsg.result.messageId,
          idempotencyKey: 'ack-expired',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        processMailboxMessage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: recipientAgent.result.principalId,
          messageId: shortMsg.result.messageId,
          decision: 'PROCESSED',
          resultRef: 'result:too-late',
          idempotencyKey: 'proc-expired',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Default list excludes expired; includeExpired=true includes it.
      const inboxDefault = await listMailboxMessages(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
      });
      expect(inboxDefault.result.some((m) => m.messageId === shortMsg.result.messageId)).toBe(false);

      // Historical PROCESSED & REJECTED receipts remain visible under default includeExpired: false even after TTL passes!
      const shortProcessedMsg = await sendAgentMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        recipientId: recipientAgent.result.principalId,
        taskId: createdTask.result.taskId,
        messageType: 'EVENT',
        payload: { kind: 'historical-processed' },
        ttlMs: 80,
        idempotencyKey: 'msg-short-processed',
      });
      await processMailboxMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
        messageId: shortProcessedMsg.result.messageId,
        decision: 'PROCESSED',
        resultRef: 'result:historical-ok',
        idempotencyKey: 'proc-short-processed',
      });
      const shortRejectedMsg = await sendAgentMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: senderAgent.result.principalId,
        recipientId: recipientAgent.result.principalId,
        taskId: createdTask.result.taskId,
        messageType: 'PROPOSAL',
        payload: { kind: 'historical-rejected' },
        ttlMs: 80,
        idempotencyKey: 'msg-short-rejected',
      });
      await processMailboxMessage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
        messageId: shortRejectedMsg.result.messageId,
        decision: 'REJECTED',
        resultRef: 'result:historical-rejected',
        idempotencyKey: 'proc-short-rejected',
      });
      await sleepMs(140);

      const inboxAfterHistoricalTtl = await listMailboxMessages(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
      });
      const processedView = inboxAfterHistoricalTtl.result.find(
        (m) => m.messageId === shortProcessedMsg.result.messageId,
      );
      const rejectedView = inboxAfterHistoricalTtl.result.find(
        (m) => m.messageId === shortRejectedMsg.result.messageId,
      );
      expect(processedView?.state).toBe('PROCESSED');
      expect(processedView?.isExpired).toBe(true);
      expect(rejectedView?.state).toBe('REJECTED');
      expect(rejectedView?.isExpired).toBe(true);
      expect(
        inboxAfterHistoricalTtl.result.some((m) => m.messageId === shortMsg.result.messageId),
      ).toBe(false);

      const expiredSweep = await expireDueMailboxMessages(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'expire-mailbox-1',
      });
      expect(expiredSweep.result.expiredCount).toBe(1);
      expect(expiredSweep.result.expiredMessageIds).toEqual([shortMsg.result.messageId]);
      expect(expiredSweep.result.expired[0]?.state).toBe('EXPIRED');
      expect(expiredSweep.result.expired[0]?.resultRef).toBe('expired:deadline_passed');

      const inboxExpired = await listMailboxMessages(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: recipientAgent.result.principalId,
        includeExpired: true,
        state: 'EXPIRED',
      });
      expect(inboxExpired.result).toHaveLength(1);
      expect(inboxExpired.result[0]?.messageId).toBe(shortMsg.result.messageId);
      expect(inboxExpired.result[0]?.isExpired).toBe(true);

      const outboxEvents = await pool.query<{ event_type: string }>(
        `SELECT event_type FROM opc.outbox_event WHERE company_id = $1 ORDER BY stream_sequence ASC`,
        [seeded.companyId],
      );
      const eventTypes = outboxEvents.rows.map((r) => r.event_type);
      expect(eventTypes).toContain('mailbox.message.sent');
      expect(eventTypes).toContain('mailbox.message.acknowledged');
      expect(eventTypes).toContain('mailbox.message.processed');
      expect(eventTypes).toContain('mailbox.message.rejected');
      expect(eventTypes).toContain('mailbox.message.expired');
    });
  });

  it('Review Focus #3: performs two-party handoff with atomic lease fencing, FENCING_EPOCH_STALE on old worker, preserves envelope/plan/retries, and lets new worker claimStep', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Handoff Fencing Corp',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-handoff-1',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-handoff-1',
      });
      const { media, engineering } = bp.result.orgs;

      const oldOwner = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hf-old-owner',
        kind: 'agent',
        name: 'Old-Owner',
        orgId: media.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });
      const newOwner = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hf-new-owner',
        kind: 'agent',
        name: 'New-Owner',
        orgId: engineering.id,
        permissions: ['org.request.route', 'task.transition', 'view.query'],
      });
      const oldWorker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hf-old-worker',
        kind: 'agent',
        name: 'Old-Worker',
        orgId: media.id,
        permissions: ['step.claim', 'step.result.submit'],
      });
      const newWorker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hf-new-worker',
        kind: 'agent',
        name: 'New-Worker',
        orgId: engineering.id,
        permissions: ['step.claim', 'step.result.submit'],
      });
      const thirdParty = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hf-third-party',
        kind: 'agent',
        name: 'Third-Party',
        orgId: engineering.id,
        permissions: ['org.request.route', 'view.query'],
      });

      const taskEnvelope = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        ownerPrincipalId: oldOwner.result.principalId,
        orgId: media.id,
        label: 'handoff-task-budget',
        capMicroUsd: microUsd(2_000_000n),
        idempotencyKey: 'hf-env-1',
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: oldOwner.result.principalId,
        orgId: media.id,
        envelopeId: taskEnvelope.result.envelopeId,
        title: 'Long-running cross-org handoff task',
        steps: [{ stepKey: 'execute', title: 'Execute unit', maxRetries: 2 }],
        idempotencyKey: 'hf-task-1',
      });
      const step = createdTask.result.steps[0]!;

      const readyTask = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: oldOwner.result.principalId,
        taskId: createdTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: createdTask.result.version,
        idempotencyKey: 'hf-task-ready',
      });

      const oldClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: oldWorker.result.principalId,
        stepId: step.stepId,
        leaseTtlMs: 60_000,
        idempotencyKey: 'hf-old-claim',
      });
      expect(oldClaim.result.fencingEpoch).toBe(1);
      expect(oldClaim.result.stepStatus).toBe('RUNNING');

      // Non-owner cannot prepareHandoff without founder forcedTakeover.
      await expectOpcErrorCode(
        prepareHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: thirdParty.result.principalId,
          taskId: createdTask.result.taskId,
          newOwnerId: newOwner.result.principalId,
          packageRef: 'handoff://pkg/unauth',
          packagePayload: { note: 'hijack' },
          idempotencyKey: 'hf-prep-unauth',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        prepareHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: thirdParty.result.principalId,
          taskId: createdTask.result.taskId,
          newOwnerId: newOwner.result.principalId,
          packageRef: 'handoff://pkg/forced-agent',
          packagePayload: { note: 'agent forced' },
          forcedTakeover: true,
          takeoverReason: 'agent trying takeover',
          idempotencyKey: 'hf-prep-forced-agent',
        }),
        'FORBIDDEN',
      );

      // oldOwner prepares handoff.
      const proposed = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: oldOwner.result.principalId,
        taskId: createdTask.result.taskId,
        newOwnerId: newOwner.result.principalId,
        planRef: 'plan:v1',
        packageRef: 'handoff://pkg/1',
        packagePayload: { checkpoint: 'c1', secretTokenShouldNeverBeStored: 'TOP_SECRET_123' },
        ttlMs: 60_000,
        idempotencyKey: 'hf-prep-1',
      });
      expect(proposed.result.state).toBe('PROPOSED');
      expect(proposed.result.oldOwnerId).toBe(oldOwner.result.principalId);
      expect(proposed.result.newOwnerId).toBe(newOwner.result.principalId);
      expect(proposed.result.taskVersion).toBe(readyTask.result.version + 1); // claimStep moved READY->ACTIVE (+1)
      expect(proposed.result.packageHash).toMatch(/^[0-9a-f]{64}$/);

      // Duplicate open handoff rejected (uq_handoff_one_open -> CONFLICT_CAS).
      await expectOpcErrorCode(
        prepareHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: oldOwner.result.principalId,
          taskId: createdTask.result.taskId,
          newOwnerId: thirdParty.result.principalId,
          packageRef: 'handoff://pkg/dup',
          packagePayload: { dup: true },
          idempotencyKey: 'hf-prep-dup',
        }),
        'CONFLICT_CAS',
      );

      // Non-recipient cannot acceptHandoff; blank acceptanceRef fails.
      await expectOpcErrorCode(
        acceptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: oldOwner.result.principalId,
          handoffId: proposed.result.handoffId,
          acceptanceRef: 'self-accept',
          idempotencyKey: 'hf-acc-wrong-actor',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        acceptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: newOwner.result.principalId,
          handoffId: proposed.result.handoffId,
          acceptanceRef: '   ',
          idempotencyKey: 'hf-acc-blank',
        }),
        'VALIDATION_ERROR',
      );

      // Commit before accept -> INVALID_STATE_TRANSITION.
      await expectOpcErrorCode(
        commitHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: oldOwner.result.principalId,
          handoffId: proposed.result.handoffId,
          idempotencyKey: 'hf-commit-early',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // newOwner accepts handoff.
      const accepted = await acceptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newOwner.result.principalId,
        handoffId: proposed.result.handoffId,
        acceptanceRef: 'accept:eng-owner:ready',
        expectedVersion: 1,
        idempotencyKey: 'hf-acc-1',
      });
      expect(accepted.result.state).toBe('ACCEPTED');
      expect(accepted.result.version).toBe(2);
      expect(accepted.result.acceptanceRef).toBe('accept:eng-owner:ready');

      // Third party cannot commitHandoff.
      await expectOpcErrorCode(
        commitHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: thirdParty.result.principalId,
          handoffId: proposed.result.handoffId,
          idempotencyKey: 'hf-commit-third-party',
        }),
        'FORBIDDEN',
      );

      // oldOwner commits handoff -> atomic ownership transfer + lease revocation + step epoch increment.
      const committed = await commitHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: oldOwner.result.principalId,
        handoffId: proposed.result.handoffId,
        expectedVersion: 2,
        idempotencyKey: 'hf-commit-1',
      });
      expect(committed.result.state).toBe('TRANSFERRED');
      expect(committed.result.ownerPrincipalId).toBe(newOwner.result.principalId);
      expect(committed.result.revokedLeaseIds).toEqual([oldClaim.result.leaseId]);
      expect(committed.result.fencedStepIds).toEqual([step.stepId]);
      expect(committed.result.lostRunIds).toEqual([oldClaim.result.runId]);

      // Verify DB state: task.owner_principal_id updated; envelope_id, plan_version, retry_count preserved; zero secret leaked.
      const taskAfter = await pool.query<{
        owner_principal_id: string;
        envelope_id: string;
        plan_version: number;
        status: string;
      }>(
        'SELECT owner_principal_id, envelope_id, plan_version, status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, createdTask.result.taskId],
      );
      expect(taskAfter.rows[0]).toEqual({
        owner_principal_id: newOwner.result.principalId,
        envelope_id: taskEnvelope.result.envelopeId,
        plan_version: 1,
        status: 'ACTIVE',
      });

      const oldLeaseRow = await pool.query<{
        active: boolean;
        revoked: boolean;
        released_at: Date | null;
      }>('SELECT active, revoked, released_at FROM opc.lease WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        oldClaim.result.leaseId,
      ]);
      expect(oldLeaseRow.rows[0]?.active).toBe(false);
      expect(oldLeaseRow.rows[0]?.revoked).toBe(true);
      expect(oldLeaseRow.rows[0]?.released_at).not.toBeNull();

      const stepAfter = await pool.query<{
        status: string;
        epoch: string;
        retry_count: number;
        max_retries: number;
      }>(
        'SELECT status, epoch, retry_count, max_retries FROM opc.step WHERE company_id = $1 AND id = $2',
        [seeded.companyId, step.stepId],
      );
      expect(stepAfter.rows[0]).toEqual({
        status: 'RETRY_READY',
        epoch: '2',
        retry_count: 0,
        max_retries: 2,
      });

      const handoffRowText = await pool.query<{
        package_ref: string;
        package_hash: string;
      }>('SELECT package_ref, package_hash FROM opc.handoff_record WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        proposed.result.handoffId,
      ]);
      expect(JSON.stringify(handoffRowText.rows[0])).not.toContain('TOP_SECRET_123');

      // Old worker's submitStepOutcome IMMEDIATELY fails with FENCING_EPOCH_STALE!
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: oldWorker.result.principalId,
          taskId: createdTask.result.taskId,
          stepId: step.stepId,
          runId: oldClaim.result.runId,
          leaseId: oldClaim.result.leaseId,
          fencingEpoch: oldClaim.result.fencingEpoch,
          kind: 'heartbeat',
          idempotencyKey: 'old-worker-hb-stale',
        }),
        'FENCING_EPOCH_STALE',
      );
      await expectOpcErrorCode(
        submitStepOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: oldWorker.result.principalId,
          taskId: createdTask.result.taskId,
          stepId: step.stepId,
          runId: oldClaim.result.runId,
          leaseId: oldClaim.result.leaseId,
          fencingEpoch: oldClaim.result.fencingEpoch,
          kind: 'submit_result',
          output: { hijacked: true },
          idempotencyKey: 'old-worker-submit-stale',
        }),
        'FENCING_EPOCH_STALE',
      );

      // New worker can cleanly claimStep under incremented epoch and submit_result!
      const newClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newWorker.result.principalId,
        stepId: step.stepId,
        leaseTtlMs: 60_000,
        idempotencyKey: 'hf-new-claim',
      });
      expect(newClaim.result.fencingEpoch).toBe(3);
      expect(newClaim.result.attemptNo).toBe(2);
      expect(newClaim.result.stepStatus).toBe('RUNNING');

      const newSubmit = await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newWorker.result.principalId,
        taskId: createdTask.result.taskId,
        stepId: step.stepId,
        runId: newClaim.result.runId,
        leaseId: newClaim.result.leaseId,
        fencingEpoch: newClaim.result.fencingEpoch,
        kind: 'submit_result',
        output: { completedBy: 'newWorker' },
        idempotencyKey: 'hf-new-submit',
      });
      expect(newSubmit.result.kind).toBe('submit_result');
      if (newSubmit.result.kind !== 'submit_result') {
        throw new Error(`Expected submit_result, got ${newSubmit.result.kind}`);
      }
      expect(newSubmit.result.stepStatus).toBe('VERIFYING');
    });
  });

  it('handles rejectHandoff, expireDueHandoffs, task-version CAS mismatch, and founder forcedTakeover without any ownerless window', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Handoff Edge Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-hf-edge',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-hf-edge',
      });
      const { media, engineering } = bp.result.orgs;

      const ownerA = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hfe-a',
        kind: 'agent',
        name: 'Owner-A',
        orgId: media.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });
      const ownerB = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hfe-b',
        kind: 'agent',
        name: 'Owner-B',
        orgId: engineering.id,
        permissions: ['org.request.route', 'view.query'],
      });
      const ownerC = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hfe-c',
        kind: 'agent',
        name: 'Owner-C',
        orgId: engineering.id,
        permissions: ['org.request.route', 'view.query'],
      });
      const nonFounderBystander = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hfe-bystander',
        kind: 'agent',
        name: 'Bystander',
        orgId: media.id,
        permissions: ['org.request.route', 'view.query'],
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        orgId: media.id,
        title: 'Reject/Expire Handoff Task',
        steps: [{ stepKey: 's1', title: 'Work' }],
        idempotencyKey: 'hfe-task-1',
      });

      // 1. Reject flow: PROPOSED -> REJECTED leaves ownerA accountable and permits fresh handoff.
      const h1 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        taskId: createdTask.result.taskId,
        newOwnerId: ownerB.result.principalId,
        packageRef: 'pkg://1',
        packagePayload: { v: 1 },
        idempotencyKey: 'hfe-prep-1',
      });
      const h1Rejected = await rejectHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerB.result.principalId,
        handoffId: h1.result.handoffId,
        reason: 'insufficient capacity',
        idempotencyKey: 'hfe-rej-1',
      });
      expect(h1Rejected.result.state).toBe('REJECTED');

      const ownerCheck1 = await pool.query<{ owner_principal_id: string | null; created_by_principal_id: string }>(
        'SELECT owner_principal_id, created_by_principal_id FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, createdTask.result.taskId],
      );
      expect(
        ownerCheck1.rows[0]?.owner_principal_id ?? ownerCheck1.rows[0]?.created_by_principal_id,
      ).toBe(ownerA.result.principalId);

      // 2. Expiry flow: short-TTL PROPOSED handoff cannot be accepted after expiry -> expireDueHandoffs cleans it up.
      const h2 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        taskId: createdTask.result.taskId,
        newOwnerId: ownerB.result.principalId,
        packageRef: 'pkg://2',
        packagePayload: { v: 2 },
        ttlMs: 80,
        idempotencyKey: 'hfe-prep-2',
      });
      await sleepMs(140);

      await expectOpcErrorCode(
        acceptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerB.result.principalId,
          handoffId: h2.result.handoffId,
          acceptanceRef: 'too-late',
          idempotencyKey: 'hfe-acc-late',
        }),
        'INVALID_STATE_TRANSITION',
      );

      const h2Expired = await expireDueHandoffs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hfe-exp-1',
      });
      expect(h2Expired.result.expiredCount).toBe(1);
      expect(h2Expired.result.expiredHandoffIds).toEqual([h2.result.handoffId]);
      expect(h2Expired.result.expired[0]?.state).toBe('EXPIRED');

      // 3. ACCEPTED handoff expiring before commit cannot commit!
      const h3 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        taskId: createdTask.result.taskId,
        newOwnerId: ownerB.result.principalId,
        packageRef: 'pkg://3',
        packagePayload: { v: 3 },
        ttlMs: 250,
        idempotencyKey: 'hfe-prep-3',
      });
      await acceptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerB.result.principalId,
        handoffId: h3.result.handoffId,
        acceptanceRef: 'accepted-before-expiry',
        idempotencyKey: 'hfe-acc-3',
      });
      await sleepMs(300);
      await expectOpcErrorCode(
        commitHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerA.result.principalId,
          handoffId: h3.result.handoffId,
          idempotencyKey: 'hfe-commit-expired',
        }),
        'INVALID_STATE_TRANSITION',
      );
      const h3Expired = await expireDueHandoffs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hfe-exp-2',
      });
      expect(h3Expired.result.expiredCount).toBe(1);

      // 4. Task CAS mismatch guard: task mutated concurrently after prepareHandoff -> commitHandoff fails CONFLICT_CAS.
      const h4 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        taskId: createdTask.result.taskId,
        newOwnerId: ownerB.result.principalId,
        packageRef: 'pkg://4',
        packagePayload: { v: 4 },
        idempotencyKey: 'hfe-prep-4',
      });
      await acceptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerB.result.principalId,
        handoffId: h4.result.handoffId,
        acceptanceRef: 'acc-v4',
        idempotencyKey: 'hfe-acc-4',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        taskId: createdTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: createdTask.result.version,
        idempotencyKey: 'hfe-task-ready',
      });
      await expectOpcErrorCode(
        commitHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerA.result.principalId,
          handoffId: h4.result.handoffId,
          idempotencyKey: 'hfe-commit-cas-stale',
        }),
        'CONFLICT_CAS',
      );
      await rejectHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerA.result.principalId,
        handoffId: h4.result.handoffId,
        reason: 'task mutated concurrently',
        idempotencyKey: 'hfe-rej-4',
      });

      // 5. Founder forcedTakeover requires non-empty takeoverReason and cleanly transfers ownership.
      await expectOpcErrorCode(
        prepareHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: createdTask.result.taskId,
          newOwnerId: ownerB.result.principalId,
          packageRef: 'pkg://5',
          packagePayload: { v: 5 },
          forcedTakeover: true,
          takeoverReason: '   ',
          idempotencyKey: 'hfe-forced-blank',
        }),
        'VALIDATION_ERROR',
      );
      const h5 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: createdTask.result.taskId,
        newOwnerId: ownerB.result.principalId,
        packageRef: 'pkg://5',
        packagePayload: { v: 5 },
        forcedTakeover: true,
        takeoverReason: 'ownerA unresponsive during escalation',
        idempotencyKey: 'hfe-forced-ok',
      });
      await acceptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerB.result.principalId,
        handoffId: h5.result.handoffId,
        acceptanceRef: 'acc-forced',
        idempotencyKey: 'hfe-acc-5',
      });
      const h5Commit = await commitHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        handoffId: h5.result.handoffId,
        idempotencyKey: 'hfe-commit-5',
      });
      expect(h5Commit.result.ownerPrincipalId).toBe(ownerB.result.principalId);

      // Once transferred, ownerA is no longer accountable owner and cannot prepare another handoff.
      await expectOpcErrorCode(
        prepareHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerA.result.principalId,
          taskId: createdTask.result.taskId,
          newOwnerId: seeded.founderPrincipalId,
          packageRef: 'pkg://unauthorized-post-transfer',
          packagePayload: { v: 6 },
          idempotencyKey: 'hfe-prep-post-transfer',
        }),
        'FORBIDDEN',
      );

      // 6. Founder can reject a stalled forcedTakeover handoff (while non-founder third party fails FORBIDDEN),
      // immediately unblocking creation of a fresh handoff to another target owner.
      const h6 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: createdTask.result.taskId,
        newOwnerId: ownerC.result.principalId,
        packageRef: 'pkg://6',
        packagePayload: { v: 6 },
        forcedTakeover: true,
        takeoverReason: 'ownerB stalled during escalation',
        idempotencyKey: 'hfe-forced-stalled',
      });
      await expectOpcErrorCode(
        rejectHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: nonFounderBystander.result.principalId,
          handoffId: h6.result.handoffId,
          reason: 'unauthorized bystander reject',
          idempotencyKey: 'hfe-rej-bystander',
        }),
        'FORBIDDEN',
      );
      const h6Rejected = await rejectHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        handoffId: h6.result.handoffId,
        reason: 'ownerC became unresponsive before accept',
        idempotencyKey: 'hfe-rej-founder',
      });
      expect(h6Rejected.result.state).toBe('REJECTED');

      // Immediately unblocked to prepare fresh handoff without waiting for TTL.
      const h7 = await prepareHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: createdTask.result.taskId,
        newOwnerId: nonFounderBystander.result.principalId,
        packageRef: 'pkg://7',
        packagePayload: { v: 7 },
        forcedTakeover: true,
        takeoverReason: 'rerouting after stalled takeover rejection',
        idempotencyKey: 'hfe-prep-reroute',
      });
      expect(h7.result.state).toBe('PROPOSED');
      expect(h7.result.newOwnerId).toBe(nonFounderBystander.result.principalId);

      const history = await listHandoffs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: createdTask.result.taskId,
      });
      expect(history.result).toHaveLength(7);
    });
  });

  it('Review Focus #3 (FT-12): handles shared consumer subscriptions and concurrent detach without cancelling producer while active consumers remain', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Shared Consumer Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-ft12',
      });
      const foreign = await bootstrapCompany(pool, {
        companyName: 'Foreign FT12 Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-ft12-foreign',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-ft12',
      });
      const { media, engineering, finance } = bp.result.orgs;

      const leadAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ft12-lead',
        kind: 'agent',
        name: 'FT12-Lead',
        orgId: engineering.id,
        permissions: ['org.request.route', 'task.create', 'task.transition', 'view.query'],
      });

      const producer = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        orgId: engineering.id,
        title: 'Shared upstream artifact builder',
        steps: [{ stepKey: 'build', title: 'Build shared artifact' }],
        idempotencyKey: 'ft12-prod',
      });
      const readyProd = await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        taskId: producer.result.taskId,
        targetStatus: 'READY',
        expectedVersion: producer.result.version,
        idempotencyKey: 'ft12-prod-ready',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        taskId: producer.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: readyProd.result.version,
        idempotencyKey: 'ft12-prod-active',
      });

      const consumerA = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        orgId: media.id,
        title: 'Consumer A',
        steps: [{ stepKey: 'consume-a', title: 'Consume A' }],
        idempotencyKey: 'ft12-con-a',
      });
      const consumerB = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        orgId: finance.id,
        title: 'Consumer B',
        steps: [{ stepKey: 'consume-b', title: 'Consume B' }],
        idempotencyKey: 'ft12-con-b',
      });
      const consumerC = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        orgId: engineering.id,
        title: 'Consumer C',
        steps: [{ stepKey: 'consume-c', title: 'Consume C' }],
        idempotencyKey: 'ft12-con-c',
      });

      // Self-subscription & cross-tenant rejected.
      await expectOpcErrorCode(
        subscribeConsumer(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: leadAgent.result.principalId,
          producerTaskId: producer.result.taskId,
          consumerTaskId: producer.result.taskId,
          idempotencyKey: 'sub-self',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        subscribeConsumer(bus, {
          companyId: foreign.companyId,
          actorPrincipalId: foreign.founderPrincipalId,
          producerTaskId: producer.result.taskId,
          consumerTaskId: consumerA.result.taskId,
          idempotencyKey: 'sub-foreign',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Attach ConsumerA and ConsumerB.
      const subA = await subscribeConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        producerTaskId: producer.result.taskId,
        consumerTaskId: consumerA.result.taskId,
        consumerOrgId: media.id,
        idempotencyKey: 'sub-a',
      });
      const subB = await subscribeConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        producerTaskId: producer.result.taskId,
        consumerTaskId: consumerB.result.taskId,
        consumerOrgId: finance.id,
        idempotencyKey: 'sub-b',
      });
      expect(subA.result.state).toBe('ACTIVE');
      expect(subB.result.state).toBe('ACTIVE');

      // Duplicate ACTIVE subscription rejected.
      await expectOpcErrorCode(
        subscribeConsumer(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: leadAgent.result.principalId,
          producerTaskId: producer.result.taskId,
          consumerTaskId: consumerA.result.taskId,
          idempotencyKey: 'sub-a-dup',
        }),
        'CONFLICT_CAS',
      );

      // Concurrent dual-pool detach(ConsumerA) while ConsumerB remains ACTIVE & ConsumerC subscribes concurrently.
      const pool1 = clonePgPool(pool);
      const pool2 = clonePgPool(pool);
      try {
        const bus1 = new CommandBus(pool1);
        const bus2 = new CommandBus(pool2);
        const [detachRes, subCRes] = await Promise.all([
          detachConsumer(bus1, {
            companyId: seeded.companyId,
            actorPrincipalId: leadAgent.result.principalId,
            subscriptionId: subA.result.subscriptionId,
            expectedVersion: 1,
            idempotencyKey: 'detach-a-concurrent',
          }),
          subscribeConsumer(bus2, {
            companyId: seeded.companyId,
            actorPrincipalId: leadAgent.result.principalId,
            producerTaskId: producer.result.taskId,
            consumerTaskId: consumerC.result.taskId,
            consumerOrgId: engineering.id,
            idempotencyKey: 'sub-c-concurrent',
          }),
        ]);

        expect(detachRes.result.state).toBe('DETACHED');
        expect(detachRes.result.remainingActiveConsumers).toBeGreaterThanOrEqual(1);
        expect(detachRes.result.producerCanCancel).toBe(false);
        expect(subCRes.result.state).toBe('ACTIVE');
      } finally {
        await pool1.end();
        await pool2.end();
      }

      // Producer task MUST remain ACTIVE; ConsumerB MUST remain ACTIVE.
      const prodAfterDetachA = await pool.query<{ status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, producer.result.taskId],
      );
      expect(prodAfterDetachA.rows[0]?.status).toBe('ACTIVE');

      const activeSubs = await listConsumerSubscriptions(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        producerTaskId: producer.result.taskId,
        state: 'ACTIVE',
      });
      expect(activeSubs.result).toHaveLength(2);
      expect(activeSubs.result.map((s) => s.consumerTaskId)).toContain(consumerB.result.taskId);
      expect(activeSubs.result.map((s) => s.consumerTaskId)).toContain(consumerC.result.taskId);

      // Satisfy ConsumerC, then detach ConsumerB (last active consumer) -> remainingActiveConsumers === 0, producerCanCancel === true.
      const satisfiedC = await satisfyConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        producerTaskId: producer.result.taskId,
        consumerTaskId: consumerC.result.taskId,
        idempotencyKey: 'satisfy-c',
      });
      expect(satisfiedC.result.state).toBe('SATISFIED');
      expect(satisfiedC.result.remainingActiveConsumers).toBe(1);
      expect(satisfiedC.result.producerCanCancel).toBe(false);

      const detachLast = await detachConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        subscriptionId: subB.result.subscriptionId,
        idempotencyKey: 'detach-b-last',
      });
      expect(detachLast.result.state).toBe('DETACHED');
      expect(detachLast.result.remainingActiveConsumers).toBe(0);
      expect(detachLast.result.producerCanCancel).toBe(true);

      // Producer task still stays ACTIVE until explicitly transitioned/cancelled by caller.
      const prodFinal = await pool.query<{ status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, producer.result.taskId],
      );
      expect(prodFinal.rows[0]?.status).toBe('ACTIVE');

      // Re-subscribing ConsumerA after DETACHED is allowed by partial unique index.
      const resubA = await subscribeConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        producerTaskId: producer.result.taskId,
        consumerTaskId: consumerA.result.taskId,
        consumerOrgId: media.id,
        idempotencyKey: 'resub-a',
      });
      expect(resubA.result.state).toBe('ACTIVE');

      // Re-attach ConsumerB and concurrently detach ConsumerA & ConsumerB over two pools:
      // exactly one sees remainingActiveConsumers=1/producerCanCancel=false, the last sees 0/true.
      const resubB = await subscribeConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: leadAgent.result.principalId,
        producerTaskId: producer.result.taskId,
        consumerTaskId: consumerB.result.taskId,
        consumerOrgId: finance.id,
        idempotencyKey: 'resub-b',
      });
      const pool3 = clonePgPool(pool);
      const pool4 = clonePgPool(pool);
      try {
        const bus3 = new CommandBus(pool3);
        const bus4 = new CommandBus(pool4);
        const [dA, dB] = await Promise.all([
          detachConsumer(bus3, {
            companyId: seeded.companyId,
            actorPrincipalId: leadAgent.result.principalId,
            subscriptionId: resubA.result.subscriptionId,
            idempotencyKey: 'detach-concurrent-a',
          }),
          detachConsumer(bus4, {
            companyId: seeded.companyId,
            actorPrincipalId: leadAgent.result.principalId,
            subscriptionId: resubB.result.subscriptionId,
            idempotencyKey: 'detach-concurrent-b',
          }),
        ]);
        const counts = [dA.result.remainingActiveConsumers, dB.result.remainingActiveConsumers].sort(
          (x, y) => x - y,
        );
        const canCancels = [dA.result.producerCanCancel, dB.result.producerCanCancel].sort();
        expect(counts).toEqual([0, 1]);
        expect(canCancels).toEqual([false, true]);
      } finally {
        await pool3.end();
        await pool4.end();
      }

      const outboxEvents = await pool.query<{ event_type: string }>(
        `SELECT event_type FROM opc.outbox_event WHERE company_id = $1 ORDER BY stream_sequence ASC`,
        [seeded.companyId],
      );
      const eventTypes = outboxEvents.rows.map((r) => r.event_type);
      expect(eventTypes).toContain('org.consumer.subscribed');
      expect(eventTypes).toContain('org.consumer.detached');
      expect(eventTypes).toContain('org.consumer.satisfied');
    });
  });
});
