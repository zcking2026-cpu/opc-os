import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import { OpcServerBackgroundRuntime } from '../../apps/server/src/background-runtime.js';
import {
  ExternalMcpManager,
  HttpModelGateway,
  LocalArtifactStore,
  MAGPIE_CODEX_MODELS,
  ManagedMcpGateway,
  buildPricingMapFromCatalog,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  openEnvelope,
  prepareAction,
  registerArtifact,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { microUsd, nonNegativeMicroUsd } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

function makeSseResponse(
  chunks: readonly string[],
  usage?: { prompt_tokens: number; completion_tokens: number },
): Response {
  const encoder = new TextEncoder();
  const lines: string[] = chunks.map(
    (delta) => `data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`,
  );
  lines.push(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      ...(usage !== undefined ? { usage } : {}),
    })}\n\n`,
  );
  lines.push('data: [DONE]\n\n');
  const payload = lines.join('');
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(payload));
        controller.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
}

describe('Founder Desk & User/AI View Separation Integration', () => {
  let artifactTempDir = '';

  beforeAll(async () => {
    artifactTempDir = await mkdtemp(join(tmpdir(), 'opc-founder-desk-test-'));
  });

  afterAll(async () => {
    if (artifactTempDir.length > 0) {
      await rm(artifactTempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('enforces session identity, task detail isolation, audience=user/ops deliverables, expectedResultId verification, and reviewRef approvals', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(artifactTempDir, `store-${randomUUID()}`));

      const coA = await bootstrapCompany(pool, {
        companyName: 'Desk Alpha Co',
        founderName: 'Alice Founder',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-a:${randomUUID()}`,
      });
      const coB = await bootstrapCompany(pool, {
        companyName: 'Desk Beta Co',
        founderName: 'Bob Other',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-b:${randomUUID()}`,
      });

      const founderTokenA = coA.founderToken!;
      const workerTokenA = coA.t0WorkerToken!;
      const founderTokenB = coB.founderToken!;

      // Create a view-only human in Company A (has view.query only, NO task.create)
      const viewerRes = await createPrincipal(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `viewer:${randomUUID()}`,
        kind: 'human',
        name: 'View-Only Human',
        orgId: coA.rootOrgId,
        permissions: ['view.query'],
        issueApiToken: true,
      });
      const viewerTokenA = viewerRes.result.apiToken!;

      // Open operating envelope and create an active provider account in Company A
      const envRes = await openEnvelope(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `env:${randomUUID()}`,
        accountId: coA.budgetAccountId,
        orgId: coA.rootOrgId,
        ownerPrincipalId: coA.founderPrincipalId,
        label: 'Codex Ops Envelope',
        capMicroUsd: nonNegativeMicroUsd(50_000_000n),
      });
      const providerAccountId = randomUUID();
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [coA.companyId, providerAccountId, `magpie:${coA.companyId}`],
      );

      // Create a 2-step dependent task with acceptanceCriteria
      const created = await createTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-create:${randomUUID()}`,
        title: 'Launch Pricing Analysis',
        goal: 'Analyze 3 competitors and recommend developer pricing',
        acceptanceCriteria: ['Include 3 competitors', 'Provide concrete price recommendation'],
        envelopeId: envRes.result.envelopeId,
        steps: [
          { stepKey: 'step-1', title: 'Collect pricing data', executionTier: 'T1' },
          {
            stepKey: 'step-2',
            title: 'Draft final recommendation',
            executionTier: 'T2',
            dependsOnStepKeys: ['step-1'],
          },
        ],
      });
      const taskIdStr = created.result.taskId;
      const step1Id = created.result.steps[0]!.stepId;

      await transitionTask(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `task-ready:${randomUUID()}`,
        taskId: created.result.taskId,
        expectedVersion: created.result.version,
        targetStatus: 'READY',
      });

      // Worker claims step-1, writes a verified artifact, settles usage, and submits outcome -> step-1 VERIFYING (task still ACTIVE!)
      const claimed = await claimStep(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.t0WorkerPrincipalId,
        idempotencyKey: `claim:${randomUUID()}`,
        stepId: step1Id,
      });
      const storedBlob = await artifactStore.writeContent({
        companyId: coA.companyId,
        logicalId: 'pricing-report',
        bytes: '# Competitor Pricing\n- Vendor A: $19/mo\n- Vendor B: $29/mo\n- Recommendation: $24/mo',
      });
      const regArt = await registerArtifact(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.t0WorkerPrincipalId,
        idempotencyKey: `art:${randomUUID()}`,
        taskId: created.result.taskId,
        stepId: step1Id,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        logicalId: 'pricing-report',
        contentHash: storedBlob.contentHash,
        storageRef: storedBlob.storageRef,
        byteLength: BigInt(storedBlob.byteLength),
        mediaType: 'text/markdown',
      });
      await settleUsage(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.founderPrincipalId,
        idempotencyKey: `settle:${randomUUID()}`,
        envelopeId: envRes.result.envelopeId,
        taskId: created.result.taskId,
        stepId: step1Id,
        runId: claimed.result.runId,
        billLine: `test-usage:${randomUUID()}`,
        providerAccount: providerAccountId,
        modelName: 'codex/gpt-6-luna',
        inputTokens: 1200,
        outputTokens: 300,
        amountMicroUsd: nonNegativeMicroUsd(270n),
      });
      const submitted = await submitStepOutcome(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.t0WorkerPrincipalId,
        idempotencyKey: `submit:${randomUUID()}`,
        stepId: step1Id,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        kind: 'submit_result',
        artifactId: regArt.result.artifactId,
        output: { summary: 'Collected 3 vendor price tiers' },
      });
      expect(submitted.result.kind).toBe('submit_result');
      const submittedResultId =
        submitted.result.kind === 'submit_result' ? submitted.result.stepResultId : '';
      expect(submittedResultId.length).toBeGreaterThan(0);

      // Prepare an action requiring approval so we test businessSummary + reviewRef
      const prepAct = await prepareAction(bus, {
        companyId: coA.companyId,
        actorPrincipalId: coA.t0WorkerPrincipalId,
        idempotencyKey: `prep-act:${randomUUID()}`,
        taskId: created.result.taskId,
        stepId: step1Id,
        runId: claimed.result.runId,
        capabilityRef: 'billing.publish_price_page',
        businessKey: `publish:${randomUUID()}`,
        params: {
          targetRef: 'https://api.internal.example/pricing?secret=abc123',
          secretToken: 'super-secret',
          price: 24,
        },
        estimatedCostMicroUsd: nonNegativeMicroUsd(500_000n),
        requiresApproval: true,
      });

      const app = createOpcServer({
        pool,
        bus,
        artifactStore,
        backgroundWorkers: { enabled: false },
      });
      await app.ready();

      try {
        // 1. GET /api/session
        const noAuth = await app.inject({ method: 'GET', url: '/api/session' });
        expect(noAuth.statusCode).toBe(401);

        const founderSess = await app.inject({
          method: 'GET',
          url: '/api/session',
          headers: { authorization: `Bearer ${founderTokenA}` },
        });
        expect(founderSess.statusCode).toBe(200);
        expect(founderSess.json()).toEqual({
          companyId: coA.companyId,
          principalId: coA.founderPrincipalId,
          principalName: 'Alice Founder',
          kind: 'human',
          canUseFounderDesk: true,
        });

        const viewerSess = await app.inject({
          method: 'GET',
          url: '/api/session',
          headers: { authorization: `Bearer ${viewerTokenA}` },
        });
        expect(viewerSess.statusCode).toBe(200);
        expect(viewerSess.json()).toMatchObject({ kind: 'human', canUseFounderDesk: false });

        const workerSess = await app.inject({
          method: 'GET',
          url: '/api/session',
          headers: { authorization: `Bearer ${workerTokenA}` },
        });
        expect(workerSess.statusCode).toBe(200);
        expect(workerSess.json()).toMatchObject({ kind: 'service', canUseFounderDesk: false });

        // 2. GET /api/tasks/:id (same tenant vs cross-tenant 404)
        const taskRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${taskIdStr}`,
          headers: { authorization: `Bearer ${founderTokenA}` },
        });
        expect(taskRes.statusCode).toBe(200);
        expect(taskRes.json()).toMatchObject({
          taskId: taskIdStr,
          status: 'ACTIVE',
          acceptanceCriteria: ['Include 3 competitors', 'Provide concrete price recommendation'],
        });

        const crossTenantTask = await app.inject({
          method: 'GET',
          url: `/api/tasks/${taskIdStr}`,
          headers: { authorization: `Bearer ${founderTokenB}` },
        });
        expect(crossTenantTask.statusCode).toBe(404);

        // 3. GET /api/tasks/:id/deliverables?audience=user vs ops
        const userDelivRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${taskIdStr}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${founderTokenA}` },
        });
        expect(userDelivRes.statusCode).toBe(200);
        const userDeliv = userDelivRes.json() as Record<string, unknown>;
        expect(userDeliv['audience']).toBe('user');
        expect(userDeliv['totalCostMicroUsd']).toBeUndefined();
        const userSteps = userDeliv['steps'] as Array<Record<string, unknown>>;
        expect(userSteps[0]).toMatchObject({
          stepId: step1Id,
          reviewStatus: 'PENDING_REVIEW',
          resultId: submittedResultId,
          canRetry: true,
          retriesExhausted: false,
          summary: 'Collected 3 vendor price tiers',
        });
        expect(String(userSteps[0]!['deliverableText'])).toContain('Recommendation: $24/mo');
        // Strict information hiding in audience=user
        for (const forbidden of [
          'modelName',
          'usageByModel',
          'artifactId',
          'contentHash',
          'storageRef',
          'stepKey',
          'executionTier',
          'epoch',
          'retryCount',
          'maxRetries',
          'verdict',
        ]) {
          expect(userSteps[0]![forbidden]).toBeUndefined();
        }

        const opsDelivRes = await app.inject({
          method: 'GET',
          url: `/api/tasks/${taskIdStr}/deliverables?audience=ops`,
          headers: { authorization: `Bearer ${founderTokenA}` },
        });
        expect(opsDelivRes.statusCode).toBe(200);
        const opsDeliv = opsDelivRes.json() as {
          totalCostMicroUsd: string;
          steps: Array<{
            stepKey: string;
            executionTier: string;
            contentHash: string;
            usageByModel: Array<{ modelName: string; costMicroUsd: string }>;
          }>;
        };
        expect(opsDeliv.totalCostMicroUsd).toBe('270');
        expect(opsDeliv.steps[0]!.stepKey).toBe('step-1');
        expect(opsDeliv.steps[0]!.executionTier).toBe('T1');
        expect(opsDeliv.steps[0]!.contentHash).toBe(storedBlob.contentHash);
        expect(opsDeliv.steps[0]!.usageByModel[0]).toMatchObject({
          modelName: 'codex/gpt-6-luna',
          costMicroUsd: '270',
        });

        const crossTenantDeliv = await app.inject({
          method: 'GET',
          url: `/api/tasks/${taskIdStr}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${founderTokenB}` },
        });
        expect(crossTenantDeliv.statusCode).toBe(404);

        // 4. POST /api/steps/:id/verify with expectedResultId CAS binding (F-009)
        const staleVerify = await app.inject({
          method: 'POST',
          url: `/api/steps/${step1Id}/verify`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'founder-desk:stale-test',
            expectedResultId: randomUUID(),
            idempotencyKey: `verify-stale:${randomUUID()}`,
          },
        });
        expect(staleVerify.statusCode).toBe(409);

        const exactVerifyKey = `verify-ok:${randomUUID()}`;
        const okVerify = await app.inject({
          method: 'POST',
          url: `/api/steps/${step1Id}/verify`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: `founder-desk:pass:${submittedResultId}`,
            expectedResultId: submittedResultId,
            idempotencyKey: exactVerifyKey,
          },
        });
        expect(okVerify.statusCode).toBe(200);
        const replayVerify = await app.inject({
          method: 'POST',
          url: `/api/steps/${step1Id}/verify`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: `founder-desk:pass:${submittedResultId}`,
            expectedResultId: submittedResultId,
            idempotencyKey: exactVerifyKey,
          },
        });
        expect(replayVerify.statusCode).toBe(200);
        expect((replayVerify.json() as { replayed: boolean }).replayed).toBe(true);

        // 5. GET /api/approvals/pending + POST /api/approvals/:id/approve with reviewRef (F-013)
        const pendingRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/pending',
          headers: { authorization: `Bearer ${founderTokenA}` },
        });
        expect(pendingRes.statusCode).toBe(200);
        const approvals = (
          pendingRes.json() as {
            approvals: Array<{
              approvalId: string;
              businessSummary: string;
              reviewRef: string;
            }>;
          }
        ).approvals;
        expect(approvals).toHaveLength(1);
        expect(approvals[0]!.approvalId).toBe(prepAct.result.approvalId);
        expect(approvals[0]!.businessSummary).not.toContain('secret=abc123');
        expect(approvals[0]!.businessSummary).not.toContain('super-secret');
        expect(approvals[0]!.reviewRef).toMatch(/^[0-9a-f]{64}$/);

        const tamperedApprove = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prepAct.result.approvalId}/approve`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            reviewRef: createHash('sha256').update('tampered').digest('hex'),
            idempotencyKey: `app-tamp:${randomUUID()}`,
          },
        });
        expect(tamperedApprove.statusCode).toBe(409);

        const overrideApprove = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prepAct.result.approvalId}/approve`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            reviewRef: approvals[0]!.reviewRef,
            remaining: 99,
            idempotencyKey: `app-ovr:${randomUUID()}`,
          },
        });
        expect(overrideApprove.statusCode).toBe(400);

        const validApprove = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prepAct.result.approvalId}/approve`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            reviewRef: approvals[0]!.reviewRef,
            idempotencyKey: `app-ok:${randomUUID()}`,
          },
        });
        expect(validApprove.statusCode).toBe(200);

        // 6. POST /api/founder-desk/normalize-proposal (acyclic check, intensity mapping, org resolution)
        const cyclicRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/normalize-proposal',
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            title: 'Cyclic Test',
            goal: 'Should fail validation',
            acceptanceCriteria: ['No cycles'],
            intensity: 'standard',
            steps: [
              { title: 'Step A', dependsOnStepIndexes: [1] },
              { title: 'Step B', dependsOnStepIndexes: [0] },
            ],
          },
        });
        expect(cyclicRes.statusCode).toBe(400);

        const normalizedRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/normalize-proposal',
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            title: 'Build Launch Plan',
            goal: 'Create a 2-phase launch checklist',
            acceptanceCriteria: ['Covers risks', 'Covers timeline'],
            orgName: 'Root Organization',
            intensity: 'deep',
            steps: [
              { title: 'Audit readiness', intensity: 'light' },
              { title: 'Draft launch plan', dependsOnStepIndexes: [0] },
            ],
          },
        });
        expect(normalizedRes.statusCode).toBe(200);
        const normBody = normalizedRes.json() as {
          proposal: {
            orgId: string | null;
            steps: Array<{ stepKey: string; executionTier: string; dependsOnStepKeys: string[] }>;
          };
        };
        expect(normBody.proposal.orgId).toBe(coA.rootOrgId);
        expect(normBody.proposal.steps).toEqual([
          expect.objectContaining({ stepKey: 'step-1', executionTier: 'T1', dependsOnStepKeys: [] }),
          expect.objectContaining({
            stepKey: 'step-2',
            executionTier: 'T3',
            dependsOnStepKeys: ['step-1'],
          }),
        ]);
      } finally {
        await app.close();
      }
    });
  }, 60_000);

  it('gates, meters, repairs, deduplicates, and degrades POST /api/founder-desk/chat and passes acceptanceCriteria to workers', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(artifactTempDir, `chat-${randomUUID()}`));

      const co = await bootstrapCompany(pool, {
        companyName: 'Chat Desk Co',
        founderName: 'Founder Bob',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-chat:${randomUUID()}`,
      });
      const founderToken = co.founderToken!;
      const workerToken = co.t0WorkerToken!;

      const viewerRes = await createPrincipal(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `viewer-chat:${randomUUID()}`,
        kind: 'human',
        name: 'Observer',
        orgId: co.rootOrgId,
        permissions: ['view.query'],
        issueApiToken: true,
      });

      const envRes = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-chat:${randomUUID()}`,
        accountId: co.budgetAccountId,
        orgId: co.rootOrgId,
        ownerPrincipalId: co.founderPrincipalId,
        label: 'Founder Desk Budget',
        capMicroUsd: nonNegativeMicroUsd(50_000_000n),
      });

      const scriptedResponses: Array<{
        chunks: string[];
        usage?: { prompt_tokens: number; completion_tokens: number };
      }> = [];
      let upstreamCallCount = 0;
      const capturedPrompts: string[] = [];

      const modelGateway = new HttpModelGateway({
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'magpie',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
        models: MAGPIE_CODEX_MODELS,
        fetchFn: async (_input, init) => {
          upstreamCallCount += 1;
          capturedPrompts.push(String(init?.body ?? ''));
          const next = scriptedResponses.shift();
          if (next === undefined) {
            throw new Error('Unexpected upstream model call');
          }
          return makeSseResponse(next.chunks, next.usage);
        },
      });

      const app = createOpcServer({
        pool,
        bus,
        modelGateway,
        artifactStore,
        backgroundWorkers: { enabled: false },
      });
      await app.ready();

      try {
        // 1. Service & view-only human rejected with 403 FORBIDDEN (F-001)
        const svcDenied = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${workerToken}` },
          payload: {
            requestId: randomUUID(),
            messages: [{ role: 'user', content: 'Hi' }],
          },
        });
        expect(svcDenied.statusCode).toBe(403);

        const viewerDenied = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${viewerRes.result.apiToken!}` },
          payload: {
            requestId: randomUUID(),
            messages: [{ role: 'user', content: 'Hi' }],
          },
        });
        expect(viewerDenied.statusCode).toBe(403);

        // 2. Missing bound provider_account -> deterministic read-only fallback with 0 upstream calls
        const degradedNoProvider = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: randomUUID(),
            messages: [{ role: 'user', content: '现在进度如何？' }],
          },
        });
        expect(degradedNoProvider.statusCode).toBe(200);
        expect(degradedNoProvider.json()).toMatchObject({ mode: 'status_answer', degraded: true });
        expect(upstreamCallCount).toBe(0);

        // Register bound provider account now
        const providerAccountId = randomUUID();
        await pool.query(
          `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
           VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
          [co.companyId, providerAccountId, `magpie-chat:${co.companyId}`],
        );

        // 3. Normal clarify call + duplicate requestId replay conflict without resending HTTP (F-006)
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              mode: 'clarify',
              reply: '为了帮你拆准需求，先确认两个问题。',
              followUpQuestions: ['目标用户是谁？', '交付截止时间？'],
            }),
          ],
          usage: { prompt_tokens: 500, completion_tokens: 100 },
        });
        const clarifyReqId = randomUUID();
        const clarifyRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: clarifyReqId,
            messages: [{ role: 'user', content: '帮我做个市场调研' }],
          },
        });
        expect(clarifyRes.statusCode).toBe(200);
        expect(clarifyRes.json()).toMatchObject({
          mode: 'clarify',
          degraded: false,
          followUpQuestions: ['目标用户是谁？', '交付截止时间？'],
        });
        expect(upstreamCallCount).toBe(1);

        const replayRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: clarifyReqId,
            messages: [{ role: 'user', content: '帮我做个市场调研' }],
          },
        });
        expect(replayRes.statusCode).toBe(409);
        expect(upstreamCallCount).toBe(1);

        // 4. Bounded repair (attempt 0 invalid JSON -> attempt 1 valid proposal with hallucinated taskId filtered out)
        scriptedResponses.push(
          {
            chunks: ['not valid json at all'],
            usage: { prompt_tokens: 600, completion_tokens: 50 },
          },
          {
            chunks: [
              JSON.stringify({
                mode: 'proposal',
                reply: '已整理好任务方案，请确认后交办。',
                taskProposal: {
                  title: '开发者市场调研',
                  goal: '调研 3 家同类产品并输出对比结论',
                  acceptanceCriteria: ['覆盖 3 家竞品', '给出明确结论'],
                  intensity: 'standard',
                  steps: [{ title: '收集并分析竞品资料' }],
                },
                referencedTaskIds: [randomUUID()],
              }),
            ],
            usage: { prompt_tokens: 700, completion_tokens: 120 },
          },
        );
        const repairReqId = randomUUID();
        const proposalRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: repairReqId,
            messages: [
              { role: 'user', content: '帮我做个市场调研' },
              { role: 'user', content: '面向个人开发者，对比3家竞品' },
            ],
          },
        });
        expect(proposalRes.statusCode).toBe(200);
        const propJson = proposalRes.json() as {
          mode: string;
          proposal: { title: string; steps: Array<{ executionTier: string }> };
          referencedTasks: unknown[];
        };
        expect(propJson.mode).toBe('proposal');
        expect(propJson.proposal.title).toBe('开发者市场调研');
        expect(propJson.proposal.steps[0]!.executionTier).toBe('T2');
        expect(propJson.referencedTasks).toEqual([]);
        expect(upstreamCallCount).toBe(3);

        // Verify 2 distinct bill lines were settled for attempt 0 and attempt 1!
        const repairBills = await pool.query<{ readonly bill_line: string; readonly amount: string }>(
          `SELECT bill_line, amount FROM opc.usage_entry WHERE company_id = $1 AND bill_line LIKE $2 ORDER BY bill_line ASC`,
          [co.companyId, `%${repairReqId}%`],
        );
        expect(repairBills.rows).toHaveLength(2);
        expect(repairBills.rows[0]!.bill_line).toContain(':0');
        expect(repairBills.rows[1]!.bill_line).toContain(':1');

        // 5. Missing upstream usage -> reservation moved to AT_RISK & ticket marked UNKNOWN (F-005)
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              mode: 'status_answer',
              reply: '目前暂无待验收任务。',
            }),
          ],
        });
        const noUsageReqId = randomUUID();
        const noUsageRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: noUsageReqId,
            messages: [{ role: 'user', content: '目前有哪些任务？' }],
          },
        });
        expect(noUsageRes.statusCode).toBe(200);
        const unknownTickets = await pool.query<{ readonly state: string }>(
          `SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND state = 'UNKNOWN'`,
          [co.companyId],
        );
        expect(unknownTickets.rows.length).toBeGreaterThanOrEqual(1);
        const atRiskResv = await pool.query<{ readonly status: string }>(
          `SELECT status FROM opc.reservation WHERE company_id = $1 AND status = 'AT_RISK'`,
          [co.companyId],
        );
        expect(atRiskResv.rows.length).toBeGreaterThanOrEqual(1);

        // 6. Verify OpcServerBackgroundRuntime propagates acceptanceCriteria into worker prompt (F-010)
        const workerTask = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `worker-ac:${randomUUID()}`,
          title: 'AC Propagation Check',
          goal: 'Verify acceptance criteria reach worker',
          acceptanceCriteria: ['MUST_INCLUDE_TOKEN_ALPHA', 'MUST_INCLUDE_TOKEN_BETA'],
          envelopeId: envRes.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Run check', executionTier: 'T1' }],
        });
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `worker-ac-ready:${randomUUID()}`,
          taskId: workerTask.result.taskId,
          expectedVersion: workerTask.result.version,
          targetStatus: 'READY',
        });
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              type: 'complete',
              summary: 'Verified AC propagation',
              outputText: 'Done with ALPHA and BETA',
            }),
          ],
          usage: { prompt_tokens: 400, completion_tokens: 60 },
        });
        const bgRuntime = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway,
          options: { enabled: true, autoStart: false },
        });
        const tickSummary = await bgRuntime.tick();
        expect(tickSummary.executedSteps).toBe(1);
        const lastPrompt = capturedPrompts[capturedPrompts.length - 1] ?? '';
        expect(lastPrompt).toContain('MUST_INCLUDE_TOKEN_ALPHA');
        expect(lastPrompt).toContain('MUST_INCLUDE_TOKEN_BETA');

        // 7. Stopped company -> deterministic read-only fallback with 0 extra upstream calls (F-001)
        const countBeforeStop = upstreamCallCount;
        await stopCompany(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `stop-desk:${randomUUID()}`,
          reason: 'Verify chat fallback when stopped',
        });
        const stoppedRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: randomUUID(),
            messages: [{ role: 'user', content: '现在公司状态如何？' }],
          },
        });
        expect(stoppedRes.statusCode).toBe(200);
        expect(stoppedRes.json()).toMatchObject({ mode: 'status_answer', degraded: true });
        expect(upstreamCallCount).toBe(countBeforeStop);
      } finally {
        await app.close();
      }
    });
  }, 60_000);

  it('connects external Stdio MCP browser tools, opens login URL, propagates RETRY feedback + PASS upstream handoff notes, and injects focusStepId draft into chat', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const artifactStore = new LocalArtifactStore(join(artifactTempDir, `mcp-int-${randomUUID()}`));
      const mcpGateway = new ManagedMcpGateway();
      const externalMcpManager = new ExternalMcpManager({
        mcpGateway,
        browserProfilesBaseDir: join(artifactTempDir, 'browser-profiles'),
      });

      const co = await bootstrapCompany(pool, {
        companyName: 'MCP Interactive Co',
        founderName: 'Founder Lin',
        capMicroUsd: microUsd(200_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 6, maxQueued: 16, maxWaitMs: 10_000 },
        idempotencyKey: `boot-mcp:${randomUUID()}`,
      });
      const founderToken = co.founderToken!;
      const workerToken = co.t0WorkerToken!;

      const envRes = await openEnvelope(bus, {
        companyId: co.companyId,
        actorPrincipalId: co.founderPrincipalId,
        idempotencyKey: `env-mcp:${randomUUID()}`,
        accountId: co.budgetAccountId,
        orgId: co.rootOrgId,
        ownerPrincipalId: co.founderPrincipalId,
        label: 'MCP Ops Envelope',
        capMicroUsd: nonNegativeMicroUsd(50_000_000n),
      });
      await pool.query(
        `INSERT INTO opc.provider_account (company_id, id, provider_name, account_fingerprint, credential_ref, status)
         VALUES ($1, $2, 'magpie', $3, 'env://OPC_MODEL_API_KEY', 'ACTIVE')`,
        [co.companyId, randomUUID(), `magpie-mcp:${co.companyId}`],
      );

      const scriptedResponses: Array<{
        chunks: string[];
        usage: { prompt_tokens: number; completion_tokens: number };
      }> = [];
      const capturedPrompts: string[] = [];

      const modelGateway = new HttpModelGateway({
        baseUrl: 'http://127.0.0.1:3425/v1',
        apiKey: 'magpie',
        providerId: 'magpie',
        defaultModel: 'codex/gpt-6.2-sol',
        pricingByModel: buildPricingMapFromCatalog(MAGPIE_CODEX_MODELS),
        models: MAGPIE_CODEX_MODELS,
        fetchFn: async (_input, init) => {
          capturedPrompts.push(String(init?.body ?? ''));
          const next = scriptedResponses.shift();
          if (next === undefined) {
            throw new Error('Unexpected upstream model call');
          }
          return makeSseResponse(next.chunks, next.usage);
        },
      });

      const app = createOpcServer({
        pool,
        bus,
        modelGateway,
        mcpGateway,
        externalMcpManager,
        trustedRawStdioCompanyId: co.companyId,
        artifactStore,
        backgroundWorkers: { enabled: false },
      });
      await app.ready();

      try {
        // 1. Service principal forbidden from connecting external MCP servers
        const svcMcpDenied = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${workerToken}` },
          payload: {
            transport: 'stdio',
            serverId: 'stub-browser',
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
        });
        expect(svcMcpDenied.statusCode).toBe(403);

        // 2. Connect a real lightweight Stdio MCP server exposing `browser_navigate`
        const mockMcpScript = [
          'const rl = require("node:readline").createInterface({ input: process.stdin });',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-browser", version: "1.0.0" } } }) + "\\n");',
          '  } else if (msg.method === "tools/list") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "browser_navigate", description: "Navigate browser to URL", inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } }] } }) + "\\n");',
          '  } else if (msg.method === "tools/call") {',
          '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "Navigated to " + (msg.params?.arguments?.url || "") }], isError: false } }) + "\\n");',
          '  }',
          '});',
        ].join(' ');

        const connectRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            transport: 'stdio',
            serverId: 'browser-mock',
            displayName: 'Mock Managed Browser',
            command: process.execPath,
            args: ['-e', mockMcpScript],
          },
        });
        expect(connectRes.statusCode).toBe(201);
        expect(connectRes.json()).toMatchObject({
          server: {
            serverId: 'browser-mock',
            status: 'connected',
            toolCount: 1,
          },
        });

        const toolsRes = await app.inject({
          method: 'GET',
          url: '/api/mcp/tools',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(toolsRes.statusCode).toBe(200);
        const toolNames = (toolsRes.json() as { tools: Array<{ name: string }> }).tools.map(
          (t) => t.name,
        );
        expect(toolNames).toContain('mcp.browser-mock.browser_navigate');

        const loginRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/browser-mock/open-login',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { url: 'https://creator.xiaohongshu.com/' },
        });
        expect(loginRes.statusCode).toBe(200);
        expect(loginRes.json()).toMatchObject({
          serverId: 'browser-mock',
          toolName: 'mcp.browser-mock.browser_navigate',
        });

        // 3. Create 2-step task -> run step 1 -> focus chat on pending step 1 -> RETRY with feedback notes -> re-run step 1 -> PASS with handoff notes -> run step 2!
        const twoStep = await createTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `two-step:${randomUUID()}`,
          title: '小红书账号启动计划',
          goal: '完成账号定位并输出首周 3 篇文案',
          envelopeId: envRes.result.envelopeId,
          steps: [
            { stepKey: 'step-1', title: '确定账号定位与主页简介', executionTier: 'T1' },
            {
              stepKey: 'step-2',
              title: '撰写首周 3 篇笔记正文',
              executionTier: 'T1',
              dependsOnStepKeys: ['step-1'],
            },
          ],
        });
        const step1Id = twoStep.result.steps[0]!.stepId;
        await transitionTask(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `two-step-ready:${randomUUID()}`,
          taskId: twoStep.result.taskId,
          expectedVersion: twoStep.result.version,
          targetStatus: 'READY',
        });

        const bgRuntime = new OpcServerBackgroundRuntime({
          pool,
          bus,
          artifactStore,
          modelGateway,
          mcpGateway,
          options: { enabled: true, autoStart: false },
        });

        // First run of step-1 (produces draft with placeholders; also verify MCP tool catalog is injected!)
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              type: 'complete',
              summary: '初版主页定位草案',
              outputText: 'DRAFT_V1_PLACEHOLDER_CONTENT',
            }),
          ],
          usage: { prompt_tokens: 400, completion_tokens: 60 },
        });
        expect((await bgRuntime.tick()).executedSteps).toBe(1);
        expect(capturedPrompts[capturedPrompts.length - 1]).toContain(
          'mcp.browser-mock.browser_navigate',
        );

        // Focus chat on pending step-1 draft (verify focused draft excerpt reaches chat prompt!)
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              mode: 'status_answer',
              reply: '已查看初版草案，建议补充独立开发者具体方向后按意见调整重做。',
            }),
          ],
          usage: { prompt_tokens: 500, completion_tokens: 80 },
        });
        const focusChatRes = await app.inject({
          method: 'POST',
          url: '/api/founder-desk/chat',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            requestId: randomUUID(),
            focusTaskId: twoStep.result.taskId,
            focusStepId: step1Id,
            messages: [{ role: 'user', content: '这份初稿哪里需要改？' }],
          },
        });
        expect(focusChatRes.statusCode).toBe(200);
        expect(capturedPrompts[capturedPrompts.length - 1]).toContain('DRAFT_V1_PLACEHOLDER_CONTENT');

        // Founder submits RETRY with concrete revision instructions
        const delivBeforeRetry = await app.inject({
          method: 'GET',
          url: `/api/tasks/${twoStep.result.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        const firstResultId = (
          delivBeforeRetry.json() as { steps: Array<{ resultId: string }> }
        ).steps[0]!.resultId;

        await verifyStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `retry-s1:${randomUUID()}`,
          stepId: step1Id,
          verdict: 'RETRY',
          expectedResultId: firstResultId,
          evidenceRef: `founder-desk:retry:${firstResultId}`,
          notes: 'FEEDBACK_REPLACE_WITH_INDIE_DEV_AI_TOOLS',
        });

        // Re-run step-1 -> worker MUST receive previous draft + Founder feedback notes!
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              type: 'complete',
              summary: '第二版定位：独立开发 AI 工具实战',
              outputText: 'REVISED_V2_INDIE_DEV_PROFILE',
            }),
          ],
          usage: { prompt_tokens: 500, completion_tokens: 80 },
        });
        expect((await bgRuntime.tick()).executedSteps).toBe(1);
        const retryPrompt = capturedPrompts[capturedPrompts.length - 1] ?? '';
        expect(retryPrompt).toContain('PREVIOUS_ATTEMPT_AND_FOUNDER_FEEDBACK');
        expect(retryPrompt).toContain('FEEDBACK_REPLACE_WITH_INDIE_DEV_AI_TOOLS');
        expect(retryPrompt).toContain('DRAFT_V1_PLACEHOLDER_CONTENT');

        // Founder approves step-1 with manual platform login handoff notes!
        const delivAfterRetry = await app.inject({
          method: 'GET',
          url: `/api/tasks/${twoStep.result.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        const secondResultId = (
          delivAfterRetry.json() as { steps: Array<{ resultId: string }> }
        ).steps[0]!.resultId;

        await verifyStep(bus, {
          companyId: co.companyId,
          actorPrincipalId: co.founderPrincipalId,
          idempotencyKey: `pass-s1:${randomUUID()}`,
          stepId: step1Id,
          verdict: 'PASS',
          expectedResultId: secondResultId,
          evidenceRef: `founder-desk:pass:${secondResultId}`,
          notes: 'FOUNDER_MANUAL_LOGIN_DONE_HANDLE_AT_INDIE_AI',
        });

        // Verify verificationNotes is surfaced on deliverables endpoint
        const delivAfterPass = await app.inject({
          method: 'GET',
          url: `/api/tasks/${twoStep.result.taskId}/deliverables?audience=user`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(
          (delivAfterPass.json() as { steps: Array<{ verificationNotes: string | null }> }).steps[0]!
            .verificationNotes,
        ).toBe('FOUNDER_MANUAL_LOGIN_DONE_HANDLE_AT_INDIE_AI');

        // Run downstream step-2 -> worker MUST receive upstream deliverable + Founder handoff notes!
        scriptedResponses.push({
          chunks: [
            JSON.stringify({
              type: 'complete',
              summary: '首周 3 篇小红书成稿',
              outputText: '## 首周发布计划\n- 笔记 1：独立开发者的 AI 工作流',
            }),
          ],
          usage: { prompt_tokens: 550, completion_tokens: 90 },
        });
        expect((await bgRuntime.tick()).executedSteps).toBe(1);
        const step2Prompt = capturedPrompts[capturedPrompts.length - 1] ?? '';
        expect(step2Prompt).toContain('UPSTREAM_COMPLETED_STEPS_AND_FOUNDER_NOTES');
        expect(step2Prompt).toContain('REVISED_V2_INDIE_DEV_PROFILE');
        expect(step2Prompt).toContain('FOUNDER_MANUAL_LOGIN_DONE_HANDLE_AT_INDIE_AI');

        // 4. Disconnect MCP server cleanly
        const discRes = await app.inject({
          method: 'POST',
          url: '/api/mcp/servers/browser-mock/disconnect',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(discRes.statusCode).toBe(200);
        expect(discRes.json()).toMatchObject({
          serverId: 'browser-mock',
          disconnected: true,
          removedToolsCount: 1,
        });
      } finally {
        await app.close();
      }
    });
  }, 60_000);
});
