import { OpcError, type OpcErrorCode, type PrincipalId } from '@opc/shared';
import { type AgentLifecycle } from './quota.js';
import { assertTransition, buildTransitionMap, type TransitionMap } from './state-machines.js';

export const ORG_STATUSES = Object.freeze(['ACTIVE', 'SUSPENDED', 'RETIRED'] as const);

export type OrgStatus = (typeof ORG_STATUSES)[number];

export const TASK_PROTOCOL_MESSAGE_TYPES = Object.freeze([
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
] as const);

export type TaskProtocolMessageType = (typeof TASK_PROTOCOL_MESSAGE_TYPES)[number];

export const MAILBOX_RECEIPT_STATUSES = Object.freeze([
  'PENDING',
  'ACKNOWLEDGED',
  'PROCESSED',
  'REJECTED',
  'EXPIRED',
] as const);

export type MailboxReceiptStatus = (typeof MAILBOX_RECEIPT_STATUSES)[number];

export const HANDOFF_STATUSES = Object.freeze([
  'PROPOSED',
  'ACCEPTED',
  'TRANSFERRED',
  'REJECTED',
  'EXPIRED',
] as const);

export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export const CONSUMER_SUBSCRIPTION_STATUSES = Object.freeze([
  'ACTIVE',
  'DETACHED',
  'SATISFIED',
] as const);

export type ConsumerSubscriptionStatus = (typeof CONSUMER_SUBSCRIPTION_STATUSES)[number];

export const GOAL_VERSION_STATUSES = Object.freeze([
  'DRAFT',
  'REVIEWING',
  'APPROVED',
  'REJECTED',
  'SUPERSEDED',
] as const);

export type GoalVersionStatus = (typeof GOAL_VERSION_STATUSES)[number];

export const PLAN_VERSION_STATUSES = Object.freeze([
  'DRAFT',
  'VALIDATED',
  'ACTIVE',
  'REJECTED',
  'SUPERSEDED',
] as const);

export type PlanVersionStatus = (typeof PLAN_VERSION_STATUSES)[number];

export const BLUEPRINT_STATUSES = Object.freeze([
  'DRAFT',
  'REVIEWING',
  'APPROVED',
  'REJECTED',
  'DEPRECATED',
] as const);

export type BlueprintStatus = (typeof BLUEPRINT_STATUSES)[number];

export const MANIFEST_STATUSES = Object.freeze([
  'COMPILED',
  'EVALUATING',
  'TRIAL',
  'ACTIVE',
  'DEPRECATED',
  'RETIRED',
  'REJECTED',
  'REVOKED',
] as const);

export type ManifestStatus = (typeof MANIFEST_STATUSES)[number];

export const ORG_STATUS_TRANSITIONS: TransitionMap<OrgStatus> = buildTransitionMap<OrgStatus>({
  ACTIVE: ['SUSPENDED'],
  SUSPENDED: ['ACTIVE', 'RETIRED'],
  RETIRED: [],
});

export const MAILBOX_RECEIPT_TRANSITIONS: TransitionMap<MailboxReceiptStatus> =
  buildTransitionMap<MailboxReceiptStatus>({
    PENDING: ['ACKNOWLEDGED', 'PROCESSED', 'REJECTED', 'EXPIRED'],
    ACKNOWLEDGED: ['PROCESSED', 'REJECTED', 'EXPIRED'],
    PROCESSED: [],
    REJECTED: [],
    EXPIRED: [],
  });

export const HANDOFF_TRANSITIONS: TransitionMap<HandoffStatus> =
  buildTransitionMap<HandoffStatus>({
    PROPOSED: ['ACCEPTED', 'REJECTED', 'EXPIRED'],
    ACCEPTED: ['TRANSFERRED', 'REJECTED', 'EXPIRED'],
    TRANSFERRED: [],
    REJECTED: [],
    EXPIRED: [],
  });

export const CONSUMER_SUBSCRIPTION_TRANSITIONS: TransitionMap<ConsumerSubscriptionStatus> =
  buildTransitionMap<ConsumerSubscriptionStatus>({
    ACTIVE: ['DETACHED', 'SATISFIED'],
    DETACHED: [],
    SATISFIED: [],
  });

