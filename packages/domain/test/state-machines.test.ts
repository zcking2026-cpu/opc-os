import { describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  ACTION_INTENT_STATUSES,
  DISPATCH_ATTEMPT_STATUSES,
  RUN_STATUSES,
  STEP_STATUSES,
  TASK_STATUSES,
  assertActionTransition,
  assertDispatchAttemptTransition,
  assertRunTransition,
  assertStepTransition,
  assertTaskTransition,
  type ActionIntentStatus,
  type DispatchAttemptStatus,
  type RunStatus,
  type StepStatus,
  type TaskStatus,
} from '../src/state-machines.js';

function expectInvalidTransition(fn: () => void): void {
  try {
    fn();
    expect.unreachable('Expected OpcError(INVALID_STATE_TRANSITION) to be thrown');
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe('INVALID_STATE_TRANSITION');
  }
}

describe('TaskStatus state machine', () => {
  it('allows canonical task lifecycle path DRAFT -> READY -> ACTIVE -> VERIFYING -> COMPLETED', () => {
    expect(() => {
      assertTaskTransition('DRAFT', 'READY');
      assertTaskTransition('READY', 'ACTIVE');
      assertTaskTransition('ACTIVE', 'VERIFYING');
      assertTaskTransition('VERIFYING', 'COMPLETED');
    }).not.toThrow();
  });

  it('allows pause, block, stale, and cancellation paths', () => {
    expect(() => {
      assertTaskTransition('ACTIVE', 'WAITING_APPROVAL');
      assertTaskTransition('WAITING_APPROVAL', 'ACTIVE');
      assertTaskTransition('ACTIVE', 'BLOCKED');
      assertTaskTransition('BLOCKED', 'READY');
      assertTaskTransition('ACTIVE', 'STALE');
      assertTaskTransition('STALE', 'READY');
      assertTaskTransition('ACTIVE', 'CANCELLING');
      assertTaskTransition('CANCELLING', 'CANCELLED');
    }).not.toThrow();
  });

  it('forbids ACTIVE -> COMPLETED directly without VERIFYING', () => {
    expectInvalidTransition(() => assertTaskTransition('ACTIVE', 'COMPLETED'));
  });

  it('forbids STALE -> COMPLETED directly', () => {
    expectInvalidTransition(() => assertTaskTransition('STALE', 'COMPLETED'));
  });

  it('forbids any transition out of terminal task states', () => {
    const terminals: readonly TaskStatus[] = ['COMPLETED', 'FAILED', 'CANCELLED'];
    for (const from of terminals) {
      for (const to of TASK_STATUSES) {
        expectInvalidTransition(() => assertTaskTransition(from, to));
      }
    }
  });
});

describe('RunStatus state machine', () => {
  it('allows valid run lifecycle including checkpoint and resume', () => {
    expect(() => {
      assertRunTransition('CREATED', 'ADMITTED');
      assertRunTransition('ADMITTED', 'RUNNING');
      assertRunTransition('RUNNING', 'WAITING');
      assertRunTransition('WAITING', 'CHECKPOINTED');
      assertRunTransition('CHECKPOINTED', 'RUNNING');
      assertRunTransition('RUNNING', 'SUCCEEDED');
    }).not.toThrow();
  });

  it('forbids any transition out of terminal run states including LOST', () => {
    const terminals: readonly RunStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST'];
    for (const from of terminals) {
      for (const to of RUN_STATUSES) {
        expectInvalidTransition(() => assertRunTransition(from, to));
      }
    }
  });

  it('forbids skipping ADMITTED from CREATED to RUNNING', () => {
    expectInvalidTransition(() => assertRunTransition('CREATED', 'RUNNING'));
  });
});

