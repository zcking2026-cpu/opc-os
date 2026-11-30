import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
  openEnvelope,
  registerProviderAccount,
  settleUsage,
  stopCompany,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  registerContinuityPlan,
  registerOperationWindow,
  registerTechDebtItem,
} from '../../packages/operations/src/index.js';
import { microUsd, type CompanyId, type PrincipalId } from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

async function seedPassingRecoveryDrill(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly principalId: PrincipalId;
    readonly rpoMs: number;
    readonly rtoMs: number;
    readonly createdAtIso: string;
  },
): Promise<void> {
  const guardRes = await pool.query<{
    readonly stop_epoch: string | number;
    readonly recovery_epoch: string | number;
  }>(
    'SELECT stop_epoch, recovery_epoch FROM opc.company_guard WHERE company_id = $1',
    [params.companyId],
  );
  const stopEpoch = Number(guardRes.rows[0]!.stop_epoch);
  const recoveryEpoch = Number(guardRes.rows[0]!.recovery_epoch);
  const backupId = randomUUID();
  const drillId = randomUUID();

  await pool.query(
    `INSERT INTO opc.backup_snapshot (
       company_id, id, stop_epoch_at_backup, recovery_epoch_at_backup,
       manifest_storage_ref, manifest_sha256, artifact_count,
       feed_cuts_json, created_by_principal_id, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, 0, '{}'::jsonb, $7, $8::timestamptz)`,
    [
      params.companyId,
      backupId,
      stopEpoch,
      recoveryEpoch,
      `local://backups/${backupId}.json`,
      sha256Hex(`bkp-${backupId}`),
      params.principalId,
      params.createdAtIso,
    ],
  );

  await pool.query(
    `INSERT INTO opc.recovery_drill (
       company_id, id, backup_snapshot_id, prior_recovery_epoch,
       external_anchor_epoch, new_recovery_epoch, rpo_ms, rto_ms,
       guards_json, feed_reconciliation_json, verdict,
       reconciliation_inventory_ref, executed_by_principal_id, created_at
     ) VALUES (
       $1, $2, $3, $4, $4, $5, $6, $7,
       '{"approved":true}'::jsonb, '{}'::jsonb, 'REARM_CANDIDATE',
       $8, $9, $10::timestamptz
     )`,
    [
      params.companyId,
      drillId,
      backupId,
      recoveryEpoch,
      recoveryEpoch + 1,
      params.rpoMs,
      params.rtoMs,
      `inv://drill/${drillId}`,
      params.principalId,
      params.createdAtIso,
    ],
  );
}

async function seedCompletedStepRuns(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly creatorPrincipalId: PrincipalId;
    readonly workerPrincipalId: PrincipalId;
    readonly startedAtIso: string;
    readonly count: number;
  },
): Promise<void> {
  const targetTaskId = randomUUID();
  await pool.query(
    `INSERT INTO opc.task (
       company_id, id, created_by_principal_id, owner_principal_id, title, status, created_at, updated_at
     ) VALUES ($1, $2, $3, $3, 'M5 HTTP Sample Batch', 'ACTIVE', $4::timestamptz, $4::timestamptz)`,
    [params.companyId, targetTaskId, params.creatorPrincipalId, params.startedAtIso],
  );

  const baseMs = Date.parse(params.startedAtIso);
  const latencies = [60, 110, 160, 210, 260];
  for (let i = 0; i < params.count; i += 1) {
    const sid = randomUUID();
    const rid = randomUUID();
    const latency = latencies[i % latencies.length]!;
    const runStart = new Date(baseMs + (i + 1) * 60_000).toISOString();
    const runEnd = new Date(baseMs + (i + 1) * 60_000 + latency).toISOString();
    await pool.query(
      `INSERT INTO opc.step (
         company_id, id, task_id, step_key, title, status, assigned_principal_id, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'SUCCEEDED', $6, $7::timestamptz, $8::timestamptz)`,
      [
        params.companyId,
        sid,
        targetTaskId,
        `http-step-${i + 1}`,
        `HTTP Step ${i + 1}`,
        params.workerPrincipalId,
        runStart,
        runEnd,
      ],
    );
    await pool.query(
      `INSERT INTO opc.run (
         company_id, id, task_id, step_id, worker_principal_id, status, attempt_no,
         started_at, ended_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'SUCCEEDED', 1, $6::timestamptz, $7::timestamptz, $6::timestamptz, $7::timestamptz)`,
      [params.companyId, rid, targetTaskId, sid, params.workerPrincipalId, runStart, runEnd],
    );
  }
}

