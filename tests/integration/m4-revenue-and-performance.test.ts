import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS, type CommercialFactKind } from '../../packages/domain/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  markTicketHandoff,
  openEnvelope,
  releaseOrObserveTicket,
  requestGatewaySlot,
  reserveBudget,
  setQuotaPolicy,
  settleUsage,
  stopCompany,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  getPerformanceAttributionView,
  getRevenueFiveStateSummary,
  listCommercialFacts,
  proposeEstimatedRevenue,
  reconcileCommercialFact,
  recordCommercialFact,
} from '../../packages/operations/src/index.js';
import {
  observeOrderRef,
  registerCustomerRef,
} from '../../packages/operations/src/commercial.js';
import {
  OpcError,
  commercialFactId,
  commercialReconciliationId,
  microUsd,
  orderRefId,
  principalId,
  taskId,
  type CompanyId,
  type PrincipalId,
  type TaskId,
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

async function seedTaskRow(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly createdByPrincipalId: PrincipalId;
    readonly status:
      | 'DRAFT'
      | 'READY'
      | 'ACTIVE'
      | 'WAITING_APPROVAL'
      | 'BLOCKED'
      | 'VERIFYING'
      | 'COMPLETED'
      | 'FAILED'
      | 'CANCELLED';
    readonly title: string;
  },
): Promise<TaskId> {
  const id = taskId(randomUUID());
  const orgRes = await pool.query<{ readonly id: string }>(
    'SELECT id FROM opc.organization WHERE company_id = $1 AND parent_org_id IS NULL LIMIT 1',
    [params.companyId],
  );
  const rootOrgId = orgRes.rows[0]?.id ?? null;
  await pool.query(
    `INSERT INTO opc.task (
       company_id, id, org_id, created_by_principal_id, owner_principal_id, title, status
     ) VALUES ($1, $2, $3, $4, $4, $5, $6)`,
    [params.companyId, id, rootOrgId, params.createdByPrincipalId, params.title, params.status],
  );
  return id;
}