describe('StepStatus state machine', () => {
  it('allows valid step path READY -> LEASED -> RUNNING -> WAITING -> READY_TO_RESUME -> LEASED -> RUNNING -> VERIFYING -> SUCCEEDED', () => {
    expect(() => {
      assertStepTransition('READY', 'LEASED');
      assertStepTransition('LEASED', 'RUNNING');
      assertStepTransition('RUNNING', 'WAITING');
      assertStepTransition('WAITING', 'READY_TO_RESUME');
      assertStepTransition('READY_TO_RESUME', 'LEASED');
      assertStepTransition('LEASED', 'RUNNING');
      assertStepTransition('RUNNING', 'VERIFYING');
      assertStepTransition('VERIFYING', 'SUCCEEDED');
    }).not.toThrow();
  });

  it('forbids RUNNING -> SUCCEEDED directly without VERIFYING', () => {
    expectInvalidTransition(() => assertStepTransition('RUNNING', 'SUCCEEDED'));
  });

  it('forbids any transition out of terminal step states', () => {
    const terminals: readonly StepStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED', 'LOST'];
    for (const from of terminals) {
      for (const to of STEP_STATUSES) {
        expectInvalidTransition(() => assertStepTransition(from, to));
      }
    }
  });
});

describe('ActionIntentStatus state machine', () => {
  it('allows AUTHORIZED -> DISPATCH_INTENT -> UNKNOWN -> SUCCEEDED reconciliation', () => {
    expect(() => {
      assertActionTransition('PROPOSED', 'PREPARED');
      assertActionTransition('PREPARED', 'AUTHORIZED');
      assertActionTransition('AUTHORIZED', 'DISPATCH_INTENT');
      assertActionTransition('DISPATCH_INTENT', 'UNKNOWN');
      assertActionTransition('UNKNOWN', 'SUCCEEDED');
    }).not.toThrow();
  });

  it('allows UNKNOWN reconciliation to RETRY_READY or FAILED before re-dispatch', () => {
    expect(() => {
      assertActionTransition('UNKNOWN', 'RETRY_READY');
      assertActionTransition('RETRY_READY', 'DISPATCH_INTENT');
      assertActionTransition('UNKNOWN', 'FAILED');
      assertActionTransition('UNKNOWN', 'MANUAL_REVIEW');
    }).not.toThrow();
  });

  it('forbids UNKNOWN -> DISPATCH_INTENT directly without reconciling first', () => {
    expectInvalidTransition(() => assertActionTransition('UNKNOWN', 'DISPATCH_INTENT'));
    expectInvalidTransition(() => assertActionTransition('UNKNOWN', 'DISPATCHED'));
  });

  it('forbids any transition out of terminal action states', () => {
    const terminals: readonly ActionIntentStatus[] = ['SUCCEEDED', 'FAILED', 'CANCELLED'];
    for (const from of terminals) {
      for (const to of ACTION_INTENT_STATUSES) {
        expectInvalidTransition(() => assertActionTransition(from, to));
      }
    }
  });
});

describe('DispatchAttemptStatus state machine', () => {
  it('allows linear dispatch lifecycle and fact reconciliation', () => {
    expect(() => {
      assertDispatchAttemptTransition('AUTHORIZED', 'HANDOFF_MARKED');
      assertDispatchAttemptTransition('HANDOFF_MARKED', 'ACKNOWLEDGED');
      assertDispatchAttemptTransition('ACKNOWLEDGED', 'EFFECT_CONFIRMED');
      assertDispatchAttemptTransition('HANDOFF_MARKED', 'UNKNOWN');
      assertDispatchAttemptTransition('UNKNOWN', 'NO_EFFECT');
      assertDispatchAttemptTransition('UNKNOWN', 'EFFECT_CONFIRMED');
    }).not.toThrow();
  });

  it('forbids UNKNOWN dispatch attempt from reverting to HANDOFF_MARKED or AUTHORIZED', () => {
    expectInvalidTransition(() => assertDispatchAttemptTransition('UNKNOWN', 'HANDOFF_MARKED'));
    expectInvalidTransition(() => assertDispatchAttemptTransition('UNKNOWN', 'AUTHORIZED'));
  });

  it('forbids any transition out of terminal dispatch attempt states', () => {
    const terminals: readonly DispatchAttemptStatus[] = [
      'NOT_SENT',
      'EFFECT_CONFIRMED',
      'NO_EFFECT',
      'SUPERSEDED',
    ];
    for (const from of terminals) {
      for (const to of DISPATCH_ATTEMPT_STATUSES) {
        expectInvalidTransition(() => assertDispatchAttemptTransition(from, to));
      }
    }
  });
});
