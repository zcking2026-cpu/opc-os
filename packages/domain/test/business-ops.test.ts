import { describe, expect, it } from 'vitest';
import {
  AttentionItemIdSchema,
  BackupSnapshotIdSchema,
  CommercialFactIdSchema,
  CommercialReconciliationIdSchema,
  CommitmentIdSchema,
  CustomerRefIdSchema,
  FulfillmentAcceptanceIdSchema,
  FulfillmentIdSchema,
  MissionIdSchema,
  OpcError,
  OrderRefIdSchema,
  ProductIdSchema,
  ProjectIdSchema,
  RecoveryDrillIdSchema,
  SupportCaseIdSchema,
  attentionItemId,
  backupSnapshotId,
  commercialFactId,
  commercialReconciliationId,
  commitmentId,
  companyId,
  customerRefId,
  fulfillmentAcceptanceId,
  fulfillmentId,
  missionId,
  orderRefId,
  principalId,
  productId,
  projectId,
  recoveryDrillId,
  supportCaseId,
} from '@opc/shared';
import {
  AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS,
  ATTENTION_ITEM_STATUSES,
  ATTENTION_PRIORITIES,
  BREAKPOINT_POINTS,
  COMMERCIAL_FACT_KINDS,
  COMMITMENT_STATUSES,
  DR_RECONCILIATION_FEEDS,
  FULFILLMENT_VERDICTS,
  PROACTIVE_MISFIRE_POLICIES,
  PROACTIVE_OUTCOMES,
  PROACTIVE_SOURCE_KINDS,
  PRODUCT_STATUSES,
  PROJECT_STATUSES,
  RECONCILIATION_STATUSES,
  REPLAY_MODES,
  STOP_PROJECTION_STATES,
  SUPPORT_CASE_STATUSES,
  allocateSignedMinorUnits,
  assertActorCanRecordCommercialFactKind,
  assertCommitmentStatusTransition,
  assertProductStatusTransition,
  assertProjectStatusTransition,
  assertSupportCaseStatusTransition,
  computeDueUtcSlot,
  computeFrozenCohortSummary,
  computeSlotUtilization,
  computeStopProjectionState,
  evaluateArtifactGcCandidate,
  evaluateBreakpointSafety,
  evaluateInitiativeSuppression,
  evaluateRecoveryReadiness,
  groupAttentionItemsForDisplay,
  summarizeRevenueFiveStages,
  verifyReplayTraceSequence,
  type CommercialFactSnapshot,
  type CommitmentStatus,
  type DrReconciliationFeed,
  type ProductStatus,
  type ProjectStatus,
  type ReplayTraceCall,
  type SupportCaseStatus,
} from '../src/index.js';

const COMPANY_A = companyId('11111111-1111-4111-8111-111111111111');
const COMPANY_B = companyId('22222222-2222-4222-8222-222222222222');
const FOUNDER = principalId('33333333-3333-4333-8333-333333333333');
const OPERATOR = principalId('44444444-4444-4444-8444-444444444444');