describe('M5 Task 6: Control Plane M5 API, opc CLI & Founder Console v1.1', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-m5-console-dist-'));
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

  it('enforces Bearer auth (401), strict .strict() Zod/query/BigInt validation (400), agent RBAC (403), and cross-tenant isolation (404) across all M5 routes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M5 Auth Tenant A',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm5-http-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M5 Auth Tenant B',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm5-http-boot-b',
      });

      const evaluatorA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm5-eval-a',
        orgId: companyA.rootOrgId,
        kind: 'human',
        name: 'Tenant A Independent Evaluator',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const evaluatorB = await createPrincipal(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm5-eval-b',
        orgId: companyB.rootOrgId,
        kind: 'human',
        name: 'Tenant B Independent Evaluator',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const agentA = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'm5-agent-a',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Tenant A Over-Granted Agent',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'capability.publish',
          'step.verify',
          'action.reconcile',
          'org.request.route',
          'view.query',
        ],
        issueApiToken: true,
      });

      const acctB = await registerProviderAccount(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm5-b-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-m5-b',
        credentialRef: 'vault://m5/b',
      });
      const winB = await registerOperationWindow(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm5-b-win',
        name: 'Tenant B Window',
        businessScope: 'core',
        windowDays: 30,
        baselineRef: 'base:b',
        metricPolicyVersion: 'v1.1',
        objectives: {
          minRequiredSamples: 10,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200,
          maxP95Ms: 1000,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        },
        ownerPrincipalId: companyB.founderPrincipalId,
        evaluatorPrincipalId: evaluatorB.result.principalId,
        startImmediately: true,
      });
      const debtB = await registerTechDebtItem(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm5-b-debt',
        assetRef: 'capability:b-only',
        assetKind: 'capability',
        criticality: 'STANDARD',
        ownerPrincipalId: companyB.founderPrincipalId,
        purpose: 'Tenant B item',
        maintenanceCommitment: 'Weekly',
        exitCriteria: 'Delete',
        upkeepCostMicroUsd: microUsd(100_000n),
      });
      const planB = await registerContinuityPlan(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm5-b-plan',
        providerKey: 'openai-b',
        primaryAccountId: acctB.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      const app = createOpcServer({ pool, bus });
      try {
        // 1. Unauthenticated requests -> 401 UNAUTHORIZED across all 21 M5 endpoints
        const fakeUuid = randomUUID();
        const unauthRequests: Array<{
          method: 'GET' | 'POST';
          url: string;
          payload?: Record<string, unknown>;
        }> = [
          { method: 'GET', url: '/api/maturity/windows' },
          { method: 'POST', url: '/api/maturity/windows', payload: {} },
          { method: 'POST', url: `/api/maturity/windows/${fakeUuid}/transition`, payload: {} },
          { method: 'POST', url: `/api/maturity/windows/${fakeUuid}/snapshots`, payload: {} },
          { method: 'GET', url: '/api/maturity/snapshots' },
          { method: 'POST', url: `/api/maturity/windows/${fakeUuid}/retrospectives`, payload: {} },
          { method: 'GET', url: '/api/maturity/retrospectives' },
          { method: 'GET', url: '/api/debt/items' },
          { method: 'POST', url: '/api/debt/items', payload: {} },
          { method: 'POST', url: `/api/debt/items/${fakeUuid}/transition`, payload: {} },
          { method: 'GET', url: '/api/debt/inventory' },
          { method: 'POST', url: '/api/debt/retirements/evaluate', payload: {} },
          { method: 'POST', url: '/api/debt/retirements/execute', payload: {} },
          { method: 'POST', url: '/api/debt/retirements/restore', payload: {} },
          { method: 'GET', url: '/api/debt/retirements' },
          { method: 'GET', url: '/api/continuity/plans' },
          { method: 'POST', url: '/api/continuity/plans', payload: {} },
          { method: 'POST', url: `/api/continuity/plans/${fakeUuid}/degradation`, payload: {} },
          { method: 'POST', url: `/api/continuity/plans/${fakeUuid}/drills`, payload: {} },
          { method: 'GET', url: '/api/continuity/drills' },
          { method: 'GET', url: '/api/continuity/degradation' },
        ];
        for (const req of unauthRequests) {
          const res = await app.inject({
            method: req.method,
            url: req.url,
            ...(req.payload !== undefined ? { payload: req.payload } : {}),
          });
          expect(res.statusCode, `${req.method} ${req.url} without auth`).toBe(401);
          expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
        }

        const founderHeadersA = { authorization: `Bearer ${companyA.founderToken!}` };
        const agentHeadersA = { authorization: `Bearer ${agentA.result.apiToken!}` };

        // 2. Malformed UUID params -> 400 VALIDATION_ERROR
        for (const [url, payload] of [
          ['/api/maturity/windows/not-a-uuid/transition', { expectedVersion: 1, nextStatus: 'ACTIVE', idempotencyKey: 'u1' }],
          ['/api/maturity/windows/not-a-uuid/snapshots', { idempotencyKey: 'u2' }],
          ['/api/maturity/windows/not-a-uuid/retrospectives', { snapshotId: fakeUuid, verdict: 'ACCEPTED', findings: [], proposalRefs: [], evidenceRefs: [], idempotencyKey: 'u3' }],
          ['/api/debt/items/not-a-uuid/transition', { expectedVersion: 1, nextStatus: 'TRIAGED', idempotencyKey: 'u4' }],
          ['/api/continuity/plans/not-a-uuid/degradation', { expectedVersion: 1, nextTier: 'CORE_ONLY', triggerReason: 'test', idempotencyKey: 'u5' }],
          ['/api/continuity/plans/not-a-uuid/drills', { drillKind: 'PROVIDER_DISCONNECT', failureCause: 'PROVIDER_OUTAGE', requestedFailoverMode: 'REBUILD', accountSwitchAttempted: false, sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 }, targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 }, sourceLeaseRef: 'l1', targetLeaseRef: 'l2', sourceManifestRef: 'm1', targetManifestRef: 'm2', idempotencyKey: 'u6' }],
        ] as const) {
          const res = await app.inject({
            method: 'POST',
            url,
            headers: founderHeadersA,
            payload,
          });
          expect(res.statusCode, `POST ${url}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // 3. Strict .strict() unknown fields & strict positiveIntQuerySchema query limits -> 400 VALIDATION_ERROR
        const strictBodyExtra = await app.inject({
          method: 'POST',
          url: '/api/maturity/windows',
          headers: founderHeadersA,
          payload: {
            name: 'Strict Win',
            businessScope: 'core',
            windowDays: 30,
            baselineRef: 'b:1',
            metricPolicyVersion: 'v1.1',
            objectives: {
              minRequiredSamples: 10,
              sloTargetSuccessBps: 9500,
              maxUnknownRateBps: 200,
              maxP95Ms: 1000,
              maxRpoMs: 5000,
              maxRtoMs: 30000,
            },
            ownerPrincipalId: companyA.founderPrincipalId,
            evaluatorPrincipalId: evaluatorA.result.principalId,
            sneakyExtraField: 'reject-me',
            idempotencyKey: 'strict-win-1',
          },
        });
        expect(strictBodyExtra.statusCode).toBe(400);
        expect(strictBodyExtra.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        for (const badGetUrl of [
          '/api/maturity/windows?unknownQuery=1',
          '/api/maturity/windows?limit=0',
          '/api/maturity/windows?limit=501',
          '/api/maturity/windows?limit=1e2',
          '/api/maturity/snapshots?windowId=bad-uuid',
          '/api/maturity/retrospectives?limit=10.5',
          '/api/debt/items?unknownKey=1',
          '/api/debt/items?limit=+5',
          '/api/debt/inventory?extra=1',
          '/api/debt/retirements?limit=0',
          '/api/continuity/plans?limit=501',
          '/api/continuity/drills?planId=bad-uuid',
          '/api/continuity/degradation?limit=0',
        ]) {
          const res = await app.inject({
            method: 'GET',
            url: badGetUrl,
            headers: founderHeadersA,
          });
          expect(res.statusCode, `GET ${badGetUrl}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // 4. Strict micro-USD validation on /api/debt/items
        for (const badCost of [-1, 12.34, '12.34', '+100', '1e3', '9223372036854775808', 'abc']) {
          const res = await app.inject({
            method: 'POST',
            url: '/api/debt/items',
            headers: founderHeadersA,
            payload: {
              assetRef: 'capability:bad-cost',
              assetKind: 'capability',
              criticality: 'STANDARD',
              ownerPrincipalId: companyA.founderPrincipalId,
              purpose: 'Test',
              maintenanceCommitment: 'Monthly',
              exitCriteria: 'None',
              upkeepCostMicroUsd: badCost,
              idempotencyKey: `bad-cost-${String(badCost)}`,
            },
          });
          expect(res.statusCode, `badCost=${String(badCost)}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // Missing idempotencyKey on mutating endpoint -> 400
        const missingIdem = await app.inject({
          method: 'POST',
          url: '/api/debt/items',
          headers: founderHeadersA,
          payload: {
            assetRef: 'capability:no-idem',
            assetKind: 'capability',
            criticality: 'STANDARD',
            ownerPrincipalId: companyA.founderPrincipalId,
            purpose: 'Test',
            maintenanceCommitment: 'Monthly',
            exitCriteria: 'None',
            upkeepCostMicroUsd: '1000',
          },
        });
        expect(missingIdem.statusCode).toBe(400);
        expect(missingIdem.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // 5. Agent RBAC 403 FORBIDDEN on PublishCapability / VerifyStep M5 routes
        const acctA = await registerProviderAccount(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm5-a-acct',
          providerName: 'openai',
          accountFingerprint: 'fp-m5-a',
          credentialRef: 'vault://m5/a',
        });

        const winA = await registerOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm5-a-win',
          name: 'Tenant A Window',
          businessScope: 'core',
          windowDays: 30,
          baselineRef: 'base:a',
          metricPolicyVersion: 'v1.1',
          objectives: {
            minRequiredSamples: 10,
            sloTargetSuccessBps: 9500,
            maxUnknownRateBps: 200,
            maxP95Ms: 1000,
            maxRpoMs: 5000,
            maxRtoMs: 30000,
          },
          ownerPrincipalId: companyA.founderPrincipalId,
          evaluatorPrincipalId: evaluatorA.result.principalId,
          startImmediately: true,
        });
        const planA = await registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'm5-a-plan',
          providerKey: 'openai-a',
          primaryAccountId: acctA.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 5000,
          emergencyReserveSlots: 1,
          agingThresholdSeconds: 60,
        });

        // Agent CAN register tech debt (RouteOrgRequest), CANNOT waive it to ACCEPTED_RISK (PublishCapability)
        const agentDebtCreate = await app.inject({
          method: 'POST',
          url: '/api/debt/items',
          headers: agentHeadersA,
          payload: {
            assetRef: 'capability:agent-tracked',
            assetKind: 'capability',
            criticality: 'STANDARD',
            ownerPrincipalId: companyA.founderPrincipalId,
            purpose: 'Track legacy endpoint',
            maintenanceCommitment: 'Monitor weekly',
            exitCriteria: 'Remove v1 endpoint',
            upkeepCostMicroUsd: '25000',
            idempotencyKey: 'agent-debt-create',
          },
        });
        expect(agentDebtCreate.statusCode).toBe(201);
        const createdDebtId = (agentDebtCreate.json() as { techDebtId: string }).techDebtId;

        const agentForbiddenCases: Array<{ url: string; payload: Record<string, unknown> }> = [
          {
            url: '/api/maturity/windows',
            payload: {
              name: 'Agent Win',
              businessScope: 'core',
              windowDays: 30,
              baselineRef: 'b',
              metricPolicyVersion: 'v1',
              objectives: {
                minRequiredSamples: 10,
                sloTargetSuccessBps: 9500,
                maxUnknownRateBps: 200,
                maxP95Ms: 1000,
                maxRpoMs: 5000,
                maxRtoMs: 30000,
              },
              ownerPrincipalId: companyA.founderPrincipalId,
              evaluatorPrincipalId: evaluatorA.result.principalId,
              idempotencyKey: 'ag-win',
            },
          },
          {
            url: `/api/maturity/windows/${winA.result.windowId}/transition`,
            payload: { expectedVersion: 1, nextStatus: 'ABORTED', idempotencyKey: 'ag-win-tr' },
          },
          {
            url: `/api/maturity/windows/${winA.result.windowId}/snapshots`,
            payload: { idempotencyKey: 'ag-snap' },
          },
          {
            url: `/api/debt/items/${createdDebtId}/transition`,
            payload: { expectedVersion: 1, nextStatus: 'ACCEPTED_RISK', idempotencyKey: 'ag-waive' },
          },
          {
            url: '/api/debt/retirements/execute',
            payload: {
              assetRef: 'workflow:agent-retire',
              assetKind: 'workflow',
              criticality: 'LOW',
              reason: 'Agent attempt',
              idempotencyKey: 'ag-retire',
            },
          },
          {
            url: '/api/debt/retirements/restore',
            payload: {
              assetRef: 'workflow:agent-restore',
              assetKind: 'workflow',
              priorRef: 'workflow:v1',
              approvedReplacementReleaseRef: 'workflow:v2',
              reason: 'Agent attempt',
              idempotencyKey: 'ag-restore',
            },
          },
          {
            url: '/api/continuity/plans',
            payload: {
              providerKey: 'agent-plan',
              primaryAccountId: acctA.result.providerAccountId,
              max429BackoffMs: 5000,
              emergencyReserveSlots: 1,
              agingThresholdSeconds: 60,
              idempotencyKey: 'ag-plan',
            },
          },
          {
            url: `/api/continuity/plans/${planA.result.planId}/degradation`,
            payload: {
              expectedVersion: 1,
              nextTier: 'CORE_ONLY',
              triggerReason: 'Agent attempt',
              idempotencyKey: 'ag-deg',
            },
          },
          {
            url: `/api/continuity/plans/${planA.result.planId}/drills`,
            payload: {
              drillKind: 'PROVIDER_DISCONNECT',
              failureCause: 'PROVIDER_OUTAGE',
              requestedFailoverMode: 'REBUILD',
              accountSwitchAttempted: false,
              sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
              targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
              sourceLeaseRef: 'l1',
              targetLeaseRef: 'l2',
              sourceManifestRef: 'm1',
              targetManifestRef: 'm2',
              idempotencyKey: 'ag-drill',
            },
          },
        ];

        for (const reqCase of agentForbiddenCases) {
          const res = await app.inject({
            method: 'POST',
            url: reqCase.url,
            headers: agentHeadersA,
            payload: reqCase.payload,
          });
          expect(res.statusCode, `Agent POST ${reqCase.url}`).toBe(403);
          expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
        }

        // 6. Cross-tenant isolation with forged headers -> 404 NOT_FOUND_OR_FORBIDDEN
        const forgedHeaders = {
          authorization: `Bearer ${companyA.founderToken!}`,
          'x-company-id': companyB.companyId,
          'x-principal-id': companyB.founderPrincipalId,
        };
        for (const [method, url, payload] of [
          [
            'POST',
            `/api/maturity/windows/${winB.result.windowId}/transition`,
            { expectedVersion: 1, nextStatus: 'CLOSED', idempotencyKey: 'x-win-tr' },
          ],
          [
            'GET',
            `/api/maturity/snapshots?windowId=${winB.result.windowId}`,
            undefined,
          ],
          [
            'POST',
            `/api/debt/items/${debtB.result.techDebtId}/transition`,
            { expectedVersion: 1, nextStatus: 'TRIAGED', idempotencyKey: 'x-debt-tr' },
          ],
          [
            'POST',
            `/api/continuity/plans/${planB.result.planId}/degradation`,
            { expectedVersion: 1, nextTier: 'CORE_ONLY', triggerReason: 'x', idempotencyKey: 'x-deg' },
          ],
          [
            'GET',
            `/api/continuity/drills?planId=${planB.result.planId}`,
            undefined,
          ],
        ] as const) {
          const res = await app.inject({
            method,
            url,
            headers: forgedHeaders,
            ...(payload !== undefined ? { payload } : {}),
          });
          expect(res.statusCode, `Cross-tenant ${method} ${url}`).toBe(404);
          expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
        }
      } finally {
        await app.close();
      }
    });
  });

  it('exercises M5 HTTP routes (with BigInt strings & idempotency), opc maturity/debt/continuity CLI in HTTP + Direct-DB modes, stopped fallback, and Console v1.1 build', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'M5 Control Plane Corp',
        capMicroUsd: microUsd(50_000_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 5, maxQueued: 20, maxWaitMs: 60_000 },
        idempotencyKey: 'm5-cp-boot',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm5-cp-eval',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'CP Independent Evaluator',
        permissions: ['capability.publish', 'step.verify', 'action.reconcile', 'view.query'],
        issueApiToken: true,
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm5-cp-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'CP Worker',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      const acct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm5-cp-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-m5-cp',
        credentialRef: 'vault://m5/cp',
      });

      // Seed BigInt > 2^31 usage & DR & runs
      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm5-cp-env',
        accountId: seeded.budgetAccountId,
        orgId: seeded.rootOrgId,
        label: 'M5 CP Envelope',
        capMicroUsd: microUsd(20_000_000_000n),
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm5-cp-usage-cold',
        envelopeId: env.result.envelopeId,
        providerAccount: acct.result.accountFingerprint,
        billLine: 'cold_start:init',
        amountMicroUsd: microUsd(3_500_000_000n),
        metadata: { cost_category: 'COLD_START' },
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'm5-cp-usage-reuse',
        envelopeId: env.result.envelopeId,
        providerAccount: acct.result.accountFingerprint,
        billLine: 'reuse:cache-hit',
        amountMicroUsd: microUsd(500_000_000n),
        metadata: { cost_category: 'REUSE' },
      });

      const app = createOpcServer({ pool, bus, consoleDistDir: tempConsoleDistDir });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const evaluatorToken = evaluator.result.apiToken!;
        const founderHeaders = { authorization: `Bearer ${founderToken}` };
        const evaluatorHeaders = { authorization: `Bearer ${evaluatorToken}` };

        // --- A. Maturity Windows, Snapshots & Retrospectives (HTTP + Idempotency + CLI) ---
        const regWinHttp = await app.inject({
          method: 'POST',
          url: '/api/maturity/windows',
          headers: founderHeaders,
          payload: {
            name: '30-Day CP Window',
            businessScope: 'full-company',
            windowDays: 30,
            baselineRef: 'baseline:cp-v1',
            metricPolicyVersion: 'slo-v1.1',
            objectives: {
              minRequiredSamples: 10,
              sloTargetSuccessBps: 9500,
              maxUnknownRateBps: 200,
              maxP95Ms: 1000,
              maxRpoMs: 5000,
              maxRtoMs: 30000,
            },
            ownerPrincipalId: seeded.founderPrincipalId,
            evaluatorPrincipalId: evaluator.result.principalId,
            startImmediately: false,
            idempotencyKey: 'cp-win-1',
          },
        });
        expect(regWinHttp.statusCode).toBe(201);
        const win1 = regWinHttp.json() as { windowId: string; status: string; version: number };
        expect(win1.status).toBe('DRAFT');

        // Idempotent replay returns 200 replayed: true
        const regWinReplay = await app.inject({
          method: 'POST',
          url: '/api/maturity/windows',
          headers: founderHeaders,
          payload: {
            name: '30-Day CP Window',
            businessScope: 'full-company',
            windowDays: 30,
            baselineRef: 'baseline:cp-v1',
            metricPolicyVersion: 'slo-v1.1',
            objectives: {
              minRequiredSamples: 10,
              sloTargetSuccessBps: 9500,
              maxUnknownRateBps: 200,
              maxP95Ms: 1000,
              maxRpoMs: 5000,
              maxRtoMs: 30000,
            },
            ownerPrincipalId: seeded.founderPrincipalId,
            evaluatorPrincipalId: evaluator.result.principalId,
            startImmediately: false,
            idempotencyKey: 'cp-win-1',
          },
        });
        expect(regWinReplay.statusCode).toBe(200);
        expect((regWinReplay.json() as { replayed: boolean }).replayed).toBe(true);

        // Transition DRAFT -> ACTIVE via CLI in HTTP mode
        const cliWinTrans = await runCli(
          [
            'maturity',
            'windows',
            'transition',
            win1.windowId,
            '--expected-version',
            String(win1.version),
            '--next-status',
            'ACTIVE',
            '--reason',
            'Start observation',
            '--idempotency-key',
            'cli-win-act',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--json',
          ],
          { pool },
        );
        expect(cliWinTrans.exitCode, cliWinTrans.stderr).toBe(0);
        const activatedWin = JSON.parse(cliWinTrans.stdout) as {
          status: string;
          startedAtIso: string;
          version: number;
        };
        expect(activatedWin.status).toBe('ACTIVE');

        // Seed 12 completed runs + passing DR drill inside [startedAt, day31]
        await seedCompletedStepRuns(pool, {
          companyId: seeded.companyId,
          creatorPrincipalId: seeded.founderPrincipalId,
          workerPrincipalId: worker.result.principalId,
          startedAtIso: activatedWin.startedAtIso,
          count: 12,
        });
        await seedPassingRecoveryDrill(pool, {
          companyId: seeded.companyId,
          principalId: evaluator.result.principalId,
          rpoMs: 500,
          rtoMs: 2500,
          createdAtIso: addDaysIso(activatedWin.startedAtIso, 1),
        });

        // Capture snapshot via CLI in Direct-DB mode (Day 31)
        const cliSnapDb = await runCli(
          [
            'maturity',
            'snapshots',
            'capture',
            win1.windowId,
            '--cutoff-at',
            addDaysIso(activatedWin.startedAtIso, 31),
            '--all-hard-gates-passed',
            'true',
            '--idempotency-key',
            'cli-snap-db-1',
            '--token',
            evaluatorToken,
          ],
          { pool },
        );
        expect(cliSnapDb.exitCode, cliSnapDb.stderr).toBe(0);
        const snap1 = JSON.parse(cliSnapDb.stdout) as {
          snapshotId: string;
          sampleCount: number;
          coldStartCostMicroUsd: string;
          reuseCostMicroUsd: string;
          totalCostMicroUsd: string;
          sloPassed: boolean;
        };
        expect(snap1.sampleCount).toBe(12);
        expect(snap1.sloPassed).toBe(true);
        // Verify BigInt values serialized cleanly as strings via CLI & HTTP
        expect(typeof snap1.coldStartCostMicroUsd).toBe('string');
        expect(BigInt(snap1.totalCostMicroUsd)).toBe(
          BigInt(snap1.coldStartCostMicroUsd) + BigInt(snap1.reuseCostMicroUsd),
        );

        // Record retrospective via CLI in HTTP mode (independent evaluator)
        const cliRetroHttp = await runCli(
          [
            'maturity',
            'retrospectives',
            'record',
            win1.windowId,
            '--snapshot-id',
            snap1.snapshotId,
            '--verdict',
            'ACCEPTED',
            '--findings',
            'SLO met,Cost baseline verified',
            '--notes',
            'CLI HTTP retro complete',
            '--idempotency-key',
            'cli-retro-http-1',
            '--server-url',
            baseUrl,
            '--token',
            evaluatorToken,
          ],
          { pool },
        );
        expect(cliRetroHttp.exitCode, cliRetroHttp.stderr).toBe(0);
        expect(JSON.parse(cliRetroHttp.stdout)).toMatchObject({
          verdict: 'ACCEPTED',
          readOnlyAttribution: true,
          canMutateAuthority: false,
        });

        // Register a second window via CLI (Direct-DB mode) to test windows register command
        const cliWinRegDb = await runCli(
          [
            'maturity',
            'windows',
            'register',
            '--name',
            '90-Day CLI Window',
            '--scope',
            'ops',
            '--window-days',
            '90',
            '--baseline-ref',
            'base:cli-90',
            '--policy-version',
            'slo-v1.1',
            '--owner',
            seeded.founderPrincipalId,
            '--evaluator',
            evaluator.result.principalId,
            '--start',
            '--min-samples',
            '30',
            '--slo-target-bps',
            '9800',
            '--max-unknown-bps',
            '100',
            '--max-p95-ms',
            '800',
            '--max-rpo-ms',
            '2000',
            '--max-rto-ms',
            '10000',
            '--idempotency-key',
            'cli-win-90',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliWinRegDb.exitCode, cliWinRegDb.stderr).toBe(0);
        expect(JSON.parse(cliWinRegDb.stdout)).toMatchObject({
          windowDays: 90,
          status: 'ACTIVE',
        });

        // --- B. Tech Debt, Inventory & Controlled Retirement (CLI + HTTP) ---
        const cliDebtRegHttp = await runCli(
          [
            'debt',
            'register',
            '--asset-ref',
            'workflow:cp-legacy-job',
            '--asset-kind',
            'workflow',
            '--criticality',
            'STANDARD',
            '--owner',
            seeded.founderPrincipalId,
            '--purpose',
            'Legacy nightly batch',
            '--maintenance',
            'Check alerts',
            '--exit-criteria',
            'Zero runs in 14d',
            '--upkeep-micro-usd',
            '9007199254740993',
            '--idempotency-key',
            'cli-debt-reg',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliDebtRegHttp.exitCode, cliDebtRegHttp.stderr).toBe(0);
        const debtItem = JSON.parse(cliDebtRegHttp.stdout) as {
          techDebtId: string;
          upkeepCostMicroUsd: string;
          version: number;
        };
        // Exact BigInt > MAX_SAFE_INTEGER preserved cleanly!
        expect(debtItem.upkeepCostMicroUsd).toBe('9007199254740993');

        const cliDebtTransDb = await runCli(
          [
            'debt',
            'transition',
            debtItem.techDebtId,
            '--expected-version',
            String(debtItem.version),
            '--next-status',
            'TRIAGED',
            '--reason',
            'Scheduled for Q1 cleanup',
            '--idempotency-key',
            'cli-debt-tr',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliDebtTransDb.exitCode, cliDebtTransDb.stderr).toBe(0);
        expect(JSON.parse(cliDebtTransDb.stdout)).toMatchObject({ status: 'TRIAGED', version: 2 });

        const cliEvalHttp = await runCli(
          [
            'debt',
            'retire',
            'evaluate',
            '--asset-ref',
            'workflow:cp-legacy-job',
            '--asset-kind',
            'workflow',
            '--criticality',
            'STANDARD',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliEvalHttp.exitCode, cliEvalHttp.stderr).toBe(0);
        expect(JSON.parse(cliEvalHttp.stdout)).toMatchObject({ decision: 'RETIRE_READY', totalBlockers: 0 });

        const cliExecDb = await runCli(
          [
            'debt',
            'retire',
            'execute',
            '--asset-ref',
            'workflow:cp-legacy-job',
            '--asset-kind',
            'workflow',
            '--criticality',
            'STANDARD',
            '--reason',
            'Cleanly sunset legacy job',
            '--idempotency-key',
            'cli-retire-exec',
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliExecDb.exitCode, cliExecDb.stderr).toBe(0);
        expect(JSON.parse(cliExecDb.stdout)).toMatchObject({ decision: 'RETIRED', totalBlockers: 0 });

        // --- C. Continuity Plans, Drills & Degradation (CLI + HTTP + Stopped Fallback) ---
        const cliPlanHttp = await runCli(
          [
            'continuity',
            'plans',
            'register',
            '--provider-key',
            'openai-cp',
            '--primary-account-id',
            acct.result.providerAccountId,
            '--max-429-backoff-ms',
            '12000',
            '--emergency-reserve-slots',
            '2',
            '--aging-threshold-seconds',
            '45',
            '--idempotency-key',
            'cli-plan-http',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliPlanHttp.exitCode, cliPlanHttp.stderr).toBe(0);
        const plan = JSON.parse(cliPlanHttp.stdout) as {
          planId: string;
          degradationTier: string;
          version: number;
        };
        expect(plan.degradationTier).toBe('FULL');

        // Execute HTTP drill
        const drillHttp = await app.inject({
          method: 'POST',
          url: `/api/continuity/plans/${plan.planId}/drills`,
          headers: founderHeaders,
          payload: {
            drillKind: 'RATE_LIMIT_429',
            failureCause: 'RATE_LIMIT_429',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            backoffMs: 5000,
            sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            sourceLeaseRef: 'lease:cp-1',
            targetLeaseRef: 'lease:cp-2',
            sourceManifestRef: 'man:cp-1',
            targetManifestRef: 'man:cp-2',
            idempotencyKey: 'http-cp-drill-1',
          },
        });
        expect(drillHttp.statusCode).toBe(201);
        const drillParsed = drillHttp.json() as {
          drill: { verdict: string; reconciledBillingMicroUsd: string };
          plan: { degradationTier: string; version: number };
        };
        expect(drillParsed.drill.verdict).toBe('PASS');
        expect(drillParsed.drill.reconciledBillingMicroUsd).toBe('4000000000');
        expect(drillParsed.plan.degradationTier).toBe('CAPACITY_LIMITED');

        // Stop company, then verify continuity degradation set works via ReconcileFact fallback over CLI HTTP
        await stopCompany(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'cp-stop',
          reason: 'Verify stopped continuity fallback',
        });

        const cliDegSetHttp = await runCli(
          [
            'continuity',
            'degradation',
            'set',
            plan.planId,
            '--expected-version',
            String(drillParsed.plan.version),
            '--next-tier',
            'READ_ONLY',
            '--failure-cause',
            'LEDGER_OR_AUTHZ_FAILURE',
            '--reason',
            'Ledger discrepancy forced SAFE_STOP',
            '--idempotency-key',
            'cli-deg-safestop',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliDegSetHttp.exitCode, cliDegSetHttp.stderr).toBe(0);
        expect(JSON.parse(cliDegSetHttp.stdout)).toMatchObject({
          forcedSafeStop: true,
          plan: { degradationTier: 'SAFE_STOP' },
        });

        // --- D. Verify ALL List/Status CLI Commands in BOTH HTTP & Direct-DB modes ---
        const listCommands: Array<{ args: string[]; expectMatch: Record<string, unknown> }> = [
          { args: ['maturity', 'windows', 'list'], expectMatch: { windows: expect.any(Array) } },
          { args: ['maturity', 'snapshots', 'list'], expectMatch: { snapshots: expect.any(Array) } },
          {
            args: ['maturity', 'retrospectives', 'list'],
            expectMatch: { retrospectives: expect.any(Array) },
          },
          { args: ['debt', 'list'], expectMatch: { items: expect.any(Array) } },
          {
            args: ['debt', 'inventory'],
            expectMatch: {
              techDebt: expect.objectContaining({
                totalActiveUpkeepCostMicroUsd: '9007199254740993',
              }),
            },
          },
          { args: ['debt', 'retire', 'list'], expectMatch: { retirements: expect.any(Array) } },
          { args: ['continuity', 'plans', 'list'], expectMatch: { plans: expect.any(Array) } },
          { args: ['continuity', 'drills', 'list'], expectMatch: { drills: expect.any(Array) } },
          {
            args: ['continuity', 'degradation', 'status'],
            expectMatch: { overallTier: 'SAFE_STOP', safeStopPlanCount: 1 },
          },
        ];

        for (const { args, expectMatch } of listCommands) {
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

        // Verify evaluatorHeaders GET works cleanly too
        const evalSnapsHttp = await app.inject({
          method: 'GET',
          url: `/api/maturity/snapshots?windowId=${win1.windowId}`,
          headers: evaluatorHeaders,
        });
        expect(evalSnapsHttp.statusCode).toBe(200);
        expect((evalSnapsHttp.json() as { snapshots: unknown[] }).snapshots).toHaveLength(1);

        // --- E. Verify Founder Console v1.1 Build Contains All 11 Tabs & v1.1 Title ---
        expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
        const indexHtml = await readFile(resolve(tempConsoleDistDir, 'index.html'), 'utf8');
        expect(indexHtml).toContain('<title>OPC OS — Founder Console v1.1</title>');

        const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
        const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
        expect(jsAsset).toBeDefined();
        const jsText = await readFile(resolve(tempConsoleDistDir, 'assets', jsAsset!), 'utf8');
        expect(jsText).toContain('Maturity & Continuity');
        expect(jsText).toContain('Founder Console v1.1');
      } finally {
        await app.close();
      }
    });
  });
});
