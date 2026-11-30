import {
  OpcError,
  microUsd,
  nonNegativeMicroUsd,
  type MemoryId,
  type MicroUsd,
  type OpcErrorCode,
  type PrincipalId,
} from '@opc/shared';
import {
  PROTECTED_EVOLUTION_DOMAINS,
  evaluateEvolutionFirewall,
  type ProtectedEvolutionDomain,
} from './org-lifecycle.js';
import { assertTransition, buildTransitionMap, type TransitionMap } from './state-machines.js';

export const MEMORY_KINDS = Object.freeze([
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
] as const);

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const EPISTEMIC_TYPES = Object.freeze([
  'Fact',
  'Observation',
  'Hypothesis',
  'Belief',
  'Prediction',
  'Decision',
  'Policy',
] as const);

export type EpistemicType = (typeof EPISTEMIC_TYPES)[number];

export const MEMORY_STATUSES = Object.freeze([
  'CANDIDATE',
  'VERIFIED',
  'PROMOTED',
  'INVALIDATED',
  'ARCHIVED',
  'DELETED',
] as const);

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const LINEAGE_RELATIONS = Object.freeze([
  'DERIVED_FROM',
  'USES',
  'VERIFIES',
  'SUPERSEDES',
  'DELIVERS',
  'TRAINS_ON',
] as const);

export type LineageRelation = (typeof LINEAGE_RELATIONS)[number];

export const CAPABILITY_KINDS = Object.freeze([
  'Agent',
  'Model',
  'Tool',
  'Skill',
  'Workflow',
  'Runtime',
  'Knowledge',
  'Strategy',
] as const);

export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

export const EXECUTABLE_COMPOSITION_CAPABILITY_KINDS = Object.freeze([
  'Tool',
  'Workflow',
  'Agent',
  'Skill',
] as const);

export type ExecutableCompositionCapabilityKind =
  (typeof EXECUTABLE_COMPOSITION_CAPABILITY_KINDS)[number];

export const CAPABILITY_VERSION_STATUSES = Object.freeze([
  'DRAFT',
  'EVALUATING',
  'REJECTED',
  'CANARY',
  'ACTIVE',
  'DEPRECATED',
  'QUARANTINED',
  'RETIRED',
] as const);

export type CapabilityVersionStatus = (typeof CAPABILITY_VERSION_STATUSES)[number];

export const CHANGE_PROPOSAL_STATUSES = Object.freeze([
  'DRAFT',
  'REVIEW',
  'EXPERIMENT',
  'CANARY',
  'ACTIVE',
  'REJECTED',
  'QUARANTINED',
] as const);

export type ChangeProposalStatus = (typeof CHANGE_PROPOSAL_STATUSES)[number];

export const CHANGE_DECISIONS = Object.freeze(['REJECT', 'CANARY', 'PROMOTE', 'REVOKE'] as const);

export type ChangeDecision = (typeof CHANGE_DECISIONS)[number];

export const EVALUATION_VERDICTS = Object.freeze(['PASS', 'FAIL', 'UNKNOWN'] as const);

export type EvaluationVerdict = (typeof EVALUATION_VERDICTS)[number];

export const EXPERIMENT_STATUSES = Object.freeze([
  'DRAFT',
  'FROZEN',
  'RUNNING',
  'COMPLETED',
  'ABORTED',
] as const);

export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];

export const MEMORY_STATUS_TRANSITIONS: TransitionMap<MemoryStatus> =
  buildTransitionMap<MemoryStatus>({
    CANDIDATE: ['VERIFIED', 'INVALIDATED', 'ARCHIVED', 'DELETED'],
    VERIFIED: ['PROMOTED', 'INVALIDATED', 'ARCHIVED', 'DELETED'],
    PROMOTED: ['INVALIDATED', 'ARCHIVED', 'DELETED'],
    INVALIDATED: ['ARCHIVED', 'DELETED'],
    ARCHIVED: ['INVALIDATED', 'DELETED'],
    DELETED: [],
  });

/**
 * Authoritative v4.0 capability version lifecycle transitions.
 * `QUARANTINED` must re-enter `EVALUATING` (never directly `CANARY` or `ACTIVE`).
 */
export const CAPABILITY_VERSION_TRANSITIONS: TransitionMap<CapabilityVersionStatus> =
  buildTransitionMap<CapabilityVersionStatus>({
    DRAFT: ['EVALUATING', 'REJECTED'],
    EVALUATING: ['REJECTED', 'CANARY', 'QUARANTINED'],
    REJECTED: [],
    CANARY: ['ACTIVE', 'QUARANTINED', 'REJECTED'],
    ACTIVE: ['DEPRECATED', 'QUARANTINED'],
    DEPRECATED: ['RETIRED', 'QUARANTINED'],
    QUARANTINED: ['EVALUATING', 'RETIRED'],
    RETIRED: [],
  });

/**
 * Authoritative evolution change proposal transitions.
 * `QUARANTINED` may return to `REVIEW` or `REJECTED`, never directly to `CANARY` or `ACTIVE`.
 */
export const CHANGE_PROPOSAL_TRANSITIONS: TransitionMap<ChangeProposalStatus> =
  buildTransitionMap<ChangeProposalStatus>({
    DRAFT: ['REVIEW', 'REJECTED'],
    REVIEW: ['EXPERIMENT', 'REJECTED', 'QUARANTINED'],
    EXPERIMENT: ['CANARY', 'ACTIVE', 'REJECTED', 'QUARANTINED'],
    CANARY: ['ACTIVE', 'QUARANTINED', 'REJECTED'],
    ACTIVE: ['QUARANTINED'],
    REJECTED: [],
    QUARANTINED: ['REVIEW', 'REJECTED'],
  });

export const EXPERIMENT_STATUS_TRANSITIONS: TransitionMap<ExperimentStatus> =
  buildTransitionMap<ExperimentStatus>({
    DRAFT: ['FROZEN', 'ABORTED'],
    FROZEN: ['RUNNING', 'ABORTED'],
    RUNNING: ['COMPLETED', 'ABORTED'],
    COMPLETED: [],
    ABORTED: [],
  });

/**
 * Validates a `MemoryStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertMemoryStatusTransition(from: MemoryStatus, to: MemoryStatus): void {
  assertTransition('MemoryStatus', MEMORY_STATUS_TRANSITIONS, from, to);
}

/**
 * Validates a `CapabilityVersionStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertCapabilityVersionTransition(
  from: CapabilityVersionStatus,
  to: CapabilityVersionStatus,
): void {
  assertTransition('CapabilityVersionStatus', CAPABILITY_VERSION_TRANSITIONS, from, to);
}

/**
 * Validates a `ChangeProposalStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertChangeProposalTransition(
  from: ChangeProposalStatus,
  to: ChangeProposalStatus,
): void {
  assertTransition('ChangeProposalStatus', CHANGE_PROPOSAL_TRANSITIONS, from, to);
}

/**
 * Validates an `ExperimentStatus` transition, throwing `OpcError('INVALID_STATE_TRANSITION')` if forbidden.
 */
export function assertExperimentStatusTransition(
  from: ExperimentStatus,
  to: ExperimentStatus,
): void {
  assertTransition('ExperimentStatus', EXPERIMENT_STATUS_TRANSITIONS, from, to);
}

export interface BiTemporalMemoryRevisionSnapshot {
  readonly memoryId: MemoryId;
  readonly version: number;
  readonly status: MemoryStatus;
  readonly epistemicType: EpistemicType;
  readonly validFromMs: number;
  readonly validUntilMs: number | null;
  readonly recordedAtMs: number;
  readonly revoked: boolean;
  readonly authorized: boolean;
}

export interface BiTemporalQueryWindow {
  readonly asKnownAtMs: number;
  readonly effectiveAtMs: number;
}

const MEMORY_STATUS_SET: ReadonlySet<string> = new Set(MEMORY_STATUSES);
const EPISTEMIC_TYPE_SET: ReadonlySet<string> = new Set(EPISTEMIC_TYPES);
const EXPERIMENT_ARM_ROLE_SET: ReadonlySet<string> = new Set(['BASELINE', 'VARIANT']);

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertFiniteTimestamp(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative finite timestamp`, {
      field,
      value,
    });
  }
}

function assertPositiveInt(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a positive integer`, {
      field,
      value,
    });
  }
}