function expectOpcError(fn: () => void, code: OpcError['code']): void {
  try {
    fn();
    expect.unreachable(`Expected OpcError(${code}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe(code);
  }
}

function assertExactTransitionMatrix<S extends string>(
  states: readonly S[],
  allowedMap: ReadonlyMap<S, readonly S[]>,
  assertFn: (from: S, to: S) => void,
): void {
  for (const from of states) {
    const allowed = new Set(allowedMap.get(from) ?? []);
    for (const to of states) {
      if (allowed.has(to)) {
        expect(() => assertFn(from, to)).not.toThrow();
      } else {
        expectOpcError(() => assertFn(from, to), 'INVALID_STATE_TRANSITION');
      }
    }
  }
}

describe('M4 Branded UUIDs in @opc/shared', () => {
  const validUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  it('validates and brands all 14 M4 IDs with schemas and constructors', () => {
    expect(ProjectIdSchema.parse(validUuid)).toBe(validUuid);
    expect(ProductIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CustomerRefIdSchema.parse(validUuid)).toBe(validUuid);
    expect(OrderRefIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CommitmentIdSchema.parse(validUuid)).toBe(validUuid);
    expect(FulfillmentIdSchema.parse(validUuid)).toBe(validUuid);
    expect(FulfillmentAcceptanceIdSchema.parse(validUuid)).toBe(validUuid);
    expect(SupportCaseIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CommercialFactIdSchema.parse(validUuid)).toBe(validUuid);
    expect(CommercialReconciliationIdSchema.parse(validUuid)).toBe(validUuid);
    expect(MissionIdSchema.parse(validUuid)).toBe(validUuid);
    expect(AttentionItemIdSchema.parse(validUuid)).toBe(validUuid);
    expect(RecoveryDrillIdSchema.parse(validUuid)).toBe(validUuid);
    expect(BackupSnapshotIdSchema.parse(validUuid)).toBe(validUuid);

    expect(projectId(validUuid)).toBe(validUuid);
    expect(productId(validUuid)).toBe(validUuid);
    expect(customerRefId(validUuid)).toBe(validUuid);
    expect(orderRefId(validUuid)).toBe(validUuid);
    expect(commitmentId(validUuid)).toBe(validUuid);
    expect(fulfillmentId(validUuid)).toBe(validUuid);
    expect(fulfillmentAcceptanceId(validUuid)).toBe(validUuid);
    expect(supportCaseId(validUuid)).toBe(validUuid);
    expect(commercialFactId(validUuid)).toBe(validUuid);
    expect(commercialReconciliationId(validUuid)).toBe(validUuid);
    expect(missionId(validUuid)).toBe(validUuid);
    expect(attentionItemId(validUuid)).toBe(validUuid);
    expect(recoveryDrillId(validUuid)).toBe(validUuid);
    expect(backupSnapshotId(validUuid)).toBe(validUuid);
  });

  it('rejects non-UUID values with VALIDATION_ERROR', () => {
    expectOpcError(() => projectId('not-a-uuid'), 'VALIDATION_ERROR');
    expectOpcError(() => productId('1234'), 'VALIDATION_ERROR');
    expectOpcError(() => commercialFactId('bad'), 'VALIDATION_ERROR');
    expectOpcError(() => backupSnapshotId('bad'), 'VALIDATION_ERROR');
    expect(RecoveryDrillIdSchema.safeParse('bad').success).toBe(false);
  });
});

describe('M4 Frozen Enums & State Machines', () => {
  it('exposes frozen canonical M4 enums', () => {
    expect(Object.isFrozen(PROJECT_STATUSES)).toBe(true);
    expect(Object.isFrozen(PRODUCT_STATUSES)).toBe(true);
    expect(Object.isFrozen(COMMITMENT_STATUSES)).toBe(true);
    expect(Object.isFrozen(FULFILLMENT_VERDICTS)).toBe(true);
    expect(Object.isFrozen(SUPPORT_CASE_STATUSES)).toBe(true);
    expect(Object.isFrozen(COMMERCIAL_FACT_KINDS)).toBe(true);
    expect(Object.isFrozen(AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS)).toBe(true);
    expect(Object.isFrozen(RECONCILIATION_STATUSES)).toBe(true);
    expect(Object.isFrozen(PROACTIVE_SOURCE_KINDS)).toBe(true);
    expect(Object.isFrozen(PROACTIVE_MISFIRE_POLICIES)).toBe(true);
    expect(Object.isFrozen(PROACTIVE_OUTCOMES)).toBe(true);
    expect(Object.isFrozen(ATTENTION_PRIORITIES)).toBe(true);
    expect(Object.isFrozen(ATTENTION_ITEM_STATUSES)).toBe(true);
    expect(Object.isFrozen(STOP_PROJECTION_STATES)).toBe(true);
    expect(Object.isFrozen(REPLAY_MODES)).toBe(true);
    expect(Object.isFrozen(BREAKPOINT_POINTS)).toBe(true);
    expect(Object.isFrozen(DR_RECONCILIATION_FEEDS)).toBe(true);

    expect(AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS).toHaveLength(9);
    expect(AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS).not.toContain('ESTIMATED');
    expect(DR_RECONCILIATION_FEEDS).toEqual([
      'revocations_deletions',
      'approval_idempotency',
      'actions',
      'usage',
      'request_resources',
      'responsibilities',
    ]);
  });

  it('enforces exact ProjectStatus transition matrix', () => {
    const allowed = new Map<ProjectStatus, readonly ProjectStatus[]>([
      ['PROPOSED', ['ACTIVE', 'CANCELLED']],
      ['ACTIVE', ['BLOCKED', 'CLOSED', 'CANCELLED']],
      ['BLOCKED', ['ACTIVE', 'CANCELLED']],
      ['CLOSED', []],
      ['CANCELLED', []],
    ]);
    assertExactTransitionMatrix(PROJECT_STATUSES, allowed, assertProjectStatusTransition);
  });

  it('enforces exact ProductStatus transition matrix', () => {
    const allowed = new Map<ProductStatus, readonly ProductStatus[]>([
      ['DEVELOPMENT', ['OPERATING', 'RETIRING']],
      ['OPERATING', ['SALES_PAUSED', 'RETIRING']],
      ['SALES_PAUSED', ['OPERATING', 'RETIRING']],
      ['RETIRING', ['RETIRED']],
      ['RETIRED', []],
    ]);
    assertExactTransitionMatrix(PRODUCT_STATUSES, allowed, assertProductStatusTransition);
  });

  it('enforces exact CommitmentStatus transition matrix', () => {
    const allowed = new Map<CommitmentStatus, readonly CommitmentStatus[]>([
      ['OPEN', ['PARTIAL', 'FULFILLED', 'DISPUTED', 'CANCELLED', 'TRANSFERRED']],
      ['PARTIAL', ['FULFILLED', 'DISPUTED', 'CANCELLED', 'TRANSFERRED']],
      ['DISPUTED', ['OPEN', 'PARTIAL', 'FULFILLED', 'CANCELLED', 'TRANSFERRED']],
      ['FULFILLED', []],
      ['CANCELLED', []],
      ['TRANSFERRED', []],
    ]);
    assertExactTransitionMatrix(COMMITMENT_STATUSES, allowed, assertCommitmentStatusTransition);
  });

  it('enforces exact SupportCaseStatus transition matrix', () => {
    const allowed = new Map<SupportCaseStatus, readonly SupportCaseStatus[]>([
      ['OPEN', ['INVESTIGATING', 'RESOLVED']],
      ['INVESTIGATING', ['RESOLVED']],
      ['RESOLVED', ['CLOSED', 'INVESTIGATING']],
      ['CLOSED', []],
    ]);
    assertExactTransitionMatrix(SUPPORT_CASE_STATUSES, allowed, assertSupportCaseStatusTransition);
  });

  it('forbids agent actors from recording any non-ESTIMATED commercial fact kind', () => {
    expect(() => assertActorCanRecordCommercialFactKind('agent', 'ESTIMATED')).not.toThrow();
    for (const kind of AGENT_FORBIDDEN_COMMERCIAL_FACT_KINDS) {
      expectOpcError(() => assertActorCanRecordCommercialFactKind('agent', kind), 'FORBIDDEN');
    }
    for (const kind of COMMERCIAL_FACT_KINDS) {
      expect(() => assertActorCanRecordCommercialFactKind('human', kind)).not.toThrow();
      expect(() => assertActorCanRecordCommercialFactKind('service', kind)).not.toThrow();
    }
    expectOpcError(
      () => assertActorCanRecordCommercialFactKind('robot' as 'agent', 'ESTIMATED'),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => assertActorCanRecordCommercialFactKind('human', 'BOGUS' as 'ORDER'),
      'VALIDATION_ERROR',
    );
  });
});

describe('summarizeRevenueFiveStages', () => {
  it('separates all 5 stages without leaking ESTIMATED and supports chained signed corrections', () => {
    const facts: CommercialFactSnapshot[] = [
      { id: 'f1', kind: 'ESTIMATED', amountMinor: 900_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f2', kind: 'ORDER', amountMinor: 500_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f3', kind: 'REVENUE', amountMinor: 400_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f4', kind: 'CASH_IN', amountMinor: 350_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f5', kind: 'CASH_OUT', amountMinor: 50_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f6', kind: 'REFUND', amountMinor: 25_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f7', kind: 'COST', amountMinor: 100_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f8', kind: 'RECEIVABLE', amountMinor: 75_000n, currency: 'USD', currencyExponent: 2 },
      { id: 'f9', kind: 'PAYABLE', amountMinor: 20_000n, currency: 'USD', currencyExponent: 2 },
      {
        id: 'c1',
        kind: 'CORRECTION',
        amountMinor: -30_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: 'f3',
        targetKind: 'REVENUE',
      },
      {
        id: 'c2',
        kind: 'CORRECTION',
        amountMinor: 10_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: 'c1',
        targetKind: 'REVENUE',
      },
      {
        id: 'c3',
        kind: 'CORRECTION',
        amountMinor: -5_000n,
        currency: 'USD',
        currencyExponent: 2,
        correctsId: 'f6',
        targetKind: 'REFUND',
      },
    ];

    const summary = summarizeRevenueFiveStages(facts);
    expect(summary).toHaveLength(1);
    expect(summary[0]).toEqual({
      currency: 'USD',
      currencyExponent: 2,
      estimatedMinor: 900_000n,
      contractedMinor: 500_000n,
      settledMinor: 380_000n, // 400k - 30k + 10k
      receivedMinor: 350_000n,
      cashOutMinor: 50_000n,
      refundMinor: 20_000n, // 25k - 5k
      costMinor: 100_000n,
      receivableMinor: 75_000n,
      payableMinor: 20_000n,
      availableCashMinor: 280_000n, // 350k - 50k - 20k
      netContributionMinor: 260_000n, // 380k - 20k - 100k
      factCount: 12,
    });
  });

  it('groups strictly by (currency, currencyExponent) in deterministic order and rejects strict mismatch', () => {
    const facts: CommercialFactSnapshot[] = [
      { id: 'u6', kind: 'CASH_IN', amountMinor: 1_000_000n, currency: 'USD', currencyExponent: 6 },
      { id: 'e2', kind: 'REVENUE', amountMinor: 200n, currency: 'EUR', currencyExponent: 2 },
      { id: 'u2', kind: 'ORDER', amountMinor: 500n, currency: 'USD', currencyExponent: 2 },
    ];

    const grouped = summarizeRevenueFiveStages(facts);
    expect(grouped.map((g) => [g.currency, g.currencyExponent])).toEqual([
      ['EUR', 2],
      ['USD', 2],
      ['USD', 6],
    ]);

    // Passing options.currency without filterToCurrency rejects mismatched currencies
    expectOpcError(
      () => summarizeRevenueFiveStages(facts, { currency: 'USD' }),
      'VALIDATION_ERROR',
    );

    const usdOnly = summarizeRevenueFiveStages(facts, {
      currency: 'USD',
      filterToCurrency: true,
    });
    expect(usdOnly.map((g) => [g.currency, g.currencyExponent])).toEqual([
      ['USD', 2],
      ['USD', 6],
    ]);

    expect(
      summarizeRevenueFiveStages(
        [
          { id: 'u2', kind: 'ORDER', amountMinor: 500n, currency: 'USD', currencyExponent: 2 },
          { id: 'u6', kind: 'ORDER', amountMinor: 500n, currency: 'USD', currencyExponent: 6 },
        ],
        { currency: 'USD' },
      ).map((g) => [g.currency, g.currencyExponent]),
    ).toEqual([
      ['USD', 2],
      ['USD', 6],
    ]);

    expectOpcError(
      () =>
        summarizeRevenueFiveStages(
          [{ id: 'e1', kind: 'REVENUE', amountMinor: 100n, currency: 'EUR', currencyExponent: 2 }],
          { currency: 'USD' },
        ),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () => summarizeRevenueFiveStages(facts, { requireSingleCurrency: true }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages(
          [
            { id: 'u2', kind: 'ORDER', amountMinor: 500n, currency: 'USD', currencyExponent: 2 },
            { id: 'u6', kind: 'ORDER', amountMinor: 500n, currency: 'USD', currencyExponent: 6 },
          ],
          { currency: 'USD', requireSingleCurrency: true },
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages(
          [{ id: 'e1', kind: 'REVENUE', amountMinor: 100n, currency: 'EUR', currencyExponent: 2 }],
          { currency: 'USD', requireSingleCurrency: true },
        ),
      'VALIDATION_ERROR',
    );
  });

  it('rejects negative non-corrections, dangling corrections, currency/target mismatches, and cycles', () => {
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          { id: 'f1', kind: 'REVENUE', amountMinor: -1n, currency: 'USD', currencyExponent: 2 },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          {
            id: 'c1',
            kind: 'CORRECTION',
            amountMinor: -10n,
            currency: 'USD',
            currencyExponent: 2,
            correctsId: 'missing',
            targetKind: 'REVENUE',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          { id: 'f1', kind: 'ORDER', amountMinor: 100n, currency: 'USD', currencyExponent: 2 },
          {
            id: 'c1',
            kind: 'CORRECTION',
            amountMinor: -10n,
            currency: 'EUR',
            currencyExponent: 2,
            correctsId: 'f1',
            targetKind: 'ORDER',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          { id: 'f1', kind: 'ORDER', amountMinor: 100n, currency: 'USD', currencyExponent: 2 },
          {
            id: 'c1',
            kind: 'CORRECTION',
            amountMinor: -10n,
            currency: 'USD',
            currencyExponent: 2,
            correctsId: 'f1',
            targetKind: 'REVENUE',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          {
            id: 'c1',
            kind: 'CORRECTION',
            amountMinor: -10n,
            currency: 'USD',
            currencyExponent: 2,
            correctsId: 'c2',
            targetKind: 'REVENUE',
          },
          {
            id: 'c2',
            kind: 'CORRECTION',
            amountMinor: 5n,
            currency: 'USD',
            currencyExponent: 2,
            correctsId: 'c1',
            targetKind: 'REVENUE',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          { id: 'f1', kind: 'ORDER', amountMinor: 100n, currency: 'USD', currencyExponent: 2 },
          {
            id: 'f2',
            kind: 'REVENUE',
            amountMinor: 100n,
            currency: 'USD',
            currencyExponent: 2,
            correctsId: 'f1',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          {
            id: 'f1',
            kind: 'REVENUE',
            amountMinor: 100n,
            currency: 'USD',
            currencyExponent: 2,
            targetKind: 'REVENUE',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          { id: 'dup', kind: 'ORDER', amountMinor: 100n, currency: 'USD', currencyExponent: 2 },
          { id: 'dup', kind: 'REVENUE', amountMinor: 100n, currency: 'USD', currencyExponent: 2 },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        summarizeRevenueFiveStages([
          { id: 'f1', kind: 'ORDER', amountMinor: 100n, currency: 'USD', currencyExponent: 10 },
        ]),
      'VALIDATION_ERROR',
    );
  });
});

describe('allocateSignedMinorUnits', () => {
  it('allocates positive and negative amounts with exact conservation and code-unit tie-breaking', () => {
    const pos = allocateSignedMinorUnits(10n, [
      { consumerId: 'c-beta', weight: 1n },
      { consumerId: 'c-alpha', weight: 1n },
      { consumerId: 'c-gamma', weight: 1n },
    ]);
    expect(pos.suspenseMinor).toBe(0n);
    expect(pos.allocations).toEqual([
      { consumerId: 'c-alpha', weight: 1n, allocatedMinor: 4n },
      { consumerId: 'c-beta', weight: 1n, allocatedMinor: 3n },
      { consumerId: 'c-gamma', weight: 1n, allocatedMinor: 3n },
    ]);

    const neg = allocateSignedMinorUnits(-10n, [
      { consumerId: 'c-beta', weight: 1n },
      { consumerId: 'c-alpha', weight: 1n },
      { consumerId: 'c-gamma', weight: 1n },
    ]);
    expect(neg.suspenseMinor).toBe(0n);
    expect(neg.allocations).toEqual([
      { consumerId: 'c-alpha', weight: 1n, allocatedMinor: -4n },
      { consumerId: 'c-beta', weight: 1n, allocatedMinor: -3n },
      { consumerId: 'c-gamma', weight: 1n, allocatedMinor: -3n },
    ]);
    const negSum = neg.allocations.reduce((acc, a) => acc + a.allocatedMinor, 0n) + neg.suspenseMinor;
    expect(negSum).toBe(-10n);
  });

  it('routes 100% to explicit suspenseMinor when weights are empty or totalWeight is 0n', () => {
    const empty = allocateSignedMinorUnits(500n, []);
    expect(empty).toEqual({
      amountMinor: 500n,
      totalWeight: 0n,
      allocations: [],
      suspenseMinor: 500n,
    });

    const zeroWeights = allocateSignedMinorUnits(-250n, [
      { consumerId: 'a', weight: 0n },
      { consumerId: 'b', weight: 0n },
    ]);
    expect(zeroWeights).toEqual({
      amountMinor: -250n,
      totalWeight: 0n,
      allocations: [],
      suspenseMinor: -250n,
    });
  });

  it('enforces signed 64-bit bounds, max 4096 consumers, unique non-blank IDs, and non-negative weights', () => {
    const minInt64 = -(1n << 63n);
    const maxInt64 = (1n << 63n) - 1n;
    expect(() => allocateSignedMinorUnits(minInt64, [{ consumerId: 'a', weight: 1n }])).not.toThrow();
    expect(() => allocateSignedMinorUnits(maxInt64, [{ consumerId: 'a', weight: 1n }])).not.toThrow();
    const minAllocated = allocateSignedMinorUnits(minInt64, [
      { consumerId: 'w-zero', weight: 0n },
      { consumerId: 'w-1', weight: 1n },
      { consumerId: 'w-2', weight: 2n },
      { consumerId: 'w-3', weight: 3n },
    ]);
    expect(minAllocated.suspenseMinor).toBe(0n);
    expect(minAllocated.allocations.find((a) => a.consumerId === 'w-zero')?.allocatedMinor).toBe(0n);
    expect(
      minAllocated.allocations.reduce((sum, line) => sum + line.allocatedMinor, 0n),
    ).toBe(minInt64);
    expectOpcError(() => allocateSignedMinorUnits(minInt64 - 1n, []), 'VALIDATION_ERROR');
    expectOpcError(() => allocateSignedMinorUnits(maxInt64 + 1n, []), 'VALIDATION_ERROR');

    const tooMany = Array.from({ length: 4097 }, (_, idx) => ({
      consumerId: `c-${idx}`,
      weight: 1n,
    }));
    expectOpcError(() => allocateSignedMinorUnits(100n, tooMany), 'VALIDATION_ERROR');
    expectOpcError(
      () =>
        allocateSignedMinorUnits(100n, [
          { consumerId: 'dup', weight: 1n },
          { consumerId: 'dup', weight: 2n },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => allocateSignedMinorUnits(100n, [{ consumerId: ' ', weight: 1n }]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => allocateSignedMinorUnits(100n, [{ consumerId: 'a', weight: -1n }]),
      'VALIDATION_ERROR',
    );
  });
});

describe('computeFrozenCohortSummary & computeSlotUtilization', () => {
  it('computes frozen cohort summary with missing NOT_STARTED, provisional flag, and zero-accepted null unit cost', () => {
    const provisionalCohort = computeFrozenCohortSummary({
      expectedIds: ['t1', 't2', 't3', 't4'],
      outcomes: [
        { id: 't1', status: 'ACCEPTED' },
        { id: 't2', status: 'FAILED' },
        { id: 't3', status: 'PENDING' },
      ],
      costIds: ['cost1', 'cost2'],
      costs: [{ id: 'cost1', amountMinor: 300n }],
    });
    expect(provisionalCohort).toEqual({
      totalExpected: 4,
      acceptedCount: 1,
      failedCount: 1,
      cancelledCount: 0,
      pendingCount: 1,
      unknownCount: 0,
      notStartedCount: 1,
      acceptanceRateBps: 2500n,
      totalCostIds: 2,
      resolvedCostCount: 1,
      unresolvedCostCount: 1,
      netCostMinor: 300n,
      costPerAcceptedMinor: 300n,
      provisional: true,
    });

    const zeroAccepted = computeFrozenCohortSummary({
      expectedIds: ['t1'],
      outcomes: [{ id: 't1', status: 'UNKNOWN' }],
      costIds: ['cost1'],
      costs: [{ id: 'cost1', amountMinor: 500n }],
    });
    expect(zeroAccepted.costPerAcceptedMinor).toBeNull();
    expect(zeroAccepted.provisional).toBe(false);
    expect(zeroAccepted.unknownCount).toBe(1);

    expectOpcError(
      () =>
        computeFrozenCohortSummary({
          expectedIds: ['t1'],
          outcomes: [{ id: 'outside', status: 'ACCEPTED' }],
          costIds: [],
          costs: [],
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        computeFrozenCohortSummary({
          expectedIds: ['t1', 't1'],
          outcomes: [],
          costIds: [],
          costs: [],
        }),
      'VALIDATION_ERROR',
    );
  });

  it('computes contiguous slot utilization keeping UNKNOWN occupied and preserving >100% unclamped', () => {
    const util = computeSlotUtilization(
      [
        { startMs: 0, endMs: 1000, capacity: 4, occupied: 2, unknown: 1 },
        { startMs: 1000, endMs: 2000, capacity: 1, occupied: 2, unknown: 1 }, // capacity shrunk!
      ],
      0,
      2000,
    );
    // occupiedSlotMs = 1000*3 + 1000*3 = 6000n; capacitySlotMs = 1000*4 + 1000*1 = 5000n -> 12000 bps (120%)
    expect(util).toEqual({
      windowStartMs: 0,
      windowEndMs: 2000,
      windowDurationMs: 2000n,
      occupiedSlotMs: 6000n,
      unknownSlotMs: 2000n,
      capacitySlotMs: 5000n,
      utilizationBps: 12_000n,
      overCapacity: true,
    });

    const zeroCap = computeSlotUtilization(
      [{ startMs: 0, endMs: 1000, capacity: 0, occupied: 1, unknown: 0 }],
      0,
      1000,
    );
    expect(zeroCap.utilizationBps).toBeNull();

    expectOpcError(
      () =>
        computeSlotUtilization(
          [
            { startMs: 0, endMs: 900, capacity: 1, occupied: 0, unknown: 0 },
            { startMs: 1000, endMs: 2000, capacity: 1, occupied: 0, unknown: 0 },
          ],
          0,
          2000,
        ),
      'VALIDATION_ERROR',
    );
  });
});

describe('computeDueUtcSlot & evaluateInitiativeSuppression', () => {
  it('fires at most 1 UTC slot after multi-hour downtime and respects LATEST vs SKIP grace window', () => {
    const latest = computeDueUtcSlot({
      anchorSec: 0,
      intervalSec: 3600,
      graceSec: 600,
      watermarkSec: 3600,
      nowSec: 21_600, // 5 hours later: slots 7200, 10800, 14400, 18000, 21600
      misfire: 'LATEST',
    });
    expect(latest).toEqual({
      selectedSlotSec: 21_600,
      skippedCount: 4,
      totalDueInWindow: 5,
      nextWatermarkSec: 21_600,
    });

    const skipPastGrace = computeDueUtcSlot({
      anchorSec: 0,
      intervalSec: 3600,
      graceSec: 600,
      watermarkSec: 3600,
      nowSec: 22_201, // 601s past 21_600 -> past grace!
      misfire: 'SKIP',
    });
    expect(skipPastGrace).toEqual({
      selectedSlotSec: null,
      skippedCount: 5,
      totalDueInWindow: 5,
      nextWatermarkSec: 22_201,
    });

    const skipWithinGrace = computeDueUtcSlot({
      anchorSec: 0,
      intervalSec: 3600,
      graceSec: 600,
      watermarkSec: 3600,
      nowSec: 22_200, // 600s past 21_600 -> still within grace
      misfire: 'SKIP',
    });
    expect(skipWithinGrace).toEqual({
      selectedSlotSec: 21_600,
      skippedCount: 4,
      totalDueInWindow: 5,
      nextWatermarkSec: 22_200,
    });

    const noneDue = computeDueUtcSlot({
      anchorSec: 0,
      intervalSec: 3600,
      graceSec: 600,
      watermarkSec: 3600,
      nowSec: 7199,
      misfire: 'LATEST',
    });
    expect(noneDue).toEqual({
      selectedSlotSec: null,
      skippedCount: 0,
      totalDueInWindow: 0,
      nextWatermarkSec: 7199,
    });

    // Supports watermarkSec < anchorSec as a pure phase anchor
    const preAnchorDue = computeDueUtcSlot({
      anchorSec: 5000,
      intervalSec: 3600,
      graceSec: 600,
      watermarkSec: 1000,
      nowSec: 1400, // 5000 - 3600 = 1400
      misfire: 'SKIP',
    });
    expect(preAnchorDue).toEqual({
      selectedSlotSec: 1400,
      skippedCount: 0,
      totalDueInWindow: 1,
      nextWatermarkSec: 1400,
    });

    // Supports graceSec === 0 exact boundary
    expect(
      computeDueUtcSlot({
        anchorSec: 0,
        intervalSec: 3600,
        graceSec: 0,
        watermarkSec: 3599,
        nowSec: 3600,
        misfire: 'SKIP',
      }),
    ).toEqual({
      selectedSlotSec: 3600,
      skippedCount: 0,
      totalDueInWindow: 1,
      nextWatermarkSec: 3600,
    });
    expect(
      computeDueUtcSlot({
        anchorSec: 0,
        intervalSec: 3600,
        graceSec: 0,
        watermarkSec: 3599,
        nowSec: 3601,
        misfire: 'SKIP',
      }),
    ).toEqual({
      selectedSlotSec: null,
      skippedCount: 1,
      totalDueInWindow: 1,
      nextWatermarkSec: 3601,
    });

    // Rejects clock rollback and invalid grace >= interval
    expectOpcError(
      () =>
        computeDueUtcSlot({
          anchorSec: 0,
          intervalSec: 3600,
          graceSec: 600,
          watermarkSec: 5000,
          nowSec: 4999,
          misfire: 'LATEST',
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        computeDueUtcSlot({
          anchorSec: 0,
          intervalSec: 3600,
          graceSec: 3600,
          watermarkSec: 0,
          nowSec: 3600,
          misfire: 'LATEST',
        }),
      'VALIDATION_ERROR',
    );
  });

  it('evaluates suppression in strict precedence LINEAGE > POLICY > RATE > CANDIDATE', () => {
    const base = {
      sourceDepth: 0,
      maxDepth: 3,
      missionInAncestry: false,
      currentAuthorized: true,
      goalCurrent: true,
      budgetAvailable: true,
      productionEnabled: true,
      recentAcceptedInWindow: 0,
      maxPerWindow: 2,
      lastAcceptedAtSec: 1000,
      nowSec: 2800,
      cooldownSec: 1800,
    };

    expect(evaluateInitiativeSuppression(base).outcome).toBe('PROPOSAL_CANDIDATE_ONLY');

    // All three triggered -> LINEAGE wins
    expect(
      evaluateInitiativeSuppression({
        ...base,
        sourceDepth: 3,
        productionEnabled: false,
        recentAcceptedInWindow: 2,
      }).outcome,
    ).toBe('SUPPRESSED_LINEAGE');

    // Policy + Rate triggered -> POLICY wins
    expect(
      evaluateInitiativeSuppression({
        ...base,
        budgetAvailable: false,
        recentAcceptedInWindow: 2,
      }).outcome,
    ).toBe('SUPPRESSED_POLICY');

    // Cooldown active -> RATE wins
    expect(
      evaluateInitiativeSuppression({
        ...base,
        nowSec: 2799,
      }).outcome,
    ).toBe('SUPPRESSED_RATE');

    // maxDepth === 0 and missionInAncestry: true both trigger SUPPRESSED_LINEAGE
    expect(
      evaluateInitiativeSuppression({
        ...base,
        sourceDepth: 0,
        maxDepth: 0,
      }).outcome,
    ).toBe('SUPPRESSED_LINEAGE');
    expect(
      evaluateInitiativeSuppression({
        ...base,
        missionInAncestry: true,
      }).outcome,
    ).toBe('SUPPRESSED_LINEAGE');

    expectOpcError(
      () =>
        evaluateInitiativeSuppression({
          ...base,
          lastAcceptedAtSec: 2000,
          nowSec: 1999,
        }),
      'VALIDATION_ERROR',
    );
  });
});

describe('Attention grouping, Stop projection, Replay safety/trace & DR/GC guards', () => {
  it('groups attention items strictly for display while preserving every distinct approval', () => {
    const groups = groupAttentionItemsForDisplay([
      {
        id: attentionItemId('10000000-0000-4000-8000-000000000001'),
        companyId: COMPANY_A,
        recipientPrincipalId: FOUNDER,
        category: 'approval',
        priority: 'P1',
        status: 'OPEN',
        title: 'Approve Order A',
        decisionRef: 'appr-1',
        paramsHash: 'a'.repeat(64),
        deadlineIso: '2026-12-01T10:00:00Z',
        createdAtIso: '2026-12-01T08:00:00Z',
      },
      {
        id: attentionItemId('10000000-0000-4000-8000-000000000002'),
        companyId: COMPANY_A,
        recipientPrincipalId: FOUNDER,
        category: 'approval',
        priority: 'P0',
        status: 'OPEN',
        title: 'Approve Order B (Emergency)',
        decisionRef: 'appr-2',
        paramsHash: 'b'.repeat(64),
        deadlineIso: '2026-12-01T09:00:00Z',
        createdAtIso: '2026-12-01T08:01:00Z',
      },
      {
        id: attentionItemId('10000000-0000-4000-8000-000000000003'),
        companyId: COMPANY_B,
        recipientPrincipalId: OPERATOR,
        category: 'digest',
        priority: 'P3',
        status: 'READ',
        title: 'Daily summary',
        decisionRef: null,
        paramsHash: 'c'.repeat(64),
        deadlineIso: null,
        createdAtIso: '2026-12-01T08:02:00Z',
      },
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0]!.hasCriticalP0).toBe(true);
    expect(groups[0]!.highestPriority).toBe('P0');
    expect(groups[0]!.itemCount).toBe(2);
    expect(groups[0]!.distinctApprovalCount).toBe(2);
    expect(groups[0]!.items.map((i) => i.decisionRef)).toEqual(['appr-2', 'appr-1']);
    expect(groups[1]!.distinctApprovalCount).toBe(0);

    expectOpcError(
      () =>
        groupAttentionItemsForDisplay([
          {
            id: attentionItemId('10000000-0000-4000-8000-000000000004'),
            companyId: COMPANY_A,
            recipientPrincipalId: FOUNDER,
            category: 'approval',
            priority: 'P1',
            status: 'OPEN',
            title: '   ',
            decisionRef: null,
            paramsHash: 'd'.repeat(64),
            deadlineIso: null,
            createdAtIso: '2026-12-01T08:00:00Z',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        groupAttentionItemsForDisplay([
          {
            id: attentionItemId('10000000-0000-4000-8000-000000000005'),
            companyId: COMPANY_A,
            recipientPrincipalId: FOUNDER,
            category: 'approval',
            priority: 'P1',
            status: 'OPEN',
            title: 'Valid title',
            decisionRef: null,
            paramsHash: 'd'.repeat(64),
            deadlineIso: '   ',
            createdAtIso: '2026-12-01T08:00:00Z',
          },
        ]),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        groupAttentionItemsForDisplay([
          {
            id: attentionItemId('10000000-0000-4000-8000-000000000006'),
            companyId: COMPANY_A,
            recipientPrincipalId: FOUNDER,
            category: 'approval',
            priority: 'P1',
            status: 'OPEN',
            title: 'Valid title',
            decisionRef: null,
            paramsHash: 'd'.repeat(64),
            deadlineIso: null,
            createdAtIso: '',
          },
        ]),
      'VALIDATION_ERROR',
    );
  });

  it('computes 3-state stop projection accurately', () => {
    expect(
      computeStopProjectionState({
        stopped: false,
        activeLeaseCount: 0,
        inFlightActionCount: 0,
        unknownActionCount: 0,
      }),
    ).toBe('UNKNOWN_OR_PENDING');
    expect(
      computeStopProjectionState({
        stopped: true,
        activeLeaseCount: 1,
        inFlightActionCount: 0,
        unknownActionCount: 0,
      }),
    ).toBe('FENCED_RECONCILING');
    expect(
      computeStopProjectionState({
        stopped: true,
        activeLeaseCount: 0,
        inFlightActionCount: 0,
        unknownActionCount: 1,
      }),
    ).toBe('FENCED_RECONCILING');
    expect(
      computeStopProjectionState({
        stopped: true,
        activeLeaseCount: 0,
        inFlightActionCount: 0,
        unknownActionCount: 0,
      }),
    ).toBe('STOPPED_VERIFIED');
  });

  it('evaluates breakpoint safety and fails closed on replay trace divergences', () => {
    expect(
      evaluateBreakpointSafety({
        point: 'AFTER_CHECKPOINT',
        currentAuthorized: true,
        leaseLive: false,
        openGateway: false,
        unknownEffect: false,
        checkpointVerified: true,
      }),
    ).toEqual({ allowed: true, point: 'AFTER_CHECKPOINT', reasons: [] });

    const unsafe = evaluateBreakpointSafety({
      point: 'BEFORE_ADMISSION',
      currentAuthorized: true,
      leaseLive: true,
      openGateway: true,
      unknownEffect: false,
      checkpointVerified: true,
    });
    expect(unsafe.allowed).toBe(false);
    expect(unsafe.reasons.length).toBeGreaterThanOrEqual(2);

    const expected: ReplayTraceCall[] = [
      {
        tick: 1,
        key: 'k1',
        operation: 'CreateTask',
        target: 'task:1',
        requestHash: 'h1',
        outcome: 'OBSERVED',
      },
      {
        tick: 2,
        key: 'k2',
        operation: 'PrepareAction',
        target: 'action:1',
        requestHash: 'h2',
        outcome: 'UNKNOWN',
      },
    ];
    expect(verifyReplayTraceSequence(expected, expected)).toEqual({
      valid: true,
      diverged: false,
      verifiedCount: 2,
    });

    const hashMismatch = verifyReplayTraceSequence(expected, [
      expected[0]!,
      { ...expected[1]!, requestHash: 'tampered' },
    ]);
    expect(hashMismatch.valid).toBe(false);
    expect(hashMismatch.diverged).toBe(true);
    if (!hashMismatch.valid) {
      expect(hashMismatch.divergenceIndex).toBe(1);
    }

    expect(verifyReplayTraceSequence([], [expected[0]!]).diverged).toBe(true);
    expect(verifyReplayTraceSequence(expected, [expected[0]!]).diverged).toBe(true);
    expect(
      verifyReplayTraceSequence(expected, [expected[0]!, expected[1]!, expected[1]!]).diverged,
    ).toBe(true);
    expect(
      verifyReplayTraceSequence(expected, [
        { ...expected[0]!, tick: 5 },
        { ...expected[1]!, tick: 4 },
      ]).diverged,
    ).toBe(true);

    // Rejects outcome mismatch (OBSERVED vs REJECTED)
    const outcomeMismatch = verifyReplayTraceSequence(expected, [
      { ...expected[0]!, outcome: 'REJECTED' },
      expected[1]!,
    ]);
    expect(outcomeMismatch).toEqual({
      valid: false,
      diverged: true,
      divergenceIndex: 0,
      reason: 'outcome_mismatch',
    });

    // Rejects resultHash mismatch when expected resultHash is set, passes when matching
    const expectedWithResult: ReplayTraceCall[] = [
      { ...expected[0]!, resultHash: 'res-1' },
      { ...expected[1]!, resultHash: 'res-2' },
    ];
    expect(verifyReplayTraceSequence(expectedWithResult, expectedWithResult)).toEqual({
      valid: true,
      diverged: false,
      verifiedCount: 2,
    });
    const resultHashMismatch = verifyReplayTraceSequence(expectedWithResult, [
      { ...expected[0]!, resultHash: 'res-1' },
      { ...expected[1]!, resultHash: 'res-tampered' },
    ]);
    expect(resultHashMismatch).toEqual({
      valid: false,
      diverged: true,
      divergenceIndex: 1,
      reason: 'result_hash_mismatch',
    });
  });

  it('evaluates 7-guard + 6-feed recovery readiness and artifact GC safety', () => {
    const allFeeds = Object.fromEntries(
      DR_RECONCILIATION_FEEDS.map((f) => [f, { reconciled: true }]),
    ) as Record<DrReconciliationFeed, { reconciled: boolean }>;

    const ready = evaluateRecoveryReadiness({
      backupRecoveryEpoch: 1,
      priorRecoveryEpoch: 2,
      externalAnchorEpoch: 2,
      newRecoveryEpoch: 3,
      guards: {
        oldSiteFenced: true,
        externalAnchorCurrent: true,
        objectsVerified: true,
        currentPolicyVerified: true,
        occupancyReconciled: true,
        unknownIsolated: true,
        approved: true,
      },
      feeds: allFeeds,
    });
    expect(ready).toEqual({
      verdict: 'REARM_CANDIDATE',
      blockingReasons: [],
      newRecoveryEpoch: 3,
    });

    const { responsibilities: _omitted, ...missingOneFeed } = allFeeds;
    const blockedFeed = evaluateRecoveryReadiness({
      backupRecoveryEpoch: 1,
      priorRecoveryEpoch: 2,
      externalAnchorEpoch: 2,
      newRecoveryEpoch: 3,
      guards: {
        oldSiteFenced: true,
        externalAnchorCurrent: true,
        objectsVerified: true,
        currentPolicyVerified: true,
        occupancyReconciled: true,
        unknownIsolated: false,
        approved: true,
      },
      feeds: missingOneFeed,
    });
    expect(blockedFeed.verdict).toBe('KEEP_STOPPED');
    expect(blockedFeed.blockingReasons.length).toBeGreaterThanOrEqual(2);

    expectOpcError(
      () =>
        evaluateRecoveryReadiness({
          backupRecoveryEpoch: 2,
          priorRecoveryEpoch: 2,
          externalAnchorEpoch: 2,
          newRecoveryEpoch: 2,
          guards: {
            oldSiteFenced: true,
            externalAnchorCurrent: true,
            objectsVerified: true,
            currentPolicyVerified: true,
            occupancyReconciled: true,
            unknownIsolated: true,
            approved: true,
          },
          feeds: allFeeds,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateRecoveryReadiness({
          backupRecoveryEpoch: 1,
          priorRecoveryEpoch: 2,
          externalAnchorEpoch: 5,
          newRecoveryEpoch: 3, // > max(1, 2) = 2, yet < externalAnchorEpoch (5)!
          guards: {
            oldSiteFenced: true,
            externalAnchorCurrent: true,
            objectsVerified: true,
            currentPolicyVerified: true,
            occupancyReconciled: true,
            unknownIsolated: true,
            approved: true,
          },
          feeds: allFeeds,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateRecoveryReadiness({
          backupRecoveryEpoch: 1,
          priorRecoveryEpoch: 2,
          externalAnchorEpoch: 2,
          newRecoveryEpoch: 3,
          guards: null as unknown as Parameters<typeof evaluateRecoveryReadiness>[0]['guards'],
          feeds: allFeeds,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        evaluateRecoveryReadiness({
          backupRecoveryEpoch: 1,
          priorRecoveryEpoch: 2,
          externalAnchorEpoch: 2,
          newRecoveryEpoch: 3,
          guards: {
            oldSiteFenced: true,
            externalAnchorCurrent: true,
            objectsVerified: true,
            currentPolicyVerified: true,
            occupancyReconciled: true,
            unknownIsolated: true,
            approved: true,
          },
          feeds: [] as unknown as Parameters<typeof evaluateRecoveryReadiness>[0]['feeds'],
        }),
      'VALIDATION_ERROR',
    );

    expect(
      evaluateArtifactGcCandidate({
        artifactId: 'art-1',
        generationMatch: true,
        policyAllowed: true,
        refCount: 0,
        refCountScanned: 4096,
        held: false,
        backupDependency: false,
        deleteIdentityFenced: true,
      }),
    ).toEqual({ decision: 'DELETE_CANDIDATE', blockingReasons: [] });

    expectOpcError(
      () =>
        evaluateArtifactGcCandidate({
          artifactId: '   ',
          generationMatch: true,
          policyAllowed: true,
          refCount: 0,
          refCountScanned: 0,
          held: false,
          backupDependency: false,
          deleteIdentityFenced: true,
        }),
      'VALIDATION_ERROR',
    );

    const gcBlocked = evaluateArtifactGcCandidate({
      generationMatch: false,
      policyAllowed: false,
      refCount: 1,
      refCountScanned: 4097,
      held: true,
      backupDependency: true,
      deleteIdentityFenced: false,
    });
    expect(gcBlocked.decision).toBe('BLOCKED');
    expect(gcBlocked.blockingReasons).toEqual([
      'generation_mismatch',
      'gc_policy_disallowed',
      'live_references_exist',
      'ref_scan_limit_exceeded',
      'legal_or_operational_hold_active',
      'backup_snapshot_dependency',
      'delete_identity_not_fenced',
    ]);
  });
});
