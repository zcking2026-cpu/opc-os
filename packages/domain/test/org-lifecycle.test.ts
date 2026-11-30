import { describe, expect, it } from 'vitest';
import { OpcError, principalId } from '@opc/shared';
import { AGENT_LIFECYCLES, type AgentLifecycle } from '../src/quota.js';
import {
  BLUEPRINT_STATUSES,
  CONSUMER_SUBSCRIPTION_STATUSES,
  GOAL_VERSION_STATUSES,
  HANDOFF_STATUSES,
  MAILBOX_RECEIPT_STATUSES,
  MANIFEST_STATUSES,
  ORG_STATUSES,
  PLAN_VERSION_STATUSES,
  PROTECTED_EVOLUTION_DOMAINS,
  RETIREMENT_BLOCKER_CATEGORIES,
  TASK_PROTOCOL_MESSAGE_TYPES,
  assertAgentLifecycleTransition,
  assertBlueprintTransition,
  assertConsumerSubscriptionTransition,
  assertGoalVersionTransition,
  assertHandoffTransition,
  assertMailboxReceiptTransition,
  assertManifestTransition,
  assertOrgStatusTransition,
  assertPlanVersionTransition,
  evaluateEvolutionFirewall,
  evaluateRetirementReadiness,
  type BlueprintStatus,
  type ConsumerSubscriptionStatus,
  type GoalVersionStatus,
  type HandoffStatus,
  type MailboxReceiptStatus,
  type ManifestStatus,
  type OrgStatus,
  type PlanVersionStatus,
  type RetirementBlockerCounts,
} from '../src/org-lifecycle.js';

