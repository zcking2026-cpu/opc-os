import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createOpcServer } from '../../apps/server/src/app.js';
import type { CognitiveHealthDimension } from '../../packages/domain/src/index.js';
import {
  ManagedMcpGateway,
  MockModelProvider,
  type McpGatewayPort,
  type McpToolCallRequest,
  type McpToolCallResult,
  type McpToolDescriptor,
  type ModelCapabilities,
  type ModelGatewayPort,
  type ModelInvokeRequest,
  type ModelStreamEvent,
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
  markTicketHandoff,
  openEnvelope,
  prepareAction,
  recordAttemptOutcome,
  registerProviderAccount,
  releaseOrObserveTicket,
  requestGatewaySlot,
  setQuotaPolicy,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  captureSloObservationSnapshot,
  executeProviderContinuityDrill,
  getCurrentDegradationState,
  listOperationWindows,
  registerContinuityPlan,
  registerOperationWindow,
  transitionDegradationTier,
  unblockDrainedWorkerClaims,
  type OperationWindowObjectives,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 4,
  maxQueued: 20,
  maxWaitMs: 60_000,
};

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function addDaysIso(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

function defaultObjectives(
  overrides: Partial<OperationWindowObjectives> = {},
): OperationWindowObjectives {
  return {
    minRequiredSamples: 1,
    sloTargetSuccessBps: 1000,
    maxUnknownRateBps: 10_000,
    maxP95Ms: 10_000,
    maxRpoMs: 5_000,
    maxRtoMs: 30_000,
    ...overrides,
  };
}

function fullHealthyCognitiveObservations(): Readonly<
  Record<CognitiveHealthDimension, { readonly sampleCount: number; readonly scoreBps: number }>
> {
  return {
    knowledge_freshness: { sampleCount: 10, scoreBps: 9300 },
    context_anchor_completeness: { sampleCount: 10, scoreBps: 9400 },
    evidence_coverage: { sampleCount: 10, scoreBps: 9100 },
    prediction_calibration: { sampleCount: 10, scoreBps: 9000 },
    memory_conflict_rate: { sampleCount: 10, scoreBps: 9600 },
    capability_drift: { sampleCount: 10, scoreBps: 9100 },
    repetition_rate: { sampleCount: 10, scoreBps: 9200 },
    goal_deviation: { sampleCount: 10, scoreBps: 9500 },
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

async function seedPassingRecoveryDrill(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly principalId: PrincipalId;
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
       $1, $2, $3, $4, $4, $5, 500, 1500,
       '{"approved":true}'::jsonb, '{}'::jsonb, 'REARM_CANDIDATE',
       $6, $7, $8::timestamptz
     )`,
    [
      params.companyId,
      drillId,
      backupId,
      recoveryEpoch,
      recoveryEpoch + 1,
      `inv://drill/${drillId}`,
      params.principalId,
      params.createdAtIso,
    ],
  );
}

async function seedRunsForTask(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly taskId: string;
    readonly stepId: string;
    readonly workerPrincipalId: PrincipalId;
    readonly startedAtIso: string;
    readonly count: number;
    readonly status: 'SUCCEEDED' | 'FAILED';
  },
): Promise<readonly string[]> {
  const runIds: string[] = [];
  const baseMs = Date.parse(params.startedAtIso);
  for (let i = 0; i < params.count; i += 1) {
    const rid = randomUUID();
    const runStart = new Date(baseMs + (i + 1) * 10_000).toISOString();
    const runEnd = new Date(baseMs + (i + 1) * 10_000 + 100).toISOString();
    await pool.query(
      `INSERT INTO opc.run (
         company_id, id, task_id, step_id, worker_principal_id, status, attempt_no,
         started_at, ended_at, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $8::timestamptz, $9::timestamptz)`,
      [
        params.companyId,
        rid,
        params.taskId,
        params.stepId,
        params.workerPrincipalId,
        params.status,
        i + 1,
        runStart,
        runEnd,
      ],
    );
    runIds.push(rid);
  }
  return runIds;
}

