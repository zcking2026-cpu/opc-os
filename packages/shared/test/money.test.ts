import { describe, expect, it } from 'vitest';
import { OpcError } from '../src/errors.js';
import {
  ActionIdSchema,
  ApprovalIdSchema,
  CompanyIdSchema,
  EnvelopeIdSchema,
  LeaseIdSchema,
  OrgIdSchema,
  PrincipalIdSchema,
  RunIdSchema,
  StepIdSchema,
  TaskIdSchema,
  TicketIdSchema,
  actionId,
  approvalId,
  companyId,
  envelopeId,
  leaseId,
  orgId,
  principalId,
  runId,
  stepId,
  taskId,
  ticketId,
} from '../src/ids.js';
import { formatMicroUsd, microUsd, nonNegativeMicroUsd, usdStringToMicroUsd } from '../src/money.js';

describe('MicroUsd money helpers', () => {
  it('converts exact decimal USD strings without floating-point drift', () => {
    expect(usdStringToMicroUsd('0.1')).toBe(100_000n);
    expect(usdStringToMicroUsd('12.345678')).toBe(12_345_678n);
    expect(usdStringToMicroUsd('-0.000001')).toBe(-1n);
    expect(usdStringToMicroUsd('-0')).toBe(0n);
    expect(usdStringToMicroUsd('-0.000000')).toBe(0n);
    expect(usdStringToMicroUsd('9007199254740993.123456')).toBe(9_007_199_254_740_993_123_456n);
    expect(formatMicroUsd(microUsd(12_345_678n))).toBe('12.345678');
    expect(formatMicroUsd(microUsd(-500n))).toBe('-0.000500');
    expect(formatMicroUsd(microUsd(0n))).toBe('0.000000');
    expect(formatMicroUsd(microUsd(-1n))).toBe('-0.000001');
  });

  it('rejects more than 6 fractional digits or malformed decimals', () => {
    expect(() => usdStringToMicroUsd('0.0000001')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('1e3')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('NaN')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('1.')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd('.5')).toThrow(OpcError);
    expect(() => usdStringToMicroUsd(' 1.00')).toThrow(OpcError);
  });

  it('rejects negative values in nonNegativeMicroUsd', () => {
    expect(nonNegativeMicroUsd(0n)).toBe(0n);
    expect(nonNegativeMicroUsd(1n)).toBe(1n);
    expect(() => nonNegativeMicroUsd(-1n)).toThrow(OpcError);
  });
});

describe('OpcError', () => {
  it('captures code, message, and optional details', () => {
    const err = new OpcError('BUDGET_EXCEEDED', 'Budget cap reached', { limitMicroUsd: '1000' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(OpcError);
    expect(err.name).toBe('OpcError');
    expect(err.code).toBe('BUDGET_EXCEEDED');
    expect(err.message).toBe('Budget cap reached');
    expect(err.details).toEqual({ limitMicroUsd: '1000' });

    const minimal = new OpcError('UNAUTHORIZED', 'Missing token');
    expect(minimal.code).toBe('UNAUTHORIZED');
    expect(minimal.details).toBeUndefined();
  });
});

describe('Branded IDs and Zod UUID schemas', () => {
  const validUuid = '00000000-0000-4000-8000-000000000001';

  it('parses valid UUIDs with all schemas and brand constructors', () => {
    expect(CompanyIdSchema.parse(validUuid)).toBe(validUuid);
    expect(PrincipalIdSchema.parse(validUuid)).toBe(validUuid);
    expect(OrgIdSchema.parse(validUuid)).toBe(validUuid);
    expect(TaskIdSchema.parse(validUuid)).toBe(validUuid);
    expect(RunIdSchema.parse(validUuid)).toBe(validUuid);
    expect(StepIdSchema.parse(validUuid)).toBe(validUuid);
    expect(LeaseIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ActionIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ApprovalIdSchema.parse(validUuid)).toBe(validUuid);
    expect(EnvelopeIdSchema.parse(validUuid)).toBe(validUuid);
    expect(TicketIdSchema.parse(validUuid)).toBe(validUuid);

    expect(companyId(validUuid)).toBe(validUuid);
    expect(principalId(validUuid)).toBe(validUuid);
    expect(orgId(validUuid)).toBe(validUuid);
    expect(taskId(validUuid)).toBe(validUuid);
    expect(runId(validUuid)).toBe(validUuid);
    expect(stepId(validUuid)).toBe(validUuid);
    expect(leaseId(validUuid)).toBe(validUuid);
    expect(actionId(validUuid)).toBe(validUuid);
    expect(approvalId(validUuid)).toBe(validUuid);
    expect(envelopeId(validUuid)).toBe(validUuid);
    expect(ticketId(validUuid)).toBe(validUuid);
  });

  it('rejects non-UUID strings with VALIDATION_ERROR OpcError', () => {
    expect(() => companyId('not-a-uuid')).toThrow(OpcError);
    try {
      taskId('bad-id');
      expect.unreachable('Expected taskId to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(OpcError);
      expect((error as OpcError).code).toBe('VALIDATION_ERROR');
    }
    expect(CompanyIdSchema.safeParse('not-a-uuid').success).toBe(false);
  });
});