export const GOAL_VERSION_TRANSITIONS: TransitionMap<GoalVersionStatus> =
  buildTransitionMap<GoalVersionStatus>({
    DRAFT: ['REVIEWING'],
    REVIEWING: ['APPROVED', 'REJECTED'],
    APPROVED: ['SUPERSEDED'],
    REJECTED: [],
    SUPERSEDED: [],
  });

export const PLAN_VERSION_TRANSITIONS: TransitionMap<PlanVersionStatus> =
  buildTransitionMap<PlanVersionStatus>({
    DRAFT: ['VALIDATED', 'REJECTED'],
    VALIDATED: ['ACTIVE', 'REJECTED'],
    ACTIVE: ['SUPERSEDED'],
    REJECTED: [],
    SUPERSEDED: [],
  });

export const BLUEPRINT_TRANSITIONS: TransitionMap<BlueprintStatus> =
  buildTransitionMap<BlueprintStatus>({
    DRAFT: ['REVIEWING'],
    REVIEWING: ['APPROVED', 'REJECTED'],
    APPROVED: ['DEPRECATED'],
    REJECTED: [],
    DEPRECATED: [],
  });

export const MANIFEST_TRANSITIONS: TransitionMap<ManifestStatus> =
  buildTransitionMap<ManifestStatus>({
    COMPILED: ['EVALUATING', 'REVOKED'],
    EVALUATING: ['TRIAL', 'REJECTED', 'REVOKED'],
    TRIAL: ['ACTIVE', 'REJECTED', 'REVOKED'],
    ACTIVE: ['DEPRECATED', 'REVOKED'],
    DEPRECATED: ['RETIRED', 'REVOKED'],
    RETIRED: [],
    REJECTED: [],
    REVOKED: [],
  });

export const AGENT_LIFECYCLE_TRANSITIONS: TransitionMap<AgentLifecycle> =
  buildTransitionMap<AgentLifecycle>({
    CREATED: ['ACTIVE', 'RETIRED'],
    ACTIVE: ['SUSPENDED', 'QUARANTINED'],
    SUSPENDED: ['ACTIVE', 'QUARANTINED', 'RETIRED'],
    QUARANTINED: ['SUSPENDED'],
    RETIRED: [],
  });

/**
 * Validates an `OrgStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertOrgStatusTransition(from: OrgStatus, to: OrgStatus): void {
  assertTransition('OrgStatus', ORG_STATUS_TRANSITIONS, from, to);
}

/**
 * Validates a `MailboxReceiptStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertMailboxReceiptTransition(
  from: MailboxReceiptStatus,
  to: MailboxReceiptStatus,
): void {
  assertTransition('MailboxReceiptStatus', MAILBOX_RECEIPT_TRANSITIONS, from, to);
}

/**
 * Validates a `HandoffStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertHandoffTransition(from: HandoffStatus, to: HandoffStatus): void {
  assertTransition('HandoffStatus', HANDOFF_TRANSITIONS, from, to);
}

/**
 * Validates a `ConsumerSubscriptionStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertConsumerSubscriptionTransition(
  from: ConsumerSubscriptionStatus,
  to: ConsumerSubscriptionStatus,
): void {
  assertTransition('ConsumerSubscriptionStatus', CONSUMER_SUBSCRIPTION_TRANSITIONS, from, to);
}

/**
 * Validates a `GoalVersionStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertGoalVersionTransition(
  from: GoalVersionStatus,
  to: GoalVersionStatus,
): void {
  assertTransition('GoalVersionStatus', GOAL_VERSION_TRANSITIONS, from, to);
}

/**
 * Validates a `PlanVersionStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertPlanVersionTransition(
  from: PlanVersionStatus,
  to: PlanVersionStatus,
): void {
  assertTransition('PlanVersionStatus', PLAN_VERSION_TRANSITIONS, from, to);
}

/**
 * Validates a `BlueprintStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertBlueprintTransition(from: BlueprintStatus, to: BlueprintStatus): void {
  assertTransition('BlueprintStatus', BLUEPRINT_TRANSITIONS, from, to);
}

/**
 * Validates a `ManifestStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertManifestTransition(from: ManifestStatus, to: ManifestStatus): void {
  assertTransition('ManifestStatus', MANIFEST_TRANSITIONS, from, to);
}

/**
 * Validates an `AgentLifecycle` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertAgentLifecycleTransition(from: AgentLifecycle, to: AgentLifecycle): void {
  assertTransition('AgentLifecycle', AGENT_LIFECYCLE_TRANSITIONS, from, to);
}

export const PROTECTED_EVOLUTION_DOMAINS = Object.freeze([
  'kernel',
  'authz_policy',
  'budget_ledger',
  'verifier_rubric',
  'holdout_dataset',
  'stop_recovery',
  'evolution_firewall',
] as const);

export type ProtectedEvolutionDomain = (typeof PROTECTED_EVOLUTION_DOMAINS)[number];

const PROTECTED_EVOLUTION_DOMAIN_SET: ReadonlySet<string> = new Set(PROTECTED_EVOLUTION_DOMAINS);

const PROTOTYPE_DOMAIN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

/**
 * Input context for pure Evolution Firewall and 3-domain Separation of Duties evaluation.
 */
