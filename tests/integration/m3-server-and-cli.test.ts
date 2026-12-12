import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../apps/cli/src/cli.js';
import { createOpcServer } from '../../apps/server/src/app.js';
import { serializeJsonSafe } from '../../apps/server/src/http-utils.js';
import {
  computeEmptyCapabilityBaselineHash,
  createExperiment,
  proposeMemory,
  registerCapabilityVersion,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  HOLDOUT_NEWS_BATCH_V1,
  LocalArtifactStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
} from '../../packages/gateway/src/index.js';
import {
  CommandBus,
  bootstrapCompany,
  createPrincipal,
  withIsolatedTestDb,
} from '../../packages/kernel/src/index.js';
import { installInitialOrgBlueprint } from '../../packages/org/src/index.js';
import { microUsd, type CompanyId } from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const execFileAsync = promisify(execFile);
const REPO_MIGRATIONS_DIR = resolve(process.cwd(), 'migrations');
const CONSOLE_DIR = resolve(process.cwd(), 'apps/console');
const CONSOLE_VITE_BIN = resolve(CONSOLE_DIR, 'node_modules/vite/bin/vite.js');

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

async function listManagedContainersByPrefix(prefix: string): Promise<string> {
  const { stdout } = await execFileAsync('docker', [
    'ps',
    '-a',
    '--filter',
    'label=opc.managed=true',
    '--filter',
    `name=${prefix}`,
    '--format',
    '{{.ID}} {{.Names}} {{.Status}}',
  ]);
  return stdout.trim();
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

describe('M3 Task 7: Control Plane M3 API, opc CLI & Founder Console v0.3', () => {
  let tempConsoleDistDir = '';

  beforeAll(async () => {
    tempConsoleDistDir = await mkdtemp(join(tmpdir(), 'opc-m3-console-dist-'));
    execFileSync(
      process.execPath,
      [CONSOLE_VITE_BIN, 'build', '--outDir', tempConsoleDistDir, '--emptyOutDir'],
      { cwd: CONSOLE_DIR, stdio: 'pipe' },
    );
  });

  afterAll(async () => {
    if (tempConsoleDistDir.length > 0) {
      await rm(tempConsoleDistDir, { recursive: true, force: true });
    }
  });

  it('enforces Bearer auth (401), strict UUID/Zod/MicroUsd validation (400), unconfigured R&D runtime guard (400), and cross-tenant isolation (404)', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const companyA = await bootstrapCompany(pool, {
        companyName: 'M3 Auth Tenant A',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 8, maxQueued: 16, maxWaitMs: 5_000 },
        idempotencyKey: 'm3-http-boot-a',
      });
      const companyB = await bootstrapCompany(pool, {
        companyName: 'M3 Auth Tenant B',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: { maxAgents: 8, maxRequests: 8, maxQueued: 16, maxWaitMs: 5_000 },
        idempotencyKey: 'm3-http-boot-b',
      });

      const emb = new DeterministicEmbeddingProvider();
      const memB = await proposeMemory(bus, emb, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm3-auth-mem-b',
        scopeRef: 'company:shared',
        factKey: 'secret.b',
        purpose: 'ops',
        rightsRef: 'internal',
        kind: 'semantic',
        epistemicType: 'Fact',
        title: 'Tenant B Confidential Fact',
        contentText: 'Tenant B secret configuration detail.',
        sourceRef: 'source://b/secret',
      });
      const capB = await registerCapabilityVersion(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm3-auth-cap-b',
        slug: 'b.secret.tool',
        kind: 'Tool',
        description: 'Tenant B Tool',
        contentHash: sha256Hex('b-tool-v1'),
        spec: { executable: true },
        worstCaseCostMicroUsd: microUsd(5_000n),
      });
      const expB = await createExperiment(bus, {
        companyId: companyB.companyId,
        actorPrincipalId: companyB.founderPrincipalId,
        idempotencyKey: 'm3-auth-exp-b',
        name: 'Tenant B Exp',
        protocolHash: sha256Hex('proto-b'),
        datasetRef: 'holdout:b',
        holdoutHash: sha256Hex('holdout-b'),
        rubricHash: sha256Hex('rubric-b'),
      });

      // Server created WITHOUT codingRuntime / sandboxRunner / artifactStore
      const app = createOpcServer({
        pool,
        bus,
        experimentArmRunner: {
          executeArm: async (req) => {
            if (req.armCode === 'A') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                directInferenceMicroUsd: microUsd(200_000n),
                durationMs: 2500,
              };
            }
            if (req.armCode === 'C') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                toolSandboxMicroUsd: microUsd(2_000n),
                durationMs: 40,
              };
            }
            return {
              outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
              timedOut: req.sampleKey === 'batch-2',
              toolSandboxMicroUsd: microUsd(1_000n),
              durationMs: 30,
            };
          },
        },
        experimentOutputEvaluator: {
          evaluateOutput: ({ armCode, sampleKey, outputBytes, timedOut }) => {
            if (timedOut) return 'UNKNOWN';
            return String(outputBytes) === `http-exp:${armCode}:${sampleKey}` ? 'PASS' : 'FAIL';
          },
        },
      });
      try {
        // 1. Missing or invalid Bearer token -> 401 UNAUTHORIZED
        const unauthChecks: Array<{
          method: 'GET' | 'POST';
          url: string;
          payload?: Record<string, unknown>;
        }> = [
          { method: 'GET', url: '/api/memory' },
          { method: 'GET', url: '/api/memory/conflicts' },
          { method: 'POST', url: '/api/memory/propose', payload: {} },
          { method: 'POST', url: '/api/memory/rag', payload: { queryText: 'test' } },
          { method: 'GET', url: '/api/capabilities' },
          { method: 'POST', url: '/api/capabilities/versions', payload: {} },
          { method: 'GET', url: '/api/evolution/proposals' },
          { method: 'POST', url: '/api/evolution/proposals', payload: {} },
          { method: 'POST', url: '/api/execution-rag/query', payload: { queryText: 'test' } },
          { method: 'GET', url: '/api/experiments' },
        ];
        for (const req of unauthChecks) {
          const res = await app.inject({
            method: req.method,
            url: req.url,
            ...(req.payload !== undefined ? { payload: req.payload } : {}),
          });
          expect(res.statusCode, `${req.method} ${req.url} without auth`).toBe(401);
          expect(res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
        }

        const badBearerRes = await app.inject({
          method: 'GET',
          url: '/api/memory',
          headers: { authorization: 'Bearer opc_tok_nonexistent_token' },
        });
        expect(badBearerRes.statusCode).toBe(401);

        const founderTokenA = companyA.founderToken!;

        // 2. Malformed UUID params -> 400 VALIDATION_ERROR
        for (const [method, url, payload] of [
          ['POST', '/api/memory/not-a-uuid/verify', { verdict: 'PASS', idempotencyKey: 'bad-1' }],
          ['GET', '/api/capabilities/not-a-uuid/resolve', undefined],
          ['GET', '/api/evolution/proposals/not-a-uuid', undefined],
          ['GET', '/api/experiments/not-a-uuid/report', undefined],
        ] as const) {
          const res = await app.inject({
            method,
            url,
            headers: { authorization: `Bearer ${founderTokenA}` },
            ...(payload !== undefined ? { payload } : {}),
          });
          expect(res.statusCode, `${method} ${url}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // 3. Reject float & negative MicroUsd inputs strictly -> 400 VALIDATION_ERROR
        for (const badMicroUsd of [12.34, '12.34', -5, '-5', '100usd']) {
          const res = await app.inject({
            method: 'POST',
            url: '/api/capabilities/versions',
            headers: { authorization: `Bearer ${founderTokenA}` },
            payload: {
              slug: 'bad.cost.tool',
              kind: 'Tool',
              contentHash: sha256Hex('bad-cost'),
              worstCaseCostMicroUsd: badMicroUsd,
              idempotencyKey: `bad-cost-${String(badMicroUsd)}`,
            },
          });
          expect(res.statusCode, `badMicroUsd=${String(badMicroUsd)}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        // Missing idempotencyKey on mutating M3 route -> 400 VALIDATION_ERROR
        const missingIdemRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            scopeRef: 'company:shared',
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Missing Idem',
            contentText: 'Should fail without idempotencyKey',
            sourceRef: 'source://missing-idem',
          },
        });
        expect(missingIdemRes.statusCode).toBe(400);
        expect(missingIdemRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // 4. Create valid proposal, then call /rd and /verify without R&D runtime configured -> clean 400 VALIDATION_ERROR
        const validPropRes = await app.inject({
          method: 'POST',
          url: '/api/evolution/proposals',
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            title: 'Unwired R&D probe',
            targetCapabilitySlug: 'tools.unwired',
            baselineHash: computeEmptyCapabilityBaselineHash('tools.unwired'),
            touchedPaths: ['tools/news_deduper/dedupe_news.py'],
            costCapMicroUsd: '100000',
            idempotencyKey: 'unwired-prop-1',
          },
        });
        expect(validPropRes.statusCode).toBe(201);
        const unwiredProp = validPropRes.json() as { proposalId: string };

        const unwiredRdRes = await app.inject({
          method: 'POST',
          url: `/api/evolution/proposals/${unwiredProp.proposalId}/rd`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            rdClientRequestKey: 'rd-unwired-1',
            idempotencyKey: 'rd-unwired-idem-1',
          },
        });
        expect(unwiredRdRes.statusCode).toBe(400);
        expect(unwiredRdRes.json()).toMatchObject({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Sandboxed R&D/verification runtime dependencies are not configured on this server',
          },
        });

        const unwiredVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/evolution/proposals/${unwiredProp.proposalId}/verify`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            idempotencyKey: 'verify-unwired-idem-1',
          },
        });
        expect(unwiredVerifyRes.statusCode).toBe(400);
        expect(unwiredVerifyRes.json()).toMatchObject({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Sandboxed R&D/verification runtime dependencies are not configured on this server',
          },
        });

        // 4b. Strict Zod validation: unknown fields (.strict()), invalid query limit, tampered /verify holdoutItems, unsafe /rd inputFiles/command/timeout, maxLineageNodes cap
        const extraBodyFieldRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            scopeRef: 'company:shared',
            purpose: 'ops',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Extra Field Probe',
            contentText: 'Should be rejected by .strict()',
            sourceRef: 'source://strict-check',
            unexpectedExtraField: true,
            idempotencyKey: 'strict-extra-body-1',
          },
        });
        expect(extraBodyFieldRes.statusCode).toBe(400);
        expect(extraBodyFieldRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        for (const badGetUrl of [
          '/api/memory?unknownQuery=1',
          '/api/memory/conflicts?unknownQuery=1',
          '/api/capabilities?unknownQuery=1',
          '/api/evolution/proposals?unknownQuery=1',
          '/api/experiments?unknownQuery=1',
          '/api/memory?limit=1e2',
          '/api/memory?limit=10.0',
          '/api/memory?limit=%2B10',
          '/api/memory?limit=0',
          '/api/memory?limit=1001',
          '/api/capabilities?limit=1e2',
          '/api/evolution/proposals?limit=501',
          '/api/experiments?limit=10.0',
          `/api/capabilities/${randomUUID()}/resolve?requireDispatchable=maybe`,
          `/api/capabilities/${randomUUID()}/resolve?pinnedVersionId=bad`,
          `/api/capabilities/${randomUUID()}/resolve?unknownParam=yes`,
        ]) {
          const res = await app.inject({
            method: 'GET',
            url: badGetUrl,
            headers: { authorization: `Bearer ${founderTokenA}` },
          });
          expect(res.statusCode, `GET ${badGetUrl}`).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        const customHoldoutVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/evolution/proposals/${unwiredProp.proposalId}/verify`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            holdoutItems: [],
            expectedContentSha256: sha256Hex('forged-holdout'),
            idempotencyKey: 'verify-forged-holdout-1',
          },
        });
        expect(customHoldoutVerifyRes.statusCode).toBe(400);
        expect(customHoldoutVerifyRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        const verifyDatasetOverrideRes = await app.inject({
          method: 'POST',
          url: `/api/evolution/proposals/${unwiredProp.proposalId}/verify`,
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            datasetId: 'CUSTOM_EASY_DATASET',
            idempotencyKey: 'verify-bad-dataset-1',
          },
        });
        expect(verifyDatasetOverrideRes.statusCode).toBe(400);
        expect(verifyDatasetOverrideRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        for (const [label, badRdPayload] of [
          [
            'reserved task.json inputFile',
            {
              rdClientRequestKey: 'rd-bad-taskjson',
              inputFiles: { 'task.json': '{"forged":true}' },
              idempotencyKey: 'rd-bad-1',
            },
          ],
          [
            'disallowed command executable',
            {
              rdClientRequestKey: 'rd-bad-cmd',
              command: ['bash', '-c', 'echo hi'],
              idempotencyKey: 'rd-bad-2',
            },
          ],
          [
            'excessive timeoutMs',
            {
              rdClientRequestKey: 'rd-bad-timeout',
              timeoutMs: 300_001,
              idempotencyKey: 'rd-bad-3',
            },
          ],
        ] as const) {
          const res = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${unwiredProp.proposalId}/rd`,
            headers: { authorization: `Bearer ${founderTokenA}` },
            payload: badRdPayload,
          });
          expect(res.statusCode, label).toBe(400);
          expect(res.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
        }

        const revokeTooManyNodesRes = await app.inject({
          method: 'POST',
          url: '/api/memory/revoke',
          headers: { authorization: `Bearer ${founderTokenA}` },
          payload: {
            sourceRef: 'source://capped',
            reason: 'Exceeds maxLineageNodes cap',
            maxLineageNodes: 5000,
            idempotencyKey: 'revoke-cap-exceeded-1',
          },
        });
        expect(revokeTooManyNodesRes.statusCode).toBe(400);
        expect(revokeTooManyNodesRes.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });

        // 4c. serializeJsonSafe protects against cycles, depth > 32 BigInts, shared DAG refs, and prototype keys
        const sharedLeaf = { cost: 42n };
        const cyclicObj: Record<string, unknown> = { ok: 123n, sharedA: sharedLeaf, sharedB: sharedLeaf };
        cyclicObj['self'] = cyclicObj;
        Object.defineProperty(cyclicObj, 'constructor', { enumerable: true, value: 'polluted' });
        const serializedCyclic = serializeJsonSafe(cyclicObj) as Record<string, unknown>;
        expect(serializedCyclic).toEqual({
          ok: '123',
          sharedA: { cost: '42' },
          sharedB: { cost: '42' },
          self: '[Circular]',
        });
        expect(Object.hasOwn(serializedCyclic, 'constructor')).toBe(false);

        let deepNode: unknown = 999n;
        for (let i = 0; i < 34; i += 1) {
          deepNode = { child: deepNode };
        }
        const deepSerialized = serializeJsonSafe(deepNode) as Record<string, unknown>;
        expect(JSON.stringify(deepSerialized)).toContain('[MaxDepth]');

        // 5. Cross-tenant access with Tenant A token + forged headers -> 404 NOT_FOUND_OR_FORBIDDEN
        const forgedHeaders = {
          authorization: `Bearer ${founderTokenA}`,
          'x-company-id': companyB.companyId,
          'x-principal-id': companyB.founderPrincipalId,
        };
        for (const [method, url, payload] of [
          [
            'POST',
            `/api/memory/${memB.result.memory.memoryId}/promote`,
            { idempotencyKey: 'cross-mem-promote' },
          ],
          [
            'GET',
            `/api/capabilities/${capB.result.capability.capabilityId}/resolve`,
            undefined,
          ],
          [
            'POST',
            `/api/capabilities/${capB.result.capability.capabilityId}/quarantine`,
            { action: 'QUARANTINE', reason: 'cross-probe', idempotencyKey: 'cross-cap-q' },
          ],
          ['GET', `/api/experiments/${expB.result.experimentId}`, undefined],
          ['GET', `/api/experiments/${expB.result.experimentId}/report`, undefined],
        ] as const) {
          const res = await app.inject({
            method,
            url,
            headers: forgedHeaders,
            ...(payload !== undefined ? { payload } : {}),
          });
          expect(res.statusCode, `cross-tenant ${method} ${url}`).toBe(404);
          expect(res.json()).toMatchObject({ error: { code: 'NOT_FOUND_OR_FORBIDDEN' } });
        }
      } finally {
        await app.close();
      }
    });
  });

  it('executes HTTP Memory propose -> verify (independent reviewer) -> promote -> bilingual EN+ZH RAG -> conflict resolve -> revoke -> RAG 0 hits', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const boot = await bootstrapCompany(pool, {
        companyName: 'M3 Memory HTTP Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm3-mem-boot',
      });
      const bp = await installInitialOrgBlueprint(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        idempotencyKey: 'm3-mem-bp',
      });
      const eng = bp.result.orgs.engineering;
      const media = bp.result.orgs.media;

      const author = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: eng.id,
        kind: 'agent',
        name: 'Eng-Author',
        permissions: ['org.request.route', 'step.verify', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-mem-author',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.audit.id,
        kind: 'human',
        name: 'Audit-Reviewer',
        permissions: ['step.verify', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-mem-reviewer',
      });
      const unauthorizedReader = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: media.id,
        kind: 'agent',
        name: 'Media-No-Access',
        permissions: ['view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-mem-unauth-reader',
      });

      const app = createOpcServer({
        pool,
        bus,
        experimentArmRunner: {
          executeArm: async (req) => {
            if (req.armCode === 'A') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                directInferenceMicroUsd: microUsd(200_000n),
                durationMs: 2500,
              };
            }
            if (req.armCode === 'C') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                toolSandboxMicroUsd: microUsd(2_000n),
                durationMs: 40,
              };
            }
            return {
              outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
              timedOut: req.sampleKey === 'batch-2',
              toolSandboxMicroUsd: microUsd(1_000n),
              durationMs: 30,
            };
          },
        },
        experimentOutputEvaluator: {
          evaluateOutput: ({ armCode, sampleKey, outputBytes, timedOut }) => {
            if (timedOut) return 'UNKNOWN';
            return String(outputBytes) === `http-exp:${armCode}:${sampleKey}` ? 'PASS' : 'FAIL';
          },
        },
      });
      try {
        const authorHeaders = { authorization: `Bearer ${author.result.apiToken!}` };
        const reviewerHeaders = { authorization: `Bearer ${reviewer.result.apiToken!}` };
        const founderHeaders = { authorization: `Bearer ${boot.founderToken!}` };
        const unauthReaderHeaders = {
          authorization: `Bearer ${unauthorizedReader.result.apiToken!}`,
        };

        // 1. Propose EN + ZH org-scoped memories (shared within Engineering org)
        const enPropRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: authorHeaders,
          payload: {
            orgId: eng.id,
            scopeRef: 'org:engineering',
            factKey: 'compiler.latency',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'RISC-V Vector Compiler Benchmark',
            contentText: 'RISC-V vector compiler reduces matrix kernel latency by 18 percent.',
            sourceRef: 'source://eng/riscv-bench',
            idempotencyKey: 'http-mem-en-1',
          },
        });
        expect(enPropRes.statusCode).toBe(201);
        const enProp = enPropRes.json() as { memory: { memoryId: string } };

        const zhPropRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: authorHeaders,
          payload: {
            orgId: eng.id,
            scopeRef: 'org:engineering',
            factKey: 'news.dedupe.policy',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'procedural',
            epistemicType: 'Fact',
            title: '新闻去重与预算审计策略',
            contentText: '新闻去重与预算审计策略可将每日批量处理成本降低90%以上。',
            sourceRef: 'source://eng/riscv-bench',
            idempotencyKey: 'http-mem-zh-1',
          },
        });
        expect(zhPropRes.statusCode).toBe(201);
        const zhProp = zhPropRes.json() as { memory: { memoryId: string } };

        // Self-verify blocked with 403 SEPARATION_OF_DUTIES_VIOLATION
        const selfVerifyRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${enProp.memory.memoryId}/verify`,
          headers: authorHeaders,
          payload: {
            verdict: 'PASS',
            evidenceRefs: ['self://no'],
            idempotencyKey: 'http-mem-self-verify',
          },
        });
        expect(selfVerifyRes.statusCode).toBe(403);
        expect(selfVerifyRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        // 2. Independent reviewer verifies both
        for (const [idx, memId] of [enProp.memory.memoryId, zhProp.memory.memoryId].entries()) {
          const verRes = await app.inject({
            method: 'POST',
            url: `/api/memory/${memId}/verify`,
            headers: reviewerHeaders,
            payload: {
              verdict: 'PASS',
              evidenceRefs: [`audit://mem-${idx}`],
              notes: 'Verified independently',
              idempotencyKey: `http-mem-ver-${idx}`,
            },
          });
          expect(verRes.statusCode).toBe(200);
          expect(verRes.json()).toMatchObject({ memory: { status: 'VERIFIED' } });
        }

        // Agent cannot promote memory (PublishCapability -> human|service only)
        const agentPromoteRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${enProp.memory.memoryId}/promote`,
          headers: authorHeaders,
          payload: { idempotencyKey: 'http-mem-agent-promote' },
        });
        expect(agentPromoteRes.statusCode).toBe(403);

        // 3. Founder promotes EN & ZH memories
        for (const [idx, memId] of [enProp.memory.memoryId, zhProp.memory.memoryId].entries()) {
          const promRes = await app.inject({
            method: 'POST',
            url: `/api/memory/${memId}/promote`,
            headers: founderHeaders,
            payload: { idempotencyKey: `http-mem-prom-${idx}` },
          });
          expect(promRes.statusCode).toBe(200);
          expect(promRes.json()).toMatchObject({ memory: { status: 'PROMOTED' } });
        }

        // Policy epistemicType cannot be promoted
        const policyPropRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: authorHeaders,
          payload: {
            orgId: eng.id,
            scopeRef: 'org:engineering',
            factKey: 'policy.test',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Policy',
            title: 'Attempted Policy',
            contentText: 'Should never promote via memory',
            sourceRef: 'source://eng/policy-attempt',
            idempotencyKey: 'http-mem-policy-prop',
          },
        });
        expect(policyPropRes.statusCode).toBe(201);
        const policyId = (policyPropRes.json() as { memory: { memoryId: string } }).memory.memoryId;
        await app.inject({
          method: 'POST',
          url: `/api/memory/${policyId}/verify`,
          headers: reviewerHeaders,
          payload: { verdict: 'PASS', idempotencyKey: 'http-mem-policy-ver' },
        });
        const policyPromRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${policyId}/promote`,
          headers: founderHeaders,
          payload: { idempotencyKey: 'http-mem-policy-prom' },
        });
        expect(policyPromRes.statusCode).toBe(403);

        // 4. Competing memory on same (scopeRef, factKey) -> OPEN conflict preserved & resolved
        const competePropRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: authorHeaders,
          payload: {
            orgId: eng.id,
            scopeRef: 'org:engineering',
            factKey: 'compiler.latency',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'RISC-V Compiler Competing Measurement',
            contentText: 'RISC-V vector compiler reduces matrix kernel latency by 12 percent.',
            sourceRef: 'source://eng/compete',
            idempotencyKey: 'http-mem-compete-prop',
          },
        });
        const competeId = (competePropRes.json() as { memory: { memoryId: string } }).memory.memoryId;
        await app.inject({
          method: 'POST',
          url: `/api/memory/${competeId}/verify`,
          headers: reviewerHeaders,
          payload: { verdict: 'PASS', idempotencyKey: 'http-mem-compete-ver' },
        });
        const competePromRes = await app.inject({
          method: 'POST',
          url: `/api/memory/${competeId}/promote`,
          headers: founderHeaders,
          payload: { idempotencyKey: 'http-mem-compete-prom' },
        });
        expect(competePromRes.statusCode).toBe(200);
        expect((competePromRes.json() as { conflictsDetected: unknown[] }).conflictsDetected).toHaveLength(1);

        const conflictsRes = await app.inject({
          method: 'GET',
          url: '/api/memory/conflicts?status=OPEN',
          headers: founderHeaders,
        });
        expect(conflictsRes.statusCode).toBe(200);
        const conflictsBody = conflictsRes.json() as {
          conflicts: Array<{ conflictId: string; status: string }>;
        };
        expect(conflictsBody.conflicts).toHaveLength(1);

        const resolveRes = await app.inject({
          method: 'POST',
          url: `/api/memory/conflicts/${conflictsBody.conflicts[0]!.conflictId}/resolve`,
          headers: founderHeaders,
          payload: {
            winningMemoryId: enProp.memory.memoryId,
            supersedeLosing: true,
            losingStatus: 'ARCHIVED',
            resolutionNote: '18% measurement confirmed on main benchmark',
            idempotencyKey: 'http-mem-conflict-res',
          },
        });
        expect(resolveRes.statusCode).toBe(200);
        expect(resolveRes.json()).toMatchObject({ conflict: { status: 'RESOLVED' } });

        // 5. List, bi-temporal query, and EN + ZH Hybrid RAG + ACL isolation
        const listRes = await app.inject({
          method: 'GET',
          url: '/api/memory?status=PROMOTED',
          headers: founderHeaders,
        });
        expect(listRes.statusCode).toBe(200);
        expect((listRes.json() as { memories: unknown[] }).memories.length).toBeGreaterThanOrEqual(2);

        const bitempRes = await app.inject({
          method: 'POST',
          url: '/api/memory/query',
          headers: founderHeaders,
          payload: { scopeRef: 'org:engineering' },
        });
        expect(bitempRes.statusCode).toBe(200);
        expect((bitempRes.json() as { memories: unknown[] }).memories.length).toBe(2);

        const ragEnRes = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers: authorHeaders,
          payload: { queryText: 'RISC-V vector compiler', limit: 5 },
        });
        expect(ragEnRes.statusCode).toBe(200);
        const ragEn = ragEnRes.json() as {
          hits: Array<{ memory: { memoryId: string }; rrfScore: number }>;
        };
        expect(ragEn.hits[0]?.memory.memoryId).toBe(enProp.memory.memoryId);
        expect(ragEn.hits[0]?.rrfScore).toBeGreaterThan(0);

        const ragZhRes = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers: authorHeaders,
          payload: { queryText: '新闻去重 预算审计', limit: 5 },
        });
        expect(ragZhRes.statusCode).toBe(200);
        const ragZh = ragZhRes.json() as {
          hits: Array<{ memory: { memoryId: string } }>;
        };
        expect(ragZh.hits[0]?.memory.memoryId).toBe(zhProp.memory.memoryId);

        // Unauthorized principal from Media org gets 0 hits (zero leakage!)
        const ragUnauthRes = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers: unauthReaderHeaders,
          payload: { queryText: 'RISC-V vector compiler 新闻去重', limit: 5 },
        });
        expect(ragUnauthRes.statusCode).toBe(200);
        expect((ragUnauthRes.json() as { hits: unknown[] }).hits).toEqual([]);

        // 6. Lineage edge + source revocation -> RAG returns 0 hits
        const derivedRes = await app.inject({
          method: 'POST',
          url: '/api/memory/propose',
          headers: authorHeaders,
          payload: {
            orgId: eng.id,
            scopeRef: 'org:engineering',
            factKey: 'derived.summary',
            purpose: 'rd_guidance',
            rightsRef: 'internal',
            kind: 'semantic',
            epistemicType: 'Fact',
            title: 'Derived RISC-V Summary',
            contentText: 'Derived summary of RISC-V vector compiler gains.',
            sourceRef: 'source://eng/derived-summary',
            idempotencyKey: 'http-mem-derived-prop',
          },
        });
        const derivedId = (derivedRes.json() as { memory: { memoryId: string } }).memory.memoryId;
        await app.inject({
          method: 'POST',
          url: `/api/memory/${derivedId}/verify`,
          headers: reviewerHeaders,
          payload: { verdict: 'PASS', idempotencyKey: 'http-mem-derived-ver' },
        });
        await app.inject({
          method: 'POST',
          url: `/api/memory/${derivedId}/promote`,
          headers: founderHeaders,
          payload: { idempotencyKey: 'http-mem-derived-prom' },
        });

        const lineageRes = await app.inject({
          method: 'POST',
          url: '/api/memory/lineage',
          headers: authorHeaders,
          payload: {
            sourceRef: `memory:${derivedId}`,
            targetRef: `memory:${enProp.memory.memoryId}`,
            relation: 'DERIVED_FROM',
            idempotencyKey: 'http-mem-lineage-1',
          },
        });
        expect(lineageRes.statusCode).toBe(201);

        const revokeRes = await app.inject({
          method: 'POST',
          url: '/api/memory/revoke',
          headers: founderHeaders,
          payload: {
            sourceRef: 'source://eng/riscv-bench',
            reason: 'upstream source retracted',
            idempotencyKey: 'http-mem-revoke-1',
          },
        });
        expect(revokeRes.statusCode).toBe(200);
        const revokeBody = revokeRes.json() as { invalidatedMemoryIds: string[] };
        expect(revokeBody.invalidatedMemoryIds).toContain(enProp.memory.memoryId);
        expect(revokeBody.invalidatedMemoryIds).toContain(zhProp.memory.memoryId);
        expect(revokeBody.invalidatedMemoryIds).toContain(derivedId);

        const postRevokeEnRag = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers: authorHeaders,
          payload: { queryText: 'RISC-V vector compiler', limit: 5 },
        });
        expect(postRevokeEnRag.statusCode).toBe(200);
        expect((postRevokeEnRag.json() as { hits: unknown[] }).hits).toEqual([]);

        const postRevokeZhRag = await app.inject({
          method: 'POST',
          url: '/api/memory/rag',
          headers: authorHeaders,
          payload: { queryText: '新闻去重', limit: 5 },
        });
        expect(postRevokeZhRag.statusCode).toBe(200);
        expect((postRevokeZhRag.json() as { hits: unknown[] }).hits).toEqual([]);
      } finally {
        await app.close();
      }
    });
  });

  it('executes HTTP Capability Registry register -> evaluate (independent reviewer) -> publish -> resolve -> quarantine -> resolve 404 & non-resurrection', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const boot = await bootstrapCompany(pool, {
        companyName: 'M3 Capability HTTP Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm3-cap-boot',
      });
      const bp = await installInitialOrgBlueprint(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        idempotencyKey: 'm3-cap-bp',
      });
      const producer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.engineering.id,
        kind: 'service',
        name: 'Cap-Producer',
        permissions: ['org.request.route', 'step.verify', 'capability.publish', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-cap-producer',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.audit.id,
        kind: 'human',
        name: 'Cap-Reviewer',
        permissions: ['step.verify', 'capability.publish', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-cap-reviewer',
      });

      const app = createOpcServer({
        pool,
        bus,
        experimentArmRunner: {
          executeArm: async (req) => {
            if (req.armCode === 'A') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                directInferenceMicroUsd: microUsd(200_000n),
                durationMs: 2500,
              };
            }
            if (req.armCode === 'C') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                toolSandboxMicroUsd: microUsd(2_000n),
                durationMs: 40,
              };
            }
            return {
              outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
              timedOut: req.sampleKey === 'batch-2',
              toolSandboxMicroUsd: microUsd(1_000n),
              durationMs: 30,
            };
          },
        },
        experimentOutputEvaluator: {
          evaluateOutput: ({ armCode, sampleKey, outputBytes, timedOut }) => {
            if (timedOut) return 'UNKNOWN';
            return String(outputBytes) === `http-exp:${armCode}:${sampleKey}` ? 'PASS' : 'FAIL';
          },
        },
      });
      try {
        const producerHeaders = { authorization: `Bearer ${producer.result.apiToken!}` };
        const reviewerHeaders = { authorization: `Bearer ${reviewer.result.apiToken!}` };
        const founderHeaders = { authorization: `Bearer ${boot.founderToken!}` };

        // Knowledge with executable=true rejected with 400 VALIDATION_ERROR
        const badKnowledgeRes = await app.inject({
          method: 'POST',
          url: '/api/capabilities/versions',
          headers: producerHeaders,
          payload: {
            slug: 'knowledge.bad',
            kind: 'Knowledge',
            contentHash: sha256Hex('bad-k'),
            spec: { executable: true },
            idempotencyKey: 'cap-bad-k',
          },
        });
        expect(badKnowledgeRes.statusCode).toBe(400);

        // Register valid Skill
        const regRes = await app.inject({
          method: 'POST',
          url: '/api/capabilities/versions',
          headers: producerHeaders,
          payload: {
            slug: 'skill.news_triage',
            kind: 'Skill',
            description: 'Triage news feeds deterministically',
            contentHash: sha256Hex('skill-v1'),
            spec: { executable: true, entry: 'triage.py' },
            worstCaseCostMicroUsd: '5000',
            idempotencyKey: 'cap-reg-1',
          },
        });
        expect(regRes.statusCode).toBe(201);
        const reg = regRes.json() as {
          capability: { capabilityId: string };
          version: { versionId: string };
        };

        // Self-evaluation rejected with 403 SEPARATION_OF_DUTIES_VIOLATION
        const selfEvalRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${reg.version.versionId}/evaluate`,
          headers: producerHeaders,
          payload: {
            datasetRef: 'holdout:news',
            datasetHash: sha256Hex('ds-1'),
            rubricHash: sha256Hex('rubric-1'),
            verdict: 'PASS',
            idempotencyKey: 'cap-self-eval',
          },
        });
        expect(selfEvalRes.statusCode).toBe(403);
        expect(selfEvalRes.json()).toMatchObject({
          error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
        });

        // Independent reviewer evaluation -> 201
        const evalRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${reg.version.versionId}/evaluate`,
          headers: reviewerHeaders,
          payload: {
            datasetRef: 'holdout:news',
            datasetHash: sha256Hex('ds-1'),
            rubricHash: sha256Hex('rubric-1'),
            verdict: 'PASS',
            evidenceRef: 'eval://news-1',
            profileMetrics: {
              sampleSize: 10,
              observedPasses: 10,
              unknownCount: 0,
              p95LatencyMs: 42,
              avgCostMicroUsd: '120',
            },
            idempotencyKey: 'cap-eval-1',
          },
        });
        expect(evalRes.statusCode).toBe(201);
        expect(evalRes.json()).toMatchObject({
          evaluation: { verdict: 'PASS' },
          profileMetric: { passRateBps: 10000, avgCostMicroUsd: '120' },
        });

        // Producer / Reviewer cannot publish (3-domain SoD -> 403)
        for (const [label, hdrs] of [
          ['producer', producerHeaders],
          ['reviewer', reviewerHeaders],
        ] as const) {
          const colludePub = await app.inject({
            method: 'POST',
            url: `/api/capabilities/${reg.capability.capabilityId}/publish`,
            headers: hdrs,
            payload: {
              capabilityVersionId: reg.version.versionId,
              targetStatus: 'ACTIVE',
              idempotencyKey: `cap-pub-collude-${label}`,
            },
          });
          expect(colludePub.statusCode, `publish collusion ${label}`).toBe(403);
          expect(colludePub.json()).toMatchObject({
            error: { code: 'SEPARATION_OF_DUTIES_VIOLATION' },
          });
        }

        // Independent Founder publishes ACTIVE -> 200
        const pubRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${reg.capability.capabilityId}/publish`,
          headers: founderHeaders,
          payload: {
            capabilityVersionId: reg.version.versionId,
            targetStatus: 'ACTIVE',
            reason: 'Independent QA verified',
            idempotencyKey: 'cap-pub-ok',
          },
        });
        expect(pubRes.statusCode).toBe(200);
        expect(pubRes.json()).toMatchObject({
          version: { status: 'ACTIVE' },
          head: { enabled: true, quarantined: false },
        });

        // List & Resolve
        const listRes = await app.inject({
          method: 'GET',
          url: '/api/capabilities?kind=Skill&enabledOnly=true',
          headers: founderHeaders,
        });
        expect(listRes.statusCode).toBe(200);
        expect((listRes.json() as { capabilities: unknown[] }).capabilities).toHaveLength(1);

        const resolveRes = await app.inject({
          method: 'GET',
          url: `/api/capabilities/${reg.capability.capabilityId}/resolve`,
          headers: founderHeaders,
        });
        expect(resolveRes.statusCode).toBe(200);
        expect(resolveRes.json()).toMatchObject({
          pinnedVersion: { versionId: reg.version.versionId },
          dispatchAllowed: true,
        });

        // Quarantine -> resolve fails with 404, and direct transition back to ACTIVE fails with 409
        const qRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${reg.capability.capabilityId}/quarantine`,
          headers: founderHeaders,
          payload: {
            action: 'QUARANTINE',
            reason: 'Canary regression alert',
            idempotencyKey: 'cap-quarantine-1',
          },
        });
        expect(qRes.statusCode).toBe(200);
        expect(qRes.json()).toMatchObject({
          headDisabled: true,
          head: { enabled: false, quarantined: true },
          version: { status: 'QUARANTINED' },
        });

        const resolveAfterQRes = await app.inject({
          method: 'GET',
          url: `/api/capabilities/${reg.capability.capabilityId}/resolve`,
          headers: founderHeaders,
        });
        expect(resolveAfterQRes.statusCode).toBe(404);

        const resurrectRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${reg.version.versionId}/transition`,
          headers: founderHeaders,
          payload: {
            targetStatus: 'ACTIVE',
            reason: 'Attempted resurrection without re-eval',
            idempotencyKey: 'cap-resurrect-fail',
          },
        });
        expect(resurrectRes.statusCode).toBe(409);
        expect(resurrectRes.json()).toMatchObject({
          error: { code: 'INVALID_STATE_TRANSITION' },
        });
      } finally {
        await app.close();
      }
    });
  });

  it('enforces HTTP Evolution Firewall (403 + durable DENY audit) and runs full wired R&D -> clean Docker QA -> PROMOTE -> MCP live -> REVOKE over HTTP', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-srv-rd-'));
    const containerPrefix = `opc-sbx-m3srv-${randomUUID().slice(0, 6)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const bus = new CommandBus(pool);
        const boot = await bootstrapCompany(pool, {
          companyName: 'M3 Evolution HTTP Corp',
          capMicroUsd: microUsd(20_000_000n),
          quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
          idempotencyKey: 'm3-evo-boot',
        });
        const bp = await installInitialOrgBlueprint(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          idempotencyKey: 'm3-evo-bp',
        });

        const proposer = await createPrincipal(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          orgId: bp.result.orgs.engineering.id,
          kind: 'agent',
          name: 'Evo-Proposer',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'm3-evo-proposer',
        });
        const implementer = await createPrincipal(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          orgId: bp.result.orgs.engineering.id,
          kind: 'service',
          name: 'Evo-Implementer',
          permissions: ['org.request.route', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'm3-evo-impl',
        });
        const evaluator = await createPrincipal(bus, {
          companyId: boot.companyId,
          actorPrincipalId: boot.founderPrincipalId,
          orgId: bp.result.orgs.audit.id,
          kind: 'human',
          name: 'Evo-Evaluator',
          permissions: ['step.verify', 'view.query'],
          issueApiToken: true,
          idempotencyKey: 'm3-evo-eval',
        });

        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: boot.companyId,
        });
        const mcpGateway = new ManagedMcpGateway();

        const app = createOpcServer({
          pool,
          bus,
          embeddingProvider: new DeterministicEmbeddingProvider(),
          mcpGateway,
          sandboxRunner,
          codingRuntime,
          artifactStore,
        });

        try {
          const proposerHeaders = { authorization: `Bearer ${proposer.result.apiToken!}` };
          const implHeaders = { authorization: `Bearer ${implementer.result.apiToken!}` };
          const evalHeaders = { authorization: `Bearer ${evaluator.result.apiToken!}` };
          const founderHeaders = { authorization: `Bearer ${boot.founderToken!}` };
          const baselineHash = computeEmptyCapabilityBaselineHash('tools.news_deduper');

          // 1. Evolution Firewall protected-path attack -> 403 FORBIDDEN + durable DENY audit
          const denyBefore = await countDeniedAudits(pool, boot.companyId);
          const attackRes = await app.inject({
            method: 'POST',
            url: '/api/evolution/proposals',
            headers: proposerHeaders,
            payload: {
              title: 'Sneaky Kernel Modification',
              targetCapabilitySlug: 'tools.benign_looking',
              baselineHash,
              touchedPaths: ['packages/kernel/src/bus.ts'],
              agentSelfReportedDomains: ['tools/news'],
              costCapMicroUsd: '100000',
              idempotencyKey: 'http-evo-attack-1',
            },
          });
          expect(attackRes.statusCode).toBe(403);
          expect(attackRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
          const denyAfter = await countDeniedAudits(pool, boot.companyId);
          expect(denyAfter).toBe(denyBefore + 1);

          // 2. Propose valid change -> listed via GET /api/evolution/proposals & /api/evolution/proposals/:id
          const propRes = await app.inject({
            method: 'POST',
            url: '/api/evolution/proposals',
            headers: proposerHeaders,
            payload: {
              title: 'Build Deterministic News Deduper Tool',
              targetCapabilitySlug: 'tools.news_deduper',
              baselineHash,
              touchedPaths: ['tools/news_deduper/dedupe_news.py'],
              trafficCapBps: 1000,
              costCapMicroUsd: '500000',
              idempotencyKey: 'http-evo-prop-1',
            },
          });
          expect(propRes.statusCode).toBe(201);
          const proposal = propRes.json() as { proposalId: string; status: string };
          expect(proposal.status).toBe('DRAFT');

          const listPropsRes = await app.inject({
            method: 'GET',
            url: '/api/evolution/proposals',
            headers: founderHeaders,
          });
          expect(listPropsRes.statusCode).toBe(200);
          expect((listPropsRes.json() as { proposals: unknown[] }).proposals).toHaveLength(1);

          const getPropRes = await app.inject({
            method: 'GET',
            url: `/api/evolution/proposals/${proposal.proposalId}`,
            headers: founderHeaders,
          });
          expect(getPropRes.statusCode).toBe(200);
          expect(getPropRes.json()).toMatchObject({
            proposal: { proposalId: proposal.proposalId },
            decisions: [],
          });

          // 3. Run Sandboxed R&D Task (builds real Python news deduper in Docker!)
          const rdRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${proposal.proposalId}/rd`,
            headers: implHeaders,
            payload: {
              rdClientRequestKey: `rd-http-${proposal.proposalId}`,
              capabilityKind: 'Tool',
              toolName: 'news.dedupe_batch',
              rdCostMicroUsd: '50000',
              worstCaseCostMicroUsd: '1000',
              idempotencyKey: 'http-evo-rd-1',
            },
          });
          expect(rdRes.statusCode).toBe(200);
          expect(rdRes.json()).toMatchObject({
            status: 'completed',
            proposal: { status: 'REVIEW' },
          });

          // 4. Independent QA Verification in clean Docker sandbox on label-stripped HOLDOUT_NEWS_BATCH_V1
          const verifyRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${proposal.proposalId}/verify`,
            headers: evalHeaders,
            payload: {
              evalCostMicroUsd: '10000',
              idempotencyKey: 'http-evo-verify-1',
            },
          });
          expect(verifyRes.statusCode).toBe(200);
          expect(verifyRes.json()).toMatchObject({
            verdict: 'PASS',
            actualSha256: HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
            proposal: { status: 'EXPERIMENT' },
          });

          // 5. Promote via independent Founder -> registers live MCP tool
          const promoteRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${proposal.proposalId}/decide`,
            headers: founderHeaders,
            payload: {
              decision: 'PROMOTE',
              currentBaselineHash: baselineHash,
              toolName: 'news.dedupe_batch',
              reason: 'QA matched holdout SHA-256 exactly',
              idempotencyKey: 'http-evo-promote-1',
            },
          });
          expect(promoteRes.statusCode).toBe(200);
          expect(promoteRes.json()).toMatchObject({
            proposal: { status: 'ACTIVE' },
            registeredToolName: 'news.dedupe_batch',
          });
          expect(mcpGateway.hasCompanyTool(boot.companyId, 'news.dedupe_batch')).toBe(true);
          expect(mcpGateway.hasTool('news.dedupe_batch')).toBe(false);
          expect(
            mcpGateway.hasCompanyTool('00000000-0000-4000-8000-000000000999', 'news.dedupe_batch'),
          ).toBe(false);

          // 6. Revoke -> immediately unregisters live MCP tool
          const revokeRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${proposal.proposalId}/decide`,
            headers: founderHeaders,
            payload: {
              decision: 'REVOKE',
              toolName: 'news.dedupe_batch',
              revokeAction: 'REVOKE',
              reason: 'Canary regression drill',
              idempotencyKey: 'http-evo-revoke-1',
            },
          });
          expect(revokeRes.statusCode).toBe(200);
          expect(revokeRes.json()).toMatchObject({
            proposal: { status: 'QUARANTINED' },
            unregisteredToolName: 'news.dedupe_batch',
          });
          expect(mcpGateway.hasCompanyTool(boot.companyId, 'news.dedupe_batch')).toBe(false);

          // 7. POST /api/capabilities/:id/quarantine unregisters live MCP tool whose spec.toolName !== capability.slug!
          const aliasBaselineHash = computeEmptyCapabilityBaselineHash('tools.news_alias');
          const aliasPropRes = await app.inject({
            method: 'POST',
            url: '/api/evolution/proposals',
            headers: proposerHeaders,
            payload: {
              title: 'Build Alias News Deduper Tool',
              targetCapabilitySlug: 'tools.news_alias',
              baselineHash: aliasBaselineHash,
              touchedPaths: ['tools/news_deduper/dedupe_news.py'],
              trafficCapBps: 1000,
              costCapMicroUsd: '500000',
              idempotencyKey: 'http-evo-prop-alias',
            },
          });
          expect(aliasPropRes.statusCode).toBe(201);
          const aliasProp = aliasPropRes.json() as { proposalId: string };

          const aliasRdRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${aliasProp.proposalId}/rd`,
            headers: implHeaders,
            payload: {
              rdClientRequestKey: `rd-http-alias-${aliasProp.proposalId}`,
              capabilityKind: 'Tool',
              toolName: 'news.alias_live_tool',
              rdCostMicroUsd: '40000',
              worstCaseCostMicroUsd: '1000',
              idempotencyKey: 'http-evo-rd-alias',
            },
          });
          expect(aliasRdRes.statusCode).toBe(200);

          const aliasVerifyRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${aliasProp.proposalId}/verify`,
            headers: evalHeaders,
            payload: {
              evalCostMicroUsd: '10000',
              idempotencyKey: 'http-evo-verify-alias',
            },
          });
          expect(aliasVerifyRes.statusCode).toBe(200);

          const aliasPromoteRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${aliasProp.proposalId}/decide`,
            headers: founderHeaders,
            payload: {
              decision: 'PROMOTE',
              currentBaselineHash: aliasBaselineHash,
              toolName: 'news.alias_live_tool',
              reason: 'Promote alias tool for capability quarantine test',
              idempotencyKey: 'http-evo-promote-alias',
            },
          });
          expect(aliasPromoteRes.statusCode).toBe(200);
          const aliasPromoteBody = aliasPromoteRes.json() as {
            registeredToolName: string | null;
            capabilityPublishResult: { capability: { capabilityId: string } } | null;
          };
          expect(aliasPromoteBody.registeredToolName).toBe('news.alias_live_tool');
          expect(mcpGateway.hasCompanyTool(boot.companyId, 'news.alias_live_tool')).toBe(true);
          expect(mcpGateway.hasTool('news.alias_live_tool')).toBe(false);
          const aliasCapId = aliasPromoteBody.capabilityPublishResult!.capability.capabilityId;

          const capQuarantineAliasRes = await app.inject({
            method: 'POST',
            url: `/api/capabilities/${aliasCapId}/quarantine`,
            headers: founderHeaders,
            payload: {
              action: 'QUARANTINE',
              reason: 'Quarantine capability directly to verify spec.toolName unregister',
              idempotencyKey: 'http-cap-quarantine-alias',
            },
          });
          expect(capQuarantineAliasRes.statusCode).toBe(200);
          expect(capQuarantineAliasRes.json()).toMatchObject({
            headDisabled: true,
            disabledToolNames: expect.arrayContaining(['news.alias_live_tool', 'tools.news_alias']),
          });
          expect(mcpGateway.hasCompanyTool(boot.companyId, 'news.alias_live_tool')).toBe(false);

          // 8. POST /api/memory/revoke immediately unregisters live MCP tool (spec.toolName !== slug) linked via DERIVED_FROM
          const upstreamMemRes = await app.inject({
            method: 'POST',
            url: '/api/memory/propose',
            headers: founderHeaders,
            payload: {
              scopeRef: 'org:engineering',
              factKey: 'news.upstream.feed',
              purpose: 'ops',
              rightsRef: 'internal',
              kind: 'semantic',
              epistemicType: 'Fact',
              title: 'Upstream News Feed Specification',
              contentText: 'Upstream canonical deduplication schema v1',
              sourceRef: 'source:doc/upstream-news-feed-v1',
              idempotencyKey: 'http-mem-upstream-prop',
            },
          });
          expect(upstreamMemRes.statusCode).toBe(201);
          const upstreamMem = upstreamMemRes.json() as { memory: { memoryId: string } };

          const derivedBaselineHash = computeEmptyCapabilityBaselineHash('tools.news_derived');
          const derivedPropRes = await app.inject({
            method: 'POST',
            url: '/api/evolution/proposals',
            headers: proposerHeaders,
            payload: {
              title: 'Build Memory-Derived News Deduper Tool',
              targetCapabilitySlug: 'tools.news_derived',
              baselineHash: derivedBaselineHash,
              touchedPaths: ['tools/news_deduper/dedupe_news.py'],
              trafficCapBps: 1000,
              costCapMicroUsd: '500000',
              idempotencyKey: 'http-evo-prop-derived',
            },
          });
          expect(derivedPropRes.statusCode).toBe(201);
          const derivedProp = derivedPropRes.json() as { proposalId: string };

          const derivedRdRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${derivedProp.proposalId}/rd`,
            headers: implHeaders,
            payload: {
              rdClientRequestKey: `rd-http-derived-${derivedProp.proposalId}`,
              capabilityKind: 'Tool',
              toolName: 'news.derived_live_tool',
              rdCostMicroUsd: '40000',
              worstCaseCostMicroUsd: '1000',
              idempotencyKey: 'http-evo-rd-derived',
            },
          });
          expect(derivedRdRes.statusCode).toBe(200);

          const derivedVerifyRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${derivedProp.proposalId}/verify`,
            headers: evalHeaders,
            payload: {
              evalCostMicroUsd: '10000',
              idempotencyKey: 'http-evo-verify-derived',
            },
          });
          expect(derivedVerifyRes.statusCode).toBe(200);

          const derivedPromoteRes = await app.inject({
            method: 'POST',
            url: `/api/evolution/proposals/${derivedProp.proposalId}/decide`,
            headers: founderHeaders,
            payload: {
              decision: 'PROMOTE',
              currentBaselineHash: derivedBaselineHash,
              toolName: 'news.derived_live_tool',
              reason: 'Promote derived tool for memory revocation unregister regression',
              idempotencyKey: 'http-evo-promote-derived',
            },
          });
          expect(derivedPromoteRes.statusCode).toBe(200);
          const derivedPromoteBody = derivedPromoteRes.json() as {
            registeredToolName: string | null;
            capabilityPublishResult: { capability: { capabilityId: string } } | null;
          };
          expect(derivedPromoteBody.registeredToolName).toBe('news.derived_live_tool');
          expect(mcpGateway.hasCompanyTool(boot.companyId, 'news.derived_live_tool')).toBe(true);
          expect(mcpGateway.hasTool('news.derived_live_tool')).toBe(false);
          const derivedCapId = derivedPromoteBody.capabilityPublishResult!.capability.capabilityId;

          const liveBeforeRevoke = await mcpGateway.callToolForCompany(boot.companyId, {
            callId: 'call-before-mem-revoke',
            toolName: 'news.derived_live_tool',
            arguments: { datasetId: 'D', items: [] },
          });
          expect(liveBeforeRevoke.isError).toBe(false);

          const linkDerivedRes = await app.inject({
            method: 'POST',
            url: '/api/memory/lineage',
            headers: founderHeaders,
            payload: {
              sourceRef: `capability:${derivedCapId}`,
              targetRef: `memory:${upstreamMem.memory.memoryId}`,
              relation: 'DERIVED_FROM',
              idempotencyKey: 'http-lineage-derived-cap',
            },
          });
          expect(linkDerivedRes.statusCode).toBe(201);

          const memRevokeCascadeRes = await app.inject({
            method: 'POST',
            url: '/api/memory/revoke',
            headers: founderHeaders,
            payload: {
              sourceRef: 'source:doc/upstream-news-feed-v1',
              reason: 'Upstream news feed compromised',
              idempotencyKey: 'http-mem-revoke-cascade-mcp',
            },
          });
          expect(memRevokeCascadeRes.statusCode).toBe(200);
          expect(memRevokeCascadeRes.json()).toMatchObject({
            quarantinedCapabilityIds: expect.arrayContaining([derivedCapId]),
            disabledToolNames: expect.arrayContaining([
              'news.derived_live_tool',
              'tools.news_derived',
            ]),
          });
          expect(mcpGateway.hasCompanyTool(boot.companyId, 'news.derived_live_tool')).toBe(false);
          await expect(
            mcpGateway.callToolForCompany(boot.companyId, {
              callId: 'call-after-mem-revoke',
              toolName: 'news.derived_live_tool',
              arguments: { datasetId: 'D', items: [] },
            }),
          ).rejects.toMatchObject({ code: 'NOT_FOUND_OR_FORBIDDEN' });
        } finally {
          await app.close();
          const containers = await listManagedContainersByPrefix(containerPrefix);
          expect(containers).toBe('');
        }
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 120_000);

  it('executes HTTP Execution RAG (live revocation filter) and Controlled A/B/C Experiment with namespace isolation (403) and exact BigInt string report', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const boot = await bootstrapCompany(pool, {
        companyName: 'M3 Experiments HTTP Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm3-exp-boot',
      });
      const bp = await installInitialOrgBlueprint(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        idempotencyKey: 'm3-exp-bp',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.audit.id,
        kind: 'human',
        name: 'Exp-Reviewer',
        permissions: ['step.verify', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-exp-reviewer',
      });
      const producer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.engineering.id,
        kind: 'service',
        name: 'Exp-Producer',
        permissions: ['org.request.route', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-exp-producer',
      });

      const app = createOpcServer({
        pool,
        bus,
        experimentArmRunner: {
          executeArm: async (req) => {
            if (req.armCode === 'A') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                directInferenceMicroUsd: microUsd(200_000n),
                durationMs: 2500,
              };
            }
            if (req.armCode === 'C') {
              return {
                outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
                evaluatedVerdict: 'PASS',
                toolSandboxMicroUsd: microUsd(2_000n),
                durationMs: 40,
              };
            }
            return {
              outputBytes: `http-exp:${req.armCode}:${req.sampleKey}`,
              timedOut: req.sampleKey === 'batch-2',
              toolSandboxMicroUsd: microUsd(1_000n),
              durationMs: 30,
            };
          },
        },
        experimentOutputEvaluator: {
          evaluateOutput: ({ armCode, sampleKey, outputBytes, timedOut }) => {
            if (timedOut) return 'UNKNOWN';
            return String(outputBytes) === `http-exp:${armCode}:${sampleKey}` ? 'PASS' : 'FAIL';
          },
        },
      });
      try {
        const founderHeaders = { authorization: `Bearer ${boot.founderToken!}` };
        const producerHeaders = { authorization: `Bearer ${producer.result.apiToken!}` };
        const reviewerHeaders = { authorization: `Bearer ${reviewer.result.apiToken!}` };

        // Register + evaluate + publish active capability
        const capRegRes = await app.inject({
          method: 'POST',
          url: '/api/capabilities/versions',
          headers: producerHeaders,
          payload: {
            slug: 'tool.exp_deduper',
            kind: 'Tool',
            contentHash: sha256Hex('exp-deduper-v1'),
            spec: { executable: true },
            idempotencyKey: 'exp-cap-reg',
          },
        });
        const capReg = capRegRes.json() as {
          capability: { capabilityId: string };
          version: { versionId: string };
        };
        await app.inject({
          method: 'POST',
          url: `/api/capabilities/versions/${capReg.version.versionId}/evaluate`,
          headers: reviewerHeaders,
          payload: {
            datasetRef: 'holdout:news',
            datasetHash: sha256Hex('ds-exp'),
            rubricHash: sha256Hex('rub-exp'),
            verdict: 'PASS',
            idempotencyKey: 'exp-cap-eval',
          },
        });
        await app.inject({
          method: 'POST',
          url: `/api/capabilities/${capReg.capability.capabilityId}/publish`,
          headers: founderHeaders,
          payload: {
            capabilityVersionId: capReg.version.versionId,
            targetStatus: 'ACTIVE',
            idempotencyKey: 'exp-cap-pub',
          },
        });

        // 1. Execution RAG record (SUCCESS + FAILURE with secret stripped) -> query -> friction -> quarantine -> query 0 hits
        for (let i = 0; i < 3; i += 1) {
          const recRes = await app.inject({
            method: 'POST',
            url: '/api/execution-rag/experiences',
            headers: producerHeaders,
            payload: {
              capabilityId: capReg.capability.capabilityId,
              capabilityVersionId: capReg.version.versionId,
              scopeRef: 'company:shared',
              purpose: 'news_dedup',
              rightsRef: 'internal',
              outcomeKind: i === 2 ? 'FAILURE' : 'SUCCESS',
              summaryText:
                i === 2
                  ? 'News dedup failed when Bearer opc_tok_secret_leak was passed'
                  : `News dedup batch #${i} succeeded cleanly`,
              sanitizedPayload: {
                patternKey: 'news.dedupe',
                apiKey: 'sk-should-be-stripped',
                batchSize: 10,
              },
              costMicroUsd: '50000',
              durationMs: 120,
              idempotencyKey: `http-exrag-${i}`,
            },
          });
          expect(recRes.statusCode).toBe(201);
          const recBody = recRes.json() as {
            sanitizedPayload: Record<string, unknown>;
            summaryText: string;
          };
          expect(recBody.sanitizedPayload['apiKey']).toBeUndefined();
          expect(recBody.summaryText).not.toContain('opc_tok_secret_leak');
        }

        const frictionRes = await app.inject({
          method: 'POST',
          url: '/api/evolution/friction',
          headers: founderHeaders,
          payload: { minOccurrences: 3, minAvgCostMicroUsd: '10000' },
        });
        expect(frictionRes.statusCode).toBe(200);
        expect(frictionRes.json()).toMatchObject({ shouldAutomate: true });

        const exRagQueryRes = await app.inject({
          method: 'POST',
          url: '/api/execution-rag/query',
          headers: producerHeaders,
          payload: { queryText: 'News dedup batch', limit: 5 },
        });
        expect(exRagQueryRes.statusCode).toBe(200);
        const exRagBody = exRagQueryRes.json() as {
          hits: Array<{ costMicroUsd: string; advisoryOnly: boolean }>;
        };
        expect(exRagBody.hits.length).toBe(3);
        expect(typeof exRagBody.hits[0]!.costMicroUsd).toBe('string');

        // Quarantine capability -> Execution RAG immediately hides all referencing experiences
        const quarantineExecRes = await app.inject({
          method: 'POST',
          url: `/api/capabilities/${capReg.capability.capabilityId}/quarantine`,
          headers: founderHeaders,
          payload: {
            action: 'QUARANTINE',
            reason: 'Verify live ExecRAG filter',
            idempotencyKey: 'exp-cap-quarantine',
          },
        });
        expect(quarantineExecRes.statusCode).toBe(200);
        const postQuarantineExRag = await app.inject({
          method: 'POST',
          url: '/api/execution-rag/query',
          headers: producerHeaders,
          payload: { queryText: 'News dedup batch', limit: 5 },
        });
        expect(postQuarantineExRag.statusCode).toBe(200);
        expect((postQuarantineExRag.json() as { hits: unknown[] }).hits).toEqual([]);

        // 2. Controlled A/B/C Experiment end-to-end
        const expCreateRes = await app.inject({
          method: 'POST',
          url: '/api/experiments',
          headers: founderHeaders,
          payload: {
            name: 'News Dedupe A/B/C Proof',
            protocolHash: sha256Hex('abc-proto-1'),
            datasetRef: HOLDOUT_NEWS_BATCH_V1.datasetId,
            holdoutHash: HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
            rubricHash: sha256Hex('abc-rubric-1'),
            maxAllowedRegressionBps: 0,
            amortizationRuns: 10,
            idempotencyKey: 'http-exp-create',
          },
        });
        expect(expCreateRes.statusCode).toBe(201);
        const exp = expCreateRes.json() as { experimentId: string };

        const armARes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/variants`,
          headers: founderHeaders,
          payload: {
            armCode: 'A',
            role: 'BASELINE',
            namespaceKey: 'ns-arm-a',
            rdCostMicroUsd: '0',
            maintenanceCostMicroUsd: '0',
            idempotencyKey: 'http-exp-arm-a',
          },
        });
        const armCRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/variants`,
          headers: founderHeaders,
          payload: {
            armCode: 'C',
            role: 'VARIANT',
            namespaceKey: 'ns-arm-c',
            rdCostMicroUsd: '100000',
            maintenanceCostMicroUsd: '10000',
            idempotencyKey: 'http-exp-arm-c',
          },
        });
        const armCBadRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/variants`,
          headers: founderHeaders,
          payload: {
            armCode: 'C_BAD',
            role: 'VARIANT',
            namespaceKey: 'ns-arm-c-bad',
            rdCostMicroUsd: '0',
            maintenanceCostMicroUsd: '0',
            idempotencyKey: 'http-exp-arm-c-bad',
          },
        });
        expect(armARes.statusCode).toBe(201);
        expect(armCRes.statusCode).toBe(201);
        expect(armCBadRes.statusCode).toBe(201);

        const armA = armARes.json() as { variantId: string };
        const armC = armCRes.json() as { variantId: string };
        const armCBad = armCBadRes.json() as { variantId: string };

        const assignRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/assign`,
          headers: founderHeaders,
          payload: {
            sampleKeys: ['batch-1', 'batch-2'],
            idempotencyKey: 'http-exp-assign',
          },
        });
        expect(assignRes.statusCode).toBe(200);
        const assigned = assignRes.json() as {
          assignments: Array<{ assignmentId: string; variantId: string; sampleKey: string }>;
        };
        expect(assigned.assignments).toHaveLength(6);

        const assignFor = (vId: string) => assigned.assignments.filter((a) => a.variantId === vId);

        const execHttpAssignment = async (
          assignmentId: string,
          body: Record<string, unknown>,
        ): Promise<{ readonly executionId: string; readonly outputSha256: string }> => {
          const execRes = await app.inject({
            method: 'POST',
            url: `/api/experiments/${exp.experimentId}/assignments/${assignmentId}/execute`,
            headers: producerHeaders,
            payload: body,
          });
          expect(execRes.statusCode).toBe(201);
          return execRes.json() as { readonly executionId: string; readonly outputSha256: string };
        };

        // Cross-namespace outcome rejected -> 403 FORBIDDEN + DENY audit
        const armCExec0 = await execHttpAssignment(assignFor(armC.variantId)[0]!.assignmentId, {
          idempotencyKey: 'exec-c-0',
        });
        const crossNsRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/outcomes`,
          headers: producerHeaders,
          payload: {
            variantId: armC.variantId,
            assignmentId: assignFor(armC.variantId)[0]!.assignmentId,
            executionId: armCExec0.executionId,
            namespaceKey: 'ns-arm-a',
            verdict: 'PASS',
            idempotencyKey: 'http-exp-cross-ns',
          },
        });
        expect(crossNsRes.statusCode).toBe(403);
        expect(crossNsRes.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });

        // Record outcomes for A (expensive LLM PASS), C (cheap deterministic PASS), C_BAD (1 PASS + 1 UNKNOWN)
        for (const [idx, a] of assignFor(armA.variantId).entries()) {
          const execA = await execHttpAssignment(a.assignmentId, {
            idempotencyKey: `exec-a-${idx}`,
          });
          const r = await app.inject({
            method: 'POST',
            url: `/api/experiments/${exp.experimentId}/outcomes`,
            headers: producerHeaders,
            payload: {
              variantId: armA.variantId,
              assignmentId: a.assignmentId,
              executionId: execA.executionId,
              namespaceKey: 'ns-arm-a',
              verdict: 'PASS',
              directInferenceMicroUsd: '200000',
              durationMs: 2500,
              idempotencyKey: `out-a-${idx}`,
            },
          });
          expect(r.statusCode).toBe(201);
        }

        for (const [idx, a] of assignFor(armC.variantId).entries()) {
          const execC =
            idx === 0
              ? armCExec0
              : await execHttpAssignment(a.assignmentId, {
                  idempotencyKey: `exec-c-${idx}`,
                });
          const r = await app.inject({
            method: 'POST',
            url: `/api/experiments/${exp.experimentId}/outcomes`,
            headers: producerHeaders,
            payload: {
              variantId: armC.variantId,
              assignmentId: a.assignmentId,
              executionId: execC.executionId,
              namespaceKey: 'ns-arm-c',
              verdict: 'PASS',
              toolSandboxMicroUsd: '2000',
              durationMs: 40,
              idempotencyKey: `out-c-${idx}`,
            },
          });
          expect(r.statusCode).toBe(201);
        }

        const badAssignments = assignFor(armCBad.variantId);
        const execBad0 = await execHttpAssignment(badAssignments[0]!.assignmentId, {
          idempotencyKey: 'exec-cbad-0',
        });
        const badOut0Res = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/outcomes`,
          headers: producerHeaders,
          payload: {
            variantId: armCBad.variantId,
            assignmentId: badAssignments[0]!.assignmentId,
            executionId: execBad0.executionId,
            namespaceKey: 'ns-arm-c-bad',
            verdict: 'PASS',
            toolSandboxMicroUsd: '1000',
            durationMs: 30,
            idempotencyKey: 'out-cbad-0',
          },
        });
        expect(badOut0Res.statusCode).toBe(201);
        const execBad1 = await execHttpAssignment(badAssignments[1]!.assignmentId, {
          idempotencyKey: 'exec-cbad-1',
        });
        const badOut1Res = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/outcomes`,
          headers: producerHeaders,
          payload: {
            variantId: armCBad.variantId,
            assignmentId: badAssignments[1]!.assignmentId,
            executionId: execBad1.executionId,
            namespaceKey: 'ns-arm-c-bad',
            verdict: 'UNKNOWN',
            toolSandboxMicroUsd: '1000',
            durationMs: 30,
            idempotencyKey: 'out-cbad-1',
          },
        });
        expect(badOut1Res.statusCode).toBe(201);

        const completeRes = await app.inject({
          method: 'POST',
          url: `/api/experiments/${exp.experimentId}/complete`,
          headers: founderHeaders,
          payload: { targetStatus: 'COMPLETED', idempotencyKey: 'http-exp-complete' },
        });
        expect(completeRes.statusCode).toBe(200);
        expect(completeRes.json()).toMatchObject({ status: 'COMPLETED' });

        const listExpRes = await app.inject({
          method: 'GET',
          url: '/api/experiments',
          headers: founderHeaders,
        });
        expect(listExpRes.statusCode).toBe(200);
        expect((listExpRes.json() as { experiments: unknown[] }).experiments).toHaveLength(1);

        const getExpRes = await app.inject({
          method: 'GET',
          url: `/api/experiments/${exp.experimentId}`,
          headers: founderHeaders,
        });
        expect(getExpRes.statusCode).toBe(200);
        expect((getExpRes.json() as { variants: unknown[] }).variants).toHaveLength(3);

        const reportRes = await app.inject({
          method: 'GET',
          url: `/api/experiments/${exp.experimentId}/report`,
          headers: founderHeaders,
        });
        expect(reportRes.statusCode).toBe(200);
        const report = reportRes.json() as {
          baseline: {
            armCode: string;
            totalFullCostMicroUsd: string;
            passRateBps: string;
            unitVerifiedValueCostMicroUsd: string | null;
          };
          arms: Array<{
            armCode: string;
            passRateBps: string;
            totalFullCostMicroUsd: string;
            amortizedRdMicroUsd: string;
          }>;
          comparisons: Array<{
            armCode: string;
            netSavingsMicroUsd: string;
            passRateDeltaBps: string;
            nonInferiorityPassed: boolean;
            promoteEligible: boolean;
          }>;
        };

        expect(report.baseline).toMatchObject({
          armCode: 'A',
          totalFullCostMicroUsd: '400000',
          passRateBps: '10000',
          unitVerifiedValueCostMicroUsd: '200000',
        });

        const cmpC = report.comparisons.find((c) => c.armCode === 'C')!;
        expect(cmpC.nonInferiorityPassed).toBe(true);
        expect(cmpC.promoteEligible).toBe(true);
        expect(BigInt(cmpC.netSavingsMicroUsd)).toBeGreaterThan(0n);

        const cmpCBad = report.comparisons.find((c) => c.armCode === 'C_BAD')!;
        expect(cmpCBad.nonInferiorityPassed).toBe(false);
        expect(cmpCBad.promoteEligible).toBe(false);
        expect(cmpCBad.passRateDeltaBps).toBe('-5000');
      } finally {
        await app.close();
      }
    });
  });

  it('executes opc CLI M3 commands against a live ephemeral TCP Fastify server end-to-end and serves Founder Console v0.3', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const bus = new CommandBus(pool);
      const boot = await bootstrapCompany(pool, {
        companyName: 'M3 CLI TCP Corp',
        capMicroUsd: microUsd(20_000_000n),
        quotaPolicy: { maxAgents: 10, maxRequests: 10, maxQueued: 20, maxWaitMs: 5_000 },
        idempotencyKey: 'm3-cli-boot',
      });
      const bp = await installInitialOrgBlueprint(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        idempotencyKey: 'm3-cli-bp',
      });
      const producer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.engineering.id,
        kind: 'service',
        name: 'CLI-Producer',
        permissions: ['org.request.route', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-cli-producer',
      });
      const reviewer = await createPrincipal(bus, {
        companyId: boot.companyId,
        actorPrincipalId: boot.founderPrincipalId,
        orgId: bp.result.orgs.audit.id,
        kind: 'human',
        name: 'CLI-Reviewer',
        permissions: ['step.verify', 'view.query'],
        issueApiToken: true,
        idempotencyKey: 'm3-cli-reviewer',
      });

      const founderToken = boot.founderToken!;
      const app = createOpcServer({
        pool,
        bus,
        consoleDistDir: tempConsoleDistDir,
        experimentArmRunner: {
          executeArm: async (req) => ({
            outputBytes: `cli-exp:${req.armCode}:${req.sampleKey}`,
            directInferenceMicroUsd: microUsd(150_000n),
            durationMs: 1000,
          }),
        },
        experimentOutputEvaluator: {
          evaluateOutput: ({ armCode, sampleKey, outputBytes }) =>
            String(outputBytes) === `cli-exp:${armCode}:${sampleKey}` ? 'PASS' : 'FAIL',
        },
      });
      try {
        const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });

        // 1. CLI Memory: propose -> verify & promote via HTTP -> list -> rag -> revoke -> rag empty
        const cliPropose = await runCli(
          [
            'memory',
            'propose',
            '--server-url',
            baseUrl,
            '--token',
            producer.result.apiToken!,
            '--scope',
            'company:shared',
            '--fact-key',
            'cli.fact',
            '--purpose',
            'ops',
            '--kind',
            'semantic',
            '--epistemic-type',
            'Fact',
            '--title',
            'CLI Hybrid Memory',
            '--content',
            'Deterministic CLI memory retrieval with 新闻去重支持.',
            '--source',
            'source://cli/mem-1',
            '--rights',
            'internal',
            '--idempotency-key',
            'cli-mem-prop-1',
          ],
          { pool },
        );
        expect(cliPropose.exitCode, cliPropose.stderr).toBe(0);
        const proposedMem = JSON.parse(cliPropose.stdout) as { memory: { memoryId: string } };

        const verifyMemResp = await fetch(`${baseUrl}/api/memory/${proposedMem.memory.memoryId}/verify`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${reviewer.result.apiToken!}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ verdict: 'PASS', idempotencyKey: 'cli-mem-ver-1' }),
        });
        expect(verifyMemResp.status).toBe(200);
        const promoteMemResp = await fetch(`${baseUrl}/api/memory/${proposedMem.memory.memoryId}/promote`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ idempotencyKey: 'cli-mem-prom-1' }),
        });
        expect(promoteMemResp.status).toBe(200);

        const cliMemList = await runCli(
          ['memory', 'list', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliMemList.exitCode).toBe(0);
        expect((JSON.parse(cliMemList.stdout) as { memories: unknown[] }).memories).toHaveLength(1);

        const cliRag = await runCli(
          [
            'memory',
            'rag',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--query',
            'Deterministic CLI 新闻去重',
            '--limit',
            '5',
          ],
          { pool },
        );
        expect(cliRag.exitCode).toBe(0);
        expect((JSON.parse(cliRag.stdout) as { hits: unknown[] }).hits).toHaveLength(1);

        const cliRevoke = await runCli(
          [
            'memory',
            'revoke',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--source',
            'source://cli/mem-1',
            '--reason',
            'cli revocation check',
            '--idempotency-key',
            'cli-mem-rev-1',
          ],
          { pool },
        );
        expect(cliRevoke.exitCode).toBe(0);

        const cliRagAfter = await runCli(
          [
            'memory',
            'rag',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--query',
            'Deterministic CLI 新闻去重',
          ],
          { pool },
        );
        expect(cliRagAfter.exitCode).toBe(0);
        expect((JSON.parse(cliRagAfter.stdout) as { hits: unknown[] }).hits).toEqual([]);

        // 2. CLI Capability: register & eval -> list -> publish -> list --enabled-only -> quarantine
        const capRegResp = await fetch(`${baseUrl}/api/capabilities/versions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${producer.result.apiToken!}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            slug: 'cli.tool.test',
            kind: 'Tool',
            contentHash: sha256Hex('cli-tool-v1'),
            spec: { executable: true },
            idempotencyKey: 'cli-cap-reg',
          }),
        });
        expect(capRegResp.status).toBe(201);
        const capReg = (await capRegResp.json()) as {
          capability: { capabilityId: string };
          version: { versionId: string };
        };
        const capEvalResp = await fetch(
          `${baseUrl}/api/capabilities/versions/${capReg.version.versionId}/evaluate`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${reviewer.result.apiToken!}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              datasetRef: 'holdout:cli',
              datasetHash: sha256Hex('cli-ds'),
              rubricHash: sha256Hex('cli-rub'),
              verdict: 'PASS',
              idempotencyKey: 'cli-cap-eval',
            }),
          },
        );
        expect(capEvalResp.status).toBe(201);

        const cliCapPublish = await runCli(
          [
            'capability',
            'publish',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--capability-id',
            capReg.capability.capabilityId,
            '--version-id',
            capReg.version.versionId,
            '--target-status',
            'ACTIVE',
            '--idempotency-key',
            'cli-cap-pub',
          ],
          { pool },
        );
        expect(cliCapPublish.exitCode, cliCapPublish.stderr).toBe(0);
        expect(JSON.parse(cliCapPublish.stdout)).toMatchObject({
          head: { enabled: true, quarantined: false },
        });

        const cliCapList = await runCli(
          [
            'capability',
            'list',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--kind',
            'Tool',
            '--enabled-only',
          ],
          { pool },
        );
        expect(cliCapList.exitCode).toBe(0);
        expect((JSON.parse(cliCapList.stdout) as { capabilities: unknown[] }).capabilities).toHaveLength(1);

        const cliCapQuarantine = await runCli(
          [
            'capability',
            'quarantine',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--capability-id',
            capReg.capability.capabilityId,
            '--action',
            'QUARANTINE',
            '--reason',
            'cli quarantine test',
            '--idempotency-key',
            'cli-cap-quarantine',
          ],
          { pool },
        );
        expect(cliCapQuarantine.exitCode).toBe(0);
        expect(JSON.parse(cliCapQuarantine.stdout)).toMatchObject({
          head: { enabled: false, quarantined: true },
        });

        // 3. CLI Evolution: proposals + experiments + report
        const evoPropResp = await fetch(`${baseUrl}/api/evolution/proposals`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${producer.result.apiToken!}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            title: 'CLI Evolution Proposal',
            targetCapabilitySlug: 'tools.cli_demo',
            baselineHash: computeEmptyCapabilityBaselineHash('tools.cli_demo'),
            touchedPaths: ['tools/cli_demo/run.py'],
            costCapMicroUsd: '100000',
            idempotencyKey: 'cli-evo-prop',
          }),
        });
        expect(evoPropResp.status).toBe(201);
        const cliProposals = await runCli(
          [
            'evolution',
            'proposals',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--status',
            'DRAFT',
          ],
          { pool },
        );
        expect(cliProposals.exitCode).toBe(0);
        expect((JSON.parse(cliProposals.stdout) as { proposals: unknown[] }).proposals).toHaveLength(1);

        const expCreateResp = await fetch(`${baseUrl}/api/experiments`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'CLI Report Experiment',
            protocolHash: sha256Hex('cli-exp-proto'),
            datasetRef: 'holdout:cli',
            holdoutHash: sha256Hex('cli-exp-hold'),
            rubricHash: sha256Hex('cli-exp-rub'),
            idempotencyKey: 'cli-exp-create',
          }),
        });
        expect(expCreateResp.status).toBe(201);
        const expData = (await expCreateResp.json()) as { experimentId: string };
        const baseVarResp = await fetch(`${baseUrl}/api/experiments/${expData.experimentId}/variants`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            armCode: 'A',
            role: 'BASELINE',
            namespaceKey: 'cli-ns-a',
            idempotencyKey: 'cli-exp-arm-a',
          }),
        });
        expect(baseVarResp.status).toBe(201);
        const baseVar = (await baseVarResp.json()) as { variantId: string };
        const assignResp = await fetch(`${baseUrl}/api/experiments/${expData.experimentId}/assign`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ sampleKeys: ['s1'], idempotencyKey: 'cli-exp-assign' }),
        });
        expect(assignResp.status).toBe(200);
        const assignData = (await assignResp.json()) as {
          assignments: Array<{ assignmentId: string }>;
        };
        const cliExecResp = await fetch(
          `${baseUrl}/api/experiments/${expData.experimentId}/assignments/${assignData.assignments[0]!.assignmentId}/execute`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${founderToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              idempotencyKey: 'cli-exp-exec',
            }),
          },
        );
        expect(cliExecResp.status).toBe(201);
        const cliExecData = (await cliExecResp.json()) as { executionId: string };
        const outResp = await fetch(`${baseUrl}/api/experiments/${expData.experimentId}/outcomes`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${founderToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            variantId: baseVar.variantId,
            assignmentId: assignData.assignments[0]!.assignmentId,
            executionId: cliExecData.executionId,
            namespaceKey: 'cli-ns-a',
            verdict: 'PASS',
            directInferenceMicroUsd: '150000',
            durationMs: 1000,
            idempotencyKey: 'cli-exp-out',
          }),
        });
        expect(outResp.status).toBe(201);

        const cliExperiments = await runCli(
          ['evolution', 'experiments', '--server-url', baseUrl, '--token', founderToken],
          { pool },
        );
        expect(cliExperiments.exitCode).toBe(0);
        expect((JSON.parse(cliExperiments.stdout) as { experiments: unknown[] }).experiments).toHaveLength(1);

        const cliReport = await runCli(
          [
            'evolution',
            'report',
            '--server-url',
            baseUrl,
            '--token',
            founderToken,
            '--experiment-id',
            expData.experimentId,
          ],
          { pool },
        );
        expect(cliReport.exitCode).toBe(0);
        expect(JSON.parse(cliReport.stdout)).toMatchObject({
          baseline: { armCode: 'A', totalFullCostMicroUsd: '150000', passRateBps: '10000' },
        });

        // 3b. CLI M3 direct-DB mode (without --server-url)
        const directMemList = await runCli(['memory', 'list', '--token', founderToken], { pool });
        expect(directMemList.exitCode, directMemList.stderr).toBe(0);
        expect((JSON.parse(directMemList.stdout) as { memories: unknown[] }).memories).toHaveLength(1);

        const directCapList = await runCli(['capability', 'list', '--token', founderToken], { pool });
        expect(directCapList.exitCode, directCapList.stderr).toBe(0);
        expect((JSON.parse(directCapList.stdout) as { capabilities: unknown[] }).capabilities).toHaveLength(1);

        const directProposals = await runCli(
          ['evolution', 'proposals', '--token', founderToken, '--status', 'DRAFT'],
          { pool },
        );
        expect(directProposals.exitCode, directProposals.stderr).toBe(0);
        expect((JSON.parse(directProposals.stdout) as { proposals: unknown[] }).proposals).toHaveLength(1);

        const directExperiments = await runCli(
          ['evolution', 'experiments', '--token', founderToken],
          { pool },
        );
        expect(directExperiments.exitCode, directExperiments.stderr).toBe(0);
        expect((JSON.parse(directExperiments.stdout) as { experiments: unknown[] }).experiments).toHaveLength(1);

        const directReport = await runCli(
          [
            'evolution',
            'report',
            '--token',
            founderToken,
            '--experiment-id',
            expData.experimentId,
          ],
          { pool },
        );
        expect(directReport.exitCode, directReport.stderr).toBe(0);
        expect(JSON.parse(directReport.stdout)).toMatchObject({
          baseline: { armCode: 'A', totalFullCostMicroUsd: '150000', passRateBps: '10000' },
        });

        // 4. Verify Founder Console build contains Phase 1-2 + Phase 3 M3 tabs
        expect(existsSync(resolve(tempConsoleDistDir, 'index.html'))).toBe(true);
        const indexHtml = await readFile(resolve(tempConsoleDistDir, 'index.html'), 'utf8');
        expect(indexHtml).toContain('OPC OS — Founder Console');
        const assetFiles = await readdir(resolve(tempConsoleDistDir, 'assets'));
        const jsAsset = assetFiles.find((f) => f.endsWith('.js'));
        expect(jsAsset).toBeDefined();
        const jsText = await readFile(resolve(tempConsoleDistDir, 'assets', jsAsset!), 'utf8');
        expect(jsText).toContain('Control Overview');
        expect(jsText).toContain('Organization & Services');
        expect(jsText).toContain('Routes & Handoffs');
        expect(jsText).toContain('HR & Lifecycle');
        expect(jsText).toContain('Memory & RAG');
        expect(jsText).toContain('Capabilities & Skills');
        expect(jsText).toContain('Evolution & A/B/C Lab');
      } finally {
        await app.close();
      }
    });
  });
});
