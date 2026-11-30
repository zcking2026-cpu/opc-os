import type { CompanyId, OpcErrorCode, PrincipalId } from '@opc/shared';
import {
  COMMAND_POLICY_REGISTRY,
  type ActorKind,
  type CommandPolicySpec,
  type CoreCommandName,
} from './commands.js';

const AUDIT_READ_ALL_PERMISSION = 'audit.read_all';

/**
 * Server-resolved permission grant attached to an authenticated principal.
 */
export interface TrustedGrant {
  readonly permission: string;
  readonly revoked?: boolean;
  readonly expiresAtMs?: number;
}

/**
 * Server-authenticated actor snapshot resolved outside untrusted request payloads.
 */
export interface TrustedActorContext {
  readonly principalId: PrincipalId;
  readonly companyId: CompanyId;
  readonly kind: ActorKind;
  readonly active: boolean;
  readonly grants: readonly TrustedGrant[];
}

/**
 * Server-resolved target resource ownership, isolation, and separation-of-duties anchors.
 */
export interface TrustedResourceContext {
  readonly companyId: CompanyId;
  readonly nestedCompanyIds?: readonly CompanyId[];
  readonly requesterPrincipalId?: PrincipalId;
  readonly producerPrincipalId?: PrincipalId;
  readonly receiptOwnerPrincipalId?: PrincipalId;
  readonly currentFencingEpoch?: number;
}

/**
 * Server-resolved execution lease state for lease-bound step and action commands.
 */
export interface TrustedLeaseContext {
  readonly active: boolean;
  readonly workerPrincipalId: PrincipalId;
  readonly fencingEpoch: number;
  readonly companyId?: CompanyId;
  readonly revoked?: boolean;
  readonly expiresAtMs?: number;
}

/**
 * Pure authorization evaluation context resolved entirely from trusted server state.
 */
export interface TrustedAuthContext {
  readonly command: CoreCommandName;
  readonly nowMs: number;
  readonly companyStopped: boolean;
  readonly executionRevoked?: boolean;
  readonly actor: TrustedActorContext;
  readonly resource: TrustedResourceContext;
  readonly lease?: TrustedLeaseContext;
}

export type AuthorizationDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: OpcErrorCode; readonly reason: string };

function deny(code: OpcErrorCode, reason: string): AuthorizationDecision {
  return { allowed: false, code, reason };
}

export function isActiveGrant(grant: TrustedGrant, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) {
    return false;
  }
  return (
    typeof grant.permission === 'string' &&
    grant.permission.trim().length > 0 &&
    grant.revoked !== true &&
    (grant.expiresAtMs === undefined ||
      (Number.isFinite(grant.expiresAtMs) && grant.expiresAtMs > nowMs))
  );
}

export function hasActiveGrant(
  grants: readonly TrustedGrant[],
  permission: string,
  nowMs: number,
): boolean {
  if (!Number.isFinite(nowMs) || typeof permission !== 'string' || permission.trim().length === 0) {
    return false;
  }
  return grants.some((grant) => grant.permission === permission && isActiveGrant(grant, nowMs));
}

function hasCompanyScopeMatch(ctx: TrustedAuthContext): boolean {
  const actorCompany = ctx.actor.companyId;
  if (!actorCompany || !ctx.actor.principalId) {
    return false;
  }
  if (ctx.resource.companyId !== actorCompany) {
    return false;
  }
  if (ctx.resource.nestedCompanyIds !== undefined) {
    for (const nestedId of ctx.resource.nestedCompanyIds) {
      if (nestedId !== actorCompany) {
        return false;
      }
    }
  }
  if (ctx.lease?.companyId !== undefined && ctx.lease.companyId !== actorCompany) {
    return false;
  }
  return true;
}

function hasValidActiveLease(ctx: TrustedAuthContext): boolean {
  const { lease, actor, resource, nowMs } = ctx;
  if (lease === undefined || !Number.isFinite(nowMs)) {
    return false;
  }
  if (!lease.active || lease.revoked === true) {
    return false;
  }
  if (
    lease.expiresAtMs !== undefined &&
    (!Number.isFinite(lease.expiresAtMs) || lease.expiresAtMs <= nowMs)
  ) {
    return false;
  }
  if (lease.workerPrincipalId !== actor.principalId) {
    return false;
  }
  if (
    resource.currentFencingEpoch === undefined ||
    !Number.isInteger(resource.currentFencingEpoch) ||
    !Number.isInteger(lease.fencingEpoch) ||
    lease.fencingEpoch !== resource.currentFencingEpoch
  ) {
    return false;
  }
  return true;
}

