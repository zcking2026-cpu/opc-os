import { execFileSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  WebhookNotificationAdapter,
  signWebhookBody,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  configureEventSubscription,
  createPrincipal,
  openEnvelope,
  prepareAction,
  requestGatewaySlot,
  reserveBudget,
  submitStepOutcome,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { microUsd, runId, stepId, taskId } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

async function startLoopbackWebhookServer(secret: string): Promise<{
  readonly url: string;
  readonly received: Array<{
    readonly headers: IncomingMessage['headers'];
    readonly rawBody: string;
    readonly json: Record<string, unknown>;
  }>;
  readonly waitForFirst: () => Promise<void>;
  readonly close: () => Promise<void>;
}> {
  const received: Array<{
    readonly headers: IncomingMessage['headers'];
    readonly rawBody: string;
    readonly json: Record<string, unknown>;
  }> = [];

  let resolveFirst!: () => void;
  const firstPromise = new Promise<void>((res) => {
    resolveFirst = res;
  });

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const sig = req.headers['x-opc-signature'];
      const expectedSig = signWebhookBody(rawBody, secret);
      expect(sig).toBe(expectedSig);
      received.push({
        headers: req.headers,
        rawBody,
        json: JSON.parse(rawBody) as Record<string, unknown>,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      resolveFirst();
    });
  });

  await new Promise<void>((res) => {
    server.listen(0, '127.0.0.1', () => res());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}/webhook`,
    received,
    waitForFirst: async () => {
      await Promise.race([
        firstPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for webhook delivery')), 4_000),
        ),
      ]);
    },
    close: async () =>
      await new Promise<void>((res, rej) => {
        server.close((err) => (err ? rej(err) : res()));
      }),
  };
}

describe('M1 Task 8: Runnable Monolith Server, opc CLI & Founder Console v0.1', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-console-dist-'));
    execFileSync(
      process.execPath,
      [CONSOLE_VITE_BIN, 'build', '--outDir', tempConsoleDistDir, '--emptyOutDir'],
      { cwd: CONSOLE_DIR, stdio: 'pipe' },
    );
  });

  afterAll(async () => {
    if (tempConsoleDistDir.length > 0) {
      await rm(tempConsoleDistDir, { recursive: true, force: true });
    }
  });
  it('enforces bearer auth, ignores forged actor/tenant headers, and blocks cross-tenant access with opaque 404', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Server Tenant A',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 4, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-srv-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Server Tenant B',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 4, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-srv-b',
      });

      const app = createOpcServer({ pool, bus });
      try {
        const health = await app.inject({ method: 'GET', url: '/api/health' });
        expect(health.statusCode).toBe(200);
        expect(health.json()).toMatchObject({ ok: true });

        // Unauthenticated requests -> 401 UNAUTHORIZED
        const noAuthOverview = await app.inject({ method: 'GET', url: '/api/overview' });
        expect(noAuthOverview.statusCode).toBe(401);
        expect(noAuthOverview.json()).toMatchObject({
          error: { code: 'UNAUTHORIZED' },
        });

        const badAuthTasks = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: 'Bearer opc_tok_invalid_token' },
          payload: {
            title: 'Should fail',
            idempotencyKey: 'unauth-task',
            steps: [{ stepKey: 's1' }],
          },
        });
        expect(badAuthTasks.statusCode).toBe(401);
        expect(badAuthTasks.json()).toMatchObject({
          error: { code: 'UNAUTHORIZED' },
        });

        const noAuthStream = await app.inject({
          method: 'GET',
          url: '/api/events/stream?once=1',
        });
        expect(noAuthStream.statusCode).toBe(401);

        // Create task + pending approval in Company B
        const workerB = await createPrincipal(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'worker-b-1',
          kind: 'service',
          name: 'Worker-B',
          permissions: ['step.claim', 'action.prepare', 'action.commit', 'action.approve'],
        });
        const createB = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            title: 'Company B Secret Task',
            goal: 'Secret B goal',
            idempotencyKey: 'create-b-1',
            steps: [{ stepKey: 'b1', title: 'Step B1', executionTier: 'T1' }],
          },
        });
        expect(createB.statusCode).toBe(201);
        const taskB = createB.json() as {
          taskId: string;
          steps: Array<{ stepId: string }>;
        };
        const stepBId = taskB.steps[0]!.stepId;

        await app.inject({
          method: 'POST',
          url: `/api/tasks/${taskB.taskId}/transition`,
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'ready-b-1',
          },
        });
        const claimB = await claimStep(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: workerB.result.principalId,
          stepId: stepId(stepBId),
          idempotencyKey: 'claim-b-1',
        });
        const prepB = await prepareAction(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: workerB.result.principalId,
          idempotencyKey: 'prep-b-1',
          taskId: taskId(taskB.taskId),
          stepId: stepId(stepBId),
          runId: claimB.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: 'b-secret-op',
          params: { targetRef: 'https://b.internal/hook', action: 'transfer' },
          estimatedCostMicroUsd: microUsd(1_000n),
        });

        // Forged x-company-id / x-principal-id headers with Company A's bearer token MUST be ignored!
        const overviewAWithForgedHeaders = await app.inject({
          method: 'GET',
          url: '/api/overview',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
        });
        expect(overviewAWithForgedHeaders.statusCode).toBe(200);
        const overviewJson = overviewAWithForgedHeaders.json() as {
          company: { companyId: string; name: string };
          tasks: unknown[];
        };
        expect(overviewJson.company.companyId).toBe(companyA.companyId);
        expect(overviewJson.company.name).toBe('Server Tenant A');
        expect(overviewJson.tasks).toHaveLength(0);

        // Cross-tenant transition & approval with forged headers -> opaque 404 NOT_FOUND_OR_FORBIDDEN
        const crossTransition = await app.inject({
          method: 'POST',
          url: `/api/tasks/${taskB.taskId}/transition`,
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
          payload: {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            targetStatus: 'READY',
            expectedVersion: 2,
            idempotencyKey: 'cross-trans',
          },
        });
        expect(crossTransition.statusCode).toBe(404);
        expect(crossTransition.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        const crossApprove = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prepB.result.approvalId!}/approve`,
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
          payload: {
            expectedParamsHash: prepB.result.paramsHash,
            idempotencyKey: 'cross-approve',
          },
        });
        expect(crossApprove.statusCode).toBe(404);
        expect(crossApprove.json()).toMatchObject({
          error: { code: 'NOT_FOUND_OR_FORBIDDEN' },
        });

        // Cross-tenant SSE stream NEVER leaks Company B events to Company A
        const sseA = await app.inject({
          method: 'GET',
          url: '/api/events/stream?once=1',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
          },
        });
        expect(sseA.statusCode).toBe(200);
        expect(sseA.body).toContain(companyA.companyId);
        expect(sseA.body).not.toContain(companyB.companyId);
        expect(sseA.body).not.toContain('Company B Secret Task');

        // Revoked bearer token is rejected immediately with 401 UNAUTHORIZED
        await pool.query(
          `UPDATE opc.api_token
           SET revoked_at = clock_timestamp()
           WHERE company_id = $1`,
          [companyB.companyId],
        );
        const revokedRes = await app.inject({
          method: 'GET',
          url: '/api/overview',
          headers: { authorization: `Bearer ${companyB.founderToken!}` },
        });
        expect(revokedRes.statusCode).toBe(401);
        expect(revokedRes.json()).toMatchObject({
          error: { code: 'UNAUTHORIZED' },
        });
      } finally {
        await app.close();
      }
    });
  });

  it('executes opc CLI init, quota show/set (CAS), task create, stop, and rearm cleanly', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const explicitCompanyId = randomUUID();
      const initRes = await runCli(
        [
          'init',
          '--company-id',
          explicitCompanyId,
          '--name',
          'CLI Corp',
          '--founder-name',
          'Alice Founder',
          '--cap-micro-usd',
          '5000000',
          '--max-agents',
          '4',
          '--max-requests',
          '3',
          '--max-queued',
          '10',
          '--max-wait-ms',
          '5000',
          '--idempotency-key',
          'cli-init-1',
        ],
        { pool },
      );
      expect(initRes.exitCode).toBe(0);
      const initData = JSON.parse(initRes.stdout) as {
        companyId: string;
        founderToken: string | null;
        t0WorkerToken: string | null;
        capMicroUsd: string;
        quotaPolicy: { maxAgents: number; maxRequests: number; maxQueued: number; maxWaitMs: number };
      };
      expect(initData.companyId).toBe(explicitCompanyId);
      expect(initData.founderToken).toMatch(/^opc_tok_/);
      expect(initData.t0WorkerToken).toMatch(/^opc_tok_/);
      expect(initData.capMicroUsd).toBe('5000000');

      const founderToken = initData.founderToken!;

      const showRes = await runCli(['quota', 'show', '--token', founderToken], { pool });
      expect(showRes.exitCode).toBe(0);
      expect(JSON.parse(showRes.stdout)).toMatchObject({
        companyId: explicitCompanyId,
        maxAgents: 4,
        maxRequests: 3,
        maxQueued: 10,
        maxWaitMs: 5000,
        version: 1,
        headcount: 0,
        runningDistinctAgents: 0,
        occupiedSlots: 0,
        queuedCount: 0,
        overLimit: false,
      });

      const setRes = await runCli(
        [
          'quota',
          'set',
          '--token',
          founderToken,
          '--expected-version',
          '1',
          '--max-agents',
          '6',
          '--max-requests',
          '5',
          '--max-queued',
          '20',
          '--max-wait-ms',
          '8000',
          '--approval-ref',
          'founder-cli-quota-1',
          '--idempotency-key',
          'cli-quota-1',
        ],
        { pool },
      );
      expect(setRes.exitCode).toBe(0);
      expect(JSON.parse(setRes.stdout)).toMatchObject({
        version: 2,
        maxAgents: 6,
        maxRequests: 5,
        maxQueued: 20,
        maxWaitMs: 8000,
        approvalRef: 'founder-cli-quota-1',
      });

      const quotaAuditRes = await pool.query<{
        readonly reason: string | null;
        readonly metadata_json: Record<string, unknown>;
      }>(
        `SELECT reason, metadata_json
         FROM opc.audit_log
         WHERE company_id = $1 AND operation = 'SetQuotaPolicy'
         ORDER BY created_at DESC
         LIMIT 1`,
        [explicitCompanyId],
      );
      expect(quotaAuditRes.rows[0]?.reason).toContain('founder-cli-quota-1');
      expect(quotaAuditRes.rows[0]?.metadata_json).toMatchObject({
        approvalRef: 'founder-cli-quota-1',
      });

      const quotaEventRes = await pool.query<{
        readonly payload_json: Record<string, unknown>;
      }>(
        `SELECT payload_json
         FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'quota.policy_updated'
         ORDER BY stream_sequence DESC
         LIMIT 1`,
        [explicitCompanyId],
      );
      expect(quotaEventRes.rows[0]?.payload_json).toMatchObject({
        approvalRef: 'founder-cli-quota-1',
      });

      // Stale CAS expected-version fails non-zero
      const staleSetRes = await runCli(
        [
          'quota',
          'set',
          '--token',
          founderToken,
          '--expected-version',
          '1',
          '--max-agents',
          '9',
          '--max-requests',
          '9',
          '--max-queued',
          '9',
          '--max-wait-ms',
          '1000',
          '--idempotency-key',
          'cli-quota-stale',
        ],
        { pool },
      );
      expect(staleSetRes.exitCode).not.toBe(0);
      expect(staleSetRes.stderr).toContain('CONFLICT_CAS');

      const taskRes = await runCli(
        [
          'task',
          'create',
          '--token',
          founderToken,
          '--title',
          'CLI Created Task',
          '--goal-ref',
          'goal-alpha',
          '--plan-ref',
          'plan-v1',
          '--contract-ref',
          'contract-1',
          '--step-key',
          'build',
          '--idempotency-key',
          'cli-task-1',
        ],
        { pool },
      );
      expect(taskRes.exitCode).toBe(0);
      expect(JSON.parse(taskRes.stdout)).toMatchObject({
        title: 'CLI Created Task',
        status: 'DRAFT',
        steps: [{ stepKey: 'build' }],
      });

      const stopRes = await runCli(
        [
          'stop',
          '--token',
          founderToken,
          '--reason',
          'cli-emergency-drill',
          '--idempotency-key',
          'cli-stop-1',
        ],
        { pool },
      );
      expect(stopRes.exitCode).toBe(0);
      expect(JSON.parse(stopRes.stdout)).toMatchObject({
        stopped: true,
        stopEpoch: 1,
        recoveryEpoch: 0,
      });

      const rearmRes = await runCli(
        [
          'rearm',
          '--token',
          founderToken,
          '--expected-stop-epoch',
          '1',
          '--approval-ref',
          'founder-cli-rearm-1',
          '--reason',
          'verified-safe',
          '--idempotency-key',
          'cli-rearm-1',
        ],
        { pool },
      );
      expect(rearmRes.exitCode).toBe(0);
      expect(JSON.parse(rearmRes.stdout)).toMatchObject({
        stopped: false,
        stopEpoch: 2,
        recoveryEpoch: 1,
        approvalRef: 'founder-cli-rearm-1',
        reason: 'verified-safe',
      });

      const rearmAuditRes = await pool.query<{
        readonly reason: string | null;
        readonly metadata_json: Record<string, unknown>;
      }>(
        `SELECT reason, metadata_json
         FROM opc.audit_log
         WHERE company_id = $1 AND operation = 'RearmCompany'
         ORDER BY created_at DESC
         LIMIT 1`,
        [explicitCompanyId],
      );
      expect(rearmAuditRes.rows[0]?.reason).toContain('verified-safe');
      expect(rearmAuditRes.rows[0]?.metadata_json).toMatchObject({
        approvalRef: 'founder-cli-rearm-1',
        reason: 'verified-safe',
      });

      const rearmEventRes = await pool.query<{
        readonly payload_json: Record<string, unknown>;
      }>(
        `SELECT payload_json
         FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'company.rearmed'
         ORDER BY stream_sequence DESC
         LIMIT 1`,
        [explicitCompanyId],
      );
      expect(rearmEventRes.rows[0]?.payload_json).toMatchObject({
        approvalRef: 'founder-cli-rearm-1',
        reason: 'verified-safe',
      });
    });
  });

  it('enforces SoD on approvals and step verification, delivers StopCompany webhook, blocks stopped mutations, streams SSE, and serves console dist', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const webhookSecret = 'whsec_test_secret_123';
      const webhookServer = await startLoopbackWebhookServer(webhookSecret);
      const notifier = new WebhookNotificationAdapter({
        url: webhookServer.url,
        secret: webhookSecret,
        channel: 'generic',
      });

      const bootstrapped = await bootstrapCompany(pool, {
        companyName: 'Console & Webhook Corp',
        capMicroUsd: microUsd(8_000_000n),
        quotaPolicy: { maxAgents: 4, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-console-1',
      });
      const founderToken = bootstrapped.founderToken!;

      // Create an independent service requester who ALSO holds action.approve so SoD (not missing grant) is what rejects self-approval
      const requester = await createPrincipal(bus, {
        companyId: bootstrapped.companyId,
        actorPrincipalId: bootstrapped.founderPrincipalId,
        idempotencyKey: 'req-svc-1',
        kind: 'service',
        name: 'Requester-Service',
        permissions: [
          'step.claim',
          'step.result.submit',
          'step.verify',
          'action.prepare',
          'action.commit',
          'action.approve',
          'org.request.route',
          'view.query',
        ],
        issueApiToken: true,
      });
      const requesterToken = requester.result.apiToken!;

      // Create 1 active agent and 1 running lease + 1 occupied gateway slot + 1 root envelope for Overview counters & Budget ledger
      const workerAgent = await createPrincipal(bus, {
        companyId: bootstrapped.companyId,
        actorPrincipalId: bootstrapped.founderPrincipalId,
        idempotencyKey: 'agent-1',
        kind: 'agent',
        name: 'Agent-Alpha',
        permissions: ['step.claim', 'step.result.submit', 'org.request.route'],
      });
      const rootEnv = await openEnvelope(bus, {
        companyId: bootstrapped.companyId,
        actorPrincipalId: bootstrapped.founderPrincipalId,
        idempotencyKey: 'env-root-1',
        accountId: bootstrapped.budgetAccountId,
        label: 'Operations Root',
        capMicroUsd: microUsd(3_000_000n),
      });
      await reserveBudget(bus, {
        companyId: bootstrapped.companyId,
        actorPrincipalId: bootstrapped.founderPrincipalId,
        idempotencyKey: 'res-1',
        envelopeId: rootEnv.result.envelopeId,
        amountMicroUsd: microUsd(500_000n),
      });

      const app = createOpcServer({
        pool,
        bus,
        notifier,
        consoleDistDir: tempConsoleDistDir,
      });

      try {
        // Create task with 2 steps: s1 (for requester SoD test) and s2 (held by workerAgent for runningDistinctAgents)
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            title: 'Deploy & Verify Release',
            goal: 'Exercise full approval & verification SoD over HTTP',
            idempotencyKey: 'http-task-1',
            steps: [
              { stepKey: 's1', title: 'External Call', executionTier: 'T1' },
              {
                stepKey: 's2',
                title: 'Agent Work',
                executionTier: 'T0',
                capabilityRef: 'text.dedupe_lines',
                input: { text: 'sample\nsample' },
              },
            ],
          },
        });
        expect(createRes.statusCode).toBe(201);
        const createdTask = createRes.json() as {
          taskId: string;
          version: number;
          steps: Array<{ stepId: string; stepKey: string }>;
        };
        const s1Id = createdTask.steps.find((s) => s.stepKey === 's1')!.stepId;
        const s2Id = createdTask.steps.find((s) => s.stepKey === 's2')!.stepId;

        const readyRes = await app.inject({
          method: 'POST',
          url: `/api/tasks/${createdTask.taskId}/transition`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            targetStatus: 'READY',
            expectedVersion: 1,
            idempotencyKey: 'http-ready-1',
          },
        });
        expect(readyRes.statusCode).toBe(200);
        expect(readyRes.json()).toMatchObject({ status: 'READY', version: 2 });

        // Claim s1 as requester & prepare action + submit result; claim s2 as Agent-Alpha
        const claimS1 = await claimStep(bus, {
          companyId: bootstrapped.companyId,
          actorPrincipalId: requester.result.principalId,
          stepId: stepId(s1Id),
          idempotencyKey: 'claim-s1',
        });
        await claimStep(bus, {
          companyId: bootstrapped.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          stepId: stepId(s2Id),
          idempotencyKey: 'claim-s2',
        });
        await requestGatewaySlot(bus, {
          companyId: bootstrapped.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          idempotencyKey: 'slot-1',
          requestKind: 'llm.chat',
          requestKey: 'slot-req-1',
        });

        const prep = await prepareAction(bus, {
          companyId: bootstrapped.companyId,
          actorPrincipalId: requester.result.principalId,
          idempotencyKey: 'prep-http-1',
          taskId: taskId(createdTask.taskId),
          stepId: stepId(s1Id),
          runId: claimS1.result.runId,
          capabilityRef: 'webhook.post',
          businessKey: 'release-notify-1',
          params: { targetRef: 'https://deploy.example.test/notify', version: '0.1.0' },
          estimatedCostMicroUsd: microUsd(25_000n),
        });

        await submitStepOutcome(bus, {
          companyId: bootstrapped.companyId,
          actorPrincipalId: requester.result.principalId,
          stepId: stepId(s1Id),
          runId: claimS1.result.runId,
          leaseId: claimS1.result.leaseId,
          fencingEpoch: claimS1.result.fencingEpoch,
          kind: 'submit_result',
          output: { summary: 'Prepared external notification' },
          idempotencyKey: 'submit-s1',
        });

        // GET /api/approvals/pending
        const pendingRes = await app.inject({
          method: 'GET',
          url: '/api/approvals/pending',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(pendingRes.statusCode).toBe(200);
        const pendingBody = pendingRes.json() as {
          approvals: Array<{
            approvalId: string;
            paramsHash: string;
            requesterPrincipalId: string;
            capabilityRef: string;
            targetRef: string;
          }>;
        };
        expect(pendingBody.approvals).toHaveLength(1);
        expect(pendingBody.approvals[0]!.approvalId).toBe(prep.result.approvalId);
        expect(pendingBody.approvals[0]!.paramsHash).toBe(prep.result.paramsHash);

        // Self-approval -> 403 SEPARATION_OF_DUTIES_VIOLATION
        const selfApproveRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${requesterToken}` },
          payload: {
            expectedParamsHash: prep.result.paramsHash,
            idempotencyKey: 'approve-self',
          },
        });
        expect(selfApproveRes.statusCode).toBe(403);
        expect(selfApproveRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        // Founder approval -> 200
        const founderApproveRes = await app.inject({
          method: 'POST',
          url: `/api/approvals/${prep.result.approvalId!}/approve`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            expectedParamsHash: prep.result.paramsHash,
            reason: 'Approved by founder via console API',
            idempotencyKey: 'approve-founder',
          },
        });
        expect(founderApproveRes.statusCode).toBe(200);
        expect(founderApproveRes.json()).toMatchObject({
          status: 'ACTIVE',
          intentStatus: 'AUTHORIZED',
        });

        // Step verification SoD: producer -> 403 SEPARATION_OF_DUTIES_VIOLATION; founder -> 200
        const selfVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${s1Id}/verify`,
          headers: { authorization: `Bearer ${requesterToken}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'artifact:self',
            idempotencyKey: 'verify-self',
          },
        });
        expect(selfVerifyRes.statusCode).toBe(403);
        expect(selfVerifyRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        const founderVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/steps/${s1Id}/verify`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            verdict: 'PASS',
            evidenceRef: 'artifact:independent-review',
            notes: 'Looks solid',
            idempotencyKey: 'verify-founder',
          },
        });
        expect(founderVerifyRes.statusCode).toBe(200);
        expect(founderVerifyRes.json()).toMatchObject({
          verdict: 'PASS',
          stepStatus: 'SUCCEEDED',
        });

        // PUT /api/quota works over HTTP
        const quotaPutRes = await app.inject({
          method: 'PUT',
          url: '/api/quota',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            expectedVersion: 1,
            maxAgents: 8,
            maxRequests: 5,
            maxQueued: 15,
            maxWaitMs: 6_000,
            idempotencyKey: 'http-quota-1',
          },
        });
        expect(quotaPutRes.statusCode).toBe(200);
        expect(quotaPutRes.json()).toMatchObject({ version: 2, maxAgents: 8 });

        // Check overview BEFORE stop (runningDistinctAgents = 1, occupiedSlots = 1, headcount = 1)
        const preStopOverview = await app.inject({
          method: 'GET',
          url: '/api/overview',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(preStopOverview.statusCode).toBe(200);
        expect(preStopOverview.json()).toMatchObject({
          company: { companyId: bootstrapped.companyId },
          guard: { stopped: false, stopEpoch: 0 },
          quota: {
            headcount: 1,
            maxAgents: 8,
            runningDistinctAgents: 1,
            occupiedSlots: 1,
            maxRequests: 5,
            queuedCount: 0,
            maxQueued: 15,
            overLimit: false,
          },
          budgets: {
            accounts: [
              {
                accountId: bootstrapped.budgetAccountId,
                totalCapMicroUsd: '8000000',
                allocatedMicroUsd: '3000000',
                availableMicroUsd: '5000000',
              },
            ],
            envelopes: [
              {
                envelopeId: rootEnv.result.envelopeId,
                capMicroUsd: '3000000',
                freeMicroUsd: '2500000',
                heldMicroUsd: '500000',
              },
            ],
          },
          pendingApprovalsCount: 0,
        });

        // POST /api/company/stop -> 200, triggers WebhookNotificationAdapter, blocks subsequent POST /api/tasks (409 COMPANY_STOPPED)
        const stopRes = await app.inject({
          method: 'POST',
          url: '/api/company/stop',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            reason: 'http-stop-test',
            idempotencyKey: 'http-stop-1',
          },
        });
        expect(stopRes.statusCode).toBe(200);
        expect(stopRes.json()).toMatchObject({
          stopped: true,
          stopEpoch: 1,
          reason: 'http-stop-test',
        });

        await webhookServer.waitForFirst();
        expect(webhookServer.received).toHaveLength(1);
        expect(webhookServer.received[0]!.json).toMatchObject({
          eventKind: 'company_stopped',
          companyId: bootstrapped.companyId,
        });

        const blockedTaskRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            title: 'Blocked while stopped',
            idempotencyKey: 'blocked-task-1',
            steps: [{ stepKey: 'x1' }],
          },
        });
        expect(blockedTaskRes.statusCode).toBe(409);
        expect(blockedTaskRes.json()).toMatchObject({
          error: { code: 'COMPANY_STOPPED' },
        });

        const stoppedOverview = await app.inject({
          method: 'GET',
          url: '/api/overview',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(stoppedOverview.statusCode).toBe(200);
        expect(stoppedOverview.json()).toMatchObject({
          guard: { stopped: true, stopEpoch: 1 },
          quota: {
            headcount: 1,
            runningDistinctAgents: 0, // fenced by stop_epoch bump!
            occupiedSlots: 1, // gateway slot still in flight!
          },
        });

        // Rearm with stale stopEpoch -> 409 CONFLICT_CAS
        const staleRearmRes = await app.inject({
          method: 'POST',
          url: '/api/company/rearm',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            expectedStopEpoch: 0,
            approvalRef: 'stale-rearm',
            idempotencyKey: 'http-rearm-stale',
          },
        });
        expect(staleRearmRes.statusCode).toBe(409);
        expect(staleRearmRes.json()).toMatchObject({
          error: { code: 'CONFLICT_CAS' },
        });

        // Rearm over HTTP -> 200 and unblocks mutations, persisting optional reason
        const rearmRes = await app.inject({
          method: 'POST',
          url: '/api/company/rearm',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            expectedStopEpoch: 1,
            approvalRef: 'founder-http-rearm',
            reason: 'http-post-incident-clear',
            idempotencyKey: 'http-rearm-1',
          },
        });
        expect(rearmRes.statusCode).toBe(200);
        expect(rearmRes.json()).toMatchObject({
          stopped: false,
          stopEpoch: 2,
          recoveryEpoch: 1,
          approvalRef: 'founder-http-rearm',
          reason: 'http-post-incident-clear',
        });

        const httpRearmAudit = await pool.query<{
          readonly metadata_json: Record<string, unknown>;
        }>(
          `SELECT metadata_json
           FROM opc.audit_log
           WHERE company_id = $1 AND operation = 'RearmCompany'
           ORDER BY created_at DESC
           LIMIT 1`,
          [bootstrapped.companyId],
        );
        expect(httpRearmAudit.rows[0]?.metadata_json).toMatchObject({
          approvalRef: 'founder-http-rearm',
          reason: 'http-post-incident-clear',
        });

        // Lower quota maxAgents below current headcount (1) -> succeeds with overLimit: true and persists approvalRef
        const lowerQuotaRes = await app.inject({
          method: 'PUT',
          url: '/api/quota',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            expectedVersion: 2,
            maxAgents: 0,
            maxRequests: 5,
            maxQueued: 15,
            maxWaitMs: 6_000,
            approvalRef: 'http-quota-lower-ref',
            idempotencyKey: 'http-quota-lower',
          },
        });
        expect(lowerQuotaRes.statusCode).toBe(200);
        expect(lowerQuotaRes.json()).toMatchObject({
          version: 3,
          overLimit: true,
          headcountOverLimit: true,
          approvalRef: 'http-quota-lower-ref',
        });

        const httpQuotaAudit = await pool.query<{
          readonly metadata_json: Record<string, unknown>;
        }>(
          `SELECT metadata_json
           FROM opc.audit_log
           WHERE company_id = $1 AND operation = 'SetQuotaPolicy'
           ORDER BY created_at DESC
           LIMIT 1`,
          [bootstrapped.companyId],
        );
        expect(httpQuotaAudit.rows[0]?.metadata_json).toMatchObject({
          approvalRef: 'http-quota-lower-ref',
        });

        // SSE stream ?once=1 returns authorized events cleanly
        const sseRes = await app.inject({
          method: 'GET',
          url: '/api/events/stream?once=1',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(sseRes.statusCode).toBe(200);
        expect(sseRes.headers['content-type']).toContain('text/event-stream');
        expect(sseRes.body).toContain('event: company.bootstrapped');
        expect(sseRes.body).toContain('event: company.stopped');
        expect(sseRes.body).toContain('event: company.rearmed');

        // Live TCP SSE streaming receives new events and tears down cleanly on client abort
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const sseAbort = new AbortController();
        const streamResp = await fetch(
          `${baseUrl}/api/events/stream?afterSeq=0&pollIntervalMs=50`,
          {
            headers: { authorization: `Bearer ${founderToken}` },
            signal: sseAbort.signal,
          },
        );
        expect(streamResp.status).toBe(200);
        expect(streamResp.headers.get('content-type')).toContain('text/event-stream');

        const reader = streamResp.body!.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';

        // Trigger a fresh task mutation after stream opened
        const postRearmTask = await fetch(`${baseUrl}/api/tasks`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            title: 'Live SSE Task',
            idempotencyKey: 'live-sse-task-1',
            steps: [{ stepKey: 's1' }],
          }),
        });
        expect(postRearmTask.status).toBe(201);

        const deadline = Date.now() + 3_000;
        while (!sseBuffer.includes('Live SSE Task') && Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((res) =>
              setTimeout(() => res({ done: true, value: undefined }), 500),
            ),
          ]);
          if (chunk.value !== undefined) {
            sseBuffer += decoder.decode(chunk.value, { stream: true });
          }
          if (chunk.done) {
            break;
          }
        }
        sseAbort.abort();
        await reader.cancel().catch(() => undefined);
        expect(sseBuffer).toContain('Live SSE Task');

        // Built self-contained console bundle served at GET / and /assets/* with strict path-traversal containment
        expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
        const indexRes = await app.inject({ method: 'GET', url: '/' });
        expect(indexRes.statusCode).toBe(200);
        expect(indexRes.headers['content-type']).toContain('text/html');
        expect(indexRes.body).toContain('<div id="root"></div>');

        const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
        const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
        expect(jsAsset).toBeDefined();

        const assetRes = await app.inject({
          method: 'GET',
          url: `/assets/${jsAsset!}`,
        });
        expect(assetRes.statusCode).toBe(200);

        for (const badPath of [
          '/assets/..%2f..%2fpackage.json',
          '/assets/%2e%2e/package.json',
          '/assets/nonexistent-bundle.js',
          '/api/nonexistent-route',
          '/%61pi/unknown',
          '/api%2funknown',
          '/%61pi',
          '//api/unknown',
        ]) {
          const res = await app.inject({ method: 'GET', url: badPath });
          expect([400, 403, 404]).toContain(res.statusCode);
          expect(res.body).not.toContain('"opc-os"');
          expect(res.body).not.toContain('<div id="root"></div>');
        }

        for (const encodedApiPath of ['/%61pi/unknown', '/api%2funknown', '/%61pi']) {
          const apiMiss = await app.inject({ method: 'GET', url: encodedApiPath });
          expect(apiMiss.statusCode).toBe(404);
          expect(apiMiss.json()).toEqual({
            error: {
              code: 'NOT_FOUND_OR_FORBIDDEN',
              message: 'API route not found',
            },
          });
        }
      } finally {
        await app.close();
        await webhookServer.close();
      }
    });
  });

  it('cleans up SSE polling timers without unhandled rejections on mid-stream errors or aborted sockets', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'SSE Cleanup Corp',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: { maxAgents: 2, maxRequests: 2, maxQueued: 5, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-sse-cleanup',
      });
      const founderToken = seeded.founderToken!;
      const app = createOpcServer({ pool, bus });

      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandledRejections.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

        // 1. Live stream hits readEvents error (subscription rotated) -> emits SSE error frame cleanly & closes without unhandled rejection
        const abort1 = new AbortController();
        const stream1 = await fetch(
          `${baseUrl}/api/events/stream?afterSeq=0&pollIntervalMs=50`,
          {
            headers: { authorization: `Bearer ${founderToken}` },
            signal: abort1.signal,
          },
        );
        expect(stream1.status).toBe(200);

        await configureEventSubscription(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          purpose: 'sse.stream',
          scopeRef: '*',
          rotateGeneration: true,
        });

        const text1 = await stream1.text();
        expect(text1).toContain('event: error');

        // 2. Client aborts immediately after headers -> interval cleans up cleanly even while polling DB
        const abort2 = new AbortController();
        const stream2 = await fetch(
          `${baseUrl}/api/events/stream?afterSeq=0&pollIntervalMs=50`,
          {
            headers: { authorization: `Bearer ${founderToken}` },
            signal: abort2.signal,
          },
        );
        expect(stream2.status).toBe(200);
        const reader2 = stream2.body!.getReader();
        await reader2.read();
        abort2.abort();
        await reader2.cancel().catch(() => undefined);

        // Give two poll ticks for any leaked timer or post-close error to surface
        await new Promise((res) => setTimeout(res, 160));
        expect(unhandledRejections).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await app.close();
      }
    });
  });

  it('refuses symlinked index.html and junction consoleDistDir escapes at SPA startup', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const outsideDir = await mkdtemp(join(tmpdir(), 'opc-spa-outside-'));
      const symlinkDistParent = await mkdtemp(join(tmpdir(), 'opc-spa-link-parent-'));
      const realDistDir = await mkdtemp(join(tmpdir(), 'opc-spa-real-dist-'));

      try {
        const outsideIndexPath = join(outsideDir, 'index.html');
        await writeFile(outsideIndexPath, '<html><body>OUTSIDE_SECRET_HTML</body></html>', 'utf8');

        // 1. Junction consoleDistDir pointing outside must be rejected.
        const junctionDistDir = join(symlinkDistParent, 'dist-junction');
        await symlink(outsideDir, junctionDistDir, 'junction');
        const appJunction = createOpcServer({ pool, bus, consoleDistDir: junctionDistDir });
        try {
          const res = await appJunction.inject({ method: 'GET', url: '/' });
          expect(res.statusCode).toBe(404);
          expect(res.body).not.toContain('OUTSIDE_SECRET_HTML');
        } finally {
          await appJunction.close();
        }

        // 2. Symlinked index.html inside real consoleDistDir pointing outside must be rejected.
        const distIndexLink = join(realDistDir, 'index.html');
        let fileSymlinkCreated = false;
        try {
          await symlink(outsideIndexPath, distIndexLink, 'file');
          fileSymlinkCreated = true;
        } catch (err: unknown) {
          // On Windows without Developer Mode/admin, file symlinks may fail with EPERM.
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EPERM' && code !== 'EACCES') {
            throw err;
          }
        }

        if (fileSymlinkCreated) {
          const appFileLink = createOpcServer({ pool, bus, consoleDistDir: realDistDir });
          try {
            const rootRes = await appFileLink.inject({ method: 'GET', url: '/' });
            expect(rootRes.statusCode).toBe(404);
            expect(rootRes.body).not.toContain('OUTSIDE_SECRET_HTML');

            const spaRes = await appFileLink.inject({ method: 'GET', url: '/tasks/123' });
            expect(spaRes.statusCode).toBe(404);
            expect(spaRes.body).not.toContain('OUTSIDE_SECRET_HTML');
          } finally {
            await appFileLink.close();
          }
        }
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
        await rm(symlinkDistParent, { recursive: true, force: true });
        await rm(realDistDir, { recursive: true, force: true });
      }
    });
  });
});
