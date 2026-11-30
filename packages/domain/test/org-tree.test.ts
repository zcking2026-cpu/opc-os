import { describe, expect, it } from 'vitest';
import { OpcError, companyId, microUsd, orgId, type OrgId } from '@opc/shared';
import {
  MAX_ORG_TREE_NODES,
  computeOrgLcaRoute,
  evaluateDataReleaseGate,
  validateOrgTreeSnapshot,
  type OrgTreeNode,
} from '../src/org-tree.js';
import type { TrustedGrant } from '../src/authorization.js';

const COMPANY_A = companyId('11111111-1111-4111-8111-111111111111');
const COMPANY_B = companyId('22222222-2222-4222-8222-222222222222');

const EXEC = orgId('00000000-0000-4000-8000-000000000001');
const MEDIA = orgId('00000000-0000-4000-8000-000000000002');
const ENGINEERING = orgId('00000000-0000-4000-8000-000000000003');
const HR = orgId('00000000-0000-4000-8000-000000000004');
const FINANCE = orgId('00000000-0000-4000-8000-000000000005');
const AUDIT = orgId('00000000-0000-4000-8000-000000000006');
const SUB_MEDIA_A = orgId('00000000-0000-4000-8000-000000000007');
const SUB_MEDIA_B = orgId('00000000-0000-4000-8000-000000000008');

const NOW_MS = 1_700_000_000_000;

