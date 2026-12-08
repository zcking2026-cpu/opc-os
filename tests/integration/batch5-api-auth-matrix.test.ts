import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  CommandBus,
  ackEvents,
  bootstrapCompany,
  claimStep,
  commitAction,
  configureEventSubscription,
  createPrincipal,
  createTask,
  getCommandResult,
  hashApiToken,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  readEvents,
  recordHandedOffAttemptUnknown,
  registerArtifact,
  reserveBudget,
  settleUsage,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  activatePlanRevision,
  proposePlan,
  validatePlan,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  microUsd,
  stepId,
  taskId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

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

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

async function countDeniedAudits(
  pool: TestPool,
  cid: CompanyId,
  opts?: {
    readonly principalId?: PrincipalId;
    readonly operation?: string;
  },
): Promise<number> {
  const clauses = [`company_id = $1`, `decision = 'DENY'`];
  const params: unknown[] = [cid];
  if (opts?.principalId !== undefined) {
    params.push(opts.principalId);
    clauses.push(`principal_id = $${params.length}`);
  }
  if (opts?.operation !== undefined) {
    params.push(opts.operation);
    clauses.push(`operation = $${params.length}`);
  }
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE ${clauses.join(' AND ')}`,
    params,
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

describe('Batch 5D: 44-Entry API Authorization Matrix Real-Code PG16 Verification Suite (API-01..04)', () => {
  it('1. Identity & Header Spoofing Fail-Closed (API-01/API-04): rejects missing/malformed/revoked/expired tokens with 401 and ignores forged x-company-id/x-principal-id headers', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Matrix Tenant Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-a-1',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Matrix Tenant Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-b-1',
      });

      const revokedPrincipal = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-revoked-p',
        kind: 'human',
        name: 'Soon Revoked Operator',
        permissions: ['view.query', 'task.create'],
        issueApiToken: true,
        tokenLabel: 'to-revoke',
      });
      const expiredPrincipal = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-expired-p',
        kind: 'human',
        name: 'Expired Token Operator',
        permissions: ['view.query'],
        issueApiToken: true,
        tokenLabel: 'to-expire',
      });

      await pool.query(
        `UPDATE opc.api_token
         SET revoked_at = clock_timestamp()
         WHERE company_id = $1 AND principal_id = $2`,
        [companyA.companyId, revokedPrincipal.result.principalId],
      );
      await pool.query(
        `UPDATE opc.api_token
         SET expires_at = clock_timestamp() - interval '5 minutes'
         WHERE company_id = $1 AND principal_id = $2`,
        [companyA.companyId, expiredPrincipal.result.principalId],
      );

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        const badAuthCases: ReadonlyArray<{
          readonly label: string;
          readonly headers: Record<string, string>;
        }> = [
          { label: 'missing authorization header', headers: {} },
          { label: 'malformed Basic scheme', headers: { authorization: 'Basic dXNlcjpwYXNz' } },
          { label: 'empty Bearer value', headers: { authorization: 'Bearer   ' } },
          {
            label: 'unknown random token',
            headers: { authorization: `Bearer opc_tok_${'0'.repeat(64)}` },
          },
          {
            label: 'revoked token',
            headers: { authorization: `Bearer ${revokedPrincipal.result.apiToken!}` },
          },
          {
            label: 'expired token',
            headers: { authorization: `Bearer ${expiredPrincipal.result.apiToken!}` },
          },
        ];

        for (const tc of badAuthCases) {
          const res = await app.inject({
            method: 'GET',
            url: '/api/overview',
            headers: {
              ...tc.headers,
              'x-company-id': companyB.companyId,
              'x-principal-id': companyB.founderPrincipalId,
            },
          });
          expect(res.statusCode, tc.label).toBe(401);
          expect(res.json(), tc.label).toMatchObject({
            error: { code: 'UNAUTHORIZED' },
          });
        }

        // Valid Company A token with forged Company B headers MUST remain strictly scoped to Company A
        const sessionRes = await app.inject({
          method: 'GET',
          url: '/api/session',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
        });
        expect(sessionRes.statusCode).toBe(200);
        expect(sessionRes.json()).toMatchObject({
          companyId: companyA.companyId,
          principalId: companyA.founderPrincipalId,
          kind: 'human',
        });

        const overviewRes = await app.inject({
          method: 'GET',
          url: '/api/overview',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
        });
        expect(overviewRes.statusCode).toBe(200);
        const overviewBody = overviewRes.body;
        expect(overviewRes.json()).toMatchObject({
          company: { companyId: companyA.companyId, name: 'Matrix Tenant Alpha' },
        });
        expect(overviewBody).not.toContain(companyB.companyId);
        expect(overviewBody).not.toContain(companyB.founderPrincipalId);
        expect(overviewBody).not.toContain(hashApiToken(companyA.founderToken!));
      } finally {
        await app.close();
      }
    });
  });

  it('2. Task, Plan & Step Lifecycle + Verification SoD (CreateTask, TransitionTask, ActivatePlanRevision, VerifyStep + Kernel ClaimStep/Heartbeat/Checkpoint/RegisterWait/SubmitStepResult)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Lifecycle Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-a-2',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Lifecycle Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-b-2',
      });

      const readOnlyOperator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-ro-op',
        kind: 'human',
        name: 'ReadOnly Human',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const workerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-worker-agent',
        kind: 'agent',
        name: 'Worker Agent Alpha',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'step.claim',
          'step.result.submit',
          'step.verify',
          'org.request.route',
          'view.query',
        ],
        issueApiToken: true,
      });
      const independentVerifier = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-verifier',
        kind: 'human',
        name: 'Independent Verifier',
        permissions: ['step.verify', 'org.request.route', 'view.query'],
        issueApiToken: true,
      });

      const taskB = await createTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b5d-task-b',
        title: 'Tenant B Private Task',
        steps: [{ stepKey: 's1', title: 'B Step 1', executionTier: 'T1' }],
      });

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // Unauthorized CreateTask -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeCreate = await countDeniedAudits(pool, companyA.companyId, {
          principalId: readOnlyOperator.result.principalId,
          operation: 'CreateTask',
        });
        const unauthCreate = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${readOnlyOperator.result.apiToken!}` },
          payload: {
            title: 'Should Fail',
            steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
            idempotencyKey: 'b5d-unauth-create',
          },
        });
        expect(unauthCreate.statusCode).toBe(403);
        expect(unauthCreate.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: readOnlyOperator.result.principalId,
            operation: 'CreateTask',
          }),
        ).toBe(deniesBeforeCreate + 1);

        // Cross-tenant nested orgId on POST /api/tasks -> 404 NOT_FOUND_OR_FORBIDDEN
        const crossCreateTaskRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Cross-Tenant Org Task',
            orgId: companyB.rootOrgId,
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'b5d-cross-org-create',
          },
        });
        expect(crossCreateTaskRes.statusCode).toBe(404);
        expect(crossCreateTaskRes.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        // Authorized CreateTask -> 201
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Authorized Lifecycle Task',
            goal: 'Verify end-to-end task/plan/step authorization',
            steps: [
              { stepKey: 'step-a', title: 'Execute Work', executionTier: 'T1' },
            ],
            idempotencyKey: 'b5d-create-task-a',
          },
        });
        expect(createRes.statusCode).toBe(201);
        const createdTask = createRes.json() as {
          taskId: string;
          version: number;
          steps: Array<{ stepId: string; stepKey: string }>;
        };
        const targetTaskId = taskId(createdTask.taskId);
        const targetStepId = stepId(createdTask.steps[0]!.stepId);

        // Bind-Before-READY guard MUST authorize FIRST (no pre-auth state oracle!):
        // unauthorized operator attempting READY on an unbound proposal task gets 403 + DENY audit, NOT 409!
        const unboundDraft = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5d-unbound-proposal',
          title: 'Unbound Proposal Draft',
          metadata: { founderProposalDispatchId: randomUUID() },
          steps: [{ stepKey: 's1', title: 'Draft Step', executionTier: 'T1' }],
        });
        const deniesBeforeOracle = await countDeniedAudits(pool, companyA.companyId, {
          principalId: readOnlyOperator.result.principalId,
          operation: 'TransitionTask',
        });
        const oracleProbe = await app.inject({
          method: 'POST',
          url: `/api/tasks/${unboundDraft.result.taskId}/transition`,
          headers: { authorization: `Bearer ${readOnlyOperator.result.apiToken!}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'b5d-oracle-probe',
          },
        });
        expect(oracleProbe.statusCode).toBe(403);
        expect(oracleProbe.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: readOnlyOperator.result.principalId,
            operation: 'TransitionTask',
          }),
        ).toBe(deniesBeforeOracle + 1);

        // Non-human attempting CANCELLED on transition API -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeCancel = await countDeniedAudits(pool, companyA.companyId, {
          principalId: workerAgent.result.principalId,
          operation: 'TransitionTask',
        });
        const agentCancelRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${targetTaskId}/transition`,
          headers: { authorization: `Bearer ${workerAgent.result.apiToken!}` },
          payload: {
            targetStatus: 'CANCELLED',
            expectedVersion: 1,
            idempotencyKey: 'b5d-agent-cancel',
          },
        });
        expect(agentCancelRes.statusCode).toBe(403);
        expect(agentCancelRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: workerAgent.result.principalId,
            operation: 'TransitionTask',
          }),
        ).toBe(deniesBeforeCancel + 1);

        // Cross-tenant GET /api/tasks/:id & POST /api/tasks/:id/transition -> opaque 404 indistinguishable from absent UUID (F-004)
        const crossTaskGet = await app.inject({
          method: 'GET',
          url: `/api/tasks/${taskB.result.taskId}`,
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(crossTaskGet.statusCode).toBe(404);
        expect(crossTaskGet.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        const absentTaskId = randomUUID();
        const expectedOpaqueTask404 = {
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Task not found or access denied',
          },
        };

        // Authorized caller on READY, non-READY (ACTIVE, VERIFYING), and CANCELLED:
        // foreign vs absent MUST be byte-for-byte identical 404 without details!
        for (const targetStatus of ['READY', 'ACTIVE', 'VERIFYING', 'CANCELLED'] as const) {
          const foreignTrans = await app.inject({
            method: 'POST',
            url: `/api/tasks/${taskB.result.taskId}/transition`,
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: {
              targetStatus,
              expectedVersion: 1,
              idempotencyKey: `b5d-cross-trans-${targetStatus}`,
            },
          });
          const absentTrans = await app.inject({
            method: 'POST',
            url: `/api/tasks/${absentTaskId}/transition`,
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: {
              targetStatus,
              expectedVersion: 1,
              idempotencyKey: `b5d-absent-trans-${targetStatus}`,
            },
          });
          expect(foreignTrans.statusCode, `foreign ${targetStatus}`).toBe(404);
          expect(absentTrans.statusCode, `absent ${targetStatus}`).toBe(404);
          expect(foreignTrans.json(), `foreign ${targetStatus} exact body`).toEqual(
            expectedOpaqueTask404,
          );
          expect(absentTrans.json(), `absent ${targetStatus} exact body`).toEqual(
            expectedOpaqueTask404,
          );
          expect(foreignTrans.json()).toEqual(absentTrans.json());
        }

        // Unauthorized human caller (missing task.transition grant) across READY, ACTIVE, VERIFYING, and CANCELLED:
        // same-tenant, foreign-tenant, and absent UUID MUST ALL return 403 FORBIDDEN with identical bodies
        // and each MUST record a durable DENY audit row (+3 per targetStatus, closing F-004 existence oracle)!
        for (const targetStatus of ['READY', 'ACTIVE', 'VERIFYING', 'CANCELLED'] as const) {
          const deniesBeforeStatus = await countDeniedAudits(pool, companyA.companyId, {
            principalId: readOnlyOperator.result.principalId,
            operation: 'TransitionTask',
          });
          const unauthSame = await app.inject({
            method: 'POST',
            url: `/api/tasks/${targetTaskId}/transition`,
            headers: { authorization: `Bearer ${readOnlyOperator.result.apiToken!}` },
            payload: {
              targetStatus,
              expectedVersion: 1,
              idempotencyKey: `b5d-unauth-same-${targetStatus}`,
            },
          });
          const unauthForeign = await app.inject({
            method: 'POST',
            url: `/api/tasks/${taskB.result.taskId}/transition`,
            headers: { authorization: `Bearer ${readOnlyOperator.result.apiToken!}` },
            payload: {
              targetStatus,
              expectedVersion: 1,
              idempotencyKey: `b5d-unauth-foreign-${targetStatus}`,
            },
          });
          const unauthAbsent = await app.inject({
            method: 'POST',
            url: `/api/tasks/${absentTaskId}/transition`,
            headers: { authorization: `Bearer ${readOnlyOperator.result.apiToken!}` },
            payload: {
              targetStatus,
              expectedVersion: 1,
              idempotencyKey: `b5d-unauth-absent-${targetStatus}`,
            },
          });
          expect(unauthSame.statusCode, `unauth same ${targetStatus}`).toBe(403);
          expect(unauthForeign.statusCode, `unauth foreign ${targetStatus}`).toBe(403);
          expect(unauthAbsent.statusCode, `unauth absent ${targetStatus}`).toBe(403);
          expect(unauthSame.json(), `unauth same ${targetStatus} code`).toMatchObject({
            error: { code: 'FORBIDDEN' },
          });
          expect(unauthForeign.json(), `unauth foreign == same ${targetStatus}`).toEqual(
            unauthSame.json(),
          );
          expect(unauthAbsent.json(), `unauth absent == same ${targetStatus}`).toEqual(
            unauthSame.json(),
          );
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: readOnlyOperator.result.principalId,
              operation: 'TransitionTask',
            }),
            `DENY audit count for ${targetStatus}`,
          ).toBe(deniesBeforeStatus + 3);
        }

        // ActivatePlanRevision via @opc/org (propose -> independent validate -> activate; cross-tenant 404)
        const planDraft = await proposePlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          taskId: targetTaskId,
          steps: [{ stepKey: 'step-a' }],
          idempotencyKey: 'b5d-plan-propose',
        });
        await expectOpcErrorCode(
          validatePlan(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: workerAgent.result.principalId,
            planVersionId: planDraft.result.planVersionId,
            decision: 'VALIDATE',
            expectedVersion: planDraft.result.version,
            idempotencyKey: 'b5d-plan-self-val',
          }),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        const planVal = await validatePlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: independentVerifier.result.principalId,
          planVersionId: planDraft.result.planVersionId,
          decision: 'VALIDATE',
          expectedVersion: planDraft.result.version,
          idempotencyKey: 'b5d-plan-ind-val',
        });
        await expectOpcErrorCode(
          activatePlanRevision(bus, {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            planVersionId: planVal.result.planVersionId,
            expectedTaskVersion: 1,
            expectedPlanVersion: planVal.result.version,
            idempotencyKey: 'b5d-plan-cross-act',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const planActivated = await activatePlanRevision(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: independentVerifier.result.principalId,
          planVersionId: planVal.result.planVersionId,
          expectedTaskVersion: 1,
          expectedPlanVersion: planVal.result.version,
          idempotencyKey: 'b5d-plan-act',
        });
        expect(planActivated.result.status).toBe('ACTIVE');

        // Transition DRAFT -> READY via HTTP
        const readyRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${targetTaskId}/transition`,
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: planActivated.result.taskVersion,
            idempotencyKey: 'b5d-ready-a',
          },
        });
        expect(readyRes.statusCode).toBe(200);

        // Kernel ClaimStep (human denied FORBIDDEN + DENY audit; cross-tenant denied 404; worker succeeds)
        const deniesBeforeHumanClaim = await countDeniedAudits(pool, companyA.companyId, {
          principalId: companyA.founderPrincipalId,
          operation: 'ClaimStep',
        });
        await expectOpcErrorCode(
          claimStep(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            stepId: targetStepId,
            idempotencyKey: 'b5d-human-claim',
          }),
          'FORBIDDEN',
        );
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: companyA.founderPrincipalId,
            operation: 'ClaimStep',
          }),
        ).toBe(deniesBeforeHumanClaim + 1);

        const claimed = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: targetStepId,
          idempotencyKey: 'b5d-claim-a',
        });

        // Kernel Heartbeat, Checkpoint, RegisterArtifact, RegisterWait (immediate wake or timer), SubmitStepResult
        await submitStepOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: targetStepId,
          runId: claimed.result.runId,
          leaseId: claimed.result.leaseId,
          fencingEpoch: claimed.result.fencingEpoch,
          kind: 'heartbeat',
          leaseTtlMs: 30_000,
          idempotencyKey: 'b5d-hb-a',
        });

        const artifact = await registerArtifact(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          taskId: targetTaskId,
          stepId: targetStepId,
          runId: claimed.result.runId,
          leaseId: claimed.result.leaseId,
          fencingEpoch: claimed.result.fencingEpoch,
          logicalId: 'deliverable-report',
          contentHash: sha256Hex('verified report bytes'),
          storageRef: 'artifacts/deliverable-report.txt',
          byteLength: 21,
          mediaType: 'text/plain',
          idempotencyKey: 'b5d-art-a',
        });
        expect(artifact.result.version).toBe(1);

        await submitStepOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: targetStepId,
          runId: claimed.result.runId,
          leaseId: claimed.result.leaseId,
          fencingEpoch: claimed.result.fencingEpoch,
          kind: 'checkpoint',
          payload: { progress: 50 },
          artifactId: artifact.result.artifactId,
          idempotencyKey: 'b5d-cp-a',
        });

        // RegisterWait parks lease; wake with immediate matching event (task.created already emitted? no, after anchor -> test timer wait on separate step or direct submit_result here)
        const submitted = await submitStepOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: targetStepId,
          runId: claimed.result.runId,
          leaseId: claimed.result.leaseId,
          fencingEpoch: claimed.result.fencingEpoch,
          kind: 'submit_result',
          output: { summary: 'Done cleanly' },
          artifactId: artifact.result.artifactId,
          idempotencyKey: 'b5d-submit-a',
        });
        expect(submitted.result.kind).toBe('submit_result');

        // Also exercise RegisterWait on a second task to cover RegisterWait kernel authz
        const waitTask = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5d-wait-task',
          title: 'Wait Task',
          steps: [{ stepKey: 'w1', title: 'Wait Step', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: waitTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'b5d-wait-ready',
        });
        const waitClaim = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: waitTask.result.steps[0]!.stepId,
          idempotencyKey: 'b5d-wait-claim',
        });
        const waitReg = await submitStepOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: waitTask.result.steps[0]!.stepId,
          runId: waitClaim.result.runId,
          leaseId: waitClaim.result.leaseId,
          fencingEpoch: waitClaim.result.fencingEpoch,
          kind: 'register_wait',
          anchorId: waitClaim.result.anchorId,
          anchorSequence: waitClaim.result.anchorSequence,
          waitKind: 'TIMER',
          deadlineMs: 60_000,
          idempotencyKey: 'b5d-wait-reg',
        });
        expect(waitReg.result.kind).toBe('register_wait');

        // VerifyStep: Missing step.verify grant -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeUnauthVer = await countDeniedAudits(pool, companyA.companyId, {
          principalId: readOnlyOperator.result.principalId,
          operation: 'VerifyStep',
        });
        const unauthVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${targetStepId}/verify`,
          headers: { authorization: `Bearer ${readOnlyOperator.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://no-grant',
            idempotencyKey: 'b5d-unauth-ver',
          },
        });
        expect(unauthVerifyRes.statusCode).toBe(403);
        expect(unauthVerifyRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: readOnlyOperator.result.principalId,
            operation: 'VerifyStep',
          }),
        ).toBe(deniesBeforeUnauthVer + 1);

        // VerifyStep: Cross-tenant step ID -> 404 NOT_FOUND_OR_FORBIDDEN
        const crossVerify = await app.inject({
          method: 'POST',
          url: `/api/steps/${taskB.result.steps[0]!.stepId}/verify`,
          headers: { authorization: `Bearer ${independentVerifier.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://cross',
            idempotencyKey: 'b5d-cross-ver',
          },
        });
        expect(crossVerify.statusCode).toBe(404);
        expect(crossVerify.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        // VerifyStep: Producer self-verification -> 403 SEPARATION_OF_DUTIES_VIOLATION + durable DENY audit
        const deniesBeforeSelfVer = await countDeniedAudits(pool, companyA.companyId, {
          principalId: workerAgent.result.principalId,
          operation: 'VerifyStep',
        });
        const selfVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${targetStepId}/verify`,
          headers: { authorization: `Bearer ${workerAgent.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://self-verify',
            idempotencyKey: 'b5d-self-verify',
          },
        });
        expect(selfVerifyRes.statusCode).toBe(403);
        expect(selfVerifyRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: workerAgent.result.principalId,
            operation: 'VerifyStep',
          }),
        ).toBe(deniesBeforeSelfVer + 1);

        // VerifyStep: Independent verifier succeeds -> 200
        const okVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${targetStepId}/verify`,
          headers: { authorization: `Bearer ${independentVerifier.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://independent-audit-1',
            idempotencyKey: 'b5d-ind-verify',
          },
        });
        expect(okVerifyRes.statusCode).toBe(200);
        expect(okVerifyRes.json()).toMatchObject({
          verdict: 'PASS',
          stepStatus: 'SUCCEEDED',
        });
      } finally {
        await app.close();
      }
    });
  });

  it('3. Action Approval & Reconciliation SoD (ApproveAction, ReconcileAction + Kernel PrepareAction/CommitAction + reviewRef oracle closure + secret sanitization)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Actions Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-a-3',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Actions Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-b-3',
      });

      // Service producer WITH action.approve and action.reconcile grants to prove SoD blocks even granted self-actors!
      const producerService = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-act-producer',
        kind: 'service',
        name: 'Service Action Producer',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'action.approve',
          'action.reconcile',
          'view.query',
        ],
        issueApiToken: true,
      });
      const independentApprover = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-act-approver',
        kind: 'human',
        name: 'Independent Approver',
        permissions: ['action.approve', 'action.reconcile', 'view.query'],
        issueApiToken: true,
      });
      const rogueAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-act-agent',
        kind: 'agent',
        name: 'Rogue Approver Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['action.approve', 'action.reconcile', 'view.query'],
        issueApiToken: true,
      });
      const noApproveHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-act-no-approve-human',
        kind: 'human',
        name: 'Human Without Approve Grant',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      const setupAction = async (
        cid: CompanyId,
        founderId: PrincipalId,
        workerId: PrincipalId,
        prefix: string,
        rawUrl: string,
      ) => {
        const task = await createTask(bus, {
          companyId: cid,
          actorPrincipalId: founderId,
          idempotencyKey: `${prefix}-task`,
          title: `${prefix} Action Task`,
          steps: [{ stepKey: 's1', title: 'Action Step', executionTier: 'T3' }],
        });
        await transitionTask(bus, {
          companyId: cid,
          actorPrincipalId: founderId,
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `${prefix}-ready`,
        });
        const claim = await claimStep(bus, {
          companyId: cid,
          actorPrincipalId: workerId,
          stepId: task.result.steps[0]!.stepId,
          idempotencyKey: `${prefix}-claim`,
        });
        const prep = await prepareAction(bus, {
          companyId: cid,
          actorPrincipalId: workerId,
          taskId: task.result.taskId,
          stepId: task.result.steps[0]!.stepId,
          runId: claim.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `${prefix}-biz-key`,
          params: { url: rawUrl, amount: 42 },
          requiresApproval: true,
          idempotencyKey: `${prefix}-prep`,
        });
        return { task, claim, prep };
      };

      const secretUrl = 'https://admin:supersecret999@hooks.example.test/pay?api_key=sk_live_secret_token_999';
      const flowA = await setupAction(
        companyA.companyId,
        companyA.founderPrincipalId,
        producerService.result.principalId,
        'b5d-a',
        secretUrl,
      );
      const flowAReviewRef = await setupAction(
        companyA.companyId,
        companyA.founderPrincipalId,
        producerService.result.principalId,
        'b5d-a-revref',
        'https://hooks.example.test/review-ref-target',
      );
      const flowB = await setupAction(
        companyB.companyId,
        companyB.founderPrincipalId,
        companyB.t0WorkerPrincipalId,
        'b5d-b',
        'https://tenant-b.private.test/secret-hook',
      );

      // Confirm human principal cannot call PrepareAction (agent|service only), so service is the sole
      // actor kind eligible for both PrepareAction and ApproveAction.
      await expectOpcErrorCode(
        prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: independentApprover.result.principalId,
          taskId: flowA.task.result.taskId,
          stepId: flowA.task.result.steps[0]!.stepId,
          runId: flowA.claim.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: 'b5d-human-prep-denied',
          params: { url: 'https://hooks.example.test/denied' },
          requiresApproval: true,
          idempotencyKey: 'b5d-human-prep-denied',
        }),
        'FORBIDDEN',
      );

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // Fetch authentic reviewRef from GET /api/approvals (and confirm rich businessPreview gating!)
        const approverListRes = await app.inject({
          method: 'GET',
          url: '/api/approvals',
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
        });
        expect(approverListRes.statusCode).toBe(200);
        const listedApprovals = (
          approverListRes.json() as {
            approvals: Array<{
              approvalId: string;
              reviewRef: string;
              businessPreview?: unknown;
            }>;
          }
        ).approvals;
        const flowAListing = listedApprovals.find(
          (item) => item.approvalId === flowA.prep.result.approvalId!,
        );
        const flowARevRefListing = listedApprovals.find(
          (item) => item.approvalId === flowAReviewRef.prep.result.approvalId!,
        );
        expect(flowAListing?.reviewRef).toBeTruthy();
        expect(flowAListing?.businessPreview).toBeDefined();
        expect(flowARevRefListing?.reviewRef).toBeTruthy();

        // 1. Requester self-approval via expectedParamsHash -> 403 SEPARATION_OF_DUTIES_VIOLATION + DENY audit
        const deniesBeforeSelfApp = await countDeniedAudits(pool, companyA.companyId, {
          principalId: producerService.result.principalId,
          operation: 'ApproveAction',
        });
        const selfApproveRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowA.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${producerService.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowA.prep.result.paramsHash,
            idempotencyKey: 'b5d-self-app',
          },
        });
        expect(selfApproveRes.statusCode).toBe(403);
        expect(selfApproveRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: producerService.result.principalId,
            operation: 'ApproveAction',
          }),
        ).toBe(deniesBeforeSelfApp + 1);

        // 1b. Eligible ApproveAction requester (holding action.approve) self-approval via reviewRef ->
        // 403 SEPARATION_OF_DUTIES_VIOLATION + durable DENY audit (F-006 gap closure!)
        const selfApproveRevRefRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowAReviewRef.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${producerService.result.apiToken!}` },
          payload: {
            reviewRef: flowARevRefListing!.reviewRef,
            idempotencyKey: 'b5d-self-app-revref',
          },
        });
        expect(selfApproveRevRefRes.statusCode).toBe(403);
        expect(selfApproveRevRefRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: producerService.result.principalId,
            operation: 'ApproveAction',
          }),
        ).toBe(deniesBeforeSelfApp + 2);

        // 2. reviewRef & expectedParamsHash oracle closure (F-004):
        //    (a) Ineligible agent (even with action.approve) gets identical 403 FORBIDDEN + DENY audit across same-tenant, foreign, and absent!
        const absentApprovalId = randomUUID();
        const deniesBeforeAgentApp = await countDeniedAudits(pool, companyA.companyId, {
          principalId: rogueAgent.result.principalId,
          operation: 'ApproveAction',
        });
        const agentReviewRefSame = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowA.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${rogueAgent.result.apiToken!}` },
          payload: {
            reviewRef: sha256Hex('guessed-ref'),
            idempotencyKey: 'b5d-agent-revref-same',
          },
        });
        const agentHashForeign = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowB.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${rogueAgent.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowB.prep.result.paramsHash,
            idempotencyKey: 'b5d-agent-hash-foreign',
          },
        });
        const agentHashAbsent = await app.inject({
          method: 'POST',
          url: `/api/approvals/${absentApprovalId}/approve`,
          headers: { authorization: `Bearer ${rogueAgent.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowB.prep.result.paramsHash,
            idempotencyKey: 'b5d-agent-hash-absent',
          },
        });
        expect(agentReviewRefSame.statusCode).toBe(403);
        expect(agentHashForeign.statusCode).toBe(403);
        expect(agentHashAbsent.statusCode).toBe(403);
        expect(agentReviewRefSame.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(agentHashForeign.json()).toEqual(agentHashAbsent.json());
        expect(agentHashForeign.json()).toEqual(agentReviewRefSame.json());
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: rogueAgent.result.principalId,
            operation: 'ApproveAction',
          }),
        ).toBe(deniesBeforeAgentApp + 3);

        //    (b) Human caller WITHOUT action.approve grant gets IDENTICAL 403 FORBIDDEN + DENY audit
        //        for foreign vs absent approval on BOTH expectedParamsHash AND reviewRef (closing F-004 403 vs 404 oracle!)
        const deniesBeforeNoGrantHuman = await countDeniedAudits(pool, companyA.companyId, {
          principalId: noApproveHuman.result.principalId,
          operation: 'ApproveAction',
        });
        const noGrantHashForeign = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowB.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${noApproveHuman.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowB.prep.result.paramsHash,
            idempotencyKey: 'b5d-nogrant-hash-foreign',
          },
        });
        const noGrantHashAbsent = await app.inject({
          method: 'POST',
          url: `/api/approvals/${absentApprovalId}/approve`,
          headers: { authorization: `Bearer ${noApproveHuman.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowB.prep.result.paramsHash,
            idempotencyKey: 'b5d-nogrant-hash-absent',
          },
        });
        const noGrantRevRefForeign = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowB.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${noApproveHuman.result.apiToken!}` },
          payload: {
            reviewRef: sha256Hex('any-ref'),
            idempotencyKey: 'b5d-nogrant-ref-foreign',
          },
        });
        const noGrantRevRefAbsent = await app.inject({
          method: 'POST',
          url: `/api/approvals/${absentApprovalId}/approve`,
          headers: { authorization: `Bearer ${noApproveHuman.result.apiToken!}` },
          payload: {
            reviewRef: sha256Hex('any-ref'),
            idempotencyKey: 'b5d-nogrant-ref-absent',
          },
        });
        expect(noGrantHashForeign.statusCode).toBe(403);
        expect(noGrantHashAbsent.statusCode).toBe(403);
        expect(noGrantRevRefForeign.statusCode).toBe(403);
        expect(noGrantRevRefAbsent.statusCode).toBe(403);
        expect(noGrantHashForeign.json()).toEqual(noGrantHashAbsent.json());
        expect(noGrantRevRefForeign.json()).toEqual(noGrantRevRefAbsent.json());
        expect(noGrantHashForeign.json()).toEqual(noGrantRevRefForeign.json());
        expect(noGrantHashForeign.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: noApproveHuman.result.principalId,
            operation: 'ApproveAction',
          }),
        ).toBe(deniesBeforeNoGrantHuman + 4);

        // 3. Authorized approver on foreign vs absent approval via BOTH expectedParamsHash AND reviewRef ->
        //    byte-for-byte IDENTICAL opaque 404 with zero details (F-004!)
        const expectedOpaqueApproval404 = {
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Approval not found or access denied',
          },
        };
        const crossAppHash = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowB.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowB.prep.result.paramsHash,
            idempotencyKey: 'b5d-cross-app-hash',
          },
        });
        const absentAppHash = await app.inject({
          method: 'POST',
          url: `/api/approvals/${absentApprovalId}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowB.prep.result.paramsHash,
            idempotencyKey: 'b5d-absent-app-hash',
          },
        });
        const crossAppRevRef = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowB.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: sha256Hex('any-ref'),
            idempotencyKey: 'b5d-cross-app-ref',
          },
        });
        const absentAppRevRef = await app.inject({
          method: 'POST',
          url: `/api/approvals/${absentApprovalId}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: sha256Hex('any-ref'),
            idempotencyKey: 'b5d-absent-app-ref',
          },
        });
        expect(crossAppHash.statusCode).toBe(404);
        expect(absentAppHash.statusCode).toBe(404);
        expect(crossAppRevRef.statusCode).toBe(404);
        expect(absentAppRevRef.statusCode).toBe(404);
        expect(crossAppHash.json()).toEqual(expectedOpaqueApproval404);
        expect(absentAppHash.json()).toEqual(expectedOpaqueApproval404);
        expect(crossAppRevRef.json()).toEqual(expectedOpaqueApproval404);
        expect(absentAppRevRef.json()).toEqual(expectedOpaqueApproval404);

        // 4. Mutated expectedParamsHash (400), tampered reviewRef (409), override with reviewRef (400), and positive reviewRef (200)
        const mutatedHashRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowA.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            expectedParamsHash: sha256Hex('mutated-params'),
            idempotencyKey: 'b5d-mutated-hash',
          },
        });
        expect(mutatedHashRes.statusCode).toBe(400);
        expect(mutatedHashRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const overrideRevRefRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowAReviewRef.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: flowARevRefListing!.reviewRef,
            remaining: 5,
            idempotencyKey: 'b5d-override-revref',
          },
        });
        expect(overrideRevRefRes.statusCode).toBe(400);
        expect(overrideRevRefRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const tamperedRevRefRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowAReviewRef.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: sha256Hex('tampered-review-ref'),
            idempotencyKey: 'b5d-tampered-revref',
          },
        });
        expect(tamperedRevRefRes.statusCode).toBe(409);
        expect(tamperedRevRefRes.json()).toMatchObject({ error: { code: 'CONFLICT_CAS' } });

        const okApproveRevRefRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowAReviewRef.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: flowARevRefListing!.reviewRef,
            idempotencyKey: 'b5d-ind-approve-revref',
          },
        });
        expect(okApproveRevRefRes.statusCode).toBe(200);

        // 5. Independent approver succeeds via expectedParamsHash -> 200
        const okApproveRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${flowA.prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            expectedParamsHash: flowA.prep.result.paramsHash,
            idempotencyKey: 'b5d-ind-approve',
          },
        });
        expect(okApproveRes.statusCode).toBe(200);

        // 6. Kernel CommitAction -> markAttemptHandoff -> recordHandedOffAttemptUnknown
        const committed = await commitAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: producerService.result.principalId,
          actionIntentId: flowA.prep.result.actionIntentId,
          leaseId: flowA.claim.result.leaseId,
          fencingEpoch: flowA.claim.result.fencingEpoch,
          approvalId: flowA.prep.result.approvalId!,
          idempotencyKey: 'b5d-commit-a',
        });
        await markAttemptHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: producerService.result.principalId,
          dispatchAttemptId: committed.result.dispatchAttemptId,
          leaseId: flowA.claim.result.leaseId,
          fencingEpoch: flowA.claim.result.fencingEpoch,
          idempotencyKey: 'b5d-handoff-a',
        });
        await recordHandedOffAttemptUnknown(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: producerService.result.principalId,
          dispatchAttemptId: committed.result.dispatchAttemptId,
          errorDetail: 'Gateway timeout after handoff',
          idempotencyKey: 'b5d-unknown-a',
        });

        // Verify GET /api/actions/reconcilable sanitizes URL credentials & query secrets!
        const recListRes = await app.inject({
          method: 'GET',
          url: '/api/actions/reconcilable',
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
        });
        expect(recListRes.statusCode).toBe(200);
        expect(recListRes.body).not.toContain('supersecret999');
        expect(recListRes.body).not.toContain('sk_live_secret_token_999');
        expect(recListRes.body).toContain('hooks.example.test');

        // StopCompany BEFORE reconciliation (ReconcileAction MUST still work while stopped!)
        const stopRes = await app.inject({
          method: 'POST',
          url: '/api/company/stop',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { reason: 'Freeze before reconciliation', idempotencyKey: 'b5d-stop-3' },
        });
        expect(stopRes.statusCode).toBe(200);

        // 7a. Ineligible agent (even with action.reconcile grant) -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeAgentRec = await countDeniedAudits(pool, companyA.companyId, {
          principalId: rogueAgent.result.principalId,
          operation: 'ReconcileFact',
        });
        const agentRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${committed.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${rogueAgent.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            resolvedIntentStatus: 'FAILED',
            evidenceRef: 'ev://agent-rec',
            idempotencyKey: 'b5d-agent-rec',
          },
        });
        expect(agentRecRes.statusCode).toBe(403);
        expect(agentRecRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: rogueAgent.result.principalId,
            operation: 'ReconcileFact',
          }),
        ).toBe(deniesBeforeAgentRec + 1);

        // 7. Producer self-reconciliation -> 403 SEPARATION_OF_DUTIES_VIOLATION + durable DENY audit
        const deniesBeforeSelfRec = await countDeniedAudits(pool, companyA.companyId, {
          principalId: producerService.result.principalId,
          operation: 'ReconcileFact',
        });
        const selfRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${committed.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${producerService.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            resolvedIntentStatus: 'FAILED',
            evidenceRef: 'ev://self-rec',
            idempotencyKey: 'b5d-self-rec',
          },
        });
        expect(selfRecRes.statusCode).toBe(403);
        expect(selfRecRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: producerService.result.principalId,
            operation: 'ReconcileFact',
          }),
        ).toBe(deniesBeforeSelfRec + 1);

        // 8. Cross-tenant reconcile attempt -> 404 NOT_FOUND_OR_FORBIDDEN (both primary and alias routes)
        const crossRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${committed.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            resolvedIntentStatus: 'FAILED',
            evidenceRef: 'ev://cross-rec',
            idempotencyKey: 'b5d-cross-rec',
          },
        });
        expect(crossRecRes.statusCode).toBe(404);
        expect(crossRecRes.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        const crossRecAliasRes = await app.inject({
          method: 'POST',
          url: `/api/actions/${committed.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            resolvedIntentStatus: 'FAILED',
            evidenceRef: 'ev://cross-rec-alias',
            idempotencyKey: 'b5d-cross-rec-alias',
          },
        });
        expect(crossRecAliasRes.statusCode).toBe(404);
        expect(crossRecAliasRes.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        // 9. Independent reconciler succeeds EVEN WHILE COMPANY IS STOPPED -> 200 (and alias replays identically)
        const okRecRes = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${committed.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'EFFECT_CONFIRMED',
            resolvedIntentStatus: 'SUCCEEDED',
            evidenceRef: 'ev://provider-receipt-1',
            providerAccount: 'acct-hooks-1',
            receiptKey: 'rcpt-1',
            idempotencyKey: 'b5d-ind-rec',
          },
        });
        expect(okRecRes.statusCode).toBe(200);
        expect(okRecRes.json()).toMatchObject({
          attemptStatus: 'EFFECT_CONFIRMED',
          intentStatus: 'SUCCEEDED',
        });

        const okRecAliasReplay = await app.inject({
          method: 'POST',
          url: `/api/actions/${committed.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'EFFECT_CONFIRMED',
            resolvedIntentStatus: 'SUCCEEDED',
            evidenceRef: 'ev://provider-receipt-1',
            providerAccount: 'acct-hooks-1',
            receiptKey: 'rcpt-1',
            idempotencyKey: 'b5d-ind-rec',
          },
        });
        expect(okRecAliasReplay.statusCode).toBe(200);
        expect(okRecAliasReplay.json()).toMatchObject({
          attemptStatus: 'EFFECT_CONFIRMED',
          intentStatus: 'SUCCEEDED',
          replayed: true,
        });
      } finally {
        await app.close();
      }
    });
  });

  it('4. Governance, Emergency Stop & HR Evolution (StopCompany, RearmCompany, ProposeBlueprint, TransitionBlueprint, CompileManifest, TransitionManifest, TransitionIdentity)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Gov HR Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-a-4',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Gov HR Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-b-4',
      });

      const activeAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-gov-agent',
        kind: 'agent',
        name: 'Governance Test Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['company.stop', 'company.rearm', 'agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
      });
      const reviewerHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-hr-reviewer',
        kind: 'human',
        name: 'HR Reviewer Human',
        permissions: ['agent.lifecycle.manage', 'org.request.route', 'view.query'],
        issueApiToken: true,
      });
      const evaluatorHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-hr-evaluator',
        kind: 'human',
        name: 'HR Evaluator Human',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
      });

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // 1. Agent attempting POST /api/company/stop -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeStop = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'StopCompany',
        });
        const agentStopRes = await app.inject({
          method: 'POST',
          url: '/api/company/stop',
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: { reason: 'Agent stop attempt', idempotencyKey: 'b5d-agent-stop' },
        });
        expect(agentStopRes.statusCode).toBe(403);
        expect(agentStopRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'StopCompany',
          }),
        ).toBe(deniesBeforeStop + 1);

        // 2. Founder stops company -> 200; mutating endpoints fail closed with 409 COMPANY_STOPPED
        const stopRes = await app.inject({
          method: 'POST',
          url: '/api/company/stop',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { reason: 'Drill stop', idempotencyKey: 'b5d-founder-stop' },
        });
        expect(stopRes.statusCode).toBe(200);
        const stopEpoch = (stopRes.json() as { stopEpoch: number }).stopEpoch;

        const stoppedMutators: ReadonlyArray<{
          readonly label: string;
          readonly url: string;
          readonly payload: Record<string, unknown>;
        }> = [
          {
            label: 'POST /api/tasks while stopped',
            url: '/api/tasks',
            payload: {
              title: 'Blocked Task',
              steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
              idempotencyKey: 'b5d-stopped-task',
            },
          },
          {
            label: 'POST /api/memory/propose while stopped',
            url: '/api/memory/propose',
            payload: {
              scopeRef: 'org:root',
              purpose: 'ops',
              rightsRef: 'internal',
              kind: 'semantic',
              epistemicType: 'Fact',
              title: 'Blocked Memory',
              contentText: 'Should fail while stopped',
              sourceRef: 'src:stopped',
              idempotencyKey: 'b5d-stopped-mem',
            },
          },
          {
            label: 'POST /api/hr/blueprints while stopped',
            url: '/api/hr/blueprints',
            payload: {
              blueprintKey: 'bp-stopped',
              homeOrgId: companyA.rootOrgId,
              roleRef: 'analyst',
              missionRef: 'analyze',
              gapRationale: 'need analyst',
              costComparison: 'lower',
              requestedGrants: ['view.query'],
              allowedOperations: ['view.query'],
              touchedDomains: ['ops'],
              idempotencyKey: 'b5d-stopped-bp',
            },
          },
        ];

        for (const tc of stoppedMutators) {
          const res = await app.inject({
            method: 'POST',
            url: tc.url,
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: tc.payload,
          });
          expect(res.statusCode, tc.label).toBe(409);
          expect(res.json(), tc.label).toMatchObject({ error: { code: 'COMPANY_STOPPED' } });
        }

        // ReadEvents MUST remain permitted while StopCompany is active (allowWhenCompanyStopped: true)
        const stoppedEventsRes = await app.inject({
          method: 'GET',
          url: '/api/events/stream?once=1',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(stoppedEventsRes.statusCode).toBe(200);

        // 3. Agent attempting POST /api/company/rearm -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeRearm = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'RearmCompany',
        });
        const agentRearmRes = await app.inject({
          method: 'POST',
          url: '/api/company/rearm',
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: {
            expectedStopEpoch: stopEpoch,
            approvalRef: 'agent-fake-approval',
            idempotencyKey: 'b5d-agent-rearm',
          },
        });
        expect(agentRearmRes.statusCode).toBe(403);
        expect(agentRearmRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'RearmCompany',
          }),
        ).toBe(deniesBeforeRearm + 1);

        // Stale expectedStopEpoch on POST /api/company/rearm -> 409 CONFLICT_CAS
        const staleRearmRes = await app.inject({
          method: 'POST',
          url: '/api/company/rearm',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            expectedStopEpoch: stopEpoch + 99,
            approvalRef: 'founder-stale-epoch',
            idempotencyKey: 'b5d-founder-rearm-stale',
          },
        });
        expect(staleRearmRes.statusCode).toBe(409);
        expect(staleRearmRes.json()).toMatchObject({ error: { code: 'CONFLICT_CAS' } });

        // Founder rearms -> 200
        const rearmRes = await app.inject({
          method: 'POST',
          url: '/api/company/rearm',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            expectedStopEpoch: stopEpoch,
            approvalRef: 'founder-approval-b5d',
            reason: 'Clear to resume',
            idempotencyKey: 'b5d-founder-rearm',
          },
        });
        expect(rearmRes.statusCode).toBe(200);

        // 4. HR Blueprint -> Review -> Compile -> Evaluate -> Trial -> Lifecycle + cross-tenant 404 + DENY audits + CREATED denial
        // ProposeBlueprint: agent -> 403 FORBIDDEN + DENY audit; cross-tenant homeOrgId -> 404
        const deniesBeforeAgentBp = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const agentBpRes = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: {
            blueprintKey: 'bp-agent-denied',
            homeOrgId: companyA.rootOrgId,
            roleRef: 'role:denied',
            missionRef: 'mission:denied',
            gapRationale: 'Agent cannot propose',
            costComparison: 'N/A',
            requestedGrants: ['view.query'],
            allowedOperations: ['QueryAuthorizedView'],
            touchedDomains: ['research'],
            idempotencyKey: 'b5d-bp-agent-deny',
          },
        });
        expect(agentBpRes.statusCode).toBe(403);
        expect(agentBpRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeAgentBp + 1);

        const crossBpProposeRes = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            blueprintKey: 'bp-cross-org',
            homeOrgId: companyB.rootOrgId,
            roleRef: 'role:cross',
            missionRef: 'mission:cross',
            gapRationale: 'Cross tenant org probe',
            costComparison: 'N/A',
            requestedGrants: ['view.query'],
            allowedOperations: ['QueryAuthorizedView'],
            touchedDomains: ['research'],
            idempotencyKey: 'b5d-bp-cross-org',
          },
        });
        expect(crossBpProposeRes.statusCode).toBe(404);
        expect(crossBpProposeRes.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        // ProposeBlueprint Evolution Firewall protected-domain denial -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeFirewallBp = await countDeniedAudits(pool, companyA.companyId, {
          principalId: companyA.founderPrincipalId,
          operation: 'ManageAgentLifecycle',
        });
        const firewallBpRes = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            blueprintKey: 'bp-protected-domain',
            homeOrgId: companyA.rootOrgId,
            roleRef: 'role:firewall-test',
            missionRef: 'mission:firewall-test',
            gapRationale: 'Protected domain probe',
            costComparison: 'N/A',
            requestedGrants: ['view.query'],
            allowedOperations: ['QueryAuthorizedView'],
            touchedDomains: ['evolution_firewall'],
            idempotencyKey: 'b5d-bp-firewall-deny',
          },
        });
        expect(firewallBpRes.statusCode).toBe(403);
        expect(firewallBpRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: companyA.founderPrincipalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeFirewallBp + 1);

        const bpRes = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            blueprintKey: 'bp-researcher',
            homeOrgId: companyA.rootOrgId,
            roleRef: 'role:researcher',
            missionRef: 'mission:research',
            gapRationale: 'Dedicated researcher',
            costComparison: 'Within operating envelope',
            requestedGrants: ['view.query', 'org.request.route'],
            allowedOperations: ['QueryAuthorizedView', 'RouteOrgRequest'],
            touchedDomains: ['research'],
            trialBudgetCapMicroUsd: '100000',
            idempotencyKey: 'b5d-bp-propose',
          },
        });
        expect(bpRes.statusCode).toBe(201);
        const bp = bpRes.json() as { blueprintId: string; stateVersion: number };

        // Cross-tenant blueprint review -> 404
        const crossBpReview = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/review`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: bp.stateVersion,
            idempotencyKey: 'b5d-bp-cross-rev',
          },
        });
        expect(crossBpReview.statusCode).toBe(404);
        expect(crossBpReview.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        // Agent attempting TransitionBlueprint -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeAgentBpRev = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const agentBpReviewRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/review`,
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: bp.stateVersion,
            idempotencyKey: 'b5d-bp-agent-rev',
          },
        });
        expect(agentBpReviewRes.statusCode).toBe(403);
        expect(agentBpReviewRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeAgentBpRev + 1);

        // Author self-review rejected by Evolution Firewall SoD -> 403 SEPARATION_OF_DUTIES_VIOLATION + durable DENY audit
        const deniesBeforeSelfRev = await countDeniedAudits(pool, companyA.companyId, {
          principalId: companyA.founderPrincipalId,
          operation: 'ManageAgentLifecycle',
        });
        const selfReviewRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/review`,
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: bp.stateVersion,
            idempotencyKey: 'b5d-bp-self-rev',
          },
        });
        expect(selfReviewRes.statusCode).toBe(403);
        expect(selfReviewRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: companyA.founderPrincipalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeSelfRev + 1);

        // Independent reviewer approves -> 200
        const approveBpRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/review`,
          headers: { authorization: `Bearer ${reviewerHuman.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: bp.stateVersion,
            idempotencyKey: 'b5d-bp-ind-rev',
          },
        });
        expect(approveBpRes.statusCode).toBe(200);

        // CompileManifest: agent -> 403 + DENY audit; cross-tenant -> 404; restrictive grant intersection -> 403 + DENY audit
        const deniesBeforeAgentCompile = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const agentCompileRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/compile`,
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: {
            authorizedGrants: ['view.query', 'org.request.route'],
            idempotencyKey: 'b5d-manifest-agent-compile',
          },
        });
        expect(agentCompileRes.statusCode).toBe(403);
        expect(agentCompileRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeAgentCompile + 1);

        const crossCompileRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/compile`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            authorizedGrants: ['view.query', 'org.request.route'],
            idempotencyKey: 'b5d-manifest-cross-compile',
          },
        });
        expect(crossCompileRes.statusCode).toBe(404);
        expect(crossCompileRes.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        const deniesBeforeBadCompile = await countDeniedAudits(pool, companyA.companyId, {
          principalId: reviewerHuman.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const badCompileRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/compile`,
          headers: { authorization: `Bearer ${reviewerHuman.result.apiToken!}` },
          payload: {
            authorizedGrants: ['view.query'],
            idempotencyKey: 'b5d-manifest-compile-excluded',
          },
        });
        expect(badCompileRes.statusCode).toBe(403);
        expect(badCompileRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: reviewerHuman.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeBadCompile + 1);

        // Compile manifest with full authorized grant intersection -> 201
        const compileRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bp.blueprintId}/compile`,
          headers: { authorization: `Bearer ${reviewerHuman.result.apiToken!}` },
          payload: {
            authorizedGrants: ['view.query', 'org.request.route'],
            idempotencyKey: 'b5d-manifest-compile',
          },
        });
        expect(compileRes.statusCode).toBe(201);
        const manifest = compileRes.json() as { manifestId: string; stateVersion: number };

        // TransitionManifest: agent -> 403 + DENY audit; compiler self-eval -> 403 SoD + DENY audit; cross-tenant -> 404
        const deniesBeforeAgentEval = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const agentEvalRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: manifest.stateVersion,
            rubricRef: 'rubric://hr/v1',
            idempotencyKey: 'b5d-manifest-agent-eval',
          },
        });
        expect(agentEvalRes.statusCode).toBe(403);
        expect(agentEvalRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeAgentEval + 1);

        const deniesBeforeSelfEval = await countDeniedAudits(pool, companyA.companyId, {
          principalId: reviewerHuman.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const selfEvalRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${reviewerHuman.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: manifest.stateVersion,
            rubricRef: 'rubric://hr/v1',
            idempotencyKey: 'b5d-manifest-self-eval',
          },
        });
        expect(selfEvalRes.statusCode).toBe(403);
        expect(selfEvalRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: reviewerHuman.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeSelfEval + 1);

        const crossEvalRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: manifest.stateVersion,
            rubricRef: 'rubric://hr/v1',
            idempotencyKey: 'b5d-manifest-cross-eval',
          },
        });
        expect(crossEvalRes.statusCode).toBe(404);
        expect(crossEvalRes.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        // Independent evaluator evaluates -> PASS_TO_TRIAL (200)
        const evalRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${evaluatorHuman.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: manifest.stateVersion,
            rubricRef: 'rubric://hr/v1',
            idempotencyKey: 'b5d-manifest-eval',
          },
        });
        expect(evalRes.statusCode).toBe(200);

        // Trial admission creates CREATED agent principal; verify CREATED agent execution denial + DENY audit!
        const createdAgent = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5d-created-agent',
          kind: 'agent',
          name: 'Unactivated Created Agent',
          agentLifecycle: 'CREATED',
          active: true,
          permissions: ['task.create', 'view.query'],
          issueApiToken: true,
        });
        const deniesBeforeCreated = await countDeniedAudits(pool, companyA.companyId, {
          principalId: createdAgent.result.principalId,
          operation: 'CreateTask',
        });
        const createdExecRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${createdAgent.result.apiToken!}` },
          payload: {
            title: 'CREATED Agent Must Be Blocked',
            steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
            idempotencyKey: 'b5d-created-exec',
          },
        });
        expect(createdExecRes.statusCode).toBe(403);
        expect(createdExecRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: createdAgent.result.principalId,
            operation: 'CreateTask',
          }),
        ).toBe(deniesBeforeCreated + 1);

        // Agent attempting TransitionIdentity -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeAgentLife = await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeAgent.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const agentLifeRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${createdAgent.result.principalId}/lifecycle`,
          headers: { authorization: `Bearer ${activeAgent.result.apiToken!}` },
          payload: {
            targetLifecycle: 'ACTIVE',
            idempotencyKey: 'b5d-agent-life',
          },
        });
        expect(agentLifeRes.statusCode).toBe(403);
        expect(agentLifeRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: activeAgent.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeAgentLife + 1);

        // Cross-tenant TransitionIdentity -> 404
        const crossLifeRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${createdAgent.result.principalId}/lifecycle`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            targetLifecycle: 'ACTIVE',
            idempotencyKey: 'b5d-cross-life',
          },
        });
        expect(crossLifeRes.statusCode).toBe(404);
        expect(crossLifeRes.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });

        // Authorized TransitionIdentity (CREATED -> ACTIVE) -> 200
        const okLifeRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${createdAgent.result.principalId}/lifecycle`,
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            targetLifecycle: 'ACTIVE',
            idempotencyKey: 'b5d-ok-life',
          },
        });
        expect(okLifeRes.statusCode).toBe(200);
        expect(okLifeRes.json()).toMatchObject({
          agentLifecycle: 'ACTIVE',
          active: true,
        });
      } finally {
        await app.close();
      }
    });
  });

  it('5. Memory, Capability Evaluation SoD, Self-Diagnosis, Budgets, Events & Response Sanitization (ProposeMemory, PromoteMemory, RecordCapabilityEvaluation, Diagnose, OpenEnvelope, CloseEnvelope/Sessions absent, SettleUsage, GetCommandResult, ReadEvents, ConfigureEventSubscription, AckEvents)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Evo Finance Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-a-5',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Evo Finance Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-b-5',
      });

      const authorAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-evo-author',
        kind: 'agent',
        name: 'Evolution Author Agent',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'org.request.route',
          'step.verify',
          'capability.publish',
          'view.query',
        ],
        issueApiToken: true,
      });
      const independentReviewer = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-evo-reviewer',
        kind: 'human',
        name: 'Evolution Reviewer',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
        issueApiToken: true,
      });
      const zeroGrantHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-evo-zero-grant',
        kind: 'human',
        name: 'Zero Grant Observer',
        permissions: [],
        issueApiToken: true,
      });

      // Confirm v4.0.0-only unimplemented table opc.agent_session is genuinely absent (honest NOT_STARTED check)
      const sessionTableCheck = await pool.query<{ readonly exists: string | null }>(
        `SELECT to_regclass('opc.agent_session')::text AS exists`,
      );
      expect(sessionTableCheck.rows[0]?.exists).toBeNull();

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // 1. ProposeMemory: missing grant -> 403 + DENY audit; cross-tenant orgId -> 404; authorized -> 201
        const deniesBeforeMemUnauth = await countDeniedAudits(pool, companyA.companyId, {
          principalId: independentReviewer.result.principalId,
          operation: 'RouteOrgRequest',
        });
        const unauthPropMemRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${independentReviewer.result.apiToken!}` },
          payload: {
            orgId: companyA.rootOrgId,
            scopeRef: 'org:root',
            factKey: 'matrix.unauth',
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Unauthorized Memory',
            contentText: 'Should fail without org.request.route',
            sourceRef: 'src:unauth',
            idempotencyKey: 'b5d-mem-prop-unauth',
          },
        });
        expect(unauthPropMemRes.statusCode).toBe(403);
        expect(unauthPropMemRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: independentReviewer.result.principalId,
            operation: 'RouteOrgRequest',
          }),
        ).toBe(deniesBeforeMemUnauth + 1);

        const crossOrgPropMemRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${authorAgent.result.apiToken!}` },
          payload: {
            orgId: companyB.rootOrgId,
            scopeRef: 'org:root',
            factKey: 'matrix.cross-org',
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Cross Org Memory',
            contentText: 'Should fail cross-tenant org lookup',
            sourceRef: 'src:cross-org',
            idempotencyKey: 'b5d-mem-prop-cross-org',
          },
        });
        expect(crossOrgPropMemRes.statusCode).toBe(404);
        expect(crossOrgPropMemRes.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        // ProposeMemory -> Self-Verify SoD (403 + DENY audit) -> Agent Promote FORBIDDEN (+ DENY audit) -> Independent Verify & Promote -> Cross-Tenant 404
        const propMemRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${authorAgent.result.apiToken!}` },
          payload: {
            orgId: companyA.rootOrgId,
            scopeRef: 'org:root',
            factKey: 'matrix.audit',
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Matrix Fact',
            contentText: 'Verified matrix fact content for Tenant Alpha',
            sourceRef: 'src:matrix-alpha',
            idempotencyKey: 'b5d-mem-prop',
          },
        });
        expect(propMemRes.statusCode).toBe(201);
        const memId = (propMemRes.json() as { memory: { memoryId: string } }).memory.memoryId;

        const deniesBeforeMemSelfVer = await countDeniedAudits(pool, companyA.companyId, {
          principalId: authorAgent.result.principalId,
          operation: 'VerifyStep',
        });
        const memSelfVerRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${memId}/verify`,
          headers: { authorization: `Bearer ${authorAgent.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRefs: ['ev://self-mem'],
            idempotencyKey: 'b5d-mem-self-ver',
          },
        });
        expect(memSelfVerRes.statusCode).toBe(403);
        expect(memSelfVerRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: authorAgent.result.principalId,
            operation: 'VerifyStep',
          }),
        ).toBe(deniesBeforeMemSelfVer + 1);

        // Cross-tenant memory verify & promote -> 404
        const crossMemVer = await app.inject({
          method: 'POST',
          url: `/api/memory/${memId}/verify`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: { verdict: 'PASS', idempotencyKey: 'b5d-mem-cross-ver' },
        });
        expect(crossMemVer.statusCode).toBe(404);

        const memIndVerRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${memId}/verify`,
          headers: { authorization: `Bearer ${independentReviewer.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRefs: ['ev://ind-mem'],
            idempotencyKey: 'b5d-mem-ind-ver',
          },
        });
        expect(memIndVerRes.statusCode).toBe(200);

        // Agent producer attempting PromoteMemory -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeAgentProm = await countDeniedAudits(pool, companyA.companyId, {
          principalId: authorAgent.result.principalId,
          operation: 'PublishCapability',
        });
        const agentPromRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${memId}/promote`,
          headers: { authorization: `Bearer ${authorAgent.result.apiToken!}` },
          payload: { idempotencyKey: 'b5d-mem-agent-prom' },
        });
        expect(agentPromRes.statusCode).toBe(403);
        expect(agentPromRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: authorAgent.result.principalId,
            operation: 'PublishCapability',
          }),
        ).toBe(deniesBeforeAgentProm + 1);

        const crossMemProm = await app.inject({
          method: 'POST',
          url: `/api/memory/${memId}/promote`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: { idempotencyKey: 'b5d-mem-cross-prom' },
        });
        expect(crossMemProm.statusCode).toBe(404);

        const okPromRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${memId}/promote`,
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { idempotencyKey: 'b5d-mem-ok-prom' },
        });
        expect(okPromRes.statusCode).toBe(200);
        expect(okPromRes.json()).toMatchObject({ memory: { status: 'PROMOTED' } });

        // 2. Capability Version + RecordCapabilityEvaluation SoD (403 + DENY audit) & Cross-Tenant 404
        const capVerRes = await app.inject({
          method: 'POST',
          url: '/api/capabilities/versions',
          headers: { authorization: `Bearer ${authorAgent.result.apiToken!}` },
          payload: {
            slug: 'matrix.eval.tool',
            kind: 'Tool',
            contentHash: sha256Hex('tool-source-v1'),
            description: 'Matrix test tool',
            spec: { executable: true },
            idempotencyKey: 'b5d-cap-ver-1',
          },
        });
        expect(capVerRes.statusCode).toBe(201);
        const capVersionId = (capVerRes.json() as { version: { versionId: string } }).version
          .versionId;

        // RecordCapabilityEvaluation: missing step.verify grant -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeCapNoGrant = await countDeniedAudits(pool, companyA.companyId, {
          principalId: zeroGrantHuman.result.principalId,
          operation: 'VerifyStep',
        });
        const capNoGrantEvalRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capVersionId}/evaluate`,
          headers: { authorization: `Bearer ${zeroGrantHuman.result.apiToken!}` },
          payload: {
            datasetRef: 'holdout://v1',
            datasetHash: sha256Hex('ds-v1'),
            rubricHash: sha256Hex('rubric-v1'),
            verdict: 'PASS',
            idempotencyKey: 'b5d-cap-nogrant-eval',
          },
        });
        expect(capNoGrantEvalRes.statusCode).toBe(403);
        expect(capNoGrantEvalRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: zeroGrantHuman.result.principalId,
            operation: 'VerifyStep',
          }),
        ).toBe(deniesBeforeCapNoGrant + 1);

        const deniesBeforeCapSelfEval = await countDeniedAudits(pool, companyA.companyId, {
          principalId: authorAgent.result.principalId,
          operation: 'VerifyStep',
        });
        const capSelfEvalRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capVersionId}/evaluate`,
          headers: { authorization: `Bearer ${authorAgent.result.apiToken!}` },
          payload: {
            datasetRef: 'holdout://v1',
            datasetHash: sha256Hex('ds-v1'),
            rubricHash: sha256Hex('rubric-v1'),
            verdict: 'PASS',
            idempotencyKey: 'b5d-cap-self-eval',
          },
        });
        expect(capSelfEvalRes.statusCode).toBe(403);
        expect(capSelfEvalRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: authorAgent.result.principalId,
            operation: 'VerifyStep',
          }),
        ).toBe(deniesBeforeCapSelfEval + 1);

        const crossCapEval = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capVersionId}/evaluate`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            datasetRef: 'holdout://v1',
            datasetHash: sha256Hex('ds-v1'),
            rubricHash: sha256Hex('rubric-v1'),
            verdict: 'PASS',
            idempotencyKey: 'b5d-cap-cross-eval',
          },
        });
        expect(crossCapEval.statusCode).toBe(404);

        const okCapEval = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capVersionId}/evaluate`,
          headers: { authorization: `Bearer ${independentReviewer.result.apiToken!}` },
          payload: {
            datasetRef: 'holdout://v1',
            datasetHash: sha256Hex('ds-v1'),
            rubricHash: sha256Hex('rubric-v1'),
            verdict: 'PASS',
            idempotencyKey: 'b5d-cap-ok-eval',
          },
        });
        expect(okCapEval.statusCode).toBe(201);

        // 3. Diagnose (POST /api/self-rd/diagnose): unauthorized caller -> 403 + DENY audit; authorized -> 201
        const deniesBeforeDiag = await countDeniedAudits(pool, companyA.companyId, {
          principalId: independentReviewer.result.principalId,
          operation: 'RouteOrgRequest',
        });
        const unauthDiagRes = await app.inject({
          method: 'POST',
          url: '/api/self-rd/diagnose',
          headers: { authorization: `Bearer ${independentReviewer.result.apiToken!}` },
          payload: { idempotencyKey: 'b5d-diag-unauth' },
        });
        expect(unauthDiagRes.statusCode).toBe(403);
        expect(unauthDiagRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: independentReviewer.result.principalId,
            operation: 'RouteOrgRequest',
          }),
        ).toBe(deniesBeforeDiag + 1);

        const okDiagRes = await app.inject({
          method: 'POST',
          url: '/api/self-rd/diagnose',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: { idempotencyKey: 'b5d-diag-ok' },
        });
        expect(okDiagRes.statusCode).toBe(201);

        // 4. OpenEnvelope + SettleUsage + RecordUsageCorrection (via settleUsage correctionOf) + cross-tenant 404
        const envA = await openEnvelope(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          accountId: companyA.budgetAccountId,
          capMicroUsd: microUsd(1_000_000n),
          label: 'Matrix Env A',
          idempotencyKey: 'b5d-open-env-a',
        });
        await expectOpcErrorCode(
          openEnvelope(bus, {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            accountId: companyA.budgetAccountId,
            capMicroUsd: microUsd(10_000n),
            idempotencyKey: 'b5d-open-env-cross',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const resA = await reserveBudget(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          envelopeId: envA.result.envelopeId,
          amountMicroUsd: microUsd(50_000n),
          idempotencyKey: 'b5d-res-a',
        });
        // Agent cannot SettleUsage (human|service only) -> FORBIDDEN + DENY audit
        await expectOpcErrorCode(
          settleUsage(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: authorAgent.result.principalId,
            envelopeId: envA.result.envelopeId,
            reservationId: resA.result.reservationId,
            providerAccount: 'openai-primary',
            billLine: 'line-unauth',
            amountMicroUsd: microUsd(10_000n),
            idempotencyKey: 'b5d-settle-agent',
          }),
          'FORBIDDEN',
        );
        const settled = await settleUsage(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          envelopeId: envA.result.envelopeId,
          reservationId: resA.result.reservationId,
          providerAccount: 'openai-primary',
          billLine: 'line-001',
          amountMicroUsd: microUsd(40_000n),
          idempotencyKey: 'b5d-settle-ok',
        });
        const corrected = await settleUsage(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          envelopeId: envA.result.envelopeId,
          reservationId: resA.result.reservationId,
          providerAccount: 'openai-primary',
          billLine: 'line-001-corr',
          amountMicroUsd: microUsd(-5_000n),
          correctionOf: settled.result.usageEntryId,
          idempotencyKey: 'b5d-settle-corr',
        });
        expect(corrected.result.correctionOf).toBe(settled.result.usageEntryId);

        // 5. GetCommandResult + ConfigureEventSubscription + ReadEvents + AckEvents + cross-tenant 404
        const ownReceipt = await getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          operation: 'SettleUsage',
          idempotencyKey: 'b5d-settle-ok',
        });
        expect(ownReceipt.result.status).toBe('SUCCEEDED');

        // Another principal without audit.read_all cannot read founder's command receipt -> NOT_FOUND_OR_FORBIDDEN
        await expectOpcErrorCode(
          getCommandResult(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: authorAgent.result.principalId,
            targetPrincipalId: companyA.founderPrincipalId,
            operation: 'SettleUsage',
            idempotencyKey: 'b5d-settle-ok',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        const subA = await configureEventSubscription(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          purpose: 'matrix.audit.consumer',
          scopeRef: '*',
        });
        const eventsA = await readEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: subA.result.subscriptionId,
          generation: subA.result.generation,
          afterSeq: 0n,
          limit: 50,
        });
        expect(eventsA.result.events.length).toBeGreaterThan(0);

        // Cross-tenant ReadEvents & AckEvents -> NOT_FOUND_OR_FORBIDDEN
        await expectOpcErrorCode(
          readEvents(bus, {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            subscriptionId: subA.result.subscriptionId,
            generation: subA.result.generation,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        await expectOpcErrorCode(
          ackEvents(bus, {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            subscriptionId: subA.result.subscriptionId,
            generation: subA.result.generation,
            ackedSeq: eventsA.result.latestVisibleSeq,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        const acked = await ackEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: subA.result.subscriptionId,
          generation: subA.result.generation,
          ackedSeq: eventsA.result.latestVisibleSeq,
        });
        expect(acked.result.ackedSeq).toBe(eventsA.result.latestVisibleSeq);

        // ReadEvents HTTP missing view.query grant -> 403 FORBIDDEN + durable DENY audit
        const deniesBeforeReadEvents = await countDeniedAudits(pool, companyA.companyId, {
          principalId: zeroGrantHuman.result.principalId,
          operation: 'QueryAuthorizedView',
        });
        const unauthEventsRes = await app.inject({
          method: 'GET',
          url: '/api/events/stream?once=1',
          headers: { authorization: `Bearer ${zeroGrantHuman.result.apiToken!}` },
        });
        expect(unauthEventsRes.statusCode).toBe(403);
        expect(unauthEventsRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: zeroGrantHuman.result.principalId,
            operation: 'QueryAuthorizedView',
          }),
        ).toBe(deniesBeforeReadEvents + 1);

        // 6. Comprehensive HTTP Response Sanitization Sweep across 5 key read surfaces
        const taskA = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b5d-sanitize-task-a',
          title: 'Sanitization Task Alpha',
          steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
        });
        // Seed Company B data to prove zero cross-tenant leakage in Company A views
        await createTask(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'b5d-sanitize-task-b',
          title: 'TENANT_BETA_SECRET_TITLE',
          steps: [{ stepKey: 's1', title: 'Secret Beta Step', executionTier: 'T1' }],
        });

        const readEndpoints = [
          '/api/overview',
          `/api/tasks/${taskA.result.taskId}`,
          '/api/approvals',
          '/api/actions/reconcilable',
          '/api/events/stream?once=1',
        ];
        const forbiddenLeaks = [
          companyB.companyId,
          companyB.founderPrincipalId,
          companyB.t0WorkerPrincipalId,
          'TENANT_BETA_SECRET_TITLE',
          companyA.founderToken!,
          companyB.founderToken!,
          hashApiToken(companyA.founderToken!),
          hashApiToken(companyB.founderToken!),
          'token_hash',
          'tokenHash',
        ];

        for (const url of readEndpoints) {
          const res = await app.inject({
            method: 'GET',
            url,
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
          });
          expect(res.statusCode, `GET ${url}`).toBe(200);
          for (const secret of forbiddenLeaks) {
            expect(res.body, `GET ${url} leaked "${secret}"`).not.toContain(secret);
          }
        }
      } finally {
        await app.close();
      }
    });
  });

  it('6. Live Ephemeral Loopback SSE (F-008/F-010): idle & coordinated in-flight token revocation halt delivery before post-revocation events & unexpected polling errors mask internal diagnostics', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'SSE Live Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-boot-a-6',
      });

      const sseOperator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-sse-op',
        kind: 'human',
        name: 'Live SSE Operator',
        permissions: ['view.query'],
        issueApiToken: true,
        tokenLabel: 'sse-live-token',
      });

      const sseErrOperator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-sse-err-op',
        kind: 'human',
        name: 'Live SSE Error Masking Operator',
        permissions: ['view.query'],
        issueApiToken: true,
        tokenLabel: 'sse-err-token',
      });

      const sseInFlightPollOperator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-sse-inflight-poll-op',
        kind: 'human',
        name: 'Live SSE In-Flight Poll Operator',
        permissions: ['view.query'],
        issueApiToken: true,
        tokenLabel: 'sse-inflight-poll-token',
      });

      const sseInFlightInitialOperator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b5d-sse-inflight-initial-op',
        kind: 'human',
        name: 'Live SSE In-Flight Initial Operator',
        permissions: ['view.query'],
        issueApiToken: true,
        tokenLabel: 'sse-inflight-initial-token',
      });

      const app = createOpcServer({ pool, bus });
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const decoder = new TextDecoder();

      const readUntil = async (
        reader: ReadableStreamDefaultReader<Uint8Array>,
        state: { buffer: string },
        predicate: (text: string) => boolean,
        timeoutMs: number,
      ): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate(state.buffer)) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            throw new Error(
              `Timed out waiting for SSE condition after ${timeoutMs}ms; buffer=${JSON.stringify(state.buffer)}`,
            );
          }
          let timerId: ReturnType<typeof setTimeout> | undefined;
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timerId = setTimeout(
                () =>
                  reject(
                    new Error(
                      `SSE reader.read() timed out after ${remaining}ms; buffer=${JSON.stringify(state.buffer)}`,
                    ),
                  ),
                remaining,
              );
            }),
          ]);
          if (timerId !== undefined) {
            clearTimeout(timerId);
          }
          if (chunk.done) {
            state.buffer += decoder.decode();
            return true;
          }
          state.buffer += decoder.decode(chunk.value, { stream: true });
        }
        return false;
      };

      try {
        // Sub-case A: Live token revocation terminates SSE BEFORE delivering post-revocation events
        const abortA = new AbortController();
        let readerA: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const resA = await fetch(
            `${address}/api/events/stream?pollIntervalMs=200&purpose=live.revocation.audit`,
            {
              headers: { authorization: `Bearer ${sseOperator.result.apiToken!}` },
              signal: abortA.signal,
            },
          );
          expect(resA.status).toBe(200);
          expect(resA.headers.get('content-type')).toContain('text/event-stream');
          expect(resA.body).not.toBeNull();

          readerA = resA.body!.getReader();
          const stateA = { buffer: '' };

          const endedEarly = await readUntil(
            readerA,
            stateA,
            (text) => text.includes('\n\n'),
            5_000,
          );
          expect(endedEarly).toBe(false);

          // Publish a pre-revocation task and verify the live non-once stream delivers it
          const preRevokeTask = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b5d-sse-pre-revoke-task',
            title: 'PRE_REVOKE_LIVE_TASK_MARKER',
            steps: [{ stepKey: 's1', title: 'Pre Revoke Step', executionTier: 'T1' }],
          });
          const endedBeforePre = await readUntil(
            readerA,
            stateA,
            (text) => text.includes(preRevokeTask.result.taskId),
            5_000,
          );
          expect(endedBeforePre).toBe(false);
          expect(stateA.buffer).toContain(preRevokeTask.result.taskId);

          // Revoke the bearer token in opc.api_token and publish a post-revocation task
          // inside the idle window immediately following delivery of the pre-revocation tick.
          await pool.query(
            `UPDATE opc.api_token
             SET revoked_at = clock_timestamp()
             WHERE company_id = $1 AND principal_id = $2`,
            [companyA.companyId, sseOperator.result.principalId],
          );
          const postRevokeTask = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b5d-sse-post-revoke-task',
            title: 'POST_REVOKE_SECRET_TASK_MARKER',
            steps: [{ stepKey: 's1', title: 'Post Revoke Step', executionTier: 'T1' }],
          });

          const closedAfterRevoke = await readUntil(readerA, stateA, () => false, 5_000);
          expect(closedAfterRevoke).toBe(true);
          expect(stateA.buffer).toContain('event: error');
          expect(stateA.buffer).toContain('Invalid, revoked, or expired bearer token');
          expect(stateA.buffer).not.toContain(postRevokeTask.result.taskId);
          expect(stateA.buffer).not.toContain('POST_REVOKE_SECRET_TASK_MARKER');
        } finally {
          if (readerA !== null) {
            await readerA.cancel().catch(() => {});
          }
          abortA.abort();
        }

        // Sub-case B: Unexpected non-OpcError polling failure emits masked "Stream read error"
        // and strictly omits sensitive internal PG diagnostic strings
        const abortB = new AbortController();
        let readerB: ReadableStreamDefaultReader<Uint8Array> | null = null;
        const originalPoolQuery = pool.query.bind(pool);
        let injectedPollingError = false;
        try {
          const resB = await fetch(
            `${address}/api/events/stream?pollIntervalMs=50&purpose=live.error.masking.audit`,
            {
              headers: { authorization: `Bearer ${sseErrOperator.result.apiToken!}` },
              signal: abortB.signal,
            },
          );
          expect(resB.status).toBe(200);
          expect(resB.headers.get('content-type')).toContain('text/event-stream');
          expect(resB.body).not.toBeNull();

          readerB = resB.body!.getReader();
          const stateB = { buffer: '' };

          const endedEarlyB = await readUntil(
            readerB,
            stateB,
            (text) => text.includes('\n\n'),
            5_000,
          );
          expect(endedEarlyB).toBe(false);

          const sensitiveMarker = 'PG_INTERNAL_SECRET_DIAGNOSTIC_XYZ';
          (pool as { query: typeof pool.query }).query = ((...args: unknown[]) => {
            const firstArg = args[0];
            const sqlText =
              typeof firstArg === 'string'
                ? firstArg
                : typeof firstArg === 'object' &&
                    firstArg !== null &&
                    'text' in firstArg &&
                    typeof (firstArg as { text: unknown }).text === 'string'
                  ? (firstArg as { text: string }).text
                  : '';
            if (!injectedPollingError && sqlText.includes('opc.api_token')) {
              injectedPollingError = true;
              return Promise.reject(
                new Error(`${sensitiveMarker}: synthetic socket failure on opc.api_token`),
              );
            }
            return (originalPoolQuery as (...a: unknown[]) => unknown)(...args);
          }) as typeof pool.query;

          const closedAfterError = await readUntil(readerB, stateB, () => false, 5_000);
          expect(injectedPollingError).toBe(true);
          expect(closedAfterError).toBe(true);
          expect(stateB.buffer).toContain('event: error');
          expect(stateB.buffer).toContain(JSON.stringify({ message: 'Stream read error' }));
          expect(stateB.buffer).not.toContain(sensitiveMarker);
          expect(stateB.buffer).not.toContain('synthetic socket failure');
        } finally {
          (pool as { query: typeof pool.query }).query = originalPoolQuery;
          if (readerB !== null) {
            await readerB.cancel().catch(() => {});
          }
          abortB.abort();
        }

        // Sub-case C (F-010): Coordinated in-flight polled batch revocation.
        // Pre-read bearer auth succeeds -> readEvents pauses on deterministic barrier ->
        // bearer is revoked AND a post-revocation event is committed -> barrier releases ->
        // readEvents genuinely returns the post-revocation event -> post-read bearer check
        // MUST drop the batch, emit event: error, close the socket, and write ZERO post-revocation frames!
        const abortC = new AbortController();
        let readerC: ReadableStreamDefaultReader<Uint8Array> | null = null;
        const origBusExecuteC = bus.execute.bind(bus);
        let releasePollBarrier: () => void = () => {};
        try {
          const resC = await fetch(
            `${address}/api/events/stream?pollIntervalMs=100&purpose=live.inflight.poll.audit`,
            {
              headers: { authorization: `Bearer ${sseInFlightPollOperator.result.apiToken!}` },
              signal: abortC.signal,
            },
          );
          expect(resC.status).toBe(200);
          expect(resC.headers.get('content-type')).toContain('text/event-stream');
          expect(resC.body).not.toBeNull();

          readerC = resC.body!.getReader();
          const stateC = { buffer: '' };

          const endedEarlyC = await readUntil(
            readerC,
            stateC,
            (text) => text.includes('\n\n'),
            5_000,
          );
          expect(endedEarlyC).toBe(false);

          const preInFlightTask = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b5d-sse-inflight-pre-task',
            title: 'INFLIGHT_PRE_REVOKE_LIVE_MARKER',
            steps: [{ stepKey: 's1', title: 'InFlight Pre Step', executionTier: 'T1' }],
          });
          const endedBeforePreC = await readUntil(
            readerC,
            stateC,
            (text) => text.includes(preInFlightTask.result.taskId),
            5_000,
          );
          expect(endedBeforePreC).toBe(false);
          expect(stateC.buffer).toContain(preInFlightTask.result.taskId);

          // Arm one-shot barrier on the next polled readEvents AFTER pre-read bearer check succeeds.
          let markPollEntered: () => void = () => {};
          const pollEnteredPromise = new Promise<void>((res) => {
            markPollEntered = res;
          });
          const pollReleasePromise = new Promise<void>((res) => {
            releasePollBarrier = res;
          });
          let pollBarrierArmed = true;
          let expectedPostPollTaskId: string | null = null;
          let fetchedPollBatchIncludedPostRevoke = false;

          (bus as { execute: typeof bus.execute }).execute = (async (req) => {
            const payload =
              typeof req.payload === 'object' && req.payload !== null
                ? (req.payload as Record<string, unknown>)
                : null;
            if (
              pollBarrierArmed &&
              req.command === 'QueryAuthorizedView' &&
              req.actorPrincipalId === sseInFlightPollOperator.result.principalId &&
              payload?.['view'] === 'ReadEvents'
            ) {
              pollBarrierArmed = false;
              markPollEntered();
              await pollReleasePromise;
              const execResult = await origBusExecuteC(req);
              const batch = execResult.result as {
                readonly events?: ReadonlyArray<{ readonly payload?: unknown; readonly aggregateId?: string | null }>;
              };
              if (
                expectedPostPollTaskId !== null &&
                Array.isArray(batch.events) &&
                batch.events.some(
                  (ev) =>
                    ev.aggregateId === expectedPostPollTaskId ||
                    JSON.stringify(ev.payload ?? {}).includes(expectedPostPollTaskId!),
                )
              ) {
                fetchedPollBatchIncludedPostRevoke = true;
              }
              return execResult;
            }
            return await origBusExecuteC(req);
          }) as typeof bus.execute;

          // Wait deterministically until the poll tick passed pre-read auth and entered readEvents.
          await Promise.race([
            pollEnteredPromise,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Timed out waiting for polled readEvents barrier')), 5_000),
            ),
          ]);

          // Revoke bearer token and commit a post-revocation event WHILE the poll read is in-flight.
          await pool.query(
            `UPDATE opc.api_token
             SET revoked_at = clock_timestamp()
             WHERE company_id = $1 AND principal_id = $2`,
            [companyA.companyId, sseInFlightPollOperator.result.principalId],
          );
          const inFlightPostTask = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b5d-sse-inflight-post-task',
            title: 'INFLIGHT_POST_REVOKE_SECRET_MARKER',
            steps: [{ stepKey: 's1', title: 'InFlight Post Step', executionTier: 'T1' }],
          });
          expectedPostPollTaskId = inFlightPostTask.result.taskId;

          // Release the paused readEvents so it fetches the post-revocation event and returns to routes.ts.
          releasePollBarrier();

          const closedAfterInFlightPoll = await readUntil(readerC, stateC, () => false, 5_000);
          expect(fetchedPollBatchIncludedPostRevoke).toBe(true);
          expect(closedAfterInFlightPoll).toBe(true);
          expect(stateC.buffer).toContain('event: error');
          expect(stateC.buffer).toContain('Invalid, revoked, or expired bearer token');
          expect(stateC.buffer).not.toContain(inFlightPostTask.result.taskId);
          expect(stateC.buffer).not.toContain('INFLIGHT_POST_REVOKE_SECRET_MARKER');
        } finally {
          releasePollBarrier();
          (bus as { execute: typeof bus.execute }).execute = origBusExecuteC;
          if (readerC !== null) {
            await readerC.cancel().catch(() => {});
          }
          abortC.abort();
        }

        // Sub-case D (F-010): Coordinated in-flight initial batch revocation.
        // Initial route bearer auth + configureEventSubscription succeed -> initial readEvents pauses
        // on deterministic barrier -> bearer is revoked AND post-revocation event is committed ->
        // initial readEvents genuinely returns the post-revocation event -> post-read bearer check
        // MUST fail with 401 UNAUTHORIZED BEFORE writeHead/SSE frames and write ZERO event frames!
        const origBusExecuteD = bus.execute.bind(bus);
        let releaseInitialBarrier: () => void = () => {};
        try {
          let markInitialEntered: () => void = () => {};
          const initialEnteredPromise = new Promise<void>((res) => {
            markInitialEntered = res;
          });
          const initialReleasePromise = new Promise<void>((res) => {
            releaseInitialBarrier = res;
          });
          let initialBarrierArmed = true;
          let expectedInitialPostTaskId: string | null = null;
          let fetchedInitialBatchIncludedPostRevoke = false;

          (bus as { execute: typeof bus.execute }).execute = (async (req) => {
            const payload =
              typeof req.payload === 'object' && req.payload !== null
                ? (req.payload as Record<string, unknown>)
                : null;
            if (
              initialBarrierArmed &&
              req.command === 'QueryAuthorizedView' &&
              req.actorPrincipalId === sseInFlightInitialOperator.result.principalId &&
              payload?.['view'] === 'ReadEvents'
            ) {
              initialBarrierArmed = false;
              markInitialEntered();
              await initialReleasePromise;
              const execResult = await origBusExecuteD(req);
              const batch = execResult.result as {
                readonly events?: ReadonlyArray<{ readonly payload?: unknown; readonly aggregateId?: string | null }>;
              };
              if (
                expectedInitialPostTaskId !== null &&
                Array.isArray(batch.events) &&
                batch.events.some(
                  (ev) =>
                    ev.aggregateId === expectedInitialPostTaskId ||
                    JSON.stringify(ev.payload ?? {}).includes(expectedInitialPostTaskId!),
                )
              ) {
                fetchedInitialBatchIncludedPostRevoke = true;
              }
              return execResult;
            }
            return await origBusExecuteD(req);
          }) as typeof bus.execute;

          const initialFetchPromise = fetch(
            `${address}/api/events/stream?afterSeq=0&pollIntervalMs=200&purpose=live.inflight.initial.audit`,
            {
              headers: { authorization: `Bearer ${sseInFlightInitialOperator.result.apiToken!}` },
            },
          );

          await Promise.race([
            initialEnteredPromise,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Timed out waiting for initial readEvents barrier')), 5_000),
            ),
          ]);

          await pool.query(
            `UPDATE opc.api_token
             SET revoked_at = clock_timestamp()
             WHERE company_id = $1 AND principal_id = $2`,
            [companyA.companyId, sseInFlightInitialOperator.result.principalId],
          );
          const initialPostTask = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'b5d-sse-inflight-initial-post-task',
            title: 'INITIAL_POST_REVOKE_SECRET_MARKER',
            steps: [{ stepKey: 's1', title: 'Initial Post Step', executionTier: 'T1' }],
          });
          expectedInitialPostTaskId = initialPostTask.result.taskId;

          releaseInitialBarrier();

          const resD = await initialFetchPromise;
          const bodyD = await resD.text();
          expect(fetchedInitialBatchIncludedPostRevoke).toBe(true);
          expect(resD.status).toBe(401);
          expect(JSON.parse(bodyD)).toMatchObject({
            error: {
              code: 'UNAUTHORIZED',
              message: 'Invalid, revoked, or expired bearer token',
            },
          });
          expect(bodyD).not.toContain('data:');
          expect(bodyD).not.toContain('event:');
          expect(bodyD).not.toContain(initialPostTask.result.taskId);
          expect(bodyD).not.toContain('INITIAL_POST_REVOKE_SECRET_MARKER');
        } finally {
          releaseInitialBarrier();
          (bus as { execute: typeof bus.execute }).execute = origBusExecuteD;
        }
      } finally {
        await app.close();
      }
    });
  });

  it('7. Governance Matrix Embedded Snapshot Integrity & Internal Consistency Check (F-006): verifies embedded v4.0.0 YAML digest, pinned external provenance tuple, 44/44 operation parity, 12/29/0/3 status rollups, and 12-for-12 Section 6.1 reconciliation', () => {
    // Scope boundary: this offline workspace check verifies the integrity of the embedded YAML
    // snapshot in Section 7 and its internal consistency with Sections 1, 4, 5, and 6.1. It does
    // NOT authenticate the external out-of-repo Founder design archive (.zip) or FILE_MANIFEST.json
    // bytes; holders of the external archive can verify those digests independently via Section 7.
    const auditDocPath = resolve(process.cwd(), 'docs/governance/API_AUTHORIZATION_MATRIX_AUDIT.md');
    const testFilePath = resolve(process.cwd(), 'tests/integration/batch5-api-auth-matrix.test.ts');
    const doc = readFileSync(auditDocPath, 'utf8');
    const testLineCount = readFileSync(testFilePath, 'utf8').split(/\r?\n/).length;

    // 1. Verify pinned upstream provenance tuple and reproducible external-archive verification commands in Section 7
    const sec7Start = doc.indexOf('## 7.');
    expect(sec7Start).toBeGreaterThan(-1);
    const sec7 = doc.slice(sec7Start);
    expect(sec7).toContain('OPC-OS-v4.0.0-draft-完整设计书.zip');
    expect(sec7).toContain('1,134,237');
    expect(sec7).toContain('a2be4bbcf76770bb618ae450e11e4177555959dd0f390b632bb2c1a38289e347');
    expect(sec7).toContain('OPC-OS-v4.0.0-draft/FILE_MANIFEST.json');
    expect(sec7).toContain('924eed51c50411121d5eed3c13da405386945caccb8b214bfa971c4dac52d2cd');
    expect(sec7).toContain('493');
    expect(sec7).toContain('8fe7db1db29ec6fae86dadf516472c58199d025d1b509b392bf18a37444466ee');
    expect(sec7).toContain('sha256sum');
    expect(sec7).toContain('Get-FileHash');

    // 2. Extract embedded YAML snapshot, normalize LF with trailing newline, verify exact byte length, lines, and SHA-256
    const yamlMatch = sec7.match(/```yaml\r?\n([\s\S]*?)\r?\n```/);
    expect(yamlMatch).not.toBeNull();
    const normalizedYaml = `${yamlMatch![1]!.replace(/\r\n/g, '\n')}\n`;
    expect(Buffer.byteLength(normalizedYaml, 'utf8')).toBe(9831);
    expect(normalizedYaml.split('\n').length - 1).toBe(281);
    expect(sha256Hex(normalizedYaml)).toBe(
      '8fe7db1db29ec6fae86dadf516472c58199d025d1b509b392bf18a37444466ee',
    );

    // 3. Parse all 44 operation keys from the embedded v4.0.0 YAML
    const yamlLines = normalizedYaml.split('\n');
    const opsStartIdx = yamlLines.indexOf('operations:');
    expect(opsStartIdx).toBeGreaterThan(-1);
    const yamlOps: string[] = [];
    for (let i = opsStartIdx + 1; i < yamlLines.length; i += 1) {
      const m = yamlLines[i]!.match(/^  ([A-Z][A-Za-z0-9]+):\s*$/);
      if (m !== null) {
        yamlOps.push(m[1]!);
      }
    }
    expect(yamlOps).toHaveLength(44);
    expect(new Set(yamlOps).size).toBe(44);

    // 4. Parse all 44 rows from Section 5 and verify 1-to-1 exact set parity with YAML operations
    const sec4Start = doc.indexOf('## 4.');
    const sec5Start = doc.indexOf('## 5.');
    const sec6Start = doc.indexOf('## 6.');
    expect(sec4Start).toBeGreaterThan(-1);
    expect(sec5Start).toBeGreaterThan(sec4Start);
    expect(sec6Start).toBeGreaterThan(sec5Start);
    const sec4 = doc.slice(sec4Start, sec5Start);
    const sec5 = doc.slice(sec5Start, sec6Start);

    // Verify RearmCompany independent-approval delta is explicitly documented in Section 4
    expect(sec4).toContain('RearmCompany');
    expect(sec4).toContain('approver_principal_id !== stopper_principal_id');

    const rowRegex =
      /^\|\s*(\d+)\s*\|\s*\*\*`([A-Z][A-Za-z0-9]+)`\*\*\s*\|\s*\*\*`(VERIFIED|PARTIAL|BLOCKED|NOT_STARTED)`\*\*\s*\|/gm;
    const section5Rows: Array<{
      readonly index: number;
      readonly op: string;
      readonly status: 'VERIFIED' | 'PARTIAL' | 'BLOCKED' | 'NOT_STARTED';
    }> = [];
    for (const m of sec5.matchAll(rowRegex)) {
      section5Rows.push({
        index: Number.parseInt(m[1]!, 10),
        op: m[2]!,
        status: m[3]! as 'VERIFIED' | 'PARTIAL' | 'BLOCKED' | 'NOT_STARTED',
      });
    }
    expect(section5Rows).toHaveLength(44);
    expect(section5Rows.map((r) => r.index)).toEqual(
      Array.from({ length: 44 }, (_, idx) => idx + 1),
    );
    expect([...section5Rows.map((r) => r.op)].sort()).toEqual([...yamlOps].sort());

    const byStatus = {
      VERIFIED: section5Rows.filter((r) => r.status === 'VERIFIED').map((r) => r.op),
      PARTIAL: section5Rows.filter((r) => r.status === 'PARTIAL').map((r) => r.op),
      BLOCKED: section5Rows.filter((r) => r.status === 'BLOCKED').map((r) => r.op),
      NOT_STARTED: section5Rows.filter((r) => r.status === 'NOT_STARTED').map((r) => r.op),
    };
    expect(byStatus.VERIFIED).toHaveLength(12);
    expect(byStatus.PARTIAL).toHaveLength(29);
    expect(byStatus.BLOCKED).toHaveLength(0);
    expect(byStatus.NOT_STARTED).toHaveLength(3);
    expect(byStatus.PARTIAL).toContain('RearmCompany');
    expect(byStatus.VERIFIED).not.toContain('RearmCompany');

    // 5. Parse Section 1 rollup counts & operation lists and assert exact match with Section 5
    const sec1Start = doc.indexOf('## 1.');
    const sec2Start = doc.indexOf('## 2.');
    expect(sec1Start).toBeGreaterThan(-1);
    expect(sec2Start).toBeGreaterThan(sec1Start);
    const sec1 = doc.slice(sec1Start, sec2Start);

    const statusLineRegex =
      /^\|\s*\*\*`(VERIFIED|PARTIAL|BLOCKED|NOT_STARTED)`\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|\s*(.+)\s*\|$/gm;
    const rollupCounts = new Map<string, { readonly count: number; readonly ops: string[] }>();
    for (const m of sec1.matchAll(statusLineRegex)) {
      const statusKey = m[1]!;
      const count = Number.parseInt(m[2]!, 10);
      const cell = m[3]!;
      const opMatches = [...cell.matchAll(/`([A-Z][A-Za-z0-9]+)`/g)]
        .map((om) => om[1]!)
        .filter((token) => yamlOps.includes(token));
      rollupCounts.set(statusKey, { count, ops: opMatches });
    }
    expect(rollupCounts.get('VERIFIED')?.count).toBe(byStatus.VERIFIED.length);
    expect(rollupCounts.get('PARTIAL')?.count).toBe(byStatus.PARTIAL.length);
    expect(rollupCounts.get('BLOCKED')?.count).toBe(byStatus.BLOCKED.length);
    expect(rollupCounts.get('NOT_STARTED')?.count).toBe(byStatus.NOT_STARTED.length);
    expect([...(rollupCounts.get('VERIFIED')?.ops ?? [])].sort()).toEqual(
      [...byStatus.VERIFIED].sort(),
    );
    expect([...(rollupCounts.get('PARTIAL')?.ops ?? [])].sort()).toEqual(
      [...byStatus.PARTIAL].sort(),
    );
    expect([...(rollupCounts.get('NOT_STARTED')?.ops ?? [])].sort()).toEqual(
      [...byStatus.NOT_STARTED].sort(),
    );

    const totalMatch = sec1.match(/^\|\s*\*\*TOTAL\*\*\s*\|\s*\*\*(\d+)\*\*\s*\|/m);
    expect(totalMatch).not.toBeNull();
    expect(Number.parseInt(totalMatch![1]!, 10)).toBe(44);

    // 6. Parse Section 6.1 VERIFIED reconciliation table and assert exact 12-for-12 match & valid test line ranges
    const sec61Start = doc.indexOf('### 6.1');
    expect(sec61Start).toBeGreaterThan(sec6Start);
    const sec61 = doc.slice(sec61Start, sec7Start);

    const sec61RowRegex = /^\|\s*(\d+)\s*\|\s*\*\*`([A-Z][A-Za-z0-9]+)`\*\*\s*\|(.+)\|$/gm;
    const reconciledOps: string[] = [];
    const reconciledIndices: number[] = [];
    for (const m of sec61.matchAll(sec61RowRegex)) {
      reconciledIndices.push(Number.parseInt(m[1]!, 10));
      reconciledOps.push(m[2]!);
      const rest = m[3]!;
      for (const lm of rest.matchAll(/\(`L(\d+)-(\d+)`\)/g)) {
        const start = Number.parseInt(lm[1]!, 10);
        const end = Number.parseInt(lm[2]!, 10);
        expect(start, `Invalid line range L${start}-${end} for ${m[2]}`).toBeGreaterThan(0);
        expect(end, `Invalid line range L${start}-${end} for ${m[2]}`).toBeGreaterThanOrEqual(
          start,
        );
        expect(end, `Line range L${start}-${end} exceeds test EOF (${testLineCount})`).toBeLessThanOrEqual(
          testLineCount,
        );
      }
    }
    expect(reconciledIndices).toEqual(Array.from({ length: 12 }, (_, idx) => idx + 1));
    expect(reconciledOps).toHaveLength(byStatus.VERIFIED.length);
    expect([...reconciledOps].sort()).toEqual([...byStatus.VERIFIED].sort());
  });

  it('8. CommandBus DENY Audit Deduplication (F-002): degradation transition denial without capability.publish commits exact +1 DENY audit row (no outer wrapper double-write)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const { registerProviderAccount } = await import('../../packages/kernel/src/index.js');
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Continuity Audit Dedup Tenant',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-f002-boot',
      });

      const noPublishHuman = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5d-f002-no-publish',
        kind: 'human',
        name: 'Viewer Without Publish Grant',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      const acct = await registerProviderAccount(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5d-f002-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-b5d-f002-1',
        credentialRef: 'vault://b5d/f002/1',
      });

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        const regRes = await app.inject({
          method: 'POST',
          url: '/api/continuity/plans',
          headers: { authorization: `Bearer ${company.founderToken!}` },
          payload: {
            providerKey: 'openai-primary',
            primaryAccountId: acct.result.providerAccountId,
            fallbackTargets: [],
            max429BackoffMs: 5_000,
            emergencyReserveSlots: 2,
            agingThresholdSeconds: 60,
            idempotencyKey: 'b5d-f002-reg-plan',
          },
        });
        expect(regRes.statusCode).toBe(201);
        const createdPlan = regRes.json() as { planId: string; version: number };

        const totalDeniesBefore = await countDeniedAudits(pool, company.companyId);
        const principalDeniesBefore = await countDeniedAudits(pool, company.companyId, {
          principalId: noPublishHuman.result.principalId,
          operation: 'PublishCapability',
        });

        const denyRes = await app.inject({
          method: 'POST',
          url: `/api/continuity/plans/${createdPlan.planId}/degradation`,
          headers: { authorization: `Bearer ${noPublishHuman.result.apiToken!}` },
          payload: {
            expectedVersion: createdPlan.version,
            nextTier: 'CAPACITY_LIMITED',
            triggerReason: 'Unauthorized degradation attempt without capability.publish',
            idempotencyKey: 'b5d-f002-degrad-unauth',
          },
        });
        expect(denyRes.statusCode).toBe(403);
        expect(denyRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // Exact +1 DENY row across the entire company (NOT +2 from bus + continuity wrapper!)
        expect(await countDeniedAudits(pool, company.companyId)).toBe(totalDeniesBefore + 1);
        expect(
          await countDeniedAudits(pool, company.companyId, {
            principalId: noPublishHuman.result.principalId,
            operation: 'PublishCapability',
          }),
        ).toBe(principalDeniesBefore + 1);

        const latestDenyRes = await pool.query<{
          readonly target_type: string;
          readonly target_id: string | null;
        }>(
          `SELECT target_type, target_id
           FROM opc.audit_log
           WHERE company_id = $1 AND decision = 'DENY' AND principal_id = $2
           ORDER BY created_at DESC, id DESC
           LIMIT 2`,
          [company.companyId, noPublishHuman.result.principalId],
        );
        expect(latestDenyRes.rows).toHaveLength(1);
        expect(latestDenyRes.rows[0]).toEqual({
          target_type: 'provider_continuity_plan',
          target_id: createdPlan.planId,
        });
      } finally {
        await app.close();
      }
    });
  });

  it('9. Authorization-Only Preflight Without Synthetic Key Collisions (F-004): prior commands using __preflight_ready_binding__:<k> or __preflight_review_ref__:<k> do not break READY or reviewRef requests', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Preflight Collision Tenant',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b5d-f004-boot',
      });

      const producerService = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5d-f004-producer',
        kind: 'service',
        name: 'F-004 Service Producer',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'view.query',
        ],
        issueApiToken: true,
      });
      const independentApprover = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5d-f004-approver',
        kind: 'human',
        name: 'F-004 Independent Approver',
        permissions: ['action.approve', 'view.query'],
        issueApiToken: true,
      });

      // A. READY preflight collision test: prior TransitionTask uses '__preflight_ready_binding__:k1'
      const task1 = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5d-f004-task-1',
        title: 'Task 1 Prior Synthetic Key',
        steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
      });
      const task2 = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'b5d-f004-task-2',
        title: 'Task 2 Subsequent READY',
        steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
      });

      // Valid prior TransitionTask using the exact previously colliding synthetic key
      const priorTransition = await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: task1.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: '__preflight_ready_binding__:k1',
      });
      expect(priorTransition.result.status).toBe('READY');

      // B. Setup two pending approvals for reviewRef collision test
      const setupApproval = async (prefix: string) => {
        const t = await createTask(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: `${prefix}-task`,
          title: `${prefix} Approval Task`,
          steps: [{ stepKey: 's1', title: 'Action Step', executionTier: 'T3' }],
        });
        await transitionTask(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          taskId: t.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `${prefix}-ready`,
        });
        const c = await claimStep(bus, {
          companyId: company.companyId,
          actorPrincipalId: producerService.result.principalId,
          stepId: t.result.steps[0]!.stepId,
          idempotencyKey: `${prefix}-claim`,
        });
        const prep = await prepareAction(bus, {
          companyId: company.companyId,
          actorPrincipalId: producerService.result.principalId,
          taskId: t.result.taskId,
          stepId: t.result.steps[0]!.stepId,
          runId: c.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `${prefix}-biz`,
          params: { url: `https://hooks.example.test/${prefix}`, amount: 10 },
          requiresApproval: true,
          idempotencyKey: `${prefix}-prep`,
        });
        return prep.result;
      };

      const prep1 = await setupApproval('b5d-f004-app1');
      const prep2 = await setupApproval('b5d-f004-app2');

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // Subsequent READY transition for task2 with idempotencyKey 'k1' MUST succeed (NOT 409 IDEMPOTENCY_CONFLICT)
        const ready2Res = await app.inject({
          method: 'POST',
          url: `/api/tasks/${task2.result.taskId}/transition`,
          headers: { authorization: `Bearer ${company.founderToken!}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'k1',
          },
        });
        expect(ready2Res.statusCode).toBe(200);
        expect(ready2Res.json()).toMatchObject({
          taskId: task2.result.taskId,
          status: 'READY',
          replayed: false,
        });

        // Idempotent replay with 'k1' succeeds cleanly
        const ready2Replay = await app.inject({
          method: 'POST',
          url: `/api/tasks/${task2.result.taskId}/transition`,
          headers: { authorization: `Bearer ${company.founderToken!}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'k1',
          },
        });
        expect(ready2Replay.statusCode).toBe(200);
        expect(ready2Replay.json()).toMatchObject({
          taskId: task2.result.taskId,
          status: 'READY',
          replayed: true,
        });

        // Conflicting payload under real key 'k1' STILL triggers authoritative 409 IDEMPOTENCY_CONFLICT
        const readyConflict = await app.inject({
          method: 'POST',
          url: `/api/tasks/${task1.result.taskId}/transition`,
          headers: { authorization: `Bearer ${company.founderToken!}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'k1',
          },
        });
        expect(readyConflict.statusCode).toBe(409);
        expect(readyConflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });

        // Fetch authentic reviewRef for approval 2
        const listRes = await app.inject({
          method: 'GET',
          url: '/api/approvals',
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
        });
        expect(listRes.statusCode).toBe(200);
        const approval2Listing = (
          listRes.json() as {
            approvals: Array<{ approvalId: string; reviewRef: string }>;
          }
        ).approvals.find((item) => item.approvalId === prep2.approvalId!);
        expect(approval2Listing?.reviewRef).toBeTruthy();

        // Valid prior ApproveAction using exact previously colliding synthetic key '__preflight_review_ref__:k2'
        const priorApproveRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prep1.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            expectedParamsHash: prep1.paramsHash,
            idempotencyKey: '__preflight_review_ref__:k2',
          },
        });
        expect(priorApproveRes.statusCode).toBe(200);

        // Subsequent ApproveAction with reviewRef and idempotencyKey 'k2' MUST succeed (NOT 409 IDEMPOTENCY_CONFLICT)
        const approve2Res = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prep2.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: approval2Listing!.reviewRef,
            idempotencyKey: 'k2',
          },
        });
        expect(approve2Res.statusCode).toBe(200);
        expect(approve2Res.json()).toMatchObject({
          approvalId: prep2.approvalId!,
          status: 'ACTIVE',
          replayed: false,
        });

        // Idempotent replay of approval 2 with reviewRef and 'k2' succeeds cleanly
        const approve2Replay = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prep2.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            reviewRef: approval2Listing!.reviewRef,
            idempotencyKey: 'k2',
          },
        });
        expect(approve2Replay.statusCode).toBe(200);
        expect(approve2Replay.json()).toMatchObject({
          approvalId: prep2.approvalId!,
          status: 'ACTIVE',
          replayed: true,
        });

        // Conflicting payload under real key 'k2' STILL triggers authoritative 409 IDEMPOTENCY_CONFLICT
        const approveConflict = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prep1.approvalId!}/approve`,
          headers: { authorization: `Bearer ${independentApprover.result.apiToken!}` },
          payload: {
            expectedParamsHash: prep1.paramsHash,
            idempotencyKey: 'k2',
          },
        });
        expect(approveConflict.statusCode).toBe(409);
        expect(approveConflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
      } finally {
        await app.close();
      }
    });
  });
});
