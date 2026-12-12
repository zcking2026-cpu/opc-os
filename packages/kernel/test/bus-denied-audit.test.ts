import { randomUUID } from 'node:crypto';
import {
  OpcError,
  companyId,
  principalId,
  type CompanyId,
  type PrincipalId,
} from '@opc/shared';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  CommandBus,
  DeniedAuditPersistenceError,
  executeWithDeniedAudit,
  wasDeniedAuditRecorded,
  type DeniedAuditEntry,
  type DeniedAuditFailureContext,
} from '../src/bus.js';

interface MockPrincipalSpec {
  readonly companyId: CompanyId;
  readonly principalId: PrincipalId;
  readonly kind: 'human' | 'agent' | 'service';
  readonly name: string;
  readonly active?: boolean;
  readonly agentLifecycle?: 'CREATED' | 'ACTIVE' | 'SUSPENDED' | 'QUARANTINED' | 'RETIRED' | null;
  readonly permissions: readonly string[];
}

interface CommittedAuditRow {
  readonly companyId: string;
  readonly id: string;
  readonly principalId: string | null;
  readonly operation: string;
  readonly targetType: string;
  readonly targetId: string | null;
  readonly commandReceiptId: string | null;
  readonly decision: 'ALLOW' | 'DENY';
  readonly reason: string | null;
  readonly metadata: Record<string, unknown>;
}

