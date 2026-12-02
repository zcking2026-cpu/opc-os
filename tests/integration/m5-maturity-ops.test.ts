import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COGNITIVE_HEALTH_DIMENSIONS,
  type CognitiveHealthDimension,
} from '../../packages/domain/src/index.js';
import {
  DeterministicEmbeddingProvider,
  formatPgVectorLiteral,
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
  reserveBudget,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  verifyStep,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  captureSloObservationSnapshot,
  listOperationWindows,
  listRetrospectives,
  listSloSnapshots,
  recordOperationalRetrospective,
  registerOperationWindow,
  transitionOperationWindow,
  type OperationWindowObjectives,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  operationWindowId,
  sloSnapshotId,
  stepId,
  taskId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

function fullHealthyCognitiveObservations(
  overrides: Partial<
    Record<CognitiveHealthDimension, { readonly sampleCount: number; readonly scoreBps: number }>
  > = {},
): Readonly<
  Partial<
    Record<CognitiveHealthDimension, { readonly sampleCount: number; readonly scoreBps: number }>
  >
> {
  const base: Record<
    CognitiveHealthDimension,
    { readonly sampleCount: number; readonly scoreBps: number }
  > = {
    knowledge_freshness: { sampleCount: 30, scoreBps: 9300 },
    context_anchor_completeness: { sampleCount: 30, scoreBps: 9400 },
    evidence_coverage: { sampleCount: 30, scoreBps: 9100 },
    prediction_calibration: { sampleCount: 30, scoreBps: 8900 },
    memory_conflict_rate: { sampleCount: 30, scoreBps: 9600 },
    capability_drift: { sampleCount: 30, scoreBps: 9000 },
    repetition_rate: { sampleCount: 30, scoreBps: 9200 },
    goal_deviation: { sampleCount: 30, scoreBps: 9500 },
  };
  return { ...base, ...overrides };
}

function defaultObjectives(
  overrides: Partial<OperationWindowObjectives> = {},
): OperationWindowObjectives {
  return {
    minRequiredSamples: 20,
    sloTargetSuccessBps: 9500,
    maxUnknownRateBps: 200,
    maxP95Ms: 1000,
    maxRpoMs: 5000,
    maxRtoMs: 30000,
    ...overrides,
  };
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

async function countDeniedAudits(
  pool: TestPool,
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

async function seedPassingRecoveryDrill(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly principalId: PrincipalId;
    readonly rpoMs: number;
    readonly rtoMs: number;
    readonly verdict?: 'REARM_CANDIDATE' | 'KEEP_STOPPED';
    readonly createdAtIso?: string;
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
  const createdAtSql = params.createdAtIso ?? new Date().toISOString();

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
      sha256Hex(`backup-${backupId}`),
      params.principalId,
      createdAtSql,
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
       '{"approved":true}'::jsonb, '{}'::jsonb, $8,
       $9, $10, $11::timestamptz
     )`,
    [
      params.companyId,
      drillId,
      backupId,
      recoveryEpoch,
      recoveryEpoch + 1,
      params.rpoMs,
      params.rtoMs,
      params.verdict ?? 'REARM_CANDIDATE',
      `inv://drill/${drillId}`,
      params.principalId,
      createdAtSql,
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
    readonly latenciesMs: readonly number[];
    readonly failedIndices?: ReadonlySet<number>;
    readonly businessScope?: string | null;
    readonly orgId?: string | null;
  },
): Promise<{ readonly taskId: string; readonly stepIds: readonly string[] }> {
  const targetTaskId = randomUUID();
  await pool.query(
    `INSERT INTO opc.task (
       company_id, id, org_id, business_scope, created_by_principal_id, owner_principal_id, title, status, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $5, 'SLO Sample Batch Task', 'ACTIVE', $6::timestamptz, $6::timestamptz)`,
    [
      params.companyId,
      targetTaskId,
      params.orgId ?? null,
      params.businessScope ?? null,
      params.creatorPrincipalId,
      params.startedAtIso,
    ],
  );

  const stepIds: string[] = [];
  const baseMs = Date.parse(params.startedAtIso);
  for (let i = 0; i < params.count; i += 1) {
    const sid = randomUUID();
    const rid = randomUUID();
    const isFailed = params.failedIndices?.has(i) === true;
    const latencyMs = params.latenciesMs[i % params.latenciesMs.length] ?? 100;
    const runStartIso = new Date(baseMs + i * 60_000 + 1000).toISOString();
    const runEndIso = new Date(baseMs + i * 60_000 + 1000 + latencyMs).toISOString();

    await pool.query(
      `INSERT INTO opc.step (
         company_id, id, task_id, step_key, title, status, assigned_principal_id, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)`,
      [
        params.companyId,
        sid,
        targetTaskId,
        `slo-step-${i + 1}`,
        `SLO Step ${i + 1}`,
        isFailed ? 'FAILED' : 'SUCCEEDED',
        params.workerPrincipalId,
        runStartIso,
        runEndIso,
      ],
    );

    await pool.query(
      `INSERT INTO opc.run (
         company_id, id, task_id, step_id, worker_principal_id, status, attempt_no,
         started_at, ended_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::timestamptz, $8::timestamptz, $7::timestamptz, $8::timestamptz)`,
      [
        params.companyId,
        rid,
        targetTaskId,
        sid,
        params.workerPrincipalId,
        isFailed ? 'FAILED' : 'SUCCEEDED',
        runStartIso,
        runEndIso,
      ],
    );
    stepIds.push(sid);
  }

  return { taskId: targetTaskId, stepIds };
}

async function snapshotAuthorityTables(pool: TestPool, companyIdValue: CompanyId) {
  const [grants, quota, accounts, envelopes, capHeads] = await Promise.all([
    pool.query(
      'SELECT * FROM opc.grant_record WHERE company_id = $1 ORDER BY id ASC',
      [companyIdValue],
    ),
    pool.query('SELECT * FROM opc.agent_quota_policy WHERE company_id = $1', [companyIdValue]),
    pool.query(
      'SELECT * FROM opc.budget_account WHERE company_id = $1 ORDER BY id ASC',
      [companyIdValue],
    ),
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

describe('M5 Task 3: 30/90-Day Rolling SLO Observation Windows, Cognitive Health Snapshots & Read-Only Retrospectives', () => {
  it('enforces PublishCapability RBAC, evaluator!=owner SoD, CAS versioning, and valid window lifecycle transitions on 30-day & 90-day windows', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Maturity Window Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-win-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Tenant B Corp',
        capMicroUsd: microUsd(2_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-win-b',
      });
      const bus = new CommandBus(pool);

      const agentWithCapPerm = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'p-agent-cap',
        kind: 'agent',
        name: 'Rogue Evolution Agent',
        permissions: ['capability.publish', 'view.query'],
      });
      const evaluator = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'p-eval-1',
        kind: 'human',
        name: 'Independent Reliability Reviewer',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });

      // Agent barred by PublishCapability kernel RBAC even when holding capability.publish grant!
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentWithCapPerm.result.principalId,
          idempotencyKey: 'win-agent-attempt',
          name: 'Agent Self Window',
          businessScope: 'core-ops',
          windowDays: 30,
          baselineRef: 'baseline:v1',
          metricPolicyVersion: 'policy:2026.12',
          objectives: defaultObjectives(),
          ownerPrincipalId: companyA.founderPrincipalId,
          evaluatorPrincipalId: evaluator.result.principalId,
        }),
        'FORBIDDEN',
      );

      // SoD: evaluator === owner rejected at app level + DENY audit logged
      const denyBefore = await countDeniedAudits(pool, companyA.companyId, 'operation_window');
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'win-self-eval',
          name: 'Self Evaluated Window',
          businessScope: 'core-ops',
          windowDays: 30,
          baselineRef: 'baseline:v1',
          metricPolicyVersion: 'policy:2026.12',
          objectives: defaultObjectives(),
          ownerPrincipalId: companyA.founderPrincipalId,
          evaluatorPrincipalId: companyA.founderPrincipalId,
        }),
        'VALIDATION_ERROR',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'operation_window')).toBe(
        denyBefore + 1,
      );

      // Cross-tenant principal rejected with NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'win-cross-tenant-eval',
          name: 'Cross Tenant Window',
          businessScope: 'core-ops',
          windowDays: 30,
          baselineRef: 'baseline:v1',
          metricPolicyVersion: 'policy:2026.12',
          objectives: defaultObjectives(),
          ownerPrincipalId: companyA.founderPrincipalId,
          evaluatorPrincipalId: companyB.founderPrincipalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Register pre-registered 30-day DRAFT window
      const win30 = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'win-30-draft',
        name: '30-Day Core Production SLO',
        businessScope: 'customer-fulfillment',
        windowDays: 30,
        baselineRef: 'baseline:2026-11',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: companyA.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
      });
      expect(win30.replayed).toBe(false);
      expect(win30.result.status).toBe('DRAFT');
      expect(win30.result.windowDays).toBe(30);
      expect(win30.result.startedAtIso).toBeNull();
      expect(win30.result.endsAtIso).toBeNull();
      expect(win30.result.version).toBe(1);

      // Idempotent replay
      const win30Replay = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'win-30-draft',
        name: '30-Day Core Production SLO',
        businessScope: 'customer-fulfillment',
        windowDays: 30,
        baselineRef: 'baseline:2026-11',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: companyA.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
      });
      expect(win30Replay.replayed).toBe(true);
      expect(win30Replay.result.windowId).toBe(win30.result.windowId);

      // Cannot capture snapshot on unstarted DRAFT window
      await expectOpcErrorCode(
        captureSloObservationSnapshot(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'snap-on-draft',
          windowId: win30.result.windowId,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Cannot transition DRAFT -> CLOSED directly
      await expectOpcErrorCode(
        transitionOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'win-draft-close-bad',
          windowId: win30.result.windowId,
          expectedVersion: 1,
          nextStatus: 'CLOSED',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Stale CAS expectedVersion rejected
      await expectOpcErrorCode(
        transitionOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'win-stale-cas',
          windowId: win30.result.windowId,
          expectedVersion: 99,
          nextStatus: 'ACTIVE',
        }),
        'CONFLICT_CAS',
      );

      // DRAFT -> ACTIVE
      const activated = await transitionOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'win-30-activate',
        windowId: win30.result.windowId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
        reason: 'Start 30-day rolling observation',
      });
      expect(activated.result.status).toBe('ACTIVE');
      expect(activated.result.startedAtIso).not.toBeNull();
      expect(activated.result.endsAtIso).toBeNull();
      expect(activated.result.version).toBe(2);

      // cutoffAt < started_at rejected
      const beforeStart = new Date(Date.parse(activated.result.startedAtIso!) - 1000).toISOString();
      await expectOpcErrorCode(
        captureSloObservationSnapshot(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'snap-before-start',
          windowId: win30.result.windowId,
          cutoffAt: beforeStart,
        }),
        'VALIDATION_ERROR',
      );

      // ACTIVE -> CLOSED
      const closed = await transitionOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'win-30-close',
        windowId: win30.result.windowId,
        expectedVersion: 2,
        nextStatus: 'CLOSED',
        reason: 'Window observation completed',
      });
      expect(closed.result.status).toBe('CLOSED');
      expect(closed.result.startedAtIso).toBe(activated.result.startedAtIso);
      expect(closed.result.endsAtIso).not.toBeNull();
      expect(closed.result.version).toBe(3);

      // Terminal CLOSED cannot transition further
      await expectOpcErrorCode(
        transitionOperationWindow(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'win-closed-abort-bad',
          windowId: win30.result.windowId,
          expectedVersion: 3,
          nextStatus: 'ABORTED',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Register 90-day window with startImmediately: true + verify outbox events
      const win90 = await registerOperationWindow(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'win-90-active',
        name: '90-Day Maturity Benchmark',
        businessScope: 'full-company',
        windowDays: 90,
        baselineRef: 'baseline:90d-v1',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives({ minRequiredSamples: 50 }),
        ownerPrincipalId: companyA.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      expect(win90.result.status).toBe('ACTIVE');
      expect(win90.result.windowDays).toBe(90);
      expect(win90.result.startedAtIso).not.toBeNull();

      const outboxRes = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type
         FROM opc.outbox_event
         WHERE company_id = $1
           AND event_type IN ('OPERATION_WINDOW_REGISTERED', 'OPERATION_WINDOW_TRANSITIONED')
         ORDER BY stream_sequence ASC`,
        [companyA.companyId],
      );
      expect(outboxRes.rows.map((r) => r.event_type)).toEqual([
        'OPERATION_WINDOW_REGISTERED',
        'OPERATION_WINDOW_TRANSITIONED',
        'OPERATION_WINDOW_TRANSITIONED',
        'OPERATION_WINDOW_REGISTERED',
      ]);
    });
  });

  it('blocks time-elapsed promotion when samples are insufficient, DR is missing, or any Cognitive Health dimension has 0 samples (UNKNOWN), and derives live memory_conflict_rate from opc.memory_conflict', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Zero Sample Honesty Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-honesty',
      });
      const bus = new CommandBus(pool);

      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-eval-honesty',
        kind: 'human',
        name: 'Honesty Reviewer',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-worker-honesty',
        kind: 'agent',
        name: 'Worker Honesty',
        permissions: ['task.create', 'step.claim', 'step.result.submit', 'view.query'],
      });

      const win = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-honesty',
        name: '30-Day Honesty Window',
        businessScope: '*',
        windowDays: 30,
        baselineRef: 'baseline:h1',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives({ minRequiredSamples: 25 }),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      const startedAtIso = win.result.startedAtIso!;
      const day35Iso = addDaysIso(startedAtIso, 35);

      // 1) Even at day 35 (elapsedDays=35 >= 30), 0 samples + missing DR + missing cognitive observations => NO promotion
      const emptySnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-empty-day35',
        windowId: win.result.windowId,
        cutoffAt: day35Iso,
      });
      expect(emptySnap.result.elapsedDays).toBe(35);
      expect(emptySnap.result.sampleCount).toBe(0);
      expect(emptySnap.result.sloPassed).toBe(false);
      expect(emptySnap.result.eligibleForMaturityPromotion).toBe(false);
      expect(emptySnap.result.blockingReasons).toContain('insufficient_samples');
      expect(emptySnap.result.blockingReasons).toContain('hard_gates_not_passed');
      expect(emptySnap.result.blockingReasons).toContain('rpo_exceeded');
      expect(emptySnap.result.blockingReasons).toContain('rto_exceeded');
      for (const dim of COGNITIVE_HEALTH_DIMENSIONS) {
        expect(emptySnap.result.cognitiveHealth[dim].status).toBe('UNKNOWN');
        expect(emptySnap.result.cognitiveHealth[dim].sampleCount).toBe(0);
        expect(emptySnap.result.cognitiveHealth[dim].scoreBps).toBeNull();
        expect(emptySnap.result.blockingReasons).toContain(`cognitive_health_unknown:${dim}`);
      }

      // 2) Seed 25 successful runs + passing DR drill, but omit goal_deviation & give repetition_rate sampleCount=0!
      await seedCompletedStepRuns(pool, {
        companyId: seeded.companyId,
        creatorPrincipalId: seeded.founderPrincipalId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso,
        count: 25,
        latenciesMs: [50, 80, 120, 150, 200],
      });
      await seedPassingRecoveryDrill(pool, {
        companyId: seeded.companyId,
        principalId: evaluator.result.principalId,
        rpoMs: 1000,
        rtoMs: 5000,
        createdAtIso: addDaysIso(startedAtIso, 1),
      });

      const partialCognitive = fullHealthyCognitiveObservations({
        repetition_rate: { sampleCount: 0, scoreBps: 10000 }, // 0 samples MUST be UNKNOWN even if scoreBps=10000!
      });
      const partialWithoutGoal: Partial<
        Record<CognitiveHealthDimension, { readonly sampleCount: number; readonly scoreBps: number }>
      > = { ...partialCognitive };
      delete partialWithoutGoal.goal_deviation;

      const partialSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-partial-cog-day35',
        windowId: win.result.windowId,
        cutoffAt: day35Iso,
        cognitiveObservations: partialWithoutGoal,
      });
      expect(partialSnap.result.sloPassed).toBe(true);
      expect(partialSnap.result.eligibleForMaturityPromotion).toBe(false);
      expect(partialSnap.result.cognitiveHealth.repetition_rate.status).toBe('UNKNOWN');
      expect(partialSnap.result.cognitiveHealth.repetition_rate.scoreBps).toBeNull();
      expect(partialSnap.result.cognitiveHealth.goal_deviation.status).toBe('UNKNOWN');
      expect(partialSnap.result.blockingReasons).toContain('cognitive_health_unknown:repetition_rate');
      expect(partialSnap.result.blockingReasons).toContain('cognitive_health_unknown:goal_deviation');

      // 3) Live DB opc.memory_conflict detection: seed 4 memory revisions + 2 OPEN conflicts -> 50% healthy (5000 bps -> UNHEALTHY)
      const embedder = new DeterministicEmbeddingProvider();
      const vec = formatPgVectorLiteral(await embedder.embed('memory conflict signal'));
      const memIds: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const mid = randomUUID();
        memIds.push(mid);
        await pool.query(
          `INSERT INTO opc.memory_identity (
             company_id, id, owner_principal_id, scope_ref, fact_key, purpose, rights_ref
           ) VALUES ($1, $2, $3, 'company:shared', $4, 'ops', 'rights:internal')`,
          [seeded.companyId, mid, seeded.founderPrincipalId, `fact-${i}`],
        );
        await pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, recorded_at, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
             'Fact', 'Content', $4, 'src:ops', 'rights:internal', $5,
             $6::timestamptz, $6::timestamptz, $7::vector, 'det-v1', to_tsvector('english', 'Content')
           )`,
          [
            seeded.companyId,
            randomUUID(),
            mid,
            sha256Hex(`mem-${i}`),
            seeded.founderPrincipalId,
            addDaysIso(startedAtIso, 2),
            vec,
          ],
        );
      }
      await pool.query(
        `INSERT INTO opc.memory_conflict (
           company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status, created_at
         ) VALUES
           ($1, $2, 'company:shared', 'k1', $4, $5, 'OPEN', $8::timestamptz),
           ($1, $3, 'company:shared', 'k2', $6, $7, 'OPEN', $8::timestamptz)`,
        [
          seeded.companyId,
          randomUUID(),
          randomUUID(),
          memIds[0],
          memIds[1],
          memIds[2],
          memIds[3],
          addDaysIso(startedAtIso, 3),
        ],
      );

      const obsWithoutConflict = { ...fullHealthyCognitiveObservations() };
      const { memory_conflict_rate: _omit, ...obs7 } = obsWithoutConflict;
      const conflictSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-conflict-day35',
        windowId: win.result.windowId,
        cutoffAt: day35Iso,
        cognitiveObservations: obs7,
      });
      expect(conflictSnap.result.cognitiveHealth.memory_conflict_rate.sampleCount).toBe(4);
      expect(conflictSnap.result.cognitiveHealth.memory_conflict_rate.scoreBps).toBe(5000);
      expect(conflictSnap.result.cognitiveHealth.memory_conflict_rate.status).toBe('UNHEALTHY');
      expect(conflictSnap.result.eligibleForMaturityPromotion).toBe(false);
      expect(conflictSnap.result.blockingReasons).toContain(
        'cognitive_health_unhealthy:memory_conflict_rate',
      );
    });
  });

  it('proves mid-window honesty at day 15, full 30-day promotion eligibility with exact BigInt cold-start vs reuse costs, UNKNOWN action conservation, independent retrospective SoD, and strictly read-only authority', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Maturity Lifecycle Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-full',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Isolated Company B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-full-b',
      });
      const bus = new CommandBus(pool);

      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-eval-full',
        kind: 'human',
        name: 'External Auditor',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-worker-full',
        kind: 'agent',
        name: 'Execution Worker',
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'action.prepare',
          'action.commit',
          'view.query',
        ],
      });

      const rootEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-full',
        accountId: seeded.budgetAccountId,
        label: 'Ops Cost Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });

      const win = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-full-30',
        name: '30-Day Full Production Window',
        businessScope: 'billing-and-fulfillment',
        windowDays: 30,
        baselineRef: 'baseline:v2',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives({
          minRequiredSamples: 20,
          sloTargetSuccessBps: 9000, // allow 1000 bps error budget
          maxUnknownRateBps: 600, // allow <= 6% unknown
          maxP95Ms: 1000,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
        }),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      const startedAtIso = win.result.startedAtIso!;

      // Seed passing DR drill
      await seedPassingRecoveryDrill(pool, {
        companyId: seeded.companyId,
        principalId: evaluator.result.principalId,
        rpoMs: 1200,
        rtoMs: 6500,
        createdAtIso: addDaysIso(startedAtIso, 1),
      });

      // Execute a real live step lifecycle + UNKNOWN external action via CommandBus
      const liveTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'task-live-full',
        businessScope: 'billing-and-fulfillment',
        title: 'Live Execution Task',
        envelopeId: rootEnv.result.envelopeId,
        steps: [{ stepKey: 's1', title: 'Dispatch external call' }],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: liveTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'task-ready-full',
      });
      const liveStepId = liveTask.result.steps[0]!.stepId;
      const claimed = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: liveStepId,
        idempotencyKey: 'claim-live-full',
      });
      const actPrep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'prep-live-full',
        taskId: liveTask.result.taskId,
        stepId: liveStepId,
        runId: claimed.result.runId,
        capabilityRef: 'email.send',
        businessKey: 'bk-live-1',
        params: { to: 'ops@example.com' },
      });
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'approve-live-full',
        actionIntentId: actPrep.result.actionIntentId,
        expectedParamsHash: actPrep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'commit-live-full',
        actionIntentId: actPrep.result.actionIntentId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'handoff-live-full',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'outcome-unknown-full',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        errorDetail: 'Gateway socket timeout after handoff',
      });
      await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: liveStepId,
        runId: claimed.result.runId,
        leaseId: claimed.result.leaseId,
        fencingEpoch: claimed.result.fencingEpoch,
        idempotencyKey: 'submit-live-full',
        kind: 'submit_result',
        output: { status: 'ambiguous' },
      });
      await verifyStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        stepId: liveStepId,
        verdict: 'PASS',
        evidenceRef: 'audit:step-verified',
        idempotencyKey: 'verify-live-full',
      });

      // Seed 20 additional successful step runs with deterministic latencies [100..500]
      await seedCompletedStepRuns(pool, {
        companyId: seeded.companyId,
        creatorPrincipalId: seeded.founderPrincipalId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso: addDaysIso(startedAtIso, 2),
        count: 20,
        latenciesMs: [100, 200, 300, 400, 500],
        businessScope: 'billing-and-fulfillment',
      });

      // Settle cold-start and reuse usage entries with exact BigInt micro-USD
      const resv = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'resv-full',
        envelopeId: rootEnv.result.envelopeId,
        amountMicroUsd: microUsd(5_000_000n),
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'usage-cold-1',
        envelopeId: rootEnv.result.envelopeId,
        reservationId: resv.result.reservationId,
        providerAccount: 'openai-primary',
        billLine: 'cold-start-line-1',
        amountMicroUsd: microUsd(2_500_000n),
        reservedToConsumeMicroUsd: microUsd(2_500_000n),
        taskId: liveTask.result.taskId,
        stepId: liveStepId,
        metadata: { cost_category: 'COLD_START' },
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'usage-reuse-1',
        envelopeId: rootEnv.result.envelopeId,
        reservationId: resv.result.reservationId,
        providerAccount: 'openai-primary',
        billLine: 'reuse-line-1',
        amountMicroUsd: microUsd(750_000n),
        reservedToConsumeMicroUsd: microUsd(750_000n),
        taskId: liveTask.result.taskId,
        stepId: liveStepId,
        metadata: { cost_category: 'REUSE' },
      });

      // Day 15 mid-window snapshot: sloPassed=true, eligibleForMaturityPromotion=false (window_duration_not_elapsed)
      const day15Iso = addDaysIso(startedAtIso, 15);
      const midSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-day-15',
        windowId: win.result.windowId,
        cutoffAt: day15Iso,
        extraHumanMinutes: 12,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(midSnap.result.elapsedDays).toBe(15);
      expect(midSnap.result.sloPassed).toBe(true);
      expect(midSnap.result.eligibleForMaturityPromotion).toBe(false);
      expect(midSnap.result.blockingReasons).toEqual(['window_duration_not_elapsed']);
      // 21 runs (1 live + 20 batch) + 1 dispatch_attempt = 22 samples, 1 UNKNOWN!
      expect(midSnap.result.sampleCount).toBe(22);
      expect(midSnap.result.unknownCount).toBe(1);
      expect(midSnap.result.unknownRateBps).toBe(455n); // ceil(10000 / 22) = 455n
      expect(midSnap.result.errorBudgetRemainingBps).toBe(545n); // 1000 - 455 = 545n
      expect(midSnap.result.coldStartCostMicroUsd).toBe(2_500_000n);
      expect(midSnap.result.reuseCostMicroUsd).toBe(750_000n);
      expect(midSnap.result.totalCostMicroUsd).toBe(3_250_000n);
      expect(midSnap.result.humanMinutes).toBe(12);

      // Day 31 full-window snapshot: sloPassed=true, eligibleForMaturityPromotion=true
      const day31Iso = addDaysIso(startedAtIso, 31);
      const finalSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-day-31',
        windowId: win.result.windowId,
        cutoffAt: day31Iso,
        extraHumanMinutes: 18,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(finalSnap.replayed).toBe(false);
      expect(finalSnap.result.elapsedDays).toBe(31);
      expect(finalSnap.result.sloPassed).toBe(true);
      expect(finalSnap.result.eligibleForMaturityPromotion).toBe(true);
      expect(finalSnap.result.blockingReasons).toEqual([]);
      expect(finalSnap.result.measuredRpoMs).toBe(1200n);
      expect(finalSnap.result.measuredRtoMs).toBe(6500n);
      expect(finalSnap.result.coldStartCostMicroUsd + finalSnap.result.reuseCostMicroUsd).toBe(
        finalSnap.result.totalCostMicroUsd,
      );
      expect(finalSnap.result.snapshotDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(finalSnap.result.p50Ms).toBeLessThanOrEqual(finalSnap.result.p95Ms);
      expect(finalSnap.result.p95Ms).toBeLessThanOrEqual(finalSnap.result.p99Ms);

      // Verify exact usage_entry sum parity in DB
      const usageDbRes = await pool.query<{ readonly total: string }>(
        'SELECT COALESCE(SUM(amount), 0)::text AS total FROM opc.usage_entry WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(BigInt(usageDbRes.rows[0]!.total)).toBe(finalSnap.result.totalCostMicroUsd);

      // Idempotent CommandBus replay preserves BigInt fields!
      const finalSnapReplay = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-day-31',
        windowId: win.result.windowId,
        cutoffAt: day31Iso,
        extraHumanMinutes: 18,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(finalSnapReplay.replayed).toBe(true);
      expect(typeof finalSnapReplay.result.coldStartCostMicroUsd).toBe('bigint');
      expect(typeof finalSnapReplay.result.errorBudgetRemainingBps).toBe('bigint');
      expect(finalSnapReplay.result.coldStartCostMicroUsd).toBe(2_500_000n);
      expect(finalSnapReplay.result.reuseCostMicroUsd).toBe(750_000n);

      // Verify retrospective SoD: owner (even founder with all 18 grants!) blocked by VerifyStep not_producer + DENY audit
      const denyBefore = await countDeniedAudits(pool, seeded.companyId, 'operation_window');
      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'retro-self-attempt',
          windowId: win.result.windowId,
          snapshotId: finalSnap.result.snapshotId,
          verdict: 'ACCEPTED',
          findings: ['Self approval attempt'],
          proposalRefs: [],
          evidenceRefs: ['ev:self'],
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      expect(await countDeniedAudits(pool, seeded.companyId, 'operation_window')).toBe(
        denyBefore + 1,
      );

      // Cross-window snapshotId rejected cleanly
      const secondWin = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-second',
        name: 'Second Window',
        businessScope: 'secondary',
        windowDays: 30,
        baselineRef: 'baseline:sec',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'retro-cross-win',
          windowId: secondWin.result.windowId,
          snapshotId: finalSnap.result.snapshotId,
          verdict: 'ACCEPTED',
          findings: ['Cross window mismatch'],
          proposalRefs: [],
          evidenceRefs: ['ev:cross'],
        }),
        'VALIDATION_ERROR',
      );

      // Snapshot authority tables BEFORE recording retrospective
      const authBefore = await snapshotAuthorityTables(pool, seeded.companyId);

      // Independent evaluator records retrospective -> succeeds!
      const retro = await recordOperationalRetrospective(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'retro-valid-1',
        windowId: win.result.windowId,
        snapshotId: finalSnap.result.snapshotId,
        verdict: 'ACCEPTED',
        findings: ['Cold start cost dominates; reuse ratio healthy', '1 UNKNOWN dispatch isolated'],
        proposalRefs: ['proposal:cache-warm-01'],
        evidenceRefs: [`snapshot:${finalSnap.result.snapshotId}`],
        notes: '30-day SLO met; eligible for human review.',
      });
      expect(retro.replayed).toBe(false);
      expect(retro.result.verdict).toBe('ACCEPTED');
      expect(retro.result.ownerPrincipalId).toBe(seeded.founderPrincipalId);
      expect(retro.result.reviewerPrincipalId).toBe(evaluator.result.principalId);
      expect(retro.result.readOnlyAttribution).toBe(true);
      expect(retro.result.canMutateAuthority).toBe(false);

      // Verify ZERO mutations to grant_record, agent_quota_policy, budget_account, envelope, capability_head!
      const authAfter = await snapshotAuthorityTables(pool, seeded.companyId);
      expect(authAfter).toEqual(authBefore);

      // Verify outbox events for snapshot and retrospective
      const m5Events = await pool.query<{ readonly event_type: string }>(
        `SELECT event_type
         FROM opc.outbox_event
         WHERE company_id = $1
           AND event_type IN ('SLO_SNAPSHOT_CAPTURED', 'OPERATIONAL_RETROSPECTIVE_RECORDED')
         ORDER BY stream_sequence ASC`,
        [seeded.companyId],
      );
      expect(m5Events.rows.map((r) => r.event_type)).toEqual([
        'SLO_SNAPSHOT_CAPTURED',
        'SLO_SNAPSHOT_CAPTURED',
        'OPERATIONAL_RETROSPECTIVE_RECORDED',
      ]);

      // Verify QueryAuthorizedView list APIs + zero receipt creation + tenant isolation
      const receiptCountBefore = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
        [seeded.companyId],
      );

      const windows = await listOperationWindows(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        status: 'ACTIVE',
      });
      expect(windows.result).toHaveLength(2);

      const snaps = await listSloSnapshots(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        windowId: win.result.windowId,
      });
      expect(snaps.result).toHaveLength(2);
      expect(snaps.result[0]!.snapshotId).toBe(finalSnap.result.snapshotId);
      expect(typeof snaps.result[0]!.coldStartCostMicroUsd).toBe('bigint');
      expect(snaps.result[0]!.eligibleForMaturityPromotion).toBe(true);
      expect(snaps.result[1]!.snapshotId).toBe(midSnap.result.snapshotId);
      expect(snaps.result[1]!.blockingReasons).toEqual(['window_duration_not_elapsed']);

      const retros = await listRetrospectives(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        windowId: win.result.windowId,
      });
      expect(retros.result).toHaveLength(1);
      expect(retros.result[0]!.retrospectiveId).toBe(retro.result.retrospectiveId);

      // Queries wrote ZERO command_receipt rows
      const receiptCountAfter = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
        [seeded.companyId],
      );
      expect(receiptCountAfter.rows[0]!.cnt).toBe(receiptCountBefore.rows[0]!.cnt);

      // Tenant isolation: Company B gets empty lists and NOT_FOUND_OR_FORBIDDEN on Company A IDs
      const bWins = await listOperationWindows(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
      });
      expect(bWins.result).toEqual([]);
      await expectOpcErrorCode(
        listSloSnapshots(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          windowId: win.result.windowId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listRetrospectives(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          windowId: win.result.windowId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'retro-cross-tenant',
          windowId: operationWindowId(win.result.windowId),
          snapshotId: sloSnapshotId(finalSnap.result.snapshotId),
          verdict: 'ACCEPTED',
          findings: ['Cross-tenant attempt'],
          proposalRefs: [],
          evidenceRefs: ['ev:x'],
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('covers 90-day windows, ABORTED/CLOSED snapshot guards, unknown_rate_exceeded, KEEP_STOPPED DR gate, experiment human_minutes, untagged+correction cost conservation, custom cognitiveThresholds, and RBAC permission checks', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: '90-Day Deep Audit Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-deep',
      });
      const bus = new CommandBus(pool);

      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-eval-deep',
        kind: 'human',
        name: 'Deep Reviewer',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const unprivileged = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-unpriv-deep',
        kind: 'human',
        name: 'Observer Only',
        permissions: ['view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-worker-deep',
        kind: 'agent',
        name: 'Deep Worker',
        permissions: ['task.create', 'step.claim', 'step.result.submit', 'view.query'],
      });
      const rootEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-deep',
        accountId: seeded.budgetAccountId,
        label: 'Deep Envelope',
        capMicroUsd: microUsd(10_000_000n),
      });

      // Non-privileged human missing capability.publish gets FORBIDDEN
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: unprivileged.result.principalId,
          idempotencyKey: 'win-unpriv',
          name: 'Unprivileged Window',
          businessScope: 'core',
          windowDays: 90,
          baselineRef: 'b:1',
          metricPolicyVersion: 'p:1',
          objectives: defaultObjectives(),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: evaluator.result.principalId,
        }),
        'FORBIDDEN',
      );

      // Register 90-day window with custom cognitive threshold
      const win90 = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-90-deep',
        name: '90-Day Enterprise Maturity Window',
        businessScope: 'enterprise',
        windowDays: 90,
        baselineRef: 'baseline:90d',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives({
          minRequiredSamples: 10,
          sloTargetSuccessBps: 9500,
          maxUnknownRateBps: 200, // 2% max unknown
          maxP95Ms: 1000,
          maxRpoMs: 5000,
          maxRtoMs: 30000,
          cognitiveThresholds: {
            knowledge_freshness: { healthyThresholdBps: 9500, degradedThresholdBps: 8500 },
          },
        }),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      const startedAtIso = win90.result.startedAtIso!;

      // Seed 10 completed runs + 1 UNKNOWN dispatch_attempt (1/11 = 910 bps > maxUnknownRateBps=200!)
      const batch = await seedCompletedStepRuns(pool, {
        companyId: seeded.companyId,
        creatorPrincipalId: seeded.founderPrincipalId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso,
        count: 10,
        latenciesMs: [50, 100, 150, 200, 250],
        businessScope: 'enterprise',
      });
      const unknownIntentId = randomUUID();
      const firstRunRes = await pool.query<{ readonly id: string }>(
        'SELECT id FROM opc.run WHERE company_id = $1 AND step_id = $2 LIMIT 1',
        [seeded.companyId, batch.stepIds[0]],
      );
      const firstRunId = firstRunRes.rows[0]!.id;
      const leaseId = randomUUID();
      await pool.query(
        `INSERT INTO opc.lease (
           company_id, id, task_id, step_id, run_id, worker_principal_id,
           epoch, stop_epoch, recovery_epoch, active, revoked, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 1, 0, 0, false, false, $7::timestamptz)`,
        [
          seeded.companyId,
          leaseId,
          batch.taskId,
          batch.stepIds[0],
          firstRunId,
          worker.result.principalId,
          addDaysIso(startedAtIso, 1),
        ],
      );
      await pool.query(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_json, params_hash, status
         ) VALUES ($1, $2, $3, $4, $5, $6, 'webhook.emit', 'bk-unk-deep', '{}'::jsonb, $7, 'UNKNOWN')`,
        [
          seeded.companyId,
          unknownIntentId,
          batch.taskId,
          batch.stepIds[0],
          firstRunId,
          worker.result.principalId,
          sha256Hex('unk-deep'),
        ],
      );
      await pool.query(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
           producer_principal_id, attempt_no, status, stop_epoch, handoff_at, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, 'UNKNOWN', 0, $9::timestamptz, $9::timestamptz)`,
        [
          seeded.companyId,
          randomUUID(),
          unknownIntentId,
          batch.taskId,
          batch.stepIds[0],
          firstRunId,
          leaseId,
          worker.result.principalId,
          addDaysIso(startedAtIso, 1),
        ],
      );

      // Seed KEEP_STOPPED DR drill first -> blocks promotion via hard_gates_not_passed
      await seedPassingRecoveryDrill(pool, {
        companyId: seeded.companyId,
        principalId: evaluator.result.principalId,
        rpoMs: 1000,
        rtoMs: 4000,
        verdict: 'KEEP_STOPPED',
        createdAtIso: addDaysIso(startedAtIso, 2),
      });

      // Seed experiment_outcome revisions (rev 1: 100 min, superseded by rev 2: 7 min!)
      const expId = randomUUID();
      const varId = randomUUID();
      const assignId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES ($1, $2, 'Exp-M5', 'RUNNING', $3, 'ds:1', $4, $5, $6)`,
        [
          seeded.companyId,
          expId,
          sha256Hex('proto'),
          sha256Hex('holdout'),
          sha256Hex('rubric'),
          seeded.founderPrincipalId,
        ],
      );
      await pool.query(
        `INSERT INTO opc.experiment_variant (
           company_id, id, experiment_id, arm_code, role, namespace_key
         ) VALUES ($1, $2, $3, 'A', 'BASELINE', 'ns-a')`,
        [seeded.companyId, varId, expId],
      );
      await pool.query(
        `INSERT INTO opc.experiment_assignment (
           company_id, id, experiment_id, variant_id, sample_key
         ) VALUES ($1, $2, $3, $4, 'sample-1')`,
        [seeded.companyId, assignId, expId, varId],
      );
      const outcomeAt = addDaysIso(startedAtIso, 3);
      await pool.query(
        `INSERT INTO opc.experiment_outcome (
           company_id, id, experiment_id, variant_id, assignment_id, revision, verdict, human_minutes, recorded_by_principal_id, created_at
         ) VALUES
           ($1, $2, $4, $5, $6, 1, 'PASS', 100, $7, $8::timestamptz),
           ($1, $3, $4, $5, $6, 2, 'PASS', 7, $7, $8::timestamptz)`,
        [
          seeded.companyId,
          randomUUID(),
          randomUUID(),
          expId,
          varId,
          assignId,
          evaluator.result.principalId,
          outcomeAt,
        ],
      );

      // Untagged first-step usage (COLD_START=1_000_000n) -> negative correction (-200_000n) -> second-step usage (REUSE=300_000n)
      const u1 = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'u-deep-1',
        envelopeId: rootEnv.result.envelopeId,
        providerAccount: 'openai-deep',
        billLine: 'step1-untagged',
        amountMicroUsd: microUsd(1_000_000n),
        taskId: taskId(batch.taskId),
        stepId: stepId(batch.stepIds[0]!),
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'u-deep-1-corr',
        envelopeId: rootEnv.result.envelopeId,
        providerAccount: 'openai-deep',
        billLine: 'step1-credit',
        amountMicroUsd: microUsd(-200_000n),
        correctionOf: u1.result.usageEntryId,
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'u-deep-2',
        envelopeId: rootEnv.result.envelopeId,
        providerAccount: 'openai-deep',
        billLine: 'step2-untagged',
        amountMicroUsd: microUsd(300_000n),
        taskId: taskId(batch.taskId),
        stepId: stepId(batch.stepIds[1]!),
      });

      // Day 45 snapshot on 90-day window: catches KEEP_STOPPED, unknown_rate_exceeded, window_duration_not_elapsed, DEGRADED knowledge_freshness, humanMinutes=7+3=10, coldStart=800_000n, reuse=300_000n!
      const snap45 = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-90-d45',
        windowId: win90.result.windowId,
        cutoffAt: addDaysIso(startedAtIso, 45),
        extraHumanMinutes: 3,
        cognitiveObservations: fullHealthyCognitiveObservations({
          knowledge_freshness: { sampleCount: 20, scoreBps: 9200 }, // < custom healthyThresholdBps 9500 => DEGRADED!
        }),
      });
      expect(snap45.result.elapsedDays).toBe(45);
      expect(snap45.result.sloPassed).toBe(false);
      expect(snap45.result.eligibleForMaturityPromotion).toBe(false);
      expect(snap45.result.blockingReasons).toContain('window_duration_not_elapsed');
      expect(snap45.result.blockingReasons).toContain('hard_gates_not_passed');
      expect(snap45.result.blockingReasons).toContain('unknown_rate_exceeded');
      expect(snap45.result.cognitiveHealth.knowledge_freshness.status).toBe('DEGRADED');
      expect(snap45.result.degradedDimensions).toEqual(['knowledge_freshness']);
      expect(snap45.result.humanMinutes).toBe(10); // 7 (latest rev) + 3 (extra)
      expect(snap45.result.coldStartCostMicroUsd).toBe(800_000n);
      expect(snap45.result.reuseCostMicroUsd).toBe(300_000n);
      expect(snap45.result.totalCostMicroUsd).toBe(1_100_000n);

      // Missing step.verify permission rejected on recordOperationalRetrospective
      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: unprivileged.result.principalId,
          idempotencyKey: 'retro-unpriv',
          windowId: win90.result.windowId,
          snapshotId: snap45.result.snapshotId,
          verdict: 'DEFERRED',
          findings: ['No permission'],
          proposalRefs: [],
          evidenceRefs: ['ev:1'],
        }),
        'FORBIDDEN',
      );

      // Now add a passing DR drill and 45 more passing runs so 1/56 = 179 bps <= 200 bps maxUnknownRateBps, and test day 90 on CLOSED window!
      await seedPassingRecoveryDrill(pool, {
        companyId: seeded.companyId,
        principalId: evaluator.result.principalId,
        rpoMs: 800,
        rtoMs: 3200,
        verdict: 'REARM_CANDIDATE',
        createdAtIso: addDaysIso(startedAtIso, 50),
      });
      await seedCompletedStepRuns(pool, {
        companyId: seeded.companyId,
        creatorPrincipalId: seeded.founderPrincipalId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso: addDaysIso(startedAtIso, 55),
        count: 45,
        latenciesMs: [50, 100, 150],
        businessScope: 'enterprise',
      });

      const snap90 = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-90-d90',
        windowId: win90.result.windowId,
        cutoffAt: addDaysIso(startedAtIso, 90),
        cognitiveObservations: fullHealthyCognitiveObservations({
          knowledge_freshness: { sampleCount: 20, scoreBps: 9600 },
        }),
      });
      expect(snap90.result.elapsedDays).toBe(90);
      expect(snap90.result.sampleCount).toBe(56);
      expect(snap90.result.unknownCount).toBe(1);
      expect(snap90.result.unknownRateBps).toBe(179n); // ceil(10000 / 56)
      expect(snap90.result.sloPassed).toBe(true);
      expect(snap90.result.eligibleForMaturityPromotion).toBe(true);
      expect(snap90.result.blockingReasons).toEqual([]);

      // Close win90 and verify snapshot on CLOSED window clamps cutoffAt cleanly
      const closedWin90 = await transitionOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'close-win90',
        windowId: win90.result.windowId,
        expectedVersion: 1,
        nextStatus: 'CLOSED',
      });
      const closedSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-closed-clamped',
        windowId: win90.result.windowId,
        cutoffAt: addDaysIso(closedWin90.result.endsAtIso!, 5),
        cognitiveObservations: fullHealthyCognitiveObservations({
          knowledge_freshness: { sampleCount: 20, scoreBps: 9600 },
        }),
      });
      expect(closedSnap.result.cutoffAtIso).toBe(closedWin90.result.endsAtIso);

      // Register & ABORT a window, then confirm capturing snapshot on ABORTED window fails
      const abortWin = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-abort-target',
        name: 'Aborted Window',
        businessScope: 'ops',
        windowDays: 30,
        baselineRef: 'b:abort',
        metricPolicyVersion: 'p:1',
        objectives: defaultObjectives(),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      await transitionOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-abort-exec',
        windowId: abortWin.result.windowId,
        expectedVersion: 1,
        nextStatus: 'ABORTED',
      });
      await expectOpcErrorCode(
        captureSloObservationSnapshot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'snap-on-aborted',
          windowId: abortWin.result.windowId,
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('prevents caller memory_conflict_rate spoofing/dilution, rejects pre-window DR drills, preserves listSloSnapshots blockingReasons parity, enforces evaluator role/active & StopCompany gates, and covers unlinked UNKNOWN tickets + negative correction clamping', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Hardening Review Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-m5-hardening',
      });
      const bus = new CommandBus(pool);

      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-eval-hard',
        kind: 'human',
        name: 'Designated Evaluator',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const otherHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-other-human-hard',
        kind: 'human',
        name: 'Non-Designated Reviewer',
        permissions: ['step.verify', 'view.query'],
      });
      const inactiveHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-inactive-hard',
        kind: 'human',
        name: 'Inactive Reviewer',
        permissions: ['step.verify', 'view.query'],
      });
      await pool.query('UPDATE opc.principal SET active = false WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        inactiveHuman.result.principalId,
      ]);

      const agentVerifier = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-agent-verifier-hard',
        kind: 'agent',
        name: 'Agent With Verify Grant',
        permissions: ['step.verify', 'task.create', 'step.claim', 'view.query'],
      });
      const rootEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'env-hard',
        accountId: seeded.budgetAccountId,
        label: 'Hardening Env',
        capMicroUsd: microUsd(10_000_000n),
      });

      // 1) maxRpoMs / maxRtoMs overflow validation + inactive/agent evaluator rejection on registerOperationWindow
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'win-max-rpo-oob',
          name: 'Overflow RPO',
          businessScope: 'ops',
          windowDays: 30,
          baselineRef: 'b:oob',
          metricPolicyVersion: 'p:1',
          objectives: defaultObjectives({ maxRpoMs: Number.MAX_SAFE_INTEGER }),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: evaluator.result.principalId,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'win-inactive-eval',
          name: 'Inactive Evaluator',
          businessScope: 'ops',
          windowDays: 30,
          baselineRef: 'b:inactive',
          metricPolicyVersion: 'p:1',
          objectives: defaultObjectives(),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: inactiveHuman.result.principalId,
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'win-agent-eval',
          name: 'Agent Evaluator',
          businessScope: 'ops',
          windowDays: 30,
          baselineRef: 'b:agent',
          metricPolicyVersion: 'p:1',
          objectives: defaultObjectives(),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: agentVerifier.result.principalId,
        }),
        'FORBIDDEN',
      );

      // Register DRAFT window, settle pre-window usage BEFORE activation, then activate & verify transitionOperationWindow replay
      const winDraft = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-hard-draft',
        name: 'Hardening 30d Window',
        businessScope: '*',
        windowDays: 30,
        baselineRef: 'b:hard',
        metricPolicyVersion: 'slo-v1.1',
        objectives: defaultObjectives({
          minRequiredSamples: 10,
          sloTargetSuccessBps: 9000,
          maxUnknownRateBps: 1500,
        }),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
      });

      const preColdEntry = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'u-pre-win-cold',
        envelopeId: rootEnv.result.envelopeId,
        providerAccount: 'openai-hard',
        billLine: 'cold-start:pre-win',
        amountMicroUsd: microUsd(100_000n),
        metadata: { cost_category: 'COLD_START' },
      });
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));

      const winActivated = await transitionOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-hard-act',
        windowId: winDraft.result.windowId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
      });
      const winActivatedReplay = await transitionOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'win-hard-act',
        windowId: winDraft.result.windowId,
        expectedVersion: 1,
        nextStatus: 'ACTIVE',
      });
      expect(winActivatedReplay.replayed).toBe(true);
      expect(winActivatedReplay.result.version).toBe(winActivated.result.version);

      const startedAtIso = winActivated.result.startedAtIso!;
      const preWindowAtIso = addDaysIso(startedAtIso, -2);
      const day31Iso = addDaysIso(startedAtIso, 31);

      // 2) Pre-window recovery_drill (created_at < started_at) MUST NOT satisfy the rolling window's DR gate!
      await seedPassingRecoveryDrill(pool, {
        companyId: seeded.companyId,
        principalId: evaluator.result.principalId,
        rpoMs: 500,
        rtoMs: 2000,
        verdict: 'REARM_CANDIDATE',
        createdAtIso: preWindowAtIso,
      });

      // Seed 10 passing runs + 1 unlinked UNKNOWN agent_request_ticket (not referenced by dispatch_attempt)
      await seedCompletedStepRuns(pool, {
        companyId: seeded.companyId,
        creatorPrincipalId: seeded.founderPrincipalId,
        workerPrincipalId: agentVerifier.result.principalId,
        startedAtIso: addDaysIso(startedAtIso, 1),
        count: 10,
        latenciesMs: [40, 80, 120],
      });
      await pool.query(
        `INSERT INTO opc.agent_request_ticket (
           company_id, id, principal_id, request_kind, request_key, request_hash,
           state, queue_seq, queued_at, expires_at, request_deadline, handoff_at
         ) VALUES (
           $1, $2, $3, 'model.call', 'req-unlinked-unk-1', $4,
           'UNKNOWN', 1, $5::timestamptz, $6::timestamptz, $6::timestamptz, $5::timestamptz
         )`,
        [
          seeded.companyId,
          randomUUID(),
          agentVerifier.result.principalId,
          sha256Hex('req-unlinked-unk-1'),
          addDaysIso(startedAtIso, 2),
          addDaysIso(startedAtIso, 3),
        ],
      );

      // Cross-window negative correction on preColdEntry (-50_000n => coldStartRaw < 0n) + REUSE (400_000n) => clamped cleanly to (0n, 350_000n)
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'u-hard-cold-corr',
        envelopeId: rootEnv.result.envelopeId,
        providerAccount: 'openai-hard',
        billLine: 'cold-start:corr',
        amountMicroUsd: microUsd(-50_000n),
        correctionOf: preColdEntry.result.usageEntryId,
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'u-hard-reuse',
        envelopeId: rootEnv.result.envelopeId,
        providerAccount: 'openai-hard',
        billLine: 'reuse:hit',
        amountMicroUsd: microUsd(400_000n),
      });

      // 3a) Caller memory_conflict_rate spoof/dilution test when memRevCount === 0 AND openConflictCount > 0!
      const embedder = new DeterministicEmbeddingProvider();
      const vec = formatPgVectorLiteral(await embedder.embed('hardening conflict'));
      const preMemA = randomUUID();
      const preMemB = randomUUID();
      for (const [idx, mid] of [preMemA, preMemB].entries()) {
        await pool.query(
          `INSERT INTO opc.memory_identity (
             company_id, id, owner_principal_id, scope_ref, fact_key, purpose, rights_ref
           ) VALUES ($1, $2, $3, 'company:shared', $4, 'ops', 'rights:internal')`,
          [seeded.companyId, mid, seeded.founderPrincipalId, `hard-fact-${idx}`],
        );
        await pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, recorded_at, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 1, NULL, 'semantic', 'Fact', 'CANDIDATE',
             'Pre', 'Pre', $4, 'src:pre', 'rights:internal', $5,
             $6::timestamptz, $6::timestamptz, $7::vector, 'det-v1', to_tsvector('english', 'Pre')
           )`,
          [
            seeded.companyId,
            randomUUID(),
            mid,
            sha256Hex(`pre-mem-${idx}`),
            seeded.founderPrincipalId,
            preWindowAtIso,
            vec,
          ],
        );
      }
      await pool.query(
        `INSERT INTO opc.memory_conflict (
           company_id, id, scope_ref, fact_key, memory_id_a, memory_id_b, status, created_at
         ) VALUES ($1, $2, 'company:shared', 'k-hard', $3, $4, 'OPEN', $5::timestamptz)`,
        [seeded.companyId, randomUUID(), preMemA, preMemB, addDaysIso(startedAtIso, 1)],
      );

      // memRevCount in-window is 0, openConflictCount is 1; caller tries to spoof with { sampleCount: 100_000, scoreBps: 10_000 }!
      const spoofZeroRevSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-spoof-zero-rev',
        windowId: winDraft.result.windowId,
        cutoffAt: day31Iso,
        cognitiveObservations: fullHealthyCognitiveObservations({
          memory_conflict_rate: { sampleCount: 100_000, scoreBps: 10_000 },
        }),
      });
      expect(spoofZeroRevSnap.result.cognitiveHealth.memory_conflict_rate.sampleCount).toBe(1);
      expect(spoofZeroRevSnap.result.cognitiveHealth.memory_conflict_rate.scoreBps).toBe(0);
      expect(spoofZeroRevSnap.result.cognitiveHealth.memory_conflict_rate.status).toBe('UNHEALTHY');
      expect(spoofZeroRevSnap.result.sampleCount).toBe(11); // 10 runs + 1 unlinked UNKNOWN ticket
      expect(spoofZeroRevSnap.result.unknownCount).toBe(1);
      // Pre-window DR drill was ignored, so DR blockers remain!
      expect(spoofZeroRevSnap.result.blockingReasons).toContain('hard_gates_not_passed');
      expect(spoofZeroRevSnap.result.blockingReasons).toContain('rpo_exceeded');
      expect(spoofZeroRevSnap.result.blockingReasons).toContain('rto_exceeded');
      expect(spoofZeroRevSnap.result.blockingReasons).toContain(
        'cognitive_health_unhealthy:memory_conflict_rate',
      );
      expect(spoofZeroRevSnap.result.eligibleForMaturityPromotion).toBe(false);

      // 3b) Now add 2 in-window memory revisions (memRevCount=2, openConflictCount=1 => scoreBps=5000 UNHEALTHY);
      // caller again tries to dilute with { sampleCount: 100_000, scoreBps: 10_000 } -> MUST stay UNHEALTHY!
      for (const [idx, mid] of [preMemA, preMemB].entries()) {
        await pool.query(
          `INSERT INTO opc.memory_revision (
             company_id, id, memory_id, version, previous_version, kind, epistemic_type, status,
             title, content_text, content_hash, source_ref, rights_ref, proposer_principal_id,
             valid_from, recorded_at, embedding, embedding_index_version, search_tsv
           ) VALUES (
             $1, $2, $3, 2, 1, 'semantic', 'Fact', 'CANDIDATE',
             'InWin', 'InWin', $4, 'src:inwin', 'rights:internal', $5,
             $6::timestamptz, $6::timestamptz, $7::vector, 'det-v1', to_tsvector('english', 'InWin')
           )`,
          [
            seeded.companyId,
            randomUUID(),
            mid,
            sha256Hex(`inwin-mem-${idx}`),
            seeded.founderPrincipalId,
            addDaysIso(startedAtIso, 3),
            vec,
          ],
        );
      }
      const spoofWithRevSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-spoof-with-rev',
        windowId: winDraft.result.windowId,
        cutoffAt: day31Iso,
        cognitiveObservations: fullHealthyCognitiveObservations({
          memory_conflict_rate: { sampleCount: 100_000, scoreBps: 10_000 },
        }),
      });
      expect(spoofWithRevSnap.result.cognitiveHealth.memory_conflict_rate.sampleCount).toBe(2);
      expect(spoofWithRevSnap.result.cognitiveHealth.memory_conflict_rate.scoreBps).toBe(5000);
      expect(spoofWithRevSnap.result.cognitiveHealth.memory_conflict_rate.status).toBe('UNHEALTHY');
      expect(spoofWithRevSnap.result.coldStartCostMicroUsd).toBe(0n);
      expect(spoofWithRevSnap.result.reuseCostMicroUsd).toBe(350_000n);
      expect(spoofWithRevSnap.result.totalCostMicroUsd).toBe(350_000n);

      // 4) Omitting cutoffAt sets cutoffAtIso <= recordedAtIso (zero +1ms future skew!) + listSloSnapshots exact blockingReasons parity!
      const defaultCutoffSnap = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'snap-default-cutoff',
        windowId: winDraft.result.windowId,
        allHardGatesPassed: false,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(Date.parse(defaultCutoffSnap.result.cutoffAtIso)).toBeLessThanOrEqual(
        Date.parse(defaultCutoffSnap.result.recordedAtIso),
      );
      expect(defaultCutoffSnap.result.blockingReasons).toContain('window_duration_not_elapsed');
      expect(defaultCutoffSnap.result.blockingReasons).toContain('hard_gates_not_passed');

      const listedSnaps = await listSloSnapshots(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        windowId: winDraft.result.windowId,
      });
      const listedById = new Map(listedSnaps.result.map((s) => [s.snapshotId, s]));
      expect(listedById.get(spoofZeroRevSnap.result.snapshotId)!.blockingReasons).toEqual(
        spoofZeroRevSnap.result.blockingReasons,
      );
      expect(listedById.get(spoofWithRevSnap.result.snapshotId)!.blockingReasons).toEqual(
        spoofWithRevSnap.result.blockingReasons,
      );
      expect(listedById.get(defaultCutoffSnap.result.snapshotId)!.blockingReasons).toEqual(
        defaultCutoffSnap.result.blockingReasons,
      );

      // 5) recordOperationalRetrospective rejects agent with step.verify AND rejects non-designated human evaluator (FORBIDDEN + DENY audit),
      // while idempotent replay works cleanly for the designated evaluator!
      const denyBeforeAgent = await countDeniedAudits(pool, seeded.companyId, 'operation_window');
      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentVerifier.result.principalId,
          idempotencyKey: 'retro-agent-blocked',
          windowId: winDraft.result.windowId,
          snapshotId: spoofWithRevSnap.result.snapshotId,
          verdict: 'REJECTED',
          findings: ['Agent attempting retrospective'],
          proposalRefs: [],
          evidenceRefs: ['ev:agent'],
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId, 'operation_window')).toBe(
        denyBeforeAgent + 1,
      );

      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: otherHuman.result.principalId,
          idempotencyKey: 'retro-non-designated',
          windowId: winDraft.result.windowId,
          snapshotId: spoofWithRevSnap.result.snapshotId,
          verdict: 'ACCEPTED',
          findings: ['Wrong evaluator'],
          proposalRefs: [],
          evidenceRefs: ['ev:wrong-eval'],
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId, 'operation_window')).toBe(
        denyBeforeAgent + 2,
      );

      const retroDesignated = await recordOperationalRetrospective(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'retro-designated-1',
        windowId: winDraft.result.windowId,
        snapshotId: spoofWithRevSnap.result.snapshotId,
        verdict: 'REJECTED',
        findings: ['Open memory conflict and missing in-window DR drill'],
        proposalRefs: [],
        evidenceRefs: [`snapshot:${spoofWithRevSnap.result.snapshotId}`],
      });
      const retroReplay = await recordOperationalRetrospective(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'retro-designated-1',
        windowId: winDraft.result.windowId,
        snapshotId: spoofWithRevSnap.result.snapshotId,
        verdict: 'REJECTED',
        findings: ['Open memory conflict and missing in-window DR drill'],
        proposalRefs: [],
        evidenceRefs: [`snapshot:${spoofWithRevSnap.result.snapshotId}`],
      });
      expect(retroReplay.replayed).toBe(true);
      expect(retroReplay.result.retrospectiveId).toBe(retroDesignated.result.retrospectiveId);

      // 6) StopCompany blocks all mutating M5 maturity commands with COMPANY_STOPPED while QueryAuthorizedView reads still work!
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-hardening',
        reason: 'Emergency stop during audit',
      });
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'win-while-stopped',
          name: 'Stopped Window',
          businessScope: 'ops',
          windowDays: 30,
          baselineRef: 'b:stop',
          metricPolicyVersion: 'p:1',
          objectives: defaultObjectives(),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: evaluator.result.principalId,
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        transitionOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'trans-while-stopped',
          windowId: winDraft.result.windowId,
          expectedVersion: 2,
          nextStatus: 'CLOSED',
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        captureSloObservationSnapshot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'snap-while-stopped',
          windowId: winDraft.result.windowId,
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        recordOperationalRetrospective(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluator.result.principalId,
          idempotencyKey: 'retro-while-stopped',
          windowId: winDraft.result.windowId,
          snapshotId: spoofWithRevSnap.result.snapshotId,
          verdict: 'DEFERRED',
          findings: ['Stopped'],
          proposalRefs: [],
          evidenceRefs: ['ev:stop'],
        }),
        'COMPANY_STOPPED',
      );
      // Read-only QueryAuthorizedView still allowed while stopped
      const stoppedRead = await listOperationWindows(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
      });
      expect(stoppedRead.result).toHaveLength(1);
    });
  });
});