const AUTHOR = principalId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const REVIEWER = principalId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
const COMPILER = principalId('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
const EVALUATOR = principalId('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
const APPROVER = principalId('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee');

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
  allowedPairs: ReadonlyMap<S, readonly S[]>,
  guard: (from: S, to: S) => void,
): void {
  for (const from of states) {
    const allowedTargets = new Set(allowedPairs.get(from) ?? []);
    for (const to of states) {
      if (allowedTargets.has(to)) {
        expect(() => guard(from, to)).not.toThrow();
      } else {
        expectOpcError(() => guard(from, to), 'INVALID_STATE_TRANSITION');
      }
    }
  }
}

describe('Frozen M2 protocol & status enums', () => {
  it('defines the exact 11 TASK_PROTOCOL_MESSAGE_TYPES', () => {
    expect(TASK_PROTOCOL_MESSAGE_TYPES).toEqual([
      'DELEGATE',
      'TRANSFER',
      'REQUEST',
      'ESCALATE',
      'RESOURCE',
      'RECRUIT',
      'APPROVAL',
      'PROPOSAL',
      'RESULT',
      'EVENT',
      'CANCEL',
    ]);
    expect(TASK_PROTOCOL_MESSAGE_TYPES).toHaveLength(11);
    expect(Object.isFrozen(TASK_PROTOCOL_MESSAGE_TYPES)).toBe(true);
  });
});

describe('M2 lifecycle state machines', () => {
  it('enforces OrgStatus transitions and RETIRED terminal irreversibility', () => {
    const matrix = new Map<OrgStatus, readonly OrgStatus[]>([
      ['ACTIVE', ['SUSPENDED']],
      ['SUSPENDED', ['ACTIVE', 'RETIRED']],
      ['RETIRED', []],
    ]);
    assertExactTransitionMatrix(ORG_STATUSES, matrix, assertOrgStatusTransition);
  });

  it('enforces MailboxReceiptStatus transitions and ensures ACKNOWLEDGED != PROCESSED', () => {
    const matrix = new Map<MailboxReceiptStatus, readonly MailboxReceiptStatus[]>([
      ['PENDING', ['ACKNOWLEDGED', 'PROCESSED', 'REJECTED', 'EXPIRED']],
      ['ACKNOWLEDGED', ['PROCESSED', 'REJECTED', 'EXPIRED']],
      ['PROCESSED', []],
      ['REJECTED', []],
      ['EXPIRED', []],
    ]);
    assertExactTransitionMatrix(
      MAILBOX_RECEIPT_STATUSES,
      matrix,
      assertMailboxReceiptTransition,
    );
  });

  it('enforces HandoffStatus transitions', () => {
    const matrix = new Map<HandoffStatus, readonly HandoffStatus[]>([
      ['PROPOSED', ['ACCEPTED', 'REJECTED', 'EXPIRED']],
      ['ACCEPTED', ['TRANSFERRED', 'REJECTED', 'EXPIRED']],
      ['TRANSFERRED', []],
      ['REJECTED', []],
      ['EXPIRED', []],
    ]);
    assertExactTransitionMatrix(HANDOFF_STATUSES, matrix, assertHandoffTransition);
  });

  it('enforces ConsumerSubscriptionStatus transitions', () => {
    const matrix = new Map<ConsumerSubscriptionStatus, readonly ConsumerSubscriptionStatus[]>([
      ['ACTIVE', ['DETACHED', 'SATISFIED']],
      ['DETACHED', []],
      ['SATISFIED', []],
    ]);
    assertExactTransitionMatrix(
      CONSUMER_SUBSCRIPTION_STATUSES,
      matrix,
      assertConsumerSubscriptionTransition,
    );
  });

  it('enforces GoalVersionStatus transitions', () => {
    const matrix = new Map<GoalVersionStatus, readonly GoalVersionStatus[]>([
      ['DRAFT', ['REVIEWING']],
      ['REVIEWING', ['APPROVED', 'REJECTED']],
      ['APPROVED', ['SUPERSEDED']],
      ['REJECTED', []],
      ['SUPERSEDED', []],
    ]);
    assertExactTransitionMatrix(GOAL_VERSION_STATUSES, matrix, assertGoalVersionTransition);
  });

  it('enforces PlanVersionStatus transitions', () => {
    const matrix = new Map<PlanVersionStatus, readonly PlanVersionStatus[]>([
      ['DRAFT', ['VALIDATED', 'REJECTED']],
      ['VALIDATED', ['ACTIVE', 'REJECTED']],
      ['ACTIVE', ['SUPERSEDED']],
      ['REJECTED', []],
      ['SUPERSEDED', []],
    ]);
    assertExactTransitionMatrix(PLAN_VERSION_STATUSES, matrix, assertPlanVersionTransition);
  });

  it('enforces BlueprintStatus transitions', () => {
    const matrix = new Map<BlueprintStatus, readonly BlueprintStatus[]>([
      ['DRAFT', ['REVIEWING']],
      ['REVIEWING', ['APPROVED', 'REJECTED']],
      ['APPROVED', ['DEPRECATED']],
      ['REJECTED', []],
      ['DEPRECATED', []],
    ]);
    assertExactTransitionMatrix(BLUEPRINT_STATUSES, matrix, assertBlueprintTransition);
  });

  it('enforces ManifestStatus transitions including emergency REVOKED', () => {
    const matrix = new Map<ManifestStatus, readonly ManifestStatus[]>([
      ['COMPILED', ['EVALUATING', 'REVOKED']],
      ['EVALUATING', ['TRIAL', 'REJECTED', 'REVOKED']],
      ['TRIAL', ['ACTIVE', 'REJECTED', 'REVOKED']],
      ['ACTIVE', ['DEPRECATED', 'REVOKED']],
      ['DEPRECATED', ['RETIRED', 'REVOKED']],
      ['RETIRED', []],
      ['REJECTED', []],
      ['REVOKED', []],
    ]);
    assertExactTransitionMatrix(MANIFEST_STATUSES, matrix, assertManifestTransition);
  });

  it('enforces AgentLifecycle transitions and RETIRED terminal irreversibility', () => {
    const matrix = new Map<AgentLifecycle, readonly AgentLifecycle[]>([
      ['CREATED', ['ACTIVE', 'RETIRED']],
      ['ACTIVE', ['SUSPENDED', 'QUARANTINED']],
      ['SUSPENDED', ['ACTIVE', 'QUARANTINED', 'RETIRED']],
      ['QUARANTINED', ['SUSPENDED']],
      ['RETIRED', []],
    ]);
    assertExactTransitionMatrix(AGENT_LIFECYCLES, matrix, assertAgentLifecycleTransition);
  });
});

describe('Evolution Firewall & 3-domain Separation of Duties', () => {
  it('rejects every protected domain (including case/whitespace/path variants and explicit flag)', () => {
    expect(PROTECTED_EVOLUTION_DOMAINS).toEqual([
      'kernel',
      'authz_policy',
      'budget_ledger',
      'verifier_rubric',
      'holdout_dataset',
      'stop_recovery',
      'evolution_firewall',
    ]);

    for (const protectedDomain of PROTECTED_EVOLUTION_DOMAINS) {
      const exact = evaluateEvolutionFirewall({
        touchedDomains: [protectedDomain],
        authorPrincipalId: AUTHOR,
      });
      expect(exact.allowed).toBe(false);
      if (!exact.allowed) {
        expect(exact.code).toBe('FORBIDDEN');
      }

      const paddedUpper = evaluateEvolutionFirewall({
        touchedDomains: ['agent_blueprint', `  ${protectedDomain.toUpperCase()}  `],
        authorPrincipalId: AUTHOR,
      });
      expect(paddedUpper.allowed).toBe(false);
      if (!paddedUpper.allowed) {
        expect(paddedUpper.code).toBe('FORBIDDEN');
      }
    }

    const flagged = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint'],
      touchesProtectedFlag: true,
      authorPrincipalId: AUTHOR,
    });
    expect(flagged.allowed).toBe(false);
    if (!flagged.allowed) {
      expect(flagged.code).toBe('FORBIDDEN');
    }

    const blankDomain = evaluateEvolutionFirewall({
      touchedDomains: ['   '],
      authorPrincipalId: AUTHOR,
    });
    expect(blankDomain.allowed).toBe(false);
    if (!blankDomain.allowed) {
      expect(blankDomain.code).toBe('FORBIDDEN');
    }

    const protoKey = evaluateEvolutionFirewall({
      touchedDomains: ['constructor'],
      authorPrincipalId: AUTHOR,
    });
    expect(protoKey.allowed).toBe(false);
    if (!protoKey.allowed) {
      expect(protoKey.code).toBe('FORBIDDEN');
    }

    const emptyDomains = evaluateEvolutionFirewall({
      touchedDomains: [],
      authorPrincipalId: AUTHOR,
    });
    expect(emptyDomains.allowed).toBe(false);
    if (!emptyDomains.allowed) {
      expect(emptyDomains.code).toBe('FORBIDDEN');
    }

    for (const hyphenated of [
      'evolution-firewall',
      'authz-policy',
      'budget-ledger',
      'packages/stop-recovery/index.ts',
    ]) {
      const hyphenDecision = evaluateEvolutionFirewall({
        touchedDomains: [hyphenated],
        authorPrincipalId: AUTHOR,
      });
      expect(hyphenDecision.allowed).toBe(false);
      if (!hyphenDecision.allowed) {
        expect(hyphenDecision.code).toBe('FORBIDDEN');
        expect(hyphenDecision.violatedDomains).toEqual([hyphenated]);
      }
    }

    const benignHyphenated = evaluateEvolutionFirewall({
      touchedDomains: ['media-ops'],
      authorPrincipalId: AUTHOR,
    });
    expect(benignHyphenated).toEqual({ allowed: true });
  });

  it('rejects self-review, self-eval, self-approve, and omitted compilerPrincipalId SoD gaps while passing distinct principals', () => {
    const valid = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint', 'media_ops'],
      authorPrincipalId: AUTHOR,
      reviewerPrincipalId: REVIEWER,
      compilerPrincipalId: COMPILER,
      evaluatorPrincipalId: EVALUATOR,
      releaseApproverPrincipalId: APPROVER,
    });
    expect(valid).toEqual({ allowed: true });

    const selfReview = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint'],
      authorPrincipalId: AUTHOR,
      reviewerPrincipalId: AUTHOR,
    });
    expect(selfReview.allowed).toBe(false);
    if (!selfReview.allowed) {
      expect(selfReview.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }

    const selfEvalAuthor = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint'],
      authorPrincipalId: AUTHOR,
      compilerPrincipalId: COMPILER,
      evaluatorPrincipalId: AUTHOR,
    });
    expect(selfEvalAuthor.allowed).toBe(false);
    if (!selfEvalAuthor.allowed) {
      expect(selfEvalAuthor.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }

    const selfEvalCompiler = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint'],
      authorPrincipalId: AUTHOR,
      compilerPrincipalId: COMPILER,
      evaluatorPrincipalId: COMPILER,
    });
    expect(selfEvalCompiler.allowed).toBe(false);
    if (!selfEvalCompiler.allowed) {
      expect(selfEvalCompiler.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }

    for (const collidingApprover of [AUTHOR, COMPILER, EVALUATOR]) {
      const selfApprove = evaluateEvolutionFirewall({
        touchedDomains: ['agent_blueprint'],
        authorPrincipalId: AUTHOR,
        compilerPrincipalId: COMPILER,
        evaluatorPrincipalId: EVALUATOR,
        releaseApproverPrincipalId: collidingApprover,
      });
      expect(selfApprove.allowed).toBe(false);
      if (!selfApprove.allowed) {
        expect(selfApprove.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }
    }

    const missingCompilerAtEval = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint'],
      authorPrincipalId: AUTHOR,
      evaluatorPrincipalId: EVALUATOR,
    });
    expect(missingCompilerAtEval.allowed).toBe(false);
    if (!missingCompilerAtEval.allowed) {
      expect(missingCompilerAtEval.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }

    const missingCompilerAtApprove = evaluateEvolutionFirewall({
      touchedDomains: ['agent_blueprint'],
      authorPrincipalId: AUTHOR,
      evaluatorPrincipalId: EVALUATOR,
      releaseApproverPrincipalId: APPROVER,
    });
    expect(missingCompilerAtApprove.allowed).toBe(false);
    if (!missingCompilerAtApprove.allowed) {
      expect(missingCompilerAtApprove.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }
  });
});

