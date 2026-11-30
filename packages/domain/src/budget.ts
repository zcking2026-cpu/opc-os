import { OpcError, microUsd, nonNegativeMicroUsd, type MicroUsd } from '@opc/shared';

/**
 * Immutable hierarchical budget envelope state using integer micro-USD accounting.
 */
export interface EnvelopeState {
  readonly cap: MicroUsd;
  readonly free: MicroUsd;
  readonly delegated: MicroUsd;
  readonly held: MicroUsd;
  readonly risk: MicroUsd;
  readonly actual: MicroUsd;
  readonly netOverspend: MicroUsd;
  readonly frozen: boolean;
  readonly closed: boolean;
}

export interface SettleUsageInput {
  readonly reservedToConsume: MicroUsd;
  readonly actualAmount: MicroUsd;
}

function assertNonNegativeBucket(name: string, value: MicroUsd): void {
  if (value < 0n) {
    throw new OpcError('VALIDATION_ERROR', `Envelope ${name} must be non-negative`, {
      field: name,
      value: value.toString(),
    });
  }
}

function assertAllocatable(env: EnvelopeState, amount: MicroUsd, operation: string): void {
  assertEnvelopeConservation(env);
  nonNegativeMicroUsd(amount);

  if (env.closed) {
    throw new OpcError('BUDGET_EXCEEDED', `Cannot ${operation} on a closed budget envelope`, {
      operation,
    });
  }
  if (env.frozen || env.netOverspend > 0n) {
    throw new OpcError('BUDGET_EXCEEDED', `Cannot ${operation} on a frozen budget envelope`, {
      operation,
      netOverspend: env.netOverspend.toString(),
    });
  }
  if (amount > env.free) {
    throw new OpcError('BUDGET_EXCEEDED', `Insufficient free budget for ${operation}`, {
      operation,
      requested: amount.toString(),
      free: env.free.toString(),
    });
  }
}

/**
 * Creates a fresh, unfrozen budget envelope with all capacity in `free`.
 */
export function createEnvelope(cap: MicroUsd): EnvelopeState {
  const validCap = nonNegativeMicroUsd(cap);
  return {
    cap: validCap,
    free: validCap,
    delegated: microUsd(0n),
    held: microUsd(0n),
    risk: microUsd(0n),
    actual: microUsd(0n),
    netOverspend: microUsd(0n),
    frozen: false,
    closed: false,
  };
}

/**
 * Asserts non-negative buckets and exact conservation: `cap === free + delegated + held + risk + actual`.
 */
export function assertEnvelopeConservation(env: EnvelopeState): void {
  assertNonNegativeBucket('cap', env.cap);
  assertNonNegativeBucket('free', env.free);
  assertNonNegativeBucket('delegated', env.delegated);
  assertNonNegativeBucket('held', env.held);
  assertNonNegativeBucket('risk', env.risk);
  assertNonNegativeBucket('actual', env.actual);
  assertNonNegativeBucket('netOverspend', env.netOverspend);

  const total = env.free + env.delegated + env.held + env.risk + env.actual;
  if (total !== env.cap) {
    throw new OpcError('VALIDATION_ERROR', 'Envelope budget conservation invariant violated', {
      cap: env.cap.toString(),
      total: total.toString(),
    });
  }
}

/**
 * Reserves `amount` from `free` into `held` on an active, unfrozen envelope.
 */
export function reserveFromEnvelope(env: EnvelopeState, amount: MicroUsd): EnvelopeState {
  assertAllocatable(env, amount, 'reserve');
  const next: EnvelopeState = {
    ...env,
    free: microUsd(env.free - amount),
    held: microUsd(env.held + amount),
  };
  assertEnvelopeConservation(next);
  return next;
}

/**
 * Delegates `amount` from `free` into `delegated` on an active, unfrozen envelope.
 */
export function delegateFromEnvelope(env: EnvelopeState, amount: MicroUsd): EnvelopeState {
  assertAllocatable(env, amount, 'delegate');
  const next: EnvelopeState = {
    ...env,
    free: microUsd(env.free - amount),
    delegated: microUsd(env.delegated + amount),
  };
  assertEnvelopeConservation(next);
  return next;
}

/**
 * Moves `amount` from `held` into `risk` when an external action enters an uncertain state.
 */
export function moveHeldToRisk(env: EnvelopeState, amount: MicroUsd): EnvelopeState {
  assertEnvelopeConservation(env);
  nonNegativeMicroUsd(amount);
  if (amount > env.held) {
    throw new OpcError('VALIDATION_ERROR', 'Cannot move more than held budget to risk', {
      requested: amount.toString(),
      held: env.held.toString(),
    });
  }

  const next: EnvelopeState = {
    ...env,
    held: microUsd(env.held - amount),
    risk: microUsd(env.risk + amount),
  };
  assertEnvelopeConservation(next);
  return next;
}

/**
 * Releases `amount` from `held` back to `free`.
 */
export function releaseReservationFromEnvelope(
  env: EnvelopeState,
  amount: MicroUsd,
): EnvelopeState {
  assertEnvelopeConservation(env);
  nonNegativeMicroUsd(amount);
  if (amount > env.held) {
    throw new OpcError('VALIDATION_ERROR', 'Cannot release more than held budget', {
      requested: amount.toString(),
      held: env.held.toString(),
    });
  }

  const next: EnvelopeState = {
    ...env,
    free: microUsd(env.free + amount),
    held: microUsd(env.held - amount),
  };
  assertEnvelopeConservation(next);
  return next;
}

/**
 * Settles actual usage against a held reservation without truncating overspend.
 * When `actualAmount > reservedToConsume`, absorbs overflow from `free`, records any unabsorbable
 * excess in `netOverspend`, and freezes the envelope while preserving `cap === free + delegated + held + risk + actual`.
 */
export function settleUsageOnEnvelope(
  env: EnvelopeState,
  input: SettleUsageInput,
): EnvelopeState {
  assertEnvelopeConservation(env);
  const reservedToConsume = nonNegativeMicroUsd(input.reservedToConsume);
  const actualAmount = nonNegativeMicroUsd(input.actualAmount);

  if (reservedToConsume > env.held) {
    throw new OpcError('VALIDATION_ERROR', 'Cannot settle more reserved budget than is held', {
      reservedToConsume: reservedToConsume.toString(),
      held: env.held.toString(),
    });
  }

  if (actualAmount <= reservedToConsume) {
    const unused = reservedToConsume - actualAmount;
    const next: EnvelopeState = {
      ...env,
      held: microUsd(env.held - reservedToConsume),
      actual: microUsd(env.actual + actualAmount),
      free: microUsd(env.free + unused),
    };
    assertEnvelopeConservation(next);
    return next;
  }

  const overflow = actualAmount - reservedToConsume;
  const absorbedFromFree = overflow <= env.free ? overflow : env.free;
  const excess = overflow - absorbedFromFree;

  const next: EnvelopeState = {
    ...env,
    held: microUsd(env.held - reservedToConsume),
    free: microUsd(env.free - absorbedFromFree),
    actual: microUsd(env.actual + reservedToConsume + absorbedFromFree),
    netOverspend: microUsd(env.netOverspend + excess),
    frozen: true,
  };
  assertEnvelopeConservation(next);
  return next;
}
