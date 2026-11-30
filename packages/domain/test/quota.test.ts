import { describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  assertHeadcountAdmission,
  countNonRetiredAgents,
  countOccupiedRequestSlots,
  evaluateHeadcountAdmission,
  selectFairQueuedTickets,
  type AgentLifecycle,
  type QueuedTicketCandidate,
  type QuotaPolicy,
  type RequestTicketState,
} from '../src/quota.js';

const basePolicy: QuotaPolicy = {
  maxAgents: 5,
  maxRequests: 3,
  maxQueued: 10,
  maxWaitMs: 60_000,
};

function expectOpcError(fn: () => void, code: 'QUOTA_EXCEEDED' | 'VALIDATION_ERROR'): void {
  try {
    fn();
    expect.unreachable(`Expected OpcError(${code}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe(code);
  }
}

describe('Headcount quota admission', () => {
  it('counts dormant SUSPENDED agents toward headcount and excludes RETIRED agents', () => {
    const fleet: readonly { lifecycle: AgentLifecycle }[] = [
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'SUSPENDED' },
    ];

    const occupied = countNonRetiredAgents(fleet);
    expect(occupied).toBe(5);

    const full = evaluateHeadcountAdmission(basePolicy, occupied);
    expect(full).toEqual({ allowed: false, overLimit: false, remaining: 0 });
    expectOpcError(() => assertHeadcountAdmission(basePolicy, occupied), 'QUOTA_EXCEEDED');

    const afterRetire: readonly { lifecycle: AgentLifecycle }[] = [
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'ACTIVE' },
      { lifecycle: 'RETIRED' },
    ];
    const reduced = countNonRetiredAgents(afterRetire);
    expect(reduced).toBe(4);
    expect(evaluateHeadcountAdmission(basePolicy, reduced)).toEqual({
      allowed: true,
      overLimit: false,
      remaining: 1,
    });
    expect(() => assertHeadcountAdmission(basePolicy, reduced)).not.toThrow();
  });

  it('reports overLimit when existing non-retired count exceeds lowered maxAgents', () => {
    expect(evaluateHeadcountAdmission(basePolicy, 7)).toEqual({
      allowed: false,
      overLimit: true,
      remaining: 0,
    });
  });
});

describe('Request concurrency slot accounting', () => {
  it('counts strictly RESERVED, HANDOFF_MARKED, and UNKNOWN tickets', () => {
    const tickets: readonly { state: RequestTicketState }[] = [
      { state: 'QUEUED' },
      { state: 'RESERVED' },
      { state: 'HANDOFF_MARKED' },
      { state: 'UNKNOWN' },
      { state: 'RELEASED' },
      { state: 'CANCELLED' },
      { state: 'EXPIRED' },
    ];
    expect(countOccupiedRequestSlots(tickets)).toBe(3);
  });
});

describe('Fair-queue ticket selection', () => {
  it('selects at most (maxRequests - occupiedSlots) eligible tickets and skips ineligible head', () => {
    const queued: readonly (QueuedTicketCandidate & { id: string })[] = [
      { id: 'ineligible-head', priority: 100, enqueuedAtMs: 0, queueSeq: 1, eligible: false },
      { id: 't2', priority: 10, enqueuedAtMs: 1_000, queueSeq: 2, eligible: true },
      { id: 't3', priority: 10, enqueuedAtMs: 1_000, queueSeq: 3, eligible: true },
      { id: 't4', priority: 10, enqueuedAtMs: 1_000, queueSeq: 4, eligible: true },
    ];

    const selected = selectFairQueuedTickets({
      policy: basePolicy,
      occupiedSlots: 1,
      nowMs: 1_000,
      queued,
      agingHalfLifeMs: 5_000,
    });

    expect(selected).toHaveLength(2);
    expect(selected.map((t) => (t as { id: string }).id)).toEqual(['t2', 't3']);
  });

  it('breaks equal effective-priority ties deterministically by queueSeq', () => {
    const queued: readonly (QueuedTicketCandidate & { id: string })[] = [
      { id: 'seq-9', priority: 5, enqueuedAtMs: 1_000, queueSeq: 9, eligible: true },
      { id: 'seq-2', priority: 5, enqueuedAtMs: 1_000, queueSeq: 2, eligible: true },
      { id: 'seq-5', priority: 5, enqueuedAtMs: 1_000, queueSeq: 5, eligible: true },
    ];

    const selected = selectFairQueuedTickets({
      policy: basePolicy,
      occupiedSlots: 0,
      nowMs: 1_000,
      queued,
      agingHalfLifeMs: 1_000,
    });

    expect(selected.map((t) => (t as { id: string }).id)).toEqual(['seq-2', 'seq-5', 'seq-9']);
  });

  it('elevates long-waiting lower-priority tickets via bounded aging', () => {
    const queued: readonly (QueuedTicketCandidate & { id: string })[] = [
      { id: 'fresh-high', priority: 10, enqueuedAtMs: 50_000, queueSeq: 10, eligible: true },
      { id: 'aged-low', priority: 1, enqueuedAtMs: 0, queueSeq: 1, eligible: true },
    ];

    const selected = selectFairQueuedTickets({
      policy: { ...basePolicy, maxRequests: 1 },
      occupiedSlots: 0,
      nowMs: 50_000,
      queued,
      agingHalfLifeMs: 2_000,
    });

    expect(selected).toHaveLength(1);
    expect((selected[0] as { id: string }).id).toBe('aged-low');
  });

  it('returns empty array when no slots remain and bounds extreme wait times without NaN/Infinity', () => {
    const queued: readonly (QueuedTicketCandidate & { id: string })[] = [
      { id: 'old-a', priority: 1, enqueuedAtMs: -1e15, queueSeq: 2, eligible: true },
      { id: 'old-b', priority: 1, enqueuedAtMs: -1e15, queueSeq: 1, eligible: true },
    ];

    expect(
      selectFairQueuedTickets({
        policy: basePolicy,
        occupiedSlots: 3,
        nowMs: 1_000,
        queued,
        agingHalfLifeMs: 1_000,
      }),
    ).toEqual([]);

    const extreme = selectFairQueuedTickets({
      policy: { ...basePolicy, maxRequests: 2 },
      occupiedSlots: 0,
      nowMs: 1e15,
      queued,
      agingHalfLifeMs: 1,
    });
    expect(extreme.map((t) => (t as { id: string }).id)).toEqual(['old-b', 'old-a']);
  });

  it('guards against invalid inputs with VALIDATION_ERROR', () => {
    expectOpcError(
      () =>
        selectFairQueuedTickets({
          policy: { ...basePolicy, maxRequests: -1 },
          occupiedSlots: 0,
          nowMs: 1_000,
          queued: [],
          agingHalfLifeMs: 1_000,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectFairQueuedTickets({
          policy: basePolicy,
          occupiedSlots: -1,
          nowMs: 1_000,
          queued: [],
          agingHalfLifeMs: 1_000,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectFairQueuedTickets({
          policy: basePolicy,
          occupiedSlots: 0,
          nowMs: 1_000,
          queued: [],
          agingHalfLifeMs: 0,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectFairQueuedTickets({
          policy: basePolicy,
          occupiedSlots: 0,
          nowMs: 1_000,
          queued: [],
          agingHalfLifeMs: -500,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(() => evaluateHeadcountAdmission({ ...basePolicy, maxAgents: -1 }, 0), 'VALIDATION_ERROR');
  });
});
