import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  createTask,
  openEnvelope,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  compileManifest,
  installInitialOrgBlueprint,
  prepareHandoff,
  proposeBlueprint,
  registerServiceContract,
  reviewBlueprint,
  routeOrgRequest,
  transitionAgentLifecycle,
} from '../../packages/org/src/index.js';
import { companyId, microUsd, orgId, principalId } from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

describe('M2 Task 7: Control Plane M2 API, opc CLI & Founder Console v0.2', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-m2-console-dist-'));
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

  it('enforces Bearer auth, ignores forged actor/tenant headers & body IDs, validates micro-USD strings, and blocks cross-tenant M2 access with 404', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M2 HTTP Tenant A',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 5, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'm2-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M2 HTTP Tenant B',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 5, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'm2-boot-b',
      });

      // Seed Tenant B entities via @opc/org so Tenant A can attempt cross-tenant probes.
      const bpB = await installInitialOrgBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm2-bp-b',
      });
      const mediaB = bpB.result.orgs.media;
      const engB = bpB.result.orgs.engineering;

      const workerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        orgId: engB.id,
        kind: 'service',
        name: 'Worker-B',
        permissions: ['org.request.route', 'view.query', 'step.claim', 'step.result.submit'],
        issueApiToken: true,
        idempotencyKey: 'm2-worker-b',
      });
      const agentB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        orgId: mediaB.id,
        kind: 'agent',
        name: 'Agent-B',
        permissions: ['view.query', 'org.request.route'],
        idempotencyKey: 'm2-agent-b',
      });
      await registerServiceContract(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        orgId: engB.id,
        capabilityRef: 'b.secret.svc',
        version: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['summary'],
        costModel: { baseMicroUsd: '100' },
        maintenanceOwnerId: workerB.result.principalId,
        idempotencyKey: 'm2-svc-b',
      });
      const taskB = await createTask(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        orgId: mediaB.id,
        title: 'Tenant B Task',
        steps: [{ stepKey: 's1', title: 'S1' }],
        idempotencyKey: 'm2-task-b',
      });
      const routeB = await routeOrgRequest(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        taskId: taskB.result.taskId,
        sourceOrgId: mediaB.id,
        capabilityRef: 'b.secret.svc',
        purpose: 'secret_work',
        returnToOrgId: mediaB.id,
        returnToPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm2-route-b',
      });
      const handoffB = await prepareHandoff(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        taskId: taskB.result.taskId,
        newOwnerId: workerB.result.principalId,
        packageRef: 'pkg://b-secret',
        idempotencyKey: 'm2-handoff-b',
      });
      const blueprintB = await proposeBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        blueprintKey: 'b.agent',
        homeOrgId: mediaB.id,
        roleRef: 'role://b',
        missionRef: 'mission://b',
        gapRationale: 'Secret B rationale',
        costComparison: '0',
        requestedGrants: ['view.query'],
        allowedOperations: ['QueryAuthorizedView'],
        touchedDomains: ['media'],
        idempotencyKey: 'm2-hr-bp-b',
      });
      const reviewerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        orgId: bpB.result.orgs.hr.id,
        kind: 'human',
        name: 'Reviewer-B',
        permissions: ['agent.lifecycle.manage'],
        idempotencyKey: 'm2-rev-b',
      });
      await reviewBlueprint(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: reviewerB.result.principalId,
        blueprintId: blueprintB.result.blueprintId,
        decision: 'APPROVE',
        expectedStateVersion: 1,
        idempotencyKey: 'm2-hr-rev-b',
      });
      const compilerB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        orgId: engB.id,
        kind: 'service',
        name: 'Compiler-B',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        idempotencyKey: 'm2-comp-b',
      });
      const manifestB = await compileManifest(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: compilerB.result.principalId,
        blueprintId: blueprintB.result.blueprintId,
        idempotencyKey: 'm2-hr-comp-b',
      });

      const app = createOpcServer({ pool, bus });
      try {
        // 1. Unauthenticated requests -> 401 UNAUTHORIZED
        for (const [method, url, payload] of [
          ['GET', '/api/org/tree', undefined],
          ['POST', '/api/org/blueprint/install', { idempotencyKey: 'unauth-1' }],
          ['GET', '/api/org/services', undefined],
          ['GET', '/api/org/routes', undefined],
          ['GET', '/api/mailbox', undefined],
          ['GET', '/api/handoffs', undefined],
          ['GET', '/api/hr/blueprints', undefined],
          ['GET', '/api/hr/manifests', undefined],
          ['GET', `/api/hr/agents/${agentB.result.principalId}/retirement-check`, undefined],
        ] as const) {
          const res = await app.inject({
            method,
            url,
            ...(payload !== undefined ? { payload } : {}),
          });
          expect(res.statusCode, `${method} ${url}`).toBe(401);
          expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
        }

        // 2. Forged headers & body tenant/actor fields ignored on Company A blueprint install & tree read
        const installA = await app.inject({
          method: 'POST',
          url: '/api/org/blueprint/install',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
          payload: {
            companyId: companyB.companyId,
            actorPrincipalId: companyB.founderPrincipalId,
            idempotencyKey: 'forged-install-a',
          },
        });
        expect(installA.statusCode).toBe(200);
        expect(installA.json()).toMatchObject({
          companyId: companyA.companyId,
          rootOrgId: companyA.rootOrgId,
        });

        const treeA = await app.inject({
          method: 'GET',
          url: '/api/org/tree',
          headers: {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          },
        });
        expect(treeA.statusCode).toBe(200);
        expect(treeA.json()).toMatchObject({
          companyId: companyA.companyId,
          rootOrgId: companyA.rootOrgId,
        });

        // 3. Reject float micro-USD strings strictly with 400 VALIDATION_ERROR
        const floatCostRes = await app.inject({
          method: 'POST',
          url: '/api/org/direct-call-policies',
          headers: { authorization: `Bearer ${companyA.founderToken!}` },
          payload: {
            sourceOrgId: installA.json().orgs.media.id,
            targetOrgId: installA.json().orgs.engineering.id,
            capabilityRef: 'eng.run',
            policyVersion: 1,
            maxCostMicroUsd: '12.34',
            idempotencyKey: 'float-cost-reject',
          },
        });
        expect(floatCostRes.statusCode).toBe(400);
        expect(floatCostRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // 4. Cross-tenant resource operations with Tenant A token + forged headers -> 404 NOT_FOUND_OR_FORBIDDEN
        const forgedHeaders = {
          authorization: `Bearer ${companyA.founderToken!}`,
          'x-company-id': companyB.companyId,
          'x-principal-id': companyB.founderPrincipalId,
        };

        const crossChecks: Array<{
          method: 'GET' | 'POST';
          url: string;
          payload?: Record<string, unknown>;
        }> = [
          {
            method: 'POST',
            url: `/api/org/nodes/${mediaB.id}/reparent`,
            payload: {
              newParentOrgId: engB.id,
              expectedVersion: 1,
              idempotencyKey: 'cross-reparent',
            },
          },
          {
            method: 'POST',
            url: `/api/org/nodes/${mediaB.id}/status`,
            payload: {
              targetStatus: 'SUSPENDED',
              expectedVersion: 1,
              idempotencyKey: 'cross-org-status',
            },
          },
          {
            method: 'POST',
            url: `/api/org/routes/${routeB.result.orgRouteId}/recompute`,
            payload: { idempotencyKey: 'cross-route-recomp' },
          },
          {
            method: 'POST',
            url: `/api/org/routes/${routeB.result.orgRouteId}/release-result`,
            payload: {
              returnToOrgId: mediaB.id,
              purpose: 'secret_work',
              requestedScopes: ['summary'],
              resultPayload: { ok: true },
              idempotencyKey: 'cross-route-release',
            },
          },
          {
            method: 'POST',
            url: `/api/mailbox/${routeB.result.mailboxReceiptId!}/ack`,
            payload: { idempotencyKey: 'cross-mbox-ack' },
          },
          {
            method: 'POST',
            url: `/api/mailbox/${routeB.result.mailboxReceiptId!}/process`,
            payload: {
              decision: 'PROCESSED',
              resultRef: 'res://cross',
              idempotencyKey: 'cross-mbox-proc',
            },
          },
          {
            method: 'POST',
            url: `/api/handoffs/${handoffB.result.handoffId}/accept`,
            payload: { acceptanceRef: 'acc://cross', idempotencyKey: 'cross-h-acc' },
          },
          {
            method: 'POST',
            url: `/api/handoffs/${handoffB.result.handoffId}/commit`,
            payload: { idempotencyKey: 'cross-h-comm' },
          },
          {
            method: 'POST',
            url: `/api/hr/blueprints/${blueprintB.result.blueprintId}/review`,
            payload: {
              decision: 'APPROVE',
              expectedStateVersion: 1,
              idempotencyKey: 'cross-bp-rev',
            },
          },
          {
            method: 'POST',
            url: `/api/hr/blueprints/${blueprintB.result.blueprintId}/compile`,
            payload: { idempotencyKey: 'cross-bp-comp' },
          },
          {
            method: 'POST',
            url: `/api/hr/manifests/${manifestB.result.manifestId}/evaluate`,
            payload: {
              decision: 'PASS_TO_TRIAL',
              expectedStateVersion: 1,
              rubricRef: 'rubric://cross',
              idempotencyKey: 'cross-m-eval',
            },
          },
          {
            method: 'POST',
            url: `/api/hr/manifests/${manifestB.result.manifestId}/revoke`,
            payload: { idempotencyKey: 'cross-m-rev' },
          },
          {
            method: 'GET',
            url: `/api/hr/agents/${agentB.result.principalId}/retirement-check`,
          },
          {
            method: 'POST',
            url: `/api/hr/agents/${agentB.result.principalId}/lifecycle`,
            payload: { targetLifecycle: 'SUSPENDED', idempotencyKey: 'cross-agent-life' },
          },
        ];

        for (const req of crossChecks) {
          const res = await app.inject({
            method: req.method,
            url: req.url,
            headers: forgedHeaders,
            ...(req.payload !== undefined ? { payload: req.payload } : {}),
          });
          expect(res.statusCode, `${req.method} ${req.url}`).toBe(404);
          expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
        }
      } finally {
        await app.close();
      }
    });
  });

  it('executes M2 org tree, services, LCA routing, FT-10 release gate, FT-11 recompute, mailbox ack/process, and two-party handoffs over HTTP', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const boot = await bootstrapCompany(pool, {
        companyName: 'M2 Flow Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 6, maxRequests: 5, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'm2-flow-boot',
      });
      const founderToken = boot.founderToken!;

      const app = createOpcServer({ pool, bus });
      try {
        // 1. Install 6-dept blueprint with untrusted sourceSecrets/sourceGrants stripped
        const installRes = await app.inject({
          method: 'POST',
          url: '/api/org/blueprint/install',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'idempotency-key': 'http-bp-install',
          },
          payload: {
            sourceSecrets: { apiKey: 'sk-never-persist' },
            sourceGrants: ['company.bootstrap'],
          },
        });
        expect(installRes.statusCode).toBe(200);
        const installBody = installRes.json() as {
          rootOrgId: string;
          strippedSecretKeysCount: number;
          strippedSourceGrantsCount: number;
          orgs: {
            executive: { id: string; depth: number };
            media: { id: string; depth: number };
            engineering: { id: string; depth: number };
            hr: { id: string; depth: number };
            finance: { id: string; depth: number };
            audit: { id: string; depth: number };
          };
        };
        expect(installBody.strippedSecretKeysCount).toBe(1);
        expect(installBody.strippedSourceGrantsCount).toBe(1);

        const treeRes = await app.inject({
          method: 'GET',
          url: '/api/org/tree',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(treeRes.statusCode).toBe(200);
        expect((treeRes.json() as { nodes: unknown[] }).nodes).toHaveLength(6);

        // 2. Create child org Media-Video under Media, then reparent under Engineering
        const createNodeRes = await app.inject({
          method: 'POST',
          url: '/api/org/nodes',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            parentOrgId: installBody.orgs.media.id,
            name: 'Media-Video',
            mandate: 'Video transcoding and rendering',
            idempotencyKey: 'http-org-create-1',
          },
        });
        expect(createNodeRes.statusCode).toBe(201);
        const childOrg = createNodeRes.json() as { id: string; version: number; depth: number };
        expect(childOrg.depth).toBe(2);

        const reparentRes = await app.inject({
          method: 'POST',
          url: `/api/org/nodes/${childOrg.id}/reparent`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            newParentOrgId: installBody.orgs.engineering.id,
            expectedVersion: 1,
            idempotencyKey: 'http-org-reparent-1',
          },
        });
        expect(reparentRes.statusCode).toBe(200);
        expect(reparentRes.json()).toMatchObject({
          id: childOrg.id,
          parentOrgId: installBody.orgs.engineering.id,
          version: 2,
          depth: 2,
        });

        // Create target worker in Media-Video and source requester in HR
        const targetWorker = await createPrincipal(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          orgId: orgId(childOrg.id),
          kind: 'service',
          name: 'Video-Service',
          permissions: ['org.request.route', 'view.query', 'step.claim', 'step.result.submit'],
          issueApiToken: true,
          idempotencyKey: 'flow-target-worker',
        });
        const hrCaller = await createPrincipal(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          orgId: orgId(installBody.orgs.hr.id),
          kind: 'service',
          name: 'HR-Requester',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'flow-hr-caller',
        });

        // 3. Register service contract on Media-Video
        const svcRes = await app.inject({
          method: 'POST',
          url: '/api/org/services',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            orgId: childOrg.id,
            capabilityRef: 'video.transcode',
            version: 1,
            inputSchema: { type: 'object' },
            outputSchema: { type: 'object' },
            requiredGrants: ['org.request.route'],
            dataReturnScope: ['summary', 'duration_ms'],
            costModel: { baseMicroUsd: '100' },
            maintenanceOwnerId: targetWorker.result.principalId,
            idempotencyKey: 'http-svc-1',
          },
        });
        expect(svcRes.statusCode).toBe(201);

        const listSvcRes = await app.inject({
          method: 'GET',
          url: `/api/org/services?orgId=${childOrg.id}`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(listSvcRes.statusCode).toBe(200);
        expect((listSvcRes.json() as { services: unknown[] }).services).toHaveLength(1);

        // 4. Create task & route HR -> Media-Video via LCA (Executive)
        const taskRes = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            orgId: installBody.orgs.hr.id,
            title: 'Transcode onboarding clip',
            idempotencyKey: 'http-flow-task-1',
            steps: [
              {
                stepKey: 's1',
                title: 'Transcode',
                executionTier: 'T0',
                capabilityRef: 'text.dedupe_lines',
                input: { text: 'sample\nsample' },
              },
            ],
          },
        });
        expect(taskRes.statusCode).toBe(201);
        const createdTask = taskRes.json() as { taskId: string; version: number };

        // Direct call denied by default (403 FORBIDDEN)
        const deniedDirect = await app.inject({
          method: 'POST',
          url: '/api/org/route',
          headers: { authorization: `Bearer ${hrCaller.result.apiToken!}` },
          payload: {
            taskId: createdTask.taskId,
            sourceOrgId: installBody.orgs.hr.id,
            capabilityRef: 'video.transcode',
            purpose: 'onboarding_video',
            dataReturnScope: ['summary'],
            requestDirectCall: true,
            estimatedCostMicroUsd: '1000',
            idempotencyKey: 'http-route-direct-denied',
          },
        });
        expect(deniedDirect.statusCode).toBe(403);
        expect(deniedDirect.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // Standard LCA route succeeds (201)
        const routeRes = await app.inject({
          method: 'POST',
          url: '/api/org/route',
          headers: { authorization: `Bearer ${hrCaller.result.apiToken!}` },
          payload: {
            taskId: createdTask.taskId,
            sourceOrgId: installBody.orgs.hr.id,
            capabilityRef: 'video.transcode',
            purpose: 'onboarding_video',
            returnToOrgId: installBody.orgs.hr.id,
            returnToPrincipalId: hrCaller.result.principalId,
            dataReturnScope: ['summary'],
            idempotencyKey: 'http-route-1',
          },
        });
        expect(routeRes.statusCode).toBe(201);
        const routed = routeRes.json() as {
          orgRouteId: string;
          status: string;
          lcaOrgId: string;
          mailboxReceiptId: string;
          routeVersion: number;
        };
        expect(routed.status).toBe('ROUTED');
        expect(routed.lcaOrgId).toBe(installBody.rootOrgId);

        // 5. FT-11 Mid-flight reparent Media-Video under Media, then recompute route
        await app.inject({
          method: 'POST',
          url: `/api/org/nodes/${childOrg.id}/reparent`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            newParentOrgId: installBody.orgs.media.id,
            expectedVersion: 2,
            idempotencyKey: 'http-org-reparent-2',
          },
        });
        const recomputeRes = await app.inject({
          method: 'POST',
          url: `/api/org/routes/${routed.orgRouteId}/recompute`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { idempotencyKey: 'http-route-recomp-1' },
        });
        expect(recomputeRes.statusCode).toBe(200);
        const recomputed = recomputeRes.json() as {
          orgRouteId: string;
          status: string;
          routeVersion: number;
          hops: string[];
        };
        expect(recomputed.status).toBe('RECOMPUTED');
        expect(recomputed.routeVersion).toBe(2);
        expect(recomputed.hops).toContain(installBody.orgs.media.id);

        const listRoutesRes = await app.inject({
          method: 'GET',
          url: `/api/org/routes?taskId=${createdTask.taskId}`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(listRoutesRes.statusCode).toBe(200);
        expect((listRoutesRes.json() as { routes: unknown[] }).routes).toHaveLength(2);

        // 6. Mailbox inbox + ack + process as targetWorker
        const inboxRes = await app.inject({
          method: 'GET',
          url: '/api/mailbox',
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
        });
        expect(inboxRes.statusCode).toBe(200);
        const inboxMessages = (inboxRes.json() as { messages: Array<{ receiptId: string; state: string }> })
          .messages;
        expect(inboxMessages).toHaveLength(1);
        expect(inboxMessages[0]!.receiptId).toBe(routed.mailboxReceiptId);

        const ackRes = await app.inject({
          method: 'POST',
          url: `/api/mailbox/${routed.mailboxReceiptId}/ack`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: { idempotencyKey: 'http-mbox-ack-1' },
        });
        expect(ackRes.statusCode).toBe(200);
        expect(ackRes.json()).toMatchObject({ state: 'ACKNOWLEDGED', version: 2 });

        const procRes = await app.inject({
          method: 'POST',
          url: `/api/mailbox/${routed.mailboxReceiptId}/process`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: {
            decision: 'PROCESSED',
            resultRef: 'artifact://video/transcoded-v1',
            idempotencyKey: 'http-mbox-proc-1',
          },
        });
        expect(procRes.statusCode).toBe(200);
        expect(procRes.json()).toMatchObject({
          state: 'PROCESSED',
          resultRef: 'artifact://video/transcoded-v1',
        });

        // 7. FT-10 DataReleaseGate: restricted scope -> 403; valid scope -> 200 (task -> VERIFYING)
        // Move task to ACTIVE first so release transitions it to VERIFYING cleanly
        await app.inject({
          method: 'POST',
          url: `/api/tasks/${createdTask.taskId}/transition`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { targetStatus: 'READY', expectedVersion: 1, idempotencyKey: 'flow-ready' },
        });
        await app.inject({
          method: 'POST',
          url: `/api/tasks/${createdTask.taskId}/transition`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { targetStatus: 'ACTIVE', expectedVersion: 2, idempotencyKey: 'flow-active' },
        });

        const badReleaseRes = await app.inject({
          method: 'POST',
          url: `/api/org/routes/${recomputed.orgRouteId}/release-result`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: {
            returnToOrgId: installBody.orgs.hr.id,
            purpose: 'onboarding_video',
            requestedScopes: ['raw_secrets'],
            resultPayload: { secret: 'nope' },
            idempotencyKey: 'http-release-bad',
          },
        });
        expect(badReleaseRes.statusCode).toBe(403);
        expect(badReleaseRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        const goodReleaseRes = await app.inject({
          method: 'POST',
          url: `/api/org/routes/${recomputed.orgRouteId}/release-result`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: {
            returnToOrgId: installBody.orgs.hr.id,
            purpose: 'onboarding_video',
            requestedScopes: ['summary'],
            resultPayload: { summary: 'Done in 12s' },
            idempotencyKey: 'http-release-good',
          },
        });
        expect(goodReleaseRes.statusCode).toBe(200);
        expect(goodReleaseRes.json()).toMatchObject({
          status: 'RELEASED',
          taskStatus: 'VERIFYING',
          returnToPrincipalId: hrCaller.result.principalId,
          releasedScopes: ['summary'],
        });

        // 8. Two-party handoff: prepare -> accept (as targetWorker) -> commit
        const prepHandoffRes = await app.inject({
          method: 'POST',
          url: '/api/handoffs/prepare',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            taskId: createdTask.taskId,
            newOwnerId: targetWorker.result.principalId,
            packageRef: 'pkg://handoff-video-verify',
            idempotencyKey: 'http-hoff-prep',
          },
        });
        expect(prepHandoffRes.statusCode).toBe(201);
        const handoff = prepHandoffRes.json() as { handoffId: string; state: string };
        expect(handoff.state).toBe('PROPOSED');

        const accHandoffRes = await app.inject({
          method: 'POST',
          url: `/api/handoffs/${handoff.handoffId}/accept`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: {
            acceptanceRef: 'accept://video-service',
            idempotencyKey: 'http-hoff-acc',
          },
        });
        expect(accHandoffRes.statusCode).toBe(200);
        expect(accHandoffRes.json()).toMatchObject({ state: 'ACCEPTED' });

        const commitHandoffRes = await app.inject({
          method: 'POST',
          url: `/api/handoffs/${handoff.handoffId}/commit`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { idempotencyKey: 'http-hoff-commit' },
        });
        expect(commitHandoffRes.statusCode).toBe(200);
        expect(commitHandoffRes.json()).toMatchObject({
          state: 'TRANSFERRED',
          ownerPrincipalId: targetWorker.result.principalId,
        });

        const listHandoffsRes = await app.inject({
          method: 'GET',
          url: `/api/handoffs?taskId=${createdTask.taskId}`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(listHandoffsRes.statusCode).toBe(200);
        expect((listHandoffsRes.json() as { handoffs: unknown[] }).handoffs).toHaveLength(1);

        // 9. Cover remaining M2 HTTP endpoints: org status, direct-call-policy, mailbox send + ack by messageId, handoff reject, consumer subscribe/list/detach
        const scratchOrgRes = await app.inject({
          method: 'POST',
          url: '/api/org/nodes',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            parentOrgId: installBody.orgs.media.id,
            name: 'Media-Scratch',
            idempotencyKey: 'http-scratch-org',
          },
        });
        expect(scratchOrgRes.statusCode).toBe(201);
        const scratchOrg = scratchOrgRes.json() as { id: string; version: number };

        const suspendOrgRes = await app.inject({
          method: 'POST',
          url: `/api/org/nodes/${scratchOrg.id}/status`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            targetStatus: 'SUSPENDED',
            expectedVersion: scratchOrg.version,
            reason: 'http-status-drill',
            idempotencyKey: 'http-scratch-suspend',
          },
        });
        expect(suspendOrgRes.statusCode).toBe(200);
        expect(suspendOrgRes.json()).toMatchObject({ status: 'SUSPENDED', version: 2 });

        const dcpRes = await app.inject({
          method: 'POST',
          url: '/api/org/direct-call-policies',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            sourceOrgId: installBody.orgs.hr.id,
            targetOrgId: childOrg.id,
            capabilityRef: 'video.transcode',
            policyVersion: 1,
            maxCostMicroUsd: '50000',
            active: true,
            idempotencyKey: 'http-dcp-1',
          },
        });
        expect(dcpRes.statusCode).toBe(200);
        expect(dcpRes.json()).toMatchObject({ active: true, maxCostMicroUsd: '50000' });

        const task2Res = await app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            orgId: installBody.orgs.hr.id,
            title: 'Direct call + consumer task',
            idempotencyKey: 'http-flow-task-2',
            steps: [
              {
                stepKey: 's1',
                title: 'Direct',
                executionTier: 'T0',
                capabilityRef: 'text.dedupe_lines',
                input: { text: 'sample\nsample' },
              },
            ],
          },
        });
        expect(task2Res.statusCode).toBe(201);
        const task2 = task2Res.json() as { taskId: string };

        const directRouteRes = await app.inject({
          method: 'POST',
          url: '/api/org/route',
          headers: { authorization: `Bearer ${hrCaller.result.apiToken!}` },
          payload: {
            taskId: task2.taskId,
            sourceOrgId: installBody.orgs.hr.id,
            capabilityRef: 'video.transcode',
            purpose: 'direct_video',
            dataReturnScope: ['summary'],
            requestDirectCall: true,
            estimatedCostMicroUsd: '1000',
            idempotencyKey: 'http-route-direct-ok',
          },
        });
        expect(directRouteRes.statusCode).toBe(201);
        expect(directRouteRes.json()).toMatchObject({ status: 'ROUTED', directCallUsed: true });

        const sendMsgRes = await app.inject({
          method: 'POST',
          url: '/api/mailbox/send',
          headers: { authorization: `Bearer ${hrCaller.result.apiToken!}` },
          payload: {
            recipientId: targetWorker.result.principalId,
            taskId: task2.taskId,
            messageType: 'EVENT',
            payload: { note: 'direct ping' },
            idempotencyKey: 'http-mbox-send-1',
          },
        });
        expect(sendMsgRes.statusCode).toBe(201);
        const sentMsg = sendMsgRes.json() as { messageId: string };

        const ackByMsgIdRes = await app.inject({
          method: 'POST',
          url: `/api/mailbox/${sentMsg.messageId}/ack`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: { idKind: 'messageId', idempotencyKey: 'http-mbox-ack-msgid' },
        });
        expect(ackByMsgIdRes.statusCode).toBe(200);
        expect(ackByMsgIdRes.json()).toMatchObject({
          messageId: sentMsg.messageId,
          state: 'ACKNOWLEDGED',
        });

        const subRes = await app.inject({
          method: 'POST',
          url: '/api/consumers/subscribe',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            producerTaskId: createdTask.taskId,
            consumerTaskId: task2.taskId,
            idempotencyKey: 'http-sub-1',
          },
        });
        expect(subRes.statusCode).toBe(201);
        const sub = subRes.json() as { subscriptionId: string; state: string };

        const listConsumersRes = await app.inject({
          method: 'GET',
          url: `/api/consumers?producerTaskId=${createdTask.taskId}`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(listConsumersRes.statusCode).toBe(200);
        expect((listConsumersRes.json() as { subscriptions: unknown[] }).subscriptions).toHaveLength(1);

        const detachRes = await app.inject({
          method: 'POST',
          url: `/api/consumers/${sub.subscriptionId}/detach`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { idempotencyKey: 'http-detach-1' },
        });
        expect(detachRes.statusCode).toBe(200);
        expect(detachRes.json()).toMatchObject({ state: 'DETACHED', producerCanCancel: true });

        // Prepare + Reject handoff on task2
        const prepRejectHoff = await app.inject({
          method: 'POST',
          url: '/api/handoffs/prepare',
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            taskId: task2.taskId,
            newOwnerId: targetWorker.result.principalId,
            packageRef: 'pkg://reject-test',
            idempotencyKey: 'http-hoff-prep-reject',
          },
        });
        expect(prepRejectHoff.statusCode).toBe(201);
        const rejHoff = prepRejectHoff.json() as { handoffId: string };
        const rejectRes = await app.inject({
          method: 'POST',
          url: `/api/handoffs/${rejHoff.handoffId}/reject`,
          headers: { authorization: `Bearer ${targetWorker.result.apiToken!}` },
          payload: { reason: 'busy', idempotencyKey: 'http-hoff-reject' },
        });
        expect(rejectRes.statusCode).toBe(200);
        expect(rejectRes.json()).toMatchObject({ state: 'REJECTED' });
      } finally {
        await app.close();
      }
    });
  });

  it('executes HR blueprint/manifest pipeline over HTTP enforcing Evolution Firewall 403, 3-domain SoD 403, revoke, and 7-blocker retirement 409', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const boot = await bootstrapCompany(pool, {
        companyName: 'M2 HR HTTP Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 5, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'm2-hr-boot',
      });
      const founderToken = boot.founderToken!;
      const bp = await installInitialOrgBlueprint(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        idempotencyKey: 'm2-hr-org-bp',
      });
      const { media, engineering, hr, audit } = bp.result.orgs;

      const rootEnv = await openEnvelope(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        accountId: boot.budgetAccountId,
        label: 'HR Root Envelope',
        capMicroUsd: microUsd(5_000_000n),
        idempotencyKey: 'm2-hr-env',
      });

      const author = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: hr.id,
        kind: 'human',
        name: 'HR-Author',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm2-hr-author',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: hr.id,
        kind: 'human',
        name: 'HR-Reviewer',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm2-hr-reviewer',
      });
      const compiler = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: engineering.id,
        kind: 'service',
        name: 'HR-Compiler',
        permissions: [
          'agent.lifecycle.manage',
          'view.query',
          'task.create',
          'step.claim',
          'step.result.submit',
        ],
        issueApiToken: true,
        idempotencyKey: 'm2-hr-compiler',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: audit.id,
        kind: 'human',
        name: 'HR-Evaluator',
        permissions: ['agent.lifecycle.manage', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm2-hr-evaluator',
      });

      const app = createOpcServer({ pool, bus });
      try {
        // 1. Evolution Firewall blocks protected domain 'kernel' -> 403 FORBIDDEN
        const fwRes = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${author.result.apiToken!}` },
          payload: {
            blueprintKey: 'bad.kernel.mod',
            homeOrgId: media.id,
            roleRef: 'role://bad',
            missionRef: 'mission://bad',
            gapRationale: 'Attempt protected domain change',
            costComparison: '0',
            requestedGrants: ['view.query'],
            allowedOperations: ['QueryAuthorizedView'],
            touchedDomains: ['kernel'],
            idempotencyKey: 'http-bp-fw',
          },
        });
        expect(fwRes.statusCode).toBe(403);
        expect(fwRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // 2. Propose valid blueprint -> 201
        const propRes = await app.inject({
          method: 'POST',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${author.result.apiToken!}` },
          payload: {
            blueprintKey: 'media.writer',
            homeOrgId: media.id,
            roleRef: 'role://media/writer',
            missionRef: 'mission://media/write',
            gapRationale: 'Need dedicated media writer',
            costComparison: { estimatedMonthlyUsd: '10' },
            requestedGrants: ['view.query', 'task.create', 'step.claim'],
            allowedOperations: ['QueryAuthorizedView', 'CreateTask', 'ClaimStep'],
            touchedDomains: ['media'],
            trialBudgetCapMicroUsd: '500000',
            idempotencyKey: 'http-bp-ok',
          },
        });
        expect(propRes.statusCode).toBe(201);
        const createdBp = propRes.json() as { blueprintId: string; state: string };
        expect(createdBp.state).toBe('DRAFT');

        // 3. Review SoD: author self-review -> 403 SEPARATION_OF_DUTIES_VIOLATION; reviewer -> 200
        const selfRevRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${createdBp.blueprintId}/review`,
          headers: { authorization: `Bearer ${author.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            idempotencyKey: 'http-bp-self-rev',
          },
        });
        expect(selfRevRes.statusCode).toBe(403);
        expect(selfRevRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        const revRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${createdBp.blueprintId}/review`,
          headers: { authorization: `Bearer ${reviewer.result.apiToken!}` },
          payload: {
            decision: 'APPROVE',
            expectedStateVersion: 1,
            notes: 'Approved via HTTP',
            idempotencyKey: 'http-bp-rev-ok',
          },
        });
        expect(revRes.statusCode).toBe(200);
        expect(revRes.json()).toMatchObject({ state: 'APPROVED', stateVersion: 2 });

        // 4. Compile manifest -> 201
        const compRes = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${createdBp.blueprintId}/compile`,
          headers: { authorization: `Bearer ${compiler.result.apiToken!}` },
          payload: { idempotencyKey: 'http-bp-comp-ok' },
        });
        expect(compRes.statusCode).toBe(201);
        const compiled = compRes.json() as {
          manifestId: string;
          contentHash: string;
          state: string;
        };
        expect(compiled.state).toBe('COMPILED');
        expect(compiled.contentHash).toMatch(/^[0-9a-f]{64}$/);

        // 5. Evaluate SoD: compiler or author -> 403 SEPARATION_OF_DUTIES_VIOLATION; evaluator -> 200
        const selfEvalRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${compiler.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: 1,
            rubricRef: 'rubric://media-v1',
            idempotencyKey: 'http-m-self-eval',
          },
        });
        expect(selfEvalRes.statusCode).toBe(403);
        expect(selfEvalRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        const evalRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled.manifestId}/evaluate`,
          headers: { authorization: `Bearer ${evaluator.result.apiToken!}` },
          payload: {
            decision: 'PASS_TO_TRIAL',
            expectedStateVersion: 1,
            rubricRef: 'rubric://media-v1',
            summary: { score: 98 },
            idempotencyKey: 'http-m-eval-ok',
          },
        });
        expect(evalRes.statusCode).toBe(200);
        expect(evalRes.json()).toMatchObject({ state: 'TRIAL', stateVersion: 2 });

        // 6. Start trial instance -> 201
        const trialRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled.manifestId}/trial`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            agentName: 'Media-Writer-01',
            parentEnvelopeId: rootEnv.result.envelopeId,
            issueApiToken: true,
            idempotencyKey: 'http-m-trial-1',
          },
        });
        expect(trialRes.statusCode).toBe(201);
        const trialBody = trialRes.json() as {
          agentPrincipalId: string;
          agentLifecycle: string;
          trialBudgetCapMicroUsd: string;
        };
        expect(trialBody.agentLifecycle).toBe('CREATED');
        expect(trialBody.trialBudgetCapMicroUsd).toBe('500000');

        // 7. Activate 3-domain SoD: author/compiler/evaluator -> 403; founder (4th party) -> 200
        for (const [label, tok] of [
          ['author', author.result.apiToken!],
          ['compiler', compiler.result.apiToken!],
          ['evaluator', evaluator.result.apiToken!],
        ] as const) {
          const colludeRes = await app.inject({
            method: 'POST',
            url: `/api/hr/manifests/${compiled.manifestId}/activate`,
            headers: { authorization: `Bearer ${tok}` },
            payload: {
              expectedStateVersion: 2,
              idempotencyKey: `http-m-collude-${label}`,
            },
          });
          expect(colludeRes.statusCode, `activate collusion ${label}`).toBe(403);
          expect(colludeRes.json()).toMatchObject({
            error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
          });
        }

        const actRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled.manifestId}/activate`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            expectedStateVersion: 2,
            idempotencyKey: 'http-m-act-ok',
          },
        });
        expect(actRes.statusCode).toBe(200);
        expect(actRes.json()).toMatchObject({
          manifest: { state: 'ACTIVE', stateVersion: 3 },
          activatedAgentPrincipalIds: [trialBody.agentPrincipalId],
        });

        // 8. Retirement check + blocked RETIRED (409 with blockingCategories)
        const blockerTask = await createTask(bus, {
          companyId: boot.companyId,
          actorPrincipalId: principalId(trialBody.agentPrincipalId),
          orgId: media.id,
          title: 'Open obligation blocking retirement',
          steps: [
            {
              stepKey: 'work',
              title: 'Work',
            },
          ],
          idempotencyKey: 'http-blocker-task',
        });

        const checkRes = await app.inject({
          method: 'GET',
          url: `/api/hr/agents/${trialBody.agentPrincipalId}/retirement-check?unknownDependencies=1`,
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(checkRes.statusCode).toBe(200);
        expect(checkRes.json()).toMatchObject({
          ready: false,
          blockingCategories: ['openObligations', 'unknownDependencies'],
        });

        // Suspend agent first (version 2 -> 3)
        const suspendRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${trialBody.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            targetLifecycle: 'SUSPENDED',
            reason: 'prepare_retire',
            idempotencyKey: 'http-agent-suspend',
          },
        });
        expect(suspendRes.statusCode).toBe(200);
        expect(suspendRes.json()).toMatchObject({ agentLifecycle: 'SUSPENDED', active: false });

        // Blocked RETIRED returns 409 CONFLICT_CAS with blockingCategories details
        const blockedRetireRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${trialBody.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            targetLifecycle: 'RETIRED',
            unknownDependencies: 1,
            idempotencyKey: 'http-agent-retire-blocked',
          },
        });
        expect(blockedRetireRes.statusCode).toBe(409);
        expect(blockedRetireRes.json()).toMatchObject({
          error: {
            code: 'CONFLICT_CAS',
            details: {
              blocked: true,
              blockingCategories: ['openObligations', 'unknownDependencies'],
            },
          },
        });

        // Drain open task & retire cleanly
        await transitionTask(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          taskId: blockerTask.result.taskId,
          targetStatus: 'CANCELLED',
          expectedVersion: blockerTask.result.version,
          idempotencyKey: 'http-cancel-blocker-task',
        });

        const retireRes = await app.inject({
          method: 'POST',
          url: `/api/hr/agents/${trialBody.agentPrincipalId}/lifecycle`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: {
            targetLifecycle: 'RETIRED',
            reason: 'all_drained',
            idempotencyKey: 'http-agent-retire-ok',
          },
        });
        expect(retireRes.statusCode).toBe(200);
        expect(retireRes.json()).toMatchObject({ agentLifecycle: 'RETIRED', active: false });

        // Also check GET /api/hr/blueprints, GET /api/hr/manifests, and POST /api/hr/manifests/:id/revoke
        const listBpRes = await app.inject({
          method: 'GET',
          url: '/api/hr/blueprints',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(listBpRes.statusCode).toBe(200);
        expect((listBpRes.json() as { blueprints: unknown[] }).blueprints).toHaveLength(1);

        const listManifestRes = await app.inject({
          method: 'GET',
          url: '/api/hr/manifests',
          headers: { authorization: `Bearer ${founderToken}` },
        });
        expect(listManifestRes.statusCode).toBe(200);
        expect((listManifestRes.json() as { manifests: unknown[] }).manifests).toHaveLength(1);

        const deprecateRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled.manifestId}/deprecate`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { expectedStateVersion: 3, reason: 'retire_test', idempotencyKey: 'http-m-deprecate-ok' },
        });
        expect(deprecateRes.statusCode).toBe(200);
        expect(deprecateRes.json()).toMatchObject({ state: 'DEPRECATED', stateVersion: 4 });

        const retireManifestRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled.manifestId}/retire`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { expectedStateVersion: 4, reason: 'no_bindings', idempotencyKey: 'http-m-retire-ok' },
        });
        expect(retireManifestRes.statusCode).toBe(200);
        expect(retireManifestRes.json()).toMatchObject({ state: 'RETIRED', stateVersion: 5 });

        // Compile a second manifest version and revoke it cleanly
        const comp2Res = await app.inject({
          method: 'POST',
          url: `/api/hr/blueprints/${createdBp.blueprintId}/compile`,
          headers: { authorization: `Bearer ${compiler.result.apiToken!}` },
          payload: { idempotencyKey: 'http-bp-comp-2' },
        });
        expect(comp2Res.statusCode).toBe(201);
        const compiled2 = comp2Res.json() as { manifestId: string };

        const revokeRes = await app.inject({
          method: 'POST',
          url: `/api/hr/manifests/${compiled2.manifestId}/revoke`,
          headers: { authorization: `Bearer ${founderToken}` },
          payload: { reason: 'emergency_revoke', idempotencyKey: 'http-m-revoke-ok' },
        });
        expect(revokeRes.statusCode).toBe(200);
        expect(revokeRes.json()).toMatchObject({ manifest: { state: 'REVOKED' } });
      } finally {
        await app.close();
      }
    });
  });

  it('executes opc CLI M2 commands (org install-blueprint, org tree, org route, hr retire) cleanly', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const initRes = await runCli(
        [
          'init',
          '--name',
          'CLI M2 Corp',
          '--cap-micro-usd',
          '10000000',
          '--max-agents',
          '5',
          '--max-requests',
          '5',
          '--max-queued',
          '10',
          '--max-wait-ms',
          '5000',
          '--idempotency-key',
          'cli-m2-init',
        ],
        { pool },
      );
      expect(initRes.exitCode).toBe(0);
      const initData = JSON.parse(initRes.stdout) as {
        companyId: string;
        founderPrincipalId: string;
        founderToken: string;
      };
      const founderToken = initData.founderToken;

      const installCli = await runCli(
        ['org', 'install-blueprint', '--token', founderToken, '--idempotency-key', 'cli-bp-1'],
        { pool },
      );
      expect(installCli.exitCode).toBe(0);
      const installed = JSON.parse(installCli.stdout) as {
        orgs: {
          executive: { id: string };
          media: { id: string };
          engineering: { id: string };
        };
      };

      const treeCli = await runCli(['org', 'tree', '--token', founderToken], { pool });
      expect(treeCli.exitCode).toBe(0);
      const treeJson = JSON.parse(treeCli.stdout) as { nodes: Array<{ name: string }> };
      expect(treeJson.nodes).toHaveLength(6);

      const engWorker = await createPrincipal(bus, {
        companyId: companyId(initData.companyId),
        actorPrincipalId: principalId(initData.founderPrincipalId),
        orgId: orgId(installed.orgs.engineering.id),
        kind: 'service',
        name: 'Eng-Svc',
        permissions: ['org.request.route', 'view.query'],
        idempotencyKey: 'cli-eng-worker',
      });
      await registerServiceContract(bus, {
        companyId: companyId(initData.companyId),
        actorPrincipalId: principalId(initData.founderPrincipalId),
        orgId: orgId(installed.orgs.engineering.id),
        capabilityRef: 'eng.build',
        version: 1,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
        requiredGrants: ['org.request.route'],
        dataReturnScope: ['summary', 'metrics'],
        costModel: { baseMicroUsd: '100' },
        maintenanceOwnerId: engWorker.result.principalId,
        idempotencyKey: 'cli-eng-svc',
      });
      const cliTaskRes = await runCli(
        [
          'task',
          'create',
          '--token',
          founderToken,
          '--title',
          'CLI Route Task',
          '--step-key',
          'route-step',
          '--idempotency-key',
          'cli-route-task',
        ],
        { pool },
      );
      expect(cliTaskRes.exitCode).toBe(0);
      const cliTask = JSON.parse(cliTaskRes.stdout) as { taskId: string };

      const routeCli = await runCli(
        [
          'org',
          'route',
          '--token',
          founderToken,
          '--task-id',
          cliTask.taskId,
          '--source-org-id',
          installed.orgs.media.id,
          '--capability-ref',
          'eng.build',
          '--purpose',
          'build_widget',
          '--return-to-org-id',
          installed.orgs.media.id,
          '--return-to-principal-id',
          initData.founderPrincipalId,
          '--data-return-scope',
          'summary,metrics',
          '--idempotency-key',
          'cli-org-route-1',
        ],
        { pool },
      );
      expect(routeCli.exitCode).toBe(0);
      expect(JSON.parse(routeCli.stdout)).toMatchObject({
        status: 'ROUTED',
        lcaOrgId: installed.orgs.executive.id,
        dataReturnScope: ['summary', 'metrics'],
      });

      // Test `opc hr retire` blocked -> prints structured blockers on stderr; drained -> exitCode 0
      const retiringAgent = await createPrincipal(bus, {
        companyId: companyId(initData.companyId),
        actorPrincipalId: principalId(initData.founderPrincipalId),
        orgId: orgId(installed.orgs.media.id),
        kind: 'agent',
        name: 'CLI-Retire-Agent',
        permissions: ['task.create', 'view.query'],
        idempotencyKey: 'cli-retire-agent',
      });
      const openTask = await createTask(bus, {
        companyId: companyId(initData.companyId),
        actorPrincipalId: retiringAgent.result.principalId,
        orgId: orgId(installed.orgs.media.id),
        title: 'Blocker for CLI retire',
        steps: [
          {
            stepKey: 's1',
            title: 'Hold',
          },
        ],
        idempotencyKey: 'cli-blocker-task',
      });
      await transitionAgentLifecycle(bus, {
        companyId: companyId(initData.companyId),
        actorPrincipalId: principalId(initData.founderPrincipalId),
        agentPrincipalId: retiringAgent.result.principalId,
        targetLifecycle: 'SUSPENDED',
        idempotencyKey: 'cli-suspend-agent',
      });

      const blockedRetireCli = await runCli(
        [
          'hr',
          'retire',
          retiringAgent.result.principalId,
          '--token',
          founderToken,
          '--unknown-dependencies',
          '1',
          '--reason',
          'cli-retire-attempt',
          '--idempotency-key',
          'cli-retire-blocked',
        ],
        { pool },
      );
      expect(blockedRetireCli.exitCode).toBe(1);
      expect(JSON.parse(blockedRetireCli.stderr)).toMatchObject({
        error: {
          code: 'CONFLICT_CAS',
          details: {
            blocked: true,
            blockingCategories: ['openObligations', 'unknownDependencies'],
          },
        },
      });

      await transitionTask(bus, {
        companyId: companyId(initData.companyId),
        actorPrincipalId: principalId(initData.founderPrincipalId),
        taskId: openTask.result.taskId,
        targetStatus: 'CANCELLED',
        expectedVersion: openTask.result.version,
        idempotencyKey: 'cli-cancel-blocker',
      });

      const okRetireCli = await runCli(
        [
          'hr',
          'retire',
          '--agent-id',
          retiringAgent.result.principalId,
          '--token',
          founderToken,
          '--reason',
          'cli-drained',
          '--idempotency-key',
          'cli-retire-ok',
        ],
        { pool },
      );
      expect(okRetireCli.exitCode).toBe(0);
      expect(JSON.parse(okRetireCli.stdout)).toMatchObject({
        agentPrincipalId: retiringAgent.result.principalId,
        agentLifecycle: 'RETIRED',
        active: false,
      });
    });
  });

  it('serves self-contained Vite build of Founder Console v0.2 from tmpdir cleanly even without apps/console/dist', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const app = createOpcServer({ pool, bus, consoleDistDir: tempConsoleDistDir });
      try {
        expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
        const indexRes = await app.inject({ method: 'GET', url: '/' });
        expect(indexRes.statusCode).toBe(200);
        expect(indexRes.headers['content-type']).toContain('text/html');
        expect(indexRes.body).toContain('<div id="root"></div>');
        expect(indexRes.body).toContain('OPC OS — Founder Console');

        const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
        const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
        expect(jsAsset).toBeDefined();

        const jsRes = await app.inject({ method: 'GET', url: `/assets/${jsAsset!}` });
        expect(jsRes.statusCode).toBe(200);
        const jsText = await readFile(resolve(tempConsoleDistDir, 'assets', jsAsset!), 'utf8');
        expect(jsText).toContain('Organization & Services');
        expect(jsText).toContain('Routes & Handoffs');
        expect(jsText).toContain('HR & Lifecycle');
        expect(jsText).toContain('Control Overview');
      } finally {
        await app.close();
      }
    });
  });
});
