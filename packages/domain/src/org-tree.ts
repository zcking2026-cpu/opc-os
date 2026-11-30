import { OpcError, type CompanyId, type MicroUsd, type OrgId } from '@opc/shared';
import { hasActiveGrant, type TrustedGrant } from './authorization.js';
import { type OrgStatus } from './org-lifecycle.js';

/**
 * Maximum supported number of organization nodes in a company tree snapshot.
 */
export const MAX_ORG_TREE_NODES = 4096;

export interface OrgTreeNode {
  readonly id: OrgId;
  readonly companyId: CompanyId;
  readonly parentOrgId: OrgId | null;
  readonly status: OrgStatus;
}

export interface ValidatedOrgTreeSnapshot<T extends OrgTreeNode = OrgTreeNode> {
  readonly rootOrgId: OrgId;
  readonly nodeMap: ReadonlyMap<OrgId, T>;
  readonly depthMap: ReadonlyMap<OrgId, number>;
}

export interface VisitedOrgPurpose {
  readonly orgId: OrgId;
  readonly purpose: string;
}

export interface DirectCallPolicyRule {
  readonly sourceOrgId: OrgId;
  readonly targetOrgId: OrgId;
  readonly capabilityRef: string;
  readonly permitScope: string;
  readonly active: boolean;
  readonly maxCostMicroUsd: MicroUsd;
}

export interface ComputeOrgLcaRouteInput {
  readonly nodes: readonly OrgTreeNode[];
  readonly sourceOrgId: OrgId;
  readonly targetOrgId: OrgId;
  readonly purpose: string;
  readonly capabilityRef?: string;
  readonly requestedDataReturnScope?: readonly string[];
  readonly maxHops: number;
  readonly maxDepth: number;
  readonly currentHopCount?: number;
  readonly currentDepth?: number;
  readonly previousHopCount?: number;
  readonly previousDepth?: number;
  readonly visitedOrgPurposes?: readonly VisitedOrgPurpose[];
  readonly requestDirectCall?: boolean;
  readonly directCallPolicy?: DirectCallPolicyRule | null;
  readonly directCallPolicies?: readonly DirectCallPolicyRule[];
  readonly estimatedCostMicroUsd?: MicroUsd;
}

export interface ComputedOrgRoute {
  readonly lcaOrgId: OrgId;
  readonly hops: readonly OrgId[];
  readonly hopCount: number;
  readonly totalHopCount: number;
  readonly nextDepth: number;
  readonly directCallUsed: boolean;
  readonly nextVisitedOrgPurposes: readonly VisitedOrgPurpose[];
}

export interface DataReleaseGateInput {
  readonly nowMs: number;
  readonly sourcePrincipalActive: boolean;
  readonly sourceRevoked?: boolean;
  readonly sourceStatus: OrgStatus;
  readonly expectedReturnToOrgId: OrgId;
  readonly actualReturnToOrgId: OrgId;
  readonly expectedPurpose: string;
  readonly actualPurpose: string;
  readonly expectedGrantEpoch?: number;
  readonly sourceGrantEpoch?: number;
  readonly allowedReturnScopes: readonly string[];
  readonly requestedScopes: readonly string[];
  readonly sourceGrants: readonly TrustedGrant[];
  readonly requiredPermissions: readonly string[];
}

export type DataReleaseGateDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: 'FORBIDDEN';
      readonly reason: string;
      readonly deniedScopes?: readonly string[];
    };

function assertNonNegativeInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${name} must be a non-negative integer`, {
      field: name,
      value,
    });
  }
}

function indexOrgTreeNodes<T extends OrgTreeNode>(
  nodes: readonly T[],
): { readonly rootOrgId: OrgId; readonly nodeMap: Map<OrgId, T> } {
  const firstNode = nodes[0];
  if (firstNode === undefined || !firstNode.companyId) {
    throw new OpcError('VALIDATION_ERROR', 'Organization tree nodes must carry a valid companyId');
  }
  const expectedCompanyId = firstNode.companyId;
  const nodeMap = new Map<OrgId, T>();
  const rootOrgIds: OrgId[] = [];

  for (const node of nodes) {
    if (!node.id || !node.companyId) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Organization tree node must carry valid id and companyId',
      );
    }
    if (node.companyId !== expectedCompanyId) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'All organization tree nodes must belong to the same company',
        { expectedCompanyId, actualCompanyId: node.companyId, orgId: node.id },
      );
    }
    if (nodeMap.has(node.id)) {
      throw new OpcError('VALIDATION_ERROR', 'Duplicate organization ID in tree snapshot', {
        orgId: node.id,
      });
    }
    if (node.parentOrgId === node.id) {
      throw new OpcError('VALIDATION_ERROR', 'Organization cannot be its own parent', {
        orgId: node.id,
      });
    }
    nodeMap.set(node.id, node);

    if (node.parentOrgId === null) {
      rootOrgIds.push(node.id);
    } else if (typeof node.parentOrgId !== 'string' || node.parentOrgId.length === 0) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'Organization parentOrgId must be a valid OrgId or null',
        { orgId: node.id },
      );
    }
  }

  if (rootOrgIds.length !== 1 || rootOrgIds[0] === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Organization tree must have exactly one root organization (found ${rootOrgIds.length})`,
      { rootOrgIds },
    );
  }

  for (const node of nodes) {
    if (node.parentOrgId !== null && !nodeMap.has(node.parentOrgId)) {
      throw new OpcError('VALIDATION_ERROR', 'Organization references missing parent organization', {
        orgId: node.id,
        parentOrgId: node.parentOrgId,
      });
    }
  }

  return { rootOrgId: rootOrgIds[0], nodeMap };
}

function computeDepthsAndCheckCycles<T extends OrgTreeNode>(
  nodes: readonly T[],
  rootOrgId: OrgId,
  nodeMap: ReadonlyMap<OrgId, T>,
): Map<OrgId, number> {
  const depthMap = new Map<OrgId, number>();
  depthMap.set(rootOrgId, 0);

  for (const node of nodes) {
    if (depthMap.has(node.id)) {
      continue;
    }

    const path: OrgId[] = [];
    const visiting = new Set<OrgId>();
    let currId: OrgId | null = node.id;

    while (currId !== null && !depthMap.has(currId)) {
      if (visiting.has(currId)) {
        throw new OpcError('VALIDATION_ERROR', 'Cycle detected in organization tree', {
          cycleOrgId: currId,
          path,
        });
      }
      visiting.add(currId);
      path.push(currId);

      const currNode = nodeMap.get(currId);
      if (currNode === undefined) {
        throw new OpcError('VALIDATION_ERROR', 'Organization references missing parent organization', {
          orgId: currId,
        });
      }
      currId = currNode.parentOrgId;
    }

    const baseDepth = currId === null ? -1 : depthMap.get(currId);
    if (baseDepth === undefined || baseDepth < 0) {
      throw new OpcError('VALIDATION_ERROR', 'Organization tree node is disconnected from root', {
        orgId: node.id,
      });
    }

    for (let i = path.length - 1, offset = 1; i >= 0; i -= 1, offset += 1) {
      const id = path[i];
      if (id !== undefined) {
        depthMap.set(id, baseDepth + offset);
      }
    }
  }

  return depthMap;
}

/**
 * Validates a company organization tree snapshot:
 * non-empty, `<= MAX_ORG_TREE_NODES`, unique IDs, consistent `companyId`, single root,
 * existing parents, no self-parent, and acyclic connected structure.
 */