interface QueryResultStub {
  readonly rows: readonly Record<string, unknown>[];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createCommandBusMockPool(options: {
  readonly principals: readonly MockPrincipalSpec[];
  readonly onAuditInsert?: (row: CommittedAuditRow) => Promise<void> | void;
}): {
  readonly pool: Pool;
  readonly committedAuditRows: CommittedAuditRow[];
  readonly committedBusinessWrites: string[];
  readonly stats: { committedTx: number; rolledBackTx: number };
} {
  const principalMap = new Map<string, MockPrincipalSpec>();
  for (const spec of options.principals) {
    principalMap.set(`${spec.companyId}:${spec.principalId}`, spec);
  }

  const committedAuditRows: CommittedAuditRow[] = [];
  const committedBusinessWrites: string[] = [];
  const stats = { committedTx: 0, rolledBackTx: 0 };

  const pool = {
    async connect(): Promise<PoolClient> {
      let pendingAudits: CommittedAuditRow[] = [];
      let pendingWrites: string[] = [];

      const client = {
        async query(sql: string, params?: readonly unknown[]): Promise<QueryResultStub> {
          const trimmed = sql.trim();

          if (trimmed.startsWith('BEGIN')) {
            pendingAudits = [];
            pendingWrites = [];
            return { rows: [] };
          }
          if (trimmed === 'COMMIT') {
            committedAuditRows.push(...pendingAudits);
            committedBusinessWrites.push(...pendingWrites);
            pendingAudits = [];
            pendingWrites = [];
            stats.committedTx += 1;
            return { rows: [] };
          }
          if (trimmed === 'ROLLBACK') {
            pendingAudits = [];
            pendingWrites = [];
            stats.rolledBackTx += 1;
            return { rows: [] };
          }

          if (trimmed.includes('FROM opc.company_guard')) {
            const targetCid = String(params?.[0] ?? '');
            return {
              rows: [
                {
                  company_id: targetCid,
                  stop_epoch: 1,
                  recovery_epoch: 1,
                  stopped: false,
                  requires_dr_rearm: false,
                  dr_required_recovery_epoch: null,
                  fenced_source_permanently: false,
                  dr_handover_target_id: null,
                  dr_handover_completed: false,
                  event_seq: '1',
                  updated_at: '2026-01-01T00:00:00.000Z',
                  db_now: '2026-01-01T00:00:00.000Z',
                },
              ],
            };
          }

          if (trimmed.includes('FROM opc.principal')) {
            const cid = String(params?.[0] ?? '');
            const pid = String(params?.[1] ?? '');
            const found = principalMap.get(`${cid}:${pid}`);
            if (found === undefined) {
              return { rows: [] };
            }
            return {
              rows: [
                {
                  id: found.principalId,
                  company_id: found.companyId,
                  org_id: null,
                  kind: found.kind,
                  name: found.name,
                  agent_lifecycle: found.agentLifecycle ?? (found.kind === 'agent' ? 'ACTIVE' : null),
                  active: found.active ?? true,
                  version: 1,
                },
              ],
            };
          }

          if (trimmed.includes('FROM opc.grant_record')) {
            const cid = String(params?.[0] ?? '');
            const pid = String(params?.[1] ?? '');
            const found = principalMap.get(`${cid}:${pid}`);
            if (found === undefined) {
              return { rows: [] };
            }
            return {
              rows: found.permissions.map((permission) => ({
                permission,
                expires_at: null,
              })),
            };
          }

          if (trimmed.includes("to_regclass('opc.provider_continuity_plan')")) {
            return { rows: [{ exists: null }] };
          }

          if (trimmed.includes('FROM opc.command_receipt')) {
            return { rows: [] };
          }

          if (trimmed.includes('INSERT INTO opc.command_receipt')) {
            return { rows: [] };
          }

          if (trimmed.includes('INSERT INTO opc.audit_log')) {
            const row: CommittedAuditRow = {
              companyId: String(params?.[0] ?? ''),
              id: String(params?.[1] ?? ''),
              principalId:
                params?.[2] === null || params?.[2] === undefined ? null : String(params[2]),
              operation: String(params?.[3] ?? ''),
              targetType: String(params?.[4] ?? ''),
              targetId:
                params?.[5] === null || params?.[5] === undefined ? null : String(params[5]),
              commandReceiptId:
                params?.[6] === null || params?.[6] === undefined ? null : String(params[6]),
              decision: (params?.[7] as 'ALLOW' | 'DENY') ?? 'ALLOW',
              reason:
                params?.[8] === null || params?.[8] === undefined ? null : String(params[8]),
              metadata: JSON.parse(String(params?.[9] ?? '{}')) as Record<string, unknown>,
            };
            if (options.onAuditInsert !== undefined) {
              await options.onAuditInsert(row);
            }
            pendingAudits.push(row);
            return { rows: [] };
          }

          if (trimmed.startsWith('INSERT INTO mock_business_mutation')) {
            pendingWrites.push(String(params?.[0] ?? 'write'));
            return { rows: [] };
          }

          return { rows: [] };
        },
        release(): void {
          // no-op for unit mock
        },
      };

      return client as unknown as PoolClient;
    },
  };

  return {
    pool: pool as unknown as Pool,
    committedAuditRows,
    committedBusinessWrites,
    stats,
  };
}

describe('CommandBus DENY audit security hardening (Unit Tests A-E)', () => {
  it('Test A: isolates concurrent denials across 10 principals / 2 companies and concurrent Promise.all inside one executeWithDeniedAudit', async () => {
    const compA = companyId(randomUUID());
    const compB = companyId(randomUUID());
    const actorsA = Array.from({ length: 5 }, (_, idx) => ({
      companyId: compA,
      principalId: principalId(randomUUID()),
      kind: 'human' as const,
      name: `AlphaUser-${idx}`,
      permissions: ['capability.publish'],
    }));
    const actorsB = Array.from({ length: 5 }, (_, idx) => ({
      companyId: compB,
      principalId: principalId(randomUUID()),
      kind: 'human' as const,
      name: `BetaUser-${idx}`,
      permissions: ['capability.publish'],
    }));
    const allActors = [...actorsA, ...actorsB];

    const mock = createCommandBusMockPool({
      principals: allActors,
      onAuditInsert: async () => {
        await delay(2);
      },
    });
    const bus = new CommandBus(mock.pool);

    // A1: 10 concurrent executeWithDeniedAudit denials across 2 companies with staggered delays
    const settled = await Promise.allSettled(
      allActors.map((actor, idx) =>
        executeWithDeniedAudit(
          async (setDeniedAudit) =>
            await bus.execute({
              command: 'PublishCapability',
              companyId: actor.companyId,
              actorPrincipalId: actor.principalId,
              idempotencyKey: `unit-a1-${idx}`,
              payload: { idx },
              handler: async () => {
                await delay(((idx * 7) % 5) * 4);
                const targetId = `target-${idx}`;
                setDeniedAudit({
                  companyId: actor.companyId,
                  principalId: actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'unit_resource',
                  targetId,
                  reason: `Denied for ${actor.name}`,
                  metadata: { idx, actorName: actor.name },
                });
                throw new OpcError('FORBIDDEN', `Denied for ${actor.name}`);
              },
            }),
          bus,
          (error) =>
            error instanceof OpcError
              ? {
                  companyId: actor.companyId,
                  principalId: actor.principalId,
                  operation: 'PublishCapability',
                  targetType: 'fallback_should_not_win',
                  reason: error.message,
                }
              : null,
        ),
      ),
    );

    expect(settled.every((r) => r.status === 'rejected')).toBe(true);
    const denyRowsA1 = mock.committedAuditRows.filter((r) => r.decision === 'DENY');
    expect(denyRowsA1).toHaveLength(10);

    for (let idx = 0; idx < allActors.length; idx += 1) {
      const actor = allActors[idx]!;
      const matches = denyRowsA1.filter(
        (row) => row.companyId === actor.companyId && row.principalId === actor.principalId,
      );
      expect(matches).toHaveLength(1);
      expect(matches[0]!.targetType).toBe('unit_resource');
      expect(matches[0]!.targetId).toBe(`target-${idx}`);
      expect(matches[0]!.metadata).toMatchObject({ idx, actorName: actor.name });
    }

    // A2: Promise.all([bus.execute(A), bus.execute(B)]) inside ONE executeWithDeniedAudit scoped to A
    // Deterministic Promise barriers prove: B rejects -> Promise.all & executeWithDeniedAudit settle
    // and dispose slot -> ONLY THEN release A -> A rolls back with FORBIDDEN and STILL retains stagedA.
    const beforeCount = mock.committedAuditRows.length;
    const actorA0 = actorsA[0]!;
    const actorB0 = actorsB[0]!;
    const stagedA: DeniedAuditEntry = {
      companyId: actorA0.companyId,
      principalId: actorA0.principalId,
      operation: 'PublishCapability',
      targetType: 'shared_slot_a',
      targetId: 'only-for-a',
      reason: 'Staged for A only',
      metadata: { owner: 'A' },
    };

    let markAStarted!: () => void;
    const aStartedBarrier = new Promise<void>((resolve) => {
      markAStarted = resolve;
    });
    let releaseA!: () => void;
    const aReleaseBarrier = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let markBSettledWrapper!: () => void;
    const bSettledWrapperBarrier = new Promise<void>((resolve) => {
      markBSettledWrapper = resolve;
    });

    let execASettled!: Promise<void>;
    const wrapperPromise = executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit(stagedA);
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: actorA0.companyId,
          actorPrincipalId: actorA0.principalId,
          idempotencyKey: 'unit-a2-a',
          payload: { who: 'A' },
          handler: async () => {
            markAStarted();
            await aReleaseBarrier;
            throw new OpcError('FORBIDDEN', 'A denied');
          },
        });
        execASettled = execA.then(
          () => undefined,
          () => undefined,
        );
        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: actorB0.companyId,
          actorPrincipalId: actorB0.principalId,
          idempotencyKey: 'unit-a2-b',
          payload: { who: 'B' },
          deniedAuditTarget: {
            targetType: 'domain_b',
            targetId: 'only-for-b',
            metadata: { owner: 'B' },
          },
          handler: async () => {
            await aStartedBarrier;
            throw new OpcError('FORBIDDEN', 'B denied');
          },
        });
        const [resA] = await Promise.all([execA, execB]);
        return resA;
      },
      bus,
      () => ({
        companyId: actorA0.companyId,
        principalId: actorA0.principalId,
        operation: 'PublishCapability',
        targetType: 'outer_on_caught_a',
        reason: 'Outer A fallback',
      }),
    )
      .catch((err: unknown) => err)
      .finally(() => {
        markBSettledWrapper();
      });

    await bSettledWrapperBarrier;
    const caughtA2 = await wrapperPromise;
    expect(caughtA2).toBeInstanceOf(OpcError);

    // At this exact point, executeWithDeniedAudit has ALREADY settled & disposed its slot.
    // Only B's DENY row has committed; A is still blocked inside its handler.
    expect(
      mock.committedAuditRows.slice(beforeCount).filter((r) => r.decision === 'DENY'),
    ).toHaveLength(1);

    releaseA();
    await execASettled;

    const newRows = mock.committedAuditRows.slice(beforeCount).filter((r) => r.decision === 'DENY');
    expect(newRows).toHaveLength(2);

    const rowForA = newRows.find(
      (r) => r.companyId === actorA0.companyId && r.principalId === actorA0.principalId,
    );
    const rowForB = newRows.find(
      (r) => r.companyId === actorB0.companyId && r.principalId === actorB0.principalId,
    );
    expect(rowForA).toBeDefined();
    expect(rowForA!.targetType).toBe('shared_slot_a');
    expect(rowForA!.targetId).toBe('only-for-a');
    expect(rowForA!.metadata).toMatchObject({ owner: 'A' });
    expect(rowForB).toBeDefined();
    expect(rowForB!.targetType).toBe('domain_b');
    expect(rowForB!.targetId).toBe('only-for-b');
    expect(rowForB!.metadata).toMatchObject({ owner: 'B' });

    // A2b: In-flight setDeniedAudit staged DURING A's handler (overwritten by B, then wrapper disposed by B)
    // is STILL retained by A through command-owned capture when A is released after wrapper settlement.
    const beforeA2b = mock.committedAuditRows.length;
    let markA2bStaged!: () => void;
    const a2bStagedBarrier = new Promise<void>((resolve) => {
      markA2bStaged = resolve;
    });
    let releaseA2b!: () => void;
    const a2bReleaseBarrier = new Promise<void>((resolve) => {
      releaseA2b = resolve;
    });
    let execA2bSettled!: Promise<void>;

    const caughtA2b = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: actorA0.companyId,
          actorPrincipalId: actorA0.principalId,
          idempotencyKey: 'unit-a2b-a',
          payload: { who: 'A2b' },
          handler: async () => {
            setDeniedAudit({
              companyId: actorA0.companyId,
              principalId: actorA0.principalId,
              operation: 'PublishCapability',
              targetType: 'in_flight_slot_a',
              targetId: 'in-flight-only-a',
              reason: 'Staged during A tx',
              metadata: { stage: 'during_tx' },
            });
            markA2bStaged();
            await a2bReleaseBarrier;
            throw new OpcError('FORBIDDEN', 'A2b denied');
          },
        });
        execA2bSettled = execA.then(
          () => undefined,
          () => undefined,
        );
        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: actorB0.companyId,
          actorPrincipalId: actorB0.principalId,
          idempotencyKey: 'unit-a2b-b',
          payload: { who: 'B2b' },
          handler: async () => {
            await a2bStagedBarrier;
            setDeniedAudit({
              companyId: actorB0.companyId,
              principalId: actorB0.principalId,
              operation: 'PublishCapability',
              targetType: 'in_flight_slot_b',
              targetId: 'in-flight-only-b',
              reason: 'Staged during B tx',
              metadata: { stage: 'b_overwrote_slot' },
            });
            throw new OpcError('FORBIDDEN', 'B2b denied');
          },
        });
        const [resA] = await Promise.all([execA, execB]);
        return resA;
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtA2b).toBeInstanceOf(OpcError);
    releaseA2b();
    await execA2bSettled;

    const a2bRows = mock.committedAuditRows.slice(beforeA2b).filter((r) => r.decision === 'DENY');
    expect(a2bRows).toHaveLength(2);
    expect(
      a2bRows.find((r) => r.companyId === actorA0.companyId && r.principalId === actorA0.principalId),
    ).toMatchObject({
      targetType: 'in_flight_slot_a',
      targetId: 'in-flight-only-a',
      metadata: { stage: 'during_tx' },
    });
    expect(
      a2bRows.find((r) => r.companyId === actorB0.companyId && r.principalId === actorB0.principalId),
    ).toMatchObject({
      targetType: 'in_flight_slot_b',
      targetId: 'in-flight-only-b',
      metadata: { stage: 'b_overwrote_slot' },
    });
  });

  it('Test B: eliminates nested ALS / nested bus.execute cross-principal hijacking and preserves outer staged entries on inner success (B1-B4)', async () => {
    const compA = companyId(randomUUID());
    const compB = companyId(randomUUID());
    const userA = principalId(randomUUID());
    const userB = principalId(randomUUID());

    const mock = createCommandBusMockPool({
      principals: [
        {
          companyId: compA,
          principalId: userA,
          kind: 'human',
          name: 'UserA',
          permissions: ['capability.publish'],
        },
        {
          companyId: compB,
          principalId: userB,
          kind: 'human',
          name: 'UserB',
          permissions: ['capability.publish'],
        },
      ],
    });
    const bus = new CommandBus(mock.pool);

    // B1: outer executeWithDeniedAudit (User A, Company A) -> inner bus.execute (User B, Company B) throws FORBIDDEN
    const outerOnCaughtB1 = vi.fn(
      (error: unknown): DeniedAuditEntry | null =>
        error instanceof OpcError
          ? {
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'outer_a_hijack',
              reason: error.message,
            }
          : null,
    );

    const errB1 = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'staged_a_must_not_hijack_b',
          reason: 'Should never be attributed to B',
        });
        return await bus.execute({
          command: 'PublishCapability',
          companyId: compB,
          actorPrincipalId: userB,
          idempotencyKey: 'unit-b1-inner',
          payload: { case: 'B1' },
          deniedAuditTarget: { targetType: 'inner_b_target', targetId: 'b1' },
          handler: async () => {
            throw new OpcError('FORBIDDEN', 'Inner B1 forbidden');
          },
        });
      },
      bus,
      outerOnCaughtB1,
    ).catch((e: unknown) => e);

    expect(errB1).toBeInstanceOf(OpcError);
    // Outer onCaught may be probed by Priority 4, but its mismatching (A, A) entry MUST be rejected
    // and outer executeWithDeniedAudit MUST NOT invoke it again or write any (A, A) row.
    expect(outerOnCaughtB1.mock.calls.length).toBeLessThanOrEqual(1);
    const b1Rows = mock.committedAuditRows.filter((r) => r.decision === 'DENY');
    expect(b1Rows).toHaveLength(1);
    expect(b1Rows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'inner_b_target',
      targetId: 'b1',
    });
    expect(b1Rows.filter((r) => r.companyId === compA || r.principalId === userA)).toHaveLength(0);

    // B1b: outer bus.execute(A) resolveAuthContext -> nested bus.execute(B) throws FORBIDDEN -> 1 row for (B, B), 0 for (A, A)
    const beforeB1b = mock.committedAuditRows.length;
    const errB1b = await bus
      .execute({
        command: 'PublishCapability',
        companyId: compA,
        actorPrincipalId: userA,
        idempotencyKey: 'unit-b1b-outer',
        payload: { case: 'B1b-outer' },
        resolveAuthContext: async () => {
          await bus.execute({
            command: 'PublishCapability',
            companyId: compB,
            actorPrincipalId: userB,
            idempotencyKey: 'unit-b1b-inner',
            payload: { case: 'B1b-inner' },
            deniedAuditTarget: { targetType: 'resolve_auth_inner_b', targetId: 'b1b' },
            handler: async () => {
              throw new OpcError('FORBIDDEN', 'Inner B1b forbidden in resolveAuthContext');
            },
          });
          return {};
        },
        handler: async () => ({ result: 'unreachable' }),
      })
      .catch((e: unknown) => e);

    expect(errB1b).toBeInstanceOf(OpcError);
    const b1bRows = mock.committedAuditRows.slice(beforeB1b).filter((r) => r.decision === 'DENY');
    expect(b1bRows).toHaveLength(1);
    expect(b1bRows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'resolve_auth_inner_b',
      targetId: 'b1b',
    });

    // B2: outer bus.execute (A) handler -> inner bus.execute (B) throws FORBIDDEN
    const beforeB2 = mock.committedAuditRows.length;
    const errB2 = await bus
      .execute({
        command: 'PublishCapability',
        companyId: compA,
        actorPrincipalId: userA,
        idempotencyKey: 'unit-b2-outer',
        payload: { case: 'B2-outer' },
        handler: async (tx) => {
          await tx.client.query('INSERT INTO mock_business_mutation VALUES ($1)', ['b2-outer-write']);
          await bus.execute({
            command: 'PublishCapability',
            companyId: compB,
            actorPrincipalId: userB,
            idempotencyKey: 'unit-b2-inner',
            payload: { case: 'B2-inner' },
            deniedAuditTarget: { targetType: 'inner_b2', targetId: 'b2-id' },
            handler: async () => {
              throw new OpcError('FORBIDDEN', 'Inner B2 forbidden');
            },
          });
          return { result: 'unreachable' };
        },
      })
      .catch((e: unknown) => e);

    expect(errB2).toBeInstanceOf(OpcError);
    expect(mock.committedBusinessWrites).not.toContain('b2-outer-write');
    const b2Rows = mock.committedAuditRows.slice(beforeB2).filter((r) => r.decision === 'DENY');
    expect(b2Rows).toHaveLength(1);
    expect(b2Rows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'inner_b2',
      targetId: 'b2-id',
    });

    // B3: outer setDeniedAudit(entryA) -> inner bus.execute succeeds -> outer throws -> entryA preserved & recorded
    const beforeB3 = mock.committedAuditRows.length;
    const errB3 = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'preserved_outer_a',
          targetId: 'b3-outer-id',
          reason: 'Outer entry preserved across inner success',
          metadata: { stage: 'outer_after_inner_ok' },
        });

        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-b3-inner-ok',
          payload: { case: 'B3-inner-ok' },
          handler: async () => ({ result: { ok: true } }),
        });

        throw new OpcError('IDEMPOTENCY_CONFLICT', 'Outer threw after inner succeeded');
      },
      bus,
    ).catch((e: unknown) => e);

    expect(errB3).toBeInstanceOf(OpcError);
    const b3DenyRows = mock.committedAuditRows.slice(beforeB3).filter((r) => r.decision === 'DENY');
    expect(b3DenyRows).toHaveLength(1);
    expect(b3DenyRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'preserved_outer_a',
      targetId: 'b3-outer-id',
      metadata: { stage: 'outer_after_inner_ok' },
    });

    // B4: nested executeWithDeniedAudit where inner bus.execute(B) throws non-audited IDEMPOTENCY_CONFLICT
    // while outer onCaught audits IDEMPOTENCY_CONFLICT for User A -> 0 misattributed rows to User A!
    const beforeB4 = mock.committedAuditRows.length;
    const errB4 = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async () =>
            await bus.execute({
              command: 'PublishCapability',
              companyId: compB,
              actorPrincipalId: userB,
              idempotencyKey: 'unit-b4-inner',
              payload: { case: 'B4' },
              handler: async () => {
                throw new OpcError('IDEMPOTENCY_CONFLICT', 'Inner B4 idempotency conflict');
              },
            }),
          bus,
        ),
      bus,
      (error) =>
        error instanceof OpcError && error.code === 'IDEMPOTENCY_CONFLICT'
          ? {
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'misattributed_to_a',
              reason: error.message,
            }
          : null,
    ).catch((e: unknown) => e);

    expect(errB4).toBeInstanceOf(OpcError);
    expect((errB4 as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');
    const b4DenyRows = mock.committedAuditRows.slice(beforeB4).filter((r) => r.decision === 'DENY');
    expect(b4DenyRows).toHaveLength(0);
  });

  it('Test C: multi-layer exception catching preserves exact OpcError identity, rich domain metadata, and strictly 1 DENY row', async () => {
    const cid = companyId(randomUUID());
    const uid = principalId(randomUUID());
    const mock = createCommandBusMockPool({
      principals: [
        {
          companyId: cid,
          principalId: uid,
          kind: 'human',
          name: 'MultiLayerUser',
          permissions: ['capability.publish'],
        },
      ],
    });
    const bus = new CommandBus(mock.pool);

    const originalError = new OpcError('FORBIDDEN', 'Handler rejected policy drift', {
      existingId: 'att-42',
    });
    const eagerFallbackSpy = vi.fn(
      (error: unknown): DeniedAuditEntry | null =>
        error instanceof OpcError
          ? {
              companyId: cid,
              principalId: uid,
              operation: 'PublishCapability',
              targetType: 'generic_fallback',
              targetId: null,
              reason: error.message,
              metadata: { generic: true },
            }
          : null,
    );

    const runServiceLayer = async (
      setDeniedAudit: (entry: DeniedAuditEntry) => void,
    ) => {
      try {
        return await bus.execute({
          command: 'PublishCapability',
          companyId: cid,
          actorPrincipalId: uid,
          idempotencyKey: 'unit-c-1',
          payload: { action: 'drift_check' },
          handler: async () => {
            setDeniedAudit({
              companyId: cid,
              principalId: uid,
              operation: 'PublishCapability',
              targetType: 'attention_item',
              targetId: 'att-42',
              reason: 'Handler rejected policy drift',
              metadata: {
                expectedParamsHash: 'aaa',
                actualParamsHash: 'bbb',
              },
            });
            throw originalError;
          },
        });
      } catch (err) {
        // Service-layer catch-and-rethrow must preserve exact identity and not duplicate audit
        throw err;
      }
    };

    const caught = await executeWithDeniedAudit(
      async (setDeniedAudit) => await runServiceLayer(setDeniedAudit),
      bus,
      eagerFallbackSpy,
    ).catch((e: unknown) => e);

    expect(caught).toBe(originalError);
    expect(wasDeniedAuditRecorded(originalError)).toBe(true);
    expect(eagerFallbackSpy).not.toHaveBeenCalled();

    const denyRows = mock.committedAuditRows.filter((r) => r.decision === 'DENY');
    expect(denyRows).toHaveLength(1);
    expect(denyRows[0]).toMatchObject({
      companyId: cid,
      principalId: uid,
      operation: 'PublishCapability',
      targetType: 'attention_item',
      targetId: 'att-42',
      reason: 'Handler rejected policy drift',
      metadata: {
        expectedParamsHash: 'aaa',
        actualParamsHash: 'bbb',
      },
    });

    // Empty-message FORBIDDEN normalizes fallback reason to error.code instead of failing VALIDATION_ERROR
    const beforeEmpty = mock.committedAuditRows.length;
    const emptyMsgErr = new OpcError('FORBIDDEN', '   ');
    const caughtEmpty = await bus
      .execute({
        command: 'PublishCapability',
        companyId: cid,
        actorPrincipalId: uid,
        idempotencyKey: 'unit-c-empty-msg',
        payload: {},
        handler: async () => {
          throw emptyMsgErr;
        },
      })
      .catch((e: unknown) => e);
    expect(caughtEmpty).toBe(emptyMsgErr);
    expect(wasDeniedAuditRecorded(emptyMsgErr)).toBe(true);
    const emptyRows = mock.committedAuditRows.slice(beforeEmpty).filter((r) => r.decision === 'DENY');
    expect(emptyRows).toHaveLength(1);
    expect(emptyRows[0]!.reason).toBe('FORBIDDEN');

    // Manual recordDeniedAudit(entry, associatedError) marks associatedError upon commit
    const manualErr = new OpcError('FORBIDDEN', 'Manual denial');
    expect(wasDeniedAuditRecorded(manualErr)).toBe(false);
    await bus.recordDeniedAudit(
      {
        companyId: cid,
        principalId: uid,
        operation: 'PublishCapability',
        targetType: 'manual_target',
        reason: manualErr.message,
      },
      manualErr,
    );
    expect(wasDeniedAuditRecorded(manualErr)).toBe(true);

    // preflightAuthorizeAndCheckReceipt preserves rich setDeniedAudit and prevents outer duplicate
    const beforePreflight = mock.committedAuditRows.length;
    const preflightErr = new OpcError('FORBIDDEN', 'Preflight rejected');
    const preflightFallbackSpy = vi.fn(() => null);
    const caughtPreflight = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        await bus.preflightAuthorizeAndCheckReceipt({
          command: 'PublishCapability',
          companyId: cid,
          actorPrincipalId: uid,
          idempotencyKey: 'unit-c-preflight',
          payload: {},
          preflightCheck: async () => {
            setDeniedAudit({
              companyId: cid,
              principalId: uid,
              operation: 'PublishCapability',
              targetType: 'preflight_target',
              targetId: 'pf-1',
              reason: preflightErr.message,
            });
            throw preflightErr;
          },
        });
        throw new Error('unreachable');
      },
      bus,
      preflightFallbackSpy,
    ).catch((e: unknown) => e);
    expect(caughtPreflight).toBe(preflightErr);
    expect(wasDeniedAuditRecorded(preflightErr)).toBe(true);
    expect(preflightFallbackSpy).not.toHaveBeenCalled();
    const preflightRows = mock.committedAuditRows
      .slice(beforePreflight)
      .filter((r) => r.decision === 'DENY');
    expect(preflightRows).toHaveLength(1);
    expect(preflightRows[0]).toMatchObject({
      companyId: cid,
      principalId: uid,
      targetType: 'preflight_target',
      targetId: 'pf-1',
    });
  });

  it('Test D: fails closed with DeniedAuditPersistenceError on DB ECONNREFUSED, PG 42P01, and BigInt VALIDATION_ERROR while rolling back business tx', async () => {
    const cid = companyId(randomUUID());
    const uid = principalId(randomUUID());

    // D1: ECONNREFUSED on audit insert
    const failureEvents: DeniedAuditFailureContext[] = [];
    const econnErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:54329 secret=sk-leak'), {
      code: 'ECONNREFUSED',
    });
    const mockD1 = createCommandBusMockPool({
      principals: [
        {
          companyId: cid,
          principalId: uid,
          kind: 'human',
          name: 'FailClosedUser',
          permissions: ['capability.publish'],
        },
      ],
      onAuditInsert: (row) => {
        if (row.decision === 'DENY') {
          throw econnErr;
        }
      },
    });
    const busD1 = new CommandBus(mockD1.pool, {
      onDeniedAuditFailure: (ctx) => {
        failureEvents.push(ctx);
      },
    });

    const origErrD1 = new OpcError('FORBIDDEN', 'Policy denied D1');
    const outerOnCaughtD1 = vi.fn(() => ({
      companyId: cid,
      principalId: uid,
      operation: 'PublishCapability',
      targetType: 'outer_should_not_run',
      reason: 'should not run',
    }));

    const caughtD1 = await executeWithDeniedAudit(
      async (setDeniedAudit) =>
        await busD1.execute({
          command: 'PublishCapability',
          companyId: cid,
          actorPrincipalId: uid,
          idempotencyKey: 'unit-d1',
          payload: {},
          deniedAuditTarget: { targetType: 'policy_gate', targetId: 'gate-1' },
          handler: async (tx) => {
            await tx.client.query('INSERT INTO mock_business_mutation VALUES ($1)', ['d1-write']);
            setDeniedAudit({
              companyId: cid,
              principalId: uid,
              operation: 'PublishCapability',
              targetType: 'policy_gate',
              targetId: 'gate-1',
              reason: origErrD1.message,
              metadata: { gate: 'd1' },
            });
            throw origErrD1;
          },
        }),
      busD1,
      outerOnCaughtD1,
    ).catch((e: unknown) => e);

    expect(caughtD1).toBeInstanceOf(DeniedAuditPersistenceError);
    expect(caughtD1).not.toBeInstanceOf(OpcError);
    const persistErrD1 = caughtD1 as DeniedAuditPersistenceError;
    expect(persistErrD1.name).toBe('DeniedAuditPersistenceError');
    expect(persistErrD1.originalError).toBe(origErrD1);
    expect(persistErrD1.auditError).toBe(econnErr);
    expect(persistErrD1.cause).toBe(econnErr);
    expect(persistErrD1.entry.operation).toBe('PublishCapability');
    expect(persistErrD1.entry.companyId).toBe(cid);
    expect(persistErrD1.message).toContain('PublishCapability');
    expect(persistErrD1.message).toContain('policy_gate:gate-1');
    expect(persistErrD1.message).not.toContain('sk-leak');
    expect(persistErrD1.message).not.toContain('ECONNREFUSED');
    expect(wasDeniedAuditRecorded(origErrD1)).toBe(false);
    expect(mockD1.committedBusinessWrites).toHaveLength(0);
    expect(mockD1.stats.rolledBackTx).toBeGreaterThanOrEqual(2);
    expect(failureEvents).toHaveLength(1);
    expect(failureEvents[0]!.originalError).toBe(origErrD1);
    expect(failureEvents[0]!.auditError).toBe(econnErr);
    expect(outerOnCaughtD1).not.toHaveBeenCalled();

    // D2: PG 42P01 with no onDeniedAuditFailure configured -> emits structured warning with OPC_DENIED_AUDIT_PERSISTENCE_FAILED
    const pg42p01 = Object.assign(new Error('relation "opc.audit_log" does not exist'), {
      code: '42P01',
    });
    const mockD2 = createCommandBusMockPool({
      principals: [
        {
          companyId: cid,
          principalId: uid,
          kind: 'human',
          name: 'WarnUser',
          permissions: ['capability.publish'],
        },
      ],
      onAuditInsert: (row) => {
        if (row.decision === 'DENY') {
          throw pg42p01;
        }
      },
    });
    const busD2 = new CommandBus(mockD2.pool);
    const emitWarningSpy = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    try {
      const origErrD2 = new OpcError('FORBIDDEN', 'Policy denied D2');
      const caughtD2 = await busD2
        .execute({
          command: 'PublishCapability',
          companyId: cid,
          actorPrincipalId: uid,
          idempotencyKey: 'unit-d2',
          payload: {},
          handler: async () => {
            throw origErrD2;
          },
        })
        .catch((e: unknown) => e);

      expect(caughtD2).toBeInstanceOf(DeniedAuditPersistenceError);
      expect((caughtD2 as DeniedAuditPersistenceError).auditError).toBe(pg42p01);
      expect(wasDeniedAuditRecorded(origErrD2)).toBe(false);
      expect(emitWarningSpy).toHaveBeenCalledTimes(1);
      expect(emitWarningSpy).toHaveBeenCalledWith(
        expect.stringContaining('PublishCapability'),
        { code: 'OPC_DENIED_AUDIT_PERSISTENCE_FAILED' },
      );
    } finally {
      emitWarningSpy.mockRestore();
    }

    // D3: Non-serializable BigInt in metadata -> VALIDATION_ERROR wrapped in DeniedAuditPersistenceError
    const failureEventsD3: DeniedAuditFailureContext[] = [];
    const mockD3 = createCommandBusMockPool({
      principals: [
        {
          companyId: cid,
          principalId: uid,
          kind: 'human',
          name: 'BigIntMetaUser',
          permissions: ['capability.publish'],
        },
      ],
    });
    const busD3 = new CommandBus(mockD3.pool, {
      onDeniedAuditFailure: (ctx) => {
        failureEventsD3.push(ctx);
      },
    });

    const origErrD3 = new OpcError('FORBIDDEN', 'Denied with unserializable metadata');
    const outerOnCaughtD3 = vi.fn(() => null);
    const caughtD3 = await executeWithDeniedAudit(
      async (setDeniedAudit) =>
        await busD3.execute({
          command: 'PublishCapability',
          companyId: cid,
          actorPrincipalId: uid,
          idempotencyKey: 'unit-d3',
          payload: {},
          handler: async (tx) => {
            await tx.client.query('INSERT INTO mock_business_mutation VALUES ($1)', ['d3-write']);
            setDeniedAudit({
              companyId: cid,
              principalId: uid,
              operation: 'PublishCapability',
              targetType: 'bigint_meta_target',
              reason: origErrD3.message,
              metadata: { rawAmount: 42n as unknown },
            });
            throw origErrD3;
          },
        }),
      busD3,
      outerOnCaughtD3,
    ).catch((e: unknown) => e);

    expect(caughtD3).toBeInstanceOf(DeniedAuditPersistenceError);
    const persistErrD3 = caughtD3 as DeniedAuditPersistenceError;
    expect(persistErrD3.originalError).toBe(origErrD3);
    expect(persistErrD3.auditError).toBeInstanceOf(OpcError);
    expect((persistErrD3.auditError as OpcError).code).toBe('VALIDATION_ERROR');
    expect(persistErrD3.cause).toBe(persistErrD3.auditError);
    expect(wasDeniedAuditRecorded(origErrD3)).toBe(false);
    expect(mockD3.committedBusinessWrites).toHaveLength(0);
    expect(failureEventsD3).toHaveLength(1);
    expect(outerOnCaughtD3).not.toHaveBeenCalled();

    // D4: Direct executeWithDeniedAudit persistence failure + throwing onDeniedAuditFailure callback
    const directCallbackCalls: DeniedAuditFailureContext[] = [];
    const busD4 = new CommandBus(mockD1.pool, {
      onDeniedAuditFailure: (ctx) => {
        directCallbackCalls.push(ctx);
        throw new Error('metrics sink crashed');
      },
    });
    const origErrD4 = new OpcError('FORBIDDEN', 'Pre-bus direct deny D4');
    const outerOuterOnCaughtD4 = vi.fn(() => ({
      companyId: cid,
      principalId: uid,
      operation: 'PublishCapability',
      targetType: 'outer_outer_should_not_run',
      reason: 'should not run',
    }));
    const caughtD4 = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setDeniedAudit) => {
            setDeniedAudit({
              companyId: cid,
              principalId: uid,
              operation: 'PublishCapability',
              targetType: 'direct_gate',
              targetId: 'gate-4',
              reason: origErrD4.message,
            });
            throw origErrD4;
          },
          busD4,
        ),
      busD4,
      outerOuterOnCaughtD4,
    ).catch((e: unknown) => e);

    expect(caughtD4).toBeInstanceOf(DeniedAuditPersistenceError);
    expect((caughtD4 as DeniedAuditPersistenceError).originalError).toBe(origErrD4);
    expect((caughtD4 as DeniedAuditPersistenceError).auditError).toBe(econnErr);
    expect(wasDeniedAuditRecorded(origErrD4)).toBe(false);
    expect(directCallbackCalls).toHaveLength(1);
    expect(outerOuterOnCaughtD4).not.toHaveBeenCalled();
  });

  it('Test E: handles duplicate Error objects, thrown primitives/functions, post-settlement detached promises, and 500-denial burst cleanup', async () => {
    const compA = companyId(randomUUID());
    const compB = companyId(randomUUID());
    const userA = principalId(randomUUID());
    const userB = principalId(randomUUID());

    const mock = createCommandBusMockPool({
      principals: [
        {
          companyId: compA,
          principalId: userA,
          kind: 'human',
          name: 'UserA',
          permissions: ['capability.publish'],
        },
        {
          companyId: compB,
          principalId: userB,
          kind: 'human',
          name: 'UserB',
          permissions: ['capability.publish'],
        },
      ],
    });
    const bus = new CommandBus(mock.pool);

    // E1: Duplicate Error object rethrown across multiple layers (nested executeWithDeniedAudit + nested bus.execute)
    const sharedErr = new OpcError('FORBIDDEN', 'Shared error across layers');
    const caughtE1 = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async () =>
            await bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-e1-outer',
              payload: {},
              handler: async () =>
                await bus.execute({
                  command: 'PublishCapability',
                  companyId: compA,
                  actorPrincipalId: userA,
                  idempotencyKey: 'unit-e1-inner',
                  payload: {},
                  handler: async () => {
                    throw sharedErr;
                  },
                }),
            }),
          bus,
          () => ({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'inner_dup',
            reason: 'dup',
          }),
        ),
      bus,
      () => ({
        companyId: compA,
        principalId: userA,
        operation: 'PublishCapability',
        targetType: 'outer_dup',
        reason: 'dup',
      }),
    ).catch((e: unknown) => e);

    expect(caughtE1).toBe(sharedErr);
    expect(mock.committedAuditRows.filter((r) => r.decision === 'DENY')).toHaveLength(1);

    // E2: Non-object thrown primitives ("FORBIDDEN", null, 403, undefined) + function -> strictly 1 row each
    const thrownValues: readonly unknown[] = [
      'FORBIDDEN',
      null,
      403,
      undefined,
      function thrownFnError() {
        return 'fn';
      },
    ];

    for (let i = 0; i < thrownValues.length; i += 1) {
      const value = thrownValues[i];
      const before = mock.committedAuditRows.length;
      let caught: unknown = Symbol('not-thrown');
      try {
        await executeWithDeniedAudit(
          async () =>
            await executeWithDeniedAudit(
              async () =>
                await bus.execute({
                  command: 'PublishCapability',
                  companyId: compA,
                  actorPrincipalId: userA,
                  idempotencyKey: `unit-e2-${i}`,
                  payload: { i },
                  handler: async () => {
                    throw value;
                  },
                }),
              bus,
              () => ({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: `primitive_case_${i}`,
                reason: `Caught value ${i}`,
              }),
            ),
          bus,
          () => ({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: `outer_primitive_dup_${i}`,
            reason: `Outer dup ${i}`,
          }),
        );
      } catch (err) {
        caught = err;
      }

      expect(Object.is(caught, value)).toBe(true);
      const added = mock.committedAuditRows.slice(before).filter((r) => r.decision === 'DENY');
      expect(added).toHaveLength(1);
      expect(added[0]!.targetType).toBe(`primitive_case_${i}`);
      if (typeof value === 'function') {
        expect(wasDeniedAuditRecorded(value)).toBe(true);
      } else {
        expect(wasDeniedAuditRecorded(value)).toBe(false);
      }
    }

    // E3: Detached/unawaited promise firing AFTER executeWithDeniedAudit settled -> disposed slot ignored, 0 cross-attribution
    const beforeE3 = mock.committedAuditRows.length;
    let releaseDetached!: () => void;
    const detachedGate = new Promise<void>((resolve) => {
      releaseDetached = resolve;
    });
    let detachedDone!: Promise<unknown>;

    const outerOnCaughtE3 = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'disposed_slot_leak',
      reason: 'Should never fire after settlement',
    }));

    await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        detachedDone = (async () => {
          await detachedGate;
          setDeniedAudit({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'late_set_after_dispose',
            reason: 'Must be ignored',
          });
          return await bus
            .execute({
              command: 'PublishCapability',
              companyId: compB,
              actorPrincipalId: userB,
              idempotencyKey: 'unit-e3-detached-b',
              payload: {},
              deniedAuditTarget: { targetType: 'detached_b', targetId: 'b-detached' },
              handler: async () => {
                throw new OpcError('FORBIDDEN', 'Detached B denied');
              },
            })
            .catch((err: unknown) => err);
        })();

        return await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-e3-main-a',
          payload: {},
          handler: async () => ({ result: { ok: true } }),
        });
      },
      bus,
      outerOnCaughtE3,
    );

    // Outer executeWithDeniedAudit is now settled and its slot is disposed.
    releaseDetached();
    const detachedErr = await detachedDone;
    expect(detachedErr).toBeInstanceOf(OpcError);
    expect(outerOnCaughtE3).not.toHaveBeenCalled();

    const e3DenyRows = mock.committedAuditRows.slice(beforeE3).filter((r) => r.decision === 'DENY');
    expect(e3DenyRows).toHaveLength(1);
    expect(e3DenyRows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'detached_b',
      targetId: 'b-detached',
    });

    // E4: Burst of 500 denials confirming slot disposal & exact count with zero duplicate/stale bleed
    const beforeBurst = mock.committedAuditRows.length;
    const burstSize = 500;
    const burstResults = await Promise.allSettled(
      Array.from({ length: burstSize }, (_, i) => {
        const useA = i % 2 === 0;
        const cid = useA ? compA : compB;
        const uid = useA ? userA : userB;
        let capturedSetDenied!: (entry: DeniedAuditEntry) => void;
        return executeWithDeniedAudit(
          async (setDeniedAudit) => {
            capturedSetDenied = setDeniedAudit;
            return await bus.execute({
              command: 'PublishCapability',
              companyId: cid,
              actorPrincipalId: uid,
              idempotencyKey: `unit-e4-burst-${i}`,
              payload: { i },
              handler: async () => {
                setDeniedAudit({
                  companyId: cid,
                  principalId: uid,
                  operation: 'PublishCapability',
                  targetType: 'burst_item',
                  targetId: `burst-${i}`,
                  reason: `Burst deny ${i}`,
                });
                throw new OpcError('FORBIDDEN', `Burst deny ${i}`);
              },
            });
          },
          bus,
        ).finally(() => {
          // Attempting to write to disposed setter after completion must be a safe no-op
          capturedSetDenied({
            companyId: cid,
            principalId: uid,
            operation: 'PublishCapability',
            targetType: 'post_dispose_noop',
            reason: 'No-op',
          });
        });
      }),
    );

    expect(burstResults.every((r) => r.status === 'rejected')).toBe(true);
    const burstDenyRows = mock.committedAuditRows
      .slice(beforeBurst)
      .filter((r) => r.decision === 'DENY');
    expect(burstDenyRows).toHaveLength(burstSize);
    expect(burstDenyRows.some((r) => r.targetType === 'post_dispose_noop')).toBe(false);
    const companyACount = burstDenyRows.filter((r) => r.companyId === compA).length;
    const companyBCount = burstDenyRows.filter((r) => r.companyId === compB).length;
    expect(companyACount).toBe(250);
    expect(companyBCount).toBe(250);
  });

  it('Test F: primitive-value deduplication never suppresses distinct sequential/concurrent/multi-principal DENY rows inside one executeWithDeniedAudit (F-002)', async () => {
    const compA = companyId(randomUUID());
    const compB = companyId(randomUUID());
    const userA = principalId(randomUUID());
    const userB = principalId(randomUUID());

    const mock = createCommandBusMockPool({
      principals: [
        {
          companyId: compA,
          principalId: userA,
          kind: 'human',
          name: 'PrimitiveUserA',
          permissions: ['capability.publish'],
        },
        {
          companyId: compB,
          principalId: userB,
          kind: 'human',
          name: 'PrimitiveUserB',
          permissions: ['capability.publish'],
        },
      ],
    });
    const bus = new CommandBus(mock.pool);

    // F1a: Same principal, sequential inside ONE live executeWithDeniedAudit:
    // Command 1 throws "FORBIDDEN" (caught & handled), Command 2 independently throws "FORBIDDEN" -> 2 DENY rows (onCaught path)
    let onCaughtSeqCount = 0;
    const caughtF1a = await executeWithDeniedAudit(
      async () => {
        try {
          await bus.execute({
            command: 'PublishCapability',
            companyId: compA,
            actorPrincipalId: userA,
            idempotencyKey: 'unit-f1a-1',
            payload: { step: 1 },
            handler: async () => {
              throw 'FORBIDDEN';
            },
          });
        } catch (err) {
          expect(err).toBe('FORBIDDEN');
        }

        return await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-f1a-2',
          payload: { step: 2 },
          handler: async () => {
            throw 'FORBIDDEN';
          },
        });
      },
      bus,
      (error) => {
        if (error !== 'FORBIDDEN') {
          return null;
        }
        onCaughtSeqCount += 1;
        return {
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: `primitive_same_principal_${onCaughtSeqCount}`,
          targetId: `seq-${onCaughtSeqCount}`,
          reason: `Sequential primitive denial ${onCaughtSeqCount}`,
        };
      },
    ).catch((e: unknown) => e);

    expect(caughtF1a).toBe('FORBIDDEN');
    const f1aRows = mock.committedAuditRows.filter((r) => r.decision === 'DENY');
    expect(f1aRows).toHaveLength(2);
    expect(f1aRows.map((r) => r.targetId)).toEqual(['seq-1', 'seq-2']);

    // F1b: Different principals, sequential inside ONE live executeWithDeniedAudit:
    // Command 1 (User A) throws "FORBIDDEN" (caught & handled), Command 2 (User B) throws "FORBIDDEN" -> 2 DENY rows
    const beforeF1b = mock.committedAuditRows.length;
    const caughtF1b = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        try {
          setDeniedAudit({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'diff_principal_primitive',
            targetId: 'diff-a',
            reason: 'Command 1 A primitive FORBIDDEN',
          });
          await bus.execute({
            command: 'PublishCapability',
            companyId: compA,
            actorPrincipalId: userA,
            idempotencyKey: 'unit-f1b-1',
            payload: { who: 'A' },
            handler: async () => {
              throw 'FORBIDDEN';
            },
          });
        } catch (err) {
          expect(err).toBe('FORBIDDEN');
        }

        setDeniedAudit({
          companyId: compB,
          principalId: userB,
          operation: 'PublishCapability',
          targetType: 'diff_principal_primitive',
          targetId: 'diff-b',
          reason: 'Command 2 B primitive FORBIDDEN',
        });
        return await bus.execute({
          command: 'PublishCapability',
          companyId: compB,
          actorPrincipalId: userB,
          idempotencyKey: 'unit-f1b-2',
          payload: { who: 'B' },
          handler: async () => {
            throw 'FORBIDDEN';
          },
        });
      },
      bus,
      () => ({
        companyId: compB,
        principalId: userB,
        operation: 'PublishCapability',
        targetType: 'outer_must_not_duplicate_f1b',
        reason: 'Should not duplicate',
      }),
    ).catch((e: unknown) => e);

    expect(caughtF1b).toBe('FORBIDDEN');
    const f1bRows = mock.committedAuditRows.slice(beforeF1b).filter((r) => r.decision === 'DENY');
    expect(f1bRows).toHaveLength(2);
    expect(f1bRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetId: 'diff-a',
    });
    expect(f1bRows[1]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetId: 'diff-b',
    });

    // F2: Overlapping concurrent sibling commands throwing "FORBIDDEN" inside one live wrapper -> 2 rows (not 1, not 3)
    const beforeF2 = mock.committedAuditRows.length;
    let markOverlapAEntered!: () => void;
    const overlapAEntered = new Promise<void>((resolve) => {
      markOverlapAEntered = resolve;
    });
    let markOverlapBEntered!: () => void;
    const overlapBEntered = new Promise<void>((resolve) => {
      markOverlapBEntered = resolve;
    });
    let releaseOverlapA!: () => void;
    const overlapARelease = new Promise<void>((resolve) => {
      releaseOverlapA = resolve;
    });
    let releaseOverlapB!: () => void;
    const overlapBRelease = new Promise<void>((resolve) => {
      releaseOverlapB = resolve;
    });

    let execOverlapASettled!: Promise<void>;
    const overlapWrapper = executeWithDeniedAudit(
      async (setDeniedAudit) => {
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-f2-overlap-a',
          payload: { sibling: 'A' },
          handler: async () => {
            setDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'concurrent_primitive',
              targetId: 'overlap-a',
              reason: 'Concurrent A primitive FORBIDDEN',
            });
            markOverlapAEntered();
            await overlapARelease;
            throw 'FORBIDDEN';
          },
        });
        execOverlapASettled = execA.then(
          () => undefined,
          () => undefined,
        );
        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: compB,
          actorPrincipalId: userB,
          idempotencyKey: 'unit-f2-overlap-b',
          payload: { sibling: 'B' },
          handler: async () => {
            await overlapAEntered;
            setDeniedAudit({
              companyId: compB,
              principalId: userB,
              operation: 'PublishCapability',
              targetType: 'concurrent_primitive',
              targetId: 'overlap-b',
              reason: 'Concurrent B primitive FORBIDDEN',
            });
            markOverlapBEntered();
            await overlapBRelease;
            throw 'FORBIDDEN';
          },
        });
        const [resA] = await Promise.all([execA, execB]);
        return resA;
      },
      bus,
      () => ({
        companyId: compA,
        principalId: userA,
        operation: 'PublishCapability',
        targetType: 'outer_must_not_write_3rd_row',
        reason: 'Should never write 3rd row',
      }),
    ).catch((e: unknown) => e);

    await overlapBEntered;
    releaseOverlapB();
    const caughtF2 = await overlapWrapper;
    expect(caughtF2).toBe('FORBIDDEN');
    // B has rejected and settled the wrapper; only 1 row exists before A is released.
    expect(
      mock.committedAuditRows.slice(beforeF2).filter((r) => r.decision === 'DENY'),
    ).toHaveLength(1);

    releaseOverlapA();
    await execOverlapASettled;

    const f2Rows = mock.committedAuditRows.slice(beforeF2).filter((r) => r.decision === 'DENY');
    expect(f2Rows).toHaveLength(2);
    expect(
      f2Rows.find((r) => r.companyId === compA && r.principalId === userA),
    ).toMatchObject({ targetType: 'concurrent_primitive', targetId: 'overlap-a' });
    expect(
      f2Rows.find((r) => r.companyId === compB && r.principalId === userB),
    ).toMatchObject({ targetType: 'concurrent_primitive', targetId: 'overlap-b' });

    // F2b: Same-principal overlapping concurrent sibling commands throwing "FORBIDDEN" via onCaught -> 2 rows (not 1, not 3)
    const beforeF2b = mock.committedAuditRows.length;
    let markSame1Entered!: () => void;
    const same1Entered = new Promise<void>((resolve) => {
      markSame1Entered = resolve;
    });
    let releaseSame1!: () => void;
    const same1Release = new Promise<void>((resolve) => {
      releaseSame1 = resolve;
    });
    let same1Settled!: Promise<void>;
    let sameCaughtCounter = 0;

    const caughtF2b = await executeWithDeniedAudit(
      async () => {
        const exec1 = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-f2b-1',
          payload: { branch: 1 },
          handler: async () => {
            markSame1Entered();
            await same1Release;
            throw 'FORBIDDEN';
          },
        });
        same1Settled = exec1.then(
          () => undefined,
          () => undefined,
        );
        const exec2 = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-f2b-2',
          payload: { branch: 2 },
          handler: async () => {
            await same1Entered;
            throw 'FORBIDDEN';
          },
        });
        const [res1] = await Promise.all([exec1, exec2]);
        return res1;
      },
      bus,
      (error) => {
        if (error !== 'FORBIDDEN') {
          return null;
        }
        sameCaughtCounter += 1;
        return {
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'same_principal_overlap_primitive',
          targetId: `same-overlap-${sameCaughtCounter}`,
          reason: `Same-principal overlapping primitive ${sameCaughtCounter}`,
        };
      },
    ).catch((e: unknown) => e);

    expect(caughtF2b).toBe('FORBIDDEN');
    releaseSame1();
    await same1Settled;
    const f2bRows = mock.committedAuditRows.slice(beforeF2b).filter((r) => r.decision === 'DENY');
    expect(f2bRows).toHaveLength(2);
    expect(f2bRows.map((r) => r.targetId)).toEqual(['same-overlap-1', 'same-overlap-2']);

    // F3: Nested executeWithDeniedAudit caught -> second inner executeWithDeniedAudit throwing "FORBIDDEN" -> 2 rows,
    // plus uncaught nested bus.execute(A) -> inner executeWithDeniedAudit -> bus.execute(B) throwing "FORBIDDEN" -> 1 row.
    const beforeF3 = mock.committedAuditRows.length;
    const caughtF3a = await executeWithDeniedAudit(
      async () => {
        try {
          await executeWithDeniedAudit(
            async () => {
              throw 'FORBIDDEN';
            },
            bus,
            () => ({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'inner_wrapper_1',
              targetId: 'iw-1',
              reason: 'Inner wrapper 1',
            }),
          );
        } catch (err) {
          expect(err).toBe('FORBIDDEN');
        }

        return await executeWithDeniedAudit(
          async () => {
            throw 'FORBIDDEN';
          },
          bus,
          () => ({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'inner_wrapper_2',
            targetId: 'iw-2',
            reason: 'Inner wrapper 2',
          }),
        );
      },
      bus,
      () => ({
        companyId: compA,
        principalId: userA,
        operation: 'PublishCapability',
        targetType: 'outer_wrapper_must_not_dup',
        reason: 'Should not duplicate',
      }),
    ).catch((e: unknown) => e);

    expect(caughtF3a).toBe('FORBIDDEN');
    const f3aRows = mock.committedAuditRows.slice(beforeF3).filter((r) => r.decision === 'DENY');
    expect(f3aRows).toHaveLength(2);
    expect(f3aRows.map((r) => r.targetId)).toEqual(['iw-1', 'iw-2']);

    const beforeF3b = mock.committedAuditRows.length;
    const caughtF3b = await executeWithDeniedAudit(
      async () =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-f3b-outer',
          payload: {},
          handler: async () =>
            await executeWithDeniedAudit(
              async () =>
                await bus.execute({
                  command: 'PublishCapability',
                  companyId: compB,
                  actorPrincipalId: userB,
                  idempotencyKey: 'unit-f3b-inner',
                  payload: {},
                  handler: async () => {
                    throw 'FORBIDDEN';
                  },
                }),
              bus,
              () => ({
                companyId: compB,
                principalId: userB,
                operation: 'PublishCapability',
                targetType: 'nested_tx_inner_b',
                targetId: 'f3b-inner-id',
                reason: 'Nested inner B primitive FORBIDDEN',
              }),
            ),
        }),
      bus,
      () => ({
        companyId: compA,
        principalId: userA,
        operation: 'PublishCapability',
        targetType: 'nested_tx_outer_must_not_dup',
        reason: 'Should not duplicate across nested tx boundary',
      }),
    ).catch((e: unknown) => e);

    expect(caughtF3b).toBe('FORBIDDEN');
    const f3bRows = mock.committedAuditRows.slice(beforeF3b).filter((r) => r.decision === 'DENY');
    expect(f3bRows).toHaveLength(1);
    expect(f3bRows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'nested_tx_inner_b',
      targetId: 'f3b-inner-id',
    });
  });

  it('Test G: isolates overlapping same-principal Promise.all commands sharing one executeWithDeniedAudit (Round-2 F-001)', async () => {
    const compA = companyId(randomUUID());
    const userA = principalId(randomUUID());

    const mock = createCommandBusMockPool({
      principals: [
        {
          companyId: compA,
          principalId: userA,
          kind: 'human',
          name: 'SamePrincipalOverlapUser',
          permissions: ['capability.publish'],
        },
      ],
    });
    const bus = new CommandBus(mock.pool);

    // G1: Wrapper stages targetA -> starts Command A (pauses inside tx) -> wrapper stages targetB ->
    // starts Command B (pauses inside tx) -> release both to fail with FORBIDDEN ->
    // BOTH committed audit rows exist with exact distinct targetId & metadata (zero cross-overwrite).
    let markAEntered!: () => void;
    const aEntered = new Promise<void>((resolve) => {
      markAEntered = resolve;
    });
    let markBEntered!: () => void;
    const bEntered = new Promise<void>((resolve) => {
      markBEntered = resolve;
    });
    let releaseA!: () => void;
    const aRelease = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let releaseB!: () => void;
    const bRelease = new Promise<void>((resolve) => {
      releaseB = resolve;
    });

    let execASettled!: Promise<void>;
    let execBSettled!: Promise<void>;

    const g1Promise = executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'same_principal_wrapper_stage',
          targetId: 'targetA',
          reason: 'Wrapper staged for A',
          metadata: { branch: 'A', stage: 'wrapper_pre' },
        });
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g1-a',
          payload: { branch: 'A' },
          handler: async () => {
            markAEntered();
            await aRelease;
            throw new OpcError('FORBIDDEN', 'Command A denied');
          },
        });
        execASettled = execA.then(
          () => undefined,
          () => undefined,
        );

        await aEntered;

        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'same_principal_wrapper_stage',
          targetId: 'targetB',
          reason: 'Wrapper staged for B',
          metadata: { branch: 'B', stage: 'wrapper_pre' },
        });
        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g1-b',
          payload: { branch: 'B' },
          handler: async () => {
            markBEntered();
            await bRelease;
            throw new OpcError('FORBIDDEN', 'Command B denied');
          },
        });
        execBSettled = execB.then(
          () => undefined,
          () => undefined,
        );

        const [resA] = await Promise.all([execA, execB]);
        return resA;
      },
      bus,
      () => ({
        companyId: compA,
        principalId: userA,
        operation: 'PublishCapability',
        targetType: 'outer_fallback_must_not_run',
        reason: 'Must not run',
      }),
    ).catch((err: unknown) => err);

    await bEntered;
    releaseA();
    releaseB();
    const caughtG1 = await g1Promise;
    await Promise.all([execASettled, execBSettled]);

    expect(caughtG1).toBeInstanceOf(OpcError);
    const g1Rows = mock.committedAuditRows.filter((r) => r.decision === 'DENY');
    expect(g1Rows).toHaveLength(2);
    expect(g1Rows.find((r) => r.targetId === 'targetA')).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'same_principal_wrapper_stage',
      targetId: 'targetA',
      reason: 'Wrapper staged for A',
      metadata: { branch: 'A', stage: 'wrapper_pre' },
    });
    expect(g1Rows.find((r) => r.targetId === 'targetB')).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'same_principal_wrapper_stage',
      targetId: 'targetB',
      reason: 'Wrapper staged for B',
      metadata: { branch: 'B', stage: 'wrapper_pre' },
    });

    // G2: Both overlapping same-principal commands call setDeniedAudit(...) concurrently INSIDE
    // their own handlers while sharing one executeWithDeniedAudit -> exact distinct targetId & metadata.
    const beforeG2 = mock.committedAuditRows.length;
    let markAInHandlerStaged!: () => void;
    const aInHandlerStaged = new Promise<void>((resolve) => {
      markAInHandlerStaged = resolve;
    });
    let markBInHandlerStaged!: () => void;
    const bInHandlerStaged = new Promise<void>((resolve) => {
      markBInHandlerStaged = resolve;
    });
    let releaseAInHandler!: () => void;
    const aInHandlerRelease = new Promise<void>((resolve) => {
      releaseAInHandler = resolve;
    });
    let releaseBInHandler!: () => void;
    const bInHandlerRelease = new Promise<void>((resolve) => {
      releaseBInHandler = resolve;
    });

    let execG2ASettled!: Promise<void>;
    let execG2BSettled!: Promise<void>;

    const g2Promise = executeWithDeniedAudit(
      async (setDeniedAudit) => {
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g2-a',
          payload: { branch: 'in-handler-A' },
          handler: async () => {
            setDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'same_principal_in_handler',
              targetId: 'handler-target-A',
              reason: 'In-handler staged A',
              metadata: { handlerBranch: 'A', token: 'alpha' },
            });
            markAInHandlerStaged();
            await aInHandlerRelease;
            throw new OpcError('FORBIDDEN', 'In-handler A denied');
          },
        });
        execG2ASettled = execA.then(
          () => undefined,
          () => undefined,
        );

        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g2-b',
          payload: { branch: 'in-handler-B' },
          handler: async () => {
            await aInHandlerStaged;
            setDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'same_principal_in_handler',
              targetId: 'handler-target-B',
              reason: 'In-handler staged B',
              metadata: { handlerBranch: 'B', token: 'beta' },
            });
            markBInHandlerStaged();
            await bInHandlerRelease;
            throw new OpcError('FORBIDDEN', 'In-handler B denied');
          },
        });
        execG2BSettled = execB.then(
          () => undefined,
          () => undefined,
        );

        const [resA] = await Promise.all([execA, execB]);
        return resA;
      },
      bus,
    ).catch((err: unknown) => err);

    await bInHandlerStaged;
    // Release B first so Promise.all and executeWithDeniedAudit settle & dispose slot while A is still paused.
    releaseBInHandler();
    const caughtG2 = await g2Promise;
    expect(caughtG2).toBeInstanceOf(OpcError);
    expect(
      mock.committedAuditRows.slice(beforeG2).filter((r) => r.decision === 'DENY'),
    ).toHaveLength(1);

    releaseAInHandler();
    await Promise.all([execG2ASettled, execG2BSettled]);

    const g2Rows = mock.committedAuditRows.slice(beforeG2).filter((r) => r.decision === 'DENY');
    expect(g2Rows).toHaveLength(2);
    expect(g2Rows.find((r) => r.targetId === 'handler-target-A')).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'same_principal_in_handler',
      targetId: 'handler-target-A',
      reason: 'In-handler staged A',
      metadata: { handlerBranch: 'A', token: 'alpha' },
    });
    expect(g2Rows.find((r) => r.targetId === 'handler-target-B')).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'same_principal_in_handler',
      targetId: 'handler-target-B',
      reason: 'In-handler staged B',
      metadata: { handlerBranch: 'B', token: 'beta' },
    });

    // G3: Overlapping same-principal Command A succeeding NEVER clobbers wrapper-staged targetB for Command B.
    const beforeG3 = mock.committedAuditRows.length;
    let markG3AEntered!: () => void;
    const g3AEntered = new Promise<void>((resolve) => {
      markG3AEntered = resolve;
    });
    let releaseG3A!: () => void;
    const g3ARelease = new Promise<void>((resolve) => {
      releaseG3A = resolve;
    });

    const caughtG3 = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'g3_slot_preservation',
          targetId: 'g3-target-A',
          reason: 'Staged for A',
          metadata: { branch: 'A' },
        });
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g3-a',
          payload: { branch: 'A' },
          handler: async () => {
            markG3AEntered();
            await g3ARelease;
            return { result: { ok: true } };
          },
        });

        await g3AEntered;
        // Wrapper stages targetB before A finishes and succeeds.
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'g3_slot_preservation',
          targetId: 'g3-target-B',
          reason: 'Staged for B',
          metadata: { branch: 'B' },
        });
        releaseG3A();
        await execA;

        // Command B starts after A succeeded; slot.entry MUST still be g3-target-B (not clobbered back to A).
        return await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g3-b',
          payload: { branch: 'B' },
          handler: async () => {
            throw new OpcError('FORBIDDEN', 'G3 B denied');
          },
        });
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtG3).toBeInstanceOf(OpcError);
    const g3Rows = mock.committedAuditRows.slice(beforeG3).filter((r) => r.decision === 'DENY');
    expect(g3Rows).toHaveLength(1);
    expect(g3Rows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'g3_slot_preservation',
      targetId: 'g3-target-B',
      metadata: { branch: 'B' },
    });

    // G4 (F-002): Single wrapper setDeniedAudit(entryA) followed by two overlapping same-principal
    // launches A & B that both deny -> A exclusively claims entryA, B falls back to its own deniedAuditTarget.
    const beforeG4 = mock.committedAuditRows.length;
    let markG4AEntered!: () => void;
    const g4AEntered = new Promise<void>((resolve) => {
      markG4AEntered = resolve;
    });
    let markG4BEntered!: () => void;
    const g4BEntered = new Promise<void>((resolve) => {
      markG4BEntered = resolve;
    });
    let releaseG4A!: () => void;
    const g4ARelease = new Promise<void>((resolve) => {
      releaseG4A = resolve;
    });
    let releaseG4B!: () => void;
    const g4BRelease = new Promise<void>((resolve) => {
      releaseG4B = resolve;
    });

    let execG4ASettled!: Promise<void>;
    let execG4BSettled!: Promise<void>;

    const g4Promise = executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'g4_pre_staged',
          targetId: 'g4-only-for-a',
          reason: 'Single pre-staged target exclusively for A',
          metadata: { owner: 'A', pre: true },
        });

        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g4-a',
          payload: { branch: 'G4-A' },
          deniedAuditTarget: {
            targetType: 'g4_fallback_a',
            targetId: 'g4-fallback-a',
            metadata: { owner: 'A-fallback' },
          },
          handler: async () => {
            markG4AEntered();
            await g4ARelease;
            throw new OpcError('FORBIDDEN', 'G4 A denied');
          },
        });
        execG4ASettled = execA.then(
          () => undefined,
          () => undefined,
        );

        await g4AEntered;

        // No second setDeniedAudit call: B MUST NOT claim A's already-claimed entryA.
        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g4-b',
          payload: { branch: 'G4-B' },
          deniedAuditTarget: {
            targetType: 'g4_cmd_b_target',
            targetId: 'g4-b-own',
            metadata: { owner: 'B' },
          },
          handler: async () => {
            markG4BEntered();
            await g4BRelease;
            throw new OpcError('FORBIDDEN', 'G4 B denied');
          },
        });
        execG4BSettled = execB.then(
          () => undefined,
          () => undefined,
        );

        const [resA] = await Promise.all([execA, execB]);
        return resA;
      },
      bus,
    ).catch((err: unknown) => err);

    await g4BEntered;
    releaseG4A();
    releaseG4B();
    const caughtG4 = await g4Promise;
    await Promise.all([execG4ASettled, execG4BSettled]);

    expect(caughtG4).toBeInstanceOf(OpcError);
    const g4Rows = mock.committedAuditRows.slice(beforeG4).filter((r) => r.decision === 'DENY');
    expect(g4Rows).toHaveLength(2);
    expect(g4Rows.filter((r) => r.targetId === 'g4-only-for-a')).toHaveLength(1);
    expect(g4Rows.find((r) => r.targetId === 'g4-only-for-a')).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'g4_pre_staged',
      targetId: 'g4-only-for-a',
      reason: 'Single pre-staged target exclusively for A',
      metadata: { owner: 'A', pre: true },
    });
    expect(g4Rows.find((r) => r.targetId === 'g4-b-own')).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'g4_cmd_b_target',
      targetId: 'g4-b-own',
      metadata: { owner: 'B' },
    });

    // G5 (F-002): Wrapper stages entryA -> launches A -> stages entryB -> launches B (claims entryB,
    // leaving slot.entry === null with stageVersion=2) -> A succeeds -> wrapper throws non-audited error ->
    // stale entryA is NOT resurrected and 0 rows are written for entryA.
    const beforeG5 = mock.committedAuditRows.length;
    let markG5AEntered!: () => void;
    const g5AEntered = new Promise<void>((resolve) => {
      markG5AEntered = resolve;
    });
    let releaseG5A!: () => void;
    const g5ARelease = new Promise<void>((resolve) => {
      releaseG5A = resolve;
    });
    let markG5BEntered!: () => void;
    const g5BEntered = new Promise<void>((resolve) => {
      markG5BEntered = resolve;
    });
    let releaseG5B!: () => void;
    const g5BRelease = new Promise<void>((resolve) => {
      releaseG5B = resolve;
    });
    let execG5BSettled!: Promise<void>;

    const g5Promise = executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'g5_stale_stage',
          targetId: 'g5-stale-a',
          reason: 'Stale entryA must never be resurrected',
          metadata: { stale: true },
        });
        const execA = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g5-a',
          payload: { branch: 'G5-A' },
          handler: async () => {
            markG5AEntered();
            await g5ARelease;
            return { result: { ok: 'A' } };
          },
        });

        await g5AEntered;

        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'g5_newer_stage',
          targetId: 'g5-entry-b',
          reason: 'Newer entryB claimed by B',
          metadata: { newer: true },
        });
        const execB = bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-g5-b',
          payload: { branch: 'G5-B' },
          handler: async () => {
            markG5BEntered();
            await g5BRelease;
            return { result: { ok: 'B' } };
          },
        });
        execG5BSettled = execB.then(
          () => undefined,
          () => undefined,
        );

        await g5BEntered;
        // A succeeds while slot.entry === null and stageVersion has advanced to B's version.
        releaseG5A();
        await execA;

        throw new OpcError('IDEMPOTENCY_CONFLICT', 'G5 wrapper aborted after A succeeded');
      },
      bus,
    ).catch((err: unknown) => err);

    const caughtG5 = await g5Promise;
    expect(caughtG5).toBeInstanceOf(OpcError);
    expect((caughtG5 as OpcError).code).toBe('IDEMPOTENCY_CONFLICT');
    releaseG5B();
    await execG5BSettled;

    const g5Rows = mock.committedAuditRows.slice(beforeG5).filter((r) => r.decision === 'DENY');
    expect(g5Rows.filter((r) => r.targetId === 'g5-stale-a')).toHaveLength(0);
    expect(g5Rows).toHaveLength(0);
  });

  it('Test H: handled nested & wrapper-level primitive denials record explicitly staged outer denial while keeping unchanged rethrow deduplicated (Round-2/3 F-002)', async () => {
    const compA = companyId(randomUUID());
    const compB = companyId(randomUUID());
    const compC = companyId(randomUUID());
    const userA = principalId(randomUUID());
    const userA2 = principalId(randomUUID());
    const userB = principalId(randomUUID());
    const userC = principalId(randomUUID());

    const mock = createCommandBusMockPool({
      principals: [
        {
          companyId: compA,
          principalId: userA,
          kind: 'human',
          name: 'NestedPrimitiveOuterA',
          permissions: ['capability.publish'],
        },
        {
          companyId: compA,
          principalId: userA2,
          kind: 'human',
          name: 'NestedPrimitiveOuterA2',
          permissions: ['capability.publish'],
        },
        {
          companyId: compB,
          principalId: userB,
          kind: 'human',
          name: 'NestedPrimitiveInnerB',
          permissions: ['capability.publish'],
        },
        {
          companyId: compC,
          principalId: userC,
          kind: 'human',
          name: 'NestedPrimitiveGammaC',
          permissions: ['capability.publish'],
        },
      ],
    });
    const bus = new CommandBus(mock.pool);

    // H1: Unchanged nested primitive rethrow produces strictly 1 row (deduplicated).
    const beforeH1 = mock.committedAuditRows.length;
    const outerFallbackH1 = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h1_outer_fallback_must_not_run',
      reason: 'Must not duplicate',
    }));
    const caughtH1 = await executeWithDeniedAudit(
      async () =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h1-outer',
          payload: { case: 'H1-outer' },
          handler: async () =>
            await bus.execute({
              command: 'PublishCapability',
              companyId: compB,
              actorPrincipalId: userB,
              idempotencyKey: 'unit-h1-inner',
              payload: { case: 'H1-inner' },
              handler: async (innerTx) => {
                innerTx.recordPostRollbackDeniedAudit?.({
                  companyId: compB,
                  principalId: userB,
                  operation: 'PublishCapability',
                  targetType: 'h1_inner_target',
                  targetId: 'inner-h1',
                  reason: 'Inner primitive denial H1',
                  metadata: { layer: 'inner' },
                });
                throw 'FORBIDDEN';
              },
            }),
        }),
      bus,
      outerFallbackH1,
    ).catch((err: unknown) => err);

    expect(caughtH1).toBe('FORBIDDEN');
    expect(outerFallbackH1).not.toHaveBeenCalled();
    const h1Rows = mock.committedAuditRows.slice(beforeH1).filter((r) => r.decision === 'DENY');
    expect(h1Rows).toHaveLength(1);
    expect(h1Rows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'h1_inner_target',
      targetId: 'inner-h1',
      metadata: { layer: 'inner' },
    });

    // H2: Same-tenant caught inner primitive + newly staged outer denial via tx.recordPostRollbackDeniedAudit
    // throwing the same primitive 'FORBIDDEN' -> strictly 2 rows (inner + outer, zero 3rd duplicate).
    const beforeH2 = mock.committedAuditRows.length;
    const outerFallbackH2 = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h2_outer_fallback_must_not_run',
      reason: 'Must not write 3rd row',
    }));
    const caughtH2 = await executeWithDeniedAudit(
      async () =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h2-outer',
          payload: { case: 'H2-outer' },
          handler: async (outerTx) => {
            try {
              await bus.execute({
                command: 'PublishCapability',
                companyId: compA,
                actorPrincipalId: userA,
                idempotencyKey: 'unit-h2-inner',
                payload: { case: 'H2-inner' },
                handler: async (innerTx) => {
                  innerTx.recordPostRollbackDeniedAudit?.({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: 'h2_inner_target',
                    targetId: 'inner-h2',
                    reason: 'Inner same-tenant primitive denial H2',
                    metadata: { layer: 'inner', via: 'tx' },
                  });
                  throw 'FORBIDDEN';
                },
              });
            } catch (innerErr) {
              expect(innerErr).toBe('FORBIDDEN');
              outerTx.recordPostRollbackDeniedAudit?.({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h2_outer_target',
                targetId: 'outer-h2',
                reason: 'Outer same-tenant primitive denial H2',
                metadata: { layer: 'outer', via: 'tx' },
              });
              throw 'FORBIDDEN';
            }
            return { result: 'unreachable' };
          },
        }),
      bus,
      outerFallbackH2,
    ).catch((err: unknown) => err);

    expect(caughtH2).toBe('FORBIDDEN');
    expect(outerFallbackH2).not.toHaveBeenCalled();
    const h2Rows = mock.committedAuditRows.slice(beforeH2).filter((r) => r.decision === 'DENY');
    expect(h2Rows).toHaveLength(2);
    expect(h2Rows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h2_inner_target',
      targetId: 'inner-h2',
      metadata: { layer: 'inner', via: 'tx' },
    });
    expect(h2Rows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h2_outer_target',
      targetId: 'outer-h2',
      metadata: { layer: 'outer', via: 'tx' },
    });

    // H3: Caught inner primitive + newly staged outer denial via setDeniedAudit
    // throwing the same primitive 'FORBIDDEN' -> strictly 2 rows (inner + outer, zero 3rd duplicate).
    const beforeH3 = mock.committedAuditRows.length;
    const outerFallbackH3 = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h3_outer_fallback_must_not_run',
      reason: 'Must not write 3rd row',
    }));
    const caughtH3 = await executeWithDeniedAudit(
      async (setDeniedAudit) =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h3-outer',
          payload: { case: 'H3-outer' },
          handler: async () => {
            try {
              await executeWithDeniedAudit(
                async (setInnerDeniedAudit) =>
                  await bus.execute({
                    command: 'PublishCapability',
                    companyId: compA,
                    actorPrincipalId: userA,
                    idempotencyKey: 'unit-h3-inner',
                    payload: { case: 'H3-inner' },
                    handler: async () => {
                      setInnerDeniedAudit({
                        companyId: compA,
                        principalId: userA,
                        operation: 'PublishCapability',
                        targetType: 'h3_inner_target',
                        targetId: 'inner-h3',
                        reason: 'Inner same-principal primitive denial H3',
                        metadata: { layer: 'inner', via: 'setDeniedAudit' },
                      });
                      throw 'FORBIDDEN';
                    },
                  }),
                bus,
              );
            } catch (innerErr) {
              expect(innerErr).toBe('FORBIDDEN');
              setDeniedAudit({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h3_outer_target',
                targetId: 'outer-h3',
                reason: 'Outer same-principal primitive denial H3',
                metadata: { layer: 'outer', via: 'setDeniedAudit' },
              });
              throw 'FORBIDDEN';
            }
            return { result: 'unreachable' };
          },
        }),
      bus,
      outerFallbackH3,
    ).catch((err: unknown) => err);

    expect(caughtH3).toBe('FORBIDDEN');
    expect(outerFallbackH3).not.toHaveBeenCalled();
    const h3Rows = mock.committedAuditRows.slice(beforeH3).filter((r) => r.decision === 'DENY');
    expect(h3Rows).toHaveLength(2);
    expect(h3Rows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h3_inner_target',
      targetId: 'inner-h3',
      metadata: { layer: 'inner', via: 'setDeniedAudit' },
    });
    expect(h3Rows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h3_outer_target',
      targetId: 'outer-h3',
      metadata: { layer: 'outer', via: 'setDeniedAudit' },
    });

    // H4a (Round-3 F-002): Caught command primitive rejection + wrapper-level setDeniedAudit(wrapperEntry)
    // outside any command tx + throw same primitive 'FORBIDDEN' -> strictly 2 distinct rows (cmd + wrapper),
    // and nested inside an outer executeWithDeniedAudit still deduplicates (0 third row).
    const beforeH4a = mock.committedAuditRows.length;
    const outerFallbackH4a = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h4a_outer_fallback_must_not_run',
      reason: 'Must not write 3rd row',
    }));
    const innerFallbackH4a = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h4a_inner_fallback_must_not_run',
      reason: 'Explicit wrapperEntry must take precedence',
    }));
    const caughtH4a = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setDeniedAudit) => {
            try {
              await bus.execute({
                command: 'PublishCapability',
                companyId: compA,
                actorPrincipalId: userA,
                idempotencyKey: 'unit-h4a-cmd',
                payload: { case: 'H4a-cmd' },
                handler: async (tx) => {
                  tx.recordPostRollbackDeniedAudit?.({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: 'h4a_cmd_target',
                    targetId: 'cmd-h4a',
                    reason: 'Command primitive denial H4a',
                    metadata: { layer: 'command' },
                  });
                  throw 'FORBIDDEN';
                },
              });
            } catch (cmdErr) {
              expect(cmdErr).toBe('FORBIDDEN');
              setDeniedAudit({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h4a_wrapper_target',
                targetId: 'wrapper-h4a',
                reason: 'Independent wrapper primitive denial H4a',
                metadata: { layer: 'wrapper' },
              });
              throw 'FORBIDDEN';
            }
            throw new Error('unreachable');
          },
          bus,
          innerFallbackH4a,
        ),
      bus,
      outerFallbackH4a,
    ).catch((err: unknown) => err);

    expect(caughtH4a).toBe('FORBIDDEN');
    expect(innerFallbackH4a).not.toHaveBeenCalled();
    expect(outerFallbackH4a).not.toHaveBeenCalled();
    const h4aRows = mock.committedAuditRows.slice(beforeH4a).filter((r) => r.decision === 'DENY');
    expect(h4aRows).toHaveLength(2);
    expect(h4aRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h4a_cmd_target',
      targetId: 'cmd-h4a',
      metadata: { layer: 'command' },
    });
    expect(h4aRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h4a_wrapper_target',
      targetId: 'wrapper-h4a',
      metadata: { layer: 'wrapper' },
    });

    // H4b: Wrapper catches command primitive 'FORBIDDEN' and rethrows unchanged WITHOUT calling setDeniedAudit
    // -> strictly 1 row (deduplicated).
    const beforeH4b = mock.committedAuditRows.length;
    const wrapperFallbackH4b = vi.fn(() => ({
      companyId: compB,
      principalId: userB,
      operation: 'PublishCapability',
      targetType: 'h4b_fallback_must_not_run',
      reason: 'Must not duplicate unchanged rethrow',
    }));
    const caughtH4b = await executeWithDeniedAudit(
      async () => {
        try {
          return await bus.execute({
            command: 'PublishCapability',
            companyId: compB,
            actorPrincipalId: userB,
            idempotencyKey: 'unit-h4b-cmd',
            payload: { case: 'H4b-cmd' },
            handler: async (tx) => {
              tx.recordPostRollbackDeniedAudit?.({
                companyId: compB,
                principalId: userB,
                operation: 'PublishCapability',
                targetType: 'h4b_cmd_target',
                targetId: 'cmd-h4b',
                reason: 'Command primitive denial H4b',
                metadata: { layer: 'command' },
              });
              throw 'FORBIDDEN';
            },
          });
        } catch (err) {
          throw err;
        }
      },
      bus,
      wrapperFallbackH4b,
    ).catch((err: unknown) => err);

    expect(caughtH4b).toBe('FORBIDDEN');
    expect(wrapperFallbackH4b).not.toHaveBeenCalled();
    const h4bRows = mock.committedAuditRows.slice(beforeH4b).filter((r) => r.decision === 'DENY');
    expect(h4bRows).toHaveLength(1);
    expect(h4bRows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'h4b_cmd_target',
      targetId: 'cmd-h4b',
      metadata: { layer: 'command' },
    });

    // H4c: Wrapper pre-stages setDeniedAudit(preEntry) BEFORE running command, command rejects with 'FORBIDDEN'
    // and bubbles unchanged -> strictly 1 row (command commits preEntry and propagates 'FORBIDDEN' to wrapper).
    const beforeH4c = mock.committedAuditRows.length;
    const wrapperFallbackH4c = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h4c_fallback_must_not_run',
      reason: 'Must not duplicate pre-staged command primitive denial',
    }));
    const caughtH4c = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        setDeniedAudit({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'h4c_pre_target',
          targetId: 'pre-h4c',
          reason: 'Pre-staged entry H4c',
          metadata: { stage: 'pre' },
        });
        return await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h4c-cmd',
          payload: { case: 'H4c-cmd' },
          handler: async () => {
            throw 'FORBIDDEN';
          },
        });
      },
      bus,
      wrapperFallbackH4c,
    ).catch((err: unknown) => err);

    expect(caughtH4c).toBe('FORBIDDEN');
    expect(wrapperFallbackH4c).not.toHaveBeenCalled();
    const h4cRows = mock.committedAuditRows.slice(beforeH4c).filter((r) => r.decision === 'DENY');
    expect(h4cRows).toHaveLength(1);
    expect(h4cRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h4c_pre_target',
      targetId: 'pre-h4c',
      metadata: { stage: 'pre' },
    });

    // H5a (F-001): Outer tx explicitly stages its own DENY record after catching an already-audited
    // OpcError (same tenant/principal) and rethrows the exact same OpcError -> strictly 2 distinct rows,
    // with 0 duplicate from the outer executeWithDeniedAudit fallback.
    const beforeH5a = mock.committedAuditRows.length;
    const outerFallbackH5a = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h5a_outer_fallback_must_not_run',
      reason: 'Must not write 3rd row',
    }));
    const sharedErrH5a = new OpcError('FORBIDDEN', 'Shared audited OpcError H5a');
    const caughtH5a = await executeWithDeniedAudit(
      async () =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h5a-outer',
          payload: { case: 'H5a-outer' },
          handler: async (outerTx) => {
            try {
              await bus.execute({
                command: 'PublishCapability',
                companyId: compA,
                actorPrincipalId: userA,
                idempotencyKey: 'unit-h5a-inner',
                payload: { case: 'H5a-inner' },
                handler: async (innerTx) => {
                  innerTx.recordPostRollbackDeniedAudit?.({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: 'h5a_inner_target',
                    targetId: 'inner-h5a',
                    reason: 'Inner OpcError denial H5a',
                    metadata: { layer: 'inner', kind: 'object' },
                  });
                  throw sharedErrH5a;
                },
              });
            } catch (innerErr) {
              expect(innerErr).toBe(sharedErrH5a);
              expect(wasDeniedAuditRecorded(innerErr)).toBe(true);
              outerTx.recordPostRollbackDeniedAudit?.({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h5a_outer_target',
                targetId: 'outer-h5a',
                reason: 'Outer explicit OpcError denial H5a',
                metadata: { layer: 'outer', kind: 'object' },
              });
              throw innerErr;
            }
            return { result: 'unreachable' };
          },
        }),
      bus,
      outerFallbackH5a,
    ).catch((err: unknown) => err);

    expect(caughtH5a).toBe(sharedErrH5a);
    expect(outerFallbackH5a).not.toHaveBeenCalled();
    const h5aRows = mock.committedAuditRows.slice(beforeH5a).filter((r) => r.decision === 'DENY');
    expect(h5aRows).toHaveLength(2);
    expect(h5aRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h5a_inner_target',
      targetId: 'inner-h5a',
      metadata: { layer: 'inner', kind: 'object' },
    });
    expect(h5aRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h5a_outer_target',
      targetId: 'outer-h5a',
      metadata: { layer: 'outer', kind: 'object' },
    });

    // H5b (F-001): Wrapper-level explicit setDeniedAudit after catching audited OpcError and rethrowing
    // the exact same OpcError -> strictly 2 distinct rows (cmd + inner wrapper), 0 duplicate from outer wrapper.
    const beforeH5b = mock.committedAuditRows.length;
    const innerFallbackH5b = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h5b_inner_fallback_must_not_run',
      reason: 'Explicit wrapper stage must take precedence',
    }));
    const outerFallbackH5b = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h5b_outer_fallback_must_not_run',
      reason: 'Outer wrapper must not write 3rd row',
    }));
    const sharedErrH5b = new OpcError('FORBIDDEN', 'Shared audited OpcError H5b');
    const caughtH5b = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setDeniedAudit) => {
            try {
              await bus.execute({
                command: 'PublishCapability',
                companyId: compA,
                actorPrincipalId: userA,
                idempotencyKey: 'unit-h5b-cmd',
                payload: { case: 'H5b-cmd' },
                handler: async (tx) => {
                  tx.recordPostRollbackDeniedAudit?.({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: 'h5b_cmd_target',
                    targetId: 'cmd-h5b',
                    reason: 'Command OpcError denial H5b',
                    metadata: { layer: 'command', kind: 'object' },
                  });
                  throw sharedErrH5b;
                },
              });
            } catch (cmdErr) {
              expect(cmdErr).toBe(sharedErrH5b);
              expect(wasDeniedAuditRecorded(cmdErr)).toBe(true);
              setDeniedAudit({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h5b_wrapper_target',
                targetId: 'wrapper-h5b',
                reason: 'Explicit wrapper OpcError denial H5b',
                metadata: { layer: 'wrapper', kind: 'object' },
              });
              throw cmdErr;
            }
            throw new Error('unreachable');
          },
          bus,
          innerFallbackH5b,
        ),
      bus,
      outerFallbackH5b,
    ).catch((err: unknown) => err);

    expect(caughtH5b).toBe(sharedErrH5b);
    expect(innerFallbackH5b).not.toHaveBeenCalled();
    expect(outerFallbackH5b).not.toHaveBeenCalled();
    const h5bRows = mock.committedAuditRows.slice(beforeH5b).filter((r) => r.decision === 'DENY');
    expect(h5bRows).toHaveLength(2);
    expect(h5bRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h5b_cmd_target',
      targetId: 'cmd-h5b',
      metadata: { layer: 'command', kind: 'object' },
    });
    expect(h5bRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h5b_wrapper_target',
      targetId: 'wrapper-h5b',
      metadata: { layer: 'wrapper', kind: 'object' },
    });

    // H5c (F-001): Unchanged OpcError rethrow across outer tx + wrapper (same principal) produces strictly
    // 1 row, and cross-tenant origin guard still blocks attributing B's OpcError to A on explicit stage.
    const beforeH5c = mock.committedAuditRows.length;
    const outerFallbackH5c = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h5c_fallback_must_not_run',
      reason: 'Must not duplicate unchanged OpcError rethrow',
    }));
    const sharedErrH5c = new OpcError('FORBIDDEN', 'Unchanged OpcError rethrow H5c');
    const caughtH5c = await executeWithDeniedAudit(
      async () =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h5c-outer',
          payload: { case: 'H5c-outer' },
          handler: async () =>
            await bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h5c-inner',
              payload: { case: 'H5c-inner' },
              handler: async (innerTx) => {
                innerTx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h5c_inner_target',
                  targetId: 'inner-h5c',
                  reason: 'Inner unchanged OpcError H5c',
                  metadata: { layer: 'inner' },
                });
                throw sharedErrH5c;
              },
            }),
        }),
      bus,
      outerFallbackH5c,
    ).catch((err: unknown) => err);

    expect(caughtH5c).toBe(sharedErrH5c);
    expect(outerFallbackH5c).not.toHaveBeenCalled();
    const h5cRows = mock.committedAuditRows.slice(beforeH5c).filter((r) => r.decision === 'DENY');
    expect(h5cRows).toHaveLength(1);
    expect(h5cRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h5c_inner_target',
      targetId: 'inner-h5c',
    });

    // Cross-tenant origin guard preserved even when wrapper explicitly stages a mismatching entry:
    const beforeH5cCross = mock.committedAuditRows.length;
    const crossErrH5c = new OpcError('FORBIDDEN', 'Cross-tenant origin check H5c');
    const caughtH5cCross = await executeWithDeniedAudit(
      async (setDeniedAudit) => {
        try {
          await bus.execute({
            command: 'PublishCapability',
            companyId: compB,
            actorPrincipalId: userB,
            idempotencyKey: 'unit-h5c-cross-b',
            payload: { case: 'H5c-cross-b' },
            handler: async (tx) => {
              tx.recordPostRollbackDeniedAudit?.({
                companyId: compB,
                principalId: userB,
                operation: 'PublishCapability',
                targetType: 'h5c_cross_b_target',
                targetId: 'cross-b-h5c',
                reason: 'Inner B denial',
              });
              throw crossErrH5c;
            },
          });
        } catch (err) {
          setDeniedAudit({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'h5c_cross_a_must_not_write',
            reason: 'Cross-tenant re-attribution must be blocked by origin guard',
          });
          throw err;
        }
        throw new Error('unreachable');
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtH5cCross).toBe(crossErrH5c);
    const h5cCrossRows = mock.committedAuditRows
      .slice(beforeH5cCross)
      .filter((r) => r.decision === 'DENY');
    expect(h5cCrossRows).toHaveLength(1);
    expect(h5cCrossRows[0]).toMatchObject({
      companyId: compB,
      principalId: userB,
      targetType: 'h5c_cross_b_target',
      targetId: 'cross-b-h5c',
    });

    // H6a (Round-2 F-001): Barrier-controlled in-flight command paused while wrapper explicitly calls
    // setDeniedAudit(wrapperEntry), then command fails with OpcError and wrapper catches/rethrows ->
    // BOTH rows committed (cmd + wrapper, 2 distinct targets, 0 extra row from outer wrapper).
    const beforeH6a = mock.committedAuditRows.length;
    const innerFallbackH6a = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h6a_inner_fallback_must_not_run',
      reason: 'Explicit wrapper stage must take precedence',
    }));
    const outerFallbackH6a = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h6a_outer_fallback_must_not_run',
      reason: 'Outer wrapper must not write 3rd row',
    }));
    const sharedErrH6a = new OpcError('FORBIDDEN', 'In-flight command OpcError H6a');
    let markH6aEntered!: () => void;
    const h6aEntered = new Promise<void>((resolve) => {
      markH6aEntered = resolve;
    });
    let releaseH6a!: () => void;
    const h6aRelease = new Promise<void>((resolve) => {
      releaseH6a = resolve;
    });

    const caughtH6a = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setDeniedAudit) => {
            const execA = bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h6a-cmd',
              payload: { case: 'H6a-cmd' },
              handler: async (tx) => {
                tx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h6a_cmd_target',
                  targetId: 'cmd-h6a',
                  reason: 'In-flight command OpcError denial H6a',
                  metadata: { layer: 'command', kind: 'object' },
                });
                markH6aEntered();
                await h6aRelease;
                throw sharedErrH6a;
              },
            });

            await h6aEntered;
            // Stage distinct wrapper DENY WHILE Command A is paused in flight (not claimed by A).
            setDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'h6a_wrapper_target',
              targetId: 'wrapper-h6a',
              reason: 'Unclaimed wrapper OpcError denial H6a',
              metadata: { layer: 'wrapper', kind: 'object' },
            });
            releaseH6a();

            try {
              return await execA;
            } catch (cmdErr) {
              expect(cmdErr).toBe(sharedErrH6a);
              expect(wasDeniedAuditRecorded(cmdErr)).toBe(true);
              throw cmdErr;
            }
          },
          bus,
          innerFallbackH6a,
        ),
      bus,
      outerFallbackH6a,
    ).catch((err: unknown) => err);

    expect(caughtH6a).toBe(sharedErrH6a);
    expect(innerFallbackH6a).not.toHaveBeenCalled();
    expect(outerFallbackH6a).not.toHaveBeenCalled();
    const h6aRows = mock.committedAuditRows.slice(beforeH6a).filter((r) => r.decision === 'DENY');
    expect(h6aRows).toHaveLength(2);
    expect(h6aRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h6a_cmd_target',
      targetId: 'cmd-h6a',
      metadata: { layer: 'command', kind: 'object' },
    });
    expect(h6aRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h6a_wrapper_target',
      targetId: 'wrapper-h6a',
      metadata: { layer: 'wrapper', kind: 'object' },
    });

    // H6b (Round-2 F-001): Same barrier-controlled in-flight command paused while wrapper explicitly
    // calls setDeniedAudit(wrapperEntry), then command fails with primitive 'FORBIDDEN' ->
    // BOTH rows committed (cmd + wrapper, 2 distinct targets, 0 extra row from outer wrapper).
    const beforeH6b = mock.committedAuditRows.length;
    const innerFallbackH6b = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h6b_inner_fallback_must_not_run',
      reason: 'Explicit wrapper stage must take precedence',
    }));
    const outerFallbackH6b = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h6b_outer_fallback_must_not_run',
      reason: 'Outer wrapper must not write 3rd row',
    }));
    let markH6bEntered!: () => void;
    const h6bEntered = new Promise<void>((resolve) => {
      markH6bEntered = resolve;
    });
    let releaseH6b!: () => void;
    const h6bRelease = new Promise<void>((resolve) => {
      releaseH6b = resolve;
    });

    const caughtH6b = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setDeniedAudit) => {
            const execA = bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h6b-cmd',
              payload: { case: 'H6b-cmd' },
              handler: async (tx) => {
                tx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h6b_cmd_target',
                  targetId: 'cmd-h6b',
                  reason: 'In-flight command primitive denial H6b',
                  metadata: { layer: 'command', kind: 'primitive' },
                });
                markH6bEntered();
                await h6bRelease;
                throw 'FORBIDDEN';
              },
            });

            await h6bEntered;
            setDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'h6b_wrapper_target',
              targetId: 'wrapper-h6b',
              reason: 'Unclaimed wrapper primitive denial H6b',
              metadata: { layer: 'wrapper', kind: 'primitive' },
            });
            releaseH6b();

            try {
              return await execA;
            } catch (cmdErr) {
              expect(cmdErr).toBe('FORBIDDEN');
              throw cmdErr;
            }
          },
          bus,
          innerFallbackH6b,
        ),
      bus,
      outerFallbackH6b,
    ).catch((err: unknown) => err);

    expect(caughtH6b).toBe('FORBIDDEN');
    expect(innerFallbackH6b).not.toHaveBeenCalled();
    expect(outerFallbackH6b).not.toHaveBeenCalled();
    const h6bRows = mock.committedAuditRows.slice(beforeH6b).filter((r) => r.decision === 'DENY');
    expect(h6bRows).toHaveLength(2);
    expect(h6bRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h6b_cmd_target',
      targetId: 'cmd-h6b',
      metadata: { layer: 'command', kind: 'primitive' },
    });
    expect(h6bRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h6b_wrapper_target',
      targetId: 'wrapper-h6b',
      metadata: { layer: 'wrapper', kind: 'primitive' },
    });

    // H7 (Round-2 F-006): Pure wrapper-owned DENY persistence (NO bus.execute!) binds ERROR_ORIGIN_CONTEXT
    // so an outer wrapper belonging to a different tenant/principal that explicitly stages its own entry
    // and rethrows the same OpcError cannot persist a cross-tenant row (strictly 1 row for A, 0 for B).
    const beforeH7 = mock.committedAuditRows.length;
    const outerFallbackH7 = vi.fn(() => ({
      companyId: compB,
      principalId: userB,
      operation: 'PublishCapability',
      targetType: 'h7_outer_fallback_must_not_run',
      reason: 'Cross-tenant fallback must not run',
    }));
    const wrapperOwnedErrH7 = new OpcError('FORBIDDEN', 'Pure wrapper-owned denial H7');
    const caughtH7 = await executeWithDeniedAudit(
      async (setOuterDeniedAudit) => {
        try {
          return await executeWithDeniedAudit(
            async (setInnerDeniedAudit) => {
              setInnerDeniedAudit({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h7_inner_wrapper_a',
                targetId: 'wrapper-a-h7',
                reason: 'Pure wrapper-owned denial for Company A / User A',
                metadata: { owner: 'A', via: 'wrapper_only' },
              });
              throw wrapperOwnedErrH7;
            },
            bus,
          );
        } catch (err) {
          expect(err).toBe(wrapperOwnedErrH7);
          expect(wasDeniedAuditRecorded(err)).toBe(true);
          setOuterDeniedAudit({
            companyId: compB,
            principalId: userB,
            operation: 'PublishCapability',
            targetType: 'h7_outer_wrapper_b_must_not_write',
            targetId: 'wrapper-b-h7',
            reason: 'Cross-tenant outer wrapper stage must be blocked by wrapper-bound origin',
          });
          throw err;
        }
      },
      bus,
      outerFallbackH7,
    ).catch((err: unknown) => err);

    expect(caughtH7).toBe(wrapperOwnedErrH7);
    expect(wasDeniedAuditRecorded(wrapperOwnedErrH7)).toBe(true);
    expect(outerFallbackH7).not.toHaveBeenCalled();
    const h7Rows = mock.committedAuditRows.slice(beforeH7).filter((r) => r.decision === 'DENY');
    expect(h7Rows).toHaveLength(1);
    expect(h7Rows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h7_inner_wrapper_a',
      targetId: 'wrapper-a-h7',
      metadata: { owner: 'A', via: 'wrapper_only' },
    });
    expect(h7Rows.filter((r) => r.companyId === compB || r.principalId === userB)).toHaveLength(0);

    // H7b (Round-2 F-006): Verify persistDeniedAuditFallback path + principalId: null also binds
    // company origin and blocks cross-tenant outer wrapper re-attribution, and bus.execute(B)
    // explicitly rethrowing wrapperOwnedErrH7 is also blocked by #resolveAndRecordPostRollbackDeniedAudit.
    const fallbackRecordedEntries: DeniedAuditEntry[] = [];
    const duckTypedBus = {
      recordDeniedAudit: async (entry: DeniedAuditEntry): Promise<string> => {
        fallbackRecordedEntries.push(entry);
        return randomUUID();
      },
    } as unknown as CommandBus;
    const fallbackErrH7b = new OpcError('FORBIDDEN', 'Fallback wrapper-owned tenant denial H7b');
    const caughtH7b = await executeWithDeniedAudit(
      async (setOuterDeniedAudit) => {
        try {
          return await executeWithDeniedAudit(
            async (setInnerDeniedAudit) => {
              setInnerDeniedAudit({
                companyId: compA,
                principalId: null,
                operation: 'PublishCapability',
                targetType: 'h7b_fallback_wrapper_a',
                targetId: 'fallback-a-h7b',
                reason: 'Tenant-wide wrapper-owned denial for Company A',
              });
              throw fallbackErrH7b;
            },
            duckTypedBus,
          );
        } catch (err) {
          expect(err).toBe(fallbackErrH7b);
          expect(wasDeniedAuditRecorded(err)).toBe(true);
          setOuterDeniedAudit({
            companyId: compB,
            principalId: userB,
            operation: 'PublishCapability',
            targetType: 'h7b_outer_b_must_not_write',
            reason: 'Cross-tenant outer wrapper stage must be blocked even when origin principalId is null',
          });
          throw err;
        }
      },
      duckTypedBus,
    ).catch((err: unknown) => err);

    expect(caughtH7b).toBe(fallbackErrH7b);
    expect(fallbackRecordedEntries).toHaveLength(1);
    expect(fallbackRecordedEntries[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h7b_fallback_wrapper_a',
      targetId: 'fallback-a-h7b',
    });

    const beforeH7c = mock.committedAuditRows.length;
    const caughtH7c = await bus
      .execute({
        command: 'PublishCapability',
        companyId: compB,
        actorPrincipalId: userB,
        idempotencyKey: 'unit-h7c-cmd-b',
        payload: { case: 'H7c' },
        handler: async (tx) => {
          tx.recordPostRollbackDeniedAudit?.({
            companyId: compB,
            principalId: userB,
            operation: 'PublishCapability',
            targetType: 'h7c_cmd_b_must_not_write',
            reason: 'Cross-tenant command rethrow of wrapper-owned error must be blocked',
          });
          throw wrapperOwnedErrH7;
        },
      })
      .catch((err: unknown) => err);
    expect(caughtH7c).toBe(wrapperOwnedErrH7);
    expect(mock.committedAuditRows.slice(beforeH7c).filter((r) => r.decision === 'DENY')).toHaveLength(
      0,
    );

    // H8 (Session 2 R3 F-001): successful claimant restores wrapper entry WITH its explicit status
    // under the stage-version guard, so an overlapping sibling's audited rejection still preserves
    // BOTH the sibling's row and the restored explicit wrapper row (0 duplicate from outer wrapper).
    const beforeH8 = mock.committedAuditRows.length;
    let resolveH8ClaimantEntered!: () => void;
    const h8ClaimantEntered = new Promise<void>((r) => {
      resolveH8ClaimantEntered = r;
    });
    let resolveH8ReleaseClaimant!: () => void;
    const h8ReleaseClaimant = new Promise<void>((r) => {
      resolveH8ReleaseClaimant = r;
    });
    let resolveH8SiblingEntered!: () => void;
    const h8SiblingEntered = new Promise<void>((r) => {
      resolveH8SiblingEntered = r;
    });
    let resolveH8ReleaseSibling!: () => void;
    const h8ReleaseSibling = new Promise<void>((r) => {
      resolveH8ReleaseSibling = r;
    });
    const outerFallbackH8 = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h8_outer_fallback_must_not_run',
      reason: 'Outer wrapper fallback must not emit 3rd row',
    }));
    const h8SiblingErr = new OpcError('FORBIDDEN', 'H8 sibling audited denial');

    const caughtH8 = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setWrapperDeniedAudit) => {
            setWrapperDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'h8_restored_wrapper_stage',
              targetId: 'wrapper-h8',
              reason: 'Restored explicit wrapper decision after claimant success',
              metadata: { phase: 'h8_wrapper' },
            });

            const claimantPromise = bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h8-claimant-ok',
              payload: { case: 'H8-claimant' },
              handler: async () => {
                resolveH8ClaimantEntered();
                await h8ReleaseClaimant;
                return { result: { ok: true } };
              },
            });
            await h8ClaimantEntered;

            const siblingPromise = bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h8-sibling-deny',
              payload: { case: 'H8-sibling' },
              deniedAuditTarget: {
                targetType: 'h8_sibling_cmd',
                targetId: 'sibling-h8',
                metadata: { phase: 'h8_sibling' },
              },
              handler: async () => {
                resolveH8SiblingEntered();
                await h8ReleaseSibling;
                throw h8SiblingErr;
              },
            });
            await h8SiblingEntered;

            resolveH8ReleaseClaimant();
            await claimantPromise;

            resolveH8ReleaseSibling();
            return await siblingPromise;
          },
          bus,
        ),
      bus,
      outerFallbackH8,
    ).catch((err: unknown) => err);

    expect(caughtH8).toBe(h8SiblingErr);
    expect(outerFallbackH8).not.toHaveBeenCalled();
    const h8Rows = mock.committedAuditRows.slice(beforeH8).filter((r) => r.decision === 'DENY');
    expect(h8Rows).toHaveLength(2);
    expect(h8Rows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h8_sibling_cmd',
      targetId: 'sibling-h8',
      metadata: { phase: 'h8_sibling', code: 'FORBIDDEN', handlerDenied: true },
    });
    expect(h8Rows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h8_restored_wrapper_stage',
      targetId: 'wrapper-h8',
      metadata: { phase: 'h8_wrapper' },
    });

    // H9a (Session 2 R3 F-007 wrapper boundary): explicit cross-tenant wrapper stage after catching
    // a recorded primitive rejection MUST NOT discard primitive origin or write a mismatched tenant row.
    const beforeH9a = mock.committedAuditRows.length;
    const grandOuterFallbackH9a = vi.fn(() => ({
      companyId: compB,
      principalId: userB,
      operation: 'PublishCapability',
      targetType: 'h9a_grand_outer_must_not_run',
      reason: 'Grand outer fallback must not run for propagated primitive',
    }));
    const caughtH9a = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setWrapperDeniedAudit) => {
            try {
              return await bus.execute({
                command: 'PublishCapability',
                companyId: compA,
                actorPrincipalId: userA,
                idempotencyKey: 'unit-h9a-inner-a',
                payload: { case: 'H9a-inner' },
                handler: async (tx) => {
                  tx.recordPostRollbackDeniedAudit?.({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: 'h9a_inner_prim_a',
                    targetId: 'inner-a-h9a',
                    reason: 'Inner Company A primitive denial',
                  });
                  throw 'FORBIDDEN';
                },
              });
            } catch (err) {
              setWrapperDeniedAudit({
                companyId: compB,
                principalId: userB,
                operation: 'PublishCapability',
                targetType: 'h9a_wrapper_b_must_not_write',
                targetId: 'wrapper-b-h9a',
                reason: 'Cross-tenant wrapper stage must be blocked by preserved primitive origin',
              });
              throw err;
            }
          },
          bus,
        ),
      bus,
      grandOuterFallbackH9a,
    ).catch((err: unknown) => err);

    expect(caughtH9a).toBe('FORBIDDEN');
    expect(grandOuterFallbackH9a).not.toHaveBeenCalled();
    const h9aRows = mock.committedAuditRows.slice(beforeH9a).filter((r) => r.decision === 'DENY');
    expect(h9aRows).toHaveLength(1);
    expect(h9aRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h9a_inner_prim_a',
      targetId: 'inner-a-h9a',
    });

    // H9b (Session 2 R3 F-007 command boundary): outer command for Company B catching Company A's
    // recorded primitive and explicitly staging a Company B denial MUST be blocked by primitive origin.
    const beforeH9b = mock.committedAuditRows.length;
    const caughtH9b = await bus
      .execute({
        command: 'PublishCapability',
        companyId: compB,
        actorPrincipalId: userB,
        idempotencyKey: 'unit-h9b-outer-b',
        payload: { case: 'H9b-outer' },
        handler: async (outerTx) => {
          try {
            await bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h9b-inner-a',
              payload: { case: 'H9b-inner' },
              handler: async (innerTx) => {
                innerTx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h9b_inner_prim_a',
                  targetId: 'inner-a-h9b',
                  reason: 'Inner Company A primitive denial',
                });
                throw 'FORBIDDEN';
              },
            });
          } catch (err) {
            outerTx.recordPostRollbackDeniedAudit?.({
              companyId: compB,
              principalId: userB,
              operation: 'PublishCapability',
              targetType: 'h9b_outer_cmd_b_must_not_write',
              targetId: 'outer-b-h9b',
              reason: 'Cross-tenant outer command stage must be blocked by child primitive origin',
            });
            throw err;
          }
          return { result: 'unreachable' };
        },
      })
      .catch((err: unknown) => err);

    expect(caughtH9b).toBe('FORBIDDEN');
    const h9bRows = mock.committedAuditRows.slice(beforeH9b).filter((r) => r.decision === 'DENY');
    expect(h9bRows).toHaveLength(1);
    expect(h9bRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h9b_inner_prim_a',
      targetId: 'inner-a-h9b',
    });

    // H9c (Session 2 R3 F-007 nested pure-wrapper primitive origin): inner wrapper (Company A) persists
    // primitive denial; outer wrapper (Company B) explicitly stages and rethrows same primitive -> 0 B rows.
    const beforeH9c = mock.committedAuditRows.length;
    const caughtH9c = await executeWithDeniedAudit(
      async (setOuterDeniedAudit) => {
        try {
          return await executeWithDeniedAudit(async (setInnerDeniedAudit) => {
            setInnerDeniedAudit({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'h9c_inner_wrapper_prim_a',
              targetId: 'inner-wrapper-a-h9c',
              reason: 'Inner wrapper Company A primitive denial',
            });
            throw 'FORBIDDEN';
          }, bus);
        } catch (err) {
          setOuterDeniedAudit({
            companyId: compB,
            principalId: userB,
            operation: 'PublishCapability',
            targetType: 'h9c_outer_wrapper_b_must_not_write',
            targetId: 'outer-wrapper-b-h9c',
            reason: 'Cross-tenant outer wrapper stage must be blocked by inner wrapper primitive origin',
          });
          throw err;
        }
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtH9c).toBe('FORBIDDEN');
    const h9cRows = mock.committedAuditRows.slice(beforeH9c).filter((r) => r.decision === 'DENY');
    expect(h9cRows).toHaveLength(1);
    expect(h9cRows[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h9c_inner_wrapper_prim_a',
      targetId: 'inner-wrapper-a-h9c',
    });

    // H10a (F-001): Command (compA, userA) stages a tenant-level denial (principalId: null) and throws
    // primitive 'TENANT_PRIM_DENY' -> persists 1 row with principalId: null AND propagates { compA, userA },
    // blocking an outer wrapper explicitly staging { compA, userA2 } (different principal, same tenant).
    const beforeH10a = mock.committedAuditRows.length;
    const grandOuterFallbackH10a = vi.fn(() => ({
      companyId: compA,
      principalId: userA2,
      operation: 'PublishCapability',
      targetType: 'h10a_grand_outer_must_not_run',
      reason: 'Grand outer fallback must not run for propagated tenant-level primitive',
    }));
    const caughtH10a = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(
          async (setOuterDeniedAudit) => {
            try {
              return await bus.execute({
                command: 'PublishCapability',
                companyId: compA,
                actorPrincipalId: userA,
                idempotencyKey: 'unit-h10a-inner-a1',
                payload: { case: 'H10a-inner' },
                handler: async (tx) => {
                  tx.recordPostRollbackDeniedAudit?.({
                    companyId: compA,
                    principalId: null,
                    operation: 'PublishCapability',
                    targetType: 'h10a_inner_tenant_prim',
                    targetId: 'inner-h10a',
                    reason: 'Tenant-level primitive denial by authenticated actor A1',
                  });
                  throw 'TENANT_PRIM_DENY';
                },
              });
            } catch (err) {
              setOuterDeniedAudit({
                companyId: compA,
                principalId: userA2,
                operation: 'PublishCapability',
                targetType: 'h10a_outer_a2_must_not_write',
                targetId: 'outer-a2-h10a',
                reason: 'Same-tenant different-principal wrapper stage must be blocked',
              });
              throw err;
            }
          },
          bus,
        ),
      bus,
      grandOuterFallbackH10a,
    ).catch((err: unknown) => err);

    expect(caughtH10a).toBe('TENANT_PRIM_DENY');
    expect(grandOuterFallbackH10a).not.toHaveBeenCalled();
    const h10aRows = mock.committedAuditRows.slice(beforeH10a).filter((r) => r.decision === 'DENY');
    expect(h10aRows).toHaveLength(1);
    expect(h10aRows[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10a_inner_tenant_prim',
      targetId: 'inner-h10a',
    });
    expect(h10aRows.filter((r) => r.principalId === userA2)).toHaveLength(0);

    // H10b (F-001): Propagating through a middle wrapper that explicitly stages another nullable
    // tenant-level row ({ compA, principalId: null }) STILL preserves userA origin, blocking BOTH
    // an outer wrapper AND an outer command for { compA, userA2 } (while still allowing userA).
    const beforeH10bWrapper = mock.committedAuditRows.length;
    const caughtH10bWrapper = await executeWithDeniedAudit(
      async (setOuterDeniedAudit) => {
        try {
          return await executeWithDeniedAudit(
            async (setMiddleDeniedAudit) => {
              try {
                return await bus.execute({
                  command: 'PublishCapability',
                  companyId: compA,
                  actorPrincipalId: userA,
                  idempotencyKey: 'unit-h10b-wrapper-inner',
                  payload: { case: 'H10b-wrapper-inner' },
                  handler: async (tx) => {
                    tx.recordPostRollbackDeniedAudit?.({
                      companyId: compA,
                      principalId: null,
                      operation: 'PublishCapability',
                      targetType: 'h10b_inner_tenant_prim',
                      targetId: 'inner-h10b',
                      reason: 'Inner command tenant-level primitive denial',
                    });
                    throw 'TENANT_PRIM_DENY';
                  },
                });
              } catch (err) {
                setMiddleDeniedAudit({
                  companyId: compA,
                  principalId: null,
                  operation: 'PublishCapability',
                  targetType: 'h10b_middle_tenant_prim',
                  targetId: 'middle-h10b',
                  reason: 'Middle wrapper nullable tenant-level denial must not downgrade origin',
                });
                throw err;
              }
            },
            bus,
          );
        } catch (err) {
          setOuterDeniedAudit({
            companyId: compA,
            principalId: userA2,
            operation: 'PublishCapability',
            targetType: 'h10b_outer_a2_must_not_write',
            targetId: 'outer-a2-h10b',
            reason: 'Outer wrapper for actor A2 must still be blocked after middle nullable stage',
          });
          throw err;
        }
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtH10bWrapper).toBe('TENANT_PRIM_DENY');
    const h10bWrapperRows = mock.committedAuditRows
      .slice(beforeH10bWrapper)
      .filter((r) => r.decision === 'DENY');
    expect(h10bWrapperRows).toHaveLength(2);
    expect(h10bWrapperRows[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10b_inner_tenant_prim',
      targetId: 'inner-h10b',
    });
    expect(h10bWrapperRows[1]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10b_middle_tenant_prim',
      targetId: 'middle-h10b',
    });
    expect(h10bWrapperRows.filter((r) => r.principalId === userA2)).toHaveLength(0);

    // Outer command for { compA, userA2 } catching inner { compA, userA } through middle nullable wrapper:
    const beforeH10bCmd = mock.committedAuditRows.length;
    const caughtH10bCmd = await bus
      .execute({
        command: 'PublishCapability',
        companyId: compA,
        actorPrincipalId: userA2,
        idempotencyKey: 'unit-h10b-outer-cmd-a2',
        payload: { case: 'H10b-outer-cmd-a2' },
        handler: async (outerTx) => {
          try {
            await executeWithDeniedAudit(
              async (setMiddleDeniedAudit) => {
                try {
                  return await bus.execute({
                    command: 'PublishCapability',
                    companyId: compA,
                    actorPrincipalId: userA,
                    idempotencyKey: 'unit-h10b-inner-cmd-a1',
                    payload: { case: 'H10b-inner-cmd-a1' },
                    handler: async (innerTx) => {
                      innerTx.recordPostRollbackDeniedAudit?.({
                        companyId: compA,
                        principalId: null,
                        operation: 'PublishCapability',
                        targetType: 'h10b_cmd_inner_tenant_prim',
                        targetId: 'cmd-inner-h10b',
                        reason: 'Inner command tenant-level primitive denial',
                      });
                      throw 'TENANT_PRIM_DENY';
                    },
                  });
                } catch (err) {
                  setMiddleDeniedAudit({
                    companyId: compA,
                    principalId: null,
                    operation: 'PublishCapability',
                    targetType: 'h10b_cmd_middle_tenant_prim',
                    targetId: 'cmd-middle-h10b',
                    reason: 'Middle nullable wrapper must preserve A1 origin for outer command',
                  });
                  throw err;
                }
              },
              bus,
            );
          } catch (err) {
            outerTx.recordPostRollbackDeniedAudit?.({
              companyId: compA,
              principalId: userA2,
              operation: 'PublishCapability',
              targetType: 'h10b_outer_cmd_a2_must_not_write',
              targetId: 'outer-cmd-a2-h10b',
              reason: 'Outer command for A2 must be blocked by preserved A1 origin',
            });
            throw err;
          }
          return { result: 'unreachable' };
        },
      })
      .catch((err: unknown) => err);

    expect(caughtH10bCmd).toBe('TENANT_PRIM_DENY');
    const h10bCmdRows = mock.committedAuditRows
      .slice(beforeH10bCmd)
      .filter((r) => r.decision === 'DENY');
    expect(h10bCmdRows).toHaveLength(2);
    expect(h10bCmdRows[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10b_cmd_inner_tenant_prim',
    });
    expect(h10bCmdRows[1]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10b_cmd_middle_tenant_prim',
    });
    expect(h10bCmdRows.filter((r) => r.principalId === userA2)).toHaveLength(0);

    // Same chain with outer wrapper for the SAME authenticated actor userA IS still allowed:
    const beforeH10bSameActor = mock.committedAuditRows.length;
    const caughtH10bSameActor = await executeWithDeniedAudit(
      async (setOuterDeniedAudit) => {
        try {
          return await executeWithDeniedAudit(
            async (setMiddleDeniedAudit) => {
              try {
                return await bus.execute({
                  command: 'PublishCapability',
                  companyId: compA,
                  actorPrincipalId: userA,
                  idempotencyKey: 'unit-h10b-same-actor-inner',
                  payload: { case: 'H10b-same-actor' },
                  handler: async (tx) => {
                    tx.recordPostRollbackDeniedAudit?.({
                      companyId: compA,
                      principalId: null,
                      operation: 'PublishCapability',
                      targetType: 'h10b_same_inner',
                      targetId: 'same-inner-h10b',
                      reason: 'Inner tenant denial by A1',
                    });
                    throw 'TENANT_PRIM_DENY';
                  },
                });
              } catch (err) {
                setMiddleDeniedAudit({
                  companyId: compA,
                  principalId: null,
                  operation: 'PublishCapability',
                  targetType: 'h10b_same_middle',
                  targetId: 'same-middle-h10b',
                  reason: 'Middle nullable denial',
                });
                throw err;
              }
            },
            bus,
          );
        } catch (err) {
          setOuterDeniedAudit({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'h10b_same_outer_a1_allowed',
            targetId: 'same-outer-a1-h10b',
            reason: 'Outer wrapper for the same authenticated actor A1 remains permitted',
          });
          throw err;
        }
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtH10bSameActor).toBe('TENANT_PRIM_DENY');
    const h10bSameActorRows = mock.committedAuditRows
      .slice(beforeH10bSameActor)
      .filter((r) => r.decision === 'DENY');
    expect(h10bSameActorRows).toHaveLength(3);
    expect(h10bSameActorRows[2]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10b_same_outer_a1_allowed',
    });

    // H10c (F-001): Genuinely wrapper-owned tenant-level primitive denial (origin === undefined,
    // principalId: null) still persists with principalId: null, blocks cross-tenant outer stage,
    // upgrades origin when a same-tenant wrapper attributes userA, and works on fallback bus path.
    const beforeH10c = mock.committedAuditRows.length;
    const caughtH10c = await executeWithDeniedAudit(
      async (setOuterDeniedAudit) => {
        try {
          return await executeWithDeniedAudit(
            async (setMiddleDeniedAudit) => {
              try {
                return await executeWithDeniedAudit(async (setInnerDeniedAudit) => {
                  setInnerDeniedAudit({
                    companyId: compA,
                    principalId: null,
                    operation: 'PublishCapability',
                    targetType: 'h10c_wrapper_owned_tenant_prim',
                    targetId: 'wrapper-owned-h10c',
                    reason: 'Genuinely wrapper-owned tenant-level primitive denial',
                  });
                  throw 'WRAPPER_OWNED_TENANT_PRIM';
                }, bus);
              } catch (err) {
                setMiddleDeniedAudit({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h10c_middle_a1_upgrade',
                  targetId: 'middle-a1-h10c',
                  reason: 'Same-tenant wrapper narrows null origin to userA',
                });
                throw err;
              }
            },
            bus,
          );
        } catch (err) {
          setOuterDeniedAudit({
            companyId: compA,
            principalId: userA2,
            operation: 'PublishCapability',
            targetType: 'h10c_outer_a2_must_not_write',
            reason: 'After middle wrapper bound userA, outer A2 stage must be blocked',
          });
          throw err;
        }
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtH10c).toBe('WRAPPER_OWNED_TENANT_PRIM');
    const h10cRows = mock.committedAuditRows.slice(beforeH10c).filter((r) => r.decision === 'DENY');
    expect(h10cRows).toHaveLength(2);
    expect(h10cRows[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10c_wrapper_owned_tenant_prim',
      targetId: 'wrapper-owned-h10c',
    });
    expect(h10cRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10c_middle_a1_upgrade',
      targetId: 'middle-a1-h10c',
    });

    // Verify persistDeniedAuditFallback (duck-typed bus) also preserves non-null origin across nullable middle stage:
    const fallbackH10Entries: DeniedAuditEntry[] = [];
    const duckTypedBusH10 = {
      recordDeniedAudit: async (entry: DeniedAuditEntry): Promise<string> => {
        fallbackH10Entries.push(entry);
        return randomUUID();
      },
    } as unknown as CommandBus;
    const caughtH10Fallback = await executeWithDeniedAudit(
      async (setOuter) => {
        try {
          return await executeWithDeniedAudit(
            async (setMiddle) => {
              try {
                return await executeWithDeniedAudit(async (setInner) => {
                  setInner({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: 'h10c_fallback_inner_a1',
                    reason: 'Inner fallback wrapper denial by A1',
                  });
                  throw 'FALLBACK_TENANT_PRIM';
                }, duckTypedBusH10);
              } catch (err) {
                setMiddle({
                  companyId: compA,
                  principalId: null,
                  operation: 'PublishCapability',
                  targetType: 'h10c_fallback_middle_null',
                  reason: 'Middle nullable fallback stage must preserve A1 origin',
                });
                throw err;
              }
            },
            duckTypedBusH10,
          );
        } catch (err) {
          setOuter({
            companyId: compA,
            principalId: userA2,
            operation: 'PublishCapability',
            targetType: 'h10c_fallback_outer_a2_must_not_write',
            reason: 'Outer A2 stage must be blocked on fallback bus too',
          });
          throw err;
        }
      },
      duckTypedBusH10,
    ).catch((err: unknown) => err);

    expect(caughtH10Fallback).toBe('FALLBACK_TENANT_PRIM');
    expect(fallbackH10Entries).toHaveLength(2);
    expect(fallbackH10Entries[0]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10c_fallback_inner_a1',
    });
    expect(fallbackH10Entries[1]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10c_fallback_middle_null',
    });

    // H10c Object Case 1 (F-004 wrapper-bound refinement): Wrapper-owned tenant-level (principalId: null)
    // Error object refined to userA by a middle wrapper must block BOTH an outer wrapper AND an outer
    // CommandBus.execute for same-tenant different-principal userA2, while still allowing userA.
    const beforeH10cObjWrap = mock.committedAuditRows.length;
    const objErr1 = new OpcError('FORBIDDEN', 'Wrapper-owned tenant-level object denial H10c-1');
    const caughtH10cObjWrap = await executeWithDeniedAudit(
      async (setOuterSameA1) => {
        try {
          return await bus.execute({
            command: 'PublishCapability',
            companyId: compA,
            actorPrincipalId: userA2,
            idempotencyKey: 'unit-h10c-obj-wrap-outer-cmd-a2',
            payload: { case: 'H10c-obj-wrap-outer-cmd-a2' },
            handler: async (outerTx) => {
              try {
                await executeWithDeniedAudit(
                  async (setOuterA2) => {
                    try {
                      return await executeWithDeniedAudit(
                        async (setMiddleA1) => {
                          try {
                            return await executeWithDeniedAudit(async (setInnerNull) => {
                              setInnerNull({
                                companyId: compA,
                                principalId: null,
                                operation: 'PublishCapability',
                                targetType: 'h10c_obj_wrap_inner_null',
                                targetId: 'obj-wrap-inner-null',
                                reason: 'Wrapper-owned tenant-level object denial',
                              });
                              throw objErr1;
                            }, bus);
                          } catch (err) {
                            setMiddleA1({
                              companyId: compA,
                              principalId: userA,
                              operation: 'PublishCapability',
                              targetType: 'h10c_obj_wrap_middle_a1_refine',
                              targetId: 'obj-wrap-middle-a1',
                              reason: 'Middle wrapper refines null object origin to userA',
                            });
                            throw err;
                          }
                        },
                        bus,
                      );
                    } catch (err) {
                      setOuterA2({
                        companyId: compA,
                        principalId: userA2,
                        operation: 'PublishCapability',
                        targetType: 'h10c_obj_wrap_outer_wrap_a2_must_not_write',
                        targetId: 'obj-wrap-outer-wrap-a2',
                        reason: 'Outer wrapper for userA2 must be blocked after userA refinement',
                      });
                      throw err;
                    }
                  },
                  bus,
                );
              } catch (err) {
                outerTx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA2,
                  operation: 'PublishCapability',
                  targetType: 'h10c_obj_wrap_outer_cmd_a2_must_not_write',
                  targetId: 'obj-wrap-outer-cmd-a2',
                  reason: 'Outer command for userA2 must be blocked after userA refinement',
                });
                throw err;
              }
              return { result: 'unreachable' };
            },
          });
        } catch (err) {
          setOuterSameA1({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'h10c_obj_wrap_outer_a1_allowed',
            targetId: 'obj-wrap-outer-a1',
            reason: 'Same-principal outer wrapper for userA remains allowed after refinement',
          });
          throw err;
        }
      },
      bus,
    ).catch((err: unknown) => err);

    expect(caughtH10cObjWrap).toBe(objErr1);
    expect(wasDeniedAuditRecorded(objErr1)).toBe(true);
    const h10cObjWrapRows = mock.committedAuditRows
      .slice(beforeH10cObjWrap)
      .filter((r) => r.decision === 'DENY');
    expect(h10cObjWrapRows).toHaveLength(3);
    expect(h10cObjWrapRows[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10c_obj_wrap_inner_null',
      targetId: 'obj-wrap-inner-null',
    });
    expect(h10cObjWrapRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10c_obj_wrap_middle_a1_refine',
      targetId: 'obj-wrap-middle-a1',
    });
    expect(h10cObjWrapRows[2]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10c_obj_wrap_outer_a1_allowed',
      targetId: 'obj-wrap-outer-a1',
    });
    expect(h10cObjWrapRows.filter((r) => r.principalId === userA2)).toHaveLength(0);

    // H10c Object Case 2 (F-004 command-bound refinement): Wrapper-owned tenant-level Error object
    // refined inside CommandBus.execute(compA, userA) must block BOTH enclosing outer wrapper AND
    // enclosing outer CommandBus.execute for same-tenant different-principal userA2.
    const beforeH10cObjCmd = mock.committedAuditRows.length;
    const objErr2 = new OpcError('FORBIDDEN', 'Wrapper-owned tenant-level object denial H10c-2');
    const caughtH10cObjCmd = await bus
      .execute({
        command: 'PublishCapability',
        companyId: compA,
        actorPrincipalId: userA2,
        idempotencyKey: 'unit-h10c-obj-cmd-outer-cmd-a2',
        payload: { case: 'H10c-obj-cmd-outer-cmd-a2' },
        handler: async (outerTx) => {
          try {
            await executeWithDeniedAudit(
              async (setOuterA2) => {
                try {
                  return await bus.execute({
                    command: 'PublishCapability',
                    companyId: compA,
                    actorPrincipalId: userA,
                    idempotencyKey: 'unit-h10c-obj-cmd-inner-cmd-a1',
                    payload: { case: 'H10c-obj-cmd-inner-cmd-a1' },
                    handler: async (innerTx) => {
                      try {
                        await executeWithDeniedAudit(async (setInnerNull) => {
                          setInnerNull({
                            companyId: compA,
                            principalId: null,
                            operation: 'PublishCapability',
                            targetType: 'h10c_obj_cmd_inner_null',
                            targetId: 'obj-cmd-inner-null',
                            reason: 'Wrapper-owned tenant-level object denial inside command',
                          });
                          throw objErr2;
                        }, bus);
                      } catch (err) {
                        innerTx.recordPostRollbackDeniedAudit?.({
                          companyId: compA,
                          principalId: userA,
                          operation: 'PublishCapability',
                          targetType: 'h10c_obj_cmd_inner_a1_refine',
                          targetId: 'obj-cmd-inner-a1',
                          reason: 'Authenticated command refines null object origin to userA',
                        });
                        throw err;
                      }
                      return { result: 'unreachable' };
                    },
                  });
                } catch (err) {
                  setOuterA2({
                    companyId: compA,
                    principalId: userA2,
                    operation: 'PublishCapability',
                    targetType: 'h10c_obj_cmd_outer_wrap_a2_must_not_write',
                    targetId: 'obj-cmd-outer-wrap-a2',
                    reason: 'Outer wrapper for userA2 must be blocked after command refinement',
                  });
                  throw err;
                }
              },
              bus,
            );
          } catch (err) {
            outerTx.recordPostRollbackDeniedAudit?.({
              companyId: compA,
              principalId: userA2,
              operation: 'PublishCapability',
              targetType: 'h10c_obj_cmd_outer_cmd_a2_must_not_write',
              targetId: 'obj-cmd-outer-cmd-a2',
              reason: 'Outer command for userA2 must be blocked after command refinement',
            });
            throw err;
          }
          return { result: 'unreachable' };
        },
      })
      .catch((err: unknown) => err);

    expect(caughtH10cObjCmd).toBe(objErr2);
    expect(wasDeniedAuditRecorded(objErr2)).toBe(true);
    const h10cObjCmdRows = mock.committedAuditRows
      .slice(beforeH10cObjCmd)
      .filter((r) => r.decision === 'DENY');
    expect(h10cObjCmdRows).toHaveLength(2);
    expect(h10cObjCmdRows[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10c_obj_cmd_inner_null',
      targetId: 'obj-cmd-inner-null',
    });
    expect(h10cObjCmdRows[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10c_obj_cmd_inner_a1_refine',
      targetId: 'obj-cmd-inner-a1',
    });
    expect(h10cObjCmdRows.filter((r) => r.principalId === userA2)).toHaveLength(0);

    // H10c Object Case 3 (F-004 duck-typed fallback persister): persistDeniedAuditFallback must also
    // refine { compA, null } -> { compA, userA } after persistence and block subsequent { compA, userA2 },
    // while a failed persistence must NOT mutate ERROR_ORIGIN_CONTEXT prematurely.
    const fallbackObjEntries: DeniedAuditEntry[] = [];
    const duckTypedBusH10Obj = {
      recordDeniedAudit: async (entry: DeniedAuditEntry): Promise<string> => {
        fallbackObjEntries.push(entry);
        return randomUUID();
      },
    } as unknown as CommandBus;
    const objErrFallback = new OpcError(
      'FORBIDDEN',
      'Fallback wrapper-owned tenant-level object denial H10c',
    );
    const caughtH10ObjFallback = await executeWithDeniedAudit(
      async (setOuterA2) => {
        try {
          return await executeWithDeniedAudit(
            async (setMiddleA1) => {
              try {
                return await executeWithDeniedAudit(async (setInnerNull) => {
                  setInnerNull({
                    companyId: compA,
                    principalId: null,
                    operation: 'PublishCapability',
                    targetType: 'h10c_obj_fallback_inner_null',
                    targetId: 'obj-fallback-inner-null',
                    reason: 'Inner fallback tenant-level object denial',
                  });
                  throw objErrFallback;
                }, duckTypedBusH10Obj);
              } catch (err) {
                setMiddleA1({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h10c_obj_fallback_middle_a1_refine',
                  targetId: 'obj-fallback-middle-a1',
                  reason: 'Middle fallback wrapper refines null object origin to userA',
                });
                throw err;
              }
            },
            duckTypedBusH10Obj,
          );
        } catch (err) {
          setOuterA2({
            companyId: compA,
            principalId: userA2,
            operation: 'PublishCapability',
            targetType: 'h10c_obj_fallback_outer_a2_must_not_write',
            reason: 'Outer userA2 stage must be blocked on duck-typed fallback bus too',
          });
          throw err;
        }
      },
      duckTypedBusH10Obj,
    ).catch((err: unknown) => err);

    expect(caughtH10ObjFallback).toBe(objErrFallback);
    expect(wasDeniedAuditRecorded(objErrFallback)).toBe(true);
    expect(fallbackObjEntries).toHaveLength(2);
    expect(fallbackObjEntries[0]).toMatchObject({
      companyId: compA,
      principalId: null,
      targetType: 'h10c_obj_fallback_inner_null',
      targetId: 'obj-fallback-inner-null',
    });
    expect(fallbackObjEntries[1]).toMatchObject({
      companyId: compA,
      principalId: userA,
      targetType: 'h10c_obj_fallback_middle_a1_refine',
      targetId: 'obj-fallback-middle-a1',
    });
    expect(fallbackObjEntries.filter((e) => e.principalId === userA2)).toHaveLength(0);

    // Failed persistence of { compA, userA } must NOT refine { compA, null } prematurely:
    const failingFallbackBus = {
      recordDeniedAudit: async (): Promise<string> => {
        throw new Error('transient audit persistence failure');
      },
    } as unknown as CommandBus;
    const objErrFailRefine = new OpcError('FORBIDDEN', 'Failed refinement preserves null origin');
    const emitWarnSpyH10c = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
    try {
      await executeWithDeniedAudit(async (setInnerNull) => {
        setInnerNull({
          companyId: compA,
          principalId: null,
          operation: 'PublishCapability',
          targetType: 'h10c_obj_fail_refine_inner_null',
          reason: 'Initial tenant-level object denial',
        });
        throw objErrFailRefine;
      }, duckTypedBusH10Obj).catch(() => undefined);

      const failCaught = await executeWithDeniedAudit(async (setMiddleA1Fail) => {
        setMiddleA1Fail({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'h10c_obj_fail_refine_middle_a1',
          reason: 'Failing refinement attempt must not bind userA',
        });
        throw objErrFailRefine;
      }, failingFallbackBus).catch((err: unknown) => err);
      expect(failCaught).toBeInstanceOf(DeniedAuditPersistenceError);

      await executeWithDeniedAudit(async (setSubsequentA2) => {
        setSubsequentA2({
          companyId: compA,
          principalId: userA2,
          operation: 'PublishCapability',
          targetType: 'h10c_obj_fail_refine_subsequent_a2_allowed',
          reason: 'Because userA persistence failed, origin stayed null so userA2 can now bind it',
        });
        throw objErrFailRefine;
      }, duckTypedBusH10Obj).catch(() => undefined);

      await executeWithDeniedAudit(async (setLaterA1Blocked) => {
        setLaterA1Blocked({
          companyId: compA,
          principalId: userA,
          operation: 'PublishCapability',
          targetType: 'h10c_obj_fail_refine_later_a1_must_not_write',
          reason: 'Once userA2 succeeded, userA must now be blocked',
        });
        throw objErrFailRefine;
      }, duckTypedBusH10Obj).catch(() => undefined);
    } finally {
      emitWarnSpyH10c.mockRestore();
    }

    expect(
      fallbackObjEntries.filter(
        (e) =>
          e.targetType === 'h10c_obj_fail_refine_inner_null' ||
          e.targetType === 'h10c_obj_fail_refine_subsequent_a2_allowed' ||
          e.targetType === 'h10c_obj_fail_refine_later_a1_must_not_write',
      ),
    ).toEqual([
      expect.objectContaining({
        companyId: compA,
        principalId: null,
        targetType: 'h10c_obj_fail_refine_inner_null',
      }),
      expect.objectContaining({
        companyId: compA,
        principalId: userA2,
        targetType: 'h10c_obj_fail_refine_subsequent_a2_allowed',
      }),
    ]);

    // H11a (F-002 wrapper catch boundary): Two overlapping branches from different origins (compA/userA
    // and compB/userB) reject with the exact same primitive 'OVERLAP_PRIM_FORBIDDEN' in BOTH settlement
    // orders (A-then-B and B-then-A). Both inner branch rows are preserved, NO 3rd attributed row is written
    // by ambiguous explicit stages for A, B, or C, and unresolved multi-origin ambiguity propagates upward.
    for (const order of ['A_THEN_B', 'B_THEN_A'] as const) {
      const beforeH11a = mock.committedAuditRows.length;
      let markAEntered!: () => void;
      const aEntered = new Promise<void>((r) => {
        markAEntered = r;
      });
      let markBEntered!: () => void;
      const bEntered = new Promise<void>((r) => {
        markBEntered = r;
      });
      let releaseA!: () => void;
      const aRelease = new Promise<void>((r) => {
        releaseA = r;
      });
      let releaseB!: () => void;
      const bRelease = new Promise<void>((r) => {
        releaseB = r;
      });
      const topFallbackH11a = vi.fn(() => ({
        companyId: compA,
        principalId: userA,
        operation: 'PublishCapability',
        targetType: `h11a_top_fallback_must_not_run_${order}`,
        reason: 'Top fallback must not write duplicate row on ambiguous primitive',
      }));

      const caughtH11a = await executeWithDeniedAudit(
        async () =>
          await executeWithDeniedAudit(
            async (setGrandOuterC) => {
              try {
                return await executeWithDeniedAudit(
                  async (setOuterB) => {
                    try {
                      return await executeWithDeniedAudit(async (setMiddleA) => {
                        const branchA = bus.execute({
                          command: 'PublishCapability',
                          companyId: compA,
                          actorPrincipalId: userA,
                          idempotencyKey: `unit-h11a-${order}-a`,
                          payload: { case: `H11a-${order}-A` },
                          handler: async (tx) => {
                            markAEntered();
                            await aRelease;
                            tx.recordPostRollbackDeniedAudit?.({
                              companyId: compA,
                              principalId: userA,
                              operation: 'PublishCapability',
                              targetType: `h11a_branch_a_${order}`,
                              targetId: `branch-a-${order}`,
                              reason: 'Branch A primitive denial',
                            });
                            throw 'OVERLAP_PRIM_FORBIDDEN';
                          },
                        });
                        const branchB = bus.execute({
                          command: 'PublishCapability',
                          companyId: compB,
                          actorPrincipalId: userB,
                          idempotencyKey: `unit-h11a-${order}-b`,
                          payload: { case: `H11a-${order}-B` },
                          handler: async (tx) => {
                            markBEntered();
                            await bRelease;
                            tx.recordPostRollbackDeniedAudit?.({
                              companyId: compB,
                              principalId: userB,
                              operation: 'PublishCapability',
                              targetType: `h11a_branch_b_${order}`,
                              targetId: `branch-b-${order}`,
                              reason: 'Branch B primitive denial',
                            });
                            throw 'OVERLAP_PRIM_FORBIDDEN';
                          },
                        });

                        await Promise.all([aEntered, bEntered]);
                        if (order === 'A_THEN_B') {
                          releaseA();
                          await Promise.allSettled([branchA]);
                          releaseB();
                          await Promise.allSettled([branchB]);
                        } else {
                          releaseB();
                          await Promise.allSettled([branchB]);
                          releaseA();
                          await Promise.allSettled([branchA]);
                        }

                        setMiddleA({
                          companyId: compA,
                          principalId: userA,
                          operation: 'PublishCapability',
                          targetType: `h11a_middle_a_must_not_write_${order}`,
                          reason: 'Ambiguous multi-origin wrapper stage for A must fail closed',
                        });
                        throw 'OVERLAP_PRIM_FORBIDDEN';
                      }, bus);
                    } catch (err) {
                      setOuterB({
                        companyId: compB,
                        principalId: userB,
                        operation: 'PublishCapability',
                        targetType: `h11a_outer_b_must_not_write_${order}`,
                        reason: 'Ambiguous multi-origin outer wrapper stage for B must fail closed',
                      });
                      throw err;
                    }
                  },
                  bus,
                );
              } catch (err) {
                setGrandOuterC({
                  companyId: compC,
                  principalId: userC,
                  operation: 'PublishCapability',
                  targetType: `h11a_grand_outer_c_must_not_write_${order}`,
                  reason: 'Ambiguous multi-origin grand-outer stage for C must fail closed',
                });
                throw err;
              }
            },
            bus,
          ),
        bus,
        topFallbackH11a,
      ).catch((err: unknown) => err);

      expect(caughtH11a).toBe('OVERLAP_PRIM_FORBIDDEN');
      expect(topFallbackH11a).not.toHaveBeenCalled();
      const h11aRows = mock.committedAuditRows
        .slice(beforeH11a)
        .filter((r) => r.decision === 'DENY');
      expect(h11aRows).toHaveLength(2);
      expect(
        h11aRows.find(
          (r) =>
            r.companyId === compA &&
            r.principalId === userA &&
            r.targetType === `h11a_branch_a_${order}`,
        ),
      ).toBeDefined();
      expect(
        h11aRows.find(
          (r) =>
            r.companyId === compB &&
            r.principalId === userB &&
            r.targetType === `h11a_branch_b_${order}`,
        ),
      ).toBeDefined();
      expect(h11aRows.filter((r) => r.companyId === compC)).toHaveLength(0);
    }

    // H11b (F-002 command catch boundary): Outer bus.execute(compA, userA) runs two overlapping
    // nested branches (compA/userA and compB/userB) settling with 'OVERLAP_CMD_FORBIDDEN' in BOTH
    // settlement orders (A-then-B and B-then-A), explicitly stages during tx, and rethrows ->
    // both inner rows preserved, 0 outer command rows, and enclosing wrappers also fail closed.
    for (const order of ['A_THEN_B', 'B_THEN_A'] as const) {
      const beforeH11b = mock.committedAuditRows.length;
      let markAEntered!: () => void;
      const aEntered = new Promise<void>((r) => {
        markAEntered = r;
      });
      let markBEntered!: () => void;
      const bEntered = new Promise<void>((r) => {
        markBEntered = r;
      });
      let releaseA!: () => void;
      const aRelease = new Promise<void>((r) => {
        releaseA = r;
      });
      let releaseB!: () => void;
      const bRelease = new Promise<void>((r) => {
        releaseB = r;
      });

      const caughtH11b = await executeWithDeniedAudit(
        async (setGrandOuterB) => {
          try {
            return await executeWithDeniedAudit(
              async (setOuterA) => {
                try {
                  return await bus.execute({
                    command: 'PublishCapability',
                    companyId: compA,
                    actorPrincipalId: userA,
                    idempotencyKey: `unit-h11b-${order}-outer`,
                    payload: { case: `H11b-${order}-outer` },
                    handler: async (outerTx) => {
                      const branchA = bus.execute({
                        command: 'PublishCapability',
                        companyId: compA,
                        actorPrincipalId: userA,
                        idempotencyKey: `unit-h11b-${order}-a`,
                        payload: { case: `H11b-${order}-A` },
                        handler: async (tx) => {
                          markAEntered();
                          await aRelease;
                          tx.recordPostRollbackDeniedAudit?.({
                            companyId: compA,
                            principalId: userA,
                            operation: 'PublishCapability',
                            targetType: `h11b_branch_a_${order}`,
                            targetId: `cmd-branch-a-${order}`,
                            reason: 'Nested command branch A primitive denial',
                          });
                          throw 'OVERLAP_CMD_FORBIDDEN';
                        },
                      });
                      const branchB = bus.execute({
                        command: 'PublishCapability',
                        companyId: compB,
                        actorPrincipalId: userB,
                        idempotencyKey: `unit-h11b-${order}-b`,
                        payload: { case: `H11b-${order}-B` },
                        handler: async (tx) => {
                          markBEntered();
                          await bRelease;
                          tx.recordPostRollbackDeniedAudit?.({
                            companyId: compB,
                            principalId: userB,
                            operation: 'PublishCapability',
                            targetType: `h11b_branch_b_${order}`,
                            targetId: `cmd-branch-b-${order}`,
                            reason: 'Nested command branch B primitive denial',
                          });
                          throw 'OVERLAP_CMD_FORBIDDEN';
                        },
                      });

                      await Promise.all([aEntered, bEntered]);
                      if (order === 'A_THEN_B') {
                        releaseA();
                        await Promise.allSettled([branchA]);
                        releaseB();
                        await Promise.allSettled([branchB]);
                      } else {
                        releaseB();
                        await Promise.allSettled([branchB]);
                        releaseA();
                        await Promise.allSettled([branchA]);
                      }

                      outerTx.recordPostRollbackDeniedAudit?.({
                        companyId: compA,
                        principalId: userA,
                        operation: 'PublishCapability',
                        targetType: `h11b_outer_cmd_must_not_write_${order}`,
                        reason: 'Ambiguous outer command stage must fail closed',
                      });
                      throw 'OVERLAP_CMD_FORBIDDEN';
                    },
                  });
                } catch (err) {
                  setOuterA({
                    companyId: compA,
                    principalId: userA,
                    operation: 'PublishCapability',
                    targetType: `h11b_outer_wrapper_a_must_not_write_${order}`,
                    reason: 'Enclosing wrapper A must also receive unresolved multi-origin ambiguity',
                  });
                  throw err;
                }
              },
              bus,
            );
          } catch (err) {
            setGrandOuterB({
              companyId: compB,
              principalId: userB,
              operation: 'PublishCapability',
              targetType: `h11b_grand_outer_wrapper_b_must_not_write_${order}`,
              reason: 'Grand-outer wrapper B must also receive unresolved multi-origin ambiguity',
            });
            throw err;
          }
        },
        bus,
      ).catch((err: unknown) => err);

      expect(caughtH11b).toBe('OVERLAP_CMD_FORBIDDEN');
      const h11bRows = mock.committedAuditRows
        .slice(beforeH11b)
        .filter((r) => r.decision === 'DENY');
      expect(h11bRows).toHaveLength(2);
      expect(
        h11bRows.find(
          (r) =>
            r.companyId === compA &&
            r.principalId === userA &&
            r.targetType === `h11b_branch_a_${order}`,
        ),
      ).toBeDefined();
      expect(
        h11bRows.find(
          (r) =>
            r.companyId === compB &&
            r.principalId === userB &&
            r.targetType === `h11b_branch_b_${order}`,
        ),
      ).toBeDefined();
    }

    // H11c (F-002 same-origin deduplication): Two overlapping branches of the SAME { compA, userA }
    // both rejecting 'SAME_ORIGIN_PRIM' deduplicate to 1 unambiguous origin at BOTH wrapper and command
    // boundaries, so an explicit outer stage for { compA, userA } still commits cleanly (3 rows each).
    const beforeH11cWrapper = mock.committedAuditRows.length;
    const outerFallbackH11cWrapper = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h11c_wrapper_fallback_must_not_run',
      reason: 'Fallback must not write 4th row',
    }));
    const caughtH11cWrapper = await executeWithDeniedAudit(
      async () =>
        await executeWithDeniedAudit(async (setWrapperA) => {
          const b1 = bus.execute({
            command: 'PublishCapability',
            companyId: compA,
            actorPrincipalId: userA,
            idempotencyKey: 'unit-h11c-wrap-1',
            payload: { case: 'H11c-wrap-1' },
            handler: async (tx) => {
              tx.recordPostRollbackDeniedAudit?.({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h11c_wrap_branch_1',
                targetId: 'wrap-1',
                reason: 'Same-origin branch 1',
              });
              throw 'SAME_ORIGIN_PRIM';
            },
          });
          const b2 = bus.execute({
            command: 'PublishCapability',
            companyId: compA,
            actorPrincipalId: userA,
            idempotencyKey: 'unit-h11c-wrap-2',
            payload: { case: 'H11c-wrap-2' },
            handler: async (tx) => {
              tx.recordPostRollbackDeniedAudit?.({
                companyId: compA,
                principalId: userA,
                operation: 'PublishCapability',
                targetType: 'h11c_wrap_branch_2',
                targetId: 'wrap-2',
                reason: 'Same-origin branch 2',
              });
              throw 'SAME_ORIGIN_PRIM';
            },
          });
          await Promise.allSettled([b1, b2]);
          setWrapperA({
            companyId: compA,
            principalId: userA,
            operation: 'PublishCapability',
            targetType: 'h11c_wrap_outer_a_allowed',
            targetId: 'wrap-outer',
            reason: 'Unambiguous same-origin explicit wrapper stage succeeds',
          });
          throw 'SAME_ORIGIN_PRIM';
        }, bus),
      bus,
      outerFallbackH11cWrapper,
    ).catch((err: unknown) => err);

    expect(caughtH11cWrapper).toBe('SAME_ORIGIN_PRIM');
    expect(outerFallbackH11cWrapper).not.toHaveBeenCalled();
    const h11cWrapperRows = mock.committedAuditRows
      .slice(beforeH11cWrapper)
      .filter((r) => r.decision === 'DENY');
    expect(h11cWrapperRows).toHaveLength(3);
    expect(h11cWrapperRows.map((r) => r.targetType).sort()).toEqual([
      'h11c_wrap_branch_1',
      'h11c_wrap_branch_2',
      'h11c_wrap_outer_a_allowed',
    ]);

    const beforeH11cCmd = mock.committedAuditRows.length;
    const outerFallbackH11cCmd = vi.fn(() => ({
      companyId: compA,
      principalId: userA,
      operation: 'PublishCapability',
      targetType: 'h11c_cmd_fallback_must_not_run',
      reason: 'Fallback must not write 4th row',
    }));
    const caughtH11cCmd = await executeWithDeniedAudit(
      async () =>
        await bus.execute({
          command: 'PublishCapability',
          companyId: compA,
          actorPrincipalId: userA,
          idempotencyKey: 'unit-h11c-cmd-outer',
          payload: { case: 'H11c-cmd-outer' },
          handler: async (outerTx) => {
            const b1 = bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h11c-cmd-1',
              payload: { case: 'H11c-cmd-1' },
              handler: async (tx) => {
                tx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h11c_cmd_branch_1',
                  targetId: 'cmd-1',
                  reason: 'Same-origin command branch 1',
                });
                throw 'SAME_ORIGIN_PRIM';
              },
            });
            const b2 = bus.execute({
              command: 'PublishCapability',
              companyId: compA,
              actorPrincipalId: userA,
              idempotencyKey: 'unit-h11c-cmd-2',
              payload: { case: 'H11c-cmd-2' },
              handler: async (tx) => {
                tx.recordPostRollbackDeniedAudit?.({
                  companyId: compA,
                  principalId: userA,
                  operation: 'PublishCapability',
                  targetType: 'h11c_cmd_branch_2',
                  targetId: 'cmd-2',
                  reason: 'Same-origin command branch 2',
                });
                throw 'SAME_ORIGIN_PRIM';
              },
            });
            await Promise.allSettled([b1, b2]);
            outerTx.recordPostRollbackDeniedAudit?.({
              companyId: compA,
              principalId: userA,
              operation: 'PublishCapability',
              targetType: 'h11c_cmd_outer_a_allowed',
              targetId: 'cmd-outer',
              reason: 'Unambiguous same-origin explicit outer command stage succeeds',
            });
            throw 'SAME_ORIGIN_PRIM';
          },
        }),
      bus,
      outerFallbackH11cCmd,
    ).catch((err: unknown) => err);

    expect(caughtH11cCmd).toBe('SAME_ORIGIN_PRIM');
    expect(outerFallbackH11cCmd).not.toHaveBeenCalled();
    const h11cCmdRows = mock.committedAuditRows
      .slice(beforeH11cCmd)
      .filter((r) => r.decision === 'DENY');
    expect(h11cCmdRows).toHaveLength(3);
    expect(h11cCmdRows.map((r) => r.targetType).sort()).toEqual([
      'h11c_cmd_branch_1',
      'h11c_cmd_branch_2',
      'h11c_cmd_outer_a_allowed',
    ]);
  });
});
