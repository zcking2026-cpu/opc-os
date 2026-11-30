import { OpcError } from '@opc/shared';

export const AGENT_LIFECYCLES = [
  'CREATED',
  'ACTIVE',
  'SUSPENDED',
  'QUARANTINED',
  'RETIRED',
] as const;

export type AgentLifecycle = (typeof AGENT_LIFECYCLES)[number];

export interface QuotaPolicy {
  readonly maxAgents: number;
  readonly maxRequests: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
}

export const REQUEST_TICKET_STATES = [
  'QUEUED',
  'RESERVED',
  'HANDOFF_MARKED',
  'UNKNOWN',
  'RELEASED',
  'CANCELLED',
  'EXPIRED',
] as const;

export type RequestTicketState = (typeof REQUEST_TICKET_STATES)[number];

export interface HeadcountAdmissionResult {
  readonly allowed: boolean;
  readonly overLimit: boolean;
  readonly remaining: number;
}

export interface QueuedTicketCandidate {
  readonly ticketId?: string;
  readonly priority: number;
  readonly enqueuedAtMs: number;
  readonly queueSeq: number;
  readonly eligible: boolean;
}

export interface SelectFairQueuedTicketsInput<
  T extends QueuedTicketCandidate = QueuedTicketCandidate,
> {
  readonly policy: QuotaPolicy;
  readonly occupiedSlots: number;
  readonly nowMs: number;
  readonly queued: readonly T[];
  readonly agingHalfLifeMs: number;
}

const OCCUPIED_TICKET_STATES: ReadonlySet<RequestTicketState> = new Set<RequestTicketState>([
  'RESERVED',
  'HANDOFF_MARKED',
  'UNKNOWN',
]);

/**
 * Upper bound on aging priority boost so extreme wait durations stay finite and deterministic.
 */
const MAX_AGING_BONUS = 1_000_000;

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${name} must be a non-negative integer`, {
      field: name,
      value,
    });
  }
}

function assertValidQuotaPolicy(policy: QuotaPolicy): void {
  assertNonNegativeInteger('policy.maxAgents', policy.maxAgents);
  assertNonNegativeInteger('policy.maxRequests', policy.maxRequests);
  assertNonNegativeInteger('policy.maxQueued', policy.maxQueued);
  if (!Number.isFinite(policy.maxWaitMs) || policy.maxWaitMs < 0) {
    throw new OpcError('VALIDATION_ERROR', 'policy.maxWaitMs must be a non-negative finite number', {
      field: 'policy.maxWaitMs',
      value: policy.maxWaitMs,
    });
  }
}

function computeEffectivePriority(
  candidate: QueuedTicketCandidate,
  nowMs: number,
  agingHalfLifeMs: number,
): number {
  const waitMs = Math.max(0, nowMs - candidate.enqueuedAtMs);
  const agingBonus = Math.min(MAX_AGING_BONUS, waitMs / agingHalfLifeMs);
  return candidate.priority + agingBonus;
}

/**
 * Counts agents occupying headcount quota (all non-retired lifecycles, including `SUSPENDED`).
 */
export function countNonRetiredAgents(agents: readonly { lifecycle: AgentLifecycle }[]): number {
  let count = 0;
  for (const agent of agents) {
    if (agent.lifecycle !== 'RETIRED') {
      count += 1;
    }
  }
  return count;
}

/**
 * Evaluates whether admitting one more agent complies with `policy.maxAgents`.
 */
export function evaluateHeadcountAdmission(
  policy: QuotaPolicy,
  activeNonRetiredCount: number,
): HeadcountAdmissionResult {
  assertValidQuotaPolicy(policy);
  assertNonNegativeInteger('activeNonRetiredCount', activeNonRetiredCount);

  const allowed = activeNonRetiredCount < policy.maxAgents;
  const overLimit = activeNonRetiredCount > policy.maxAgents;
  const remaining = Math.max(0, policy.maxAgents - activeNonRetiredCount);

  return { allowed, overLimit, remaining };
}

/**
 * Asserts headcount capacity is available, throwing `OpcError('QUOTA_EXCEEDED')` when at or over limit.
 */
export function assertHeadcountAdmission(
  policy: QuotaPolicy,
  activeNonRetiredCount: number,
): void {
  const result = evaluateHeadcountAdmission(policy, activeNonRetiredCount);
  if (!result.allowed) {
    throw new OpcError('QUOTA_EXCEEDED', 'Agent headcount quota exceeded', {
      maxAgents: policy.maxAgents,
      activeNonRetiredCount,
      overLimit: result.overLimit,
    });
  }
}

/**
 * Counts outbound request tickets currently occupying concurrency slots (`RESERVED | HANDOFF_MARKED | UNKNOWN`).
 */
export function countOccupiedRequestSlots(
  tickets: readonly { state: RequestTicketState }[],
): number {
  let occupied = 0;
  for (const ticket of tickets) {
    if (OCCUPIED_TICKET_STATES.has(ticket.state)) {
      occupied += 1;
    }
  }
  return occupied;
}

/**
 * Deterministically selects up to `(policy.maxRequests - occupiedSlots)` eligible queued tickets
 * ordered by effective priority (`priority + bounded aging`) descending, then `queueSeq` ascending.
 */
export function selectFairQueuedTickets<T extends QueuedTicketCandidate>(
  input: SelectFairQueuedTicketsInput<T>,
): T[] {
  assertValidQuotaPolicy(input.policy);
  assertNonNegativeInteger('occupiedSlots', input.occupiedSlots);

  if (!Number.isFinite(input.nowMs)) {
    throw new OpcError('VALIDATION_ERROR', 'nowMs must be a finite number', {
      field: 'nowMs',
      value: input.nowMs,
    });
  }
  if (!Number.isFinite(input.agingHalfLifeMs) || input.agingHalfLifeMs <= 0) {
    throw new OpcError('VALIDATION_ERROR', 'agingHalfLifeMs must be a positive finite number', {
      field: 'agingHalfLifeMs',
      value: input.agingHalfLifeMs,
    });
  }

  for (const candidate of input.queued) {
    if (
      !Number.isFinite(candidate.priority) ||
      !Number.isFinite(candidate.enqueuedAtMs) ||
      !Number.isFinite(candidate.queueSeq)
    ) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Queued ticket candidate fields priority, enqueuedAtMs, and queueSeq must be finite numbers',
      );
    }
  }

  const availableSlots = Math.max(0, input.policy.maxRequests - input.occupiedSlots);
  if (availableSlots === 0) {
    return [];
  }

  const ranked = input.queued
    .filter((candidate) => candidate.eligible)
    .map((candidate) => ({
      candidate,
      effectivePriority: computeEffectivePriority(
        candidate,
        input.nowMs,
        input.agingHalfLifeMs,
      ),
    }));

  ranked.sort((a, b) => {
    if (b.effectivePriority !== a.effectivePriority) {
      return b.effectivePriority - a.effectivePriority;
    }
    return a.candidate.queueSeq - b.candidate.queueSeq;
  });

  return ranked.slice(0, availableSlots).map((entry) => entry.candidate);
}
