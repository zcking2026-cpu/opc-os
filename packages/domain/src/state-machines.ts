import { OpcError } from '@opc/shared';

export const TASK_STATUSES = [
  'DRAFT',
  'READY',
  'ACTIVE',
  'WAITING_APPROVAL',
  'BLOCKED',
  'VERIFYING',
  'STALE',
  'CANCELLING',
  'COMPLETED',
  'FAILED',
  'CANCELLED',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const RUN_STATUSES = [
  'CREATED',
  'ADMITTED',
  'RUNNING',
  'WAITING',
  'CHECKPOINTED',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'LOST',
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

export const STEP_STATUSES = [
  'READY',
  'LEASED',
  'RUNNING',
  'WAITING',
  'READY_TO_RESUME',
  'RETRY_READY',
  'VERIFYING',
  'CANCELLING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'LOST',
] as const;

export type StepStatus = (typeof STEP_STATUSES)[number];

export const ACTION_INTENT_STATUSES = [
  'PROPOSED',
  'PREPARED',
  'AUTHORIZED',
  'DISPATCH_INTENT',
  'DISPATCHED',
  'UNKNOWN',
  'RETRY_READY',
  'MANUAL_REVIEW',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
] as const;

export type ActionIntentStatus = (typeof ACTION_INTENT_STATUSES)[number];

export const DISPATCH_ATTEMPT_STATUSES = [
  'AUTHORIZED',
  'HANDOFF_MARKED',
  'ACKNOWLEDGED',
  'UNKNOWN',
  'NOT_SENT',
  'EFFECT_CONFIRMED',
  'NO_EFFECT',
  'SUPERSEDED',
] as const;

export type DispatchAttemptStatus = (typeof DISPATCH_ATTEMPT_STATUSES)[number];

export type TransitionMap<S extends string> = ReadonlyMap<S, ReadonlySet<S>>;

export function buildTransitionMap<S extends string>(
  table: Record<S, readonly S[]>,
): TransitionMap<S> {
  const map = new Map<S, ReadonlySet<S>>();
  for (const state of Object.keys(table) as S[]) {
    map.set(state, new Set(table[state]));
  }
  return map;
}

export function assertTransition<S extends string>(
  machine: string,
  transitions: TransitionMap<S>,
  from: S,
  to: S,
): void {
  const allowed = transitions.get(from);
  if (allowed === undefined || !allowed.has(to)) {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `Invalid ${machine} transition from ${from} to ${to}`,
      { machine, from, to },
    );
  }
}

export const TASK_TRANSITIONS: TransitionMap<TaskStatus> = buildTransitionMap<TaskStatus>({
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['ACTIVE', 'WAITING_APPROVAL', 'BLOCKED', 'STALE', 'CANCELLING', 'CANCELLED'],
  ACTIVE: ['WAITING_APPROVAL', 'BLOCKED', 'VERIFYING', 'STALE', 'CANCELLING', 'FAILED'],
  WAITING_APPROVAL: ['ACTIVE', 'READY', 'BLOCKED', 'STALE', 'CANCELLING', 'FAILED', 'CANCELLED'],
  BLOCKED: ['READY', 'ACTIVE', 'STALE', 'CANCELLING', 'FAILED', 'CANCELLED'],
  VERIFYING: ['COMPLETED', 'ACTIVE', 'READY', 'BLOCKED', 'STALE', 'CANCELLING', 'FAILED'],
  // Stale tasks must be re-activated or re-queued before verification/completion.
  STALE: ['READY', 'ACTIVE', 'CANCELLING', 'FAILED', 'CANCELLED'],
  CANCELLING: ['CANCELLED', 'FAILED'],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
});

export const RUN_TRANSITIONS: TransitionMap<RunStatus> = buildTransitionMap<RunStatus>({
  CREATED: ['ADMITTED', 'CANCELLING', 'CANCELLED', 'FAILED'],
  ADMITTED: ['RUNNING', 'CANCELLING', 'CANCELLED', 'FAILED', 'LOST'],
  RUNNING: ['WAITING', 'CHECKPOINTED', 'CANCELLING', 'SUCCEEDED', 'FAILED', 'LOST'],
  WAITING: ['RUNNING', 'CHECKPOINTED', 'CANCELLING', 'FAILED', 'LOST'],
  CHECKPOINTED: ['ADMITTED', 'RUNNING', 'CANCELLING', 'FAILED', 'LOST'],
  CANCELLING: ['CANCELLED', 'FAILED', 'LOST'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
  LOST: [],
});

export const STEP_TRANSITIONS: TransitionMap<StepStatus> = buildTransitionMap<StepStatus>({
  READY: ['LEASED', 'CANCELLING', 'CANCELLED'],
  LEASED: ['RUNNING', 'RETRY_READY', 'CANCELLING', 'FAILED', 'LOST'],
  // Producers cannot bypass independent verification to reach SUCCEEDED directly.
  RUNNING: ['WAITING', 'RETRY_READY', 'VERIFYING', 'CANCELLING', 'FAILED', 'LOST'],
  WAITING: ['READY_TO_RESUME', 'CANCELLING', 'FAILED', 'LOST', 'CANCELLED'],
  READY_TO_RESUME: ['LEASED', 'CANCELLING', 'FAILED', 'CANCELLED'],
  RETRY_READY: ['LEASED', 'CANCELLING', 'FAILED', 'CANCELLED'],
  VERIFYING: ['SUCCEEDED', 'RETRY_READY', 'FAILED', 'CANCELLING'],
  CANCELLING: ['CANCELLED', 'FAILED', 'LOST'],
  SUCCEEDED: [],
  FAILED: [],
  CANCELLED: [],
  LOST: [],
});

export const ACTION_INTENT_TRANSITIONS: TransitionMap<ActionIntentStatus> =
  buildTransitionMap<ActionIntentStatus>({
    PROPOSED: ['PREPARED', 'CANCELLED', 'FAILED'],
    PREPARED: ['AUTHORIZED', 'CANCELLED', 'FAILED'],
    AUTHORIZED: ['DISPATCH_INTENT', 'CANCELLED', 'FAILED'],
    DISPATCH_INTENT: ['DISPATCHED', 'UNKNOWN', 'RETRY_READY', 'FAILED', 'CANCELLED'],
    DISPATCHED: ['SUCCEEDED', 'FAILED', 'UNKNOWN', 'RETRY_READY', 'MANUAL_REVIEW'],
    // Ambiguous external outcomes must reconcile to a known fact or RETRY_READY before re-dispatch.
    UNKNOWN: ['SUCCEEDED', 'FAILED', 'RETRY_READY', 'MANUAL_REVIEW'],
    RETRY_READY: ['DISPATCH_INTENT', 'MANUAL_REVIEW', 'FAILED', 'CANCELLED'],
    MANUAL_REVIEW: ['SUCCEEDED', 'FAILED', 'RETRY_READY', 'CANCELLED'],
    SUCCEEDED: [],
    FAILED: [],
    CANCELLED: [],
  });

export const DISPATCH_ATTEMPT_TRANSITIONS: TransitionMap<DispatchAttemptStatus> =
  buildTransitionMap<DispatchAttemptStatus>({
    AUTHORIZED: ['HANDOFF_MARKED', 'NOT_SENT', 'SUPERSEDED'],
    HANDOFF_MARKED: [
      'ACKNOWLEDGED',
      'UNKNOWN',
      'NOT_SENT',
      'EFFECT_CONFIRMED',
      'NO_EFFECT',
      'SUPERSEDED',
    ],
    ACKNOWLEDGED: ['EFFECT_CONFIRMED', 'NO_EFFECT', 'UNKNOWN', 'SUPERSEDED'],
    UNKNOWN: ['EFFECT_CONFIRMED', 'NO_EFFECT', 'NOT_SENT', 'SUPERSEDED'],
    NOT_SENT: [],
    EFFECT_CONFIRMED: [],
    NO_EFFECT: [],
    SUPERSEDED: [],
  });

/**
 * Validates a `TaskStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertTaskTransition(from: TaskStatus, to: TaskStatus): void {
  assertTransition('TaskStatus', TASK_TRANSITIONS, from, to);
}

/**
 * Validates a `RunStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertRunTransition(from: RunStatus, to: RunStatus): void {
  assertTransition('RunStatus', RUN_TRANSITIONS, from, to);
}

/**
 * Validates a `StepStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertStepTransition(from: StepStatus, to: StepStatus): void {
  assertTransition('StepStatus', STEP_TRANSITIONS, from, to);
}

/**
 * Validates an `ActionIntentStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertActionTransition(from: ActionIntentStatus, to: ActionIntentStatus): void {
  assertTransition('ActionIntentStatus', ACTION_INTENT_TRANSITIONS, from, to);
}

/**
 * Validates a `DispatchAttemptStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertDispatchAttemptTransition(
  from: DispatchAttemptStatus,
  to: DispatchAttemptStatus,
): void {
  assertTransition('DispatchAttemptStatus', DISPATCH_ATTEMPT_TRANSITIONS, from, to);
}
