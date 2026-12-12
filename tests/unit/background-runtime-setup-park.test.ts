import { describe, expect, it } from 'vitest';
import { OpcError, OPC_ERROR_CODES, type OpcErrorCode } from '../../packages/shared/src/index.js';
import { isRetryablePreHandoffSetupError } from '../../apps/server/src/background-runtime.js';

describe('isRetryablePreHandoffSetupError (PR1-P1-02)', () => {
  it('allows TIMER setup-park ONLY for transient/contention/lease-loss OpcError codes', () => {
    const retryableCodes = new Set<OpcErrorCode>([
      'CONFLICT_CAS',
      'RESOURCE_BUSY',
      'FENCING_EPOCH_STALE',
      'UNKNOWN_EXTERNAL_EFFECT',
      'BUDGET_EXCEEDED',
      'QUOTA_EXCEEDED',
    ]);

    for (const code of OPC_ERROR_CODES) {
      const err = new OpcError(code, `Test ${code}`);
      expect(isRetryablePreHandoffSetupError(err)).toBe(retryableCodes.has(code));
    }

    // Specific NO_FEASIBLE_PROFILE validation failure must NEVER spin-park on 5s TIMER
    expect(
      isRetryablePreHandoffSetupError(
        new OpcError('VALIDATION_ERROR', 'NO_FEASIBLE_PROFILE', { requiredTier: 'T2' }),
      ),
    ).toBe(false);
  });

  it('rejects setup-park for non-OpcError deterministic domain, config, schema, and programmer errors', () => {
    const deterministicErrors: readonly unknown[] = [
      Object.assign(new Error('No matching profile'), { code: 'NO_FEASIBLE_PROFILE' }),
      new Error('NO_FEASIBLE_PROFILE: missing tool_calls capability'),
      Object.assign(new Error('Entity missing'), { code: 'NOT_FOUND' }),
      Object.assign(new Error('Denied by policy'), { code: 'POLICY_DENIED' }),
      Object.assign(new Error('Policy violated'), { code: 'POLICY_VIOLATION' }),
      Object.assign(new Error('Capability denied'), { code: 'CAPABILITY_DENIED' }),
      Object.assign(new Error('Invalid input syntax'), { code: '22P02' }),
      Object.assign(new Error('Undefined table'), { code: '42P01' }),
      new TypeError('Cannot read properties of undefined'),
      new SyntaxError('Unexpected token'),
      new RangeError('Out of range'),
      Object.assign(new Error('Schema mismatch'), { name: 'ZodError' }),
      null,
      undefined,
      'plain string error',
    ];

    for (const err of deterministicErrors) {
      expect(isRetryablePreHandoffSetupError(err)).toBe(false);
    }
  });

  it('allows setup-park for transient database SQLSTATEs, network errors, and infrastructure failures', () => {
    const transientErrors: readonly unknown[] = [
      Object.assign(new Error('could not serialize access'), { code: '40001' }),
      Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      Object.assign(new Error('too many connections'), { code: '53300' }),
      Object.assign(new Error('lock not available'), { code: '55P03' }),
      Object.assign(new Error('terminating connection due to administrator command'), {
        code: '57P01',
      }),
      Object.assign(new Error('connection failure'), { code: '08006' }),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
      new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }),
      new Error('TRANSIENT_CHECKPOINT_LOAD_FAILURE_AFTER_PRECLAIM_CONSUMED'),
      Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
    ];

    for (const err of transientErrors) {
      expect(isRetryablePreHandoffSetupError(err)).toBe(true);
    }
  });
});