export function validateOrgTreeSnapshot<T extends OrgTreeNode>(
  nodes: readonly T[],
): ValidatedOrgTreeSnapshot<T> {
  if (nodes.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'Organization tree snapshot must not be empty');
  }
  if (nodes.length > MAX_ORG_TREE_NODES) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Organization tree snapshot exceeds maximum of ${MAX_ORG_TREE_NODES} nodes`,
      { count: nodes.length, maxNodes: MAX_ORG_TREE_NODES },
    );
  }

  const { rootOrgId, nodeMap } = indexOrgTreeNodes(nodes);
  const depthMap = computeDepthsAndCheckCycles(nodes, rootOrgId, nodeMap);

  return { rootOrgId, nodeMap, depthMap };
}

function buildAncestorChain(nodeMap: ReadonlyMap<OrgId, OrgTreeNode>, startOrgId: OrgId): OrgId[] {
  const chain: OrgId[] = [];
  let curr: OrgId | null = startOrgId;
  while (curr !== null) {
    chain.push(curr);
    const node = nodeMap.get(curr);
    if (node === undefined) {
      throw new OpcError('VALIDATION_ERROR', 'Organization missing from validated tree', {
        orgId: curr,
      });
    }
    curr = node.parentOrgId;
  }
  return chain;
}

function findLowestCommonAncestorPath(
  nodeMap: ReadonlyMap<OrgId, OrgTreeNode>,
  sourceOrgId: OrgId,
  targetOrgId: OrgId,
): { readonly lcaOrgId: OrgId; readonly hops: readonly OrgId[] } {
  const sourceAncestors = buildAncestorChain(nodeMap, sourceOrgId);
  const targetAncestors = buildAncestorChain(nodeMap, targetOrgId);
  const targetIndexByOrg = new Map<OrgId, number>();

  for (let i = 0; i < targetAncestors.length; i += 1) {
    const id = targetAncestors[i];
    if (id !== undefined) {
      targetIndexByOrg.set(id, i);
    }
  }

  for (let idxA = 0; idxA < sourceAncestors.length; idxA += 1) {
    const candidate = sourceAncestors[idxA];
    if (candidate === undefined) {
      continue;
    }
    const idxB = targetIndexByOrg.get(candidate);
    if (idxB !== undefined) {
      const upPath = sourceAncestors.slice(0, idxA + 1);
      const downPath = targetAncestors.slice(0, idxB).reverse();
      return {
        lcaOrgId: candidate,
        hops: [...upPath, ...downPath],
      };
    }
  }

  throw new OpcError('VALIDATION_ERROR', 'No common ancestor found between source and target orgs', {
    sourceOrgId,
    targetOrgId,
  });
}

function assertNoRoutingLoop(
  candidateHops: readonly OrgId[],
  purpose: string,
  visitedOrgPurposes: readonly VisitedOrgPurpose[],
): void {
  const visitedSet = new Set<string>();
  for (const entry of visitedOrgPurposes) {
    visitedSet.add(`${entry.orgId}\0${entry.purpose.trim()}`);
  }

  for (const hopOrgId of candidateHops) {
    if (visitedSet.has(`${hopOrgId}\0${purpose}`)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Routing loop detected: (${hopOrgId}, ${purpose}) already visited`,
        { orgId: hopOrgId, purpose },
      );
    }
  }
}

function mergeVisitedOrgPurposes(
  existing: readonly VisitedOrgPurpose[],
  hops: readonly OrgId[],
  purpose: string,
): VisitedOrgPurpose[] {
  const result: VisitedOrgPurpose[] = [];
  const seen = new Set<string>();

  for (const entry of existing) {
    const normalizedPurpose = entry.purpose.trim();
    const key = `${entry.orgId}\0${normalizedPurpose}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ orgId: entry.orgId, purpose: normalizedPurpose });
    }
  }

  for (const hopOrgId of hops) {
    const key = `${hopOrgId}\0${purpose}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ orgId: hopOrgId, purpose });
    }
  }

  return result;
}