function makeStandardTree(): OrgTreeNode[] {
  return [
    { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
    { id: MEDIA, companyId: COMPANY_A, parentOrgId: EXEC, status: 'ACTIVE' },
    { id: ENGINEERING, companyId: COMPANY_A, parentOrgId: EXEC, status: 'ACTIVE' },
    { id: HR, companyId: COMPANY_A, parentOrgId: EXEC, status: 'ACTIVE' },
    { id: FINANCE, companyId: COMPANY_A, parentOrgId: EXEC, status: 'ACTIVE' },
    { id: AUDIT, companyId: COMPANY_A, parentOrgId: EXEC, status: 'ACTIVE' },
    { id: SUB_MEDIA_A, companyId: COMPANY_A, parentOrgId: MEDIA, status: 'ACTIVE' },
    { id: SUB_MEDIA_B, companyId: COMPANY_A, parentOrgId: MEDIA, status: 'ACTIVE' },
  ];
}

function makeUuidFromIndex(index: number): OrgId {
  const hex = index.toString(16).padStart(12, '0');
  return orgId(`00000000-0000-4000-8000-${hex}`);
}

function expectOpcError(fn: () => void, code: OpcError['code']): void {
  try {
    fn();
    expect.unreachable(`Expected OpcError(${code}) to be thrown`);
  } catch (error) {
    expect(error).toBeInstanceOf(OpcError);
    expect((error as OpcError).code).toBe(code);
  }
}

describe('validateOrgTreeSnapshot', () => {
  it('validates a single-root multi-level tree and computes exact depths', () => {
    const validated = validateOrgTreeSnapshot(makeStandardTree());

    expect(validated.rootOrgId).toBe(EXEC);
    expect(validated.nodeMap.size).toBe(8);
    expect(validated.depthMap.get(EXEC)).toBe(0);
    expect(validated.depthMap.get(MEDIA)).toBe(1);
    expect(validated.depthMap.get(ENGINEERING)).toBe(1);
    expect(validated.depthMap.get(SUB_MEDIA_A)).toBe(2);
    expect(validated.depthMap.get(SUB_MEDIA_B)).toBe(2);
  });

  it('rejects empty snapshots and snapshots exceeding MAX_ORG_TREE_NODES (4096)', () => {
    expect(MAX_ORG_TREE_NODES).toBe(4096);
    expectOpcError(() => validateOrgTreeSnapshot([]), 'VALIDATION_ERROR');

    const root = makeUuidFromIndex(1);
    const maxNodes: OrgTreeNode[] = [
      { id: root, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
    ];
    for (let i = 2; i <= MAX_ORG_TREE_NODES; i += 1) {
      maxNodes.push({
        id: makeUuidFromIndex(i),
        companyId: COMPANY_A,
        parentOrgId: makeUuidFromIndex(i - 1),
        status: 'ACTIVE',
      });
    }
    const ok = validateOrgTreeSnapshot(maxNodes);
    expect(ok.rootOrgId).toBe(root);
    expect(ok.depthMap.get(makeUuidFromIndex(MAX_ORG_TREE_NODES))).toBe(MAX_ORG_TREE_NODES - 1);

    const overflow = [
      ...maxNodes,
      {
        id: makeUuidFromIndex(MAX_ORG_TREE_NODES + 1),
        companyId: COMPANY_A,
        parentOrgId: root,
        status: 'ACTIVE' as const,
      },
    ];
    expectOpcError(() => validateOrgTreeSnapshot(overflow), 'VALIDATION_ERROR');
  });

  it('rejects missing parent, self-loop, 3-node cycle, multi-root, duplicate IDs, and cross-company nodes', () => {
    // Missing parent
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
          { id: MEDIA, companyId: COMPANY_A, parentOrgId: AUDIT, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );

    // Self-loop
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
          { id: MEDIA, companyId: COMPANY_A, parentOrgId: MEDIA, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );

    // 3-node cycle under valid root
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
          { id: MEDIA, companyId: COMPANY_A, parentOrgId: ENGINEERING, status: 'ACTIVE' },
          { id: ENGINEERING, companyId: COMPANY_A, parentOrgId: HR, status: 'ACTIVE' },
          { id: HR, companyId: COMPANY_A, parentOrgId: MEDIA, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );

    // Multi-root
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
          { id: MEDIA, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );

    // Zero roots (pure cycle)
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: MEDIA, companyId: COMPANY_A, parentOrgId: ENGINEERING, status: 'ACTIVE' },
          { id: ENGINEERING, companyId: COMPANY_A, parentOrgId: MEDIA, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );

    // Duplicate IDs
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
          { id: EXEC, companyId: COMPANY_A, parentOrgId: EXEC, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );

    // Cross-company node
    expectOpcError(
      () =>
        validateOrgTreeSnapshot([
          { id: EXEC, companyId: COMPANY_A, parentOrgId: null, status: 'ACTIVE' },
          { id: MEDIA, companyId: COMPANY_B, parentOrgId: EXEC, status: 'ACTIVE' },
        ]),
      'VALIDATION_ERROR',
    );
  });
});

describe('computeOrgLcaRoute', () => {
  it('computes 3-level LCA route (Media -> Executive -> Engineering)', () => {
    const route = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: MEDIA,
      targetOrgId: ENGINEERING,
      purpose: 'asset_render',
      maxHops: 4,
      maxDepth: 3,
    });

    expect(route.lcaOrgId).toBe(EXEC);
    expect(route.hops).toEqual([MEDIA, EXEC, ENGINEERING]);
    expect(route.hopCount).toBe(2);
    expect(route.totalHopCount).toBe(2);
    expect(route.nextDepth).toBe(1);
    expect(route.directCallUsed).toBe(false);
    expect(route.nextVisitedOrgPurposes).toEqual([
      { orgId: MEDIA, purpose: 'asset_render' },
      { orgId: EXEC, purpose: 'asset_render' },
      { orgId: ENGINEERING, purpose: 'asset_render' },
    ]);
  });

  it('finds lowest common ancestor rather than root when sibling sub-orgs share an intermediate parent', () => {
    const route = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: SUB_MEDIA_A,
      targetOrgId: SUB_MEDIA_B,
      purpose: 'copy_review',
      maxHops: 4,
      maxDepth: 2,
    });

    expect(route.lcaOrgId).toBe(MEDIA);
    expect(route.hops).toEqual([SUB_MEDIA_A, MEDIA, SUB_MEDIA_B]);
    expect(route.hopCount).toBe(2);
  });

  it('computes local same-org route with hopCount 0 and directCallUsed false', () => {
    const route = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: MEDIA,
      targetOrgId: MEDIA,
      purpose: 'internal_draft',
      maxHops: 0,
      maxDepth: 0,
    });

    expect(route.lcaOrgId).toBe(MEDIA);
    expect(route.hops).toEqual([MEDIA]);
    expect(route.hopCount).toBe(0);
    expect(route.totalHopCount).toBe(0);
    expect(route.nextDepth).toBe(0);
    expect(route.directCallUsed).toBe(false);
  });

  it('denies direct cross-org calls by default unless an active matching policy within cost cap permits it', () => {
    // No policy -> FORBIDDEN
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestDirectCall: true,
          maxHops: 4,
          maxDepth: 2,
          estimatedCostMicroUsd: microUsd(50_000n),
        }),
      'FORBIDDEN',
    );

    // Inactive policy -> FORBIDDEN
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestDirectCall: true,
          directCallPolicy: {
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            capabilityRef: 'render.video.v1',
            permitScope: '*',
            active: false,
            maxCostMicroUsd: microUsd(100_000n),
          },
          maxHops: 4,
          maxDepth: 2,
          estimatedCostMicroUsd: microUsd(50_000n),
        }),
      'FORBIDDEN',
    );

    // Exceeds cost cap -> BUDGET_EXCEEDED
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestDirectCall: true,
          directCallPolicy: {
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            capabilityRef: 'render.video.v1',
            permitScope: '*',
            active: true,
            maxCostMicroUsd: microUsd(100_000n),
          },
          maxHops: 4,
          maxDepth: 2,
          estimatedCostMicroUsd: microUsd(100_001n),
        }),
      'BUDGET_EXCEEDED',
    );

    // Active matching policy within cost cap -> allowed
    const directRoute = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: MEDIA,
      targetOrgId: ENGINEERING,
      purpose: 'fast_render',
      capabilityRef: 'render.video.v1',
      requestDirectCall: true,
      directCallPolicy: {
        sourceOrgId: MEDIA,
        targetOrgId: ENGINEERING,
        capabilityRef: 'render.video.v1',
        permitScope: '*',
        active: true,
        maxCostMicroUsd: microUsd(100_000n),
      },
      maxHops: 4,
      maxDepth: 2,
      estimatedCostMicroUsd: microUsd(100_000n),
    });

    expect(directRoute.directCallUsed).toBe(true);
    expect(directRoute.lcaOrgId).toBe(EXEC);
    expect(directRoute.hops).toEqual([MEDIA, ENGINEERING]);
    expect(directRoute.hopCount).toBe(1);
    expect(directRoute.totalHopCount).toBe(1);

    // Active matching policy with omitted estimatedCostMicroUsd -> VALIDATION_ERROR (never defaults to 0n)
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestDirectCall: true,
          directCallPolicy: {
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            capabilityRef: 'render.video.v1',
            permitScope: '*',
            active: true,
            maxCostMicroUsd: microUsd(100_000n),
          },
          maxHops: 4,
          maxDepth: 2,
        }),
      'VALIDATION_ERROR',
    );

    // Explicit microUsd(0n) estimate succeeds when policy allows
    const zeroCostDirect = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: MEDIA,
      targetOrgId: ENGINEERING,
      purpose: 'fast_render',
      capabilityRef: 'render.video.v1',
      requestDirectCall: true,
      directCallPolicy: {
        sourceOrgId: MEDIA,
        targetOrgId: ENGINEERING,
        capabilityRef: 'render.video.v1',
        permitScope: '*',
        active: true,
        maxCostMicroUsd: microUsd(0n),
      },
      maxHops: 4,
      maxDepth: 2,
      estimatedCostMicroUsd: microUsd(0n),
    });
    expect(zeroCostDirect.directCallUsed).toBe(true);
  });

  it('enforces DirectCallPolicy permitScope fail-closed on blank, disallowed, and wildcard-prefix scopes', () => {
    // Restricted permitScope blocks unauthorized dataReturnScope -> FORBIDDEN
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestedDataReturnScope: ['finance.secret'],
          requestDirectCall: true,
          directCallPolicy: {
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            capabilityRef: 'render.video.v1',
            permitScope: 'public.news',
            active: true,
            maxCostMicroUsd: microUsd(100_000n),
          },
          maxHops: 4,
          maxDepth: 2,
          estimatedCostMicroUsd: microUsd(10_000n),
        }),
      'FORBIDDEN',
    );

    // Partial overlap still fails closed
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestedDataReturnScope: ['public.news', 'finance.secret'],
          requestDirectCall: true,
          directCallPolicy: {
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            capabilityRef: 'render.video.v1',
            permitScope: 'public.news, media.draft',
            active: true,
            maxCostMicroUsd: microUsd(100_000n),
          },
          maxHops: 4,
          maxDepth: 2,
          estimatedCostMicroUsd: microUsd(10_000n),
        }),
      'FORBIDDEN',
    );

    // Blank/delimiter-only permitScope fails closed even with empty requestedDataReturnScope
    for (const blankScope of ['', '   ', ' , , ']) {
      expectOpcError(
        () =>
          computeOrgLcaRoute({
            nodes: makeStandardTree(),
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            purpose: 'fast_render',
            capabilityRef: 'render.video.v1',
            requestedDataReturnScope: [],
            requestDirectCall: true,
            directCallPolicy: {
              sourceOrgId: MEDIA,
              targetOrgId: ENGINEERING,
              capabilityRef: 'render.video.v1',
              permitScope: blankScope,
              active: true,
              maxCostMicroUsd: microUsd(100_000n),
            },
            maxHops: 4,
            maxDepth: 2,
            estimatedCostMicroUsd: microUsd(10_000n),
          }),
        'FORBIDDEN',
      );
    }

    // Wildcard prefix does not match concrete scope
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'fast_render',
          capabilityRef: 'render.video.v1',
          requestedDataReturnScope: ['public.news'],
          requestDirectCall: true,
          directCallPolicy: {
            sourceOrgId: MEDIA,
            targetOrgId: ENGINEERING,
            capabilityRef: 'render.video.v1',
            permitScope: 'public.*',
            active: true,
            maxCostMicroUsd: microUsd(100_000n),
          },
          maxHops: 4,
          maxDepth: 2,
          estimatedCostMicroUsd: microUsd(10_000n),
        }),
      'FORBIDDEN',
    );

    // Exact multi-token permitScope (comma/whitespace separated) allows matching scopes
    const multiAllowed = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: MEDIA,
      targetOrgId: ENGINEERING,
      purpose: 'fast_render',
      capabilityRef: 'render.video.v1',
      requestedDataReturnScope: ['public.news', 'media.draft'],
      requestDirectCall: true,
      directCallPolicy: {
        sourceOrgId: MEDIA,
        targetOrgId: ENGINEERING,
        capabilityRef: 'render.video.v1',
        permitScope: 'public.news, media.draft',
        active: true,
        maxCostMicroUsd: microUsd(100_000n),
      },
      maxHops: 4,
      maxDepth: 2,
      estimatedCostMicroUsd: microUsd(10_000n),
    });
    expect(multiAllowed.directCallUsed).toBe(true);

    // Wildcard '*' permits any valid non-blank scope
    const wildcardAllowed = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: MEDIA,
      targetOrgId: ENGINEERING,
      purpose: 'fast_render',
      capabilityRef: 'render.video.v1',
      requestedDataReturnScope: ['finance.secret'],
      requestDirectCall: true,
      directCallPolicy: {
        sourceOrgId: MEDIA,
        targetOrgId: ENGINEERING,
        capabilityRef: 'render.video.v1',
        permitScope: ' * ',
        active: true,
        maxCostMicroUsd: microUsd(100_000n),
      },
      maxHops: 4,
      maxDepth: 2,
      estimatedCostMicroUsd: microUsd(10_000n),
    });
    expect(wildcardAllowed.directCallUsed).toBe(true);
  });

  it('rejects maxHops/maxDepth overflow and non-monotonic hop/depth counters', () => {
    // 2 hops needed (Media -> Exec -> Engineering), maxHops: 1
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 1,
          maxDepth: 5,
        }),
      'VALIDATION_ERROR',
    );

    // Cumulative hops exceed maxHops
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 3,
          maxDepth: 5,
          currentHopCount: 2,
        }),
      'VALIDATION_ERROR',
    );

    // Depth exceeds maxDepth
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 1,
          currentDepth: 1,
        }),
      'VALIDATION_ERROR',
    );

    // Monotonicity check: currentHopCount < previousHopCount
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
          currentHopCount: 1,
          previousHopCount: 2,
        }),
      'VALIDATION_ERROR',
    );

    // Monotonicity check: currentDepth < previousDepth
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
          currentDepth: 0,
          previousDepth: 1,
        }),
      'VALIDATION_ERROR',
    );
  });

  it('rejects repeated (orgId, purpose) loops while permitting distinct purposes', () => {
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: ENGINEERING,
          targetOrgId: MEDIA,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
          visitedOrgPurposes: [{ orgId: MEDIA, purpose: 'asset_render' }],
        }),
      'VALIDATION_ERROR',
    );

    // Loop on intermediate LCA hop
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
          visitedOrgPurposes: [{ orgId: EXEC, purpose: 'asset_render' }],
        }),
      'VALIDATION_ERROR',
    );

    // Different purpose succeeds
    const res = computeOrgLcaRoute({
      nodes: makeStandardTree(),
      sourceOrgId: ENGINEERING,
      targetOrgId: MEDIA,
      purpose: 'asset_verification',
      maxHops: 5,
      maxDepth: 5,
      visitedOrgPurposes: [{ orgId: MEDIA, purpose: 'asset_render' }],
    });
    expect(res.hops).toEqual([ENGINEERING, EXEC, MEDIA]);
  });

  it('rejects missing or non-ACTIVE source, target, or intermediate organizations', () => {
    const suspendedTargetTree = makeStandardTree().map((node) =>
      node.id === ENGINEERING ? { ...node, status: 'SUSPENDED' as const } : node,
    );
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: suspendedTargetTree,
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
        }),
      'INVALID_STATE_TRANSITION',
    );

    const retiredLcaTree = makeStandardTree().map((node) =>
      node.id === EXEC ? { ...node, status: 'RETIRED' as const } : node,
    );
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: retiredLcaTree,
          sourceOrgId: MEDIA,
          targetOrgId: ENGINEERING,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
        }),
      'INVALID_STATE_TRANSITION',
    );

    const unknownOrg = orgId('00000000-0000-4000-8000-000000000099');
    expectOpcError(
      () =>
        computeOrgLcaRoute({
          nodes: makeStandardTree(),
          sourceOrgId: MEDIA,
          targetOrgId: unknownOrg,
          purpose: 'asset_render',
          maxHops: 5,
          maxDepth: 5,
        }),
      'VALIDATION_ERROR',
    );
  });
});

