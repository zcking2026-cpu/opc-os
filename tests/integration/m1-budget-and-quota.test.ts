import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CommandBus,
  addProviderLimitRule,
  bootstrapCompany,
  cancelQueuedTicket,
  claimStep,
  createPgPool,
  createPrincipal,
  createTask,
  delegateEnvelope,
  getBudgetAccount,
  getEnvelope,
  markTicketHandoff,
  moveReservationToRisk,
  openEnvelope,
  reconcileRiskReservationInTx,
  registerProviderAccount,
  releaseOrObserveTicket,
  releaseReservation,
  requestGatewaySlot,
  reserveBudget,
  setQuotaPolicy,
  settleUsage,
  stopCompany,
  transitionTask,
  withIsolatedTestDb,
  withTransaction,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  microUsd,
  type MicroUsd,
  type TicketId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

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
  expect(caught, `Expected OpcError(${expectedCode})`).toBeInstanceOf(OpcError);
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

function clonePgPool(basePool: ReturnType<typeof createPgPool>): ReturnType<typeof createPgPool> {
  const opts = basePool.options;
  const connStr =
    opts.connectionString ??
    `postgresql://${opts.user ?? 'opc'}:${String(opts.password ?? 'opc_dev_only')}@${opts.host ?? '127.0.0.1'}:${String(opts.port ?? 54329)}/${opts.database ?? 'postgres'}`;
  return createPgPool(connStr);
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

async function assertDbEnvelopeConservation(
  pool: ReturnType<typeof createPgPool>,
  companyIdValue: string,
  targetEnvelopeId: string,
): Promise<{
  readonly cap: bigint;
  readonly free: bigint;
  readonly delegated: bigint;
  readonly held: bigint;
  readonly risk: bigint;
  readonly actual: bigint;
  readonly netOverspend: bigint;
  readonly frozen: boolean;
}> {
  const res = await pool.query<{
    readonly cap: string;
    readonly free: string;
    readonly delegated: string;
    readonly held: string;
    readonly risk: string;
    readonly actual: string;
    readonly net_overspend: string;
    readonly frozen: boolean;
  }>(
    `SELECT cap, free, delegated, held, risk, actual, net_overspend, frozen
     FROM opc.envelope
     WHERE company_id = $1 AND id = $2`,
    [companyIdValue, targetEnvelopeId],
  );
  const row = res.rows[0];
  expect(row).toBeDefined();
  const cap = BigInt(row!.cap);
  const free = BigInt(row!.free);
  const delegated = BigInt(row!.delegated);
  const held = BigInt(row!.held);
  const risk = BigInt(row!.risk);
  const actual = BigInt(row!.actual);
  const netOverspend = BigInt(row!.net_overspend);
  expect(free + delegated + held + risk + actual).toBe(cap);
  return {
    cap,
    free,
    delegated,
    held,
    risk,
    actual,
    netOverspend,
    frozen: row!.frozen,
  };
}

describe('M1 Task 4: Hierarchical Budget Ledger, Gateway Concurrency Slots, Provider Entitlements & Fair Queue', () => {
  it('Review Focus #1: enforces last-dollar dual-connection reserveBudget race and hierarchical delegateEnvelope conservation without double-counting', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Budget Race Corp',
        capMicroUsd: microUsd(2_500_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-budget-race',
      });
      const bus = new CommandBus(pool);

      // Cannot open root envelope exceeding budget_account total_cap (2_500_000n).
      await expectOpcErrorCode(
        openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          accountId: seeded.budgetAccountId,
          capMicroUsd: microUsd(2_500_001n),
          label: 'Too-Large Root',
          idempotencyKey: 'open-too-large',
        }),
        'BUDGET_EXCEEDED',
      );

      // Open Root Envelope A (1_000_000n) and Root Envelope B (1_000_000n) -> account allocated = 2_000_000n.
      const envA = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'Race Envelope',
        idempotencyKey: 'open-env-a',
      });
      expect(envA.result.capMicroUsd).toBe('1000000');
      expect(envA.result.freeMicroUsd).toBe('1000000');

      const envB = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'Hierarchy Envelope',
        idempotencyKey: 'open-env-b',
      });

      // Delegating 400_000n from Env B creates child envelope WITHOUT double-counting against budget_account!
      const childB = await delegateEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        parentEnvelopeId: envB.result.envelopeId,
        amountMicroUsd: microUsd(400_000n),
        label: 'Child Step Envelope',
        idempotencyKey: 'delegate-env-b-child',
      });
      expect(childB.result.parentEnvelopeId).toBe(envB.result.envelopeId);
      expect(childB.result.accountId).toBe(seeded.budgetAccountId);
      expect(childB.result.capMicroUsd).toBe('400000');
      expect(childB.result.freeMicroUsd).toBe('400000');

      const parentState = await assertDbEnvelopeConservation(
        pool,
        seeded.companyId,
        envB.result.envelopeId,
      );
      expect(parentState.free).toBe(600_000n);
      expect(parentState.delegated).toBe(400_000n);

      const childState = await assertDbEnvelopeConservation(
        pool,
        seeded.companyId,
        childB.result.envelopeId,
      );
      expect(childState.free).toBe(400_000n);

      // Account still has 500_000n unallocated capacity (2_500_000n - 2_000_000n), proving no double-counting.
      const acctRow = await pool.query<{ allocated: string }>(
        'SELECT allocated FROM opc.budget_account WHERE id = $1',
        [seeded.budgetAccountId],
      );
      expect(acctRow.rows[0]?.allocated).toBe('2000000');

      // Dual-connection last-dollar race on Env A (cap = 1_000_000n): 2 concurrent 1_000_000n reservations.
      const pool1 = clonePgPool(pool);
      const pool2 = clonePgPool(pool);
      let winningReservationId: string;
      try {
        const bus1 = new CommandBus(pool1);
        const bus2 = new CommandBus(pool2);

        const outcomes = await Promise.allSettled([
          reserveBudget(bus1, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            envelopeId: envA.result.envelopeId,
            amountMicroUsd: microUsd(1_000_000n),
            idempotencyKey: 'race-reserve-1',
          }),
          reserveBudget(bus2, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            envelopeId: envA.result.envelopeId,
            amountMicroUsd: microUsd(1_000_000n),
            idempotencyKey: 'race-reserve-2',
          }),
        ]);

        const fulfilled = outcomes.filter(
          (o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof reserveBudget>>> =>
            o.status === 'fulfilled',
        );
        const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');

        expect(fulfilled).toHaveLength(1);
        expect(rejected).toHaveLength(1);
        expect(rejected[0]!.reason).toBeInstanceOf(OpcError);
        expect((rejected[0]!.reason as OpcError).code).toBe('BUDGET_EXCEEDED');
        winningReservationId = fulfilled[0]!.value.result.reservationId;
      } finally {
        await pool1.end();
        await pool2.end();
      }

      const postRaceEnv = await assertDbEnvelopeConservation(
        pool,
        seeded.companyId,
        envA.result.envelopeId,
      );
      expect(postRaceEnv.free).toBe(0n);
      expect(postRaceEnv.held).toBe(1_000_000n);

      // Move 400_000n to risk -> status becomes AT_RISK; releaseReservation must reject while risk > 0n.
      const risked = await moveReservationToRisk(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        reservationId: winningReservationId,
        amountMicroUsd: microUsd(400_000n),
        idempotencyKey: 'move-risk-1',
      });
      expect(risked.result.status).toBe('AT_RISK');
      expect(risked.result.heldMicroUsd).toBe('600000');
      expect(risked.result.riskMicroUsd).toBe('400000');

      await expectOpcErrorCode(
        releaseReservation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          reservationId: winningReservationId,
          idempotencyKey: 'release-while-risk-held',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Reserve and cleanly release on childB -> returns held back to free and sets RELEASED.
      const childRes = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: childB.result.envelopeId,
        amountMicroUsd: microUsd(150_000n),
        idempotencyKey: 'reserve-child-1',
      });
      const releasedChild = await releaseReservation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        reservationId: childRes.result.reservationId,
        idempotencyKey: 'release-child-1',
      });
      expect(releasedChild.result.status).toBe('RELEASED');
      expect(releasedChild.result.heldMicroUsd).toBe('0');
      const postReleaseChild = await assertDbEnvelopeConservation(
        pool,
        seeded.companyId,
        childB.result.envelopeId,
      );
      expect(postReleaseChild.free).toBe(400_000n);
      expect(postReleaseChild.held).toBe(0n);
    });
  });

  it('Review Focus #2: records truthful overspend, freezes envelope, rejects duplicate bill_line, and appends immutable correctionOf adjustments', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Truthful Overspend Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 5_000 },
        idempotencyKey: 'boot-overspend',
      });
      const bus = new CommandBus(pool);

      const financeActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'create-finance-actor',
        kind: 'service',
        name: 'Finance-Settler',
        permissions: ['usage.settle'],
      });

      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(600_000n),
        label: 'Tight Envelope',
        idempotencyKey: 'open-tight-env',
      });

      const res = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: env.result.envelopeId,
        amountMicroUsd: microUsd(500_000n),
        idempotencyKey: 'reserve-500k',
      });

      // Settle actual 900_000n against 500_000n reserved on cap = 600_000n.
      const settled = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeActor.result.principalId,
        envelopeId: env.result.envelopeId,
        reservationId: res.result.reservationId,
        providerAccount: 'openai:prod-1',
        billLine: 'inv-2026-001',
        amountMicroUsd: microUsd(900_000n),
        inputTokens: 1200,
        outputTokens: 800,
        modelName: 'gpt-4o',
        idempotencyKey: 'settle-overspend-1',
      });

      expect(settled.result.envelope.freeMicroUsd).toBe('0');
      expect(settled.result.envelope.heldMicroUsd).toBe('0');
      expect(settled.result.envelope.actualMicroUsd).toBe('600000');
      expect(settled.result.envelope.netOverspendMicroUsd).toBe('300000');
      expect(settled.result.envelope.frozen).toBe(true);
      expect(settled.result.reservationStatus).toBe('SETTLED');

      const afterOverspend = await assertDbEnvelopeConservation(
        pool,
        seeded.companyId,
        env.result.envelopeId,
      );
      expect(afterOverspend.free).toBe(0n);
      expect(afterOverspend.actual).toBe(600_000n);
      expect(afterOverspend.netOverspend).toBe(300_000n);
      expect(afterOverspend.frozen).toBe(true);

      // Frozen envelope rejects any new reservation (even 1n or 0n) with BUDGET_EXCEEDED.
      await expectOpcErrorCode(
        reserveBudget(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          envelopeId: env.result.envelopeId,
          amountMicroUsd: microUsd(1n),
          idempotencyKey: 'reserve-after-freeze',
        }),
        'BUDGET_EXCEEDED',
      );

      // Duplicate (company_id, provider_account, bill_line) with a new idempotency key is rejected.
      await expectOpcErrorCode(
        settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeActor.result.principalId,
          envelopeId: env.result.envelopeId,
          providerAccount: 'openai:prod-1',
          billLine: 'inv-2026-001',
          amountMicroUsd: microUsd(100_000n),
          idempotencyKey: 'settle-dup-bill-line',
        }),
        'CONFLICT_CAS',
      );

      // Append negative correctionOf (-200_000n) cleanly without mutating original usage_entry row.
      const corr1 = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeActor.result.principalId,
        envelopeId: env.result.envelopeId,
        reservationId: res.result.reservationId,
        providerAccount: 'openai:prod-1',
        billLine: 'inv-2026-001-credit-1',
        amountMicroUsd: microUsd(-200_000n) as MicroUsd,
        correctionOf: settled.result.usageEntryId,
        idempotencyKey: 'settle-corr-1',
      });
      expect(corr1.result.envelope.netOverspendMicroUsd).toBe('100000');
      expect(corr1.result.envelope.actualMicroUsd).toBe('600000');
      expect(corr1.result.envelope.freeMicroUsd).toBe('0');
      expect(corr1.result.envelope.frozen).toBe(true);

      // Second negative correction (-250_000n) clears remaining 100_000n overspend and restores 150_000n actual -> free.
      const corr2 = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeActor.result.principalId,
        envelopeId: env.result.envelopeId,
        reservationId: res.result.reservationId,
        providerAccount: 'openai:prod-1',
        billLine: 'inv-2026-001-credit-2',
        amountMicroUsd: microUsd(-250_000n) as MicroUsd,
        correctionOf: settled.result.usageEntryId,
        idempotencyKey: 'settle-corr-2',
      });
      expect(corr2.result.envelope.netOverspendMicroUsd).toBe('0');
      expect(corr2.result.envelope.actualMicroUsd).toBe('450000');
      expect(corr2.result.envelope.freeMicroUsd).toBe('150000');

      const afterCorr = await assertDbEnvelopeConservation(
        pool,
        seeded.companyId,
        env.result.envelopeId,
      );
      expect(afterCorr.actual).toBe(450_000n);
      expect(afterCorr.free).toBe(150_000n);
      expect(afterCorr.netOverspend).toBe(0n);

      // Verify original usage_entry row is completely unmutated and 3 immutable rows exist.
      const usageRows = await pool.query<{
        id: string;
        amount: string;
        correction_of: string | null;
        bill_line: string;
      }>(
        `SELECT id, amount, correction_of, bill_line
         FROM opc.usage_entry
         WHERE company_id = $1 AND envelope_id = $2
         ORDER BY created_at ASC`,
        [seeded.companyId, env.result.envelopeId],
      );
      expect(usageRows.rows).toHaveLength(3);
      expect(usageRows.rows[0]).toEqual({
        id: settled.result.usageEntryId,
        amount: '900000',
        correction_of: null,
        bill_line: 'inv-2026-001',
      });
      expect(usageRows.rows[1]?.amount).toBe('-200000');
      expect(usageRows.rows[1]?.correction_of).toBe(settled.result.usageEntryId);
      expect(usageRows.rows[2]?.amount).toBe('-250000');
      expect(usageRows.rows[2]?.correction_of).toBe(settled.result.usageEntryId);

      // Over-crediting beyond original billed total (450_000n remaining) is rejected.
      await expectOpcErrorCode(
        settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: financeActor.result.principalId,
          envelopeId: env.result.envelopeId,
          reservationId: res.result.reservationId,
          providerAccount: 'openai:prod-1',
          billLine: 'inv-2026-001-credit-excess',
          amountMicroUsd: microUsd(-500_000n) as MicroUsd,
          correctionOf: settled.result.usageEntryId,
          idempotencyKey: 'settle-corr-excess',
        }),
        'VALIDATION_ERROR',
      );
    });
  });

  it('enforces 5-agent / 3-slot concurrency + fair priority/aging wake + UNKNOWN hold + provider account concurrency limit + policy lowering', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Quota Queue Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 3, maxQueued: 10, maxWaitMs: 30_000 },
        idempotencyKey: 'boot-quota-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Other Tenant Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 10, maxWaitMs: 30_000 },
        idempotencyKey: 'boot-quota-b',
      });
      const bus = new CommandBus(pool);

      const reconciler = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'create-reconciler',
        kind: 'service',
        name: 'Gateway-Reconciler',
        permissions: ['action.reconcile'],
      });

      const agents = [];
      for (let i = 1; i <= 4; i++) {
        const a = await createPrincipal(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: `quota-agent-${i}`,
          kind: 'agent',
          name: `Quota-Agent-${i}`,
          permissions: ['org.request.route'],
        });
        agents.push(a.result.principalId);
      }

      // Register Provider Account A and verify global account_fingerprint uniqueness across tenants.
      const provA = await registerProviderAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'reg-prov-a',
        providerName: 'openai',
        accountFingerprint: 'fp-shared-openai-key-01',
        credentialRef: 'env:OPENAI_API_KEY',
      });
      await expectOpcErrorCode(
        registerProviderAccount(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          idempotencyKey: 'reg-prov-b-dup-fp',
          providerName: 'openai',
          accountFingerprint: 'fp-shared-openai-key-01',
          credentialRef: 'env:OPENAI_API_KEY_B',
        }),
        'CONFLICT_CAS',
      );

      // Invalid provider limit rules rejected.
      await expectOpcErrorCode(
        addProviderLimitRule(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'bad-rpm-zero-win',
          providerAccountId: provA.result.providerAccountId,
          dimension: 'RPM',
          limitValue: 100n,
          windowMs: 0n,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        addProviderLimitRule(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          idempotencyKey: 'bad-limit-zero',
          providerAccountId: provA.result.providerAccountId,
          dimension: 'CONCURRENCY',
          limitValue: 0n,
        }),
        'VALIDATION_ERROR',
      );

      // Issue 5 concurrent requests across 5 separate DB pools (Agent-0 issues 2 requests taking 2 slots!).
      const pools = Array.from({ length: 5 }, () => clonePgPool(pool));
      let reservedTickets: Array<{ ticketId: TicketId; queueSeq: string }> = [];
      let queuedTickets: Array<{ ticketId: TicketId; queueSeq: string; priority: number }> = [];
      try {
        const specs = [
          { principalId: agents[0]!, key: 'r1', priority: 1 },
          { principalId: agents[0]!, key: 'r2', priority: 1 },
          { principalId: agents[1]!, key: 'r3', priority: 1 },
          { principalId: agents[2]!, key: 'r4', priority: 2 },
          { principalId: agents[3]!, key: 'r5', priority: 10 },
        ];
        const results = await Promise.all(
          specs.map((spec, idx) =>
            requestGatewaySlot(new CommandBus(pools[idx]!), {
              companyId: companyA.companyId,
              actorPrincipalId: spec.principalId,
              providerAccountId: provA.result.providerAccountId,
              requestKind: 'MODEL_CALL',
              requestKey: spec.key,
              priority: spec.priority,
              idempotencyKey: `slot-${spec.key}`,
            }),
          ),
        );

        const reserved = results.filter((r) => r.result.state === 'RESERVED');
        const queued = results.filter((r) => r.result.state === 'QUEUED');
        expect(reserved).toHaveLength(3);
        expect(queued).toHaveLength(2);

        reservedTickets = reserved.map((r) => ({
          ticketId: r.result.ticketId,
          queueSeq: r.result.queueSeq,
        }));
        queuedTickets = queued.map((r) => ({
          ticketId: r.result.ticketId,
          queueSeq: r.result.queueSeq,
          priority: r.result.priority,
        }));
      } finally {
        await Promise.all(pools.map((p) => p.end()));
      }

      // Transition reservedTickets[0] -> HANDOFF_MARKED; replay with new idempotencyKey fails; cancel fails.
      const handoff0 = await markTicketHandoff(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: reservedTickets[0]!.ticketId,
        idempotencyKey: 'handoff-t0',
      });
      expect(handoff0.result.state).toBe('HANDOFF_MARKED');

      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          ticketId: reservedTickets[0]!.ticketId,
          idempotencyKey: 'handoff-t0-dup',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        cancelQueuedTicket(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          ticketId: reservedTickets[0]!.ticketId,
          idempotencyKey: 'cancel-handed-off',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Mark reservedTickets[0] -> UNKNOWN: keeps slot occupied (0 queued promoted!), cancel rejected, empty evidenceRef rejected.
      const unknown0 = await releaseOrObserveTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reconciler.result.principalId,
        ticketId: reservedTickets[0]!.ticketId,
        outcome: 'UNKNOWN',
        idempotencyKey: 'observe-unknown-0',
      });
      expect(unknown0.result.state).toBe('UNKNOWN');
      expect(unknown0.result.promotedTickets).toHaveLength(0);

      await expectOpcErrorCode(
        cancelQueuedTicket(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          ticketId: reservedTickets[0]!.ticketId,
          idempotencyKey: 'cancel-unknown',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        releaseOrObserveTicket(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: reconciler.result.principalId,
          ticketId: reservedTickets[0]!.ticketId,
          outcome: 'RELEASED',
          evidenceRef: '   ',
          idempotencyKey: 'release-empty-evidence',
        }),
        'VALIDATION_ERROR',
      );

      // Releasing UNKNOWN ticket with verified evidence frees 1 slot and wakes highest-priority queued ticket!
      const expectedNext = [...queuedTickets].sort((a, b) => {
        if (b.priority !== a.priority) {
          return b.priority - a.priority;
        }
        return Number(a.queueSeq) - Number(b.queueSeq);
      })[0]!;

      const released0 = await releaseOrObserveTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reconciler.result.principalId,
        ticketId: reservedTickets[0]!.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'provider-receipt-xyz',
        idempotencyKey: 'release-unknown-0',
      });
      expect(released0.result.state).toBe('RELEASED');
      expect(released0.result.promotedTickets).toHaveLength(1);
      expect(released0.result.promotedTickets[0]?.ticketId).toBe(expectedNext.ticketId);
      expect(released0.result.promotedTickets[0]?.state).toBe('RESERVED');

      // Verify quota.request_ready outbox event was emitted for promoted ticket.
      const readyEvents = await pool.query<{ payload_json: Record<string, unknown> }>(
        `SELECT payload_json FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'quota.request_ready' AND aggregate_id = $2`,
        [companyA.companyId, expectedNext.ticketId],
      );
      expect(readyEvents.rows).toHaveLength(1);

      // Cancel un-handed-off RESERVED ticket (reservedTickets[1]) -> frees slot and promotes the last remaining queued ticket!
      const lastQueued = queuedTickets.find((q) => q.ticketId !== expectedNext.ticketId)!;
      const cancelled1 = await cancelQueuedTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: reservedTickets[1]!.ticketId,
        idempotencyKey: 'cancel-reserved-1',
      });
      expect(cancelled1.result.state).toBe('CANCELLED');
      expect(cancelled1.result.promotedTickets.map((t) => t.ticketId)).toEqual([
        lastQueued.ticketId,
      ]);

      // Lowering maxRequests below current occupancy (3 occupied -> maxRequests = 1) succeeds with overLimit: true
      // without killing in-flight HANDOFF_MARKED tickets, and blocks new admissions (RESOURCE_BUSY when maxQueued = 0).
      await markTicketHandoff(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: reservedTickets[2]!.ticketId,
        idempotencyKey: 'handoff-t2-before-lower',
      });
      const loweredPolicy = await setQuotaPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'lower-requests-policy',
        expectedVersion: 1,
        maxAgents: 10,
        maxRequests: 1,
        maxQueued: 0,
        maxWaitMs: 30_000,
      });
      expect(loweredPolicy.result.requestsOverLimit).toBe(true);
      expect(loweredPolicy.result.currentOccupiedRequestSlots).toBe(3);

      await expectOpcErrorCode(
        requestGatewaySlot(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agents[0]!,
          providerAccountId: provA.result.providerAccountId,
          requestKind: 'MODEL_CALL',
          requestKey: 'blocked-over-lowered-limit',
          idempotencyKey: 'blocked-over-lowered',
        }),
        'RESOURCE_BUSY',
      );

      // In-flight HANDOFF_MARKED ticket reservedTickets[2] remains untouched and can still be released cleanly.
      const inFlightRow = await pool.query<{ state: string }>(
        'SELECT state FROM opc.agent_request_ticket WHERE id = $1',
        [reservedTickets[2]!.ticketId],
      );
      expect(inFlightRow.rows[0]?.state).toBe('HANDOFF_MARKED');

      // Clean up all 3 occupied tickets so we can test Provider Account CONCURRENCY limit = 2 cleanly.
      for (const tid of [reservedTickets[2]!.ticketId, expectedNext.ticketId, lastQueued.ticketId]) {
        const row = await pool.query<{ state: string }>(
          'SELECT state FROM opc.agent_request_ticket WHERE id = $1',
          [tid],
        );
        if (row.rows[0]?.state === 'RESERVED') {
          await cancelQueuedTicket(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: companyA.founderPrincipalId,
            ticketId: tid,
            idempotencyKey: `cleanup-cancel-${tid}`,
          });
        } else if (row.rows[0]?.state === 'HANDOFF_MARKED') {
          await releaseOrObserveTicket(bus, {
            companyId: companyA.companyId,
            actorPrincipalId: reconciler.result.principalId,
            ticketId: tid,
            outcome: 'RELEASED',
            evidenceRef: `cleanup-rel-${tid}`,
            idempotencyKey: `cleanup-release-${tid}`,
          });
        }
      }

      // Now raise company maxRequests = 5, maxQueued = 5, and add CONCURRENCY limit = 2 on Provider A, plus Provider B.
      await setQuotaPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'raise-requests-to-5',
        expectedVersion: 2,
        maxAgents: 10,
        maxRequests: 5,
        maxQueued: 5,
        maxWaitMs: 30_000,
      });

      await addProviderLimitRule(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'rule-prov-a-conc-2',
        providerAccountId: provA.result.providerAccountId,
        dimension: 'CONCURRENCY',
        limitValue: 2n,
      });

      const provB = await registerProviderAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'reg-prov-b-separate',
        providerName: 'anthropic',
        accountFingerprint: 'fp-anthropic-key-02',
        credentialRef: 'env:ANTHROPIC_API_KEY',
      });

      const pA1 = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agents[0]!,
        providerAccountId: provA.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'pa-1',
        idempotencyKey: 'pa-1',
      });
      const pA2 = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agents[1]!,
        providerAccountId: provA.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'pa-2',
        idempotencyKey: 'pa-2',
      });
      // 3rd call to Provider A must NOT get RESERVED even though company maxRequests = 5!
      const pA3 = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agents[2]!,
        providerAccountId: provA.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'pa-3',
        idempotencyKey: 'pa-3',
      });
      expect(pA1.result.state).toBe('RESERVED');
      expect(pA2.result.state).toBe('RESERVED');
      expect(pA3.result.state).toBe('QUEUED');

      // Meanwhile a call to Provider B succeeds immediately as RESERVED (skips ineligible Provider A queued head!).
      const pB1 = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agents[3]!,
        providerAccountId: provB.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'pb-1',
        idempotencyKey: 'pb-1',
      });
      expect(pB1.result.state).toBe('RESERVED');

      // Releasing pA1 immediately promotes pA3!
      await markTicketHandoff(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: pA1.result.ticketId,
        idempotencyKey: 'handoff-pa1',
      });
      const relPa1 = await releaseOrObserveTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reconciler.result.principalId,
        ticketId: pA1.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'pa1-done',
        idempotencyKey: 'rel-pa1',
      });
      expect(relPa1.result.promotedTickets.map((t) => t.ticketId)).toEqual([pA3.result.ticketId]);

      // Verify dispatch_expires_at blocks stale handoff after short dispatchTtlMs.
      const shortTicket = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agents[0]!,
        providerAccountId: provB.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'short-ttl',
        dispatchTtlMs: 40,
        idempotencyKey: 'short-ttl-req',
      });
      expect(shortTicket.result.state).toBe('RESERVED');
      await sleepMs(80);
      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: companyA.founderPrincipalId,
          ticketId: shortTicket.result.ticketId,
          idempotencyKey: 'short-ttl-handoff-late',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('Review Focus #3 (Post-Stop Finance & Ticket Release): independent finance SettleUsage and reconciler releaseOrObserveTicket succeed after StopCompany and agent revocation while mutations fail COMPANY_STOPPED', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Post-Stop Finance Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 1, maxQueued: 5, maxWaitMs: 30_000 },
        idempotencyKey: 'boot-post-stop',
      });
      const bus = new CommandBus(pool);

      const workerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'worker-agent-ps',
        kind: 'agent',
        name: 'Worker-Agent',
        permissions: ['org.request.route'],
      });
      const financeService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'finance-svc-ps',
        kind: 'service',
        name: 'Independent-Finance',
        permissions: ['usage.settle'],
      });
      const reconcilerService = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reconciler-svc-ps',
        kind: 'service',
        name: 'Independent-Reconciler',
        permissions: ['action.reconcile'],
      });

      const env = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'Active Env',
        idempotencyKey: 'open-env-ps',
      });
      const res = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: env.result.envelopeId,
        amountMicroUsd: microUsd(400_000n),
        principalId: workerAgent.result.principalId,
        idempotencyKey: 'res-ps',
      });

      const prov = await registerProviderAccount(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-prov-ps',
        providerName: 'openai',
        accountFingerprint: 'fp-post-stop-01',
        credentialRef: 'env:OPENAI_PS_KEY',
      });

      // Slot 1 admitted and handed off; Slot 2 queued behind it.
      const slot1 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        providerAccountId: prov.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'ps-1',
        idempotencyKey: 'ps-slot-1',
      });
      expect(slot1.result.state).toBe('RESERVED');
      await markTicketHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        ticketId: slot1.result.ticketId,
        idempotencyKey: 'ps-handoff-1',
      });

      const slot2 = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: workerAgent.result.principalId,
        providerAccountId: prov.result.providerAccountId,
        requestKind: 'MODEL_CALL',
        requestKey: 'ps-2',
        idempotencyKey: 'ps-slot-2',
      });
      expect(slot2.result.state).toBe('QUEUED');

      // Trigger StopCompany AND suspend the worker agent.
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'stop-ps',
        reason: 'post-stop settlement check',
      });
      await pool.query(
        `UPDATE opc.principal SET agent_lifecycle = 'SUSPENDED' WHERE company_id = $1 AND id = $2`,
        [seeded.companyId, workerAgent.result.principalId],
      );

      // New requestGatewaySlot and markTicketHandoff fail with COMPANY_STOPPED (for active founder too!).
      await expectOpcErrorCode(
        requestGatewaySlot(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          providerAccountId: prov.result.providerAccountId,
          requestKind: 'MODEL_CALL',
          requestKey: 'ps-blocked',
          idempotencyKey: 'ps-slot-blocked',
        }),
        'COMPANY_STOPPED',
      );
      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          ticketId: slot1.result.ticketId,
          idempotencyKey: 'ps-handoff-blocked',
        }),
        'COMPANY_STOPPED',
      );

      // Worker agent cannot release its own ticket (not_producer SoD / actor kind) or settle usage (actor kind).
      await expectOpcErrorCode(
        releaseOrObserveTicket(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          ticketId: slot1.result.ticketId,
          outcome: 'RELEASED',
          evidenceRef: 'self-release',
          idempotencyKey: 'ps-self-release',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        settleUsage(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: workerAgent.result.principalId,
          envelopeId: env.result.envelopeId,
          reservationId: res.result.reservationId,
          providerAccount: 'openai:ps',
          billLine: 'ps-self-bill',
          amountMicroUsd: microUsd(250_000n),
          idempotencyKey: 'ps-self-settle',
        }),
        'FORBIDDEN',
      );

      // Independent finance actor succeeds calling settleUsage while company is stopped!
      const settledPostStop = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: financeService.result.principalId,
        envelopeId: env.result.envelopeId,
        reservationId: res.result.reservationId,
        providerAccount: 'openai:ps',
        billLine: 'ps-bill-1',
        amountMicroUsd: microUsd(250_000n),
        idempotencyKey: 'ps-finance-settle-1',
      });
      expect(settledPostStop.result.reservationStatus).toBe('SETTLED');
      expect(settledPostStop.result.envelope.actualMicroUsd).toBe('250000');
      expect(settledPostStop.result.envelope.freeMicroUsd).toBe('750000');
      await assertDbEnvelopeConservation(pool, seeded.companyId, env.result.envelopeId);

      // Independent reconciler succeeds releasing slot1 while stopped, promoting 0 queued tickets!
      const releasedPostStop = await releaseOrObserveTicket(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reconcilerService.result.principalId,
        ticketId: slot1.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'post-stop-reconcile-ref',
        idempotencyKey: 'ps-reconcile-release-1',
      });
      expect(releasedPostStop.result.state).toBe('RELEASED');
      expect(releasedPostStop.result.promotedTickets).toHaveLength(0);

      // Verify slot2 remains QUEUED (NOT promoted while company is stopped).
      const slot2Row = await pool.query<{ state: string }>(
        'SELECT state FROM opc.agent_request_ticket WHERE id = $1',
        [slot2.result.ticketId],
      );
      expect(slot2Row.rows[0]?.state).toBe('QUEUED');
    });
  });

  it('enforces RPM/TPM rolling windows, fair aging wake, AT_RISK settlement/reconciliation, and cross-tenant isolation', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const companyA = await bootstrapCompany(pool, {
        companyName: 'Rolling & Aging Corp A',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 1, maxQueued: 10, maxWaitMs: 60_000 },
        idempotencyKey: 'boot-ra-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'Rolling & Aging Corp B',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 5, maxQueued: 10, maxWaitMs: 60_000 },
        idempotencyKey: 'boot-ra-b',
      });
      const bus = new CommandBus(pool);

      const reconciler = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ra-reconciler',
        kind: 'service',
        name: 'RA-Reconciler',
        permissions: ['action.reconcile'],
      });
      const agent = await createPrincipal(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ra-agent',
        kind: 'agent',
        name: 'RA-Agent',
        permissions: ['org.request.route'],
      });

      // 1. Fair aging wake: occupy slot 1, enqueue low-priority ticket, backdate its queued_at by 60s,
      //    then enqueue high-priority ticket, then release slot 1 -> aged low-priority ticket wins!
      const blocker = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        requestKind: 'MODEL_CALL',
        requestKey: 'aging-blocker',
        idempotencyKey: 'aging-blocker',
      });
      await markTicketHandoff(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        ticketId: blocker.result.ticketId,
        idempotencyKey: 'aging-blocker-handoff',
      });

      const lowAged = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        requestKind: 'MODEL_CALL',
        requestKey: 'aging-low',
        priority: 1,
        idempotencyKey: 'aging-low',
      });
      await pool.query(
        `UPDATE opc.agent_request_ticket
         SET queued_at = queued_at - interval '60 seconds'
         WHERE company_id = $1 AND id = $2`,
        [companyA.companyId, lowAged.result.ticketId],
      );

      const highFresh = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        requestKind: 'MODEL_CALL',
        requestKey: 'aging-high',
        priority: 5,
        idempotencyKey: 'aging-high',
      });
      expect(lowAged.result.state).toBe('QUEUED');
      expect(highFresh.result.state).toBe('QUEUED');

      const relBlocker = await releaseOrObserveTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reconciler.result.principalId,
        ticketId: blocker.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'aging-rel-1',
        agingHalfLifeMs: 2_000, // 60_000 / 2_000 = +30 bonus -> 31 > 5!
        idempotencyKey: 'aging-rel-blocker',
      });
      expect(relBlocker.result.promotedTickets.map((t) => t.ticketId)).toEqual([
        lowAged.result.ticketId,
      ]);

      // Clean up remaining aging tickets before RPM/TPM tests.
      await cancelQueuedTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: lowAged.result.ticketId,
        idempotencyKey: 'cleanup-low-aged',
      });
      await cancelQueuedTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: highFresh.result.ticketId,
        idempotencyKey: 'cleanup-high-fresh',
      });

      // 2. RPM & TPM rolling-window provider rules (deployment-scoped).
      await setQuotaPolicy(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ra-raise-policy',
        expectedVersion: 1,
        maxAgents: 5,
        maxRequests: 5,
        maxQueued: 5,
        maxWaitMs: 60_000,
      });
      const prov = await registerProviderAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ra-prov',
        providerName: 'openai',
        accountFingerprint: 'fp-ra-rolling-01',
        credentialRef: 'env:OPENAI_RA_KEY',
      });
      await addProviderLimitRule(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ra-rpm-rule',
        providerAccountId: prov.result.providerAccountId,
        deploymentRef: 'gpt-4o',
        dimension: 'RPM',
        limitValue: 1n,
        windowMs: 120n,
      });
      await addProviderLimitRule(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        idempotencyKey: 'ra-tpm-rule',
        providerAccountId: prov.result.providerAccountId,
        deploymentRef: 'gpt-4o',
        dimension: 'TPM',
        limitValue: 1000n,
        windowMs: 5_000n,
      });

      // Exceeding TPM single-request cap fails with QUOTA_EXCEEDED immediately.
      await expectOpcErrorCode(
        requestGatewaySlot(bus, {
          companyId: companyA.companyId,
          actorPrincipalId: agent.result.principalId,
          providerAccountId: prov.result.providerAccountId,
          deploymentRef: 'gpt-4o',
          requestKind: 'MODEL_CALL',
          requestKey: 'tpm-too-big',
          requestedTokens: 1500n,
          idempotencyKey: 'tpm-too-big',
        }),
        'QUOTA_EXCEEDED',
      );

      // 1st RPM call admitted, handed off, and RELEASED; 2nd call within 120ms window still QUEUED!
      const rpm1 = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        providerAccountId: prov.result.providerAccountId,
        deploymentRef: 'gpt-4o',
        requestKind: 'MODEL_CALL',
        requestKey: 'rpm-1',
        requestedTokens: 400n,
        idempotencyKey: 'rpm-1',
      });
      expect(rpm1.result.state).toBe('RESERVED');
      await markTicketHandoff(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        ticketId: rpm1.result.ticketId,
        idempotencyKey: 'rpm-1-handoff',
      });
      await releaseOrObserveTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: reconciler.result.principalId,
        ticketId: rpm1.result.ticketId,
        outcome: 'RELEASED',
        evidenceRef: 'rpm-1-done',
        idempotencyKey: 'rpm-1-rel',
      });

      const rpm2Queued = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        providerAccountId: prov.result.providerAccountId,
        deploymentRef: 'gpt-4o',
        requestKind: 'MODEL_CALL',
        requestKey: 'rpm-2',
        requestedTokens: 400n,
        idempotencyKey: 'rpm-2',
      });
      expect(rpm2Queued.result.state).toBe('QUEUED');

      // Other deployment ('gpt-4o-mini') is unaffected by 'gpt-4o' deployment-scoped RPM/TPM rules!
      const otherDep = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        providerAccountId: prov.result.providerAccountId,
        deploymentRef: 'gpt-4o-mini',
        requestKind: 'MODEL_CALL',
        requestKey: 'other-dep',
        idempotencyKey: 'other-dep',
      });
      expect(otherDep.result.state).toBe('RESERVED');
      await cancelQueuedTicket(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        ticketId: otherDep.result.ticketId,
        idempotencyKey: 'cancel-other-dep',
      });

      // After 150ms, RPM window decays -> new request promotes rpm2Queued ahead of itself (no queue jumping)!
      await sleepMs(160);
      const rpm3 = await requestGatewaySlot(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: agent.result.principalId,
        providerAccountId: prov.result.providerAccountId,
        deploymentRef: 'gpt-4o',
        requestKind: 'MODEL_CALL',
        requestKey: 'rpm-3',
        requestedTokens: 400n,
        idempotencyKey: 'rpm-3',
      });
      expect(rpm3.result.state).toBe('QUEUED');
      const rpm2Row = await pool.query<{ state: string }>(
        'SELECT state FROM opc.agent_request_ticket WHERE id = $1',
        [rpm2Queued.result.ticketId],
      );
      expect(rpm2Row.rows[0]?.state).toBe('RESERVED');

      // 3. Settle usage against an AT_RISK reservation + reconcileRiskReservationInTx + read views + cross-tenant isolation.
      const env = await openEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        accountId: companyA.budgetAccountId,
        capMicroUsd: microUsd(1_000_000n),
        label: 'Risk Settlement Env',
        idempotencyKey: 'ra-open-env',
      });
      const resRiskSettle = await reserveBudget(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        envelopeId: env.result.envelopeId,
        amountMicroUsd: microUsd(500_000n),
        idempotencyKey: 'ra-res-1',
      });
      await moveReservationToRisk(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        reservationId: resRiskSettle.result.reservationId,
        idempotencyKey: 'ra-move-risk-1',
      });
      const settledRisk = await settleUsage(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        envelopeId: env.result.envelopeId,
        reservationId: resRiskSettle.result.reservationId,
        providerAccount: 'openai:ra',
        billLine: 'ra-risk-line-1',
        amountMicroUsd: microUsd(300_000n),
        idempotencyKey: 'ra-settle-risk-1',
      });
      expect(settledRisk.result.reservationStatus).toBe('SETTLED');
      expect(settledRisk.result.envelope.riskMicroUsd).toBe('0');
      expect(settledRisk.result.envelope.actualMicroUsd).toBe('300000');
      expect(settledRisk.result.envelope.freeMicroUsd).toBe('700000');

      const resRiskNoEffect = await reserveBudget(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        envelopeId: env.result.envelopeId,
        amountMicroUsd: microUsd(200_000n),
        idempotencyKey: 'ra-res-2',
      });
      await moveReservationToRisk(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        reservationId: resRiskNoEffect.result.reservationId,
        idempotencyKey: 'ra-move-risk-2',
      });
      await withTransaction(pool, async (client) => {
        const rec = await reconcileRiskReservationInTx(client, {
          companyId: companyA.companyId,
          reservationId: resRiskNoEffect.result.reservationId,
        });
        expect(rec.result.status).toBe('RELEASED');
        expect(rec.result.riskMicroUsd).toBe('0');
      });

      const envView = await getEnvelope(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        envelopeId: env.result.envelopeId,
      });
      expect(envView.result.freeMicroUsd).toBe('700000');
      expect(envView.result.riskMicroUsd).toBe('0');

      const acctView = await getBudgetAccount(bus, {
        companyId: companyA.companyId,
        actorPrincipalId: companyA.founderPrincipalId,
        accountId: companyA.budgetAccountId,
      });
      expect(acctView.result.allocatedMicroUsd).toBe('1000000');

      // Cross-tenant isolation returns NOT_FOUND_OR_FORBIDDEN.
      await expectOpcErrorCode(
        reserveBudget(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          envelopeId: env.result.envelopeId,
          amountMicroUsd: microUsd(1_000n),
          idempotencyKey: 'cross-tenant-reserve',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        requestGatewaySlot(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          providerAccountId: prov.result.providerAccountId,
          requestKind: 'MODEL_CALL',
          requestKey: 'cross-tenant-prov',
          idempotencyKey: 'cross-tenant-prov',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        releaseOrObserveTicket(bus, {
          companyId: companyB.companyId,
          actorPrincipalId: companyB.founderPrincipalId,
          ticketId: rpm2Queued.result.ticketId,
          outcome: 'RELEASED',
          evidenceRef: 'cross-tenant-rel',
          idempotencyKey: 'cross-tenant-rel',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('rejects mismatched leaseId in markTicketHandoff and blocks delegateEnvelope/child openEnvelope when budget_account is frozen', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Lease & Frozen Account Corp',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: { maxAgents: 5, maxRequests: 3, maxQueued: 5, maxWaitMs: 30_000 },
        idempotencyKey: 'boot-fix-round-1',
      });
      const bus = new CommandBus(pool);

      const worker = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fix-worker',
        kind: 'agent',
        name: 'Lease-Worker',
        permissions: ['step.claim', 'org.request.route'],
      });

      const createdTask = await createTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'fix-task',
        title: 'Two-Lease Task',
        steps: [
          { stepKey: 's1', title: 'Step 1' },
          { stepKey: 's2', title: 'Step 2' },
        ],
      });
      await transitionTask(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        taskId: createdTask.result.taskId,
        targetStatus: 'READY',
        expectedVersion: 1,
        idempotencyKey: 'fix-task-ready',
      });

      const s1 = createdTask.result.steps[0]!;
      const s2 = createdTask.result.steps[1]!;
      const claim1 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s1.stepId,
        idempotencyKey: 'fix-claim-1',
      });
      const claim2 = await claimStep(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        stepId: s2.stepId,
        idempotencyKey: 'fix-claim-2',
      });

      // Request ticket bound to Lease L1.
      const boundTicket = await requestGatewaySlot(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        taskId: createdTask.result.taskId,
        stepId: s1.stepId,
        runId: claim1.result.runId,
        leaseId: claim1.result.leaseId,
        requestKind: 'MODEL_CALL',
        requestKey: 'bound-lease-call',
        idempotencyKey: 'fix-slot-bound',
      });
      expect(boundTicket.result.state).toBe('RESERVED');

      // Mismatched leaseId L2 must be rejected with FENCING_EPOCH_STALE.
      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          ticketId: boundTicket.result.ticketId,
          leaseId: claim2.result.leaseId,
          fencingEpoch: claim2.result.fencingEpoch,
          idempotencyKey: 'fix-handoff-wrong-lease',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Wrong fencingEpoch on matching lease L1 must also fail with FENCING_EPOCH_STALE.
      await expectOpcErrorCode(
        markTicketHandoff(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: worker.result.principalId,
          ticketId: boundTicket.result.ticketId,
          leaseId: claim1.result.leaseId,
          fencingEpoch: claim1.result.fencingEpoch + 1,
          idempotencyKey: 'fix-handoff-wrong-epoch',
        }),
        'FENCING_EPOCH_STALE',
      );

      // Matching bound lease L1 + fencingEpoch succeeds cleanly.
      const validHandoff = await markTicketHandoff(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: worker.result.principalId,
        ticketId: boundTicket.result.ticketId,
        leaseId: claim1.result.leaseId,
        fencingEpoch: claim1.result.fencingEpoch,
        idempotencyKey: 'fix-handoff-valid',
      });
      expect(validHandoff.result.state).toBe('HANDOFF_MARKED');

      // Open two root envelopes consuming the entire 1_000_000n account cap.
      const envOverspend = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(500_000n),
        label: 'Overspend Trigger Env',
        idempotencyKey: 'fix-open-overspend',
      });
      const envHealthyParent = await openEnvelope(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        accountId: seeded.budgetAccountId,
        capMicroUsd: microUsd(500_000n),
        label: 'Healthy Unfrozen Parent Env',
        idempotencyKey: 'fix-open-parent',
      });

      const res = await reserveBudget(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envOverspend.result.envelopeId,
        amountMicroUsd: microUsd(400_000n),
        idempotencyKey: 'fix-reserve-overspend',
      });
      const settled = await settleUsage(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        envelopeId: envOverspend.result.envelopeId,
        reservationId: res.result.reservationId,
        providerAccount: 'openai:fix',
        billLine: 'fix-overspend-bill-1',
        amountMicroUsd: microUsd(700_000n),
        idempotencyKey: 'fix-settle-overspend',
      });
      expect(settled.result.accountFrozen).toBe(true);

      // Even though envHealthyParent itself is unfrozen with 500_000n free,
      // both delegateEnvelope and child openEnvelope must reject with BUDGET_EXCEEDED because budget_account is frozen.
      await expectOpcErrorCode(
        delegateEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          parentEnvelopeId: envHealthyParent.result.envelopeId,
          amountMicroUsd: microUsd(100_000n),
          label: 'Blocked Child via delegateEnvelope',
          idempotencyKey: 'fix-delegate-frozen-account',
        }),
        'BUDGET_EXCEEDED',
      );

      await expectOpcErrorCode(
        openEnvelope(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          accountId: seeded.budgetAccountId,
          parentEnvelopeId: envHealthyParent.result.envelopeId,
          capMicroUsd: microUsd(100_000n),
          label: 'Blocked Child via openEnvelope',
          idempotencyKey: 'fix-open-child-frozen-account',
        }),
        'BUDGET_EXCEEDED',
      );
    });
  });
});