describe('M4 Task 4: Five-State Revenue Ledger, Anti-Agent Guard & Read-Only Performance Attribution', () => {
  it('enforces anti-self-reporting (ESTIMATED allowed for agents, all 9 real kinds blocked FORBIDDEN + PG trigger), blocks replay/simulation evidence (DBG-T12), and decouples ReconcileFact from StopCompany', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Revenue Ledger Guard Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rev-guard',
      });
      const bus = new CommandBus(pool);

      // Even if an agent somehow possesses action.reconcile, CommandBus AND PG trigger block authoritative commercial facts
      const salesAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-sales-agent',
        kind: 'agent',
        name: 'Forecast Agent',
        permissions: ['org.request.route', 'view.query', 'action.reconcile'],
      });
      const billingService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-billing-svc',
        kind: 'service',
        name: 'Stripe Webhook Service',
        permissions: ['action.reconcile', 'capability.publish', 'view.query'],
      });

      const cust = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rev-cust-1',
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'cus_rev_1',
        displayName: 'Acme Buyer',
        rightsRef: 'rights:acme',
      });
      const usdOrder = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rev-ord-usd',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'ord_usd_1',
        currency: 'USD',
        currencyExponent: 2,
      });

      // 1) Agent CAN propose ESTIMATED revenue via RouteOrgRequest
      const est1 = await proposeEstimatedRevenue(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: salesAgent.result.principalId,
        idempotencyKey: 'est-agent-1',
        provider: 'internal',
        providerAccount: 'pipeline',
        eventKey: 'deal-est-001',
        amountMinor: 250_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: usdOrder.result.orderId,
        evidenceRef: 'crm:deal-001',
        occurredAtIso: '2026-12-01T10:00:00Z',
      });
      expect(est1.replayed).toBe(false);
      expect(est1.result.duplicate).toBe(false);
      expect(est1.result.fact.kind).toBe('ESTIMATED');
      expect(est1.result.fact.amountMinor).toBe(250_000n);
      expect(est1.result.fact.recordedByPrincipalId).toBe(salesAgent.result.principalId);

      // Idempotent CommandBus replay preserves BigInt amountMinor!
      const est1BusReplay = await proposeEstimatedRevenue(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: salesAgent.result.principalId,
        idempotencyKey: 'est-agent-1',
        provider: 'internal',
        providerAccount: 'pipeline',
        eventKey: 'deal-est-001',
        amountMinor: 250_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: usdOrder.result.orderId,
        evidenceRef: 'crm:deal-001',
        occurredAtIso: '2026-12-01T10:00:00Z',
      });
      expect(est1BusReplay.replayed).toBe(true);
      expect(est1BusReplay.result.fact.amountMinor).toBe(250_000n);

      // Duplicate (provider, providerAccount, eventKey) with new idempotencyKey returns duplicate: true
      const est1DupEvent = await proposeEstimatedRevenue(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: salesAgent.result.principalId,
        idempotencyKey: 'est-agent-1-dup-evt',
        provider: 'internal',
        providerAccount: 'pipeline',
        eventKey: 'deal-est-001',
        amountMinor: 250_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: usdOrder.result.orderId,
        evidenceRef: 'crm:deal-001',
        occurredAtIso: '2026-12-01T10:00:00Z',
      });
      expect(est1DupEvent.result.duplicate).toBe(true);
      expect(est1DupEvent.result.fact.factId).toBe(est1.result.fact.factId);

      // Conflicting payload on same eventKey throws IDEMPOTENCY_CONFLICT + DENY audit
      const denyBeforeEstConflict = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        proposeEstimatedRevenue(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: salesAgent.result.principalId,
          idempotencyKey: 'est-agent-1-conflict',
          provider: 'internal',
          providerAccount: 'pipeline',
          eventKey: 'deal-est-001',
          amountMinor: 300_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: usdOrder.result.orderId,
          evidenceRef: 'crm:deal-001',
          occurredAtIso: '2026-12-01T10:00:00Z',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeEstConflict);

      // Runtime kind injection on proposeEstimatedRevenue is blocked FORBIDDEN + DENY audit
      const denyBeforeInject = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        proposeEstimatedRevenue(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: salesAgent.result.principalId,
          idempotencyKey: 'est-inject-kind',
          provider: 'internal',
          providerAccount: 'pipeline',
          eventKey: 'deal-est-inject',
          amountMinor: 100n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'crm:inject',
          occurredAtIso: '2026-12-01T10:00:00Z',
          kind: 'REVENUE',
        } as unknown as Parameters<typeof proposeEstimatedRevenue>[1]),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeInject);

      // Summary shows ONLY estimatedMinor; contracted/settled/received/availableCash remain 0n!
      const estOnlySummary = await getRevenueFiveStateSummary(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: salesAgent.result.principalId,
      });
      expect(estOnlySummary.result.currencies).toHaveLength(1);
      expect(estOnlySummary.result.currencies[0]).toEqual({
        currency: 'USD',
        currencyExponent: 2,
        estimatedMinor: 250_000n,
        contractedMinor: 0n,
        settledMinor: 0n,
        receivedMinor: 0n,
        availableCashMinor: 0n,
        cashOutMinor: 0n,
        refundMinor: 0n,
        costMinor: 0n,
        receivableMinor: 0n,
        payableMinor: 0n,
        netContributionMinor: 0n,
        factCount: 1,
      });

      // 2) Agent attempting recordCommercialFact for ANY of the 9 authoritative kinds is blocked FORBIDDEN + DENY audit
      const seedOrderFact = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: billingService.result.principalId,
        idempotencyKey: 'svc-ord-seed',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_ord_seed',
        kind: 'ORDER',
        amountMinor: 100_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: usdOrder.result.orderId,
        evidenceRef: 'stripe:ch_seed',
        occurredAtIso: '2026-12-01T10:05:00Z',
      });

      for (const forbiddenKind of AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS) {
        const denyBefore = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          recordCommercialFact(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: salesAgent.result.principalId,
            idempotencyKey: `agent-forbid-${forbiddenKind}`,
            provider: 'stripe',
            providerAccount: 'acct_live',
            eventKey: `evt-agent-bad-${forbiddenKind}`,
            kind: forbiddenKind,
            amountMinor: 10_000n,
            currency: 'USD',
            currencyExponent: 2,
            orderId: usdOrder.result.orderId,
            ...(forbiddenKind === 'CORRECTION'
              ? { correctsId: seedOrderFact.result.fact.factId, targetKind: 'ORDER' as const }
              : {}),
            evidenceRef: 'agent:self-claim',
            occurredAtIso: '2026-12-01T10:10:00Z',
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBefore);
      }

      // Calling recordCommercialFact with kind='ESTIMATED' directs callers to proposeEstimatedRevenue
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'rec-est-reject',
          provider: 'internal',
          providerAccount: 'pipeline',
          eventKey: 'evt_est_wrong_cmd',
          kind: 'ESTIMATED' as CommercialFactKind,
          amountMinor: 1_000n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'pipeline:est',
        }),
        'VALIDATION_ERROR',
      );

      // 3) Replay / simulation evidence refs rejected FORBIDDEN + durable DENY audit (DBG-T12)
      for (const badRef of ['replay:run-1', '  Simulation:sim-42', '\tREPLAY:eval-9']) {
        const denyBefore = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          recordCommercialFact(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: `bad-ev-${badRef}`,
            provider: 'stripe',
            providerAccount: 'acct_live',
            eventKey: `evt-bad-ev-${badRef}`,
            kind: 'REVENUE',
            amountMinor: 50_000n,
            currency: 'USD',
            currencyExponent: 2,
            evidenceRef: badRef,
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBefore);
      }

      // 4) Validation errors: non-BigInt, negative non-CORRECTION, bad currency, bad exponent, order currency mismatch
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'bad-num',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt-bad-num',
          kind: 'REVENUE',
          amountMinor: 100 as unknown as bigint,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'stripe:bad-num',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'bad-neg',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt-bad-neg',
          kind: 'REVENUE',
          amountMinor: -1n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'stripe:bad-neg',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'bad-ord-cur',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt-bad-ord-cur',
          kind: 'REVENUE',
          amountMinor: 1_000n,
          currency: 'EUR',
          currencyExponent: 2,
          orderId: usdOrder.result.orderId,
          evidenceRef: 'stripe:bad-ord-cur',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'bad-ord-exp',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt-bad-ord-exp',
          kind: 'REVENUE',
          amountMinor: 1_000n,
          currency: 'USD',
          currencyExponent: 6,
          orderId: usdOrder.result.orderId,
          evidenceRef: 'stripe:bad-ord-exp',
        }),
        'VALIDATION_ERROR',
      );

      // 5) StopCompany decouples ReconcileFact from stop (G22, PROD-11) while blocking RouteOrgRequest
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-rev-check',
        reason: 'Verify post-stop revenue reconciliation',
      });
      await expectOpcErrorCode(
        proposeEstimatedRevenue(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: salesAgent.result.principalId,
          idempotencyKey: 'est-while-stopped',
          provider: 'internal',
          providerAccount: 'pipeline',
          eventKey: 'est-stopped-fail',
          amountMinor: 5_000n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'crm:stopped',
        }),
        'COMPANY_STOPPED',
      );

      const postStopRev = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: billingService.result.principalId,
        idempotencyKey: 'rev-post-stop',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_rev_post_stop',
        kind: 'REVENUE',
        amountMinor: 100_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: usdOrder.result.orderId,
        evidenceRef: 'stripe:inv_post_stop',
        occurredAtIso: '2026-12-01T11:00:00Z',
      });
      expect(postStopRev.result.fact.kind).toBe('REVENUE');
      expect(postStopRev.result.fact.amountMinor).toBe(100_000n);

      const postStopRec = await reconcileCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rec-post-stop',
        factId: postStopRev.result.fact.factId,
        status: 'MATCHED',
        evidenceRef: 'bank:stmt-post-stop',
      });
      expect(postStopRec.result.status).toBe('MATCHED');
      expect(postStopRec.result.version).toBe(1);
    });
  });

  it('enforces idempotent deduplication, correction chain parity + cumulative floor >= 0n, refund bounds, not_producer SoD on reconcileCommercialFact, and multi-currency 5-stage separation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Multi-Currency Ledger Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-multi-cur',
      });
      const bus = new CommandBus(pool);

      const financeService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-fin-svc',
        kind: 'service',
        name: 'Finance Ingestion Service',
        permissions: ['action.reconcile', 'capability.publish', 'view.query'],
      });
      const auditor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-auditor',
        kind: 'human',
        name: 'Independent Auditor',
        permissions: ['action.reconcile', 'view.query'],
      });
      const agentReader = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-agent-reader',
        kind: 'agent',
        name: 'Agent Reader',
        permissions: ['org.request.route', 'view.query', 'action.reconcile'],
      });

      const cust = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mc-cust',
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'cus_mc',
        displayName: 'Global Customer',
        rightsRef: 'rights:global',
      });
      const ordUsd = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mc-ord-usd',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'ord_mc_usd',
        currency: 'USD',
        currencyExponent: 2,
      });
      const ordUsdOther = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mc-ord-usd-2',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'ord_mc_usd_2',
        currency: 'USD',
        currencyExponent: 2,
      });
      const ordEur = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mc-ord-eur',
        customerId: cust.result.customerId,
        provider: 'adyen',
        providerAccount: 'acct_eu',
        externalKey: 'ord_mc_eur',
        currency: 'EUR',
        currencyExponent: 2,
      });

      // Record full 5-stage USD facts
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-ord',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_usd_ord',
        kind: 'ORDER',
        amountMinor: 120_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:ord_1',
        occurredAtIso: '2026-12-01T09:00:00Z',
      });
      const usdRev = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-rev',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_usd_rev',
        kind: 'REVENUE',
        amountMinor: 100_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:inv_1',
        occurredAtIso: '2026-12-01T10:00:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-cashin',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_usd_cashin',
        kind: 'CASH_IN',
        amountMinor: 90_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:payout_1',
        occurredAtIso: '2026-12-01T11:00:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-cashout',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_usd_cashout',
        kind: 'CASH_OUT',
        amountMinor: 5_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:fee_1',
        occurredAtIso: '2026-12-01T11:30:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-cost',
        provider: 'aws',
        providerAccount: 'aws_prod',
        eventKey: 'evt_aws_cost',
        kind: 'COST',
        amountMinor: 15_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'aws:bill_dec',
        occurredAtIso: '2026-12-01T12:00:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-rec',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_usd_rec',
        kind: 'RECEIVABLE',
        amountMinor: 10_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:ar_1',
        occurredAtIso: '2026-12-01T12:15:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'usd-pay',
        provider: 'aws',
        providerAccount: 'aws_prod',
        eventKey: 'evt_usd_pay',
        kind: 'PAYABLE',
        amountMinor: 3_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'aws:ap_1',
        occurredAtIso: '2026-12-01T12:30:00Z',
      });

      // Duplicate (provider, providerAccount, eventKey) with matching payload returns duplicate: true
      const usdRevDup = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'usd-rev-dup-webhook',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_usd_rev',
        kind: 'REVENUE',
        amountMinor: 100_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:inv_1',
        occurredAtIso: '2026-12-01T10:00:00Z',
      });
      expect(usdRevDup.result.duplicate).toBe(true);
      expect(usdRevDup.result.fact.factId).toBe(usdRev.result.fact.factId);

      // Conflicting payload on same (provider, providerAccount, eventKey) throws IDEMPOTENCY_CONFLICT + DENY audit
      const denyBeforeDupConflict = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'usd-rev-conflict',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt_usd_rev',
          kind: 'REVENUE',
          amountMinor: 99_999n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ordUsd.result.orderId,
          evidenceRef: 'stripe:inv_1',
          occurredAtIso: '2026-12-01T10:00:00Z',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeDupConflict);

      // Correction validation: provider/account/currency/exponent/orderId/targetKind mismatches fail VALIDATION_ERROR
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'corr-bad-prov',
          provider: 'adyen',
          providerAccount: 'acct_live',
          eventKey: 'evt_corr_bad_prov',
          kind: 'CORRECTION',
          amountMinor: -1_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ordUsd.result.orderId,
          correctsId: usdRev.result.fact.factId,
          targetKind: 'REVENUE',
          evidenceRef: 'stripe:cm_bad_prov',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'corr-bad-cur',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt_corr_bad_cur',
          kind: 'CORRECTION',
          amountMinor: -1_000n,
          currency: 'EUR',
          currencyExponent: 2,
          orderId: ordUsd.result.orderId,
          correctsId: usdRev.result.fact.factId,
          targetKind: 'REVENUE',
          evidenceRef: 'stripe:cm_bad_cur',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'corr-bad-ord',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt_corr_bad_ord',
          kind: 'CORRECTION',
          amountMinor: -1_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ordUsdOther.result.orderId,
          correctsId: usdRev.result.fact.factId,
          targetKind: 'REVENUE',
          evidenceRef: 'stripe:cm_bad_ord',
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'corr-bad-stage',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt_corr_bad_stage',
          kind: 'CORRECTION',
          amountMinor: -1_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ordUsd.result.orderId,
          correctsId: usdRev.result.fact.factId,
          targetKind: 'CASH_IN',
          evidenceRef: 'stripe:cm_bad_stage',
        }),
        'VALIDATION_ERROR',
      );

      // Chained corrections (auto-deriving orderId & targetKind when omitted) + cumulative floor >= 0n
      const corr1 = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'corr-1',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_corr_1',
        kind: 'CORRECTION',
        amountMinor: -30_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: usdRev.result.fact.factId,
        evidenceRef: 'stripe:cm_1',
        occurredAtIso: '2026-12-01T13:00:00Z',
      });
      expect(corr1.result.fact.orderId).toBe(ordUsd.result.orderId);
      expect(corr1.result.fact.targetKind).toBe('REVENUE');

      const corr2 = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'corr-2',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_corr_2',
        kind: 'CORRECTION',
        amountMinor: 10_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: corr1.result.fact.factId,
        evidenceRef: 'stripe:cm_2',
        occurredAtIso: '2026-12-01T13:30:00Z',
      });
      expect(corr2.result.fact.targetKind).toBe('REVENUE');

      // Net chain is now 100_000 - 30_000 + 10_000 = 80_000n.
      // Sibling correction directly on usdRev (-20_000n) leaves 60_000n; then subtracting 60_001n MUST fail cumulative floor!
      const corrSibling = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'corr-sibling',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_corr_sibling',
        kind: 'CORRECTION',
        amountMinor: -20_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: usdRev.result.fact.factId,
        evidenceRef: 'stripe:cm_sibling',
        occurredAtIso: '2026-12-01T13:45:00Z',
      });
      expect(corrSibling.result.fact.amountMinor).toBe(-20_000n);

      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'corr-below-zero',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt_corr_below_zero',
          kind: 'CORRECTION',
          amountMinor: -60_001n,
          currency: 'USD',
          currencyExponent: 2,
          correctsId: corr2.result.fact.factId,
          evidenceRef: 'stripe:cm_below_zero',
        }),
        'VALIDATION_ERROR',
      );

      // Exact zero-floor correction (-60_000n) succeeds, and idempotent retry of the exact eventKey succeeds cleanly!
      const corrZero = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'corr-to-zero',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_corr_to_zero',
        kind: 'CORRECTION',
        amountMinor: -60_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: corr2.result.fact.factId,
        evidenceRef: 'stripe:cm_to_zero',
        occurredAtIso: '2026-12-01T13:50:00Z',
      });
      expect(corrZero.result.fact.amountMinor).toBe(-60_000n);

      const corrZeroDup = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'corr-to-zero-retry',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_corr_to_zero',
        kind: 'CORRECTION',
        amountMinor: -60_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: corr2.result.fact.factId,
        evidenceRef: 'stripe:cm_to_zero',
        occurredAtIso: '2026-12-01T13:50:00Z',
      });
      expect(corrZeroDup.result.duplicate).toBe(true);
      expect(corrZeroDup.result.fact.factId).toBe(corrZero.result.fact.factId);

      // Reverse corrZero (+60_000n) and corrSibling (+20_000n) so remaining settled USD revenue is 80_000n for downstream summary assertions
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'corr-restore',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_corr_restore',
        kind: 'CORRECTION',
        amountMinor: 80_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: corrZero.result.fact.factId,
        evidenceRef: 'stripe:cm_restore',
        occurredAtIso: '2026-12-01T13:55:00Z',
      });

      // REFUND handling: enforceOrderRefundBound rejects over-refund while default external refund succeeds cleanly
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'refund-over-bound',
          provider: 'stripe',
          providerAccount: 'acct_live',
          eventKey: 'evt_refund_over',
          kind: 'REFUND',
          amountMinor: 95_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ordUsd.result.orderId,
          evidenceRef: 'stripe:re_over',
          enforceOrderRefundBound: true,
        }),
        'VALIDATION_ERROR',
      );
      const refundFact = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'refund-valid',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_refund_valid',
        kind: 'REFUND',
        amountMinor: 10_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:re_1',
        occurredAtIso: '2026-12-01T14:00:00Z',
        enforceOrderRefundBound: true,
      });
      // Retrying exact refund eventKey returns duplicate: true even when enforceOrderRefundBound: true!
      const refundDup = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'refund-valid-dup',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_refund_valid',
        kind: 'REFUND',
        amountMinor: 10_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordUsd.result.orderId,
        evidenceRef: 'stripe:re_1',
        occurredAtIso: '2026-12-01T14:00:00Z',
        enforceOrderRefundBound: true,
      });
      expect(refundDup.result.duplicate).toBe(true);
      expect(refundDup.result.fact.factId).toBe(refundFact.result.fact.factId);

      // Legitimate pre-settlement external refund without order settled revenue succeeds when enforceOrderRefundBound is omitted
      const preSettlementOrder = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'mc-ord-pre',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_live',
        externalKey: 'ord_pre_refund',
        currency: 'EUR',
        currencyExponent: 2,
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'eur-early-refund',
        provider: 'adyen',
        providerAccount: 'acct_eu',
        eventKey: 'evt_eur_early_refund',
        kind: 'REFUND',
        amountMinor: 2_000n,
        currency: 'EUR',
        currencyExponent: 2,
        orderId: preSettlementOrder.result.orderId,
        evidenceRef: 'adyen:early_refund',
        occurredAtIso: '2026-12-01T14:10:00Z',
      });

      // Add EUR REVENUE & CASH_IN and USD micro-exponent (exp=6) ESTIMATED fact
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'eur-rev',
        provider: 'adyen',
        providerAccount: 'acct_eu',
        eventKey: 'evt_eur_rev',
        kind: 'REVENUE',
        amountMinor: 50_000n,
        currency: 'EUR',
        currencyExponent: 2,
        orderId: ordEur.result.orderId,
        evidenceRef: 'adyen:inv_eu_1',
        occurredAtIso: '2026-12-01T15:00:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        idempotencyKey: 'eur-cashin',
        provider: 'adyen',
        providerAccount: 'acct_eu',
        eventKey: 'evt_eur_cashin',
        kind: 'CASH_IN',
        amountMinor: 40_000n,
        currency: 'EUR',
        currencyExponent: 2,
        orderId: ordEur.result.orderId,
        evidenceRef: 'adyen:payout_eu_1',
        occurredAtIso: '2026-12-01T15:30:00Z',
      });
      await proposeEstimatedRevenue(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentReader.result.principalId,
        idempotencyKey: 'est-usd6',
        provider: 'internal',
        providerAccount: 'forecast',
        eventKey: 'evt_est_usd6',
        amountMinor: 5_000_000n,
        currency: 'USD',
        currencyExponent: 6,
        evidenceRef: 'forecast:usd6',
        occurredAtIso: '2026-12-01T16:00:00Z',
      });

      // ReconcileCommercialFact SoD: recorder CANNOT reconcile own fact, agent CANNOT reconcile, independent auditor CAN!
      const denyBeforeSod = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        reconcileCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeService.result.principalId,
          idempotencyKey: 'rec-self-fail',
          factId: usdRev.result.fact.factId,
          status: 'MATCHED',
          evidenceRef: 'rec:self',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(denyBeforeSod);

      await expectOpcErrorCode(
        reconcileCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agentReader.result.principalId,
          idempotencyKey: 'rec-agent-fail',
          factId: usdRev.result.fact.factId,
          status: 'MATCHED',
          evidenceRef: 'rec:agent',
        }),
        'FORBIDDEN',
      );

      const rec1 = await reconcileCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: auditor.result.principalId,
        idempotencyKey: 'rec-v1',
        factId: usdRev.result.fact.factId,
        status: 'DISPUTED',
        evidenceRef: 'bank:mismatch-1',
      });
      const rec2 = await reconcileCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rec-v2',
        factId: usdRev.result.fact.factId,
        status: 'MATCHED',
        evidenceRef: 'bank:matched-2',
      });
      expect(rec1.result.version).toBe(1);
      expect(rec2.result.version).toBe(2);
      expect(rec2.result.recordedByPrincipalId).toBe(financeService.result.principalId);

      // Summary rejects mixed-currency collapse without FX!
      await expectOpcErrorCode(
        getRevenueFiveStateSummary(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          requireSingleCurrency: true,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        getRevenueFiveStateSummary(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          currency: 'USD',
        }),
        'VALIDATION_ERROR',
      );

      const fullSummary = await getRevenueFiveStateSummary(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(fullSummary.result.currencies.map((c) => [c.currency, c.currencyExponent])).toEqual([
        ['EUR', 2],
        ['USD', 2],
        ['USD', 6],
      ]);
      const eurBucket = fullSummary.result.currencies[0]!;
      expect(eurBucket.settledMinor).toBe(50_000n);
      expect(eurBucket.receivedMinor).toBe(40_000n);
      expect(eurBucket.refundMinor).toBe(2_000n);
      expect(eurBucket.availableCashMinor).toBe(38_000n);

      const usd2Bucket = fullSummary.result.currencies[1]!;
      expect(usd2Bucket.estimatedMinor).toBe(0n);
      expect(usd2Bucket.contractedMinor).toBe(120_000n);
      expect(usd2Bucket.settledMinor).toBe(80_000n); // 100k - 30k + 10k
      expect(usd2Bucket.receivedMinor).toBe(90_000n);
      expect(usd2Bucket.cashOutMinor).toBe(5_000n);
      expect(usd2Bucket.refundMinor).toBe(10_000n);
      expect(usd2Bucket.availableCashMinor).toBe(75_000n); // 90k - 5k - 10k
      expect(usd2Bucket.costMinor).toBe(15_000n);
      expect(usd2Bucket.receivableMinor).toBe(10_000n);
      expect(usd2Bucket.payableMinor).toBe(3_000n);
      expect(usd2Bucket.netContributionMinor).toBe(55_000n); // 80k - 10k - 15k

      const usd6Bucket = fullSummary.result.currencies[2]!;
      expect(usd6Bucket.estimatedMinor).toBe(5_000_000n);
      expect(usd6Bucket.settledMinor).toBe(0n);

      expect(fullSummary.result.reconciliationCounts.matched).toBe(1);
      expect(fullSummary.result.reconciliationCounts.disputed).toBe(0);

      // filterToCurrency: true isolates USD buckets
      const usdFiltered = await getRevenueFiveStateSummary(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        currency: 'USD',
        filterToCurrency: true,
      });
      expect(usdFiltered.result.currencies.map((c) => c.currency)).toEqual(['USD', 'USD']);

      // listCommercialFacts filters, includes latest reconciliation, and validates limit
      const listedRev = await listCommercialFacts(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentReader.result.principalId,
        kind: 'REVENUE',
        currency: 'USD',
      });
      expect(listedRev.result).toHaveLength(1);
      expect(listedRev.result[0]?.factId).toBe(usdRev.result.fact.factId);
      expect(listedRev.result[0]?.reconciliationStatus).toBe('MATCHED');
      expect(listedRev.result[0]?.latestReconciliation?.version).toBe(2);

      for (const badLimit of [0, -5, 1001]) {
        await expectOpcErrorCode(
          listCommercialFacts(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            limit: badLimit,
          }),
          'VALIDATION_ERROR',
        );
      }
    });
  });

  it('computes 100% read-only Performance Attribution (zero DB writes, exact signed cost allocation + suspense, provisional cohorts, and unclamped >100% slot utilization with UNKNOWN slots) (PERF-01, PERF-02)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Attribution Analytics Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: {
          maxAgents: 10,
          maxRequests: 3,
          maxQueued: 20,
          maxWaitMs: 5_000,
        },
        idempotencyKey: 'boot-attr-1',
      });
      const bus = new CommandBus(pool);

      const agentWorker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-attr-worker',
        kind: 'agent',
        name: 'Attr Worker',
        permissions: ['org.request.route', 'view.query'],
      });

      const rootEnv = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-env-1',
        accountId: seeded.budgetAccountId,
        label: 'Attribution Ops Envelope',
        capMicroUsd: microUsd(2_000_000n),
      });

      // Seed frozen cohort tasks: 1 COMPLETED, 1 FAILED, 1 CANCELLED, 1 ACTIVE (-> PENDING), 1 UNKNOWN via action_intent, 1 missing (-> NOT_STARTED)
      const tCompleted = await seedTaskRow(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        status: 'COMPLETED',
        title: 'Task Completed',
      });
      const tFailed = await seedTaskRow(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        status: 'FAILED',
        title: 'Task Failed',
      });
      const tCancelled = await seedTaskRow(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        status: 'CANCELLED',
        title: 'Task Cancelled',
      });
      const tActive = await seedTaskRow(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        status: 'ACTIVE',
        title: 'Task Active',
      });
      const tUnknown = await seedTaskRow(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        status: 'BLOCKED',
        title: 'Task Unknown Action',
      });
      const stepUnknownId = randomUUID();
      const runUnknownId = randomUUID();
      await pool.query(
        `INSERT INTO opc.step (company_id, id, task_id, step_key, title)
         VALUES ($1, $2, $3, 'step-1', 'Unknown Step')`,
        [seeded.companyId, stepUnknownId, tUnknown],
      );
      await pool.query(
        `INSERT INTO opc.run (company_id, id, task_id, step_id, worker_principal_id, status)
         VALUES ($1, $2, $3, $4, $5, 'RUNNING')`,
        [seeded.companyId, runUnknownId, tUnknown, stepUnknownId, agentWorker.result.principalId],
      );
      await pool.query(
        `INSERT INTO opc.action_intent (
           company_id, id, task_id, step_id, run_id, requester_principal_id,
           capability_ref, business_key, params_hash, status
         ) VALUES ($1, $2, $3, $4, $5, $6, 'tool.webhook', 'bk-unk', $7, 'UNKNOWN')`,
        [
          seeded.companyId,
          randomUUID(),
          tUnknown,
          stepUnknownId,
          runUnknownId,
          agentWorker.result.principalId,
          sha256Hex('bk-unk'),
        ],
      );
      const tMissing = taskId(randomUUID());

      // Reserve + settle usage entries against tCompleted and tFailed + reserve an unresolved HELD amount on tActive
      const resCompleted = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-res-comp',
        envelopeId: rootEnv.result.envelopeId,
        taskId: tCompleted,
        amountMicroUsd: microUsd(4_000n),
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-use-1',
        envelopeId: rootEnv.result.envelopeId,
        reservationId: resCompleted.result.reservationId,
        providerAccount: 'openai:prod',
        billLine: 'line-1',
        amountMicroUsd: microUsd(4_000n),
        taskId: tCompleted,
      });
      const resFailed = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-res-fail',
        envelopeId: rootEnv.result.envelopeId,
        taskId: tFailed,
        amountMicroUsd: microUsd(2_000n),
      });
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-use-2',
        envelopeId: rootEnv.result.envelopeId,
        reservationId: resFailed.result.reservationId,
        providerAccount: 'openai:prod',
        billLine: 'line-2',
        amountMicroUsd: microUsd(2_000n),
        taskId: tFailed,
      });
      await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-res-active',
        envelopeId: rootEnv.result.envelopeId,
        taskId: tActive,
        amountMicroUsd: microUsd(1_000n),
      });

      // Record commercial facts (USD exp 2) + ESTIMATED + RECEIVABLE + PAYABLE
      await proposeEstimatedRevenue(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentWorker.result.principalId,
        idempotencyKey: 'attr-est',
        provider: 'internal',
        providerAccount: 'forecast',
        eventKey: 'evt_attr_est',
        amountMinor: 500_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'forecast:attr',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-rev',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_attr_rev',
        kind: 'REVENUE',
        amountMinor: 100_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'stripe:inv_attr',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-refund',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_attr_ref',
        kind: 'REFUND',
        amountMinor: 5_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'stripe:ref_attr',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-cost',
        provider: 'aws',
        providerAccount: 'aws_prod',
        eventKey: 'evt_attr_cost',
        kind: 'COST',
        amountMinor: 12_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'aws:attr',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-ar',
        provider: 'stripe',
        providerAccount: 'acct_live',
        eventKey: 'evt_attr_ar',
        kind: 'RECEIVABLE',
        amountMinor: 25_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'stripe:ar_attr',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'attr-ap',
        provider: 'aws',
        providerAccount: 'aws_prod',
        eventKey: 'evt_attr_ap',
        kind: 'PAYABLE',
        amountMinor: 8_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'aws:ap_attr',
      });

      // Create 3 live gateway request tickets (2 RESERVED + 1 UNKNOWN), then shrink maxRequests from 3 -> 2 (>100% overCapacity!)
      const ticket1 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentWorker.result.principalId,
        idempotencyKey: 'tkt-1',
        requestKind: 'llm.chat',
        requestKey: 'rk-1',
      });
      const ticket2 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentWorker.result.principalId,
        idempotencyKey: 'tkt-2',
        requestKind: 'llm.chat',
        requestKey: 'rk-2',
      });
      const ticket3 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentWorker.result.principalId,
        idempotencyKey: 'tkt-3',
        requestKind: 'llm.chat',
        requestKey: 'rk-3',
      });
      expect(ticket1.result.state).toBe('RESERVED');
      expect(ticket2.result.state).toBe('RESERVED');
      expect(ticket3.result.state).toBe('RESERVED');
      // Move ticket3 to HANDOFF_MARKED -> UNKNOWN
      await markTicketHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentWorker.result.principalId,
        idempotencyKey: 'tkt-3-handoff',
        ticketId: ticket3.result.ticketId,
      });
      await releaseOrObserveTicket(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'tkt-3-unk',
        ticketId: ticket3.result.ticketId,
        outcome: 'UNKNOWN',
        evidenceRef: 'gw:timeout',
      });
      await setQuotaPolicy(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'shrink-quota',
        expectedVersion: 1,
        maxAgents: 10,
        maxRequests: 2,
        maxQueued: 20,
        maxWaitMs: 5_000,
      });

      // Capture DB state snapshot BEFORE calling getPerformanceAttributionView
      const beforeGuard = await pool.query<{ readonly event_seq: string }>(
        'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
        [seeded.companyId],
      );
      const beforeOutboxCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
        [seeded.companyId],
      );
      const beforeReceiptCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
        [seeded.companyId],
      );
      const beforeGrantsCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      const beforeEnvelope = await pool.query<{ readonly free: string; readonly actual: string }>(
        'SELECT free::text, actual::text FROM opc.envelope WHERE id = $1',
        [rootEnv.result.envelopeId],
      );

      // 1) Read-only attribution with signed negative allocation, frozenTaskCohort, and live slot utilization
      const attr = await getPerformanceAttributionView(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agentWorker.result.principalId,
        costToAllocateMinor: -10n,
        allocationWeights: [
          { consumerId: 'prod-b', weight: 1n },
          { consumerId: 'prod-a', weight: 1n },
          { consumerId: 'prod-c', weight: 1n },
        ],
        frozenTaskCohort: {
          expectedTaskIds: [tCompleted, tFailed, tCancelled, tActive, tUnknown, tMissing],
        },
        humanMinutes: 45,
      });

      expect(attr.result.readOnly).toBe(true);
      expect(attr.result.canMutateAuthority).toBe(false);

      // Signed integer allocation conserves -10n exactly (-4n, -3n, -3n)
      expect(attr.result.costAllocation.suspenseMinor).toBe(0n);
      expect(attr.result.costAllocation.allocations).toEqual([
        { consumerId: 'prod-a', weight: 1n, allocatedMinor: -4n },
        { consumerId: 'prod-b', weight: 1n, allocatedMinor: -3n },
        { consumerId: 'prod-c', weight: 1n, allocatedMinor: -3n },
      ]);

      // Frozen cohort resolves all 6 task outcomes + usage_entry + unresolved reservation -> provisional: true!
      expect(attr.result.frozenCohort).toEqual({
        totalExpected: 6,
        acceptedCount: 1,
        failedCount: 1,
        cancelledCount: 1,
        pendingCount: 1,
        unknownCount: 1,
        notStartedCount: 1,
        acceptanceRateBps: 1666n, // 1 * 10_000n / 6n
        totalCostIds: 3, // 2 usage entries + 1 unresolved HELD reservation
        resolvedCostCount: 2,
        unresolvedCostCount: 1,
        netCostMinor: 6_000n,
        costPerAcceptedMinor: 6_000n,
        provisional: true,
      });

      // Live slot utilization keeps UNKNOWN occupied and preserves > 100% (3/2 = 150% = 15_000n bps) un-clamped!
      expect(attr.result.slotUtilization.overCapacity).toBe(true);
      expect(attr.result.slotUtilization.utilizationBps).toBe(15_000n);
      expect(attr.result.slotUtilization.unknownSlotMs).toBeGreaterThan(0n);

      // P&L & usage_entry separately disclosed (zero double count!)
      expect(attr.result.usageEntryCost).toEqual({
        currency: 'USD',
        currencyExponent: 6,
        confirmedCostMicroUsd: 6_000n,
        entryCount: 2,
        correctionEntryCount: 0,
        separatelyDisclosedNoDoubleCount: true,
      });
      expect(attr.result.pnlByCurrency).toEqual([
        {
          currency: 'USD',
          currencyExponent: 2,
          estimatedProjectedMinor: 500_000n,
          contractedMinor: 0n,
          verifiedSettledRevenueMinor: 100_000n,
          refundMinor: 5_000n,
          receivedCashInMinor: 0n,
          cashOutMinor: 0n,
          availableCashMinor: -5_000n,
          directCommercialCostMinor: 12_000n,
          unsettledReceivableMinor: 25_000n,
          unsettledPayableMinor: 8_000n,
          netContributionMinor: 83_000n, // 100_000 - 5_000 - 12_000
        },
      ]);
      expect(attr.result.humanMinutes.callerSuppliedHumanMinutes).toBe(45);
      expect(attr.result.humanMinutes.totalHumanMinutes).toBe(45);

      // 2) Unattributable costs (empty weights) route 100% to explicit suspenseMinor (zero fake equal split!)
      const suspenseAttr = await getPerformanceAttributionView(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        sharedCostMinor: 25_000n,
        allocationWeights: [],
        slotWindow: {
          windowStartMs: 0,
          windowEndMs: 1_000,
          segments: [
            { startMs: 0, endMs: 500, capacity: 4, occupied: 2, unknown: 1 },
            { startMs: 500, endMs: 1_000, capacity: 2, occupied: 2, unknown: 1 },
          ],
        },
      });
      expect(suspenseAttr.result.costAllocation.allocations).toEqual([]);
      expect(suspenseAttr.result.costAllocation.suspenseMinor).toBe(25_000n);
      expect(suspenseAttr.result.sharedCostMinor).toBe(25_000n);
      // (500*3 + 500*3) * 10_000 / (500*4 + 500*2) = 3000 * 10_000 / 3000 = 10_000n; capacity=2 occupied=3 segment preserved!
      expect(suspenseAttr.result.slotUtilization.utilizationBps).toBe(10_000n);
      expect(suspenseAttr.result.slotUtilization.unknownSlotMs).toBe(1_000n);

      // 3) Windowed slot reconstruction without explicit segments + non-provisional zero-accepted cohort (costPerAcceptedMinor === null)
      const nowMs = Date.now();
      const nonProvAttr = await getPerformanceAttributionView(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        frozenTaskCohort: {
          expectedTaskIds: [tFailed, tCancelled],
        },
        slotWindow: {
          windowStartMs: nowMs - 10_000,
          windowEndMs: nowMs + 10_000,
        },
      });
      expect(nonProvAttr.result.frozenCohort.provisional).toBe(false);
      expect(nonProvAttr.result.frozenCohort.costPerAcceptedMinor).toBeNull();
      expect(nonProvAttr.result.frozenCohort.acceptedCount).toBe(0);
      expect(nonProvAttr.result.frozenCohort.netCostMinor).toBe(2_000n);
      expect(nonProvAttr.result.slotUtilization.unknownSlotMs).toBeGreaterThan(0n);
      expect(nonProvAttr.result.slotUtilization.windowDurationMs).toBe(20_000n);

      // Verify ZERO DB mutations after both attribution calls
      const afterGuard = await pool.query<{ readonly event_seq: string }>(
        'SELECT event_seq::text FROM opc.company_guard WHERE company_id = $1',
        [seeded.companyId],
      );
      const afterOutboxCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.outbox_event WHERE company_id = $1',
        [seeded.companyId],
      );
      const afterReceiptCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.command_receipt WHERE company_id = $1',
        [seeded.companyId],
      );
      const afterGrantsCount = await pool.query<{ readonly cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM opc.grant_record WHERE company_id = $1',
        [seeded.companyId],
      );
      const afterEnvelope = await pool.query<{ readonly free: string; readonly actual: string }>(
        'SELECT free::text, actual::text FROM opc.envelope WHERE id = $1',
        [rootEnv.result.envelopeId],
      );
      expect(afterGuard.rows[0]?.event_seq).toBe(beforeGuard.rows[0]?.event_seq);
      expect(afterOutboxCount.rows[0]?.cnt).toBe(beforeOutboxCount.rows[0]?.cnt);
      expect(afterReceiptCount.rows[0]?.cnt).toBe(beforeReceiptCount.rows[0]?.cnt);
      expect(afterGrantsCount.rows[0]?.cnt).toBe(beforeGrantsCount.rows[0]?.cnt);
      expect(afterEnvelope.rows[0]).toEqual(beforeEnvelope.rows[0]);

      const mutatingAuditCheck = await pool.query<{ readonly cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM opc.audit_log
         WHERE company_id = $1
           AND target_type = 'performance_attribution'
           AND operation <> 'QueryAuthorizedView'`,
        [seeded.companyId],
      );
      expect(mutatingAuditCheck.rows[0]?.cnt).toBe('0');
    });
  });

  it('enforces strict cross-tenant isolation across all revenue and attribution commands', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Tenant Alpha Rev',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-xrev-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Tenant Beta Rev',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-xrev-b',
      });
      const bus = new CommandBus(pool);

      const custA = await registerCustomerRef(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-cust',
        provider: 'stripe',
        providerAccount: 'acct_a',
        externalKey: 'cus_a',
        displayName: 'Alpha Cust',
        rightsRef: 'rights:a',
      });
      const ordA = await observeOrderRef(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-ord',
        customerId: custA.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_a',
        externalKey: 'ord_a',
        currency: 'USD',
        currencyExponent: 2,
      });
      const revA = await recordCommercialFact(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'xa-rev',
        provider: 'stripe',
        providerAccount: 'acct_a',
        eventKey: 'evt_xa_rev',
        kind: 'REVENUE',
        amountMinor: 50_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ordA.result.orderId,
        evidenceRef: 'stripe:xa_inv',
      });
      const taskA = await seedTaskRow(pool, {
        companyId: companyA.companyId,
        createdByPrincipalId: companyA.founderPrincipalId,
        status: 'COMPLETED',
        title: 'Alpha Task',
      });

      // Company B cannot reference Company A's orderId, factId, or taskId
      await expectOpcErrorCode(
        proposeEstimatedRevenue(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-est-ord-a',
          provider: 'internal',
          providerAccount: 'pipeline',
          eventKey: 'evt_xb_est',
          amountMinor: 100n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: orderRefId(ordA.result.orderId),
          evidenceRef: 'crm:xb',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-corr-a',
          provider: 'stripe',
          providerAccount: 'acct_a',
          eventKey: 'evt_xb_corr',
          kind: 'CORRECTION',
          amountMinor: -100n,
          currency: 'USD',
          currencyExponent: 2,
          correctsId: commercialFactId(revA.result.fact.factId),
          evidenceRef: 'stripe:xb_corr',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-id-coll',
          factId: commercialFactId(revA.result.fact.factId),
          provider: 'stripe',
          providerAccount: 'acct_b',
          eventKey: 'evt_xb_coll',
          kind: 'REVENUE',
          amountMinor: 100n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'stripe:xb_coll',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        reconcileCommercialFact(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'xb-rec-a',
          factId: commercialFactId(revA.result.fact.factId),
          status: 'MATCHED',
          evidenceRef: 'bank:xb',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        getRevenueFiveStateSummary(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          orderId: orderRefId(ordA.result.orderId),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        listCommercialFacts(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          orderId: orderRefId(ordA.result.orderId),
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        getPerformanceAttributionView(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          frozenTaskCohort: {
            expectedTaskIds: [taskId(taskA)],
          },
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('handles windowed out-of-window correction ancestors, enforces evidenceRef/occurredAt/payload idempotency conflicts, includes negative usage_entry corrections, and sums only latest experiment_outcome human_minutes', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Review Regression Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-reg-1',
      });
      const bus = new CommandBus(pool);

      const cust = await registerCustomerRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-cust',
        provider: 'stripe',
        providerAccount: 'acct_reg',
        externalKey: 'cus_reg',
        displayName: 'Reg Customer',
        rightsRef: 'rights:reg',
      });
      const ord = await observeOrderRef(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-ord',
        customerId: cust.result.customerId,
        provider: 'stripe',
        providerAccount: 'acct_reg',
        externalKey: 'ord_reg',
        currency: 'USD',
        currencyExponent: 2,
      });

      // 1) Time-windowed summary capturing a CORRECTION whose parent occurred BEFORE fromOccurredAtIso
      const baseRev = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-base-rev',
        provider: 'stripe',
        providerAccount: 'acct_reg',
        eventKey: 'evt_reg_base',
        kind: 'REVENUE',
        amountMinor: 100_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ord.result.orderId,
        evidenceRef: 'stripe:inv_nov',
        occurredAtIso: '2026-11-30T10:00:00Z',
      });
      const c1 = await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-corr-1',
        provider: 'stripe',
        providerAccount: 'acct_reg',
        eventKey: 'evt_reg_c1',
        kind: 'CORRECTION',
        amountMinor: -25_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: baseRev.result.fact.factId,
        evidenceRef: 'stripe:cm_nov30',
        occurredAtIso: '2026-11-30T18:00:00Z',
      });
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-corr-2',
        provider: 'stripe',
        providerAccount: 'acct_reg',
        eventKey: 'evt_reg_c2',
        kind: 'CORRECTION',
        amountMinor: -10_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: c1.result.fact.factId,
        evidenceRef: 'stripe:cm_dec02',
        occurredAtIso: '2026-12-02T12:00:00Z',
      });

      const decWindowSummary = await getRevenueFiveStateSummary(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        fromOccurredAtIso: '2026-12-01T00:00:00Z',
        toOccurredAtIso: '2026-12-31T23:59:59Z',
      });
      expect(decWindowSummary.result.totalFactCount).toBe(1);
      expect(decWindowSummary.result.correctionFactCount).toBe(1);
      expect(decWindowSummary.result.currencies).toHaveLength(1);
      expect(decWindowSummary.result.currencies[0]!.settledMinor).toBe(-10_000n);
      expect(decWindowSummary.result.currencies[0]!.factCount).toBe(1);

      // 2) Caller-supplied payloadHash with differing evidenceRef or occurredAtIso throws IDEMPOTENCY_CONFLICT + DENY audit
      const fixedHash = sha256Hex('fixed-external-webhook');
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-fixed-hash-1',
        provider: 'stripe',
        providerAccount: 'acct_reg',
        eventKey: 'evt_fixed_hash',
        payloadHash: fixedHash,
        kind: 'CASH_IN',
        amountMinor: 50_000n,
        currency: 'USD',
        currencyExponent: 2,
        orderId: ord.result.orderId,
        evidenceRef: 'stripe:ch_original',
        occurredAtIso: '2026-12-02T13:00:00Z',
      });

      const denyBeforeEvidenceConflict = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-fixed-hash-ev-mismatch',
          provider: 'stripe',
          providerAccount: 'acct_reg',
          eventKey: 'evt_fixed_hash',
          payloadHash: fixedHash,
          kind: 'CASH_IN',
          amountMinor: 50_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ord.result.orderId,
          evidenceRef: 'stripe:ch_tampered',
          occurredAtIso: '2026-12-02T13:00:00Z',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBeGreaterThan(
        denyBeforeEvidenceConflict,
      );

      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-fixed-hash-ts-mismatch',
          provider: 'stripe',
          providerAccount: 'acct_reg',
          eventKey: 'evt_fixed_hash',
          payloadHash: fixedHash,
          kind: 'CASH_IN',
          amountMinor: 50_000n,
          currency: 'USD',
          currencyExponent: 2,
          orderId: ord.result.orderId,
          evidenceRef: 'stripe:ch_original',
          occurredAtIso: '2026-12-02T14:00:00Z',
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // 3) Same idempotencyKey with omitted payloadHash and differing input.payload throws IDEMPOTENCY_CONFLICT
      await recordCommercialFact(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-payload-idem-key',
        provider: 'stripe',
        providerAccount: 'acct_reg',
        eventKey: 'evt_payload_1',
        kind: 'COST',
        amountMinor: 3_000n,
        currency: 'USD',
        currencyExponent: 2,
        evidenceRef: 'aws:bill-1',
        payload: { invoice: 'A', region: 'us-east-1' },
      });
      await expectOpcErrorCode(
        recordCommercialFact(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-payload-idem-key',
          provider: 'stripe',
          providerAccount: 'acct_reg',
          eventKey: 'evt_payload_1',
          kind: 'COST',
          amountMinor: 3_000n,
          currency: 'USD',
          currencyExponent: 2,
          evidenceRef: 'aws:bill-1',
          payload: { invoice: 'B', region: 'us-west-2' },
        }),
        'IDEMPOTENCY_CONFLICT',
      );

      // 4) Negative usage_entry correction (with task_id = NULL) & latest experiment_outcome revision only for human_minutes
      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-env',
        accountId: seeded.budgetAccountId,
        label: 'Reg Attribution Envelope',
        capMicroUsd: microUsd(500_000n),
      });
      const taskComp = await seedTaskRow(pool, {
        companyId: seeded.companyId,
        createdByPrincipalId: seeded.founderPrincipalId,
        status: 'COMPLETED',
        title: 'Reg Completed Task',
      });
      const resv = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-resv',
        envelopeId: env.result.envelopeId,
        taskId: taskComp,
        amountMicroUsd: microUsd(10_000n),
      });
      const baseUsage = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-use-base',
        envelopeId: env.result.envelopeId,
        reservationId: resv.result.reservationId,
        providerAccount: 'openai:reg',
        billLine: 'reg-line-1',
        amountMicroUsd: microUsd(10_000n),
        taskId: taskComp,
      });
      // Append negative correction without taskId (only correctionOf = baseUsage.result.usageEntryId)
      await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-use-credit',
        envelopeId: env.result.envelopeId,
        reservationId: resv.result.reservationId,
        providerAccount: 'openai:reg',
        billLine: 'reg-line-credit',
        amountMicroUsd: microUsd(-3_500n),
        correctionOf: baseUsage.result.usageEntryId,
      });

      // Seed revised experiment_outcome rows for one assignment (rev 1: 10m, rev 2: 35m -> must sum 35m, not 45m!)
      const expId = randomUUID();
      const varId = randomUUID();
      const assignId = randomUUID();
      await pool.query(
        `INSERT INTO opc.experiment (
           company_id, id, name, status, protocol_hash, dataset_ref, holdout_hash, rubric_hash, created_by_principal_id
         ) VALUES ($1, $2, 'Reg Exp', 'RUNNING', $3, 'ds:1', $3, $3, $4)`,
        [seeded.companyId, expId, sha256Hex('reg-exp'), seeded.founderPrincipalId],
      );
      await pool.query(
        `INSERT INTO opc.experiment_variant (
           company_id, id, experiment_id, arm_code, role, namespace_key
         ) VALUES ($1, $2, $3, 'A_BASE', 'BASELINE', 'ns:reg:a')`,
        [seeded.companyId, varId, expId],
      );
      await pool.query(
        `INSERT INTO opc.experiment_assignment (
           company_id, id, experiment_id, variant_id, sample_key
         ) VALUES ($1, $2, $3, $4, 'sample-1')`,
        [seeded.companyId, assignId, expId, varId],
      );
      await pool.query(
        `INSERT INTO opc.experiment_outcome (
           company_id, id, experiment_id, variant_id, assignment_id, revision, verdict, human_minutes, recorded_by_principal_id
         ) VALUES
           ($1, $2, $3, $4, $5, 1, 'FAIL', 10, $6),
           ($1, $7, $3, $4, $5, 2, 'PASS', 35, $6)`,
        [
          seeded.companyId,
          randomUUID(),
          expId,
          varId,
          assignId,
          seeded.founderPrincipalId,
          randomUUID(),
        ],
      );

      const regAttr = await getPerformanceAttributionView(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        frozenTaskCohort: {
          expectedTaskIds: [taskComp],
        },
        humanMinutes: 5,
      });
      expect(regAttr.result.usageEntryCost.confirmedCostMicroUsd).toBe(6_500n);
      expect(regAttr.result.usageEntryCost.correctionEntryCount).toBe(1);
      expect(regAttr.result.frozenCohort.netCostMinor).toBe(6_500n); // 10_000n - 3_500n un-tagged credit!
      expect(regAttr.result.frozenCohort.costPerAcceptedMinor).toBe(6_500n);
      expect(regAttr.result.humanMinutes.experimentOutcomeHumanMinutes).toBe(35);
      expect(regAttr.result.humanMinutes.callerSuppliedHumanMinutes).toBe(5);
      expect(regAttr.result.humanMinutes.totalHumanMinutes).toBe(40);
    });
  });
});
