import { describe, expect, it } from 'vitest';
import { OpcError } from '@opc/shared';
import {
  BlueprintIdSchema,
  GoalVersionIdSchema,
  HandoffIdSchema,
  ManifestIdSchema,
  MessageIdSchema,
  OrgRouteIdSchema,
  PlanVersionIdSchema,
  ServiceContractIdSchema,
  SubscriptionIdSchema,
  blueprintId,
  goalVersionId,
  handoffId,
  manifestId,
  messageId,
  orgRouteId,
  planVersionId,
  serviceContractId,
  subscriptionId,
} from '../src/ids.js';

describe('M2 Branded IDs and Zod UUID schemas', () => {
  const validUuid = '00000000-0000-4000-8000-000000000002';

  it('parses valid UUIDs with all 9 M2 schemas and constructors', () => {
    expect(ServiceContractIdSchema.parse(validUuid)).toBe(validUuid);
    expect(OrgRouteIdSchema.parse(validUuid)).toBe(validUuid);
    expect(MessageIdSchema.parse(validUuid)).toBe(validUuid);
    expect(HandoffIdSchema.parse(validUuid)).toBe(validUuid);
    expect(BlueprintIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ManifestIdSchema.parse(validUuid)).toBe(validUuid);
    expect(GoalVersionIdSchema.parse(validUuid)).toBe(validUuid);
    expect(PlanVersionIdSchema.parse(validUuid)).toBe(validUuid);
    expect(SubscriptionIdSchema.parse(validUuid)).toBe(validUuid);

    expect(serviceContractId(validUuid)).toBe(validUuid);
    expect(orgRouteId(validUuid)).toBe(validUuid);
    expect(messageId(validUuid)).toBe(validUuid);
    expect(handoffId(validUuid)).toBe(validUuid);
    expect(blueprintId(validUuid)).toBe(validUuid);
    expect(manifestId(validUuid)).toBe(validUuid);
    expect(goalVersionId(validUuid)).toBe(validUuid);
    expect(planVersionId(validUuid)).toBe(validUuid);
    expect(subscriptionId(validUuid)).toBe(validUuid);
  });

  it('rejects non-UUID strings with VALIDATION_ERROR OpcError', () => {
    expect(() => serviceContractId('not-a-uuid')).toThrow(OpcError);
    expect(() => manifestId('bad-uuid')).toThrow(OpcError);
    expect(OrgRouteIdSchema.safeParse('bad').success).toBe(false);
  });
});
