import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  approveAction,
  bootstrapCompany,
  claimStep,
  commitAction,
  createPrincipal,
  createTask,
  delegateEnvelope,
  markAttemptHandoff,
  openEnvelope,
  prepareAction,
  rearmCompany,
  reconcileFact,
  recordAttemptOutcome,
  stopCompany,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  bindInitiativeTask,
  enqueueAttentionItem,
  getAttentionInbox,
  listInitiativeMissions,
  markAttentionItemState,
  publishInitiativePolicy,
  recordProactiveEventOccurrence,
  scanProactiveUtcSlot,
  toggleInitiativeHead,
  updateAttentionSilencePolicy,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  microUsd,
  missionId,
  orgId,
  principalId,
  taskId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 4,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function nextAlignedUtcHourMs(offsetHours = 2): number {
  const hourMs = 3_600_000;
  return Math.ceil(Date.now() / hourMs) * hourMs + offsetHours * hourMs;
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

async function countTasks(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.task WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function seedOutboxEvent(
  pool: TestPool,
  companyIdValue: CompanyId,
  actorPrincipalId: PrincipalId,
  eventType = 'commercial.signal',
): Promise<string> {
  const evtId = randomUUID();
  const seqRes = await pool.query<{ readonly event_seq: string }>(
    `UPDATE opc.company_guard
     SET event_seq = event_seq + 1, updated_at = clock_timestamp()
     WHERE company_id = $1
     RETURNING event_seq::text`,
    [companyIdValue],
  );
  await pool.query(
    `INSERT INTO opc.outbox_event (
       company_id, id, stream_sequence, event_type, aggregate_type, aggregate_id, actor_principal_id
     ) VALUES ($1, $2, $3, $4, 'signal', $5, $6)`,
    [companyIdValue, evtId, seqRes.rows[0]!.event_seq, eventType, evtId, actorPrincipalId],
  );
  return evtId;
}

describe('M4 Task 5: Bounded UTC Proactive Work & Founder Attention Router', () => {
  it('enforces bounded single-slot UTC firing (no missed-history burst), clock-rollback rejection, duplicate dedup, SKIP policy, suppression precedence across revisions & StopCompany, and explicit bindInitiativeTask approval (INIT-01)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Proactive Bounded Ops Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-proactive-1',
      });
      const bus = new CommandBus(pool);

      const schedulerSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-sched-svc',
        kind: 'service',
        name: 'Proactive UTC Scheduler',
        permissions: ['capability.publish', 'org.request.route', 'action.reconcile', 'view.query'],
      });
      const proactiveAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-proactive-agent',
        kind: 'agent',
        name: 'Proactive Worker Agent',
        permissions: ['org.request.route', 'view.query'],
      });

      const rootEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pro-env-root',
        accountId: seeded.budgetAccountId,
        label: 'Proactive Root Envelope',
        capMicroUsd: microUsd(2_000_000n),
      });

      const anchorMs = nextAlignedUtcHourMs(2);
      const t0Iso = new Date(anchorMs).toISOString();
      const t5Iso = new Date(anchorMs + 5 * 3_600_000).toISOString();
      const t6Iso = new Date(anchorMs + 6 * 3_600_000).toISOString();
      const t7Iso = new Date(anchorMs + 7 * 3_600_000).toISOString();
      const t8Iso = new Date(anchorMs + 8 * 3_600_000).toISOString();
      const t9Iso = new Date(anchorMs + 9 * 3_600_000).toISOString();
      const t12Iso = new Date(anchorMs + 12 * 3_600_000).toISOString();
      const validUntilIso = new Date(anchorMs + 10 * 3_600_000).toISOString();

      // 1) Agent cannot publish initiative policies or toggle head (PublishCapability -> FORBIDDEN + DENY audit)
      const denyBeforeAgentPol = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        publishInitiativePolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proactiveAgent.result.principalId,
          idempotencyKey: 'agent-pub-deny',
          goalRef: 'goal:growth',
          triggerRef: 'utc:hourly',
          budgetRef: rootEnv.result.envelopeId,
          approvalRef: 'appr:founder-init-1',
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
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeAgentPol);

      // Validation errors: validUntil <= validFrom, grace >= interval
      await expectOpcErrorCode(
        publishInitiativePolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pol-bad-win',
          goalRef: 'goal:growth',
          triggerRef: 'utc:hourly',
          budgetRef: rootEnv.result.envelopeId,
          approvalRef: 'appr:founder-init-1',
          validFromIso: validUntilIso,
          validUntilIso: t0Iso,
          anchorAtIso: t0Iso,
          intervalSeconds: 3600,
          graceSeconds: 600,
          misfirePolicy: 'LATEST',
          maxPerWindow: 1,
          windowSeconds: 7200,
          cooldownSeconds: 1800,
          maxDepth: 2,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        publishInitiativePolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'pol-bad-grace',
          goalRef: 'goal:growth',
          triggerRef: 'utc:hourly',
          budgetRef: rootEnv.result.envelopeId,
          approvalRef: 'appr:founder-init-1',
          validFromIso: t0Iso,
          validUntilIso,
          anchorAtIso: t0Iso,
          intervalSeconds: 3600,
          graceSeconds: 3600,
          misfirePolicy: 'LATEST',
          maxPerWindow: 1,
          windowSeconds: 7200,
          cooldownSeconds: 1800,
          maxDepth: 2,
        }),
        'VALIDATION_ERROR',
      );

      // Publish valid policy revision 1 (head starts revision=1, version=1, enabled=false)
      const pub1 = await publishInitiativePolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pub-pol-1',
        goalRef: 'goal:growth',
        triggerRef: 'utc:hourly',
        budgetRef: rootEnv.result.envelopeId,
        approvalRef: 'appr:founder-init-1',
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
      });
      const mId = pub1.result.head.missionId;
      expect(pub1.result.policy.revision).toBe(1);
      expect(pub1.result.head.revision).toBe(1);
      expect(pub1.result.head.version).toBe(1);
      expect(pub1.result.head.enabled).toBe(false);

      // Stale CAS version on toggleInitiativeHead fails CONFLICT_CAS
      await expectOpcErrorCode(
        toggleInitiativeHead(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'toggle-bad-cas',
          missionId: mId,
          expectedVersion: 99,
          enabled: true,
          watermarkIso: t0Iso,
        }),
        'CONFLICT_CAS',
      );

      // Enable head anchored at t0Iso (preventing any pre-activation burst)
      const toggledOn = await toggleInitiativeHead(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'toggle-on-1',
        missionId: mId,
        expectedVersion: 1,
        enabled: true,
        watermarkIso: t0Iso,
      });
      expect(toggledOn.result.enabled).toBe(true);
      expect(toggledOn.result.version).toBe(2);
      expect(toggledOn.result.scanWatermarkIso).toBe(t0Iso);

      // 2) Missed 5-hour outage (scan at t5 = t0 + 5h): MUST select AT MOST 1 slot (t5) with skippedCount = 4, and auto-create ZERO tasks!
      const tasksBeforeScan = await countTasks(pool, seeded.companyId);
      const scan5h = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-5h',
        missionId: mId,
        nowIso: t5Iso,
      });
      expect(scan5h.result.duplicate).toBe(false);
      expect(scan5h.result.historicalReceiptOnly).toBe(false);
      expect(scan5h.result.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');
      expect(scan5h.result.selectedSlotIso).toBe(t5Iso);
      expect(scan5h.result.skippedCount).toBe(4);
      expect(scan5h.result.occurrence).not.toBeNull();
      expect(scan5h.result.occurrence?.occurrenceKey).toBe(`utc:${t5Iso}`);
      expect(scan5h.result.head.scanWatermarkIso).toBe(t5Iso);
      expect(await countTasks(pool, seeded.companyId)).toBe(tasksBeforeScan);

      // Clock rollback (nowIso < scan_watermark) rejected VALIDATION_ERROR
      await expectOpcErrorCode(
        scanProactiveUtcSlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: schedulerSvc.result.principalId,
          idempotencyKey: 'scan-rollback',
          missionId: mId,
          nowIso: t0Iso,
        }),
        'VALIDATION_ERROR',
      );

      // Duplicate scan of exact same slot t5 with new idempotencyKey returns historicalReceiptOnly: true
      const dupScan5h = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-5h-dup',
        missionId: mId,
        nowIso: t5Iso,
      });
      expect(dupScan5h.result.duplicate).toBe(true);
      expect(dupScan5h.result.historicalReceiptOnly).toBe(true);
      expect(dupScan5h.result.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');
      expect(dupScan5h.result.occurrence?.occurrenceKey).toBe(`utc:${t5Iso}`);

      // Duplicate scan of same slot t5 with differing payload throws IDEMPOTENCY_CONFLICT + single DENY audit
      const denyBeforeSlotConflict = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        scanProactiveUtcSlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: schedulerSvc.result.principalId,
          idempotencyKey: 'scan-5h-conflict',
          missionId: mId,
          nowIso: t5Iso,
          payload: { tampered: true },
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(denyBeforeSlotConflict + 1);

      // 3) Upgrade policy to revision 2 (same rate limit): rate history from revision 1 persists -> t6 triggers SUPPRESSED_RATE!
      const pub2 = await publishInitiativePolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pub-pol-2',
        missionId: mId,
        goalRef: 'goal:growth-v2',
        triggerRef: 'utc:hourly',
        budgetRef: rootEnv.result.envelopeId,
        approvalRef: 'appr:founder-init-2',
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
        activateRevision: true,
      });
      expect(pub2.result.policy.revision).toBe(2);
      expect(pub2.result.head.revision).toBe(2);

      // t6 is within 7200s window of t5 -> SUPPRESSED_RATE across policy revision upgrade!
      const scan6hRate = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proactiveAgent.result.principalId,
        idempotencyKey: 'scan-6h-rate',
        missionId: mId,
        nowIso: t6Iso,
      });
      expect(scan6hRate.result.outcome).toBe('SUPPRESSED_RATE');
      expect(scan6hRate.result.occurrence?.revision).toBe(2);

      // 4) Suppression Precedence: SUPPRESSED_LINEAGE > SUPPRESSED_POLICY > SUPPRESSED_RATE
      // At t7 (still inside 7200s window of t5 AND budgetAvailable: false AND sourceDepth: 2 >= maxDepth: 2):
      // MUST return SUPPRESSED_LINEAGE (highest precedence)!
      const scan7hLineage = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proactiveAgent.result.principalId,
        idempotencyKey: 'scan-7h-lineage',
        missionId: mId,
        nowIso: t7Iso,
        sourceDepth: 2,
        budgetAvailable: false,
      });
      expect(scan7hLineage.result.outcome).toBe('SUPPRESSED_LINEAGE');

      // 5) StopCompany -> agent fails closed (COMPANY_STOPPED / FORBIDDEN), trusted human/service records SUPPRESSED_POLICY!
      const stopRes = await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-proactive-1',
        reason: 'Emergency halt proactive test',
      });
      let agentStopCaught: unknown;
      try {
        await scanProactiveUtcSlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proactiveAgent.result.principalId,
          idempotencyKey: 'scan-8h-agent-stopped',
          missionId: mId,
          nowIso: t8Iso,
        });
      } catch (err) {
        agentStopCaught = err;
      }
      expect(agentStopCaught).toBeInstanceOf(OpcError);
      expect(['COMPANY_STOPPED', 'FORBIDDEN']).toContain((agentStopCaught as OpcError).code);

      const scan8hStopped = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-8h-svc-stopped',
        missionId: mId,
        nowIso: t8Iso,
      });
      expect(scan8hStopped.result.outcome).toBe('SUPPRESSED_POLICY');
      expect(scan8hStopped.result.suppressionReason).toBe('company_stopped');
      expect(scan8hStopped.result.head.scanWatermarkIso).toBe(t8Iso);
      expect(await countTasks(pool, seeded.companyId)).toBe(tasksBeforeScan);

      await rearmCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rearm-proactive-1',
        expectedStopEpoch: stopRes.result.stopEpoch,
        approvalRef: 'appr:rearm-proactive',
      });

      // Expired policy window (t12 >= validUntilIso=t10) also yields SUPPRESSED_POLICY
      const scan12hExpired = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-12h-expired',
        missionId: mId,
        nowIso: t12Iso,
      });
      expect(scan12hExpired.result.outcome).toBe('SUPPRESSED_POLICY');
      expect(scan12hExpired.result.suppressionReason).toBe('policy_window_inactive');

      // Exhausted envelope budget (open a dedicated skipEnv and delegate 100% -> free = 0) yields SUPPRESSED_POLICY ('budget_unavailable')
      const skipEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'skip-env-open',
        accountId: seeded.budgetAccountId,
        label: 'Skip Mission Envelope',
        capMicroUsd: microUsd(500_000n),
      });
      await delegateEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'drain-pro-env',
        parentEnvelopeId: skipEnv.result.envelopeId,
        amountMicroUsd: microUsd(500_000n),
        label: 'Drained Sub-Envelope',
      });
      const scan9hNoBudget = await publishInitiativePolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pub-pol-skip',
        goalRef: 'goal:skip-test',
        triggerRef: 'utc:skip',
        budgetRef: skipEnv.result.envelopeId,
        approvalRef: 'appr:skip-1',
        validFromIso: t0Iso,
        validUntilIso: t12Iso,
        anchorAtIso: t0Iso,
        intervalSeconds: 3600,
        graceSeconds: 300,
        misfirePolicy: 'SKIP',
        maxPerWindow: 2,
        windowSeconds: 3600,
        cooldownSeconds: 0,
        maxDepth: 2,
      });
      const skipMissionId = scan9hNoBudget.result.head.missionId;
      await toggleInitiativeHead(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'toggle-skip-on',
        missionId: skipMissionId,
        expectedVersion: 1,
        enabled: true,
        watermarkIso: t0Iso,
      });

      // SKIP past grace (t0 + 2h + 1000s > grace=300s) emits SKIPPED with skippedCount=2 & selectedSlotIso=null
      const t2hLateIso = new Date(anchorMs + 2 * 3_600_000 + 1_000_000).toISOString();
      const skipScan = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-skip-late',
        missionId: skipMissionId,
        nowIso: t2hLateIso,
      });
      expect(skipScan.result.outcome).toBe('SKIPPED');
      expect(skipScan.result.selectedSlotIso).toBeNull();
      expect(skipScan.result.skippedCount).toBe(2);
      expect(skipScan.result.occurrence?.outcome).toBe('SKIPPED');

      // Polling 10s later with no new slot returns NO_DUE_SLOT
      const t2hPollIso = new Date(anchorMs + 2 * 3_600_000 + 1_010_000).toISOString();
      const noSlotScan = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-no-slot',
        missionId: skipMissionId,
        nowIso: t2hPollIso,
      });
      expect(noSlotScan.result.outcome).toBe('NO_DUE_SLOT');
      expect(noSlotScan.result.occurrence).toBeNull();
      expect(noSlotScan.result.skippedCount).toBe(0);

      // Slot within grace on skipMission with drained rootEnv (free=0n) -> SUPPRESSED_POLICY ('budget_unavailable')
      const t3hGraceIso = new Date(anchorMs + 3 * 3_600_000 + 60_000).toISOString();
      const noBudgetScan = await scanProactiveUtcSlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'scan-no-budget',
        missionId: skipMissionId,
        nowIso: t3hGraceIso,
      });
      expect(noBudgetScan.result.outcome).toBe('SUPPRESSED_POLICY');
      expect(noBudgetScan.result.suppressionReason).toBe('budget_unavailable');

      // 6) Event-driven proactive trigger + ancestry rate limit propagation
      const evt1 = await seedOutboxEvent(pool, seeded.companyId, seeded.founderPrincipalId);
      const evtOcc1 = await recordProactiveEventOccurrence(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'evt-occ-1',
        missionId: mId,
        eventId: evt1,
        nowIso: t9Iso,
        // Ancestry includes skipMissionId; t5 on mId was at t5 (4h before t9 > 7200s window), so candidate is admitted!
      });
      expect(evtOcc1.result.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');
      expect(evtOcc1.result.duplicate).toBe(false);
      expect(evtOcc1.result.occurrence.occurrenceKey).toBe(`event:${evt1}`);

      // Duplicate event occurrence with matching payload returns duplicate: true; differing payload throws IDEMPOTENCY_CONFLICT
      const evtOcc1Dup = await recordProactiveEventOccurrence(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'evt-occ-1-dup',
        missionId: mId,
        eventId: evt1,
        nowIso: t9Iso,
      });
      expect(evtOcc1Dup.result.duplicate).toBe(true);
      expect(evtOcc1Dup.result.historicalReceiptOnly).toBe(true);

      await expectOpcErrorCode(
        recordProactiveEventOccurrence(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: schedulerSvc.result.principalId,
          idempotencyKey: 'evt-occ-1-conflict',
          missionId: mId,
          eventId: evt1,
          nowIso: t9Iso,
          payload: { conflict: true },
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Child mission referencing mId in lineageAncestryMissionIds inherits mId's t9Iso candidate rate limit!
      const childPub = await publishInitiativePolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pub-child-pol',
        goalRef: 'goal:child',
        triggerRef: 'event:signal',
        budgetRef: 'budget:ops',
        approvalRef: 'appr:child-1',
        validFromIso: t0Iso,
        validUntilIso: t12Iso,
        anchorAtIso: t0Iso,
        intervalSeconds: 3600,
        graceSeconds: 300,
        misfirePolicy: 'LATEST',
        maxPerWindow: 1,
        windowSeconds: 7200,
        cooldownSeconds: 1800,
        maxDepth: 3,
      });
      const childMissionId = childPub.result.head.missionId;
      await toggleInitiativeHead(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'toggle-child-on',
        missionId: childMissionId,
        expectedVersion: 1,
        enabled: true,
        watermarkIso: t0Iso,
      });
      const evt2 = await seedOutboxEvent(pool, seeded.companyId, seeded.founderPrincipalId);
      const childBlockedByParentRate = await recordProactiveEventOccurrence(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'evt-child-rate',
        missionId: childMissionId,
        eventId: evt2,
        nowIso: new Date(anchorMs + 9 * 3_600_000 + 60_000).toISOString(),
        lineageAncestryMissionIds: [mId],
      });
      expect(childBlockedByParentRate.result.outcome).toBe('SUPPRESSED_RATE');

      // Self-ancestry cycle triggers SUPPRESSED_LINEAGE
      const evt3 = await seedOutboxEvent(pool, seeded.companyId, seeded.founderPrincipalId);
      const childCycle = await recordProactiveEventOccurrence(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: schedulerSvc.result.principalId,
        idempotencyKey: 'evt-child-cycle',
        missionId: childMissionId,
        eventId: evt3,
        nowIso: new Date(anchorMs + 9 * 3_600_000 + 120_000).toISOString(),
        lineageAncestryMissionIds: [childMissionId],
      });
      expect(childCycle.result.outcome).toBe('SUPPRESSED_LINEAGE');

      // 7) bindInitiativeTask (`PublishCapability` only): rejects agent, rejects SUPPRESSED_*/SKIPPED, enforces UNIQUE(task_id)!
      await expectOpcErrorCode(
        bindInitiativeTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proactiveAgent.result.principalId,
          idempotencyKey: 'bind-agent-forbid',
          missionId: mId,
          occurrenceKey: `utc:${t5Iso}`,
          approvalRef: 'appr:agent-spoof',
          title: 'Agent unauthorized task',
        }),
        'FORBIDDEN',
      );

      for (const [targetMId, badKey] of [
        [mId, `utc:${t6Iso}`], // SUPPRESSED_RATE
        [mId, `utc:${t7Iso}`], // SUPPRESSED_LINEAGE
        [mId, `utc:${t8Iso}`], // SUPPRESSED_POLICY
        [skipMissionId, `utc:${new Date(anchorMs + 2 * 3_600_000).toISOString()}`], // SKIPPED
      ] as const) {
        const denyBefore = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          bindInitiativeTask(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: `bind-bad-${targetMId}-${badKey}`,
            missionId: targetMId,
            occurrenceKey: badKey,
            approvalRef: 'appr:bind-bad',
            title: 'Should never bind suppressed',
          }),
          'INVALID_STATE_TRANSITION',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBefore);
      }

      // Bind utc:t5Iso by atomically creating a new opc.task
      const bind1 = await bindInitiativeTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bind-t5-new-task',
        missionId: mId,
        occurrenceKey: `utc:${t5Iso}`,
        approvalRef: 'appr:founder-approved-t5',
        title: 'Execute Proactive Growth Outreach',
      });
      expect(bind1.result.createdTask).toBe(true);
      expect(bind1.result.outcome).toBe('PROPOSAL_CANDIDATE_ONLY');
      expect(bind1.result.approvalRef).toBe('appr:founder-approved-t5');

      // Duplicate task_id binding against event occurrence evt1 fails CONFLICT_CAS
      await expectOpcErrorCode(
        bindInitiativeTask(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'bind-dup-task',
          missionId: mId,
          occurrenceKey: `event:${evt1}`,
          approvalRef: 'appr:dup-task',
          taskId: bind1.result.taskId,
        }),
        'CONFLICT_CAS',
      );

      // Binding an existing unbound task works cleanly
      const existingTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-existing-task-for-bind',
        title: 'Pre-authorized Proactive Task',
        steps: [{ stepKey: 's1', title: 'Step 1' }],
      });
      const bind2 = await bindInitiativeTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bind-evt1-existing',
        missionId: mId,
        occurrenceKey: `event:${evt1}`,
        approvalRef: 'appr:founder-approved-evt1',
        taskId: existingTask.result.taskId,
      });
      expect(bind2.result.createdTask).toBe(false);
      expect(bind2.result.taskId).toBe(existingTask.result.taskId);

      // listInitiativeMissions returns revisions, occurrences & bindings
      const listed = await listInitiativeMissions(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: proactiveAgent.result.principalId,
        missionId: mId,
      });
      expect(listed.result).toHaveLength(1);
      expect(listed.result[0]!.revisions).toHaveLength(2);
      expect(listed.result[0]!.activePolicy?.revision).toBe(2);
      expect(listed.result[0]!.taskBindings).toHaveLength(2);
    });
  });

  it('enforces Founder Attention Router P0 anti-forgery & silence immunity, distinct approval preservation, sent!=read!=acknowledged!=approved, and live stopProjectionState (INIT-02, DOP-03)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Attention Router Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-attn-1',
      });
      const bus = new CommandBus(pool);

      const agentNotifier = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-agent-notifier',
        kind: 'agent',
        name: 'Notification Agent',
        permissions: ['org.request.route', 'view.query', 'claim.step', 'step.claim', 'step.result.submit', 'action.prepare', 'action.commit', 'transition.task', 'task.transition'],
      });
      const opsMonitor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-ops-monitor',
        kind: 'service',
        name: 'Safety Monitor Service',
        permissions: ['capability.publish', 'action.reconcile', 'org.request.route', 'view.query'],
      });
      const nonPrivHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-nonpriv-human',
        kind: 'human',
        name: 'Junior Reviewer',
        permissions: ['capability.publish', 'org.request.route', 'view.query'],
      });

      // 1) Agent attempting to forge P0 emergency alert is blocked FORBIDDEN + DENY audit
      const denyBeforeAgentP0 = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        enqueueAttentionItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentNotifier.result.principalId,
          idempotencyKey: 'agent-p0-forbid',
          recipientPrincipalId: seeded.founderPrincipalId,
          category: 'security_alert',
          priority: 'P0',
          decisionRef: 'sec:forged',
          dedupKey: 'forged-p0',
          title: 'Forged P0 Alert',
          paramsHash: sha256Hex('forged-p0'),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeAgentP0);

      // 2) Silencing P0 (including lowercase 'p0') is blocked FORBIDDEN + DENY audit
      for (const badPriorities of [['P0'], ['p0', 'P3']] as const) {
        const denyBeforeP0Silence = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          updateAttentionSilencePolicy(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: `silence-bad-${badPriorities.join(',')}`,
            silencedPriorities: [...badPriorities],
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(
          denyBeforeP0Silence,
        );
      }

      // Silence P2 and P3 with CAS version tracking
      const pref1 = await updateAttentionSilencePolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'silence-p2-p3',
        silencedPriorities: ['P3', 'P2', 'P3'],
        digestBatchWindowSeconds: 600,
      });
      expect(pref1.result.silencedPriorities).toEqual(['P2', 'P3']);
      expect(pref1.result.version).toBe(1);

      await expectOpcErrorCode(
        updateAttentionSilencePolicy(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'silence-stale-cas',
          silencedPriorities: ['P3'],
          expectedVersion: 99,
        }),
        'CONFLICT_CAS',
      );

      // 3) Create a real PENDING opc.approval and two distinct approval attention items in same category
      const actionTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attn-action-task',
        title: 'External Payout Task',
        steps: [{ stepKey: 'pay', title: 'Execute Payout', executionTier: 'T2' }],
      });
      const stepIdValue = actionTask.result.steps[0]!.stepId;
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attn-task-ready',
        taskId: actionTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
      });
      const claim = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'attn-claim-1',
        stepId: stepIdValue,
        leaseTtlMs: 60_000,
      });
      const prep = await prepareAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'attn-prep-1',
        taskId: actionTask.result.taskId,
        stepId: stepIdValue,
        runId: claim.result.runId,
        capabilityRef: 'stripe.payout',
        businessKey: 'payout-001',
        params: { amountMinor: 50000, currency: 'USD' },
        requiresApproval: true,
      });
      const approvalIdValue = prep.result.approvalId!;

      // Enqueue P1 approval #1, P1 approval #2 (same category, different decisionRef/paramsHash/deadline), P3 noise, and P0 critical!
      const deadline1 = new Date(Date.now() + 3_600_000).toISOString();
      const deadline2 = new Date(Date.now() + 7_200_000).toISOString();
      const hash1 = prep.result.paramsHash;
      const hash2 = sha256Hex('payout-002-distinct-params');

      const itemAppr1 = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'enq-appr-1',
        recipientPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: seeded.rootOrgId,
        category: 'external_action_approval',
        priority: 'P1',
        decisionRef: approvalIdValue,
        paramsHash: hash1,
        dedupKey: `approval:${approvalIdValue}`,
        title: 'Approve Stripe Payout #1',
        humanMinutesEstimate: 5,
        deadlineIso: deadline1,
      });
      const itemAppr2 = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'enq-appr-2',
        recipientPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: seeded.rootOrgId,
        category: 'external_action_approval',
        priority: 'P1',
        decisionRef: 'approval-payout-002',
        paramsHash: hash2,
        dedupKey: 'approval:payout-002',
        title: 'Approve Stripe Payout #2',
        humanMinutesEstimate: 7,
        deadlineIso: deadline2,
      });
      await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'enq-p3-noise',
        recipientPrincipalId: seeded.founderPrincipalId,
        category: 'digest_info',
        priority: 'P3',
        dedupKey: 'digest:daily-1',
        title: 'Routine Daily Digest',
        params: { kind: 'digest', count: 3 },
      });
      const itemP0 = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsMonitor.result.principalId,
        idempotencyKey: 'enq-p0-active',
        recipientPrincipalId: seeded.founderPrincipalId,
        category: 'governance_stop',
        priority: 'P0',
        decisionRef: 'gov:breach-1',
        dedupKey: 'gov:breach-1',
        title: 'Critical Governance Breach',
        paramsHash: sha256Hex('gov:breach-1'),
      });
      expect(itemP0.result.duplicate).toBe(false);

      // Dedup with matching paramsHash/decisionRef/priority/deadline returns duplicate: true; mismatch throws IDEMPOTENCY_CONFLICT!
      const dupAppr1 = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'enq-appr-1-retry',
        recipientPrincipalId: seeded.founderPrincipalId,
        sourceOrgId: seeded.rootOrgId,
        category: 'external_action_approval',
        priority: 'P1',
        decisionRef: approvalIdValue,
        paramsHash: hash1,
        dedupKey: `approval:${approvalIdValue}`,
        title: 'Approve Stripe Payout #1',
        humanMinutesEstimate: 5,
        deadlineIso: deadline1,
      });
      expect(dupAppr1.result.duplicate).toBe(true);
      expect(dupAppr1.result.item.itemId).toBe(itemAppr1.result.item.itemId);

      const denyBeforeCollapse = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        enqueueAttentionItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentNotifier.result.principalId,
          idempotencyKey: 'enq-appr-1-collapse-attempt',
          recipientPrincipalId: seeded.founderPrincipalId,
          category: 'external_action_approval',
          priority: 'P1',
          decisionRef: approvalIdValue,
          paramsHash: sha256Hex('different-approval-params'),
          dedupKey: `approval:${approvalIdValue}`,
          title: 'Approve Stripe Payout #1',
          deadlineIso: deadline1,
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeCollapse);

      // 4) getAttentionInbox: P3 silenced, P0 ALWAYS surfaced, display grouping preserves BOTH distinct approvals, stopProjection = UNKNOWN_OR_PENDING!
      const inboxActive = await getAttentionInbox(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(inboxActive.result.silencedCount).toBe(1); // P3 filtered out
      expect(inboxActive.result.items.map((i) => i.priority)).toEqual(['P0', 'P1', 'P1']);
      expect(inboxActive.result.stopProjectionState).toBe('UNKNOWN_OR_PENDING');

      const approvalGroup = inboxActive.result.displayGroups.find(
        (g) => g.category === 'external_action_approval',
      );
      expect(approvalGroup).toBeDefined();
      expect(approvalGroup!.itemCount).toBe(2);
      expect(approvalGroup!.distinctApprovalCount).toBe(2);
      expect(approvalGroup!.items.map((i) => i.paramsHash)).toEqual(
        expect.arrayContaining([hash1, hash2]),
      );
      expect(approvalGroup!.items.map((i) => i.deadlineIso)).toEqual(
        expect.arrayContaining([deadline1, deadline2]),
      );

      // includeSilenced: true surfaces P3 too
      const inboxAll = await getAttentionInbox(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        includeSilenced: true,
      });
      expect(inboxAll.result.silencedCount).toBe(0);
      expect(inboxAll.result.items).toHaveLength(4);

      // Non-privileged actor cannot query Founder's inbox (NOT_FOUND_OR_FORBIDDEN) or mark Founder's item (FORBIDDEN)
      await expectOpcErrorCode(
        getAttentionInbox(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: nonPrivHuman.result.principalId,
          recipientPrincipalId: seeded.founderPrincipalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        markAttentionItemState(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: nonPrivHuman.result.principalId,
          idempotencyKey: 'nonpriv-mark-deny',
          itemId: itemAppr1.result.item.itemId,
          targetState: 'READ',
          expectedVersion: 1,
        }),
        'FORBIDDEN',
      );

      // 5) sent != read != acknowledged != approved: READ & ACKNOWLEDGED NEVER approve opc.approval!
      const markedRead = await markAttentionItemState(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mark-read-1',
        itemId: itemAppr1.result.item.itemId,
        targetState: 'READ',
        expectedVersion: 1,
      });
      expect(markedRead.result.status).toBe('READ');
      expect(markedRead.result.version).toBe(2);

      // Stale CAS version throws CONFLICT_CAS
      await expectOpcErrorCode(
        markAttentionItemState(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'mark-ack-stale',
          itemId: itemAppr1.result.item.itemId,
          targetState: 'ACKNOWLEDGED',
          expectedVersion: 1,
        }),
        'CONFLICT_CAS',
      );

      const markedAck = await markAttentionItemState(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mark-ack-1',
        itemId: itemAppr1.result.item.itemId,
        targetState: 'ACKNOWLEDGED',
        expectedVersion: 2,
      });
      expect(markedAck.result.status).toBe('ACKNOWLEDGED');
      expect(markedAck.result.version).toBe(3);

      // Backwards transition ACKNOWLEDGED -> READ rejected
      await expectOpcErrorCode(
        markAttentionItemState(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'mark-backwards-read',
          itemId: itemAppr1.result.item.itemId,
          targetState: 'READ',
          expectedVersion: 3,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Verify underlying opc.approval is STILL PENDING with issuer_id = NULL!
      const apprCheck = await pool.query<{
        readonly status: string;
        readonly issuer_id: string | null;
      }>('SELECT status, issuer_id FROM opc.approval WHERE company_id = $1 AND id = $2', [
        seeded.companyId,
        approvalIdValue,
      ]);
      expect(apprCheck.rows[0]).toEqual({ status: 'PENDING', issuer_id: null });

      // 6) StopCompany + P0 alert while stopped + live stopProjectionState transitions (FENCED_RECONCILING -> STOPPED_VERIFIED)!
      // Approve & commit & mark handoff -> UNKNOWN dispatch attempt before stopping!
      await approveAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'appr-real-1',
        approvalId: approvalIdValue,
        expectedParamsHash: prep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'commit-real-1',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
        approvalId: approvalIdValue,
      });
      await markAttemptHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'handoff-real-1',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentNotifier.result.principalId,
        idempotencyKey: 'outcome-unk-1',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });

      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-attn-1',
        reason: 'Investigate UNKNOWN dispatch attempt',
      });

      // Trusted monitor service CAN enqueue a P0 alert even while company is stopped (ReconcileFact)!
      const postStopP0 = await enqueueAttentionItem(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: opsMonitor.result.principalId,
        idempotencyKey: 'enq-p0-while-stopped',
        recipientPrincipalId: seeded.founderPrincipalId,
        category: 'stop_audit',
        priority: 'P0',
        decisionRef: 'stop:unknown-action',
        dedupKey: 'stop:unknown-action',
        title: 'Company Stopped With Unresolved UNKNOWN Dispatch',
        paramsHash: sha256Hex('stop:unknown-action'),
      });
      expect(postStopP0.result.item.priority).toBe('P0');

      // Agent still blocked FORBIDDEN when attempting P0 while stopped!
      await expectOpcErrorCode(
        enqueueAttentionItem(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentNotifier.result.principalId,
          idempotencyKey: 'agent-p0-stopped-forbid',
          recipientPrincipalId: seeded.founderPrincipalId,
          category: 'stop_audit',
          priority: 'P0',
          dedupKey: 'agent-stopped-p0',
          title: 'Agent P0 While Stopped',
          paramsHash: sha256Hex('agent-stopped-p0'),
        }),
        'FORBIDDEN',
      );

      // While active lease + UNKNOWN dispatch attempt exist, stopProjectionState is FENCED_RECONCILING
      const inboxFenced = await getAttentionInbox(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(inboxFenced.result.stopProjectionState).toBe('FENCED_RECONCILING');
      expect(inboxFenced.result.stopProjection.activeLeaseCount).toBe(1);
      expect(inboxFenced.result.stopProjection.unknownActionCount).toBe(1);

      // Reconcile UNKNOWN dispatch attempt + revoke lease -> stopProjectionState becomes STOPPED_VERIFIED!
      await reconcileFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rec-unk-1',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        resolvedAttemptStatus: 'NO_EFFECT',
        resolvedIntentStatus: 'FAILED',
        evidenceRef: 'stripe:no-effect-verified',
      });
      await pool.query(
        `UPDATE opc.lease SET active = false, revoked = true, released_at = clock_timestamp()
         WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, claim.result.leaseId],
      );

      const inboxVerifiedStopped = await getAttentionInbox(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(inboxVerifiedStopped.result.stopProjectionState).toBe('STOPPED_VERIFIED');
      expect(inboxVerifiedStopped.result.stopProjection.activeLeaseCount).toBe(0);
      expect(inboxVerifiedStopped.result.stopProjection.inFlightActionCount).toBe(0);
      expect(inboxVerifiedStopped.result.stopProjection.unknownActionCount).toBe(0);
    });
  });

  it('enforces strict cross-tenant isolation across all proactive and attention commands', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Tenant Alpha Proactive',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-xpro-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Tenant Beta Proactive',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-xpro-b',
      });
      const bus = new CommandBus(pool);

      const t0 = new Date(nextAlignedUtcHourMs(2)).toISOString();
      const t2 = new Date(nextAlignedUtcHourMs(8)).toISOString();
      const pubA = await publishInitiativePolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-pub',
        goalRef: 'goal:alpha',
        triggerRef: 'utc:alpha',
        budgetRef: companyA.budgetAccountId,
        approvalRef: 'appr:alpha',
        validFromIso: t0,
        validUntilIso: t2,
        anchorAtIso: t0,
        intervalSeconds: 3600,
        graceSeconds: 300,
        misfirePolicy: 'LATEST',
        maxPerWindow: 1,
        windowSeconds: 3600,
        cooldownSeconds: 600,
        maxDepth: 2,
      });
      await toggleInitiativeHead(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-toggle',
        missionId: pubA.result.head.missionId,
        expectedVersion: 1,
        enabled: true,
        watermarkIso: t0,
      });
      const t1 = new Date(Date.parse(t0) + 3_600_000).toISOString();
      await scanProactiveUtcSlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-scan',
        missionId: pubA.result.head.missionId,
        nowIso: t1,
      });

      const evtA = await seedOutboxEvent(pool, companyA.companyId, companyA.founderPrincipalId);
      const taskA = await createTask(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-task',
        title: 'Alpha Task',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });
      const attnA = await enqueueAttentionItem(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-attn',
        recipientPrincipalId: companyA.founderPrincipalId,
        category: 'ops',
        priority: 'P1',
        dedupKey: 'xa-dedup',
        title: 'Alpha Alert',
        paramsHash: sha256Hex('xa-alert'),
      });

      // Company B cannot operate on Company A's mission, event, task, principal, or attention item!
      await expectOpcErrorCode(
        publishInitiativePolicy(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-pub-col-mission',
          missionId: missionId(pubA.result.head.missionId),
          goalRef: 'goal:beta',
          triggerRef: 'utc:beta',
          budgetRef: companyB.budgetAccountId,
          approvalRef: 'appr:beta',
          validFromIso: t0,
          validUntilIso: t2,
          anchorAtIso: t0,
          intervalSeconds: 3600,
          graceSeconds: 300,
          misfirePolicy: 'LATEST',
          maxPerWindow: 1,
          windowSeconds: 3600,
          cooldownSeconds: 600,
          maxDepth: 2,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        publishInitiativePolicy(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-pub-col-budget',
          goalRef: 'goal:beta',
          triggerRef: 'utc:beta',
          budgetRef: companyA.budgetAccountId,
          approvalRef: 'appr:beta',
          validFromIso: t0,
          validUntilIso: t2,
          anchorAtIso: t0,
          intervalSeconds: 3600,
          graceSeconds: 300,
          misfirePolicy: 'LATEST',
          maxPerWindow: 1,
          windowSeconds: 3600,
          cooldownSeconds: 600,
          maxDepth: 2,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        toggleInitiativeHead(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-toggle-a',
          missionId: pubA.result.head.missionId,
          expectedVersion: 2,
          enabled: false,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        scanProactiveUtcSlot(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-scan-a',
          missionId: pubA.result.head.missionId,
          nowIso: t1,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        bindInitiativeTask(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-bind-a',
          missionId: pubA.result.head.missionId,
          occurrenceKey: `utc:${t1}`,
          approvalRef: 'appr:xb',
          taskId: taskA.result.taskId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listInitiativeMissions(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          missionId: pubA.result.head.missionId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Cross-tenant eventId rejected
      const pubB = await publishInitiativePolicy(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'xb-pub-own',
        goalRef: 'goal:beta',
        triggerRef: 'event:beta',
        budgetRef: companyB.budgetAccountId,
        approvalRef: 'appr:beta',
        validFromIso: t0,
        validUntilIso: t2,
        anchorAtIso: t0,
        intervalSeconds: 3600,
        graceSeconds: 300,
        misfirePolicy: 'LATEST',
        maxPerWindow: 1,
        windowSeconds: 3600,
        cooldownSeconds: 600,
        maxDepth: 2,
      });
      await toggleInitiativeHead(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'xb-toggle-own',
        missionId: pubB.result.head.missionId,
        expectedVersion: 1,
        enabled: true,
        watermarkIso: t0,
      });
      await expectOpcErrorCode(
        recordProactiveEventOccurrence(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-evt-a',
          missionId: pubB.result.head.missionId,
          eventId: evtA,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        bindInitiativeTask(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-bind-task-a',
          missionId: pubB.result.head.missionId,
          occurrenceKey: `utc:${t1}`,
          approvalRef: 'appr:xb-task',
          taskId: taskId(taskA.result.taskId),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Cross-tenant attention item/recipient/org/preference rejected
      await expectOpcErrorCode(
        enqueueAttentionItem(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-attn-recip-a',
          recipientPrincipalId: principalId(companyA.founderPrincipalId),
          category: 'ops',
          priority: 'P1',
          dedupKey: 'xb-1',
          title: 'Cross-tenant recipient',
          paramsHash: sha256Hex('xb-1'),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        enqueueAttentionItem(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-attn-org-a',
          recipientPrincipalId: companyB.founderPrincipalId,
          sourceOrgId: orgId(companyA.rootOrgId),
          category: 'ops',
          priority: 'P1',
          dedupKey: 'xb-2',
          title: 'Cross-tenant org',
          paramsHash: sha256Hex('xb-2'),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        updateAttentionSilencePolicy(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-pref-a',
          principalId: principalId(companyA.founderPrincipalId),
          silencedPriorities: ['P3'],
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        markAttentionItemState(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-mark-a',
          itemId: attnA.result.item.itemId,
          targetState: 'READ',
          expectedVersion: 1,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        getAttentionInbox(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          recipientPrincipalId: principalId(companyA.founderPrincipalId),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });
});
