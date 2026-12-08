import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  approveAndRegisterDistilledModel,
  createDistillationJob,
  evaluateDistillationCheckpoint,
  listCapabilities,
  listDistillationCheckpoints,
  listDistillationJobs,
  listTrainingDatasets,
  promoteMemory,
  proposeMemory,
  recordCapabilityEvaluation,
  registerCapabilityVersion,
  registerTrainingDataset,
  resolvePinnedCapability,
  revokeMemoryOrSource,
  revokeTrainingSourceAndQuarantine,
  submitDistillationCheckpoint,
  verifyMemory,
} from '../../packages/evolution/src/index.js';
import { DeterministicEmbeddingProvider } from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import {
  OpcError,
  distillationCheckpointId,
  distillationJobId,
  evaluationId,
  microUsd,
  trainingDatasetId,
  type CompanyId,
  type EvaluationId,
  type MemoryId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 12,
  maxRequests: 12,
  maxQueued: 24,
  maxWaitMs: 5_000,
};

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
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

async function countDeniedAudits(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.audit_log
     WHERE company_id = $1 AND decision = 'DENY'`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function countCommandReceipts(pool: TestPool, companyIdValue: CompanyId): Promise<number> {
  const res = await pool.query<{ readonly cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM opc.command_receipt
     WHERE company_id = $1`,
    [companyIdValue],
  );
  return Number.parseInt(res.rows[0]!.cnt, 10);
}

async function seedPromotedMemory(
  bus: CommandBus,
  embedder: DeterministicEmbeddingProvider,
  params: {
    readonly companyId: CompanyId;
    readonly proposerId: PrincipalId;
    readonly reviewerId: PrincipalId;
    readonly promoterId: PrincipalId;
    readonly keyPrefix: string;
    readonly title: string;
    readonly contentText: string;
    readonly sourceRef: string;
  },
): Promise<MemoryId> {
  const proposed = await proposeMemory(bus, embedder, {
    companyId: params.companyId,
    actorPrincipalId: params.proposerId,
    idempotencyKey: `${params.keyPrefix}-prop`,
    scopeRef: 'company:shared',
    factKey: `${params.keyPrefix}.fact`,
    purpose: 'distillation-source',
    rightsRef: 'rights:corp-distill-ok',
    kind: 'semantic',
    epistemicType: 'Fact',
    title: params.title,
    contentText: params.contentText,
    sourceRef: params.sourceRef,
  });
  const memId = proposed.result.memory.memoryId;

  await verifyMemory(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-ver`,
    memoryId: memId,
    version: 1,
    verdict: 'PASS',
    notes: 'Verified for distillation source testing',
  });

  await promoteMemory(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.promoterId,
    idempotencyKey: `${params.keyPrefix}-prom`,
    memoryId: memId,
    expectedVersion: 2,
  });

  return memId;
}

async function seedHoldoutEvaluationRecord(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly producerPrincipalId: PrincipalId;
    readonly reviewerPrincipalId: PrincipalId;
    readonly keyPrefix: string;
    readonly verdict: 'PASS' | 'FAIL' | 'UNKNOWN';
    readonly sampleSize: number;
    readonly observedPasses: number;
    readonly unknownCount: number;
    readonly omitSampleCounts?: boolean;
  },
): Promise<EvaluationId> {
  const cap = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cap-reg`,
    slug: `eval-anchor-${params.keyPrefix}`,
    kind: 'Model',
    description: 'Holdout evaluation anchor candidate',
    contentHash: sha256Hex(`${params.keyPrefix}-artifact`),
    artifactRef: `artifact://distill/${params.keyPrefix}/candidate.safetensors`,
  });

  const evalRes = await recordCapabilityEvaluation(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerPrincipalId,
    idempotencyKey: `${params.keyPrefix}-cap-eval`,
    capabilityVersionId: cap.result.version.versionId,
    datasetRef: `holdout:${params.keyPrefix}`,
    datasetHash: sha256Hex(`${params.keyPrefix}-holdout-ds`),
    rubricHash: sha256Hex(`${params.keyPrefix}-rubric`),
    verdict: params.verdict,
    evidenceRef: `evidence://holdout/${params.keyPrefix}`,
    report: params.omitSampleCounts === true
      ? { summary: 'no sample counts recorded' }
      : {
          sampleSize: params.sampleSize,
          observedPasses: params.observedPasses,
          unknownCount: params.unknownCount,
        },
    ...(params.omitSampleCounts === true
      ? {}
      : {
          profileMetrics: {
            sampleSize: params.sampleSize,
            observedPasses: params.observedPasses,
            unknownCount: params.unknownCount,
            p95LatencyMs: 140,
            avgCostMicroUsd: microUsd(2_500n),
          },
        }),
  });

  return evalRes.result.evaluation.evaluationId;
}