describe('evaluateRetirementReadiness', () => {
  const zeroCounts: RetirementBlockerCounts = {
    activeConsumers: 0,
    unresolvedEffects: 0,
    openObligations: 0,
    unreleasedResources: 0,
    unsettledCosts: 0,
    untransferredResponsibilities: 0,
    unknownDependencies: 0,
  };

  it('returns ready: true only when all 7 blocker categories are 0', () => {
    expect(RETIREMENT_BLOCKER_CATEGORIES).toHaveLength(7);
    const res = evaluateRetirementReadiness(zeroCounts);
    expect(res).toEqual({
      ready: true,
      blockingCategories: [],
      totalBlockers: 0,
      counts: zeroCounts,
    });
  });

  it('returns ready: false whenever any individual or combination of the 7 categories > 0', () => {
    for (const category of RETIREMENT_BLOCKER_CATEGORIES) {
      const res = evaluateRetirementReadiness({
        ...zeroCounts,
        [category]: 2,
      });
      expect(res.ready).toBe(false);
      expect(res.blockingCategories).toEqual([category]);
      expect(res.totalBlockers).toBe(2);
    }

    const multi = evaluateRetirementReadiness({
      ...zeroCounts,
      activeConsumers: 1,
      unresolvedEffects: 3,
      unsettledCosts: 4,
    });
    expect(multi.ready).toBe(false);
    expect(multi.blockingCategories).toEqual([
      'activeConsumers',
      'unresolvedEffects',
      'unsettledCosts',
    ]);
    expect(multi.totalBlockers).toBe(8);
  });

  it('rejects negative, NaN, or non-integer counts with VALIDATION_ERROR', () => {
    expectOpcError(
      () => evaluateRetirementReadiness({ ...zeroCounts, openObligations: -1 }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateRetirementReadiness({ ...zeroCounts, activeConsumers: 1.5 }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () => evaluateRetirementReadiness({ ...zeroCounts, unknownDependencies: Number.NaN }),
      'VALIDATION_ERROR',
    );
  });
});
