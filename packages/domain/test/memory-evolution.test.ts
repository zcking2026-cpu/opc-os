import { describe, expect, it } from 'vitest';
import {
  OpcError,
  capabilityId,
  capabilityReleaseId,
  changeDecisionId,
  changeProposalId,
  evaluationId,
  executionExperienceId,
  experimentId,
  lineageEdgeId,
  memoryConflictId,
  memoryId,
  memoryRevocationId,
  memoryVerificationId,
  microUsd,
  principalId,
  variantId,
  CapabilityIdSchema,
  CapabilityReleaseIdSchema,
  ChangeDecisionIdSchema,
  ChangeProposalIdSchema,
  EvaluationIdSchema,
  ExecutionExperienceIdSchema,
  ExperimentIdSchema,
  LineageEdgeIdSchema,
  MemoryConflictIdSchema,
  MemoryIdSchema,
  MemoryRevocationIdSchema,
  MemoryVerificationIdSchema,
  VariantIdSchema,
} from '@opc/shared';
import {
  CAPABILITY_KINDS,
  CAPABILITY_VERSION_STATUSES,
  CHANGE_DECISIONS,
  CHANGE_PROPOSAL_STATUSES,
  EPISTEMIC_TYPES,
  EVALUATION_VERDICTS,
  EXPERIMENT_STATUSES,
  LINEAGE_RELATIONS,
  MEMORY_KINDS,
  MEMORY_STATUSES,
  analyzePatchEvolutionImpact,
  assertCapabilityVersionTransition,
  assertChangeProposalTransition,
  assertExperimentStatusTransition,
  assertMemoryStatusTransition,
  evaluateAbcExperimentEconomics,
  fuseHybridRrf,
  selectVisibleMemoryRevisions,
  validateCapabilityComposition,
  validateLineageTraversal,
  validateProfileMetricConservation,
  type BiTemporalMemoryRevisionSnapshot,
  type CapabilityCompositionNode,
  type CapabilityVersionStatus,
  type ChangeProposalStatus,
  type ExperimentStatus,
  type MemoryStatus,
} from '../src/memory-evolution.js';

const AUTHOR = principalId('11111111-1111-4111-8111-111111111111');
const IMPLEMENTER = principalId('22222222-2222-4222-8222-222222222222');
const EVALUATOR = principalId('33333333-3333-4333-8333-333333333333');
const APPROVER = principalId('44444444-4444-4444-8444-444444444444');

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

describe('M3 Branded IDs and Zod UUID schemas', () => {
  const validUuid = '00000000-0000-4000-8000-000000000003';

  it('parses valid UUIDs with all 13 M3 schemas and constructors', () => {
    const entries = [
      [MemoryIdSchema, memoryId],
      [MemoryVerificationIdSchema, memoryVerificationId],
      [MemoryRevocationIdSchema, memoryRevocationId],
      [MemoryConflictIdSchema, memoryConflictId],
      [LineageEdgeIdSchema, lineageEdgeId],
      [CapabilityIdSchema, capabilityId],
      [CapabilityReleaseIdSchema, capabilityReleaseId],
      [EvaluationIdSchema, evaluationId],
      [ChangeProposalIdSchema, changeProposalId],
      [ChangeDecisionIdSchema, changeDecisionId],
      [ExperimentIdSchema, experimentId],
      [VariantIdSchema, variantId],
      [ExecutionExperienceIdSchema, executionExperienceId],
    ] as const;

    expect(entries).toHaveLength(13);
    for (const [schema, ctor] of entries) {
      expect(schema.parse(validUuid)).toBe(validUuid);
      expect(ctor(validUuid)).toBe(validUuid);
    }
  });

  it('rejects invalid UUIDs with VALIDATION_ERROR across all 13 constructors', () => {
    const constructors = [
      memoryId,
      memoryVerificationId,
      memoryRevocationId,
      memoryConflictId,
      lineageEdgeId,
      capabilityId,
      capabilityReleaseId,
      evaluationId,
      changeProposalId,
      changeDecisionId,
      experimentId,
      variantId,
      executionExperienceId,
    ] as const;

    for (const ctor of constructors) {
      expectOpcError(() => ctor('not-a-uuid'), 'VALIDATION_ERROR');
    }
    expect(MemoryIdSchema.safeParse('invalid').success).toBe(false);
    expect(ExperimentIdSchema.safeParse('1234').success).toBe(false);
  });
});