export interface EvolutionFirewallInput {
  readonly touchedDomains: readonly string[];
  readonly touchesProtectedFlag?: boolean;
  readonly authorPrincipalId?: PrincipalId;
  readonly reviewerPrincipalId?: PrincipalId;
  readonly compilerPrincipalId?: PrincipalId;
  readonly evaluatorPrincipalId?: PrincipalId;
  readonly releaseApproverPrincipalId?: PrincipalId;
}

export type EvolutionFirewallDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: Extract<OpcErrorCode, 'FORBIDDEN' | 'SEPARATION_OF_DUTIES_VIOLATION'>;
      readonly reason: string;
      readonly violatedDomains?: readonly string[];
    };

function findProtectedDomainViolations(touchedDomains: readonly string[]): string[] {
  const violated: string[] = [];
  for (const rawDomain of touchedDomains) {
    if (typeof rawDomain !== 'string') {
      violated.push('<invalid>');
      continue;
    }
    const trimmed = rawDomain.trim();
    const normalized = trimmed.toLowerCase();
    if (normalized.length === 0 || PROTOTYPE_DOMAIN_KEYS.has(normalized)) {
      violated.push(trimmed.length > 0 ? trimmed : '<blank>');
      continue;
    }
    const normalizedHyphens = normalized.replaceAll('-', '_');
    const hitsProtected =
      PROTECTED_EVOLUTION_DOMAIN_SET.has(normalized) ||
      PROTECTED_EVOLUTION_DOMAIN_SET.has(normalizedHyphens) ||
      normalized
        .split(/[/\\:.]+/)
        .some(
          (segment) =>
            PROTECTED_EVOLUTION_DOMAIN_SET.has(segment) ||
            PROTECTED_EVOLUTION_DOMAIN_SET.has(segment.replaceAll('-', '_')),
        );
    if (hitsProtected) {
      violated.push(trimmed);
    }
  }
  return violated;
}

function denySod(reason: string): EvolutionFirewallDecision {
  return {
    allowed: false,
    code: 'SEPARATION_OF_DUTIES_VIOLATION',
    reason,
  };
}

/**
 * Evaluates Evolution Firewall protected-domain boundaries and 3-domain Separation of Duties.
 * Fails closed on any protected-domain intersection, invalid domain token, or principal collusion.
 */