describe('Batch 3 M5 Hardening (B3 F-003 Scoped SLO Isolation & B3 F-002 Live Degradation + Probes)', () => {
  it('B3 F-003: isolates SLO runs, actions, tickets, and correction_of usage by businessScope, aggregates under *, falls back legacy null scope to org.name, and rejects conflicting settleUsage scope', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Scoped SLO Corp',
        rootOrgName: 'legacy-org-scope',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-slo-boot',
      });

      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-slo-eval',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'SLO Auditor',
        permissions: ['capability.publish', 'step.verify', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-slo-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'SLO Worker',
        agentLifecycle: 'ACTIVE',
        permissions: ['task.create', 'step.claim', 'step.result.submit', 'view.query'],
      });
      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-slo-env',
        accountId: seeded.budgetAccountId,
        orgId: seeded.rootOrgId,
        label: 'Scoped Budget Envelope',
        capMicroUsd: microUsd(20_000_000n),
      });

      const winA = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-win-a',
        name: 'Scope A Window',
        businessScope: 'scope-a',
        windowDays: 30,
        baselineRef: 'b:a',
        metricPolicyVersion: 'v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      const winB = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-win-b',
        name: 'Scope B Window',
        businessScope: 'scope-b',
        windowDays: 30,
        baselineRef: 'b:b',
        metricPolicyVersion: 'v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      const winLegacy = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-win-legacy',
        name: 'Legacy Org Window',
        businessScope: 'legacy-org-scope',
        windowDays: 30,
        baselineRef: 'b:leg',
        metricPolicyVersion: 'v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });
      const winAll = await registerOperationWindow(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-win-all',
        name: 'Company-Wide Window',
        businessScope: '*',
        windowDays: 30,
        baselineRef: 'b:all',
        metricPolicyVersion: 'v1.1',
        objectives: defaultObjectives(),
        ownerPrincipalId: seeded.founderPrincipalId,
        evaluatorPrincipalId: evaluator.result.principalId,
        startImmediately: true,
      });

      const startedAtIso = winA.result.startedAtIso!;
      await seedPassingRecoveryDrill(pool, {
        companyId: seeded.companyId,
        principalId: evaluator.result.principalId,
        createdAtIso: addDaysIso(startedAtIso, 1),
      });

      // Create tasks under 'scope-a', 'scope-b', and legacy null businessScope under rootOrg ('legacy-org-scope').
      const taskA = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-task-a',
        orgId: seeded.rootOrgId,
        businessScope: 'scope-a',
        title: 'Task Scope A',
        steps: [{ stepKey: 's1', title: 'Step A' }],
      });
      expect(taskA.result.businessScope).toBe('scope-a');

      const taskB = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-task-b',
        orgId: seeded.rootOrgId,
        businessScope: 'scope-b',
        title: 'Task Scope B',
        steps: [{ stepKey: 's1', title: 'Step B' }],
      });
      expect(taskB.result.businessScope).toBe('scope-b');

      const taskLegacy = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-task-legacy',
        orgId: seeded.rootOrgId,
        title: 'Legacy Unscoped Task',
        steps: [{ stepKey: 's1', title: 'Step Legacy' }],
      });
      expect(taskLegacy.result.businessScope).toBeNull();

      // Conflicting businessScope on settleUsage vs task.businessScope fails closed with VALIDATION_ERROR.
      await expectOpcErrorCode(
        settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'b3-usage-conflict',
          envelopeId: env.result.envelopeId,
          providerAccount: 'openai-primary',
          billLine: 'conflict:test',
          amountMicroUsd: microUsd(50_000n),
          taskId: taskA.result.taskId,
          businessScope: 'scope-b',
        }),
        'VALIDATION_ERROR',
      );

      // Seed runs: 2 SUCCEEDED for scope-a, 3 FAILED for scope-b, 1 SUCCEEDED for legacy task.
      const runStartIso = addDaysIso(startedAtIso, 2);
      const runsA = await seedRunsForTask(pool, {
        companyId: seeded.companyId,
        taskId: taskA.result.taskId,
        stepId: taskA.result.steps[0]!.stepId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso: runStartIso,
        count: 2,
        status: 'SUCCEEDED',
      });
      const runsB = await seedRunsForTask(pool, {
        companyId: seeded.companyId,
        taskId: taskB.result.taskId,
        stepId: taskB.result.steps[0]!.stepId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso: runStartIso,
        count: 3,
        status: 'FAILED',
      });
      await seedRunsForTask(pool, {
        companyId: seeded.companyId,
        taskId: taskLegacy.result.taskId,
        stepId: taskLegacy.result.steps[0]!.stepId,
        workerPrincipalId: worker.result.principalId,
        startedAtIso: runStartIso,
        count: 1,
        status: 'SUCCEEDED',
      });

      // Seed dispatch_attempts: 1 UNKNOWN for scope-a, 2 UNKNOWN for scope-b.
      const seedUnknownDispatch = async (
        tId: string,
        sId: string,
        rId: string,
        suffix: string,
        epoch: number,
      ) => {
        const lid = randomUUID();
        const aid = randomUUID();
        await pool.query(
          `INSERT INTO opc.lease (
             company_id, id, task_id, step_id, run_id, worker_principal_id,
             epoch, stop_epoch, recovery_epoch, active, revoked, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 0, 0, false, false, $8::timestamptz)`,
          [seeded.companyId, lid, tId, sId, rId, worker.result.principalId, epoch, addDaysIso(startedAtIso, 5)],
        );
        await pool.query(
          `INSERT INTO opc.action_intent (
             company_id, id, task_id, step_id, run_id, requester_principal_id,
             capability_ref, business_key, params_json, params_hash, status
           ) VALUES ($1, $2, $3, $4, $5, $6, 'webhook.emit', $7, '{}'::jsonb, $8, 'UNKNOWN')`,
          [
            seeded.companyId,
            aid,
            tId,
            sId,
            rId,
            worker.result.principalId,
            `bk-${suffix}`,
            sha256Hex(`params-${suffix}`),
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
            aid,
            tId,
            sId,
            rId,
            lid,
            worker.result.principalId,
            addDaysIso(startedAtIso, 3),
          ],
        );
      };

      await seedUnknownDispatch(taskA.result.taskId, taskA.result.steps[0]!.stepId, runsA[0]!, 'a1', 1);
      await seedUnknownDispatch(taskB.result.taskId, taskB.result.steps[0]!.stepId, runsB[0]!, 'b1', 1);
      await seedUnknownDispatch(taskB.result.taskId, taskB.result.steps[0]!.stepId, runsB[1]!, 'b2', 2);

      // Seed unlinked UNKNOWN agent_request_tickets: 1 for taskA, 1 for taskB, 1 standalone (task_id=NULL).
      const seedUnknownTicket = async (tId: string | null, key: string, seq: number) => {
        await pool.query(
          `INSERT INTO opc.agent_request_ticket (
             company_id, id, principal_id, task_id, request_kind, request_key, request_hash,
             state, queue_seq, queued_at, expires_at, request_deadline, handoff_at
           ) VALUES (
             $1, $2, $3, $4, 'llm', $5, $6,
             'UNKNOWN', $7, $8::timestamptz, $9::timestamptz, $9::timestamptz, $8::timestamptz
           )`,
          [
            seeded.companyId,
            randomUUID(),
            worker.result.principalId,
            tId,
            key,
            sha256Hex(key),
            seq,
            addDaysIso(startedAtIso, 3),
            addDaysIso(startedAtIso, 4),
          ],
        );
      };
      await seedUnknownTicket(taskA.result.taskId, 'tk-scope-a', 1);
      await seedUnknownTicket(taskB.result.taskId, 'tk-scope-b', 2);
      await seedUnknownTicket(null, 'tk-unbound', 3);

      // Settle usage for scope-a (including correctionOf without taskId), scope-b, legacy task, and standalone unbound.
      const uA1 = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-a1',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'cold_start:a1',
        amountMicroUsd: microUsd(400_000n),
        taskId: taskA.result.taskId,
        stepId: taskA.result.steps[0]!.stepId,
        metadata: { cost_category: 'COLD_START' },
      });
      expect(uA1.result.businessScope).toBe('scope-a');

      // Correction without taskId/businessScope -> inherits scope-a via correctionOf parent lookup.
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-a1-corr',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'cold_start:a1-corr',
        amountMicroUsd: microUsd(-100_000n),
        correctionOf: uA1.result.usageEntryId,
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-a2',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'reuse:a2',
        amountMicroUsd: microUsd(150_000n),
        taskId: taskA.result.taskId,
        stepId: taskA.result.steps[0]!.stepId,
        metadata: { cost_category: 'REUSE' },
      });

      const uB1 = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-b1',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'cold_start:b1',
        amountMicroUsd: microUsd(2_000_000n),
        taskId: taskB.result.taskId,
        stepId: taskB.result.steps[0]!.stepId,
        metadata: { cost_category: 'COLD_START' },
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-b1-corr',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'cold_start:b1-corr',
        amountMicroUsd: microUsd(-500_000n),
        correctionOf: uB1.result.usageEntryId,
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-b2',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'reuse:b2',
        amountMicroUsd: microUsd(700_000n),
        taskId: taskB.result.taskId,
        stepId: taskB.result.steps[0]!.stepId,
        metadata: { cost_category: 'REUSE' },
      });

      const uLeg = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-leg',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'reuse:leg',
        amountMicroUsd: microUsd(250_000n),
        taskId: taskLegacy.result.taskId,
        stepId: taskLegacy.result.steps[0]!.stepId,
        metadata: { cost_category: 'REUSE' },
      });
      expect(uLeg.result.businessScope).toBe('legacy-org-scope');

      // Standalone unbound usage (excluded from all named scopes, included in '*')
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'b3-u-unbound',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'reuse:unbound',
        amountMicroUsd: microUsd(999_000n),
        metadata: { cost_category: 'REUSE' },
      });

      const cutoffAt = addDaysIso(startedAtIso, 31);
      const snapA = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'b3-snap-a',
        windowId: winA.result.windowId,
        cutoffAt,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(snapA.result.sampleCount).toBe(4); // 2 runs + 1 dispatch + 1 ticket
      expect(snapA.result.unknownCount).toBe(2);
      expect(snapA.result.unknownRateBps).toBe(5000n); // 2/4 = 50%
      expect(snapA.result.errorRateBps).toBe(5000n); // (0 failed + 2 unknown) / 4; zero failed runs leaked from scope-b
      expect(snapA.result.coldStartCostMicroUsd).toBe(300_000n);
      expect(snapA.result.reuseCostMicroUsd).toBe(150_000n);
      expect(snapA.result.totalCostMicroUsd).toBe(450_000n);

      const snapB = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'b3-snap-b',
        windowId: winB.result.windowId,
        cutoffAt,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(snapB.result.sampleCount).toBe(6); // 3 failed runs + 2 dispatch + 1 ticket
      expect(snapB.result.unknownCount).toBe(3);
      expect(snapB.result.unknownRateBps).toBe(5000n); // 3/6 = 50%
      expect(snapB.result.errorRateBps).toBe(10000n); // (3 failed + 3 unknown) / 6 = 100%
      expect(snapB.result.coldStartCostMicroUsd).toBe(1_500_000n);
      expect(snapB.result.reuseCostMicroUsd).toBe(700_000n);
      expect(snapB.result.totalCostMicroUsd).toBe(2_200_000n);

      const snapLegacy = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'b3-snap-leg',
        windowId: winLegacy.result.windowId,
        cutoffAt,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(snapLegacy.result.sampleCount).toBe(1);
      expect(snapLegacy.result.unknownCount).toBe(0);
      expect(snapLegacy.result.coldStartCostMicroUsd).toBe(0n);
      expect(snapLegacy.result.reuseCostMicroUsd).toBe(250_000n);
      expect(snapLegacy.result.totalCostMicroUsd).toBe(250_000n);

      const snapAll = await captureSloObservationSnapshot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
        idempotencyKey: 'b3-snap-all',
        windowId: winAll.result.windowId,
        cutoffAt,
        cognitiveObservations: fullHealthyCognitiveObservations(),
      });
      expect(snapAll.result.sampleCount).toBe(12); // 4 + 6 + 1 + 1 unbound UNKNOWN ticket
      expect(snapAll.result.unknownCount).toBe(6); // 2 + 3 + 0 + 1
      expect(snapAll.result.coldStartCostMicroUsd).toBe(1_800_000n);
      expect(snapAll.result.reuseCostMicroUsd).toBe(2_099_000n);
      expect(snapAll.result.totalCostMicroUsd).toBe(3_899_000n);
    });
  });

  it('B3 F-002: enforces atomic SAFE_STOP across transitionDegradationTier, executeProviderContinuityDrill, and registerContinuityPlan (fencing leases, flipping company_guard.stopped, blocking PublishCapability & quota handoffs)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);

      const setupActiveCompany = async (key: string) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: `SafeStop Corp ${key}`,
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: `boot-ss-${key}`,
        });
        const worker = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `ss-worker-${key}`,
          orgId: seeded.rootOrgId,
          kind: 'agent',
          name: `Worker ${key}`,
          agentLifecycle: 'ACTIVE',
          permissions: [
            'task.create',
            'task.transition',
            'step.claim',
            'step.result.submit',
            'org.request.route',
            'view.query',
          ],
        });
        const acct = await registerProviderAccount(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `ss-acct-${key}`,
          providerName: 'openai',
          accountFingerprint: `fp-ss-${key}`,
          credentialRef: `vault://ss/${key}`,
        });
        const task = await createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `ss-task-${key}`,
          orgId: seeded.rootOrgId,
          title: `Active Lease Task ${key}`,
          steps: [{ stepKey: 's1', title: 'Run step' }],
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: task.result.taskId,
          targetStatus: 'READY',
          expectedVersion: 1,
          idempotencyKey: `ss-t-ready-${key}`,
        });
        await transitionTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          taskId: task.result.taskId,
          targetStatus: 'ACTIVE',
          expectedVersion: 2,
          idempotencyKey: `ss-t-act-${key}`,
        });
        const claim = await claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: task.result.steps[0]!.stepId,
          idempotencyKey: `ss-claim-${key}`,
        });
        const reservedTicket = await requestGatewaySlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `ss-slot-${key}`,
          providerAccountId: acct.result.providerAccountId,
          requestKind: 'llm',
          requestKey: `ss:req:${key}`,
        });
        expect(reservedTicket.result.state).toBe('RESERVED');
        return { seeded, worker, acct, claim, reservedTicket };
      };

      const assertSafeStopEnforced = async (
        ctx: Awaited<ReturnType<typeof setupActiveCompany>>,
        key: string,
      ) => {
        const guardRes = await pool.query<{ readonly stopped: boolean; readonly stop_epoch: string | number }>(
          'SELECT stopped, stop_epoch FROM opc.company_guard WHERE company_id = $1',
          [ctx.seeded.companyId],
        );
        expect(guardRes.rows[0]!.stopped).toBe(true);
        expect(Number(guardRes.rows[0]!.stop_epoch)).toBeGreaterThanOrEqual(1);

        const leaseRes = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
          'SELECT active, revoked FROM opc.lease WHERE company_id = $1 AND id = $2',
          [ctx.seeded.companyId, ctx.claim.result.leaseId],
        );
        expect(leaseRes.rows[0]!).toEqual({ active: false, revoked: true });

        await expectOpcErrorCode(
          bus.execute({
            command: 'PublishCapability',
            companyId: ctx.seeded.companyId,
            actorPrincipalId: ctx.seeded.founderPrincipalId,
            idempotencyKey: `ss-pub-blocked-${key}`,
            payload: { action: 'probe' },
            handler: async () => ({ result: { ok: true } }),
          }),
          'COMPANY_STOPPED',
        );
        await expectOpcErrorCode(
          requestGatewaySlot(bus, {
            companyId: ctx.seeded.companyId,
            actorPrincipalId: ctx.worker.result.principalId,
            idempotencyKey: `ss-slot-blocked-${key}`,
            providerAccountId: ctx.acct.result.providerAccountId,
            requestKind: 'llm',
            requestKey: `ss:blocked:${key}`,
          }),
          'COMPANY_STOPPED',
        );
        await expectOpcErrorCode(
          markTicketHandoff(bus, {
            companyId: ctx.seeded.companyId,
            actorPrincipalId: ctx.worker.result.principalId,
            idempotencyKey: `ss-handoff-blocked-${key}`,
            ticketId: ctx.reservedTicket.result.ticketId,
          }),
          'COMPANY_STOPPED',
        );
      };

      // Path 1: transitionDegradationTier -> SAFE_STOP
      const ctx1 = await setupActiveCompany('transition');
      const plan1 = await registerContinuityPlan(bus, {
        companyId: ctx1.seeded.companyId,
        actorPrincipalId: ctx1.seeded.founderPrincipalId,
        idempotencyKey: 'ss-plan-1',
        providerKey: 'openai-1',
        primaryAccountId: ctx1.acct.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      await transitionDegradationTier(bus, {
        companyId: ctx1.seeded.companyId,
        actorPrincipalId: ctx1.seeded.founderPrincipalId,
        idempotencyKey: 'ss-trans-1',
        planId: plan1.result.planId,
        expectedVersion: 1,
        nextTier: 'SAFE_STOP',
        triggerReason: 'Manual SAFE_STOP escalation',
      });
      await assertSafeStopEnforced(ctx1, 'transition');

      // Path 2: executeProviderContinuityDrill -> SAFE_STOP (LEDGER_OR_AUTHZ_FAILURE)
      const ctx2 = await setupActiveCompany('drill');
      const plan2 = await registerContinuityPlan(bus, {
        companyId: ctx2.seeded.companyId,
        actorPrincipalId: ctx2.seeded.founderPrincipalId,
        idempotencyKey: 'ss-plan-2',
        providerKey: 'openai-2',
        primaryAccountId: ctx2.acct.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      const drillRes = await executeProviderContinuityDrill(bus, {
        companyId: ctx2.seeded.companyId,
        actorPrincipalId: ctx2.seeded.founderPrincipalId,
        idempotencyKey: 'ss-drill-2',
        planId: plan2.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: ctx2.claim.result.leaseId,
        targetLeaseRef: 'lease:ss-2-new',
        sourceManifestRef: 'man:ss-2',
        targetManifestRef: 'man:ss-2-new',
      });
      expect(drillRes.result.plan.degradationTier).toBe('SAFE_STOP');
      await assertSafeStopEnforced(ctx2, 'drill');

      // Path 3: registerContinuityPlan with initial degradationTier: 'SAFE_STOP'
      const ctx3 = await setupActiveCompany('register');
      const plan3 = await registerContinuityPlan(bus, {
        companyId: ctx3.seeded.companyId,
        actorPrincipalId: ctx3.seeded.founderPrincipalId,
        idempotencyKey: 'ss-plan-3',
        providerKey: 'openai-3',
        primaryAccountId: ctx3.acct.result.providerAccountId,
        fallbackTargets: [],
        degradationTier: 'SAFE_STOP',
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      expect(plan3.result.degradationTier).toBe('SAFE_STOP');
      await assertSafeStopEnforced(ctx3, 'register');
    });
  });

  it('B3 F-002: enforces READ_ONLY (blocking mutations & quota while allowing recovery, SettleUsage, QueryAuthorizedView), CAPACITY_LIMITED emergency reserve, and CORE_ONLY priority gating', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Tier Ladder Enforcement Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: {
          maxAgents: 10,
          maxRequests: 4,
          maxQueued: 10,
          maxWaitMs: 60_000,
        },
        idempotencyKey: 'boot-tiers',
      });
      const evaluator = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-eval',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'Tier Evaluator',
        permissions: ['capability.publish', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'Tier Worker',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'task.create',
          'action.prepare',
          'capability.publish',
          'org.request.route',
          'view.query',
        ],
      });
      const acct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-tiers-1',
        credentialRef: 'vault://tiers/1',
      });
      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-env',
        accountId: seeded.budgetAccountId,
        orgId: seeded.rootOrgId,
        label: 'Tiers Envelope',
        capMicroUsd: microUsd(5_000_000n),
      });

      const plan = await registerContinuityPlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-plan',
        providerKey: 'openai-tiers',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 60,
      });

      // --- 1. CAPACITY_LIMITED (maxRequests=4, emergencyReserveSlots=2 => nonEmergencyCap=2) ---
      await transitionDegradationTier(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-to-cap',
        planId: plan.result.planId,
        expectedVersion: 1,
        nextTier: 'CAPACITY_LIMITED',
        triggerReason: 'Enable emergency slot reserve',
      });

      const std1 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-std-1',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'llm',
        requestKey: 'cap:std1',
        priority: 10,
      });
      const std2 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-std-2',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'llm',
        requestKey: 'cap:std2',
        priority: 20,
      });
      expect(std1.result.state).toBe('RESERVED');
      expect(std2.result.state).toBe('RESERVED');

      // Standard ticket (priority < 80) when 2 of 4 slots are occupied CANNOT take reserve slots -> QUEUED!
      const std3Queued = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-std-3',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'llm',
        requestKey: 'cap:std3',
        priority: 79,
      });
      expect(std3Queued.result.state).toBe('QUEUED');

      // Emergency ticket (priority >= 80) IS admitted immediately into the reserve!
      const emg1 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-emg-1',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'emergency',
        requestKey: 'cap:emg1',
        priority: 80,
      });
      const emg2 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-emg-2',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'emergency',
        requestKey: 'cap:emg2',
        priority: 95,
      });
      expect(emg1.result.state).toBe('RESERVED');
      expect(emg2.result.state).toBe('RESERVED');

      // Queue another emergency ticket while full (4/4), then release emg2 -> promotes emg3Queued, keeps std3Queued QUEUED!
      const emg3Queued = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-emg-3',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'emergency',
        requestKey: 'cap:emg3',
        priority: 85,
      });
      expect(emg3Queued.result.state).toBe('QUEUED');

      await markTicketHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'cap-emg2-handoff',
        ticketId: emg2.result.ticketId,
      });
      const relEmg2 = await releaseOrObserveTicket(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'cap-emg2-release',
        ticketId: emg2.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'ev:done',
      });
      expect(relEmg2.result.promotedTickets.map((t) => t.ticketId)).toEqual([emg3Queued.result.ticketId]);

      // Release remaining occupied slots to free capacity for CORE_ONLY tests
      for (const tk of [std1.result.ticketId, std2.result.ticketId, emg1.result.ticketId]) {
        await markTicketHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `cap-ho-${tk}`,
          ticketId: tk,
        });
        await releaseOrObserveTicket(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `cap-rel-${tk}`,
          ticketId: tk,
          outcome: 'RELEASED',
          evidenceRef: 'ev:cleanup',
        });
      }

      // --- 2. CORE_ONLY (blocks priority < 50 in requestGatewaySlot & markTicketHandoff; allows priority >= 50) ---
      await transitionDegradationTier(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tiers-to-core',
        planId: plan.result.planId,
        expectedVersion: 2,
        nextTier: 'CORE_ONLY',
        triggerReason: 'Restrict to core requests only',
      });

      // Preexisting RESERVED ticket emg3Queued (priority 85 >= 50) CAN mark handoff; non-core ticket cannot!
      const nonCoreNew = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'core-noncore-new',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'batch',
        requestKey: 'core:noncore',
        priority: 49,
      });
      expect(nonCoreNew.result.state).toBe('QUEUED');

      const coreNew = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'core-ok-new',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'core',
        requestKey: 'core:ok',
        priority: 50,
      });
      expect(coreNew.result.state).toBe('RESERVED');

      // Test markTicketHandoff rejection under CORE_ONLY for a RESERVED ticket with priority < 50:
      // Temporarily step back to FULL, reserve priority=20, return to CORE_ONLY, then attempt markTicketHandoff!
      await transitionDegradationTier(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'core-to-full-tmp',
        planId: plan.result.planId,
        expectedVersion: 3,
        nextTier: 'FULL',
        triggerReason: 'Temp FULL to reserve low-priority ticket',
      });
      // Bump maxRequests to 10 so queue doesn't block immediate reserve of lowPrioReserved
      await setQuotaPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'core-bump-quota',
        expectedVersion: 1,
        maxAgents: 10,
        maxRequests: 10,
        maxQueued: 10,
        maxWaitMs: 60_000,
      });
      const lowPrioReserved = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'core-low-resv',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'batch',
        requestKey: 'core:low-resv',
        priority: 20,
      });
      expect(lowPrioReserved.result.state).toBe('RESERVED');

      await transitionDegradationTier(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'full-to-core-2',
        planId: plan.result.planId,
        expectedVersion: 4,
        nextTier: 'CORE_ONLY',
        triggerReason: 'Re-enter CORE_ONLY with low-prio ticket reserved',
      });
      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'core-low-handoff-blocked',
          ticketId: lowPrioReserved.result.ticketId,
        }),
        'RESOURCE_BUSY',
      );
      const coreHandoffOk = await markTicketHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'core-ok-handoff',
        ticketId: coreNew.result.ticketId,
      });
      expect(coreHandoffOk.result.state).toBe('HANDOFF_MARKED');

      // --- 3. READ_ONLY (blocks CreateTask/PublishCapability/quota while allowing SettleUsage, QueryAuthorizedView, and human/service recovery) ---
      await transitionDegradationTier(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'core-to-ro',
        planId: plan.result.planId,
        expectedVersion: 5,
        nextTier: 'READ_ONLY',
        triggerReason: 'Enter READ_ONLY maintenance mode',
      });

      await expectOpcErrorCode(
        createTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ro-create-task-blocked',
          orgId: seeded.rootOrgId,
          title: 'Blocked in READ_ONLY',
          steps: [{ stepKey: 's1', title: 'S1' }],
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        registerOperationWindow(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ro-pub-blocked',
          name: 'Blocked Window',
          businessScope: '*',
          windowDays: 30,
          baselineRef: 'b:ro',
          metricPolicyVersion: 'v1.1',
          objectives: defaultObjectives(),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: evaluator.result.principalId,
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        requestGatewaySlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ro-slot-blocked',
          providerAccountId: acct.result.providerAccountId,
          requestKind: 'core',
          requestKey: 'ro:slot',
          priority: 100,
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ro-handoff-blocked',
          ticketId: emg3Queued.result.ticketId,
        }),
        'COMPANY_STOPPED',
      );

      // SettleUsage and QueryAuthorizedView STILL succeed under READ_ONLY
      const roUsage = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ro-settle-ok',
        envelopeId: env.result.envelopeId,
        providerAccount: 'openai-primary',
        billLine: 'reuse:ro-audit',
        amountMicroUsd: microUsd(10_000n),
      });
      expect(roUsage.result.amountMicroUsd).toBe('10000');

      const roRead = await listOperationWindows(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
      });
      expect(roRead.result).toEqual([]);
      const roDeg = await getCurrentDegradationState(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluator.result.principalId,
      });
      expect(roDeg.result.overallTier).toBe('READ_ONLY');

      // Agent cannot recover READ_ONLY -> FULL (FORBIDDEN); human/service CAN recover!
      await expectOpcErrorCode(
        transitionDegradationTier(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: 'ro-agent-recover-deny',
          planId: plan.result.planId,
          expectedVersion: 6,
          nextTier: 'FULL',
          triggerReason: 'Agent recovery attempt',
        }),
        'FORBIDDEN',
      );
      const roRecovered = await transitionDegradationTier(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ro-human-recover-ok',
        planId: plan.result.planId,
        expectedVersion: 6,
        nextTier: 'FULL',
        triggerReason: 'Authorized human recovery from READ_ONLY',
      });
      expect(roRecovered.result.plan.degradationTier).toBe('FULL');

      // General mutations work again after exiting READ_ONLY!
      const postRecoverTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'post-ro-task-ok',
        orgId: seeded.rootOrgId,
        title: 'Task After READ_ONLY Recovery',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });
      expect(postRecoverTask.result.status).toBe('DRAFT');
    });
  });

  it('B3 F-002: requires real live external gateway probes & PG16 lease drain for PROVIDER_DISCONNECT, MCP_DISCONNECT, and WORKER_DRAIN continuity drills', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Real Probe Continuity Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-probes',
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probes-approver',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'Probe Approver',
        permissions: ['action.approve', 'capability.publish', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probes-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'Probe Worker',
        agentLifecycle: 'ACTIVE',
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
      const acct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probes-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-probes-1',
        credentialRef: 'vault://probes/1',
      });
      const plan = await registerContinuityPlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probes-plan',
        providerKey: 'openai-probes',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'anthropic-fb',
            providerKey: 'anthropic',
            failoverMode: 'REBUILD',
          },
        ],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      // 1. PROVIDER_DISCONNECT: failing fallbackModelGateway & zero checkpoints -> FAIL; working MockModelProvider -> PASS
      const failingFallback = new MockModelProvider({
        providerId: 'anthropic-broken',
        faultMode: 'error',
        errorMessage: 'Fallback endpoint unreachable',
      });
      const healthyFallback = new MockModelProvider({
        providerId: 'anthropic-healthy',
      });

      const providerFailDrill = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'probe-prov-fail',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:p1',
          targetLeaseRef: 'lease:p2',
          sourceManifestRef: 'man:p1',
          targetManifestRef: 'man:p2',
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'openai-down', faultMode: 'error' }),
          fallbackModelGateway: failingFallback,
        },
      );
      expect(providerFailDrill.result.blocked).toBe(true);
      expect(providerFailDrill.result.drill.verdict).toBe('FAIL');
      expect(providerFailDrill.result.drill.evidence['reasons']).toContain(
        'provider_fallback_probe_failed',
      );

      const providerPassDrill = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'probe-prov-pass',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:p2',
          targetLeaseRef: 'lease:p3',
          sourceManifestRef: 'man:p2',
          targetManifestRef: 'man:p3',
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'openai-down', faultMode: 'error' }),
          fallbackModelGateway: healthyFallback,
        },
      );
      expect(providerPassDrill.result.blocked).toBe(false);
      expect(providerPassDrill.result.drill.verdict).toBe('PASS');
      expect(providerPassDrill.result.drill.evidence['runtimeProbe']).toMatchObject({
        drillKind: 'PROVIDER_DISCONNECT',
        verified: true,
        fallbackProbeAttempted: true,
        fallbackProbeSucceeded: true,
        fallbackProviderId: 'anthropic-healthy',
      });

      // 2. Seed live active lease + UNKNOWN dispatch_attempt for MCP_DISCONNECT and WORKER_DRAIN tests
      const task = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probe-task',
        orgId: seeded.rootOrgId,
        title: 'Live Lease & Unknown Action Task',
        steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1', capabilityRef: 'cap:ext' }],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'probe-t-ready',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'probe-t-act',
      });
      const claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: task.result.steps[0]!.stepId,
        idempotencyKey: 'probe-claim',
      });
      const prep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'probe-prep',
        taskId: task.result.taskId,
        stepId: task.result.steps[0]!.stepId,
        runId: claim.result.runId,
        capabilityRef: 'cap:ext',
        businessKey: 'bk-probe-unk',
        params: { x: 1 },
        requiresApproval: true,
      });
      const appr = await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'probe-appr',
        actionIntentId: prep.result.actionIntentId,
        expectedParamsHash: prep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'probe-commit',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
        approvalId: appr.result.approvalId,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'probe-handoff',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'probe-unk',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        errorDetail: 'MCP socket dropped mid-call',
      });

      // 3. MCP_DISCONNECT: failing mcpGateway.listTools() -> FAIL; healthy ManagedMcpGateway + untouched UNKNOWN attempt -> PASS
      const brokenMcpGateway: McpGatewayPort = {
        async listTools() {
          throw new Error('MCP server ECONNREFUSED');
        },
        async callTool() {
          throw new Error('MCP server ECONNREFUSED');
        },
      };
      const mcpFailDrill = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'probe-mcp-fail',
          planId: plan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 4, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: claim.result.leaseId,
          targetLeaseRef: 'lease:mcp-2',
          sourceManifestRef: 'man:mcp-1',
          targetManifestRef: 'man:mcp-2',
          mcpContext: {
            sourceGeneration: 1,
            targetGeneration: 2,
            reauthenticated: true,
            schemaRediscovered: true,
            schemaDigestChanged: false,
            schemaApprovedIfChanged: true,
            replayedIrreversibleAction: false,
          },
        },
        { mcpGateway: brokenMcpGateway },
      );
      expect(mcpFailDrill.result.blocked).toBe(true);
      expect(mcpFailDrill.result.drill.verdict).toBe('FAIL');
      expect(mcpFailDrill.result.drill.evidence['reasons']).toContain('mcp_reconnect_probe_failed');

      const healthyMcpGateway = new ManagedMcpGateway();
      const mcpPassDrill = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'probe-mcp-pass',
          planId: plan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
          sourceLeaseRef: claim.result.leaseId,
          targetLeaseRef: 'lease:mcp-3',
          sourceManifestRef: 'man:mcp-1',
          targetManifestRef: 'man:mcp-3',
          mcpContext: {
            sourceGeneration: 1,
            targetGeneration: 2,
            reauthenticated: true,
            schemaRediscovered: true,
            schemaDigestChanged: false,
            schemaApprovedIfChanged: true,
            replayedIrreversibleAction: false,
          },
        },
        { mcpGateway: healthyMcpGateway },
      );
      expect(mcpPassDrill.result.blocked).toBe(false);
      expect(mcpPassDrill.result.drill.verdict).toBe('PASS');
      expect(mcpPassDrill.result.drill.unknownActionsPreserved).toBe(true);
      expect(mcpPassDrill.result.drill.evidence['runtimeProbe']).toMatchObject({
        drillKind: 'MCP_DISCONNECT',
        verified: true,
        mcpProbeAttempted: true,
        mcpProbeSucceeded: true,
        preservedUnknownDispatchAttemptIds: [committed.result.dispatchAttemptId],
      });

      const attemptRow = await pool.query<{ readonly status: string }>(
        'SELECT status FROM opc.dispatch_attempt WHERE company_id = $1 AND id = $2',
        [seeded.companyId, committed.result.dispatchAttemptId],
      );
      expect(attemptRow.rows[0]!.status).toBe('UNKNOWN');

      // 4. WORKER_DRAIN: fails with active lease when drainWorker is omitted/false; succeeds with drainWorker: true and fences lease in PG16
      const drainWithoutFence = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probe-drain-nofence',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        workerPrincipalId: worker.result.principalId,
        drainWorker: false,
        sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: claim.result.leaseId,
        targetLeaseRef: 'lease:drain-1',
        sourceManifestRef: 'man:drain-1',
        targetManifestRef: 'man:drain-2',
      });
      expect(drainWithoutFence.result.blocked).toBe(true);
      expect(drainWithoutFence.result.drill.verdict).toBe('FAIL');
      expect(drainWithoutFence.result.workerDrain!.cleanDrain).toBe(false);
      expect(drainWithoutFence.result.workerDrain!.fencedLeaseCount).toBe(0);

      const leaseBeforeFence = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
        'SELECT active, revoked FROM opc.lease WHERE company_id = $1 AND id = $2',
        [seeded.companyId, claim.result.leaseId],
      );
      expect(leaseBeforeFence.rows[0]!).toEqual({ active: true, revoked: false });

      const drainWithFence = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'probe-drain-fence',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        workerPrincipalId: worker.result.principalId,
        drainWorker: true,
        sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: claim.result.leaseId,
        targetLeaseRef: 'lease:drain-2',
        sourceManifestRef: 'man:drain-2',
        targetManifestRef: 'man:drain-3',
      });
      expect(drainWithFence.result.blocked).toBe(false);
      expect(drainWithFence.result.drill.verdict).toBe('PASS');
      expect(drainWithFence.result.workerDrain!.cleanDrain).toBe(true);
      expect(drainWithFence.result.workerDrain!.newClaimsBlocked).toBe(true);
      expect(drainWithFence.result.workerDrain!.fencedLeaseCount).toBe(1);

      const leaseAfterFence = await pool.query<{ readonly active: boolean; readonly revoked: boolean }>(
        'SELECT active, revoked FROM opc.lease WHERE company_id = $1 AND id = $2',
        [seeded.companyId, claim.result.leaseId],
      );
      expect(leaseAfterFence.rows[0]!).toEqual({ active: false, revoked: true });
    });
  });

  it('B3 F-009: enforces preflight authorization, cross-operation idempotent replay, and IDEMPOTENCY_CONFLICT with ZERO external gateway/MCP I/O', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Preflight Zero IO Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'f009-boot',
      });
      const rogueAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-rogue-agent',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'F009 Rogue Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['capability.publish', 'action.reconcile', 'view.query'],
      });
      const readOnlyHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-ro-human',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'F009 ReadOnly Human',
        permissions: ['view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'F009 Worker',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'action.prepare',
          'action.commit',
          'view.query',
        ],
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-approver',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'F009 Approver',
        permissions: ['action.approve', 'capability.publish', 'view.query'],
      });
      const acct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-f009-1',
        credentialRef: 'vault://f009/1',
      });
      const plan = await registerContinuityPlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-plan',
        providerKey: 'openai-f009',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'anthropic-fb',
            providerKey: 'anthropic',
            failoverMode: 'REBUILD',
          },
        ],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      // Seed live UNKNOWN dispatch_attempt for MCP_DISCONNECT
      const task = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-task',
        orgId: seeded.rootOrgId,
        title: 'F009 Unknown Attempt Task',
        steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1', capabilityRef: 'cap:ext' }],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'f009-t-ready',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'f009-t-act',
      });
      const claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: task.result.steps[0]!.stepId,
        idempotencyKey: 'f009-claim',
      });
      const prep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'f009-prep',
        taskId: task.result.taskId,
        stepId: task.result.steps[0]!.stepId,
        runId: claim.result.runId,
        capabilityRef: 'cap:ext',
        businessKey: 'bk-f009-unk',
        params: { x: 1 },
        requiresApproval: true,
      });
      const appr = await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'f009-appr',
        actionIntentId: prep.result.actionIntentId,
        expectedParamsHash: prep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'f009-commit',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
        approvalId: appr.result.approvalId,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'f009-handoff',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'f009-unk',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        errorDetail: 'MCP connection dropped',
      });

      const primaryInner = new MockModelProvider({
        providerId: 'openai-down',
        faultMode: 'error',
        errorMessage: 'Primary outage',
      });
      const fallbackInner = new MockModelProvider({
        providerId: 'anthropic-healthy',
      });
      const mcpInner = new ManagedMcpGateway();

      let primaryInvokeCalls = 0;
      let fallbackInvokeCalls = 0;
      let mcpListToolsCalls = 0;
      let mcpCallToolCalls = 0;

      const primarySpy: ModelGatewayPort = {
        describe(): ModelCapabilities {
          return primaryInner.describe();
        },
        invokeStream(req: ModelInvokeRequest, signal?: AbortSignal): AsyncIterable<ModelStreamEvent> {
          primaryInvokeCalls += 1;
          return primaryInner.invokeStream(req, signal);
        },
      };
      const fallbackSpy: ModelGatewayPort = {
        describe(): ModelCapabilities {
          return fallbackInner.describe();
        },
        invokeStream(req: ModelInvokeRequest, signal?: AbortSignal): AsyncIterable<ModelStreamEvent> {
          fallbackInvokeCalls += 1;
          return fallbackInner.invokeStream(req, signal);
        },
      };
      const mcpSpy: McpGatewayPort = {
        async listTools(): Promise<McpToolDescriptor[]> {
          mcpListToolsCalls += 1;
          return await mcpInner.listTools();
        },
        async callTool(req: McpToolCallRequest, signal?: AbortSignal): Promise<McpToolCallResult> {
          mcpCallToolCalls += 1;
          return await mcpInner.callTool(req, signal);
        },
      };

      const runtimeDeps = {
        primaryModelGateway: primarySpy,
        fallbackModelGateway: fallbackSpy,
        mcpGateway: mcpSpy,
      };

      // 1. Unauthorized callers (agent OR human without PublishCapability/ReconcileFact) -> FORBIDDEN with 0 gateway/MCP calls!
      for (const [label, unauthorizedId] of [
        ['agent', rogueAgent.result.principalId],
        ['readonly-human', readOnlyHuman.result.principalId],
      ] as const) {
        await expectOpcErrorCode(
          executeProviderContinuityDrill(
            bus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: unauthorizedId,
              idempotencyKey: `f009-unauth-prov-${label}`,
              planId: plan.result.planId,
              drillKind: 'PROVIDER_DISCONNECT',
              failureCause: 'PROVIDER_OUTAGE',
              requestedFailoverMode: 'REBUILD',
              accountSwitchAttempted: false,
              sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
              targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
              sourceLeaseRef: 'lease:u1',
              targetLeaseRef: 'lease:u2',
              sourceManifestRef: 'man:u1',
              targetManifestRef: 'man:u2',
            },
            runtimeDeps,
          ),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          executeProviderContinuityDrill(
            bus,
            {
              companyId: seeded.companyId,
              actorPrincipalId: unauthorizedId,
              idempotencyKey: `f009-unauth-mcp-${label}`,
              planId: plan.result.planId,
              drillKind: 'MCP_DISCONNECT',
              failureCause: 'TOOL_FAILURE',
              requestedFailoverMode: 'REBUILD',
              accountSwitchAttempted: false,
              previousMcpGeneration: 1,
              currentMcpGeneration: 2,
              unknownAttemptId: committed.result.dispatchAttemptId,
              sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
              targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
              sourceLeaseRef: 'lease:u3',
              targetLeaseRef: 'lease:u4',
              sourceManifestRef: 'man:u3',
              targetManifestRef: 'man:u4',
            },
            runtimeDeps,
          ),
          'FORBIDDEN',
        );
      }
      expect(primaryInvokeCalls).toBe(0);
      expect(fallbackInvokeCalls).toBe(0);
      expect(mcpListToolsCalls).toBe(0);
      expect(mcpCallToolCalls).toBe(0);

      // 2. Authorized PROVIDER_DISCONNECT executes probe once; replay & conflict make ZERO additional gateway calls!
      const provInput = {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-auth-prov-1',
        planId: plan.result.planId,
        drillKind: 'PROVIDER_DISCONNECT' as const,
        failureCause: 'PROVIDER_OUTAGE' as const,
        requestedFailoverMode: 'REBUILD' as const,
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:p1',
        targetLeaseRef: 'lease:p2',
        sourceManifestRef: 'man:p1',
        targetManifestRef: 'man:p2',
      };
      const provFirst = await executeProviderContinuityDrill(bus, provInput, runtimeDeps);
      expect(provFirst.replayed).toBe(false);
      expect(provFirst.result.blocked).toBe(false);
      expect(provFirst.result.drill.verdict).toBe('PASS');
      expect(primaryInvokeCalls).toBe(1);
      expect(fallbackInvokeCalls).toBe(1);

      const provReplay = await executeProviderContinuityDrill(bus, provInput, runtimeDeps);
      expect(provReplay.replayed).toBe(true);
      expect(provReplay.result).toEqual(provFirst.result);
      expect(primaryInvokeCalls).toBe(1);
      expect(fallbackInvokeCalls).toBe(1);

      await expectOpcErrorCode(
        executeProviderContinuityDrill(
          bus,
          { ...provInput, targetLeaseRef: 'lease:tampered-prov' },
          runtimeDeps,
        ),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(primaryInvokeCalls).toBe(1);
      expect(fallbackInvokeCalls).toBe(1);

      // 3. Authorized MCP_DISCONNECT executes listTools() once; replay & conflict make ZERO additional MCP calls!
      const mcpInput = {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-auth-mcp-1',
        planId: plan.result.planId,
        drillKind: 'MCP_DISCONNECT' as const,
        failureCause: 'TOOL_FAILURE' as const,
        requestedFailoverMode: 'REBUILD' as const,
        accountSwitchAttempted: false,
        unknownAttemptId: committed.result.dispatchAttemptId,
        previousMcpGeneration: 1,
        currentMcpGeneration: 2,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: claim.result.leaseId,
        targetLeaseRef: 'lease:m2',
        sourceManifestRef: 'man:m1',
        targetManifestRef: 'man:m2',
      };
      const mcpFirst = await executeProviderContinuityDrill(bus, mcpInput, runtimeDeps);
      expect(mcpFirst.replayed).toBe(false);
      expect(mcpFirst.result.blocked).toBe(false);
      expect(mcpFirst.result.drill.verdict).toBe('PASS');
      expect(mcpListToolsCalls).toBe(1);
      expect(mcpCallToolCalls).toBe(0);

      const mcpReplay = await executeProviderContinuityDrill(bus, mcpInput, runtimeDeps);
      expect(mcpReplay.replayed).toBe(true);
      expect(mcpReplay.result).toEqual(mcpFirst.result);
      expect(mcpListToolsCalls).toBe(1);

      await expectOpcErrorCode(
        executeProviderContinuityDrill(
          bus,
          { ...mcpInput, currentMcpGeneration: 3 },
          runtimeDeps,
        ),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(mcpListToolsCalls).toBe(1);

      // 4. Stop company -> cross-operation ReconcileFact replay & IDEMPOTENCY_CONFLICT still perform ZERO gateway/MCP I/O!
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-stop',
        reason: 'Verify stopped replay zero-IO',
      });
      const provStoppedReplay = await executeProviderContinuityDrill(bus, provInput, runtimeDeps);
      expect(provStoppedReplay.replayed).toBe(true);
      expect(mcpListToolsCalls).toBe(1);
      expect(primaryInvokeCalls).toBe(1);
      expect(fallbackInvokeCalls).toBe(1);

      const mcpStoppedReplay = await executeProviderContinuityDrill(bus, mcpInput, runtimeDeps);
      expect(mcpStoppedReplay.replayed).toBe(true);
      expect(mcpListToolsCalls).toBe(1);

      await expectOpcErrorCode(
        executeProviderContinuityDrill(
          bus,
          { ...provInput, targetManifestRef: 'man:stopped-tamper' },
          runtimeDeps,
        ),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(primaryInvokeCalls).toBe(1);
      expect(fallbackInvokeCalls).toBe(1);
      expect(mcpListToolsCalls).toBe(1);
      expect(mcpCallToolCalls).toBe(0);
    });
  });

  it('B3 F-002 (Round 3): enforces plan-bound failover (no HTTP modelGateway substitution), checkpoint/lease fencing, MCP new-generation handover & duplicate-retry rejection, and WORKER_DRAIN claim blocking + unblock', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Round3 Continuity Hardening Corp',
        capMicroUsd: microUsd(30_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'r3-boot',
      });
      const approver = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-approver',
        orgId: seeded.rootOrgId,
        kind: 'human',
        name: 'R3 Approver',
        permissions: ['action.approve', 'capability.publish', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-worker',
        orgId: seeded.rootOrgId,
        kind: 'agent',
        name: 'R3 Worker',
        agentLifecycle: 'ACTIVE',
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
      const acct = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-r3-1',
        credentialRef: 'vault://r3/1',
      });
      const plan = await registerContinuityPlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-plan',
        providerKey: 'openai-r3',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'anthropic-fb',
            providerKey: 'anthropic',
            failoverMode: 'REBUILD',
          },
        ],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      // --- A. PROVIDER_DISCONNECT plan-bound failover & HTTP no-substitution ---
      // A1. Primary succeeds -> FAIL (provider_primary_did_not_fail), fallback NOT invoked
      const healthyPrimary = new MockModelProvider({ providerId: 'openai-healthy' });
      const validFallbackUnused = new MockModelProvider({ providerId: 'anthropic-unused' });
      const primaryOkFail = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-prov-primary-ok',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:r3-1',
          targetLeaseRef: 'lease:r3-2',
          sourceManifestRef: 'man:r3-1',
          targetManifestRef: 'man:r3-2',
        },
        {
          primaryModelGateway: healthyPrimary,
          fallbackModelGateway: validFallbackUnused,
        },
      );
      expect(primaryOkFail.result.blocked).toBe(true);
      expect(primaryOkFail.result.drill.verdict).toBe('FAIL');
      expect(primaryOkFail.result.drill.evidence['reasons']).toContain(
        'provider_primary_did_not_fail',
      );
      expect(validFallbackUnused.getCalls()).toHaveLength(0);

      // A2. Fallback matches primary providerId -> FAIL (provider_fallback_not_distinct_from_primary)
      const sameProviderFail = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-prov-same-provider',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:r3-1',
          targetLeaseRef: 'lease:r3-3',
          sourceManifestRef: 'man:r3-1',
          targetManifestRef: 'man:r3-3',
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'anthropic', faultMode: 'error' }),
          fallbackModelGateway: new MockModelProvider({ providerId: 'anthropic' }),
        },
      );
      expect(sameProviderFail.result.blocked).toBe(true);
      expect(sameProviderFail.result.drill.verdict).toBe('FAIL');
      expect(sameProviderFail.result.drill.evidence['reasons']).toContain(
        'provider_fallback_not_distinct_from_primary',
      );

      // A3. Fallback does not match plan.fallbackTargets -> FAIL (provider_fallback_not_in_plan)
      const offPlanFail = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-prov-off-plan',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:r3-1',
          targetLeaseRef: 'lease:r3-4',
          sourceManifestRef: 'man:r3-1',
          targetManifestRef: 'man:r3-4',
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'openai-down', faultMode: 'error' }),
          fallbackModelGateway: new MockModelProvider({ providerId: 'cohere-unconfigured' }),
        },
      );
      expect(offPlanFail.result.blocked).toBe(true);
      expect(offPlanFail.result.drill.verdict).toBe('FAIL');
      expect(offPlanFail.result.drill.evidence['reasons']).toContain(
        'provider_fallback_not_in_plan',
      );

      // A4. HTTP route with modelGateway ONLY (no fallbackModelGateway) MUST NOT substitute modelGateway -> FAIL!
      const singlePrimaryOnly = new MockModelProvider({
        providerId: 'openai-down',
        faultMode: 'error',
      });
      const httpNoFallbackApp = createOpcServer({
        pool,
        bus,
        modelGateway: singlePrimaryOnly,
      });
      try {
        const httpNoFallbackRes = await httpNoFallbackApp.inject({
          method: 'POST',
          url: `/api/continuity/plans/${plan.result.planId}/drills`,
          headers: { authorization: `Bearer ${seeded.founderToken!}` },
          payload: {
            drillKind: 'PROVIDER_DISCONNECT',
            failureCause: 'PROVIDER_OUTAGE',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
            targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
            sourceLeaseRef: 'lease:r3-http-1',
            targetLeaseRef: 'lease:r3-http-2',
            sourceManifestRef: 'man:r3-http-1',
            targetManifestRef: 'man:r3-http-2',
            idempotencyKey: 'r3-http-no-fallback',
          },
        });
        expect(httpNoFallbackRes.statusCode).toBe(201);
        const parsedHttp = httpNoFallbackRes.json() as {
          blocked: boolean;
          drill: { verdict: string; evidence: { reasons: string[] } };
        };
        expect(parsedHttp.blocked).toBe(true);
        expect(parsedHttp.drill.verdict).toBe('FAIL');
        expect(parsedHttp.drill.evidence.reasons).toContain(
          'provider_disconnect_unverified_no_fallback_probe_or_checkpoint',
        );
        expect(singlePrimaryOnly.getCalls()).toHaveLength(1);
      } finally {
        await httpNoFallbackApp.close();
      }

      // A5. Failing primary + distinct plan-configured fallbackModelGateway -> PASS!
      const planMatchedPass = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-prov-live-pass',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:r3-5',
          targetLeaseRef: 'lease:r3-6',
          sourceManifestRef: 'man:r3-5',
          targetManifestRef: 'man:r3-6',
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'openai-down', faultMode: 'error' }),
          fallbackModelGateway: new MockModelProvider({ providerId: 'anthropic-live' }),
        },
      );
      expect(planMatchedPass.result.blocked).toBe(false);
      expect(planMatchedPass.result.drill.verdict).toBe('PASS');
      expect(planMatchedPass.result.drill.evidence['runtimeProbe']).toMatchObject({
        liveFailoverVerified: true,
        matchedFallbackTargetKey: 'anthropic-fb',
        fallbackMatchesPlan: true,
        fallbackDistinctFromPrimary: true,
      });

      // --- B. Checkpoint & Fenced Lease Verification (PROVIDER_DISCONNECT) ---
      const cpTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-cp-task',
        orgId: seeded.rootOrgId,
        title: 'Checkpoint Verification Task',
        steps: [
          { stepKey: 's1', title: 'CP Step 1', executionTier: 'T1', capabilityRef: 'cap:ext' },
          { stepKey: 's2', title: 'CP Step 2' },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: cpTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'r3-cp-ready',
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: cpTask.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'r3-cp-act',
      });
      const cpStep1Id = cpTask.result.steps[0]!.stepId;
      const cpStep2Id = cpTask.result.steps[1]!.stepId;
      const cpClaim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: cpStep1Id,
        idempotencyKey: 'r3-cp-claim',
      });
      const cpSaved = await submitStepOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'r3-cp-save',
        kind: 'checkpoint',
        stepId: cpStep1Id,
        runId: cpClaim.result.runId,
        leaseId: cpClaim.result.leaseId,
        fencingEpoch: cpClaim.result.fencingEpoch,
        payload: { progress: 50 },
      });
      if (cpSaved.result.kind !== 'checkpoint') {
        throw new Error(`Expected checkpoint outcome, got ${cpSaved.result.kind}`);
      }
      const savedCheckpointId = cpSaved.result.checkpointId;

      // B1. Unrelated/mismatched checkpointId -> FAIL (provider_checkpoint_not_found)
      const mismatchedCpFail = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-cp-mismatch',
        planId: plan.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        checkpointId: savedCheckpointId,
        affectedStepId: cpStep2Id,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: cpClaim.result.leaseId,
        targetLeaseRef: 'lease:r3-cp-mismatch',
        sourceManifestRef: 'man:r3-cp-1',
        targetManifestRef: 'man:r3-cp-2',
      });
      expect(mismatchedCpFail.result.blocked).toBe(true);
      expect(mismatchedCpFail.result.drill.verdict).toBe('FAIL');
      expect(mismatchedCpFail.result.drill.evidence['reasons']).toContain(
        'provider_checkpoint_not_found',
      );

      // B2. Matching checkpointId whose lease is still active/unfenced -> FAIL (provider_checkpoint_prior_lease_not_fenced)
      const unfencedCpFail = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-cp-unfenced',
        planId: plan.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        checkpointId: savedCheckpointId,
        affectedStepId: cpStep1Id,
        affectedRunId: cpClaim.result.runId,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: cpClaim.result.leaseId,
        targetLeaseRef: 'lease:r3-cp-unfenced',
        sourceManifestRef: 'man:r3-cp-1',
        targetManifestRef: 'man:r3-cp-3',
      });
      expect(unfencedCpFail.result.blocked).toBe(true);
      expect(unfencedCpFail.result.drill.verdict).toBe('FAIL');
      expect(unfencedCpFail.result.drill.evidence['reasons']).toContain(
        'provider_checkpoint_prior_lease_not_fenced',
      );

      // --- C. MCP_DISCONNECT new-generation handover, listTools failure, DB grant & duplicate-retry rejection ---
      const prep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'r3-mcp-prep',
        taskId: cpTask.result.taskId,
        stepId: cpStep1Id,
        runId: cpClaim.result.runId,
        capabilityRef: 'cap:ext',
        businessKey: 'bk-r3-mcp-unk',
        params: { y: 2 },
        requiresApproval: true,
      });
      const appr = await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'r3-mcp-appr',
        actionIntentId: prep.result.actionIntentId,
        expectedParamsHash: prep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'r3-mcp-commit',
        actionIntentId: prep.result.actionIntentId,
        leaseId: cpClaim.result.leaseId,
        fencingEpoch: cpClaim.result.fencingEpoch,
        approvalId: appr.result.approvalId,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'r3-mcp-handoff',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: cpClaim.result.leaseId,
        fencingEpoch: cpClaim.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'r3-mcp-unk',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        errorDetail: 'MCP server disconnected mid-dispatch',
      });

      const healthyMcp = new ManagedMcpGateway();
      const rejectingMcp: McpGatewayPort = {
        async listTools() {
          throw new Error('MCP reconnect failed');
        },
        async callTool() {
          throw new Error('MCP reconnect failed');
        },
      };

      // C1. currentMcpGeneration <= previousMcpGeneration -> FAIL
      const mcpStaleGenFail = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-mcp-stale-gen',
          planId: plan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          unknownAttemptId: committed.result.dispatchAttemptId,
          previousMcpGeneration: 4,
          currentMcpGeneration: 4,
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 4, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: cpClaim.result.leaseId,
          targetLeaseRef: 'lease:r3-mcp-1',
          sourceManifestRef: 'man:r3-m1',
          targetManifestRef: 'man:r3-m2',
        },
        { mcpGateway: healthyMcp },
      );
      expect(mcpStaleGenFail.result.blocked).toBe(true);
      expect(mcpStaleGenFail.result.drill.verdict).toBe('FAIL');
      expect(mcpStaleGenFail.result.drill.evidence['reasons']).toContain(
        'mcp_generation_not_incremented',
      );

      // C2. listTools() rejects -> FAIL
      const mcpRejectFail = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-mcp-reject',
          planId: plan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          unknownAttemptId: committed.result.dispatchAttemptId,
          previousMcpGeneration: 4,
          currentMcpGeneration: 5,
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 4, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: cpClaim.result.leaseId,
          targetLeaseRef: 'lease:r3-mcp-2',
          sourceManifestRef: 'man:r3-m1',
          targetManifestRef: 'man:r3-m3',
        },
        { mcpGateway: rejectingMcp },
      );
      expect(mcpRejectFail.result.blocked).toBe(true);
      expect(mcpRejectFail.result.drill.verdict).toBe('FAIL');
      expect(mcpRejectFail.result.drill.evidence['reasons']).toContain('mcp_reconnect_probe_failed');

      // C3. Healthy listTools() + generation incremented + DB grant + untouched UNKNOWN attempt -> PASS!
      const mcpPass = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-mcp-pass',
          planId: plan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          unknownAttemptId: committed.result.dispatchAttemptId,
          previousMcpGeneration: 4,
          currentMcpGeneration: 5,
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
          sourceLeaseRef: cpClaim.result.leaseId,
          targetLeaseRef: 'lease:r3-mcp-3',
          sourceManifestRef: 'man:r3-m1',
          targetManifestRef: 'man:r3-m4',
        },
        { mcpGateway: healthyMcp },
      );
      expect(mcpPass.result.blocked).toBe(false);
      expect(mcpPass.result.drill.verdict).toBe('PASS');
      expect(mcpPass.result.drill.unknownActionsPreserved).toBe(true);
      expect(mcpPass.result.drill.duplicateSendsPrevented).toBe(true);
      expect(mcpPass.result.drill.evidence['runtimeProbe']).toMatchObject({
        drillKind: 'MCP_DISCONNECT',
        verified: true,
        mcpGenerationVerified: true,
        dbAuthVerified: true,
        mcpUnknownAttemptVerified: true,
        preservedUnknownDispatchAttemptIds: [committed.result.dispatchAttemptId],
      });

      // C4. Duplicate retry dispatch_attempt for the same action_intent_id -> FAIL (mcp_duplicate_retry_detected)!
      await pool.query(
        `INSERT INTO opc.dispatch_attempt (
           company_id, id, action_intent_id, task_id, step_id, run_id, lease_id,
           producer_principal_id, attempt_no, status, stop_epoch
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 2, 'NOT_SENT', 0)`,
        [
          seeded.companyId,
          randomUUID(),
          prep.result.actionIntentId,
          cpTask.result.taskId,
          cpStep1Id,
          cpClaim.result.runId,
          cpClaim.result.leaseId,
          worker.result.principalId,
        ],
      );
      const mcpDupRetryFail = await executeProviderContinuityDrill(
        bus,
        {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'r3-mcp-dup-retry',
          planId: plan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          unknownAttemptId: committed.result.dispatchAttemptId,
          previousMcpGeneration: 5,
          currentMcpGeneration: 6,
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
          sourceLeaseRef: cpClaim.result.leaseId,
          targetLeaseRef: 'lease:r3-mcp-4',
          sourceManifestRef: 'man:r3-m1',
          targetManifestRef: 'man:r3-m5',
        },
        { mcpGateway: healthyMcp },
      );
      expect(mcpDupRetryFail.result.blocked).toBe(true);
      expect(mcpDupRetryFail.result.drill.verdict).toBe('FAIL');
      expect(mcpDupRetryFail.result.drill.duplicateSendsPrevented).toBe(false);
      expect(mcpDupRetryFail.result.drill.evidence['reasons']).toContain(
        'mcp_duplicate_retry_detected',
      );

      // --- D. WORKER_DRAIN: drainWorker: false fails; drainWorker: true fences lease, blocks claims, rejects claimStep with FORBIDDEN, and checkpoint drill passes! ---
      const drainFalse = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-drain-false',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        drainedWorkerPrincipalId: worker.result.principalId,
        drainWorker: false,
        sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: cpClaim.result.leaseId,
        targetLeaseRef: 'lease:r3-drain-0',
        sourceManifestRef: 'man:r3-d0',
        targetManifestRef: 'man:r3-d1',
      });
      expect(drainFalse.result.blocked).toBe(true);
      expect(drainFalse.result.drill.verdict).toBe('FAIL');
      expect(drainFalse.result.workerDrain!.cleanDrain).toBe(false);
      expect(drainFalse.result.workerDrain!.newClaimsBlocked).toBe(false);

      const drainTrue = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-drain-true',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        drainedWorkerPrincipalId: worker.result.principalId,
        drainWorker: true,
        sourceCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: cpClaim.result.leaseId,
        targetLeaseRef: 'lease:r3-drain-1',
        sourceManifestRef: 'man:r3-d1',
        targetManifestRef: 'man:r3-d2',
      });
      expect(drainTrue.result.blocked).toBe(false);
      expect(drainTrue.result.drill.verdict).toBe('PASS');
      expect(drainTrue.result.workerDrain!.cleanDrain).toBe(true);
      expect(drainTrue.result.workerDrain!.fencedLeaseCount).toBe(1);
      expect(drainTrue.result.workerDrain!.newClaimsBlocked).toBe(true);
      expect(drainTrue.result.workerDrain!.blockedWorkerPrincipalIds).toEqual([
        worker.result.principalId,
      ]);

      const principalRowAfterDrain = await pool.query<{
        readonly claims_blocked: boolean;
        readonly agent_lifecycle: string | null;
      }>(
        'SELECT claims_blocked, agent_lifecycle FROM opc.principal WHERE company_id = $1 AND id = $2',
        [seeded.companyId, worker.result.principalId],
      );
      expect(principalRowAfterDrain.rows[0]).toEqual({
        claims_blocked: true,
        agent_lifecycle: 'SUSPENDED',
      });

      // Now that cpClaim's lease is fenced, the checkpoint-based PROVIDER_DISCONNECT drill PASSES!
      const fencedCpPass = await executeProviderContinuityDrill(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-cp-fenced-pass',
        planId: plan.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        checkpointId: savedCheckpointId,
        affectedStepId: cpStep1Id,
        affectedRunId: cpClaim.result.runId,
        sourceCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 6, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: cpClaim.result.leaseId,
        targetLeaseRef: 'lease:r3-cp-fenced',
        sourceManifestRef: 'man:r3-cp-1',
        targetManifestRef: 'man:r3-cp-4',
      });
      expect(fencedCpPass.result.blocked).toBe(false);
      expect(fencedCpPass.result.drill.verdict).toBe('PASS');
      expect(fencedCpPass.result.drill.evidence['runtimeProbe']).toMatchObject({
        checkpointEvidenceVerified: true,
        checkpointLeaseFenced: true,
        checkpointId: savedCheckpointId,
        checkpointStepId: cpStep1Id,
        checkpointRunId: cpClaim.result.runId,
      });

      // Actual claimStep by drained worker on cpStep2Id is REJECTED with FORBIDDEN!
      await expectOpcErrorCode(
        claimStep(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          stepId: cpStep2Id,
          idempotencyKey: 'r3-claim-while-drained',
        }),
        'FORBIDDEN',
      );

      // unblockDrainedWorkerClaims re-enables claiming cleanly!
      const unblockRes = await unblockDrainedWorkerClaims(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'r3-unblock-worker',
        workerPrincipalId: worker.result.principalId,
      });
      expect(unblockRes.result.claimsBlocked).toBe(false);
      expect(unblockRes.result.agentLifecycle).toBe('ACTIVE');

      const claimAfterUnblock = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: cpStep2Id,
        idempotencyKey: 'r3-claim-after-unblock',
      });
      expect(claimAfterUnblock.result.stepId).toBe(cpStep2Id);
    });
  });

  it('B3 F-009 (post-probe commit durability): persists PROBE_EXECUTED outcome so a failed final commit never re-runs external gateway I/O on retry', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const seeded = await bootstrapCompany(pool, {
        companyName: 'B3 F-009 Post-Probe Durability Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'b3-f009-dur-boot',
      });

      const primaryAcc = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-dur-prim',
        providerName: 'primary-llm',
        accountFingerprint: 'fp-dur-prim',
        credentialRef: 'vault://dur/prim',
      });
      const fallbackAcc = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-dur-fb',
        providerName: 'fallback-llm',
        accountFingerprint: 'fp-dur-fb',
        credentialRef: 'vault://dur/fb',
      });

      const plan = await registerContinuityPlan(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-dur-plan',
        providerKey: 'primary-llm',
        primaryAccountId: primaryAcc.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'fb-target',
            providerKey: 'fallback-llm',
            accountId: fallbackAcc.result.providerAccountId,
            failoverMode: 'REBUILD',
          },
        ],
        degradationTier: 'FULL',
        max429BackoffMs: 1000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 60,
      });

      let primaryProbeCalls = 0;
      let fallbackProbeCalls = 0;
      let mutatePlanDuringFirstProbe = true;

      const failingPrimary: ModelGatewayPort = {
        describe: () => ({
          providerId: 'primary-llm',
          modelId: 'primary-model',
          supportsStreaming: true,
          supportsToolCalls: false,
          supportsJsonMode: false,
          maxContextTokens: 8192,
          maxOutputTokens: 1024,
        }),
        async *invokeStream() {
          primaryProbeCalls += 1;
          if (mutatePlanDuringFirstProbe) {
            mutatePlanDuringFirstProbe = false;
            // Bump plan version mid-flight to force CONFLICT_CAS on the final commit AFTER probes run!
            await pool.query(
              `UPDATE opc.provider_continuity_plan
               SET version = version + 1
               WHERE company_id = $1 AND id = $2`,
              [seeded.companyId, plan.result.planId],
            );
          }
          throw new Error('simulated primary disconnect');
        },
      };

      const healthyFallback = new MockModelProvider({
        providerId: 'fallback-llm',
        modelId: 'fallback-model',
      });
      const spyFallback: ModelGatewayPort = {
        describe: () => healthyFallback.describe(),
        async *invokeStream(req, signal) {
          fallbackProbeCalls += 1;
          yield* healthyFallback.invokeStream(req, signal);
        },
      };

      const drillInput = {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f009-dur-drill-1',
        planId: plan.result.planId,
        drillKind: 'PROVIDER_DISCONNECT' as const,
        failureCause: 'PROVIDER_OUTAGE' as const,
        requestedFailoverMode: 'REBUILD' as const,
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:dur-1',
        targetLeaseRef: 'lease:dur-2',
        sourceManifestRef: 'man:dur-1',
        targetManifestRef: 'man:dur-2',
      };

      // Attempt 1: probes run once, persist PROBE_EXECUTED, then commit fails with CONFLICT_CAS.
      await expectOpcErrorCode(
        executeProviderContinuityDrill(bus, drillInput, {
          primaryModelGateway: failingPrimary,
          fallbackModelGateway: spyFallback,
        }),
        'CONFLICT_CAS',
      );
      expect(primaryProbeCalls).toBe(1);
      expect(fallbackProbeCalls).toBe(1);

      const claimRow = await pool.query<{
        readonly status: string;
        readonly probe_started: boolean;
        readonly probe_outcome_json: unknown;
      }>(
        `SELECT status, probe_started, probe_outcome_json
         FROM opc.continuity_probe_claim
         WHERE company_id = $1 AND idempotency_key = $2`,
        [seeded.companyId, drillInput.idempotencyKey],
      );
      expect(claimRow.rows[0]?.status).toBe('PROBE_EXECUTED');
      expect(claimRow.rows[0]?.probe_started).toBe(true);
      expect(claimRow.rows[0]?.probe_outcome_json).toBeTruthy();

      // Attempt 2 (retry with same idempotencyKey): MUST NOT invoke external gateways again!
      await expectOpcErrorCode(
        executeProviderContinuityDrill(bus, drillInput, {
          primaryModelGateway: failingPrimary,
          fallbackModelGateway: spyFallback,
        }),
        'CONFLICT_CAS',
      );
      expect(primaryProbeCalls).toBe(1);
      expect(fallbackProbeCalls).toBe(1);

      // Once plan version matches the persisted probe snapshot, retry finalizes cleanly with ZERO extra external I/O!
      await pool.query(
        `UPDATE opc.provider_continuity_plan
         SET version = $3
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, plan.result.planId, plan.result.version],
      );
      const finalized = await executeProviderContinuityDrill(bus, drillInput, {
        primaryModelGateway: failingPrimary,
        fallbackModelGateway: spyFallback,
      });
      expect(finalized.result.drill.verdict).toBe('PASS');
      expect(primaryProbeCalls).toBe(1);
      expect(fallbackProbeCalls).toBe(1);
    });
  });
});
