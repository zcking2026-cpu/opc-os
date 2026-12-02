import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assignExperimentSamples,
  completeExperiment,
  createExperiment,
  evaluateExperimentReport,
  executeExperimentAssignment,
  getExperiment,
  listExperiments,
  publishCapability,
  quarantineOrRevokeCapability,
  recordCapabilityEvaluation,
  recordExecutionExperience,
  recordExperimentOutcome,
  registerCapabilityVersion,
  registerExperimentVariant,
  retrieveExecutionExperiences,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  HOLDOUT_NEWS_BATCH_V1,
} from '../../packages/gateway/src/index.js';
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
  manifestId,
  microUsd,
  orgId,
  taskId,
  type CompanyId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');

const DEFAULT_QUOTA = {
  maxAgents: 10,
  maxRequests: 10,
  maxQueued: 20,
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

async function seedManifestAndTask(
  pool: TestPool,
  params: {
    readonly companyId: CompanyId;
    readonly orgId: ReturnType<typeof orgId>;
    readonly principalId: PrincipalId;
    readonly reviewerId: PrincipalId;
    readonly approverId: PrincipalId;
  },
) {
  const bpId = randomUUID();
  const mId = manifestId(randomUUID());
  const tId = taskId(randomUUID());

  await pool.query(
    `INSERT INTO opc.agent_blueprint_version (
       company_id, id, blueprint_key, version_num, home_org_id, role_ref, mission_ref,
       state, author_principal_id, reviewer_principal_id
     ) VALUES (
       $1, $2, 'bp.news-worker', 1, $3, 'role:news-worker', 'mission:dedup',
       'APPROVED', $4, $5
     )`,
    [params.companyId, bpId, params.orgId, params.principalId, params.reviewerId],
  );

  await pool.query(
    `INSERT INTO opc.agent_manifest_version (
       company_id, id, blueprint_version_id, manifest_key, version_num, content_hash,
       state, author_principal_id, compiler_principal_id, evaluator_principal_id, release_approver_principal_id
     ) VALUES (
       $1, $2, $3, 'manifest.news-worker', 1, $4,
       'ACTIVE', $5, $5, $6, $7
     )`,
    [
      params.companyId,
      mId,
      bpId,
      sha256Hex('manifest-news-worker-v1'),
      params.principalId,
      params.reviewerId,
      params.approverId,
    ],
  );

  await pool.query(
    `INSERT INTO opc.task (
       company_id, id, org_id, created_by_principal_id, owner_principal_id, title, status
     ) VALUES ($1, $2, $3, $4, $4, 'Deduplicate daily news batch', 'ACTIVE')`,
    [params.companyId, tId, params.orgId, params.principalId],
  );

  return { manifestId: mId, taskId: tId };
}

async function registerAndActivateCapability(
  bus: CommandBus,
  params: {
    readonly companyId: CompanyId;
    readonly producerId: PrincipalId;
    readonly reviewerId: PrincipalId;
    readonly approverId: PrincipalId;
    readonly slug: string;
    readonly kind: 'Tool' | 'Skill';
    readonly keyPrefix: string;
  },
) {
  const reg = await registerCapabilityVersion(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.producerId,
    idempotencyKey: `${params.keyPrefix}-reg`,
    slug: params.slug,
    kind: params.kind,
    description: `Test ${params.kind} ${params.slug}`,
    contentHash: sha256Hex(`${params.slug}-v1`),
    spec: { executable: true },
    worstCaseCostMicroUsd: microUsd(10_000n),
  });

  await recordCapabilityEvaluation(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.reviewerId,
    idempotencyKey: `${params.keyPrefix}-eval`,
    capabilityVersionId: reg.result.version.versionId,
    datasetRef: 'holdout:news-v1',
    datasetHash: sha256Hex('holdout-news-v1'),
    rubricHash: sha256Hex('rubric-news-v1'),
    verdict: 'PASS',
    profileMetrics: {
      sampleSize: 6,
      observedPasses: 6,
      unknownCount: 0,
      p95LatencyMs: 65,
      avgCostMicroUsd: microUsd(1_500n),
    },
  });

  const pub = await publishCapability(bus, {
    companyId: params.companyId,
    actorPrincipalId: params.approverId,
    idempotencyKey: `${params.keyPrefix}-pub`,
    capabilityId: reg.result.capability.capabilityId,
    capabilityVersionId: reg.result.version.versionId,
    targetStatus: 'ACTIVE',
    reason: 'Approved for production',
  });

  return pub.result;
}