export function evaluateEvolutionFirewall(
  input: EvolutionFirewallInput,
): EvolutionFirewallDecision {
  if (input.touchesProtectedFlag === true) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'Evolution target explicitly flagged as touching a protected domain',
    };
  }

  if (!Array.isArray(input.touchedDomains) || input.touchedDomains.length === 0) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason: 'touchedDomains must declare at least one domain',
    };
  }

  const violatedDomains = findProtectedDomainViolations(input.touchedDomains);
  if (violatedDomains.length > 0) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason: `Evolution Firewall blocks modification of protected domains: ${violatedDomains.join(', ')}`,
      violatedDomains,
    };
  }

  const hasGatePrincipal =
    input.reviewerPrincipalId !== undefined ||
    input.evaluatorPrincipalId !== undefined ||
    input.releaseApproverPrincipalId !== undefined;

  if (hasGatePrincipal && !input.authorPrincipalId) {
    return denySod(
      'authorPrincipalId is required when evaluating reviewer, evaluator, or release approver Separation of Duties',
    );
  }

  if (
    input.reviewerPrincipalId !== undefined &&
    input.reviewerPrincipalId === input.authorPrincipalId
  ) {
    return denySod('Blueprint reviewerPrincipalId must differ from authorPrincipalId');
  }

  if (input.evaluatorPrincipalId !== undefined) {
    if (input.evaluatorPrincipalId === input.authorPrincipalId) {
      return denySod('Manifest evaluatorPrincipalId must differ from authorPrincipalId');
    }
    if (!input.compilerPrincipalId) {
      return denySod(
        'Manifest compilerPrincipalId is required when evaluating evaluator Separation of Duties',
      );
    }
    if (input.evaluatorPrincipalId === input.compilerPrincipalId) {
      return denySod('Manifest evaluatorPrincipalId must differ from compilerPrincipalId');
    }
  }

  if (input.releaseApproverPrincipalId !== undefined) {
    if (input.releaseApproverPrincipalId === input.authorPrincipalId) {
      return denySod('Manifest releaseApproverPrincipalId must differ from authorPrincipalId');
    }
    if (!input.compilerPrincipalId) {
      return denySod(
        'Manifest compilerPrincipalId is required when evaluating release approval Separation of Duties',
      );
    }
    if (input.releaseApproverPrincipalId === input.compilerPrincipalId) {
      return denySod('Manifest releaseApproverPrincipalId must differ from compilerPrincipalId');
    }
    if (input.evaluatorPrincipalId === undefined) {
      return denySod('Manifest evaluatorPrincipalId is required before release approval');
    }
    if (input.releaseApproverPrincipalId === input.evaluatorPrincipalId) {
      return denySod('Manifest releaseApproverPrincipalId must differ from evaluatorPrincipalId');
    }
  }

  return { allowed: true };
}

export const RETIREMENT_BLOCKER_CATEGORIES = Object.freeze([
  'activeConsumers',
  'unresolvedEffects',
  'openObligations',
  'unreleasedResources',
  'unsettledCosts',
  'untransferredResponsibilities',
  'unknownDependencies',
] as const);

export type RetirementBlockerCategory = (typeof RETIREMENT_BLOCKER_CATEGORIES)[number];

export type RetirementBlockerCounts = Readonly<Record<RetirementBlockerCategory, number>>;

export interface RetirementReadinessResult {
  readonly ready: boolean;
  readonly blockingCategories: readonly RetirementBlockerCategory[];
  readonly totalBlockers: number;
  readonly counts: RetirementBlockerCounts;
}

/**
 * Evaluates all 7 safe-retirement blocker categories deterministically.
 * An agent is ready for `RETIRED` transition only when every category count is `0`.
 */
export function evaluateRetirementReadiness(
  blockers: RetirementBlockerCounts,
): RetirementReadinessResult {
  const blockingCategories: RetirementBlockerCategory[] = [];
  const normalizedCounts: Record<RetirementBlockerCategory, number> = {
    activeConsumers: 0,
    unresolvedEffects: 0,
    openObligations: 0,
    unreleasedResources: 0,
    unsettledCosts: 0,
    untransferredResponsibilities: 0,
    unknownDependencies: 0,
  };
  let totalBlockers = 0;

  for (const category of RETIREMENT_BLOCKER_CATEGORIES) {
    const count = blockers[category];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Retirement blocker count for ${category} must be a non-negative integer`,
        { category, count },
      );
    }
    normalizedCounts[category] = count;
    if (count > 0) {
      blockingCategories.push(category);
      totalBlockers += count;
    }
  }

  return {
    ready: blockingCategories.length === 0,
    blockingCategories,
    totalBlockers,
    counts: normalizedCounts,
  };
}
