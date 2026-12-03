import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SYSTEM_WEBHOOK_OUTBOX_PURPOSE,
  createOpcServer,
  createProductionServerDepsFromEnv,
  getOpcServerBackgroundRuntime,
} from '../../apps/server/src/index.js';
import { DEFAULT_BUILTIN_TS_BASELINE_SOURCE } from '../../packages/evolution/src/index.js';
import {
  HttpModelGateway,
  LocalArtifactStore,
  ManagedMcpGateway,
  WebhookNotificationAdapter,
  signWebhookBody,
} from '../../packages/gateway/src/index.js';
import { registerTechDebtItem } from '../../packages/operations/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  cancelQueuedTicket,
  claimStep,
  configureEventSubscription,
  createPrincipal,
  createTask,
  openEnvelope,
  promoteQueuedTickets,
  registerProviderAccount,
  requestGatewaySlot,
  reserveBudget,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  createOrganization,
  installInitialOrgBlueprint,
  registerServiceContract,
  releaseCrossOrgResult,
  routeOrgRequest,
} from '../../packages/org/src/index.js';
import {
  OpcError,
  actionId as toActionId,
  approvalId as toApprovalId,
  microUsd,
  type StepId,
  type TaskId,
} from '../../packages/shared/src/index.js';

const REPO_ROOT = resolve(process.cwd());
const REPO_MIGRATIONS_DIR = resolve(REPO_ROOT, 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 20,
  maxRequests: 10,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(full);
    }
  }
  return files;
}

async function startLoopbackSseServer(responseContent: string | readonly string[]): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  let callIndex = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const content = Array.isArray(responseContent)
        ? (responseContent[Math.min(callIndex, responseContent.length - 1)] ?? '')
        : responseContent;
      callIndex += 1;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-batch1-${callIndex}`,
          choices: [{ delta: { content } }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-batch1-${callIndex}`,
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resClose, rejClose) =>
        server.close((err) => (err ? rejClose(err) : resClose())),
      );
    },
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

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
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