describe('M6 Task 5: Vertical Model Distillation Research, TRAINS_ON Lineage & Anti-Fake-Unlearning Quarantine', () => {
  it('enforces registerTrainingDataset HOLDOUT ban, ToS/PII/rights/expiry gates, already-revoked source rejection, TRAINS_ON edges, and idempotency', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Distill Dataset Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-distill-ds-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Dataset Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-distill-ds-other',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-ds-agent',
        kind: 'agent',
        name: 'Distill Worker Agent',
        permissions: ['capability.publish', 'org.request.route', 'step.verify', 'view.query'],
      });
      const dataStewardSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-ds-svc',
        kind: 'service',
        name: 'Dataset Verification Service',
        permissions: ['capability.publish', 'org.request.route', 'step.verify', 'view.query'],
      });

      const cleanMemId = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: agent.result.principalId,
        reviewerId: dataStewardSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'ds-clean-mem',
        title: 'Clean Domain Corpus Fact',
        contentText: 'Invoice reconciliation ledger conservation rules',
        sourceRef: 'doc:ledger-clean-v1',
      });

      const revokedMemId = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: agent.result.principalId,
        reviewerId: dataStewardSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'ds-revoked-mem',
        title: 'Soon Revoked Corpus Fact',
        contentText: 'Sensitive leaked client invoice entry',
        sourceRef: 'doc:leaked-v1',
      });
      await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ds-revoke-mem-1',
        memoryId: revokedMemId,
        reason: 'PII / rights takedown',
      });

      const otherReviewer = await createPrincipal(bus, {
        companyId: otherCompany.companyId,
        actorPrincipalId: otherCompany.founderPrincipalId,
        idempotencyKey: 'p-other-rev',
        kind: 'human',
        name: 'Other Reviewer',
        permissions: ['step.verify', 'view.query'],
      });
      const otherMemId = await seedPromotedMemory(bus, embedder, {
        companyId: otherCompany.companyId,
        proposerId: otherCompany.founderPrincipalId,
        reviewerId: otherReviewer.result.principalId,
        promoterId: otherCompany.founderPrincipalId,
        keyPrefix: 'ds-other-mem',
        title: 'Other Company Fact',
        contentText: 'Isolated tenant corpus fact',
        sourceRef: 'doc:other-corp',
      });

      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const pastExpiry = new Date(Date.now() - 86_400_000).toISOString();

      // 1. Agents cannot invoke PublishCapability registerTrainingDataset
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'ds-agent-denied',
          name: 'agent-attempt-ds',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`memory:${cleanMemId}`],
          expiresAtIso: futureExpiry,
        }),
        'FORBIDDEN',
      );

      // 2. Cross-tenant sourceRef blocked with NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ds-cross-tenant-src',
          name: 'cross-tenant-ds',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`memory:${otherMemId}`],
          expiresAtIso: futureExpiry,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // 3. HOLDOUT / holdout split, !providerTosAllowsDistillation, !piiCleared, already-revoked memory, expired, missing rightsRef -> FORBIDDEN + DENY audit
      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      for (const badCase of [
        {
          key: 'ds-bad-holdout-upper',
          split: 'HOLDOUT',
          rightsRef: 'rights:ok',
          tos: true,
          pii: true,
          srcs: [`memory:${cleanMemId}`],
          exp: futureExpiry,
        },
        {
          key: 'ds-bad-holdout-lower',
          split: 'holdout',
          rightsRef: 'rights:ok',
          tos: true,
          pii: true,
          srcs: [`memory:${cleanMemId}`],
          exp: futureExpiry,
        },
        {
          key: 'ds-bad-tos',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          tos: false,
          pii: true,
          srcs: [`memory:${cleanMemId}`],
          exp: futureExpiry,
        },
        {
          key: 'ds-bad-pii',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          tos: true,
          pii: false,
          srcs: [`memory:${cleanMemId}`],
          exp: futureExpiry,
        },
        {
          key: 'ds-bad-rights',
          split: 'TRAIN',
          rightsRef: '   ',
          tos: true,
          pii: true,
          srcs: [`memory:${cleanMemId}`],
          exp: futureExpiry,
        },
        {
          key: 'ds-bad-revoked-mem',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          tos: true,
          pii: true,
          srcs: [`memory:${cleanMemId}`, `memory:${revokedMemId}`],
          exp: futureExpiry,
        },
        {
          key: 'ds-bad-expired',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          tos: true,
          pii: true,
          srcs: [`memory:${cleanMemId}`],
          exp: pastExpiry,
        },
      ]) {
        await expectOpcErrorCode(
          registerTrainingDataset(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: dataStewardSvc.result.principalId,
            idempotencyKey: badCase.key,
            name: `bad-${badCase.key}`,
            split: badCase.split,
            rightsRef: badCase.rightsRef,
            providerTosAllowsDistillation: badCase.tos,
            piiCleared: badCase.pii,
            residencyRegion: 'LOCAL_ONLY',
            sourceRefs: badCase.srcs,
            expiresAtIso: badCase.exp,
          }),
          'FORBIDDEN',
        );
        const deniesAfter = await countDeniedAudits(pool, seeded.companyId);
        expect(deniesAfter).toBe(deniesBefore + 1);
        deniesBefore = deniesAfter;
      }

      // Empty or duplicate sourceRefs -> VALIDATION_ERROR
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ds-empty-src',
          name: 'empty-src-ds',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [],
          expiresAtIso: futureExpiry,
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ds-dup-src',
          name: 'dup-src-ds',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`memory:${cleanMemId}`, `memory:${cleanMemId}`],
          expiresAtIso: futureExpiry,
        }),
        'VALIDATION_ERROR',
      );

      // 4. Valid TRAIN registration succeeds & persists immutable TRAINS_ON edges
      const validDs = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: dataStewardSvc.result.principalId,
        idempotencyKey: 'ds-valid-train-1',
        name: 'finance-ledger-train-v1',
        split: 'TRAIN',
        rightsRef: 'rights:enterprise-corpus-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${cleanMemId}`, 'artifact:curated-ledger-batch-001'],
        expiresAtIso: futureExpiry,
      });
      expect(validDs.replayed).toBe(false);
      expect(validDs.result.status).toBe('VERIFIED');
      expect(validDs.result.split).toBe('TRAIN');
      expect(validDs.result.datasetDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(validDs.result.sourceRefs).toEqual([
        `memory:${cleanMemId}`,
        'artifact:curated-ledger-batch-001',
      ]);

      // Verify immutable TRAINS_ON edges written in opc.asset_lineage_edge
      const edgeRes = await pool.query<{
        readonly source_ref: string;
        readonly target_ref: string;
        readonly relation: string;
      }>(
        `SELECT source_ref, target_ref, relation
         FROM opc.asset_lineage_edge
         WHERE company_id = $1 AND source_ref = $2
         ORDER BY target_ref ASC`,
        [seeded.companyId, `training_dataset:${validDs.result.datasetId}`],
      );
      expect(edgeRes.rows).toEqual([
        {
          source_ref: `training_dataset:${validDs.result.datasetId}`,
          target_ref: 'artifact:curated-ledger-batch-001',
          relation: 'TRAINS_ON',
        },
        {
          source_ref: `training_dataset:${validDs.result.datasetId}`,
          target_ref: `memory:${cleanMemId}`,
          relation: 'TRAINS_ON',
        },
      ]);

      // Duplicate dataset name -> CONFLICT_CAS
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'ds-dup-name',
          name: 'finance-ledger-train-v1',
          split: 'VALIDATION',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`memory:${cleanMemId}`],
          expiresAtIso: futureExpiry,
        }),
        'CONFLICT_CAS',
      );

      // Idempotent replay
      const validDsReplay = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: dataStewardSvc.result.principalId,
        idempotencyKey: 'ds-valid-train-1',
        name: 'finance-ledger-train-v1',
        split: 'TRAIN',
        rightsRef: 'rights:enterprise-corpus-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${cleanMemId}`, 'artifact:curated-ledger-batch-001'],
        expiresAtIso: futureExpiry,
      });
      expect(validDsReplay.replayed).toBe(true);
      expect(validDsReplay.result).toEqual(validDs.result);

      // VALIDATION split also succeeds
      const validValDs = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'ds-valid-val-1',
        name: 'finance-ledger-val-v1',
        split: 'VALIDATION',
        rightsRef: 'rights:enterprise-corpus-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${cleanMemId}`],
        expiresAtIso: futureExpiry,
      });
      expect(validValDs.result.split).toBe('VALIDATION');
      expect(validValDs.result.status).toBe('VERIFIED');
    });
  });

  it('enforces full LIFE-06-03 pipeline: job SoD & budget cap STOPPED_BUDGET, VerifyStep not_producer SoD, negative gain rejection, and human-only 3-domain SoD Model registration', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Distill Lifecycle Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-distill-life-1',
      });
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Foreign Distill Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-distill-life-other',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-life-owner',
        kind: 'agent',
        name: 'Distillation Researcher Agent',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const rogueAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-life-rogue-agent',
        kind: 'agent',
        name: 'Rogue Peer Agent',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-life-eval',
        kind: 'service',
        name: 'Independent Holdout Evaluator Service',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const otherHuman = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-life-other-human',
        kind: 'human',
        name: 'Second Human Approver',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });

      const memId = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'life-mem',
        title: 'Verified Tax Rules',
        contentText: 'Structured deterministic tax calculation rules',
        sourceRef: 'doc:tax-rules-v1',
      });

      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const dataset = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'life-ds-1',
        name: 'tax-rules-train-v1',
        split: 'TRAIN',
        rightsRef: 'rights:internal-tax-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memId}`],
        expiresAtIso: futureExpiry,
      });

      // 1. Job creation SoD: owner === evaluator -> FORBIDDEN + DENY audit; agent as evaluator -> FORBIDDEN + DENY audit
      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'job-bad-sod',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 'teacher:frontier-v4',
          studentBaseRef: 'student:qwen-7b',
          baselineComparisonRef: 'skill:deterministic-tax-v1',
          researchBudgetCapMicroUsd: microUsd(2_000_000n),
          ownerPrincipalId: ownerAgent.result.principalId,
          evaluatorPrincipalId: ownerAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'job-bad-agent-eval',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 'teacher:frontier-v4',
          studentBaseRef: 'student:qwen-7b',
          baselineComparisonRef: 'skill:deterministic-tax-v1',
          researchBudgetCapMicroUsd: microUsd(2_000_000n),
          ownerPrincipalId: ownerAgent.result.principalId,
          evaluatorPrincipalId: rogueAgent.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Initial actualCostMicroUsd > researchBudgetCapMicroUsd -> BUDGET_EXCEEDED + DENY audit
      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'job-over-cap-init',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 'teacher:frontier-v4',
          studentBaseRef: 'student:qwen-7b',
          baselineComparisonRef: 'skill:deterministic-tax-v1',
          researchBudgetCapMicroUsd: microUsd(500_000n),
          actualCostMicroUsd: microUsd(600_000n),
          ownerPrincipalId: ownerAgent.result.principalId,
          evaluatorPrincipalId: evaluatorSvc.result.principalId,
        }),
        'BUDGET_EXCEEDED',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 2. Budget cap exhaustion halts job cleanly as STOPPED_BUDGET with no checkpoint
      const budgetJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'job-budget-stop',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:frontier-v4',
        studentBaseRef: 'student:qwen-7b',
        baselineComparisonRef: 'skill:deterministic-tax-v1',
        researchBudgetCapMicroUsd: microUsd(1_000_000n),
        actualCostMicroUsd: microUsd(200_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      expect(budgetJob.result.status).toBe('RUNNING');
      expect(budgetJob.result.researchBudgetCapMicroUsd).toBe(microUsd(1_000_000n));
      expect(budgetJob.result.actualCostMicroUsd).toBe(microUsd(200_000n));

      // Replay checks BigInt revival
      const budgetJobReplay = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'job-budget-stop',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:frontier-v4',
        studentBaseRef: 'student:qwen-7b',
        baselineComparisonRef: 'skill:deterministic-tax-v1',
        researchBudgetCapMicroUsd: microUsd(1_000_000n),
        actualCostMicroUsd: microUsd(200_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      expect(budgetJobReplay.replayed).toBe(true);
      expect(typeof budgetJobReplay.result.researchBudgetCapMicroUsd).toBe('bigint');
      expect(budgetJobReplay.result.researchBudgetCapMicroUsd).toBe(microUsd(1_000_000n));

      // Unrelated agent cannot hijack job checkpoint submission
      await expectOpcErrorCode(
        submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'ckpt-hijack',
          jobId: budgetJob.result.jobId,
          artifactDigest: sha256Hex('hijack-ckpt'),
          actualCostMicroUsd: microUsd(500_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Exceeding budget cap halts job to STOPPED_BUDGET with null checkpoint
      const stoppedBudget = await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'ckpt-over-budget',
        jobId: budgetJob.result.jobId,
        artifactDigest: sha256Hex('over-budget-ckpt'),
        actualCostMicroUsd: microUsd(1_250_000n),
      });
      expect(stoppedBudget.result.stoppedReason).toBe('research_budget_cap_exceeded');
      expect(stoppedBudget.result.checkpoint).toBeNull();
      expect(stoppedBudget.result.job.status).toBe('STOPPED_BUDGET');
      expect(stoppedBudget.result.job.actualCostMicroUsd).toBe(microUsd(1_250_000n));

      // Cannot submit to STOPPED_BUDGET job afterwards
      await expectOpcErrorCode(
        submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'ckpt-after-stopped-budget',
          jobId: budgetJob.result.jobId,
          artifactDigest: sha256Hex('after-stop'),
          actualCostMicroUsd: microUsd(1_250_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 3. Job with negative economic gain -> evaluateDistillationCheckpoint retires checkpoint ('RETIRED')
      const negGainJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'job-neg-gain',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:frontier-v4',
        studentBaseRef: 'student:qwen-7b',
        baselineComparisonRef: 'skill:deterministic-tax-v1',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const negCkptSub = await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'ckpt-neg-gain',
        jobId: negGainJob.result.jobId,
        artifactDigest: sha256Hex('ckpt-neg-gain-weights'),
        actualCostMicroUsd: microUsd(900_000n),
      });
      expect(negCkptSub.result.checkpoint).not.toBeNull();
      const negCkpt = negCkptSub.result.checkpoint!;

      const passEvalId = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'neg-gain-eval',
        verdict: 'PASS',
        sampleSize: 40,
        observedPasses: 38,
        unknownCount: 0,
      });

      const negEvalRes = await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'eval-neg-gain',
        checkpointId: negCkpt.checkpointId,
        holdoutEvalId: passEvalId,
        holdoutNonInferior: true,
        holdoutSampleSize: 40,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(-350_000n),
        notes: 'Deterministic Skill baseline remains cheaper full-cost',
      });
      expect(negEvalRes.result.evaluationPassed).toBe(false);
      expect(negEvalRes.result.mustQuarantine).toBe(false);
      expect(negEvalRes.result.checkpoint.status).toBe('RETIRED');
      expect(negEvalRes.result.checkpoint.netEconomicGainMicroUsd).toBe(microUsd(-350_000n));
      expect(negEvalRes.result.reasons).toContain('non_positive_net_economic_gain');

      // Cannot promote RETIRED checkpoint
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-retired-ckpt',
          checkpointId: negCkpt.checkpointId,
          capabilitySlug: 'tax-distilled-neg',
          capabilityTitle: 'Should Fail Retired',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/tax-neg.safetensors',
          reason: 'Should fail',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Inferior holdout / FAIL verdict -> checkpoint transitions cleanly to RETIRED
      const infJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'job-inferior-1',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:frontier-v4',
        studentBaseRef: 'student:qwen-7b',
        baselineComparisonRef: 'skill:deterministic-tax-v1',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const infCkpt = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'ckpt-inferior-1',
          jobId: infJob.result.jobId,
          artifactDigest: sha256Hex('ckpt-inferior-weights'),
          actualCostMicroUsd: microUsd(400_000n),
        })
      ).result.checkpoint!;
      const failEvalId = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'inferior-fail-eval',
        verdict: 'FAIL',
        sampleSize: 40,
        observedPasses: 15,
        unknownCount: 0,
      });
      const infEvalRes = await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'eval-inferior-fail',
        checkpointId: infCkpt.checkpointId,
        holdoutEvalId: failEvalId,
        holdoutNonInferior: false,
        holdoutSampleSize: 40,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(500_000n),
      });
      expect(infEvalRes.result.evaluationPassed).toBe(false);
      expect(infEvalRes.result.mustQuarantine).toBe(false);
      expect(infEvalRes.result.checkpoint.status).toBe('RETIRED');
      expect(infEvalRes.result.reasons).toContain('holdout_evaluation_verdict_not_pass');
      expect(infEvalRes.result.reasons).toContain('holdout_non_inferiority_failed');

      // 4. Positive-gain valid flow + VerifyStep kernel SoD + human-only 3-domain SoD
      const goodJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'job-good-1',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:frontier-v4',
        studentBaseRef: 'student:qwen-7b',
        baselineComparisonRef: 'skill:deterministic-tax-v1',
        researchBudgetCapMicroUsd: microUsd(3_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const goodCkptSub = await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'ckpt-good-1',
        jobId: goodJob.result.jobId,
        artifactDigest: sha256Hex('ckpt-good-weights-v1'),
        actualCostMicroUsd: microUsd(1_500_000n),
      });
      const goodCkpt = goodCkptSub.result.checkpoint!;
      expect(goodCkpt.status).toBe('EVALUATING');

      const goodEvalId = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'good-holdout-eval',
        verdict: 'PASS',
        sampleSize: 60,
        observedPasses: 58,
        unknownCount: 0,
      });

      // Owner attempting self-evaluation -> kernel VerifyStep not_producer SEPARATION_OF_DUTIES_VIOLATION + DENY audit!
      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'eval-self-sod',
          checkpointId: goodCkpt.checkpointId,
          holdoutEvalId: goodEvalId,
          holdoutNonInferior: true,
          holdoutSampleSize: 60,
          holdoutUnknownCount: 0,
          minHoldoutSamples: 30,
          netEconomicGainMicroUsd: microUsd(1_250_000n),
        }),
        'SEPARATION_OF_DUTIES_VIOLATION',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Non-designated principal (otherHuman or rogueAgent) cannot evaluate
      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'eval-agent-denied',
          checkpointId: goodCkpt.checkpointId,
          holdoutEvalId: goodEvalId,
          holdoutNonInferior: true,
          holdoutSampleSize: 60,
          holdoutUnknownCount: 0,
          minHoldoutSamples: 30,
          netEconomicGainMicroUsd: microUsd(1_250_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: otherHuman.result.principalId,
          idempotencyKey: 'eval-wrong-human-denied',
          checkpointId: goodCkpt.checkpointId,
          holdoutEvalId: goodEvalId,
          holdoutNonInferior: true,
          holdoutSampleSize: 60,
          holdoutUnknownCount: 0,
          minHoldoutSamples: 30,
          netEconomicGainMicroUsd: microUsd(1_250_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Independent evaluator approves candidate
      const evalPassed = await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'eval-good-pass',
        checkpointId: goodCkpt.checkpointId,
        holdoutEvalId: goodEvalId,
        holdoutNonInferior: true,
        holdoutSampleSize: 60,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 30,
        netEconomicGainMicroUsd: microUsd(1_800_000n),
        notes: 'Non-inferior on frozen holdout with net full-cost savings',
      });
      expect(evalPassed.result.evaluationPassed).toBe(true);
      expect(evalPassed.result.mustQuarantine).toBe(false);
      expect(evalPassed.result.checkpoint.status).toBe('APPROVED_CANDIDATE');
      expect(evalPassed.result.checkpoint.holdoutNonInferior).toBe(true);
      expect(evalPassed.result.checkpoint.netEconomicGainMicroUsd).toBe(microUsd(1_800_000n));

      // Replay check on evaluateDistillationCheckpoint
      const evalPassedReplay = await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'eval-good-pass',
        checkpointId: goodCkpt.checkpointId,
        holdoutEvalId: goodEvalId,
        holdoutNonInferior: true,
        holdoutSampleSize: 60,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 30,
        netEconomicGainMicroUsd: microUsd(1_800_000n),
        notes: 'Non-inferior on frozen holdout with net full-cost savings',
      });
      expect(evalPassedReplay.replayed).toBe(true);
      expect(typeof evalPassedReplay.result.checkpoint.netEconomicGainMicroUsd).toBe('bigint');
      expect(evalPassedReplay.result.checkpoint.netEconomicGainMicroUsd).toBe(microUsd(1_800_000n));

      // 5. approveAndRegisterDistilledModel: blocks BOTH agent AND service principals (human-only!), and blocks 3-domain SoD collusion
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'reg-agent-denied',
          checkpointId: goodCkpt.checkpointId,
          capabilitySlug: 'tax-distilled-7b',
          capabilityTitle: 'Tax Distilled 7B',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/tax-distilled-7b-v1.safetensors',
          reason: 'Agent cannot approve',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Service principal (even if NOT owner and NOT evaluator!) is blocked because Model registration is HUMAN-ONLY!
      const unrelatedSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-life-unrelated-svc',
        kind: 'service',
        name: 'Automation Service',
        permissions: ['capability.publish', 'view.query'],
      });
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: unrelatedSvc.result.principalId,
          idempotencyKey: 'reg-service-denied',
          checkpointId: goodCkpt.checkpointId,
          capabilitySlug: 'tax-distilled-7b',
          capabilityTitle: 'Tax Distilled 7B',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/tax-distilled-7b-v1.safetensors',
          reason: 'Service cannot approve human-only Model promotion',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Human who is owner or evaluator -> 3-domain SoD collusion FORBIDDEN + DENY audit
      const humanOwnerJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: otherHuman.result.principalId,
        idempotencyKey: 'job-human-owner',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:frontier-v4',
        studentBaseRef: 'student:qwen-7b',
        baselineComparisonRef: 'skill:deterministic-tax-v1',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: otherHuman.result.principalId,
        evaluatorPrincipalId: seeded.founderPrincipalId,
      });
      const humanOwnerCkptSub = await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: otherHuman.result.principalId,
        idempotencyKey: 'ckpt-human-owner',
        jobId: humanOwnerJob.result.jobId,
        artifactDigest: sha256Hex('ckpt-human-owner'),
        actualCostMicroUsd: microUsd(400_000n),
      });
      const humanOwnerCkpt = humanOwnerCkptSub.result.checkpoint!;
      const founderEvalId = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: otherHuman.result.principalId,
        reviewerPrincipalId: seeded.founderPrincipalId,
        keyPrefix: 'founder-eval-collusion',
        verdict: 'PASS',
        sampleSize: 20,
        observedPasses: 20,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'eval-founder-collusion',
        checkpointId: humanOwnerCkpt.checkpointId,
        holdoutEvalId: founderEvalId,
        holdoutNonInferior: true,
        holdoutSampleSize: 20,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 10,
        netEconomicGainMicroUsd: microUsd(500_000n),
      });

      // Approver === owner -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: otherHuman.result.principalId,
          idempotencyKey: 'reg-collude-owner',
          checkpointId: humanOwnerCkpt.checkpointId,
          capabilitySlug: 'collude-owner-7b',
          capabilityTitle: 'Collude Owner',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/collude-owner.safetensors',
          reason: 'Owner tries to self-approve',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Approver === evaluator -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'reg-collude-eval',
          checkpointId: humanOwnerCkpt.checkpointId,
          capabilitySlug: 'collude-eval-7b',
          capabilityTitle: 'Collude Evaluator',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/collude-eval.safetensors',
          reason: 'Evaluator tries to self-approve',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 6. Independent human founder approves & registers real kind='Model' capability for goodCkpt!
      const registered = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-good-model-1',
        checkpointId: goodCkpt.checkpointId,
        capabilitySlug: 'tax-distilled-7b',
        capabilityTitle: 'Tax Distilled 7B v1',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/tax-distilled-7b-v1.safetensors',
        reason: 'Independent holdout non-inferior + positive net economic gain',
        minHoldoutSamples: 30,
      });
      expect(registered.replayed).toBe(false);
      expect(registered.result.checkpoint.status).toBe('REGISTERED_MODEL');
      expect(registered.result.checkpoint.registeredCapabilityId).toBe(
        registered.result.capabilityId,
      );
      expect(registered.result.checkpoint.approvedByPrincipalId).toBe(seeded.founderPrincipalId);

      // Verify real Capability Registry state (kind='Model', ACTIVE, enabled head, TRAINS_ON lineage edge)
      const resolvedCap = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        capabilityId: registered.result.capabilityId,
        requireDispatchable: true,
      });
      expect(resolvedCap.result.capability.kind).toBe('Model');
      expect(resolvedCap.result.capability.slug).toBe('tax-distilled-7b');
      expect(resolvedCap.result.head.enabled).toBe(true);
      expect(resolvedCap.result.head.quarantined).toBe(false);
      expect(resolvedCap.result.pinnedVersion.status).toBe('ACTIVE');
      expect(resolvedCap.result.dispatchAllowed).toBe(true);

      const listedModels = await listCapabilities(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        kind: 'Model',
        enabledOnly: true,
      });
      expect(
        listedModels.result.some(
          (entry) =>
            entry.capability.capabilityId === registered.result.capabilityId &&
            entry.capability.kind === 'Model',
        ),
      ).toBe(true);

      const capEdgeRes = await pool.query<{ readonly relation: string; readonly target_ref: string }>(
        `SELECT relation, target_ref
         FROM opc.asset_lineage_edge
         WHERE company_id = $1 AND source_ref = $2`,
        [seeded.companyId, `capability:${registered.result.capabilityId}`],
      );
      expect(capEdgeRes.rows).toContainEqual({
        relation: 'TRAINS_ON',
        target_ref: `distillation_checkpoint:${goodCkpt.checkpointId}`,
      });

      // Idempotent replay of approveAndRegisterDistilledModel
      const registeredReplay = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'reg-good-model-1',
        checkpointId: goodCkpt.checkpointId,
        capabilitySlug: 'tax-distilled-7b',
        capabilityTitle: 'Tax Distilled 7B v1',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/tax-distilled-7b-v1.safetensors',
        reason: 'Independent holdout non-inferior + positive net economic gain',
        minHoldoutSamples: 30,
      });
      expect(registeredReplay.replayed).toBe(true);
      expect(registeredReplay.result.capabilityId).toBe(registered.result.capabilityId);
      expect(typeof registeredReplay.result.checkpoint.netEconomicGainMicroUsd).toBe('bigint');

      // 7. Read-only QueryAuthorizedView lists & cross-tenant isolation
      const datasetsList = await listTrainingDatasets(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(datasetsList.result).toHaveLength(1);
      expect(datasetsList.result[0]!.datasetId).toBe(dataset.result.datasetId);

      const jobsList = await listDistillationJobs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(jobsList.result).toHaveLength(5);
      for (const j of jobsList.result) {
        expect(typeof j.researchBudgetCapMicroUsd).toBe('bigint');
        expect(typeof j.actualCostMicroUsd).toBe('bigint');
      }

      const stoppedJobs = await listDistillationJobs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        status: 'STOPPED_BUDGET',
      });
      expect(stoppedJobs.result).toHaveLength(1);

      const ckptsList = await listDistillationCheckpoints(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(ckptsList.result).toHaveLength(4);
      for (const c of ckptsList.result) {
        expect(typeof c.netEconomicGainMicroUsd).toBe('bigint');
      }

      const registeredCkpts = await listDistillationCheckpoints(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        status: 'REGISTERED_MODEL',
      });
      expect(registeredCkpts.result).toHaveLength(1);
      expect(registeredCkpts.result[0]!.checkpointId).toBe(goodCkpt.checkpointId);

      // Cross-tenant queries/mutations fail closed
      const otherDatasets = await listTrainingDatasets(bus, {
        companyId: otherCompany.companyId,
        actorPrincipalId: otherCompany.founderPrincipalId,
      });
      expect(otherDatasets.result).toHaveLength(0);

      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'cross-job',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 't',
          studentBaseRef: 's',
          baselineComparisonRef: 'b',
          researchBudgetCapMicroUsd: microUsd(100_000n),
          ownerPrincipalId: otherCompany.founderPrincipalId,
          evaluatorPrincipalId: seeded.founderPrincipalId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'cross-approve',
          checkpointId: goodCkpt.checkpointId,
          capabilitySlug: 'cross-slug',
          capabilityTitle: 'Cross',
          versionLabel: 'v1',
          artifactRef: 'artifact://cross',
          reason: 'Cross',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('enforces ADV-09 anti-fake-unlearning cascade: source revocation taints datasets, aborts jobs, quarantines checkpoints & registered Model capability, blocks resurrection, and fails closed on 4096-node overflow', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Anti Fake Unlearning Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-adv09-1',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-adv09-owner',
        kind: 'agent',
        name: 'Distill Owner',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-adv09-eval',
        kind: 'service',
        name: 'Independent Evaluator',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });

      const memA = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'adv09-mem-a',
        title: 'Copyrighted Source A',
        contentText: 'Licensed training corpus document A',
        sourceRef: 'doc:source-a-v1',
      });
      const memB = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'adv09-mem-b',
        title: 'Clean Independent Source B',
        contentText: 'Independent clean training corpus document B',
        sourceRef: 'doc:source-b-v1',
      });

      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const dsA = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-ds-a',
        name: 'corpus-a-train',
        split: 'TRAIN',
        rightsRef: 'rights:temp-license-a',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memA}`],
        expiresAtIso: futureExpiry,
      });
      const dsB = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-ds-b',
        name: 'corpus-b-train',
        split: 'TRAIN',
        rightsRef: 'rights:perpetual-b',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memB}`],
        expiresAtIso: futureExpiry,
      });

      // Job 1 on dsA -> registered as live Model capability
      const jobA1 = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'adv09-job-a1',
        datasetId: dsA.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptA1 = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'adv09-ckpt-a1',
          jobId: jobA1.result.jobId,
          artifactDigest: sha256Hex('adv09-weights-a1'),
          actualCostMicroUsd: microUsd(800_000n),
        })
      ).result.checkpoint!;
      const evalA1 = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'adv09-eval-a1',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 29,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'adv09-eval-run-a1',
        checkpointId: ckptA1.checkpointId,
        holdoutEvalId: evalA1,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(1_000_000n),
      });
      const modelA1 = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-reg-a1',
        checkpointId: ckptA1.checkpointId,
        capabilitySlug: 'model-from-a',
        capabilityTitle: 'Model From Source A',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/model-a-v1.safetensors',
        reason: 'Approved before revocation',
      });

      // Job 2 on dsA -> still RUNNING in flight!
      const jobA2 = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'adv09-job-a2',
        datasetId: dsA.result.datasetId,
        teacherModelRef: 'teacher:v2',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });

      // Job 3 on independent dsB -> registered as clean Model B
      const jobB1 = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'adv09-job-b1',
        datasetId: dsB.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptB1 = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'adv09-ckpt-b1',
          jobId: jobB1.result.jobId,
          artifactDigest: sha256Hex('adv09-weights-b1'),
          actualCostMicroUsd: microUsd(700_000n),
        })
      ).result.checkpoint!;
      const evalB1 = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'adv09-eval-b1',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 30,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'adv09-eval-run-b1',
        checkpointId: ckptB1.checkpointId,
        holdoutEvalId: evalB1,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(900_000n),
      });
      const modelB1 = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-reg-b1',
        checkpointId: ckptB1.checkpointId,
        capabilitySlug: 'model-from-b',
        capabilityTitle: 'Model From Source B',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/model-b-v1.safetensors',
        reason: 'Independent clean model',
      });

      // Agent barred from revokeTrainingSourceAndQuarantine
      await expectOpcErrorCode(
        revokeTrainingSourceAndQuarantine(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'adv09-agent-revoke',
          revokedSourceRef: `memory:${memA}`,
          reason: 'Unauthorized agent',
        }),
        'FORBIDDEN',
      );

      // 1. Revoke memory:memA -> cascades across TRAINS_ON edges ONLY to dsA, jobA1/jobA2, ckptA1, and modelA1!
      const revoked = await revokeTrainingSourceAndQuarantine(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-revoke-a',
        revokedSourceRef: `memory:${memA}`,
        reason: 'Copyright license withdrawn by source owner',
      });
      expect(revoked.result.lineageClosureComplete).toBe(true);
      expect(revoked.result.taintedDatasetIds).toEqual([dsA.result.datasetId]);
      expect(revoked.result.abortedJobIds).toContain(jobA1.result.jobId);
      expect(revoked.result.abortedJobIds).toContain(jobA2.result.jobId);
      expect(revoked.result.abortedJobIds).not.toContain(jobB1.result.jobId);
      expect(revoked.result.quarantinedCheckpointIds).toEqual([ckptA1.checkpointId]);
      expect(revoked.result.quarantinedCapabilityIds).toEqual([modelA1.result.capabilityId]);
      expect(revoked.result.disclosureNote).toContain('does not unlearn');

      // Model A is IMMEDIATELY quarantined in Capability Registry!
      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          capabilityId: modelA1.result.capabilityId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      const modelAHeadCheck = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        capabilityId: modelA1.result.capabilityId,
        pinnedVersionId: modelA1.result.capabilityVersionId,
      });
      expect(modelAHeadCheck.result.head.quarantined).toBe(true);
      expect(modelAHeadCheck.result.head.enabled).toBe(false);
      expect(modelAHeadCheck.result.pinnedVersion.status).toBe('QUARANTINED');
      expect(modelAHeadCheck.result.dispatchAllowed).toBe(false);

      // Clean Model B remains untouched and ACTIVE!
      const modelBCheck = await resolvePinnedCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        capabilityId: modelB1.result.capabilityId,
        requireDispatchable: true,
      });
      expect(modelBCheck.result.head.enabled).toBe(true);
      expect(modelBCheck.result.head.quarantined).toBe(false);

      // Fail-closed post-revocation checks:
      // - Cannot submit checkpoint to TAINTED_ABORTED jobA2
      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'adv09-submit-tainted',
          jobId: jobA2.result.jobId,
          artifactDigest: sha256Hex('tainted-submit'),
          actualCostMicroUsd: microUsd(500_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // - Cannot create new job on TAINTED_REVOKED dsA
      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'adv09-job-on-tainted-ds',
          datasetId: dsA.result.datasetId,
          teacherModelRef: 'teacher:v1',
          studentBaseRef: 'student:7b',
          baselineComparisonRef: 'skill:base',
          researchBudgetCapMicroUsd: microUsd(1_000_000n),
          ownerPrincipalId: ownerAgent.result.principalId,
          evaluatorPrincipalId: evaluatorSvc.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // - Cannot re-register new dataset referencing revoked memory:memA
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'adv09-re-register-mem-a',
          name: 're-register-mem-a-ds',
          split: 'TRAIN',
          rightsRef: 'rights:sneaky',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`memory:${memA}`],
          expiresAtIso: futureExpiry,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // - Cannot approve/re-register quarantined ckptA1
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'adv09-resurrect-ckpt-a1',
          checkpointId: ckptA1.checkpointId,
          capabilitySlug: 'resurrect-model-a',
          capabilityTitle: 'Should Fail',
          versionLabel: 'v2.0.0',
          artifactRef: 'artifact://distill/resurrect.safetensors',
          reason: 'Sneaky resurrection',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 2. Also test mid-pipeline taint detection during evaluateDistillationCheckpoint using memC!
      const memC = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'adv09-mem-c',
        title: 'Midflight Revoked Source C',
        contentText: 'Corpus document C revoked mid-flight',
        sourceRef: 'doc:source-c-v1',
      });
      const dsC = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-ds-c',
        name: 'corpus-c-midflight',
        split: 'TRAIN',
        rightsRef: 'rights:c',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memC}`, 'artifact:c-fragile-source'],
        expiresAtIso: futureExpiry,
      });
      const jobC = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'adv09-job-c',
        datasetId: dsC.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptCSub = await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'adv09-ckpt-c',
        jobId: jobC.result.jobId,
        artifactDigest: sha256Hex('adv09-weights-c'),
        actualCostMicroUsd: microUsd(500_000n),
      });
      const ckptC = ckptCSub.result.checkpoint!;

      // Replay check on submitDistillationCheckpoint (BigInt revival)
      const ckptCReplay = await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'adv09-ckpt-c',
        jobId: jobC.result.jobId,
        artifactDigest: sha256Hex('adv09-weights-c'),
        actualCostMicroUsd: microUsd(500_000n),
      });
      expect(ckptCReplay.replayed).toBe(true);
      expect(typeof ckptCReplay.result.job.researchBudgetCapMicroUsd).toBe('bigint');
      expect(typeof ckptCReplay.result.checkpoint!.netEconomicGainMicroUsd).toBe('bigint');

      // Revoke memory:memC directly via memory-rag `revokeMemoryOrSource` (WITHOUT calling revokeTrainingSourceAndQuarantine!)
      await revokeMemoryOrSource(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-revoke-mem-c-direct',
        memoryId: memC,
        reason: 'Direct memory revocation while checkpoint C is EVALUATING',
      });

      const evalC = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'adv09-eval-c',
        verdict: 'PASS',
        sampleSize: 25,
        observedPasses: 25,
        unknownCount: 0,
      });
      const evalCRes = await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'adv09-eval-run-c',
        checkpointId: ckptC.checkpointId,
        holdoutEvalId: evalC,
        holdoutNonInferior: true,
        holdoutSampleSize: 25,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 10,
        netEconomicGainMicroUsd: microUsd(600_000n),
      });
      expect(evalCRes.result.evaluationPassed).toBe(false);
      expect(evalCRes.result.mustQuarantine).toBe(true);
      expect(evalCRes.result.checkpoint.status).toBe('QUARANTINED');
      expect(evalCRes.result.reasons).toContain('upstream_source_revoked_tainted');

      // Cannot register a new dataset citing already-tainted dsA or already-quarantined modelA1!
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'adv09-ds-citing-tainted-ds',
          name: 'ds-citing-tainted',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`training_dataset:${dsA.result.datasetId}`],
          expiresAtIso: futureExpiry,
        }),
        'FORBIDDEN',
      );
      await expectOpcErrorCode(
        registerTrainingDataset(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'adv09-ds-citing-quarantined-cap',
          name: 'ds-citing-quarantined-cap',
          split: 'TRAIN',
          rightsRef: 'rights:ok',
          providerTosAllowsDistillation: true,
          piiCleared: true,
          residencyRegion: 'LOCAL_ONLY',
          sourceRefs: [`capability:${modelA1.result.capabilityId}`],
          expiresAtIso: futureExpiry,
        }),
        'FORBIDDEN',
      );

      // 3. Test bounded lineage overflow fail-closed (`maxLineageNodes = 1` with >1 downstream nodes from memC -> quarantines EVERYTHING including independent dsB & modelB1!)
      const overflowRes = await revokeTrainingSourceAndQuarantine(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'adv09-overflow-revoke',
        revokedSourceRef: `memory:${memC}`,
        reason: 'Bounded traversal overflow check',
        maxLineageNodes: 1,
      });
      expect(overflowRes.result.lineageClosureComplete).toBe(false);
      expect(overflowRes.result.taintedDatasetIds).toContain(dsB.result.datasetId);
      expect(overflowRes.result.quarantinedCheckpointIds).toContain(ckptB1.checkpointId);
      expect(overflowRes.result.quarantinedCapabilityIds).toContain(modelB1.result.capabilityId);

      // Even Model B is now quarantined due to fail-closed overflow!
      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          capabilityId: modelB1.result.capabilityId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });

  it('guards branded IDs and invalid inputs cleanly', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Validation Guard Corp',
        capMicroUsd: microUsd(5_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-val-1',
      });
      const bus = new CommandBus(pool);

      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'val-bad-cap',
          datasetId: trainingDatasetId(randomUUID()),
          teacherModelRef: 't',
          studentBaseRef: 's',
          baselineComparisonRef: 'b',
          researchBudgetCapMicroUsd: microUsd(0n),
          ownerPrincipalId: seeded.founderPrincipalId,
          evaluatorPrincipalId: seeded.founderPrincipalId,
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'val-bad-digest',
          jobId: distillationJobId(randomUUID()),
          artifactDigest: 'not-a-64-hex-sha256',
          actualCostMicroUsd: microUsd(100n),
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'val-bad-unknowns',
          checkpointId: distillationCheckpointId(randomUUID()),
          holdoutEvalId: evaluationId(randomUUID()),
          holdoutNonInferior: true,
          holdoutSampleSize: 10,
          holdoutUnknownCount: 11,
          minHoldoutSamples: 5,
          netEconomicGainMicroUsd: microUsd(100n),
        }),
        'VALIDATION_ERROR',
      );
    });
  });

  it('rejects createDistillationJob agent ownerPrincipalId spoofing and non-ACTIVE agent owners with FORBIDDEN + DENY audit', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Agent Owner Guard Corp',
        capMicroUsd: microUsd(15_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-agent-owner-guard',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-aog-owner',
        kind: 'agent',
        name: 'Active Owner Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const rogueAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-aog-rogue',
        kind: 'agent',
        name: 'Rogue Peer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const suspendedAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-aog-suspended',
        kind: 'agent',
        agentLifecycle: 'SUSPENDED',
        name: 'Suspended Owner Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const createdAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-aog-created',
        kind: 'agent',
        agentLifecycle: 'CREATED',
        name: 'Created Unactivated Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-aog-eval',
        kind: 'service',
        name: 'Evaluator Service',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
      });

      const memId = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'aog-mem',
        title: 'Clean Domain Rule',
        contentText: 'Invoice check invariant',
        sourceRef: 'doc:aog-v1',
      });
      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const dataset = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'aog-ds-1',
        name: 'aog-train-ds',
        split: 'TRAIN',
        rightsRef: 'rights:aog',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memId}`],
        expiresAtIso: futureExpiry,
      });

      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // 1. Rogue active agent cannot spoof another ownerPrincipalId
      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: rogueAgent.result.principalId,
          idempotencyKey: 'aog-job-spoof-owner',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 'teacher:v1',
          studentBaseRef: 'student:7b',
          baselineComparisonRef: 'skill:base',
          researchBudgetCapMicroUsd: microUsd(1_000_000n),
          ownerPrincipalId: ownerAgent.result.principalId,
          evaluatorPrincipalId: evaluatorSvc.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 2. Non-ACTIVE SUSPENDED agent owner rejected even when submitted by founder human
      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'aog-job-suspended-owner',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 'teacher:v1',
          studentBaseRef: 'student:7b',
          baselineComparisonRef: 'skill:base',
          researchBudgetCapMicroUsd: microUsd(1_000_000n),
          ownerPrincipalId: suspendedAgent.result.principalId,
          evaluatorPrincipalId: evaluatorSvc.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 3. Non-ACTIVE CREATED agent owner rejected even when submitted by founder human
      await expectOpcErrorCode(
        createDistillationJob(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'aog-job-created-owner',
          datasetId: dataset.result.datasetId,
          teacherModelRef: 'teacher:v1',
          studentBaseRef: 'student:7b',
          baselineComparisonRef: 'skill:base',
          researchBudgetCapMicroUsd: microUsd(1_000_000n),
          ownerPrincipalId: createdAgent.result.principalId,
          evaluatorPrincipalId: evaluatorSvc.result.principalId,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 4. Control: ACTIVE agent creating own job succeeds, and human creating job for ACTIVE agent succeeds
      const selfJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'aog-job-self-ok',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(1_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      expect(selfJob.result.status).toBe('RUNNING');

      const founderDelegatedJob = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'aog-job-founder-ok',
        datasetId: dataset.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(1_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      expect(founderDelegatedJob.result.status).toBe('RUNNING');
    });
  });

  it('cascades non-memory sourceRef and memory_revision.source_ref revocations through dataset/job/checkpoint/Model and blocks re-registration', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Non-Memory And Revision Source Revoke Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-src-rev-cascade',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-src-owner',
        kind: 'agent',
        name: 'Distill Researcher',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-src-eval',
        kind: 'service',
        name: 'Independent Evaluator',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });

      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();

      // A. Non-memory sourceRefs: artifact:curated-ledger-batch-001 & source:doc-1
      const dsArtifact = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-ds-artifact',
        name: 'artifact-batch-train',
        split: 'TRAIN',
        rightsRef: 'rights:artifact-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: ['artifact:curated-ledger-batch-001'],
        expiresAtIso: futureExpiry,
      });
      const jobArtifact = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'src-job-artifact',
        datasetId: dsArtifact.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptArtifact = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'src-ckpt-artifact',
          jobId: jobArtifact.result.jobId,
          artifactDigest: sha256Hex('artifact-ckpt-weights'),
          actualCostMicroUsd: microUsd(500_000n),
        })
      ).result.checkpoint!;
      const evalArtifact = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'src-eval-artifact',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 29,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'src-eval-run-artifact',
        checkpointId: ckptArtifact.checkpointId,
        holdoutEvalId: evalArtifact,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(750_000n),
      });
      const modelArtifact = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-reg-artifact',
        checkpointId: ckptArtifact.checkpointId,
        capabilitySlug: 'artifact-distilled-model',
        capabilityTitle: 'Artifact Distilled Model',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/artifact-model.safetensors',
        reason: 'Approved before non-memory artifact revocation',
      });

      const dsDoc = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-ds-doc',
        name: 'source-doc-train',
        split: 'VALIDATION',
        rightsRef: 'rights:doc-1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: ['source:doc-1'],
        expiresAtIso: futureExpiry,
      });

      // B. Promoted memory whose memory_revision.source_ref is 'doc:rev-cascade-v1',
      //    while dsRev references ONLY `memory:${memRevSrc}`!
      const memRevSrc = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'src-mem-rev',
        title: 'Revision Backed Fact',
        contentText: 'Licensed corpus paragraph linked via memory_revision.source_ref',
        sourceRef: 'doc:rev-cascade-v1',
      });
      const memClean = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'src-mem-clean',
        title: 'Clean Separate Fact',
        contentText: 'Independent clean source paragraph',
        sourceRef: 'doc:clean-untouched-v1',
      });

      const dsRev = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-ds-mem-rev',
        name: 'mem-rev-train',
        split: 'TRAIN',
        rightsRef: 'rights:mem-rev-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memRevSrc}`],
        expiresAtIso: futureExpiry,
      });
      const dsClean = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-ds-mem-clean',
        name: 'mem-clean-train',
        split: 'TRAIN',
        rightsRef: 'rights:mem-clean-v1',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memClean}`],
        expiresAtIso: futureExpiry,
      });

      const jobRev = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'src-job-rev',
        datasetId: dsRev.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptRev = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'src-ckpt-rev',
          jobId: jobRev.result.jobId,
          artifactDigest: sha256Hex('rev-ckpt-weights'),
          actualCostMicroUsd: microUsd(600_000n),
        })
      ).result.checkpoint!;
      const evalRev = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'src-eval-rev',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 30,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'src-eval-run-rev',
        checkpointId: ckptRev.checkpointId,
        holdoutEvalId: evalRev,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(800_000n),
      });
      const modelRev = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-reg-rev',
        checkpointId: ckptRev.checkpointId,
        capabilitySlug: 'rev-cascade-model',
        capabilityTitle: 'Revision Cascade Model',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/rev-cascade-model.safetensors',
        reason: 'Approved before memory_revision.source_ref revocation',
      });

      // 1. Revoke non-memory 'artifact:curated-ledger-batch-001' -> cascades to dsArtifact, jobArtifact, ckptArtifact, modelArtifact
      const artRevoke = await revokeTrainingSourceAndQuarantine(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-revoke-artifact',
        revokedSourceRef: 'artifact:curated-ledger-batch-001',
        reason: 'Artifact batch provenance revoked',
      });
      expect(artRevoke.result.lineageClosureComplete).toBe(true);
      expect(artRevoke.result.taintedDatasetIds).toEqual([dsArtifact.result.datasetId]);
      expect(artRevoke.result.abortedJobIds).toEqual([jobArtifact.result.jobId]);
      expect(artRevoke.result.quarantinedCheckpointIds).toEqual([ckptArtifact.checkpointId]);
      expect(artRevoke.result.quarantinedCapabilityIds).toEqual([modelArtifact.result.capabilityId]);

      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          capabilityId: modelArtifact.result.capabilityId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Revoke 'source:doc-1' -> taints dsDoc
      const docRevoke = await revokeTrainingSourceAndQuarantine(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-revoke-doc-1',
        revokedSourceRef: 'source:doc-1',
        reason: 'Source document withdrawn',
      });
      expect(docRevoke.result.lineageClosureComplete).toBe(true);
      expect(docRevoke.result.taintedDatasetIds).toEqual([dsDoc.result.datasetId]);

      // 2. Revoke 'DOC:REV-CASCADE-V1' -> expands via opc.memory_revision.source_ref -> memory:<memRevSrc>
      //    and cascades cleanly ONLY to dsRev, jobRev, ckptRev, modelRev!
      const revCascade = await revokeTrainingSourceAndQuarantine(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'src-revoke-mem-revision-src',
        revokedSourceRef: 'DOC:REV-CASCADE-V1',
        reason: 'Upstream document referenced by memory_revision revoked',
      });
      expect(revCascade.result.lineageClosureComplete).toBe(true);
      expect(revCascade.result.taintedDatasetIds).toEqual([dsRev.result.datasetId]);
      expect(revCascade.result.abortedJobIds).toEqual([jobRev.result.jobId]);
      expect(revCascade.result.quarantinedCheckpointIds).toEqual([ckptRev.checkpointId]);
      expect(revCascade.result.quarantinedCapabilityIds).toEqual([modelRev.result.capabilityId]);

      await expectOpcErrorCode(
        resolvePinnedCapability(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          capabilityId: modelRev.result.capabilityId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Clean dataset remains untouched
      const verifiedDatasets = await listTrainingDatasets(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        status: 'VERIFIED',
      });
      expect(verifiedDatasets.result.map((d) => d.datasetId)).toEqual([dsClean.result.datasetId]);

      // 3. Re-registering datasets citing revoked non-memory refs, case-variant memory:<id>, or memory_revision.source_ref fails with FORBIDDEN + DENY audit
      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);
      for (const blockedCase of [
        { key: 'src-rereg-art', ref: 'artifact:curated-ledger-batch-001' },
        { key: 'src-rereg-art-upper', ref: 'ARTIFACT:CURATED-LEDGER-BATCH-001' },
        { key: 'src-rereg-doc-1', ref: 'source:doc-1' },
        { key: 'src-rereg-doc-1-bare', ref: 'doc-1' },
        { key: 'src-rereg-mem-rev-id', ref: `memory:${memRevSrc}` },
        { key: 'src-rereg-mem-rev-upper', ref: `MEMORY:${memRevSrc.toUpperCase()}` },
        { key: 'src-rereg-mem-rev-src', ref: 'doc:rev-cascade-v1' },
      ]) {
        await expectOpcErrorCode(
          registerTrainingDataset(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: blockedCase.key,
            name: `blocked-${blockedCase.key}`,
            split: 'TRAIN',
            rightsRef: 'rights:sneaky',
            providerTosAllowsDistillation: true,
            piiCleared: true,
            residencyRegion: 'LOCAL_ONLY',
            sourceRefs: [blockedCase.ref],
            expiresAtIso: futureExpiry,
          }),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);
      }
    });
  });

  it('blocks holdout evaluation sample count spoofing across evaluateDistillationCheckpoint and approveAndRegisterDistilledModel', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Holdout Anti-Spoof Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-holdout-antispoof',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-hs-owner',
        kind: 'agent',
        name: 'Distill Researcher',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-hs-eval',
        kind: 'service',
        name: 'Holdout Evaluator',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });

      const memId = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'hs-mem',
        title: 'Clean Fact',
        contentText: 'Ledger conservation invariant',
        sourceRef: 'doc:hs-v1',
      });
      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const ds = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hs-ds-1',
        name: 'hs-train-ds',
        split: 'TRAIN',
        rightsRef: 'rights:hs',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memId}`],
        expiresAtIso: futureExpiry,
      });

      const job = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'hs-job-1',
        datasetId: ds.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(5_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });

      const ckptSmall = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'hs-ckpt-small',
          jobId: job.result.jobId,
          artifactDigest: sha256Hex('hs-small'),
          actualCostMicroUsd: microUsd(200_000n),
        })
      ).result.checkpoint!;

      const evalSmall = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'hs-eval-small',
        verdict: 'PASS',
        sampleSize: 2,
        observedPasses: 2,
        unknownCount: 0,
      });
      const evalMissingCounts = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'hs-eval-missing',
        verdict: 'PASS',
        sampleSize: 0,
        observedPasses: 0,
        unknownCount: 0,
        omitSampleCounts: true,
      });
      const evalAllUnknown = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'hs-eval-unknowns',
        verdict: 'PASS',
        sampleSize: 10,
        observedPasses: 0,
        unknownCount: 10,
      });

      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // 1. Spoofing holdoutSampleSize=1000 against DB sample_size=2 -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluatorSvc.result.principalId,
          idempotencyKey: 'hs-spoof-1000',
          checkpointId: ckptSmall.checkpointId,
          holdoutEvalId: evalSmall,
          holdoutNonInferior: true,
          holdoutSampleSize: 1000,
          holdoutUnknownCount: 0,
          minHoldoutSamples: 20,
          netEconomicGainMicroUsd: microUsd(400_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 2. Evaluation without DB sample counts in capability_profile_metric or report_json -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluatorSvc.result.principalId,
          idempotencyKey: 'hs-missing-db-counts',
          checkpointId: ckptSmall.checkpointId,
          holdoutEvalId: evalMissingCounts,
          holdoutNonInferior: true,
          holdoutSampleSize: 50,
          holdoutUnknownCount: 0,
          minHoldoutSamples: 20,
          netEconomicGainMicroUsd: microUsd(400_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 3. PASS evaluation where sample_size === unknown_count (zero known samples) -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        evaluateDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: evaluatorSvc.result.principalId,
          idempotencyKey: 'hs-zero-known-pass',
          checkpointId: ckptSmall.checkpointId,
          holdoutEvalId: evalAllUnknown,
          holdoutNonInferior: true,
          holdoutSampleSize: 10,
          holdoutUnknownCount: 10,
          minHoldoutSamples: 5,
          netEconomicGainMicroUsd: microUsd(400_000n),
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Honest submission against sample_size=2 with minHoldoutSamples=20 retires cleanly
      const honestSmallRetire = await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'hs-honest-small',
        checkpointId: ckptSmall.checkpointId,
        holdoutEvalId: evalSmall,
        holdoutNonInferior: true,
        holdoutSampleSize: 2,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(400_000n),
      });
      expect(honestSmallRetire.result.evaluationPassed).toBe(false);
      expect(honestSmallRetire.result.checkpoint.status).toBe('RETIRED');
      expect(honestSmallRetire.result.reasons).toContain('insufficient_holdout_evaluation_samples');

      // 4. APPROVED_CANDIDATE checkpoint evaluated with minHoldoutSamples=20 and DB sample_size=60:
      //    rejects weakened minHoldoutSamples and mismatched overrides on approveAndRegisterDistilledModel
      const jobValid = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'hs-job-valid',
        datasetId: ds.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(5_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptValid = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'hs-ckpt-valid',
          jobId: jobValid.result.jobId,
          artifactDigest: sha256Hex('hs-valid'),
          actualCostMicroUsd: microUsd(500_000n),
        })
      ).result.checkpoint!;

      const evalValid = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'hs-eval-valid',
        verdict: 'PASS',
        sampleSize: 60,
        observedPasses: 58,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'hs-eval-run-valid',
        checkpointId: ckptValid.checkpointId,
        holdoutEvalId: evalValid,
        holdoutNonInferior: true,
        holdoutSampleSize: 60,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(1_200_000n),
      });

      // Fake holdoutSampleSize override -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'hs-approve-spoof-samples',
          checkpointId: ckptValid.checkpointId,
          capabilitySlug: 'hs-valid-model',
          capabilityTitle: 'Valid Model',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/hs-valid.safetensors',
          reason: 'Should fail on mismatched sample size',
          holdoutSampleSize: 1000,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Fake holdoutUnknownCount override -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'hs-approve-spoof-unknown',
          checkpointId: ckptValid.checkpointId,
          capabilitySlug: 'hs-valid-model',
          capabilityTitle: 'Valid Model',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/hs-valid.safetensors',
          reason: 'Should fail on mismatched unknown count',
          holdoutUnknownCount: 5,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Weakened minHoldoutSamples (5 < recorded 20) -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'hs-approve-weaken-min',
          checkpointId: ckptValid.checkpointId,
          capabilitySlug: 'hs-valid-model',
          capabilityTitle: 'Valid Model',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/hs-valid.safetensors',
          reason: 'Should fail when weakening minHoldoutSamples',
          minHoldoutSamples: 5,
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // Exact/strengthened call succeeds
      const approvedValid = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'hs-approve-ok',
        checkpointId: ckptValid.checkpointId,
        capabilitySlug: 'hs-valid-model',
        capabilityTitle: 'Valid Model',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/hs-valid.safetensors',
        reason: 'Matches authoritative DB counts',
        holdoutSampleSize: 60,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
      });
      expect(approvedValid.result.checkpoint.status).toBe('REGISTERED_MODEL');
    });
  });

  it('prevents slug hijacking and un-quarantining on approveAndRegisterDistilledModel for non-Model, quarantined Model, and other-owner slugs', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Slug Collision Guard Corp',
        capMicroUsd: microUsd(25_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-slug-guard',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-sg-owner-1',
        kind: 'agent',
        name: 'Model Owner Agent One',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const otherOwnerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-sg-owner-2',
        kind: 'agent',
        name: 'Model Owner Agent Two',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-sg-eval',
        kind: 'service',
        name: 'Independent Evaluator',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
      });

      // Seed existing kind='Skill' capability owned by ownerAgent
      await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'sg-reg-skill',
        slug: 'existing-skill-slug',
        kind: 'Skill',
        description: 'Pre-existing non-Model Skill',
        contentHash: sha256Hex('skill-artifact'),
        artifactRef: 'artifact://skills/existing-skill.wasm',
      });

      const cleanMem = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'sg-clean-mem',
        title: 'Clean Slug Corpus',
        contentText: 'Clean domain rules for slug testing',
        sourceRef: 'doc:sg-clean-v1',
      });
      const doomedMem = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'sg-doomed-mem',
        title: 'Doomed Slug Corpus',
        contentText: 'Corpus soon revoked to quarantine Model slug',
        sourceRef: 'doc:sg-doomed-v1',
      });

      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const cleanDs = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sg-clean-ds',
        name: 'sg-clean-train',
        split: 'TRAIN',
        rightsRef: 'rights:sg-clean',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${cleanMem}`],
        expiresAtIso: futureExpiry,
      });
      const doomedDs = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sg-doomed-ds',
        name: 'sg-doomed-train',
        split: 'TRAIN',
        rightsRef: 'rights:sg-doomed',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${doomedMem}`],
        expiresAtIso: futureExpiry,
      });

      // Prepare clean ckpt1 & ckpt2 owned by ownerAgent, plus ckptOther owned by otherOwnerAgent
      const jobOwner1 = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'sg-job-1',
        datasetId: cleanDs.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(4_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptClean1 = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'sg-ckpt-1',
          jobId: jobOwner1.result.jobId,
          artifactDigest: sha256Hex('sg-weights-1'),
          actualCostMicroUsd: microUsd(500_000n),
        })
      ).result.checkpoint!;
      const jobOwner2 = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'sg-job-2',
        datasetId: cleanDs.result.datasetId,
        teacherModelRef: 'teacher:v2',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(4_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptClean2 = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'sg-ckpt-2',
          jobId: jobOwner2.result.jobId,
          artifactDigest: sha256Hex('sg-weights-2'),
          actualCostMicroUsd: microUsd(700_000n),
        })
      ).result.checkpoint!;
      const evalClean1 = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'sg-eval-1',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 29,
        unknownCount: 0,
      });
      const evalClean2 = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'sg-eval-2',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 30,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'sg-eval-run-1',
        checkpointId: ckptClean1.checkpointId,
        holdoutEvalId: evalClean1,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(900_000n),
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'sg-eval-run-2',
        checkpointId: ckptClean2.checkpointId,
        holdoutEvalId: evalClean2,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(1_100_000n),
      });

      const jobOther = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: otherOwnerAgent.result.principalId,
        idempotencyKey: 'sg-job-other',
        datasetId: cleanDs.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: otherOwnerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptOther = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: otherOwnerAgent.result.principalId,
          idempotencyKey: 'sg-ckpt-other',
          jobId: jobOther.result.jobId,
          artifactDigest: sha256Hex('sg-weights-other'),
          actualCostMicroUsd: microUsd(400_000n),
        })
      ).result.checkpoint!;
      const evalOther = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: otherOwnerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'sg-eval-other',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 29,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'sg-eval-run-other',
        checkpointId: ckptOther.checkpointId,
        holdoutEvalId: evalOther,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(600_000n),
      });

      // Register & quarantine 'quarantined-model-slug' via doomedMem revocation
      const jobDoomed = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'sg-job-doomed',
        datasetId: doomedDs.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(2_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      const ckptDoomed = (
        await submitDistillationCheckpoint(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: ownerAgent.result.principalId,
          idempotencyKey: 'sg-ckpt-doomed',
          jobId: jobDoomed.result.jobId,
          artifactDigest: sha256Hex('sg-weights-doomed'),
          actualCostMicroUsd: microUsd(400_000n),
        })
      ).result.checkpoint!;
      const evalDoomed = await seedHoldoutEvaluationRecord(bus, {
        companyId: seeded.companyId,
        producerPrincipalId: ownerAgent.result.principalId,
        reviewerPrincipalId: evaluatorSvc.result.principalId,
        keyPrefix: 'sg-eval-doomed',
        verdict: 'PASS',
        sampleSize: 30,
        observedPasses: 29,
        unknownCount: 0,
      });
      await evaluateDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        idempotencyKey: 'sg-eval-run-doomed',
        checkpointId: ckptDoomed.checkpointId,
        holdoutEvalId: evalDoomed,
        holdoutNonInferior: true,
        holdoutSampleSize: 30,
        holdoutUnknownCount: 0,
        minHoldoutSamples: 20,
        netEconomicGainMicroUsd: microUsd(700_000n),
      });
      await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sg-reg-doomed-model',
        checkpointId: ckptDoomed.checkpointId,
        capabilitySlug: 'quarantined-model-slug',
        capabilityTitle: 'Quarantined Model Slug',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/doomed.safetensors',
        reason: 'Approved before quarantine',
      });
      await revokeTrainingSourceAndQuarantine(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sg-revoke-doomed',
        revokedSourceRef: `memory:${doomedMem}`,
        reason: 'Quarantine slug forever',
      });

      // Register healthy 'shared-model-slug' under ownerAgent
      await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sg-reg-shared-v1',
        checkpointId: ckptClean1.checkpointId,
        capabilitySlug: 'shared-model-slug',
        capabilityTitle: 'Shared Model Slug v1',
        versionLabel: 'v1.0.0',
        artifactRef: 'artifact://distill/shared-v1.safetensors',
        reason: 'Initial Model registration',
      });

      let deniesBefore = await countDeniedAudits(pool, seeded.companyId);

      // 1. Existing non-Model ('Skill') slug -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'sg-collide-skill',
          checkpointId: ckptClean2.checkpointId,
          capabilitySlug: 'existing-skill-slug',
          capabilityTitle: 'Hijack Skill Slug',
          versionLabel: 'v1.0.0',
          artifactRef: 'artifact://distill/hijack-skill.safetensors',
          reason: 'Should not overwrite Skill slug',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 2. Existing quarantined Model slug -> FORBIDDEN + DENY audit (cannot un-quarantine!)
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'sg-unquarantine-slug',
          checkpointId: ckptClean2.checkpointId,
          capabilitySlug: 'quarantined-model-slug',
          capabilityTitle: 'Clean Model Into Quarantined Slug',
          versionLabel: 'v2.0.0',
          artifactRef: 'artifact://distill/clean-v2.safetensors',
          reason: 'Should not un-quarantine Model slug',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 3. Existing Model slug owned by another principal -> FORBIDDEN + DENY audit
      await expectOpcErrorCode(
        approveAndRegisterDistilledModel(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'sg-hijack-other-owner',
          checkpointId: ckptOther.checkpointId,
          capabilitySlug: 'shared-model-slug',
          capabilityTitle: 'Hijack Other Owner Slug',
          versionLabel: 'v2.0.0',
          artifactRef: 'artifact://distill/other-owner.safetensors',
          reason: 'Should not hijack other owner slug',
        }),
        'FORBIDDEN',
      );
      expect(await countDeniedAudits(pool, seeded.companyId)).toBe(++deniesBefore);

      // 4. Same owner on non-quarantined Model slug cleanly publishes v2
      const upgraded = await approveAndRegisterDistilledModel(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'sg-upgrade-same-owner-ok',
        checkpointId: ckptClean2.checkpointId,
        capabilitySlug: 'shared-model-slug',
        capabilityTitle: 'Shared Model Slug v2',
        versionLabel: 'v2.0.0',
        artifactRef: 'artifact://distill/shared-v2.safetensors',
        reason: 'Clean same-owner Model upgrade',
      });
      expect(upgraded.result.checkpoint.status).toBe('REGISTERED_MODEL');
    });
  });

  it('writes zero opc.command_receipt rows during QueryAuthorizedView listTrainingDatasets, listDistillationJobs, and listDistillationCheckpoints calls', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Query Zero Receipt Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-query-zero-receipt',
      });
      const bus = new CommandBus(pool);
      const embedder = new DeterministicEmbeddingProvider();

      const ownerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-qzr-owner',
        kind: 'agent',
        name: 'Research Agent',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
      });
      const evaluatorSvc = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-qzr-eval',
        kind: 'service',
        name: 'Evaluator Service',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
      });

      const memId = await seedPromotedMemory(bus, embedder, {
        companyId: seeded.companyId,
        proposerId: ownerAgent.result.principalId,
        reviewerId: evaluatorSvc.result.principalId,
        promoterId: seeded.founderPrincipalId,
        keyPrefix: 'qzr-mem',
        title: 'Clean Fact',
        contentText: 'Invariant rule',
        sourceRef: 'doc:qzr-v1',
      });
      const futureExpiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const ds = await registerTrainingDataset(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'qzr-ds',
        name: 'qzr-train',
        split: 'TRAIN',
        rightsRef: 'rights:qzr',
        providerTosAllowsDistillation: true,
        piiCleared: true,
        residencyRegion: 'LOCAL_ONLY',
        sourceRefs: [`memory:${memId}`],
        expiresAtIso: futureExpiry,
      });
      const job = await createDistillationJob(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'qzr-job',
        datasetId: ds.result.datasetId,
        teacherModelRef: 'teacher:v1',
        studentBaseRef: 'student:7b',
        baselineComparisonRef: 'skill:base',
        researchBudgetCapMicroUsd: microUsd(1_000_000n),
        ownerPrincipalId: ownerAgent.result.principalId,
        evaluatorPrincipalId: evaluatorSvc.result.principalId,
      });
      await submitDistillationCheckpoint(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        idempotencyKey: 'qzr-ckpt',
        jobId: job.result.jobId,
        artifactDigest: sha256Hex('qzr-weights'),
        actualCostMicroUsd: microUsd(250_000n),
      });

      const receiptsBefore = await countCommandReceipts(pool, seeded.companyId);

      const dsList1 = await listTrainingDatasets(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(dsList1.result).toHaveLength(1);
      expect(dsList1.replayed).toBe(false);

      const dsList2 = await listTrainingDatasets(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        status: 'VERIFIED',
        split: 'TRAIN',
      });
      expect(dsList2.result).toHaveLength(1);

      const jobsList1 = await listDistillationJobs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(jobsList1.result).toHaveLength(1);

      const jobsList2 = await listDistillationJobs(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: evaluatorSvc.result.principalId,
        datasetId: ds.result.datasetId,
        status: 'COMPLETED',
      });
      expect(jobsList2.result).toHaveLength(1);

      const ckptsList1 = await listDistillationCheckpoints(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
      });
      expect(ckptsList1.result).toHaveLength(1);

      const ckptsList2 = await listDistillationCheckpoints(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: ownerAgent.result.principalId,
        jobId: job.result.jobId,
        datasetId: ds.result.datasetId,
        status: 'EVALUATING',
      });
      expect(ckptsList2.result).toHaveLength(1);

      const receiptsAfter = await countCommandReceipts(pool, seeded.companyId);
      expect(receiptsAfter).toBe(receiptsBefore);
    });
  });
});