function assertNonNegativeInt(field: string, value: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-negative integer`, {
      field,
      value,
    });
  }
}

function assertNonEmptyString(field: string, value: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OpcError('VALIDATION_ERROR', `${field} must be a non-empty string`, {
      field,
      value,
    });
  }
  return value;
}

/**
 * Selects visible memory revisions under strict v4.0 bi-temporal semantics:
 * 1. Filter `recordedAtMs <= query.asKnownAtMs`
 * 2. Pick `max(version)` per `memoryId` FIRST (never fall back past newer `INVALIDATED`/`ARCHIVED`/`DELETED`)
 * 3. Keep only rows where `status === 'PROMOTED'`, `!revoked`, `authorized`, `epistemicType !== 'Policy'`,
 *    and `validFromMs <= effectiveAtMs < validUntilMs` (or `validUntilMs === null`).
 * Returns matches deterministically sorted by `memoryId` (code-unit ascending).
 */
export function selectVisibleMemoryRevisions<T extends BiTemporalMemoryRevisionSnapshot>(
  revisions: readonly T[],
  query: BiTemporalQueryWindow,
): readonly T[] {
  assertFiniteTimestamp('asKnownAtMs', query.asKnownAtMs);
  assertFiniteTimestamp('effectiveAtMs', query.effectiveAtMs);

  const seenVersions = new Set<string>();
  const latestKnownByMemory = new Map<MemoryId, T>();

  for (const rev of revisions) {
    assertNonEmptyString('memoryId', rev.memoryId);
    assertPositiveInt('version', rev.version);
    if (!MEMORY_STATUS_SET.has(rev.status)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid memory status: ${rev.status}`, {
        status: rev.status,
      });
    }
    if (!EPISTEMIC_TYPE_SET.has(rev.epistemicType)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid epistemicType: ${rev.epistemicType}`, {
        epistemicType: rev.epistemicType,
      });
    }
    assertFiniteTimestamp('recordedAtMs', rev.recordedAtMs);
    assertFiniteTimestamp('validFromMs', rev.validFromMs);
    if (rev.validUntilMs !== null) {
      assertFiniteTimestamp('validUntilMs', rev.validUntilMs);
      if (rev.validUntilMs <= rev.validFromMs) {
        throw new OpcError(
          'VALIDATION_ERROR',
          'validUntilMs must be strictly greater than validFromMs',
          {
            memoryId: rev.memoryId,
            version: rev.version,
            validFromMs: rev.validFromMs,
            validUntilMs: rev.validUntilMs,
          },
        );
      }
    }

    const versionKey = `${rev.memoryId}\0${rev.version}`;
    if (seenVersions.has(versionKey)) {
      throw new OpcError('VALIDATION_ERROR', 'Duplicate (memoryId, version) revision snapshot', {
        memoryId: rev.memoryId,
        version: rev.version,
      });
    }
    seenVersions.add(versionKey);

    if (rev.recordedAtMs > query.asKnownAtMs) {
      continue;
    }

    const current = latestKnownByMemory.get(rev.memoryId);
    if (current === undefined || rev.version > current.version) {
      latestKnownByMemory.set(rev.memoryId, rev);
    }
  }

  const visible: T[] = [];
  for (const rev of latestKnownByMemory.values()) {
    if (
      rev.status === 'PROMOTED' &&
      !rev.revoked &&
      rev.authorized &&
      rev.epistemicType !== 'Policy' &&
      rev.validFromMs <= query.effectiveAtMs &&
      (rev.validUntilMs === null || query.effectiveAtMs < rev.validUntilMs)
    ) {
      visible.push(rev);
    }
  }

  visible.sort((a, b) => compareCodeUnits(a.memoryId, b.memoryId));
  return visible;
}

export const DEFAULT_RRF_K = 60;

export interface HybridRrfOptions {
  readonly k?: number;
  readonly limit?: number;
}

export interface HybridRrfEntry {
  readonly ref: string;
  readonly rank: number;
  readonly denseRank: number | null;
  readonly lexicalRank: number | null;
  readonly scoreNum: bigint;
  readonly scoreDen: bigint;
  readonly score: number;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function collectBestRanks(refs: readonly string[], listName: string): Map<string, number> {
  const ranks = new Map<string, number>();
  for (let idx = 0; idx < refs.length; idx += 1) {
    const ref = refs[idx];
    if (ref === undefined || ref.trim().length === 0) {
      throw new OpcError('VALIDATION_ERROR', `${listName} contains an empty ref`, {
        listName,
        index: idx,
      });
    }
    if (!ranks.has(ref)) {
      ranks.set(ref, idx + 1);
    }
  }
  return ranks;
}

/**
 * Deterministic exact rational Reciprocal Rank Fusion:
 * `score(ref) = sum(1 / (k + rank))` using reduced `BigInt` fractions and code-unit tie-breaking.
 */
export function fuseHybridRrf(
  denseRankedRefs: readonly string[],
  lexicalRankedRefs: readonly string[],
  options?: HybridRrfOptions,
): readonly HybridRrfEntry[] {
  const k = options?.k ?? DEFAULT_RRF_K;
  assertPositiveInt('k', k);

  if (options?.limit !== undefined) {
    assertNonNegativeInt('limit', options.limit);
  }

  const denseRanks = collectBestRanks(denseRankedRefs, 'denseRankedRefs');
  const lexicalRanks = collectBestRanks(lexicalRankedRefs, 'lexicalRankedRefs');

  if (options?.limit === 0) {
    return [];
  }

  const allRefs = new Set<string>([...denseRanks.keys(), ...lexicalRanks.keys()]);
  const kBig = BigInt(k);

  interface UnrankedEntry {
    readonly ref: string;
    readonly denseRank: number | null;
    readonly lexicalRank: number | null;
    readonly scoreNum: bigint;
    readonly scoreDen: bigint;
  }

  const entries: UnrankedEntry[] = [];
  for (const ref of allRefs) {
    const denseRank = denseRanks.get(ref) ?? null;
    const lexicalRank = lexicalRanks.get(ref) ?? null;

    let rawNum: bigint;
    let rawDen: bigint;

    if (denseRank !== null && lexicalRank !== null) {
      const d1 = kBig + BigInt(denseRank);
      const d2 = kBig + BigInt(lexicalRank);
      rawNum = d1 + d2;
      rawDen = d1 * d2;
    } else {
      const singleRank = denseRank ?? lexicalRank!;
      rawNum = 1n;
      rawDen = kBig + BigInt(singleRank);
    }

    const divisor = gcdBigInt(rawNum, rawDen);
    entries.push({
      ref,
      denseRank,
      lexicalRank,
      scoreNum: rawNum / divisor,
      scoreDen: rawDen / divisor,
    });
  }

  entries.sort((a, b) => {
    const left = a.scoreNum * b.scoreDen;
    const right = b.scoreNum * a.scoreDen;
    if (left > right) {
      return -1;
    }
    if (left < right) {
      return 1;
    }
    return compareCodeUnits(a.ref, b.ref);
  });

  const sliced = options?.limit !== undefined ? entries.slice(0, options.limit) : entries;
  return sliced.map((entry, idx) => ({
    ref: entry.ref,
    rank: idx + 1,
    denseRank: entry.denseRank,
    lexicalRank: entry.lexicalRank,
    scoreNum: entry.scoreNum,
    scoreDen: entry.scoreDen,
    score: Number(entry.scoreNum) / Number(entry.scoreDen),
  }));
}

export const DEFAULT_MAX_LINEAGE_NODES = 4096;

export const DEFAULT_ACYCLIC_LINEAGE_RELATIONS: readonly LineageRelation[] = Object.freeze([
  'USES',
  'DERIVED_FROM',
]);

export const DEFAULT_IMPACT_LINEAGE_RELATIONS: readonly LineageRelation[] = Object.freeze([
  'DERIVED_FROM',
  'USES',
  'TRAINS_ON',
]);

export interface LineageEdgeSnapshot {
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly relation: LineageRelation;
}

export interface LineageTraversalOptions {
  readonly maxNodes?: number;
  readonly acyclicRelations?: readonly LineageRelation[];
  readonly impactRelations?: readonly LineageRelation[];
}

export interface LineageClosureResult {
  readonly rootRef: string;
  readonly complete: boolean;
  readonly overflowed: boolean;
  readonly impactedRefs: readonly string[];
}

const LINEAGE_RELATION_SET: ReadonlySet<string> = new Set(LINEAGE_RELATIONS);

/**
 * Iterative Kahn topological sort returning sorted order on DAGs, or `null` when any cycle exists.
 */
function kahnTopologicalSort(
  nodeIds: readonly string[],
  adjacency: ReadonlyMap<string, readonly string[]>,
  inDegree: Map<string, number>,
): string[] | null {
  const queue: string[] = [];
  for (const id of nodeIds) {
    if ((inDegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }
  queue.sort(compareCodeUnits);

  const order: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    order.push(current);

    const neighbors = adjacency.get(current);
    if (neighbors === undefined) {
      continue;
    }
    for (const next of neighbors) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
      }
    }
  }

  return order.length === nodeIds.length ? order : null;
}

/**
 * Validates lineage graph integrity and performs bounded reverse-impact traversal from `rootRef`.
 *
 * Edge direction contract:
 * An edge `{ sourceRef: derived, targetRef: upstream, relation }` means `derived` depends on
 * (`DERIVED_FROM`, `USES`, or `TRAINS_ON`) `upstream`. Therefore revoking `upstream` (`rootRef`)
 * traverses reverse edges `targetRef -> sourceRef` to find all transitively impacted downstream assets.
 *
 * Rejects self-edges and cycles on `acyclicRelations` (default `['USES', 'DERIVED_FROM']`) with
 * `OpcError('VALIDATION_ERROR')`. If impacted downstream nodes exceed `maxNodes` (default `4096`),
 * fails closed by returning `{ complete: false, overflowed: true, impactedRefs }`.
 */
export function validateLineageTraversal(
  edges: readonly LineageEdgeSnapshot[],
  rootRef: string,
  options?: LineageTraversalOptions,
): LineageClosureResult {
  assertNonEmptyString('rootRef', rootRef);

  const maxNodes = options?.maxNodes ?? DEFAULT_MAX_LINEAGE_NODES;
  assertPositiveInt('maxNodes', maxNodes);

  const acyclicList = options?.acyclicRelations ?? DEFAULT_ACYCLIC_LINEAGE_RELATIONS;
  const impactList = options?.impactRelations ?? DEFAULT_IMPACT_LINEAGE_RELATIONS;
  for (const rel of acyclicList) {
    if (!LINEAGE_RELATION_SET.has(rel)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid lineage relation: ${rel}`, { relation: rel });
    }
  }
  for (const rel of impactList) {
    if (!LINEAGE_RELATION_SET.has(rel)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid lineage relation: ${rel}`, { relation: rel });
    }
  }

  const acyclicSet = new Set<LineageRelation>(acyclicList);
  const impactSet = new Set<LineageRelation>(impactList);

  const acyclicNodes = new Set<string>();
  const acyclicAdj = new Map<string, string[]>();
  const acyclicInDegree = new Map<string, number>();
  const reverseImpactAdj = new Map<string, string[]>();

  for (const edge of edges) {
    assertNonEmptyString('sourceRef', edge.sourceRef);
    assertNonEmptyString('targetRef', edge.targetRef);
    if (!LINEAGE_RELATION_SET.has(edge.relation)) {
      throw new OpcError('VALIDATION_ERROR', `Invalid lineage relation: ${edge.relation}`, {
        relation: edge.relation,
      });
    }
    if (edge.sourceRef === edge.targetRef) {
      throw new OpcError('VALIDATION_ERROR', 'Self-referential lineage edge is forbidden', {
        ref: edge.sourceRef,
        relation: edge.relation,
      });
    }

    if (acyclicSet.has(edge.relation)) {
      acyclicNodes.add(edge.sourceRef);
      acyclicNodes.add(edge.targetRef);
      if (!acyclicInDegree.has(edge.sourceRef)) {
        acyclicInDegree.set(edge.sourceRef, 0);
      }
      acyclicInDegree.set(edge.targetRef, (acyclicInDegree.get(edge.targetRef) ?? 0) + 1);
      const list = acyclicAdj.get(edge.sourceRef);
      if (list !== undefined) {
        list.push(edge.targetRef);
      } else {
        acyclicAdj.set(edge.sourceRef, [edge.targetRef]);
      }
    }

    if (impactSet.has(edge.relation)) {
      const impactedList = reverseImpactAdj.get(edge.targetRef);
      if (impactedList !== undefined) {
        impactedList.push(edge.sourceRef);
      } else {
        reverseImpactAdj.set(edge.targetRef, [edge.sourceRef]);
      }
    }
  }

  if (acyclicNodes.size > 0) {
    const sortedAcyclicNodes = [...acyclicNodes].sort(compareCodeUnits);
    const topo = kahnTopologicalSort(sortedAcyclicNodes, acyclicAdj, acyclicInDegree);
    if (topo === null) {
      throw new OpcError('VALIDATION_ERROR', 'Cycle detected in acyclic lineage relations', {
        acyclicRelations: [...acyclicSet],
      });
    }
  }

  for (const neighbors of reverseImpactAdj.values()) {
    neighbors.sort(compareCodeUnits);
  }

  const visited = new Set<string>([rootRef]);
  const queue: string[] = [rootRef];
  const impactedRefs: string[] = [];
  let head = 0;

  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;

    const downstream = reverseImpactAdj.get(current);
    if (downstream === undefined) {
      continue;
    }

    for (const nextRef of downstream) {
      if (visited.has(nextRef)) {
        continue;
      }
      if (impactedRefs.length >= maxNodes) {
        return {
          rootRef,
          complete: false,
          overflowed: true,
          impactedRefs,
        };
      }
      visited.add(nextRef);
      impactedRefs.push(nextRef);
      queue.push(nextRef);
    }
  }

  return {
    rootRef,
    complete: true,
    overflowed: false,
    impactedRefs,
  };
}

export const MAX_CAPABILITY_COMPOSITION_NODES = 128;

export interface CapabilityCompositionNode {
  readonly id: string;
  readonly kind: CapabilityKind;
  readonly inputType: string;
  readonly outputType: string;
  readonly worstCaseCostMicroUsd: MicroUsd;
}

export interface CapabilityCompositionEdge {
  readonly fromNodeId: string;
  readonly toNodeId: string;
}

export interface CapabilityCompositionOptions {
  readonly maxNodes?: number;
}

export interface CapabilityCompositionResult {
  readonly valid: true;
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly topologicalOrder: readonly string[];
  readonly totalWorstCaseCostMicroUsd: MicroUsd;
  readonly ceilingMicroUsd: MicroUsd;
}

const CAPABILITY_KIND_SET: ReadonlySet<string> = new Set(CAPABILITY_KINDS);
const EXECUTABLE_KIND_SET: ReadonlySet<string> = new Set(EXECUTABLE_COMPOSITION_CAPABILITY_KINDS);

/**
 * Validates an executable capability DAG composition:
 * - `nodes.length <= maxNodes` (ceiling `128`)
 * - Executable nodes restricted strictly to `Tool | Workflow | Agent | Skill`
 * - Unique IDs, valid edge endpoints, no self-loops, DAG acyclicity
 * - Exact port type compatibility (`fromNode.outputType === toNode.inputType`)
 * - Exact `BigInt` worst-case cost sum within `ceilingMicroUsd`.
 */
export function validateCapabilityComposition(
  nodes: readonly CapabilityCompositionNode[],
  edges: readonly CapabilityCompositionEdge[],
  ceilingMicroUsd: MicroUsd,
  options?: CapabilityCompositionOptions,
): CapabilityCompositionResult {
  const validCeiling = nonNegativeMicroUsd(ceilingMicroUsd);
  const maxNodes = options?.maxNodes ?? MAX_CAPABILITY_COMPOSITION_NODES;

  if (
    typeof maxNodes !== 'number' ||
    !Number.isInteger(maxNodes) ||
    maxNodes < 1 ||
    maxNodes > MAX_CAPABILITY_COMPOSITION_NODES
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `maxNodes must be an integer between 1 and ${MAX_CAPABILITY_COMPOSITION_NODES}`,
      { maxNodes },
    );
  }

  if (nodes.length > maxNodes) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Capability composition exceeds maximum node count (${nodes.length} > ${maxNodes})`,
      { nodeCount: nodes.length, maxNodes },
    );
  }

  const nodeMap = new Map<string, CapabilityCompositionNode>();
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  let totalCost = 0n;

  for (const node of nodes) {
    const nodeId = assertNonEmptyString('node.id', node.id);
    if (nodeMap.has(nodeId)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate capability composition node ID: ${nodeId}`, {
        nodeId,
      });
    }
    if (!CAPABILITY_KIND_SET.has(node.kind) || !EXECUTABLE_KIND_SET.has(node.kind)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Capability kind '${node.kind}' cannot be executed as a workflow composition node`,
        { nodeId, kind: node.kind },
      );
    }
    assertNonEmptyString('node.inputType', node.inputType);
    assertNonEmptyString('node.outputType', node.outputType);
    const nodeCost = nonNegativeMicroUsd(node.worstCaseCostMicroUsd);

    nodeMap.set(nodeId, node);
    adjacency.set(nodeId, []);
    inDegree.set(nodeId, 0);
    totalCost += nodeCost;
  }

  const seenEdges = new Set<string>();
  for (const edge of edges) {
    const fromId = assertNonEmptyString('edge.fromNodeId', edge.fromNodeId);
    const toId = assertNonEmptyString('edge.toNodeId', edge.toNodeId);
    const fromNode = nodeMap.get(fromId);
    const toNode = nodeMap.get(toId);
    if (fromNode === undefined || toNode === undefined) {
      throw new OpcError('VALIDATION_ERROR', 'Capability composition edge references unknown node', {
        fromNodeId: fromId,
        toNodeId: toId,
      });
    }
    if (fromId === toId) {
      throw new OpcError('VALIDATION_ERROR', 'Self-loop edge is forbidden in capability composition', {
        nodeId: fromId,
      });
    }
    const edgeKey = `${fromId}\0${toId}`;
    if (seenEdges.has(edgeKey)) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Duplicate capability composition edge: ${fromId} -> ${toId}`,
        { fromNodeId: fromId, toNodeId: toId },
      );
    }
    seenEdges.add(edgeKey);
    if (fromNode.outputType !== toNode.inputType) {
      throw new OpcError(
        'VALIDATION_ERROR',
        `Port type mismatch on edge ${fromId} -> ${toId}: ${fromNode.outputType} !== ${toNode.inputType}`,
        {
          fromNodeId: fromId,
          toNodeId: toId,
          outputType: fromNode.outputType,
          inputType: toNode.inputType,
        },
      );
    }
    adjacency.get(fromId)!.push(toId);
    inDegree.set(toId, (inDegree.get(toId) ?? 0) + 1);
  }

  for (const neighbors of adjacency.values()) {
    neighbors.sort(compareCodeUnits);
  }

  const topologicalOrder = kahnTopologicalSort(
    [...nodeMap.keys()].sort(compareCodeUnits),
    adjacency,
    inDegree,
  );
  if (topologicalOrder === null) {
    throw new OpcError('VALIDATION_ERROR', 'Capability composition contains a cycle');
  }

  const totalWorstCaseCostMicroUsd = microUsd(totalCost);
  if (totalWorstCaseCostMicroUsd > validCeiling) {
    throw new OpcError(
      'BUDGET_EXCEEDED',
      `Capability composition worst-case cost (${totalWorstCaseCostMicroUsd.toString()}) exceeds ceiling (${validCeiling.toString()})`,
      {
        totalWorstCaseCostMicroUsd: totalWorstCaseCostMicroUsd.toString(),
        ceilingMicroUsd: validCeiling.toString(),
      },
    );
  }

  return {
    valid: true,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    topologicalOrder,
    totalWorstCaseCostMicroUsd,
    ceilingMicroUsd: validCeiling,
  };
}

export interface ProfileMetricInput {
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly unknownCount: number;
}

export interface ProfileMetricSummary {
  readonly sampleSize: number;
  readonly observedPasses: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly passRateBps: bigint;
  readonly unknownRateBps: bigint;
}

/**
 * Validates closed sample conservation and computes basis-point pass rates keeping `UNKNOWN`
 * strictly in the `sampleSize` denominator.
 */
export function validateProfileMetricConservation(
  metric: ProfileMetricInput,
): ProfileMetricSummary {
  assertNonNegativeInt('sampleSize', metric.sampleSize);
  assertNonNegativeInt('observedPasses', metric.observedPasses);
  assertNonNegativeInt('unknownCount', metric.unknownCount);

  if (metric.unknownCount > metric.sampleSize) {
    throw new OpcError('VALIDATION_ERROR', 'unknownCount cannot exceed sampleSize', {
      sampleSize: metric.sampleSize,
      unknownCount: metric.unknownCount,
    });
  }
  const maxPossiblePasses = metric.sampleSize - metric.unknownCount;
  if (metric.observedPasses > maxPossiblePasses) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'observedPasses cannot exceed sampleSize - unknownCount',
      {
        sampleSize: metric.sampleSize,
        observedPasses: metric.observedPasses,
        unknownCount: metric.unknownCount,
      },
    );
  }

  const failedCount = metric.sampleSize - metric.observedPasses - metric.unknownCount;
  const passRateBps =
    metric.sampleSize === 0
      ? 0n
      : (BigInt(metric.observedPasses) * 10_000n) / BigInt(metric.sampleSize);
  const unknownRateBps =
    metric.sampleSize === 0
      ? 0n
      : (BigInt(metric.unknownCount) * 10_000n) / BigInt(metric.sampleSize);

  return {
    sampleSize: metric.sampleSize,
    observedPasses: metric.observedPasses,
    failedCount,
    unknownCount: metric.unknownCount,
    passRateBps,
    unknownRateBps,
  };
}

export interface PatchEvolutionImpactInput {
  readonly touchedPaths?: readonly string[];
  readonly diffText?: string;
  readonly lineageTargetRefs?: readonly string[];
  /**
   * Untrusted agent claim field kept purely to ensure callers/tests passing self-reports
   * can never downgrade or bypass actual diff/path inspection.
   */
  readonly agentSelfReportedDomains?: readonly string[];
  readonly baselineHash?: string;
  readonly expectedBaselineHash?: string;
  readonly authorPrincipalId?: PrincipalId;
  readonly implementerPrincipalId?: PrincipalId;
  readonly evaluatorPrincipalId?: PrincipalId;
  readonly releaseApproverPrincipalId?: PrincipalId;
}

export type PatchEvolutionImpactDecision =
  | {
      readonly allowed: true;
      readonly normalizedPaths: readonly string[];
      readonly analyzedDomains: readonly string[];
    }
  | {
      readonly allowed: false;
      readonly code: Extract<
        OpcErrorCode,
        'FORBIDDEN' | 'CONFLICT_CAS' | 'SEPARATION_OF_DUTIES_VIOLATION'
      >;
      readonly reason: string;
      readonly violatedPaths?: readonly string[];
      readonly violatedDomains?: readonly ProtectedEvolutionDomain[];
      readonly normalizedPaths: readonly string[];
    };

const PROTOTYPE_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);

const PROTECTED_DOMAIN_SET: ReadonlySet<string> = new Set(PROTECTED_EVOLUTION_DOMAINS);

const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;
const UNIFIED_HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const ASCII_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const PERCENT_ENCODING_REGEX = /%[0-9a-fA-F]{2}/;
const GIT_DIFF_PREFIX_REGEX = /^[abicow]\//;
const LINEAGE_SCHEME_REGEX = /^([a-zA-Z][a-zA-Z0-9+.-]+):(.*)$/;

const utf8Encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });

function findClosingQuote(input: string): number {
  for (let i = 1; i < input.length; i += 1) {
    if (input[i] === '\\') {
      i += 1;
      continue;
    }
    if (input[i] === '"') {
      return i;
    }
  }
  return -1;
}

/**
 * Decodes a git C-quoted path in a single UTF-8 byte pass.
 * Rejects unclosed quotes, unrecognized escapes, invalid octal sequences,
 * invalid UTF-8 byte sequences, and ASCII control characters (`[\x00-\x1f\x7f]`).
 */
function decodeGitQuotedPath(token: string): string | null {
  if (token.length < 2 || !token.startsWith('"') || !token.endsWith('"')) {
    return null;
  }
  const inner = token.slice(1, -1);
  const bytes: number[] = [];

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ASCII_CONTROL_CHAR_REGEX.test(ch)) {
      return null;
    }
    if (ch !== '\\') {
      for (const byte of utf8Encoder.encode(ch)) {
        bytes.push(byte);
      }
      continue;
    }

    if (i + 1 >= inner.length) {
      return null;
    }
    const esc = inner[i + 1]!;
    if (esc === '\\') {
      bytes.push(0x5c);
      i += 1;
      continue;
    }
    if (esc === '"') {
      bytes.push(0x22);
      i += 1;
      continue;
    }
    if (esc >= '0' && esc <= '7') {
      const oct = inner.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(oct)) {
        return null;
      }
      const byteVal = Number.parseInt(oct, 8);
      if (byteVal > 255 || byteVal < 0x20 || byteVal === 0x7f) {
        return null;
      }
      bytes.push(byteVal);
      i += 3;
      continue;
    }
    // Reject control escapes (\n, \r, \t, \a, \b, \f, \v) and unrecognized escapes (\x, \u, etc.)
    return null;
  }

  let decoded: string;
  try {
    decoded = utf8FatalDecoder.decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
  if (ASCII_CONTROL_CHAR_REGEX.test(decoded)) {
    return null;
  }
  return decoded;
}

function readNextGitToken(
  input: string,
): { readonly ok: true; readonly token: string; readonly rest: string } | { readonly ok: false } {
  const trimmed = input.trimStart();
  if (trimmed.length === 0) {
    return { ok: false };
  }
  if (trimmed.startsWith('"')) {
    const closing = findClosingQuote(trimmed);
    if (closing <= 0) {
      return { ok: false };
    }
    const decoded = decodeGitQuotedPath(trimmed.slice(0, closing + 1));
    if (decoded === null) {
      return { ok: false };
    }
    return {
      ok: true,
      token: decoded,
      rest: trimmed.slice(closing + 1),
    };
  }
  const spaceIdx = trimmed.search(/\s/);
  if (spaceIdx < 0) {
    return { ok: true, token: trimmed, rest: '' };
  }
  return {
    ok: true,
    token: trimmed.slice(0, spaceIdx),
    rest: trimmed.slice(spaceIdx),
  };
}

function stripGitDiffPrefix(path: string): string {
  return path.replace(GIT_DIFF_PREFIX_REGEX, '');
}

function parseDiffHeaderPath(
  rawRest: string,
): { readonly ok: true; readonly path: string | null } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawRest.trimStart();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Empty diff file header path' };
  }

  let candidate: string;
  if (trimmed.startsWith('"')) {
    const closing = findClosingQuote(trimmed);
    if (closing <= 0) {
      return { ok: false, reason: 'Unclosed quote in diff file header' };
    }
    const afterQuote = trimmed.slice(closing + 1);
    if (afterQuote.length > 0 && !afterQuote.startsWith('\t') && afterQuote.trim().length > 0) {
      return { ok: false, reason: 'Unexpected trailing tokens after quoted diff header path' };
    }
    const decoded = decodeGitQuotedPath(trimmed.slice(0, closing + 1));
    if (decoded === null) {
      return { ok: false, reason: 'Invalid escape sequence in quoted diff header path' };
    }
    candidate = decoded;
  } else {
    const tabIdx = trimmed.indexOf('\t');
    candidate = (tabIdx >= 0 ? trimmed.slice(0, tabIdx) : trimmed).trimEnd();
  }

  if (candidate.length === 0) {
    return { ok: false, reason: 'Blank diff header path' };
  }
  if (candidate === '/dev/null') {
    return { ok: true, path: null };
  }
  return { ok: true, path: stripGitDiffPrefix(candidate) };
}

function parseDiffGitLine(
  rawRest: string,
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly reason: string } {
  const trimmed = rawRest.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Empty diff --git header' };
  }

  if (trimmed.includes('"')) {
    const first = readNextGitToken(trimmed);
    if (!first.ok) {
      return { ok: false, reason: 'Malformed or unclosed quoted token in diff --git header' };
    }
    const second = readNextGitToken(first.rest);
    if (!second.ok || second.rest.trim().length > 0) {
      return { ok: false, reason: 'Malformed second token in diff --git header' };
    }
    return {
      ok: true,
      paths: [stripGitDiffPrefix(first.token), stripGitDiffPrefix(second.token)],
    };
  }

  const parts = trimmed.split(/\s+/);
  if (parts.length === 2) {
    return {
      ok: true,
      paths: [stripGitDiffPrefix(parts[0]!), stripGitDiffPrefix(parts[1]!)],
    };
  }

  for (const prefix2 of ['b/', 'w/', 'o/'] as const) {
    const marker = ` ${prefix2}`;
    let searchFrom = 0;
    while (searchFrom < trimmed.length) {
      const midIdx = trimmed.indexOf(marker, searchFrom);
      if (midIdx < 0) {
        break;
      }
      const leftRaw = trimmed.slice(0, midIdx);
      const rightRaw = trimmed.slice(midIdx + 1);
      if (GIT_DIFF_PREFIX_REGEX.test(leftRaw) && GIT_DIFF_PREFIX_REGEX.test(rightRaw)) {
        const left = stripGitDiffPrefix(leftRaw);
        const right = stripGitDiffPrefix(rightRaw);
        if (left.length > 0 && left === right) {
          return { ok: true, paths: [left, right] };
        }
      }
      searchFrom = midIdx + 1;
    }
  }

  return { ok: false, reason: 'Ambiguous or unparseable diff --git header' };
}

function parseFilesDifferLine(
  body: string,
): { readonly ok: true; readonly paths: readonly string[] } | { readonly ok: false; readonly reason: string } {
  if (body.length === 0) {
    return { ok: false, reason: 'Empty Files/Binary files differ header' };
  }

  const collectNonNull = (left: string, right: string): string[] => {
    const out: string[] = [];
    if (left !== '/dev/null') {
      out.push(stripGitDiffPrefix(left));
    }
    if (right !== '/dev/null') {
      out.push(stripGitDiffPrefix(right));
    }
    return out;
  };

  if (body.startsWith('"')) {
    const first = readNextGitToken(body);
    if (!first.ok || !first.rest.startsWith(' and ')) {
      return { ok: false, reason: 'Malformed quoted left path in differ header' };
    }
    const rightRaw = first.rest.slice(' and '.length);
    if (rightRaw.startsWith('"')) {
      const second = readNextGitToken(rightRaw);
      if (!second.ok || second.rest.trim().length > 0) {
        return { ok: false, reason: 'Malformed quoted right path in differ header' };
      }
      return { ok: true, paths: collectNonNull(first.token, second.token) };
    }
    if (rightRaw.includes('"')) {
      return { ok: false, reason: 'Unbalanced quote in differ header right path' };
    }
    if (rightRaw.trim().length === 0) {
      return { ok: false, reason: 'Missing right path in differ header' };
    }
    return { ok: true, paths: collectNonNull(first.token, rightRaw) };
  }

  const parts = body.split(' and ');
  if (parts.length === 2) {
    const leftRaw = parts[0]!;
    const rightRaw = parts[1]!;
    if (rightRaw.startsWith('"')) {
      const second = readNextGitToken(rightRaw);
      if (!second.ok || second.rest.trim().length > 0) {
        return { ok: false, reason: 'Malformed quoted right path in differ header' };
      }
      return { ok: true, paths: collectNonNull(leftRaw, second.token) };
    }
    if (leftRaw.includes('"') || rightRaw.includes('"')) {
      return { ok: false, reason: 'Malformed quote in differ header' };
    }
    if (leftRaw.length === 0 || rightRaw.length === 0) {
      return { ok: false, reason: 'Empty side in differ header' };
    }
    return { ok: true, paths: collectNonNull(leftRaw, rightRaw) };
  }

  return { ok: false, reason: 'Ambiguous or unparseable differ header' };
}

type DiffExtractResult =
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly reason: string };

function extractDiffTouchedPathsStrict(diffText: string): DiffExtractResult {
  const lines = diffText.split(/\r\n|\n|\r/);
  const extracted: string[] = [];
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;

    if (line.startsWith('diff --git ')) {
      if (inHunk && (oldRemaining !== 0 || newRemaining !== 0)) {
        return {
          ok: false,
          reason: 'Malformed unified diff: hunk line counts did not balance before diff --git header',
        };
      }
      inHunk = false;
      oldRemaining = 0;
      newRemaining = 0;
      const parsed = parseDiffGitLine(line.slice('diff --git '.length));
      if (!parsed.ok) {
        return parsed;
      }
      extracted.push(...parsed.paths);
      continue;
    }

    if (line.startsWith('diff --')) {
      return { ok: false, reason: 'Unsupported or malformed diff header' };
    }

    if (inHunk && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith('@@')) {
        return {
          ok: false,
          reason: 'Malformed unified diff: encountered hunk header before previous hunk balanced',
        };
      }
      const nextLine = lines[i + 1];
      if (line.startsWith('--- ') && nextLine !== undefined && nextLine.startsWith('+++ ')) {
        return {
          ok: false,
          reason: 'Malformed unified diff: encountered file header pair inside active hunk',
        };
      }
      if (line.startsWith('-')) {
        if (oldRemaining === 0) {
          return { ok: false, reason: 'Malformed unified diff: excess removed lines in hunk' };
        }
        oldRemaining -= 1;
        inHunk = oldRemaining > 0 || newRemaining > 0;
        continue;
      }
      if (line.startsWith('+')) {
        if (newRemaining === 0) {
          return { ok: false, reason: 'Malformed unified diff: excess added lines in hunk' };
        }
        newRemaining -= 1;
        inHunk = oldRemaining > 0 || newRemaining > 0;
        continue;
      }
      if (line.startsWith(' ')) {
        if (oldRemaining === 0 || newRemaining === 0) {
          return { ok: false, reason: 'Malformed unified diff: excess context lines in hunk' };
        }
        oldRemaining -= 1;
        newRemaining -= 1;
        inHunk = oldRemaining > 0 || newRemaining > 0;
        continue;
      }
      if (line === '\\ No newline at end of file') {
        continue;
      }
      return { ok: false, reason: 'Malformed unified diff: unexpected line inside active hunk' };
    }

    if (line.startsWith('@@')) {
      const hunkMatch = UNIFIED_HUNK_HEADER.exec(line);
      if (hunkMatch === null) {
        return { ok: false, reason: 'Malformed unified diff hunk header' };
      }
      oldRemaining = Number.parseInt(hunkMatch[2] ?? '1', 10);
      newRemaining = Number.parseInt(hunkMatch[4] ?? '1', 10);
      inHunk = oldRemaining > 0 || newRemaining > 0;
      continue;
    }

    if (line.startsWith('--- ')) {
      const parsed = parseDiffHeaderPath(line.slice(4));
      if (!parsed.ok) {
        return parsed;
      }
      if (parsed.path !== null) {
        extracted.push(parsed.path);
      }
      continue;
    }

    if (line.startsWith('+++ ')) {
      const parsed = parseDiffHeaderPath(line.slice(4));
      if (!parsed.ok) {
        return parsed;
      }
      if (parsed.path !== null) {
        extracted.push(parsed.path);
      }
      continue;
    }

    if (line.startsWith('Binary files ') || line.startsWith('Files ')) {
      if (!line.endsWith(' differ')) {
        return { ok: false, reason: 'Malformed Binary/Files differ header' };
      }
      const prefixLen = line.startsWith('Binary files ')
        ? 'Binary files '.length
        : 'Files '.length;
      const parsed = parseFilesDifferLine(line.slice(prefixLen, line.length - ' differ'.length));
      if (!parsed.ok) {
        return parsed;
      }
      extracted.push(...parsed.paths);
      continue;
    }

    for (const prefix of ['rename from ', 'rename to ', 'copy from ', 'copy to '] as const) {
      if (line.startsWith(prefix)) {
        const raw = line.slice(prefix.length);
        if (raw.trim().length === 0) {
          return { ok: false, reason: `Empty path in ${prefix.trim()} header` };
        }
        let pathValue: string;
        if (raw.startsWith('"')) {
          const decoded = decodeGitQuotedPath(raw);
          if (decoded === null) {
            return { ok: false, reason: `Malformed quoted path in ${prefix.trim()} header` };
          }
          pathValue = decoded;
        } else {
          if (raw.includes('"')) {
            return { ok: false, reason: `Malformed quote in ${prefix.trim()} header` };
          }
          pathValue = raw;
        }
        if (pathValue !== '/dev/null') {
          extracted.push(pathValue);
        }
        break;
      }
    }
  }

  if (inHunk && (oldRemaining !== 0 || newRemaining !== 0)) {
    return {
      ok: false,
      reason: 'Malformed unified diff: hunk line counts did not balance before EOF',
    };
  }

  return { ok: true, paths: extracted };
}

/**
 * Extracts touched file paths from git/unified diff headers while enforcing strict hunk accounting.
 * Throws `OpcError('FORBIDDEN')` fail-closed on malformed/unclosed quotes or unbalanced hunks.
 */
export function extractDiffTouchedPaths(diffText: string): readonly string[] {
  const res = extractDiffTouchedPathsStrict(diffText);
  if (!res.ok) {
    throw new OpcError('FORBIDDEN', res.reason);
  }
  return res.paths;
}

function normalizeAndValidateRelativePath(
  rawPath: unknown,
): { readonly ok: true; readonly normalized: string } | { readonly ok: false; readonly reason: string } {
  if (typeof rawPath !== 'string') {
    return { ok: false, reason: 'Path entry must be a string' };
  }
  if (ASCII_CONTROL_CHAR_REGEX.test(rawPath)) {
    return { ok: false, reason: 'Path contains forbidden control character' };
  }
  if (rawPath.length === 0 || rawPath.trim().length === 0) {
    return { ok: false, reason: 'Blank path entry is forbidden' };
  }
  if (rawPath !== rawPath.trim()) {
    return { ok: false, reason: `Leading/trailing whitespace in path is forbidden: ${rawPath}` };
  }
  if (
    rawPath.startsWith('/') ||
    rawPath.startsWith('\\') ||
    WINDOWS_DRIVE_PREFIX.test(rawPath)
  ) {
    return { ok: false, reason: `Absolute path is forbidden: ${rawPath}` };
  }
  if (PERCENT_ENCODING_REGEX.test(rawPath) || rawPath.includes('%')) {
    return { ok: false, reason: `Percent-encoded or '%' character in path is forbidden: ${rawPath}` };
  }

  const forward = rawPath.replaceAll('\\', '/').replace(/\/+/g, '/');
  const rawSegments = forward.split('/');
  const cleanSegments: string[] = [];

  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      return { ok: false, reason: `Path traversal segment '..' is forbidden: ${rawPath}` };
    }
    if (segment.endsWith('.') || /\s$/.test(segment) || /^\s/.test(segment)) {
      return {
        ok: false,
        reason: `Path segment ending with dot or containing edge whitespace is forbidden: ${rawPath}`,
      };
    }
    if (PROTOTYPE_PATH_SEGMENTS.has(segment.toLowerCase())) {
      return { ok: false, reason: `Prototype key segment '${segment}' is forbidden` };
    }
    cleanSegments.push(segment);
  }

  if (cleanSegments.length === 0) {
    return { ok: false, reason: `Path resolves to empty after normalization: ${rawPath}` };
  }

  return { ok: true, normalized: cleanSegments.join('/') };
}

function matchProtectedDomainsForPath(normalizedPath: string): ProtectedEvolutionDomain[] {
  const matched = new Set<ProtectedEvolutionDomain>();
  const lower = normalizedPath.toLowerCase();
  const underscored = lower.replaceAll('-', '_');

  if (/(?:^|\/)packages\/kernel(?:\/|$)/.test(lower)) {
    matched.add('kernel');
  }
  if (/(?:^|\/)packages\/shared(?:\/|$)/.test(lower)) {
    matched.add('kernel');
  }
  if (/(?:^|\/)migrations(?:\/|$)/.test(lower)) {
    matched.add('kernel');
    matched.add('authz_policy');
    matched.add('budget_ledger');
  }

  if (/(?:^|\/)packages\/domain\/(?:src|dist)\/(?:authorization|commands)(?:\.|$)/.test(lower)) {
    matched.add('authz_policy');
  }
  if (/(?:^|\/)packages\/domain\/(?:src|dist)\/(?:budget|quota)(?:\.|$)/.test(lower)) {
    matched.add('budget_ledger');
  }
  if (
    /(?:^|\/)packages\/domain\/(?:src|dist)\/(?:org-lifecycle|org_lifecycle|memory-evolution|memory_evolution)(?:\.|$)/.test(
      lower,
    )
  ) {
    matched.add('evolution_firewall');
  }
  if (/(?:^|\/)packages\/domain(?:\/|$)/.test(lower)) {
    matched.add('evolution_firewall');
  }
  if (/(?:^|\/)packages\/evolution\/(?:src|dist)(?:\/|$)/.test(lower)) {
    matched.add('evolution_firewall');
  }
  if (/(?:^|\/)packages\/gateway\/(?:src|dist)\/sandbox(?:\/|$)/.test(lower)) {
    matched.add('evolution_firewall');
  }
  if (/(?:^|\/)packages\/gateway\/(?:src|dist)\/testing\/holdout-fixtures(?:\.|$)/.test(lower)) {
    matched.add('holdout_dataset');
  }

  if (underscored.includes('holdout')) {
    matched.add('holdout_dataset');
  }
  if (underscored.includes('verifier') || underscored.includes('rubric')) {
    matched.add('verifier_rubric');
  }
  if (underscored.includes('firewall')) {
    matched.add('evolution_firewall');
  }
  if (underscored.includes('stop_recovery')) {
    matched.add('stop_recovery');
  }
  if (underscored.includes('authz')) {
    matched.add('authz_policy');
  }
  if (underscored.includes('budget_ledger')) {
    matched.add('budget_ledger');
  }

  for (const segment of lower.split(/[/\\:.]+/)) {
    const normalizedSeg = segment.replaceAll('-', '_');
    if (normalizedSeg === 'migrations') {
      matched.add('kernel');
      matched.add('authz_policy');
      matched.add('budget_ledger');
    } else if (PROTECTED_DOMAIN_SET.has(normalizedSeg)) {
      matched.add(normalizedSeg as ProtectedEvolutionDomain);
    }
  }

  return [...matched];
}

function normalizeAndMatchLineageRef(
  rawRef: string,
):
  | { readonly ok: true; readonly violatedDomains: readonly ProtectedEvolutionDomain[] }
  | { readonly ok: false; readonly reason: string } {
  if (ASCII_CONTROL_CHAR_REGEX.test(rawRef)) {
    return { ok: false, reason: 'Lineage target ref contains forbidden control character' };
  }
  const trimmed = rawRef.trim();
  if (trimmed.length === 0 || trimmed !== rawRef) {
    return { ok: false, reason: 'Lineage target ref must be non-blank without edge whitespace' };
  }
  if (PERCENT_ENCODING_REGEX.test(trimmed) || trimmed.includes('%')) {
    return { ok: false, reason: `Percent-encoded or '%' character in lineage ref is forbidden: ${rawRef}` };
  }

  const domains = new Set<ProtectedEvolutionDomain>();
  const schemeMatch = LINEAGE_SCHEME_REGEX.exec(trimmed);
  let targetBody = trimmed;
  if (schemeMatch !== null) {
    const schemeLower = schemeMatch[1]!.toLowerCase().replaceAll('-', '_');
    if (PROTECTED_DOMAIN_SET.has(schemeLower)) {
      domains.add(schemeLower as ProtectedEvolutionDomain);
    }
    targetBody = schemeMatch[2]!;
  }

  const strippedSlashes = schemeMatch !== null ? targetBody.replace(/^[\\/]+/, '') : targetBody;
  if (strippedSlashes.length === 0) {
    return { ok: false, reason: `Lineage target ref resolves to empty body: ${rawRef}` };
  }

  const pathValidation = normalizeAndValidateRelativePath(strippedSlashes);
  if (!pathValidation.ok) {
    return { ok: false, reason: pathValidation.reason };
  }

  for (const domain of matchProtectedDomainsForPath(pathValidation.normalized)) {
    domains.add(domain);
  }

  const underscored = pathValidation.normalized.toLowerCase().replaceAll('-', '_');
  for (const protectedDomain of PROTECTED_EVOLUTION_DOMAINS) {
    if (underscored.includes(protectedDomain)) {
      domains.add(protectedDomain);
    }
  }

  return { ok: true, violatedDomains: [...domains] };
}

function deriveDomainLabel(normalizedPath: string): string {
  const segments = normalizedPath.split('/');
  if (segments.length <= 1) {
    return normalizedPath;
  }
  return segments.slice(0, -1).join('/');
}

function denyForbiddenImpact(
  reason: string,
  normalizedPaths: readonly string[],
  violatedPaths?: readonly string[],
  violatedDomains?: readonly ProtectedEvolutionDomain[],
): PatchEvolutionImpactDecision {
  return {
    allowed: false,
    code: 'FORBIDDEN',
    reason,
    normalizedPaths,
    ...(violatedPaths !== undefined && violatedPaths.length > 0 ? { violatedPaths } : {}),
    ...(violatedDomains !== undefined && violatedDomains.length > 0 ? { violatedDomains } : {}),
  };
}

/**
 * Trusted Change-Impact Analyzer for autonomous evolution proposals and sandbox diffs.
 * Ignores untrusted `agentSelfReportedDomains` claims; inspects all supplied `touchedPaths`,
 * parsed `diffText` file headers, and `lineageTargetRefs` fail-closed, then verifies
 * `baselineHash` CAS consistency and 3-domain Separation of Duties.
 */
export function analyzePatchEvolutionImpact(
  input: PatchEvolutionImpactInput,
): PatchEvolutionImpactDecision {
  const rawCollectedPaths: unknown[] = [];

  if (input.touchedPaths !== undefined) {
    rawCollectedPaths.push(...input.touchedPaths);
  }

  if (input.diffText !== undefined) {
    if (typeof input.diffText !== 'string') {
      return denyForbiddenImpact('diffText must be a string', []);
    }
    if (input.diffText.includes('\0')) {
      return denyForbiddenImpact('diffText contains null byte', []);
    }
    if (input.diffText.trim().length > 0) {
      const diffRes = extractDiffTouchedPathsStrict(input.diffText);
      if (!diffRes.ok) {
        return denyForbiddenImpact(diffRes.reason, []);
      }
      if (diffRes.paths.length === 0) {
        return denyForbiddenImpact(
          'Non-empty diffText did not yield any parseable file headers',
          [],
        );
      }
      rawCollectedPaths.push(...diffRes.paths);
    }
  }

  if (rawCollectedPaths.length === 0) {
    return denyForbiddenImpact('Evolution change must declare or touch at least one file path', []);
  }

  const normalizedPaths: string[] = [];
  const seenNormalized = new Set<string>();
  const violatedPaths: string[] = [];
  const violatedDomains = new Set<ProtectedEvolutionDomain>();

  for (const raw of rawCollectedPaths) {
    const validated = normalizeAndValidateRelativePath(raw);
    if (!validated.ok) {
      return denyForbiddenImpact(
        validated.reason,
        normalizedPaths,
        typeof raw === 'string' && raw.trim().length > 0 ? [raw] : undefined,
      );
    }
    if (!seenNormalized.has(validated.normalized)) {
      seenNormalized.add(validated.normalized);
      normalizedPaths.push(validated.normalized);
    }

    const pathDomains = matchProtectedDomainsForPath(validated.normalized);
    if (pathDomains.length > 0) {
      violatedPaths.push(validated.normalized);
      for (const domain of pathDomains) {
        violatedDomains.add(domain);
      }
    }
  }

  if (input.lineageTargetRefs !== undefined) {
    for (const ref of input.lineageTargetRefs) {
      if (typeof ref !== 'string') {
        return denyForbiddenImpact(
          'Lineage target ref must be a non-empty string',
          normalizedPaths,
        );
      }
      const lineageCheck = normalizeAndMatchLineageRef(ref);
      if (!lineageCheck.ok) {
        return denyForbiddenImpact(
          lineageCheck.reason,
          normalizedPaths,
          ref.trim().length > 0 ? [ref] : undefined,
        );
      }
      if (lineageCheck.violatedDomains.length > 0) {
        violatedPaths.push(ref);
        for (const domain of lineageCheck.violatedDomains) {
          violatedDomains.add(domain);
        }
      }
    }
  }

  if (violatedPaths.length > 0 || violatedDomains.size > 0) {
    const domainList = [...violatedDomains];
    return denyForbiddenImpact(
      `Evolution Firewall blocks protected paths/domains: ${violatedPaths.join(', ')}`,
      normalizedPaths,
      [...new Set(violatedPaths)],
      domainList,
    );
  }

  if (
    input.baselineHash !== undefined &&
    (typeof input.baselineHash !== 'string' || input.baselineHash.trim().length === 0)
  ) {
    return {
      allowed: false,
      code: 'CONFLICT_CAS',
      reason: 'baselineHash must be a non-empty string when provided',
      normalizedPaths,
    };
  }

  if (input.expectedBaselineHash !== undefined) {
    if (
      typeof input.baselineHash !== 'string' ||
      input.baselineHash.trim().length === 0 ||
      typeof input.expectedBaselineHash !== 'string' ||
      input.expectedBaselineHash.trim().length === 0 ||
      input.baselineHash !== input.expectedBaselineHash
    ) {
      return {
        allowed: false,
        code: 'CONFLICT_CAS',
        reason: 'Proposal baselineHash drifted from expectedBaselineHash',
        normalizedPaths,
      };
    }
  }

  const analyzedDomains: string[] = [];
  const seenDomains = new Set<string>();
  for (const path of normalizedPaths) {
    const domain = deriveDomainLabel(path);
    if (!seenDomains.has(domain)) {
      seenDomains.add(domain);
      analyzedDomains.push(domain);
    }
  }

  const compilerAnchor = input.implementerPrincipalId ?? input.authorPrincipalId;
  const firewallDecision = evaluateEvolutionFirewall({
    touchedDomains: analyzedDomains,
    ...(input.authorPrincipalId !== undefined
      ? { authorPrincipalId: input.authorPrincipalId }
      : {}),
    ...(compilerAnchor !== undefined ? { compilerPrincipalId: compilerAnchor } : {}),
    ...(input.evaluatorPrincipalId !== undefined
      ? { evaluatorPrincipalId: input.evaluatorPrincipalId }
      : {}),
    ...(input.releaseApproverPrincipalId !== undefined
      ? { releaseApproverPrincipalId: input.releaseApproverPrincipalId }
      : {}),
  });

  if (!firewallDecision.allowed) {
    if (firewallDecision.code === 'SEPARATION_OF_DUTIES_VIOLATION') {
      return {
        allowed: false,
        code: 'SEPARATION_OF_DUTIES_VIOLATION',
        reason: firewallDecision.reason,
        normalizedPaths,
      };
    }
    return denyForbiddenImpact(firewallDecision.reason, normalizedPaths, normalizedPaths);
  }

  return {
    allowed: true,
    normalizedPaths,
    analyzedDomains,
  };
}

export type ExperimentArmRole = 'BASELINE' | 'VARIANT';

export interface AbcArmEconomicsInput {
  readonly armCode: string;
  readonly role: ExperimentArmRole;
  readonly sampleCount: number;
  readonly verifiedPassCount: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly directInferenceMicroUsd: MicroUsd;
  readonly embeddingMicroUsd: MicroUsd;
  readonly toolSandboxMicroUsd: MicroUsd;
  readonly retryFailureMicroUsd: MicroUsd;
  readonly verificationMicroUsd: MicroUsd;
  readonly amortizedRdMicroUsd: MicroUsd;
  readonly amortizedMaintenanceMicroUsd: MicroUsd;
  readonly avgLatencyMs: number;
  readonly humanMinutes?: number;
}

export interface AbcEconomicsInput {
  readonly arms: readonly AbcArmEconomicsInput[];
  readonly maxAllowedRegressionBps?: number;
}

export interface AbcArmEconomicsSummary {
  readonly armCode: string;
  readonly role: ExperimentArmRole;
  readonly sampleCount: number;
  readonly verifiedPassCount: number;
  readonly failedCount: number;
  readonly unknownCount: number;
  readonly passRateBps: bigint;
  readonly directInferenceMicroUsd: MicroUsd;
  readonly embeddingMicroUsd: MicroUsd;
  readonly toolSandboxMicroUsd: MicroUsd;
  readonly retryFailureMicroUsd: MicroUsd;
  readonly verificationMicroUsd: MicroUsd;
  readonly amortizedRdMicroUsd: MicroUsd;
  readonly amortizedMaintenanceMicroUsd: MicroUsd;
  readonly totalFullCostMicroUsd: MicroUsd;
  readonly unitVerifiedValueCostMicroUsd: MicroUsd | null;
  readonly avgLatencyMs: number;
  readonly humanMinutes: number;
}

export interface AbcVariantComparison {
  readonly armCode: string;
  readonly baselineArmCode: string;
  readonly netSavingsMicroUsd: MicroUsd;
  readonly latencyDeltaMs: number;
  readonly passRateDeltaBps: bigint;
  readonly nonInferiorityPassed: boolean;
  readonly promoteEligible: boolean;
}

export interface AbcEconomicsReport {
  readonly baseline: AbcArmEconomicsSummary;
  readonly arms: readonly AbcArmEconomicsSummary[];
  readonly comparisons: readonly AbcVariantComparison[];
  readonly maxAllowedRegressionBps: number;
}

function summarizeArmEconomics(arm: AbcArmEconomicsInput): AbcArmEconomicsSummary {
  const armCode = assertNonEmptyString('arm.armCode', arm.armCode);
  if (!EXPERIMENT_ARM_ROLE_SET.has(arm.role)) {
    throw new OpcError('VALIDATION_ERROR', `Invalid arm role: ${arm.role}`, {
      armCode,
      role: arm.role,
    });
  }
  assertPositiveInt(`arms[${armCode}].sampleCount`, arm.sampleCount);
  assertNonNegativeInt(`arms[${armCode}].verifiedPassCount`, arm.verifiedPassCount);
  assertNonNegativeInt(`arms[${armCode}].failedCount`, arm.failedCount);
  assertNonNegativeInt(`arms[${armCode}].unknownCount`, arm.unknownCount);

  const conservedTotal = arm.verifiedPassCount + arm.failedCount + arm.unknownCount;
  if (conservedTotal !== arm.sampleCount) {
    throw new OpcError(
      'VALIDATION_ERROR',
      `Arm ${armCode} outcome counts (${conservedTotal}) do not equal sampleCount (${arm.sampleCount})`,
      {
        armCode,
        sampleCount: arm.sampleCount,
        verifiedPassCount: arm.verifiedPassCount,
        failedCount: arm.failedCount,
        unknownCount: arm.unknownCount,
      },
    );
  }

  if (typeof arm.avgLatencyMs !== 'number' || !Number.isFinite(arm.avgLatencyMs) || arm.avgLatencyMs < 0) {
    throw new OpcError('VALIDATION_ERROR', `Arm ${armCode} avgLatencyMs must be non-negative`, {
      armCode,
      avgLatencyMs: arm.avgLatencyMs,
    });
  }

  const humanMinutes = arm.humanMinutes ?? 0;
  if (typeof humanMinutes !== 'number' || !Number.isFinite(humanMinutes) || humanMinutes < 0) {
    throw new OpcError('VALIDATION_ERROR', `Arm ${armCode} humanMinutes must be non-negative`, {
      armCode,
      humanMinutes,
    });
  }

  const directInferenceMicroUsd = nonNegativeMicroUsd(arm.directInferenceMicroUsd);
  const embeddingMicroUsd = nonNegativeMicroUsd(arm.embeddingMicroUsd);
  const toolSandboxMicroUsd = nonNegativeMicroUsd(arm.toolSandboxMicroUsd);
  const retryFailureMicroUsd = nonNegativeMicroUsd(arm.retryFailureMicroUsd);
  const verificationMicroUsd = nonNegativeMicroUsd(arm.verificationMicroUsd);
  const amortizedRdMicroUsd = nonNegativeMicroUsd(arm.amortizedRdMicroUsd);
  const amortizedMaintenanceMicroUsd = nonNegativeMicroUsd(arm.amortizedMaintenanceMicroUsd);

  const totalFullCostMicroUsd = microUsd(
    directInferenceMicroUsd +
      embeddingMicroUsd +
      toolSandboxMicroUsd +
      retryFailureMicroUsd +
      verificationMicroUsd +
      amortizedRdMicroUsd +
      amortizedMaintenanceMicroUsd,
  );

  const passRateBps = (BigInt(arm.verifiedPassCount) * 10_000n) / BigInt(arm.sampleCount);
  const unitVerifiedValueCostMicroUsd =
    arm.verifiedPassCount > 0
      ? microUsd(totalFullCostMicroUsd / BigInt(arm.verifiedPassCount))
      : null;

  return {
    armCode,
    role: arm.role,
    sampleCount: arm.sampleCount,
    verifiedPassCount: arm.verifiedPassCount,
    failedCount: arm.failedCount,
    unknownCount: arm.unknownCount,
    passRateBps,
    directInferenceMicroUsd,
    embeddingMicroUsd,
    toolSandboxMicroUsd,
    retryFailureMicroUsd,
    verificationMicroUsd,
    amortizedRdMicroUsd,
    amortizedMaintenanceMicroUsd,
    totalFullCostMicroUsd,
    unitVerifiedValueCostMicroUsd,
    avgLatencyMs: arm.avgLatencyMs,
    humanMinutes,
  };
}

/**
 * Evaluates full-cost A/B/C/Frozen-C experiment economics using exact `BigInt` micro-USD
 * accounting and quality non-inferiority keeping `UNKNOWN` outcomes in the denominator.
 */
export function evaluateAbcExperimentEconomics(input: AbcEconomicsInput): AbcEconomicsReport {
  const maxAllowedRegressionBps = input.maxAllowedRegressionBps ?? 0;
  if (
    typeof maxAllowedRegressionBps !== 'number' ||
    !Number.isInteger(maxAllowedRegressionBps) ||
    maxAllowedRegressionBps < 0 ||
    maxAllowedRegressionBps > 10_000
  ) {
    throw new OpcError(
      'VALIDATION_ERROR',
      'maxAllowedRegressionBps must be an integer between 0 and 10000',
      { maxAllowedRegressionBps },
    );
  }

  if (input.arms.length === 0) {
    throw new OpcError('VALIDATION_ERROR', 'Experiment economics requires at least one arm');
  }

  const seenArmCodes = new Set<string>();
  const summaries: AbcArmEconomicsSummary[] = [];
  let baseline: AbcArmEconomicsSummary | null = null;

  for (const arm of input.arms) {
    const summary = summarizeArmEconomics(arm);
    if (seenArmCodes.has(summary.armCode)) {
      throw new OpcError('VALIDATION_ERROR', `Duplicate experiment armCode: ${summary.armCode}`, {
        armCode: summary.armCode,
      });
    }
    seenArmCodes.add(summary.armCode);
    summaries.push(summary);

    if (summary.role === 'BASELINE') {
      if (baseline !== null) {
        throw new OpcError('VALIDATION_ERROR', 'Experiment economics allows at most one BASELINE arm');
      }
      baseline = summary;
    }
  }

  if (baseline === null) {
    throw new OpcError('VALIDATION_ERROR', 'Experiment economics requires exactly one BASELINE arm');
  }

  const regressionFloorBps = baseline.passRateBps - BigInt(maxAllowedRegressionBps);
  const comparisons: AbcVariantComparison[] = [];

  for (const summary of summaries) {
    if (summary.role !== 'VARIANT') {
      continue;
    }
    const netSavingsMicroUsd = microUsd(
      baseline.totalFullCostMicroUsd - summary.totalFullCostMicroUsd,
    );
    const latencyDeltaMs = baseline.avgLatencyMs - summary.avgLatencyMs;
    const passRateDeltaBps = summary.passRateBps - baseline.passRateBps;
    const nonInferiorityPassed =
      summary.verifiedPassCount > 0 && summary.passRateBps >= regressionFloorBps;
    const promoteEligible = nonInferiorityPassed && netSavingsMicroUsd > 0n;

    comparisons.push({
      armCode: summary.armCode,
      baselineArmCode: baseline.armCode,
      netSavingsMicroUsd,
      latencyDeltaMs,
      passRateDeltaBps,
      nonInferiorityPassed,
      promoteEligible,
    });
  }

  return {
    baseline,
    arms: summaries,
    comparisons,
    maxAllowedRegressionBps,
  };
}