describe('Batch 1 Hardening (M0-M2 CrossVerify Remediation)', () => {
  const cleanupCallbacks: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanupCallbacks.length > 0) {
      const cb = cleanupCallbacks.pop()!;
      await cb().catch(() => undefined);
    }
  });

  it('B1 F-004: enforces strict port-only boundary in @opc/runtime (zero runtime @opc/gateway, @opc/kernel, or pg imports)', async () => {
    const runtimeSrcDir = resolve(REPO_ROOT, 'packages/runtime/src');
    const files = await collectTsFiles(runtimeSrcDir);
    expect(files.length).toBeGreaterThan(0);

    for (const filePath of files) {
      const content = await readFile(filePath, 'utf8');
      expect(content, `${filePath} must not import @opc/kernel`).not.toMatch(
        /from\s+['"]@opc\/kernel['"]/,
      );
      expect(content, `${filePath} must not import pg`).not.toMatch(/from\s+['"]pg['"]/);

      const gatewayImports = content.matchAll(/import\s+(?!type\b)[^;]+from\s+['"]@opc\/gateway['"]/g);
      const nonTypeGatewayImports = [...gatewayImports];
      expect(
        nonTypeGatewayImports,
        `${filePath} must only use type-only imports from @opc/gateway`,
      ).toHaveLength(0);
    }
  });

  it('B1 F-002: binds cross-org result release strictly to routed target org or its owner and commits post-rollback DENY audit', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Result Binding Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-bind-1',
      });
      const bus = new CommandBus(pool);

      const bp = await installInitialOrgBlueprint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bp-bind-1',
      });

      const { media: mediaOrg, engineering: engOrg, finance: financeOrg } = bp.result.orgs;

      const subEngOrg = await createOrganization(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sub-eng-1',
        parentOrgId: engOrg.id,
        name: 'Engineering Subteam',
        mandate: 'Subteam of Engineering',
      });

      // Unrelated actor in Finance holding org.request.route
      const financeActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-fin-1',
        kind: 'agent',
        name: 'Finance Rogue Router',
        orgId: financeOrg.id,
        permissions: ['org.request.route'],
      });

      // Authorized requester in Media
      const mediaActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-media-1',
        kind: 'agent',
        name: 'Media Editor',
        orgId: mediaOrg.id,
        permissions: ['org.request.route', 'task.create'],
      });

      // Legitimate sub-org member under Engineering
      const subEngActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-subeng-1',
        kind: 'agent',
        name: 'Sub-Engineering Worker',
        orgId: subEngOrg.result.id,
        permissions: ['org.request.route'],
      });

      const contract = await registerServiceContract(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sc-bind-1',
        orgId: engOrg.id,
        capabilityRef: 'eng.dedupe',
        version: 1,
        inputSchema: {},
        outputSchema: {},
        costModel: {},
        maintenanceOwnerId: subEngActor.result.principalId,
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['public.news'],
      });

      const taskRes = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaActor.result.principalId,
        idempotencyKey: 't-bind-1',
        orgId: mediaOrg.id,
        title: 'Cross-org dedupe',
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'sample\nsample' },
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 't-ready-1',
        taskId: taskRes.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 't-active-1',
        taskId: taskRes.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
      });

      const routed = await routeOrgRequest(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: mediaActor.result.principalId,
        idempotencyKey: 'route-bind-1',
        taskId: taskRes.result.taskId,
        sourceOrgId: mediaOrg.id,
        serviceContractId: contract.result.serviceContractId,
        purpose: 'dedupe_news',
        dataReturnScope: ['public.news'],
      });
      expect(routed.result.status).toBe('ROUTED');
      expect(routed.result.targetOrgId).toBe(engOrg.id);

      // 1. Unrelated Finance actor (even with valid org.request.route & valid return scope) MUST be rejected with FORBIDDEN
      let caught: unknown;
      try {
        await releaseCrossOrgResult(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeActor.result.principalId,
          idempotencyKey: 'forged-release-1',
          orgRouteId: routed.result.orgRouteId,
          returnToOrgId: mediaOrg.id,
          purpose: 'dedupe_news',
          requestedScopes: ['public.news'],
          resultPayload: { forged: true },
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OpcError);
      expect((caught as OpcError).code).toBe('FORBIDDEN');

      // 2. Post-rollback DENY audit MUST be persisted in opc.audit_log
      const denyRes = await pool.query<{ readonly decision: string; readonly reason: string }>(
        `SELECT decision, reason
         FROM opc.audit_log
         WHERE company_id = $1
           AND principal_id = $2
           AND target_id = $3
           AND decision = 'DENY'`,
        [seeded.companyId, financeActor.result.principalId, routed.result.orgRouteId],
      );
      expect(denyRes.rows).toHaveLength(1);
      expect(denyRes.rows[0]!.reason).toContain('not bound to routed target organization');

      // 3. Task MUST NOT have advanced to VERIFYING and route remains ROUTED (no RELEASED row)
      const taskState = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, taskRes.result.taskId],
      );
      expect(taskState.rows[0]!.status).not.toBe('VERIFYING');

      const releasedRows = await pool.query<{ readonly id: string }>(
        `SELECT id FROM opc.org_route_record WHERE company_id = $1 AND task_id = $2 AND status = 'RELEASED'`,
        [seeded.companyId, taskRes.result.taskId],
      );
      expect(releasedRows.rows).toHaveLength(0);

      // 4. Legitimate member of Engineering's sub-org succeeds and advances task -> VERIFYING
      const legit = await releaseCrossOrgResult(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: subEngActor.result.principalId,
        idempotencyKey: 'legit-release-1',
        orgRouteId: routed.result.orgRouteId,
        returnToOrgId: mediaOrg.id,
        purpose: 'dedupe_news',
        requestedScopes: ['public.news'],
        resultPayload: { lines: ['alpha'] },
      });
      expect(legit.result.status).toBe('RELEASED');
      expect(legit.result.taskStatus).toBe('VERIFYING');
    });
  });

  it('B1 F-001 / B2 F-003 / B4 F-001: wires production monolith deps, wakes due waits, executes READY tasks, promotes queued tickets, and delivers durable outbox webhooks', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-batch1-artifacts-'));
      cleanupCallbacks.push(async () => rm(artifactDir, { recursive: true, force: true }));

      const sseServer = await startLoopbackSseServer(
        JSON.stringify({
          type: 'complete',
          outputText: 'background-worker-model-result',
          summary: 'Completed autonomously via apps/server background AgentHarness',
        }),
      );
      cleanupCallbacks.push(() => sseServer.close());

      const webhookServer = await startToggleWebhookServer();
      cleanupCallbacks.push(() => webhookServer.close());
      const webhookSecret = 'batch1-webhook-secret-xyz';

      // 1. Verify createProductionServerDepsFromEnv wires ALL required production subsystems
      const prodDeps = createProductionServerDepsFromEnv(
        {
          OPC_DATABASE_URL: 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev',
          OPC_ARTIFACT_DIR: artifactDir,
          OPC_MODEL_BASE_URL: sseServer.baseUrl,
          OPC_MODEL_API_KEY: 'loopback-key',
          OPC_MODEL_DEFAULT: 'gpt-4o-mini-loopback',
          OPC_WEBHOOK_URL: webhookServer.url,
          OPC_WEBHOOK_SECRET: webhookSecret,
          OPC_BACKGROUND_POLL_MS: '500',
        },
        { pool, autoStartWorkers: false },
      );

      expect(prodDeps.artifactStore).toBeInstanceOf(LocalArtifactStore);
      expect(prodDeps.sandboxRunner).toBeDefined();
      expect(prodDeps.codingRuntime).toBeDefined();
      expect(prodDeps.stagingPatchRunner).toBeDefined();
      expect(prodDeps.stagingCiVerifier).toBeDefined();
      expect(prodDeps.mcpGateway).toBeInstanceOf(ManagedMcpGateway);
      expect(prodDeps.modelGateway).toBeInstanceOf(HttpModelGateway);
      expect(prodDeps.notifier).toBeInstanceOf(WebhookNotificationAdapter);
      expect(prodDeps.backgroundWorkers?.enabled).toBe(true);

      const app = createOpcServer(prodDeps);
      cleanupCallbacks.push(() => app.close());
      const runtime = getOpcServerBackgroundRuntime(app);
      expect(runtime).toBeDefined();

      const seeded = await bootstrapCompany(pool, {
        companyName: 'Monolith Runtime Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: {
          maxAgents: 10,
          maxRequests: 1,
          maxQueued: 5,
          maxWaitMs: 5_000,
        },
        idempotencyKey: 'boot-mono-1',
      });
      const bus = prodDeps.bus!;

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-mono-1',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(5_000_000n),
      });
      const rootEnvelopeId = envRes.result.envelopeId;

      // Create active worker agent with execution grants
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-worker-1',
        kind: 'agent',
        name: 'Autonomous Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'view.query',
          'org.request.route',
          'action.prepare',
        ],
      });

      // 2. Durable outbox webhook subscription (initially failing with HTTP 500 -> acked_seq MUST NOT advance!)
      const subRes = await configureEventSubscription(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        purpose: SYSTEM_WEBHOOK_OUTBOX_PURPOSE,
        scopeRef: '*',
      });

      // 3. Create a T0 deterministic task & T1 model task -> transition READY
      const t0Task = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-t0-1',
        title: 'Auto T0 Dedupe',
        goal: 'Deduplicate text lines via T0 MCP',
        envelopeId: rootEnvelopeId,
        steps: [
          {
            stepKey: 'dedupe',
            title: 'Run text.dedupe_lines',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'a\nb\na\n' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: rootEnvelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-t0-ready',
        taskId: t0Task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const t1Task = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-t1-1',
        title: 'Auto T1 Synthesis',
        goal: 'Complete via HttpModelGateway',
        envelopeId: rootEnvelopeId,
        steps: [
          {
            stepKey: 'synth',
            title: 'Synthesize output',
            executionTier: 'T1',
            input: { prompt: 'summarize' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: rootEnvelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-t1-ready',
        taskId: t1Task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      // 4. Register a due TIMER wait on a third task
      const waitTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-wait-1',
        title: 'Timer Wait Task',
        steps: [
          {
            stepKey: 'waiter',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'x\nx\n' },
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-wait-ready',
        taskId: waitTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const waitStepId: StepId = waitTask.result.steps[0]!.stepId;
      const waitClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: waitStepId,
        idempotencyKey: 'claim-wait-1',
      });
      await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        taskId: waitTask.result.taskId,
        stepId: waitStepId,
        runId: waitClaim.result.runId,
        leaseId: waitClaim.result.leaseId,
        fencingEpoch: waitClaim.result.fencingEpoch,
        idempotencyKey: 'reg-wait-1',
        anchorId: waitClaim.result.anchorId,
        anchorSequence: waitClaim.result.anchorSequence,
        waitKind: 'TIMER',
        deadlineMs: 50,
      });

      // 5. Fill maxRequests=1 with short-TTL RESERVED ticket + 1 QUEUED ticket
      const ticket1 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'q-t1',
        requestKind: 'model.chat',
        requestKey: `req-${randomUUID()}`,
        dispatchTtlMs: 300,
      });
      expect(ticket1.result.state).toBe('RESERVED');

      const ticket2 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'q-t2',
        requestKind: 'model.chat',
        requestKey: `req-${randomUUID()}`,
        dispatchTtlMs: 5_000,
      });
      expect(ticket2.result.state).toBe('QUEUED');

      // Wait briefly so TIMER deadline and ticket1 dispatchTtl expire naturally
      await new Promise((r) => setTimeout(r, 360));

      // 6. Run built-in background runtime tick (webhook server still returning 500!)
      const tick1 = await runtime!.tick();
      expect(tick1.errors.filter((e) => !e.startsWith('webhook('))).toEqual([]);
      expect(tick1.wokenWaits).toBeGreaterThanOrEqual(1);
      expect(tick1.promotedTickets).toBeGreaterThanOrEqual(1);
      expect(tick1.executedSteps).toBeGreaterThanOrEqual(2);
      expect(tick1.deliveredWebhooks).toBe(0);

      // Verify webhook cursor did NOT advance past 0 on HTTP 500 failure
      const subAfterFail = await pool.query<{ readonly acked_seq: string }>(
        'SELECT acked_seq FROM opc.event_subscription WHERE company_id = $1 AND id = $2',
        [seeded.companyId, subRes.result.subscriptionId],
      );
      expect(BigInt(subAfterFail.rows[0]!.acked_seq)).toBe(0n);

      // Verify ticket2 was promoted from QUEUED -> RESERVED by built-in queue promoter during tick1
      const t2Row = await pool.query<{ readonly state: string }>(
        'SELECT state FROM opc.agent_request_ticket WHERE company_id = $1 AND id = $2',
        [seeded.companyId, ticket2.result.ticketId],
      );
      expect(t2Row.rows[0]!.state).toBe('RESERVED');

      // 7. Cancel ticket2 via kernel command (promotes T1's queued ticket & emits quota.request_granted outbox event), then tick again
      await cancelQueuedTicket(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'cancel-t2-1',
        ticketId: ticket2.result.ticketId,
        reason: 'free_slot_for_t1',
      });
      const tickAfterCancel = await runtime!.tick();
      expect(tickAfterCancel.errors.filter((e) => !e.startsWith('webhook('))).toEqual([]);
      expect(tickAfterCancel.wokenWaits).toBeGreaterThanOrEqual(1);
      expect(tickAfterCancel.executedSteps).toBeGreaterThanOrEqual(1);

      // Verify T0 and T1 tasks (including quota-wait-resumed T1!) were executed autonomously by built-in AgentHarness -> VERIFYING
      const taskStatuses = await pool.query<{ readonly id: string; readonly title: string; readonly status: string }>(
        'SELECT id, title, status FROM opc.task WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY title',
        [seeded.companyId, [t0Task.result.taskId, t1Task.result.taskId] as TaskId[]],
      );
      expect(taskStatuses.rows.map((r) => ({ title: r.title, status: r.status }))).toEqual([
        { title: 'Auto T0 Dedupe', status: 'VERIFYING' },
        { title: 'Auto T1 Synthesis', status: 'VERIFYING' },
      ]);

      // F-006: Verify T1 model cost was authoritatively settled in opc.usage_entry & opc.envelope (conservation preserved!)
      const usageRes = await pool.query<{ readonly amount: string }>(
        `SELECT amount FROM opc.usage_entry WHERE company_id = $1 AND task_id = $2`,
        [seeded.companyId, t1Task.result.taskId],
      );
      expect(usageRes.rows.length).toBeGreaterThanOrEqual(1);
      const settledAmount = usageRes.rows.reduce((sum, r) => sum + BigInt(r.amount), 0n);
      // 40 input * 1.5 + 20 output * 6 = 60 + 120 = 180 micro-USD
      expect(settledAmount).toBe(180n);

      const envAfterRes = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly delegated: string;
        readonly held: string;
        readonly risk: string;
        readonly actual: string;
      }>('SELECT cap, free, delegated, held, risk, actual FROM opc.envelope WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        rootEnvelopeId,
      ]);
      const envAfter = envAfterRes.rows[0]!;
      expect(BigInt(envAfter.actual)).toBe(180n);
      expect(
        BigInt(envAfter.free) +
          BigInt(envAfter.delegated) +
          BigInt(envAfter.held) +
          BigInt(envAfter.risk) +
          BigInt(envAfter.actual),
      ).toBe(BigInt(envAfter.cap));

      // 8. Simulate server restart + webhook recovery (HTTP 200) -> durable cursor resumes & acks
      webhookServer.setShouldFail(false);
      const restartedApp = createOpcServer(prodDeps);
      cleanupCallbacks.push(() => restartedApp.close());
      const restartedRuntime = getOpcServerBackgroundRuntime(restartedApp)!;
      const tick2 = await restartedRuntime.tick();
      expect(tick2.deliveredWebhooks).toBeGreaterThan(0);

      const okDeliveries = webhookServer.deliveries.filter((d) => d.statusCode === 200);
      expect(okDeliveries.length).toBeGreaterThan(0);
      const firstOk = okDeliveries[0]!;
      expect(typeof firstOk.headers['x-opc-event-id']).toBe('string');
      expect((firstOk.headers['x-opc-event-id'] as string).length).toBeGreaterThan(10);
      expect(firstOk.headers['x-opc-signature']).toBe(
        signWebhookBody(firstOk.rawBody, webhookSecret),
      );

      const subAfterRecover = await pool.query<{ readonly acked_seq: string }>(
        'SELECT acked_seq FROM opc.event_subscription WHERE company_id = $1 AND id = $2',
        [seeded.companyId, subRes.result.subscriptionId],
      );
      expect(BigInt(subAfterRecover.rows[0]!.acked_seq)).toBeGreaterThan(0n);

      // F-008 & F-010: Verify non-wildcard aggregate-scoped subscription delivers exact matching event (where scope_ref != event_type) and only acks after HTTP 200
      const scopedTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-scoped-webhook-1',
        title: 'Scoped Webhook Task',
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'scoped\nscoped\n' },
          },
        ],
      });
      const scopedRef = `task:${scopedTask.result.taskId}`;
      const scopedSubRes = await configureEventSubscription(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        purpose: SYSTEM_WEBHOOK_OUTBOX_PURPOSE,
        scopeRef: scopedRef,
      });

      // Emit a real event matching aggregate_type:aggregate_id (event_type = 'task.transitioned' != scopeRef)
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-scoped-webhook-ready',
        taskId: scopedTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const scopedEventRes = await pool.query<{
        readonly id: string;
        readonly stream_sequence: string;
        readonly event_type: string;
      }>(
        `SELECT id, stream_sequence, event_type
         FROM opc.outbox_event
         WHERE company_id = $1
           AND aggregate_type = 'task'
           AND aggregate_id = $2
           AND stream_sequence > $3
         ORDER BY stream_sequence ASC`,
        [seeded.companyId, scopedTask.result.taskId, scopedSubRes.result.baseOutboxSeq],
      );
      expect(scopedEventRes.rows.length).toBeGreaterThanOrEqual(1);
      const targetScopedEvent = scopedEventRes.rows[0]!;
      expect(targetScopedEvent.event_type).not.toBe(scopedRef);

      // Fail webhook -> scoped subscription cursor MUST NOT advance
      webhookServer.setShouldFail(true);
      await restartedRuntime.tick();
      const scopedBeforeRecover = await pool.query<{
        readonly acked_seq: string;
        readonly base_outbox_seq: string;
      }>(
        'SELECT acked_seq, base_outbox_seq FROM opc.event_subscription WHERE company_id = $1 AND id = $2',
        [seeded.companyId, scopedSubRes.result.subscriptionId],
      );
      expect(BigInt(scopedBeforeRecover.rows[0]!.acked_seq)).toBe(
        BigInt(scopedBeforeRecover.rows[0]!.base_outbox_seq),
      );

      // Recover webhook -> exact scoped event ID MUST be delivered with HTTP 200 and cursor MUST advance to it
      webhookServer.setShouldFail(false);
      const beforeScopedCount = webhookServer.deliveries.filter((d) => d.statusCode === 200).length;
      const tickScoped = await restartedRuntime.tick();
      const okAfterScoped = webhookServer.deliveries.filter((d) => d.statusCode === 200);
      expect(tickScoped.deliveredWebhooks).toBeGreaterThanOrEqual(1);
      expect(okAfterScoped.length - beforeScopedCount).toBeGreaterThanOrEqual(1);
      expect(
        okAfterScoped
          .slice(beforeScopedCount)
          .some((d) => d.headers['x-opc-event-id'] === targetScopedEvent.id),
      ).toBe(true);

      const scopedAckRes = await pool.query<{ readonly acked_seq: string }>(
        'SELECT acked_seq FROM opc.event_subscription WHERE company_id = $1 AND id = $2',
        [seeded.companyId, scopedSubRes.result.subscriptionId],
      );
      expect(BigInt(scopedAckRes.rows[0]!.acked_seq)).toBeGreaterThanOrEqual(
        BigInt(targetScopedEvent.stream_sequence),
      );
    });
  });

  it('B1 F-001 & F-007: recovers interrupted RUNNING steps after lease expiry and expires bounded quota waits without stranding steps in WAITING', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-batch1-rec-'));
      cleanupCallbacks.push(async () => rm(artifactDir, { recursive: true, force: true }));

      const sseServer = await startLoopbackSseServer(
        JSON.stringify({
          type: 'complete',
          outputText: 'recovered-output',
          summary: 'Recovered after lease expiry',
        }),
      );
      cleanupCallbacks.push(() => sseServer.close());

      const prodDeps = createProductionServerDepsFromEnv(
        {
          OPC_DATABASE_URL: 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev',
          OPC_ARTIFACT_DIR: artifactDir,
          OPC_MODEL_BASE_URL: sseServer.baseUrl,
          OPC_MODEL_API_KEY: 'loopback-key',
          OPC_MODEL_DEFAULT: 'gpt-4o-mini-loopback',
        },
        { pool, autoStartWorkers: false },
      );
      const app = createOpcServer(prodDeps);
      cleanupCallbacks.push(() => app.close());
      const runtime = getOpcServerBackgroundRuntime(app)!;
      const bus = prodDeps.bus!;

      const seeded = await bootstrapCompany(pool, {
        companyName: 'Lease Recovery & Quota Expiry Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: {
          maxAgents: 10,
          maxRequests: 1,
          maxQueued: 5,
          maxWaitMs: 120,
        },
        idempotencyKey: 'boot-rec-1',
      });

      const envRes = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-rec-1',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(5_000_000n),
      });

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-rec-worker',
        kind: 'agent',
        name: 'Recovery Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'view.query',
          'org.request.route',
          'action.prepare',
        ],
      });

      // 1. F-001: Create T0 step, claim it with a tiny 60ms lease (leaving step in RUNNING), let lease expire -> worker MUST recover it!
      const crashTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-crash-1',
        title: 'Interrupted Running Step',
        envelopeId: envRes.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'p\np\nq\n' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: envRes.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-crash-ready',
        taskId: crashTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const crashStepId = crashTask.result.steps[0]!.stepId;
      const staleClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: crashStepId,
        idempotencyKey: 'claim-crash-1',
        leaseTtlMs: 60,
      });
      expect(staleClaim.result.stepStatus).toBe('RUNNING');

      await new Promise((r) => setTimeout(r, 120));

      const recTick = await runtime.tick();
      expect(recTick.errors).toEqual([]);
      expect(recTick.executedSteps).toBeGreaterThanOrEqual(1);

      const crashTaskAfter = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, crashTask.result.taskId],
      );
      expect(crashTaskAfter.rows[0]!.status).toBe('VERIFYING');

      const oldRunAfter = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.run WHERE company_id = $1 AND id = $2',
        [seeded.companyId, staleClaim.result.runId],
      );
      expect(oldRunAfter.rows[0]!.status).toBe('LOST');

      // 2. F-007: Occupy the only request slot (long TTL), enqueue a T1 step whose queued ticket expires in maxWaitMs=120ms -> wait expires cleanly to FAILED (never stranded in WAITING!)
      const blocker = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'blocker-slot-1',
        requestKind: 'model.chat',
        requestKey: `blocker-${randomUUID()}`,
        dispatchTtlMs: 30_000,
      });
      expect(blocker.result.state).toBe('RESERVED');

      const expireTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-expire-quota',
        title: 'Quota Expiry Bound Task',
        envelopeId: envRes.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'hello' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: envRes.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-expire-ready',
        taskId: expireTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const expireStepId = expireTask.result.steps[0]!.stepId;

      // Tick 1: step claims, sees slot busy, parks in WAITING_QUOTA with deadlineAtIso = ticket.expiresAtIso
      await runtime.tick();
      const waitParked = await pool.query<{ readonly state: string; readonly deadline_at: Date | null }>(
        'SELECT state, deadline_at FROM opc.wait_registration WHERE company_id = $1 AND step_id = $2',
        [seeded.companyId, expireStepId],
      );
      expect(waitParked.rows).toHaveLength(1);
      expect(waitParked.rows[0]!.state).toBe('PENDING');
      expect(waitParked.rows[0]!.deadline_at).not.toBeNull();

      // Wait past maxWaitMs (120ms) so queued ticket & EVENT wait expire
      await new Promise((r) => setTimeout(r, 200));

      const expireTick = await runtime.tick();
      expect(expireTick.errors).toEqual([]);
      expect(expireTick.expiredWaits).toBeGreaterThanOrEqual(1);

      const waitExpired = await pool.query<{ readonly state: string }>(
        'SELECT state FROM opc.wait_registration WHERE company_id = $1 AND step_id = $2',
        [seeded.companyId, expireStepId],
      );
      expect(waitExpired.rows[0]!.state).toBe('EXPIRED');

      const stepExpired = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.step WHERE company_id = $1 AND id = $2',
        [seeded.companyId, expireStepId],
      );
      expect(stepExpired.rows[0]!.status).toBe('FAILED');
    });
  });

  it('B1 F-006 & F-009: settles multiple consecutive positive-cost executions for the same provider account and prevents ineligible steps from starving runnable steps', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-batch1-multi-'));
      cleanupCallbacks.push(async () => rm(artifactDir, { recursive: true, force: true }));

      const sseServer = await startLoopbackSseServer(
        JSON.stringify({
          type: 'complete',
          outputText: 'multi-settlement-ok',
          summary: 'Completed positive-cost T1 step',
        }),
      );
      cleanupCallbacks.push(() => sseServer.close());

      const baseEnv = {
        OPC_DATABASE_URL: 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev',
        OPC_ARTIFACT_DIR: artifactDir,
        OPC_MODEL_BASE_URL: sseServer.baseUrl,
        OPC_MODEL_API_KEY: 'loopback-key',
        OPC_MODEL_DEFAULT: 'gpt-4o-mini-loopback',
      };

      // Part 1 (F-006): Two consecutive positive-cost T1 executions on the same company & provider account MUST both settle cleanly
      const prodDeps = createProductionServerDepsFromEnv(baseEnv, {
        pool,
        autoStartWorkers: false,
        actionAdapter: {
          async dispatch(req) {
            return {
              providerAccount: 's2-hardening-adapter',
              receiptKey: `s2-rcpt:${req.dispatchAttemptId}`,
              evidence: { ok: true, businessKey: req.businessKey },
            };
          },
        },
      });
      const app = createOpcServer(prodDeps);
      cleanupCallbacks.push(() => app.close());
      const runtime = getOpcServerBackgroundRuntime(app)!;
      const bus = prodDeps.bus!;

      const seeded = await bootstrapCompany(pool, {
        companyName: 'Multi-Settle & Anti-Starvation Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-multi-1',
      });

      const fundedEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-multi-funded',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(5_000_000n),
      });

      const zeroEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-multi-zero',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(0n),
      });

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-multi-worker',
        kind: 'agent',
        name: 'Multi Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'view.query',
          'org.request.route',
          'action.prepare',
        ],
      });

      const t1First = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-multi-t1-a',
        title: 'Consecutive Billable Task A',
        envelopeId: fundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'First paid call' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: fundedEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-multi-t1-a-ready',
        taskId: t1First.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const t1Second = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-multi-t1-b',
        title: 'Consecutive Billable Task B',
        envelopeId: fundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'Second paid call' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: fundedEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-multi-t1-b-ready',
        taskId: t1Second.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const multiTick = await runtime.tick();
      expect(multiTick.errors).toEqual([]);
      expect(multiTick.executedSteps).toBe(2);

      const usageRows = await pool.query<{
        readonly task_id: string;
        readonly provider_account: string;
        readonly bill_line: string;
        readonly amount: string;
      }>(
        `SELECT task_id, provider_account, bill_line, amount
         FROM opc.usage_entry
         WHERE company_id = $1 AND task_id = ANY($2::uuid[])
         ORDER BY created_at ASC`,
        [seeded.companyId, [t1First.result.taskId, t1Second.result.taskId] as TaskId[]],
      );
      expect(usageRows.rows).toHaveLength(2);
      expect(usageRows.rows[0]!.provider_account).toBe(usageRows.rows[1]!.provider_account);
      expect(usageRows.rows[0]!.bill_line).not.toBe(usageRows.rows[1]!.bill_line);
      expect(BigInt(usageRows.rows[0]!.amount) + BigInt(usageRows.rows[1]!.amount)).toBe(360n);

      const envConservation = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly delegated: string;
        readonly held: string;
        readonly risk: string;
        readonly actual: string;
      }>(
        'SELECT cap, free, delegated, held, risk, actual FROM opc.envelope WHERE company_id = $1 AND id = $2',
        [seeded.companyId, fundedEnv.result.envelopeId],
      );
      const envRow = envConservation.rows[0]!;
      expect(BigInt(envRow.actual)).toBe(360n);
      expect(
        BigInt(envRow.free) +
          BigInt(envRow.delegated) +
          BigInt(envRow.held) +
          BigInt(envRow.risk) +
          BigInt(envRow.actual),
      ).toBe(BigInt(envRow.cap));

      // Part 2 (F-009A): Two high-priority T1 steps with exhausted (zero-free) budget MUST NOT starve a lower-priority funded T1 step when maxStepsPerTick=1
      for (const idx of [1, 2]) {
        const blocked = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `task-starve-zero-${idx}`,
          title: `High-Priority Zero-Budget T1 #${idx}`,
          priority: 95,
          envelopeId: zeroEnv.result.envelopeId,
          steps: [
            {
              stepKey: 's1',
              executionTier: 'T1',
              input: { prompt: 'Unfunded high priority' },
              assignedPrincipalId: worker.result.principalId,
              envelopeId: zeroEnv.result.envelopeId,
            },
          ],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `task-starve-zero-${idx}-ready`,
          taskId: blocked.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
        });
      }

      const lowPriorityFundedT1 = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-starve-low-funded',
        title: 'Low-Priority Funded T1',
        priority: 10,
        envelopeId: fundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'Should run despite unfunded higher-priority steps' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: fundedEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-starve-low-funded-ready',
        taskId: lowPriorityFundedT1.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const cappedApp = createOpcServer({
        ...prodDeps,
        backgroundWorkers: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
        },
      });
      cleanupCallbacks.push(() => cappedApp.close());
      const cappedRuntime = getOpcServerBackgroundRuntime(cappedApp)!;

      const antiStarveBudgetTick = await cappedRuntime.tick();
      expect(antiStarveBudgetTick.errors).toEqual([]);
      expect(antiStarveBudgetTick.executedSteps).toBe(1);

      const lowFundedStatus = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, lowPriorityFundedT1.result.taskId],
      );
      expect(lowFundedStatus.rows[0]!.status).toBe('VERIFYING');

      // Part 3 (F-009B): Without modelGateway configured and maxStepsPerTick=1, high-priority T1 steps MUST NOT starve a lower-priority T0 step
      const lowPriorityT0 = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-starve-low-t0',
        title: 'Low-Priority Runnable T0',
        priority: 5,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'x\nx\ny\n' },
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-starve-low-t0-ready',
        taskId: lowPriorityT0.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const noModelDeps = createProductionServerDepsFromEnv(
        {
          OPC_DATABASE_URL: 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev',
          OPC_ARTIFACT_DIR: artifactDir,
        },
        { pool, autoStartWorkers: false },
      );
      const noModelApp = createOpcServer({
        ...noModelDeps,
        backgroundWorkers: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
        },
      });
      cleanupCallbacks.push(() => noModelApp.close());
      const noModelRuntime = getOpcServerBackgroundRuntime(noModelApp)!;

      const antiStarveNoModelTick = await noModelRuntime.tick();
      expect(antiStarveNoModelTick.errors).toEqual([]);
      expect(antiStarveNoModelTick.executedSteps).toBe(1);

      const lowT0Status = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, lowPriorityT0.result.taskId],
      );
      expect(lowT0Status.rows[0]!.status).toBe('VERIFYING');
    });
  });

  it('B1 S2 F-001/F-002/F-003/F-004: enforces delta-only checkpoint settlement + crash recovery, excludes exhausted-retry and under-estimate candidates before LIMIT, enforces continuity tiers, and verifies autoStartWorkers + production-wired M3/M7 HTTP staging endpoints', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const artifactDir = await mkdtemp(join(tmpdir(), 'opc-batch1-s2-'));
      cleanupCallbacks.push(async () => rm(artifactDir, { recursive: true, force: true }));

      const sseServer = await startLoopbackSseServer([
        JSON.stringify({
          type: 'prepare_action',
          capabilityRef: 'external.notify',
          businessKey: 'bk-paid-resume-1',
          params: { msg: 'phase1' },
          requiresApproval: true,
        }),
        JSON.stringify({
          type: 'complete',
          outputText: 'paid-resume-final',
          summary: 'Completed after paid checkpoint resume',
        }),
        JSON.stringify({
          type: 'complete',
          outputText: 'anti-starve-funded-ok',
          summary: 'Funded low-priority T1 succeeded',
        }),
      ]);
      cleanupCallbacks.push(() => sseServer.close());

      const baseEnv = {
        OPC_DATABASE_URL: 'postgresql://opc:opc_dev_only@127.0.0.1:54329/opc_dev',
        OPC_ARTIFACT_DIR: artifactDir,
        OPC_MODEL_BASE_URL: sseServer.baseUrl,
        OPC_MODEL_API_KEY: 'loopback-key',
        OPC_MODEL_DEFAULT: 'gpt-4o-mini-loopback',
      };

      const prodDeps = createProductionServerDepsFromEnv(baseEnv, {
        pool,
        autoStartWorkers: false,
        actionAdapter: {
          async dispatch(req) {
            return {
              providerAccount: 's2-hardening-adapter',
              receiptKey: `s2-rcpt:${req.dispatchAttemptId}`,
              evidence: { ok: true, businessKey: req.businessKey },
            };
          },
        },
      });
      const app = createOpcServer(prodDeps);
      cleanupCallbacks.push(() => app.close());
      const runtime = getOpcServerBackgroundRuntime(app)!;
      const bus = prodDeps.bus!;

      const seeded = await bootstrapCompany(pool, {
        companyName: 'Session 2 Hardening Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: {
          maxAgents: 10,
          maxRequests: 1,
          maxQueued: 10,
          maxWaitMs: 30_000,
        },
        idempotencyKey: 'boot-s2-1',
      });

      const fundedEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-s2-funded',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(5_000_000n),
      });

      // Envelope with positive balance (500) strictly below stock model profile estimate (1,000)
      const subEstimateEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-s2-sub-est',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(500n),
      });

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-s2-worker',
        kind: 'agent',
        name: 'Session 2 Worker',
        permissions: [
          'step.claim',
          'step.result.submit',
          'view.query',
          'org.request.route',
          'action.prepare',
          'action.commit',
          'capability.publish',
        ],
        issueApiToken: true,
      });

      // --- 1. F-001A: Paid checkpoint resume MUST settle delta-only (180 + 180 = 360, NEVER 540!) ---
      const resumeTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-paid-resume',
        title: 'Paid Checkpoint Resume Task',
        envelopeId: fundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'Run paid action then resume' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: fundedEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-paid-resume-ready',
        taskId: resumeTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const tickPark = await runtime.tick();
      expect(tickPark.errors).toEqual([]);
      expect(tickPark.executedSteps).toBe(1);

      const afterParkUsage = await pool.query<{ readonly amount: string }>(
        `SELECT amount FROM opc.usage_entry WHERE company_id = $1 AND task_id = $2`,
        [seeded.companyId, resumeTask.result.taskId],
      );
      expect(afterParkUsage.rows.reduce((s, r) => s + BigInt(r.amount), 0n)).toBe(180n);

      // Approve the prepared action so the durable wait wakes and Run 2 resumes from checkpoint
      const pendingApproval = await pool.query<{
        readonly approval_id: string;
        readonly action_intent_id: string;
        readonly params_hash: string;
      }>(
        `SELECT a.id AS approval_id, a.action_intent_id, ai.params_hash
         FROM opc.approval a
         JOIN opc.action_intent ai ON ai.company_id = a.company_id AND ai.id = a.action_intent_id
         WHERE a.company_id = $1 AND a.status = 'PENDING'
         LIMIT 1`,
        [seeded.companyId],
      );
      expect(pendingApproval.rows).toHaveLength(1);
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'approve-s2-paid-resume-1',
        actionIntentId: toActionId(pendingApproval.rows[0]!.action_intent_id),
        approvalId: toApprovalId(pendingApproval.rows[0]!.approval_id),
        expectedParamsHash: pendingApproval.rows[0]!.params_hash,
        reason: 'Approve paid resume step',
      });

      const tickResume = await runtime.tick();
      expect(tickResume.errors).toEqual([]);
      expect(tickResume.wokenWaits).toBeGreaterThanOrEqual(1);
      expect(tickResume.executedSteps).toBe(1);

      const afterResumeUsage = await pool.query<{ readonly amount: string; readonly bill_line: string }>(
        `SELECT amount, bill_line FROM opc.usage_entry WHERE company_id = $1 AND task_id = $2 ORDER BY created_at ASC`,
        [seeded.companyId, resumeTask.result.taskId],
      );
      expect(afterResumeUsage.rows).toHaveLength(2);
      expect(afterResumeUsage.rows.map((r) => BigInt(r.amount))).toEqual([180n, 180n]);
      expect(afterResumeUsage.rows.reduce((s, r) => s + BigInt(r.amount), 0n)).toBe(360n);

      // Verify paid checkpoint resume released remaining held budget and did NOT freeze the envelope
      const fundedAfterResume = await pool.query<{
        readonly held: string;
        readonly actual: string;
        readonly frozen: boolean;
      }>('SELECT held, actual, frozen FROM opc.envelope WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        fundedEnv.result.envelopeId,
      ]);
      expect(BigInt(fundedAfterResume.rows[0]!.held)).toBe(0n);
      expect(BigInt(fundedAfterResume.rows[0]!.actual)).toBe(360n);
      expect(fundedAfterResume.rows[0]!.frozen).toBe(false);

      // --- 2. F-005 (anti-forged agent billing) & F-001 (orphan background HELD reservation cleanup) ---
      const crashEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-s2-crash-recover',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
      });
      const forgedBillingTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-forged-billing',
        title: 'Untrusted Agent Cost Output Task',
        envelopeId: crashEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'agent tries to inject bogus cost fields' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: crashEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-forged-billing-ready',
        taskId: forgedBillingTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const forgedClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: forgedBillingTask.result.steps[0]!.stepId,
        idempotencyKey: 'claim-forged-billing-1',
      });
      await submitStepOutcome(bus, {
        kind: 'submit_result',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        taskId: forgedBillingTask.result.taskId,
        stepId: forgedBillingTask.result.steps[0]!.stepId,
        runId: forgedClaim.result.runId,
        leaseId: forgedClaim.result.leaseId,
        fencingEpoch: forgedClaim.result.fencingEpoch,
        idempotencyKey: 'submit-forged-billing-1',
        output: {
          tier: 'T1',
          summary: 'Untrusted agent claims 999999 micro-USD without gateway call',
          outputText: 'bogus',
          totalModelCostMicroUsd: '999999',
          totalToolCostMicroUsd: '50000',
          modelCalls: 99,
        },
      });

      // Also simulate a crashed background reservation (HELD with no live lease on a step)
      const orphanResTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-orphan-res',
        title: 'Orphan Reservation Cleanup Task',
        envelopeId: crashEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'crashed right after reserveBudget' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: crashEnv.result.envelopeId,
          },
        ],
      });
      const orphanStepId = orphanResTask.result.steps[0]!.stepId;
      await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: `bg-reserve:${orphanStepId}:simulated-crash`,
        envelopeId: crashEnv.result.envelopeId,
        amountMicroUsd: microUsd(1_000n),
        principalId: worker.result.principalId,
        taskId: orphanResTask.result.taskId,
        stepId: orphanStepId,
      });

      const sweepTick = await runtime.tick();
      expect(sweepTick.errors).toEqual([]);

      // F-005: Forged agent output MUST NOT create any usage_entry or mutate crashEnv!
      const forgedUsage = await pool.query<{ readonly amount: string }>(
        `SELECT amount FROM opc.usage_entry WHERE company_id = $1 AND task_id = $2`,
        [seeded.companyId, forgedBillingTask.result.taskId],
      );
      expect(forgedUsage.rows).toHaveLength(0);

      // F-001: Orphan background HELD reservation MUST be released back to free!
      const crashEnvAfter = await pool.query<{
        readonly cap: string;
        readonly free: string;
        readonly held: string;
        readonly actual: string;
        readonly frozen: boolean;
      }>('SELECT cap, free, held, actual, frozen FROM opc.envelope WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        crashEnv.result.envelopeId,
      ]);
      expect(BigInt(crashEnvAfter.rows[0]!.held)).toBe(0n);
      expect(BigInt(crashEnvAfter.rows[0]!.actual)).toBe(0n);
      expect(BigInt(crashEnvAfter.rows[0]!.free)).toBe(BigInt(crashEnvAfter.rows[0]!.cap));
      expect(crashEnvAfter.rows[0]!.frozen).toBe(false);

      // --- 3. F-002: Exhausted-retry expired lease + sub-estimate (500 < 1,000) envelope MUST NOT starve funded lower-priority step ---
      const exhaustedTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-exhausted',
        title: 'High-Priority Exhausted-Retry Expired Step',
        priority: 99,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'a\na\n' },
            maxRetries: 0,
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-exhausted-ready',
        taskId: exhaustedTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: exhaustedTask.result.steps[0]!.stepId,
        idempotencyKey: 'claim-s2-exhausted-1',
        leaseTtlMs: 50,
      });
      await new Promise((r) => setTimeout(r, 100));

      const subEstimateTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-sub-est',
        title: 'High-Priority Under-Estimate T1 Step',
        priority: 95,
        envelopeId: subEstimateEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'below 1000 estimate' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: subEstimateEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-sub-est-ready',
        taskId: subEstimateTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const runnableLowTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-runnable-low',
        title: 'Low-Priority Funded Runnable T1',
        priority: 10,
        envelopeId: fundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T1',
            input: { prompt: 'must run despite exhausted and under-estimate high-priority steps' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: fundedEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-runnable-low-ready',
        taskId: runnableLowTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      // Also verify F-002 per-tier budget feasibility: high-priority T2 step funded at 2,000 (above T1's 1,000 yet below T2's 5,000) MUST NOT be claimed or starve lower-priority T1!
      const t2UnderFundedEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-s2-t2-under',
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(2_000n),
      });
      const t2UnderFundedTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-t2-under',
        title: 'High-Priority Under-Funded T2 Step',
        priority: 97,
        envelopeId: t2UnderFundedEnv.result.envelopeId,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T2',
            input: { prompt: 'T2 needs 5000 but only has 2000' },
            assignedPrincipalId: worker.result.principalId,
            envelopeId: t2UnderFundedEnv.result.envelopeId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-t2-under-ready',
        taskId: t2UnderFundedTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const cappedApp = createOpcServer({
        ...prodDeps,
        backgroundWorkers: {
          enabled: true,
          autoStart: false,
          maxStepsPerTick: 1,
          profileCandidates: [
            {
              profileId: 't0-local',
              supportedTiers: ['T0'],
              modelId: null,
              providerId: null,
              dataRegions: ['us-east-1', 'local'],
              capabilities: ['text.dedupe_lines'],
              maxSensitivity: 'restricted',
              qualityScore: 100,
              expectedLatencyMs: 10,
              expectedModelCostMicroUsd: microUsd(0n),
            },
            {
              profileId: 't1-cheap',
              supportedTiers: ['T1'],
              modelId: 'gpt-4o-mini-loopback',
              providerId: 'openai-compatible',
              dataRegions: ['us-east-1', 'local'],
              capabilities: ['streaming', 'json_mode'],
              maxSensitivity: 'confidential',
              qualityScore: 85,
              expectedLatencyMs: 200,
              expectedModelCostMicroUsd: microUsd(1_000n),
            },
            {
              profileId: 't2-premium',
              supportedTiers: ['T2'],
              modelId: 'gpt-4o-mini-loopback',
              providerId: 'openai-compatible',
              dataRegions: ['us-east-1', 'local'],
              capabilities: ['streaming', 'json_mode'],
              maxSensitivity: 'confidential',
              qualityScore: 95,
              expectedLatencyMs: 400,
              expectedModelCostMicroUsd: microUsd(5_000n),
            },
          ],
        },
      });
      cleanupCallbacks.push(() => cappedApp.close());
      const cappedRuntime = getOpcServerBackgroundRuntime(cappedApp)!;

      const f002Tick = await cappedRuntime.tick();
      expect(f002Tick.errors).toEqual([]);
      expect(f002Tick.executedSteps).toBe(1);
      const lowRunnableAfter = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
        [seeded.companyId, runnableLowTask.result.taskId],
      );
      expect(lowRunnableAfter.rows[0]!.status).toBe('VERIFYING');
      const t2StepAfter = await pool.query<{ readonly status: string; readonly retry_count: number }>(
        'SELECT status, retry_count FROM opc.step WHERE company_id = $1 AND id = $2',
        [seeded.companyId, t2UnderFundedTask.result.steps[0]!.stepId],
      );
      expect(t2StepAfter.rows[0]!.status).toBe('READY');
      expect(t2StepAfter.rows[0]!.retry_count).toBe(0);
      await pool.query(
        `UPDATE opc.task SET status = 'CANCELLED' WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, t2UnderFundedTask.result.taskId],
      );

      // --- 4. F-003: Continuity degradation (READ_ONLY / CORE_ONLY) blocks background dispatch & queue promotion ---
      const provAcct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prov-s2-1',
        providerName: 'openai-primary',
        accountFingerprint: `fp-s2-${randomUUID()}`,
        credentialRef: 'vault://prod/openai-primary',
      });
      const planId = randomUUID();
      await pool.query(
        `INSERT INTO opc.provider_continuity_plan (
           company_id, id, provider_key, primary_account_id, degradation_tier,
           max_429_backoff_ms, emergency_reserve_slots, aging_threshold_seconds
         ) VALUES ($1, $2, 'openai-primary', $3, 'FULL', 1000, 1, 60)`,
        [seeded.companyId, planId, provAcct.result.providerAccountId],
      );

      // Enqueue a ticket while slot is occupied, create a READY task, then transition to READ_ONLY -> MUST block promotion, dispatch, AND direct claimStep!
      const slotHold = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cont-hold-1',
        requestKind: 'model.chat',
        requestKey: `cont-hold-${randomUUID()}`,
        dispatchTtlMs: 30_000,
      });
      const queuedCont = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cont-q-1',
        requestKind: 'model.chat',
        requestKey: `cont-q-${randomUUID()}`,
        priority: 10,
      });
      expect(queuedCont.result.state).toBe('QUEUED');

      const contTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-cont-low',
        title: 'Continuity Gated Low-Priority T0',
        priority: 10,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'c\nc\n' },
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-cont-low-ready',
        taskId: contTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      // Transition continuity plan to READ_ONLY and free the occupied slot directly in DB (simulating slot expiry under READ_ONLY)
      await pool.query(
        `UPDATE opc.provider_continuity_plan SET degradation_tier = 'READ_ONLY' WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, planId],
      );
      await pool.query(
        `UPDATE opc.agent_request_ticket SET state = 'CANCELLED' WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, slotHold.result.ticketId],
      );

      const roTick = await runtime.tick();
      expect(roTick.executedSteps).toBe(0);
      expect(roTick.promotedTickets).toBe(0);
      const roPromo = await promoteQueuedTickets(pool, seeded.companyId);
      expect(roPromo.promotedCount).toBe(0);

      // F-003 atomic kernel enforcement: even if READ_ONLY commits after candidate scan, claimStep MUST fail with COMPANY_STOPPED!
      await expect(
        claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: contTask.result.steps[0]!.stepId,
          idempotencyKey: 'claim-blocked-under-read-only',
        }),
      ).rejects.toMatchObject({ code: 'COMPANY_STOPPED' });

      // CORE_ONLY: still blocks priority=10 step & ticket, but allows priority=60 step
      await pool.query(
        `UPDATE opc.provider_continuity_plan SET degradation_tier = 'CORE_ONLY' WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, planId],
      );
      const coreTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-cont-core',
        title: 'Continuity Core-Priority T0',
        priority: 60,
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'core\ncore\n' },
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-cont-core-ready',
        taskId: coreTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      const coreTick = await runtime.tick();
      expect(coreTick.errors).toEqual([]);
      expect(coreTick.executedSteps).toBe(1);
      expect(coreTick.promotedTickets).toBe(0);
      const coreStatuses = await pool.query<{ readonly id: string; readonly status: string }>(
        'SELECT id, status FROM opc.task WHERE company_id = $1 AND id = ANY($2::uuid[])',
        [seeded.companyId, [contTask.result.taskId, coreTask.result.taskId] as TaskId[]],
      );
      expect(coreStatuses.rows.find((r) => r.id === coreTask.result.taskId)!.status).toBe('VERIFYING');
      expect(coreStatuses.rows.find((r) => r.id === contTask.result.taskId)!.status).toBe('READY');

      // Restore FULL -> low-priority step runs and low-priority queued ticket promotes!
      await pool.query(
        `UPDATE opc.provider_continuity_plan SET degradation_tier = 'FULL' WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, planId],
      );
      const fullTick = await runtime.tick();
      expect(fullTick.errors).toEqual([]);
      expect(fullTick.executedSteps).toBe(1);
      expect(fullTick.promotedTickets).toBe(1);

      // --- 5. F-004: Real autoStartWorkers=true Fastify listen/close lifecycle + production-wired M3 & M7 HTTP staging endpoints ---
      const autoDeps = createProductionServerDepsFromEnv(
        {
          ...baseEnv,
          OPC_BACKGROUND_POLL_MS: '40',
        },
        { pool, autoStartWorkers: true },
      );
      const liveApp = createOpcServer(autoDeps);
      cleanupCallbacks.push(() => liveApp.close());
      const liveAddress = await liveApp.listen({ host: '127.0.0.1', port: 0 });
      expect(getOpcServerBackgroundRuntime(liveApp)?.running).toBe(true);

      // Submit a READY T0 task and verify the background timer automatically executes it WITHOUT calling runtime.tick()!
      const autoTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-autostart',
        title: 'AutoStart Timer T0 Task',
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'auto\nauto\n' },
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-autostart-ready',
        taskId: autoTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });

      let autoTaskStatus = 'READY';
      for (let i = 0; i < 40; i += 1) {
        const st = await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
          [seeded.companyId, autoTask.result.taskId],
        );
        autoTaskStatus = st.rows[0]!.status;
        if (autoTaskStatus === 'VERIFYING') {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(autoTaskStatus).toBe('VERIFYING');

      // Also verify automatic TIMER wait waking + execution via live polling timer (WITHOUT manual tick()!)
      const autoWaitTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-autostart-wait',
        title: 'AutoStart Timer Wait T0 Task',
        steps: [
          {
            stepKey: 's1',
            executionTier: 'T0',
            capabilityRef: 'text.dedupe_lines',
            input: { text: 'wake\nwake\n' },
            assignedPrincipalId: worker.result.principalId,
          },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-s2-autostart-wait-ready',
        taskId: autoWaitTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const autoWaitClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: autoWaitTask.result.steps[0]!.stepId,
        idempotencyKey: 'claim-s2-autostart-wait',
      });
      await submitStepOutcome(bus, {
        kind: 'register_wait',
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        taskId: autoWaitTask.result.taskId,
        stepId: autoWaitTask.result.steps[0]!.stepId,
        runId: autoWaitClaim.result.runId,
        leaseId: autoWaitClaim.result.leaseId,
        fencingEpoch: autoWaitClaim.result.fencingEpoch,
        idempotencyKey: 'wait-s2-autostart-timer',
        anchorId: autoWaitClaim.result.anchorId,
        anchorSequence: autoWaitClaim.result.anchorSequence,
        waitKind: 'TIMER',
        deadlineAtIso: new Date(Date.now() + 120).toISOString(),
      });

      let autoWaitStatus = 'ACTIVE';
      for (let i = 0; i < 60; i += 1) {
        const st = await pool.query<{ readonly status: string }>(
          'SELECT status FROM opc.task WHERE company_id = $1 AND id = $2',
          [seeded.companyId, autoWaitTask.result.taskId],
        );
        autoWaitStatus = st.rows[0]!.status;
        if (autoWaitStatus === 'VERIFYING') {
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(autoWaitStatus).toBe('VERIFYING');

      const verifierPrincipal = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-s2-verifier',
        kind: 'service',
        name: 'Session 2 Independent Verifier',
        permissions: ['step.verify', 'view.query'],
        issueApiToken: true,
      });
      const verifierToken = verifierPrincipal.result.apiToken!;
      const workerToken = worker.result.apiToken!;

      // Exercise real M3 /api/evolution/proposals/:id/rd AND /verify over HTTP on the default production-wired server (real Docker!)
      const m3PropRes = await fetch(`${liveAddress}/api/evolution/proposals`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${seeded.founderToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          title: 'Production-Wired M3 Sandbox R&D Check',
          targetCapabilitySlug: 'text.prod_wired_check',
          touchedPaths: ['packages/runtime/src/context/prod-wired-m3.ts'],
          costCapMicroUsd: '1000000',
          idempotencyKey: 's2-m3-prop-1',
        }),
      });
      expect(m3PropRes.status).toBe(201);
      const m3PropJson = (await m3PropRes.json()) as { readonly proposalId: string };

      const m3RdRes = await fetch(
        `${liveAddress}/api/evolution/proposals/${m3PropJson.proposalId}/rd`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${workerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            rdClientRequestKey: `s2-m3-rd-${randomUUID()}`,
            capabilityKind: 'Tool',
            toolName: 'text.prod_wired_check',
            idempotencyKey: 's2-m3-rd-exec-1',
          }),
        },
      );
      expect(m3RdRes.status).toBe(200);
      const m3RdJson = (await m3RdRes.json()) as {
        readonly proposal: { readonly status: string };
      };
      expect(m3RdJson.proposal.status).toBe('REVIEW');

      const m3VerifyRes = await fetch(
        `${liveAddress}/api/evolution/proposals/${m3PropJson.proposalId}/verify`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${verifierToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            idempotencyKey: 's2-m3-verify-1',
          }),
        },
      );
      expect(m3VerifyRes.status).toBe(200);
      const m3VerifyJson = (await m3VerifyRes.json()) as {
        readonly evaluation: { readonly verdict: string };
      };
      expect(m3VerifyJson.evaluation.verdict).toBe('PASS');

      // Exercise real M7 /api/self-rd/proposals/:id/build AND /verify over HTTP on the default production-wired server (real Docker!)
      const m7ScopeRef = 'packages/runtime/src/context/prod-wired-probe.ts';
      const m7BaselineHash = createHash('sha256')
        .update(DEFAULT_BUILTIN_TS_BASELINE_SOURCE, 'utf8')
        .digest('hex');

      await registerTechDebtItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 's2-m7-seed-debt-1',
        assetKind: 'WORKFLOW',
        assetRef: m7ScopeRef,
        criticality: 'STANDARD',
        ownerPrincipalId: seeded.founderPrincipalId,
        purpose: 'Production-wired staging build probe debt',
        maintenanceCommitment: 'Weekly SLO check',
        exitCriteria: 'P95 latency below 120ms',
        upkeepCostMicroUsd: microUsd(2_000_000n),
      });

      const m7BaselineRes = await fetch(`${liveAddress}/api/self-rd/baselines`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${seeded.founderToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scopeRef: m7ScopeRef,
          baselineHash: m7BaselineHash,
          activeReleaseRef: 'release-base-1',
          idempotencyKey: 's2-m7-baseline-1',
        }),
      });
      expect(m7BaselineRes.status).toBe(201);

      const m7DiagRes = await fetch(`${liveAddress}/api/self-rd/diagnose`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${seeded.founderToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          idempotencyKey: 's2-m7-diag-1',
        }),
      });
      expect(m7DiagRes.status).toBe(201);
      const m7DiagJson = (await m7DiagRes.json()) as {
        readonly findings: ReadonlyArray<{
          readonly findingId: string;
          readonly evidenceRefs: readonly string[];
        }>;
      };
      expect(m7DiagJson.findings.length).toBeGreaterThanOrEqual(1);
      const findingId = m7DiagJson.findings[0]!.findingId;
      const findingEvidenceRefs = m7DiagJson.findings[0]!.evidenceRefs;

      const m7PropRes = await fetch(`${liveAddress}/api/self-rd/proposals`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${seeded.founderToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          findingId,
          title: 'Production-Wired M7 Staging Build Check',
          baseRelease: 'release-base-1',
          baselineHash: m7BaselineHash,
          scopeRef: m7ScopeRef,
          riskLevel: 'HIGH',
          evidenceRefs: findingEvidenceRefs,
          targetMetrics: { latencyP95Ms: 120 },
          costCapMicroUsd: '2000000',
          trafficCapBps: 1000,
          rollbackPlan: {
            previousReleaseRef: 'release-base-1',
            dataMigrationCompatible: true,
          },
          proposerPrincipalId: seeded.founderPrincipalId,
          implementerPrincipalId: worker.result.principalId,
          idempotencyKey: 's2-m7-prop-1',
        }),
      });
      expect(m7PropRes.status).toBe(201);
      const m7PropJson = (await m7PropRes.json()) as { readonly proposalId: string };

      const m7BuildRes = await fetch(
        `${liveAddress}/api/self-rd/proposals/${m7PropJson.proposalId}/build`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${workerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            clientRequestKey: `s2-m7-build-${randomUUID()}`,
            idempotencyKey: 's2-m7-build-exec-1',
          }),
        },
      );
      expect(m7BuildRes.status).toBe(200);
      const m7BuildJson = (await m7BuildRes.json()) as {
        readonly blocked: boolean;
        readonly buildReceipt: {
          readonly unifiedDiff: string;
          readonly sourceDigest: string;
          readonly dependenciesLockDigest: string;
          readonly sandboxImageDigest: string;
          readonly rdCostMicroUsd: string;
          readonly networkMode: string;
          readonly prodCredsPresent: boolean;
        };
      };
      expect(m7BuildJson.blocked).toBe(false);
      expect(m7BuildJson.buildReceipt.networkMode).toBe('none');
      expect(m7BuildJson.buildReceipt.prodCredsPresent).toBe(false);

      const m7VerifyRes = await fetch(
        `${liveAddress}/api/self-rd/proposals/${m7PropJson.proposalId}/verify`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${verifierToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            unifiedDiff: m7BuildJson.buildReceipt.unifiedDiff,
            sourceDigest: m7BuildJson.buildReceipt.sourceDigest,
            dependenciesLockDigest: m7BuildJson.buildReceipt.dependenciesLockDigest,
            sandboxImageDigest: m7BuildJson.buildReceipt.sandboxImageDigest,
            rdCostMicroUsd: m7BuildJson.buildReceipt.rdCostMicroUsd,
            ciCostMicroUsd: '500',
            idempotencyKey: 's2-m7-verify-exec-1',
          }),
        },
      );
      expect(m7VerifyRes.status).toBe(201);
      const m7VerifyJson = (await m7VerifyRes.json()) as {
        readonly attestation: {
          readonly verdict: string;
          readonly networkMode: string;
          readonly prodCredsPresent: boolean;
        };
      };
      expect(m7VerifyJson.attestation.verdict).toBe('PASS');
      expect(m7VerifyJson.attestation.networkMode).toBe('none');
      expect(m7VerifyJson.attestation.prodCredsPresent).toBe(false);
    });
  });
});