function checkSeparationOfDuties(
  spec: CommandPolicySpec,
  ctx: TrustedAuthContext,
): AuthorizationDecision | null {
  if (spec.separation === 'not_requester') {
    if (
      !ctx.resource.requesterPrincipalId ||
      ctx.resource.requesterPrincipalId === ctx.actor.principalId
    ) {
      return deny(
        'SEPARATION_OF_DUTIES_VIOLATION',
        `Command ${spec.name} violates not_requester separation of duties`,
      );
    }
  } else if (spec.separation === 'not_producer') {
    if (
      !ctx.resource.producerPrincipalId ||
      ctx.resource.producerPrincipalId === ctx.actor.principalId
    ) {
      return deny(
        'SEPARATION_OF_DUTIES_VIOLATION',
        `Command ${spec.name} violates not_producer separation of duties`,
      );
    }
  }
  return null;
}

/**
 * Pure v4.0 declarative authorization & separation-of-duties evaluator.
 * Evaluates in strict security precedence without IO or mutable state.
 */
export function evaluateCommandAuthorization(ctx: TrustedAuthContext): AuthorizationDecision {
  // 1. Unknown operation -> fail closed
  if (typeof ctx.command !== 'string' || !Object.hasOwn(COMMAND_POLICY_REGISTRY, ctx.command)) {
    return deny('FORBIDDEN', `Unknown command: ${String(ctx.command)}`);
  }
  const spec = COMMAND_POLICY_REGISTRY[ctx.command];

  // 2. Active principal & strict tenant isolation across primary and nested company IDs
  if (!ctx.actor.active || !hasCompanyScopeMatch(ctx)) {
    return deny(
      'NOT_FOUND_OR_FORBIDDEN',
      'Actor is inactive or resource company scope does not match actor company',
    );
  }

  // 3. Actor kind eligibility & current non-revoked, non-expired grant for spec.permission
  if (!spec.allowedActorKinds.includes(ctx.actor.kind)) {
    return deny(
      'FORBIDDEN',
      `Actor kind ${ctx.actor.kind} is not eligible for command ${spec.name}`,
    );
  }
  if (!hasActiveGrant(ctx.actor.grants, spec.permission, ctx.nowMs)) {
    return deny('FORBIDDEN', `Missing active grant for permission ${spec.permission}`);
  }

  // 4. Company emergency stop enforcement
  if (ctx.companyStopped && !spec.allowWhenCompanyStopped) {
    return deny('COMPANY_STOPPED', `Command ${spec.name} is blocked while company is stopped`);
  }

  // 5. Execution revocation & active lease / fencing epoch check
  if (ctx.executionRevoked === true && !spec.allowAfterExecutionRevoked) {
    return deny(
      'FORBIDDEN',
      `Command ${spec.name} is not permitted after execution capability revocation`,
    );
  }
  if (spec.requiresActiveLease && !hasValidActiveLease(ctx)) {
    return deny(
      'FENCING_EPOCH_STALE',
      `Command ${spec.name} requires an active, matching worker lease with current fencing epoch`,
    );
  }

  // 6. Separation-of-duties enforcement
  const separationFailure = checkSeparationOfDuties(spec, ctx);
  if (separationFailure !== null) {
    return separationFailure;
  }

  // 7. Read receipt visibility check for QueryAuthorizedView
  if (
    spec.name === 'QueryAuthorizedView' &&
    ctx.resource.receiptOwnerPrincipalId !== undefined &&
    ctx.resource.receiptOwnerPrincipalId !== ctx.actor.principalId &&
    !hasActiveGrant(ctx.actor.grants, AUDIT_READ_ALL_PERMISSION, ctx.nowMs)
  ) {
    return deny(
      'NOT_FOUND_OR_FORBIDDEN',
      'Receipt is not visible to actor without ownership or active audit.read_all grant',
    );
  }

  return { allowed: true };
}
