import { describe, expect, it } from 'vitest';
import { companyId, principalId } from '@opc/shared';
import {
  COMMAND_POLICY_REGISTRY,
  CORE_COMMAND_NAMES,
  type CoreCommandName,
} from '../src/commands.js';
import {
  evaluateCommandAuthorization,
  isActiveGrant,
  type TrustedAuthContext,
} from '../src/authorization.js';

const COMPANY_A = companyId('11111111-1111-4111-8111-111111111111');
const COMPANY_B = companyId('22222222-2222-4222-8222-222222222222');
const WORKER_1 = principalId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
const WORKER_2 = principalId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
const HUMAN_APPROVER = principalId('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
const FINANCE_ACTOR = principalId('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
const NOW_MS = 1_700_000_000_000;

function makeContext(
  overrides: Omit<Partial<TrustedAuthContext>, 'actor' | 'resource'> & {
    readonly actor?: Partial<TrustedAuthContext['actor']>;
    readonly resource?: Partial<TrustedAuthContext['resource']>;
  } = {},
): TrustedAuthContext {
  const { actor: actorOverrides, resource: resourceOverrides, ...rest } = overrides;
  return {
    command: 'CreateTask',
    nowMs: NOW_MS,
    companyStopped: false,
    ...rest,
    actor: {
      principalId: WORKER_1,
      companyId: COMPANY_A,
      kind: 'agent',
      active: true,
      grants: [{ permission: 'task.create' }],
      ...actorOverrides,
    },
    resource: {
      companyId: COMPANY_A,
      ...resourceOverrides,
    },
  };
}

describe('18-command policy catalog', () => {
  const EXPECTED_COMMANDS: readonly CoreCommandName[] = [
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
  ];

  it('contains all 18 converged commands with non-empty permission and explicit allowedActorKinds', () => {
    expect(CORE_COMMAND_NAMES).toHaveLength(18);
    expect(new Set(CORE_COMMAND_NAMES)).toEqual(new Set(EXPECTED_COMMANDS));
    expect(Object.keys(COMMAND_POLICY_REGISTRY)).toHaveLength(18);

    for (const command of EXPECTED_COMMANDS) {
      const spec = COMMAND_POLICY_REGISTRY[command];
      expect(spec).toBeDefined();
      expect(spec.name).toBe(command);
      expect(spec.permission.trim().length).toBeGreaterThan(0);
      expect(spec.allowedActorKinds.length).toBeGreaterThan(0);
      if (command === 'QueryAuthorizedView') {
        expect(spec.mutating).toBe(false);
      } else {
        expect(spec.mutating).toBe(true);
      }
    }
  });

  it('requires no pre-existing lease for ClaimStep, and requires active lease for SubmitStepOutcome and CommitAction', () => {
    expect(COMMAND_POLICY_REGISTRY.ClaimStep.requiresActiveLease).toBe(false);
    expect(COMMAND_POLICY_REGISTRY.SubmitStepOutcome.requiresActiveLease).toBe(true);
    expect(COMMAND_POLICY_REGISTRY.CommitAction.requiresActiveLease).toBe(true);
  });
});

describe('evaluateCommandAuthorization', () => {
  it('denies unknown command names including prototype property names', () => {
    for (const badCommand of ['UnknownCommand', 'toString', 'constructor']) {
      const res = evaluateCommandAuthorization(
        makeContext({ command: badCommand as CoreCommandName }),
      );
      expect(res).toEqual({
        allowed: false,
        code: 'FORBIDDEN',
        reason: expect.any(String),
      });
    }
  });

  it('returns NOT_FOUND_OR_FORBIDDEN when actor is inactive', () => {
    const res = evaluateCommandAuthorization(
      makeContext({
        actor: { active: false },
      }),
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.code).toBe('NOT_FOUND_OR_FORBIDDEN');
    }
  });

  it('returns NOT_FOUND_OR_FORBIDDEN on cross-tenant primary or nested companyId mismatch', () => {
    const primaryMismatch = evaluateCommandAuthorization(
      makeContext({
        resource: { companyId: COMPANY_B },
      }),
    );
    expect(primaryMismatch.allowed).toBe(false);
    if (!primaryMismatch.allowed) {
      expect(primaryMismatch.code).toBe('NOT_FOUND_OR_FORBIDDEN');
    }

    const nestedMismatch = evaluateCommandAuthorization(
      makeContext({
        resource: {
          companyId: COMPANY_A,
          nestedCompanyIds: [COMPANY_A, COMPANY_B],
        },
      }),
    );
    expect(nestedMismatch.allowed).toBe(false);
    if (!nestedMismatch.allowed) {
      expect(nestedMismatch.code).toBe('NOT_FOUND_OR_FORBIDDEN');
    }
  });

  it('returns FORBIDDEN when actor kind is not eligible for command', () => {
    const res = evaluateCommandAuthorization(
      makeContext({
        command: 'StopCompany',
        actor: {
          kind: 'agent',
          grants: [{ permission: COMMAND_POLICY_REGISTRY.StopCompany.permission }],
        },
      }),
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) {
      expect(res.code).toBe('FORBIDDEN');
    }
  });

  it('returns FORBIDDEN when grant is missing, revoked, or expired (expiresAtMs <= nowMs)', () => {
    const missing = evaluateCommandAuthorization(
      makeContext({
        actor: { grants: [] },
      }),
    );
    expect(missing.allowed).toBe(false);
    if (!missing.allowed) {
      expect(missing.code).toBe('FORBIDDEN');
    }

    const revoked = evaluateCommandAuthorization(
      makeContext({
        actor: { grants: [{ permission: 'task.create', revoked: true }] },
      }),
    );
    expect(revoked.allowed).toBe(false);
    if (!revoked.allowed) {
      expect(revoked.code).toBe('FORBIDDEN');
    }

    const expiredAtBoundary = evaluateCommandAuthorization(
      makeContext({
        actor: { grants: [{ permission: 'task.create', expiresAtMs: NOW_MS }] },
      }),
    );
    expect(expiredAtBoundary.allowed).toBe(false);
    if (!expiredAtBoundary.allowed) {
      expect(expiredAtBoundary.code).toBe('FORBIDDEN');
    }

    const validFutureGrant = evaluateCommandAuthorization(
      makeContext({
        actor: { grants: [{ permission: 'task.create', expiresAtMs: NOW_MS + 1 }] },
      }),
    );
    expect(validFutureGrant).toEqual({ allowed: true });

    expect(isActiveGrant({ permission: '' }, NOW_MS)).toBe(false);
    expect(isActiveGrant({ permission: '   ' }, NOW_MS)).toBe(false);
    expect(isActiveGrant({ permission: 'task.create', expiresAtMs: NOW_MS + 1 }, NOW_MS)).toBe(
      true,
    );
  });

  describe('Separation of Duties', () => {
    it('denies ApproveAction when actor.principalId === resource.requesterPrincipalId', () => {
      const denied = evaluateCommandAuthorization(
        makeContext({
          command: 'ApproveAction',
          actor: {
            principalId: HUMAN_APPROVER,
            kind: 'human',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ApproveAction.permission }],
          },
          resource: {
            requesterPrincipalId: HUMAN_APPROVER,
          },
        }),
      );
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) {
        expect(denied.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }

      const allowed = evaluateCommandAuthorization(
        makeContext({
          command: 'ApproveAction',
          actor: {
            principalId: HUMAN_APPROVER,
            kind: 'human',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ApproveAction.permission }],
          },
          resource: {
            requesterPrincipalId: WORKER_1,
          },
        }),
      );
      expect(allowed).toEqual({ allowed: true });

      const missingRequester = evaluateCommandAuthorization(
        makeContext({
          command: 'ApproveAction',
          actor: {
            principalId: HUMAN_APPROVER,
            kind: 'human',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ApproveAction.permission }],
          },
        }),
      );
      expect(missingRequester.allowed).toBe(false);
      if (!missingRequester.allowed) {
        expect(missingRequester.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }
    });

    it('denies VerifyStep when actor.principalId === resource.producerPrincipalId', () => {
      const denied = evaluateCommandAuthorization(
        makeContext({
          command: 'VerifyStep',
          actor: {
            principalId: WORKER_1,
            kind: 'agent',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.VerifyStep.permission }],
          },
          resource: {
            producerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) {
        expect(denied.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }

      const allowed = evaluateCommandAuthorization(
        makeContext({
          command: 'VerifyStep',
          actor: {
            principalId: WORKER_2,
            kind: 'agent',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.VerifyStep.permission }],
          },
          resource: {
            producerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(allowed).toEqual({ allowed: true });
    });

    it('denies ReconcileFact when actor.principalId === resource.producerPrincipalId', () => {
      const denied = evaluateCommandAuthorization(
        makeContext({
          command: 'ReconcileFact',
          actor: {
            principalId: FINANCE_ACTOR,
            kind: 'human',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ReconcileFact.permission }],
          },
          resource: {
            producerPrincipalId: FINANCE_ACTOR,
          },
        }),
      );
      expect(denied.allowed).toBe(false);
      if (!denied.allowed) {
        expect(denied.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }

      const missingProducer = evaluateCommandAuthorization(
        makeContext({
          command: 'ReconcileFact',
          actor: {
            principalId: FINANCE_ACTOR,
            kind: 'human',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ReconcileFact.permission }],
          },
        }),
      );
      expect(missingProducer.allowed).toBe(false);
      if (!missingProducer.allowed) {
        expect(missingProducer.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
      }
    });
  });

  describe('Post-stop & post-revocation fact settlement', () => {
    it('denies CommitAction and ClaimStep with COMPANY_STOPPED when companyStopped is true', () => {
      const commitDenied = evaluateCommandAuthorization(
        makeContext({
          command: 'CommitAction',
          companyStopped: true,
          actor: {
            kind: 'agent',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.CommitAction.permission }],
          },
          resource: { currentFencingEpoch: 3 },
          lease: {
            active: true,
            workerPrincipalId: WORKER_1,
            fencingEpoch: 3,
          },
        }),
      );
      expect(commitDenied.allowed).toBe(false);
      if (!commitDenied.allowed) {
        expect(commitDenied.code).toBe('COMPANY_STOPPED');
      }

      const claimDenied = evaluateCommandAuthorization(
        makeContext({
          command: 'ClaimStep',
          companyStopped: true,
          actor: {
            kind: 'agent',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ClaimStep.permission }],
          },
        }),
      );
      expect(claimDenied.allowed).toBe(false);
      if (!claimDenied.allowed) {
        expect(claimDenied.code).toBe('COMPANY_STOPPED');
      }
    });

    it('allows SettleUsage and ReconcileFact when companyStopped is true and original worker lease is expired/revoked', () => {
      const settleAllowed = evaluateCommandAuthorization(
        makeContext({
          command: 'SettleUsage',
          companyStopped: true,
          executionRevoked: true,
          actor: {
            principalId: FINANCE_ACTOR,
            kind: 'human',
            grants: [{ permission: 'usage.settle' }],
          },
          lease: {
            active: false,
            revoked: true,
            expiresAtMs: NOW_MS - 10_000,
            workerPrincipalId: WORKER_1,
            fencingEpoch: 1,
          },
        }),
      );
      expect(settleAllowed).toEqual({ allowed: true });

      const reconcileAllowed = evaluateCommandAuthorization(
        makeContext({
          command: 'ReconcileFact',
          companyStopped: true,
          executionRevoked: true,
          actor: {
            principalId: FINANCE_ACTOR,
            kind: 'service',
            grants: [{ permission: 'action.reconcile' }],
          },
          resource: {
            producerPrincipalId: WORKER_1,
          },
          lease: {
            active: false,
            expiresAtMs: NOW_MS - 5_000,
            workerPrincipalId: WORKER_1,
            fencingEpoch: 1,
          },
        }),
      );
      expect(reconcileAllowed).toEqual({ allowed: true });
    });

    it('denies CommitAction with FORBIDDEN when executionRevoked is true and company is not stopped', () => {
      const revokedRes = evaluateCommandAuthorization(
        makeContext({
          command: 'CommitAction',
          companyStopped: false,
          executionRevoked: true,
          actor: {
            kind: 'agent',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.CommitAction.permission }],
          },
          resource: { currentFencingEpoch: 3 },
          lease: {
            active: true,
            workerPrincipalId: WORKER_1,
            fencingEpoch: 3,
          },
        }),
      );
      expect(revokedRes.allowed).toBe(false);
      if (!revokedRes.allowed) {
        expect(revokedRes.code).toBe('FORBIDDEN');
      }
    });

    it('allows RearmCompany when companyStopped is true for authorized human/service', () => {
      const res = evaluateCommandAuthorization(
        makeContext({
          command: 'RearmCompany',
          companyStopped: true,
          actor: {
            principalId: HUMAN_APPROVER,
            kind: 'human',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.RearmCompany.permission }],
          },
        }),
      );
      expect(res).toEqual({ allowed: true });
    });
  });

  describe('Lease & fencing epoch enforcement', () => {
    it('allows ClaimStep without a pre-existing lease', () => {
      const res = evaluateCommandAuthorization(
        makeContext({
          command: 'ClaimStep',
          actor: {
            principalId: WORKER_1,
            kind: 'agent',
            grants: [{ permission: COMMAND_POLICY_REGISTRY.ClaimStep.permission }],
          },
        }),
      );
      expect(res).toEqual({ allowed: true });
    });

    it('requires active, non-expired, worker-matching lease with current fencing epoch for SubmitStepOutcome and CommitAction', () => {
      for (const command of ['SubmitStepOutcome', 'CommitAction'] as const) {
        const perm = COMMAND_POLICY_REGISTRY[command].permission;

        const noLease = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
          }),
        );
        expect(noLease.allowed).toBe(false);
        if (!noLease.allowed) expect(noLease.code).toBe('FENCING_EPOCH_STALE');

        const staleEpoch = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
            lease: {
              active: true,
              workerPrincipalId: WORKER_1,
              fencingEpoch: 3,
              expiresAtMs: NOW_MS + 10_000,
            },
          }),
        );
        expect(staleEpoch.allowed).toBe(false);
        if (!staleEpoch.allowed) expect(staleEpoch.code).toBe('FENCING_EPOCH_STALE');

        const wrongWorker = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
            lease: {
              active: true,
              workerPrincipalId: WORKER_2,
              fencingEpoch: 4,
              expiresAtMs: NOW_MS + 10_000,
            },
          }),
        );
        expect(wrongWorker.allowed).toBe(false);
        if (!wrongWorker.allowed) expect(wrongWorker.code).toBe('FENCING_EPOCH_STALE');

        const expiredLease = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
            lease: {
              active: true,
              workerPrincipalId: WORKER_1,
              fencingEpoch: 4,
              expiresAtMs: NOW_MS,
            },
          }),
        );
        expect(expiredLease.allowed).toBe(false);
        if (!expiredLease.allowed) expect(expiredLease.code).toBe('FENCING_EPOCH_STALE');

        const inactiveLease = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
            lease: {
              active: false,
              workerPrincipalId: WORKER_1,
              fencingEpoch: 4,
              expiresAtMs: NOW_MS + 10_000,
            },
          }),
        );
        expect(inactiveLease.allowed).toBe(false);
        if (!inactiveLease.allowed) expect(inactiveLease.code).toBe('FENCING_EPOCH_STALE');

        const revokedLease = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
            lease: {
              active: true,
              revoked: true,
              workerPrincipalId: WORKER_1,
              fencingEpoch: 4,
              expiresAtMs: NOW_MS + 10_000,
            },
          }),
        );
        expect(revokedLease.allowed).toBe(false);
        if (!revokedLease.allowed) expect(revokedLease.code).toBe('FENCING_EPOCH_STALE');

        const validLease = evaluateCommandAuthorization(
          makeContext({
            command,
            actor: { kind: 'agent', grants: [{ permission: perm }] },
            resource: { currentFencingEpoch: 4 },
            lease: {
              active: true,
              workerPrincipalId: WORKER_1,
              fencingEpoch: 4,
              expiresAtMs: NOW_MS + 10_000,
            },
          }),
        );
        expect(validLease).toEqual({ allowed: true });
      }
    });
  });

  describe('QueryAuthorizedView receipt visibility', () => {
    const viewPerm = COMMAND_POLICY_REGISTRY.QueryAuthorizedView.permission;

    it('allows reading own receipt even when companyStopped is true', () => {
      const res = evaluateCommandAuthorization(
        makeContext({
          command: 'QueryAuthorizedView',
          companyStopped: true,
          actor: {
            principalId: WORKER_1,
            kind: 'agent',
            grants: [{ permission: viewPerm }],
          },
          resource: {
            receiptOwnerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(res).toEqual({ allowed: true });
    });

    it('denies reading another principal receipt without active audit.read_all grant with NOT_FOUND_OR_FORBIDDEN', () => {
      const noAuditGrant = evaluateCommandAuthorization(
        makeContext({
          command: 'QueryAuthorizedView',
          actor: {
            principalId: WORKER_2,
            kind: 'human',
            grants: [{ permission: viewPerm }],
          },
          resource: {
            receiptOwnerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(noAuditGrant.allowed).toBe(false);
      if (!noAuditGrant.allowed) {
        expect(noAuditGrant.code).toBe('NOT_FOUND_OR_FORBIDDEN');
      }

      const revokedAuditGrant = evaluateCommandAuthorization(
        makeContext({
          command: 'QueryAuthorizedView',
          actor: {
            principalId: WORKER_2,
            kind: 'human',
            grants: [
              { permission: viewPerm },
              { permission: 'audit.read_all', revoked: true },
            ],
          },
          resource: {
            receiptOwnerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(revokedAuditGrant.allowed).toBe(false);
      if (!revokedAuditGrant.allowed) {
        expect(revokedAuditGrant.code).toBe('NOT_FOUND_OR_FORBIDDEN');
      }

      const expiredAuditGrant = evaluateCommandAuthorization(
        makeContext({
          command: 'QueryAuthorizedView',
          actor: {
            principalId: WORKER_2,
            kind: 'human',
            grants: [
              { permission: viewPerm },
              { permission: 'audit.read_all', expiresAtMs: NOW_MS },
            ],
          },
          resource: {
            receiptOwnerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(expiredAuditGrant.allowed).toBe(false);
      if (!expiredAuditGrant.allowed) {
        expect(expiredAuditGrant.code).toBe('NOT_FOUND_OR_FORBIDDEN');
      }
    });

    it('allows general QueryAuthorizedView without receiptOwnerPrincipalId', () => {
      const res = evaluateCommandAuthorization(
        makeContext({
          command: 'QueryAuthorizedView',
          actor: {
            principalId: WORKER_1,
            kind: 'agent',
            grants: [{ permission: viewPerm }],
          },
        }),
      );
      expect(res).toEqual({ allowed: true });
    });

    it('allows reading another principal receipt when actor holds an active audit.read_all grant', () => {
      const res = evaluateCommandAuthorization(
        makeContext({
          command: 'QueryAuthorizedView',
          actor: {
            principalId: HUMAN_APPROVER,
            kind: 'human',
            grants: [
              { permission: viewPerm },
              { permission: 'audit.read_all', expiresAtMs: NOW_MS + 60_000 },
            ],
          },
          resource: {
            receiptOwnerPrincipalId: WORKER_1,
          },
        }),
      );
      expect(res).toEqual({ allowed: true });
    });
  });
});
