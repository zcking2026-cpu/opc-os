import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
  createSystemChangeProposal,
  executeStagingPatchBuild,
  issueSystemReleaseDecision,
  promoteMemory,
  proposeMemory,
  queryHybridRag,
  recordCanaryTelemetryAndGuard,
  recordCostMeasurement,
  recordExecutionExperience,
  registerSystemScopeBaseline,
  retrieveExecutionExperiences,
  runSelfDiagnosisScan,
  verifyMemory,
  verifyStagingBuildAttestation,
  type StagingCiVerificationPort,
  type StagingPatchSandboxPort,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  HttpEmbeddingProvider,
  LocalArtifactStore,
  type EmbeddingProviderDescriptor,
  type EmbeddingProviderPort,
  type FetchLike,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  claimStep,
  createPrincipal,
  createTask,
  openEnvelope,
  registerProviderAccount,
  settleUsage,
  stopCompany,
  submitStepOutcome,
  transitionTask,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  registerContinuityPlan,
  registerTechDebtItem,
  transitionDegradationTier,
} from '../../packages/operations/src/index.js';
import { transitionAgentLifecycle } from '../../packages/org/src/index.js';
import {
  OpcError,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  type CompanyId,
  type EnvelopeId,
  type PrincipalId,
  type SystemChangeProposalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 16,
  maxRequests: 16,
  maxQueued: 32,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function createCountingEmbeddingSpy(options?: {
  readonly transport?: 'local' | 'external' | 'omitted';
  readonly providerId?: string;
}): {
  readonly provider: EmbeddingProviderPort;
  readonly getEmbedCount: () => number;
  readonly getEmbeddedTexts: () => readonly string[];
  readonly reset: () => void;
} {
  const inner = new DeterministicEmbeddingProvider();
  const texts: string[] = [];
  const transportMode = options?.transport ?? 'local';
  return {
    provider: {
      describe: (): EmbeddingProviderDescriptor => {
        const base = inner.describe();
        const providerId = options?.providerId ?? base.providerId;
        if (transportMode === 'omitted') {
          return {
            providerId,
            indexVersion: base.indexVersion,
            dimensions: base.dimensions,
          };
        }
        return {
          providerId,
          indexVersion: base.indexVersion,
          dimensions: base.dimensions,
          transport: transportMode,
        };
      },
      embed: async (text: string) => {
        texts.push(text);
        return await inner.embed(text);
      },
    },
    getEmbedCount: () => texts.length,
    getEmbeddedTexts: () => [...texts],
    reset: () => {
      texts.length = 0;
    },
  };
}

function createCountingHttpEmbeddingProvider(): {
  readonly provider: HttpEmbeddingProvider;
  readonly getFetchCount: () => number;
  readonly reset: () => void;
} {
  const inner = new DeterministicEmbeddingProvider();
  let fetchCount = 0;
  const fetchFn: FetchLike = async (_input, init) => {
    fetchCount += 1;
    const parsedBody = JSON.parse(String(init?.body ?? '{}')) as { readonly input?: string };
    const vector = await inner.embed(parsedBody.input ?? 'fallback');
    return new Response(
      JSON.stringify({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [...vector] }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const provider = new HttpEmbeddingProvider({
    baseUrl: 'https://embeddings.example.invalid/v1',
    model: 'text-embedding-3-small',
    providerId: 'http-rag-spy',
    indexVersion: inner.describe().indexVersion,
    fetchFn,
  });
  return {
    provider,
    getFetchCount: () => fetchCount,
    reset: () => {
      fetchCount = 0;
    },
  };
}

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

async function countDeniedAudits(
  pool: TestPool,
  companyIdValue: CompanyId,
  principalIdValue?: PrincipalId,
): Promise<number> {
  const res =
    principalIdValue !== undefined
      ? await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.audit_log
           WHERE company_id = $1 AND principal_id = $2 AND decision = 'DENY'`,
          [companyIdValue, principalIdValue],
        )
      : await pool.query<{ readonly cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
           FROM opc.audit_log
           WHERE company_id = $1 AND decision = 'DENY'`,
          [companyIdValue],
        );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

function makeCleanStagingRunner(
  scopeRef: string,
  rdCostMicroUsd: bigint,
): StagingPatchSandboxPort {
  const sourceContent = [
    `// Candidate patch for ${scopeRef}`,
    'export function normalizeWhitespace(text: string): string {',
    '  return text.trim().replace(/\\s+/g, " ");',
    '}',
    '',
  ].join('\n');
  const baseLines = DEFAULT_BUILTIN_TS_BASELINE_SOURCE.trimEnd().split('\n');
  const candLines = sourceContent.trimEnd().split('\n');
  const unifiedDiff = [
    `diff --git a/${scopeRef} b/${scopeRef}`,
    `--- a/${scopeRef}`,
    `+++ b/${scopeRef}`,
    `@@ -1,${baseLines.length} +1,${candLines.length} @@`,
    ...baseLines.map((line) => `-${line}`),
    ...candLines.map((line) => `+${line}`),
    '',
  ].join('\n');

  return {
    resolveBaselineSource: async () => DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
    runStagingBuild: async (req) => ({
      status: 'completed',
      clientRequestKey: req.clientRequestKey,
      unifiedDiff,
      sourceContent,
      sandboxImageDigest: 'sha256:batch3-canary-telemetry-only-image',
      networkMode: 'none',
      prodCredsPresent: false,
      touchedPaths: [scopeRef],
      rdCostMicroUsd: nonNegativeMicroUsd(rdCostMicroUsd),
      testResult: { passed: true, networkMode: 'none', prodCredsPresent: false },
    }),
  };
}

function makeCleanCiVerifier(ciCostMicroUsd: bigint): StagingCiVerificationPort {
  return {
    resolveBaselineSource: async () => DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
    verifyCandidateInSandbox: async (req) => ({
      sampleSize: 10,
      observedPasses: 10,
      unknownCount: 0,
      verdict: 'PASS',
      networkMode: 'none',
      prodCredsPresent: false,
      sandboxImageDigest: req.sandboxImageDigest,
      ciCostMicroUsd: nonNegativeMicroUsd(ciCostMicroUsd),
      logs: 'clean ci pass',
    }),
  };
}

async function seedCohortMeasuredUsage(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly actorPrincipalId: PrincipalId;
    readonly envelopeId: EnvelopeId;
    readonly scopeRef: string;
    readonly targetHash: string;
    readonly canaryProposalId?: SystemChangeProposalId;
    readonly totalAmountMicroUsd: bigint;
    readonly runCount: number;
    readonly keyPrefix: string;
    readonly modelName: string;
    readonly workloadUnitKey: string;
  },
): Promise<readonly string[]> {
  const svcWorker = await createPrincipal(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-svc-worker`,
    kind: 'service',
    name: `Cohort Worker ${params.keyPrefix}`,
    permissions: [
      'task.create',
      'task.transition',
      'step.claim',
      'step.result.submit',
      'usage.settle',
    ],
  });
  const workerId = svcWorker.result.principalId;
  const task = await createTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-task`,
    title: `Cohort ${params.keyPrefix}`,
    businessScope: params.scopeRef,
    envelopeId: params.envelopeId,
    metadata: { workloadUnitKey: params.workloadUnitKey },
    steps: Array.from({ length: params.runCount }, (_, i) => ({
      stepKey: `s-${i}`,
      title: `Cohort step ${i}`,
      capabilityRef: params.scopeRef,
      assignedPrincipalId: workerId,
    })),
  });
  await transitionTask(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.actorPrincipalId,
    idempotencyKey: `${params.keyPrefix}-ready`,
    taskId: task.result.taskId,
    targetStatus: 'READY',
    expectedVersion: 1,
  });

  const perRun = params.totalAmountMicroUsd / BigInt(params.runCount);
  const remainder = params.totalAmountMicroUsd % BigInt(params.runCount);
  const usageIds: string[] = [];
  for (let i = 0; i < params.runCount; i += 1) {
    const step = task.result.steps[i]!;
    const amount = i === 0 ? perRun + remainder : perRun;
    const claimed = await claimStep(bus, {
      companyId: params.companyId,
      actorPrincipalId: workerId,
      idempotencyKey: `${params.keyPrefix}-claim-${i}`,
      stepId: step.stepId,
      executedReleaseHash: params.targetHash,
      ...(params.canaryProposalId !== undefined
        ? { canaryProposalId: params.canaryProposalId }
        : {}),
    });
    const settled = await settleUsage(bus, {
      companyId: params.companyId,
      actorPrincipalId: params.actorPrincipalId,
      idempotencyKey: `${params.keyPrefix}-settle-${i}`,
      envelopeId: params.envelopeId,
      providerAccount: 'openai:main',
      billLine: `${params.keyPrefix}-bill-${i}`,
      amountMicroUsd: nonNegativeMicroUsd(amount),
      modelName: params.modelName,
      taskId: task.result.taskId,
      stepId: step.stepId,
      runId: claimed.result.runId,
      principalId: workerId,
      businessScope: params.scopeRef,
      executedReleaseHash: params.targetHash,
      metadata: {
        runId: claimed.result.runId,
        workloadUnitKey: params.workloadUnitKey,
      },
    });
    await submitStepOutcome(bus, {
      kind: 'submit_result',
      companyId: params.companyId,
      actorPrincipalId: workerId,
      taskId: task.result.taskId,
      stepId: step.stepId,
      runId: claimed.result.runId,
      leaseId: claimed.result.leaseId,
      fencingEpoch: claimed.result.fencingEpoch,
      idempotencyKey: `${params.keyPrefix}-submit-${i}`,
      output: { ok: true },
    });
    usageIds.push(settled.result.usageEntryId);
  }
  return usageIds;
}

describe('Batch 3 CrossVerify Fixes: F-001 Auth-Before-Embed, F-008 Execution RAG rrfK, and F-006 Canary telemetryOnly', () => {
  it('1) proposeMemory performs 0 embed() calls on missing grant, stopped tenant, cross-org/ownership denial, idempotent replay, and idempotency conflict; 1 embed() on valid write', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'F001 Memory Auth Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'f001-mem-boot',
      });
      const bus = new CommandBus(pool);
      const spy = createCountingEmbeddingSpy();

      const engOrg = orgId(randomUUID());
      const finOrg = orgId(randomUUID());
      await pool.query(
        `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
         VALUES ($1, $2, $3, 'Engineering'), ($1, $4, $3, 'Finance')`,
        [seeded.companyId, engOrg, seeded.rootOrgId, finOrg],
      );

      const noGrantActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-mem-nogrant',
        orgId: engOrg,
        kind: 'human',
        name: 'No Route Grant',
        permissions: ['view.query'],
      });
      const engWriter = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-mem-eng-writer',
        orgId: engOrg,
        kind: 'human',
        name: 'Eng Writer',
        permissions: ['org.request.route', 'view.query'],
      });
      const otherWriter = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-mem-other-writer',
        orgId: engOrg,
        kind: 'human',
        name: 'Other Eng Writer',
        permissions: ['org.request.route', 'view.query'],
      });

      // a) Actor lacks org.request.route grant -> FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBeforeNoGrant = await countDeniedAudits(
        pool,
        seeded.companyId,
        noGrantActor.result.principalId,
      );
      await expectOpcErrorCode(
        proposeMemory(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: noGrantActor.result.principalId,
          idempotencyKey: 'f001-mem-deny-nogrant',
          scopeRef: 'org:eng',
          factKey: 'secret.fact',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Unauthorized Write',
          contentText: 'Must never hit external embedding provider',
          sourceRef: 'doc:unauth',
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, seeded.companyId, noGrantActor.result.principalId),
      ).toBe(deniesBeforeNoGrant + 1);

      // b) Cross-org write by non-privileged actor -> FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBeforeCrossOrg = await countDeniedAudits(
        pool,
        seeded.companyId,
        engWriter.result.principalId,
      );
      await expectOpcErrorCode(
        proposeMemory(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: engWriter.result.principalId,
          idempotencyKey: 'f001-mem-deny-cross-org',
          orgId: finOrg,
          scopeRef: 'org:fin',
          factKey: 'fin.secret',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Cross-Org Attempt',
          contentText: 'Must fail preflight before embed',
          sourceRef: 'doc:cross-org',
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, seeded.companyId, engWriter.result.principalId),
      ).toBe(deniesBeforeCrossOrg + 1);

      // c) Valid authorized write -> succeeds with exactly 1 embed() call
      const validInput = {
        companyId: seeded.companyId,
        actorPrincipalId: engWriter.result.principalId,
        idempotencyKey: 'f001-mem-valid-1',
        scopeRef: 'org:eng',
        factKey: 'eng.latency',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic' as const,
        epistemicType: 'Fact' as const,
        title: 'Latency Baseline',
        contentText: 'API p95 latency stabilized at 120ms',
        sourceRef: 'doc:eng-1',
      };
      const created = await proposeMemory(bus, spy.provider, validInput);
      expect(created.replayed).toBe(false);
      expect(spy.getEmbedCount()).toBe(1);

      // d) Non-owner revision append by unprivileged actor -> FORBIDDEN, 0 additional embed() calls, DENY audit
      const deniesBeforeOwner = await countDeniedAudits(
        pool,
        seeded.companyId,
        otherWriter.result.principalId,
      );
      await expectOpcErrorCode(
        proposeMemory(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: otherWriter.result.principalId,
          idempotencyKey: 'f001-mem-deny-owner',
          memoryId: created.result.memory.memoryId,
          scopeRef: 'org:eng',
          factKey: 'eng.latency',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Hijacked Revision',
          contentText: 'Non-owner should never call embed',
          sourceRef: 'doc:eng-hijack',
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(1);
      expect(
        await countDeniedAudits(pool, seeded.companyId, otherWriter.result.principalId),
      ).toBe(deniesBeforeOwner + 1);

      // e) Completed idempotent replay -> replayed: true, 0 additional embed() calls
      const replayed = await proposeMemory(bus, spy.provider, validInput);
      expect(replayed.replayed).toBe(true);
      expect(replayed.result.memory.memoryId).toBe(created.result.memory.memoryId);
      expect(spy.getEmbedCount()).toBe(1);

      // f) Conflicting idempotency key (same key, different payload) -> IDEMPOTENCY_CONFLICT, 0 additional embed() calls
      await expectOpcErrorCode(
        proposeMemory(bus, spy.provider, {
          ...validInput,
          contentText: 'Mutated payload reusing same idempotency key',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(spy.getEmbedCount()).toBe(1);

      // g) Stopped tenant -> COMPANY_STOPPED, 0 additional embed() calls
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-mem-stop',
        reason: 'Emergency halt test',
      });
      await expectOpcErrorCode(
        proposeMemory(bus, spy.provider, {
          ...validInput,
          idempotencyKey: 'f001-mem-after-stop',
        }),
        'COMPANY_STOPPED',
      );
      expect(spy.getEmbedCount()).toBe(1);
    });
  });

  it('2) queryHybridRag performs 0 embed() calls on missing view.query grant and inactive actor, and succeeds for authorized principals including on a stopped company', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'F001 Hybrid RAG Auth Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'f001-rag-boot',
      });
      const bus = new CommandBus(pool);
      const spy = createCountingEmbeddingSpy();

      const proposer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-rag-proposer',
        kind: 'human',
        name: 'Proposer',
        permissions: ['org.request.route', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-rag-reviewer',
        kind: 'human',
        name: 'Reviewer',
        permissions: ['step.verify', 'view.query'],
      });
      const noViewActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-rag-noview',
        kind: 'human',
        name: 'No View Grant',
        permissions: ['org.request.route'],
      });
      const inactiveActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-rag-inactive',
        kind: 'human',
        name: 'Inactive Reader',
        active: false,
        permissions: ['view.query'],
      });

      // Seed & promote one visible memory
      const prop = await proposeMemory(bus, spy.provider, {
        companyId: seeded.companyId,
        actorPrincipalId: proposer.result.principalId,
        idempotencyKey: 'f001-rag-seed-prop',
        scopeRef: 'org:eng',
        factKey: 'cache.ttl',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Redis Cache TTL',
        contentText: 'Production cache TTL for news deduplication is 300 seconds',
        sourceRef: 'doc:cache-1',
      });
      await verifyMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: reviewer.result.principalId,
        idempotencyKey: 'f001-rag-seed-verify',
        memoryId: prop.result.memory.memoryId,
        verdict: 'PASS',
        evidenceRefs: ['ev:1'],
      });
      await promoteMemory(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-rag-seed-promote',
        memoryId: prop.result.memory.memoryId,
      });

      spy.reset();

      // a) Actor lacking view.query grant -> FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBeforeNoView = await countDeniedAudits(
        pool,
        seeded.companyId,
        noViewActor.result.principalId,
      );
      await expectOpcErrorCode(
        queryHybridRag(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: noViewActor.result.principalId,
          queryText: 'Redis cache TTL news deduplication',
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, seeded.companyId, noViewActor.result.principalId),
      ).toBe(deniesBeforeNoView + 1);

      // b) Inactive actor -> NOT_FOUND_OR_FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBeforeInactive = await countDeniedAudits(
        pool,
        seeded.companyId,
        inactiveActor.result.principalId,
      );
      await expectOpcErrorCode(
        queryHybridRag(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: inactiveActor.result.principalId,
          queryText: 'Redis cache TTL news deduplication',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, seeded.companyId, inactiveActor.result.principalId),
      ).toBe(deniesBeforeInactive + 1);

      // c) Authorized principal succeeds with 1 embed() call
      const okActive = await queryHybridRag(bus, spy.provider, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        queryText: 'Redis cache TTL news deduplication',
      });
      expect(spy.getEmbedCount()).toBe(1);
      expect(okActive.result.hits.length).toBeGreaterThanOrEqual(1);
      expect(okActive.result.hits[0]!.memory.memoryId).toBe(prop.result.memory.memoryId);

      // d) Authorized read still succeeds on a stopped company (QueryAuthorizedView)
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-rag-stop',
        reason: 'Stopped read-only audit check',
      });
      const okStopped = await queryHybridRag(bus, spy.provider, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        queryText: 'Redis cache TTL news deduplication',
      });
      expect(spy.getEmbedCount()).toBe(2);
      expect(okStopped.result.hits.length).toBeGreaterThanOrEqual(1);

      // e) Unauthorized actor remains blocked with 0 embed() calls while company is stopped
      await expectOpcErrorCode(
        queryHybridRag(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: noViewActor.result.principalId,
          queryText: 'Redis cache TTL news deduplication',
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(2);
    });
  });

  it('3) recordExecutionExperience performs 0 embed() calls on unauthorized actor, cross-org denial, completed replay, idempotency conflict, and stopped company', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'F001 Exec Experience Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'f001-exp-boot',
      });
      const bus = new CommandBus(pool);
      const spy = createCountingEmbeddingSpy();

      const engOrg = orgId(randomUUID());
      const finOrg = orgId(randomUUID());
      await pool.query(
        `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
         VALUES ($1, $2, $3, 'Engineering'), ($1, $4, $3, 'Finance')`,
        [seeded.companyId, engOrg, seeded.rootOrgId, finOrg],
      );

      const noGrantActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-exp-nogrant',
        orgId: engOrg,
        kind: 'human',
        name: 'No Route Grant',
        permissions: ['view.query'],
      });
      const engWriter = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-exp-eng-writer',
        orgId: engOrg,
        kind: 'human',
        name: 'Eng Experience Writer',
        permissions: ['org.request.route', 'view.query'],
      });

      // a) Unauthorized actor -> FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBeforeUnauth = await countDeniedAudits(
        pool,
        seeded.companyId,
        noGrantActor.result.principalId,
      );
      await expectOpcErrorCode(
        recordExecutionExperience(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: noGrantActor.result.principalId,
          idempotencyKey: 'f001-exp-unauth',
          scopeRef: 'org:eng',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Unauthorized experience must not embed',
          costMicroUsd: microUsd(1_000n),
          durationMs: 120,
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, seeded.companyId, noGrantActor.result.principalId),
      ).toBe(deniesBeforeUnauth + 1);

      // b) Cross-org denial -> FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBeforeCrossOrg = await countDeniedAudits(
        pool,
        seeded.companyId,
        engWriter.result.principalId,
      );
      await expectOpcErrorCode(
        recordExecutionExperience(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: engWriter.result.principalId,
          idempotencyKey: 'f001-exp-cross-org',
          orgId: finOrg,
          scopeRef: 'org:fin',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Cross-org experience must fail before embed',
          costMicroUsd: microUsd(1_000n),
          durationMs: 90,
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, seeded.companyId, engWriter.result.principalId),
      ).toBe(deniesBeforeCrossOrg + 1);

      // c) Valid authorized write -> succeeds with 1 embed() call
      const validInput = {
        companyId: seeded.companyId,
        actorPrincipalId: engWriter.result.principalId,
        idempotencyKey: 'f001-exp-valid-1',
        scopeRef: 'org:eng',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS' as const,
        summaryText: 'Batch compiler caching reduced build latency cleanly',
        costMicroUsd: microUsd(2_500n),
        durationMs: 240,
      };
      const recorded = await recordExecutionExperience(bus, spy.provider, validInput);
      expect(recorded.replayed).toBe(false);
      expect(spy.getEmbedCount()).toBe(1);

      // d) Completed idempotent replay -> replayed: true, 0 additional embed() calls
      const replayed = await recordExecutionExperience(bus, spy.provider, validInput);
      expect(replayed.replayed).toBe(true);
      expect(replayed.result.experienceId).toBe(recorded.result.experienceId);
      expect(spy.getEmbedCount()).toBe(1);

      // e) Conflicting idempotency key -> IDEMPOTENCY_CONFLICT, 0 additional embed() calls
      await expectOpcErrorCode(
        recordExecutionExperience(bus, spy.provider, {
          ...validInput,
          summaryText: 'Different summary text with colliding idempotency key',
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(spy.getEmbedCount()).toBe(1);

      // f) Stopped company -> COMPANY_STOPPED, 0 additional embed() calls
      await stopCompany(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f001-exp-stop',
        reason: 'Stopped tenant test',
      });
      await expectOpcErrorCode(
        recordExecutionExperience(bus, spy.provider, {
          ...validInput,
          idempotencyKey: 'f001-exp-after-stop',
        }),
        'COMPANY_STOPPED',
      );
      expect(spy.getEmbedCount()).toBe(1);
    });
  });

  it('4) retrieveExecutionExperiences performs 0 embed() calls on unauthorized actor and honors custom rrfK (F-008)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'F001 F008 Exec RAG Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'f008-exp-boot',
      });
      const bus = new CommandBus(pool);
      const spy = createCountingEmbeddingSpy();

      const noViewActor = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f008-exp-noview',
        kind: 'human',
        name: 'No View Actor',
        permissions: ['org.request.route'],
      });

      const recorded = await recordExecutionExperience(bus, spy.provider, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'f008-exp-seed-1',
        scopeRef: 'org:eng',
        purpose: 'ops',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'PostgreSQL index tuning eliminated sequential scan bottleneck',
        costMicroUsd: microUsd(1_200n),
        durationMs: 180,
      });

      spy.reset();

      // a) Unauthorized actor -> FORBIDDEN, 0 embed() calls, DENY audit
      const deniesBefore = await countDeniedAudits(
        pool,
        seeded.companyId,
        noViewActor.result.principalId,
      );
      await expectOpcErrorCode(
        retrieveExecutionExperiences(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: noViewActor.result.principalId,
          queryText: 'PostgreSQL index tuning sequential scan bottleneck',
        }),
        'FORBIDDEN',
      );
      expect(spy.getEmbedCount()).toBe(0);
      expect(await countDeniedAudits(pool, seeded.companyId, noViewActor.result.principalId)).toBe(
        deniesBefore + 1,
      );

      // b) Invalid rrfK -> VALIDATION_ERROR, 0 embed() calls
      await expectOpcErrorCode(
        retrieveExecutionExperiences(bus, spy.provider, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          queryText: 'PostgreSQL index tuning sequential scan bottleneck',
          rrfK: 0,
        }),
        'VALIDATION_ERROR',
      );
      expect(spy.getEmbedCount()).toBe(0);

      // c) Default rrfK (= 60): denseRank=1 & lexicalRank=1 => 1/61 + 1/61 = 2/61
      const defaultRes = await retrieveExecutionExperiences(bus, spy.provider, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        queryText: 'PostgreSQL index tuning sequential scan bottleneck',
      });
      expect(spy.getEmbedCount()).toBe(1);
      expect(defaultRes.result.hits).toHaveLength(1);
      expect(defaultRes.result.hits[0]!.experienceId).toBe(recorded.result.experienceId);
      expect(defaultRes.result.hits[0]!.denseRank).toBe(1);
      expect(defaultRes.result.hits[0]!.lexicalRank).toBe(1);
      expect(defaultRes.result.hits[0]!.rrfScoreNum).toBe('2');
      expect(defaultRes.result.hits[0]!.rrfScoreDen).toBe('61');

      // d) Custom rrfK (= 10): denseRank=1 & lexicalRank=1 => 1/11 + 1/11 = 2/11
      const customKRes = await retrieveExecutionExperiences(bus, spy.provider, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        queryText: 'PostgreSQL index tuning sequential scan bottleneck',
        rrfK: 10,
      });
      expect(spy.getEmbedCount()).toBe(2);
      expect(customKRes.result.hits).toHaveLength(1);
      expect(customKRes.result.hits[0]!.experienceId).toBe(recorded.result.experienceId);
      expect(customKRes.result.hits[0]!.rrfScoreNum).toBe('2');
      expect(customKRes.result.hits[0]!.rrfScoreDen).toBe('11');
      expect(customKRes.result.hits[0]!.rrfScore).toBeGreaterThan(
        defaultRes.result.hits[0]!.rrfScore,
      );
    });
  });

  it('5) recordCanaryTelemetryAndGuard telemetryOnly rejects caller requestedTrafficBps, preserves concurrent traffic reduction (1000 -> 500 bps), and still triggers AUTO_ROLLBACK_QUARANTINE on breach (F-006)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-batch3-f006-'));
    const artifactStore = new LocalArtifactStore(tempStoreDir);
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const company = await bootstrapCompany(pool, {
          companyName: 'F006 Canary TelemetryOnly Corp',
          capMicroUsd: microUsd(50_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'f006-canary-boot',
        });
        const bus = new CommandBus(pool);

        const proposer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-proposer',
          kind: 'human',
          name: 'Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const implementer = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-implementer',
          kind: 'human',
          name: 'Implementer',
          permissions: ['org.request.route', 'view.query'],
        });
        const verifier = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-verifier',
          kind: 'human',
          name: 'Verifier',
          permissions: ['step.verify', 'view.query'],
        });
        const operator = await createPrincipal(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-operator',
          kind: 'human',
          name: 'Canary Operator',
          permissions: ['org.request.route', 'view.query'],
        });

        const scopeRef = 'tools/context/f006-telemetry-only.ts';
        const baselineHash = sha256Hex(DEFAULT_BUILTIN_TS_BASELINE_SOURCE);
        const baseArt = await artifactStore.writeContent({
          companyId: company.companyId,
          logicalId: 'baselines/f006/v1.0.0.ts',
          bytes: DEFAULT_BUILTIN_TS_BASELINE_SOURCE,
        });
        await registerSystemScopeBaseline(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-baseline-reg',
          scopeRef,
          baselineHash,
          activeReleaseRef: 'v1.0.0',
          artifactRef: baseArt.storageRef,
          artifactSha256: baseArt.contentHash,
        });
        await registerTechDebtItem(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-debt',
          assetRef: scopeRef,
          assetKind: 'MODULE',
          criticality: 'CRITICAL_GUARD',
          ownerPrincipalId: company.founderPrincipalId,
          purpose: 'Upkeep hotspot for canary telemetryOnly test',
          maintenanceCommitment: 'Weekly',
          exitCriteria: 'Automated patch',
          upkeepCostMicroUsd: microUsd(400_000n),
        });
        const scan = await runSelfDiagnosisScan(bus, {
          companyId: company.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'f006-scan',
          costAnomalyThresholdMicroUsd: microUsd(100_000n),
        });
        const finding =
          scan.result.findings.find((f) => f.evidenceRefs.includes(scopeRef)) ??
          scan.result.findings[0]!;

        const prop = await createSystemChangeProposal(bus, {
          companyId: company.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'f006-prop',
          findingId: finding.findingId,
          title: 'F006 TelemetryOnly Patch',
          baseRelease: 'v1.0.0',
          baselineHash,
          scopeRef,
          riskLevel: 'HIGH',
          evidenceRefs: [...finding.evidenceRefs],
          targetMetrics: { p95TargetMs: 120, expectedSavingsMicroUsd: '150000' },
          costCapMicroUsd: microUsd(500_000n),
          trafficCapBps: 5_000,
          rollbackPlan: { previousReleaseRef: 'v0.9.9', dataMigrationCompatible: true },
          proposerPrincipalId: proposer.result.principalId,
          implementerPrincipalId: implementer.result.principalId,
        });

        const rdCost = 50_000n;
        const ciCost = 30_000n;
        const built = await executeStagingPatchBuild(
          bus,
          { stagingRunner: makeCleanStagingRunner(scopeRef, rdCost), artifactStore },
          {
            companyId: company.companyId,
            actorPrincipalId: implementer.result.principalId,
            idempotencyKey: 'f006-build',
            proposalId: prop.result.proposalId,
            clientRequestKey: `ck-f006-${randomUUID()}`,
            rdCostMicroUsd: nonNegativeMicroUsd(rdCost),
          },
        );
        const receipt = built.result.buildReceipt!;
        const verified = await verifyStagingBuildAttestation(
          bus,
          { ciVerifier: makeCleanCiVerifier(ciCost), artifactStore },
          {
            companyId: company.companyId,
            actorPrincipalId: verifier.result.principalId,
            idempotencyKey: 'f006-verify',
            proposalId: prop.result.proposalId,
            unifiedDiff: receipt.unifiedDiff,
            sourceDigest: receipt.sourceDigest,
            dependenciesLockDigest: receipt.dependenciesLockDigest,
            sandboxImageDigest: receipt.sandboxImageDigest,
            rdCostMicroUsd: receipt.rdCostMicroUsd,
            ciCostMicroUsd: nonNegativeMicroUsd(ciCost),
          },
        );

        const accountRes = await pool.query<{ readonly id: string }>(
          'SELECT id FROM opc.budget_account WHERE company_id = $1 LIMIT 1',
          [company.companyId],
        );
        const env = await openEnvelope(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-cost-env',
          accountId: accountRes.rows[0]!.id as never,
          label: 'f006-cost-env',
          capMicroUsd: microUsd(2_000_000n),
        });
        const workloadUnitKey = 'f006-workload-1k';
        const baseUsageIds = await seedCohortMeasuredUsage(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          envelopeId: env.result.envelopeId,
          scopeRef,
          targetHash: baselineHash,
          totalAmountMicroUsd: 300_000n,
          runCount: 20,
          keyPrefix: 'f006-base',
          modelName: 'baseline-model',
          workloadUnitKey,
        });
        const candUsageIds = await seedCohortMeasuredUsage(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          envelopeId: env.result.envelopeId,
          scopeRef,
          targetHash: verified.result.attestation.candidateHash,
          canaryProposalId: prop.result.proposalId,
          totalAmountMicroUsd: 50_000n,
          runCount: 20,
          keyPrefix: 'f006-cand',
          modelName: 'candidate-model',
          workloadUnitKey,
        });
        const baseMeas = await recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-meas-base',
          role: 'BASELINE',
          scopeRef,
          targetHash: baselineHash,
          workloadUnitKey,
          sampleSize: 20,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(0n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: baseUsageIds,
          evidenceRefs: baseUsageIds.map((id) => `usage_entry:${id}`),
        });
        const candMeas = await recordCostMeasurement(bus, {
          companyId: company.companyId,
          actorPrincipalId: company.founderPrincipalId,
          idempotencyKey: 'f006-meas-cand',
          role: 'CANDIDATE',
          scopeRef,
          targetHash: verified.result.attestation.candidateHash,
          proposalId: prop.result.proposalId,
          workloadUnitKey,
          sampleSize: 20,
          observationWindowSeconds: 1,
          sourceKind: 'MEASURED_LEDGER',
          maintenanceMicroUsd: nonNegativeMicroUsd(60_000n),
          humanMinutes: 0,
          humanMinutesCostMicroUsd: nonNegativeMicroUsd(0n),
          usageEntryIds: candUsageIds,
          evidenceRefs: candUsageIds.map((id) => `usage_entry:${id}`),
        });

        const release = await issueSystemReleaseDecision(
          bus,
          {
            companyId: company.companyId,
            actorPrincipalId: company.founderPrincipalId,
            idempotencyKey: 'f006-release-canary',
            proposalId: prop.result.proposalId,
            attestationId: verified.result.attestation.attestationId,
            decision: 'CANARY',
            currentBaselineHash: baselineHash,
            expiresAtIso: new Date(Date.now() + 86_400_000).toISOString(),
            initialTrafficBps: 1_000,
            rolloutPolicy: {
              initialTrafficBps: 1_000,
              maxStepBps: 1_000,
              minObservationSamples: 10,
              autoRollbackOnSloBreach: true,
            },
            baselineMeasurementId: baseMeas.result.measurementId,
            candidateMeasurementId: candMeas.result.measurementId,
            qualityNonInferior: true,
            securityGatesPassed: true,
          },
          { artifactStore },
        );
        const rollout = release.result.rollout!;
        expect(rollout.currentTrafficBps).toBe(1_000);
        expect(rollout.status).toBe('CANARY_ACTIVE');

        // a) telemetryOnly: true + caller-supplied requestedTrafficBps -> fail closed VALIDATION_ERROR
        const conflictErr = await expectOpcErrorCode(
          recordCanaryTelemetryAndGuard(bus, {
            companyId: company.companyId,
            actorPrincipalId: operator.result.principalId,
            idempotencyKey: 'f006-tel-reject-both',
            rolloutId: rollout.rolloutId,
            telemetryOnly: true,
            requestedTrafficBps: 1_000,
            sampleSize: 1,
            observedPasses: 1,
            unknownCount: 0,
            errorBudgetRemainingBps: 1_000,
            sloBreached: false,
            securityAlert: false,
            qualityRegression: false,
            incrementalCostMicroUsd: nonNegativeMicroUsd(100n),
          }),
          'VALIDATION_ERROR',
        );
        expect(conflictErr.message).toBe(
          'requestedTrafficBps must not be specified when telemetryOnly is true',
        );

        // b) telemetryOnly omitted/false without requestedTrafficBps -> fail closed VALIDATION_ERROR
        await expectOpcErrorCode(
          recordCanaryTelemetryAndGuard(bus, {
            companyId: company.companyId,
            actorPrincipalId: operator.result.principalId,
            idempotencyKey: 'f006-tel-missing-bps',
            rolloutId: rollout.rolloutId,
            sampleSize: 1,
            observedPasses: 1,
            unknownCount: 0,
            errorBudgetRemainingBps: 1_000,
            sloBreached: false,
            securityAlert: false,
            qualityRegression: false,
            incrementalCostMicroUsd: nonNegativeMicroUsd(100n),
          }),
          'VALIDATION_ERROR',
        );

        // c) Authorized operator concurrently reduces traffic from 1000 bps -> 500 bps
        const reduced = await recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: operator.result.principalId,
          idempotencyKey: 'f006-op-reduce-500',
          rolloutId: rollout.rolloutId,
          requestedTrafficBps: 500,
          sampleSize: 5,
          observedPasses: 5,
          unknownCount: 0,
          errorBudgetRemainingBps: 1_000,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incrementalCostMicroUsd: nonNegativeMicroUsd(100n),
          reason: 'operator traffic reduction to 5%',
        });
        expect(reduced.result.guardDecision.action).toBe('CONTINUE');
        expect(reduced.result.rollout.currentTrafficBps).toBe(500);

        // d) Background telemetryOnly writeback after reduction MUST preserve 500 bps (never expand back to 1000)
        const telHealthy = await recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: operator.result.principalId,
          idempotencyKey: 'f006-bg-tel-healthy',
          rolloutId: rollout.rolloutId,
          telemetryOnly: true,
          sampleSize: 1,
          observedPasses: 1,
          unknownCount: 0,
          errorBudgetRemainingBps: 1_000,
          sloBreached: false,
          securityAlert: false,
          qualityRegression: false,
          incrementalCostMicroUsd: nonNegativeMicroUsd(150n),
          reason: 'bg telemetry healthy sample',
        });
        expect(telHealthy.result.guardDecision.action).toBe('CONTINUE');
        expect(telHealthy.result.guardDecision.allowExpand).toBe(false);
        expect(telHealthy.result.guardDecision.nextTrafficBps).toBe(500);
        expect(telHealthy.result.rollout.currentTrafficBps).toBe(500);
        expect(telHealthy.result.rollout.status).toBe('CANARY_ACTIVE');
        expect(telHealthy.result.observation.observedTrafficBps).toBe(500);

        // e) Background telemetryOnly breach STILL triggers AUTO_ROLLBACK_QUARANTINE
        const telBreach = await recordCanaryTelemetryAndGuard(bus, {
          companyId: company.companyId,
          actorPrincipalId: operator.result.principalId,
          idempotencyKey: 'f006-bg-tel-breach',
          rolloutId: rollout.rolloutId,
          telemetryOnly: true,
          sampleSize: 1,
          observedPasses: 0,
          unknownCount: 0,
          errorBudgetRemainingBps: 0,
          sloBreached: true,
          securityAlert: false,
          qualityRegression: true,
          incrementalCostMicroUsd: nonNegativeMicroUsd(150n),
          reason: 'bg telemetry slo breach',
        });
        expect(telBreach.result.guardDecision.action).toBe('AUTO_ROLLBACK_QUARANTINE');
        expect(telBreach.result.rollout.status).toBe('AUTO_ROLLED_BACK');
        expect(telBreach.result.rollout.currentTrafficBps).toBe(0);
        expect(telBreach.result.proposal.status).toBe('QUARANTINED');
        expect(telBreach.result.rollbackLog).not.toBeNull();
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('6) F-001 external/HTTP embeddings fail closed with 0 embed()/fetch() calls and durable DENY audit under StopCompany, SAFE_STOP, READ_ONLY, and execution-revoked agents, while local DeterministicEmbeddingProvider still succeeds for authorized Founder', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);

      const seedRagTenant = async (key: string) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: `F001 Outbound Guard Corp ${key}`,
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: `f001-ext-boot-${key}`,
        });
        const localEmbedder = new DeterministicEmbeddingProvider();
        expect(localEmbedder.describe().transport).toBe('local');

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `f001-ext-prop-${key}`,
          kind: 'human',
          name: `Proposer ${key}`,
          permissions: ['org.request.route', 'view.query'],
        });
        const reviewer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `f001-ext-rev-${key}`,
          kind: 'human',
          name: `Reviewer ${key}`,
          permissions: ['step.verify', 'view.query'],
        });

        const mem = await proposeMemory(bus, localEmbedder, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: `f001-ext-mem-${key}`,
          scopeRef: 'company:shared',
          factKey: 'outbound.guard',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          kind: 'semantic',
          epistemicType: 'Fact',
          title: 'Outbound Guard Memory',
          contentText: 'External embedding calls must halt during stop continuity and revocation',
          sourceRef: `doc:outbound-guard-${key}`,
        });
        await verifyMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: reviewer.result.principalId,
          idempotencyKey: `f001-ext-ver-${key}`,
          memoryId: mem.result.memory.memoryId,
          verdict: 'PASS',
          evidenceRefs: ['ev:outbound-guard'],
        });
        await promoteMemory(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `f001-ext-prom-${key}`,
          memoryId: mem.result.memory.memoryId,
        });

        const exp = await recordExecutionExperience(bus, localEmbedder, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: `f001-ext-exp-${key}`,
          scopeRef: 'company:shared',
          purpose: 'ops',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'External embedding calls must halt during stop continuity and revocation',
          costMicroUsd: microUsd(500n),
          durationMs: 75,
        });

        return {
          seeded,
          localEmbedder,
          memoryId: mem.result.memory.memoryId,
          experienceId: exp.result.experienceId,
        };
      };

      const queryText = 'External embedding calls halt stop continuity revocation';

      // --- Scenario A: Execution-revoked agents (CREATED, SUSPENDED/frozen, QUARANTINED, RETIRED) + continuity READ_ONLY & SAFE_STOP ---
      const tenantA = await seedRagTenant('a');
      const extSpy = createCountingEmbeddingSpy({
        transport: 'external',
        providerId: 'external-spy',
      });
      const omittedTransportSpy = createCountingEmbeddingSpy({
        transport: 'omitted',
        providerId: 'omitted-transport-spy',
      });
      const httpHarness = createCountingHttpEmbeddingProvider();
      expect(httpHarness.provider.describe().transport).toBe('external');

      const activeAgent = await createPrincipal(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-agent-active',
        kind: 'agent',
        name: 'Active Agent',
        agentLifecycle: 'ACTIVE',
        permissions: ['view.query'],
      });
      const createdAgent = await createPrincipal(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-agent-created',
        kind: 'agent',
        name: 'Created Agent',
        agentLifecycle: 'CREATED',
        permissions: ['view.query'],
      });
      const suspendedActiveAgent = await createPrincipal(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-agent-suspended',
        kind: 'agent',
        name: 'Suspended Frozen Agent',
        agentLifecycle: 'SUSPENDED',
        permissions: ['view.query'],
      });
      const quarantinedActiveAgent = await createPrincipal(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-agent-quarantined',
        kind: 'agent',
        name: 'Quarantined Agent',
        agentLifecycle: 'QUARANTINED',
        permissions: ['view.query'],
      });
      const toRetireAgent = await createPrincipal(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-agent-retire-seed',
        kind: 'agent',
        name: 'Retiring Agent',
        agentLifecycle: 'CREATED',
        permissions: ['view.query'],
      });
      await transitionAgentLifecycle(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-agent-retire-exec',
        agentPrincipalId: toRetireAgent.result.principalId,
        targetLifecycle: 'RETIRED',
        expectedVersion: 1,
        reason: 'Retire agent for F-001 test',
      });

      // Baseline: Active company + ACTIVE agent succeeds with both external spy and real HttpEmbeddingProvider
      const activeMemRes = await queryHybridRag(bus, httpHarness.provider, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: activeAgent.result.principalId,
        queryText,
      });
      expect(activeMemRes.result.hits.length).toBeGreaterThanOrEqual(1);
      expect(httpHarness.getFetchCount()).toBe(1);

      const activeExpRes = await retrieveExecutionExperiences(bus, httpHarness.provider, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: activeAgent.result.principalId,
        queryText,
      });
      expect(activeExpRes.result.hits.length).toBeGreaterThanOrEqual(1);
      expect(httpHarness.getFetchCount()).toBe(2);

      extSpy.reset();
      omittedTransportSpy.reset();
      httpHarness.reset();

      // 1) Execution-revoked agent lifecycles: CREATED, SUSPENDED (frozen), QUARANTINED -> FORBIDDEN; RETIRED -> NOT_FOUND_OR_FORBIDDEN
      const revokedAgentCases: ReadonlyArray<{
        readonly label: string;
        readonly principalId: PrincipalId;
        readonly expectedCode: OpcError['code'];
      }> = [
        { label: 'CREATED', principalId: createdAgent.result.principalId, expectedCode: 'FORBIDDEN' },
        {
          label: 'SUSPENDED',
          principalId: suspendedActiveAgent.result.principalId,
          expectedCode: 'FORBIDDEN',
        },
        {
          label: 'QUARANTINED',
          principalId: quarantinedActiveAgent.result.principalId,
          expectedCode: 'FORBIDDEN',
        },
        {
          label: 'RETIRED',
          principalId: toRetireAgent.result.principalId,
          expectedCode: 'NOT_FOUND_OR_FORBIDDEN',
        },
      ];

      for (const agentCase of revokedAgentCases) {
        const deniesBefore = await countDeniedAudits(
          pool,
          tenantA.seeded.companyId,
          agentCase.principalId,
        );

        await expectOpcErrorCode(
          queryHybridRag(bus, extSpy.provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: agentCase.principalId,
            queryText,
          }),
          agentCase.expectedCode,
        );
        await expectOpcErrorCode(
          retrieveExecutionExperiences(bus, extSpy.provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: agentCase.principalId,
            queryText,
          }),
          agentCase.expectedCode,
        );
        await expectOpcErrorCode(
          queryHybridRag(bus, httpHarness.provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: agentCase.principalId,
            queryText,
          }),
          agentCase.expectedCode,
        );
        await expectOpcErrorCode(
          retrieveExecutionExperiences(bus, httpHarness.provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: agentCase.principalId,
            queryText,
          }),
          agentCase.expectedCode,
        );

        expect(extSpy.getEmbedCount(), `extSpy count for ${agentCase.label}`).toBe(0);
        expect(httpHarness.getFetchCount(), `http fetch count for ${agentCase.label}`).toBe(0);
        expect(
          await countDeniedAudits(pool, tenantA.seeded.companyId, agentCase.principalId),
          `DENY audit count for ${agentCase.label}`,
        ).toBe(deniesBefore + 4);
      }

      // 2) Continuity READ_ONLY -> blocks external spy, omitted-transport spy, and real HttpEmbeddingProvider with FORBIDDEN + DENY audit;
      //    local DeterministicEmbeddingProvider STILL succeeds for authorized Founder!
      const providerAcct = await registerProviderAccount(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-acct-a',
        providerName: 'openai',
        accountFingerprint: 'fp-f001-ext-a',
        credentialRef: 'vault://f001/ext-a',
      });
      const planA = await registerContinuityPlan(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-plan-a',
        providerKey: 'openai-f001',
        primaryAccountId: providerAcct.result.providerAccountId,
        fallbackTargets: [],
        max429BackoffMs: 5_000,
        emergencyReserveSlots: 1,
        agingThresholdSeconds: 60,
      });
      await transitionDegradationTier(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-ro-a',
        planId: planA.result.planId,
        expectedVersion: 1,
        nextTier: 'READ_ONLY',
        triggerReason: 'Enter READ_ONLY for F-001 external embedding check',
      });

      const deniesBeforeReadOnly = await countDeniedAudits(
        pool,
        tenantA.seeded.companyId,
        tenantA.seeded.founderPrincipalId,
      );
      for (const provider of [extSpy.provider, omittedTransportSpy.provider, httpHarness.provider]) {
        await expectOpcErrorCode(
          queryHybridRag(bus, provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: tenantA.seeded.founderPrincipalId,
            queryText,
          }),
          'FORBIDDEN',
        );
        await expectOpcErrorCode(
          retrieveExecutionExperiences(bus, provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: tenantA.seeded.founderPrincipalId,
            queryText,
          }),
          'FORBIDDEN',
        );
      }
      expect(extSpy.getEmbedCount()).toBe(0);
      expect(omittedTransportSpy.getEmbedCount()).toBe(0);
      expect(httpHarness.getFetchCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, tenantA.seeded.companyId, tenantA.seeded.founderPrincipalId),
      ).toBe(deniesBeforeReadOnly + 6);

      // Local DeterministicEmbeddingProvider STILL succeeds under READ_ONLY
      const localRoMem = await queryHybridRag(bus, tenantA.localEmbedder, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        queryText,
      });
      expect(localRoMem.result.hits.length).toBeGreaterThanOrEqual(1);
      const localRoExp = await retrieveExecutionExperiences(bus, tenantA.localEmbedder, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        queryText,
      });
      expect(localRoExp.result.hits.length).toBeGreaterThanOrEqual(1);

      // 3) Continuity SAFE_STOP -> blocks external spy and real HttpEmbeddingProvider with COMPANY_STOPPED + DENY audit;
      //    local DeterministicEmbeddingProvider STILL succeeds for authorized Founder!
      await transitionDegradationTier(bus, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-safestop-a',
        planId: planA.result.planId,
        expectedVersion: 2,
        nextTier: 'SAFE_STOP',
        triggerReason: 'Enter SAFE_STOP for F-001 external embedding check',
      });

      const deniesBeforeSafeStop = await countDeniedAudits(
        pool,
        tenantA.seeded.companyId,
        tenantA.seeded.founderPrincipalId,
      );
      for (const provider of [extSpy.provider, httpHarness.provider]) {
        await expectOpcErrorCode(
          queryHybridRag(bus, provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: tenantA.seeded.founderPrincipalId,
            queryText,
          }),
          'COMPANY_STOPPED',
        );
        await expectOpcErrorCode(
          retrieveExecutionExperiences(bus, provider, {
            companyId: tenantA.seeded.companyId,
            actorPrincipalId: tenantA.seeded.founderPrincipalId,
            queryText,
          }),
          'COMPANY_STOPPED',
        );
      }
      expect(extSpy.getEmbedCount()).toBe(0);
      expect(httpHarness.getFetchCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, tenantA.seeded.companyId, tenantA.seeded.founderPrincipalId),
      ).toBe(deniesBeforeSafeStop + 4);

      const localSsMem = await queryHybridRag(bus, tenantA.localEmbedder, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        queryText,
      });
      expect(localSsMem.result.hits.length).toBeGreaterThanOrEqual(1);
      const localSsExp = await retrieveExecutionExperiences(bus, tenantA.localEmbedder, {
        companyId: tenantA.seeded.companyId,
        actorPrincipalId: tenantA.seeded.founderPrincipalId,
        queryText,
      });
      expect(localSsExp.result.hits.length).toBeGreaterThanOrEqual(1);

      // --- Scenario B: Pure StopCompany (guard.stopped = true, no continuity plan) ---
      const tenantB = await seedRagTenant('b');
      const extSpyB = createCountingEmbeddingSpy({
        transport: 'external',
        providerId: 'external-spy-b',
      });
      const httpHarnessB = createCountingHttpEmbeddingProvider();

      // Active before stop -> succeeds
      const beforeStopMem = await queryHybridRag(bus, httpHarnessB.provider, {
        companyId: tenantB.seeded.companyId,
        actorPrincipalId: tenantB.seeded.founderPrincipalId,
        queryText,
      });
      expect(beforeStopMem.result.hits.length).toBeGreaterThanOrEqual(1);
      expect(httpHarnessB.getFetchCount()).toBe(1);
      httpHarnessB.reset();

      await stopCompany(bus, {
        companyId: tenantB.seeded.companyId,
        actorPrincipalId: tenantB.seeded.founderPrincipalId,
        idempotencyKey: 'f001-ext-stop-b',
        reason: 'Emergency StopCompany for F-001 external embedding check',
      });

      const deniesBeforeStop = await countDeniedAudits(
        pool,
        tenantB.seeded.companyId,
        tenantB.seeded.founderPrincipalId,
      );
      for (const provider of [extSpyB.provider, httpHarnessB.provider]) {
        await expectOpcErrorCode(
          queryHybridRag(bus, provider, {
            companyId: tenantB.seeded.companyId,
            actorPrincipalId: tenantB.seeded.founderPrincipalId,
            queryText,
          }),
          'COMPANY_STOPPED',
        );
        await expectOpcErrorCode(
          retrieveExecutionExperiences(bus, provider, {
            companyId: tenantB.seeded.companyId,
            actorPrincipalId: tenantB.seeded.founderPrincipalId,
            queryText,
          }),
          'COMPANY_STOPPED',
        );
      }
      expect(extSpyB.getEmbedCount()).toBe(0);
      expect(httpHarnessB.getFetchCount()).toBe(0);
      expect(
        await countDeniedAudits(pool, tenantB.seeded.companyId, tenantB.seeded.founderPrincipalId),
      ).toBe(deniesBeforeStop + 4);

      // Local DeterministicEmbeddingProvider STILL succeeds under StopCompany
      const localStopMem = await queryHybridRag(bus, tenantB.localEmbedder, {
        companyId: tenantB.seeded.companyId,
        actorPrincipalId: tenantB.seeded.founderPrincipalId,
        queryText,
      });
      expect(localStopMem.result.hits.length).toBeGreaterThanOrEqual(1);
      const localStopExp = await retrieveExecutionExperiences(bus, tenantB.localEmbedder, {
        companyId: tenantB.seeded.companyId,
        actorPrincipalId: tenantB.seeded.founderPrincipalId,
        queryText,
      });
      expect(localStopExp.result.hits.length).toBeGreaterThanOrEqual(1);
    });
  });
});
