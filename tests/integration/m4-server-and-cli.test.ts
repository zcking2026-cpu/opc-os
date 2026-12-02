import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import { LocalArtifactStore } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  openEnvelope,
  prepareAction,
  registerArtifact,
  resolveBearerToken,
  stopCompany,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  FileExternalEpochAnchor,
  authorizeCustomerCommitment,
  createEphemeralPgRestoreTarget,
  createProduct,
  createProject,
  createVerifiedBackupSnapshot,
  observeOrderRef,
  publishInitiativePolicy,
  publishProductVersion,
  recordCommercialFact,
  registerCustomerRef,
  transitionProduct,
} from '../../packages/operations/src/index.js';
import { microUsd, type CompanyId } from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function countDeniedAudits(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

describe('M4 Task 7: Control Plane M4 API, opc CLI & Founder Console v1.0', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-m4-console-dist-'));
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

  it('enforces Bearer auth (401), strict .strict() Zod/query/signed-BigInt validation (400), unconfigured DR store guard (400), and cross-tenant isolation (404)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M4 Auth Tenant A',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm4-http-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M4 Auth Tenant B',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm4-http-boot-b',
      });

      const storeDir = await mkdtemp(join(tmpdir(), 'opc-m4-auth-art-'));
      try {
        const artifactStore = new LocalArtifactStore(storeDir);

        const projB = await createProject(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-proj',
          name: 'Tenant B Project',
          goalRef: 'goal:b',
          acceptanceRef: 'acc:b',
        });
        const prodB = await createProduct(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-prod',
          name: 'Tenant B Product',
          maintenanceRef: 'runbook:b',
        });
        await publishProductVersion(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-pv',
          productId: prodB.result.productId,
          releaseDecisionRef: 'rel:b',
          verificationRef: 'verif:b',
        });
        await transitionProduct(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-prod-op',
          productId: prodB.result.productId,
          targetState: 'OPERATING',
          expectedVersion: 1,
        });
        const custB = await registerCustomerRef(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-cust',
          provider: 'stripe',
          providerAccount: 'acct_b',
          externalKey: 'cus_b',
          displayName: 'Tenant B Customer',
          rightsRef: 'rights:b',
        });
        const ordB = await observeOrderRef(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-ord',
          customerId: custB.result.customerId,
          provider: 'stripe',
          providerAccount: 'acct_b',
          externalKey: 'ord_b',
          currency: 'USD',
          currencyExponent: 2,
        });
        const commB = await authorizeCustomerCommitment(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-comm',
          customerId: custB.result.customerId,
          orderId: ordB.result.orderId,
          productId: prodB.result.productId,
          productVersion: 1,
          scopeRef: 'scope:b',
          acceptanceRef: 'acc:b',
          authorizationRef: 'auth:b',
        });
        const factB = await recordCommercialFact(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-fact',
          provider: 'stripe',
          providerAccount: 'acct_b',
          eventKey: 'evt_b',
          kind: 'REVENUE',
          amountMinor: 10_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ordB.result.orderId,
          evidenceRef: 'stripe:b',
        });
        const t0 = new Date(Date.now() + 3_600_000).toISOString();
        const t1 = new Date(Date.now() + 7_200_000).toISOString();
        const missionB = await publishInitiativePolicy(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-mission',
          goalRef: 'goal:b',
          triggerRef: 'utc:b',
          budgetRef: companyB.budgetAccountId,
          approvalRef: 'appr:b',
          validFromIso: t0,
          validUntilIso: t1,
          anchorAtIso: t0,
          intervalSeconds: 3600,
          graceSeconds: 300,
          misfirePolicy: 'LATEST',
          maxPerWindow: 1,
          windowSeconds: 3600,
          cooldownSeconds: 300,
          maxDepth: 2,
        });
        const backupB = await createVerifiedBackupSnapshot(bus, artifactStore, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'm4-b-backup',
        });

        // Server built WITHOUT artifactStore first to verify DR guard
        const appNoStore = createOpcServer({ pool, bus });
        try {
          // 1. Missing Bearer token -> 401 UNAUTHORIZED across M4 routes
          const unauthRequests: Array<{
            method: 'GET' | 'POST' | 'PUT';
            url: string;
            payload?: Record<string, unknown>;
          }> = [
            { method: 'GET', url: '/api/business/projects' },
            { method: 'POST', url: '/api/business/projects', payload: {} },
            { method: 'GET', url: '/api/business/products' },
            { method: 'GET', url: '/api/business/commitments' },
            { method: 'GET', url: '/api/business/support-cases' },
            { method: 'GET', url: '/api/revenue/facts' },
            { method: 'POST', url: '/api/revenue/facts', payload: {} },
            { method: 'GET', url: '/api/revenue/summary' },
            { method: 'POST', url: '/api/revenue/attribution', payload: {} },
            { method: 'GET', url: '/api/proactive/missions' },
            { method: 'POST', url: '/api/proactive/policies', payload: {} },
            { method: 'GET', url: '/api/attention/inbox' },
            { method: 'PUT', url: '/api/attention/preferences', payload: { silencedPriorities: [] } },
            { method: 'POST', url: '/api/replay/run', payload: {} },
            { method: 'GET', url: '/api/dr/backups' },
            { method: 'POST', url: '/api/dr/backups', payload: { idempotencyKey: 'no-auth' } },
            { method: 'POST', url: '/api/dr/drill', payload: {} },
            { method: 'GET', url: '/api/dr/drills' },
            { method: 'POST', url: '/api/dr/gc-plan', payload: {} },
          ];
          for (const req of unauthRequests) {
            const res = await appNoStore.inject({
              method: req.method,
              url: req.url,
              ...(req.payload !== undefined ? { payload: req.payload } : {}),
            });
            expect(res.statusCode, `${req.method} ${req.url} without auth`).toBe(401);
            expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
          }

          const founderHeadersA = { authorization: `Bearer ${companyA.founderToken!}` };

          // 2. Malformed UUID params -> 400 VALIDATION_ERROR
          for (const [method, url, payload] of [
            ['POST', '/api/business/projects/bad-uuid/transition', { targetState: 'ACTIVE', expectedVersion: 1, idempotencyKey: 'u1' }],
            ['POST', '/api/business/products/bad-uuid/versions', { releaseDecisionRef: 'r', verificationRef: 'v', idempotencyKey: 'u2' }],
            ['POST', '/api/business/commitments/bad-uuid/fulfillments', { evidenceRef: 'e', scopePartRef: 'p', idempotencyKey: 'u3' }],
            ['POST', '/api/business/fulfillments/bad-uuid/accept', { verdict: 'ACCEPTED', evidenceRef: 'e', idempotencyKey: 'u4' }],
            ['POST', '/api/revenue/facts/bad-uuid/reconcile', { status: 'MATCHED', evidenceRef: 'e', idempotencyKey: 'u5' }],
            ['POST', '/api/proactive/missions/bad-uuid/scan', { idempotencyKey: 'u6' }],
            ['POST', '/api/attention/items/bad-uuid/state', { targetState: 'READ', expectedVersion: 1, idempotencyKey: 'u7' }],
          ] as const) {
            const res = await appNoStore.inject({
              method,
              url,
              headers: founderHeadersA,
              payload,
            });
            expect(res.statusCode, `${method} ${url}`).toBe(400);
            expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
          }

          // 3. Strict .strict() unknown fields & strict positiveIntQuerySchema query limits -> 400 VALIDATION_ERROR
          const strictExtraBody = await appNoStore.inject({
            method: 'POST',
            url: '/api/business/projects',
            headers: founderHeadersA,
            payload: {
              name: 'Strict Project',
              goalRef: 'g',
              acceptanceRef: 'a',
              extraSneakyField: true,
              idempotencyKey: 'strict-proj-1',
            },
          });
          expect(strictExtraBody.statusCode).toBe(400);
          expect(strictExtraBody.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

          for (const badGetUrl of [
            '/api/business/projects?unknownQuery=1',
            '/api/business/projects?limit=1e2',
            '/api/business/projects?limit=10.0',
            '/api/business/projects?limit=%2B10',
            '/api/business/projects?limit=0',
            '/api/business/projects?limit=1001',
            '/api/business/products?limit=0',
            '/api/business/commitments?limit=1e2',
            '/api/business/support-cases?limit=1001',
            '/api/revenue/facts?limit=1e2',
            '/api/proactive/missions?limit=0',
            '/api/attention/inbox?limit=10.5',
            '/api/dr/backups?limit=1001',
            '/api/dr/drills?limit=0',
          ]) {
            const res = await appNoStore.inject({
              method: 'GET',
              url: badGetUrl,
              headers: founderHeadersA,
            });
            expect(res.statusCode, `GET ${badGetUrl}`).toBe(400);
            expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
          }

          // 4. Strict SIGNED_BIGINT_INPUT_SCHEMA checks
          for (const badMinor of [12.34, '12.34', '+100', '1e3', '9223372036854775808', 'abc']) {
            const res = await appNoStore.inject({
              method: 'POST',
              url: '/api/revenue/facts',
              headers: founderHeadersA,
              payload: {
                provider: 'stripe',
                providerAccount: 'acct_a',
                eventKey: `bad-minor-${String(badMinor)}`,
                kind: 'REVENUE',
                amountMinor: badMinor,
                currency: 'USD',
                currencyExponent: 2,
                evidenceRef: 'stripe:bad',
                idempotencyKey: `bad-minor-idem-${String(badMinor)}`,
              },
            });
            expect(res.statusCode, `badMinor=${String(badMinor)}`).toBe(400);
            expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
          }

          // Missing idempotencyKey on mutating route -> 400 VALIDATION_ERROR
          const missingIdem = await appNoStore.inject({
            method: 'POST',
            url: '/api/business/projects',
            headers: founderHeadersA,
            payload: {
              name: 'No Idem',
              goalRef: 'g',
              acceptanceRef: 'a',
            },
          });
          expect(missingIdem.statusCode).toBe(400);
          expect(missingIdem.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

          // 5. Unconfigured LocalArtifactStore -> 400 VALIDATION_ERROR on /api/dr/backups & /api/dr/drill, while /api/dr/gc-plan succeeds!
          const noStoreBackup = await appNoStore.inject({
            method: 'POST',
            url: '/api/dr/backups',
            headers: founderHeadersA,
            payload: { idempotencyKey: 'no-store-bkp' },
          });
          expect(noStoreBackup.statusCode).toBe(400);
          expect(noStoreBackup.json()).toMatchObject({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'LocalArtifactStore is not configured on this server for DR operations',
            },
          });

          const noStoreDrill = await appNoStore.inject({
            method: 'POST',
            url: '/api/dr/drill',
            headers: founderHeadersA,
            payload: {
              backupSnapshotId: backupB.result.snapshotId,
              externalAnchorEpoch: 1,
              reconciliationInventoryRef: 'inv:no-store',
              idempotencyKey: 'no-store-drill',
            },
          });
          expect(noStoreDrill.statusCode).toBe(400);
          expect(noStoreDrill.json()).toMatchObject({
            error: {
              code: 'VALIDATION_ERROR',
              message: 'LocalArtifactStore is not configured on this server for DR operations',
            },
          });

          const noStoreGc = await appNoStore.inject({
            method: 'POST',
            url: '/api/dr/gc-plan',
            headers: founderHeadersA,
            payload: {},
          });
          expect(noStoreGc.statusCode).toBe(200);
          expect(noStoreGc.json()).toMatchObject({ readOnly: true });

          // 6. Cross-tenant isolation with forged headers -> 404 NOT_FOUND_OR_FORBIDDEN
          const forgedHeaders = {
            authorization: `Bearer ${companyA.founderToken!}`,
            'x-company-id': companyB.companyId,
            'x-principal-id': companyB.founderPrincipalId,
          };
          for (const [method, url, payload] of [
            [
              'POST',
              `/api/business/projects/${projB.result.projectId}/transition`,
              { targetState: 'ACTIVE', expectedVersion: 1, idempotencyKey: 'x-proj' },
            ],
            [
              'POST',
              `/api/business/products/${prodB.result.productId}/transition`,
              { targetState: 'SALES_PAUSED', expectedVersion: 2, idempotencyKey: 'x-prod' },
            ],
            [
              'POST',
              `/api/business/commitments/${commB.result.commitmentId}/transition`,
              { targetState: 'CANCELLED', expectedVersion: 1, idempotencyKey: 'x-comm' },
            ],
            [
              'POST',
              `/api/revenue/facts/${factB.result.fact.factId}/reconcile`,
              { status: 'MATCHED', evidenceRef: 'x:rec', idempotencyKey: 'x-fact' },
            ],
            [
              'POST',
              `/api/proactive/missions/${missionB.result.head.missionId}/scan`,
              { idempotencyKey: 'x-mission' },
            ],
            [
              'POST',
              '/api/dr/drill',
              {
                backupSnapshotId: backupB.result.snapshotId,
                externalAnchorEpoch: 1,
                reconciliationInventoryRef: 'x:inv',
                idempotencyKey: 'x-dr',
              },
            ],
          ] as const) {
            // Note: /api/dr/drill is checked against appWithStore below for cross-tenant
            if (url === '/api/dr/drill') continue;
            const res = await appNoStore.inject({
              method,
              url,
              headers: forgedHeaders,
              payload,
            });
            expect(res.statusCode, `cross-tenant ${method} ${url}`).toBe(404);
            expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
          }
        } finally {
          await appNoStore.close();
        }

        const appWithStore = createOpcServer({ pool, bus, artifactStore });
        try {
          const crossDrill = await appWithStore.inject({
            method: 'POST',
            url: '/api/dr/drill',
            headers: {
              authorization: `Bearer ${companyA.founderToken!}`,
              'x-company-id': companyB.companyId,
            },
            payload: {
              backupSnapshotId: backupB.result.snapshotId,
              externalAnchorEpoch: 1,
              reconciliationInventoryRef: 'x:inv',
              idempotencyKey: 'x-dr-store',
            },
          });
          expect(crossDrill.statusCode).toBe(404);
          expect(crossDrill.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
        } finally {
          await appWithStore.close();
        }
      } finally {
        await rm(storeDir, { recursive: true, force: true });
      }
    });
  });

  it('executes HTTP Commercial Ops, Five-State Revenue Separation, Anti-Agent Guard, Read-Only Attribution & Safe Product Exit', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'M4 Commercial HTTP Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm4-comm-http-boot',
      });
      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        kind: 'agent',
        name: 'Sales & Delivery Agent',
        permissions: [
          'org.request.route',
          'step.verify',
          'view.query',
          'capability.publish',
          'action.reconcile',
        ],
        issueApiToken: true,
        idempotencyKey: 'm4-comm-agent',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        kind: 'human',
        name: 'Independent Auditor',
        permissions: ['step.verify', 'action.reconcile', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm4-comm-reviewer',
      });

      const founderHeaders = { authorization: `Bearer ${seeded.founderToken!}` };
      const agentHeaders = { authorization: `Bearer ${agent.result.apiToken!}` };
      const reviewerHeaders = { authorization: `Bearer ${reviewer.result.apiToken!}` };

      const app = createOpcServer({ pool, bus });
      try {
        // 1. Project lifecycle
        const projRes = await app.inject({
          method: 'POST',
          url: '/api/business/projects',
          headers: agentHeaders,
          payload: {
            name: 'Enterprise Rollout',
            goalRef: 'goal:rollout',
            acceptanceRef: 'acc:rollout',
            idempotencyKey: 'http-proj-1',
          },
        });
        expect(projRes.statusCode).toBe(201);
        const proj = projRes.json() as { projectId: string; version: number };

        const projActiveRes = await app.inject({
          method: 'POST',
          url: `/api/business/projects/${proj.projectId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'ACTIVE',
            expectedVersion: proj.version,
            idempotencyKey: 'http-proj-active',
          },
        });
        expect(projActiveRes.statusCode).toBe(200);

        const listProjRes = await app.inject({
          method: 'GET',
          url: '/api/business/projects?state=ACTIVE',
          headers: founderHeaders,
        });
        expect(listProjRes.statusCode).toBe(200);
        expect((listProjRes.json() as { projects: unknown[] }).projects).toHaveLength(1);

        // 2. Product + Version + OPERATING
        const prodRes = await app.inject({
          method: 'POST',
          url: '/api/business/products',
          headers: founderHeaders,
          payload: {
            name: 'Core AI Ops',
            maintenanceRef: 'runbook:core-v1',
            idempotencyKey: 'http-prod-1',
          },
        });
        expect(prodRes.statusCode).toBe(201);
        const prod = prodRes.json() as { productId: string; version: number };

        const pvRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod.productId}/versions`,
          headers: founderHeaders,
          payload: {
            releaseDecisionRef: 'rel:core-1',
            verificationRef: 'verif:core-1',
            idempotencyKey: 'http-pv-1',
          },
        });
        expect(pvRes.statusCode).toBe(201);

        const prodOpRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod.productId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'OPERATING',
            expectedVersion: prod.version,
            idempotencyKey: 'http-prod-op',
          },
        });
        expect(prodOpRes.statusCode).toBe(200);

        // 3. Customer & Order
        const custRes = await app.inject({
          method: 'POST',
          url: '/api/business/customers',
          headers: founderHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            externalKey: 'cus_http_1',
            displayName: 'Global Buyer',
            rightsRef: 'rights:global',
            idempotencyKey: 'http-cust-1',
          },
        });
        expect(custRes.statusCode).toBe(201);
        const cust = custRes.json() as { customerId: string };

        const ordRes = await app.inject({
          method: 'POST',
          url: '/api/business/orders',
          headers: founderHeaders,
          payload: {
            customerId: cust.customerId,
            provider: 'stripe',
            providerAccount: 'acct_main',
            externalKey: 'ord_http_1',
            currency: 'USD',
            currencyExponent: 2,
            idempotencyKey: 'http-ord-1',
          },
        });
        expect(ordRes.statusCode).toBe(201);
        const ord = ordRes.json() as { orderId: string };

        // 4. Agent CANNOT forge customer commitments (403 FORBIDDEN)
        const agentCommDeny = await app.inject({
          method: 'POST',
          url: '/api/business/commitments',
          headers: agentHeaders,
          payload: {
            customerId: cust.customerId,
            orderId: ord.orderId,
            productId: prod.productId,
            productVersion: 1,
            scopeRef: 'scope:forged',
            acceptanceRef: 'acc:forged',
            authorizationRef: 'auth:forged',
            idempotencyKey: 'http-comm-agent-deny',
          },
        });
        expect(agentCommDeny.statusCode).toBe(403);

        // Founder authorizes commitment with 2 scope parts
        const commRes = await app.inject({
          method: 'POST',
          url: '/api/business/commitments',
          headers: founderHeaders,
          payload: {
            customerId: cust.customerId,
            orderId: ord.orderId,
            productId: prod.productId,
            productVersion: 1,
            scopeRef: 'scope:deliverable',
            requiredScopeParts: ['part-a', 'part-b'],
            acceptanceRef: 'acc:deliverable',
            authorizationRef: 'auth:founder-1',
            idempotencyKey: 'http-comm-1',
          },
        });
        expect(commRes.statusCode).toBe(201);
        const comm = commRes.json() as { commitmentId: string; version: number };

        // Agent delivers part-a; self-accept blocked 403 SEPARATION_OF_DUTIES_VIOLATION
        const fulARes = await app.inject({
          method: 'POST',
          url: `/api/business/commitments/${comm.commitmentId}/fulfillments`,
          headers: agentHeaders,
          payload: {
            evidenceRef: 'git:sha-part-a',
            scopePartRef: 'part-a',
            idempotencyKey: 'http-ful-a',
          },
        });
        expect(fulARes.statusCode).toBe(201);
        const fulA = fulARes.json() as { fulfillmentId: string };

        const selfAcceptRes = await app.inject({
          method: 'POST',
          url: `/api/business/fulfillments/${fulA.fulfillmentId}/accept`,
          headers: agentHeaders,
          payload: {
            commitmentId: comm.commitmentId,
            verdict: 'ACCEPTED',
            evidenceRef: 'self:no',
            idempotencyKey: 'http-self-acc',
          },
        });
        expect(selfAcceptRes.statusCode).toBe(403);
        expect(selfAcceptRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        const accARes = await app.inject({
          method: 'POST',
          url: `/api/business/fulfillments/${fulA.fulfillmentId}/accept`,
          headers: reviewerHeaders,
          payload: {
            commitmentId: comm.commitmentId,
            verdict: 'ACCEPTED',
            evidenceRef: 'qa:part-a-ok',
            idempotencyKey: 'http-acc-a',
          },
        });
        expect(accARes.statusCode).toBe(201);

        const fulBRes = await app.inject({
          method: 'POST',
          url: `/api/business/commitments/${comm.commitmentId}/fulfillments`,
          headers: agentHeaders,
          payload: {
            evidenceRef: 'git:sha-part-b',
            scopePartRef: 'part-b',
            idempotencyKey: 'http-ful-b',
          },
        });
        expect(fulBRes.statusCode).toBe(201);
        const fulB = fulBRes.json() as { fulfillmentId: string };

        const accBRes = await app.inject({
          method: 'POST',
          url: `/api/business/fulfillments/${fulB.fulfillmentId}/accept`,
          headers: reviewerHeaders,
          payload: {
            commitmentId: comm.commitmentId,
            verdict: 'ACCEPTED',
            evidenceRef: 'qa:part-b-ok',
            idempotencyKey: 'http-acc-b',
          },
        });
        expect(accBRes.statusCode).toBe(201);

        const commFulfilledRes = await app.inject({
          method: 'POST',
          url: `/api/business/commitments/${comm.commitmentId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'FULFILLED',
            expectedVersion: comm.version,
            idempotencyKey: 'http-comm-fulfill',
          },
        });
        expect(commFulfilledRes.statusCode).toBe(200);
        expect(commFulfilledRes.json()).toMatchObject({ state: 'FULFILLED' });

        // 5. Second commitment + Support case blocks product exit until transferred & closed
        const comm2Res = await app.inject({
          method: 'POST',
          url: '/api/business/commitments',
          headers: founderHeaders,
          payload: {
            customerId: cust.customerId,
            orderId: ord.orderId,
            productId: prod.productId,
            productVersion: 1,
            scopeRef: 'scope:support-sla',
            acceptanceRef: 'acc:sla',
            authorizationRef: 'auth:founder-2',
            idempotencyKey: 'http-comm-2',
          },
        });
        expect(comm2Res.statusCode).toBe(201);
        const comm2 = comm2Res.json() as { commitmentId: string; version: number };

        const caseRes = await app.inject({
          method: 'POST',
          url: '/api/business/support-cases',
          headers: agentHeaders,
          payload: {
            customerId: cust.customerId,
            commitmentId: comm2.commitmentId,
            summary: 'Migration guidance request',
            idempotencyKey: 'http-case-1',
          },
        });
        expect(caseRes.statusCode).toBe(201);
        const supCase = caseRes.json() as { caseId: string; version: number };

        // Pause & move product to RETIRING
        const pausedRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod.productId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'SALES_PAUSED',
            expectedVersion: 2,
            idempotencyKey: 'http-prod-pause',
          },
        });
        expect(pausedRes.statusCode).toBe(200);
        const retiringRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod.productId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'RETIRING',
            expectedVersion: 3,
            idempotencyKey: 'http-prod-retiring',
          },
        });
        expect(retiringRes.statusCode).toBe(200);

        // Cannot retire while comm2 is OPEN and supCase is OPEN
        const blockedRetireRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod.productId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'RETIRED',
            expectedVersion: 4,
            idempotencyKey: 'http-prod-retire-fail',
          },
        });
        expect(blockedRetireRes.statusCode).toBe(409);

        // Successor product + commitment for transfer
        const prod2Res = await app.inject({
          method: 'POST',
          url: '/api/business/products',
          headers: founderHeaders,
          payload: {
            name: 'Core AI Ops v2',
            maintenanceRef: 'runbook:core-v2',
            idempotencyKey: 'http-prod-2',
          },
        });
        expect(prod2Res.statusCode).toBe(201);
        const prod2 = prod2Res.json() as { productId: string };
        const pv2Res = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod2.productId}/versions`,
          headers: founderHeaders,
          payload: {
            releaseDecisionRef: 'rel:v2',
            verificationRef: 'verif:v2',
            idempotencyKey: 'http-pv-2',
          },
        });
        expect(pv2Res.statusCode).toBe(201);
        const prod2OpRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod2.productId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'OPERATING',
            expectedVersion: 1,
            idempotencyKey: 'http-prod2-op',
          },
        });
        expect(prod2OpRes.statusCode).toBe(200);
        const commSuccRes = await app.inject({
          method: 'POST',
          url: '/api/business/commitments',
          headers: founderHeaders,
          payload: {
            customerId: cust.customerId,
            orderId: ord.orderId,
            productId: prod2.productId,
            productVersion: 1,
            scopeRef: 'scope:migrated-sla',
            acceptanceRef: 'acc:v2',
            authorizationRef: 'auth:founder-3',
            idempotencyKey: 'http-comm-succ',
          },
        });
        expect(commSuccRes.statusCode).toBe(201);
        const commSucc = commSuccRes.json() as { commitmentId: string };

        // Transfer comm2 & close support case
        const transferRes = await app.inject({
          method: 'POST',
          url: `/api/business/commitments/${comm2.commitmentId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'TRANSFERRED',
            expectedVersion: comm2.version,
            successorCommitmentId: commSucc.commitmentId,
            transferEvidenceRef: 'contract:migration-001',
            idempotencyKey: 'http-comm2-transfer',
          },
        });
        expect(transferRes.statusCode).toBe(200);
        const invRes = await app.inject({
          method: 'POST',
          url: `/api/business/support-cases/${supCase.caseId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'INVESTIGATING',
            expectedVersion: 1,
            idempotencyKey: 'http-case-inv',
          },
        });
        expect(invRes.statusCode).toBe(200);
        const resRes = await app.inject({
          method: 'POST',
          url: `/api/business/support-cases/${supCase.caseId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'RESOLVED',
            expectedVersion: 2,
            idempotencyKey: 'http-case-res',
          },
        });
        expect(resRes.statusCode).toBe(200);
        const closeRes = await app.inject({
          method: 'POST',
          url: `/api/business/support-cases/${supCase.caseId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'CLOSED',
            expectedVersion: 3,
            idempotencyKey: 'http-case-close',
          },
        });
        expect(closeRes.statusCode).toBe(200);

        const listCasesRes = await app.inject({
          method: 'GET',
          url: '/api/business/support-cases?state=CLOSED',
          headers: founderHeaders,
        });
        expect(listCasesRes.statusCode).toBe(200);
        expect((listCasesRes.json() as { supportCases: unknown[] }).supportCases).toHaveLength(1);

        const retiredRes = await app.inject({
          method: 'POST',
          url: `/api/business/products/${prod.productId}/transition`,
          headers: founderHeaders,
          payload: {
            targetState: 'RETIRED',
            expectedVersion: 4,
            idempotencyKey: 'http-prod-retire-ok',
          },
        });
        expect(retiredRes.statusCode).toBe(200);
        expect(retiredRes.json()).toMatchObject({ state: 'RETIRED' });

        // 6. Five-State Revenue + Anti-Self-Reporting + Correction + Reconcile
        const estRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/estimates',
          headers: agentHeaders,
          payload: {
            provider: 'internal',
            providerAccount: 'pipeline',
            eventKey: 'est-http-1',
            amountMinor: '500000',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            evidenceRef: 'crm:opp-1',
            idempotencyKey: 'http-rev-est',
          },
        });
        expect(estRes.statusCode).toBe(201);

        // Agent attempting authoritative REVENUE blocked 403 + durable DENY audit
        const denyCountBeforeRev = await countDeniedAudits(pool, seeded.companyId);
        const agentRevDeny = await app.inject({
          method: 'POST',
          url: '/api/revenue/facts',
          headers: agentHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            eventKey: 'agent-forged-rev',
            kind: 'REVENUE',
            amountMinor: '999999',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            evidenceRef: 'agent:claim',
            idempotencyKey: 'http-rev-agent-deny',
          },
        });
        expect(agentRevDeny.statusCode).toBe(403);
        expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyCountBeforeRev);

        // Founder records ORDER, REVENUE, CASH_IN, REFUND, and negative CORRECTION (-10000 on REVENUE)
        const orderFactRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/facts',
          headers: founderHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            eventKey: 'evt-http-order',
            kind: 'ORDER',
            amountMinor: '120000',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            evidenceRef: 'stripe:ord_http_1',
            idempotencyKey: 'http-fact-order',
          },
        });
        expect(orderFactRes.statusCode).toBe(201);

        const revFactRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/facts',
          headers: founderHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            eventKey: 'evt-http-rev',
            kind: 'REVENUE',
            amountMinor: '100000',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            evidenceRef: 'stripe:inv_http_1',
            idempotencyKey: 'http-fact-rev',
          },
        });
        expect(revFactRes.statusCode).toBe(201);
        const revFact = revFactRes.json() as { fact: { factId: string } };

        const corrRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/facts',
          headers: founderHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            eventKey: 'evt-http-rev-corr',
            kind: 'CORRECTION',
            amountMinor: '-10000',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            correctsId: revFact.fact.factId,
            targetKind: 'REVENUE',
            evidenceRef: 'stripe:cn_http_1',
            idempotencyKey: 'http-fact-corr',
          },
        });
        expect(corrRes.statusCode).toBe(201);
        const cashInRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/facts',
          headers: founderHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            eventKey: 'evt-http-cashin',
            kind: 'CASH_IN',
            amountMinor: '80000',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            evidenceRef: 'stripe:ch_http_1',
            idempotencyKey: 'http-fact-cashin',
          },
        });
        expect(cashInRes.statusCode).toBe(201);
        const refundRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/facts',
          headers: founderHeaders,
          payload: {
            provider: 'stripe',
            providerAccount: 'acct_main',
            eventKey: 'evt-http-refund',
            kind: 'REFUND',
            amountMinor: '5000',
            currency: 'USD',
            currencyExponent: 2,
            orderId: ord.orderId,
            evidenceRef: 'stripe:re_http_1',
            idempotencyKey: 'http-fact-refund',
          },
        });
        expect(refundRes.statusCode).toBe(201);

        // Reconcile REVENUE fact independently
        const recRes = await app.inject({
          method: 'POST',
          url: `/api/revenue/facts/${revFact.fact.factId}/reconcile`,
          headers: reviewerHeaders,
          payload: {
            status: 'MATCHED',
            evidenceRef: 'bank:stmt-1',
            idempotencyKey: 'http-rec-1',
          },
        });
        expect(recRes.statusCode).toBe(201);

        const factsListRes = await app.inject({
          method: 'GET',
          url: '/api/revenue/facts?currency=USD',
          headers: founderHeaders,
        });
        expect(factsListRes.statusCode).toBe(200);
        expect((factsListRes.json() as { facts: unknown[] }).facts.length).toBeGreaterThanOrEqual(6);

        const summaryRes = await app.inject({
          method: 'GET',
          url: '/api/revenue/summary?currency=USD&filterToCurrency=1',
          headers: founderHeaders,
        });
        expect(summaryRes.statusCode).toBe(200);
        expect(summaryRes.json()).toMatchObject({
          currencies: [
            {
              currency: 'USD',
              currencyExponent: 2,
              estimatedMinor: '500000',
              contractedMinor: '120000',
              settledMinor: '90000',
              receivedMinor: '80000',
              refundMinor: '5000',
              availableCashMinor: '75000',
            },
          ],
          reconciliationCounts: {
            matched: 1,
          },
        });

        // 7. Read-Only Performance Attribution (ZERO DB writes!)
        const seqBeforeAttr = (
          await pool.query<{ readonly event_seq: string }>(
            'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
            [seeded.companyId],
          )
        ).rows[0]!.event_seq;
        const receiptsBeforeAttr = (
          await pool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
            [seeded.companyId],
          )
        ).rows[0]!.cnt;

        const attrRes = await app.inject({
          method: 'POST',
          url: '/api/revenue/attribution',
          headers: founderHeaders,
          payload: {
            costToAllocateMinor: '-10',
            allocationWeights: [
              { consumerId: 'prod-b', weight: '1' },
              { consumerId: 'prod-a', weight: '1' },
              { consumerId: 'prod-c', weight: '1' },
            ],
            humanMinutes: 30,
          },
        });
        expect(attrRes.statusCode).toBe(200);
        expect(attrRes.json()).toMatchObject({
          readOnly: true,
          canMutateAuthority: false,
          costAllocation: {
            amountMinor: '-10',
            suspenseMinor: '0',
            allocations: [
              { consumerId: 'prod-a', allocatedMinor: '-4' },
              { consumerId: 'prod-b', allocatedMinor: '-3' },
              { consumerId: 'prod-c', allocatedMinor: '-3' },
            ],
          },
        });

        const seqAfterAttr = (
          await pool.query<{ readonly event_seq: string }>(
            'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
            [seeded.companyId],
          )
        ).rows[0]!.event_seq;
        const receiptsAfterAttr = (
          await pool.query<{ readonly cnt: string }>(
            'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
            [seeded.companyId],
          )
        ).rows[0]!.cnt;
        expect(seqAfterAttr).toBe(seqBeforeAttr);
        expect(receiptsAfterAttr).toBe(receiptsBeforeAttr);
      } finally {
        await app.close();
      }
    });
  });

  it('executes HTTP Bounded UTC Proactive Work, Founder Attention Router, Replay Debugger, recovery_epoch DR + Rearm, CLI (HTTP & direct-DB), and Console v1.0', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'opc-m4-ctrl-art-'));
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(storeDir);

        const seeded = await bootstrapCompany(pool, {
          companyName: 'M4 Full Control Plane Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
          idempotencyKey: 'm4-full-boot',
        });
        const agent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          kind: 'agent',
          name: 'M4 Ops Agent',
          permissions: [
            'task.create',
            'task.transition',
            'step.claim',
            'step.result.submit',
            'action.prepare',
            'org.request.route',
            'view.query',
          ],
          issueApiToken: true,
          idempotencyKey: 'm4-full-agent',
        });

        // Create a real approval & artifact to prove sent != read != acknowledged != approved and GC/DR
        const env = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm4-full-env',
          accountId: seeded.budgetAccountId,
          label: 'M4 Env',
          capMicroUsd: microUsd(2_000_000n),
        });
        const task1 = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'm4-full-task',
          title: 'M4 Action & Artifact Task',
          envelopeId: env.result.envelopeId,
          steps: [{ stepKey: 's1', title: 'Step 1', executionTier: 'T2' }],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: task1.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'm4-full-task-ready',
        });
        const claim = await claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          stepId: task1.result.steps[0]!.stepId,
          leaseTtlMs: 60_000,
          idempotencyKey: 'm4-full-claim',
        });
        const prep = await prepareAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          taskId: task1.result.taskId,
          stepId: task1.result.steps[0]!.stepId,
          runId: claim.result.runId,
          capabilityRef: 'stripe.payout',
          businessKey: 'payout-m4-1',
          params: { amountMinor: 1000 },
          requiresApproval: true,
          idempotencyKey: 'm4-full-prep',
        });
        const approvalIdVal = prep.result.approvalId!;

        // Write & register an orphan artifact (no live refs)
        const storedOrphan = await artifactStore.writeContent({
          companyId: seeded.companyId,
          logicalId: 'staging/orphan',
          bytes: 'orphan-artifact-content',
        });
        const regArt = await registerArtifact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: task1.result.taskId,
          logicalId: 'staging/orphan',
          contentHash: storedOrphan.contentHash,
          storageRef: storedOrphan.storageRef,
          byteLength: BigInt(storedOrphan.byteLength),
          idempotencyKey: 'm4-full-art',
        });

        const app = createOpcServer({
          pool,
          bus,
          artifactStore,
          drDeps: {
            epochAnchor: new FileExternalEpochAnchor(join(storeDir, 'dr-anchors')),
            createRestoreTarget: async ({ drillId }) =>
              await createEphemeralPgRestoreTarget({
                sourcePool: pool,
                migrationsDir: REPO_MIGRATIONS_DIR,
                label: `m4http_${drillId.slice(0, 6)}`,
              }),
            migrationsDir: REPO_MIGRATIONS_DIR,
          },
          consoleDistDir: tempConsoleDistDir,
        });
        const founderHeaders = { authorization: `Bearer ${seeded.founderToken!}` };
        const agentHeaders = { authorization: `Bearer ${agent.result.apiToken!}` };

        try {
          const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

          // --- A. Proactive Work & Attention Router via HTTP ---
          const hourMs = 3_600_000;
          const anchorMs = Math.ceil(Date.now() / hourMs) * hourMs + 2 * hourMs;
          const t0Iso = new Date(anchorMs).toISOString();
          const t5Iso = new Date(anchorMs + 5 * hourMs).toISOString();
          const validUntilIso = new Date(anchorMs + 10 * hourMs).toISOString();

          const polRes = await app.inject({
            method: 'POST',
            url: '/api/proactive/policies',
            headers: founderHeaders,
            payload: {
              goalRef: 'goal:proactive-http',
              triggerRef: 'utc:hourly',
              budgetRef: env.result.envelopeId,
              approvalRef: 'appr:pro-http',
              validFromIso: t0Iso,
              validUntilIso,
              anchorAtIso: t0Iso,
              intervalSeconds: 3600,
              graceSeconds: 600,
              misfirePolicy: 'LATEST',
              maxPerWindow: 1,
              windowSeconds: 7200,
              cooldownSeconds: 1800,
              maxDepth: 2,
              idempotencyKey: 'http-pro-pol',
            },
          });
          expect(polRes.statusCode).toBe(201);
          const pol = polRes.json() as { head: { missionId: string; version: number } };

          const toggleRes = await app.inject({
            method: 'POST',
            url: `/api/proactive/missions/${pol.head.missionId}/toggle`,
            headers: founderHeaders,
            payload: {
              expectedVersion: pol.head.version,
              enabled: true,
              watermarkIso: t0Iso,
              idempotencyKey: 'http-pro-toggle',
            },
          });
          expect(toggleRes.statusCode).toBe(200);

          // Scan via HTTP after 5h outage -> at most 1 slot, skippedCount = 4
          const scanRes = await app.inject({
            method: 'POST',
            url: `/api/proactive/missions/${pol.head.missionId}/scan`,
            headers: founderHeaders,
            payload: {
              nowIso: t5Iso,
              idempotencyKey: 'http-pro-scan-5h',
            },
          });
          expect(scanRes.statusCode).toBe(200);
          const scanData = scanRes.json() as {
            outcome: string;
            skippedCount: number;
            occurrence: { occurrenceKey: string };
          };
          expect(scanData.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');
          expect(scanData.skippedCount).toBe(4);

          const bindRes = await app.inject({
            method: 'POST',
            url: `/api/proactive/missions/${pol.head.missionId}/bind-task`,
            headers: founderHeaders,
            payload: {
              occurrenceKey: scanData.occurrence.occurrenceKey,
              approvalRef: 'appr:bind-http-1',
              title: 'Approved Proactive Task',
              idempotencyKey: 'http-pro-bind',
            },
          });
          expect(bindRes.statusCode).toBe(201);

          // Event-driven proactive occurrence bound to verified opc.outbox_event
          const outboxEvt = await pool.query<{ readonly id: string }>(
            `SELECT id FROM opc.outbox_event WHERE company_id = $1 ORDER BY stream_sequence ASC LIMIT 1`,
            [seeded.companyId],
          );
          expect(outboxEvt.rows.length).toBe(1);
          const evtRes = await app.inject({
            method: 'POST',
            url: `/api/proactive/missions/${pol.head.missionId}/events`,
            headers: founderHeaders,
            payload: {
              eventId: outboxEvt.rows[0]!.id,
              nowIso: new Date(anchorMs + 5 * hourMs + 1000).toISOString(),
              idempotencyKey: 'http-pro-event-1',
            },
          });
          expect(evtRes.statusCode).toBe(201);
          expect(evtRes.json()).toMatchObject({ outcome: 'SUPPRESSED_RATE' });

          // Attention: agent P0 blocked 403 + durable DENY audit; silencing P0 blocked 403 + durable DENY audit; silencing P3 works
          const denyCountBeforeP0 = await countDeniedAudits(pool, seeded.companyId);
          const agentP0Res = await app.inject({
            method: 'POST',
            url: '/api/attention/items',
            headers: agentHeaders,
            payload: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'gov_alert',
              priority: 'P0',
              dedupKey: 'agent-forged-p0',
              title: 'Agent P0 Forgery',
              paramsHash: sha256Hex('forged-p0'),
              idempotencyKey: 'http-agent-p0-deny',
            },
          });
          expect(agentP0Res.statusCode).toBe(403);
          expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyCountBeforeP0);

          const denyCountBeforeSilenceP0 = await countDeniedAudits(pool, seeded.companyId);
          const silenceP0Res = await app.inject({
            method: 'PUT',
            url: '/api/attention/preferences',
            headers: founderHeaders,
            payload: {
              silencedPriorities: ['P0'],
              idempotencyKey: 'http-silence-p0-deny',
            },
          });
          expect(silenceP0Res.statusCode).toBe(403);
          expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(
            denyCountBeforeSilenceP0,
          );

          const silenceP3Res = await app.inject({
            method: 'PUT',
            url: '/api/attention/preferences',
            headers: founderHeaders,
            payload: {
              silencedPriorities: ['P3'],
              digestBatchWindowSeconds: 600,
              idempotencyKey: 'http-silence-p3',
            },
          });
          expect(silenceP3Res.statusCode).toBe(200);

          const deadline1 = new Date(Date.now() + 3_600_000).toISOString();
          const deadline2 = new Date(Date.now() + 7_200_000).toISOString();
          const item1Res = await app.inject({
            method: 'POST',
            url: '/api/attention/items',
            headers: agentHeaders,
            payload: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'approvals',
              priority: 'P1',
              decisionRef: approvalIdVal,
              paramsHash: prep.result.paramsHash,
              dedupKey: `appr:${approvalIdVal}`,
              title: 'Approve Payout #1',
              deadlineIso: deadline1,
              idempotencyKey: 'http-attn-1',
            },
          });
          expect(item1Res.statusCode).toBe(201);
          const item1 = item1Res.json() as { item: { itemId: string; version: number } };

          const item2Res = await app.inject({
            method: 'POST',
            url: '/api/attention/items',
            headers: agentHeaders,
            payload: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'approvals',
              priority: 'P1',
              decisionRef: 'appr-2',
              paramsHash: sha256Hex('appr-2-params'),
              dedupKey: 'appr:2',
              title: 'Approve Payout #2',
              deadlineIso: deadline2,
              idempotencyKey: 'http-attn-2',
            },
          });
          expect(item2Res.statusCode).toBe(201);
          const p3ItemRes = await app.inject({
            method: 'POST',
            url: '/api/attention/items',
            headers: agentHeaders,
            payload: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'noise',
              priority: 'P3',
              dedupKey: 'noise:1',
              title: 'Silenced Noise',
              paramsHash: sha256Hex('noise-1'),
              idempotencyKey: 'http-attn-p3',
            },
          });
          expect(p3ItemRes.statusCode).toBe(201);
          const p0ItemRes = await app.inject({
            method: 'POST',
            url: '/api/attention/items',
            headers: founderHeaders,
            payload: {
              recipientPrincipalId: seeded.founderPrincipalId,
              category: 'governance',
              priority: 'P0',
              decisionRef: 'gov:stop',
              dedupKey: 'gov:stop',
              title: 'Critical P0 Alert',
              paramsHash: sha256Hex('gov-stop'),
              idempotencyKey: 'http-attn-p0',
            },
          });
          expect(p0ItemRes.statusCode).toBe(201);

          // Mark READ & ACKNOWLEDGED -> approval MUST remain PENDING!
          const readRes = await app.inject({
            method: 'POST',
            url: `/api/attention/items/${item1.item.itemId}/state`,
            headers: founderHeaders,
            payload: {
              targetState: 'READ',
              expectedVersion: item1.item.version,
              idempotencyKey: 'http-attn-read',
            },
          });
          expect(readRes.statusCode).toBe(200);

          const apprStatus = await pool.query<{ readonly status: string }>(
            'SELECT status FROM opc.approval WHERE company_id = $1 AND id = $2',
            [seeded.companyId, approvalIdVal],
          );
          expect(apprStatus.rows[0]?.status).toBe('PENDING');

          // Reconcile / approve pending so we can run clean replay & DR
          await approveAction(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            approvalId: approvalIdVal,
            expectedParamsHash: prep.result.paramsHash,
            idempotencyKey: 'm4-full-appr',
          });

          // --- B. Replay Debugger & DR Backup-Restore + Rearm via HTTP ---
          const inspectRes = await app.inject({
            method: 'POST',
            url: '/api/replay/run',
            headers: founderHeaders,
            payload: { mode: 'INSPECT' },
          });
          expect(inspectRes.statusCode).toBe(200);
          const inspectData = inspectRes.json() as {
            valid: boolean;
            zeroProductionWritesVerified: boolean;
            commercialPromotionAllowed: boolean;
            observedCalls: unknown[];
          };
          expect(inspectData.valid).toBe(true);
          expect(inspectData.zeroProductionWritesVerified).toBe(true);
          expect(inspectData.commercialPromotionAllowed).toBe(false);

          const forbiddenReplayMode = await app.inject({
            method: 'POST',
            url: '/api/replay/run',
            headers: founderHeaders,
            payload: { mode: 'AUTHORIZED_PRODUCTION' },
          });
          expect(forbiddenReplayMode.statusCode).toBe(403);

          const bkpRes = await app.inject({
            method: 'POST',
            url: '/api/dr/backups',
            headers: founderHeaders,
            payload: { idempotencyKey: 'http-dr-bkp-1' },
          });
          expect(bkpRes.statusCode).toBe(201);
          const bkp = bkpRes.json() as { snapshotId: string };

          const listBkpRes = await app.inject({
            method: 'GET',
            url: '/api/dr/backups',
            headers: founderHeaders,
          });
          expect(listBkpRes.statusCode).toBe(200);
          expect((listBkpRes.json() as { backups: Array<{ snapshotId: string }> }).backups).toEqual(
            expect.arrayContaining([expect.objectContaining({ snapshotId: bkp.snapshotId })]),
          );

          // Stop company before DR drill
          await stopCompany(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'http-dr-stop',
            reason: 'Pre-DR stop',
          });

          const drillRes = await app.inject({
            method: 'POST',
            url: '/api/dr/drill',
            headers: founderHeaders,
            payload: {
              backupSnapshotId: bkp.snapshotId,
              externalAnchorEpoch: 3,
              reconciliationInventoryRef: 'dr:http-inv-1',
              approvalRef: 'appr:dr-http-1',
              idempotencyKey: 'http-dr-drill-1',
            },
          });
          expect(drillRes.statusCode).toBe(201);
          const drill = drillRes.json() as {
            verdict: string;
            stopEpochAfterDrill: number;
            newRecoveryEpoch: number;
          };
          expect(drill.verdict).toBe('REARM_CANDIDATE');
          expect(drill.newRecoveryEpoch).toBe(4);

          // Agent token was fenced by DR drill!
          expect(await resolveBearerToken(pool, agent.result.apiToken!)).toBeNull();

          // Rearm rejects stale expectedRecoveryEpoch (409), succeeds with exact CAS + reconciliationInventoryRef
          const staleRearm = await app.inject({
            method: 'POST',
            url: '/api/company/rearm',
            headers: founderHeaders,
            payload: {
              expectedStopEpoch: drill.stopEpochAfterDrill,
              expectedRecoveryEpoch: 2,
              approvalRef: 'appr:rearm-http',
              reconciliationInventoryRef: 'dr:http-inv-1',
              idempotencyKey: 'http-rearm-stale-rec',
            },
          });
          expect(staleRearm.statusCode).toBe(409);

          const validRearm = await app.inject({
            method: 'POST',
            url: '/api/company/rearm',
            headers: founderHeaders,
            payload: {
              expectedStopEpoch: drill.stopEpochAfterDrill,
              expectedRecoveryEpoch: drill.newRecoveryEpoch,
              approvalRef: 'appr:rearm-http',
              reconciliationInventoryRef: 'dr:http-inv-1',
              idempotencyKey: 'http-rearm-valid-rec',
            },
          });
          expect(validRearm.statusCode).toBe(200);
          expect(validRearm.json()).toMatchObject({
            stopped: false,
            recoveryEpoch: drill.newRecoveryEpoch + 1,
            reconciliationInventoryRef: 'dr:http-inv-1',
          });

          // --- C. CLI M4 Commands in BOTH HTTP (--server-url) & Direct-DB modes ---
          const founderToken = seeded.founderToken!;
          const cliCommands: Array<{ args: string[]; expectMatch: Record<string, unknown> }> = [
            { args: ['business', 'projects'], expectMatch: { projects: expect.any(Array) } },
            { args: ['business', 'products'], expectMatch: { products: expect.any(Array) } },
            { args: ['business', 'commitments'], expectMatch: { commitments: expect.any(Array) } },
            { args: ['business', 'revenue', '--currency', 'USD'], expectMatch: { currencies: expect.any(Array) } },
            { args: ['proactive', 'missions'], expectMatch: { missions: expect.any(Array) } },
            { args: ['proactive', 'inbox'], expectMatch: { stopProjectionState: 'UNKNOWN_OR_PENDING', silencedCount: 1 } },
            { args: ['replay', 'run', '--mode', 'INSPECT', '--limit', '50'], expectMatch: { valid: true, zeroProductionWritesVerified: true } },
            { args: ['dr', 'drills'], expectMatch: { drills: expect.any(Array) } },
            { args: ['dr', 'gc'], expectMatch: { readOnly: true } },
          ];

          for (const { args, expectMatch } of cliCommands) {
            const httpRes = await runCli(
              [...args, '--server-url', baseUrl, '--token', founderToken],
              { pool },
            );
            expect(httpRes.exitCode, `HTTP CLI ${args.join(' ')}: ${httpRes.stderr}`).toBe(0);
            expect(JSON.parse(httpRes.stdout)).toMatchObject(expectMatch);

            const dbRes = await runCli([...args, '--token', founderToken], { pool });
            expect(dbRes.exitCode, `DB CLI ${args.join(' ')}: ${dbRes.stderr}`).toBe(0);
            expect(JSON.parse(dbRes.stdout)).toMatchObject(expectMatch);
          }

          // CLI proactive scan + dr backup in HTTP & Direct-DB modes
          const t6Iso = new Date(anchorMs + 6 * hourMs).toISOString();
          const cliScanHttp = await runCli(
            [
              'proactive',
              'scan',
              '--mission-id',
              pol.head.missionId,
              '--now-iso',
              t6Iso,
              '--idempotency-key',
              'cli-scan-http',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliScanHttp.exitCode, cliScanHttp.stderr).toBe(0);
          expect(JSON.parse(cliScanHttp.stdout)).toMatchObject({ outcome: 'SUPPRESSED_RATE' });

          const t7Iso = new Date(anchorMs + 7 * hourMs).toISOString();
          const cliScanDb = await runCli(
            [
              'proactive',
              'scan',
              '--mission-id',
              pol.head.missionId,
              '--now-iso',
              t7Iso,
              '--idempotency-key',
              'cli-scan-db',
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliScanDb.exitCode, cliScanDb.stderr).toBe(0);
          expect(JSON.parse(cliScanDb.stdout)).toMatchObject({ outcome: 'PROPOSAL_CANDIDATE_ONLY' });

          const cliBackupHttp = await runCli(
            [
              'dr',
              'backup',
              '--idempotency-key',
              'cli-bkp-http',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliBackupHttp.exitCode, cliBackupHttp.stderr).toBe(0);
          expect(JSON.parse(cliBackupHttp.stdout)).toMatchObject({ artifactCount: 1 });

          const cliBackupDb = await runCli(
            [
              'dr',
              'backup',
              '--artifact-dir',
              storeDir,
              '--idempotency-key',
              'cli-bkp-db',
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliBackupDb.exitCode, cliBackupDb.stderr).toBe(0);
          const cliDbBkp = JSON.parse(cliBackupDb.stdout) as {
            snapshotId: string;
            artifactCount: number;
            recoveryEpochAtBackup: number;
          };
          expect(cliDbBkp.artifactCount).toBe(1);

          // GC plan blocks backup-dependent artifact (STR-01)
          const cliGcDb = await runCli(
            ['dr', 'gc', '--artifact-dir', storeDir, '--token', founderToken],
            { pool },
          );
          expect(cliGcDb.exitCode, cliGcDb.stderr).toBe(0);
          const gcParsed = JSON.parse(cliGcDb.stdout) as {
            candidates: Array<{ artifactVersionId: string; decision: string }>;
          };
          expect(gcParsed.candidates.find((c) => c.artifactVersionId === regArt.result.artifactId)?.decision).toBe(
            'BLOCKED',
          );

          // CLI opc dr drill & opc rearm (--expected-recovery-epoch + --reconciliation-inventory-ref) in HTTP mode
          await stopCompany(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'cli-dr-stop-http',
            reason: 'Pre CLI HTTP DR drill',
          });

          const cliDrillHttp = await runCli(
            [
              'dr',
              'drill',
              '--backup-snapshot-id',
              cliDbBkp.snapshotId,
              '--external-anchor-epoch',
              String(cliDbBkp.recoveryEpochAtBackup),
              '--reconciliation-inventory-ref',
              'dr:cli-http-inv',
              '--approval-ref',
              'appr:cli-dr-http',
              '--idempotency-key',
              'cli-drill-http',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliDrillHttp.exitCode, cliDrillHttp.stderr).toBe(0);
          const drillHttpParsed = JSON.parse(cliDrillHttp.stdout) as {
            verdict: string;
            stopEpochAfterDrill: number;
            newRecoveryEpoch: number;
          };
          expect(drillHttpParsed.verdict).toBe('REARM_CANDIDATE');
          expect(drillHttpParsed.newRecoveryEpoch).toBe(cliDbBkp.recoveryEpochAtBackup + 1);

          const cliRearmHttpStale = await runCli(
            [
              'rearm',
              '--expected-stop-epoch',
              String(drillHttpParsed.stopEpochAfterDrill),
              '--expected-recovery-epoch',
              String(drillHttpParsed.newRecoveryEpoch - 1),
              '--approval-ref',
              'appr:cli-rearm-http',
              '--reconciliation-inventory-ref',
              'dr:cli-http-inv',
              '--idempotency-key',
              'cli-rearm-http-stale',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliRearmHttpStale.exitCode).toBe(1);
          expect(JSON.parse(cliRearmHttpStale.stderr)).toMatchObject({
            error: { code: 'CONFLICT_CAS' },
          });

          const cliRearmHttpValid = await runCli(
            [
              'rearm',
              '--expected-stop-epoch',
              String(drillHttpParsed.stopEpochAfterDrill),
              '--expected-recovery-epoch',
              String(drillHttpParsed.newRecoveryEpoch),
              '--approval-ref',
              'appr:cli-rearm-http',
              '--reconciliation-inventory-ref',
              'dr:cli-http-inv',
              '--reason',
              'CLI HTTP recovery complete',
              '--idempotency-key',
              'cli-rearm-http-valid',
              '--server-url',
              baseUrl,
              '--token',
              founderToken,
            ],
            { pool },
          );
          expect(cliRearmHttpValid.exitCode, cliRearmHttpValid.stderr).toBe(0);
          expect(JSON.parse(cliRearmHttpValid.stdout)).toMatchObject({
            stopped: false,
            recoveryEpoch: drillHttpParsed.newRecoveryEpoch + 1,
            reconciliationInventoryRef: 'dr:cli-http-inv',
          });

          // M4 CLI validation & auth error cases
          const cliErrorCases: Array<{ args: string[]; expectedCode: string }> = [
            { args: ['business', 'unknown', '--token', founderToken], expectedCode: 'VALIDATION_ERROR' },
            { args: ['proactive', 'unknown', '--token', founderToken], expectedCode: 'VALIDATION_ERROR' },
            { args: ['replay', 'unknown', '--token', founderToken], expectedCode: 'VALIDATION_ERROR' },
            { args: ['dr', 'unknown', '--token', founderToken], expectedCode: 'VALIDATION_ERROR' },
            {
              args: ['proactive', 'scan', '--mission-id', 'not-a-uuid', '--token', founderToken],
              expectedCode: 'VALIDATION_ERROR',
            },
            { args: ['dr', 'backup', '--token', founderToken], expectedCode: 'VALIDATION_ERROR' },
            {
              args: [
                'dr',
                'drill',
                '--backup-snapshot-id',
                cliDbBkp.snapshotId,
                '--external-anchor-epoch',
                '1',
                '--reconciliation-inventory-ref',
                'inv:no-dir',
                '--token',
                founderToken,
              ],
              expectedCode: 'VALIDATION_ERROR',
            },
            {
              args: ['business', 'projects', '--server-url', baseUrl, '--token', 'opc_tok_invalid'],
              expectedCode: 'UNAUTHORIZED',
            },
          ];
          for (const { args, expectedCode } of cliErrorCases) {
            const errRes = await runCli(args, { pool });
            expect(errRes.exitCode, `Expected CLI error for ${args.join(' ')}`).toBe(1);
            expect(JSON.parse(errRes.stderr)).toMatchObject({ error: { code: expectedCode } });
          }

          // --- D. Verify Founder Console v1.0 Build Contains All 10 Tabs & Title ---
          expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
          const indexHtml = await readFile(resolve(tempConsoleDistDir, 'index.html'), 'utf8');
          expect(indexHtml).toContain('OPC OS — Founder Console');

          const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
          const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
          expect(jsAsset).toBeDefined();
          const jsText = await readFile(resolve(tempConsoleDistDir, 'assets', jsAsset!), 'utf8');
          expect(jsText).toContain('Control Overview');
          expect(jsText).toContain('Organization & Services');
          expect(jsText).toContain('Routes & Handoffs');
          expect(jsText).toContain('HR & Lifecycle');
          expect(jsText).toContain('Memory & RAG');
          expect(jsText).toContain('Capabilities & Skills');
          expect(jsText).toContain('Evolution & A/B/C Lab');
          expect(jsText).toContain('Business & Revenue');
          expect(jsText).toContain('Proactive & Attention');
          expect(jsText).toContain('Replay & DR Reliability');
        } finally {
          await app.close();
        }
      });
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });

  it('executes direct-DB CLI opc dr drill (--no-fence-old-site KEEP_STOPPED and fenced REARM_CANDIDATE) and opc rearm CAS', async () => {
    const storeDir = await mkdtemp(join(tmpdir(), 'opc-m4-cli-dr-db-'));
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const seeded = await bootstrapCompany(pool, {
          companyName: 'M4 Direct-DB CLI DR Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
          idempotencyKey: 'm4-db-dr-boot',
        });
        const founderToken = seeded.founderToken!;

        const cliPreStopBkpDb = await runCli(
          [
            'dr',
            'backup',
            '--artifact-dir',
            storeDir,
            '--idempotency-key',
            'cli-bkp-prestop-db',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliPreStopBkpDb.exitCode, cliPreStopBkpDb.stderr).toBe(0);
        const preStopDbBkp = JSON.parse(cliPreStopBkpDb.stdout) as {
          snapshotId: string;
          recoveryEpochAtBackup: number;
        };

        await stopCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'cli-dr-stop-db',
          reason: 'Pre CLI DB DR drill',
        });

        const cliDrillDbUnfenced = await runCli(
          [
            'dr',
            'drill',
            '--backup-snapshot-id',
            preStopDbBkp.snapshotId,
            '--external-anchor-epoch',
            String(preStopDbBkp.recoveryEpochAtBackup),
            '--reconciliation-inventory-ref',
            'dr:cli-db-unfenced',
            '--approval-ref',
            'appr:cli-dr-db-unfence',
            '--no-fence-old-site',
            '--artifact-dir',
            storeDir,
            '--idempotency-key',
            'cli-drill-db-unfence',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliDrillDbUnfenced.exitCode, cliDrillDbUnfenced.stderr).toBe(0);
        const unFencedParsed = JSON.parse(cliDrillDbUnfenced.stdout) as {
          verdict: string;
          newRecoveryEpoch: number;
          guards: { oldSiteFenced: boolean };
        };
        expect(unFencedParsed).toMatchObject({
          verdict: 'KEEP_STOPPED',
          guards: { oldSiteFenced: false },
        });

        const cliDrillDbFenced = await runCli(
          [
            'dr',
            'drill',
            '--backup-snapshot-id',
            preStopDbBkp.snapshotId,
            '--external-anchor-epoch',
            String(unFencedParsed.newRecoveryEpoch),
            '--reconciliation-inventory-ref',
            'dr:cli-db-inv',
            '--approval-ref',
            'appr:cli-dr-db-fence',
            '--artifact-dir',
            storeDir,
            '--idempotency-key',
            'cli-drill-db-fence',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliDrillDbFenced.exitCode, cliDrillDbFenced.stderr).toBe(0);
        const drillDbParsed = JSON.parse(cliDrillDbFenced.stdout) as {
          verdict: string;
          stopEpochAfterDrill: number;
          newRecoveryEpoch: number;
        };
        expect(drillDbParsed.verdict).toBe('REARM_CANDIDATE');
        expect(drillDbParsed.newRecoveryEpoch).toBe(unFencedParsed.newRecoveryEpoch + 1);

        const cliRearmDbStale = await runCli(
          [
            'rearm',
            '--expected-stop-epoch',
            String(drillDbParsed.stopEpochAfterDrill),
            '--expected-recovery-epoch',
            String(drillDbParsed.newRecoveryEpoch - 1),
            '--approval-ref',
            'appr:cli-rearm-db',
            '--reconciliation-inventory-ref',
            'dr:cli-db-inv',
            '--idempotency-key',
            'cli-rearm-db-stale',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliRearmDbStale.exitCode).toBe(1);
        expect(JSON.parse(cliRearmDbStale.stderr)).toMatchObject({
          error: { code: 'CONFLICT_CAS' },
        });

        const cliRearmDbValid = await runCli(
          [
            'rearm',
            '--expected-stop-epoch',
            String(drillDbParsed.stopEpochAfterDrill),
            '--expected-recovery-epoch',
            String(drillDbParsed.newRecoveryEpoch),
            '--approval-ref',
            'appr:cli-rearm-db',
            '--reconciliation-inventory-ref',
            'dr:cli-db-inv',
            '--reason',
            'CLI DB recovery complete',
            '--idempotency-key',
            'cli-rearm-db-valid',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliRearmDbValid.exitCode, cliRearmDbValid.stderr).toBe(0);
        expect(JSON.parse(cliRearmDbValid.stdout)).toMatchObject({
          stopped: false,
          recoveryEpoch: drillDbParsed.newRecoveryEpoch + 1,
          reconciliationInventoryRef: 'dr:cli-db-inv',
        });
      });
    } finally {
      await rm(storeDir, { recursive: true, force: true });
    }
  });
});
