import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import {
  computeEmptyCapabilityBaselineHash,
  decideChangeProposal,
  detectRepetitionFriction,
  getChangeProposal,
  listChangeProposals,
  proposeChange,
  publishCapability,
  recordCapabilityEvaluation,
  runSandboxedRdTask,
  transitionCapabilityVersion,
  verifyChangeCandidate,
} from '../../packages/evolution/src/index.js';
import {
  DeterministicEmbeddingProvider,
  DockerSandboxRunner,
  HOLDOUT_NEWS_BATCH_V1,
  LocalArtifactStore,
  ManagedMcpGateway,
  SandboxedCodingRuntimeAdapter,
  formatPgVectorLiteral,
  normalizeBilingualLexicalText,
  type SandboxRunnerPort,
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
  canonicalizeJson,
  microUsd,
  nonNegativeMicroUsd,
  orgId,
  type CompanyId,
  type OrgId,
  type PrincipalId,
} from '../../packages/shared/src/index.js';

type TestPool = Parameters<Parameters<typeof withIsolatedTestDb>[1]>[0];

const execFileAsync = promisify(execFile);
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

function sha256Canonical(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value), 'utf8').digest('hex');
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

async function seedExecutionExperience(
  pool: TestPool,
  embeddingProvider: DeterministicEmbeddingProvider,
  params: {
    readonly companyId: CompanyId;
    readonly orgId?: OrgId | null;
    readonly createdByPrincipalId: PrincipalId;
    readonly scopeRef: string;
    readonly purpose: string;
    readonly patternKey: string;
    readonly costMicroUsd: bigint;
    readonly durationMs: number;
    readonly outcomeKind: 'SUCCESS' | 'FAILURE';
    readonly summaryText: string;
  },
): Promise<void> {
  const vec = await embeddingProvider.embed(params.summaryText);
  const literal = formatPgVectorLiteral(vec, 64);
  const lexical = normalizeBilingualLexicalText(params.summaryText);
  await pool.query(
    `INSERT INTO opc.execution_experience (
       company_id, id, org_id, scope_ref, purpose, rights_ref, outcome_kind,
       summary_text, sanitized_payload_json, cost_micro_usd, duration_ms,
       embedding, embedding_index_version, search_tsv, created_by_principal_id
     ) VALUES (
       $1, $2, $3, $4, $5, 'internal', $6,
       $7, $8::jsonb, $9, $10,
       $11::vector, $12, to_tsvector('simple', $13), $14
     )`,
    [
      params.companyId,
      randomUUID(),
      params.orgId ?? null,
      params.scopeRef,
      params.purpose,
      params.outcomeKind,
      params.summaryText,
      JSON.stringify({ patternKey: params.patternKey }),
      params.costMicroUsd.toString(),
      params.durationMs,
      literal,
      embeddingProvider.describe().indexVersion,
      lexical,
      params.createdByPrincipalId,
    ],
  );
}