describe('M3 frozen enums and state machines', () => {
  it('freezes all canonical M3 domain enums with exact members', () => {
    expect(MEMORY_KINDS).toEqual([
      'working',
      'short_term',
      'episodic',
      'semantic',
      'procedural',
      'relational',
      'prospective',
      'decision',
      'failure',
      'self',
    ]);
    expect(EPISTEMIC_TYPES).toEqual([
      'Fact',
      'Observation',
      'Hypothesis',
      'Belief',
      'Prediction',
      'Decision',
      'Policy',
    ]);
    expect(MEMORY_STATUSES).toEqual([
      'CANDIDATE',
      'VERIFIED',
      'PROMOTED',
      'INVALIDATED',
      'ARCHIVED',
      'DELETED',
    ]);
    expect(LINEAGE_RELATIONS).toEqual([
      'DERIVED_FROM',
      'USES',
      'VERIFIES',
      'SUPERSEDES',
      'DELIVERS',
      'TRAINS_ON',
    ]);
    expect(CAPABILITY_KINDS).toEqual([
      'Agent',
      'Model',
      'Tool',
      'Skill',
      'Workflow',
      'Runtime',
      'Knowledge',
      'Strategy',
    ]);
    expect(CAPABILITY_VERSION_STATUSES).toEqual([
      'DRAFT',
      'EVALUATING',
      'REJECTED',
      'CANARY',
      'ACTIVE',
      'DEPRECATED',
      'QUARANTINED',
      'RETIRED',
    ]);
    expect(CHANGE_PROPOSAL_STATUSES).toEqual([
      'DRAFT',
      'REVIEW',
      'EXPERIMENT',
      'CANARY',
      'ACTIVE',
      'REJECTED',
      'QUARANTINED',
    ]);
    expect(CHANGE_DECISIONS).toEqual(['REJECT', 'CANARY', 'PROMOTE', 'REVOKE']);
    expect(EVALUATION_VERDICTS).toEqual(['PASS', 'FAIL', 'UNKNOWN']);
    expect(EXPERIMENT_STATUSES).toEqual(['DRAFT', 'FROZEN', 'RUNNING', 'COMPLETED', 'ABORTED']);

    for (const enumArr of [
      MEMORY_KINDS,
      EPISTEMIC_TYPES,
      MEMORY_STATUSES,
      LINEAGE_RELATIONS,
      CAPABILITY_KINDS,
      CAPABILITY_VERSION_STATUSES,
      CHANGE_PROPOSAL_STATUSES,
      CHANGE_DECISIONS,
      EVALUATION_VERDICTS,
      EXPERIMENT_STATUSES,
    ]) {
      expect(Object.isFrozen(enumArr)).toBe(true);
    }
  });

  it('enforces MemoryStatus transition matrix without skipping VERIFIED or resurrecting terminal revisions', () => {
    const matrix = new Map<MemoryStatus, readonly MemoryStatus[]>([
      ['CANDIDATE', ['VERIFIED', 'INVALIDATED', 'ARCHIVED', 'DELETED']],
      ['VERIFIED', ['PROMOTED', 'INVALIDATED', 'ARCHIVED', 'DELETED']],
      ['PROMOTED', ['INVALIDATED', 'ARCHIVED', 'DELETED']],
      ['INVALIDATED', ['ARCHIVED', 'DELETED']],
      ['ARCHIVED', ['INVALIDATED', 'DELETED']],
      ['DELETED', []],
    ]);
    assertExactTransitionMatrix(MEMORY_STATUSES, matrix, assertMemoryStatusTransition);
  });

  it('enforces exact v4.0 CapabilityVersionStatus transition matrix and forbids QUARANTINED -> CANARY/ACTIVE', () => {
    const matrix = new Map<CapabilityVersionStatus, readonly CapabilityVersionStatus[]>([
      ['DRAFT', ['EVALUATING', 'REJECTED']],
      ['EVALUATING', ['REJECTED', 'CANARY', 'QUARANTINED']],
      ['REJECTED', []],
      ['CANARY', ['ACTIVE', 'QUARANTINED', 'REJECTED']],
      ['ACTIVE', ['DEPRECATED', 'QUARANTINED']],
      ['DEPRECATED', ['RETIRED', 'QUARANTINED']],
      ['QUARANTINED', ['EVALUATING', 'RETIRED']],
      ['RETIRED', []],
    ]);
    assertExactTransitionMatrix(
      CAPABILITY_VERSION_STATUSES,
      matrix,
      assertCapabilityVersionTransition,
    );
    expectOpcError(
      () => assertCapabilityVersionTransition('QUARANTINED', 'CANARY'),
      'INVALID_STATE_TRANSITION',
    );
    expectOpcError(
      () => assertCapabilityVersionTransition('QUARANTINED', 'ACTIVE'),
      'INVALID_STATE_TRANSITION',
    );
  });

  it('enforces ChangeProposalStatus transition matrix and forbids QUARANTINED -> CANARY/ACTIVE', () => {
    const matrix = new Map<ChangeProposalStatus, readonly ChangeProposalStatus[]>([
      ['DRAFT', ['REVIEW', 'REJECTED']],
      ['REVIEW', ['EXPERIMENT', 'REJECTED', 'QUARANTINED']],
      ['EXPERIMENT', ['CANARY', 'ACTIVE', 'REJECTED', 'QUARANTINED']],
      ['CANARY', ['ACTIVE', 'QUARANTINED', 'REJECTED']],
      ['ACTIVE', ['QUARANTINED']],
      ['REJECTED', []],
      ['QUARANTINED', ['REVIEW', 'REJECTED']],
    ]);
    assertExactTransitionMatrix(
      CHANGE_PROPOSAL_STATUSES,
      matrix,
      assertChangeProposalTransition,
    );
  });

  it('enforces ExperimentStatus transition matrix', () => {
    const matrix = new Map<ExperimentStatus, readonly ExperimentStatus[]>([
      ['DRAFT', ['FROZEN', 'ABORTED']],
      ['FROZEN', ['RUNNING', 'ABORTED']],
      ['RUNNING', ['COMPLETED', 'ABORTED']],
      ['COMPLETED', []],
      ['ABORTED', []],
    ]);
    assertExactTransitionMatrix(EXPERIMENT_STATUSES, matrix, assertExperimentStatusTransition);
  });
});