describe('evaluateDataReleaseGate', () => {
  const validGrants: readonly TrustedGrant[] = [
    { permission: 'org.request.route', expiresAtMs: NOW_MS + 60_000 },
    { permission: 'data.release', expiresAtMs: NOW_MS + 60_000 },
  ];

  it('allows valid scoped return matching source principal, returnToOrgId, purpose, epoch, and grants', () => {
    const decision = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceRevoked: false,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      expectedGrantEpoch: 3,
      sourceGrantEpoch: 3,
      allowedReturnScopes: ['public.news', 'media.draft'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });

    expect(decision).toEqual({ allowed: true });
  });

  it('denies confused-deputy restricted scopes and wildcard escape attempts', () => {
    const restricted = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news', 'finance.secret'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });
    expect(restricted.allowed).toBe(false);
    if (!restricted.allowed) {
      expect(restricted.code).toBe('FORBIDDEN');
      expect(restricted.deniedScopes).toEqual(['finance.secret']);
    }

    const wildcardEscape = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.*'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });
    expect(wildcardEscape.allowed).toBe(false);
    if (!wildcardEscape.allowed) {
      expect(wildcardEscape.code).toBe('FORBIDDEN');
      expect(wildcardEscape.deniedScopes).toEqual(['public.news']);
    }
  });

  it('denies mismatched returnToOrgId, mismatched purpose, inactive/revoked source, or stale/revoked grants', () => {
    // Mismatched returnToOrgId
    const wrongReturn = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: FINANCE,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });
    expect(wrongReturn.allowed).toBe(false);
    if (!wrongReturn.allowed) expect(wrongReturn.code).toBe('FORBIDDEN');

    // Mismatched purpose
    const wrongPurpose = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'payroll_export',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });
    expect(wrongPurpose.allowed).toBe(false);
    if (!wrongPurpose.allowed) expect(wrongPurpose.code).toBe('FORBIDDEN');

    // Revoked source grant
    const revokedGrant = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: [{ permission: 'org.request.route', revoked: true }],
      requiredPermissions: ['org.request.route'],
    });
    expect(revokedGrant.allowed).toBe(false);
    if (!revokedGrant.allowed) expect(revokedGrant.code).toBe('FORBIDDEN');

    // Expired source grant at boundary
    const expiredGrant = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: [{ permission: 'org.request.route', expiresAtMs: NOW_MS }],
      requiredPermissions: ['org.request.route'],
    });
    expect(expiredGrant.allowed).toBe(false);
    if (!expiredGrant.allowed) expect(expiredGrant.code).toBe('FORBIDDEN');

    // Revoked source principal
    const revokedPrincipal = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceRevoked: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });
    expect(revokedPrincipal.allowed).toBe(false);
    if (!revokedPrincipal.allowed) expect(revokedPrincipal.code).toBe('FORBIDDEN');

    // Stale grant epoch
    const staleEpoch = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      expectedGrantEpoch: 5,
      sourceGrantEpoch: 4,
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: ['org.request.route'],
    });
    expect(staleEpoch.allowed).toBe(false);
    if (!staleEpoch.allowed) expect(staleEpoch.code).toBe('FORBIDDEN');
  });

  it('fails closed on empty/missing requiredPermissions, unrelated active grants, and blank grant permissions', () => {
    const emptyRequired = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: [],
    });
    expect(emptyRequired.allowed).toBe(false);
    if (!emptyRequired.allowed) expect(emptyRequired.code).toBe('FORBIDDEN');

    const missingRequired = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: validGrants,
      requiredPermissions: undefined as unknown as readonly string[],
    });
    expect(missingRequired.allowed).toBe(false);
    if (!missingRequired.allowed) expect(missingRequired.code).toBe('FORBIDDEN');

    const unrelatedOnly = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: [{ permission: 'view.query', expiresAtMs: NOW_MS + 60_000 }],
      requiredPermissions: ['org.request.route'],
    });
    expect(unrelatedOnly.allowed).toBe(false);
    if (!unrelatedOnly.allowed) expect(unrelatedOnly.code).toBe('FORBIDDEN');

    const blankGrantPermission = evaluateDataReleaseGate({
      nowMs: NOW_MS,
      sourcePrincipalActive: true,
      sourceStatus: 'ACTIVE',
      expectedReturnToOrgId: MEDIA,
      actualReturnToOrgId: MEDIA,
      expectedPurpose: 'asset_render',
      actualPurpose: 'asset_render',
      allowedReturnScopes: ['public.news'],
      requestedScopes: ['public.news'],
      sourceGrants: [{ permission: '' }, { permission: '   ' }],
      requiredPermissions: [''],
    });
    expect(blankGrantPermission.allowed).toBe(false);
    if (!blankGrantPermission.allowed) expect(blankGrantPermission.code).toBe('FORBIDDEN');
  });
});