describe('M3 Task 6: Execution RAG (Live Capability Filter) & Namespace-Isolated A/B/C Experiment Engine', () => {
  it('stores SUCCESS and sanitized FAILURE execution experiences, enforces secret stripping & ACL, and immediately filters out quarantined/revoked capabilities (AC-M14, FT-17)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Execution RAG Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-erag-1',
      });
      const bus = new CommandBus(pool);
      const embedderV1 = new DeterministicEmbeddingProvider({ indexVersion: 'det-v1-64d' });
      const embedderV2 = new DeterministicEmbeddingProvider({ indexVersion: 'det-v2-64d' });

      const engOrg = orgId(randomUUID());
      const finOrg = orgId(randomUUID());
      await pool.query(
        `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
         VALUES ($1, $2, $3, 'Engineering'), ($1, $4, $3, 'Finance')`,
        [seeded.companyId, engOrg, seeded.rootOrgId, finOrg],
      );

      const engAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-erag-eng-agent',
        orgId: engOrg,
        kind: 'agent',
        name: 'Eng Worker Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const engPeer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-erag-eng-peer',
        orgId: engOrg,
        kind: 'agent',
        name: 'Eng Peer Agent',
        permissions: ['org.request.route', 'view.query'],
      });
      const finUnauth = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-erag-fin-unauth',
        orgId: finOrg,
        kind: 'agent',
        name: 'Finance Unauth Agent',
        permissions: ['view.query'],
      });
      const scopedReader = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-erag-scoped',
        orgId: finOrg,
        kind: 'human',
        name: 'Scoped Auditor',
        permissions: ['view.query'],
      });
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        targetPrincipalId: scopedReader.result.principalId,
        permission: 'memory.read',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        idempotencyKey: 'grant-erag-scoped',
      });
      const qaReviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-erag-qa',
        orgId: engOrg,
        kind: 'human',
        name: 'QA Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const { manifestId: workerManifestId, taskId: workerTaskId } = await seedManifestAndTask(pool, {
        companyId: seeded.companyId,
        orgId: engOrg,
        principalId: engAgent.result.principalId,
        reviewerId: qaReviewer.result.principalId,
        approverId: seeded.founderPrincipalId,
      });

      const activeTool = await registerAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerId: engAgent.result.principalId,
        reviewerId: qaReviewer.result.principalId,
        approverId: seeded.founderPrincipalId,
        slug: 'tool.news-deduper',
        kind: 'Tool',
        keyPrefix: 'erag-tool',
      });
      const otherTool = await registerAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerId: engAgent.result.principalId,
        reviewerId: qaReviewer.result.principalId,
        approverId: seeded.founderPrincipalId,
        slug: 'tool.other-helper',
        kind: 'Tool',
        keyPrefix: 'erag-other',
      });

      // Validation errors
      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          idempotencyKey: 'erag-bad-ver-only',
          capabilityVersionId: activeTool.version.versionId,
          scopeRef: 'org:eng',
          purpose: 'news_dedup',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Missing capabilityId',
          costMicroUsd: microUsd(1_000n),
          durationMs: 50,
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          idempotencyKey: 'erag-bad-mismatched-ver',
          capabilityId: activeTool.capability.capabilityId,
          capabilityVersionId: otherTool.version.versionId,
          scopeRef: 'org:eng',
          purpose: 'news_dedup',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Mismatched version',
          costMicroUsd: microUsd(1_000n),
          durationMs: 50,
        }),
        'VALIDATION_ERROR',
      );

      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          idempotencyKey: 'erag-bad-neg-cost',
          scopeRef: 'org:eng',
          purpose: 'news_dedup',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Negative cost',
          costMicroUsd: microUsd(-1n),
          durationMs: 50,
        }),
        'VALIDATION_ERROR',
      );

      // Non-privileged agent cannot tag experience under Finance org
      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          idempotencyKey: 'erag-cross-org-forbid',
          orgId: finOrg,
          scopeRef: 'org:fin',
          purpose: 'news_dedup',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Cross-org spoof attempt',
          costMicroUsd: microUsd(100n),
          durationMs: 10,
        }),
        'FORBIDDEN',
      );

      // Cross-tenant capability fails NOT_FOUND_OR_FORBIDDEN
      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other ERAG Tenant',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-erag-other',
      });
      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          idempotencyKey: 'erag-cross-tenant-cap',
          capabilityId: activeTool.capability.capabilityId,
          scopeRef: 'company:shared',
          purpose: 'news_dedup',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Cross-tenant capability leak attempt',
          costMicroUsd: microUsd(100n),
          durationMs: 10,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Record SUCCESS experience pinned to activeTool with secret-like keys & prototype keys to verify stripping
      const rawPayloadWithSecrets = JSON.parse(
        JSON.stringify({
          datasetId: 'HOLDOUT_NEWS_BATCH_V1',
          dedupedCount: 6,
          patternKey: 'news_dedup:org:eng',
          page: 1,
          pageSize: 20,
          SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
          HTTP_PROXY: 'http://proxy:8080',
          PGUSER: 'postgres_admin',
          authHeader: 'Bearer header-val',
          masterKey: 'mk-top-secret',
          apiKey: 'sk-live-super-secret-value',
          bearerToken: 'tok-abc-999',
          nested: {
            dbPassword: 'pg-password-xyz',
            dsn: 'postgres://user:pass@host/db',
            safeMetric: 'exact-sha256-match',
            diagnosticNote:
              'Failed connecting to postgres://user:pass@db/opc with Bearer tok_123, opc_tok_deadbeef1234, and PGPASSWORD=secret',
            __proto__: { polluted: true },
            constructor: 'evilCtor',
            prototype: 'evilProto',
          },
          steps: [
            {
              step: 'normalize',
              clientSecret: 'secret-value-in-array',
              authorization: 'Bearer raw-jwt',
              cookie: 'sid=secret',
              hmacSignature: 'hmac-123',
              pemKey: 'BEGIN PRIVATE KEY',
              passphrase: 'secret-passphrase',
              pgpass: 'localhost:5432:db:user:pw',
              private_key: 'priv-key',
              credentialId: 'cred-123',
              ok: true,
            },
          ],
        }),
      ) as Record<string, unknown>;

      const successRec = await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-rec-success-1',
        taskId: workerTaskId,
        capabilityId: activeTool.capability.capabilityId,
        capabilityVersionId: activeTool.version.versionId,
        manifestId: workerManifestId,
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText:
          'Deterministic news deduplication tool reduced token inference cost by 90% (redacted check: postgres://user:pass@db/opc Bearer tok_123 opc_tok_deadbeef1234 PGPASSWORD=secret)',
        sanitizedPayload: rawPayloadWithSecrets,
        costMicroUsd: microUsd(1_500n),
        durationMs: 62,
      });

      expect(successRec.result.outcomeKind).toBe('SUCCESS');
      expect(successRec.result.advisoryOnly).toBe(true);
      expect(successRec.result.isFailureWarning).toBe(false);
      expect(successRec.result.summaryText).not.toContain('postgres://user:pass@db/opc');
      expect(successRec.result.summaryText).not.toContain('tok_123');
      expect(successRec.result.summaryText).not.toContain('opc_tok_deadbeef1234');
      expect(successRec.result.summaryText).not.toContain('PGPASSWORD=secret');
      expect(successRec.result.summaryText).toContain('[REDACTED]');

      const persistedPayloadStr = JSON.stringify(successRec.result.sanitizedPayload);
      for (const secretSubstr of [
        '/tmp/ssh-agent.sock',
        'http://proxy:8080',
        'postgres_admin',
        'header-val',
        'mk-top-secret',
        'sk-live-super-secret-value',
        'tok-abc-999',
        'pg-password-xyz',
        'postgres://user:pass',
        'tok_123',
        'opc_tok_deadbeef1234',
        'PGPASSWORD=secret',
        'secret-value-in-array',
        'Bearer raw-jwt',
        'sid=secret',
        'hmac-123',
        'BEGIN PRIVATE KEY',
        'secret-passphrase',
        'localhost:5432',
        'priv-key',
        'cred-123',
        'evilCtor',
        'evilProto',
      ]) {
        expect(persistedPayloadStr).not.toContain(secretSubstr);
      }
      expect(successRec.result.sanitizedPayload).toEqual({
        datasetId: 'HOLDOUT_NEWS_BATCH_V1',
        dedupedCount: 6,
        patternKey: 'news_dedup:org:eng',
        page: 1,
        pageSize: 20,
        nested: {
          safeMetric: 'exact-sha256-match',
          diagnosticNote:
            'Failed connecting to [REDACTED] with [REDACTED], [REDACTED], and [REDACTED]',
        },
        steps: [{ step: 'normalize', ok: true }],
      });
      expect(Object.hasOwn(successRec.result.sanitizedPayload['nested'] as object, '__proto__')).toBe(
        false,
      );

      // Cyclic sanitizedPayload must fail closed with VALIDATION_ERROR
      const cyclicPayload: Record<string, unknown> = { ok: true };
      cyclicPayload['self'] = cyclicPayload;
      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: engAgent.result.principalId,
          idempotencyKey: 'erag-cyclic-payload',
          scopeRef: 'org:eng',
          purpose: 'news_dedup',
          rightsRef: 'rights:internal',
          outcomeKind: 'FAILURE',
          summaryText: 'Cyclic payload test',
          sanitizedPayload: cyclicPayload,
          costMicroUsd: microUsd(10n),
          durationMs: 5,
        }),
        'VALIDATION_ERROR',
      );

      // orgId: undefined vs orgId: null MUST produce distinct command digests (IDEMPOTENCY_CONFLICT)
      await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'erag-org-idem-split',
        scopeRef: 'private:founder',
        purpose: 'audit',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'Org undefined baseline experience',
        costMicroUsd: microUsd(50n),
        durationMs: 5,
      });
      await expectOpcErrorCode(
        recordExecutionExperience(bus, embedderV1, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'erag-org-idem-split',
          orgId: null,
          scopeRef: 'private:founder',
          purpose: 'audit',
          rightsRef: 'rights:internal',
          outcomeKind: 'SUCCESS',
          summaryText: 'Org undefined baseline experience',
          costMicroUsd: microUsd(50n),
          durationMs: 5,
        }),
        'IDEMPOTENCY_CONFLICT',
      );
      expect(Object.hasOwn(successRec.result.sanitizedPayload['nested'] as object, '__proto__')).toBe(
        false,
      );

      // Record FAILURE experience pinned to activeTool (anti-survivorship bias!)
      const failureRec = await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-rec-failure-1',
        capabilityId: activeTool.capability.capabilityId,
        capabilityVersionId: activeTool.version.versionId,
        manifestId: workerManifestId,
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        rightsRef: 'rights:internal',
        outcomeKind: 'FAILURE',
        summaryText: '新闻去重超时告警：news deduplication failed on malformed UTF-8 headline',
        sanitizedPayload: {
          errorCode: 'INPUT_PARSE_ERROR',
          token: 'secret-must-strip',
          retryable: false,
        },
        costMicroUsd: microUsd(2_400n),
        durationMs: 410,
      });
      expect(failureRec.result.outcomeKind).toBe('FAILURE');
      expect(failureRec.result.isFailureWarning).toBe(true);
      expect(JSON.stringify(failureRec.result.sanitizedPayload)).not.toContain('secret-must-strip');

      // Record an unpinned general prior (capabilityId = null) in org:eng AND a v2-index experience
      const generalRec = await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-rec-general-1',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'General news deduplication prompt baseline cost 12000 microUSD',
        sanitizedPayload: { mode: 'llm_baseline' },
        costMicroUsd: microUsd(12_000n),
        durationMs: 1150,
      });

      const v2IndexRec = await recordExecutionExperience(bus, embedderV2, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-rec-v2-1',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'V2 index news deduplication benchmark note',
        costMicroUsd: microUsd(900n),
        durationMs: 40,
      });

      // Retrieve BOTH SUCCESS and FAILURE priors for authorized engPeer (and verify BigInt costMicroUsd!)
      const retrievedEng = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: 'news deduplication cost',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        limit: 10,
      });
      const hitIds = retrievedEng.result.hits.map((h) => h.experienceId);
      expect(hitIds).toContain(successRec.result.experienceId);
      expect(hitIds).toContain(failureRec.result.experienceId);
      expect(hitIds).toContain(generalRec.result.experienceId);

      const successHit = retrievedEng.result.hits.find(
        (h) => h.experienceId === successRec.result.experienceId,
      )!;
      expect(successHit.advisoryOnly).toBe(true);
      expect(successHit.outcomeKind).toBe('SUCCESS');
      expect(successHit.isFailureWarning).toBe(false);
      expect(typeof successHit.costMicroUsd).toBe('bigint');
      expect(successHit.costMicroUsd).toBe(microUsd(1_500n));
      expect(successHit.durationMs).toBe(62);
      expect(successHit.capabilityId).toBe(activeTool.capability.capabilityId);
      expect(successHit.capabilityVersionId).toBe(activeTool.version.versionId);
      expect(successHit.manifestId).toBe(workerManifestId);
      expect(BigInt(successHit.rrfScoreNum)).toBeGreaterThan(0n);
      expect(BigInt(successHit.rrfScoreDen)).toBeGreaterThan(0n);

      const failureHit = retrievedEng.result.hits.find(
        (h) => h.experienceId === failureRec.result.experienceId,
      )!;
      expect(failureHit.advisoryOnly).toBe(true);
      expect(failureHit.outcomeKind).toBe('FAILURE');
      expect(failureHit.isFailureWarning).toBe(true);
      expect(failureHit.costMicroUsd).toBe(microUsd(2_400n));

      // Bilingual ZH retrieval
      const zhRetrieved = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: scopedReader.result.principalId,
        queryText: '新闻去重',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
      });
      expect(zhRetrieved.result.hits.map((h) => h.experienceId)).toContain(
        failureRec.result.experienceId,
      );

      // Redacted secret literals must NOT be lexically searchable in FTS either
      const secretSearch = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: 'tok_123 opc_tok_deadbeef1234 PGPASSWORD',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
      });
      expect(secretSearch.result.hits.every((h) => h.lexicalRank === null)).toBe(true);
      expect(successHit.summaryText).not.toContain('tok_123');
      expect(successHit.summaryText).not.toContain('opc_tok_deadbeef1234');
      expect(successHit.summaryText).not.toContain('PGPASSWORD=secret');

      // Mismatched embedding_index_version excluded from dense ranking (denseRank === null)
      const v2HitInV1 = retrievedEng.result.hits.find(
        (h) => h.experienceId === v2IndexRec.result.experienceId,
      );
      expect(v2HitInV1).toBeDefined();
      expect(v2HitInV1?.denseRank).toBeNull();
      expect(v2HitInV1?.denseDistance).toBeNull();

      // Unauthorized principal in Finance sees ZERO results
      const unauthRetrieved = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: finUnauth.result.principalId,
        queryText: 'news deduplication',
        limit: 10,
      });
      expect(unauthRetrieved.result.hits).toEqual([]);

      // Safe punctuation-only query works without TSQuery syntax failure
      const punctRetrieved = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: '!!! --- ___',
        limit: 10,
      });
      expect(punctRetrieved.result.hits.every((h) => h.lexicalRank === null)).toBe(true);

      // AC-M14: Quarantine/revoke the capability -> experiences referencing it vanish IMMEDIATELY!
      await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'erag-quarantine-tool',
        capabilityId: activeTool.capability.capabilityId,
        action: 'QUARANTINE',
        reason: 'Regression detected in tool.news-deduper',
      });

      const afterQuarantine = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: 'news deduplication cost',
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        limit: 10,
      });
      const afterIds = afterQuarantine.result.hits.map((h) => h.experienceId);
      expect(afterIds).not.toContain(successRec.result.experienceId);
      expect(afterIds).not.toContain(failureRec.result.experienceId);
      // Unpinned general prior remains visible
      expect(afterIds).toContain(generalRec.result.experienceId);

      // Privileged non-agent actor (founder) CAN tag an experience under another org
      const crossOrgPrivileged = await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'erag-priv-cross-org',
        orgId: finOrg,
        scopeRef: 'org:fin',
        purpose: 'audit',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'Privileged founder logged finance audit experience',
        costMicroUsd: microUsd(500n),
        durationMs: 25,
      });
      expect(crossOrgPrivileged.result.orgId).toBe(finOrg);

      // Version-pinned filtering: deprecating v1 of otherTool hides v1 experiences while v2 experiences stay visible
      const otherV1Exp = await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-other-v1',
        capabilityId: otherTool.capability.capabilityId,
        capabilityVersionId: otherTool.version.versionId,
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'Pinned v1 news deduplication helper prior',
        costMicroUsd: microUsd(800n),
        durationMs: 30,
      });

      const otherV2Reg = await registerCapabilityVersion(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-other-v2-reg',
        slug: 'tool.other-helper',
        kind: 'Tool',
        contentHash: sha256Hex('tool.other-helper-v2'),
        spec: { executable: true },
        worstCaseCostMicroUsd: microUsd(8_000n),
      });
      await recordCapabilityEvaluation(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: qaReviewer.result.principalId,
        idempotencyKey: 'erag-other-v2-eval',
        capabilityVersionId: otherV2Reg.result.version.versionId,
        datasetRef: 'holdout:news-v1',
        datasetHash: sha256Hex('holdout-news-v1'),
        rubricHash: sha256Hex('rubric-news-v1'),
        verdict: 'PASS',
      });
      await publishCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'erag-other-v2-pub',
        capabilityId: otherTool.capability.capabilityId,
        capabilityVersionId: otherV2Reg.result.version.versionId,
        targetStatus: 'ACTIVE',
        reason: 'Upgrade to v2',
      });

      const otherV2Exp = await recordExecutionExperience(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engAgent.result.principalId,
        idempotencyKey: 'erag-other-v2',
        capabilityId: otherTool.capability.capabilityId,
        capabilityVersionId: otherV2Reg.result.version.versionId,
        scopeRef: 'org:eng',
        purpose: 'news_dedup',
        rightsRef: 'rights:internal',
        outcomeKind: 'SUCCESS',
        summaryText: 'Pinned v2 news deduplication helper prior',
        costMicroUsd: microUsd(600n),
        durationMs: 22,
      });

      // Quarantine v1 explicitly while v2 remains ACTIVE on head
      await quarantineOrRevokeCapability(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'erag-other-quarantine-v1',
        capabilityId: otherTool.capability.capabilityId,
        versionId: otherTool.version.versionId,
        action: 'QUARANTINE',
        reason: 'Quarantine v1 only',
      });

      const afterV1Quarantine = await retrieveExecutionExperiences(bus, embedderV1, {
        companyId: seeded.companyId,
        actorPrincipalId: engPeer.result.principalId,
        queryText: 'news deduplication helper prior',
        capabilityId: otherTool.capability.capabilityId,
        limit: 10,
      });
      const versionFilteredIds = afterV1Quarantine.result.hits.map((h) => h.experienceId);
      expect(versionFilteredIds).not.toContain(otherV1Exp.result.experienceId);
      expect(versionFilteredIds).toContain(otherV2Exp.result.experienceId);
    });
  });

  it('enforces experiment protocol integrity: role gating, single BASELINE, unique namespace, freeze immutability, namespace isolation DENY audit, and UNKNOWN retention (PROD-08, ADV-08)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Experiment Protocol Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-exp-proto-1',
      });
      const bus = new CommandBus(pool);

      const agent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-exp-agent',
        kind: 'agent',
        name: 'Experiment Runner Agent',
        permissions: ['org.request.route', 'capability.publish', 'view.query'],
      });
      const humanApprover = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-exp-human',
        kind: 'human',
        name: 'Experiment Owner',
        permissions: ['capability.publish', 'view.query'],
      });

      const protoHash = sha256Hex('protocol-v1');
      const holdoutHash = HOLDOUT_NEWS_BATCH_V1.expectedContentSha256;
      const rubricHash = sha256Hex('rubric-v1');

      // Agents cannot call createExperiment (PublishCapability)
      await expectOpcErrorCode(
        createExperiment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'exp-agent-create',
          name: 'Agent Blocked Exp',
          protocolHash: protoHash,
          datasetRef: 'HOLDOUT_NEWS_BATCH_V1',
          holdoutHash,
          rubricHash,
          maxAllowedRegressionBps: 0,
          amortizationRuns: 10,
        }),
        'FORBIDDEN',
      );

      // Invalid experiment params rejected
      await expectOpcErrorCode(
        createExperiment(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'exp-bad-bps',
          name: 'Bad Regression',
          protocolHash: protoHash,
          datasetRef: 'HOLDOUT_NEWS_BATCH_V1',
          holdoutHash,
          rubricHash,
          maxAllowedRegressionBps: 10_001,
          amortizationRuns: 10,
        }),
        'VALIDATION_ERROR',
      );

      const exp = await createExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'exp-create-1',
        name: 'Protocol Integrity Exp',
        protocolHash: protoHash,
        datasetRef: 'HOLDOUT_NEWS_BATCH_V1',
        holdoutHash,
        rubricHash,
        maxAllowedRegressionBps: 0,
        amortizationRuns: 10,
      });
      expect(exp.result.status).toBe('DRAFT');

      // evaluateExperimentReport MUST reject DRAFT experiments with VALIDATION_ERROR
      await expectOpcErrorCode(
        evaluateExperimentReport(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          experimentId: exp.result.experimentId,
        }),
        'VALIDATION_ERROR',
      );

      // Cannot assign samples before BASELINE exists
      await expectOpcErrorCode(
        assignExperimentSamples(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'exp-assign-no-base',
          experimentId: exp.result.experimentId,
          sampleKeys: ['news-001'],
        }),
        'VALIDATION_ERROR',
      );

      // Register Arm A (BASELINE)
      const armA = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'var-a',
        experimentId: exp.result.experimentId,
        armCode: 'A',
        role: 'BASELINE',
        namespaceKey: 'ns:proto:arm-a',
      });

      // Duplicate BASELINE -> CONFLICT_CAS
      await expectOpcErrorCode(
        registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'var-a-dup-base',
          experimentId: exp.result.experimentId,
          armCode: 'A2',
          role: 'BASELINE',
          namespaceKey: 'ns:proto:arm-a2',
        }),
        'CONFLICT_CAS',
      );

      // Duplicate armCode -> CONFLICT_CAS
      await expectOpcErrorCode(
        registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'var-dup-code',
          experimentId: exp.result.experimentId,
          armCode: 'A',
          role: 'VARIANT',
          namespaceKey: 'ns:proto:arm-a-dup',
        }),
        'CONFLICT_CAS',
      );

      // Duplicate namespaceKey -> CONFLICT_CAS
      await expectOpcErrorCode(
        registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'var-dup-ns',
          experimentId: exp.result.experimentId,
          armCode: 'C',
          role: 'VARIANT',
          namespaceKey: 'ns:proto:arm-a',
        }),
        'CONFLICT_CAS',
      );

      // Agent cannot register variant or assign samples
      await expectOpcErrorCode(
        registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'var-agent-forbid',
          experimentId: exp.result.experimentId,
          armCode: 'C',
          role: 'VARIANT',
          namespaceKey: 'ns:proto:arm-c',
        }),
        'FORBIDDEN',
      );

      // Register Arm C (VARIANT)
      const armC = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'var-c',
        experimentId: exp.result.experimentId,
        armCode: 'C',
        role: 'VARIANT',
        namespaceKey: 'ns:proto:arm-c',
        rdCostMicroUsd: microUsd(50_000n),
        maintenanceCostMicroUsd: microUsd(10_000n),
      });

      // Duplicate/empty sampleKeys rejected
      await expectOpcErrorCode(
        assignExperimentSamples(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'assign-empty',
          experimentId: exp.result.experimentId,
          sampleKeys: [],
        }),
        'VALIDATION_ERROR',
      );
      await expectOpcErrorCode(
        assignExperimentSamples(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'assign-dup',
          experimentId: exp.result.experimentId,
          sampleKeys: ['news-001', 'news-001'],
        }),
        'VALIDATION_ERROR',
      );

      // Assign frozen sample set -> transitions DRAFT -> FROZEN -> RUNNING
      const assigned = await assignExperimentSamples(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'assign-ok',
        experimentId: exp.result.experimentId,
        sampleKeys: ['news-001', 'news-002'],
      });
      expect(assigned.result.experiment.status).toBe('RUNNING');
      expect(assigned.result.assignments).toHaveLength(4);

      // Cannot register new variants or re-assign samples once frozen/running
      await expectOpcErrorCode(
        registerExperimentVariant(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'var-after-freeze',
          experimentId: exp.result.experimentId,
          armCode: 'D',
          role: 'VARIANT',
          namespaceKey: 'ns:proto:arm-d',
        }),
        'INVALID_STATE_TRANSITION',
      );
      await expectOpcErrorCode(
        assignExperimentSamples(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: humanApprover.result.principalId,
          idempotencyKey: 'assign-after-freeze',
          experimentId: exp.result.experimentId,
          sampleKeys: ['news-003'],
        }),
        'INVALID_STATE_TRANSITION',
      );

      // Immutable experiment_assignment cannot be deleted in SQL
      const armAAssignments = assigned.result.assignments.filter(
        (a) => a.variantId === armA.result.variantId,
      );
      const armCAssignments = assigned.result.assignments.filter(
        (a) => a.variantId === armC.result.variantId,
      );
      await expect(
        pool.query('DELETE FROM opc.experiment_assignment WHERE id = $1', [
          armAAssignments[0]!.assignmentId,
        ]),
      ).rejects.toThrow(/immutable fact cannot be modified or deleted/);

      // Cross-namespace outcome write -> FORBIDDEN + durable DENY audit!
      const armCExec0 = await executeExperimentAssignment(
        bus,
        {
          armRunner: {
            executeArm: async () => ({
              outputBytes: 'arm-c-sample-0',
              toolSandboxMicroUsd: microUsd(500n),
              durationMs: 40,
            }),
          },
          outputEvaluator: {
            evaluateOutput: ({ outputBytes }) =>
              String(outputBytes) === 'arm-c-sample-0' ? 'PASS' : 'FAIL',
          },
        },
        {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'exec-c-0',
          experimentId: exp.result.experimentId,
          assignmentId: armCAssignments[0]!.assignmentId,
        },
      );
      const beforeDenies = await countDeniedAudits(pool, seeded.companyId);
      await expectOpcErrorCode(
        recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'out-cross-ns',
          experimentId: exp.result.experimentId,
          variantId: armC.result.variantId,
          assignmentId: armCAssignments[0]!.assignmentId,
          executionId: armCExec0.result.executionId,
          namespaceKey: 'ns:proto:arm-a',
          verdict: 'PASS',
          directInferenceMicroUsd: microUsd(0n),
          durationMs: 25,
        }),
        'FORBIDDEN',
      );
      const afterDenies = await countDeniedAudits(pool, seeded.companyId);
      expect(afterDenies).toBe(beforeDenies + 1);

      // Cross-variant assignmentId -> NOT_FOUND_OR_FORBIDDEN
      await expectOpcErrorCode(
        recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'out-cross-var-assign',
          experimentId: exp.result.experimentId,
          variantId: armC.result.variantId,
          assignmentId: armAAssignments[0]!.assignmentId,
          executionId: armCExec0.result.executionId,
          namespaceKey: 'ns:proto:arm-c',
          verdict: 'PASS',
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );

      // Record PASS for both baseline assignments, and ONLY 1 PASS for Arm C (leaving news-002 unrecorded!)
      for (const [idx, a] of armAAssignments.entries()) {
        const execA = await executeExperimentAssignment(
          bus,
          {
            armRunner: {
              executeArm: async () => ({
                outputBytes: `arm-a-sample-${idx}`,
                directInferenceMicroUsd: microUsd(10_000n),
                durationMs: 500,
              }),
            },
            outputEvaluator: {
              evaluateOutput: ({ outputBytes }) =>
                String(outputBytes) === `arm-a-sample-${idx}` ? 'PASS' : 'FAIL',
            },
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: agent.result.principalId,
            idempotencyKey: `exec-a-${idx}`,
            experimentId: exp.result.experimentId,
            assignmentId: a.assignmentId,
          },
        );
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: `out-a-${idx}`,
          experimentId: exp.result.experimentId,
          variantId: armA.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execA.result.executionId,
          namespaceKey: 'ns:proto:arm-a',
          verdict: 'PASS',
          directInferenceMicroUsd: microUsd(10_000n),
          durationMs: 500,
        });
      }
      await recordExperimentOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: agent.result.principalId,
        idempotencyKey: 'out-c-0',
        experimentId: exp.result.experimentId,
        variantId: armC.result.variantId,
        assignmentId: armCAssignments[0]!.assignmentId,
        executionId: armCExec0.result.executionId,
        namespaceKey: 'ns:proto:arm-c',
        verdict: 'PASS',
        toolSandboxMicroUsd: microUsd(500n),
        durationMs: 40,
      });

      // Missing/unrecorded assignment on Arm C MUST count as UNKNOWN in denominator (5000 bps), blocking promotion!
      const reportWithMissing = await evaluateExperimentReport(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        experimentId: exp.result.experimentId,
      });
      const armCSummaryMissing = reportWithMissing.result.arms.find((a) => a.armCode === 'C')!;
      expect(armCSummaryMissing.sampleCount).toBe(2);
      expect(armCSummaryMissing.verifiedPassCount).toBe(1);
      expect(armCSummaryMissing.unknownCount).toBe(1);
      expect(armCSummaryMissing.passRateBps).toBe(5_000n);
      const cmpMissing = reportWithMissing.result.comparisons.find((c) => c.armCode === 'C')!;
      expect(cmpMissing.nonInferiorityPassed).toBe(false);
      expect(cmpMissing.promoteEligible).toBe(false);

      // Complete experiment -> RUNNING -> COMPLETED; further outcome recording rejected
      const completed = await completeExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: humanApprover.result.principalId,
        idempotencyKey: 'exp-complete-1',
        experimentId: exp.result.experimentId,
        targetStatus: 'COMPLETED',
      });
      expect(completed.result.status).toBe('COMPLETED');

      await expectOpcErrorCode(
        recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'out-after-complete',
          experimentId: exp.result.experimentId,
          variantId: armC.result.variantId,
          assignmentId: armCAssignments[1]!.assignmentId,
          executionId: armCExec0.result.executionId,
          namespaceKey: 'ns:proto:arm-c',
          verdict: 'PASS',
        }),
        'INVALID_STATE_TRANSITION',
      );
    });
  });

  it('proves controlled A/B/C/Frozen-C exact BigInt full-cost economics on HOLDOUT_NEWS_BATCH_V1 canonical items (G20)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'ABC Economics Corp',
        capMicroUsd: microUsd(50_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-abc-1',
      });
      const bus = new CommandBus(pool);

      const runnerAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-abc-agent',
        kind: 'agent',
        name: 'Benchmark Runner',
        permissions: ['org.request.route', 'view.query'],
      });
      const reviewer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-abc-rev',
        kind: 'human',
        name: 'QA Reviewer',
        permissions: ['step.verify', 'view.query'],
      });

      const ragSkill = await registerAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerId: runnerAgent.result.principalId,
        reviewerId: reviewer.result.principalId,
        approverId: seeded.founderPrincipalId,
        slug: 'skill.news-rag-prior',
        kind: 'Skill',
        keyPrefix: 'abc-skill',
      });
      const promotedTool = await registerAndActivateCapability(bus, {
        companyId: seeded.companyId,
        producerId: runnerAgent.result.principalId,
        reviewerId: reviewer.result.principalId,
        approverId: seeded.founderPrincipalId,
        slug: 'tool.news-deduper-deterministic',
        kind: 'Tool',
        keyPrefix: 'abc-tool',
      });

      const exp = await createExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-exp-create',
        name: 'HOLDOUT_NEWS_BATCH_V1 A/B/C/Frozen-C Proof',
        protocolHash: sha256Hex('abc-protocol-v1'),
        datasetRef: HOLDOUT_NEWS_BATCH_V1.datasetId,
        holdoutHash: HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
        rubricHash: sha256Hex('jcs-sha256-rubric-v1'),
        maxAllowedRegressionBps: 0,
        amortizationRuns: 10,
      });

      const armA = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-var-a',
        experimentId: exp.result.experimentId,
        armCode: 'A_BASELINE',
        role: 'BASELINE',
        namespaceKey: 'ns:abc:arm-a',
      });
      const armB = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-var-b',
        experimentId: exp.result.experimentId,
        armCode: 'B_EXECUTION_RAG',
        role: 'VARIANT',
        namespaceKey: 'ns:abc:arm-b',
        capabilityId: ragSkill.capability.capabilityId,
        capabilityVersionId: ragSkill.version.versionId,
        rdCostMicroUsd: microUsd(0n),
        maintenanceCostMicroUsd: microUsd(5_000n),
      });
      const armC = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-var-c',
        experimentId: exp.result.experimentId,
        armCode: 'C_PROMOTED_TOOL',
        role: 'VARIANT',
        namespaceKey: 'ns:abc:arm-c',
        capabilityId: promotedTool.capability.capabilityId,
        capabilityVersionId: promotedTool.version.versionId,
        // Total R&D + maintenance across 10 runs -> for 6 samples:
        // amortizedRd = ceil(60_000 * 6 / 10) = 36_000n
        // amortizedMaintenance = ceil(20_000 * 6 / 10) = 12_000n
        rdCostMicroUsd: microUsd(60_000n),
        maintenanceCostMicroUsd: microUsd(20_000n),
      });
      const armFrozenC = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-var-frozenc',
        experimentId: exp.result.experimentId,
        armCode: 'FROZEN_C',
        role: 'VARIANT',
        namespaceKey: 'ns:abc:frozen-c',
      });
      const armRegressed = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-var-regressed',
        experimentId: exp.result.experimentId,
        armCode: 'C_REGRESSED',
        role: 'VARIANT',
        namespaceKey: 'ns:abc:arm-c-regressed',
        // Non-zero tiny R&D cost = 1n MUST NOT round down to 0n!
        rdCostMicroUsd: microUsd(1n),
        maintenanceCostMicroUsd: microUsd(0n),
      });

      const sampleKeys = HOLDOUT_NEWS_BATCH_V1.expectedCanonicalOutput.canonicalIds;
      expect(sampleKeys).toHaveLength(6);

      const assigned = await assignExperimentSamples(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-assign',
        experimentId: exp.result.experimentId,
        sampleKeys,
      });
      expect(assigned.result.assignments).toHaveLength(30);

      const byArmCode = new Map<string, (typeof assigned.result.assignments)[number][]>();
      for (const a of assigned.result.assignments) {
        const list = byArmCode.get(a.armCode) ?? [];
        list.push(a);
        byArmCode.set(a.armCode, list);
      }

      const runArmExec = async (params: {
        readonly key: string;
        readonly expId: typeof exp.result.experimentId;
        readonly assignmentId: string;
        readonly evaluatedVerdict?: 'PASS' | 'FAIL' | 'UNKNOWN';
        readonly directInferenceMicroUsd?: ReturnType<typeof microUsd>;
        readonly embeddingMicroUsd?: ReturnType<typeof microUsd>;
        readonly toolSandboxMicroUsd?: ReturnType<typeof microUsd>;
        readonly verificationMicroUsd?: ReturnType<typeof microUsd>;
        readonly durationMs: number;
      }) =>
        await executeExperimentAssignment(
          bus,
          {
            armRunner: {
              executeArm: async () => ({
                outputBytes: `abc:${params.key}`,
                ...(params.evaluatedVerdict === 'UNKNOWN' ? { timedOut: true } : {}),
                ...(params.directInferenceMicroUsd !== undefined
                  ? { directInferenceMicroUsd: params.directInferenceMicroUsd }
                  : {}),
                ...(params.embeddingMicroUsd !== undefined
                  ? { embeddingMicroUsd: params.embeddingMicroUsd }
                  : {}),
                ...(params.toolSandboxMicroUsd !== undefined
                  ? { toolSandboxMicroUsd: params.toolSandboxMicroUsd }
                  : {}),
                ...(params.verificationMicroUsd !== undefined
                  ? { verificationMicroUsd: params.verificationMicroUsd }
                  : {}),
                durationMs: params.durationMs,
              }),
            },
            outputEvaluator: {
              evaluateOutput: ({ timedOut, outputBytes }) => {
                if (timedOut) return 'UNKNOWN';
                if (params.evaluatedVerdict !== undefined) return params.evaluatedVerdict;
                return String(outputBytes) === `abc:${params.key}` ? 'PASS' : 'FAIL';
              },
            },
          },
          {
            companyId: seeded.companyId,
            actorPrincipalId: runnerAgent.result.principalId,
            idempotencyKey: `exec:${params.key}`,
            experimentId: params.expId,
            assignmentId: params.assignmentId,
          },
        );

      // Arm A (BASELINE): pure LLM -> 15_000n inference + 2_000n verify per sample = 102_000n total
      for (const [idx, a] of (byArmCode.get('A_BASELINE') ?? []).entries()) {
        const execA = await runArmExec({
          key: `abc-a-${idx}`,
          expId: exp.result.experimentId,
          assignmentId: a.assignmentId,
          directInferenceMicroUsd: microUsd(15_000n),
          verificationMicroUsd: microUsd(2_000n),
          durationMs: 1200,
        });
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: `abc-out-a-${idx}`,
          experimentId: exp.result.experimentId,
          variantId: armA.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execA.result.executionId,
          namespaceKey: 'ns:abc:arm-a',
          verdict: 'PASS',
          outputSha256: execA.result.outputSha256,
          directInferenceMicroUsd: microUsd(15_000n),
          verificationMicroUsd: microUsd(2_000n),
          durationMs: 1200,
          humanMinutes: 0,
        });
      }

      // Arm B (Execution RAG): 8_000n inference + 1_000n embedding + 2_000n verify per sample = 66_000n + 3_000n maintenance = 69_000n
      for (const [idx, a] of (byArmCode.get('B_EXECUTION_RAG') ?? []).entries()) {
        const execB = await runArmExec({
          key: `abc-b-${idx}`,
          expId: exp.result.experimentId,
          assignmentId: a.assignmentId,
          directInferenceMicroUsd: microUsd(8_000n),
          embeddingMicroUsd: microUsd(1_000n),
          verificationMicroUsd: microUsd(2_000n),
          durationMs: 700,
        });
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: `abc-out-b-${idx}`,
          experimentId: exp.result.experimentId,
          variantId: armB.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execB.result.executionId,
          namespaceKey: 'ns:abc:arm-b',
          verdict: 'PASS',
          outputSha256: execB.result.outputSha256,
          directInferenceMicroUsd: microUsd(8_000n),
          embeddingMicroUsd: microUsd(1_000n),
          verificationMicroUsd: microUsd(2_000n),
          durationMs: 700,
          humanMinutes: 0,
        });
      }

      // Arm C (Promoted deterministic MCP Tool): 0n inference, 1_500n sandbox + 1_500n verify per sample = 18_000n + 36_000n R&D + 12_000n maint = 66_000n total
      for (const [idx, a] of (byArmCode.get('C_PROMOTED_TOOL') ?? []).entries()) {
        const execC = await runArmExec({
          key: `abc-c-${idx}`,
          expId: exp.result.experimentId,
          assignmentId: a.assignmentId,
          directInferenceMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(1_500n),
          verificationMicroUsd: microUsd(1_500n),
          durationMs: 65,
        });
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: `abc-out-c-${idx}`,
          experimentId: exp.result.experimentId,
          variantId: armC.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execC.result.executionId,
          namespaceKey: 'ns:abc:arm-c',
          verdict: 'PASS',
          outputSha256: execC.result.outputSha256,
          directInferenceMicroUsd: microUsd(0n),
          toolSandboxMicroUsd: microUsd(1_500n),
          verificationMicroUsd: microUsd(1_500n),
          durationMs: 65,
          humanMinutes: 0,
        });
      }

      // Arm Frozen-C: isolated control matching baseline cost (zero learned-tool leakage!)
      for (const [idx, a] of (byArmCode.get('FROZEN_C') ?? []).entries()) {
        const execFc = await runArmExec({
          key: `abc-fc-${idx}`,
          expId: exp.result.experimentId,
          assignmentId: a.assignmentId,
          directInferenceMicroUsd: microUsd(15_000n),
          verificationMicroUsd: microUsd(2_000n),
          durationMs: 1180,
        });
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: `abc-out-fc-${idx}`,
          experimentId: exp.result.experimentId,
          variantId: armFrozenC.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execFc.result.executionId,
          namespaceKey: 'ns:abc:frozen-c',
          verdict: 'PASS',
          outputSha256: execFc.result.outputSha256,
          directInferenceMicroUsd: microUsd(15_000n),
          verificationMicroUsd: microUsd(2_000n),
          durationMs: 1180,
          humanMinutes: 0,
        });
      }

      // Arm C-Regressed: ultra cheap but sample 5 is UNKNOWN (and test outcome revision append on sample 0)
      const regressedAssignments = byArmCode.get('C_REGRESSED') ?? [];
      for (const [idx, a] of regressedAssignments.entries()) {
        const expectedVerdict = idx === 5 ? 'UNKNOWN' : idx === 0 ? 'FAIL' : 'PASS';
        const execReg = await runArmExec({
          key: `abc-reg-${idx}`,
          expId: exp.result.experimentId,
          assignmentId: a.assignmentId,
          evaluatedVerdict: expectedVerdict,
          toolSandboxMicroUsd: microUsd(500n),
          verificationMicroUsd: microUsd(500n),
          durationMs: 30,
        });
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: `abc-out-reg-${idx}`,
          experimentId: exp.result.experimentId,
          variantId: armRegressed.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execReg.result.executionId,
          namespaceKey: 'ns:abc:arm-c-regressed',
          verdict: expectedVerdict,
          toolSandboxMicroUsd: microUsd(500n),
          verificationMicroUsd: microUsd(500n),
          durationMs: 30,
          humanMinutes: 1,
        });
      }
      // Re-execute sample 0 with PASS and append revision 2 (switching FAIL -> PASS) while sample 5 stays UNKNOWN
      const regExec0Rev2 = await runArmExec({
        key: 'abc-reg-0-rev2',
        expId: exp.result.experimentId,
        assignmentId: regressedAssignments[0]!.assignmentId,
        evaluatedVerdict: 'PASS',
        toolSandboxMicroUsd: microUsd(500n),
        verificationMicroUsd: microUsd(500n),
        durationMs: 30,
      });
      await recordExperimentOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: runnerAgent.result.principalId,
        idempotencyKey: 'abc-out-reg-0-rev2',
        experimentId: exp.result.experimentId,
        variantId: armRegressed.result.variantId,
        assignmentId: regressedAssignments[0]!.assignmentId,
        executionId: regExec0Rev2.result.executionId,
        namespaceKey: 'ns:abc:arm-c-regressed',
        verdict: 'PASS',
        toolSandboxMicroUsd: microUsd(500n),
        verificationMicroUsd: microUsd(500n),
        durationMs: 30,
        humanMinutes: 0,
      });

      await completeExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-complete',
        experimentId: exp.result.experimentId,
        targetStatus: 'COMPLETED',
      });

      const report = await evaluateExperimentReport(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        experimentId: exp.result.experimentId,
      });

      expect(report.result.baseline.armCode).toBe('A_BASELINE');
      expect(report.result.baseline.totalFullCostMicroUsd).toBe(microUsd(102_000n));
      expect(report.result.baseline.passRateBps).toBe(10_000n);
      expect(report.result.baseline.unitVerifiedValueCostMicroUsd).toBe(microUsd(17_000n));

      const armCSummary = report.result.arms.find((a) => a.armCode === 'C_PROMOTED_TOOL')!;
      expect(armCSummary.directInferenceMicroUsd).toBe(microUsd(0n));
      expect(armCSummary.toolSandboxMicroUsd).toBe(microUsd(9_000n));
      expect(armCSummary.verificationMicroUsd).toBe(microUsd(9_000n));
      expect(armCSummary.amortizedRdMicroUsd).toBe(microUsd(36_000n));
      expect(armCSummary.amortizedMaintenanceMicroUsd).toBe(microUsd(12_000n));
      expect(armCSummary.totalFullCostMicroUsd).toBe(microUsd(66_000n));
      expect(armCSummary.passRateBps).toBe(10_000n);
      expect(armCSummary.unitVerifiedValueCostMicroUsd).toBe(microUsd(11_000n));

      const armCCmp = report.result.comparisons.find((c) => c.armCode === 'C_PROMOTED_TOOL')!;
      expect(armCCmp.netSavingsMicroUsd).toBe(microUsd(36_000n));
      expect(armCCmp.netSavingsMicroUsd).toBeGreaterThan(0n);
      expect(armCCmp.latencyDeltaMs).toBe(1135);
      expect(armCCmp.nonInferiorityPassed).toBe(true);
      expect(armCCmp.promoteEligible).toBe(true);

      const frozenCCmp = report.result.comparisons.find((c) => c.armCode === 'FROZEN_C')!;
      expect(frozenCCmp.netSavingsMicroUsd).toBe(microUsd(0n));
      expect(frozenCCmp.nonInferiorityPassed).toBe(true);
      expect(frozenCCmp.promoteEligible).toBe(false);

      const regressedSummary = report.result.arms.find((a) => a.armCode === 'C_REGRESSED')!;
      expect(regressedSummary.verifiedPassCount).toBe(5);
      expect(regressedSummary.failedCount).toBe(0);
      expect(regressedSummary.unknownCount).toBe(1);
      expect(regressedSummary.passRateBps).toBe(8_333n);
      // Conservative ceiling amortization never rounds non-zero R&D cost down to 0n
      expect(regressedSummary.amortizedRdMicroUsd).toBe(microUsd(1n));

      const regressedCmp = report.result.comparisons.find((c) => c.armCode === 'C_REGRESSED')!;
      expect(regressedCmp.nonInferiorityPassed).toBe(false);
      expect(regressedCmp.promoteEligible).toBe(false);

      // Verify listExperiments and getExperiment views + cross-tenant isolation
      const listed = await listExperiments(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        status: 'COMPLETED',
      });
      expect(listed.result).toHaveLength(1);
      expect(listed.result[0]!.experimentId).toBe(exp.result.experimentId);
      expect(listed.result[0]!.variantCount).toBe(5);
      expect(listed.result[0]!.assignmentCount).toBe(30);
      expect(listed.result[0]!.latestOutcomeCount).toBe(30);

      const detail = await getExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        experimentId: exp.result.experimentId,
      });
      expect(detail.result.experiment.status).toBe('COMPLETED');
      expect(detail.result.variants).toHaveLength(5);
      expect(detail.result.totalAssignments).toBe(30);
      expect(detail.result.totalLatestOutcomes).toBe(30);
      expect(detail.result.variants.every((v) => v.missingOutcomeCount === 0)).toBe(true);

      // Post-freeze ABORTED experiment MUST force promoteEligible: false even when cheaper & 100% PASS
      const expToAbort = await createExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-exp-abort-create',
        name: 'Post-Freeze Aborted Experiment',
        protocolHash: sha256Hex('abc-abort-proto'),
        datasetRef: 'HOLDOUT_NEWS_BATCH_V1',
        holdoutHash: HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
        rubricHash: sha256Hex('rubric-abort'),
      });
      const abortBase = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-abort-var-a',
        experimentId: expToAbort.result.experimentId,
        armCode: 'A_BASE',
        role: 'BASELINE',
        namespaceKey: 'ns:abort:a',
      });
      const abortVar = await registerExperimentVariant(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-abort-var-c',
        experimentId: expToAbort.result.experimentId,
        armCode: 'C_CHEAP',
        role: 'VARIANT',
        namespaceKey: 'ns:abort:c',
      });
      const abortAssigned = await assignExperimentSamples(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-abort-assign',
        experimentId: expToAbort.result.experimentId,
        sampleKeys: ['news-001', 'news-002'],
      });
      const abortBaseAssigns = abortAssigned.result.assignments.filter(
        (a) => a.variantId === abortBase.result.variantId,
      );
      const abortVarAssigns = abortAssigned.result.assignments.filter(
        (a) => a.variantId === abortVar.result.variantId,
      );
      for (const [idx, a] of abortBaseAssigns.entries()) {
        const execAbBase = await runArmExec({
          key: `abc-abort-a-${idx}`,
          expId: expToAbort.result.experimentId,
          assignmentId: a.assignmentId,
          directInferenceMicroUsd: microUsd(10_000n),
          durationMs: 500,
        });
        await recordExperimentOutcome(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: runnerAgent.result.principalId,
          idempotencyKey: `abc-abort-out-a-${idx}`,
          experimentId: expToAbort.result.experimentId,
          variantId: abortBase.result.variantId,
          assignmentId: a.assignmentId,
          executionId: execAbBase.result.executionId,
          namespaceKey: 'ns:abort:a',
          verdict: 'PASS',
          directInferenceMicroUsd: microUsd(10_000n),
          durationMs: 500,
        });
      }
      // Record only 1 of 2 for C_CHEAP initially to test missingOutcomeCount on getExperiment, then record the 2nd
      const execAbC0 = await runArmExec({
        key: 'abc-abort-c-0',
        expId: expToAbort.result.experimentId,
        assignmentId: abortVarAssigns[0]!.assignmentId,
        toolSandboxMicroUsd: microUsd(100n),
        durationMs: 20,
      });
      await recordExperimentOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: runnerAgent.result.principalId,
        idempotencyKey: 'abc-abort-out-c-0',
        experimentId: expToAbort.result.experimentId,
        variantId: abortVar.result.variantId,
        assignmentId: abortVarAssigns[0]!.assignmentId,
        executionId: execAbC0.result.executionId,
        namespaceKey: 'ns:abort:c',
        verdict: 'PASS',
        toolSandboxMicroUsd: microUsd(100n),
        durationMs: 20,
      });
      const detailMid = await getExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        experimentId: expToAbort.result.experimentId,
      });
      const midVarDetail = detailMid.result.variants.find(
        (v) => v.variantId === abortVar.result.variantId,
      )!;
      expect(midVarDetail.assignmentCount).toBe(2);
      expect(midVarDetail.latestOutcomeCount).toBe(1);
      expect(midVarDetail.missingOutcomeCount).toBe(1);

      const execAbC1 = await runArmExec({
        key: 'abc-abort-c-1',
        expId: expToAbort.result.experimentId,
        assignmentId: abortVarAssigns[1]!.assignmentId,
        toolSandboxMicroUsd: microUsd(100n),
        durationMs: 20,
      });
      await recordExperimentOutcome(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: runnerAgent.result.principalId,
        idempotencyKey: 'abc-abort-out-c-1',
        experimentId: expToAbort.result.experimentId,
        variantId: abortVar.result.variantId,
        assignmentId: abortVarAssigns[1]!.assignmentId,
        executionId: execAbC1.result.executionId,
        namespaceKey: 'ns:abort:c',
        verdict: 'PASS',
        toolSandboxMicroUsd: microUsd(100n),
        durationMs: 20,
      });
      const aborted = await completeExperiment(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'abc-exp-abort-exec',
        experimentId: expToAbort.result.experimentId,
        targetStatus: 'ABORTED',
        reason: 'Aborted post-freeze',
      });
      expect(aborted.result.status).toBe('ABORTED');

      const abortedReport = await evaluateExperimentReport(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        experimentId: expToAbort.result.experimentId,
      });
      expect(abortedReport.result.aborted).toBe(true);
      expect(abortedReport.result.comparisons[0]!.netSavingsMicroUsd).toBe(microUsd(19_800n));
      expect(abortedReport.result.comparisons[0]!.nonInferiorityPassed).toBe(true);
      expect(abortedReport.result.comparisons[0]!.promoteEligible).toBe(false);
      expect(abortedReport.result.economics.comparisons[0]!.promoteEligible).toBe(false);

      const abortedList = await listExperiments(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        status: 'ABORTED',
      });
      expect(abortedList.result.map((e) => e.experimentId)).toEqual([
        expToAbort.result.experimentId,
      ]);

      const otherCompany = await bootstrapCompany(pool, {
        companyName: 'Other Exp Tenant',
        capMicroUsd: microUsd(1_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-abc-other',
      });
      await expectOpcErrorCode(
        getExperiment(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          experimentId: exp.result.experimentId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
      await expectOpcErrorCode(
        evaluateExperimentReport(bus, {
          companyId: otherCompany.companyId,
          actorPrincipalId: otherCompany.founderPrincipalId,
          experimentId: exp.result.experimentId,
        }),
        'NOT_FOUND_OR_FORBIDDEN',
      );
    });
  });
});