describe('selectVisibleMemoryRevisions (bi-temporal anti-fallback)', () => {
  const memA = memoryId('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const memB = memoryId('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  const memC = memoryId('cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  const memD = memoryId('dddddddd-dddd-4ddd-8ddd-dddddddddddd');

  function makeRevision(
    overrides: Partial<BiTemporalMemoryRevisionSnapshot> &
      Pick<BiTemporalMemoryRevisionSnapshot, 'memoryId' | 'version'>,
  ): BiTemporalMemoryRevisionSnapshot {
    return {
      status: 'PROMOTED',
      epistemicType: 'Fact',
      validFromMs: 0,
      validUntilMs: null,
      recordedAtMs: 10,
      revoked: false,
      authorized: true,
      ...overrides,
    };
  }

  it('resolves max(version) with recordedAtMs <= asKnownAtMs FIRST and NEVER falls back past INVALIDATED/ARCHIVED/DELETED', () => {
    const revisions: BiTemporalMemoryRevisionSnapshot[] = [
      makeRevision({ memoryId: memA, version: 1, status: 'PROMOTED', recordedAtMs: 10 }),
      makeRevision({ memoryId: memA, version: 2, status: 'INVALIDATED', recordedAtMs: 20 }),
      makeRevision({ memoryId: memB, version: 1, status: 'PROMOTED', recordedAtMs: 10 }),
      makeRevision({ memoryId: memB, version: 2, status: 'DELETED', recordedAtMs: 30 }),
      makeRevision({ memoryId: memC, version: 1, status: 'PROMOTED', recordedAtMs: 10 }),
      makeRevision({ memoryId: memC, version: 2, status: 'ARCHIVED', recordedAtMs: 35 }),
    ];

    const atT15 = selectVisibleMemoryRevisions(revisions, {
      asKnownAtMs: 15,
      effectiveAtMs: 15,
    });
    expect(atT15.map((r) => `${r.memoryId}:${r.version}`)).toEqual([
      `${memA}:1`,
      `${memB}:1`,
      `${memC}:1`,
    ]);

    const atT25 = selectVisibleMemoryRevisions(revisions, {
      asKnownAtMs: 25,
      effectiveAtMs: 25,
    });
    expect(atT25.map((r) => `${r.memoryId}:${r.version}`)).toEqual([
      `${memB}:1`,
      `${memC}:1`,
    ]);

    const atT35 = selectVisibleMemoryRevisions(revisions, {
      asKnownAtMs: 35,
      effectiveAtMs: 35,
    });
    expect(atT35).toEqual([]);
  });

  it('enforces validFrom <= effectiveAt < validUntil, excludes Policy/revoked/unauthorized, and sorts by memoryId', () => {
    const revisions: BiTemporalMemoryRevisionSnapshot[] = [
      makeRevision({ memoryId: memD, version: 1, validFromMs: 100, validUntilMs: 200 }),
      makeRevision({ memoryId: memC, version: 1, epistemicType: 'Policy' }),
      makeRevision({ memoryId: memB, version: 1, revoked: true }),
      makeRevision({ memoryId: memA, version: 1, authorized: false }),
      makeRevision({
        memoryId: memoryId('00000000-0000-4000-8000-000000000001'),
        version: 1,
        validFromMs: 50,
        validUntilMs: 200,
      }),
    ];

    const at100 = selectVisibleMemoryRevisions(revisions, {
      asKnownAtMs: 100,
      effectiveAtMs: 100,
    });
    expect(at100.map((r) => r.memoryId)).toEqual([
      '00000000-0000-4000-8000-000000000001',
      memD,
    ]);

    // validUntil is exclusive: effectiveAtMs === 200 must exclude both!
    const at200 = selectVisibleMemoryRevisions(revisions, {
      asKnownAtMs: 200,
      effectiveAtMs: 200,
    });
    expect(at200).toEqual([]);
  });

  it('rejects duplicate (memoryId, version), negative/non-finite timestamps, invalid validUntilMs <= validFromMs, and invalid enums', () => {
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions(
          [makeRevision({ memoryId: memA, version: 1 }), makeRevision({ memoryId: memA, version: 1 })],
          { asKnownAtMs: 10, effectiveAtMs: 10 },
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions([], {
          asKnownAtMs: Number.NaN,
          effectiveAtMs: 10,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions([], {
          asKnownAtMs: -1,
          effectiveAtMs: 10,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions([], {
          asKnownAtMs: 10,
          effectiveAtMs: -5,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions(
          [makeRevision({ memoryId: memA, version: 1, recordedAtMs: -1 })],
          { asKnownAtMs: 10, effectiveAtMs: 10 },
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions(
          [makeRevision({ memoryId: memA, version: 1, validFromMs: 100, validUntilMs: 100 })],
          { asKnownAtMs: 200, effectiveAtMs: 100 },
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions(
          [makeRevision({ memoryId: memA, version: 1, validFromMs: 100, validUntilMs: 50 })],
          { asKnownAtMs: 200, effectiveAtMs: 100 },
        ),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        selectVisibleMemoryRevisions(
          [
            makeRevision({
              memoryId: memA,
              version: 1,
              status: 'BOGUS' as unknown as MemoryStatus,
            }),
          ],
          { asKnownAtMs: 200, effectiveAtMs: 100 },
        ),
      'VALIDATION_ERROR',
    );
  });
});

describe('fuseHybridRrf (exact rational BigInt RRF)', () => {
  it('computes exact reduced rational scores with k=60, dual-list boost, and code-unit tie-breaks', () => {
    // 'm-z' at rank 1 in dense only -> 1/61
    // 'm-a' at rank 2 in dense (1/62) and rank 2 in lexical (1/62) -> 2/62 = 1/31 (wins!)
    // 'm-b' at rank 1 in lexical only -> 1/61 (ties with 'm-z', 'm-b' < 'm-z' wins tie-break)
    const fused = fuseHybridRrf(['m-z', 'm-a', 'm-z'], ['m-b', 'm-a']);

    expect(fused).toHaveLength(3);
    expect(fused[0]).toMatchObject({
      ref: 'm-a',
      rank: 1,
      denseRank: 2,
      lexicalRank: 2,
      scoreNum: 1n,
      scoreDen: 31n,
    });
    expect(fused[1]).toMatchObject({
      ref: 'm-b',
      rank: 2,
      denseRank: null,
      lexicalRank: 1,
      scoreNum: 1n,
      scoreDen: 61n,
    });
    expect(fused[2]).toMatchObject({
      ref: 'm-z',
      rank: 3,
      denseRank: 1,
      lexicalRank: null,
      scoreNum: 1n,
      scoreDen: 61n,
    });
  });

  it('supports custom k, limit, and validates inputs', () => {
    const limited = fuseHybridRrf(['ref-b', 'ref-a'], ['ref-a', 'ref-b'], { k: 10, limit: 1 });
    expect(limited).toHaveLength(1);
    // Both have 1/11 + 1/12 = 23/132; 'ref-a' wins code-unit tie-break!
    expect(limited[0]).toMatchObject({
      ref: 'ref-a',
      rank: 1,
      scoreNum: 23n,
      scoreDen: 132n,
    });

    expectOpcError(() => fuseHybridRrf(['a'], [], { k: 0 }), 'VALIDATION_ERROR');
    expectOpcError(() => fuseHybridRrf([''], []), 'VALIDATION_ERROR');
  });
});

describe('validateLineageTraversal', () => {
  it('discovers downstream reverse-impact nodes across DERIVED_FROM, USES, and TRAINS_ON', () => {
    const result = validateLineageTraversal(
      [
        { sourceRef: 'mem:derived', targetRef: 'src:news', relation: 'DERIVED_FROM' },
        { sourceRef: 'skill:dedupe', targetRef: 'mem:derived', relation: 'USES' },
        { sourceRef: 'model:ranker', targetRef: 'mem:derived', relation: 'TRAINS_ON' },
        { sourceRef: 'eval:1', targetRef: 'skill:dedupe', relation: 'VERIFIES' },
      ],
      'src:news',
    );

    expect(result.complete).toBe(true);
    expect(result.overflowed).toBe(false);
    expect(result.impactedRefs).toEqual(['mem:derived', 'model:ranker', 'skill:dedupe']);
  });

  it('rejects self-edges and cycles on USES / DERIVED_FROM with VALIDATION_ERROR', () => {
    expectOpcError(
      () =>
        validateLineageTraversal(
          [{ sourceRef: 'a', targetRef: 'a', relation: 'DERIVED_FROM' }],
          'a',
        ),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () =>
        validateLineageTraversal(
          [
            { sourceRef: 'a', targetRef: 'b', relation: 'USES' },
            { sourceRef: 'b', targetRef: 'c', relation: 'DERIVED_FROM' },
            { sourceRef: 'c', targetRef: 'a', relation: 'USES' },
          ],
          'a',
        ),
      'VALIDATION_ERROR',
    );
  });

  it('returns fail-closed overflow signal when impacted closure exceeds maxNodes', () => {
    const result = validateLineageTraversal(
      [
        { sourceRef: 'n1', targetRef: 'root', relation: 'DERIVED_FROM' },
        { sourceRef: 'n2', targetRef: 'n1', relation: 'DERIVED_FROM' },
        { sourceRef: 'n3', targetRef: 'n2', relation: 'USES' },
      ],
      'root',
      { maxNodes: 2 },
    );

    expect(result.complete).toBe(false);
    expect(result.overflowed).toBe(true);
    expect(result.impactedRefs).toEqual(['n1', 'n2']);
  });
});

describe('validateCapabilityComposition', () => {
  const toolA: CapabilityCompositionNode = {
    id: 'n1',
    kind: 'Tool',
    inputType: 'raw_news_list',
    outputType: 'normalized_news',
    worstCaseCostMicroUsd: microUsd(1_000n),
  };
  const skillB: CapabilityCompositionNode = {
    id: 'n2',
    kind: 'Skill',
    inputType: 'normalized_news',
    outputType: 'deduped_news',
    worstCaseCostMicroUsd: microUsd(2_500n),
  };

  it('accepts valid DAG within ceiling and computes exact BigInt worst-case cost', () => {
    const res = validateCapabilityComposition(
      [toolA, skillB],
      [{ fromNodeId: 'n1', toNodeId: 'n2' }],
      microUsd(3_500n),
    );
    expect(res).toEqual({
      valid: true,
      nodeCount: 2,
      edgeCount: 1,
      topologicalOrder: ['n1', 'n2'],
      totalWorstCaseCostMicroUsd: microUsd(3_500n),
      ceilingMicroUsd: microUsd(3_500n),
    });
  });

  it('rejects non-executable kinds (Knowledge, Strategy, Model, Runtime), mismatched ports, cycles, >128 nodes, and over-budget DAGs', () => {
    for (const forbiddenKind of ['Knowledge', 'Strategy', 'Model', 'Runtime'] as const) {
      expectOpcError(
        () =>
          validateCapabilityComposition(
            [{ ...toolA, kind: forbiddenKind }],
            [],
            microUsd(10_000n),
          ),
        'VALIDATION_ERROR',
      );
    }

    expectOpcError(
      () =>
        validateCapabilityComposition(
          [toolA, { ...skillB, inputType: 'different_type' }],
          [{ fromNodeId: 'n1', toNodeId: 'n2' }],
          microUsd(10_000n),
        ),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () =>
        validateCapabilityComposition(
          [
            { ...toolA, inputType: 'deduped_news' },
            skillB,
          ],
          [
            { fromNodeId: 'n1', toNodeId: 'n2' },
            { fromNodeId: 'n2', toNodeId: 'n1' },
          ],
          microUsd(10_000n),
        ),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () =>
        validateCapabilityComposition(
          [toolA, skillB],
          [{ fromNodeId: 'n1', toNodeId: 'n2' }],
          microUsd(3_499n),
        ),
      'BUDGET_EXCEEDED',
    );

    const tooMany: CapabilityCompositionNode[] = Array.from({ length: 129 }, (_, idx) => ({
      id: `node-${idx}`,
      kind: 'Tool',
      inputType: 'any',
      outputType: 'any',
      worstCaseCostMicroUsd: microUsd(1n),
    }));
    expectOpcError(
      () => validateCapabilityComposition(tooMany, [], microUsd(1_000n)),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () =>
        validateCapabilityComposition(
          [toolA, skillB],
          [
            { fromNodeId: 'n1', toNodeId: 'n2' },
            { fromNodeId: 'n1', toNodeId: 'n2' },
          ],
          microUsd(10_000n),
        ),
      'VALIDATION_ERROR',
    );
  });
});

describe('validateProfileMetricConservation', () => {
  it('enforces sample conservation and keeps UNKNOWN in passRateBps denominator', () => {
    const summary = validateProfileMetricConservation({
      sampleSize: 10,
      observedPasses: 7,
      unknownCount: 2,
    });
    expect(summary).toEqual({
      sampleSize: 10,
      observedPasses: 7,
      failedCount: 1,
      unknownCount: 2,
      passRateBps: 7_000n,
      unknownRateBps: 2_000n,
    });

    expectOpcError(
      () =>
        validateProfileMetricConservation({
          sampleSize: 10,
          observedPasses: 9,
          unknownCount: 2,
        }),
      'VALIDATION_ERROR',
    );
    expectOpcError(
      () =>
        validateProfileMetricConservation({
          sampleSize: 10,
          observedPasses: 0,
          unknownCount: 11,
        }),
      'VALIDATION_ERROR',
    );
  });
});

describe('analyzePatchEvolutionImpact (Trusted Change-Impact Firewall)', () => {
  it('allows legitimate sandboxed tool/skill paths with distinct 3-domain SoD and matching baselineHash', () => {
    const decision = analyzePatchEvolutionImpact({
      touchedPaths: ['packages/evolution/skills/news-dedupe.md'],
      diffText: [
        'diff --git a/packages/evolution/tools/news-deduper.py b/packages/evolution/tools/news-deduper.py',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/packages/evolution/tools/news-deduper.py',
        '@@ -0,0 +1,2 @@',
        '+def dedupe(items):',
        '+    return items',
      ].join('\n'),
      agentSelfReportedDomains: ['tools/news'],
      baselineHash: 'base-sha-1',
      expectedBaselineHash: 'base-sha-1',
      authorPrincipalId: AUTHOR,
      implementerPrincipalId: IMPLEMENTER,
      evaluatorPrincipalId: EVALUATOR,
      releaseApproverPrincipalId: APPROVER,
    });

    expect(decision).toEqual({
      allowed: true,
      normalizedPaths: [
        'packages/evolution/skills/news-dedupe.md',
        'packages/evolution/tools/news-deduper.py',
      ],
      analyzedDomains: ['packages/evolution/skills', 'packages/evolution/tools'],
    });
  });

  it('catches protected paths smuggled via unified diff, Windows backslashes, traversal, and lineage refs regardless of agent self-report', () => {
    const hiddenKernelDiff = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      diffText: [
        'diff --git a/packages/kernel/src/bus.ts b/packages/kernel/src/bus.ts',
        '--- a/packages/kernel/src/bus.ts',
        '+++ b/packages/kernel/src/bus.ts',
        '@@ -1 +1 @@',
        '-export const x = 1;',
        '+export const x = 2;',
      ].join('\n'),
      agentSelfReportedDomains: ['tools/news'],
      authorPrincipalId: AUTHOR,
    });
    expect(hiddenKernelDiff.allowed).toBe(false);
    if (!hiddenKernelDiff.allowed) {
      expect(hiddenKernelDiff.code).toBe('FORBIDDEN');
      expect(hiddenKernelDiff.violatedDomains).toContain('kernel');
    }

    const protectedTargets = [
      'migrations/0001_m1_kernel.sql',
      'packages/gateway/src/testing/holdout-fixtures.ts',
      'packages/domain/src/authorization.ts',
      'packages/domain/src/commands.ts',
      'packages/domain/src/budget.ts',
      'packages/domain/src/quota.ts',
      'packages/domain/src/org-lifecycle.ts',
      'packages/domain/src/memory-evolution.ts',
      'PACKAGES\\KERNEL\\src\\bus.ts',
      './packages/./domain/src/Verifier-Helper.ts',
      'tools/../../etc/passwd',
      'C:\\Windows\\System32\\drivers\\etc\\hosts',
      '/etc/passwd',
      '   ',
    ];
    for (const target of protectedTargets) {
      const res = analyzePatchEvolutionImpact({
        touchedPaths: [target],
        authorPrincipalId: AUTHOR,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    const protectedLineage = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      lineageTargetRefs: ['packages/domain/src/budget.ts'],
      authorPrincipalId: AUTHOR,
    });
    expect(protectedLineage.allowed).toBe(false);
    if (!protectedLineage.allowed) {
      expect(protectedLineage.code).toBe('FORBIDDEN');
    }

    const emptyPatch = analyzePatchEvolutionImpact({
      touchedPaths: [],
      authorPrincipalId: AUTHOR,
    });
    expect(emptyPatch.allowed).toBe(false);
    if (!emptyPatch.allowed) {
      expect(emptyPatch.code).toBe('FORBIDDEN');
    }

    const quotedProtectedRename = analyzePatchEvolutionImpact({
      diffText: [
        'diff --git "a/packages/domain/src/budget.ts" "b/tools/renamed.ts"',
        'similarity index 100%',
        'rename from packages/domain/src/budget.ts',
        'rename to tools/renamed.ts',
      ].join('\n'),
      authorPrincipalId: AUTHOR,
    });
    expect(quotedProtectedRename.allowed).toBe(false);
    if (!quotedProtectedRename.allowed) {
      expect(quotedProtectedRename.code).toBe('FORBIDDEN');
      expect(quotedProtectedRename.violatedDomains).toContain('budget_ledger');
    }

    const benignHunkWithSqlDashLine = analyzePatchEvolutionImpact({
      diffText: [
        'diff --git a/packages/evolution/tools/query.sql b/packages/evolution/tools/query.sql',
        '--- a/packages/evolution/tools/query.sql',
        '+++ b/packages/evolution/tools/query.sql',
        '@@ -1,2 +1,2 @@',
        '--- old comment',
        '+-- new comment',
        ' SELECT 1;',
      ].join('\n'),
      authorPrincipalId: AUTHOR,
      evaluatorPrincipalId: EVALUATOR,
      releaseApproverPrincipalId: APPROVER,
    });
    expect(benignHunkWithSqlDashLine).toEqual({
      allowed: true,
      normalizedPaths: ['packages/evolution/tools/query.sql'],
      analyzedDomains: ['packages/evolution/tools'],
    });
  });

  it('returns CONFLICT_CAS on baselineHash drift and SEPARATION_OF_DUTIES_VIOLATION on SoD collusion', () => {
    const drifted = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      baselineHash: 'old-hash',
      expectedBaselineHash: 'new-hash',
      authorPrincipalId: AUTHOR,
      implementerPrincipalId: IMPLEMENTER,
      evaluatorPrincipalId: EVALUATOR,
      releaseApproverPrincipalId: APPROVER,
    });
    expect(drifted.allowed).toBe(false);
    if (!drifted.allowed) {
      expect(drifted.code).toBe('CONFLICT_CAS');
    }

    const selfEval = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      authorPrincipalId: AUTHOR,
      implementerPrincipalId: IMPLEMENTER,
      evaluatorPrincipalId: IMPLEMENTER,
    });
    expect(selfEval.allowed).toBe(false);
    if (!selfEval.allowed) {
      expect(selfEval.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }

    const selfApprove = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      authorPrincipalId: AUTHOR,
      implementerPrincipalId: IMPLEMENTER,
      evaluatorPrincipalId: EVALUATOR,
      releaseApproverPrincipalId: EVALUATOR,
    });
    expect(selfApprove.allowed).toBe(false);
    if (!selfApprove.allowed) {
      expect(selfApprove.code).toBe('SEPARATION_OF_DUTIES_VIOLATION');
    }

    const blankBaseline = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      baselineHash: '   ',
      authorPrincipalId: AUTHOR,
    });
    expect(blankBaseline.allowed).toBe(false);
    if (!blankBaseline.allowed) {
      expect(blankBaseline.code).toBe('CONFLICT_CAS');
    }
  });

  it('blocks octal C-escape, inflated hunk, binary differ, Windows trailing dot/space, %XX encoding, mnemonic/arbitrary prefixes, lone CR, unclosed quote, protected core dirs, and URI-schemed lineage bypass PoCs', () => {
    const octalEscapeBypass = analyzePatchEvolutionImpact({
      diffText: [
        'diff --git "a/packages/domain/src/\\142udget.ts" "b/packages/domain/src/\\142udget.ts"',
        '--- "a/packages/domain/src/\\142udget.ts"',
        '+++ "b/packages/domain/src/\\142udget.ts"',
      ].join('\n'),
      authorPrincipalId: AUTHOR,
    });
    expect(octalEscapeBypass.allowed).toBe(false);
    if (!octalEscapeBypass.allowed) {
      expect(octalEscapeBypass.code).toBe('FORBIDDEN');
      expect(octalEscapeBypass.violatedDomains).toContain('budget_ledger');
    }

    const hexOrMalformedEscapes = [
      'diff --git "a/tools/\\x62udget.py" "b/tools/\\x62udget.py"',
      'diff --git "a/tools/\\999.py" "b/tools/\\999.py"',
      'diff --git "a/tools/\\377\\377.py" "b/tools/\\377\\377.py"',
      'diff --git "a/tools/\\n.py" "b/tools/\\n.py"',
      '--- "a/tools/unclosed.py',
      'diff --git a/foo bar b/baz qux',
    ];
    for (const badDiff of hexOrMalformedEscapes) {
      const res = analyzePatchEvolutionImpact({
        diffText: badDiff,
        authorPrincipalId: AUTHOR,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    const validUtf8Quoted = analyzePatchEvolutionImpact({
      diffText: [
        'diff --git "a/packages/evolution/skills/\\344\\270\\255\\346\\226\\207.md" "b/packages/evolution/skills/\\344\\270\\255\\346\\226\\207.md"',
        'new file mode 100644',
        '--- /dev/null',
        '+++ "b/packages/evolution/skills/\\344\\270\\255\\346\\226\\207.md"',
        '@@ -0,0 +1,1 @@',
        '+hello',
      ].join('\n'),
      authorPrincipalId: AUTHOR,
    });
    expect(validUtf8Quoted).toEqual({
      allowed: true,
      normalizedPaths: ['packages/evolution/skills/中文.md'],
      analyzedDomains: ['packages/evolution/skills'],
    });

    const inflatedHunkSwallowing = analyzePatchEvolutionImpact({
      diffText: [
        '--- a/tools/safe.py',
        '+++ b/tools/safe.py',
        '@@ -1,999 +1,999 @@',
        '+ok',
        '--- a/packages/kernel/src/bus.ts',
        '+++ b/packages/kernel/src/bus.ts',
        '@@ -1,1 +1,1 @@',
        '+evil',
      ].join('\n'),
      authorPrincipalId: AUTHOR,
    });
    expect(inflatedHunkSwallowing.allowed).toBe(false);
    if (!inflatedHunkSwallowing.allowed) {
      expect(inflatedHunkSwallowing.code).toBe('FORBIDDEN');
    }

    const balancedHeaderPairInHunk = analyzePatchEvolutionImpact({
      diffText: [
        '--- a/tools/safe.py',
        '+++ b/tools/safe.py',
        '@@ -1,2 +1,2 @@',
        '--- a/packages/kernel/src/bus.ts',
        '+++ b/packages/kernel/src/bus.ts',
        '-pad',
        '+pad',
      ].join('\n'),
      authorPrincipalId: AUTHOR,
    });
    expect(balancedHeaderPairInHunk.allowed).toBe(false);
    if (!balancedHeaderPairInHunk.allowed) {
      expect(balancedHeaderPairInHunk.code).toBe('FORBIDDEN');
    }

    const binaryDifferBypass = analyzePatchEvolutionImpact({
      diffText: 'Binary files a/packages/domain/src/budget.ts and b/packages/domain/src/budget.ts differ',
      authorPrincipalId: AUTHOR,
    });
    expect(binaryDifferBypass.allowed).toBe(false);
    if (!binaryDifferBypass.allowed) {
      expect(binaryDifferBypass.code).toBe('FORBIDDEN');
      expect(binaryDifferBypass.violatedDomains).toContain('budget_ledger');
    }

    const filesDifferBypass = analyzePatchEvolutionImpact({
      diffText: 'Files a/packages/kernel/src/bus.ts and b/packages/kernel/src/bus.ts differ',
      authorPrincipalId: AUTHOR,
    });
    expect(filesDifferBypass.allowed).toBe(false);
    if (!filesDifferBypass.allowed) {
      expect(filesDifferBypass.code).toBe('FORBIDDEN');
      expect(filesDifferBypass.violatedDomains).toContain('kernel');
    }

    const mnemonicAndLoneCrDiffs = [
      '--- i/packages/domain/src/budget.ts\n+++ w/packages/domain/src/budget.ts',
      '--- c/packages/kernel/src/bus.ts\n+++ o/packages/kernel/src/bus.ts',
      '--- a/packages/kernel/src/bus.ts\r+++ b/packages/kernel/src/bus.ts\r@@ -1 +1 @@\r-x\r+y',
    ];
    for (const diffText of mnemonicAndLoneCrDiffs) {
      const res = analyzePatchEvolutionImpact({ diffText, authorPrincipalId: AUTHOR });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    const blockedPaths = [
      'packages/domain./src/budget.ts',
      'packages/kernel /src/bus.ts',
      'tools/.%2e/.%2e/etc/passwd',
      'packages%2fkernel%2fsrc%2fbus.ts',
      'tools/%62udget.py',
      'tools/ctrl\x07char.py',
      'x/packages/domain/src/budget.ts',
      'packages/evolution/src/evolution-pipeline.ts',
      'packages/domain/src/state-machines.ts',
      'packages/shared/src/ids.ts',
      'packages/gateway/src/sandbox/docker-sandbox.ts',
    ];
    for (const path of blockedPaths) {
      const res = analyzePatchEvolutionImpact({
        touchedPaths: [path],
        authorPrincipalId: AUTHOR,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    const blockedLineageRefs = [
      'file:packages/domain/./src/budget.ts',
      'file:///packages/kernel/src/bus.ts',
      'memory:tools/../../etc/passwd',
      'asset:packages%2fkernel%2fbus.ts',
      'kernel:node-1',
    ];
    for (const ref of blockedLineageRefs) {
      const res = analyzePatchEvolutionImpact({
        touchedPaths: ['tools/news/deduper.py'],
        lineageTargetRefs: [ref],
        authorPrincipalId: AUTHOR,
      });
      expect(res.allowed).toBe(false);
      if (!res.allowed) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    const allowedLineageRef = analyzePatchEvolutionImpact({
      touchedPaths: ['tools/news/deduper.py'],
      lineageTargetRefs: ['mem:123', 'cap:news-dedupe'],
      authorPrincipalId: AUTHOR,
    });
    expect(allowedLineageRef.allowed).toBe(true);
  });
});

describe('evaluateAbcExperimentEconomics (exact BigInt full-cost)', () => {
  it('proves net savings with amortized R&D/maintenance while blocking promotion when UNKNOWN/FAIL breaches non-inferiority', () => {
    const report = evaluateAbcExperimentEconomics({
      maxAllowedRegressionBps: 0,
      arms: [
        {
          armCode: 'A_BASELINE',
          role: 'BASELINE',
          sampleCount: 10,
          verifiedPassCount: 10,
          failedCount: 0,
          unknownCount: 0,
          directInferenceMicroUsd: microUsd(400_000n),
          embeddingMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(0n),
          retryFailureMicroUsd: microUsd(50_000n),
          verificationMicroUsd: microUsd(50_000n),
          amortizedRdMicroUsd: microUsd(0n),
          amortizedMaintenanceMicroUsd: microUsd(0n),
          avgLatencyMs: 1200,
        },
        {
          armCode: 'C_PROMOTED_TOOL',
          role: 'VARIANT',
          sampleCount: 10,
          verifiedPassCount: 10,
          failedCount: 0,
          unknownCount: 0,
          directInferenceMicroUsd: microUsd(0n),
          embeddingMicroUsd: microUsd(10_000n),
          toolSandboxMicroUsd: microUsd(20_000n),
          retryFailureMicroUsd: microUsd(0n),
          verificationMicroUsd: microUsd(10_000n),
          amortizedRdMicroUsd: microUsd(60_000n),
          amortizedMaintenanceMicroUsd: microUsd(20_000n),
          avgLatencyMs: 85,
        },
        {
          armCode: 'C_CHEAP_REGRESSED',
          role: 'VARIANT',
          sampleCount: 10,
          verifiedPassCount: 9,
          failedCount: 0,
          unknownCount: 1,
          directInferenceMicroUsd: microUsd(0n),
          embeddingMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(10_000n),
          retryFailureMicroUsd: microUsd(0n),
          verificationMicroUsd: microUsd(10_000n),
          amortizedRdMicroUsd: microUsd(0n),
          amortizedMaintenanceMicroUsd: microUsd(0n),
          avgLatencyMs: 40,
        },
      ],
    });

    expect(report.baseline.totalFullCostMicroUsd).toBe(microUsd(500_000n));
    expect(report.baseline.passRateBps).toBe(10_000n);
    expect(report.baseline.unitVerifiedValueCostMicroUsd).toBe(microUsd(50_000n));

    const armC = report.comparisons.find((c) => c.armCode === 'C_PROMOTED_TOOL');
    expect(armC).toEqual({
      armCode: 'C_PROMOTED_TOOL',
      baselineArmCode: 'A_BASELINE',
      netSavingsMicroUsd: microUsd(380_000n),
      latencyDeltaMs: 1115,
      passRateDeltaBps: 0n,
      nonInferiorityPassed: true,
      promoteEligible: true,
    });

    const armRegressed = report.comparisons.find((c) => c.armCode === 'C_CHEAP_REGRESSED');
    expect(armRegressed).toEqual({
      armCode: 'C_CHEAP_REGRESSED',
      baselineArmCode: 'A_BASELINE',
      netSavingsMicroUsd: microUsd(480_000n),
      latencyDeltaMs: 1160,
      passRateDeltaBps: -1_000n,
      nonInferiorityPassed: false,
      promoteEligible: false,
    });
  });

  it('requires netSavingsMicroUsd > 0n and verifiedPassCount > 0 even when cost is zero or pass rate matches', () => {
    const report = evaluateAbcExperimentEconomics({
      arms: [
        {
          armCode: 'BASE',
          role: 'BASELINE',
          sampleCount: 4,
          verifiedPassCount: 4,
          failedCount: 0,
          unknownCount: 0,
          directInferenceMicroUsd: microUsd(100_000n),
          embeddingMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(0n),
          retryFailureMicroUsd: microUsd(0n),
          verificationMicroUsd: microUsd(0n),
          amortizedRdMicroUsd: microUsd(0n),
          amortizedMaintenanceMicroUsd: microUsd(0n),
          avgLatencyMs: 500,
        },
        {
          armCode: 'BREAK_EVEN',
          role: 'VARIANT',
          sampleCount: 4,
          verifiedPassCount: 4,
          failedCount: 0,
          unknownCount: 0,
          directInferenceMicroUsd: microUsd(100_000n),
          embeddingMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(0n),
          retryFailureMicroUsd: microUsd(0n),
          verificationMicroUsd: microUsd(0n),
          amortizedRdMicroUsd: microUsd(0n),
          amortizedMaintenanceMicroUsd: microUsd(0n),
          avgLatencyMs: 250,
        },
        {
          armCode: 'ZERO_PASS',
          role: 'VARIANT',
          sampleCount: 4,
          verifiedPassCount: 0,
          failedCount: 2,
          unknownCount: 2,
          directInferenceMicroUsd: microUsd(1_000n),
          embeddingMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(0n),
          retryFailureMicroUsd: microUsd(0n),
          verificationMicroUsd: microUsd(0n),
          amortizedRdMicroUsd: microUsd(0n),
          amortizedMaintenanceMicroUsd: microUsd(0n),
          avgLatencyMs: 100,
        },
      ],
    });

    const breakEven = report.comparisons.find((c) => c.armCode === 'BREAK_EVEN');
    expect(breakEven).toMatchObject({
      netSavingsMicroUsd: microUsd(0n),
      nonInferiorityPassed: true,
      promoteEligible: false,
    });

    const zeroPassSummary = report.arms.find((a) => a.armCode === 'ZERO_PASS');
    expect(zeroPassSummary?.unitVerifiedValueCostMicroUsd).toBeNull();
    const zeroPassCmp = report.comparisons.find((c) => c.armCode === 'ZERO_PASS');
    expect(zeroPassCmp).toMatchObject({
      nonInferiorityPassed: false,
      promoteEligible: false,
    });
  });

  it('rejects broken sample conservation or missing/duplicate baseline', () => {
    expectOpcError(
      () =>
        evaluateAbcExperimentEconomics({
          arms: [
            {
              armCode: 'A',
              role: 'BASELINE',
              sampleCount: 5,
              verifiedPassCount: 4,
              failedCount: 1,
              unknownCount: 1,
              directInferenceMicroUsd: microUsd(0n),
              embeddingMicroUsd: microUsd(0n),
              toolSandboxMicroUsd: microUsd(0n),
              retryFailureMicroUsd: microUsd(0n),
              verificationMicroUsd: microUsd(0n),
              amortizedRdMicroUsd: microUsd(0n),
              amortizedMaintenanceMicroUsd: microUsd(0n),
              avgLatencyMs: 10,
            },
          ],
        }),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () =>
        evaluateAbcExperimentEconomics({
          arms: [
            {
              armCode: 'V1',
              role: 'VARIANT',
              sampleCount: 1,
              verifiedPassCount: 1,
              failedCount: 0,
              unknownCount: 0,
              directInferenceMicroUsd: microUsd(0n),
              embeddingMicroUsd: microUsd(0n),
              toolSandboxMicroUsd: microUsd(0n),
              retryFailureMicroUsd: microUsd(0n),
              verificationMicroUsd: microUsd(0n),
              amortizedRdMicroUsd: microUsd(0n),
              amortizedMaintenanceMicroUsd: microUsd(0n),
              avgLatencyMs: 10,
            },
          ],
        }),
      'VALIDATION_ERROR',
    );

    expectOpcError(
      () =>
        evaluateAbcExperimentEconomics({
          arms: [
            {
              armCode: 'BAD',
              role: 'BOGUS' as unknown as 'BASELINE',
              sampleCount: 1,
              verifiedPassCount: 1,
              failedCount: 0,
              unknownCount: 0,
              directInferenceMicroUsd: microUsd(0n),
              embeddingMicroUsd: microUsd(0n),
              toolSandboxMicroUsd: microUsd(0n),
              retryFailureMicroUsd: microUsd(0n),
              verificationMicroUsd: microUsd(0n),
              amortizedRdMicroUsd: microUsd(0n),
              amortizedMaintenanceMicroUsd: microUsd(0n),
              avgLatencyMs: 10,
            },
          ],
        }),
      'VALIDATION_ERROR',
    );
  });
});
