import { describe, expect, it } from 'vitest';
import { OpcError, microUsd } from '@opc/shared';
import {
  assertEnvelopeConservation,
  createEnvelope,
  delegateFromEnvelope,
  moveHeldToRisk,
  releaseReservationFromEnvelope,
  reserveFromEnvelope,
  settleUsageOnEnvelope,
  type EnvelopeState,
} from '../src/budget.js';

function expectOpcError(fn: () => void, code: 'BUDGET_EXCEEDED' | 'VALIDATION_ERROR'): void {
  try {
    fn();
    expect.unreachable(`Expected OpcError(${code}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe(code);
  }
}

describe('Envelope budget conservation', () => {
  it('maintains cap === free + delegated + held + risk + actual across reserve, delegate, risk, and release', () => {
    const initial = createEnvelope(microUsd(1_000_000n));
    assertEnvelopeConservation(initial);

    const afterReserve = reserveFromEnvelope(initial, microUsd(300_000n));
    assertEnvelopeConservation(afterReserve);
    expect(afterReserve.free).toBe(700_000n);
    expect(afterReserve.held).toBe(300_000n);

    const afterDelegate = delegateFromEnvelope(afterReserve, microUsd(250_000n));
    assertEnvelopeConservation(afterDelegate);
    expect(afterDelegate.free).toBe(450_000n);
    expect(afterDelegate.delegated).toBe(250_000n);

    const afterRisk = moveHeldToRisk(afterDelegate, microUsd(100_000n));
    assertEnvelopeConservation(afterRisk);
    expect(afterRisk.held).toBe(200_000n);
    expect(afterRisk.risk).toBe(100_000n);

    const afterRelease = releaseReservationFromEnvelope(afterRisk, microUsd(150_000n));
    assertEnvelopeConservation(afterRelease);
    expect(afterRelease.held).toBe(50_000n);
    expect(afterRelease.free).toBe(600_000n);

    // Original state remains immutable
    expect(initial.free).toBe(1_000_000n);
    expect(initial.held).toBe(0n);
  });

  it('throws BUDGET_EXCEEDED when reserving more than free or on frozen/closed envelopes', () => {
    const base = createEnvelope(microUsd(500_000n));

    expectOpcError(() => reserveFromEnvelope(base, microUsd(500_001n)), 'BUDGET_EXCEEDED');
    expectOpcError(() => delegateFromEnvelope(base, microUsd(500_001n)), 'BUDGET_EXCEEDED');

    const frozenEnv: EnvelopeState = { ...base, frozen: true };
    expectOpcError(() => reserveFromEnvelope(frozenEnv, microUsd(1n)), 'BUDGET_EXCEEDED');
    expectOpcError(() => delegateFromEnvelope(frozenEnv, microUsd(1n)), 'BUDGET_EXCEEDED');

    const closedEnv: EnvelopeState = { ...base, closed: true };
    expectOpcError(() => reserveFromEnvelope(closedEnv, microUsd(1n)), 'BUDGET_EXCEEDED');
    expectOpcError(() => delegateFromEnvelope(closedEnv, microUsd(1n)), 'BUDGET_EXCEEDED');
  });

  it('rejects negative amounts and broken conservation invariants with VALIDATION_ERROR', () => {
    const base = createEnvelope(microUsd(100_000n));
    expectOpcError(() => reserveFromEnvelope(base, microUsd(-1n)), 'VALIDATION_ERROR');
    expectOpcError(() => delegateFromEnvelope(base, microUsd(-1n)), 'VALIDATION_ERROR');
    expectOpcError(() => moveHeldToRisk(base, microUsd(-1n)), 'VALIDATION_ERROR');
    expectOpcError(() => releaseReservationFromEnvelope(base, microUsd(-1n)), 'VALIDATION_ERROR');
    expectOpcError(
      () =>
        settleUsageOnEnvelope(base, {
          reservedToConsume: microUsd(-1n),
          actualAmount: microUsd(0n),
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        settleUsageOnEnvelope(base, {
          reservedToConsume: microUsd(0n),
          actualAmount: microUsd(-1n),
        }),
      'VALIDATION_ERROR',
    );

    const broken: EnvelopeState = {
      ...base,
      free: microUsd(99_999n),
    };
    expectOpcError(() => assertEnvelopeConservation(broken), 'VALIDATION_ERROR');
  });

  it('returns unused reservation back to free when actualAmount < reservedToConsume', () => {
    const env = reserveFromEnvelope(createEnvelope(microUsd(1_000_000n)), microUsd(400_000n));
    const settled = settleUsageOnEnvelope(env, {
      reservedToConsume: microUsd(400_000n),
      actualAmount: microUsd(250_000n),
    });

    assertEnvelopeConservation(settled);
    expect(settled.held).toBe(0n);
    expect(settled.actual).toBe(250_000n);
    expect(settled.free).toBe(750_000n);
    expect(settled.netOverspend).toBe(0n);
    expect(settled.frozen).toBe(false);
  });

  it('Review Focus #2: truthfully records overspend without truncation, freezes envelope, and preserves conservation', () => {
    const env: EnvelopeState = {
      cap: microUsd(1_000_000n),
      free: microUsd(200_000n),
      delegated: microUsd(0n),
      held: microUsd(800_000n),
      risk: microUsd(0n),
      actual: microUsd(0n),
      netOverspend: microUsd(0n),
      frozen: false,
      closed: false,
    };

    const settled = settleUsageOnEnvelope(env, {
      reservedToConsume: microUsd(800_000n),
      actualAmount: microUsd(1_500_000n),
    });

    expect(settled.actual).toBe(1_000_000n);
    expect(settled.free).toBe(0n);
    expect(settled.held).toBe(0n);
    expect(settled.netOverspend).toBe(500_000n);
    expect(settled.frozen).toBe(true);
    assertEnvelopeConservation(settled);

    expectOpcError(() => reserveFromEnvelope(settled, microUsd(1n)), 'BUDGET_EXCEEDED');
    expectOpcError(() => reserveFromEnvelope(settled, microUsd(0n)), 'BUDGET_EXCEEDED');
  });

  it('absorbs overflow from free and freezes when actualAmount > reservedToConsume within free', () => {
    const env = reserveFromEnvelope(createEnvelope(microUsd(1_000_000n)), microUsd(300_000n));
    const settled = settleUsageOnEnvelope(env, {
      reservedToConsume: microUsd(300_000n),
      actualAmount: microUsd(500_000n),
    });

    assertEnvelopeConservation(settled);
    expect(settled.held).toBe(0n);
    expect(settled.actual).toBe(500_000n);
    expect(settled.free).toBe(500_000n);
    expect(settled.netOverspend).toBe(0n);
    expect(settled.frozen).toBe(true);
  });
});