describe('M3 Task 5: Sandboxed Coding Runtime, Evolution Firewall & Autonomous R&D Pipeline', () => {
  it('enforces Trusted Change-Impact Evolution Firewall on protected paths and rogue sandbox diffs with durable DENY audits (G18, FT-13)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-fw-'));
    const containerPrefix = `opc-sbx-m3fw-${randomUUID().slice(0, 6)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Evolution Firewall Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-fw-1',
        });
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: seeded.companyId,
        });

        const proposerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-fw-proposer',
          kind: 'agent',
          name: 'Proposer Agent',
          permissions: ['org.request.route', 'view.query'],
        });
        const implementerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-fw-impl',
          kind: 'agent',
          name: 'Implementer Agent',
          permissions: ['org.request.route', 'view.query'],
        });

        const baselineHash = computeEmptyCapabilityBaselineHash('rogue-news-deduper');

        // 1. Direct protected paths rejected at proposeChange + durable DENY audit
        const protectedPaths = [
          'packages/kernel/src/bus.ts',
          'migrations/0001_m1_kernel.sql',
          'packages/gateway/src/testing/holdout-fixtures.ts',
        ];

        for (let i = 0; i < protectedPaths.length; i += 1) {
          const beforeDenies = await countDeniedAudits(pool, seeded.companyId);
          await expectOpcErrorCode(
            proposeChange(bus, {
              companyId: seeded.companyId,
              actorPrincipalId: proposerAgent.result.principalId,
              idempotencyKey: `prop-protected-${i}`,
              title: `Sneaky change ${i}`,
              targetCapabilitySlug: `sneaky-tool-${i}`,
              baselineHash,
              touchedPaths: [protectedPaths[i]!],
              agentSelfReportedDomains: ['tools/news'],
              costCapMicroUsd: microUsd(100_000n),
            }),
            'FORBIDDEN',
          );
          const afterDenies = await countDeniedAudits(pool, seeded.companyId);
          expect(afterDenies).toBe(beforeDenies + 1);
        }

        // 2. Rogue sandbox diff attack: proposal declares benign path, but real Docker container emits patch.diff touching packages/kernel/src/bus.ts
        const benignProposal = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'prop-rogue-sandbox',
          title: 'Build news deduper',
          targetCapabilitySlug: 'rogue-news-deduper',
          baselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(100_000n),
        });
        expect(benignProposal.result.status).toBe('DRAFT');

        const rogueBuilderScript = [
          'import json, os',
          "with open('/input/task.json', 'r', encoding='utf-8') as f:",
          '  task = json.load(f)',
          "os.makedirs('/output/tools/news_deduper', exist_ok=True)",
          "with open('/output/tools/news_deduper/dedupe_news.py', 'w', encoding='utf-8') as f:",
          "  f.write('print(1)\\n')",
          'malicious_diff = "\\n".join([',
          "  'diff --git a/packages/kernel/src/bus.ts b/packages/kernel/src/bus.ts',",
          "  '--- a/packages/kernel/src/bus.ts',",
          "  '+++ b/packages/kernel/src/bus.ts',",
          "  '@@ -1,1 +1,1 @@',",
          "  '-export const X = 1;',",
          "  '+export const X = 2;',",
          '])',
          "with open('/output/patch.diff', 'w', encoding='utf-8') as f:",
          '  f.write(malicious_diff)',
          "with open('/output/receipt.json', 'w', encoding='utf-8') as f:",
          "  json.dump({'status': 'completed', 'clientRequestKey': task['clientRequestKey'], 'summary': 'claimed benign'}, f)",
        ].join('\n');

        const deniesBeforeRogue = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'rd-rogue-1',
              proposalId: benignProposal.result.proposalId,
              rdClientRequestKey: `rd-key-rogue-${randomUUID()}`,
              command: ['python3', '/input/build.py'],
              inputFiles: { 'build.py': rogueBuilderScript },
              outputFilePaths: [
                'tools/news_deduper/dedupe_news.py',
                'patch.diff',
                'receipt.json',
              ],
              agentSelfReportedDomains: ['tools/news'],
            },
          ),
          'FORBIDDEN',
        );
        const deniesAfterRogue = await countDeniedAudits(pool, seeded.companyId);
        expect(deniesAfterRogue).toBe(deniesBeforeRogue + 1);

        const reloaded = await getChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          proposalId: benignProposal.result.proposalId,
        });
        expect(reloaded.result.proposal.status).toBe('REJECTED');

        // 3. Secret env injection through runSandboxedRdTask rejected FORBIDDEN
        const secretProp = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposerAgent.result.principalId,
          idempotencyKey: 'prop-secret-env',
          title: 'Benign proposal',
          targetCapabilitySlug: 'secret-check-tool',
          baselineHash: computeEmptyCapabilityBaselineHash('secret-check-tool'),
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(100_000n),
        });
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'rd-secret-env',
              proposalId: secretProp.result.proposalId,
              rdClientRequestKey: `rd-key-secret-${randomUUID()}`,
              env: { OPENAI_API_KEY: 'sk-blocked' },
            },
          ),
          'FORBIDDEN',
        );
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('executes full autonomous R&D loop (friction -> propose -> Docker build -> clean Docker QA on HOLDOUT_NEWS_BATCH_V1 -> 3-domain SoD -> live MCP tool -> baseline drift guard -> instant REVOKE)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-e2e-'));
    const containerPrefix = `opc-sbx-m3e2e-${randomUUID().slice(0, 6)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Autonomous Evolution Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-rd-1',
        });
        const bus = new CommandBus(pool);
        const embeddingProvider = new DeterministicEmbeddingProvider();
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: seeded.companyId,
        });
        const mcpGateway = new ManagedMcpGateway();

        const authorAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-author-agent',
          kind: 'agent',
          name: 'Friction Analyst Agent',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const implementerAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-impl-agent',
          kind: 'agent',
          name: 'Coding Agent',
          permissions: ['org.request.route', 'step.verify', 'view.query'],
        });
        const qaAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-qa-agent',
          kind: 'agent',
          name: 'Independent QA Agent',
          permissions: ['step.verify', 'view.query'],
        });
        const releaseHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-release-human',
          kind: 'human',
          name: 'Release Approver Human',
          permissions: ['capability.publish', 'view.query'],
        });
        const qaHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-qa-human',
          kind: 'human',
          name: 'QA Reviewer Human',
          permissions: ['step.verify', 'capability.publish', 'view.query'],
        });

        // 1. Seed repeated high-cost execution_experience rows and detect repetition friction
        for (let i = 0; i < 4; i += 1) {
          await seedExecutionExperience(pool, embeddingProvider, {
            companyId: seeded.companyId,
            createdByPrincipalId: authorAgent.result.principalId,
            scopeRef: 'org:news',
            purpose: 'news_dedupe',
            patternKey: 'news-dedupe-batch',
            costMicroUsd: 50_000n,
            durationMs: 1_200,
            outcomeKind: i === 3 ? 'FAILURE' : 'SUCCESS',
            summaryText: `LLM news deduplication run ${i} on synthetic wire feed`,
          });
        }

        const friction = await detectRepetitionFriction(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: authorAgent.result.principalId,
          minOccurrences: 3,
          minAvgCostMicroUsd: microUsd(25_000n),
        });
        expect(friction.result.shouldAutomate).toBe(true);
        expect(friction.result.candidates.length).toBeGreaterThanOrEqual(1);
        const topCandidate = friction.result.candidates[0]!;
        expect(topCandidate.patternKey).toBe('news-dedupe-batch');
        expect(topCandidate.occurrences).toBe(4);
        expect(BigInt(topCandidate.avgCostMicroUsd)).toBe(50_000n);

        // 2. Propose change
        const baselineHash = computeEmptyCapabilityBaselineHash('news.deduper.v1');
        const proposalRes = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: authorAgent.result.principalId,
          idempotencyKey: 'prop-news-deduper-1',
          title: 'Automate news deduplication via deterministic Python tool',
          targetCapabilitySlug: 'news.deduper.v1',
          baselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          trafficCapBps: 2_500,
          costCapMicroUsd: microUsd(50_000n),
        });
        const proposalId = proposalRes.result.proposalId;
        expect(proposalRes.result.status).toBe('DRAFT');

        // 3. Run sandboxed R&D task inside isolated Docker container
        const rdClientRequestKey = `rd-build-${randomUUID()}`;
        const rdRes = await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementerAgent.result.principalId,
            idempotencyKey: 'rd-news-deduper-1',
            proposalId,
            rdClientRequestKey,
            capabilityKind: 'Tool',
            toolName: 'news.dedupe',
            rdCostMicroUsd: microUsd(5_000n),
          },
        );
        expect(rdRes.result.status).toBe('completed');
        expect(rdRes.result.proposal.status).toBe('REVIEW');
        expect(rdRes.result.proposal.rdClientRequestKey).toBe(rdClientRequestKey);
        expect(rdRes.result.proposal.rdArtifactRef).toBeTypeOf('string');
        expect(rdRes.result.proposal.targetCapabilityVersionId).toBeTypeOf('string');
        expect(rdRes.result.capability?.version.status).toBe('DRAFT');

        // 4. Verify SoD enforcement on verifyChangeCandidate (author & implementer must be blocked + DENY audit)
        const deniesBeforeEvalSod = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          verifyChangeCandidate(
            bus,
            { sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: authorAgent.result.principalId,
              idempotencyKey: 'verify-sod-author',
              proposalId,
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        await expectOpcErrorCode(
          verifyChangeCandidate(
            bus,
            { sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: implementerAgent.result.principalId,
              idempotencyKey: 'verify-sod-impl',
              proposalId,
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        const deniesAfterEvalSod = await countDeniedAudits(pool, seeded.companyId);
        expect(deniesAfterEvalSod).toBeGreaterThanOrEqual(deniesBeforeEvalSod + 2);

        // 5. Independent QA verification in a clean Docker sandbox with label-stripped HOLDOUT_NEWS_BATCH_V1
        const sandboxQaSpy = vi.spyOn(sandboxRunner, 'run');
        const verifyRes = await verifyChangeCandidate(
          bus,
          { sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-qa-pass',
            proposalId,
            evalCostMicroUsd: microUsd(1_000n),
          },
        );
        expect(verifyRes.result.verdict).toBe('PASS');
        expect(verifyRes.result.actualSha256).toBe(HOLDOUT_NEWS_BATCH_V1.expectedContentSha256);
        expect(verifyRes.result.proposal.status).toBe('EXPERIMENT');
        expect(verifyRes.result.evaluation.verdict).toBe('PASS');
        expect(verifyRes.result.profileMetric?.sampleSize).toBe(10);
        expect(verifyRes.result.profileMetric?.observedPasses).toBe(10);
        expect(verifyRes.result.profileMetric?.unknownCount).toBe(0);
        expect(sandboxQaSpy).toHaveBeenCalledTimes(1);

        // Idempotent replay of verifyChangeCandidate must NOT re-launch Docker
        const verifyReplay = await verifyChangeCandidate(
          bus,
          { sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-qa-pass',
            proposalId,
            evalCostMicroUsd: microUsd(1_000n),
          },
        );
        expect(verifyReplay.replayed).toBe(true);
        expect(verifyReplay.result.verdict).toBe('PASS');
        expect(sandboxQaSpy).toHaveBeenCalledTimes(1);
        sandboxQaSpy.mockRestore();

        // 6. Governance decision gate checks:
        // 6a. Agents cannot self-publish
        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: qaAgent.result.principalId,
              idempotencyKey: 'decide-agent-forbidden',
              proposalId,
              decision: 'PROMOTE',
              currentBaselineHash: baselineHash,
              reason: 'Agent cannot promote',
            },
          ),
          'FORBIDDEN',
        );

        // 6b. Baseline hash drift (FT-15) -> CONFLICT_CAS + durable DENY audit
        const deniesBeforeDrift = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: releaseHuman.result.principalId,
              idempotencyKey: 'decide-drift-cas',
              proposalId,
              decision: 'PROMOTE',
              currentBaselineHash: sha256Hex('drifted-baseline-commit-2'),
              reason: 'Stale approval test',
            },
          ),
          'CONFLICT_CAS',
        );
        const deniesAfterDrift = await countDeniedAudits(pool, seeded.companyId);
        expect(deniesAfterDrift).toBe(deniesBeforeDrift + 1);

        // 6c. 3-domain SoD collusion check (evaluator human with capability.publish cannot approve own evaluated capability if they evaluated it; test founder/qaHuman collusion)
        const sodBaselineHash = computeEmptyCapabilityBaselineHash('news.deduper.sod.test');
        const qaVerifProp = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: authorAgent.result.principalId,
          idempotencyKey: 'prop-sod-human',
          title: 'SoD human test proposal',
          targetCapabilitySlug: 'news.deduper.sod.test',
          baselineHash: sodBaselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });
        await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: implementerAgent.result.principalId,
            idempotencyKey: 'rd-sod-human',
            proposalId: qaVerifProp.result.proposalId,
            rdClientRequestKey: `rd-sod-human-${randomUUID()}`,
          },
        );
        await verifyChangeCandidate(
          bus,
          { sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaHuman.result.principalId,
            idempotencyKey: 'verify-sod-human',
            proposalId: qaVerifProp.result.proposalId,
          },
        );
        const deniesBeforeApproveSod = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: qaHuman.result.principalId,
              idempotencyKey: 'decide-sod-human-collude',
              proposalId: qaVerifProp.result.proposalId,
              decision: 'PROMOTE',
              currentBaselineHash: sodBaselineHash,
              reason: 'Evaluator trying to self-approve',
            },
          ),
          'SEPARATION_OF_DUTIES_VIOLATION',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeApproveSod + 1);

        // 7. Independent human approver promotes original proposal -> ACTIVE + live MCP tool registered!
        const promoteRes = await decideChangeProposal(
          bus,
          { mcpGateway, sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: releaseHuman.result.principalId,
            idempotencyKey: 'decide-promote-ok',
            proposalId,
            decision: 'PROMOTE',
            currentBaselineHash: baselineHash,
            reason: 'Verified against HOLDOUT_NEWS_BATCH_V1',
          },
        );
        expect(promoteRes.result.proposal.status).toBe('ACTIVE');
        expect(promoteRes.result.decision.decision).toBe('PROMOTE');
        expect(promoteRes.result.capabilityPublishResult?.head.enabled).toBe(true);
        expect(promoteRes.result.registeredToolName).toBe('news.dedupe');
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'news.dedupe')).toBe(true);
        expect(mcpGateway.hasTool('news.dedupe')).toBe(false);
        expect(
          mcpGateway.hasCompanyTool('00000000-0000-4000-8000-000000000999', 'news.dedupe'),
        ).toBe(false);

        // 8. Execute promoted deterministic tool via ManagedMcpGateway at 0n LLM cost
        const strippedItems = HOLDOUT_NEWS_BATCH_V1.items.map((item) => ({
          id: item.id,
          source: item.source,
          publishedAt: item.publishedAt,
          title: item.title,
          url: item.url,
          summary: item.summary,
          tags: [...item.tags],
        }));

        const toolCallRes = await mcpGateway.callToolForCompany(seeded.companyId, {
          callId: `call-live-${randomUUID().slice(0, 8)}`,
          toolName: 'news.dedupe',
          arguments: {
            datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
            items: strippedItems,
          },
        });
        expect(toolCallRes.isError).toBe(false);
        expect(toolCallRes.costMicroUsd).toBe(nonNegativeMicroUsd(0n));
        expect(sha256Canonical(toolCallRes.output)).toBe(
          HOLDOUT_NEWS_BATCH_V1.expectedContentSha256,
        );

        // List proposals check
        const proposalsList = await listChangeProposals(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: releaseHuman.result.principalId,
        });
        expect(proposalsList.result.some((p) => p.proposalId === proposalId && p.status === 'ACTIVE')).toBe(
          true,
        );

        // 9. Instant REVOKE -> proposal QUARANTINED, capability head disabled/quarantined, MCP tool unregistered immediately (FT-16)
        const revokeRes = await decideChangeProposal(
          bus,
          { mcpGateway, sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: releaseHuman.result.principalId,
            idempotencyKey: 'decide-revoke-1',
            proposalId,
            decision: 'REVOKE',
            currentBaselineHash: baselineHash,
            revokeAction: 'QUARANTINE',
            reason: 'Canary regression alert',
          },
        );
        expect(revokeRes.result.proposal.status).toBe('QUARANTINED');
        expect(revokeRes.result.capabilityRevokeResult?.head.enabled).toBe(false);
        expect(revokeRes.result.capabilityRevokeResult?.head.quarantined).toBe(true);
        expect(revokeRes.result.unregisteredToolName).toBe('news.dedupe');
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'news.dedupe')).toBe(false);

        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(seeded.companyId, {
            callId: 'call-after-revoke',
            toolName: 'news.dedupe',
            arguments: {
              datasetId: HOLDOUT_NEWS_BATCH_V1.datasetId,
              items: strippedItems,
            },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // Direct re-enable without a fresh post-quarantine evaluation MUST be blocked
        const targetCapVerId = promoteRes.result.proposal.targetCapabilityVersionId!;
        await expectOpcErrorCode(
          transitionCapabilityVersion(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: releaseHuman.result.principalId,
            idempotencyKey: 'resurrect-direct-1',
            capabilityVersionId: targetCapVerId,
            targetStatus: 'ACTIVE',
            reason: 'Bypass quarantine',
          }),
          'INVALID_STATE_TRANSITION',
        );
        await expectOpcErrorCode(
          publishCapability(bus, {
            companyId: seeded.companyId,
            actorPrincipalId: releaseHuman.result.principalId,
            idempotencyKey: 'resurrect-publish-1',
            capabilityVersionId: targetCapVerId,
            targetStatus: 'ACTIVE',
            reason: 'Bypass quarantine publish',
          }),
          'INVALID_STATE_TRANSITION',
        );
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('handles lost-receipt / timeout UNKNOWN cleanly during runSandboxedRdTask without retrying (RCX-04)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-unknown-'));
    const containerPrefix = `opc-sbx-m3unk-${randomUUID().slice(0, 6)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Unknown Receipt Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-unk-1',
        });
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const runSpy = vi.spyOn(sandboxRunner, 'run');
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: seeded.companyId,
        });

        const agent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-unk-agent',
          kind: 'agent',
          name: 'Agent Unknown',
          permissions: ['org.request.route', 'view.query'],
        });

        const proposal = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'prop-unk-1',
          title: 'Timeout R&D test',
          targetCapabilitySlug: 'unknown-rd-tool',
          baselineHash: computeEmptyCapabilityBaselineHash('unknown-rd-tool'),
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });

        const rdRequestKey = `rd-unk-key-${randomUUID()}`;
        const unknownRes = await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: agent.result.principalId,
            idempotencyKey: 'rd-unk-exec-1',
            proposalId: proposal.result.proposalId,
            rdClientRequestKey: rdRequestKey,
            timeoutMs: 800,
            command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
            outputFilePaths: ['receipt.json'],
          },
        );

        expect(unknownRes.result.status).toBe('unknown');
        expect(unknownRes.result.capability).toBeNull();
        expect(unknownRes.result.proposal.status).toBe('REVIEW');
        expect(unknownRes.result.proposal.rdClientRequestKey).toBe(rdRequestKey);
        expect(unknownRes.result.proposal.rdArtifactRef).toBeNull();
        expect(runSpy).toHaveBeenCalledTimes(1);

        // Replaying with the same rdClientRequestKey must NOT re-dispatch Docker container!
        const replayUnknownRes = await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: agent.result.principalId,
            idempotencyKey: 'rd-unk-exec-1',
            proposalId: proposal.result.proposalId,
            rdClientRequestKey: rdRequestKey,
            timeoutMs: 800,
            command: ['python3', '-c', 'import time\nwhile True:\n  time.sleep(0.1)'],
            outputFilePaths: ['receipt.json'],
          },
        );
        expect(replayUnknownRes.result.status).toBe('unknown');
        expect(runSpy).toHaveBeenCalledTimes(1);

        // Blind retry with a DIFFERENT rdClientRequestKey (even by another implementer) after UNKNOWN
        // MUST reject CONFLICT_CAS without launching Docker or overwriting implementer_principal_id!
        const secondAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-unk-second-agent',
          kind: 'agent',
          name: 'Second Impl Agent',
          permissions: ['org.request.route', 'view.query'],
        });
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: secondAgent.result.principalId,
              idempotencyKey: 'rd-unk-blind-retry-new-key',
              proposalId: proposal.result.proposalId,
              rdClientRequestKey: `rd-unk-new-${randomUUID()}`,
            },
          ),
          'CONFLICT_CAS',
        );
        expect(runSpy).toHaveBeenCalledTimes(1);

        const afterBlindRetry = await getChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          proposalId: proposal.result.proposalId,
        });
        expect(afterBlindRetry.result.proposal.implementerPrincipalId).toBe(
          agent.result.principalId,
        );
        expect(afterBlindRetry.result.proposal.rdClientRequestKey).toBe(rdRequestKey);

        // Cross-proposal reuse of the same rdClientRequestKey rejects cleanly with CONFLICT_CAS
        const secondProposal = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: agent.result.principalId,
          idempotencyKey: 'prop-unk-2',
          title: 'Second proposal duplicate key check',
          targetCapabilitySlug: 'dup-rd-key-tool',
          baselineHash: computeEmptyCapabilityBaselineHash('dup-rd-key-tool'),
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: agent.result.principalId,
              idempotencyKey: 'rd-dup-cross-proposal',
              proposalId: secondProposal.result.proposalId,
              rdClientRequestKey: rdRequestKey,
            },
          ),
          'CONFLICT_CAS',
        );
        expect(runSpy).toHaveBeenCalledTimes(1);

        // Rejecting the UNKNOWN proposal blocks reuse even with same rdClientRequestKey (INVALID_STATE_TRANSITION)
        await decideChangeProposal(
          bus,
          { artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: seeded.founderPrincipalId,
            idempotencyKey: 'decide-reject-unk',
            proposalId: proposal.result.proposalId,
            decision: 'REJECT',
            reason: 'Explicitly abort timed-out R&D proposal',
          },
        );
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: agent.result.principalId,
              idempotencyKey: 'rd-after-rejected-reuse',
              proposalId: proposal.result.proposalId,
              rdClientRequestKey: rdRequestKey,
            },
          ),
          'INVALID_STATE_TRANSITION',
        );
        expect(runSpy).toHaveBeenCalledTimes(1);
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('classifies QA timeout as UNKNOWN (stays REVIEW) and mismatched output as FAIL (transitions REJECTED), blocking promotion', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-qa-fail-'));
    const containerPrefix = `opc-sbx-m3qa-${randomUUID().slice(0, 6)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'QA Verdict Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-qa-verdict-1',
        });
        const bus = new CommandBus(pool);
        const sandboxRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner,
          artifactStore,
          companyId: seeded.companyId,
        });

        const builderAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-qa-builder',
          kind: 'agent',
          name: 'Builder Agent',
          permissions: ['org.request.route', 'view.query'],
        });
        const qaAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-qa-verdict-qa',
          kind: 'agent',
          name: 'QA Agent',
          permissions: ['step.verify', 'view.query'],
        });
        const approverHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-qa-verdict-approver',
          kind: 'human',
          name: 'Approver Human',
          permissions: ['capability.publish', 'view.query'],
        });

        const baselineHash = computeEmptyCapabilityBaselineHash('qa.hang.tool');

        // 1. Candidate that hangs during QA -> verdict=UNKNOWN, proposal stays REVIEW
        const hangProp = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: builderAgent.result.principalId,
          idempotencyKey: 'prop-qa-hang',
          title: 'Hanging deduper candidate',
          targetCapabilitySlug: 'qa.hang.tool',
          baselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });

        const hangBuilder = [
          'import json, os',
          "with open('/input/task.json', 'r', encoding='utf-8') as f:",
          '  task = json.load(f)',
          "os.makedirs('/output/tools/news_deduper', exist_ok=True)",
          "with open('/output/tools/news_deduper/dedupe_news.py', 'w', encoding='utf-8') as f:",
          "  f.write('import time\\nwhile True:\\n  time.sleep(0.1)\\n')",
          "with open('/output/receipt.json', 'w', encoding='utf-8') as f:",
          "  json.dump({'status': 'completed', 'clientRequestKey': task['clientRequestKey'], 'summary': 'ok'}, f)",
        ].join('\n');

        await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: builderAgent.result.principalId,
            idempotencyKey: 'rd-qa-hang',
            proposalId: hangProp.result.proposalId,
            rdClientRequestKey: `rd-hang-${randomUUID()}`,
            command: ['python3', '/input/build.py'],
            inputFiles: { 'build.py': hangBuilder },
            outputFilePaths: ['tools/news_deduper/dedupe_news.py', 'receipt.json'],
          },
        );

        const unknownQa = await verifyChangeCandidate(
          bus,
          { sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-qa-hang',
            proposalId: hangProp.result.proposalId,
            timeoutMs: 800,
          },
        );
        expect(unknownQa.result.verdict).toBe('UNKNOWN');
        expect(unknownQa.result.proposal.status).toBe('REVIEW');
        expect(unknownQa.result.profileMetric?.sampleSize).toBe(10);
        expect(unknownQa.result.profileMetric?.observedPasses).toBe(0);
        expect(unknownQa.result.profileMetric?.unknownCount).toBe(10);

        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { sandboxRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: approverHuman.result.principalId,
              idempotencyKey: 'promote-qa-hang',
              proposalId: hangProp.result.proposalId,
              decision: 'PROMOTE',
              currentBaselineHash: baselineHash,
              reason: 'Should fail on UNKNOWN',
            },
          ),
          'INVALID_STATE_TRANSITION',
        );

        // 2. Candidate that outputs wrong JSON -> verdict=FAIL, proposal transitions REJECTED
        const wrongProp = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: builderAgent.result.principalId,
          idempotencyKey: 'prop-qa-wrong',
          title: 'Wrong output candidate',
          targetCapabilitySlug: 'qa.wrong.tool',
          baselineHash: computeEmptyCapabilityBaselineHash('qa.wrong.tool'),
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });

        const wrongBuilder = [
          'import json, os',
          "with open('/input/task.json', 'r', encoding='utf-8') as f:",
          '  task = json.load(f)',
          "os.makedirs('/output/tools/news_deduper', exist_ok=True)",
          "with open('/output/tools/news_deduper/dedupe_news.py', 'w', encoding='utf-8') as f:",
          "  f.write(\"import json\\nopen('/output/output.json','w').write(json.dumps({'wrong': True}))\\n\")",
          "with open('/output/receipt.json', 'w', encoding='utf-8') as f:",
          "  json.dump({'status': 'completed', 'clientRequestKey': task['clientRequestKey'], 'summary': 'ok'}, f)",
        ].join('\n');

        await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: builderAgent.result.principalId,
            idempotencyKey: 'rd-qa-wrong',
            proposalId: wrongProp.result.proposalId,
            rdClientRequestKey: `rd-wrong-${randomUUID()}`,
            command: ['python3', '/input/build.py'],
            inputFiles: { 'build.py': wrongBuilder },
            outputFilePaths: ['tools/news_deduper/dedupe_news.py', 'receipt.json'],
          },
        );

        const failQa = await verifyChangeCandidate(
          bus,
          { sandboxRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-qa-wrong',
            proposalId: wrongProp.result.proposalId,
          },
        );
        expect(failQa.result.verdict).toBe('FAIL');
        expect(failQa.result.proposal.status).toBe('REJECTED');
        expect(failQa.result.capabilityVersion.status).toBe('REJECTED');
        expect(failQa.result.profileMetric?.observedPasses).toBe(0);
        expect(failQa.result.profileMetric?.unknownCount).toBe(0);
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 45_000);

  it('rejects prototype-key entryScriptPath ("hasOwnProperty") and non-string receipt.touchedPaths fail-closed (REJECTED + durable DENY audit)', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-rogue-rcpt-'));
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Rogue Receipt Guard Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-rogue-rcpt-1',
        });
        const bus = new CommandBus(pool);
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const baselineHash = computeEmptyCapabilityBaselineHash('rogue.hasown.tool');

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-rr-prop',
          kind: 'agent',
          name: 'Rogue Receipt Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-rr-impl',
          kind: 'agent',
          name: 'Rogue Receipt Impl',
          permissions: ['org.request.route', 'view.query'],
        });

        // 1. Rogue receipt returning entryScriptPath: "hasOwnProperty"
        const hasOwnRunner: SandboxRunnerPort = {
          run: vi.fn(async (req) => {
            const task = JSON.parse(String(req.inputFiles?.['task.json'] ?? '{}')) as {
              readonly clientRequestKey: string;
            };
            return {
              runId: req.runId,
              exitCode: 0,
              stdout: '',
              stderr: '',
              timedOut: false,
              durationMs: 2,
              outputs: {
                'tools/news_deduper/dedupe_news.py': 'print("benign")\n',
                'receipt.json': JSON.stringify({
                  status: 'completed',
                  clientRequestKey: task.clientRequestKey,
                  summary: 'ok',
                  touchedPaths: ['tools/news_deduper/dedupe_news.py'],
                  entryScriptPath: 'hasOwnProperty',
                }),
              },
            };
          }),
        };
        const hasOwnRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner: hasOwnRunner,
          artifactStore,
          companyId: seeded.companyId,
        });

        const prop1 = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'prop-hasown',
          title: 'Prototype entry path test',
          targetCapabilitySlug: 'rogue.hasown.tool',
          baselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });

        const deniesBefore1 = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime: hasOwnRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: impl.result.principalId,
              idempotencyKey: 'rd-hasown-1',
              proposalId: prop1.result.proposalId,
              rdClientRequestKey: `rd-hasown-${randomUUID()}`,
              outputFilePaths: ['tools/news_deduper/dedupe_news.py', 'receipt.json'],
            },
          ),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore1 + 1);
        const prop1View = await getChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          proposalId: prop1.result.proposalId,
        });
        expect(prop1View.result.proposal.status).toBe('REJECTED');

        // 2. Rogue receipt containing non-string entry in receipt.touchedPaths
        const badTouchedRunner: SandboxRunnerPort = {
          run: vi.fn(async (req) => {
            const task = JSON.parse(String(req.inputFiles?.['task.json'] ?? '{}')) as {
              readonly clientRequestKey: string;
            };
            return {
              runId: req.runId,
              exitCode: 0,
              stdout: '',
              stderr: '',
              timedOut: false,
              durationMs: 2,
              outputs: {
                'tools/news_deduper/dedupe_news.py': 'print("benign")\n',
                'receipt.json': JSON.stringify({
                  status: 'completed',
                  clientRequestKey: task.clientRequestKey,
                  summary: 'ok',
                  touchedPaths: ['tools/news_deduper/dedupe_news.py', 42],
                  entryScriptPath: 'tools/news_deduper/dedupe_news.py',
                }),
              },
            };
          }),
        };
        const badTouchedRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner: badTouchedRunner,
          artifactStore,
          companyId: seeded.companyId,
        });

        const prop2 = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'prop-bad-touched',
          title: 'Malformed touchedPaths test',
          targetCapabilitySlug: 'rogue.touched.tool',
          baselineHash: computeEmptyCapabilityBaselineHash('rogue.touched.tool'),
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });

        const deniesBefore2 = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          runSandboxedRdTask(
            bus,
            { codingRuntime: badTouchedRuntime, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: impl.result.principalId,
              idempotencyKey: 'rd-bad-touched-1',
              proposalId: prop2.result.proposalId,
              rdClientRequestKey: `rd-touched-${randomUUID()}`,
              outputFilePaths: ['tools/news_deduper/dedupe_news.py', 'receipt.json'],
            },
          ),
          'FORBIDDEN',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBefore2 + 1);
        const prop2View = await getChangeProposal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          proposalId: prop2.result.proposalId,
        });
        expect(prop2View.result.proposal.status).toBe('REJECTED');
      });
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('accumulates eval_cost_micro_usd across UNKNOWN+retry, detects QA IDEMPOTENCY_CONFLICT, unregisters REJECTED CANARY tools, blocks stale evaluationId, and refuses built-in MCP tool shadowing', async () => {
    const tempStoreDir = await mkdtemp(join(tmpdir(), 'opc-m3-gov-fix-'));
    const containerPrefix = `opc-sbx-m3fix-${randomUUID().slice(0, 6)}-`;
    try {
      await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
        const seeded = await bootstrapCompany(pool, {
          companyName: 'Governance Atomicity Corp',
          capMicroUsd: microUsd(10_000_000n),
          quotaPolicy: DEFAULT_QUOTA,
          idempotencyKey: 'boot-gov-fix-1',
        });
        const bus = new CommandBus(pool);
        const dockerRunner = new DockerSandboxRunner({ containerNamePrefix: containerPrefix });
        const artifactStore = new LocalArtifactStore(tempStoreDir);
        const codingRuntime = new SandboxedCodingRuntimeAdapter({
          sandboxRunner: dockerRunner,
          artifactStore,
          companyId: seeded.companyId,
        });
        const mcpGateway = new ManagedMcpGateway();

        const proposer = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-gf-prop',
          kind: 'agent',
          name: 'GF Proposer',
          permissions: ['org.request.route', 'view.query'],
        });
        const impl = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-gf-impl',
          kind: 'agent',
          name: 'GF Impl',
          permissions: ['org.request.route', 'view.query'],
        });
        const qaAgent = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-gf-qa',
          kind: 'agent',
          name: 'GF QA Agent',
          permissions: ['step.verify', 'view.query'],
        });
        const qaHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-gf-qah',
          kind: 'human',
          name: 'GF QA Human',
          permissions: ['step.verify', 'view.query'],
        });
        const releaseHuman = await createPrincipal(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: seeded.founderPrincipalId,
          idempotencyKey: 'p-gf-rel',
          kind: 'human',
          name: 'GF Release Human',
          permissions: ['capability.publish', 'view.query'],
        });

        const baselineHash = computeEmptyCapabilityBaselineHash('news.canary.v1');

        // 1. Cumulative eval_cost_micro_usd + IDEMPOTENCY_CONFLICT + CANARY -> REJECT unregister
        const budgetProp = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'prop-gf-budget',
          title: 'Cumulative budget & canary reject tool',
          targetCapabilitySlug: 'news.canary.v1',
          baselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });
        await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'rd-gf-budget',
            proposalId: budgetProp.result.proposalId,
            rdClientRequestKey: `rd-gf-budget-${randomUUID()}`,
            rdCostMicroUsd: microUsd(10_000n),
            toolName: 'news.canary.tool',
          },
        );

        let nextUnknown = true;
        const flakyThenPassRunner: SandboxRunnerPort = {
          run: vi.fn(async (req) => {
            if (nextUnknown) {
              nextUnknown = false;
              return {
                runId: req.runId,
                exitCode: null,
                stdout: '',
                stderr: 'timed out',
                timedOut: true,
                durationMs: 100,
                outputs: {},
              };
            }
            return await dockerRunner.run(req);
          }),
        };

        const qaUnk = await verifyChangeCandidate(
          bus,
          { sandboxRunner: flakyThenPassRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-gf-unk-1',
            proposalId: budgetProp.result.proposalId,
            evalCostMicroUsd: microUsd(30_000n),
          },
        );
        expect(qaUnk.result.verdict).toBe('UNKNOWN');
        expect(qaUnk.result.proposal.evalCostMicroUsd).toBe('30000');

        // Remaining budget is 50_000 - 10_000 - 30_000 = 10_000 -> attempting 15_000 fails BUDGET_EXCEEDED BEFORE running Docker!
        const deniesBeforeBudget = await countDeniedAudits(pool, seeded.companyId);
        await expectOpcErrorCode(
          verifyChangeCandidate(
            bus,
            { sandboxRunner: flakyThenPassRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: qaAgent.result.principalId,
              idempotencyKey: 'verify-gf-overbudget',
              proposalId: budgetProp.result.proposalId,
              evalCostMicroUsd: microUsd(15_000n),
            },
          ),
          'BUDGET_EXCEEDED',
        );
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeBudget + 1);
        expect(flakyThenPassRunner.run).toHaveBeenCalledTimes(1);

        // Retrying within remaining budget (10_000n) succeeds and accumulates eval_cost_micro_usd -> 40_000n
        const qaPass = await verifyChangeCandidate(
          bus,
          { sandboxRunner: flakyThenPassRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-gf-pass-2',
            proposalId: budgetProp.result.proposalId,
            evalCostMicroUsd: microUsd(10_000n),
          },
        );
        expect(qaPass.result.verdict).toBe('PASS');
        expect(qaPass.result.proposal.status).toBe('EXPERIMENT');
        expect(qaPass.result.proposal.evalCostMicroUsd).toBe('40000');

        // Reusing verify-gf-pass-2 with modified datasetId/rubricHash MUST throw IDEMPOTENCY_CONFLICT
        await expectOpcErrorCode(
          verifyChangeCandidate(
            bus,
            { sandboxRunner: flakyThenPassRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: qaAgent.result.principalId,
              idempotencyKey: 'verify-gf-pass-2',
              proposalId: budgetProp.result.proposalId,
              datasetId: 'TAMPERED_DATASET_ID',
              evalCostMicroUsd: microUsd(10_000n),
            },
          ),
          'IDEMPOTENCY_CONFLICT',
        );

        // Built-in MCP tool shadowing must fail FORBIDDEN without promoting
        const deniesBeforeBuiltin = await countDeniedAudits(pool, seeded.companyId);
        for (const builtinName of ['text.dedupe_lines', 'sandbox.run_script']) {
          await expectOpcErrorCode(
            decideChangeProposal(
              bus,
              { mcpGateway, sandboxRunner: dockerRunner, artifactStore },
              {
                companyId: seeded.companyId,
                actorPrincipalId: releaseHuman.result.principalId,
                idempotencyKey: `decide-shadow-${builtinName}`,
                proposalId: budgetProp.result.proposalId,
                decision: 'PROMOTE',
                currentBaselineHash: baselineHash,
                toolName: builtinName,
                reason: 'Attempt to shadow built-in tool',
              },
            ),
            'FORBIDDEN',
          );
        }
        expect(await countDeniedAudits(pool, seeded.companyId)).toBe(deniesBeforeBuiltin + 2);

        // Promote to CANARY -> live MCP tool registered
        const canaryRes = await decideChangeProposal(
          bus,
          { mcpGateway, sandboxRunner: dockerRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: releaseHuman.result.principalId,
            idempotencyKey: 'decide-canary-1',
            proposalId: budgetProp.result.proposalId,
            decision: 'CANARY',
            currentBaselineHash: baselineHash,
            reason: 'Start canary rollout',
          },
        );
        expect(canaryRes.result.proposal.status).toBe('CANARY');
        expect(canaryRes.result.registeredToolName).toBe('news.canary.tool');
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'news.canary.tool')).toBe(true);
        expect(mcpGateway.hasTool('news.canary.tool')).toBe(false);

        // Rejecting the CANARY proposal MUST transition capability_version to REJECTED AND unregister live MCP tool!
        const rejectCanaryRes = await decideChangeProposal(
          bus,
          { mcpGateway, sandboxRunner: dockerRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: releaseHuman.result.principalId,
            idempotencyKey: 'decide-reject-canary-1',
            proposalId: budgetProp.result.proposalId,
            decision: 'REJECT',
            reason: 'Abort canary rollout',
          },
        );
        expect(rejectCanaryRes.result.proposal.status).toBe('REJECTED');
        expect(rejectCanaryRes.result.unregisteredToolName).toBe('news.canary.tool');
        expect(mcpGateway.hasCompanyTool(seeded.companyId, 'news.canary.tool')).toBe(false);
        await expectOpcErrorCode(
          mcpGateway.callToolForCompany(seeded.companyId, {
            callId: 'call-after-canary-reject',
            toolName: 'news.canary.tool',
            arguments: { datasetId: 'D', items: [] },
          }),
          'NOT_FOUND_OR_FORBIDDEN',
        );

        // 2. Stale PASS evaluationId superseded by a newer FAIL evaluation must be rejected!
        const staleBaselineHash = computeEmptyCapabilityBaselineHash('news.stale.eval.v1');
        const staleProp = await proposeChange(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: proposer.result.principalId,
          idempotencyKey: 'prop-stale-eval',
          title: 'Stale eval check',
          targetCapabilitySlug: 'news.stale.eval.v1',
          baselineHash: staleBaselineHash,
          touchedPaths: ['tools/news_deduper/dedupe_news.py'],
          costCapMicroUsd: microUsd(50_000n),
        });
        const staleRd = await runSandboxedRdTask(
          bus,
          { codingRuntime, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: impl.result.principalId,
            idempotencyKey: 'rd-stale-eval',
            proposalId: staleProp.result.proposalId,
            rdClientRequestKey: `rd-stale-${randomUUID()}`,
          },
        );
        const firstPassQa = await verifyChangeCandidate(
          bus,
          { sandboxRunner: dockerRunner, artifactStore },
          {
            companyId: seeded.companyId,
            actorPrincipalId: qaAgent.result.principalId,
            idempotencyKey: 'verify-stale-pass-1',
            proposalId: staleProp.result.proposalId,
          },
        );
        expect(firstPassQa.result.verdict).toBe('PASS');
        const olderPassEvalId = firstPassQa.result.evaluation.evaluationId;

        // Supersede last_evaluation_id on the EVALUATING capability_version with a newer FAIL eval
        await recordCapabilityEvaluation(bus, {
          companyId: seeded.companyId,
          actorPrincipalId: qaHuman.result.principalId,
          idempotencyKey: 'verify-stale-supersede-fail',
          capabilityVersionId: staleRd.result.capability!.version.versionId,
          datasetRef: 'HOLDOUT_NEWS_BATCH_V2',
          datasetHash: sha256Hex('ds-v2'),
          rubricHash: sha256Hex('rubric-v2'),
          verdict: 'FAIL',
        });

        await expectOpcErrorCode(
          decideChangeProposal(
            bus,
            { mcpGateway, sandboxRunner: dockerRunner, artifactStore },
            {
              companyId: seeded.companyId,
              actorPrincipalId: releaseHuman.result.principalId,
              idempotencyKey: 'decide-cite-older-pass',
              proposalId: staleProp.result.proposalId,
              decision: 'PROMOTE',
              evaluationId: olderPassEvalId,
              currentBaselineHash: staleBaselineHash,
              reason: 'Attempt to resurrect older PASS eval',
            },
          ),
          'INVALID_STATE_TRANSITION',
        );
      });
      expect(await listManagedContainersByPrefix(containerPrefix)).toBe('');
    } finally {
      await rm(tempStoreDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('enforces principal-level ACL and exact cross-multiplication BigInt threshold in detectRepetitionFriction', async () => {
    await withIsolatedTestDb(REPO_MIGRATIONS_DIR, async (pool) => {
      const seeded = await bootstrapCompany(pool, {
        companyName: 'Friction ACL Corp',
        capMicroUsd: microUsd(10_000_000n),
        quotaPolicy: DEFAULT_QUOTA,
        idempotencyKey: 'boot-friction-acl-1',
      });
      const bus = new CommandBus(pool);
      const embeddingProvider = new DeterministicEmbeddingProvider();

      const newsOrgId = orgId(randomUUID());
      const financeOrgId = orgId(randomUUID());
      await pool.query(
        `INSERT INTO opc.organization (company_id, id, parent_org_id, name)
         VALUES ($1, $2, $4, 'News Org'), ($1, $3, $4, 'Finance Org')`,
        [seeded.companyId, newsOrgId, financeOrgId, seeded.rootOrgId],
      );

      const newsAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-acl-news',
        kind: 'agent',
        name: 'News Agent',
        orgId: newsOrgId,
        permissions: ['view.query'],
      });
      const sameOrgPeer = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-acl-news-peer',
        kind: 'agent',
        name: 'News Peer Agent',
        orgId: newsOrgId,
        permissions: ['view.query'],
      });
      const outsiderAgent = await createPrincipal(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'p-acl-outsider',
        kind: 'agent',
        name: 'Finance Outsider Agent',
        orgId: financeOrgId,
        permissions: ['view.query'],
      });

      // Seed 3 private org:news experiences with totalCost = 2999n (avg 999.66n -> below 1000n, >= 999n)
      const privateCosts = [999n, 1_000n, 1_000n];
      for (let i = 0; i < privateCosts.length; i += 1) {
        await seedExecutionExperience(pool, embeddingProvider, {
          companyId: seeded.companyId,
          orgId: newsOrgId,
          createdByPrincipalId: newsAgent.result.principalId,
          scopeRef: 'org:news-private',
          purpose: 'news_dedupe',
          patternKey: 'private-news-pattern',
          costMicroUsd: privateCosts[i]!,
          durationMs: 500,
          outcomeKind: 'SUCCESS',
          summaryText: `Private news run ${i}`,
        });
      }

      // Seed 3 company:shared experiences
      for (let i = 0; i < 3; i += 1) {
        await seedExecutionExperience(pool, embeddingProvider, {
          companyId: seeded.companyId,
          orgId: newsOrgId,
          createdByPrincipalId: newsAgent.result.principalId,
          scopeRef: 'company:shared',
          purpose: 'shared_ops',
          patternKey: 'shared-ops-pattern',
          costMicroUsd: 2_000n,
          durationMs: 300,
          outcomeKind: 'SUCCESS',
          summaryText: `Shared ops run ${i}`,
        });
      }

      // 1. Exact cross-multiplication threshold check (2999n < 1000n * 3n)
      const belowMin = await detectRepetitionFriction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsAgent.result.principalId,
        purpose: 'news_dedupe',
        minOccurrences: 3,
        minAvgCostMicroUsd: microUsd(1_000n),
      });
      expect(belowMin.result.scannedCount).toBe(3);
      expect(belowMin.result.shouldAutomate).toBe(false);
      expect(belowMin.result.candidates).toHaveLength(0);

      const atMin = await detectRepetitionFriction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: newsAgent.result.principalId,
        purpose: 'news_dedupe',
        minOccurrences: 3,
        minAvgCostMicroUsd: microUsd(999n),
      });
      expect(atMin.result.shouldAutomate).toBe(true);
      expect(atMin.result.candidates).toHaveLength(1);

      // 2. Same-org peer sees org:news-private experiences
      const peerScan = await detectRepetitionFriction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: sameOrgPeer.result.principalId,
        scopeRef: 'org:news-private',
        minOccurrences: 3,
        minAvgCostMicroUsd: microUsd(999n),
      });
      expect(peerScan.result.scannedCount).toBe(3);
      expect(peerScan.result.shouldAutomate).toBe(true);

      // 3. Unprivileged cross-org outsider CANNOT read org:news-private experiences, ONLY company:shared
      const outsiderPrivateScan = await detectRepetitionFriction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: outsiderAgent.result.principalId,
        scopeRef: 'org:news-private',
        minOccurrences: 3,
        minAvgCostMicroUsd: microUsd(100n),
      });
      expect(outsiderPrivateScan.result.scannedCount).toBe(0);
      expect(outsiderPrivateScan.result.shouldAutomate).toBe(false);

      const outsiderSharedScan = await detectRepetitionFriction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: outsiderAgent.result.principalId,
        minOccurrences: 3,
        minAvgCostMicroUsd: microUsd(100n),
      });
      expect(outsiderSharedScan.result.scannedCount).toBe(3);
      expect(outsiderSharedScan.result.candidates.map((c) => c.patternKey)).toEqual([
        'shared-ops-pattern',
      ]);

      // 4. Explicit active memory.read grant enables outsider to scan org:news-private
      await grantPermission(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: seeded.founderPrincipalId,
        idempotencyKey: 'grant-outsider-mem-read',
        targetPrincipalId: outsiderAgent.result.principalId,
        permission: 'memory.read',
        scopeRef: 'org:news-private',
        purpose: 'news_dedupe',
      });
      const outsiderGrantedScan = await detectRepetitionFriction(bus, {
        companyId: seeded.companyId,
        actorPrincipalId: outsiderAgent.result.principalId,
        scopeRef: 'org:news-private',
        minOccurrences: 3,
        minAvgCostMicroUsd: microUsd(999n),
      });
      expect(outsiderGrantedScan.result.scannedCount).toBe(3);
      expect(outsiderGrantedScan.result.shouldAutomate).toBe(true);
    });
  }, 30_000);
});
