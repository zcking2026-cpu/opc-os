import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import {
  COGNITIVE_HEALTH_DIMENSIONS,
  type CognitiveHealthDimension,
} from '../../packages/domain/src/index.js';
import {
  addLineageEdge,
  proposeMemory,
  promoteMemory,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  registerCapabilityVersion,
  revokeMemoryOrSource,
  transitionCapabilityVersion,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  ManagedMcpGateway,
  MockModelProvider,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  recordAttemptOutcome,
  registerProviderAccount,
  requestGatewaySlot,
  reserveBudget,
  setQuotaPolicy,
  settleUsage,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { detachConsumer, subscribeConsumer } from '../../packages/org/src/index.js';
import {
  microUsd,
  type CapabilityId,
  type CompanyId,
  type OrgId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type PgPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

function fullHealthyCognitiveObservations(): Record<
  CognitiveHealthDimension,
  { readonly sampleCount: number; readonly scoreBps: number }
> {
  return {
    knowledge_freshness: { sampleCount: 30, scoreBps: 9300 },
    context_anchor_completeness: { sampleCount: 30, scoreBps: 9400 },
    evidence_coverage: { sampleCount: 30, scoreBps: 9100 },
    prediction_calibration: { sampleCount: 30, scoreBps: 9000 },
    memory_conflict_rate: { sampleCount: 30, scoreBps: 9600 },
    capability_drift: { sampleCount: 30, scoreBps: 9100 },
    repetition_rate: { sampleCount: 30, scoreBps: 9200 },
    goal_deviation: { sampleCount: 30, scoreBps: 9500 },
  };
}

async function httpJson<T = Record<string, unknown>>(
  url: string,
  options: {
    readonly method: 'GET' | 'POST' | 'PUT';
    readonly token?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly json: T }> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) {
    headers['authorization'] = `Bearer ${options.token}`;
  }
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(url, {
    method: options.method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const json = (await response.json()) as T;
  return { status: response.status, json };
}

async function countDeniedAudits(
  pool: PgPool,
  companyIdValue: CompanyId,
  targetType?: string,
): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1
       AND decision = 'DENY'
       AND ($2::text IS NULL OR target_type = $2)`,
    [companyIdValue, targetType ?? null],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function snapshotAuthorityTables(pool: PgPool, companyIdValue: CompanyId) {
  const [grants, quota, accounts, envelopes, capHeads] = await Promise.all([
    pool.query('SELECT * FROM opc.grant_record WHERE company_id = $1 ORDER BY id ASC', [
      companyIdValue,
    ]),
    pool.query('SELECT * FROM opc.agent_quota_policy WHERE company_id = $1', [companyIdValue]),
    pool.query('SELECT * FROM opc.budget_account WHERE company_id = $1 ORDER BY id ASC', [
      companyIdValue,
    ]),
    pool.query('SELECT * FROM opc.envelope WHERE company_id = $1 ORDER BY id ASC', [
      companyIdValue,
    ]),
    pool.query(
      'SELECT * FROM opc.capability_head WHERE company_id = $1 ORDER BY capability_id ASC',
      [companyIdValue],
    ),
  ]);
  return {
    grants: grants.rows,
    quota: quota.rows,
    accounts: accounts.rows,
    envelopes: envelopes.rows,
    capHeads: capHeads.rows,
  };
}

async function seedPassingRecoveryDrill(
  pool: PgPool,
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
  pool: PgPool,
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
     ) VALUES ($1, $2, $3, $3, 'LG-05 SLO Sample Runs', 'ACTIVE', $4::timestamptz, $4::timestamptz)`,
    [params.companyId, targetTaskId, params.creatorPrincipalId, params.startedAtIso],
  );

  const baseMs = Date.parse(params.startedAtIso);
  const latencies = [80, 120, 150, 190, 240];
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
        `lg05-step-${i + 1}`,
        `LG-05 Step ${i + 1}`,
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

async function createAndActivateCapability(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly producerPrincipalId: PrincipalId;
    readonly reviewerPrincipalId: PrincipalId;
    readonly publisherPrincipalId: PrincipalId;
    readonly ownerOrgId: OrgId;
    readonly slug: string;
    readonly keyPrefix: string;
    readonly dependencies?: readonly CapabilityId[];
  },
): Promise<{ readonly capabilityId: CapabilityId; readonly versionId: string }> {
  const reg = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-reg`,
    slug: params.slug,
    kind: 'Tool',
    ownerOrgId: params.ownerOrgId,
    description: `Capability ${params.slug}`,
    contentHash: sha256Hex(`cap-${params.slug}`),
    ...(params.dependencies !== undefined ? { dependencies: params.dependencies } : {}),
    worstCaseCostMicroUsd: microUsd(10_000n),
  });
  await transitionCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-eval-state`,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'EVALUATING',
  });
  await recordCapabilityEvaluation(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-eval-rec`,
    capabilityVersionId: reg.result.version.versionId,
    datasetRef: `ds:${params.slug}`,
    datasetHash: sha256Hex(`ds-${params.slug}`),
    rubricHash: sha256Hex(`rubric-${params.slug}`),
    verdict: 'PASS',
    evidenceRef: `ev:${params.slug}`,
    profileMetrics: {
      sampleSize: 10,
      observedPasses: 10,
      unknownCount: 0,
      p95LatencyMs: 50,
      avgCostMicroUsd: microUsd(1_000n),
    },
  });
  await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.publisherPrincipalId,
    idempotencyKey: `${params.keyPrefix}-canary`,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'CANARY',
    reason: 'Initial canary',
  });
  await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.publisherPrincipalId,
    idempotencyKey: `${params.keyPrefix}-active`,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'ACTIVE',
    reason: 'Promoted active',
  });
  return {
    capabilityId: reg.result.capability.capabilityId,
    versionId: reg.result.version.versionId,
  };
}

describe('Phase 5 End-to-End Acceptance Suite (OPC OS M5 v1.1 LG-05: LIFE-05-01..04, CXG-02, CTY-01, CTY-02, ENGX-03, DIST-03)', () => {
  it('Pillar 1 (LIFE-05-01, LIFE-05-04) — Pre-registered 30-day SLO window, Day-15 & UNKNOWN cognitive health block promotion, Day-31 full baseline promotes eligibility, SoD self-review blocked, and strictly read-only retrospective preserves grants/quotas/budgets', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-05 Pillar 1 Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'lg05-p1-boot',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p1-eval',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'P1 Independent Evaluator',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
        issueApiToken: true,
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p1-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'P1 Execution Worker',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });

      const app = createOpcServer({
        pool,
        bus,
        modelGateway: new MockModelProvider({ providerId: 'openai-primary', faultMode: 'error' }),
        fallbackModelGateway: new MockModelProvider({ providerId: 'anthropic-fallback' }),
        mcpGateway: new ManagedMcpGateway(),
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;
        const evaluatorToken = evaluator.result.apiToken!;

        // 1. Pre-register 30-day operation window (owner != evaluator)
        const regRes = await httpJson<{
          windowId: string;
          status: string;
          startedAtIso: string;
        }>(`${baseUrl}/api/maturity/windows`, {
          method: 'POST',
          token: founderToken,
          body: {
            name: 'LG-05 30-Day Core SLO Window',
            businessScope: '*',
            windowDays: 30,
            baselineRef: 'baseline:lg05-v1',
            metricPolicyVersion: 'slo-v1.1',
            objectives: {
              minRequiredSamples: 20,
              sloTargetSuccessBps: 9500,
              maxUnknownRateBps: 200,
              maxP95Ms: 1000,
              maxRpoMs: 5000,
              maxRtoMs: 30000,
            },
            ownerPrincipalId: seeded.founderPrincipalId,
            evaluatorPrincipalId: evaluator.result.principalId,
            startImmediately: true,
            idempotencyKey: 'lg05-p1-win',
          },
        });
        expect(regRes.status).toBe(201);
        expect(regRes.json.status).toBe('ACTIVE');
        const windowId = regRes.json.windowId;
        const startedAtIso = regRes.json.startedAtIso;

        // 2. Execute live tasks/runs + cold-start vs reuse usage + passing DR drill
        const env = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p1-env',
          accountId: seeded.budgetAccountId,
          orgId: seeded.rootOrgId,
          label: 'P1 Ops Env',
          capMicroUsd: microUsd(10_000_000n),
        });
        await seedCompletedStepRuns(pool, {
          companyId: seeded.companyId,
          creatorPrincipalId: seeded.founderPrincipalId,
          workerPrincipalId: worker.result.principalId,
          startedAtIso,
          count: 25,
        });
        await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p1-cold',
          envelopeId: env.result.envelopeId,
          providerAccount: 'openai-primary',
          billLine: 'cold_start:bootstrap',
          amountMicroUsd: microUsd(2_400_000n),
          metadata: { cost_category: 'COLD_START' },
        });
        await settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p1-reuse',
          envelopeId: env.result.envelopeId,
          providerAccount: 'openai-primary',
          billLine: 'reuse:cached-step',
          amountMicroUsd: microUsd(600_000n),
          metadata: { cost_category: 'REUSE' },
        });
        await seedPassingRecoveryDrill(pool, {
          companyId: seeded.companyId,
          principalId: evaluator.result.principalId,
          rpoMs: 1000,
          rtoMs: 4000,
          createdAtIso: addDaysIso(startedAtIso, 2),
        });

        // 3. Day-15 snapshot WITH 0-sample UNKNOWN cognitive health blocks promotion!
        const partialCog = { ...fullHealthyCognitiveObservations() };
        partialCog.goal_deviation = { sampleCount: 0, scoreBps: 10000 };
        const day15Snap = await httpJson<{
          snapshotId: string;
          elapsedDays: number;
          sloPassed: boolean;
          eligibleForMaturityPromotion: boolean;
          blockingReasons: string[];
          cognitiveHealth: Record<CognitiveHealthDimension, { status: string; scoreBps: number | null }>;
        }>(`${baseUrl}/api/maturity/windows/${windowId}/snapshots`, {
          method: 'POST',
          token: evaluatorToken,
          body: {
            cutoffAt: addDaysIso(startedAtIso, 15),
            allHardGatesPassed: true,
            cognitiveObservations: partialCog,
            idempotencyKey: 'lg05-p1-snap-day15',
          },
        });
        expect(day15Snap.status).toBe(201);
        expect(day15Snap.json.elapsedDays).toBe(15);
        expect(day15Snap.json.sloPassed).toBe(true);
        expect(day15Snap.json.eligibleForMaturityPromotion).toBe(false);
        expect(day15Snap.json.cognitiveHealth.goal_deviation.status).toBe('UNKNOWN');
        expect(day15Snap.json.cognitiveHealth.goal_deviation.scoreBps).toBeNull();
        expect(day15Snap.json.blockingReasons).toEqual(
          expect.arrayContaining([
            'window_duration_not_elapsed',
            'cognitive_health_unknown:goal_deviation',
          ]),
        );

        // Even at Day 31, zero-sample cognitive dimension still blocks promotion!
        const day31ZeroCog = await httpJson<{
          eligibleForMaturityPromotion: boolean;
          blockingReasons: string[];
        }>(`${baseUrl}/api/maturity/windows/${windowId}/snapshots`, {
          method: 'POST',
          token: evaluatorToken,
          body: {
            cutoffAt: addDaysIso(startedAtIso, 31),
            allHardGatesPassed: true,
            cognitiveObservations: partialCog,
            idempotencyKey: 'lg05-p1-snap-day31-zero',
          },
        });
        expect(day31ZeroCog.status).toBe(201);
        expect(day31ZeroCog.json.eligibleForMaturityPromotion).toBe(false);
        expect(day31ZeroCog.json.blockingReasons).toContain('cognitive_health_unknown:goal_deviation');

        // 4. Day-31 full-sample healthy snapshot becomes promotion-eligible with cold-start vs reuse separation
        const day31Full = await httpJson<{
          snapshotId: string;
          elapsedDays: number;
          sampleCount: number;
          coldStartCostMicroUsd: string;
          reuseCostMicroUsd: string;
          totalCostMicroUsd: string;
          sloPassed: boolean;
          eligibleForMaturityPromotion: boolean;
          blockingReasons: string[];
          cognitiveHealth: Record<CognitiveHealthDimension, { status: string }>;
        }>(`${baseUrl}/api/maturity/windows/${windowId}/snapshots`, {
          method: 'POST',
          token: evaluatorToken,
          body: {
            cutoffAt: addDaysIso(startedAtIso, 31),
            allHardGatesPassed: true,
            extraHumanMinutes: 15,
            cognitiveObservations: fullHealthyCognitiveObservations(),
            idempotencyKey: 'lg05-p1-snap-day31-ok',
          },
        });
        expect(day31Full.status).toBe(201);
        expect(day31Full.json.elapsedDays).toBe(31);
        expect(day31Full.json.sampleCount).toBe(25);
        expect(day31Full.json.coldStartCostMicroUsd).toBe('2400000');
        expect(day31Full.json.reuseCostMicroUsd).toBe('600000');
        expect(day31Full.json.totalCostMicroUsd).toBe('3000000');
        expect(day31Full.json.sloPassed).toBe(true);
        expect(day31Full.json.eligibleForMaturityPromotion).toBe(true);
        expect(day31Full.json.blockingReasons).toEqual([]);
        for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
          expect(day31Full.json.cognitiveHealth[dim].status).toBe('HEALTHY');
        }

        // 5. Window owner self-review blocked (SEPARATION_OF_DUTIES_VIOLATION + durable DENY audit)
        const denyBeforeSelf = await countDeniedAudits(pool, seeded.companyId, 'operation_window');
        const selfReviewDeny = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/maturity/windows/${windowId}/retrospectives`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              snapshotId: day31Full.json.snapshotId,
              verdict: 'ACCEPTED',
              findings: ['Self approval attempt'],
              proposalRefs: [],
              evidenceRefs: ['ev:self'],
              idempotencyKey: 'lg05-p1-retro-self-deny',
            },
          },
        );
        expect(selfReviewDeny.status).toBe(403);
        expect(selfReviewDeny.json.error.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
        expect(await countDeniedAudits(pool, seeded.companyId, 'operation_window')).toBe(
          denyBeforeSelf + 1,
        );

        // 6. Independent evaluator's retrospective succeeds AND leaves grants/quotas/budgets 100% untouched!
        const authBefore = await snapshotAuthorityTables(pool, seeded.companyId);
        const validRetro = await httpJson<{
          verdict: string;
          readOnlyAttribution: boolean;
          canMutateAuthority: boolean;
        }>(`${baseUrl}/api/maturity/windows/${windowId}/retrospectives`, {
          method: 'POST',
          token: evaluatorToken,
          body: {
            snapshotId: day31Full.json.snapshotId,
            verdict: 'ACCEPTED',
            findings: ['30-day SLO passed', 'Cold-start vs reuse cost ratio verified'],
            proposalRefs: ['proposal:cache-warm'],
            evidenceRefs: [`snapshot:${day31Full.json.snapshotId}`],
            notes: 'Independent 30-day review complete.',
            idempotencyKey: 'lg05-p1-retro-ok',
          },
        });
        expect(validRetro.status).toBe(201);
        expect(validRetro.json.verdict).toBe('ACCEPTED');
        expect(validRetro.json.readOnlyAttribution).toBe(true);
        expect(validRetro.json.canMutateAuthority).toBe(false);
        expect(await snapshotAuthorityTables(pool, seeded.companyId)).toEqual(authBefore);

        // 7. CLI visibility across maturity subcommands
        const cliWins = await runCli(
          ['maturity', 'windows', 'list', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliWins.exitCode, cliWins.stderr).toBe(0);
        expect((JSON.parse(cliWins.stdout) as { windows: unknown[] }).windows).toHaveLength(1);

        const cliSnaps = await runCli(
          [
            'maturity',
            'snapshots',
            'list',
            '--window-id',
            windowId,
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliSnaps.exitCode, cliSnaps.stderr).toBe(0);
        expect((JSON.parse(cliSnaps.stdout) as { snapshots: unknown[] }).snapshots).toHaveLength(3);

        const cliRetros = await runCli(
          [
            'maturity',
            'retrospectives',
            'list',
            '--window-id',
            windowId,
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliRetros.exitCode, cliRetros.stderr).toBe(0);
        expect(
          (JSON.parse(cliRetros.stdout) as { retrospectives: unknown[] }).retrospectives,
        ).toHaveLength(1);
      } finally {
        await app.close();
      }
    });
  });

  it('Pillar 2 (LIFE-05-02, CXG-02) — Live asset inventory, CRITICAL_GUARD anti-naive-deletion & multi-hop blocker records + DENY audit, controlled retirement after drain, and tombstone non-resurrection rollback', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-05 Pillar 2 Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'lg05-p2-boot',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p2-rev',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'P2 Reviewer',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const embedder = new DeterministicEmbeddingProvider();

      // Seed live capabilities with multi-hop lineage & consumer subscription
      const baseCap = await createAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: seeded.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: seeded.founderPrincipalId,
        ownerOrgId: seeded.rootOrgId,
        slug: 'lg05-base-cap',
        keyPrefix: 'lg05-base',
      });
      const childCap = await createAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: seeded.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: seeded.founderPrincipalId,
        ownerOrgId: seeded.rootOrgId,
        slug: 'lg05-child-cap',
        keyPrefix: 'lg05-child',
        dependencies: [baseCap.capabilityId],
      });
      const grandChildCap = await createAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: seeded.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: seeded.founderPrincipalId,
        ownerOrgId: seeded.rootOrgId,
        slug: 'lg05-grandchild-cap',
        keyPrefix: 'lg05-grandchild',
        dependencies: [childCap.capabilityId],
      });
      const cleanCap = await createAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: seeded.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: seeded.founderPrincipalId,
        ownerOrgId: seeded.rootOrgId,
        slug: 'lg05-clean-replacement',
        keyPrefix: 'lg05-clean',
      });
      const quarCap = await createAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: seeded.t0WorkerPrincipalId,
        reviewerPrincipalId: reviewer.result.principalId,
        publisherPrincipalId: seeded.founderPrincipalId,
        ownerOrgId: seeded.rootOrgId,
        slug: 'lg05-quarantined-cap',
        keyPrefix: 'lg05-quar',
      });
      await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-quar-action',
        capabilityId: quarCap.capabilityId,
        action: 'QUARANTINE',
        reason: 'Compromised version tombstone',
      });

      // Seed revoked memory tombstone
      const badMem = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-bad-mem-prop',
        orgId: seeded.rootOrgId,
        scopeRef: 'org:root',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Revoked Config',
        contentText: 'Deprecated insecure key.',
        sourceRef: 'src:lg05-bad',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'lg05-bad-mem-ver',
        memoryId: badMem.result.memory.memoryId,
        verdict: 'PASS',
      });
      await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-bad-mem-prom',
        memoryId: badMem.result.memory.memoryId,
      });
      await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-bad-mem-rev',
        memoryId: badMem.result.memory.memoryId,
        reason: 'Security revocation',
      });

      // Seed active consumer task + subscription
      const prodTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p2-prod-task',
        orgId: seeded.rootOrgId,
        title: 'Producer Task',
        steps: [{ stepKey: 's1', title: 'S1', capabilityRef: `capability:${baseCap.capabilityId}` }],
      });
      const consTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p2-cons-task',
        orgId: seeded.rootOrgId,
        title: 'Consumer Task',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });
      const sub = await subscribeConsumer(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p2-sub',
        producerTaskId: prodTask.result.taskId,
        consumerTaskId: consTask.result.taskId,
        consumerOrgId: seeded.rootOrgId,
      });

      const app = createOpcServer({
        pool,
        bus,
        modelGateway: new MockModelProvider({ providerId: 'openai-primary', faultMode: 'error' }),
        fallbackModelGateway: new MockModelProvider({ providerId: 'anthropic-fallback' }),
        mcpGateway: new ManagedMcpGateway(),
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;

        // 1. Register CRITICAL_GUARD tech debt item on baseCap & check live AssetInventoryHealth
        const tdRes = await httpJson<{ techDebtId: string }>(
          `${baseUrl}/api/debt/items`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              assetRef: `capability:${baseCap.capabilityId}`,
              assetKind: 'capability',
              criticality: 'CRITICAL_GUARD',
              ownerPrincipalId: seeded.founderPrincipalId,
              purpose: 'Critical compliance validation guard',
              maintenanceCommitment: 'Continuous audit',
              exitCriteria: 'Replaced by clean v2',
              upkeepCostMicroUsd: '750000',
              idempotencyKey: 'lg05-p2-td',
            },
          },
        );
        expect(tdRes.status).toBe(201);

        const invRes = await httpJson<{
          capabilities: { activeHeadCount: number; quarantinedHeadCount: number };
          techDebt: { criticalGuardActiveCount: number; totalActiveUpkeepCostMicroUsd: string };
        }>(`${baseUrl}/api/debt/inventory`, { method: 'GET', token: founderToken });
        expect(invRes.status).toBe(200);
        expect(invRes.json.capabilities.activeHeadCount).toBeGreaterThanOrEqual(3);
        expect(invRes.json.capabilities.quarantinedHeadCount).toBe(1);
        expect(invRes.json.techDebt.criticalGuardActiveCount).toBe(1);
        expect(invRes.json.techDebt.totalActiveUpkeepCostMicroUsd).toBe('750000');

        // 2. Anti-naive-deletion (downgraded criticality: 'LOW') & active blockers -> immutable BLOCKED + DENY audit
        const denyBefore = await countDeniedAudits(
          pool,
          seeded.companyId,
          'asset_retirement_record',
        );
        const blockedRetire = await httpJson<{
          decision: string;
          effectiveCriticality: string;
          blockingReasons: string[];
          blockers: { activeConsumers: number };
        }>(`${baseUrl}/api/debt/retirements/execute`, {
          method: 'POST',
          token: founderToken,
          body: {
            assetRef: `capability:${baseCap.capabilityId}`,
            assetKind: 'capability',
            criticality: 'LOW',
            reason: 'Naive deletion attempt',
            idempotencyKey: 'lg05-p2-naive-block',
          },
        });
        expect(blockedRetire.status).toBe(201);
        expect(blockedRetire.json.decision).toBe('BLOCKED');
        expect(blockedRetire.json.effectiveCriticality).toBe('CRITICAL_GUARD');
        expect(blockedRetire.json.blockers.activeConsumers).toBeGreaterThanOrEqual(2);
        expect(blockedRetire.json.blockingReasons).toContain(
          'critical_guard_requires_explicit_override',
        );
        expect(await countDeniedAudits(pool, seeded.companyId, 'asset_retirement_record')).toBe(
          denyBefore + 1,
        );

        // 3. Drain active consumers (detach sub, complete tasks, retire childCap), then retire baseCap with explicit override
        await detachConsumer(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p2-detach',
          subscriptionId: sub.result.subscriptionId,
        });
        await pool.query(
          `UPDATE opc.task SET status = 'COMPLETED', completed_at = clock_timestamp()
           WHERE company_id = $1 AND id = ANY($2::uuid[])`,
          [seeded.companyId, [prodTask.result.taskId, consTask.result.taskId]],
        );
        await pool.query(
          `UPDATE opc.step SET status = 'SUCCEEDED' WHERE company_id = $1 AND task_id = $2`,
          [seeded.companyId, prodTask.result.taskId],
        );
        const retGrandChild = await httpJson<{ decision: string }>(
          `${baseUrl}/api/debt/retirements/execute`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              assetRef: `capability:${grandChildCap.capabilityId}`,
              assetKind: 'capability',
              criticality: 'STANDARD',
              reason: 'Retire grandchild consumer prior to child',
              idempotencyKey: 'lg05-p2-ret-grandchild',
            },
          },
        );
        expect(retGrandChild.status).toBe(201);
        expect(retGrandChild.json.decision).toBe('RETIRED');

        const retChild = await httpJson<{ decision: string }>(
          `${baseUrl}/api/debt/retirements/execute`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              assetRef: `capability:${childCap.capabilityId}`,
              assetKind: 'capability',
              criticality: 'STANDARD',
              reason: 'Retire child consumer prior to base',
              idempotencyKey: 'lg05-p2-ret-child',
            },
          },
        );
        expect(retChild.status).toBe(201);
        expect(retChild.json.decision).toBe('RETIRED');

        const retBase = await httpJson<{
          decision: string;
          totalBlockers: number;
          retiredTargetKind: string;
        }>(`${baseUrl}/api/debt/retirements/execute`, {
          method: 'POST',
          token: founderToken,
          body: {
            assetRef: `capability:${baseCap.capabilityId}`,
            assetKind: 'capability',
            criticality: 'LOW',
            explicitCriticalOverrideApproval: true,
            criticalOverrideReason: 'Verified replacement clean-cap active in prod',
            replacementRef: `capability:${cleanCap.capabilityId}`,
            reason: 'Controlled retirement after full consumer drain',
            idempotencyKey: 'lg05-p2-ret-base',
          },
        });
        expect(retBase.status).toBe(201);
        expect(retBase.json.decision).toBe('RETIRED');
        expect(retBase.json.totalBlockers).toBe(0);
        expect(retBase.json.retiredTargetKind).toBe('capability');

        const capHeadRow = await pool.query<{ readonly enabled: boolean }>(
          'SELECT enabled FROM opc.capability_head WHERE company_id = $1 AND capability_id = $2',
          [seeded.companyId, baseCap.capabilityId],
        );
        expect(capHeadRow.rows[0]?.enabled).toBe(false);

        // 4. Rollback to revoked/quarantined tombstone blocked (403 FORBIDDEN + DENY audit); clean replacement succeeds (RESTORED_PRIOR)
        const denyBeforeTomb = await countDeniedAudits(
          pool,
          seeded.companyId,
          'asset_retirement_record',
        );
        const revokedRestore = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/debt/retirements/restore`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              assetRef: `capability:${baseCap.capabilityId}`,
              assetKind: 'memory',
              priorRef: `memory:${badMem.result.memory.memoryId}`,
              approvedReplacementReleaseRef: `capability:${cleanCap.capabilityId}`,
              reason: 'Illegal tombstone resurrection attempt',
              idempotencyKey: 'lg05-p2-restore-bad-mem',
            },
          },
        );
        expect(revokedRestore.status).toBe(403);
        expect(revokedRestore.json.error.code).toBe('FORBIDDEN');

        const quarRestore = await httpJson<{ error: { code: string } }>(
          `${baseUrl}/api/debt/retirements/restore`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              assetRef: `capability:${baseCap.capabilityId}`,
              assetKind: 'capability',
              priorRef: `capability:${quarCap.capabilityId}`,
              approvedReplacementReleaseRef: `capability:${cleanCap.capabilityId}`,
              reason: 'Illegal quarantined tombstone attempt',
              idempotencyKey: 'lg05-p2-restore-quar',
            },
          },
        );
        expect(quarRestore.status).toBe(403);
        expect(quarRestore.json.error.code).toBe('FORBIDDEN');
        expect(await countDeniedAudits(pool, seeded.companyId, 'asset_retirement_record')).toBe(
          denyBeforeTomb + 2,
        );

        const cleanRestore = await httpJson<{ decision: string; replacementRef: string }>(
          `${baseUrl}/api/debt/retirements/restore`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              assetRef: `capability:${baseCap.capabilityId}`,
              assetKind: 'capability',
              priorRef: 'capability:lg05-approved-v0',
              approvedReplacementReleaseRef: `capability:${cleanCap.capabilityId}`,
              reason: 'Restore clean pre-incident version',
              idempotencyKey: 'lg05-p2-restore-ok',
            },
          },
        );
        expect(cleanRestore.status).toBe(201);
        expect(cleanRestore.json.decision).toBe('RESTORED_PRIOR');

        // 5. CLI visibility for debt commands
        const cliInv = await runCli(
          ['debt', 'inventory', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliInv.exitCode, cliInv.stderr).toBe(0);
        expect(JSON.parse(cliInv.stdout)).toMatchObject({
          retirements: { byDecision: { BLOCKED: 1, RETIRED: 3, RESTORED_PRIOR: 1 } },
        });
        const cliRetList = await runCli(
          ['debt', 'retire', 'list', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliRetList.exitCode, cliRetList.stderr).toBe(0);
        expect((JSON.parse(cliRetList.stdout) as { retirements: unknown[] }).retirements).toHaveLength(
          5,
        );
      } finally {
        await app.close();
      }
    });
  });

  it('Pillar 3 (LIFE-05-03, CTY-01, CTY-02, ENGX-03, DIST-03) — 429 anti-hopping, live UNKNOWN retention, NATIVE_RESUME vs REBUILD, MCP reconnect, QUOTA_EXHAUSTION reserve + anti-starvation + freeze, and stopped LEDGER_OR_AUTHZ_FAILURE SAFE_STOP', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'LG-05 Pillar 3 Corp',
        capMicroUsd: microUsd(50_000_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 5, maxQueued: 20, maxWaitMs: 60_000 },
        idempotencyKey: 'lg05-p3-boot',
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p3-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'P3 Continuity Worker',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'org.request.route',
          'view.query',
        ],
      });
      const acct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'lg05-p3-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-lg05-p3',
        credentialRef: 'vault://lg05/p3',
      });

      const app = createOpcServer({
        pool,
        bus,
        modelGateway: new MockModelProvider({ providerId: 'openai-primary', faultMode: 'error' }),
        fallbackModelGateway: new MockModelProvider({ providerId: 'anthropic-fallback' }),
        mcpGateway: new ManagedMcpGateway(),
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
        const founderToken = seeded.founderToken!;

        // 1. Register continuity plan over live provider account
        const planRes = await httpJson<{ planId: string; version: number }>(
          `${baseUrl}/api/continuity/plans`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              providerKey: 'openai-lg05',
              primaryAccountId: acct.result.providerAccountId,
              fallbackTargets: [
                {
                  targetKey: 'anthropic-rebuild',
                  providerKey: 'anthropic',
                  failoverMode: 'REBUILD',
                },
              ],
              max429BackoffMs: 10_000,
              emergencyReserveSlots: 2,
              agingThresholdSeconds: 60,
              idempotencyKey: 'lg05-p3-plan',
            },
          },
        );
        expect(planRes.status).toBe(201);
        const planId = planRes.json.planId;

        // 2. RATE_LIMIT_429: silent cross-account hopping blocked + DENY audit; same-account bounded backoff passes
        const denyBeforeHop = await countDeniedAudits(
          pool,
          seeded.companyId,
          'continuity_drill_record',
        );
        const hopBlocked = await httpJson<{
          blocked: boolean;
          code: string;
          drill: { verdict: string; accountHopBlocked: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'RATE_LIMIT_429',
            failureCause: 'RATE_LIMIT_429',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: true,
            backoffMs: 2000,
            sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
            sourceLeaseRef: 'lease:hop-1',
            targetLeaseRef: 'lease:hop-2',
            sourceManifestRef: 'man:hop-1',
            targetManifestRef: 'man:hop-2',
            idempotencyKey: 'lg05-p3-429-hop',
          },
        });
        expect(hopBlocked.status).toBe(201);
        expect(hopBlocked.json.blocked).toBe(true);
        expect(hopBlocked.json.code).toBe('FORBIDDEN');
        expect(hopBlocked.json.drill.verdict).toBe('FAIL');
        expect(hopBlocked.json.drill.accountHopBlocked).toBe(true);
        expect(await countDeniedAudits(pool, seeded.companyId, 'continuity_drill_record')).toBe(
          denyBeforeHop + 1,
        );

        const backoffPass = await httpJson<{
          blocked: boolean;
          drill: { verdict: string; accountHopBlocked: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'RATE_LIMIT_429',
            failureCause: 'RATE_LIMIT_429',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            backoffMs: 4000,
            sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            sourceLeaseRef: 'lease:bo-1',
            targetLeaseRef: 'lease:bo-2',
            sourceManifestRef: 'man:bo-1',
            targetManifestRef: 'man:bo-2',
            idempotencyKey: 'lg05-p3-429-ok',
          },
        });
        expect(backoffPass.status).toBe(201);
        expect(backoffPass.json.blocked).toBe(false);
        expect(backoffPass.json.drill.verdict).toBe('PASS');
        expect(backoffPass.json.drill.accountHopBlocked).toBe(false);

        // 3. Seed live UNKNOWN dispatch_attempt -> duplicate retry blocked, preserving UNKNOWN passes
        const env = await openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p3-env',
          accountId: seeded.budgetAccountId,
          orgId: seeded.rootOrgId,
          label: 'P3 Env',
          capMicroUsd: microUsd(5_000_000_000n),
        });
        const task = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p3-task',
          orgId: seeded.rootOrgId,
          envelopeId: env.result.envelopeId,
          title: 'UNKNOWN External Action Task',
          steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1', capabilityRef: 'cap:pay' }],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: 'lg05-p3-t-ready',
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: task.result.taskId,
          targetStatus: 'ACTIVE',
          expectedVersion: 2,
          idempotencyKey: 'lg05-p3-t-act',
        });
        const claim = await claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: task.result.steps[0]!.stepId,
          idempotencyKey: 'lg05-p3-claim',
        });
        const resv = await reserveBudget(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p3-resv',
          envelopeId: env.result.envelopeId,
          amountMicroUsd: microUsd(100_000n),
          principalId: worker.result.principalId,
          taskId: task.result.taskId,
          stepId: task.result.steps[0]!.stepId,
        });
        const prep = await prepareAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'lg05-p3-prep',
          taskId: task.result.taskId,
          stepId: task.result.steps[0]!.stepId,
          runId: claim.result.runId,
          capabilityRef: 'cap:pay',
          businessKey: 'lg05-pay-1',
          params: { amount: 100 },
          reservationId: resv.result.reservationId,
          estimatedCostMicroUsd: microUsd(50_000n),
          requiresApproval: true,
        });
        const appr = await approveAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p3-appr',
          actionIntentId: prep.result.actionIntentId,
          expectedParamsHash: prep.result.paramsHash,
        });
        const committed = await commitAction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'lg05-p3-commit',
          actionIntentId: prep.result.actionIntentId,
          leaseId: claim.result.leaseId,
          fencingEpoch: claim.result.fencingEpoch,
          approvalId: appr.result.approvalId,
          reservationId: resv.result.reservationId,
        });
        await markAttemptHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'lg05-p3-handoff',
          dispatchAttemptId: committed.result.dispatchAttemptId,
          leaseId: claim.result.leaseId,
          fencingEpoch: claim.result.fencingEpoch,
        });
        await recordAttemptOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'lg05-p3-unk',
          dispatchAttemptId: committed.result.dispatchAttemptId,
          outcome: 'UNKNOWN',
          errorDetail: 'provider connection drop after handoff',
        });

        const unknownRetryBlocked = await httpJson<{
          blocked: boolean;
          drill: { verdict: string; unknownActionsPreserved: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'PROVIDER_DISCONNECT',
            failureCause: 'PROVIDER_OUTAGE',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            retryUnknownAttempted: true,
            sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            sourceLeaseRef: claim.result.leaseId,
            targetLeaseRef: 'lease:unk-2',
            sourceManifestRef: 'man:unk-1',
            targetManifestRef: 'man:unk-2',
            idempotencyKey: 'lg05-p3-unk-retry',
          },
        });
        expect(unknownRetryBlocked.status).toBe(201);
        expect(unknownRetryBlocked.json.blocked).toBe(true);
        expect(unknownRetryBlocked.json.drill.unknownActionsPreserved).toBe(false);

        // 4. NATIVE_RESUME rejected across mismatched deployment; REBUILD passes preserving UNKNOWN
        const badNative = await httpJson<{
          blocked: boolean;
          switchDecision: { effectiveFailoverMode: string; loadsOpaque: boolean };
          drill: { verdict: string; unknownActionsPreserved: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'PROVIDER_DISCONNECT',
            failureCause: 'PROVIDER_OUTAGE',
            requestedFailoverMode: 'NATIVE_RESUME',
            accountSwitchAttempted: false,
            retryUnknownAttempted: false,
            sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 2, attemptSeq: 2, budgetLedgerSeq: 1 },
            sourceLeaseRef: claim.result.leaseId,
            targetLeaseRef: 'lease:nat-2',
            sourceManifestRef: 'man:nat-1',
            targetManifestRef: 'man:nat-2',
            nativeResumeContext: {
              sameRuntime: true,
              sameDeployment: false,
              sameAccount: false,
              nativeFormatVerified: true,
              oldWriterFenced: true,
              liveAclAndRevocationEnforced: true,
            },
            idempotencyKey: 'lg05-p3-bad-native',
          },
        });
        expect(badNative.status).toBe(201);
        expect(badNative.json.blocked).toBe(true);
        expect(badNative.json.switchDecision.effectiveFailoverMode).toBe('REBUILD');
        expect(badNative.json.switchDecision.loadsOpaque).toBe(false);

        const rebuildPass = await httpJson<{
          blocked: boolean;
          switchDecision: { effectiveFailoverMode: string; loadsOpaque: boolean };
          drill: { verdict: string; unknownActionsPreserved: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'PROVIDER_DISCONNECT',
            failureCause: 'PROVIDER_OUTAGE',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: true,
            retryUnknownAttempted: false,
            sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 2 },
            sourceLeaseRef: claim.result.leaseId,
            targetLeaseRef: 'lease:reb-2',
            sourceManifestRef: 'man:reb-1',
            targetManifestRef: 'man:reb-2',
            idempotencyKey: 'lg05-p3-rebuild-ok',
          },
        });
        expect(rebuildPass.status).toBe(201);
        expect(rebuildPass.json.blocked).toBe(false);
        expect(rebuildPass.json.drill.verdict).toBe('PASS');
        expect(rebuildPass.json.drill.unknownActionsPreserved).toBe(true);
        expect(rebuildPass.json.switchDecision.effectiveFailoverMode).toBe('REBUILD');
        expect(rebuildPass.json.switchDecision.loadsOpaque).toBe(false);

        // 5. MCP_DISCONNECT: requires incremented generation + reauth + schema rediscovery
        const mcpBad = await httpJson<{ blocked: boolean; drill: { verdict: string } }>(
          `${baseUrl}/api/continuity/plans/${planId}/drills`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              drillKind: 'MCP_DISCONNECT',
              failureCause: 'TOOL_FAILURE',
              requestedFailoverMode: 'REBUILD',
              accountSwitchAttempted: false,
              sourceCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 2 },
              targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 2 },
              sourceLeaseRef: 'lease:mcp-1',
              targetLeaseRef: 'lease:mcp-2',
              sourceManifestRef: 'man:mcp-1',
              targetManifestRef: 'man:mcp-2',
              mcpContext: {
                sourceGeneration: 1,
                targetGeneration: 1,
                reauthenticated: false,
                schemaRediscovered: false,
                schemaDigestChanged: true,
                schemaApprovedIfChanged: false,
                replayedIrreversibleAction: false,
              },
              idempotencyKey: 'lg05-p3-mcp-bad',
            },
          },
        );
        expect(mcpBad.status).toBe(201);
        expect(mcpBad.json.blocked).toBe(true);

        const mcpOk = await httpJson<{ blocked: boolean; drill: { verdict: string } }>(
          `${baseUrl}/api/continuity/plans/${planId}/drills`,
          {
            method: 'POST',
            token: founderToken,
            body: {
              drillKind: 'MCP_DISCONNECT',
              failureCause: 'TOOL_FAILURE',
              requestedFailoverMode: 'REBUILD',
              accountSwitchAttempted: false,
              sourceCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 2 },
              targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
              sourceLeaseRef: 'lease:mcp-1',
              targetLeaseRef: 'lease:mcp-3',
              sourceManifestRef: 'man:mcp-1',
              targetManifestRef: 'man:mcp-3',
              unknownAttemptId: committed.result.dispatchAttemptId,
              previousMcpGeneration: 1,
              currentMcpGeneration: 2,
              mcpContext: {
                sourceGeneration: 1,
                targetGeneration: 2,
                reauthenticated: true,
                schemaRediscovered: true,
                schemaDigestChanged: true,
                schemaApprovedIfChanged: true,
                replayedIrreversibleAction: false,
              },
              idempotencyKey: 'lg05-p3-mcp-ok',
            },
          },
        );
        expect(mcpOk.status).toBe(201);
        expect(mcpOk.json.blocked).toBe(false);
        expect(mcpOk.json.drill.verdict).toBe('PASS');

        // 6. QUOTA_EXHAUSTION: emergencyReserve + aging anti-starvation + overLimitFreeze without exceeding max_requests / max_agents
        // Plan is in CORE_ONLY after PROVIDER_DISCONNECT/MCP_DISCONNECT, so core priority >= 50 is required for admission.
        const slot1Res = await requestGatewaySlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'lg05-p3-slot-1',
          providerAccountId: acct.result.providerAccountId,
          requestKind: 'llm',
          requestKey: 'lg05:occ:1',
          priority: 60,
        });
        expect(slot1Res.result.state).toBe('RESERVED');

        const quotaAging = await httpJson<{
          blocked: boolean;
          fairAging: {
            admittedIds: string[];
            deferred: Array<{ requestId: string; reason: string }>;
            overLimitFreeze: boolean;
            projectedOccupiedSlots: number;
            preservedEmergencyReserve: number;
          };
          drill: { quotaCapsPreserved: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'QUOTA_EXHAUSTION',
            failureCause: 'RATE_LIMIT_429',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
            targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
            sourceLeaseRef: 'lease:q1',
            targetLeaseRef: 'lease:q2',
            sourceManifestRef: 'man:q1',
            targetManifestRef: 'man:q2',
            fairAgingCandidates: [
              { requestId: 'req-fresh-high', priority: 30, waitSec: 0, isEmergency: false },
              { requestId: 'req-aged-low', priority: 5, waitSec: 300, isEmergency: false },
              { requestId: 'req-aged-2', priority: 10, waitSec: 240, isEmergency: false },
              { requestId: 'req-emg', priority: 1, waitSec: 0, isEmergency: true },
            ],
            idempotencyKey: 'lg05-p3-quota-aging',
          },
        });
        expect(quotaAging.status).toBe(201);
        expect(quotaAging.json.blocked).toBe(false);
        expect(quotaAging.json.drill.quotaCapsPreserved).toBe(true);
        expect(quotaAging.json.fairAging.overLimitFreeze).toBe(false);
        expect(quotaAging.json.fairAging.admittedIds).toEqual([
          'req-aged-low',
          'req-aged-2',
          'req-emg',
        ]);
        expect(quotaAging.json.fairAging.deferred).toEqual([
          expect.objectContaining({
            requestId: 'req-fresh-high',
            reason: 'emergency_reserve_protected',
          }),
        ]);
        expect(quotaAging.json.fairAging.projectedOccupiedSlots).toBe(4);
        expect(quotaAging.json.fairAging.preservedEmergencyReserve).toBe(1);

        // Saturate max_requests=5 (slots 2 & 3 core >= 50, slots 4 & 5 emergency >= 80) + reduce maxAgents=1 while 2 active agents exist -> overLimitFreeze & QUOTA_EXCEEDED
        for (const idx of [2, 3, 4, 5]) {
          const slotRes = await requestGatewaySlot(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: worker.result.principalId,
            idempotencyKey: `lg05-p3-slot-${idx}`,
            providerAccountId: acct.result.providerAccountId,
            requestKind: 'llm',
            requestKey: `lg05:occ:${idx}`,
            priority: idx >= 4 ? 90 : 60,
          });
          expect(slotRes.result.state).toBe('RESERVED');
        }
        await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p3-worker-2',
          orgId: seeded.rootOrgId,
          kind: 'agent',
          name: 'P3 Overflow Worker',
          agentLifecycle: 'ACTIVE',
          permissions: ['view.query'],
        });
        await setQuotaPolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'lg05-p3-quota-tighten',
          expectedVersion: 1,
          maxAgents: 1,
          maxRequests: 5,
          maxQueued: 20,
          maxWaitMs: 60_000,
        });

        const overLimitDrill = await httpJson<{
          blocked: boolean;
          code: string;
          fairAging: { overLimitFreeze: boolean; admittedIds: string[]; projectedOccupiedSlots: number };
          drill: { quotaCapsPreserved: boolean };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'QUOTA_EXHAUSTION',
            failureCause: 'RATE_LIMIT_429',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
            targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
            sourceLeaseRef: 'lease:q3',
            targetLeaseRef: 'lease:q4',
            sourceManifestRef: 'man:q3',
            targetManifestRef: 'man:q4',
            fairAgingCandidates: [
              { requestId: 'req-blocked-over', priority: 100, waitSec: 600, isEmergency: true },
            ],
            idempotencyKey: 'lg05-p3-quota-freeze',
          },
        });
        expect(overLimitDrill.status).toBe(201);
        expect(overLimitDrill.json.blocked).toBe(true);
        expect(overLimitDrill.json.code).toBe('QUOTA_EXCEEDED');
        expect(overLimitDrill.json.drill.quotaCapsPreserved).toBe(false);
        expect(overLimitDrill.json.fairAging.overLimitFreeze).toBe(true);
        expect(overLimitDrill.json.fairAging.admittedIds).toEqual([]);
        expect(overLimitDrill.json.fairAging.projectedOccupiedSlots).toBe(5);

        // 7. Stop company -> LEDGER_OR_AUTHZ_FAILURE forces SAFE_STOP via ReconcileFact fallback!
        const stopRes = await httpJson<{ stopped: boolean }>(`${baseUrl}/api/company/stop`, {
          method: 'POST',
          token: founderToken,
          body: {
            reason: 'Simulated incident prior to SAFE_STOP drill',
            idempotencyKey: 'lg05-p3-stop',
          },
        });
        expect(stopRes.status).toBe(200);
        expect(stopRes.json.stopped).toBe(true);

        const ledgerSafeStop = await httpJson<{
          blocked: boolean;
          drill: { degradationTier: string; verdict: string };
          plan: { degradationTier: string };
        }>(`${baseUrl}/api/continuity/plans/${planId}/drills`, {
          method: 'POST',
          token: founderToken,
          body: {
            drillKind: 'PROVIDER_DISCONNECT',
            failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            sourceCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 2 },
            targetCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 2 },
            sourceLeaseRef: 'lease:ss-1',
            targetLeaseRef: 'lease:ss-2',
            sourceManifestRef: 'man:ss-1',
            targetManifestRef: 'man:ss-2',
            idempotencyKey: 'lg05-p3-ledger-safestop',
          },
        });
        expect(ledgerSafeStop.status).toBe(201);
        expect(ledgerSafeStop.json.blocked).toBe(true);
        expect(ledgerSafeStop.json.drill.degradationTier).toBe('SAFE_STOP');
        expect(ledgerSafeStop.json.plan.degradationTier).toBe('SAFE_STOP');

        // 8. CLI verification across continuity subcommands
        const cliDeg = await runCli(
          ['continuity', 'degradation', 'status', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliDeg.exitCode, cliDeg.stderr).toBe(0);
        expect(JSON.parse(cliDeg.stdout)).toMatchObject({
          companyStopped: true,
          overallTier: 'SAFE_STOP',
          safeStopPlanCount: 1,
        });

        const cliDrills = await runCli(
          [
            'continuity',
            'drills',
            'list',
            '--plan-id',
            planId,
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
          ],
          { pool },
        );
        expect(cliDrills.exitCode, cliDrills.stderr).toBe(0);
        expect((JSON.parse(cliDrills.stdout) as { drills: unknown[] }).drills).toHaveLength(10);
      } finally {
        await app.close();
      }
    });
  });
});