function validateRouteCounters(
  input: ComputeOrgLcaRouteInput,
): { readonly purpose: string; readonly currentHopCount: number; readonly currentDepth: number } {
  const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
  if (purpose.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'Route purpose must be a non-empty string');
  }

  if (input.estimatedCostMicroUsd !== undefined && input.estimatedCostMicroUsd < 0n) {
    throw new OpcError('VALIDATION_ERROR', 'estimatedCostMicroUsd must be non-negative', {
      estimatedCostMicroUsd: input.estimatedCostMicroUsd.toString(),
    });
  }

  assertNonNegativeInt('maxHops', input.maxHops);
  assertNonNegativeInt('maxDepth', input.maxDepth);

  const currentHopCount = input.currentHopCount ?? 0;
  const currentDepth = input.currentDepth ?? 0;
  assertNonNegativeInt('currentHopCount', currentHopCount);
  assertNonNegativeInt('currentDepth', currentDepth);

  if (input.previousHopCount !== undefined) {
    assertNonNegativeInt('previousHopCount', input.previousHopCount);
    if (currentHopCount < input.previousHopCount) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'currentHopCount must be monotonically non-decreasing relative to previousHopCount',
        { currentHopCount, previousHopCount: input.previousHopCount },
      );
    }
  }

  if (input.previousDepth !== undefined) {
    assertNonNegativeInt('previousDepth', input.previousDepth);
    if (currentDepth < input.previousDepth) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'currentDepth must be monotonically non-decreasing relative to previousDepth',
        { currentDepth, previousDepth: input.previousDepth },
      );
    }
  }

  return { purpose, currentHopCount, currentDepth };
}

function assertOrgExistsAndActive(
  nodeMap: ReadonlyMap<OrgId, OrgTreeNode>,
  id: OrgId,
  roleLabel: string,
): OrgTreeNode {
  const node = nodeMap.get(id);
  if (node === undefined) {
    throw new OpcError('VALIDATION_ERROR', `${roleLabel} organization does not exist in tree`, {
      orgId: id,
    });
  }
  if (node.status !== 'ACTIVE') {
    throw new OpcError(
      'INVALID_STATE_TRANSITION',
      `${roleLabel} organization ${id} is ${node.status}, expected ACTIVE`,
      { orgId: id, status: node.status },
    );
  }
  return node;
}

function policyPermitsRequestedScopes(
  permitScope: string,
  requestedScopes: readonly string[],
): boolean {
  if (typeof permitScope !== 'string') {
    return false;
  }
  const trimmed = permitScope.trim();
  if (trimmed.length === 0) {
    return false;
  }
  for (const scope of requestedScopes) {
    if (typeof scope !== 'string' || scope.trim().length === 0) {
      return false;
    }
  }
  if (trimmed === '*') {
    return true;
  }
  const tokens = trimmed.split(/[\s,]+/).filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return false;
  }
  const allowedSet = new Set(tokens);
  return requestedScopes.every((scope) => allowedSet.has(scope));
}

function resolveDirectCallAllowance(input: ComputeOrgLcaRouteInput): void {
  const policies: DirectCallPolicyRule[] = [];
  if (input.directCallPolicy !== undefined && input.directCallPolicy !== null) {
    policies.push(input.directCallPolicy);
  }
  if (input.directCallPolicies !== undefined) {
    policies.push(...input.directCallPolicies);
  }

  const capabilityRef = input.capabilityRef?.trim() ?? '';
  const matchingActivePolicies = policies.filter((policy) => {
    if (policy.maxCostMicroUsd < 0n) {
      throw new OpcError(
        'VALIDATION_ERROR',
        'DirectCallPolicy maxCostMicroUsd must be non-negative',
        { capabilityRef: policy.capabilityRef },
      );
    }
    return (
      policy.active === true &&
      policy.sourceOrgId === input.sourceOrgId &&
      policy.targetOrgId === input.targetOrgId &&
      capabilityRef.length > 0 &&
      policy.capabilityRef === capabilityRef
    );
  });

  if (matchingActivePolicies.length === 0) {
    throw new OpcError(
      'FORBIDDEN',
      'Direct cross-org call is disabled without an active matching DirectCallPolicy',
      {
        sourceOrgId: input.sourceOrgId,
        targetOrgId: input.targetOrgId,
        capabilityRef: input.capabilityRef,
      },
    );
  }

  const requestedScopes = input.requestedDataReturnScope ?? [];
  const scopeMatchingPolicies = matchingActivePolicies.filter((policy) =>
    policyPermitsRequestedScopes(policy.permitScope, requestedScopes),
  );
  if (scopeMatchingPolicies.length === 0) {
    throw new OpcError(
      'FORBIDDEN',
      'Direct cross-org call requested dataReturnScope exceeds DirectCallPolicy permitScope',
      {
        sourceOrgId: input.sourceOrgId,
        targetOrgId: input.targetOrgId,
        capabilityRef,
        requestedDataReturnScope: requestedScopes,
      },
    );
  }

  if (input.estimatedCostMicroUsd === undefined) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'estimatedCostMicroUsd is required when requestDirectCall is true',
      {
        sourceOrgId: input.sourceOrgId,
        targetOrgId: input.targetOrgId,
        capabilityRef,
      },
    );
  }

  const estimatedCost = input.estimatedCostMicroUsd;
  const withinBudget = scopeMatchingPolicies.some(
    (policy) => estimatedCost <= policy.maxCostMicroUsd,
  );
  if (!withinBudget) {
    throw new OpcError(
      'BUDGET_EXCEEDED',
      'Direct cross-org call estimated cost exceeds DirectCallPolicy cap',
      {
        sourceOrgId: input.sourceOrgId,
        targetOrgId: input.targetOrgId,
        capabilityRef,
        estimatedCostMicroUsd: estimatedCost.toString(),
      },
    );
  }
}

