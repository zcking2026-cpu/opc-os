import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import type {
  ApprovalHistoryItemDto,
  ApprovalHistoryResponse,
  OverviewResponse,
} from '../../apps/server/src/routes.js';
import {
  CommandBus,
  answerClarificationRequest,
  approveAction,
  bootstrapCompany,
  cancelTaskSafe,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  parseTimestampColumn,
  prepareAction,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { microUsd } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

async function getApproveActionAuditIso(
  pool: Parameters<typeof bootstrapCompany>[0],
  companyIdStr: string,
  approvalIdStr: string,
): Promise<string> {
  const res = await pool.query<{ readonly created_at: Date | string }>(
    `SELECT created_at
     FROM opc.audit_log
     WHERE company_id = $1
       AND operation = 'ApproveAction'
       AND decision = 'ALLOW'
       AND target_type = 'approval'
       AND target_id = $2
     ORDER BY created_at ASC
     LIMIT 1`,
    [companyIdStr, approvalIdStr],
  );
  const row = res.rows[0];
  expect(row).toBeDefined();
  return parseTimestampColumn(row!.created_at, 'audit_log.created_at').iso;
}

describe('UX-011: PG16-backed GET /api/approvals/history API', () => {
  it('enforces 401 auth (missing/invalid/revoked token), 403 missing view.query, 400 strict query validation, and writes QueryAuthorizedView audit logs', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const co = await bootstrapCompany(pool, {
        companyName: 'History Auth Co',
        founderName: 'Auth Founder',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 4, maxQueued: 8, maxWaitMs: 5_000 },
        idempotencyKey: `boot-auth:${randomUUID()}`,
      });

      const noViewPrincipal = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `no-view:${randomUUID()}`,
        kind: 'human',
        name: 'No View Human',
        orgId: co.rootOrgId,
        permissions: ['task.create'],
        issueApiToken: true,
      });

      const revocableViewer = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `revocable-viewer:${randomUUID()}`,
        kind: 'human',
        name: 'Revocable Viewer',
        orgId: co.rootOrgId,
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const revocableToken = revocableViewer.result.apiToken!;

      const app = createOpcServer({ pool, bus });
      try {
        // 1) Missing bearer token -> 401
        const missingAuth = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
        });
        expect(missingAuth.statusCode).toBe(401);
        expect(missingAuth.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

        // 2) Invalid bearer token -> 401
        const invalidAuth = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: 'Bearer opc_tok_deadbeef_invalid' },
        });
        expect(invalidAuth.statusCode).toBe(401);
        expect(invalidAuth.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

        // 3) Revoked bearer token -> 401
        const tokenHash = createHash('sha256').update(revocableToken, 'utf8').digest('hex');
        await pool.query(
          `UPDATE opc.api_token
           SET revoked_at = clock_timestamp()
           WHERE company_id = $1 AND token_hash = $2`,
          [co.companyId, tokenHash],
        );
        const revokedAuth = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${revocableToken}` },
        });
        expect(revokedAuth.statusCode).toBe(401);
        expect(revokedAuth.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

        // 4) Authenticated principal without view.query -> 403 FORBIDDEN
        const forbiddenRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${noViewPrincipal.result.apiToken!}` },
        });
        expect(forbiddenRes.statusCode).toBe(403);
        expect(forbiddenRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // 5) Query validation errors (.strict(), enum, limit bounds, UUID)
        const unknownParamRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?extra=1',
          headers: { authorization: `Bearer ${co.founderToken!}` },
        });
        expect(unknownParamRes.statusCode).toBe(400);
        expect(unknownParamRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const badCategoryRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?category=invalid',
          headers: { authorization: `Bearer ${co.founderToken!}` },
        });
        expect(badCategoryRes.statusCode).toBe(400);

        const badLimitZeroRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?limit=0',
          headers: { authorization: `Bearer ${co.founderToken!}` },
        });
        expect(badLimitZeroRes.statusCode).toBe(400);

        const badLimitOverRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?limit=101',
          headers: { authorization: `Bearer ${co.founderToken!}` },
        });
        expect(badLimitOverRes.statusCode).toBe(400);

        const badTaskIdRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?taskId=not-a-uuid',
          headers: { authorization: `Bearer ${co.founderToken!}` },
        });
        expect(badTaskIdRes.statusCode).toBe(400);

        // 6) Valid empty response + audit log entry
        const okRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${co.founderToken!}` },
        });
        expect(okRes.statusCode).toBe(200);
        expect(okRes.json()).toEqual({
          items: [],
          counts: { action: 0, verification: 0, clarification: 0, total: 0 },
        });

        const auditRes = await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*) AS cnt
           FROM opc.audit_log
           WHERE company_id = $1
             AND principal_id = $2
             AND operation = 'QueryAuthorizedView'
             AND decision = 'ALLOW'
             AND target_type = 'approval'`,
          [co.companyId, co.founderPrincipalId],
        );
        expect(Number(auditRes.rows[0]?.cnt ?? 0)).toBeGreaterThanOrEqual(1);
      } finally {
        await app.close();
      }
    });
  });

  it('returns truthful PG16 approval, verification, and clarification history with exact lifecycle semantics, cross-tenant isolation, filters, ordering, and destination sanitization', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);

      const coA = await bootstrapCompany(pool, {
        companyName: 'History Tenant Alpha',
        founderName: 'Bob Founder',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 10_000 },
        idempotencyKey: `boot-hist-a:${randomUUID()}`,
      });
      const coB = await bootstrapCompany(pool, {
        companyName: 'History Tenant Beta',
        founderName: 'Other Tenant CEO',
        capMicroUsd: microUsd(100_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 6, maxQueued: 12, maxWaitMs: 10_000 },
        idempotencyKey: `boot-hist-b:${randomUUID()}`,
      });

      // Principals in Company A
      const workerA = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `worker-a:${randomUUID()}`,
        kind: 'service',
        name: 'Worker Service A',
        orgId: coA.rootOrgId,
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'view.query',
        ],
      });
      const approverA = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `approver-a:${randomUUID()}`,
        kind: 'human',
        name: 'Alice Approver',
        orgId: coA.rootOrgId,
        permissions: ['view.query', 'action.approve'],
        issueApiToken: true,
      });
      const verifierA = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `verifier-a:${randomUUID()}`,
        kind: 'human',
        name: 'Clara Verifier',
        orgId: coA.rootOrgId,
        permissions: ['view.query', 'step.verify'],
        issueApiToken: true,
      });

      // Principals in Company B
      const workerB = await createPrincipal(bus, {
        companyId: coB.companyId,
        actorPrincipalId: coB.founderPrincipalId,
        idempotencyKey: `worker-b:${randomUUID()}`,
        kind: 'service',
        name: 'Worker Service B',
        orgId: coB.rootOrgId,
        permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'action.commit'],
      });

      // -----------------------------------------------------------------------
      // Task A1: Action approvals (active, exhausted, approved-then-expired,
      //          unapproved-expired, active-pending [excluded]) + verifications
      //          (PASS, RETRY, FAIL, PENDING [excluded]) + clarifications
      //          (ANSWERED, EXPIRED, OPEN [excluded])
      // -----------------------------------------------------------------------
      const taskA1 = await createTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-a1:${randomUUID()}`,
        title: 'Alpha Q4 Launch Operations',
        goal: 'Execute audited external actions, verifications, and clarifications',
        steps: [
          { stepKey: 'act-main', title: 'External Webhook & Billing Dispatch', executionTier: 'T2' },
          { stepKey: 'ver-pass', title: 'Draft Financial Report', executionTier: 'T1' },
          { stepKey: 'ver-retry-fail', title: 'Draft Compliance Memo', executionTier: 'T1' },
          { stepKey: 'ver-pending', title: 'Pending Review Step', executionTier: 'T1' },
          { stepKey: 'clar-answered', title: 'Confirm Pricing Tier', executionTier: 'T1' },
          { stepKey: 'clar-expired', title: 'Confirm Legal Signoff', executionTier: 'T1' },
          { stepKey: 'clar-open', title: 'Open Clarification Step', executionTier: 'T1' },
        ],
      });
      await transitionTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-a1-ready:${randomUUID()}`,
        taskId: taskA1.result.taskId,
        expectedVersion: taskA1.result.version,
        targetStatus: 'READY',
      });

      const stepByKeyA1 = new Map(taskA1.result.steps.map((s) => [s.stepKey, s]));
      const stepActMain = stepByKeyA1.get('act-main')!;
      const stepVerPass = stepByKeyA1.get('ver-pass')!;
      const stepVerRetryFail = stepByKeyA1.get('ver-retry-fail')!;
      const stepVerPending = stepByKeyA1.get('ver-pending')!;
      const stepClarAnswered = stepByKeyA1.get('clar-answered')!;
      const stepClarExpired = stepByKeyA1.get('clar-expired')!;
      const stepClarOpen = stepByKeyA1.get('clar-open')!;

      const claimedActMain = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-act-main:${randomUUID()}`,
        stepId: stepActMain.stepId,
      });

      // (A1-1) ACTIVE approved action with sensitive URL query/credentials to verify sanitization
      const prepActive = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-active:${randomUUID()}`,
        taskId: taskA1.result.taskId,
        stepId: stepActMain.stepId,
        runId: claimedActMain.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-active-webhook-1',
        params: {
          url: 'https://admin:topsecret@hooks.partner.example/v1/notify?api_key=sk-secret99999999&token=supersecrettoken123',
          payload: { ok: true },
        },
        estimatedCostMicroUsd: microUsd(250_000n),
        requiresApproval: true,
      });
      // Shift approval.created_at earlier so we prove decidedAt comes from ApproveAction audit log, not created_at
      await pool.query(
        `UPDATE opc.approval
         SET created_at = clock_timestamp() - interval '2 hours'
         WHERE company_id = $1 AND id = $2`,
        [coA.companyId, prepActive.result.approvalId!],
      );
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: approverA.result.principalId,
        idempotencyKey: `appr-active:${randomUUID()}`,
        approvalId: prepActive.result.approvalId!,
        expectedParamsHash: prepActive.result.paramsHash,
        reason: 'Verified webhook destination and payload',
      });
      const activeApproveAuditIso = await getApproveActionAuditIso(
        pool,
        coA.companyId,
        prepActive.result.approvalId!,
      );

      // (A1-2) EXHAUSTED approved action (approved -> committed -> status=EXHAUSTED, remaining=0)
      const prepExhausted = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-exhausted:${randomUUID()}`,
        taskId: taskA1.result.taskId,
        stepId: stepActMain.stepId,
        runId: claimedActMain.result.runId,
        capabilityRef: 'payment.charge',
        businessKey: 'bk-exhausted-pay-1',
        params: {
          targetRef: 'sk-live-secret-abcdef123456',
          amountUsd: 12,
        },
        estimatedCostMicroUsd: microUsd(1_500_000n),
        requiresApproval: true,
        requestedUses: 1,
      });
      await pool.query(
        `UPDATE opc.approval
         SET created_at = clock_timestamp() - interval '3 hours'
         WHERE company_id = $1 AND id = $2`,
        [coA.companyId, prepExhausted.result.approvalId!],
      );
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: approverA.result.principalId,
        idempotencyKey: `appr-exhausted:${randomUUID()}`,
        approvalId: prepExhausted.result.approvalId!,
        expectedParamsHash: prepExhausted.result.paramsHash,
        reason: 'One-time billing settlement approved',
      });
      const exhaustedApproveAuditIso = await getApproveActionAuditIso(
        pool,
        coA.companyId,
        prepExhausted.result.approvalId!,
      );
      // Wait briefly so commitAction updated_at is strictly later than ApproveAction audit created_at
      await new Promise((r) => setTimeout(r, 120));
      const committed = await commitAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `commit-exhausted:${randomUUID()}`,
        actionIntentId: prepExhausted.result.actionIntentId,
        leaseId: claimedActMain.result.leaseId,
        fencingEpoch: claimedActMain.result.fencingEpoch,
        approvalId: prepExhausted.result.approvalId!,
      });
      expect(committed.result.approvalStatus).toBe('EXHAUSTED');

      // (A1-3) Approved grant whose expires_at is now in the past (status='ACTIVE' AND expires_at < now())
      const prepApprovedExpired = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-appr-exp:${randomUUID()}`,
        taskId: taskA1.result.taskId,
        stepId: stepActMain.stepId,
        runId: claimedActMain.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-approved-expired-1',
        params: { recipient: 'finance@partner.example', subject: 'Invoice Copy' },
        estimatedCostMicroUsd: microUsd(50_000n),
        requiresApproval: true,
      });
      await pool.query(
        `UPDATE opc.approval
         SET created_at = clock_timestamp() - interval '4 hours'
         WHERE company_id = $1 AND id = $2`,
        [coA.companyId, prepApprovedExpired.result.approvalId!],
      );
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: approverA.result.principalId,
        idempotencyKey: `appr-exp:${randomUUID()}`,
        approvalId: prepApprovedExpired.result.approvalId!,
        expectedParamsHash: prepApprovedExpired.result.paramsHash,
        reason: 'Approved email window',
      });
      const approvedExpiredAuditIso = await getApproveActionAuditIso(
        pool,
        coA.companyId,
        prepApprovedExpired.result.approvalId!,
      );
      await pool.query(
        `UPDATE opc.approval
         SET expires_at = clock_timestamp() - interval '15 minutes'
         WHERE company_id = $1 AND id = $2`,
        [coA.companyId, prepApprovedExpired.result.approvalId!],
      );

      // (A1-4) Unapproved time-expired PENDING request (status='PENDING' AND expires_at < now())
      const prepExpiredUnapproved = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-unappr-exp:${randomUUID()}`,
        taskId: taskA1.result.taskId,
        stepId: stepActMain.stepId,
        runId: claimedActMain.result.runId,
        capabilityRef: 'publish.post',
        businessKey: 'bk-unapproved-expired-1',
        params: { targetRef: 'https://blog.partner.example/releases' },
        estimatedCostMicroUsd: microUsd(10_000n),
        requiresApproval: true,
      });
      const expiredUnapprovedRes = await pool.query<{ readonly expires_at: Date | string }>(
        `UPDATE opc.approval
         SET expires_at = clock_timestamp() - interval '20 minutes',
             reason = 'Timed out before human review'
         WHERE company_id = $1 AND id = $2
         RETURNING expires_at`,
        [coA.companyId, prepExpiredUnapproved.result.approvalId!],
      );
      const expiredUnapprovedAtIso = parseTimestampColumn(
        expiredUnapprovedRes.rows[0]!.expires_at,
        'approval.expires_at',
      ).iso;

      // (A1-5) Active non-expired PENDING approval -> MUST NOT appear in history!
      const prepStillPending = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-still-pending:${randomUUID()}`,
        taskId: taskA1.result.taskId,
        stepId: stepActMain.stepId,
        runId: claimedActMain.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-still-pending-1',
        params: { url: 'https://pending.partner.example/hook' },
        estimatedCostMicroUsd: microUsd(5_000n),
        requiresApproval: true,
        approvalExpiresInMs: 60 * 60 * 1000,
      });

      // Verifications on Task A1:
      // (V1) PASS
      const claimedVerPass = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-ver-pass:${randomUUID()}`,
        stepId: stepVerPass.stepId,
      });
      const subPass = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `sub-ver-pass:${randomUUID()}`,
        stepId: stepVerPass.stepId,
        runId: claimedVerPass.result.runId,
        leaseId: claimedVerPass.result.leaseId,
        fencingEpoch: claimedVerPass.result.fencingEpoch,
        output: { summary: 'Q4 revenue report ready' },
      });
      expect(subPass.result.kind).toBe('submit_result');
      const passStepResultId =
        subPass.result.kind === 'submit_result' ? subPass.result.stepResultId : '';
      const verifiedPass = await verifyStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: verifierA.result.principalId,
        idempotencyKey: `verify-pass:${randomUUID()}`,
        stepId: stepVerPass.stepId,
        verdict: 'PASS',
        evidenceRef: 'evidence://q4-pass',
        notes: 'Numbers reconcile with ledger',
        expectedResultId: passStepResultId,
      });

      // (V2) RETRY then (V3) FAIL on stepVerRetryFail
      const claimedVerRetry = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-ver-retry:${randomUUID()}`,
        stepId: stepVerRetryFail.stepId,
      });
      const subRetry = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `sub-ver-retry:${randomUUID()}`,
        stepId: stepVerRetryFail.stepId,
        runId: claimedVerRetry.result.runId,
        leaseId: claimedVerRetry.result.leaseId,
        fencingEpoch: claimedVerRetry.result.fencingEpoch,
        output: { draft: 1 },
      });
      const retryStepResultId =
        subRetry.result.kind === 'submit_result' ? subRetry.result.stepResultId : '';
      const verifiedRetry = await verifyStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: verifierA.result.principalId,
        idempotencyKey: `verify-retry:${randomUUID()}`,
        stepId: stepVerRetryFail.stepId,
        verdict: 'RETRY',
        evidenceRef: 'evidence://q4-retry',
        notes: 'Missing regional tax appendix',
        expectedResultId: retryStepResultId,
      });

      const claimedVerFail = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-ver-fail:${randomUUID()}`,
        stepId: stepVerRetryFail.stepId,
      });
      const subFail = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `sub-ver-fail:${randomUUID()}`,
        stepId: stepVerRetryFail.stepId,
        runId: claimedVerFail.result.runId,
        leaseId: claimedVerFail.result.leaseId,
        fencingEpoch: claimedVerFail.result.fencingEpoch,
        output: { draft: 2 },
      });
      const failStepResultId =
        subFail.result.kind === 'submit_result' ? subFail.result.stepResultId : '';
      const verifiedFail = await verifyStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: verifierA.result.principalId,
        idempotencyKey: `verify-fail:${randomUUID()}`,
        stepId: stepVerRetryFail.stepId,
        verdict: 'FAIL',
        evidenceRef: 'evidence://q4-fail',
        notes: 'Still violates compliance policy',
        expectedResultId: failStepResultId,
      });

      // (V4) PENDING step_result -> MUST NOT appear in history!
      const claimedVerPending = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-ver-pending:${randomUUID()}`,
        stepId: stepVerPending.stepId,
      });
      const subPending = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `sub-ver-pending:${randomUUID()}`,
        stepId: stepVerPending.stepId,
        runId: claimedVerPending.result.runId,
        leaseId: claimedVerPending.result.leaseId,
        fencingEpoch: claimedVerPending.result.fencingEpoch,
        output: { draft: 'awaiting human review' },
      });
      const pendingStepResultId =
        subPending.result.kind === 'submit_result' ? subPending.result.stepResultId : '';

      // Clarifications on Task A1:
      // (C1) ANSWERED clarification
      const claimedClarAns = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-clar-ans:${randomUUID()}`,
        stepId: stepClarAnswered.stepId,
      });
      const reqClarAns = await submitStepOutcome(bus, {
        kind: 'request_clarification',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `req-clar-ans:${randomUUID()}`,
        stepId: stepClarAnswered.stepId,
        runId: claimedClarAns.result.runId,
        leaseId: claimedClarAns.result.leaseId,
        fencingEpoch: claimedClarAns.result.fencingEpoch,
        anchorId: claimedClarAns.result.anchorId,
        anchorSequence: claimedClarAns.result.anchorSequence,
        question: 'Which annual discount tier should we apply to enterprise contracts?',
        rationale: 'Need founder confirmation before generating quote table',
      });
      expect(reqClarAns.result.kind).toBe('request_clarification');
      const answeredClarId =
        reqClarAns.result.kind === 'request_clarification'
          ? reqClarAns.result.clarificationId
          : '';
      const answeredClar = await answerClarificationRequest(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `ans-clar:${randomUUID()}`,
        clarificationId: answeredClarId,
        answerText: 'Apply 15% annual discount for contracts above $20k.',
      });

      // (C2) EXPIRED clarification
      const claimedClarExp = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-clar-exp:${randomUUID()}`,
        stepId: stepClarExpired.stepId,
      });
      const reqClarExp = await submitStepOutcome(bus, {
        kind: 'request_clarification',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `req-clar-exp:${randomUUID()}`,
        stepId: stepClarExpired.stepId,
        runId: claimedClarExp.result.runId,
        leaseId: claimedClarExp.result.leaseId,
        fencingEpoch: claimedClarExp.result.fencingEpoch,
        anchorId: claimedClarExp.result.anchorId,
        anchorSequence: claimedClarExp.result.anchorSequence,
        question: 'Should we wait for external counsel signoff?',
        rationale: 'Optional legal hold check',
      });
      const expiredClarId =
        reqClarExp.result.kind === 'request_clarification'
          ? reqClarExp.result.clarificationId
          : '';
      await pool.query(
        `UPDATE opc.clarification_request
         SET status = 'EXPIRED'
         WHERE company_id = $1 AND id = $2`,
        [coA.companyId, expiredClarId],
      );

      // (C3) OPEN clarification -> MUST NOT appear in history!
      const claimedClarOpen = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-clar-open:${randomUUID()}`,
        stepId: stepClarOpen.stepId,
      });
      const reqClarOpen = await submitStepOutcome(bus, {
        kind: 'request_clarification',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `req-clar-open:${randomUUID()}`,
        stepId: stepClarOpen.stepId,
        runId: claimedClarOpen.result.runId,
        leaseId: claimedClarOpen.result.leaseId,
        fencingEpoch: claimedClarOpen.result.fencingEpoch,
        anchorId: claimedClarOpen.result.anchorId,
        anchorSequence: claimedClarOpen.result.anchorSequence,
        question: 'Still waiting for founder answer',
        rationale: 'Active open question',
      });
      const openClarId =
        reqClarOpen.result.kind === 'request_clarification'
          ? reqClarOpen.result.clarificationId
          : '';

      // -----------------------------------------------------------------------
      // Task A2: Revoked approvals (approved-then-revoked + pending-then-revoked)
      //          + CANCELLED clarification via real cancelTaskSafe!
      // -----------------------------------------------------------------------
      const taskA2 = await createTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-a2:${randomUUID()}`,
        title: 'Alpha Cancelled Campaign',
        goal: 'Test revocation of approved/pending actions and cancelled clarification',
        steps: [
          { stepKey: 'rev-actions', title: 'Campaign External Actions', executionTier: 'T2' },
          { stepKey: 'clar-cancel', title: 'Campaign Budget Clarification', executionTier: 'T1' },
        ],
      });
      const taskA2Ready = await transitionTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-a2-ready:${randomUUID()}`,
        taskId: taskA2.result.taskId,
        expectedVersion: taskA2.result.version,
        targetStatus: 'READY',
      });

      const stepRevActions = taskA2.result.steps.find((s) => s.stepKey === 'rev-actions')!;
      const stepClarCancel = taskA2.result.steps.find((s) => s.stepKey === 'clar-cancel')!;

      const claimedRevActions = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-rev-actions:${randomUUID()}`,
        stepId: stepRevActions.stepId,
      });

      // (A2-1) Approved first by Alice Approver, then revoked by Bob Founder via cancelTaskSafe
      const prepRevokedAfterApprove = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-rev-after-appr:${randomUUID()}`,
        taskId: taskA2.result.taskId,
        stepId: stepRevActions.stepId,
        runId: claimedRevActions.result.runId,
        capabilityRef: 'publish.deploy',
        businessKey: 'bk-revoked-after-approve-1',
        params: { targetRef: 'https://cdn.partner.example/campaign' },
        estimatedCostMicroUsd: microUsd(500_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: approverA.result.principalId,
        idempotencyKey: `appr-before-rev:${randomUUID()}`,
        approvalId: prepRevokedAfterApprove.result.approvalId!,
        expectedParamsHash: prepRevokedAfterApprove.result.paramsHash,
        reason: 'Initial approval before scope change',
      });
      const revokedAfterApproveAuditIso = await getApproveActionAuditIso(
        pool,
        coA.companyId,
        prepRevokedAfterApprove.result.approvalId!,
      );

      // (A2-2) Pending approval revoked before approval via cancelTaskSafe
      const prepRevokedUnapproved = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-rev-unappr:${randomUUID()}`,
        taskId: taskA2.result.taskId,
        stepId: stepRevActions.stepId,
        runId: claimedRevActions.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-revoked-unapproved-1',
        params: { recipient: 'promo@partner.example' },
        estimatedCostMicroUsd: microUsd(20_000n),
        requiresApproval: true,
      });

      // (C4) Clarification cancelled via cancelTaskSafe
      const claimedClarCancel = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-clar-cancel:${randomUUID()}`,
        stepId: stepClarCancel.stepId,
      });
      const reqClarCancel = await submitStepOutcome(bus, {
        kind: 'request_clarification',
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `req-clar-cancel:${randomUUID()}`,
        stepId: stepClarCancel.stepId,
        runId: claimedClarCancel.result.runId,
        leaseId: claimedClarCancel.result.leaseId,
        fencingEpoch: claimedClarCancel.result.fencingEpoch,
        anchorId: claimedClarCancel.result.anchorId,
        anchorSequence: claimedClarCancel.result.anchorSequence,
        question: 'Confirm ad channel split before launch?',
        rationale: 'Budget split confirmation',
      });
      const cancelledClarId =
        reqClarCancel.result.kind === 'request_clarification'
          ? reqClarCancel.result.clarificationId
          : '';

      // Read current task A2 version (mutations above may have incremented version)
      const taskA2VersionRow = await pool.query<{ readonly version: string }>(
        `SELECT version FROM opc.task WHERE company_id = $1 AND id = $2`,
        [coA.companyId, taskA2.result.taskId],
      );
      const taskA2Version = Number(taskA2VersionRow.rows[0]?.version ?? taskA2Ready.result.version);

      await new Promise((r) => setTimeout(r, 120));
      await cancelTaskSafe(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `cancel-a2:${randomUUID()}`,
        taskId: taskA2.result.taskId,
        expectedVersion: taskA2Version,
        reason: 'Campaign postponed by founder',
      });

      const revokedAtRow = await pool.query<{ readonly revoked_at: Date | string }>(
        `SELECT revoked_at FROM opc.approval WHERE company_id = $1 AND id = $2`,
        [coA.companyId, prepRevokedAfterApprove.result.approvalId!],
      );
      const revokedAfterApproveAtIso = parseTimestampColumn(
        revokedAtRow.rows[0]!.revoked_at,
        'approval.revoked_at',
      ).iso;

      // -----------------------------------------------------------------------
      // Company B data: prove strict cross-tenant isolation in BOTH directions
      // -----------------------------------------------------------------------
      const taskB1 = await createTask(bus, {
        companyId: coB.companyId,
        actorPrincipalId: coB.founderPrincipalId,
        idempotencyKey: `task-b1:${randomUUID()}`,
        title: 'Beta Confidential Ops',
        goal: 'Tenant B secret activity',
        steps: [
          { stepKey: 'b-step-1', title: 'Beta Action Step', executionTier: 'T2' },
          { stepKey: 'b-step-2', title: 'Beta Verification Step', executionTier: 'T1' },
          { stepKey: 'b-step-3', title: 'Beta Clarification Step', executionTier: 'T1' },
        ],
      });
      await transitionTask(bus, {
        companyId: coB.companyId,
        actorPrincipalId: coB.founderPrincipalId,
        idempotencyKey: `task-b1-ready:${randomUUID()}`,
        taskId: taskB1.result.taskId,
        expectedVersion: taskB1.result.version,
        targetStatus: 'READY',
      });
      const stepB1 = taskB1.result.steps.find((s) => s.stepKey === 'b-step-1')!;
      const stepB2 = taskB1.result.steps.find((s) => s.stepKey === 'b-step-2')!;
      const stepB3 = taskB1.result.steps.find((s) => s.stepKey === 'b-step-3')!;

      const claimedB1 = await claimStep(bus, {
        companyId: coB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: `claim-b1:${randomUUID()}`,
        stepId: stepB1.stepId,
      });
      const prepB = await prepareAction(bus, {
        companyId: coB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: `prep-b:${randomUUID()}`,
        taskId: taskB1.result.taskId,
        stepId: stepB1.stepId,
        runId: claimedB1.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-beta-secret-1',
        params: { url: 'https://secret.beta.example/hook' },
        estimatedCostMicroUsd: microUsd(100_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: coB.companyId,
        actorPrincipalId: coB.founderPrincipalId,
        idempotencyKey: `appr-b:${randomUUID()}`,
        approvalId: prepB.result.approvalId!,
        expectedParamsHash: prepB.result.paramsHash,
        reason: 'Beta internal approval',
      });

      const claimedB2 = await claimStep(bus, {
        companyId: coB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: `claim-b2:${randomUUID()}`,
        stepId: stepB2.stepId,
      });
      const subB2 = await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: coB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: `sub-b2:${randomUUID()}`,
        stepId: stepB2.stepId,
        runId: claimedB2.result.runId,
        leaseId: claimedB2.result.leaseId,
        fencingEpoch: claimedB2.result.fencingEpoch,
        output: { confidential: true },
      });
      await verifyStep(bus, {
        companyId: coB.companyId,
        actorPrincipalId: coB.founderPrincipalId,
        idempotencyKey: `ver-b2:${randomUUID()}`,
        stepId: stepB2.stepId,
        verdict: 'PASS',
        evidenceRef: 'evidence://beta-pass',
        notes: 'Beta verified',
        expectedResultId: subB2.result.kind === 'submit_result' ? subB2.result.stepResultId : '',
      });

      const claimedB3 = await claimStep(bus, {
        companyId: coB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: `claim-b3:${randomUUID()}`,
        stepId: stepB3.stepId,
      });
      const reqClarB3 = await submitStepOutcome(bus, {
        kind: 'request_clarification',
        companyId: coB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: `req-clar-b3:${randomUUID()}`,
        stepId: stepB3.stepId,
        runId: claimedB3.result.runId,
        leaseId: claimedB3.result.leaseId,
        fencingEpoch: claimedB3.result.fencingEpoch,
        anchorId: claimedB3.result.anchorId,
        anchorSequence: claimedB3.result.anchorSequence,
        question: 'Beta private question?',
        rationale: 'Beta clarification',
      });
      const clarB3Id =
        reqClarB3.result.kind === 'request_clarification'
          ? reqClarB3.result.clarificationId
          : '';
      await answerClarificationRequest(bus, {
        companyId: coB.companyId,
        actorPrincipalId: coB.founderPrincipalId,
        idempotencyKey: `ans-clar-b3:${randomUUID()}`,
        clarificationId: clarB3Id,
        answerText: 'Beta private answer',
      });

      // -----------------------------------------------------------------------
      // Query API and assert every contract requirement!
      // -----------------------------------------------------------------------
      const app = createOpcServer({ pool, bus });
      try {
        // 1. Full history for Company A
        const allResA = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${coA.founderToken!}` },
        });
        expect(allResA.statusCode).toBe(200);
        const bodyA = allResA.json<ApprovalHistoryResponse>();

        // Expected counts in Company A:
        // actions: active(1) + exhausted(1) + approvedExpired(1) + expiredUnapproved(1) + revokedAfterApprove(1) + revokedUnapproved(1) = 6
        //   (stillPending excluded!)
        // verifications: PASS(1) + RETRY(1) + FAIL(1) = 3
        //   (pendingStepResult excluded!)
        // clarifications: ANSWERED(1) + EXPIRED(1) + CANCELLED(1) = 3
        //   (openClar excluded!)
        expect(bodyA.counts).toEqual({
          action: 6,
          verification: 3,
          clarification: 3,
          total: 12,
        });
        expect(bodyA.items).toHaveLength(12);

        const byIdA = new Map<string, ApprovalHistoryItemDto>(
          bodyA.items.map((item) => [item.id, item]),
        );

        // Verify excluded pending/open records are NOT in history
        expect(byIdA.has(prepStillPending.result.approvalId!)).toBe(false);
        expect(byIdA.has(pendingStepResultId)).toBe(false);
        expect(byIdA.has(openClarId)).toBe(false);

        // Verify zero Company B items leaked into Company A
        expect(byIdA.has(prepB.result.approvalId!)).toBe(false);
        expect(byIdA.has(clarB3Id)).toBe(false);
        expect(bodyA.items.some((item) => item.taskId === taskB1.result.taskId)).toBe(false);

        // Assert descending ordering by Date.parse(decidedAt ?? recordedAt) DESC, tie-break id DESC
        for (let i = 1; i < bodyA.items.length; i += 1) {
          const prev = bodyA.items[i - 1]!;
          const curr = bodyA.items[i]!;
          const prevTs = Date.parse(prev.decidedAt ?? prev.recordedAt);
          const currTs = Date.parse(curr.decidedAt ?? curr.recordedAt);
          expect(prevTs >= currTs).toBe(true);
          if (prevTs === currTs) {
            expect(prev.id > curr.id).toBe(true);
          }
        }

        // --- Action 1: ACTIVE approved + URL credential/query sanitization ---
        const itemActive = byIdA.get(prepActive.result.approvalId!)!;
        expect(itemActive).toBeDefined();
        expect(itemActive).toMatchObject({
          id: prepActive.result.approvalId!,
          category: 'action',
          taskId: taskA1.result.taskId,
          taskTitle: 'Alpha Q4 Launch Operations',
          stepId: stepActMain.stepId,
          stepTitle: 'External Webhook & Billing Dispatch',
          decisionOutcome: 'APPROVED',
          effectiveLifecycleStatus: 'ACTIVE',
          actorPrincipalId: approverA.result.principalId,
          actorName: 'Alice Approver',
          decidedAt: activeApproveAuditIso,
          approvedAt: activeApproveAuditIso,
          approverName: 'Alice Approver',
          notes: 'Verified webhook destination and payload',
          estimatedCostMicroUsd: '250000',
          capabilityRef: 'webhook.notify',
          targetRef: 'hooks.partner.example',
          title: '调用外部服务接口（对象：hooks.partner.example，预算上限约 $0.25）',
          summary: '调用外部服务接口（对象：hooks.partner.example，预算上限约 $0.25）',
        });
        expect(itemActive.decidedAt).not.toBe(itemActive.recordedAt);
        // Must NEVER leak credentials, query tokens, or API keys anywhere in item fields
        const activeSerialized = JSON.stringify(itemActive);
        expect(activeSerialized).not.toContain('topsecret');
        expect(activeSerialized).not.toContain('sk-secret99999999');
        expect(activeSerialized).not.toContain('supersecrettoken123');
        expect(activeSerialized).not.toContain('api_key=');

        // --- Action 2: EXHAUSTED approved (preserves ApproveAction decidedAt + secret targetRef redacted) ---
        const itemExhausted = byIdA.get(prepExhausted.result.approvalId!)!;
        expect(itemExhausted).toBeDefined();
        expect(itemExhausted).toMatchObject({
          category: 'action',
          decisionOutcome: 'APPROVED',
          effectiveLifecycleStatus: 'EXHAUSTED',
          actorPrincipalId: approverA.result.principalId,
          actorName: 'Alice Approver',
          decidedAt: exhaustedApproveAuditIso,
          approvedAt: exhaustedApproveAuditIso,
          approverName: 'Alice Approver',
          notes: 'One-time billing settlement approved',
          estimatedCostMicroUsd: '1500000',
          capabilityRef: 'payment.charge',
          targetRef: '[redacted-destination]',
          title: '执行外部资金或账单操作（对象：[redacted-destination]，预算上限约 $1.50）',
          summary: '执行外部资金或账单操作（对象：[redacted-destination]，预算上限约 $1.50）',
        });
        expect(JSON.stringify(itemExhausted)).not.toContain('sk-live-secret-abcdef123456');

        // --- Action 3: Approved grant whose expires_at is in the past ---
        const itemApprovedExpired = byIdA.get(prepApprovedExpired.result.approvalId!)!;
        expect(itemApprovedExpired).toBeDefined();
        expect(itemApprovedExpired).toMatchObject({
          category: 'action',
          decisionOutcome: 'APPROVED',
          effectiveLifecycleStatus: 'EXPIRED',
          actorPrincipalId: approverA.result.principalId,
          actorName: 'Alice Approver',
          decidedAt: approvedExpiredAuditIso,
          approvedAt: approvedExpiredAuditIso,
          approverName: 'Alice Approver',
          notes: 'Approved email window',
          capabilityRef: 'email.send',
          targetRef: 'finance@partner.example',
          title: '发送外部邮件（主题：Invoice Copy，对象：finance@partner.example，预算上限约 $0.05）',
          summary: '发送外部邮件（主题：Invoice Copy，对象：finance@partner.example，预算上限约 $0.05）',
        });

        // --- Action 4: Unapproved time-expired PENDING request ---
        const itemExpiredUnapproved = byIdA.get(prepExpiredUnapproved.result.approvalId!)!;
        expect(itemExpiredUnapproved).toBeDefined();
        expect(itemExpiredUnapproved).toMatchObject({
          category: 'action',
          decisionOutcome: 'EXPIRED_UNAPPROVED',
          effectiveLifecycleStatus: 'EXPIRED',
          actorPrincipalId: null,
          actorName: null,
          decidedAt: expiredUnapprovedAtIso,
          approvedAt: null,
          approverName: null,
          notes: 'Timed out before human review',
          capabilityRef: 'publish.post',
          targetRef: 'https://blog.partner.example/releases',
          title: '执行外部发布或上线操作（对象：blog.partner.example，预算上限约 $0.01）',
          summary: '执行外部发布或上线操作（对象：blog.partner.example，预算上限约 $0.01）',
        });

        // --- Action 5: Revoked AFTER approval (preserves prior approver + approvedAt) ---
        const itemRevokedAfterAppr = byIdA.get(prepRevokedAfterApprove.result.approvalId!)!;
        expect(itemRevokedAfterAppr).toBeDefined();
        expect(itemRevokedAfterAppr).toMatchObject({
          category: 'action',
          taskId: taskA2.result.taskId,
          taskTitle: 'Alpha Cancelled Campaign',
          decisionOutcome: 'REVOKED',
          effectiveLifecycleStatus: 'REVOKED',
          actorPrincipalId: coA.founderPrincipalId,
          actorName: 'Bob Founder',
          decidedAt: revokedAfterApproveAtIso,
          approvedAt: revokedAfterApproveAuditIso,
          approverName: 'Alice Approver',
          capabilityRef: 'publish.deploy',
        });
        expect(itemRevokedAfterAppr.notes).toContain('Campaign postponed by founder');

        // --- Action 6: Revoked BEFORE approval (approvedAt/approverName null) ---
        const itemRevokedUnappr = byIdA.get(prepRevokedUnapproved.result.approvalId!)!;
        expect(itemRevokedUnappr).toBeDefined();
        expect(itemRevokedUnappr).toMatchObject({
          category: 'action',
          taskId: taskA2.result.taskId,
          decisionOutcome: 'REVOKED',
          effectiveLifecycleStatus: 'REVOKED',
          actorPrincipalId: coA.founderPrincipalId,
          actorName: 'Bob Founder',
          approvedAt: null,
          approverName: null,
        });
        expect(itemRevokedUnappr.decidedAt).not.toBeNull();
        expect(itemRevokedUnappr.notes).toContain('Campaign postponed by founder');

        // --- Verifications: PASS, RETRY, FAIL ---
        const itemVerPass = byIdA.get(passStepResultId)!;
        expect(itemVerPass).toMatchObject({
          id: passStepResultId,
          category: 'verification',
          taskId: taskA1.result.taskId,
          taskTitle: 'Alpha Q4 Launch Operations',
          stepId: stepVerPass.stepId,
          stepTitle: 'Draft Financial Report',
          title: '阶段成果验收：Draft Financial Report',
          decisionOutcome: 'PASS',
          effectiveLifecycleStatus: 'PASS',
          actorPrincipalId: verifierA.result.principalId,
          actorName: 'Clara Verifier',
          decidedAt: verifiedPass.result.verifiedAt,
          notes: 'Numbers reconcile with ledger',
        });
        expect(itemVerPass.approvedAt).toBeUndefined();
        expect(itemVerPass.targetRef).toBeUndefined();

        const itemVerRetry = byIdA.get(retryStepResultId)!;
        expect(itemVerRetry).toMatchObject({
          category: 'verification',
          decisionOutcome: 'RETRY',
          effectiveLifecycleStatus: 'RETRY',
          actorPrincipalId: verifierA.result.principalId,
          actorName: 'Clara Verifier',
          decidedAt: verifiedRetry.result.verifiedAt,
          notes: 'Missing regional tax appendix',
        });

        const itemVerFail = byIdA.get(failStepResultId)!;
        expect(itemVerFail).toMatchObject({
          category: 'verification',
          decisionOutcome: 'FAIL',
          effectiveLifecycleStatus: 'FAIL',
          actorPrincipalId: verifierA.result.principalId,
          actorName: 'Clara Verifier',
          decidedAt: verifiedFail.result.verifiedAt,
          notes: 'Still violates compliance policy',
        });

        // --- Clarifications: ANSWERED, CANCELLED, EXPIRED ---
        const itemClarAnswered = byIdA.get(answeredClarId)!;
        expect(itemClarAnswered).toMatchObject({
          id: answeredClarId,
          category: 'clarification',
          taskId: taskA1.result.taskId,
          taskTitle: 'Alpha Q4 Launch Operations',
          stepId: stepClarAnswered.stepId,
          stepTitle: 'Confirm Pricing Tier',
          title: '任务澄清：Confirm Pricing Tier',
          summary: 'Which annual discount tier should we apply to enterprise contracts?',
          decisionOutcome: 'ANSWERED',
          effectiveLifecycleStatus: 'ANSWERED',
          actorPrincipalId: coA.founderPrincipalId,
          actorName: 'Bob Founder',
          decidedAt: answeredClar.result.answeredAt,
          notes: 'Apply 15% annual discount for contracts above $20k.',
        });

        const itemClarCancelled = byIdA.get(cancelledClarId)!;
        expect(itemClarCancelled).toMatchObject({
          id: cancelledClarId,
          category: 'clarification',
          taskId: taskA2.result.taskId,
          stepTitle: 'Campaign Budget Clarification',
          title: '任务澄清：Campaign Budget Clarification',
          summary: 'Confirm ad channel split before launch?',
          decisionOutcome: 'CANCELLED',
          effectiveLifecycleStatus: 'CANCELLED',
          actorPrincipalId: null,
          actorName: null,
          decidedAt: null,
          notes: null,
        });

        const itemClarExpired = byIdA.get(expiredClarId)!;
        expect(itemClarExpired).toMatchObject({
          id: expiredClarId,
          category: 'clarification',
          taskId: taskA1.result.taskId,
          decisionOutcome: 'EXPIRED',
          effectiveLifecycleStatus: 'EXPIRED',
          actorPrincipalId: null,
          actorName: null,
          decidedAt: null,
          notes: null,
        });

        // 2. Category filtering keeps exact tenant-wide counts across all 3 categories
        const actionOnlyRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?category=action',
          headers: { authorization: `Bearer ${approverA.result.apiToken!}` },
        });
        expect(actionOnlyRes.statusCode).toBe(200);
        const actionOnlyBody = actionOnlyRes.json<ApprovalHistoryResponse>();
        expect(actionOnlyBody.counts).toEqual({
          action: 6,
          verification: 3,
          clarification: 3,
          total: 12,
        });
        expect(actionOnlyBody.items).toHaveLength(6);
        expect(actionOnlyBody.items.every((item) => item.category === 'action')).toBe(true);

        const verOnlyRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?category=verification',
          headers: { authorization: `Bearer ${verifierA.result.apiToken!}` },
        });
        expect(verOnlyRes.statusCode).toBe(200);
        const verOnlyBody = verOnlyRes.json<ApprovalHistoryResponse>();
        expect(verOnlyBody.counts).toEqual({
          action: 6,
          verification: 3,
          clarification: 3,
          total: 12,
        });
        expect(verOnlyBody.items).toHaveLength(3);
        expect(verOnlyBody.items.every((item) => item.category === 'verification')).toBe(true);

        const clarOnlyRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?category=clarification',
          headers: { authorization: `Bearer ${coA.founderToken!}` },
        });
        expect(clarOnlyRes.statusCode).toBe(200);
        const clarOnlyBody = clarOnlyRes.json<ApprovalHistoryResponse>();
        expect(clarOnlyBody.counts).toEqual({
          action: 6,
          verification: 3,
          clarification: 3,
          total: 12,
        });
        expect(clarOnlyBody.items).toHaveLength(3);
        expect(clarOnlyBody.items.every((item) => item.category === 'clarification')).toBe(true);

        // 3. taskId filter restricts BOTH items and counts to Task A2
        const taskA2Res = await app.inject({
          method: 'GET',
          url: `/api/approvals/history?taskId=${taskA2.result.taskId}`,
          headers: { authorization: `Bearer ${coA.founderToken!}` },
        });
        expect(taskA2Res.statusCode).toBe(200);
        const taskA2Body = taskA2Res.json<ApprovalHistoryResponse>();
        expect(taskA2Body.counts).toEqual({
          action: 2,
          verification: 0,
          clarification: 1,
          total: 3,
        });
        expect(taskA2Body.items).toHaveLength(3);
        expect(taskA2Body.items.every((item) => item.taskId === taskA2.result.taskId)).toBe(true);

        // 4. limit parameter slices returned items while preserving exact counts
        const limitedRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?limit=3',
          headers: { authorization: `Bearer ${coA.founderToken!}` },
        });
        expect(limitedRes.statusCode).toBe(200);
        const limitedBody = limitedRes.json<ApprovalHistoryResponse>();
        expect(limitedBody.counts).toEqual({
          action: 6,
          verification: 3,
          clarification: 3,
          total: 12,
        });
        expect(limitedBody.items).toHaveLength(3);
        expect(limitedBody.items.map((item) => item.id)).toEqual(
          bodyA.items.slice(0, 3).map((item) => item.id),
        );

        // 5. Strict cross-tenant isolation for Company B
        const allResB = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${coB.founderToken!}` },
        });
        expect(allResB.statusCode).toBe(200);
        const bodyB = allResB.json<ApprovalHistoryResponse>();
        expect(bodyB.counts).toEqual({
          action: 1,
          verification: 1,
          clarification: 1,
          total: 3,
        });
        expect(bodyB.items).toHaveLength(3);
        expect(bodyB.items.every((item) => item.taskId === taskB1.result.taskId)).toBe(true);

        // Company B filtering by Company A's taskId sees zero rows and zero counts
        const crossTenantTaskRes = await app.inject({
          method: 'GET',
          url: `/api/approvals/history?taskId=${taskA1.result.taskId}`,
          headers: { authorization: `Bearer ${coB.founderToken!}` },
        });
        expect(crossTenantTaskRes.statusCode).toBe(200);
        expect(crossTenantTaskRes.json()).toEqual({
          items: [],
          counts: { action: 0, verification: 0, clarification: 0, total: 0 },
        });
      } finally {
        await app.close();
      }
    });
  });

  it('redacts token-shaped and 32-char hex URL hostnames across every JSON field while preserving clean destinations', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const co = await bootstrapCompany(pool, {
        companyName: 'Token Host Redaction Co',
        founderName: 'Redaction Founder',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 4, maxQueued: 8, maxWaitMs: 5_000 },
        idempotencyKey: `boot-token-host:${randomUUID()}`,
      });

      const worker = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `worker-token-host:${randomUUID()}`,
        kind: 'service',
        name: 'Token Host Worker',
        orgId: co.rootOrgId,
        permissions: ['step.claim', 'action.prepare'],
      });
      const approver = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `approver-token-host:${randomUUID()}`,
        kind: 'human',
        name: 'Token Host Approver',
        orgId: co.rootOrgId,
        permissions: ['view.query', 'action.approve'],
        issueApiToken: true,
      });

      const task = await createTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-token-host:${randomUUID()}`,
        title: 'Webhook Dispatch With Secret-Shaped Host',
        goal: 'Ensure token-shaped and hex-credential URL hostnames never leak into history title, summary, or targetRef',
        steps: [
          { stepKey: 'hook-secret-host', title: 'Dispatch Secret-Host Webhook', executionTier: 'T2' },
        ],
      });
      await transitionTask(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `task-token-host-ready:${randomUUID()}`,
        taskId: task.result.taskId,
        expectedVersion: task.result.version,
        targetStatus: 'READY',
      });

      const step = task.result.steps[0]!;
      const claimed = await claimStep(bus, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: `claim-token-host:${randomUUID()}`,
        stepId: step.stepId,
      });

      const secretToken = 'sk-proj-1234567890abcdef1234567890';
      const secretHost = `${secretToken}.example.invalid`;
      const preparedTokenHost = await prepareAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: `prep-token-host:${randomUUID()}`,
        taskId: task.result.taskId,
        stepId: step.stepId,
        runId: claimed.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-token-host-webhook-1',
        params: {
          url: `https://${secretHost}/hook`,
          payload: { ok: true },
        },
        estimatedCostMicroUsd: microUsd(250_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: `appr-token-host:${randomUUID()}`,
        approvalId: preparedTokenHost.result.approvalId!,
        expectedParamsHash: preparedTokenHost.result.paramsHash,
        reason: 'Approved token-host webhook dispatch',
      });

      const hexSecret = '0123456789abcdef0123456789abcdef';
      const hexSecretHost = `${hexSecret}.example.invalid`;
      const preparedHexHost = await prepareAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: `prep-hex-host:${randomUUID()}`,
        taskId: task.result.taskId,
        stepId: step.stepId,
        runId: claimed.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-hex-host-webhook-2',
        params: {
          url: `https://${hexSecretHost}/webhook/notify`,
          payload: { ok: true },
        },
        estimatedCostMicroUsd: microUsd(250_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: `appr-hex-host:${randomUUID()}`,
        approvalId: preparedHexHost.result.approvalId!,
        expectedParamsHash: preparedHexHost.result.paramsHash,
        reason: 'Approved hex-host webhook dispatch',
      });

      const longPrefixHexSecret = 'fedcba9876543210fedcba9876543210';
      const longPrefixLabel = 'partner-webhook-gateway-cluster-01.production-routing-ingress-zone';
      const longPrefixHexHost = `${longPrefixLabel}.${longPrefixHexSecret}.example.invalid`;
      const preparedLongPrefixHexHost = await prepareAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: `prep-long-prefix-hex-host:${randomUUID()}`,
        taskId: task.result.taskId,
        stepId: step.stepId,
        runId: claimed.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-long-prefix-hex-host-webhook-3',
        params: {
          url: `https://${longPrefixHexHost}/hook`,
          payload: { ok: true },
        },
        estimatedCostMicroUsd: microUsd(250_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: `appr-long-prefix-hex-host:${randomUUID()}`,
        approvalId: preparedLongPrefixHexHost.result.approvalId!,
        expectedParamsHash: preparedLongPrefixHexHost.result.paramsHash,
        reason: 'Approved long-prefix hex-host webhook dispatch',
      });

      const cleanUrl = 'https://hooks.clean-partner.example/notify';
      const preparedCleanHost = await prepareAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: `prep-clean-host:${randomUUID()}`,
        taskId: task.result.taskId,
        stepId: step.stepId,
        runId: claimed.result.runId,
        capabilityRef: 'webhook.notify',
        businessKey: 'bk-clean-host-webhook-4',
        params: {
          url: cleanUrl,
          payload: { ok: true },
        },
        estimatedCostMicroUsd: microUsd(250_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: co.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: `appr-clean-host:${randomUUID()}`,
        approvalId: preparedCleanHost.result.approvalId!,
        expectedParamsHash: preparedCleanHost.result.paramsHash,
        reason: 'Approved clean-host webhook dispatch',
      });

      const app = createOpcServer({ pool, bus });
      try {
        const res = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${approver.result.apiToken!}` },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json<ApprovalHistoryResponse>();

        // Secret-bearing hostnames (prefixed tokens & 32-char hex labels) must not appear ANYWHERE in the response
        const serializedBody = JSON.stringify(body);
        expect(serializedBody).not.toContain(secretToken);
        expect(serializedBody).not.toContain(secretHost);
        expect(serializedBody).not.toContain(hexSecret);
        expect(serializedBody).not.toContain(hexSecretHost);
        expect(serializedBody).not.toContain(longPrefixHexSecret);
        expect(serializedBody).not.toContain(longPrefixLabel);

        expect(body.counts).toEqual({
          action: 4,
          verification: 0,
          clarification: 0,
          total: 4,
        });
        expect(body.items).toHaveLength(4);

        const byId = new Map<string, ApprovalHistoryItemDto>(
          body.items.map((item) => [item.id, item]),
        );

        expect(byId.get(preparedTokenHost.result.approvalId!)).toMatchObject({
          id: preparedTokenHost.result.approvalId!,
          category: 'action',
          capabilityRef: 'webhook.notify',
          targetRef: '[redacted-destination]',
          title: '调用外部服务接口（对象：[redacted-destination]，预算上限约 $0.25）',
          summary: '调用外部服务接口（对象：[redacted-destination]，预算上限约 $0.25）',
        });

        expect(byId.get(preparedHexHost.result.approvalId!)).toMatchObject({
          id: preparedHexHost.result.approvalId!,
          category: 'action',
          capabilityRef: 'webhook.notify',
          targetRef: '[redacted-destination]',
          title: '调用外部服务接口（对象：[redacted-destination]，预算上限约 $0.25）',
          summary: '调用外部服务接口（对象：[redacted-destination]，预算上限约 $0.25）',
        });

        expect(byId.get(preparedLongPrefixHexHost.result.approvalId!)).toMatchObject({
          id: preparedLongPrefixHexHost.result.approvalId!,
          category: 'action',
          capabilityRef: 'webhook.notify',
          targetRef: '[redacted-destination]',
          title: '调用外部服务接口（对象：[redacted-destination]，预算上限约 $0.25）',
          summary: '调用外部服务接口（对象：[redacted-destination]，预算上限约 $0.25）',
        });

        expect(byId.get(preparedCleanHost.result.approvalId!)).toMatchObject({
          id: preparedCleanHost.result.approvalId!,
          category: 'action',
          capabilityRef: 'webhook.notify',
          targetRef: cleanUrl,
          title: '调用外部服务接口（对象：hooks.clean-partner.example，预算上限约 $0.25）',
          summary: '调用外部服务接口（对象：hooks.clean-partner.example，预算上限约 $0.25）',
        });
      } finally {
        await app.close();
      }
    });
  });

  it('UX-531-05: extracts and sanitizes email subject into businessSummary, redacts inline secrets in subject, and preserves 401/403/tenant isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);

      const coA = await bootstrapCompany(pool, {
        companyName: 'Email Subject Tenant A',
        founderName: 'Founder A',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 6, maxQueued: 12, maxWaitMs: 5_000 },
        idempotencyKey: `boot-email-subj-a:${randomUUID()}`,
      });
      const coB = await bootstrapCompany(pool, {
        companyName: 'Email Subject Tenant B',
        founderName: 'Founder B',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 6, maxQueued: 12, maxWaitMs: 5_000 },
        idempotencyKey: `boot-email-subj-b:${randomUUID()}`,
      });

      const workerA = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `worker-email-a:${randomUUID()}`,
        kind: 'service',
        name: 'Email Worker A',
        orgId: coA.rootOrgId,
        permissions: ['step.claim', 'action.prepare'],
      });
      const noViewUserA = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `noview-email-a:${randomUUID()}`,
        kind: 'human',
        name: 'No View Human A',
        orgId: coA.rootOrgId,
        permissions: ['task.create'],
        issueApiToken: true,
      });

      const taskA = await createTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-email-a:${randomUUID()}`,
        title: 'External Email Briefing Task',
        goal: 'Send sanitized briefing emails after approval',
        steps: [{ stepKey: 'send-email', title: 'Send Briefing Email', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-email-a-ready:${randomUUID()}`,
        taskId: taskA.result.taskId,
        expectedVersion: taskA.result.version,
        targetStatus: 'READY',
      });
      const stepA = taskA.result.steps[0]!;
      const claimedA = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `claim-email-a:${randomUUID()}`,
        stepId: stepA.stepId,
      });

      // 1) Clean Chinese + English subject email action
      const prepCleanEmail = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-clean-email:${randomUUID()}`,
        taskId: taskA.result.taskId,
        stepId: stepA.stepId,
        runId: claimedA.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-email-clean-1',
        params: {
          recipient: 'partner-qa@example.invalid',
          subject: 'Q4 竞品调研摘要同步',
          body: '请查收 Q4 调研摘要。',
        },
        estimatedCostMicroUsd: microUsd(10_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `appr-clean-email:${randomUUID()}`,
        approvalId: prepCleanEmail.result.approvalId!,
        expectedParamsHash: prepCleanEmail.result.paramsHash,
        reason: 'Approved clean briefing email',
      });

      // 2) Email action whose subject embeds multiple inline secrets/tokens/URL credentials
      const leakedSk = 'sk-proj-secretEmailSubject99999';
      const leakedBearer = 'Bearer super_secret_bearer_token_abc';
      const leakedApiKey = 'mySecretApiKeyValue42';
      const leakedHex = 'abcdef0123456789abcdef0123456789';
      const prepSecretSubjectEmail = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-secret-email:${randomUUID()}`,
        taskId: taskA.result.taskId,
        stepId: stepA.stepId,
        runId: claimedA.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-email-secret-2',
        params: {
          recipient: 'security@partner.example',
          subject: `合作同步 ${leakedSk} ${leakedBearer} api_key=${leakedApiKey} ${leakedHex} https://alice:toppass@portal.partner.example/doc?token=tok123`,
          body: 'Secret test body',
        },
        estimatedCostMicroUsd: microUsd(20_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `appr-secret-email:${randomUUID()}`,
        approvalId: prepSecretSubjectEmail.result.approvalId!,
        expectedParamsHash: prepSecretSubjectEmail.result.paramsHash,
        reason: 'Approved secret-subject test email',
      });

      // 3) F-001: Email action whose subject embeds single-quoted and double-quoted credential assignments
      //    (including spaces & escaped quotes inside quotes) alongside readable subject context
      const sqSecretMarker = 'SYNTH_SQ_SECRET_991';
      const dqSecretMarker = 'SYNTH_DQ_SECRET_882';
      const dqSpaceMarker = 'SYNTH_DQ_SPACE_773';
      const sqEscMarker = 'SYNTH_SQ_ESC_664';
      const prepQuotedSecretEmail = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-quoted-secret-email:${randomUUID()}`,
        taskId: taskA.result.taskId,
        stepId: stepA.stepId,
        runId: claimedA.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-email-quoted-secret-3',
        params: {
          recipient: 'audit@partner.example',
          subject: `季度财务复核 password='${sqSecretMarker}' api_key="${dqSecretMarker}" pwd="${dqSpaceMarker} \\"q\\"" secret='it\\'s ${sqEscMarker}' 请核对`,
          body: 'Quoted credential redaction test body',
        },
        estimatedCostMicroUsd: microUsd(15_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `appr-quoted-secret-email:${randomUUID()}`,
        approvalId: prepQuotedSecretEmail.result.approvalId!,
        expectedParamsHash: prepQuotedSecretEmail.result.paramsHash,
        reason: 'Approved quoted-secret-subject test email',
      });

      // 4) F-001 Round 2: Empty assignment immediately preceding a quoted credential
      //    (both space-separated and adjacent) must never allow the empty key to swallow the next key name.
      const emptyThenDqMarker = 'SYNTH_AFTER_EMPTY_DQ_551';
      const emptyThenSqMarker = 'SYNTH_AFTER_EMPTY_SQ_442';
      const prepEmptyThenQuotedEmail = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: workerA.result.principalId,
        idempotencyKey: `prep-empty-then-quoted-email:${randomUUID()}`,
        taskId: taskA.result.taskId,
        stepId: stepA.stepId,
        runId: claimedA.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-email-empty-then-quoted-4',
        params: {
          recipient: 'audit-empty@partner.example',
          subject: `空值边界巡检 password= api_key="${emptyThenDqMarker}" token=secret='${emptyThenSqMarker}' 确认完成`,
          body: 'Empty assignment boundary redaction test body',
        },
        estimatedCostMicroUsd: microUsd(12_000n),
        requiresApproval: true,
      });
      await approveAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `appr-empty-then-quoted-email:${randomUUID()}`,
        approvalId: prepEmptyThenQuotedEmail.result.approvalId!,
        expectedParamsHash: prepEmptyThenQuotedEmail.result.paramsHash,
        reason: 'Approved empty-then-quoted-secret test email',
      });

      const app = createOpcServer({ pool, bus });
      try {
        // 401 unauthorized still enforced
        const unauthRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
        });
        expect(unauthRes.statusCode).toBe(401);

        // 403 missing view.query still enforced
        const forbiddenRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${noViewUserA.result.apiToken!}` },
        });
        expect(forbiddenRes.statusCode).toBe(403);

        // Tenant A sees sanitized email subjects
        const resA = await app.inject({
          method: 'GET',
          url: '/api/approvals/history?category=action',
          headers: { authorization: `Bearer ${coA.founderToken!}` },
        });
        expect(resA.statusCode).toBe(200);
        const bodyA = resA.json<ApprovalHistoryResponse>();
        expect(bodyA.counts.action).toBe(4);

        const byId = new Map<string, ApprovalHistoryItemDto>(
          bodyA.items.map((item) => [item.id, item]),
        );

        const cleanItem = byId.get(prepCleanEmail.result.approvalId!)!;
        expect(cleanItem).toMatchObject({
          category: 'action',
          capabilityRef: 'email.send',
          targetRef: 'partner-qa@example.invalid',
          title: '发送外部邮件（主题：Q4 竞品调研摘要同步，对象：partner-qa@example.invalid，预算上限约 $0.01）',
          summary:
            '发送外部邮件（主题：Q4 竞品调研摘要同步，对象：partner-qa@example.invalid，预算上限约 $0.01）',
        });

        const secretItem = byId.get(prepSecretSubjectEmail.result.approvalId!)!;
        expect(secretItem.title).toContain('发送外部邮件（主题：合作同步');
        expect(secretItem.title).toContain('[REDACTED]');
        expect(secretItem.title).toBe(secretItem.summary);

        // F-001 assertions: BOTH single-quoted and double-quoted secrets must be redacted in title & summary
        // while readable non-secret subject context remains intact
        const quotedSecretItem = byId.get(prepQuotedSecretEmail.result.approvalId!)!;
        expect(quotedSecretItem).toBeDefined();
        expect(quotedSecretItem.title).toBe(quotedSecretItem.summary);
        expect(quotedSecretItem.title).toContain('发送外部邮件（主题：季度财务复核');
        expect(quotedSecretItem.title).toContain('请核对');
        expect(quotedSecretItem.title).toContain('password=[REDACTED]');
        expect(quotedSecretItem.title).toContain('api_key=[REDACTED]');
        expect(quotedSecretItem.title).toContain('pwd=[REDACTED]');
        expect(quotedSecretItem.title).toContain('secret=[REDACTED]');
        for (const marker of [sqSecretMarker, dqSecretMarker, dqSpaceMarker, sqEscMarker]) {
          expect(quotedSecretItem.title).not.toContain(marker);
          expect(quotedSecretItem.summary).not.toContain(marker);
        }

        const emptyThenQuotedItem = byId.get(prepEmptyThenQuotedEmail.result.approvalId!)!;
        expect(emptyThenQuotedItem).toBeDefined();
        expect(emptyThenQuotedItem.title).toBe(emptyThenQuotedItem.summary);
        expect(emptyThenQuotedItem.title).toContain('发送外部邮件（主题：空值边界巡检');
        expect(emptyThenQuotedItem.title).toContain('确认完成');
        expect(emptyThenQuotedItem.title).toContain('api_key=[REDACTED]');
        expect(emptyThenQuotedItem.title).toContain('secret=[REDACTED]');
        const serializedEmptyCheck = JSON.stringify(bodyA);
        for (const marker of [emptyThenDqMarker, emptyThenSqMarker]) {
          expect(emptyThenQuotedItem.title).not.toContain(marker);
          expect(emptyThenQuotedItem.summary).not.toContain(marker);
          expect(serializedEmptyCheck).not.toContain(marker);
        }

        const serializedA = JSON.stringify(bodyA);
        expect(serializedA).not.toContain(leakedSk);
        expect(serializedA).not.toContain('super_secret_bearer_token_abc');
        expect(serializedA).not.toContain(leakedApiKey);
        expect(serializedA).not.toContain(leakedHex);
        expect(serializedA).not.toContain('toppass');
        expect(serializedA).not.toContain('tok123');
        expect(serializedA).not.toContain(sqSecretMarker);
        expect(serializedA).not.toContain(dqSecretMarker);
        expect(serializedA).not.toContain(dqSpaceMarker);
        expect(serializedA).not.toContain(sqEscMarker);

        // Tenant B sees ZERO rows from Tenant A (strict tenant isolation)
        const resB = await app.inject({
          method: 'GET',
          url: '/api/approvals/history',
          headers: { authorization: `Bearer ${coB.founderToken!}` },
        });
        expect(resB.statusCode).toBe(200);
        expect(resB.json()).toEqual({
          items: [],
          counts: { action: 0, verification: 0, clarification: 0, total: 0 },
        });
      } finally {
        await app.close();
      }
    });
  });

  it('F-002: GET /api/overview returns company-scoped newest-first recentTasks across >100 older same-priority tasks while keeping priority-first overview.tasks', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const coA = await bootstrapCompany(pool, {
        companyName: 'Recent Tasks Tenant A',
        founderName: 'Founder Recent A',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 4, maxQueued: 8, maxWaitMs: 5_000 },
        idempotencyKey: `boot-recent-a:${randomUUID()}`,
      });
      const coB = await bootstrapCompany(pool, {
        companyName: 'Recent Tasks Tenant B',
        founderName: 'Founder Recent B',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 4, maxQueued: 8, maxWaitMs: 5_000 },
        idempotencyKey: `boot-recent-b:${randomUUID()}`,
      });

      // Seed 105 older same-priority tasks in Tenant A (exceeding both the 12-item picker and 100-row overview.tasks cap)
      const olderIds: string[] = [];
      for (let i = 1; i <= 105; i += 1) {
        olderIds.push(randomUUID());
      }
      await pool.query(
        `INSERT INTO opc.task (
           company_id, id, created_by_principal_id, title, goal, status, priority, created_at, updated_at
         )
         SELECT
           $1::uuid,
           u.id,
           $2::uuid,
           'Older Batch Task #' || u.ord,
           'Seeded older same-priority task',
           'DRAFT',
           500,
           clock_timestamp() - interval '3 hours' + make_interval(secs => u.ord),
           clock_timestamp() - interval '3 hours' + make_interval(secs => u.ord)
         FROM unnest($3::uuid[]) WITH ORDINALITY AS u(id, ord)`,
        [coA.companyId, coA.founderPrincipalId, olderIds],
      );

      // Seed 1 newest task in Tenant A with the SAME priority (500) -> omitted from overview.tasks (LIMIT 100 ASC), MUST be #1 in recentTasks!
      const newestTaskAId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (
           company_id, id, created_by_principal_id, title, goal, status, priority, created_at, updated_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'Newest Replay Target Task A', 'Newest task for replay picker', 'READY', 500,
           clock_timestamp() + interval '1 minute',
           clock_timestamp() + interval '1 minute'
         )`,
        [coA.companyId, newestTaskAId, coA.founderPrincipalId],
      );

      // Seed an even newer task in Tenant B -> MUST NEVER leak into Tenant A's recentTasks
      const tenantBTaskId = randomUUID();
      await pool.query(
        `INSERT INTO opc.task (
           company_id, id, created_by_principal_id, title, goal, status, priority, created_at, updated_at
         )
         VALUES (
           $1::uuid, $2::uuid, $3::uuid, 'Tenant B Secret Newest Task', 'Cross-tenant isolation check', 'READY', 999,
           clock_timestamp() + interval '5 minutes',
           clock_timestamp() + interval '5 minutes'
         )`,
        [coB.companyId, tenantBTaskId, coB.founderPrincipalId],
      );

      const app = createOpcServer({ pool, bus });
      try {
        const resA = await app.inject({
          method: 'GET',
          url: '/api/overview',
          headers: { authorization: `Bearer ${coA.founderToken!}` },
        });
        expect(resA.statusCode).toBe(200);
        const bodyA = resA.json<OverviewResponse>();

        // overview.tasks preserves exact priority DESC, created_at ASC LIMIT 100 contract
        expect(bodyA.tasks).toHaveLength(100);
        expect(bodyA.tasks[0]?.taskId).toBe(olderIds[0]);
        expect(bodyA.tasks.some((t) => t.taskId === newestTaskAId)).toBe(false);

        // overview.recentTasks is bounded to 12, strictly newest-first, and company-scoped
        expect(bodyA.recentTasks).toHaveLength(12);
        expect(bodyA.recentTasks[0]).toMatchObject({
          taskId: newestTaskAId,
          title: 'Newest Replay Target Task A',
          status: 'READY',
          priority: 500,
        });
        expect(bodyA.recentTasks[1]?.taskId).toBe(olderIds[104]);
        expect(bodyA.recentTasks.some((t) => t.taskId === tenantBTaskId)).toBe(false);
        expect(JSON.stringify(bodyA)).not.toContain('Tenant B Secret Newest Task');
      } finally {
        await app.close();
      }
    });
  });
});
