import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEGRADATION_TIERS, type DegradationTier } from '../../packages/domain/src/index.js';
import { ManagedMcpGateway, MockModelProvider } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  addProviderLimitRule,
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
  rearmCompany,
  recordAttemptOutcome,
  registerProviderAccount,
  releaseOrObserveTicket,
  requestGatewaySlot,
  reserveBudget,
  setQuotaPolicy,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  executeProviderContinuityDrill,
  getCurrentDegradationState,
  listContinuityDrills,
  listContinuityPlans,
  registerContinuityPlan,
  transitionDegradationTier,
  unblockDrainedWorkerClaims,
} from '../../packages/operations/src/index.js';
import {
  OpcError,
  continuityPlanId,
  microUsd,
  type CompanyId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 60_000,
};

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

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

async function latestDeniedAudit(
  pool: TestPool,
  companyIdValue: CompanyId,
  targetType: string,
): Promise<{ readonly operation: string; readonly reason: string | null } | null> {
  const res = await pool.query<{ readonly operation: string; readonly reason: string | null }>(
    `SELECT operation, reason
     FROM opc.audit_log
     WHERE company_id = $1
       AND decision = 'DENY'
       AND target_type = $2
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [companyIdValue, targetType],
  );
  return res.rows[0] ?? null;
}

async function countCommandReceipts(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function listOutboxEventTypes(pool: TestPool, companyIdValue: CompanyId): Promise<string[]> {
  const res = await pool.query<{ readonly event_type: string }>(
    `SELECT event_type
     FROM opc.outbox_event
     WHERE company_id = $1
     ORDER BY stream_sequence ASC`,
    [companyIdValue],
  );
  return res.rows.map((r) => r.event_type);
}

describe('M5 Task 5: 5-Tier Degradation, Fair Aging & Provider/MCP/Quota Continuity Drills (CTY-01, CTY-02, ENGX-03, DIST-03)', () => {
  it('registers & CAS-updates continuity plans with tenant-scoped account validation, bars agents, and enforces 5-tier degradation + LEDGER_OR_AUTHZ_FAILURE SAFE_STOP including stopped ReconcileFact fallback', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Continuity Alpha Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cty-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Continuity Beta Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cty-b',
      });

      const sreService = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'cty-sre-svc',
        orgId: companyA.rootOrgId,
        kind: 'service',
        name: 'SRE Continuity Service',
        permissions: ['capability.publish', 'action.reconcile', 'view.query'],
      });
      const agentActor = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'cty-agent',
        orgId: companyA.rootOrgId,
        kind: 'agent',
        name: 'Rogue Continuity Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['capability.publish', 'action.reconcile', 'view.query'],
      });

      const acctA1 = await registerProviderAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'cty-acct-a1',
        providerName: 'openai',
        accountFingerprint: 'fp-cty-a1',
        credentialRef: 'vault://cty/a1',
      });
      const acctA2 = await registerProviderAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'cty-acct-a2',
        providerName: 'anthropic',
        accountFingerprint: 'fp-cty-a2',
        credentialRef: 'vault://cty/a2',
      });
      const acctB1 = await registerProviderAccount(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'cty-acct-b1',
        providerName: 'openai',
        accountFingerprint: 'fp-cty-b1',
        credentialRef: 'vault://cty/b1',
      });

      // Agent barred from registerContinuityPlan (PublishCapability human|service ONLY) + DENY audit
      await expectOpcErrorCode(
        registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentActor.result.principalId,
          idempotencyKey: 'plan-agent-deny',
          providerKey: 'openai-primary',
          primaryAccountId: acctA1.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 10_000,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, companyA.companyId, 'provider_continuity_plan')).toBe(1);

      // Cross-tenant primaryAccountId & fallbackTargets[].accountId rejected
      await expectOpcErrorCode(
        registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'plan-cross-primary',
          providerKey: 'openai-primary',
          primaryAccountId: acctB1.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 10_000,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'plan-cross-fallback',
          providerKey: 'openai-primary',
          primaryAccountId: acctA1.result.providerAccountId,
          fallbackTargets: [
            {
              targetKey: 'cross-fallback',
              providerKey: 'openai-b',
              accountId: acctB1.result.providerAccountId,
              failoverMode: 'REBUILD',
            },
          ],
          max429BackoffMs: 10_000,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Non-zero expectedVersion on brand-new plan -> CONFLICT_CAS
      await expectOpcErrorCode(
        registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'plan-bad-init-ver',
          providerKey: 'openai-primary',
          primaryAccountId: acctA1.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 10_000,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
          expectedVersion: 1,
        }),
        'CONFLICT_CAS',
      );

      // Register plan A via service principal
      const createdPlan = await registerContinuityPlan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: sreService.result.principalId,
        idempotencyKey: 'plan-a-create',
        providerKey: '  openai-primary  ',
        primaryAccountId: acctA1.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'anthropic-rebuild-us',
            providerKey: 'anthropic-backup',
            accountId: acctA2.result.providerAccountId,
            region: 'us-east-1',
            maxLatencyMs: 2500,
            failoverMode: 'REBUILD',
          },
        ],
        max429BackoffMs: 15_000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 60,
      });
      expect(createdPlan.operation).toBe('PublishCapability');
      expect(createdPlan.result.providerKey).toBe('openai-primary');
      expect(createdPlan.result.degradationTier).toBe('FULL');
      expect(createdPlan.result.version).toBe(1);
      expect(createdPlan.result.lastTestedAtIso).toBeNull();
      expect(createdPlan.result.fallbackTargets).toHaveLength(1);

      // Idempotent replay + IDEMPOTENCY_CONFLICT
      const replayedPlan = await registerContinuityPlan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: sreService.result.principalId,
        idempotencyKey: 'plan-a-create',
        providerKey: 'openai-primary',
        primaryAccountId: acctA1.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'anthropic-rebuild-us',
            providerKey: 'anthropic-backup',
            accountId: acctA2.result.providerAccountId,
            region: 'us-east-1',
            maxLatencyMs: 2500,
            failoverMode: 'REBUILD',
          },
        ],
        max429BackoffMs: 15_000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 60,
      });
      expect(replayedPlan.replayed).toBe(true);
      expect(replayedPlan.result).toEqual(createdPlan.result);

      await expectOpcErrorCode(
        registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: sreService.result.principalId,
          idempotencyKey: 'plan-a-create',
          providerKey: 'openai-primary',
          primaryAccountId: acctA1.result.providerAccountId,
          fallbackTargets: [],
          max429BackoffMs: 99_999,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // Same providerKey allowed in Company B (tenant isolation)
      const planB = await registerContinuityPlan(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'plan-b-create',
        providerKey: 'openai-primary',
        primaryAccountId: acctB1.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 30,
      });
      expect(planB.result.companyId).toBe(companyB.companyId);

      // CAS mismatch on update -> CONFLICT_CAS; matching CAS update with tier change logs degradation_state_log
      await expectOpcErrorCode(
        registerContinuityPlan(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'plan-a-upd-bad-cas',
          providerKey: 'openai-primary',
          primaryAccountId: acctA1.result.providerAccountId,
          fallbackTargets: [],
          degradationTier: 'CAPACITY_LIMITED',
          max429BackoffMs: 20_000,
          emergencyReserveSlots: 2,
          agingThresholdSeconds: 60,
          expectedVersion: 99,
        }),
        'CONFLICT_CAS',
      );
      const updatedPlan = await registerContinuityPlan(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'plan-a-upd-ok',
        providerKey: 'openai-primary',
        primaryAccountId: acctA1.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'anthropic-rebuild-us',
            providerKey: 'anthropic-backup',
            accountId: acctA2.result.providerAccountId,
            region: 'us-east-1',
            maxLatencyMs: 2000,
            failoverMode: 'REBUILD',
          },
        ],
        degradationTier: 'CAPACITY_LIMITED',
        max429BackoffMs: 20_000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 90,
        expectedVersion: 1,
      });
      expect(updatedPlan.result.version).toBe(2);
      expect(updatedPlan.result.degradationTier).toBe('CAPACITY_LIMITED');
      expect(updatedPlan.result.max429BackoffMs).toBe(20_000);
      expect(updatedPlan.result.agingThresholdSeconds).toBe(90);

      // transitionDegradationTier: spurious self-transition rejected; CAS enforced; cross-tenant rejected
      await expectOpcErrorCode(
        transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'tier-self-noop',
          planId: createdPlan.result.planId,
          expectedVersion: 2,
          nextTier: 'CAPACITY_LIMITED',
          triggerReason: 'spurious self transition',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'tier-bad-cas',
          planId: createdPlan.result.planId,
          expectedVersion: 1,
          nextTier: 'CORE_ONLY',
          triggerReason: 'stale cas',
        }),
        'CONFLICT_CAS',
      );
      await expectOpcErrorCode(
        transitionDegradationTier(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'tier-cross-tenant',
          planId: createdPlan.result.planId,
          expectedVersion: 2,
          nextTier: 'CORE_ONLY',
          triggerReason: 'cross tenant attack',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Walk through CORE_ONLY -> READ_ONLY, then LEDGER_OR_AUTHZ_FAILURE overrides weaker requested tier -> SAFE_STOP!
      const tCore = await transitionDegradationTier(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: sreService.result.principalId,
        idempotencyKey: 'tier-core',
        planId: createdPlan.result.planId,
        expectedVersion: 2,
        nextTier: 'CORE_ONLY',
        triggerReason: 'Primary outage detected',
      });
      expect(tCore.result.plan.degradationTier).toBe('CORE_ONLY');
      expect(tCore.result.forcedSafeStop).toBe(false);
      expect(tCore.result.event.previousTier).toBe('CAPACITY_LIMITED');
      expect(tCore.result.event.nextTier).toBe('CORE_ONLY');

      const tReadOnly = await transitionDegradationTier(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'tier-ro',
        planId: createdPlan.result.planId,
        expectedVersion: 3,
        nextTier: 'READ_ONLY',
        triggerReason: 'Write endpoints paused',
      });
      expect(tReadOnly.result.plan.degradationTier).toBe('READ_ONLY');

      // Stop Company and verify transitionDegradationTier uses ReconcileFact fallback for human|service,
      // forces SAFE_STOP on LEDGER_OR_AUTHZ_FAILURE even when FULL is requested, allows SAFE_STOP -> SAFE_STOP,
      // and STILL bars agents!
      const stopRes = await stopCompany(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'cty-stop-1',
        reason: 'Emergency ledger check',
      });

      await expectOpcErrorCode(
        transitionDegradationTier(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agentActor.result.principalId,
          idempotencyKey: 'tier-agent-stopped',
          planId: createdPlan.result.planId,
          expectedVersion: 4,
          nextTier: 'SAFE_STOP',
          triggerReason: 'Agent attempt while stopped',
        }),
        'FORBIDDEN',
      );

      const forcedWhileStopped = await transitionDegradationTier(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: sreService.result.principalId,
        idempotencyKey: 'tier-ledger-stopped',
        planId: createdPlan.result.planId,
        expectedVersion: 4,
        nextTier: 'CAPACITY_LIMITED', // weaker tier overridden by LEDGER_OR_AUTHZ_FAILURE!
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        triggerReason: 'Ledger conservation divergence detected',
      });
      expect(forcedWhileStopped.operation).toBe('ReconcileFact');
      expect(forcedWhileStopped.result.forcedSafeStop).toBe(true);
      expect(forcedWhileStopped.result.plan.degradationTier).toBe('SAFE_STOP');
      expect(forcedWhileStopped.result.event.previousTier).toBe('READ_ONLY');
      expect(forcedWhileStopped.result.event.nextTier).toBe('SAFE_STOP');

      // Re-assert SAFE_STOP -> SAFE_STOP while stopped
      const reassertSafeStop = await transitionDegradationTier(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'tier-safe-stop-reassert',
        planId: createdPlan.result.planId,
        expectedVersion: 5,
        nextTier: 'SAFE_STOP',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        triggerReason: 'Secondary authz mismatch reasserts SAFE_STOP',
      });
      expect(reassertSafeStop.operation).toBe('ReconcileFact');
      expect(reassertSafeStop.result.plan.version).toBe(6);
      expect(reassertSafeStop.result.event.previousTier).toBe('SAFE_STOP');
      expect(reassertSafeStop.result.event.nextTier).toBe('SAFE_STOP');

      // Rearm company and verify cross-operation sibling replay of ReconcileFact under PublishCapability
      await rearmCompany(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'cty-rearm-1',
        expectedStopEpoch: stopRes.result.stopEpoch,
        approvalRef: 'appr:cty-rearm-1',
      });
      const replayedAfterRearm = await transitionDegradationTier(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: sreService.result.principalId,
        idempotencyKey: 'tier-ledger-stopped',
        planId: createdPlan.result.planId,
        expectedVersion: 4,
        nextTier: 'CAPACITY_LIMITED',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        triggerReason: 'Ledger conservation divergence detected',
      });
      expect(replayedAfterRearm.replayed).toBe(true);
      expect(replayedAfterRearm.result).toEqual(forcedWhileStopped.result);

      // Verify Read-Only QueryAuthorizedView getCurrentDegradationState + listContinuityPlans (zero receipts!)
      const receiptsBeforeReads = await countCommandReceipts(pool, companyA.companyId);
      const plansA = await listContinuityPlans(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(plansA.result).toHaveLength(1);
      expect(plansA.result[0]!.degradationTier).toBe('SAFE_STOP');

      const stateA = await getCurrentDegradationState(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
      });
      expect(stateA.result.overallTier).toBe('SAFE_STOP');
      expect(stateA.result.safeStopPlanCount).toBe(1);
      expect(stateA.result.companyStopped).toBe(false);
      expect(stateA.result.recentEvents.length).toBeGreaterThanOrEqual(5);
      expect(await countCommandReceipts(pool, companyA.companyId)).toBe(receiptsBeforeReads);

      // Verify all 5 DEGRADATION_TIERS appear across plan/log transitions
      const seenTiers = new Set<DegradationTier>(
        stateA.result.recentEvents.flatMap((e) => [e.previousTier, e.nextTier]),
      );
      for (const tier of DEGRADATION_TIERS) {
        expect(seenTiers.has(tier)).toBe(true);
      }

      const eventsA = await listOutboxEventTypes(pool, companyA.companyId);
      expect(eventsA).toContain('CONTINUITY_PLAN_REGISTERED');
      expect(eventsA).toContain('DEGRADATION_TIER_TRANSITIONED');
    });
  });

  it('enforces 429 anti-account-hopping & bounded backoff, UNKNOWN action preservation, counter monotonicity, REBUILD vs NATIVE_RESUME, and MCP re-auth drills (CTY-01, CTY-02, DIST-03)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Switch Guard Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-switch',
      });
      const approver = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-approver',
        orgId: company.rootOrgId,
        kind: 'human',
        name: 'Approver Human',
        permissions: ['action.approve', 'capability.publish', 'view.query'],
      });
      const worker = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-worker',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Worker Agent SW',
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
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-sw-1',
        credentialRef: 'vault://sw/1',
      });
      await addProviderLimitRule(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-rule',
        providerAccountId: acct.result.providerAccountId,
        dimension: 'CONCURRENCY',
        limitValue: 5,
      });

      const planRes = await registerContinuityPlan(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-plan',
        providerKey: 'openai-main',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [
          {
            targetKey: 'openai-west-rebuild',
            providerKey: 'openai-west',
            region: 'us-west-2',
            failoverMode: 'REBUILD',
          },
        ],
        max429BackoffMs: 12_000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 60,
      });
      const targetPlanId = planRes.result.planId;

      // 1. RATE_LIMIT_429: silent cross-account hopping -> blocked + durable DENY audit + escalated to CAPACITY_LIMITED
      const hopBlocked = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-429-hop',
        planId: targetPlanId,
        drillKind: 'RATE_LIMIT_429',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: true,
        sourceCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 10 },
        targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 10 },
        sourceLeaseRef: 'lease:a',
        targetLeaseRef: 'lease:b',
        sourceManifestRef: 'manifest:v1',
        targetManifestRef: 'manifest:v2',
        backoffMs: 5_000,
      });
      expect(hopBlocked.result.blocked).toBe(true);
      expect(hopBlocked.result.code).toBe('FORBIDDEN');
      expect(hopBlocked.result.drill.verdict).toBe('FAIL');
      expect(hopBlocked.result.drill.accountHopBlocked).toBe(true);
      expect(hopBlocked.result.plan.degradationTier).toBe('CAPACITY_LIMITED');
      expect(hopBlocked.result.plan.lastTestedAtIso).not.toBeNull();
      expect(await latestDeniedAudit(pool, company.companyId, 'continuity_drill_record')).not.toBeNull();

      // Exceeding max429BackoffMs -> FAIL + blocked
      const backoffTooHigh = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-429-over-backoff',
        planId: targetPlanId,
        drillKind: 'RATE_LIMIT_429',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 10 },
        targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 10 },
        sourceLeaseRef: 'lease:a',
        targetLeaseRef: 'lease:b2',
        sourceManifestRef: 'manifest:v1',
        targetManifestRef: 'manifest:v2b',
        backoffMs: 12_001,
      });
      expect(backoffTooHigh.result.blocked).toBe(true);
      expect(backoffTooHigh.result.drill.verdict).toBe('FAIL');

      // Bounded backoff within same approved account -> PASS
      const boundedBackoffPass = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-429-ok',
        planId: targetPlanId,
        drillKind: 'RATE_LIMIT_429',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 10 },
        targetCounters: { stepSeq: 4, attemptSeq: 3, budgetLedgerSeq: 10 },
        sourceLeaseRef: 'lease:a',
        targetLeaseRef: 'lease:c',
        sourceManifestRef: 'manifest:v1',
        targetManifestRef: 'manifest:v3',
        backoffMs: 12_000,
      });
      expect(boundedBackoffPass.result.blocked).toBe(false);
      expect(boundedBackoffPass.result.code).toBe('OK');
      expect(boundedBackoffPass.result.drill.verdict).toBe('PASS');
      expect(boundedBackoffPass.result.drill.accountHopBlocked).toBe(false);

      // 2. Seed LIVE UNKNOWN dispatch_attempt + LIVE unlinked UNKNOWN ticket in PG16
      const env = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-env',
        accountId: company.budgetAccountId,
        orgId: company.rootOrgId,
        label: 'sw-env',
        capMicroUsd: microUsd(5_000_000n),
      });
      const task = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-task',
        orgId: company.rootOrgId,
        envelopeId: env.result.envelopeId,
        title: 'Unknown Effect Task',
        steps: [{ stepKey: 's1', title: 'S1', executionTier: 'T1', capabilityRef: 'cap:pay' }],
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'sw-t-ready',
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: task.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'sw-t-act',
      });
      const sId = task.result.steps[0]!.stepId;
      const claim = await claimStep(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: sId,
        idempotencyKey: 'sw-claim',
      });
      const resv = await reserveBudget(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-resv',
        envelopeId: env.result.envelopeId,
        amountMicroUsd: microUsd(100_000n),
        principalId: worker.result.principalId,
        taskId: task.result.taskId,
        stepId: sId,
      });
      const ticket1 = await requestGatewaySlot(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-tk1',
        taskId: task.result.taskId,
        stepId: sId,
        runId: claim.result.runId,
        leaseId: claim.result.leaseId,
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'action',
        requestKey: 'pay:1',
      });
      const prep = await prepareAction(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-prep',
        taskId: task.result.taskId,
        stepId: sId,
        runId: claim.result.runId,
        capabilityRef: 'cap:pay',
        businessKey: 'pay-biz-1',
        params: { amt: 100 },
        reservationId: resv.result.reservationId,
        estimatedCostMicroUsd: microUsd(50_000n),
        requiresApproval: true,
      });
      const appr = await approveAction(bus, {
        companyId: company.companyId,
        actorPrincipalId: approver.result.principalId,
        idempotencyKey: 'sw-appr',
        actionIntentId: prep.result.actionIntentId,
        expectedParamsHash: prep.result.paramsHash,
      });
      const committed = await commitAction(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-commit',
        actionIntentId: prep.result.actionIntentId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
        approvalId: appr.result.approvalId,
        ticketId: ticket1.result.ticketId,
        reservationId: resv.result.reservationId,
      });
      await markTicketHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-tk1-handoff',
        ticketId: ticket1.result.ticketId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await markAttemptHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-da-handoff',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        leaseId: claim.result.leaseId,
        fencingEpoch: claim.result.fencingEpoch,
      });
      await recordAttemptOutcome(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-da-unknown',
        dispatchAttemptId: committed.result.dispatchAttemptId,
        outcome: 'UNKNOWN',
        errorDetail: 'socket timeout after handoff',
      });
      // Unlinked UNKNOWN ticket
      const ticket2 = await requestGatewaySlot(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-tk2',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'llm',
        requestKey: 'llm:2',
      });
      await markTicketHandoff(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'sw-tk2-handoff',
        ticketId: ticket2.result.ticketId,
      });
      await releaseOrObserveTicket(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-tk2-unknown',
        ticketId: ticket2.result.ticketId,
        outcome: 'UNKNOWN',
      });

      const fallbackGateway = new MockModelProvider({ providerId: 'openai-west-fallback' });
      const mcpGateway = new ManagedMcpGateway();

      // Attempting retryUnknownAttempted: true against live UNKNOWN actions -> blocked!
      const denyUnknownRetry = await executeProviderContinuityDrill(
        bus,
        {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'drill-unknown-retry',
          planId: targetPlanId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          retryUnknownAttempted: true,
          sourceCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 12 },
          targetCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 12 },
          sourceLeaseRef: claim.result.leaseId,
          targetLeaseRef: 'lease:failover-1',
          sourceManifestRef: 'manifest:v1',
          targetManifestRef: 'manifest:v2',
        },
        { fallbackModelGateway: fallbackGateway },
      );
      expect(denyUnknownRetry.result.blocked).toBe(true);
      expect(denyUnknownRetry.result.code).toBe('FORBIDDEN');
      expect(denyUnknownRetry.result.drill.verdict).toBe('FAIL');
      expect(denyUnknownRetry.result.drill.unknownActionsPreserved).toBe(false);
      expect(denyUnknownRetry.result.drill.duplicateSendsPrevented).toBe(false);
      const unknownDenyAudit = await latestDeniedAudit(
        pool,
        company.companyId,
        'continuity_drill_record',
      );
      expect(unknownDenyAudit).not.toBeNull();
      expect(unknownDenyAudit!.reason).toContain('unknown_external_effect_forbids_duplicate_retry');

      // Negative & non-integer backoffMs rejected cleanly with VALIDATION_ERROR
      for (const badBackoff of [-1, 1.5]) {
        await expectOpcErrorCode(
          executeProviderContinuityDrill(bus, {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: `drill-bad-backoff-${String(badBackoff)}`,
            planId: targetPlanId,
            drillKind: 'RATE_LIMIT_429',
            failureCause: 'RATE_LIMIT_429',
            requestedFailoverMode: 'REBUILD',
            accountSwitchAttempted: false,
            backoffMs: badBackoff,
            sourceCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 12 },
            targetCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 12 },
            sourceLeaseRef: 'lease:bb-1',
            targetLeaseRef: 'lease:bb-2',
            sourceManifestRef: 'manifest:bb-1',
            targetManifestRef: 'manifest:bb-2',
          }),
          'VALIDATION_ERROR',
        );
      }

      // Counter monotonicity regression & non-distinct target bindings -> CONFLICT_CAS
      const counterRegress = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-counter-regress',
        planId: targetPlanId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        retryUnknownAttempted: false,
        sourceCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 12 },
        targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 12 },
        sourceLeaseRef: claim.result.leaseId,
        targetLeaseRef: 'lease:failover-2',
        sourceManifestRef: 'manifest:v1',
        targetManifestRef: 'manifest:v2',
      });
      expect(counterRegress.result.blocked).toBe(true);
      expect(counterRegress.result.code).toBe('CONFLICT_CAS');
      expect(counterRegress.result.drill.verdict).toBe('FAIL');

      const sameLease = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-same-lease',
        planId: targetPlanId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        retryUnknownAttempted: false,
        sourceCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 12 },
        targetCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 12 },
        sourceLeaseRef: claim.result.leaseId,
        targetLeaseRef: claim.result.leaseId,
        sourceManifestRef: 'manifest:v1',
        targetManifestRef: 'manifest:v2',
      });
      expect(sameLease.result.blocked).toBe(true);
      expect(sameLease.result.code).toBe('CONFLICT_CAS');

      // 3. REBUILD vs NATIVE_RESUME
      // NATIVE_RESUME across different deployment/account -> blocked, effectiveFailoverMode === 'REBUILD', loadsOpaque === false
      const badNative = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-bad-native',
        planId: targetPlanId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'NATIVE_RESUME',
        accountSwitchAttempted: false,
        retryUnknownAttempted: false,
        sourceCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 12 },
        targetCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 12 },
        sourceLeaseRef: 'lease:src-1',
        targetLeaseRef: 'lease:dst-1',
        sourceManifestRef: 'manifest:v1',
        targetManifestRef: 'manifest:v2',
        nativeResumeContext: {
          sameRuntime: true,
          sameDeployment: false,
          sameAccount: false,
          nativeFormatVerified: true,
          oldWriterFenced: true,
          liveAclAndRevocationEnforced: true,
        },
      });
      expect(badNative.result.blocked).toBe(true);
      expect(badNative.result.code).toBe('FORBIDDEN');
      expect(badNative.result.switchDecision.effectiveFailoverMode).toBe('REBUILD');
      expect(badNative.result.switchDecision.loadsOpaque).toBe(false);
      expect(badNative.result.drill.failoverMode).toBe('REBUILD');
      expect(badNative.result.drill.verdict).toBe('FAIL');

      // NATIVE_RESUME with all 6 preconditions -> PASS, NATIVE_RESUME, loadsOpaque === true
      const goodNative = await executeProviderContinuityDrill(
        bus,
        {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'drill-good-native',
          planId: targetPlanId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'NATIVE_RESUME',
          accountSwitchAttempted: false,
          retryUnknownAttempted: false,
          sourceCounters: { stepSeq: 5, attemptSeq: 2, budgetLedgerSeq: 12 },
          targetCounters: { stepSeq: 6, attemptSeq: 2, budgetLedgerSeq: 12 },
          sourceLeaseRef: 'lease:src-1',
          targetLeaseRef: 'lease:dst-2',
          sourceManifestRef: 'manifest:v1',
          targetManifestRef: 'manifest:v2b',
          nativeResumeContext: {
            sameRuntime: true,
            sameDeployment: true,
            sameAccount: true,
            nativeFormatVerified: true,
            oldWriterFenced: true,
            liveAclAndRevocationEnforced: true,
          },
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'openai-down', faultMode: 'error' }),
          fallbackModelGateway: fallbackGateway,
        },
      );
      expect(goodNative.result.blocked).toBe(false);
      expect(goodNative.result.drill.verdict).toBe('PASS');
      expect(goodNative.result.drill.failoverMode).toBe('NATIVE_RESUME');
      expect(goodNative.result.switchDecision.effectiveFailoverMode).toBe('NATIVE_RESUME');
      expect(goodNative.result.switchDecision.loadsOpaque).toBe(true);
      expect(goodNative.result.drill.unknownActionsPreserved).toBe(true);
      expect(goodNative.result.plan.degradationTier).toBe('CORE_ONLY');

      // REBUILD across different deployment/account preserves live UNKNOWN actions -> PASS, REBUILD, loadsOpaque === false
      const rebuildPass = await executeProviderContinuityDrill(
        bus,
        {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'drill-rebuild-ok',
          planId: targetPlanId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: true,
          retryUnknownAttempted: false,
          sourceCounters: { stepSeq: 6, attemptSeq: 2, budgetLedgerSeq: 12 },
          targetCounters: { stepSeq: 6, attemptSeq: 3, budgetLedgerSeq: 13 },
          sourceLeaseRef: 'lease:src-2',
          targetLeaseRef: 'lease:dst-3',
          sourceManifestRef: 'manifest:v2b',
          targetManifestRef: 'manifest:v3',
        },
        {
          primaryModelGateway: new MockModelProvider({ providerId: 'openai-down', faultMode: 'error' }),
          fallbackModelGateway: fallbackGateway,
        },
      );
      expect(rebuildPass.result.blocked).toBe(false);
      expect(rebuildPass.result.drill.verdict).toBe('PASS');
      expect(rebuildPass.result.switchDecision.effectiveFailoverMode).toBe('REBUILD');
      expect(rebuildPass.result.switchDecision.loadsOpaque).toBe(false);
      expect(rebuildPass.result.drill.unknownActionsPreserved).toBe(true);
      expect(rebuildPass.result.drill.evidence['liveUnknownActionCount']).toBe(2);

      // POLICY_ERROR capability escalation blocked
      const policyEscalationBlocked = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-policy-esc',
        planId: targetPlanId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'POLICY_ERROR',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        capabilityEscalationAttempted: true,
        sourceCounters: { stepSeq: 6, attemptSeq: 3, budgetLedgerSeq: 13 },
        targetCounters: { stepSeq: 6, attemptSeq: 3, budgetLedgerSeq: 13 },
        sourceLeaseRef: 'lease:src-2',
        targetLeaseRef: 'lease:dst-4',
        sourceManifestRef: 'manifest:v3',
        targetManifestRef: 'manifest:v4',
      });
      expect(policyEscalationBlocked.result.blocked).toBe(true);
      expect(policyEscalationBlocked.result.code).toBe('FORBIDDEN');

      // 4. MCP_DISCONNECT: missing generation / un-reauthenticated / unapproved schema / replay -> blocked; valid -> PASS
      const mcpPlan = await registerContinuityPlan(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'sw-mcp-plan',
        providerKey: 'mcp-tools-gateway',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      const mcpBadReplay = await executeProviderContinuityDrill(
        bus,
        {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'drill-mcp-bad',
          planId: mcpPlan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:mcp-1',
          targetLeaseRef: 'lease:mcp-2',
          sourceManifestRef: 'manifest:m1',
          targetManifestRef: 'manifest:m2',
          mcpContext: {
            sourceGeneration: 3,
            targetGeneration: 3, // not incremented!
            reauthenticated: false,
            schemaRediscovered: true,
            schemaDigestChanged: true,
            schemaApprovedIfChanged: false,
            replayedIrreversibleAction: true,
          },
        },
        { mcpGateway },
      );
      expect(mcpBadReplay.result.blocked).toBe(true);
      expect(mcpBadReplay.result.code).toBe('FORBIDDEN');
      expect(mcpBadReplay.result.drill.verdict).toBe('FAIL');
      expect(mcpBadReplay.result.drill.duplicateSendsPrevented).toBe(false);

      const mcpPass = await executeProviderContinuityDrill(
        bus,
        {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'drill-mcp-ok',
          planId: mcpPlan.result.planId,
          drillKind: 'MCP_DISCONNECT',
          failureCause: 'TOOL_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 2, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:mcp-1',
          targetLeaseRef: 'lease:mcp-3',
          sourceManifestRef: 'manifest:m1',
          targetManifestRef: 'manifest:m3',
          unknownAttemptId: committed.result.dispatchAttemptId,
          previousMcpGeneration: 3,
          currentMcpGeneration: 4,
          mcpContext: {
            sourceGeneration: 3,
            targetGeneration: 4,
            reauthenticated: true,
            schemaRediscovered: true,
            schemaDigestChanged: true,
            schemaApprovedIfChanged: true,
            replayedIrreversibleAction: false,
          },
        },
        { mcpGateway },
      );
      expect(mcpPass.result.blocked).toBe(false);
      expect(mcpPass.result.drill.verdict).toBe('PASS');
      expect(mcpPass.result.plan.degradationTier).toBe('CORE_ONLY');
    });
  });

  it('enforces live QUOTA_EXHAUSTION emergency reserve + anti-starvation aging + overLimitFreeze, LEDGER_OR_AUTHZ_FAILURE SAFE_STOP when stopped, WORKER_DRAIN live lease/run inspection, and exact BigInt billing reconciliation (ENGX-03, CTY-01)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Quota & Drain Corp',
        capMicroUsd: microUsd(50_000_000_000n),
        quotaPolicy: {
          maxAgents: 10,
          maxRequests: 5,
          maxQueued: 20,
          maxWaitMs: 60_000,
        },
        idempotencyKey: 'boot-qd',
      });
      const worker = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-worker',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Drain Target Worker',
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
      const rogueAgent = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-rogue-agent',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'Rogue Drill Caller',
        agentLifecycle: 'ACTIVE',
        permissions: ['capability.publish', 'action.reconcile', 'view.query'],
      });
      const acct1 = await registerProviderAccount(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-acct1',
        providerName: 'openai',
        accountFingerprint: 'fp-qd-1',
        credentialRef: 'vault://qd/1',
      });
      const acct2 = await registerProviderAccount(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-acct2',
        providerName: 'anthropic',
        accountFingerprint: 'fp-qd-2',
        credentialRef: 'vault://qd/2',
      });
      await addProviderLimitRule(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-rule1',
        providerAccountId: acct1.result.providerAccountId,
        dimension: 'CONCURRENCY',
        limitValue: 10,
      });

      const plan = await registerContinuityPlan(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-plan',
        providerKey: 'openai-qd',
        primaryAccountId: acct1.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 10_000,
        emergencyReserveSlots: 2,
        agingThresholdSeconds: 60,
      });

      // Seed exact BigInt usage_entry rows > 2^31 for acct1 (plus negative correction) AND separate usage on acct2
      const env = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-env',
        accountId: company.budgetAccountId,
        orgId: company.rootOrgId,
        label: 'qd-env',
        capMicroUsd: microUsd(20_000_000_000n),
      });
      const u1 = await settleUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-u1',
        envelopeId: env.result.envelopeId,
        providerAccount: acct1.result.accountFingerprint,
        billLine: 'line-1',
        amountMicroUsd: microUsd(3_500_000_000n),
      });
      await settleUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-u1-corr',
        envelopeId: env.result.envelopeId,
        providerAccount: acct1.result.accountFingerprint,
        billLine: 'line-1-corr',
        amountMicroUsd: microUsd(-500_000_000n),
        correctionOf: u1.result.usageEntryId,
      });
      await settleUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-u2',
        envelopeId: env.result.envelopeId,
        providerAccount: acct2.result.accountFingerprint,
        billLine: 'line-2',
        amountMicroUsd: microUsd(1_200_000_000n),
      });

      // 1. Live QUOTA_EXHAUSTION: occupy 1 of 5 slots via live requestGatewaySlot; emergencyReserve=2 -> only 2 non-emergency slots available!
      const liveSlot1 = await requestGatewaySlot(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'qd-slot-1',
        providerAccountId: acct1.result.providerAccountId,
        requestKind: 'llm',
        requestKey: 'qd:1',
      });
      expect(liveSlot1.result.state).toBe('RESERVED');

      // Aged low-priority normal request (priority 5, waitSec 300 -> score 5 + 5*10 = 55) beats fresh higher-priority normal request (priority 30, waitSec 0 -> score 30)!
      // Third aged normal request is deferred as 'emergency_reserve_protected'; emergency request IS admitted into reserve!
      const quotaDrill = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-quota-aging',
        planId: plan.result.planId,
        drillKind: 'QUOTA_EXHAUSTION',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:q1',
        targetLeaseRef: 'lease:q2',
        sourceManifestRef: 'manifest:q1',
        targetManifestRef: 'manifest:q2',
        fairAgingCandidates: [
          { requestId: 'req-fresh-high', priority: 30, waitSec: 0, isEmergency: false },
          { requestId: 'req-aged-low', priority: 5, waitSec: 300, isEmergency: false },
          { requestId: 'req-aged-starved-3rd', priority: 10, waitSec: 240, isEmergency: false },
          { requestId: 'req-emergency', priority: 1, waitSec: 0, isEmergency: true },
        ],
      });
      expect(quotaDrill.result.blocked).toBe(false);
      expect(quotaDrill.result.drill.verdict).toBe('PASS');
      expect(quotaDrill.result.drill.quotaCapsPreserved).toBe(true);
      expect(quotaDrill.result.drill.reconciledBillingMicroUsd).toBe(3_000_000_000n);
      expect(quotaDrill.result.fairAging).not.toBeNull();
      expect(quotaDrill.result.fairAging!.overLimitFreeze).toBe(false);
      // req-aged-low (55) + req-aged-starved-3rd (50) admitted as top-2 normal; req-fresh-high (30) deferred for reserve; req-emergency admitted into reserve!
      expect(quotaDrill.result.fairAging!.admittedIds).toEqual([
        'req-aged-low',
        'req-aged-starved-3rd',
        'req-emergency',
      ]);
      expect(quotaDrill.result.fairAging!.deferred).toEqual([
        {
          requestId: 'req-fresh-high',
          reason: 'emergency_reserve_protected',
          effectiveScore: 30,
        },
      ]);
      expect(quotaDrill.result.fairAging!.projectedOccupiedSlots).toBe(4);
      expect(quotaDrill.result.fairAging!.preservedEmergencyReserve).toBe(1);

      // Occupy remaining 4 slots -> liveOccupiedSlots = 5 === maxRequests -> overLimitFreeze === true, 0 admitted, holds preserved!
      // Plan is now CAPACITY_LIMITED (emergencyReserveSlots=2), so slots 4 & 5 require emergency priority (>= 80).
      for (const idx of [2, 3, 4, 5]) {
        const slotRes = await requestGatewaySlot(bus, {
          companyId: company.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `qd-slot-${idx}`,
          providerAccountId: acct1.result.providerAccountId,
          requestKind: 'llm',
          requestKey: `qd:${idx}`,
          priority: idx >= 4 ? 90 : 0,
        });
        expect(slotRes.result.state).toBe('RESERVED');
      }

      const freezeDrill = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-quota-freeze',
        planId: plan.result.planId,
        drillKind: 'QUOTA_EXHAUSTION',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:qf1',
        targetLeaseRef: 'lease:qf2',
        sourceManifestRef: 'manifest:qf1',
        targetManifestRef: 'manifest:qf2',
        fairAgingCandidates: [
          { requestId: 'req-over-limit-emg', priority: 100, waitSec: 600, isEmergency: true },
        ],
      });
      expect(freezeDrill.result.blocked).toBe(false);
      expect(freezeDrill.result.drill.verdict).toBe('PASS');
      expect(freezeDrill.result.drill.quotaCapsPreserved).toBe(true);
      expect(freezeDrill.result.fairAging!.overLimitFreeze).toBe(true);
      expect(freezeDrill.result.fairAging!.admittedIds).toEqual([]);
      expect(freezeDrill.result.fairAging!.projectedOccupiedSlots).toBe(5);
      expect(freezeDrill.result.fairAging!.deferred).toEqual([
        {
          requestId: 'req-over-limit-emg',
          reason: 'quota_capacity_exhausted',
          effectiveScore: 200,
        },
      ]);

      // 2. WORKER_DRAIN: inspect live active lease/run held by worker, fail while undrained, then submit step & pass cleanly!
      const drainTask = await createTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-drain-task',
        orgId: company.rootOrgId,
        title: 'Worker Drain Task',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: drainTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'qd-dt-ready',
      });
      await transitionTask(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        taskId: drainTask.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'qd-dt-act',
      });
      const drainClaim = await claimStep(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: drainTask.result.steps[0]!.stepId,
        idempotencyKey: 'qd-dt-claim',
      });

      const undrained = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-drain-active',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        workerPrincipalId: worker.result.principalId,
        sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 2 },
        targetCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 2 },
        sourceLeaseRef: drainClaim.result.leaseId,
        targetLeaseRef: 'lease:drain-new',
        sourceManifestRef: 'manifest:d1',
        targetManifestRef: 'manifest:d2',
      });
      expect(undrained.result.blocked).toBe(true);
      expect(undrained.result.drill.verdict).toBe('FAIL');
      expect(undrained.result.workerDrain).not.toBeNull();
      expect(undrained.result.workerDrain!.activeInFlightCount).toBeGreaterThanOrEqual(1);
      expect(undrained.result.workerDrain!.cleanDrain).toBe(false);

      // Drain worker cleanly by completing step
      await submitStepOutcome(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'qd-dt-submit',
        kind: 'submit_result',
        stepId: drainTask.result.steps[0]!.stepId,
        runId: drainClaim.result.runId,
        leaseId: drainClaim.result.leaseId,
        fencingEpoch: drainClaim.result.fencingEpoch,
        output: { ok: true },
      });

      const drainedOk = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-drain-ok',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        workerPrincipalId: worker.result.principalId,
        drainWorker: true,
        sourceCounters: { stepSeq: 4, attemptSeq: 1, budgetLedgerSeq: 2 },
        targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
        sourceLeaseRef: drainClaim.result.leaseId,
        targetLeaseRef: 'lease:drain-final',
        sourceManifestRef: 'manifest:d2',
        targetManifestRef: 'manifest:d3',
      });
      expect(drainedOk.result.blocked).toBe(false);
      expect(drainedOk.result.drill.verdict).toBe('PASS');
      expect(drainedOk.result.workerDrain!.drainedLeaseCount).toBeGreaterThanOrEqual(1);
      expect(drainedOk.result.workerDrain!.activeInFlightCount).toBe(0);
      expect(drainedOk.result.workerDrain!.cleanDrain).toBe(true);
      expect(drainedOk.result.workerDrain!.newClaimsBlocked).toBe(true);
      expect(drainedOk.result.drill.reconciledBillingMicroUsd).toBe(3_000_000_000n);

      // 3. Idempotent replay preserves exact BigInt reconciledBillingMicroUsd
      const drainReplay = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-drain-ok',
        planId: plan.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        workerPrincipalId: worker.result.principalId,
        drainWorker: true,
        sourceCounters: { stepSeq: 4, attemptSeq: 1, budgetLedgerSeq: 2 },
        targetCounters: { stepSeq: 4, attemptSeq: 2, budgetLedgerSeq: 2 },
        sourceLeaseRef: drainClaim.result.leaseId,
        targetLeaseRef: 'lease:drain-final',
        sourceManifestRef: 'manifest:d2',
        targetManifestRef: 'manifest:d3',
      });
      expect(drainReplay.replayed).toBe(true);
      expect(typeof drainReplay.result.drill.reconciledBillingMicroUsd).toBe('bigint');
      expect(drainReplay.result.drill.reconciledBillingMicroUsd).toBe(3_000_000_000n);

      const unblockedWorker = await unblockDrainedWorkerClaims(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-drain-unblock',
        workerPrincipalId: worker.result.principalId,
      });
      expect(unblockedWorker.result.claimsBlocked).toBe(false);
      expect(unblockedWorker.result.agentLifecycle).toBe('ACTIVE');

      // 4. StopCompany -> LEDGER_OR_AUTHZ_FAILURE drill works via ReconcileFact fallback (human|service ONLY), forces SAFE_STOP, logs degradation_state_log; agents still barred!
      await stopCompany(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'qd-stop',
        reason: 'Investigate ledger anomaly',
      });

      await expectOpcErrorCode(
        executeProviderContinuityDrill(bus, {
          companyId: company.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'drill-agent-stopped',
          planId: plan.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          sourceCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 2 },
          targetCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 2 },
          sourceLeaseRef: 'lease:ag1',
          targetLeaseRef: 'lease:ag2',
          sourceManifestRef: 'manifest:ag1',
          targetManifestRef: 'manifest:ag2',
        }),
        'FORBIDDEN',
      );

      const safeStopDrill = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'drill-ledger-safestop',
        planId: plan.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 2 },
        targetCounters: { stepSeq: 5, attemptSeq: 1, budgetLedgerSeq: 2 },
        sourceLeaseRef: 'lease:ss1',
        targetLeaseRef: 'lease:ss2',
        sourceManifestRef: 'manifest:ss1',
        targetManifestRef: 'manifest:ss2',
      });
      expect(safeStopDrill.operation).toBe('ReconcileFact');
      expect(safeStopDrill.result.blocked).toBe(true);
      expect(safeStopDrill.result.code).toBe('FORBIDDEN');
      expect(safeStopDrill.result.drill.verdict).toBe('FAIL');
      expect(safeStopDrill.result.drill.degradationTier).toBe('SAFE_STOP');
      expect(safeStopDrill.result.switchDecision.recommendedTier).toBe('SAFE_STOP');
      expect(safeStopDrill.result.plan.degradationTier).toBe('SAFE_STOP');

      // 5. listContinuityDrills & getCurrentDegradationState while stopped (zero receipts, exact BigInt preserved, tenant isolation)
      const receiptsBeforeList = await countCommandReceipts(pool, company.companyId);
      const drills = await listContinuityDrills(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        planId: plan.result.planId,
      });
      expect(drills.result).toHaveLength(5);
      expect(drills.result.every((d) => typeof d.reconciledBillingMicroUsd === 'bigint')).toBe(true);
      expect(drills.result[0]!.reconciledBillingMicroUsd).toBe(3_000_000_000n);

      const passDrills = await listContinuityDrills(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        planId: plan.result.planId,
        verdict: 'PASS',
        limit: 10,
      });
      expect(passDrills.result).toHaveLength(3);

      // Unknown planId -> NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        transitionDegradationTier(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'tier-missing-plan',
          planId: continuityPlanId(randomUUID()),
          expectedVersion: 1,
          nextTier: 'CORE_ONLY',
          triggerReason: 'missing plan',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      const degState = await getCurrentDegradationState(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
      });
      expect(degState.result.companyStopped).toBe(true);
      expect(degState.result.overallTier).toBe('SAFE_STOP');
      expect(degState.result.safeStopPlanCount).toBe(1);
      expect(await countCommandReceipts(pool, company.companyId)).toBe(receiptsBeforeList);

      // Cross-tenant query isolation
      const companyC = await bootstrapCompany(pool, {
        companyName: 'Isolated Tenant C',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-cty-c',
      });
      await expectOpcErrorCode(
        listContinuityDrills(bus, {
          companyId: companyC.companyId,
          actorPrincipalId: companyC.founderPrincipalId,
          planId: plan.result.planId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      const cPlans = await listContinuityPlans(bus, {
        companyId: companyC.companyId,
        actorPrincipalId: companyC.founderPrincipalId,
      });
      expect(cPlans.result).toEqual([]);
      const cState = await getCurrentDegradationState(bus, {
        companyId: companyC.companyId,
        actorPrincipalId: companyC.founderPrincipalId,
      });
      expect(cState.result.overallTier).toBe('FULL');
      expect(cState.result.plans).toEqual([]);

      // Cross-tenant workerPrincipalId rejected on executeProviderContinuityDrill
      const acctC = await registerProviderAccount(bus, {
        companyId: companyC.companyId,
        actorPrincipalId: companyC.founderPrincipalId,
        idempotencyKey: 'acct-c-1',
        providerName: 'openai',
        accountFingerprint: 'fp-cty-c1',
        credentialRef: 'vault://cty/c1',
      });
      const planC = await registerContinuityPlan(bus, {
        companyId: companyC.companyId,
        actorPrincipalId: companyC.founderPrincipalId,
        idempotencyKey: 'plan-c-1',
        providerKey: 'openai-c',
        primaryAccountId: acctC.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      await expectOpcErrorCode(
        executeProviderContinuityDrill(bus, {
          companyId: companyC.companyId,
          actorPrincipalId: companyC.founderPrincipalId,
          idempotencyKey: 'drill-c-cross-worker',
          planId: planC.result.planId,
          drillKind: 'WORKER_DRAIN',
          failureCause: 'PROVIDER_OUTAGE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          workerPrincipalId: worker.result.principalId, // belongs to company!
          sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:c1',
          targetLeaseRef: 'lease:c2',
          sourceManifestRef: 'manifest:c1',
          targetManifestRef: 'manifest:c2',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('evaluates live DB QUEUED tickets automatically on QUOTA_EXHAUSTION without explicit candidates, supports unscoped company usage billing fallback, and honors applyDegradationTier=false', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const company = await bootstrapCompany(pool, {
        companyName: 'Live Queue Billing Corp',
        capMicroUsd: microUsd(20_000_000_000n),
        quotaPolicy: {
          maxAgents: 5,
          maxRequests: 2,
          maxQueued: 10,
          maxWaitMs: 60_000,
        },
        idempotencyKey: 'boot-lqb',
      });
      const worker = await createPrincipal(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-worker',
        orgId: company.rootOrgId,
        kind: 'agent',
        name: 'LQB Worker',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      const acct = await registerProviderAccount(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-lqb-1',
        credentialRef: 'vault://lqb/1',
      });
      const plan = await registerContinuityPlan(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-plan',
        providerKey: 'openai-lqb',
        primaryAccountId: acct.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      // Unscoped company usage_entry (neither accountId nor fingerprint) -> company_unscoped BigInt sum
      const env = await openEnvelope(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-env',
        accountId: company.budgetAccountId,
        orgId: company.rootOrgId,
        label: 'lqb-env',
        capMicroUsd: microUsd(10_000_000_000n),
      });
      await settleUsage(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-u1',
        envelopeId: env.result.envelopeId,
        providerAccount: 'unscoped-vendor-billing',
        billLine: 'compute:1',
        amountMicroUsd: microUsd(4_250_000_000n),
      });

      // Fill maxRequests=2 via live requestGatewaySlot, then enqueue 2 QUEUED tickets (1 normal, 1 emergency)
      for (const idx of [1, 2]) {
        await requestGatewaySlot(bus, {
          companyId: company.companyId,
          actorPrincipalId: worker.result.principalId,
          idempotencyKey: `lqb-slot-${idx}`,
          providerAccountId: acct.result.providerAccountId,
          requestKind: 'llm',
          requestKey: `lqb:occ:${idx}`,
        });
      }
      const qNormal = await requestGatewaySlot(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'lqb-q-norm',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'batch',
        requestKey: 'lqb:q:1',
        priority: 5,
      });
      const qEmergency = await requestGatewaySlot(bus, {
        companyId: company.companyId,
        actorPrincipalId: worker.result.principalId,
        idempotencyKey: 'lqb-q-emg',
        providerAccountId: acct.result.providerAccountId,
        requestKind: 'emergency_repair',
        requestKey: 'lqb:q:2',
        priority: 1,
      });
      expect(qNormal.result.state).toBe('QUEUED');
      expect(qEmergency.result.state).toBe('QUEUED');

      // Run QUOTA_EXHAUSTION without fairAgingCandidates and with applyDegradationTier: false
      const liveQueueDrill = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-drill-1',
        planId: plan.result.planId,
        drillKind: 'QUOTA_EXHAUSTION',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:lqb-1',
        targetLeaseRef: 'lease:lqb-2',
        sourceManifestRef: 'manifest:lqb-1',
        targetManifestRef: 'manifest:lqb-2',
        applyDegradationTier: false,
      });

      expect(liveQueueDrill.result.blocked).toBe(false);
      expect(liveQueueDrill.result.drill.verdict).toBe('PASS');
      expect(liveQueueDrill.result.drill.degradationTier).toBe('CAPACITY_LIMITED');
      expect(liveQueueDrill.result.plan.degradationTier).toBe('FULL'); // applyDegradationTier: false preserved FULL
      expect(liveQueueDrill.result.drill.reconciledBillingMicroUsd).toBe(4_250_000_000n);
      expect(liveQueueDrill.result.fairAging).not.toBeNull();
      expect(liveQueueDrill.result.fairAging!.overLimitFreeze).toBe(true);
      expect(liveQueueDrill.result.fairAging!.admittedIds).toEqual([]);
      expect(liveQueueDrill.result.fairAging!.deferred).toHaveLength(2);
      expect(
        liveQueueDrill.result.fairAging!.deferred.every(
          (d) => d.reason === 'quota_capacity_exhausted',
        ),
      ).toBe(true);

      // Expired QUEUED tickets must NOT be evaluated in QUOTA_EXHAUSTION
      await pool.query(
        `UPDATE opc.agent_request_ticket
         SET expires_at = clock_timestamp() - interval '10 seconds'
         WHERE company_id = $1 AND id = $2`,
        [company.companyId, qNormal.result.ticketId],
      );
      const liveQueueAfterExpire = await executeProviderContinuityDrill(bus, {
        companyId: company.companyId,
        actorPrincipalId: company.founderPrincipalId,
        idempotencyKey: 'lqb-drill-after-expire',
        planId: plan.result.planId,
        drillKind: 'QUOTA_EXHAUSTION',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:lqb-3',
        targetLeaseRef: 'lease:lqb-4',
        sourceManifestRef: 'manifest:lqb-3',
        targetManifestRef: 'manifest:lqb-4',
      });
      expect(liveQueueAfterExpire.result.fairAging!.deferred.map((d) => d.requestId)).toEqual([
        qEmergency.result.ticketId,
      ]);
    });
  });

  it('covers review hardening: unsuppressible LEDGER_OR_AUTHZ_FAILURE SAFE_STOP, max_agents headcount freeze, company-wide WORKER_DRAIN, multi-account billing isolation, and cross-operation BigInt sibling replay', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);

      // 1. LEDGER_OR_AUTHZ_FAILURE with applyDegradationTier: false MUST still escalate plan to SAFE_STOP & log degradation_state_log
      const company1 = await bootstrapCompany(pool, {
        companyName: 'Mandatory SafeStop Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rev-1',
      });
      const acct1 = await registerProviderAccount(bus, {
        companyId: company1.companyId,
        actorPrincipalId: company1.founderPrincipalId,
        idempotencyKey: 'rev1-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-rev1-a',
        credentialRef: 'vault://rev1/a',
      });
      const plan1 = await registerContinuityPlan(bus, {
        companyId: company1.companyId,
        actorPrincipalId: company1.founderPrincipalId,
        idempotencyKey: 'rev1-plan',
        providerKey: 'openai-rev1',
        primaryAccountId: acct1.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });

      const forcedDrill = await executeProviderContinuityDrill(bus, {
        companyId: company1.companyId,
        actorPrincipalId: company1.founderPrincipalId,
        idempotencyKey: 'rev1-ledger-fail',
        planId: plan1.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r1-a',
        targetLeaseRef: 'lease:r1-b',
        sourceManifestRef: 'manifest:r1-a',
        targetManifestRef: 'manifest:r1-b',
        applyDegradationTier: false, // CANNOT suppress mandatory SAFE_STOP!
      });
      expect(forcedDrill.result.blocked).toBe(true);
      expect(forcedDrill.result.code).toBe('FORBIDDEN');
      expect(forcedDrill.result.drill.degradationTier).toBe('SAFE_STOP');
      expect(forcedDrill.result.plan.degradationTier).toBe('SAFE_STOP');
      const degState1 = await getCurrentDegradationState(bus, {
        companyId: company1.companyId,
        actorPrincipalId: company1.founderPrincipalId,
        planId: plan1.result.planId,
      });
      expect(degState1.result.overallTier).toBe('SAFE_STOP');
      expect(degState1.result.recentEvents).toHaveLength(1);
      expect(degState1.result.recentEvents[0]!.nextTier).toBe('SAFE_STOP');

      // 2. QUOTA_EXHAUSTION when liveHeadcount > max_agents fails with QUOTA_EXCEEDED, quotaCapsPreserved=false, freezes admissions
      const company2 = await bootstrapCompany(pool, {
        companyName: 'Headcount OverLimit Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: {
          maxAgents: 2,
          maxRequests: 5,
          maxQueued: 10,
          maxWaitMs: 60_000,
        },
        idempotencyKey: 'boot-rev-2',
      });
      const agA = await createPrincipal(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-ag-a',
        orgId: company2.rootOrgId,
        kind: 'agent',
        name: 'Agent A',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      await createPrincipal(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-ag-b',
        orgId: company2.rootOrgId,
        kind: 'agent',
        name: 'Agent B',
        agentLifecycle: 'ACTIVE',
        permissions: ['org.request.route', 'view.query'],
      });
      const acct2 = await registerProviderAccount(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-rev2-a',
        credentialRef: 'vault://rev2/a',
      });
      // Occupy 1 slot to confirm existing hold is preserved
      await requestGatewaySlot(bus, {
        companyId: company2.companyId,
        actorPrincipalId: agA.result.principalId,
        idempotencyKey: 'rev2-slot-1',
        providerAccountId: acct2.result.providerAccountId,
        requestKind: 'llm',
        requestKey: 'rev2:occ:1',
      });
      // Lower maxAgents to 1 while 2 active agents exist!
      await setQuotaPolicy(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-lower-quota',
        expectedVersion: 1,
        maxAgents: 1,
        maxRequests: 5,
        maxQueued: 10,
        maxWaitMs: 60_000,
      });
      const plan2 = await registerContinuityPlan(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-plan',
        providerKey: 'openai-rev2',
        primaryAccountId: acct2.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      const headcountFreezeDrill = await executeProviderContinuityDrill(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-headcount-drill',
        planId: plan2.result.planId,
        drillKind: 'QUOTA_EXHAUSTION',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r2-a',
        targetLeaseRef: 'lease:r2-b',
        sourceManifestRef: 'manifest:r2-a',
        targetManifestRef: 'manifest:r2-b',
        fairAgingCandidates: [
          { requestId: 'cand-emg-over-agents', priority: 100, waitSec: 600, isEmergency: true },
        ],
      });
      expect(headcountFreezeDrill.result.blocked).toBe(true);
      expect(headcountFreezeDrill.result.code).toBe('QUOTA_EXCEEDED');
      expect(headcountFreezeDrill.result.drill.verdict).toBe('FAIL');
      expect(headcountFreezeDrill.result.drill.quotaCapsPreserved).toBe(false);
      expect(headcountFreezeDrill.result.fairAging!.overLimitFreeze).toBe(true);
      expect(headcountFreezeDrill.result.fairAging!.admittedIds).toEqual([]);
      expect(headcountFreezeDrill.result.fairAging!.projectedOccupiedSlots).toBe(1);
      expect(headcountFreezeDrill.result.drill.evidence['reasons']).toContain(
        'agent_headcount_exceeds_max_agents',
      );
      expect(
        await latestDeniedAudit(pool, company2.companyId, 'continuity_drill_record'),
      ).not.toBeNull();

      // Non-QUOTA_EXHAUSTION drill also reports quotaCapsPreserved=false when headcount > max_agents
      const nonQuotaOverHeadcount = await executeProviderContinuityDrill(bus, {
        companyId: company2.companyId,
        actorPrincipalId: company2.founderPrincipalId,
        idempotencyKey: 'rev2-nonquota-headcount',
        planId: plan2.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r2-c',
        targetLeaseRef: 'lease:r2-d',
        sourceManifestRef: 'manifest:r2-c',
        targetManifestRef: 'manifest:r2-d',
      });
      expect(nonQuotaOverHeadcount.result.blocked).toBe(true);
      expect(nonQuotaOverHeadcount.result.code).toBe('QUOTA_EXCEEDED');
      expect(nonQuotaOverHeadcount.result.drill.quotaCapsPreserved).toBe(false);

      // 3. WORKER_DRAIN with workerPrincipalId omitted fails on active company leases/runs & passes once drained
      const company3 = await bootstrapCompany(pool, {
        companyName: 'CompanyWide Drain Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rev-3',
      });
      const worker3 = await createPrincipal(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        idempotencyKey: 'rev3-worker',
        orgId: company3.rootOrgId,
        kind: 'agent',
        name: 'Worker 3',
        agentLifecycle: 'ACTIVE',
        permissions: [
          'task.create',
          'task.transition',
          'step.claim',
          'step.result.submit',
          'view.query',
        ],
      });
      const acct3 = await registerProviderAccount(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        idempotencyKey: 'rev3-acct',
        providerName: 'openai',
        accountFingerprint: 'fp-rev3-a',
        credentialRef: 'vault://rev3/a',
      });
      const plan3 = await registerContinuityPlan(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        idempotencyKey: 'rev3-plan',
        providerKey: 'openai-rev3',
        primaryAccountId: acct3.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      const task3 = await createTask(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        idempotencyKey: 'rev3-task',
        orgId: company3.rootOrgId,
        title: 'Company-wide Drain Task',
        steps: [{ stepKey: 's1', title: 'S1' }],
      });
      await transitionTask(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        taskId: task3.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'rev3-t-ready',
      });
      await transitionTask(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        taskId: task3.result.taskId,
        targetStatus: 'ACTIVE',
        expectedVersion: 2,
        idempotencyKey: 'rev3-t-act',
      });
      const claim3 = await claimStep(bus, {
        companyId: company3.companyId,
        actorPrincipalId: worker3.result.principalId,
        stepId: task3.result.steps[0]!.stepId,
        idempotencyKey: 'rev3-claim',
      });

      // Omit workerPrincipalId -> still detects active company lease/run and fails!
      const cwUndrained = await executeProviderContinuityDrill(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        idempotencyKey: 'rev3-drain-fail',
        planId: plan3.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r3-a',
        targetLeaseRef: 'lease:r3-b',
        sourceManifestRef: 'manifest:r3-a',
        targetManifestRef: 'manifest:r3-b',
      });
      expect(cwUndrained.result.blocked).toBe(true);
      expect(cwUndrained.result.code).toBe('CONFLICT_CAS');
      expect(cwUndrained.result.drill.verdict).toBe('FAIL');
      expect(cwUndrained.result.workerDrain!.workerPrincipalId).toBeNull();
      expect(cwUndrained.result.workerDrain!.cleanDrain).toBe(false);
      expect(cwUndrained.result.workerDrain!.activeInFlightCount).toBeGreaterThanOrEqual(1);

      await submitStepOutcome(bus, {
        companyId: company3.companyId,
        actorPrincipalId: worker3.result.principalId,
        idempotencyKey: 'rev3-submit',
        kind: 'submit_result',
        stepId: task3.result.steps[0]!.stepId,
        runId: claim3.result.runId,
        leaseId: claim3.result.leaseId,
        fencingEpoch: claim3.result.fencingEpoch,
        output: { ok: true },
      });

      const cwDrained = await executeProviderContinuityDrill(bus, {
        companyId: company3.companyId,
        actorPrincipalId: company3.founderPrincipalId,
        idempotencyKey: 'rev3-drain-pass',
        planId: plan3.result.planId,
        drillKind: 'WORKER_DRAIN',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        drainWorker: true,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r3-b',
        targetLeaseRef: 'lease:r3-c',
        sourceManifestRef: 'manifest:r3-b',
        targetManifestRef: 'manifest:r3-c',
      });
      expect(cwDrained.result.blocked).toBe(false);
      expect(cwDrained.result.drill.verdict).toBe('PASS');
      expect(cwDrained.result.workerDrain!.cleanDrain).toBe(true);
      expect(cwDrained.result.workerDrain!.newClaimsBlocked).toBe(true);
      expect(cwDrained.result.workerDrain!.activeInFlightCount).toBe(0);

      // 4. Multi-account provider_name sharing & other continuity plan provider_key must NOT leak into company_unscoped!
      const company4 = await bootstrapCompany(pool, {
        companyName: 'Billing Scope Isolation Corp',
        capMicroUsd: microUsd(20_000_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rev-4',
      });
      const acct4Primary = await registerProviderAccount(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-acct-p',
        providerName: 'openai',
        accountFingerprint: 'fp-rev4-p',
        credentialRef: 'vault://rev4/p',
      });
      const acct4OtherA = await registerProviderAccount(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-acct-o1',
        providerName: 'anthropic',
        accountFingerprint: 'fp-rev4-o1',
        credentialRef: 'vault://rev4/o1',
      });
      const acct4OtherB = await registerProviderAccount(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-acct-o2',
        providerName: 'anthropic', // two other accounts share provider_name='anthropic'!
        accountFingerprint: 'fp-rev4-o2',
        credentialRef: 'vault://rev4/o2',
      });
      const plan4Primary = await registerContinuityPlan(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-plan-p',
        providerKey: 'plan-primary-key',
        primaryAccountId: acct4Primary.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      await registerContinuityPlan(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-plan-other',
        providerKey: 'plan-backup-key',
        primaryAccountId: acct4OtherA.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      const env4 = await openEnvelope(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-env',
        accountId: company4.budgetAccountId,
        orgId: company4.rootOrgId,
        label: 'rev4-env',
        capMicroUsd: microUsd(10_000_000_000n),
      });
      // Usage attributed to shared provider_name ('anthropic') + other continuity plan's provider_key ('plan-backup-key') + other account UUID (uppercase)
      await settleUsage(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-u-shared-prov',
        envelopeId: env4.result.envelopeId,
        providerAccount: 'anthropic',
        billLine: 'b:shared',
        amountMicroUsd: microUsd(2_500_000_000n),
      });
      await settleUsage(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-u-other-plan',
        envelopeId: env4.result.envelopeId,
        providerAccount: 'plan-backup-key',
        billLine: 'b:other-plan',
        amountMicroUsd: microUsd(1_000_000_000n),
      });
      await settleUsage(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-u-other-uuid',
        envelopeId: env4.result.envelopeId,
        providerAccount: acct4OtherB.result.providerAccountId.toUpperCase(),
        billLine: 'b:other-uuid',
        amountMicroUsd: microUsd(500_000_000n),
      });

      // plan4Primary has 0 usage -> MUST report 0n (primary_account), NOT leak 4_000_000_000n!
      const isolatedBillingDrill = await executeProviderContinuityDrill(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-drill-zero',
        planId: plan4Primary.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'PROVIDER_OUTAGE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 1, attemptSeq: 1, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r4-a',
        targetLeaseRef: 'lease:r4-b',
        sourceManifestRef: 'manifest:r4-a',
        targetManifestRef: 'manifest:r4-b',
      });
      expect(isolatedBillingDrill.result.drill.reconciledBillingMicroUsd).toBe(0n);
      expect(
        (isolatedBillingDrill.result.drill.evidence['billing'] as Record<string, unknown>)[
          'billingScope'
        ],
      ).toBe('primary_account');

      // 5. Cross-operation sibling idempotency replay (ACTIVE -> STOPPED and STOPPED -> ACTIVE) with BigInt revival & IDEMPOTENCY_CONFLICT DENY audit
      await settleUsage(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-u-primary',
        envelopeId: env4.result.envelopeId,
        providerAccount: acct4Primary.result.providerAccountId.toUpperCase(),
        billLine: 'b:primary-upper',
        amountMicroUsd: microUsd(3_333_000_000n),
      });

      const activeFirst = await executeProviderContinuityDrill(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-idem-active-to-stop',
        planId: plan4Primary.result.planId,
        drillKind: 'RATE_LIMIT_429',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        backoffMs: 1_000,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r4-c',
        targetLeaseRef: 'lease:r4-d',
        sourceManifestRef: 'manifest:r4-c',
        targetManifestRef: 'manifest:r4-d',
      });
      expect(activeFirst.operation).toBe('PublishCapability');
      expect(activeFirst.result.drill.reconciledBillingMicroUsd).toBe(3_333_000_000n);

      const stop4 = await stopCompany(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-stop',
        reason: 'Sibling replay test',
      });

      // Replay ACTIVE receipt while STOPPED (under ReconcileFact) -> replayed: true & BigInt preserved!
      const replayWhileStopped = await executeProviderContinuityDrill(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-idem-active-to-stop',
        planId: plan4Primary.result.planId,
        drillKind: 'RATE_LIMIT_429',
        failureCause: 'RATE_LIMIT_429',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        backoffMs: 1_000,
        sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 2, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r4-c',
        targetLeaseRef: 'lease:r4-d',
        sourceManifestRef: 'manifest:r4-c',
        targetManifestRef: 'manifest:r4-d',
      });
      expect(replayWhileStopped.replayed).toBe(true);
      expect(typeof replayWhileStopped.result.drill.reconciledBillingMicroUsd).toBe('bigint');
      expect(replayWhileStopped.result).toEqual(activeFirst.result);

      // Tampered payload while STOPPED -> IDEMPOTENCY_CONFLICT + durable DENY audit (ReconcileFact)
      await expectOpcErrorCode(
        executeProviderContinuityDrill(bus, {
          companyId: company4.companyId,
          actorPrincipalId: company4.founderPrincipalId,
          idempotencyKey: 'rev4-idem-active-to-stop',
          planId: plan4Primary.result.planId,
          drillKind: 'RATE_LIMIT_429',
          failureCause: 'RATE_LIMIT_429',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: false,
          backoffMs: 2_000, // tampered!
          sourceCounters: { stepSeq: 2, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 2, attemptSeq: 2, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:r4-c',
          targetLeaseRef: 'lease:r4-d',
          sourceManifestRef: 'manifest:r4-c',
          targetManifestRef: 'manifest:r4-d',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(
        (await latestDeniedAudit(pool, company4.companyId, 'continuity_drill_record'))?.operation,
      ).toBe('ReconcileFact');

      // Execute new drill while STOPPED (ReconcileFact), rearm, then replay under PublishCapability + tamper check
      const stoppedFirst = await executeProviderContinuityDrill(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-idem-stop-to-active',
        planId: plan4Primary.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r4-e',
        targetLeaseRef: 'lease:r4-f',
        sourceManifestRef: 'manifest:r4-e',
        targetManifestRef: 'manifest:r4-f',
      });
      expect(stoppedFirst.operation).toBe('ReconcileFact');
      expect(stoppedFirst.result.drill.reconciledBillingMicroUsd).toBe(3_333_000_000n);

      const stopAfterDrillRes = await pool.query<{ readonly stop_epoch: string | number }>(
        'SELECT stop_epoch FROM opc.company_guard WHERE company_id = $1',
        [company4.companyId],
      );
      await rearmCompany(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-rearm',
        expectedStopEpoch: Number(stopAfterDrillRes.rows[0]!.stop_epoch),
        approvalRef: 'appr:rev4',
      });
      // Transition continuity plan out of SAFE_STOP back to FULL so PublishCapability is permitted again.
      const recoveredPlan4 = await transitionDegradationTier(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-recover-full',
        planId: plan4Primary.result.planId,
        expectedVersion: stoppedFirst.result.plan.version,
        nextTier: 'FULL',
        triggerReason: 'Recovered from SAFE_STOP before PublishCapability replay check',
      });
      expect(recoveredPlan4.operation).toBe('ReconcileFact');
      expect(recoveredPlan4.result.plan.degradationTier).toBe('FULL');

      const replayAfterRearm = await executeProviderContinuityDrill(bus, {
        companyId: company4.companyId,
        actorPrincipalId: company4.founderPrincipalId,
        idempotencyKey: 'rev4-idem-stop-to-active',
        planId: plan4Primary.result.planId,
        drillKind: 'PROVIDER_DISCONNECT',
        failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
        requestedFailoverMode: 'REBUILD',
        accountSwitchAttempted: false,
        sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
        targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 1 },
        sourceLeaseRef: 'lease:r4-e',
        targetLeaseRef: 'lease:r4-f',
        sourceManifestRef: 'manifest:r4-e',
        targetManifestRef: 'manifest:r4-f',
      });
      expect(replayAfterRearm.replayed).toBe(true);
      expect(typeof replayAfterRearm.result.drill.reconciledBillingMicroUsd).toBe('bigint');
      expect(replayAfterRearm.result).toEqual(stoppedFirst.result);

      await expectOpcErrorCode(
        executeProviderContinuityDrill(bus, {
          companyId: company4.companyId,
          actorPrincipalId: company4.founderPrincipalId,
          idempotencyKey: 'rev4-idem-stop-to-active',
          planId: plan4Primary.result.planId,
          drillKind: 'PROVIDER_DISCONNECT',
          failureCause: 'LEDGER_OR_AUTHZ_FAILURE',
          requestedFailoverMode: 'REBUILD',
          accountSwitchAttempted: true, // tampered!
          sourceCounters: { stepSeq: 3, attemptSeq: 1, budgetLedgerSeq: 1 },
          targetCounters: { stepSeq: 3, attemptSeq: 2, budgetLedgerSeq: 1 },
          sourceLeaseRef: 'lease:r4-e',
          targetLeaseRef: 'lease:r4-f',
          sourceManifestRef: 'manifest:r4-e',
          targetManifestRef: 'manifest:r4-f',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(
        (await latestDeniedAudit(pool, company4.companyId, 'continuity_drill_record'))?.operation,
      ).toBe('PublishCapability');
    });
  });
});