/**
 * Computes a deterministic cross-organization route using Lowest Common Ancestor (LCA) escalation,
 * enforcing tree integrity, `ACTIVE` status along hops, monotonic hop/depth counters, `(orgId, purpose)`
 * loop detection, and default-denied direct cross-org call policies.
 */
export function computeOrgLcaRoute(input: ComputeOrgLcaRouteInput): ComputedOrgRoute {
  const { nodeMap } = validateOrgTreeSnapshot(input.nodes);
  const { purpose, currentHopCount, currentDepth } = validateRouteCounters(input);

  assertOrgExistsAndActive(nodeMap, input.sourceOrgId, 'Source');
  assertOrgExistsAndActive(nodeMap, input.targetOrgId, 'Target');

  const visited = input.visitedOrgPurposes ?? [];

  if (input.sourceOrgId === input.targetOrgId) {
    assertNoRoutingLoop([input.targetOrgId], purpose, visited);
    if (currentHopCount > input.maxHops) {
      throw new OpcError('VALIDATION_ERROR', 'Route hop count exceeds maxHops', {
        totalHopCount: currentHopCount,
        maxHops: input.maxHops,
      });
    }
    if (currentDepth > input.maxDepth) {
      throw new OpcError('VALIDATION_ERROR', 'Route depth exceeds maxDepth', {
        nextDepth: currentDepth,
        maxDepth: input.maxDepth,
      });
    }

    return {
      lcaOrgId: input.sourceOrgId,
      hops: [input.sourceOrgId],
      hopCount: 0,
      totalHopCount: currentHopCount,
      nextDepth: currentDepth,
      directCallUsed: false,
      nextVisitedOrgPurposes: mergeVisitedOrgPurposes(visited, [input.sourceOrgId], purpose),
    };
  }

  const lcaResult = findLowestCommonAncestorPath(nodeMap, input.sourceOrgId, input.targetOrgId);

  let hops: readonly OrgId[];
  let directCallUsed: boolean;

  if (input.requestDirectCall === true) {
    resolveDirectCallAllowance(input);
    hops = [input.sourceOrgId, input.targetOrgId];
    directCallUsed = true;
  } else {
    for (const hopOrgId of lcaResult.hops) {
      assertOrgExistsAndActive(nodeMap, hopOrgId, 'Intermediate');
    }
    hops = lcaResult.hops;
    directCallUsed = false;
  }

  assertNoRoutingLoop(hops.slice(1), purpose, visited);

  const hopCount = hops.length - 1;
  const totalHopCount = currentHopCount + hopCount;
  const nextDepth = currentDepth + 1;

  if (totalHopCount > input.maxHops) {
    throw new OpcError('VALIDATION_ERROR', 'Route hop count exceeds maxHops', {
      hopCount,
      totalHopCount,
      maxHops: input.maxHops,
    });
  }

  if (nextDepth > input.maxDepth) {
    throw new OpcError('VALIDATION_ERROR', 'Route depth exceeds maxDepth', {
      nextDepth,
      maxDepth: input.maxDepth,
    });
  }

  return {
    lcaOrgId: lcaResult.lcaOrgId,
    hops,
    hopCount,
    totalHopCount,
    nextDepth,
    directCallUsed,
    nextVisitedOrgPurposes: mergeVisitedOrgPurposes(visited, hops, purpose),
  };
}

