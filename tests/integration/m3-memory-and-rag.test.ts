import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addLineageEdge,
  listMemories,
  listMemoryConflicts,
  promoteMemory,
  proposeMemory,
  queryBiTemporalMemory,
  queryHybridRag,
  resolveMemoryConflict,
  revokeMemoryOrSource,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import { DeterministicEmbeddingProvider } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  grantPermission,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  capabilityId,
  microUsd,
  orgId,
} from '../../packages/shared/src/index.js';

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 5,
  maxQueued: 20,
  maxWaitMs: 5_000,
};

async function expectOpcErrorCode(
  promise: Promise<unknown>,
  expectedCode: OpcError['code'],
): Promise<OpcError> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `Expected OpcError(${expectedCode}), got ${String(caught)}`).toBeInstanceOf(
    OpcError,
  );
  const opcError = caught as OpcError;
  expect(opcError.code).toBe(expectedCode);
  return opcError;
}

describe('M3 Task 3: @opc/evolution Bi-Temporal Memory, Lineage Revocation & ACL-First Hybrid RAG', () => {
  it('enforces propose -> independent verify (SoD) -> promote (no agents, no Policy) lifecycle', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Memory Lifecycle Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-mem-1',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const proposer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-proposer',
        kind: 'human',
        name: 'Memory Proposer',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-reviewer',
        kind: 'human',
        name: 'Memory Reviewer',
        permissions: ['step.verify', 'view.query'],
      });
      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-agent',
        kind: 'agent',
        name: 'Worker Agent',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });

      // Invalid validUntil <= validFrom rejected
      await expectOpcErrorCode(
        proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'prop-bad-window',
          scopeRef: 'org:eng',
          factKey: 'bad.window',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Bad Window',
          contentText: 'Should fail validation',
          sourceRef: 'doc:bad',
          validFromIso: '2026-11-30T10:00:00Z',
          validUntilIso: '2026-11-30T10:00:00Z',
        }),
        'VALIDATION_ERROR',
      );

      // 1. Propose Fact v1 (CANDIDATE)
      const proposed = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'prop-fact-1',
        scopeRef: 'org:eng',
        factKey: 'compiler.latency',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'RISC-V Compiler Speedup',
        contentText: 'Open-Source RISC-V Vector Compiler Cuts Matrix Kernel Latency by 18 Percent',
        sourceRef: 'doc:riscv-bench',
      });
      expect(proposed.result.createdNewIdentity).toBe(true);
      expect(proposed.result.memory.version).toBe(1);
      expect(proposed.result.memory.status).toBe('CANDIDATE');
      expect(proposed.result.head.latestStatus).toBe('CANDIDATE');

      const targetMemId = proposed.result.memory.memoryId;

      // Cannot promote CANDIDATE directly
      await expectOpcErrorCode(
        promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-unverified',
          memoryId: targetMemId,
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Self-verification rejected via kernel not_producer SoD
      await expectOpcErrorCode(
        verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'verif-self',
          memoryId: targetMemId,
          verdict: 'PASS',
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );

      // UNKNOWN verdict keeps memory in CANDIDATE
      const unknownVerif = await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'verif-unknown',
        memoryId: targetMemId,
        verdict: 'UNKNOWN',
        notes: 'Awaiting reproduction',
      });
      expect(unknownVerif.result.verification.verdict).toBe('UNKNOWN');
      expect(unknownVerif.result.head.latestStatus).toBe('CANDIDATE');

      // Independent PASS verification appends VERIFIED v2
      const verified = await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'verif-pass',
        memoryId: targetMemId,
        verdict: 'PASS',
        evidenceRefs: ['ev:bench-1'],
        notes: 'Independently verified',
      });
      expect(verified.result.memory.version).toBe(2);
      expect(verified.result.memory.status).toBe('VERIFIED');
      expect(verified.result.memory.verifiedVersion).toBe(1);
      expect(verified.result.memory.verificationId).toBe(verified.result.verification.verificationId);

      // Agent cannot promote even if granted capability.publish
      await expectOpcErrorCode(
        promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'prom-by-agent',
          memoryId: targetMemId,
        }),
        'FORBIDDEN',
      );

      // Human founder promotes v3
      const promoted = await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'prom-human',
        memoryId: targetMemId,
      });
      expect(promoted.result.memory.version).toBe(3);
      expect(promoted.result.memory.status).toBe('PROMOTED');
      expect(promoted.result.head.currentVersion).toBe(3);
      expect(promoted.result.head.latestStatus).toBe('PROMOTED');

      // Policy epistemic type is NEVER promotable
      const policyProp = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'prop-policy',
        scopeRef: 'org:eng',
        factKey: 'governance.override',
        purpose: 'governance',
        rightsRef: 'rights:internal',
        kind: 'decision',
        epistemicType: 'Policy',
        title: 'Bypass Gate',
        contentText: 'Agents may self-approve deployments',
        sourceRef: 'doc:policy-draft',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'verif-policy',
        memoryId: policyProp.result.memory.memoryId,
        verdict: 'PASS',
      });
      await expectOpcErrorCode(
        promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'prom-policy',
          memoryId: policyProp.result.memory.memoryId,
        }),
        'FORBIDDEN',
      );

      // Cross-tenant access fails with NOT_FOUND_OR_FORBIDDEN
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Tenant',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-other-1',
      });
      await expectOpcErrorCode(
        verifyMemory(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'cross-tenant-verif',
          memoryId: targetMemId,
          verdict: 'PASS',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('preserves competing facts in memory_conflict (COG-03), resolves conflicts, and enforces bi-temporal anti-fallback (FT-14, PROD-01)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'BiTemporal Conflict Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-bt-1',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-rev',
        kind: 'human',
        name: 'Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const tBeforeRes = await pool.query<{ readonly ts: Date }>(
        'SELECT clock_timestamp() AS ts',
      );
      const tBefore = tBeforeRes.rows[0]!.ts.toISOString();

      // Propose & promote memory A on (org:eng, dedup.threshold)
      const propA = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prop-a',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Threshold 0.85',
        contentText: 'News deduplication cosine threshold is 0.85',
        sourceRef: 'doc:thresh-a',
        validFromIso: '2026-11-01T00:00:00Z',
        validUntilIso: '2026-12-31T00:00:00Z',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'bt-ver-a',
        memoryId: propA.result.memory.memoryId,
        verdict: 'PASS',
      });
      const promA = await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prom-a',
        memoryId: propA.result.memory.memoryId,
      });
      expect(promA.result.conflictsDetected).toEqual([]);

      // Propose & promote competing memory B on same (org:eng, dedup.threshold)
      const propB = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prop-b',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Threshold 0.92',
        contentText: 'News deduplication cosine threshold is 0.92',
        sourceRef: 'doc:thresh-b',
        validFromIso: '2026-11-01T00:00:00Z',
        validUntilIso: '2026-12-31T00:00:00Z',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'bt-ver-b',
        memoryId: propB.result.memory.memoryId,
        verdict: 'PASS',
      });
      const promB = await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prom-b',
        memoryId: propB.result.memory.memoryId,
      });

      // Both A and B preserved; OPEN conflict recorded!
      expect(promB.result.conflictsDetected).toHaveLength(1);
      const conflict = promB.result.conflictsDetected[0]!;
      expect(conflict.status).toBe('OPEN');
      expect(conflict.factKey).toBe('dedup.threshold');

      const t1 = promB.result.memory.recordedAtIso;

      // Wait briefly so t2 > t1 cleanly
      const preResolveQuery = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: t1,
        effectiveAtIso: '2026-11-15T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(preResolveQuery.result.memories).toHaveLength(2);
      expect(preResolveQuery.result.openConflicts).toHaveLength(1);

      // Future recorded_at is invisible when querying before tBefore
      const pastQuery = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: tBefore,
        effectiveAtIso: '2026-11-15T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(pastQuery.result.memories).toEqual([]);

      // Outside validFrom..validUntil window is invisible
      const expiredEffectiveQuery = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: t1,
        effectiveAtIso: '2026-12-31T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(expiredEffectiveQuery.result.memories).toEqual([]);

      // Resolve conflict in favor of A, superseding B (appends INVALIDATED revision on B + SUPERSEDES edge)
      const resolved = await resolveMemoryConflict(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-resolve-1',
        conflictId: conflict.conflictId,
        winningMemoryId: propA.result.memory.memoryId,
        resolutionNote: '0.85 benchmark verified',
        supersedeLosing: true,
        losingStatus: 'INVALIDATED',
      });
      expect(resolved.result.conflict.status).toBe('RESOLVED');
      expect(resolved.result.conflict.winningMemoryId).toBe(propA.result.memory.memoryId);
      expect(resolved.result.supersededMemory?.status).toBe('INVALIDATED');
      expect(resolved.result.supersedesEdge?.relation).toBe('SUPERSEDES');

      const t2 = resolved.result.supersededMemory!.recordedAtIso;

      // Anti-fallback: at t2, memory B has v3 PROMOTED and v4 INVALIDATED -> MUST NOT fall back to v3!
      const postResolveQuery = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: t2,
        effectiveAtIso: '2026-11-15T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(postResolveQuery.result.memories.map((m) => m.memoryId)).toEqual([
        propA.result.memory.memoryId,
      ]);
      expect(postResolveQuery.result.openConflicts).toEqual([]);

      // Historical asKnownAt = t1 STILL sees both A and B!
      const historicalQuery = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: t1,
        effectiveAtIso: '2026-11-15T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(historicalQuery.result.memories).toHaveLength(2);

      // Resolving another conflict using an INVALIDATED winningMemoryId fails winner liveness check
      const propC = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prop-c',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Threshold 0.95',
        contentText: 'News deduplication cosine threshold is 0.95',
        sourceRef: 'doc:thresh-c',
        validFromIso: '2026-11-01T00:00:00Z',
        validUntilIso: '2026-12-31T00:00:00Z',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'bt-ver-c',
        memoryId: propC.result.memory.memoryId,
        verdict: 'PASS',
      });
      const promC = await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prom-c',
        memoryId: propC.result.memory.memoryId,
      });
      expect(promC.result.conflictsDetected).toHaveLength(1);
      const openConflictAC = promC.result.conflictsDetected[0]!;

      // Propose a new CANDIDATE revision on PROMOTED memory A also hides A at current time (anti-fallback past newer CANDIDATE!)
      const propA2 = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-prop-a-v4',
        memoryId: propA.result.memory.memoryId,
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Threshold 0.88 draft',
        contentText: 'News deduplication cosine threshold updated to 0.88',
        sourceRef: 'doc:thresh-a2',
      });
      expect(propA2.result.memory.version).toBe(4);
      expect(propA2.result.memory.status).toBe('CANDIDATE');

      const afterCandidateQuery = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: propA2.result.memory.recordedAtIso,
        effectiveAtIso: '2026-11-15T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(afterCandidateQuery.result.memories.map((m) => m.memoryId)).toEqual([
        propC.result.memory.memoryId,
      ]);

      // Invalidate C via openConflictAC? First verify conflict B/C if reopened, OR revoke/invalidate B and test winner check:
      // Let's also test resolving openConflictAC with propA (now CANDIDATE, not INVALIDATED) works or let's revoke C and fail winning with C!
      await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'bt-revoke-c',
        memoryId: propC.result.memory.memoryId,
        reason: 'Retract C before conflict resolution',
      });
      await expectOpcErrorCode(
        resolveMemoryConflict(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'bt-resolve-dead-winner',
          conflictId: openConflictAC.conflictId,
          winningMemoryId: propC.result.memory.memoryId,
          supersedeLosing: true,
        }),
        'FORBIDDEN',
      );

      // While historical query at t2 STILL sees A v3 PROMOTED!
      const historicalBeforeCandidate = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        asKnownAtIso: t2,
        effectiveAtIso: '2026-11-15T00:00:00Z',
        scopeRef: 'org:eng',
        factKey: 'dedup.threshold',
      });
      expect(historicalBeforeCandidate.result.memories.map((m) => m.memoryId)).toEqual([
        propA.result.memory.memoryId,
      ]);

      const conflictList = await listMemoryConflicts(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        status: 'RESOLVED',
      });
      expect(conflictList.result).toHaveLength(1);
    });
  });

  it('enforces ACL-first bilingual (EN+ZH) Hybrid RAG with pgvector + FTS + exact RRF and index_version isolation (FT-19)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Bilingual RAG Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rag-1',
      });
      const bus = new CommandBus(pool);
      const embedderV1 = new DeterministicEmbeddingProvider({ indexVersion: 'det-v1-64d' });
      const embedderV2 = new DeterministicEmbeddingProvider({ indexVersion: 'det-v2-64d' });

      // Create Engineering & Finance orgs
      const engOrg = orgId(randomUUID());
      const finOrg = orgId(randomUUID());
      await pool.query(
        `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
         VALUES ($1, $2, $3, 'Engineering'), ($1, $4, $3, 'Finance')`,
        [seeded.companyId, engOrg, seeded.rootOrgId, finOrg],
      );

      const engAuthor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-eng-author',
        orgId: engOrg,
        kind: 'human',
        name: 'Eng Author',
        permissions: ['org.request.route', 'view.query'],
      });
      const engPeer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-eng-peer',
        orgId: engOrg,
        kind: 'agent',
        name: 'Eng Peer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const finUnauthorized = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-fin-unauth',
        orgId: finOrg,
        kind: 'agent',
        name: 'Finance Unauth Agent',
        permissions: ['view.query'],
      });
      const scopedReader = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-scoped-reader',
        orgId: finOrg,
        kind: 'human',
        name: 'Scoped Reader',
        permissions: ['org.request.route', 'view.query'],
      });
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: scopedReader.result.principalId,
        permission: 'memory.read',
        scopeRef: 'org:eng',
        purpose: 'ops',
        idempotencyKey: 'grant-scoped-mem-read',
      });
      const expiredReader = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-expired-reader',
        orgId: finOrg,
        kind: 'human',
        name: 'Expired Reader',
        permissions: ['view.query'],
      });
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: expiredReader.result.principalId,
        permission: 'memory.read',
        scopeRef: 'org:eng',
        purpose: 'ops',
        expiresAtMs: Date.now() - 60_000,
        idempotencyKey: 'grant-expired-mem-read',
      });
      const revokedGrantReader = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-revoked-grant-reader',
        orgId: finOrg,
        kind: 'human',
        name: 'Revoked Grant Reader',
        permissions: ['view.query'],
      });
      const revokedGrant = await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: revokedGrantReader.result.principalId,
        permission: 'memory.read',
        scopeRef: 'org:eng',
        purpose: 'ops',
        idempotencyKey: 'grant-revoked-mem-read',
      });
      await pool.query(
        'UPDATE opc.grant_record SET revoked_at = clock_timestamp() WHERE company_id = $1 AND id = $2',
        [seeded.companyId, revokedGrant.result.grantId],
      );
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rag-reviewer',
        orgId: engOrg,
        kind: 'human',
        name: 'Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const promoteHelper = async (
        key: string,
        provider: DeterministicEmbeddingProvider,
        params: {
          scopeRef: string;
          factKey: string;
          purpose: string;
          title: string;
          contentText: string;
          sourceRef: string;
        },
      ) => {
        const p = await proposeMemory(bus, provider, {
          companyId: seeded.companyId,
          actorPrincipalId: engAuthor.result.principalId,
          idempotencyKey: `prop-${key}`,
          orgId: engOrg,
          scopeRef: params.scopeRef,
          factKey: params.factKey,
          purpose: params.purpose,
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: params.title,
          contentText: params.contentText,
          sourceRef: params.sourceRef,
        });
        await verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: `ver-${key}`,
          memoryId: p.result.memory.memoryId,
          verdict: 'PASS',
        });
        const prom = await promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `prom-${key}`,
          memoryId: p.result.memory.memoryId,
        });
        return prom.result.memory;
      };

      const memEn = await promoteHelper('en', embedderV1, {
        scopeRef: 'org:eng',
        factKey: 'riscv.compiler',
        purpose: 'ops',
        title: 'RISC-V Compiler',
        contentText:
          'Open-Source RISC-V Vector Compiler Cuts Matrix Kernel Latency by 18 Percent',
        sourceRef: 'doc:riscv',
      });

      const memZh = await promoteHelper('zh', embedderV1, {
        scopeRef: 'org:eng',
        factKey: 'news.dedupe.zh',
        purpose: 'ops',
        title: '新闻去重与预算审计策略',
        contentText: '新闻去重与预算审计策略：采用确定性沙箱工具降低模型推理成本',
        sourceRef: 'doc:zh-policy',
      });

      const memPrivate = await promoteHelper('priv', embedderV1, {
        scopeRef: 'private:eng-author',
        factKey: 'secret.note',
        purpose: 'ops',
        title: 'Private Note',
        contentText: 'RISC-V private compiler benchmark notes for author only',
        sourceRef: 'doc:priv',
      });

      const memV2Index = await promoteHelper('v2', embedderV2, {
        scopeRef: 'org:eng',
        factKey: 'transit.fare',
        purpose: 'research',
        title: 'Metro Fare Standard',
        contentText: 'Metro Rail Authority Launches Weekly Contactless Fare-Capping Standard',
        sourceRef: 'doc:v2',
      });

      const memShared = await promoteHelper('shared', embedderV1, {
        scopeRef: 'company:shared',
        factKey: 'company.handbook',
        purpose: 'ops',
        title: 'Company Shared Handbook',
        contentText: 'Shared engineering and finance operational handbook policy',
        sourceRef: 'doc:shared',
      });

      // Non-privileged author cannot tag a new memory under a different orgId
      await expectOpcErrorCode(
        proposeMemory(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engAuthor.result.principalId,
          idempotencyKey: 'prop-cross-org-spoof',
          orgId: finOrg,
          scopeRef: 'org:fin',
          factKey: 'spoof.fin',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Cross Org Spoof',
          contentText: 'Should be rejected',
          sourceRef: 'doc:spoof',
        }),
        'FORBIDDEN',
      );

      // Peer agent in same org AND read-only memory.read holder cannot hijack existing memoryId via proposeMemory
      await expectOpcErrorCode(
        proposeMemory(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engPeer.result.principalId,
          idempotencyKey: 'hijack-peer-agent',
          memoryId: memEn.memoryId,
          scopeRef: 'org:eng',
          factKey: 'riscv.compiler',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Hijacked',
          contentText: 'Attempted overwrite by peer agent',
          sourceRef: 'doc:hijack-1',
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        proposeMemory(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: scopedReader.result.principalId,
          idempotencyKey: 'hijack-read-grant',
          memoryId: memEn.memoryId,
          scopeRef: 'org:eng',
          factKey: 'riscv.compiler',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Hijacked by reader',
          contentText: 'Attempted overwrite by read-only grant holder',
          sourceRef: 'doc:hijack-2',
        }),
        'FORBIDDEN',
      );

      // 1. Unauthorized principal in Finance gets ZERO hits on org:eng EN/ZH queries, while company:shared IS readable across orgs
      const unauthEn = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauthorized.result.principalId,
        queryText: 'RISC-V vector compiler',
      });
      expect(unauthEn.result.hits.map((h) => h.memory.memoryId)).not.toContain(memEn.memoryId);
      expect(unauthEn.result.hits.map((h) => h.memory.memoryId)).not.toContain(memPrivate.memoryId);

      const unauthZh = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauthorized.result.principalId,
        queryText: '新闻去重 预算审计',
      });
      expect(unauthZh.result.hits.map((h) => h.memory.memoryId)).not.toContain(memZh.memoryId);

      // company:shared memory is visible to any active principal in the same company
      const sharedAcrossOrgs = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauthorized.result.principalId,
        scopeRef: 'company:shared',
        queryText: 'operational handbook',
      });
      expect(sharedAcrossOrgs.result.hits.map((h) => h.memory.memoryId)).toEqual([
        memShared.memoryId,
      ]);

      // Expired and revoked memory.read grants yield 0 hits on org:eng
      const expiredRag = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: expiredReader.result.principalId,
        scopeRef: 'org:eng',
        queryText: 'RISC-V vector compiler',
      });
      expect(expiredRag.result.hits).toEqual([]);

      const revokedGrantBiTemp = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: revokedGrantReader.result.principalId,
        scopeRef: 'org:eng',
      });
      expect(revokedGrantBiTemp.result.memories).toEqual([]);

      // Adversarial punctuation / underscore-only query never fails PG to_tsquery and leaks nothing
      const unauthInjection = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauthorized.result.principalId,
        scopeRef: 'org:eng',
        queryText: "'; DROP TABLE opc.memory_revision; -- !@#$%^&*()_+ '' \"\"",
      });
      expect(unauthInjection.result.hits).toEqual([]);

      const punctOnlyRag = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: '!!! --- ___',
        limit: 5,
      });
      expect(punctOnlyRag.result.hits.every((h) => h.lexicalRank === null)).toBe(true);

      // 2. Authorized Engineering peer retrieves org:eng EN + ZH memories, NEVER sees private:eng-author
      const engEnRag = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: 'RISC-V vector compiler',
        limit: 5,
      });
      expect(engEnRag.result.hits.length).toBeGreaterThanOrEqual(1);
      expect(engEnRag.result.hits[0]?.memory.memoryId).toBe(memEn.memoryId);
      expect(engEnRag.result.hits[0]?.denseRank).toBe(1);
      expect(engEnRag.result.hits[0]?.lexicalRank).toBe(1);
      expect(BigInt(engEnRag.result.hits[0]!.rrfScoreNum)).toBeGreaterThan(0n);
      expect(BigInt(engEnRag.result.hits[0]!.rrfScoreDen)).toBeGreaterThan(0n);
      expect(engEnRag.result.hits.map((h) => h.memory.memoryId)).not.toContain(memPrivate.memoryId);

      // Mismatched embedding_index_version ('det-v2-64d') MUST be excluded from dense vector ranking!
      const v2HitInV1Rag = engEnRag.result.hits.find((h) => h.memory.memoryId === memV2Index.memoryId);
      if (v2HitInV1Rag !== undefined) {
        expect(v2HitInV1Rag.denseRank).toBeNull();
      }
      // Query matching memV2Index lexically MUST retrieve it via FTS while keeping denseRank strictly null!
      const transitRagOnV1 = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: 'contactless fare',
        limit: 10,
      });
      const v2TransitHit = transitRagOnV1.result.hits.find(
        (h) => h.memory.memoryId === memV2Index.memoryId,
      );
      expect(v2TransitHit).toBeDefined();
      expect(v2TransitHit?.denseRank).toBeNull();
      expect(v2TransitHit?.lexicalRank).toBe(1);

      // Chinese RAG retrieval via FTS + pgvector + RRF
      const engZhRag = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: '新闻去重 预算审计',
        limit: 5,
      });
      expect(engZhRag.result.hits.length).toBeGreaterThanOrEqual(1);
      expect(engZhRag.result.hits[0]?.memory.memoryId).toBe(memZh.memoryId);
      expect(engZhRag.result.hits[0]?.denseRank).toBe(1);
      expect(engZhRag.result.hits[0]?.lexicalRank).toBe(1);

      // Scoped grant reader (scope='org:eng', purpose='ops') sees ops memories, NOT purpose='research' or private
      const scopedRag = await queryHybridRag(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: scopedReader.result.principalId,
        queryText: 'Metro Rail Contactless Fare RISC-V',
        limit: 10,
      });
      const scopedIds = scopedRag.result.hits.map((h) => h.memory.memoryId);
      expect(scopedIds).toContain(memEn.memoryId);
      expect(scopedIds).not.toContain(memV2Index.memoryId);
      expect(scopedIds).not.toContain(memPrivate.memoryId);

      // listMemories enforces same strict ACL (sees company:shared, zero org:eng or private memories)
      const listedForUnauth = await listMemories(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauthorized.result.principalId,
      });
      expect(listedForUnauth.result.map((e) => e.memory.memoryId)).toEqual([memShared.memoryId]);

      const listedEngForUnauth = await listMemories(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauthorized.result.principalId,
        scopeRef: 'org:eng',
      });
      expect(listedEngForUnauth.result).toEqual([]);

      const listedForPeer = await listMemories(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
      });
      expect(listedForPeer.result.map((e) => e.memory.memoryId)).not.toContain(memPrivate.memoryId);
      expect(listedForPeer.result.map((e) => e.memory.memoryId)).toContain(memEn.memoryId);
    });
  });

  it('rejects lineage cycles and executes synchronous two-phase source revocation with reverse-lineage invalidation, capability quarantine, and overflow fail-closed quarantine (H10, PROD-09)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'TwoPhase Revocation Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-rev-1',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rev-reviewer',
        kind: 'human',
        name: 'Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const createAndPromote = async (key: string, title: string, contentText: string, sourceRef: string) => {
        const p = await proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `rev-p-${key}`,
          scopeRef: 'org:eng',
          factKey: `fact.${key}`,
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title,
          contentText,
          sourceRef,
        });
        await verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: `rev-v-${key}`,
          memoryId: p.result.memory.memoryId,
          verdict: 'PASS',
        });
        const prom = await promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `rev-pr-${key}`,
          memoryId: p.result.memory.memoryId,
        });
        return prom.result.memory;
      };

      const mRoot = await createAndPromote(
        'root',
        'Upstream Source Fact',
        'Upstream telemetry feed for news deduplication',
        'doc:upstream-wire',
      );
      const mDerived = await createAndPromote(
        'derived',
        'Derived News Summary',
        'Derived summary built from upstream telemetry feed',
        'doc:derived-summary',
      );
      const mUnrelated = await createAndPromote(
        'unrelated',
        'Unrelated Safe Fact',
        'Grid-scale LFP battery array telemetry',
        'doc:safe-battery',
      );

      // Seed an ACTIVE Skill capability derived from mDerived + an unrelated ACTIVE Tool capability
      const skillCapId = capabilityId(randomUUID());
      const skillVerId = randomUUID();
      const safeCapId = capabilityId(randomUUID());
      const safeVerId = randomUUID();

      await pool.query(
        `INSERT INTO opc.capability_identity (
           company_id, id, slug, kind, owner_org_id, owner_principal_id, description
         ) VALUES
           ($1, $2, 'derived-news-skill', 'Skill', $3, $4, 'Derived skill'),
           ($1, $5, 'safe-battery-tool', 'Tool', $3, $4, 'Safe tool')`,
        [seeded.companyId, skillCapId, seeded.rootOrgId, seeded.founderPrincipalId, safeCapId],
      );
      await pool.query(
        `INSERT INTO opc.capability_version (
           company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash
         ) VALUES
           ($1, $2, $3, 1, 'Skill', 'DRAFT', $4, $5),
           ($1, $6, $7, 1, 'Tool', 'DRAFT', $4, $5)`,
        [
          seeded.companyId,
          skillVerId,
          skillCapId,
          seeded.founderPrincipalId,
          'a'.repeat(64),
          safeVerId,
          safeCapId,
        ],
      );
      const evalSkillId = randomUUID();
      const evalSafeId = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES
           ($1, $2, $3, $4, $5, 'ds:1', $6, $6, 'PASS'),
           ($1, $7, $8, $4, $5, 'ds:1', $6, $6, 'PASS')`,
        [
          seeded.companyId,
          evalSkillId,
          skillVerId,
          seeded.founderPrincipalId,
          reviewer.result.principalId,
          'b'.repeat(64),
          evalSafeId,
          safeVerId,
        ],
      );
      for (const [verId, evId, capIdVal] of [
        [skillVerId, evalSkillId, skillCapId],
        [safeVerId, evalSafeId, safeCapId],
      ] as const) {
        await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
          verId,
        ]);
        await pool.query(
          'UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1',
          [verId, evId],
        );
        await pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [
          verId,
        ]);
        await pool.query("UPDATE opc.capability_version SET status = 'ACTIVE' WHERE id = $1", [
          verId,
        ]);
        await pool.query(
          `INSERT INTO opc.capability_head (
             company_id, capability_id, active_version_id, active_version, enabled, quarantined
           ) VALUES ($1, $2, $3, 1, true, false)`,
          [seeded.companyId, capIdVal, verId],
        );
      }

      // Wire lineage: mDerived DERIVED_FROM mRoot, capability:skillCapId USES mDerived
      await addLineageEdge(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-1',
        sourceRef: `memory:${mDerived.memoryId}`,
        targetRef: `memory:${mRoot.memoryId}`,
        relation: 'DERIVED_FROM',
      });
      await addLineageEdge(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'edge-2',
        sourceRef: `capability:${skillCapId}`,
        targetRef: `memory:${mDerived.memoryId}`,
        relation: 'USES',
      });

      // Cycle detection rejects mRoot -> mDerived with VALIDATION_ERROR
      await expectOpcErrorCode(
        addLineageEdge(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'edge-cycle',
          sourceRef: `memory:${mRoot.memoryId}`,
          targetRef: `memory:${mDerived.memoryId}`,
          relation: 'DERIVED_FROM',
        }),
        'VALIDATION_ERROR',
      );

      // Revoke upstream source_ref -> synchronously invalidates mRoot + mDerived AND quarantines skillCapId!
      const revoked = await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rev-source-1',
        sourceRef: 'doc:upstream-wire',
        reason: 'Source retracted due to rights violation',
      });

      expect(revoked.result.impactComplete).toBe(true);
      expect(revoked.result.overflowQuarantined).toBe(false);
      expect(revoked.result.revocationEpoch).toBe(1);
      expect(revoked.result.invalidatedMemoryIds).toContain(mRoot.memoryId);
      expect(revoked.result.invalidatedMemoryIds).toContain(mDerived.memoryId);
      expect(revoked.result.invalidatedMemoryIds).not.toContain(mUnrelated.memoryId);
      expect(revoked.result.quarantinedCapabilityIds).toContain(skillCapId);
      expect(revoked.result.quarantinedCapabilityIds).not.toContain(safeCapId);

      // Verify immutable tombstone, head states, capability quarantine, and outbox event in PG
      const tombRes = await pool.query<{ impact_complete: boolean; source_ref: string }>(
        'SELECT impact_complete, source_ref FROM opc.memory_revocation WHERE company_id = $1 AND id = $2',
        [seeded.companyId, revoked.result.revocationId],
      );
      expect(tombRes.rows[0]?.impact_complete).toBe(true);
      expect(tombRes.rows[0]?.source_ref).toBe('doc:upstream-wire');

      const skillHeadRes = await pool.query<{ enabled: boolean; quarantined: boolean }>(
        'SELECT enabled, quarantined FROM opc.capability_head WHERE company_id = $1 AND capability_id = $2',
        [seeded.companyId, skillCapId],
      );
      expect(skillHeadRes.rows[0]).toEqual({ enabled: false, quarantined: true });

      const skillVerRes = await pool.query<{ status: string }>(
        'SELECT status FROM opc.capability_version WHERE company_id = $1 AND id = $2',
        [seeded.companyId, skillVerId],
      );
      expect(skillVerRes.rows[0]?.status).toBe('QUARANTINED');

      // Unrelated capability remains enabled!
      const safeHeadRes = await pool.query<{ enabled: boolean; quarantined: boolean }>(
        'SELECT enabled, quarantined FROM opc.capability_head WHERE company_id = $1 AND capability_id = $2',
        [seeded.companyId, safeCapId],
      );
      expect(safeHeadRes.rows[0]).toEqual({ enabled: true, quarantined: false });

      // Hybrid RAG immediately drops mRoot and mDerived while keeping mUnrelated!
      const ragAfterRevoke = await queryHybridRag(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        queryText: 'upstream telemetry feed news deduplication',
        limit: 10,
      });
      const hitIds = ragAfterRevoke.result.hits.map((h) => h.memory.memoryId);
      expect(hitIds).not.toContain(mRoot.memoryId);
      expect(hitIds).not.toContain(mDerived.memoryId);

      // Cannot propose a new memory referencing an already-revoked source
      await expectOpcErrorCode(
        proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'late-prop-revoked-src',
          scopeRef: 'org:eng',
          factKey: 'late.fact',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Late Claim',
          contentText: 'Another claim from retracted wire',
          sourceRef: 'doc:upstream-wire',
        }),
        'FORBIDDEN',
      );

      // Cannot resurrect INVALIDATED / source-revoked memoryId via proposeMemory
      await expectOpcErrorCode(
        proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'resurrect-root-mem',
          memoryId: mRoot.memoryId,
          scopeRef: 'org:eng',
          factKey: 'fact.root',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Resurrected Root',
          contentText: 'Attempt to resurrect invalidated root',
          sourceRef: 'doc:clean-new-source',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'resurrect-derived-mem',
          memoryId: mDerived.memoryId,
          scopeRef: 'org:eng',
          factKey: 'fact.derived',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Resurrected Derived',
          contentText: 'Attempt to resurrect invalidated derived memory',
          sourceRef: 'doc:clean-new-source',
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Also verify defense-in-depth if a VERIFIED memory has its source revoked after verification
      const preRevokeMem = await proposeMemory(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'pre-revoke-verif-prop',
        scopeRef: 'org:eng',
        factKey: 'pre.revoke',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Pre-revoke verified fact',
        contentText: 'Fact verified before source revocation',
        sourceRef: 'doc:to-be-revoked',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'pre-revoke-verif-pass',
        memoryId: preRevokeMem.result.memory.memoryId,
        verdict: 'PASS',
      });
      await pool.query(
        `INSERT INTO opc.memory_revocation (
           company_id, id, target_ref, memory_id, source_ref, revoked_by_principal_id,
           reason, revocation_epoch, impact_complete, impacted_count
         ) VALUES ($1, $2, 'source:doc:to-be-revoked', NULL, 'doc:to-be-revoked', $3, 'Concurrent tombstone', 99, true, 0)`,
        [seeded.companyId, randomUUID(), seeded.founderPrincipalId],
      );
      await expectOpcErrorCode(
        promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'late-prom-revoked-src',
          memoryId: preRevokeMem.result.memory.memoryId,
        }),
        'FORBIDDEN',
      );

      // Seed EVALUATING and CANARY capabilities (without enabled capability_head) to verify full overflow quarantine
      const evalOnlyCapId = capabilityId(randomUUID());
      const evalOnlyVerId = randomUUID();
      const canaryOnlyCapId = capabilityId(randomUUID());
      const canaryOnlyVerId = randomUUID();
      await pool.query(
        `INSERT INTO opc.capability_identity (
           company_id, id, slug, kind, owner_org_id, owner_principal_id
         ) VALUES
           ($1, $2, 'eval-only-tool', 'Tool', $3, $4),
           ($1, $5, 'canary-only-tool', 'Tool', $3, $4)`,
        [seeded.companyId, evalOnlyCapId, seeded.rootOrgId, seeded.founderPrincipalId, canaryOnlyCapId],
      );
      await pool.query(
        `INSERT INTO opc.capability_version (
           company_id, id, capability_id, version, kind, status, producer_principal_id, content_hash
         ) VALUES
           ($1, $2, $3, 1, 'Tool', 'DRAFT', $4, $5),
           ($1, $6, $7, 1, 'Tool', 'DRAFT', $4, $5)`,
        [
          seeded.companyId,
          evalOnlyVerId,
          evalOnlyCapId,
          seeded.founderPrincipalId,
          'c'.repeat(64),
          canaryOnlyVerId,
          canaryOnlyCapId,
        ],
      );
      const canaryEvalId = randomUUID();
      await pool.query(
        `INSERT INTO opc.evaluation_record (
           company_id, id, capability_version_id, producer_principal_id, reviewer_principal_id,
           dataset_ref, dataset_hash, rubric_hash, verdict
         ) VALUES ($1, $2, $3, $4, $5, 'ds:1', $6, $6, 'PASS')`,
        [
          seeded.companyId,
          canaryEvalId,
          canaryOnlyVerId,
          seeded.founderPrincipalId,
          reviewer.result.principalId,
          'd'.repeat(64),
        ],
      );
      await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
        evalOnlyVerId,
      ]);
      await pool.query("UPDATE opc.capability_version SET status = 'EVALUATING' WHERE id = $1", [
        canaryOnlyVerId,
      ]);
      await pool.query('UPDATE opc.capability_version SET last_evaluation_id = $2 WHERE id = $1', [
        canaryOnlyVerId,
        canaryEvalId,
      ]);
      await pool.query("UPDATE opc.capability_version SET status = 'CANARY' WHERE id = $1", [
        canaryOnlyVerId,
      ]);

      // Overflow fail-closed quarantine test (maxLineageNodes = 2 with 3 downstream edges)
      for (const idx of [1, 2, 3]) {
        const overflowMem = await proposeMemory(bus, embedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `overflow-mem-${idx}`,
          scopeRef: 'org:eng',
          factKey: `fact.overflow.${idx}`,
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: `Overflow Child ${idx}`,
          contentText: `Downstream memory ${idx} derived from overflow source`,
          sourceRef: `doc:overflow-child-${idx}`,
        });
        await addLineageEdge(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `overflow-edge-${idx}`,
          sourceRef: `memory:${overflowMem.result.memory.memoryId}`,
          targetRef: 'source:overflow-source',
          relation: 'DERIVED_FROM',
        });
      }

      const overflowDisabledToolNames: string[] = [];
      const overflowRevoke = await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'rev-overflow-1',
        sourceRef: 'overflow-source',
        reason: 'Massive downstream fanout',
        maxLineageNodes: 2,
        onDisabled: (names) => {
          overflowDisabledToolNames.push(...names);
        },
      });
      expect(overflowRevoke.result.impactComplete).toBe(false);
      expect(overflowRevoke.result.overflowQuarantined).toBe(true);
      expect(overflowRevoke.result.revocationEpoch).toBe(100);
      expect(overflowRevoke.result.disabledToolNames).toEqual(
        expect.arrayContaining(['eval-only-tool', 'canary-only-tool']),
      );
      expect(overflowDisabledToolNames).toEqual(overflowRevoke.result.disabledToolNames);

      // Previously unrelated safeCapId AND EVALUATING/CANARY capabilities MUST now be fail-closed quarantined!
      const safeHeadAfterOverflow = await pool.query<{ enabled: boolean; quarantined: boolean }>(
        'SELECT enabled, quarantined FROM opc.capability_head WHERE company_id = $1 AND capability_id = $2',
        [seeded.companyId, safeCapId],
      );
      expect(safeHeadAfterOverflow.rows[0]).toEqual({ enabled: false, quarantined: true });

      const extraCapStatuses = await pool.query<{ id: string; status: string }>(
        'SELECT id, status FROM opc.capability_version WHERE company_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC',
        [seeded.companyId, [evalOnlyVerId, canaryOnlyVerId].sort()],
      );
      expect(extraCapStatuses.rows.map((r) => r.status)).toEqual(['QUARANTINED', 'QUARANTINED']);

      const extraCapHeads = await pool.query<{ capability_id: string; enabled: boolean; quarantined: boolean }>(
        'SELECT capability_id, enabled, quarantined FROM opc.capability_head WHERE company_id = $1 AND capability_id = ANY($2::uuid[])',
        [seeded.companyId, [evalOnlyCapId, canaryOnlyCapId]],
      );
      expect(extraCapHeads.rows).toHaveLength(2);
      for (const row of extraCapHeads.rows) {
        expect({ enabled: row.enabled, quarantined: row.quarantined }).toEqual({
          enabled: false,
          quarantined: true,
        });
      }

      // Previously unrelated promoted memory MUST now be marked stale AND hidden from Hybrid RAG & current BiTemporal query!
      const unrelatedMemHead = await pool.query<{ stale: boolean }>(
        'SELECT stale FROM opc.memory_head WHERE company_id = $1 AND memory_id = $2',
        [seeded.companyId, mUnrelated.memoryId],
      );
      expect(unrelatedMemHead.rows[0]?.stale).toBe(true);

      const ragAfterOverflow = await queryHybridRag(bus, embedder, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        queryText: 'Grid-scale LFP battery array telemetry',
        limit: 10,
      });
      expect(ragAfterOverflow.result.hits.map((h) => h.memory.memoryId)).not.toContain(
        mUnrelated.memoryId,
      );

      const biTempAfterOverflow = await queryBiTemporalMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        scopeRef: 'org:eng',
      });
      expect(biTempAfterOverflow.result.memories.map((m) => m.memoryId)).not.toContain(
        mUnrelated.memoryId,
      );

      const outboxOverflow = await pool.query<{ event_type: string }>(
        `SELECT event_type FROM opc.outbox_event
         WHERE company_id = $1 AND event_type = 'memory.revocation.overflow_quarantine'`,
        [seeded.companyId],
      );
      expect(outboxOverflow.rows).toHaveLength(1);
    });
  });
});
