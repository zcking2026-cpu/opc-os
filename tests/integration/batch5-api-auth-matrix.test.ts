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
  generateApiToken, getActionIntent,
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
  OpcError, actionId,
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

  it('7. Governance Matrix Embedded Snapshot Integrity & Internal Consistency Check (F-006): verifies embedded v4.0.0 YAML digest, pinned external provenance tuple, 44/44 operation parity, 14/27/0/3 status rollups, and 14-for-14 Section 6.1 reconciliation', () => {
    // Scope boundary: this offline workspace check verifies the integrity of the embedded YAML snapshot
    // in Section 7 and its internal consistency with Sections 1, 4, 5, and 6.1. It does NOT authenticate
    // the external out-of-repo Founder design archive (.zip) or FILE_MANIFEST.json bytes (see Section 7).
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
    const expectedVerifiedOps = [
      'ApproveAction',
      'CompileManifest',
      'CreateTask',
      'ProposeBlueprint',
      'ProposeMemory',
      'ReadEvents',
      'ReconcileAction',
      'RecordCapabilityEvaluation',
      'StopCompany',
      'TransitionBlueprint',
      'TransitionIdentity',
      'TransitionManifest',
      'TransitionTask',
      'VerifyStep',
    ];
    expect(byStatus.VERIFIED).toHaveLength(14);
    expect([...byStatus.VERIFIED].sort()).toEqual(expectedVerifiedOps);
    expect(byStatus.PARTIAL).toHaveLength(27);
    expect(byStatus.BLOCKED).toHaveLength(0);
    expect(byStatus.NOT_STARTED).toHaveLength(3);
    expect([...byStatus.NOT_STARTED].sort()).toEqual([
      'CloseEnvelope',
      'CreateSession',
      'TransitionSession',
    ]);
    expect(byStatus.PARTIAL).toContain('RearmCompany');
    expect(byStatus.VERIFIED).not.toContain('RearmCompany');
    expect(byStatus.VERIFIED).toContain('CreateTask');
    expect(byStatus.PARTIAL).not.toContain('CreateTask');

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

    // 6. Parse Section 6.1 VERIFIED reconciliation table and assert exact 14-for-14 match & valid test line ranges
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
    expect(reconciledIndices).toEqual(Array.from({ length: 14 }, (_, idx) => idx + 1));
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

  it('10. Matrix #36 TransitionManifest Full Live HTTP Proof (all 6 routes: evaluate, trial, activate, deprecate, retire, revoke — 401, .strict() 400, 403+DENY, 2/3-domain SoD, foreign==absent 404 parity, apiToken receipt redaction, revoke fencing)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const {
        compileManifest,
        installInitialOrgBlueprint,
        proposeBlueprint,
        reviewBlueprint,
      } = await import('../../packages/org/src/index.js');
      const bus = new CommandBus(pool);

      const companyA = await bootstrapCompany(pool, {
        companyName: 'Manifest Matrix Alpha',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b54-t10-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Manifest Matrix Beta',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b54-t10-boot-b',
      });

      const orgA = await installInitialOrgBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-org-a',
      });
      const mediaOrgA = orgA.result.orgs.media.id;

      const orgB = await installInitialOrgBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t10-org-b',
      });
      const mediaOrgB = orgB.result.orgs.media.id;

      // Distinct principals for 3-domain SoD (author != compiler != evaluator != releaseApprover)
      const hrAuthor = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-author',
        kind: 'human',
        name: 'HR Author A',
        permissions: ['agent.lifecycle.manage', 'view.query', 'step.claim', 'step.result.submit'],
        issueApiToken: true,
      });
      const hrCompiler = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-compiler',
        kind: 'human',
        name: 'HR Compiler A',
        permissions: ['agent.lifecycle.manage', 'view.query', 'step.claim', 'step.result.submit'],
        issueApiToken: true,
      });
      const hrEvaluator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-evaluator',
        kind: 'human',
        name: 'HR Evaluator A',
        permissions: ['agent.lifecycle.manage', 'view.query', 'step.claim', 'step.result.submit'],
        issueApiToken: true,
      });
      const hrApprover = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-approver',
        kind: 'human',
        name: 'HR Release Approver A',
        permissions: ['agent.lifecycle.manage', 'view.query', 'step.claim', 'step.result.submit'],
        issueApiToken: true,
      });
      const noGrantHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-no-grant',
        kind: 'human',
        name: 'Human Without HR Grant',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const activeAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t10-agent',
        kind: 'agent',
        name: 'Unprivileged Agent A',
        agentLifecycle: 'ACTIVE',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      // Seed Company B foreign manifest for cross-tenant foreign == absent 404 parity checks
      const compilerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t10-compiler-b',
        kind: 'human',
        name: 'HR Compiler B',
        permissions: ['agent.lifecycle.manage', 'view.query', 'step.claim'],
        issueApiToken: true,
      });
      const bpB = await proposeBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t10-bp-b',
        blueprintKey: 'beta.worker',
        homeOrgId: mediaOrgB,
        roleRef: 'role://beta/worker',
        missionRef: 'mission://beta/worker',
        gapRationale: 'Foreign tenant worker',
        costComparison: '0',
        requestedGrants: ['step.claim'],
        allowedOperations: ['ClaimStep'],
        touchedDomains: ['media'],
      });
      await reviewBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: compilerB.result.principalId,
        idempotencyKey: 'b54-t10-rev-b',
        blueprintId: bpB.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      const manifestB = await compileManifest(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: compilerB.result.principalId,
        idempotencyKey: 'b54-t10-comp-b',
        blueprintId: bpB.result.blueprintId,
      });

      // Seed two COMPILED manifests in Company A:
      // manifest1 -> full evaluate -> trial -> activate -> deprecate -> retire
      // manifest2 -> evaluate -> trial -> activate -> revoke (with live token + active lease fencing)
      const seedCompiledManifest = async (tag: string) => {
        const bp = await proposeBlueprint(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrAuthor.result.principalId,
          idempotencyKey: `b54-t10-bp-${tag}`,
          blueprintKey: `media.worker.${tag}`,
          homeOrgId: mediaOrgA,
          roleRef: `role://media/worker-${tag}`,
          missionRef: `mission://media/worker-${tag}`,
          gapRationale: `Need worker ${tag}`,
          costComparison: '100',
          requestedGrants: ['step.claim', 'step.result.submit', 'view.query'],
          allowedOperations: ['ClaimStep', 'SubmitStepOutcome', 'QueryAuthorizedView'],
          touchedDomains: ['media'],
          trialBudgetCapMicroUsd: microUsd(500_000n),
        });
        await reviewBlueprint(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrCompiler.result.principalId,
          idempotencyKey: `b54-t10-rev-${tag}`,
          blueprintId: bp.result.blueprintId,
          decision: 'APPROVE',
          expectedStateVersion: 1,
        });
        const compiled = await compileManifest(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrCompiler.result.principalId,
          idempotencyKey: `b54-t10-comp-${tag}`,
          blueprintId: bp.result.blueprintId,
        });
        return compiled.result;
      };

      const manifest1 = await seedCompiledManifest('m1');
      const manifest2 = await seedCompiledManifest('m2');
      const absentManifestId = randomUUID();

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        const sixRoutes: ReadonlyArray<{
          readonly action: 'evaluate' | 'trial' | 'activate' | 'deprecate' | 'retire' | 'revoke';
          readonly validBody: Record<string, unknown>;
        }> = [
          {
            action: 'evaluate',
            validBody: {
              decision: 'PASS_TO_TRIAL',
              expectedStateVersion: 1,
              rubricRef: 'rubric://b54-t10',
            },
          },
          {
            action: 'trial',
            validBody: {
              agentName: 'Probe Trial Agent',
              issueApiToken: true,
            },
          },
          {
            action: 'activate',
            validBody: {
              expectedStateVersion: 2,
            },
          },
          {
            action: 'deprecate',
            validBody: {
              expectedStateVersion: 3,
              reason: 'Planned deprecation',
            },
          },
          {
            action: 'retire',
            validBody: {
              expectedStateVersion: 4,
              reason: 'Planned retirement',
            },
          },
          {
            action: 'revoke',
            validBody: {
              expectedStateVersion: 3,
              reason: 'Emergency revocation',
            },
          },
        ];

        // A. All 6 live routes: 401 UNAUTHORIZED, .strict() 400 VALIDATION_ERROR,
        //    Agent & Human-no-grant 403+DENY across same/foreign/absent,
        //    and Authorized foreign==absent byte-identical 404 parity!
        for (const rt of sixRoutes) {
          // 1) Unauthenticated -> 401 UNAUTHORIZED
          const unauthRes = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${manifest1.manifestId}/${rt.action}`,
            payload: { ...rt.validBody, idempotencyKey: `b54-t10-401-${rt.action}` },
          });
          expect(unauthRes.statusCode, `401 ${rt.action}`).toBe(401);
          expect(unauthRes.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

          // 2) .strict() unknown field -> 400 VALIDATION_ERROR
          const strictRes = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${manifest1.manifestId}/${rt.action}`,
            headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
            payload: {
              ...rt.validBody,
              forgedExtraField: 'must-reject',
              idempotencyKey: `b54-t10-strict-${rt.action}`,
            },
          });
          expect(strictRes.statusCode, `.strict() ${rt.action}`).toBe(400);
          expect(strictRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

          // 3) Agent & Human-no-grant -> 403 FORBIDDEN + exact +1 DENY audit across same/foreign/absent
          for (const unauthActor of [
            { label: 'agent', principal: activeAgent.result },
            { label: 'human-no-grant', principal: noGrantHuman.result },
          ] as const) {
            const deniesBefore = await countDeniedAudits(pool, companyA.companyId, {
              principalId: unauthActor.principal.principalId,
              operation: 'ManageAgentLifecycle',
            });
            const sameRes = await app.inject({
              method: 'POST',
              url: `/api/hr/manifests/${manifest1.manifestId}/${rt.action}`,
              headers: { authorization: `Bearer ${unauthActor.principal.apiToken!}` },
              payload: {
                ...rt.validBody,
                idempotencyKey: `b54-t10-403-same-${unauthActor.label}-${rt.action}`,
              },
            });
            const foreignRes = await app.inject({
              method: 'POST',
              url: `/api/hr/manifests/${manifestB.result.manifestId}/${rt.action}`,
              headers: { authorization: `Bearer ${unauthActor.principal.apiToken!}` },
              payload: {
                ...rt.validBody,
                idempotencyKey: `b54-t10-403-foreign-${unauthActor.label}-${rt.action}`,
              },
            });
            const absentRes = await app.inject({
              method: 'POST',
              url: `/api/hr/manifests/${absentManifestId}/${rt.action}`,
              headers: { authorization: `Bearer ${unauthActor.principal.apiToken!}` },
              payload: {
                ...rt.validBody,
                idempotencyKey: `b54-t10-403-absent-${unauthActor.label}-${rt.action}`,
              },
            });
            expect(sameRes.statusCode, `403 same ${unauthActor.label} ${rt.action}`).toBe(403);
            expect(foreignRes.statusCode, `403 foreign ${unauthActor.label} ${rt.action}`).toBe(403);
            expect(absentRes.statusCode, `403 absent ${unauthActor.label} ${rt.action}`).toBe(403);
            expect(sameRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
            expect(foreignRes.json()).toEqual(sameRes.json());
            expect(absentRes.json()).toEqual(sameRes.json());
            expect(
              await countDeniedAudits(pool, companyA.companyId, {
                principalId: unauthActor.principal.principalId,
                operation: 'ManageAgentLifecycle',
              }),
              `DENY count ${unauthActor.label} ${rt.action}`,
            ).toBe(deniesBefore + 3);
          }

          // 4) Authorized caller: foreign vs absent -> byte-identical 404 NOT_FOUND_OR_FORBIDDEN
          const authForeign = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${manifestB.result.manifestId}/${rt.action}`,
            headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
            payload: { ...rt.validBody, idempotencyKey: `b54-t10-404-foreign-${rt.action}` },
          });
          const authAbsent = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${absentManifestId}/${rt.action}`,
            headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
            payload: { ...rt.validBody, idempotencyKey: `b54-t10-404-absent-${rt.action}` },
          });
          expect(authForeign.statusCode, `404 foreign ${rt.action}`).toBe(404);
          expect(authAbsent.statusCode, `404 absent ${rt.action}`).toBe(404);
          expect(authForeign.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
          expect(authForeign.json(), `404 parity ${rt.action}`).toEqual(authAbsent.json());
        }

        // B. 2-domain SoD on /evaluate (author AND compiler rejected 403 SEPARATION_OF_DUTIES_VIOLATION + DENY)
        for (const [label, colluder] of [
          ['author', hrAuthor.result],
          ['compiler', hrCompiler.result],
        ] as const) {
          const deniesBefore = await countDeniedAudits(pool, companyA.companyId, {
            principalId: colluder.principalId,
            operation: 'ManageAgentLifecycle',
          });
          const sodEvalRes = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${manifest1.manifestId}/evaluate`,
            headers: { authorization: `Bearer ${colluder.apiToken!}` },
            payload: {
              decision: 'PASS_TO_TRIAL',
              expectedStateVersion: 1,
              rubricRef: `rubric://collude-${label}`,
              idempotencyKey: `b54-t10-sod-eval-${label}`,
            },
          });
          expect(sodEvalRes.statusCode, `2-domain SoD ${label}`).toBe(403);
          expect(sodEvalRes.json()).toMatchObject({
            error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
          });
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: colluder.principalId,
              operation: 'ManageAgentLifecycle',
            }),
          ).toBe(deniesBefore + 1);
        }

        // Independent evaluator passes manifest1 COMPILED -> TRIAL
        const evalOk1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: 1,
            rubricRef: 'rubric://independent-pass-1',
            idempotencyKey: 'b54-t10-eval-ok-1',
          },
        });
        expect(evalOk1.statusCode).toBe(200);
        expect(evalOk1.json()).toMatchObject({ state: 'TRIAL', stateVersion: 2 });

        // C. /trial returns one-time apiToken, while opc.command_receipt & getCommandResult redact apiToken: null
        const trialKey1 = 'b54-t10-trial-ok-1';
        const trialRes1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/trial`,
          headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
          payload: {
            agentName: 'Trial Worker M1',
            issueApiToken: true,
            tokenLabel: 'trial-m1',
            idempotencyKey: trialKey1,
          },
        });
        expect(trialRes1.statusCode).toBe(201);
        const trialBody1 = trialRes1.json() as {
          agentPrincipalId: string;
          apiToken: string | null;
        };
        expect(typeof trialBody1.apiToken).toBe('string');
        expect(trialBody1.apiToken!.startsWith('opc_tok_')).toBe(true);

        const trialReceipt1 = await getCommandResult(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrEvaluator.result.principalId,
          operation: 'ManageAgentLifecycle',
          idempotencyKey: trialKey1,
        });
        expect(trialReceipt1.result.result).toMatchObject({
          agentPrincipalId: trialBody1.agentPrincipalId,
          apiToken: null,
        });
        expect(JSON.stringify(trialReceipt1.result.result)).not.toContain(trialBody1.apiToken!);

        const trialReplay1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/trial`,
          headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
          payload: {
            agentName: 'Trial Worker M1',
            issueApiToken: true,
            tokenLabel: 'trial-m1',
            idempotencyKey: trialKey1,
          },
        });
        expect(trialReplay1.statusCode).toBe(200);
        expect(trialReplay1.json()).toMatchObject({ replayed: true, apiToken: null });

        // D. 3-domain SoD on /activate (author, compiler, AND evaluator all rejected 403 + exact +1 DENY)
        for (const [label, colluder] of [
          ['author', hrAuthor.result],
          ['compiler', hrCompiler.result],
          ['evaluator', hrEvaluator.result],
        ] as const) {
          const deniesBefore = await countDeniedAudits(pool, companyA.companyId, {
            principalId: colluder.principalId,
            operation: 'ManageAgentLifecycle',
          });
          const sodActRes = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${manifest1.manifestId}/activate`,
            headers: { authorization: `Bearer ${colluder.apiToken!}` },
            payload: {
              expectedStateVersion: 2,
              idempotencyKey: `b54-t10-sod-act-${label}`,
            },
          });
          expect(sodActRes.statusCode, `3-domain SoD ${label}`).toBe(403);
          expect(sodActRes.json()).toMatchObject({
            error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
          });
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: colluder.principalId,
              operation: 'ManageAgentLifecycle',
            }),
          ).toBe(deniesBefore + 1);
        }

        // Independent 4th principal activates manifest1 -> ACTIVE, then /deprecate -> DEPRECATED, /retire -> RETIRED
        const actOk1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/activate`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            expectedStateVersion: 2,
            idempotencyKey: 'b54-t10-act-ok-1',
          },
        });
        expect(actOk1.statusCode).toBe(200);
        expect(actOk1.json()).toMatchObject({
          manifest: { state: 'ACTIVE', stateVersion: 3 },
        });

        const depOk1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/deprecate`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            expectedStateVersion: 3,
            reason: 'Superseded by v2',
            idempotencyKey: 'b54-t10-dep-ok-1',
          },
        });
        expect(depOk1.statusCode).toBe(200);
        expect(depOk1.json()).toMatchObject({ state: 'DEPRECATED', stateVersion: 4 });

        // While bound agent still holds an active binding, /retire fails closed with 409 CONFLICT_CAS.
        const retBlocked1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/retire`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            expectedStateVersion: 4,
            reason: 'Premature retire while agent bound',
            idempotencyKey: 'b54-t10-ret-blocked-1',
          },
        });
        expect(retBlocked1.statusCode).toBe(409);
        expect(retBlocked1.json()).toMatchObject({ error: { code: 'CONFLICT_CAS' } });

        // Drain and retire the bound trial agent (ACTIVE -> SUSPENDED -> RETIRED) to revoke its binding.
        const suspBound1 = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${trialBody1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'SUSPENDED',
            reason: 'Preparing manifest retirement',
            idempotencyKey: 'b54-t10-susp-bound-1',
          },
        });
        expect(suspBound1.statusCode).toBe(200);
        const retireBound1 = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${trialBody1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'RETIRED',
            reason: 'Retiring bound agent before manifest sunset',
            idempotencyKey: 'b54-t10-ret-bound-1',
          },
        });
        expect(retireBound1.statusCode).toBe(200);

        const retOk1 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest1.manifestId}/retire`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            expectedStateVersion: 4,
            reason: 'Graceful sunset',
            idempotencyKey: 'b54-t10-ret-ok-1',
          },
        });
        expect(retOk1.statusCode).toBe(200);
        expect(retOk1.json()).toMatchObject({ state: 'RETIRED', stateVersion: 5 });

        // E. /revoke on manifest2 fences active lease, revokes token + binding, and quarantines bound agent
        const evalOk2 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest2.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: 1,
            rubricRef: 'rubric://independent-pass-2',
            idempotencyKey: 'b54-t10-eval-ok-2',
          },
        });
        expect(evalOk2.statusCode).toBe(200);

        const trialRes2 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest2.manifestId}/trial`,
          headers: { authorization: `Bearer ${hrEvaluator.result.apiToken!}` },
          payload: {
            agentName: 'Revokable Worker M2',
            issueApiToken: true,
            tokenLabel: 'trial-m2',
            idempotencyKey: 'b54-t10-trial-ok-2',
          },
        });
        expect(trialRes2.statusCode).toBe(201);
        const trialBody2 = trialRes2.json() as {
          agentPrincipalId: string;
          apiToken: string;
        };

        const actOk2 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest2.manifestId}/activate`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            expectedStateVersion: 2,
            idempotencyKey: 'b54-t10-act-ok-2',
          },
        });
        expect(actOk2.statusCode).toBe(200);

        // Verify agent M2 bearer works and holds an active lease before revoke
        const preRevokeSession = await app.inject({
          method: 'GET',
          url: '/api/session',
          headers: { authorization: `Bearer ${trialBody2.apiToken}` },
        });
        expect(preRevokeSession.statusCode).toBe(200);

        const leaseTask = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t10-lease-task',
          title: 'Manifest Revoke Fence Task',
          steps: [{ stepKey: 's1', title: 'Fenced Step', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: leaseTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'b54-t10-lease-ready',
        });
        const m2Claim = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: trialBody2.agentPrincipalId as PrincipalId,
          stepId: leaseTask.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t10-m2-claim',
        });

        const revokeRes2 = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${manifest2.manifestId}/revoke`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            expectedStateVersion: 3,
            reason: 'Incident containment revoke',
            idempotencyKey: 'b54-t10-revoke-ok-2',
          },
        });
        expect(revokeRes2.statusCode).toBe(200);
        expect(revokeRes2.json()).toMatchObject({
          manifest: { state: 'REVOKED', stateVersion: 4 },
          revokedTokenCount: 1,
          quarantinedPrincipalIds: [trialBody2.agentPrincipalId],
          revokedLeaseIds: [m2Claim.result.leaseId],
        });
        expect((revokeRes2.json() as { revokedBindingIds: string[] }).revokedBindingIds.length).toBeGreaterThanOrEqual(1);

        // Post-revoke: bearer token immediately rejected 401, lease deactivated+revoked, heartbeat FORBIDDEN
        const postRevokeSession = await app.inject({
          method: 'GET',
          url: '/api/session',
          headers: { authorization: `Bearer ${trialBody2.apiToken}` },
        });
        expect(postRevokeSession.statusCode).toBe(401);

        const leaseStateRes = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
          'SELECT active, revoked FROM opc.lease WHERE company_id = $1 AND id = $2',
          [companyA.companyId, m2Claim.result.leaseId],
        );
        expect(leaseStateRes.rows[0]).toEqual({ active: false, revoked: true });

        await expectOpcErrorCode(
          submitStepOutcome(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: trialBody2.agentPrincipalId as PrincipalId,
            stepId: leaseTask.result.steps[0]!.stepId,
            runId: m2Claim.result.runId,
            leaseId: m2Claim.result.leaseId,
            fencingEpoch: m2Claim.result.fencingEpoch,
            kind: 'heartbeat',
            leaseTtlMs: 30_000,
            idempotencyKey: 'b54-t10-post-revoke-hb',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
      } finally {
        await app.close();
      }
    });
  });

  it('11. Matrix #37 TransitionIdentity Full Live HTTP Proof (POST /api/hr/agents/:id/lifecycle — 401, .strict() 400, non-agent 400, 403+DENY, foreign==absent 404 parity, CREATED->ACTIVE SoD bypass 409, SUSPENDED temp bearer denial + lease fencing + resume, QUARANTINED token revoke, 7-blocker RETIRED 409->200)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const {
        activateManifest,
        compileManifest,
        detachConsumer,
        evaluateManifest,
        installInitialOrgBlueprint,
        prepareHandoff,
        proposeBlueprint,
        rejectHandoff,
        reviewBlueprint,
        startManifestTrial,
        subscribeConsumer,
      } = await import('../../packages/org/src/index.js');
      const {
        cancelQueuedTicket,
        reconcileFact,
        requestGatewaySlot,
      } = await import('../../packages/kernel/src/index.js');
      const bus = new CommandBus(pool);

      const companyA = await bootstrapCompany(pool, {
        companyName: 'Identity Matrix Alpha',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b54-t11-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Identity Matrix Beta',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b54-t11-boot-b',
      });

      const orgA = await installInitialOrgBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-org-a',
      });
      const engOrgA = orgA.result.orgs.engineering.id;

      const hrAuthor = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-author',
        kind: 'human',
        name: 'HR Author',
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
        ],
        issueApiToken: true,
      });
      const hrCompiler = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-compiler',
        kind: 'human',
        name: 'HR Compiler',
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
        ],
        issueApiToken: true,
      });
      const hrEvaluator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-evaluator',
        kind: 'human',
        name: 'HR Evaluator',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
      });
      const hrApprover = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-approver',
        kind: 'human',
        name: 'HR Approver',
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'action.reconcile',
        ],
        issueApiToken: true,
      });
      const noGrantHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-no-grant',
        kind: 'human',
        name: 'Viewer Human',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const callerAgent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t11-caller-agent',
        kind: 'agent',
        name: 'Caller Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const foreignAgentB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t11-foreign-agent',
        kind: 'agent',
        name: 'Foreign Agent B',
        agentLifecycle: 'ACTIVE',
        permissions: ['view.query'],
        issueApiToken: true,
      });

      const provisionTrialAgent = async (tag: string) => {
        const bp = await proposeBlueprint(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrAuthor.result.principalId,
          idempotencyKey: `b54-t11-bp-${tag}`,
          blueprintKey: `eng.agent.${tag}`,
          homeOrgId: engOrgA,
          roleRef: `role://eng/${tag}`,
          missionRef: `mission://eng/${tag}`,
          gapRationale: `Provision ${tag}`,
          costComparison: '100',
          requestedGrants: [
            'view.query',
            'task.create',
            'step.claim',
            'step.result.submit',
            'action.prepare',
            'action.commit',
            'org.request.route',
          ],
          allowedOperations: [
            'QueryAuthorizedView',
            'CreateTask',
            'ClaimStep',
            'SubmitStepOutcome',
            'PrepareAction',
            'CommitAction',
            'RouteOrgRequest',
          ],
          touchedDomains: ['engineering'],
          trialBudgetCapMicroUsd: microUsd(2_000_000n),
        });
        await reviewBlueprint(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrCompiler.result.principalId,
          idempotencyKey: `b54-t11-rev-${tag}`,
          blueprintId: bp.result.blueprintId,
          decision: 'APPROVE',
          expectedStateVersion: 1,
        });
        const compiled = await compileManifest(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrCompiler.result.principalId,
          idempotencyKey: `b54-t11-comp-${tag}`,
          blueprintId: bp.result.blueprintId,
        });
        const evaluated = await evaluateManifest(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrEvaluator.result.principalId,
          idempotencyKey: `b54-t11-eval-${tag}`,
          manifestId: compiled.result.manifestId,
          decision: 'PASS_TO_TRIAL',
          expectedStateVersion: 1,
          rubricRef: `rubric://${tag}`,
        });
        const trial = await startManifestTrial(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrEvaluator.result.principalId,
          idempotencyKey: `b54-t11-trial-${tag}`,
          manifestId: evaluated.result.manifestId,
          agentName: `Agent ${tag}`,
          issueApiToken: true,
          tokenLabel: `tok-${tag}`,
        });
        const tokRow = await pool.query<{ readonly id: string }>(
          'SELECT id FROM opc.api_token WHERE company_id = $1 AND principal_id = $2 AND token_hash = $3',
          [companyA.companyId, trial.result.agentPrincipalId, hashApiToken(trial.result.apiToken!)],
        );
        expect(tokRow.rows).toHaveLength(1);
        return {
          bindingId: trial.result.bindingId,
          tokenId: tokRow.rows[0]!.id,
          manifestId: evaluated.result.manifestId,
          agentPrincipalId: trial.result.agentPrincipalId,
          apiToken: trial.result.apiToken!,
        };
      };

      const agent1 = await provisionTrialAgent('id1');
      const agent2 = await provisionTrialAgent('id2');
      const absentAgentId = randomUUID();

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // A. 401 UNAUTHORIZED
        const unauthRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
          payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: 'b54-t11-401' },
        });
        expect(unauthRes.statusCode).toBe(401);
        expect(unauthRes.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

        // B. .strict() 400 VALIDATION_ERROR
        const strictRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'SUSPENDED',
            injectedExtra: true,
            idempotencyKey: 'b54-t11-strict',
          },
        });
        expect(strictRes.statusCode).toBe(400);
        expect(strictRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // C. Non-agent target -> 400 VALIDATION_ERROR
        const nonAgentRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${noGrantHuman.result.principalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: 'b54-t11-non-agent' },
        });
        expect(nonAgentRes.statusCode).toBe(400);
        expect(nonAgentRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // D. Agent & Human-no-grant -> 403 FORBIDDEN + DENY across same/foreign/absent
        for (const unauthActor of [
          { label: 'agent', principal: callerAgent.result },
          { label: 'human-no-grant', principal: noGrantHuman.result },
        ] as const) {
          const deniesBefore = await countDeniedAudits(pool, companyA.companyId, {
            principalId: unauthActor.principal.principalId,
            operation: 'ManageAgentLifecycle',
          });
          const same403 = await app.inject({
            method: 'POST',
            url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
            headers: { authorization: `Bearer ${unauthActor.principal.apiToken!}` },
            payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: `b54-t11-403-same-${unauthActor.label}` },
          });
          const foreign403 = await app.inject({
            method: 'POST',
            url: `/api/hr/agents/${foreignAgentB.result.principalId}/lifecycle`,
            headers: { authorization: `Bearer ${unauthActor.principal.apiToken!}` },
            payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: `b54-t11-403-foreign-${unauthActor.label}` },
          });
          const absent403 = await app.inject({
            method: 'POST',
            url: `/api/hr/agents/${absentAgentId}/lifecycle`,
            headers: { authorization: `Bearer ${unauthActor.principal.apiToken!}` },
            payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: `b54-t11-403-absent-${unauthActor.label}` },
          });
          expect(same403.statusCode).toBe(403);
          expect(foreign403.statusCode).toBe(403);
          expect(absent403.statusCode).toBe(403);
          expect(same403.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
          expect(foreign403.json()).toEqual(same403.json());
          expect(absent403.json()).toEqual(same403.json());
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: unauthActor.principal.principalId,
              operation: 'ManageAgentLifecycle',
            }),
          ).toBe(deniesBefore + 3);
        }

        // E. Foreign == Absent byte-identical 404 NOT_FOUND_OR_FORBIDDEN parity
        const foreign404 = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${foreignAgentB.result.principalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: 'b54-t11-404-foreign' },
        });
        const absent404 = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${absentAgentId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: 'b54-t11-404-absent' },
        });
        expect(foreign404.statusCode).toBe(404);
        expect(absent404.statusCode).toBe(404);
        expect(foreign404.json()).toEqual({
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Agent principal not found or access denied',
          },
        });
        expect(foreign404.json()).toEqual(absent404.json());

        // F. Manifest-bound CREATED -> ACTIVE direct bypass blocked 409 INVALID_STATE_TRANSITION
        const bypass409 = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: { targetLifecycle: 'ACTIVE', idempotencyKey: 'b54-t11-bypass-409' },
        });
        expect(bypass409.statusCode).toBe(409);
        expect(bypass409.json()).toMatchObject({ error: { code: 'INVALID_STATE_TRANSITION' } });

        // Properly activate agent1 via 3-domain SoD activateManifest
        await activateManifest(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrApprover.result.principalId,
          idempotencyKey: 'b54-t11-act-1',
          manifestId: agent1.manifestId,
          expectedStateVersion: 2,
        });

        // G. SUSPENDED: temporary bearer denial + lease fencing while PRESERVING token row for resume (F-005 contract)
        const task1 = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-task-1',
          title: 'Suspend Fence Task',
          steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: task1.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'b54-t11-task-1-ready',
        });
        const claim1 = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent1.agentPrincipalId,
          stepId: task1.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t11-claim-1',
        });
        expect(
          (
            await app.inject({
              method: 'GET',
              url: '/api/session',
              headers: { authorization: `Bearer ${agent1.apiToken}` },
            })
          ).statusCode,
        ).toBe(200);

        const suspendRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'SUSPENDED',
            reason: 'Temporary pause for review',
            idempotencyKey: 'b54-t11-suspend-1',
          },
        });
        expect(suspendRes.statusCode).toBe(200);
        expect(suspendRes.json()).toMatchObject({
          agentLifecycle: 'SUSPENDED',
          active: false,
          revokedTokenCount: 0,
          revokedLeaseIds: [claim1.result.leaseId],
        });

        // Bearer temporarily denied (401 because principal.active = false), token row NOT revoked in DB!
        expect(
          (
            await app.inject({
              method: 'GET',
              url: '/api/session',
              headers: { authorization: `Bearer ${agent1.apiToken}` },
            })
          ).statusCode,
        ).toBe(401);
        const suspendedTokenRow = await pool.query<{ readonly revoked_at: Date | null }>(
          'SELECT revoked_at FROM opc.api_token WHERE company_id = $1 AND id = $2',
          [companyA.companyId, agent1.tokenId],
        );
        expect(suspendedTokenRow.rows).toHaveLength(1);
        expect(suspendedTokenRow.rows[0]!.revoked_at).toBeNull();

        // Resume SUSPENDED -> ACTIVE restores bearer access using the preserved token!
        const resumeRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'ACTIVE',
            reason: 'Resume after review',
            idempotencyKey: 'b54-t11-resume-1',
          },
        });
        expect(resumeRes.statusCode).toBe(200);
        expect(resumeRes.json()).toMatchObject({ agentLifecycle: 'ACTIVE', active: true });
        expect(
          (
            await app.inject({
              method: 'GET',
              url: '/api/session',
              headers: { authorization: `Bearer ${agent1.apiToken}` },
            })
          ).statusCode,
        ).toBe(200);

        // H. QUARANTINED: persisted token revocation + active lease fencing
        const claim1b = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent1.agentPrincipalId,
          stepId: task1.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t11-claim-1b',
        });
        const quarantineRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent1.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'QUARANTINED',
            reason: 'Security anomaly',
            idempotencyKey: 'b54-t11-quarantine-1',
          },
        });
        expect(quarantineRes.statusCode).toBe(200);
        expect(quarantineRes.json()).toMatchObject({
          agentLifecycle: 'QUARANTINED',
          active: false,
          revokedTokenCount: 1,
          revokedLeaseIds: [claim1b.result.leaseId],
        });
        expect(
          (
            await app.inject({
              method: 'GET',
              url: '/api/session',
              headers: { authorization: `Bearer ${agent1.apiToken}` },
            })
          ).statusCode,
        ).toBe(401);
        const quarantinedTokenRow = await pool.query<{ readonly revoked_at: Date | null }>(
          'SELECT revoked_at FROM opc.api_token WHERE company_id = $1 AND id = $2',
          [companyA.companyId, agent1.tokenId],
        );
        expect(quarantinedTokenRow.rows).toHaveLength(1);
        expect(quarantinedTokenRow.rows[0]!.revoked_at).not.toBeNull();

        // I. 7-blocker RETIRED: 409 CONFLICT_CAS with all 7 categories -> clear all 7 -> 200 RETIRED + token & binding revocation
        await activateManifest(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrApprover.result.principalId,
          idempotencyKey: 'b54-t11-act-2',
          manifestId: agent2.manifestId,
          expectedStateVersion: 2,
        });

        const env2 = await openEnvelope(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-env-2',
          accountId: companyA.budgetAccountId,
          ownerPrincipalId: agent2.agentPrincipalId,
          capMicroUsd: microUsd(1_000_000n),
        });
        const prodTask = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          idempotencyKey: 'b54-t11-prod-task',
          title: 'Agent2 Producer Task',
          envelopeId: env2.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Action Step', executionTier: 'T2' }],
        });
        const consTask = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-cons-task',
          title: 'Downstream Consumer Task',
          steps: [{ stepKey: 'c1', title: 'Consume', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: prodTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'b54-t11-prod-ready',
        });
        const claim2 = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          stepId: prodTask.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t11-claim-2',
        });
        const ticket2 = await requestGatewaySlot(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          taskId: prodTask.result.taskId,
          stepId: prodTask.result.steps[0]!.stepId,
          runId: claim2.result.runId,
          leaseId: claim2.result.leaseId,
          requestKind: 'http.post',
          requestKey: 'b54-t11-req-2',
          idempotencyKey: 'b54-t11-ticket-2',
        });
        const resv2 = await reserveBudget(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-resv-2',
          envelopeId: env2.result.envelopeId,
          taskId: prodTask.result.taskId,
          stepId: prodTask.result.steps[0]!.stepId,
          amountMicroUsd: microUsd(50_000n),
        });
        const prep2 = await prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          idempotencyKey: 'b54-t11-prep-2',
          taskId: prodTask.result.taskId,
          stepId: prodTask.result.steps[0]!.stepId,
          runId: claim2.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: 'b54-t11-biz',
          params: { url: 'https://hooks.example.test/retire' },
          requiresApproval: false,
          reservationId: resv2.result.reservationId,
          estimatedCostMicroUsd: microUsd(50_000n),
        });
        const commit2 = await commitAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          idempotencyKey: 'b54-t11-commit-2',
          actionIntentId: prep2.result.actionIntentId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: claim2.result.fencingEpoch,
        });
        await markAttemptHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          idempotencyKey: 'b54-t11-handoff-mark',
          dispatchAttemptId: commit2.result.dispatchAttemptId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: claim2.result.fencingEpoch,
        });
        await recordHandedOffAttemptUnknown(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          idempotencyKey: 'b54-t11-unknown',
          dispatchAttemptId: commit2.result.dispatchAttemptId,
          errorDetail: 'Timeout awaiting webhook response',
        });
        const sub2 = await subscribeConsumer(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-sub-2',
          producerTaskId: prodTask.result.taskId,
          consumerTaskId: consTask.result.taskId,
          consumerPrincipalId: agent2.agentPrincipalId,
        });
        const handoff2 = await prepareHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent2.agentPrincipalId,
          idempotencyKey: 'b54-t11-hoff-2',
          taskId: prodTask.result.taskId,
          newOwnerId: companyA.founderPrincipalId,
          packageRef: 'pkg://b54-t11',
          packagePayload: { state: 'handover' },
        });

        // Direct ACTIVE -> RETIRED jump blocked 409 INVALID_STATE_TRANSITION; must suspend first
        const activeToRetireRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent2.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'RETIRED',
            unknownDependencies: 1,
            idempotencyKey: 'b54-t11-active-retire-blocked',
          },
        });
        expect(activeToRetireRes.statusCode).toBe(409);
        expect(activeToRetireRes.json()).toMatchObject({
          error: { code: 'INVALID_STATE_TRANSITION' },
        });

        const suspend2Res = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent2.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'SUSPENDED',
            reason: 'Draining for retirement',
            idempotencyKey: 'b54-t11-suspend-2',
          },
        });
        expect(suspend2Res.statusCode).toBe(200);

        // Attempt SUSPENDED -> RETIRED with all 7 blockers active -> 409 CONFLICT_CAS listing all 7 categories!
        const retireBlockedRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent2.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'RETIRED',
            unknownDependencies: 1,
            idempotencyKey: 'b54-t11-retire-blocked',
          },
        });
        expect(retireBlockedRes.statusCode).toBe(409);
        const blockedBody = retireBlockedRes.json() as {
          error: {
            code: string;
            details: {
              blocked: boolean;
              blockingCategories: string[];
              counts: Record<string, number>;
            };
          };
        };
        expect(blockedBody.error.code).toBe('CONFLICT_CAS');
        expect(blockedBody.error.details.blocked).toBe(true);
        expect(blockedBody.error.details.blockingCategories).toHaveLength(7);
        expect([...blockedBody.error.details.blockingCategories].sort()).toEqual([
          'activeConsumers',
          'openObligations',
          'unknownDependencies',
          'unreleasedResources',
          'unresolvedEffects',
          'unsettledCosts',
          'untransferredResponsibilities',
        ]);

        // Clear all 7 blockers cleanly
        await rejectHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-hoff-rej',
          handoffId: handoff2.result.handoffId,
          reason: 'Clearing before retirement',
        });
        await detachConsumer(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-sub-detach',
          subscriptionId: sub2.result.subscriptionId,
        });
        await cancelQueuedTicket(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t11-ticket-cancel',
          ticketId: ticket2.result.ticketId,
          reason: 'Clearing unreleased ticket before agent retirement',
        });
        await reconcileFact(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: hrApprover.result.principalId,
          idempotencyKey: 'b54-t11-reconcile-2',
          dispatchAttemptId: commit2.result.dispatchAttemptId,
          resolvedAttemptStatus: 'NO_EFFECT',
          evidenceRef: 'ev://no-effect-retire',
          releaseReservationOnNoEffect: true,
        });
        const prodTaskVersionRes = await pool.query<{ readonly version: string | number }>(
          'SELECT version FROM opc.task WHERE company_id = $1 AND id = $2',
          [companyA.companyId, prodTask.result.taskId],
        );
        const prodTaskVersion = Number(prodTaskVersionRes.rows[0]!.version);
        const cancelProdTaskRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${prodTask.result.taskId}/transition`,
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            targetStatus: 'CANCELLED',
            expectedVersion: prodTaskVersion,
            reason: 'Clearing obligations for agent retirement',
            idempotencyKey: 'b54-t11-cancel-prod-task',
          },
        });
        expect(cancelProdTaskRes.statusCode).toBe(200);

        const readyCheck = await app.inject({
          method: 'GET',
          url: `/api/hr/agents/${agent2.agentPrincipalId}/retirement-check`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
        });
        expect(readyCheck.statusCode).toBe(200);
        expect(readyCheck.json()).toMatchObject({ ready: true, totalBlockers: 0 });

        // Now RETIRED succeeds 200 and revokes both API token and manifest binding!
        const retireOkRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${agent2.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${hrApprover.result.apiToken!}` },
          payload: {
            targetLifecycle: 'RETIRED',
            reason: 'Clean retirement after draining all 7 blockers',
            idempotencyKey: 'b54-t11-retire-ok',
          },
        });
        expect(retireOkRes.statusCode).toBe(200);
        expect(retireOkRes.json()).toMatchObject({
          agentLifecycle: 'RETIRED',
          active: false,
          revokedTokenCount: 1,
          revokedBindingCount: 1,
        });
        expect(
          (
            await app.inject({
              method: 'GET',
              url: '/api/session',
              headers: { authorization: `Bearer ${agent2.apiToken}` },
            })
          ).statusCode,
        ).toBe(401);
        const retiredTokenRes = await pool.query<{ readonly revoked_at: Date | null }>(
          'SELECT revoked_at FROM opc.api_token WHERE company_id = $1 AND id = $2',
          [companyA.companyId, agent2.tokenId],
        );
        expect(retiredTokenRes.rows).toHaveLength(1);
        expect(retiredTokenRes.rows[0]!.revoked_at).not.toBeNull();
        const retiredBindingRes = await pool.query<{ readonly revoked_at: Date | null }>(
          'SELECT revoked_at FROM opc.agent_instance_binding WHERE company_id = $1 AND id = $2',
          [companyA.companyId, agent2.bindingId],
        );
        expect(retiredBindingRes.rows).toHaveLength(1);
        expect(retiredBindingRes.rows[0]!.revoked_at).not.toBeNull();
      } finally {
        await app.close();
      }
    });
  });

  it('12. Batch 5.4 Security Hardening Regressions (auto handler DENY + ClaimStep 1-row dedupe, CreateTask T0 pre-auth, VerifyStep pre-auth ordering, foreign==absent 404 parity across ReconcileAction/VerifyStep/ProposeMemory/MemoryLineage/RecordCapabilityEvaluation/Events/ArtifactOwnership, HR creation ID rejection, ReadEvents SSE dual-hex redaction on new & historical outbox rows, WakeStep READ_ONLY freeze, and .strict() HTTP schemas)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const {
        DeterministicEmbeddingProvider,
      } = await import('../../packages/gateway/src/index.js');
      const {
        promoteMemory,
        proposeMemory,
        registerCapabilityVersion,
        verifyMemory,
      } = await import('../../packages/evolution/src/index.js');
      const {
        pauseTask,
        rearmCompany,
        registerProviderAccount,
        replanTask,
        stopCompany,
        wakeDueWaits,
      } = await import('../../packages/kernel/src/index.js');
      const {
        compileManifest,
        evaluateManifest,
        proposeBlueprint,
        reviewBlueprint,
      } = await import('../../packages/org/src/index.js');
      const {
        registerContinuityPlan,
        transitionDegradationTier,
      } = await import('../../packages/operations/src/index.js');

      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const companyA = await bootstrapCompany(pool, {
        companyName: 'Hardening Regressions Alpha',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b54-t12-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Hardening Regressions Beta',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b54-t12-boot-b',
      });

      const noGrantHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-no-grant',
        kind: 'human',
        name: 'No Grant Human',
        permissions: [],
        issueApiToken: true,
      });
      const viewerOnlyHuman = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-viewer',
        kind: 'human',
        name: 'Viewer Only Human',
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const createdAgentWithVerifyAndCreate = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-created-agent',
        kind: 'agent',
        name: 'Created Agent',
        agentLifecycle: 'CREATED',
        permissions: ['task.create', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      // Activate principal.active=true while keeping agent_lifecycle='CREATED' so bearer auth succeeds and CommandBus executionRevoked check is exercised!
      await pool.query(
        `UPDATE opc.principal SET active = true WHERE company_id = $1 AND id = $2`,
        [companyA.companyId, createdAgentWithVerifyAndCreate.result.principalId],
      );

      const activeWorkerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-worker-a',
        kind: 'agent',
        name: 'Active Worker A',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
        issueApiToken: true,
      });
      const drainedWorkerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-drained-a',
        kind: 'agent',
        name: 'Drained Worker A',
        agentLifecycle: 'ACTIVE',
        permissions: ['step.claim', 'view.query'],
        issueApiToken: true,
      });
      await pool.query(
        `UPDATE opc.principal SET claims_blocked = true WHERE company_id = $1 AND id = $2`,
        [companyA.companyId, drainedWorkerA.result.principalId],
      );

      const independentReviewerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-rev-a',
        kind: 'human',
        name: 'Independent Reviewer A',
        permissions: ['step.verify', 'action.reconcile', 'org.request.route', 'view.query'],
        issueApiToken: true,
      });

      // Seed Company B foreign resources (step, dispatchAttempt, capabilityVersion, eventSubscription)
      const workerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t12-worker-b',
        kind: 'agent',
        name: 'Worker B',
        agentLifecycle: 'ACTIVE',
        permissions: ['step.claim', 'step.result.submit', 'action.prepare', 'action.commit', 'org.request.route', 'view.query'],
        issueApiToken: true,
      });
      const taskB = await createTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t12-task-b',
        title: 'Foreign Task B',
        steps: [{ stepKey: 's1', title: 'Foreign Step B', executionTier: 'T2' }],
      });
      await transitionTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        taskId: taskB.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'b54-t12-task-b-ready',
      });
      const claimB = await claimStep(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: workerB.result.principalId,
        stepId: taskB.result.steps[0]!.stepId,
        idempotencyKey: 'b54-t12-claim-b',
      });
      const prepB = await prepareAction(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: 'b54-t12-prep-b',
        taskId: taskB.result.taskId,
        stepId: taskB.result.steps[0]!.stepId,
        runId: claimB.result.runId,
        capabilityRef: 'webhook.post',
        businessKey: 'b54-t12-biz-b',
        params: { url: 'https://hooks.beta.test/run' },
        requiresApproval: false,
      });
      const commitB = await commitAction(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: 'b54-t12-commit-b',
        actionIntentId: prepB.result.actionIntentId,
        leaseId: claimB.result.leaseId,
        fencingEpoch: claimB.result.fencingEpoch,
      });
      const capB = await registerCapabilityVersion(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: 'b54-t12-cap-b',
        slug: 'beta.private.tool',
        kind: 'Tool',
        contentHash: sha256Hex('beta-tool-v1'),
      });
      const subB = await configureEventSubscription(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        purpose: 'beta.private.stream',
      });
      // Seed additional Company B foreign assets (artifact, memory, HR blueprint & manifest) before companyB is stopped in 1d
      const artifactB = await registerArtifact(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: workerB.result.principalId,
        taskId: taskB.result.taskId,
        stepId: taskB.result.steps[0]!.stepId,
        runId: claimB.result.runId,
        leaseId: claimB.result.leaseId,
        fencingEpoch: claimB.result.fencingEpoch,
        logicalId: 'beta-private-artifact',
        contentHash: sha256Hex('beta-private-artifact-bytes'),
        storageRef: 'artifacts/beta-private-artifact.txt',
        byteLength: 27,
        mediaType: 'text/plain',
        idempotencyKey: 'b54-t12-art-b',
      });
      const memB = await proposeMemory(bus, embedder, {
        companyId: companyB.companyId,
        actorPrincipalId: workerB.result.principalId,
        idempotencyKey: 'b54-t12-mem-b',
        scopeRef: 'org:beta',
        factKey: 'beta.private.fact',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Beta Private Memory',
        contentText: 'Private tenant B memory content',
        sourceRef: 'doc:beta-mem-1',
      });
      const hrReviewerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t12-hr-rev-b',
        kind: 'human',
        name: 'HR Reviewer B',
        permissions: ['agent.lifecycle.manage', 'view.query'],
      });
      const bpB = await proposeBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t12-bp-b',
        blueprintKey: 'beta.private.bp',
        homeOrgId: companyB.rootOrgId,
        roleRef: 'role://beta/agent',
        missionRef: 'mission://beta/agent',
        gapRationale: 'Foreign tenant blueprint fixture',
        costComparison: '100',
        requestedGrants: ['view.query'],
        allowedOperations: ['QueryAuthorizedView'],
        touchedDomains: ['engineering'],
        trialBudgetCapMicroUsd: microUsd(100_000n),
      });
      await reviewBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: hrReviewerB.result.principalId,
        idempotencyKey: 'b54-t12-bp-b-rev',
        blueprintId: bpB.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      const manifestB = await compileManifest(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: hrReviewerB.result.principalId,
        idempotencyKey: 'b54-t12-man-b',
        blueprintId: bpB.result.blueprintId,
      });

      // Seed Company A HR fixtures (approved blueprint + evaluated manifest) for F-003 creation-ID HTTP probes
      const hrReviewerA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-hr-rev-a',
        kind: 'human',
        name: 'HR Reviewer A',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
      });
      const hrEvaluatorA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-hr-eval-a',
        kind: 'human',
        name: 'HR Evaluator A',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
      });
      const bpForCompileA = await proposeBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-bp-a-compile',
        blueprintKey: 'alpha.f003.compile',
        homeOrgId: companyA.rootOrgId,
        roleRef: 'role://alpha/compile',
        missionRef: 'mission://alpha/compile',
        gapRationale: 'F-003 compile route target fixture',
        costComparison: '100',
        requestedGrants: ['view.query'],
        allowedOperations: ['QueryAuthorizedView'],
        touchedDomains: ['engineering'],
        trialBudgetCapMicroUsd: microUsd(100_000n),
      });
      await reviewBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: hrReviewerA.result.principalId,
        idempotencyKey: 'b54-t12-bp-a-compile-rev',
        blueprintId: bpForCompileA.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      const bpForTrialA = await proposeBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-bp-a-trial',
        blueprintKey: 'alpha.f003.trial',
        homeOrgId: companyA.rootOrgId,
        roleRef: 'role://alpha/trial',
        missionRef: 'mission://alpha/trial',
        gapRationale: 'F-003 trial route target fixture',
        costComparison: '100',
        requestedGrants: ['view.query'],
        allowedOperations: ['QueryAuthorizedView'],
        touchedDomains: ['engineering'],
        trialBudgetCapMicroUsd: microUsd(100_000n),
      });
      await reviewBlueprint(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: hrReviewerA.result.principalId,
        idempotencyKey: 'b54-t12-bp-a-trial-rev',
        blueprintId: bpForTrialA.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
      });
      const compiledForTrialA = await compileManifest(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: hrReviewerA.result.principalId,
        idempotencyKey: 'b54-t12-man-a-trial',
        blueprintId: bpForTrialA.result.blueprintId,
      });
      const manifestForTrialA = await evaluateManifest(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: hrEvaluatorA.result.principalId,
        idempotencyKey: 'b54-t12-man-a-trial-eval',
        manifestId: compiledForTrialA.result.manifestId,
        decision: 'PASS_TO_TRIAL',
        expectedStateVersion: 1,
        rubricRef: 'rubric://f003-trial',
      });

      // Seed Company A task (with NO step_result yet!)
      const taskNoResultA = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-task-a',
        title: 'Task Without Result A',
        steps: [{ stepKey: 's1', title: 'Pending Step A', executionTier: 'T1' }],
      });

      // 1. CommandBus automatic handler DENY audit proofs:
      // 1a. ValidatePlan & ActivatePlanRevision SoD (lca-router.ts) -> exact +1 DENY each
      const draftPlan = await proposePlan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: activeWorkerA.result.principalId,
        taskId: taskNoResultA.result.taskId,
        steps: [{ stepKey: 's1' }],
        idempotencyKey: 'b54-t12-plan-prop',
      });
      const deniesBeforePlanVal = await countDeniedAudits(pool, companyA.companyId, {
        principalId: activeWorkerA.result.principalId,
        operation: 'RouteOrgRequest',
      });
      await expectOpcErrorCode(
        validatePlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          planVersionId: draftPlan.result.planVersionId,
          decision: 'VALIDATE',
          expectedVersion: draftPlan.result.version,
          idempotencyKey: 'b54-t12-plan-self-val',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      expect(
        await countDeniedAudits(pool, companyA.companyId, {
          principalId: activeWorkerA.result.principalId,
          operation: 'RouteOrgRequest',
        }),
      ).toBe(deniesBeforePlanVal + 1);

      // Exercise replanTask handler SoD (proposer === actor) and pauseTask human-only handler FORBIDDEN -> exact +1 DENY each
      const deniesBeforeReplanSod = await countDeniedAudits(pool, companyA.companyId, {
        principalId: companyA.founderPrincipalId,
        operation: 'RouteOrgRequest',
      });
      await expectOpcErrorCode(
        replanTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: taskNoResultA.result.taskId,
          expectedVersion: 1,
          expectedPlanVersion: 1,
          proposerPrincipalId: companyA.founderPrincipalId,
          changeSummary: 'Self-proposed replan should fail SoD',
          reuseStepKeys: ['s1'],
          idempotencyKey: 'b54-t12-replan-sod',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      expect(
        await countDeniedAudits(pool, companyA.companyId, {
          principalId: companyA.founderPrincipalId,
          operation: 'RouteOrgRequest',
        }),
      ).toBe(deniesBeforeReplanSod + 1);

      const agentWithTransition = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'b54-t12-agent-trans',
        kind: 'agent',
        name: 'Agent With Transition Grant',
        agentLifecycle: 'ACTIVE',
        permissions: ['task.transition'],
      });
      const deniesBeforeAgentPause = await countDeniedAudits(pool, companyA.companyId, {
        principalId: agentWithTransition.result.principalId,
        operation: 'TransitionTask',
      });
      await expectOpcErrorCode(
        pauseTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentWithTransition.result.principalId,
          taskId: taskNoResultA.result.taskId,
          expectedVersion: 1,
          reason: 'Agents cannot pause tasks',
          idempotencyKey: 'b54-t12-agent-pause-deny',
        }),
        'FORBIDDEN',
      );
      expect(
        await countDeniedAudits(pool, companyA.companyId, {
          principalId: agentWithTransition.result.principalId,
          operation: 'TransitionTask',
        }),
      ).toBe(deniesBeforeAgentPause + 1);

      // 1b. PromoteMemory Policy epistemic type (memory-rag.ts) -> exact +1 DENY
      const policyMem = await proposeMemory(bus, embedder, {
        companyId: companyA.companyId,
        actorPrincipalId: activeWorkerA.result.principalId,
        idempotencyKey: 'b54-t12-policy-prop',
        scopeRef: 'org:root',
        factKey: 'policy.immutable',
        purpose: 'governance',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Policy',
        title: 'Immutable Policy',
        contentText: 'Cannot be promoted directly',
        sourceRef: 'doc:policy-1',
      });
      await verifyMemory(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: independentReviewerA.result.principalId,
        idempotencyKey: 'b54-t12-policy-verif',
        memoryId: policyMem.result.memory.memoryId,
        verdict: 'PASS',
      });
      const deniesBeforePolicyProm = await countDeniedAudits(pool, companyA.companyId, {
        principalId: companyA.founderPrincipalId,
        operation: 'PublishCapability',
      });
      await expectOpcErrorCode(
        promoteMemory(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-policy-prom',
          memoryId: policyMem.result.memory.memoryId,
        }),
        'FORBIDDEN',
      );
      expect(
        await countDeniedAudits(pool, companyA.companyId, {
          principalId: companyA.founderPrincipalId,
          operation: 'PublishCapability',
        }),
      ).toBe(deniesBeforePolicyProm + 1);

      // 1c. ClaimStep claims_blocked (tasks.ts) -> STRICTLY 1 DENY row with exact targetType/targetId/metadata!
      await transitionTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        taskId: taskNoResultA.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'b54-t12-task-a-ready',
      });
      const totalDeniesBeforeDrainClaim = await countDeniedAudits(pool, companyA.companyId);
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: drainedWorkerA.result.principalId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t12-drained-claim',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId)).toBe(totalDeniesBeforeDrainClaim + 1);
      const drainAuditRes = await pool.query<{
        readonly target_type: string;
        readonly target_id: string | null;
        readonly metadata_json: Record<string, unknown>;
      }>(
        `SELECT target_type, target_id, metadata_json
         FROM opc.audit_log
         WHERE company_id = $1 AND principal_id = $2 AND operation = 'ClaimStep' AND decision = 'DENY'`,
        [companyA.companyId, drainedWorkerA.result.principalId],
      );
      expect(drainAuditRes.rows).toHaveLength(1);
      expect(drainAuditRes.rows[0]).toEqual({
        target_type: 'step',
        target_id: taskNoResultA.result.steps[0]!.stepId,
        metadata_json: {
          principalId: drainedWorkerA.result.principalId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          claimsBlocked: true,
        },
      });

      // 1d. RearmCompany fenced source (governance.ts) -> exact +1 DENY (run on isolated companyB so companyA stays running)
      const stoppedB = await stopCompany(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'b54-t12-stop-b',
        reason: 'Fence drill',
      });
      await pool.query(
        `UPDATE opc.company_guard SET fenced_source_permanently = true WHERE company_id = $1`,
        [companyB.companyId],
      );
      const deniesBeforeRearm = await countDeniedAudits(pool, companyB.companyId, {
        principalId: companyB.founderPrincipalId,
        operation: 'RearmCompany',
      });
      await expectOpcErrorCode(
        rearmCompany(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'b54-t12-rearm-fenced',
          expectedStopEpoch: stoppedB.result.stopEpoch,
          approvalRef: 'approval://rearm-fenced',
        }),
        'FORBIDDEN',
      );
      expect(
        await countDeniedAudits(pool, companyB.companyId, {
          principalId: companyB.founderPrincipalId,
          operation: 'RearmCompany',
        }),
      ).toBe(deniesBeforeRearm + 1);

      const app = createOpcServer({ pool, bus, embeddingProvider: embedder });
      await app.ready();
      try {
        // 2. CreateTask T0 Pre-Auth: unauthorized viewer AND CREATED agent get 403+DENY BEFORE T0 tool validation (NOT 400!)
        for (const [label, actor] of [
          ['viewer-no-grant', viewerOnlyHuman.result],
          ['created-agent', createdAgentWithVerifyAndCreate.result],
        ] as const) {
          const deniesBefore = await countDeniedAudits(pool, companyA.companyId, {
            principalId: actor.principalId,
            operation: 'CreateTask',
          });
          const res = await app.inject({
            method: 'POST',
            url: '/api/tasks',
            headers: { authorization: `Bearer ${actor.apiToken!}` },
            payload: {
              title: `Pre-auth T0 probe ${label}`,
              steps: [
                {
                  stepKey: 's-t0',
                  title: 'Unavailable T0 tool',
                  executionTier: 'T0',
                  capabilityRef: 'nonexistent.secret.t0.tool',
                },
              ],
              idempotencyKey: `b54-t12-t0-preauth-${label}`,
            },
          });
          expect(res.statusCode, `CreateTask T0 pre-auth ${label}`).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: actor.principalId,
              operation: 'CreateTask',
            }),
          ).toBe(deniesBefore + 1);
        }

        // 3. VerifyStep pre-auth ordering (CREATED agent WITH step.verify on step with NO step_result -> 403+DENY, NOT 409!)
        const deniesBeforeCreatedVer = await countDeniedAudits(pool, companyA.companyId, {
          principalId: createdAgentWithVerifyAndCreate.result.principalId,
          operation: 'VerifyStep',
        });
        const createdVerRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${taskNoResultA.result.steps[0]!.stepId}/verify`,
          headers: { authorization: `Bearer ${createdAgentWithVerifyAndCreate.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://revoked-agent',
            idempotencyKey: 'b54-t12-created-verify',
          },
        });
        expect(createdVerRes.statusCode).toBe(403);
        expect(createdVerRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: createdAgentWithVerifyAndCreate.result.principalId,
            operation: 'VerifyStep',
          }),
        ).toBe(deniesBeforeCreatedVer + 1);

        // 4. Foreign == Absent byte-identical 404 parity & zero 403-vs-404 oracle on:
        //    VerifyStep, ReconcileAction, ProposeMemory, RecordCapabilityEvaluation, and Events!
        const absentUuid = randomUUID();

        // 4a. VerifyStep
        const verForeign = await app.inject({
          method: 'POST',
          url: `/api/steps/${taskB.result.steps[0]!.stepId}/verify`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: { verdict: 'PASS', evidenceRef: 'ev://f', idempotencyKey: 'b54-t12-ver-f' },
        });
        const verAbsent = await app.inject({
          method: 'POST',
          url: `/api/steps/${absentUuid}/verify`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: { verdict: 'PASS', evidenceRef: 'ev://a', idempotencyKey: 'b54-t12-ver-a' },
        });
        expect(verForeign.statusCode).toBe(404);
        expect(verAbsent.statusCode).toBe(404);
        expect(verForeign.json()).toEqual({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN', message: 'Step not found or access denied' },
        });
        expect(verForeign.json()).toEqual(verAbsent.json());

        const verUnauthForeign = await app.inject({
          method: 'POST',
          url: `/api/steps/${taskB.result.steps[0]!.stepId}/verify`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: { verdict: 'PASS', evidenceRef: 'ev://uf', idempotencyKey: 'b54-t12-ver-uf' },
        });
        const verUnauthAbsent = await app.inject({
          method: 'POST',
          url: `/api/steps/${absentUuid}/verify`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: { verdict: 'PASS', evidenceRef: 'ev://ua', idempotencyKey: 'b54-t12-ver-ua' },
        });
        expect(verUnauthForeign.statusCode).toBe(403);
        expect(verUnauthAbsent.statusCode).toBe(403);
        expect(verUnauthForeign.json()).toEqual(verUnauthAbsent.json());

        // 4b. ReconcileAction
        const recForeign = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${commitB.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'ev://rf',
            idempotencyKey: 'b54-t12-rec-f',
          },
        });
        const recAbsent = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${absentUuid}/reconcile`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'ev://ra',
            idempotencyKey: 'b54-t12-rec-a',
          },
        });
        expect(recForeign.statusCode).toBe(404);
        expect(recAbsent.statusCode).toBe(404);
        expect(recForeign.json()).toEqual({
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Dispatch attempt not found or access denied',
          },
        });
        expect(recForeign.json()).toEqual(recAbsent.json());

        const recUnauthForeign = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${commitB.result.dispatchAttemptId}/reconcile`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'ev://ruf',
            idempotencyKey: 'b54-t12-rec-uf',
          },
        });
        const recUnauthAbsent = await app.inject({
          method: 'POST',
          url: `/api/actions/attempts/${absentUuid}/reconcile`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            resolvedAttemptStatus: 'NO_EFFECT',
            evidenceRef: 'ev://rua',
            idempotencyKey: 'b54-t12-rec-ua',
          },
        });
        expect(recUnauthForeign.statusCode).toBe(403);
        expect(recUnauthAbsent.statusCode).toBe(403);
        expect(recUnauthForeign.json()).toEqual(recUnauthAbsent.json());

        // 4c. ProposeMemory foreign vs absent orgId
        const memForeign = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            orgId: companyB.rootOrgId,
            scopeRef: 'org:foreign',
            factKey: 'parity.check',
            purpose: 'ops',
            rightsRef: 'rights:internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Foreign Org Probe',
            contentText: 'Should return opaque 404',
            sourceRef: 'doc:parity',
            idempotencyKey: 'b54-t12-mem-f',
          },
        });
        const memAbsent = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            orgId: absentUuid,
            scopeRef: 'org:absent',
            factKey: 'parity.check',
            purpose: 'ops',
            rightsRef: 'rights:internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Absent Org Probe',
            contentText: 'Should return opaque 404',
            sourceRef: 'doc:parity',
            idempotencyKey: 'b54-t12-mem-a',
          },
        });
        expect(memForeign.statusCode).toBe(404);
        expect(memAbsent.statusCode).toBe(404);
        expect(memForeign.json()).toEqual({
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Organization not found or access denied',
          },
        });
        expect(memForeign.json()).toEqual(memAbsent.json());

        const memUnauthForeign = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            orgId: companyB.rootOrgId,
            scopeRef: 'org:foreign',
            factKey: 'parity.unauth',
            purpose: 'ops',
            rightsRef: 'rights:internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Unauth Foreign Org Probe',
            contentText: 'Must be 403 not 404',
            sourceRef: 'doc:parity-unauth',
            idempotencyKey: 'b54-t12-mem-uf',
          },
        });
        expect(memUnauthForeign.statusCode).toBe(403);
        expect(memUnauthForeign.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // 4d. RecordCapabilityEvaluation foreign vs absent capabilityVersionId
        const capEvalForeign = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capB.result.version.versionId}/evaluate`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: {
            datasetRef: 'ds://parity',
            datasetHash: sha256Hex('ds'),
            rubricHash: sha256Hex('rubric'),
            verdict: 'PASS',
            evidenceRef: 'ev://cap-f',
            idempotencyKey: 'b54-t12-cap-f',
          },
        });
        const capEvalAbsent = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${absentUuid}/evaluate`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: {
            datasetRef: 'ds://parity',
            datasetHash: sha256Hex('ds'),
            rubricHash: sha256Hex('rubric'),
            verdict: 'PASS',
            evidenceRef: 'ev://cap-a',
            idempotencyKey: 'b54-t12-cap-a',
          },
        });
        expect(capEvalForeign.statusCode).toBe(404);
        expect(capEvalAbsent.statusCode).toBe(404);
        expect(capEvalForeign.json()).toEqual({
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Capability version not found or access denied',
          },
        });
        expect(capEvalForeign.json()).toEqual(capEvalAbsent.json());

        const capEvalUnauthForeign = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capB.result.version.versionId}/evaluate`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            datasetRef: 'ds://parity',
            datasetHash: sha256Hex('ds'),
            rubricHash: sha256Hex('rubric'),
            verdict: 'PASS',
            evidenceRef: 'ev://cap-uf',
            idempotencyKey: 'b54-t12-cap-uf',
          },
        });
        expect(capEvalUnauthForeign.statusCode).toBe(403);
        expect(capEvalUnauthForeign.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // 4e. ReadEvents / AckEvents foreign vs absent subscriptionId parity + unauthorized 403
        const evForeignErr = await expectOpcErrorCode(
          readEvents(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            subscriptionId: subB.result.subscriptionId,
            generation: 1,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const evAbsentErr = await expectOpcErrorCode(
          readEvents(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            subscriptionId: absentUuid,
            generation: 1,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expect(evForeignErr.message).toBe('Event subscription not found or access denied');
        expect({
          code: evForeignErr.code,
          message: evForeignErr.message,
          details: evForeignErr.details,
        }).toEqual({
          code: evAbsentErr.code,
          message: evAbsentErr.message,
          details: evAbsentErr.details,
        });

        const ackForeignErr = await expectOpcErrorCode(
          ackEvents(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            subscriptionId: subB.result.subscriptionId,
            generation: 1,
            ackedSeq: 0n,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const ackAbsentErr = await expectOpcErrorCode(
          ackEvents(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            subscriptionId: absentUuid,
            generation: 1,
            ackedSeq: 0n,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expect(ackForeignErr.message).toBe('Event subscription not found or access denied');
        expect({
          code: ackForeignErr.code,
          message: ackForeignErr.message,
          details: ackForeignErr.details,
        }).toEqual({
          code: ackAbsentErr.code,
          message: ackAbsentErr.message,
          details: ackAbsentErr.details,
        });

        await expectOpcErrorCode(
          ackEvents(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            subscriptionId: subB.result.subscriptionId,
            generation: 1,
            ackedSeq: 0n,
          }),
          'FORBIDDEN',
        );

        // 4f. F-002 Regression: POST /api/memory/propose explicit memoryId foreign==absent 404 parity + server-minted 201,
        //     and POST /api/memory/lineage prefixed asset ref foreign==absent 404 parity + symbolic positive control!
        const memIdForeign = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            memoryId: memB.result.memory.memoryId,
            scopeRef: 'org:alpha',
            factKey: 'f002.memid.check',
            purpose: 'ops',
            rightsRef: 'rights:internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Foreign MemoryId Probe',
            contentText: 'Must return opaque 404 matching absent UUID',
            sourceRef: 'doc:f002-memid',
            idempotencyKey: 'b54-t12-f002-memid-f',
          },
        });
        const memIdAbsent = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            memoryId: absentUuid,
            scopeRef: 'org:alpha',
            factKey: 'f002.memid.check',
            purpose: 'ops',
            rightsRef: 'rights:internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Absent MemoryId Probe',
            contentText: 'Must return opaque 404 matching foreign UUID',
            sourceRef: 'doc:f002-memid',
            idempotencyKey: 'b54-t12-f002-memid-a',
          },
        });
        expect(memIdForeign.statusCode).toBe(404);
        expect(memIdAbsent.statusCode).toBe(404);
        expect(memIdForeign.body).toBe(memIdAbsent.body);
        expect(memIdForeign.json()).toEqual({
          error: {
            code: 'NOT_FOUND_OR_FORBIDDEN',
            message: 'Memory not found or access denied',
          },
        });

        const memOmittedIdRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            scopeRef: 'org:alpha',
            factKey: 'f002.memid.server-minted',
            purpose: 'ops',
            rightsRef: 'rights:internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Server Minted Memory',
            contentText: 'Omitting memoryId succeeds 201 with server-minted UUID',
            sourceRef: 'doc:f002-minted',
            idempotencyKey: 'b54-t12-f002-memid-ok',
          },
        });
        expect(memOmittedIdRes.statusCode).toBe(201);
        const memOmittedBody = memOmittedIdRes.json() as {
          readonly memory: { readonly memoryId: string };
        };
        expect(memOmittedBody.memory.memoryId).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        );

        const lineagePairs: ReadonlyArray<{
          readonly label: string;
          readonly foreignPayload: Record<string, unknown>;
          readonly absentPayload: Record<string, unknown>;
        }> = [
          {
            label: 'memory:<uuid>',
            foreignPayload: {
              sourceRef: `memory:${memB.result.memory.memoryId}`,
              targetRef: 'capability:downstream',
              relation: 'USES',
              idempotencyKey: 'b54-t12-f002-lin-mem-f',
            },
            absentPayload: {
              sourceRef: `memory:${absentUuid}`,
              targetRef: 'capability:downstream',
              relation: 'USES',
              idempotencyKey: 'b54-t12-f002-lin-mem-a',
            },
          },
          {
            label: 'capability:<uuid>',
            foreignPayload: {
              sourceRef: `capability:${capB.result.capability.capabilityId}`,
              targetRef: 'capability:downstream',
              relation: 'USES',
              idempotencyKey: 'b54-t12-f002-lin-cap-f',
            },
            absentPayload: {
              sourceRef: `capability:${absentUuid}`,
              targetRef: 'capability:downstream',
              relation: 'USES',
              idempotencyKey: 'b54-t12-f002-lin-cap-a',
            },
          },
          {
            label: 'capability_version:<uuid>',
            foreignPayload: {
              sourceRef: 'capability:upstream',
              targetRef: `capability_version:${capB.result.version.versionId}`,
              relation: 'DERIVED_FROM',
              idempotencyKey: 'b54-t12-f002-lin-capver-f',
            },
            absentPayload: {
              sourceRef: 'capability:upstream',
              targetRef: `capability_version:${absentUuid}`,
              relation: 'DERIVED_FROM',
              idempotencyKey: 'b54-t12-f002-lin-capver-a',
            },
          },
        ];
        for (const pair of lineagePairs) {
          const linForeign = await app.inject({
            method: 'POST',
            url: '/api/memory/lineage',
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: pair.foreignPayload,
          });
          const linAbsent = await app.inject({
            method: 'POST',
            url: '/api/memory/lineage',
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            payload: pair.absentPayload,
          });
          expect(linForeign.statusCode, `POST /api/memory/lineage ${pair.label} foreign`).toBe(404);
          expect(linAbsent.statusCode, `POST /api/memory/lineage ${pair.label} absent`).toBe(404);
          expect(linForeign.body, `POST /api/memory/lineage ${pair.label} byte parity`).toBe(
            linAbsent.body,
          );
          expect(linForeign.json()).toEqual({
            error: {
              code: 'NOT_FOUND_OR_FORBIDDEN',
              message: 'Referenced asset not found or access denied',
            },
          });
        }

        // Positive control: symbolic non-UUID lineage ref still succeeds 201
        const linSymbolicRes = await app.inject({
          method: 'POST',
          url: '/api/memory/lineage',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            sourceRef: 'capability:upstream',
            targetRef: 'capability:downstream',
            relation: 'USES',
            idempotencyKey: 'b54-t12-f002-lin-symbolic-ok',
          },
        });
        expect(linSymbolicRes.statusCode).toBe(201);

        // 4g. F-003 Regression: all 3 HR creation HTTP routes reject client-supplied foreign AND absent creation IDs identically with 400 VALIDATION_ERROR!
        const bpCreateBase = {
          blueprintKey: 'alpha.f003.forged-id',
          homeOrgId: companyA.rootOrgId,
          roleRef: 'role://alpha/forged',
          missionRef: 'mission://alpha/forged',
          gapRationale: 'Creation ID injection probe',
          costComparison: '100',
          requestedGrants: ['view.query'],
          allowedOperations: ['QueryAuthorizedView'],
          touchedDomains: ['engineering'],
        };
        const hrCreationIdPairs: ReadonlyArray<{
          readonly label: string;
          readonly url: string;
          readonly token: string;
          readonly foreignPayload: Record<string, unknown>;
          readonly absentPayload: Record<string, unknown>;
        }> = [
          {
            label: 'POST /api/hr/blueprints blueprintId',
            url: '/api/hr/blueprints',
            token: companyA.founderToken!,
            foreignPayload: {
              ...bpCreateBase,
              blueprintId: bpB.result.blueprintId,
              idempotencyKey: 'b54-t12-f003-bp-f',
            },
            absentPayload: {
              ...bpCreateBase,
              blueprintId: absentUuid,
              idempotencyKey: 'b54-t12-f003-bp-a',
            },
          },
          {
            label: 'POST /api/hr/blueprints/:id/compile manifestId',
            url: `/api/hr/blueprints/${bpForCompileA.result.blueprintId}/compile`,
            token: hrReviewerA.result.apiToken!,
            foreignPayload: {
              manifestId: manifestB.result.manifestId,
              idempotencyKey: 'b54-t12-f003-comp-f',
            },
            absentPayload: {
              manifestId: absentUuid,
              idempotencyKey: 'b54-t12-f003-comp-a',
            },
          },
          {
            label: 'POST /api/hr/manifests/:id/trial agentPrincipalId',
            url: `/api/hr/manifests/${manifestForTrialA.result.manifestId}/trial`,
            token: hrEvaluatorA.result.apiToken!,
            foreignPayload: {
              agentName: 'Forged Trial Agent',
              agentPrincipalId: workerB.result.principalId,
              idempotencyKey: 'b54-t12-f003-trial-f',
            },
            absentPayload: {
              agentName: 'Forged Trial Agent',
              agentPrincipalId: absentUuid,
              idempotencyKey: 'b54-t12-f003-trial-a',
            },
          },
        ];
        for (const pair of hrCreationIdPairs) {
          const foreignRes = await app.inject({
            method: 'POST',
            url: pair.url,
            headers: { authorization: `Bearer ${pair.token}` },
            payload: pair.foreignPayload,
          });
          const absentRes = await app.inject({
            method: 'POST',
            url: pair.url,
            headers: { authorization: `Bearer ${pair.token}` },
            payload: pair.absentPayload,
          });
          expect(foreignRes.statusCode, `${pair.label} foreign`).toBe(400);
          expect(absentRes.statusCode, `${pair.label} absent`).toBe(400);
          expect(foreignRes.json(), `${pair.label} code`).toMatchObject({
            error: { code: 'VALIDATION_ERROR' },
          });
          expect(foreignRes.body, `${pair.label} byte parity`).toBe(absentRes.body);
          expect(foreignRes.json()).toEqual(absentRes.json());
        }

        // 5. .strict() HTTP schemas reject unknown fields on live core routes
        //    (Note: TRANSITION_TASK_BODY_SCHEMA intentionally strips unknown fields to preserve
        //    m1-server-and-cli forged-body-claim -> opaque 404 contract; verified below.)
        const strictProbes: ReadonlyArray<{
          readonly method: 'GET' | 'POST' | 'PUT';
          readonly url: string;
          readonly payload?: Record<string, unknown>;
        }> = [
          {
            method: 'POST',
            url: '/api/tasks',
            payload: {
              title: 'Strict Step Test',
              steps: [{ stepKey: 's1', extraStepKey: 'nope' }],
              idempotencyKey: 'b54-t12-strict-step',
            },
          },
          {
            method: 'POST',
            url: `/api/steps/${taskNoResultA.result.steps[0]!.stepId}/verify`,
            payload: {
              verdict: 'PASS',
              evidenceRef: 'ev://strict',
              extraVerifyKey: 'nope',
              idempotencyKey: 'b54-t12-strict-verify',
            },
          },
          {
            method: 'GET',
            url: '/api/approvals?forgedQueryParam=1',
          },
          {
            method: 'POST',
            url: `/api/approvals/${absentUuid}/approve`,
            payload: {
              expectedParamsHash: sha256Hex('x'),
              extraApproveKey: 'nope',
              idempotencyKey: 'b54-t12-strict-approve',
            },
          },
          {
            method: 'PUT',
            url: '/api/quota',
            payload: {
              expectedVersion: 1,
              maxAgents: 10,
              maxRequests: 10,
              maxQueued: 20,
              maxWaitMs: 5_000,
              extraQuotaKey: 'nope',
              idempotencyKey: 'b54-t12-strict-quota',
            },
          },
          {
            method: 'POST',
            url: '/api/company/stop',
            payload: {
              reason: 'Strict test',
              extraStopKey: 'nope',
              idempotencyKey: 'b54-t12-strict-stop',
            },
          },
          {
            method: 'GET',
            url: '/api/events/stream?once=1&forgedStreamParam=1',
          },
        ];
        for (const probe of strictProbes) {
          const res = await app.inject({
            method: probe.method,
            url: probe.url,
            headers: { authorization: `Bearer ${companyA.founderToken!}` },
            ...(probe.payload !== undefined ? { payload: probe.payload } : {}),
          });
          expect(res.statusCode, `.strict() ${probe.method} ${probe.url}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // 6. ReadEvents SSE Outbox Redaction on BOTH new AND historical action.prepared rows!
        const claimA = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t12-claim-a-sse',
        });
        const newPrep = await prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          idempotencyKey: 'b54-t12-prep-secret',
          taskId: taskNoResultA.result.taskId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          runId: claimA.result.runId,
          capabilityRef: 'webhook.post',
          businessKey:
            'https://ops:SuperSecretPass99@hooks.example.test/v1/notify?api_key=sk-secret-key-99999&token=tok_leak_777#frag',
          params: { url: 'https://hooks.example.test/v1/notify', ok: true },
          requiresApproval: true,
        });

        // Verify persisted outbox_event row for new action.prepared already redacted businessKey while keeping envelope intact
        const outboxNewRes = await pool.query<{ readonly payload_json: Record<string, unknown> }>(
          `SELECT payload_json
           FROM opc.outbox_event
           WHERE company_id = $1 AND event_type = 'action.prepared' AND aggregate_id = $2`,
          [companyA.companyId, newPrep.result.actionIntentId],
        );
        expect(outboxNewRes.rows).toHaveLength(1);
        expect(outboxNewRes.rows[0]!.payload_json).toMatchObject({
          actionIntentId: newPrep.result.actionIntentId,
          businessKey: 'https://hooks.example.test',
          paramsHash: newPrep.result.paramsHash,
          requiresApproval: true,
        });

        // F-004 / F-001 Regression: TWO distinct standalone 32+ hex secrets AND prefixed 32+ hex secrets inside
        // URL pathname/hostname components in BOTH newly prepared action.prepared outbox rows AND historical/polled
        // opc.outbox_event rows, while preserving exact 64-hex paramsHash!
        const newHexSecret1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';
        const newHexSecret2 = 'f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3';
        const newUrlPathPrefixedHex = 'a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5';
        const newUrlHostPrefixedHex = 'b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6';
        const histHexSecret1 = '11223344556677889900aabbccddeeff11223344';
        const histHexSecret2 = 'ffeeddccbbaa00998877665544332211ffeeddcc';
        const histUrlPathPrefixedHex = 'c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7';
        const histUrlHostPrefixedHex = 'd5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708';
        const pollHexSecret1 = 'deadbeefcafebabe0123456789abcdefdeadbeef';
        const pollHexSecret2 = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c';
        const pollUrlPathPrefixedHex = 'e6f708192a3b4c5d6e7f8091a2b3c4d5e6f70819';
        const pollUrlHostPrefixedHex = 'f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a';

        const newHexPrep = await prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          idempotencyKey: 'b54-t12-prep-dual-hex-secret',
          taskId: taskNoResultA.result.taskId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          runId: claimA.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `webhook:dispatch:${newHexSecret1}:backup:${newHexSecret2}`,
          params: { url: 'https://hooks.example.test/v1/hex-check', dualHex: true },
          requiresApproval: true,
        });
        expect(newHexPrep.result.paramsHash).toMatch(/^[0-9a-f]{64}$/);
        const outboxHexRes = await pool.query<{ readonly payload_json: Record<string, unknown> }>(
          `SELECT payload_json
           FROM opc.outbox_event
           WHERE company_id = $1 AND event_type = 'action.prepared' AND aggregate_id = $2`,
          [companyA.companyId, newHexPrep.result.actionIntentId],
        );
        expect(outboxHexRes.rows).toHaveLength(1);
        expect(outboxHexRes.rows[0]!.payload_json).toMatchObject({
          actionIntentId: newHexPrep.result.actionIntentId,
          businessKey: 'webhook:dispatch:[REDACTED]:backup:[REDACTED]',
          paramsHash: newHexPrep.result.paramsHash,
          requiresApproval: true,
        });
        const persistedHexPayloadStr = JSON.stringify(outboxHexRes.rows[0]!.payload_json);
        expect(persistedHexPayloadStr).not.toContain(newHexSecret1);
        expect(persistedHexPayloadStr).not.toContain(newHexSecret2);

        const newUrlPathPrep = await prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          idempotencyKey: 'b54-t12-prep-url-path-prefixed-hex',
          taskId: taskNoResultA.result.taskId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          runId: claimA.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `https://hooks.example.test/tok_${newUrlPathPrefixedHex}`,
          params: { url: 'https://hooks.example.test/v1/url-path-hex', prefixedHex: 'path' },
          requiresApproval: true,
        });
        expect(newUrlPathPrep.result.paramsHash).toMatch(/^[0-9a-f]{64}$/);
        const outboxUrlPathRes = await pool.query<{ readonly payload_json: Record<string, unknown> }>(
          `SELECT payload_json
           FROM opc.outbox_event
           WHERE company_id = $1 AND event_type = 'action.prepared' AND aggregate_id = $2`,
          [companyA.companyId, newUrlPathPrep.result.actionIntentId],
        );
        expect(outboxUrlPathRes.rows).toHaveLength(1);
        expect(outboxUrlPathRes.rows[0]!.payload_json).toMatchObject({
          actionIntentId: newUrlPathPrep.result.actionIntentId,
          businessKey: 'https://hooks.example.test',
          paramsHash: newUrlPathPrep.result.paramsHash,
          requiresApproval: true,
        });
        const persistedUrlPathPayloadStr = JSON.stringify(outboxUrlPathRes.rows[0]!.payload_json);
        expect(persistedUrlPathPayloadStr).not.toContain(newUrlPathPrefixedHex);
        expect(persistedUrlPathPayloadStr).not.toContain(`tok_${newUrlPathPrefixedHex}`);

        const newUrlHostPrep = await prepareAction(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          idempotencyKey: 'b54-t12-prep-url-host-prefixed-hex',
          taskId: taskNoResultA.result.taskId,
          stepId: taskNoResultA.result.steps[0]!.stepId,
          runId: claimA.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: `https://tok_${newUrlHostPrefixedHex}.hooks.example.test/cb`,
          params: { url: 'https://hooks.example.test/v1/url-host-hex', prefixedHex: 'host' },
          requiresApproval: true,
        });
        expect(newUrlHostPrep.result.paramsHash).toMatch(/^[0-9a-f]{64}$/);
        const outboxUrlHostRes = await pool.query<{ readonly payload_json: Record<string, unknown> }>(
          `SELECT payload_json
           FROM opc.outbox_event
           WHERE company_id = $1 AND event_type = 'action.prepared' AND aggregate_id = $2`,
          [companyA.companyId, newUrlHostPrep.result.actionIntentId],
        );
        expect(outboxUrlHostRes.rows).toHaveLength(1);
        expect(outboxUrlHostRes.rows[0]!.payload_json).toMatchObject({
          actionIntentId: newUrlHostPrep.result.actionIntentId,
          businessKey: '[redacted-url]',
          paramsHash: newUrlHostPrep.result.paramsHash,
          requiresApproval: true,
        });
        const persistedUrlHostPayloadStr = JSON.stringify(outboxUrlHostRes.rows[0]!.payload_json);
        expect(persistedUrlHostPayloadStr).not.toContain(newUrlHostPrefixedHex);
        expect(persistedUrlHostPayloadStr).not.toContain(`tok_${newUrlHostPrefixedHex}`);

        // Insert a historical unredacted action.prepared outbox row directly in PostgreSQL
        const seqUpdate = await pool.query<{ readonly event_seq: string }>(
          `UPDATE opc.company_guard
           SET event_seq = event_seq + 1
           WHERE company_id = $1
           RETURNING event_seq::text AS event_seq`,
          [companyA.companyId],
        );
        const histSeq = seqUpdate.rows[0]!.event_seq;
        await pool.query(
          `INSERT INTO opc.outbox_event (
             company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, payload_json
           ) VALUES ($1, $2, $3, 'action.prepared', 'action_intent', $4, $5::jsonb)`,
          [
            companyA.companyId,
            randomUUID(),
            histSeq,
            randomUUID(),
            JSON.stringify({
              actionIntentId: randomUUID(),
              businessKey:
                'https://legacy:OldSecret88@legacy.example.test/hook?access_token=legacy_tok_888',
              note: 'Authorization Bearer eyJhbGciOi.legacy.jwt',
              apiKey: 'raw-legacy-api-key-12345',
              paramsHash: newPrep.result.paramsHash,
            }),
          ],
        );

        // Insert a second historical unredacted action.prepared outbox row containing TWO distinct standalone 32+ hex secrets
        const seqHistHexUpdate = await pool.query<{ readonly event_seq: string }>(
          `UPDATE opc.company_guard
           SET event_seq = event_seq + 1
           WHERE company_id = $1
           RETURNING event_seq::text AS event_seq`,
          [companyA.companyId],
        );
        const histHexSeq = seqHistHexUpdate.rows[0]!.event_seq;
        await pool.query(
          `INSERT INTO opc.outbox_event (
             company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, payload_json
           ) VALUES ($1, $2, $3, 'action.prepared', 'action_intent', $4, $5::jsonb)`,
          [
            companyA.companyId,
            randomUUID(),
            histHexSeq,
            randomUUID(),
            JSON.stringify({
              actionIntentId: randomUUID(),
              businessKey: `legacy:dispatch:${histHexSecret1}:backup:${histHexSecret2}`,
              destination: `dest:legacy:${histHexSecret1}:secondary:${histHexSecret2}`,
              paramsHash: newHexPrep.result.paramsHash,
            }),
          ],
        );

        // Insert a third historical unredacted action.prepared outbox row with prefixed 32+ hex secrets in URL pathname & hostname
        const seqHistUrlHexUpdate = await pool.query<{ readonly event_seq: string }>(
          `UPDATE opc.company_guard
           SET event_seq = event_seq + 1
           WHERE company_id = $1
           RETURNING event_seq::text AS event_seq`,
          [companyA.companyId],
        );
        const histUrlHexSeq = seqHistUrlHexUpdate.rows[0]!.event_seq;
        await pool.query(
          `INSERT INTO opc.outbox_event (
             company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, payload_json
           ) VALUES ($1, $2, $3, 'action.prepared', 'action_intent', $4, $5::jsonb)`,
          [
            companyA.companyId,
            randomUUID(),
            histUrlHexSeq,
            randomUUID(),
            JSON.stringify({
              actionIntentId: randomUUID(),
              businessKey: `https://hist.example.test/tok_${histUrlPathPrefixedHex}`,
              callbackUrl: `https://tok_${histUrlHostPrefixedHex}.hist.example.test/cb`,
              note: `mirror https://hist.example.test/tok_${histUrlPathPrefixedHex} and https://tok_${histUrlHostPrefixedHex}.hist.example.test/cb`,
              paramsHash: newUrlPathPrep.result.paramsHash,
            }),
          ],
        );

        const sseRes = await app.inject({
          method: 'GET',
          url: '/api/events/stream?once=1&afterSeq=0',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
        });
        expect(sseRes.statusCode).toBe(200);
        expect(sseRes.body).toContain('https://hooks.example.test');
        expect(sseRes.body).toContain('https://legacy.example.test');
        expect(sseRes.body).toContain('https://hist.example.test');
        expect(sseRes.body).toContain('"callbackUrl":"[redacted-url]"');
        expect(sseRes.body).toContain('"note":"mirror https://hist.example.test and [redacted-url]"');
        expect(sseRes.body).toContain('webhook:dispatch:[REDACTED]:backup:[REDACTED]');
        expect(sseRes.body).toContain('legacy:dispatch:[REDACTED]:backup:[REDACTED]');
        expect(sseRes.body).toContain('dest:legacy:[REDACTED]:secondary:[REDACTED]');
        expect(sseRes.body).toContain(newPrep.result.paramsHash);
        expect(sseRes.body).toContain(newHexPrep.result.paramsHash);
        expect(sseRes.body).toContain(newUrlPathPrep.result.paramsHash);
        expect(sseRes.body).toContain(newUrlHostPrep.result.paramsHash);
        for (const leaked of [
          'SuperSecretPass99',
          'sk-secret-key-99999',
          'tok_leak_777',
          'OldSecret88',
          'legacy_tok_888',
          'eyJhbGciOi.legacy.jwt',
          'raw-legacy-api-key-12345',
          newHexSecret1,
          newHexSecret2,
          newUrlPathPrefixedHex,
          `tok_${newUrlPathPrefixedHex}`,
          newUrlHostPrefixedHex,
          `tok_${newUrlHostPrefixedHex}`,
          histHexSecret1,
          histHexSecret2,
          histUrlPathPrefixedHex,
          `tok_${histUrlPathPrefixedHex}`,
          histUrlHostPrefixedHex,
          `tok_${histUrlHostPrefixedHex}`,
        ]) {
          expect(sseRes.body, `SSE initial replay must not leak ${leaked}`).not.toContain(leaked);
        }

        // Also prove POLLED live SSE delivery (not just ?once=1 initial replay) redacts historical/raw outbox rows
        // including dual standalone 32+ hex secrets and prefixed 32+ hex secrets inside URL components!
        const liveSseApp = createOpcServer({ pool, bus });
        const liveBaseUrl = await liveSseApp.listen({ host: '127.0.0.1', port: 0 });
        const pollAbort = new AbortController();
        let pollReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const pollResp = await fetch(
            `${liveBaseUrl}/api/events/stream?pollIntervalMs=100&afterSeq=${histUrlHexSeq}`,
            {
              headers: { authorization: `Bearer ${companyA.founderToken!}` },
              signal: pollAbort.signal,
            },
          );
          expect(pollResp.status).toBe(200);
          expect(pollResp.body).not.toBeNull();
          pollReader = pollResp.body!.getReader();
          const pollDecoder = new TextDecoder();
          let pollBuffer = '';

          // Insert a raw unredacted action.prepared event AFTER the stream opened so it arrives via polled delivery
          const seqPollUpdate = await pool.query<{ readonly event_seq: string }>(
            `UPDATE opc.company_guard
             SET event_seq = event_seq + 1
             WHERE company_id = $1
             RETURNING event_seq::text AS event_seq`,
            [companyA.companyId],
          );
          const pollSeq = seqPollUpdate.rows[0]!.event_seq;
          await pool.query(
            `INSERT INTO opc.outbox_event (
               company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, payload_json
             ) VALUES ($1, $2, $3, 'action.prepared', 'action_intent', $4, $5::jsonb)`,
            [
              companyA.companyId,
              randomUUID(),
              pollSeq,
              randomUUID(),
              JSON.stringify({
                actionIntentId: randomUUID(),
                businessKey:
                  'https://polled:PolledPass77@polled.example.test/hook?token=polled_tok_777',
                destination: `dest:polled:${pollHexSecret1}:secondary:${pollHexSecret2}`,
                webhookUrl: `https://polled.example.test/tok_${pollUrlPathPrefixedHex}`,
                callbackUrl: `https://tok_${pollUrlHostPrefixedHex}.polled.example.test/cb`,
                note: `live https://polled.example.test/tok_${pollUrlPathPrefixedHex} -> https://tok_${pollUrlHostPrefixedHex}.polled.example.test/cb`,
                authorization: 'Bearer polled-secret-jwt-999',
                paramsHash: newHexPrep.result.paramsHash,
              }),
            ],
          );

          let pollDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
          let pollTimedOut = false;
          const pollDeadlinePromise = new Promise<'TIMEOUT'>((resolve) => {
            pollDeadlineTimer = setTimeout(() => {
              pollTimedOut = true;
              resolve('TIMEOUT');
            }, 5_000);
          });
          try {
            const hasExpectedFrame = (): boolean => {
              const markerIdx = pollBuffer.indexOf('https://polled.example.test');
              return markerIdx !== -1 && pollBuffer.indexOf('\n\n', markerIdx) !== -1;
            };
            while (!hasExpectedFrame()) {
              const readPromise = pollReader.read();
              // Suppress unhandled rejection if the 5s deadline aborts an in-flight read()
              void readPromise.catch(() => {});
              const nextChunk = await Promise.race([readPromise, pollDeadlinePromise]);
              if (nextChunk === 'TIMEOUT') {
                break;
              }
              if (nextChunk.value !== undefined) {
                pollBuffer += pollDecoder.decode(nextChunk.value, { stream: true });
              }
              if (nextChunk.done) {
                pollBuffer += pollDecoder.decode();
                break;
              }
            }
          } finally {
            if (pollDeadlineTimer !== undefined) {
              clearTimeout(pollDeadlineTimer);
            }
          }
          expect(
            pollTimedOut,
            `Timed out waiting 5s for live polled SSE frame; received buffer:\n${pollBuffer}`,
          ).toBe(false);
          expect(pollBuffer).toContain('https://polled.example.test');
          expect(pollBuffer).toContain('dest:polled:[REDACTED]:secondary:[REDACTED]');
          expect(pollBuffer).toContain('"webhookUrl":"https://polled.example.test"');
          expect(pollBuffer).toContain('"callbackUrl":"[redacted-url]"');
          expect(pollBuffer).toContain('"note":"live https://polled.example.test -> [redacted-url]"');
          expect(pollBuffer).toContain(newHexPrep.result.paramsHash);
          for (const leaked of [
            'PolledPass77',
            'polled_tok_777',
            'polled-secret-jwt-999',
            pollHexSecret1,
            pollHexSecret2,
            pollUrlPathPrefixedHex,
            `tok_${pollUrlPathPrefixedHex}`,
            pollUrlHostPrefixedHex,
            `tok_${pollUrlHostPrefixedHex}`,
          ]) {
            expect(pollBuffer, `SSE polled frame must not leak ${leaked}`).not.toContain(leaked);
          }
        } finally {
          if (pollReader !== null) {
            await pollReader.cancel().catch(() => {});
          }
          pollAbort.abort();
          await liveSseApp.close();
        }

        // 6b. F-001 Regression: validateArtifactBelongsToTask via submitStepOutcome (absent == foreign NOT_FOUND_OR_FORBIDDEN parity,
        //     same-tenant wrong-task -> VALIDATION_ERROR 'Artifact does not belong to target task')
        const otherTaskA = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-f001-other-task-a',
          title: 'Other Company A Task for Artifact Ownership',
          steps: [{ stepKey: 'o1', title: 'Other Step', executionTier: 'T1' }],
        });
        const artifactOtherTaskA = await registerArtifact(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: otherTaskA.result.taskId,
          logicalId: 'alpha-other-task-artifact',
          contentHash: sha256Hex('alpha-other-task-artifact-bytes'),
          storageRef: 'artifacts/alpha-other-task-artifact.txt',
          byteLength: 31,
          mediaType: 'text/plain',
          idempotencyKey: 'b54-t12-f001-art-other-a',
        });

        for (const outcomeKind of ['checkpoint', 'submit_result'] as const) {
          const buildOutcomeInput = (artifactRefId: string, suffix: string) =>
            outcomeKind === 'checkpoint'
              ? {
                  companyId: companyA.companyId,
                  actorPrincipalId: activeWorkerA.result.principalId,
                  stepId: taskNoResultA.result.steps[0]!.stepId,
                  runId: claimA.result.runId,
                  leaseId: claimA.result.leaseId,
                  fencingEpoch: claimA.result.fencingEpoch,
                  kind: 'checkpoint' as const,
                  payload: { probe: suffix },
                  artifactId: artifactRefId,
                  idempotencyKey: `b54-t12-f001-${outcomeKind}-${suffix}`,
                }
              : {
                  companyId: companyA.companyId,
                  actorPrincipalId: activeWorkerA.result.principalId,
                  stepId: taskNoResultA.result.steps[0]!.stepId,
                  runId: claimA.result.runId,
                  leaseId: claimA.result.leaseId,
                  fencingEpoch: claimA.result.fencingEpoch,
                  kind: 'submit_result' as const,
                  output: { probe: suffix },
                  artifactId: artifactRefId,
                  idempotencyKey: `b54-t12-f001-${outcomeKind}-${suffix}`,
                };

          const absentArtErr = await expectOpcErrorCode(
            submitStepOutcome(bus, buildOutcomeInput(absentUuid, 'absent')),
            'NOT_FOUND_OR_FORBIDDEN',
          );
          const foreignArtErr = await expectOpcErrorCode(
            submitStepOutcome(bus, buildOutcomeInput(artifactB.result.artifactId, 'foreign')),
            'NOT_FOUND_OR_FORBIDDEN',
          );
          expect(absentArtErr.message).toBe('Artifact not found or access denied');
          expect(foreignArtErr.message).toBe('Artifact not found or access denied');
          expect({
            code: foreignArtErr.code,
            message: foreignArtErr.message,
            details: foreignArtErr.details,
          }).toEqual({
            code: absentArtErr.code,
            message: absentArtErr.message,
            details: absentArtErr.details,
          });

          const wrongTaskArtErr = await expectOpcErrorCode(
            submitStepOutcome(
              bus,
              buildOutcomeInput(artifactOtherTaskA.result.artifactId, 'wrong-task'),
            ),
            'VALIDATION_ERROR',
          );
          expect(wrongTaskArtErr.message).toBe('Artifact does not belong to target task');
        }

        // 7. WakeStep READ_ONLY continuity freeze + VerifyStep READ_ONLY pre-auth ordering!
        const waitTask = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-wait-task',
          title: 'READ_ONLY Wake Freeze Task',
          steps: [{ stepKey: 'w1', title: 'Wait Step', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: waitTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'b54-t12-wait-ready',
        });
        const waitClaim = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          stepId: waitTask.result.steps[0]!.stepId,
          idempotencyKey: 'b54-t12-wait-claim',
        });
        await submitStepOutcome(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          stepId: waitTask.result.steps[0]!.stepId,
          runId: waitClaim.result.runId,
          leaseId: waitClaim.result.leaseId,
          fencingEpoch: waitClaim.result.fencingEpoch,
          kind: 'register_wait',
          anchorId: waitClaim.result.anchorId,
          anchorSequence: waitClaim.result.anchorSequence,
          waitKind: 'TIMER',
          deadlineMs: 60_000,
          idempotencyKey: 'b54-t12-wait-reg',
        });
        // Make the timer wait immediately due
        await pool.query(
          `UPDATE opc.wait_registration
           SET deadline_at = clock_timestamp() - interval '5 seconds'
           WHERE company_id = $1 AND step_id = $2`,
          [companyA.companyId, waitTask.result.steps[0]!.stepId],
        );

        const acctA = await registerProviderAccount(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-acct-a',
          providerName: 'openai',
          accountFingerprint: 'fp-b54-t12',
          credentialRef: 'vault://b54/t12',
        });
        const planA = await registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-plan-a',
          providerKey: 'openai-b54-t12',
          primaryAccountId: acctA.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 5_000,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
        });
        const roTransition = await transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-to-readonly',
          planId: planA.result.planId,
          expectedVersion: planA.result.version,
          nextTier: 'READ_ONLY',
          triggerReason: 'Verify WakeStep & VerifyStep READ_ONLY enforcement',
        });

        // Under READ_ONLY: wakeDueWaits MUST no-op (0 woken, step still WAITING)
        const frozenWake = await wakeDueWaits(pool, companyA.companyId);
        expect(frozenWake.wokenCount).toBe(0);
        expect(frozenWake.expiredCount).toBe(0);
        const stepWhileRo = await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [companyA.companyId, waitTask.result.steps[0]!.stepId],
        );
        expect(stepWhileRo.rows[0]?.status).toBe('WAITING');

        // Under READ_ONLY: VerifyStep on step with NO step_result returns 409 COMPANY_STOPPED (READ_ONLY), NOT INVALID_STATE_TRANSITION!
        const roVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${waitTask.result.steps[0]!.stepId}/verify`,
          headers: { authorization: `Bearer ${independentReviewerA.result.apiToken!}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'ev://ro-verify',
            idempotencyKey: 'b54-t12-ro-verify',
          },
        });
        expect(roVerifyRes.statusCode).toBe(409);
        expect(roVerifyRes.json()).toMatchObject({
          error: {
            code: 'COMPANY_STOPPED',
            message: 'Company continuity plan is in READ_ONLY degradation tier',
          },
        });

        // Recover READ_ONLY -> FULL -> wakeDueWaits now wakes the due wait cleanly!
        await transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-t12-to-full',
          planId: planA.result.planId,
          expectedVersion: roTransition.result.plan.version,
          nextTier: 'FULL',
          triggerReason: 'Recover after READ_ONLY drill',
        });
        const resumedWake = await wakeDueWaits(pool, companyA.companyId);
        expect(resumedWake.wokenCount).toBe(1);
        const stepAfterNormal = await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
          [companyA.companyId, waitTask.result.steps[0]!.stepId],
        );
        expect(stepAfterNormal.rows[0]?.status).toBe('READY_TO_RESUME');

        // 8. Stage 4 Thin HTTP Matrix Coverage Closure:
        //    StopCompany (human-without-grant 403+DENY), ProposeBlueprint & CompileManifest
        //    (human-without-grant 403+DENY across same/foreign/absent + foreign==absent 404),
        //    and TransitionBlueprint (401, .strict() 400, human-without-grant 403+DENY across
        //    same/foreign/absent, foreign==absent 404, 409 COMPANY_STOPPED).
        const deniesBeforeHumanStop = await countDeniedAudits(pool, companyA.companyId, {
          principalId: viewerOnlyHuman.result.principalId,
          operation: 'StopCompany',
        });
        const noGrantStopRes = await app.inject({
          method: 'POST',
          url: '/api/company/stop',
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            reason: 'Unauthorized human stop attempt',
            idempotencyKey: 'b54-s4-human-stop-deny',
          },
        });
        expect(noGrantStopRes.statusCode).toBe(403);
        expect(noGrantStopRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: viewerOnlyHuman.result.principalId,
            operation: 'StopCompany',
          }),
        ).toBe(deniesBeforeHumanStop + 1);

        // 8a. ProposeBlueprint: human-without-grant 403+DENY across same/foreign/absent + foreign==absent 404
        const deniesBeforeNoGrantPropose = await countDeniedAudits(pool, companyA.companyId, {
          principalId: viewerOnlyHuman.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const makeProposeBpPayload = (homeOrgId: string, keySuffix: string) => ({
          blueprintKey: `s4-bp-${keySuffix}`,
          homeOrgId,
          roleRef: 'role://s4/test',
          missionRef: 'mission://s4/test',
          gapRationale: 'Stage 4 coverage check',
          costComparison: '100',
          requestedGrants: ['view.query'],
          allowedOperations: ['QueryAuthorizedView'],
          touchedDomains: ['engineering'],
          idempotencyKey: `b54-s4-prop-${keySuffix}`,
        });
        const noGrantPropSame = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: makeProposeBpPayload(companyA.rootOrgId, 'same'),
        });
        const noGrantPropForeign = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: makeProposeBpPayload(companyB.rootOrgId, 'foreign'),
        });
        const noGrantPropAbsent = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: makeProposeBpPayload(absentUuid, 'absent'),
        });
        expect(noGrantPropSame.statusCode).toBe(403);
        expect(noGrantPropForeign.statusCode).toBe(403);
        expect(noGrantPropAbsent.statusCode).toBe(403);
        expect(noGrantPropSame.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(noGrantPropForeign.json()).toEqual(noGrantPropSame.json());
        expect(noGrantPropAbsent.json()).toEqual(noGrantPropSame.json());
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: viewerOnlyHuman.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeNoGrantPropose + 3);

        const authPropForeign = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: makeProposeBpPayload(companyB.rootOrgId, 'auth-foreign'),
        });
        const authPropAbsent = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: makeProposeBpPayload(absentUuid, 'auth-absent'),
        });
        expect(authPropForeign.statusCode).toBe(404);
        expect(authPropAbsent.statusCode).toBe(404);
        expect(authPropForeign.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });
        expect(authPropForeign.json()).toEqual(authPropAbsent.json());

        // 8b. TransitionBlueprint (POST /api/hr/blueprints/:id/review):
        //     401, .strict() 400, human-without-grant 403+DENY across same/foreign/absent,
        //     foreign==absent byte-identical 404, and 409 COMPANY_STOPPED.
        const stage4DraftBpA = await proposeBlueprint(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-s4-draft-bp-a',
          blueprintKey: 'alpha.s4.review.target',
          homeOrgId: companyA.rootOrgId,
          roleRef: 'role://alpha/s4-review',
          missionRef: 'mission://alpha/s4-review',
          gapRationale: 'Stage 4 TransitionBlueprint fixture',
          costComparison: '100',
          requestedGrants: ['view.query'],
          allowedOperations: ['QueryAuthorizedView'],
          touchedDomains: ['engineering'],
          trialBudgetCapMicroUsd: microUsd(100_000n),
        });

        const unauthReviewBpRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${stage4DraftBpA.result.blueprintId}/review`,
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-unauth',
          },
        });
        expect(unauthReviewBpRes.statusCode).toBe(401);
        expect(unauthReviewBpRes.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

        const strictReviewBpRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${stage4DraftBpA.result.blueprintId}/review`,
          headers: { authorization: `Bearer ${hrReviewerA.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            unexpectedReviewField: true,
            idempotencyKey: 'b54-s4-rev-strict',
          },
        });
        expect(strictReviewBpRes.statusCode).toBe(400);
        expect(strictReviewBpRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const deniesBeforeNoGrantRev = await countDeniedAudits(pool, companyA.companyId, {
          principalId: viewerOnlyHuman.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const noGrantRevSame = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${stage4DraftBpA.result.blueprintId}/review`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-nogrant-same',
          },
        });
        const noGrantRevForeign = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bpB.result.blueprintId}/review`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-nogrant-foreign',
          },
        });
        const noGrantRevAbsent = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${absentUuid}/review`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-nogrant-absent',
          },
        });
        expect(noGrantRevSame.statusCode).toBe(403);
        expect(noGrantRevForeign.statusCode).toBe(403);
        expect(noGrantRevAbsent.statusCode).toBe(403);
        expect(noGrantRevSame.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(noGrantRevForeign.json()).toEqual(noGrantRevSame.json());
        expect(noGrantRevAbsent.json()).toEqual(noGrantRevSame.json());
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: viewerOnlyHuman.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeNoGrantRev + 3);

        const authRevForeign = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bpB.result.blueprintId}/review`,
          headers: { authorization: `Bearer ${hrReviewerA.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-auth-foreign',
          },
        });
        const authRevAbsent = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${absentUuid}/review`,
          headers: { authorization: `Bearer ${hrReviewerA.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-auth-absent',
          },
        });
        expect(authRevForeign.statusCode).toBe(404);
        expect(authRevAbsent.statusCode).toBe(404);
        expect(authRevForeign.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });
        expect(authRevForeign.json()).toEqual(authRevAbsent.json());

        // 409 COMPANY_STOPPED for TransitionBlueprint
        const stoppedAForReview = await stopCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-s4-stop-a-review',
          reason: 'Verify TransitionBlueprint 409 COMPANY_STOPPED',
        });
        const stoppedReviewBpRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${stage4DraftBpA.result.blueprintId}/review`,
          headers: { authorization: `Bearer ${hrReviewerA.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'b54-s4-rev-stopped',
          },
        });
        expect(stoppedReviewBpRes.statusCode).toBe(409);
        expect(stoppedReviewBpRes.json()).toMatchObject({
          error: { code: 'COMPANY_STOPPED' },
        });
        await rearmCompany(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-s4-rearm-a-review',
          expectedStopEpoch: stoppedAForReview.result.stopEpoch,
          approvalRef: 'approval://s4-rearm-a',
        });

        // 8c. CompileManifest: human-without-grant 403+DENY across same/foreign/absent + foreign==absent 404
        const deniesBeforeNoGrantCompile = await countDeniedAudits(pool, companyA.companyId, {
          principalId: viewerOnlyHuman.result.principalId,
          operation: 'ManageAgentLifecycle',
        });
        const noGrantCompSame = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bpForCompileA.result.blueprintId}/compile`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: { idempotencyKey: 'b54-s4-comp-nogrant-same' },
        });
        const noGrantCompForeign = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bpB.result.blueprintId}/compile`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: { idempotencyKey: 'b54-s4-comp-nogrant-foreign' },
        });
        const noGrantCompAbsent = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${absentUuid}/compile`,
          headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          payload: { idempotencyKey: 'b54-s4-comp-nogrant-absent' },
        });
        expect(noGrantCompSame.statusCode).toBe(403);
        expect(noGrantCompForeign.statusCode).toBe(403);
        expect(noGrantCompAbsent.statusCode).toBe(403);
        expect(noGrantCompSame.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        expect(noGrantCompForeign.json()).toEqual(noGrantCompSame.json());
        expect(noGrantCompAbsent.json()).toEqual(noGrantCompSame.json());
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: viewerOnlyHuman.result.principalId,
            operation: 'ManageAgentLifecycle',
          }),
        ).toBe(deniesBeforeNoGrantCompile + 3);

        const authCompForeign = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${bpB.result.blueprintId}/compile`,
          headers: { authorization: `Bearer ${hrReviewerA.result.apiToken!}` },
          payload: { idempotencyKey: 'b54-s4-comp-auth-foreign' },
        });
        const authCompAbsent = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${absentUuid}/compile`,
          headers: { authorization: `Bearer ${hrReviewerA.result.apiToken!}` },
          payload: { idempotencyKey: 'b54-s4-comp-auth-absent' },
        });
        expect(authCompForeign.statusCode).toBe(404);
        expect(authCompAbsent.statusCode).toBe(404);
        expect(authCompForeign.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });
        expect(authCompForeign.json()).toEqual(authCompAbsent.json());

        // 9. Stage 4 Kernel readEvents() Direct Historical Redaction Proof (bypassing formatSseFrame):
        //    proves raw opc.outbox_event payloads with Bearer, Basic, founderToken, JWT, PEM, ghp_,
        //    and colon secrets are redacted directly by readEvents(), while promptTokens/totalTokens/
        //    tokenBudget/paramsHash/UUIDs/tokens: 123 are preserved untouched.
        const directKernelEventId = randomUUID();
        const directJwt =
          'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJkaXJlY3Qta2VybmVsIn0.directKernelSig123456';
        const directPem = [
          '-----BEGIN RSA PRIVATE KEY-----',
          'MIIEdirectKernelPrivateKeyBodyLine1',
          '-----END RSA PRIVATE KEY-----',
        ].join('\n');
        const directGhp = 'ghp_directKernelPat1234567890abcdef';
        const directSeqUpdate = await pool.query<{ readonly event_seq: string }>(
          `UPDATE opc.company_guard
           SET event_seq = event_seq + 1
           WHERE company_id = $1
           RETURNING event_seq::text AS event_seq`,
          [companyA.companyId],
        );
        const directSeq = BigInt(directSeqUpdate.rows[0]!.event_seq);
        await pool.query(
          `INSERT INTO opc.outbox_event (
             company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, payload_json
           ) VALUES ($1, $2, $3, 'action.prepared', 'action_intent', $4, $5::jsonb)`,
          [
            companyA.companyId,
            directKernelEventId,
            directSeq.toString(),
            randomUUID(),
            JSON.stringify({
              bearerHeader: 'Authorization: Bearer direct-kernel-bearer-secret-999',
              basicHeader: 'Authorization: Basic dXNlcjpkaXJlY3RCYXNpY1NlY3JldA==',
              digestHeader:
                'Authorization: Digest username="alice_kernel", realm="opc-realm", nonce="nonce_k1", uri="/api/tasks", response="deadbeef1234567890abcdef"',
              digestBracketedPlain:
                'Authorization: Digest username="a]b", realm="foo]bar}baz", nonce="n-direct-777", response="deadbeefdirect777"',
              digestCommaColonPlain:
                'Authorization: Digest realm="foo, ", nonce=":bar-direct-999", response="deadbeefcolon999"',
              digestBracketedJson:
                '{"header":"Authorization: Digest realm=\\"foo]bar}baz\\", nonce=\\"n-json-888\\", response=\\"deadbeefjson888\\"","safe":"preserved-flag"}',
              multilineBearerHeader:
                'Authorization: Bearer multi-line-secret-tok-1\nX-Trace-Id: trace-kernel-999',
              proxyAuthHeader: 'Proxy-Authorization: Basic cHJveHlVc2VyOnByb3h5UGFzczk5',
              cookieHeaderNote:
                'Cookie: session_id=k_s1_secret; auth_token=k_s2_secret; csrf=k_s3_secret\nX-Correlation-Id: corr-kernel-888',
              setCookieHeaderNote:
                'Set-Cookie: sid=k_abc_secret; Path=/; HttpOnly; SameSite=Strict; extra=k_xyz_secret\nX-Server-Tag: srv-kernel-777',
              foldedDigestHeader:
                'Authorization: Digest realm="fold-k-realm",\r\n  nonce="n-kfold-1",\r\n\tresponse="deadbeefkfold1"\r\nX-Trace-Id: safe-after-fold',
              foldedCookieHeader:
                'Cookie: sid="kf]1";\n  csrf="kf}2"; token=kfold_cookie_secret\nX-Safe-After-Cookie: keep',
              foldedDigestWhitespaceFoldHeader:
                'Authorization: Digest realm="a",\r\n   \r\n  nonce="n-direct-ws-999", response="deadbeefdirectws999"\r\nX-Safe-Direct-Ws: keep-direct-ws',
              serializedDiagnostic: JSON.stringify({
                raw: 'X-Request-Id: req-kern-1\r\nAuthorization: Digest realm="ops",\r\n  \r\n  nonce="kern-fold-secret-99"\r\nX-Trace-Id: keep-kern-trace\r\n\r\nDiagnostic body',
              }),
              serializedCookieDiagnostic: JSON.stringify({
                raw: 'X-Request-Id: req-kern-cookie\nCookie: sid="kern-ck-1";\n  \n\tcsrf="kern-ck-secret-88"\nX-Trace-Id: keep-kern-cookie-trace\n\nCookie diagnostic body',
              }),
              serializedColonlessDigest: JSON.stringify({
                raw: 'X-Request-Id: req-kern-noc\r\nAuthorization Digest realm="ops",\r\n  \r\n  nonce="kern-noc-fold-1",\r\n\tresponse="kern-noc-resp-2",\r\n  qop=auth\r\nX-Trace-Id: keep-kern-noc\r\n\r\nColonless body',
              }),
              founderToken: 'opc_tok_founder_raw_kernel_1234567890abcdef',
              webhookSecret: 'whsec_kernel_direct_secret_888',
              'x-api-key': 'raw-x-api-key-kernel-777',
              'set-cookie': 'sid=raw-kernel-cookie-666; HttpOnly',
              privateKeyPem: directPem,
              jwtNote: `jwt=${directJwt} bare ${directJwt}`,
              pemNote: `pem:\n${directPem}`,
              vendorNote: `pat=${directGhp} bare ${directGhp}`,
              colonNote:
                'api_key: colon_key_555, password: colon_pass_444, secret: colon_sec_333, token: colon_tok_222, tokens: 123',
              promptTokens: 512,
              totalTokens: 1024,
              tokenBudget: 8192,
              tokenUsage: { inputTokens: 512, outputTokens: 512 },
              paramsHash: newPrep.result.paramsHash,
              taskId: taskNoResultA.result.taskId,
            }),
          ],
        );

        const directSub = await configureEventSubscription(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          purpose: 'stage4.direct.readEvents.redaction',
          scopeRef: '*',
        });
        const directReadRes = await readEvents(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          subscriptionId: directSub.result.subscriptionId,
          generation: directSub.result.generation,
          afterSeq: directSeq - 1n,
          limit: 20,
        });
        const directEvt = directReadRes.result.events.find(
          (e) => e.eventId === directKernelEventId,
        );
        expect(directEvt).toBeDefined();
        const directPayload = directEvt!.payload;
        expect(directPayload['bearerHeader']).toBe('Authorization: Bearer [REDACTED]');
        expect(directPayload['basicHeader']).toBe('Authorization: Basic [REDACTED]');
        expect(directPayload['digestHeader']).toBe('Authorization: Digest [REDACTED]');
        expect(directPayload['digestBracketedPlain']).toBe('Authorization: Digest [REDACTED]');
        expect(directPayload['digestCommaColonPlain']).toBe('Authorization: Digest [REDACTED]');
        expect(directPayload['digestBracketedJson']).toBe(
          '{"header":"Authorization: Digest [REDACTED]","safe":"preserved-flag"}',
        );
        expect(directPayload['multilineBearerHeader']).toBe(
          'Authorization: Bearer [REDACTED]\nX-Trace-Id: trace-kernel-999',
        );
        expect(directPayload['proxyAuthHeader']).toBe('Proxy-Authorization: Basic [REDACTED]');
        expect(directPayload['cookieHeaderNote']).toBe(
          'Cookie: [REDACTED]\nX-Correlation-Id: corr-kernel-888',
        );
        expect(directPayload['setCookieHeaderNote']).toBe(
          'Set-Cookie: [REDACTED]\nX-Server-Tag: srv-kernel-777',
        );
        expect(directPayload['foldedDigestHeader']).toBe(
          'Authorization: Digest [REDACTED]\r\nX-Trace-Id: safe-after-fold',
        );
        expect(directPayload['foldedCookieHeader']).toBe(
          'Cookie: [REDACTED]\nX-Safe-After-Cookie: keep',
        );
        expect(directPayload['foldedDigestWhitespaceFoldHeader']).toBe(
          'Authorization: Digest [REDACTED]\r\nX-Safe-Direct-Ws: keep-direct-ws',
        );
        expect(typeof directPayload['serializedDiagnostic']).toBe('string');
        const parsedSerializedDiagnostic = JSON.parse(
          directPayload['serializedDiagnostic'] as string,
        ) as { raw: string };
        expect(parsedSerializedDiagnostic.raw).toBe(
          'X-Request-Id: req-kern-1\r\nAuthorization: Digest [REDACTED]\r\nX-Trace-Id: keep-kern-trace\r\n\r\nDiagnostic body',
        );
        expect(typeof directPayload['serializedCookieDiagnostic']).toBe('string');
        const parsedSerializedCookieDiagnostic = JSON.parse(
          directPayload['serializedCookieDiagnostic'] as string,
        ) as { raw: string };
        expect(parsedSerializedCookieDiagnostic.raw).toBe(
          'X-Request-Id: req-kern-cookie\nCookie: [REDACTED]\nX-Trace-Id: keep-kern-cookie-trace\n\nCookie diagnostic body',
        );
        expect(typeof directPayload['serializedColonlessDigest']).toBe('string');
        const parsedSerializedColonlessDigest = JSON.parse(
          directPayload['serializedColonlessDigest'] as string,
        ) as { raw: string };
        expect(parsedSerializedColonlessDigest.raw).toBe(
          'X-Request-Id: req-kern-noc\r\nAuthorization Digest [REDACTED]\r\nX-Trace-Id: keep-kern-noc\r\n\r\nColonless body',
        );
        expect(directPayload['founderToken']).toBe('[REDACTED]');
        expect(directPayload['webhookSecret']).toBe('[REDACTED]');
        expect(directPayload['x-api-key']).toBe('[REDACTED]');
        expect(directPayload['set-cookie']).toBe('[REDACTED]');
        expect(directPayload['privateKeyPem']).toBe('[REDACTED]');
        expect(directPayload['colonNote']).toBe(
          'api_key: [REDACTED], password: [REDACTED], secret: [REDACTED], token: [REDACTED], tokens: 123',
        );
        expect(directPayload['promptTokens']).toBe(512);
        expect(directPayload['totalTokens']).toBe(1024);
        expect(directPayload['tokenBudget']).toBe(8192);
        expect(directPayload['tokenUsage']).toEqual({ inputTokens: 512, outputTokens: 512 });
        expect(directPayload['paramsHash']).toBe(newPrep.result.paramsHash);
        expect(directPayload['taskId']).toBe(taskNoResultA.result.taskId);
        const directEventsSerialized = JSON.stringify(directReadRes.result.events);
        expect(directEventsSerialized).toContain('X-Trace-Id: trace-kernel-999');
        expect(directEventsSerialized).toContain('X-Correlation-Id: corr-kernel-888');
        expect(directEventsSerialized).toContain('X-Server-Tag: srv-kernel-777');
        expect(directEventsSerialized).toContain('X-Trace-Id: safe-after-fold');
        expect(directEventsSerialized).toContain('X-Safe-After-Cookie: keep');
        expect(directEventsSerialized).toContain('X-Safe-Direct-Ws: keep-direct-ws');
        expect(directEventsSerialized).toContain('X-Request-Id: req-kern-1');
        expect(directEventsSerialized).toContain('X-Trace-Id: keep-kern-trace');
        expect(directEventsSerialized).toContain('Diagnostic body');
        expect(directEventsSerialized).toContain('X-Request-Id: req-kern-cookie');
        expect(directEventsSerialized).toContain('X-Trace-Id: keep-kern-cookie-trace');
        expect(directEventsSerialized).toContain('Cookie diagnostic body');
        expect(directEventsSerialized).toContain('X-Request-Id: req-kern-noc');
        expect(directEventsSerialized).toContain('X-Trace-Id: keep-kern-noc');
        expect(directEventsSerialized).toContain('Colonless body');
        expect(directEventsSerialized).toContain('preserved-flag');
        for (const leaked of [
          'direct-kernel-bearer-secret-999',
          'dXNlcjpkaXJlY3RCYXNpY1NlY3JldA==',
          'alice_kernel',
          'opc-realm',
          'nonce_k1',
          'deadbeef1234567890abcdef',
          'a]b',
          'foo]bar}baz',
          'n-direct-777',
          'deadbeefdirect777',
          ':bar-direct-999',
          'deadbeefcolon999',
          'n-json-888',
          'deadbeefjson888',
          'multi-line-secret-tok-1',
          'cHJveHlVc2VyOnByb3h5UGFzczk5',
          'k_s1_secret',
          'k_s2_secret',
          'k_s3_secret',
          'k_abc_secret',
          'k_xyz_secret',
          'fold-k-realm',
          'n-kfold-1',
          'deadbeefkfold1',
          'kf]1',
          'kf}2',
          'kfold_cookie_secret',
          'n-direct-ws-999',
          'deadbeefdirectws999',
          'kern-fold-secret-99',
          'kern-ck-1',
          'kern-ck-secret-88',
          'kern-noc-fold-1',
          'kern-noc-resp-2',
          'opc_tok_founder_raw_kernel_1234567890abcdef',
          'whsec_kernel_direct_secret_888',
          'raw-x-api-key-kernel-777',
          'raw-kernel-cookie-666',
          'MIIEdirectKernelPrivateKeyBodyLine1',
          directJwt,
          directGhp,
          'colon_key_555',
          'colon_pass_444',
          'colon_sec_333',
          'colon_tok_222',
        ]) {
          expect(
            directEventsSerialized,
            `readEvents() must redact ${leaked} directly`,
          ).not.toContain(leaked);
        }

        // 10. Stage 4 Base-Auth-First 403-vs-404 Oracle Closures:
        //     GET /api/approvals?taskId=..., GET /api/tasks/:id, GET /api/tasks/:id/deliverables,
        //     @opc/org validatePlan/activatePlanRevision, and kernel registerWaitInsideTx wait_anchor parity.
        const oracleUrls: ReadonlyArray<{
          readonly label: string;
          readonly sameUrl: string;
          readonly foreignUrl: string;
          readonly absentUrl: string;
        }> = [
          {
            label: 'GET /api/approvals?taskId=...',
            sameUrl: `/api/approvals?taskId=${taskNoResultA.result.taskId}`,
            foreignUrl: `/api/approvals?taskId=${taskB.result.taskId}`,
            absentUrl: `/api/approvals?taskId=${absentUuid}`,
          },
          {
            label: 'GET /api/tasks/:id',
            sameUrl: `/api/tasks/${taskNoResultA.result.taskId}`,
            foreignUrl: `/api/tasks/${taskB.result.taskId}`,
            absentUrl: `/api/tasks/${absentUuid}`,
          },
          {
            label: 'GET /api/tasks/:id/deliverables',
            sameUrl: `/api/tasks/${taskNoResultA.result.taskId}/deliverables`,
            foreignUrl: `/api/tasks/${taskB.result.taskId}/deliverables`,
            absentUrl: `/api/tasks/${absentUuid}/deliverables`,
          },
        ];

        for (const probe of oracleUrls) {
          const deniesBeforeOracleUrl = await countDeniedAudits(pool, companyA.companyId, {
            principalId: noGrantHuman.result.principalId,
            operation: 'QueryAuthorizedView',
          });
          const unauthSame = await app.inject({
            method: 'GET',
            url: probe.sameUrl,
            headers: { authorization: `Bearer ${noGrantHuman.result.apiToken!}` },
          });
          const unauthForeign = await app.inject({
            method: 'GET',
            url: probe.foreignUrl,
            headers: { authorization: `Bearer ${noGrantHuman.result.apiToken!}` },
          });
          const unauthAbsent = await app.inject({
            method: 'GET',
            url: probe.absentUrl,
            headers: { authorization: `Bearer ${noGrantHuman.result.apiToken!}` },
          });
          expect(unauthSame.statusCode, `${probe.label} unauth same`).toBe(403);
          expect(unauthForeign.statusCode, `${probe.label} unauth foreign`).toBe(403);
          expect(unauthAbsent.statusCode, `${probe.label} unauth absent`).toBe(403);
          expect(unauthSame.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
          expect(unauthForeign.json(), `${probe.label} unauth foreign == same`).toEqual(
            unauthSame.json(),
          );
          expect(unauthAbsent.json(), `${probe.label} unauth absent == same`).toEqual(
            unauthSame.json(),
          );
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: noGrantHuman.result.principalId,
              operation: 'QueryAuthorizedView',
            }),
            `${probe.label} DENY audit count`,
          ).toBe(deniesBeforeOracleUrl + 3);

          const authForeign = await app.inject({
            method: 'GET',
            url: probe.foreignUrl,
            headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          });
          const authAbsent = await app.inject({
            method: 'GET',
            url: probe.absentUrl,
            headers: { authorization: `Bearer ${viewerOnlyHuman.result.apiToken!}` },
          });
          expect(authForeign.statusCode, `${probe.label} auth foreign`).toBe(404);
          expect(authAbsent.statusCode, `${probe.label} auth absent`).toBe(404);
          expect(authForeign.json()).toMatchObject({
            error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
          });
          expect(authForeign.json(), `${probe.label} auth foreign == absent`).toEqual(
            authAbsent.json(),
          );
        }

        // Org validatePlan & activatePlanRevision unauthorized FORBIDDEN+DENY parity across foreign vs absent
        const { planVersionId } = await import('../../packages/shared/src/index.js');
        const absentPlanVersionId = planVersionId(absentUuid);
        const companyC = await bootstrapCompany(pool, {
          companyName: 'Hardening Regressions Gamma',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'b54-s4-boot-c',
        });
        const taskC = await createTask(bus, {
          companyId: companyC.companyId,
          actorPrincipalId: companyC.founderPrincipalId,
          idempotencyKey: 'b54-s4-task-c',
          title: 'Gamma Foreign Task',
          steps: [{ stepKey: 'g1', title: 'Gamma Step', executionTier: 'T1' }],
        });
        const planC = await proposePlan(bus, {
          companyId: companyC.companyId,
          actorPrincipalId: companyC.founderPrincipalId,
          taskId: taskC.result.taskId,
          steps: [{ stepKey: 'g1' }],
          idempotencyKey: 'b54-s4-plan-c',
        });
        const deniesBeforeOrgOracle = await countDeniedAudits(pool, companyA.companyId, {
          principalId: noGrantHuman.result.principalId,
          operation: 'RouteOrgRequest',
        });
        await expectOpcErrorCode(
          validatePlan(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            planVersionId: planC.result.planVersionId,
            decision: 'VALIDATE',
            expectedVersion: 1,
            idempotencyKey: 'b54-s4-val-foreign',
          }),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          validatePlan(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            planVersionId: absentPlanVersionId,
            decision: 'VALIDATE',
            expectedVersion: 1,
            idempotencyKey: 'b54-s4-val-absent',
          }),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          activatePlanRevision(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            planVersionId: planC.result.planVersionId,
            expectedTaskVersion: 1,
            expectedPlanVersion: 1,
            idempotencyKey: 'b54-s4-act-foreign',
          }),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          activatePlanRevision(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            planVersionId: absentPlanVersionId,
            expectedTaskVersion: 1,
            expectedPlanVersion: 1,
            idempotencyKey: 'b54-s4-act-absent',
          }),
          'FORBIDDEN',
        );
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: noGrantHuman.result.principalId,
            operation: 'RouteOrgRequest',
          }),
        ).toBe(deniesBeforeOrgOracle + 4);

        // Kernel registerWaitInsideTx absent vs foreign wait_anchor parity
        const waitAnchorOracleTask = await createTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'b54-s4-wait-anchor-task',
          title: 'Wait Anchor Oracle Task',
          steps: [{ stepKey: 'wa1', title: 'Wait Anchor Step', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          taskId: waitAnchorOracleTask.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'b54-s4-wait-anchor-ready',
        });
        const waitAnchorClaim = await claimStep(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: activeWorkerA.result.principalId,
          stepId: waitAnchorOracleTask.result.steps[0]!.stepId,
          idempotencyKey: 'b54-s4-wait-anchor-claim',
        });
        const foreignAnchorErr = await expectOpcErrorCode(
          submitStepOutcome(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: activeWorkerA.result.principalId,
            stepId: waitAnchorOracleTask.result.steps[0]!.stepId,
            runId: waitAnchorClaim.result.runId,
            leaseId: waitAnchorClaim.result.leaseId,
            fencingEpoch: waitAnchorClaim.result.fencingEpoch,
            kind: 'register_wait',
            anchorId: claimB.result.anchorId,
            anchorSequence: claimB.result.anchorSequence,
            waitKind: 'TIMER',
            deadlineMs: 60_000,
            idempotencyKey: 'b54-s4-wait-anchor-foreign',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const absentAnchorErr = await expectOpcErrorCode(
          submitStepOutcome(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: activeWorkerA.result.principalId,
            stepId: waitAnchorOracleTask.result.steps[0]!.stepId,
            runId: waitAnchorClaim.result.runId,
            leaseId: waitAnchorClaim.result.leaseId,
            fencingEpoch: waitAnchorClaim.result.fencingEpoch,
            kind: 'register_wait',
            anchorId: absentUuid,
            anchorSequence: claimB.result.anchorSequence,
            waitKind: 'TIMER',
            deadlineMs: 60_000,
            idempotencyKey: 'b54-s4-wait-anchor-absent',
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expect({
          code: foreignAnchorErr.code,
          message: foreignAnchorErr.message,
          details: foreignAnchorErr.details,
        }).toEqual({
          code: absentAnchorErr.code,
          message: absentAnchorErr.message,
          details: absentAnchorErr.details,
        });

        // Kernel getActionIntent base-auth-first 403-vs-404 oracle closure (F-005):
        // grantless active principal gets identical FORBIDDEN + exact +1 DENY audit each across
        // same-tenant, foreign-tenant, and absent actionIntentId; authorized principal gets
        // identical NOT_FOUND_OR_FORBIDDEN across foreign vs absent and succeeds on own-tenant.
        const absentActionId = actionId(absentUuid);
        const deniesBeforeGetActionIntent = await countDeniedAudits(pool, companyA.companyId, {
          principalId: noGrantHuman.result.principalId,
          operation: 'QueryAuthorizedView',
        });
        const noGrantActionSameErr = await expectOpcErrorCode(
          getActionIntent(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            actionIntentId: newPrep.result.actionIntentId,
          }),
          'FORBIDDEN',
        );
        const noGrantActionForeignErr = await expectOpcErrorCode(
          getActionIntent(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            actionIntentId: prepB.result.actionIntentId,
          }),
          'FORBIDDEN',
        );
        const noGrantActionAbsentErr = await expectOpcErrorCode(
          getActionIntent(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: noGrantHuman.result.principalId,
            actionIntentId: absentActionId,
          }),
          'FORBIDDEN',
        );
        expect({
          code: noGrantActionForeignErr.code,
          message: noGrantActionForeignErr.message,
          details: noGrantActionForeignErr.details,
        }).toEqual({
          code: noGrantActionSameErr.code,
          message: noGrantActionSameErr.message,
          details: noGrantActionSameErr.details,
        });
        expect({
          code: noGrantActionAbsentErr.code,
          message: noGrantActionAbsentErr.message,
          details: noGrantActionAbsentErr.details,
        }).toEqual({
          code: noGrantActionSameErr.code,
          message: noGrantActionSameErr.message,
          details: noGrantActionSameErr.details,
        });
        expect(
          await countDeniedAudits(pool, companyA.companyId, {
            principalId: noGrantHuman.result.principalId,
            operation: 'QueryAuthorizedView',
          }),
        ).toBe(deniesBeforeGetActionIntent + 3);

        const authActionForeignErr = await expectOpcErrorCode(
          getActionIntent(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            actionIntentId: prepB.result.actionIntentId,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        const authActionAbsentErr = await expectOpcErrorCode(
          getActionIntent(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            actionIntentId: absentActionId,
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );
        expect(authActionForeignErr.message).toBe('Action intent not found or access denied');
        expect({
          code: authActionForeignErr.code,
          message: authActionForeignErr.message,
          details: authActionForeignErr.details,
        }).toEqual({
          code: authActionAbsentErr.code,
          message: authActionAbsentErr.message,
          details: authActionAbsentErr.details,
        });

        const ownActionIntent = await getActionIntent(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          actionIntentId: newPrep.result.actionIntentId,
        });
        expect(ownActionIntent.result.actionIntentId).toBe(newPrep.result.actionIntentId);
        expect(ownActionIntent.result.companyId).toBe(companyA.companyId);

        // 11. Stage 4 Media Stream Ticket Immediate Token Revocation (401) + Media 403-vs-404 Parity:
        //     revoking the originating opc.api_token while principal.active stays true MUST immediately
        //     reject existing ?ticket= redemption with 401 UNAUTHORIZED!
        const { mkdtempSync, rmSync } = await import('node:fs');
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { LocalArtifactStore } = await import('../../packages/gateway/src/index.js');

        const mediaTempDir = mkdtempSync(join(tmpdir(), 'opc-b54-s4-media-'));
        const mediaApp = createOpcServer({
          pool,
          bus,
          artifactStore: new LocalArtifactStore(mediaTempDir),
        });
        await mediaApp.ready();
        try {
          // Issue TWO distinct active API tokens for the SAME principal (founderA) to prove strict
          // per-token binding (not principal-level fallback) and inactive-company rejection (F-005).
          const tokenId1 = randomUUID();
          const tokenId2 = randomUUID();
          const token1 = generateApiToken();
          const token2 = generateApiToken();
          await pool.query(
            `INSERT INTO opc.api_token (company_id, id, principal_id, token_hash, label)
             VALUES ($1, $2, $3, $4, 'b54-s4-media-dual-1'),
                    ($1, $5, $3, $6, 'b54-s4-media-dual-2')`,
            [
              companyA.companyId,
              tokenId1,
              companyA.founderPrincipalId,
              token1.tokenHash,
              tokenId2,
              token2.tokenHash,
            ],
          );

          const tinyPng = Buffer.from([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
          ]);
          const uploadA = await mediaApp.inject({
            method: 'POST',
            url: '/api/founder-desk/attachments',
            headers: {
              authorization: `Bearer ${token1.rawToken}`,
              'content-type': 'application/octet-stream',
              'x-opc-filename': 'stage4-ticket-test.png',
              'x-opc-mime-type': 'image/png',
            },
            payload: tinyPng,
          });
          expect(uploadA.statusCode).toBe(201);
          const mediaIdA = String(
            (uploadA.json() as { attachment: { attachmentId: string } }).attachment.attachmentId,
          );

          const uploadC = await mediaApp.inject({
            method: 'POST',
            url: '/api/founder-desk/attachments',
            headers: {
              authorization: `Bearer ${companyC.founderToken!}`,
              'content-type': 'application/octet-stream',
              'x-opc-filename': 'gamma-foreign.png',
              'x-opc-mime-type': 'image/png',
            },
            payload: tinyPng,
          });
          expect(uploadC.statusCode).toBe(201);
          const mediaIdC = String(
            (uploadC.json() as { attachment: { attachmentId: string } }).attachment.attachmentId,
          );

          // Unauthorized noGrantHuman probing POST /api/media/:id/stream-ticket gets identical 403+DENY across same/foreign/absent
          const deniesBeforeMediaOracle = await countDeniedAudits(pool, companyA.companyId, {
            principalId: noGrantHuman.result.principalId,
            operation: 'QueryAuthorizedView',
          });
          const mediaUnauthSame = await mediaApp.inject({
            method: 'POST',
            url: `/api/media/${mediaIdA}/stream-ticket`,
            headers: { authorization: `Bearer ${noGrantHuman.result.apiToken!}` },
          });
          const mediaUnauthForeign = await mediaApp.inject({
            method: 'POST',
            url: `/api/media/${mediaIdC}/stream-ticket`,
            headers: { authorization: `Bearer ${noGrantHuman.result.apiToken!}` },
          });
          const mediaUnauthAbsent = await mediaApp.inject({
            method: 'POST',
            url: `/api/media/${absentUuid}/stream-ticket`,
            headers: { authorization: `Bearer ${noGrantHuman.result.apiToken!}` },
          });
          expect(mediaUnauthSame.statusCode).toBe(403);
          expect(mediaUnauthForeign.statusCode).toBe(403);
          expect(mediaUnauthAbsent.statusCode).toBe(403);
          expect(mediaUnauthForeign.json()).toEqual(mediaUnauthSame.json());
          expect(mediaUnauthAbsent.json()).toEqual(mediaUnauthSame.json());
          expect(
            await countDeniedAudits(pool, companyA.companyId, {
              principalId: noGrantHuman.result.principalId,
              operation: 'QueryAuthorizedView',
            }),
          ).toBe(deniesBeforeMediaOracle + 3);

          const issuedTicket1Res = await mediaApp.inject({
            method: 'POST',
            url: `/api/media/${mediaIdA}/stream-ticket`,
            headers: { authorization: `Bearer ${token1.rawToken}` },
          });
          expect(issuedTicket1Res.statusCode).toBe(200);
          const ticket1 = issuedTicket1Res.json() as { url: string };

          const issuedTicket2Res = await mediaApp.inject({
            method: 'POST',
            url: `/api/media/${mediaIdA}/stream-ticket`,
            headers: { authorization: `Bearer ${token2.rawToken}` },
          });
          expect(issuedTicket2Res.statusCode).toBe(200);
          const ticket2 = issuedTicket2Res.json() as { url: string };

          const beforeRevokeStream1 = await mediaApp.inject({
            method: 'GET',
            url: ticket1.url,
          });
          expect(beforeRevokeStream1.statusCode).toBe(200);

          const beforeRevokeStream2 = await mediaApp.inject({
            method: 'GET',
            url: ticket2.url,
          });
          expect(beforeRevokeStream2.statusCode).toBe(200);

          // Revoke ONLY tokenId1 while keeping tokenId2 active AND opc.principal.active = true
          await pool.query(
            `UPDATE opc.api_token
             SET revoked_at = clock_timestamp()
             WHERE company_id = $1 AND id = $2`,
            [companyA.companyId, tokenId1],
          );

          const afterRevokeStream1 = await mediaApp.inject({
            method: 'GET',
            url: ticket1.url,
          });
          expect(afterRevokeStream1.statusCode).toBe(401);
          expect(afterRevokeStream1.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

          // ticket2 (bound to still-active tokenId2 of the same principal) MUST continue to succeed
          const afterRevokeStream2 = await mediaApp.inject({
            method: 'GET',
            url: ticket2.url,
          });
          expect(afterRevokeStream2.statusCode).toBe(200);

          // Separately transition opc.company.status to non-'ACTIVE' ('ARCHIVED' per 0001_m1_kernel.sql CHECK)
          // and assert ticket2 fails with 401 UNAUTHORIZED even while tokenId2 is active and principal.active = true
          await pool.query(
            `UPDATE opc.company
             SET status = 'ARCHIVED', updated_at = clock_timestamp()
             WHERE id = $1`,
            [companyA.companyId],
          );
          try {
            const inactiveCompanyStream2 = await mediaApp.inject({
              method: 'GET',
              url: ticket2.url,
            });
            expect(inactiveCompanyStream2.statusCode).toBe(401);
            expect(inactiveCompanyStream2.json()).toMatchObject({
              error: { code: 'UNAUTHORIZED' },
            });
          } finally {
            await pool.query(
              `UPDATE opc.company
               SET status = 'ACTIVE', updated_at = clock_timestamp()
               WHERE id = $1`,
              [companyA.companyId],
            );
          }

          // Confirm restoring opc.company.status = 'ACTIVE' restores ticket2 redemption (200)
          const restoredCompanyStream2 = await mediaApp.inject({
            method: 'GET',
            url: ticket2.url,
          });
          expect(restoredCompanyStream2.statusCode).toBe(200);
        } finally {
          await mediaApp.close();
          rmSync(mediaTempDir, { recursive: true, force: true });
        }
      } finally {
        await app.close();
      }
    });
  });

  it('13. BLK-E02 CreateTask HTTP 400 Caller-Supplied ID Strip Parity & Server-Minted UUIDs (ADR-0044 Stage 1): rejects foreign and absent taskId/stepId with byte-identical 400 VALIDATION_ERROR (zero 409 CONFLICT_CAS oracle) and succeeds 201 when omitted', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'BLK-E02 CreateTask Tenant Alpha',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'blke02-t13-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'BLK-E02 CreateTask Tenant Beta',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'blke02-t13-boot-b',
      });

      const foreignTask = await createTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'blke02-t13-foreign-task-b',
        title: 'Tenant B Existing Task',
        steps: [{ stepKey: 's1', title: 'Foreign Step', executionTier: 'T1' }],
      });
      const foreignTaskId = foreignTask.result.taskId;
      const foreignStepId = foreignTask.result.steps[0]!.stepId;
      const absentUuid = randomUUID();

      const app = createOpcServer({ pool, bus });
      await app.ready();
      try {
        // 13a. Foreign existing taskId vs absent random taskId -> byte-identical 400 VALIDATION_ERROR (zero 409 oracle)
        const foreignTaskIdRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            taskId: foreignTaskId,
            title: 'Forged Foreign Task ID Probe',
            steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-t13-forged-task-f',
          },
        });
        const absentTaskIdRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            taskId: absentUuid,
            title: 'Forged Absent Task ID Probe',
            steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
            idempotencyKey: 'blke02-t13-forged-task-a',
          },
        });
        expect(foreignTaskIdRes.statusCode).toBe(400);
        expect(absentTaskIdRes.statusCode).toBe(400);
        expect(foreignTaskIdRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(foreignTaskIdRes.body).toBe(absentTaskIdRes.body);
        expect(foreignTaskIdRes.json()).toEqual(absentTaskIdRes.json());

        // 13b. Foreign existing stepId vs absent random stepId in steps[0] -> byte-identical 400 VALIDATION_ERROR (zero 409 oracle)
        const foreignStepIdRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Forged Foreign Step ID Probe',
            steps: [
              {
                stepId: foreignStepId,
                stepKey: 's1',
                title: 'Step 1',
                executionTier: 'T1',
              },
            ],
            idempotencyKey: 'blke02-t13-forged-step-f',
          },
        });
        const absentStepIdRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Forged Absent Step ID Probe',
            steps: [
              {
                stepId: absentUuid,
                stepKey: 's1',
                title: 'Step 1',
                executionTier: 'T1',
              },
            ],
            idempotencyKey: 'blke02-t13-forged-step-a',
          },
        });
        expect(foreignStepIdRes.statusCode).toBe(400);
        expect(absentStepIdRes.statusCode).toBe(400);
        expect(foreignStepIdRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        expect(foreignStepIdRes.body).toBe(absentStepIdRes.body);
        expect(foreignStepIdRes.json()).toEqual(absentStepIdRes.json());

        // 13c. Omitting both body idempotencyKey and Idempotency-Key header returns 400 VALIDATION_ERROR
        const missingIdemKeyRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            title: 'Missing Idempotency Key Task',
            steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
          },
        });
        expect(missingIdemKeyRes.statusCode).toBe(400);
        expect(missingIdemKeyRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // 13d. Valid POST /api/tasks without taskId/stepId succeeds (201) with server-minted UUIDs,
        // and idempotent replay returns 200 with the same taskId (body idempotencyKey, header Idempotency-Key, and body-over-header precedence)
        const validPayloadBase = {
          title: 'Server-Minted UUID Task',
          goal: 'Confirm BLK-E02 server-side UUID minting on POST /api/tasks',
          steps: [
            { stepKey: 's1', title: 'Step 1', executionTier: 'T1' },
            { stepKey: 's2', title: 'Step 2', executionTier: 'T1', dependsOnStepKeys: ['s1'] },
          ],
        };
        const validCreateRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            ...validPayloadBase,
            idempotencyKey: 'blke02-t13-valid-create',
          },
        });
        expect(validCreateRes.statusCode).toBe(201);
        const created = validCreateRes.json() as {
          taskId: string;
          companyId: string;
          status: string;
          replayed: boolean;
          steps: Array<{ stepId: string; stepKey: string }>;
        };
        const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        expect(created.companyId).toBe(companyA.companyId);
        expect(created.status).toBe('DRAFT');
        expect(created.replayed).toBe(false);
        expect(created.taskId).toMatch(uuidPattern);
        expect(created.steps).toHaveLength(2);
        expect(created.steps[0]!.stepId).toMatch(uuidPattern);
        expect(created.steps[1]!.stepId).toMatch(uuidPattern);
        expect(created.steps[0]!.stepId).not.toBe(created.steps[1]!.stepId);

        const replayBodyRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            ...validPayloadBase,
            idempotencyKey: 'blke02-t13-valid-create',
          },
        });
        expect(replayBodyRes.statusCode).toBe(200);
        const replayedBody = replayBodyRes.json() as { taskId: string; replayed: boolean };
        expect(replayedBody.taskId).toBe(created.taskId);
        expect(replayedBody.replayed).toBe(true);

        const replayHeaderRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'idempotency-key': 'blke02-t13-valid-create',
          },
          payload: validPayloadBase,
        });
        expect(replayHeaderRes.statusCode).toBe(200);
        const replayedHeader = replayHeaderRes.json() as { taskId: string; replayed: boolean };
        expect(replayedHeader.taskId).toBe(created.taskId);
        expect(replayedHeader.replayed).toBe(true);

        const replayBodyPrecedenceRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'idempotency-key': 'blke02-t13-ignored-header-key',
          },
          payload: {
            ...validPayloadBase,
            idempotencyKey: 'blke02-t13-valid-create',
          },
        });
        expect(replayBodyPrecedenceRes.statusCode).toBe(200);
        const replayedPrecedence = replayBodyPrecedenceRes.json() as {
          taskId: string;
          replayed: boolean;
        };
        expect(replayedPrecedence.taskId).toBe(created.taskId);
        expect(replayedPrecedence.replayed).toBe(true);

        // 13e. Non-HTTP internal kernel callers retaining explicit taskId/stepId still fail cleanly with CONFLICT_CAS (never raw 500)
        await expectOpcErrorCode(
          createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'blke02-t13-internal-dup-task',
            taskId: foreignTaskId,
            title: 'Internal Kernel Explicit Dup Task',
            steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
          }),
          'CONFLICT_CAS',
        );
        await expectOpcErrorCode(
          createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'blke02-t13-internal-dup-step',
            title: 'Internal Kernel Explicit Dup Step',
            steps: [{ stepId: foreignStepId, stepKey: 's1', title: 'Step 1', executionTier: 'T1' }],
          }),
          'CONFLICT_CAS',
        );

        // 13f. Real PostgreSQL SQLSTATE 23505 inside SAVEPOINT opc_create_task_ids retry loop (on opc.step AFTER opc.task succeeds):
        // Uses a temporary BEFORE INSERT ON opc.step trigger + non-transactional sequence (so hit counter survives ROLLBACK TO SAVEPOINT)
        const countCompanyTaskGraph = async (): Promise<{
          readonly tasks: number;
          readonly steps: number;
          readonly deps: number;
        }> => {
          const res = await pool.query<{
            readonly task_cnt: string;
            readonly step_cnt: string;
            readonly dep_cnt: string;
          }>(
            `SELECT
               (SELECT COUNT(*)::text FROM opc.task WHERE company_id = $1) AS task_cnt,
               (SELECT COUNT(*)::text FROM opc.step WHERE company_id = $1) AS step_cnt,
               (SELECT COUNT(*)::text FROM opc.step_dependency WHERE company_id = $1) AS dep_cnt`,
            [companyA.companyId],
          );
          const row = res.rows[0]!;
          return {
            tasks: Number.parseInt(row.task_cnt, 10),
            steps: Number.parseInt(row.step_cnt, 10),
            deps: Number.parseInt(row.dep_cnt, 10),
          };
        };

        await pool.query(`
          CREATE TABLE opc._test_blke02_step_collision_cfg (
            id integer PRIMARY KEY,
            target_company_id uuid NOT NULL,
            collision_step_id uuid NOT NULL,
            fail_count integer NOT NULL
          )
        `);
        await pool.query(`
          CREATE SEQUENCE opc._test_blke02_step_collision_seq START WITH 1 INCREMENT BY 1
        `);
        await pool.query(`
          CREATE OR REPLACE FUNCTION opc._test_blke02_force_step_collision()
          RETURNS TRIGGER AS $$
          DECLARE
            cfg RECORD;
            hit_num bigint;
          BEGIN
            SELECT target_company_id, collision_step_id, fail_count
              INTO cfg
              FROM opc._test_blke02_step_collision_cfg
             WHERE id = 1;
            IF FOUND THEN
              IF NEW.company_id = cfg.target_company_id AND NEW.step_key = 's1' THEN
                IF NOT EXISTS (
                  SELECT 1 FROM opc.task WHERE company_id = NEW.company_id AND id = NEW.task_id
                ) THEN
                  RAISE EXCEPTION 'Expected parent opc.task row to exist before step collision';
                END IF;
                hit_num := nextval('opc._test_blke02_step_collision_seq');
                IF hit_num <= cfg.fail_count THEN
                  NEW.id := cfg.collision_step_id;
                END IF;
              END IF;
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql
        `);
        await pool.query(`
          CREATE TRIGGER trg_test_blke02_force_step_collision
            BEFORE INSERT ON opc.step
            FOR EACH ROW
            EXECUTE FUNCTION opc._test_blke02_force_step_collision()
        `);

        try {
          // 13f(i). Single collision on attempt 1 -> SAVEPOINT opc_create_task_ids rolls back attempt 1 opc.task, retries, succeeds on attempt 2 with exact 1 task + complete DAG
          const countsBeforeRetry = await countCompanyTaskGraph();
          await pool.query(
            `INSERT INTO opc._test_blke02_step_collision_cfg (id, target_company_id, collision_step_id, fail_count)
             VALUES (1, $1, $2, 1)
             ON CONFLICT (id) DO UPDATE
               SET target_company_id = EXCLUDED.target_company_id,
                   collision_step_id = EXCLUDED.collision_step_id,
                   fail_count = EXCLUDED.fail_count`,
            [companyA.companyId, foreignStepId],
          );
          await pool.query(`SELECT setval('opc._test_blke02_step_collision_seq', 1, false)`);

          const retrySuccess = await createTask(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            idempotencyKey: 'blke02-t13-savepoint-retry-1',
            title: 'Savepoint Retry Recovered Task',
            steps: [
              { stepKey: 's1', title: 'Step 1', executionTier: 'T1' },
              { stepKey: 's2', title: 'Step 2', executionTier: 'T1', dependsOnStepKeys: ['s1'] },
            ],
          });
          expect(retrySuccess.replayed).toBe(false);
          expect(retrySuccess.result.taskId).toMatch(uuidPattern);
          expect(retrySuccess.result.steps).toHaveLength(2);
          const recoveredStep1 = retrySuccess.result.steps.find((s) => s.stepKey === 's1')!;
          const recoveredStep2 = retrySuccess.result.steps.find((s) => s.stepKey === 's2')!;
          expect(recoveredStep1.stepId).not.toBe(foreignStepId);
          expect(recoveredStep2.stepId).not.toBe(foreignStepId);

          const seqAfterRetry = (
            await pool.query<{ readonly last_value: string; readonly is_called: boolean }>(
              `SELECT last_value::text, is_called FROM opc._test_blke02_step_collision_seq`,
            )
          ).rows[0]!;
          expect(seqAfterRetry.is_called).toBe(true);
          expect(Number.parseInt(seqAfterRetry.last_value, 10)).toBe(2);

          const countsAfterRetry = await countCompanyTaskGraph();
          expect(countsAfterRetry.tasks).toBe(countsBeforeRetry.tasks + 1);
          expect(countsAfterRetry.steps).toBe(countsBeforeRetry.steps + 2);
          expect(countsAfterRetry.deps).toBe(countsBeforeRetry.deps + 1);

          const committedDeps = await pool.query<{
            readonly step_id: string;
            readonly depends_on_step_id: string;
          }>(
            `SELECT step_id, depends_on_step_id
             FROM opc.step_dependency
             WHERE company_id = $1 AND task_id = $2`,
            [companyA.companyId, retrySuccess.result.taskId],
          );
          expect(committedDeps.rows).toEqual([
            {
              step_id: recoveredStep2.stepId,
              depends_on_step_id: recoveredStep1.stepId,
            },
          ]);

          // 13f(ii). Collisions across all retry attempts (1 initial + 3 retries = 4 attempts) -> rejects with CONFLICT_CAS and commits zero partial rows
          const countsBeforeExhaust = await countCompanyTaskGraph();
          await pool.query(
            `UPDATE opc._test_blke02_step_collision_cfg SET fail_count = 4 WHERE id = 1`,
          );
          await pool.query(`SELECT setval('opc._test_blke02_step_collision_seq', 1, false)`);

          const exhaustErr = await expectOpcErrorCode(
            createTask(bus, {
              companyId: companyA.companyId,
              actorPrincipalId: companyA.founderPrincipalId,
              idempotencyKey: 'blke02-t13-savepoint-exhaust',
              title: 'Savepoint Exhausted Task',
              steps: [
                { stepKey: 's1', title: 'Step 1', executionTier: 'T1' },
                { stepKey: 's2', title: 'Step 2', executionTier: 'T1', dependsOnStepKeys: ['s1'] },
              ],
            }),
            'CONFLICT_CAS',
          );
          expect(exhaustErr.message).toContain(
            'Failed to allocate unique task or step identifiers after retries',
          );

          const seqAfterExhaust = (
            await pool.query<{ readonly last_value: string; readonly is_called: boolean }>(
              `SELECT last_value::text, is_called FROM opc._test_blke02_step_collision_seq`,
            )
          ).rows[0]!;
          expect(seqAfterExhaust.is_called).toBe(true);
          expect(Number.parseInt(seqAfterExhaust.last_value, 10)).toBe(4);

          const countsAfterExhaust = await countCompanyTaskGraph();
          expect(countsAfterExhaust).toEqual(countsBeforeExhaust);
          const exhaustedTaskRows = await pool.query<{ readonly cnt: string }>(
            `SELECT COUNT(*)::text AS cnt
             FROM opc.task
             WHERE company_id = $1 AND title = 'Savepoint Exhausted Task'`,
            [companyA.companyId],
          );
          expect(Number.parseInt(exhaustedTaskRows.rows[0]!.cnt, 10)).toBe(0);
        } finally {
          await pool.query(
            `DROP TRIGGER IF EXISTS trg_test_blke02_force_step_collision ON opc.step`,
          );
          await pool.query(
            `DROP FUNCTION IF EXISTS opc._test_blke02_force_step_collision()`,
          );
          await pool.query(`DROP SEQUENCE IF EXISTS opc._test_blke02_step_collision_seq`);
          await pool.query(`DROP TABLE IF EXISTS opc._test_blke02_step_collision_cfg`);
        }
      } finally {
        await app.close();
      }
    });
  });
});