function denyRelease(reason: string, deniedScopes?: readonly string[]): DataReleaseGateDecision {
  if (deniedScopes !== undefined && deniedScopes.length > 0) {
    return {
      allowed: false,
      code: 'FORBIDDEN',
      reason,
      deniedScopes,
    };
  }
  return {
    allowed: false,
    code: 'FORBIDDEN',
    reason,
  };
}

/**
 * Anti-confused-deputy verification gate for returning cross-organization results.
 * Fails closed (`FORBIDDEN`) without leaking restricted payload data on any mismatch,
 * revocation, stale grant epoch, or unauthorized scope request.
 */
export function evaluateDataReleaseGate(input: DataReleaseGateInput): DataReleaseGateDecision {
  if (!Number.isFinite(input.nowMs)) {
    return denyRelease('Evaluation timestamp must be a finite number');
  }

  if (!input.sourcePrincipalActive || input.sourceRevoked === true) {
    return denyRelease('Source principal is inactive or revoked');
  }

  if (input.sourceStatus !== 'ACTIVE') {
    return denyRelease('Source organization is not ACTIVE');
  }

  if (input.expectedGrantEpoch !== undefined || input.sourceGrantEpoch !== undefined) {
    if (
      input.expectedGrantEpoch === undefined ||
      input.sourceGrantEpoch === undefined ||
      !Number.isInteger(input.expectedGrantEpoch) ||
      !Number.isInteger(input.sourceGrantEpoch) ||
      input.sourceGrantEpoch !== input.expectedGrantEpoch
    ) {
      return denyRelease('Source grant epoch is stale or mismatched');
    }
  }

  if (
    !input.expectedReturnToOrgId ||
    !input.actualReturnToOrgId ||
    input.actualReturnToOrgId !== input.expectedReturnToOrgId
  ) {
    return denyRelease('Return target organization does not match route returnToOrgId');
  }

  if (
    typeof input.expectedPurpose !== 'string' ||
    typeof input.actualPurpose !== 'string' ||
    input.expectedPurpose.trim().length === 0 ||
    input.actualPurpose !== input.expectedPurpose
  ) {
    return denyRelease('Result release purpose does not match route purpose');
  }

  if (!Array.isArray(input.requestedScopes) || input.requestedScopes.length === 0) {
    return denyRelease('At least one requested return scope is required');
  }

  const allowedSet = new Set<string>();
  for (const allowedScope of input.allowedReturnScopes) {
    if (typeof allowedScope === 'string' && allowedScope.trim().length > 0) {
      allowedSet.add(allowedScope);
    }
  }

  const deniedScopes: string[] = [];
  const seenDenied = new Set<string>();
  for (const scope of input.requestedScopes) {
    const validString = typeof scope === 'string' && scope.trim().length > 0;
    if (!validString || !allowedSet.has(scope)) {
      const label = typeof scope === 'string' ? scope : '<invalid>';
      if (!seenDenied.has(label)) {
        seenDenied.add(label);
        deniedScopes.push(label);
      }
    }
  }

  if (deniedScopes.length > 0) {
    return denyRelease('Requested scopes exceed allowed dataReturnScope allowlist', deniedScopes);
  }

  if (!Array.isArray(input.sourceGrants) || input.sourceGrants.length === 0) {
    return denyRelease('Source principal lacks active release grants');
  }

  if (!Array.isArray(input.requiredPermissions) || input.requiredPermissions.length === 0) {
    return denyRelease('At least one required release permission must be specified');
  }

  for (const permission of input.requiredPermissions) {
    if (typeof permission !== 'string' || permission.trim().length === 0) {
      return denyRelease('Required release permissions must be non-empty strings');
    }
    if (!hasActiveGrant(input.sourceGrants, permission, input.nowMs)) {
      return denyRelease(`Source principal lacks active grant for permission ${permission}`);
    }
  }

  return { allowed: true };
}
