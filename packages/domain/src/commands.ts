/**
 * Canonical actor classifications recognized by the OPC OS authorization model.
 */
export const ACTOR_KINDS = ['human', 'agent', 'service'] as const;

export type ActorKind = (typeof ACTOR_KINDS)[number];

/**
 * Converged 18-command core catalog for OPC OS v4.0.
 */
export const CORE_COMMAND_NAMES = [
  'BootstrapCompany',
  'SetQuotaPolicy',
  'StopCompany',
  'RearmCompany',
  'CreateTask',
  'TransitionTask',
  'ClaimStep',
  'SubmitStepOutcome',
  'VerifyStep',
  'PrepareAction',
  'ApproveAction',
  'CommitAction',
  'ReconcileFact',
  'SettleUsage',
  'RouteOrgRequest',
  'ManageAgentLifecycle',
  'PublishCapability',
  'QueryAuthorizedView',
] as const;

export type CoreCommandName = (typeof CORE_COMMAND_NAMES)[number];

export type SeparationRule = 'none' | 'not_requester' | 'not_producer';

/**
 * Declarative authorization and lifecycle policy specification for a core command.
 */
export interface CommandPolicySpec {
  readonly name: CoreCommandName;
  readonly mutating: boolean;
  readonly permission: string;
  readonly allowedActorKinds: readonly ActorKind[];
  readonly separation: SeparationRule;
  readonly allowWhenCompanyStopped: boolean;
  readonly allowAfterExecutionRevoked: boolean;
  readonly requiresActiveLease: boolean;
}

type PolicyDefaults = Omit<CommandPolicySpec, 'name' | 'permission' | 'allowedActorKinds'>;

const MUTATING_DEFAULTS: PolicyDefaults = {
  mutating: true,
  separation: 'none',
  allowWhenCompanyStopped: false,
  allowAfterExecutionRevoked: false,
  requiresActiveLease: false,
};

function definePolicy<TName extends CoreCommandName>(
  name: TName,
  permission: string,
  allowedActorKinds: readonly ActorKind[],
  overrides: Partial<PolicyDefaults> = {},
): CommandPolicySpec & { readonly name: TName } {
  return Object.freeze({
    ...MUTATING_DEFAULTS,
    ...overrides,
    name,
    permission,
    allowedActorKinds: Object.freeze([...allowedActorKinds]),
  });
}

/**
 * Authoritative v4.0 policy catalog for all 18 converged OPC OS core commands.
 */
export const COMMAND_POLICY_REGISTRY: Readonly<Record<CoreCommandName, CommandPolicySpec>> =
  Object.freeze({
    BootstrapCompany: definePolicy('BootstrapCompany', 'company.bootstrap', ['human', 'service']),
    SetQuotaPolicy: definePolicy('SetQuotaPolicy', 'company.quota.set', ['human', 'service']),
    StopCompany: definePolicy('StopCompany', 'company.stop', ['human', 'service'], {
      allowWhenCompanyStopped: true,
    }),
    RearmCompany: definePolicy('RearmCompany', 'company.rearm', ['human', 'service'], {
      allowWhenCompanyStopped: true,
    }),
    CreateTask: definePolicy('CreateTask', 'task.create', ['human', 'agent', 'service']),
    TransitionTask: definePolicy('TransitionTask', 'task.transition', ['human', 'agent', 'service']),
    ClaimStep: definePolicy('ClaimStep', 'step.claim', ['agent', 'service'], {
      requiresActiveLease: false,
    }),
    SubmitStepOutcome: definePolicy('SubmitStepOutcome', 'step.result.submit', ['agent', 'service'], {
      requiresActiveLease: true,
    }),
    VerifyStep: definePolicy('VerifyStep', 'step.verify', ['human', 'agent', 'service'], {
      separation: 'not_producer',
    }),
    PrepareAction: definePolicy('PrepareAction', 'action.prepare', ['agent', 'service']),
    ApproveAction: definePolicy('ApproveAction', 'action.approve', ['human', 'service'], {
      separation: 'not_requester',
    }),
    CommitAction: definePolicy('CommitAction', 'action.commit', ['agent', 'service'], {
      requiresActiveLease: true,
    }),
    ReconcileFact: definePolicy('ReconcileFact', 'action.reconcile', ['human', 'service'], {
      separation: 'not_producer',
      allowWhenCompanyStopped: true,
      allowAfterExecutionRevoked: true,
    }),
    SettleUsage: definePolicy('SettleUsage', 'usage.settle', ['human', 'service'], {
      allowWhenCompanyStopped: true,
      allowAfterExecutionRevoked: true,
    }),
    RouteOrgRequest: definePolicy('RouteOrgRequest', 'org.request.route', [
      'human',
      'agent',
      'service',
    ]),
    ManageAgentLifecycle: definePolicy('ManageAgentLifecycle', 'agent.lifecycle.manage', [
      'human',
      'service',
    ]),
    PublishCapability: definePolicy('PublishCapability', 'capability.publish', ['human', 'service']),
    QueryAuthorizedView: definePolicy('QueryAuthorizedView', 'view.query', [
      'human',
      'agent',
      'service',
    ], {
      mutating: false,
      allowWhenCompanyStopped: true,
      allowAfterExecutionRevoked: true,
    }),
  });
